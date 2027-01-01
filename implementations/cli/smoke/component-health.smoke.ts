/**
 * LIVE COMPONENT-HEALTH SMOKE (#758).
 *
 * Reproduction first: an endpoint holds and continuously renews a manager lease, writes the local
 * manager PID record, but never registers or serves the manager service.  The existing `cotal ps`
 * cannot distinguish that fixture from a broker with no manager-service registry: both fail with
 * the same service-registry / no-manager answer.  The new `cotal status --components` must instead
 * preserve the local component record and say `manager not-serving` with a non-zero exit distinct
 * from a truly absent manager.
 *
 * This is intentionally an OPEN mesh: it removes minting from the experiment so the only changed
 * variable is the component's own manager control surface.  The holder renews its real manager
 * lease against a real JetStream broker; it is not a hand-written fake of a status reply.  The
 * verdict regression cell separately registers a real status endpoint and serves a manager-shaped
 * foreign-owner reconciliation payload; the manager suite owns reconciliation-state generation.
 *
 * The dashboard cells are the exception. The shipped `web` service preset serves only a static-auth
 * target with a protected credential file, so those cells run on their own static-auth stack in a
 * second sandbox root and stop it before the open-mesh cells continue. They also check that the
 * preset refuses a posting setup with one of its two flags, that a start names the remove and add
 * that change a saved definition it refuses, and that a --read-only start of a posting definition
 * is refused before it saves.
 *
 * Run: pnpm smoke:component-health
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect } from "@nats-io/transport-node";
import {
  CotalEndpoint,
  SERVICE_READY,
  VOID_SCHEMA,
  authorizeServeGrant,
  compileContract,
  contractArtifactCanonicalBytes,
  contractDigest,
  contractStoreContext,
  createEndpointStreams,
  createSpaceStreams,
  deliveryBucket,
  endpointRegistrationBarrier,
  epAuthBucket,
  epClassQueueGroup,
  epServeFilter,
  mintCreds,
  newIdentity,
  openRecordsBucket,
  provisionEndpointGateOpen,
  publishContractArtifact,
  registerServiceInstance,
  serveEndpoint,
  serveIssuanceGateKv,
  serverConfig,
  setupSpaceStreams,
  writeServiceStatus,
} from "@cotal-ai/core";
import { CONNECTION_EVICTOR_CREDS_KIND, DELIVERY_CREDS_KIND, DELIVERY_PIDFILE, MEMBERSHIP_CONFIG_KIND, MEMBERSHIP_OBSERVER_CREDS_KIND, MEMBERSHIP_RW_CREDS_KIND, MANAGER_PIDFILE, WEB_PIDFILE, WEB_SERVICE_ADAPTER, WEB_SESSION_FILE, assertRecordIdentity, authDir, canonicalLocalProcessPath, connectionEvictorCredsKey, defaultStartToken, deliveryCredsKey, loadSpaceAuth, membershipObserverCredsKey, processStopped, renewalRecordPath, setAdoptedCurrent, spaceKey, spaceSegment, verifyIdentityPin, writeRenewalRecord } from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, assertSmokeSandboxDown, freePort, recordSmokeSandbox, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { StatusResult } from "../src/commands/status.js";
import { openTelemetryIntake } from "./_telemetry-intake.js";

const WT = resolve(import.meta.dirname, "..", "..", "..");
const CLI = join(WT, "bin", "cotal.ts");
const TSX = join(WT, "node_modules", ".bin", "tsx");
// Children this suite holds and signals run under Node itself with the tsx loader, so each
// ChildProcess is the real CLI or holder. `.bin/tsx` would add a wrapper that relays only SIGINT
// and SIGTERM, and a SIGKILL would end only that wrapper.
const TSX_LOADER = import.meta.resolve("tsx");
const HOLDER = join(import.meta.dirname, "component-health-holder.mjs");
const SPACE = "component-health";
const INSTANCE = "h".repeat(26);
const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}component-health-root-`));
const home = mkdtempSync(join(tmpdir(), "cotal-component-health-home-"));
const xdgConfigHome = join(home, "xdg");
const store = join(root, "jetstream");
// The dashboard's static-auth stack and its credential file. The credential stays outside both
// managed `.cotal` directories and COTAL_HOME, where an explicit credential export is refused.
const WEB_SPACE = "component-health-web";
const webRoot = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}component-health-web-root-`));
const openRoot = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}component-health-open-root-`));
const controllerRoot = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}component-health-controller-root-`));
const credsDir = mkdtempSync(join(tmpdir(), "cotal-component-health-creds-"));
// `cotal up` and `cotal service start` below leave the stack and the dashboard in `webRoot` but
// outside the runner's process group, and a killed run never reaches `finally`, so the watchdog that
// recording starts is what stops them. `cliIn` guards each `down` with the anchor of the root it runs in.
const sandboxes = new Map([
  [root, recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome })],
  [webRoot, recordSmokeSandbox({ root: webRoot, cotalHome: home, xdgConfigHome })],
  [openRoot, recordSmokeSandbox({ root: openRoot, cotalHome: home, xdgConfigHome })],
  [controllerRoot, recordSmokeSandbox({ root: controllerRoot, cotalHome: home, xdgConfigHome })],
]);

let pass = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  assert.ok(cond, `${name}${extra === undefined ? "" : ` — ${JSON.stringify(extra)}`}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const env = { ...process.env };
for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
Object.assign(env, { HOME: home, USERPROFILE: home, LOCALAPPDATA: home, COTAL_HOME: home, XDG_CONFIG_HOME: xdgConfigHome, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" });
const telemetryFile = join(home, process.platform === "win32" ? "Cotal" : ".cotal", "telemetry.json");

async function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const done = (open: boolean) => { socket.destroy(); resolve(open); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.setTimeout(250, () => done(false));
  });
}

async function checkOpenRestartAdvice(space: string, server: string, health: string): Promise<void> {
  const moved = `${openRoot}-moved`;
  const port = Number(new URL(server).port);
  renameSync(openRoot, moved);
  try {
    const implicit = cliIn(moved, ["status", "--components"]);
    const implicitRows = implicit.stdout.split("Component Health")[1] ?? "";
    check("implicit component status preserves the reachable listener and move-back guidance for an open project",
      implicit.status === 3 && /target\s+refused/.test(implicitRows) && implicitRows.includes(`registered ${server} · reachable · stack health cannot be checked at the recorded project folder`)
      && implicitRows.includes(`move this folder back to ${openRoot}`), `${implicit.stdout}${implicit.stderr}`);
    const status = cliIn(moved, ["status", "--components", "--space", space]);
    const rows = status.stdout.split("Component Health")[1] ?? "";
    check("moving an open project preserves listener reachability without grading the broker absent",
      status.status === 3 && status.stdout.includes("project folder was moved or deleted") && rows.includes(`broker           refused · registered ${server} · reachable`) && rows.includes("stack health cannot be checked at the recorded project folder"), `${status.stdout}${status.stderr}`);
    check("the moved open stack keeps the serving manager, unused delivery, and live listener observations",
      /manager\s+serving/.test(rows) && /delivery\s+not-started.*not used on an open mesh/.test(rows) && await portOpen(port), rows);
  } finally { renameSync(moved, openRoot); }

  const pid = Number(/^  manager +serving[^\n]*lease pid (\d+)/m.exec(health)?.[1]);
  assert.ok(Number.isSafeInteger(pid) && pid > 0, health);
  process.kill(pid, "SIGTERM");
  for (let i = 0; i < 100 && defaultStartToken(pid) !== undefined; i++) await sleep(50);
  const seed = join(openRoot, ".cotal", "channels.json");
  writeFileSync(seed, '{"channels":\n');
  try {
    const status = cliIn(openRoot, ["status", "--plain", "--space", space]);
    const ps = cliIn(openRoot, ["ps", "--plain", "--space", space]);
    for (const [result, code] of [[status, 0], [ps, 2]] as const) {
      const text = `${result.stdout}${result.stderr}`.replace(/\s+/g, " ");
      check(`exit ${code} names the malformed channel seed before a manager restart`, result.status === code && text.includes(`the channels file ${seed} is not valid JSON`) && text.includes(`fix or remove ${seed}`) && !text.includes("Restart this stack's stopped members") && !text.includes("with bare `cotal up`"), text);
    }
    check("the restart diagnosis keeps the owned broker running and manager gone observations",
      /^  stack-broker +[^\n]* running /m.test(status.stdout) && /^  stack-manager +[^\n]* gone /m.test(status.stdout) && ps.stderr.includes("TARGET_UNAVAILABLE") && await portOpen(port), `${status.stdout}${ps.stderr}`);
  } finally { rmSync(seed); }
  const ps = cliIn(openRoot, ["ps", "--plain", "--space", space]);
  check("with the seed repaired ps gives normal manager restart advice", ps.status === 2 && /with bare `cotal up`/.test(ps.stderr), `${ps.stdout}${ps.stderr}`);
}

function cli(...args: string[]) {
  return cliIn(root, args);
}

function cliIn(cwd: string, args: string[], timeout = 30_000, childEnv = env) {
  assertSmokeSandboxDown(sandboxes.get(cwd), args, { cwd, env: childEnv });
  return spawnSync(TSX, [CLI, ...args], { cwd, env: childEnv, encoding: "utf8", timeout });
}

async function checkStoppedRestartBlockers(cwd: string, server: string): Promise<void> {
  const inspect = (remedy: string) => {
    const report = cliIn(cwd, ["status", "--components"]);
    const [main = "", health = ""] = report.stdout.split("\nComponent Health\n");
    check(`component health preserves absence and names the prerequisite: ${remedy}`,
      report.status === 1 && main.includes(remedy) && /target\s+absent · not-started/.test(health) &&
      health.includes(remedy) && !health.includes("start it again with"), report.stdout + report.stderr);
  };
  const store = join(cwd, ".cotal", "nats");
  if (process.getuid?.() !== 0) {
    chmodSync(store, 0o500);
    try { inspect(`chmod -R u+w ${store}`); }
    finally { chmodSync(store, 0o700); }
  }
  const { hostname, port } = new URL(server);
  const listener = createServer((socket) => socket.destroy());
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(Number(port), hostname, resolve);
  });
  try { inspect(`stop the process listening on ${hostname}:${port}`); }
  finally { await new Promise<void>((resolve) => listener.close(() => resolve())); }
}

function checkStoppedDirectoryRepair(cwd: string, space: string): void {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const control = join(cwd, ".cotal");
  const mode = statSync(control).mode & 0o777;
  const before = readdirSync(control).sort();
  const remedy = `chmod u+wx ${control}`;
  const verdict = `"${space}" is stopped; its last operation, \`cotal down\`, completed`;
  chmodSync(control, 0o500);
  try {
    for (const [flag, exit] of [["--plain", 0], ["--components", 1]] as const) {
      const report = cliIn(cwd, ["status", flag, "--space", space]);
      const [main = "", health = ""] = report.stdout.split("\nComponent Health\n");
      check(`status ${flag} keeps the stopped verdict and names the control directory repair`,
        report.status === exit && main.includes(verdict) && main.includes(remedy) && !report.stdout.includes("start it again with") &&
        (flag === "--plain" || (/target\s+absent · not-started/.test(health) && health.includes(verdict) && health.includes(remedy))), `${report.stdout}${report.stderr}`);
    }
    const report = cliIn(cwd, ["ps", "--json", "--space", space]);
    const body = JSON.parse(report.stdout) as { error?: { code?: string; message?: string; remedy?: string } };
    check("ps keeps the stopped refusal and gives the control directory repair instead of a restart",
      report.status === 2 && body.error?.code === "TARGET_UNAVAILABLE" && body.error.message?.startsWith(verdict) === true &&
      body.error.remedy?.includes(remedy) === true && !body.error.remedy.includes("start it again with"), body);
    check("stopped-stack diagnostics leave the control directory and its permissions alone",
      (statSync(control).mode & 0o777) === 0o500 && JSON.stringify(readdirSync(control).sort()) === JSON.stringify(before));
  } finally { chmodSync(control, mode); }
}

async function cliAsync(args: string[], childEnv = env, cwd = root): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ["--import", TSX_LOADER, CLI, ...args], { cwd, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk) => { stdout += chunk; });
  child.stderr?.on("data", (chunk) => { stderr += chunk; });
  const status = await new Promise<number | null>((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("CLI timed out"));
    }, 30_000);
    child.once("error", (error) => { clearTimeout(timer); reject(error); });
    child.once("close", (code) => { clearTimeout(timer); resolve(code); });
  });
  return { status, stdout, stderr };
}

/** The old-surface fact under comparison, excluding unrelated process-wide advisories whose
 * presence depends on whether this particular subprocess crossed an approximate CPU threshold. */
function oldManagerAnswer(text: string): string | undefined {
  return text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .split("\n")
    .map((line) => line.trim())
    .find((line) => /failed-precondition: the service registry for "manager"|no manager reachable/i.test(line));
}

async function waitForFile(path: string): Promise<void> {
  for (let i = 0; i < 100 && !existsSync(path); i++) await sleep(50);
  assert.ok(existsSync(path), `fixture never wrote ${path}`);
}

async function stop(target: ChildProcess | undefined): Promise<void> {
  const pid = target?.pid;
  if (!pid) return;
  try { process.kill(pid, "SIGTERM"); } catch { /* already gone */ }
  for (let i = 0; i < 30; i++) {
    try { process.kill(pid, 0); } catch { return; }
    await sleep(50);
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

async function writeDeliveryHolder(): Promise<ChildProcess> {
  const script = join(WT, "implementations", "cli", "smoke", "component-health-delivery-holder.mjs");
  const child = spawn(process.execPath, [script, server, SPACE], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  teardownOnSignal(child);
  child.stderr?.on("data", (chunk) => process.stderr.write(`delivery fixture: ${chunk}`));
  try {
    // The holder prints its PID after the broker acknowledges the not-ready lease.
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("delivery holder did not report its lease")), 60_000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("close", (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`delivery holder exited before reporting its lease (${signal ?? code})`));
      });
      child.stdout.once("data", () => { clearTimeout(timer); resolve(); });
    });
    assert.ok(child.pid, "delivery holder received a pid");
    writeFileSync(join(root, ".cotal", "delivery.pid"), String(child.pid));
    return child;
  } catch (error) {
    await stop(child);
    throw error;
  }
}

const SERVED_INSTANCE = "s".repeat(26);
const FOREIGN_INSTANCE = "f".repeat(26);
const FOREIGN_REMEDY = "the owning manager must reconcile or an operator must perform an explicit CAS takeover";
const FOREIGN_FAILURE_FACT = `static alias=foreign-owned phase=active disposition=refused remedy=${FOREIGN_REMEDY}`;

async function serveManagerWithForeignRefusal(): Promise<{ close(): Promise<void> }> {
  const nc = await connect({ servers: server });
  const kvm = new Kvm(nc);
  await createEndpointStreams(await jetstreamManager(nc), kvm, SPACE);
  await kvm.create(deliveryBucket(SPACE), { ttl: 10_000 }).catch(async () => { await kvm.open(deliveryBucket(SPACE)); });

  const input = compileContract({ root: VOID_SCHEMA });
  const outputSchema = { type: "object" } as const;
  const output = compileContract({ root: outputSchema });
  const document = {
    urn: "ai.cotal.test.component-health-manager",
    revision: 1,
    attributes: [],
    events: [],
    commands: [{
      name: "status",
      class: "ephemeral" as const,
      targeted: false,
      capability: "manager.read",
      inputDigest: input.closureDigest,
      outputDigest: output.closureDigest,
    }],
  };
  const documentManifest = { v: 1 as const, root: contractDigest(document), members: [] as string[] };
  const artifacts = [
    VOID_SCHEMA,
    { v: 1 as const, root: contractDigest(VOID_SCHEMA), members: [] as string[] },
    outputSchema,
    { v: 1 as const, root: contractDigest(outputSchema), members: [] as string[] },
    document,
    documentManifest,
  ];
  const artifactIndex = new Map(artifacts.map((value) => [contractDigest(value), value]));
  const contractStore = await contractStoreContext(nc, SPACE);
  for (const value of artifactIndex.values())
    await publishContractArtifact(contractStore, contractArtifactCanonicalBytes(value));

  const recordsKv = await openRecordsBucket(nc, SPACE);
  const authKv = await kvm.open(epAuthBucket(SPACE));
  const authority = {
    authorize: (endpoint: string, owner: string) => ({ authorized: endpoint === "manager" && owner === "local", revision: 0 }),
  };
  await provisionEndpointGateOpen(authKv, {
    endpoint: "manager",
    instanceId: SERVED_INSTANCE,
    principal: "local.mgr",
  });
  const barrier = endpointRegistrationBarrier(authKv, SPACE, {
    endpoint: "manager",
    instanceId: SERVED_INSTANCE,
    opId: "r".repeat(26),
  });
  const { registrationRevision } = await registerServiceInstance(recordsKv, {
    space: SPACE,
    spec: { endpoint: "manager", owner: "local", clusterDigests: [contractDigest(documentManifest)], protocol: { v: 1 } },
    instanceId: SERVED_INSTANCE,
    registrant: { owner: "local" },
    authority,
    barrier,
    readClusterArtifact: (digest) => artifactIndex.get(digest),
  });
  const fence = serveIssuanceGateKv(authKv, SPACE, { endpoint: "manager", instanceId: SERVED_INSTANCE });
  const observed = await fence.observe();
  assert.ok(observed, "manager service issuance gate exists after registration");
  const grant = await authorizeServeGrant(recordsKv, {
    space: SPACE,
    endpoint: "manager",
    instanceId: SERVED_INSTANCE,
    epoch: observed.processEpoch,
    holder: { owner: "local" },
    authority,
    readProcessEpoch: () => observed.processEpoch,
    readClusterArtifact: (digest) => artifactIndex.get(digest),
  });
  await writeServiceStatus(recordsKv, {
    endpoint: "manager",
    instanceId: SERVED_INSTANCE,
    epoch: observed.processEpoch,
    status: { state: SERVICE_READY, epoch: observed.processEpoch, observedSpecRevision: registrationRevision },
    readProcessEpoch: () => observed.processEpoch,
  });
  const service = serveEndpoint(nc, SPACE, grant, [{
    command: "status",
    contract: { input, output },
    handler: () => ({
      instanceId: SERVED_INSTANCE,
      runtime: "pty",
      custody: "legacy",
      agentCount: 0,
      uptimeMs: 1,
      connectors: [],
      classSpawn: true,
      staticReconciliation: {
        state: "failed",
        failures: [{
          alias: "foreign-owned",
          actor: "a".repeat(26),
          lifecycleUid: "u".repeat(26),
          phase: "active",
          attempts: 1,
          maxAttempts: 3,
          disposition: "refused",
          lastError: `the durable slot belongs to manager instance ${FOREIGN_INSTANCE}, not ${SERVED_INSTANCE}`,
          remedy: FOREIGN_REMEDY,
        }],
      },
    }),
  }], { public: true });
  await nc.flush();

  const health = new CotalEndpoint({
    space: SPACE,
    servers: server,
    channels: [],
    consume: false,
    registerPresence: false,
    watchPresence: false,
    watchChannels: false,
    card: { name: "component-health-serving-manager", kind: "endpoint" },
  });
  health.on("error", (error) => console.error(`serving fixture endpoint error: ${error.message}`));
  await health.start();
  const managerLease = {
    holder: health.ref().id,
    instanceId: SERVED_INSTANCE,
    runtime: "pty",
    root,
    pid: process.pid,
  };
  let managerLeaseRevision = await health.acquireManagerLease(managerLease);
  // The READY flip moves the revision, and release is a compare-and-swap against the revision this
  // endpoint last owned, so carry the one markReady returned, not the one acquire did.
  let deliveryLeaseRevision = await health.markDeliveryLeaseReady(0, await health.acquireDeliveryLease(0));
  // Several CLI reads use this endpoint. Renew the leases so slow runners measure live health.
  let renewing: Promise<void> | undefined;
  const renew = async () => {
    managerLeaseRevision = await health.renewManagerLease(managerLease, managerLeaseRevision);
    deliveryLeaseRevision = await health.renewDeliveryLease(0, deliveryLeaseRevision);
  };
  const heartbeat = setInterval(() => {
    renewing ??= renew().catch((error) => {
      console.error(`serving fixture lease renewal failed: ${error.message}`);
      process.exitCode = 1;
    }).finally(() => { renewing = undefined; });
  }, 500).unref();
  for (const pidfile of [MANAGER_PIDFILE, DELIVERY_PIDFILE])
    writeFileSync(canonicalLocalProcessPath(pidfile, { root, space: SPACE }), String(process.pid));
  // The per-space renewal record, through the workspace seam (#1850): the root-only spelling
  // this fixture used to write is a pre-per-space leftover that `status` deliberately does not read.
  writeRenewalRecord(root, SPACE, {
    ts: "2026-09-06T00:00:00.000Z", owner: "fixture", results: [], adoption: { ok: true },
  });

  return {
    close: async () => {
      clearInterval(heartbeat);
      await renewing;
      await service.stop();
      await health.releaseDeliveryLease(0, deliveryLeaseRevision).catch(() => {});
      await health.releaseManagerLease(SERVED_INSTANCE, managerLeaseRevision).catch(() => {});
      await health.stop().catch(() => {});
      await nc.drain().catch(() => nc.close());
    },
  };
}

async function checkFolderProcessScope(): Promise<void> {
  const otherSpace = "component-health-other";
  const otherRoot = join(home, "other-mesh");
  mkdirSync(otherRoot, { mode: 0o700 });
  const nc = await connect({ servers: server });
  try {
    await createSpaceStreams(await jetstreamManager(nc), otherSpace);
    await new Kvm(nc).create(deliveryBucket(otherSpace), { ttl: 10_000 });
  } finally { await nc.close(); }
  const add = await cliAsync(["space", "add", otherSpace, "--server", server, "--root", otherRoot, "--mode", "open"]);
  check("register a second space on the live broker", add.status === 0, add.stderr);
  const report = async (space: string) => {
    const result = await cliAsync(["status", "--space", space, "--json"]);
    check(`status reads ${space}`, result.status === 0, result.stderr);
    return (JSON.parse(result.stdout) as { result: StatusResult }).result;
  };
  const row = (report: StatusResult, name: string) => report.folder.processes?.find((process) => process.name === name);
  const local = await report(SPACE);
  const localManager = row(local, "manager"), localDelivery = row(local, "delivery");
  check("status verifies the live Manager and responder in the selected folder",
    local.folder.processSpace === SPACE && localManager?.pid === process.pid && localManager.state === "running" &&
    !localManager.detail?.includes("unchecked") && localDelivery?.detail === "responder bound", { localManager, localDelivery });
  const other = await report(otherSpace);
  const manager = row(other, "manager"), delivery = row(other, "delivery");
  check("status selects the other space but keeps this folder's identity",
    other.selected.resolved && other.selected.space === otherSpace && other.folder.processSpace === SPACE);
  check("the other space's Manager does not grade this folder's live Manager",
    manager?.pid === process.pid && manager.state === "running" && manager.detail?.includes("service unchecked") === true, manager);
  check("the other space's delivery lease does not grade this folder's live responder",
    delivery?.pid === process.pid && delivery.state === "running" && delivery.detail?.includes("responder state unchecked") === true &&
    delivery.detail.includes(`status --components --space ${SPACE}`), delivery);
}

/** Managers that take requests from the shared queue and never answer, as computers that lost their
 *  network do. This folder's own manager is healthy, so no command may blame or end its process. */
async function checkSilentQueueMembers(space: string, address: string): Promise<void> {
  const nc = await connect({ servers: address });
  try {
    const describe = epServeFilter(space, "one", "manager").replace(/>$/, "describe.>");
    for (let member = 0; member < 200; member++) nc.subscribe(describe, { queue: epClassQueueGroup("manager"), callback: () => {} });
    await nc.flush();
    const read = (command: string) => cliAsync([command, "--space", space, "--json"], env, openRoot);
    const status = await read("status");
    const manager = (JSON.parse(status.stdout) as { result: StatusResult }).result.stackManager;
    check("status asks this stack's own manager, so silent members of the shared queue do not count against it",
      status.status === 0 && manager?.endpoint === "answered", { exit: status.status, manager });
    // The queue may still pick the healthy manager. Such a read is answered and says nothing here, so take another.
    let ps = await read("ps");
    for (let answered = 1; ps.status === 0 && answered < 4; answered++) ps = await read("ps");
    const error = (JSON.parse(ps.stdout) as { error?: { code?: string; message?: string; remedy?: string } }).error;
    check("ps without an answer from the shared queue names no process and points to status",
      ps.status === 2 && error?.code === "TARGET_UNAVAILABLE" && error.message === "no manager answered, so no agents were listed" &&
        error.remedy?.includes(`status --space ${space}`) === true && !/kill|pid/.test(`${error.message} ${error.remedy}`), { exit: ps.status, error });
  } finally { await nc.close(); }
}

async function checkControllerManagerBrokerScope(space: string, recorded: string, alternate: string): Promise<void> {
  const nc = await connect({ servers: alternate });
  try { await createSpaceStreams(await jetstreamManager(nc), space); }
  finally { await nc.close(); }
  const json = (address?: string) => {
    const result = cliIn(openRoot, ["status", "--space", space, ...(address === undefined ? [] : ["--server", address]), "--json"]);
    return { exit: result.status, report: (JSON.parse(result.stdout) as { result: StatusResult }).result };
  };
  const local = json(recorded), manager = local.report.stackManager;
  check("the registered broker verifies the actual live Manager",
    local.exit === 0 && manager?.endpoint === "answered" && typeof manager.pid === "number",
    { exit: local.exit, endpoint: manager?.endpoint });
  const remote = json(alternate), observed = remote.report.stackManager;
  check("the override reaches the other broker and keeps the local Manager's PID",
    remote.exit === 0 && remote.report.selected.resolved && remote.report.selected.server === alternate && observed?.pid === manager?.pid,
    { exit: remote.exit, samePid: observed?.pid === manager?.pid });
  check("the override leaves the local Manager endpoint unchecked", observed?.endpoint === "unchecked", observed);
  const text = cliIn(openRoot, ["status", "--space", space, "--server", alternate, "--plain"]);
  const signalAdvice = /kill -(?:KILL|CONT) \d+/.test(text.stdout);
  check("the override does not advise signalling the local Manager",
    text.status === 0 && text.stdout.includes("endpoint not checked") && !signalAdvice, { exit: text.status, signalAdvice });
  const confirmed = json();
  check("the same local Manager still answers on its recorded broker",
    confirmed.exit === 0 && confirmed.report.stackManager?.pid === manager?.pid && confirmed.report.stackManager?.endpoint === "answered",
    { exit: confirmed.exit, endpoint: confirmed.report.stackManager?.endpoint });
}

function checkAbsentAlternateStreams(root: string, space: string, alternate: string): void {
  const args = ["status", "--space", space, "--server", alternate];
  const json = cliIn(root, [...args, "--json"]);
  const { selected } = (JSON.parse(json.stdout) as { result: StatusResult }).result;
  const streams = selected.resolved ? selected.spaceStreams : undefined;
  check("the alternate broker is reachable and does not have the space streams",
    json.status === 0 && selected.resolved && selected.server === alternate && selected.connection === "ok" && streams?.state === "absent",
    { exit: json.status, streams: streams?.state });
  check("the absent alternate streams have no local stack root or process state",
    streams?.state === "absent" && streams.root === null && streams.stack === null,
    { recordedRoot: streams?.root != null, stack: streams?.stack });
  for (const style of [[], ["--verbose"]]) {
    const shown = cliIn(root, [...args, "--plain", ...style]);
    const text = shown.stdout.replace(/\s+/g, " ");
    const reportsAbsence = text.includes("Space streams") && text.includes("not on the selected broker");
    const stopAdvice = text.includes("down --yes") || text.includes("start it again; up creates");
    check(`${style.length ? "verbose" : "compact"} status reports alternate stream absence without local repair advice`,
      shown.status === 0 && reportsAbsence && text.includes("Check the selected broker's space configuration.") && !text.includes("space was deleted") && !stopAdvice,
      { exit: shown.status, reportsAbsence, stopAdvice });
  }
}

const LOCAL_FILE_CAP = 10 * 1024 * 1024;

async function checkStoreBrokerScope(root: string, space: string, recorded: string, alternate: string, auth: NonNullable<ReturnType<typeof loadSpaceAuth>>): Promise<void> {
  const id = newIdentity();
  const writer = new CotalEndpoint({ space, servers: alternate, creds: await mintCreds(auth, id, "operator"), channels: [], card: { id: id.id, name: "store-writer", kind: "endpoint" }, consume: false, watchChannels: false, watchPresence: false, registerPresence: false });
  writer.on("error", () => {});
  await writer.start();
  try {
    for (let i = 0; i < 14; i++) await writer.multicast("x".repeat(900_000), { channel: "general" });
    check("the alternate broker stores more bytes than the original broker's cap without refusing writes", await writer.storedBytes() > LOCAL_FILE_CAP);
  } finally { await writer.stop(); }

  const args = ["status", "--space", space, "--server"];
  function read(address: string): StatusResult {
    const shown = cliIn(root, [...args, address, "--json"]);
    assert.equal(shown.status, 0, `status did not complete (${shown.error?.name ?? shown.status})`);
    return (JSON.parse(shown.stdout) as { result: StatusResult }).result;
  }
  const original = read(recorded), selected = read(alternate);
  const localBytes = original.selected.resolved ? original.selected.storedBytes : null;
  const otherBytes = selected.selected.resolved ? selected.selected.storedBytes : null;
  check("the recorded broker's stored bytes remain below its cap",
    localBytes !== null && localBytes < LOCAL_FILE_CAP && original.store?.state !== "full", { localBytes, store: original.store?.state });
  check("status retains the alternate broker's actual bytes without judging them against local records",
    selected.selected.resolved && selected.selected.server === alternate && otherBytes !== null && otherBytes > LOCAL_FILE_CAP && selected.store === undefined,
    { otherBytes, store: selected.store?.state });
  const shown = cliIn(root, [...args, alternate, "--plain"]);
  const text = shown.stdout.replace(/\s+/g, " ");
  check("alternate storage does not lead to local capacity repair advice",
    shown.status === 0 && !text.includes("Store: full") && !text.includes("with a larger cap"), { exit: shown.status });
  const health = cliIn(root, [...args, alternate, "--components"]).stdout.split("Component Health")[1] ?? "";
  check("component health does not grade the alternate broker with the original cap",
    /broker\s+serving[^\n]*reachable/.test(health) && !health.includes("store full"));
}

async function checkDeliveryBrokerScope(root: string, space: string, recorded: string): Promise<void> {
  const auth = loadSpaceAuth(authDir(root), space);
  assert.ok(auth, "the fixture stack created its own trust material");
  const alternateRoot = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}delivery-alternate-`));
  const port = await freePort(), alternate = `nats://127.0.0.1:${port}`;
  const config = join(alternateRoot, "nats.conf");
  writeFileSync(config, serverConfig(auth, [auth], { port, storeDir: join(alternateRoot, "js"), transport: { kind: "plaintext" } }), { mode: 0o600 });
  const broker = spawn("nats-server", ["-c", config], { stdio: "ignore" });
  const release = teardownOnSignal(broker, alternateRoot);
  try {
    for (let i = 0; i < 100 && !(await portOpen(port)); i++) await sleep(50);
    check("the alternate authenticated broker starts", await portOpen(port));
    checkAbsentAlternateStreams(root, space, alternate);
    const creds = await mintCreds(auth, newIdentity(), "provisioner");
    await setupSpaceStreams({ space, servers: alternate, creds });
    await checkStoreBrokerScope(root, space, recorded, alternate, auth);
    const json = (address: string) => {
      const result = cliIn(root, ["status", "--space", space, "--server", address, "--json"]);
      return { exit: result.status, report: (JSON.parse(result.stdout) as { result: StatusResult }).result };
    };
    const pid = (r: StatusResult) => r.services?.instances?.find(row => row.definition === "stack-delivery" && row.observedProcess === "running")?.pid;
    const local = json(recorded), delivery = pid(local.report);
    check("the owned delivery process is live and bound on its recorded broker", local.exit === 0 && typeof delivery === "number" && local.report.selected.resolved && local.report.selected.deliveryResponder === "bound",
      { exit: local.exit, state: local.report.selected.resolved ? local.report.selected.deliveryResponder : null, hasDelivery: typeof delivery === "number" });
    const other = json(alternate);
    check("the recorded streams stayed present and the alternate streams become present after provisioning",
      local.report.selected.resolved && local.report.selected.spaceStreams.state === "present" &&
      other.report.selected.resolved && other.report.selected.spaceStreams.state === "present");
    check("status retains the owned process and says the alternate broker's responder is unbound",
      other.exit === 0 && other.report.selected.resolved && other.report.selected.server === alternate && other.report.selected.deliveryResponder === "unbound" && typeof delivery === "number" && pid(other.report) === delivery,
      { exit: other.exit, state: other.report.selected.resolved ? other.report.selected.deliveryResponder : null, sameDelivery: pid(other.report) === delivery });
    for (const style of [[], ["--verbose"]]) {
      const result = cliIn(root, ["status", "--space", space, "--server", alternate, "--plain", ...style]);
      const text = result.stdout.replace(/\s+/g, " ");
      const misattributesPid = text.includes("is alive but holds no lease");
      const restartAdvice = text.includes("If it stays that way, stop the stack") || text.includes("start it with `cotal up`") || text.includes("Then start the stack again");
      check(`${style.length ? "verbose" : "compact"} status shows the broker finding without judging or restarting local Delivery`,
        result.status === 0 && text.includes("NOT BOUND") && !misattributesPid && !restartAdvice,
        { exit: result.status, unbound: text.includes("NOT BOUND"), misattributesPid, restartAdvice });
    }
    const altHome = join(alternateRoot, "home");
    mkdirSync(altHome, { mode: 0o700 });
    const materials = join(alternateRoot, ".cotal", spaceSegment(space));
    mkdirSync(materials, { recursive: true, mode: 0o700 });
    const composition = { injected: false, root } as const;
    for (const [kind, key] of [[MEMBERSHIP_OBSERVER_CREDS_KIND, membershipObserverCredsKey(space, composition)], [CONNECTION_EVICTOR_CREDS_KIND, connectionEvictorCredsKey(space, composition)]] as const) {
      // Both loopback brokers serve the fixture account. Reuse its scoped system observer pair,
      // but mint a different Delivery identity so the brokers cannot agree on the holder by accident.
      writeFileSync(join(materials, kind), readFileSync(join(root, ".cotal", key)), { mode: 0o600 });
    }
    writeFileSync(join(materials, DELIVERY_CREDS_KIND), await mintCreds(auth, newIdentity(), "delivery"), { mode: 0o600 });
    writeFileSync(join(materials, MEMBERSHIP_RW_CREDS_KIND), await mintCreds(auth, newIdentity(), "membership-rw"), { mode: 0o600 });
    writeFileSync(join(materials, MEMBERSHIP_CONFIG_KIND), JSON.stringify({ accountId: auth.account.pub }), { mode: 0o600 });
    const daemon = spawn(process.execPath, ["--import", TSX_LOADER, CLI, "deliver", "--space", space, "--server", alternate, "--creds", join(materials, DELIVERY_CREDS_KIND)], {
      cwd: alternateRoot, env: { ...env, COTAL_HOME: altHome, XDG_CONFIG_HOME: join(altHome, "config"), COTAL_TELEMETRY: "off" }, stdio: ["ignore", "pipe", "pipe"],
    });
    teardownOnSignal(daemon);
    let output = "";
    for (const stream of [daemon.stdout, daemon.stderr]) stream?.on("data", (part) => { output += String(part); });
    try {
      const deadline = Date.now() + 40_000;
      while (!output.includes("delivery daemon up") && daemon.exitCode === null && daemon.signalCode === null && Date.now() < deadline) await sleep(100);
      check("a second actual Delivery daemon reports readiness on the alternate broker", output.includes("delivery daemon up"), {
        exit: daemon.exitCode, hasScanError: output.includes("$SYS"), hasSeedError: output.includes("seed"), hasRefusal: output.includes("refuses"),
      });
      const ready = json(alternate);
      check("the alternate broker's ready responder is recognized independently of the local holder",
        ready.exit === 0 && ready.report.selected.resolved && ready.report.selected.deliveryResponder === "bound" && typeof delivery === "number" && pid(ready.report) === delivery,
        { exit: ready.exit, state: ready.report.selected.resolved ? ready.report.selected.deliveryResponder : null, sameLocalPid: pid(ready.report) === delivery });
    } finally { await stop(daemon); }
    const confirmed = json(recorded);
    check("the same local Delivery process remains live and bound", confirmed.exit === 0 && typeof delivery === "number" && pid(confirmed.report) === delivery && confirmed.report.selected.resolved && confirmed.report.selected.deliveryResponder === "bound",
      { exit: confirmed.exit, sameDelivery: pid(confirmed.report) === delivery });
  } finally {
    await stop(broker);
    release();
  }
}

const port = await freePort();
const server = `nats://127.0.0.1:${port}`;
let broker: ChildProcess | undefined;
let holder: ChildProcess | undefined;
let webStack = false;
let openStack = false;
let webService = false;
let delivery: ChildProcess | undefined;
let servingManager: { close(): Promise<void> } | undefined;
let controllerStack = false;
const replacements: ChildProcess[] = [];
try {
  broker = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", store], { stdio: "ignore" });
  teardownOnSignal(broker);
  for (let i = 0; i < 100 && !(await portOpen(port)); i++) await sleep(50);
  check("fixture broker started", await portOpen(port));

  // The reachable broker has no manager. Only the recorded address owns the unreadable journal.
  {
    const fixture = mkdtempSync(join(home, "journal-override-")), space = "journal-override";
    const recorded = `nats://127.0.0.1:${await freePort()}`;
    const isolated = { ...env, COTAL_HOME: join(fixture, "home") };
    const run = (args: string[]) => cliIn(fixture, args, 30_000, isolated);
    check("register the fixture's original broker", run(["meshes", "add", space, "--server", recorded, "--root", fixture, "--mode", "open", "--force"]).status === 0);
    mkdirSync(join(fixture, ".cotal"), { recursive: true });
    const journal = join(fixture, ".cotal", "stack-controller.json");
    writeFileSync(journal, "{bad", { flag: "wx" });
    const health = (address: string) => run(["status", "--components", "--space", space, "--server", address]);
    const original = health(`${recorded}/`), alternate = health(server);
    const rows = alternate.stdout.split("Component Health")[1] ?? "";
    check("the original address still reports its unreadable broker journal", original.status === 3 && /broker\s+refused/.test(original.stdout));
    check("the alternate broker serves without a manager despite the original journal", alternate.status === 1 && /broker\s+serving/.test(rows) && /manager\s+absent/.test(rows));
    check("the component check leaves the original journal untouched", readFileSync(journal, "utf8") === "{bad");
  }

  // Make the broker serve the space before registering it. The lease holder below does not serve a manager endpoint.
  const nc = await connect({ servers: server });
  try {
    await createSpaceStreams(await jetstreamManager(nc), SPACE);
  } finally {
    await nc.close();
  }
  const add = cli("meshes", "add", SPACE, "--server", server, "--root", root, "--mode", "open");
  check("fixture mesh registered", add.status === 0, `${add.stdout}${add.stderr}`);

  if (process.platform !== "win32") {
    const worker = join(root, "ordinary-worker");
    writeFileSync(worker, "#!/bin/sh\nexec sleep 2\n", { mode: 0o700 });
    check("save an ordinary service named web", cli("service", "add", "web", "--space", SPACE, "--exec", JSON.stringify(worker)).status === 0);
    check("start the ordinary service", cli("service", "start", "web", "--space", SPACE).status === 0);
    let gone = false;
    for (let i = 0; i < 10 && !gone; i++) {
      const observed = cli("service", "status", "web", "--space", SPACE, "--json");
      const row = JSON.parse(observed.stdout).result;
      gone = observed.status === 0 && row.observedProcess === "gone" && row.adapter === null;
      if (!gone) await sleep(100);
    }
    check("the service's own status sees its exit", gone);
    const health = cli("status", "--components", "--space", SPACE, "--server", server);
    check("an exited ordinary service named web is not an absent dashboard", /web\s+not-installed · optional/.test(health.stdout));
    check("settle the exited fixture service", cli("service", "stop", "web", "--space", SPACE, "--yes").status === 0);
    check("remove the stopped fixture definition", cli("service", "remove", "web", "--space", SPACE, "--yes").status === 0);
  }

  const ready = join(root, "holder.json");
  holder = spawn(process.execPath, ["--import", TSX_LOADER, HOLDER, server, SPACE, INSTANCE], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  holder.stdout?.on("data", (chunk) => {
    if (!existsSync(ready)) writeFileSync(ready, chunk.toString("utf8"));
  });
  await waitForFile(ready);
  const held = JSON.parse(readFileSync(ready, "utf8")) as { pid: number };
  // The space-keyed record a current start writes, so the folder's process scope is this space.
  const managerRecord = canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space: SPACE });
  writeFileSync(managerRecord, String(held.pid));

  // RED FIRST — the old surface has no component distinction. It only sees the absent manager
  // service registry, the same answer it will give when no manager process/lease exists at all.
  const oldPresent = cli("ps", "--space", SPACE, "--server", server);
  const oldPresentText = `${oldPresent.stdout}${oldPresent.stderr}`;
  check("REPRO: existing ps cannot identify the live lease-holder as a component",
    oldPresent.status !== 0 && /service registry.*stream not found|no manager reachable/i.test(oldPresentText), oldPresentText);

  check("ordinary component probes create no telemetry identity", !existsSync(telemetryFile));
  const captureHealth = async () => {
    const intake = await openTelemetryIntake();
    const result = await cliAsync(["status", "--components", "--space", SPACE, "--server", server], {
      ...env, DO_NOT_TRACK: undefined, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url,
    }).finally(async () => {
      await intake.waitForCommand();
      intake.server.close();
    });
    return { ...result, events: intake.received.filter((body) => body.event === "command") };
  };
  const present = await captureHealth();
  check("the explicit local capture uses the fixture's telemetry identity", existsSync(telemetryFile));
  const { events } = present;
  const [nonServing] = events;
  check("the non-serving Manager is named in telemetry without local probe details",
    events.length === 1 && nonServing?.command === "status" && nonServing.exitCode === 2 && nonServing.outcome === "error" && nonServing.errorCode === null &&
    nonServing.errorMessage === "component health reported not-serving: manager" && nonServing.errorStack === null &&
    ![SPACE, server, root, `pid ${held.pid}`, "lease holder"].some((detail) => JSON.stringify(events).includes(detail)));
  const presentText = `${present.stdout}${present.stderr}`;
  check("live lease-holder that never serves exits present-not-serving (2)", present.status === 2, presentText);
  check("manager row names not-serving and its PID, and blames no manager build that never answered",
    /manager\s+not-serving/.test(presentText) && presentText.includes(`pid ${held.pid}`) && !presentText.includes("static reconciliation not reported by this manager build"), presentText);
  check("manager row names the lease holder rather than substituting service success",
    /lease holder local\./.test(presentText) && presentText.includes("serve no answer"), presentText);

  // #2073, bare status (no `--components`). Still the OPEN mesh from the file header: it removes
  // minting from the experiment so the only changed variable is the component's own control
  // surface. Bare status now probes a live manager pid's service endpoint once before printing the
  // row, so the same holder fixture (a real renewed lease, a real pidfile, no served endpoint) must
  // read `not serving` here too, not just behind `--components`. The static-mesh `--components`
  // refusal this issue also fixes (`componentEp`'s lifecycleUid mint) has no credential to mint on
  // this open mesh, so it is NOT graded here; the hand test's step 2 is its check. Do not "simplify"
  // this block into `--components` later: the open-mesh cells above already cover that surface, and
  // the whole point of this block is the BARE path's own probe.
  const bare = cli("status", "--space", SPACE, "--server", server);
  const bareText = `${bare.stdout}${bare.stderr}`.replace(/\x1b\[[0-9;]*m/g, "");
  check("bare status says not serving for a live pid whose rail does not answer (#2073)",
    /Manager\s+not serving \(pid \d+\)/.test(bareText) && bareText.includes("service endpoint not answering") && !/Manager\s+running \(pid/.test(bareText), bareText);
  check("bare status keeps exit 0 when the manager is not serving (#2073)", bare.status === 0, bareText);

  const slash = cli("status", "--space", SPACE, "--server", `${server}/`, "--plain");
  check("a trailing slash keeps the sole Spaces row reachable and checked",
    slash.status === 0 && new RegExp(`^ {2}-> ${SPACE} +reachable +open$`, "m").test(slash.stdout) && !slash.stdout.includes("Unselected spaces are not dialed"), slash.stdout);
  for (const [address, connection, inventory] of [
    [`${server}/`, "ok", "reachable"],
    [`nats://127.0.0.1:${await freePort()}`, "unreachable", "not-checked"],
  ] as const) {
    const json = cli("status", "--space", SPACE, "--server", address, "--json");
    const { result } = JSON.parse(json.stdout) as { result: StatusResult | null };
    check(`status at ${address} checks the registration as ${inventory}`,
      json.status === 0 && result?.selected.resolved === true && result.selected.connection === connection &&
      result.meshes.items.length === 1 && result.meshes.items[0]?.space === SPACE && result.meshes.items[0].check === inventory, json.stdout);
  }

  // A missing PID record does not contradict a live lease holder.
  rmSync(managerRecord);
  const leaseOnly = cli("status", "--components", "--space", SPACE, "--server", server);
  const leaseOnlyText = `${leaseOnly.stdout}${leaseOnly.stderr}`;
  check("a manager lease without a local PID record still reads not-serving (2)",
    leaseOnly.status === 2 && /manager\s+not-serving · lease holder /.test(leaseOnlyText), leaseOnlyText);
  writeFileSync(managerRecord, String(held.pid));

  // #6053: leave the stale PID record and real lease behind, as a crashed manager does.
  const holderExited = new Promise<void>((resolve) => holder!.once("exit", () => resolve()));
  holder.kill("SIGKILL");
  await holderExited;
  holder = undefined;
  const killed = await captureHealth();
  const killedText = `${killed.stdout}${killed.stderr}`;
  check("a killed manager is absent (1) before its lease expires (#6053)",
    killed.status === 1 &&
      killedText.includes(`manager          absent · pid ${held.pid} · stale pidfile · lease holder `) &&
      killedText.includes(`lease pid ${held.pid} · serve no answer`), killedText);
  const [absentEvent] = killed.events;
  check("the absent Manager is identified in telemetry without the PID, lease, or target",
    killed.events.length === 1 && absentEvent?.command === "status" && absentEvent.exitCode === 1 &&
    absentEvent.outcome === "error" && absentEvent.errorCode === null && absentEvent.errorStack === null &&
    absentEvent.errorMessage === "component health reported absent: manager" &&
    ![SPACE, server, root, `pid ${held.pid}`, "lease holder"].some((detail) => JSON.stringify(killed.events).includes(detail)),
    { count: killed.events.length, exit: absentEvent?.exitCode, outcome: absentEvent?.outcome, message: absentEvent?.errorMessage });

  // The same stale record must stay absent after the manager lease's 10s TTL.
  await sleep(10_500);
  const expired = cli("status", "--components", "--space", SPACE, "--server", server);
  const expiredText = `${expired.stdout}${expired.stderr}`;
  check("a killed manager stays absent (1) after its lease expires (#6053)",
    expired.status === 1 && expiredText.includes(`manager          absent · pid ${held.pid} · stale pidfile · lease absent · serve no answer`), expiredText);
  rmSync(managerRecord);

  const oldAbsent = cli("ps", "--space", SPACE, "--server", server);
  const oldAbsentText = `${oldAbsent.stdout}${oldAbsent.stderr}`;
  check("REPRO control: existing ps gives the same manager-service answer when absent",
    oldAbsent.status !== 0 && /service registry.*stream not found|no manager reachable/i.test(oldAbsentText), oldAbsentText);
  const oldPresentAnswer = oldManagerAnswer(oldPresentText);
  const oldAbsentAnswer = oldManagerAnswer(oldAbsentText);
  check(
    "REPRO is indistinguishable on the old surface",
    oldPresent.status === oldAbsent.status &&
      oldPresentAnswer !== undefined &&
      oldPresentAnswer === oldAbsentAnswer,
    { oldPresentAnswer, oldAbsentAnswer, oldPresentText, oldAbsentText },
  );

  const absent = cli("status", "--components", "--space", SPACE, "--server", server);
  const absentText = `${absent.stdout}${absent.stderr}`;
  check("no manager process exits component-absent (1)", absent.status === 1, absentText);
  check("manager absence remains distinct from present-not-serving",
    /manager\s+absent/.test(absentText) && !/manager\s+not-serving/.test(absentText), absentText);
  // The web extension is not installed yet, so the optional dashboard does not add its own failure.
  check("an uninstalled optional dashboard reads not-installed", /web\s+not-installed · optional/.test(absentText), absentText);

  // Use a separate inventory so the real dashboard install below is never damaged.
  const testConfig = join(home, "web-record-test"), prefix = join(testConfig, "cotal", "extensions");
  const pkg = "fixture-dashboard", pkgDir = join(prefix, "node_modules", pkg);
  mkdirSync(pkgDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(prefix, "extensions.json"), JSON.stringify({ extensions: [{ pkg, version: "1.0.0", commands: [], servicePresets: [{ name: "web" }] }] }));
  const meta = join(pkgDir, "package.json");
  const inspect = () => cliIn(root, ["status", "--components", "--space", SPACE, "--server", server], 30_000, { ...env, XDG_CONFIG_HOME: testConfig });
  writeFileSync(meta, "{}");
  const damaged = inspect();
  check("a damaged dashboard package record refuses its component check instead of declaring it absent",
    damaged.status === 3 && /web\s+refused · dashboard installation record unreadable/.test(damaged.stdout) && readFileSync(meta, "utf8") === "{}", damaged.stdout);
  writeFileSync(meta, JSON.stringify({ name: pkg, version: "1.0.0" }));
  const restored = inspect();
  check("restoring the package metadata returns the optional dashboard to not-started", restored.status === 1 && /web\s+not-started · optional/.test(restored.stdout), restored.stdout);

  // A live PID record with no recorded bound address must not be transformed into a green web
  // probe by a default-port guess.  The component has a record, but its own HTTP control surface
  // cannot be attributed, so this is the named refusal exit (3), not absent or serving.
  const foreignWeb = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  assert.ok(foreignWeb.pid, "foreign web fixture received a pid");
  writeFileSync(join(root, ".cotal", "web.pid"), String(foreignWeb.pid));
  const webRefused = await captureHealth();
  const webRefusedText = `${webRefused.stdout}${webRefused.stderr}`;
  check("a live pidfile with no recorded bound address is a probe refusal (3), never a healthy default-port guess",
    webRefused.status === 3 && /web\s+refused/.test(webRefusedText) && webRefusedText.includes("no bound address recorded"), webRefusedText);
  const [refusedEvent] = webRefused.events;
  check("the refused dashboard probe is named without the absent Manager or local facts",
    webRefused.events.length === 1 && refusedEvent?.outcome === "refused" && refusedEvent.exitCode === 3 &&
    refusedEvent.errorMessage === "component health reported refused: web" && refusedEvent.errorStack === null &&
    ![SPACE, server, root, `pid ${foreignWeb.pid}`, "no bound address recorded"].some((detail) => JSON.stringify(webRefused.events).includes(detail)));
  await stop(foreignWeb);
  const deadWeb = await captureHealth();
  const deadWebText = `${deadWeb.stdout}${deadWeb.stderr}`;
  check("a dead dashboard with a stale pidfile remains absent (1), not optional not-started",
    deadWeb.status === 1 && /web\s+absent.*stale pidfile/.test(deadWebText), deadWebText);
  check("two absent components are identified by their fixed labels",
    deadWeb.events.length === 1 && deadWeb.events[0]?.exitCode === 1 && deadWeb.events[0].errorMessage === "component health reported absent: manager, web");
  rmSync(join(root, ".cotal", "web.pid"), { force: true });

  // The shipped dashboard, installed and started as an owned service as an operator does, so these
  // cells grade the probe against the dashboard's own session record and auth gate rather than a copy
  // of either. The `web` preset serves only a static-auth target with a protected credential file, so
  // it runs on its own stack in `webRoot`, which these cells stop before the open-mesh cells below.
  const extAdd = cli("ext", "add", join(WT, "implementations", "web"));
  check("the web extension installs into this isolated config", extAdd.status === 0, `${extAdd.stdout}${extAdd.stderr}`);
  const webServer = `nats://127.0.0.1:${await freePort()}`;
  const webUp = cliIn(webRoot, ["up", "--detach", "--space", WEB_SPACE, "--server", webServer], 120_000);
  webStack = webUp.status === 0;
  check("the dashboard's static-auth stack starts", webStack, `${webUp.stdout}${webUp.stderr}`);
  const notStarted = cliIn(webRoot, ["status", "--components", "--space", WEB_SPACE]);
  const notStartedText = `${notStarted.stdout}${notStarted.stderr}`;
  check("a healthy default stack exits 0 with the installed dashboard not-started",
    notStarted.status === 0 && /web\s+not-started · optional/.test(notStartedText) &&
      ["manager", "delivery", "broker"].every(name => new RegExp(`${name}\\s+serving`).test(notStartedText)), notStartedText);
  if (process.platform === "linux") {
    // This fixture uses the legacy launcher so the later PID-reuse checks exercise legacy records.
    const pin = verifyIdentityPin(join(webRoot, ".cotal", "nats.pid"));
    assert.ok(pin.kind === "match", "the fixture broker has an owned process pin");
    const broker = pin.record;
    const { pid } = broker;
    const intake = await openTelemetryIntake();
    const childEnv = { ...env, DO_NOT_TRACK: undefined, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url };
    try {
      process.kill(pid, "SIGSTOP");
      for (let i = 0; i < 100 && !processStopped(pid); i++) await sleep(20);
      assert.ok(processStopped(pid), `broker ${pid} did not stop`);
      const stopped = await cliAsync(["status", "--components", "--space", WEB_SPACE], childEnv, webRoot);
      const health = stopped.stdout.split("Component Health")[1] ?? "";
      check(`a suspended broker exits 3 and names PID ${pid}`,
        stopped.status === 3 && new RegExp(`broker\\s+not-serving[^\\n]*is served by process ${pid}, which is stopped`).test(health) &&
        stopped.stdout.includes(`broker process ${pid} is stopped`) && stopped.stdout.includes(`kill -CONT ${pid} `),
        `${stopped.stdout}${stopped.stderr}`);
      await intake.waitForCommand();
      const events = intake.received.filter(row => row.event === "command" && row.command === "status"), [event] = events;
      check("suspended broker telemetry keeps the verdict and omits local process details",
        events.length === 1 && event?.exitCode === 3 && event.outcome === "refused" &&
        event.errorMessage === "the broker process was suspended during the component health check" && event.errorStack === null &&
        !JSON.stringify(events).includes(WEB_SPACE) && !JSON.stringify(events).includes(webRoot),
        { events: events.length, outcome: event?.outcome, code: event?.errorCode });
    } finally {
      if (assertRecordIdentity(broker).kind === "match") process.kill(pid, "SIGCONT");
      intake.server.close();
    }
    const resumed = cliIn(webRoot, ["status", "--components", "--space", WEB_SPACE]);
    check("resuming that broker restores serving health", resumed.status === 0 && /broker\s+serving/.test(resumed.stdout), `${resumed.stdout}${resumed.stderr}`);
  }
  const managerGuidance = (cwd: string, openMesh: boolean, space: string, server: string) => {
    const roster = cliIn(cwd, ["ps", "--space", space, "--json"]);
    const manager = (JSON.parse(roster.stdout) as { result: { managers: { instanceId: string }[] } }).result.managers[0]!.instanceId;
    for (const name of ["manager", manager]) for (const flags of [[], ["--space", space, "--server", server]]) {
      const from = flags.length && openMesh ? webRoot : cwd;
      const read = cliIn(from, ["status", name, ...flags, "--json"]);
      const error = (JSON.parse(read.stdout) as { error?: { code: string; remedy?: string } }).error;
      const target = ` --json ${flags.length ? flags.join(" ") : `--space ${space}`}`;
      check(`status ${name === "manager" ? "manager" : "manager instance"} keeps its ${flags.length ? "explicit" : "implicit"} target in Manager guidance`,
        read.status === 2 && error?.code === "TARGET_NOT_FOUND" && error.remedy !== undefined
          && error.remedy.includes(`${name} is this space's manager, which is answering, not an agent it runs`)
          && error.remedy.includes(`\`cotal status${target}\``) && error.remedy.includes("cotal endpoint describe manager") === !openMesh
          && (openMesh || error.remedy.includes(`\`cotal endpoint describe manager${target}\``)), `${read.stdout}${read.stderr}`);
    }
  };
  managerGuidance(webRoot, false, WEB_SPACE, webServer);
  if (process.platform !== "win32") {
    const deliveryCreds = join(webRoot, ".cotal", deliveryCredsKey(WEB_SPACE, { injected: false, root: webRoot }));
    chmodSync(deliveryCreds, 0o644);
    try {
      const doctor = cliIn(webRoot, ["doctor", "auth", "--plain"]);
      check("doctor auth refuses the exposed managed delivery credential", doctor.status === 5 && `${doctor.stdout}${doctor.stderr}`.includes("chmod 600"), `${doctor.stdout}${doctor.stderr}`);
      for (const output of ["--plain", "--json"]) {
        const report = cliIn(webRoot, ["status", output]);
        const text = `${report.stdout}${report.stderr}`;
        check(`status ${output} reports the delivery credential gap with its native repair`, report.status === 4 && text.includes("mode 0644") && text.includes("chmod 600") && text.includes("delivery.creds"), text);
      }
      const health = cliIn(webRoot, ["status", "--components"]);
      const text = `${health.stdout}${health.stderr}`;
      check("component health refuses delivery instead of dropping holder attribution", health.status === 3 && /delivery\s+refused/.test(text) && text.includes("chmod 600"), text);
    } finally { chmodSync(deliveryCreds, 0o600); }
    const repaired = cliIn(webRoot, ["status", "--components"]);
    check("private delivery credentials restore serving health", repaired.status === 0 && /delivery\s+serving/.test(repaired.stdout), `${repaired.stdout}${repaired.stderr}`);
  }
  const creds = join(credsDir, "dashboard.creds");
  // The admin profile is the one the dashboard connected with before it became a service.
  const minted = cliIn(webRoot, ["auth", "mint", "dashboard", "--profile", "admin", "--out", creds, "--space", WEB_SPACE]);
  check("the dashboard's protected credential file is minted", minted.status === 0 && existsSync(creds), `${minted.stdout}${minted.stderr}`);
  const webPort = await freePort();
  const openSpace = "component-health-open";
  const openServer = `nats://127.0.0.1:${await freePort()}`;
  const openStore = join(openRoot, "custom-store");
  check("space create prepares an open controller stack", cliIn(openRoot, ["space", "create", openSpace]).status === 0);
  const openUp = cliIn(openRoot, ["up", "--open", "--server", openServer, "--store-dir", openStore], 120_000);
  openStack = openUp.status === 0;
  check("an open controller stack starts", openStack, `${openUp.stdout}${openUp.stderr}`);
  const openWeb = cliIn(openRoot, ["service", "start", "web", "--space", openSpace, "--dry-run", "--plain"]);
  const openWebText = `${openWeb.stdout}${openWeb.stderr}`;
  check("a dashboard preview on an open space directs the operator to a static-auth space, not a credential file",
    openWeb.status === 2 && openWebText.includes("DEPENDENCY_UNAVAILABLE") &&
    openWebText.includes("the web dashboard requires a registered static-auth space, and the selected space is open") &&
    openWebText.includes("select or create a registered static-auth space") && !openWebText.includes("--creds"), openWebText);
  const staticWeb = cliIn(webRoot, ["service", "start", "web", "--space", WEB_SPACE, "--dry-run"]);
  check("a dashboard preview on a static-auth space still accepts the default credential", staticWeb.status === 0, `${staticWeb.stdout}${staticWeb.stderr}`);
  const openHealth = cliIn(openRoot, ["status", "--components"]);
  const openText = `${openHealth.stdout}${openHealth.stderr}`;
  check("a healthy open stack needs no delivery daemon and exits zero", openHealth.status === 0 && /delivery\s+not-started.*not used on an open mesh/.test(openText) && /broker\s+serving/.test(openText) && /manager\s+serving/.test(openText), openText);
  managerGuidance(openRoot, true, openSpace, openServer);
  await checkControllerManagerBrokerScope(openSpace, openServer, server);
  await checkSilentQueueMembers(openSpace, openServer);
  await checkOpenRestartAdvice(openSpace, openServer, openText);
  const openDown = cliIn(openRoot, ["down", "--yes"], 120_000);
  openStack = openDown.status !== 0;
  check("the open controller stack stops", openDown.status === 0, `${openDown.stdout}${openDown.stderr}`);
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const previousHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = home;
    try { setAdoptedCurrent(WEB_SPACE); }
    finally { if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome; }
    const read = () => cliIn(openRoot, ["status", "--plain"]);
    const writable = read();
    check("a writable stopped project gets its own restart banner", writable.status === 0 && writable.stdout.includes(`this folder holds the stopped space "${openSpace}"; restart it with \`cotal up\``), writable.stdout);
    chmodSync(openStore, 0o500);
    try {
      const held = read();
      const text = held.stdout.replace(/\s+/g, " ");
      check("status keeps the selected space but replaces the stopped folder's restart banner with store repair",
        held.status === 0 && text.includes(`Mesh: ${WEB_SPACE}`) && text.includes(`the broker store ${openStore} is not writable`) && text.includes(`chmod -R u+w ${openStore}`) && !text.includes(`this folder holds the stopped space "${openSpace}"`), text);
    } finally { chmodSync(openStore, 0o700); }
    const control = join(openRoot, ".cotal"), mode = statSync(control).mode & 0o777;
    chmodSync(control, 0o500);
    try {
      const held = read();
      check("status keeps the selected space but replaces the stopped folder's restart banner with directory repair",
        held.status === 0 && held.stdout.includes(`Mesh: ${WEB_SPACE}`) && held.stdout.includes(`chmod u+wx ${control}`) && !held.stdout.includes(`this folder holds the stopped space "${openSpace}"; restart it`), held.stdout);
    } finally { chmodSync(control, mode); }
  }
  const stoppedStore = (cwd: string, store = join(cwd, ".cotal", "nats"), target?: { space: string; server: string; otherServer: string }) => {
    if (process.platform === "win32" || process.getuid?.() === 0) return;
    const cleared = cliIn(cwd, ["use", "--clear"]);
    check("clear the sibling selection before inspecting this stopped stack", cleared.status === 0, `${cleared.stdout}${cleared.stderr}`);
    spawnSync("chmod", ["-R", "a-w", store]);
    try {
      for (const command of ["status", "ps"]) for (const output of ["--plain", "--json"]) {
        const report = cliIn(cwd, [command, output]);
        const text = `${report.stdout}${report.stderr}`;
        check(`${command} ${output} names the stopped store permission repair before restart`,
          report.status === (command === "status" ? 0 : 2) && text.includes("not writable by this account") && text.includes("chmod -R u+w") && !text.includes("reset store") && !text.includes("there to restart") && !/cotal up +Start this folder's stopped stack/.test(text), text);
      }
      if (target) {
        const ps = (server: string) => cliIn(cwd, ["ps", "--plain", "--space", target.space, "--server", server]);
        const matching = ps(target.server);
        const text = `${matching.stdout}${matching.stderr}`;
        check("ps at the saved broker URL names the read-only custom JetStream directory",
          matching.status === 2 && text.includes("PERMISSION_DENIED") && text.includes(`${store} is not writable`) && text.includes(`chmod -R u+w ${store}`) && !text.includes("there to restart"), text);
        const other = ps(target.otherServer);
        const otherText = `${other.stdout}${other.stderr}`;
        check("ps at a different broker URL keeps the broker refusal",
          other.status === 2 && otherText.includes("TARGET_UNAVAILABLE") && !otherText.includes(store), otherText);
      }
    } finally { spawnSync("chmod", ["-R", "u+rwX", store]); }
  };
  let otherServer: string;
  do { otherServer = `nats://127.0.0.1:${await freePort()}`; } while (otherServer === openServer);
  stoppedStore(openRoot, join(openStore, "jetstream"), { space: openSpace, server: openServer, otherServer });
  const defaultDown = cliIn(webRoot, ["down", "--yes"], 120_000);
  webStack = defaultDown.status !== 0;
  check("stop the default stack before inspecting its retained store", defaultDown.status === 0, `${defaultDown.stdout}${defaultDown.stderr}`);
  stoppedStore(webRoot);
  const defaultUp = cliIn(webRoot, ["up", "--detach", "--space", WEB_SPACE], 120_000);
  webStack = defaultUp.status === 0;
  check("the default stack restarts after its store permission repair", webStack, `${defaultUp.stdout}${defaultUp.stderr}`);
  const added = cliIn(webRoot, ["service", "add", "web", "--preset", "web", "--space", WEB_SPACE, "--root", webRoot, "--creds", creds, "--read-only", "--port", String(webPort)]);
  webService = added.status === 0;
  check("service add saves the web preset for this stack", webService, `${added.stdout}${added.stderr}`);
  const webPid = canonicalLocalProcessPath(WEB_PIDFILE, { root: webRoot, space: WEB_SPACE });
  // #7632: A dashboard start that fails before publishing its session record (e.g., port already bound)
  // releases web.pid, and a stale web.pid whose PID was reused by a live process with another start
  // token is cleared on the next start without signaling that process.
  const portBlocker = await new Promise<import("node:net").Server>((resolveServer, rejectServer) => {
    const srv = import("node:net").then(({ createServer }) => {
      const s = createServer();
      s.once("error", rejectServer);
      s.listen(webPort, "127.0.0.1", () => resolveServer(s));
    });
    void srv;
  });
  try {
    const failedStart = cliIn(webRoot, ["service", "start", "web", "--space", WEB_SPACE, "--json"], 60_000);
    check("a failed dashboard start releases web.pid and its identity pin",
      failedStart.status !== 0 && !existsSync(webPid) && !existsSync(`${webPid}.identity`), `${failedStart.stdout}${failedStart.stderr}`);
  } finally {
    await new Promise<void>((resolveClose) => portBlocker.close(() => resolveClose()));
  }
  writeFileSync(webPid, `${process.pid}\n`, { mode: 0o600 });
  writeFileSync(`${webPid}.identity`, `${process.pid} stale-start-token\n`, { mode: 0o600 });
  const webStart = cliIn(webRoot, ["service", "start", "web", "--space", WEB_SPACE, "--json"], 120_000);
  const instance = webStart.status === 0 ? (JSON.parse(webStart.stdout) as { result?: { instanceId?: string; pid?: number } }).result : undefined;
  const web = existsSync(webPid) ? Number(readFileSync(webPid, "utf8").trim()) || undefined : undefined;
  check("the dashboard starts as a service whose process holds web.pid after clearing a reused-PID slot",
    webStart.status === 0 && web !== undefined && instance?.pid === web, `${webStart.stdout}${webStart.stderr}`);
  const anonymousMeta = await fetch(`http://127.0.0.1:${webPort}/api/meta`);
  check("the dashboard refuses an anonymous /api/meta", anonymousMeta.status === 401, anonymousMeta.status);
  // `--wide` prints the Dashboard row, which the compact report shows only when its record cannot be read.
  const webServing = cliIn(webRoot, ["status", "--components", "--wide", "--space", WEB_SPACE]);
  const webServingText = `${webServing.stdout}${webServing.stderr}`;
  check("the live dashboard at its recorded address grades web serving",
    /web\s+serving/.test(webServingText) && webServingText.includes(`pid ${web}`) && webServingText.includes(`port ${webPort}`) && webServingText.includes("http reachable"), webServingText);
  check("a service-run dashboard is graded from its own instance's session record",
    instance?.instanceId !== undefined && webServingText.includes(`service instance ${instance.instanceId}`), webServingText);
  check("status reports the dashboard extension that provides the web preset as installed",
    /Dashboard:\s+(?:● )?installed\b/.test(webServingText), webServingText);
  // The pidfile's holder picks the session record. A stale `web.session` beside a service-held
  // web.pid names a port nothing listens on, so reading it would grade the live dashboard not-serving.
  const legacySession = canonicalLocalProcessPath(WEB_SESSION_FILE, { root: webRoot, space: WEB_SPACE });
  writeFileSync(legacySession, JSON.stringify({ launchUrl: "http://127.0.0.1:1/", readiness: "stale", host: "127.0.0.1", port: await freePort() }), { mode: 0o600 });
  const staleLegacy = cliIn(webRoot, ["status", "--components", "--space", WEB_SPACE]);
  const staleLegacyText = `${staleLegacy.stdout}${staleLegacy.stderr}`;
  rmSync(legacySession, { force: true });
  check("a stale web.session beside a service-held web.pid is not read",
    /web\s+serving/.test(staleLegacyText) && staleLegacyText.includes(`port ${webPort}`), staleLegacyText);

  process.kill(web!, "SIGTERM");
  for (let i = 0; i < 100 && existsSync(webPid); i++) await sleep(50);
  const exitedWeb = cliIn(webRoot, ["status", "--components", "--space", WEB_SPACE]);
  check("an owned dashboard that removes its pidfile without a confirmed stop is absent (1)",
    exitedWeb.status === 1 && /web\s+absent.*service instance/.test(exitedWeb.stdout) && !existsSync(webPid), `${exitedWeb.stdout}${exitedWeb.stderr}`);

  // The service's own stop and removal, then the stack's, checked here so a passing run leaves
  // nothing behind. `finally` repeats them only when a failure skipped them.
  const webStop = cliIn(webRoot, ["service", "stop", "web", "--space", WEB_SPACE, "--yes"], 60_000);
  check("service stop stops the dashboard and its close releases web.pid", webStop.status === 0 && !existsSync(webPid), `${webStop.stdout}${webStop.stderr}`);
  const stoppedWeb = cliIn(webRoot, ["status", "--components", "--space", WEB_SPACE]);
  check("an intentionally stopped optional dashboard returns to not-started with exit 0",
    stoppedWeb.status === 0 && /web\s+not-started · optional/.test(`${stoppedWeb.stdout}${stoppedWeb.stderr}`), `${stoppedWeb.stdout}${stoppedWeb.stderr}`);
  for (const route of ["child-signal", "service-stop"] as const) {
    const foreground = spawn(process.execPath, ["--import", TSX_LOADER, CLI, "service", "start", "web", "--space", WEB_SPACE, "--foreground"], { cwd: webRoot, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    foreground.stdout!.on("data", (chunk) => { output += chunk; });
    foreground.stderr!.on("data", (chunk) => { output += chunk; });
    const finished = new Promise<number | null>((resolve, reject) => {
      foreground.once("error", reject);
      foreground.once("close", resolve);
    });
    const timer = setTimeout(() => foreground.kill("SIGKILL"), 120_000);
    try {
      const deadline = Date.now() + 90_000;
      while (!output.includes("Readiness observation: adapter-process-running") && !/Readiness observation:\s+adapter-process-running/.test(output) && Date.now() < deadline && foreground.exitCode === null) await sleep(100);
      check(`foreground dashboard reaches adapter readiness before ${route}`, /Readiness observation:\s+adapter-process-running/.test(output), output);
      const pid = Number(/PID:\s+(\d+)/.exec(output)?.[1]);
      check(`foreground dashboard reports its child for ${route}`, Number.isSafeInteger(pid) && pid > 0, output);
      if (route === "child-signal") process.kill(pid, "SIGINT");
      else {
        const stopped = cliIn(webRoot, ["service", "stop", "web", "--space", WEB_SPACE, "--yes"], 60_000);
        check("external service stop confirms the foreground dashboard exit", stopped.status === 0, `${stopped.stdout}${stopped.stderr}`);
      }
      const code = await finished;
      check(`foreground ${route} exits cleanly without a schema refusal`, code === 0 && !output.includes("SCHEMA_INVALID"), { code, output });
      const status = cliIn(webRoot, ["service", "status", "web", "--space", WEB_SPACE, "--json"]);
      const row = JSON.parse(status.stdout).result;
      check(`foreground ${route} records stopped readiness and observed exit`, row.recordedState === "stopped" && row.readinessObservation === "not-checked" && row.exit?.code === 0, status.stdout);
    } finally {
      clearTimeout(timer);
      if (foreground.exitCode === null && foreground.signalCode === null) { foreground.kill("SIGTERM"); await finished; }
    }
  }
  const webRemove = cliIn(webRoot, ["service", "remove", "web", "--space", WEB_SPACE, "--yes"]);
  webService = webRemove.status !== 0;
  check("service remove forgets the stopped dashboard", webRemove.status === 0, `${webRemove.stdout}${webRemove.stderr}`);

  // The dashboard posts only with --no-read-only and a separate --posting-creds file, so saving one of
  // the two flags alone is refused and saves nothing. A wildcard host is refused when it starts, and the
  // refusal names the remove and add that change a saved definition.
  const webDefinition = ["service", "add", "web", "--preset", "web", "--space", WEB_SPACE, "--root", webRoot, "--creds", creds, "--port", String(webPort)];
  const envelope = (run: { stdout: string }) => { try { return JSON.parse(run.stdout) as { error?: { code?: string; message?: string; remedy?: string } }; } catch { return undefined; } };
  for (const [given, needs] of [[["--posting-creds", creds], "--no-read-only"], [["--no-read-only"], "--posting-creds <file>"]] as const) {
    const lone = cliIn(webRoot, [...webDefinition, ...given, "--json"]);
    const shown = cliIn(webRoot, ["service", "show", "web", "--space", WEB_SPACE]);
    const error = envelope(lone)?.error;
    check(`service add web with ${given[0]} alone refuses USAGE_INVALID naming ${needs}, and saves nothing`,
      lone.status === 1 && error?.code === "USAGE_INVALID" && error.message?.startsWith(`${given[0]} requires ${needs}:`) === true && error.remedy === "cotal service add web --preset web --no-read-only --posting-creds <file>" && shown.status !== 0,
      { add: `${lone.stdout}${lone.stderr}`, show: `${shown.stdout}${shown.stderr}` });
  }
  const wildcard = cliIn(webRoot, [...webDefinition, "--read-only", "--host", "0.0.0.0"]);
  webService = wildcard.status === 0;
  const wildStart = cliIn(webRoot, ["service", "start", "web", "--space", WEB_SPACE, "--json"], 60_000);
  const wildError = envelope(wildStart)?.error;
  check("a saved wildcard --host is refused at start CONFLICT, exit 2, naming the remove and add that change it",
    wildcard.status === 0 && wildStart.status === 2 && wildError?.code === "CONFLICT" && wildError.message?.includes("--host is a wildcard") === true &&
      wildError.remedy === `remove it with \`cotal service remove web --space ${WEB_SPACE} --yes\`, then run \`cotal service add web --preset web --space ${WEB_SPACE} --host <address>\``,
    { add: `${wildcard.stdout}${wildcard.stderr}`, start: `${wildStart.stdout}${wildStart.stderr}` });
  const wildRemove = cliIn(webRoot, ["service", "remove", "web", "--space", WEB_SPACE, "--yes"]);
  webService = wildRemove.status !== 0;
  check("...and the refused definition is removed as the remedy says", wildRemove.status === 0, `${wildRemove.stdout}${wildRemove.stderr}`);
  // A definition file is checked against the adapter's schema only, so it can still save the pair apart.
  const pairFile = join(credsDir, "web-read-only-posting.json");
  writeFileSync(pairFile, JSON.stringify({ schemaVersion: 1, space: WEB_SPACE, launch: { type: "adapter", adapter: WEB_SERVICE_ADAPTER, options: { root: webRoot, creds, "read-only": true, "posting-creds": creds, port: webPort } }, readiness: { type: "adapter", timeoutMs: 40000 } }), { mode: 0o600 });
  const pairAdd = cliIn(webRoot, ["service", "add", "web", "--file", pairFile, "--space", WEB_SPACE]);
  webService = pairAdd.status === 0;
  const pairStart = cliIn(webRoot, ["service", "start", "web", "--space", WEB_SPACE, "--json"], 60_000);
  const pairError = envelope(pairStart)?.error;
  check("a saved read-only definition with --posting-creds is refused at start CONFLICT, naming that condition and the re-add with --no-read-only",
    pairAdd.status === 0 && pairStart.status === 2 && pairError?.code === "CONFLICT" && pairError.message?.includes("has --posting-creds but is read-only") === true &&
      pairError.remedy?.endsWith(`then run \`cotal service add web --preset web --space ${WEB_SPACE} --no-read-only --posting-creds <file>\``) === true,
    { add: `${pairAdd.stdout}${pairAdd.stderr}`, start: `${pairStart.stdout}${pairStart.stderr}` });
  const pairRemove = cliIn(webRoot, ["service", "remove", "web", "--space", WEB_SPACE, "--yes"]);
  webService = pairRemove.status !== 0;
  // A start's options are saved over a stopped definition's, so --read-only on a posting dashboard
  // would keep its --posting-creds. That start is refused before it saves anything (#7589).
  const posting = cliIn(webRoot, [...webDefinition, "--no-read-only", "--posting-creds", creds]);
  webService = posting.status === 0;
  const revision = () => envelope(cliIn(webRoot, ["service", "show", "web", "--space", WEB_SPACE, "--json"])) as { result?: { revision?: unknown } } | undefined;
  const before = revision()?.result?.revision;
  const offStart = cliIn(webRoot, ["service", "start", "web", "--space", WEB_SPACE, "--read-only", "--json"], 60_000);
  const offError = envelope(offStart)?.error;
  const after = revision()?.result?.revision;
  check("a --read-only start of a stopped posting definition is refused CONFLICT, saves nothing, and names the remove and read-only add",
    posting.status === 0 && offStart.status === 2 && offError?.code === "CONFLICT" && offError.message?.startsWith("--read-only would keep the saved web definition's --posting-creds") === true &&
      before !== undefined && after === before &&
      offError.remedy === `remove it with \`cotal service remove web --space ${WEB_SPACE} --yes\`, then run \`cotal service add web --preset web --space ${WEB_SPACE} --read-only\``,
    { add: `${posting.stdout}${posting.stderr}`, start: `${offStart.stdout}${offStart.stderr}`, before, after });
  const postingRemove = cliIn(webRoot, ["service", "remove", "web", "--space", WEB_SPACE, "--yes"]);
  webService = postingRemove.status !== 0;
  const webDown = cliIn(webRoot, ["down", "--yes"], 120_000);
  webStack = webDown.status !== 0;
  check("cotal down stops the dashboard's static-auth stack", webDown.status === 0, `${webDown.stdout}${webDown.stderr}`);
  const clearForStopped = cliIn(webRoot, ["use", "--clear"]);
  check("clear the unrelated open-space selection before checking the stopped local stack", clearForStopped.status === 0, `${clearForStopped.stdout}${clearForStopped.stderr}`);
  const stoppedLegacy = cliIn(webRoot, ["status", "--components"]);
  check("a cleanly stopped legacy stack is absent and exits 1",
    stoppedLegacy.status === 1 && /(?:target|manager)\s+absent/.test(stoppedLegacy.stdout), `${stoppedLegacy.stdout}${stoppedLegacy.stderr}`);

  // The delivery daemon owns its ready lease and records its last adoption proof in its renewal
  // record. Put a holder in the pre-ready state, then flip the record to a refused adoption: neither
  // must be rendered as absence, and the latter must survive even though its PID is alive. Written
  // through the workspace seam (#1850) so the cell grades what `status` actually reads.
  delivery = await writeDeliveryHolder();
  writeRenewalRecord(root, SPACE, {
    ts: "2026-08-21T00:00:00.000Z", owner: "fixture", results: [],
    adoption: { ok: false, error: "fixture broker refusal" },
  });
  if (process.platform !== "win32") {
    const path = renewalRecordPath(root, SPACE);
    chmodSync(path, 0o644);
    try {
      const exposed = cli("status", "--components", "--space", SPACE, "--server", server);
      const row = exposed.stdout.split("Component Health")[1]?.split("\n").find(line => /^\s*delivery\s+refused/.test(line));
      check("a non-private renewal record names its mode repair without reading its adoption or suggesting a backup",
        exposed.status === 3 && row?.includes(`chmod 600 ${path}`) === true && !exposed.stdout.includes("from backup") &&
        !exposed.stdout.includes("fixture broker refusal") && (statSync(path).mode & 0o777) === 0o644, exposed.stdout);
    } finally { chmodSync(path, 0o600); }
  }
  const deliveryNotReady = cli("status", "--components", "--space", SPACE, "--server", server);
  const deliveryNotReadyText = `${deliveryNotReady.stdout}${deliveryNotReady.stderr}`;
  check("a recorded renewal refusal wins the verdict while independent delivery readiness stays visible",
    deliveryNotReady.status === 3 && /delivery\s+refused/.test(deliveryNotReadyText) && deliveryNotReadyText.includes("starting (lease not ready)") && deliveryNotReadyText.includes("renewal adoption refused: fixture broker refusal"), deliveryNotReadyText);
  await stop(delivery);
  delivery = undefined;
  rmSync(join(root, ".cotal", "delivery.pid"), { force: true });
  rmSync(renewalRecordPath(root, SPACE), { force: true });
  await sleep(10_500);

  servingManager = await serveManagerWithForeignRefusal();
  const benignRefusal = await cliAsync(["status", "--components", "--space", SPACE, "--server", server]);
  const benignRefusalText = `${benignRefusal.stdout}${benignRefusal.stderr}`;
  // No dashboard was started on this open mesh. Its installed extension is optional, so it must
  // not fail an otherwise serving stack.
  check("benign foreign-owned reconciliation stays serving with exact failure facts",
    benignRefusal.status === 0 &&
      /web\s+not-started · optional/.test(benignRefusalText) &&
      /delivery\s+serving/.test(benignRefusalText) &&
      /broker\s+serving/.test(benignRefusalText) &&
      /manager\s+serving/.test(benignRefusalText) &&
      !/manager\s+not-serving/.test(benignRefusalText) &&
      benignRefusalText.includes("static reconciliation failed") &&
      benignRefusalText.includes(FOREIGN_FAILURE_FACT) &&
      benignRefusalText.includes("serve reachable"),
    benignRefusalText);
  await checkFolderProcessScope();
  await servingManager.close();
  servingManager = undefined;

  // Real launcher lifecycles, including the two selection outcomes of a clean down.
  const controllerSpace = "component-health-controller";
  const prepare = cliIn(controllerRoot, ["space", "create", controllerSpace]);
  check("prepare the controller health stack", prepare.status === 0, `${prepare.stdout}${prepare.stderr}`);
  const controllerServer = `nats://127.0.0.1:${await freePort()}`;
  const controllerUp = cliIn(controllerRoot, ["up", "--no-manager", "--server", controllerServer, "--max-file-store", String(LOCAL_FILE_CAP)], 120_000);
  controllerStack = controllerUp.status === 0;
  check("start the controller without a manager", controllerStack, `${controllerUp.stdout}${controllerUp.stderr}`);
  await checkDeliveryBrokerScope(controllerRoot, controllerSpace, controllerServer);
  const omittedController = cliIn(controllerRoot, ["status", "--components", "--space", controllerSpace]);
  check("an intentionally omitted controller manager is not-started and exits 0",
    omittedController.status === 0 && /manager\s+not-started.*--no-manager/.test(omittedController.stdout), `${omittedController.stdout}${omittedController.stderr}`);
  const slashController = cliIn(controllerRoot, ["status", "--components", "--space", controllerSpace, "--server", `${controllerServer}/`]);
  const slashHealth = slashController.stdout.split("Component Health")[1] ?? "";
  check("a trailing slash keeps the controller broker serving and its manager intentionally omitted",
    slashController.status === 0 && /manager\s+not-started.*--no-manager/.test(slashHealth) && /broker\s+serving.*reachable/.test(slashHealth), `${slashController.stdout}${slashController.stderr}`);
  const clientEnv = { ...env, COTAL_HOME: join(home, "manager-client") };
  const clientAdd = cliIn(openRoot, ["space", "add", controllerSpace, "--server", controllerServer, "--root", controllerRoot], 30_000, clientEnv);
  check("a second Cotal home can register the broker-only space", clientAdd.status === 0, `${clientAdd.stdout}${clientAdd.stderr}`);
  for (const args of [["spawn", "-d"], ["stop", "sample"], ["attach", "sample"]]) {
    const refused = cliIn(openRoot, [...args, "--space", controllerSpace]);
    const text = `${refused.stdout}${refused.stderr}`;
    const registrationRefusal = args[0] === "spawn"
      ? "no live manager is registered for this space to launch an agent"
      : "no live manager is registered for this space, so no agent request was sent";
    check(`${args[0]} from another project names the project whose manager is missing`,
      refused.status === 2 && text.replace(/\s+/g, " ").includes(registrationRefusal) && /Code:\s+TARGET_UNAVAILABLE/.test(text)
        && text.includes(`bare \`cotal up\` in ${controllerRoot}`), text);
    const remote = cliIn(openRoot, [...args, "--space", controllerSpace], 30_000, clientEnv);
    const remoteText = `${remote.stdout}${remote.stderr}`;
    check(`${args[0]} where the space is only registered tells the operator to start its manager there`,
      remote.status === 2 && /Code:\s+TARGET_UNAVAILABLE/.test(remoteText)
        && remoteText.includes("start this space's manager where its stack runs") && !remoteText.includes("cotal up"), remoteText);
  }
  const selectController = cliIn(controllerRoot, ["use", controllerSpace]);
  check("select the controller stack", selectController.status === 0, `${selectController.stdout}${selectController.stderr}`);
  const controllerDown = cliIn(controllerRoot, ["down", "--yes"], 120_000);
  controllerStack = controllerDown.status !== 0;
  check("stop the controller stack cleanly", !controllerStack, `${controllerDown.stdout}${controllerDown.stderr}`);
  const pending = cliIn(controllerRoot, ["pending", "nobody", "--json"]);
  const receipt = JSON.parse(pending.stdout) as { target?: { space?: string; root?: string; requested?: string }; error?: { code?: string; message?: string; remedy?: string } };
  check("pending keeps the stopped-space diagnosis, the recipient, and the project's restart remedy",
    pending.status === 2 && receipt.target?.requested === "nobody" && receipt.target.space === controllerSpace && receipt.target.root === controllerRoot
      && receipt.error?.code === "TARGET_UNAVAILABLE" && receipt.error.message === `"${controllerSpace}" is stopped; its last operation, \`cotal down\`, completed`
      && receipt.error.remedy === `start it again with \`cotal up --no-manager\` in ${controllerRoot}`, receipt);
  const stoppedController = cliIn(controllerRoot, ["status", "--components"]);
  check("a cleanly stopped controller target is absent (1), not refused",
    stoppedController.status === 1 && /target\s+absent.*not-started/.test(stoppedController.stdout), `${stoppedController.stdout}${stoppedController.stderr}`);
  checkStoppedDirectoryRepair(controllerRoot, controllerSpace);
  await checkStoppedRestartBlockers(controllerRoot, controllerServer);
  const selectedStopped = cliIn(webRoot, ["status", "--components"]);
  const selectedHealth = selectedStopped.stdout.split("Component Health")[1] ?? "";
  check("component health preserves the header's stopped selection instead of probing the folder's space",
    selectedStopped.status === 1 && selectedStopped.stdout.includes(`Mesh: ${controllerSpace}`) && selectedHealth.includes(`"${controllerSpace}" is stopped`) && !selectedHealth.includes(WEB_SPACE), `${selectedStopped.stdout}${selectedStopped.stderr}`);
  const journal = join(controllerRoot, ".cotal", "stack-controller.json"), wholeJournal = readFileSync(journal);
  const truncatedJournal = '{"schemaVersion":1,"kind":\n';
  writeFileSync(journal, truncatedJournal);
  try {
    const message = `the stack journal ${journal} is not valid JSON`;
    const remedy = `no member of this stack is running, so remove ${journal}`;
    const lifecycle = `The stack lifecycle for "${controllerSpace}" is unknown because the journal could not be read`;
    const overview = (text: string) => text.includes(`Selected space '${controllerSpace}' has an unknown stack lifecycle`)
      && text.includes(lifecycle) && !/prepared[,.]? (?:but )?not started/.test(text);
    const plain = cliIn(controllerRoot, ["status", "--plain", "--verbose"]);
    check("plain status reports an unknown lifecycle in both overviews and retains its recovery step",
      plain.status === 4 && overview(plain.stdout) && plain.stdout.includes(`current mesh "${controllerSpace}" has an unknown stack lifecycle`)
        && plain.stdout.includes(remedy), plain.stdout + plain.stderr);
    const json = cliIn(controllerRoot, ["status", "--json"]);
    const report = JSON.parse(json.stdout).result;
    check("JSON status reports neither a first start nor a stopped stack when it cannot read the journal",
      json.status === 4 && report.selected.code === "SCHEMA_INVALID" && report.selected.message === lifecycle
        && report.meshes.hasPrepared && !report.meshes.currentPrepared && !report.meshes.currentStopped, json.stdout + json.stderr);
    const ps = cliIn(controllerRoot, ["ps", "--plain", "--space", controllerSpace]);
    const psText = ps.stdout + ps.stderr;
    check("ps refuses a truncated journal and names its recovery, not an unstarted space",
      ps.status === 1 && /Code:\s+SCHEMA_INVALID/.test(psText) && psText.includes(message) && psText.includes(remedy) && !psText.includes("is prepared but not started"), psText);
    const status = cliIn(webRoot, ["status", "--components", "--space", controllerSpace]);
    const health = status.stdout.split("Component Health")[1] ?? "";
    check("component health refuses the selected root's truncated journal (3), even from another folder",
      status.status === 3 && overview(status.stdout.split("Component Health")[0] ?? "")
        && /target\s+refused.*SCHEMA_INVALID/.test(health) && health.includes(message) && health.includes(remedy), status.stdout + status.stderr);
    check("the diagnostics leave the journal unchanged", readFileSync(journal, "utf8") === truncatedJournal);
  } finally {
    writeFileSync(journal, wholeJournal);
  }

  const legacyUp = cliIn(webRoot, ["up", "--no-manager", "--space", WEB_SPACE], 120_000);
  webStack = legacyUp.status === 0;
  check("restart a legacy stack without its manager", webStack, `${legacyUp.stdout}${legacyUp.stderr}`);
  const omittedLegacy = cliIn(webRoot, ["status", "--components", "--space", WEB_SPACE]);
  check("an intentionally omitted legacy manager is not-started and exits 0",
    omittedLegacy.status === 0 && /manager\s+not-started.*--no-manager/.test(omittedLegacy.stdout), `${omittedLegacy.stdout}${omittedLegacy.stderr}`);
  const fullLegacy = cliIn(webRoot, ["up", "--space", WEB_SPACE], 120_000);
  check("bare up adds the legacy manager", fullLegacy.status === 0, `${fullLegacy.stdout}${fullLegacy.stderr}`);

  const reusePid = async (cwd: string, space: string, template: string, definition?: string) => {
    const path = canonicalLocalProcessPath(template, { root: cwd, space });
    const old = Number(readFileSync(path, "utf8"));
    const token = readFileSync(`${path}.identity`, "utf8").trim().split(/\s+/)[1];
    process.kill(old, "SIGKILL");
    await sleep(100);
    const replacement = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    replacements.push(replacement);
    assert.ok(replacement.pid);
    writeFileSync(path, `${replacement.pid}\n`);
    writeFileSync(`${path}.identity`, `${replacement.pid} ${token}\n`);
    if (definition) {
      // Simulate PID reuse in both durable records, retaining the dead daemon's creation token.
      const directory = join(home, "services", spaceKey(space), "instances");
      const saved = readdirSync(directory).filter((name) => name.endsWith(".json")).map((name) => join(directory, name))
        .find((path) => { const value = JSON.parse(readFileSync(path, "utf8")).value; return value?.definition === definition && value.process?.pid === old; })!;
      const record = JSON.parse(readFileSync(saved, "utf8"));
      record.value.process.pid = replacement.pid;
      if (record.value.adapterReadiness) record.value.adapterReadiness.process.pid = replacement.pid;
      writeFileSync(saved, `${JSON.stringify(record)}\n`);
    }
  };
  await reusePid(webRoot, WEB_SPACE, DELIVERY_PIDFILE);
  const reusedDelivery = cliIn(webRoot, ["status", "--components", "--space", WEB_SPACE]);
  check("a reused legacy delivery PID is absent even while its ready lease survives",
    reusedDelivery.status === 1 && /delivery\s+absent.*stale pidfile/.test(reusedDelivery.stdout) && !/Delivery responder:\s+● bound/.test(reusedDelivery.stdout), `${reusedDelivery.stdout}${reusedDelivery.stderr}`);
  await reusePid(webRoot, WEB_SPACE, MANAGER_PIDFILE);
  await reusePid(webRoot, WEB_SPACE, "nats.pid");
  const reusedPids = replacements.map((child) => ({ pid: child.pid!, token: defaultStartToken(child.pid!) }));
  const reusedLegacy = cliIn(webRoot, ["status", "--components", "--space", WEB_SPACE]);
  check("all reused legacy PIDs read absent, never running or serving",
    reusedLegacy.status === 1 && ["manager", "delivery", "broker"].every((name) => new RegExp(`${name}\\s+absent`).test(reusedLegacy.stdout)) && !/\b(?:Manager|Delivery|Broker)\s+running/.test(reusedLegacy.stdout), `${reusedLegacy.stdout}${reusedLegacy.stderr}`);
  const legacyDown = cliIn(webRoot, ["down", "--yes"], 120_000);
  webStack = legacyDown.status !== 0;
  await sleep(100); // Allow ChildProcess exit notifications from the synchronous CLI run to arrive.
  check("down clears each reused legacy PID and pin while the unrelated processes are still running",
    legacyDown.status === 0 && replacements.every((child) => child.exitCode === null && child.signalCode === null) &&
    reusedPids.every(({ pid, token }) => token !== undefined && defaultStartToken(pid) === token) &&
    [MANAGER_PIDFILE, DELIVERY_PIDFILE, "nats.pid"].every((template) => {
      const path = canonicalLocalProcessPath(template, { root: webRoot, space: WEB_SPACE });
      return !existsSync(path) && !existsSync(`${path}.identity`);
    }), `${legacyDown.stdout}${legacyDown.stderr}`);
  check("down reports stale cleanup, not a stop of an unrelated process",
    reusedPids.every(({ pid }) => legacyDown.stderr.includes(`pid ${pid} was reused by another process`) && !legacyDown.stdout.includes(`(pid ${pid})`)), `${legacyDown.stdout}${legacyDown.stderr}`);
  for (const child of replacements) await stop(child);
  const repeatedDown = cliIn(webRoot, ["down", "--yes"], 120_000);
  webStack = repeatedDown.status !== 0;
  check("down is still successful after the replacement processes exit", !webStack, `${repeatedDown.stdout}${repeatedDown.stderr}`);
  const restartController = cliIn(controllerRoot, ["up"], 120_000);
  controllerStack = restartController.status === 0;
  check("restart the controller with all components", controllerStack, `${restartController.stdout}${restartController.stderr}`);
  await reusePid(controllerRoot, controllerSpace, DELIVERY_PIDFILE, "stack-delivery");
  await reusePid(controllerRoot, controllerSpace, MANAGER_PIDFILE, "stack-manager");
  const reusedController = cliIn(controllerRoot, ["status", "--components", "--space", controllerSpace]);
  check("foreign controller PIDs cannot serve from stale leases and retain the up recovery action",
    reusedController.status === 1 && /manager\s+absent/.test(reusedController.stdout) && /delivery\s+absent/.test(reusedController.stdout) && reusedController.stdout.includes("foreign pid") && reusedController.stdout.includes(`up --root ${controllerRoot}`) && !/Delivery responder:\s+● bound/.test(reusedController.stdout), `${reusedController.stdout}${reusedController.stderr}`);

  console.log(`\nCOMPONENT HEALTH SMOKE OK ✅ (${pass} checks)`);
} finally {
  if (controllerStack) cliIn(controllerRoot, ["down", "--yes"], 120_000);
  for (const child of replacements) await stop(child);
  await servingManager?.close();
  await stop(delivery);
  if (webService) {
    cliIn(webRoot, ["service", "stop", "web", "--space", WEB_SPACE, "--yes"], 60_000);
    cliIn(webRoot, ["service", "remove", "web", "--space", WEB_SPACE, "--yes"]);
  }
  if (webStack) cliIn(webRoot, ["down", "--yes"], 120_000);
  if (openStack) cliIn(openRoot, ["down", "--yes"], 120_000);
  await stop(holder);
  await stop(broker);
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  rmSync(webRoot, { recursive: true, force: true });
  rmSync(openRoot, { recursive: true, force: true });
  rmSync(credsDir, { recursive: true, force: true });
  rmSync(controllerRoot, { recursive: true, force: true });
}
