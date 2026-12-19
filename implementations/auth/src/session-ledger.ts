/**
 * The D7 SESSION production auth adapter (SPEC §13.6/§13.12): the first REAL-KV implementation
 * of core's session seams — the {@link SessionLedger} over `session.<sessionId>` rows in the
 * per-space auth store (`cotal_auth_<space>`, `allow_direct=false`, so every read here is
 * leader-served by construction), and the {@link SessionRedemptionHooks} the redemption seam
 * drives: leader-served lifecycle-gate observation, the REVISION-PINNED two-gate stage (the
 * §13.1 fence, the same touch-CAS discipline as the D4 issuance gate: the gate write IS the
 * fence, a moved gate makes the pinned write LOSE), deterministic per-party credential release
 * (Ed25519 JWTs are deterministic, so the idempotent lost-response retry returns the SAME
 * bytes with no secret stored), idempotent revocation marks, the authenticated close op, and
 * the expiry sweep driver.
 *
 * Authority boundaries this module PINS (core enforces the ordering; this adapter makes it
 * durable):
 *  - the `issuing` create IS the one-use; a credential is authority ONLY once its row is
 *    `active` (the connect-time session-credential arm — a named follow-up — checks the row,
 *    and {@link retrieveServingCredential} in core already refuses non-active rows);
 *  - the HOLDER side consumes the REAL D13 registry (SPEC §13.1): the issuance gate
 *    `gate.<lifecycleUid>` is observed through the sealed registry, and the holder's current
 *    process epoch is the ALIAS HEAD read (leader-served, `active`-only currency, and the
 *    head must name the presented holder's OWN lifecycleUid — a superseded or replaced
 *    incarnation yields no epoch);
 *  - the SERVING side consumes the disjoint ENDPOINT gate family `epgate.<endpoint>.<instanceId>`
 *    (SPEC §13.1: explicit prefix, never arity; the endpoint fence coordinates of §13.5/§13.7).
 *    {@link writeEndpointGate} is the D14 endpoint-registration stand-in for provisioning and
 *    smokes, not a public authority surface;
 *  - the gate TOUCH preserves the value and bumps only the revision: it exists so a barrier
 *    that moved a gate between observation and stage LOSES the race durably (§13.1: a read
 *    is never a fence). Concurrent redemptions of the SAME lifecycle serialize on it — the
 *    loser's grant dies (one-use, already burned), which is the fail-loud contract;
 *  - the per-session credentials are NORMATIVE LEDGER ROWS (§13.1 closed schema, monotonic
 *    `active → revoked`): the caller's under its holder lifecycle
 *    (`cred.<lifecycleUid>.<sessionId>.c` — the takeover barrier enumerates and revokes it),
 *    the serving side's under its endpoint instance
 *    (`epcred.<endpoint>.<instanceId>.<sessionId>.s`), both with
 *    `sourceChain: ["session.<sessionId>"]`. The IMPLEMENTATION pins the release needs (the
 *    signing kid, its thumbprint, the party) live in `stage.session.<sessionId>.<c|s>` rows —
 *    the `stage.` family, never under a ledger prefix a barrier enumerates (§13.1). All ids
 *    stay DETERMINISTIC (uid/instance + sessionId + party), so a crashed redemption leaves
 *    nothing unnameable.
 */
import type { KV } from "@nats-io/kv";
import { Kvm } from "@nats-io/kv";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  EpEnvelopeError,
  epAuthBucket,
  isCasLoss,
  endpointToken,
  epgateKey,
  serveIssuanceGateKv,
  type EndpointGateRow,
  sessionLedgerKey,
  sessionLedgerKeyAt,
  assertSessionStateTransition,
  SESSION_TERMINAL_STATES,
  type SessionLedger,
  type SessionLedgerRow,
  type SessionRedemptionHooks,
  type SessionTerminalState,
  type EpIssuanceGate,
} from "@cotal-ai/core";
import {
  registryStores,
  assertOrdinaryRegistryMutation,
  type LifecycleRegistry,
} from "./lifecycle-registry.js";
import { markLedgerRowRevoked } from "./credential-ledger.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const isRec = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const uint = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** The trusted per-space auth store: the KV BONDED to its space, constructed ONLY by
 *  {@link openSessionAuthStore} (so a caller can never hand-assemble a KV with a mismatched
 *  space, mixing space-A authority rows with space-B rails). Branded — every seam that takes a
 *  store rejects a structural look-alike. */
export interface SessionAuthStore {
  kv: KV;
  space: string;
}
/** The store's JetStream handles for the marker-preserving sweep enumeration (a bucket's own
 *  `kv.keys()` FILTERS DEL/PURGE, so a tombstone can only be seen through a raw stream read).
 *  Module-private, keyed off the branded store. */
const AUTH_STORES = new WeakMap<SessionAuthStore, true>();
function assertStore(store: SessionAuthStore): void {
  if (!AUTH_STORES.has(store))
    throw new EpEnvelopeError("failed-precondition", `the session auth store was not constructed by openSessionAuthStore(); a hand-assembled {kv, space} never authorizes; the space bond is constructed, not asserted (SPEC 13.12)`);
}

/** Open the per-space auth store and PROVE its security-critical shape, not merely that some
 *  bucket exists. `Kvm.open` binds lazily, so this forces the bind AND inspects the backing
 *  stream config: the store MUST be `allow_direct=false` (every read here is an authority read
 *  treated as leader-served by construction; a Direct-Get-capable bucket would let
 *  release/close/connect decisions read follower-stale, §13.1), MUST carry NO age eviction
 *  (bucket-wide OR per-message TTL — an age-evicted `session.`/gate authority key silently drops
 *  a fence, §13.12), and MUST NOT be a mirror/sourced stream (a mirror is a follower copy). A
 *  config-drifted bucket fails loud HERE, never at the first authority read. Returns the BRANDED
 *  store the hooks/close/sweep seams consume. */
export async function openSessionAuthStore(nc: NatsConnection, space: string): Promise<SessionAuthStore> {
  const bucket = epAuthBucket(space);
  const kv = await new Kvm(nc).open(bucket);
  let cfg: { allow_direct?: boolean; max_age?: number; mirror?: unknown; sources?: unknown; num_replicas?: number };
  try {
    await kv.status();
    cfg = (await (await jetstreamManager(nc)).streams.info(`KV_${bucket}`)).config;
  } catch (e) {
    throw new EpEnvelopeError("failed-precondition", `the auth store ${bucket} is not provisioned (run space setup; SPEC 13.12): ${(e as Error)?.message ?? String(e)}`);
  }
  if (cfg.allow_direct !== false)
    throw new EpEnvelopeError("failed-precondition", `the auth store ${bucket} has allow_direct=${String(cfg.allow_direct)}, not false; every authority read here must be leader-served, a Direct-Get-capable store defeats read-your-writes (§13.1); reprovision`);
  if (typeof cfg.max_age === "number" && cfg.max_age > 0)
    throw new EpEnvelopeError("failed-precondition", `the auth store ${bucket} carries bucket-wide age eviction (max_age ${cfg.max_age}); an age-evicted session/gate authority key silently drops a fence (§13.12); reprovision without MaxAge`);
  if (cfg.mirror !== undefined || (Array.isArray(cfg.sources) && cfg.sources.length > 0))
    throw new EpEnvelopeError("failed-precondition", `the auth store ${bucket} is a mirror/sourced stream; a follower copy cannot serve read-your-writes authority reads (§13.1); bind the primary`);
  // FROZEN before branding (the scanner-handle discipline): the brand keys this exact reference,
  // and the freeze guarantees `kv`/`space` are still the constructed pair when a seam asserts the
  // brand — a post-brand `store.space = "other"` / `store.kv = foreignKv` rebind throws instead of
  // redirecting authority rows to a foreign space over a still-valid brand.
  const store: SessionAuthStore = Object.freeze({ kv, space });
  AUTH_STORES.set(store, true);
  return store;
}

// ---- the session ledger over session.<sessionId> rows ------------------------------------------

function parseRow(raw: Uint8Array, key: string, scope?: string): SessionLedgerRow {
  let o: unknown;
  try {
    o = JSON.parse(dec.decode(raw));
  } catch {
    throw new EpEnvelopeError("internal", `the session row ${key} is not JSON; garbled trusted-path state never authorizes (SPEC 13.3)`);
  }
  if (!isRec(o)) throw new EpEnvelopeError("internal", `the session row ${key} is not an object`);
  const allowed = new Set(["sessionId", "endpoint", "serving", "holder", "grantSig", "credCaller", "credServing", "revoked", "state", "exp"]);
  for (const k of Object.keys(o)) if (!allowed.has(k)) throw new EpEnvelopeError("internal", `the session row ${key} carries the unknown field "${k}" (closed schema, SPEC 13.3)`);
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
  // CREDENTIAL-ID BINDING: each id must be the DETERMINISTIC per-party coordinate, so a
  // semantically poisoned row cannot swap the caller/serving rails.
  if (r.credCaller !== callerCredId(r.holder.lifecycleUid, r.sessionId) || r.credServing !== servingCredId(r.endpoint, r.serving.instanceId, r.sessionId))
    throw new EpEnvelopeError("internal", `the session row ${key} names non-deterministic credential ids (caller "${r.credCaller}", serving "${r.credServing}"); a swapped/aliased id never authorizes (SPEC 13.6)`);
  return r as SessionLedgerRow;
}

/** A sessions-store handle that can read and CAS a row and cannot remove one. */
export type SessionRowStore = Pick<KV, "get" | "create" | "update">;

/** The real-KV {@link SessionLedger}: create-only CAS for the one-use `issuing` row,
 *  revision-pinned CAS for every transition, monotonic states enforced on the write path.
 *
 *  With `instanceId`, every key is the §13.6 INSTANCE-SCOPED shape
 *  (`session.<instanceId>.<sessionId>`) and a row must name that instance; without it, the older
 *  `session.<sessionId>`. The sweep binds one of these per key it walks, so the two shapes share
 *  ONE parser, one CAS discipline and one marker rule instead of a second adapter that could
 *  disagree with this one.
 *
 *  The handle is narrowed to {@link SessionRowStore}: a session row is never deleted (a deleted row
 *  takes both credential ids with it, §13.12), and a KV delete is a publish to the row's OWN subject
 *  with a `KV-Operation` header, so no subject grant can exclude it. The TYPE is what excludes it —
 *  no `delete` or `purge` call compiles against this handle. */
export function kvSessionLedger(kv: SessionRowStore, instanceId?: string): SessionLedger {
  const keyOf = (sessionId: string): string =>
    instanceId === undefined ? sessionLedgerKey(sessionId) : sessionLedgerKeyAt(instanceId, sessionId);
  const readEntry = async (sessionId: string) => {
    const key = keyOf(sessionId);
    const entry = await kv.get(key);
    if (!entry) return undefined;
    // A DEL/PURGE marker is CORRUPTION, never absence: session rows are terminal-state
    // authority, never deleted (SPEC 13.6/13.12). Collapsing a marker into "no session" would
    // let a deleted row's still-live serving credential silently survive a takeover
    // reconciliation ("nothing to reconcile") and every sweep.
    if (entry.operation !== "PUT")
      throw new EpEnvelopeError("failed-precondition", `the session row ${key} carries a ${entry.operation} marker; a session row is never deleted (corruption, not absence, SPEC 13.12)`);
    return { row: parseRow(entry.value, key, instanceId), revision: entry.revision };
  };
  return {
    async read(sessionId) {
      return (await readEntry(sessionId))?.row;
    },
    async createIssuing(row) {
      try {
        await kv.create(keyOf(row.sessionId), enc.encode(JSON.stringify(row)));
        return "created";
      } catch (e) {
        if (isCasLoss(e)) return "exists";
        throw new EpEnvelopeError("unavailable", `the issuing create for session ${row.sessionId} is ambiguous; redemption fails closed (SPEC 13.6): ${(e as Error)?.message ?? String(e)}`);
      }
    },
    async finalizeActive(sessionId) {
      const cur = await readEntry(sessionId);
      if (!cur || cur.row.state !== "issuing") return false;
      try {
        await kv.update(keyOf(sessionId), enc.encode(JSON.stringify({ ...cur.row, state: "active" })), cur.revision);
        return true;
      } catch (e) {
        if (isCasLoss(e)) return false; // a racing close/sweep/barrier won
        throw new EpEnvelopeError("unavailable", `the finalize CAS for session ${sessionId} is ambiguous; the redemption fails closed and the sweep collects (SPEC 13.6): ${(e as Error)?.message ?? String(e)}`);
      }
    },
    async transitionTerminal(sessionId, to) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const cur = await readEntry(sessionId);
        if (!cur) return false;
        if ((SESSION_TERMINAL_STATES as readonly string[]).includes(cur.row.state)) return false;
        assertSessionStateTransition(cur.row.state, to);
        try {
          await kv.update(keyOf(sessionId), enc.encode(JSON.stringify({ ...cur.row, state: to })), cur.revision);
          return true;
        } catch (e) {
          if (isCasLoss(e)) continue; // re-read: terminal now → false; still live → retry the pin
          throw new EpEnvelopeError("unavailable", `the terminal CAS for session ${sessionId} is ambiguous (SPEC 13.6): ${(e as Error)?.message ?? String(e)}`);
        }
      }
      throw new EpEnvelopeError("unavailable", `the terminal transition for session ${sessionId} kept losing its pin; retry (SPEC 13.6)`);
    },
    async markRevoked(sessionId, credentialId) {
      for (let attempt = 0; attempt < 3; attempt++) {
        const cur = await readEntry(sessionId);
        if (!cur) throw new EpEnvelopeError("failed-precondition", `no session row for ${sessionId}; a revocation mark needs its row (SPEC 13.6)`);
        const which = credentialId === cur.row.credCaller ? "caller" : credentialId === cur.row.credServing ? "serving" : undefined;
        if (which === undefined)
          throw new EpEnvelopeError("failed-precondition", `credential ${credentialId} is not named by session ${sessionId}; marks are by-name (SPEC 13.6)`);
        if (cur.row.revoked[which]) return;
        try {
          await kv.update(keyOf(sessionId), enc.encode(JSON.stringify({ ...cur.row, revoked: { ...cur.row.revoked, [which]: true } })), cur.revision);
          return;
        } catch (e) {
          if (isCasLoss(e)) continue;
          throw new EpEnvelopeError("unavailable", `the revocation mark for ${credentialId} is ambiguous; the sweep retries the unmarked id (SPEC 13.6): ${(e as Error)?.message ?? String(e)}`);
        }
      }
      throw new EpEnvelopeError("unavailable", `the revocation mark for ${credentialId} kept losing its pin; the sweep retries (SPEC 13.6)`);
    },
  };
}

// ---- the endpoint gate family (epgate.<endpoint>.<instanceId>, SPEC 13.1) -----------------------

// The endpoint-gate KEY GRAMMAR + row schema + boundary parser are the §13.1 endpoint STATE
// grammar, LIFTED to @cotal-ai/core (`lifecycle-state.ts`, alongside the `epcred` family) so the
// manager's endpoint-serve wiring and this session ledger share ONE encoder (fact H3; the manager
// cannot import this implementation package, AGENTS.md one-way deps). Imported above as
// `epgateKey` / `parseEndpointGate` / `EndpointGateRow`; re-exported here so the package surface is
// unchanged.
export { epgateKey } from "@cotal-ai/core";
export type { EndpointGateRow } from "@cotal-ai/core";

/** The DETERMINISTIC per-party credential ids: the caller under its holder lifecycle (the
 *  `cred.` family), the serving under its (endpoint, instanceId) (the `epcred.` family) — the
 *  id encodes the party and prefixes its own ledger key. */
const callerCredId = (holderUid: string, sessionId: string): string => `${holderUid}.${sessionId}.c`;
const servingCredId = (endpoint: string, instanceId: string, sessionId: string): string => `${endpointToken(endpoint)}.${instanceId}.${sessionId}.s`;

/** Route a deterministic session credential id to its NORMATIVE ledger row key: `.c` ids live
 *  under the holder's agent family (`cred.<lifecycleUid>.<sessionId>.c`), `.s` ids under the
 *  serving endpoint family (`epcred.<endpoint>.<instanceId>.<sessionId>.s`). */
function credLedgerKey(id: string): string {
  if (id.endsWith(".c")) return `cred.${id}`;
  if (id.endsWith(".s")) return `epcred.${id}`;
  throw new EpEnvelopeError("failed-precondition", `credential id ${JSON.stringify(id)} names neither session party (…​.c | …​.s); nothing routes (SPEC 13.6)`);
}

// `parseEndpointGate` is imported from @cotal-ai/core (the lifted endpoint STATE grammar, fact
// H3): the boundary parser is shared, never re-implemented here.

/** Write an endpoint gate. This is the D14 endpoint-registration stand-in for provisioning and
 *  smokes, NOT a production authority surface (production endpoint gates are written only by
 *  the registration/takeover machinery with revision-pinned CAS, never an unpinned `put`). It
 *  is deliberately NOT re-exported from the package index. */
export async function writeEndpointGate(kv: KV, endpoint: string, instanceId: string, gate: EndpointGateRow): Promise<void> {
  await kv.put(epgateKey(endpoint, instanceId), enc.encode(JSON.stringify(gate)));
}

/** The durable serve-issuance gate (§13.1) over the durable endpoint families — the real-KV
 *  implementation of core's `EpIssuanceGate` seam: core's serve mint (`mintCreds`, profile
 *  `endpoint-serve`) fences its release on the `epgate.<endpoint>.<instanceId>` key and stages
 *  its per-JWT row under `epcred.<endpoint>.<instanceId>.<credentialId>` — the SAME
 *  observe/stage/commit/revoke protocol the in-memory smoke seam models, over the real KV.
 *
 *  NOT YET WIRED to a production mint path (fact H3): today its only caller is the session-ledger
 *  smoke. Wiring the endpoint-family authority connection that mints serve credentials — with the
 *  matching `epgate.>`/`epcred.>` grants, the freeze/enumerate/revoke barrier half, and
 *  stale-credential reconnect denial — is the post-D14 daemon-composition slice; the standing
 *  writer/barrier connections carry neither `epgate.>` nor `epcred.>` today. This module provides
 *  the durable seam so that wiring is a composition, not a rewrite. It closes the recorded
 *  D13/D14 durable-KEY gate (the endpoint-qualified families are normative, SPEC 13.9/13.12).
 *
 *  Mapping to the NORMATIVE closed row schema (§13.1): the staged row's
 *  identity/lineage/state/exp become the CredentialLedgerRow (`lifecycleUid` is the endpoint
 *  instance's instanceId). Its gate-coordinate fields
 *  (generation/processEpoch/registrationRevision/nameAuthorityRevision) and the holder nkey
 *  (`credentialKey`) are NOT persisted on the row: the closed schema refuses unknown fields,
 *  the coordinates are pinned by the GATE key the commit CASes (one key, §13.1), and
 *  revocation/eviction route by credentialId/holderPrincipal, never nkey. `commit` is the
 *  pinned identical-bytes TOUCH at the observed revision — a barrier that moved the gate since
 *  observation makes the mint LOSE, the session adapter's exact discipline.
 *
 *  Consumes the BRANDED {@link SessionAuthStore} ({@link openSessionAuthStore}), never a raw
 *  `{kv, space}` pair: the space bond is constructed, not asserted, so a caller can never pair
 *  another bucket's KV with a desired space label and fence/stage against the wrong store. */
export function kvServeIssuanceGate(store: SessionAuthStore, args: { endpoint: string; instanceId: string }): EpIssuanceGate {
  // The mint-fence LOGIC (observe/stage/commit/revoke over the `epgate.`/`epcred.` families) is
  // lifted to core `serveIssuanceGateKv` (fact H3) so the manager's endpoint-serve wiring shares
  // ONE fence without importing this package. This adapter only unwraps the branded
  // `SessionAuthStore` to its (kv, space) — the space bond is constructed, not asserted, so a
  // caller can never pair another bucket's KV with a desired space label.
  assertStore(store);
  return serveIssuanceGateKv(store.kv, store.space, args);
}

/** Revoke ONE per-session credential by id against the AUTH store's normative credential-ledger
 *  row, marking it revoked (monotonic). A NEVER-STAGED id re-revokes successfully (idempotent — the
 *  refuse-and-collect path and the sweep's terminal-row retry both revoke ids whose stage may not
 *  have run); an existing row's marker/parse discipline stays loud.
 *
 *  Standalone because the two parties that revoke live in DIFFERENT stores: the credential rows are
 *  auth-store families (`cred.`, `epcred.`), while a session row sits in the dedicated sessions
 *  store. The §13.6 sweep drives session rows from that store and revokes through THIS seam, so
 *  both paths revoke by the same rule rather than through two implementations. */
export function sessionCredentialRevoker(store: SessionAuthStore, registry: LifecycleRegistry): SessionRedemptionHooks["revokeCredential"] {
  assertStore(store);
  registryStores(registry); // brand check: a hand-assembled registry never authorizes a revoke
  if (registry.space !== store.space)
    throw new EpEnvelopeError("failed-precondition", `the lifecycle registry is bonded to space "${registry.space}", not the auth store's "${store.space}"; cross-space authority never composes (SPEC 13.12)`);
  return async (id: string) => {
    const key = credLedgerKey(id);
    const entry = await store.kv.get(key);
    if (!entry) return; // a dead (never-staged) id re-revokes successfully
    if (key.startsWith("cred.")) await assertOrdinaryRegistryMutation(registry, { lifecycleUid: key.split(".")[1] });
    await markLedgerRowRevoked(store.kv, key);
  };
}

// ---- the authenticated close op ------------------------------------------------------------

/** The authenticated presenter of a close: one of the session's two parties (their identity
 *  established by the auth path's own context, §9/§10) or the operator. */
export type SessionCloser =
  | { kind: "holder"; id: string; lifecycleUid: string }
  | { kind: "serving"; endpoint: string; instanceId: string; epoch: number }
  | { kind: "operator" };

/**
 * The §13.6 authoritative close: verify party membership against the AUTHORITATIVE row (never
 * a caller projection), transition the row terminal, and revoke BOTH credentials by name, each
 * marked on success (the §13.6 sweep's terminal-row retry backstops any failure). Idempotent for
 * an already-terminal row (`transitioned: false`, the marks still retried).
 *
 * TWO STORES, because the two rows live in two buckets: the session row is in the dedicated
 * `cotal_sessions_<space>` store, and the credential rows it names are auth-store families
 * (`cred.`, `epcred.`). The LEDGER is built here from `stores.sessions` rather than accepted,
 * so a caller cannot hand a ledger bonded to the wrong bucket and close against a row that is
 * not the authority. `args.instanceId` is the serving instance whose subtree holds the row
 * (§13.6); absent names the bare `session.<sessionId>` key an earlier release wrote, which goes
 * with that key (AGTEC-9287). Whoever closes a session read it from a key that already carries
 * the instance, so this asks for nothing the caller has to invent.
 */
export async function closeSession(
  stores: { auth: SessionAuthStore; sessions: SessionRowStore },
  revokeCredential: SessionRedemptionHooks["revokeCredential"],
  args: { sessionId: string; instanceId?: string; closer: SessionCloser; to?: SessionTerminalState },
): Promise<{ transitioned: boolean; fullyRevoked: boolean }> {
  const store = stores.auth;
  assertStore(store);
  const ledger = kvSessionLedger(stores.sessions, args.instanceId);
  const hooks = { ledger, revokeCredential };
  const row = await ledger.read(args.sessionId);
  if (row === undefined)
    throw new EpEnvelopeError("not-found", `session ${args.sessionId} has no ledger row (SPEC 13.6)`);
  const c = args.closer;
  const member =
    c.kind === "operator" ||
    (c.kind === "holder" && c.id === row.holder.principal && c.lifecycleUid === row.holder.lifecycleUid) ||
    (c.kind === "serving" && c.endpoint === row.endpoint && c.instanceId === row.serving.instanceId && c.epoch === row.serving.epoch);
  if (!member)
    throw new EpEnvelopeError("permission-denied", `the presenter is not a party to session ${args.sessionId} (close is party- or operator-authenticated against the ledger row, SPEC 13.6)`);
  // A PARTY close (holder/serving) always produces `closed`; only the OPERATOR may name a
  // barrier-specific terminal reason (superseded/retired/expired). A party choosing a barrier
  // reason would let one side stamp a lifecycle-barrier outcome it does not own.
  const to: SessionTerminalState = c.kind === "operator" ? (args.to ?? "closed") : "closed";
  if (c.kind !== "operator" && args.to !== undefined && args.to !== "closed")
    throw new EpEnvelopeError("permission-denied", `a party close of session ${args.sessionId} produces only "closed"; a barrier-specific terminal reason is the operator's / the §13.1 barrier's (SPEC 13.6)`);
  const transitioned = await hooks.ledger.transitionTerminal(args.sessionId, to);
  // Containment: revoke both halves and report whether it COMPLETED. The row transition blocks
  // NEW release/connect, but a mint-time revocation is not verified live eviction (the §13.1
  // barrier's evictPrincipal step, named D13 wiring), so close never silently claims success.
  // CRITICAL race guard: an ABSENT credential row is left UNMARKED, not confirmed — a close
  // racing an in-flight redemption's stage (issuing → close → stage creates the deterministic
  // rows AFTER close) must not durably mark a half "collected" before its row exists, or the
  // sweep would skip the eventually-staged credential. Only a half whose row EXISTED and was
  // revoked is marked; every absent half is the sweep's retry backstop.
  const after = await hooks.ledger.read(args.sessionId);
  let fullyRevoked = true;
  if (after) {
    for (const [id, marked] of [[after.credCaller, after.revoked.caller], [after.credServing, after.revoked.serving]] as const) {
      if (marked) continue;
      try {
        const entry = await store.kv.get(credLedgerKey(id));
        if (!entry || entry.operation !== "PUT") { fullyRevoked = false; continue; } // absent: leave for the sweep, never mark
        await hooks.revokeCredential(id);
        await hooks.ledger.markRevoked(args.sessionId, id);
      } catch {
        fullyRevoked = false; // the unmarked id is the sweep's retry backstop; close reports incomplete
      }
    }
  } else {
    fullyRevoked = false;
  }
  return { transitioned, fullyRevoked };
}

