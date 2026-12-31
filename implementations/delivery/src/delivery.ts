import { drainAndClose } from "@cotal-ai/core";
import { join, resolve } from "node:path";
import {
  CotalEndpoint,
  ARTIFACT_LINK_MAX_TTL_SECONDS,
  ReadRulesWork,
  DEFAULT_SERVER,
  LEASE_TTL_MS,
  LIVE_CHANNEL_ENDPOINT,
  accountFromCreds,
  dialerFor,
  credsClaims,
  idFromCreds,
  isCasLoss,
  isStreamNotFound,
  mediatedChatPublishGrant,
  parseSecretStoreIdentity,
  sameSecretStoreIdentity,
  standaloneConnectOpts,
  startTimerWriter,
  watchNativeConnection,
  type MembershipFeedHandle,
  type LiveChannelAuthority,
  type LiveRightsWireAuthority,
  type NativeConnectionBinding,
  type ParsedArgs,
  type SecretStore,
  type TimerWriterHandle,
} from "@cotal-ai/core";
import { DAEMON_ENDPOINT_BOOTSTRAPS, DELIVERY_CREDS_KIND, DELIVERY_PIDFILE, authDir, bootstrapDaemonEndpoint, canonicalLocalProcessPath, canonicalRoot, deliveryCredsKey, hasUserAuthState, isWorkspaceTargetError, listenForLocalStop, loadSpaceAuth, resolveMeshTarget, soleSpaceOf, workspaceSecretStore, type MeshTarget } from "@cotal-ai/workspace";
import { localArtifactGrantReader } from "./artifact-grant.js";
import type { ArtifactGrantReader } from "./served-endpoints.js";
import type { JetStreamManager } from "@nats-io/jetstream";
import { startMembership } from "./membership.js";
import { startConnectionReport } from "./connection-report.js";
import { mayServeOn, leaseAction } from "./watchdog.js";
import { DeliveryTransportHealth } from "./transport-health.js";
import { executeEviction, executeEvictions, executePlaneLiveness, executePrincipalLiveness, validateScanTargetAdmission, type ScanTarget } from "./evict-exec.js";
import { healConnectionEvictor } from "./sys-creds.js";
import { acquireShardLease, ownLeaseReader, requireReachableBroker } from "./delivery-startup.js";
import { checkServeNames, parseServeFlag, resolveArtifactStore, SERVED_ENDPOINT_NAMES, ServedEndpoints } from "./served-endpoints.js";
import { artifactsServedEndpoint } from "./artifacts-endpoint.js";
import { confirmReadRules } from "./confirm-read-rules.js";
import { liveChannelEndpoint, withLiveChannelReadRules } from "./live-channel-endpoint.js";
import { LiveFollow } from "./live-follow.js";
import type { LiveArtifactIngress } from "./live-artifact-ingress.js";
import { authorizeArtifactChannel, channelAdmission } from "./live-channel-broker.js";
// The default artifact store registers itself when this module loads, so every entry into the daemon
// (index, this module, a hosted composition) finds it without importing the package index.
import "./stores/jetstream-store.js";
import type { KickAuthority } from "./kick-authority.js";
import type { HostedContextInputs, HostedServiceHandle, HostedServiceState, SpaceLane } from "@cotal-ai/workspace";
import {
  assertNoLocalCredSourceFlags,
  assertUninjectedCredsSharesCwdRoot,
  daemonRoot,
  loadDeliveryCreds,
  recordDeliveryPid,
  reloadStoreIdentityOf,
  resolveCredsStore,
  type Values,
} from "./delivery-creds.js";
/** Re-exported for hosted compositions: the daemon cred's KIND, and the builder that turns it into
 *  the {@link SecretStore} key for a space. Defined once in workspace (the layout is the workspace's)
 *  so the writer, the renewal owner, and this reader can never drift apart. As of P7 the kind is NOT
 *  the key — the key is per-space — so a hosted store must be keyed with the builder; the flat kind
 *  is the pre-P7 key and putting there leaves this daemon reading an empty location. */
export { DELIVERY_CREDS_KIND, deliveryCredsKey };
/**
 * Run the delivery daemon: the server-side Plane-3 durable backstop. A thin composition root that
 * builds a scoped `delivery` endpoint, acquires the single-flight lease, and runs the existing
 * Plane-3 loops (`startPlane3`) — which ALSO serve the `ctl.delivery` runtime durable join/leave/list
 * ops. Runs from a PRE-MINTED scoped `delivery` cred and a `--space`; it does NOT load `.cotal/auth`
 * (no signer in the daemon's trust boundary) — minting is the CLI setup helper's job (or `--dev-mint`
 * for standalone dev). N=1 only — `shards > 1` (or a non-zero shard) is HARD-REJECTED (the partition
 * seam ships, operating sharded delivery is deferred to the channel-prefix grammar; see core-sub-fabric.md).
 *
 * `store` is the hosted-composition seam: a closed composition root calls this export directly and
 * injects its own {@link SecretStore} (KMS/Vault…) holding the daemon cred under
 * {@link deliveryCredsKey}`(space, …)` AND the membership feed's rw cred under the matching
 * `membership-rw.creds` key — both PER-SPACE as of P7, so the bare kinds are the pre-P7 spelling and
 * are not read; the registered `deliver` command passes none and gets the workstation FS store (or
 * `--creds`). The
 * renewal owner's write side (`remintDaemonCreds`) is threaded through the manager's
 * `ManagerOptions.secretStore` too, so a hosted composition renews both daemon kinds end-to-end when
 * the manager and this daemon are handed the SAME store.
 */
export async function runDelivery(args: ParsedArgs, store?: SecretStore, onStarted?: (started: { status(): DeliveryStatus; close(): Promise<void> }) => Promise<void> | void): Promise<void> {
  // A START-UP FAILURE AFTER THE ACQUIRE MUST GIVE THE SHARD BACK, INCLUDING WHEN THE CALLER
  // CATCHES IT. `runDelivery` is awaited inside the CLI dispatcher's own try/catch, so a rejection
  // out of start-up is an ordinary handled error: the process prints one line and exits 1 while the
  // lease row still claims the shard for the rest of the 30s bucket TTL, and the next `cotal up` is
  // refused. That is this issue's outage reached without any signal, starvation or broker fault.
  //
  // The release therefore hangs off the REJECTION rather than off a process event. `runStartedDelivery`
  // publishes its own releaser once the shard is actually ours, so before the acquire there is nothing
  // to give back and this catch re-throws untouched.
  //
  // THE FAULT STAYS A FAULT. This never swallows: the original error is re-thrown after the release,
  // so the CLI prints the same line and exits with the same non-zero code it would have without any
  // of this. Cleaning up a lease must not turn a start-up failure into a quiet one.
  let releaseOnStartupFailure: (() => Promise<void>) | undefined;
  try {
    const started = await runStartedDelivery(args, store, (r) => { releaseOnStartupFailure = r; }, { kind: "cli" });
    await devMintServedEndpoints(args, started);
    if (onStarted) await onStarted(started);
  } catch (e) {
    if (releaseOnStartupFailure !== undefined) {
      console.error(`\u2717 delivery: start-up failed - releasing the shard before exiting`);
      try { await releaseOnStartupFailure(); } catch { /* the throw below is the report */ }
    }
    throw e;
  }
  await new Promise<void>(() => {}); // CLI runs until signalled
}

/** `deliver --serve <names> --dev-mint`: a standalone dev daemon has nobody else to hold the signer, so
 *  once it is up and its delivery-admin rail answers it registers each endpoint it was asked to serve
 *  from the local signer, the way `cotal up --serve` does (E9). Without `--dev-mint` the daemon never
 *  reads the signer and waits for the signer holder's adoption, as before. A failure is the start-up
 *  failure: an asked-for endpoint that did not bind is never reported as served. */
async function devMintServedEndpoints(args: ParsedArgs, started: Awaited<ReturnType<typeof runStartedDelivery>>): Promise<void> {
  const { space, server, tls, root, serve, store } = started.target;
  if (args.values["dev-mint"] === undefined || serve.length === 0) return;
  const auth = loadSpaceAuth(authDir(root), space);
  if (!auth) throw new Error(`delivery --dev-mint --serve: no .cotal/auth for space "${space}" here to register ${serve.join(", ")} with`);
  console.error(`⚠ delivery: --dev-mint --serve — registering ${serve.join(", ")} from the LOCAL SIGNER (DEV ONLY; \`cotal up --serve\` registers them from the signer holder)`);
  for (const name of serve)
    await bootstrapDaemonEndpoint({ auth, servers: server, space, tls, store, log: (line) => console.error(line) }, DAEMON_ENDPOINT_BOOTSTRAPS[name]!());
}

/** One data-account connection a hosted delivery context holds. The label says which part of the
 *  context holds it and is not an authority. */
export interface DeliveryNativeConnection extends NativeConnectionBinding {
  /** `endpoint` is the daemon's own connection; a served endpoint adds `<name>-serve` and the labels
   *  of its own store connections (for `artifacts`: `artifact-data`, `artifact-sweeper`). */
  label: "endpoint" | "membership-rw" | "timer-writer" | (string & {});
}

/** A hosted delivery context, with the native bindings of its data-account connections. */
export interface DeliveryServiceHandle extends HostedServiceHandle {
  /** Every data-account connection this context holds now: the endpoint's, the membership feed's
   *  conn B when the feed runs, and the timer writer's. A host compares the list with a complete
   *  native census of the account to show that no other connection uses it. The list proves neither
   *  liveness nor the absence of other connections. Connections in the system account (the
   *  membership observer and the sweeps) are not listed. A context that closed successfully reports
   *  none. It throws while there is no settled answer: while the timer writer is not connected, while
   *  a connection is down or redialing, during a credential adoption and until what it replaced has
   *  closed, and during or after a close that did not succeed. No credential or connection object is returned. */
  nativeConnections(): DeliveryNativeConnection[];
}

interface DeliveryArtifactAuthority {
  /** Require a current grant reader for a hosted user-auth binding. */
  userAuthArtifacts?: boolean;
  authorizeArtifacts?: ArtifactGrantReader;
  liveArtifacts?: LiveArtifactIngress;
}

interface DeliveryLiveChannelInputs {
  authority: LiveChannelAuthority;
  expectedServerIds: readonly string[];
  post?: true;
  rights?: LiveRightsWireAuthority;
  ask?: true;
  follow?: true;
}

type DeliveryHostedInputs = HostedContextInputs & DeliveryArtifactAuthority & { liveChannels?: DeliveryLiveChannelInputs; readRules?: import("@cotal-ai/core").ReadRules };

/** Start one independently owned delivery context. No cwd, process signal, pidfile, or exit
 * policy is borrowed from the CLI runner. The caller owns its explicit state path and store. */
export async function startDeliveryService(inputs: DeliveryHostedInputs): Promise<DeliveryServiceHandle> {
  if (!inputs.context.accountPublicKey || !inputs.context.lifecycleUid || !inputs.space || !inputs.servers || !inputs.stateDir)
    throw new Error("delivery: hosted context needs an account, lifecycle, space, server and stateDir");
  if (inputs.store.identity === undefined)
    throw new Error("delivery: hosted SecretStore must declare a stable identity");
  const actual = parseSecretStoreIdentity(inputs.store.identity);
  if (!sameSecretStoreIdentity(actual, inputs.storeIdentity) || actual.kind !== "injected")
    throw new Error("delivery: hosted SecretStore identity does not match the assigned store identity");
  let releaseOnStartupFailure: (() => Promise<void>) | undefined;
  try {
    const started = await runStartedDelivery(
      { values: { space: inputs.space, server: inputs.servers }, positionals: [], raw: [] } as ParsedArgs,
      inputs.store,
      (release) => { releaseOnStartupFailure = release; },
      { kind: "hosted", inputs },
    );
    return {
      readiness: (): HostedServiceState => ({ ...started.status(), context: inputs.context }),
      drain: started.close,
      close: started.close,
      nativeConnections: started.nativeConnections,
    };
  } catch (error) {
    // The start-up fault is the report; a row the release left behind is the bucket TTL's to expire.
    await releaseOnStartupFailure?.().catch((e: Error) => console.error(`! ${e.message}`));
    throw error;
  }
}

/** A delivery context writes `out` to stdout and `err` to stderr. The CLI and hosted entries print
 *  both as given. A multi-space host prefixes each lane's lines with its space. The hourly connection
 *  report has no space prefix, with one line per space per hour. */
export interface DeliveryLog {
  out(line: string, options?: { anonymous?: boolean }): void;
  err(line: string): void;
}

const consoleLog: DeliveryLog = { out: (line) => console.log(line), err: (line) => console.error(line) };

/** Everything a lane needs. The root is chosen once by the host; `rootNamed` says `--root` chose it. */
export interface DeliveryLaneOptions {
  space: string;
  server: string;
  root: string;
  rootNamed: boolean;
  tls: boolean;
  log: DeliveryLog;
  /** The host's one kick authority. With it, this lane opens no kick credential and every live match
   *  of an eviction is kicked through the host (`kick-authority.ts`). Without it, the lane kicks with
   *  the space's own stored connection evictor, as a single-space daemon does. */
  kickAuthority?: KickAuthority;
  /** The endpoints this lane serves besides delivery, as `--serve` names them for one space. Checked at
   *  open, so an unknown name refuses this lane alone. */
  serve?: readonly string[];
}

/** A delivery lane, with the native bindings of its data-account connections. */
export interface DeliveryLane extends SpaceLane {
  /** The same inventory {@link DeliveryServiceHandle.nativeConnections} reports, for a context that
   *  reads a workstation root: every data-account connection the lane holds now, none once it has
   *  closed, and a throw while there is no settled answer. */
  nativeConnections(): DeliveryNativeConnection[];
}

/**
 * Open one space's delivery context as a lane of a multi-space host. It reads what
 * `cotal deliver --space` reads, from one workstation root: the space's own credential, the
 * registry record, and the `$SYS` pair, each resolved once for this space and bound into the
 * lane's closures. It owns nothing process-wide: no signal handler, no pidfile, no start-up fault
 * guard, no `process.exit`. A broker loss, an expired credential or a lost lease closes the lane and
 * settles its `lost`; the other lanes of the process are untouched. Closing it quiesces Plane-3,
 * releases the lease and closes every connection the lane holds.
 */
export async function openDeliveryLane(options: DeliveryLaneOptions): Promise<DeliveryLane> {
  const values: Values = { space: options.space, server: options.server, ...(options.rootNamed ? { root: options.root } : {}), ...(options.tls ? { tls: "" } : {}) };
  let releaseOnStartupFailure: (() => Promise<void>) | undefined;
  try {
    const started = await runStartedDelivery(
      { values, positionals: [], raw: [] } as unknown as ParsedArgs,
      undefined,
      (release) => { releaseOnStartupFailure = release; },
      { kind: "lane", root: options.root, log: options.log, ...(options.kickAuthority !== undefined ? { kickAuthority: options.kickAuthority } : {}), ...(options.serve !== undefined ? { serve: options.serve } : {}) },
    );
    // A release the close could not confirm is reported, never thrown at the host: the bucket TTL
    // expires a row left behind, as it does for a single-space daemon.
    return {
      space: options.space, lost: started.ended, close: () => started.close().catch((e: Error) => options.log.err(`! ${e.message}`)),
      nativeConnections: started.nativeConnections,
    };
  } catch (error) {
    // The start-up fault is the report; a row the release left behind is the bucket TTL's to expire.
    await releaseOnStartupFailure?.().catch((e: Error) => options.log.err(`! ${e.message}`));
    throw error;
  }
}

type DeliveryStatus = { state: "ready" | "draining" } | { state: "unavailable"; cause: string };

/** Who owns the process a delivery context runs in. The CLI daemon owns it: signals, the pidfile,
 *  the start-up fault guards and `process.exit` are its own. A hosted context and a lane are held by
 *  a caller instead, so they own none of those, throw where the CLI exits, and close themselves where
 *  the CLI exits after start-up. A hosted context reads an injected store; a lane reads the root its
 *  host chose, through the same sources the CLI reads. */
type DeliveryOwner =
  | { kind: "cli" }
  | { kind: "hosted"; inputs: DeliveryHostedInputs }
  | { kind: "lane"; root: string; log: DeliveryLog; kickAuthority?: KickAuthority; serve?: readonly string[] };

/** Every entry gets the same result, so a start-up path that hands back nothing fails to compile.
 * The hosted entry stamps the status with its context; the CLI runner owns its own wait; a lane
 * reports `ended`, which settles with what the context lost once it has closed. */
async function runStartedDelivery(
  args: ParsedArgs,
  store: SecretStore | undefined,
  publishReleaser: (release: () => Promise<void>) => void,
  owner: DeliveryOwner,
): Promise<{ status(): DeliveryStatus; close(): Promise<void>; ended: Promise<string>; nativeConnections(): DeliveryNativeConnection[]; target: { space: string; server: string; tls: boolean; root: string; serve: readonly string[]; store: SecretStore } }> {
  const hosted = owner.kind === "hosted" ? owner.inputs : undefined;
  const held = owner.kind !== "cli";
  const log = owner.kind === "lane" ? owner.log : consoleLog;
  const kickAuthority = owner.kind === "lane" ? owner.kickAuthority : undefined;
  const v = args.values as Values;
  const shard = v.shard ? Number(v.shard) : 0;
  const shards = v.shards ? Number(v.shards) : 1;
  if (shards !== 1 || shard !== 0)
    throw new Error(
      `delivery: sharded operation is not supported (N=1 only; got shard=${shard} shards=${shards}). ` +
        "The partition() seam ships but operating shards>1 needs the channel-prefix grammar — see core-sub-fabric.md.",
    );

  // Reject local-source flags FIRST — before the ambient space derivation below — so an injected
  // store can never reach the workstation signer. The cred KEY is per-space as of P7, so resolving
  // the source now needs the space that this check must precede; the check is therefore split out
  // and stays here, ahead of everything ambient.
  assertNoLocalCredSourceFlags(v, store);
  // `--serve` (or hosted `endpoints`) is parsed here, before anything is read or dialed, so an unknown
  // endpoint name is refused without touching the broker. Not asked means nothing new is served.
  // A lane's names come from its manifest entry as a list and are checked element by element.
  const serveNames = owner.kind === "lane"
    ? checkServeNames(owner.serve ?? [], SERVED_ENDPOINT_NAMES)
    : parseServeFlag(hosted?.endpoints !== undefined ? hosted.endpoints.join(",") || undefined : v.serve, SERVED_ENDPOINT_NAMES);
  // Every workstation read below (cred, registry, $SYS pair, membership feed, pidfile) uses this one
  // root. A hosted context names its own state directory and borrows no cwd.
  const root = hosted?.stateDir ?? (owner.kind === "lane" ? owner.root : daemonRoot(v, store));

  // Space comes from --space (the CLI passes it). Only --dev-mint may derive it from the local signer.
  const space = v.space ?? (v["dev-mint"] !== undefined ? soleSpaceOf(authDir(root)) : undefined);
  if (!space) throw new Error("delivery: --space is required (the scoped creds file does not encode it)");
  const liveChannels = hosted?.liveChannels;
  const expectedServerIds = new Set(liveChannels?.expectedServerIds);
  if (serveNames.includes(LIVE_CHANNEL_ENDPOINT) && (!liveChannels || expectedServerIds.size === 0 ||
      expectedServerIds.size !== liveChannels.expectedServerIds.length || [...expectedServerIds].some(id => !/^N[A-Z2-7]{55}$/.test(id))))
    throw new Error("delivery: live channels require trusted authority and the expected broker server IDs");
  if (liveChannels?.follow === true && !store) throw new Error("delivery: waiting reads require the hosted membership store");
  // The artifact store, resolved from the space's binding before anything is dialed; a bad binding stops the daemon here.
  const artifactStore = serveNames.includes("artifacts") ? await resolveArtifactStore(store ?? workspaceSecretStore(root), space, (line) => log.err(line), { installed: store === undefined }) : undefined;
  const readWork = hosted?.readRules && new ReadRulesWork();
  const credsSrc = resolveCredsStore(v, space, root, store);
  if (v.creds !== undefined)
    assertUninjectedCredsSharesCwdRoot({ injected: credsSrc.injected, credsPath: resolve(v.creds), cwdRoot: root, via: v.root !== undefined ? "--root" : "process cwd" });
  const creds = await loadDeliveryCreds(credsSrc, v, root, space); // pre-minted scoped cred; NO signer/loadSpaceAuth in this path
  if (liveChannels?.post && !credsClaims(creds.initial).nats?.pub?.allow?.includes(mediatedChatPublishGrant(space)))
    throw new Error("delivery: live channel posting requires the isolated delivery post publish row");
  if (hosted !== undefined && accountFromCreds(creds.initial) !== hosted.context.accountPublicKey)
    throw new Error("delivery: scoped credential account does not match the assigned hosted context");

  // WHICH BROKER, WORKSTATION COMPOSITION (#756, the deliver half). `cotal ps`/`spawn`/`attach`/
  // `status`/`supervise` all resolve the registered mesh for the space/root and dial its broker;
  // this daemon alone took `v.server ?? DEFAULT_SERVER`, so a registered space whose record names
  // a non-default broker was dialed at the loopback default, and the refusal then named that wrong
  // URL with the wrong remedy. Mirrors `superviseTarget` (manager/commands.ts): the record is the
  // broker authority, an explicit `--server` may repeat it but never silently override it, and the
  // recorded TLS requirement rides along (see the TLS block below for why a downgrade repeats on
  // every reconnect). A resolver error because NOTHING is recorded for the space keeps today's
  // bare default: scratch suites, standalone dev runs and hosted compositions register nothing and
  // must not change. Any other resolver error propagates. An INJECTED store never consults the
  // registry at all: the hosted daemon learns everything from argv and the store (the launcher
  // comment in cli delivery-proc.ts), and coupling it to a workstation artifact it may not have
  // would break the composition it exists for.
  let server = v.server ?? DEFAULT_SERVER;
  let registered: MeshTarget | undefined;
  if (store === undefined) {
    try {
      registered = resolveMeshTarget(root, { space });
    } catch (error) {
      // `unknown-space` is the no-record-for-that-space case: the bare default above stands. A
      // corrupt/ambiguous record stays its own loud error rather than a silent loopback dial.
      if (!isWorkspaceTargetError(error) || error.code !== "unknown-space") throw error;
    }
    if (registered !== undefined) {
      // The resolution moves the BROKER to the record while creds and the $SYS scan target stay on
      // the daemon's own root, so a record for another root would serve this root's tenant material
      // against another tenant's broker — the silent wrong-mesh outcome the registry exists to
      // prevent. Refuse before any dial, naming both roots (canonicalRoot-wise, the rule
      // meshesForRoot states: a raw `===` silently misses differently-spelled roots).
      if (canonicalRoot(registered.root) !== canonicalRoot(root))
        throw new Error(
          `delivery: space "${space}" is registered for root ${registered.root} but this daemon serves root ${root} - the recorded broker belongs to another workspace; run the daemon from that root, or re-register with \`cotal meshes add\``,
        );
      if (v.server !== undefined && v.server !== registered.server)
        throw new Error(
          `--server ${v.server} does not match registered space "${space}" at ${registered.server} - deliver refuses to use a different broker than the meshes entry`,
        );
      server = registered.server;
    }
  }

  const tls = await requireReachableBroker({ v, registered, store, server, space, creds, log, held });

  // PIN THE SCAN TARGET ONCE, HERE. The $SYS sweeps below resolve an ACCOUNT, and a complete sweep
  // of the WRONG account is indistinguishable from "the principal is gone" — a healthy-looking
  // answer that authorizes eviction and gate reconciliation. Resolving the root per request from
  // `process.cwd()` let that drift; and a daemon started in a foreign mesh root would sweep a
  // foreign tenant while looking entirely well. So: the root is fixed at start, and the OBSERVER
  // CRED is cross-checked against the account this daemon's OWN credential authenticates as — two
  // facts, neither of which comes from that root, which is what makes it an independent check.
  // The $SYS pair resolves through the SAME injected store, so a hosted composition needs no
  // `.cotal/` file for it. `injected` is this composition root's own fact — recorded here, where it
  // is known for certain, rather than inferred later by probing the store or sniffing the
  // filesystem, both of which report "workstation" for a hosted daemon and would emit a CLI repair
  // the host cannot run. It selects the REPAIR IDIOM only; failure semantics never fork on it.
  const scanTarget: ScanTarget = {
    root, tls,
    named: v.root !== undefined,
    expectedAccount: accountFromCreds(creds.initial),
    source: store === undefined
      ? { secrets: workspaceSecretStore(root), space, injected: false, root }
      : { secrets: store, space, injected: true },
  };
  // The singleton lease is admission to serve this space, so the daemon must prove its scan tenancy
  // before it can claim that slot. A wrong-root process previously acquired and renewed lease.0,
  // then refused every admin-rail request on the account mismatch while blocking the valid daemon.
  // Before that proof, a single-space root that retained its system-account signing seed mints the
  // connection evictor it never had. A space created before live eviction is missing exactly that
  // credential, and without it a retiring seat's name stays reserved for as long as one connection
  // still holds the principal. The heal writes nothing on a hosted store, a multi-space root, or a
  // root with no retained seed, and it leaves an evictor that is already present untouched.
  // A lane of a host with a kick authority never opens a kick credential, so it mints none either.
  if (kickAuthority === undefined && await healConnectionEvictor(scanTarget.source))
    log.err("• delivery: minted the missing connection evictor from the retained system-account signing seed");
  await validateScanTargetAdmission(scanTarget);
  log.err(`• delivery: $SYS sweeps bound to ${join(scanTarget.root, ".cotal")} (account ${scanTarget.expectedAccount})`);
  if (kickAuthority !== undefined)
    log.err("• delivery: live eviction kicks through the host's kick authority; this lane opens no kick credential");
  const reloadStoreIdentity = reloadStoreIdentityOf(credsSrc);
  // THIS daemon's connection nkey, pinned once. It is what the endpoint AUTHENTICATES as, and it is
  // what `card.id` must carry at construction (a creds SOURCE has no cred to derive it from yet).
  // It is NOT what the lease record carries as `holder`, see readOwnLease, which compares against
  // `ep.card.id`, the value the endpoint actually stamps.
  const ownId = idFromCreds(creds.initial);

  const ep = new CotalEndpoint({
    space,
    servers: server,
    ...(tls ? { tls: true } : {}),
    // The RELOAD seam (D5 slice 5 class 2): the endpoint re-invokes the source at 75% of each JWT's
    // lifetime and swaps the connection onto the re-signed file — bounded delivery creds renew with
    // no daemon restart. The explicit card.id pins the daemon's nkey across renewals.
    creds: creds.source,
    channels: [],
    consume: false, // it pulls the Plane-3 consumers itself; no agent live-tail
    watchPresence: true, // read the roster for @mention resolution …
    registerPresence: false, // … but NEVER publish the daemon onto the roster (it's infra, not a peer)
    card: { id: ownId, name: "delivery", role: "delivery", kind: "endpoint" },
    transportPingIntervalMs: Number(process.env.COTAL_DELIVERY_PING_INTERVAL_MS) || 2500,
    transportMaxPingOut: Number(process.env.COTAL_DELIVERY_MAX_PING_OUT) || 2,
  });
  // Both channels: raw connection errors ride `error`, while every condition the endpoint is
  // already surviving — a failed 75% renewal, the passive backstop's "still holds the previous
  // cred" repair line — rides `warning` (#891). An operator who only sees the first watches the
  // daemon go silent and then die at `exp` with no word of the remint it was waiting for.
  const say = (e: Error) => log.err(`! delivery endpoint: ${e.message}`);
  ep.on("error", say);
  ep.on("warning", say);
  try { await ep.start(); }
  catch (error) { await ep.stop(); throw error; }

  const BROKER_GONE_MS = Number(process.env.COTAL_DELIVERY_BROKER_GONE_MS) || 15_000;
  const BROKER_GONE_BACKSTOP_MS = Math.max(
    BROKER_GONE_MS,
    Number(process.env.COTAL_DELIVERY_BROKER_GONE_BACKSTOP_MS) || BROKER_GONE_MS * 4,
  );
  /** How long after a drop a signalled stop waits for the redial before it releases the lease.
   *  nats.js redials 2s after its previous dial, plus up to 1s of jitter over TLS, and the endpoint
   *  waits the same 5s for its own credential swap's redial. Never longer than a serving daemon waits
   *  for its broker. */
  const REDIAL_WAIT_MS = Math.min(5_000, BROKER_GONE_MS);
  let stopHandler: ((code: number, cause?: string) => void) | undefined;
  let heldStartupFailure: Error | undefined;
  let stopHeld: ((cause: string, lost: string) => void) | undefined;
  const health = new DeliveryTransportHealth(
    (reason) => {
      log.err(
        reason === "credential-expired"
          ? "✗ delivery: credential expired without renewal"
          : reason === "backstop"
            ? "✗ delivery: broker connection unavailable past backstop (broker unreachable), exiting (coupled to the broker)"
            : "✗ delivery: broker connection unavailable (broker unreachable), exiting (coupled to the broker)",
      );
      const cause = reason === "credential-expired" ? "credential expired without renewal" : `broker connection unavailable (${reason})`;
      if (held) {
        heldStartupFailure ??= new Error(`delivery context stopped during startup: ${cause}`);
        if (stopHeld !== undefined) stopHeld(cause, reason === "credential-expired" ? "its credential, expired without renewal" : `its broker connection (${reason})`);
        else void ep.stop(); // before lease acquisition, no context-owned lease can be released
        return;
      }
      if (stopHandler !== undefined) stopHandler(1, cause);
      else earlyStop(1);
    },
    () => log.err("! delivery: credential expired, awaiting proved renewal"),
    BROKER_GONE_MS,
    BROKER_GONE_BACKSTOP_MS,
  );
  // close() reads these to tell a lease read lost with a dropped socket from one the broker did not
  // answer, and a reconnect inside the broker-gone window from one a serving daemon would have stopped for.
  let transportDownSince: number | undefined;
  let transportGeneration = 0;
  let transportLateGeneration = 0;
  ep.on("transport", ({ connected }: { connected: boolean }) => {
    health.transport(connected);
    if (connected) {
      transportGeneration++;
      if (transportDownSince !== undefined && Date.now() - transportDownSince > BROKER_GONE_MS) transportLateGeneration = transportGeneration;
      transportDownSince = undefined;
    } else transportDownSince ??= Date.now();
  });
  ep.on("error", (e: Error) => {
    if (e.name === "UserAuthenticationExpiredError" || (e as { cause?: { name?: string } }).cause?.name === "UserAuthenticationExpiredError") {
      health.credentialExpired();
    }
  });
  ep.on("creds-adopted", () => {
    health.adopted();
  });

  // A STOP THAT LANDS WHILE THE ACQUIRE IS IN FLIGHT IS HELD UNTIL ITS REPLY. The broker applies the
  // create before this process reads the answer, so for that moment the row is on the broker while
  // nothing here can give it back. A SIGTERM there found no handler and ended the process at once,
  // leaving the create itself claiming the shard for the rest of the 30s bucket TTL. Only the reply
  // says whether the shard is ours, so the signal is recorded here and run by the early stop below.
  let signalledDuringAcquire: NodeJS.Signals | undefined;
  const holdSignal = (signal: NodeJS.Signals) => (): void => { signalledDuringAcquire ??= signal; };
  const holdSigint = holdSignal("SIGINT");
  const holdSigterm = holdSignal("SIGTERM");
  if (!held) {
    process.on("SIGINT", holdSigint);
    process.on("SIGTERM", holdSigterm);
  }

  let revision: number | undefined = await acquireShardLease({ ep, shard, space, log, held });

  // SIGNAL HANDLING IS ARMED HERE, THE STATEMENT AFTER THE SHARD BECOMES OURS, not at the end of
  // start-up, and not merely before the readiness flip. From this line on there is a row on the
  // broker with this daemon's name on it, and every instant until a handler exists is an instant in
  // which SIGTERM takes Node's DEFAULT action: immediate death, no release, the shard claimed by a
  // process that no longer exists for the rest of the 30s bucket TTL. The next `cotal up` is then
  // refused outright with "a live lease already exists".
  //
  // THE WINDOW WAS REACHABLE FROM THE PUBLIC CLI, and reviewers reproduced it deterministically:
  // SIGTERM at the instant the lease row turns ready killed the daemon 6/6 times with the row left
  // behind and a real replacement refused, while the same signal 1500ms later released cleanly 2/2.
  // Registration used to sit ~460 lines below, past the readiness flip and the awaited membership
  // and timer-writer starts, so `cotal up` could return on a ready row while the daemon was still
  // defenceless. Moving it merely below `shutdown`'s own definition is NOT enough: that still sits
  // after markReady and after `startMembership`.
  //
  // The handler cannot call `shutdown` (defined far below, over state that does not exist yet), so
  // it does the one thing that is always correct here and never wrong later: give the lease back if
  // it is provably ours, then exit. Once the real `shutdown` is installed it REPLACES this, and
  // `stopping` makes the pair idempotent, so a signal arriving mid-swap cannot run both. It replaces
  // the hold armed before the acquire in turn, and runs a signal that hold recorded once the
  // liveness record below exists, so the stop removes the record as well as the row.
  let stopping = false;
  let unavailable: string | undefined;
  /** What a held context lost when it closed itself, for its holder; unset on a deliberate close. */
  let lost: string | undefined;
  let settleEnded!: (what: string) => void;
  const ended = new Promise<string>((resolve) => { settleEnded = resolve; });
  let closePromise: Promise<void> | undefined;
  /** Set once close() released the lease and proved every connection closed. */
  let closedClean = false;
  let membership: MembershipFeedHandle | undefined;
  const connectionReport = startConnectionReport((line) => log.out(line, { anonymous: true }));
  /** The endpoints this daemon was asked to serve; built once Plane-3 is about to bind. Declared here
   *  so a close during start-up can read it before it exists. */
  let served: ServedEndpoints | undefined;
  let membershipRetry: ReturnType<typeof setTimeout> | undefined;
  let membershipAttempt: Promise<void> | undefined;
  let timerWriter: { handle: TimerWriterHandle; nc: Awaited<ReturnType<ReturnType<typeof dialerFor>>>; native: ReturnType<typeof watchNativeConnection> } | undefined;
  /** Every timer writer connection that has not reported closed, the retry loop's earlier ones included. */
  const timerWriterConns = new Set<Awaited<ReturnType<ReturnType<typeof dialerFor>>>>();
  let timerWriterAttempt: Promise<void> | undefined;
  /** Ends the timer writer's retry backoff early. close() calls it so a shutdown that lands during
   *  a backoff does not wait out a retry it will not make (#3633). */
  let wakeTimerWriterBackoff: (() => void) | undefined;
  let stopLeaseWatch: (() => void) | undefined;
  let renew: ReturnType<typeof setInterval> | undefined;
  /** Removes THIS process's liveness record, once it has one. Declared BEFORE the handlers that
   *  call it and assigned below, so a signal landing between the two is a no-op rather than a
   *  temporal-dead-zone throw: at that instant nothing has been written, so there is nothing to
   *  remove. Every exit path from the acquire onward goes through one of the three closures that
   *  call it, which is what keeps the record's lifetime equal to this daemon's. */
  let unrecordPid: (() => void) | undefined;
  /** Gives the shard back when the broker's row is provably this instance's, at the row's own
   *  revision, and leaves any other row alone. Every exit path releases through this (why it
   *  re-reads rather than trusting `revision` is argued at `shutdown`). */
  const releaseOwnLease = async (): Promise<void> => {
    const own = await ep.readDeliveryLeaseEntry(shard);
    if (own !== undefined && ep.ownsDeliveryLease(own.info)) await ep.releaseDeliveryLease(shard, own.revision);
  };
  const earlyStop = (code: number): void => {
    if (stopping) return;
    stopping = true;
    health.stop();
    setTimeout(() => process.exit(code), 2000);
    unrecordPid?.();
    void (async () => {
      try { await releaseOwnLease(); } catch { /* broker may be gone, the bucket TTL is the crash-safe release authority */ }
      try { await ep.stop(); } catch { /* broker may be gone */ }
      process.exit(code);
    })();
  };
  stopHandler = earlyStop;
  // A SIGNALLED STOP NAMES ITSELF BEFORE TEARDOWN (#1443). Every other deliberate exit writes its
  // reason first; without this line a `cotal down`, a systemd stop or Ctrl-C left the log ending on
  // routine work, which an operator cannot tell from a silent death.
  const onSignal = (signal: NodeJS.Signals, stop: (code: number) => void) => (): void => {
    log.err(`• delivery: received ${signal}, exiting (space ${space}, shard ${shard})`);
    stop(0);
  };
  const earlySigint = onSignal("SIGINT", earlyStop);
  const earlySigterm = onSignal("SIGTERM", earlyStop);
  // On before off: removing a signal's last listener closes its handle, and a signal already caught
  // but not yet dispatched is then dropped, so a stop sent during the acquire would be ignored.
  if (!held) {
    process.on("SIGINT", earlySigint);
    process.on("SIGTERM", earlySigterm);
    process.off("SIGINT", holdSigint);
    process.off("SIGTERM", holdSigterm);
  }
  /** Resolves once the transport reports connected again, or after `ms`. */
  const transportBack = (ms: number): Promise<void> => new Promise<void>((resolve) => {
    const done = () => { clearTimeout(timer); ep.off("transport", onTransport); resolve(); };
    const onTransport = ({ connected }: { connected: boolean }) => { if (connected) done(); };
    const timer = setTimeout(done, ms);
    ep.on("transport", onTransport);
  });
  // THE LIVENESS RECORD GOES HERE, AFTER THE ACQUIRE AND NOT BEFORE IT (#1528).
  //
  // The record answers "which process is this space's delivery daemon", and until this line this
  // process cannot answer it: the lease is the single-flight admission, and a daemon that loses the
  // CAS above REFUSES TO BIND and exits. Writing on entry would let such a loser overwrite the live
  // holder's record on its way out the door — a fresh record naming a process that is about to be
  // gone, which is the same lie this issue is about with a newer timestamp on it. The acquire is
  // the first instant the answer is this process, so it is the first instant the record may say so.
  //
  // It is also written BEFORE `startPlane3`, deliberately: from the acquire onward there is a row on
  // the broker with this daemon's name on it, so an operator's `cotal down` must be able to FIND
  // this process even if the bind below hangs or fails. Readiness is a separate fact and the lease's
  // own `ready` flag already carries it; the pidfile only ever claimed a process.
  //
  // Published below, after registering the cleanup for a failed local control setup.
  // AND THE SAME RELEASE, REACHABLE BY AN ORDINARY `catch`. The two process-level guards below
  // only see a fault that reaches the RUNTIME. A start-up rejection on the public CLI path does
  // not: `runCli` awaits this function inside its own try/catch (cli/src/command.ts), so the
  // rejection is HANDLED, `unhandledRejection` never fires, and the process exits 1 through the
  // CLI's own error line with the shard still claimed. A reviewer reproduced exactly that against
  // a real broker by pre-creating a conflicting fan-out durable so `startPlane3` rejects after the
  // acquire: exit 1, row still on the broker, replacement refused with "a live lease already
  // exists". So the release is published HERE, to a scope that a plain `catch` around the rest of
  // start-up can reach, and the process guards stay as the backstop for faults that never become
  // a rejection this function can see (a synchronous throw in a timer, say).
  const close = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    stopping = true;
    connectionReport.stop();
    clearTimeout(membershipRetry);
    if (renew !== undefined) clearInterval(renew);
    health.stop();
    stopLeaseWatch?.();
    unrecordPid?.();
    closePromise = (async () => {
      try { await ep.quiescePlane3(); } catch { /* stop still releases the connection */ }
      try { await served?.close(); } catch { /* each serve connection closes on its own */ }
      // A release that did not commit rejects. Otherwise the row the broker holds afterwards is the
      // verdict: while one is there, a successor is refused.
      const release = async () => {
        await releaseOwnLease();
        return ep.readDeliveryLeaseEntry(shard);
      };
      let left: Awaited<ReturnType<typeof ep.readDeliveryLeaseEntry>>;
      try {
        // nats.js never answers a request written to a socket that dropped, nor one buffered while it
        // was down (each dial discards the buffer), even once the same connection reconnects. Such a
        // timeout says nothing about the broker, so one attempt on the reconnected transport decides.
        // A lost read or delete rejects the attempt.
        // A transport still down is waited for as long as a serving daemon waits for its broker, so
        // the window counts from the drop, and a reconnect past it earns no repeat even when it lands
        // before the lost request times out.
        const generation = transportGeneration;
        const reconnected = async () => {
          const downSince = transportDownSince;
          if (downSince !== undefined) await transportBack(downSince + BROKER_GONE_MS - Date.now());
          return transportDownSince === undefined && transportGeneration !== generation && transportLateGeneration <= generation;
        };
        left = await release().catch(async (e) => { if (!await reconnected()) throw e; return release(); });
      } catch (e) {
        throw new Error(`delivery: the lease release for shard ${shard} could not be confirmed (${(e as Error).message}); the bucket TTL expires a row left behind`, { cause: e });
      } finally {
        try { await membership?.stop(); } catch { /* broker may be gone */ }
        try { await timerWriter?.handle.stop(); } catch { /* broker may be gone */ }
        try { if (timerWriter) await drainAndClose(timerWriter.nc); } catch { /* broker may be gone */ }
        wakeTimerWriterBackoff?.();
        try { await timerWriterAttempt; } catch { /* startup or broker fault */ }
        try { await ep.stop(); } catch { /* broker may be gone */ }
        await membershipAttempt;
      }
      if (left !== undefined)
        throw new Error(`delivery: the lease for shard ${shard} is still held by ${ep.ownsDeliveryLease(left.info) ? "this instance" : left.info.holder} after close`);
      closedClean = true;
    })();
    // Settled once everything is closed, release or not, so a holder that reopens the space does so
    // after this context's connections and lease are gone.
    void closePromise.then(() => settleEnded(lost ?? "a deliberate close"), () => settleEnded(lost ?? "a deliberate close"));
    return closePromise;
  };
  publishReleaser(close);
  if (!held) {
    if (process.platform === "win32") {
      listenForLocalStop(canonicalLocalProcessPath(DELIVERY_PIDFILE, { root, space }), () => {
        log.err(`• delivery: received local stop request, exiting (space ${space}, shard ${shard})`);
        // Assigned to earlyStop above; the later swap selects the full shutdown once ready.
        stopHandler!(0);
      });
    }
    unrecordPid = recordDeliveryPid(root, space);
    if (signalledDuringAcquire !== undefined) onSignal(signalledDuringAcquire, earlyStop)();
  }
  stopHeld = (cause, what) => {
    unavailable = `delivery context stopped (code 1): ${cause}`;
    lost ??= what;
    // A later close() returns this same promise, so its failure still reaches the host.
    close().catch(() => {});
  };
  if (heldStartupFailure !== undefined) throw heldStartupFailure;
  // A START-UP FAILURE AFTER THE ACQUIRE MUST ALSO GIVE THE SHARD BACK. Between this point and the
  // handler swap far below, a throw would otherwise propagate out of `runDelivery` with the row
  // still claiming the shard, stranding it for the bucket TTL exactly as an unhandled signal did -
  // a different door into the same outage. So the release happens HERE, where the failure is,
  // rather than being trusted to a caller that may not have one.
  //
  // THE FAULT STAYS LOUD, AND STAYS A FAULT. These guards change WHEN the process dies, never
  // whether it reports why: the original error is printed with its stack, as Node's default handler
  // would, and the exit code is non-zero. Cleaning up a lease must not turn a crash into a quiet
  // stop - that would trade this issue's outage for a silent one.
  //
  // DISARMED BEFORE THEY CAN RECURSE. `earlyStop`'s own async body can itself reject (the broker may
  // be mid-teardown), which would re-enter these listeners while cleanup is in flight. They are
  // removed on first use, so a cleanup fault falls through to the default handler and the 2s
  // hard-exit timer remains the backstop. `stopping` already makes a second entry a no-op; this
  // makes the recursion impossible rather than merely harmless.
  const earlyFault = (what: string, err: unknown): void => {
    process.off("uncaughtException", earlyUncaught);
    process.off("unhandledRejection", earlyRejection);
    log.err(`\u2717 delivery: start-up ${what} - releasing shard ${shard} before exiting`);
    log.err(err instanceof Error ? (err.stack ?? err.message) : String(err));
    earlyStop(1);
  };
  const earlyUncaught = (e: Error): void => earlyFault("faulted", e);
  const earlyRejection = (e: unknown): void => earlyFault("rejected a promise", e);
  if (!held) {
    process.on("uncaughtException", earlyUncaught);
    process.on("unhandledRejection", earlyRejection);
  }

  // Broker-sourced graph membership handle — declared BEFORE Plane-3 so the delivery-admin reload
  // hook below can close over it (it starts further down; the closure reads it live).
  // WHY the feed is down, carried from `startMembership` so the adoption refusal below names the real
  // fault instead of its symptom. Without it, an expired $SYS observer cred surfaces to the operator
  // only as "membership feed is not running" (#338).
  let membershipDown: string | undefined;
  // START-UP IS NOT DONE UNTIL THE LEASE WATCH IS BOUND (#2304). The ready flip below releases
  // `ensureDelivery`, and so the manager, whose boot renewal pass sends `reloadCreds` at once. The
  // endpoint refuses that adoption while this is false, rather than reconnecting this connection
  // underneath the membership start and the lease watch that are still pending on it.
  let startedUp = false;

  // Built only when asked. The signer holder writes each endpoint's material into the store the
  // delivery credential comes from, and the daemon reads it back on every adoption.
  const localUserAuth = serveNames.length !== 0 && store === undefined && hasUserAuthState(root, space, { readOnly: true });
  const readFileGrant = hosted?.authorizeArtifacts ??
    (localUserAuth && registered?.userAuth?.remote !== true ? localArtifactGrantReader(root, space)
      : hosted?.userAuthArtifacts || registered?.mode === "user" ? async () => "unavailable" as const : undefined);
  const liveAdmission = liveChannels && withLiveChannelReadRules(
    channelAdmission(server, scanTarget, liveChannels.authority, expectedServerIds), hosted?.readRules);
  const follow = liveChannels?.follow === true && liveAdmission && store ? new LiveFollow(ep, liveAdmission, store) : undefined;
  served = serveNames.length === 0 ? undefined : new ServedEndpoints({
    space, servers: server, tls, names: serveNames, catalog: {
      ...(artifactStore && { artifacts: (ctx) => artifactsServedEndpoint(ctx, artifactStore, hosted?.liveArtifacts, readWork) }),
      ...(liveChannels && liveAdmission && { [LIVE_CHANNEL_ENDPOINT]: () => liveChannelEndpoint(ep, liveAdmission, {
          post: liveChannels.post, rights: liveChannels.rights, ask: liveChannels.ask, readWork, follow,
        }) }),
    },
    store: store ?? workspaceSecretStore(root),
    delivery: ep,
    authorizeArtifacts: readFileGrant,
    authorizeChannelRead: liveAdmission && ((context, channel, guard) => authorizeArtifactChannel(liveAdmission, context, channel, guard)),
    log: (line) => log.err(line),
  });
  const servedNow = served;
  const confirm = hosted?.readRules && readWork && confirmReadRules({ rules: hosted.readRules, work: readWork,
    async holder() {
      if (stopping) return undefined;
      const lease = await ep.readDeliveryLeaseEntry(shard);
      if (!lease?.info.incarnation || !ep.ownsDeliveryLease(lease.info)) return undefined;
      if (!startedUp || !lease.info.ready) throw new Error("confirmReadRules: the delivery holder is not ready");
      const [binding, ...others] = ep.nativeConnections();
      if (!binding || others.length) throw new Error("confirmReadRules: the delivery holder's connection is unsettled");
      return { ...binding, incarnation: lease.info.incarnation, acquiredAt: lease.info.acquiredAt };
    },
    async closePredecessors() {
      const { owner, actor } = ep.principal;
      // The timer writer presents the endpoint's own credential. Every other connection under it is an earlier daemon's.
      const own = nativeConnections().filter(({ label }) => label === "endpoint" || label === "timer-writer")
        .map(({ serverId, cid }) => ({ serverId, cid }));
      const [result] = await executeEvictions(server, scanTarget, [`${owner}.${actor}`], "confirmReadRules", kickAuthority, undefined, [ownId], own);
      return result?.verifiedGone === true && result.scanComplete && result.remaining === 0;
    },
    retryWaitingFollows: () => follow?.retryWaiting(),
    predecessorLinkLifetimeMs: artifactStore?.direct === true ? ARTIFACT_LINK_MAX_TTL_SECONDS * 1000 : 0,
  });

  // Host Plane-3 (fan-out writer + trusted reader) AND serve the ctl.delivery runtime durable ops. The
  // reader re-authorizes each entry against the durable ACL registry, read FRESH per entry. The
  // delivery-admin rail's `reloadCreds` (explicit class-2 adoption) also reloads the membership feed's
  // rw connection via this hook.
  await ep.startPlane3((owner, lifecycleUid) => ep.aclForOwner(owner, lifecycleUid), {
    readRules: hosted?.readRules,
    readRulesWork: readWork,
    confirmReadRules: confirm,
    ...(follow ? { onRetainedChat: (channel: string, sequence: number) => follow.wake(channel, sequence) } : {}),
    channelProfile: liveChannels?.authority.channelProfile,
    readPluginChannelAuthority: true,
    reloadMembershipCreds: async (expected?: string) => {
      if (!membership) {
        // Absent feed: a FAILURE when the renewal owner EXPECTED a membership generation (it re-signed
        // membership-rw.creds but the feed that must adopt it is not running), else n/a — a
        // delivery-only renewal must never be falsely failed by an unprovisioned feed.
        if (expected !== undefined)
          throw new Error(
            `membership feed is not running, but a membership generation was expected - nothing adopted${membershipDown ? `: ${membershipDown}` : ""}`,
          );
        return { skipped: `membership feed not running (nothing to reload)${membershipDown ? `: ${membershipDown}` : ""}` };
      }
      // Symmetric with delivery: claim broker acceptance (the preflight), not verified resident reauth.
      return { brokerAccepted: await membership.reloadRwCreds(expected), residentSwap: "best-effort" as const };
    },
    // Live-eviction executor (D5 slice 6): per-call $SYS observer/evictor connections; refuses
    // loudly on a pre-evictor space. Rare repair/flip step — never a standing $SYS conn here.
    evictPrincipal: (principal, connections) => executeEviction(server, scanTarget, principal, kickAuthority, connections),
    // The same executor over a set: one shared sweep for a large credential family's holders.
    evictPrincipals: (principals, userKeys) => executeEvictions(server, scanTarget, principals, "evictPrincipals", kickAuthority, undefined, userKeys),
    // Plane-claim liveness oracle (#29 HIGH 3): read-only $SYS CONNZ per call; the auth plane's
    // stale-claim reclaim gates on this verdict (any refusal/unknown blocks takeover, fail-closed).
    planeConnLiveness: (query) => executePlaneLiveness(server, scanTarget, query),
    // Freeze-holder liveness probe (#391): read-only $SYS CONNZ per call — the READ half of
    // evictPrincipal, so gate reconciliation can refuse on a live holder's behalf rather than
    // killing it to discover it was alive (any refusal/unknown blocks the repair, fail-closed).
    principalLiveness: (principal) => executePrincipalLiveness(server, scanTarget, principal),
    reloadStoreIdentity: () => reloadStoreIdentity,
    onDeliveryCredsAdopted: () => health.adopted(),
    startupComplete: () => startedUp,
    ...(servedNow !== undefined ? { servedEndpoints: { adopt: (endpoint: string, opId: string, jsm: JetStreamManager) => servedNow.adopt(endpoint, opId, jsm), state: (endpoint: string) => servedNow.state(endpoint), holders: (endpoint: string) => servedNow.indexRead(endpoint, "holders"), usage: (endpoint: string) => servedNow.indexRead(endpoint, "usage") } } : {}),
  });
  // The peer-readable liveness responder (#1577), bound BEFORE the ready flip below and
  // deliberately so. It answers from the lease at PROBE time, so during the window between binding
  // the loops and flipping ready it answers `unbound` — which is the truth, and is the whole point:
  // a surface that only came up once everything was healthy could never report the unhealthy state
  // it exists to report. Presence only; the lease row never crosses the wire.
  ep.serveDeliveryLiveness(shard);
  // Flip the lease to READY only now — after the loops + ctl.delivery responder are bound — so readiness
  // waiters (ensureDelivery) and the cotal_channels health surface see "ready" iff the responder is up,
  // not merely that the single-flight slot was claimed.
  try { revision = await ep.markDeliveryLeaseReady(shard, revision); }
  catch (error) {
    if (held) throw error;
    /* CLI: the renew loop's CAS failure will exit us if the lease was lost. */
  }
  if (heldStartupFailure !== undefined) throw heldStartupFailure;
  // A lane's holder owns its stop and says so on its own lines; `cotal down` would stop every lane.
  log.out(owner.kind === "lane"
    ? `✓ delivery lane up (space ${space})`
    : `✓ delivery daemon up (space ${space}${shards > 1 ? `, shard ${shard}/${shards}` : ""}) — stop with: \`cotal down\``);
  // Asked-for endpoints start unbound: the signer holder registers each one now that the eviction
  // oracle answers, then asks this daemon to adopt the credential it minted.
  log.err(servedNow === undefined ? "• delivery: serves no endpoint (not asked with --serve)" : `• delivery: asked to serve ${servedNow.describe()}`);

  // Broker-sourced graph membership: a SEPARATE module on its OWN connections (system-account CONNZ
  // reader + data-account feed writer), isolated from Plane-3. Retry a missing derived store
  // without holding up lane startup or asking the feed's standing credential to create it.
  const startGraphMembership = async (retryMs: number): Promise<void> => {
    // Pass the INJECTED store (hosted KMS/Vault), NOT credsSrc.store — that one may be an FS store over
    // an arbitrary `--creds` path, whereas membership-rw lives under the workstation `.cotal/` key. With
    // no injected store, startMembership falls back to the workstation FS store.
    // Fail-soft, but never fault-FORGETFUL: whichever way the feed fails to come up, keep the reason.
    // `accountId` is the account THIS daemon's own cred authenticates as (pinned above), not a
    // `.cotal/membership.json` read: the file was never an independent source (same directory as the
    // creds, so a wrong root was wrong for both) and a hosted composition has none.
    try {
      const { handle, down } = await startMembership(
        { space, server, tls, accountId: scanTarget.expectedAccount, root, onConnectionSweep: connectionReport.observe },
        store,
        log,
      );
      if (stopping) {
        try { await handle?.stop(); } catch { /* broker may be gone */ }
        return;
      }
      membership = handle;
      membershipDown = down;
    } catch (e) {
      if (stopping) return;
      membershipDown = (e as Error).message;
      const missingStore = e instanceof Error && isStreamNotFound(e.cause);
      log.err(`! membership: failed to start (${membershipDown}); graph membership degraded, delivery unaffected${missingStore ? `; retrying in ${retryMs / 1000}s` : ""}`);
      if (missingStore) {
        membershipRetry = setTimeout(() => {
          membershipRetry = undefined;
          membershipAttempt = startGraphMembership(Math.min(retryMs * 2, 60_000)).finally(() => {
            membershipAttempt = undefined;
          });
        }, retryMs).unref();
      }
    }
  };
  await startGraphMembership(5_000);

  if (heldStartupFailure !== undefined) throw heldStartupFailure;

  // The TIMER WRITER (SPEC 13.2): the pump that turns workflow `.schedule` requests into armed
  // broker schedules. Hosted here because this daemon is the space's standing server-side process;
  // without a running writer no pause on the space ever expires. Its OWN connection under the same
  // daemon cred (the endpoint's connection is private to it, and membership set the precedent of
  // module-per-connection isolation), re-dialed by a supervised restart loop: a fault never kills
  // delivery, and is never silent (each attempt logs why the space cannot expire pauses right now).
  // Every attempt presents the endpoint's checked cred, and every adoption moves the live
  // connection onto it, so the broker never closes this connection at an old cred's expiry and a
  // re-dial never presents an expired one.
  ep.on("creds-adopted", () => {
    void timerWriter?.nc.reconnect().catch(() => {});
  });
  timerWriterAttempt = (async () => {
    let backoffMs = 5_000;
    for (;;) {
      if (stopping) return;
      let nc: Awaited<ReturnType<ReturnType<typeof dialerFor>>> | undefined;
      try {
        nc = await dialerFor(server)({
          servers: server,
          ...standaloneConnectOpts({ creds: () => ep.wireCreds(), tls }),
          name: "cotal-delivery-timer-writer",
          maxReconnectAttempts: -1,
        });
        const dialed = nc;
        timerWriterConns.add(dialed);
        void dialed.closed().then(() => timerWriterConns.delete(dialed));
        if (stopping) { await nc.close(); return; }
        const handle = await startTimerWriter(nc, space);
        if (stopping) { await handle.stop(); await nc.close(); return; }
        timerWriter = { handle, nc, native: watchNativeConnection(nc, "delivery timer writer connection") };
        backoffMs = 5_000;
        log.out(`✓ timer writer up (space ${space}) — workflow pauses on this space expire`);
        await handle.done; // resolves only through stop(); a fault rejects
        return;
      } catch (e) {
        if (stopping) { try { await nc?.close(); } catch { /* already closed */ } return; }
        log.err(
          `! timer writer: down (${(e as Error).message}) — retrying in ${Math.round(backoffMs / 1000)}s; pauses on this space do not expire until it is back`,
        );
        try { if (nc) await drainAndClose(nc); } catch { /* connection already gone */ }
        timerWriter = undefined;
        // A close() during this sleep wakes it, and the loop's next check on `stopping` returns.
        await new Promise<void>((r) => {
          const timer = setTimeout(r, backoffMs).unref();
          wakeTimerWriterBackoff = () => { clearTimeout(timer); r(); };
        });
        wakeTimerWriterBackoff = undefined;
        backoffMs = Math.min(backoffMs * 2, 300_000);
      }
    }
  })();

  const shutdown = (code: number, cause?: string): void => {
    if (held) {
      // A held context reaches here only from a lost lease, as `shutdown(1, cause)`: the signal and
      // local-stop handlers are never armed for it, and its transport stop calls stopHeld itself.
      const what = cause ?? `its context (code ${code})`;
      stopHeld!(what, what);
      return;
    }
    if (stopping) return;
    stopping = true;
    clearTimeout(membershipRetry);
    connectionReport.stop();
    if (renew !== undefined) clearInterval(renew);
    health.stop();
    stopLeaseWatch?.();
    // THE RECORD GOES FIRST, AND SYNCHRONOUSLY. Everything below this line talks to a broker that
    // may be dead and is bounded only by the hard exit; a record left behind because a drain
    // hung is a record that outlives its process, which is this issue's defect re-entering through
    // the exit path. Removing it needs no broker, and waits only on a publish of the same record
    // that is in flight (#1238), so it runs before any of it.
    unrecordPid?.();
    // A STOP THAT LANDS WHILE THE CONNECTION REDIALS WAITS FOR THE REDIAL. nats.js never answers a
    // request written while the connection is down, so a release sent then was lost, and the hard
    // exit ended the process with the row still claiming the shard. A credential swap redials on
    // purpose: the manager `cotal up` starts next renews the daemon's credential within a second of
    // its start, and nats.js holds that redial until 2s after the first dial. A stop in that window
    // left `down` refusing and the next `up` waiting out the lease TTL.
    const redialMs = transportDownSince === undefined ? 0 : Math.max(0, transportDownSince + REDIAL_WAIT_MS - Date.now());
    // Hard-exit fallback: a graceful release/stop talks to the broker, which may be DEAD (the broker-gone
    // exit path) — don't let that hang the process. Force exit if the graceful path doesn't finish quickly.
    setTimeout(() => process.exit(code), redialMs + 2000);
    void (async () => {
      if (redialMs > 0) await transportBack(redialMs);
      // THE LEASE GOES FIRST. Everything else here is this process's own teardown, which nobody is
      // waiting on; the lease row is the one piece of SHARED state, and while it survives no
      // replacement daemon can acquire the shard at all (the acquire is an atomic create, so it is
      // refused outright and the row blocks the slot for the rest of the 30s bucket TTL). Behind
      // three awaits it was reachable only if all three finished inside the 2s hard-exit above, and
      // membership.stop() and the timer writer's stop+drain each talk to the broker on their own
      // connections.
      //
      // RELEASE AGAINST THE BROKER'S REVISION, NOT THE ONE THIS PROCESS HAPPENS TO HOLD.
      //
      // The release is a compare-and-swap, so a token one step behind frees NOTHING, and it fails
      // SILENTLY: this shutdown catches every release error, because at shutdown the broker may
      // already be gone. A daemon can therefore stop cleanly, believe it released, and
      // leave its row claiming the shard for the rest of the 30s bucket TTL - after which the next
      // `cotal up` is refused with "a live lease already exists" and the shard is unservable by
      // anyone. That is this issue's outage reached without any starvation or broker fault at all.
      //
      // THE CACHED TOKEN CAN LAG THE BROKER, and it does not take a fault to get there. The claim is
      // deliberately that general, because more than one ordinary interleaving produces it and the
      // trace does not distinguish them: `markDeliveryLeaseReady` MOVES the row, so between the
      // broker applying that write and the daemon assigning the returned value, `revision` still
      // holds the acquire token - and a shutdown running in that interval argues it. A markReady
      // that rejects AFTER its write landed leaves the same lag permanently, since the failure is
      // caught (correctly: the renew loop repairs it). The launcher can already have observed the
      // row ready in either case, so from outside this is a started daemon. Measured, with both
      // controls in one run: release at the acquire revision left the row in place, release at the
      // current revision removed it, and a replacement endpoint could then acquire.
      //
      // So: re-read, and release only what is PROVABLY ours. `ownsDeliveryLease` is the same test
      // the renew path uses, so a row belonging to a successor is left alone - which is the property
      // the CAS was protecting in the first place, now argued from evidence rather than from a
      // token that may be out of date. No row, or not ours: nothing to release, and the TTL remains
      // the crash-safe authority for anything this path cannot reach.
      try { await releaseOwnLease(); } catch { /* broker may be gone - the bucket TTL is the crash-safe release authority */ }
      try { await served?.close(); } catch { /* broker may be gone */ }
      try { await membership?.stop(); } catch { /* broker may be gone */ }
      try { await timerWriter?.handle.stop(); } catch { /* broker may be gone */ }
      try { if (timerWriter) await drainAndClose(timerWriter.nc); } catch { /* broker may be gone */ }
      try { await ep.stop(); } catch { /* broker may be gone */ }
      await membershipAttempt;
      process.exit(code);
    })();
  };
  stopHandler = shutdown;

  // SIGNAL HANDLERS GO UP THE MOMENT `shutdown` EXISTS, NOT AFTER STARTUP FINISHES.
  //
  // The lease is acquired long before this point, and registration used to sit at the very end of
  // start-up, past 22 further `await`s (Plane-3 bind, membership feed, timer writer, broker watch).
  // A SIGTERM landing in that window hit Node's DEFAULT handler and killed the process outright:
  // no release, no CAS, the row left behind for the rest of the 30s bucket TTL. The daemon had
  // already announced itself up, so from outside it was a fully started daemon that died silently
  // holding the shard, and the next `cotal up` was refused with "a live lease already exists", the
  // shard unservable for 30s after a perfectly ordinary stop-and-restart.
  //
  // Measured, not reasoned: with a diagnostic on the handler, the failing run's daemon log shows
  // the up line and NO `SIGTERM received`, while the two roots that passed in the same run show it.
  // That is what reddened `delivery-refresh-keeps-tls`, which stops the daemon and relaunches at
  // once. Registering here closes the window to the span before the lease exists, where there is
  // nothing to release.
  //
  // HAND OVER FROM `earlyStop`. The early handlers armed at the lease acquire are REMOVED rather
  // than left alongside these: `process.on` appends, so both would fire and the early one - which
  // knows nothing of the renew timer, the membership feed or the timer writer - would run first and
  // set `stopping`, making the full teardown a no-op. `stopping` still guards the swap itself, so a
  // signal delivered between these two statements is handled exactly once.
  if (!held) {
    process.off("SIGINT", earlySigint);
    process.off("SIGTERM", earlySigterm);
    // The start-up fault guards go too, and BY REFERENCE: `removeAllListeners` here would strip
    // listeners this daemon does not own. They exist to cover the window where no `shutdown` exists;
    // past this line a fault should surface normally rather than become a quiet exit that skips the
    // full teardown.
    process.off("uncaughtException", earlyUncaught);
    process.off("unhandledRejection", earlyRejection);
    process.on("SIGINT", onSignal("SIGINT", shutdown));
    process.on("SIGTERM", onSignal("SIGTERM", shutdown));
  }
  const readOwnLease = ownLeaseReader({ ep, shard });

  /** Print a lease state only when it CHANGES. The renew ticks every few seconds, so a broker
   *  outage would otherwise write the same line thousands of times into the daemon's log; an
   *  operator needs the line going in and the line coming out. */
  let leaseState = "held";
  const noteLease = (state: string, what: string): void => {
    if (state === leaseState) return;
    leaseState = state;
    log.err(`${state === "held" ? "✓" : "!"} delivery: ${what} (space ${space}, shard ${shard})`);
  };

  /** Announce going quiet, once per quiesced episode. Same rule as {@link noteLease}: the renew ticks
   *  forever, and an operator needs the edge, not a log line per tick. */
  let quiesced = false;
  const noteQuiesce = (): void => {
    if (quiesced) return;
    quiesced = true;
    log.err(`! delivery: stopped serving shard ${shard} (fan-out, reader and control unbound) while it re-checks who owns the lease (space ${space})`);
  };

  /** Resume serving, and CLOSE the quiesced episode so a later one announces itself again. Every
   *  caller has just proven ownership; `why` is what proved it, since "it started serving again" is
   *  only auditable next to the evidence that permitted it. */
  const resumeServing = async (why: string): Promise<void> => {
    if (stopping) return;
    try { await ep.rearmPlane3(); }
    catch (e) { log.err(`! delivery: ${why} but could not resume Plane-3 (${(e as Error).message})`); return; }
    // A served endpoint does not rebind by itself: ownership is proven again, and the signer holder's
    // next adoption binds a credential at the current epoch.
    served?.leaseRegained();
    // `ready` MEANS "THE RESPONDER IS UP", and it is what `ensureDelivery` waits on and what the
    // `cotal_channels` health surface reports. Startup flips it only after binding, for exactly that
    // reason, and a re-acquire creates the row afresh, which `acquireDeliveryLease` deliberately
    // makes NOT-ready. Without this flip a daemon that recovered would serve correctly while every
    // readiness waiter in the space timed out against a permanently not-ready lease: the outage
    // #1318 is about, surviving the repair by hiding in the readiness flag instead of the exit path.
    // Ordered AFTER the re-arm so the flag never claims more than has actually been bound.
    if (revision !== undefined) {
      try { revision = await ep.markDeliveryLeaseReady(shard, revision); }
      catch (e) { log.err(`! delivery: resumed serving but could not mark the lease ready (${(e as Error).message}); the next renew re-synchronises`); }
    }
    if (!quiesced) return;
    quiesced = false;
    log.err(`\u2713 delivery: serving shard ${shard} again, ${why} (space ${space})`);
  };

  // ── LEASE-LOSS WATCH (#1596): the row changing hands must be FELT, not polled into view ────────
  //
  // Nothing below the renew interval observed the lease row, so a daemon whose shard was taken
  // served a full renew period (~half the lease TTL, 15s at the shipped constant) before its next
  // CAS failure told it: two processes on one shard's fan-out durable, reader and ctl.delivery
  // responder for the whole window. A native KV watch on the daemon's own lease key — filtered to
  // that key, the same JetStream ordered-consumer mechanism the presence and channel watchers
  // ride — pushes the row the moment the broker applies the change, so the window is bounded by
  // the delivery latency of that one KV update instead of by the renew period.
  //
  // A TRIGGER, NEVER A SECOND DECISION PATH. Every event re-runs the SAME tree a failed renew
  // runs: quiesce, read the row, `leaseAction`/`mayServeOn` decide, re-arm only on proven
  // ownership, exit on `taken`, repair `gone` via the atomic create. The interval stays the
  // arbiter and the backstop — a watch event lost to a reconnect is still caught by the next
  // tick, and the endpoint rebinds the watch itself on every rebuild.
  //
  // A WATCH EVENT THAT READS OUR OWN WRITE MUST NOT TRIGGER A QUIESCE, and here that needs no
  // filtering: this daemon's writes (acquire, markReady/notReady, every renew) put a row this
  // endpoint OWNS into the key, so the handler reads the row, recognises itself, and returns
  // without touching Plane-3 — one extra broker read per own write, no state change, no log. Only
  // a row that is provably NOT ours (different holder or incarnation) or a real delete starts the
  // tree, which is exactly what the renew tick would have concluded one interval later.
  //
  // NO FALLBACK: the watch is part of the single-server guarantee, so a daemon that cannot
  // establish it refuses to start, loudly (the await below throws out of start-up and the
  // releaser gives the shard back), rather than degrade into the polled window this issue is
  // about. The stop handle is cleared on every exit path the renew interval is: `shutdown`.
  stopLeaseWatch = await ep.watchDeliveryLease(shard, (info) => {
   if (stopping) return;
   // The row as this event states it: an event for a row we own answers ITSELF (no state
   // change); a row we do not own, or a delete, needs the broker's word on what is there NOW
   // before anything is unbound, so fall through to the same re-read the renew failure path
   // performs. `undefined` here means the KV entry was DEL/PURGE'd, which is `gone`'s territory.
   if (info !== undefined && ep.ownsDeliveryLease(info)) return;
   void (async () => {
     // QUIESCE FIRST, exactly as a failed renew does: across the re-read below this process
     // does not know whether the shard is still its own, and an un-quiesced loser splits the
     // durable with whoever took the row. Same edge announcement, same not-ready withdrawal.
     try {
       await ep.quiescePlane3();
       await served?.quiesce("the daemon stopped serving its shard while it re-checks the lease");
       if (revision !== undefined) {
         try { revision = await ep.markDeliveryLeaseNotReady(shard, revision); }
         catch { /* the row has moved on; the ownership read below is what decides */ }
       }
       noteQuiesce();
     } catch (e) {
       log.err(`! delivery: could not quiesce Plane-3 on a lease watch event (${(e as Error).message})`);
     }
     const reading = await readOwnLease();
     switch (leaseAction(reading)) {
       case "keep-serving":
         if (mayServeOn(reading)) {
           if (reading.kind !== "held") throw new Error(`delivery: mayServeOn admitted a "${reading.kind}" reading, which carries no revision to serve on`);
           revision = reading.revision;
           await resumeServing("a lease watch event re-read the key and found it still its own");
         }
         noteLease(
           reading.kind === "held" ? "held-unrenewed" : "unknown",
           reading.kind === "held"
             ? "a lease watch event fired but the key is still its own; serving"
             : `a lease watch event fired and the key could not be re-read (${reading.kind === "unknown" ? reading.why : ""}); staying quiet until the broker answers`,
         );
         return;
       case "reacquire":
         try {
           revision = await ep.acquireDeliveryLease(shard);
           await resumeServing(`it won the atomic create at revision ${revision} after a lease watch event`);
           noteLease("held", `a lease watch event found its lease key gone and re-acquired it at revision ${revision}`);
         } catch (e) {
           revision = undefined;
           log.err(isCasLoss(e)
             ? `✗ delivery: a lease watch event found the key gone and another daemon has taken shard ${shard} (${(e as Error).message}), exiting so the holder is single`
             : `✗ delivery: a lease watch event found its lease key for shard ${shard} gone and it could not re-acquire it (${(e as Error).message}); it serves only under its lease, so it exits`);
           shutdown(1, isCasLoss(e) ? "its lease, taken by another daemon" : "its lease, which it could not re-acquire");
         }
         return;
       case "exit":
         revision = undefined;
         log.err(
           `✗ delivery: a lease watch event read the key as held by ${reading.kind === "taken" ? reading.by : "another daemon"}, not by this process, exiting so the holder is single`,
         );
         shutdown(1, "its lease, taken by another daemon");
         return;
     }
   })().catch((e) => log.err(`! delivery: the lease watch trigger faulted (${(e as Error).message}); the renew interval remains the arbiter`));
 });
  if (held && stopping) {
    stopLeaseWatch?.();
    throw heldStartupFailure ?? new Error(unavailable ?? "delivery context stopped during startup");
  }
  startedUp = true;
  // Renew the lease at ~half the TTL so a healthy holder never self-evicts.

  //
  // A FAILED RENEW IS A QUESTION, NOT A VERDICT (#1318). The shipped code exited on ANY renew
  // error, so a key that had EXPIRED under local CPU starvation, with nobody else holding it,
  // reported as `wrong last sequence: 0`, was indistinguishable from a genuine takeover, and the
  // only holder there was ended itself. The verdict comes from RE-READING the key: `taken` exits so
  // the holder stays single, `gone` is repaired by an ATOMIC create (which arbitrates: if a
  // replacement got there first the create fails and THAT is the genuine loss), and `held`/`unknown`
  // keep serving. Overlap-guarded: two CAS attempts against the same cached revision would have the
  // second refused over a sequence the first legitimately moved, a conflict this daemon manufactures
  // itself and then reads as someone else's takeover.
  let renewInFlight = false;
  renew = setInterval(() => {
    if (stopping || renewInFlight) return;
    renewInFlight = true;
    void (async () => {
      try {
        // A renew with no owned revision is not a renew: this process already established that the
        // shard is someone else's and is on its way out. Attempting one would either fail noisily or,
        // worse, be graded as a lease question when ownership is already settled.
        if (revision === undefined) return;
        revision = await ep.renewDeliveryLease(shard, revision);
        // A SUCCESSFUL CAS RENEW IS PROOF OF OWNERSHIP, so it is also a re-arm point. Without this a
        // daemon that quiesced on `unknown` (the broker could not answer who owns the shard) would
        // stay silent forever once the broker came back: the `held` re-arm below only runs on the
        // failure path, and the failure path stops running as soon as renews succeed again. Quiesce
        // must be recoverable by the same evidence that makes it unnecessary.
        await resumeServing("it renewed its lease");
        noteLease("held", "renews its delivery lease again");
        return;
      } catch (renewError) {
        const why = (renewError as Error).message;
        // GO QUIET BEFORE ASKING. From here this process does not know whether the shard is still
        // its own, and a CAS on the lease row keeps one ROW, not one SERVER: across the re-read and
        // the re-acquire below, an un-quiesced daemon would still be consuming the fan-out durable,
        // still running the reader, and still answering ctl.delivery, so a replacement that won the
        // shard in that window would SPLIT the durable with it. A review finding, and the pre-fix
        // code did not have this window because it simply exited on the first renew failure.
        try {
          await ep.quiescePlane3();
          await served?.quiesce("the daemon stopped serving its shard while it re-checks the lease");
          // WITHDRAW THE READINESS CLAIM TOO. `ready` asserts the responder is up; it is now down, so
          // leaving it set would tell every `ensureDelivery` waiter in the space to keep waiting on a
          // daemon that is deliberately not answering. Best-effort: the renew that just failed means
          // the CAS may fail too, and staying quiet matters more than the flag being tidy. The row
          // itself is kept, the shard is still claimed, only the answering claim is withdrawn.
          if (revision !== undefined) {
            try { revision = await ep.markDeliveryLeaseNotReady(shard, revision); }
            catch { /* the row may have moved on; the ownership read below is what decides */ }
          }
          // ANNOUNCED, because an operator watching a stall needs to know the daemon stopped serving
          // on purpose rather than silently wedged, and because the live cell anchors on this line
          // to know when to start demanding that this process holds no Plane-3 bindings.
          noteQuiesce();
        }
        catch (e) { log.err(`! delivery: could not quiesce Plane-3 while checking the lease (${(e as Error).message})`); }
        const reading = await readOwnLease();
        switch (leaseAction(reading)) {
          case "keep-serving":
            // Still ours, or unanswerable. Only a PROVEN `held` re-arms: `unknown` stays quiet,
            // because not being able to ask is not permission to keep acting on the shard.
            if (mayServeOn(reading)) {
              // ADOPT THE BROKER'S REVISION before serving again. The failed renew may have landed
              // with its reply lost, so the cached token can be stale; re-arming on it would leave
              // every later CAS refused over this daemon's own write and manufacture the takeover
              // it is trying to rule out. The read just told us the sequence, use it.
              // Narrowed by the guard above: `mayServeOn` admits only `held`, which is the one
              // reading that carries a revision. Stated as an assert rather than a cast so a future
              // widening of `mayServeOn` fails here loudly instead of serving without a CAS token.
              if (reading.kind !== "held") throw new Error(`delivery: mayServeOn admitted a "${reading.kind}" reading, which carries no revision to serve on`);
              revision = reading.revision;
              await resumeServing("re-reading the key showed the lease is still its own");
            }
            noteLease(
              reading.kind === "held" ? "held-unrenewed" : "unknown",
              reading.kind === "held"
                ? `could not renew its lease (${why}) but the key is still its own; serving, retrying`
                // NOT "serving": the quiesce above is still in force on this branch, and `mayServeOn`
                // refuses `unknown`, so nothing re-armed. Saying "serving" here would describe the
                // pre-fix behaviour and hide the very state this repair introduced.
                : `could not renew its lease (${why}) or re-read it (${reading.kind === "unknown" ? reading.why : ""}); staying quiet, retrying until the broker answers`,
            );
            return;
          case "reacquire":
            try {
              revision = await ep.acquireDeliveryLease(shard);
              // Won the atomic create, so the shard is provably ours again: resume serving.
              await resumeServing(`it won the atomic create at revision ${revision}`);
              noteLease("held", `found its lease key gone (renew: ${why}) and re-acquired it at revision ${revision}`);
            } catch (e) {
              // Either way it exits WITHOUT a revision to release, or the exit could delete a
              // replacement's row. Only the create's expected-sequence refusal says a live lease that
              // is not ours exists, which is the genuine loss. Any other refusal, such as 10023 from
              // a store over its cap, leaves this process with no lease, and it is quoted as it came.
              revision = undefined;
              log.err(isCasLoss(e)
                ? `✗ delivery: lost the lease (${why}) and another daemon has taken shard ${shard} (${(e as Error).message}), exiting so the holder is single`
                : `✗ delivery: found its lease key for shard ${shard} gone (renew: ${why}) and could not re-acquire it (${(e as Error).message}); it serves only under its lease, so it exits`);
              shutdown(1, isCasLoss(e) ? "its lease, taken by another daemon" : "its lease, which it could not re-acquire");
            }
            return;
          case "exit":
            // Another daemon's row. Forget our revision first: releasing on the way out would delete
            // the holder's lease and turn a clean handover into an unheld shard.
            revision = undefined;
            log.err(
              `✗ delivery: the lease for shard ${shard} is held by ${reading.kind === "taken" ? reading.by : "another daemon"}, not by this process (renew: ${why}), exiting so the holder is single`,
            );
            shutdown(1, "its lease, taken by another daemon");
            return;
        }
      } finally {
        renewInFlight = false;
      }
    })();
  }, Math.max(1000, Math.floor(LEASE_TTL_MS / 2)));

  const nativeConnections = (): DeliveryNativeConnection[] => {
    const unsettled = (why: string) => new Error(`delivery connection inventory is unsettled: ${why}`);
    if (closePromise !== undefined) {
      if (!closedClean) throw unsettled("the context is closing, or its close did not succeed");
      // close() swallows each part's teardown fault, so each part is asked what it still holds.
      if (ep.nativeConnections().length > 0 || (membership?.nativeDataConnections().length ?? 0) > 0 || timerWriterConns.size > 0 || (served?.nativeConnections().length ?? 0) > 0)
        throw unsettled("the context closed but a connection has not closed");
      return [];
    }
    // While the writer is absent its retry loop is dialing, starting or backing off, so a
    // connection of its own may exist that nothing here can name yet.
    if (timerWriter === undefined || timerWriterConns.size !== 1) throw unsettled("the timer writer is not connected");
    if (membershipAttempt !== undefined) throw unsettled("the membership feed is starting");
    return [
      ...ep.nativeConnections().map((binding) => ({ label: "endpoint" as const, ...binding })),
      ...(membership?.nativeDataConnections() ?? []).map((binding) => ({ label: "membership-rw" as const, ...binding })),
      { label: "timer-writer" as const, ...timerWriter.native.binding() },
      ...(served?.nativeConnections() ?? []).map(({ label, binding }) => ({ label, ...binding })),
    ];
  };

  return {
    status: (): DeliveryStatus =>
      unavailable !== undefined ? { state: "unavailable", cause: unavailable } : { state: stopping ? "draining" : "ready" },
    close,
    ended,
    nativeConnections,
    target: { space, server, tls, root, serve: serveNames, store: store ?? workspaceSecretStore(root) },
  };
}
