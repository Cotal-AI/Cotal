/**
 * `cotal daemon` local sign-in: live, red-first cells over the real unix socket, a REAL Better Auth
 * IdP on loopback (jwt + deviceAuthorization + bearer) for the approve/deny paths, and a scripted
 * loopback IdP that counts every request for the cancellation paths. Nothing here restates the
 * daemon's rules: every cell drives the shipped `serveDaemon` (and, for L12, the composition root)
 * and counts what happened on the wire and on disk.
 *
 * The socket helper below is deliberately local: it speaks the v1 line protocol directly, so these
 * cells assert the wire contract itself and do not trust the shipped client.
 *
 * Cells (each asserts counts):
 *  L1  approve: one login-start yields exactly 1 login-prompt and 1 login-result signed-in, the
 *      session lands in the daemon's session dir, and no frame carries a secret-named key or the
 *      session token's value;
 *  L2  deny at the verification page: 1 login-result failed/denied, nothing persisted;
 *  L3  a second login-start while one is in flight is refused LOGIN_IN_PROGRESS with 0 IdP calls, and what
 *      a first Manager waits for is prepared once;
 *  L4  login-cancel during the poll: the ack follows settlement (the start stream's result frame is
 *      already written), outcome cancelled, 0 polls after the cancel, nothing persisted;
 *  L5  login-cancel after approval while the JWT proof is in flight: cancelled, nothing persisted;
 *  L6  login-cancel after completion reports completed, never cancelled, and the session stays;
 *  L7  a stale attempt id cannot cancel its successor: not-found, and the successor completes;
 *  L8  disconnect before the result aborts the attempt: 0 further polls, nothing persisted, and the
 *      daemon accepts the next login-start;
 *  L9  closed contract: unknown field, missing idp, a non-loopback http idp, a bad attempt id are each
 *      refused with their typed code and 0 IdP calls;
 *  L10 status still answers state "ready" (listener only, no connection claim) during a sign-in;
 *  L11 the daemon caps requests per connection and closes the connection past the cap;
 *  L12 `cotal daemon login --idp` through the composition root signs in against the real IdP and
 *      prints no session token;
 *  L13 a cancel of an attempt whose sign-in finished but whose result is still being delivered waits
 *      for that delivery and answers completed; meanwhile a new login-start is refused, 0 IdP calls;
 *  L14 a failed sign-in relays none of the provider's text (an error_description, a non-JSON token
 *      body) in any frame, or on the CLI's stdout or stderr;
 *  L15 a damaged catalog refuses sign-in before provider approval or a session write, naming recovery;
 *  L16 a sign-in denied at the verification page exits 2 refused PERMISSION_DENIED through the CLI.
 *  L17 malformed session records refuse before provider requests, preserving the sign-in cache.
 *  L17 an initial device-authorization refusal exits 2 with no persistence warning, prompt or poll.
 *  L18 initial refusals stay typed when the optional error body is null or has non-string fields.
 *  L19 replacing an account names the previous subject in human and plain reports, and in JSON;
 *      first sign-ins and same-subject repeats report no replacement.
 *  L20 a second account in a daemon's own session dir says what changes for MCP servers from Cloud.
 *  L21 an address that answers with a page or without a sign-in is told apart from a refusal, a request to wait and a server in trouble.
 *
 * Run: tsx bin/smoke/daemon-login.smoke.ts   (Linux only)
 */
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { mkdtempSync, chmodSync, readdirSync, rmSync, existsSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { peerCredentials } from "@cotal-ai/seat";
import { emitSentinel, skipSuite, smokeTelemetryEnv, privateUserHome } from "@cotal-ai/smoke-kit";
import { loadIdpSession, saveIdpSession } from "@cotal-ai/auth";
import { daemonPaths } from "../daemon/endpoint.js";
import { serveDaemon } from "../daemon/server.js";
import { createLoginCoordinator } from "../daemon/login.js";
import { createDaemonWorker } from "../daemon/worker.js";
import { DAEMON_OWNER_PROTOCOLS } from "../daemon/worker-protocol.js";
import { createDiskFullState } from "../daemon/disk-state.js";
import { createHostedManagers } from "../daemon/manager.js";
privateUserHome();

if (process.platform !== "linux") skipSuite(`daemon-login smoke: Linux only; skipped on ${process.platform}`);
const scratchParent = process.env.COTAL_DAEMON_SMOKE_TMP ?? tmpdir();
// The CLI children get no mesh identity or connection material from whatever runs this suite.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
// better-auth is a dependency of implementations/auth, not of this root package, so it does not
// resolve from bin/. Resolve it from the package that owns it rather than widen root deps.
const authRequire = createRequire(join(repo, "implementations", "auth", "package.json"));
const fromAuth = async (spec: string): Promise<Record<string, any>> =>
  import(pathToFileURL(authRequire.resolve(spec)).href) as Promise<Record<string, any>>;
const { betterAuth } = await fromAuth("better-auth");
const { memoryAdapter } = await fromAuth("better-auth/adapters/memory");
const { jwt } = await fromAuth("better-auth/plugins/jwt");
const { deviceAuthorization } = await fromAuth("better-auth/plugins/device-authorization");
const { bearer } = await fromAuth("better-auth/plugins/bearer");
const { toNodeHandler } = await fromAuth("better-auth/node");
const peerUid = (s: Socket) => peerCredentials(s).uid;
const CLIENT_ID = "cotal-cli";
const SECRET_KEYS = ["token", "session", "jwt", "proof", "bearer", "device_code", "devicecode", "access_token", "accesstoken"];
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (cond: () => boolean, what: string, ms = 10000) => {
  const end = Date.now() + ms;
  while (!cond()) { if (Date.now() > end) throw new Error(`timed out waiting for ${what}`); await sleep(20); }
};
/** A provider answer no daemon frame or CLI output may echo. Not a credential: a marker. */
const SENTINEL = "SMOKESENTINELVALUE0123456789";
/** Run one cell; a cell that throws counts as one failure and the next cell still runs. */
async function cell(title: string, body: () => Promise<void>): Promise<void> {
  console.log(title);
  try { await body(); } catch (e) { fail++; console.log(`  ✗ FAIL: ${title} crashed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 600)); }
}

type Frame = Record<string, unknown>;
/** One raw connection to the daemon: write request lines, collect every reply frame in order. */
async function wire(socket: string): Promise<{ send: (req: Frame) => void; frames: Frame[]; next: (pred: (f: Frame) => boolean, ms?: number) => Promise<Frame>; closed: Promise<void>; end: () => void }> {
  const sock = netConnect(socket);
  await new Promise<void>((res, rej) => { sock.once("connect", () => res()); sock.once("error", rej); });
  const frames: Frame[] = [];
  const waiters: Array<() => void> = [];
  let buf = "";
  sock.setEncoding("utf8");
  sock.on("data", (c: string) => {
    buf += c;
    let nl: number;
    while ((nl = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      try { frames.push(JSON.parse(line) as Frame); } catch { frames.push({ unparseable: line }); }
      for (const w of waiters.splice(0)) w();
    }
  });
  const closed = new Promise<void>((r) => sock.once("close", () => { for (const w of waiters.splice(0)) w(); r(); }));
  sock.on("error", () => {});
  const next = async (pred: (f: Frame) => boolean, ms = 8000): Promise<Frame> => {
    const deadline = Date.now() + ms;
    for (;;) {
      const hit = frames.find(pred);
      if (hit) return hit;
      if (Date.now() > deadline || sock.destroyed) throw new Error(`no matching frame within ${ms}ms; got ${JSON.stringify(frames).slice(0, 400)}`);
      await new Promise<void>((r) => { waiters.push(r); setTimeout(r, 50); });
    }
  };
  return { send: (req) => sock.write(`${JSON.stringify(req)}\n`), frames, next, closed, end: () => sock.destroy() };
}
let seq = 0;
const rid = () => `r${++seq}`;
const isPrompt = (f: Frame) => f.event === "login-prompt";
const isResult = (f: Frame) => f.event === "login-result";
const resultOf = (f: Frame) => (f.result ?? {}) as Record<string, unknown>;
const promptOf = (f: Frame) => (f.prompt ?? {}) as Record<string, unknown>;
/** Every key anywhere in the frames, lowercased, for the no-secret census. */
function keysOf(v: unknown, out: string[] = []): string[] {
  if (Array.isArray(v)) for (const x of v) keysOf(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) { out.push(k.toLowerCase().replaceAll("-", "_")); keysOf(x, out); }
  return out;
}
const secretKeys = (frames: Frame[]) => keysOf(frames).filter((k) => SECRET_KEYS.some((s) => k === s || k.includes(s)));

// A unix socket path is limited to 107 bytes, so the scratch parent must stay short. COTAL_DAEMON_SMOKE_TMP
// chooses it, as in daemon-endpoint.smoke.ts.
const root = mkdtempSync(join(scratchParent, "cdl-"));
chmodSync(root, 0o700);
/** The Cotal home the CLI cells run with. A client reaches only the default daemon whose lifetime
 *  lock sits in its own Cotal home, so every daemon here keeps its lock there, never in the home of
 *  whoever runs this suite. Its session stays in its own `home`. */
const cliHome = join(root, "cli-home");
let n = 0;
/** What a sign-in attempt left in the session directory. The daemon writes its computer name
 *  record there when it starts, whatever the sign-in does, so that one file is not counted. */
const persisted = (home: string): string[] => !existsSync(home) ? [] : (readdirSync(home, { recursive: true }) as string[])
  .map((entry) => entry.split("\\").join("/"))
  .filter((entry) => entry !== "daemon" && entry !== "daemon/computer-name.json");
// daemonPaths refuses a runtime directory that does not exist, so each cell's is made first.
const fresh = () => {
  const rt = join(root, `rt${++n}`);
  const home = join(root, `home${n}`);
  mkdirSync(rt, { mode: 0o700 });
  return { paths: daemonPaths({ XDG_RUNTIME_DIR: rt }, cliHome), rt, home };
};

// ---------- a REAL Better Auth IdP on loopback ----------
let handler: ((req: IncomingMessage, res: ServerResponse) => void) | undefined;
const idpRequests: Array<{ path: string; status: number }> = [];
const idpServer = createHttpServer((req, res) => {
  res.once("finish", () => idpRequests.push({ path: new URL(req.url!, "http://x").pathname, status: res.statusCode }));
  handler!(req, res);
});
await new Promise<void>((r) => idpServer.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${(idpServer.address() as AddressInfo).port}`;
const base = `${origin}/api/auth`;
const auth = betterAuth({
  baseURL: origin,
  secret: "smoke-only-better-auth-secret-0123456789",
  database: memoryAdapter({ user: [], session: [], account: [], verification: [], jwks: [], deviceCode: [] }),
  emailAndPassword: { enabled: true },
  plugins: [jwt({ jwt: { issuer: origin, audience: origin } }), deviceAuthorization({ expiresIn: "2m", interval: "1s", validateClient: (id: string) => id === CLIENT_ID }), bearer()],
});
handler = toNodeHandler(auth);
const signup = await auth.api.signUpEmail({ body: { email: "daemon@example.test", password: "correct-horse-battery", name: "Daemon Human" }, returnHeaders: true });
const cookie = signup.headers.get("set-cookie")!.split(";")[0];
const userId = signup.response.user.id;
async function decide(userCode: string, verb: "approve" | "deny") {
  const claim = await fetch(`${base}/device?user_code=${encodeURIComponent(userCode)}`, { headers: { cookie, origin } });
  if (!claim.ok) throw new Error(`device claim failed: HTTP ${claim.status}`);
  const res = await fetch(`${base}/device/${verb}`, { method: "POST", headers: { "content-type": "application/json", cookie, origin }, body: JSON.stringify({ userCode }) });
  if (!res.ok) throw new Error(`device/${verb} failed: HTTP ${res.status}`);
}

// ---------- a scripted IdP that counts every request and can hold /token ----------
const hits: Record<string, number> = {};
let approved = false;
let tokenGate: Promise<void> | undefined;
/** When set, /device/token answers exactly this, whatever `approved` says. */
let tokenOverride: { status: number; body: string } | undefined;
let codeOverride: { status: number; body: string } | undefined;
let scriptedSub = "scripted-user";
const fakeJwt = (sub: string) => `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify({ sub, iss: "x" })).toString("base64url")}.sig`;
const scripted = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
  const route = new URL(req.url!, "http://x").pathname;
  hits[route] = (hits[route] ?? 0) + 1;
  const send = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body)); };
  if (route === "/api/auth/device/code" && codeOverride) return void res.writeHead(codeOverride.status, { "content-type": "application/json" }).end(codeOverride.body);
  if (route === "/api/auth/device/code") return send(200, { device_code: "scripted-device-code", user_code: "SCRIPTED", verification_uri: "http://127.0.0.1/v", verification_uri_complete: "http://127.0.0.1/v?c=SCRIPTED", expires_in: 60, interval: 1 });
  if (route === "/api/auth/device/token" && tokenOverride) return void res.writeHead(tokenOverride.status, { "content-type": "application/json" }).end(tokenOverride.body);
  if (route === "/api/auth/device/token") return approved ? send(200, { access_token: "scripted-session-token", expires_in: 3600 }) : send(400, { error: "authorization_pending" });
  if (route === "/api/auth/token") { if (tokenGate) await tokenGate; return send(200, { token: fakeJwt(scriptedSub) }); }
  send(404, {});
});
await new Promise<void>((r) => scripted.listen(0, "127.0.0.1", r));
const sBase = `http://127.0.0.1:${(scripted.address() as AddressInfo).port}/api/auth`;
const resetScripted = () => { for (const k of Object.keys(hits)) delete hits[k]; approved = false; tokenGate = undefined; tokenOverride = undefined; codeOverride = undefined; scriptedSub = "scripted-user"; };
const totalHits = () => Object.values(hits).reduce((a, b) => a + b, 0);
const polls = () => hits["/api/auth/device/token"] ?? 0;
/** The scripted IdP's session token reached the stock session file. */
const sessionSaved = (home: string) => existsSync(join(home, "idp-sessions.json")) && readFileSync(join(home, "idp-sessions.json"), "utf8").includes("scripted-session-token");
/** `cotal daemon login --idp <idp> --json` through the composition root, against the daemon at `rt`. */
async function runCli(rt: string, idp: string, args: string[] = ["--json"]): Promise<{ status: number | null; out: string; err: string }> {
  const child = spawn(join(repo, "node_modules", ".bin", "tsx"), [join(repo, "bin", "cotal.ts"), "daemon", "login", "--idp", idp, ...args], {
    cwd: root, env: smokeTelemetryEnv({ ...process.env, XDG_RUNTIME_DIR: rt, COTAL_HOME: cliHome, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" }), stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = new Promise<number | null>((r) => child.once("exit", (c) => r(c)));
  let out = "", err = "";
  child.stdout.on("data", (b) => { out += String(b); });
  child.stderr.on("data", (b) => { err += String(b); });
  const status = await Promise.race([exited, sleep(20000).then(() => { child.kill("SIGKILL"); return -1; })]);
  return { status, out, err };
}
/** The CLI's --json envelope says the sign-in failed, as a typed failure rather than an internal error. */
const failedEnvelope = (out: string): boolean => {
  try {
    const doc = JSON.parse(out) as { outcome?: string; error?: { code?: string } };
    return doc.outcome === "failed" && doc.error?.code === "OPERATION_FAILED";
  } catch { return false; }
};

try {
  // ---- L1: approve against the real IdP ----
  await cell("L1 approve (real Better Auth)", async () => {
    const { paths, home } = fresh();
    const d = await serveDaemon({ paths, version: "0.0.0-smoke", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      const w = await wire(paths.socket);
      w.send({ v: 1, id: rid(), op: "login-start", idp: base });
      const prompt = await w.next(isPrompt);
      const p = promptOf(prompt);
      check("L1 a login-prompt frame carries the verification URL, code and absolute expiry", typeof p.verificationUriComplete === "string" && typeof p.userCode === "string" && typeof p.expiresAt === "string" && !Number.isNaN(Date.parse(String(p.expiresAt))) && typeof prompt.attempt === "string", prompt);
      await decide(String(p.userCode), "approve");
      const result = await w.next(isResult, 15000);
      const r = resultOf(result);
      check("L1 one login-result signed-in with the IdP subject", r.outcome === "signed-in" && r.sub === userId && result.attempt === prompt.attempt, result);
      await sleep(200);
      check("L1 exactly 1 prompt frame and 1 result frame on the stream", w.frames.filter(isPrompt).length === 1 && w.frames.filter(isResult).length === 1, w.frames);
      const stored = loadIdpSession(home, base);
      check("L1 the session landed in the daemon's session dir through the stock writer", typeof stored?.token === "string" && stored.token.length > 0, stored ? Object.keys(stored) : stored);
      check("L1 no frame carries a secret-named key (token/session/jwt/proof/bearer/device_code)", secretKeys(w.frames).length === 0, secretKeys(w.frames));
      const raw = JSON.stringify(w.frames);
      check("L1 no frame carries the session token's value", !!stored?.token && !raw.includes(stored.token));
      w.end();
    } finally { await d.close(); }
  });

  // ---- L2: deny ----
  await cell("L2 deny (real Better Auth)", async () => {
    const { paths, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      const w = await wire(paths.socket);
      w.send({ v: 1, id: rid(), op: "login-start", idp: base });
      const p = promptOf(await w.next(isPrompt));
      await decide(String(p.userCode), "deny");
      const r = resultOf(await w.next(isResult, 15000));
      check("L2 one login-result failed with reason denied", r.outcome === "failed" && r.reason === "denied", r);
      check("L2 nothing persisted", persisted(home).length === 0, persisted(home));
      w.end();
    } finally { await d.close(); }
  });

  // ---- L3, L10: concurrency and status during a sign-in ----
  await cell("L3 one sign-in at a time; L10 status during it", async () => {
    resetScripted();
    const { paths, home } = fresh();
    let prepared = 0;
    const counters = { accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0, loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0,
      connectChecksAnswered: 0, registersAnswered: 0, serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0 };
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home, worker: (opts, machineHome, services, notifyStatusWatchers) => createDaemonWorker(DAEMON_OWNER_PROTOCOLS, {
      opts, machineHome, services, counters, notifyStatusWatchers, diskFull: createDiskFullState(notifyStatusWatchers),
      createManagers: (...args) => ({ ...createHostedManagers(...args), prepare: () => { prepared++; } }) }) });
    try {
      const a = await wire(paths.socket);
      a.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
      const prompt = await a.next(isPrompt);
      check("L3 what a first Manager waits for is prepared while the person still approves", prepared === 1, prepared);
      const codeHits = hits["/api/auth/device/code"] ?? 0;
      const b = await wire(paths.socket);
      const id = rid();
      b.send({ v: 1, id, op: "login-start", idp: sBase });
      const refused = await b.next((f) => f.id === id);
      await sleep(300);
      check("L3 a second login-start is refused LOGIN_IN_PROGRESS", refused.ok === false && (refused.error as Record<string, unknown> | undefined)?.code === "LOGIN_IN_PROGRESS", refused);
      check("L3 … with 0 extra IdP device-code calls", (hits["/api/auth/device/code"] ?? 0) === codeHits && codeHits === 1, hits);
      check("L3 … and prepares nothing", prepared === 1, prepared);
      const sid = rid();
      b.send({ v: 1, id: sid, op: "status" });
      const st = await b.next((f) => f.id === sid);
      check("L10 status still answers state ready (listener only) during a sign-in", st.ok === true && (st.result as Record<string, unknown>).state === "ready", st);
      const cid = rid();
      b.send({ v: 1, id: cid, op: "login-cancel", attempt: prompt.attempt });
      await b.next((f) => f.id === cid);
      a.end(); b.end();
    } finally { await d.close(); }
  });

  // ---- L4: cancel during the poll ----
  await cell("L4 login-cancel during the poll", async () => {
    resetScripted();
    const { paths, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      const a = await wire(paths.socket);
      a.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
      const prompt = await a.next(isPrompt);
      while (polls() < 1) await sleep(20);
      const c = await wire(paths.socket);
      const cid = rid();
      c.send({ v: 1, id: cid, op: "login-cancel", attempt: prompt.attempt });
      const ack = await c.next((f) => f.id === cid);
      const pollsAtAck = polls();
      const resultWrittenBeforeAck = a.frames.some(isResult);
      check("L4 the cancel ack reports cancelled for this attempt", ack.ok === true && resultOf(ack).outcome === "cancelled" && resultOf(ack).attempt === prompt.attempt, ack);
      const r = resultOf(await a.next(isResult));
      check("L4 the start stream ends with one login-result cancelled", r.outcome === "cancelled", r);
      check("L4 the ack follows settlement: the start stream's result was already delivered", resultWrittenBeforeAck, a.frames);
      await sleep(1500);
      check("L4 0 polls after the cancel", polls() === pollsAtAck, { pollsAtAck, now: polls() });
      check("L4 nothing persisted", persisted(home).length === 0, persisted(home));
      a.end(); c.end();
    } finally { await d.close(); }
  });

  // ---- L5: cancel after approval, before persistence ----
  await cell("L5 login-cancel after approval while the JWT proof is in flight", async () => {
    resetScripted();
    const { paths, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      let release!: () => void;
      tokenGate = new Promise<void>((r) => { release = r; });
      approved = true;
      const a = await wire(paths.socket);
      a.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
      const prompt = await a.next(isPrompt);
      while ((hits["/api/auth/token"] ?? 0) === 0) await sleep(20);
      const c = await wire(paths.socket);
      const cid = rid();
      c.send({ v: 1, id: cid, op: "login-cancel", attempt: prompt.attempt });
      await sleep(100);
      release();
      const ack = await c.next((f) => f.id === cid);
      check("L5 cancel after approval, before persistence, reports cancelled", resultOf(ack).outcome === "cancelled", ack);
      check("L5 the start stream ends cancelled", resultOf(await a.next(isResult)).outcome === "cancelled");
      check("L5 nothing persisted: no session file, no catalog file", persisted(home).length === 0, persisted(home));
      a.end(); c.end();
    } finally { await d.close(); }
  });

  // ---- L6, L7: cancel after completion, and a stale attempt ----
  await cell("L6 cancel after completion; L7 stale attempt vs successor", async () => {
    resetScripted();
    const { paths, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      approved = true;
      const a = await wire(paths.socket);
      a.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
      const first = await a.next(isPrompt);
      const done = resultOf(await a.next(isResult, 10000));
      check("L6 instrument: the first attempt signed in", done.outcome === "signed-in", done);
      const sessionBefore = readFileSync(join(home, readdirSync(home).find((f) => /session/i.test(f)) ?? readdirSync(home)[0]!), "utf8");
      const c = await wire(paths.socket);
      const cid = rid();
      c.send({ v: 1, id: cid, op: "login-cancel", attempt: first.attempt });
      const ack = await c.next((f) => f.id === cid);
      check("L6 cancelling a completed attempt reports completed, never cancelled", resultOf(ack).outcome === "completed", ack);
      check("L6 … and the persisted session is unchanged", readFileSync(join(home, readdirSync(home).find((f) => /session/i.test(f)) ?? readdirSync(home)[0]!), "utf8") === sessionBefore);
      approved = false;
      const b = await wire(paths.socket);
      b.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
      const second = await b.next(isPrompt);
      check("L7 instrument: the successor has a different attempt id", second.attempt !== first.attempt, { first: first.attempt, second: second.attempt });
      const sid = rid();
      c.send({ v: 1, id: sid, op: "login-cancel", attempt: first.attempt });
      const stale = await c.next((f) => f.id === sid);
      check("L7 a cancel naming the old attempt does not touch the successor", resultOf(stale).outcome === "completed" && !b.frames.some(isResult), { stale, b: b.frames });
      const bogus = rid();
      c.send({ v: 1, id: bogus, op: "login-cancel", attempt: "Zz9Zz9Zz9Zz9Zz9Zz9Zz9Z" });
      check("L7 an unknown attempt reports not-found", resultOf(await c.next((f) => f.id === bogus)).outcome === "not-found");
      approved = true;
      check("L7 the successor then completes", resultOf(await b.next(isResult, 10000)).outcome === "signed-in");
      a.end(); b.end(); c.end();
    } finally { await d.close(); }
  });

  // ---- L8: disconnect before the result ----
  await cell("L8 disconnect before the result aborts the attempt", async () => {
    resetScripted();
    const { paths, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      const a = await wire(paths.socket);
      a.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
      await a.next(isPrompt);
      while (polls() < 1) await sleep(20);
      a.end();
      await a.closed;
      await sleep(200);
      const pollsAfter = polls();
      await sleep(1500);
      check("L8 0 polls after the requester disconnected", polls() === pollsAfter, { pollsAfter, now: polls() });
      check("L8 nothing persisted", persisted(home).length === 0, persisted(home));
      const b = await wire(paths.socket);
      b.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
      check("L8 the daemon accepts the next login-start", isPrompt(await b.next((f) => isPrompt(f) || f.ok === false)));
      b.end();
    } finally { await d.close(); }
  });

  // ---- L9: closed contract for the new ops ----
  await cell("L9 closed contract", async () => {
    resetScripted();
    const { paths, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      const w = await wire(paths.socket);
      const cases: Array<[string, Frame, string]> = [
        ["login-start with an unknown field", { v: 1, op: "login-start", idp: sBase, token: "x" }, "UNKNOWN_FIELD"],
        ["login-start without idp", { v: 1, op: "login-start" }, "BAD_FIELD"],
        ["login-start with a non-loopback http idp", { v: 1, op: "login-start", idp: "http://example.com/api/auth" }, "BAD_FIELD"],
        ["login-start with an empty clientId", { v: 1, op: "login-start", idp: sBase, clientId: "" }, "BAD_FIELD"],
        ["login-cancel without attempt", { v: 1, op: "login-cancel" }, "BAD_FIELD"],
        ["login-cancel with a malformed attempt", { v: 1, op: "login-cancel", attempt: "../../x" }, "BAD_FIELD"],
        ["status with an extra field", { v: 1, op: "status", idp: sBase }, "UNKNOWN_FIELD"],
      ];
      let ok = 0;
      for (const [name, req, code] of cases) {
        const id = rid();
        w.send({ ...req, id });
        const r = await w.next((f) => f.id === id);
        const good = r.ok === false && (r.error as Record<string, unknown> | undefined)?.code === code;
        if (good) ok++;
        check(`L9 ${name} refused ${code}`, good, r);
      }
      check(`L9 ${cases.length}/${cases.length} refused and 0 IdP calls`, ok === cases.length && totalHits() === 0, hits);
      w.end();
    } finally { await d.close(); }
  });

  // ---- L11: per-connection request cap ----
  await cell("L11 per-connection request cap", async () => {
    const { paths, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      const w = await wire(paths.socket);
      for (let i = 0; i < 200; i++) w.send({ v: 1, id: `s${i}`, op: "status" });
      await Promise.race([w.closed, sleep(3000)]);
      const answered = w.frames.filter((f) => f.ok === true).length;
      const refusal = w.frames.find((f) => (f.error as Record<string, unknown> | undefined)?.code === "TOO_MANY_REQUESTS");
      check("L11 the daemon answers a bounded number of requests on one connection, then refuses and closes", answered > 0 && answered < 200 && !!refusal && w.frames.length === answered + 1, { answered, frames: w.frames.length, refusal });
    } finally { await d.close(); }
  });

  // ---- L12: the CLI through the composition root ----
  await cell("L12 `cotal daemon login` through the composition root", async () => {
    const { paths, rt, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      const child = spawn(join(repo, "node_modules", ".bin", "tsx"), [join(repo, "bin", "cotal.ts"), "daemon", "login", "--idp", base, "--json"], {
        cwd: root, env: smokeTelemetryEnv({ ...process.env, XDG_RUNTIME_DIR: rt, COTAL_HOME: cliHome, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" }), stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = new Promise<number | null>((r) => child.once("exit", (c) => r(c)));
      let out = "", err = "";
      child.stdout.on("data", (b) => { out += String(b); });
      child.stderr.on("data", (b) => { err += String(b); });
      let code: string | undefined;
      for (let i = 0; i < 200 && !code && child.exitCode === null; i++) { code = /approval code[^A-Z0-9]*([A-Z0-9-]{4,})/i.exec(err)?.[1]; if (!code) await sleep(100); }
      check("L12 the CLI shows the approval code from the daemon's prompt", !!code, err.slice(0, 400));
      if (code) await decide(code, "approve");
      else child.kill("SIGKILL");
      const status = await Promise.race([exited, sleep(20000).then(() => { child.kill("SIGKILL"); return -1; })]);
      const stored = loadIdpSession(home, base);
      let doc: Record<string, unknown> = {};
      try { doc = JSON.parse(out) as Record<string, unknown>; } catch { /* reported below */ }
      check("L12 exit 0 with a signed-in result for the IdP subject", status === 0 && JSON.stringify(doc).includes(userId), { status, out: out.slice(0, 400), err: err.slice(0, 400) });
      check("L12 the session landed in the DAEMON's session dir, not the CLI's COTAL_HOME", !!stored?.token && !existsSync(join(cliHome, "idp-sessions.json")));
      check("L12 neither stdout nor stderr carries the session token", !!stored?.token && !out.includes(stored.token) && !err.includes(stored.token));
    } finally { await d.close(); }
  });

  await cell("L19 account replacement through the CLI in every presentation", async () => {
    for (const format of [[], ["--plain"], ["--json"]]) {
      resetScripted();
      approved = true;
      const { paths, rt, home } = fresh();
      const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home });
      const label = format[0] ?? "human";
      try {
        for (const [step, sub, previousSub] of [
          ["first sign-in", "scripted-user", undefined],
          ["same-subject repeat", "scripted-user", undefined],
          ["replacement", "replacement-user", "scripted-user"],
          ["replacement repeat", "replacement-user", undefined],
        ] as const) {
          scriptedSub = sub;
          const run = await runCli(rt, sBase, format);
          check(`L19 ${label} ${step}: exit 0`, run.status === 0, { status: run.status });
          if (label === "--json") {
            const doc = JSON.parse(run.out) as { result: { sub: string; previousSub?: string; mcpNotice?: string } };
            check(`L19 ${label} ${step}: current and previous subjects`, doc.result.sub === sub && (previousSub
              ? doc.result.previousSub === previousSub
              : !Object.hasOwn(doc.result, "previousSub")));
            check(`L19 ${label} ${step}: a word on MCP servers from Cloud only when the subject changes`, previousSub
              ? /don't accept MCP servers from Cloud/.test(doc.result.mcpNotice ?? "") : doc.result.mcpNotice === undefined, doc.result);
          } else {
            const lines = run.out.trimEnd().split("\n").map((line) => line.trim());
            const replacements = lines.filter((line) => line.startsWith("Replaced account:"));
            check(`L19 ${label} ${step}: current subject and provider remain visible`, lines.some((line) => /^Subject:\s+/.test(line) && line.endsWith(sub)) && run.out.includes(sBase));
            check(`L19 ${label} ${step}: one replacement line only when the subject changes`, previousSub
              ? replacements.length === 1 && replacements[0] === `Replaced account: ${previousSub}`
              : replacements.length === 0, { replacements });
            check(`L19 ${label} ${step}: and so for MCP servers from Cloud`, run.out.includes("MCP servers from Cloud") === (previousSub !== undefined), run.out);
          }
        }
      } finally { await d.close(); }
    }
  });

  // ---- L13: a cancel waits for the result's delivery, even after the sign-in itself completed ----
  await cell("L13 cancel while a completed result is still being delivered", async () => {
    resetScripted();
    const { home } = fresh();
    approved = true;
    const coord = createLoginCoordinator({ sessionDir: home });
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let delivered = false;
    try {
      const started = coord.start({ idp: sBase, onPrompt: () => {}, onResult: async () => { await gate; delivered = true; } });
      if (!started) throw new Error("instrument: the attempt did not start");
      await until(() => sessionSaved(home), "the session to be written");
      await sleep(300);
      let answer: { outcome?: string; deliveredFirst?: boolean } | undefined;
      const cancelling = coord.cancel(started.attempt).then((c) => { answer = { outcome: c.outcome, deliveredFirst: delivered }; });
      const hitsBefore = totalHits();
      const second = coord.start({ idp: sBase, onPrompt: () => {}, onResult: async () => {} });
      await sleep(300);
      check("L13 the cancel is not answered while the result is undelivered", answer === undefined, answer);
      check("L13 a new sign-in is refused while the result is undelivered, with 0 IdP calls", second === undefined && totalHits() === hitsBefore, { second: second?.attempt, hitsBefore, now: totalHits() });
      release();
      await cancelling;
      check("L13 the cancel then answers completed, after the result was delivered", answer?.outcome === "completed" && answer.deliveredFirst === true, answer);
      check("L13 the session stays", sessionSaved(home));
    } finally { release(); await coord.close(); }
  });

  // ---- L14: a failed sign-in relays no provider text, over the wire or to the terminal ----
  await cell("L14 a failed sign-in relays no provider text", async () => {
    resetScripted();
    const { paths, rt, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    const needle = SENTINEL.slice(0, 10);
    try {
      const cases: Array<[string, { status: number; body: string }]> = [
        ["an IdP error_description", { status: 400, body: JSON.stringify({ error: "server_error", error_description: `detail-${SENTINEL}` }) }],
        ["a 200 token body that is not JSON", { status: 200, body: SENTINEL }],
      ];
      for (const [name, override] of cases) {
        tokenOverride = override;
        const w = await wire(paths.socket);
        w.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
        const r = resultOf(await w.next(isResult, 10000));
        check(`L14 ${name}: the attempt fails, and the address stays a Cotal server's`, r.outcome === "failed" && r.notCotal === undefined, r);
        check(`L14 ${name}: no frame carries the provider's text`, !JSON.stringify(w.frames).includes(needle), w.frames);
        w.end();
        await w.closed;
      }
      tokenOverride = cases[0]![1];
      const run = await runCli(rt, sBase);
      check("L14 the CLI exits non-zero for the failure", run.status !== 0 && run.status !== -1, { status: run.status, out: run.out.slice(0, 300), err: run.err.slice(0, 300) });
      check("L14 instrument: the CLI reported a failed sign-in (failed, OPERATION_FAILED)", failedEnvelope(run.out), { status: run.status, out: run.out.slice(0, 600) });
      const doc = JSON.parse(run.out) as { command?: string; target?: { idp?: string } };
      check("L14 a failed sign-in retains its command and provider target", doc.command === "daemon login" && doc.target?.idp === sBase, doc);
      check("L14 neither stdout nor stderr carries the provider's text", !run.out.includes(needle) && !run.err.includes(needle), { out: run.out.slice(0, 300), err: run.err.slice(0, 300) });
    } finally { await d.close(); }
  });

  // ---- L15: damaged local state is not a provider failure and cannot save a new session ----
  await cell("L15 a damaged catalog before sign-in", async () => {
    resetScripted();
    const { paths, rt, home } = fresh();
    mkdirSync(home, { mode: 0o700 });
    writeFileSync(join(home, "space-catalogs.json"), "{not json", { mode: 0o600 });
    approved = true;
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      const run = await runCli(rt, sBase);
      const doc = JSON.parse(run.out) as Record<string, any>;
      check("L15 exit 2, refused DEPENDENCY_UNAVAILABLE, not a provider failure", run.status === 2 && doc.outcome === "refused" && doc.error?.code === "DEPENDENCY_UNAVAILABLE", { status: run.status, out: run.out.slice(0, 600) });
      check("L15 names space-catalogs.json and how to recover without exposing its contents", doc.error?.message.includes("space-catalogs.json") && doc.error?.remedy.includes("restore") && !run.out.includes("{not json"), doc.error);
      check("L15 no provider request or new session", totalHits() === 0 && !existsSync(join(home, "idp-sessions.json")), { hits: totalHits() });
      check("L15 damaged catalog is preserved", readFileSync(join(home, "space-catalogs.json"), "utf8") === "{not json");
      const w = await wire(paths.socket);
      try {
        w.send({ v: 1, id: rid(), op: "spaces", refresh: true });
        const reply = await w.next((frame) => frame.ok === false);
        const error = reply.error as Record<string, unknown>;
        check("L15 spaces preserves the typed cache refusal and remedy", error.code === "DEPENDENCY_UNAVAILABLE" && String(error.message).includes("space-catalogs.json") && String(error.remedy).includes("restore"), reply);
      } finally { w.end(); await w.closed; }
    } finally { await d.close(); }
  });

  // ---- L17: initial device-authorization refusals cannot have persisted a session ----
  await cell("L17 device-authorization refusal before approval (real Better Auth)", async () => {
    const { paths, rt, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      for (const [name, idp, extra, path, status] of [
        ["missing auth base", origin, [], "/device/code", 404],
        ["rejected client id", base, ["--client-id", "wrong-client"], "/api/auth/device/code", 400],
      ] as const) {
        for (const format of ["--json", "--plain"]) {
          idpRequests.length = 0;
          const run = await runCli(rt, idp, [...extra, format]);
          const output = run.out + run.err;
          const doc = format === "--json" ? JSON.parse(run.out) : undefined;
          check(`L17 ${name} ${format}: exit 2 and a typed refusal`, run.status === 2 && (doc
            ? doc.outcome === "refused" && doc.error?.code === "DEPENDENCY_UNAVAILABLE" && doc.error?.cause?.code === "AUTHORIZATION_REFUSED"
            : /DEPENDENCY_UNAVAILABLE/.test(run.err)), { status: run.status, out: run.out, err: run.err });
          check(`L17 ${name} ${format}: auth base and client-id remedy without a persistence warning`, output.includes("--idp") && output.includes("--client-id") && !/may have been saved/.test(output));
          check(`L17 ${name} ${format}: only the initial refusal, no approval prompt or session`, JSON.stringify(idpRequests) === JSON.stringify([{ path, status }]) && !/approve sign-in|approval code/i.test(output) && !existsSync(join(home, "idp-sessions.json")), idpRequests);
        }
      }
    } finally { await d.close(); }
  });

  await cell("L18 initial refusal with an optional error body of the wrong shape", async () => {
    resetScripted();
    const { paths, rt, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      for (const body of [null, [], SENTINEL, { error: { toString: null }, error_description: [SENTINEL] }]) {
        for (const format of ["--json", "--plain"]) {
          resetScripted();
          codeOverride = { status: 401, body: JSON.stringify(body) };
          const run = await runCli(rt, sBase, [format]);
          const output = run.out + run.err;
          const doc = format === "--json" ? JSON.parse(run.out) : undefined;
          check(`L18 ${JSON.stringify(body)} ${format}: initial refusal stays typed`, run.status === 2 && (doc
            ? doc.outcome === "refused" && doc.error?.code === "DEPENDENCY_UNAVAILABLE" && doc.error?.cause?.code === "AUTHORIZATION_REFUSED"
            : /AUTHORIZATION_REFUSED/.test(run.err)), { status: run.status, out: run.out, err: run.err });
          check("L18 fixed guidance without provider detail or persistence warning", output.includes("--idp") && output.includes("--client-id") && !output.includes(SENTINEL) && !/may have been saved/.test(output));
          check("L18 only one device-code request, no prompt, poll or session", totalHits() === 1 && hits["/api/auth/device/code"] === 1 && !/approve sign-in|approval code/i.test(output) && !existsSync(join(home, "idp-sessions.json")), hits);
        }
      }
    } finally { codeOverride = undefined; await d.close(); }
  });

  // ---- L21: whether something else than Cotal answers at the address ----
  await cell("L21 an address that answers, but not as Cotal", async () => {
    const { paths, home } = fresh();
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    const page = "<!doctype html><title>Sign in first</title>", named = JSON.stringify({ error: "invalid_client", error_description: "no such client" });
    const noRoute = JSON.stringify({ statusCode: 404, error: "Not Found", message: "Route POST:/api/auth/device/code not found" });
    try {
      for (const [name, override, reason, notCotal] of [
        ["another page", { status: 200, body: page }, "refused", true],
        ["JSON that is no answer to a sign-in", { status: 200, body: "null" }, "refused", true],
        ["no such page", { status: 404, body: page }, "authorization-refused", true],
        ["a gate that refuses", { status: 403, body: page }, "authorization-refused", true],
        ["no such route, in JSON", { status: 404, body: noRoute }, "authorization-refused", true],
        ["a route that takes no sign-in, in JSON", { status: 405, body: JSON.stringify({ error: "Method Not Allowed" }) }, "authorization-refused", true],
        ["a refusal that names nothing", { status: 400, body: JSON.stringify({ error: "" }) }, "authorization-refused", true],
        ["the sign-in library's refusal", { status: 403, body: JSON.stringify({ code: "INVALID_ORIGIN", message: "Invalid origin" }) }, "authorization-refused", undefined],
        ["Cotal's own refusal", { status: 400, body: named }, "authorization-refused", undefined],
        ["a request to wait", { status: 429, body: page }, "authorization-refused", undefined],
        ["a server in trouble", { status: 503, body: page }, "unreachable", undefined],
      ] as const) {
        resetScripted();
        codeOverride = override;
        const w = await wire(paths.socket);
        w.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
        const r = resultOf(await w.next(isResult, 10000));
        check(`L21 ${name}: ${reason}${notCotal ? ", and not Cotal's" : ""}`, r.outcome === "failed" && r.reason === reason && r.notCotal === notCotal, r);
        check(`L21 ${name}: the answer isn't passed on, and nothing is asked again`, !/Sign in first|not found|Not Allowed|INVALID_ORIGIN|no such client/i.test(JSON.stringify(w.frames)) && totalHits() === 1, { frames: w.frames, hits });
        w.end();
        await w.closed;
      }
    } finally { codeOverride = undefined; await d.close(); }
  });

  // ---- L16: a sign-in denied at the verification page reaches the terminal as a typed refusal ----
  await cell("L16 a denied sign-in through the CLI", async () => {
    resetScripted();
    const { paths, rt, home } = fresh();
    tokenOverride = { status: 400, body: JSON.stringify({ error: "access_denied" }) };
    const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
    try {
      const run = await runCli(rt, sBase);
      let doc: Record<string, any> = {};
      try { doc = JSON.parse(run.out) as Record<string, any>; } catch { /* reported below */ }
      check("L16 exit 2, refused PERMISSION_DENIED with native code DENIED", run.status === 2 && doc.outcome === "refused" && doc.error?.code === "PERMISSION_DENIED" && JSON.stringify(doc).includes("DENIED"), { status: run.status, out: run.out.slice(0, 400) });
      check("L16 a denied sign-in retains its command and provider target", doc.command === "daemon login" && doc.target?.idp === sBase, doc);
      check("L16 nothing persisted", !sessionSaved(home));
    } finally { await d.close(); }
  });
  await cell("L17 malformed session records stay inside the typed cache boundary", async () => {
    const cases: Array<[string, string, unknown]> = [
      ["null", sBase, null],
      ["array", sBase, []],
      ["string", sBase, SENTINEL],
      ["empty token", sBase, { token: "", expiresAt: 1 }],
      ["wrong token type", sBase, { token: 7, expiresAt: 1 }],
      ["missing expiry", sBase, { token: SENTINEL }],
      ["wrong expiry type", sBase, { token: SENTINEL, expiresAt: "tomorrow" }],
      ["unnormalized provider", `${sBase}/`, { token: SENTINEL, expiresAt: 1 }],
      ["invalid provider", "not-a-provider-url", { token: SENTINEL, expiresAt: 1 }],
    ];
    for (const [name, idp, session] of cases) {
      resetScripted();
      const { paths, rt, home } = fresh();
      mkdirSync(home, { mode: 0o700 });
      const bytes = JSON.stringify({ ver: 1, sessions: { [idp]: session } });
      const path = join(home, "idp-sessions.json");
      writeFileSync(path, bytes, { mode: 0o600 });
      const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home });
      try {
        const run = await runCli(rt, sBase);
        const doc = JSON.parse(run.out) as Record<string, any>;
        check(`L17 ${name}: CLI refuses with cache diagnosis and recovery`, run.status === 2 && doc.outcome === "refused" && doc.error?.code === "DEPENDENCY_UNAVAILABLE" && doc.error?.message.includes("idp-sessions.json") && doc.error?.remedy.includes("restore"), { status: run.status });
        const w = await wire(paths.socket);
        try {
          w.send({ v: 1, id: rid(), op: "spaces", refresh: true });
          const reply = await w.next((frame) => frame.ok === false);
          const error = reply.error as Record<string, unknown>;
          check(`L17 ${name}: spaces preserves cache diagnosis and recovery`, error.code === "DEPENDENCY_UNAVAILABLE" && String(error.message).includes("idp-sessions.json") && String(error.remedy).includes("restore"));
        } finally { w.end(); await w.closed; }
        check(`L17 ${name}: no provider requests, cache unchanged, no secret output`, totalHits() === 0 && readFileSync(path, "utf8") === bytes && !existsSync(join(home, "space-catalogs.json")) && !run.out.includes(SENTINEL) && !run.err.includes(SENTINEL));
      } finally { await d.close(); }
    }
  });

  // ---- L20: the note on MCP servers from Cloud ----
  await cell("L20 a second account in the daemon's own session dir", async () => {
    resetScripted();
    const { paths, home } = fresh();
    const signIn = async () => {
      const d = await serveDaemon({ paths, version: "x", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
      try {
        approved = true;
        const a = await wire(paths.socket);
        a.send({ v: 1, id: rid(), op: "login-start", idp: sBase });
        const result = resultOf(await a.next(isResult, 10000));
        a.end();
        return result;
      } finally { await d.close(); }
    };
    const alone = await signIn();
    check("L20 one account says nothing", alone.outcome === "signed-in" && alone.mcpNotice === undefined, alone);
    saveIdpSession(home, "https://other.example.test/api/auth", { token: "not-a-token", expiresAt: 4_000_000_000, sub: "another-person" });
    const second = await signIn();
    check("L20 a second one says that agents don't accept them (control: one said nothing)", second.outcome === "signed-in" && /^More than one account is signed in/.test(String(second.mcpNotice)), second);
  });
} catch (e) {
  fail++;
  console.error("  ✗ smoke crashed:", e instanceof Error ? (e.stack ?? e.message) : e);
} finally {
  idpServer.close();
  scripted.close();
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nDAEMON LOGIN SMOKE ${fail === 0 ? "OK" : "FAILED"}  (${pass} passed, ${fail} failed)`);
emitSentinel({ passed: pass, failed: fail });
process.exit(fail === 0 ? 0 : 1);
