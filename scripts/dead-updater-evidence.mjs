import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {constants, openSync, closeSync, fstatSync, readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {pathToFileURL} from 'node:url';
const clean = row => row?.exit === 0 && row.signal === null && row.timeout === false;
const native = row => row && Number.isSafeInteger(row.pid) && row.pid > 0 && typeof row.start === 'string' && row.start.length > 0;
const time = value => { const result = Date.parse(value); assert(Number.isFinite(result), 'command timestamp missing'); return result; };

/** Reopen the capture and bind public observations to actual harness calls. */
export function verifyDeadUpdaterEvidence({report, cell, output}) {
  const e = report.deadUpdater;
  assert.equal(cell.deadUpdater, true); assert.equal(e?.mode, 'dead-updater');
  assert(['linux', 'darwin'].includes(cell.platform));
  assert.match(e.artifact?.name ?? '', /^[A-Za-z0-9_.-]+\.json$/);
  const fd = openSync(join(output, e.artifact.name), constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const st = fstatSync(fd);
    assert(st.isFile() && st.nlink === 1 && st.size === e.artifact.bytes && st.size < 8 * 1024 ** 2);
    if (process.getuid) assert(st.uid === process.getuid() && (st.mode & 0o022) === 0);
    const bytes = readFileSync(fd);
    assert.equal(createHash('sha256').update(bytes).digest('hex'), e.artifact.sha256);
    const {artifact, ...saved} = e;
    assert.deepEqual(JSON.parse(bytes), JSON.parse(JSON.stringify(saved)));
  } finally { closeSync(fd); }
  assert.equal(e.sourceVersion, report.source);
  assert.match(e.sourceEntrySha256, /^[a-f0-9]{64}$/);
  assert.equal(e.sourceEntrySha256, report.candidateSourceInvocation?.sha256, 'producer must use hashed installed A');
  assert.equal(e.sourceEntry, report.candidateSourceInvocation?.path);
  assert.deepEqual(e.producer.argv, [e.sourceEntry, 'update', '--self']);
  assert(native(e.producer)); assert.match(e.producer.stdout, /Saving update recovery snapshot/);
  assert.equal(e.producer.signal, 'SIGKILL'); assert.equal(e.producer.exit, null);
  assert(Number.isFinite(e.producer.pausedAt) && e.heldObservedAt - e.producer.pausedAt > 2300);
  assert(e.killRequestedAt >= e.heldObservedAt && e.killedAt >= e.killRequestedAt && e.recoveredAt >= e.killedAt && e.recoveredAt - e.killedAt <= 15000);
  assert.equal(e.pausedExecution.selectedCliVersion, report.source, 'target activated before the updater died');
  for (const key of ['daemon', 'manager']) assert(native(e.before[key]));
  assert.equal(typeof e.before.manager.instanceId, 'string'); assert(e.before.manager.instanceId);
  assert.deepEqual(e.recovered, e.before, 'same daemon and Manager must survive autonomous recovery');
  const observations = label => { const rows = e.observations.filter(row => row.label === label); assert.equal(rows.length, 1, `missing or duplicate observation ${label}`); return rows[0].value; };
  for (const label of ['initial daemon', 'live owner held daemon', 'live owner still held daemon', 'autonomous daemon recovery']) {
    const capture = observations(label);
    assert.equal(capture.pid, e.before.daemon.pid);
    assert.equal(capture.version, report.source);
    assert.equal(capture.hostedHandoff, true);
    assert.deepEqual(capture.update.restartEvidence, {prepared: false, managers: []});
    const managers = capture.managers.filter(row => row.space === e.space);
    assert.equal(managers.length, 1);
    assert.equal(managers[0].pid, e.before.manager.pid);
    assert.equal(managers[0].instanceId, e.before.manager.instanceId);
  }
  const calls = report.calls;
  const one = label => { const rows = calls.filter(row => row.label === label); assert.equal(rows.length, 1, `missing or duplicate ${label}`); return rows[0]; };
  const bind = (call, observed) => { for (const key of ['exit', 'signal', 'timeout', 'stdout', 'stderr']) assert.equal(call[key], observed[key], `${call.label} ${key} changed`); assert(time(call.finishedAt) >= time(call.startedAt)); };
  const ps = (call, observed) => { bind(call, observed); assert.deepEqual(call.argv.slice(-4), ['ps', '--space', e.space, '--json']); };
  const initial = one('dead updater initial ps'); assert(clean(initial)); assert.deepEqual(initial.argv.slice(-4), ['ps', '--space', e.space, '--json']);
  const stopped = one('dead updater native stopped state'); bind(stopped, e.stoppedProcess); assert(clean(stopped));
  assert.deepEqual(stopped.argv, ['-o', 'stat=', '-p', String(e.producer.pid)]); assert.match(stopped.stdout.trim(), /^T/);
  assert(time(stopped.startedAt) >= e.heldObservedAt && time(stopped.finishedAt) <= e.killedAt);
  const held = one('dead updater held ps'); ps(held, e.heldPs);
  assert(clean(held));
  assert(time(held.startedAt) >= e.heldObservedAt && time(held.finishedAt) <= e.killedAt);
  const packageRoot = dirname(dirname(e.sourceEntry));
  const globalRoot = dirname(packageRoot);
  for (const [phase, proof, start, end] of [['held', e.heldLock, e.heldObservedAt, e.killedAt], ['released', e.releasedLock, e.killedAt, e.recoveredAt]]) {
    const call = one(`dead updater global lock ${phase}`);
    assert(clean(call));
    assert.equal(call.argv.length, 5);
    assert.deepEqual(call.argv.slice(0, 2), ['--input-type=module', '-e']);
    assert.deepEqual(call.argv.slice(3), [globalRoot, phase]);
    assert(call.argv[2].includes(pathToFileURL(join(packageRoot, 'node_modules/@cotal-ai/workspace/dist/index.js')).href));
    assert(call.argv[2].includes('claimGlobalNpmUpdateLock') && call.argv[2].includes('inspectLock'));
    assert(time(call.startedAt) >= start && time(call.finishedAt) <= end);
    assert.deepEqual(JSON.parse(call.stdout), proof);
    assert.equal(proof.path, join(globalRoot, '.cotal-update.lock'));
  }
  const {heldLock, releasedLock} = e;
  assert.equal(heldLock.before.state, 'active');
  assert.equal(heldLock.before.owner.pid, e.producer.pid);
  assert(typeof heldLock.before.owner.nonce === 'string' && heldLock.before.owner.nonce);
  assert.equal(heldLock.acquired, false);
  assert.match(heldLock.refusal, /another cotal-ai update/);
  assert.deepEqual(heldLock.after, heldLock.before);
  assert(['absent', 'stale'].includes(releasedLock.before.state));
  assert.equal(releasedLock.acquired, true);
  assert.equal(releasedLock.after.state, 'active');
  assert(Number.isSafeInteger(releasedLock.pid) && releasedLock.pid > 0 && releasedLock.pid !== e.producer.pid);
  assert.equal(releasedLock.after.owner.pid, releasedLock.pid);
  assert(typeof releasedLock.after.owner.nonce === 'string' && releasedLock.after.owner.nonce);
  assert.notEqual(releasedLock.after.owner.nonce, heldLock.before.owner.nonce);
  const recovered = calls.filter(row => /^dead updater recovery ps [1-9][0-9]*$/.test(row.label));
  assert(recovered.length > 0); assert(clean(recovered.at(-1))); ps(recovered.at(-1), e.recoveredPs);
  for (const row of recovered) assert(time(row.startedAt) >= e.killedAt && time(row.finishedAt) <= e.recoveredAt);
  const statusCall = observed => {
    assert.deepEqual(observed.argv.slice(0, 2), ['--input-type=module', '-e']);
    assert.equal(observed.argv.length, 3);
    assert(observed.argv[2].includes(e.sourceEntry.slice(0, -'/dist/cotal.js'.length)));
    assert(observed.argv[2].includes('managerStatus'));
    assert(observed.argv[2].includes(JSON.stringify(e.space)));
  };
  for (const [label, status, start, end] of [['live owner Manager active', e.heldStatus, e.heldObservedAt, e.killedAt], ['autonomous Manager active', e.recoveredStatus, e.killedAt, e.recoveredAt]]) {
    const active = one(label); assert(clean(active)); statusCall(active);
    assert.deepEqual(JSON.parse(active.stdout), status);
    assert.equal(status.ok, true); assert.equal(status.data.instanceId, e.before.manager.instanceId); assert.equal(status.data.agentCount, 0);
    assert.equal(status.data.stopImpact.maintenance, 'active'); assert.equal(status.data.stopImpact.resumeRequired, false); assert.equal(status.data.stopImpact.stopping, false);
    assert(time(active.startedAt) >= start && time(active.finishedAt) <= end);
  }
  const update = one('upgrade under test'); bind(update, e.update); assert(clean(update));
  assert.deepEqual(update.argv.slice(-2), ['update', '--self']);
  assert(update.argv.includes(e.sourceEntry) || update.file === e.sourceEntry);
  assert(time(update.startedAt) >= e.recoveredAt, 'normal update must follow autonomous recovery');
  const between = calls.filter(row => time(row.startedAt) >= e.killedAt && time(row.startedAt) < time(update.startedAt));
  assert(between.every(row => /^dead updater recovery ps [1-9][0-9]*$/.test(row.label) || ['autonomous Manager active', 'dead updater global lock released'].includes(row.label)), 'unexpected repair command before next update');
  assert.deepEqual(observations('after default update daemon'), e.after);
  assert.equal(e.selectedVersion, cell.targetVersion); assert.equal(e.after.version, cell.targetVersion);
  assert.equal(e.after.update.restartEvidence.prepared, false); assert.equal(e.recovery, null);
  assert(e.after.managers.some(row => row.space === e.space && row.state === 'answering'));
  const after = one('dead updater after ps'); assert(clean(after)); assert.deepEqual(after.argv.slice(-4), ['ps', '--space', e.space, '--json']); assert(time(after.startedAt) >= time(update.finishedAt));
  return {passed: true, assertions: {'dead-updater-release': true, 'live-owner-held': true, 'next-update-alone': true}};
}
