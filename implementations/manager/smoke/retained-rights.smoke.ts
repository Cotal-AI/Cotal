import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createSpaceAuth, credRowKey, epAuthBucket, isReachable, lifecycleHeadKey, mintCreds, mintLifecycleUid, newIdentity, parseLedgerRow, parseLifecycleHead, recordsBucket, registry, serverConfig, setupSpaceStreams, standaloneConnectOpts, type Connector, type LaunchOpts, type SpaceAuth } from "@cotal-ai/core";
import { connect } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { cotalAuthProvider, ensurePinnedIdp, findManagedActor, grantActor, grantManagedActor, revokeManagedActor } from "@cotal-ai/auth";
import { killAndAwaitExit, makeSeatRoot, privateUserHome, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { assertUserAuthInfo, authDir, recordMesh, saveSpaceAuth, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import "../../../extensions/pi/dist/index.js";
import { Manager } from "../dist/index.js";
import { readSeatRecord } from "../src/resume.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";
import { startMockProvider } from "../../../packages/workspace/smoke/live-conformance/mock-provider.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { pickFreePort } from "./_free-port.js";

const repo = resolve(import.meta.dirname, "../../..");
const entry = join(repo, "bin", "dist", "cotal.js");
const workerEntry = process.argv[1]!;
const workerLoader = [...process.execArgv];
const home = privateUserHome();
const [workerMode, workerServer, workerRelease] = process.argv.slice(2);
if (!workerMode) for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = join(home.dir, "cotal");
if (process.platform === "linux") process.env.XDG_RUNTIME_DIR ??= `/run/user/${process.getuid!()}`;
process.env.XDG_CONFIG_HOME = join(home.dir, "config");
process.env.COTAL_SKIP_CONNECTOR_SEED = "1";
process.env.COTAL_SKIP_ASSIST = process.env.COTAL_NO_UPDATE_CHECK = process.env.DO_NOT_TRACK = "1";
process.env.PATH = [join(repo, "extensions", "pi", "node_modules", ".bin"), process.env.PATH].join(delimiter);
process.argv[1] = entry;
process.execArgv = [];

const root = join(home.dir, "project");
const space = "retained-rights";
const owner = "u_smokeownersmokeownersmokeo";
const model = "fixture/standby";
const dir = userAuthStateDir(root, space);
const store = workspaceSecretStore(root);
const cases = [
  { name: "changed", before: [], after: ["artifacts"], read: ["general"], post: ["general"], joined: ["general"] },
  { name: "right_removed", before: ["artifacts"], after: [], read: ["general"], post: ["general"], joined: ["general"] },
  { name: "channel_added", before: [], after: [], read: ["general", "review"], post: ["review"], joined: ["general"] },
  { name: "channel_removed", before: [], after: [], read: [], post: [], joined: [] },
];
const refusalNames = ["missing", "revoked", "unreadable", "replacement", "starter_changed", "expired"];
const launches = new Map<string, LaunchOpts>();
const connector = registry.resolve<Connector>("connector", "pi");
const buildLaunch = connector.buildLaunch;
connector.buildLaunch = (opts) => {
  if (!opts.validateOnly) launches.set(opts.name, opts);
  return buildLaunch.call(connector, opts);
};

function preparePersonas(url: string): void {
  const harness = join(home.dir, ".pi", "agent");
  const personas = join(root, ".cotal", "agents");
  mkdirSync(harness, { recursive: true });
  mkdirSync(personas, { recursive: true });
  writeFileSync(join(harness, "settings.json"), JSON.stringify({ defaultProjectTrust: "always" }));
  writeFileSync(join(harness, "models.json"), JSON.stringify({ providers: {
    fixture: { baseUrl: url, api: "openai-completions", apiKey: "fixture", compat: { supportsDeveloperRole: false }, models: [{ id: "standby" }] },
  } }));
  for (const { name, before } of [...refusalNames.map((name) => ({ name, before: [] })), { name: "control", before: ["artifacts"] }, ...cases, ...["role_added", "role_removed", "role_replaced", "role_quiesced", "expired_wake", "revoked_wake"].map(name => ({ name, before: [] }))]) {
    const role = ["role_removed", "role_replaced", "role_quiesced"].includes(name) ? "role: worker\n" : "";
    writeFileSync(join(personas, `${name}.md`), `---\nname: ${name}\n${role}subscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\ncapabilities: ${JSON.stringify(before)}\n---\nWait.\n`);
  }
}

async function start(manager: Manager, name: string) {
  const started = await manager.startAgent({ name, owner, agent: "pi", model, events: false, ...(workerMode ? {} : { prompt: `ECHO:${name}` }) });
  assert.ok(started.ok, started.ok ? undefined : started.error);
  const agent = manager["agents"].get(name);
  assert.ok(agent?.restart?.armed && agent.handle.status() === "running", `${name} did not start with a proved conversation`);
  return agent;
}

async function waitForTurn(manager: Manager, name: string, seen: () => boolean): Promise<void> {
  for (let i = 0; i < 250; i++) {
    if (seen() && manager["ep"].getRoster().some((row) => row.card.name === name && row.status === "idle")) return;
    await delay(50);
  }
  throw new Error(`${name} did not save its first turn`);
}

function assertAccess(access: Pick<LaunchOpts, "capabilities" | "subscribe" | "allowSubscribe" | "allowPublish"> | undefined, cell: typeof cases[number]): void {
  assert.deepEqual(access?.capabilities, cell.after, `${cell.name} capabilities`);
  assert.deepEqual(access?.subscribe, cell.joined, `${cell.name} joined channels`);
  assert.deepEqual(access?.allowSubscribe, cell.read, `${cell.name} read channels`);
  assert.deepEqual(access?.allowPublish, cell.post, `${cell.name} post channels`);
}

function changeRights(actor: string, cell: typeof cases[number], lifecycleUid?: string): void {
  const grant = findManagedActor(dir, owner, actor);
  assert.ok(grant?.tokenHash && grant.custody && (lifecycleUid === undefined || grant.lifecycleUid === lifecycleUid));
  grantManagedActor(dir, { ...grant, scope: cell.after, allowSubscribe: cell.read, allowPublish: cell.post, tokenHash: grant.tokenHash, custody: grant.custody }, false, grant);
}

async function checkStop(manager: Manager, seen: (name: string) => boolean): Promise<void> {
  const unchanged = await start(manager, "control");
  await waitForTurn(manager, "control", () => seen("control"));
  const control = await manager.sleep("control", undefined, { now: true });
  assert.ok(control.ok, control.ok ? undefined : control.error);
  assert.deepEqual(readSeatRecord(root, space, "control")?.agent.launch.capabilities, ["artifacts"]);
  assert.ok((await manager.wake("control")).ok);
  assert.equal(manager["agents"].get("control")?.lifecycleUid, unchanged.lifecycleUid);
  assert.deepEqual(launches.get("control")?.capabilities, ["artifacts"]);
  console.log("PASS Stop and Start again preserve unchanged rights");

  for (const cell of cases) {
    const { name } = cell;
    const agent = await start(manager, name);
    await waitForTurn(manager, name, () => seen(name));
    changeRights(name, cell, agent.lifecycleUid);
    const stopped = await manager.sleep(name, undefined, { now: true });
    if (!stopped.ok) console.error(`Stop after changing rights: ${stopped.error}; process ${agent.handle.status()}`);
    assert.ok(stopped.ok, `Stop after changing ${name} rights must succeed`);
    const record = readSeatRecord(root, space, name);
    assert.equal(record?.state, "asleep");
    assert.equal(record?.agent.identity.lifecycleUid, agent.lifecycleUid);
    assertAccess(record?.agent.launch, cell);
    console.log(`PASS Stop recorded current rights for ${name}`);
    const wake = await manager.wake(name);
    assert.ok(wake.ok, wake.ok ? undefined : wake.error);
    assert.equal(manager["agents"].get(name)?.lifecycleUid, agent.lifecycleUid);
    assertAccess(launches.get(name), cell);
    console.log(`PASS Start again launched with current rights for ${name}`);
  }
}

async function checkRoles(manager: Manager, seen: (name: string) => boolean): Promise<void> {
  for (const [name, role] of [["role_added", "reviewer"], ["role_removed", undefined], ["role_replaced", "reviewer"], ["role_quiesced", "reviewer"]] as const) {
    const agent = await start(manager, name);
    await waitForTurn(manager, name, () => seen(name));
    const grant = findManagedActor(dir, owner, name);
    assert.ok(grant?.tokenHash && grant.custody);
    grantManagedActor(dir, { ...grant, role, tokenHash: grant.tokenHash, custody: grant.custody }, false, grant);
    const stopped = await manager.sleep(name, undefined, name === "role_quiesced" ? undefined : { now: true });
    assert.ok(stopped.ok, stopped.ok ? undefined : stopped.error);
    assert.equal(agent.handle.status(), "exited");
    assert.equal(readSeatRecord(root, space, name)?.agent.role, undefined);
    assert.equal(manager["list"]().find(row => row.name === name)?.role, undefined);
    const sleeping = manager["sleepComponent"].asleep.get(name);
    assert.ok(sleeping);
    const { buildKeeperTarget } = await import("../src/presence-keeper.js");
    assert.equal(buildKeeperTarget(manager["managerInstanceId"], sleeping.record).card.role, undefined);
    const wake = await manager.wake(name);
    if (role === undefined) {
      assert.ok(wake.ok, wake.ok ? undefined : wake.error);
      assert.equal(launches.get(name)?.role, "");
      assert.equal(manager["agents"].get(name)?.role, undefined);
    } else {
      assert.ok(!wake.ok);
      assert.match(wake.error ?? "", /changed its role.*reviewer/);
    }
    console.log(`PASS Stop accepted ${name} and Start again checked the role`);
  }
}

async function changeRoot(auth: SpaceAuth, servers: string, actor: string, lifecycleUid: string, disposition: "expired" | "revoked"): Promise<void> {
  const creds = await mintCreds(auth, newIdentity(), "lifecycle-executor", { lifecycleExecutor: { owner, actor, lifecycleUid, alias: actor } });
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }) });
  try {
    const kv = new Kvm(nc);
    const headKey = lifecycleHeadKey(owner, actor);
    const head = await (await kv.open(recordsBucket(space))).get(headKey);
    assert.ok(head);
    const mapping = parseLifecycleHead(head.value, headKey, owner, actor);
    assert.ok(mapping.state === "active" && mapping.currentCredentialId);
    const authKv = await kv.open(epAuthBucket(space));
    const key = credRowKey(lifecycleUid, mapping.currentCredentialId);
    const row = await authKv.get(key);
    assert.ok(row);
    const change = disposition === "expired" ? { exp: Date.now() - 1 } : { state: "revoked" };
    await authKv.put(key, new TextEncoder().encode(JSON.stringify({ ...parseLedgerRow(row.value, key), ...change })));
  } finally { await nc.close(); }
}

async function checkRefusals(manager: Manager, auth: SpaceAuth, servers: string): Promise<void> {
  grantActor(dir, { owner, actor: "starter", scope: ["admin"], allowSubscribe: ["general"], allowPublish: ["general"] });
  for (const name of refusalNames) {
    const agent = await start(manager, name);
    const entry = manager["resumeEntryOf"](agent);
    await manager["validateRetainedAuthority"](entry);
    if (name === "replacement") {
      assert.ok(entry.identity.mode === "user");
      for (const changed of [{ owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa" }, { actor: "other" }]) {
        await assert.rejects(manager["validateRetainedAuthority"]({ ...entry, identity: { ...entry.identity, ...changed } }), /could not be reused/);
      }
    }
    const grant = findManagedActor(dir, owner, name);
    assert.ok(grant?.tokenHash && grant.custody && grant.lifecycleUid === agent.lifecycleUid);
    const input = { ...grant, tokenHash: grant.tokenHash, custody: grant.custody };
    const file = join(dir, "managed-actors", `${owner}.${name}.json`);
    if (name === "missing" || name === "unreadable") renameSync(file, `${file}.saved`);
    if (name === "unreadable") writeFileSync(file, "{", { mode: 0o600 });
    if (name === "revoked") assert.ok(revokeManagedActor(dir, owner, name));
    if (name === "replacement") grantManagedActor(dir, { ...input, lifecycleUid: mintLifecycleUid() }, false, grant);
    if (name === "starter_changed") {
      // The writer refuses to change a starter in place. Exercise the retained check with a
      // different starter answer by replacing the isolated fixture's authority row.
      const saved = readFileSync(file, "utf8");
      renameSync(file, `${file}.saved`);
      writeFileSync(file, JSON.stringify({ ...JSON.parse(saved), parent: `${owner}.starter`, startChain: undefined }), { mode: 0o600 });
      await assert.rejects(manager["validateRetainedAuthority"](entry, "relaunch"), /no longer matches the inventory's starter/);
    }
    if (name === "expired") {
      await changeRoot(auth, servers, name, agent.lifecycleUid, "expired");
      for (const purpose of [undefined, "relaunch", "adopt-running", "restart-in-process", "stop"] as const)
        await assert.rejects(manager["validateRetainedAuthority"](entry, purpose), /retained agent grant expired/);
    }
    const refused = await manager.sleep(name, undefined, { now: true });
    assert.ok(!refused.ok && agent.handle.status() === "running", `Stop must refuse ${name} without stopping the process`);
    if (name === "missing" || name === "unreadable" || name === "starter_changed") renameSync(`${file}.saved`, file);
    console.log(`PASS Stop refused ${name} after validating its original grant`);
  }
}

async function checkWakeRootRefusal(manager: Manager, auth: SpaceAuth, servers: string, seen: (name: string) => boolean, disposition: "expired" | "revoked"): Promise<void> {
  const name = `${disposition}_wake`;
  const first = await start(manager, name);
  await waitForTurn(manager, name, () => seen(name));
  assert.ok((await manager.sleep(name)).ok);
  assert.ok((await manager.wake(name)).ok, "control: a valid root wakes");
  assert.ok((await manager.sleep(name)).ok);
  const asleep = manager["sleepComponent"].asleep.get(name);
  assert.ok(asleep?.record.sleep.wakeBy && asleep.record.sleep.wakeBy > Date.now());
  const keepers = structuredClone(asleep.record.sleep.keepers);
  assert.ok(keepers?.length);
  await changeRoot(auth, servers, name, first.lifecycleUid, disposition);
  launches.delete(name);
  const wake = await manager.wake(name);
  assert.ok(!wake.ok);
  assert.equal(wake.code, "PERMISSION_DENIED");
  assert.match(wake.error ?? "", disposition === "expired" ? /retained agent grant expired/ : /retained root credential .* is revoked/);
  assert.equal(launches.has(name), false);
  assert.equal(manager["sleepComponent"].asleep.get(name), asleep);
  assert.deepEqual(asleep.record.sleep.keepers, keepers);
  console.log(`PASS a ${disposition} root with a recorded wake deadline starts nothing and keeps sleeping presence`);
}

async function worker(servers: string, previous: boolean, release: string | undefined): Promise<void> {
  let ctor = Manager;
  if (release) {
    process.argv[1] = join(release, "dist", "cotal.js");
    const packages = join(release, "node_modules", "@cotal-ai");
    await import(pathToFileURL(join(packages, "auth", "dist", "index.js")).href);
    await import(pathToFileURL(join(release, "seeded-connectors", "pi", "dist", "index.js")).href);
    ctor = (await import(pathToFileURL(join(packages, "manager", "dist", "index.js")).href) as { Manager: typeof Manager }).Manager;
  }
  const manager = new ctor({ workspaceRoot: root, space, servers, runtime: "pty" });
  await manager.start();
  try {
    if (previous) {
      const custody = new CustodialPtyRuntime(process.env.COTAL_SEAT_ROOT, { space, managerInstanceId: manager["managerInstanceId"] });
      custody.spawn = (name, spec, cwd, ref) => custody.spawnWrapped(name, spec, cwd, ref, undefined, spec.env?.COTAL_LIFECYCLE_UID);
      manager["runtimeFor"] = () => custody;
      const seats = [];
      for (const name of [...cases.map(cell => cell.name), ...(process.env.RETAINED_EXPIRED_ADOPTION === "1" ? ["expired"] : [])]) {
        const seat = await start(manager, name);
        assert.ok(seat.handle.reference && seat.handle.pid);
        seats.push({ name, pid: seat.handle.pid, uid: seat.lifecycleUid, reference: seat.handle.reference });
      }
      process.send!({ seats });
      await once(process, "message");
      // Hand off live seats explicitly; shutdown still tears down any seat this Manager holds.
      const release = await manager.releaseCustodiedSeats();
      assert.equal(release.ok, true, JSON.stringify(release));
    } else {
      await manager.reclaimReleasedSeats();
      if (process.env.RETAINED_EXPIRED_ADOPTION === "1") {
        assert.equal(manager["agents"].has("expired"), false);
        assert.equal(readSeatRecord(root, space, "expired")?.state, "live", "refused takeover leaves custody intact");
      }
      const seats = [];
      for (const cell of cases) {
        const seat = manager["agents"].get(cell.name);
        assert.ok(seat?.handle.pid && seat.handle.status() === "running", `${cell.name} did not survive takeover`);
        assertAccess(seat.launch, cell);
        assertAccess(readSeatRecord(root, space, cell.name)?.agent.launch, cell);
        seats.push({ name: cell.name, pid: seat.handle.pid, uid: seat.lifecycleUid, reference: seat.handle.reference });
      }
      process.send!({ seats });
      await once(process, "message");
      for (const cell of cases) {
        const seat = manager["agents"].get(cell.name)!;
        const stopped = await manager.sleep(cell.name, undefined, { now: true });
        assert.ok(stopped.ok, stopped.ok ? undefined : stopped.error);
        assert.equal(seat.handle.status(), "exited");
        assertAccess(readSeatRecord(root, space, cell.name)?.agent.launch, cell);
      }
    }
  } finally { await manager.stop({ withAgents: true }); }
}

type HeldSeat = { name: string; pid: number; uid: string; reference: NonNullable<ReturnType<CustodialPtyRuntime["reserve"]>> };

async function checkTakeover(auth: SpaceAuth, servers: string, release: string | undefined): Promise<void> {
  const seatRoot = makeSeatRoot("retained-rights-");
  process.env.COTAL_SEAT_ROOT = seatRoot;
  if (release === undefined) process.env.RETAINED_EXPIRED_ADOPTION = "1";
  const child = (mode: string, extra?: string) => spawn(process.execPath, [...workerLoader, workerEntry, mode, servers, ...(extra ? [extra] : [])], { stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const report = async (process: ChildProcess) => Promise.race([
    once(process, "message").then(([value]) => (value as { seats: HeldSeat[] }).seats),
    once(process, "exit").then(([code]) => { throw new Error(`Manager exited before reporting its seats (${code})`); }),
  ]);
  const source = child("source", release);
  let successor: ChildProcess | undefined;
  let seats: HeldSeat[] = [];
  const legacyFile = join(dir, "managed-actors", `${owner}.${cases[0]!.name}.json`);
  let legacyRow = false;
  try {
    seats = await report(source);
    for (const cell of cases) changeRights(cell.name, cell);
    const released = once(source, "exit");
    source.send("release");
    assert.deepEqual(await released, [0, null]);
    const expired = seats.find(seat => seat.name === "expired");
    if (expired) await changeRoot(auth, servers, expired.name, expired.uid, "expired");
    const saved = readFileSync(legacyFile, "utf8");
    renameSync(legacyFile, `${legacyFile}.saved`);
    legacyRow = true;
    writeFileSync(legacyFile, JSON.stringify({ ...JSON.parse(saved), custody: undefined }), { mode: 0o600 });
    successor = child("successor");
    const exited = once(successor, "exit");
    assert.deepEqual(await report(successor), seats.filter(seat => seat !== expired));
    renameSync(`${legacyFile}.saved`, legacyFile);
    legacyRow = false;
    successor.send("stop");
    assert.deepEqual(await exited, [0, null]);
    console.log("PASS a second Manager adopted the same processes and stopped them with their current rights");
  } finally {
    if (legacyRow) renameSync(`${legacyFile}.saved`, legacyFile);
    await killAndAwaitExit(source);
    if (successor) await killAndAwaitExit(successor);
    const custody = new CustodialPtyRuntime(seatRoot);
    for (const { reference } of seats) await custody.reap(reference);
    rmSync(seatRoot, { recursive: true, force: true });
  }
}

if (workerMode) {
  await worker(workerServer!, workerMode === "source", workerRelease);
  process.disconnect?.();
  process.exit(0);
}

const provider = await startMockProvider(["standby"]);
preparePersonas(provider.url);
const auth = await createSpaceAuth(space);
saveSpaceAuth(authDir(root), auth);
ensurePinnedIdp(dir, "http://127.0.0.1:1/api/auth");
const prepared = await cotalAuthProvider.prepareServer({
  dir, space, store,
  operatorSeed: auth.operator.seed!, account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed! },
});
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const conf = join(root, `${SMOKE_BROKER_TOKEN}broker.conf`);
writeFileSync(conf, serverConfig(auth, [auth], { port, transport: { kind: "plaintext" }, storeDir: join(root, "js"), extraAccounts: prepared.extraAccounts }), { mode: 0o600 });
const broker = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker);
let authority: ChildProcess | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let manager: Manager | undefined;
try {
  for (let i = 0; i < 50 && broker.exitCode === null && !await isReachable(servers); i++) await delay(100);
  assert.ok(broker.exitCode === null && await isReachable(servers), "fixture broker did not start");
  await setupSpaceStreams({ space, servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  recordMesh({ space, root, server: servers, mode: "user", userAuth: assertUserAuthInfo(prepared.publicAuth), origin: "manual", ts: new Date().toISOString() });
  authority = spawn(process.execPath, [entry, "auth-service", "--space", space, "--server", servers], { cwd: root, stdio: "inherit" });
  assert.ok(authority.pid);
  await prepared.service.ready({ dir, pid: authority.pid });
  delivery = await bootDeliveryDaemon({ space, servers, auth, reloadStoreIdentity: store.identity });
  manager = new Manager({ workspaceRoot: root, space, servers, runtime: "pty" });
  await manager.start();
  if (process.env.RETAINED_TAKEOVER !== "1") {
    const seen = (name: string) => provider.requests().some((request) => request.last.includes(`ECHO:${name}`));
    await checkStop(manager, seen);
    await checkRoles(manager, seen);
    await checkWakeRootRefusal(manager, auth, servers, seen, "expired");
    await checkWakeRootRefusal(manager, auth, servers, seen, "revoked");
    await checkRefusals(manager, auth, servers);
  } else {
    await manager.stop({ withAgents: true });
    manager = undefined;
    await checkTakeover(auth, servers, process.env.RETAINED_PUBLISHED);
  }
} finally {
  try { await manager?.stop({ withAgents: true }); }
  finally {
    try { if (authority) await killAndAwaitExit(authority); }
    finally {
      try { await delivery?.stop(); }
      finally {
        await killAndAwaitExit(broker);
        releaseBroker();
        await provider.close();
        home.restore();
      }
    }
  }
}
