/** The node-free call path of the §13.5 verbs (`epCall`, `epCast`, the instance probe), shared by
 *  `endpoint-verbs` and the browser entry. Moved unchanged from `endpoint-verbs.ts`. */
import { protectedConnection } from "./broker-protected.js";
import { sealedCommand, sealedFailure } from "./endpoint-sealed.js";
import { base64url } from "./base64url.js";
import type { Msg, NatsConnection, Subscription } from "@nats-io/transport-node";
import { BROKER_REFUSAL_CAUSE, isPermissionViolation, openPublishDenialWatch } from "./endpoint-publish-denial.js";
import { carriesStoredReplyProvenance } from "./endpoint-provenance.js";
import { spacePrefix } from "./subjects.js";
import { epRequestSubject, parseEpSubject, callerRailTokens, epPlaneTokens, assertIdToken, assertLifecycleToken, assertBoundedOwner, epPrincipalRequestSubject, epPrincipalReplySubject, epPrincipalCallerReplyFilter, epPrincipalNoRespondersSubject, isIssuedCaller, EP_PRINCIPAL_MAX_DEADLINE_MS, type EpCaller, type EpPrincipal, type EpRoute, type EpTarget, type PrincipalAuthority } from "./endpoint-subjects.js";
import { EpEnvelopeError, EP_UNBOUND_RESPONDER, EP_UNANSWERED, EP_REGISTRY_READ_FAILED, EP_UNDECLARED_ARG, EP_BIND_REFUSED, EP_REQUEST_SIZE, type EpRequestSizeDetail, bindRefusalMarked, parseEndpointReply, assertArgsValid, assertOutputValid, type EndpointRequest, type EndpointReply, type EpCorrelation, type EpTargetBlock, type EpUnboundResponderDetail, type EpBindRefusedDetail, type EpUnansweredDetail, type EpRegistryReadFailedDetail, type EpErrorDetail, type EpBindBlock } from "./endpoint-envelope.js";
import { markUnsent, replyRefusedBeforeEffect } from "./endpoint-error.js";
import type { CompiledContract } from "./schema-profile.js";
import { trackServiceReply } from "./endpoint-service-replies.js";
import { assertDisplayLabelReply } from "./display-label-reply.js";
import type { RegistryForm } from "./registry-contract.js";
import { coversProjectedCall, projectedCallValues, ProjectedCallRefusal } from "./registry-call-coverage.js";
import { assertCheckedEndpointTime, checkedOutcomeUnknown, CHECKED_ENDPOINT_INGRESS, type CheckedEndpointRequest } from "./checked-endpoint-contract.js";
import type { IssuedCaller } from "./endpoint-subjects.js";

// ---- shared request construction ---------------------------------------------------------------

/** A verb's target: one input shape that builds BOTH halves of the §13.2/§13.3 targeted form —
 *  the subject's authorization-mode token block and the body target block — so they can never
 *  disagree. `self` carries no body target (the caller triple IS the target, §13.3). */
export type EpVerbTarget =
  | { mode: "self" }
  | { mode: "owner" | "any" | "child" | "ledger" | "handle" | "exact"; owner: string; actor: string; lifecycleUid: string; mappingRevision?: number };

/** What every verb needs to address one command: the compiled §13.7 contracts (digests derive
 *  from `closureDigest`, exactly like the serve table), the caller triple the credential pins,
 *  and an optional display name for the advisory `from.name`. */
export interface EpVerbOp {
  endpoint: string;
  command: string;
  contract: { input: CompiledContract; output: CompiledContract };
  caller: EpCaller;
  args?: Record<string, unknown>;
  target?: EpVerbTarget;
  /** The incarnation this caller resolved against (§13.3). Carrying it makes a responder that is
   *  not that incarnation refuse BEFORE running the command, which is the only place the refusal
   *  can be a guard rather than a report. Omitted ⇒ any member of the class may serve the call. */
  bind?: EpBindBlock;
  correlation?: EpCorrelation;
  /** Opaque signed authorization-context slot (§13.3); carried as-is. */
  auth?: string;
  goalId?: string;
  /**
   * A caller-PINNED envelope id, replacing the per-publish nonce. A goal-accepting command binds
   * its goal under the envelope id, so a durable caller that must resubmit idempotently — a
   * workflow run resuming across a crash re-derives the same `requestId` and the far side serves
   * the recorded acceptance instead of accepting twice — pins the id it derived BEFORE submitting.
   * Validated as an id token; reply correlation still rides the per-publish subject nonce, so two
   * calls pinning one id cannot cross-deliver replies.
   */
  id?: string;
  /** Advisory display name for `from.name`; `from.id` is DERIVED from the caller triple, so it
   *  always equals the broker-authenticated sender principal (§13.3). */
  name?: string;
}

const nonce = (): string => base64url(globalThis.crypto.getRandomValues(new Uint8Array(24))); // 32 tokens of [A-Za-z0-9_-], 192 bits

export function subjectTarget(t: EpVerbTarget): EpTarget {
  if (t.mode === "self") return { mode: "self" };
  if (t.mode === "handle" || t.mode === "exact")
    return { mode: t.mode, tOwner: t.owner, tActor: t.actor, tUid: t.lifecycleUid };
  return { mode: t.mode, tOwner: t.owner };
}

function bodyTarget(t: EpVerbTarget): EpTargetBlock | undefined {
  if (t.mode === "self") return undefined;
  return {
    owner: assertBoundedOwner(t.owner, "target owner"),
    actor: t.actor,
    lifecycleUid: assertLifecycleToken(t.lifecycleUid, "target lifecycleUid"),
    ...(t.mappingRevision !== undefined ? { mappingRevision: t.mappingRevision } : {}),
  };
}

/** The args as the responder will parse them, gated by the caller's own contract BEFORE publish.
 *  §13.7: the same validator and the same budget the responder runs, so a request this boundary
 *  admits pins digests the responder can honor or reject, never digests detached from the payload.
 *  JSON drops a key whose value is undefined, and validating the object itself refused, against an
 *  older responder's closed contract, a key that never reaches it. */
function validatedArgs(op: EpVerbOp): Record<string, unknown> | undefined {
  let args: Record<string, unknown> | undefined;
  try {
    args = op.args === undefined ? undefined : JSON.parse(JSON.stringify(op.args)) as Record<string, unknown>;
  } catch (e) {
    // A value JSON cannot carry (a BigInt, a cycle, a throwing toJSON) is malformed args that never
    // left this caller: a `not-executed` refusal like the contract check below, never an unknown outcome.
    throw new EpEnvelopeError("bad-request", `args cannot be sent as JSON: ${e instanceof Error ? e.message : String(e)}`, undefined, "not-executed");
  }
  try {
    assertArgsValid(op.contract.input.validate, args);
  } catch (e) {
    if (!(e instanceof EpEnvelopeError)) throw e;
    // A sealed command's local refusal names the rule broken, never a value or a property name.
    const seal = sealedCommand(op.endpoint, op.command);
    if (seal) throw new EpEnvelopeError(e.code, "refused (schema)", [{ kind: seal.detail, reason: "schema" }], "not-executed");
    // Nothing was published, so the refusal is `not-executed` (§13.3). A key the contract does not
    // declare is marked, with the instance the request binds, so a surface that knows both builds can
    // name the version skew and ask that instance which release it runs.
    const property = op.contract.input.validate.errors?.[0]?.additionalProperty;
    throw markUnsent(new EpEnvelopeError(e.code, e.message, typeof property === "string" ? [{ kind: EP_UNDECLARED_ARG, property, ...(op.bind !== undefined ? { instanceId: op.bind.instanceId } : {}) }] : undefined, "not-executed"));
  }
  return args;
}

/** The §13.3 envelope every route sends: the pinned digests, the verb, the validated args and a
 *  `from.id` DERIVED from the caller triple, so it always equals the broker-authenticated sender. */
function requestEnvelope(
  op: EpVerbOp,
  verb: { replyExpected: boolean; deadlineMs?: number },
  args: Record<string, unknown> | undefined,
  pin = true,
): { requestId: string; body: Uint8Array } {
  const requestId = op.id !== undefined ? assertIdToken(op.id, "pinned envelope id") : nonce();
  const env: EndpointRequest = {
    v: 1,
    id: requestId,
    op: {
      endpoint: op.endpoint,
      command: op.command,
      // `describe` pins no contract (§13.7), so a digest carried on it is refused.
      ...(pin ? { inputDigest: op.contract.input.closureDigest, outputDigest: op.contract.output.closureDigest } : {}),
    },
    class: "ephemeral", // journal work rides epj submissions, never a rail verb (§13.4/§13.5)
    replyExpected: verb.replyExpected,
    ...(op.goalId !== undefined ? { goalId: op.goalId } : {}),
    ...(op.target && op.target.mode !== "self" ? { target: bodyTarget(op.target) } : {}),
    ...(op.bind !== undefined ? { bind: { instanceId: assertLifecycleToken(op.bind.instanceId, "bind instanceId"), epoch: op.bind.epoch } } : {}),
    ...(args !== undefined ? { args } : {}),
    from: { id: `${op.caller.owner}.${op.caller.actor}`, name: op.name ?? op.caller.actor },
    ...(verb.deadlineMs !== undefined ? { deadlineMs: verb.deadlineMs } : {}),
    ...(op.correlation !== undefined ? { correlation: op.correlation } : {}),
    ...(op.auth !== undefined ? { auth: op.auth } : {}),
  };
  return { requestId, body: new TextEncoder().encode(JSON.stringify(env)) };
}

export function buildRequest(
  space: string,
  route: EpRoute,
  op: EpVerbOp,
  verb: { replyExpected: boolean; deadlineMs?: number },
): { subject: string; requestId: string; n: string; body: Uint8Array } {
  return buildValidatedRequest(space, route, op, verb, validatedArgs(op));
}

function buildValidatedRequest(space: string, route: EpRoute, op: EpVerbOp,
  verb: { replyExpected: boolean; deadlineMs?: number }, args: Record<string, unknown> | undefined) {
  // The responder refuses these too (§13.3), but a caller that would emit an unservable request
  // should not have to learn it from a round trip: `describe` is what produces a bind, and a
  // scatter addresses every incarnation, so neither can carry one.
  if (op.bind !== undefined) {
    if (op.command === "describe")
      throw new EpEnvelopeError("bad-request", "describe carries no bind: it is the bootstrap that produces one (SPEC 13.3)");
    if (route.mode === "all")
      throw new EpEnvelopeError("bad-request", "a scatter addresses every incarnation; a bind would make every member but one refuse (SPEC 13.5)");
    if (route.mode === "inst" && op.bind.instanceId !== route.instanceId)
      throw new EpEnvelopeError("bad-request", `bind.instanceId "${op.bind.instanceId}" contradicts the inst-rail route's instance "${route.instanceId}" (SPEC 13.2)`);
  }
  const n = nonce();
  const subject = epRequestSubject(space, {
    route, endpoint: op.endpoint, command: op.command,
    ...(op.target ? { target: subjectTarget(op.target) } : {}),
    caller: op.caller, nonce: n,
  });
  return { subject, n, ...requestEnvelope(op, verb, args) };
}

/** The bytes one call puts on the wire before any header: its subject plus its serialized body, built
 *  by {@link buildRequest} itself, so it cannot disagree with what is sent. `deadlineMs` is serialized
 *  into the body, so it is measured with the value the attempt sends. */
export function requestFrameBytes(space: string, route: EpRoute, op: EpVerbOp, deadlineMs?: number): number {
  const req = buildRequest(space, route, op, { replyExpected: true, ...(deadlineMs !== undefined ? { deadlineMs } : {}) });
  return new TextEncoder().encode(req.subject).byteLength + req.body.byteLength;
}

/** Headroom under `max_payload` for the headers a request carries. */
export const EP_REQUEST_HEADER_ALLOWANCE = 256;

/** Sizes one attempt's args against its own frame (E6, E21). Called INSIDE the attempt, once per
 *  attempt (a re-issue or a re-resolve measures again), with `measure(args)` the bytes that attempt
 *  would put on the wire for `args` (its real route, bind, caller, nonce length and deadline) and
 *  `budget` the connection's `max_payload` less {@link EP_REQUEST_HEADER_ALLOWANCE}. Returns the args to
 *  send; throws to refuse before anything is published. */
export type EpArgsFit = (measure: (args: Record<string, unknown>) => number, budget: number) => Record<string, unknown>;

// Node clamps a `setTimeout` delay beyond 2^31-1 ms (~24.8 days) to 1ms, so an over-large deadline
// would fire IMMEDIATELY (an unbounded budget masquerading as a huge one). Bound every budget to the
// timer range so the deadline the caller passes is the deadline the timer honors.
const MAX_TIMER_MS = 2_147_483_647;
export function assertDeadline(deadlineMs: number, what = "deadlineMs"): number {
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0 || deadlineMs > MAX_TIMER_MS)
    throw new EpEnvelopeError("bad-request", `${what} ${deadlineMs} must be a positive budget within the timer bound ${MAX_TIMER_MS}ms (SPEC 13.3: bounded, never unbounded; a larger setTimeout clamps to 1ms)`);
  return deadlineMs;
}

/** A NATS "no responders" control message: the broker answered that the request subject had zero
 *  subscribers (SPEC 13.5: no responder → unavailable), delivered to the publish reply-to as an empty
 *  message with a 503 status header — distinct from a responder that exists but missed the deadline.
 *  A responder CAN attach a 503 header to its own reply, so this header alone is not proof of broker
 *  authorship: callers must trust it ONLY on the reserved no-responders sentinel subject (which carries
 *  no responder publish grant), never on a normal reply subject. */
export function isNoRespondersMsg(msg: Msg): boolean {
  const h = msg.headers as { code?: number; status?: string } | null | undefined;
  return h != null && (h.code === 503 || h.status === "503");
}

/** What a liveness probe can establish about ONE frozen instance (§13.5). Only `gone` is an
 *  AFFIRMATIVE fact — the broker itself reporting that the instance holds no subscription on its
 *  own rail. `live` and `unknown` are handled identically by the gather: they license nothing and
 *  the full deadline stands. There is deliberately NO verdict for "its presence entry expired":
 *  a lapsed heartbeat is absence of evidence, and reading absence of evidence as death is how a
 *  slow correct answer becomes a fast wrong one. */
export type EpInstanceLiveness = "gone" | "live" | "unknown";

/**
 * Ask the BROKER whether one instance still holds a subscription on its own `inst` rail (§13.2).
 *
 * A serving incarnation subscribes `ep.inst.<endpoint>.<instanceId>.<command>.>` for every command
 * it serves, so a request published there with a reply-to only the broker can reach either draws
 * the broker's no-responders 503 — an affirmative statement that this instance holds no
 * subscription — or draws nothing at all.
 *
 * NOTHING IS `unknown` BUT A REFUSED PUBLISH, AND NOTHING IS EVER DEATH. A slow broker, a responder
 * that receives the request and declines to answer, and a perfectly healthy instance are
 * indistinguishable from here, and every one of them must keep the caller waiting. A REFUSED
 * PUBLISH IS THE ONE EXCEPTION, and it is a refusal rather than a verdict: `nc.publish` returns
 * normally on a violation, so the permission watch (see {@link openPublishDenialWatch}, registered
 * before the publish and released in the `finally`) races the budget and settles the probe
 * `permission-denied` naming the refused subject as soon as the connection reports it — never a
 * silent `unknown` that consumes the full budget on a permission problem. The failure direction is
 * otherwise the whole safety argument: because only a 503 says anything, a short probe budget can
 * never turn a live instance into a fast `missing` — it can only fail to speed up a dead one.
 *
 * It rides `describe` because §13.7 makes every endpoint serve it and it carries no effect, and it
 * rides as a CAST: the verdict comes from the transport, not from an answer, so nothing is read and
 * an instance whose describe is broken still reads as present.
 */
export async function epProbeInstanceInterest(
  nc: NatsConnection,
  space: string,
  endpoint: string,
  instanceId: string,
  caller: EpCaller,
  opts: { deadlineMs: number },
): Promise<EpInstanceLiveness> {
  const deadlineMs = assertDeadline(opts.deadlineMs);
  const iId = assertLifecycleToken(instanceId, "instanceId");
  const n = nonce();
  const subject = epRequestSubject(space, { route: { mode: "inst", instanceId: iId }, endpoint, command: "describe", caller, nonce: n });
  const env = {
    v: 1, id: nonce(), op: { endpoint, command: "describe" }, class: "ephemeral",
    replyExpected: false, from: { id: `${caller.owner}.${caller.actor}`, name: caller.actor },
  };
  // The SAME reserved sentinel `epCall` uses, for the same reason: no responder holds a publish
  // grant for the `_nr._nr._nr` reply subject (§13.9), so a 503 arriving there is the broker's own
  // control frame and cannot be forged by a recipient that knows the nonce.
  const noRespReplyTo = noRespondersReplyTo(space, caller, n);
  // REGISTER THE PERMISSION WATCH BEFORE THE PUBLISH IT IS WATCHING, and race it against the
  // budget: a refused publish that expired into `unknown` would read a permission problem as "no
  // verdict" and pay the full budget for it — the exact slow masquerade the watch exists to end.
  const denialWatch = openPublishDenialWatch(nc, subject, () => new EpEnvelopeError("permission-denied",
    `the liveness probe for ${endpoint}.${iId} was REFUSED BY THE BROKER, not unanswered: this caller's credential does not authorize publishing to "${subject}" (the instance rail for ${iId}). The instance may be perfectly healthy; ${BROKER_REFUSAL_CAUSE}`), "probe");
  let sub: Subscription | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const verdict = new Promise<EpInstanceLiveness>((resolve) => {
      timer = setTimeout(() => resolve("unknown"), deadlineMs);
      // A PROBE MUST NEVER BE THE REASON A PROCESS IS STILL RUNNING. Against a LIVE instance no
      // answer ever comes back — the request is a cast and §13.5 forbids the responder replying to
      // one — so this timer runs its full budget on every healthy instance, every time. Wired into
      // `cotal ps` that was measured at 4.0 extra seconds AFTER the last row was printed (12.8s
      // with the probe against 8.8s without it, on a healthy two-manager mesh): the gather had long
      // since finished, and the only verdict that changes anything is `gone`, which a caller who
      // has already gathered can no longer use. Unref makes the timer stop holding the loop open
      // WITHOUT changing the probe: it still settles `unknown` at the budget for anyone still
      // waiting on it, because the connection this needs is itself an open handle, and a caller
      // still using that connection is therefore still running.
      timer.unref?.();
      sub = nc.subscribe(noRespReplyTo, {
        callback: (err, msg) => { resolve(err === null && isNoRespondersMsg(msg) ? "gone" : "unknown"); },
      });
      nc.publish(subject, new TextEncoder().encode(JSON.stringify(env)), { reply: noRespReplyTo });
    });
    // The refusal settles the probe INSTEAD of the budget: raced here, it rejects the await as the
    // thrown `permission-denied` before the deadline can resolve `unknown`. When the 503 or the
    // budget settles first, the finally below releases the watch and a refusal never observed by
    // anyone is never raised.
    return await Promise.race([verdict, denialWatch.denied]);
  } finally {
    sub?.unsubscribe();
    if (timer !== undefined) clearTimeout(timer);
    denialWatch.release();
  }
}

/** Race a caller-supplied read against a bounded budget so a never-settling hook cannot exceed the
 *  operation deadline (SPEC 13.5: deadline mandatory). Clears its timer on either outcome. */
export async function raceBounded<T>(read: () => Promise<T> | T, ms: number, what: string, details?: EpErrorDetail[]): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      (async () => read())(),
      new Promise<never>((_, reject) => { t = setTimeout(() => reject(new EpEnvelopeError("deadline-exceeded", `${what} did not settle within the ${ms}ms budget (SPEC 13.5)`, details)), ms); }),
    ]);
  } finally { if (t !== undefined) clearTimeout(t); }
}

/** The {@link EP_UNANSWERED} detail for `op`: set ONLY where this module observed that nothing
 *  answered (the broker's no-responders control frame, or the reply deadline elapsing). */
const unansweredDetail = (op: EpVerbOp): EpUnansweredDetail => ({ kind: EP_UNANSWERED, endpoint: op.endpoint, command: op.command, rail: epPlaneTokens(op.caller).join(".") });
/** The {@link EP_REGISTRY_READ_FAILED} detail for `op`: set where the scatter's OWN registry read
 *  (freeze or reconcile) failed, so the failure is never read as the responders' silence. */
export const registryReadDetail = (op: EpVerbOp): EpRegistryReadFailedDetail => ({ kind: EP_REGISTRY_READ_FAILED, endpoint: op.endpoint, command: op.command });

/** The caller's per-request reply subscription: its own rail narrowed to exactly this request's
 *  nonce (contained in the §13.9 reply-read grant), so concurrent calls never see each other. */
export function replySubjectFor(space: string, caller: EpCaller, n: string): string {
  return `${spacePrefix(space)}.${epPlaneTokens(caller).join(".")}.reply.*.*.*.${callerRailTokens(caller).join(".")}.${n}`;
}

/** The reserved no-responders sentinel on the caller's OWN rail (SPEC 13.5/13.9): no responder
 *  holds a publish grant for `_nr._nr._nr`, so only the broker's control frame reaches it. On the
 *  versioned rail the sentinel carries the generation too, inside the caller's read filter. */
export function noRespondersReplyTo(space: string, caller: EpCaller, n: string): string {
  return `${spacePrefix(space)}.${epPlaneTokens(caller).join(".")}.reply._nr._nr._nr.${callerRailTokens(caller).join(".")}.${n}`;
}

/** One attributed reply: the structural attribution comes from the reply SUBJECT (§13.2), never
 *  from the body. */
export interface EpAttributedReply {
  reply: EndpointReply;
  responder: { endpoint: string; instanceId: string; epoch: number };
}

/** The stale-epoch refusal, worded by DIRECTION and by what the caller's reference epoch IS, and
 *  carrying the {@link EP_UNBOUND_RESPONDER} marker. Both rails reach it after an ATTRIBUTED reply:
 *  the responder received the request and answered it, at an epoch other than the caller's reference.
 *  The reference has two meanings, and the message must not lend one caller's meaning to the other:
 *  - `bind`: the epoch this caller's own resolve bound (the `inst` rail's pinned epoch, or the
 *    describe-bound default on `one`). `answered > held` means a SUCCESSOR of the bound incarnation
 *    answered (a same-root restart, or a supersession): the caller's handle is the stale side, and
 *    re-resolving adopts the successor. `answered < held` means a superseded incarnation still
 *    connected answered, and its reply is what is rejected.
 *  - `registry`: a currency read of the responder's CURRENT registered epoch (epCall's documented
 *    `currentEpoch` contract, {@link serviceEpochReader}). Nothing of the caller's is stale here:
 *    `answered > current` means the read lags a restart, `answered < current` a superseded
 *    incarnation still answering.
 *  Either way the marker says what the code alone cannot: a retry is a second attempt. The kind is
 *  explicit rather than inferred because a single wording names the wrong stale side on one of the
 *  two paths, whichever meaning it picks. */
function staleEpochRefusal(
  op: EpVerbOp,
  responder: { instanceId: string; epoch: number },
  held: number,
  reference: "bind" | "registry",
  rail: "one" | "inst",
): EpEnvelopeError {
  const who = `the ${op.endpoint} instance ${responder.instanceId}`;
  const ahead = responder.epoch > held;
  const situation = reference === "bind"
    ? (ahead
      ? `${who} answered at epoch ${responder.epoch}, but this handle resolved against it at epoch ${held}: a SUCCESSOR of the bound incarnation answered (a restart or supersession), so the handle is the stale side; re-resolve to adopt it`
      : `${who} answered at epoch ${responder.epoch}, but this handle resolved against it at epoch ${held}: a SUPERSEDED incarnation still connected answered, and its reply is rejected`)
    : (ahead
      ? `${who} answered at epoch ${responder.epoch}, but a currency read of its registered epoch returned ${held}: the responder is ahead of the registry read (the read lags a restart), so its reply is rejected until the read catches up; nothing of this caller's is stale`
      : `${who} answered at epoch ${responder.epoch}, but a currency read of its registered epoch returned ${held}: a SUPERSEDED incarnation still connected answered, and its reply is rejected`);
  const detail: EpUnboundResponderDetail = {
    kind: EP_UNBOUND_RESPONDER, endpoint: op.endpoint, command: op.command, answeredBy: responder.instanceId,
    ...(reference === "bind" ? { boundTo: responder.instanceId } : {}),
    answeredEpoch: responder.epoch, heldEpoch: held, reference, pinned: rail === "inst",
  };
  return new EpEnvelopeError("expired",
    `${situation}. THIS SAYS NOTHING ABOUT WHETHER THE COMMAND RAN: ${responder.instanceId} received the request and answered it, so if "${op.command}" mutates, that effect may already have landed; check whether the requested change took effect before re-issuing (SPEC 13.2, the stale-reply rejection rule)`,
    [detail]);
}

export function parseAttributedReply(space: string, subject: string, data: Uint8Array, requestId: string, op: EpVerbOp, expect?: { instanceId?: string; epoch?: number },
  acceptEpochBindRefusal = false): EpAttributedReply {
  const parsed = parseEpSubject(subject);
  if (!parsed || parsed.plane !== "reply")
    throw new EpEnvelopeError("internal", `a message on the caller's reply rail does not parse as a reply subject: ${subject}`);
  // SPEC §13.2: ACCEPTANCE binds the subject-borne attribution to the INVOKED identity.
  // Reading the endpoint/instance/epoch off the subject is not the same as checking them against the
  // invocation: a truthfully-attributed reply from a DIFFERENT endpoint (or a stale/other instance)
  // is not the requested responder, and nonce possession is addressing, not authorization. A stale
  // process "publishes attributably stale replies that callers reject" — so the caller rejects here.
  if (parsed.endpoint !== op.endpoint)
    throw new EpEnvelopeError("internal", `reply endpoint "${parsed.endpoint}" is not the invoked endpoint "${op.endpoint}" (SPEC 13.2: the caller binds a reply to the requested identity, never trusts the subject alone)`);
  if (expect?.instanceId !== undefined && parsed.instanceId !== expect.instanceId)
    throw new EpEnvelopeError("internal", `reply instance "${parsed.instanceId}" is not the addressed instance "${expect.instanceId}" (SPEC 13.2)`);
  const expectedEpoch = expect?.epoch;
  if (expectedEpoch !== undefined && parsed.epoch !== expectedEpoch && !acceptEpochBindRefusal)
    throw staleEpochRefusal(op, { instanceId: parsed.instanceId, epoch: parsed.epoch }, expectedEpoch, "bind", "inst");
  // §13.3: an unparseable body is THIS boundary's own structured refusal — the documented catalog
  // (`internal`) holds; a raw SyntaxError must never escape the verb (the watch path already wraps
  // its decode the same way).
  let rawBody: unknown;
  try { rawBody = JSON.parse(new TextDecoder().decode(data)); }
  catch (e) { throw new EpEnvelopeError("internal", `the reply body on the caller's rail is not JSON (${e instanceof Error ? e.message : String(e)}); an unparseable reply is a responder bug surfaced as the caller boundary's structured refusal (SPEC 13.3)`); }
  const reply = parseEndpointReply(rawBody);
  if (reply.id !== requestId)
    throw new EpEnvelopeError("internal", `reply id "${reply.id}" does not echo the request id "${requestId}" on its nonce-scoped rail (SPEC 13.3)`);
  if (expectedEpoch !== undefined && parsed.epoch !== expectedEpoch
    && (reply.ok || reply.error.code !== "expired" || !replyRefusedBeforeEffect(reply.error)))
    throw staleEpochRefusal(op, { instanceId: parsed.instanceId, epoch: parsed.epoch }, expectedEpoch, "bind", "inst");
  // §13.3: a success payload validates against the pinned output contract at ITS consuming
  // boundary, under the same fixed budget; the responder's bug never parses as caller success.
  if (reply.ok) assertOutputValid(op.contract.output.validate, reply.data);
  return { reply, responder: { endpoint: parsed.endpoint, instanceId: parsed.instanceId, epoch: parsed.epoch } };
}

// ---- call (§13.5: request/reply, deadline-bounded) ----------------------------------------------

/**
 * Call one command and await its reply within `deadlineMs`: on the `one` (queue-group anycast) or
 * `inst` (stable incarnation) rail with `replyExpected: true`, subscribe the caller's own
 * nonce-scoped reply subject BEFORE publishing, and resolve the first attributed reply — BOUND to
 * the invoked identity (§13.2, the stale-reply rejection rule: "callers reject" stale-process replies), on BOTH rails:
 *  - `inst` pins the addressed `(instanceId, epoch)` incarnation up front; a stale-epoch reply is
 *    `expired` and a wrong-instance reply `internal`.
 *  - `one` cannot pin an instance up front (the queue picks the responder), so the caller MUST supply
 *    `currentEpoch(instanceId)`: after the reply lands, the answering incarnation's epoch is checked
 *    against its current registry epoch, and a superseded-but-still-connected queue member's reply is
 *    `expired`. The queue winner is NOT implicitly current — that is a check, not an assumption.
 *    `currencyReference` says what that hook returns, for the refusal's wording and marker: the
 *    documented `registry` read (default), or `bind` when a caller supplies its own resolve's epoch
 *    instead (the describe-bound default in {@link invokeCommand}), where a responder ahead of it is
 *    a successor and the caller's handle is the stale side.
 *
 * Application-level failure is NOT a throw: the resolved `reply` carries `ok: false` with the
 * responder's structured error (§13.3). This boundary throws only for its own refusals: invalid args
 * `bad-request`; an unparseable/mis-echoed/mis-attributed reply `internal` (a raw decode error never
 * escapes); a throwing `currentEpoch` hook `internal` and a garbled (non-integer/negative) currency
 * value `failed-precondition` (the read's own failure, never mislabeled staleness); a stale reply `expired`;
 * NO responder `unavailable` (SPEC 13.5, the broker no-responders answer — the broker's no-responders 503 lands on a reply-to that
 * sits on THIS caller's own rail, so a manual, fully-disposed probe distinguishes it from a slow
 * responder without leaving a lingering request); a failed reply subscription `unavailable`; a
 * broker publish violation `permission-denied` naming the refused subject (the connection-status
 * watch that keeps a missing GRANT from reading as an unanswered deadline); the elapsed budget
 * `deadline-exceeded`. Every subscription, timer, and status watch is released in the `finally`.
 */
export async function epCall(
  nc: NatsConnection,
  space: string,
  route: { mode: "one" } | { mode: "inst"; instanceId: string; epoch: number },
  op: EpVerbOp,
  opts: { deadlineMs: number; currentEpoch?: (instanceId: string) => Promise<number> | number; currencyReference?: "bind" | "registry"; minEpoch?: number; signal?: AbortSignal; fitArgs?: EpArgsFit; projectedForms?: readonly RegistryForm[]; acceptEpochBindRefusal?: boolean },
): Promise<EpAttributedReply> {
  opts.signal?.throwIfAborted();
  const deadlineMs = assertDeadline(opts.deadlineMs);
  if (route.mode === "one" && opts.currentEpoch === undefined)
    throw new EpEnvelopeError("bad-request", "epCall on the `one` rail requires opts.currentEpoch: the queue winner is not implicitly current, and a superseded-but-connected member's reply must be rejected (SPEC 13.2, the stale-reply rejection rule)");
  if (opts.fitArgs) {
    const max = nc.info?.max_payload;
    if (typeof max !== "number" || !Number.isSafeInteger(max) || max <= 0)
      throw new EpEnvelopeError("unavailable", `${op.endpoint}.${op.command}: the connection reports no payload limit, so the request cannot be sized; nothing was sent`, undefined, "not-executed");
    op = { ...op, args: opts.fitArgs((args) => requestFrameBytes(space, route, { ...op, args }, deadlineMs), max - EP_REQUEST_HEADER_ALLOWANCE) };
  }
  const args = validatedArgs(op);
  const req = buildValidatedRequest(space, route, op, { replyExpected: true, deadlineMs }, args);
  if (opts.projectedForms !== undefined) {
    const target = op.target && subjectTarget(op.target);
    const rail = isIssuedCaller(op.caller) ? "ep.v1" : "ep";
    if (route.mode !== "inst" || !opts.projectedForms.some(form => form.rail === rail && form.route === route.mode
      && form.mode === target?.mode && coversProjectedCall(form, { ...projectedCallValues(route.instanceId, target), nonce: req.n })))
      throw new ProjectedCallRefusal();
  }
  const expect = route.mode === "inst" ? { instanceId: route.instanceId, epoch: route.epoch } : undefined;
  // Timed on the clock the exchange's own deadline timer runs on, so the time left below agrees with
  // that timer: a reply the timer let through was answered within the budget. The wall clock does not
  // agree after the computer slept, jumping by the whole sleep while the timer did not fire.
  const started = performance.now();
  // A no-responders reply-to that lands on THIS caller's OWN rail (within its §13.9 read grant, no
  // inbox prefix needed): responders answer on the DERIVED rail, so this sentinel only ever carries
  // the broker's no-responders 503, which our rail subscription observes and disposes with everything
  // else — no ghost request/subscription/timer survives a successful call.
  const msg = await exchange(nc, {
    subject: req.subject, body: req.body, requestId: req.requestId, deadlineMs, signal: opts.signal,
    replyFilter: replySubjectFor(space, op.caller, req.n),
    sentinel: noRespondersReplyTo(space, op.caller, req.n),
    what: `${op.endpoint}.${op.command}`,
    unanswered: unansweredDetail(op),
    ...(opts.minEpoch !== undefined ? { accepts: (subject: string) => { const p = parseEpSubject(subject); return p !== null && p.plane === "reply" && p.epoch >= opts.minEpoch!; } } : {}),
    // The broker dropped the publish, so no responder received the command: `not-executed` (§13.3).
    refusal: () => new EpEnvelopeError("permission-denied",
      `the call for ${op.endpoint}.${op.command} was REFUSED BY THE BROKER, not unanswered: this caller's credential does not authorize publishing to "${req.subject}"${route.mode === "inst" ? ` (the instance rail for ${route.instanceId})` : ""}. The responder may be perfectly healthy. The current credential did not authorize this route, command or target, and the broker does not say which; ${BROKER_REFUSAL_CAUSE}`, undefined, "not-executed"),
  });
  const attributed = parseAttributedReply(space, msg.subject, msg.data, req.requestId, op, expect, opts.acceptEpochBindRefusal);
  // Taken BEFORE the currency check below, because a responder that fenced on the bind settled
  // the same question better: it knows it did not run the command, where the check can only
  // observe that the answer came from elsewhere. Returning the refusal keeps it an ordinary
  // application-level failure (§13.5) that tells the caller a retry is safe, instead of a throw
  // that says nothing about whether the command ran. Cross-checked against the SUBJECT first: a
  // reply attributed to the very incarnation the caller bound cannot coherently claim it is not
  // that incarnation (§13.3).
  // Gated on the marker's PRESENCE, not on the outcome. Whether the caller may act on this
  // refusal is a separate question, settled downstream by `replyRefusedBeforeEffect`; whether the
  // reply is coherent is settled here, and a reply that omits the outcome is no less obliged to
  // agree with its own attribution. Gating both on the same predicate let a refusal buy its way
  // out of the checks by leaving a field off.
  if (attributed.reply.ok === false && bindRefusalMarked(attributed.reply.error)) {
    if (op.bind === undefined)
      throw new EpEnvelopeError("internal", `${op.endpoint}.${op.command} replied with a bind refusal to a request that carried no bind`);
    const r = attributed.responder;
    if (r.instanceId === op.bind.instanceId && r.epoch === op.bind.epoch)
      throw new EpEnvelopeError("internal", `${op.endpoint} instance ${r.instanceId} refused ${op.command} as the wrong incarnation, but the reply subject attributes it to exactly the bound one (${op.bind.instanceId} epoch ${op.bind.epoch}); the body does not get to contradict its own attribution (SPEC 13.3)`);
    // AND THE REFUSAL MUST BE AN ANSWER TO *THIS* REQUEST, FROM *THIS* RESPONDER. THREE CHECKS ARE
    // JOINTLY REQUIRED here — the subject check above, plus `boundTo` and `servedBy` below — and
    // removing any one of them accepts a "did not run" the caller cannot derive. A caller acts on
    // this marker by re-issuing a command it would otherwise never repeat, so it is checked rather
    // than believed: a fence computes it from the request's own bind against its own identity, so
    // both halves are DERIVABLE. A `boundTo` that is not the block this request carried was not
    // computed from this request; a `servedBy` disagreeing with the reply subject is a body
    // contradicting its own attribution. Both are `internal`, not a retry.
    const refusal = (attributed.reply.error?.details ?? []).find((d) => d.kind === EP_BIND_REFUSED) as EpBindRefusedDetail | undefined;
    if (refusal === undefined)
      throw new EpEnvelopeError("internal", `${op.endpoint}.${op.command} came back marked ${EP_BIND_REFUSED} with no such detail to derive it from (SPEC 13.3)`);
    if (refusal.boundTo.instanceId !== op.bind.instanceId || refusal.boundTo.epoch !== op.bind.epoch)
      throw new EpEnvelopeError("internal", `${op.endpoint} refused ${op.command} against bind ${refusal.boundTo.instanceId} epoch ${refusal.boundTo.epoch}, but this request carried ${op.bind.instanceId} epoch ${op.bind.epoch}; a refusal computed from another request proves nothing about this one (SPEC 13.3)`);
    if (refusal.servedBy.instanceId !== r.instanceId || refusal.servedBy.epoch !== r.epoch)
      throw new EpEnvelopeError("internal", `${op.endpoint} refused ${op.command} claiming to be served by ${refusal.servedBy.instanceId} epoch ${refusal.servedBy.epoch}, but the reply subject attributes it to ${r.instanceId} epoch ${r.epoch}; the body does not get to contradict its own attribution (SPEC 13.3)`);
    return attributed;
  }
  if (route.mode === "one") {
    // §13.2, the stale-reply rejection rule currency for the queue winner, bounded by the REMAINING budget so the whole
    // call stays within ONE `deadlineMs` (deliberately NOT a second dedicated budget like scatter's
    // `reconcileDeadlineMs`: a call's reply usually arrives well before T, leaving room to verify,
    // whereas scatter's gather deterministically eats its whole deadline). The consequence is a
    // deliberate disposition: a VALID reply that lands with no budget left to verify currency is
    // `deadline-exceeded`, not the reply — the operation could not complete-and-verify within its
    // budget. Recorded for the panel's §13.5 reconciliation (dedicated one-rail currency budget?).
    const remaining = deadlineMs - (performance.now() - started);
    if (remaining <= 0) throw new EpEnvelopeError("deadline-exceeded", `no budget left to verify the \`one\` responder's currency within ${deadlineMs}ms (SPEC 13.5)`);
    // The hook is an untrusted caller-supplied boundary (same class as scatter's reconcile): its
    // own throw is normalized into the documented catalog, and its VALUE is runtime-fenced — a
    // NaN/garbled epoch compares unequal to any real epoch and would masquerade as staleness
    // (`expired`), mislabeling a valid reply; fail loud as the read's own failure instead.
    let cur: number;
    try {
      cur = await raceBounded(() => opts.currentEpoch!(attributed.responder.instanceId), remaining, `the \`one\` currency read for ${op.endpoint}.${op.command}`);
    } catch (e) {
      if (e instanceof EpEnvelopeError) throw e; // the bound's deadline-exceeded, or the hook's own structured refusal
      throw new EpEnvelopeError("internal", `the \`one\` currency read threw (${e instanceof Error ? e.message : String(e)}); the documented error catalog holds at this boundary (SPEC 13.3)`);
    }
    if (!Number.isSafeInteger(cur) || cur < 0)
      throw new EpEnvelopeError("failed-precondition", `the \`one\` currency read returned a non-integer/negative epoch ${String(cur)}; a garbled currency read is refused as the read's own failure, never reported as responder staleness (SPEC 13.2)`);
    if (attributed.responder.epoch !== cur)
      throw staleEpochRefusal(op, attributed.responder, cur, opts.currencyReference ?? "registry", "one");
  }
  if (attributed.reply.ok) assertDisplayLabelReply(op.endpoint, op.command, args, attributed.reply.data);
  return attributed;
}

/** The exchange every call shares (SPEC 13.5): subscribe the reply filter BEFORE publishing,
 *  publish with the no-responders sentinel as the transport reply, and settle on the first message
 *  that counts. A stored message never counts (see {@link carriesStoredReplyProvenance}): a
 *  JetStream read, such as a Direct Get, delivers one on any subject its requester names.
 *  With `accepts`, a message on a reply subject it refuses does not count either, and the wait goes
 *  on. The broker's no-responders status counts only on the sentinel, which no responder holds a
 *  publish grant for: there it is `unavailable`, `not-executed`, and any other message there is
 *  dropped; a 503 on any other subject is a responder frame and takes the ordinary reply path. A refused publish is `permission-denied`
 *  (the watch is registered before the publish it watches), the deadline is `deadline-exceeded`,
 *  `unknown`, and an abort is `unavailable`, `unknown`. Subscription and publication share one
 *  promise executor, so a closed or draining connection cannot strand a rejected reply wait.
 *  Every subscription, timer, permission watch and abort listener is released before it returns. */
async function exchange(
  nc: NatsConnection,
  x: {
    subject: string; body: Uint8Array; requestId: string; deadlineMs: number; signal?: AbortSignal;
    replyFilter: string; sentinel: string; what: string; unanswered: EpUnansweredDetail;
    refusal: () => EpEnvelopeError;
    /** The reply subjects that count. A message on the reply filter whose subject this refuses is
     *  not this call's reply, and the wait goes on. By default every subject counts. */
    accepts?: (subject: string) => boolean;
    /** How a broker refusal of the reply subscription reads. By default it is `unavailable`. With
     *  `permission` it is a permission refusal, and it waits one flush first: the request went out
     *  in the same tick and the broker answers in order, so a refusal of the publish too, which says
     *  nothing ran, settles the call before it. The deadline bounds that wait, and a read refusal
     *  still waiting at the deadline is what the call throws. */
    readRefused?: "permission";
  },
): Promise<{ subject: string; data: Uint8Array }> {
  let sub: Subscription | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let denialWatch: { denied: Promise<never>; release(): void } | undefined;
  let onAbort: (() => void) | undefined;
  let published = false;
  let settleReply: (() => void) | undefined;
  /** A refused reply read, waiting for its flush. */
  let readRefusal: EpEnvelopeError | undefined;
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(new EpEnvelopeError("unavailable", `${x.what} observation cancelled; the request may have executed`, published ? [{ ...x.unanswered, requestId: x.requestId }] : undefined, "unknown"));
    x.signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    denialWatch = openPublishDenialWatch(nc, x.subject, x.refusal, "call");
    const outcome = new Promise<{ subject: string; data: Uint8Array }>((resolve, reject) => {
      sub = nc.subscribe(x.replyFilter, {
        callback: (err, msg) => {
          if (err) {
            if (x.readRefused === "permission" && isPermissionViolation(err)) {
              const refusal = readRefusal = new EpEnvelopeError("permission-denied", `the broker refused this caller's reply read "${x.replyFilter}" for ${x.what}: the request was published and may have run, and its reply cannot be read here; ${BROKER_REFUSAL_CAUSE}`, [{ ...x.unanswered, requestId: x.requestId }], "unknown");
              void nc.flush().catch(() => undefined).then(() => new Promise<void>((resolve) => setImmediate(resolve))).then(() => reject(refusal));
              return;
            }
            reject(new EpEnvelopeError("unavailable", `the caller's reply subscription failed: ${err.message}`)); return;
          }
          if (carriesStoredReplyProvenance(msg)) return;
          // Broker no-responders is authoritative ONLY on the reserved sentinel reply-to: no responder
          // holds a publish grant for it (§13.9), so only the broker's control frame reaches it. A 503
          // status header on a NORMAL responder subject is just a responder frame carrying a status
          // line — a recipient knows the nonce and could forge one to impersonate transport absence —
          // so it takes the ordinary reply path, never the broker-control path.
          if (msg.subject === x.sentinel) {
            // On that sentinel the answer is the broker's attestation that no subscriber received the
            // request, so nothing ran: `not-executed`, never `unknown` (§13.3).
            if (isNoRespondersMsg(msg)) { reject(new EpEnvelopeError("unavailable", `no responder for ${x.what} (SPEC 13.5)`, [x.unanswered], "not-executed")); return; }
            // Anything else there means nothing: a peer can name the sentinel as the reply subject of
            // a JetStream API request, which the broker answers there. The wait goes on.
            return;
          }
          if (x.accepts && !x.accepts(msg.subject)) return;
          resolve({ subject: msg.subject, data: msg.data });
        },
      });
      x.signal?.throwIfAborted();
      nc.publish(x.subject, x.body, { reply: x.sentinel });
      published = true;
      settleReply = trackServiceReply(nc, sub);
    });
    const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(readRefusal ?? new EpEnvelopeError("deadline-exceeded", `no reply to ${x.what} within the ${x.deadlineMs}ms budget (SPEC 13.5)`, [{ ...x.unanswered, requestId: x.requestId }], "unknown")), x.deadlineMs); });
    return await Promise.race([outcome, timeout, denialWatch.denied, cancelled]);
  } finally {
    sub?.unsubscribe();
    settleReply?.();
    if (timer !== undefined) clearTimeout(timer);
    denialWatch?.release();
    if (onAbort) x.signal?.removeEventListener("abort", onAbort);
  }
}

/** One checked request and one observation, with no retry or direct fallback. */
export async function exchangeCheckedEndpoint(nc: NatsConnection, space: string, caller: IssuedCaller,
  request: CheckedEndpointRequest, signal?: AbortSignal): Promise<EndpointReply> {
  signal?.throwIfAborted();
  const now = Date.now();
  assertCheckedEndpointTime(request, now);
  const n = nonce(), body = new TextEncoder().encode(JSON.stringify(request));
  const subject = epRequestSubject(space, { ...CHECKED_ENDPOINT_INGRESS, caller, nonce: n, route: { mode: "one" } });
  if (body.byteLength + EP_REQUEST_HEADER_ALLOWANCE > (nc.info?.max_payload ?? 0))
    throw new EpEnvelopeError("bad-request", "The checked request does not fit the broker payload.", undefined, "not-executed");
  try {
    const msg = await exchange(nc, { subject, body, requestId: request.id, deadlineMs: request.deadline - now, signal,
      replyFilter: replySubjectFor(space, caller, n), sentinel: noRespondersReplyTo(space, caller, n), what: "checked endpoint request",
      unanswered: { kind: EP_UNANSWERED, endpoint: request.target.endpoint, command: request.op === "invoke" ? request.target.command : "describe" },
      accepts: reply => { const at = parseEpSubject(reply); return at?.plane === "reply" && at.endpoint === CHECKED_ENDPOINT_INGRESS.endpoint; },
      refusal: () => new EpEnvelopeError("permission-denied", "The connection was not admitted to checked endpoint ingress.", undefined, "not-executed"),
    });
    const reply = parseEndpointReply(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(msg.data)));
    if (reply.id !== request.id) throw checkedOutcomeUnknown(request.id);
    return reply;
  } catch (error) {
    if (error instanceof EpEnvelopeError && error.outcome === "not-executed") {
      if (error.code === "unavailable") throw new EpEnvelopeError("unavailable", "Checked endpoint ingress is unavailable. Try again later.", undefined, "not-executed");
      throw error;
    }
    if (request.op === "describe") throw new EpEnvelopeError("unavailable", "Checked endpoint discovery is unavailable. Try again later.", undefined, "not-executed");
    throw checkedOutcomeUnknown(request.id);
  }
}

// ---- the principal route (SPEC 13.21) -----------------------------------------------------------

/** The rail an unanswered principal-route call is reported on. */
const PRINCIPAL_RAIL = "ep.prin";

/** Build a principal-route request: the head names the addressed process, the authority word the
 *  caller's row, and the envelope carries no target and no bind (SPEC 13.21). */
export function buildPrincipalRequest(
  space: string,
  to: { principal: EpPrincipal; authority: PrincipalAuthority },
  op: EpVerbOp,
  verb: { deadlineMs: number },
): { subject: string; requestId: string; n: string; body: Uint8Array } {
  if (op.target !== undefined) throw new EpEnvelopeError("bad-request", "a principal-route request carries no target: the subject head is the target (SPEC 13.21)", undefined, "not-executed");
  if (op.bind !== undefined) throw new EpEnvelopeError("bad-request", "a principal-route request carries no bind: the runtime id in the subject pins the process (SPEC 13.21)", undefined, "not-executed");
  if (isIssuedCaller(op.caller)) throw new EpEnvelopeError("bad-request", "the principal route has no versioned form; it carries the caller triple only (SPEC 13.21)", undefined, "not-executed");
  if (verb.deadlineMs > EP_PRINCIPAL_MAX_DEADLINE_MS) throw new EpEnvelopeError("bad-request", `deadlineMs ${verb.deadlineMs} exceeds the principal route's ${EP_PRINCIPAL_MAX_DEADLINE_MS}ms maximum (SPEC 13.21)`, undefined, "not-executed");
  const args = validatedArgs(op);
  const n = nonce();
  const subject = epPrincipalRequestSubject(space, {
    endpoint: op.endpoint, principal: to.principal, command: op.command, authority: to.authority, caller: op.caller, nonce: n,
  });
  return { subject, n, ...requestEnvelope(op, { replyExpected: true, deadlineMs: verb.deadlineMs }, args, op.command !== "describe") };
}

/** Refuse a request body larger than this connection's `max_payload` before anything is published or
 *  subscribed (SPEC 13.21): `resource-exhausted`, `not-executed`, with the bytes and the limit in an
 *  {@link EP_REQUEST_SIZE} detail. The limit is read from the connection that sends the call, because
 *  connections to different servers can carry different limits. The publish carries no headers, so
 *  the body is everything the broker counts. */
function assertPrincipalRequestFits(nc: NatsConnection, op: EpVerbOp, body: Uint8Array): void {
  const limit = nc.info?.max_payload;
  if (typeof limit !== "number" || body.byteLength <= limit) return;
  const detail: EpRequestSizeDetail = { kind: EP_REQUEST_SIZE, endpoint: op.endpoint, command: op.command, bytes: body.byteLength, limit };
  throw new EpEnvelopeError("resource-exhausted",
    `the ${op.endpoint}.${op.command} request is ${body.byteLength} bytes, over this connection's max_payload of ${limit} bytes; nothing was sent (SPEC 13.21)`,
    [detail], "not-executed");
}

/**
 * Call one command of a principal's own endpoint on the principal route (SPEC 13.21) and await its
 * reply within `deadlineMs`. The caller subscribes its reply read for this nonce with the head
 * wildcarded, so the one subscription receives the reply and the sentinel, then publishes with the
 * sentinel as the transport reply. A message on any other head is not this reply, and the wait goes
 * on; a frame with stored-message provenance is dropped. A reply counts only when its subject is the
 * one the addressed process derives, its id echoes the request and its output validates against the
 * pinned contract.
 *
 * Application-level failure is the returned reply's `ok: false`. This boundary throws only for its
 * own refusals: invalid args or a `deadlineMs` over {@link EP_PRINCIPAL_MAX_DEADLINE_MS}
 * `bad-request`, `not-executed`, before anything is published; a request body over the connection's
 * `max_payload` `resource-exhausted`, `not-executed`, with an {@link EP_REQUEST_SIZE} detail, before
 * anything is published or subscribed; no responder on the sentinel `unavailable`,
 * `not-executed`; a refused publish `permission-denied`, `not-executed` (the caller holds no row);
 * the deadline `deadline-exceeded`, `unknown`; and a reply that does not parse, echo or validate
 * `internal`.
 */
export async function epPrincipalCall(
  nc: NatsConnection,
  space: string,
  to: { principal: EpPrincipal; authority: PrincipalAuthority },
  op: EpVerbOp,
  opts: { deadlineMs: number; signal?: AbortSignal },
): Promise<EndpointReply> {
  opts.signal?.throwIfAborted();
  const deadlineMs = assertDeadline(opts.deadlineMs);
  const seal = sealedCommand(op.endpoint, op.command);
  // A sealed body moves only over a live connection that is protected now, checked here because every
  // caller passes through this function.
  if (seal && !protectedConnection(nc)) throw sealedFailure(seal, "failed-precondition", "transport");
  let req: ReturnType<typeof buildPrincipalRequest>;
  try {
    req = buildPrincipalRequest(space, to, op, { deadlineMs });
  } catch (e) {
    if (seal) throw sealedFailure(seal, e instanceof EpEnvelopeError ? e.code : "bad-request", "schema");
    throw e;
  }
  if (seal && req.body.byteLength > seal.maxBytes) throw sealedFailure(seal, "resource-exhausted", "envelope");
  if (seal) {
    try {
      assertPrincipalRequestFits(nc, op, req.body);
      return await epPrincipalExchange(nc, space, to, op, req, deadlineMs, opts.signal);
    } catch (e) {
      throw e instanceof EpEnvelopeError ? sealedFailure(seal, e.code, "internal", e.outcome) : sealedFailure(seal, "internal", "internal", "unknown");
    }
  }
  assertPrincipalRequestFits(nc, op, req.body);
  return epPrincipalExchange(nc, space, to, op, req, deadlineMs, opts.signal);
}

/** The exchange and reply checks of {@link epPrincipalCall}, after the request is built. */
async function epPrincipalExchange(
  nc: NatsConnection,
  space: string,
  to: { principal: EpPrincipal; authority: PrincipalAuthority },
  op: EpVerbOp,
  req: ReturnType<typeof buildPrincipalRequest>,
  deadlineMs: number,
  signal: AbortSignal | undefined,
): Promise<EndpointReply> {
  const opts = { signal };
  const expected = epPrincipalReplySubject(space, { endpoint: op.endpoint, principal: to.principal, caller: op.caller, nonce: req.n });
  const msg = await exchange(nc, {
    subject: req.subject, body: req.body, requestId: req.requestId, deadlineMs, signal: opts.signal,
    replyFilter: epPrincipalCallerReplyFilter(space, op.caller, req.n),
    sentinel: epPrincipalNoRespondersSubject(space, op.caller, req.n),
    what: `${op.endpoint}.${op.command}`,
    unanswered: { kind: EP_UNANSWERED, endpoint: op.endpoint, command: op.command, rail: PRINCIPAL_RAIL },
    // The head is wildcarded in the subscription, so a message from any other head is not this reply.
    accepts: (subject) => subject === expected,
    // A credential minted before the rows lacks the reply read and the request row both.
    readRefused: "permission",
    refusal: () => new EpEnvelopeError("permission-denied",
      `the call for ${op.endpoint}.${op.command} was REFUSED BY THE BROKER, not unanswered: this caller's credential does not authorize publishing to "${req.subject}", the "${to.authority}" form for ${to.principal.owner}.${to.principal.actor}. The agent may be serving; ${BROKER_REFUSAL_CAUSE}`, undefined, "not-executed"),
  });
  let raw: unknown;
  try { raw = JSON.parse(new TextDecoder().decode(msg.data)); }
  catch (e) { throw new EpEnvelopeError("internal", `the reply body is not JSON (${e instanceof Error ? e.message : String(e)}); an unparseable reply is a responder bug (SPEC 13.3)`); }
  const reply = parseEndpointReply(raw);
  if (reply.id !== req.requestId)
    throw new EpEnvelopeError("internal", `reply id "${reply.id}" does not echo the request id "${req.requestId}" (SPEC 13.3)`);
  if (reply.ok) assertOutputValid(op.contract.output.validate, reply.data);
  return reply;
}

// ---- cast (§13.5: at-most-once, never replied) --------------------------------------------------

/**
 * Cast one command: the same request form with `replyExpected: false` — the responder never
 * replies, even on failure (§13.5 at-most-once), so this resolves once the request is flushed to
 * the broker. `deadlineMs` is optional and advisory for `one`/`inst` (the envelope requires it only
 * for calls and journal submissions, §13.3), but MANDATORY for `all`: §13.2's
 * `checkRequestSubjectAgreement` refuses an all-rail request without a deadline regardless of
 * `replyExpected`, and a cast has no reply on which that refusal could surface — so an all-cast
 * without a deadline would be silently dropped by every responder. Fail loud at the caller instead.
 *
 * A broker publish refusal is NOT a flushed cast: `nc.publish` returns normally on a violation, so
 * the permission watch (see {@link openPublishDenialWatch}, registered before the publish and
 * released in the `finally`) races the flush, and a refused cast settles `permission-denied`
 * naming the refused subject as soon as the connection reports it — never a resolution the caller
 * could read as "it was cast". Nothing is added to the healthy path: a permitted publish is
 * unaffected and the flush round-trip stands as the settling time.
 */
export async function epCast(
  nc: NatsConnection,
  space: string,
  route: EpRoute,
  op: EpVerbOp,
  opts: { deadlineMs?: number } = {},
): Promise<void> {
  if (route.mode === "all" && opts.deadlineMs === undefined)
    throw new EpEnvelopeError("bad-request", "an all-rail cast (scatter) requires deadlineMs (SPEC 13.2: checkRequestSubjectAgreement refuses an all request without a deadline; a cast has no reply to carry that refusal, so it would be silently dropped)");
  const req = buildRequest(space, route, op, {
    replyExpected: false,
    ...(opts.deadlineMs !== undefined ? { deadlineMs: assertDeadline(opts.deadlineMs) } : {}),
  });
  // REGISTER THE PERMISSION WATCH BEFORE THE PUBLISH IT IS WATCHING, and race it against the
  // flush: a refused cast that resolved with the flush would be the exact success masquerade the
  // watch exists to eliminate, and the caller has no reply or deadline of its own to notice
  // otherwise. The refusal is not wall-clock latency: the broker writes the permission ERROR
  // before the PONG that answers the flush, so the violation is already on the connection when
  // the flush resolves — but its dispatch to this race rides a longer microtask chain than the
  // flush's own continuation, and `Promise.race` would hand the flush the win on arrival order
  // alone. Chaining ONE EVENT-LOOP TURN (`setImmediate`, not a timer) after the flush lets that
  // chain complete first: a refused publish rejects deterministically, and a permitted one
  // settles on the next loop turn — the flush round-trip remains the entire cost.
  const denialWatch = openPublishDenialWatch(nc, req.subject, () => new EpEnvelopeError("permission-denied",
    `the cast for ${op.endpoint}.${op.command} was REFUSED BY THE BROKER, not cast: this caller's credential does not authorize publishing to "${req.subject}". The responder may be perfectly healthy; ${BROKER_REFUSAL_CAUSE}`), "cast");
  try {
    nc.publish(req.subject, req.body);
    await Promise.race([
      nc.flush().then(() => new Promise<void>((resolve) => setImmediate(resolve))),
      denialWatch.denied,
    ]);
  } finally {
    denialWatch.release();
  }
}
