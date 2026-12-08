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
