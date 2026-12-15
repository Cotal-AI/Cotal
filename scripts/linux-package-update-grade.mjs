// Grades the Linux package update proof's receipt from fixed words only. The three parts are graded
// apart and never folded into one pass: who started the install, which versions run, and whether the
// seat and its conversation carried across.

const liveMoveReason = 'the seat is a stand-in the live mover does not move';

/** Who started the worker for this route, as one closed word. Only the system timer is unattended. */
export function authorityWord({ route, timerFired = false, jobStartedUnit = false, userCall, rootCall }) {
  if (route === 'timer') return jobStartedUnit ? 'runner-started-unit' : timerFired ? 'system-timer' : 'not-reached';
  if (route === 'app') {
    if (userCall === 'started') return 'polkit-user';
    return userCall === 'refused' && rootCall === 'started' ? 'root-stand-in-for-button' : 'not-reached';
  }
  return 'not-reached';
}

function installFailure(install) {
  if (install?.packageAfter !== 'N+1') return `package after: ${install?.packageAfter ?? 'unread'}`;
  if (install.receiptPhase !== 'installed') return `receipt phase: ${install.receiptPhase ?? 'unread'}`;
  if (install.receiptFrom !== 'N') return `receipt from: ${install.receiptFrom ?? 'unread'}`;
  if (install.receiptTo !== 'N+1') return `receipt to: ${install.receiptTo ?? 'unread'}`;
  if (install.applied !== 'equal to the receipt') return `applied record: ${install.applied ?? 'unread'}`;
  return undefined;
}

const onTarget = row => row.service === 'new' && row.manager === 'new';

function rowFailure(row, verb) {
  if (row.service !== 'new') return `service ${verb} the target at ${row.at} s`;
  return row.manager === 'new' ? undefined : `Manager not on the target at ${row.at} s`;
}

function versionsLine(install, rows) {
  const first = rows.findIndex(onTarget);
  const final = rows.at(-1);
  const head = `(b) service and Manager on N+1 at every sampled read from first reached (${first < 0 ? 'never' : `${rows[first].at} s`}) `
    + `to final (${final ? `${final.at} s` : 'none'})`;
  const failed = installFailure(install);
  if (failed) return `${head}: FAIL (${failed})`;
  if (!final) return `${head}: FAIL (no reading)`;
  if (first < 0) return `${head}: FAIL (${rowFailure(final, 'not on') ?? 'never on the target'})`;
  for (const row of rows.slice(first + 1)) {
    const reason = rowFailure(row, 'left');
    if (reason) return `${head}: FAIL (${reason})`;
  }
  return first === rows.length - 1 ? `${head}: NOT PROVEN (one target reading only, at ${final.at} s)` : `${head}: PASS`;
}

function continuityFailure(rows, queued) {
  for (const row of rows) {
    if (row.seatLifecycle !== 'same') return `seat lifecycle ${row.seatLifecycle} at ${row.at} s`;
    if (row.seatAlive !== 'yes') return `seat not alive at ${row.at} s`;
  }
  if (!queued) return 'queued message unread';
  if (queued.beforeInstall !== 0) return `queued reply before install: ${queued.beforeInstall}`;
  if (queued.replies !== 1) return `queued replies: ${queued.replies}`;
  if (queued.lifecycle !== 'same') return `queued lifecycle: ${queued.lifecycle}`;
  return queued.later === 'answered' ? undefined : `later turn: ${queued.later}`;
}

const managerWord = word => word === 'new' ? 'target' : word ?? 'unread';

/** The receipt's graded lines, in order: (a), (b) with its Manager and connector lines, then (c). */
export function gradeReceipt({ route, authority, install, rows, queued, held }) {
  const lines = [];
  if (route === 'timer') lines.push('timer schedule: shortened by a drop-in for this proof; the shipped calendar was not exercised');
  lines.push(authority === 'system-timer' ? '(a) unattended first hop: PASS (system-timer)' : `(a) unattended first hop: NOT CLAIMED (${authority})`);
  lines.push(versionsLine(install, rows));
  lines.push(`manager at final: ${managerWord(rows.at(-1)?.manager)}`);
  lines.push(`connector: NOT CLAIMED (${liveMoveReason})`);
  if (route !== 'timer') {
    lines.push('(c) continuity: NOT GRADED (no seat on this route)');
    return lines;
  }
  lines.push('reply source: stand-in reply, native conversation not exercised');
  if (held) lines.push(`held delivery (not graded): replies ${held.replies}, delivery count ${held.deliveryCount ?? 'unread'}`);
  const failed = continuityFailure(rows, queued);
  lines.push(`(c) same seat at every sampled read, queued message received once by the same lifecycle: ${failed ? `FAIL (${failed})` : 'PASS'}`);
  return lines;
}
