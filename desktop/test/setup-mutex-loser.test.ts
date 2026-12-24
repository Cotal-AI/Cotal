import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// What runs for real here: the helper's own `outcome` and `write` cut out of service-update.mjs and run in a fresh context, and the
// result lines the NSIS setup writes, taken from hooks.nsh. What is simulated: the NSIS script itself (its writes are replayed from
// its source lines), and the app's reader, which is Rust (update_receipt.rs reconcile_setup, read through updater.rs
// read_setup_result and cfg(windows)); `appReads` below restates only its decision on the result file's fields (toVersion equals the
// target, then the code and outcome) and is not the Rust code. No two live installers run: a native two-installer proof is a named gap.
const helper = readFileSync(new URL('../src-tauri/installers/service-update.mjs', import.meta.url), 'utf8');
const hooks = readFileSync(new URL('../src-tauri/installers/hooks.nsh', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const target = '0.156.0';

const between = (source: string, from: string, to: string) => {
  const start = source.indexOf(from);
  const end = source.indexOf(to, start);
  assert.ok(start >= 0 && end > start, `${from} ... ${to}`);
  return source.slice(start, end);
};

// The winner: the helper's `write` and `outcome`, run against a private folder, with the code and name it is given.
function winner(directory: string, code: number, message: string, name?: string) {
  const text = `${between(helper, 'const write = ', 'const task = ')}\n${between(helper, 'function outcome(', 'async function load()')}`;
  const run = runInNewContext(`${text}; (code, message, name) => outcome(code, message, name)`, {
    JSON, Date, writeFileSync, renameSync, join,
    resultFile: join(directory, 'result.json'), messageFile: join(directory, 'message.txt'), targetVersion: target,
    state: undefined, skippedProcesses: [], executableNames: [], blocking: undefined, process: { pid: process.pid, stdout: { write: () => true }, exitCode: undefined },
    lastStep: 'entry',
  }) as (code: number, message: string, name?: string) => void;
  run(code, message, name);
}

// A setup that does not own the mutex, replayed from the source: every write the mutex section of PREINSTALL (the handle's creation up
// to the fresh-install test) and the refusal path (CotalSetupRefused) can make to the common result file or message file, with the
// line it is written from, the last one winning as in the script. The refused-by-183 branch and the branch for a handle that could not
// be created share one block today; reading the whole section means a branch added later for either is replayed too. A section that
// writes nothing replays nothing. `version` is the version that setup was built as.
function nsisLoser(directory: string, version = target) {
  const section = between(hooks, "System::Call 'kernel32::CreateMutexW", '${IfNot} ${FileExists} "$INSTDIR\\cotal-desktop.exe"');
  const refusal = between(hooks, 'Function CotalSetupRefused', 'FunctionEnd');
  const rows = [...section.split('\n'), ...refusal.split('\n')];
  const file = (name: string) => `$LOCALAPPDATA\\CotalSetup\\${name}" w`;
  for (const [name, content] of [['result.json', "FileWrite $0 '{"], ['message.txt', 'FileWrite $0 "']] as const) {
    rows.forEach((row, opened) => {
      if (!row.includes(file(name))) return;
      const written = rows.slice(opened).find((candidate) => candidate.includes(content));
      assert.ok(written, `the setup writes ${name}`);
      if (name === 'result.json') {
        writeFileSync(join(directory, name), written.slice(written.indexOf("'") + 1, written.lastIndexOf("'")).replaceAll('$\\"', '"').replaceAll('$CotalVersion', version));
      } else {
        writeFileSync(join(directory, name), written.slice(written.indexOf('"') + 1, written.lastIndexOf('"')).replace('$\\r$\\n', '\r\n'));
      }
    });
  }
}

// The app's decision on the result file: restated from update_receipt.rs reconcile_setup for a receipt that is `installing` on the
// target version, and nothing else. It does not filter by code or version beyond what the Rust does.
function appReads(directory: string, appVersion: string) {
  let result: { schema?: number; toVersion?: string; code?: number; outcome?: string; message?: string } | undefined;
  try { result = JSON.parse(readFileSync(join(directory, 'result.json'), 'utf8')); } catch { result = undefined; }
  if (!result || result.schema !== 1 || result.toVersion !== target) return { phase: 'failed', code: undefined as number | undefined };
  if (result.outcome === 'updated' && result.code === 0 && appVersion === target) return { phase: 'installed', code: 0 };
  if (['started-unconfirmed', 'updated-with-loss'].includes(result.outcome ?? '') && result.code === 23 && appVersion === target) return { phase: 'installed', code: 23 };
  return { phase: 'failed', code: result.code };
}

function folder() {
  const root = mkdtempSync(join(tmpdir(), 'cotal-setup-mutex-'));
  const directory = join(root, 'CotalSetup');
  mkdirSync(directory);
  return { root, directory };
}
const SUCCESS = 'Cotal 0.156.0 is installed and its background service is running.';

test('the winner alone leaves the app reading its success', () => {
  const { root, directory } = folder();
  try {
    winner(directory, 0, SUCCESS);
    assert.deepEqual(appReads(directory, target), { phase: 'installed', code: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a loser that started before the winner finished its work is overwritten by the winner', () => {
  const { root, directory } = folder();
  try {
    nsisLoser(directory);
    winner(directory, 0, SUCCESS);
    assert.deepEqual(appReads(directory, target), { phase: 'installed', code: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// The owning setup's own stopped-partway result, replayed from the CotalCopied line of hooks.nsh, which only the setup that owns the
// copy reaches.
function owningStoppedPartway(directory: string) {
  const copied = between(hooks, 'Function CotalCopied', 'FunctionEnd');
  const line = copied.split('\n').find((row) => row.includes('\\"code$\\":25'));
  assert.ok(line);
  writeFileSync(join(directory, 'result.json'), line.slice(line.indexOf("'") + 1, line.lastIndexOf("'")).replaceAll('$\\"', '"').replaceAll('$CotalVersion', target));
}
// Both common files as bytes, or null where one is absent.
const commonFiles = (directory: string) => ['result.json', 'message.txt'].map((name) => { try { return readFileSync(join(directory, name), 'utf8'); } catch { return null; } });
const CODE_23 = `Cotal ${target} is installed and service startup was requested, but readiness was not confirmed within 60 seconds. Check cotal daemon status.`;
const writeCode23 = (directory: string) => winner(directory, 23, CODE_23, 'started-unconfirmed');

// The owning setup has written its result and the app reads it as `expected`; then a setup that does not own the mutex refuses late
// (built as `version`). Both common files must be byte-identical to the owner's, and the app must read what it read before.
function lateLoserLeavesOwnersResult(writeOwner: (directory: string) => void, expected: { phase: string; code: number }, version = target) {
  const { root, directory } = folder();
  try {
    writeOwner(directory);
    const owners = commonFiles(directory);
    assert.deepEqual(appReads(directory, target), expected, 'the owner alone reads as expected');
    nsisLoser(directory, version);
    assert.deepEqual(commonFiles(directory), owners);
    assert.deepEqual(appReads(directory, target), expected);
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test('the owning setup alone reaches the app with its real code 23', () => {
  const { root, directory } = folder();
  try {
    writeCode23(directory);
    assert.deepEqual(appReads(directory, target), { phase: 'installed', code: 23 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the Windows code 23 setup message opens the app rather than naming a terminal command', () => {
  const { root, directory } = folder();
  try {
    const source = helper.match(/^\s*(outcome\(23, `[^`]+`, 'started-unconfirmed'\);)$/m)?.[1];
    assert.ok(source, 'the real code 23 outcome');
    runInNewContext(source, { version: target, outcome: (code: number, message: string, name: string) => winner(directory, code, message, name) });
    const [record, message] = commonFiles(directory);
    assert.equal(message, `Cotal ${target} is installed. Its background service is still starting. Open Cotal to see when it is ready.\r\n`);
    assert.doesNotMatch(message!, /daemon status|terminal/);
    assert.equal(JSON.parse(record!).outcome, 'started-unconfirmed');
    assert.deepEqual(appReads(directory, target), { phase: 'installed', code: 23 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the owning setup alone reaches the app with its real code 25', () => {
  const { root, directory } = folder();
  try {
    owningStoppedPartway(directory);
    assert.deepEqual(appReads(directory, target), { phase: 'failed', code: 25 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('an early loser of another version is overwritten by the winner', () => {
  const { root, directory } = folder();
  try {
    nsisLoser(directory, '0.157.0');
    winner(directory, 0, SUCCESS);
    assert.deepEqual(appReads(directory, target), { phase: 'installed', code: 0 });
  } finally { rmSync(root, { recursive: true, force: true }); }
});

// A setup that does not own the mutex before any result exists: a handle that could not be created and a handle that was already held
// reach the same writes today, so this covers both, and neither may leave a file.
test('a setup that does not own the mutex leaves both common files absent when none exist', () => {
  const { root, directory } = folder();
  try {
    nsisLoser(directory);
    assert.deepEqual(commonFiles(directory), [null, null]);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a loser that refuses after the winner wrote its success does not replace the success', () => {
  lateLoserLeavesOwnersResult((directory) => winner(directory, 0, SUCCESS), { phase: 'installed', code: 0 });
});

test('a loser that refuses after the winner wrote its code 23 does not replace it', () => {
  lateLoserLeavesOwnersResult(writeCode23, { phase: 'installed', code: 23 });
});

test('a loser that refuses after the owning setup wrote its code 25 does not replace it', () => {
  lateLoserLeavesOwnersResult(owningStoppedPartway, { phase: 'failed', code: 25 });
});

test('a loser built as another version leaves the winner\'s success alone', () => {
  lateLoserLeavesOwnersResult((directory) => winner(directory, 0, SUCCESS), { phase: 'installed', code: 0 }, '0.157.0');
});

// What a setup that does not own the mutex tells the person, read from the installer hook as text (the same way installer.test.ts reads
// it): the sentence each branch carries into $CotalMessage, and whether the refusal path reads the shared message file for it.
const NULL_SENTENCE = "Cotal couldn't start setup. No files were replaced.";
const HELD_SENTENCE = 'Another Cotal setup is running. Wait for it to finish, then retry.';
const mutexSection = between(hooks, "System::Call 'kernel32::CreateMutexW", '${IfNot} ${FileExists} "$INSTDIR\\cotal-desktop.exe"').split('\n');

// The condition a line of the mutex section sits under: its nearest If or ElseIf line and the OrIf or AndIf lines that continue it.
function conditionOf(rows: string[], sentence: string) {
  const at = rows.findIndex((row) => row.includes(`StrCpy $CotalMessage "${sentence}"`));
  if (at < 0) return undefined;
  let start = at;
  while (start >= 0 && !/^\s*\$\{(If|ElseIf)\}/.test(rows[start])) start--;
  return rows.slice(start, at).filter((row) => /\$\{(If|ElseIf|OrIf|AndIf)\}/.test(row)).join(' ');
}

test('a setup whose mutex handle could not be created says so in its own sentence', () => {
  const condition = conditionOf(mutexSection, NULL_SENTENCE);
  assert.ok(condition, 'the null-handle branch puts its sentence in $CotalMessage');
  assert.match(condition, /\$CotalSetupMutex = 0/);
  assert.doesNotMatch(condition, /\$1 = 183/);
});

test('a setup that found the mutex held keeps the existing sentence, in its own message', () => {
  const condition = conditionOf(mutexSection, HELD_SENTENCE);
  assert.ok(condition, 'the held branch puts its sentence in $CotalMessage');
  assert.match(condition, /\$1 = 183/);
  assert.doesNotMatch(condition, /\$CotalSetupMutex = 0/);
});

test('the refusal path does not read the shared message file for a setup that does not own the mutex', () => {
  const refusal = between(hooks, 'Function CotalSetupRefused', 'FunctionEnd').split('\n');
  const read = refusal.findIndex((row) => row.includes('Call CotalSetupMessage'));
  assert.ok(read > 0, 'the refusal path still reads the message for the setup that owns the mutex');
  assert.match(refusal[read - 1], /\$\{(If|IfNot)\} \$CotalNotOwner/, 'the read is skipped for a setup that does not own the mutex');
});

test('the refusal path still reads the shared message for a setup that owns the mutex', () => {
  const refusal = between(hooks, 'Function CotalSetupRefused', 'FunctionEnd');
  assert.ok(refusal.includes('Call CotalSetupMessage'));
  assert.match(refusal, /SetErrorLevel \$CotalCode/);
});
