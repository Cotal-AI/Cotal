/** A sign-out that keeps the Cloud session alive first ends the app's Cloud sessions, against a local stand-in for Cloud. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import * as auth from "@cotal-ai/auth";
import { loadIdpSession, saveIdpSession, signOutIdpSession } from "@cotal-ai/auth";
import { peerCredentials } from "@cotal-ai/seat";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { recordMesh, spaceSegment } from "@cotal-ai/workspace";
import { logoutViaDaemon } from "../daemon/client.js";
import { runDesktopBridge } from "../daemon/desktop.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { runStoppedDaemonLogout } from "../daemon/logout-computer.js";
import { serveDaemon } from "../daemon/server.js";

if (process.platform !== "linux") skipSuite("daemon-local-signout-ends-cloud smoke: Linux only");

type Outcome = { kind: "ended"; count?: number } | { kind: "refused"; status: number } | { kind: "not-reached" } | { kind: "not-applicable" };
const endCloud = (idp: string, token: string): Promise<Outcome> => {
  const run = (auth as unknown as Record<string, unknown>).endCloudSessions;
  if (typeof run !== "function") return Promise.reject(new Error("endCloudSessions is not exported by @cotal-ai/auth"));
  return run(idp, token) as Promise<Outcome>;
};

const CLOUD = "https://cotal.cloud/api/auth";
const OLD_CLOUD = "https://cloud.cotal.ai/api/auth";
const TOKEN = `term~1234~${"aB3_-".repeat(9).slice(0, 43)}`;
const SIGN_IN_HEADER = /^Bearer term~\d+~[A-Za-z0-9_-]{43}$/;
const END = "/handoff/sessions/end";
const root = mkdtempSync(join(tmpdir(), "dlsec-"));
const savedEnv = new Map([...["HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "DO_NOT_TRACK"], ...Object.keys(process.env).filter(key => key.startsWith("COTAL_"))]
  .map(key => [key, process.env[key]] as const));
const expiresAt = Math.floor(Date.now() / 1000) + 3600;
const cloudSession = { token: TOKEN, sub: "owner-cloud", expiresAt };
const otherSession = { token: "other-signin-token-77aa", sub: "owner-other", expiresAt };
const peerUid = (socket: Parameters<typeof peerCredentials>[0]) => peerCredentials(socket).uid;

type Mode = "ok" | "odd" | "unauthorized" | "unavailable" | "unexpected" | "redirect" | "slow" | "hang";
type Hit = { path: string; method: string; authorization: string | undefined; bodyBytes: number; signInOnDisk: boolean; finished: boolean; closed: boolean };
let mode: Mode = "ok";
let network: "up" | "refused" | "unresolved" = "up";
let base = "";
let deadPort = 0;
let expectRevokes = 0;
let signInOnDisk = () => false;
const hits: Hit[] = [];
const endHits = () => hits.filter(hit => hit.path.endsWith("/end"));

/** Every request the process made through fetch, in order, as the service and the sign-out made it. */
type Entry = { method: string; url: string; who: string; name: string };
const trail: Entry[] = [];
const endCalls = () => trail.filter(entry => entry.name === "end call");

const whose = (header: string | null) => header === `Bearer ${TOKEN}` ? "cloud sign-in" : header === `Bearer ${otherSession.token}` ? "other sign-in" : header === null ? "no sign-in" : "other value";

/** The requests a running service makes by itself are named here: it polls each saved sign-in's computer route and, on a bare 401, asks the token route. A request that is none of these, the end call or an ordinary revoke fails its cell. */
function nameOf(method: string, url: string): string {
  let path = "";
  try { path = new URL(url).pathname; } catch { /* an address that does not parse is unnamed */ }
  if (method === "POST" && path.endsWith("/handoff/sessions/end")) return "end call";
  if (method === "POST" && path.endsWith("/sign-out")) return "revoke";
  if ((method === "PUT" || method === "GET") && /^\/api\/cli\/machines\/[0-9a-f-]{36}(\/spaces)?$/.test(path)) return "account poll";
  if (method === "GET" && path.endsWith("/token")) return "token check";
  return "unnamed";
}

const provider = createServer((req, res) => {
  const hit: Hit = { path: req.url ?? "", method: req.method ?? "", authorization: req.headers.authorization, bodyBytes: 0, signInOnDisk: signInOnDisk(), finished: false, closed: false };
  hits.push(hit);
  req.on("data", (chunk: Buffer) => { hit.bodyBytes += chunk.length; });
  res.on("close", () => { hit.finished = res.writableFinished; hit.closed = true; });
  const send = (status: number, body: string) => { res.writeHead(status, { "content-type": "application/json" }).end(body); };
  if (hit.path.endsWith("/elsewhere/target")) return send(200, "{}");
  if (!SIGN_IN_HEADER.test(hit.authorization ?? "")) return send(401, '{"error":"invalid_session"}');
  if (mode === "ok") return send(200, '{"ended":2}');
  if (mode === "odd") return send(200, "not json");
  if (mode === "unauthorized") return send(401, '{"error":"invalid_session"}');
  if (mode === "unavailable") return send(503, '{"error":"temporarily_unavailable"}');
  if (mode === "unexpected") return send(418, "{}");
  if (mode === "redirect") { res.writeHead(302, { location: `${base}/elsewhere/target` }).end(); return; }
  if (mode === "slow") { setTimeout(() => send(200, '{"ended":1}'), 300); return; }
});

const realFetch = globalThis.fetch;
const standIn = new Map([[`${CLOUD}${END}`, "/cotal.cloud/end"], [`${OLD_CLOUD}${END}`, "/cloud.cotal.ai/end"], [`${CLOUD}/sign-out`, "/cotal.cloud/sign-out"]]);
globalThis.fetch = async (input, init) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  trail.push({ method, url, who: whose(new Headers(init?.headers).get("authorization")), name: nameOf(method, url) });
  const route = standIn.get(url);
  if (route) {
    if (network === "unresolved") throw Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("getaddrinfo ENOTFOUND cotal.cloud"), { code: "ENOTFOUND" }) });
    return realFetch(network === "refused" ? `http://127.0.0.1:${deadPort}${route}` : `${base}${route}`, init);
  }
  if (url.startsWith(`${base}/`)) return realFetch(input, init);
  throw new TypeError(`blocked by the test: ${url}`);
};

let failed = 0;
let fixtureNumber = 0;

function fixture(idp: string = CLOUD, saved = true) {
  const home = join(root, String(++fixtureNumber));
  const runtime = join(home, "rt");
  const config = join(home, "config");
  for (const dir of [home, runtime, config]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  process.env.COTAL_HOME = home;
  Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off" });
  const otherIdp = `${base}/other/auth`;
  const paths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime });
  if (saved) saveIdpSession(home, idp, cloudSession);
  saveIdpSession(home, otherIdp, otherSession);
  signInOnDisk = () => { try { return loadIdpSession(home, idp)?.token === TOKEN; } catch { return false; } };
  async function request(options: Record<string, unknown> = { stopAgents: true, localOnly: true }) {
    const output = new PassThrough();
    let text = "";
    output.setEncoding("utf8").on("data", chunk => { text += chunk; });
    await runDesktopBridge({ version: "0.188.0", resolveTarget: () => ({ paths, home }), peerUid,
      input: Readable.from([`${JSON.stringify({ op: "logout", idp, ...options })}\n`]), output });
    return JSON.parse(text.trim().split("\n").at(-1)!) as { ok: boolean; result?: Record<string, unknown>; error?: { code?: string; message?: string } };
  }
  const damage = () => {
    mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, "daemon", "account-spaces.json"), "{damaged", { mode: 0o600 });
  };
  const space = (name: string) => {
    const owner = createHash("sha256").update(`${new URL(idp).origin}\0${cloudSession.sub}`).digest("hex");
    recordMesh({ space: name, server: "nats://127.0.0.1:1", root: home, mode: "user", origin: "catalog", catalogOwner: owner,
      userAuth: { provider: "cotal", idp: { url: idp, issuer: idp, audience: "cotal" } }, ts: new Date().toISOString() });
    const dir = join(home, "daemon", spaceSegment(name));
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    return dir;
  };
  const start = () => serveDaemon({ paths, sessionDir: home, version: "0.188.0", peerUid });
  return { home, idp, otherIdp, paths, request, damage, space, start };
}

type Fixture = ReturnType<typeof fixture>;

async function signOut(f: Fixture, running = true, options?: Record<string, unknown>) {
  const daemon = running ? await f.start() : undefined;
  try {
    f.damage();
    return await f.request(options);
  } finally { await daemon?.close(); }
}

function expectCleared(f: Fixture) {
  assert.equal(loadIdpSession(f.home, f.idp), undefined, "the sign-in is forgotten");
  assert.equal(loadIdpSession(f.home, f.otherIdp)?.token, otherSession.token, "another sign-in is untouched");
}

function expectSignedOut(reply: Awaited<ReturnType<Fixture["request"]>>, f: Fixture) {
  assert.equal(reply.ok, true, `expected sign-out, got ${reply.error?.code}: ${reply.error?.message}`);
  assert.equal(reply.result?.serverRevoked, false);
  assert.equal(reply.result?.localLoginCleared, true);
  expectCleared(f);
}

function expectNoEndCall() {
  assert.equal(endCalls().length, 0, "no end call was made");
  assert.equal(endHits().length, 0);
}

function expectAttemptedNotReached(attempts: number) {
  assert.equal(endCalls().length, attempts, "the call was attempted");
  assert.equal(endHits().length, 0, "nothing reached the server");
}

function expectOneCall(address = "/cotal.cloud/end", url = `${CLOUD}${END}`) {
  assert.deepEqual(endCalls().map(entry => `${entry.method} ${entry.url} ${entry.who}`), [`POST ${url} cloud sign-in`], "one end call, with the Cloud sign-in");
  assert.equal(endHits().length, 1, `expected one call, saw ${endHits().length}`);
  const [hit] = endHits();
  assert.equal(hit!.method, "POST");
  assert.equal(hit!.path, address);
  assert.equal(hit!.authorization, `Bearer ${TOKEN}`);
  assert.equal(hit!.bodyBytes, 0, "no body");
  assert.equal(hit!.signInOnDisk, true, "the sign-in was still saved when Cloud was called");
}

const settle = (ms = 300) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function check(name: string, run: () => Promise<void>) {
  hits.length = 0; trail.length = 0; mode = "ok"; network = "up"; expectRevokes = 0;
  delete process.env.COTAL_IDP_TIMEOUT_MS;
  try {
    await run();
    assert.deepEqual(trail.filter(entry => entry.name === "unnamed").map(entry => `${entry.method} ${entry.url} (${entry.who})`), [], "every request is named");
    assert.equal(trail.filter(entry => entry.name === "revoke").length, expectRevokes, "only an ordinary sign-out revokes");
    const ended = trail.findIndex(entry => entry.name === "end call");
    if (ended >= 0) assert.deepEqual(trail.slice(ended + 1).filter(entry => entry.name !== "end call" && entry.who === "cloud sign-in").map(entry => `${entry.method} ${entry.url}`), [], "nothing carries the Cloud sign-in after the end call");
    console.log(`PASS ${name}`);
  } catch (error) { failed++; console.error(`FAIL ${name}:`, error instanceof Error ? error.message : error); }
}

async function timed<T>(run: () => Promise<T>): Promise<{ value: T; ms: number }> {
  const started = Date.now();
  const value = await run();
  return { value, ms: Date.now() - started };
}

function files(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    const stat = lstatSync(path);
    return stat.isDirectory() ? files(path) : stat.isFile() ? [path] : [];
  });
}

try {
  await new Promise<void>((resolve, reject) => { provider.once("error", reject); provider.listen(0, "127.0.0.1", resolve); });
  const address = provider.address();
  assert(address && typeof address !== "string");
  base = `http://127.0.0.1:${address.port}`;
  const probe = createServer();
  await new Promise<void>(resolve => probe.listen(0, "127.0.0.1", resolve));
  deadPort = (probe.address() as { port: number }).port;
  await new Promise<void>(resolve => probe.close(() => resolve()));

  await check("app-ends-session-before-forgetting", async () => {
    const f = fixture();
    expectSignedOut(await signOut(f), f);
    expectOneCall();
  });

  await check("app-stopped-service-ends-session", async () => {
    const f = fixture();
    expectSignedOut(await signOut(f, false), f);
    expectOneCall();
  });

  await check("app-call-goes-to-the-address-the-sign-in-is-saved-under", async () => {
    const f = fixture(OLD_CLOUD);
    expectSignedOut(await signOut(f), f);
    expectOneCall("/cloud.cotal.ai/end", `${OLD_CLOUD}${END}`);
  });

  await check("app-another-host-gets-no-call", async () => {
    const f = fixture(`${base}/api/auth`);
    expectSignedOut(await signOut(f), f);
    expectNoEndCall();
  });

  await check("app-no-network-refused", async () => {
    network = "refused";
    const f = fixture();
    expectSignedOut(await signOut(f), f);
  });

  await check("app-no-network-unresolved", async () => {
    network = "unresolved";
    const f = fixture();
    expectSignedOut(await signOut(f), f);
    expectAttemptedNotReached(1);
  });

  await check("app-slow-server-past-the-bound", async () => {
    mode = "hang";
    const f = fixture();
    process.env.COTAL_IDP_TIMEOUT_MS = "60000";
    const { value: reply, ms } = await timed(() => signOut(f));
    expectSignedOut(reply, f);
    assert.equal(endCalls().length, 1);
    assert.equal(endHits().length, 1, "the request reached the stand-in");
    assert(ms >= 4000 && ms < 8000, `the sign-out waited ${ms} ms for a server that never answers`);
    await settle();
    assert.equal(endHits()[0]!.finished, false);
    assert.equal(endHits()[0]!.closed, true, "the request was cut, not left open");
  });

  for (const [name, reply] of [["401-invalid-session", "unauthorized"], ["503-temporarily-unavailable", "unavailable"]] as const) {
    await check(`app-reply-${name}-ends-nothing-and-is-not-retried`, async () => {
      mode = reply;
      const f = fixture();
      expectSignedOut(await signOut(f), f);
      await settle(500);
      expectOneCall();
    });
  }

  await check("app-reply-with-a-count-leaves-the-sign-out-reply-as-it-was", async () => {
    const control = fixture(`${base}/api/auth`);
    const expected = await signOut(control);
    expectSignedOut(expected, control);
    expectNoEndCall();
    const f = fixture();
    const reply = await signOut(f);
    expectSignedOut(reply, f);
    expectOneCall();
    assert.deepEqual(reply, expected);
  });

  await check("app-an-unexpected-status-changes-nothing-and-is-not-retried", async () => {
    mode = "unexpected";
    const f = fixture();
    expectSignedOut(await signOut(f), f);
    await settle(500);
    expectOneCall();
  });

  await check("app-a-redirect-is-not-followed", async () => {
    mode = "redirect";
    const f = fixture();
    expectSignedOut(await signOut(f), f);
    await settle();
    expectOneCall();
    assert.equal(hits.filter(hit => hit.path.includes("/elsewhere/")).length, 0);
  });

  await check("app-one-request-and-no-code-request-while-the-call-runs", async () => {
    mode = "slow";
    const f = fixture();
    expectSignedOut(await signOut(f), f);
    expectOneCall();
    assert.deepEqual(trail.filter(entry => entry.url.includes("/handoff/code")), [], "no code request");
  });

  await check("app-the-sign-in-is-not-written-or-printed", async () => {
    const f = fixture();
    const seen: string[] = [];
    const { write: out } = process.stdout, { write: err } = process.stderr;
    const take = (chunk: unknown) => { seen.push(String(chunk)); return true; };
    process.stdout.write = take as unknown as typeof process.stdout.write;
    process.stderr.write = take as unknown as typeof process.stderr.write;
    let reply: Awaited<ReturnType<Fixture["request"]>>;
    try { reply = await signOut(f); } finally { process.stdout.write = out; process.stderr.write = err; }
    expectSignedOut(reply, f);
    expectOneCall();
    assert.equal(seen.some(text => text.includes(TOKEN)), false, "never printed");
    assert.equal(JSON.stringify(reply).includes(TOKEN), false, "never in the reply");
    assert.deepEqual(files(f.home).filter(path => readFileSync(path, "utf8").includes(TOKEN)), [], "never in a file after the sign-out");
  });

  await check("app-the-bound-cannot-be-changed-from-the-environment", async () => {
    mode = "slow";
    const f = fixture();
    process.env.COTAL_IDP_TIMEOUT_MS = "1";
    expectSignedOut(await signOut(f), f);
    await settle();
    expectOneCall();
    assert.equal(endHits()[0]!.finished, true, "the call waited for the answer");
  });

  await check("app-no-call-when-the-local-files-are-readable-again", async () => {
    const f = fixture();
    const daemon = await f.start();
    try {
      assert.equal((await f.request()).ok, false);
      assert.equal(loadIdpSession(f.home, f.idp)?.token, TOKEN);
    } finally { await daemon.close(); }
    expectNoEndCall();
  });

  await check("app-no-call-when-a-space-cannot-be-disconnected", async () => {
    const f = fixture();
    const dir = f.space("partial-space");
    writeFileSync(join(dir, "service-connect.json"), JSON.stringify({ v: 1, space: "partial-space" }), { mode: 0o600 });
    mkdirSync(join(dir, "register-request.json"), { mode: 0o700 });
    assert.equal((await signOut(f)).ok, false);
    assert.equal(loadIdpSession(f.home, f.idp)?.token, TOKEN, "the sign-in is kept");
    expectNoEndCall();
  });

  await check("app-no-call-and-nothing-else-changes-when-already-signed-out", async () => {
    const f = fixture(CLOUD, false);
    const reply = await signOut(f);
    assert.equal(reply.ok, true);
    assert.equal(reply.result?.localLogin, "absent");
    assert.equal(reply.result?.serverRevoked, null);
    assert.equal(loadIdpSession(f.home, f.otherIdp)?.token, otherSession.token);
    expectNoEndCall();
  });

  await check("command-line-local-with-a-running-service-ends-session", async () => {
    const f = fixture();
    const daemon = await f.start();
    try {
      const reply = await logoutViaDaemon({ paths: f.paths, peerUid, idp: CLOUD, local: true, stopAgents: true });
      assert.equal(reply.ok, true, JSON.stringify(reply));
      assert(reply.ok && "serverRevoked" in reply.result && reply.result.serverRevoked === false);
    } finally { await daemon.close(); }
    expectCleared(f);
    expectOneCall();
  });

  await check("command-line-local-with-a-stopped-service-ends-session", async () => {
    const f = fixture();
    const outcome = await runStoppedDaemonLogout({ paths: f.paths, home: f.home, idp: CLOUD, local: true, stopAgents: true });
    assert.equal(outcome.ok, true, JSON.stringify(outcome));
    expectCleared(f);
    expectOneCall();
  });

  await check("command-line-local-without-a-service-ends-session", async () => {
    const f = fixture();
    const result = await signOutIdpSession({ dir: f.home, idp: CLOUD, local: true });
    assert.equal("localLoginCleared" in result && result.localLoginCleared, true);
    expectCleared(f);
    expectOneCall();
  });

  await check("command-line-local-completes-with-no-network-and-with-no-answer", async () => {
    network = "refused";
    const refusedFixture = fixture();
    await signOutIdpSession({ dir: refusedFixture.home, idp: CLOUD, local: true });
    expectCleared(refusedFixture);
    network = "up"; mode = "hang";
    const f = fixture();
    const { ms } = await timed(() => signOutIdpSession({ dir: f.home, idp: CLOUD, local: true }));
    expectCleared(f);
    assert(ms >= 4000 && ms < 8000, `the sign-out waited ${ms} ms for a server that never answers`);
  });

  await check("command-line-local-already-signed-out-makes-no-call", async () => {
    const f = fixture(CLOUD, false);
    const result = await signOutIdpSession({ dir: f.home, idp: CLOUD, local: true });
    assert.equal("localLogin" in result && result.localLogin, "absent");
    expectNoEndCall();
    assert.deepEqual(trail, [], "no service runs here, so no request of any kind");
  });

  await check("command-line-ordinary-sign-out-revokes-and-does-not-call-the-end-route", async () => {
    expectRevokes = 1;
    const f = fixture();
    await signOutIdpSession({ dir: f.home, idp: CLOUD, local: false });
    expectCleared(f);
    assert.deepEqual(endHits(), []);
  });

  await check("outcome-ended-with-its-count", async () => {
    assert.deepEqual(await endCloud(CLOUD, TOKEN), { kind: "ended", count: 2 });
    assert.equal(endHits().length, 1);
    assert.equal(endHits()[0]!.authorization, `Bearer ${TOKEN}`);
    assert.equal(endHits()[0]!.bodyBytes, 0);
  });

  await check("outcome-ended-when-the-reply-has-no-count", async () => {
    mode = "odd";
    assert.deepEqual(await endCloud(CLOUD, TOKEN), { kind: "ended" });
  });

  for (const [name, reply, status] of [["401", "unauthorized", 401], ["503", "unavailable", 503]] as const) {
    await check(`outcome-refused-on-${name}`, async () => {
      mode = reply;
      assert.deepEqual(await endCloud(CLOUD, TOKEN), { kind: "refused", status });
      await settle();
      assert.equal(endHits().length, 1);
    });
  }

  await check("outcome-not-reached-on-a-redirect", async () => {
    mode = "redirect";
    assert.deepEqual(await endCloud(CLOUD, TOKEN), { kind: "not-reached" });
    await settle();
    assert.equal(endHits().length, 1);
    assert.equal(hits.filter(hit => hit.path.includes("/elsewhere/")).length, 0);
  });

  await check("outcome-not-reached-on-an-unexpected-status", async () => {
    mode = "unexpected";
    assert.deepEqual(await endCloud(CLOUD, TOKEN), { kind: "not-reached" });
    assert.equal(endHits().length, 1);
  });

  await check("outcome-an-older-sign-in-is-sent-and-answered-401", async () => {
    assert.deepEqual(await endCloud(CLOUD, "older-style-sign-in-token"), { kind: "refused", status: 401 });
    assert.equal(endHits().length, 1, "no check of the sign-in's shape on this computer");
  });

  await check("outcome-not-reached-with-no-network", async () => {
    for (const down of ["refused", "unresolved"] as const) {
      network = down;
      assert.deepEqual(await endCloud(CLOUD, TOKEN), { kind: "not-reached" });
    }
    expectAttemptedNotReached(2);
  });

  await check("outcome-not-applicable-for-another-address", async () => {
    for (const idp of [`${base}/api/auth`, "https://idp.example.com/api/auth", "http://cotal.cloud/api/auth", "https://cotal.cloud/other/auth", "not an address"]) {
      assert.deepEqual(await endCloud(idp, TOKEN), { kind: "not-applicable" }, idp);
    }
    assert.deepEqual(trail, [], "no request was made, not even a refused one");
  });

  await check("outcome-not-applicable-is-not-a-failed-call", async () => {
    network = "refused";
    assert.deepEqual(await endCloud("https://idp.example.com/api/auth", TOKEN), { kind: "not-applicable" });
    assert.equal(trail.length, 0, "another address makes no request");
    assert.deepEqual(await endCloud(CLOUD, TOKEN), { kind: "not-reached" });
    assert.equal(endCalls().length, 1, "the Cloud address does");
  });

  await check("outcome-not-reached-past-the-bound", async () => {
    mode = "hang";
    process.env.COTAL_IDP_TIMEOUT_MS = "60000";
    const { value, ms } = await timed(() => endCloud(CLOUD, TOKEN));
    assert.deepEqual(value, { kind: "not-reached" });
    assert(ms >= 4000 && ms < 8000, `waited ${ms} ms`);
  });
} finally {
  globalThis.fetch = realFetch;
  provider.closeAllConnections();
  await new Promise<void>(resolve => provider.close(() => resolve()));
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
}
if (failed) process.exitCode = 1;
