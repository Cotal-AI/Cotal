import { SERVICE_ESCALATED, type EndpointGateRow, type ServiceStatus } from "@cotal-ai/core";

export interface ResolveGate {
  row: EndpointGateRow;
  /** Ceiling of the gate's broker timestamp in Unix seconds, preserving subsecond rounding. */
  storedAtCeilSeconds: number;
}

const EXPIRY_GRACE_SECONDS = 2 * 5 + 1;
const REVOCATION_GRACE_SECONDS = 60 + EXPIRY_GRACE_SECONDS;

export async function resolveState(
  gate: ResolveGate | undefined, nowMs: number, specRevision: number,
  revocationConfirmed: (assignmentDigest: string) => Promise<boolean>, readStatus: () => Promise<ServiceStatus | undefined>,
): Promise<{ state: string | null; reported?: true }> {
  const row = gate?.row;
  const freeze = row?.state === "frozen" ? row.op.kind : undefined;
  if (row?.state === "retired" || (row?.authorityFamily !== "service" && freeze === "retirement")) return { state: "retired" };

  if (gate && row?.authorityFamily === "service") {
    const service = row.serviceAuthority;
    if (!service) throw new Error("a standalone gate is missing its service authority");
    if (service.state === "revoked" && (nowMs >= (gate.storedAtCeilSeconds + REVOCATION_GRACE_SECONDS) * 1000
      || await revocationConfirmed(service.assignmentDigest))) return { state: "revoked" };
    const expiresAt = Math.min(service.rootExpiresAt ?? Infinity, service.approvalExpiresAt ?? Infinity);
    if (nowMs >= (expiresAt + EXPIRY_GRACE_SECONDS) * 1000) return { state: "expired" };
  }
  if (freeze === "registration") return { state: "registering" };

  const status = await readStatus();
  if (!status || (status.state !== SERVICE_ESCALATED && status.observedSpecRevision < specRevision)) return { state: null };
  return { state: status.state, reported: true };
}
