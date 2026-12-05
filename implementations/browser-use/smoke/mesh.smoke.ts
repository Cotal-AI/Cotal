/**
 * End to end on a local static-auth mesh: the real `cotal browser-use serve` registers its endpoint
 * and granted callers invoke it over the broker, against a loopback stand-in for Browser Use. Checks
 * that a key file other users can read refuses before any request, that one caller cannot use
 * another's session, that a caller without `browser-use.watch` cannot watch, that a run's end stops
 * its browser unless the run set `keepSession`, that the session limit refuses over the wire, that a
 * lapsed lease stops its browser, and that SIGTERM stops every browser the server opened. Each check
 * counts the stand-in's stop calls.
 *
 * Run: pnpm smoke:browser-use-mesh   (needs nats-server on PATH and `pnpm build`)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  CotalEndpoint, createSpaceAuth, isReachable, mintCreds, mintLifecycleUid, newIdentity, provisionAgent, serverConfig, setupSpaceStreams,
  type EpAttributedReply, type SpaceAuth,
} from "@cotal-ai/core";
import { createSuite, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { authDir, recordMesh, saveSpaceAuth } from "@cotal-ai/workspace";
import { BROWSER_USE_ORIGIN } from "../src/api.js";
import { commandsFor, DRIVE_CAPABILITY, WATCH_CAPABILITY } from "../src/contract.js";
import { startFakeBrowserUse } from "./fake-browser-use.js";

const { check, finish } = createSuite();
const KEY = "bu_mesh_fixture_key_0123456789";
const home = mkdtempSync(join(tmpdir(), "bu-mesh-"));
const cotalHome = join(home, "cotal");
process.env.COTAL_HOME = cotalHome;
process.env.HOME = home;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fake = await startFakeBrowserUse(KEY);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const space = "browseruse", servers = `nats://127.0.0.1:${port}`, endpoint = "test.example.browser-use";
const auth = await createSpaceAuth(space);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { host: "127.0.0.1", port, storeDir: join(dir, "js"), transport: { kind: "plaintext" } }), { mode: 0o600 });
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const callers: CotalEndpoint[] = [];
let server: ChildProcess | undefined;

const root = join(home, "project");
const hook = join(home, "fake-fetch.mjs");
const keyFile = join(home, "browser-use.key");
writeFileSync(keyFile, `${KEY}\n`, { mode: 0o600 });
writeFileSync(hook, `const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.origin !== ${JSON.stringify(BROWSER_USE_ORIGIN)}) throw new Error("unexpected upstream origin");
  return nativeFetch(${JSON.stringify(fake.local)} + url.pathname + url.search, init);
};\n`, { mode: 0o600 });

/** Start the real CLI with the stand-in in place of Browser Use. Output is collected as it arrives. */
function startServer(key: string, { maxSessions = 2, extra = [] as string[] } = {}): { child: ChildProcess; out: () => string } {
  const bin = resolve(import.meta.dirname, "../../../bin/dist/cotal.js");
  const extension = pathToFileURL(resolve(import.meta.dirname, "../dist/index.js")).href;
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), COTAL_HOME: cotalHome, HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1" };
  const child = spawn(process.execPath, ["--import", pathToFileURL(hook).href, "--import", extension, bin, "browser-use", "serve",
    "--key-file", key, "--endpoint", endpoint, "--space", space, "--lease", "2", "--max-sessions", String(maxSessions), ...extra], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stdout!.on("data", (d) => { out += d; });
  child.stderr!.on("data", (d) => { out += d; });
  return { child, out: () => out };
}

const exited = (child: ChildProcess) => new Promise<number | null>((r) => { if (child.exitCode !== null) r(child.exitCode); else child.once("exit", (code) => r(code)); });

async function until(what: string, ok: () => boolean, ms = 20_000): Promise<void> {
  for (const deadline = Date.now() + ms; !ok(); await wait(50)) if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
}

interface Seat { ep: CotalEndpoint; actor: string }

/** A standalone caller holding exactly the commands of `capability`. Its actor is its identity id. */
async function caller(name: string, capability: string, a: SpaceAuth): Promise<Seat> {
  const prov = new CotalEndpoint({ space, servers, tls: false, creds: await mintCreds(a, newIdentity(), "provisioner"), channels: [], consume: false,
    registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "provisioner", role: "provisioner", kind: "endpoint" } });
  prov.on("error", () => {});
  await prov.start();
  const lifecycleUid = mintLifecycleUid(), identity = newIdentity();
  const creds = await provisionAgent(prov, a, identity, { lifecycleUid, endpointCapabilities: commandsFor(capability).map((command) => ({ endpoint, command })) })
    .finally(() => prov.stop().catch(() => {}));
  const ep = new CotalEndpoint({ space, servers, tls: false, creds, lifecycleUid, consume: false, registerPresence: false, watchPresence: false,
    watchChannels: false, channels: [], card: { name, kind: "agent" } });
  ep.on("error", () => {});
  await ep.start();
  callers.push(ep);
  return { ep, actor: identity.id };
}

const call = (seat: Seat, command: string, args: Record<string, unknown> = {}): Promise<EpAttributedReply> =>
  seat.ep.invokeService(endpoint, command, args, { deadlineMs: 5000 });
const data = (r: EpAttributedReply) => (r.reply.ok ? r.reply.data : undefined) as Record<string, unknown>;
const browserOf = (sessionId: string) => [...fake.browsers.values()].find((b) => b.sessionId === sessionId)?.id ?? "";

async function keyFileRefusedBeforeAnyRequest(): Promise<void> {
  const open = join(home, "open.key");
  writeFileSync(open, KEY);
  chmodSync(open, 0o644);
  const before = fake.calls.length;
  const { child, out } = startServer(open);
  const code = await exited(child);
  check("serve refuses a key file other users can read, before any request", code !== 0 && out().includes("owned private regular file") && fake.calls.length === before, { code, out: out().slice(-400) });
  check("the refusal does not print the key", !out().includes(KEY));
}

async function drive(alice: Seat, bob: Seat, watcher: Seat): Promise<void> {
  const opened = data(await call(alice, "run", { task: "read the main heading of https://example.com" }));
  check("a granted caller opens a session over the mesh", typeof opened?.sessionId === "string" && typeof opened.runId === "string", opened);
  const refused = await Promise.all([call(bob, "status", { runId: opened.runId }), call(bob, "close", { sessionId: opened.sessionId })]);
  check("another granted caller is refused the session by the server, as permission-denied not-executed (2 of 2)",
    refused.filter((r) => !r.reply.ok && r.reply.error.code === "permission-denied" && r.reply.error.outcome === "not-executed"
      && r.reply.error.message.includes("belongs to another caller")).length === 2, refused.map((r) => r.reply));
  const watched = data(await call(watcher, "watch")).sessions as { caller: { actor: string }; liveUrl: string | null }[];
  check("the watch caller sees the session with its caller and live view link",
    watched.length === 1 && watched[0]!.caller.actor === alice.actor && watched[0]!.liveUrl?.startsWith("https://live.browser-use.invalid/") === true, watched);
  const before = fake.calls.length;
  const aliceWatch = await call(alice, "watch").then((r) => r.reply.ok ? "answered" : r.reply.error.code, (e: { code?: string }) => e.code);
  console.log(`  OBSERVED watch from a drive-only caller: ${aliceWatch}`);
  check("a caller granted only browser-use.drive cannot watch, and nothing reaches Browser Use", aliceWatch === "permission-denied" && fake.calls.length === before, aliceWatch);
  let status = data(await call(alice, "status", { runId: opened.runId }));
  for (let i = 0; i < 5 && status.status !== "completed"; i++) status = data(await call(alice, "status", { runId: opened.runId }));
  check("the opener polls its run to a result", status.status === "completed" && status.result === "Example Domain" && status.costUsd === "0.004", status);
  await until("the ended run's browser to stop", () => !fake.browsers.get(browserOf(opened.sessionId as string))?.active);
  const closed = data(await call(alice, "close", { sessionId: opened.sessionId }));
  check("the run's end stops the session's one browser with no close, so a close afterwards stops nothing", closed.stoppedBrowsers === 0, closed);
  const kept = data(await call(alice, "run", { task: "read it, then wait for a follow-up", keepSession: true }));
  let keptStatus = data(await call(alice, "status", { runId: kept.runId }));
  for (let i = 0; i < 5 && keptStatus.status !== "completed"; i++) keptStatus = data(await call(alice, "status", { runId: kept.runId }));
  await wait(300);
  const stops = fake.stops.length;
  const keptClose = data(await call(alice, "close", { sessionId: kept.sessionId }));
  check("with keepSession over the mesh the browser outlives its run, and close stops it", keptStatus.status === "completed" && keptClose.stoppedBrowsers === 1 && fake.stops.length === stops + 1, keptClose);
}

async function leaseAndLimit(alice: Seat, bob: Seat, out: () => string): Promise<void> {
  const stops = fake.stops.length;
  const lapsing = data(await call(alice, "run", { task: "left alone" }));
  await until("the lease to lapse", () => out().includes(`session ${lapsing.sessionId} lapsed`), 10_000);
  check("a session nobody calls for --lease 2 lapses and its browser is stopped", fake.stops.length === stops + 1 && fake.cancels.includes(lapsing.runId as string));
  await call(alice, "run", { task: "one" });
  await call(bob, "run", { task: "two" });
  const third = await call(bob, "run", { task: "three" });
  check("a third session beyond --max-sessions 2 is refused over the mesh", !third.reply.ok && third.reply.error.code === "resource-exhausted", third.reply);
}

/** A start whose reply is lost, then a crash: the restarted serve still holds the slot until the
 *  operator releases that start, and only then admits a new session. */
async function restartGate(alice: Seat): Promise<void> {
  const first = startServer(keyFile, { maxSessions: 1 });
  await until("the first server to register", () => first.out().includes(`serving ${endpoint}`));
  fake.acceptThenFail = 1;
  const lost = await call(alice, "run", { task: "reply lost, then a crash", allowedDomains: ["example.com"] });
  const id = /run start ([0-9a-f-]{36}) /.exec(first.out())?.[1];
  const orphan = [...fake.browsers.values()].find((b) => b.active)!;
  const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
  check("a start whose reply is lost is answered as an unknown outcome, and serve logs its start id", !lost.reply.ok && lost.reply.error.outcome === "unknown" && id !== undefined, lost.reply);
  first.child.kill("SIGKILL");
  await exited(first.child);
  const second = startServer(keyFile, { maxSessions: 1 });
  await until("the restarted server to register", () => second.out().includes(`serving ${endpoint}`));
  const runs = fake.runBodies.length;
  const held = await call(alice, "run", { task: "after the crash" });
  check("after SIGKILL and a restart, serve refuses a new session while the unknown start is held, and nothing reaches Browser Use",
    !held.reply.ok && held.reply.error.code === "resource-exhausted" && held.reply.error.message.includes("until an operator releases") && fake.runBodies.length === runs, held.reply);
  check("the restarted serve logs the start to release and keeps its policy", second.out().includes(`--release-start ${id}`) && fake.policies.has(policy));
  second.child.kill("SIGTERM");
  await exited(second.child);
  check("a clean shutdown still keeps the unknown start's policy", fake.policies.has(policy));
  // The operator sees in Browser Use that the run from that start ended.
  orphan.active = false;
  for (const run of fake.runs.values()) if (run.sessionId === orphan.sessionId) run.status = "cancelled";
  const third = startServer(keyFile, { maxSessions: 1, extra: ["--release-start", id!] });
  await until("the released server to register", () => third.out().includes(`serving ${endpoint}`));
  const admitted = await call(alice, "run", { task: "after the release" });
  check("serve started with --release-start drops that start and admits a session again",
    third.out().includes(`released run start ${id}`) && admitted.reply.ok, { reply: admitted.reply, out: third.out().slice(-300) });
  if (admitted.reply.ok) await call(alice, "close", { sessionId: data(admitted).sessionId });
  third.child.kill("SIGTERM");
  check("the released server exits 0", (await exited(third.child)) === 0);
  fake.policies.delete(policy);
}

try {
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await wait(20);
  await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  mkdirSync(join(root, ".cotal"), { recursive: true, mode: 0o700 });
  saveSpaceAuth(authDir(root), auth);
  recordMesh({ space, server: servers, root, mode: "auth", origin: "up", ts: new Date().toISOString() });
  await keyFileRefusedBeforeAnyRequest();
  const started = startServer(keyFile);
  server = started.child;
  await until("the server to register", () => started.out().includes(`serving ${endpoint}`));
  const [alice, bob, watcher] = [await caller("alice", DRIVE_CAPABILITY, auth), await caller("bob", DRIVE_CAPABILITY, auth), await caller("watcher", WATCH_CAPABILITY, auth)];
  await drive(alice, bob, watcher);
  await leaseAndLimit(alice, bob, started.out);
  const stops = fake.stops.length;
  server.kill("SIGTERM");
  const code = await exited(server);
  check("SIGTERM stops both open browsers (2 of 2) and exits 0", code === 0 && fake.stops.length === stops + 2 && started.out().includes("shutdown closed 2 session(s) and stopped 2 browser(s)"), { code, stops: fake.stops.length - stops });
  await restartGate(alice);
  check("no browser the stand-in started is still running", [...fake.browsers.values()].every((b) => !b.active));
  check("the key never appeared in the server's output", !started.out().includes(KEY));
  check("every request reached the stand-in with the key", fake.badKey === 0, fake.badKey);
} finally {
  if (server && server.exitCode === null) server.kill("SIGKILL");
  for (const ep of callers) await ep.stop().catch(() => {});
  await fake.close();
  await killAndAwaitExit(broker);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
  rmSync(home, { recursive: true, force: true });
}
finish();
