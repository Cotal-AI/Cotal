import { requestAccountMachine, signedInMachineAccounts } from "@cotal-ai/auth";
import { resolveAuthProvider } from "@cotal-ai/core";
import { findMesh, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { accountComputerId } from "./account-identity.js";
import { ComputerDeviceKeyError, machineAssertionHeartbeat, machineAssertionIssueTime, machineAssertionLeaseExpiry, noteMachineAssertionSupport } from "./machine-assertion.js";
import { COMPUTER_HEARTBEAT_TIMEOUT_MS } from "./worker-protocol.js";

type Metadata = NonNullable<Parameters<typeof requestAccountMachine>[0]["metadata"]>;
export interface WorkerHeartbeatRequest {
  owner: string;
  machineId: string;
  slugs: string[];
  metadata: Metadata;
  ordinaryDue: boolean;
  refreshDue: boolean;
}

type HeartbeatSlot = { space: string; issuedAt?: number; expiresAt?: number };
export type WorkerHeartbeatReply = { kind: "not-started" } | { kind: "idle"; slots: HeartbeatSlot[] } | { kind: "unknown" } | {
  kind: "answered";
  status: number;
  removed: boolean;
  lastSeenAt?: string;
  retryAfterMs?: number;
  refreshed?: boolean;
  keyWarning?: string;
  slots: HeartbeatSlot[];
};
/** Undefined uses the in-process path; false is a native worker on the legacy protocol. */
export type WorkerHeartbeat = false | ((request: WorkerHeartbeatRequest) => Promise<WorkerHeartbeatReply>);

export function createWorkerHeartbeat(home: string) {
  const support = new Set<string>();
  const pending = new Set<string>();
  const checkedAt = new Map<string, number>();
  const slotsFor = (slugs: string[], owner: string) => slugs.map(space => ({ space,
    issuedAt: machineAssertionIssueTime(home, space, owner), expiresAt: machineAssertionLeaseExpiry(home, space, owner) }));
  return async (input: unknown): Promise<WorkerHeartbeatReply> => {
    const request = input as Partial<WorkerHeartbeatRequest> | undefined;
    if (!request || typeof request.owner !== "string" || !Array.isArray(request.slugs) || request.slugs.some(space => typeof space !== "string")
      || typeof request.machineId !== "string" || typeof request.ordinaryDue !== "boolean" || typeof request.refreshDue !== "boolean" || !request.metadata) return { kind: "not-started" };
    const account = signedInMachineAccounts(home).find(row => row.ownerKey === request.owner);
    if (!account) return { kind: "not-started" };
    if (pending.has(account.ownerKey)) return { kind: "unknown" };
    pending.add(account.ownerKey);
    try {
      const machineId = accountComputerId(home, account);
      if (request.machineId !== machineId) return { kind: "unknown" };
      const signal = AbortSignal.timeout(COMPUTER_HEARTBEAT_TIMEOUT_MS - 500);
      const enabled = support.has(account.ownerKey);
      if (enabled && request.refreshDue) await Promise.all(request.slugs.map(async space => {
        try {
          const mesh = findMesh(space);
          if (mesh?.catalogOwner !== account.ownerKey || Date.now() - (checkedAt.get(space) ?? 0) < 30_000) return;
          checkedAt.set(space, Date.now());
          const info = await resolveAuthProvider().serviceEndpointInfo?.({ space, store: workspaceSecretStore(mesh.root),
            dir: userAuthStateDir(mesh.root, space, { readOnly: true }), signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]) });
          noteMachineAssertionSupport(home, space, info?.computerAssertion === "v1");
        } catch { /* The next heartbeat can recheck support. */ }
      }));
      const assertion = machineAssertionHeartbeat(home, account, machineId, request.slugs, enabled);
      if (!request.ordinaryDue && !(request.refreshDue && assertion?.refresh)) return { kind: "idle", slots: slotsFor(request.slugs, account.ownerKey) };
      let prepared: ReturnType<NonNullable<typeof assertion>["prepare"]>;
      let keyWarning: string | undefined;
      try { prepared = assertion?.prepare(); }
      catch (error) {
        if (!(error instanceof ComputerDeviceKeyError)) throw error;
        keyWarning = error.message;
      }
      const result = await requestAccountMachine({ dir: home, idpUrl: account.idpUrl, machineId, method: "PUT", metadata: request.metadata,
        computerAssertion: prepared?.request ?? "probe", signal });
      const body = result.body as { v?: unknown; machine?: { id?: unknown; lastSeenAt?: unknown }; code?: unknown; error?: unknown } | undefined;
      const lastSeenAt = body?.machine?.lastSeenAt;
      const accepted = (result.status === 200 || result.status === 201) && body?.v === 1 && body.machine?.id === machineId
        && typeof lastSeenAt === "string" && Number.isFinite(Date.parse(lastSeenAt));
      if (accepted) {
        if (result.computerAssertion === "v1") support.add(account.ownerKey);
        else support.delete(account.ownerKey);
      }
      const removed = (body?.code ?? body?.error) === "computer-removed";
      if (removed) support.delete(account.ownerKey);
      const refreshed = accepted && assertion?.requested ? support.has(account.ownerKey) && assertion.accept(body, prepared?.key) : undefined;
      return { kind: "answered", status: result.status, removed,
        lastSeenAt: accepted ? lastSeenAt as string : undefined, retryAfterMs: result.retryAfterMs, refreshed,
        keyWarning, slots: slotsFor(request.slugs, account.ownerKey) };
    } catch { return { kind: "unknown" }; }
    finally { pending.delete(account.ownerKey); }
  };
}
