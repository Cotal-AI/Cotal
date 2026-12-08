/** Owned-broker suite for the public service endpoint authority door. One hosted context
 * (`startAuthService` with `serviceEndpoints`) on a JWT-permission broker serves the route on its
 * loopback and public faces. The provider client and the HTTP client reach it over real HTTP; the
 * host handle names the endpoint and approves, refuses and revokes. The signed IdP is a loopback
 * fixture serving /token and JWKS, and the owners' interactive actor rows are fixture rows. Section K
 * moves one engine-written proposal past its expiry ("sim expiry": a controlled fixture timestamp,
 * not 24 h elapsed). Nothing here is native, Cloud or production acceptance, and nothing proves a
 * human decision. */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SignJWT, calculateJwkThumbprint, exportJWK, generateKeyPair } from "jose";
import { createAccount } from "@nats-io/nkeys";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect } from "@nats-io/transport-node";
import {
  SERVICE_ACCESS_TTL_SECONDS, SERVICE_AUTHORITY_MAX_BYTES, VOID_SCHEMA, VOID_SCHEMA_DIGEST, contractDigest, epAuthBucket, epgateKey, mintCreds, newIdentity, parseServiceAuthorityResult, setupSpaceStreams,
  endpointToken, epClassQueueGroup, serveAuthenticityOf, singleDocumentClosure, spacePrefix, standaloneConnectOpts, type ParsedArgs, type SecretStore, type ServiceAuthorityRequest, type ServiceAuthorityResult,
} from "@cotal-ai/core";
import { bootDeliveryDaemon } from "../../manager/smoke/_boot-delivery.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { cotalAuthProvider } from "../src/provider.js";
import { deriveOwnerForIdpSubject } from "../src/derive.js";
import { grantActor } from "../src/ledger.js";
import { fetchIdpJwt, saveIdpSession } from "../src/login.js";
import { authClientSentinelKey, ensurePinnedIdp, loadOwnerSecret, saveAuthServiceInfo } from "../src/store.js";
import type { ServiceEndpointHost, ServiceHostRequest, ServiceHostResult } from "../src/service-host-contract.js";
import { postRemoteServiceAuthority, readRemoteServiceAuthorityInfo, serviceAuthorityUrl } from "../src/service-authority-client.js";
import { serviceEndpointHostCall } from "../src/service-host-client.js";
import { mintServiceCallerPayloadObserverCreds } from "../src/service-caller-payload-bootstrap.js";
import { serviceAuthorityEngineRequestId, serviceHostGranterFor } from "../src/service-endpoint-authority.js";
import { SERVICE_EVICTION_HOLD_MARGIN_S, SERVICE_EVICTION_HOLD_ROUNDING_S } from "../src/service-host-decisions.js";
import { serviceHostOperationId } from "../src/service-host-kernel.js";
import { serviceMarkerCeilSeconds } from "../src/service-host-ops.js";
import { authServiceConfiguration } from "../src/service.js";
import { startAuthService, type AuthServiceHandle } from "../src/service-host.js";
import { CLOCK_TOLERANCE_SEC } from "../src/token.js";
import { checks } from "./_service-custody-fixture.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const c = checks();
const rid = () => randomBytes(16).toString("hex");
const call = (host: ServiceEndpointHost, req: object): Promise<ServiceHostResult> => host(req as ServiceHostRequest);
const operator = { kind: "operator", auditId: "fixture-operator" } as const;
const endpoint = "org.example.orders", reserved = "auth";

/** Forward the real request body and proof through a public mount unrecognizable to the upstream. */
async function authorityProxy(upstream: string) {
  const mounts = ["/s/proxy-space", "/issuer/proxy-space", "/unlisted/proxy-space"];
  const proxy = createServer(async (req, res) => {
    if (!mounts.some(path => req.url === `${path}/service-endpoint-authority`)) { res.writeHead(404).end(); return; }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const headers = new Headers();
      for (const [name, value] of Object.entries(req.headers)) {
        if (typeof value === "string" && ["content-type", "authorization", "dpop", "cotal-computer-assertion", "forwarded", "x-forwarded-host"].includes(name)) headers.set(name, value);
      }
      const answer = await fetch(serviceAuthorityUrl(upstream), {
        method: req.method, headers, ...(chunks.length ? { body: Buffer.concat(chunks) } : {}),
      });
      const replyHeaders: Record<string, string> = {};
      answer.headers.forEach((value, name) => { replyHeaders[name] = value; });
      res.writeHead(answer.status, replyHeaders);
      res.end(Buffer.from(await answer.arrayBuffer()));
    } catch { res.writeHead(502).end(); }
  });
  const listen = (host: string) => new Promise<void>((resolve, reject) => {
    const fail = (error: Error) => reject(error);
    proxy.once("error", fail);
    proxy.listen(0, host, () => { proxy.off("error", fail); resolve(); });
  });
  let host = "[::1]";
  try { await listen("::1"); }
  catch (error) {
    if (!["EAFNOSUPPORT", "EADDRNOTAVAIL"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    host = "127.0.0.1";
    await listen(host);
  }
  const origin = `http://${host}:${(proxy.address() as { port: number }).port}`;
  return { base: origin + mounts[0], alias: origin + mounts[1], unlisted: origin + mounts[2], close: () => new Promise<void>(resolve => proxy.close(() => resolve())) };
}

/** Use the installed release's HTTP client and parser, not a local copy of its schema. */
async function releasedClientDenial(module: string, url: string, envelope: object) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { readFileSync } from "node:fs";
    const { postRemoteServiceAuthority } = await import(process.argv[1]);
    const { url, envelope } = JSON.parse(readFileSync(0, "utf8"));
    try {
      const { state, reason } = await postRemoteServiceAuthority(url, envelope);
      console.log(JSON.stringify({ state, reason }));
    } catch (error) {
      console.log(JSON.stringify({ outcome: error.outcome, httpStatus: error.httpStatus }));
    }
  `, module], { stdio: ["pipe", "pipe", "inherit"], timeout: 35_000,
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("COTAL_"))), DO_NOT_TRACK: "1" } });
  const done = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject); child.once("close", resolve);
  });
  child.stdin.end(JSON.stringify({ url, envelope }));
  let output = "";
  for await (const chunk of child.stdout) output += String(chunk);
  if (await done !== 0) throw new Error("released authority client failed to run");
  return JSON.parse(output) as { state?: string; reason?: string; outcome?: string; httpStatus?: number };
}

// ---- the signed IdP fixture -----------------------------------------------------------------------
const key = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(key.publicKey), kid: "svauth-idp" };
const sessions = new Map<string, string>();
let computerJwks: { keys: object[] } | undefined;
let jwksMode: "down" | "redirect" | undefined, jwksReads = 0, redirectedReads = 0;
let beforeJwksReply: (() => void) | undefined;
let redirectTarget = "";
let origin = "";
const mint = (sub: string, aud = origin) => {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(aud).setSubject(sub).setIssuedAt(now).setExpirationTime(now + 120).sign(key.privateKey);
};
const idp = createServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  if (req.url === "/api/auth/jwks") return void res.end(JSON.stringify({ keys: [jwk] }));
  if (req.url?.startsWith("/computer-jwks") && computerJwks) {
    jwksReads++;
    beforeJwksReply?.();
    if (jwksMode === "down") { res.writeHead(503); return void res.end("{}"); }
    if (jwksMode === "redirect") { res.writeHead(302, { location: redirectTarget }); return void res.end(); }
    return void res.end(JSON.stringify(computerJwks));
  }
  const sub = req.url === "/api/auth/token" ? sessions.get((req.headers.authorization ?? "").replace(/^Bearer /, "")) : undefined;
  if (sub === undefined) { res.writeHead(401); return void res.end("{}"); }
  res.end(JSON.stringify({ token: await mint(sub) }));
});
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", () => r()));
const idpPort = (idp.address() as { port: number }).port;
origin = `http://127.0.0.1:${idpPort}`;
const idpUrl = `${origin}/api/auth`;
for (const s of ["a", "b", "c"]) sessions.set(`session-${s}`, `user-${s}`);

// ---- contract fixtures --------------------------------------------------------------------------
const cmd = (name: string, cls = "ephemeral") => ({ name, class: cls, targeted: false, capability: "read", inputDigest: VOID_SCHEMA_DIGEST, outputDigest: VOID_SCHEMA_DIGEST,
  ...(cls === "journal" ? { admissionCeiling: { maxBytes: 1024, maxDepth: 4, maxItems: 16 } } : {}) });
const cluster = (urn: string, commands: object[]) => {
  const document = { urn, revision: 1, attributes: [], events: [], commands };
  return { document, ...singleDocumentClosure(document) };
};
const orders = cluster("org.example.orders", [cmd("lookup")]), extra = cluster("org.example.extra", [cmd("count")]);
const registration = (...cs: Array<ReturnType<typeof cluster>>) => ({ clusterDigests: cs.map((x) => x.closureDigest), contractArtifacts: cs.flatMap((x) => [x.manifest, x.document]) });

const fx = await startHostedAuthFixture("svauth", 1, { maxPayload: 4 * 1024 * 1024 });
const [a] = fx.accounts;
const space = a.space, accountPublicKey = a.accountPublicKey;
const handles: AuthServiceHandle[] = [];
const prevHome = process.env.COTAL_HOME;
let harness: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
try {
  await setupSpaceStreams({ servers: fx.servers, space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  const stateDir = join(fx.dir, "svauth-state"), clientDir = join(fx.dir, "svauth-client"), home = join(fx.dir, "svauth-home");
  for (const d of [stateDir, clientDir, home]) mkdirSync(d, { recursive: true });
  ensurePinnedIdp(stateDir, idpUrl); ensurePinnedIdp(clientDir, idpUrl);
  const ownerSecret = (await loadOwnerSecret(a.store, space))!;
  const ownerOf = (sub: string) => deriveOwnerForIdpSubject(ownerSecret, origin, sub);
  const [ownerA, ownerB, ownerC] = ["user-a", "user-b", "user-c"].map(ownerOf);
  // Fixture rows: A signs in from the CLI, B from the web; C has no interactive row.
  grantActor(stateDir, { owner: ownerA, actor: "cli", scope: [], allowSubscribe: [], allowPublish: [] });
  const webApp = grantActor(stateDir, { owner: ownerA, actor: "web_app", scope: [], allowSubscribe: [], allowPublish: [] });
  const webB = grantActor(stateDir, { owner: ownerB, actor: "web", scope: [], allowSubscribe: [], allowPublish: [] });
  process.env.COTAL_HOME = home;
  const signIn = (s: "a" | "b" | "c") => saveIdpSession(home, idpUrl, { token: `session-${s}`, expiresAt: Math.floor(Date.now() / 1000) + 600, sub: `user-${s}` });
  const inputs = { context: { accountPublicKey, lifecycleUid: "life-0" }, space, servers: fx.servers, store: a.store, storeIdentity: a.store.identity,
    stateDir, publicFace: { port: 0, advertisedServer: "wss://broker.example.test", trustedProxy: false } };
  const raw = async (base: string, body: unknown, init: { method?: string; headers?: Record<string, string> } = {}) => {
    const r = await fetch(`${base}/service-endpoint-authority`, { method: init.method ?? "POST", headers: { "content-type": "application/json", ...init.headers },
      ...(init.method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    const text = await r.text();
    let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json as Record<string, unknown>, cacheControl: r.headers.get("cache-control"), nonce: r.headers.get("dpop-nonce") };
  };

  // ---- A: default off ----
  const off = await startAuthService(inputs);
  handles.push(off);
  const offGet = await raw(off.url, null, { method: "GET" }), offPost = await raw(off.publicUrl!, {});
  c.check("A1 without serviceEndpoints the route answers 404 on both faces", offGet.status === 404 && offPost.status === 404, { offGet, offPost });
  await off.close();

  const on = await startAuthService({ ...inputs, serviceEndpoints: { startup: { kind: "normal" }, callerPayload: {
    observerCreds: () => mintServiceCallerPayloadObserverCreds({ pub: a.auth.sys.pub, signingSeed: a.auth.sys.signingSeed! }),
  } } });
  handles.push(on);
  const host = on.serviceEndpointHost!, pub = on.publicUrl!;
  saveAuthServiceInfo(clientDir, { url: on.url, pid: process.pid, cap: on.cap });
  const clientStore: SecretStore = {
    get: async (k) => (k === authClientSentinelKey(space) ? a.sentinelCreds : undefined),
    put: async () => { throw new Error("client must not write the store"); }, create: async () => false, delete: async () => {},
  };
  const request = (operation: string, fields: object, instanceId: string, requestId = rid()) =>
    ({ v: 1, kind: "service-endpoint-authority", operation, requestId, space, accountPublicKey, endpoint, instanceId, ...fields }) as ServiceAuthorityRequest;
  const register = (instanceId: string, reg: { clusterDigests: string[]; contractArtifacts: unknown[] } = registration(orders), requestId = rid()) =>
    request("register", { registration: reg, expected: { state: "unregistered" } }, instanceId, requestId);
  const status = (instanceId: string, requestId: string) => request("status", { target: { kind: "operation", operation: "register", requestId } }, instanceId);
  const viaProvider = async (who: "a" | "b" | "c", r: ServiceAuthorityRequest): Promise<ServiceAuthorityResult> => {
    signIn(who);
    return (await cotalAuthProvider.serviceEndpointAuthority!({ store: clientStore, dir: clientDir, request: r })).result;
  };
  const opRead = async (operationId: string) => call(host, { v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "operation-read", input: { operationId }, granter: operator });
  const propRead = async (proposalId: string) => call(host, { v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "proposal-read", input: { proposalId }, granter: operator });
  const engineOp = (owner: string, r: ServiceAuthorityRequest) => serviceHostOperationId(space, serviceAuthorityEngineRequestId({ space, accountPublicKey }, owner, r, "register", r.requestId));
  const idpProof = async (s: "a" | "b" | "c") => ({ kind: "idp" as const, token: await fetchIdpJwt(idpUrl, `session-${s}`) });
  const denied = (r: ServiceAuthorityResult, reason: string) => r.state === "denied" && r.reason === reason;
  const hostRoute = async (base: string, body: unknown, init: { method?: string; headers?: Record<string, string> } = {}) => {
    const r = await fetch(`${base}/service-endpoint-host`, { method: init.method ?? "POST", headers: { "content-type": "application/json", ...init.headers },
      ...(init.method === "GET" ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) });
    const text = await r.text();
    let json: unknown; try { json = JSON.parse(text); } catch { json = text; }
    return { status: r.status, body: json as Record<string, any>, cacheControl: r.headers.get("cache-control") };
  };
  const tokenA = await fetchIdpJwt(idpUrl, "session-a"), tokenB = await fetchIdpJwt(idpUrl, "session-b");
  const hostReq = (operation: string, input: object, requestId = rid()) => ({ v: 1, kind: "service-endpoint-host", requestId, operation, input });

  // ---- B: info ----
  const info = await cotalAuthProvider.serviceEndpointInfo!({ store: clientStore, dir: clientDir, space });
  c.check("B1 the provider reads the receiver's own account and space over the loopback face", info.space === space && info.accountPublicKey === accountPublicKey, info);
  const pubInfo = await readRemoteServiceAuthorityInfo(pub, space), pubGet = await raw(pub, null, { method: "GET" });
  c.check("B2 the public face serves the same info, not stored", pubInfo.accountPublicKey === accountPublicKey && pubGet.cacheControl === "no-store", pubGet);
  const jwks = (await (await fetch(`${on.url}/jwks`)).json()) as { keys: Array<{ kid: string; x: string }> };
  const identity = serveAuthenticityOf(info);
  c.check("B3 the info names the issuer and the same public Ed25519 keys GET /jwks publishes, on both faces",
    identity.issuer.length > 0 && identity.keys.length === jwks.keys.length && identity.keys.every((k, i) => k.kid === jwks.keys[i]!.kid && k.x === jwks.keys[i]!.x)
    && JSON.stringify(pubInfo) === JSON.stringify(info), { info, jwks });

  // ---- C: register through the provider ----
  const i1 = rid(), i2 = rid(), i3 = rid(), i4 = rid();
  const r1 = register(i1);
  const first = await viaProvider("a", r1);
  c.check("C1 a first register answers approval-required with its proposal", first.state === "approval-required" && /^[0-9a-f]{64}$/.test(first.proposalId), first);
  const proposalId = first.state === "approval-required" ? first.proposalId : "";
  const p1 = await propRead(proposalId);
  const pv = p1.state === "present" ? p1.record.value as { owner: string; clusterDigests: string[]; commands: Array<{ name: string; clusterDigest: string }>; proposalDigest: string } : undefined;
  c.check("C1 the proposal holds the derived owner and only the verified closure's commands", pv?.owner === ownerA && pv.clusterDigests.join() === orders.closureDigest
    && pv.commands.map((x) => `${x.name}@${x.clusterDigest}`).join() === `lookup@${orders.closureDigest}` && first.state === "approval-required" && pv.proposalDigest === first.proposalDigest, p1);
  const narrow = await opRead(serviceHostOperationId(space, r1.requestId)), full = await opRead(engineOp(ownerA, r1));
  c.check("C2 the engine binding is keyed by the full public tuple, not the bare requestId", narrow.state === "absent" && full.state === "present", { narrow, full });
  const again = await viaProvider("a", r1), p1b = await propRead(proposalId);
  c.check("C3 a replay with a fresh proof answers the same proposal and writes nothing new",
    again.state === "approval-required" && again.proposalId === proposalId && p1b.state === "present" && p1.state === "present" && p1b.record.revision === p1.record.revision, { again, p1b });
  const changed = await raw(on.url, { request: { ...r1, registration: registration(orders, extra) }, proof: await idpProof("a") });
  c.check("C4 a changed body under the same request id is a conflict (409)", changed.status === 409 && changed.body.reason === "conflict", changed);
  const rB = register(i2, registration(orders), r1.requestId);
  const other = await viaProvider("b", rB);
  c.check("C5 another owner's equal request id binds its own proposal", other.state === "approval-required" && other.proposalId !== proposalId, other);
  const otherProposal = other.state === "approval-required" ? other.proposalId : "";
  const sameSelector = await viaProvider("b", register(i1, registration(orders), r1.requestId));
  c.check("C6 another owner on a live selector is refused selector-pending, not given that proposal", denied(sameSelector, "selector-pending"), sameSelector);
  const machine = cluster("ai.cotal.machine", [cmd("machine-status")]);
  const legacyMachine = () => ({ ...register(rid(), registration(machine)), endpoint: "ai.cotal.machine" });
  const machineA = legacyMachine(), machineB = legacyMachine();
  const legacyA = await raw(pub, { request: machineA, proof: await idpProof("a") });
  const legacyB = await raw(pub, { request: machineB, proof: await idpProof("b") });
  const legacyReplay = await raw(pub, { request: machineA, proof: await idpProof("a") });
  c.check("C6b without a computer assertion pin, legacy machine registers create separate proposals and replay the same proposal",
    [legacyA, legacyB, legacyReplay].every((r) => r.status === 202 && r.body.state === "approval-required" && typeof r.body.proposalId === "string")
    && legacyA.body.proposalId !== legacyB.body.proposalId && legacyA.body.proposalId === legacyReplay.body.proposalId,
    { legacyA, legacyB, legacyReplay });
  const rC = register(i3);
  const noRow = await viaProvider("c", rC), cOp = await opRead(engineOp(ownerC, rC));
  c.check("C7 an owner without a current interactive row is refused and binds nothing", denied(noRow, "permission-denied") && cOp.state === "absent", { noRow, cOp });
  for (const control of ["auth", "delivery", "manager"]) {
    const rN = { ...register(rid()), endpoint: control } as ServiceAuthorityRequest;
    const first = await raw(on.url, { request: rN, proof: await idpProof("a") }), again = await viaProvider("a", rN), nOp = await opRead(engineOp(ownerA, rN));
    c.check(`C8 a register naming the native control endpoint ${control} is a definite 403 permission-denied and binds nothing`, first.status === 403
      && first.body.state === "denied" && first.body.reason === "permission-denied" && denied(again, "permission-denied") && nOp.state === "absent", { first, again, nOp });
  }

  // ---- D: owner operation status ----
  const s1 = await viaProvider("a", status(i1, r1.requestId));
  c.check("D1 the owner's operation status is proposed with its proposal", s1.state === "status" && s1.status.state === "proposed" && s1.status.proposalId === proposalId
    && first.state === "approval-required" && s1.status.proposalDigest === first.proposalDigest, s1);
  const s2 = await viaProvider("b", status(i1, r1.requestId));
  c.check("D2 another owner cannot read that operation", denied(s2, "not-found"), s2);
  const s3 = await viaProvider("a", request("status", { target: { kind: "instance" } }, i1));
  c.check("D3 instance status at a selector where the owner holds no assignment is not-found", denied(s3, "not-found"), s3);
  const s4 = await raw(on.url, { request: status(i1, r1.requestId), proof: { kind: "service-access", token: "fixture-access" } });
  c.check("D4 a service proof that does not verify is unauthenticated (401)", s4.status === 401 && s4.body.reason === "unauthenticated", s4);

  // ---- E: proof and envelope refusals ----
  const st = status(i1, r1.requestId);
  const garbage = await raw(on.url, { request: st, proof: { kind: "idp", token: "not-a-jwt" } });
  const wrongAud = await raw(on.url, { request: st, proof: { kind: "idp", token: await mint("user-a", "https://elsewhere.example") } });
  c.check("E1 a bad or wrong-audience proof is unauthenticated (401) and parses as denied", garbage.status === 401 && wrongAud.status === 401
    && parseServiceAuthorityResult(garbage.body, st).state === "denied" && wrongAud.body.reason === "unauthenticated", { garbage, wrongAud });
  const acct = await raw(on.url, { request: { ...st, accountPublicKey: createAccount().getPublicKey() }, proof: { kind: "idp", token: "not-a-jwt" } });
  const sp = await raw(on.url, { request: { ...st, space: "another-space" }, proof: await idpProof("a") });
  c.check("E2 another account is refused (403) before the proof is verified", acct.status === 403 && acct.body.reason === "account-mismatch", acct);
  c.check("E2 a request for another space is refused (403)", sp.status === 403 && sp.body.reason === "account-mismatch", sp);
  const browser = await raw(on.url, { request: st, proof: await idpProof("a") }, { headers: { origin: "https://evil.example" } });
  const media = await raw(on.url, "{}", { headers: { "content-type": "text/plain" } });
  const huge = await raw(on.url, `"${"x".repeat(SERVICE_AUTHORITY_MAX_BYTES)}"`);
  const shape = await raw(on.url, { request: { ...st, extra: 1 }, proof: await idpProof("a") });
  c.check("E3 browser origin 403, media 415, an envelope over 2 MiB 413, an unknown field 400",
    browser.status === 403 && media.status === 415 && huge.status === 413 && shape.status === 400, { browser: browser.status, media: media.status, huge: huge.status, shape: shape.status });

  // ---- F: closure compilation ----
  const missing = { clusterDigests: [orders.closureDigest], contractArtifacts: [orders.manifest] };
  const extraneous = { clusterDigests: [orders.closureDigest], contractArtifacts: [orders.manifest, orders.document, extra.document] };
  const tampered = { clusterDigests: [orders.closureDigest], contractArtifacts: [orders.manifest, { ...orders.document, revision: 2 }] };
  const journal = cluster("org.example.jobs", [cmd("enqueue", "journal")]);
  const results = [];
  for (const reg of [missing, extraneous, tampered]) results.push(await viaProvider("a", register(i4, reg)));
  const journalled = await viaProvider("a", register(i4, registration(journal)));
  c.check("F1 a missing, extraneous or tampered artifact refuses as closure-invalid", results.every((r) => denied(r, "closure-invalid")), results);
  c.check("F2 a journal-class command refuses as unsupported-runtime", denied(journalled, "unsupported-runtime"), journalled);
  c.check("F3 no refused closure reached the capacity index: the selector is still free", (await viaProvider("a", register(i4))).state === "approval-required");
  // A registration may carry the schema closures its commands reference (here the canonical void
  // closure), verified whole; a legacy body without them is still admitted.
  const voidClosure = singleDocumentClosure(VOID_SCHEMA);
  const withVoid = { clusterDigests: [orders.closureDigest], contractArtifacts: [orders.manifest, orders.document, voidClosure.manifest, VOID_SCHEMA] };
  const f4 = await viaProvider("a", register(rid(), withVoid));
  c.check("F4 a registration that submits the void schema closure its commands reference is admitted", f4.state === "approval-required", f4);
  const schemaNoRoot = { ...withVoid, contractArtifacts: [orders.manifest, orders.document, voidClosure.manifest] };
  const otherSchema = singleDocumentClosure({ type: "string" });
  const schemaUnreferenced = { ...withVoid, contractArtifacts: [orders.manifest, orders.document, otherSchema.manifest, { type: "string" }] };
  const forgedManifest = { ...voidClosure.manifest, members: [contractDigest({ type: "string" })] };
  const schemaForged = { ...withVoid, contractArtifacts: [orders.manifest, orders.document, forgedManifest, VOID_SCHEMA, { type: "string" }] };
  const schemaRefusals = [];
  for (const reg of [schemaNoRoot, schemaUnreferenced, schemaForged]) schemaRefusals.push(await viaProvider("a", register(rid(), reg)));
  c.check("F5 a schema closure without its root, one no command references, and one whose manifest does not recompile all refuse closure-invalid",
    schemaRefusals.every((r) => denied(r, "closure-invalid")), schemaRefusals);
  // The refusals a referenced schema closure can reach only once a command names it: a member the
  // manifest lists but the body does not carry; a member the body carries but the root never reaches
  // (the void schema refers to nothing, so the profile compile refuses it); and a manifest whose
  // submitted bundle recompiles to another digest, here one listing its own root as a member, which
  // the compile drops. The register answer carries only the reason, so each shape gets its own cell.
  const stringSchema = { type: "string" };
  const widened = { v: 1, root: contractDigest(VOID_SCHEMA), members: [contractDigest(stringSchema)].sort() };
  const widenedDigest = contractDigest(widened);
  const refersWidened = cluster("org.example.widened", [{ ...cmd("lookup"), inputDigest: widenedDigest }]);
  const memberMissing = { clusterDigests: [refersWidened.closureDigest], contractArtifacts: [refersWidened.manifest, refersWidened.document, widened, VOID_SCHEMA] };
  const memberUnreachable = { clusterDigests: [refersWidened.closureDigest], contractArtifacts: [refersWidened.manifest, refersWidened.document, widened, VOID_SCHEMA, stringSchema] };
  const selfListed = { v: 1, root: contractDigest(VOID_SCHEMA), members: [contractDigest(VOID_SCHEMA)] };
  const refersSelfListed = cluster("org.example.selflisted", [{ ...cmd("lookup"), inputDigest: contractDigest(selfListed) }]);
  const recompilesElsewhere = { clusterDigests: [refersSelfListed.closureDigest], contractArtifacts: [refersSelfListed.manifest, refersSelfListed.document, selfListed, VOID_SCHEMA] };
  const f6a = await viaProvider("a", register(rid(), memberMissing)), f6b = await viaProvider("a", register(rid(), memberUnreachable)), f6c = await viaProvider("a", register(rid(), recompilesElsewhere));
  c.check("F6 a referenced schema closure whose manifest names a member the body does not carry refuses closure-invalid", denied(f6a, "closure-invalid"), f6a);
  c.check("F6 a referenced schema closure whose body carries a member its root never reaches refuses closure-invalid", denied(f6b, "closure-invalid"), f6b);
  c.check("F6 a referenced schema closure whose manifest lists its own root as a member recompiles to another digest and refuses closure-invalid", denied(f6c, "closure-invalid"), f6c);

  // ---- G: create-only name binding through the host ----
  const bindReq = { v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "name-bind", granter: operator,
    input: { endpoint, owner: ownerA, expectedRevision: 0, claimReference: "fixture-verified-namespace" } };
  const g1 = await call(host, bindReq), g2 = await call(host, bindReq);
  const nameRevision = g1.state === "bound" ? g1.binding.revision : -1;
  c.check("G1 an operator binds the name to its owner", g1.state === "bound" && g1.binding.owner === ownerA && nameRevision > 0, g1);
  c.check("G2 the identical request recovers the same binding at the same revision", g2.state === "bound" && g2.binding.revision === nameRevision, g2);
  const g3 = await call(host, { ...bindReq, input: { ...bindReq.input, claimReference: "another-claim" } });
  const g4 = await call(host, { ...bindReq, requestId: rid(), input: { ...bindReq.input, owner: ownerB } });
  c.check("G3 the same request id with a changed claim is a conflict", g3.state === "denied" && g3.reason === "conflict", g3);
  c.check("G4 another request for a bound name is refused name-bound", g4.state === "denied" && g4.reason === "name-bound", g4);
  const g5 = await call(host, { ...bindReq, requestId: rid(), input: { ...bindReq.input, expectedRevision: nameRevision } });
  const g6 = await call(host, { ...bindReq, requestId: rid(), input: { ...bindReq.input, endpoint: reserved } });
  let g7 = ""; try { await call(host, { ...bindReq, requestId: rid(), granter: { kind: "owner", owner: ownerA } }); } catch (e) { g7 = (e as Error).message; }
  c.check("G5 update, a native control name and an owner granter are refused", g5.state === "denied" && g5.reason === "unsupported"
    && g6.state === "denied" && g6.reason === "permission-denied" && /operator decision/.test(g7), { g5, g6, g7 });

  // ---- H: approval and status ----
  const nameOwned = await viaProvider("b", register(rid()));
  c.check("H1 another owner cannot register under a bound name", denied(nameOwned, "name-owned"), nameOwned);
  const p1c = await propRead(proposalId);
  const decide = (owner: string, pid: string, revision: number, decision: "approve" | "refuse", callerCeiling: object[] = []) => call(host, { v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide",
    granter: { kind: "owner", owner }, input: { proposalId: pid, expectedProposalRevision: revision, expectedNameRevision: nameRevision, decision, callerCeiling } });
  const pOther = await propRead(otherProposal);
  const bApprove = await decide(ownerB, otherProposal, pOther.state === "present" ? pOther.record.revision : 0, "approve");
  c.check("H2 an owner's proposal under another owner's name cannot be approved", bApprove.state === "denied" && bApprove.reason === "name-claim-required", bApprove);
  const approved = await decide(ownerA, proposalId, p1c.state === "present" ? p1c.record.revision : 0, "approve",
    [{ endpoint, command: "lookup", instanceId: i1, instanceOnly: true }]);
  const approval = approved.state === "approved" ? approved.approval : undefined;
  c.check("H3 the owner approves through the host", approval !== undefined && approval.proposalId === proposalId, approved);
  const s5 = await viaProvider("a", status(i1, r1.requestId));
  c.check("H4 status reports approved-unregistered with the approval's digest", s5.state === "status" && s5.status.state === "approved-unregistered"
    && s5.status.approvalDigest === approval?.approvalDigest, s5);
  const replayed = await viaProvider("a", r1);
  c.check("H5 a register replay after approval enters the registration phase and registers, never a credential",
    replayed.state === "registered" && replayed.witness.registrationRequestId === r1.requestId, replayed);
  const hRead = await hostRoute(pub, { idpToken: tokenA, request: hostReq("instance-read", { endpoint, instanceId: i1 }) });
  const hMissing = await hostRoute(pub, { idpToken: tokenA, request: hostReq("instance-read", { endpoint, instanceId: rid() }) });
  const hForeign = await hostRoute(pub, { idpToken: tokenB, request: hostReq("instance-read", { endpoint, instanceId: i1 }) });
  const hList = await hostRoute(pub, { idpToken: tokenA, request: hostReq("instance-list", { owner: ownerA, cursor: null, limit: 1 }) });
  const hReadValue = hRead.body.state === "present" ? hRead.body.record.value as { state: string; approvalDigest: string | null } : undefined;
  const hListValue = hList.body.state === "page" ? hList.body.records[0]?.value as { instanceId: string } | undefined : undefined;
  c.check("H6 the owner reads its registered instance with approval material and lists it through the host contract",
    hReadValue?.state === "registered" && hReadValue.approvalDigest === approval?.approvalDigest
    && hList.body.state === "page" && hList.body.records.length === 1 && hListValue?.instanceId === i1, { hRead, hList });
  c.check("H7 missing and foreign instance reads reveal the same absence", hMissing.body.state === "absent" && hForeign.body.state === "absent", { hMissing, hForeign });
  const hGrant = await hostRoute(pub, { idpToken: tokenA, request: hostReq("caller-grant", {
    grantee: { owner: ownerA, actor: "web_app", lifecycleUid: webApp.lifecycleUid! },
    service: { endpoint, instanceId: i1, approvalDigest: approval?.approvalDigest },
    capabilities: [{ endpoint, command: "lookup", instanceId: i1, instanceOnly: true }], expectedPolicyRevision: 0,
  }) });
  const hPolicy = await hostRoute(pub, { idpToken: tokenA, request: hostReq("caller-policy-read", {
    grantee: { owner: ownerA, actor: "web_app", lifecycleUid: webApp.lifecycleUid! }, service: null,
  }) });
  c.check("H8 an actual caller grant uses the instance readback and the owner reads its own web_app policy unfiltered",
    hGrant.body.state === "granted" && hPolicy.body.state === "present" && hPolicy.body.record.value.service === null
    && hPolicy.body.record.value.grants[0]?.serviceApprovalDigest === hReadValue?.approvalDigest, { hGrant, hPolicy });
  const pageInstance = rid(), pageRegister = register(pageInstance), pageProposal = await viaProvider("a", pageRegister);
  const pageProposalId = pageProposal.state === "approval-required" ? pageProposal.proposalId : "";
  const pageProposalRead = await propRead(pageProposalId);
  const pageApproval = await decide(ownerA, pageProposalId, pageProposalRead.state === "present" ? pageProposalRead.record.revision : 0, "approve");
  const pageRegistered = await viaProvider("a", pageRegister);
  const hPage1 = await hostRoute(pub, { idpToken: tokenA, request: hostReq("instance-list", { owner: ownerA, cursor: null, limit: 1 }) });
  const hPage2 = await hostRoute(pub, { idpToken: tokenA, request: hostReq("instance-list", { owner: ownerA, cursor: hPage1.body.nextCursor, limit: 1 }) });
  const hForeignList = await hostRoute(pub, { idpToken: tokenB, request: hostReq("instance-list", { owner: ownerA, cursor: null, limit: 50 }) });
  const pageIds = [hPage1.body.records?.[0]?.value?.instanceId, hPage2.body.records?.[0]?.value?.instanceId].sort();
  c.check("H9 owner instance-list paginates native assignments and a foreign owner gets an empty page",
    pageApproval.state === "approved" && pageRegistered.state === "registered" && typeof hPage1.body.nextCursor === "string" && hPage2.body.nextCursor === null
    && JSON.stringify(pageIds) === JSON.stringify([i1, pageInstance].sort()) && hForeignList.body.state === "page" && hForeignList.body.records.length === 0,
    { pageApproval, pageRegistered, hPage1, hPage2, hForeignList });
  const r4 = register(rid());
  const second = await viaProvider("a", r4);
  const p4 = second.state === "approval-required" ? await propRead(second.proposalId) : undefined;
  const refused = second.state === "approval-required" && p4?.state === "present" ? await decide(ownerA, second.proposalId, p4.record.revision, "refuse") : undefined;
  const s6 = await viaProvider("a", status(r4.instanceId, r4.requestId)), again4 = await viaProvider("a", r4);
  c.check("H6 a refused proposal reads refused and its register replay is denied", refused?.state === "refused" && s6.state === "status" && s6.status.state === "refused"
    && denied(again4, "proposal-refused"), { refused, s6, again4 });

  // ---- I: revocation (no delivery daemon running yet) ----
  const i1RevokeReq = { v: 1 as const, kind: "service-endpoint-host" as const, requestId: rid(), operation: "revoke" as const, granter: { kind: "owner" as const, owner: ownerA },
    input: { endpoint, instanceId: i1, expectedAssignmentDigest: approval?.assignment.assignmentDigest ?? "", cause: "owner-request" as const } };
  const revoked = await call(host, i1RevokeReq);
  const revokedBeforeBound = await call(host, i1RevokeReq);
  const i1HeldOp = revoked.state === "held" ? await opRead(revoked.operationId) : undefined;
  c.check("I1 without a delivery daemon, revoke lands deny-new and holds at V5-evict on both initial call and replay before the bound",
    revoked.state === "held" && revoked.reason === "eviction-unverified" && revoked.phase === "V5-evict" && revoked.denyNew === "landed"
      && revokedBeforeBound.state === "held" && revokedBeforeBound.reason === "eviction-unverified" && revokedBeforeBound.phase === "V5-evict" && revokedBeforeBound.denyNew === "landed"
      && i1HeldOp?.state === "present" && JSON.stringify((i1HeldOp.record.value as { progress?: unknown }).progress) === JSON.stringify({ state: "pending", phase: "admitted" }),
    { revoked, revokedBeforeBound, i1HeldOp });
  const s7 = await viaProvider("a", status(i1, r1.requestId)), after = await viaProvider("a", r1);
  c.check("I2 status reports revoking once deny-new landed", s7.state === "status" && s7.status.state === "revoking" && s7.status.phase === "deny-new-landed", s7);
  c.check("I3 a register replay after revocation is denied approval-revoked", denied(after, "approval-revoked"), after);
  const retiredRead = await hostRoute(pub, { idpToken: tokenA, request: hostReq("instance-read", { endpoint, instanceId: i1 }) });
  c.check("I4 the retained assignment reads revoking with its approval digest after deny-new lands",
    retiredRead.body.state === "present" && retiredRead.body.record.value.state === "revoking"
    && retiredRead.body.record.value.approvalDigest === approval?.approvalDigest, retiredRead);

  // ---- J: the public face end to end, and its refusal budget ----
  const r5 = register(rid());
  const viaPublic = await postRemoteServiceAuthority(pub, { request: r5, proof: await idpProof("a") });
  const s8 = await postRemoteServiceAuthority(pub, { request: status(r5.instanceId, r5.requestId), proof: await idpProof("a") });
  c.check("J1 the public face admits a register and answers its status", viaPublic.state === "approval-required" && s8.state === "status" && s8.status.state === "proposed", { viaPublic, s8 });
  let lastBad = 0;
  for (let i = 0; i < 31; i++) lastBad = (await raw(pub, { request: st, proof: { kind: "idp", token: "not-a-jwt" } })).status;
  const stillValid = await postRemoteServiceAuthority(pub, { request: status(r5.instanceId, r5.requestId), proof: await idpProof("a") });
  c.check("J2 refused proofs exhaust the peer's budget (429) while a valid proof still answers", lastBad === 429 && stillValid.state === "status", { lastBad, stillValid });
  const loop = await raw(on.url, { request: st, proof: { kind: "idp", token: "not-a-jwt" } });
  c.check("J2 the public budget never consumes the loopback face's", loop.status === 401, loop);

  // ---- K: an undecided proposal past its expiry (sim expiry) ----
  const rExp = register(rid()), rLive = register(rid());
  const kExp = await viaProvider("a", rExp), kLive = await viaProvider("a", rLive);
  const expId = kExp.state === "approval-required" ? kExp.proposalId : "";
  harness = await openAuthorityClient({ server: fx.servers, space, dataAccount: { pub: a.auth.account.pub, signingSeed: a.auth.account.signingSeed! },
    label: `harness:${space}`, grants: (id) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
  const kv = await new Kvm(harness.nc).open(epAuthBucket(space));
  const enc = new TextEncoder(), dec = new TextDecoder(), expire = Date.now() - 1;          // simulation: the canonical expiry has passed
  const pe = (await kv.get(`svcprop.${expId}`))!;
  await kv.update(`svcprop.${expId}`, enc.encode(JSON.stringify({ ...JSON.parse(dec.decode(pe.value)), expiresAtMs: expire })), pe.revision);
  const ce = (await kv.get("svccap.space"))!, cap = JSON.parse(dec.decode(ce.value)) as { pending: Array<{ proposalId: string }> };
  await kv.update("svccap.space", enc.encode(JSON.stringify({ ...cap, pending: cap.pending.map((x) => (x.proposalId === expId ? { ...x, expiresAtMs: expire } : x)) })), ce.revision);
  await new Promise((r) => setTimeout(r, 1000));                                             // past the whole expiry second the view carries
  const kRead = await propRead(expId);
  c.check("K1 (sim expiry) the host still reads the expired proposal as live proposed", kRead.state === "present" && (kRead.record.value as { state: string }).state === "proposed", kRead);
  const k2 = await viaProvider("a", status(rExp.instanceId, rExp.requestId)), k3 = await viaProvider("a", rExp);
  c.check("K2 its status reads refused with reason expired", k2.state === "status" && k2.status.state === "refused" && k2.status.reason === "expired" && k2.status.proposalId === expId, k2);
  c.check("K3 its register replay is denied proposal-expired, not approval-required", denied(k3, "proposal-expired"), k3);
  const kDecide = await decide(ownerA, expId, kRead.state === "present" ? kRead.record.revision : 0, "approve");
  c.check("K4 the host refuses its approval as expired, agreeing with the door", kDecide.state === "denied" && kDecide.reason === "expired", kDecide);
  const k5 = await viaProvider("a", status(rLive.instanceId, rLive.requestId)), k6 = await viaProvider("a", rLive);
  c.check("K5 the unexpired control still reads proposed and replays approval-required", k5.state === "status" && k5.status.state === "proposed"
    && k6.state === "approval-required" && kLive.state === "approval-required" && k6.proposalId === kLive.proposalId, { k5, k6 });
  const k7 = await viaProvider("a", status(i1, r1.requestId));
  c.check("K6 the approved and revoked history keeps its answer", k7.state === "status" && k7.status.state === "revoking", k7);

  // ---- L: the authenticated host route ----
  const capHeader = { authorization: `Bearer ${on.cap}` };
  const routeBind = hostReq("name-bind", { endpoint: "org.example.route", owner: ownerA, expectedRevision: 0, claimReference: "route-claim" });
  const l1 = await hostRoute(on.url, { idpToken: tokenA, request: routeBind }, { headers: capHeader });
  c.check("L1 the loopback face binds a name under the exchange capability and a signed-in operator", l1.status === 200 && l1.body.state === "bound" && l1.body.binding?.owner === ownerA && l1.cacheControl === "no-store", l1);
  const l2 = await hostRoute(pub, { idpToken: tokenA, request: { ...routeBind, requestId: rid(), input: { ...routeBind.input, endpoint: "org.example.route2" } } });
  const l3 = await hostRoute(on.url, { idpToken: tokenA, request: { ...routeBind, requestId: rid(), input: { ...routeBind.input, endpoint: "org.example.route3" } } });
  const l3read = await call(host, { v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "name-read", input: { endpoint: "org.example.route3" }, granter: operator });
  c.check("L2 the public face refuses name-bind 403: it is the operator's", l2.status === 403 && /operator/.test(String(l2.body.error)), l2);
  c.check("L3 the loopback face without the capability refuses 401 and binds nothing", l3.status === 401 && l3read.state === "absent", { l3, l3read });
  const lReg = await viaProvider("a", register(rid()));
  const lPid = lReg.state === "approval-required" ? lReg.proposalId : "";
  const lRead = await hostRoute(pub, { idpToken: tokenA, request: hostReq("proposal-read", { proposalId: lPid }) });
  const lRev = lRead.body.state === "present" ? (lRead.body.record.revision as number) : -1;
  c.check("L4 the owner reads its proposal over the public face with its IdP token alone", lReg.state === "approval-required" && lRead.status === 200 && lRev > 0, { lReg, lRead });
  const lDecide = hostReq("decide", { proposalId: lPid, expectedProposalRevision: lRev, expectedNameRevision: nameRevision, decision: "approve", callerCeiling: [] });
  const lB = await hostRoute(pub, { idpToken: tokenB, request: lDecide });
  c.check("L5 another signed-in owner's decision is the engine's denial, not an approval", lB.status === 200 && lB.body.state === "denied", lB);
  const lA = await hostRoute(pub, { idpToken: tokenA, request: lDecide }), lA2 = await hostRoute(pub, { idpToken: tokenA, request: lDecide });
  c.check("L6 the owner approves over the route, and the identical request replays the same approval", lA.status === 200 && lA.body.state === "approved" && lA.body.approval?.proposalId === lPid
    && lA2.status === 200 && lA.body.outcome === "applied" && lA2.body.outcome === "recorded" && JSON.stringify(lA2.body.approval) === JSON.stringify(lA.body.approval), { lA, lA2 });
  const lGranter = await hostRoute(pub, { idpToken: tokenA, request: { ...hostReq("proposal-read", { proposalId: lPid }), granter: operator } });
  // The bad token goes to the loopback face: the public face's failure bucket is already full from the earlier sections.
  const lToken = await hostRoute(on.url, { idpToken: "not-a-jwt", request: hostReq("proposal-read", { proposalId: lPid }) }, { headers: capHeader });
  const lGet = await hostRoute(pub, null, { method: "GET" }), lMedia = await hostRoute(pub, "{}", { headers: { "content-type": "text/plain" } });
  const lOrigin = await hostRoute(pub, { idpToken: tokenA, request: hostReq("proposal-read", { proposalId: lPid }) }, { headers: { origin: "https://evil.example" } });
  c.check("L7 a granter in the body 400, a bad token 403, GET 405, media 415, browser origin 403",
    lGranter.status === 400 && lToken.status === 403 && lGet.status === 405 && lMedia.status === 415 && lOrigin.status === 403,
    { granter: lGranter.status, token: lToken.status, get: lGet.status, media: lMedia.status, origin: lOrigin.status });
  const lRevoke = hostReq("revoke", { endpoint, instanceId: i1, expectedAssignmentDigest: "sha256:" + "0".repeat(64), cause: "restore-quarantine" });
  const lRevokePub = await hostRoute(pub, { idpToken: tokenA, request: lRevoke });
  c.check("L8 a revoke whose cause is not owner-request is the operator's: the public face refuses it 403", lRevokePub.status === 403, lRevokePub);
  const proved = { owner: ownerA, subject: "user-a" };
  const gOwner = serviceHostGranterFor({ operation: "decide", input: {} }, proved, false), gRevokeOwner = serviceHostGranterFor({ operation: "revoke", input: { cause: "owner-request" } }, proved, false);
  const gBindPub = serviceHostGranterFor({ operation: "name-bind", input: {} }, proved, false), gBindLoop = serviceHostGranterFor({ operation: "name-bind", input: {} }, proved, true);
  c.check("L9 the granter mapping: decide and an owner-request revoke are the proved owner; name-bind is operator on the capability face only, with the subject as audit id",
    gOwner?.kind === "owner" && gOwner.owner === ownerA && gRevokeOwner?.kind === "owner" && gBindPub === undefined && gBindLoop?.kind === "operator" && gBindLoop.auditId === "loopback-capability:user-a",
    { gOwner, gRevokeOwner, gBindPub, gBindLoop });
  const lNameA = await hostRoute(pub, { idpToken: tokenA, request: hostReq("name-read", { endpoint: "org.example.route" }) });
  const lNameB = await hostRoute(pub, { idpToken: tokenB, request: hostReq("name-read", { endpoint: "org.example.route" }) });
  c.check("L11 name-read over the route: the bound owner reads its binding at its revision; another owner reads absent",
    lNameA.status === 200 && lNameA.body.state === "present" && lNameA.body.record?.value?.owner === ownerA && lNameA.body.record?.revision === l1.body.binding?.revision
    && lNameB.status === 200 && lNameB.body.state === "absent", { lNameA, lNameB });
  const lOtherB = await hostRoute(pub, { idpToken: tokenB, request: hostReq("proposal-read", { proposalId: otherProposal }) });
  const lOtherOp = await propRead(otherProposal);
  c.check("L12 a proposal read over the route names its endpoint's binding only when that binding is the reader's: B's proposal under A's name reads nameBinding null; the operator reads it",
    lOtherB.status === 200 && lOtherB.body.state === "present" && lOtherB.body.record?.value?.owner === ownerB && lOtherB.body.record?.value?.nameBinding === null
    && lOtherOp.state === "present" && (lOtherOp.record.value as { nameBinding: { owner: string } | null }).nameBinding?.owner === ownerA, { b: lOtherB.body.record?.value?.nameBinding, op: (lOtherOp as { record?: { value: unknown } }).record?.value });
  // ---- M: `cotal service-endpoint` decisions and their replay, at the command's own request path ----
  const mReg = await viaProvider("a", register(rid()));
  const mPid = mReg.state === "approval-required" ? mReg.proposalId : "";
  signIn("a");
  const m1 = await serviceEndpointHostCall(clientDir, space, ["approve", mPid], {});
  const m1Replay = await serviceEndpointHostCall(clientDir, space, ["approve", mPid], { "request-id": m1.requestId });
  c.check("M1 the command approves and prints its request id; run again with --request-id after the proposal moved, it sends the recorded request verbatim and the host replays the approval",
    mReg.state === "approval-required" && m1.answer.state === "approved" && m1.answer.outcome === "applied" && m1.requestId !== undefined
    && m1Replay.answer.state === "approved" && m1Replay.answer.outcome === "recorded" && m1Replay.requestId === m1.requestId
    && JSON.stringify(m1Replay.answer.approval) === JSON.stringify(m1.answer.approval), { m1, m1Replay });
  const refusal = async (positionals: string[], values: Record<string, string>): Promise<string> => {
    try { await serviceEndpointHostCall(clientDir, space, positionals, values); return "answered"; }
    catch (e) { return (e as { code?: string }).code ?? (e instanceof Error ? e.message : String(e)); }
  };
  const m2 = await refusal(["approve", mPid], { "request-id": rid() });
  const m3 = await refusal(["refuse", mPid], { "request-id": m1.requestId! });
  const m3b = await refusal(["approve", mPid], { "request-id": m1.requestId!, "caller-ceiling": "a" });
  const m3read = await propRead(mPid);
  c.check("M2 an id this root never recorded is refused, M3 a recorded id under another command or with new flags is refused, and nothing is sent",
    m2 === "TARGET_NOT_FOUND" && m3 === "USAGE_INVALID" && m3b === "USAGE_INVALID" && m3read.state === "present" && (m3read.record.value as { state: string }).state === "approved", { m2, m3, m3b, m3read });
  // A caller ceiling names capabilities: each becomes every proposed command that declares it.
  const mReg5 = await viaProvider("a", register(rid()));
  const mPid5 = mReg5.state === "approval-required" ? mReg5.proposalId : "";
  signIn("a");
  const m5read = await propRead(mPid5);
  const m5view = m5read.state === "present" ? m5read.record.value as { endpoint: string; instanceId: string; commands: { name: string; capability: string }[] } : undefined;
  const m5bad = await refusal(["approve", mPid5], { "caller-ceiling": "write" });
  const m5badRead = await propRead(mPid5);
  let m5: Awaited<ReturnType<typeof serviceEndpointHostCall>> | string;
  try { m5 = await serviceEndpointHostCall(clientDir, space, ["approve", mPid5], { "caller-ceiling": "read" }); } catch (e) { m5 = e instanceof Error ? e.message : String(e); }
  const m5ceiling = typeof m5 !== "string" && m5.answer.state === "approved" ? m5.answer.approval.callerCeiling : undefined;
  const m5expected = (m5view?.commands ?? []).filter((cmd) => cmd.capability === "read").map((cmd) => cmd.name).sort();
  c.check("M5 approve --caller-ceiling read approves with a ceiling of every proposed command that declares read, pinned to the proposed instance; a capability no proposed command declares is refused and nothing is decided",
    m5bad === "USAGE_INVALID" && m5badRead.state === "present" && (m5badRead.record.value as { state: string }).state === "proposed"
    && m5expected.length > 0 && Array.isArray(m5ceiling) && m5ceiling.every((cap) => cap.endpoint === m5view?.endpoint && cap.instanceId === m5view?.instanceId && cap.instanceOnly === true)
    && JSON.stringify(m5ceiling.map((cap) => cap.command).sort()) === JSON.stringify(m5expected), { m5bad, m5, m5expected });
  // The name read: the bound owner reads its binding, and an unbound name reads absent.
  let m6: Awaited<ReturnType<typeof serviceEndpointHostCall>> | string, m6none: Awaited<ReturnType<typeof serviceEndpointHostCall>> | string;
  try { m6 = await serviceEndpointHostCall(clientDir, space, ["name", "org.example.route"], {}); } catch (e) { m6 = e instanceof Error ? e.message : String(e); }
  try { m6none = await serviceEndpointHostCall(clientDir, space, ["name", "org.example.unbound"], {}); } catch (e) { m6none = e instanceof Error ? e.message : String(e); }
  c.check("M6 the name command reads a bound name's binding at its revision, and an unbound name reads absent",
    typeof m6 !== "string" && m6.answer.state === "present" && (m6.answer as { record?: { value?: { owner?: string }; revision?: number } }).record?.value?.owner === ownerA
    && typeof m6none !== "string" && m6none.answer.state === "absent", { m6, m6none });
  // A lost answer: a proxy in front of the loopback face forwards the proposal read and drops the
  // connection on the decide, so the decision is recorded but never reaches the host.
  const mReg2 = await viaProvider("a", register(rid()));
  const mPid2 = mReg2.state === "approval-required" ? mReg2.proposalId : "";
  const lossy = createServer((req, res) => {
    let body = ""; req.on("data", (d: Buffer) => { body += d.toString(); });
    req.on("end", () => {
      if (/"operation":"decide"/.test(body)) return void req.socket.destroy();
      void fetch(`${on.url}${req.url}`, { method: req.method, headers: { "content-type": "application/json", ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) }, body })
        .then(async (r) => { res.writeHead(r.status, { "content-type": "application/json" }); res.end(await r.text()); });
    });
  });
  await new Promise<void>((r) => lossy.listen(0, "127.0.0.1", () => r()));
  signIn("a");
  saveAuthServiceInfo(clientDir, { url: `http://127.0.0.1:${(lossy.address() as { port: number }).port}`, pid: process.pid, cap: on.cap });
  let mLost = "";
  try { await serviceEndpointHostCall(clientDir, space, ["approve", mPid2], {}); mLost = "answered"; } catch (e) { mLost = e instanceof Error ? e.message : String(e); }
  saveAuthServiceInfo(clientDir, { url: on.url, pid: process.pid, cap: on.cap });
  lossy.closeAllConnections(); await new Promise<void>((r) => lossy.close(() => r()));
  const mLostId = /--request-id ([0-9a-f]{32})/.exec(mLost)?.[1];
  const mUnseen = mLostId === undefined ? undefined : await propRead(mPid2);
  const m4 = mLostId === undefined ? undefined : await serviceEndpointHostCall(clientDir, space, ["approve", mPid2], { "request-id": mLostId });
  c.check("M4 a decision whose answer never came back is recorded first: the failure names its id, the host never saw it, and --request-id sends it as the host's first sight",
    mReg2.state === "approval-required" && /fetch failed/.test(mLost) && mLostId !== undefined
    && mUnseen?.state === "present" && (mUnseen.record.value as { state: string }).state === "proposed"
    && m4?.answer.state === "approved" && m4.answer.outcome === "applied" && m4.requestId === mLostId, { mLost, mUnseen, m4 });
  const expectedHoldMargin = SERVICE_ACCESS_TTL_SECONDS + 2 * CLOCK_TOLERANCE_SEC + SERVICE_EVICTION_HOLD_ROUNDING_S;
  const jsm = await jetstreamManager(harness.nc), authBucket = epAuthBucket(space);
  const i1GateMsg = await jsm.streams.getMessage(`KV_${authBucket}`, { last_by_subj: `$KV.${authBucket}.${epgateKey(endpoint, i1)}` });
  const i1DeniedAt = serviceMarkerCeilSeconds(i1GateMsg?.timestamp);
  let midWindowHeld = false;
  if (i1DeniedAt !== undefined) {
    const midWaitMs = (i1DeniedAt + SERVICE_ACCESS_TTL_SECONDS + 2) * 1000 - Date.now();
    if (midWaitMs > 0) await new Promise((r) => setTimeout(r, midWaitMs));
    if (Math.floor(Date.now() / 1000) < i1DeniedAt + expectedHoldMargin) {
      const midReplay = await call(host, i1RevokeReq);
      midWindowHeld = Math.floor(Date.now() / 1000) >= i1DeniedAt + expectedHoldMargin
        || (midReplay.state === "held" && midReplay.reason === "eviction-unverified" && midReplay.phase === "V5-evict" && midReplay.denyNew === "landed");
    } else {
      midWindowHeld = true;
    }
    const waitMs = (i1DeniedAt + expectedHoldMargin) * 1000 - Date.now() + 250;
    if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
  }
  const revokedAfterBound = await call(host, i1RevokeReq);
  const i1DoneOp = revokedAfterBound.state === "pending" ? await opRead(revokedAfterBound.operationId) : undefined;
  c.check("I1b without a delivery daemon, replay holds past 60 s before ceil(T) + margin and reaches cancelled-nonterminal once the derived bound elapses",
    SERVICE_EVICTION_HOLD_ROUNDING_S === 1 && SERVICE_EVICTION_HOLD_MARGIN_S === expectedHoldMargin
      && i1DeniedAt !== undefined && midWindowHeld
      && revokedAfterBound.state === "pending" && revokedAfterBound.phase === "cancelled-nonterminal" && revokedAfterBound.denyNew === "landed"
      && i1DoneOp?.state === "present" && JSON.stringify((i1DoneOp.record.value as { progress?: unknown }).progress) === JSON.stringify({ state: "pending", phase: "cancelled-nonterminal" }),
    { expectedHoldMargin, SERVICE_EVICTION_HOLD_MARGIN_S, i1DeniedAt, midWindowHeld, revokedAfterBound, i1DoneOp });
  const m4Asg = m4?.answer.state === "approved" ? m4.answer.approval.assignment : undefined;
  const m4RevokeReq = { v: 1 as const, kind: "service-endpoint-host" as const, requestId: rid(), operation: "revoke" as const, granter: { kind: "owner" as const, owner: ownerA },
    input: { endpoint: m4Asg?.endpoint ?? endpoint, instanceId: m4Asg?.instanceId ?? "", expectedAssignmentDigest: m4Asg?.assignmentDigest ?? "", cause: "owner-request" as const } };
  const m4Held = await call(host, m4RevokeReq);
  delivery = await bootDeliveryDaemon({ space, servers: fx.servers, auth: a.auth, reloadStoreIdentity: a.store.identity });
  const m4Resumed = await call(host, m4RevokeReq);
  c.check("I1c once the delivery daemon answers, a held revoke replayed before the 71 s bound immediately reaches cancelled-nonterminal",
    m4Held.state === "held" && m4Held.reason === "eviction-unverified" && m4Held.phase === "V5-evict" && m4Held.denyNew === "landed"
      && m4Resumed.state === "pending" && m4Resumed.phase === "cancelled-nonterminal" && m4Resumed.denyNew === "landed",
    { m4Held, m4Resumed });
  const parsed = (values: Record<string, string | boolean | undefined>) => authServiceConfiguration({ values: { space, server: "nats://127.0.0.1:1", ...values }, positionals: [], raw: [], positionalIndices: [] } as unknown as ParsedArgs);
  c.check("L10 --service-endpoints turns the engine on; its absence leaves it off", parsed({ "service-endpoints": true }).serviceEndpoints === true && parsed({}).serviceEndpoints === false);
  const refusedTimeout = (raw: string) => { try { parsed({ "auth-timeout": raw }); return false; } catch (e) { return /--auth-timeout must be a positive whole number of seconds/.test((e as Error).message); } };
  c.check("L11 --auth-timeout <seconds> becomes the callout deadline in milliseconds; its absence keeps the callout's default, and a value that is not whole seconds refuses",
    parsed({ "auth-timeout": "10" }).calloutLimits?.authTimeoutMs === 10000 && parsed({}).calloutLimits === undefined
    && ["0", "1.5", "-2", "10s", ""].every(refusedTimeout));

  const assertionRequest = (instanceId = rid()) => ({ ...register(instanceId, registration(machine)), endpoint: "ai.cotal.machine" });
  const assertionKey = await generateKeyPair("EdDSA"), device = await generateKeyPair("EdDSA");
  const deviceJwk = await exportJWK(device.publicKey), jkt = await calculateJwkThumbprint(deviceJwk);
  const machineAId = randomUUID(), machineBId = randomUUID();
  const assertionIssuer = `${origin}/computer-assertion`;
  const assertionJwk = { ...await exportJWK(assertionKey.publicKey), kid: "computer-v1" };
  const jwksPath = "/computer-jwks";
  computerJwks = { keys: [assertionJwk] };
  const issue = (subject: string, computerId: string, i: string, opts: { expiry?: number; kid?: string; badSignature?: boolean; claims?: object } = {}) => {
    const now = Math.floor(Date.now() / 1000), exp = opts.expiry ?? now + 240;
    return new SignJWT({ idp_iss: origin, computer_id: computerId, registration_id: 1, space, account_public_key: accountPublicKey,
      endpoint: "ai.cotal.machine", instance_id: i, cnf: { jkt }, ...opts.claims }).setProtectedHeader({ alg: "EdDSA", typ: "cotal-computer-assertion+jwt", kid: opts.kid ?? assertionJwk.kid })
      .setIssuer(assertionIssuer).setAudience("ai.cotal.machine").setSubject(subject).setIssuedAt(exp < now ? exp - 10 : now).setExpirationTime(exp)
      .setJti(randomUUID()).sign(opts.badSignature ? device.privateKey : assertionKey.privateKey);
  };
  const signProof = (token: string, htu: string, nonce?: string, claims?: object) =>
    new SignJWT({ htu, htm: "POST", iat: Math.floor(Date.now() / 1000), ath: createHash("sha256").update(token).digest("base64url"), ...(nonce ? { nonce } : {}), ...claims })
      .setProtectedHeader({ alg: "EdDSA", typ: "dpop+jwt", jwk: deviceJwk }).setJti(randomUUID()).sign(device.privateKey);
  const asserted = async (request: ServiceAuthorityRequest, who: "a" | "b", token: string, base = pub) => postRemoteServiceAuthority(base, { request, proof: await idpProof(who) }, {
    computerAssertion: { token, sign: (htu, nonce) => signProof(token, htu, nonce) },
  });
  const pinFile = join(stateDir, "computer-assertion.json");
  const pin = (path = jwksPath, publicAuthorityUrls?: unknown) => writeFileSync(pinFile, JSON.stringify({ issuer: assertionIssuer, jwksUri: `${origin}${path}`, publicAuthorityUrls }), { mode: 0o600 });
  const reqA = machineA, reqB = assertionRequest(), now = Math.floor(Date.now() / 1000);
  const token = await issue("user-a", machineAId, reqA.instanceId, { expiry: now + 18 });
  c.check("N1 the unconfigured authority does not advertise assertions and explicitly refuses an assertion", (await readRemoteServiceAuthorityInfo(pub, space)).computerAssertion === undefined
    && denied(await asserted(reqA, "a", token), "computer-assertion-unsupported"));
  pin();
  c.check("N2 the running authority picks up a new assertion pin", (await readRemoteServiceAuthorityInfo(pub, space)).computerAssertion === "v1");
  c.check("N2a an IdP-only legacy client still opens an approval proposal against a pinned peer",
    (await viaProvider("a", assertionRequest())).state === "approval-required");
  const boundA = await asserted(reqA, "a", token), boundB = await asserted(reqB, "b", await issue("user-b", machineBId, reqB.instanceId));
  c.check("N3 two asserted accounts register the exact daemon service without proposals in the same space",
    boundA.state === "registered" && boundB.state === "registered" && boundA.witness.principal.owner === ownerA && boundB.witness.principal.owner === ownerB
    && boundA.snapshot.spec.value.endpointType === "asserted-machine-status", { boundA, boundB });
  const wrong = await asserted(reqA, "a", await issue("user-a", machineBId, reqA.instanceId));
  const noProof = await viaProvider("a", reqA), foreign = await viaProvider("b", { ...request("status", { target: { kind: "instance" } }, reqA.instanceId), endpoint: reqA.endpoint });
  c.check("N4 another computer, a same-account session without proof, and a cross-account status read are refused",
    denied(wrong, "computer-assertion-mismatch") && denied(noProof, "computer-assertion-required") && denied(foreign, "not-found"), { wrong, noProof, foreign });
  for (const [who, reason] of [["b", "computer-assertion-required"], ["a", "computer-assertion-mismatch"]] as const) {
    const envelope = { request: reqB, proof: await idpProof(who) };
    const legacy = await raw(pub, envelope);
    c.check(`N4a the ${reason} denial without DPoP uses the legacy shape`, legacy.body.reason === reason && !("message" in legacy.body), legacy);
    if (process.env.RELEASED_AUTH_CLIENT) {
      const result = await releasedClientDenial(process.env.RELEASED_AUTH_CLIENT, pub, envelope);
      c.check(`N4b the released client parses ${reason} as a refusal`, result.state === "denied" && result.reason === reason, result);
    }
  }
  const dead = await asserted(reqA, "a", await issue("user-a", machineAId, reqA.instanceId, { expiry: now - 1 }));
  const bad = await asserted(reqA, "a", await issue("user-a", machineAId, reqA.instanceId, { badSignature: true }));
  const unknownKey = await asserted(reqA, "a", await issue("user-a", machineAId, reqA.instanceId, { kid: "unknown" }));
  c.check("N5 expired, bad-signature, and unknown-key assertions have distinct refusal codes",
    denied(dead, "computer-assertion-expired") && denied(bad, "computer-assertion-bad-signature") && denied(unknownKey, "computer-assertion-unknown-key"), { dead, bad, unknownKey });
  if (boundB.state === "registered") {
    const bToken = await issue("user-b", machineBId, reqB.instanceId), htu = `${pub.replace(/\/$/, "")}/service-endpoint-authority`;
    const bEnvelope = { request: reqB, proof: await idpProof("b") };
    const sendProof = async (jwt: string, proof?: string, envelope = bEnvelope) => raw(pub, envelope, { headers: { authorization: `DPoP ${jwt}`, ...(proof ? { dpop: proof } : {}) } });
    for (const [label, claims] of [["htu", { htu: `${htu}/other` }], ["ath", { ath: "incorrect" }], ["htm", { htm: "GET" }], ["proof iat", { iat: Math.floor(Date.now() / 1000) - 31 }]] as const) {
      const reply = await sendProof(bToken, await signProof(bToken, htu, undefined, claims));
      c.check(`N8 ${label} mismatch refuses possession`, reply.status === 401 && reply.body.reason === "computer-possession-invalid");
    }
    const otherThumbprint = await calculateJwkThumbprint(await exportJWK(assertionKey.publicKey));
    const otherDevice = await issue("user-b", machineBId, reqB.instanceId, { claims: { cnf: { jkt: otherThumbprint } } });
    c.check("N8 the wrong device key refuses possession", (await sendProof(otherDevice, await signProof(otherDevice, htu))).body.reason === "computer-possession-invalid");
    const first = await sendProof(bToken, await signProof(bToken, htu));
    const signed = await signProof(bToken, htu, first.nonce ?? undefined);
    const landed = await sendProof(bToken, signed), replay = await sendProof(bToken, signed);
    const altered = { ...bEnvelope, request: { ...reqB, requestId: rid() } };
    const scoped = await sendProof(bToken, await signProof(bToken, htu, replay.nonce ?? undefined), altered);
    c.check("N9 the live nonce is single-use and bound to the exact request", first.status === 401 && !!first.nonce && landed.status === 200
      && replay.status === 401 && !!replay.nonce && replay.nonce !== first.nonce && scoped.status === 401 && !!scoped.nonce);
    const mismatch = [["sub", "user-a", {}], ["space", "user-b", { space: "different-space" }], ["instance", "user-b", { instance_id: rid() }],
      ["issuer", "user-b", { idp_iss: `${origin}/other` }], ["endpoint", "user-b", { endpoint: "org.example.other" }], ["broker account", "user-b", { account_public_key: createAccount().getPublicKey() }]] as const;
    for (const [label, subject, claims] of mismatch) {
      const jwt = await issue(subject, machineBId, reqB.instanceId, { claims });
      c.check(`N10 signed ${label} mismatch refuses admission`, (await sendProof(jwt)).body.reason === "computer-assertion-mismatch");
    }
    const [, data, signature] = bToken.split(".");
    for (const [label, header] of [["alg", { alg: "none" }], ["typ", { typ: "JWT" }], ["extra protected field", { cty: "JWT" }]] as const) {
      const protectedHeader = Object.assign({ alg: "EdDSA", typ: "cotal-computer-assertion+jwt", kid: assertionJwk.kid }, header);
      const encoded = Buffer.from(JSON.stringify(protectedHeader)).toString("base64url");
      c.check(`N11 ${label} confusion is refused`, (await sendProof(`${encoded}.${data}.${signature}`)).body.reason === "computer-assertion-invalid");
    }
    const extraCnf = await issue("user-b", machineBId, reqB.instanceId, { claims: { cnf: { jkt, extra: true } } });
    c.check("N11 an extra confirmation claim is refused", (await sendProof(extraCnf)).body.reason === "computer-assertion-invalid");
    const bActivation = { v: 1 as const, kind: "service-endpoint-authority" as const, operation: "activate" as const, space, accountPublicKey,
      endpoint: reqB.endpoint, instanceId: reqB.instanceId, requestId: rid(), witness: boundB.witness };
    const currentGeneration = await issue("user-b", machineBId, reqB.instanceId, { claims: { registration_id: 2 } });
    const current = await asserted(bActivation, "b", currentGeneration);
    const old = await asserted({ ...bActivation, requestId: rid() }, "b", bToken);
    c.check("N11 activate refuses an older registration generation", current.state === "credential" && denied(old, "computer-assertion-mismatch"));
    const replacementKey = await exportJWK(assertionKey.publicKey);
    const keyMismatch = await issue("user-b", machineBId, reqB.instanceId, { claims: { registration_id: 2, cnf: { jkt: otherThumbprint } } });
    const differentKey = await postRemoteServiceAuthority(pub, { request: { ...bActivation, requestId: rid() }, proof: await idpProof("b") }, {
      computerAssertion: { token: keyMismatch, sign: (htu, nonce) => new SignJWT({ htu, htm: "POST", ath: createHash("sha256").update(keyMismatch).digest("base64url"), ...(nonce ? { nonce } : {}) })
        .setProtectedHeader({ alg: "EdDSA", typ: "dpop+jwt", jwk: replacementKey }).setIssuedAt().setJti(randomUUID()).sign(assertionKey.privateKey) },
    });
    c.check("N11 activate refuses a different device key at the same registration generation", denied(differentKey, "computer-assertion-mismatch"));
    if (process.platform !== "win32") {
      chmodSync(pinFile, 0o644);
      try { c.check("N12 a non-private pin refuses without a restart", (await sendProof(bToken)).status === 503); }
      finally { chmodSync(pinFile, 0o600); }
    }
    const bProof = await signProof(bToken, htu);
    pin(`${jwksPath}?stage=warm`);
    const warm = await sendProof(bToken, bProof);
    jwksMode = "down";
    const cached = await sendProof(bToken, bProof);
    await new Promise(resolve => setTimeout(resolve, 1100));
    const invalidKid = await issue("user-b", machineBId, reqB.instanceId, { kid: "outage-key" });
    const cachedMiss = await sendProof(invalidKid);
    c.check("N13 a fresh known key remains usable during a key-set outage; an unknown key fails closed",
      warm.status === 401 && !!warm.nonce && cached.status === 401 && !!cached.nonce && cachedMiss.status === 503);
    pin(`${jwksPath}?stage=cold`);
    const before = jwksReads;
    const failures = [await sendProof(bToken), await sendProof(bToken), await sendProof(bToken)];
    c.check("N14 cold key-set failures are bounded to one fetch within the cooldown", failures.every(reply => reply.status === 503) && jwksReads === before + 1);
    await new Promise(resolve => setTimeout(resolve, 1100));
    jwksMode = undefined;
    const recovered = await sendProof(bToken, bProof);
    c.check("N14 a subsequent request recovers when the key-set URL answers", recovered.status === 401 && !!recovered.nonce && jwksReads === before + 2);
    pin(`${jwksPath}?stage=redirect`);
    const redirectCount = redirectedReads;
    const target = createServer((_req, res) => { redirectedReads++; res.end(JSON.stringify(computerJwks)); });
    await new Promise<void>(resolve => target.listen(0, "127.0.0.1", resolve));
    redirectTarget = `http://127.0.0.1:${(target.address() as { port: number }).port}/redirected-jwks`;
    try {
      jwksMode = "redirect";
      c.check("N15 a pinned key-set redirect fails without following the Location", (await sendProof(bToken)).status === 503 && redirectedReads === redirectCount);
    } finally { jwksMode = undefined; await new Promise<void>(resolve => target.close(() => resolve())); }
    pin(`${jwksPath}?stage=old`);
    beforeJwksReply = () => { pin(`${jwksPath}?stage=new`); beforeJwksReply = undefined; };
    const changed = await sendProof(bToken), changedRecovered = await sendProof(bToken, bProof);
    c.check("N16 a pin changed during verification invalidates the old keys", changed.status === 503 && changedRecovered.status === 401 && !!changedRecovered.nonce);
  }
  if (boundA.state === "registered") {
    const activation = { v: 1 as const, kind: "service-endpoint-authority" as const, operation: "activate" as const, space, accountPublicKey,
      endpoint: reqA.endpoint, instanceId: reqA.instanceId, requestId: rid(), witness: boundA.witness };
    const credentials = await asserted(activation, "a", token);
    c.check("N6 neither serving bearer nor renewal proof outlives the computer assertion", credentials.state === "credential"
      && credentials.accessExpiresAt === now + 18 && credentials.renewalExpiresAt === now + 18, credentials.state);
    const grant = await call(host, { v: 1, kind: "service-endpoint-host", operation: "caller-grant", requestId: rid(), granter: { kind: "owner", owner: ownerA },
      input: { grantee: { owner: ownerB, actor: "web", lifecycleUid: webB.lifecycleUid! }, service: { endpoint: reqA.endpoint, instanceId: reqA.instanceId, approvalDigest: boundA.witness.approvalDigest },
        capabilities: [{ endpoint: reqA.endpoint, command: "machine-status", instanceId: reqA.instanceId, instanceOnly: true }], expectedPolicyRevision: 0 } });
    c.check("N6c an asserted service owner cannot grant its instance to another account", grant.state === "denied" && grant.reason === "permission-denied", grant);
    if (credentials.state === "credential") {
      const bareRenew = await postRemoteServiceAuthority(pub, { request: { ...activation, operation: "renew", requestId: rid() }, proof: { kind: "service-renewal", token: credentials.renewalProof } });
      c.check("N6d the renewal proof alone cannot extend asserted authority", denied(bareRenew, "computer-assertion-required"));
      const nc = await connect({ servers: fx.servers, reconnect: false, ...standaloneConnectOpts({ bearer: credentials.accessBearer, sentinelCreds: a.sentinelCreds, tls: false }) });
      try {
        const prefix = `${spacePrefix(space)}.ep.v1`, endpoint = endpointToken(reqA.endpoint);
        const exact = nc.subscribe(`${prefix}.inst.${endpoint}.${reqA.instanceId}.machine-status.>`);
        const broad = nc.subscribe(`${prefix}.one.${endpoint}.machine-status.>`, { queue: epClassQueueGroup(reqA.endpoint) });
        await nc.flush();
        c.check("N6a the live broker allows the exact service subscription but refuses its class rail", !exact.isClosed() && broad.isClosed());
        const remaining = Math.max(0, (now + 18) * 1000 - Date.now());
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const lost = await Promise.race([nc.closed().then(() => true), new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), remaining + 2000); })]);
          c.check("N6b the broker closes a live assertion-bound credential at its expiry", lost && Math.floor(Date.now() / 1000) >= now + 18);
        } finally { clearTimeout(timer); }
      } finally { await nc.close(); }
    }
    const untilExpiry = (now + 18) * 1000 - Date.now() + 100;
    if (untilExpiry > 0) await new Promise(resolve => setTimeout(resolve, untilExpiry));
    const read = await viaProvider("a", { v: 1, kind: "service-endpoint-authority", operation: "status", space, accountPublicKey, endpoint: reqA.endpoint,
      instanceId: reqA.instanceId, requestId: rid(), target: { kind: "instance" } });
    c.check("N7 asserted authority disappears from owner status when the account host stops issuing", denied(read, "not-found"), read);
  }
  const binding = await call(host, { ...bindReq, requestId: rid(), input: { ...bindReq.input, endpoint: machineA.endpoint } });
  if (binding.state === "bound") {
    const approveMachine = async (proposalId: string) => {
      const proposal = await propRead(proposalId);
      return call(host, { v: 1, kind: "service-endpoint-host", requestId: rid(), operation: "decide", granter: { kind: "owner", owner: ownerA },
        input: { proposalId, expectedProposalRevision: proposal.state === "present" ? proposal.record.revision : 0,
          expectedNameRevision: binding.binding.revision, decision: "approve", callerCeiling: [] } });
    };
    const already = assertionRequest(), opened = await viaProvider("a", already);
    if (opened.state !== "approval-required") throw new Error("legacy fixture did not open a proposal");
    const approved = await approveMachine(opened.proposalId);
    const legacy = await viaProvider("a", already);
    const withProof = await asserted(already, "a", await issue("user-a", machineAId, already.instanceId));
    c.check("N17 an approved legacy instance keeps its witness, spec and routing even when given an assertion", approved.state === "approved"
      && legacy.state === "registered" && withProof.state === "registered" && withProof.witness.approvalDigest === legacy.witness.approvalDigest
      && withProof.snapshot.spec.value.endpointType === legacy.snapshot.spec.value.endpointType && legacy.snapshot.spec.value.endpointType !== "asserted-machine-status");
    const live = await asserted(reqA, "a", await issue("user-a", machineAId, reqA.instanceId));
    const leftover = await approveMachine(String(legacyA.body.proposalId));
    const still = await asserted(reqA, "a", await issue("user-a", machineAId, reqA.instanceId));
    c.check("N18 approving the leftover legacy proposal cannot displace or shadow the asserted selector", leftover.state !== "approved"
      && live.state === "registered" && still.state === "registered" && still.witness.approvalDigest === live.witness.approvalDigest
      && still.snapshot.spec.value.endpointType === "asserted-machine-status", { approval: leftover.state, registered: still.state });
  } else c.check("N17 the operator binds the legacy machine service name", false, binding);
  const proxy = await authorityProxy(pub);
  try {
    const request = assertionRequest(), assertion = await issue("user-a", machineAId, request.instanceId);
    const htu = serviceAuthorityUrl(proxy.base), aliasHtu = serviceAuthorityUrl(proxy.alias);
    const discovery = () => fetch(new URL("/.well-known/cotal-mesh", pub)).then(reply => reply.text());
    const before = await discovery();
    const absent = await asserted(request, "a", assertion, proxy.base);
    c.check("P1 a pooled public face refuses the genuine proxy target until it is pinned", denied(absent, "computer-possession-invalid"));
    pin(jwksPath, [htu.replace(/^http:/, "HTTP:"), aliasHtu, "https://PUBLIC.example.test:443/s/proxy-space/service-endpoint-authority"]);
    const first = await asserted(request, "a", assertion, proxy.base), alias = await asserted(request, "a", assertion, proxy.alias);
    const direct = await asserted(request, "a", assertion);
    c.check("P2 both exact pinned proxy URLs and the public face URL register on the same live authority", first.state === "registered"
      && alias.state === "registered" && direct.state === "registered" && first.witness.approvalDigest === alias.witness.approvalDigest
      && direct.witness.approvalDigest === first.witness.approvalDigest, { first: first.state, alias: alias.state, direct: direct.state });
    c.check("P2 proxy pins leave the public discovery bundle unchanged", (await discovery()) === before && JSON.parse(before).userAuth?.endpoints?.url === pub);
    const unlisted = await asserted(request, "a", assertion, proxy.unlisted);
    c.check("P3 another path on the same proxy is refused", denied(unlisted, "computer-possession-invalid"));
    const envelope = { request, proof: await idpProof("a") };
    const proofRequest = async (target: string, signedTarget: string, nonce?: string) => raw(target, envelope, { headers: {
      authorization: `DPoP ${assertion}`, dpop: await signProof(assertion, signedTarget, nonce),
      forwarded: "host=public.example.test;proto=https", "x-forwarded-host": "public.example.test",
    } });
    const challenge = await proofRequest(proxy.base, htu);
    const cross = await proofRequest(proxy.alias, aliasHtu, challenge.nonce ?? undefined);
    const used = await proofRequest(proxy.base, htu, challenge.nonce ?? undefined);
    c.check("P4 a nonce issued for one pinned URL cannot be used at another", challenge.status === 401 && !!challenge.nonce
      && cross.status === 401 && !!cross.nonce && cross.nonce !== challenge.nonce && used.status === 200);
    const httpsTarget = "https://public.example.test/s/proxy-space/service-endpoint-authority";
    const httpsChallenge = await proofRequest(proxy.base, httpsTarget);
    const httpsProof = await proofRequest(proxy.base, httpsTarget, httpsChallenge.nonce ?? undefined);
    const localFace = await proofRequest(on.url, httpsTarget);
    c.check("P4 canonical HTTPS htu passes on the public face but not the private face", !!httpsChallenge.nonce && httpsProof.status === 200
      && localFace.body.reason === "computer-possession-invalid");
    pin(jwksPath, [aliasHtu]);
    const removed = await asserted(request, "a", assertion, proxy.base), retained = await asserted(request, "a", assertion, proxy.alias);
    c.check("P5 removing one pinned URL takes effect without restarting or affecting the other", denied(removed, "computer-possession-invalid") && retained.state === "registered");
    c.check("P5 forwarded host headers do not authorize a removed HTTPS target", (await proofRequest(proxy.base, httpsTarget)).body.reason === "computer-possession-invalid");
    const invalid = ["http://localhost/service-endpoint-authority", "http://public.example.test/service-endpoint-authority", "https://*.example.test/service-endpoint-authority",
      "https://example.test/*/service-endpoint-authority", "https://user@example.test/service-endpoint-authority", "https://example.test/service-endpoint-authority?x=1",
      "https://example.test/service-endpoint-authority#frag", "https://example.test/s/proxy-space"];
    let advertisedInvalid = false;
    for (const url of invalid) {
      pin(jwksPath, [url]);
      advertisedInvalid ||= (await readRemoteServiceAuthorityInfo(pub, space)).computerAssertion !== undefined;
    }
    const broken = await proofRequest(on.url, serviceAuthorityUrl(on.url));
    c.check("P6 invalid aliases disable support and fail closed for assertions", !advertisedInvalid && broken.status === 503);
  } finally { pin(); await proxy.close(); }
} finally {
  await harness?.close().catch(() => {});
  if (prevHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = prevHome;
  for (const h of handles) await h.close().catch(() => {});
  await delivery?.stop().catch(() => {});
  await fx.close();
  idp.closeAllConnections();
  await new Promise<void>((r) => idp.close(() => r()));
}

console.log(c.failed === 0 ? `\nSERVICE ENDPOINT AUTHORITY SMOKE OK (${c.passed} passed)` : `\nSERVICE ENDPOINT AUTHORITY SMOKE FAILED (${c.passed} passed, ${c.failed} failed)`);
c.finish();
if (c.failed > 0) process.exit(1);
