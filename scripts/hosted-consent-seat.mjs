import { setTimeout as delay } from 'node:timers/promises';
import { compareVersions } from './upgrade-matrix-plan.mjs';

export const retainedSeatAssertion = 'daemon-hosted consent preserves owned seat';
export const endedSeatAssertion = 'daemon-hosted consent ends owned seat';

// The pinned 0.164.10 chain still exercises the old consent path. Linux hosted retention first
// shipped in 0.194.0; the source daemon must already support it for the first hop to retain seats.
export function retainsHostedConsentSeat(source) {
  return compareVersions(source, '0.194.0') >= 0;
}

export function hostedConsentSeatRetained(report) {
  try {
    const before = JSON.parse(report.agentBefore).result;
    const { after, statusAfter, space } = report.managerHost;
    if (after.exit !== 0 || statusAfter.exit !== 0) return false;
    const inventory = JSON.parse(after.stdout).result;
    const daemon = JSON.parse(statusAfter.stdout).result;
    const managers = daemon.managers.filter(manager => manager.space === space);
    const seat = before.items.find(row => row.name === 'upgrade_proof_worker');
    const current = inventory.items.find(row => row.name === 'upgrade_proof_worker');
    return before.kind === 'seats' && inventory.kind === 'seats' && managers.length === 1 && managers[0].state === 'answering' &&
      typeof managers[0].instanceId === 'string' && managers[0].instanceId.length > 0 &&
      inventory.managers.length === 1 && inventory.managers[0].state === 'answered' &&
      inventory.managers[0].instanceId === managers[0].instanceId &&
      typeof seat?.id === 'string' && seat.id.length > 0 && typeof seat.lifecycleUid === 'string' && seat.lifecycleUid.length > 0 &&
      current?.id === seat.id && current.lifecycleUid === seat.lifecycleUid && current.status === 'running';
  } catch { return false; }
}

// The cell's seat is a stand-in that the live connector mover never moves, so a reply after the
// update shows the Manager reached the target, not that a connector moved.
const liveWorkerMoveReason = 'the seat is a stand-in the live mover does not move';
const versionFields = ['serviceGeneration', 'managerVersion', 'standInCore', 'extensionSetOnDisk'];
const turnFields = ['before', 'versionRead', 'versionReads', 'afterManagerTarget', 'replyFrom', 'nativeSession', 'liveWorkerMove', 'liveWorkerMoveReason', 'versions'];
const sameKeys = (value, keys) => value !== null && typeof value === 'object' && JSON.stringify(Object.keys(value).sort()) === JSON.stringify([...keys].sort());

export function versionWord(version, { source, target }) {
  if (typeof version !== 'string' || version === '') return 'unread';
  return version === source ? 'source' : version === target ? 'target' : 'other';
}

export function hostedTurnPassed(turn) {
  if (!sameKeys(turn, turnFields) || !sameKeys(turn.versions, ['before', 'after'])) return false;
  const { before, after } = turn.versions;
  if (!sameKeys(before, versionFields) || !sameKeys(after, versionFields)) return false;
  if (![...Object.values(before), ...Object.values(after)].every(word => word === 'source' || word === 'target')) return false;
  return turn.before === 'answered' && turn.versionRead === 'reached' && Number.isInteger(turn.versionReads) && turn.versionReads > 0
    && turn.afterManagerTarget === 'answered-once' && turn.replyFrom === 'stand-in' && turn.nativeSession === 'not exercised'
    && turn.liveWorkerMove === 'not reached' && turn.liveWorkerMoveReason === liveWorkerMoveReason
    && before.serviceGeneration === 'source' && before.managerVersion === 'source'
    && after.serviceGeneration === 'target' && after.managerVersion === 'target'
    && before.standInCore === after.standInCore;
}

// A budget for the daemon's custodied mover, from the first observed answering and retained status.
// Main bin/daemon: health tick 5-6 s (manager.ts:860), quiet 60 s (manager-move.ts:16),
// cooperative stop 20 s for one seat (manager-children.ts:187), unit identity 90 s (manager-unit.ts:16),
// seat adoption 30 s (manager-move-custodied.ts:18): about 212 s. It is not a maximum: the quiet
// period restarts on a gap or a non-ready tick, and a failed attempt retries after 300 s (:16).
export const hostedTargetReadMs = 300_000;

/** Read once a second until the service and the Manager both report the target, or the time runs out. */
export async function readUntilTarget({ target, timeoutMs, read, now = Date.now, sleep = delay, intervalMs = 1000 }) {
  const deadline = now() + timeoutMs;
  for (let reads = 1; ; reads++) {
    const observed = await read();
    if (observed?.answering === true && observed.service === target && observed.manager === target) return { outcome: 'reached', reads };
    if (now() + intervalMs > deadline) return { outcome: observed === undefined ? 'unreadable' : 'timeout', reads };
    await sleep(intervalMs);
  }
}

function extensionSetWord(extensions, versions) {
  const seeded = (extensions ?? []).filter(entry => entry.source === 'seeded').map(entry => versionWord(entry.version, versions));
  if (seeded.length === 0) return 'unread';
  return new Set(seeded).size === 1 ? seeded[0] : 'other';
}

/** One request to the seat, answered within replyMs; replies are then counted for settleMs more. */
export async function askSeat(peer, seatId, text, { replyMs = 5000, settleMs = 2000 } = {}) {
  const replies = [];
  const hear = (message, delivery) => {
    if (message.from?.id === seatId && message.replyTo) {
      replies.push({ replyTo: message.replyTo, text: (message.parts ?? []).filter(part => part.kind === 'text').map(part => part.text).join(' ') });
    }
    delivery.ack();
  };
  peer.on('message', hear);
  try {
    const sent = await peer.unicast(seatId, text);
    const mine = () => replies.filter(reply => reply.replyTo === sent.id);
    const until = Date.now() + replyMs;
    while (mine().length === 0 && Date.now() < until) await delay(50);
    if (mine().length > 0) await delay(settleMs);
    return mine().map(reply => reply.text);
  } finally { peer.off('message', hear); }
}

/** The seat answers `<request>:<lifecycle>:<loaded core>`; only the word and the core leave here. */
export function turnAnswer(texts, request, lifecycleUid) {
  if (texts.length === 0) return { word: 'no-answer' };
  if (texts.length > 1) return { word: 'answered-twice-or-more' };
  const rest = texts[0].startsWith(`${request}:`) ? texts[0].slice(request.length + 1) : '';
  const cut = rest.lastIndexOf(':');
  if (cut < 0 || rest.slice(0, cut) !== lifecycleUid) return { word: 'other-lifecycle' };
  return { word: 'answered', core: rest.slice(cut + 1) };
}

export function hostedTurnReceipt({ versions, before, read, after, observedBefore, observedAfter, extensionsBefore, extensionsAfter }) {
  const words = (observed, core, extensions) => ({
    serviceGeneration: versionWord(observed?.service, versions), managerVersion: versionWord(observed?.manager, versions),
    standInCore: versionWord(core, versions), extensionSetOnDisk: extensionSetWord(extensions, versions),
  });
  return {
    before: before.word, versionRead: read.outcome, versionReads: read.reads,
    afterManagerTarget: after.word === 'answered' ? 'answered-once' : after.word,
    replyFrom: 'stand-in', nativeSession: 'not exercised', liveWorkerMove: 'not reached', liveWorkerMoveReason,
    versions: { before: words(observedBefore, before.core, extensionsBefore), after: words(observedAfter, after.core, extensionsAfter) },
  };
}
