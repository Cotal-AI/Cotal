/**
 * The SPEC §13.6 authenticated close, as two registrations of one path.
 *
 * §13.6 requires an authenticated close on the same exchange surface redemption uses, from either
 * session party or the operator, with party membership checked against the row before it changes.
 * {@link closeSession} had no entry point at all; these routes give it one.
 *
 * ONE PARTY, NOT TWO. The spec names both parties, and only the holder is served here. The
 * serving party's route would have to authenticate the serving instance with its own per-session
 * credential on the callout surface, which is a larger design than this change; the spec
 * amendment that records it is held on AGTEC-9327. Until it lands, this file serves a strict
 * subset of what §13.6 describes, and the gap is here rather than hidden in a claim of
 * compliance. The serving manager is not blocked by it: it moves its own rows terminal and
 * revokes its own serving credential through its own ledger.
 *
 * ONE PATH, ONE KIND PER FACE. A single registration cannot refuse the operator kind before
 * reading the body without refusing the holder with it, and a remote holder cannot reach a
 * loopback face at all. So the public face serves `closer.kind: "holder"` and the loopback face
 * serves `closer.kind: "operator"`, and each refuses the other kind with the same fixed refusal
 * the rest of the route answers, before any row is read.
 *
 * THE HOLDER'S IDENTITY IS NEVER IN THE BODY. `/interactive-lifecycle/retire` reads its identity
 * fields from the body, and a close built that way passes the party comparison for any principal
 * the body names: a second human with a session of her own can mint a valid `session-caller`
 * bearer, learn the first holder's coordinates, and post a `closer` naming the first holder. So
 * the body's `closer` carries its kind and nothing else, and `id` and `lifecycleUid` come from the
 * validated bearer the way `verifySession` already takes them (`permissions.ts:182-184`).
 */
import { type IncomingMessage, type ServerResponse } from "node:http";
import { EpEnvelopeError } from "@cotal-ai/core";
import { SESSION_CLOSE_REFUSAL, type SessionCloser } from "./session-ledger.js";
import { readJsonBody, REFUSAL_STATUS, refuseCapability, send } from "./service-http.js";
import type { ExchangePolicy } from "./service-exchange-routes.js";
import { validateUserToken } from "./token.js";
import type { HandlerCtx } from "./service.js";

/** The close path, registered on both faces. */
export const SESSION_CLOSE_PATH = "/session/close";

/** The body's only fields. Anything else is an unknown field and is refused. */
const CLOSE_KEYS: ReadonlySet<string> = new Set(["sessionId", "instanceId", "closer"]);
/** `closer`'s only field. `id` and `lifecycleUid` are not accepted from a caller. */
const CLOSER_KEYS: ReadonlySet<string> = new Set(["kind"]);

/** The status the fixed refusal answers with, taken from its envelope code so the two faces and
 *  the ledger cannot drift apart. */
const REFUSAL_HTTP = REFUSAL_STATUS["permission-denied"] ?? 403;

/** Answer {@link SESSION_CLOSE_REFUSAL}. Every unsuccessful close on either face ends here, so a
 *  caller cannot tell an unknown session from one it is no party to from an unreadable row. */
function refuse(res: ServerResponse): void {
  return send(res, REFUSAL_HTTP, { error: SESSION_CLOSE_REFUSAL, code: "permission-denied", outcome: "not-executed" });
}

/** The request guards both faces share, in the order `/interactive-lifecycle/retire` runs them.
 *  Returns the parsed body, or `undefined` when it already answered. */
async function readCloseBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<{ sessionId: string; instanceId: string; kind: string } | undefined> {
  const body = await readJsonBody(req);
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    send(res, 400, { error: "a session close needs { sessionId, instanceId, closer }", outcome: "not-executed" });
    return undefined;
  }
  for (const key of Object.keys(body))
    if (!CLOSE_KEYS.has(key)) {
      send(res, 400, { error: `a session close carries the unknown field "${key}"`, outcome: "not-executed" });
      return undefined;
    }
  const raw = body as { sessionId?: unknown; instanceId?: unknown; closer?: unknown };
  // `instanceId` is REQUIRED: a row's key is instance-scoped, and whoever closes a session read it
  // from a key that already carries the instance. Without it the route would fall back to the bare
  // `session.<sessionId>` key, and a caller could learn which key holds a row by comparing a wrong
  // instanceId against a right one, leaking through the key choice what the fixed refusal hides.
  if (typeof raw.sessionId !== "string" || typeof raw.instanceId !== "string") {
    send(res, 400, { error: "a session close needs string { sessionId, instanceId }", outcome: "not-executed" });
    return undefined;
  }
  if (raw.closer === null || typeof raw.closer !== "object" || Array.isArray(raw.closer)) {
    send(res, 400, { error: "a session close needs an object closer", outcome: "not-executed" });
    return undefined;
  }
  for (const key of Object.keys(raw.closer))
    if (!CLOSER_KEYS.has(key)) {
      // `id` and `lifecycleUid` land here: a body naming the holder is refused as an unknown
      // field, the same way any other unknown field is.
      send(res, 400, { error: `a session close's closer carries the unknown field "${key}"`, outcome: "not-executed" });
      return undefined;
    }
  const kind = (raw.closer as { kind?: unknown }).kind;
  if (typeof kind !== "string") {
    send(res, 400, { error: "a session close's closer needs a string kind", outcome: "not-executed" });
    return undefined;
  }
  return { sessionId: raw.sessionId, instanceId: raw.instanceId, kind };
}

/** Run the close and answer.
 *
 *  The fixed refusal is matched by its exact MESSAGE, not by its code. Every throw of it happens
 *  before the row transition, so answering it as `not-executed` is true. A permission failure
 *  raised later — a broker refusing a write partway through — carries the same code and is not the
 *  same event: its effect is unknown, and folding it into the fixed refusal would report a close
 *  that may have written as one that did nothing. */
async function runClose(res: ServerResponse, ctx: HandlerCtx, args: { sessionId: string; instanceId: string; closer: SessionCloser }): Promise<void> {
  try {
    return send(res, 200, await ctx.closeSession(args));
  } catch (e) {
    if (e instanceof EpEnvelopeError && e.message === SESSION_CLOSE_REFUSAL) return refuse(res);
    if (e instanceof EpEnvelopeError)
      return send(res, REFUSAL_STATUS[e.code] ?? 500, { error: e.message, code: e.code, outcome: e.outcome ?? "unknown" });
    return send(res, 503, { error: e instanceof Error ? e.message : String(e), code: "unavailable", outcome: "unknown" });
  }
}

/**
 * The PUBLIC face's close: the holder kind only.
 *
 * The holder presents the `session-caller` bearer the exchange minted for this session. That view
 * rides a human exchange whose principal comes from the IdP proof, and `idp.ts:361-363` refuses to
 * mint it unless the identity plane decided this principal holds that session, so a different
 * principal presenting the holder's grant cannot mint a holder bearer. The route takes the
 * holder's identity from the validated token and requires the token's own session claim to name
 * the body's coordinates, so a replayed or stolen bearer reaches exactly the one session it was
 * minted for.
 */
export async function handleSessionClose(req: IncomingMessage, res: ServerResponse, ctx: HandlerCtx, policy: ExchangePolicy): Promise<void> {
  if (req.method !== "POST") return send(res, 405, { error: "POST only", outcome: "not-executed" });
  // As the public `/exchange` does: a browser is not a client of this surface, and keeping it off
  // means no CORS story to get wrong on a route that revokes credentials.
  if (req.headers.origin !== undefined) return send(res, 403, { error: "browser-origin requests are not served here", outcome: "not-executed" });
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? ""))
    return send(res, 415, { error: "content-type must be application/json", outcome: "not-executed" });
  // THE SAME REFUSAL BUDGET THE PUBLIC EXCHANGE SPENDS. Every refusal here costs the peer, and a
  // peer that has spent its window is answered before the bearer is verified: without this, an
  // unauthenticated caller could make this face verify a signature per request for as long as it
  // liked, and the budget exists for exactly that.
  const peer = policy.peerKey(req);
  const spend = (): void => policy.recordFailure(ctx, peer);
  if (policy.throttled(ctx, peer)) return send(res, 429, { error: "too many refused requests - wait a minute and retry", outcome: "not-executed" });
  const header = req.headers.authorization;
  const bearer = typeof header === "string" && header.startsWith("Bearer ") ? header.slice("Bearer ".length) : undefined;
  if (bearer === undefined) { spend(); return refuse(res); }
  const parsed = await readCloseBody(req, res);
  if (parsed === undefined) { spend(); return; }
  // The operator kind is not served here, and is refused with NO row read.
  if (parsed.kind !== "holder") { spend(); return refuse(res); }
  let token;
  try {
    token = await validateUserToken(bearer, { issuer: ctx.issuer.issuer, audience: ctx.space, key: ctx.issuer.localKeySet() });
  } catch {
    spend();
    return refuse(res);
  }
  if (token.act.view !== "session-caller") { spend(); return refuse(res); }
  const claim = token.act.session;
  // The bearer's own session claim must name the body's coordinates. The row-holder comparison
  // below would already refuse a second holder's bearer, but requiring the claim makes the close
  // reach exactly the session the presented proof was minted for, so loosening that comparison
  // later cannot open a second session to a stolen bearer.
  if (claim === undefined || claim.sessionId !== parsed.sessionId || claim.instanceId !== parsed.instanceId) { spend(); return refuse(res); }
  if (token.act.lifecycleUid === undefined) { spend(); return refuse(res); }
  return runClose(res, ctx, {
    sessionId: parsed.sessionId,
    instanceId: parsed.instanceId,
    closer: { kind: "holder", id: `${token.owner}.${token.act.actor}`, lifecycleUid: token.act.lifecycleUid },
  });
}

/**
 * The LOOPBACK face's close: the operator kind only.
 *
 * The capability check precedes the body read, as `/interactive-lifecycle/retire` orders it
 * (`service-manager-routes.ts:90-91` before `:92`). It can be ordered that way because this face
 * has one kind of caller. `{ kind: "operator" }` carries no identity, so the loopback capability
 * is the whole authentication. A body naming the holder kind gets the fixed refusal: that face's
 * caller presents no `session-caller` bearer, so no holder identity could be built anyway, and the
 * refusal is written down rather than left to that derivation.
 */
export async function handleOperatorSessionClose(req: IncomingMessage, res: ServerResponse, ctx: HandlerCtx): Promise<void> {
  if (req.method !== "POST") return send(res, 405, { error: "POST only", outcome: "not-executed" });
  if (req.headers.origin !== undefined) return send(res, 403, { error: "browser-origin requests are not served here", outcome: "not-executed" });
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? ""))
    return send(res, 415, { error: "content-type must be application/json", outcome: "not-executed" });
  if (req.headers.authorization !== `Bearer ${ctx.cap}`)
    return refuseCapability(res, ctx, "missing/invalid exchange capability - an operator session close is a loopback action", { outcome: "not-executed" });
  const parsed = await readCloseBody(req, res);
  if (parsed === undefined) return;
  if (parsed.kind !== "operator") return refuse(res);
  return runClose(res, ctx, { sessionId: parsed.sessionId, instanceId: parsed.instanceId, closer: { kind: "operator" } });
}
