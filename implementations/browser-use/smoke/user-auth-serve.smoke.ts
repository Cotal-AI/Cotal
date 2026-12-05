/**
 * The user-auth path Cotal Cloud uses, on a real owned authority and broker, against a loopback
 * stand-in for Browser Use. The service asks the owner to approve it, serves once approved, and a
 * caller granted `browser-use.drive` runs and reads its session over the wire, whose browser stops
 * when the run ends. A session the host stops answers the caller that it was stopped. A drive-only
 * caller cannot watch, and another granted caller cannot use the first caller's session. Serving
 * installs no process signal handler and leaves the sessions to their owner. Every upstream effect
 * is counted on the stand-in.
 *
 * Run: pnpm smoke:browser-use-hosted   (needs nats-server on PATH and `pnpm build`)
 */
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createServer } from "node:http";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  CotalEndpoint, contractDigest, mintCreds, newIdentity, parseServiceAuthorityRequest, setupSpaceStreams,
  type AuthProvider, type EpAttributedReply, type ServiceAuthorityRequest,
} from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { isCommandFailure } from "@cotal-ai/workspace";
import { startHostedAuthFixture, MemoryStore } from "../../auth/smoke/_hosted-auth-fixture.js";
import { deriveOwnerForIdpSubject } from "../../auth/src/derive.js";
import { grantActor } from "../../auth/src/ledger.js";
import { saveIdpSession } from "../../auth/src/login.js";
import { cotalAuthProvider } from "../../auth/src/provider.js";
import { startAuthService, type AuthServiceHandle } from "../../auth/src/service-host.js";
import { authClientSentinelKey, ensurePinnedIdp, loadOwnerSecret, saveAuthServiceInfo } from "../../auth/src/store.js";
import { mintServiceCallerPayloadObserverCreds } from "../../auth/src/service-caller-payload-bootstrap.js";
import { serviceEndpointHostCall } from "../../auth/src/service-host-client.js";
import { SERVICE_CALLER_PAYLOAD_FLOOR } from "../../auth/src/service-caller-payload.js";
import { BrowserUseApi, BROWSER_USE_ORIGIN, type SessionId } from "../src/api.js";
import { BROWSER_USE_COMMANDS, commandsFor, DRIVE_CAPABILITY, WATCH_CAPABILITY } from "../src/contract.js";
import { BrowserUseSessions } from "../src/sessions.js";
import { serveBrowserUseUserAuth } from "../src/user-auth-serve.js";
import { startFakeBrowserUse } from "./fake-browser-use.js";

const { check, finish } = createSuite();
const KEY = "bu_hosted_fixture_key_0123456789";
const fake = await startFakeBrowserUse(KEY);
// The pinned Browser Use origin goes to the stand-in; the IdP and auth service stay on loopback.
const nativeFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
  return url.origin === BROWSER_USE_ORIGIN ? nativeFetch(fake.local + url.pathname + url.search, init) : nativeFetch(input, init);
};
const fx = await startHostedAuthFixture("buhost", 1, { maxPayload: SERVICE_CALLER_PAYLOAD_FLOOR });
const a = fx.accounts[0]!;
const key = generateKeyPairSync("ed25519");
const jwk = { ...key.publicKey.export({ format: "jwk" }), kid: "browser-use-fixture" };
let origin = "";
const jwt = () => {
  const now = Math.floor(Date.now() / 1000);
  const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const body = `${b64({ alg: "EdDSA", kid: jwk.kid })}.${b64({ iss: origin, aud: origin, sub: "fixture-human", iat: now, nbf: now, exp: now + 600 })}`;
  return `${body}.${sign(null, Buffer.from(body), key.privateKey).toString("base64url")}`;
};
const idp = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(req.url?.endsWith("/jwks") ? { keys: [jwk] } : { token: jwt() }));
});
await new Promise<void>((resolve) => idp.listen(0, "127.0.0.1", resolve));
origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;
const idpUrl = `${origin}/api/auth`;
const home = join(fx.dir, "home"), stateDir = join(fx.dir, "server"), dir = join(fx.dir, "client");
for (const path of [home, stateDir, dir]) mkdirSync(path, { mode: 0o700 });
const previousHome = process.env.COTAL_HOME;
process.env.COTAL_HOME = home;
ensurePinnedIdp(stateDir, idpUrl); ensurePinnedIdp(dir, idpUrl);
saveIdpSession(home, idpUrl, { token: "fixture-session", expiresAt: Date.now() / 1000 + 600 });
const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, origin, "fixture-human");
grantActor(stateDir, { owner, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
const agent = grantActor(stateDir, { owner, actor: "agent", scope: [], allowSubscribe: [], allowPublish: [] });
const other = grantActor(stateDir, { owner, actor: "other", scope: [], allowSubscribe: [], allowPublish: [] });
const clientStore = new MemoryStore({ kind: "injected", coordinate: "browser-use-client" });
await clientStore.put(authClientSentinelKey(a.space), a.sentinelCreds);
const endpoint = "ai.cotal.browser-use";
const seen: ServiceAuthorityRequest[] = [];
const provider: AuthProvider = { ...cotalAuthProvider,
  async serviceEndpointAuthority(opts) {
    parseServiceAuthorityRequest(opts.request);
    seen.push(opts.request);
    return cotalAuthProvider.serviceEndpointAuthority!(opts);
  },
};
const logs: string[] = [];
const ctl = new AbortController();
const sessions = new BrowserUseSessions(new BrowserUseApi(KEY), { leaseMs: 60_000, maxSessions: 2, maxRunCostUsd: 1 }, { log: (line) => { logs.push(line); } });
const start = (onInitialized?: () => void) => serveBrowserUseUserAuth({
  endpoint, space: a.space, servers: fx.servers, tls: false, provider, store: clientStore, dir, signal: ctl.signal, onInitialized,
  sessionsFor: () => sessions,
});
const signalListeners = () => process.listenerCount("SIGINT") + process.listenerCount("SIGTERM");
let service: AuthServiceHandle | undefined;
let running: Promise<void> | undefined;
const endpoints: CotalEndpoint[] = [];

/** The owner approves the proposal by running the command the refusal's remedy names. */
async function registerAndApprove(): Promise<string> {
  const refused = await start().then(() => undefined, (error: unknown) => error);
  check("the first serve asks the owner to approve the service", isCommandFailure(refused) && /space owner must approve/.test(refused.message), String(refused));
  if (!isCommandFailure(refused)) throw new Error("no approval refusal");
  const remedy = /`cotal service-endpoint approve ([^\s`]+) --caller-ceiling ([^\s`]+) --space ([^\s`]+)`/.exec(refused.remedy ?? "");
  check("the remedy names the approve command with both capabilities as the ceiling",
    remedy?.[2] === `${DRIVE_CAPABILITY},${WATCH_CAPABILITY}` && remedy[3] === a.space, refused.remedy);
  if (!remedy) throw new Error("no approve command");
  const approved = (await serviceEndpointHostCall(dir, a.space, ["approve", remedy[1]!], { "caller-ceiling": remedy[2]! })).answer;
  const ceiling = approved.state === "approved" ? approved.approval.callerCeiling.map((c) => c.command).sort() : [];
  check(`the approval's ceiling covers all ${BROWSER_USE_COMMANDS.length} commands`, ceiling.join() === [...BROWSER_USE_COMMANDS].sort().join(), ceiling);
  check("no browser started before the service was approved", fake.calls.filter((c) => c === "POST /runs").length === 0);
  return remedy[1]!;
}

async function grantDrive(proposalId: string, actor: string, lifecycle: string): Promise<CotalEndpoint> {
  const granted = await serviceEndpointHostCall(dir, a.space, ["grant", proposalId], { to: `${owner}.${actor}`, lifecycle, commands: commandsFor(DRIVE_CAPABILITY).join(",") });
  check(`${actor} is granted the ${commandsFor(DRIVE_CAPABILITY).length} drive commands`, granted.answer.state === "granted", granted.answer.state);
  const bearer = async () => {
    const response = await fetch(`${service!.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify({ idpToken: jwt(), actor }) });
    return ((await response.json()) as { token: string }).token;
  };
  const ep = new CotalEndpoint({ space: a.space, servers: fx.servers, bearer, sentinelCreds: a.sentinelCreds, lifecycleUid: lifecycle,
    channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false, card: { owner, actor, name: actor, kind: "agent" } });
  ep.on("error", () => {});
  ep.on("warning", () => {});
  endpoints.push(ep);
  await ep.start();
  return ep;
}

const call = (ep: CotalEndpoint, command: string, args: Record<string, unknown> = {}): Promise<EpAttributedReply> =>
  ep.invokeService(endpoint, command, args, { deadlineMs: 5000 });
const data = (r: EpAttributedReply) => (r.reply.ok ? r.reply.data : undefined) as Record<string, unknown>;
const activeOf = (sessionId: string) => [...fake.browsers.values()].filter((b) => b.active && b.sessionId === sessionId).length;

async function drive(caller: CotalEndpoint, stranger: CotalEndpoint): Promise<CotalEndpoint> {
  const opened = data(await call(caller, "run", { task: "read the main heading of https://example.com" }));
  check("the drive caller opens a session over the wire (1 run started)", typeof opened?.sessionId === "string" && fake.runBodies.length === 1, opened);
  const refused = await Promise.all([call(stranger, "status", { runId: opened.runId }), call(stranger, "close", { sessionId: opened.sessionId })]);
  check("another granted caller is refused the session as permission-denied not-executed (2 of 2)",
    refused.filter((r) => !r.reply.ok && r.reply.error.code === "permission-denied" && r.reply.error.outcome === "not-executed"
      && r.reply.error.message.includes("belongs to another caller")).length === 2, refused.map((r) => r.reply));
  let status = data(await call(caller, "status", { runId: opened.runId }));
  for (let i = 0; i < 5 && status.status !== "completed"; i++) status = data(await call(caller, "status", { runId: opened.runId }));
  check("the drive caller reads its run to a result", status.status === "completed" && status.result === "Example Domain", status);
  for (let i = 0; i < 100 && fake.stops.length < 1; i++) await new Promise((r) => setTimeout(r, 50));
  const closed = data(await call(caller, "close", { sessionId: opened.sessionId }));
  check("the run's end stops the session's one browser with no close (1 stop), and a close afterwards stops nothing",
    fake.stops.length === 1 && closed.stoppedBrowsers === 0, { closed, stops: fake.stops.length });
  const kept = data(await call(caller, "run", { task: "kept open, then stopped by a person", keepSession: true }));
  const stopped = await sessions.stop(kept.sessionId as SessionId);
  const after = await call(caller, "status", { runId: kept.runId });
  const detail = after.reply.ok ? undefined : after.reply.error.details?.[0];
  check("keepSession crosses the wire, and after the host stops that session the caller's next call says so: failed-precondition with the session-closed detail",
    stopped.stoppedBrowsers === 1 && fake.stops.length === 2 && !after.reply.ok && after.reply.error.code === "failed-precondition"
      && detail?.kind === "ai.cotal.browser-use.session-closed" && detail.reason === "stopped", after.reply);
  const before = fake.calls.length;
  const watched = await call(caller, "watch").then((r) => r.reply.ok ? "answered" : r.reply.error.code, (e: { code?: string }) => e.code);
  console.log(`  OBSERVED watch from a drive-only caller: ${watched}`);
  check("a drive-only caller cannot watch, and nothing reaches Browser Use", watched === "permission-denied" && fake.calls.length === before, watched);
  return caller;
}

try {
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: "browser-use-fixture" }, space: a.space,
    servers: fx.servers, store: a.store, storeIdentity: a.store.identity, stateDir, serviceEndpoints: { startup: { kind: "normal" },
      callerPayload: { observerCreds: () => mintServiceCallerPayloadObserverCreds({ pub: a.auth.sys.pub, signingSeed: a.auth.sys.signingSeed! }) } } });
  saveAuthServiceInfo(dir, { url: service.url, pid: process.pid, cap: service.cap });
  const bind = await service.serviceEndpointHost!({ v: 1, kind: "service-endpoint-host", requestId: randomBytes(16).toString("hex"), operation: "name-bind",
    granter: { kind: "operator", auditId: "owned-fixture" }, input: { endpoint, owner, expectedRevision: 0, claimReference: "owned-fixture-namespace" } });
  if (bind.state !== "bound") throw new Error(`the endpoint name was not bound: ${bind.state}`);
  const proposalId = await registerAndApprove();
  let initialized!: () => void;
  const ready = new Promise<void>((resolve) => { initialized = resolve; });
  const listeners = signalListeners();
  running = start(initialized);
  await Promise.race([ready, running.then(() => { throw new Error("the service ended before it was ready"); })]);
  check("serving installs no SIGINT or SIGTERM handler, so the embedder keeps its own", signalListeners() === listeners, { before: listeners, serving: signalListeners() });
  const registers = seen.filter((r) => r.operation === "register");
  check("after approval the same registration request is replayed and serving is confirmed ready (2 registers, 1 ready)",
    registers.length === 2 && contractDigest(registers[0]) === contractDigest(registers[1]) && seen.filter((r) => r.operation === "ready").length === 1, seen.map((r) => r.operation));
  const caller = await drive(await grantDrive(proposalId, "agent", agent.lifecycleUid!), await grantDrive(proposalId, "other", other.lifecycleUid!));
  const left = data(await call(caller, "run", { task: "left open at shutdown" }));
  ctl.abort();
  await running;
  running = undefined;
  check("stopping the service leaves the open session to the pool's owner", typeof left?.sessionId === "string" && fake.stops.length === 2 && activeOf(left.sessionId as string) === 1, { stops: fake.stops.length });
  await sessions.shutdown();
  check("the owner's shutdown stops it (1 more stop) and no browser runs",
    fake.stops.length === 3 && [...fake.browsers.values()].every((b) => !b.active) && logs.includes("shutdown closed 1 session(s) and stopped 1 browser(s)"), { stops: fake.stops.length, logs });
  check("every request reached the stand-in with the key, and no log line carries it", fake.badKey === 0 && !logs.some((l) => l.includes(KEY)), fake.badKey);
} finally {
  await Promise.all(endpoints.map((ep) => ep.stop().catch(() => {})));
  ctl.abort(); await running?.catch(() => {});
  await sessions.shutdown();
  await service?.close();
  await new Promise<void>((resolve) => idp.close(() => resolve()));
  if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome;
  globalThis.fetch = nativeFetch;
  await fake.close();
  await fx.close();
}
finish();
