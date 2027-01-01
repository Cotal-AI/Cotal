/**
 * The stack's delivery record follows the daemon across the local legacy-boundary cutover.
 *
 * THE DEFECT THIS SUITE EXISTS TO CATCH. The cut's Plane-3 fence stopped a controller-owned delivery
 * daemon as a plain local process and started a plain one in its place, so the stack's delivery
 * instance record kept naming the process the fence had stopped. `status --components` grades the
 * shard-0 lease and read `serving`; bare `status` grades the same lease and then downgrades a bound
 * responder to stale when the stack journal's delivery member names an instance whose process is
 * gone, so the same mesh, read at the same moment, answered `serving` on one surface and
 * `NOT BOUND - the delivery daemon died` on the other.
 *
 * THE FIXTURE IS THE REAL CLI'S OWN STACK, because the fence is a no-op without a recorded delivery
 * daemon. `space create` plus `up -d --no-manager` starts the broker and a real delivery member
 * under the service controller, and a stand-in legacy Manager then registers against that broker
 * with the auth `up` wrote. The replacement Manager the cut starts is a real one.
 *
 * THE CONTROLS ARE IN THE CELL. Before the cut it reads both surfaces and the delivery record, so a
 * green cell cannot come from a stack whose responder never bound, and it requires the journal's
 * delivery member to be observed running on the recorded daemon, which is the state under test: a
 * folder without one takes the local-process path and is not what this cell grades.
 *
 * THE CELL STOPS THE STACK IT STARTED AND PROVES IT. The teardown stops the replacement Manager
 * through the product's local stop, because a live legacy pidfile record refuses a whole-stack
 * stop, then reads `cotal down`'s exit status and then every pid the stack recorded for a member.
 * A `down` that refuses says "no member was stopped" and exits non-zero, so a teardown that drops
 * that status reports a green cell beside a running stack. Those pids come from the journal member
 * row and the instance record, never from a program name or an argument pattern, and never from
 * `.cotal/nats.pid`, which a controller stack does not write. The teardown is a cell of its own,
 * so a stack left running is named here rather than left to the shard's leftover sweep.
 *
 * THE UPDATE RUNS WITH A TEMPORARY FOLDER OF THE CALLER'S OWN. The replacement Manager and the
 * restarted delivery daemon outlive the command, and a Manager whose temporary folder is gone can
 * start no agent, so on Linux the cell reads the folder each of them was really given. An update whose
 * TMPDIR names no folder runs first and has to leave the Manager and the daemon as they are.
 *
 * AGENTS THAT RUN COME NEXT. The stand-in answers `ps` with rows as a real Manager sends them, and as
 * long as one of them has a process the update has to say so, stop nothing and exit 1. An update that
 * waited for the agents instead runs into the limit of the command and fails the cell. The commands it
 * prints are read as text here, because running them takes a real Claude Code agent. The cut itself then
 * runs beside an agent held asleep.
 *
 * Usage: pnpm exec tsx implementations/cli/smoke/status-row-after-cutover.smoke.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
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
  deprovisionTargetPrincipal,
  DEV_OWNER,
  dlvDurable,
  dlvStream,
  dmDurable,
  dmStream,
  endpointRegistrationBarrier,
  epAuthBucket,
  mintLifecycleUid,
  newIdentity,
  openRecordsBucket,
  principalKey,
  provisionEndpointGateOpen,
  publishContractArtifact,
  registerServingInstance,
  serveEndpoint,
  singleDocumentClosure,
  VOID_SCHEMA,
  type EpCommandDef,
  type EpServeHandle,
  type SpaceAuth,
} from "@cotal-ai/core";
import { assertSmokeSandboxDown, emitSentinel, freePort, killAndAwaitExit, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import {
  authDir,
  createManagerInstanceIdentity,
  DELIVERY_PROCESS,
  loadSpaceAuth,
  localProcessPath,
  MANAGER_DELIVERY_AWARE_MARKER,
  MANAGER_PIDFILE,
  writePidPair,
} from "@cotal-ai/workspace";
import type { LocalLegacyCutoverSeat } from "../src/commands/update-legacy-cutover.js";
import { cutoverLocalLegacyManagers, noRestartNeededYet, olderManagerLines } from "../src/commands/update-legacy-cutover-live.js";
import { restartStep, runningAgentsLines, type StayingManager } from "../src/commands/update-stay.js";
import { updateRuntime } from "../src/commands/update.js";
import { stopLocalProcess } from "../src/lib/local-process-stop.js";
import { MANAGER_PROCESS } from "../src/lib/manager-proc.js";
import { instanceProjection, serviceInstances, serviceInstanceStore } from "../src/lib/service-instances.js";
import { readStackJournal, STACK_DEFINITION } from "../src/lib/stack-journal.js";
import { selectOwnManagers } from "../src/lib/update-managers.js";

const SPACE = "cut_row_obs";
const SOURCE_VERSION = "0.205.1";

let passed = 0;
let failed = 0;

function record(name: string, ok: boolean, detail: string): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} (${detail})`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((done) => setTimeout(done, ms));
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

/** This folder's recorded pid for one local process. Processes are identified by pid liveness. */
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

/** The temporary folder a running process was started with. Linux only. */
function tempFolderOf(pid: number): string | undefined {
  return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").find((row) => row.startsWith("TMPDIR="))?.slice("TMPDIR=".length);
}

/** A stand-in legacy Manager: the five source-side control commands the cut sends, and the version
 *  that makes the cut eligible. The replacement the cut starts is the real Manager. */
async function registerStandinManagerEndpoint(
  nc: NatsConnection,
  kvm: Kvm,
  space: string,
  instanceId: string,
  servePrincipal: string,
  rows: readonly AgentRow[],
  reported: Readonly<ReportedStatus>,
): Promise<{
  serveHandle: EpServeHandle;
  prepareCalls: () => number;
  commitCalls: () => number;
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
  await provisionEndpointGateOpen(authKv, { endpoint: BASELINE_LIFECYCLE_ENDPOINT, instanceId, principal: servePrincipal });
  const barrier = endpointRegistrationBarrier(authKv, space, {
    endpoint: BASELINE_LIFECYCLE_ENDPOINT,
    instanceId,
    opId: mintLifecycleUid(),
    evict: async (principals) => principals.map(() => true),
  });
  const authority = { authorize: (name: string, who: string) => ({ authorized: name === BASELINE_LIFECYCLE_ENDPOINT && who === DEV_OWNER, revision: 0 }) };
  const { grant } = await registerServingInstance(recordsKv, {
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
  const defs: EpCommandDef[] = [
    {
      command: "status",
      contract: { input: voidContract, output: objContract },
      handler: () => {
        if (reported.fails) throw new Error("the stand-in fails this question");
        return {
          ...reported,
          instanceId,
          execution: "runtime",
          runtime: "pty",
          agentCount: rows.length,
          stopImpact: { resumeRequired: false },
        };
      },
    },
    {
      command: "ps",
      contract: { input: voidContract, output: arrContract },
      handler: () => [...rows],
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
  ];
  const serveHandle = serveEndpoint(nc, space, grant, defs, { public: true });
  await serveHandle.bound();
  return { serveHandle, prepareCalls: () => prepares, commitCalls: () => commits };
}

/** What a cell's teardown did, so the cell can fail on it. A teardown that only tries to stop the
 *  stack reports a green cell beside a broker that is still running. */
interface TeardownVerdict {
  readonly ok: boolean;
  readonly detail: string;
}

/** Every pid this stack recorded for a member, from the journal row the stack writes at launch and,
 *  when that row carries none, from the member's own instance record. A controller stack writes no
 *  `.cotal/nats.pid`: the broker is launched through the service controller, and the plain delivery
 *  pidfile exists only because the delivery daemon writes its own pid at startup. */
function recordedMemberPids(ws: string, cotalHome: string, space: string): { role: string; pid: number }[] {
  return withCotalHome(cotalHome, () => {
    const journal = readStackJournal(ws)?.journal;
    if (journal?.space !== space) return [];
    const found: { role: string; pid: number }[] = [];
    for (const row of journal.members) {
      if (row.instanceId === null) continue;
      const pid = row.process?.pid ?? serviceInstanceStore(space).read(row.instanceId)?.record.value.process?.pid;
      if (pid !== undefined) found.push({ role: row.role, pid });
    }
    return found;
  });
}

/** One process this fixture recorded, ended by that recorded pid when `down` left it running.
 *  Nothing here matches a process by program name or by a pattern over its arguments: a pid this
 *  stack wrote down is what the fixture started, and those are the only processes this ends. The
 *  outcome is reported rather than hidden, so a `down` that could not stop the stack fails the cell. */
async function endRecordedProcess(pid: number): Promise<string> {
  if (!livePidAlive(pid)) return "stopped";
  try { process.kill(pid, "SIGTERM"); } catch { return "stopped"; }
  for (let i = 0; i < 40 && livePidAlive(pid); i++) await sleep(250);
  if (!livePidAlive(pid)) return "left-running-sigterm-ended-it";
  try { process.kill(pid, "SIGKILL"); } catch { /* it exited between the check and the signal */ }
  for (let i = 0; i < 20 && livePidAlive(pid); i++) await sleep(250);
  return livePidAlive(pid) ? "left-running-and-survived-sigkill" : "left-running-sigkill-ended-it";
}

/** A row of `ps`, or what a cell puts in place of one. */
type AgentRow = Readonly<Record<string, unknown>>;

/** What the stand-in Manager says about itself. One that names no version reports none. */
interface ReportedStatus {
  version?: string;
  custody: "legacy" | "custodied";
  /** Fail the question instead of answering it. */
  fails?: true;
}

function agentRow(seat: LocalLegacyCutoverSeat, status: "running" | "exited" | "asleep"): AgentRow {
  return {
    name: seat.name, id: seat.name, principal: seat.principal, lifecycleUid: seat.lifecycleUid, sessionId: seat.sessionId, agent: seat.connector,
    mode: "pty", status, mesh: status === "running" ? "idle" : status === "asleep" ? "asleep" : "offline",
  };
}

interface ControllerStackFixture {
  /** What the stand-in Manager answers to `ps`. A cell may change it. */
  readonly rows: AgentRow[];
  /** What it answers about itself. A cell may change that too. */
  readonly reported: ReportedStatus;
  readonly ws: string;
  readonly cotalHome: string;
  readonly deliveryPid: number;
  readonly brokerPid: number | undefined;
  readonly prepareCalls: () => number;
  readonly commitCalls: () => number;
  readonly close: () => Promise<TeardownVerdict>;
}

/**
 * The real CLI owns the stack, so the delivery daemon is a real recorded member rather than
 * something this suite has to fake. `up --no-manager` starts the broker and the delivery member and
 * attempts no Manager, and the stand-in source Manager then registers against that broker with the
 * auth `up` wrote. Nothing in shipped source changes.
 */
async function openControllerStack(
  root: string,
  label: string,
  space: string,
  seats: readonly LocalLegacyCutoverSeat[],
  distCli: string,
  sharedXdgHome: string,
): Promise<ControllerStackFixture> {
  const ws = join(root, label, "ws");
  const cotalHome = join(root, label, "home");
  mkdirSync(ws, { recursive: true, mode: 0o700 });
  mkdirSync(cotalHome, { recursive: true, mode: 0o700 });
  const sandbox = recordSmokeSandbox({ root: ws, cotalHome, xdgConfigHome: sharedXdgHome });
  const server = `nats://127.0.0.1:${await freePort()}`;
  const env = sandboxedCliEnv(cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" });
  const cli = async (args: string[], timeoutMs = 180_000) => {
    assertSmokeSandboxDown(sandbox, args, { cwd: ws, env });
    return await runCliAsync([distCli, ...args], { cwd: ws, env, timeoutMs });
  };
  const tail = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`.trim().replace(/\s+/g, " ").slice(-220);

  const rows = seats.map((seat) => agentRow(seat, "exited"));
  const reported: ReportedStatus = { version: SOURCE_VERSION, custody: "legacy" };
  let nc: NatsConnection | undefined;
  let serveHandle: EpServeHandle | undefined;
  let standin: ChildProcess | undefined;
  let brokerPid: number | undefined;
  // The stop the stack's own command performs, then the proof it worked. `down` refuses as a whole
  // when any recorded member reads wrong, and every one of those refusals ends "no member was
  // stopped", so a swallowed exit status is a stack left running under a green cell.
  const cleanup = async (): Promise<TeardownVerdict> => {
    try { await serveHandle?.stop(); } catch { /* ignore */ }
    try { await nc?.close(); } catch { /* ignore */ }
    if (standin) await killAndAwaitExit(standin, "SIGTERM", 3_000).catch(() => {});

    // The replacement Manager a committed cut starts is a legacy pidfile-owned process, and
    // `stackScopeRefusals` refuses a whole-stack stop while any legacy record under the root reads
    // live. Killing the stand-in does not touch that replacement, so the stop belongs here, once,
    // through the product's own local stop, for every cell rather than the cells that remembered.
    const prevHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = cotalHome;
    try { await stopLocalProcess(MANAGER_PROCESS, { root: ws, space }).catch(() => {}); }
    finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
    }

    // Read every recorded pid BEFORE the stop: a `down` that works removes the records with them.
    const recorded = new Map<number, string>();
    for (const row of recordedMemberPids(ws, cotalHome, space)) recorded.set(row.pid, row.role);
    for (const prefix of ["manager", "delivery"] as const) {
      const pid = livePidOf(ws, prefix);
      if (pid !== undefined && !recorded.has(pid)) recorded.set(pid, `${prefix}-record`);
    }
    if (brokerPid !== undefined && !recorded.has(brokerPid)) recorded.set(brokerPid, "broker-at-open");

    let down: { status: number | null; stdout: string; stderr: string } | undefined;
    let threw: string | undefined;
    try {
      down = await cli(["down", "--yes", "--space", space], 120_000);
    } catch (error) { threw = error instanceof Error ? error.message : String(error); }

    const left: string[] = [];
    for (const [pid, role] of recorded) {
      const ended = await endRecordedProcess(pid);
      if (ended !== "stopped") left.push(`${role}:${pid}:${ended}`);
    }
    const ok = down?.status === 0 && left.length === 0;
    const tails = ok ? "" : ` · downOut=${down ? oneLine(`${down.stdout}\n${down.stderr}`, 240) : `threw:${oneLine(threw ?? "", 120)}`}`;
    return {
      ok,
      detail: `space=${space} down=${down ? String(down.status) : "threw"} recordedPids=${recorded.size} left=${left.length ? left.join(",") : "none"}${tails}`,
    };
  };

  try {
    const created = await cli(["space", "create", space]);
    if (created.status !== 0) throw new Error(`space-create-refused:${tail(created)}`);
    const up = await cli(["up", "-d", "--no-manager", "--server", server, "--space", space]);
    if (up.status !== 0) throw new Error(`no-manager-up-refused:${tail(up)}`);
    const deliveryPid = livePidOf(ws, "delivery");
    if (deliveryPid === undefined || !livePidAlive(deliveryPid)) throw new Error(`no-manager-up-recorded-no-delivery:${tail(up)}`);
    // Read before anything else can change it: the teardown proves this exact process is gone. A
    // controller stack records the broker in its journal member row, not in a plain pidfile.
    brokerPid = recordedMemberPids(ws, cotalHome, space).find((row) => row.role === "broker")?.pid;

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
      "status-row-cutover-fixture-admin",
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
    const registered = await registerStandinManagerEndpoint(nc, kvm, space, claimed.instanceId, principalKey(DEV_OWNER, claimed.serveIdentity.id).key, rows, reported);
    serveHandle = registered.serveHandle;

    const prevHome3 = process.env.COTAL_HOME;
    process.env.COTAL_HOME = cotalHome;
    try {
      standin = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", distCli, "__daemon-manager", "--space", space, "--server", server], { cwd: ws, stdio: "ignore" });
      if (!standin.pid) throw new Error("standin-no-pid");
      standin.once("exit", () => { void serveHandle?.stop().catch(() => {}); });
      writePidPair(localProcessPath(MANAGER_PIDFILE, { root: ws, space }), standin.pid);
      // The record's sibling: this stand-in stands in for a Manager of this build, which does not
      // host Plane 3. Without it the daemon's preflight reads the record as a pre-delivery-aware
      // Manager, which is a refusal the product keeps and not this suite's subject.
      writeFileSync(localProcessPath(MANAGER_DELIVERY_AWARE_MARKER, { root: ws, space }), String(standin.pid), { mode: 0o600 });
    } finally {
      if (prevHome3 === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome3;
    }

    return { rows, reported, ws, cotalHome, deliveryPid, brokerPid, prepareCalls: registered.prepareCalls, commitCalls: registered.commitCalls, close: cleanup };
  } catch (error) {
    const verdict = await cleanup();
    throw new Error(`${error instanceof Error ? error.message : String(error)} · teardown[${verdict.ok ? "ok" : "FAILED"}]:${verdict.detail}`);
  }
}

/** The `--components` delivery record, heading line plus the wrapped fact lines beneath it. A
 *  component row that does not fit the width puts its facts on following four-space lines, and a
 *  single-line match would drop them. */
function componentsDeliveryBlock(text: string): string[] | null {
  const lines = text.split("\n");
  const head = lines.findIndex((line) => /^ {2}delivery\s/.test(line));
  if (head === -1) return null;
  const block = [lines[head]!];
  for (let i = head + 1; i < lines.length && /^ {4}\S/.test(lines[i]!); i++) block.push(lines[i]!);
  return block;
}

function bareResponderRow(text: string): string | null {
  return text.split("\n").find((line) => line.includes("Delivery responder")) ?? null;
}

/** Whether the plain-status row reads bound. The stale and unbound rows both spell their verdict
 *  `NOT BOUND`, so the lower-case word is the bound row's alone. */
function rowReadsBound(row: string | null): boolean {
  return row !== null && !row.includes("NOT BOUND") && /\bbound\b/.test(row);
}

/** The local record stores key off `COTAL_HOME`, so every read of them runs under the fixture's. */
function withCotalHome<T>(cotalHome: string, read: () => T): T {
  const prevHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = cotalHome;
  try {
    return read();
  } finally {
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
  }
}

interface DeliveryRecordFacts {
  readonly memberPresent: boolean;
  readonly observedProcess: string;
  readonly recordedState: string;
  readonly instancePid: number | null;
}

/** What the stack records say about the delivery member, as the bare-status responder reader asks
 *  them. Field names and states only: nothing here reads `lifecycle.json` or `auth.json`. */
function deliveryRecordFacts(ws: string, cotalHome: string, space: string): DeliveryRecordFacts {
  return withCotalHome(cotalHome, () => {
    const journal = readStackJournal(ws)?.journal;
    const instanceId = journal?.space === space ? journal.members.find((row) => row.role === "delivery")?.instanceId : undefined;
    if (!instanceId) return { memberPresent: false, observedProcess: "no-member", recordedState: "no-member", instancePid: null };
    const row = serviceInstances(space, STACK_DEFINITION.delivery).find((item) => item.name === instanceId);
    if (!row) return { memberPresent: true, observedProcess: "no-instance", recordedState: "no-instance", instancePid: null };
    const projection = instanceProjection(row);
    return { memberPresent: true, observedProcess: projection.observedProcess, recordedState: projection.recordedState, instancePid: projection.pid };
  });
}

function servingRow(block: string[] | null): boolean {
  return block !== null && /^ {2}delivery\s+serving\b/.test(block[0]!);
}

function makeSeat(label: string, name = "seat_alpha"): LocalLegacyCutoverSeat {
  const uid = createHash("sha256").update(`${label}-${randomUUID()}`).digest("hex").slice(0, 26);
  return { name, principal: `local.${name}`, lifecycleUid: uid, sessionId: `ses_${uid.slice(0, 16)}`, connector: "codex" };
}

function distCliPath(): string {
  return join(resolve(dirname(fileURLToPath(import.meta.url)), "../../.."), "bin", "dist", "cotal.js");
}

function cliStatusText(distCli: string, cwd: string, env: NodeJS.ProcessEnv, space: string, args: readonly string[]): Promise<string> {
  return runCliAsync([distCli, "status", ...args, "--space", space], { cwd, env, timeoutMs: 60_000 })
    .then((r) => `${r.stdout}\n${r.stderr}`);
}

function factsDetail(label: string, facts: DeliveryRecordFacts): string {
  return `${label}=member:${facts.memberPresent}/${facts.observedProcess}/${facts.recordedState}/pid:${facts.instancePid ?? "none"}`;
}

function oneLine(text: string | null, max: number): string {
  return text === null ? "absent" : text.trim().replace(/\s+/g, " ").slice(0, max);
}

/** What the update does with the agents the Manager lists. Nothing is prepared or stopped in any of these. */
async function runAgentCells(live: ControllerStackFixture, distCli: string, sharedXdgHome: string, seat: LocalLegacyCutoverSeat): Promise<void> {
  const manager = livePidOf(live.ws, "manager");
  const asleep = agentRow(makeSeat("resting-seat", "seat_resting"), "asleep");
  const running = agentRow(seat, "running");
  const update = async (name: string, rows: readonly AgentRow[], says: readonly string[], status: number, extra: Record<string, string> = {}) => {
    live.rows.splice(0, Infinity, ...rows);
    const run = await runCliAsync([distCli, "update", "--space", SPACE], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1", ...extra }),
      timeoutMs: 300_000,
    });
    const out = `${run.stdout}\n${run.stderr}`;
    const missing = says.filter((text) => !out.includes(text));
    const untouched = live.prepareCalls() === 0 && livePidAlive(manager) && livePidOf(live.ws, "manager") === manager &&
      livePidAlive(live.deliveryPid) && livePidOf(live.ws, "delivery") === live.deliveryPid;
    record(
      name,
      run.status === status && missing.length === 0 && untouched,
      `rc=${String(run.status)} missing=${JSON.stringify(missing)} prep=${live.prepareCalls()} untouched=${untouched}${missing.length || run.status !== status ? ` · out=${oneLine(out.slice(-1200), 900)}` : ""}`,
    );
  };
  const stays = `The agent host for ${SPACE} stays on ${SOURCE_VERSION}.`;
  await update("running-agents-keep-the-manager-and-the-update-says-so", [running, asleep],
    [`${stays} Agents are running on it: seat_alpha. They keep working, but no new agent can start there until it restarts.`, `cotal down --with-agents --yes --space ${SPACE} && cotal up --space ${SPACE}`], 1);
  await update("a-state-the-update-does-not-know-counts-as-running", [{ ...running, status: "resting" }], [`${stays} Agents are running on it: seat_alpha.`], 1);
  delete live.reported.version;
  await update("a-manager-that-names-no-version-stays-with-the-same-answer", [running],
    [`The agent host for ${SPACE} stays on its earlier version. Agents are running on it: seat_alpha.`, "This ends these agents"], 1);
  live.reported.version = SOURCE_VERSION;
  await update("an-unreadable-list-of-agents-changes-nothing", [{ status: "exited" }], [`${stays} The update could not check which agents are running on it`], 1);
  // The parent of a self-update takes a failure of this child as a reason to put the earlier version back.
  await update("a-self-update-goes-on-when-the-manager-stays", [running], [`${stays} Agents are running on it: seat_alpha. They keep working.`, `To finish the update, run \`cotal update --space ${SPACE}\`.`], 0,
    { COTAL_UPDATE_TARGET_VERSION: updateRuntime.version(), COTAL_UPDATE_PARENT: String(process.pid) });

  // Asked before the connectors are updated, to decide whether a restart command belongs there.
  const version = updateRuntime.version();
  let silent: unknown[] = [], onWindows: string[] = [];
  const answers = await withCliIn(live.cotalHome, distCli, async () => {
    const own = selectOwnManagers({ space: SPACE }, undefined).managers;
    const cut = async () => {
      live.reported.fails = true;
      try { return await cutoverLocalLegacyManagers({ space: SPACE }, version); }
      finally { delete live.reported.fails; }
    };
    const before = await cut();
    const asked = async (reports: string, custody: ReportedStatus["custody"], platform?: NodeJS.Platform) => {
      Object.assign(live.reported, { version: reports, custody });
      return String(await noRestartNeededYet(own[0]!, { space: SPACE }, version, platform));
    };
    onWindows = [await asked(version, "legacy", "win32"), ...await olderManagerLines({ space: SPACE }, version), await asked(SOURCE_VERSION, "legacy", "win32"), ...await olderManagerLines({ space: SPACE }, version)];
    const early = [await asked(SOURCE_VERSION, "custodied"), await asked(version, "legacy"), await asked(SOURCE_VERSION, "legacy")];
    const after = await cut();
    silent = [before.userLines.length, before.stayed, after.userLines.length, after.ok, after.stayed, after.userLines[0]];
    return [own.length, ...early];
  });
  Object.assign(live.reported, { version: SOURCE_VERSION, custody: "legacy" });
  record("the-update-knows-early-which-managers-it-will-answer-for", answers.join(",") === "1,undefined,current,answered-later", `own,held-elsewhere,current,legacy=${answers.join(",")}`);
  record("an-update-on-windows-says-that-an-older-manager-stays", onWindows.length === 3 && onWindows.slice(0, 2).join(",") === "current,undefined" && onWindows[2]!.includes("takes the installed version at its next restart") && onWindows[2]!.includes("cotal down --with-agents --yes"), onWindows.join(" | "));
  const said = String(silent.pop());
  record(
    "a-manager-the-update-announced-gets-an-answer-when-it-stops-answering",
    silent.join(",") === "0,false,1,true,true" && said.startsWith(`The agent host for ${SPACE} did not answer when the update came to it`) &&
      said.endsWith(`cotal down --with-agents --yes --space ${SPACE} && cotal up --space ${SPACE}\``) && live.prepareCalls() === 0 && livePidOf(live.ws, "manager") === manager,
    `not-announced:lines,stayed · announced:lines,ok,stayed=${silent.join(",")} · said=${oneLine(said, 300)}`,
  );

  const host: StayingManager = { space: "demo", root: "/work/demo", oldVersion: "0.249.2", targetVersion: "0.251.0", stack: "recorded", localKey: true, packaged: false };
  const claude = { name: "first", connector: "claude", runtime: "pty" };
  const lines = (over: Partial<StayingManager>, agents = [claude], platform: NodeJS.Platform = "linux") => runningAgentsLines({ ...host, ...over }, agents, platform).join("\n");
  const steps = ["npm install -g cotal-ai@0.249.2\n", "cotal sleep <name> --space demo", "`cotal down` ends an agent that is not asleep", "npm install -g cotal-ai@0.251.0\n", "cd /work/demo && cotal down --space demo && cotal up --space demo\n", "cotal wake <name> --space demo"];
  const kept = lines({});
  const at = steps.map((step) => kept.indexOf(step));
  const inOrder = at.every((position, index) => position > (at[index - 1] ?? 0));
  const restart = {
    macos: lines({}, [claude], "darwin"),
    codex: lines({}, [claude, { ...claude, name: "second", connector: "codex" }]),
    tmux: lines({}, [claude, { ...claude, name: "second", runtime: "tmux" }]),
    openOrSignIn: lines({ localKey: false }),
    packaged: lines({ packaged: true }),
    beforeSleep: lines({ oldVersion: "0.238.0" }),
    noVersion: lines({ oldVersion: "unknown" }),
    fromAFile: lines({ stack: "unrecorded" }),
    remote: lines({ stack: "remote" }),
  };
  const wrong = Object.entries(restart).filter(([, text]) => !text.includes("This ends these agents") || text.includes("cotal sleep") || text.includes("npm install")).map(([name]) => name);
  const commands = [
    restart.codex.endsWith(": `cd /work/demo && cotal down --with-agents --yes --space demo && cotal up --space demo`"),
    restart.fromAFile.endsWith(": `cd /work/demo && cotal down --with-agents --yes`, then start it again the way you started it."),
    restart.remote.endsWith(": `cd /work/demo && cotal manager restart --with-agents --yes --space demo`"),
  ];
  record("the-way-that-keeps-the-agents-is-named-only-where-it-works", inOrder && wrong.length === 0, `at=${at.join(",")} wrong=${wrong.join(",") || "none"}`);
  record("the-restart-command-fits-the-kind-of-stack", commands.every(Boolean), `recorded,from-a-file,remote=${commands.join(",")}`);
  const windowsSteps = (["recorded", "unrecorded", "remote"] as const).map((stack) => restartStep({ ...host, root: "C:\\work\\my demo" }, stack, "win32"));
  const folder = "open a terminal in C:\\work\\my demo, run `cotal ";
  record("on-windows-each-step-of-the-restart-stands-alone", windowsSteps.join("|") === [folder + "down --with-agents --yes --space demo`, then `cotal up --space demo`",
    folder + "down --with-agents --yes`, then start it again the way you started it.", folder + "manager restart --with-agents --yes --space demo`"].join("|"), windowsSteps.join(" | "));
  const many = (count: number) => lines({}, Array.from({ length: count }, (_, index) => ({ ...claude, name: `a${index + 1}` })));
  const cut = many(10).includes("on it: a1, a2, a3, a4, a5, a6, a7, a8 and 2 more. `cotal ps --space demo` lists them all. They keep working");
  const whole = many(8).includes("a7, a8. They keep working") && !many(8).includes("lists them all");
  record("a-list-that-is-cut-off-says-where-the-whole-one-is", cut && whole, `cut=${cut} whole=${whole}`);
}

/** Run `ask` as the CLI at `entry` would, over the Cotal folder of this stack. */
async function withCliIn<T>(cotalHome: string, entry: string, ask: () => Promise<T>): Promise<T> {
  const [home, script] = [process.env.COTAL_HOME, process.argv[1]!];
  process.env.COTAL_HOME = cotalHome;
  process.argv[1] = entry;
  try { return await ask(); }
  finally {
    process.argv[1] = script;
    if (home === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = home;
  }
}

async function runRecordCell(scratchRoot: string, sharedXdgHome: string): Promise<void> {
  const name = "cut-keeps-the-delivery-record-on-the-serving-daemon";
  const distCli = distCliPath();
  const seat = makeSeat("row-seat");

  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "row-stack", SPACE, [seat], distCli, sharedXdgHome);
  } catch (error) {
    record(name, false, `fixture-stack-did-not-come-up:${oneLine(error instanceof Error ? error.message : String(error), 200)}`);
    return;
  }

  const env = sandboxedCliEnv(live.cotalHome, sharedXdgHome);
  const statusText = (args: readonly string[]): Promise<string> => cliStatusText(distCli, live.ws, env, SPACE, args);

  try {
    // THE CONTROLS, in the cell: both surfaces agree before the cut, and the branch under test is
    // the one this stack takes.
    const beforeComponents = componentsDeliveryBlock(await statusText(["--components"]));
    const beforeServing = servingRow(beforeComponents);
    const beforeBare = bareResponderRow(await statusText([]));
    const beforeBound = rowReadsBound(beforeBare);
    const beforeFacts = deliveryRecordFacts(live.ws, live.cotalHome, SPACE);
    const beforeRecordFollows = beforeFacts.observedProcess === "running" && beforeFacts.instancePid === live.deliveryPid;
    const control = `before: serving=${beforeServing} bound=${beforeBound} ${factsDetail("rec", beforeFacts)} deliveryPid=${live.deliveryPid}`;
    if (!beforeServing || !beforeBound || !beforeRecordFollows) {
      record(name, false, `control-did-not-hold · ${control} · componentRow=${oneLine(beforeComponents?.join(" ") ?? null, 150)} · bareRow=${oneLine(beforeBare, 110)}`);
      return;
    }

    const runningManager = livePidOf(live.ws, "manager");
    const noFolder = join(scratchRoot, "no-such-folder");
    const refused = await runCliAsync([distCli, "update", "--space", SPACE], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1", TMPDIR: noFolder }),
      timeoutMs: 300_000,
    });
    const refusedOut = `${refused.stdout}\n${refused.stderr}`;
    const saysWhy = refusedOut.includes(`stays on ${SOURCE_VERSION}. TMPDIR is set to ${noFolder}, which is not a folder you can write to`);
    const sameManager = livePidAlive(runningManager) && livePidOf(live.ws, "manager") === runningManager;
    const sameDelivery = livePidAlive(live.deliveryPid) && livePidOf(live.ws, "delivery") === live.deliveryPid;
    record(
      "an-unusable-temporary-folder-stops-nothing",
      refused.status === 1 && saysWhy && live.prepareCalls() === 0 && sameManager && sameDelivery,
      `rc=${String(refused.status)} saysWhy=${saysWhy} prep=${live.prepareCalls()} sameManager=${sameManager} sameDelivery=${sameDelivery} · out=${oneLine(refusedOut.slice(-600), 400)}`,
    );

    await runAgentCells(live, distCli, sharedXdgHome, seat);
    live.rows.splice(0, Infinity, agentRow(seat, "exited"), agentRow(makeSeat("asleep-seat", "seat_asleep"), "asleep"));

    const callerTemp = join(scratchRoot, "caller-tmp");
    mkdirSync(callerTemp, { mode: 0o700 });
    const cliRun = await runCliAsync([distCli, "update", "--space", SPACE], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1", TMPDIR: callerTemp }),
      timeoutMs: 300_000,
    });
    const output = `${cliRun.stdout}\n${cliRun.stderr}`;
    const seeded = existsSync(join(sharedXdgHome, "cotal", "seed", "stamp.json"));
    const moved = cliRun.status === 0 && seeded && live.prepareCalls() === 1 && live.commitCalls() === 1 &&
      !output.includes(`stays on ${SOURCE_VERSION}`) && !output.includes("did not finish");
    if (!moved) {
      record(name, false, `cut-did-not-move · rc=${String(cliRun.status)} seeded=${seeded} prep=${live.prepareCalls()} commit=${live.commitCalls()} · ${control} · out=${oneLine(output, 200)}`);
      return;
    }

    // THE BARE ROW IS READ FIRST, with no wait of any kind between the command's exit and it. That
    // row is the surface the defect showed on, and it is the one read this cell can place first: a
    // `status --components` run takes the responder reading for its own bare report before it takes
    // the component one, so putting it first would leave the earlier of its two readings ungraded.
    // A finished cut has awaited the restart: the cut awaits the release handle, the release awaits
    // `startProcessService`, that awaits the delivery adapter's readiness, and the daemon reports
    // ready only once it holds the shard-0 lease and has written its own pid record. A row that
    // only becomes bound some seconds later is a different promise than the one this suite makes.
    //
    // `--components` runs after it, so `servingOnNewPid` grades the second read, not the first.
    const afterPid = livePidOf(live.ws, "delivery");
    const afterBare = bareResponderRow(await statusText([]));
    const afterComponents = componentsDeliveryBlock(await statusText(["--components"]));
    const serving = servingRow(afterComponents);
    const afterFacts = deliveryRecordFacts(live.ws, live.cotalHome, SPACE);

    const replaced = afterPid !== undefined && afterPid !== live.deliveryPid;
    const servingOnNewPid = serving && replaced && (afterComponents ?? []).join(" ").includes(`pid ${afterPid}`);
    const bound = rowReadsBound(afterBare);
    const recordFollows = afterFacts.memberPresent && afterFacts.observedProcess === "running" && afterFacts.instancePid === afterPid;
    const oldGone = !livePidAlive(live.deliveryPid);
    record(
      name,
      servingOnNewPid && bound && recordFollows && oldGone,
      `${control} · after: firstRead=bare bound=${bound} serving=${serving} replaced=${replaced} servingOnNewPid=${servingOnNewPid} recordFollows=${recordFollows} oldGone=${oldGone} deliveryPid=${afterPid ?? "none"} ${factsDetail("rec", afterFacts)} · bareRow=${oneLine(afterBare, 110)} · componentRow=${oneLine(afterComponents?.join(" ") ?? null, 150)}`,
    );

    if (process.platform === "linux") {
      for (const [role, pid] of [["manager", livePidOf(live.ws, "manager")], ["delivery", afterPid]] as const) {
        const given = pid === undefined ? undefined : tempFolderOf(pid);
        record(
          `the-moved-${role}-keeps-the-callers-temporary-folder`,
          given === callerTemp && existsSync(given),
          `pid=${pid ?? "none"} callers=${given === callerTemp} exists=${given !== undefined && existsSync(given)} given=${given ?? "not set"}`,
        );
      }
    }
  } finally {
    const prevHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = live.cotalHome;
    try {
      await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space: SPACE }).catch(() => {});
      await stopLocalProcess(DELIVERY_PROCESS, { root: live.ws, space: SPACE }).catch(() => {});
    } finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
    }
    const teardown = await live.close();
    record(`${name}-teardown`, teardown.ok, teardown.detail);
  }
}

const scratchRoot = mkdtempSync(join(tmpdir(), "cotal-status-row-cut-"));
const sharedXdgHome = join(scratchRoot, "xdg");
mkdirSync(sharedXdgHome, { recursive: true, mode: 0o700 });
try {
  for (const [cellName, run] of [
    ["cut-keeps-the-delivery-record-on-the-serving-daemon", runRecordCell],
  ] as const) {
    const before = passed + failed;
    try {
      await run(scratchRoot, sharedXdgHome);
    } catch (error) {
      if (passed + failed === before) record(cellName, false, `cell-threw:${oneLine(error instanceof Error ? error.message : String(error), 200)}`);
    }
  }
} finally {
  rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 3 });
}

emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
