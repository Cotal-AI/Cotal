/**
 * The bind of an endpoint the delivery daemon serves (A1, plan section 2): re-derive the serve grant,
 * prove a candidate credential against it, serve on the candidate, and report what is bound.
 *
 * The daemon holds no signer. The signer holder registers the instance and mints its serve credential
 * (`registerDaemonEndpoint` in `@cotal-ai/workspace`); this module never accepts a stored grant. It
 * rebuilds the grant itself:
 *
 *  1. a leader-served read of the instance's issuance gate, which must be `open` and name the
 *     persisted serve principal; its whole tuple `{state, generation, processEpoch,
 *     registrationRevision, nameAuthorityRevision, principal}` is pinned;
 *  2. `authorizeServeGrant` over a leader-served read of the `svc` spec, the built-in contract
 *     artifacts verified against the registered closure digest, and the fixed name authority
 *     `(endpoint, DEV_OWNER)`. Its `readProcessEpoch` is a second gate read that re-proves the WHOLE
 *     pinned tuple, so a freeze or a revision change at an unchanged epoch refuses;
 *  3. the spec revision the grant was verified at must equal the gate's `registrationRevision`.
 *
 * Then, before the candidate dials anything: its JWT must name the serve nkey, and its `pub.allow` and
 * `sub.allow` must be exactly the rows the derived grant implies plus its own inbox (claims equality),
 * so a wrong reply or epoch row never takes a request. Then it serves on the candidate's own
 * connection and awaits `EpServeHandle.bound()`, which rejects when the broker refused any of the
 * subscriptions it keeps. On any refusal the candidate's connection closes and the last-good one keeps
 * serving.
 *
 * A candidate has two connections. The one in the space's data account publishes replies. Requests come
 * only on the one in the space's request account, where the broker states who published each, and
 * `serveEndpoint` serves none whose stated publisher is not the caller it names (SPEC 13.2).
 *
 * Every handler runs under a serve generation. Each served connection gets its own generation when its
 * bind starts, and a generation stays live only while its connection serves under a held lease. A
 * handler captures its connection's generation at dispatch and re-checks it with
 * {@link ServeFence.check} before each effect and before its reply. A quiesce or lease loss ends every
 * live generation, so a request that spans one does nothing; a request on last-good while a candidate
 * binds keeps its generation and still gets its one reply.
 */
import type { JetStreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  ARTIFACTS_SERVE_DEADLINE_KEY, ARTIFACTS_SERVE_DEADLINE_MARGIN_SECONDS, accountFromCreds, authorizeServeGrant, credsClaims, credsFingerprint, dialerFor, drainAndClose, epAuthBucket, epgateKey,
  epServeGrantRows, EpEnvelopeError, epcredRowKey, credentialIdOf, idFromCreds, parseArtifactsServeDeadline, parseEndpointGate, parseLedgerRow, principalFromTags, principalKey, readSvcRecordLeader,
  recordSpecKey, RECORD_KINDS, requestAccountBrokerFault, requestReaderRows, serveEndpoint, standaloneConnectOpts, watchNativeConnection, DEV_OWNER,
  type ClusterDocument, type ContractClosureManifest, type EpCommandDef, type EpServeGrant,
  type EpServeHandle, type EndpointReply, type NativeConnectionBinding, type ServiceNameAuthority,
} from "@cotal-ai/core";

/** What a daemon-served endpoint brings to its bind: its name, its built-in contract, the handlers for
 *  its registered commands, and the store connections those handlers use. `defs` takes the serving
 *  connection's generation and the fence, so every handler can check them.
 *
 *  Store connections follow the serve candidate (E12): `stage` opens a candidate set from the store
 *  material without touching what serves now, and proves it (every stream the handlers need exists and
 *  is reachable on those connections). The binder installs the set only after the serve candidate is
 *  broker-confirmed, in the same synchronous step that publishes the bound generation, and discards it
 *  on any refusal, so last-good keeps its serve connection, its store connections AND its sweep scope.
 *  `defs` only builds handlers: it installs nothing, so a candidate refused after its handlers were
 *  built leaves last-good exactly as it was (E19). */
export interface DaemonServedEndpoint {
  beginWork?: () => () => void;
  endpoint: string;
  cluster: { document: ClusterDocument; rootDigest: string; manifest: ContractClosureManifest; closureDigest: string };
  /** `stillOurs` throws once this bind's lease or incarnation ended. A stage that writes calls it
   *  before each write. */
  stage?: (stillOurs: (step: string) => void) => Promise<StagedStores>;
  defs: (scope: ServeScope) => EpCommandDef[];
  dedicated?: { credential: () => Promise<string>; defs: (scope: ServeScope) => EpCommandDef[] };
  /** The connections the handlers hold, labelled for the native inventory. */
  nativeConnections?: () => { label: string; binding: NativeConnectionBinding }[];
  /** The serving generation background work (the sweep) writes under, or `undefined` before the first
   *  install. It moves only with an installed store set. */
  sweepGeneration?: () => number | undefined;
  /** Close the installed store connections. */
  close?: () => Promise<void>;
  stopWaiting?: (generation: number) => void;
  /** delivery-admin `artifactHolders`: what the endpoint's artifact index holds, from a fresh scan, and
   *  why its last stage was refused when it was. Read-only. Absent for an endpoint with no index. */
  holders?: () => Promise<unknown>;
  /** delivery-admin `artifactUsage`: how many bytes of files each owner keeps, from a fresh scan, and has
   *  begun to upload. `serves` is whether a bound generation serves now: a set can stay installed after its
   *  generation ended. Read-only. Absent for an endpoint with no index. */
  usage?: (serves: boolean) => Promise<unknown>;
  /** Fields this endpoint adds to a bound `serveState`, such as a direct store's failed daily proof. */
  serveExtras?: () => Record<string, unknown>;
  /** Whether every link this endpoint signs can end with its serving credential. `false` where the installed store cannot
   *  end one in time. Absent for an endpoint that signs none. */
  signedLinkDeadlines?: () => boolean;
}

/** A staged, proven set of store connections, not yet serving. */
export interface StagedStores {
  /** Make this set the one the handlers use, with `scope` the generation its background work (the
   *  sweep) writes under. SYNCHRONOUS, so the binder installs it in the same step that publishes the
   *  bound generation, with no await between the lease check and the installation (E19). Returns the
   *  retirement of the set it replaced, which the binder awaits after the transition. */
  install(scope: ServeScope): () => Promise<void>;
  /** Close this set without serving from it. */
  discard(): Promise<void>;
}

/** The pinned tuple of an `open` gate. */
interface GateTuple {
  deadlinePolicy?: true;
  generation: number;
  processEpoch: number;
  registrationRevision: number;
  nameAuthorityRevision: number;
  principal: string;
}

/** What a bound candidate reports through delivery-admin `serveState`. */
export interface ServeState {
  endpoint: string;
  instanceId: string;
  epoch: number;
  /** SHA-256 of the bound credential's JWT, hex: the `reloadCreds` fingerprint form. */
  credentialFingerprint: string;
  /** The operation id the adoption request that bound it carried. */
  adoptionOpId: string;
  expiresAt: number;
}

/** The serve generations and the lease flag every handler checks before an effect. */
export interface ServeFence {
  /** Throw `unavailable` unless `captured` is still a live generation and the daemon still holds its
   *  lease. Call before every store write, every page or byte returned, and the final reply. The
   *  refusal says `not-executed` by default; a handler that has already landed a write passes
   *  `unknown`, because a refusal after an effect must never claim nothing ran (SPEC 13.3). */
  check(captured: number, what: string, outcome?: "not-executed" | "unknown"): void;
}

/** A handler's view of its own connection's generation: the defs builder gets the generation of the
 *  connection it serves on, so a handler never captures another connection's. */
export interface ServeScope {
  generation: number;
  /** The unbroken hold of the lease it serves under. A new bind keeps it, and a lease that was away changes it. */
  incarnation: number;
  fence: ServeFence;
  expiresAt?: number;
  deadlineRequired?: true;
}

/** One served candidate: its connection, its handle, and what it proved. */
interface Served {
  generation: number;
  nc: NatsConnection;
  /** The connection its requests come on, in the request account. */
  requests: NatsConnection;
  dedicated?: NatsConnection;
  handle: EpServeHandle;
  native: { binding(): NativeConnectionBinding };
  state: ServeState;
  expiryTimer?: ReturnType<typeof setTimeout>;
  /** Whether a request of the space, its publisher stated, has reached it. */
  proof: { reached: boolean };
}

/** How long a bind serves before a request of the space has reached it. The signer holder sends one when the
 *  adoption is answered; without it nothing would tell a bind that no request can reach from one that nobody
 *  calls. */
const REACH_MS = 60_000;

/** A leader-served read of one gate, parsed; refuses absence and a DEL marker. */
async function readGateLeader(jsm: JetStreamManager, space: string, endpoint: string, instanceId: string): Promise<{ state: string } & GateTuple> {
  const bucket = epAuthBucket(space);
  const key = epgateKey(endpoint, instanceId);
  let m;
  try {
    m = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` });
  } catch (e) {
    if ((e as { code?: unknown }).code === 10037)
      throw new EpEnvelopeError("failed-precondition", `no issuance gate at ${key}; ${endpoint} is not registered for this instance`);
    throw new EpEnvelopeError("unavailable", `the issuance gate ${key} is unreadable (leader read): ${(e as Error)?.message ?? String(e)}`);
  }
  if (!m) throw new EpEnvelopeError("failed-precondition", `no issuance gate at ${key}`);
  if (m.header?.get("KV-Operation"))
    throw new EpEnvelopeError("failed-precondition", `the issuance gate ${key} carries a delete marker; a gate is never deleted`);
  const row = parseEndpointGate(m.data, key);
  return {
    state: row.state, generation: row.generation, processEpoch: row.processEpoch,
    registrationRevision: row.registrationRevision, nameAuthorityRevision: row.nameAuthorityRevision, principal: row.principal,
    ...(row.deadlinePolicy ? { deadlinePolicy: row.deadlinePolicy } : {}),
  };
}

/** The candidate must be the ACTIVE ledger row of this instance's family, issued to the persisted serve
 *  principal on the key it carries, so a JWT that merely carries the right principal tag never binds. A
 *  leader-served exact-key read, as for the gate. A row written before keys were recorded carries none;
 *  then the credential must be signed on the persisted serve key itself (SPEC 13.1). */
export async function assertActiveServeCredential(jsm: JetStreamManager, args: { space: string; endpoint: string; instanceId: string; creds: string; serveId: string }): Promise<void> {
  const { space, endpoint, instanceId, creds, serveId } = args;
  const bucket = epAuthBucket(space);
  const key = epcredRowKey(endpoint, instanceId, credentialIdOf(creds));
  let m;
  try {
    m = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` });
  } catch (e) {
    if ((e as { code?: unknown }).code === 10037)
      throw new EpEnvelopeError("permission-denied", `the ${endpoint} serve credential has no ledger row for ${instanceId}; it was not issued to this instance, so nothing binds`);
    throw new EpEnvelopeError("unavailable", `the ledger row ${key} is unreadable (leader read): ${(e as Error)?.message ?? String(e)}`);
  }
  if (!m || m.header?.get("KV-Operation"))
    throw new EpEnvelopeError("permission-denied", `the ${endpoint} serve credential's ledger row ${key} is absent or deleted; nothing binds`);
  const row = parseLedgerRow(m.data, key);
  const { sub, exp } = credsClaims(creds);
  if (!Number.isSafeInteger(exp) || exp !== row.exp || exp! * 1000 <= Date.now())
    throw new EpEnvelopeError("expired", `the ${endpoint} serve credential has no current ledger-matched expiry`);
  if (row.state !== "active")
    throw new EpEnvelopeError("permission-denied", `the ${endpoint} serve credential's ledger row is ${row.state}; nothing binds`);
  if (row.holderPrincipal !== principalKey(DEV_OWNER, serveId).key)
    throw new EpEnvelopeError("permission-denied", `the ${endpoint} serve credential's ledger row names ${row.holderPrincipal}, not the persisted serve principal; nothing binds`);
  if (row.credentialKey !== undefined ? row.credentialKey !== sub : sub !== serveId)
    throw new EpEnvelopeError("permission-denied", `the ${endpoint} serve credential's key does not match its ledger row; nothing binds`);
}

const sameTuple = (a: GateTuple, b: GateTuple): boolean =>
  a.generation === b.generation && a.processEpoch === b.processEpoch && a.registrationRevision === b.registrationRevision
  && a.nameAuthorityRevision === b.nameAuthorityRevision && a.principal === b.principal && a.deadlinePolicy === b.deadlinePolicy;

async function assertArtifactsBindingDeadline(jsm: JetStreamManager, space: string, policyRequired: boolean, marked: boolean, expiresAt: number): Promise<boolean | undefined> {
  const bucket = epAuthBucket(space);
  const row = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${ARTIFACTS_SERVE_DEADLINE_KEY}` });
  if (!row && !policyRequired) return undefined;
  if (!row || row.header?.get("KV-Operation"))
    throw new EpEnvelopeError("failed-precondition", "artifacts deadline policy is absent or deleted");
  const deadline = parseArtifactsServeDeadline(row.data);
  if (typeof deadline !== "number") return false;
  if (expiresAt > deadline - ARTIFACTS_SERVE_DEADLINE_MARGIN_SECONDS)
    throw new EpEnvelopeError("expired", "artifacts serving credential exceeds the stored deadline");
  if (!marked)
    throw new EpEnvelopeError("failed-precondition", "a deadline is stored for artifacts, and this registration is not marked for it; the next credential the host mints marks it");
  return true;
}

/** Re-derive the branded grant for `instanceId` from leader reads and the built-in contract. Refuses
 *  unless the gate is `open`, names `servePrincipal`, and holds the same whole tuple on both reads. */
export async function deriveDaemonServeGrant(
  jsm: JetStreamManager,
  args: { space: string; endpoint: DaemonServedEndpoint; instanceId: string; servePrincipal: string },
): Promise<EpServeGrant> {
  const { space, instanceId, servePrincipal } = args;
  const { endpoint, cluster } = args.endpoint;
  const first = await readGateLeader(jsm, space, endpoint, instanceId);
  if (first.state !== "open")
    throw new EpEnvelopeError("failed-precondition", `the issuance gate of ${endpoint}/${instanceId} is ${first.state}, not open; nothing binds`);
  if (first.principal !== servePrincipal)
    throw new EpEnvelopeError("permission-denied", `the issuance gate of ${endpoint}/${instanceId} names principal ${first.principal}, not this daemon's serve principal ${servePrincipal}`);
  const store = new Map<string, unknown>([[cluster.rootDigest, cluster.document], [cluster.closureDigest, cluster.manifest]]);
  const authority: ServiceNameAuthority = {
    authorize: (name, owner) => ({ authorized: name === endpoint && owner === DEV_OWNER, revision: 0 }),
  };
  // The spec read is leader-served and exact-key: the reader answers only the one key it is asked for.
  const specKey = recordSpecKey(RECORD_KINDS.svc, [endpoint, instanceId]);
  const reader = {
    get: async (key: string) => {
      if (key !== specKey) throw new EpEnvelopeError("internal", `the serve grant asked for ${key}, not the spec key ${specKey}`);
      const rec = await readSvcRecordLeader(jsm, space, key);
      if (!rec) return null;
      if ("deleted" in rec) return { operation: "DEL" as const, value: new Uint8Array(), revision: 0 };
      return { operation: "PUT" as const, value: new TextEncoder().encode(JSON.stringify(rec.value)), revision: rec.revision };
    },
  };
  const grant = await authorizeServeGrant(reader, {
    space, endpoint, instanceId, epoch: first.processEpoch, holder: { owner: DEV_OWNER }, authority,
    readClusterArtifact: (digest) => store.get(digest),
    readProcessEpoch: async () => {
      const second = await readGateLeader(jsm, space, endpoint, instanceId);
      if (second.state !== "open" || !sameTuple(first, second))
        throw new EpEnvelopeError("expired", `the issuance gate of ${endpoint}/${instanceId} changed between its two reads (state ${second.state}); nothing binds`);
      return second.processEpoch;
    },
  });
  if (grant.registrationRevision !== first.registrationRevision)
    throw new EpEnvelopeError("expired", `the ${endpoint} spec is at revision ${grant.registrationRevision} but the gate was committed at ${first.registrationRevision}; nothing binds`);
  if (grant.nameAuthorityRevision !== first.nameAuthorityRevision)
    throw new EpEnvelopeError("expired", `the ${endpoint} name authority is at revision ${grant.nameAuthorityRevision} but the gate pins ${first.nameAuthorityRevision}; nothing binds`);
  return grant;
}

const sorted = (rows: readonly string[] | undefined): string[] => [...(rows ?? [])].sort();

/** Claims equality: the candidate's JWT is under the persisted serve principal (`local.<serveId>`), is signed
 *  on its own key (the creds' seed matches its subject), and carries exactly the rows `grant` implies plus
 *  that key's own inbox. Runs before the candidate dials, so a wrong row never takes a request. A credential
 *  minted before each serve credential had its own key is signed on `serveId` itself, which passes too. */
export function assertServeCandidateClaims(creds: string, grant: EpServeGrant, serveId: string): void {
  const claims = credsClaims(creds);
  const key = claims.sub;
  if (key === undefined || idFromCreds(creds) !== key)
    throw new EpEnvelopeError("permission-denied", `the ${grant.endpoint} serve credential's seed does not match its subject ${key ?? "(none)"}`);
  const principal = principalFromTags(claims.nats?.tags);
  // A legacy credential signed on `serveId` itself carries no principal tag; one that carries a tag must name
  // the serve principal, whatever key it is signed on.
  if (principal !== principalKey(DEV_OWNER, serveId).key && !(principal == null && key === serveId))
    throw new EpEnvelopeError("permission-denied", `the ${grant.endpoint} serve credential is under ${principal ?? "no principal"}, not the persisted serve principal ${principalKey(DEV_OWNER, serveId).key}`);
  const ephemeralCommands = grant.commands.filter((cmd) => grant.surface[cmd].class === "ephemeral");
  if (grant.journalClass || grant.pools.length > 0)
    throw new EpEnvelopeError("failed-precondition", `${grant.endpoint} registers journal commands or pools; a delivery-served endpoint serves ephemeral commands only`);
  const rows = epServeGrantRows(grant.space, { endpoint: grant.endpoint, instanceId: grant.instanceId, epoch: grant.epoch, ephemeralCommands });
  const want = { pub: sorted(rows.pub), sub: sorted([...rows.sub, `_INBOX_${key}.>`]) };
  const got = { pub: sorted(claims.nats?.pub?.allow), sub: sorted(claims.nats?.sub?.allow) };
  const diff = (side: "pub" | "sub"): string | undefined => {
    const missing = want[side].filter((r) => !got[side].includes(r));
    const extra = got[side].filter((r) => !want[side].includes(r));
    return missing.length || extra.length ? `${side}: missing [${missing.join(", ")}], extra [${extra.join(", ")}]` : undefined;
  };
  const off = [diff("pub"), diff("sub")].filter((d): d is string => d !== undefined);
  if (off.length)
    throw new EpEnvelopeError("permission-denied", `the ${grant.endpoint} serve credential does not carry exactly the rows of the grant at epoch ${grant.epoch} (${off.join("; ")})`);
  if (claims.nats?.pub?.deny?.length || claims.nats?.sub?.deny?.length)
    throw new EpEnvelopeError("permission-denied", `the ${grant.endpoint} serve credential carries deny rows; a serve credential is allow-only`);
}

/** The request credential is of another account than the serve credential, reads exactly the requests of
 *  `grant`'s instance and publishes nothing. Checked before it dials. */
export function assertRequestReaderClaims(requestCreds: string, grant: EpServeGrant, dataAccount: string): void {
  const { nats } = credsClaims(requestCreds);
  const want = sorted(requestReaderRows(grant.space, grant)), got = sorted(nats?.sub?.allow);
  if (accountFromCreds(requestCreds) === dataAccount || want.join("\n") !== got.join("\n") || nats?.sub?.deny?.length
    || nats?.pub?.allow?.length || nats?.pub?.deny?.join() !== ">")
    throw new EpEnvelopeError("permission-denied", `the ${grant.endpoint} request credential does not read exactly this instance's requests in the space's request account; nothing binds`);
}

function assertDedicatedReaderClaims(creds: string, nativeCreds: string, grant: EpServeGrant, commands: EpCommandDef[]): void {
  const { nats } = credsClaims(creds);
  const expected = requestReaderRows(grant.space, { endpoint: grant.endpoint, instanceId: grant.instanceId,
    commands: commands.map(def => `live-${def.command}`), classOnly: true }).sort();
  const allowed = [...(nats?.sub?.allow ?? [])].sort();
  if (accountFromCreds(creds) !== accountFromCreds(nativeCreds) || allowed.join("\n") !== expected.join("\n") ||
      nats?.sub?.deny?.length || nats?.pub?.allow?.length || nats?.pub?.deny?.join() !== ">" || (nats && Object.hasOwn(nats, "resp")))
    throw new EpEnvelopeError("permission-denied", "the dedicated request credential must hold only the exact ingress subscriptions");
}

async function openDedicatedReader(options: DaemonServedEndpoint["dedicated"], scope: ServeScope, grant: EpServeGrant,
  nativeCreds: string, dial: (creds: string, what: string) => Promise<NatsConnection>) {
  const commands = options?.defs(scope);
  if (!options || !commands?.length) return undefined;
  const creds = await options.credential();
  assertDedicatedReaderClaims(creds, nativeCreds, grant, commands);
  return { nc: await dial(creds, "dedicated"), commands };
}

/** The binder for one delivery-served endpoint: holds last-good, binds candidates, answers `serveState`. */
export class DaemonEndpointBinder {
  private nextGeneration = 0;
  /** Generations whose connection may still act: last-good and a binding candidate. */
  private readonly live = new Map<number, number>();
  private served: Served | undefined;
  private unbound: string;
  /** The last bind's refusal, kept apart from {@link unbound}: set only when a bind under an unchanged
   *  incarnation was refused, cleared by any bind that serves. */
  private lastRefusal: string | undefined;
  private leaseHeld = true;
  /** Moves on every quiesce and close (E11). A bind captures it before its first await and refuses at
   *  every step once it moved, so a bind started under one lease never installs under the next. */
  private incarnation = 0;
  private closed = false;
  private binding: Promise<unknown> | undefined;
  private sawArtifactsDeadline = false;
  private readonly retiring = new Set<Promise<void>>();
  /** Requests refused since the last log line about them, and when the next line may come. */
  private refused = { count: 0, nextLogAt: 0 };

  constructor(private readonly opts: {
    space: string;
    servers: string;
    tls: boolean;
    endpoint: DaemonServedEndpoint;
    log: (line: string) => void;
    /** Ordered test barriers inside a bind: after the candidate is broker-confirmed (a throw here is a
     *  readiness refusal after the handlers were built), and after the transition while the
     *  predecessors retire. Absent in a running daemon. */
    hold?: (point: "bound" | "retiring") => Promise<void>;
  }) {
    this.unbound = `${opts.endpoint.endpoint}: no serve credential adopted yet`;
  }

  readonly fence: ServeFence = {
    check: (captured, what, outcome = "not-executed") => {
      if (!this.generationLive(captured))
        throw new EpEnvelopeError("unavailable", outcome === "not-executed"
          ? `${this.opts.endpoint.endpoint}: the serving generation moved before ${what}; nothing was done, retry`
          : `${this.opts.endpoint.endpoint}: the serving generation moved before ${what}; an earlier write of this request may have landed, retry`, undefined, outcome);
    },
  };

  private generationLive(generation: number): boolean {
    return this.leaseHeld && (this.live.get(generation) ?? 0) * 1000 > Date.now();
  }

  /** The reply gate for `generation`'s connection, run by the serve loop synchronously immediately
   *  before each publish (E18): once the generation ended, no reply it computed goes out, success or
   *  refusal. The replacement keeps `not-executed` only when the reply itself said nothing ran; a
   *  success or any other refusal may follow a landed write, so it says `unknown`. */
  private replyGate(generation: number): (reply: EndpointReply) => EndpointReply {
    return (reply) => {
      if (this.generationLive(generation)) return reply;
      const outcome = !reply.ok && reply.error?.outcome === "not-executed" ? "not-executed" : "unknown";
      return { v: 1, id: reply.id, ok: false, error: { code: "unavailable", outcome,
        message: `${this.opts.endpoint.endpoint}: the serving generation ended before the reply was sent; ${outcome === "not-executed" ? "nothing was done" : "an effect of this request may have landed"}, retry` } };
    };
  }

  /** Log requests that got no reply because the broker did not name their caller as the publisher: one line a minute at most. */
  private onRefused(command: string, reason: string): void {
    this.refused.count++;
    if (performance.now() < this.refused.nextLogAt) return;
    this.opts.log(`! ${this.opts.endpoint.endpoint}.${command}: a request was refused without a reply, ${reason} (${this.refused.count} since the last such line)`);
    this.refused = { count: 0, nextLogAt: performance.now() + 60_000 };
  }

  /** Bind a candidate credential. Resolves with the state it bound at; rejects and keeps last-good on
   *  any refusal. Binds run one at a time. `jsm` is the delivery connection's JetStream manager, handed
   *  over by the adoption: the gate and spec leader reads ride it. */
  adopt(args: { creds: string; requestCreds: string; instanceId: string; serveId: string; adoptionOpId: string; jsm: JetStreamManager }): Promise<ServeState> {
    // The incarnation this bind starts under. A quiesce or close moves it and records its own cause,
    // which is the truer one; only a refusal under the same incarnation replaces the unbound cause.
    const incarnation = this.incarnation;
    const run = (this.binding ?? Promise.resolve()).catch(() => undefined).then(() => this.bindCandidate(args)).catch((error: unknown) => {
      // Nothing serves: the refusal is why, for `serveState` and the operator reads. Last-good keeps its own.
      if (!this.served && !this.closed && this.incarnation === incarnation) {
        this.lastRefusal = (error as Error).message;
        this.unbound = `${this.opts.endpoint.endpoint}: the last bind was refused: ${this.lastRefusal}`;
      }
      throw error;
    });
    const settled: Promise<unknown> = run.catch(() => undefined).finally(() => { if (this.binding === settled) this.binding = undefined; });
    this.binding = settled;
    return run;
  }

  private async bindCandidate(args: { creds: string; requestCreds: string; instanceId: string; serveId: string; adoptionOpId: string; jsm: JetStreamManager }): Promise<ServeState> {
    const { endpoint } = this.opts.endpoint;
    // Captured BEFORE any await: every await below can span a quiesce and a rearm, and only a bind that
    // started under the incarnation that still holds may install.
    const incarnation = this.incarnation;
    const stillOurs = (step: string): void => {
      if (this.closed || !this.leaseHeld || this.incarnation !== incarnation)
        throw new EpEnvelopeError("unavailable", `${endpoint}: the daemon stopped serving its shard ${step}; nothing was bound`);
    };
    stillOurs("before the bind started");
    const servePrincipal = principalKey(DEV_OWNER, args.serveId).key;
    const grant = await deriveDaemonServeGrant(args.jsm, { space: this.opts.space, endpoint: this.opts.endpoint, instanceId: args.instanceId, servePrincipal });
    assertServeCandidateClaims(args.creds, grant, args.serveId);
    const dataAccount = accountFromCreds(args.creds);
    assertRequestReaderClaims(args.requestCreds, grant, dataAccount);
    await assertActiveServeCredential(args.jsm, { space: this.opts.space, endpoint, instanceId: args.instanceId, creds: args.creds, serveId: args.serveId });
    const expiresAt = credsClaims(args.creds).exp!;
    const readDeadline = async () => {
      if (endpoint !== "artifacts") return undefined;
      const marked = (await readGateLeader(args.jsm, this.opts.space, endpoint, args.instanceId)).deadlinePolicy === true;
      const bounded = await assertArtifactsBindingDeadline(args.jsm, this.opts.space, marked || this.sawArtifactsDeadline, marked, expiresAt);
      if (bounded !== undefined) this.sawArtifactsDeadline = true;
      return bounded;
    };
    const deadlineRequired = await readDeadline();
    stillOurs("while the grant was derived");
    // Stage the store candidates and prove them before anything dials the serve candidate. Nothing that
    // serves now is touched until the whole set is confirmed.
    const staged = await this.opts.endpoint.stage?.(stillOurs);
    let nc: NatsConnection | undefined, requests: NatsConnection | undefined, dedicated: NatsConnection | undefined;
    let handle: EpServeHandle | undefined;
    let installed = false;
    // The generation exists, and is live, before the candidate can take a request: a quiesce from here
    // on ends it.
    const generation = ++this.nextGeneration;
    const scope: ServeScope = { generation, incarnation, fence: this.fence, expiresAt, ...(deadlineRequired ? { deadlineRequired: true } : {}) };
    const proof = { reached: false };
    try {
      stillOurs("while the store candidates were proven");
      this.live.set(generation, expiresAt);
      const dial = (creds: string, what: string) => dialerFor(this.opts.servers)({
        servers: this.opts.servers,
        ...standaloneConnectOpts({ creds, tls: this.opts.tls }),
        name: `cotal-delivery-${endpoint}-${what}`,
        maxReconnectAttempts: -1,
      });
      nc = await dial(args.creds, "serve");
      stillOurs("while the serve candidate dialed");
      const opened = await dial(args.requestCreds, "requests").catch((e: unknown) => {
        throw new EpEnvelopeError("unavailable", `the broker did not let the request connection in (${(e as Error).message}); it may not know the space's request account yet`);
      });
      requests = opened;
      const fault = requestAccountBrokerFault(opened.info?.version);
      if (fault !== undefined) throw new EpEnvelopeError("failed-precondition", fault);
      stillOurs("while the request connection dialed");
      const live = await openDedicatedReader(this.opts.endpoint.dedicated, scope, grant, args.requestCreds, dial);
      dedicated = live?.nc;
      stillOurs("while the dedicated request connection dialed");
      const liveCommands = live?.commands.map(def => ({ ...def, handler: (ctx: Parameters<EpCommandDef["handler"]>[0]) => {
        if (!installed) throw new EpEnvelopeError("unavailable", "the dedicated file reader is not installed yet", undefined, "not-executed");
        return def.handler(ctx);
      } }));
      // A request the candidate takes before `bound()` settles is served by the same handlers, against
      // the last-good store connections until the commit below; its reply row was proven by the claims
      // check above.
      this.fence.check(generation, "the subscriptions are installed");
      handle = serveEndpoint(nc, this.opts.space, grant, this.opts.endpoint.defs(scope), { public: true }, {
        replyGate: this.replyGate(generation),
        beginWork: this.opts.endpoint.beginWork,
        requests: { nc: opened, dataAccount, onStated: () => { proof.reached = true; }, onRefused: (command, reason) => this.onRefused(command, reason) },
        ...(live && liveCommands ? { dedicated: { nc: live.nc, commands: liveCommands } } : {}),
      });
      await handle.bound();
      await this.opts.hold?.("bound");
      if (await readDeadline() !== deadlineRequired)
        throw new EpEnvelopeError("expired", "artifacts deadline policy changed during adoption");
      stillOurs("while the serve candidate bound");
      this.fence.check(generation, "the candidate is installed");
    } catch (error) {
      this.live.delete(generation);
      try { await handle?.stop(); } catch { /* the connections close below */ }
      for (const open of [dedicated, requests, nc]) if (open) try { await drainAndClose(open); } catch { /* already gone */ }
      try { await staged?.discard(); } catch { /* best effort: the staged set never served */ }
      this.opts.log(`! ${endpoint}: the candidate did not bind (${(error as Error).message}); ${this.served ? "the last-good serve and store connections stay, and serve while their credentials hold" : "the endpoint stays unbound"}`);
      throw error;
    }
    const state: ServeState = {
      endpoint, instanceId: args.instanceId, epoch: grant.epoch,
      credentialFingerprint: credsFingerprint(args.creds), adoptionOpId: args.adoptionOpId, expiresAt,
    };
    // ONE synchronous transition (E19): the lease and generation were proven just above with no await
    // since, and the store set, the sweep scope and the bound generation are published together. The
    // retirement of what served before is under way from here, so a quiesce or a close that comes at any
    // point after it ends this generation too and waits for the one before it.
    const retireStores = staged?.install(scope);
    installed = true;
    const previous = this.served;
    const bound: Served = { generation, nc, requests, dedicated, handle, native: watchNativeConnection(nc, `delivery ${endpoint} serve connection`), state, proof };
    this.served = bound;
    bound.expiryTimer = setTimeout(() => this.end(bound, "its serving deadline passed"), Math.max(0, expiresAt * 1000 - Date.now()));
    bound.expiryTimer.unref();
    void this.retire(previous, retireStores);
    // It takes both connections to serve: without the one no request arrives, without the other no reply leaves.
    for (const [what, open] of [["serve", nc], ["request", requests], ["dedicated request", dedicated]] as const)
      if (open) void open.closed().then((e) => this.end(bound, `its ${what} connection is closed for good${e instanceof Error ? ` (${e.message})` : ""}`));
    setTimeout(() => { if (!proof.reached) this.end(bound, `no request of the space reached it within ${REACH_MS / 1000} seconds of its bind`); }, REACH_MS).unref();
    this.unbound = "";
    this.lastRefusal = undefined;
    // Answered once the bind before it takes no more requests. A call that one still runs may take longer.
    await previous?.requests.closed();
    await previous?.dedicated?.closed();
    await this.opts.hold?.("retiring");
    // A quiesce or a lost connection during those awaits ended this generation: what it bound is not serving now.
    if (this.served !== bound)
      throw new EpEnvelopeError("unavailable", `nothing is bound, it ended while the bind retired its predecessor: ${this.unbound}`);
    this.opts.log(`✓ ${endpoint}: bound at epoch ${grant.epoch} (instance ${args.instanceId})`);
    return state;
  }

  /** Retire what served before, then the `stores` it leaves. Its request connection goes first, so it takes no
   *  more; `stop()` then awaits its in-flight handlers, which answer on the other connection and keep their
   *  generation until then unless it has ended; nothing it took is left half-done. The stores go once no handler
   *  of an earlier bind runs either, so none loses its store under it. */
  private retire(served: Served | undefined, stores?: () => Promise<void>): Promise<void> {
    const earlier = this.retired();
    const done = (async () => {
      if (served) {
        this.opts.endpoint.stopWaiting?.(served.generation);
        clearTimeout(served.expiryTimer);
        if (served.dedicated) try { await drainAndClose(served.dedicated, 5_000); } catch { /* already gone */ }
        try { await drainAndClose(served.requests, 5_000); } catch { /* already gone */ }
        try { await served.handle.stop(); } catch { /* its connection closes below */ }
        this.live.delete(served.generation);
        try { await drainAndClose(served.nc); } catch { /* already gone */ }
      }
      await earlier;
      try { await stores?.(); } catch { /* a superseded store connection that will not drain is already replaced */ }
    })();
    this.retiring.add(done);
    return done.finally(() => this.retiring.delete(done));
  }

  /** Every retirement under way is over. */
  private async retired(): Promise<void> {
    await Promise.all(this.retiring);
  }

  /** Stop serving `served` and say why, unless something else serves by now or nothing does. Its generation ends
   *  first, so nothing it still runs writes after it is reported unbound. The next adoption binds again. */
  private end(served: Served, why: string): void {
    if (this.served !== served) return;
    this.served = undefined;
    this.live.delete(served.generation);
    void served.requests.close().catch(() => {});
    void served.dedicated?.close().catch(() => {});
    this.unbound = `${this.opts.endpoint.endpoint}: ${why}; it is served again after the next registration or renewal that succeeds`;
    this.opts.log(`! ${this.unbound}`);
    void this.retire(served);
  }

  /** `serveState`: what is bound now, or why nothing is. */
  serveState(): ({ bound: true; state: ServeState & Record<string, unknown> } | { bound: false; cause: string }) & { signedLinkDeadlines?: boolean } {
    if (this.served && !this.generationLive(this.served.generation)) this.end(this.served, "its serving deadline passed");
    const bounded = this.opts.endpoint.signedLinkDeadlines?.(), features = bounded === undefined ? {} : { signedLinkDeadlines: bounded };
    return this.served ? { ...features, bound: true, state: { ...this.served.state, reached: this.served.proof.reached, ...(this.opts.endpoint.serveExtras?.() ?? {}) } }
      : { ...features, bound: false, cause: this.unbound };
  }

  /** Whether the endpoint's background work runs under the generation that serves now: `false` when
   *  a sweep would be fenced out while the endpoint still answers (E19). `undefined` when unbound. */
  sweepCurrent(): boolean | undefined {
    if (!this.served) return undefined;
    return this.opts.endpoint.sweepGeneration?.() === this.served.generation;
  }

  /** Lease lost or quiesced: move the generation, stop serving, keep nothing bound. A later adoption
   *  binds again once the lease is proven. */
  async quiesce(cause: string): Promise<void> {
    this.leaseHeld = false;
    this.incarnation++;
    this.live.clear();
    const served = this.served;
    this.served = undefined;
    this.unbound = `${this.opts.endpoint.endpoint}: ${cause}`;
    void this.retire(served);
    await this.retired();
  }

  /** Whether this binder still holds the lease (a quiesce clears it, a proven lease sets it again). */
  leaseIsHeld(): boolean {
    return !this.closed && this.leaseHeld;
  }

  /** The endpoint's own `holders` or `usage`, or a refusal for an endpoint that keeps no index. While nothing
   *  serves because the last bind was refused, `holders` carries the reason. */
  async indexRead(read: "holders" | "usage"): Promise<unknown> {
    const h = this.opts.endpoint[read];
    if (h === undefined) throw new Error(`${this.opts.endpoint.endpoint} keeps no artifact index`);
    const answer = await h(this.served !== undefined) as Record<string, unknown>;
    return read === "usage" || this.served || this.lastRefusal === undefined ? answer : { ...answer, refused: this.lastRefusal };
  }

  /** The lease is proven again. Nothing rebinds by itself: the signer holder's next adoption does. */
  leaseRegained(): void {
    if (!this.closed) this.leaseHeld = true;
  }

  /** The serve connection and the handlers' own connections, for the native inventory of the data account.
   *  The request connection is not of that account. It throws while a bind is under way and while an
   *  earlier one retires: each has connections open that nothing here names. */
  nativeConnections(): { label: string; binding: NativeConnectionBinding }[] {
    const { endpoint } = this.opts.endpoint;
    const unsettled = this.retiring.size ? "an earlier bind is still retiring" : this.binding ? "a bind is under way" : undefined;
    if (unsettled) throw new Error(`delivery connection inventory is unsettled: ${endpoint}: ${unsettled}`);
    return [
      ...(this.served ? [{ label: `${endpoint}-serve`, binding: this.served.native.binding() }] : []),
      ...(this.opts.endpoint.nativeConnections?.() ?? []),
    ];
  }

  /** Stop for good: a bind in flight refuses at its next step and is waited for, so nothing it dialed
   *  outlives the close; then the store connections close. */
  async close(): Promise<void> {
    this.closed = true;
    await this.quiesce("the daemon is stopping");
    await this.binding;
    await this.opts.endpoint.close?.();
  }
}
