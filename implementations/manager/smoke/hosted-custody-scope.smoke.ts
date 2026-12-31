/**
 * A hosted Manager starts a seat under a custodian in a systemd user scope of its own
 * (`implementations/manager/smoke/hosted-custody-scope.smoke.ts`).
 *
 * It runs only in a systemd user unit on a disposable hosted runner. A real broker, auth service,
 * delivery daemon and one hosted Manager run in this process, with one Pi seat on a local mock
 * model. The suite launches the seat, reads where it runs, and ends it through the Manager's own
 * stop with its seats. It sends no signal itself and plants no record.
 *
 * Lines:
 *  - control: this process runs in a unit of this login's user service manager;
 *  - control: the custody root makes the seat's socket path 108 bytes, so the seat is carried at the limit;
 *  - the Pi seat runs and reads idle on the mesh;
 *  - the seat's parent is not this process, and has a custody reference;
 *  - the seat's scope unit `cotal-seat-<lifecycle>-<seat id>.scope` is active, and the custodian runs in its
 *    control group, which is not this process's;
 *  - status custody reads custodied, and the seats listing names no seat of this Manager;
 *  - after the Manager's stop with its seats, the seat process is gone and its scope is no longer listed;
 *  - the login lists as many `cotal-seat-*` units after the run as before it.
 * A line after a failed one it depends on is NOT REACHED, which fails the suite.
 *
 * systemctl is read from /usr/bin or /bin, never through PATH. Processes are read by the pids the Manager
 * reports, with their start tokens; nothing is signalled by this suite.
 */
import { createRequire } from "node:module";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  invokeCommand, issuedUserCaller, mintCreds, mintLifecycleUid, newIdentity, resolveService, setupSpaceStreams, standaloneConnectOpts,
  type AgentHandle, type Presence,
} from "@cotal-ai/core";
import { MAX_SOCKET_PATH, processStartToken, processStatFields, seatId, socketPath } from "@cotal-ai/seat";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { seatsOutsideCustodyLines } from "@cotal-ai/workspace/control";
import "../../../extensions/pi/dist/index.js";
import * as authPkg from "../../auth/dist/index.js";
import { startHostedAuthFixture } from "../../auth/smoke/_hosted-auth-fixture.js";
import { nativeRemoteManager } from "./_native-remote-manager.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const piBinDir = process.env.COTAL_SMOKE_PI_BIN_DIR ?? join(repoRoot, "extensions", "pi", "node_modules", ".bin");
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_SKIP_ASSIST = "1";
process.env.COTAL_NO_UPDATE_CHECK = "1";
process.argv[1] = join(repoRoot, "bin", "dist", "cotal.js");
process.execArgv = [];

const LINES = [
  "control: this process runs in a unit of this login's user service manager",
  "control: the custody root makes the seat's socket path 108 bytes, the longest a Unix socket holds",
  "the Pi seat runs and reads idle on the mesh",
  "the seat's parent is not this process, and has a custody reference",
  "the seat's scope unit is active, and the custodian runs in its control group, which is not this process's",
  "status custody reads custodied, and the seats listing names no seat of this Manager",
  "after the Manager's stop with its seats, the seat process is gone and its scope is no longer listed",
  "the login lists as many cotal-seat units after the run as before it",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, boolean | number | string | null>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(fn: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) { if (fn()) return true; await wait(150); }
  return fn();
}

const readCgroup = (pid: number | "self"): string | undefined =>
  readFileSync(`/proc/${pid}/cgroup`, "utf8").split("\n").find((row) => row.startsWith("0::"))?.slice(3);
const cgroupOf = (pid: number): string | undefined => {
  try { return readCgroup(pid); }
  catch { return undefined; }
};
const systemctl = ["/usr/bin/systemctl", "/bin/systemctl"].find((path) => existsSync(path));
const busEnv = { PATH: "/usr/bin:/bin", ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
const userctl = (args: string[]) => systemctl
  ? spawnSync(systemctl, ["--user", ...args], { env: busEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 })
  : undefined;
const seatUnits = (): string[] | undefined => {
  const listed = userctl(["list-units", "--all", "--no-legend", "--plain", "cotal-seat-*"]);
  return listed?.status === 0 ? listed.stdout.split("\n").map((row) => row.trim().split(/\s+/)[0] ?? "").filter(Boolean) : undefined;
};
const unitProperty = (unit: string, property: string): string | undefined => {
  const shown = userctl(["show", `--property=${property}`, "--value", unit]);
  return shown?.status === 0 ? shown.stdout.trim() : undefined;
};

const own = readCgroup("self");
if (own === undefined || !/^\/[^\r\n]*$/.test(own)) throw new Error("hosted-custody-scope: no valid unified cgroup in /proc/self/cgroup");
const inUserUnit = /\/user@\d+\.service\//.test(own) && /\.(scope|service)$/.test(own);
// A failed user-manager query stays a failure even outside a unit.
const unitsBefore = seatUnits();
if (unitsBefore === undefined || !busEnv.XDG_RUNTIME_DIR) {
  console.log(`REFUSED no user service manager answers here {"inUserUnit":${inUserUnit},"listed":${unitsBefore !== undefined}}`);
  process.exit(1);
}
if (!inUserUnit) {
  if (/\/user@\d+\.service\/.*\.(scope|service)\//.test(own))
    throw new Error("hosted-custody-scope: expected to run directly in a systemd user service unit");
  skipSuite("smoke:manager-hosted-custody-scope:live: not run, this process is outside a systemd user service unit");
}
grade(LINES[0], true, { inUserUnit });

const scratch = mkdtempSync(join(tmpdir(), "cotal-hosted-custody-scope-"));
const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, COTAL_HOME: process.env.COTAL_HOME, PATH: process.env.PATH, COTAL_SEAT_ROOT: process.env.COTAL_SEAT_ROOT };
// A custody root that makes `<root>/<32 hex>/seat.sock` the longest path a Unix socket holds: 43 bytes follow the root.
const seatRoot = join(scratch, "s".repeat(Math.max(1, MAX_SOCKET_PATH - 43 - Buffer.byteLength(scratch) - 1)));
const home = join(scratch, "home"), config = join(scratch, "config"), cotalHome = join(scratch, "cotal-home");
for (const dir of [home, config, cotalHome, seatRoot]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, COTAL_HOME: cotalHome, COTAL_SEAT_ROOT: seatRoot });
process.env.PATH = [piBinDir, saved.PATH ?? ""].join(delimiter);
const socketBytes = Buffer.byteLength(socketPath(seatRoot, seatId()));
console.log(`socketBytes ${socketBytes}`);
grade(LINES[1], socketBytes === MAX_SOCKET_PATH, { socketBytes, limit: MAX_SOCKET_PATH });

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
const jwk = { ...(await exportJWK(pair.publicKey)), kid: "hosted-custody-scope-idp", alg: "EdDSA", use: "sig" };
const idp = createServer((q, s) => {
  if (q.url !== "/api/auth/jwks") { s.writeHead(404).end(); return; }
  s.setHeader("content-type", "application/json");
  s.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;

const fx = await startHostedAuthFixture("hosted-custody-scope", 1);
const acc = fx.accounts[0]!;
const name = "scope_seat";
let authService: Awaited<ReturnType<typeof authPkg.startAuthService>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let ctlMgr: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let mgr: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let mgrStopped = false;
let callerNc: NatsConnection | undefined;
let fatal = false;
type Held = { handle: AgentHandle & { reference?: { kind: string; id: string } }; lifecycleUid: string };

try {
  if (graded.get(LINES[1]) !== true) throw Object.assign(new Error("precondition"), { code: "NOT_REACHED" });
  writeFileSync(join(acc.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });
  const userRoot = realpathSync(mkdtempSync(join(scratch, "ws-user-")));
  const controlRoot = realpathSync(mkdtempSync(join(scratch, "ws-ctl-")));
  mkdirSync(join(userRoot, ".cotal", "agents"), { recursive: true });
  writeFileSync(join(userRoot, ".cotal", "agents", `${name}.md`),
    `---\nname: ${name}\nmodel: mock/gpt-6.2-sol\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nYou are ${name}. Reply concisely.\n`);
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
  ctlMgr = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: controlRoot, exchangeUrl: service.publicUrl!, execution: "none", call: controlCall });
  mgr = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: userRoot, exchangeUrl: service.publicUrl!, execution: "runtime", hostedCustody: true, call: humanCall });
  Object.assign(mgr.remote, remoteAuthority.remotePresenceKeeperAuthority({ state: mgr.state, owner: mgr.owner, call: humanCall, maintain: humanCall }));
  const m = mgr;
  const agents = () => (m.manager as unknown as { agents: Map<string, Held> }).agents;

  const res = await fetch(`${service.publicUrl}/exchange`, { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ idpToken, actor: "launcher", view: "manager-caller", managerInstanceId: m.state.instanceId }) });
  const launcherToken = (await res.json() as { token: string }).token;
  const ncOpts = standaloneConnectOpts({ bearer: launcherToken, sentinelCreds: acc.sentinelCreds, tls: false });
  callerNc = await connect({ servers: fx.servers, ...ncOpts });
  const epCaller = await issuedUserCaller(callerNc, acc.space, String(ncOpts.name), { owner, actor: "launcher", uid: (decodeJwt(launcherToken) as any).act.lifecycleUid });
  const svc = await resolveService(callerNc, acc.space, "manager", epCaller, { instanceId: m.state.instanceId });

  const spawned = await invokeCommand(callerNc, acc.space, svc, "spawn", { name, agent: "pi", model: "mock/gpt-6.2-sol", events: false }, { deadlineMs: 30_000 });
  const idle = spawned.reply.ok === true && await until(() => agents().get(name)?.handle.status() === "running" &&
    m.manager["ep"].getRoster().some((p: Presence) => p.card.name === name && p.status === "idle"), 30_000);
  grade(LINES[2], idle, { spawned: spawned.reply.ok === true, idle });

  if (idle) {
    const held = agents().get(name)!;
    const pid = held.handle.pid;
    const start = pid === undefined ? undefined : processStartToken(pid);
    const parent = pid === undefined ? undefined : Number(processStatFields(pid)?.[1]);
    const reference = held.handle.reference;
    grade(LINES[3], reference !== undefined && parent !== undefined && parent > 1 && parent !== process.pid, { reference: reference !== undefined, parentIsManager: parent === process.pid });

    const unit = reference ? `cotal-seat-${held.lifecycleUid}-${reference.id}.scope` : undefined;
    const active = unit ? unitProperty(unit, "ActiveState") : undefined;
    const group = unit ? unitProperty(unit, "ControlGroup") : undefined;
    const custodianGroup = parent !== undefined ? cgroupOf(parent) : undefined;
    if (graded.get(LINES[3]) === true)
      grade(LINES[4], active === "active" && group !== undefined && group === custodianGroup && custodianGroup !== own,
        { active: active ?? null, sameGroup: group !== undefined && group === custodianGroup, ownGroup: custodianGroup === own });

    const status = (m.manager as unknown as { managerStatusData(owner: undefined): { custody: string; stopImpact: unknown } }).managerStatusData(undefined);
    const outside = seatsOutsideCustodyLines([{ space: acc.space, status }]);
    grade(LINES[5], status.custody === "custodied" && outside.length === 0, { custody: status.custody, outside: outside.length });

    await m.manager.stop({ withAgents: true });
    mgrStopped = true;
    const gone = pid === undefined || start === undefined ? false : await until(() => processStartToken(pid) !== start, 15_000);
    const listed = unit !== undefined && (await until(() => !(seatUnits() ?? [unit]).includes(unit), 15_000) ? false : true);
    grade(LINES[6], gone && !listed, { gone, listed });
  }
} catch (error) {
  if ((error as { code?: unknown } | undefined)?.code !== "NOT_REACHED") {
    fatal = true;
    console.log(`FATAL ${error instanceof Error ? error.name : "error"}`);
  }
} finally {
  await callerNc?.drain().catch(() => callerNc?.close());
  if (!mgrStopped) await mgr?.manager.stop({ withAgents: true }).catch(() => {});
  await ctlMgr?.manager.stop({ withAgents: true }).catch(() => {});
  await authService?.close().catch(() => {});
  await delivery?.stop().catch(() => {});
  await fx.close().catch(() => {});
  await new Promise<void>((r) => idp.close(() => r()));
  await model.close().catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}

const unitsAfter = seatUnits();
grade(LINES[7], unitsAfter !== undefined && unitsAfter.length === unitsBefore.length, { before: unitsBefore.length, after: unitsAfter?.length ?? null });

let passed = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const ok = graded.get(line);
  if (ok === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
  else if (ok) passed++;
  else failed++;
}
console.log(`hosted-custody-scope: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exit(failed === 0 && notReached === 0 && !fatal ? 0 : 1);
