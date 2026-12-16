/** The 0.206.0 transition reading inside the daemon-hosted consent cell. Only fixed words leave it. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { versionWord } from './hosted-consent-seat.mjs';
import { admissionWord, gradeTransition, journalWords } from './transition-0206-words.mjs';

export function transitionCase(options, daemonHostedManager) {
  const value = options['transition-workflow'];
  if (value === undefined) return undefined;
  assert(['workflow', 'control'].includes(value), '--transition-workflow takes workflow or control');
  assert(daemonHostedManager && options.source === '0.206.0', '--transition-workflow needs the daemon-hosted consent cell from source 0.206.0');
  return value;
}

/** A child whose output is kept in memory and never reaches the cell transcript. */
export function quietCall(file, argv, env, cwd, timeoutMs = 120_000) {
  return new Promise(resolve => {
    const child = spawn(file, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on('data', bytes => { stdout += bytes; });
    child.stderr.resume();
    child.once('error', () => { clearTimeout(timer); resolve({ exit: null, stdout: '' }); });
    child.once('close', exit => { clearTimeout(timer); resolve({ exit, stdout }); });
  });
}

const parsed = text => { try { return JSON.parse(text); } catch { return undefined; } };

export async function startTransitionWorkflow({ root, space, cotal }) {
  const directory = join(root, 'transition');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const file = join(directory, 'sleep.mjs');
  writeFileSync(file, 'await sleep("10m")\n', { mode: 0o600 });
  const started = await cotal(['run', 'start', '--file', file, '--space', space, '--json']);
  const envelope = parsed(started.stdout);
  const runId = envelope?.target?.run ?? envelope?.result?.runId;
  return started.exit === 0 && typeof runId === 'string' && runId !== '' ? { workflowStart: 'started', runId } : { workflowStart: 'refused' };
}

export async function workflowState({ runId, space, cotal }) {
  if (runId === undefined) return 'none';
  const listed = await cotal(['run', 'ps', '--space', space, '--json']);
  const state = parsed(listed.stdout)?.result?.items?.find?.(row => row.runId === runId)?.state;
  return listed.exit === 0 && ['running', 'released', 'completed', 'failed'].includes(state) ? state : 'unread';
}

/** A deferred activation leaves its reason on disk; a consented stop prints one fixed line per seat.
 *  A completed update of a cell holding one seat that printed no stop line kept the hosted Manager. */
export function readAdmission({ cotalHome, target, updateStdout, space, seatName }) {
  const records = existsSync(cotalHome) ? readdirSync(cotalHome).filter(name => /^update-activation-[0-9a-f]{64}\.json$/.test(name)) : [];
  const deferred = records.map(name => parsed(readFileSync(join(cotalHome, name), 'utf8'))).find(record => record?.v === 1 && record.target === target);
  if (deferred) return admissionWord({ disposition: 'deferred', reason: deferred.reason });
  if (updateStdout.split('\n').includes(`stopping ${seatName} in ${space}`)) return admissionWord({ disposition: 'consent-stop' });
  const attempt = existsSync(join(cotalHome, 'update-attempt.json')) ? parsed(readFileSync(join(cotalHome, 'update-attempt.json'), 'utf8')) : undefined;
  return attempt?.result === `updated to ${target}` ? admissionWord({ disposition: 'retain-hosted' }) : 'unread';
}

export async function readJournal({ since, space, env, cwd }) {
  const journal = await quietCall('journalctl', ['--user', '-u', 'cotal-daemon.service', '--since', since, '-o', 'cat', '--no-pager'], env, cwd);
  return journal.exit === 0 ? journalWords(journal.stdout.split('\n'), space) : undefined;
}

const seatRow = (stdout, name) => parsed(stdout)?.result?.items?.find?.(row => row.name === name);

export function transitionReceipt({ kase, start, admission, journal, versions, before, after, seatBefore, seatAfter, seatName, workflow, turnAfter }) {
  const words = journal?.words ?? [];
  const managerAfter = versionWord(after?.manager, versions);
  const rowBefore = seatRow(seatBefore, seatName), rowAfter = seatRow(seatAfter, seatName);
  const outcome = journal === undefined ? 'unread'
    : words.includes('no-move-started') ? 'no-move-started'
      : words.length ? words[0]
        : managerAfter === 'target' && rowAfter?.lifecycleUid === rowBefore?.lifecycleUid ? 'moved' : 'none-observed';
  const reading = {
    case: kase, kind: kase === 'workflow' ? 'measurement' : 'control', workflowStart: start, admission, outcome,
    moveLines: journal?.moveLines ?? 0, unmatchedLines: journal?.unmatchedLines ?? 0,
    managerVersion: { before: versionWord(before?.manager, versions), after: managerAfter },
    workflowState: workflow,
    seatState: { before: rowBefore ? rowBefore.status ?? 'unread' : 'ended', after: rowAfter ? rowAfter.status ?? 'unread' : 'ended',
      lifecycle: rowBefore && rowAfter ? (rowBefore.lifecycleUid === rowAfter.lifecycleUid ? 'same-lifecycle' : 'other-lifecycle') : 'unread' },
    turnAfter,
  };
  return { ...reading, grade: gradeTransition(reading) };
}
