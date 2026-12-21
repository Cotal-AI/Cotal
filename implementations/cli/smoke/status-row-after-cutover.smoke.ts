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
 * THE CONTROLS ARE IN EACH CELL. Before the cut the first cell reads both surfaces and the delivery
 * record, so a green cell cannot come from a stack whose responder never bound, and it requires the
 * journal's delivery member to be observed running on the recorded daemon, which is the branch under
 * test: a folder without one takes the plain local-process path and is not what this cell grades.
 *
 * THE SECOND AND THIRD CELLS cover the state where that branch refuses: a journal member whose
 * definition record is gone. Handling it as plain local state would stop the daemon and leave an
 * unrecorded one in its place, which is the disagreement the first cell grades, so the cut stops
 * nothing and the agent host stays on its release. The second cell's member is running and the
 * third cell's is not, because who owns delivery is read from the journal alone: a crashed member
 * is still the controller's. Both read the refusal sentence and the member id out of the update's
 * own output, so a stay for any other reason cannot pass them.
 *
 * EVERY CELL STOPS THE STACK IT STARTED AND PROVES IT. The teardown reads `cotal down`'s exit
 * status and then the recorded broker pid. A `down` that refuses says "no member was stopped" and
 * exits non-zero, so a teardown that drops that status reports a green cell beside a running
 * broker. The broker is ended by the pid `up` recorded, never by a program name or an argument
 * pattern, and the teardown is a cell of its own so the failure is named rather than left to the
 * shard's leftover sweep.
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
import { emitSentinel, freePort, killAndAwaitExit } from "@cotal-ai/smoke-kit";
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
import { legacyStayLine, type LocalLegacyCutoverSeat } from "../src/commands/update-legacy-cutover.js";
import { stopLocalProcess } from "../src/lib/local-process-stop.js";
import { MANAGER_PROCESS } from "../src/lib/manager-proc.js";
import { serviceDefinitionStore, type ServiceDefinitionSnapshot } from "../src/lib/service-definitions.js";
import { instanceProjection, serviceInstances } from "../src/lib/service-instances.js";
import { readStackJournal, STACK_DEFINITION } from "../src/lib/stack-journal.js";

const SPACE = "cut_row_obs";
const DEF_SPACE = "cut_row_nodef";
const DEAD_SPACE = "cut_row_dead";
const SOURCE_VERSION = "0.205.1";
/** The replacement daemon takes shard 0 over from the one the fence stopped, and that handover can
 *  wait out the stopped holder's lease. Three lease lifetimes, polled at five seconds. */
const SERVING_POLLS = 18;
const SERVING_POLL_MS = 5_000;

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

/** A stand-in legacy Manager: the five source-side control commands the cut sends, and the version
 *  that makes the cut eligible. The replacement the cut starts is the real Manager. */
async function registerStandinManagerEndpoint(
  nc: NatsConnection,
  kvm: Kvm,
  space: string,
  instanceId: string,
  servePrincipal: string,
  seats: readonly (LocalLegacyCutoverSeat & { status: "idle" | "running" })[],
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
      handler: () => ({
        version: SOURCE_VERSION,
        custody: "legacy",
        instanceId,
        execution: "runtime",
        runtime: "pty",
        agentCount: seats.length,
        stopImpact: { resumeRequired: false },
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

/** The broker this fixture's `up` recorded, ended by that recorded pid when `down` left it running.
 *  Nothing here matches a process by program name or by a pattern over its arguments: the pid record
 *  `up` wrote is what the fixture started, and it is the only process this ends. The outcome is
 *  reported rather than hidden, so a `down` that could not stop the stack fails the cell. */
async function endRecordedBroker(pid: number | undefined): Promise<string> {
  if (pid === undefined) return "pid-was-not-recorded";
  if (!livePidAlive(pid)) return "down-stopped-it";
  try { process.kill(pid, "SIGTERM"); } catch { return "down-stopped-it"; }
  for (let i = 0; i < 40 && livePidAlive(pid); i++) await sleep(250);
  if (!livePidAlive(pid)) return "down-left-it-running-sigterm-ended-it";
  try { process.kill(pid, "SIGKILL"); } catch { /* it exited between the check and the signal */ }
  for (let i = 0; i < 20 && livePidAlive(pid); i++) await sleep(250);
  return livePidAlive(pid) ? "down-left-it-running-and-it-survived-sigkill" : "down-left-it-running-sigkill-ended-it";
}

interface ControllerStackFixture {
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
  seats: readonly (LocalLegacyCutoverSeat & { status: "idle" | "running" })[],
  distCli: string,
  sharedXdgHome: string,
): Promise<ControllerStackFixture> {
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
  let brokerPid: number | undefined;
  // The stop the stack's own command performs, then the proof it worked. `down` refuses as a whole
  // when any recorded member reads wrong, and every one of those refusals ends "no member was
  // stopped", so a swallowed exit status is a broker left running under a green cell.
  const cleanup = async (): Promise<TeardownVerdict> => {
    try { await serveHandle?.stop(); } catch { /* ignore */ }
    try { await nc?.close(); } catch { /* ignore */ }
    if (standin) await killAndAwaitExit(standin, "SIGTERM", 3_000).catch(() => {});
    let down: { status: number | null; stdout: string; stderr: string } | undefined;
    let threw: string | undefined;
    try { down = await cli(["down", "--yes", "--space", space], 120_000); }
    catch (error) { threw = error instanceof Error ? error.message : String(error); }
    const broker = await endRecordedBroker(brokerPid);
    const ok = down?.status === 0 && broker === "down-stopped-it";
    const downOut = down ? oneLine(`${down.stdout}\n${down.stderr}`, 260) : `threw:${oneLine(threw ?? "", 120)}`;
    return {
      ok,
      detail: `space=${space} down=${down ? String(down.status) : "threw"} brokerPid=${brokerPid ?? "not-recorded"} broker=${broker}${ok ? "" : ` · downOut=${downOut}`}`,
    };
  };

  try {
    const created = await cli(["space", "create", space]);
    if (created.status !== 0) throw new Error(`space-create-refused:${tail(created)}`);
    const up = await cli(["up", "-d", "--no-manager", "--server", server, "--space", space]);
    if (up.status !== 0) throw new Error(`no-manager-up-refused:${tail(up)}`);
    const deliveryPid = livePidOf(ws, "delivery");
    if (deliveryPid === undefined || !livePidAlive(deliveryPid)) throw new Error(`no-manager-up-recorded-no-delivery:${tail(up)}`);
    // Read before anything else can change it: the teardown proves this exact process is gone.
    brokerPid = livePidOf(ws, "nats");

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
    const registered = await registerStandinManagerEndpoint(nc, kvm, space, claimed.instanceId, principalKey(DEV_OWNER, claimed.serveIdentity.id).key, seats);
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

    return { ws, cotalHome, deliveryPid, brokerPid, prepareCalls: registered.prepareCalls, commitCalls: registered.commitCalls, close: cleanup };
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

/** The instance id the stack journal names for its delivery member, which is the id a refusal over
 *  that member has to print. */
function deliveryMemberId(ws: string, cotalHome: string, space: string): string | undefined {
  return withCotalHome(cotalHome, () => {
    const journal = readStackJournal(ws)?.journal;
    if (journal?.space !== space) return undefined;
    return journal.members.find((row) => row.role === "delivery")?.instanceId ?? undefined;
  });
}

function servingRow(block: string[] | null): boolean {
  return block !== null && /^ {2}delivery\s+serving\b/.test(block[0]!);
}

function makeSeat(label: string): LocalLegacyCutoverSeat {
  const uid = createHash("sha256").update(`${label}-${randomUUID()}`).digest("hex").slice(0, 26);
  return { name: "seat_alpha", principal: "local.seat_alpha", lifecycleUid: uid, sessionId: `ses_${uid.slice(0, 16)}`, connector: "codex" };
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

async function runRecordCell(scratchRoot: string, sharedXdgHome: string): Promise<void> {
  const name = "cut-keeps-the-delivery-record-on-the-serving-daemon";
  const distCli = distCliPath();
  const seat = makeSeat("row-seat");

  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "row-stack", SPACE, [{ ...seat, status: "idle" }], distCli, sharedXdgHome);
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

    const cliRun = await runCliAsync([distCli, "update", "--space", SPACE], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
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

    const afterPid = livePidOf(live.ws, "delivery");
    let afterComponents: string[] | null = null;
    let serving = false;
    let polls = 0;
    for (let i = 0; i < SERVING_POLLS; i++) {
      polls = i + 1;
      afterComponents = componentsDeliveryBlock(await statusText(["--components"]));
      serving = servingRow(afterComponents);
      if (serving) break;
      await sleep(SERVING_POLL_MS);
    }
    const afterBare = bareResponderRow(await statusText([]));
    const afterFacts = deliveryRecordFacts(live.ws, live.cotalHome, SPACE);

    const replaced = afterPid !== undefined && afterPid !== live.deliveryPid;
    const servingOnNewPid = serving && replaced && (afterComponents ?? []).join(" ").includes(`pid ${afterPid}`);
    const bound = rowReadsBound(afterBare);
    const recordFollows = afterFacts.memberPresent && afterFacts.observedProcess === "running" && afterFacts.instancePid === afterPid;
    const oldGone = !livePidAlive(live.deliveryPid);
    record(
      name,
      servingOnNewPid && bound && recordFollows && oldGone,
      `${control} · after: polls=${polls} serving=${serving} replaced=${replaced} servingOnNewPid=${servingOnNewPid} bound=${bound} recordFollows=${recordFollows} oldGone=${oldGone} deliveryPid=${afterPid ?? "none"} ${factsDetail("rec", afterFacts)} · componentRow=${oneLine(afterComponents?.join(" ") ?? null, 150)} · bareRow=${oneLine(afterBare, 110)}`,
    );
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

/** The sentence the cut prints when the journal's delivery member has no readable definition, with
 *  the member's own id in it. Both missing-definition cells read this rather than the stay line
 *  alone: a stay has other reasons of its own, a seed gate or a held maintenance lock among them,
 *  and a cell that reads only "stays on <version>" passes on any of them. */
function missingDefinitionRefusal(instanceId: string): string {
  return `the stack's delivery member ${instanceId} has no readable definition, so its controller stop and restart could not be established and nothing was stopped`;
}

/** The teardown both missing-definition cells share. The definition goes back FIRST and is read
 *  back: `cotal down` refuses as a whole when a recorded member's definition is missing
 *  (`implementations/cli/src/commands/stack-down.ts:144`, "no member was stopped"), which leaves
 *  every member running, the broker included. The restore, `down` and the recorded broker's state
 *  all land in one teardown verdict the cell fails on. */
async function closeDefinitionCell(
  name: string,
  live: ControllerStackFixture,
  space: string,
  saved: ServiceDefinitionSnapshot | undefined,
): Promise<void> {
  let restored = "none-was-removed";
  if (saved) {
    const value = saved.record.value;
    try {
      withCotalHome(live.cotalHome, () => serviceDefinitionStore(space).commit(STACK_DEFINITION.delivery, undefined, value));
      restored = withCotalHome(live.cotalHome, () => serviceDefinitionStore(space).read(STACK_DEFINITION.delivery)) ? "restored" : "restore-wrote-nothing";
    } catch (error) {
      restored = `restore-refused:${oneLine(error instanceof Error ? error.message : String(error), 110)}`;
    }
  }
  const prevHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = live.cotalHome;
  try {
    await stopLocalProcess(MANAGER_PROCESS, { root: live.ws, space }).catch(() => {});
    await stopLocalProcess(DELIVERY_PROCESS, { root: live.ws, space }).catch(() => {});
  } finally {
    if (prevHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = prevHome;
  }
  const teardown = await live.close();
  record(`${name}-teardown`, teardown.ok && restored !== "restore-wrote-nothing" && !restored.startsWith("restore-refused"), `definition=${restored} · ${teardown.detail}`);
}

/** A delivery member the journal names, whose definition record is gone, refuses the cut before
 *  anything is stopped, rather than handling a daemon the journal says the controller owns as plain
 *  local state. This cell's member is running. The state is built through the definition store's own
 *  commit, the call `cotal up` uses to retire a definition. */
async function runMissingDefinitionCell(scratchRoot: string, sharedXdgHome: string): Promise<void> {
  const name = "cut-refuses-a-running-delivery-member-whose-definition-is-missing";
  const distCli = distCliPath();
  const seat = makeSeat("nodef-seat");

  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "nodef-stack", DEF_SPACE, [{ ...seat, status: "idle" }], distCli, sharedXdgHome);
  } catch (error) {
    record(name, false, `fixture-stack-did-not-come-up:${oneLine(error instanceof Error ? error.message : String(error), 240)}`);
    return;
  }

  const env = sandboxedCliEnv(live.cotalHome, sharedXdgHome);
  const readDefinition = (): ServiceDefinitionSnapshot | undefined =>
    withCotalHome(live.cotalHome, () => serviceDefinitionStore(DEF_SPACE).read(STACK_DEFINITION.delivery));
  let saved: ServiceDefinitionSnapshot | undefined;

  try {
    // THE CONTROLS: the journal names a delivery member, its definition is there and its daemon
    // runs, then the definition is gone and the daemon still runs.
    const memberId = deliveryMemberId(live.ws, live.cotalHome, DEF_SPACE);
    const present = readDefinition();
    const runningBefore = livePidAlive(live.deliveryPid);
    if (!memberId || !present || !runningBefore) {
      record(name, false, `control-did-not-hold · member=${memberId ?? "none"} definition=${present !== undefined} daemonRunning=${runningBefore} deliveryPid=${live.deliveryPid}`);
      return;
    }
    saved = present;
    withCotalHome(live.cotalHome, () => serviceDefinitionStore(DEF_SPACE).commit(STACK_DEFINITION.delivery, present, undefined));
    const removed = readDefinition() === undefined;
    const stillRunning = livePidAlive(live.deliveryPid);
    if (!removed || !stillRunning) {
      record(name, false, `control-did-not-hold · removed=${removed} daemonRunning=${stillRunning} deliveryPid=${live.deliveryPid}`);
      return;
    }

    const cliRun = await runCliAsync([distCli, "update", "--space", DEF_SPACE], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
      timeoutMs: 300_000,
    });
    const output = `${cliRun.stdout}\n${cliRun.stderr}`;
    const stayed = output.includes(legacyStayLine(DEF_SPACE, SOURCE_VERSION));
    const saidWhy = output.includes(missingDefinitionRefusal(memberId));
    const saidRemedy = output.includes("run `cotal up` in this folder");
    const samePid = livePidOf(live.ws, "delivery") === live.deliveryPid && livePidAlive(live.deliveryPid);
    const components = componentsDeliveryBlock(await cliStatusText(distCli, live.ws, env, DEF_SPACE, ["--components"]));
    const stillServing = servingRow(components) && (components ?? []).join(" ").includes(`pid ${live.deliveryPid}`);
    record(
      name,
      cliRun.status === 0 && stayed && saidWhy && saidRemedy && live.prepareCalls() === 0 && samePid && stillServing,
      `rc=${String(cliRun.status)} stayLine=${stayed} saidWhy=${saidWhy} saidRemedy=${saidRemedy} prepare=${live.prepareCalls()} samePid=${samePid} stillServing=${stillServing} member=${memberId} · componentRow=${oneLine(components?.join(" ") ?? null, 150)} · out=${oneLine(output, 240)}`,
    );
  } finally {
    await closeDefinitionCell(name, live, DEF_SPACE, saved);
  }
}

/** The same refusal for a member whose daemon is NOT running, which is the rule the fence reads:
 *  who owns delivery comes from the journal alone, never from whether the member happens to be up.
 *  Reading ownership from the observation hands a crashed member to the plain local path, which
 *  stops whatever pid record it finds and starts a daemon the stack records nothing about, and that
 *  is the disagreement between the two status surfaces the first cell grades. The daemon is ended by
 *  its recorded pid and its plain pid record is cleared through the product's own local stop, so the
 *  stack is left with a journal member, an instance record naming a gone process, and nothing else. */
async function runStoppedMemberCell(scratchRoot: string, sharedXdgHome: string): Promise<void> {
  const name = "cut-refuses-a-stopped-delivery-member-whose-definition-is-missing";
  const distCli = distCliPath();
  const seat = makeSeat("dead-seat");

  let live: ControllerStackFixture;
  try {
    live = await openControllerStack(scratchRoot, "dead-stack", DEAD_SPACE, [{ ...seat, status: "idle" }], distCli, sharedXdgHome);
  } catch (error) {
    record(name, false, `fixture-stack-did-not-come-up:${oneLine(error instanceof Error ? error.message : String(error), 240)}`);
    return;
  }

  const readDefinition = (): ServiceDefinitionSnapshot | undefined =>
    withCotalHome(live.cotalHome, () => serviceDefinitionStore(DEAD_SPACE).read(STACK_DEFINITION.delivery));
  let saved: ServiceDefinitionSnapshot | undefined;

  try {
    const memberId = deliveryMemberId(live.ws, live.cotalHome, DEAD_SPACE);
    const present = readDefinition();
    if (!memberId || !present || !livePidAlive(live.deliveryPid)) {
      record(name, false, `control-did-not-hold · member=${memberId ?? "none"} definition=${present !== undefined} daemonRunning=${livePidAlive(live.deliveryPid)} deliveryPid=${live.deliveryPid}`);
      return;
    }
    saved = present;

    try { process.kill(live.deliveryPid, "SIGKILL"); } catch { /* it is already gone */ }
    for (let i = 0; i < 40 && livePidAlive(live.deliveryPid); i++) await sleep(250);
    const prevHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = live.cotalHome;
    try { await stopLocalProcess(DELIVERY_PROCESS, { root: live.ws, space: DEAD_SPACE }); }
    catch { /* the control below reads the record itself */ }
    finally {
      if (prevHome === undefined) delete process.env.COTAL_HOME;
      else process.env.COTAL_HOME = prevHome;
    }
    withCotalHome(live.cotalHome, () => serviceDefinitionStore(DEAD_SPACE).commit(STACK_DEFINITION.delivery, present, undefined));

    // THE CONTROLS: the member is still the journal's, its daemon is gone, no plain delivery pid
    // record is left to take the other branch, and the definition is gone.
    const facts = deliveryRecordFacts(live.ws, live.cotalHome, DEAD_SPACE);
    const daemonGone = !livePidAlive(live.deliveryPid);
    const noPlainRecord = livePidOf(live.ws, "delivery") === undefined;
    const removed = readDefinition() === undefined;
    if (!facts.memberPresent || !daemonGone || !noPlainRecord || !removed) {
      record(name, false, `control-did-not-hold · daemonGone=${daemonGone} noPlainRecord=${noPlainRecord} removed=${removed} · ${factsDetail("rec", facts)}`);
      return;
    }

    const cliRun = await runCliAsync([distCli, "update", "--space", DEAD_SPACE], {
      cwd: live.ws,
      env: sandboxedCliEnv(live.cotalHome, sharedXdgHome, { COTAL_ALLOW_CHECKOUT_SEED: "1" }),
      timeoutMs: 300_000,
    });
    const output = `${cliRun.stdout}\n${cliRun.stderr}`;
    const stayed = output.includes(legacyStayLine(DEAD_SPACE, SOURCE_VERSION));
    const saidWhy = output.includes(missingDefinitionRefusal(memberId));
    const startedNothing = livePidOf(live.ws, "delivery") === undefined && !livePidAlive(live.deliveryPid);
    record(
      name,
      cliRun.status === 0 && stayed && saidWhy && live.prepareCalls() === 0 && startedNothing,
      `rc=${String(cliRun.status)} stayLine=${stayed} saidWhy=${saidWhy} prepare=${live.prepareCalls()} startedNothing=${startedNothing} member=${memberId} · ${factsDetail("rec", facts)} · out=${oneLine(output, 240)}`,
    );
  } finally {
    await closeDefinitionCell(name, live, DEAD_SPACE, saved);
  }
}

const scratchRoot = mkdtempSync(join(tmpdir(), "cotal-status-row-cut-"));
const sharedXdgHome = join(scratchRoot, "xdg");
mkdirSync(sharedXdgHome, { recursive: true, mode: 0o700 });
try {
  for (const [cellName, run] of [
    ["cut-keeps-the-delivery-record-on-the-serving-daemon", runRecordCell],
    ["cut-refuses-a-running-delivery-member-whose-definition-is-missing", runMissingDefinitionCell],
    ["cut-refuses-a-stopped-delivery-member-whose-definition-is-missing", runStoppedMemberCell],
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
