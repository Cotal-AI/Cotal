import { parseAgentUid, type EpErrorDetail } from "@cotal-ai/core";
import { isCall, sameEndpoint } from "./access-call.js";
import type { AccessAction, AccessSelector } from "./access-evaluator.js";
import { COMPONENT, parseCall, selector, strings, targetFits } from "./access-records.js";

// The cut-agent request: its closed body, its parse, the shapes of its answers and refusals, and the
// constants a reader needs. Each constant and shape here follows the proposed §15.8 text, which SPEC.md does not hold
// yet. Of the detail kinds named here, SPEC.md at this revision defines only the refused one, with the refusal envelope (SPEC 10592-10598).
// Nothing here stores, reads a clock or a file, or calls the network: each function takes values and returns a value.

/**
 * The detail kinds of a cut-agent reply, as the proposed §15.8 text names them. Only `refused` is in SPEC.md
 * (SPEC 10594); `cutPending` and `requestConflict` are the proposed text's.
 */
export const CUT_DETAIL_KINDS = {
  refused: "ai.cotal.access.refused",
  cutPending: "ai.cotal.access.cut-pending",
  requestConflict: "ai.cotal.access.request-conflict",
} as const;

/**
 * The code and clauses of each refusal row of the proposed §15.8 table, in the table's order. A reply carries one
 * `refused` detail for each clause. The proposed text gives the `requestConflict` row a `request-conflict` detail too;
 * nothing here builds that reply.
 */
export const CUT_REFUSALS = {
  malformedBody: { code: "bad-request", clauses: ["15.1"] },
  unimplementedAction: { code: "unimplemented", clauses: ["15.1"] },
  notEnabled: { code: "failed-precondition", clauses: ["15"] },
  markerUnset: { code: "failed-precondition", clauses: ["15.3"] },
  snapshotUnavailable: { code: "unavailable", clauses: ["15.3"] },
  noActingEntity: { code: "permission-denied", clauses: ["15.1"] },
  retiredCaller: { code: "permission-denied", clauses: ["15.2"] },
  noRoute: { code: "permission-denied", clauses: ["15.2"] },
  notFound: { code: "not-found", clauses: ["15.1"] },
  revoked: { code: "failed-precondition", clauses: ["15.1"] },
  doesNotFit: { code: "resource-exhausted", clauses: ["15.4", "15.5"] },
  modesUnverifiable: { code: "failed-precondition", clauses: ["15.5"] },
  revisionMoved: { code: "conflict", clauses: ["15.5"] },
  requestConflict: { code: "conflict", clauses: ["15.2"] },
  notNarrowing: { code: "internal", clauses: ["15.5"] },
} as const;

/** The fields the authority sets when it builds the rule, as the proposed §15.8 text lists them. A body that names one is refused, so a caller cannot choose a may rule, another author or a wider reach. */
export const WRITER_OWNED_FIELDS = ["effect", "who", "author", "authorOwner", "reach", "spaceOwnerTags", "id"] as const;

const NAMED_ACTIONS = ["read", "post", "tags", "access", "manage", "see"] as const;
const REQUEST_ID = /^[A-Za-z0-9_-]{1,64}$/;
const FIELDS = ["requestId", "agent", "action", "which", "same"] as const;

/** The actions a request names: the stored-rule actions, `manage` and `see`. */
export type CutAction = AccessAction | "manage" | "see";

/** The request body, closed: `same` is optional. `agent` is the permanent agent ID whose access the cut removes. */
export type CutAgentRequest = {
  readonly requestId: string;
  readonly agent: string;
  readonly action: CutAction;
  readonly which: AccessSelector;
  readonly same?: readonly string[];
};

/** The parse of a raw body: the request, or the reason it is refused. It never throws. */
export type CutAgentParse = { readonly ok: true; readonly request: CutAgentRequest } | { readonly ok: false; readonly reason: string };

/** A refusal before it is a reply: a row of {@link CUT_REFUSALS} and the reason that names the failure it prevents. */
export type CutRefusal = { readonly code: string; readonly clauses: readonly string[]; readonly reason: string };

/** A refusal reply: nothing was stored, and one `refused` detail names each clause (SPEC 10592-10598). */
export type CutRefusalReply = {
  readonly v: 1;
  readonly ok: false;
  readonly error: { readonly code: string; readonly message: string; readonly outcome: "not-executed"; readonly details: EpErrorDetail[] };
};

/** The answer when the boundary is confirmed. */
export type CutAnswer = {
  readonly v: 1;
  readonly ok: true;
  readonly data: {
    readonly requestId: string;
    readonly ruleId: string;
    readonly revision: string;
    readonly state: "in-force";
    readonly changed: boolean;
    readonly affected: number;
    readonly reissued: number;
    readonly targetMissed: boolean;
  };
};

/** The detail of a cut that committed and whose boundary is not confirmed. `waiting` names each unmet condition and nothing else. */
export type CutPendingDetail = {
  readonly kind: typeof CUT_DETAIL_KINDS.cutPending;
  readonly ruleId: string;
  readonly revision: string;
  readonly waiting: readonly ("eviction" | "consumer" | "purge" | "decision" | "earlier-narrowing")[];
  readonly targetMissed: boolean;
};

/** The answer when the commit is confirmed and the boundary is not by the deadline. */
export type CutPendingReply = {
  readonly v: 1;
  readonly ok: false;
  readonly error: { readonly code: "deadline-exceeded"; readonly message: string; readonly outcome: "executed"; readonly details: readonly [CutPendingDetail] };
};

/** The answer when the commit is not confirmed by the deadline: no `cut-pending` detail, because nothing is known to be stored. */
export type CutUnknownReply = {
  readonly v: 1;
  readonly ok: false;
  readonly error: { readonly code: "deadline-exceeded"; readonly message: string; readonly outcome: "unknown" };
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const WRITER_OWNED = "is set by the authority: a caller who chose it could write a may rule, a forbid on another agent, or a rule stored as someone else";

function bodyFailure(raw: Record<string, unknown>): string | undefined {
  for (const field of WRITER_OWNED_FIELDS) if (Object.hasOwn(raw, field)) return `${field} ${WRITER_OWNED}`;
  const extra = Object.keys(raw).find(key => !FIELDS.some(field => field === key));
  if (extra !== undefined) return `the field ${extra} is not part of the closed request, so it could change a rule the caller did not state`;
  const missing = FIELDS.find(field => field !== "same" && !Object.hasOwn(raw, field));
  return missing === undefined ? undefined : `the field ${missing} is missing, so the cut would name no ${missing}`;
}

function parseAction(raw: unknown): CutAction {
  if (isRecord(raw)) return parseCall(raw);
  const named = NAMED_ACTIONS.find(candidate => candidate === raw);
  if (named === undefined) throw new Error(`action: expected one of ${NAMED_ACTIONS.join(", ")} or a call object`);
  return named;
}

/** `manage` targets an agent and `see` an endpoint (SPEC 10380, 10383); every other action uses the stored-rule test. */
function fits(action: CutAction, which: { readonly kind: "channel" | "person" | "agent" | "endpoint" }): boolean {
  if (action === "manage") return which.kind === "agent";
  if (action === "see") return which.kind === "endpoint";
  return targetFits(action, which);
}

/** A call cut names the endpoint it calls, as a stored call rule does, so a body no stored rule could carry is refused here. */
function callNamesItsEndpoint(action: CutAction, which: AccessSelector): boolean {
  if (!isCall(action) || !("id" in which)) return true;
  return typeof which.id !== "string" && sameEndpoint(which.id, action.endpoint);
}

function parseFields(raw: Record<string, unknown>): CutAgentRequest {
  const { requestId } = raw;
  if (typeof requestId !== "string" || !REQUEST_ID.test(requestId)) throw new Error("requestId: expected 1 to 64 of A-Z a-z 0-9 _ -");
  const agent = parseAgentUid(raw.agent);
  const action = parseAction(raw.action);
  const which = selector(raw.which, "which");
  const same = Object.hasOwn(raw, "same") ? { same: strings(raw.same, 1, 4, COMPONENT, "same") } : {};
  const kind = isCall(action) ? "call" : action;
  if (!fits(action, which)) throw new Error(`which: a ${which.kind} selector does not fit the ${kind} action`);
  if (!callNamesItsEndpoint(action, which)) throw new Error("which: a call cut names the endpoint it calls");
  return { requestId, agent, action, which, ...same };
}

/**
 * Reads a raw request body. A body that names a field the authority sets is refused with a reason that names the
 * field, before any other check. The grammar of `which`, `same` and a call action is the one stored rules use.
 */
export function parseCutAgentRequest(raw: unknown): CutAgentParse {
  if (!isRecord(raw)) return { ok: false, reason: "the body is not an object, so no field of the request can be read" };
  const failure = bodyFailure(raw);
  if (failure !== undefined) return { ok: false, reason: failure };
  try {
    return { ok: true, request: parseFields(raw) };
  } catch (cause) {
    return { ok: false, reason: cause instanceof Error ? cause.message : String(cause) };
  }
}
