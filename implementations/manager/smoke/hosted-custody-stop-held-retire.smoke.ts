/**
 * A held seat a person ended is retired by the next start of the Manager that released it, and one that only outlived a
 * sleep is taken back
 * (`implementations/manager/smoke/hosted-custody-stop-held-retire.smoke.ts`).
 *
 * `cotal manager seats --stop-held` ends a held seat's process and leaves its secrets and its authority for
 * the next start of the Manager that released it. This suite proves that start retires them. A real broker,
 * auth service, delivery daemon and two hosted Managers on one root run one after the other in this
 * process, with three Pi seats on a local mock model. The first Manager spawns the seats under custodians and
 * ends through its own default stop, which leaves them held. The published binary then ends the first held
 * seat. On the second one the suite writes the stop note that a sleep leaves behind when it does not complete,
 * and on the third one the note of a person's stop after such a sleep, through the function a Manager uses.
 * The second Manager starts on the same root.
 *
 * It runs only where a user service manager answers on this login, since only there is a seat custodied,
 * and refuses to start otherwise. It starts real `cotal-seat-*` scopes, so it needs a machine to itself:
 * the unit-count guard compares the login's units before and after.
 *
 * Lines:
 *  - R0 control: a user service manager answers, and the seats run under a custodian with a custody reference;
 *  - R1 after the first Manager's default stop, --stop-held ends the held seat, its process is gone, and the census lists it as ended;
 *  - R2 control: until the next start, the lifecycle is not retired and the seat's actor token file remains;
 *  - R3 the next start of that Manager retires the lifecycle at the auth service, removes the actor token
 *    and sentinel credential files and the seat record and released reference, and the census no longer lists the seat;
 *  - R4 the same start takes back the seat whose note names a sleep: the same program still runs a while later under the
 *    same lifecycle, its note says that it runs, and nothing retires it;
 *  - R5 that Manager retires the third seat: its custodian ends the program, and its files and records are gone;
 *  - G  guard: the login lists as many `cotal-seat-*` units after the run as before it.
 * A line after one it depends on that did not pass is NOT REACHED, which fails the suite.
 *
 * systemctl is read from /usr/bin or /bin, never through PATH. Processes are read by the pids the Manager
 * reports, with their start tokens; the suite sends no signal and plants no file but that note. In its last step, after
 * every Manager it started has stopped, it asks the user service manager to stop a `cotal-seat-*` unit only
 * when that unit is one it recorded by its exact name and is still listed, and it prints how many it stopped.
 */
import { createRequire } from "node:module";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  invokeCommand, issuedUserCaller, mintCreds, mintLifecycleUid, newIdentity, resolveService, setupSpaceStreams, standaloneConnectOpts,
  type AgentHandle, type Presence,
} from "@cotal-ai/core";
import { drainSeats, processStartToken } from "@cotal-ai/seat";
import { smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import "../../../extensions/pi/dist/index.js";
import * as authPkg from "../../auth/dist/index.js";
import { openLifecycleRegistry, readLifecycleHeadForOperation } from "../../auth/src/lifecycle-registry.js";
import { startHostedAuthFixture } from "../../auth/smoke/_hosted-auth-fixture.js";
import { nativeRemoteManager } from "./_native-remote-manager.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { readReleasedSeatReference, seatRecordPath } from "../src/resume.js";
import { matchingSeatEnding, requestStop } from "../src/seat-ending.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const bin = join(repoRoot, "bin", "dist", "cotal.js");
const piBinDir = process.env.COTAL_SMOKE_PI_BIN_DIR ?? join(repoRoot, "extensions", "pi", "node_modules", ".bin");
process.env.COTAL_SKIP_ASSIST = "1";
process.env.COTAL_NO_UPDATE_CHECK = "1";
process.argv[1] = bin;
process.execArgv = [];

const LINES = [
  "R0 control: a user service manager answers, and the seats run under a custodian with a custody reference",
  "R1 after the first Manager's default stop, --stop-held ends the held seat, its process is gone, and the census lists it as ended",
  "R2 control: until the next start, the lifecycle is not retired and the seat's actor token file remains",
  "R3 the next start of that Manager retires the lifecycle, removes the actor token and sentinel credential files, the seat record and released reference, and the census no longer lists the seat",
  "R4 the same start takes back the seat whose note names a sleep, with the same program and lifecycle, and nothing retires it",
  "R5 that Manager retires the seat that a person stopped after such a sleep, and its program, files and records are gone",
  "G guard: the login lists as many cotal-seat units after the run as before it",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, boolean | number | string | null>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const passed = (line: Line) => graded.get(line) === true;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(fn: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (await fn()) return true; await wait(250); }
  return fn();
}

const systemctl = ["/usr/bin/systemctl", "/bin/systemctl"].find((path) => existsSync(path));
const busEnv = { PATH: "/usr/bin:/bin", ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
const userctl = (args: string[]) => systemctl && busEnv.XDG_RUNTIME_DIR
  ? spawnSync(systemctl, ["--user", ...args], { env: busEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 })
  : undefined;
const seatUnits = (): string[] | undefined => {
  const listed = userctl(["list-units", "--all", "--no-legend", "--plain", "cotal-seat-*"]);
  return listed?.status === 0 ? listed.stdout.split("\n").map((row) => row.trim().split(/\s+/)[0] ?? "").filter(Boolean) : undefined;
};
const unitsBefore = seatUnits();
if (unitsBefore === undefined) {
  console.log("REFUSED no user service manager answers here");
  process.exit(1);
}
/** Units this run recorded by exact name, for the last step only. */
const recordedUnits = new Set<string>();

const scratch = mkdtempSync(join(tmpdir(), "cotal-stop-held-retire-"));
const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, COTAL_HOME: process.env.COTAL_HOME, PATH: process.env.PATH, COTAL_SEAT_ROOT: process.env.COTAL_SEAT_ROOT };
const home = join(scratch, "home"), config = join(scratch, "config"), cotalHome = join(scratch, "cotal-home"), seatRoot = join(scratch, "seats");
for (const dir of [home, config, cotalHome, seatRoot]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, COTAL_HOME: cotalHome, COTAL_SEAT_ROOT: seatRoot });
process.env.PATH = [piBinDir, saved.PATH ?? ""].join(delimiter);

async function startMockModel(): Promise<{ url: string; close(): Promise<void> }> {
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    req.resume();
    req.on("end", () => {
      const path = (req.url ?? "").replace(/\?.*$/, "");
      if (req.method === "GET" && path.endsWith("/models")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ object: "list", data: [{ id: "gpt-6.2-sol", object: "model", owned_by: "mock", created: 0 }] }));
        return;
      }
      if (req.method !== "POST" || !path.endsWith("/chat/completions")) { res.writeHead(404).end(); return; }
      const base = { id: `chatcmpl_${Date.now()}`, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "gpt-6.2-sol" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ack" }, finish_reason: null }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`, close: () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }) };
}

const model = await startMockModel();
const piAgentDir = join(home, ".pi", "agent");
mkdirSync(piAgentDir, { recursive: true, mode: 0o700 });
writeFileSync(join(piAgentDir, "settings.json"), JSON.stringify({ defaultProjectTrust: "always", compaction: { enabled: false }, retry: { enabled: false } }));
writeFileSync(join(piAgentDir, "models.json"), JSON.stringify({ providers: { mock: { baseUrl: model.url, api: "openai-completions", apiKey: "mock-key",
  compat: { supportsDeveloperRole: false }, models: [{ id: "gpt-6.2-sol", reasoning: true, input: ["text"] }] } } }));

const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
const pair = await generateKeyPair("EdDSA", { extractable: true });
const jwk = { ...(await exportJWK(pair.publicKey)), kid: "stop-held-retire-idp", alg: "EdDSA", use: "sig" };
const idp = createServer((q, s) => {
  if (q.url !== "/api/auth/jwks") { s.writeHead(404).end(); return; }
  s.setHeader("content-type", "application/json");
  s.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;

const fx = await startHostedAuthFixture("stop-held-retire", 1);
const acc = fx.accounts[0]!;
const name = "ended_seat", kept = "kept_seat", stopped = "stopped_seat";
let authService: Awaited<ReturnType<typeof authPkg.startAuthService>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let ctlMgr: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let first: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let second: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let firstStopped = false;
let callerNc: NatsConnection | undefined;
let observerNc: NatsConnection | undefined;
let fatal = false;
type Held = { id: string; lifecycleUid: string; secretPaths?: { actorToken?: string; sentinelCreds?: string };
  handle: AgentHandle & { reference?: { kind: string; id: string } } };
const agentsOf = (m: { manager: unknown }) => (m.manager as unknown as { agents: Map<string, Held> }).agents;

try {
  writeFileSync(join(acc.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });
  const userRoot = realpathSync(mkdtempSync(join(scratch, "ws-user-")));
  const controlRoot = realpathSync(mkdtempSync(join(scratch, "ws-ctl-")));
  mkdirSync(join(userRoot, ".cotal", "agents"), { recursive: true });
  for (const who of [name, kept, stopped]) writeFileSync(join(userRoot, ".cotal", "agents", `${who}.md`),
    `---\nname: ${who}\nmodel: mock/gpt-6.2-sol\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nYou are ${who}. Reply concisely.\n`);
  const ownerSecret = (await authPkg.loadOwnerSecret(acc.store, acc.space))!;
  const owner = authPkg.deriveOwnerForIdpSubject(ownerSecret, origin, "owner");
  authPkg.grantActor(acc.stateDir, { owner, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise"], allowSubscribe: ["general"], allowPublish: ["general"] });
  authPkg.grantActor(acc.stateDir, { owner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"] });
  const idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject("owner").setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);
  const remoteAuthority = await import("../src/remote-authority.js");
  const controlState = remoteAuthority.loadOrCreateRemoteManagerIdentity(controlRoot, acc.space);
  const assignment = { v: 1 as const, space: acc.space, accountPublicKey: acc.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };

  await setupSpaceStreams({ space: acc.space, servers: fx.servers, creds: await mintCreds(acc.auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space: acc.space, servers: fx.servers, auth: acc.auth, reloadStoreIdentity: acc.store.identity });
  authService = await authPkg.startAuthService({
    context: { accountPublicKey: acc.accountPublicKey, lifecycleUid: mintLifecycleUid() },
    space: acc.space, servers: fx.servers, stateDir: acc.stateDir, store: acc.store, storeIdentity: acc.store.identity,
    publicFace: { port: 0, trustedProxy: false },
    platformControl: { observeAssignment: async () => assignment },
  });
  authPkg.saveAuthServiceInfo(acc.stateDir, { url: authService.url, cap: authService.cap, pid: process.pid });
  const service = authService;
  const humanCall = async (request: any) => {
    const res = await fetch(`${service.publicUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }) });
    const body = await res.json() as any;
    if (!res.ok) throw new Error(`authority refused ${request.kind}`);
    return body;
  };
  const controlCall = (request: any) =>
    service.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: acc.space, accountPublicKey: acc.accountPublicKey, assignmentRevision: 1, request });
  const hosted = async () => {
    const m = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: userRoot, exchangeUrl: service.publicUrl!, execution: "runtime", hostedCustody: true, call: humanCall });
    Object.assign(m.remote, remoteAuthority.remotePresenceKeeperAuthority({ state: m.state, owner: m.owner, call: humanCall, maintain: humanCall }));
    return m;
  };
  ctlMgr = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: controlRoot, exchangeUrl: service.publicUrl!, execution: "none", call: controlCall });
  first = await hosted();
  const m1 = first;

  const res = await fetch(`${service.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ idpToken, actor: "launcher", view: "manager-caller", managerInstanceId: m1.state.instanceId }) });
  const launcherToken = (await res.json() as { token: string }).token;
  const ncOpts = standaloneConnectOpts({ bearer: launcherToken, sentinelCreds: acc.sentinelCreds, tls: false });
  callerNc = await connect({ servers: fx.servers, ...ncOpts });
  const epCaller = await issuedUserCaller(callerNc, acc.space, String(ncOpts.name), { owner, actor: "launcher", uid: (decodeJwt(launcherToken) as any).act.lifecycleUid });
  const svc = await resolveService(callerNc, acc.space, "manager", epCaller, { instanceId: m1.state.instanceId });
  observerNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: await mintCreds(acc.auth, newIdentity(), "provisioner"), tls: false }), maxReconnectAttempts: 0 });
  const registry = await openLifecycleRegistry(observerNc, acc.space);
  const lifecycleState = async (who = name) => (await readLifecycleHeadForOperation(registry, owner, who))?.mapping.state;

  const spawn = async (who: string) => (await invokeCommand(callerNc!, acc.space, svc, "spawn", { name: who, agent: "pi", model: "mock/gpt-6.2-sol", events: false }, { deadlineMs: 30_000 })).reply.ok === true &&
    await until(() => agentsOf(m1).get(who)?.handle.status() === "running" &&
      m1.manager["ep"].getRoster().some((p: Presence) => p.card.name === who && p.status === "idle"), 30_000);
  const idle = await spawn(name) && await spawn(kept) && await spawn(stopped);
  const held = agentsOf(m1).get(name), outlived = agentsOf(m1).get(kept), asked = agentsOf(m1).get(stopped);
  const reference = held?.handle.reference, keptReference = outlived?.handle.reference, askedReference = asked?.handle.reference;
  grade(LINES[0], idle && reference !== undefined && keptReference !== undefined && askedReference !== undefined, { idle, reference: reference !== undefined, keptReference: keptReference !== undefined, askedReference: askedReference !== undefined });
  if (!passed(LINES[0])) throw Object.assign(new Error("precondition"), { code: "NOT_REACHED" });
  const pid = held!.handle.pid!, start = processStartToken(pid);
  const lifecycleUid = held!.lifecycleUid;
  const actorToken = held!.secretPaths?.actorToken, sentinel = held!.secretPaths?.sentinelCreds;
  const keptPid = outlived!.handle.pid!, keptStart = processStartToken(keptPid), keptLifecycle = outlived!.lifecycleUid;
  recordedUnits.add(`cotal-seat-${lifecycleUid}-${reference!.id}.scope`);
  recordedUnits.add(`cotal-seat-${keptLifecycle}-${keptReference!.id}.scope`);
  const askedPid = asked!.handle.pid!, askedStart = processStartToken(askedPid), askedLifecycle = asked!.lifecycleUid, askedPaths = asked!.secretPaths;
  recordedUnits.add(`cotal-seat-${askedLifecycle}-${askedReference!.id}.scope`);

  await m1.manager.stop();
  firstStopped = true;
  const ended = spawnSync(process.execPath, [bin, "manager", "seats", "--stop-held", reference!.id, "--yes", "--json"], { env: smokeTelemetryEnv(process.env), encoding: "utf8", timeout: 30_000 });
  const gone = start !== undefined && await until(() => processStartToken(pid) !== start, 15_000);
  // The census keeps the ended seat until its Manager's next start retires it.
  const listedEnded = await until(async () => (await drainSeats(seatRoot)).some((e) => e.id === reference!.id && (e.state as string) === "ended"), 10_000);
  grade(LINES[1], ended.status === 0 && gone && listedEnded, { status: ended.status, gone, listedEnded });
  if (!passed(LINES[1])) throw Object.assign(new Error("precondition"), { code: "NOT_REACHED" });

  const before = await lifecycleState();
  const tokenKept = actorToken !== undefined && existsSync(actorToken);
  grade(LINES[2], before !== undefined && before !== "retired" && tokenKept, { lifecycle: before ?? null, tokenKept });
  if (!passed(LINES[2])) throw Object.assign(new Error("precondition"), { code: "NOT_REACHED" });

  const keptNote = () => matchingSeatEnding(userRoot, acc.space, kept, m1.state.instanceId, keptLifecycle);
  const noted = requestStop(keptNote()?.target, "sleep").confirmed && keptNote()?.row.cause === "sleep";
  const askedNote = () => matchingSeatEnding(userRoot, acc.space, stopped, m1.state.instanceId, askedLifecycle);
  const askedNoted = requestStop(askedNote()?.target, "sleep").confirmed && requestStop(askedNote()?.target, "stopped-requested").confirmed && askedNote()?.row.cause === "stopped-requested";
  const askedAlive = askedStart !== undefined && processStartToken(askedPid) === askedStart;

  second = await hosted();
  const m2 = second;
  const retired = await until(async () => (await lifecycleState()) === "retired", 60_000);
  const filesGone = await until(() => (actorToken === undefined || !existsSync(actorToken)) && (sentinel === undefined || !existsSync(sentinel)), 30_000);
  const recordsGone = await until(() => !existsSync(seatRecordPath(userRoot, acc.space, name)) && readReleasedSeatReference(userRoot, acc.space, name) === undefined, 30_000);
  const censusGone = await until(async () => !(await drainSeats(seatRoot)).some((e) => e.id === reference!.id), 30_000);
  grade(LINES[3], retired && filesGone && recordsGone && censusGone, { retired, lifecycle: (await lifecycleState()) ?? null, filesGone, recordsGone, censusGone });

  const takenBack = await until(() => agentsOf(m2).get(kept)?.handle.status() === "running", 30_000);
  // A custodian that ends the program does it within its grace of three seconds.
  await wait(5_000);
  const alive = keptStart !== undefined && processStartToken(keptPid) === keptStart, back = agentsOf(m2).get(kept);
  const keptState = await lifecycleState(kept);
  grade(LINES[4], noted && takenBack && alive && back?.lifecycleUid === keptLifecycle && back.handle.pid === keptPid && keptNote()?.row.state === "running" && keptState !== undefined && keptState !== "retired",
    { noted, takenBack, alive, sameLifecycle: back?.lifecycleUid === keptLifecycle, note: keptNote()?.row.state ?? null, lifecycle: keptState ?? null });

  const askedRetired = await until(async () => (await lifecycleState(stopped)) === "retired", 60_000);
  const askedGone = await until(() => processStartToken(askedPid) !== askedStart, 10_000);
  const askedClean = await until(() => ![askedPaths?.actorToken, askedPaths?.sentinelCreds].some((path) => path !== undefined && existsSync(path)) &&
    !existsSync(seatRecordPath(userRoot, acc.space, stopped)) && readReleasedSeatReference(userRoot, acc.space, stopped) === undefined, 30_000);
  grade(LINES[5], askedNoted && askedAlive && askedRetired && askedGone && askedClean && !agentsOf(m2).has(stopped),
    { noted: askedNoted, aliveBefore: askedAlive, retired: askedRetired, gone: askedGone, clean: askedClean, adopted: agentsOf(m2).has(stopped) });
} catch (error) {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code !== "NOT_REACHED") {
    fatal = true;
    console.log(`FATAL ${error instanceof Error ? error.name : "error"} code=${typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : "none"}`);
  }
} finally {
  await callerNc?.drain().catch(() => callerNc?.close());
  await observerNc?.drain().catch(() => observerNc?.close());
  await second?.manager.stop({ withAgents: true }).catch(() => {});
  if (first && !firstStopped) await first.manager.stop({ withAgents: true }).catch(() => {});
  await ctlMgr?.manager.stop({ withAgents: true }).catch(() => {});
  await authService?.close().catch(() => {});
  await delivery?.stop().catch(() => {});
  await fx.close().catch(() => {});
  await new Promise<void>((r) => idp.close(() => r()));
  await model.close().catch(() => {});
  // Last step: a unit this run recorded by exact name that is still listed is stopped through the user
  // service manager. Nothing else is touched.
  let unitsStopped = 0;
  for (const unit of recordedUnits) {
    if (!(seatUnits() ?? []).includes(unit)) continue;
    if (userctl(["stop", unit])?.status === 0) unitsStopped++;
  }
  console.log(`INFO cotal-seat units this run stopped by exact name after every Manager stopped: ${unitsStopped}`);
  rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}

const unitsAfter = seatUnits();
grade(LINES[6], unitsAfter !== undefined && unitsAfter.length === unitsBefore.length, { before: unitsBefore.length, after: unitsAfter?.length ?? null });

let ok = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const value = graded.get(line);
  if (value === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
  else if (value) ok++;
  else failed++;
}
console.log(`hosted-custody-stop-held-retire: ${ok} passed, ${failed} failed, ${notReached} not reached`);
process.exit(failed === 0 && notReached === 0 && !fatal ? 0 : 1);
