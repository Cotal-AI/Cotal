import { canonicalJson } from "./canonical.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { epRequestSubject, parseEpSubject, type EpRoute } from "./endpoint-subjects.js";
import { isAccountNkey } from "./identity.js";
import { parseRemoteManagerEnvelope, type RemoteManagerEnvelope } from "./remote-manager-authority.js";
import { assertPrincipalOwnerToken, spacePrefix } from "./subjects.js";
import type { IssuedBinding } from "./provision-jwt.js";

const KIND = "manager-capability-authorization";

/** Local dispatch policies, selected by the served command and never sent by the caller. */
export const MANAGER_GRANT_POLICIES = Object.freeze(["existing", "current-grant", "run-start", "run-read", "run-answer"] as const);
export type ManagerGrantPolicy = (typeof MANAGER_GRANT_POLICIES)[number];

/** Local saved-grant lookup for one broker-attributed Manager request. */
export interface ManagerGrantQuery {
  space: string;
  instanceId: string;
  subject: string;
  policy: Exclude<ManagerGrantPolicy, "existing">;
  /** The trusted authority for this space actually offers the interactive deployer exchange. */
  deployerAvailable?: boolean;
  /** Resolved by the authority from verified issuance, never from the caller's request body. */
  issued?: IssuedBinding;
}

type ManagedGrantDenial = { decision: "denied"; retained?: "addressed-answer" | "own-helper" };
export type ManagerGrantDecision = { decision: "allowed"; admin?: boolean } | ManagedGrantDenial | { decision: "unavailable" };

/** These workflow requests still run the Manager's original owner and target checks. */
export const RUN_DRIVER_CURRENT_GRANT_COMMANDS = Object.freeze(["turn", "inspect", "despawn", "spawn", "resolve-cwd"] as const);
export type RunDriverGrantDecision = { decision: "outside-managed-scope"; authority: "run-driver" };

export interface RemoteManagerCapabilityAuthorizationRequest extends RemoteManagerEnvelope {
  v: 1;
  kind: typeof KIND;
  accountPublicKey: string;
  serveEpoch: number;
  /** The exact served subject, including caller, request form and issued generation if present. */
  subject: string;
}

export type RemoteManagerCapabilityDecision =
  | { decision: "allowed"; admin?: boolean }
  | ManagedGrantDenial
  | { decision: "outside-managed-scope"; authority: "run-driver" | "operator-instrument" };

export type RemoteManagerCapabilityAuthorizationResult = RemoteManagerCapabilityAuthorizationRequest &
  { owner: string } & RemoteManagerCapabilityDecision;

const REQUEST_FIELDS = [
  "v", "kind", "space", "actor", "instanceId", "managerLifecycleUid", "requestId",
  "registrationProof", "identities", "accountPublicKey", "serveEpoch", "subject",
];

function badRequest(detail: string): never {
  throw new EpEnvelopeError("bad-request", `${KIND}: ${detail}`, undefined, "not-executed");
}

/** Parse the shape only. The authority must still verify the manager and the broker attribution. */
export function parseRemoteManagerCapabilityAuthorizationRequest(raw: unknown): RemoteManagerCapabilityAuthorizationRequest {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) badRequest("request must be an object");
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).length !== REQUEST_FIELDS.length || REQUEST_FIELDS.some(key => !Object.hasOwn(o, key)))
    badRequest("missing or unknown request field");
  const envelope = parseRemoteManagerEnvelope(o, KIND, KIND);
  if (!isAccountNkey(o.accountPublicKey)) badRequest("accountPublicKey must be an account nkey");
  if (typeof o.serveEpoch !== "number" || !Number.isSafeInteger(o.serveEpoch) || o.serveEpoch < 0)
    badRequest("serveEpoch must be a non-negative safe integer");
  if (typeof o.subject !== "string") badRequest("subject must be a served Manager request subject");
  const parsed = parseEpSubject(o.subject);
  if (parsed?.plane !== "request" || parsed.endpoint !== "manager" || !o.subject.startsWith(`${spacePrefix(envelope.space)}.`) ||
      (parsed.route === "inst" && parsed.instanceId !== envelope.instanceId))
    badRequest("subject does not name this space and Manager route");
  const route: EpRoute = parsed.route === "inst" ? { mode: "inst", instanceId: envelope.instanceId } : { mode: parsed.route };
  if (epRequestSubject(envelope.space, {
    route, endpoint: parsed.endpoint, command: parsed.command, target: parsed.target ?? undefined,
    caller: parsed.caller, nonce: parsed.nonce,
  }) !== o.subject)
    badRequest("subject is not canonical");
  return { v: 1, kind: KIND, ...envelope, accountPublicKey: o.accountPublicKey, serveEpoch: o.serveEpoch, subject: o.subject };
}

/** A malformed or mismatched response says nothing about the caller's authority. */
export function parseRemoteManagerCapabilityAuthorizationResult(
  raw: unknown, request: RemoteManagerCapabilityAuthorizationRequest, expectedOwner: string,
): RemoteManagerCapabilityAuthorizationResult {
  const fail = (): never => { throw new EpEnvelopeError("unavailable", `${KIND}: invalid or mismatched result`, undefined, "not-executed"); };
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return fail();
  const { owner, decision, admin, authority, retained, ...echo } = raw as Record<string, unknown>;
  assertPrincipalOwnerToken(expectedOwner, { allowPlatform: true });
  if (owner !== expectedOwner || Object.keys(echo).length !== REQUEST_FIELDS.length || REQUEST_FIELDS.some(key => !Object.hasOwn(echo, key)))
    return fail();
  try {
    if (canonicalJson(echo) !== canonicalJson(request)) return fail();
  } catch { return fail(); }
  const base = { ...request, owner: expectedOwner };
  const has = (key: string) => Object.hasOwn(raw, key);
  if (decision === "allowed" && !has("authority") && !has("retained") && (!has("admin") || typeof admin === "boolean"))
    return { ...base, decision, ...(typeof admin === "boolean" ? { admin } : {}) };
  if (decision === "denied" && !has("admin") && !has("authority")) {
    if (!has("retained")) return { ...base, decision };
    if (retained === "addressed-answer" || retained === "own-helper") return { ...base, decision, retained };
  }
  if (decision === "outside-managed-scope" && !has("admin") && !has("retained") && (authority === "run-driver" || authority === "operator-instrument"))
    return { ...base, decision, authority };
  return fail();
}
