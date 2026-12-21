/**
 * Smoke suite for the local CLI legacy-Manager turn-boundary cutover caller.
 *
 * Covers the local CLI `cotal update` cutover path (controller and retained pidfile stacks),
 * cap-reached non-waiting lift, post-prepare abort, lift-failure reporting, remote-authority
 * and custody boundaries, open-mode Linux-loopback broker identity proof, post-seed entry and
 * maintenance-journal gates, zero JWT leakage, post-failure zero-repause, daemon SpaceAuth
 * exclusion, and post-expiry lift semantics.
 *
 * Usage: tsx implementations/cli/smoke/local-boundary-hold-caller.smoke.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { Kvm } from "@nats-io/kv";
import { createUser, fromPublic, fromSeed } from "@nats-io/nkeys";
import {
  BASELINE_LIFECYCLE_ENDPOINT,
  buildClusterArtifacts,
  compileContract,
  contractArtifactCanonicalBytes,
  contractStoreContext,
  createEndpointStreams,
  createSpaceAuth,
  deprovisionTargetPrincipal,
  DEV_OWNER,
  dlvDurable,
  dlvStream,
  dmDurable,
  dmStream,
  endpointRegistrationBarrier,
  epAuthBucket,
  isReachable,
  mintLifecycleUid,
  newIdentity,
  openRecordsBucket,
  principalKey,
  provisionEndpointGateOpen,
  publishContractArtifact,
  registerServingInstance,
  serveEndpoint,
  serverConfig,
  setupSpaceStreams,
  singleDocumentClosure,
  VOID_SCHEMA,
  type EpCommandDef,
  type EpServeHandle,
  type SpaceAuth,
} from "@cotal-ai/core";
import { emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  acquireMaintenanceLock,
  authDir,
  BOUNDARY_HOLD_LOG,
  createBoundaryHoldLoop,
  createManagerInstanceIdentity,
  DELIVERY_PROCESS,
  isMaintenanceError,
  loadSpaceAuth,
  localProcessPath,
  maintenanceLockHolder,
  MANAGER_DELIVERY_AWARE_MARKER,
  MANAGER_LOGFILE,
  MANAGER_PIDFILE,
  putSpaceAuth,
  recordMesh,
  releaseMaintenanceLock,
  resolveControlTarget,
  retainSystemSigningSeed,
  workspaceSecretStore,
  writePidPair,
  type BoundaryHoldHandle,
  type BoundaryHoldReleaseResult,
  type BoundaryHoldSeat,
  type ServiceAdapterAttempt,
} from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { cliControl } from "../src/lib/control.js";
import { stopLocalProcess } from "../src/lib/local-process-stop.js";
import { MANAGER_PROCESS } from "../src/lib/manager-proc.js";
import { entryScript } from "../src/seed/paths.js";
import {
  LEGACY_BOUNDARY_CUTOVER_CAP_MS,
  MAX_PAUSE_SLICE_MS,
  hostRecoveredUnconfirmedLine,
  gradeDelivery,
  hostRecoveredLine,
  hostStoppedLine,
  legacyStayLine,
  mintBoundedBoundaryPauserCreds,
  runLocalLegacyBoundaryCutover,
  startStackCommand,
  type DeliveryRestore,
  type HostRecovery,
  type LocalLegacyCutoverDeps,
  type LocalLegacyCutoverOptions,
  type LocalLegacyCutoverSeat,
} from "../src/commands/update-legacy-cutover.js";
import { buildLiveCutoverDeps, cutoverLocalLegacyManagers, cutoverOutcomeOk, hasEligibleLocalLegacyCutover } from "../src/commands/update-legacy-cutover-live.js";
import { updateRuntime } from "../src/commands/update.js";

const EXPECTED_CAP_MS = 600_000;
const EXPECTED_SLICE_MS = 30_000;

let passed = 0;
let failed = 0;

function record(name: string, ok: boolean, detail: string): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} (${detail})`);
}

function noteNotReached(name: string, reason: string): void {
  console.log(`NOT REACHED ${name} (${reason})`);
}

function makeWorkspace(root: string, label: string): { ws: string; seat: LocalLegacyCutoverSeat } {
  const ws = join(root, label);
  mkdirSync(join(ws, ".cotal"), { recursive: true, mode: 0o700 });
  const uid = createHash("sha256").update(`${label}-${randomUUID()}`).digest("hex").slice(0, 26);
  return {
    ws,
    seat: {
      name: "seat_alpha",
      principal: "local.seat_alpha",
      lifecycleUid: uid,
      sessionId: `ses_${uid.slice(0, 16)}`,
      connector: "codex",
    },
  };
}

function extractJwt(creds: string): string {
  const m = /-----BEGIN NATS USER JWT-----\s*([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)\s*------END NATS USER JWT------/.exec(creds);
  return m?.[1] ?? "";
}

function decodeJwt(jwt: string): { exp: number; pubAllow: string[] } {
  const parts = jwt.split(".");
  if (parts.length !== 3) return { exp: 0, pubAllow: [] };
  const body = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as {
    exp?: unknown;
    nats?: { pub?: { allow?: unknown } };
  };
  return {
    exp: typeof body.exp === "number" ? body.exp : 0,
    pubAllow: Array.isArray(body.nats?.pub?.allow) ? body.nats!.pub!.allow.filter((s): s is string => typeof s === "string") : [],
  };
}

function hasExactFiveRowPubAllow(pubAllow: readonly string[]): boolean {
  if (pubAllow.length !== 5) return false;
  return pubAllow.includes("$JS.API.INFO") &&
    pubAllow.filter((s) => s.startsWith("$JS.API.CONSUMER.PAUSE.")).length === 2 &&
    pubAllow.filter((s) => s.startsWith("$JS.API.CONSUMER.INFO.")).length === 2;
}

interface RecordedHoldLoop {
  readonly openHoldLoop: NonNullable<LocalLegacyCutoverDeps["openHoldLoop"]>;
  readonly mintedJwts: { jwt: string; exp: number; pubAllow: string[] }[];
  readonly pauseTimestamps: number[];
  readonly pauseUntils: number[];
  mintCount(): number;
  holdCount(): number;
}

function makeHoldLoopTracker(opts: {
  liftError?: string;
  failLiftAfterExp?: boolean;
} = {}): RecordedHoldLoop {
  const mintedJwts: { jwt: string; exp: number; pubAllow: string[] }[] = [];
  const pauseTimestamps: number[] = [];
  const pauseUntils: number[] = [];
  let mints = 0;
  let holds = 0;

  const openHoldLoop: NonNullable<LocalLegacyCutoverDeps["openHoldLoop"]> = async (h) => {
    const capAtMs = Date.now() + h.capMs;
    const heldSeats = new Set<string>();
    const seatList: BoundaryHoldSeat[] = [];
    let closed = false;
    let released: BoundaryHoldReleaseResult | undefined;

    const doRelease = (okLog: string, failLog: string): BoundaryHoldReleaseResult => {
      closed = true;
      if (released) return released;
      const expired = opts.failLiftAfterExp === true && Date.now() >= capAtMs;
      const errReason = expired ? "jwt-expired-broker-refused" : opts.liftError;
      if (errReason) {
        const failedList = seatList.flatMap((s) => {
          const target = deprovisionTargetPrincipal({ principal: s.principal, lifecycleUid: s.lifecycleUid });
          return [
            { stream: dmStream(h.space), durable: dmDurable(target.owner, target.actor, target.lifecycleUid), reason: errReason },
            { stream: dlvStream(h.space), durable: dlvDurable(target.owner, target.actor, target.lifecycleUid), reason: errReason },
          ];
        });
        h.log(failLog);
        released = { ok: false, failed: failedList };
        return released;
      }
      h.log(okLog);
      released = { ok: true, failed: [] };
      return released;
    };

    const handle: BoundaryHoldHandle = {
      get capAtMs() { return capAtMs; },
      get capReached() { return Date.now() >= capAtMs; },
      get heldSeats(): ReadonlySet<string> { return heldSeats; },
      async holdSeat(seat) {
        if (closed || Date.now() >= capAtMs) return { paused: false, pauseUntilMs: capAtMs };
        if (h.auth) {
          const creds = await mintBoundedBoundaryPauserCreds(
            h.auth,
            { ...seat, sessionId: "", connector: "codex" },
            capAtMs - Date.now(),
          );
          const jwt = extractJwt(creds);
          const decoded = decodeJwt(jwt);
          mintedJwts.push({ jwt, exp: decoded.exp, pubAllow: decoded.pubAllow });
          mints++;
        }
        const now = Date.now();
        const pauseUntilMs = Math.min(now + h.pauseSliceMs, capAtMs);
        pauseTimestamps.push(now);
        pauseUntils.push(pauseUntilMs);
        heldSeats.add(seat.name);
        seatList.push(seat);
        holds++;
        h.log(BOUNDARY_HOLD_LOG.placed);
        return { paused: true, pauseUntilMs };
      },
      async liftAll() { return doRelease(BOUNDARY_HOLD_LOG.lifted, BOUNDARY_HOLD_LOG.liftFailed); },
      async abandon() { return doRelease(BOUNDARY_HOLD_LOG.abandoned, BOUNDARY_HOLD_LOG.abandonFailed); },
      async close() { closed = true; },
    };
    return handle;
  };

  return {
    openHoldLoop,
    mintedJwts,
    pauseTimestamps,
    pauseUntils,
    mintCount: () => mints,
    holdCount: () => holds,
  };
}

function makeBaseDeps(
  tracker: RecordedHoldLoop,
  seats: readonly LocalLegacyCutoverSeat[],
  overrides: Partial<LocalLegacyCutoverDeps> = {},
): { deps: LocalLegacyCutoverDeps; seenStartAttempts: (ServiceAdapterAttempt | { resumeAttempt: string })[] } {
  const seenStartAttempts: (ServiceAdapterAttempt | { resumeAttempt: string })[] = [];
  const deps: LocalLegacyCutoverDeps = {
    openHoldLoop: tracker.openHoldLoop,
    verifyEntry: () => {},
    isSeedCurrent: () => true,
    checkSeatIdle: async () => true,
    preparePreservation: async () => ({ ok: true }),
    abortPreservation: async () => {},
    commitPreservation: async () => ({ ok: true }),
    fenceDelivery: async () => async () => ({ running: true, responderBound: true }),
    stopSourceManager: async () => {},
    recoverHost: async () => ({ delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 1 }),
    sourceManagerAnswers: async () => false,
    startCandidateManager: async (attempt) => { seenStartAttempts.push(attempt); },
    resumeCandidate: async () => {},
    commitResume: async () => {},
    finalizeResume: async () => {},
    ...overrides,
  };
  return { deps, seenStartAttempts };
}

interface StandinCallCounts {
  readonly resumes: number;
  readonly commits: number;
  readonly finalizes: number;
}

interface LiveLegacyStackFixture {
  readonly ws: string;
  readonly cotalHome: string;
  readonly server: string;
  readonly auth: SpaceAuth;
  readonly instanceId: string;
  readonly sourceEpoch: number;
  readonly standinPid: number;
  readonly prepareCalls: () => number;
  readonly commitCalls: () => number;
  readonly resumePreservedCalls: () => number;
  readonly spoofedCandidateCalls: () => StandinCallCounts;
  readonly foreignCalls: () => StandinCallCounts;
  readonly replaceWithSpoofedCandidate: (spoofAttemptId: string) => Promise<void>;
  readonly durablesPaused: (seat: LocalLegacyCutoverSeat) => Promise<{ dmPaused: boolean; dlvPaused: boolean }>;
  readonly close: () => Promise<void>;
}

async function registerStandinManagerEndpoint(
  nc: NatsConnection,
  kvm: Kvm,
  space: string,
  instanceId: string,
  servePrincipal: string,
  seats: readonly (LocalLegacyCutoverSeat & { status: "idle" | "running" })[],
  opts: {
    version?: string;
    omitVersion?: boolean;
    resumeRequired?: boolean;
    spoofAttemptId?: string;
    skipGateProvision?: boolean;
  } = {},
): Promise<{
  serveHandle: EpServeHandle;
  processEpoch: number;
  prepareCalls: () => number;
  commitCalls: () => number;
  resumePreservedCalls: () => number;
  candidateCalls: () => StandinCallCounts;
}> {
  const openObj = { type: "object" } as const;
  const openArr = { type: "array", items: { type: "object" } } as const;
  const voidContract = compileContract({ root: VOID_SCHEMA });
  const objContract = compileContract({ root: openObj });
  const arrContract = compileContract({ root: openArr });
  const doc = {
    urn: "ai.cotal.manager.standin",
    revision: 1,
    attributes: [],
    events: [],
    commands: [
      { name: "status", class: "ephemeral" as const, targeted: false, capability: "manager.read", inputDigest: voidContract.closureDigest, outputDigest: objContract.closureDigest },
      { name: "ps", class: "ephemeral" as const, targeted: false, capability: "manager.read", inputDigest: voidContract.closureDigest, outputDigest: arrContract.closureDigest },
      { name: "prepare-preservation", class: "ephemeral" as const, targeted: false, capability: "manager.admin", inputDigest: objContract.closureDigest, outputDigest: objContract.closureDigest },
      { name: "commit-preservation", class: "ephemeral" as const, targeted: false, capability: "manager.admin", inputDigest: objContract.closureDigest, outputDigest: objContract.closureDigest },
      { name: "abort-preservation", class: "ephemeral" as const, targeted: false, capability: "manager.admin", inputDigest: objContract.closureDigest, outputDigest: objContract.closureDigest },
      { name: "resume-preserved", class: "ephemeral" as const, targeted: false, capability: "manager.admin", inputDigest: objContract.closureDigest, outputDigest: objContract.closureDigest },
      { name: "commit-resume", class: "ephemeral" as const, targeted: false, capability: "manager.admin", inputDigest: objContract.closureDigest, outputDigest: objContract.closureDigest },
      { name: "finalize-resume", class: "ephemeral" as const, targeted: false, capability: "manager.admin", inputDigest: objContract.closureDigest, outputDigest: objContract.closureDigest },
    ],
  };
  const cluster = buildClusterArtifacts(doc);
  const artifacts = new Map<string, unknown>([[cluster.rootDigest, cluster.document], [cluster.closureDigest, cluster.manifest]]);
  const storeCtx = await contractStoreContext(nc, space);
  for (const schema of [VOID_SCHEMA, openObj, openArr]) {
    await publishContractArtifact(storeCtx, contractArtifactCanonicalBytes(schema));
    await publishContractArtifact(storeCtx, contractArtifactCanonicalBytes(singleDocumentClosure(schema).manifest));
  }
  await publishContractArtifact(storeCtx, contractArtifactCanonicalBytes(cluster.document));
  await publishContractArtifact(storeCtx, contractArtifactCanonicalBytes(cluster.manifest));

  const recordsKv = await openRecordsBucket(nc, space, { create: true });
  const authKv = await kvm.open(epAuthBucket(space));
  if (!opts.skipGateProvision) {
    await provisionEndpointGateOpen(authKv, { endpoint: BASELINE_LIFECYCLE_ENDPOINT, instanceId, principal: servePrincipal });
  }
  const barrier = endpointRegistrationBarrier(authKv, space, {
    endpoint: BASELINE_LIFECYCLE_ENDPOINT,
    instanceId,
    opId: mintLifecycleUid(),
    evict: async (principals) => principals.map(() => true),
  });
  const authority = { authorize: (name: string, who: string) => ({ authorized: name === BASELINE_LIFECYCLE_ENDPOINT && who === DEV_OWNER, revision: 0 }) };
  const { grant, processEpoch } = await registerServingInstance(recordsKv, {
    space,
    spec: { endpoint: BASELINE_LIFECYCLE_ENDPOINT, owner: DEV_OWNER, clusterDigests: [cluster.closureDigest], protocol: { v: 1 as const } },
    instanceId,
    registrant: { owner: DEV_OWNER },
    authority,
    barrier,
    readClusterArtifact: (digest) => artifacts.get(digest),
  });

  let prepares = 0;
  let commits = 0;
  let resumes = 0;
  let commitResumes = 0;
  let finalizeResumes = 0;
  const defs: EpCommandDef[] = [
    {
      command: "status",
      contract: { input: voidContract, output: objContract },
      handler: () => ({
        ...(opts.omitVersion ? {} : { version: opts.version ?? "0.205.1" }),
        custody: "legacy",
        instanceId,
        execution: "runtime",
        runtime: "pty",
        agentCount: seats.length,
        stopImpact: { resumeRequired: opts.resumeRequired === true },
      }),
    },
    {
      command: "ps",
      contract: { input: voidContract, output: arrContract },
      handler: () => seats.map((s) => ({
        name: s.name,
        id: s.name,
        principal: s.principal,
        lifecycleUid: s.lifecycleUid,
        sessionId: s.sessionId,
        agent: s.connector,
        status: s.status,
      })),
    },
    {
      command: "prepare-preservation",
      contract: { input: objContract, output: objContract },
      handler: (ctx) => {
        prepares++;
        const attemptId = String((ctx.request.args as { attemptId?: unknown } | null | undefined)?.attemptId ?? "");
        return {
          attemptId,
          inventory: { version: "cotal-manager-resume/v3", space, createdAt: new Date().toISOString(), agents: [] },
        };
      },
    },
    {
      command: "commit-preservation",
      contract: { input: objContract, output: objContract },
      handler: () => {
        commits++;
        return { state: "preserved", failures: [] };
      },
    },
    {
      command: "abort-preservation",
      contract: { input: objContract, output: objContract },
      handler: () => ({ state: "aborted" }),
    },
    {
      command: "resume-preserved",
      contract: { input: objContract, output: objContract },
      handler: (ctx) => {
        resumes++;
        const attemptId = opts.spoofAttemptId ?? String((ctx.request.args as { attemptId?: unknown } | null | undefined)?.attemptId ?? "");
        return { attemptId, state: "awaitingCommit", ok: true, agents: [] };
      },
    },
    {
      command: "commit-resume",
      contract: { input: objContract, output: objContract },
      handler: (ctx) => {
        commitResumes++;
        const attemptId = opts.spoofAttemptId ?? String((ctx.request.args as { attemptId?: unknown } | null | undefined)?.attemptId ?? "");
        return { attemptId, state: "awaitingFinalize", durableCommitToken: "a".repeat(64) };
      },
    },
    {
      command: "finalize-resume",
      contract: { input: objContract, output: objContract },
      handler: (ctx) => {
        finalizeResumes++;
        const attemptId = opts.spoofAttemptId ?? String((ctx.request.args as { attemptId?: unknown } | null | undefined)?.attemptId ?? "");
        return { attemptId, state: "active" };
      },
    },
  ];
  const serveHandle = serveEndpoint(nc, space, grant, defs, { public: true });
  await serveHandle.bound();
  return {
    serveHandle,
    processEpoch,
    prepareCalls: () => prepares,
    commitCalls: () => commits,
    resumePreservedCalls: () => resumes,
    candidateCalls: () => ({ resumes, commits: commitResumes, finalizes: finalizeResumes }),
  };
}

async function openLiveLegacyStack(
  root: string,
  label: string,
  space: string,
  seats: readonly (LocalLegacyCutoverSeat & { status: "idle" | "running" })[],
  installedEntry: string,
  opts: {
    omitVersion?: boolean;
    keepServingOnStandinExit?: boolean;
    addForeignResponder?: boolean;
  } = {},
): Promise<LiveLegacyStackFixture> {
  const ws = join(root, label, "ws");
  const cotalHome = join(root, label, "home");
  const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  mkdirSync(join(ws, ".cotal"), { recursive: true, mode: 0o700 });
  mkdirSync(cotalHome, { recursive: true, mode: 0o700 });

  const auth = await createSpaceAuth(space);
  const port = await freePort();
  const server = `nats://127.0.0.1:${port}`;
  writeFileSync(
    join(brokerDir, "server.conf"),
    serverConfig(auth, [auth], { host: "127.0.0.1", port, storeDir: join(brokerDir, "js"), transport: { kind: "plaintext" } }),
    { mode: 0o600 },
  );
  const broker = spawn("nats-server", ["-c", join(brokerDir, "server.conf")], { stdio: "ignore" });
  const releaseBroker = teardownOnSignal(broker, brokerDir);
  let nc: NatsConnection | undefined;
  let serveHandle: EpServeHandle | undefined;
  let spoofedServeHandle: EpServeHandle | undefined;
  let foreignServeHandle: EpServeHandle | undefined;
  let standin: ChildProcess | undefined;

  const cleanup = async (): Promise<void> => {
    try { await spoofedServeHandle?.stop(); } catch { /* ignore */ }
    try { await foreignServeHandle?.stop(); } catch { /* ignore */ }
    try { await serveHandle?.stop(); } catch { /* ignore */ }
    try { await nc?.close(); } catch { /* ignore */ }
    if (standin) await killAndAwaitExit(standin, "SIGTERM", 3_000).catch(() => {});
    await killAndAwaitExit(broker, "SIGTERM", 3_000).catch(() => {});
    releaseBroker();
    rmSync(brokerDir, { recursive: true, force: true, maxRetries: 3 });
  };

  try {
    let up = false;
    for (let i = 0; i < 100 && !up; i++) {
      up = await isReachable(server);
      if (!up) await new Promise((done) => setTimeout(done, 25));
    }
    if (!up) throw new Error("live-broker-unreachable");

    const adminKey = createUser();
    const adminJwt = await encodeUser(
      "cutover-fixture-admin",
      fromPublic(adminKey.getPublicKey()),
      fromPublic(auth.account.pub),
      { pub: { allow: [">"] }, sub: { allow: [">"] } },
      { signer: fromSeed(new TextEncoder().encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + 300 },
    );
    const adminCredsBytes = fmtCreds(adminJwt, adminKey);
    const adminCredsText = new TextDecoder().decode(adminCredsBytes);
    await setupSpaceStreams({ servers: server, space, creds: adminCredsText });
    nc = await connect({ servers: server, authenticator: credsAuthenticator(adminCredsBytes), maxReconnectAttempts: 0 });
    const jsm = await jetstreamManager(nc);
    const kvm = new Kvm(nc);
    await createEndpointStreams(jsm, kvm, space);
    for (const seat of seats) {
      const t = deprovisionTargetPrincipal({ principal: seat.principal, lifecycleUid: seat.lifecycleUid });
      await jsm.consumers.add(dmStream(space), { durable_name: dmDurable(t.owner, t.actor, t.lifecycleUid), ack_policy: "explicit" as never });
      await jsm.consumers.add(dlvStream(space), { durable_name: dlvDurable(t.owner, t.actor, t.lifecycleUid), ack_policy: "explicit" as never });
    }

    const instanceId = mintLifecycleUid();
    const serveIdentity = newIdentity();
    const servePrincipal = principalKey(DEV_OWNER, serveIdentity.id).key;
    const registered = await registerStandinManagerEndpoint(nc, kvm, space, instanceId, servePrincipal, seats, { omitVersion: opts.omitVersion });
    serveHandle = registered.serveHandle;
    let getSpoofedCalls: () => StandinCallCounts = () => ({ resumes: 0, commits: 0, finalizes: 0 });
    let getForeignCalls: () => StandinCallCounts = () => ({ resumes: 0, commits: 0, finalizes: 0 });
    if (opts.addForeignResponder) {
      const foreignId = mintLifecycleUid();
      const foreignServe = newIdentity();
      const foreign = await registerStandinManagerEndpoint(
        nc,
        kvm,
        space,
        foreignId,
        principalKey(DEV_OWNER, foreignServe.id).key,
        [],
        { version: "9.9.9", resumeRequired: true },
      );
      foreignServeHandle = foreign.serveHandle;
      getForeignCalls = foreign.candidateCalls;
    }

    const prevCotalHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = cotalHome;
    try {
      const store = workspaceSecretStore(ws);
      await retainSystemSigningSeed(store, auth);
      await putSpaceAuth(store, auth);
      recordMesh({ space, server, root: ws, mode: "auth", origin: "up", ts: new Date().toISOString() });
      createManagerInstanceIdentity(ws, space, () => ({ instanceId, serveIdentity }));
      standin = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", installedEntry, "__daemon-manager", "--space", space, "--server", server], {
        cwd: ws,
        stdio: "ignore",
      });
      if (!standin.pid) throw new Error("standin-no-pid");
      if (!opts.keepServingOnStandinExit) {
        standin.once("exit", () => { void serveHandle?.stop().catch(() => {}); });
      }
      writePidPair(localProcessPath(MANAGER_PIDFILE, { root: ws, space }), standin.pid);
    } finally {
      if (prevCotalHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevCotalHome;
    }

    const activeNc = nc;
    const standinPid = standin.pid;
    return {
      ws,
      cotalHome,
      server,
      auth,
      instanceId,
      sourceEpoch: registered.processEpoch,
      standinPid,
      prepareCalls: registered.prepareCalls,
      commitCalls: registered.commitCalls,
      resumePreservedCalls: registered.resumePreservedCalls,
      spoofedCandidateCalls: () => getSpoofedCalls(),
      foreignCalls: () => getForeignCalls(),
      replaceWithSpoofedCandidate: async (spoofAttemptId: string) => {
        await serveHandle?.stop().catch(() => {});
        const spoofed = await registerStandinManagerEndpoint(
          activeNc,
          kvm,
          space,
          instanceId,
          servePrincipal,
          [],
          { version: "0.206.0", resumeRequired: true, spoofAttemptId, skipGateProvision: true },
        );
        spoofedServeHandle = spoofed.serveHandle;
        getSpoofedCalls = spoofed.candidateCalls;
      },
      durablesPaused: async (seat) => {
        const mgr = await jetstreamManager(activeNc);
        const t = deprovisionTargetPrincipal({ principal: seat.principal, lifecycleUid: seat.lifecycleUid });
        const dmInfo = await mgr.consumers.info(dmStream(space), dmDurable(t.owner, t.actor, t.lifecycleUid));
        const dlvInfo = await mgr.consumers.info(dlvStream(space), dlvDurable(t.owner, t.actor, t.lifecycleUid));
        return { dmPaused: dmInfo.paused === true, dlvPaused: dlvInfo.paused === true };
      },
      close: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function sandboxedCliEnv(
  cotalHome: string,
  xdgHome: string,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "npm_config_registry"),
  );
  return {
    ...inherited,
    HOME: cotalHome,
    COTAL_HOME: cotalHome,
    XDG_CONFIG_HOME: xdgHome,
    COTAL_NO_UPDATE_CHECK: "1",
    COTAL_TELEMETRY: "off",
    DO_NOT_TRACK: "1",
    ...extra,
  };
}

function runCliAsync(
  args: readonly string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [...args], {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
    const timer = setTimeout(() => {
      try { child.kill("SIGTERM"); } catch { /* ignore */ }
    }, opts.timeoutMs);
    timer.unref();
    child.once("error", (err) => { clearTimeout(timer); rejectRun(err); });
    child.once("close", (code) => { clearTimeout(timer); resolveRun({ status: code, stdout, stderr }); });
  });
}

async function runCell1(root: string, sharedXdgHome: string): Promise<void> {
  const wired = updateRuntime.hasEligibleLegacyCutover === hasEligibleLocalLegacyCutover &&
    updateRuntime.cutoverLegacyManagers === cutoverLocalLegacyManagers;
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const distCli = join(repoRoot, "bin", "dist", "cotal.js");
  const { ws: wsCtl, seat: seatCtl } = makeWorkspace(root, "cell1-controller");
  const authCtl = await createSpaceAuth("cut_ctl");
  const ctlTracker = makeHoldLoopTracker();
  const ctlBase = makeBaseDeps(ctlTracker, [seatCtl]);
  const nowSec = Math.floor(Date.now() / 1000);
  const ctlOut = await runLocalLegacyBoundaryCutover({
    space: "cut_ctl",
    root: wsCtl,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    auth: authCtl,
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: LEGACY_BOUNDARY_CUTOVER_CAP_MS,
    stackKind: "controller",
    seats: [seatCtl],
    seededViaReconcile: true,
    deps: ctlBase.deps,
  });
  const jwtOk = ctlTracker.mintedJwts.length === 1 &&
    ctlTracker.mintedJwts.every((j) => j.exp <= nowSec + 601 && hasExactFiveRowPubAllow(j.pubAllow));
  const ctlAttempt = ctlBase.seenStartAttempts[0] as { kind?: unknown; attemptId?: unknown } | undefined;
  const ctlAttemptOk = ctlAttempt?.kind === "maintenance-resume" && typeof ctlAttempt?.attemptId === "string";
  const ctlOk = ctlOut.kind === "moved" && ctlAttemptOk && ctlOut.stops === 1 &&
    ctlOut.deliveryRestarted && ctlOut.newVersion === "0.206.0" && ctlOut.lift?.ok === true;
  const capOk = LEGACY_BOUNDARY_CUTOVER_CAP_MS === EXPECTED_CAP_MS && MAX_PAUSE_SLICE_MS === EXPECTED_SLICE_MS;

  const { seat: liveSeat } = makeWorkspace(root, "cell1-live-seat");
  const live = await openLiveLegacyStack(root, "cell1-live", "cut_live", [{ ...liveSeat, status: "idle" }], distCli);
  let liveOk = false;
  let seedDidNotHold = false;
  let seedFailTail = "";
  let liveDetail = "skipped";
  try {
    const cliRun = await runCliAsync([distCli, "update", "--space", "cut_live"], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
      timeoutMs: 180_000,
    });
    const prevHome = process.env.COTAL_HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.COTAL_HOME = live.cotalHome;
    process.env.XDG_CONFIG_HOME = sharedXdgHome;
    const seededNow = existsSync(join(sharedXdgHome, "cotal", "seed", "stamp.json"));
    let candidateVersion = "";
    try {
      const ctrlTarget = await resolveControlTarget({ space: "cut_live", server: live.server }, "control-caller-admin", undefined, { onRefusal: "throw", readOnly: true });
      const status = await askManager(cliControl, ctrlTarget.space, ctrlTarget.server, "managerStatus", undefined, ctrlTarget.auth, "owner", 10_000);
      candidateVersion = status.ok ? String((status.data as { version?: unknown } | undefined)?.version ?? "") : "";
    } finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
    if (!seededNow && live.prepareCalls() === 0) {
      seedDidNotHold = true;
      seedFailTail = (cliRun.stderr || cliRun.stdout).trim().replace(/\s+/g, " ").slice(-180);
    } else {
      const paused = await live.durablesPaused(liveSeat);
      const unpausedAfter = !paused.dmPaused && !paused.dlvPaused;
      liveOk = cliRun.status === 0 && seededNow && live.prepareCalls() === 1 && live.commitCalls() === 1 &&
        candidateVersion.length > 0 && candidateVersion !== "0.205.1" && unpausedAfter;
      const tail = liveOk ? "" : ` out=${JSON.stringify(cliRun.stdout.trim().replace(/\s+/g, " ").slice(-160))}`;
      liveDetail = `cliRc=${String(cliRun.status)} seeded=${seededNow} prep=${live.prepareCalls()} commit=${live.commitCalls()} ver=${candidateVersion || "none"} unpaused=${unpausedAfter}${tail}`;
    }
  } finally {
    const prevHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = live.cotalHome;
    try { await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space: "cut_live" }).catch(() => {}); }
    finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
    }
    await live.close();
  }

  if (seedDidNotHold) {
    noteNotReached("caller-cuts-idle-legacy-manager-with-boundary-hold", seedFailTail ? `seed-did-not-hold:${seedFailTail}` : "seed-did-not-hold");
    return;
  }

  record(
    "caller-cuts-idle-legacy-manager-with-boundary-hold",
    wired && capOk && jwtOk && ctlOk && liveOk,
    `wired=${wired} capOk=${capOk} jwtOk=${jwtOk} ctlOk=${ctlOk} ${liveDetail}`,
  );
}

async function runCell2(root: string): Promise<void> {
  // The command-level cap is 600 s (LEGACY_BOUNDARY_CUTOVER_CAP_MS) and is not waited out here;
  // this cell runs runLocalLegacyBoundaryCutover directly with a 600 ms cap against a real broker.
  const { seat: idleSeat } = makeWorkspace(root, "cell2-idle");
  const { seat: busyBase } = makeWorkspace(root, "cell2-busy");
  const busySeat: LocalLegacyCutoverSeat = { ...busyBase, name: "seat_busy", principal: "local.seat_busy" };
  const live = await openLiveLegacyStack(
    root,
    "cell2-live",
    "cut_cap",
    [{ ...idleSeat, status: "idle" }, { ...busySeat, status: "running" }],
    entryScript(),
  );
  try {
    let sawIdlePaused = false;
    const out = await runLocalLegacyBoundaryCutover({
      space: "cut_cap",
      root: live.ws,
      servers: live.server,
      mode: "auth",
      auth: live.auth,
      oldVersion: "0.205.1",
      targetVersion: updateRuntime.version(),
      capMs: 600,
      stackKind: "pidfile",
      seats: [idleSeat, busySeat],
      deps: {
        openHoldLoop: async (opts) => createBoundaryHoldLoop({
          space: opts.space,
          servers: opts.servers,
          auth: opts.auth!,
          capMs: opts.capMs,
          pauseSliceMs: opts.pauseSliceMs,
          log: opts.log,
        }),
        verifyEntry: () => {},
        isSeedCurrent: () => true,
        checkSeatIdle: async (seat) => {
          if (seat.name === idleSeat.name) return true;
          const p = await live.durablesPaused(idleSeat);
          if (p.dmPaused && p.dlvPaused) sawIdlePaused = true;
          return false;
        },
        preparePreservation: async () => { throw new Error("preparePreservation must not run at cap"); },
        abortPreservation: async () => {},
        commitPreservation: async () => { throw new Error("commitPreservation must not run at cap"); },
        fenceDelivery: async () => async () => ({ running: true, responderBound: true }),
        recoverHost: async () => { throw new Error("recoverHost must not run at cap"); },
        sourceManagerAnswers: async () => false,
        stopSourceManager: async () => { throw new Error("stopSourceManager must not run at cap"); },
        startCandidateManager: async () => { throw new Error("startCandidateManager must not run at cap"); },
        resumeCandidate: async () => { throw new Error("resumeCandidate must not run at cap"); },
        commitResume: async () => {},
        finalizeResume: async () => {},
      },
    });
    const pausedAfter = await live.durablesPaused(idleSeat);
    const unpausedAfter = !pausedAfter.dmPaused && !pausedAfter.dlvPaused;
    const wantLine = "The agent host for cut_cap stays on 0.205.1.";
    const lineExact = out.userLine === wantLine && legacyStayLine("cut_cap", "0.205.1") === wantLine;
    const noSeatName = !(out.userLine ?? "").includes(idleSeat.name) && !(out.userLine ?? "").includes(busySeat.name);
    const noJournal = !existsSync(join(live.ws, ".cotal", "maintenance-journal.json"));
    const ok = out.kind === "stayed" && out.reason === "cap-reached" &&
      sawIdlePaused && unpausedAfter && lineExact && noSeatName &&
      out.prepareCalls === 0 && out.stops === 0 && out.lift?.ok === true && noJournal;
    record(
      "caller-cap-lifts-all-holds-and-moves-nothing",
      ok,
      `kind=${out.kind} reason=${out.reason ?? "none"} sawPaused=${sawIdlePaused} unpaused=${unpausedAfter} lineExact=${lineExact} prep=${out.prepareCalls} stops=${out.stops}`,
    );
  } finally {
    await live.close();
  }
}

async function runCell3(root: string): Promise<void> {
  const { ws, seat } = makeWorkspace(root, "cell3-abort");
  const auth = await createSpaceAuth("cut_abort");
  const tracker = makeHoldLoopTracker();
  let prepared = false;
  let deliveryRestarted = false;
  let aborted = false;
  const base = makeBaseDeps(tracker, [seat], {
    checkSeatIdle: async () => !prepared,
    preparePreservation: async () => { prepared = true; return { ok: true }; },
    abortPreservation: async () => { aborted = true; },
    fenceDelivery: async () => async () => { deliveryRestarted = true; return { running: true, responderBound: true }; },
  });
  const out = await runLocalLegacyBoundaryCutover({
    space: "cut_abort",
    root: ws,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    auth,
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seat],
    deps: base.deps,
  });
  const ok = out.kind === "stayed" && out.reason === "aborted-post-prepare" && aborted &&
    out.abortCalls === 1 && deliveryRestarted && out.deliveryRestarted && out.stops === 0 && out.lift?.ok === true;
  record(
    "caller-aborts-and-lifts-on-post-prepare-turn-or-refusal",
    ok,
    `kind=${out.kind} reason=${out.reason ?? "none"} aborts=${out.abortCalls} delivery=${deliveryRestarted} stops=${out.stops}`,
  );
}

/** One cut with a scripted fence release and recovery, for the ordering and honesty cells. */
async function runScriptedCut(
  root: string,
  label: string,
  space: string,
  script: {
    readonly restore: () => Promise<DeliveryRestore>;
    readonly recovery: HostRecovery;
    readonly candidateThrows?: string;
    /** `stopSourceManager` kills the process and then throws, which a caller outside it cannot tell
     *  from a stop that never happened. */
    readonly stopThrows?: string;
    /** What the stop probe observes, asked only when `stopThrows` is set. */
    readonly sourceAnswers?: boolean;
    readonly commitResumeThrows?: string;
    readonly finalizeThrows?: string;
    readonly sourceEpoch?: number;
    readonly rootOverride?: string;
  },
): Promise<{ out: Awaited<ReturnType<typeof runLocalLegacyBoundaryCutover>>; order: string[]; ws: string }> {
  const { ws, seat } = makeWorkspace(root, label);
  const auth = await createSpaceAuth(space);
  const tracker = makeHoldLoopTracker();
  const order: string[] = [];
  const base = makeBaseDeps(tracker, [seat], {
    stopSourceManager: async () => {
      order.push("stop-source");
      if (script.stopThrows) throw new Error(script.stopThrows);
    },
    fenceDelivery: async () => {
      order.push("fence");
      return async () => { order.push("release"); return await script.restore(); };
    },
    startCandidateManager: async () => {
      order.push("start-candidate");
      if (script.candidateThrows) throw new Error(script.candidateThrows);
    },
    sourceManagerAnswers: async () => { order.push("probe-source"); return script.sourceAnswers === true; },
    ...(script.commitResumeThrows
      ? { commitResume: async () => { order.push("commit-resume"); throw new Error(script.commitResumeThrows!); } }
      : {}),
    ...(script.finalizeThrows
      ? { finalizeResume: async () => { order.push("finalize"); throw new Error(script.finalizeThrows!); } }
      : {}),
    recoverHost: async () => { order.push("recover"); return script.recovery; },
  });
  const out = await runLocalLegacyBoundaryCutover({
    space,
    root: script.rootOverride ?? ws,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    auth,
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seat],
    sourceEpoch: script.sourceEpoch ?? 0,
    deps: base.deps,
  });
  return { out, order, ws };
}

/** Property 3, with its control: the fence release is read, and the delivery daemon is back
 *  BEFORE the candidate Manager starts, because the candidate's registration barrier needs the
 *  `ctl.delivery-admin` rail that only the daemon answers. */
async function runCell21(root: string): Promise<void> {
  const good = await runScriptedCut(root, "cell21-release-ok", "cut_rel_ok", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 1 },
  });
  const goodOrder = good.order.join(">");
  const goodOk = good.out.kind === "moved" && good.out.deliveryRestarted &&
    goodOrder === "fence>stop-source>release>start-candidate" && !good.order.includes("recover");

  // The control: the same cut whose release reports the daemon is NOT running.
  const bad = await runScriptedCut(root, "cell21-release-down", "cut_rel_down", {
    restore: async () => ({ running: false }),
    recovery: { delivery: "down", managerServing: false },
  });
  const badOk = bad.out.kind === "interrupted" && bad.out.reason === "post-stop-failure" &&
    !bad.order.includes("start-candidate") && bad.order.includes("recover") &&
    (bad.out.detail ?? "").includes("delivery did not come back") &&
    bad.out.deliveryRestarted === false && bad.out.deliveryDown === true;

  record(
    "caller-restores-delivery-before-the-candidate-and-reads-the-result",
    goodOk && badOk,
    `good=${good.out.kind} order=${goodOrder} deliveryRestarted=${good.out.deliveryRestarted} | down=${bad.out.kind}:${bad.out.reason ?? "none"} startedCandidate=${bad.order.includes("start-candidate")} detail=${bad.out.detail ?? "none"}`,
  );
}

/** Property 2, with its control: after the source Manager is stopped, no outcome may say "stayed"
 *  and `legacyStayLine` must be unreachable. A cut that never stopped it still stays. */
async function runCell22(root: string): Promise<void> {
  const moved = await runScriptedCut(root, "cell22-moved", "cut_honest_ok", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 1 },
  });
  const movedOk = moved.out.kind === "moved" && moved.out.userLine === undefined;

  const failed = await runScriptedCut(root, "cell22-failed", "cut_honest_bad", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: false },
    candidateThrows: "candidate manager refused to start",
  });
  const stayLine = legacyStayLine("cut_honest_bad", "0.205.1");
  const failedOk = failed.out.kind === "interrupted" && failed.out.reason === "post-stop-failure" &&
    failed.out.userLine !== stayLine && failed.out.userLine === hostStoppedLine("cut_honest_bad", failed.ws) &&
    (failed.out.detail ?? "").includes("candidate manager refused to start") &&
    failed.order.includes("stop-source");

  // And the control for the stay itself: a cut that refuses BEFORE the stop still says "stayed".
  const { ws, seat } = makeWorkspace(root, "cell22-pregate");
  const pre = await runLocalLegacyBoundaryCutover({
    space: "cut_honest_pre",
    root: ws,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    auth: await createSpaceAuth("cut_honest_pre"),
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seat],
    deps: makeBaseDeps(makeHoldLoopTracker(), [seat], { isSeedCurrent: () => false }).deps,
  });
  const preOk = pre.kind === "stayed" && pre.reason === "refused" && pre.stops === 0 &&
    pre.userLine === legacyStayLine("cut_honest_pre", "0.205.1");

  record(
    "caller-never-reports-a-stay-after-the-source-manager-was-stopped",
    movedOk && failedOk && preOk,
    `moved=${moved.out.kind} failed=${failed.out.kind}:${failed.out.reason ?? "none"} failedLine=${failed.out.userLine ?? "none"} preStop=${pre.kind}:${pre.reason ?? "none"}`,
  );
}

/** Property 4, with its control: the cut brings the host back itself, and the line it prints
 *  depends on whether a Manager is serving again. */
async function runCell23(root: string): Promise<void> {
  const back = await runScriptedCut(root, "cell23-recovered", "cut_rec_ok", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 1, detail: "the restarted Manager answered" },
    candidateThrows: "replacement manager did not answer within readiness deadline",
  });
  const backOk = back.out.kind === "interrupted" && back.order.includes("recover") &&
    back.out.hostRecovery?.managerServing === true &&
    back.out.userLine === hostRecoveredLine("cut_rec_ok", "0.206.0") &&
    back.out.userLine !== legacyStayLine("cut_rec_ok", "0.205.1");

  // The control: the same failure where the recovery could not bring a Manager back.
  const down = await runScriptedCut(root, "cell23-still-down", "cut_rec_down", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: false, detail: "the restarted Manager did not answer" },
    candidateThrows: "replacement manager did not answer within readiness deadline",
  });
  const wantLine = hostStoppedLine("cut_rec_down", down.ws);
  const downOk = down.out.kind === "interrupted" && down.out.hostRecovery?.managerServing === false &&
    down.out.userLine === wantLine && wantLine.includes(startStackCommand("cut_rec_down", down.ws)) &&
    wantLine.includes("--space=cut_rec_down") && !wantLine.includes("--with-agents");

  record(
    "caller-recovers-the-host-and-its-line-follows-whether-a-manager-serves",
    backOk && downOk,
    `recovered=${back.out.hostRecovery?.managerServing} line=${back.out.userLine ?? "none"} | down=${down.out.hostRecovery?.managerServing} line=${down.out.userLine ?? "none"}`,
  );
}

/** Rule cell: whether the source Manager is gone is OBSERVED. A stop that raised an error and left
 *  the Manager answering is a stay that stopped nothing; the same error with the Manager silent is
 *  an interrupted cut. The control is in the cell: both runs raise the same error from the same
 *  step, and only the observation differs. */
async function runCell25(root: string): Promise<void> {
  // ONE error string for both runs, from one step, so the only difference between them is what the
  // probe observed. A different message in each would leave the outcome explainable by the text.
  const stopError = "stopping the manager failed";
  const stillUp = await runScriptedCut(root, "cell25-stop-threw-alive", "cut_stop_alive", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 1 },
    stopThrows: stopError,
    sourceAnswers: true,
  });
  const stayLine = legacyStayLine("cut_stop_alive", "0.205.1");
  const stillUpOk = stillUp.out.kind === "stayed" && stillUp.out.stops === 0 &&
    stillUp.out.userLine === stayLine && stillUp.order.includes("probe-source") &&
    (stillUp.out.detail ?? "").includes("it is still answering") &&
    (stillUp.out.detail ?? "").includes(stopError) &&
    !stillUp.order.includes("recover") && !stillUp.order.includes("start-candidate") &&
    stillUp.order.includes("release") && stillUp.out.deliveryRestarted === true;

  const gone = await runScriptedCut(root, "cell25-stop-threw-gone", "cut_stop_gone", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 1 },
    stopThrows: stopError,
    sourceAnswers: false,
  });
  const goneOk = gone.out.kind === "interrupted" && gone.out.reason === "post-stop-failure" &&
    gone.out.userLine !== legacyStayLine("cut_stop_gone", "0.205.1") &&
    gone.order.includes("probe-source") && gone.order.includes("recover") &&
    !gone.order.includes("start-candidate") && cutoverOutcomeOk(gone.out) === false &&
    cutoverOutcomeOk(stillUp.out) === true;

  record(
    "caller-observes-whether-the-source-manager-is-gone-after-a-failed-stop",
    stillUpOk && goneOk,
    `alive=${stillUp.out.kind}:${stillUp.out.stops}:${stillUp.out.deliveryRestarted} order=${stillUp.order.join(">")} | gone=${gone.out.kind}:${gone.out.reason ?? "none"} order=${gone.order.join(">")} line=${gone.out.userLine ?? "none"}`,
  );
}

/** Rule cell: a release that THREW is the same observation as a daemon that did not come back,
 *  because neither observed delivery serving. The control is the identical refusal whose release
 *  reports delivery serving. */
async function runCell26(root: string): Promise<void> {
  const threw = await runScriptedCutDown(root, "cell26-release-threw", "cut_rel_threw_pre", undefined, {
    commitPreservation: async () => ({ ok: false, reason: "commit-preservation refused" }),
  });
  const threwOk = threw.kind === "stayed" && threw.deliveryDown === true &&
    threw.deliveryRestarted === false && (threw.detail ?? "").includes("delivery did not come back") &&
    cutoverOutcomeOk(threw) === false;

  const reportedDown = await runScriptedCutDown(root, "cell26-release-down", "cut_rel_down_pre", { running: false }, {
    commitPreservation: async () => ({ ok: false, reason: "commit-preservation refused" }),
  });
  const downOk = reportedDown.kind === "stayed" && reportedDown.deliveryDown === true &&
    cutoverOutcomeOk(reportedDown) === false;

  // The throwing release through the OUTER catch, which is the path that used to lose it: the
  // release handle is cleared before the await, so the catch found nothing left to report.
  const threwOuter = await runScriptedCutDown(root, "cell26-outer-threw", "cut_rel_threw_out", undefined, {
    commitPreservation: async () => { throw new Error("commit-preservation threw before the stop"); },
  });
  const outerOk = threwOuter.kind === "stayed" && threwOuter.deliveryDown === true;

  // THE CONTROL: the same refusals with a release that reports delivery serving.
  const up = await runScriptedCutDown(root, "cell26-release-ok", "cut_rel_ok_pre", { running: true, responderBound: true }, {
    commitPreservation: async () => ({ ok: false, reason: "commit-preservation refused" }),
  });
  const upOuter = await runScriptedCutDown(root, "cell26-outer-ok", "cut_rel_ok_out", { running: true, responderBound: true }, {
    commitPreservation: async () => { throw new Error("commit-preservation threw before the stop"); },
  });
  const controlOk = [up, upOuter].every((out) =>
    out.kind === "stayed" && out.deliveryDown === undefined && out.deliveryRestarted === true &&
    cutoverOutcomeOk(out) === true && !(out.detail ?? "").includes("did not come back"));

  record(
    "caller-reads-a-thrown-delivery-release-as-delivery-down",
    threwOk && downOk && outerOk && controlOk,
    `threw=${threw.kind}:${String(threw.deliveryDown)} down=${reportedDown.kind}:${String(reportedDown.deliveryDown)} outerThrew=${threwOuter.kind}:${String(threwOuter.deliveryDown)} | controls=${[up, upOuter].map((o) => `${o.kind}:${String(o.deliveryDown)}:${o.deliveryRestarted}`).join(",")}`,
  );
}

/** Rule cell: on an authenticated space a live daemon process whose responder is NOT bound is
 *  delivery down, because the responder is what spawn, retirement and the durable backstop wait on.
 *  The control is in the cell: an open mesh reports no responder by design and is graded on the
 *  process alone. */
async function runCell27(root: string): Promise<void> {
  const unbound = { running: true, responderBound: false } as const;
  const auth = await runScriptedCutDown(root, "cell27-auth-unbound", "cut_unbound_auth", unbound, {
    commitPreservation: async () => ({ ok: false, reason: "commit-preservation refused" }),
  });
  const authOk = auth.kind === "stayed" && auth.deliveryDown === true &&
    auth.deliveryRestarted === false && cutoverOutcomeOk(auth) === false;

  const open = await runScriptedCutDown(root, "cell27-open-unbound", "cut_unbound_open", unbound, {
    commitPreservation: async () => ({ ok: false, reason: "commit-preservation refused" }),
  }, "open");
  // `detail` naming the commit refusal is what proves the open run reached the fence at all: an
  // open cut refused by its broker proof never releases one, and would pass this cell for free.
  const openOk = open.kind === "stayed" && open.deliveryDown === undefined &&
    open.deliveryRestarted === true && cutoverOutcomeOk(open) === true &&
    (open.detail ?? "").includes("commit-preservation refused");

  // A LIVE PROCESS WITH NO RESPONDER READING AT ALL. On an authenticated space that is an
  // unreadable reply, not a bound responder, so it is down for the same reason an explicit false
  // is: nothing observed the responder serving.
  const silent = await runScriptedCutDown(root, "cell27-auth-silent", "cut_silent_auth", { running: true }, {
    commitPreservation: async () => ({ ok: false, reason: "commit-preservation refused" }),
  });
  const silentOk = silent.kind === "stayed" && silent.deliveryDown === true &&
    silent.deliveryRestarted === false && cutoverOutcomeOk(silent) === false;

  // AND THE CASE THAT MUST NOT BECOME A REFUSAL: a space that runs no delivery daemon. Its restore
  // reports no daemon, which is not a health state, so the cut neither claims delivery restored nor
  // reports it down. Without this, requiring an observed responder would refuse every such space.
  const noDaemon = await runScriptedCutDown(root, "cell27-no-daemon", "cut_no_daemon", undefined, {
    commitPreservation: async () => ({ ok: false, reason: "commit-preservation refused" }),
    fenceDelivery: async () => async () => undefined,
  });
  const noDaemonOk = noDaemon.kind === "stayed" && noDaemon.deliveryDown === undefined &&
    noDaemon.deliveryRestarted === false && cutoverOutcomeOk(noDaemon) === true &&
    (noDaemon.detail ?? "").includes("commit-preservation refused") &&
    !(noDaemon.detail ?? "").includes("did not come back");

  // The grading rule itself, over every shape a release can produce, so the runs above cannot be
  // passing for a reason other than the one they name.
  const grades = [
    gradeDelivery(undefined, "auth") === "none",
    gradeDelivery(undefined, "open") === "none",
    gradeDelivery({ running: false }, "auth") === "down",
    gradeDelivery({ running: true }, "auth") === "down",
    gradeDelivery({ running: true }, "user") === "down",
    gradeDelivery({ running: true, responderBound: false }, "auth") === "down",
    gradeDelivery({ running: true, responderBound: false }, "user") === "down",
    gradeDelivery({ running: true, responderBound: true }, "auth") === "restored",
    gradeDelivery({ running: true, responderBound: true }, "user") === "restored",
    gradeDelivery({ running: true }, "open") === "restored",
    gradeDelivery({ running: true, responderBound: false }, "open") === "restored",
    gradeDelivery({ running: false }, "open") === "down",
  ];

  record(
    "caller-counts-an-unbound-responder-as-delivery-down-only-on-an-authenticated-space",
    authOk && openOk && silentOk && noDaemonOk && grades.every(Boolean),
    `auth=${auth.kind}:${String(auth.deliveryDown)} open=${open.kind}:${String(open.deliveryDown)} silent=${silent.kind}:${String(silent.deliveryDown)} noDaemon=${noDaemon.kind}:${String(noDaemon.deliveryDown)}:${noDaemon.detail ?? "none"} grades=${grades.map((g) => (g ? "1" : "0")).join("")}`,
  );
}

/** Rule cell: EVERY interrupted cut fails the update, whatever recovery found. The control is in
 *  the cell: a moved cut and a stay whose delivery came back both pass, so the rule is not simply
 *  failing everything. Each outcome is produced by the real entry point and graded by the real
 *  exit-decision function the live caller uses. */
async function runCell28(root: string): Promise<void> {
  const onTarget = await runScriptedCut(root, "cell28-interrupted-on-target", "cut_int_target", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 4 },
    candidateThrows: "replacement manager did not answer within readiness deadline",
    sourceEpoch: 3,
  });
  const onTargetOk = onTarget.out.kind === "interrupted" &&
    onTarget.out.userLine === hostRecoveredLine("cut_int_target", "0.206.0") &&
    cutoverOutcomeOk(onTarget.out) === false;

  const otherVersion = await runScriptedCut(root, "cell28-interrupted-other", "cut_int_other", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.205.1", managerEpoch: 9 },
    candidateThrows: "replacement manager did not answer within readiness deadline",
    sourceEpoch: 3,
  });
  const otherOk = otherVersion.out.kind === "interrupted" &&
    otherVersion.out.userLine === hostRecoveredUnconfirmedLine("cut_int_other", "0.205.1") &&
    cutoverOutcomeOk(otherVersion.out) === false;

  // A Manager at the INSTALLED release but at a generation no later than the one the cut stopped.
  // It is not the replacement, and the line must say that without claiming a version difference it
  // did not observe: the version it names is the installed release.
  const staleGeneration = await runScriptedCut(root, "cell28-interrupted-stale", "cut_int_stale", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 3 },
    candidateThrows: "replacement manager did not answer within readiness deadline",
    sourceEpoch: 3,
  });
  const staleLine = staleGeneration.out.userLine ?? "";
  const staleOk = staleGeneration.out.kind === "interrupted" &&
    staleLine === hostRecoveredUnconfirmedLine("cut_int_stale", "0.206.0") &&
    staleLine.includes("0.206.0") && !staleLine.includes("is not the release") &&
    staleLine !== hostRecoveredLine("cut_int_stale", "0.206.0") &&
    cutoverOutcomeOk(staleGeneration.out) === false;

  const noManager = await runScriptedCut(root, "cell28-interrupted-down", "cut_int_down", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: false },
    candidateThrows: "replacement manager did not answer within readiness deadline",
    sourceEpoch: 3,
  });
  const noManagerOk = noManager.out.kind === "interrupted" &&
    noManager.out.userLine === hostStoppedLine("cut_int_down", noManager.ws) &&
    cutoverOutcomeOk(noManager.out) === false;

  // THE CONTROL: the two outcomes that may still pass.
  const moved = await runScriptedCut(root, "cell28-moved", "cut_int_moved", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 4 },
    sourceEpoch: 3,
  });
  const stay = await runScriptedCutDown(root, "cell28-stay-ok", "cut_int_stay", { running: true, responderBound: true }, {
    commitPreservation: async () => ({ ok: false, reason: "commit-preservation refused" }),
  });
  const controlOk = moved.out.kind === "moved" && cutoverOutcomeOk(moved.out) === true &&
    stay.kind === "stayed" && cutoverOutcomeOk(stay) === true;

  record(
    "caller-fails-the-update-for-every-interrupted-cut",
    onTargetOk && otherOk && staleOk && noManagerOk && controlOk,
    `onTarget=${onTarget.out.kind}:${cutoverOutcomeOk(onTarget.out)} other=${otherVersion.out.kind}:${cutoverOutcomeOk(otherVersion.out)} stale=${staleOk}:${staleLine} none=${noManager.out.kind}:${cutoverOutcomeOk(noManager.out)} | moved=${moved.out.kind}:${cutoverOutcomeOk(moved.out)} stay=${stay.kind}:${cutoverOutcomeOk(stay)}`,
  );
}

/** Rule cell: on an interrupted cut, what the report says about delivery comes from the recovery
 *  the cut ran LAST, not from the release it ran before it. Recovery starts the daemon again, so an
 *  earlier release says what happened on the way and the recovery says what message delivery is.
 *
 *  Both directions are here with the same failing step, and each is the other's control: a release
 *  that reported down followed by a recovery that brought delivery back is not down, and a release
 *  that reported restored followed by a recovery that found it down is. The earlier failure is kept,
 *  in `detail`. */
async function runCell31(root: string): Promise<void> {
  const downThenBack = await runScriptedCut(root, "cell31-down-then-back", "cut_dlv_back", {
    restore: async () => ({ running: false }),
    recovery: { delivery: "restored", managerServing: true, managerVersion: "0.206.0", managerEpoch: 4 },
    sourceEpoch: 3,
  });
  // Both runs are interrupted cuts, so both fail the update either way. What differs is the delivery
  // field, and with it whether the operator is told message delivery is down.
  const backOk = downThenBack.out.kind === "interrupted" &&
    downThenBack.out.deliveryDown === undefined &&
    downThenBack.out.deliveryRestarted === true &&
    cutoverOutcomeOk(downThenBack.out) === false &&
    (downThenBack.out.detail ?? "").includes("delivery did not come back") &&
    !downThenBack.order.includes("start-candidate");

  const upThenDown = await runScriptedCut(root, "cell31-up-then-down", "cut_dlv_lost", {
    restore: async () => ({ running: true, responderBound: true }),
    recovery: { delivery: "down", managerServing: true, managerVersion: "0.206.0", managerEpoch: 4 },
    candidateThrows: "replacement manager did not answer within readiness deadline",
    sourceEpoch: 3,
  });
  const lostOk = upThenDown.out.kind === "interrupted" &&
    upThenDown.out.deliveryDown === true &&
    upThenDown.out.deliveryRestarted === false &&
    cutoverOutcomeOk(upThenDown.out) === false &&
    (upThenDown.out.detail ?? "").includes("replacement manager did not answer");

  record(
    "caller-reports-delivery-from-the-recovery-it-ran-last",
    backOk && lostOk,
    `downThenBack=${downThenBack.out.kind}:down=${String(downThenBack.out.deliveryDown)}:restarted=${downThenBack.out.deliveryRestarted}:detail=${downThenBack.out.detail ?? "none"} | upThenDown=${upThenDown.out.kind}:down=${String(upThenDown.out.deliveryDown)}:restarted=${upThenDown.out.deliveryRestarted}`,
  );
}

/** One stay whose fence release reports `restore`, or THROWS when `restore` is undefined, with one
 *  dep overridden to pick which refusal path the cut takes. */
async function runScriptedCutDown(
  root: string,
  label: string,
  space: string,
  restore: DeliveryRestore | undefined,
  overrides: Partial<LocalLegacyCutoverDeps>,
  mode: "auth" | "open" = "auth",
): Promise<Awaited<ReturnType<typeof runLocalLegacyBoundaryCutover>>> {
  const { ws, seat } = makeWorkspace(root, label);
  const base = makeBaseDeps(makeHoldLoopTracker(), [seat], {
    fenceDelivery: async () => async () => {
      if (restore === undefined) throw new Error("ensureDelivery threw while restarting the daemon");
      return restore;
    },
    // An open-mode cut is refused before the fence unless its broker proof passes, and a refusal
    // there would make the open control pass without ever releasing a fence.
    ...(mode === "open"
      ? {
          isOwnedBroker: () => true,
          readBrokerGreeting: async () => ({ jetstream: true, authRequired: false, serverName: "any" }),
        }
      : {}),
    ...overrides,
  });
  return await runLocalLegacyBoundaryCutover({
    space,
    root: ws,
    servers: "nats://127.0.0.1:4222",
    mode,
    ...(mode === "auth" ? { auth: await createSpaceAuth(space) } : {}),
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seat],
    sourceEpoch: 0,
    deps: base.deps,
  });
}

/** Rule cell: the WHOLE printed command runs for any recorded folder and space, asserted on what a
 *  stand-in `cotal` first on PATH actually received. A space beginning with `-` is an option to an
 *  argument parser however it is quoted, so the value is attached with `=` and has to arrive as one
 *  argument. The control is in the cell: ordinary values are still printed bare.
 *
 *  The folder half is run rather than inspected, and the `cd` operands follow `--` so a relative
 *  recorded root beginning with `-` could not be read as an option. This cell does not claim such a
 *  root: the recorded root the product passes is absolute, so no folder operand it renders begins
 *  with a dash. */
async function runCell29(root: string): Promise<void> {
  const dir = join(root, "qcell");
  const binDir = join(dir, "bin");
  const recordFile = join(dir, "argv.txt");
  mkdirSync(binDir, { recursive: true });
  // A stand-in `cotal` first on PATH. It writes its own working directory and one argument per
  // line, so the cell reads what a shell running the WHOLE printed command actually delivered.
  writeFileSync(
    join(binDir, "cotal"),
    `#!/bin/sh\n{ pwd; for a in "$@"; do printf '%s\\n' "$a"; done; } > ${JSON.stringify(recordFile)}\n`,
    { mode: 0o755 },
  );

  const folders = {
    spaced: join(dir, "My Project"),
    quoted: join(dir, "it's mine"),
    plain: join(dir, "project"),
  };
  for (const path of Object.values(folders)) mkdirSync(path, { recursive: true });

  /** Run the whole rendered command and return the stand-in's cwd and exact arguments. */
  const runWholeCommand = (space: string, folder: string): { cwd: string; args: string[]; status: number | null } => {
    const line = hostStoppedLine(space, folder);
    const command = line.slice(line.indexOf("`cd ") + 1, line.lastIndexOf("`"));
    rmSync(recordFile, { force: true });
    const res = spawnSync("sh", ["-c", command], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${binDir}:${process.env.PATH ?? ""}` },
    });
    const lines = existsSync(recordFile) ? readFileSync(recordFile, "utf8").split("\n") : [];
    return { cwd: lines[0] ?? "", args: lines.slice(1).filter((a) => a.length > 0), status: res.status };
  };

  const sameArgs = (args: readonly string[], want: readonly string[]) =>
    args.length === want.length && args.every((a, i) => a === want[i]);

  // The folder half: a shell running the command has to enter the recorded folder.
  const runs = Object.entries(folders).map(([name, path]) => {
    const got = runWholeCommand("cut_q", path);
    return [name, got.status === 0 && got.cwd === path && sameArgs(got.args, ["up", "--space=cut_q"])] as const;
  });

  // The space half, through a real argument vector: a leading-dash space must arrive as the VALUE
  // of --space and as ONE argument, which is what the attached form delivers and the separated form
  // does not. An apostrophe and a space in the name have to survive the same way.
  const dashSpace = runWholeCommand("-prod", folders.plain);
  const dashSpaceOk = dashSpace.status === 0 && sameArgs(dashSpace.args, ["up", "--space=-prod"]);
  const spacedSpace = runWholeCommand("my space", folders.plain);
  const spacedSpaceOk = spacedSpace.status === 0 && sameArgs(spacedSpace.args, ["up", "--space=my space"]);
  const quotedSpace = runWholeCommand("it's mine", folders.plain);
  const quotedSpaceOk = quotedSpace.status === 0 && sameArgs(quotedSpace.args, ["up", "--space=it's mine"]);

  // THE CONTROL: ordinary values stay bare and readable, so the assertions above are not passing by
  // quoting and escaping everything into an unusable command.
  const plainBare = hostStoppedLine("prod", "/srv/project") === `The move of the agent host for prod did not finish and no Manager is answering for it. Start it with \`cd -- /srv/project && cotal up --space=prod\`.`;
  const quotedEscaped = hostStoppedLine("cut_q", "/srv/it's mine").includes(`'/srv/it'\\''s mine'`);

  record(
    "caller-prints-a-recovery-command-that-runs-for-any-recorded-folder-and-space",
    runs.every(([, ok]) => ok) && dashSpaceOk && spacedSpaceOk && quotedSpaceOk && plainBare && quotedEscaped,
    `${runs.map(([n, ok]) => `${n}=${ok}`).join(" ")} dashSpace=${dashSpaceOk}:${dashSpace.args.join("|")} spacedSpace=${spacedSpaceOk} quotedSpace=${quotedSpaceOk} plainBare=${plainBare} quotedEscaped=${quotedEscaped}`,
  );
}

/** The stop probe through the REAL adapter against a REAL Manager, because the decision it drives
 *  (stay or interrupted) is only as good as the reply it reads. A scripted boolean proves the
 *  caller's branch; this proves the adapter's observation. Its control is in the cell: the same
 *  probe, same adapter, same workspace, once with the Manager answering and once after it is gone. */
async function runCell30(root: string): Promise<void> {
  const name = "live-adapter-observes-whether-the-source-manager-answers";
  const { seat } = makeWorkspace(root, "cell30-seat");
  const live = await openLiveLegacyStack(root, "cell30-live", "cut_probe", [{ ...seat, status: "idle" }], entryScript());
  const prevHome = process.env.COTAL_HOME;
  try {
    process.env.COTAL_HOME = live.cotalHome;
    const target = await resolveControlTarget(
      { space: "cut_probe", server: live.server },
      "control-caller-admin",
      live.instanceId,
      { onRefusal: "throw", readOnly: true },
    );
    const managers = [{
      space: "cut_probe", root: live.ws, server: live.server, instanceId: live.instanceId,
      version: "0.205.1", pid: live.standinPid,
    }] as unknown as Parameters<typeof buildLiveCutoverDeps>[0][];
    const deps = buildLiveCutoverDeps(managers[0]!, target, "pidfile", live.auth, live.sourceEpoch);

    const whileUp = await deps.sourceManagerAnswers();
    // The same live Manager read for a DIFFERENT generation. A probe that answered "yes" to any
    // Manager would report a stay over a host whose replacement is the one answering.
    const otherEpoch = buildLiveCutoverDeps(managers[0]!, target, "pidfile", live.auth, live.sourceEpoch + 1);
    const wrongEpoch = await otherEpoch.sourceManagerAnswers();
    await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space: "cut_probe" }).catch(() => {});
    // The fixture stops its endpoint when the stand-in exits, so a second probe reads silence.
    await new Promise((done) => setTimeout(done, 1_000));
    const whileDown = await deps.sourceManagerAnswers();

    record(
      name,
      whileUp === true && wrongEpoch === false && whileDown === false,
      `answersWhileUp=${whileUp} answersAtOtherEpoch=${wrongEpoch} answersWhileDown=${whileDown} sourceEpoch=${live.sourceEpoch}`,
    );
  } catch (error) {
    noteNotReached(name, `live-probe:${error instanceof Error ? error.message : String(error)}`);
  } finally {
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
    await live.close();
  }
}

function livePidOf(ws: string, prefix: string): number | undefined {
  const dir = join(ws, ".cotal");
  if (!existsSync(dir)) return undefined;
  const file = readdirSync(dir).find((name) => name.startsWith(`${prefix}.`) && name.endsWith(".pid"));
  if (!file) return undefined;
  const pid = Number.parseInt(readFileSync(join(dir, file), "utf8").replace(/[^0-9]/g, ""), 10);
  return Number.isInteger(pid) && pid > 0 ? pid : undefined;
}

function livePidAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

interface LiveControllerStackFixture {
  readonly ws: string;
  readonly cotalHome: string;
  readonly server: string;
  readonly deliveryPid: number;
  readonly prepareCalls: () => number;
  readonly close: () => Promise<void>;
}

/**
 * The INVERTED fixture, for the live cell only: the real CLI owns the stack, so the delivery daemon
 * is a real recorded daemon rather than something the suite has to fake.
 *
 * {@link openLiveLegacyStack} builds its own broker and space auth outside the service controller,
 * which is why no real-CLI delivery start can attach to it: `cotal deliver` resolves the recorded
 * mesh target and refuses a space whose stack is not up, and `cotal up --no-manager` would start a
 * second broker on the fixture's port. Here `up --no-manager` starts the broker and the delivery
 * daemon and attempts no Manager, and the stand-in source Manager then registers against that
 * broker with the auth `up` wrote. Nothing in shipped source changes.
 *
 * The other cells keep {@link openLiveLegacyStack}: they are about the caller's own sequencing,
 * pinning and lift, which do not read the delivery daemon at all, and that fixture is the one their
 * assertions were written against.
 */
async function openLiveControllerStack(
  root: string,
  label: string,
  space: string,
  seats: readonly (LocalLegacyCutoverSeat & { status: "idle" | "running" })[],
  distCli: string,
  sharedXdgHome: string,
): Promise<LiveControllerStackFixture> {
  const ws = join(root, label, "ws");
  const cotalHome = join(root, label, "home");
  mkdirSync(ws, { recursive: true, mode: 0o700 });
  mkdirSync(cotalHome, { recursive: true, mode: 0o700 });
  const server = `nats://127.0.0.1:${await freePort()}`;
  const env = sandboxedCliEnv(cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" });
  const cli = async (args: string[], timeoutMs = 180_000) =>
    await runCliAsync([distCli, ...args], { cwd: ws, env, timeoutMs });
  const tail = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`.trim().replace(/\s+/g, " ").slice(-220);

  let nc: NatsConnection | undefined;
  let serveHandle: EpServeHandle | undefined;
  let standin: ChildProcess | undefined;
  const cleanup = async (): Promise<void> => {
    try { await serveHandle?.stop(); } catch { /* ignore */ }
    try { await nc?.close(); } catch { /* ignore */ }
    if (standin) await killAndAwaitExit(standin, "SIGTERM", 3_000).catch(() => {});
    await cli(["down", "--yes", "--space", space], 120_000).catch(() => undefined);
  };

  try {
    const created = await cli(["space", "create", space]);
    if (created.status !== 0) throw new Error(`space-create-refused:${tail(created)}`);
    const up = await cli(["up", "-d", "--no-manager", "--server", server, "--space", space]);
    if (up.status !== 0) throw new Error(`no-manager-up-refused:${tail(up)}`);
    const deliveryPid = livePidOf(ws, "delivery");
    if (deliveryPid === undefined || !livePidAlive(deliveryPid)) throw new Error(`no-manager-up-recorded-no-delivery:${tail(up)}`);

    const prevHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = cotalHome;
    let auth: SpaceAuth | undefined;
    try { auth = loadSpaceAuth(authDir(ws), space); }
    finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
    }
    if (!auth) throw new Error("space-auth-written-by-up-not-readable");

    const adminKey = createUser();
    const adminJwt = await encodeUser(
      "cutover-controller-fixture-admin",
      fromPublic(adminKey.getPublicKey()),
      fromPublic(auth.account.pub),
      { pub: { allow: [">"] }, sub: { allow: [">"] } },
      { signer: fromSeed(new TextEncoder().encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + 600 },
    );
    const adminCredsBytes = fmtCreds(adminJwt, adminKey);
    nc = await connect({ servers: server, authenticator: credsAuthenticator(adminCredsBytes), maxReconnectAttempts: 0 });
    const jsm = await jetstreamManager(nc);
    const kvm = new Kvm(nc);
    // `up` created the space's streams and the endpoint buckets already; these calls add only what
    // this fixture's fictional seats need, and each tolerates what is there.
    await createEndpointStreams(jsm, kvm, space).catch(() => undefined);
    for (const seat of seats) {
      const t = deprovisionTargetPrincipal({ principal: seat.principal, lifecycleUid: seat.lifecycleUid });
      await jsm.consumers.add(dmStream(space), { durable_name: dmDurable(t.owner, t.actor, t.lifecycleUid), ack_policy: "explicit" as never }).catch(() => undefined);
      await jsm.consumers.add(dlvStream(space), { durable_name: dlvDurable(t.owner, t.actor, t.lifecycleUid), ack_policy: "explicit" as never }).catch(() => undefined);
    }

    // Claim the record FIRST and register whatever it holds: `up` may already own an identity for
    // this root, and claiming adopts the stored one, so minting before the claim would register a
    // serve family the cut never looks for.
    const prevHome2 = process.env.COTAL_HOME;
    process.env.COTAL_HOME = cotalHome;
    let claimed: { instanceId: string; serveIdentity: { id: string; seed: string } };
    try {
      claimed = createManagerInstanceIdentity(ws, space, () => ({ instanceId: mintLifecycleUid(), serveIdentity: newIdentity() }));
    } finally {
      if (prevHome2 === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome2;
    }
    const instanceId = claimed.instanceId;
    const registered = await registerStandinManagerEndpoint(nc, kvm, space, instanceId, principalKey(DEV_OWNER, claimed.serveIdentity.id).key, seats);
    serveHandle = registered.serveHandle;

    const prevHome3 = process.env.COTAL_HOME;
    process.env.COTAL_HOME = cotalHome;
    try {
      standin = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", distCli, "__daemon-manager", "--space", space, "--server", server], { cwd: ws, stdio: "ignore" });
      if (!standin.pid) throw new Error("standin-no-pid");
      standin.once("exit", () => { void serveHandle?.stop().catch(() => {}); });
      writePidPair(localProcessPath(MANAGER_PIDFILE, { root: ws, space }), standin.pid);
      // The record's sibling: this stand-in stands in for a Manager of this build, which does not
      // host Plane 3. Without it the daemon's preflight would read the record as a pre-delivery-aware
      // Manager, which is a refusal the product keeps and not this cell's subject.
      writeFileSync(localProcessPath(MANAGER_DELIVERY_AWARE_MARKER, { root: ws, space }), String(standin.pid), { mode: 0o600 });
    } finally {
      if (prevHome3 === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome3;
    }

    return { ws, cotalHome, server, deliveryPid, prepareCalls: registered.prepareCalls, close: cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** The cell the no-op fence fakes could never fail: a REAL broker, a REAL delivery daemon and a
 *  REAL replacement Manager, cut by the REAL `cotal update`. Before the fix the updater stopped
 *  the daemon, started the Manager into a `ctl.delivery-admin` rail with no responder, gave up on
 *  it after 20s, was then refused its own daemon restart by that half-booted Manager, and printed
 *  a stay line over a stopped host. */
async function runCell24(root: string, sharedXdgHome: string): Promise<void> {
  const name = "caller-live-cut-keeps-delivery-and-the-manager-serving";
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const distCli = join(repoRoot, "bin", "dist", "cotal.js");
  const { seat } = makeWorkspace(root, "cell24-live-seat");
  let live: LiveControllerStackFixture;
  try {
    live = await openLiveControllerStack(root, "cell24-live-delivery", "cut_live_dlv", [{ ...seat, status: "idle" }], distCli, sharedXdgHome);
  } catch (error) {
    noteNotReached(name, `controller-stack-fixture:${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  const beforePid = live.deliveryPid;
  const prevHome = process.env.COTAL_HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const prevCwd = process.cwd();
  try {
    process.env.COTAL_HOME = live.cotalHome;
    process.env.XDG_CONFIG_HOME = sharedXdgHome;
    // The responder axis is the shard-0 lease: ready, and held by the daemon this workspace
    // launched. `status --components` grades on that lease alone. Bare `status` grades the same
    // lease and then downgrades a bound responder to stale when the stack journal's recorded
    // delivery member names a stopped process, which the fence's local stop leaves behind on a
    // controller-owned stack, so it answers a different question than this cell asks. Both are read
    // and the bare row travels in the detail.
    const statusText = async (args: string[]) => {
      const r = await runCliAsync([distCli, "status", ...args, "--space", "cut_live_dlv"], {
        cwd: live.ws, env: sandboxedCliEnv(live.cotalHome, sharedXdgHome), timeoutMs: 60_000,
      });
      return `${r.stdout}\n${r.stderr}`;
    };
    const responderServing = (text: string) => /^\s*delivery\s+serving\b/m.test(text);
    // THE CONTROL, inside the cell: the responder is observed answering BEFORE the cut, so
    // "answers after" cannot pass on a daemon that was never the one under test.
    const beforeText = await statusText(["--components"]);
    const boundBefore = responderServing(beforeText);
    if (!boundBefore) {
      noteNotReached(name, `delivery-responder-not-serving-before-the-cut:${(beforeText.match(/^\s*delivery\s+.*/m)?.[0] ?? beforeText.slice(-180)).replace(/\s+/g, " ")}`);
      return;
    }

    const cliRun = await runCliAsync([distCli, "update", "--space", "cut_live_dlv"], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
      timeoutMs: 300_000,
    });
    const output = `${cliRun.stdout}\n${cliRun.stderr}`;
    if (live.prepareCalls() === 0) {
      noteNotReached(name, `cut-did-not-run:${output.trim().replace(/\s+/g, " ").slice(-180)}`);
      return;
    }

    const afterPid = livePidOf(live.ws, "delivery");
    const deliveryAlive = livePidAlive(afterPid);
    const deliveryReplaced = afterPid !== undefined && afterPid !== beforePid;
    const noStayLine = !output.includes("stays on");
    const noOldManagerRefusal = !output.includes("an old Plane-3-hosting manager is still live");
    // The replacement daemon takes the shard-0 lease over from the one the fence stopped, and that
    // handover waits out the stopped holder's lease, which the product reports and leaves to
    // reconcile. So this waits for it, bounded at three lease lifetimes. Waiting cannot pass the
    // defect: with no daemon process there is nothing to take the lease at all.
    let afterText = "";
    let boundAfter = false;
    for (let i = 0; i < 18 && !boundAfter; i++) {
      afterText = await statusText(["--components"]);
      boundAfter = responderServing(afterText);
      if (!boundAfter) await new Promise((done) => setTimeout(done, 5_000));
    }
    const bareRow = (await statusText([])).match(/Delivery responder[^\n]*/)?.[0] ?? "absent";
    // The defect's exact signature in the replacement Manager's own log. Its absence is the
    // ordering claim on real processes: the daemon answered when the Manager registered. Both
    // writers are read, because a stack whose manager is not a controller instance logs to the
    // root's own manager logfile and a controller instance logs under the services tree.
    const managerLogfile = localProcessPath(MANAGER_LOGFILE, { root: live.ws, space: "cut_live_dlv" });
    const servicesDir = join(live.cotalHome, "services");
    const logFiles = [
      ...(existsSync(managerLogfile) ? [managerLogfile] : []),
      ...(existsSync(servicesDir)
        ? readdirSync(servicesDir, { recursive: true })
          .filter((entry): entry is string => typeof entry === "string" && entry.endsWith(".log"))
          .map((entry) => join(servicesDir, entry))
        : []),
    ];
    const railMissed = logFiles.some((path) => readFileSync(path, "utf8").includes("ctl.delivery-admin rail did not answer"));

    process.env.COTAL_HOME = live.cotalHome;
    let managerVersion = "";
    try {
      const target = await resolveControlTarget({ space: "cut_live_dlv", server: live.server }, "control-caller-admin", undefined, { onRefusal: "throw", readOnly: true });
      const status = await askManager(cliControl, target.space, target.server, "managerStatus", undefined, target.auth, "owner", 15_000);
      managerVersion = status.ok ? String((status.data as { version?: unknown } | undefined)?.version ?? "") : "";
    } catch { managerVersion = ""; }
    const cliVersion = JSON.parse(readFileSync(join(repoRoot, "bin", "package.json"), "utf8")).version as string;
    const managerServing = managerVersion === cliVersion;

    // A scan of zero files cannot report an absence, so the count is part of the verdict.
    const ok = cliRun.status === 0 && deliveryAlive && deliveryReplaced && boundAfter &&
      logFiles.length > 0 && !railMissed && noStayLine && noOldManagerRefusal && managerServing;
    record(
      name,
      ok,
      `rc=${String(cliRun.status)} deliveryBefore=${String(beforePid)} boundBefore=${boundBefore} deliveryAfter=${String(afterPid)} alive=${deliveryAlive} replaced=${deliveryReplaced} boundAfter=${boundAfter} logs=${logFiles.length} railMissed=${railMissed} noStay=${noStayLine} noRefusal=${noOldManagerRefusal} managerVersion=${managerVersion || "none"} cliVersion=${cliVersion} componentRow=${(afterText.match(/^\s*delivery\s+.*/m)?.[0] ?? "absent").trim().replace(/\s+/g, " ").slice(0, 150)} bareRow=${bareRow.replace(/\s+/g, " ").slice(0, 110)}`,
    );
  } finally {
    process.chdir(prevCwd);
    process.env.COTAL_HOME = live.cotalHome;
    try { await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space: "cut_live_dlv" }); } catch { /* already gone */ }
    try { await stopLocalProcess(DELIVERY_PROCESS, { root: live.ws, space: "cut_live_dlv" }); } catch { /* already gone */ }
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    await live.close();
  }
}

async function runCell4(root: string): Promise<void> {
  const { ws, seat } = makeWorkspace(root, "cell4-lift-fail");
  const auth = await createSpaceAuth("cut_liftfail");
  const tracker = makeHoldLoopTracker({ liftError: "permission-denied" });
  const base = makeBaseDeps(tracker, [seat]);
  const out = await runLocalLegacyBoundaryCutover({
    space: "cut_liftfail",
    root: ws,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    auth,
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seat],
    deps: base.deps,
  });
  const hasLiftFailed = out.logs.includes(BOUNDARY_HOLD_LOG.liftFailed);
  const noLifted = !out.logs.includes(BOUNDARY_HOLD_LOG.lifted);
  const hasEntry = (out.lift?.failed ?? []).some((f) => Boolean(f.stream && f.durable && f.reason === "permission-denied"));
  const ok = out.lift?.ok === false && hasEntry && hasLiftFailed && noLifted;
  record(
    "caller-reports-non-missing-resume-failure",
    ok,
    `liftOk=${String(out.lift?.ok)} failedCount=${out.lift?.failed.length ?? 0} liftFailedLog=${hasLiftFailed} noLiftedLog=${noLifted}`,
  );
}

async function runCell5(root: string): Promise<void> {
  const { ws: wsRemote, seat: seatRemote } = makeWorkspace(root, "cell5-remote");
  const remoteTracker = makeHoldLoopTracker();
  const remoteBase = makeBaseDeps(remoteTracker, [seatRemote]);
  const remoteOut = await runLocalLegacyBoundaryCutover({
    space: "cut_remote",
    root: wsRemote,
    servers: "nats://127.0.0.1:4222",
    mode: "user",
    remoteAuthority: true,
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seatRemote],
    deps: remoteBase.deps,
  });

  const { ws: wsCust, seat: seatCust } = makeWorkspace(root, "cell5-custodied");
  const custTracker = makeHoldLoopTracker();
  const custBase = makeBaseDeps(custTracker, [seatCust]);
  const custOut = await runLocalLegacyBoundaryCutover({
    space: "cut_cust",
    root: wsCust,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    custody: "custodied",
    oldVersion: "0.206.0",
    targetVersion: "0.206.1",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seatCust],
    deps: custBase.deps,
  });
  const remoteOk = remoteOut.kind === "stayed" && remoteOut.reason === "refused" &&
    remoteTracker.mintCount() === 0 && remoteTracker.holdCount() === 0 && remoteOut.holdsPlaced === 0;
  const custOk = custOut.kind === "skipped" && custOut.reason === "custodied" &&
    custTracker.mintCount() === 0 && custTracker.holdCount() === 0 && custOut.holdsPlaced === 0;
  record(
    "caller-refuses-remote-authority-and-skips-custodied",
    remoteOk && custOk,
    `remote=${remoteOut.kind}:${remoteOut.reason ?? "none"} cust=${custOut.kind}:${custOut.reason ?? "none"}`,
  );
}

async function runCell6(root: string): Promise<void> {
  const { ws, seat } = makeWorkspace(root, "cell6-outside");
  const tracker = makeHoldLoopTracker();
  const base = makeBaseDeps(tracker, [seat]);
  const out = await runLocalLegacyBoundaryCutover({
    space: "cut_outside",
    root: ws,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    custody: "legacy",
    moverSurface: "custodied",
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seat],
    deps: base.deps,
  });
  const ok = out.kind === "skipped" && out.reason === "outside-custody" &&
    tracker.mintCount() === 0 && tracker.holdCount() === 0 && out.holdsPlaced === 0;
  record(
    "mover-outside-custody-leaves-legacy-manager-zero-mints-zero-holds",
    ok,
    `kind=${out.kind} reason=${out.reason ?? "none"} mints=${tracker.mintCount()} holds=${tracker.holdCount()}`,
  );
}

async function runCell7(root: string): Promise<void> {
  const { ws: wsNonLoop, seat: seatNonLoop } = makeWorkspace(root, "cell7-nonloop");
  const nonLoopTracker = makeHoldLoopTracker();
  const nonLoopBase = makeBaseDeps(nonLoopTracker, [seatNonLoop], {
    readBrokerGreeting: async () => ({ jetstream: true, authRequired: false, serverName: "any" }),
  });
  const nonLoop = await runLocalLegacyBoundaryCutover({
    space: "cut_nonloop",
    root: wsNonLoop,
    servers: "nats://192.0.2.1:4222",
    mode: "open",
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seatNonLoop],
    deps: nonLoopBase.deps,
  });
  const nonLoopOk = nonLoop.kind === "stayed" && nonLoop.reason === "refused" && nonLoopTracker.holdCount() === 0;

  let mismatchOk = true;
  let nonLinuxOk = true;
  if (process.platform === "linux") {
    noteNotReached("open-mode-non-linux-host-refuses-zero-holds", "running-on-linux-no-platform-override");
    const { ws: wsMis, seat: seatMis } = makeWorkspace(root, "cell7-mismatch");
    const misTracker = makeHoldLoopTracker();
    const misBase = makeBaseDeps(misTracker, [seatMis], {
      isOwnedBroker: () => true,
      readBrokerGreeting: async () => ({ jetstream: true, authRequired: false, serverName: "foreign-broker" }),
    });
    const mismatch = await runLocalLegacyBoundaryCutover({
      space: "cut_open_mis",
      root: wsMis,
      servers: "nats://127.0.0.1:4222",
      mode: "open",
      recordedServerName: "expected-broker",
      oldVersion: "0.205.1",
      targetVersion: "0.206.0",
      capMs: 5_000,
      stackKind: "controller",
      seats: [seatMis],
      deps: misBase.deps,
    });
    mismatchOk = mismatch.kind === "stayed" && mismatch.reason === "refused" && misTracker.holdCount() === 0;
  } else {
    noteNotReached("open-mode-linux-loopback-mismatch", "non-linux-host");
    const { ws: wsHost, seat: seatHost } = makeWorkspace(root, "cell7-nonlinux");
    const hostTracker = makeHoldLoopTracker();
    const hostBase = makeBaseDeps(hostTracker, [seatHost], {
      isOwnedBroker: () => true,
      readBrokerGreeting: async () => ({ jetstream: true, authRequired: false, serverName: "local-broker" }),
    });
    const nonLinux = await runLocalLegacyBoundaryCutover({
      space: "cut_nonlinux",
      root: wsHost,
      servers: "nats://127.0.0.1:4222",
      mode: "open",
      recordedServerName: "local-broker",
      oldVersion: "0.205.1",
      targetVersion: "0.206.0",
      capMs: 5_000,
      stackKind: "controller",
      seats: [seatHost],
      deps: hostBase.deps,
    });
    nonLinuxOk = nonLinux.kind === "stayed" && nonLinux.reason === "refused" && hostTracker.holdCount() === 0;
  }
  record(
    "open-mode-broker-mismatch-and-unprovable-host-refuses-zero-holds",
    nonLoopOk && mismatchOk && nonLinuxOk,
    `nonLoop=${nonLoopOk} mismatch=${mismatchOk} nonLinux=${nonLinuxOk} platform=${process.platform}`,
  );
}

async function runCell8(root: string): Promise<void> {
  const cases = ["seed-from-other-entry", "seed-unfinished", "journal-cut-committed"] as const;
  const results: boolean[] = [];
  for (const kind of cases) {
    const { ws, seat } = makeWorkspace(root, `cell8-${kind}`);
    const auth = await createSpaceAuth(`cut_${kind}`);
    const tracker = makeHoldLoopTracker();
    if (kind === "journal-cut-committed") {
      writeFileSync(join(ws, ".cotal", "maintenance-journal.json"), JSON.stringify({ state: "cut-committed", space: `cut_${kind}` }) + "\n", { mode: 0o600 });
    }
    const base = makeBaseDeps(tracker, [seat], {
      verifyEntry: kind === "seed-from-other-entry" ? () => { throw new Error("entry mismatch"); } : () => {},
      isSeedCurrent: kind === "seed-unfinished" ? () => false : () => true,
    });
    const out = await runLocalLegacyBoundaryCutover({
      space: `cut_${kind}`,
      root: ws,
      servers: "nats://127.0.0.1:4222",
      mode: "auth",
      auth,
      oldVersion: "0.205.1",
      targetVersion: "0.206.0",
      capMs: 5_000,
      stackKind: "controller",
      seats: [seat],
      deps: base.deps,
    });
    results.push(
      out.kind === "stayed" && out.reason === "refused" &&
      tracker.mintCount() === 0 && tracker.holdCount() === 0 && out.stops === 0,
    );
  }
  const ok = results.every(Boolean);
  record(
    "caller-refuses-unverified-entry-or-unfinished-seed-or-stuck-journal",
    ok,
    cases.map((c, i) => `${c}=${String(results[i])}`).join(" "),
  );
}

function countBytesUnder(dir: string, needle: Buffer): number {
  if (!existsSync(dir)) return 0;
  let hits = 0;
  const walk = (cur: string): void => {
    for (const item of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile()) {
        if (readFileSync(full).includes(needle)) hits++;
      }
    }
  };
  walk(dir);
  return hits;
}

async function runCell9(root: string): Promise<void> {
  const { ws, seat } = makeWorkspace(root, "cell9-jwt");
  const auth = await createSpaceAuth("cut_jwt");
  const runtimeDir = join(ws, "runtime");
  const xdgDir = join(ws, "xdg");
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  mkdirSync(xdgDir, { recursive: true, mode: 0o700 });
  const tracker = makeHoldLoopTracker();
  const base = makeBaseDeps(tracker, [seat], {
    startCandidateManager: async (attempt) => {
      writeFileSync(join(runtimeDir, "launch-record.json"), JSON.stringify({ attempt }) + "\n", { mode: 0o600 });
      writeFileSync(join(xdgDir, "unit.service"), "[Service]\nExecStart=/usr/bin/node cotal.js\n", { mode: 0o600 });
    },
  });
  const envBefore = Object.values(process.env).join("\n");
  const out = await runLocalLegacyBoundaryCutover({
    space: "cut_jwt",
    root: ws,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    auth,
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seat],
    deps: base.deps,
  });
  const envAfter = Object.values(process.env).join("\n");
  const jwts = tracker.mintedJwts.map((j) => j.jwt).filter((s) => s.length > 0);
  let envHits = 0;
  let diskHits = 0;
  let logHits = 0;
  for (const jwt of jwts) {
    if (envBefore.includes(jwt) || envAfter.includes(jwt)) envHits++;
    diskHits += countBytesUnder(ws, Buffer.from(jwt, "utf8"));
    if (out.logs.some((l) => l.includes(jwt))) logHits++;
  }
  const ok = out.kind === "moved" && jwts.length === 1 && envHits === 0 && diskHits === 0 && logHits === 0;
  record(
    "caller-zero-jwt-leakage-no-proc",
    ok,
    `minted=${jwts.length} envHits=${envHits} diskHits=${diskHits} logHits=${logHits}`,
  );
}

async function runCell10(root: string): Promise<void> {
  const REPAUSE_TIMER_MS = 25;
  const LATE_WAIT_MS = REPAUSE_TIMER_MS * 3 + 10;
  // The first point throws from INSIDE `stopSourceManager`, so it is named for where it throws and
  // not for a state it would be assuming. A stop that killed the process and then failed in its own
  // bookkeeping throws the same way as one that did nothing, and nothing outside it can tell the
  // two apart, so all three points are at or after the stop.
  const points = ["at-stop-source", "after-stop-before-start", "after-resume-before-finalize"] as const;
  let allOk = true;
  const details: string[] = [];
  for (const point of points) {
    const { ws, seat } = makeWorkspace(root, `cell10-${point}`);
    const auth = await createSpaceAuth(`cut_pf_${point.replaceAll("-", "_")}`);
    const tracker = makeHoldLoopTracker();
    let pausesAtFailure = -1;
    let renewTimer: ReturnType<typeof setInterval> | undefined;
    const stopTimer = (): void => {
      if (renewTimer) { clearInterval(renewTimer); renewTimer = undefined; }
    };
    const base = makeBaseDeps(tracker, [seat], {
      openHoldLoop: async (opts) => {
        const inner = await makeBaseDeps(tracker, [seat]).deps.openHoldLoop!(opts);
        return {
          get capAtMs() { return inner.capAtMs; },
          get capReached() { return inner.capReached; },
          get heldSeats() { return inner.heldSeats; },
          async holdSeat(s) {
            const res = await inner.holdSeat(s);
            if (!renewTimer) {
              renewTimer = setInterval(() => {
                tracker.pauseTimestamps.push(Date.now());
              }, REPAUSE_TIMER_MS);
              renewTimer.unref();
            }
            return res;
          },
          async liftAll() { stopTimer(); return inner.liftAll(); },
          async abandon() { stopTimer(); return inner.abandon(); },
          async close() { stopTimer(); return inner.close(); },
        };
      },
      stopSourceManager: async () => {
        if (point === "at-stop-source") { pausesAtFailure = tracker.pauseTimestamps.length; throw new Error("stop-failed"); }
      },
      startCandidateManager: async () => {
        if (point === "after-stop-before-start") { pausesAtFailure = tracker.pauseTimestamps.length; throw new Error("start-failed"); }
      },
      finalizeResume: async () => {
        if (point === "after-resume-before-finalize") { pausesAtFailure = tracker.pauseTimestamps.length; throw new Error("finalize-failed"); }
      },
    });
    const out = await runLocalLegacyBoundaryCutover({
      space: `cut_pf_${point.replaceAll("-", "_")}`,
      root: ws,
      servers: "nats://127.0.0.1:4222",
      mode: "auth",
      auth,
      oldVersion: "0.205.1",
      targetVersion: "0.206.0",
      capMs: 5_000,
      stackKind: "controller",
      seats: [seat],
      deps: base.deps,
    });
    await new Promise((done) => setTimeout(done, LATE_WAIT_MS));
    stopTimer();
    const postFailurePauses = pausesAtFailure >= 0 ? tracker.pauseTimestamps.length - pausesAtFailure : -1;
    // What the cell is about is the lift and the absence of a re-pause, at every failure point.
    // All three points are at or after the stop, so all three are interrupted cuts; a stay from any
    // of them would be the lie this suite refuses. The pre-stop stay has its own controls in the
    // honesty and post-stop cells.
    const ok = out.kind === "interrupted" && out.lift?.ok === true && postFailurePauses === 0;
    if (!ok) allOk = false;
    details.push(`${point}=${ok}:${postFailurePauses}:${out.kind}`);
  }
  record("caller-post-failure-lift-and-zero-repause", allOk, details.join(" "));
}

async function runCell11(): Promise<void> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const daemonDir = join(repoRoot, "bin", "daemon");
  const pattern = /\b(?:loadSpaceAuth|SpaceAuth|readSpaceAuth)\b|auth\.json/;
  let filesScanned = 0;
  let hits = 0;
  const walk = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else if (item.isFile() && item.name.endsWith(".ts")) {
        filesScanned++;
        const text = readFileSync(full, "utf8");
        if (pattern.test(text)) hits++;
      }
    }
  };
  walk(daemonDir);
  record("caller-reaps-no-daemon-spaceauth", filesScanned > 0 && hits === 0, `files=${filesScanned} hits=${hits}`);
}

async function runCell12(root: string): Promise<void> {
  const { ws, seat } = makeWorkspace(root, "cell12-post-exp");
  const auth = await createSpaceAuth("cut_postexp");
  const tracker = makeHoldLoopTracker({ failLiftAfterExp: true });
  const capMs = 80;
  const capAtApprox = Date.now() + capMs;
  const base = makeBaseDeps(tracker, [seat], {
    finalizeResume: async () => {
      await new Promise((done) => setTimeout(done, capMs + 60));
    },
  });
  const out = await runLocalLegacyBoundaryCutover({
    space: "cut_postexp",
    root: ws,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    auth,
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs,
    stackKind: "controller",
    seats: [seat],
    deps: base.deps,
  });
  const hasLiftFailed = out.logs.includes(BOUNDARY_HOLD_LOG.liftFailed);
  const noLifted = !out.logs.includes(BOUNDARY_HOLD_LOG.lifted);
  const postExpPauses = tracker.pauseTimestamps.filter((t) => t > capAtApprox).length;
  const unpausedWithin30s = tracker.pauseUntils.length > 0 &&
    tracker.pauseUntils.every((u) => u <= capAtApprox + EXPECTED_SLICE_MS);
  const ok = out.kind === "moved" && out.lift?.ok === false && hasLiftFailed && noLifted && postExpPauses === 0 && unpausedWithin30s;
  record(
    "caller-lift-after-jwt-exp-logs-lift-failed-and-unpauses-within-30s",
    ok,
    `liftFailed=${hasLiftFailed} noLifted=${noLifted} postExpPauses=${postExpPauses} unpaused30s=${unpausedWithin30s}`,
  );
}

async function runCell13(root: string): Promise<void> {
  const { ws, seat } = makeWorkspace(root, "cell13-no-epoch");
  const auth = await createSpaceAuth("cut_no_epoch");
  const tracker = makeHoldLoopTracker();
  const base = makeBaseDeps(tracker, [seat]);
  const missingEpochOpts: LocalLegacyCutoverOptions & { sourceEpoch?: number } = {
    space: "cut_no_epoch",
    root: ws,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    auth,
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seat],
    sourceEpoch: undefined,
    deps: base.deps,
  };
  const outMissing = await runLocalLegacyBoundaryCutover(missingEpochOpts);
  const trackerNan = makeHoldLoopTracker();
  const nanEpochOpts: LocalLegacyCutoverOptions & { sourceEpoch?: number } = {
    ...missingEpochOpts,
    sourceEpoch: Number.NaN,
    deps: makeBaseDeps(trackerNan, [seat]).deps,
  };
  const outNan = await runLocalLegacyBoundaryCutover(nanEpochOpts);
  const trackerNeg = makeHoldLoopTracker();
  const negEpochOpts: LocalLegacyCutoverOptions & { sourceEpoch?: number } = {
    ...missingEpochOpts,
    sourceEpoch: -1,
    deps: makeBaseDeps(trackerNeg, [seat]).deps,
  };
  const outNeg = await runLocalLegacyBoundaryCutover(negEpochOpts);
  const trackerZero = makeHoldLoopTracker();
  const zeroEpochOpts: LocalLegacyCutoverOptions & { sourceEpoch?: number } = {
    ...missingEpochOpts,
    sourceEpoch: 0,
    deps: makeBaseDeps(trackerZero, [seat]).deps,
  };
  const outZero = await runLocalLegacyBoundaryCutover(zeroEpochOpts);
  const missingOk = outMissing.kind === "stayed" && outMissing.reason === "refused" &&
    outMissing.holdsPlaced === 0 && outMissing.prepareCalls === 0 && tracker.mintedJwts.length === 0;
  const nanOk = outNan.kind === "stayed" && outNan.reason === "refused" &&
    outNan.holdsPlaced === 0 && outNan.prepareCalls === 0 && trackerNan.mintedJwts.length === 0;
  const negOk = outNeg.kind === "stayed" && outNeg.reason === "refused" &&
    outNeg.holdsPlaced === 0 && outNeg.prepareCalls === 0 && trackerNeg.mintedJwts.length === 0;
  const zeroOk = outZero.kind === "moved";
  record(
    "caller-refuses-missing-source-epoch-before-cut",
    missingOk && nanOk && negOk && zeroOk,
    `missing=${outMissing.kind}:${outMissing.holdsPlaced}:${tracker.mintedJwts.length} nan=${outNan.kind}:${outNan.holdsPlaced}:${trackerNan.mintedJwts.length} neg=${outNeg.kind}:${outNeg.holdsPlaced}:${trackerNeg.mintedJwts.length} zero=${outZero.kind}`,
  );
}

async function runCell14(root: string, sharedXdgHome: string): Promise<void> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const distCli = join(repoRoot, "bin", "dist", "cotal.js");
  const { seat } = makeWorkspace(root, "cell14-seat");
  const live = await openLiveLegacyStack(
    root,
    "cell14-same-epoch",
    "cut_same_epoch",
    [{ ...seat, status: "idle" }],
    distCli,
    { omitVersion: true, keepServingOnStandinExit: true },
  );
  let seedDidNotHold = false;
  let seedFailTail = "";
  let ok = false;
  let detail = "skipped";
  try {
    const cliRun = await runCliAsync([distCli, "update", "--space", "cut_same_epoch"], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
      timeoutMs: 150_000,
    });
    const prevHome = process.env.COTAL_HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    process.env.COTAL_HOME = live.cotalHome;
    process.env.XDG_CONFIG_HOME = sharedXdgHome;
    const seededNow = existsSync(join(sharedXdgHome, "cotal", "seed", "stamp.json"));
    let candidateInstanceId = "";
    let candidateEpoch = -1;
    try {
      const ctrlTarget = await resolveControlTarget({ space: "cut_same_epoch", server: live.server }, "control-caller-admin", live.instanceId, { onRefusal: "throw", readOnly: true });
      const status = await askManager(cliControl, ctrlTarget.space, ctrlTarget.server, "managerStatus", undefined, ctrlTarget.auth, "owner", 10_000, { instanceId: live.instanceId, minEpoch: live.sourceEpoch + 1 });
      candidateInstanceId = status.ok ? String(status.managerInstanceId ?? "") : "";
      candidateEpoch = status.ok && typeof status.managerEpoch === "number" ? status.managerEpoch : -1;
    } finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
    if (!seededNow && live.prepareCalls() === 0) {
      seedDidNotHold = true;
      seedFailTail = (cliRun.stderr || cliRun.stdout).trim().replace(/\s+/g, " ").slice(-180);
    } else {
      ok = cliRun.status === 0 && live.prepareCalls() === 1 && live.commitCalls() === 1 &&
        live.resumePreservedCalls() === 0 && candidateInstanceId === live.instanceId && candidateEpoch > live.sourceEpoch;
      detail = `cliRc=${String(cliRun.status)} prep=${live.prepareCalls()} commit=${live.commitCalls()} oldResumes=${live.resumePreservedCalls()} instMatch=${candidateInstanceId === live.instanceId} epoch=${candidateEpoch} srcEpoch=${live.sourceEpoch}`;
    }
  } finally {
    const prevHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = live.cotalHome;
    try { await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space: "cut_same_epoch" }).catch(() => {}); }
    finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
    }
    await live.close();
  }
  if (seedDidNotHold) {
    noteNotReached("caller-rejects-same-epoch-old-responder-on-same-version-restart", seedFailTail ? `seed-did-not-hold:${seedFailTail}` : "seed-did-not-hold");
    return;
  }
  record("caller-rejects-same-epoch-old-responder-on-same-version-restart", ok, detail);
}

async function runCell15(root: string, sharedXdgHome: string): Promise<void> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const distCli = join(repoRoot, "bin", "dist", "cotal.js");
  const { seat } = makeWorkspace(root, "cell15-seat");
  const live = await openLiveLegacyStack(root, "cell15-wrong-attempt", "cut_wrong_attempt", [{ ...seat, status: "idle" }], distCli);
  let wrongCandidate: ChildProcess | undefined;
  let lastPollErr = "";
  const prevHome = process.env.COTAL_HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.COTAL_HOME = live.cotalHome;
  process.env.XDG_CONFIG_HOME = sharedXdgHome;
  try {
    let wrongAttemptRejected = false;
    let statusAgents = -1;
    let resumeStillRequired = false;
    let psFenced = false;
    let seenAttemptId = "";
    const out = await runLocalLegacyBoundaryCutover({
      space: "cut_wrong_attempt",
      root: live.ws,
      servers: live.server,
      mode: "auth",
      auth: live.auth,
      oldVersion: "0.205.1",
      targetVersion: updateRuntime.version(),
      capMs: 5_000,
      stackKind: "pidfile",
      seats: [seat],
      deps: {
        openHoldLoop: async (opts) => createBoundaryHoldLoop({
          space: opts.space, servers: opts.servers, auth: opts.auth!, capMs: opts.capMs, pauseSliceMs: opts.pauseSliceMs, log: opts.log,
        }),
        verifyEntry: () => {},
        isSeedCurrent: () => true,
        checkSeatIdle: async () => true,
        preparePreservation: async () => ({ ok: true }),
        abortPreservation: async () => {},
        commitPreservation: async () => ({ ok: true }),
        fenceDelivery: async () => async () => ({ running: true, responderBound: true }),
        recoverHost: async () => ({ delivery: "restored", managerServing: false, detail: "fixture: no recovery in this cell" }),
        sourceManagerAnswers: async () => false,
        stopSourceManager: async () => {
          await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space: "cut_wrong_attempt" });
        },
        startCandidateManager: async () => {
          wrongCandidate = spawn(
            process.execPath,
            [distCli, "__daemon-manager", "--space", "cut_wrong_attempt", "--server", live.server, "--runtime", "pty", "--resume-attempt", "other-attempt-id"],
            { cwd: live.ws, env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_SKIP_CONNECTOR_SEED: "1" }), stdio: "ignore" },
          );
        },
        resumeCandidate: async (attemptId) => {
          seenAttemptId = attemptId;
          const candidatePin = { instanceId: live.instanceId, minEpoch: live.sourceEpoch + 1 };
          const deadline = Date.now() + 30_000;
          let target: Awaited<ReturnType<typeof resolveControlTarget>>;
          for (;;) {
            if (wrongCandidate && wrongCandidate.exitCode !== null) {
              throw new Error(`wrong-attempt-candidate-exited:${wrongCandidate.exitCode}`);
            }
            try {
              const t = await resolveControlTarget({ space: "cut_wrong_attempt", server: live.server }, "control-caller-admin", live.instanceId, { onRefusal: "throw", readOnly: true });
              const st = await askManager(cliControl, t.space, t.server, "managerStatus", undefined, t.auth, "owner", 2_000, candidatePin);
              const resumeReq = (st.data as { stopImpact?: { resumeRequired?: unknown } } | undefined)?.stopImpact?.resumeRequired === true;
              if (st.ok && st.managerInstanceId === live.instanceId && typeof st.managerEpoch === "number" && st.managerEpoch > live.sourceEpoch && resumeReq) {
                target = t;
                break;
              }
              lastPollErr = `ok=${st.ok} inst=${String(st.managerInstanceId)} epoch=${String(st.managerEpoch)} req=${resumeReq}`;
            } catch (error) {
              lastPollErr = error instanceof Error ? error.name : "error";
            }
            if (Date.now() >= deadline) {
              throw new Error(`wrong-attempt-candidate-never-booted:${lastPollErr}`);
            }
            await new Promise((done) => setTimeout(done, 150));
          }
          const res = await askManager(
            cliControl, target.space, target.server, "resumePreserved",
            { attemptId, inventory: { version: "cotal-manager-resume/v3", space: "cut_wrong_attempt", createdAt: new Date().toISOString(), agents: [] } },
            target.auth, "owner", 30_000, candidatePin,
          );
          if (!res.ok) wrongAttemptRejected = true;
          const stAfter = await askManager(cliControl, target.space, target.server, "managerStatus", undefined, target.auth, "owner", 5_000, candidatePin);
          const stData = stAfter.data as { agentCount?: unknown; stopImpact?: { resumeRequired?: unknown } } | undefined;
          statusAgents = stAfter.ok && typeof stData?.agentCount === "number" ? stData.agentCount : -1;
          resumeStillRequired = stAfter.ok && stData?.stopImpact?.resumeRequired === true;
          const ps = await askManager(cliControl, target.space, target.server, "ps", undefined, target.auth, "owner", 5_000, candidatePin);
          psFenced = !ps.ok;
          if (!res.ok) throw new Error(res.error ?? "resume-preserved-refused");
        },
        commitResume: async () => {},
        finalizeResume: async () => {},
      },
    });
    const paused = await live.durablesPaused(seat);
    const unpausedAfter = !paused.dmPaused && !paused.dlvPaused;
    const detailClean = seenAttemptId.length > 0 && !(out.detail ?? "").includes(seenAttemptId);
    // The source Manager was stopped before the candidate refused, so this is an interrupted cut,
    // never a stay: the stay line would tell the operator the host is up on its old version while
    // it is down. The fixture's recovery reports no serving Manager, so the line names the stopped
    // host and the command that works from there.
    const stayLineAbsent = out.userLine !== legacyStayLine("cut_wrong_attempt", "0.205.1");
    const ok = wrongAttemptRejected && statusAgents === 0 && resumeStillRequired && psFenced && detailClean &&
      out.kind === "interrupted" && out.reason === "post-stop-failure" && stayLineAbsent &&
      out.userLine === hostStoppedLine("cut_wrong_attempt", live.ws) && unpausedAfter;
    record(
      "caller-reports-wrong-attempt-candidate-as-interrupted-not-stayed",
      ok,
      `rejected=${wrongAttemptRejected} agents=${statusAgents} resumePending=${resumeStillRequired} psFenced=${psFenced} detailClean=${detailClean} out=${out.kind}:${out.reason ?? "none"} stayLineAbsent=${stayLineAbsent} unpaused=${unpausedAfter}`,
    );
  } finally {
    if (wrongCandidate) await killAndAwaitExit(wrongCandidate, "SIGTERM", 3_000).catch(() => {});
    await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space: "cut_wrong_attempt" }).catch(() => {});
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    await live.close();
  }
}

async function runCell16(root: string): Promise<void> {
  const { ws, seat } = makeWorkspace(root, "cell16-held-lock");
  const auth = await createSpaceAuth("cut_lock_held");
  const tracker = makeHoldLoopTracker();
  const base = makeBaseDeps(tracker, [seat]);
  const heldLock = acquireMaintenanceLock(ws, { operation: "concurrent-op" });
  try {
    const out = await runLocalLegacyBoundaryCutover({
      space: "cut_lock_held",
      root: ws,
      servers: "nats://127.0.0.1:4222",
      mode: "auth",
      auth,
      oldVersion: "0.205.1",
      targetVersion: "0.206.0",
      capMs: 5_000,
      stackKind: "controller",
      seats: [seat],
      deps: base.deps,
    });
    const wantLine = "The agent host for cut_lock_held stays on 0.205.1.";
    const exactLine = out.userLine === wantLine;
    const noPidOrRetry = !(out.userLine ?? "").includes(String(process.pid)) && !/retry|wait|again/i.test(out.userLine ?? "");
    const ok = out.kind === "stayed" && out.reason === "refused" && out.prepareCalls === 0 && out.stops === 0 &&
      out.lift?.ok === true && exactLine && noPidOrRetry;
    record(
      "caller-held-maintenance-lock-stays-with-exact-line",
      ok,
      `kind=${out.kind} reason=${out.reason ?? "none"} prep=${out.prepareCalls} stops=${out.stops} lift=${out.lift?.ok ?? false} exactLine=${exactLine}`,
    );
  } finally {
    releaseMaintenanceLock(heldLock);
  }
}

async function runCell17(root: string): Promise<void> {
  const cases = ["success", "abort", "after-commit-before-stop", "after-stop-before-start", "after-resume-before-finalize"] as const;
  let allOk = true;
  const details: string[] = [];
  for (const mode of cases) {
    const { ws, seat } = makeWorkspace(root, `cell17-${mode}`);
    const auth = await createSpaceAuth(`cut_lk_${mode.replaceAll("-", "_")}`);
    const tracker = makeHoldLoopTracker();
    let heldDuringCut = false;
    const base = makeBaseDeps(tracker, [seat], {
      preparePreservation: async () => {
        heldDuringCut = maintenanceLockHolder(ws) === "alive";
        return mode === "abort" ? { ok: false, reason: "abort-test" } : { ok: true };
      },
      stopSourceManager: async () => {
        if (mode === "after-commit-before-stop") throw new Error("stop-failed");
      },
      startCandidateManager: async () => {
        if (mode === "after-stop-before-start") throw new Error("start-failed");
      },
      finalizeResume: async () => {
        if (mode === "after-resume-before-finalize") throw new Error("finalize-failed");
      },
    });
    await runLocalLegacyBoundaryCutover({
      space: `cut_lk_${mode.replaceAll("-", "_")}`,
      root: ws,
      servers: "nats://127.0.0.1:4222",
      mode: "auth",
      auth,
      oldVersion: "0.205.1",
      targetVersion: "0.206.0",
      capMs: 5_000,
      stackKind: "controller",
      seats: [seat],
      deps: base.deps,
    });
    const freeAfter = maintenanceLockHolder(ws) === undefined;
    let reacquireOk = false;
    try {
      const probe = acquireMaintenanceLock(ws);
      releaseMaintenanceLock(probe);
      reacquireOk = true;
    } catch {
      reacquireOk = false;
    }
    const ok = heldDuringCut && freeAfter && reacquireOk;
    if (!ok) allOk = false;
    details.push(`${mode}=${ok}`);
  }
  record("caller-releases-maintenance-lock-on-every-exit", allOk, details.join(" "));
}

async function runCell18(root: string): Promise<void> {
  const { ws, seat } = makeWorkspace(root, "cell18-concurrent-lock");
  const auth = await createSpaceAuth("cut_lk_conc");
  const tracker = makeHoldLoopTracker();
  let prePrepareUnlocked = false;
  let blockedInPrepare = false;
  let blockedInCommit = false;
  const probeRefused = (): boolean => {
    try {
      const unexpected = acquireMaintenanceLock(ws);
      releaseMaintenanceLock(unexpected);
      return false;
    } catch (error) {
      return isMaintenanceError(error) && error.code === "lock-held";
    }
  };
  const base = makeBaseDeps(tracker, [seat], {
    checkSeatIdle: async () => {
      if (!prePrepareUnlocked) {
        const pre = acquireMaintenanceLock(ws);
        releaseMaintenanceLock(pre);
        prePrepareUnlocked = true;
      }
      return true;
    },
    preparePreservation: async () => {
      blockedInPrepare = probeRefused();
      return { ok: true };
    },
    commitPreservation: async () => {
      blockedInCommit = probeRefused();
      return { ok: true };
    },
  });
  const out = await runLocalLegacyBoundaryCutover({
    space: "cut_lk_conc",
    root: ws,
    servers: "nats://127.0.0.1:4222",
    mode: "auth",
    auth,
    oldVersion: "0.205.1",
    targetVersion: "0.206.0",
    capMs: 5_000,
    stackKind: "controller",
    seats: [seat],
    deps: base.deps,
  });
  let postCutAcquired = false;
  try {
    const post = acquireMaintenanceLock(ws);
    releaseMaintenanceLock(post);
    postCutAcquired = true;
  } catch {
    postCutAcquired = false;
  }
  const ok = out.kind === "moved" && prePrepareUnlocked && blockedInPrepare && blockedInCommit && postCutAcquired;
  record(
    "caller-maintenance-lock-blocks-concurrent-acquire-during-cut-and-frees-after",
    ok,
    `kind=${out.kind} preFree=${prePrepareUnlocked} prepBlocked=${blockedInPrepare} commitBlocked=${blockedInCommit} postFree=${postCutAcquired}`,
  );
}

async function runCell19(root: string, sharedXdgHome: string): Promise<void> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const distCli = join(repoRoot, "bin", "dist", "cotal.js");
  const { seat } = makeWorkspace(root, "cell19-seat");
  const live = await openLiveLegacyStack(
    root,
    "cell19-bad-attempt-reply",
    "cut_bad_attempt",
    [{ ...seat, status: "idle" }],
    distCli,
  );
  const prevHome = process.env.COTAL_HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.COTAL_HOME = live.cotalHome;
  process.env.XDG_CONFIG_HOME = sharedXdgHome;
  try {
    const controlTarget = await resolveControlTarget(
      { space: "cut_bad_attempt", server: live.server },
      "control-caller-admin",
      live.instanceId,
      { onRefusal: "throw", readOnly: true },
    );
    const ownManager = {
      pid: live.standinPid,
      root: live.ws,
      space: "cut_bad_attempt",
      server: live.server,
      instanceId: live.instanceId,
    };
    const liveDeps = buildLiveCutoverDeps(ownManager, controlTarget, "pidfile", live.auth, live.sourceEpoch);
    let seenAttemptId = "";
    const out = await runLocalLegacyBoundaryCutover({
      space: "cut_bad_attempt",
      root: live.ws,
      servers: live.server,
      mode: "auth",
      auth: live.auth,
      oldVersion: "0.205.1",
      targetVersion: updateRuntime.version(),
      capMs: 30_000,
      stackKind: "pidfile",
      seats: [seat],
      sourceEpoch: live.sourceEpoch,
      deps: {
        ...liveDeps,
        verifyEntry: () => {},
        isSeedCurrent: () => true,
        preparePreservation: async (attemptId) => {
          seenAttemptId = attemptId;
          return await liveDeps.preparePreservation(attemptId);
        },
        startCandidateManager: async () => {
          await live.replaceWithSpoofedCandidate("spoofed-other-attempt-id");
        },
      },
    });
    const calls = live.spoofedCandidateCalls();
    const paused = await live.durablesPaused(seat);
    const unpausedAfter = !paused.dmPaused && !paused.dlvPaused;
    // The spoofed candidate answers for another attempt, so the cut sends no commit. The source
    // Manager was stopped to make room for that candidate, so the outcome is an interrupted cut
    // and the stay line must be absent: it would report a host that is up on its old version.
    const stayLineAbsent = out.userLine !== legacyStayLine("cut_bad_attempt", "0.205.1");
    const detailClean = seenAttemptId.length > 0 && !(out.detail ?? "").includes(seenAttemptId);
    const ok = out.kind === "interrupted" && out.reason === "post-stop-failure" && live.prepareCalls() === 1 && live.commitCalls() === 1 &&
      calls.resumes === 1 && calls.commits === 0 && calls.finalizes === 0 && stayLineAbsent && unpausedAfter && detailClean;
    record(
      "caller-refuses-mismatched-attempt-reply-and-sends-no-commit",
      ok,
      `out=${out.kind}:${out.reason ?? "none"} prep=${live.prepareCalls()} commit=${live.commitCalls()} spoofResumes=${calls.resumes} spoofCommits=${calls.commits} spoofFinalizes=${calls.finalizes} stayLineAbsent=${stayLineAbsent} unpaused=${unpausedAfter} detailClean=${detailClean}`,
    );
  } finally {
    try { await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space: "cut_bad_attempt" }).catch(() => {}); }
    finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = prevXdg;
    }
    await live.close();
  }
}

async function runCell20(root: string, sharedXdgHome: string): Promise<void> {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const distCli = join(repoRoot, "bin", "dist", "cotal.js");
  const { seat } = makeWorkspace(root, "cell20-seat");
  const live = await openLiveLegacyStack(
    root,
    "cell20-pin-instance",
    "cut_pin_inst",
    [{ ...seat, status: "idle" }],
    distCli,
    { addForeignResponder: true },
  );
  let seedDidNotHold = false;
  let seedFailTail = "";
  let ok = false;
  let detail = "skipped";
  try {
    const cliRun = await runCliAsync([distCli, "update", "--space", "cut_pin_inst"], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
      timeoutMs: 150_000,
    });
    const seededNow = existsSync(join(sharedXdgHome, "cotal", "seed", "stamp.json"));
    if (!seededNow && live.prepareCalls() === 0) {
      seedDidNotHold = true;
      seedFailTail = (cliRun.stderr || cliRun.stdout).trim().replace(/\s+/g, " ").slice(-180);
    } else {
      const foreign = live.foreignCalls();
      const paused = await live.durablesPaused(seat);
      const unpausedAfter = !paused.dmPaused && !paused.dlvPaused;
      ok = cliRun.status === 0 && live.prepareCalls() === 1 && live.commitCalls() === 1 &&
        foreign.resumes === 0 && foreign.commits === 0 && foreign.finalizes === 0 && unpausedAfter;
      detail = `cliRc=${String(cliRun.status)} prep=${live.prepareCalls()} foreign=${foreign.resumes}:${foreign.commits}:${foreign.finalizes} unpaused=${unpausedAfter}`;
    }
  } finally {
    const prevHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = live.cotalHome;
    try { await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space: "cut_pin_inst" }).catch(() => {}); }
    finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
    }
    await live.close();
  }
  if (seedDidNotHold) {
    noteNotReached("caller-pins-candidate-instance-and-foreign-responder-receives-zero", seedFailTail ? `seed-did-not-hold:${seedFailTail}` : "seed-did-not-hold");
    return;
  }
  record("caller-pins-candidate-instance-and-foreign-responder-receives-zero", ok, detail);
}

async function runCell(name: string, fn: () => Promise<void>): Promise<void> {
  const before = passed + failed;
  try {
    await fn();
  } catch (error) {
    if (passed + failed === before) record(name, false, `setup-threw:${error instanceof Error ? error.name : "error"}`);
  }
}

const scratchRoot = mkdtempSync(join(tmpdir(), "cotal-local-caller-"));
const sharedXdgHome = join(scratchRoot, "xdg");
mkdirSync(sharedXdgHome, { recursive: true, mode: 0o700 });
try {
  await runCell("caller-cuts-idle-legacy-manager-with-boundary-hold", () => runCell1(scratchRoot, sharedXdgHome));
  await runCell("caller-cap-lifts-all-holds-and-moves-nothing", () => runCell2(scratchRoot));
  await runCell("caller-aborts-and-lifts-on-post-prepare-turn-or-refusal", () => runCell3(scratchRoot));
  await runCell("caller-reports-non-missing-resume-failure", () => runCell4(scratchRoot));
  await runCell("caller-refuses-remote-authority-and-skips-custodied", () => runCell5(scratchRoot));
  await runCell("mover-outside-custody-leaves-legacy-manager-zero-mints-zero-holds", () => runCell6(scratchRoot));
  await runCell("open-mode-broker-mismatch-and-unprovable-host-refuses-zero-holds", () => runCell7(scratchRoot));
  await runCell("caller-refuses-unverified-entry-or-unfinished-seed-or-stuck-journal", () => runCell8(scratchRoot));
  await runCell("caller-zero-jwt-leakage-no-proc", () => runCell9(scratchRoot));
  await runCell("caller-post-failure-lift-and-zero-repause", () => runCell10(scratchRoot));
  await runCell("caller-reaps-no-daemon-spaceauth", () => runCell11());
  await runCell("caller-lift-after-jwt-exp-logs-lift-failed-and-unpauses-within-30s", () => runCell12(scratchRoot));
  await runCell("caller-refuses-missing-source-epoch-before-cut", () => runCell13(scratchRoot));
  await runCell("caller-rejects-same-epoch-old-responder-on-same-version-restart", () => runCell14(scratchRoot, sharedXdgHome));
  await runCell("caller-reports-wrong-attempt-candidate-as-interrupted-not-stayed", () => runCell15(scratchRoot, sharedXdgHome));
  await runCell("caller-restores-delivery-before-the-candidate-and-reads-the-result", () => runCell21(scratchRoot));
  await runCell("caller-never-reports-a-stay-after-the-source-manager-was-stopped", () => runCell22(scratchRoot));
  await runCell("caller-recovers-the-host-and-its-line-follows-whether-a-manager-serves", () => runCell23(scratchRoot));
  await runCell("caller-observes-whether-the-source-manager-is-gone-after-a-failed-stop", () => runCell25(scratchRoot));
  await runCell("caller-reads-a-thrown-delivery-release-as-delivery-down", () => runCell26(scratchRoot));
  await runCell("caller-counts-an-unbound-responder-as-delivery-down-only-on-an-authenticated-space", () => runCell27(scratchRoot));
  await runCell("caller-fails-the-update-for-every-interrupted-cut", () => runCell28(scratchRoot));
  await runCell("caller-reports-delivery-from-the-recovery-it-ran-last", () => runCell31(scratchRoot));
  await runCell("caller-prints-a-recovery-command-that-runs-for-any-recorded-folder-and-space", () => runCell29(scratchRoot));
  await runCell("live-adapter-observes-whether-the-source-manager-answers", () => runCell30(scratchRoot));
  await runCell("caller-live-cut-keeps-delivery-and-the-manager-serving", () => runCell24(scratchRoot, sharedXdgHome));
  await runCell("caller-held-maintenance-lock-stays-with-exact-line", () => runCell16(scratchRoot));
  await runCell("caller-releases-maintenance-lock-on-every-exit", () => runCell17(scratchRoot));
  await runCell("caller-maintenance-lock-blocks-concurrent-acquire-during-cut-and-frees-after", () => runCell18(scratchRoot));
  await runCell("caller-refuses-mismatched-attempt-reply-and-sends-no-commit", () => runCell19(scratchRoot, sharedXdgHome));
  await runCell("caller-pins-candidate-instance-and-foreign-responder-receives-zero", () => runCell20(scratchRoot, sharedXdgHome));
} finally {
  rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 3 });
}

emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
