/**
 * A signed-in agent whose bearer expires while the space's exchange answers 5xx, then comes back.
 *
 * A real `MeshAgent` on a real nats-server through the shipped auth callout renews its bearer the way
 * every Manager seat and the Claude Code and OpenCode local servers do: it execs the real
 * `cotal agent-bearer --exchange-url <loopback>` command. The exchange is a loopback HTTP fake that
 * mints a short-lived bearer while it is up and fails for a bounded window while it is down. The
 * broker stays up throughout. Nothing here calls `reconnect`, and the cell sends nothing through the
 * agent while it is down, so only time and the exchange's return can bring it back.
 *
 * Each variant prints one `RENEWAL-HOST-RESTART {json}` line: the variant, the window, the renewal
 * requests the fake saw inside the window (count and the gaps between them), the time from the held
 * bearer's expiry to the connection dropping, the time from the exchange answering again to the agent
 * reading `ready`, and whether anything but time was used. The assertions are that the window bit (a
 * failed renewal inside it, the held bearer expired inside it, the connection dropped), that the agent
 * is ready again by itself within 300 s with a direct message delivered after, and that it is ready
 * within the variant's bound of the exchange answering again: 15 s, or 30 s for the held request,
 * whose one run of the bearer command can take 28 s by itself.
 *
 * Variants: a bare 503 for at least 90 s, a 503 with Retry-After 5, a 503 answered after a 20 s hold,
 * and a 502, the last three for at least 45 s. The bare 503 and the 502 end right after the first
 * failed renewal past their window, the worst phase for the bound: the next try is then a whole retry
 * gap away, so a gap longer than the bound fails the cell every time instead of one run in three.
 * `--only=<variant>` runs one.
 *
 * Run: pnpm probe:renewal-host-restart   (needs nats-server on PATH and a build: pnpm build)
 */
import { randomUUID } from "node:crypto";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { SignJWT, generateKeyPair, type CryptoKey } from "jose";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import {
  CotalEndpoint, createSpaceAuth, isReachable, mintCreds, mintLifecycleUid, newIdentity, provisionAgentDurables, serverConfig, setupSpaceStreams,
} from "@cotal-ai/core";
import { createCalloutAuth, calloutPermissions, deriveOwnerToken, startAuthCallout, USER_TOKEN_VER, type AclResolver } from "@cotal-ai/auth";
import { SMOKE_BROKER_TOKEN, createSuite, killAndAwaitExit, smokeTelemetryOff, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { MeshAgent } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";
import { pickFreePort } from "./_free-port.js";

const { check, finish } = createSuite();
const enc = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(done: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; !done(); await wait(50)) if (Date.now() > end) return false;
  return true;
}

/** Lifetime of every bearer the fake mints for an agent under test, so one expires inside a window. */
const TTL_SEC = 30;
/** How long the agent has, after the exchange answers again, to be ready by itself. */
const RECOVER_MS = 300_000;
const SHORT_MS = 45_000;
/** The bare 503 window: by 90 s the renewal retries are past their fourth failure, so its gap is at its cap. */
const BARE_MS = 90_000;
/** The bound on the time from the exchange answering again to `ready`. */
const READY_MS = 15_000;
/** One run of the bearer command can take up to 28 s by itself (15 s attempt, a wait, a second attempt),
 *  and one may be in flight when the exchange returns, so a held request cannot be held to 15 s. */
const HELD_READY_MS = 30_000;
/** The first connect of every agent must finish inside this, or the cell fails with what it knows. */
const FIRST_CONNECT_MS = 30_000;
/** The peer's bearer lifetime: the callout refuses any bearer that lives past 900 s. */
const PEER_TTL_SEC = 800;
const CH = "work";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `renhost-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }] }));
const broker: ChildProcess = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);

const ACTOR_TOKEN = "fixture-actor-secret";
const home = join(dir, "home");
mkdirSync(join(home, ".cotal"), { recursive: true });
mkdirSync(join(dir, "work", ".cotal"), { recursive: true });
process.chdir(join(dir, "work"));
const tokenFile = join(dir, "actor-token");
writeFileSync(tokenFile, ACTOR_TOKEN, { mode: 0o600 });
const execEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(dir, "config"), COTAL_HOME: join(home, ".cotal"), COTAL_NO_PROMPT: "1", ...smokeTelemetryOff,
};

const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const ISS = "https://auth.cotal.test";
const OWNER = deriveOwnerToken("s".repeat(32), "better-auth|alice");
interface Who { owner: string; actor: string; uid: string }
const ledger = new Map<string, Who>();
const who = (actor: string): Who => {
  const w = { owner: OWNER, actor, uid: mintLifecycleUid() };
  ledger.set(w.uid, w);
  return w;
};
const resolveAcl: AclResolver = (t) => {
  const w = ledger.get(t.act.lifecycleUid!);
  if (!w) throw new Error(`no ledger row for ${t.owner}.${t.act.actor}`);
  return { allowSubscribe: [CH], allowPublish: [CH], lifecycleUid: w.uid, scope: [], kind: "managed-agent" };
};
async function mint(w: Who, ttlSec: number): Promise<{ token: string; expMs: number }> {
  const now = Math.floor(Date.now() / 1000);
  const token = await new SignJWT({ sub: w.owner, ver: USER_TOKEN_VER, act: { owner: w.owner, actor: w.actor, scope: [], lifecycleUid: w.uid } })
    .setProtectedHeader({ alg: "EdDSA" }).setIssuer(ISS).setAudience(space).setSubject(w.owner)
    .setIssuedAt(now - 5).setNotBefore(now - 5).setExpirationTime(now + ttlSec)
    .sign(privateKey as CryptoKey);
  return { token, expMs: (now + ttlSec) * 1000 };
}

type Send = (status: number, headers?: Record<string, string>) => void;
interface Variant {
  name: string; actor: string;
  /** The least time the exchange stays down. */
  windowMs: number;
  /** End the window right after the first failed answer past `windowMs`, the worst phase for the bound:
   *  the next try then sits a whole retry gap away. Otherwise the window ends at `windowMs`. */
  endOnFailure: boolean;
  /** The bound on the time from the exchange answering again to the agent reading `ready`. */
  readyWithinMs: number;
  fail: (send: Send, later: (ms: number, fn: () => void) => void) => void;
}
const VARIANTS: Variant[] = [
  { name: "bare-503", actor: "r_bare503", windowMs: BARE_MS, endOnFailure: true, readyWithinMs: READY_MS, fail: (send) => send(503) },
  { name: "503-retry-after-5", actor: "r_retryafter5", windowMs: SHORT_MS, endOnFailure: false, readyWithinMs: READY_MS, fail: (send) => send(503, { "retry-after": "5" }) },
  { name: "503-held-20s", actor: "r_held20", windowMs: SHORT_MS, endOnFailure: false, readyWithinMs: HELD_READY_MS, fail: (send, later) => later(20_000, () => send(503)) },
  { name: "502", actor: "r_gw502", windowMs: SHORT_MS, endOnFailure: true, readyWithinMs: READY_MS, fail: (send) => send(502) },
];

interface Hit { at: number; status: number | "gone" }
/** The exchange the real bearer command talks to. While `down`, the variant decides how it fails. */
async function fakeExchange(w: Who, v: Variant) {
  const hits: Hit[] = [];
  const state: { down: boolean; lastExpMs: number; wrongSecret: number; releaseOnFailure: boolean; releasedAt?: number } =
    { down: false, lastExpMs: 0, wrongSecret: 0, releaseOnFailure: false };
  const timers = new Set<NodeJS.Timeout>();
  const later = (ms: number, fn: () => void): void => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); };
  const answer = async (res: ServerResponse, body: string): Promise<void> => {
    const hit: Hit = { at: Date.now(), status: "gone" };
    hits.push(hit);
    const send: Send = (status, headers = {}) => {
      if (res.writableEnded || res.destroyed) return;
      hit.status = status;
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify({ error: "upstream unavailable" }));
      if (state.releaseOnFailure && state.releasedAt === undefined) { state.down = false; state.releasedAt = Date.now(); }
    };
    let secret: unknown;
    try { secret = (JSON.parse(body) as { actorToken?: unknown }).actorToken; } catch { secret = undefined; }
    if (secret !== ACTOR_TOKEN) { state.wrongSecret++; send(401); return; }
    if (state.down) { v.fail(send, later); return; }
    const minted = await mint(w, TTL_SEC);
    state.lastExpMs = minted.expMs;
    hit.status = 200;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ token: minted.token }));
  };
  const server = createServer((req: IncomingMessage, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => { void answer(res, body); });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    hits, state, base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((done) => { for (const t of timers) clearTimeout(t); server.closeAllConnections(); server.close(() => done()); }),
  };
}

const bearerCmd = (w: Who, base: string): string[] => [
  process.execPath, "--import", join(repo, "node_modules/tsx/dist/loader.mjs"), join(repo, "bin/cotal.ts"), "agent-bearer",
  "--exchange-url", base, "--space", space, "--owner", w.owner, "--actor", w.actor, "--token-file", tokenFile,
];
const agentConfig = (w: Who, userAuth: { bearerCmd?: string[]; bearer?: () => Promise<string> }): AgentConfig => ({
  space, servers: SERVERS, name: w.actor, kind: "agent", tls: false, lifecycleUid: w.uid, subscribe: [], allowSubscribe: [CH], allowPublish: [CH],
  userAuth: { owner: w.owner, actor: w.actor, sentinelCreds: callout.sentinelCreds, ...userAuth } as NonNullable<AgentConfig["userAuth"]>,
});

/** Samples the agent's state: when it first stops reading `ready` once opened, and when it reads `ready` again. */
function observe(agent: MeshAgent) {
  let opened = false, dropAt: number | undefined, backAt: number | undefined;
  const timer = setInterval(() => {
    if (!opened) return;
    const ready = agent.connectionState === "ready";
    if (dropAt === undefined) { if (!ready) dropAt = Date.now(); }
    else if (backAt === undefined && ready) backAt = Date.now();
  }, 50);
  return { open: () => { opened = true; }, dropAt: () => dropAt, backAt: () => backAt, stop: () => clearInterval(timer) };
}

const stops: (() => Promise<unknown>)[] = [];
const peerGot: string[] = [];
/** The callout's own journal lines, kept so a refused connect can say why. They carry no token. */
const calloutLines: string[] = [];

interface BearerRun { exitCode: number | string | null; stdoutLength: number; claimNames: string[]; stderr: string; ms: number }
/** One direct run of the bearer command: exit code, stderr, the token's length and its claim names only. */
function runBearerOnce(argv: string[]): Promise<BearerRun> {
  const started = Date.now();
  return new Promise((done) => {
    execFile(argv[0]!, argv.slice(1), { env: execEnv, cwd: process.cwd(), timeout: 30_000, maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      const line = stdout.trim();
      let claimNames: string[] = [];
      try {
        const claims = JSON.parse(Buffer.from(line.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, unknown>;
        claimNames = [...Object.keys(claims), ...Object.keys((claims.act ?? {}) as object).map((k) => `act.${k}`)];
      } catch { /* not a token: the length and stderr say so */ }
      const code = err === null ? 0 : (err as NodeJS.ErrnoException).code ?? "failed";
      done({ exitCode: code as number | string, stdoutLength: line.length, claimNames, stderr: stderr.trim().slice(0, 400), ms: Date.now() - started });
    });
  });
}

/** Start an agent and wait for `ready`, bounded. On failure the check carries what is known. */
async function firstConnect(label: string, agent: MeshAgent, known: () => unknown): Promise<boolean> {
  const start = agent.start();
  void start.catch(() => {});
  let failure = "";
  try {
    await agent.waitUntilConnected(FIRST_CONNECT_MS);
    if (!(await until(() => agent.connectionState === "ready", 10_000))) failure = `connected but state is ${agent.connectionState}`;
  } catch (e) { failure = e instanceof Error ? e.message : String(e); }
  check(`${label}: first connect inside ${FIRST_CONNECT_MS / 1000}s`, failure === "", { failure, callout: calloutLines.slice(-5), ...(known() as object) });
  return failure === "";
}

async function runVariant(v: Variant): Promise<void> {
  console.log(`\n${v.name}: window ${v.windowMs / 1000}s`);
  const w = who(v.actor);
  const provisioner = new CotalEndpoint({ space, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "provisioner"), card: { name: "provisioner", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  await provisioner.start();
  await provisionAgentDurables(provisioner, { owner: w.owner, actor: w.actor, lifecycleUid: w.uid }, { durableMembership: false });
  await provisioner.stop();
  const fake = await fakeExchange(w, v);
  const direct = await runBearerOnce(bearerCmd(w, fake.base));
  const requests = () => ({ exchangeRequests: fake.hits.length, lastStatus: fake.hits.at(-1)?.status ?? null, directRun: direct });
  check(`${v.name}: the bearer command alone returns a token`, direct.exitCode === 0 && direct.stdoutLength > 0 && direct.claimNames.includes("exp"), requests());
  if (direct.exitCode !== 0) { await fake.close(); return; }
  const agent = new MeshAgent(agentConfig(w, { bearerCmd: bearerCmd(w, fake.base) }), execEnv);
  const notices: string[] = [];
  agent.on("error", (e: Error) => { if (notices.length < 3 && !notices.includes(e.message)) notices.push(e.message.slice(0, 200)); });
  const seen = observe(agent);
  // Counts the two calls that cut a reconnect backoff short, so "only time" is measured, not assumed.
  const kicks = { retryNow: 0, reconnect: 0 };
  const retryNow = agent.ep.retryNow.bind(agent.ep), reconnect = agent.ep.reconnect.bind(agent.ep);
  agent.ep.retryNow = () => { kicks.retryNow++; retryNow(); };
  agent.ep.reconnect = () => { kicks.reconnect++; return reconnect(); };
  try {
    if (!(await firstConnect(v.name, agent, requests))) return;
    const hello = `baseline-${v.name}`;
    const baseline = await agent.dm("peer", hello).then(() => until(() => peerGot.includes(hello), 30_000), () => false);
    check(`${v.name}: baseline, the agent is ready and a direct message reaches the peer with the exchange up`, baseline, requests());
    if (!baseline) return;
    const windowStart = Date.now();
    seen.open();
    fake.state.down = true;
    const heldExpMs = fake.state.lastExpMs;
    await wait(v.windowMs);
    if (v.endOnFailure) {
      fake.state.releaseOnFailure = true;
      await until(() => fake.state.releasedAt !== undefined, 120_000);
    }
    fake.state.down = false;
    const windowEnd = fake.state.releasedAt ?? Date.now();
    const recovered = await until(() => seen.backAt() !== undefined, RECOVER_MS);
    const kicksAtReady = { ...kicks };
    const text = `after-outage-${v.name}`;
    const dmOk = recovered ? await agent.dm("peer", text).then(() => until(() => peerGot.includes(text), 30_000), () => false) : false;
    report(v, { windowStart, windowEnd, heldExpMs, hits: fake.hits, dropAt: seen.dropAt(), backAt: seen.backAt(), recovered, dmOk, notices, wrongSecret: fake.state.wrongSecret, kicksBeforeReady: kicksAtReady });
  } finally {
    seen.stop();
    await agent.stop().catch(() => {});
    await fake.close();
  }
}

interface Measured {
  windowStart: number; windowEnd: number; heldExpMs: number; hits: Hit[]; dropAt?: number; backAt?: number;
  recovered: boolean; dmOk: boolean; notices: string[]; wrongSecret: number; kicksBeforeReady: { retryNow: number; reconnect: number };
}
function report(v: Variant, m: Measured): void {
  const inWindow = m.hits.filter((h) => h.at >= m.windowStart && h.at <= m.windowEnd);
  const failed = inWindow.filter((h) => h.status !== 200);
  const expiredInWindow = m.heldExpMs > m.windowStart && m.heldExpMs < m.windowEnd;
  console.log("RENEWAL-HOST-RESTART " + JSON.stringify({
    variant: v.name, windowMs: v.windowMs, windowEndedOnFailure: v.endOnFailure, windowActualMs: m.windowEnd - m.windowStart, readyWithinMs: v.readyWithinMs,
    renewalAttempts: { count: inWindow.length, failed: failed.length, gapsMs: inWindow.slice(1).map((h, i) => h.at - inWindow[i]!.at), statuses: inWindow.map((h) => h.status) },
    msFromExpiryToClose: m.dropAt === undefined ? null : m.dropAt - m.heldExpMs,
    msFromEndpointBackToReady: m.backAt === undefined ? null : m.backAt - m.windowEnd,
    bearerExpiredInWindow: expiredInWindow, connectionDropped: m.dropAt !== undefined,
    attemptsAfterWindow: m.hits.filter((h) => h.at > m.windowEnd).length,
    recovered: m.recovered, otherThanTime: m.kicksBeforeReady, dmRoundTrip: m.dmOk, errors: m.notices,
  }));
  const produced = failed.length >= 1 && expiredInWindow && m.dropAt !== undefined;
  check(`${v.name}: window bit (a failed renewal inside it, the held bearer expired inside it, the connection dropped)`, produced, { failed: failed.length, expiredInWindow, dropped: m.dropAt !== undefined });
  check(`${v.name}: the fake saw the real command's secret on every request`, m.wrongSecret === 0, m.wrongSecret);
  if (!produced) { console.log(`  condition not produced: ${v.name} proves nothing`); return; }
  const backMs = m.backAt === undefined ? undefined : m.backAt - m.windowEnd;
  check(`${v.name}: ready again within ${RECOVER_MS / 1000}s of the exchange answering`, m.recovered, backMs ?? "never ready");
  check(`${v.name}: and within ${v.readyWithinMs / 1000}s of it`, backMs !== undefined && backMs <= v.readyWithinMs, { backMs, gapsMs: inWindow.slice(1).map((h, i) => h.at - inWindow[i]!.at) });
  check(`${v.name}: a direct message goes through after it`, m.dmOk);
}

let calloutNc: NatsConnection | undefined;
try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(SERVERS); if (!up) await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const peer = who("peer");
  const provisioner = new CotalEndpoint({ space, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "provisioner"), card: { name: "provisioner", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  await provisioner.start();
  await provisionAgentDurables(provisioner, { owner: peer.owner, actor: peer.actor, lifecycleUid: peer.uid }, { durableMembership: false });
  await provisioner.stop();
  calloutNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  startAuthCallout(calloutNc as never, {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
    space,
    token: { key: publicKey as never, issuer: ISS },
    recordIssuance: async () => {},
    authorizeActor: () => {},
    permissionsFor: calloutPermissions(resolveAcl, async () => {}),
    log: (line) => { calloutLines.push(line.slice(0, 400)); if (calloutLines.length > 50) calloutLines.shift(); },
  });
  const peerAgent = new MeshAgent(agentConfig(peer, { bearer: async () => (await mint(peer, PEER_TTL_SEC)).token }), execEnv);
  peerAgent.on("error", () => {});
  peerAgent.on("incoming", (i: { kind: string; text: string }) => { if (i.kind === "dm") peerGot.push(i.text); });
  stops.push(() => peerAgent.stop());
  const only = process.argv.find((a) => a.startsWith("--only="))?.slice("--only=".length);
  if (await firstConnect("peer", peerAgent, () => ({})))
    for (const v of VARIANTS.filter((x) => only === undefined || x.name === only)) await runVariant(v);
} catch (e) {
  check(`the cell threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  for (const stop of stops.reverse()) await stop().catch(() => {});
  await calloutNc?.close().catch(() => {});
  await killAndAwaitExit(broker);
  release();
  rmSync(dir, { recursive: true, force: true });
}
finish();
