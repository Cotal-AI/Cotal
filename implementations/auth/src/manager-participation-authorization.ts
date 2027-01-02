import {
  EpEnvelopeError,
  assertDerivedOwnerToken,
  assertLifecycleToken,
  assertValidOwnerToken,
  parseRemoteManagerEnvelope,
  type RemoteManagerParticipationAuthorizationRequest,
  type RemoteManagerParticipationAuthorizationResult,
} from "@cotal-ai/core";
import { withCurrentGrantRead } from "./ledger.js";
import { liveCapabilityRestricted } from "./live-native-restriction.js";
import type { ObserveManagerGate } from "./managed-agent-enrollment.js";
import { requireCurrentServeTimeManager } from "./manager-admin-authorization.js";
import { observeGate, readLifecycleHeadForOperation, type LifecycleRegistry } from "./lifecycle-registry.js";

const WHAT = "manager participation authorization";
const bad = (message: string): never => { throw new EpEnvelopeError("bad-request", `${WHAT} request ${message}`); };

export function parseRemoteManagerParticipationAuthorizationRequest(raw: unknown): RemoteManagerParticipationAuthorizationRequest {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) bad("must be an object");
  const o = raw as Record<string, unknown>;
  const allowed = new Set(["v", "kind", "space", "actor", "instanceId", "managerLifecycleUid", "requestId", "registrationProof", "serveEpoch", "identities", "caller"]);
  for (const key of Object.keys(o)) if (!allowed.has(key)) bad(`carries unknown field ${JSON.stringify(key)} (the protocol is closed)`);
  const envelope = parseRemoteManagerEnvelope(o, "manager-participation-authorization", WHAT);
  if (typeof o.serveEpoch !== "number" || !Number.isSafeInteger(o.serveEpoch) || o.serveEpoch < 0) bad("serveEpoch must be a non-negative safe integer");
  const exact = (value: unknown, keys: string[], field: string): Record<string, unknown> => {
    if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== [...keys].sort().join(",")) bad(`${field} must contain exactly ${keys.join(", ")}`);
    return value as Record<string, unknown>;
  };
  const caller = exact(o.caller, ["owner", "actor", "lifecycleUid"], "caller");
  for (const key of ["owner", "actor", "lifecycleUid"] as const) if (typeof caller[key] !== "string" || caller[key].length === 0) bad(`requires non-empty caller.${key}`);
  return { v: 1, kind: "manager-participation-authorization", ...envelope, serveEpoch: o.serveEpoch as number,
    caller: { owner: assertDerivedOwnerToken(caller.owner as string), actor: assertValidOwnerToken(caller.actor as string), lifecycleUid: assertLifecycleToken(caller.lifecycleUid as string, `${WHAT} caller lifecycleUid`) } };
}

export async function readParticipationLifecycle(registry: LifecycleRegistry, owner: string, actor: string) {
  const head = await readLifecycleHeadForOperation(registry, owner, actor);
  if (head?.mapping.state !== "active") return head;
  const gate = await observeGate(registry, head.mapping.lifecycleUid);
  if (!gate) throw new EpEnvelopeError("unavailable", "the active lifecycle has no readable issuance gate");
  return gate.row.state === "open" ? head : undefined;
}

export async function authorizeRemoteManagerParticipation(args: {
  request: RemoteManagerParticipationAuthorizationRequest;
  space: string;
  managerOwner: string;
  managerScope: string[];
  proofSecret: string | Uint8Array;
  dir: string;
  observeManagerGate: ObserveManagerGate;
  readLifecycle: (owner: string, actor: string) => Promise<{ mapping: { lifecycleUid: string; state: string } } | undefined>;
}): Promise<RemoteManagerParticipationAuthorizationResult> {
  const request = parseRemoteManagerParticipationAuthorizationRequest(args.request);
  await requireCurrentServeTimeManager(args, request, WHAT);
  let authorized = false;
  if (request.caller.owner === args.managerOwner) {
    try {
      const { owner, actor, lifecycleUid: uid } = request.caller;
      const lifecycle = await args.readLifecycle(owner, actor);
      authorized = await withCurrentGrantRead(args.dir, read => {
        const row = read(owner, actor);
        if (row?.kind !== "managed-agent" || row.lifecycleUid !== uid ||
            lifecycle?.mapping.state !== "active" || lifecycle.mapping.lifecycleUid !== uid) return false;
        const custody = row.custody;
        const permitted = custody?.kind === "foreground"
          ? /^pa_[a-z2-7]{26}$/.test(actor) && row.scope.includes("run")
          : custody?.kind === "remote-manager" && custody.instanceId === request.instanceId &&
            (row.scope.includes("run") || row.scope.includes("admin"));
        return permitted && !liveCapabilityRestricted(args.dir, args.space, { owner, actor, uid }, row, "run", read);
      });
    } catch (error) {
      if (error instanceof EpEnvelopeError && (error.code === "permission-denied" || error.code === "failed-precondition")) authorized = false;
      else throw new EpEnvelopeError("unavailable", `${WHAT} cannot read current caller authority: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { ...request, owner: args.managerOwner, authorized };
}
