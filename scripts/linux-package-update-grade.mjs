// Grades the Linux package update proof's receipt from fixed words only. The three parts are graded
// apart and never folded into one pass: who started the install, which versions run, and whether the
// seat and its conversation carried across.

const liveMoveReason = 'the seat is a stand-in the live mover does not move';
const invocation = /^[0-9a-f]{32}$/;
const count = value => Number.isSafeInteger(value) && value >= 0;

/** Who started the worker for this route, as one closed word. Only the system timer is unattended. */
export function authorityWord({ route, timerFired = false, jobStartedUnit = false, userCall, rootCall }) {
  if (route === 'timer') return jobStartedUnit ? 'runner-started-unit' : timerFired ? 'system-timer' : 'not-reached';
  if (route === 'app' || route === 'cli') {
    if (userCall === 'started') return 'polkit-user';
    return userCall === 'refused' && rootCall === 'started' ? 'root-stand-in-for-button' : 'not-reached';
  }
  return 'not-reached';
}

// The units systemd's format_timespan writes, largest first (time-util.c v255 :531-541, time-util.h v255 :47-63), and how
// many fraction digits it gives the one dotted part, which only a value under a minute has (:584-607).
const timespanUnits = [
  ['y', 31557600000000n], ['month', 2629800000000n], ['w', 604800000000n], ['d', 86400000000n], ['h', 3600000000n],
  ['min', 60000000n], ['s', 1000000n, 6], ['ms', 1000n, 3], ['us', 1n],
];

/** A microsecond value as systemctl show prints it: plain digits, or a timespan such as "1month 10h 58min 18.541361s". */
export function systemdMicroseconds(text) {
  if (typeof text !== 'string') return undefined;
  if (/^\d+$/.test(text)) return BigInt(text);
  const parts = text.split(' ');
  let total = 0n, next = 0;
  for (const [index, part] of parts.entries()) {
    const match = /^(\d+)(?:\.(\d+))?([a-z]+)$/.exec(part);
    const unit = match && timespanUnits.findIndex(([suffix], at) => at >= next && suffix === match[3]);
    if (!match || unit < 0) return undefined;
    const [, size, digits] = timespanUnits[unit];
    if (match[2] !== undefined && (match[2].length !== digits || index !== parts.length - 1)) return undefined;
    total += BigInt(match[1]) * size + (match[2] === undefined ? 0n : BigInt(match[2]) * size / 10n ** BigInt(digits));
    next = unit + 1;
  }
  return total;
}

/** Whether the timer itself started the scheduled unit: two complete reads, a new job, a later trigger and the job ended. */
export function timerFired(before, after) {
  if (before?.complete !== true || after?.complete !== true) return false;
  if (!(before.InvocationID === '' || invocation.test(before.InvocationID ?? '')) || !invocation.test(after.InvocationID ?? '')) return false;
  if (after.InvocationID === before.InvocationID) return false;
  // systemctl prints this trigger as a timespan: its name holds "USec" and is not a timestamp (bus-print-properties.c v255 :107-113).
  const [was, now] = [systemdMicroseconds(before.LastTriggerUSecMonotonic), systemdMicroseconds(after.LastTriggerUSecMonotonic)];
  if (was === undefined || now === undefined || now <= was) return false;
  return ['inactive', 'failed'].includes(after.ActiveState);
}

/** What one status reading says about the seat, naming which part of the status was missing. */
export function seatWord(status, { space, name, lifecycle }) {
  if (!status || typeof status !== 'object') return 'unread';
  if (!Array.isArray(status.agents)) return 'no-agents-field';
  const row = status.agents.find(item => item?.space === space);
  if (!row) return 'no-space-row';
  if (row.state !== 'read' || !Array.isArray(row.agents)) return 'unreadable';
  const seat = row.agents.find(item => item?.name === name);
  if (!seat) return 'absent';
  return seat.lifecycleUid === lifecycle ? 'same' : 'changed';
}

const waitingWords = [
  [text => text === 'preparing activation', 'preparing'],
  [text => text === 'Daemon worker verified retained Managers', 'verifying'],
  [text => text === 'worker exited; waiting for systemd to restart it', 'worker-exited'],
  [text => text.startsWith('activation failed:'), 'failed'],
];

/** The generation the service reports it is waiting on, as a closed word matched against the owner's fixed texts. */
export function generationWord(status) {
  const text = status?.generation?.waiting;
  if (typeof text !== 'string') return 'none';
  return waitingWords.find(([matches]) => matches(text))?.[1] ?? 'other';
}

const pair = value => value && typeof value === 'object' && count(value.queued) && count(value.later);

/** The seat's own record of what it received and sent. A missing file is missing and a short or broken one is partial. */
export function seatEvents(raw) {
  if (raw === undefined) return { state: 'missing' };
  let record;
  try { record = JSON.parse(raw); } catch { return { state: 'partial' }; }
  if (!pair(record?.received) || !pair(record.replied) || !pair(record.publishing) || !count(record.publishFailed)) return { state: 'partial' };
  const take = ({ queued, later }) => ({ queued, later });
  return { state: 'read', received: take(record.received), replied: take(record.replied), publishing: take(record.publishing), publishFailed: record.publishFailed };
}

/**
 * How the stand-in seat ended, from its launcher's record (hosted-consent-diagnostics.mjs writeHostedSeatRecorder), as fixed
 * words only. Its error text, command and paths are never read into the receipt.
 */
export function seatExitWord(raw) {
  let record;
  try { record = JSON.parse(raw); } catch { return 'unread'; }
  if (record?.state === 'running') return 'still running';
  if (record?.state === 'spawn-error') return 'spawn error';
  if (record?.state !== 'exited') return 'unread';
  const code = Number.isInteger(record.exit) && record.exit >= 0 && record.exit <= 255 ? String(record.exit) : record.exit === null ? 'none' : undefined;
  const signal = typeof record.signal === 'string' && /^SIG[A-Z0-9]{1,10}$/.test(record.signal) ? record.signal : record.signal === null ? 'none' : undefined;
  if (code === undefined || signal === undefined || (code === 'none' && signal === 'none')) return 'unread';
  return `code ${code} / signal ${signal}`;
}

/** Where the later turn stopped: by the replies the participant saw, then by the seat's own record. */
export function laterTurnWord(record, seen) {
  if (seen === 1) return 'answered';
  if (seen > 1) return 'answered-twice-or-more';
  if (record?.state === 'missing') return 'record-missing';
  if (record?.state !== 'read') return 'record-partial';
  if (record.received.later === 0) return 'not-received';
  if (record.publishing.later > 0) return 'inconclusive';
  return record.replied.later === 0 ? 'not-sent' : 'sent-not-seen';
}

/** The install as the run record and the last-installed pointer show it. The legacy receipt files are not read here. */
function installFailure(install) {
  if (install?.packageAfter !== 'N+1') return `package after: ${install?.packageAfter ?? 'unread'}`;
  if (install.runOutcome !== 'installed') return `run outcome: ${install.runOutcome ?? 'unread'}`;
  if (install.runBefore !== 'N') return `run before: ${install.runBefore ?? 'unread'}`;
  if (install.runAfter !== 'N+1') return `run after: ${install.runAfter ?? 'unread'}`;
  if (install.lastInstalled !== 'this-run') return `last installed: ${install.lastInstalled ?? 'unread'}`;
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

function queuedFailure(queued) {
  if (!queued) return 'queued message unread';
  if (queued.beforeInstall !== 0) return `queued reply before install: ${queued.beforeInstall}`;
  if (queued.releasedAfterTarget !== true) return 'released before both reached the target';
  if (queued.replies !== 1) return `queued replies: ${queued.replies}`;
  if (queued.lifecycle !== 'same') return `queued lifecycle: ${queued.lifecycle}`;
  if (queued.seatProcessAtReply !== 'alive') return `seat process ${queued.seatProcessAtReply ?? 'unread'} at the reply; seat exit: ${queued.seatExit ?? 'unread'}`;
  return queued.later === 'answered' ? undefined : `later turn: ${queued.later}`;
}

function continuityFailure(rows, queued) {
  for (const row of rows) {
    if (row.seatLifecycle !== 'same') return `seat lifecycle ${row.seatLifecycle} at ${row.at} s`;
    if (row.seatAlive !== 'yes') return `seat not alive at ${row.at} s`;
  }
  return queuedFailure(queued);
}

function managerLine(row) {
  const word = row?.manager === 'new' ? 'target' : row?.manager ?? 'unread';
  const parts = [row?.managerProcess && `process ${row.managerProcess}`, row?.managerInstance && `instance ${row.managerInstance}`].filter(Boolean);
  return `manager at final: ${[word, ...parts].join(', ')}`;
}

function seatReadings(rows) {
  const counts = new Map();
  for (const row of rows) counts.set(row.seatLifecycle, (counts.get(row.seatLifecycle) ?? 0) + 1);
  return `seat readings: ${[...counts].map(([word, total]) => `${word} ${total}`).join(', ')}`;
}

// A reading the service answered while it prepared or verified the new worker.
const duringSwitch = row => row.generation === 'preparing' || row.generation === 'verifying';

function noAgentLines({ adminInstall, packageAfter, disable, automaticOff }) {
  const install = adminInstall !== 'refused' ? adminInstall : packageAfter !== 'N' ? `package after: ${packageAfter}` : undefined;
  const setting = disable !== 'refused' ? disable : automaticOff !== 'unchanged' ? 'setting changed' : undefined;
  return [
    `(a2) administrator install with no polkit agent: refused, installs 0: ${install ? `FAIL (${install})` : 'PASS'}`,
    `(a3) turning automatic updates off with no polkit agent: refused, setting unchanged: ${setting ? `FAIL (${setting})` : 'PASS'}`,
  ];
}

/**
 * The hosted Manager's own seat lines, as it writes them to <space>/manager/manager.log (never the journal): the name, the
 * Manager source file under implementations/manager/src, and the fixed text it writes there once.
 */
export const managerLogSources = [
  ['adopted', 'seat-custody.ts', 'adopted the seat its previous manager left ('],
  ['seat reaped', 'seat-stop.ts', '`seat reaped: ${'],
  ['released seat refused', 'preservation.ts', "the released seat's lifecycle was refused ("],
  ['late join', 'preserved-resume.ts', ': joined after its readiness window, but '],
];
// Each line as it lands in the log: after the Manager's timestamp, a seat line names the seat first ("! <name>: ...").
const managerLogPatterns = {
  adopted: /^(?:\S+ )?! [^:\s]+: adopted the seat its previous manager left \(/,
  'seat reaped': /^(?:\S+ )?seat reaped: \S/,
  'released seat refused': /^(?:\S+ )?! [^:\s]+: the released seat's lifecycle was refused \(/,
  'late join': /^(?:\S+ )?! [^:\s]+: joined after its readiness window, but /,
};

/** Counts of the Manager's seat lines from its current and rotated logs. A log that exists but cannot be read is unread. */
export function managerLogCounts({ current, rotated }) {
  if (typeof current !== 'string' || rotated === undefined) return 'unread';
  const rows = [...(rotated ?? '').split('\n'), ...current.split('\n')];
  return Object.fromEntries(managerLogSources.map(([name]) => [name, rows.filter(row => managerLogPatterns[name].test(row)).length]));
}

function managerLogLine(counts) {
  return `manager log (not graded): ${counts === 'unread' ? 'unread' : Object.entries(counts).map(([name, total]) => `${name} ${total}`).join(', ')}`;
}

function journalLine(journal) {
  return `log evidence (not graded): ${Object.entries(journal).map(([name, total]) => `${name} ${total}${total === 0 ? ' (absent)' : ''}`).join(', ')}`;
}

/** The receipt's lines, in order: (a) and its scope, (b) with its Manager and connector lines, then (c). */
export function gradeReceipt({ route, authority, install, rows, queued, held, noAgent, journal, managerLog }) {
  const lines = [];
  if (route === 'timer') {
    lines.push('timer schedule: shortened by a drop-in for this proof; the shipped calendar was not exercised');
    lines.push('first-hop scope: the system timer on an already provisioned proof package; the released 0.206.0 bootstrap was not exercised');
  }
  lines.push(authority === 'system-timer' ? '(a) unattended first hop: PASS (system-timer)' : `(a) unattended first hop: NOT CLAIMED (${authority})`);
  if (noAgent) lines.push(...noAgentLines(noAgent));
  lines.push(versionsLine(install, rows));
  lines.push(managerLine(rows.at(-1)));
  lines.push(`connector: NOT CLAIMED (${liveMoveReason})`);
  if (journal) lines.push(journalLine(journal));
  if (managerLog) lines.push(managerLogLine(managerLog));
  if (route !== 'timer') {
    lines.push('(c) continuity: NOT GRADED (no seat on this route)');
    return lines;
  }
  lines.push(seatReadings(rows));
  const switched = rows.filter(duringSwitch).length;
  lines.push(`readings during the switch: ${switched}`);
  lines.push(`readings whose status had no agents field: ${rows.filter(row => row.seatLifecycle === 'no-agents-field').length}`);
  lines.push('reply source: stand-in reply, native conversation not exercised');
  if (queued) {
    lines.push(`queued message: released ${queued.releasedAfterTarget === true ? 'after' : 'before'} both reached the target; duplicates counted for ${queued.windowSeconds} s`);
    lines.push(`seat exit: ${queued.seatExit ?? 'unread'}`);
  }
  if (held) lines.push(`held delivery (not graded): replies ${held.replies}, delivery count ${held.deliveryCount ?? 'unread'}`);
  const failed = continuityFailure(rows, queued);
  const verdict = failed ? `FAIL (${failed})` : switched === 0 ? 'NOT PROVEN (no reading during the switch)' : 'PASS';
  lines.push(`(c) same seat at every sampled read, queued message received once by the same lifecycle: ${verdict}`);
  return lines;
}
