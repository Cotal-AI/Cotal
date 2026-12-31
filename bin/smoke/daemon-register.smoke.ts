/**
 * `cotal daemon register` (A2b.2): live, red-first cells against a REAL stock auth service with
 * `serviceEndpoints` on, in an owned sandbox.
 *
 * The sandbox uses public exports only:
 *  - a JWT-permission loopback `nats-server` configured by stock `serverConfig`;
 *  - stock `startAuthService({ publicFace, serviceEndpoints })` over an in-memory injected store
 *    seeded by stock `ensureCalloutAuth`, `ensureIssuer`, `ensureOwnerSecret` and `saveServiceKeys`;
 *  - a loopback signed-JWT IdP (jose EdDSA, resolved from the auth package).
 * The participant is registered from the discovery bundle the real public face serves. The daemon is
 * the shipped `serveDaemon`, reached over its real unix socket.
 *
 * Approval stays real and separate. The daemon never calls `decide` or `name-bind`. The FIXTURE plays
 * the space operator and owner through the stock host handle, as the stock service-serving smoke does.
 * That is fixture authority over a fixture space, not a human decision.
 *
 * Cells (each asserts counts):
 *  R1  `register` on the ON space (with no prior connect-check) answers `approval-required` with a
 *      proposal id; exactly 1 POST reached the authority route; the requestId was persisted;
 *  R2  a second `register` before any decision replays the SAME requestId: still approval-required
 *      with the same proposal, and still one proposal at the host;
 *  R3  the operator binds the name and the owner approves through the stock host; the daemon's
 *      replay of the same request answers `registered`, with a witness bound to the daemon's instance,
 *      endpoint and pinned account. Nothing is activated and no bearer is held;
 *  R4  a daemon restart reuses the persisted requestId (no fresh key), and the replay is still
 *      `registered`;
 *  R5  the OFF space (stock default, no serviceEndpoints) answers `unsupported-by-space` with 0 POST
 *      and no identity written;
 *  R6  the owner refuses a proposal for a second space: the daemon reports refused/proposal-refused,
 *      and the persisted requestId is unchanged;
 *  R7  register for a space this machine has not registered: the readiness check (A2b.1) runs first
 *      and stops it with not-registered, 0 requests to any space;
 *  R8  closed contract: register without space, or with an unknown field, is refused with its typed
 *      code and 0 requests;
 *  R9  no frame and no CLI output carries the IdP session, an IdP JWT, an access bearer or a
 *      renewal proof; no manager-instance file appears;
 *  R10 `cotal daemon register --space <s> --json` through the composition root prints the daemon's
 *      outcome.
 *  R11 (B1) the machine's IdP session is rejected (expired or revoked) before the first send: the
 *      daemon reports not-signed-in with the fixed sign-in sentence, never unconfirmed; 0 POST; the
 *      CLI refuses AUTH_REQUIRED (exit 2);
 *  R12 damaged local identity and registration records refuse CONFLICT / LOCAL_STATE_ERROR,
 *      stay byte-identical, disclose no stored text and send 0 POST; restoring the original records
 *      recovers the same identities. A real authority outage remains a dependency refusal;
 *  R15 a registration that an uninstall removes, registered and not connected: the advice names it, and its
 *      commands in their order bring it back after a new approval. `service-connect` alone doesn't;
 *  R13 (B2) schema: an answer carrying an unknown denial reason, an unknown pending phase or a
 *      proposal id of the wrong shape yields only fixed text in the frame. The CLI's only input is
 *      that frame, so its output cannot carry the remote text either.
 *
 * Run: tsx bin/smoke/daemon-register.smoke.ts   (Linux only; needs nats-server)
 */
import assert from "node:assert/strict";
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect as netConnect, type AddressInfo, type Socket } from "node:net";
import { existsSync, mkdtempSync, chmodSync, mkdirSync, rmSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { peerCredentials } from "@cotal-ai/seat";
import {
  composeSpaceAuth, createBrokerAuth, createSpaceAccountAuth, isReachable, mintCreds, mintLifecycleUid, mkSecretDir, newIdentity, serverConfig, setupSpaceStreams,
  writeSecretFileAtomic, type SecretStore,
} from "@cotal-ai/core";
import {
  deriveOwnerForIdpSubject, ensureCalloutAuth, ensureIssuer, ensureOwnerSecret, ensurePinnedIdp, grantActor, loadOwnerSecret, saveIdpSession,
  saveServiceKeys, startAuthService, type AuthServiceHandle,
} from "@cotal-ai/auth";
import { recordMesh, userAuthStateDir, type MeshEntry } from "@cotal-ai/workspace";
import { assertSmokeTelemetryOff, freePort, killAndAwaitExit, skipSuite, smokeTelemetryOff, teardownOnSignal, SMOKE_BROKER_TOKEN, privateUserHome } from "@cotal-ai/smoke-kit";
import { daemonPaths, daemonPathsFor } from "../daemon/endpoint.js";
import { serveDaemon } from "../daemon/server.js";
import { registerAnswer } from "../daemon/register.js";
import { removedRegistrations } from "../daemon/install-service-node.js";
import { removeAllServiceRecords } from "../daemon/service-records.js";
privateUserHome();

if (process.platform !== "linux") skipSuite(`daemon-register smoke: Linux only; skipped on ${process.platform}`);
const scratchParent = process.env.COTAL_DAEMON_SMOKE_TMP ?? tmpdir();
// The CLI children get no mesh identity or connection material from whatever runs this suite.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
Object.assign(process.env, smokeTelemetryOff);

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const authRequire = createRequire(join(repo, "implementations", "auth", "package.json"));
// jose is a dependency of implementations/auth, not of this package; resolve it from its owner, as the
// daemon-login smoke resolves better-auth. Typed structurally for what this file uses.
type Jose = {
  generateKeyPair(alg: string): Promise<{ publicKey: CryptoKey; privateKey: CryptoKey }>;
  exportJWK(key: CryptoKey): Promise<Record<string, unknown>>;
  SignJWT: new (payload: Record<string, unknown>) => {
    setProtectedHeader(h: Record<string, unknown>): any; setIssuer(v: string): any; setAudience(v: string): any; setSubject(v: string): any;
    setIssuedAt(v: number): any; setExpirationTime(v: number): any; sign(k: CryptoKey): Promise<string>;
  };
};
const { SignJWT, exportJWK, generateKeyPair } = await import(pathToFileURL(authRequire.resolve("jose")).href) as Jose;
const peerUid = (s: Socket) => peerCredentials(s).uid;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, JSON.stringify(extra ?? "")?.slice(0, 600)); }
};
async function cell(title: string, body: () => Promise<void>): Promise<void> {
  console.log(title);
  try { await body(); } catch (e) { fail++; console.log(`  ✗ FAIL: ${title} crashed: ${e instanceof Error ? e.message : String(e)}`.slice(0, 600)); }
}
type Frame = Record<string, unknown>;
let seq = 0;
async function ask(socket: string, req: Frame, ms = 40_000): Promise<Frame> {
  const sock = netConnect(socket);
  await new Promise<void>((res, rej) => { sock.once("connect", () => res()); sock.once("error", rej); });
  const id = `g${++seq}`;
  sock.write(`${JSON.stringify({ v: 1, id, ...req })}\n`);
  sock.setEncoding("utf8");
  let buf = "";
  try {
    return await new Promise<Frame>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`no reply within ${ms}ms; got ${buf.slice(0, 300)}`)), ms);
      sock.on("data", (c: string) => { buf += c; const nl = buf.indexOf("\n"); if (nl !== -1) { clearTimeout(t); resolve(JSON.parse(buf.slice(0, nl)) as Frame); } });
      sock.once("error", (e) => { clearTimeout(t); reject(e); });
    });
  } finally { sock.destroy(); }
}
const resultOf = (f: Frame) => (f.result ?? {}) as Record<string, any>;
const errorOf = (f: Frame) => (f.error ?? {}) as Record<string, unknown>;

class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  constructor(readonly identity: { kind: "injected"; coordinate: string }) {}
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}

// ---------- owned sandbox ----------
const root = mkdtempSync(join(scratchParent, "cdr-"));
chmodSync(root, 0o700);
const home = join(root, "home"), participant = join(root, "participant"), rtDir = join(root, "rt"), jsDir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}a2b2-js-`));
for (const d of [home, participant, rtDir]) mkdirSync(d, { mode: 0o700 });
process.env.COTAL_HOME = home;
const paths = daemonPaths({ XDG_RUNTIME_DIR: rtDir });

// A loopback signed-JWT IdP: /jwks and /token (bearer = the session handle).
const key = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(key.publicKey), kid: "a2b2-idp" };
const SESSION = "a2b2-session-handle-not-a-secret";
const MANAGED_SESSION = "a2b2-managed-session-not-a-secret";
const sessionRequests: string[] = [];
let idpOrigin = "";
const jwtsIssued: string[] = [];
/** R11: the IdP rejects the session handle, as for an expired or revoked session. */
let idpRevoked = false;
const idp = createHttpServer(async (req: IncomingMessage, res: ServerResponse) => {
  res.setHeader("content-type", "application/json");
  if (req.url?.startsWith("/api/cli/machines/") && [SESSION, MANAGED_SESSION].some(session => req.headers.authorization === `Bearer ${session}`)) { res.writeHead(404); return void res.end("{}"); }
  if (req.url === "/api/auth/jwks") return void res.end(JSON.stringify({ keys: [jwk] }));
  if (req.url === "/api/auth/token" && idpRevoked) { res.writeHead(401); return void res.end("{}"); }
  if (req.url === "/api/auth/token" && [SESSION, MANAGED_SESSION].some((session) => req.headers.authorization === `Bearer ${session}`)) {
    sessionRequests.push(req.headers.authorization === `Bearer ${MANAGED_SESSION}` ? "managed" : "default");
    const now = Math.floor(Date.now() / 1000);
    // A valid proof inside the cache's refresh margin makes each activation's session observable.
    const token = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(idpOrigin).setAudience(idpOrigin).setSubject("machine-owner").setIssuedAt(now).setExpirationTime(now + 30).sign(key.privateKey);
    jwtsIssued.push(token);
    return void res.end(JSON.stringify({ token }));
  }
  res.writeHead(401); res.end("{}");
});
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", () => r()));
idpOrigin = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
const idpUrl = `${idpOrigin}/api/auth`;

// Count every request reaching each public face's authority route, through a counting relay.
const hits: Array<{ space: string; method: string; path: string }> = [];
let dropAuthority = false;
async function relay(space: string, target: string): Promise<string> {
  const s = createHttpServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    hits.push({ space, method: req.method ?? "", path: new URL(req.url!, "http://x").pathname });
    if (dropAuthority) { req.socket.destroy(); return; }
    const up = await fetch(`${target}${req.url}`, { method: req.method, headers: { "content-type": req.headers["content-type"] ?? "application/json" }, body: chunks.length ? Buffer.concat(chunks) : undefined, redirect: "manual" });
    const headers: Record<string, string> = {};
    up.headers.forEach((v, k) => { if (k !== "content-length" && k !== "transfer-encoding") headers[k] = v; });
    res.writeHead(up.status, headers);
    res.end(Buffer.from(await up.arrayBuffer()));
  });
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  relays.push(s);
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
}
const relays: ReturnType<typeof createHttpServer>[] = [];
const posts = (space: string) => hits.filter((h) => h.space === space && h.method !== "GET").length;

const broker = await createBrokerAuth("a2b2-broker");
const stamp = Date.now();
const spaces = ["on", "off", "deny"].map((s) => `a2b2-${s}-${stamp}`);
const accounts = await Promise.all(spaces.map((s) => createSpaceAccountAuth(broker, s)));
const handles: AuthServiceHandle[] = [];
let nats: ChildProcess | undefined, release: (() => void) | undefined;
const fixture = { owner: "" };

try {
  const ctx = await Promise.all(spaces.map(async (space, i) => {
    const auth = composeSpaceAuth(broker, accounts[i]!);
    const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
    const callout = await ensureCalloutAuth(store, { space, operatorSeed: broker.operator.seed!, accountPub: auth.account.pub });
    await ensureIssuer(store, space); await ensureOwnerSecret(store, space);
    await saveServiceKeys(store, space, { dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed! } });
    const stateDir = join(root, `state-${i}`); mkdirSync(stateDir, { mode: 0o700 });
    ensurePinnedIdp(stateDir, idpUrl);
    return { space, auth, store, stateDir, callout };
  }));
  const port = await freePort();
  const servers = `nats://127.0.0.1:${port}`;
  writeFileSync(join(jsDir, "server.conf"), serverConfig(broker, accounts, { transport: { kind: "plaintext" }, port, storeDir: jsDir, extraAccounts: ctx.map((c) => ({ pub: c.callout.account.pub, jwt: c.callout.account.jwt })) }));
  nats = spawn("nats-server", ["-c", join(jsDir, "server.conf")], { stdio: "ignore" });
  release = teardownOnSignal(nats, jsDir);
  for (let i = 0; i < 50 && !(await isReachable(servers)); i++) await sleep(200);
  for (const c of ctx) await setupSpaceStreams({ servers, space: c.space, creds: await mintCreds(c.auth, newIdentity(), "provisioner") });

  // The owner's interactive row, derived exactly as the stock service derives it.
  for (const c of ctx) {
    const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(c.store, c.space))!, idpOrigin, "machine-owner");
    grantActor(c.stateDir, { owner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
    if (c === ctx[0]) fixture.owner = owner;
  }
  const svc = await Promise.all(ctx.map((c, i) => startAuthService({ context: { accountPublicKey: c.auth.account.pub, lifecycleUid: mintLifecycleUid() }, space: c.space, servers,
    store: c.store, storeIdentity: c.store.identity, stateDir: c.stateDir, publicFace: { port: 0, trustedProxy: false },
    ...(i === 1 ? {} : { serviceEndpoints: { startup: { kind: "normal" as const } } }) })));
  handles.push(...svc);

  // The participant records each space from the bundle the real public face serves, behind a counting relay.
  for (const [i, c] of ctx.entries()) {
    const face = await relay(c.space, svc[i]!.publicUrl!.replace(/\/$/, ""));
    const bundle = await (await fetch(`${svc[i]!.publicUrl!.replace(/\/$/, "")}/.well-known/cotal-mesh`)).json() as { server: string; userAuth: MeshEntry["userAuth"]; sentinelCreds: string };
    const dir = userAuthStateDir(participant, c.space); mkSecretDir(dir);
    const sentinelCredsPath = join(dir, "sentinel.creds"); writeSecretFileAtomic(sentinelCredsPath, bundle.sentinelCreds);
    recordMesh({ space: c.space, server: bundle.server, root: participant, mode: "user", origin: "manual",
      userAuth: { ...bundle.userAuth!, endpoints: { ...bundle.userAuth!.endpoints, url: face }, remote: true, sentinelCredsPath }, ts: new Date().toISOString() });
  }
  saveIdpSession(home, idpUrl, { token: SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });

  const [ON, OFF, DENY] = spaces as [string, string, string];
  const host = svc[0]!.serviceEndpointHost!, denyHost = svc[2]!.serviceEndpointHost!;
  const operator = { kind: "operator", auditId: "a2b2-fixture-operator" } as const;
  const rid = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const regFile = (space: string) => readdirSync(join(home, "daemon"), { recursive: true }).map(String).find((p) => p.includes(".".concat(Buffer.from(space).toString("hex"))) && p.endsWith("register-request.json"));
  const regRecord = (space: string) => { const f = regFile(space); return f ? JSON.parse(readFileSync(join(home, "daemon", f), "utf8")) as Record<string, unknown> : undefined; };

  let d = await serveDaemon({ paths, version: "0.0.0-smoke", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
  const cli = async (space: string, mode = "register", daemonHome?: string): Promise<{ status: number | null; doc: Record<string, any>; out: string; err: string }> => {
    const env = { ...process.env, XDG_RUNTIME_DIR: rtDir, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
    assertSmokeTelemetryOff(env);
    const child = spawn(join(repo, "node_modules", ".bin", "tsx"), [join(repo, "bin", "cotal.ts"), "daemon", mode, "--space", space, "--json", ...(daemonHome === undefined ? [] : ["--daemon-home", daemonHome])], {
      cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "", err = "";
    child.stdout.on("data", (b) => { out += String(b); }); child.stderr.on("data", (b) => { err += String(b); });
    const status = await Promise.race([new Promise<number | null>((r) => child.once("exit", (c) => r(c))), sleep(40000).then(() => { child.kill("SIGKILL"); return -1; })]);
    let doc: Record<string, any> = {};
    try { doc = JSON.parse(out) as Record<string, any>; } catch { /* reported by the caller */ }
    return { status, doc, out, err };
  };
  try {
    await cell("R7 register for a space this machine has not registered", async () => {
      const before = hits.length;
      const r = await ask(paths.socket, { op: "register", space: "not-registered-here" });
      check("R7 not-registered (the readiness check runs first and stops it)", r.ok === true && resultOf(r).outcome === "not-registered", r);
      check("R7 0 requests reached any space", hits.length === before, hits.slice(before));
    });

    await cell("R11 (B1) the IdP rejects the machine's session before the first send", async () => {
      idpRevoked = true;
      try {
        const before = posts(ON);
        const r = await ask(paths.socket, { op: "register", space: ON });
        check("R11 not-signed-in with the provider-specific sign-in remedy (not unconfirmed)", resultOf(r).outcome === "not-signed-in" && String(resultOf(r).remedy).includes(idpUrl) && /cotal daemon login/.test(String(resultOf(r).remedy)), r);
        const c = await cli(ON);
        check("R11 CLI refuses AUTH_REQUIRED with exit 2", c.status === 2 && c.doc.error?.code === "AUTH_REQUIRED", { status: c.status, out: c.out.slice(0, 400) });
        check("R11 CLI retains the known provider in its remedy", c.doc.error?.remedy?.includes(idpUrl) && !c.out.includes("<url>"), c.doc.error);
        check("R11 0 POST reached the authority route", posts(ON) === before, hits.filter((h) => h.space === ON));
      } finally { idpRevoked = false; }
    });

    let proposalId = "", requestId = "";
    await cell("R1 register asks for approval", async () => {
      const before = posts(ON);
      const r = await ask(paths.socket, { op: "register", space: ON });
      proposalId = resultOf(r).proposalId; requestId = resultOf(r).requestId;
      check("R1 approval-required with a proposal id", resultOf(r).outcome === "approval-required" && typeof proposalId === "string" && proposalId.length > 0, r);
      check("R1 exactly 1 POST reached the authority route", posts(ON) === before + 1 && hits.filter((h) => h.space === ON).at(-1)?.path === "/service-endpoint-authority", hits.filter((h) => h.space === ON));
      const rec = regRecord(ON);
      check("R1 the requestId is persisted and matches the one reported", rec?.requestId === requestId && /^[0-9a-f]{32}$/.test(String(requestId)), rec);
    });

    await cell("R2 replay before a decision", async () => {
      const r = await ask(paths.socket, { op: "register", space: ON });
      check("R2 same requestId and same proposal", resultOf(r).outcome === "approval-required" && resultOf(r).requestId === requestId && resultOf(r).proposalId === proposalId, r);
      const list = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId }, granter: operator } as never) as { state: string };
      check("R2 the host still holds that one proposal", list.state === "present", list);
    });

    await cell("R3 owner approval, then the replay registers", async () => {
      const bound = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "name-bind", granter: operator,
        input: { endpoint: "ai.cotal.machine", owner: fixture.owner, expectedRevision: 0, claimReference: "a2b2-fixture-namespace" } } as never) as { state: string; binding?: { revision: number } };
      const p = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId }, granter: operator } as never) as { state: string; record?: { revision: number } };
      const decided = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner: fixture.owner },
        input: { proposalId, expectedProposalRevision: p.record?.revision ?? 0, expectedNameRevision: bound.binding?.revision ?? 0, decision: "approve", callerCeiling: [] } } as never) as { state: string };
      check("R3 instrument: fixture operator bound the name and fixture owner approved through the stock host", bound.state === "bound" && decided.state === "approved", { bound, decided });
      let r = await ask(paths.socket, { op: "register", space: ON });
      for (let i = 0; i < 10 && resultOf(r).outcome === "pending"; i++) { await sleep(500); r = await ask(paths.socket, { op: "register", space: ON }); }
      const res = resultOf(r), id = JSON.parse(readFileSync(join(home, "daemon", readdirSync(join(home, "daemon"), { recursive: true }).map(String).find((f) => f.includes(Buffer.from(ON).toString("hex")) && f.endsWith("service-identity.json"))!), "utf8")) as Record<string, string>;
      check("R3 registered with the same requestId", res.outcome === "registered" && res.requestId === requestId, r);
      check("R3 the witness names the daemon's instance, endpoint and pinned account", res.witness?.instanceId === id.instanceId && res.witness?.endpoint === "ai.cotal.machine" && res.witness?.accountPublicKey === id.accountPublicKey, res.witness);
      check("R3 nothing activated: no bearer or renewal proof in the reply", !JSON.stringify(r).match(/accessBearer|renewalProof|credential/), r);
    });

    await cell("R4 a restarted daemon replays the same request", async () => {
      await d.close();
      d = await serveDaemon({ paths, version: "0.0.0-smoke", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
      const r = await ask(paths.socket, { op: "register", space: ON });
      check("R4 same requestId after restart, still registered", resultOf(r).requestId === requestId && resultOf(r).outcome === "registered", r);
    });

    await cell("R5 a space without service endpoints", async () => {
      const before = posts(OFF);
      const r = await ask(paths.socket, { op: "register", space: OFF });
      check("R5 unsupported-by-space", resultOf(r).outcome === "unsupported-by-space", r);
      check("R5 0 POST to that space", posts(OFF) === before, hits.filter((h) => h.space === OFF));
      check("R5 no identity or request record written for that space", !readdirSync(join(home, "daemon"), { recursive: true }).map(String).some((f) => f.includes(Buffer.from(OFF).toString("hex"))));
    });

    await cell("R6 the owner refuses", async () => {
      const first = await ask(paths.socket, { op: "register", space: DENY });
      const pid = resultOf(first).proposalId, req1 = resultOf(first).requestId;
      const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(ctx[2]!.store, DENY))!, idpOrigin, "machine-owner");
      const p = await denyHost({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId: pid }, granter: operator } as never) as { record?: { revision: number } };
      const refused = await denyHost({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner },
        input: { proposalId: pid, expectedProposalRevision: p.record?.revision ?? 0, expectedNameRevision: 0, decision: "refuse", callerCeiling: [] } } as never) as { state: string };
      check("R6 instrument: the fixture owner refused through the stock host", resultOf(first).outcome === "approval-required" && JSON.stringify(refused).includes("refused"), { first, refused });
      const r = await ask(paths.socket, { op: "register", space: DENY });
      check("R6 the daemon reports refused with the stock code proposal-refused", resultOf(r).outcome === "refused" && resultOf(r).reason === "proposal-refused", r);
      check("R6 the persisted requestId is unchanged (no fresh key)", regRecord(DENY)?.requestId === req1, regRecord(DENY));
    });

    await cell("R13 (B2) unknown remote text never reaches the frame", async () => {
      const marker = "Zq9-remote-text-" + "x".repeat(100);
      const ids = { space: ON, requestId: "0".repeat(32), endpoint: "ai.cotal.machine", instanceId: "i" };
      const answers = [
        registerAnswer({ state: "denied", reason: marker } as never, ids),
        registerAnswer({ state: "pending", operationId: "o", phase: marker } as never, ids),
        registerAnswer({ state: "approval-required", proposalId: marker, proposalDigest: "d" } as never, ids),
      ];
      const text = JSON.stringify(answers);
      check("R13 3 answers mapped, none carries the remote text", answers.length === 3 && !text.toLowerCase().includes(marker.toLowerCase()), answers);
      check("R13 unknown reason is one fixed generic refusal", answers[0]!.outcome === "refused" && (answers[0] as { reason?: string }).reason === "unrecognized", answers[0]);
      check("R13 unknown phase is the fixed value", answers[1]!.outcome === "pending" && (answers[1] as { phase?: string }).phase === "unrecognized", answers[1]);
      check("R13 a proposal id of the wrong shape is not passed on", answers[2]!.outcome === "unconfirmed", answers[2]);
      const known = registerAnswer({ state: "denied", reason: "proposal-refused" } as never, ids);
      check("R13 a documented code keeps its code and fixed sentence", known.outcome === "refused" && (known as { reason?: string }).reason === "proposal-refused" && !known.message.includes("("), known);
    });

    await cell("R8 closed contract", async () => {
      const before = hits.length;
      const a = await ask(paths.socket, { op: "register" });
      const b = await ask(paths.socket, { op: "register", space: ON, force: true });
      check("R8 without space refused BAD_FIELD", a.ok === false && errorOf(a).code === "BAD_FIELD", a);
      check("R8 unknown field refused UNKNOWN_FIELD", b.ok === false && errorOf(b).code === "UNKNOWN_FIELD", b);
      check("R8 0 requests", hits.length === before, hits.slice(before));
    });

    await cell("R10 the CLI through the composition root", async () => {
      const env = { ...process.env, XDG_RUNTIME_DIR: rtDir, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1" };
      assertSmokeTelemetryOff(env);
      const child = spawn(join(repo, "node_modules", ".bin", "tsx"), [join(repo, "bin", "cotal.ts"), "daemon", "register", "--space", ON, "--json"], {
        cwd: root, env, stdio: ["ignore", "pipe", "pipe"],
      });
      let out = "", err = "";
      child.stdout.on("data", (b) => { out += String(b); }); child.stderr.on("data", (b) => { err += String(b); });
      const status = await Promise.race([new Promise<number | null>((r) => child.once("exit", (c) => r(c))), sleep(40000).then(() => { child.kill("SIGKILL"); return -1; })]);
      let doc: Record<string, any> = {};
      try { doc = JSON.parse(out) as Record<string, any>; } catch { /* reported */ }
      check("R10 exit 0, registered, same requestId", status === 0 && doc.result?.outcome === "registered" && doc.result?.requestId === requestId, { status, out: out.slice(0, 400), err: err.slice(0, 400) });
      check("R9 no IdP session, JWT, bearer or renewal proof in CLI output", ![SESSION, ...jwtsIssued].some((s) => (out + err).includes(s)) && !/accessBearer|renewalProof/.test(out + err));
    });

    await cell("R9 nothing secret on disk in the daemon's state, no manager identity", async () => {
      const files = readdirSync(join(home, "daemon"), { recursive: true }).map(String).filter((f) => f.endsWith(".json"));
      const text = files.map((f) => readFileSync(join(home, "daemon", f), "utf8")).join("\n");
      check("R9 daemon state holds no session handle, JWT, bearer or renewal proof", ![SESSION, ...jwtsIssued].some((s) => text.includes(s)) && !/accessBearer|renewalProof/.test(text), files);
      check("R9 no manager-instance file under the home or participant root", ![home, participant].some((p) => readdirSync(p, { recursive: true }).map(String).some((f) => f.includes("manager-instance"))));
    });
    await cell("R12 local record failures differ from a remote outage", async () => {
      const registerFresh = async () => {
        let registration = await cli(ON, "register");
        if (registration.doc.result?.outcome === "approval-required") {
          const proposalId = registration.doc.result.proposalId as string;
          const proposal = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId }, granter: operator } as never) as { record?: { revision: number; value: { nameBinding: { revision: number } | null } } };
          const decision = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner: fixture.owner }, input: { proposalId, expectedProposalRevision: proposal.record?.revision ?? 0, expectedNameRevision: proposal.record?.value.nameBinding?.revision ?? 0, decision: "approve", callerCeiling: [] } } as never) as { state: string };
          assert.equal(decision.state, "approved");
          registration = await cli(ON, "register");
        }
        assert.equal(registration.doc.result?.outcome, "registered", JSON.stringify(registration.doc));
      };
      const f = regFile(ON)!;
      const requestFile = join(home, "daemon", f);
      const identityFile = join(dirname(requestFile), "service-identity.json");
      const records = [
        { name: "identity", file: identityFile, modes: ["connect-check", "register", "service-connect"] },
        { name: "registration", file: requestFile, modes: ["register", "service-connect"] },
      ];
      const connected = await cli(ON, "service-connect");
      check("R12 control: valid records connect to the real broker and complete readiness", connected.status === 0 && connected.doc.result?.state === "connected", connected.doc);
      await cli(ON, "service-disconnect");
      await registerFresh();
      const marker = "PRIVATE_LOCAL_RECORD_MARKER";
      for (const record of records) {
        const original = readFileSync(record.file);
        try {
          for (const damaged of [marker, JSON.stringify({ v: 1, secret: marker })]) {
            writeFileSync(record.file, damaged);
            for (const mode of record.modes) {
              const before = posts(ON);
              const c = await cli(ON, mode);
              check(`R12 ${record.name} ${mode} identifies local state`, c.status === 2 && c.doc.error?.code === "CONFLICT" && c.doc.error?.cause?.code === "LOCAL_STATE_ERROR" && c.doc.command === `daemon ${mode}` && c.doc.target?.space === ON, { status: c.status, code: c.doc.error?.code, cause: c.doc.error?.cause });
              check(`R12 ${record.name} ${mode} keeps the record, hides its contents and sends no POST`, readFileSync(record.file, "utf8") === damaged && !(c.out + c.err).includes(marker) && posts(ON) === before);
            }
            const status = await cli(ON, "service-status");
            check(`R12 ${record.name} failure remains a local-state status`, status.status === 2 && status.doc.error?.code === "CONFLICT" && status.doc.error?.cause?.code === "LOCAL_STATE_ERROR", status.doc.error);
          }
        } finally { writeFileSync(record.file, original); }
        const restored = await cli(ON, "service-connect");
        check(`R12 restoring the original ${record.name} recovers without changing its identity`, restored.status === 0 && restored.doc.result?.state === "connected" && readFileSync(record.file).equals(original), restored.doc);
        await cli(ON, "service-disconnect");
        await registerFresh();
      }
      dropAuthority = true;
      try {
        const outage = await cli(ON, "connect-check");
        check("R12 a real authority transport failure is still a dependency refusal", outage.status === 2 && outage.doc.error?.code === "DEPENDENCY_UNAVAILABLE" && outage.doc.error?.cause?.code === "UNREACHABLE", outage.doc.error);
      } finally { dropAuthority = false; }
      const recovered = await cli(ON, "connect-check");
      check("R12 the healthy authority remains usable after the outage", recovered.status === 0 && recovered.doc.result?.outcome === "ready-to-register", recovered.doc);
    });

    await cell("R11b registered service operations retain the rejected-session remedy", async () => {
      idpRevoked = true;
      try {
        const registration = await cli(ON);
        for (const mode of ["service-connect", "service-status"]) {
          const service = await cli(ON, mode);
          check(`R11b ${mode} retains the sign-in remedy`, service.status === 2 && service.doc.error?.cause?.code === "NOT_SIGNED_IN" && service.doc.error.remedy === registration.doc.error?.remedy && service.doc.error.remedy?.includes(idpUrl), service.doc.error);
        }
      } finally { idpRevoked = false; }
    });

    await cell("R14 a separate daemon home uses its own session for registration and activation", async () => {
      const managed = join(root, "managed"); mkdirSync(managed, { mode: 0o700 });
      saveIdpSession(managed, idpUrl, { token: MANAGED_SESSION, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "machine-owner" });
      const managedPaths = daemonPathsFor(managed, { XDG_RUNTIME_DIR: rtDir });
      const separate = await serveDaemon({ paths: managedPaths, version: "0.0.0-smoke", peerUid, sessionDir: managed } as Parameters<typeof serveDaemon>[0]);
      try {
        const before = sessionRequests.length;
        const first = await cli(ON, "register", managed);
        check("R14 managed registration asks for approval", first.status === 0 && first.doc.result?.outcome === "approval-required", { status: first.status, doc: first.doc });
        const used = sessionRequests.slice(before);
        check("R14 registration reads only the separate home's session", used.length > 0 && used.every((s) => s === "managed"), used);
        if (first.doc.result?.outcome !== "approval-required") return;
        const proposalId = first.doc.result.proposalId as string;
        const p = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId }, granter: operator } as never) as { record?: { revision: number; value: { nameBinding: { revision: number } | null } } };
        const decided = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner: fixture.owner },
          input: { proposalId, expectedProposalRevision: p.record?.revision ?? 0, expectedNameRevision: p.record?.value.nameBinding?.revision ?? 0, decision: "approve", callerCeiling: [] } } as never) as { state: string };
        check("R14 fixture owner approves the separate instance", decided.state === "approved", decided);
        if (decided.state !== "approved") return;
        const activationStart = sessionRequests.length;
        let registered = await cli(ON, "register", managed);
        for (let i = 0; i < 10 && registered.doc.result?.outcome === "pending"; i++) { await sleep(500); registered = await cli(ON, "register", managed); }
        check("R14 approval replay keeps the managed request id", registered.doc.result?.outcome === "registered" && registered.doc.result?.requestId === first.doc.result.requestId, registered.doc);
        const connected = await cli(ON, "service-connect", managed);
        check("R14 the separate daemon connects through the broker and ready handshake", connected.status === 0 && connected.doc.result?.state === "connected", { status: connected.status, doc: connected.doc });
        const activated = sessionRequests.slice(activationStart);
        check("R14 replay and activation use only the separate home's session", activated.length > 0 && activated.every((s) => s === "managed"), activated);
        const disconnected = await cli(ON, "service-disconnect", managed);
        check("R14 the owned connection disconnects", disconnected.status === 0 && disconnected.doc.result?.state === "disconnected", disconnected.doc);
        check("R14 no session handle reaches CLI output", ![first, connected, disconnected].some((r) => [SESSION, MANAGED_SESSION, ...jwtsIssued].some((token) => (r.out + r.err).includes(token))));
      } finally { await separate.close(); }
    });

    await cell("R15 the commands named for after an uninstall bring a removed registration back", async () => {
      const registered = await cli(ON), directory = dirname(join(home, "daemon", regFile(ON)!));
      check("R15 control: registered and not connected", registered.doc.result?.outcome === "registered" && !existsSync(join(directory, "service-connect.json")), registered.doc);
      const said = removedRegistrations(home) ?? "";
      const commands = [...said.matchAll(/`cotal daemon ([a-z-]+) --space ([^`]+)`/g)].map(([, mode, space]) => ({ mode: mode!, space: space! }));
      check("R15 the advice names each space with a registration, and register before service-connect",
        [ON, DENY].every((space) => commands.filter((c) => c.space === space).map((c) => c.mode).join() === "register,service-connect") && commands.length === 4, said);
      await d.close();
      const removed = removeAllServiceRecords(home);
      d = await serveDaemon({ paths, version: "0.0.0-smoke", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);
      check("R15 an uninstall's cleanup removes the registration", removed.some((name) => name.endsWith("register-request.json")) && regFile(ON) === undefined && removedRegistrations(home) === undefined, removed);
      const alone = await cli(ON, "service-connect");
      check("R15 service-connect alone doesn't bring it back", alone.status === 2 && alone.doc.error?.cause?.code === "NOT_REQUESTED", alone.doc.error);
      for (const { mode, space } of commands.filter((c) => c.space === ON)) {
        let ran = await cli(space, mode);
        if (mode === "register") {
          check("R15 register asks for a new approval", ran.status === 0 && ran.doc.result?.outcome === "approval-required" && ran.doc.result?.requestId !== registered.doc.result?.requestId, ran.doc);
          const proposalId = ran.doc.result?.proposalId as string;
          const p = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId }, granter: operator } as never) as { record?: { revision: number; value: { nameBinding: { revision: number } | null } } };
          const decided = await host({ v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner: fixture.owner },
            input: { proposalId, expectedProposalRevision: p.record?.revision ?? 0, expectedNameRevision: p.record?.value.nameBinding?.revision ?? 0, decision: "approve", callerCeiling: [] } } as never) as { state: string };
          check("R15 fixture owner approves it", decided.state === "approved", decided);
        } else {
          for (let i = 0; i < 10 && ran.doc.error?.cause?.code === "REGISTERING"; i++) { await sleep(500); ran = await cli(space, mode); }
          check("R15 service-connect then connects", ran.status === 0 && ran.doc.result?.state === "connected", ran.doc);
        }
      }
    });
  } finally { await d.close(); }
} catch (e) {
  fail++;
  console.error("  ✗ smoke crashed:", e instanceof Error ? (e.stack ?? e.message) : e);
} finally {
  for (const h of handles) await h.close().catch(() => {});
  for (const r of relays) r.close();
  idp.close();
  if (nats) await killAndAwaitExit(nats, "SIGTERM").catch(() => {});
  release?.();
  rmSync(jsDir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nDAEMON REGISTER SMOKE ${fail === 0 ? "OK" : "FAILED"}  (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
