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
  epgateKey,
  serveIssuanceGateKv,
  type EndpointGateRow,
  parseSessionLedgerRow,
  servingRef,
  sessionLedgerKey,
  sessionLedgerKeyAt,
  assertSessionStateTransition,
  SESSION_TERMINAL_STATES,
  type SessionCredentialRef,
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

// The row's grammar is core's `parseSessionLedgerRow` (the one reader of a session row). This
// module used to carry its own, which derived both credential ids from the row's coordinates and
// so refused every row a manager has ever written: the serving digest comes from the minted
// credential and no reader can recompute it.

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
    return { row: parseSessionLedgerRow(entry.value, key, instanceId), revision: entry.revision };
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

// The route from a row to its two credential-ledger keys is core's (`callerRowKey`,
// `servingRowKey`), reached through the {@link SessionCredentialRef} every revoke is given. This
// module used to route from the ID ALONE, which cannot work for a serving id: the key needs the
// endpoint and the serving instance, and a `<sessionId>.s` id carries neither, so the key it
// produced named no row that exists.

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
  return async (ref: SessionCredentialRef) => {
    const entry = await store.kv.get(ref.key);
    if (!entry) return; // a dead (never-staged) id re-revokes successfully
    if (ref.key.startsWith("cred.")) await assertOrdinaryRegistryMutation(registry, { lifecycleUid: ref.key.split(".")[1] });
    await markLedgerRowRevoked(store.kv, ref.key);
  };
}

// ---- the authenticated close op ------------------------------------------------------------

/** The authenticated presenter of a close: the session's HOLDER (identity taken from a verified
 *  `session-caller` bearer, never from a request body) or the operator.
 *
 *  There is no serving closer. It rested on a `manager-caller` bearer proving the serving manager,
 *  and that bearer does not: SPEC.md:1692-1693 lets either the human or the managed-agent exchange
 *  mint it, and nothing checks that the requester IS the instance it names, so any principal of the
 *  owner could close a session it is no party to. The serving manager never needed the route: it
 *  moves its own rows terminal and revokes its own serving credential through its own ledger
 *  (`plane.ts:288-311`). */
export type SessionCloser =
  | { kind: "holder"; id: string; lifecycleUid: string }
  | { kind: "operator" };

/** The ONE refusal every unsuccessful close answers, whatever went wrong: an unknown session, a
 *  session this caller is no party to, coordinates that name another row, and a row whose stored
 *  bytes the parser refuses. Separate codes or messages would make the route an oracle a caller
 *  could walk to learn which sessions exist and who holds them. */
export const SESSION_CLOSE_REFUSAL = "no session with those coordinates is closable by this presenter (SPEC 13.6)";

/** {@link SESSION_CLOSE_REFUSAL} as the thrown envelope. Every throw of it happens before the row
 *  transition, so it carries `not-executed` (SPEC 13.3) and a route may answer it as such. A
 *  failure raised LATER must never be folded into this one: the close may have written by then,
 *  and the route tells the two apart by this exact message rather than by the code alone. */
function refuseClose(): EpEnvelopeError {
  return new EpEnvelopeError("permission-denied", SESSION_CLOSE_REFUSAL, undefined, "not-executed");
}

/**
 * The §13.6 authoritative close: verify party membership against the AUTHORITATIVE row (never
 * a caller projection), transition the row terminal, and revoke the SERVING credential by name,
 * marked on success (the §13.6 sweep's terminal-row retry backstops any failure). Idempotent for
 * an already-terminal row (`transitioned: false`, the mark still retried).
 *
 * **The CALLER half is not acted on, and `fullyRevoked` is about the serving half alone.** No
 * production writer stages a credential row at the caller id, so there is nothing at that key to
 * revoke and nothing for a later pass to retry. SPEC §13.6 still says both ids are revoked by
 * name; the amendment that records why the caller half has no row is held on AGTEC-9327, and
 * until it lands this function and the spec disagree on that one point.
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
  // A row the core parser refuses answers the SAME refusal as an absent one: no party check can
  // run on bytes that are not a row, and telling "unreadable" from "not yours" rebuilds the oracle
  // the fixed refusal removes. The expiry sweep's own rule for a refused row ends such a row
  // (`endRefusedRow` in session-store-sweep.ts); this route never writes it.
  let row: SessionLedgerRow | undefined;
  try {
    row = await ledger.read(args.sessionId);
  } catch {
    throw refuseClose();
  }
  if (row === undefined) throw refuseClose();
  const c = args.closer;
  const member =
    c.kind === "operator" ||
    (c.kind === "holder" && c.id === row.holder.principal && c.lifecycleUid === row.holder.lifecycleUid);
  if (!member) throw refuseClose();
  // A HOLDER close always produces `closed`; only the OPERATOR may name a barrier-specific
  // terminal reason (superseded/retired/expired). A party choosing a barrier reason would let one
  // side stamp a lifecycle-barrier outcome it does not own. The refusal is the fixed one: a holder
  // who learned which reasons the operator may name would learn nothing about the row, but one
  // message per rejected shape is one more string for a caller to tell cases apart by.
  const to: SessionTerminalState = c.kind === "operator" ? (args.to ?? "closed") : "closed";
  if (c.kind !== "operator" && args.to !== undefined && args.to !== "closed") throw refuseClose();
  const transitioned = await hooks.ledger.transitionTerminal(args.sessionId, to);
  // Containment: revoke the SERVING half and report whether it COMPLETED. The row transition
  // blocks NEW release/connect, but a mint-time revocation is not verified live eviction (the
  // §13.1 barrier's evictPrincipal step, named D13 wiring), so close never silently claims
  // success. CRITICAL race guard: an ABSENT credential row is left UNMARKED, not confirmed — a
  // close racing an in-flight redemption's stage (issuing → close → stage creates the
  // deterministic rows AFTER close) must not durably mark a half "collected" before its row
  // exists, or the sweep would skip the eventually-staged credential. Only a half whose row
  // EXISTED and was revoked is marked; an absent half is the sweep's retry backstop.
  //
  // The CALLER half is not acted on here and `fullyRevoked` says nothing about it: no production
  // writer stages a row at the caller id, the flag is not required for a row to be collected, and
  // the sweep does not set it either.
  //
  // The re-read is inside the try: between the first read and this one the row can become
  // unparseable, and the refusal that raises must not travel to a caller as a message of its own
  // when the transition above may already have landed.
  let after: SessionLedgerRow | undefined;
  try {
    after = await hooks.ledger.read(args.sessionId);
  } catch {
    return { transitioned, fullyRevoked: false };
  }
  // `fullyRevoked` reports the SERVING half, which is the only half this operation acts on.
  let fullyRevoked = true;
  if (!after) {
    fullyRevoked = false;
  } else if (!after.revoked.serving) {
    const ref = servingRef(after);
    try {
      const entry = await store.kv.get(ref.key);
      if (!entry || entry.operation !== "PUT") fullyRevoked = false; // absent: leave for the sweep, never mark
      else {
        await hooks.revokeCredential(ref);
        await hooks.ledger.markRevoked(args.sessionId, ref.id);
      }
    } catch {
      fullyRevoked = false; // the unmarked half is the sweep's retry backstop; close reports incomplete
    }
  }
  return { transitioned, fullyRevoked };
}

