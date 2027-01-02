/** A whole Cotal host on this computer, for a trial of a released app: a sign-in that somebody approves, an account with two spaces, and behind
 *  each space the real auth and delivery services on a real broker. The sign-in, the catalog and the account's routes are stand-ins. Everything
 *  else is this checkout's own code. Usage: probe-host.ts <empty folder> <port>. */
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { SERVICE_AUTHORITY_MAX_BYTES, composeSpaceAuth, createBrokerAuth, createSpaceAccountAuth, isReachable, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, serverConfig, setupSpaceStreams, type SecretStore } from "@cotal-ai/core";
import { deriveOwnerForIdpSubject, ensureCalloutAuth, ensureIssuer, ensureOwnerSecret, ensurePinnedIdp, grantActor, loadOwnerSecret, mintServiceCallerPayloadObserverCreds, saveServiceKeys, startAuthService } from "@cotal-ai/auth";
import { connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey } from "@cotal-ai/workspace";
import { startDeliveryService } from "@cotal-ai/delivery";
import { freePort } from "@cotal-ai/smoke-kit";

const root = resolve(process.argv[2]!), PORT = Number(process.argv[3]), origin = `http://127.0.0.1:${PORT}`, idpUrl = `${origin}/api/auth`;
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_TELEMETRY") delete process.env[key];
process.env.COTAL_HOME = join(root, "home");
for (const dir of [root, join(root, "home")]) mkdirSync(dir, { recursive: true, mode: 0o700 });

type Jose = {
  generateKeyPair(alg: string): Promise<{ publicKey: CryptoKey; privateKey: CryptoKey }>;
  exportJWK(key: CryptoKey): Promise<Record<string, unknown>>;
  SignJWT: new (payload: Record<string, unknown>) => any;
};
const { SignJWT, exportJWK, generateKeyPair } = await import(pathToFileURL(createRequire(resolve("implementations/auth/package.json")).resolve("jose")).href) as Jose;
class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  constructor(readonly identity: { kind: "injected"; coordinate: string }) {}
  async get(key: string) { return this.values.get(key); }
  async put(key: string, value: string) { this.values.set(key, value); }
  async create(key: string, value: string) { if (this.values.has(key)) return false; this.values.set(key, value); return true; }
  async delete(key: string) { this.values.delete(key); }
}

const key = await generateKeyPair("EdDSA"), jwk = { ...await exportJWK(key.publicKey), kid: "trial" }, SUBJECT = "trial-owner";
const log = (...all: unknown[]) => console.log(new Date().toISOString().slice(11, 23), ...all);

// What a person does at the host, and what the trial reads or switches: /__trial/<what>
let session = 0, asked = 0, waiting: "nobody" | "waiting" | "approved" | "denied" = "nobody";
const sessions = new Set<string>();
const seen = { pagesOpened: 0, codes: 0, tokens: 0, signOuts: 0, machineReports: 0, desiredReads: 0, authorityCalls: 0 };
let refusedInstance: string | undefined, refusals = 0;
let down = false, failing = false, noList = false, report: { managers?: unknown; managerStartFailures?: unknown } | undefined, revision = 1;
const desired = new Map<string, number>(), targets = new Map<string, string>(), rows = new Map<string, Record<string, unknown>>();
const handle = () => `trial-session-${session}`;
const read = async (req: IncomingMessage) => { const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk as Buffer); return Buffer.concat(chunks); };
const answer = (res: ServerResponse, status: number, body: unknown = {}, headers: Record<string, string> = {}) => { res.writeHead(status, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
const account = { idpUrl, issuer: origin, sub: SUBJECT };

const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
  const url = new URL(req.url!, origin), path = url.pathname;
  if (path.startsWith("/__trial/")) {
    const what = path.slice("/__trial/".length);
    if (what === "approve") {
      const code = url.searchParams.get("code");
      if (code !== null && (waiting !== "waiting" || code !== `TRIAL-${asked}`)) return answer(res, 400, { error: "wrong-device-code" });
      waiting = "approved";
    }
    else if (what === "deny") waiting = "denied";
    else if (what === "down") down = true;
    else if (what === "error") failing = true;
    else if (what === "up") down = failing = false;
    else if (what === "expire") sessions.clear();
    // From now on the space refuses this one registration and names no reason.
    else if (what === "refuse") refusedInstance = url.searchParams.get("instance") ?? undefined;
    else if (what === "nolist") noList = true;
    else if (what === "list") noList = false;
    return answer(res, 200, { refusals, waiting, down, desired: [...desired.keys()], revision, report, ...seen });
  }
  if (down) { req.socket.destroy(); return; }
  if (failing) { res.writeHead(502, { "content-type": "text/html" }); res.end("<h1>502 Bad Gateway</h1>"); return; }
  if (path !== "/api/auth/device/token") { const from = Date.now(); res.once("finish", () => log("request", req.method, path.replace(/[0-9a-f-]{36}/g, "<id>"), res.statusCode, `${Date.now() - from} ms`)); }
  if (path === "/approve") { seen.pagesOpened++; res.writeHead(200, { "content-type": "text/html" }); res.end("<h1>Approve this computer?</h1>"); return; }
  const signedIn = sessions.has(req.headers.authorization ?? "");
  if (path === "/api/auth/device/code") {
    seen.codes++; asked++; waiting = "waiting";
    return answer(res, 200, { device_code: `trial-device-${asked}`, user_code: `TRIAL-${asked}`, verification_uri: `${origin}/approve`, verification_uri_complete: `${origin}/approve?code=TRIAL-${asked}`, expires_in: 600, interval: 1 });
  }
  if (path === "/api/auth/device/token") {
    if (waiting === "denied") return answer(res, 400, { error: "access_denied" });
    if (waiting !== "approved") return answer(res, 400, { error: "authorization_pending" });
    waiting = "nobody"; session = asked;
    sessions.add(`Bearer ${handle()}`);
    log("signed in");
    return answer(res, 200, { access_token: handle(), expires_in: 86_400 });
  }
  if (path === "/api/auth/jwks") return answer(res, 200, { keys: [jwk] });
  if (path === "/api/auth/sign-out") { if (!signedIn) return answer(res, 401); seen.signOuts++; sessions.delete(req.headers.authorization!); return answer(res, 200); }
  if (path === "/api/auth/token") {
    if (!signedIn) return answer(res, 401);
    seen.tokens++;
    const now = Math.floor(Date.now() / 1000);
    const token = await new SignJWT({ email: "person@example.test" }).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject(SUBJECT).setIssuedAt(now).setExpirationTime(now + 900).sign(key.privateKey);
    return answer(res, 200, { token }, { link: '</catalog>; rel="https://cotal.ai/relations/space-catalog"' });
  }
  if (path === "/catalog" && noList) return answer(res, 503, { error: "unavailable" });
  if (path === "/catalog") return signedIn || req.headers.authorization ? answer(res, 200, { v: 1, account, spaces: [...rows.values()] }) : answer(res, 401);
  const machine = /^\/api\/cli\/machines\/([^/]+)(\/spaces)?$/.exec(path), intent = /^\/api\/machines\/([^/]+)\/spaces\/([^/]+)$/.exec(path);
  if (machine || intent) {
    if (!signedIn) return answer(res, 401);
    if (intent) {
      const { enabled, expectedRevision } = JSON.parse((await read(req)).toString()) as { enabled: boolean; expectedRevision: number }, space = decodeURIComponent(intent[2]!);
      if (expectedRevision !== revision) return answer(res, 409, { revision });
      if (desired.has(space) !== enabled) { revision++; if (enabled) desired.set(space, revision); else desired.delete(space); }
      log(space, enabled ? "is wanted" : "is not wanted");
      return answer(res, 200, { v: 1, machineId: intent[1], revision });
    }
    if (req.method === "PUT") {
      seen.machineReports++; report = JSON.parse((await read(req)).toString());
      return answer(res, 200, { v: 1, machine: { id: machine![1], lastSeenAt: new Date().toISOString() } });
    }
    seen.desiredReads++;
    const etag = JSON.stringify(String(revision));
    if (req.headers["if-none-match"] === etag) { res.writeHead(304); res.end(); return; }
    return answer(res, 200, { v: 1, machineId: machine![1], revision, account, spaces: [...desired.keys()].map(space => rows.get(space)), bindingRevisions: Object.fromEntries(desired) }, { etag });
  }
  const space = /^\/space\/([^/]+)(\/.*)$/.exec(path);
  if (space && targets.has(space[1]!)) {
    seen.authorityCalls++;
    const body = await read(req);
    if (refusedInstance && req.method === "POST" && space[2]!.endsWith("/manager-service-authority")) {
      const asked = (JSON.parse(body.toString()) as { request?: { operation?: string; instanceId?: string } }).request;
      if (asked?.operation === "prepare" && asked.instanceId === refusedInstance) { refusals++; return answer(res, 403, { error: "this registration is not accepted in this trial" }); }
    }
    const got = await fetch(`${targets.get(space[1]!)}${space[2]}${url.search}`, { method: req.method, headers: { "content-type": req.headers["content-type"] ?? "application/json", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) }, ...(body.length ? { body } : {}) });
    if (!got.ok) log(req.method, path, "answered", got.status);
    res.writeHead(got.status, { "content-type": got.headers.get("content-type") ?? "application/json" }); res.end(Buffer.from(await got.arrayBuffer())); return;
  }
  log("nobody serves", req.method, path);
  answer(res, 404);
};
const http = createServer((req, res) => { serve(req, res).catch(error => { log("failed", req.method, req.url, String(error)); if (!res.headersSent) answer(res, 500); else res.destroy(); }); });
await new Promise<void>(done => http.listen(PORT, "127.0.0.1", done));

const spaces = (process.env.PROBE_SPACES ?? "Rocket,Harbor").split(",").map(name => ({ id: `${name.toLowerCase()}-trial`, name }));
const broker = await createBrokerAuth("trial-broker"), accounts = await Promise.all(spaces.map(({ id }) => createSpaceAccountAuth(broker, id)));
const parts = await Promise.all(spaces.map(async ({ id }, at) => {
  const auth = composeSpaceAuth(broker, accounts[at]!), store = new MemoryStore({ kind: "injected", coordinate: `memory:${id}` });
  const callout = await ensureCalloutAuth(store, { space: id, operatorSeed: broker.operator.seed!, accountPub: auth.account.pub });
  await ensureIssuer(store, id);
  await ensureOwnerSecret(store, id);
  await saveServiceKeys(store, id, { dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed! } });
  const stateDir = join(root, `state-${at}`);
  mkdirSync(stateDir, { mode: 0o700 });
  ensurePinnedIdp(stateDir, idpUrl);
  return { id, auth, store, callout, stateDir };
}));
const port = await freePort(), servers = `nats://127.0.0.1:${port}`, js = join(root, "broker");
mkdirSync(js, { mode: 0o700 });
writeFileSync(join(js, "server.conf"), serverConfig(broker, accounts, { transport: { kind: "plaintext" }, port, storeDir: js, authTimeout: 10, maxPayload: SERVICE_AUTHORITY_MAX_BYTES + 1024, extraAccounts: parts.map(({ callout }) => ({ pub: callout.account.pub, jwt: callout.account.jwt })) }));
const nats = spawn("nats-server", ["-c", join(js, "server.conf")], { stdio: ["ignore", "inherit", "inherit"], windowsHide: true });
nats.once("exit", code => { log("the broker ended with", code); process.exit(1); });
process.once("exit", () => nats.kill());
for (let i = 0; i < 100 && !await isReachable(servers); i++) await new Promise(done => setTimeout(done, 200));
for (const { id, auth, store, stateDir } of parts) {
  await setupSpaceStreams({ servers, space: id, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, id))!, origin, SUBJECT);
  grantActor(stateDir, { owner, actor: "cli", scope: ["supervise", "spawn", "run", "agent-apps", "role:default"], allowSubscribe: [">"], allowPublish: [">"] });
  const service = await startAuthService({ context: { accountPublicKey: auth.account.pub, lifecycleUid: mintLifecycleUid() }, space: id, servers, store, storeIdentity: store.identity, stateDir, publicFace: { port: 0, trustedProxy: false }, calloutLimits: { authTimeoutMs: 10_000 },
    serviceEndpoints: { startup: { kind: "normal" as const }, callerPayload: { observerCreds: () => mintServiceCallerPayloadObserverCreds({ pub: auth.sys.pub, signingSeed: auth.sys.signingSeed! }) } } });
  const target = service.publicUrl!.replace(/\/$/, ""), composition = { injected: true } as const, deliveries = new MemoryStore({ kind: "injected", coordinate: `memory:delivery:${id}` });
  await deliveries.put(deliveryCredsKey(id, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await deliveries.put(membershipRwCredsKey(id, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await deliveries.put(membershipObserverCredsKey(id, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await deliveries.put(connectionEvictorCredsKey(id, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  await startDeliveryService({ context: { accountPublicKey: auth.account.pub, lifecycleUid: mintLifecycleUid() }, space: id, servers, store: deliveries, storeIdentity: deliveries.identity, stateDir: join(root, `delivery-${id}`) });
  const published = await (await fetch(`${target}/.well-known/cotal-mesh`)).json() as Record<string, any>;
  targets.set(id, target);
  rows.set(id, { id, slug: id, name: spaces.find(space => space.id === id)!.name, kind: "team", role: "owner", registration: { ...published, space: id, tlsRequired: false, userAuth: { ...published.userAuth, endpoints: { url: `${origin}/space/${id}` } } } });
}
log("ready", origin);
writeFileSync(join(root, "ready"), origin);
