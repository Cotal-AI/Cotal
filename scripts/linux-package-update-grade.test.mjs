// The Linux package update proof's receipt: three parts graded apart, from fixed words only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { authorityWord, gradeReceipt } from './linux-package-update-grade.mjs';

// Exports a pending product adds are loaded inside each test, so a missing one fails that test alone.
const grade = () => import('./linux-package-update-grade.mjs');

const row = (at, extra = {}) => ({ at, service: 'new', manager: 'new', connectorLoaded: 'old', seatLifecycle: 'same', seatAlive: 'yes', ...extra });
const steady = [row(0, { service: 'old', manager: 'old' }), row(5, { manager: 'old' }), row(15), row(30), row(60), row(120), row(300)];
const installed = { packageAfter: 'N+1', receiptPhase: 'installed', receiptFrom: 'N', receiptTo: 'N+1', applied: 'equal to the receipt' };
const queued = { beforeInstall: 0, replies: 1, lifecycle: 'same', later: 'answered' };
const timer = (extra = {}) => ({ route: 'timer', authority: 'system-timer', install: installed, rows: steady, queued, ...extra });
const line = (lines, part) => lines.find(text => text.startsWith(`(${part}) `));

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

test('the versions part needs the target package and a matching install record', () => {
  for (const [field, value, reason] of [['packageAfter', 'N', 'package after: N'], ['receiptTo', 'other', 'receipt to: other'],
    ['receiptPhase', 'failed', 'receipt phase: failed'], ['applied', 'different', 'applied record: different']]) {
    assert.match(line(gradeReceipt(timer({ install: { ...installed, [field]: value } })), 'b'), new RegExp(`: FAIL \\(${reason}\\)$`), field);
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
    assert.match(line(gradeReceipt(timer({ queued: { ...queued, ...change } })), 'c'), new RegExp(`: FAIL \\(${reason}\\)$`), reason);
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

test('the first hop line names its scope: the proof package, not the released bootstrap', () => {
  assert.ok(gradeReceipt(timer()).includes('first-hop scope: the system timer on an already provisioned proof package; the released 0.206.0 bootstrap was not exercised'));
});
