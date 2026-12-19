import "@cotal-ai/smoke-kit";
import "./_session-build-freshness.js";
import * as core from "../../../packages/core/dist/index.js";
import * as auth from "../../auth/dist/index.js";
// Live session caller controls and eviction at terminal session state, actor retirement and proof expiry.
// Each connection is admitted by the stock exchange and auth callout on an owned broker.
if (process.argv[2] === "agent-bearer") {
  (await import(new URL("../../../bin/dist/cotal.js", import.meta.url).href)).startExecutionProgram();
} else {
  await main();
}
async function main() {
  const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
  const { createServer } = await import("node:http");
  const { spawn } = await import("node:child_process");
  const { createRequire } = await import("node:module");
  const { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } = await import("node:fs");
  const { dirname, join, resolve } = await import("node:path");
  const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
  const { CotalEndpoint, mintLifecycleUid, mintCreds, newIdentity, setupSpaceStreams, registry, standaloneConnectOpts, issuedUserCaller, resolveService, invokeCommand, provisionAgentDurables } = core;
  const { connect } = await import("@nats-io/transport-node");
  const { startAuthService, grantActor, loadOwnerSecret, deriveOwnerForIdpSubject, saveIdpSession } = auth;
  const { startHostedAuthFixture } = await import("../../auth/smoke/_hosted-auth-fixture.js");
  const { startDeliveryService } = await import("../../delivery/src/index.js");
  const { connectionEvictorCredsKey, deliveryCredsKey, homeCotalDir, membershipObserverCredsKey, membershipRwCredsKey, recordMesh, userAuthStateDir, workspaceSecretStore } = await import("@cotal-ai/workspace");
  const { authCalloutKey, authIssuerKey, authServiceKeysKey } = await import("../src/store.js");
  const { nativeRemoteManager } = await import("../../manager/smoke/_native-remote-manager.js");
  const { nativeAccountConnections } = await import("../../manager/smoke/_native-account-connections.js");
  const { remoteManagerClient } = await import("../../manager/dist/index.js");
  const { kvManagerSessionLedger } = await import("../../manager/src/session/plane.js");
  const { meshSessionTransport } = await import("../../../packages/workspace/src/attach/attach-client.js");
  await import("../../runtime/dist/index.js");
  const { emitSentinel, killAndAwaitExit } = await import("@cotal-ai/smoke-kit");
  const { openAuthorityClient } = await import("../../auth/dist/authority-client.js");
  const { readNativeIssuance } = await import("../../auth/dist/native-issuance.js");
  const { Kvm } = await import("@nats-io/kv");
  let passed = 0, failed = 0;
  const measurement = (name: string, ok: boolean) => { if (ok) { passed++; console.log(`PASS ${name}`); } else { failed++; console.error(`FAIL ${name}`); } };
  const closedWithin = async (nc: Awaited<ReturnType<typeof connect>>, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end && !nc.isClosed()) await wait(50); return nc.isClosed(); };
  // `extra` is folded into the assertion message rather than logged after it: `assert.ok` throws,
  // so anything printed on the line below never reaches a failing run's output.
  const check = (name: string, c: unknown, extra?: unknown) => {
    assert.ok(c, extra === undefined ? name : `${name} :: ${JSON.stringify(extra)}`);
    passed++; console.log(`PASS ${name}`);
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn: () => Promise<boolean> | boolean) => { for (let i = 0; i < 200; i++) { if (await fn()) return true; await wait(100); } return false; };
  const pair = await generateKeyPair("EdDSA", { extractable: true });
  const jwk = { ...await exportJWK(pair.publicKey), kid: "native-idp", alg: "EdDSA", use: "sig" };
  const idp = createServer(async (q, s) => {
    s.setHeader("content-type", "application/json");
    if (q.url === "/api/auth/token" && q.headers.authorization === "Bearer terminal-fixture") s.end(JSON.stringify({ token: await jwt("owner") }));
    else if (q.url === "/api/auth/jwks") s.end(JSON.stringify({ keys: [jwk] }));
    else { s.writeHead(404); s.end(); }
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
  const jwt = (sub: string, exp: string | number = "10m") => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject(sub).setIssuedAt().setExpirationTime(exp).sign(pair.privateKey);
  const fx = await startHostedAuthFixture("native-selected", 1); const a = fx.accounts[0]!;
  const previousHome = process.env.COTAL_HOME;
  const cliHome = join(fx.dir, "cli-home");
  mkdirSync(cliHome);
  process.env.COTAL_HOME = cliHome;
  const cliEnv: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(cliEnv)) if (key.startsWith("COTAL_")) delete cliEnv[key];
  Object.assign(cliEnv, { COTAL_HOME: cliHome, NO_COLOR: "1", COTAL_TELEMETRY: "off", COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" });
  const authRoot = join(fx.dir, "auth");
  const stateDir = userAuthStateDir(authRoot, a.space);
  mkdirSync(dirname(stateDir), { recursive: true });
  renameSync(a.stateDir, stateDir);
  a.stateDir = stateDir;
  // The disposable fixture's existing dummy pin is replaced before service boot. No live issuer changes.
  writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });
  const root = join(fx.dir, "participant"), controlRoot = join(fx.dir, "control");
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true }); mkdirSync(controlRoot);
  const controlState = remoteManagerClient.loadOrCreateRemoteManagerIdentity(controlRoot, a.space);
  const assignment = { v: 1 as const, space: a.space, accountPublicKey: a.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };
  const ownerSecret = (await loadOwnerSecret(a.store, a.space))!;
  const owner = deriveOwnerForIdpSubject(ownerSecret, origin, "owner"), otherOwner = deriveOwnerForIdpSubject(ownerSecret, origin, "other");
  for (const o of [owner, otherOwner]) grantActor(a.stateDir, { owner: o, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise", "spawn", "run"], allowSubscribe: [], allowPublish: [] });
  const freelanceUid = mintLifecycleUid();
  grantActor(a.stateDir, { owner, actor: "freelance", lifecycleUid: freelanceUid, scope: [], allowSubscribe: [], allowPublish: [] });
  const token = await jwt("owner"), otherToken = await jwt("other");
  let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
  let delivery: Awaited<ReturnType<typeof startDeliveryService>> | undefined;
  let participant: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
  let control: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
  let caller: Awaited<ReturnType<typeof connect>> | undefined;
  let sessionNc: Awaited<ReturnType<typeof connect>> | undefined;
  let attackWriter: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
  let freelance: InstanceType<typeof CotalEndpoint> | undefined;
  let transport: ReturnType<typeof meshSessionTransport> | undefined;
  let launched = 0, enrollments = 0;
  const sink = join(root, "sink"), ready = join(root, "ready"); writeFileSync(sink, "");
  writeFileSync(join(root, ".cotal", "agents", "native.md"), "---\nname: native\nagent: native-selected\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n");
  const connector: import("@cotal-ai/core").Connector = { kind: "connector", name: "native-selected", requires: ["node"], buildLaunch: (o) => {
    assert.ok(o.userAuth); launched++;
    return { command: process.execPath, args: [resolve("implementations/manager/smoke/native-participant-child.mjs")], env: {
      PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR!, COTAL_HOME: process.env.COTAL_HOME!,
      COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid),
      COTAL_OWNER: o.userAuth.owner, COTAL_ACTOR: o.userAuth.actor, COTAL_SENTINEL_CREDS: o.userAuth.sentinelCredsPath,
      COTAL_BEARER_CMD: JSON.stringify(o.userAuth.bearerCmd), COTAL_NATIVE_SINK: sink, COTAL_NATIVE_READY: ready,
    } };
  } };
  registry.register(connector);
  try {
    await setupSpaceStreams({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
    const composition = { injected: true as const };
    await a.store.put(deliveryCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "delivery"));
    await a.store.put(membershipRwCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "membership-rw"));
    await a.store.put(membershipObserverCredsKey(a.space, composition), await core.mintMembershipObserverCreds(a.auth, newIdentity()));
    await a.store.put(connectionEvictorCredsKey(a.space, composition), await core.mintConnectionEvictorCreds(a.auth, newIdentity()));
    delivery = await startDeliveryService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
    check("stock delivery service is ready", await until(async () => (await delivery!.readiness()).state === "ready"));
    const startFullAuth = () => startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false }, platformControl: { observeAssignment: async () => assignment } });
    service = await startFullAuth();
    const humanCall = async (request: any) => { if (request.kind === "manager-managed-agent-enrollment") enrollments++; const response = await fetch(`${service!.publicUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken: token, request }) }); const body = await response.json() as any; if (!response.ok) throw new Error(`native authority refused ${request.kind}: ${body.error}`); return body; };
    const controlCall = (request: any) => service!.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: a.space, accountPublicKey: a.accountPublicKey, assignmentRevision: 1, request });
    control = await nativeRemoteManager({ space: a.space, servers: fx.servers, root: controlRoot, exchangeUrl: service.publicUrl!, execution: "none", call: controlCall });
    participant = await nativeRemoteManager({ space: a.space, servers: fx.servers, root, exchangeUrl: service.publicUrl!, execution: "runtime", call: humanCall });
    check("same account holds actual noexec control and signerless local participant", control.manager.execution === "none" && participant.manager.execution === "runtime" && participant.owner === owner);
    const connections = await nativeAccountConnections(a.auth, fx.servers);
    const keys = [participant.remote, control.remote].flatMap((r) => Object.entries(r.identities).filter(([duty]) => duty !== "executor").map(([, i]) => i.id));
    check("broker witnesses each Manager's four persistent standing identities", keys.every((key) => connections.some((row) => row.user === key)));
    const classSpawn = `cotal.${a.space}.ep.v1.one.manager.spawn.>`;
    const controlServe = connections.find((row) => row.subscriptions.includes(`cotal.${a.space}.ep.v1.inst.manager.${control!.state.instanceId}.spawn.>`));
    const participantServe = connections.find((row) => row.subscriptions.includes(`cotal.${a.space}.ep.v1.inst.manager.${participant!.state.instanceId}.spawn.>`));
    check("broker sees control instance and participant instance separately", controlServe && participantServe);
    check("noexec cannot steal class spawn while participant is available", !controlServe!.subscriptions.includes(classSpawn) && participantServe!.subscriptions.includes(classSpawn));
    const exchange = async (body: any, publicFace = true) => { const response = await fetch(`${publicFace ? service!.publicUrl : service!.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", ...(!publicFace ? { authorization: `Bearer ${service!.cap}` } : {}) }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() as any }; };
    const ex = await exchange({ idpToken: token, actor: "cli", view: "manager-caller", managerInstanceId: participant.state.instanceId });
    const claims = decodeJwt(ex.body.token) as any;
    check("stock exchange issues immutable participant-scoped manager-caller", ex.status === 200 && claims.act.managerInstanceId === participant.state.instanceId);
    const connectOptions = standaloneConnectOpts({ bearer: ex.body.token, sentinelCreds: a.sentinelCreds, tls: false });
    caller = await connect({ servers: fx.servers, ...connectOptions });
    const issued = await issuedUserCaller(caller, a.space, String(connectOptions.name), { owner, actor: "cli", uid: claims.act.lifecycleUid });
    const selected = await resolveService(caller, a.space, "manager", issued, { instanceId: participant.state.instanceId });
    const call = async (command: string, args?: any, target?: any) => { const r = await invokeCommand(caller!, a.space, selected, command, args, { deadlineMs: 25000, ...(target ? { target } : {}) }); assert.equal(r.responder.instanceId, participant!.state.instanceId); return r.reply; };
    const baseline = await exchange({ idpToken: token, actor: "freelance" }); assert.equal(baseline.status, 200);
    const provisioner = new CotalEndpoint({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner"), card: { name: "native-provisioner", kind: "endpoint" }, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false });
    await provisioner.start();
    try { await provisionAgentDurables(provisioner, { owner, actor: "freelance", lifecycleUid: freelanceUid }); } finally { await provisioner.stop(); }
    freelance = new CotalEndpoint({ space: a.space, servers: fx.servers, bearer: baseline.body.token, sentinelCreds: a.sentinelCreds, lifecycleUid: freelanceUid, channels: [], consume: false, watchPresence: false, watchChannels: false, registerPresence: true, card: { owner, actor: "freelance", name: "freelance", kind: "agent" } });
    freelance.on("error", (error) => { console.error("native unmanaged presence:", error.message); });
    await freelance.start();
    const notOwned = await call("attach", undefined, { mode: "owner", owner, actor: "freelance", lifecycleUid: freelanceUid });
    check("real unmanaged presence is never adopted as a participant terminal", !notOwned.ok && notOwned.error?.code === "expired" && /no current lifecycle mapping/.test(notOwned.error.message));
    const foreign = await exchange({ idpToken: otherToken, actor: "cli", view: "manager-caller", managerInstanceId: participant.state.instanceId });
    check("other owner cannot obtain this participant manager-caller", foreign.status !== 200 && foreign.body.token === undefined);
    const wrong = await resolveService(caller, a.space, "manager", issued, { instanceId: control.state.instanceId, deadlineMs: 2000 }).then(() => false, (e: Error) => /REFUSED BY THE BROKER|permission|another/i.test(e.message));
    check("participant credential is broker-refused on other control instance", wrong);
    const source = `const a = await spawn("native", { placement: { endpoint: "manager", instanceId: "${participant.state.instanceId}" }, events: false }); await checkpoint("hold", "Keep native child?"); log(a.agent);`;
    const started = await call("run-start", { source, file: "native-selected.cotal.js" }); assert.ok(started.ok); const runId = (started.data as any).runId;
    let run: any;
    check("real signerless own-placement workflow parks after native child spawn", await until(async () => { const r = await call("run-status", { runId }); if (!r.ok) return false; run = r.data; return run.journal.some((r: any) => r.state === "pending" && r.step === "/checkpoint:hold#0"); }));
    const inspected = await call("inspect", { name: "native" }); assert.ok(inspected.ok); const row = inspected.data as any;
    check("selected participant owns child UID and control owns no child", row.lifecycleUid && (await service.platformControlReadiness!(control.state.instanceId)).reply.ok && launched === 1 && enrollments === 1);
    check("actual user-auth child registered ready with empty sink", await until(() => existsSync(ready)) && readFileSync(sink).length === 0);
    const target = { mode: "owner" as const, owner, actor: "native", lifecycleUid: row.lifecycleUid };
    const badUid = await call("attach", undefined, { ...target, lifecycleUid: mintLifecycleUid() });
    check("wrong lifecycle UID cannot establish participant session", !badUid.ok && badUid.error?.code === "expired" && /current mapping/.test(badUid.error.message));
    const attached = await call("attach", undefined, target); assert.ok(attached.ok); const grant = (attached.data as any).grant;
    const sc = await exchange({ idpToken: token, actor: "cli", view: "session-caller", sessionGrant: grant }, false);
    check("real redeemed session exchanges for holder session-caller bearer", sc.status === 200 && typeof sc.body.token === "string");
    const otherSession = await exchange({ idpToken: otherToken, actor: "cli", view: "session-caller", sessionGrant: grant }, false);
    check("other owner cannot redeem held participant terminal authority", otherSession.status !== 200 && otherSession.body.token === undefined && /was issued to/.test(otherSession.body.error));
    const reader = await openAuthorityClient({ server: fx.servers, space: a.space, dataAccount: { pub: a.auth.account.pub, signingSeed: a.auth.account.signingSeed! }, label: `natsession-reader:${a.space}`, grants: (id: string) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
    const natKv = await new Kvm(reader.nc).open(core.epAuthBucket(a.space));
    const natkeys = async () => { const out: string[] = []; for await (const k of await natKv.keys("natkey.>")) out.push(k.slice("natkey.".length)); return out.sort(); };
    const beforeKeys = await natkeys();
    sessionNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: sc.body.token, sentinelCreds: a.sentinelCreds, tls: false }) });
    const newKeys = (await natkeys()).filter((k) => !beforeKeys.includes(k));
    const scAct = (decodeJwt(sc.body.token) as any).act;
    const scRow = newKeys[0] ? await readNativeIssuance(natKv, newKeys[0]) : undefined;
    const grantExpSec = typeof grant.exp === "number" ? (grant.exp > 1e11 ? Math.floor(grant.exp / 1000) : grant.exp) : undefined;
    console.log(JSON.stringify({ natSession: { rows: newKeys.length, view: scRow?.view, rowExp: scRow?.exp, bearerExp: (decodeJwt(sc.body.token) as any).exp, claimExp: scAct?.session?.exp, grantExp: grant.exp } }));
    check("NS1 the session-caller connect leaves exactly one new row with view session-caller under the bearer's own lifecycle and credential",
      newKeys.length === 1 && scRow?.view === "session-caller" && scRow.owner === owner && scRow.actor === "cli" && scRow.lifecycleUid === scAct.lifecycleUid && scRow.credentialId === scAct.credentialId);
    check("NS2 the row's exp is the redeemed session grant's expiry (the minted JWT's), equal to the bearer's verified session claim",
      scRow !== undefined && grantExpSec !== undefined && scRow.exp === grantExpSec && scRow.exp === scAct.session.exp);
    await reader.close();
    let sessionReady = false, ended: string | undefined; const received: Buffer[] = [];
    transport = meshSessionTransport(sessionNc, grant); transport.onReady(() => { sessionReady = true; }); transport.onData((b) => { received.push(b); }); transport.onEnd((_e, reason) => { ended = reason; });
    check("redeemed signerless terminal rail completes real ready handshake", await until(() => sessionReady));
    const before = readFileSync(sink).length; transport.send(Buffer.from("session-byte"));
    check("redeemed terminal sends real bytes to participant child", await until(() => readFileSync(sink).subarray(before).equals(Buffer.from("session-byte"))));
    check("redeemed terminal returns real child output", await until(() => Buffer.concat(received).includes(Buffer.from("session-byte"))));
    attackWriter = await openAuthorityClient({ server: fx.servers, space: a.space, dataAccount: { pub: a.auth.account.pub, signingSeed: a.auth.account.signingSeed! }, label: `session-evidence-fixture:${a.space}`, grants: (id: string) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
    const attackKv = await new Kvm(attackWriter.nc).open(core.epAuthBucket(a.space));
    const attackKey = `sessionconn.${newIdentity().id}`;
    const victimNc = (freelance as unknown as { conn: { nc: Awaited<ReturnType<typeof connect>> } }).conn.nc;
    const victimCoordinates = (await nativeAccountConnections(a.auth, fx.servers)).find((c) => c.user === core.principalKey(owner, "freelance").name)!;
    assert.ok(victimCoordinates);
    const forged = { sessionId: core.mintSessionId(), principal: `${owner}.freelance`, lifecycleUid: freelanceUid,
      connection: { serverId: victimNc.info!.server_id!, cid: victimCoordinates.cid }, releaseAfter: Date.now() - 10000 };
    await attackKv.create(attackKey, JSON.stringify(forged));
    await wait(2500);
    check("B1 unsigned record naming another principal's broker connection evicts nothing", !victimNc.isClosed());
    await attackKv.purge(attackKey);
    const poisonKey = `sessionconn.${newIdentity().id}`;
    await attackKv.create(poisonKey, "not-json");
    const siblingReply = await call("attach", undefined, target); assert.ok(siblingReply.ok);
    const siblingGrant = (siblingReply.data as any).grant;
    const siblingExchange = await exchange({ idpToken: token, actor: "cli", view: "session-caller", sessionGrant: siblingGrant }, false);
    assert.equal(siblingExchange.status, 200);
    const siblingNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: siblingExchange.body.token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false });
    const siblingTransport = meshSessionTransport(siblingNc, siblingGrant);
    let siblingReady = false; const siblingBytes: Buffer[] = [];
    siblingTransport.onReady(() => { siblingReady = true; }); siblingTransport.onData((b) => { siblingBytes.push(b); });
    check("E1 control second same-actor session works", await until(() => siblingReady));
    transport.close(); check("terminal detach ends session distinctly", await until(() => ended === "detached"));
    measurement("B2 malformed record does not block honest ended session eviction", await closedWithin(sessionNc));
    if (!sessionNc.isClosed()) { await sessionNc.flush(); console.log("OBSERVED E1 socket still answers broker PING after detach"); }
    await sessionNc.close(); sessionNc = undefined;
    const socketWorks = async (nc: Awaited<ReturnType<typeof connect>>) => { try { await nc.flush(); return !nc.isClosed(); } catch { return false; } };
    check("E1 same-actor control connection stays live", await socketWorks(caller));
    check("E1 second same-actor session socket stays live", await socketWorks(siblingNc));
    siblingTransport.send(Buffer.from("sibling-survived"));
    check("E1 second session still accepts terminal input", await until(() => readFileSync(sink).includes(Buffer.from("sibling-survived"))));
    let endedDenied = false;
    try { const bad = await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: sc.body.token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false }); await bad.close(); }
    catch (e) { endedDenied = /authorization|authentication/i.test((e as Error).message); }
    check("E1 ended session credential cannot reconnect", endedDenied);
    const reconnectOptions = { servers: fx.servers, ...standaloneConnectOpts({ bearer: siblingExchange.body.token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false };
    const controlReconnect = await connect(reconnectOptions);
    check("W1 same-session reconnect succeeds when receipt write works", !controlReconnect.isClosed());
    await controlReconnect.close();
    const kvPrototype = Object.getPrototypeOf(attackKv) as { create: typeof attackKv.create };
    const createEvidence = kvPrototype.create;
    kvPrototype.create = async function (key, ...args) {
      if (key.startsWith("sessionconn.")) throw new Error("fixture session evidence write refused");
      return createEvidence.call(this, key, ...args);
    };
    let recordWriteDenied = false;
    const receiptLogs: string[] = [];
    const logError = console.error;
    console.error = (...args: unknown[]) => { receiptLogs.push(args.join(" ")); logError(...args); };
    try {
      try { const unexpected = await connect(reconnectOptions); await unexpected.close(); }
      catch (e) { recordWriteDenied = /authorization|authentication/i.test(String(e)); }
    } finally { console.error = logError; kvPrototype.create = createEvidence; }
    check("W3 failed session evidence write refuses the real broker connection", recordWriteDenied);
    check("W4 receipt-write refusal logs the cause and the recovery step for the operator", receiptLogs.some((line) =>
      line.includes("outcome=denied") && line.includes("fixture session evidence write refused") &&
      line.includes("Restore auth-store writes and open a new terminal session")));
    const recoveredReconnect = await connect(reconnectOptions);
    check("W2 same-session reconnect recovers after receipt writes resume", !recoveredReconnect.isClosed());
    await recoveredReconnect.close();
    siblingTransport.close(); await siblingNc.close();

    const attachAgain = async () => { const reply = await call("attach", undefined, target); assert.ok(reply.ok); return (reply.data as any).grant; };
    const freshGrant = await attachAgain();
    const freshExchange = await exchange({ idpToken: token, actor: "cli", view: "session-caller", sessionGrant: freshGrant }, false);
    assert.equal(freshExchange.status, 200);
    const freshNc = await connect({ ...reconnectOptions, ...standaloneConnectOpts({ bearer: freshExchange.body.token, sentinelCreds: a.sentinelCreds, tls: false }) });
    try { check("E1 a fresh attach admits a replacement after the ended session is refused", await socketWorks(freshNc)); }
    finally { await freshNc.close(); }
    const detachEvents = ["closed", "retired", "expired", "superseded", "elapsed exp", "delete", "purge"] as const;
    const ledgerWriter = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: await mintCreds(a.auth, newIdentity(), "session-ledger", { sessionLedger: { instanceId: participant.state.instanceId } }), tls: false }), reconnect: false });
    const sessionKv = await new Kvm(ledgerWriter).open(core.sessionsBucket(a.space));
    try {
      // The row is moved terminal by ITS OWN WRITER, the serving manager's ledger. What this suite
      // measures is the EVICTION the auth service's session-connections pass performs once the row
      // is terminal, which is why the close seam it used to call here injected a no-op revoker: the
      // caller socket dies from the terminal row, not from a credential revoke. It cannot call auth's
      // `closeSession` on this row at all — auth's reader derives credential ids the manager does not
      // write, so the read refuses before any party check (AGTEC-9302, reproduced).
      const managerLedger = (instanceId: string) => kvManagerSessionLedger(sessionKv, instanceId);
      const observerKv = await new Kvm(attackWriter.nc).open(core.sessionsBucket(a.space));
      const cliState = userAuthStateDir(root, a.space);
      mkdirSync(cliState, { recursive: true });
      const sentinel = join(cliState, "sentinel.creds");
      writeFileSync(sentinel, a.sentinelCreds, { mode: 0o600 });
      saveIdpSession(homeCotalDir(), `${origin}/api/auth`, { token: "terminal-fixture", sub: "owner", expiresAt: Math.floor(Date.now() / 1000) + 600 });
      recordMesh({ space: a.space, server: fx.servers, root, mode: "user", origin: "manual", policy: { events: "required" }, userAuth: { provider: "cotal", remote: true, idp: { url: `${origin}/api/auth`, issuer: origin, audience: origin }, endpoints: { url: service.publicUrl! }, sentinelCredsPath: sentinel }, ts: new Date().toISOString() });
      const cliAttach = async (text: string, end: () => Promise<void>) => {
        const cli = spawn(process.execPath, [resolve("bin/dist/cotal.js"), "attach", "native", "--space", a.space, "--on", participant!.state.instanceId, "--no-reconnect"], { cwd: root, env: cliEnv, stdio: ["pipe", "pipe", "pipe"] });
        let output = "";
        for (const stream of [cli.stdout, cli.stderr]) stream.on("data", (data: Buffer) => { output = (output + data.toString()).slice(-8192); });
        const cliExit = new Promise<number | null>((done) => { cli.once("close", done); });
        cli.on("error", (error) => { output += String(error); });
        try {
          await until(() => output.includes("attached to native") || cli.exitCode !== null);
          assert.match(output, /attached to native/);
          cli.stdin.write(text);
          assert.ok(await until(() => readFileSync(sink).includes(Buffer.from(text))), output);
          await end();
          assert.ok(await until(() => cli.exitCode !== null), output);
          return { code: await cliExit, output };
        } finally { await killAndAwaitExit(cli, "SIGKILL"); }
      };
      const beforeCliKeys = new Set<string>();
      for await (const key of await observerKv.keys("session.>")) beforeCliKeys.add(key);
      const oneShot = await cliAttach("one-shot-terminal-fixture", async () => {
        const active: string[] = [];
        for await (const key of await observerKv.keys("session.>")) {
          if (beforeCliKeys.has(key)) continue;
          const entry = await sessionKv.get(key);
          if (entry?.operation === "PUT" && entry.json<core.SessionLedgerRow>().state === "active") active.push(entry.json<core.SessionLedgerRow>().sessionId);
        }
        assert.equal(active.length, 1);
        assert.equal(await managerLedger(participant!.state.instanceId).transitionTerminal(active[0]!, "closed"), true);
      });
      console.log(`OBSERVED CLI one-shot eviction exit ${oneShot.code}: ${JSON.stringify(oneShot.output)}`);
      measurement("one-shot attach reports the terminal connection ended without swallowing the broker failure",
        oneShot.code === 1 && /terminal session connection ended: Authorization Violation/i.test(oneShot.output));
      const peerEnd = await cliAttach("peer-ended-terminal-fixture", async () => {
        const plane = (participant!.manager as unknown as { servePlane: { sessionPlane: { endForTarget(name: string, uid: string, reason: "target-despawn"): void } } }).servePlane.sessionPlane;
        plane.endForTarget("native", row.lifecycleUid, "target-despawn");
      });
      check("one-shot attach with a manager end frame still exits cleanly", peerEnd.code === 0 && /Attach session ended/.test(peerEnd.output));
      for (const event of detachEvents) {
        const eventGrant = await attachAgain();
        const eventExchange = await exchange({ idpToken: token, actor: "cli", view: "session-caller", sessionGrant: eventGrant }, false);
        assert.equal(eventExchange.status, 200);
        const eventNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: eventExchange.body.token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false });
        try {
          await eventNc.flush(); check(`E1 ${event} control socket works`, !eventNc.isClosed());
          const key = core.sessionLedgerKeyAt(eventGrant.serving.instanceId, eventGrant.sessionId);
          if (event === "delete") await sessionKv.delete(key);
          else if (event === "purge") await sessionKv.purge(key);
          else if (event === "elapsed exp") {
            const entry = (await sessionKv.get(key))!;
            await sessionKv.update(key, JSON.stringify({ ...entry.json(), exp: Date.now() - 1 }), entry.revision);
          } else {
            assert.equal(await managerLedger(eventGrant.serving.instanceId).transitionTerminal(eventGrant.sessionId, event), true);
          }
          check(`E1 ${event} evicts only the ended session`, await closedWithin(eventNc));
          await caller.flush(); check(`E1 ${event} leaves actor control connected`, !caller.isClosed());
          let denied = false;
          try { const stale = await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: eventExchange.body.token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false }); await stale.close(); }
          catch (e) { denied = /authorization|authentication/i.test((e as Error).message); }
          check(`E1 ${event} credential reconnect is refused`, denied);
        } finally { await eventNc.close(); }
      }
    } finally { await ledgerWriter.close(); }
    const proofGrant = await attachAgain();
    const proofExp = Math.floor(Date.now() / 1000) + 5;
    const proofExchange = await exchange({ idpToken: await jwt("owner", proofExp), actor: "cli", view: "session-caller", sessionGrant: proofGrant }, false);
    assert.equal(proofExchange.status, 200);
    check("E2 exchange bearer is capped at the identity proof expiry", decodeJwt(proofExchange.body.token).exp === proofExp);
    sessionNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: proofExchange.body.token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false });
    let proofReady = false; const proofBytes: Buffer[] = [];
    transport = meshSessionTransport(sessionNc, proofGrant); transport.onReady(() => { proofReady = true; }); transport.onData((b) => { proofBytes.push(b); });
    check("E2 control session works before identity proof expiry", await until(() => proofReady));
    transport.send(Buffer.from("proof-control"));
    check("E2 control terminal round trip before expiry", await until(() => Buffer.concat(proofBytes).includes(Buffer.from("proof-control"))));
    await wait(Math.max(0, proofExp * 1000 - Date.now() + 500));
    check("E2 proof expiry still follows the session grant on this build", !await closedWithin(sessionNc));
    if (!sessionNc.isClosed()) { await sessionNc.flush(); console.log("OBSERVED E2 socket still answers broker PING after identity proof expiry"); }
    transport.close(); await sessionNc.close(); sessionNc = undefined;

    const replicaGrant = await attachAgain();
    const replicaExchange = await exchange({ idpToken: token, actor: "cli", view: "session-caller", sessionGrant: replicaGrant }, false);
    assert.equal(replicaExchange.status, 200);
    const replicaStore = workspaceSecretStore(authRoot);
    for (const makeKey of [authCalloutKey, authIssuerKey, authServiceKeysKey]) {
      const key = makeKey(a.space);
      await replicaStore.put(key, (await a.store.get(key))!);
    }
    const replica = spawn(process.execPath, [resolve("bin/dist/cotal.js"), "auth-service", "--callout-only", "--space", a.space, "--server", fx.servers], { cwd: authRoot, env: cliEnv, stdio: ["ignore", "pipe", "pipe"] });
    let replicaOutput = "";
    for (const stream of [replica.stdout, replica.stderr]) stream.on("data", (data: Buffer) => { replicaOutput = (replicaOutput + data.toString()).slice(-8192); });
    replica.on("error", (error) => { replicaOutput += String(error); });
    try {
      await until(() => replicaOutput.includes("auth callout replica up") || replica.exitCode !== null);
      assert.match(replicaOutput, /auth callout replica up/);
      await service.close(); service = undefined;
      sessionNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: replicaExchange.body.token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false });
      transport = meshSessionTransport(sessionNc, replicaGrant);
      let replicaReady = false;
      transport.onReady(() => { replicaReady = true; });
      assert.ok(await until(() => replicaReady));
      transport.send(Buffer.from("replica-control"));
      check("replica alone admits a working session-caller connection", await until(() => readFileSync(sink).includes(Buffer.from("replica-control"))));
      transport.close();
      const evicted = await closedWithin(sessionNc);
      if (!evicted) { await sessionNc.flush(); console.log("OBSERVED replica-admitted ended socket still answers broker PING with full auth stopped"); }
      measurement("replica alone evicts the ended terminal connection", evicted);
      await caller.flush();
      check("replica sweep leaves same-actor control connected", !caller.isClosed());
    } finally {
      await sessionNc?.close(); sessionNc = undefined;
      await killAndAwaitExit(replica);
    }
    service = await startFullAuth();

    // ---- AGTEC-9302: the SPEC 13.6 close, through its own routes --------------------------------
    // Driven on a REAL redeemed session: the row is the serving manager's, the holder bearer is
    // the one the exchange minted for it, and the two faces are the shipped service's own. Every
    // refusal below must be byte-identical, so a caller cannot walk the route to learn which
    // sessions exist or who holds them.
    {
      const { SESSION_CLOSE_PATH } = await import("../src/session-close-routes.js");
      const closeGrant = await attachAgain();
      const liveGrant = await attachAgain(); // the in-run control: untouched by every refusal below
      const holderBearer = await exchange({ idpToken: token, actor: "cli", view: "session-caller", sessionGrant: closeGrant }, false);
      assert.equal(holderBearer.status, 200);
      const liveBearer = await exchange({ idpToken: token, actor: "cli", view: "session-caller", sessionGrant: liveGrant }, false);
      assert.equal(liveBearer.status, 200);
      const coords = (g: any) => ({ sessionId: g.sessionId as string, instanceId: g.serving.instanceId as string });
      const closeAt = coords(closeGrant), liveAt = coords(liveGrant);
      const post = async (face: "public" | "loopback", body: unknown, auth?: string) => {
        const response = await fetch(`${face === "public" ? service!.publicUrl : service!.url}${SESSION_CLOSE_PATH}`, {
          method: "POST", headers: { "content-type": "application/json", ...(auth !== undefined ? { authorization: auth } : {}) }, body: JSON.stringify(body),
        });
        return { status: response.status, body: await response.json() as any };
      };
      const holderPost = (body: unknown) => post("public", body, `Bearer ${holderBearer.body.token}`);
      const operatorPost = (body: unknown) => post("loopback", body, `Bearer ${service!.cap}`);
      const refusalOf = (r: { status: number; body: any }) => JSON.stringify({ status: r.status, body: r.body });

      // Cell 5's refusal set, taken BEFORE the successful close so each one is answered while the
      // session it names is live.
      //
      // `claimMismatch` is the sharpest of the four and is worth naming for what it is: BOTH
      // sessions are held by the same principal, so the row-holder comparison passes for it. Only
      // the rule that the bearer's own session claim must name the body's coordinates refuses it.
      // A second human's bearer would be refused by the row comparison as well; this one has no
      // such second line, so it measures that rule alone.
      const unknown = await holderPost({ sessionId: core.mintSessionId(), instanceId: closeAt.instanceId, closer: { kind: "holder" } });
      const claimMismatch = await holderPost({ ...liveAt, closer: { kind: "holder" } });
      const wrongInstance = await holderPost({ sessionId: closeAt.sessionId, instanceId: mintLifecycleUid(), closer: { kind: "holder" } });
      const operatorOnPublic = await holderPost({ ...closeAt, closer: { kind: "operator" } });
      check("AGTEC-9302: an unknown session, a session this bearer's claim does not name, a wrong instance and the operator kind on the public face give BYTE-IDENTICAL refusals",
        refusalOf(unknown) === refusalOf(claimMismatch) && refusalOf(claimMismatch) === refusalOf(wrongInstance) && refusalOf(wrongInstance) === refusalOf(operatorOnPublic),
        { unknown: refusalOf(unknown), claimMismatch: refusalOf(claimMismatch), wrongInstance: refusalOf(wrongInstance), operatorOnPublic: refusalOf(operatorOnPublic) });
      // The CONTROL for that set: the same shape with the right coordinates and the right bearer
      // succeeds, so the refusals above are the route refusing and not the route being broken.
      const bodyNamesHolder = await holderPost({ ...closeAt, closer: { kind: "holder", id: `${owner}.cli`, lifecycleUid: scAct.lifecycleUid } });
      check("AGTEC-9302: a body that names the holder is refused as an unknown field, so identity can only come from the bearer",
        bodyNamesHolder.status === 400 && /unknown field "id"/.test(String(bodyNamesHolder.body.error)), bodyNamesHolder);
      const noBearer = await post("public", { ...closeAt, closer: { kind: "holder" } });
      check("AGTEC-9302: the holder face refuses a close carrying no bearer, with the same refusal",
        refusalOf(noBearer) === refusalOf(unknown), { noBearer: refusalOf(noBearer) });
      const holderOnLoopback = await operatorPost({ ...closeAt, closer: { kind: "holder" } });
      check("AGTEC-9302: the holder kind posted to the loopback face WITH the capability gets the fixed refusal",
        refusalOf(holderOnLoopback) === refusalOf(unknown), { holderOnLoopback: refusalOf(holderOnLoopback) });

      // Cell 3: the holder closes its own live session on the public face, and the serving
      // credential reads revoked before any sweep pass has run.
      const closed = await holderPost({ ...closeAt, closer: { kind: "holder" } });
      check("AGTEC-9302: the holder closes its own live attach session over the public face",
        closed.status === 200 && closed.body.transitioned === true, closed);
      const servingReader = await openAuthorityClient({ server: fx.servers, space: a.space, dataAccount: { pub: a.auth.account.pub, signingSeed: a.auth.account.signingSeed! }, label: `close-reader:${a.space}`, grants: (id: string) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
      try {
        const sessionsKv = await new Kvm(servingReader.nc).open(core.sessionsBucket(a.space));
        const closedRow = core.parseSessionLedgerRow((await sessionsKv.get(core.sessionLedgerKeyAt(closeAt.instanceId, closeAt.sessionId)))!.value, core.sessionLedgerKeyAt(closeAt.instanceId, closeAt.sessionId), closeAt.instanceId);
        const servingEntry = await (await new Kvm(servingReader.nc).open(core.epAuthBucket(a.space))).get(core.epcredRowKey(core.MANAGER_ENDPOINT, closeAt.instanceId, closedRow.credServing));
        check("AGTEC-9302: …and the SERVING credential row reads revoked before any sweep pass has run",
          closedRow.state === "closed" && closedRow.revoked.serving === true &&
          core.parseLedgerRow(servingEntry!.value, servingEntry!.key).state === "revoked", { closedRow });
        // Cell 5's idempotent half: only a VERIFIED party gets the success. The same terminal row
        // answered to a non-party must still be the fixed refusal, or the retry path is the oracle.
        const second = await holderPost({ ...closeAt, closer: { kind: "holder" } });
        check("AGTEC-9302: a verified party closing an already-terminal session answers success with transitioned: false",
          second.status === 200 && second.body.transitioned === false, second);
        const liveRowKey = core.sessionLedgerKeyAt(liveAt.instanceId, liveAt.sessionId);
        const liveRow = core.parseSessionLedgerRow((await sessionsKv.get(liveRowKey))!.value, liveRowKey, liveAt.instanceId);
        check("AGTEC-9302: the control session is untouched by every refusal and by the close beside it",
          liveRow.state === "active" && liveRow.revoked.serving === false, { liveRow });

        // Cell 4: the operator closes over the loopback face. The control is the same body on the
        // public face, refused above, and the holder reaching the public face, which succeeded.
        const operatorClosed = await operatorPost({ ...liveAt, closer: { kind: "operator" } });
        check("AGTEC-9302: the operator closes over the loopback face, where the capability check precedes the body read",
          operatorClosed.status === 200 && operatorClosed.body.transitioned === true, operatorClosed);
        const operatorNoCap = await post("loopback", { ...liveAt, closer: { kind: "operator" } });
        check("AGTEC-9302: …and the same body with no capability is refused by the capability check, not by the route",
          operatorNoCap.status === 401 || operatorNoCap.status === 429, operatorNoCap);
        const afterOperator = core.parseSessionLedgerRow((await sessionsKv.get(liveRowKey))!.value, liveRowKey, liveAt.instanceId);
        check("AGTEC-9302: …and the operator's close revoked the serving half of that row too",
          afterOperator.state === "closed" && afterOperator.revoked.serving === true, { afterOperator });
      } finally {
        await servingReader.close();
      }
    }

    const revokeGrant = await attachAgain();
    const revokeExchange = await exchange({ idpToken: token, actor: "cli", view: "session-caller", sessionGrant: revokeGrant }, false);
    assert.equal(revokeExchange.status, 200);
    sessionNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: revokeExchange.body.token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false });
    let revokeReady = false; const revokeBytes: Buffer[] = [];
    transport = meshSessionTransport(sessionNc, revokeGrant); transport.onReady(() => { revokeReady = true; }); transport.onData((b) => { revokeBytes.push(b); });
    check("E3 control session works before actor retirement", await until(() => revokeReady));
    transport.send(Buffer.from("revoke-control"));
    check("E3 control terminal round trip before retirement", await until(() => Buffer.concat(revokeBytes).includes(Buffer.from("revoke-control"))));
    const retired = await fetch(`${service.url}${(await import("../src/service.js")).INTERACTIVE_RETIRE_PATH}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` }, body: JSON.stringify({ owner, actor: "cli", lifecycleUid: scAct.lifecycleUid }) });
    const retirement = await retired.json() as { retired?: boolean };
    check("E3 stock actor retirement completes", retired.status === 200 && retirement.retired === true);
    measurement("E3 actor retirement evicts the live caller socket", await closedWithin(sessionNc));
    transport.close(); await sessionNc.close(); sessionNc = undefined;
    await caller.close(); caller = undefined;
    await participant.manager.stop({ withAgents: true }); await control.manager.stop();
    await wait(250);
    const closed = await nativeAccountConnections(a.auth, fx.servers);
    check("broker observes both Managers' standing connections actually closed", closed.every((row) => !keys.includes(row.user ?? "")));
    console.log(`session caller eviction: ${passed} passed, ${failed} failed`); emitSentinel({ passed, failed });
    if (failed) process.exitCode = 1;
  } finally {
    transport?.close(); await sessionNc?.close(); await attackWriter?.close(); await caller?.close(); await freelance?.stop(); await participant?.manager.stop({ withAgents: true }); await control?.manager.stop();
    try { await service?.close(); } finally {
      await delivery?.close(); await fx.close(); await new Promise<void>((r) => idp.close(() => r()));
      if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome;
    }
  }
}
