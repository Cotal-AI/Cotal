/**
 * A hosted Manager whose custody root makes a seat's socket path too long for a Unix socket still starts
 * the seat (`implementations/manager/smoke/hosted-custody-long-home.smoke.ts`).
 *
 * The custodian's socket lives at `<custody root>/<seat id>/seat.sock`, and a Unix socket path holds at most
 * 108 bytes. A home deep enough pushes that path over the limit. Such a seat must start as it did before
 * hosted custody existed, in the Manager's process, and be listed as outside custody.
 *
 * The case arises only where a user service manager answers, since without one every seat already starts in
 * the Manager's process. So this suite keeps the login's bus environment. It starts no scope: the launch is
 * refused, or routed in-process, before systemd-run would be called. A guard counts the `cotal-seat-*`
 * units before and after, and the suite stops none.
 *
 * Lines:
 *  - L0 control: a user service manager answers on this login;
 *  - L1 control: the custody root makes the seat's socket path 109 bytes, one past the 108-byte limit;
 *  - L2 the Pi seat starts and reads idle on the mesh, and its spawn goal commits no failure. The spawn reply is
 *    only the acceptance, so the suite reads the goal's terminal and prints whether it carries the
 *    socket path refusal;
 *  - L3 the seat runs in the Manager's process with no custody reference, counted as not carried for its
 *    socket path;
 *  - L4 the seats listing names the seat as not held by a custodian;
 *  - G  guard: the login lists as many `cotal-seat-*` units after the run as before it;
 *  - B  a socket bound at a 108-byte path in this suite's scratch creates that exact file and accepts a client
 *    connecting by it, so a runtime that cannot use the limit the routing assumes turns this suite red.
 * Without a user service manager, L0 fails and every line but B is NOT REACHED.
 * A line after one it depends on that did not pass is NOT REACHED, which fails the suite.
 *
 * systemctl is read from /usr/bin or /bin, never through PATH. The suite sends no signal and plants no file.
 */
import { createRequire } from "node:module";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, createServer as createSocketServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  invokeCommand, issuedUserCaller, mintCreds, mintLifecycleUid, newIdentity, resolveService, setupSpaceStreams, standaloneConnectOpts,
  type AgentHandle, type Presence,
} from "@cotal-ai/core";
import { MAX_SOCKET_PATH, processStatFields, seatId, socketPath } from "@cotal-ai/seat";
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
  "L0 control: a user service manager answers on this login",
  "L1 control: the custody root makes the seat's socket path 109 bytes, one past the limit",
  "L2 the Pi seat starts and reads idle on the mesh, and its spawn goal commits no failure",
  "L3 the seat runs in the Manager's process with no custody reference, counted as not carried for its socket path",
  "L4 the seats listing names the seat as not held by a custodian",
  "G guard: the login lists as many cotal-seat units after the run as before it",
  "B a 108-byte socket path in this suite's scratch binds, the exact file appears, and a client connects by it",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const grade = (line: Line, ok: boolean, facts: Record<string, boolean | number | string | null>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const passed = (line: Line) => graded.get(line) === true;
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
/** An error message reduced to lower-case words, at most twelve: no path, id or token survives it. */
const words = (text: string) => text.toLowerCase().replace(/[^a-z ]+/g, " ").split(" ").filter(Boolean).slice(0, 12).join(" ");

const systemctl = ["/usr/bin/systemctl", "/bin/systemctl"].find((path) => existsSync(path));
const busEnv = { PATH: "/usr/bin:/bin", ...(process.env.XDG_RUNTIME_DIR ? { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR } : {}),
  ...(process.env.DBUS_SESSION_BUS_ADDRESS ? { DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS } : {}) };
const seatUnits = (): string[] | undefined => {
  if (!systemctl || !busEnv.XDG_RUNTIME_DIR) return undefined;
  const listed = spawnSync(systemctl, ["--user", "list-units", "--all", "--no-legend", "--plain", "cotal-seat-*"], { env: busEnv, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 5000 });
  return listed.status === 0 ? listed.stdout.split("\n").map((row) => row.trim().split(/\s+/)[0] ?? "").filter(Boolean) : undefined;
};
const unitsBefore = seatUnits();
grade(LINES[0], unitsBefore !== undefined, { listed: unitsBefore !== undefined });

const scratch = mkdtempSync(join(tmpdir(), "cotal-hosted-custody-long-home-"));
const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, COTAL_HOME: process.env.COTAL_HOME, PATH: process.env.PATH, COTAL_SEAT_ROOT: process.env.COTAL_SEAT_ROOT };
// A custody root that makes `<root>/<32 hex>/seat.sock` one byte past the limit: 43 bytes follow the root.
const seatRoot = join(scratch, "s".repeat(Math.max(1, MAX_SOCKET_PATH + 1 - 43 - Buffer.byteLength(scratch) - 1)));
const home = join(scratch, "home"), config = join(scratch, "config"), cotalHome = join(scratch, "cotal-home");
for (const dir of [home, config, cotalHome, seatRoot]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, COTAL_HOME: cotalHome, COTAL_SEAT_ROOT: seatRoot });
process.env.PATH = [piBinDir, saved.PATH ?? ""].join(delimiter);
const socketBytes = Buffer.byteLength(socketPath(seatRoot, seatId()));
console.log(`socketBytes ${socketBytes}`);
if (passed(LINES[0])) grade(LINES[1], socketBytes === MAX_SOCKET_PATH + 1, { socketBytes, limit: MAX_SOCKET_PATH });

/** Bind a socket at a `bytes`-long path in `dir`, then connect a client by that path. The length is
 *  checked before binding, so a mis-built path cannot read as the runtime's refusal. */
async function bindsAndConnects(dir: string, bytes: number): Promise<Record<string, boolean | number | string | null>> {
  const path = `${dir}/${"b".repeat(bytes - Buffer.byteLength(dir) - 1)}`;
  if (Buffer.byteLength(path) !== bytes) return { built: Buffer.byteLength(path), listen: null, exact: false, connected: false };
  const server = createSocketServer();
  const listen = await new Promise<string | null>((r) => {
    server.once("error", (e: NodeJS.ErrnoException) => r(e.code ?? "error"));
    server.listen(path, () => r(null));
  });
  const exact = listen === null && existsSync(path);
  const connected = exact && await new Promise<boolean>((r) => {
    const client = createConnection(path);
    client.once("connect", () => { client.destroy(); r(true); });
    client.once("error", () => r(false));
  });
  await new Promise<void>((r) => server.close(() => r()));
  return { built: bytes, listen, exact, connected };
}
const atLimit = await bindsAndConnects(mkdtempSync(join(scratch, "b-")), MAX_SOCKET_PATH);
grade(LINES[6], atLimit.connected === true, atLimit);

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
const jwk = { ...(await exportJWK(pair.publicKey)), kid: "hosted-custody-long-home-idp", alg: "EdDSA", use: "sig" };
const idp = createServer((q, s) => {
  if (q.url !== "/api/auth/jwks") { s.writeHead(404).end(); return; }
  s.setHeader("content-type", "application/json");
  s.end(JSON.stringify({ keys: [jwk] }));
});
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;

const fx = await startHostedAuthFixture("hosted-custody-long-home", 1);
const acc = fx.accounts[0]!;
const name = "long_home_seat";
let authService: Awaited<ReturnType<typeof authPkg.startAuthService>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let ctlMgr: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let mgr: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
let callerNc: NatsConnection | undefined;
let fatal = false;
type Held = { handle: AgentHandle & { reference?: { kind: string; id: string } } };

try {
  if (!passed(LINES[1])) throw Object.assign(new Error("precondition"), { code: "NOT_REACHED" });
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
  // The spawn reply is the goal's acceptance, sent before the launch. A launch that throws after it
  // commits a failed goal terminal, which only `goal-result` reads.
  const goalId = spawned.reply.ok === true ? (spawned.reply.data as { goalId?: unknown }).goalId : undefined;
  const seatIdle = () => agents().get(name)?.handle.status() === "running" &&
    m.manager["ep"].getRoster().some((p: Presence) => p.card.name === name && p.status === "idle");
  let terminal: { state?: unknown; data?: unknown } | undefined;
  let goalRead: string | null = null;
  let idle = false;
  const deadline = Date.now() + 30_000;
  while (spawned.reply.ok === true && Date.now() < deadline) {
    if (seatIdle()) { idle = true; break; }
    if (typeof goalId === "string" && terminal === undefined) {
      try {
        const read = await invokeCommand(callerNc, acc.space, svc, "goal-result", { goalId }, { deadlineMs: 2_000 });
        if (read.reply.ok === true) terminal = (read.reply.data as { result?: { state?: unknown; data?: unknown } }).result;
        else goalRead = "refused";
      } catch (error) { goalRead = error instanceof Error ? error.name : "error"; }
      if (terminal?.state === "failed") break;
    }
    await wait(250);
  }
  const message = spawned.reply.ok === true
    ? String((terminal?.data as { error?: unknown } | undefined)?.error ?? "")
    : String((spawned.reply as { error?: { message?: unknown } }).error?.message ?? "");
  const socketPathRefusal = /seat socket path is \d+ bytes, over the \d+-byte limit/.test(message);
  const refusal = message ? words(message.includes("(") ? message.slice(message.indexOf("(") + 1) : message) : null;
  grade(LINES[2], idle && terminal?.state !== "failed",
    { spawned: spawned.reply.ok === true, idle, terminal: typeof terminal?.state === "string" ? terminal.state : null, goalRead, socketPathRefusal, refusal });

  if (idle) {
    const held = agents().get(name)!;
    const parent = held.handle.pid === undefined ? undefined : Number(processStatFields(held.handle.pid)?.[1]);
    const counts = (m.manager as unknown as { runtime: { notCarried?: () => ReadonlyMap<string, number> } }).runtime.notCarried?.();
    const counted = counts?.get("socket-path-too-long") ?? 0;
    grade(LINES[3], held.handle.reference === undefined && parent === process.pid && counted === 1,
      { reference: held.handle.reference !== undefined, parentIsManager: parent === process.pid, counted });

    const status = (m.manager as unknown as { managerStatusData(owner: undefined): { stopImpact: unknown } }).managerStatusData(undefined);
    const lines = seatsOutsideCustodyLines([{ space: "long-home", status }]);
    grade(LINES[4], lines.includes(`long-home: ${name}: not held by a custodian. The Manager's next stop ends it.`), { lines: lines.length });
  }
} catch (error) {
  const code = (error as { code?: unknown } | undefined)?.code;
  if (code !== "NOT_REACHED") {
    fatal = true;
    console.log(`FATAL ${error instanceof Error ? error.name : "error"} code=${typeof code === "string" && /^[A-Z][A-Z0-9_]{1,40}$/.test(code) ? code : "none"}`);
  }
} finally {
  await callerNc?.drain().catch(() => callerNc?.close());
  await mgr?.manager.stop({ withAgents: true }).catch(() => {});
  await ctlMgr?.manager.stop({ withAgents: true }).catch(() => {});
  await authService?.close().catch(() => {});
  await delivery?.stop().catch(() => {});
  await fx.close().catch(() => {});
  await new Promise<void>((r) => idp.close(() => r()));
  await model.close().catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
  for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
}

if (unitsBefore !== undefined) {
  const unitsAfter = seatUnits();
  grade(LINES[5], unitsAfter !== undefined && unitsAfter.length === unitsBefore.length, { before: unitsBefore.length, after: unitsAfter?.length ?? null });
}

let ok = 0, failed = 0, notReached = 0;
for (const line of LINES) {
  const value = graded.get(line);
  if (value === undefined) { notReached++; console.log(`NOT REACHED ${line}`); }
  else if (value) ok++;
  else failed++;
}
console.log(`hosted-custody-long-home: ${ok} passed, ${failed} failed, ${notReached} not reached`);
process.exit(failed === 0 && notReached === 0 && !fatal ? 0 : 1);
