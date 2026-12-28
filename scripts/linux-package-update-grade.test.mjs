// The Linux package update proof's receipt: three parts graded apart, from fixed words only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { authorityWord, gradeReceipt, receiptFails, receiptReasonWord } from './linux-package-update-grade.mjs';

// Exports a pending product adds are loaded inside each test, so a missing one fails that test alone.
const grade = () => import('./linux-package-update-grade.mjs');

const row = (at, extra = {}) => ({ at, service: 'new', manager: 'new', connectorLoaded: 'old', seatLifecycle: 'same', seatAlive: 'yes', generation: 'none', ...extra });
// Two readings fall inside the service's switch to the new worker, as the hosted run's did.
const steady = [row(0, { service: 'old', manager: 'old' }), row(5, { manager: 'old', generation: 'preparing' }), row(15, { generation: 'verifying' }),
  row(30), row(60), row(120), row(300)];
// The legacy receipt fields stay beside the run record's, so the cells that grade other parts read alike before and after the
// versions part moves to the run record.
const installed = { packageAfter: 'N+1', receiptPhase: 'installed', receiptFrom: 'N', receiptTo: 'N+1', applied: 'equal to the receipt',
  runOutcome: 'installed', runBefore: 'N', runAfter: 'N+1', lastInstalled: 'this-run' };
const queued = { beforeInstall: 0, replies: 1, lifecycle: 'same', later: 'answered', releasedAfterTarget: true, seatProcessAtReply: 'alive', windowSeconds: 10 };
const timer = (extra = {}) => ({ route: 'timer', authority: 'system-timer', install: installed, rows: steady, queued, ...extra });
const line = (lines, part) => lines.find(text => text.startsWith(`(${part}) `));
// A reason is matched as written: words such as N+1 carry regular-expression characters.
const failing = reason => new RegExp(`: FAIL \\(${reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\)$`);

test('the timer route with every part holding passes each part on its own line', () => {
  const lines = gradeReceipt(timer());
  assert.equal(line(lines, 'a'), '(a) unattended first hop: PASS (system-timer)');
  assert.equal(line(lines, 'b'), '(b) service and Manager on N+1 at every sampled read from first reached (15 s) to final (300 s): PASS');
  assert.equal(line(lines, 'c'), '(c) same seat at every sampled read, queued message received once by the same lifecycle: PASS');
  assert.ok(lines.includes('manager at final: target'));
  assert.ok(lines.includes('connector: NOT CLAIMED (the seat is a stand-in the live mover does not move)'));
  assert.ok(lines.includes('reply source: stand-in reply, native conversation not exercised'));
});

test('a service that reaches the target and then falls back fails, though one read showed the target', () => {
  const rows = [...steady.slice(0, 5), row(120, { service: 'old' }), row(300, { service: 'old' })];
  assert.match(line(gradeReceipt(timer({ rows })), 'b'), /: FAIL \(service left the target at 120 s\)$/);
});

test('a seat lost after the target is reached fails continuity', () => {
  const rows = [...steady.slice(0, 6), row(300, { seatAlive: 'no' })];
  const lines = gradeReceipt(timer({ rows }));
  assert.match(line(lines, 'c'), /: FAIL \(seat not alive at 300 s\)$/);
  assert.match(line(lines, 'b'), /: PASS$/, 'the versions part is graded apart');
});

test('a Manager still on N is its own word and fails the versions part', () => {
  const rows = steady.map(item => ({ ...item, manager: 'old' }));
  const lines = gradeReceipt(timer({ rows }));
  assert.ok(lines.includes('manager at final: old'));
  assert.match(line(lines, 'b'), /: FAIL \(Manager not on the target at 300 s\)$/);
});

test('a Manager that reports no version is unreported, never a pass', () => {
  const rows = steady.map((item, index) => index < 2 ? item : { ...item, manager: 'unreported' });
  const lines = gradeReceipt(timer({ rows }));
  assert.ok(lines.includes('manager at final: unreported'));
  assert.match(line(lines, 'b'), /: FAIL \(Manager not on the target at 300 s\)$/);
});

test('a target first read at the final sample is one observation and proves no stability', () => {
  const rows = [...steady.slice(0, 6).map(item => ({ ...item, service: 'old', manager: 'old' })), row(300)];
  assert.match(line(gradeReceipt(timer({ rows })), 'b'), /: NOT PROVEN \(one target reading only, at 300 s\)$/);
});

test('the versions part needs the target package and a run record that installed it', () => {
  for (const [field, value, reason] of [['packageAfter', 'N', 'package after: N'], ['runOutcome', 'failed', 'run outcome: failed'],
    ['runBefore', 'other', 'run before: other'], ['runAfter', 'N', 'run after: N']]) {
    assert.match(line(gradeReceipt(timer({ install: { ...installed, [field]: value } })), 'b'), failing(reason), field);
  }
});

test('an unread or missing seat inventory fails continuity by its own word', () => {
  for (const word of ['unread', 'absent', 'changed']) {
    const rows = steady.map((item, index) => index === 3 ? { ...item, seatLifecycle: word } : item);
    assert.match(line(gradeReceipt(timer({ rows })), 'c'), new RegExp(`: FAIL \\(seat lifecycle ${word} at 30 s\\)$`), word);
  }
});

test('the queued message counts exactly one reply after the install, none before, from the same lifecycle, and the seat answers a later turn', () => {
  for (const [change, reason] of [[{ replies: 0 }, 'queued replies: 0'], [{ replies: 2 }, 'queued replies: 2'],
    [{ beforeInstall: 1 }, 'queued reply before install: 1'], [{ lifecycle: 'other' }, 'queued lifecycle: other'], [{ later: 'no-answer' }, 'later turn: no-answer']]) {
    assert.match(line(gradeReceipt(timer({ queued: { ...queued, ...change } })), 'c'), failing(reason), reason);
  }
});

test('the held-delivery reading is printed but does not grade continuity', () => {
  const lines = gradeReceipt(timer({ held: { replies: 0, deliveryCount: null } }));
  assert.ok(lines.includes('held delivery (not graded): replies 0, delivery count unread'));
  assert.match(line(lines, 'c'), /: PASS$/);
});

test('only the system timer is an unattended first hop; every stand-in is named and not claimed', () => {
  assert.equal(authorityWord({ route: 'timer', timerFired: true, jobStartedUnit: false }), 'system-timer');
  assert.equal(authorityWord({ route: 'timer', timerFired: false, jobStartedUnit: true }), 'runner-started-unit');
  assert.equal(authorityWord({ route: 'app', userCall: 'refused', rootCall: 'started' }), 'root-stand-in-for-button');
  assert.equal(authorityWord({ route: 'app', userCall: 'started' }), 'polkit-user');
  assert.equal(authorityWord({ route: 'cli' }), 'not-reached');
  assert.equal(authorityWord({ route: 'cli', userCall: 'refused', rootCall: 'started' }), 'root-stand-in-for-button');
  assert.equal(authorityWord({ route: 'cli', userCall: 'started' }), 'polkit-user');
  assert.equal(authorityWord({ route: 'cli', userCall: 'refused', rootCall: 'refused' }), 'not-reached');
  for (const authority of ['runner-started-unit', 'root-stand-in-for-button', 'polkit-user', 'admin-approval (interim)']) {
    assert.equal(line(gradeReceipt(timer({ authority })), 'a'), `(a) unattended first hop: NOT CLAIMED (${authority})`, authority);
  }
  assert.ok(gradeReceipt(timer()).includes('timer schedule: shortened by a drop-in for this proof; the shipped calendar was not exercised'));
});

test('a route without a seat grades no continuity and says so', () => {
  const rows = steady.map(item => ({ ...item, seatLifecycle: 'none', seatAlive: 'none' }));
  const lines = gradeReceipt({ route: 'app', authority: 'root-stand-in-for-button', install: installed, rows, queued: null });
  assert.equal(line(lines, 'c'), '(c) continuity: NOT GRADED (no seat on this route)');
  assert.match(line(lines, 'b'), /: PASS$/);
});

// The timer's own start is read from two complete systemd reads. A lost or partial read, an id that did not change or a
// trigger that did not move forward is never an unattended first hop.
const unitRead = (id, trigger, extra = {}) => ({ complete: true, InvocationID: id, ActiveState: 'inactive', Result: 'success', LastTriggerUSecMonotonic: trigger, ...extra });
const idA = 'a'.repeat(32), idB = 'b'.repeat(32);

test('the timer fired only when both reads are complete, the job is new and the trigger moved forward', async () => {
  const { timerFired } = await grade();
  assert.equal(timerFired(unitRead('', '0'), unitRead(idB, '100')), true, 'control: a first run after no earlier one');
  assert.equal(timerFired(unitRead(idA, '100'), unitRead(idB, '200')), true, 'control: a later run');
});

test('a lost or partial read is not a timer start', async () => {
  const { timerFired } = await grade();
  for (const [label, before, after] of [
    ['the after read lost', unitRead(idA, '100'), { complete: false }],
    ['the before read lost', { complete: false }, unitRead(idB, '200')],
    ['the after trigger missing', unitRead(idA, '100'), unitRead(idB, undefined)],
    ['the after id missing', unitRead(idA, '100'), unitRead(undefined, '200')],
    ['the after id not a systemd id', unitRead(idA, '100'), unitRead('not-an-id', '200')],
    ['the trigger not a number', unitRead(idA, '100'), unitRead(idB, 'n/a')],
  ]) assert.equal(timerFired(before, after), false, label);
});

test('a job that did not change, a trigger that went back or stayed, or a unit still running is not a timer start', async () => {
  const { timerFired } = await grade();
  for (const [label, before, after] of [
    ['the same job', unitRead(idA, '100'), unitRead(idA, '200')],
    ['the trigger went back', unitRead(idA, '100'), unitRead(idB, '0')],
    ['the trigger stayed', unitRead(idA, '100'), unitRead(idB, '100')],
    ['the unit still running', unitRead(idA, '100'), unitRead(idB, '200', { ActiveState: 'activating' })],
  ]) assert.equal(timerFired(before, after), false, label);
});

// `systemctl show --property=LastTriggerUSecMonotonic` prints the trigger as a timespan, not as microseconds: the name holds
// "USec" and is not a timestamp, so it goes through FORMAT_TIMESPAN(u, 0) (bus-print-properties.c v255 :107-113). Zero prints
// "0" (time-util.c v255 :554-557). The values below are what that prints; the first pair is this host's apt-daily.timer,
// whose D-Bus value was t 2669298541361.
test('the timer fired as systemctl prints a finished run: the trigger as a timespan', async () => {
  const { timerFired } = await grade();
  assert.equal(timerFired(unitRead('', '0'), unitRead(idB, '6min 3.123456s')), true, 'a first run on a runner up for minutes');
  assert.equal(timerFired(unitRead(idA, '1month 10h 58min 18.541361s'), unitRead(idB, '1month 10h 58min 20s')), true, 'a later run');
  assert.equal(timerFired(unitRead(idA, '1month 10h 58min 20s'), unitRead(idB, '1month 10h 58min 18.541361s')), false, 'a trigger that went back');
  assert.equal(timerFired(unitRead(idA, '0'), unitRead(idB, 'infinity')), false, 'no finite trigger');
});

test('a systemd timespan reads back to the exact microseconds', async () => {
  const { systemdMicroseconds } = await grade();
  for (const [text, usec] of [
    ['0', 0n], ['1month 10h 58min 18.541361s', 2669298541361n], ['6min 3.123456s', 363123456n], ['3s', 3000000n],
    ['123.456ms', 123456n], ['7us', 7n], ['1y 2w 3d', 31557600000000n + 14n * 86400000000n + 3n * 86400000000n], ['2669298541361', 2669298541361n],
  ]) assert.equal(systemdMicroseconds(text), usec, text);
  for (const text of [undefined, '', 'infinity', 'n/a', '1.5min', '3 s', '-3s', '1.1234567s']) assert.equal(systemdMicroseconds(text), undefined, String(text));
});

test('the first hop line names its scope: the proof package, not the released bootstrap', () => {
  assert.ok(gradeReceipt(timer()).includes('first-hop scope: the system timer on an already provisioned proof package; the released 0.206.0 bootstrap was not exercised'));
});

// A seat reading names which part of the status was missing, so a gap is never read as the seat.
test('each shape of a seat reading is its own word', async () => {
  const { seatWord } = await grade();
  const lifecycle = 'l'.repeat(26), space = 'proof';
  const status = agents => ({ state: 'ready', ...(agents === undefined ? {} : { agents }) });
  const row = (state, list) => ({ space, observedAt: '2026-12-15T00:00:00.000Z', state, ...(list ? { agents: list } : { message: 'x' }) });
  const seat = uid => ({ name: 'seat', lifecycleUid: uid, state: 'running' });
  for (const [label, observed, word] of [
    ['no status', undefined, 'unread'],
    ['no agents field', status(undefined), 'no-agents-field'],
    ['no row for this space', status([{ ...row('read', []), space: 'other' }]), 'no-space-row'],
    ['the space unreadable', status([row('unreadable')]), 'unreadable'],
    ['read without the seat', status([row('read', [])]), 'absent'],
    ['the same seat', status([row('read', [seat(lifecycle)])]), 'same'],
    ['another lifecycle', status([row('read', [seat('m'.repeat(26))])]), 'changed'],
  ]) assert.equal(seatWord(observed, { space, name: 'seat', lifecycle }), word, label);
});

// The service's own account of its switch, matched against the fixed texts the owner writes.
test('the generation the service is waiting on reads as a closed word', async () => {
  const { generationWord } = await grade();
  const waiting = text => ({ generation: { installed: '1.0.1', running: '1.0.0', waiting: text } });
  for (const [label, status, word] of [
    ['no generation', {}, 'none'],
    ['preparing', waiting('preparing activation'), 'preparing'],
    ['verifying', waiting('Daemon worker verified retained Managers'), 'verifying'],
    ['the worker exited', waiting('worker exited; waiting for systemd to restart it'), 'worker-exited'],
    ['failed', waiting('activation failed: anything'), 'failed'],
    ['any other text', waiting('something else'), 'other'],
  ]) assert.equal(generationWord(status), word, label);
});

const app = (extra = {}) => ({ route: 'app', authority: 'root-stand-in-for-button', install: installed,
  rows: steady.map(item => ({ ...item, seatLifecycle: 'none', seatAlive: 'none' })), queued: null,
  noAgent: { adminInstall: 'refused', packageAfter: 'N', disable: 'refused', automaticOff: 'unchanged' }, ...extra });
const noAgentLine = lines => lines.find(text => text.startsWith('(a2) '));
const switchLine = lines => lines.find(text => text.startsWith('(a3) '));

test('the administrator unit started with no polkit agent is refused and installs nothing', () => {
  assert.equal(noAgentLine(gradeReceipt(app())), '(a2) administrator install with no polkit agent: refused, installs 0: PASS');
  for (const [change, reason] of [[{ adminInstall: 'started' }, 'started'], [{ packageAfter: 'N+1' }, 'package after: N+1'], [{ adminInstall: 'unread' }, 'unread']]) {
    const lines = gradeReceipt(app({ noAgent: { ...app().noAgent, ...change } }));
    assert.match(noAgentLine(lines), failing(reason), reason);
  }
});

test('turning automatic updates off with no polkit agent is refused and leaves the setting as it was', () => {
  assert.equal(switchLine(gradeReceipt(app())), '(a3) turning automatic updates off with no polkit agent: refused, setting unchanged: PASS');
  for (const [change, reason] of [[{ disable: 'started' }, 'started'], [{ automaticOff: 'changed' }, 'setting changed']]) {
    const lines = gradeReceipt(app({ noAgent: { ...app().noAgent, ...change } }));
    assert.match(switchLine(lines), failing(reason), reason);
  }
});

test('the queued message counts only when it is released after both reached the target, to a seat still running', () => {
  assert.ok(gradeReceipt(timer()).includes('queued message: released after both reached the target; duplicates counted for 10 s'));
  for (const [change, reason] of [[{ releasedAfterTarget: false }, 'released before both reached the target'],
    [{ seatProcessAtReply: 'gone' }, 'seat process gone at the reply; seat exit: unread']]) {
    assert.match(line(gradeReceipt(timer({ queued: { ...queued, ...change } })), 'c'), failing(reason), reason);
  }
});

// The stand-in's launcher records how the seat ended (hosted-consent-diagnostics.mjs writeHostedSeatRecorder). The receipt names
// it in fixed words only: an exit code, a signal name, or that the record could not be read.
test('how the seat ended reads as fixed words from its launcher record', async () => {
  const { seatExitWord } = await grade();
  const record = extra => JSON.stringify({ startedAt: 't', pid: 1, command: 'node', args: ['seat.mjs'], cwd: '/x', ...extra });
  for (const [label, raw, word] of [
    ['a clean exit', record({ state: 'exited', exit: 0, signal: null }), 'code 0 / signal none'],
    ['a crash', record({ state: 'exited', exit: 3, signal: null }), 'code 3 / signal none'],
    ['a kill', record({ state: 'exited', exit: null, signal: 'SIGKILL' }), 'code none / signal SIGKILL'],
    ['still running', record({ state: 'running' }), 'still running'],
    ['never started', record({ state: 'spawn-error', error: 'ENOENT at /secret/path', code: 'ENOENT' }), 'spawn error'],
    ['no record', undefined, 'unread'],
    ['a partial record', '{"state":"exi', 'unread'],
    ['a code out of range', record({ state: 'exited', exit: 300, signal: null }), 'unread'],
    ['a signal that is not a name', record({ state: 'exited', exit: null, signal: 'kill me; rm -rf' }), 'unread'],
    ['neither code nor signal', record({ state: 'exited', exit: null, signal: null }), 'unread'],
  ]) assert.equal(seatExitWord(raw), word, label);
});

test('a seat gone at the reply names how it ended, in (c) and on its own line', () => {
  const gone = timer({ queued: { ...queued, seatProcessAtReply: 'gone', seatExit: 'code 0 / signal none' } });
  const lines = gradeReceipt(gone);
  assert.ok(lines.includes('seat exit: code 0 / signal none'));
  assert.match(line(lines, 'c'), failing('seat process gone at the reply; seat exit: code 0 / signal none'));
  assert.ok(gradeReceipt(timer({ queued: { ...queued, seatExit: 'still running' } })).includes('seat exit: still running'));
  assert.ok(gradeReceipt(timer({ queued: { ...queued, seatProcessAtReply: 'gone' } })).includes('seat exit: unread'), 'an older record reads unread');
});

// The hosted Manager writes its own lines to <space>/manager/manager.log, never to the journal (bin/daemon/manager-unit-log.ts),
// so the seat's stops are counted from that file on the runner. Only counts leave it.
const managerLog = lines => lines.map(text => `2026-12-20T00:00:00.000Z ${text}`).join('\n') + '\n';
const managerLogText = managerLog([
  '! deb_proof_worker: adopted the seat its previous manager left (pty:abc)',
  'seat reaped: deb_proof_worker (u_x.y, uid l1, pid 7) - this manager stopped it on manager shutdown; exit code 0',
  'seat reaped: other (u_x.z, uid l2) - its own process exited and this manager did not stop it; exit code 1',
  "! deb_proof_worker: the released seat's lifecycle was refused (revoked); stopping and retiring it",
  '! deb_proof_worker: joined after its readiness window, but it could not be armed',
  'seat offline on the mesh: deb_proof_worker (u_x.y, uid l1, pid 7) - last heartbeat unknown; process running',
  'the words adopted the seat its previous manager left without the name before them',
]);

test('the Manager log counts its fixed seat lines, in both the current and the rotated file', async () => {
  const { managerLogCounts } = await grade();
  assert.deepEqual(managerLogCounts({ current: managerLogText, rotated: null }), { adopted: 1, 'seat reaped': 2, 'released seat refused': 1, 'late join': 1 });
  assert.deepEqual(managerLogCounts({ current: managerLog(['seat reaped: a (b, uid c) - x; exit code 0']), rotated: managerLogText }),
    { adopted: 1, 'seat reaped': 3, 'released seat refused': 1, 'late join': 1 });
  assert.deepEqual(managerLogCounts({ current: '', rotated: null }), { adopted: 0, 'seat reaped': 0, 'released seat refused': 0, 'late join': 0 });
});

test('a missing or unreadable Manager log is unread, never zero', async () => {
  const { managerLogCounts } = await grade();
  assert.equal(managerLogCounts({ current: undefined, rotated: null }), 'unread', 'no current log');
  assert.equal(managerLogCounts({ current: managerLogText, rotated: undefined }), 'unread', 'a rotated log that could not be read');
});

test('the Manager log line prints counts only, and never grades', async () => {
  const { managerLogCounts } = await grade();
  const lines = gradeReceipt(timer({ managerLog: managerLogCounts({ current: managerLogText, rotated: null }) }));
  assert.ok(lines.includes('manager log (not graded): adopted 1, seat reaped 2, released seat refused 1, late join 1'));
  assert.ok(gradeReceipt(timer({ managerLog: 'unread' })).includes('manager log (not graded): unread'));
  assert.ok(!lines.some(text => /deb_proof_worker|u_x|uid l1|pty:abc/.test(text)), 'no name, id or reference reaches the receipt');
  assert.match(line(lines, 'c'), /: PASS$/);
});

// Each counted line is matched by the Manager's own fixed text. If that text changes, the counter would read 0 for ever, so the
// source must still hold it.
test('each counted Manager line is still the text the Manager writes', async () => {
  const { managerLogSources } = await grade();
  const { readFileSync } = await import('node:fs');
  assert.deepEqual(managerLogSources.map(([name]) => name), ['adopted', 'seat reaped', 'released seat refused', 'late join']);
  for (const [name, file, text] of managerLogSources) {
    const source = readFileSync(new URL(`../implementations/manager/src/${file}`, import.meta.url), 'utf8');
    assert.equal(source.split(text).length - 1, 1, `${name}: ${file} writes "${text}" exactly once`);
  }
});

// The stand-in records, in its own count file, what ended it and which errors its endpoint emitted. Only words from closed sets
// reach the receipt: an error class or code outside them is "other", and no message is ever read.
const seatRecord = extra => JSON.stringify({ received: { queued: 1, later: 0 }, replied: { queued: 1, later: 0 }, publishing: { queued: 0, later: 0 }, publishFailed: 0, ...extra });

test('what crashed the seat reads as closed words from its record', async () => {
  const { seatFaults } = await grade();
  for (const [label, raw, crash] of [
    ['no crash', seatRecord({}), 'none'],
    ['a thrown TypeError', seatRecord({ crash: { origin: 'uncaughtException', name: 'TypeError', code: null, bearer: null } }), 'uncaughtException TypeError / code none'],
    ['a rejected connection reset', seatRecord({ crash: { origin: 'unhandledRejection', name: 'Error', code: 'ECONNRESET', bearer: null } }), 'unhandledRejection Error / code ECONNRESET'],
    ['an expired authorization', seatRecord({ crash: { origin: 'unhandledRejection', name: 'UserAuthenticationExpiredError', code: null, bearer: null } }), 'unhandledRejection UserAuthenticationExpiredError / code none'],
    ['a bearer command that timed out', seatRecord({ crash: { origin: 'unhandledRejection', name: 'Error', code: null, bearer: 'timeout' } }), 'unhandledRejection Error / code none / bearer timeout'],
    ['a class outside the set', seatRecord({ crash: { origin: 'uncaughtException', name: 'Secret_u_abc', code: 'E/path', bearer: 'leak' } }), 'uncaughtException other / code other / bearer other'],
    ['an origin outside the set', seatRecord({ crash: { origin: 'whatever', name: 'TypeError', code: null, bearer: null } }), 'unread'],
    ['a missing record', undefined, 'unread'],
    ['a partial record', '{"received":', 'unread'],
  ]) assert.equal(seatFaults(raw).crash, crash, label);
});

// The crash also names its cause's class and the first stack frame inside core or @nats-io, as "<package> <file>:<line>", where
// the file is one those packages ship. No path, no message, and no frame from anywhere else.
test('the crash names its cause class and its first frame in core or @nats-io, from closed sets', async () => {
  const { seatFaults } = await grade();
  const crash = extra => seatFaults(seatRecord({ crash: { origin: 'unhandledRejection', name: 'RequestError', code: null, bearer: null, ...extra } })).crash;
  assert.equal(crash({ cause: 'TimeoutError', frame: { pkg: 'nats-core', file: 'request.js', line: 115 } }),
    'unhandledRejection RequestError / code none / cause TimeoutError / at nats-core request.js:115');
  assert.equal(crash({ cause: 'NoResponders', frame: { pkg: 'core', file: 'endpoint-presence.js', line: 444 } }),
    'unhandledRejection RequestError / code none / cause NoResponders / at core endpoint-presence.js:444');
  assert.equal(crash({ cause: null, frame: null }), 'unhandledRejection RequestError / code none / cause none / at none');
  for (const [label, extra, tail] of [
    ['a cause outside the set', { cause: 'u_secret', frame: null }, ' / cause other / at none'],
    ['a file the package does not ship', { cause: null, frame: { pkg: 'nats-core', file: 'evil.js', line: 1 } }, ' / cause none / at other'],
    ['a package outside the set', { cause: null, frame: { pkg: 'home', file: 'request.js', line: 1 } }, ' / cause none / at other'],
    ['a path in the file', { cause: null, frame: { pkg: 'core', file: '/home/runner/x/endpoint.js', line: 1 } }, ' / cause none / at other'],
    ['a line that is not a line', { cause: null, frame: { pkg: 'core', file: 'endpoint.js', line: '1; rm' } }, ' / cause none / at other'],
  ]) assert.equal(crash(extra), `unhandledRejection RequestError / code none${tail}`, label);
  assert.equal(crash({}), 'unhandledRejection RequestError / code none', 'an older record without these fields reads as before');
});

// A second frame names who called: the first frame in core's dist or in the stand-in's own seat.mjs, by the same rule. Core
// connects with noAsyncTraces, so a request it makes rejects with nats-core's own stack only, and this word is then "none":
// that says the stack holds no caller, not that the caller was the seat.
test('the crash also names its first caller frame in core or the seat script', async () => {
  const { seatFaults, seatCallerFrame } = await grade();
  const crash = extra => seatFaults(seatRecord({ crash: { origin: 'unhandledRejection', name: 'RequestError', code: null, bearer: null, cause: 'NoResponders', frame: null, ...extra } })).crash;
  assert.equal(crash({ caller: { pkg: 'seat', file: 'seat.mjs', line: 1 } }), 'unhandledRejection RequestError / code none / cause NoResponders / at none / caller seat seat.mjs:1');
  assert.equal(crash({ caller: { pkg: 'core', file: 'endpoint-control-plane.js', line: 209 } }),
    'unhandledRejection RequestError / code none / cause NoResponders / at none / caller core endpoint-control-plane.js:209');
  assert.equal(crash({ caller: null }), 'unhandledRejection RequestError / code none / cause NoResponders / at none / caller none');
  assert.equal(crash({ caller: { pkg: 'seat', file: 'other.mjs', line: 1 } }), 'unhandledRejection RequestError / code none / cause NoResponders / at none / caller other');
  assert.equal(crash({ caller: { pkg: 'nats-core', file: 'request.js', line: 1 } }), 'unhandledRejection RequestError / code none / cause NoResponders / at none / caller other', 'a library frame is not a caller');
  const core = '/home/runner/work/Cotal/Cotal/packages/core/dist/';
  const nats = '/home/runner/work/Cotal/Cotal/node_modules/.pnpm/@nats-io+nats-core@3.4.0/node_modules/@nats-io/nats-core/lib/';
  const stack = ['RequestError: secret', `    at RequestOne.resolver (${nats}request.js:115:27)`, `    at async x (file://${core}endpoint-control-plane.js:209:7)`,
    '    at file:///tmp/cotal-update-proof-x/connector/seat.mjs:1:2300'].join('\n');
  assert.deepEqual(seatCallerFrame(stack), { pkg: 'core', file: 'endpoint-control-plane.js', line: 209 });
  assert.deepEqual(seatCallerFrame(['E', `    at y (${nats}request.js:1:1)`, '    at file:///tmp/p/connector/seat.mjs:1:2300'].join('\n')), { pkg: 'seat', file: 'seat.mjs', line: 1 });
  assert.equal(seatCallerFrame(['E', `    at y (${nats}muxsubscription.js:79:17)`, '    at process.processTimers (node:internal/timers:541:7)'].join('\n')), null);
});

// A RequestError's message tells its maker apart when the stack cannot. nats-core 3.4.0 writes three fixed texts; its other makers
// copy the cause's message, which can name a subject, so the seat compares and never copies.
test('the crash names its RequestError message by a closed word, never the text', async () => {
  const { seatFaults, requestMessageWord } = await grade();
  const word = (message, cause) => requestMessageWord(Object.assign(new Error(message), { name: 'RequestError' }, cause === undefined ? {} : { cause }));
  assert.equal(word('connection closed', new Error('connection closed')), 'connection closed');
  assert.equal(word('connection disconnected'), 'connection disconnected');
  assert.equal(word('cancelled'), 'cancelled');
  assert.equal(word("no responders: 'ctl.delivery.u_x.y'", Object.assign(new Error("no responders: 'ctl.delivery.u_x.y'"), { name: 'NoResponders' })), 'from cause');
  assert.equal(word(''), 'empty');
  assert.equal(word('connection closed ', undefined), 'other', 'exact match only');
  assert.equal(word('u_secret.name'), 'other');
  assert.equal(requestMessageWord(new TypeError('connection closed')), 'not a request error');
  assert.equal(requestMessageWord(undefined), 'not a request error');
  const crash = extra => seatFaults(seatRecord({ crash: { origin: 'unhandledRejection', name: 'RequestError', code: null, bearer: null, cause: null, frame: null, caller: null, ...extra } })).crash;
  assert.equal(crash({ message: 'connection disconnected' }), 'unhandledRejection RequestError / code none / cause none / at none / caller none / message connection disconnected');
  assert.equal(crash({ message: 'u_secret' }), 'unhandledRejection RequestError / code none / cause none / at none / caller none / message other');
});

// Which makers leave no stack, so that "at none" is itself evidence: resetOutbound clears its error's stack on purpose.
test('the receipt names the nats-core maker a word set points to', async () => {
  const { requestMaker } = await grade();
  assert.equal(requestMaker({ message: 'connection disconnected', cause: 'none', at: 'none' }), 'a flush or ping pending when the socket dropped (protocol.js resetOutbound)');
  assert.equal(requestMaker({ message: 'connection disconnected', cause: 'none', at: 'nats-core nats.js:463' }), 'a ping while disconnected (nats.js rtt)');
  assert.equal(requestMaker({ message: 'connection closed', cause: 'RequestError', at: 'nats-core request.js:115' }), 'a request open when the connection closed (muxsubscription.js close)');
  assert.equal(requestMaker({ message: 'from cause', cause: 'NoResponders', at: 'nats-core request.js:115' }), 'a request with no responder on its subject');
  assert.equal(requestMaker({ message: 'from cause', cause: 'PermissionViolationError', at: 'nats-core request.js:115' }), 'a request whose publish the broker refused');
  assert.equal(requestMaker({ message: 'cancelled', cause: 'none', at: 'nats-core request.js:130' }), 'a request cancelled (request.js cancel)');
  assert.equal(requestMaker({ message: 'other', cause: 'none', at: 'none' }), 'unknown');
});

// A message the closed set does not know never borrows a known maker, even with resetOutbound's own cause and frame.
test('an unseen message with no cause and no frame is an unknown maker, never resetOutbound', async () => {
  const { seatFaults, requestMaker } = await grade();
  assert.equal(requestMaker({ message: 'other', cause: 'none', at: 'none' }), 'unknown');
  for (const message of ['empty', 'from cause', 'not a request error'])
    assert.equal(requestMaker({ message, cause: 'none', at: 'none' }), 'unknown', message);
  const unseen = seatFaults(seatRecord({ crash: { origin: 'unhandledRejection', name: 'RequestError', code: null, bearer: null, cause: null, frame: null, caller: null, message: 'connection dropped' } }));
  assert.equal(unseen.maker, 'unknown');
  assert.match(unseen.crash, / \/ message other$/);
});

// A broker refusal names the operation and the subject. Only the operation and the subject's FAMILY are kept: the family is the
// shape core's own subject builders give, and the subject itself, with its owner, actor and space tokens, never is.
test('a permission refusal names its operation and subject family from closed sets', async () => {
  const { refusalWords } = await grade();
  const refusal = (operation, subject) => Object.assign(new Error('permissions violation'), { name: 'PermissionViolationError', operation, subject });
  assert.deepEqual(refusalWords(refusal('publish', '$JS.API.CONSUMER.INFO.DM_s.dm_x')), { operation: 'publish', family: 'jetstream api' });
  assert.deepEqual(refusalWords(refusal('subscription', '_INBOX_u_abc-xyz.ABC.1')), { operation: 'subscription', family: 'inbox' });
  assert.deepEqual(refusalWords(refusal('publish', '$JS.ACK.DM_s.dm_x.1.2.3.4.5')), { operation: 'publish', family: 'jetstream ack' });
  assert.deepEqual(refusalWords(refusal('publish', '$KV.cotal_presence_s.u_x.y')), { operation: 'publish', family: 'kv write' });
  assert.deepEqual(refusalWords(refusal('weird', 'u_secret.anything')), { operation: 'other', family: 'other' });
  assert.deepEqual(refusalWords(new TypeError('x')), undefined);
});

test('an unknown subject reads as family other', async () => {
  const { refusalWords } = await grade();
  for (const subject of ['', 'cotal', 'cotal.s', 'cotal.s.nothing.a.b', 'evil.cotal.s.inst.a.b.c.d', 'u_secret', undefined])
    assert.equal(refusalWords(Object.assign(new Error(''), { name: 'PermissionViolationError', operation: 'publish', subject })).family, 'other', String(subject));
});

// The table is checked against what core's builders actually write, so a renamed route fails here instead of reading "other".
test('each cotal subject family is the second token core\'s own builder writes', async () => {
  const { refusalWords, cotalRouteFamilies } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const o = 'u_' + 'a'.repeat(26), a = 'agent', uid = 'l'.repeat(26);
  const built = {
    unicast: c.unicastSubject('s', o, a, o, a), anycast: c.anycastSubject('s', 'role', o, a), take: c.takeSubject('s', 'role', o, a),
    control: c.controlServiceSubject('s', c.CONTROL_DELIVERY, o, a), liveness: c.livenessSubject('s', c.LIVENESS_PLANES[0], o, a),
    delivery: c.dlvSubject('s', o, a, uid), channel: c.chatSubject('s', o, a, 'general'),
  };
  const want = { unicast: 'unicast', anycast: 'anycast', take: 'anycast take', control: 'control', liveness: 'liveness', delivery: 'plane-3 delivery', channel: 'channel' };
  for (const [builder, subject] of Object.entries(built)) {
    assert.ok(subject.startsWith('cotal.s.'), `${builder} builds under cotal.<space>`);
    assert.equal(refusalWords(Object.assign(new Error(''), { name: 'PermissionViolationError', operation: 'publish', subject })).family, want[builder], builder);
  }
  assert.ok(Object.keys(cotalRouteFamilies).length >= Object.keys(want).length);
});

test('the crash line carries the refusal words, and the seat computes them itself', async () => {
  const { seatFaults } = await grade();
  const crash = refusal => seatFaults(seatRecord({ crash: { origin: 'unhandledRejection', name: 'RequestError', code: null, bearer: null, cause: 'PermissionViolationError',
    frame: { pkg: 'nats-core', file: 'request.js', line: 115 }, caller: null, message: 'from cause', ...(refusal === undefined ? {} : { refusal }) } })).crash;
  assert.match(crash({ operation: 'publish', family: 'jetstream api' }), / \/ refused publish jetstream api$/);
  assert.match(crash({ operation: 'nope', family: 'u_secret' }), / \/ refused other other$/);
  assert.doesNotMatch(crash(undefined), /refused/, 'an older record reads as before');
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes('const refusal=(${refusalWords.toString()})(error?.cause,${cotalRouteFamiliesSource});'));
});

// A broker grant changes only when a connection re-authenticates, so the seat counts its connections' status events. Counts
// only: no server address and no error text.
test('the seat\'s connection events read as counts by closed type', async () => {
  const { seatConnectionWord } = await grade();
  const conn = connection => seatRecord(connection === undefined ? {} : { connection });
  assert.equal(seatConnectionWord(conn({ connections: 1, disconnect: 1, reconnect: 1, reconnecting: 0, error: 2, other: 0 })),
    'connections 1, disconnect 1, reconnect 1, reconnecting 0, error 2, other 0');
  assert.equal(seatConnectionWord(conn({ connections: 3, disconnect: 0, reconnect: 0, reconnecting: 0, error: 0, other: 5 })),
    'connections 3, disconnect 0, reconnect 0, reconnecting 0, error 0, other 5');
  assert.equal(seatConnectionWord(conn({ connections: 1, disconnect: -1, reconnect: 0, reconnecting: 0, error: 0, other: 0 })), 'unread');
  assert.equal(seatConnectionWord(conn({ connections: 1, disconnect: 0, reconnect: 0, reconnecting: 0, error: 0, other: 0, server: 'nats://x' })), 'unread', 'no extra field');
});

test('an older seat record without connection counts reads unread, never zero', async () => {
  const { seatConnectionWord } = await grade();
  assert.equal(seatConnectionWord(seatRecord({})), 'unread');
  assert.equal(seatConnectionWord(undefined), 'unread');
  assert.equal(seatConnectionWord('{"received":'), 'unread');
});

test('an unknown status type counts as other, and the seat keeps no server or error text', async () => {
  const { seatStatusCounter } = await grade();
  const counts = { connections: 0, disconnect: 0, reconnect: 0, reconnecting: 0, error: 0, other: 0 };
  const count = seatStatusCounter(counts);
  for (const s of [{ type: 'disconnect', server: 'nats://10.0.0.1:4222' }, { type: 'reconnect', server: 'x' }, { type: 'reconnecting' },
    { type: 'error', error: new Error('Permissions Violation for Publish to "u_secret"') }, { type: 'ping' }, { type: 'staleConnection' },
    { type: 'ldm' }, { type: 'u_secret' }, {}, null]) count(s);
  assert.deepEqual(counts, { connections: 0, disconnect: 1, reconnect: 1, reconnecting: 1, error: 1, other: 6 });
  assert.ok(!JSON.stringify(counts).includes('nats://') && !JSON.stringify(counts).includes('secret'));
});

test('the receipt prints the connection counts without grading them', async () => {
  const { seatFaults } = await grade();
  const faults = seatFaults(seatRecord({ connection: { connections: 2, disconnect: 1, reconnect: 1, reconnecting: 0, error: 1, other: 3 } }));
  const lines = gradeReceipt(timer({ seatFaults: faults }));
  assert.ok(lines.includes('seat connection (not graded): connections 2, disconnect 1, reconnect 1, reconnecting 0, error 1, other 3'));
  assert.ok(gradeReceipt(timer({ seatFaults: seatFaults(seatRecord({})) })).includes('seat connection (not graded): unread'));
  assert.match(line(lines, 'c'), /: PASS$/);
});

test('the seat counts its connections through the endpoint\'s own onConnection option, running the grade module\'s counter', async () => {
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes('onConnection:nc=>{record.connection.connections++;save();'));
  assert.ok(proof.includes('void (async()=>{const count=(${seatStatusCounter.toString()})(record.connection,record.connectionTypes,record.connectionOrder);for await(const s of nc.status()){count(s);save();}})().catch(()=>{});}'));
});

// After a reconnect the grant is re-minted for the new connection, whose history-reader names differ from the old one's. A refused
// JetStream consumer subject is compared with the names each of the seat's observed connections would use, built with core's own
// shipped builders. Only the outcome word is kept: never the name, the ids or the subject.
const SERVER_A = 'N' + 'A'.repeat(55), SERVER_B = 'N' + 'B'.repeat(55);
const OWNER = 'u_' + 'a'.repeat(26), ACTOR = 'seat', UID = 'l'.repeat(26);
const seat = { owner: OWNER, actor: ACTOR, uid: UID };
test('a refused consumer subject is matched against the reader names of each connection the seat had', async () => {
  const { readerNameWord } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const connections = [{ server_id: SERVER_A, client_id: 7 }, { server_id: SERVER_B, client_id: 9 }];
  const consumer = (op, name) => `$JS.API.CONSUMER.${op}.CHAT_s.${name}`;
  const nameOf = (info, slot) => c.historyReaderConsumer(c.calloutReaderId(info.server_id, info.client_id), slot);
  const word = (subject, seen = connections) => readerNameWord({ family: 'jetstream api', subject }, seen, c, seat);
  assert.equal(word(consumer('INFO', nameOf(connections[1], 3))), 'current connection');
  assert.equal(word(consumer('DELETE', nameOf(connections[0], 0))), 'an earlier connection');
  assert.equal(word(`$JS.API.CONSUMER.CREATE.CHAT_s.${nameOf(connections[0], 7)}.cotal.s.chat.>`), 'an earlier connection', 'a filtered create');
  assert.equal(word(consumer('INFO', 'dm_u_x-agent-l')), 'other');
  assert.equal(word(consumer('INFO', nameOf({ server_id: SERVER_A, client_id: 99 }, 0))), 'a history-reader name for another reader id');
  assert.equal(word('$JS.API.STREAM.INFO.CHAT_s'), 'not a consumer subject');
  assert.equal(readerNameWord({ family: 'kv write', subject: consumer('INFO', nameOf(connections[1], 0)) }, connections, c, seat), 'not a consumer subject', 'a non-JS family');
  assert.equal(word(consumer('INFO', nameOf(connections[1], 3)), []), 'unread', 'onConnection never fired');
});

test('the reader names come from core\'s shipped builders, so a renamed builder fails here', async () => {
  const { readerNameWord } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const info = { server_id: SERVER_A, client_id: 7 };
  const name = c.historyReaderConsumer(c.calloutReaderId(info.server_id, info.client_id), 2);
  assert.match(name, /^hist_/);
  const renamed = { ...c, historyReaderConsumer: (id, slot) => `reader_${id}_${slot}` };
  assert.equal(readerNameWord({ family: 'jetstream api', subject: `$JS.API.CONSUMER.INFO.CHAT_s.${name}` }, [info], renamed, seat),
    'other', 'names built by a different builder do not match');
});

test('the receipt prints the reader-name word on the crash line, and the seat keeps no name, id or subject', async () => {
  const { seatFaults } = await grade();
  const crash = refusal => seatFaults(seatRecord({ crash: { origin: 'unhandledRejection', name: 'RequestError', code: null, bearer: null, cause: 'PermissionViolationError',
    frame: null, caller: null, message: 'from cause', refusal } })).crash;
  assert.match(crash({ operation: 'publish', family: 'jetstream api', reader: 'an earlier connection' }), / \/ refused publish jetstream api \/ reader name an earlier connection$/);
  assert.match(crash({ operation: 'publish', family: 'jetstream api', op: 'MSG.NEXT', reader: 'the seat\'s own consumer' }), / \/ refused publish jetstream api \/ consumer op MSG.NEXT \/ reader name the seat's own consumer$/);
  assert.match(crash({ operation: 'publish', family: 'jetstream api', op: 'STEPDOWN', reader: 'other' }), / \/ consumer op other \/ reader name other$/);
  assert.match(crash({ operation: 'publish', family: 'jetstream api', reader: 'hist_N_1' }), / \/ reader name other$/);
  assert.doesNotMatch(crash({ operation: 'publish', family: 'jetstream api' }), /reader name/, 'an older record reads as before');
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes('op:(${consumerOpWord.toString()})(error?.cause?.subject),stream:(${consumerStreamWord.toString()})(error?.cause?.subject,{dmStream,dlvStream,chatStream,taskStream},e.COTAL_SPACE),reader:(${readerNameWord.toString()})({family:refusal?.family,subject:error?.cause?.subject},readerConnections,{historyReaderConsumer,calloutReaderId,HISTORY_READERS,dmDurable,dlvDurable,chatHistDurable,taskDurable},{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,uid:e.COTAL_LIFECYCLE_UID,role:e.COTAL_ROLE||undefined})'));
});

// The consumer name sits at a different token for each JetStream consumer op, so the op is read first, as a closed word, and the
// name taken from that op's own position. A refused name that is not one of this seat's connections' reader names is then told
// apart by what it is, comparing only against names core's own exported builders make.
test('the refused consumer op reads as a closed word', async () => {
  const { consumerOpWord } = await grade();
  for (const [subject, op] of [
    ['$JS.API.CONSUMER.INFO.CHAT_s.x', 'INFO'], ['$JS.API.CONSUMER.CREATE.CHAT_s.x', 'CREATE'], ['$JS.API.CONSUMER.CREATE.CHAT_s.x.cotal.s.chat.>', 'CREATE'],
    ['$JS.API.CONSUMER.DURABLE.CREATE.DM_s.x', 'DURABLE.CREATE'], ['$JS.API.CONSUMER.DELETE.CHAT_s.x', 'DELETE'],
    ['$JS.API.CONSUMER.MSG.NEXT.DM_s.x', 'MSG.NEXT'], ['$JS.API.CONSUMER.LEADER.STEPDOWN.DM_s.x', 'other'], ['$JS.API.CONSUMER.PAUSE.DM_s.x', 'other'],
    ['$JS.API.CONSUMER.LIST.DM_s', 'other'], ['$JS.API.STREAM.INFO.DM_s', 'not a consumer subject'], ['u_secret', 'not a consumer subject'], [undefined, 'not a consumer subject'],
  ]) assert.equal(consumerOpWord(subject), op, String(subject));
});

test('the reader name is taken from each op\'s own position, so MSG.NEXT reads the name and not the stream', async () => {
  const { readerNameWord } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const info = { server_id: SERVER_A, client_id: 7 };
  const name = c.historyReaderConsumer(c.calloutReaderId(info.server_id, info.client_id), 4);
  const word = subject => readerNameWord({ family: 'jetstream api', subject }, [info], c, seat);
  assert.equal(word(`$JS.API.CONSUMER.MSG.NEXT.CHAT_s.${name}`), 'current connection');
  assert.equal(word(`$JS.API.CONSUMER.DURABLE.CREATE.CHAT_s.${name}`), 'current connection');
  assert.equal(word(`$JS.API.CONSUMER.LEADER.STEPDOWN.CHAT_s.${name}`), 'name not read for this op');
});

test('a reader name that is none of this seat\'s connections is told apart by what it is', async () => {
  const { readerNameWord } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const connections = [{ server_id: SERVER_A, client_id: 7 }, { server_id: SERVER_B, client_id: 9 }];
  const word = (name, op = 'INFO', seen = connections) => readerNameWord({ family: 'jetstream api', subject: `$JS.API.CONSUMER.${op}.DM_s.${name}` }, seen, c, seat);
  const reader = (info, slot) => c.historyReaderConsumer(c.calloutReaderId(info.server_id, info.client_id), slot);
  assert.equal(word(reader(connections[1], 0)), 'current connection');
  assert.equal(word(reader(connections[0], 5)), 'an earlier connection');
  assert.equal(word(reader({ server_id: SERVER_A, client_id: 99 }, 0)), 'a history-reader name for another reader id');
  assert.equal(word(c.dmDurable(OWNER, ACTOR, UID), 'MSG.NEXT'), 'the seat\'s own consumer');
  assert.equal(word(c.dlvDurable(OWNER, ACTOR, UID)), 'the seat\'s own consumer');
  assert.equal(word(c.chatHistDurable(OWNER, ACTOR, UID), 'DELETE'), 'the seat\'s own consumer');
  assert.equal(word(c.dmDurable(OWNER, 'peer', UID)), 'other', 'a peer\'s consumer is not the seat\'s own');
  assert.equal(word('svc_worker'), 'other');
  assert.equal(word(reader(connections[1], 0), 'INFO', []), 'unread', 'a reader name with no connection observed');
  assert.equal(word(c.dmDurable(OWNER, ACTOR, UID), 'INFO', []), 'the seat\'s own consumer', 'its own consumer needs no connection');
});

test('every comparison uses core\'s exported builders, so a renamed builder fails here', async () => {
  const { readerNameWord } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const info = { server_id: SERVER_A, client_id: 7 };
  const subject = name => `$JS.API.CONSUMER.INFO.DM_s.${name}`;
  const own = c.dmDurable(OWNER, ACTOR, UID), other = c.historyReaderConsumer(c.calloutReaderId(SERVER_A, 99), 0);
  assert.equal(readerNameWord({ family: 'jetstream api', subject: subject(own) }, [info], { ...c, dmDurable: () => 'renamed' }, seat), 'other');
  assert.equal(readerNameWord({ family: 'jetstream api', subject: subject(other) }, [info], { ...c, historyReaderConsumer: (id, slot) => `reader-${id}-${slot}` }, seat), 'other');
});

// Each layout of the consumer API, in the real forms jetstream builds (jsmconsumer_api.js, consumer.js): the name follows the
// stream, after a one-token op or a two-token one.
test('each consumer API layout yields the consumer name, never the stream', async () => {
  const { consumerLayout } = await grade();
  for (const [subject, op, stream, name] of [
    ['$JS.API.CONSUMER.INFO.DM_s.dm_x', 'INFO', 'DM_s', 'dm_x'],
    ['$JS.API.CONSUMER.CREATE.DM_s.dm_x', 'CREATE', 'DM_s', 'dm_x'],
    ['$JS.API.CONSUMER.DELETE.DM_s.dm_x', 'DELETE', 'DM_s', 'dm_x'],
    ['$JS.API.CONSUMER.CREATE.CHAT_s.hist_x_1.cotal.s.chat.>', 'CREATE', 'CHAT_s', 'hist_x_1'],
    ['$JS.API.CONSUMER.MSG.NEXT.DM_s.dm_x', 'MSG.NEXT', 'DM_s', 'dm_x'],
    ['$JS.API.CONSUMER.DURABLE.CREATE.DM_s.dm_x', 'DURABLE.CREATE', 'DM_s', 'dm_x'],
  ]) assert.deepEqual(consumerLayout(subject), { op, stream, name }, subject);
  // Other two-token ops are not read for a name; jetstream 3.4.0 ships none besides MSG.NEXT and DURABLE.CREATE.
  assert.deepEqual(consumerLayout('$JS.API.CONSUMER.LEADER.STEPDOWN.DM_s.dm_x'), { op: 'other', stream: undefined, name: undefined });
  assert.equal(consumerLayout('$JS.API.STREAM.INFO.DM_s'), undefined);
});

// The refused subject's stream reads as a closed word, compared only with the stream core's exported builder names for this space.
// Core exports a builder for each stream a seat's own consumers live on: DM (dmStream), Plane-3 delivery (dlvStream) and the chat
// stream its chat-history reader reads (chatStream; provision-permissions.ts :466, :494). The presence bucket's stream has none.
test('the refused stream also reads as the seat\'s delivery or chat-history stream, each by core\'s exported builder', async () => {
  const { consumerStreamWord } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const word = (stream, builders = c) => consumerStreamWord(`$JS.API.CONSUMER.MSG.NEXT.${stream}.x`, builders, 'proof_space');
  assert.equal(word(c.dlvStream('proof_space')), 'the seat\'s delivery stream');
  assert.equal(word(c.chatStream('proof_space')), 'the seat\'s chat-history stream');
  assert.equal(word(c.dlvStream('other_space')), 'other');
  assert.equal(word(c.inboxStream('proof_space')), 'other', 'a stream with no word reads other');
  assert.equal(word(`KV_${c.presenceBucket('proof_space')}`), 'other', 'no builder for the presence bucket\'s stream, so no word');
  assert.equal(word(c.dlvStream('proof_space'), { ...c, dlvStream: () => 'renamed' }), 'other');
  assert.equal(word(c.chatStream('proof_space'), { ...c, chatStream: () => 'renamed' }), 'other');
});

test('the refused consumer stream is the seat\'s DM stream or other, by core\'s own builder', async () => {
  const { consumerStreamWord } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const word = (subject, builders = c) => consumerStreamWord(subject, builders, 'proof_space');
  assert.equal(word(`$JS.API.CONSUMER.MSG.NEXT.${c.dmStream('proof_space')}.dm_x`), 'the seat\'s DM stream');
  assert.equal(word(`$JS.API.CONSUMER.INFO.${c.dmStream('proof_space')}.dm_x`), 'the seat\'s DM stream');
  assert.equal(word(`$JS.API.CONSUMER.INFO.${c.dmStream('other_space')}.dm_x`), 'other', 'another space\'s DM stream');
  assert.equal(word(`$JS.API.CONSUMER.INFO.${c.chatStream('other_space')}.hist_x_1`), 'other', 'another space\'s chat stream');
  assert.equal(word('$JS.API.CONSUMER.LEADER.STEPDOWN.DM_s.dm_x'), 'stream not read for this op');
  assert.equal(word('$JS.API.STREAM.INFO.DM_s'), 'not a consumer subject');
  assert.equal(word(`$JS.API.CONSUMER.INFO.${c.dmStream('proof_space')}.dm_x`, { ...c, dmStream: () => 'renamed' }), 'other', 'a renamed builder fails here');
});

test('the crash line carries the stream word, and the seat computes it with its own space', async () => {
  const { seatFaults } = await grade();
  const crash = refusal => seatFaults(seatRecord({ crash: { origin: 'unhandledRejection', name: 'RequestError', code: null, bearer: null, cause: 'PermissionViolationError',
    frame: null, caller: null, message: 'from cause', refusal } })).crash;
  assert.match(crash({ operation: 'publish', family: 'jetstream api', op: 'MSG.NEXT', stream: 'the seat\'s DM stream', reader: 'the seat\'s own consumer' }),
    / \/ consumer op MSG\.NEXT \/ stream the seat's DM stream \/ reader name the seat's own consumer$/);
  assert.match(crash({ operation: 'publish', family: 'jetstream api', op: 'INFO', stream: 'KV_x', reader: 'other' }), / \/ stream other \/ reader name other$/);
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes('stream:(${consumerStreamWord.toString()})(error?.cause?.subject,{dmStream,dlvStream,chatStream,taskStream},e.COTAL_SPACE)'));
});

// The hosted run's refusal read "consumer op INFO / stream other / reader name other". Two more of the stand-in's own resources have
// exported builders in core: the space's task stream (taskStream, subjects.ts :999) and its role's task durable (taskDurable,
// subjects.ts :1135), for the role the stand-in announces, 'worker'. The presence and channel-registry KV streams have no exported
// stream builder (only presenceBucket and channelBucket), so they get no word.
test('the refused stream reads as the space\'s task stream, by core\'s exported taskStream', async () => {
  const { consumerStreamWord } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const word = (stream, builders = c) => consumerStreamWord(`$JS.API.CONSUMER.INFO.${stream}.svc_worker`, builders, 'proof_space');
  assert.equal(word(c.taskStream('proof_space')), 'the space\'s task stream');
  assert.equal(word(c.taskStream('other_space')), 'other');
  assert.equal(word(c.taskStream('proof_space'), { ...c, taskStream: () => 'renamed' }), 'other', 'a renamed builder fails here');
  assert.equal(word(`KV_${c.presenceBucket('proof_space')}`), 'other', 'no exported stream builder for the presence bucket');
  assert.equal(word(`KV_${c.channelBucket('proof_space')}`), 'other', 'no exported stream builder for the channel registry');
});

test('the refused name reads as the role\'s task durable, by core\'s exported taskDurable for the stand-in\'s role', async () => {
  const { readerNameWord } = await grade();
  const c = await import('../packages/core/dist/index.js');
  const info = { server_id: SERVER_A, client_id: 7 };
  const word = (name, builders = c) => readerNameWord({ family: 'jetstream api', subject: `$JS.API.CONSUMER.INFO.${c.taskStream('s')}.${name}` }, [info], builders, { ...seat, role: 'worker' });
  assert.equal(word(c.taskDurable('worker')), 'the role\'s task durable');
  assert.equal(word(c.taskDurable('reviewer')), 'other', 'another role\'s durable');
  assert.equal(word(c.taskDurable('worker'), { ...c, taskDurable: () => 'renamed' }), 'other', 'a renamed builder fails here');
  assert.equal(readerNameWord({ family: 'jetstream api', subject: `$JS.API.CONSUMER.INFO.${c.taskStream('s')}.${c.taskDurable('worker')}` }, [info], c, seat),
    'other', 'no role given: no task-durable word');
});

test('the seat passes taskStream, taskDurable and the role its spawn was granted, and the crash line carries the new words', async () => {
  const { seatFaults } = await grade();
  const crash = refusal => seatFaults(seatRecord({ crash: { origin: 'unhandledRejection', name: 'RequestError', code: null, bearer: null, cause: 'PermissionViolationError',
    frame: null, caller: null, message: 'from cause', refusal } })).crash;
  assert.match(crash({ operation: 'publish', family: 'jetstream api', op: 'INFO', stream: 'the space\'s task stream', reader: 'the role\'s task durable' }),
    / \/ consumer op INFO \/ stream the space's task stream \/ reader name the role's task durable$/);
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes('stream:(${consumerStreamWord.toString()})(error?.cause?.subject,{dmStream,dlvStream,chatStream,taskStream},e.COTAL_SPACE)'));
  assert.ok(proof.includes('{historyReaderConsumer,calloutReaderId,HISTORY_READERS,dmDurable,dlvDurable,chatHistDurable,taskDurable},{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,uid:e.COTAL_LIFECYCLE_UID,role:e.COTAL_ROLE||undefined})'));
  assert.ok(!proof.includes("role:'worker'"), 'no constant role');
});

// The run counted "error 1, other 1". The "other" events are now named by nats-core 3.4.0's own status types (heartbeats.js :53,
// nats.js :111, protocol.js :428-762, :954), and every event is placed relative to the refusal: the first status error carrying a
// PermissionViolationError, which is how the broker's -ERR reaches the client (protocol.js :675-692). No names, subjects or times.
const STATUS = s => ({ type: s });
test('each status event that is not a named count is counted by its nats-core type, the rest as other', async () => {
  const { seatStatusCounter } = await grade();
  const counts = { connections: 0, disconnect: 0, reconnect: 0, reconnecting: 0, error: 0, other: 0 };
  const types = {}, order = { before: {}, refusal: {}, after: {} };
  const count = seatStatusCounter(counts, types, order);
  for (const s of ['ping', 'ping', 'staleConnection', 'ldm', 'update', 'slowConsumer', 'forceReconnect', 'close', 'u_secret', 'disconnect']) count(STATUS(s));
  count({});
  assert.deepEqual(counts, { connections: 0, disconnect: 1, reconnect: 0, reconnecting: 0, error: 0, other: 10 }, 'the six counts are unchanged');
  assert.deepEqual(types, { ping: 2, staleConnection: 1, ldm: 1, update: 1, slowConsumer: 1, forceReconnect: 1, close: 1, other: 2 });
});

test('each status event is placed before, at or after the refusal', async () => {
  const { seatStatusCounter } = await grade();
  const counts = { connections: 0, disconnect: 0, reconnect: 0, reconnecting: 0, error: 0, other: 0 };
  const types = {}, order = { before: {}, refusal: {}, after: {} };
  const count = seatStatusCounter(counts, types, order);
  const refusal = { type: 'error', error: Object.assign(new Error('Permissions Violation for Publish to "u_secret"'), { name: 'PermissionViolationError' }) };
  count(STATUS('ping')); count({ type: 'error', error: Object.assign(new Error('x'), { name: 'ProtocolError' }) }); count(refusal);
  count(STATUS('update')); count(refusal);
  assert.deepEqual(order, { before: { ping: 1, error: 1 }, refusal: { error: 1 }, after: { update: 1, error: 1 } });
  assert.ok(!JSON.stringify(order).includes('secret'));
});

test('the order and types read as closed words, and an older or malformed record reads unread', async () => {
  const { seatConnectionTypesWord, seatConnectionOrderWord } = await grade();
  const raw = extra => seatRecord(extra);
  const types = { ping: 3, staleConnection: 0, ldm: 0, update: 1, slowConsumer: 0, forceReconnect: 0, close: 0, other: 0 };
  assert.equal(seatConnectionTypesWord(raw({ connectionTypes: types })), 'ping 3, staleConnection 0, ldm 0, update 1, slowConsumer 0, forceReconnect 0, close 0, other 0');
  assert.equal(seatConnectionTypesWord(raw({})), 'unread', 'an older record');
  assert.equal(seatConnectionTypesWord(raw({ connectionTypes: { ...types, server: 1 } })), 'unread', 'an extra field');
  assert.equal(seatConnectionTypesWord(raw({ connectionTypes: { ...types, ping: -1 } })), 'unread');
  const order = { before: { ping: 2, error: 1 }, refusal: { error: 1 }, after: {} };
  assert.equal(seatConnectionOrderWord(raw({ connectionOrder: order })), 'before the refusal: error 1, ping 2; at the refusal: error 1; after the refusal: none');
  assert.equal(seatConnectionOrderWord(raw({ connectionOrder: { before: { ping: 1 }, refusal: {}, after: {} } })),
    'before the refusal: ping 1; at the refusal: none; after the refusal: none');
  assert.equal(seatConnectionOrderWord(raw({})), 'unread');
  assert.equal(seatConnectionOrderWord(raw({ connectionOrder: { before: { 'u_secret': 1 }, refusal: {}, after: {} } })), 'unread', 'a type outside the set');
  assert.equal(seatConnectionOrderWord(raw({ connectionOrder: { before: {}, refusal: {} } })), 'unread', 'a missing phase');
});

test('the receipt prints the types and the order without grading them, and the seat keeps them', async () => {
  const { seatFaults } = await grade();
  const faults = seatFaults(seatRecord({ connection: { connections: 1, disconnect: 0, reconnect: 0, reconnecting: 0, error: 1, other: 1 },
    connectionTypes: { ping: 1, staleConnection: 0, ldm: 0, update: 0, slowConsumer: 0, forceReconnect: 0, close: 0, other: 0 },
    connectionOrder: { before: { ping: 1 }, refusal: { error: 1 }, after: {} } }));
  const lines = gradeReceipt(timer({ seatFaults: faults }));
  assert.ok(lines.includes('seat connection types (not graded): ping 1, staleConnection 0, ldm 0, update 0, slowConsumer 0, forceReconnect 0, close 0, other 0'));
  assert.ok(lines.includes('seat connection order (not graded): before the refusal: ping 1; at the refusal: error 1; after the refusal: none'));
  assert.match(line(lines, 'c'), /: PASS$/);
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes('const count=(${seatStatusCounter.toString()})(record.connection,record.connectionTypes,record.connectionOrder);'));
  assert.ok(proof.includes('connectionTypes:{ping:0,staleConnection:0,ldm:0,update:0,slowConsumer:0,forceReconnect:0,close:0,other:0},connectionOrder:{before:{},refusal:{},after:{}}'));
});

// The stand-in's card role is the role its spawn was granted, not a constant. The Manager hands the granted role to the
// connector as LaunchOpts.role (seat-start.ts :971, the same `role` it provisions at :848), and every product connector
// exports it as COTAL_ROLE (connector-opencode extension.ts :382, read back by connector-core config.ts :418). The fixture
// connector does the same, and the seat reads it.
test('the fixture connector passes the spawn\'s granted role as COTAL_ROLE, the way product connectors do, and nothing when it has none', async () => {
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  const launch = proof.slice(proof.indexOf('buildLaunch: o =>'), proof.indexOf('} }),', proof.indexOf('buildLaunch: o =>')));
  assert.ok(launch.includes('...(o.role ? { COTAL_ROLE: o.role } : {}),'));
  assert.ok(!/COTAL_ROLE: '/.test(launch), 'never a constant');
});

// The role case is read from the endpoint's own card after construction, against the role the spawn handed the seat. With no
// role, startConsumers skips the TASK bind (endpoint-consumers.ts :154 guards on card.role), so (c) could pass with the bind
// never run: the receipt says so. Whether ep.start() completed is recorded too, with the start's own outcome unchanged.
test('the seat announces the role from its spawn, or none, and records the role case from the endpoint\'s own card', async () => {
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes("card:{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,name:e.COTAL_NAME,...(e.COTAL_ROLE?{role:e.COTAL_ROLE}:{}),kind:'agent'}"));
  assert.ok(proof.includes(`record.cardRole=e.COTAL_ROLE?(ep.card.role===e.COTAL_ROLE?"card role matches the spawn's":'mismatch'):(ep.card.role?'mismatch':'no role (bind skipped)');save();`),
    'double quotes: inside the seat\'s template literal a \\\' would lose its backslash and the seat would not parse');
  assert.ok(!proof.includes("'from the spawn'"));
});

test('the seat records whether ep.start() completed, and a refused start still rejects as before', async () => {
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes("await ep.start().then(()=>{record.start='started';save();},error=>{record.start='start refused';try{save();}catch{}throw error;});"));
  assert.ok(!proof.includes(';await ep.start();'), 'the bare start is replaced, not doubled');
});

test('the receipt prints the role case and the start as closed words, never a role name', async () => {
  const { seatFaults, seatCardRoleWord, seatStartWord } = await grade();
  for (const w of ['card role matches the spawn\'s', 'no role (bind skipped)', 'mismatch']) assert.equal(seatCardRoleWord(seatRecord({ cardRole: w })), w);
  assert.equal(seatCardRoleWord(seatRecord({})), 'unread', 'an older record');
  assert.equal(seatCardRoleWord(seatRecord({ cardRole: 'default' })), 'unread', 'a role name is never printed');
  assert.equal(seatCardRoleWord(seatRecord({ cardRole: 'from the spawn' })), 'unread');
  assert.equal(seatCardRoleWord('{'), 'unread');
  for (const w of ['started', 'start refused']) assert.equal(seatStartWord(seatRecord({ start: w })), w);
  assert.equal(seatStartWord(seatRecord({})), 'unread', 'not started yet, or an older record');
  assert.equal(seatStartWord(seatRecord({ start: 'u_secret' })), 'unread');
  const lines = gradeReceipt(timer({ seatFaults: seatFaults(seatRecord({ cardRole: 'card role matches the spawn\'s', start: 'started' })) }));
  assert.ok(lines.includes('seat card role: card role matches the spawn\'s'));
  assert.ok(lines.includes('seat start: started'));
  assert.ok(!lines.some(l => l.startsWith('(c) note: the role bind')), 'a matching role carries no note');
  assert.match(line(lines, 'c'), /: PASS$/);
  assert.ok(gradeReceipt(timer({ seatFaults: seatFaults(seatRecord({ cardRole: 'u_secret' })) })).includes('seat card role: unread'));
});

test('a (c) pass with no role on the card says the role bind was not exercised', async () => {
  const { seatFaults } = await grade();
  const note = '(c) note: the role bind was not exercised (no role on the card, so the seat skipped the TASK bind); this PASS does not cover it';
  const skipped = gradeReceipt(timer({ seatFaults: seatFaults(seatRecord({ cardRole: 'no role (bind skipped)', start: 'started' })) }));
  assert.match(line(skipped, 'c'), /: PASS$/, '(c) is graded as before');
  assert.ok(skipped.includes(note));
  assert.ok(skipped.indexOf(note) > skipped.findIndex(l => l.startsWith('(c) same seat')), 'printed with the verdict');
  const failed = gradeReceipt(timer({ rows: [], seatFaults: seatFaults(seatRecord({ cardRole: 'no role (bind skipped)' })) }));
  assert.doesNotMatch(line(failed, 'c'), /: PASS$/);
  assert.ok(!failed.includes(note), 'only a pass carries the note');
});

test('the seat records the message word by running the grade module\'s own matcher', async () => {
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes('message:(${requestMessageWord.toString()})(error)'));
});

test('the frame allowlist is built from the files the packages ship', async () => {
  const { seatFrameFiles } = await grade();
  const { readdirSync } = await import('node:fs');
  const shipped = dir => readdirSync(new URL(dir, import.meta.url)).filter(name => name.endsWith('.js')).sort();
  assert.deepEqual([...seatFrameFiles.core].sort(), shipped('../packages/core/dist/'));
  for (const pkg of ['nats-core', 'jetstream', 'kv', 'transport-node']) for (const lib of ['lib', 'lib/esm'])
    assert.deepEqual([...seatFrameFiles[pkg]].sort(), shipped(`../packages/core/node_modules/@nats-io/${pkg}/${lib}/`), `${pkg} ${lib}`);
});

test('the seat records its caller frame by running the grade module\'s own reader', async () => {
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes('caller:(${seatCrashFrame.toString()})(error?.stack,${callerPlacesSource})'));
});

test('the seat records the frame from its own stack, without the path or the message', async () => {
  const { seatCrashFrame } = await grade();
  const core = '/home/runner/work/Cotal/Cotal/packages/core/dist/';
  const nats = '/home/runner/work/Cotal/Cotal/node_modules/.pnpm/@nats-io+nats-core@3.4.0/node_modules/@nats-io/nats-core/lib/';
  const stack = [
    'RequestError: secret message u_abc',
    '    at /tmp/cotal-update-proof-x/connector/seat.mjs:1:900',
    `    at RequestImpl.resolver (${nats}request.js:115:27)`,
    `    at async Presence.writePresence (file://${core}endpoint-presence.js:444:5)`,
  ].join('\n');
  assert.deepEqual(seatCrashFrame(stack), { pkg: 'nats-core', file: 'request.js', line: 115 });
  // What core imports is each package's ES module.
  const { readFileSync } = await import('node:fs');
  for (const pkg of ['nats-core', 'jetstream', 'kv', 'transport-node']) {
    const manifest = new URL(`../packages/core/node_modules/@nats-io/${pkg}/package.json`, import.meta.url);
    const entry = new URL(JSON.parse(readFileSync(manifest, 'utf8')).exports['.'].import.default, manifest);
    assert.deepEqual(seatCrashFrame(`E\n    at x (${entry}:3:1)`), { pkg, file: 'mod.js', line: 3 });
  }
  assert.deepEqual(seatCrashFrame(`E\n    at x (file://${core}endpoint-presence.js:444:5)`), { pkg: 'core', file: 'endpoint-presence.js', line: 444 });
  assert.equal(seatCrashFrame('E\n    at /tmp/seat.mjs:1:1'), null);
  assert.equal(seatCrashFrame(undefined), null);
});

test('a frame in a packed file is named by the module it came from', async () => {
  const { seatCrashFrame, seatFaults } = await grade();
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const root = mkdtempSync(join(tmpdir(), 'packed frames (x86) '));
  try {
    const core = join(root, 'node_modules/@cotal-ai/core/dist'), nats = join(root, 'node_modules/@nats-io/nats-core/lib/esm');
    mkdirSync(core, { recursive: true }); mkdirSync(nats, { recursive: true });
    writeFileSync(join(core, 'packed-A1B2.js'), ['import "x";', '// dist/subjects.js', 'one();', '// a note about dist/index.js', 'two();', '// dist/endpoint-presence.js', 'three();'].join('\n'));
    writeFileSync(join(core, 'index.js'), 'export * from "./endpoint.js";\n// dist/unknown.js\nfour();\n');
    writeFileSync(join(nats, 'mod.js'), '// ../../../.pnpm/@nats-io+nats-core@3.5.0/node_modules/@nats-io/nats-core/lib/esm/nats.js\nfive();\n// lib/esm/request.js\nsix();\n');
    const at = (file, line) => seatCrashFrame(`E: secret\n    at x (file://${encodeURI(file)}:${line}:5)`);
    assert.deepEqual(at(join(core, 'packed-A1B2.js'), 5), { pkg: 'core', file: 'subjects.js', line: 5, packed: true });
    assert.deepEqual(at(join(core, 'packed-A1B2.js'), 7), { pkg: 'core', file: 'endpoint-presence.js', line: 7, packed: true });
    assert.deepEqual(seatCrashFrame(`E\n    at ${join(nats, 'mod.js')}:2:1`), { pkg: 'nats-core', file: 'nats.js', line: 2, packed: true });
    assert.deepEqual(seatCrashFrame(`E\n    at async Endpoint.start (${join(nats, 'mod.js')}:4:1)`), { pkg: 'nats-core', file: 'request.js', line: 4, packed: true });
    assert.deepEqual(at(join(core, 'packed-A1B2.js'), 1), { pkg: 'core', file: 'packed-A1B2.js', line: 1 }, 'above the first module there is no name');
    const crash = frame => seatFaults(seatRecord({ crash: { origin: 'uncaughtException', name: 'Error', frame } })).crash;
    assert.deepEqual([at(join(core, 'packed-A1B2.js'), 7), at(join(core, 'index.js'), 3), at(join(core, 'packed-A1B2.js'), 1)].map(frame => crash(frame).split(' / at ')[1]),
      ['core endpoint-presence.js:7 of the packed file', 'other', 'other']);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('the errors the seat endpoint emitted are counted by closed class, the rest as other', async () => {
  const { seatFaults } = await grade();
  assert.equal(seatFaults(seatRecord({})).emitted, 'none');
  assert.equal(seatFaults(seatRecord({ emitted: {} })).emitted, 'none');
  assert.equal(seatFaults(seatRecord({ emitted: { TimeoutError: 2, AuthorizationError: 1, 'u_secret.name': 3, Error: 1 } })).emitted,
    'AuthorizationError 1, Error 1, TimeoutError 2, other 3');
  assert.equal(seatFaults(seatRecord({ emitted: { TimeoutError: -1 } })).emitted, 'unread');
  assert.equal(seatFaults(undefined).emitted, 'unread');
});

const reaped = cause => `2026-12-20T00:00:00.000Z seat reaped: deb_proof_worker (u_x.y, uid l1, pid 7) - ${cause}`;
test('each seat reaped line names its cause by its closed key and the exit the Manager saw', async () => {
  const { managerReapCauses } = await grade();
  const log = [
    reaped('its own process exited and this manager did not stop it; exit code 1'),
    reaped('this manager stopped it on manager shutdown; exit code 0, signal SIGTERM'),
    reaped("this manager stopped it at u_owner.alice's request; exit code 0"),
    reaped('this manager stopped it because its parent u_p.q left (recursive reap); exit detail unavailable from runtime "pty"'),
    reaped('a sentence no Manager writes; exit code 1'),
    reaped('its own process exited and this manager did not stop it; exit code 1, signal 0; diagnostic: [cotal-session] ses_secret u_x.y /home/p'),
    reaped('its own process exited and this manager did not stop it; exit code 143, signal 15; diagnostic: x'),
  ].join('\n');
  assert.equal(managerReapCauses({ current: log, rotated: null }),
    'process-exit (exit code 1) 2, stopped-shutdown (exit code 0, signal SIGTERM) 1, stopped-requested (exit code 0) 1, stopped-reap (exit unread) 1, other (exit code 1) 1, process-exit (exit code 143, signal 15) 1');
  assert.equal(managerReapCauses({ current: '', rotated: null }), 'none');
  assert.equal(managerReapCauses({ current: undefined, rotated: null }), 'unread');
});

test('the receipt prints the crash, the emitted errors and the reap causes without grading them', async () => {
  const { seatFaults } = await grade();
  const faults = seatFaults(seatRecord({ crash: { origin: 'unhandledRejection', name: 'TimeoutError', code: null, bearer: null }, emitted: { TimeoutError: 1 } }));
  const lines = gradeReceipt(timer({ seatFaults: faults, reapCauses: 'process-exit (exit code 1) 1' }));
  assert.ok(lines.includes('seat crash (not graded): unhandledRejection TimeoutError / code none'));
  assert.ok(lines.includes('seat emitted errors (not graded): TimeoutError 1'));
  assert.ok(lines.includes('seat reaped causes (not graded): process-exit (exit code 1) 1'));
  assert.match(line(lines, 'c'), /: PASS$/);
});

// Each cause key is matched by the sentence the Manager writes for it, so a changed sentence fails here, not as a silent "other".
test('each seat reaped cause is still the sentence the Manager writes', async () => {
  const { reapCauseSentences } = await grade();
  const { readFileSync } = await import('node:fs');
  const source = readFileSync(new URL('../implementations/manager/src/seat-stop.ts', import.meta.url), 'utf8');
  const keys = [...source.slice(source.indexOf('const FREE_SLOT_CAUSE_TEXT'), source.indexOf('};', source.indexOf('const FREE_SLOT_CAUSE_TEXT'))).matchAll(/^\s+"([a-z-]+)":/gm)].map(m => m[1]);
  const stops = [...source.matchAll(/case "(stopped-[a-z]+)":/g)].map(m => m[1]);
  assert.deepEqual(reapCauseSentences.map(([key]) => key).sort(), [...keys, ...new Set(stops)].sort(), 'every cause the Manager names has a key here');
  for (const [key, text] of reapCauseSentences) assert.equal(source.split(text).length - 1, 1, `${key}: seat-stop.ts writes "${text}" exactly once`);
});

// The fixture's own additions only observe: the crash stays a crash with Node's own exit status.
test('the stand-in seat observes a crash without handling it', async () => {
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes("process.on('uncaughtExceptionMonitor',"), 'the seat records its crash');
  assert.ok(!/process\.on\('(uncaughtException|unhandledRejection)',/.test(proof), 'the seat installs no handler that would recover');
});

// The proof job's exit is decided from the receipt by receiptFails, which the proof calls. A graded claim that failed or was
// not proven fails the job. NOT CLAIMED, NOT GRADED and "(not graded)" lines never do.
test('a receipt with a claim not proven fails the job, as a failed claim does', async () => {
  const { receiptFails } = await grade();
  assert.equal(receiptFails(gradeReceipt(timer({ rows: steady.map(item => ({ ...item, generation: 'none' })) }))), true, 'NOT PROVEN (c): no reading during the switch');
  assert.equal(receiptFails(gradeReceipt(timer({ rows: [...steady.slice(0, 6).map(item => ({ ...item, service: 'old' })), row(300)] }))), true, 'NOT PROVEN (b): one target reading only');
  assert.equal(receiptFails(gradeReceipt(timer({ rows: steady.map((item, index) => index === 1 || index === 2 ? { ...item, seatLifecycle: 'no-agents-field' } : item) }))), true, 'NOT PROVEN (c): an unbracketed gap');
  assert.equal(receiptFails(gradeReceipt(timer({ queued: { ...queued, seatProcessAtReply: 'gone' } }))), true, 'FAIL (c)');
  assert.equal(receiptFails(gradeReceipt(app({ noAgent: { ...app().noAgent, disable: 'started' } }))), true, 'FAIL (a3)');
});

test('the passing receipts, with their claims not made, pass the job', async () => {
  const { receiptFails } = await grade();
  const appLines = gradeReceipt(app());
  assert.ok(appLines.some(text => /^\(a\) .*: NOT CLAIMED/.test(text)) && appLines.includes('(c) continuity: NOT GRADED (no seat on this route)'));
  assert.equal(receiptFails(appLines), false, 'app: (a) NOT CLAIMED, (c) NOT GRADED');
  assert.equal(receiptFails(gradeReceipt(app({ route: 'cli' }))), false, 'cli');
  const timerLines = gradeReceipt(timer({ managerLog: 'unread', seatFaults: { crash: 'unread', emitted: 'unread' }, reapCauses: 'unread' }));
  assert.ok(timerLines.some(text => text.startsWith('connector: NOT CLAIMED')));
  assert.equal(receiptFails(timerLines), false, 'timer all PASS, with the not-graded lines unread');
});

test('the proof decides its exit with receiptFails', async () => {
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  assert.ok(proof.includes('if (receiptFails(graded)) process.exitCode = 1;'));
  assert.ok(!proof.includes('/: FAIL/.test('), 'no second copy of the decision');
});

test('the daemon log lines are printed as evidence and never decide a grade', () => {
  const journal = { 'generation changed': 1, 'activated worker': 0 };
  const lines = gradeReceipt(timer({ journal }));
  assert.ok(lines.includes('log evidence (not graded): generation changed 1, activated worker 0 (absent)'));
  assert.match(line(lines, 'b'), /: PASS$/);
});

// The seat's own counts of what it received and what it sent. A missing or partial record is not zero, and a reply still
// being published at the cutoff is inconclusive.
test('the seat event record reads as closed counts, and a missing or partial record is not zero', async () => {
  const { seatEvents } = await grade();
  const full = { received: { queued: 1, later: 1 }, replied: { queued: 1, later: 1 }, publishing: { queued: 0, later: 0 }, publishFailed: 0 };
  assert.deepEqual(seatEvents(JSON.stringify(full)), { state: 'read', ...full });
  assert.deepEqual(seatEvents(undefined), { state: 'missing' });
  assert.deepEqual(seatEvents('{"received":'), { state: 'partial' });
  assert.deepEqual(seatEvents(JSON.stringify({ received: { queued: 1 } })), { state: 'partial' });
  assert.deepEqual(seatEvents(JSON.stringify({ ...full, received: { queued: -1, later: 0 } })), { state: 'partial' });
});

test('the later turn says where it stopped, from the seat record', async () => {
  const { laterTurnWord } = await grade();
  const events = (later, replied, publishing = 0) => ({ state: 'read', received: { queued: 1, later }, replied: { queued: 1, later: replied },
    publishing: { queued: 0, later: publishing }, publishFailed: 0 });
  for (const [label, record, seen, word] of [
    ['answered', events(1, 1), 1, 'answered'],
    ['not received by the seat', events(0, 0), 0, 'not-received'],
    ['received, not yet sent', events(1, 0), 0, 'not-sent'],
    ['sent, not seen in time', events(1, 1), 0, 'sent-not-seen'],
    ['still publishing at the cutoff', events(1, 0, 1), 0, 'inconclusive'],
    ['the record missing', { state: 'missing' }, 0, 'record-missing'],
    ['the record partial', { state: 'partial' }, 0, 'record-partial'],
  ]) assert.equal(laterTurnWord(record, seen), word, label);
});

test('the Manager adopting the seat is counted from its own unit, and its process and instance print apart', () => {
  const rows = steady.map(item => ({ ...item, managerProcess: item.at >= 120 ? 'new' : 'same', managerInstance: item.at >= 120 ? 'new' : 'same' }));
  const lines = gradeReceipt(timer({ rows, journal: { 'adopted the seat': 1 } }));
  assert.ok(lines.includes('log evidence (not graded): adopted the seat 1'));
  assert.ok(lines.includes('manager at final: target, process new, instance new'));
});

// A reading that did not read the seat is never same, and the receipt counts every reading by its word, so a FAIL for a
// missing field is told apart from a FAIL for a changed seat.
test('the receipt counts the seat readings by word, and a reading with no agents field and no process pin never passes', () => {
  const rows = steady.map((item, index) => index === 1 || index === 2 ? { ...item, seatLifecycle: 'no-agents-field' } : item);
  const lines = gradeReceipt(timer({ rows }));
  assert.ok(lines.includes('seat readings: same 5, no-agents-field 2'));
  assert.doesNotMatch(line(lines, 'c'), /: PASS$/);
  assert.match(line(lines, 'c'), /: NOT PROVEN \(no agents field at 5 s, and the seat process pin was not read\)$/);
  assert.ok(gradeReceipt(timer()).includes('seat readings: same 7'));
});

// Continuity is proven only by readings taken while the service switched to the new worker; a switch no reading caught
// proves nothing.
test('continuity is not proven when no reading fell inside the switch', () => {
  assert.ok(gradeReceipt(timer()).includes('readings during the switch: 2'));
  const rows = steady.map(item => ({ ...item, generation: 'none' }));
  const lines = gradeReceipt(timer({ rows }));
  assert.ok(lines.includes('readings during the switch: 0'));
  assert.match(line(lines, 'c'), /: NOT PROVEN \(no reading during the switch\)$/);
});

// The fixed grid can miss the switch: run 50619586751 read "waiting other" at 30 s and "waiting none" at 60 s. One status-watch,
// opened before the timer can fire, gets a push on every generation change (server.ts notifyStatusWatchers), so the switch is
// seen as it happens. Its switch rows are kept apart from the fixed rows: (b) never sees them, and (c) grades them by its rule.
const pushed = (at, extra = {}) => ({ at, service: 'old', generation: 'none', seatLifecycle: 'same', seatAlive: 'yes', seatPin: 'same', ...extra });
const quiet = steady.map(item => ({ ...item, generation: item.at >= 60 ? 'none' : item.at >= 30 ? 'other' : item.generation === 'preparing' || item.generation === 'verifying' ? 'none' : item.generation }));
test('the switch watch keeps only its preparing and verifying pushes and says whether it held, dropped or was unread', async () => {
  const { switchWatch } = await grade();
  const held = switchWatch();
  for (const row of [pushed(-20), pushed(-3, { generation: 'preparing' }), pushed(-1, { generation: 'verifying' }), pushed(2, { service: 'new' })]) held.push(row);
  held.stop();
  assert.deepEqual(held.result(), { word: 'watch held', rows: [pushed(-3, { generation: 'preparing' }), pushed(-1, { generation: 'verifying' })] });
  held.closed();
  assert.equal(held.result().word, 'watch held', 'our own close after the stop is not a drop');
  const dropped = switchWatch();
  dropped.push(pushed(-20)); dropped.push(pushed(-3, { generation: 'preparing' })); dropped.closed(); dropped.stop();
  assert.deepEqual(dropped.result(), { word: 'watch dropped', rows: [pushed(-3, { generation: 'preparing' })] });
  const never = switchWatch();
  never.closed();
  assert.deepEqual(never.result(), { word: 'unread', rows: [] }, 'no first push: the watch never opened');
  const unfinished = switchWatch();
  unfinished.push(pushed(-20)); unfinished.push(pushed(-3, { generation: 'preparing' })); unfinished.stop();
  assert.equal(unfinished.result().word, 'unread', 'held to the end, but its last push was not the service on N+1 with no generation waiting');
  const late = switchWatch();
  late.stop(); late.push(pushed(1, { generation: 'preparing' }));
  assert.deepEqual(late.result().rows, [], 'nothing is kept after the stop');
});

test('a switch only the watch saw proves (c), and the fixed lines and (b) stay as they were', async () => {
  const watch = { word: 'watch held', rows: [pushed(-3, { generation: 'preparing' }), pushed(-1, { generation: 'verifying' })] };
  const without = gradeReceipt(timer({ rows: quiet }));
  const lines = gradeReceipt(timer({ rows: quiet, watch }));
  assert.match(line(without, 'c'), /: NOT PROVEN \(no reading during the switch\)$/);
  assert.match(line(lines, 'c'), /: PASS$/);
  assert.equal(line(lines, 'b'), line(without, 'b'), '(b) never sees the watch rows');
  assert.ok(lines.includes('readings during the switch: 0'));
  assert.ok(lines.includes('switch readings: 2 (watch)'));
  assert.ok(lines.includes('switch watch: watch held'));
  assert.ok(lines.includes('watch switch rows: same 2, bridged by process pin 0'));
  assert.ok(lines.includes('seat readings: same 7'), 'the fixed seat count is unchanged');
});

test('watch rows are graded by the (c) rule: a changed seat fails, and a cached row with no agents field passes only when bridged', async () => {
  const rows = [pushed(-3, { generation: 'preparing' }), pushed(-2, { generation: 'verifying', seatLifecycle: 'no-agents-field' }), pushed(-1, { generation: 'verifying' })];
  const bridged = gradeReceipt(timer({ rows: quiet, watch: { word: 'watch held', rows } }));
  assert.match(line(bridged, 'c'), /: PASS$/);
  assert.ok(bridged.includes('watch switch rows: same 2, bridged by process pin 1'), 'a pass built on bridged rows shows');
  const unpinned = rows.map((item, index) => index === 1 ? { ...item, seatPin: 'unread' } : item);
  assert.match(line(gradeReceipt(timer({ rows: quiet, watch: { word: 'watch held', rows: unpinned } })), 'c'),
    /: NOT PROVEN \(no agents field at -2 s \(watch\), and the seat process pin was not read\)$/);
  const changed = rows.map((item, index) => index === 0 ? { ...item, seatLifecycle: 'changed' } : item);
  assert.match(line(gradeReceipt(timer({ rows: quiet, watch: { word: 'watch held', rows: changed } })), 'c'), failing('seat lifecycle changed at -3 s (watch)'));
  const gone = rows.map((item, index) => index === 2 ? { ...item, seatAlive: 'no' } : item);
  assert.match(line(gradeReceipt(timer({ rows: quiet, watch: { word: 'watch held', rows: gone } })), 'c'), failing('seat not alive at -1 s (watch)'));
});

test('a watch that dropped or was unread before any switch push keeps (c) NOT PROVEN, even when a fixed reading caught the switch', async () => {
  for (const word of ['watch dropped', 'unread']) {
    const lines = gradeReceipt(timer({ watch: { word, rows: [] } }));
    assert.ok(lines.includes('readings during the switch: 2'));
    assert.match(line(lines, 'c'), new RegExp(`: NOT PROVEN \\(switch watch ${word === 'unread' ? 'unread' : 'dropped'} before any switch push\\)$`));
    assert.ok(lines.includes(`switch watch: ${word}`));
  }
  const after = gradeReceipt(timer({ rows: quiet, watch: { word: 'watch dropped', rows: [pushed(-3, { generation: 'preparing' })] } }));
  assert.match(line(after, 'c'), /: PASS$/, 'a drop after a switch push is recorded and graded by its rows');
  assert.ok(after.includes('switch watch: watch dropped'));
  assert.match(line(gradeReceipt(timer()), 'c'), /: PASS$/, 'a receipt with no watch grades as before');
});

test('the proof opens the watch before the move can start, stops it after the fixed grid, and hands its rows to the grade', async () => {
  const { readFileSync } = await import('node:fs');
  const proof = readFileSync(new URL('./linux-package-update-proof.mjs', import.meta.url), 'utf8');
  const opened = proof.indexOf('const switchSeen = await openSwitchWatch(');
  assert.ok(opened > 0 && opened < proof.indexOf('const authority = await move(route'), 'opened before the timer is shortened');
  const grid = proof.indexOf('for (const seconds of readingTimes)');
  assert.ok(proof.indexOf('switchSeen.stop();') > grid, 'held through the fixed grid');
  assert.ok(proof.includes("op: 'status-watch'"));
  assert.ok(proof.includes('gradeReceipt({ route, authority, install, rows, queued, journal, managerLog, ...(withSeat ? { reapCauses, seatFaults: faults, watch: switchSeen.result() } : {})'));
});

// The receipt says what the watch could not see. Text only: no verdict changes.
const heldNote = '(c) note: the watch reports one push per generation state change; a seat replaced and restored within a single state would not be observed';
const droppedNote = n => `(c) note: the watch dropped after ${n} switch push(es); nothing after the drop was observed`;
const notes = lines => lines.filter(text => text.startsWith('(c) note: the watch'));
test('a held watch with switch rows prints what one push per state change cannot see, and nothing else', async () => {
  const rows = [pushed(-3, { generation: 'preparing' }), pushed(-1, { generation: 'verifying' })];
  const lines = gradeReceipt(timer({ rows: quiet, watch: { word: 'watch held', rows } }));
  assert.deepEqual(notes(lines), [heldNote]);
  assert.match(line(lines, 'c'), /: PASS$/);
  assert.ok(lines.indexOf(heldNote) > lines.indexOf(line(lines, 'c')), 'printed with the verdict');
  assert.equal(receiptFails(lines), false, 'a note never fails the receipt');
  const failed = gradeReceipt(timer({ rows: quiet, watch: { word: 'watch held', rows: rows.map(item => ({ ...item, seatLifecycle: 'changed' })) } }));
  assert.deepEqual(notes(failed), [heldNote], 'graded from watch rows, whatever the verdict');
  assert.match(line(failed, 'c'), failing('seat lifecycle changed at -3 s (watch)'), 'the verdict is unchanged');
});

test('a watch that dropped after switch pushes prints how many, and what it did not see', async () => {
  const one = gradeReceipt(timer({ rows: quiet, watch: { word: 'watch dropped', rows: [pushed(-3, { generation: 'preparing' })] } }));
  assert.deepEqual(notes(one), [droppedNote(1)]);
  assert.match(line(one, 'c'), /: PASS$/, 'the verdict is unchanged');
  const two = gradeReceipt(timer({ rows: quiet, watch: { word: 'watch dropped', rows: [pushed(-3, { generation: 'preparing' }), pushed(-1, { generation: 'verifying' })] } }));
  assert.deepEqual(notes(two), [droppedNote(2)]);
});

// An unread watch can still carry switch rows: it held to the stop, but its last push never showed the service on N+1 with
// nothing waiting (switchWatch). (c) is then graded from those rows, so the receipt says what the watch never confirmed.
const unreadNote = '(c) note: the watch never confirmed it reached the final state (service on N+1, nothing waiting); nothing after its last push was observed';
test('an unread watch with switch rows says it never confirmed the final state, and no verdict changes', async () => {
  const rows = [pushed(-3, { generation: 'preparing' })];
  const lines = gradeReceipt(timer({ rows: quiet, watch: { word: 'unread', rows } }));
  assert.deepEqual(notes(lines), [unreadNote]);
  assert.match(line(lines, 'c'), /: PASS$/, 'the verdict is unchanged');
  assert.ok(lines.indexOf(unreadNote) > lines.indexOf(line(lines, 'c')), 'printed with the verdict');
  assert.ok(lines.includes('switch watch: unread'));
  assert.equal(receiptFails(lines), false, 'a note never fails the receipt');
  const failed = gradeReceipt(timer({ rows: quiet, watch: { word: 'unread', rows: rows.map(item => ({ ...item, seatLifecycle: 'changed' })) } }));
  assert.deepEqual(notes(failed), [unreadNote], 'graded from watch rows, whatever the verdict');
  assert.match(line(failed, 'c'), failing('seat lifecycle changed at -3 s (watch)'), 'the verdict is unchanged');
  const held = gradeReceipt(timer({ rows: quiet, watch: { word: 'watch held', rows } }));
  assert.ok(!held.includes(unreadNote), 'a held watch confirmed the final state');
});

test('no watch note on the other paths', async () => {
  assert.deepEqual(notes(gradeReceipt(timer())), [], 'no watch');
  assert.deepEqual(notes(gradeReceipt(timer({ watch: { word: 'watch held', rows: [] } }))), [], 'held, but no switch push: not graded from watch rows');
  for (const word of ['watch dropped', 'unread']) {
    const lines = gradeReceipt(timer({ watch: { word, rows: [] } }));
    assert.deepEqual(notes(lines), [], `${word} before any switch push`);
    assert.match(line(lines, 'c'), /: NOT PROVEN \(switch watch (?:dropped|unread) before any switch push\)$/);
  }
  assert.deepEqual(notes(gradeReceipt({ ...timer({ watch: { word: 'watch held', rows: [pushed(-3, { generation: 'preparing' })] } }), route: 'cli', authority: 'user' })), [], 'no (c) on a route with no seat');
});

// A status answer that carried no agents field is counted on its own line, apart from continuity, so its return shows.
test('the readings whose status had no agents field are counted on their own line', () => {
  assert.ok(gradeReceipt(timer()).includes('readings whose status had no agents field: 0'));
  const rows = steady.map((item, index) => index === 1 || index === 2 ? { ...item, seatLifecycle: 'no-agents-field' } : item);
  const lines = gradeReceipt(timer({ rows }));
  assert.ok(lines.includes('readings whose status had no agents field: 2'));
  assert.doesNotMatch(line(lines, 'c'), /: PASS$/);
  assert.match(line(lines, 'c'), /: NOT PROVEN \(no agents field at 5 s, and the seat process pin was not read\)$/);
});

// A reading with no agents field says nothing about the lifecycle. It is bridged, and counts as unread rather than a failure, only
// when the seat's process pin (pid and start ticks) at that reading equals the pin at the first reading, and the nearest readable
// readings before and after it are both the same lifecycle. Anything less is not proven, never a pass.
const gap = (indexes, extra = {}) => steady.map((item, index) => indexes.includes(index) ? { ...item, seatLifecycle: 'no-agents-field', seatPin: 'same', ...extra } : item);

test('readings with no agents field, bracketed by the same lifecycle and the same process pin, are bridged', () => {
  const lines = gradeReceipt(timer({ rows: gap([1, 2]) }));
  assert.ok(lines.includes('readings whose status had no agents field: 2'));
  assert.ok(lines.includes('bridged by process pin: 2'));
  assert.match(line(lines, 'c'), /: PASS$/);
  assert.ok(gradeReceipt(timer()).includes('bridged by process pin: 0'));
});

test('a process pin that changed inside the gap fails continuity', () => {
  const rows = gap([1, 2]).map((item, index) => index === 2 ? { ...item, seatPin: 'changed' } : item);
  const lines = gradeReceipt(timer({ rows }));
  assert.match(line(lines, 'c'), /: FAIL \(seat process pin changed at 15 s\)$/);
  assert.ok(lines.includes('bridged by process pin: 1'));
});

test('a gap at the end, or at the start, is not proven', () => {
  assert.match(line(gradeReceipt(timer({ rows: gap([5, 6]) })), 'c'), /: NOT PROVEN \(no agents field at 120 s, with no readable seat reading after it\)$/);
  assert.match(line(gradeReceipt(timer({ rows: gap([0, 1]) })), 'c'), /: NOT PROVEN \(no agents field at 0 s, with no readable seat reading before it\)$/);
});

test('a gap whose pin could not be read is not proven, and a neighbour that is not the same lifecycle still fails', () => {
  assert.match(line(gradeReceipt(timer({ rows: gap([2], { seatPin: 'unread' }) })), 'c'), /: NOT PROVEN \(no agents field at 15 s, and the seat process pin was not read\)$/);
  const changedAfter = gap([2]).map((item, index) => index === 3 ? { ...item, seatLifecycle: 'changed' } : item);
  assert.match(line(gradeReceipt(timer({ rows: changedAfter })), 'c'), /: FAIL \(seat lifecycle changed at 30 s\)$/);
  const gone = gap([2], { seatAlive: 'no' });
  assert.match(line(gradeReceipt(timer({ rows: gone })), 'c'), /: FAIL \(seat not alive at 15 s\)$/);
});

test('a bridged gap never hides a failure elsewhere', () => {
  const lines = gradeReceipt(timer({ rows: gap([1, 2]), queued: { ...queued, seatProcessAtReply: 'gone' } }));
  assert.match(line(lines, 'c'), /: FAIL \(seat process gone at the reply; seat exit: unread\)$/);
  const absent = gap([1]).map((item, index) => index === 4 ? { ...item, seatLifecycle: 'absent' } : item);
  assert.match(line(gradeReceipt(timer({ rows: absent })), 'c'), /: FAIL \(seat lifecycle absent at 60 s\)$/);
});

// The proof reads the pin at each reading against the first reading's, as a closed word.
test('the seat process pin reads as same, changed or unread against the first reading', async () => {
  const { seatPinWord } = await grade();
  const first = { pid: '7', startTicks: '100' };
  assert.equal(seatPinWord(first, { pid: '7', startTicks: '100' }), 'same');
  assert.equal(seatPinWord(first, { pid: '7', startTicks: '200' }), 'changed');
  assert.equal(seatPinWord(first, null), 'changed', 'the process is gone');
  assert.equal(seatPinWord(first, undefined), 'unread', 'its identity could not be read');
  assert.equal(seatPinWord(null, { pid: '7', startTicks: '100' }), 'unread', 'no pin at the first reading');
});

// The run record is the one record of an install: the legacy receipt files may be absent or say something else.
test('the versions part passes on the run record alone, whatever the legacy receipt files say', () => {
  const run = { packageAfter: 'N+1', runOutcome: 'installed', runBefore: 'N', runAfter: 'N+1', lastInstalled: 'this-run' };
  assert.match(line(gradeReceipt(timer({ install: run })), 'b'), /: PASS$/, 'legacy files absent');
  const disagreeing = { ...run, receiptPhase: 'failed', receiptFrom: 'other', receiptTo: 'other', applied: 'absent' };
  assert.match(line(gradeReceipt(timer({ install: disagreeing })), 'b'), /: PASS$/, 'legacy files disagree');
});

// The last-installed pointer must name this route's own run. Absent, unreadable or another run's is not this install.
test('the versions part needs the last-installed pointer to name this run', () => {
  for (const value of ['absent', 'other', 'unreadable']) {
    assert.match(line(gradeReceipt(timer({ install: { ...installed, lastInstalled: value } })), 'b'), failing(`last installed: ${value}`), value);
  }
});

// A busy run writes its reason into the receipt; a word the worker does not write reads none.
test("the receipt's reason reads busy, and an unknown reason reads none", () => {
  const rows = [['{"reason":"busy"}', 'busy'], ['{"reason":"bogus"}', 'none']];
  for (const [text, word] of rows) assert.equal(receiptReasonWord(text), word, text);
  assert.equal(rows.length, 2);
});
