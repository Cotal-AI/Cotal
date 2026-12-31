/**
 * The `artifacts` endpoint as the delivery daemon serves it (artifact plane 5.1): `list` here, and the
 * put, fetch, confirm, pin, share and unshare commands from `artifact-verbs.ts`.
 *
 * Connections (plan section 1). The serve connection is pure rails (`endpoint-bind.ts`). The handlers
 * use two more, each on its own daemon-only credential the signer holder minted:
 *  - `artifact-data`: point reads and writes of index rows by validated key, and the artifact store's
 *    reads and writes. Unused by `list`; opened here so a bind proves it authenticates;
 *  - `artifact-sweeper`: completeness-proven scans of the index buckets (an ordered consumer on the
 *    primary, leader-served), and the artifact store's removals and inventory. `list` pages one
 *    channel with it.
 * Both reach the index only through `artifact-index-rows.ts`: every row is tagged under a key the space's
 * secret store holds, and a value without a valid tag authorizes nothing.
 *
 * The bytes sit in the artifact store this endpoint is built with: the daemon resolved it from the
 * space's binding before it dialed anything, and the endpoint opens it over these two connections.
 * The live read ACL rides the daemon's own delivery connection, which holds the ACL KV read.
 *
 * Caller fence (S5): the subject caller's lifecycle token must be the one the live ACL row for its
 * alias names; anything else is the collapsed refusal. Read gate (S7, `readHistory`'s rule): the
 * channel must be in BOTH the live `allowSubscribe` and the mint-time ceiling. The gate runs before
 * any index read, and every refusal before an effect says `not-executed`.
 */
import { randomBytes } from "node:crypto";
import { jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import {
  AmbiguousAclAlias, ARTIFACTS_COMMANDS, ARTIFACTS_CONTRACTS, ARTIFACTS_ENDPOINT, ARTIFACTS_LIST_COMMAND, ARTIFACTS_LIST_PAGE_LIMIT,
  ARTIFACTS_CONFIRM_ATTACH_COMMAND, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND, ARTIFACTS_PIN_COMMAND,
  ARTIFACTS_SHARE_COMMAND, ARTIFACTS_UNSHARE_COMMAND,
  ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND, type EpCommandDef,
  artifactIndexStreamNames,
  artifactsClusterArtifacts, assertLifecycleToken, channelInAllow, dialerFor, drainAndClose,
  DEV_OWNER, EpEnvelopeError, principalKey, standaloneConnectOpts, watchNativeConnection,
  type ArtifactsListInput, type ArtifactsListOutput, type ArtifactsListRow, type EpCaller, type EpServeContext,
  type ArtifactStore, type ArtifactStoreSpace, type NativeConnectionBinding,
} from "@cotal-ai/core";
import {
  ARTIFACT_DATA_CREDS_KIND, ARTIFACT_SWEEPER_CREDS_KIND, artifactIndexKey, daemonEndpointKey, readArtifactIndexKey, readArtifactStorageLimits, readDirectMaterialSnapshot, snapshotMaterialReader, snapshotProofMismatch,
  type ArtifactStoreResidueRecord,
} from "@cotal-ai/workspace";
import { attachmentKeyDigest, channelAttachmentsFilter, concreteChannel } from "./artifact-keys.js";
import { ArtifactIndex } from "./artifact-index.js";
import { IndexSeal, IndexTails, openIndex, type IndexRows, type IndexSet } from "./artifact-index-rows.js";
import { ownedGeneration } from "./artifact-direct.js";
import type { DirectIndex, GenerationRow } from "./artifact-direct-index.js";
import { DirectObjects } from "./artifact-direct-objects.js";
import { ArtifactVerbs, DigestLocks, fenceCallerWith, fenceRefusals, lifecycleWith, nativeArtifactBeforeReply } from "./artifact-verbs.js";
import { readChatEntryForConfirm } from "./artifact-chat-read.js";
import { startSweeps, transferOver, UnheldUploads } from "./artifact-sweep.js";
import type { DaemonServedEndpoint, ServeScope, StagedStores } from "./endpoint-bind.js";
import type { ArtifactGrantReader, ServedEndpointContext } from "./served-endpoints.js";
import { checkArtifactGrant, fileSharerGrantReader } from "./artifact-grant.js";
import { liveArtifactCheck, liveArtifactDefinition, type LiveArtifactIngress } from "./live-artifact-ingress.js";
import { attachDirect, directDepsOf, directInstalled, directSweepFor, type DirectState } from "./artifact-direct-wire.js";
import { holdersOf, readIndex, type BoundStore } from "./artifact-holders.js";
import { StorageAdmission, usageRows, type Begun } from "./artifact-usage.js";
import { checkOwnership, finishPending, pendingTakeover, restoreMarker, StoreChangeRefused, takeOver, type StoreChangeContext } from "./artifact-store-change.js";

/** How often the lease holder sweeps. The lifetimes it enforces are hours and days long. */
const ARTIFACT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;

/** The largest `list` reply this handler builds. The broker's own payload limit still applies. */
const LIST_REPLY_CEILING = 512 * 1024;

/** One store connection opened from the store material: re-dialed only when the credential changed. */
interface StoreConn {
  creds: string;
  nc: NatsConnection;
  native: { binding(): NativeConnectionBinding };
}

/** A refusal before any effect. */
const notExecuted = (code: "permission-denied" | "bad-request" | "unavailable" | "failed-precondition", message: string): EpEnvelopeError =>
  new EpEnvelopeError(code, message, undefined, "not-executed");

/** The caller fence (S5) and the read gate for one channel (S7). Collapsed: a caller learns only that
 *  it may not read the channel, never which half failed. */
export async function assertMayReadChannel(
  delivery: ServedEndpointContext["delivery"],
  caller: EpCaller,
  channel: string,
  command: string,
): Promise<void> {
  const refused = notExecuted("permission-denied", `${command}: not authorized for that channel`);
  let uid: string;
  try { uid = assertLifecycleToken(caller.uid, "lifecycleUid"); } catch { throw refused; }
  let acl: Awaited<ReturnType<typeof delivery.aclForAlias>>;
  try {
    acl = await delivery.aclForAlias(principalKey(caller.owner, caller.actor).key);
  } catch (e) {
    if (e instanceof AmbiguousAclAlias)
      throw notExecuted("failed-precondition", `${command}: two live lifecycles hold your alias; an operator must retire one`);
    throw notExecuted("unavailable", `${command}: the read ACL is unreadable right now; retry`);
  }
  if (acl === undefined || acl.lifecycleUid !== uid) throw refused;
  if (!channelInAllow(acl.allowSubscribe, channel) || !channelInAllow(acl.issuedAllowSubscribe, channel)) throw refused;
}

/** Parse one attachment row into a `list` row; a row that does not parse, is not attached, or is
 *  unpinned and past its expiry at `now` is skipped, never listed. */
function listRow(digest: string, raw: unknown, now: number): ArtifactsListRow | undefined {
  const r = raw as Record<string, unknown> | null;
  if (r === null || typeof r !== "object" || r.state !== "attached") return undefined;
  const int = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  if (typeof r.name !== "string" || typeof r.mediaType !== "string" || !int(r.size) || !int(r.createdAt) || typeof r.pinned !== "boolean")
    return undefined;
  if (!r.pinned && (!int(r.expiresAt) || (r.expiresAt as number) <= now)) return undefined;
  return {
    digest, name: r.name, mediaType: r.mediaType, size: r.size, attachedAt: r.createdAt, pinned: r.pinned,
    ...(r.pinned ? {} : { expiresAt: r.expiresAt as number }),
  };
}

/** One of the endpoint's own connections, from the credential in the store. */
async function openStoreConn(ctx: ServedEndpointContext, label: "artifact-data" | "artifact-sweeper", kind: string): Promise<StoreConn> {
  const creds = await ctx.store.get(daemonEndpointKey(ctx.space, ARTIFACTS_ENDPOINT, kind));
  if (creds === undefined) throw new Error(`${ARTIFACTS_ENDPOINT}: no ${label} credential in the store; the signer holder has not minted it`);
  const nc = await dialerFor(ctx.servers)({
    servers: ctx.servers, ...standaloneConnectOpts({ creds, tls: ctx.tls }), name: `cotal-delivery-${label}`, maxReconnectAttempts: -1,
  });
  return { creds, nc, native: watchNativeConnection(nc, `delivery ${label} connection`) };
}

/** The index on both connections, and what a store change needs of it. Rows are tagged for the store bound
 *  now: a direct store by the location its material names, any other by name. */
async function openIndexPair(ctx: ServedEndpointContext, store: ArtifactStore, bound: BoundStore, data: NatsConnection, sweeper: NatsConnection, tails: IndexTails, stillOurs: (step: string) => void) {
  stillOurs("before the artifact index key");
  const indexKey = await artifactIndexKey(ctx.store, ctx.space);
  const indexOn = (nc: NatsConnection, of: string) => openIndex(nc, ctx.space, new IndexSeal(ctx.space, indexKey, of), tails);
  const owner = bound.direct ? bound.configId : store.name;
  const dataKv = await indexOn(data, owner);
  const sweepKv = await indexOn(sweeper, owner);
  const change: StoreChangeContext = {
    space: ctx.space, bound, kv: sweepKv, writable: (of) => indexOn(data, of), store: ctx.store,
    now: () => Date.now(), log: ctx.log, stillOurs,
  };
  return { dataKv, sweepKv, change };
}

/** Close a set that has stopped serving: its store space, once a sweep pass that began on it has finished, and
 *  the connections that the set in its place does not reuse. */
async function retireSet(old: StoreSet | undefined, next: StoreSet | undefined, sweepSettled: () => Promise<void>): Promise<void> {
  await sweepSettled();
  closeObjects(old?.objects);
  for (const conn of old === undefined ? [] : [old.data, old.sweeper])
    if (conn !== next?.data && conn !== next?.sweeper) await drainAndClose(conn.nc).catch(() => {});
}

/** Build the `artifacts` served endpoint over its store material, with the artifact store the daemon
 *  resolved for this space. The store is required: this factory selects none. */
export function artifactsServedEndpoint(ctx: ServedEndpointContext, store: ArtifactStore, live?: LiveArtifactIngress, readWork?: import("@cotal-ai/core").ReadRulesWork): DaemonServedEndpoint {
  if (live && (live.space !== ctx.space || typeof live.credential !== "function" || typeof live.serverIdFor !== "function" ||
      typeof live.authority?.resolveLiveRightsCaller !== "function" || typeof live.readAccess !== "function"))
    throw new Error("the dedicated file ingress needs complete authority for this space");
  /** The installed set: what the handlers read and write now. Replaced only by a committed stage. */
  let installed: StoreSet | undefined;
  const locks = new DigestLocks();
  /** Where this endpoint's writes left each index stream, for both of its store connections. */
  const tails = new IndexTails();
  /** The direct path's endpoint-wide state: its charges outlive every serving generation. */
  const direct: DirectState = { charges: undefined, proofFailedFor: undefined, restored: false };
  const begun = (): Begun => {
    const sums = new Map<string, number>();
    verbs.staging.addTo(sums);
    direct.charges?.addTo(sums);
    return sums;
  };
  const admission = new StorageAdmission({
    limits: () => readArtifactStorageLimits(ctx.store, ctx.space),
    possess: () => installed?.sweepKv.possess,
    begun,
    log: ctx.log,
  });
  const verbs: ArtifactVerbs = new ArtifactVerbs({
    space: ctx.space,
    admit: (caller, digest, size, begin) => admission.admit(caller, digest, size, begin),
    stores: () => installed,
    scan: () => installed?.sweepKv.attach,
    fenceCaller: (caller, command) => fenceCallerWith(
      (p) => ctx.delivery.aclForAlias(p, command === "unshare" ? { withoutRules: true } : undefined), caller, command),
    liveLifecycle: (peer, command) => lifecycleWith((p) => ctx.delivery.aclForAlias(p), peer, command),
    mayReadChannel: (caller, channel, command) => assertMayReadChannel(ctx.delivery, caller, channel, command),
    authorizeChannelRead: ctx.authorizeChannelRead,
    readChatEntry: (seq) => readChatEntryForConfirm(ctx.deliveryJsm(), ctx.space, seq),
    locks,
    direct: () => directDepsOf(installed, direct),
    readWork,
  });
  /** The scope of the bound generation the installed set was installed with: the sweep writes under
   *  its fence, so a quiesce or a lost lease ends every sweep write until the next bind. Set only by
   *  `install`, together with the set, never by `defs` (E19). */
  let sweepScope: ServeScope | undefined;
  const unheld = new UnheldUploads();
  const stopSweeps = startSweeps({
    intervalMs: ARTIFACT_SWEEP_INTERVAL_MS, log: ctx.log,
    current: () => {
      const set = installed, scope = sweepScope;
      if (set === undefined || scope === undefined) return undefined;
      return {
        space: ctx.space, objects: set.objects, kv: set.sweepKv, locks, holdsUpload: (id: string) => verbs.staging.holds(id), unheld: unheld.under(scope.incarnation),
        fence: (what: string) => scope.fence.check(scope.generation, what),
        emit: (event) => ctx.log(`${event.event} ${JSON.stringify(event)}`), over: transferOver(ctx.delivery, ctx.log), dropUploads: (over) => verbs.staging.dropOver(over),
        ...directSweepFor(set, direct, (what: string) => scope.fence.check(scope.generation, what), ctx.log),
      };
    },
  });

  /** Open a candidate set from the store material and prove it, without touching the installed set
   *  (E12, E13). The proof is one STREAM.INFO per index stream the handlers need, each on the
   *  credential that will use it, and the artifact store's own proof, in this order: the three index
   *  buckets on `artifact-data`, then the store (for `jetstream`, the object stream on `artifact-data`),
   *  then the three index buckets on `artifact-sweeper`. A missing stream or an under-granted
   *  credential refuses here, before the serve candidate dials. A credential that has not changed
   *  reuses its live connection. */
  const stage = async (stillOurs: (step: string) => void = () => {}): Promise<StagedStores> => {
    const opened: NatsConnection[] = [];
    // The candidate's store space: closed with the candidate when it does not install, and with the set
    // it belongs to when that set is replaced or the endpoint closes.
    let candidate: ArtifactStoreSpace | undefined;
    const reuseOrOpen = async (slot: "data" | "sweeper", label: "artifact-data" | "artifact-sweeper", kind: string): Promise<StoreConn> => {
      const current = installed?.[slot];
      const stored = await ctx.store.get(daemonEndpointKey(ctx.space, ARTIFACTS_ENDPOINT, kind));
      if (current !== undefined && stored === current.creds) return current;
      const next = await openStoreConn(ctx, label, kind);
      opened.push(next.nc);
      return next;
    };
    try {
      const data = await reuseOrOpen("data", "artifact-data", ARTIFACT_DATA_CREDS_KIND);
      const sweeper = await reuseOrOpen("sweeper", "artifact-sweeper", ARTIFACT_SWEEPER_CREDS_KIND);
      const { material, bound } = await stageMaterial(store, ctx);
      const objects = openStore(store, ctx.space, data.nc, sweeper.nc, material);
      candidate = objects;
      await proveStreams(data.nc, artifactIndexStreamNames(ctx.space), "artifact-data");
      const { dataKv, sweepKv, change } = await openIndexPair(ctx, store, bound, data.nc, sweeper.nc, tails, stillOurs);
      const ownership = await judgeOwnership(change, installed === undefined);
      await objects.prove((what) => stillOurs(`before ${what} of the store's bind proof`));
      await proveStreams(sweeper.nc, artifactIndexStreamNames(ctx.space), "artifact-sweeper");
      // After the proofs, before anything reads the old marker: the left store's rows go.
      if (ownership.kind === "finish") await finishPending(change, ownership.record);
      else if (ownership.kind === "take-over") await takeOver(change);
      const set: StoreSet = { data, sweeper, sweepKv, index: new ArtifactIndex(dataKv), objects };
      await attachDirect(set, dataKv, direct, ownership.kind === "serve" ? ownership.marker : undefined);
      return {
        install: (scope) => {
          const previous = installed;
          installed = set;
          directInstalled(set, direct, ctx.log);
          sweepScope = scope;
          // The binder calls this after the predecessor's handlers drained.
          return () => retireSet(previous, set, stopSweeps.settled);
        },
        discard: async () => {
          closeObjects(objects);
          for (const nc of opened) await drainAndClose(nc).catch(() => {});
        },
      };
    } catch (e) {
      closeObjects(candidate);
      for (const nc of opened) await drainAndClose(nc).catch(() => {});
      if (e instanceof StoreChangeRefused) throw new Error(`${ARTIFACTS_ENDPOINT}: ${e.message}`);
      throw new Error(`${ARTIFACTS_ENDPOINT}: the store credentials do not prove: ${(e as Error).message}${store.direct === true ? "; bind the store again if the material is wrong" : ""}`);
    }
  };

  const readServedIndex = <T extends object>(read: (kv: IndexSet) => Promise<T>) =>
    indexAnswer(ctx, store, installed?.sweepKv, () => openStoreConn(ctx, "artifact-sweeper", ARTIFACT_SWEEPER_CREDS_KIND), read);
  const list = listHandler(ctx, () => installed?.sweepKv.attach, () => directDepsOf(installed, direct)?.index, readWork !== undefined);

  return {
    endpoint: ARTIFACTS_ENDPOINT,
    ...(readWork ? { beginWork: () => readWork.begin() } : {}),
    cluster: artifactsClusterArtifacts(),
    stage,
    holders: () => readServedIndex(async (kv) => holdersOf(await readIndex(kv), Date.now())),
    usage: async (serves) => {
      const serving = serves && installed !== undefined;
      const answer = await readServedIndex(async (kv) => ({ owners: await usageRows(serving ? await admission.begun() : undefined, kv.possess) }));
      return { owners: answer.owners, serving: serving ? answer.serving : null };
    },
    serveExtras: () => proofFailedOf(store, installed?.objects, direct),
    signedLinkDeadlines: () => supportsSignedLinkDeadlines(installed),
    defs: (scope) => artifactsCommandDefs(scope, verbs, list, ctx),
    ...(live ? { dedicated: dedicatedArtifacts(live, verbs, list) } : {}),
    nativeConnections: () => [
      ...(installed ? [{ label: "artifact-data", binding: installed.data.native.binding() }] : []),
      ...(installed ? [{ label: "artifact-sweeper", binding: installed.sweeper.native.binding() }] : []),
    ],
    sweepGeneration: () => sweepScope?.generation,
    close: async () => {
      stopSweeps();
      sweepScope = undefined;
      verbs.dropStaged();
      const set = installed;
      installed = undefined;
      await retireSet(set, undefined, stopSweeps.settled);
    },
  };
}

/** Without an installed direct store there is no signer that could outlive the serving deadline. */
function supportsSignedLinkDeadlines(installed: StoreSet | undefined): boolean {
  const direct = installed?.objects.direct;
  return direct === undefined || (direct.supportsUploadLinkDeadline === true && direct.supportsRangeLinkDeadline === true);
}

function dedicatedArtifacts(live: LiveArtifactIngress, verbs: ArtifactVerbs, list: ReturnType<typeof listHandler>): NonNullable<DaemonServedEndpoint["dedicated"]> {
  return {
    credential: live.credential,
    defs: scope => artifactsCommandDefs(scope, verbs, list)
      .filter(def => live.commands.includes(def.command))
      .map(def => liveArtifactDefinition(scope, live, def, def.command === ARTIFACTS_PUT_COMMIT_COMMAND ? ctx => verbs.discardStaged(scope, ctx) : undefined)),
  };
}

/** The served endpoint's command definitions for one bound generation. Every contract command has its
 *  handler (SPEC 13.9). Building them installs nothing (E19). */
export const ARTIFACT_GRANT_POLICIES = Object.freeze(["fresh", "upload-chunk", "download-chunk", "share-participant"] as const);
type ArtifactGrantPolicy = (typeof ARTIFACT_GRANT_POLICIES)[number];

export function artifactsCommandDefs(
  scope: ServeScope,
  verbs: ArtifactVerbs,
  list: ReturnType<typeof listHandler>,
  authorization?: Pick<ServedEndpointContext, "authorizeArtifacts" | "delivery">,
): (EpCommandDef & { grantPolicy: ArtifactGrantPolicy })[] {
  const authorize = authorization?.authorizeArtifacts;
  const fileSharer = authorization && authorize ? fileSharerGrantReader(authorization.delivery) : undefined;
  const handlers: Record<string, { handler: EpCommandDef["handler"]; grantPolicy: ArtifactGrantPolicy }> = {
    [ARTIFACTS_LIST_COMMAND]: { grantPolicy: "fresh", handler: (sctx) => fenceRefusals(scope, () => list(scope)(sctx)) },
    [ARTIFACTS_PUT_BEGIN_COMMAND]: { grantPolicy: "fresh", handler: verbs.putBegin(scope) },
    [ARTIFACTS_PUT_CHUNK_COMMAND]: { grantPolicy: "upload-chunk", handler: verbs.putChunk(scope) },
    [ARTIFACTS_PUT_COMMIT_COMMAND]: { grantPolicy: "fresh", handler: verbs.putCommit(scope) },
    [ARTIFACTS_FETCH_BEGIN_COMMAND]: { grantPolicy: "fresh", handler: verbs.fetchBegin(scope) },
    [ARTIFACTS_FETCH_CHUNK_COMMAND]: { grantPolicy: "download-chunk", handler: verbs.fetchChunk(scope) },
    [ARTIFACTS_CONFIRM_ATTACH_COMMAND]: { grantPolicy: "fresh", handler: verbs.confirmAttach(scope) },
    [ARTIFACTS_PIN_COMMAND]: { grantPolicy: "fresh", handler: verbs.pin(scope) },
    [ARTIFACTS_SHARE_COMMAND]: { grantPolicy: "fresh", handler: verbs.share(scope) },
    [ARTIFACTS_UNSHARE_COMMAND]: { grantPolicy: "share-participant", handler: verbs.unshare(scope) },
  };
  if (Object.keys(handlers).length !== ARTIFACTS_COMMANDS.length)
    throw new Error(`${ARTIFACTS_ENDPOINT}: handler rows do not match the contract commands`);
  return ARTIFACTS_COMMANDS.map((command) => {
    const row = handlers[command];
    if (row === undefined || !ARTIFACT_GRANT_POLICIES.includes(row.grantPolicy))
      throw new Error(`${ARTIFACTS_ENDPOINT}: no handler or grant policy for ${command}`);
    const onDenied = command === ARTIFACTS_PUT_COMMIT_COMMAND ? (ctx: EpServeContext) => verbs.discardStaged(scope, ctx) : undefined;
    const check = (read: ArtifactGrantReader) => checkArtifactGrant(scope, read, row.handler, onDenied);
    const actorHandler = authorize && row.grantPolicy !== "upload-chunk" && row.grantPolicy !== "share-participant"
      ? check(authorize) : row.handler;
    const serviceHandler = fileSharer && check(fileSharer);
    const handler: EpCommandDef["handler"] = ctx => serviceHandler && ctx.subject.caller.owner === DEV_OWNER
      ? serviceHandler(ctx) : actorHandler(ctx);
    return { command, contract: ARTIFACTS_CONTRACTS[command]!, ...row, handler };
  });
}

/** The `list` handler: read gate first, then on a direct store that the index is still its own,
 *  then a filtered scan of the channel's attachment rows on the sweeper connection, paged so the actual
 *  reply fits one broker message. */
function listHandler(ctx: ServedEndpointContext, scan: () => IndexRows | undefined, directIndex: () => DirectIndex | undefined, recheck: boolean) {
  return (scope: ServeScope) => async (sctx: EpServeContext): Promise<ArtifactsListOutput> => {
    const { generation, fence } = scope;
    const args = (sctx.request.args ?? {}) as unknown as ArtifactsListInput;
    let channel: string;
    try { channel = concreteChannel(args.channel); }
    catch (e) { throw notExecuted("bad-request", `list: ${(e as Error).message}`); }
    if (!liveArtifactCheck(sctx) && !await ctx.authorizeChannelRead?.(sctx, channel, () => fence.check(generation, "the list reply"))) {
      const read = () => assertMayReadChannel(ctx.delivery, sctx.subject.caller, channel, "list");
      await read();
      if (recheck) nativeArtifactBeforeReply(scope, sctx, "list", read);
    }
    fence.check(generation, "the attachment scan");
    const direct = directIndex();
    if (direct !== undefined) await ownedGeneration(direct, "list");
    const kv = scan();
    if (kv === undefined) throw notExecuted("unavailable", "list: the artifacts store connection is not open; retry");
    if (!sctx.replyFits) throw notExecuted("unavailable", "list: this serving connection cannot measure a reply, so no page is sent");
    const fitsFn = sctx.replyFits;
    const entries = await kv.live(channelAttachmentsFilter(channel));
    // Expiry is applied at READ time (E14): an unpinned row past its expiresAt is not listed even
    // before the sweep turns it into a tombstone.
    const now = Date.now();
    const rows: ArtifactsListRow[] = [];
    for (const e of entries) {
      let digest: string;
      try { digest = attachmentKeyDigest(channel, e.key); } catch { continue; }
      const row = listRow(digest, e.json(), now);
      if (row !== undefined) rows.push(row);
    }
    rows.sort((a, b) => (a.digest < b.digest ? -1 : a.digest > b.digest ? 1 : 0));
    const after = args.after;
    const start = after === undefined ? 0 : rows.findIndex((r) => r.digest > after);
    const remaining = start < 0 ? [] : rows.slice(start);
    const limit = Math.min(args.limit ?? ARTIFACTS_LIST_PAGE_LIMIT, ARTIFACTS_LIST_PAGE_LIMIT);
    const envelope = (candidate: ArtifactsListRow[]): ArtifactsListOutput =>
      candidate.length < remaining.length && candidate.length > 0 ? { rows: candidate, next: candidate[candidate.length - 1].digest } : { rows: candidate };
    // Cut the page until the ACTUAL envelope (rows plus `next`) fits one broker message. A page that
    // will not fit even as one row is the named floor refusal, never an unchecked send (E14).
    let page = remaining.slice(0, limit);
    while (page.length > 0 && !fitsFn(envelope(page), LIST_REPLY_CEILING)) page = page.slice(0, page.length === 1 ? 0 : Math.max(1, Math.floor(page.length / 2)));
    if (page.length === 0 && remaining.length > 0)
      throw notExecuted("failed-precondition", "list: one row does not fit the broker's message limit, so no page can be sent");
    if (!fitsFn(envelope(page), LIST_REPLY_CEILING))
      throw notExecuted("failed-precondition", "list: an empty page does not fit the broker's message limit");
    fence.check(generation, "the list reply");
    return envelope(page);
  };
}

/** One installed or staged set of store connections and the handles bound on them. */
interface StoreSet {
  data: StoreConn;
  sweeper: StoreConn;
  /** The three index buckets on the sweeper connection: scans, deletes and tombstones only. */
  sweepKv: IndexSet;
  index: ArtifactIndex;
  objects: ArtifactStoreSpace;
  /** Present when the store takes bytes directly: the direct rows on the data connection. */
  directIndex?: import("./artifact-direct-index.js").DirectIndex;
}

/** Release what a store space opened. A failure to release is not the caller's to handle: nothing is
 *  served from it any more. */
function closeObjects(objects: ArtifactStoreSpace | undefined): void {
  try { objects?.close?.(); } catch { /* already released, or nothing to release */ }
}

/** Open `store` for `space` over the two store connections, and refuse a space whose block size is
 *  not the one the store declared and the daemon checked when it resolved it. */
function openStore(store: ArtifactStore, space: string, data: NatsConnection, sweeper: NatsConnection, material: (kind: string) => Promise<string | undefined>): ArtifactStoreSpace {
  // A store that takes bytes directly gets its material reader alone, never a broker connection; every
  // other store keeps its existing handles.
  if (store.direct === true) return new DirectObjects(store.open(space, { material }), store);
  const objects = store.open(space, { data, sweeper });
  if (objects.blockBytes !== store.blockBytes)
    throw new Error(`artifact store "${store.name}" opened with block size ${objects.blockBytes}, not the ${store.blockBytes} it declares`);
  return objects;
}

/** delivery-admin `artifactHolders` and `artifactUsage`: `read` over a fresh scan, on the installed set's
 *  sweeper when one serves, otherwise on a connection opened for this request from the stored sweeper
 *  credential. `serving` names the store that serves, if one does. */
async function indexAnswer<T extends object>(ctx: ServedEndpointContext, store: ArtifactStore, installedKv: IndexSet | undefined, openSweeper: () => Promise<StoreConn>, read: (kv: IndexSet) => Promise<T>): Promise<T & { serving: string | null }> {
  if (installedKv !== undefined) return { ...await read(installedKv), serving: store.name };
  const conn = await openSweeper();
  try {
    // Both answers count rows of every store, so the store named here changes nothing. Without a key no row
    // was ever tagged, and a key of this request's own says the same of every value. Nothing is written.
    const seal = new IndexSeal(ctx.space, await readArtifactIndexKey(ctx.store, ctx.space) ?? randomBytes(32), store.name);
    return { ...await read(await openIndex(conn.nc, ctx.space, seal, new IndexTails())), serving: null };
  }
  finally { await drainAndClose(conn.nc).catch(() => {}); }
}

/** A daily proof that failed after the bind, for the store bound now (keyed by its configId): the
 *  fields `serveState` adds for a bound set. */
export function proofFailedOf(store: ArtifactStore, objects: ArtifactStoreSpace | undefined, direct: DirectState): Record<string, unknown> {
  if (objects === undefined || store.direct !== true) return {};
  try { return { proofFailed: direct.proofFailedFor === (objects as DirectObjects).direct.configId }; } catch { return {}; }
}

/** One read of a direct store's material: the proof, the bind record check and the installed set all
 *  use these bytes. A direct store needs a bind record that names this store, its kinds, the location
 *  this material names and these bytes; anything else refuses. */
async function stageMaterial(store: ArtifactStore, ctx: ServedEndpointContext): Promise<{ material: (kind: string) => Promise<string | undefined>; bound: BoundStore }> {
  if (store.direct !== true) return { material: async () => undefined, bound: { direct: false } };
  const snapshot = await readDirectMaterialSnapshot(ctx.store, ctx.space, store);
  const material = snapshotMaterialReader(snapshot);
  const bound = await boundStore(store, ctx.space, material);
  const mismatch = snapshotProofMismatch(snapshot, bound.direct ? bound.configId : undefined);
  if (mismatch !== undefined)
    throw new StoreChangeRefused(`the stored ${store.name} material is not the one last bound (${mismatch}); bind the store again`);
  return { material, bound };
}

/** Before the proof. A pending takeover (initial bind only) is checked and finished after the proofs: once
 *  finished the index holds nothing, so the bound store owns it. Otherwise a lost generation marker is put
 *  back, and an index whose owner is not the bound store and that holds anything refuses. Nothing else is
 *  written here. Only an initial bind may move the index to another store; a hot adoption over another store
 *  is refused. */
async function judgeOwnership(change: StoreChangeContext, initial: boolean):
  Promise<{ kind: "serve"; marker: GenerationRow | undefined } | { kind: "take-over" } | { kind: "finish"; record: ArtifactStoreResidueRecord }> {
  const record = await pendingTakeover(change);
  if (record !== undefined) {
    if (!initial) throw new StoreChangeRefused("a store change is not finished; the last-good store keeps serving until the daemon restarts and finishes it");
    return { kind: "finish", record };
  }
  await restoreMarker(change);
  const ownership = await checkOwnership(change);
  if (ownership.kind === "take-over" && !initial)
    throw new StoreChangeRefused("the bound store does not own the space's artifact index; the last-good store keeps serving until the daemon restarts");
  return ownership.kind === "serve" ? { kind: "serve", marker: ownership.holders.marker ?? undefined } : { kind: "take-over" };
}

/** The bound store, as the ownership rule compares it: a direct store by the configId its material
 *  names, read with no network. A direct store whose material does not inspect refuses the stage, as its
 *  proof would. */
async function boundStore(store: ArtifactStore, space: string, material: (kind: string) => Promise<string | undefined>): Promise<BoundStore> {
  if (store.direct !== true) return { direct: false };
  const inspected = await store.inspect?.(space, { material });
  if (inspected?.configId === undefined) throw new Error(`artifact store "${store.name}" names no location it can be compared by`);
  return { direct: true, configId: inspected.configId };
}

/** One STREAM.INFO per stream, on this connection: each proves the stream exists and this credential may
 *  reach it. The first failure names the stream. */
async function proveStreams(nc: NatsConnection, streams: readonly string[], label: string): Promise<void> {
  const jsm = await jetstreamManager(nc, { checkAPI: false });
  for (const stream of streams) {
    try { await jsm.streams.info(stream); }
    catch (e) { throw new Error(`${label} cannot read stream ${stream} (${(e as Error).message})`); }
  }
}
