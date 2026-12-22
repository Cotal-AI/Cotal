import { isCall } from "./access-call.js";
import { CUT_DETAIL_KINDS, CUT_REFUSALS, parseCutAgentRequest, type CutAgentRequest, type CutRefusal, type CutRefusalReply } from "./cut-agent-contract.js";

// The first step of the proposed §15.8 order of checks: the body, the space state and the action. None of them
// depends on the target agent or on the caller. The first check that fails answers. Each check takes values and
// returns a value: no store, clock, file or network. The state and action refusals carry a reason that names the
// failure they prevent, and a malformed body carries the reason of the field it refused.

/** The part of a tag head these checks read. A `RegistrationHead` has this shape, and nothing else of it is read. */
export type CutHead = { readonly cut?: { readonly started?: true; readonly forbidWrite?: true } };

/** The request, or the refusal reply. A refusal stores nothing. */
export type CutAgentChecked = { readonly ok: true; readonly request: CutAgentRequest } | { readonly ok: false; readonly reply: CutRefusalReply };

const NOT_ENABLED = "cut writes are not enabled in this space, so no issuer or authorizer has been checked for enforcing a stored forbid";
const MARKER_UNSET = "the forbid-write marker is unset, so a forbid stored now could be ignored by an issuer or authorizer that has not been confirmed to enforce it";
const SEE_NOT_IMPLEMENTED = "the evaluator does not decide see cuts yet, and the access readers cannot parse a see rule, so a stored one would make every reader fail closed";
const CALL_NOT_IMPLEMENTED = "the issuer does not yet omit every class grant of the endpoint that can reach instanceId, so a stored call cut would leave the caller's request rows in its credential";
const MANAGE_NOT_IMPLEMENTED = "the access readers do not parse or decide manage rules yet, so a stored one would make every reader fail closed";

const refusal = (row: keyof typeof CUT_REFUSALS, reason: string): CutRefusal => ({ ...CUT_REFUSALS[row], reason });

/** The reply of a refusal: one `refused` detail for each clause, and a message that says nothing was stored and why. */
function replyOf(refused: CutRefusal): CutRefusalReply {
  const details = refused.clauses.map(clause => ({ kind: CUT_DETAIL_KINDS.refused, clause }));
  return { v: 1, ok: false, error: { code: refused.code, message: `Nothing was stored: ${refused.reason}`, outcome: "not-executed", details } };
}

/**
 * The refusal the space state calls for, or undefined when cut writes are enabled. The head cannot tell the membership
 * ends of enablement's first step from a later person's end, so no end record is read: the forbid-write marker, which
 * the proposed enablement order sets after that step, stands for them, and one person's later end does not refuse every cut.
 * A head with a started mark and no marker answers 15.3, which holds while the first step runs and after it, until
 * the marker is set.
 */
function stateRefusal(head: CutHead): CutRefusal | undefined {
  const cut = head.cut;
  if (cut?.forbidWrite === true) return undefined;
  return cut?.started === true ? refusal("markerUnset", MARKER_UNSET) : refusal("notEnabled", NOT_ENABLED);
}

/**
 * Checks a raw cut-agent body against the tag head. In order: a body that is not the closed request
 * (`bad-request`, 15.1); a space whose cut writes are not enabled (`failed-precondition`, 15) or whose forbid-write
 * marker is unset (`failed-precondition`, 15.3); a `see`, `call` or `manage` cut (`unimplemented`, 15.1), after its body parsed.
 */
export function checkCutAgentRequest(raw: unknown, head: CutHead): CutAgentChecked {
  const parsed = parseCutAgentRequest(raw);
  if (!parsed.ok) return { ok: false, reply: replyOf(refusal("malformedBody", parsed.reason)) };
  const state = stateRefusal(head);
  if (state !== undefined) return { ok: false, reply: replyOf(state) };
  const { action } = parsed.request;
  if (action === "see") return { ok: false, reply: replyOf(refusal("unimplementedAction", SEE_NOT_IMPLEMENTED)) };
  if (isCall(action)) return { ok: false, reply: replyOf(refusal("unimplementedAction", CALL_NOT_IMPLEMENTED)) };
  if (action === "manage") return { ok: false, reply: replyOf(refusal("unimplementedAction", MANAGE_NOT_IMPLEMENTED)) };
  return { ok: true, request: parsed.request };
}
