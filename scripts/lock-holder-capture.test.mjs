import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, mkdtempSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { once } from 'node:events';
import { shapeCommandLine, waitingHolderPid, watchLockHolder } from './lock-holder-capture.mjs';

const waiting = pid => `waiting for another cotal command (pid ${pid}) to finish changing this installation\n`;
const diagnostics = (stages = []) => async stage => { stages.push(stage); return { stage, observations: [{ kind: '.update-closure.lock', state: 'archived' }] }; };

test('the waiting line names the holder pid', () => {
  assert.equal(waitingHolderPid(`Reconciling\n${waiting(3780)}more output\n`), 3780);
  assert.equal(waitingHolderPid('waiting for a Cotal update to finish\n'), undefined);
  assert.equal(waitingHolderPid(''), undefined);
});

test('a token after a flag is recorded as <value>', () => {
  assert.equal(shapeCommandLine(['/usr/bin/node', '/x/y/cotal.js', 'login', '--token', 'abcdef']), 'node cotal.js login --token <value>');
  assert.equal(shapeCommandLine(['/usr/bin/node', '/x/y/cotal.js', 'update', '--self', '--token', 'abc', 'eyJhbGciOi.payload.sig']), 'node cotal.js update --self --token <value> <arg>');
});

test('a token as a positional word is recorded as <arg>', () => {
  for (const secret of ['SECRETvalue', 'abc123', 'abcdefghijklmnopqrstuvwxyz', 'eyJhbGciOi.payload.sig', 'a_b']) {
    assert.equal(shapeCommandLine(['/usr/bin/node', '/x/cotal.js', 'update', secret]), 'node cotal.js update <arg>', secret);
  }
});

test('a --key=value flag keeps its name and loses its value', () => {
  assert.equal(shapeCommandLine(['/usr/bin/node', '/x/cotal.js', '--creds=/opt/app/secret.creds', '--space=team']), 'node cotal.js --creds=<value> --space=<value>');
});

test('a path argument keeps its basename only', () => {
  assert.equal(shapeCommandLine(['/usr/bin/node', '/opt/app/cotal.js', 'update', '/opt/app/.cotal']), 'node cotal.js update .cotal');
  assert.equal(shapeCommandLine(['C:\\Program Files\\nodejs\\node.exe', 'C:\\work\\cotal.js']), 'node.exe cotal.js');
});

test('a lowercase word directly after a flag is a value, and one after a value is a word', () => {
  assert.equal(shapeCommandLine(['/usr/bin/node', '/x/cotal.js', 'update', '--self', '--token', 'hunter']), 'node cotal.js update --self --token <value>');
  assert.equal(shapeCommandLine(['/usr/bin/node', '/x/cotal.js', '--space', 'team', 'update']), 'node cotal.js --space <value> update');
});

test('the evidence names the holder, its parent chain and its shaped command line', { skip: process.platform !== 'linux' && 'reads /proc' }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'lock-holder-'));
  const cotalHome = join(dir, 'cotal');
  mkdirSync(cotalHome, { mode: 0o700 });
  const script = join(dir, 'holder.mjs');
  writeFileSync(script, "process.stdout.write('ready\\n'); process.stdin.resume();");
  const holder = spawn(process.execPath, [script, 'update', '--self', '--token', 'CANARY_VALUE', 'CANARY_POSITIONAL'], { stdio: ['pipe', 'pipe', 'ignore'] });
  t.after(async () => { holder.kill('SIGKILL'); await once(holder, 'close'); rmSync(dir, { recursive: true, force: true }); });
  await once(holder.stdout, 'data');
  writeFileSync(join(cotalHome, '.update-closure.lock'), JSON.stringify({ pid: holder.pid, nonce: 'n', ts: Date.now(), label: 'a closure writer' }), { mode: 0o600 });
  const stages = [];
  const watch = watchLockHolder({ timeoutMs: 180000, diagnostics: diagnostics(stages) });
  watch.onStderr(waiting(holder.pid));
  watch.onStderr(waiting(holder.pid) + waiting(holder.pid));
  const captures = await watch.settled();
  assert.equal(captures.length, 1, 'one capture for the waiting line, however often it is repeated');
  const [capture] = captures;
  assert.equal(capture.trigger, 'waiting-line');
  assert.equal(capture.pid, holder.pid);
  assert.equal(capture.holder.state, 'captured');
  const [first, second] = capture.holder.chain;
  assert.equal(first.pid, holder.pid);
  assert.equal(first.ppid, process.pid);
  assert.match(first.start, /^\d+$/);
  assert.equal(first.command, `${basename(process.execPath)} holder.mjs update --self --token <value> <arg>`);
  assert.equal(second.pid, process.pid);
  const last = capture.holder.chain.at(-1);
  assert(last.pid === 1 || last.ppid === 0, 'the chain ends at the top of the process tree');
  assert.deepEqual(stages, ['during-wait']);
  assert.equal(capture.diagnostics.stage, 'during-wait');
  assert(!JSON.stringify(capture).includes('CANARY'), 'no argument value reaches the evidence');
});

test('a capture is armed before the kill, runs once on the timeout and is cleared when the call ends', async () => {
  const timers = [], cleared = [], stages = [];
  const watch = watchLockHolder({
    timeoutMs: 180000, platform: 'linux', diagnostics: diagnostics(stages),
    setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimer: id => cleared.push(id),
  });
  assert.deepEqual(timers.map(timer => timer.ms), [175000]);
  timers[0].fn();
  const captures = await watch.settled();
  assert.equal(captures.length, 1);
  assert.equal(captures[0].trigger, 'timeout');
  assert.equal(captures[0].holder.state, 'no-holder');
  assert.match(captures[0].holder.note, /no waiting line/);
  assert.deepEqual(stages, ['at-timeout']);
  watch.stop();
  assert.deepEqual(cleared, [1]);
});

test('a failed capture is recorded as capture failed and never throws', async t => {
  const empty = mkdtempSync(join(tmpdir(), 'lock-holder-empty-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  for (const failing of [async () => { throw new Error('journal unreadable'); }, () => { throw new Error('journal unreadable'); }]) {
    const watch = watchLockHolder({ timeoutMs: 1000, platform: 'linux', procRoot: empty, diagnostics: failing });
    assert.doesNotThrow(() => watch.onStderr(waiting(4242)));
    const captures = await watch.settled();
    assert.equal(captures.length, 1);
    assert.equal(captures[0].holder.state, 'failed');
    assert.match(captures[0].holder.note, /^capture failed: /);
    assert.equal(captures[0].diagnostics.state, 'failed');
    assert.equal(captures[0].diagnostics.note, 'capture failed: journal unreadable');
  }
});

test('a capture still running at the bound is recorded as not finished, beside the part that finished', async t => {
  const empty = mkdtempSync(join(tmpdir(), 'lock-holder-hung-'));
  t.after(() => rmSync(empty, { recursive: true, force: true }));
  const watch = watchLockHolder({ timeoutMs: 1000, platform: 'linux', procRoot: empty, diagnostics: () => new Promise(() => {}) });
  watch.onStderr(waiting(4242));
  const began = Date.now();
  const captures = await watch.settled(1000);
  assert(Date.now() - began < 4000, 'the wait ends at its bound');
  assert.equal(captures.length, 1);
  assert.equal(captures[0].holder.note, 'capture failed: ENOENT', 'the part that finished keeps its own result');
  assert.deepEqual(captures[0].diagnostics, { state: 'failed', note: 'capture failed: not finished in 1 s' });
});

test('a process read that never returns cannot hold the wait open', { skip: process.platform !== 'linux' && 'needs a fifo' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'lock-holder-fifo-'));
  mkdirSync(join(root, '4242'));
  execFileSync('mkfifo', [join(root, '4242', 'stat')]);
  t.after(() => {
    closeSync(openSync(join(root, '4242', 'stat'), 'r+'));
    rmSync(root, { recursive: true, force: true });
  });
  const watch = watchLockHolder({ timeoutMs: 1000, platform: 'linux', procRoot: root, diagnostics: async stage => ({ stage, state: 'archived' }) });
  watch.onStderr(waiting(4242));
  const began = Date.now();
  const [capture] = await watch.settled(300);
  assert(Date.now() - began < 4000, 'the wait ends at its bound');
  assert.deepEqual(capture.holder, { state: 'failed', note: 'capture failed: not finished in 300 ms' });
  assert.equal(capture.diagnostics.state, 'archived', 'the part that finished is kept');
});

for (const platform of ['darwin', 'win32']) {
  test(`on ${platform} the capture says plainly that it was not captured on this platform`, async () => {
    const stages = [];
    const watch = watchLockHolder({ timeoutMs: 1000, platform, diagnostics: diagnostics(stages) });
    watch.onStderr(waiting(4242));
    const captures = await watch.settled();
    assert.equal(captures.length, 1);
    assert.equal(captures[0].pid, 4242);
    assert.equal(captures[0].state, 'not-captured');
    assert.equal(captures[0].note, `not captured on this platform (${platform})`);
    assert.equal(captures[0].holder, undefined);
    assert.deepEqual(stages, []);
  });
}

test('call() starts the watch from the stderr listener and reads its result only after the call has ended', () => {
  const driver = readFileSync(new URL('./automatic-update-platform-baseline.mjs', import.meta.url), 'utf8');
  assert(driver.includes("import { watchLockHolder } from './lock-holder-capture.mjs';"), 'the driver imports the watch');
  assert(driver.includes('const watch = watchLockHolder({'), 'call() creates one watch per call');
  assert(driver.includes("child.stderr.on('data', bytes => { stderr += bytes; watch.onStderr(stderr); });"), 'the stderr listener feeds the watch');
  const finished = driver.indexOf('const finishedAt = new Date().toISOString();');
  const settled = driver.indexOf('await watch.settled(LOCK_HOLDER_SETTLE_MS);');
  assert(finished > 0 && settled > finished, 'the call is timed before the capture is awaited, and the wait is bounded');
  assert(driver.includes('const LOCK_HOLDER_SETTLE_MS = 5000;'), 'the bound is 5 s');
});
