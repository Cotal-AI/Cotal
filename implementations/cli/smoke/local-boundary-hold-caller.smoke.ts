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
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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
  instancePinnedInstrumentCapabilities,
  isReachable,
  mintCreds,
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
  BOUNDARY_HOLD_LOG,
  createBoundaryHoldLoop,
  createManagerInstanceIdentity,
  isMaintenanceError,
  localProcessPath,
  maintenanceLockHolder,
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
  legacyInterruptedLine,
  legacyStayLine,
  mintBoundedBoundaryPauserCreds,
  runLocalLegacyBoundaryCutover,
  type LocalLegacyCutoverDeps,
  type LocalLegacyCutoverOptions,
  type LocalLegacyCutoverSeat,
} from "../src/commands/update-legacy-cutover.js";
import { buildLiveCutoverDeps, cutoverLocalLegacyManagers, hasEligibleLocalLegacyCutover } from "../src/commands/update-legacy-cutover-live.js";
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
    abortPreservation: async () => true,
    commitPreservation: async () => ({ ok: true }),
    fenceDelivery: async () => async () => {},
    stopSourceManager: async () => {},
    startCandidateManager: async (attempt) => { seenStartAttempts.push(attempt); },
    resumeCandidate: async () => ({
      resumedLifecycleUids: seats.map((s) => s.lifecycleUid),
      resumedSessions: seats.map((s) => s.sessionId),
    }),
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
  /** The sign-ins that sent the resume requests, and those that sent the closing ones. */
  readonly signIns?: { readonly resume: readonly string[]; readonly closing: readonly string[] };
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
  readonly replaceWithSpoofedCandidate: (spoofAttemptId: string, resuming?: () => Promise<void>) => Promise<void>;
  readonly durablesPaused: (seat: LocalLegacyCutoverSeat) => Promise<{ dmPaused: boolean; dlvPaused: boolean }>;
  readonly close: () => Promise<void>;
}

async function registerStandinManagerEndpoint(
  nc: NatsConnection,
  kvm: Kvm,
  space: string,
  instanceId: string,
  servePrincipal: string,
  seats: readonly (LocalLegacyCutoverSeat & { status: "exited" | "running" })[],
  opts: {
    version?: string;
    omitVersion?: boolean;
    resumeRequired?: boolean;
    spoofAttemptId?: string;
    /** What a request to bring the agents back waits for. */
    resuming?: () => Promise<void>;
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
  const resumedBy = new Set<string>(), closedBy = new Set<string>();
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
      handler: async (ctx) => {
        resumes++;
        resumedBy.add(ctx.subject.caller.uid);
        await opts.resuming?.();
        const attemptId = opts.spoofAttemptId ?? String((ctx.request.args as { attemptId?: unknown } | null | undefined)?.attemptId ?? "");
        return { attemptId, state: "awaitingCommit", ok: true, agents: [] };
      },
    },
    {
      command: "commit-resume",
      contract: { input: objContract, output: objContract },
      handler: (ctx) => {
        commitResumes++;
        closedBy.add(ctx.subject.caller.uid);
        const attemptId = opts.spoofAttemptId ?? String((ctx.request.args as { attemptId?: unknown } | null | undefined)?.attemptId ?? "");
        return { attemptId, state: "awaitingFinalize", durableCommitToken: "a".repeat(64) };
      },
    },
    {
      command: "finalize-resume",
      contract: { input: objContract, output: objContract },
      handler: (ctx) => {
        finalizeResumes++;
        closedBy.add(ctx.subject.caller.uid);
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
    candidateCalls: () => ({ resumes, commits: commitResumes, finalizes: finalizeResumes, signIns: { resume: [...resumedBy], closing: [...closedBy] } }),
  };
}

async function openLiveLegacyStack(
  root: string,
  label: string,
  space: string,
  seats: readonly (LocalLegacyCutoverSeat & { status: "exited" | "running" })[],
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
      replaceWithSpoofedCandidate: async (spoofAttemptId, resuming) => {
        await serveHandle?.stop().catch(() => {});
        const spoofed = await registerStandinManagerEndpoint(
          activeNc,
          kvm,
          space,
          instanceId,
          servePrincipal,
          [],
          { version: "0.206.0", resumeRequired: true, spoofAttemptId, ...(resuming ? { resuming } : {}), skipGateProvision: true },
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
  const ctlOk = ctlOut.kind === "moved" && ctlAttemptOk &&
    ctlOut.resumedLifecycleUids?.includes(seatCtl.lifecycleUid) === true &&
    ctlOut.resumedSessions?.includes(seatCtl.sessionId) === true && ctlOut.lift?.ok === true;
  const capOk = LEGACY_BOUNDARY_CUTOVER_CAP_MS === EXPECTED_CAP_MS && MAX_PAUSE_SLICE_MS === EXPECTED_SLICE_MS;

  const { seat: liveSeat } = makeWorkspace(root, "cell1-live-seat");
  const live = await openLiveLegacyStack(root, "cell1-live", "cut_live", [{ ...liveSeat, status: "exited" }], distCli);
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
    [{ ...idleSeat, status: "exited" }, { ...busySeat, status: "running" }],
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
        abortPreservation: async () => true,
        commitPreservation: async () => { throw new Error("commitPreservation must not run at cap"); },
        fenceDelivery: async () => async () => {},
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
    abortPreservation: async () => { aborted = true; return true; },
    fenceDelivery: async () => async () => { deliveryRestarted = true; },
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

/** One cut whose every sequenced dependency records its own name, so the cell reads the order the
 *  caller actually used rather than the one it means to use. */
async function runOrderedCut(
  root: string,
  label: string,
  space: string,
  script: {
    stopThrows?: string;
    releaseThrows?: string;
    candidateThrows?: string;
    commitRefuses?: string;
  } = {},
): Promise<{ out: Awaited<ReturnType<typeof runLocalLegacyBoundaryCutover>>; order: string[] }> {
  const { ws, seat } = makeWorkspace(root, label);
  const auth = await createSpaceAuth(space);
  const order: string[] = [];
  const commitRefusal = script.commitRefuses;
  const base = makeBaseDeps(makeHoldLoopTracker(), [seat], {
    ...(commitRefusal === undefined
      ? {}
      : { commitPreservation: async () => ({ ok: false, reason: commitRefusal }) }),
    fenceDelivery: async () => {
      order.push("fence");
      return async () => {
        order.push("release");
        if (script.releaseThrows) throw new Error(script.releaseThrows);
      };
    },
    stopSourceManager: async () => {
      order.push("stop-source");
      if (script.stopThrows) throw new Error(script.stopThrows);
    },
    startCandidateManager: async () => {
      order.push("start-candidate");
      if (script.candidateThrows) throw new Error(script.candidateThrows);
    },
    resumeCandidate: async () => {
      order.push("resume");
      return { resumedLifecycleUids: [seat.lifecycleUid], resumedSessions: [seat.sessionId] };
    },
    commitResume: async () => { order.push("commit-resume"); },
    finalizeResume: async () => { order.push("finalize"); },
  });
  const out = await runLocalLegacyBoundaryCutover({
    space,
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
  return { out, order };
}

/** The delivery daemon is back BEFORE the replacement Manager starts.
 *
 *  The candidate's registration barrier verify-evicts the superseded serve family over
 *  `ctl.delivery-admin`, and only the delivery daemon answers that rail, so a candidate started
 *  while the fence still holds waits out that rail until its own boot window elapses.
 *
 *  The assertion is the recorded position of `release` against `start-candidate`, and it is written
 *  so the earlier order cannot satisfy it: releasing after the resume steps puts `release` last,
 *  which fails both the index comparison and the exact sequence below. The second point keeps that
 *  true when the candidate never answers, where releasing only from the failure path would also put
 *  `release` after `start-candidate`. */
async function runCellDeliveryOrder(root: string): Promise<void> {
  const moved = await runOrderedCut(root, "cellord-moved", "cut_order_ok");
  const movedOk = moved.out.kind === "moved" && moved.out.deliveryRestarted === true &&
    moved.order.indexOf("release") < moved.order.indexOf("start-candidate") &&
    moved.order.join(">") === "fence>stop-source>release>start-candidate>resume>commit-resume>finalize";

  const refused = await runOrderedCut(root, "cellord-no-candidate", "cut_order_bad", { candidateThrows: "candidate manager did not answer" });
  const releasedBeforeFailure = refused.order.indexOf("release") < refused.order.indexOf("start-candidate") &&
    refused.order.join(">") === "fence>stop-source>release>start-candidate" &&
    refused.out.kind === "interrupted" && refused.out.deliveryRestarted === true;

  record(
    "caller-releases-delivery-before-the-candidate-manager-starts",
    movedOk && releasedBeforeFailure,
    `moved=${moved.out.kind} order=${moved.order.join(">")} | candidateFailed=${refused.out.kind} order=${refused.order.join(">")} deliveryRestarted=${refused.out.deliveryRestarted}`,
  );
}

/** The one control these four cells share: a refusal BEFORE the stop call is still a stay, with
 *  the stay line and no stop counted. Run inside each cell so the interrupted assertions cannot be
 *  passing because every outcome became interrupted. */
async function preStopStayControl(root: string, label: string, space: string): Promise<{
  out: Awaited<ReturnType<typeof runLocalLegacyBoundaryCutover>>; order: string[]; ok: boolean;
}> {
  const control = await runOrderedCut(root, label, space, { commitRefuses: "commit-preservation refused" });
  const ok = control.out.kind === "stayed" && control.out.reason === "refused" &&
    control.out.userLine === legacyStayLine(space, "0.205.1") &&
    control.out.stops === 0 && !control.order.includes("stop-source");
  return { ...control, ok };
}

/** A delivery restart that rejects AFTER the source Manager was stopped is an interrupted cut.
 *
 *  The host is gone at that point, so the stay line would say the agent host is still serving on
 *  its earlier release while nothing is serving. `deliveryRestarted` stays false because the call
 *  that would have recorded it threw, and the failure path does not call the handle a second time
 *  to find out. The control is in the cell. */
async function runCellReleaseRejects(root: string): Promise<void> {
  const out = await runOrderedCut(root, "cellint-release", "cut_int_rel", { releaseThrows: "delivery daemon launch failed" });
  const line = legacyInterruptedLine("cut_int_rel", "0.205.1", "0.206.0");
  const releases = out.order.filter((step) => step === "release").length;
  const ok = out.out.kind === "interrupted" && out.out.reason === "post-stop-failure" &&
    out.out.stops === 1 && releases === 1 && out.out.deliveryRestarted === false &&
    out.out.userLine === line && out.out.userLine !== legacyStayLine("cut_int_rel", "0.205.1") &&
    out.order.join(">") === "fence>stop-source>release" &&
    !out.order.includes("start-candidate") && out.out.lift?.ok === true;

  const control = await preStopStayControl(root, "cellint-release-control", "cut_int_rel_pre");

  record(
    "caller-reports-a-rejected-delivery-restart-after-the-stop-as-interrupted",
    ok && control.ok,
    `kind=${out.out.kind}:${out.out.reason ?? "none"} stops=${out.out.stops} releases=${releases} deliveryRestarted=${out.out.deliveryRestarted} order=${out.order.join(">")} line=${out.out.userLine ?? "none"} | control=${control.out.kind}:${control.out.reason ?? "none"}:${control.out.stops}`,
  );
}

/** A candidate Manager that rejects is an interrupted cut, and the release that already ran is not
 *  run a second time by the failure path. The control is in the cell. */
async function runCellCandidateRejects(root: string): Promise<void> {
  const out = await runOrderedCut(root, "cellint-candidate", "cut_int_cand", { candidateThrows: "replacement manager did not answer" });
  const releases = out.order.filter((step) => step === "release").length;
  const ok = out.out.kind === "interrupted" && out.out.reason === "post-stop-failure" &&
    out.out.stops === 1 && releases === 1 && out.out.deliveryRestarted === true &&
    out.out.userLine === legacyInterruptedLine("cut_int_cand", "0.205.1", "0.206.0") &&
    out.order.join(">") === "fence>stop-source>release>start-candidate" && out.out.lift?.ok === true;

  const control = await preStopStayControl(root, "cellint-candidate-control", "cut_int_cand_pre");

  record(
    "caller-reports-a-rejected-candidate-manager-as-interrupted-and-releases-once",
    ok && control.ok,
    `kind=${out.out.kind}:${out.out.reason ?? "none"} stops=${out.out.stops} releases=${releases} order=${out.order.join(">")} | control=${control.out.kind}:${control.out.stops}`,
  );
}

/** A stop call that itself rejects is an interrupted cut with ZERO stops counted: the throw does
 *  not say whether the Manager died, so the cut neither counts the stop nor claims the host stayed.
 *
 *  The fence still comes back. The stop rejected before anything asked for the delivery daemon, so
 *  the failure path calls the release handle once, which is why `release` is in the order after
 *  `stop-source` and `deliveryRestarted` is true with no stop counted. No candidate starts. The
 *  control is in the cell. */
async function runCellStopRejects(root: string): Promise<void> {
  const out = await runOrderedCut(root, "cellint-stop", "cut_int_stop", { stopThrows: "stopping the manager failed" });
  const releases = out.order.filter((step) => step === "release").length;
  const ok = out.out.kind === "interrupted" && out.out.reason === "post-stop-failure" &&
    out.out.stops === 0 && releases === 1 && out.out.deliveryRestarted === true &&
    out.out.userLine === legacyInterruptedLine("cut_int_stop", "0.205.1", "0.206.0") &&
    out.out.userLine !== legacyStayLine("cut_int_stop", "0.205.1") &&
    out.order.join(">") === "fence>stop-source>release" &&
    !out.order.includes("start-candidate") && out.out.lift?.ok === true;

  const control = await preStopStayControl(root, "cellint-stop-control", "cut_int_stop_pre");

  record(
    "caller-reports-a-rejected-stop-as-interrupted-with-no-stop-counted",
    ok && control.ok,
    `kind=${out.out.kind}:${out.out.reason ?? "none"} stops=${out.out.stops} releases=${releases} deliveryRestarted=${out.out.deliveryRestarted} order=${out.order.join(">")} line=${out.out.userLine ?? "none"} | control=${control.out.kind}:${control.out.stops}`,
  );
}

/** A stop call that rejects and a release that then rejects too: still one interrupted cut, still
 *  one release call.
 *
 *  The handle clears itself before it runs, so a second call would return quietly and record a
 *  restart nobody saw. `deliveryRestarted` stays false because the one call threw, the lift still
 *  runs, and the failure from the release does not replace the interrupted outcome. The control is
 *  in the cell. */
async function runCellStopAndReleaseReject(root: string): Promise<void> {
  const out = await runOrderedCut(root, "cellint-stoprel", "cut_int_stoprel", {
    stopThrows: "stopping the manager failed",
    releaseThrows: "delivery daemon launch failed",
  });
  const releases = out.order.filter((step) => step === "release").length;
  const ok = out.out.kind === "interrupted" && out.out.reason === "post-stop-failure" &&
    out.out.stops === 0 && releases === 1 && out.out.deliveryRestarted === false &&
    out.out.userLine === legacyInterruptedLine("cut_int_stoprel", "0.205.1", "0.206.0") &&
    out.out.userLine !== legacyStayLine("cut_int_stoprel", "0.205.1") &&
    out.order.join(">") === "fence>stop-source>release" &&
    !out.order.includes("start-candidate") && out.out.lift?.ok === true;

  const control = await preStopStayControl(root, "cellint-stoprel-control", "cut_int_stoprel_pre");

  record(
    "caller-releases-once-when-the-stop-and-the-release-both-reject",
    ok && control.ok,
    `kind=${out.out.kind}:${out.out.reason ?? "none"} stops=${out.out.stops} releases=${releases} deliveryRestarted=${out.out.deliveryRestarted} order=${out.order.join(">")} line=${out.out.userLine ?? "none"} | control=${control.out.kind}:${control.out.stops}`,
  );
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

/** An agent can start between the look at the Manager's agents and the preparation. The Manager's own
 *  prepared list then names it, and nothing may be stopped. */
async function runCellAgentStartedMeanwhile(root: string): Promise<void> {
  const { ws, seat } = makeWorkspace(root, "cell-agent-started");
  const auth = await createSpaceAuth("cut_started");
  const attempt = async (agents: readonly string[]) => {
    const tracker = makeHoldLoopTracker();
    let commits = 0, aborts = 0;
    const { deps } = makeBaseDeps(tracker, [seat], {
      preparePreservation: async () => ({ ok: true, agents }),
      abortPreservation: async () => { aborts++; return true; },
      commitPreservation: async () => { commits++; return { ok: true }; },
    });
    const out = await runLocalLegacyBoundaryCutover({
      space: "cut_started", root: ws, servers: "nats://127.0.0.1:4222", mode: "auth", auth,
      oldVersion: "0.205.1", targetVersion: "0.206.0", capMs: 5_000, stackKind: "controller", seats: [seat], deps,
    });
    return { kind: out.kind, line: out.userLine, commits, aborts };
  };
  const late = await attempt([seat.name, "late"]);
  const known = await attempt([seat.name]);
  record(
    "caller-stops-nothing-when-an-agent-started-after-the-look",
    late.kind === "stayed" && late.commits === 0 && late.aborts === 1 &&
      late.line === "The agent host for cut_started stays on 0.205.1. An agent started on it during the update. Run `cotal update` again." &&
      known.kind === "moved" && known.commits === 1,
    `late=${JSON.stringify(late)} known=${JSON.stringify(known)}`,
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
  // The first point throws from INSIDE `stopSourceManager`, so it is named for where it throws.
  // All three are at or after the stop call, so all three are interrupted cuts.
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
    const ok = out.kind === "interrupted" && out.lift?.ok === true && postFailurePauses === 0;
    if (!ok) allOk = false;
    details.push(`${point}=${ok}:${postFailurePauses}`);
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
    [{ ...seat, status: "exited" }],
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
  const live = await openLiveLegacyStack(root, "cell15-wrong-attempt", "cut_wrong_attempt", [{ ...seat, status: "exited" }], distCli);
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
        abortPreservation: async () => true,
        commitPreservation: async () => ({ ok: true }),
        fenceDelivery: async () => async () => {},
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
          return { resumedLifecycleUids: [], resumedSessions: [] };
        },
        commitResume: async () => {},
        finalizeResume: async () => {},
      },
    });
    const paused = await live.durablesPaused(seat);
    const unpausedAfter = !paused.dmPaused && !paused.dlvPaused;
    const detailClean = seenAttemptId.length > 0 && !(out.detail ?? "").includes(seenAttemptId);
    // The resume refusal happens after the source Manager was stopped, so this is an interrupted
    // cut and the stay line must not appear.
    const ok = wrongAttemptRejected && statusAgents === 0 && resumeStillRequired && psFenced && detailClean &&
      out.kind === "interrupted" && out.reason === "post-stop-failure" &&
      out.userLine === legacyInterruptedLine("cut_wrong_attempt", "0.205.1", updateRuntime.version()) &&
      out.userLine !== legacyStayLine("cut_wrong_attempt", "0.205.1") && unpausedAfter;
    record(
      "caller-refuses-wrong-attempt-candidate-zero-seats-started",
      ok,
      `rejected=${wrongAttemptRejected} agents=${statusAgents} resumePending=${resumeStillRequired} psFenced=${psFenced} detailClean=${detailClean} out=${out.kind}:${out.reason ?? "none"} unpaused=${unpausedAfter}`,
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
    [{ ...seat, status: "exited" }],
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
    // The refusal happens after the source Manager was stopped, so the outcome is an interrupted
    // cut and the stay line must not appear.
    const wantLine = legacyInterruptedLine("cut_bad_attempt", "0.205.1", updateRuntime.version());
    const interruptedLine = out.userLine === wantLine && out.userLine !== legacyStayLine("cut_bad_attempt", "0.205.1");
    const detailClean = seenAttemptId.length > 0 && !(out.detail ?? "").includes(seenAttemptId);
    const ok = out.kind === "interrupted" && out.reason === "post-stop-failure" && live.prepareCalls() === 1 && live.commitCalls() === 1 &&
      calls.resumes === 1 && calls.commits === 0 && calls.finalizes === 0 && interruptedLine && unpausedAfter && detailClean;
    record(
      "caller-refuses-mismatched-attempt-reply-and-sends-no-commit",
      ok,
      `out=${out.kind}:${out.reason ?? "none"} prep=${live.prepareCalls()} commit=${live.commitCalls()} spoofResumes=${calls.resumes} spoofCommits=${calls.commits} spoofFinalizes=${calls.finalizes} interruptedLine=${interruptedLine} unpaused=${unpausedAfter} detailClean=${detailClean}`,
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
    [{ ...seat, status: "exited" }],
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

/** The wait for a busy agent can outlast the sign-in the cut began with. */
async function runCell21(root: string, sharedXdgHome: string): Promise<void> {
  const distCli = join(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), "bin", "dist", "cotal.js");
  const { seat } = makeWorkspace(root, "cell21-seat");
  const space = "cut_long_wait";
  const live = await openLiveLegacyStack(root, "cell21-long-wait", space, [{ ...seat, status: "exited" }], distCli);
  const prevHome = process.env.COTAL_HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const realNow = Date.now;
  process.env.COTAL_HOME = live.cotalHome;
  process.env.XDG_CONFIG_HOME = sharedXdgHome;
  try {
    const pin = { instanceId: live.instanceId };
    const identity = newIdentity();
    const lifecycleUid = mintLifecycleUid();
    const signIn = async (expiresInSeconds: number) => ({
      space,
      server: live.server,
      auth: {
        creds: await mintCreds(live.auth, identity, "control-caller-admin", {
          lifecycleUid,
          expiresInSeconds,
          endpointCapabilities: instancePinnedInstrumentCapabilities("admin", live.instanceId),
        }),
        epCaller: { owner: DEV_OWNER, actor: identity.id, uid: lifecycleUid },
      },
    });
    const short = await signIn(4);
    const own = { pid: live.standinPid, root: live.ws, space, server: live.server, instanceId: live.instanceId };
    const liveDeps = buildLiveCutoverDeps(own, short, "pidfile", live.auth, live.sourceEpoch);
    const idleAtFirst = await liveDeps.checkSeatIdle(seat);
    await new Promise((done) => setTimeout(done, 5_000));
    const ended = await askManager(cliControl, space, live.server, "ps", undefined, short.auth, "owner", 3_000, pin).then((r) => !r.ok, () => true);
    // The deps go by the age of their sign-in, so the clock of this process moves on by two minutes.
    const lasting = buildLiveCutoverDeps(own, await signIn(60), "pidfile", live.auth, live.sourceEpoch);
    Date.now = () => realNow() + 121_000;
    // While this computer can't sign in to the space, every renewal fails.
    const keys = join(live.ws, ".cotal", "auth");
    renameSync(keys, `${keys}-away`);
    const stillIdle = await lasting.checkSeatIdle(seat).catch(() => false);
    const noAnswer = await liveDeps.checkSeatIdle(seat).then(() => false, () => true);
    const notPrepared = await liveDeps.preparePreservation(randomUUID()).then((r) => !r.ok, () => true);
    renameSync(`${keys}-away`, keys);
    record(
      "caller-goes-on-with-its-sign-in-when-a-renewal-fails-and-prepares-nothing-once-that-has-ended",
      stillIdle && noAnswer && notPrepared && live.prepareCalls() === 0,
      `idle=${stillIdle} noAnswer=${noAnswer} notPrepared=${notPrepared}:${live.prepareCalls()}`,
    );
    const idleAfter = await liveDeps.checkSeatIdle(seat).catch(() => false);
    const attemptId = randomUUID();
    const prepared = await liveDeps.preparePreservation(attemptId).then((r) => r.ok, () => false);
    const takenBack = await liveDeps.abortPreservation(attemptId);
    record(
      "caller-renews-its-sign-in-while-it-waits-for-a-busy-agent",
      idleAtFirst && ended && idleAfter && prepared && live.prepareCalls() === 1 && takenBack,
      `first=${idleAtFirst} ended=${ended} after=${idleAfter} prepared=${prepared}:${live.prepareCalls()} takenBack=${takenBack}`,
    );
  } finally {
    Date.now = realNow;
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    await live.close();
  }
}

/** Bringing many agents back can outlast the sign-in to the new Manager, and so can the wait before the closing requests. */
async function runCell22(root: string, sharedXdgHome: string): Promise<void> {
  const distCli = join(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), "bin", "dist", "cotal.js");
  const { seat } = makeWorkspace(root, "cell22-seat");
  const space = "cut_long_resume";
  const live = await openLiveLegacyStack(root, "cell22-long-resume", space, [{ ...seat, status: "exited" }], distCli);
  const prevHome = process.env.COTAL_HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  const realNow = Date.now;
  process.env.COTAL_HOME = live.cotalHome;
  process.env.XDG_CONFIG_HOME = sharedXdgHome;
  try {
    const attemptId = randomUUID();
    // A sign-in made while the clock is 295 s back ends five seconds later. The clock is right again with the first request for the resume.
    const late = () => realNow() - 295_000;
    let resume: Promise<void> | undefined;
    await live.replaceWithSpoofedCandidate(attemptId, () => {
      Date.now = realNow;
      return resume ??= new Promise((done) => setTimeout(done, 8_000));
    });
    const own = { pid: live.standinPid, root: live.ws, space, server: live.server, instanceId: live.instanceId };
    const newDeps = async () => {
      const target = await resolveControlTarget({ space, server: live.server }, "control-caller-admin", live.instanceId, { onRefusal: "throw", readOnly: true });
      Date.now = late;
      return buildLiveCutoverDeps(own, target, "pidfile", live.auth, live.sourceEpoch, 2_000);
    };
    const close = async (deps: Awaited<ReturnType<typeof newDeps>>) => {
      await deps.commitResume(attemptId);
      await deps.finalizeResume(attemptId);
      return "closed";
    };
    const long = await newDeps();
    const resumed = await long.resumeCandidate(attemptId).then(() => "resumed", (e: unknown) => String(e));
    const closed = await close(long).catch((e: unknown) => String(e));
    const calls = live.spoofedCandidateCalls();
    record(
      "caller-waits-for-a-resume-that-outlasts-its-sign-in",
      resumed === "resumed" && closed === "closed" && calls.resumes > 1 && calls.commits === 1 && calls.finalizes === 1,
      `resume=${resumed} close=${closed} calls=${JSON.stringify(calls)}`,
    );
    const short = await newDeps();
    const first = await short.resumeCandidate(attemptId).then(() => "resumed", (e: unknown) => String(e));
    await new Promise((done) => setTimeout(done, 7_000));
    const later = await close(short).catch((e: unknown) => String(e));
    // Every sign-in has a uid of its own. The resume used one and both closing requests another.
    const used = live.spoofedCandidateCalls().signIns!;
    const resumedAs = used.resume.slice(calls.signIns!.resume.length), closedAs = used.closing.slice(calls.signIns!.closing.length);
    record(
      "caller-signs-in-again-for-the-closing-requests",
      first === "resumed" && later === "closed" && resumedAs.length === 1 && closedAs.length === 1 && closedAs[0] !== resumedAs[0],
      `resume=${first} close=${later} signIns=${resumedAs.length}:${closedAs.length} another=${closedAs[0] !== resumedAs[0]}`,
    );
  } finally {
    Date.now = realNow;
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    await live.close();
  }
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
  await runCell("caller-releases-delivery-before-the-candidate-manager-starts", () => runCellDeliveryOrder(scratchRoot));
  await runCell("caller-reports-a-rejected-delivery-restart-after-the-stop-as-interrupted", () => runCellReleaseRejects(scratchRoot));
  await runCell("caller-reports-a-rejected-candidate-manager-as-interrupted-and-releases-once", () => runCellCandidateRejects(scratchRoot));
  await runCell("caller-reports-a-rejected-stop-as-interrupted-with-no-stop-counted", () => runCellStopRejects(scratchRoot));
  await runCell("caller-releases-once-when-the-stop-and-the-release-both-reject", () => runCellStopAndReleaseReject(scratchRoot));
  await runCell("caller-reports-non-missing-resume-failure", () => runCell4(scratchRoot));
  await runCell("caller-refuses-remote-authority-and-skips-custodied", () => runCell5(scratchRoot));
  await runCell("caller-stops-nothing-when-an-agent-started-after-the-look", () => runCellAgentStartedMeanwhile(scratchRoot));
  await runCell("mover-outside-custody-leaves-legacy-manager-zero-mints-zero-holds", () => runCell6(scratchRoot));
  await runCell("open-mode-broker-mismatch-and-unprovable-host-refuses-zero-holds", () => runCell7(scratchRoot));
  await runCell("caller-refuses-unverified-entry-or-unfinished-seed-or-stuck-journal", () => runCell8(scratchRoot));
  await runCell("caller-zero-jwt-leakage-no-proc", () => runCell9(scratchRoot));
  await runCell("caller-post-failure-lift-and-zero-repause", () => runCell10(scratchRoot));
  await runCell("caller-reaps-no-daemon-spaceauth", () => runCell11());
  await runCell("caller-lift-after-jwt-exp-logs-lift-failed-and-unpauses-within-30s", () => runCell12(scratchRoot));
  await runCell("caller-refuses-missing-source-epoch-before-cut", () => runCell13(scratchRoot));
  await runCell("caller-rejects-same-epoch-old-responder-on-same-version-restart", () => runCell14(scratchRoot, sharedXdgHome));
  await runCell("caller-refuses-wrong-attempt-candidate-zero-seats-started", () => runCell15(scratchRoot, sharedXdgHome));
  await runCell("caller-held-maintenance-lock-stays-with-exact-line", () => runCell16(scratchRoot));
  await runCell("caller-releases-maintenance-lock-on-every-exit", () => runCell17(scratchRoot));
  await runCell("caller-maintenance-lock-blocks-concurrent-acquire-during-cut-and-frees-after", () => runCell18(scratchRoot));
  await runCell("caller-refuses-mismatched-attempt-reply-and-sends-no-commit", () => runCell19(scratchRoot, sharedXdgHome));
  await runCell("caller-pins-candidate-instance-and-foreign-responder-receives-zero", () => runCell20(scratchRoot, sharedXdgHome));
  await runCell("caller-renews-its-sign-in-while-it-waits-for-a-busy-agent", () => runCell21(scratchRoot, sharedXdgHome));
  await runCell("caller-waits-for-a-resume-that-outlasts-its-sign-in", () => runCell22(scratchRoot, sharedXdgHome));
} finally {
  rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 3 });
}

emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
