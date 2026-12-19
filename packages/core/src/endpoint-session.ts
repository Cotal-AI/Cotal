/**
 * The SESSION (bidirectional stream) composite (SPEC §13.6): D26's cast-ingress + watch-egress
 * composed over dedicated per-session subjects — no new verb, no new transport. The `in`
 * subject is a cast-only rail (caller publishes, serving endpoint subscribes) and `out` is a
 * watch rail (endpoint publishes, caller subscribes); both are epoch-pinned
 * (`eps.<endpoint>.<sessionId>.<epoch>.<in|out>`), CORE-ONLY, never stream-captured.
 *
 * The module owns the transport-thin core:
 *
 *  - the SESSION GRANT: a one-use, holder-bound signed artifact (RFC 8785 + Ed25519 via the
 *    §13.10 anchor registry, role `sessions`) naming a fresh unguessable `sessionId`, BOTH
 *    epoch-pinned rail subjects (carried explicitly AND re-derived at verification — a
 *    substituted subject kills the signature or the derivation check), the holder's
 *    (principal, lifecycleUid, processEpoch) and the serving (instanceId, epoch). Live
 *    authority: an unredeemed grant dies with the caller's restart (§13.1), so redemption
 *    fresh-checks the holder epoch.
 *  - the SESSION LEDGER ROW contract (`session.<sessionId>` in the auth store, §13.12):
 *    `{sessionId, endpoint, serving, holder, both credential ids, per-credential revocation
 *    marks, state, exp}` with the monotonic state grammar
 *    `issuing → active → closed|expired|superseded|retired` (all terminal). The create-CAS of
 *    the `issuing` row IS the one-use redemption; the finalize-CAS `issuing → active`
 *    fresh-checks BOTH process epochs and both lifecycle gates and releases the two
 *    credentials only on success. A credential is authority ONLY once its row is `active`; an
 *    `issuing` row confers nothing (the auth path's connect boundary enforces that; this
 *    module pins the contract and the ordering). A crash mid-issue leaves an `issuing` row the
 *    expiry sweep collects (revoking BOTH ids by name and tombstoning), never a live
 *    half-pair; a redemption racing a close loses its finalize and releases nothing. The
 *    revocation marks make the sweep's retry REAL: a revoke that failed leaves its mark
 *    unset, and every later sweep pass retries exactly the unmarked halves until both confirm.
 *  - the REDEMPTION SEAM ({@link redeemSession}): core owns the ordering, the refusal catalog,
 *    and the AUTHORITY EDGES — the redemption is presented by an AUTHENTICATED presenter that
 *    must equal the grant's holder exactly (a leaked grant alone releases nothing; §13.10
 *    holder-binding is enforced here, not assumed), and the lifecycle fence is the
 *    REVISION-PINNED {@link SessionRedemptionHooks.stagePair} write against both parties'
 *    OBSERVED issuance gates (a moved gate makes the pinned write LOSE; a read is never a
 *    fence, §13.1/§13.9). The trusted auth path (§9/§10, off-broker) wires the real KV
 *    create/finalize CAS, the credential mint, and revocation — the same seam pattern as D4's
 *    issuance gate.
 *  - the RAILS + BOUNDED FLOW WINDOW ({@link openSessionRail}): a tiny framed protocol over
 *    OPAQUE data (`{t:"f",seq,data}`), credit-based sliding window sized by the grant
 *    (`window`, 1..{@link SESSION_WINDOW_MAX}); a sender whose window is full REFUSES with
 *    `resource-exhausted` — in-memory state, NO buffering, never unbounded (§13.6). Credits
 *    (`{t:"credit",ack}`) ride the sender's own ingress rail (both rails exist, so control
 *    needs no extra grant) and are EXEMPT from the window (control, not data). The receiver
 *    acks CONTIGUOUS delivery only, so a dropped frame stalls credits and the sender windows
 *    out loudly: the window doubles as the loss detector; there is no retransmit machinery —
 *    a broken session is closed and re-established (a durable session is a NEW
 *    establishment; the epoch is in the subject, so a restarted instance cannot resume).
 *    Credit-loss recovery is three-legged: PIGGYBACKED absolute acks on reverse data, the
 *    KEEPALIVE re-emit (a quiet peer gets the absolute watermark re-advertised every idle
 *    tick — deliberately including watermarks already advertised, because the receiver cannot
 *    observe whether an emitted credit arrived), and the TIMER-DRIVEN stall watchdog (a full
 *    window with no ack advance breaks the rail with a detectable fault even if the sender
 *    never calls send again).
 *  - CLOSE: the in-band `{t:"close"}` frame is an ADVISORY peer signal, never the revocation
 *    authority (EPS subjects are captured by nothing) — but it DOES tear down the receiving
 *    side's local subscription and timer exactly once (a remote close must never leak local
 *    resources). Authoritative close/expiry live on the trusted auth path: an authenticated
 *    close op (a session party or the operator names the sessionId; party membership is
 *    verified against the ledger row), the auth path's own expiry timer, or either side's
 *    §13.1 barrier — each transitions the row terminal and revokes BOTH credentials, so
 *    neither side can keep a half-closed session alive and a crashed serving endpoint cannot
 *    orphan one (the ledger, not the endpoint, remembers what to revoke).
 */
import { randomBytes } from "node:crypto";
import { EpEnvelopeError } from "./endpoint-envelope.js";
import { canonicalJson } from "./canonical.js";
import { parsePrincipalKey, assertValidOwnerToken } from "./subjects.js";
import {
  epsSubject,
  assertIdToken,
  assertLifecycleToken,
  endpointToken,
} from "./endpoint-subjects.js";
import { credRowKey, epcredRowKey } from "./lifecycle-state.js";
import {
  verifyArtifactSignature,
  resolveAnchorForUse,
  assertAnchorScopeCovers,
  assertArtifactCurrency,
  signArtifact,
  type AnchorResolver,
} from "./endpoint-signing.js";
// The browser-safe rails live in a split module (no node:crypto) for the console bundle; import the
// shared window helpers back, and RE-EXPORT the rails so no consumer's import path changes.
import { assertWindow, SESSION_WINDOW_DEFAULT } from "./endpoint-session-rail.js";
export * from "./endpoint-session-rail.js";

const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
function invalid(what: string): never {
  throw new EpEnvelopeError("contract-invalid", `${what} (SPEC 13.6 session)`);
}

// ---- bounds (fail loud past each; a bound reached is a refusal, never a truncation) ----------

/** Grant validity ceiling — a session grant is LIVE-class authority (§13.6 "expiry per the
 *  handle rules"; it is one-use and epoch-bound on both sides, never sturdy). */
export const SESSION_GRANT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const SESSION_GRANT_MAX_BYTES = 16 * 1024;
/** §13.6 "fresh unguessable sessionId": at least 22 base64url chars (≥128 bits) — enforced on
 *  CALLER-SUPPLIED ids too, so a short guessable id cannot ride in through the mint arg. */
export const SESSION_ID_MIN_CHARS = 22;

/** Mint a fresh unguessable sessionId: 32 CSPRNG bytes, base64url (43 chars, within the
 *  bounded id-token grammar the subject builder pins). */
export function mintSessionId(): string {
  return assertSessionId(randomBytes(32).toString("base64url"));
}

function assertSessionId(v: unknown): string {
  const id = assertIdToken(v as string, "sessionId");
  if (id.length < SESSION_ID_MIN_CHARS)
    invalid(`sessionId is ${id.length} chars, under the ${SESSION_ID_MIN_CHARS}-char unguessability floor`);
  return id;
}

// ---- the session grant artifact --------------------------------------------------------------

/** The §13.6/§13.10 session grant: one-use, holder-bound, epoch-pinned on BOTH sides. */
export interface SessionGrant {
  v: 1;
  sessionId: string;
  space: string;
  endpoint: string;
  /** BOTH rail subjects, explicit in the signed form AND re-derived at verification. */
  subjects: { in: string; out: string };
  /** The redeeming caller: live authority — bound to lifecycle AND current process epoch. */
  holder: { id: string; lifecycleUid: string; processEpoch: number };
  /** The serving instance the session is pinned to; the epoch rides the subjects too. */
  serving: { instanceId: string; epoch: number };
  /** Max in-flight (unacknowledged) data frames per direction. */
  window: number;
  iat: number;
  nbf?: number;
  exp: number;
  /** Freshness/anti-replay token for the establishment exchange (the one-use is the ledger
   *  create-CAS; the nonce only disambiguates re-issued grants for the same pair). */
  nonce: string;
  /** Signing key (anchor registry, role `sessions`). */
  issuer: { keyId: string };
  sig: string;
}

/** Everything {@link mintSessionGrant} needs besides the signing key. */
export interface MintSessionGrantArgs {
  space: string;
  endpoint: string;
  sessionId?: string;
  holder: { id: string; lifecycleUid: string; processEpoch: number };
  serving: { instanceId: string; epoch: number };
  window?: number;
  ttlMs: number;
  issuerKeyId: string;
  now?: number;
}

/** The subject grammar's epoch bound (unsigned safe integer), as a value validator — the
 *  subject builder re-asserts it when the rails are derived. */
function assertEpochInt(v: unknown, what: string): number {
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) invalid(`${what} ${String(v)} is not an unsigned integer epoch`);
  return v;
}

/** `holder.id` is a PRINCIPAL, not a free-form string: the dot-form `<owner>.<actor>`
 *  (user-mode) or a bare static/dev actor token (dot-free) — the same grammar the §13.1
 *  deprovision target pins. A free-form holder would name a party no authority layer can
 *  attribute, so the presenter-equality check downstream would compare garbage to garbage. */
function assertHolderId(id: unknown): string {
  if (typeof id !== "string" || id.length === 0 || id.length > 256) invalid("holder.id is not a bounded principal string");
  if (parsePrincipalKey(id)) return id;
  try {
    return assertValidOwnerToken(id);
  } catch {
    invalid(`holder.id "${id}" is neither a principal dot-form (<owner>.<actor>) nor a bare static actor token`);
  }
}

/** Build + sign a session grant (the serving side's establishment answer). The rail subjects
 *  are DERIVED here — the signature pins them; a verifier re-derives and compares. */
export function mintSessionGrant(
  args: MintSessionGrantArgs,
  keyPair: { sign(input: Uint8Array): Uint8Array },
): SessionGrant {
  const now = args.now ?? Date.now();
  if (!Number.isSafeInteger(now)) invalid("now is not an integer");
  if (!Number.isSafeInteger(args.ttlMs) || args.ttlMs <= 0 || args.ttlMs > SESSION_GRANT_MAX_TTL_MS)
    invalid(`ttlMs ${String(args.ttlMs)} is not in (0, ${SESSION_GRANT_MAX_TTL_MS}]`);
  const sessionId = args.sessionId !== undefined ? assertSessionId(args.sessionId) : mintSessionId();
  const endpoint = endpointToken(args.endpoint);
  const serving = {
    instanceId: assertLifecycleToken(args.serving.instanceId, "serving.instanceId"),
    epoch: assertEpochInt(args.serving.epoch, "serving.epoch"),
  };
  const holder = {
    id: assertHolderId(args.holder.id),
    lifecycleUid: assertLifecycleToken(args.holder.lifecycleUid, "holder.lifecycleUid"),
    processEpoch: assertEpochInt(args.holder.processEpoch, "holder.processEpoch"),
  };
  const unsigned = {
    v: 1 as const,
    sessionId,
    space: args.space,
    endpoint,
    subjects: {
      in: epsSubject(args.space, endpoint, sessionId, serving.epoch, "in"),
      out: epsSubject(args.space, endpoint, sessionId, serving.epoch, "out"),
    },
    holder,
    serving,
    window: assertWindow(args.window ?? SESSION_WINDOW_DEFAULT),
    iat: now,
    exp: now + args.ttlMs,
    nonce: randomBytes(18).toString("base64url"),
    issuer: { keyId: args.issuerKeyId },
  };
  return signArtifact(unsigned, keyPair);
}

/** Parse + verify a presented session grant, D28-exact: the signature verifies over the EXACT
 *  raw artifact (sig absent), the parsed projection is for semantics only; the anchor is
 *  resolved FRESH (role `sessions`, scope ceiling covers the endpoint); the rail subjects are
 *  re-derived and compared; currency is checked at `now`. Fail-closed everywhere; every nested
 *  object is a CLOSED schema. */
export async function verifySessionGrant(
  raw: unknown,
  opts: { space: string; resolveAnchor: AnchorResolver; now?: number },
): Promise<SessionGrant> {
  const now = opts.now ?? Date.now();
  // The clock authority is validated at ENTRY, before any anchor or signature work (the same
  // rule verifyHandleChain pins): every currency rule is a numeric comparison, so a
  // NaN/fractional/negative clock would make them all silently false and a stale or
  // forward-dated grant would VERIFY. The shared helper re-checks as a belt.
  if (!Number.isSafeInteger(now) || now < 0)
    throw new EpEnvelopeError("failed-precondition", `now must be a non-negative safe integer; got ${JSON.stringify(now)} (an invalid clock authority never verifies, SPEC 13.10)`);
  if (!isRec(raw)) invalid("a session grant is not an object");
  // Byte bound BEFORE any structural walk (a canonicalization failure is contract-invalid too:
  // an artifact that cannot canonicalize cannot have been signed). UTF-8 BYTES, not JS chars —
  // a multibyte payload must not slide under the bound on character count.
  let canonical: string;
  try {
    const { sig: _sig, ...rest } = raw as Record<string, unknown>;
    canonical = canonicalJson(rest);
  } catch (e) {
    invalid(`session grant does not canonicalize: ${(e as Error)?.message ?? String(e)}`);
  }
  if (Buffer.byteLength(canonical, "utf8") > SESSION_GRANT_MAX_BYTES) invalid(`session grant exceeds ${SESSION_GRANT_MAX_BYTES} bytes`);

  const o = raw as Record<string, unknown>;
  const allowed = new Set(["v", "sessionId", "space", "endpoint", "subjects", "holder", "serving", "window", "iat", "nbf", "exp", "nonce", "issuer", "sig"]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) invalid(`session grant carries the unknown field "${k}" (closed schema)`);
  if (o.v !== 1) invalid(`unknown session grant version ${String(o.v)}`);
  if (typeof o.space !== "string" || o.space.length === 0) invalid("space is not a string");
  if (o.space !== opts.space) throw new EpEnvelopeError("permission-denied", `session grant is for space "${o.space}", not "${opts.space}" (audience, SPEC 13.6)`);
  const sessionId = assertSessionId(o.sessionId);
  const endpoint = endpointToken(o.endpoint as string);
  if (!isRec(o.serving)) invalid("serving is not an object");
  const sv = o.serving as Record<string, unknown>;
  for (const k of Object.keys(sv)) if (k !== "instanceId" && k !== "epoch") invalid(`serving carries the unknown field "${k}" (closed schema)`);
  const serving = {
    instanceId: assertLifecycleToken(sv.instanceId as string, "serving.instanceId"),
    epoch: assertEpochInt(sv.epoch, "serving.epoch"),
  };
  if (!isRec(o.holder)) invalid("holder is not an object");
  const h = o.holder as Record<string, unknown>;
  for (const k of Object.keys(h)) if (k !== "id" && k !== "lifecycleUid" && k !== "processEpoch") invalid(`holder carries the unknown field "${k}" (closed schema)`);
  const holder = {
    id: assertHolderId(h.id),
    lifecycleUid: assertLifecycleToken(h.lifecycleUid as string, "holder.lifecycleUid"),
    processEpoch: assertEpochInt(h.processEpoch, "holder.processEpoch"),
  };
  if (!isRec(o.subjects)) invalid("subjects is not an object");
  const subj = o.subjects as Record<string, unknown>;
  for (const k of Object.keys(subj)) if (k !== "in" && k !== "out") invalid(`subjects carries the unknown key "${k}"`);
  const expectIn = epsSubject(o.space, endpoint, sessionId, serving.epoch, "in");
  const expectOut = epsSubject(o.space, endpoint, sessionId, serving.epoch, "out");
  if (subj.in !== expectIn || subj.out !== expectOut)
    throw new EpEnvelopeError("permission-denied", "session grant subjects do not match the derived epoch-pinned rails; a substituted subject never verifies (SPEC 13.6)");
  const window = assertWindow(o.window);
  if (typeof o.iat !== "number" || !Number.isSafeInteger(o.iat)) invalid("iat is not an integer");
  if (o.nbf !== undefined && (typeof o.nbf !== "number" || !Number.isSafeInteger(o.nbf))) invalid("nbf is not an integer");
  if (typeof o.exp !== "number" || !Number.isSafeInteger(o.exp)) invalid("exp is not an integer");
  if (typeof o.nonce !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(o.nonce)) invalid("nonce is not a bounded base64url token");
  if (!isRec(o.issuer)) invalid("issuer is not an object");
  const iss = o.issuer as Record<string, unknown>;
  for (const k of Object.keys(iss)) if (k !== "keyId") invalid(`issuer carries the unknown field "${k}" (closed schema)`);
  if (typeof iss.keyId !== "string") invalid("issuer.keyId is not a string");

  // Anchor gate: fresh resolution, role, window-at-signing, revocation-at-verification, and
  // the sessions scope ceiling covers THIS endpoint (an absent dimension is closed).
  const anchor = await resolveAnchorForUse(opts.resolveAnchor, { keyId: iss.keyId, role: "sessions", at: o.iat });
  assertAnchorScopeCovers(anchor, "sessions", endpoint, "the session's endpoint");
  verifyArtifactSignature(o, anchor);

  // Currency LAST (after identity): a forged-but-expired artifact is permission-denied above,
  // never a soft "expired" that leaks verification order. The rules are the SHARED
  // assertArtifactCurrency (SPEC 1778: session expiry follows the handle rules — enforced by
  // calling the same primitive verifyHandleChain calls, not a hand copy that can drift);
  // "post-signature" because identity is established, so the soft codes are safe here.
  assertArtifactCurrency(
    { iat: o.iat as number, ...(o.nbf !== undefined ? { nbf: o.nbf as number } : {}), exp: o.exp as number },
    { now, ceilingMs: SESSION_GRANT_MAX_TTL_MS, what: "session grant", ceilingName: "live", refusals: "post-signature" },
  );

  return {
    v: 1,
    sessionId,
    space: o.space,
    endpoint,
    subjects: { in: expectIn, out: expectOut },
    holder,
    serving,
    window,
    iat: o.iat,
    ...(o.nbf !== undefined ? { nbf: o.nbf as number } : {}),
    exp: o.exp,
    nonce: o.nonce,
    issuer: { keyId: iss.keyId },
    sig: o.sig as string,
  };
}

// ---- the session ledger row (auth store `session.<sessionId>`, §13.12) -----------------------

// Runtime-frozen + a private Set the transition/sweep seams consult (the afa715b class: a
// spliced-out "closed" would otherwise disable the revocation-retry backstop, executed repro).
export const SESSION_TERMINAL_STATES = Object.freeze(["closed", "expired", "superseded", "retired"] as const);
const TERMINAL_STATE_SNAP: ReadonlySet<string> = new Set(SESSION_TERMINAL_STATES);
export type SessionTerminalState = (typeof SESSION_TERMINAL_STATES)[number];
export type SessionState = "issuing" | "active" | SessionTerminalState;

/** The durable revocation authority that survives the serving endpoint (§13.6). Both
 *  credential ids are recorded FROM CREATION (the `issuing` write), so a crash at any later
 *  point leaves a row that names exactly what the sweep must revoke. The row also pins the
 *  ENDPOINT: `instanceId` is unique only within `(space, endpoint)`, so a row without the
 *  endpoint could not prove WHICH endpoint's serving party is entitled to retrieve/close. */
export interface SessionLedgerRow {
  sessionId: string;
  /** The serving endpoint name — with `serving.instanceId`/`epoch` this is the full serving
   *  identity every serving-party operation authenticates against. */
  endpoint: string;
  serving: { instanceId: string; epoch: number };
  holder: { principal: string; lifecycleUid: string };
  /** The WINNING grant's Ed25519 signature — the full verified-artifact identity (it covers
   *  window, holder processEpoch, iat/nbf, nonce, issuer, everything signed). The lost-response
   *  retry re-releases ONLY when the presenting grant's signature equals this, so a DIFFERENT
   *  signed grant that merely reuses the sessionId + the compared coordinate subset can never
   *  re-release the winner's credential (§13.6/§13.10). */
  grantSig: string;
  credCaller: string;
  credServing: string;
  /** Per-credential revocation completion (durable), created all-false: set only when that id's
   *  revoke SUCCEEDED, so a swallowed revoke failure is retried by every later sweep pass instead
   *  of silently leaking a live credential.
   *
   *  `serving` is the half the close and the expiry sweep act on. `caller` is written only by the
   *  serving manager's own collect paths: no writer stages a credential row at the caller id, so
   *  neither the close nor the sweep sets it, and a `false` there is not an outstanding revoke. */
  revoked: { caller: boolean; serving: boolean };
  state: SessionState;
  exp: number;
}

/** The sessions-store key a session row was written under before the serving instance scoped it
 *  (`session.<sessionId>`, §13.12). Every manager's session-ledger credential can write it. */
export function sessionLedgerKey(sessionId: string): string {
  return `session.${assertSessionId(sessionId)}`;
}

/** The instance-scoped sessions-store key (`session.<instanceId>.<sessionId>`, §13.6): the serving
 *  instance owns the subtree under its own id, so a credential narrowed to it writes no other
 *  manager's sessions. Both tokens are dot-free, so the three segments never run together. */
export function sessionLedgerKeyAt(instanceId: string, sessionId: string): string {
  return `session.${assertLifecycleToken(instanceId, "serving.instanceId")}.${assertSessionId(sessionId)}`;
}

/** The monotonic state grammar: `issuing → active`, `issuing → terminal` (the sweep collecting
 *  a crashed half-issue), `active → terminal`. Terminal states never transition. */
export function assertSessionStateTransition(from: SessionState, to: SessionState): void {
  const terminal = TERMINAL_STATE_SNAP.has(from);
  if (terminal)
    throw new EpEnvelopeError("failed-precondition", `session state "${from}" is terminal; states are monotonic (SPEC 13.6)`);
  if (to === "issuing")
    throw new EpEnvelopeError("failed-precondition", `no transition re-enters "issuing" (the create-CAS is the only writer of that state, SPEC 13.6)`);
  if (from === "active" && to === "active")
    throw new EpEnvelopeError("failed-precondition", `session is already active (finalize is one-shot, SPEC 13.6)`);
}

// ---- one parser, and the two credential keys a row's ids route to ---------------------------

/** The serving endpoint of every session a shipped path mints: the attach offer hard-codes it,
 *  and it lives here rather than in the manager so {@link servingRowKey} can build a key from a
 *  row alone without auth importing from an implementation package. */
export const MANAGER_ENDPOINT = "manager";

/** A minted credential's id. A serving half carries one of these when the mint produced a
 *  credential, and the `<sessionId>.s` literal when it did not. */
const CREDENTIAL_DIGEST = /^sha256-[0-9a-f]{64}$/;

const SESSION_ROW_FIELDS: ReadonlySet<string> = new Set([
  "sessionId", "endpoint", "serving", "holder", "grantSig", "credCaller", "credServing", "revoked", "state", "exp",
]);

const uint = (v: unknown): boolean => Number.isSafeInteger(v) && (v as number) >= 0;

const rowDecoder = new TextDecoder();

/**
 * The one reader of a session row. Every reader of the sessions store goes through this, so the
 * row has one grammar instead of one per reader, and the writer's convention is the one that
 * holds: a reader cannot recompute the serving digest, which comes from the minted credential,
 * so any reader deriving it refuses every real row.
 *
 * `key` is the key the bytes were read at and `scope` the serving instance its key scopes it to,
 * absent for the unscoped `session.<sessionId>` key an earlier release wrote.
 *
 * What it enforces beyond the field types: the embedded `sessionId` equals the key's, a scoped
 * row names that key's instance, the endpoint is {@link MANAGER_ENDPOINT}, and the two credential
 * ids cannot be swapped. The anti-swap rule is a SHAPE rule rather than a derivation:
 * `credCaller` is the writer's one caller shape, and `credServing` is either a minted id or the
 * serving literal. Accepting the literal is a parse decision alone and says nothing about whether
 * a credential row exists at the key it names; a keyed read decides that.
 */
export function parseSessionLedgerRow(raw: Uint8Array | string, key: string, scope?: string): SessionLedgerRow {
  let o: unknown;
  try {
    o = JSON.parse(typeof raw === "string" ? raw : rowDecoder.decode(raw));
  } catch {
    throw new EpEnvelopeError("internal", `the session row ${key} is not JSON; garbled trusted-path state never authorizes (SPEC 13.3)`);
  }
  if (!isRec(o)) throw new EpEnvelopeError("internal", `the session row ${key} is not an object`);
  for (const k of Object.keys(o))
    if (!SESSION_ROW_FIELDS.has(k)) throw new EpEnvelopeError("internal", `the session row ${key} carries the unknown field "${k}" (closed schema, SPEC 13.3)`);
  const r = o as Partial<SessionLedgerRow> & Record<string, unknown>;
  const states: readonly string[] = ["issuing", "active", ...SESSION_TERMINAL_STATES];
  if (
    typeof r.sessionId !== "string" || typeof r.endpoint !== "string" ||
    !isRec(r.serving) || typeof r.serving.instanceId !== "string" || !uint(r.serving.epoch) ||
    !isRec(r.holder) || typeof r.holder.principal !== "string" || typeof r.holder.lifecycleUid !== "string" ||
    typeof r.grantSig !== "string" || r.grantSig.length === 0 ||
    typeof r.credCaller !== "string" || typeof r.credServing !== "string" || r.credCaller === r.credServing ||
    !isRec(r.revoked) || typeof r.revoked.caller !== "boolean" || typeof r.revoked.serving !== "boolean" ||
    typeof r.state !== "string" || !states.includes(r.state) || !uint(r.exp)
  )
    throw new EpEnvelopeError("internal", `the session row ${key} does not validate; garbled trusted-path state never authorizes (SPEC 13.3)`);
  // KEY BINDING: the embedded sessionId MUST equal the key the row was read at, so a
  // key-mismatched poison row can never make a transition/sweep/release act on a DIFFERENT
  // session. Under a scoped key the row must also name THAT key's serving instance: a row under
  // one instance's subtree that names another is that instance's row by its own account, and
  // acting on it here would let a credential narrowed to one instance collect another's session.
  const expected = scope === undefined ? sessionLedgerKey(r.sessionId) : sessionLedgerKeyAt(scope, r.sessionId);
  if (key !== expected)
    throw new EpEnvelopeError("internal", `the session row at ${key} embeds sessionId "${r.sessionId}" (key ${expected}); a key-mismatched row never authorizes (SPEC 13.6)`);
  if (scope !== undefined && r.serving.instanceId !== scope)
    throw new EpEnvelopeError("internal", `the session row at ${key} names serving instance "${r.serving.instanceId}", not the instance its key scopes it to; a cross-instance row never authorizes (SPEC 13.6)`);
  // ENDPOINT: the serving route is hard-coded to the manager endpoint, so a row naming another
  // one is refused here and no key is ever built from it. No shipped writer produces such a row.
  if (r.endpoint !== MANAGER_ENDPOINT)
    throw new EpEnvelopeError("internal", `the session row ${key} names serving endpoint "${r.endpoint}", not "${MANAGER_ENDPOINT}"; the serving route is the manager's alone (SPEC 13.6)`);
  // CREDENTIAL-ID SHAPES: the two ids cannot be swapped. The caller carries the writer's one
  // shape, and the serving carries a minted id or the serving literal, neither of which the
  // caller shape can spell. The caller half routes under `cred.` and the serving under
  // `epcred.`, so the two keys cannot collide even where both ids carry a dot.
  if (r.credCaller !== `${r.sessionId}.c` || !(CREDENTIAL_DIGEST.test(r.credServing) || r.credServing === `${r.sessionId}.s`))
    throw new EpEnvelopeError("internal", `the session row ${key} names credential ids of the wrong shape (caller "${r.credCaller}", serving "${r.credServing}"); a swapped or aliased id never authorizes (SPEC 13.6)`);
  return r as SessionLedgerRow;
}

/** The credential-ledger key the row's CALLER id names, under the holder's own agent family. */
export function callerRowKey(row: SessionLedgerRow): string {
  return credRowKey(row.holder.lifecycleUid, row.credCaller);
}

/** The credential-ledger key the row's SERVING id names, under the manager endpoint's family for
 *  the row's own serving instance. The endpoint is checked again here rather than trusted from
 *  the parser, so a row that reached this function by another route still builds a manager key or
 *  no key at all. */
export function servingRowKey(row: SessionLedgerRow): string {
  if (row.endpoint !== MANAGER_ENDPOINT)
    throw new EpEnvelopeError("failed-precondition", `session ${row.sessionId} names serving endpoint "${row.endpoint}"; the serving route is "${MANAGER_ENDPOINT}" alone and no key is built for another (SPEC 13.6)`);
  return epcredRowKey(MANAGER_ENDPOINT, row.serving.instanceId, row.credServing);
}

/** One half of a session row: the credential id the row names and the ledger key that id routes
 *  to. Core builds both together so no reader routes an id of its own, and a revoke can never be
 *  aimed at a key some other reader derived. */
export interface SessionCredentialRef {
  id: string;
  key: string;
}

/** The row's caller half. */
export function callerRef(row: SessionLedgerRow): SessionCredentialRef {
  return { id: row.credCaller, key: callerRowKey(row) };
}

/** The row's serving half. */
export function servingRef(row: SessionLedgerRow): SessionCredentialRef {
  return { id: row.credServing, key: servingRowKey(row) };
}

// ---- the redemption seam ----------------------------------------------------------------------

type MaybePromise<T> = T | Promise<T>;

/** The auth path's durable half: real implementations back this with the auth-store KV
 *  (create-only CAS / revision-pinned update); smokes supply a faithful in-memory fake. */
export interface SessionLedger {
  /** AUTHORITATIVE row read (leader-served, the §13.9 read-service class): the serving
   *  retrieval and the holder's post-finalize retry decide on THIS, never on a caller-supplied
   *  projection. `undefined` = no row. */
  read(sessionId: string): MaybePromise<SessionLedgerRow | undefined>;
  /** Create-only CAS of the `issuing` row (naming BOTH credential ids). `"exists"` = the
   *  one-use is already burned. */
  createIssuing(row: SessionLedgerRow): MaybePromise<"created" | "exists">;
  /** CAS `issuing → active`. `false` = the row moved under us (a close/sweep/barrier raced the
   *  finalize; the redemption LOSES and releases nothing). */
  finalizeActive(sessionId: string): MaybePromise<boolean>;
  /** CAS the row to a terminal state (close/expiry/barrier/abandoned redemption). `false` =
   *  already terminal (idempotent for the caller's purposes). */
  transitionTerminal(sessionId: string, to: SessionTerminalState): MaybePromise<boolean>;
  /** Durably mark ONE credential id's revocation as COMPLETED. The sweep's terminal-row retry
   *  is real only because the row remembers which halves confirmed. */
  markRevoked(sessionId: string, credentialId: string): MaybePromise<void>;
}

/** The two per-session credential IDs (the credential-ledger ids revocation names). Allocated
 *  BEFORE the one-use `issuing` create, so the row names both from its first durable write and a
 *  crash at any later point leaves the sweep able to revoke the whole pair. */
export interface SessionCredentialIds {
  credCaller: string;
  credServing: string;
}

/** One released per-session credential: the id revocation names, the usable creds bytes, and
 *  the credential's OWN expiry — which MUST be ≤ the session row's `exp` (the seam validates
 *  and fails loud on a hook that mints past the session's life). A credential is authority
 *  ONLY once its session row is `active`; nothing releases usable bytes before finalize. */
export interface SessionCredential {
  id: string;
  creds: string;
  exp: number;
}

/** One OBSERVED lifecycle issuance gate (§13.1): the auth-store gate key plus its revision at
 *  the observation (a LEADER-SERVED read). The staged credential writes are PINNED to it — a
 *  barrier that moves the gate between the observation and the stage makes the pinned write
 *  LOSE. This is what makes the two-gate stage→commit ordering testable in core rather than an
 *  opaque promise: the pin is data, and an adversarial probe can move the gate under it. */
export interface LifecycleGatePin {
  key: string;
  revision: number;
}

/** The AUTHENTICATED presenter of a redemption — established by the trusted auth path's own
 *  connection/exchange (§9/§10), NEVER read from the grant. {@link redeemSession} refuses
 *  unless it equals the grant's holder exactly: possession of a leaked grant releases nothing. */
export interface SessionPresenter {
  id: string;
  lifecycleUid: string;
}

/**
 * Everything {@link redeemSession} needs from the trusted auth path. The LIFECYCLE FENCE is the
 * revision-pinned {@link stagePair} write against both parties' OBSERVED gates (a moved gate
 * makes it LOSE), NOT a boolean read — fresh reads are not fences (§13.1/§13.9). The
 * process-epoch and gate reads ARE fencing/observation reads and MUST be leader-served (the
 * auth bucket `allow_direct=false` → `STREAM.MSG.GET`, per the §13.9 read-service class),
 * never a follower Direct Get. Every hook re-runs FRESH at finalize; a cached answer would
 * reopen the §13.1 window.
 */
export interface SessionRedemptionHooks {
  ledger: SessionLedger;
  /** Allocate the two credential-ledger ids for this session (bounded ids, NO usable bytes) so
   *  the `issuing` row can name both from its first write. */
  allocateCredentialIds(grant: SessionGrant): MaybePromise<SessionCredentialIds>;
  /** The holder's CURRENT process epoch (leader-served read), or undefined when the lifecycle
   *  has no live process. */
  holderProcessEpoch(holder: { id: string; lifecycleUid: string }): MaybePromise<number | undefined>;
  /** The serving instance's CURRENT epoch (leader-served read), or undefined when it is not
   *  registered/live. */
  servingEpoch(endpoint: string, instanceId: string): MaybePromise<number | undefined>;
  /** LEADER-SERVED observation of the HOLDER's lifecycle issuance gate (§13.1). Throws when
   *  the gate is gone (the lifecycle is retired). */
  observeHolderGate(holder: { id: string; lifecycleUid: string }): MaybePromise<LifecycleGatePin>;
  /** LEADER-SERVED observation of the SERVING instance's lifecycle issuance gate. */
  observeServingGate(endpoint: string, instanceId: string): MaybePromise<LifecycleGatePin>;
  /** Stage BOTH per-session credential-ledger rows, each write REVISION-PINNED to its party's
   *  observed gate (§13.1): caller = pub `in` + sub `out` EXACT, serving = the reverse. A gate
   *  that moved since its observation (a barrier retired the lifecycle) makes the pinned write
   *  LOSE — THROW; this is the lifecycle fence, a write loss, never a boolean read. The rows
   *  are indexed under each lifecycle (a later-winning barrier enumerates and revokes them),
   *  but confer NOTHING and release NO usable bytes until finalize. */
  stagePair(grant: SessionGrant, ids: SessionCredentialIds, pins: { holder: LifecycleGatePin; serving: LifecycleGatePin }): MaybePromise<void>;
  /** After finalize → `active`, release ONE party's usable credential by id. IDEMPOTENT for
   *  the row's lifetime: a repeated release of the same id returns the SAME credential bytes
   *  (never a re-mint) — that is the authenticated lost-response retry path for BOTH parties.
   *  Safe because every release sits behind exact presenter authentication (holder equality at
   *  {@link redeemSession}; full serving identity at {@link retrieveServingCredential}), so a
   *  repeat delivers no authority the party does not already hold; revocation (a terminal row)
   *  is the authority boundary, not a release count. Per-party sinks: no private material ever
   *  crosses between the two parties. */
  releaseCredential(sessionId: string, credentialId: string): MaybePromise<SessionCredential>;
  /** Revoke one staged/released credential at the key its row routes to, IDEMPOTENTLY
   *  (re-revoking a dead id succeeds — the sweep's terminal-row retry depends on it). The ref
   *  carries the key because core routes it: a hook that derived the key from the id alone
   *  could not tell a serving literal's endpoint and instance from the id's own spelling. */
  revokeCredential(ref: SessionCredentialRef): MaybePromise<void>;
  now?(): number;
}

/** Bounded credential-ledger id (no usable bytes ride in an id). */
function assertCredentialId(v: unknown, what: string): string {
  if (typeof v !== "string" || v.length === 0 || v.length > 256) invalid(`${what} is not a bounded credential id`);
  return v;
}

/** Fail-loud validation of what a release hook handed back: the requested id, within the
 *  session's life. A hook that returns someone else's credential or one outliving the session
 *  violated the seam contract — surface it, never pass it through. */
function assertReleased(cred: SessionCredential, wantId: string, sessionExp: number): SessionCredential {
  if (!isRec(cred) || cred.id !== wantId)
    invalid(`the release returned credential "${String((cred as { id?: unknown })?.id)}", not the requested "${wantId}" (hook contract)`);
  if (typeof cred.exp !== "number" || !Number.isSafeInteger(cred.exp) || cred.exp > sessionExp)
    invalid(`released credential exp ${String(cred.exp)} is not an integer within the session exp ${sessionExp} (a credential must not outlive its session)`);
  return cred;
}

async function refuseAndCollect(
  hooks: SessionRedemptionHooks,
  sessionId: string,
  refs: readonly SessionCredentialRef[] | undefined,
  to: SessionTerminalState,
  err: EpEnvelopeError,
): Promise<never> {
  // Best-effort containment before the refusal surfaces: the row (when ours) goes terminal and
  // both staged credentials are revoked by name, each marked on success. Failures here must
  // not mask the refusal — the sweep's terminal-row retry (driven by the unmarked ids) is the
  // durable backstop for exactly this window.
  try {
    await hooks.ledger.transitionTerminal(sessionId, to);
  } catch {
    /* sweep backstop */
  }
  if (refs) {
    for (const ref of refs) {
      try {
        await hooks.revokeCredential(ref);
        await hooks.ledger.markRevoked(sessionId, ref.id);
      } catch {
        /* the unmarked id is retried by the sweep */
      }
    }
  }
  throw err;
}

/**
 * Redeem a VERIFIED session grant (§13.6 finalize-CAS ordering), presented by an AUTHENTICATED
 * presenter. The panel-locked order — no half-issued session is ever usable, a redemption
 * racing a close loses its finalize and releases nothing:
 *
 *   0. the presenter must equal the grant's holder EXACTLY (identity before anything —
 *      possession of a leaked grant releases nothing, §13.10 holder-binding);
 *   1. allocate both credential ids (no bytes; bounded, distinct);
 *   2. create-CAS the `issuing` row naming BOTH ids (the one-use — a duplicate loses here,
 *      EXCEPT the authenticated holder retrying an active row after a lost response, which
 *      re-releases the SAME holder credential);
 *   3. observe both lifecycle issuance gates (leader-served) and stage both credential rows
 *      REVISION-PINNED to them (the lifecycle FENCE: a moved gate makes the pinned write lose);
 *   4. fresh-check both process epochs (leader-served reads) AND grant expiry;
 *   5. finalize-CAS `issuing → active` (a racing close/barrier wins here);
 *   6. release ONLY the HOLDER's credential (the serving side retrieves its own separately).
 *
 * The caller passes the output of {@link verifySessionGrant} (signature/anchor/currency already
 * enforced there) plus the presenter its OWN authenticated context established. Returns the
 * HOLDER's credential alone — {@link retrieveServingCredential} delivers the serving side's, so
 * no private material crosses between the two parties. A release failure AFTER finalize leaves
 * the row `active` and throws: the authenticated holder retries this same call and lands on the
 * re-release path (release is idempotent for the row's life), so a transient release outage is
 * recoverable without a half-session.
 */
export async function redeemSession(
  grant: SessionGrant,
  presenter: SessionPresenter,
  hooks: SessionRedemptionHooks,
): Promise<SessionCredential> {
  // (0) Identity first: the authenticated presenter IS the holder, exactly.
  if (typeof presenter?.id !== "string" || typeof presenter?.lifecycleUid !== "string")
    invalid("presenter is not an authenticated principal projection");
  if (presenter.id !== grant.holder.id || presenter.lifecycleUid !== grant.holder.lifecycleUid)
    throw new EpEnvelopeError("permission-denied", `session grant is holder-bound to ${grant.holder.id} (uid ${grant.holder.lifecycleUid}); the presenter is ${presenter.id} (uid ${presenter.lifecycleUid}); a grant is not a bearer artifact (SPEC 13.6/13.10)`);

  const now = hooks.now?.() ?? Date.now();
  if (now > grant.exp) throw new EpEnvelopeError("expired", `session grant expired at ${grant.exp} (now ${now})`);

  // Cheap fail-fast currency (authoritative re-check happens at the finalize below — these
  // only avoid burning the one-use and staging for an already-dead pair).
  const preHolder = await hooks.holderProcessEpoch(grant.holder);
  if (preHolder !== grant.holder.processEpoch)
    throw new EpEnvelopeError("expired", `holder process epoch ${String(preHolder)} is not the grant's ${grant.holder.processEpoch}; an unredeemed grant does not survive the caller's restart (SPEC 13.1/13.6)`);
  const preServing = await hooks.servingEpoch(grant.endpoint, grant.serving.instanceId);
  if (preServing !== grant.serving.epoch)
    throw new EpEnvelopeError("expired", `serving epoch ${String(preServing)} is not the grant's ${grant.serving.epoch}; the session dies with the serving instance's epoch (SPEC 13.6)`);

  // (1) Allocate both ids FIRST so the issuing row names both from its very first write — a crash
  // after the create leaves a row that names exactly what the sweep revokes. Bounded + distinct:
  // aliased ids would collapse the two parties' revocation into one name.
  const ids = await hooks.allocateCredentialIds(grant);
  assertCredentialId(ids.credCaller, "credCaller");
  assertCredentialId(ids.credServing, "credServing");
  if (ids.credCaller === ids.credServing) invalid(`allocated credential ids alias ("${ids.credCaller}"); the two parties' ids must be distinct`);

  // (2) The one-use: create-CAS the issuing row.
  const row: SessionLedgerRow = {
    sessionId: grant.sessionId,
    endpoint: grant.endpoint,
    serving: grant.serving,
    holder: { principal: grant.holder.id, lifecycleUid: grant.holder.lifecycleUid },
    grantSig: grant.sig,
    credCaller: ids.credCaller,
    credServing: ids.credServing,
    revoked: { caller: false, serving: false },
    state: "issuing",
    exp: grant.exp,
  };
  const created = await hooks.ledger.createIssuing(row);
  if (created === "exists") {
    // The one-use is burned — with ONE authenticated exception: the holder whose redemption
    // response was lost AFTER finalize retries the same call, and release is idempotent for
    // the row's life (same bytes, no re-mint), so the retry re-releases the SAME credential.
    // The ids allocated above were never staged and carry no bytes — orphans by design.
    const existing = await hooks.ledger.read(grant.sessionId);
    // The retry re-releases ONLY for an EXACT replay of the grant that WON the one-use: the
    // presenter must be the holder AND the presenting grant's SIGNATURE must equal the winner's
    // (the signature is the full verified-artifact identity — window, holder processEpoch,
    // iat/nbf, nonce, issuer, everything signed — so a DIFFERENT signed grant reusing only the
    // sessionId + a coordinate subset can never re-release the winner's credential, even with a
    // larger flow window, SPEC 13.6/13.10).
    if (
      existing !== undefined &&
      existing.state === "active" &&
      existing.holder.principal === presenter.id &&
      existing.holder.lifecycleUid === presenter.lifecycleUid &&
      existing.grantSig === grant.sig
    ) {
      // Re-release the WINNER's stored credential id (never the freshly allocated `ids`, which
      // the create just lost): the ids allocated for this racing attempt carry no bytes.
      return assertReleased(await hooks.releaseCredential(grant.sessionId, existing.credCaller), existing.credCaller, existing.exp);
    }
    throw new EpEnvelopeError("permission-denied", `session ${grant.sessionId} is already redeemed; the issuing create-CAS is the one-use, and only an exact replay of the winning grant re-releases (SPEC 13.6)`);
  }

  // (3) The LIFECYCLE FENCE: observe both issuance gates (leader-served), then stage both
  // credential rows PINNED to those observations. A gate that moved — or is gone — means a
  // barrier retired a party: the pinned write LOSES and nothing was ever usable.
  try {
    const pins = {
      holder: await hooks.observeHolderGate(grant.holder),
      serving: await hooks.observeServingGate(grant.endpoint, grant.serving.instanceId),
    };
    await hooks.stagePair(grant, ids, pins);
  } catch (e) {
    return refuseAndCollect(hooks, grant.sessionId, [callerRef(row), servingRef(row)], "retired", e instanceof EpEnvelopeError ? e : new EpEnvelopeError("permission-denied", `session ${grant.sessionId} credential staging lost the lifecycle gate (a barrier retired a party during redemption, SPEC 13.1/13.6): ${(e as Error)?.message ?? String(e)}`));
  }

  // (4) FINALIZE fresh checks: leader-served epoch reads (the lifecycle gates were fenced by
  // the pinned stage above, and a barrier that wins AFTER the stage finds both rows indexed),
  // plus expiry AT the finalize — a slow stage must not activate a grant that died meanwhile.
  const holderEpoch = await hooks.holderProcessEpoch(grant.holder);
  if (holderEpoch !== grant.holder.processEpoch)
    return refuseAndCollect(hooks, grant.sessionId, [callerRef(row), servingRef(row)], "retired", new EpEnvelopeError("expired", `holder process epoch moved to ${String(holderEpoch)} during redemption; finalize fresh-checks the holder (SPEC 13.6)`));
  const servingNow = await hooks.servingEpoch(grant.endpoint, grant.serving.instanceId);
  if (servingNow !== grant.serving.epoch)
    return refuseAndCollect(hooks, grant.sessionId, [callerRef(row), servingRef(row)], "superseded", new EpEnvelopeError("expired", `serving epoch moved to ${String(servingNow)} during redemption; finalize fresh-checks the serving instance (SPEC 13.6)`));
  const atFinalize = hooks.now?.() ?? Date.now();
  if (atFinalize > grant.exp)
    return refuseAndCollect(hooks, grant.sessionId, [callerRef(row), servingRef(row)], "expired", new EpEnvelopeError("expired", `session grant expired at ${grant.exp} during redemption (now ${atFinalize}); finalize re-checks currency (SPEC 13.6)`));

  // (5) The finalize CAS — a racing close/barrier wins here.
  const finalized = await hooks.ledger.finalizeActive(grant.sessionId);
  if (!finalized) {
    for (const ref of [callerRef(row), servingRef(row)]) {
      try {
        await hooks.revokeCredential(ref);
        await hooks.ledger.markRevoked(grant.sessionId, ref.id);
      } catch {
        /* sweep backstop (terminal-row retry) */
      }
    }
    throw new EpEnvelopeError("conflict", `session ${grant.sessionId} finalize lost: the row left "issuing" during redemption (a racing close wins; nothing is released, SPEC 13.6)`);
  }

  // (6) Release ONLY the holder's credential (the serving side retrieves its own separately).
  // A throw here leaves the row active: the authenticated holder retries and lands on the
  // re-release path above — recoverable, never a half-session.
  return assertReleased(await hooks.releaseCredential(grant.sessionId, ids.credCaller), ids.credCaller, grant.exp);
}

/** The serving instance retrieves ITS OWN credential after the session is `active`, through its
 *  own authenticated path (never the holder's redemption response — no private material crosses
 *  between the two parties, §13.6 per-party release). The presenter is the AUTHENTICATED serving
 *  identity (endpoint + instanceId + epoch, established by the auth path's own context); the row
 *  is read AUTHORITATIVELY from the ledger, never accepted as a caller-supplied projection.
 *  Release is idempotent for the row's life (lost-response retry), behind the exact identity. */
export async function retrieveServingCredential(
  sessionId: string,
  presenter: { endpoint: string; instanceId: string; epoch: number },
  hooks: Pick<SessionRedemptionHooks, "ledger" | "releaseCredential">,
): Promise<SessionCredential> {
  const row = await hooks.ledger.read(sessionId);
  if (row === undefined)
    throw new EpEnvelopeError("not-found", `session ${sessionId} has no ledger row (SPEC 13.6)`);
  if (row.endpoint !== presenter.endpoint || row.serving.instanceId !== presenter.instanceId || row.serving.epoch !== presenter.epoch)
    throw new EpEnvelopeError("permission-denied", `session ${sessionId} is pinned to serving ${row.endpoint}/${row.serving.instanceId}@${row.serving.epoch}, not the presenting ${presenter.endpoint}/${presenter.instanceId}@${presenter.epoch} (per-party release, SPEC 13.6)`);
  if (row.state !== "active")
    throw new EpEnvelopeError("failed-precondition", `session ${sessionId} is "${row.state}", not active; a credential is authority only once its row is active (SPEC 13.6)`);
  return assertReleased(await hooks.releaseCredential(sessionId, row.credServing), row.credServing, row.exp);
}

/** What a serving key holds when the sweep reads it. A credential-ledger row is never deleted,
 *  so a marker is corruption rather than absence, and the three are three different outcomes. */
export type ServingKeyState = "absent" | "present" | "deleted";

/** What the expiry sweep needs of its host. Separate from {@link SessionRedemptionHooks} because
 *  the sweep asks for two things a redemption never does, and a redemption's seam should not
 *  carry them. */
export interface SessionSweepHooks {
  ledger: SessionLedger;
  /** Revoke one half at the key core routed it to. */
  revokeCredential(ref: SessionCredentialRef): MaybePromise<void>;
  /** Read the SERVING key, for EITHER serving id shape. An id's spelling says nothing about
   *  whether a credential row exists at the key it names, and that is as true of a digest as of
   *  the `<sessionId>.s` literal: a digest id's key holds nothing between the row's create and
   *  its stage. */
  readServingKey(ref: SessionCredentialRef): MaybePromise<ServingKeyState>;
}

/** What one pass did to one row. */
export interface SessionSweepOutcome {
  /** Whether this pass did work. */
  acted: boolean;
  /** The serving key read as a deletion marker: corruption for the caller to report, in its ROW
   *  phase, on every pass that reads the key while the marker is visible. */
  corruptKey?: string;
}

/**
 * The expiry sweep's per-row decision (the auth path enumerates `session.>` and calls this): an
 * `issuing` or `active` row past its `exp` (plus the caller's margin) transitions `expired`, and
 * the SERVING credential is revoked by name and MARKED on success. A TERMINAL row with an
 * unmarked serving half is retried — that retry (not a comment) is what makes every swallowed
 * revoke failure in this module safe: the mark is set only by a revoke that succeeded, so half a
 * pair can never quietly outlive its session.
 *
 * **The caller half is never revoked or marked here.** No production writer stages a row at the
 * caller id, the flag is not required for a row to be collected, and the manager's own collect
 * paths are the only writers of it.
 *
 * **A serving id is decided by a keyed read, never by its spelling, whichever shape it has.** No
 * entry means the id names no credential yet: the half is left uncollected and NOTHING is written
 * to the row, so a stage that lands after the row went terminal is found by a later pass. A row
 * at the key is revoked by name and marked only on a revoke that returned. A deletion marker is
 * neither: the half stays unmarked, nothing is marked, the row is not collected, and the key is
 * reported.
 *
 * **A row read under the BARE key routes neither id.** Its key carries no instance, so the rule
 * that binds a row to its own serving instance cannot hold it, and both ids can carry legal
 * shapes while naming another instance's coordinates. Such a row past its `exp` is moved terminal
 * once and then treated as collected; nothing is revoked for it. `scoped` is an INPUT rather than
 * a test inside this function, because the function is handed a parsed row and could not tell.
 */
export async function sweepSessionRow(
  row: SessionLedgerRow,
  hooks: SessionSweepHooks,
  opts: { now: number; marginMs?: number; scoped: boolean },
): Promise<SessionSweepOutcome> {
  const collectServing = async (): Promise<SessionSweepOutcome> => {
    if (!opts.scoped || row.revoked.serving) return { acted: false };
    // THE KEY DECIDES, NOT THE ID'S SPELLING, and that holds for BOTH shapes. An earlier cut read
    // the key only for the `<sessionId>.s` literal and took a digest as present, which put the
    // race guard on the one shape production does not write: between `createIssuing` and the
    // stage, a digest row's key holds nothing, and marking the half collected there would make
    // every later pass skip a credential that lands a moment afterwards. The close path states
    // this rule and obeys it; this one has to agree with it or the two contradict each other on
    // the same row.
    const ref = servingRef(row);
    const at = await hooks.readServingKey(ref);
    if (at === "absent") return { acted: false };
    if (at === "deleted") return { acted: false, corruptKey: ref.key };
    try {
      await hooks.revokeCredential(servingRef(row));
      await hooks.ledger.markRevoked(row.sessionId, row.credServing);
    } catch {
      /* the mark stays unset — the NEXT sweep pass retries exactly this half */
    }
    return { acted: true };
  };
  if (TERMINAL_STATE_SNAP.has(row.state)) return collectServing();
  if (opts.now <= row.exp + (opts.marginMs ?? 0)) return { acted: false };
  const moved = await hooks.ledger.transitionTerminal(row.sessionId, "expired");
  if (!moved) return { acted: false }; // raced another terminator; its marks (or the next pass) finish the revoke
  return { ...(await collectServing()), acted: true };
}

