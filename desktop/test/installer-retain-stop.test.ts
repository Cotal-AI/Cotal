import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';

// The setup helper as it ships, run whole in prepare mode against a scripted service. Its imports are replaced by
// in-memory stand-ins; everything after them is the shipped text.
const source = readFileSync(new URL('../src-tauri/installers/service-update.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const body = source.slice(source.indexOf('\nconst [mode, rawRoot, targetVersion]'));
const ROOT = 'C:\\Users\\a\\AppData\\Local\\Cotal';
const SEATS = 'hosted Manager for work holds 2 active seat(s): alpha, beta';

type Answer = { ok: true; result?: Record<string, unknown> } | { ok: false; code: string; message: string } | { socketError: string } | 'close' | 'silent' | 'stray';
type Script = Record<string, Answer | Answer[]>;

const FOREIGN = { pid: 999, parentPid: 500, name: 'node.exe', path: `${ROOT}\\node.exe`, birth: 'b999' };

/** One prepare run. Each request op takes its next scripted answer; requests and task actions are recorded.
 *  `foreign` puts a process the installation owns, outside the service's tree, into the census, for good or for
 *  that many looks; `enableFails`
 *  makes the task's enable fail, as a rollback that cannot be confirmed. */
async function prepare(script: Script, opts: { foreign?: boolean | number; enableFails?: boolean } = {}) {
  const files = new Map<string, string>();
  let dead = false;
  class EndpointRefusal extends Error { constructor(readonly code: string, message: string) { super(message); } }
  const requests: { op: string; commit: boolean }[] = [];
  const tasks: string[] = [];
  let destroyed = 0;
  const socket = new EventEmitter() as EventEmitter & { write(line: string): boolean; destroy(): void; setEncoding(): void; off: EventEmitter['off'] };
  socket.setEncoding = () => {};
  socket.destroy = () => { destroyed++; };
  const queue = new Map(Object.entries(script).map(([op, answer]) => [op, Array.isArray(answer) ? [...answer] : [answer]]));
  socket.write = (line: string) => {
    const frame = JSON.parse(line) as { id: string; op: string; commit?: boolean };
    requests.push({ op: frame.op, commit: frame.commit === true });
    const answers = queue.get(frame.op) ?? [];
    const answer = answers.length > 1 ? answers.shift()! : answers[0] ?? { ok: true };
    if (typeof answer === 'object' && 'socketError' in answer) {
      // The pipe broke after the request was written, as it does when the service closes with it open.
      dead = true;
      queueMicrotask(() => socket.emit('error', Object.assign(new Error(`write ${answer.socketError}`), { code: answer.socketError })));
      return true;
    }
    // A commit the service accepts ends it: its process is gone and its endpoint answers no more.
    if (frame.commit === true && answer !== 'close' && answer !== 'silent' && (answer === 'stray' || answer.ok)) dead = true;
    queueMicrotask(() => {
      if (answer === 'close') { socket.emit('close'); return; }
      if (answer === 'silent') return;
      const id = answer === 'stray' ? 'someone-else' : frame.id;
      const reply = answer === 'stray' || answer.ok
        ? { v: 1, id, ok: true, result: (answer !== 'stray' && answer.ok && answer.result) || { version: '1.0.0', pid: 4242, state: 'ready' } }
        : { v: 1, id, ok: false, error: { code: answer.code, message: answer.message } };
      socket.emit('data', `${JSON.stringify(reply)}\n`);
    });
    return true;
  };
  let disabled = false, looks = 0;
  // The helper's own clock: each wait moves it on, so its limits pass without real time.
  let now = 1_000_000;
  class Clock extends Date { constructor() { super(now); } static override now() { return now; } }
  const fakeTimers = { setTimeout: (fn: () => void, ms: number) => setTimeout(fn, Math.min(ms, 50)), clearTimeout };
  const sandbox = {
    console, Buffer, JSON, Number, String, Object, Array, Set, Map, Error, Date: Clock, Math, RegExp, Promise, queueMicrotask,
    ...fakeTimers,
    execFileSync: () => { throw new Error('no PowerShell in the test'); },
    // No version was left out or kept here. installer-previous.test.ts runs the same helper with the real module.
    previous: { FOLDER: 'cotal-previous', leftOut: () => undefined, kept: () => { throw new Error('a cancelled setup looks for no kept version'); }, forget: () => { throw new Error('a cancelled setup deletes nothing'); } },
    dirname: (path: string) => path.slice(0, path.lastIndexOf('\\')),
    createHash: () => ({ update: () => ({ digest: () => '0'.repeat(64) }) }),
    randomUUID: (() => { let n = 0; return () => `00000000-0000-0000-0000-${String(++n).padStart(12, '0')}`; })(),
    existsSync: (path: string) => files.has(path),
    mkdirSync: () => {},
    readFileSync: (path: string) => { if (path.endsWith('package.json')) return '{"version":"1.0.0"}'; const text = files.get(path); if (text === undefined) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return text; },
    writeFileSync: (path: string, text: string) => { files.set(path, String(text)); },
    renameSync: (from: string, to: string) => { files.set(to, files.get(from) ?? ''); files.delete(from); },
    rmSync: (path: string) => { files.delete(path); },
    join: (...parts: string[]) => parts.join('\\'), resolve: (path: string) => path,
    pathToFileURL: (path: string) => ({ href: path }), fileURLToPath: () => `${ROOT}\\service-task.ps1`,
    delay: (ms: number) => { now += ms; return new Promise(resolve => setTimeout(resolve, 1)); },
    process: { argv: ['node', 'service-update.mjs', 'prepare', ROOT, '1.1.0'], env: { LOCALAPPDATA: 'C:\\Users\\a\\AppData\\Local', SystemRoot: 'C:\\Windows' },
      platform: 'win32', pid: 7, ppid: 6, execPath: 'node', execArgv: [], exitCode: undefined as number | undefined,
      on: () => {}, stdout: { write: () => true } },
  };
  // The shipped `task` and `load` reach PowerShell and the installed runtime; they are the seams this test replaces.
  const wrapped = body
    .replace("new URL('service-task.ps1', import.meta.url)", "'service-task.ps1'")
    .replace(/\nconst task = \(action, extra = \{\}\) => \{[\s\S]*?\n\};\n/, '\nconst task = (action) => taskStub(action);\n')
    .replace(/\nasync function load\(\) \{[\s\S]*?\n\}\n/, '\nasync function load() { return modules = loadStub(); }\n');
  assert.ok(wrapped.includes('taskStub(action)') && wrapped.includes('loadStub()') && !wrapped.includes('import.meta'), 'the task and load seams were found');
  Object.assign(sandbox, {
    taskStub: (action: string) => {
      tasks.push(action);
      if (action === 'disable') disabled = true;
      if (action === 'enable' && opts.enableFails) throw new Error('The owned task could not complete enable: timed out');
      if (action === 'enable') disabled = false;
      if (action === 'inspect') return { installed: true, enabled: !disabled, instances: dead ? 0 : 1, receiptDigest: 'r' };
      if (action === 'census') return { processes: opts.foreign === true || looks++ < Number(opts.foreign ?? 0) ? [FOREIGN] : [], skipped: [], executableNames: [] };
      return { installed: true, enabled: false, instances: 0 };
    },
    loadStub: () => ({
      paths: {},
      endpoint: { EndpointRefusal },
      lifetime: { processBirth: () => (dead ? 'gone' : 'birth') },
      client: { openVerified: async () => {
        if (dead) throw new EndpointRefusal('NOT_RUNNING', 'no daemon answers');
        return socket;
      }, queryDaemon: async () => {
        tasks.push('ready-read');
        return { ok: true, result: { version: '1.0.0', state: 'ready' } };
      } },
    }),
  });
  await runInNewContext(`(async () => {${wrapped}\n})()`, sandbox);
  const result = files.get('C:\\Users\\a\\AppData\\Local\\CotalSetup\\result.json');
  return { requests, tasks, destroyed, exitCode: sandbox.process.exitCode, result: result ? JSON.parse(result) as Record<string, unknown> : undefined };
}

const seats: Answer = { ok: false, code: 'SEATS_ACTIVE', message: SEATS };
const notKept = (run: Awaited<ReturnType<typeof prepare>>) => {
  assert.equal(run.exitCode, 20, 'exit code 20');
  assert.equal(run.result?.code, 20);
  assert.equal(run.result?.outcome, 'agents-not-kept');
  assert.equal(run.result?.activeAgents, 2);
  assert.match(String(run.result?.message), /^2 agent\(s\) are running, and this update couldn't keep them running\. Nothing was changed\. Stop them and choose Retry\. Details: /);
  assert.doesNotMatch(String(run.result?.message), /no graceful stop request|uninstall/);
  assert.ok(!run.requests.some(r => r.op === 'daemon-stop'), 'never daemon-stop');
  assert.ok(!run.requests.some(r => r.op === 'managers-abort-restart'), 'never managers-abort-restart');
  assert.ok(run.destroyed >= 1, 'the holding connection is destroyed, which releases the hold');
};

test('s1: after SEATS_ACTIVE, prepare holds and commits the retaining stop instead of daemon-stop', async () => {
  const run = await prepare({ 'managers-prepare-restart': seats });
  assert.deepEqual(run.requests.map(r => `${r.op}${r.commit ? '+commit' : ''}`),
    ['status', 'managers-prepare-restart', 'daemon-retain-stop', 'daemon-retain-stop+commit']);
  assert.ok(run.tasks.indexOf('disable') > 0 && run.tasks.indexOf('disable') < run.tasks.lastIndexOf('inspect'));
  assert.equal(run.exitCode, undefined, 'prepare succeeded');
  assert.ok(run.destroyed >= 1);
});

for (const [label, answer] of [
  ['s2 UNKNOWN_OP', { ok: false, code: 'UNKNOWN_OP', message: 'unknown op "daemon-retain-stop"' }],
  ['s3 UNKNOWN_FIELD', { ok: false, code: 'UNKNOWN_FIELD', message: 'unknown request field "commit"' }],
  ['s4 an unknown reply', 'stray'],
  ['s5 closed without a reply', 'close'],
  ['s7 HANDOFF_NOT_HELD', { ok: false, code: 'HANDOFF_NOT_HELD', message: 'no hold on this connection' }],
  ['s8 the transition-in-progress refusal', { ok: false, code: 'HANDOFF_UNAVAILABLE', message: 'another generation transition is in progress' }],
] as const) {
  test(`${label} on the retaining probe is 20/agents-not-kept, never daemon-stop or the uninstall sentence`, async () => {
    notKept(await prepare({ 'managers-prepare-restart': seats, 'daemon-retain-stop': answer as Answer }));
  });
}

test('s6 a timeout on the retaining probe is 20/agents-not-kept', async () => {
  notKept(await prepare({ 'managers-prepare-restart': seats, 'daemon-retain-stop': 'silent' }));
});

test('s7b HANDOFF_NOT_HELD on the commit re-enables the task and is 20/agents-not-kept', async () => {
  const run = await prepare({ 'managers-prepare-restart': seats, 'daemon-retain-stop': [{ ok: true }, { ok: false, code: 'HANDOFF_NOT_HELD', message: 'the hold expired' }] });
  notKept(run);
  assert.ok(run.tasks.includes('enable'), 'the paused task is enabled again');
});

for (const code of ['ECONNRESET', 'EPIPE']) {
  test(`s11 a ${code} after the retaining commit is written stays on the committed path`, async () => {
    const run = await prepare({ 'managers-prepare-restart': seats, 'daemon-retain-stop': [{ ok: true }, { socketError: code }] });
    assert.equal(run.exitCode, 22);
    assert.equal(run.result?.code, 22);
    assert.notEqual(run.result?.outcome, 'agents-not-kept');
    assert.doesNotMatch(String(run.result?.message), /Nothing was changed/);
    // waitDead read the stopped task, then finish(true) restored and restarted the previous service. Its own
    // enable is the only one: the catch never re-enabled the task as if nothing had stopped.
    const commit = run.tasks.indexOf('disable');
    assert.deepEqual(run.tasks.slice(commit + 1), ['inspect', 'inspect', 'enable', 'start', 'ready-read']);
  });
}

test('s12: live seats with a program running from the installation are 20/agents-not-kept naming it, and nothing is stopped or disabled', async () => {
  const run = await prepare({ 'managers-prepare-restart': seats }, { foreign: true });
  assert.equal(run.exitCode, 20);
  assert.equal(run.result?.code, 20);
  assert.equal(run.result?.outcome, 'agents-not-kept');
  assert.equal(run.result?.activeAgents, 2);
  assert.match(String(run.result?.message), /node\.exe \(999\)/);
  assert.match(String(run.result?.message), /run from this installation/);
  assert.doesNotMatch(String(run.result?.message), /^Close programs/);
  assert.deepEqual(run.requests.map(r => r.op), ['status', 'managers-prepare-restart'], 'no stop of either kind, and no abort-restart');
  assert.ok(!run.tasks.includes('disable'), 'the task is never disabled');
});

test('s12 guard: with no live seats, a program running from the installation keeps today\'s code 21 and its words', async () => {
  const run = await prepare({}, { foreign: true });
  assert.equal(run.result?.code, 21);
  assert.equal(run.result?.outcome, 'refused');
  assert.match(String(run.result?.message), /^Close programs using this installation before retrying: node\.exe \(999\)\. No files were replaced\./);
  assert.deepEqual(run.result?.blocking, [{ kind: 'program', name: 'node.exe', pid: 999, birth: 'b999' }], 'the app can tell when it has closed');
  assert.deepEqual(run.requests.map(r => r.op), ['status', 'managers-prepare-restart', 'managers-abort-restart']);
});

test('a short command that ends by itself holds the update up, and does not refuse it', async () => {
  for (const [script, ops] of [
    [{}, ['status', 'managers-prepare-restart', 'daemon-stop', 'daemon-stop']],
    [{ 'managers-prepare-restart': seats }, ['status', 'managers-prepare-restart', 'daemon-retain-stop', 'daemon-retain-stop']],
  ] as const) {
    const run = await prepare(script as Script, { foreign: 3 });
    assert.equal(run.exitCode, undefined, 'prepare succeeded');
    assert.equal(run.result, undefined, 'no refusal was written');
    assert.deepEqual(run.requests.map(r => r.op), ops);
    assert.equal(run.tasks.filter(action => action === 'census').length, 4, 'it looked until the command had ended');
    assert.ok(!run.tasks.includes('end'), 'it ended nothing');
  }
});

test('a program that stays is refused after ten seconds of looking, and nothing was stopped by then', async () => {
  const run = await prepare({}, { foreign: true });
  assert.equal(run.result?.code, 21);
  assert.equal(run.tasks.filter(action => action === 'census').length, 21, 'a look every half second');
  assert.ok(!run.tasks.includes('disable') && !run.tasks.includes('end'));
});

test('f2: a refused retaining commit whose task cannot be enabled again keeps code 20 but never says nothing was changed', async () => {
  const run = await prepare({ 'managers-prepare-restart': seats, 'daemon-retain-stop': [{ ok: true }, { ok: false, code: 'HANDOFF_NOT_HELD', message: 'the hold expired' }] }, { enableFails: true });
  assert.equal(run.result?.code, 20);
  assert.equal(run.result?.outcome, 'agents-not-kept');
  assert.doesNotMatch(String(run.result?.message), /Nothing was changed/);
  assert.match(String(run.result?.message), /Recovery was not confirmed/);
});

test('s9: with no live seats, the request sequence is unchanged', async () => {
  const run = await prepare({});
  assert.deepEqual(run.requests.map(r => `${r.op}${r.commit ? '+commit' : ''}`), ['status', 'managers-prepare-restart', 'daemon-stop', 'daemon-stop+commit']);
  assert.equal(run.exitCode, undefined);
});

test('s10: UNKNOWN_OP from daemon-stop outside the retaining branch keeps the existing sentence', async () => {
  const run = await prepare({ 'daemon-stop': { ok: false, code: 'UNKNOWN_OP', message: 'unknown op "daemon-stop"' } });
  assert.equal(run.result?.code, 21);
  assert.match(String(run.result?.message), /This older service has no graceful stop request\./);
});
