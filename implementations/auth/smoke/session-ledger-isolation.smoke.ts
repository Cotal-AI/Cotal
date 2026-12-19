import "@cotal-ai/smoke-kit";
import "./_session-build-freshness.js";
import * as core from "../../../packages/core/dist/index.js";
import * as auth from "../../auth/dist/index.js";
// Session ledger isolation on an owned broker, behind the stock exchange and auth callout: a row is only
// redeemable under the key it is stored at, and a session-ledger credential writes no other Manager's or
// owner's rows. Each cell opens with a positive control and then asserts the safe outcome.
if (process.argv[2] === "agent-bearer") {
  (await import(new URL("../../../bin/dist/cotal.js", import.meta.url).href)).startExecutionProgram();
} else {
  await main();
}
async function main() {
  const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
  const { createServer } = await import("node:http");
  const { createRequire } = await import("node:module");
  const { mkdirSync, writeFileSync, readFileSync, existsSync, renameSync } = await import("node:fs");
  const { dirname, join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
  const { mintLifecycleUid, mintCreds, newIdentity, setupSpaceStreams, registry, standaloneConnectOpts, issuedUserCaller, resolveService, invokeCommand } = core;
  const { connect } = await import("@nats-io/transport-node");
  const { startAuthService, grantActor, loadOwnerSecret, deriveOwnerForIdpSubject } = auth;
  const { startHostedAuthFixture } = await import("../../auth/smoke/_hosted-auth-fixture.js");
  const { startDeliveryService } = await import("../../delivery/src/index.js");
  const { connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey, userAuthStateDir } = await import("@cotal-ai/workspace");
  const { nativeRemoteManager } = await import("../../manager/smoke/_native-remote-manager.js");
  const { remoteManagerClient } = await import("../../manager/dist/index.js");
  await import("../../runtime/dist/index.js");
  const { emitSentinel } = await import("@cotal-ai/smoke-kit");
  const { meshSessionTransport } = await import("../../../packages/workspace/src/attach/attach-client.js");
  const { Kvm } = await import("@nats-io/kv");
  const { openAuthorityClient } = await import("../../auth/dist/authority-client.js");
  let passed = 0, failed = 0;
  const check = (name: string, c: unknown) => { assert.ok(c, name); passed++; console.log(`PASS ${name}`); };
  const measurement = (name: string, ok: boolean) => { if (ok) { passed++; console.log(`PASS ${name}`); } else { failed++; console.error(`FAIL ${name}`); } };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const until = async (fn: () => Promise<boolean> | boolean) => { for (let i = 0; i < 200; i++) { if (await fn()) return true; await wait(100); } return false; };
  const pair = await generateKeyPair("EdDSA", { extractable: true });
  const jwk = { ...await exportJWK(pair.publicKey), kid: "native-idp", alg: "EdDSA", use: "sig" };
  const idp = createServer(async (q, s) => {
    s.setHeader("content-type", "application/json");
    if (q.url === "/api/auth/jwks") s.end(JSON.stringify({ keys: [jwk] }));
    else { s.writeHead(404); s.end(); }
  });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const origin = `http://127.0.0.1:${(idp.address() as import("node:net").AddressInfo).port}`;
  const jwt = (sub: string, exp: string | number = "10m") => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject(sub).setIssuedAt().setExpirationTime(exp).sign(pair.privateKey);
  const fx = await startHostedAuthFixture("native-selected", 1); const a = fx.accounts[0]!;
  const previousHome = process.env.COTAL_HOME;
  let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
  let delivery: Awaited<ReturnType<typeof startDeliveryService>> | undefined;
  let participant: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
  let control: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
  let caller: Awaited<ReturnType<typeof connect>> | undefined;
  let ledgerConn: Awaited<ReturnType<typeof connect>> | undefined;
  let otherParticipant: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
  let liveNc: Awaited<ReturnType<typeof connect>> | undefined;
  let liveTransport: ReturnType<typeof meshSessionTransport> | undefined;
  let rowWriter: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
  try {
    const cliHome = join(fx.dir, "cli-home");
    mkdirSync(cliHome);
    process.env.COTAL_HOME = cliHome;
    const authRoot = join(fx.dir, "auth");
    const stateDir = userAuthStateDir(authRoot, a.space);
    mkdirSync(dirname(stateDir), { recursive: true });
    renameSync(a.stateDir, stateDir);
    a.stateDir = stateDir;
    writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });
    const root = join(fx.dir, "participant"), controlRoot = join(fx.dir, "control");
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true }); mkdirSync(controlRoot);
    const controlState = remoteManagerClient.loadOrCreateRemoteManagerIdentity(controlRoot, a.space);
    const assignment = { v: 1 as const, space: a.space, accountPublicKey: a.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };
    const ownerSecret = (await loadOwnerSecret(a.store, a.space))!;
    const owner = deriveOwnerForIdpSubject(ownerSecret, origin, "owner"), otherOwner = deriveOwnerForIdpSubject(ownerSecret, origin, "other");
    for (const o of [owner, otherOwner]) grantActor(a.stateDir, { owner: o, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise", "spawn", "run"], allowSubscribe: [], allowPublish: [] });
    const token = await jwt("owner"), otherToken = await jwt("other");
    const sink = join(root, "sink"), ready = join(root, "ready"); writeFileSync(sink, "");
    writeFileSync(join(root, ".cotal", "agents", "native.md"), "---\nname: native\nagent: native-selected\ncapabilities: []\nallowSubscribe: []\nallowPublish: []\n---\n");
    const connector: import("@cotal-ai/core").Connector = { kind: "connector", name: "native-selected", requires: ["node"], buildLaunch: (o) => {
      assert.ok(o.userAuth);
      return { command: process.execPath, args: [fileURLToPath(new URL("../../manager/smoke/native-participant-child.mjs", import.meta.url))], env: {
        PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: process.env.TMPDIR!, COTAL_HOME: process.env.COTAL_HOME!,
        COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers), COTAL_NAME: o.name, COTAL_LIFECYCLE_UID: String(o.lifecycleUid),
        COTAL_OWNER: o.userAuth.owner, COTAL_ACTOR: o.userAuth.actor, COTAL_SENTINEL_CREDS: o.userAuth.sentinelCredsPath,
        COTAL_BEARER_CMD: JSON.stringify(o.userAuth.bearerCmd), COTAL_NATIVE_SINK: sink, COTAL_NATIVE_READY: ready,
      } };
    } };
    registry.register(connector);
    await setupSpaceStreams({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
    const composition = { injected: true as const };
    await a.store.put(deliveryCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "delivery"));
    await a.store.put(membershipRwCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "membership-rw"));
    await a.store.put(membershipObserverCredsKey(a.space, composition), await core.mintMembershipObserverCreds(a.auth, newIdentity()));
    await a.store.put(connectionEvictorCredsKey(a.space, composition), await core.mintConnectionEvictorCreds(a.auth, newIdentity()));
    delivery = await startDeliveryService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
    check("stock delivery service is ready", await until(async () => (await delivery!.readiness()).state === "ready"));
    service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false }, platformControl: { observeAssignment: async () => assignment } });
    const humanCallAs = (idpToken: string) => async (request: any) => { const response = await fetch(`${service!.publicUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, request }) }); const body = await response.json() as any; if (!response.ok) throw new Error(`native authority refused ${request.kind}: ${body.error}`); return body; };
    const humanCall = humanCallAs(token);
    const controlCall = (request: any) => service!.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: a.space, accountPublicKey: a.accountPublicKey, assignmentRevision: 1, request });
    control = await nativeRemoteManager({ space: a.space, servers: fx.servers, root: controlRoot, exchangeUrl: service.publicUrl!, execution: "none", call: controlCall });
    participant = await nativeRemoteManager({ space: a.space, servers: fx.servers, root, exchangeUrl: service.publicUrl!, execution: "runtime", call: humanCall });
    const otherRoot = join(fx.dir, "other-participant");
    mkdirSync(join(otherRoot, ".cotal", "agents"), { recursive: true });
    otherParticipant = await nativeRemoteManager({ space: a.space, servers: fx.servers, root: otherRoot, exchangeUrl: service.publicUrl!, execution: "runtime", call: humanCallAs(otherToken) });
    check("control and participant Managers are distinct hosted instances of one owner", control.state.instanceId !== participant.state.instanceId && participant.owner === owner);
    const exchange = async (body: any, publicFace = true) => { const response = await fetch(`${publicFace ? service!.publicUrl : service!.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", ...(!publicFace ? { authorization: `Bearer ${service!.cap}` } : {}) }, body: JSON.stringify(body) }); return { status: response.status, body: await response.json() as any }; };
    const ex = await exchange({ idpToken: token, actor: "cli", view: "manager-caller", managerInstanceId: participant.state.instanceId });
    const connectOptions = standaloneConnectOpts({ bearer: ex.body.token, sentinelCreds: a.sentinelCreds, tls: false });
    caller = await connect({ servers: fx.servers, ...connectOptions });
    const issued = await issuedUserCaller(caller, a.space, String(connectOptions.name), { owner, actor: "cli", uid: (decodeJwt(ex.body.token) as any).act.lifecycleUid });
    const selected = await resolveService(caller, a.space, "manager", issued, { instanceId: participant.state.instanceId });
    const call = async (command: string, args?: any, target?: any) => { const r = await invokeCommand(caller!, a.space, selected, command, args, { deadlineMs: 25000, ...(target ? { target } : {}) }); assert.equal(r.responder.instanceId, participant!.state.instanceId); return r.reply; };
    const source = `const a = await spawn("native", { placement: { endpoint: "manager", instanceId: "${participant.state.instanceId}" }, events: false }); await checkpoint("hold", "Keep native child?"); log(a.agent);`;
    const started = await call("run-start", { source, file: "native-selected.cotal.js" }); assert.ok(started.ok); const runId = (started.data as any).runId;
    check("native child is spawned by the participant Manager", await until(async () => { const r = await call("run-status", { runId }); return r.ok && (r.data as any).journal.some((j: any) => j.state === "pending" && j.step === "/checkpoint:hold#0"); }));
    const inspected = await call("inspect", { name: "native" }); assert.ok(inspected.ok); const row = inspected.data as any;
    check("native child registered ready", await until(() => existsSync(ready)) && readFileSync(sink).length === 0);
    const target = { mode: "owner" as const, owner, actor: "native", lifecycleUid: row.lifecycleUid };
    const attachGrant = async () => { const reply = await call("attach", undefined, target); assert.ok(reply.ok); return (reply.data as any).grant; };
    const redeem = (grant: any, idpToken = token) => exchange({ idpToken, actor: "cli", view: "session-caller", sessionGrant: grant }, false);
    // The stand-in for a hosted Manager's own session-ledger credential: the minted profile the Manager holds.
    ledgerConn = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: await mintCreds(a.auth, newIdentity(), "session-ledger", { sessionLedger: { instanceId: participant.state.instanceId } }), tls: false }), reconnect: false });
    const sessionKv = await new Kvm(ledgerConn).open(core.sessionsBucket(a.space));
    const readRow = async (kv: typeof sessionKv, sessionId: string, instanceId: string) => { const e = await kv.get(core.sessionLedgerKeyAt(instanceId, sessionId)); return e && e.operation === "PUT" ? { entry: e, row: e.json<core.SessionLedgerRow>() } : undefined; };

    // C4: a row stored under one key but naming another sessionId
    const claimed = await attachGrant(), victim = await attachGrant();
    check("C4 positive control: the legitimate holder redeems the claimed session", (await redeem(claimed)).status === 200);
    const claimedRow = (await readRow(sessionKv, claimed.sessionId, claimed.serving.instanceId))!;
    const victimRow = (await readRow(sessionKv, victim.sessionId, victim.serving.instanceId))!;
    assert.ok(claimedRow && victimRow);
    await sessionKv.update(core.sessionLedgerKeyAt(claimed.serving.instanceId, claimed.sessionId), JSON.stringify({ ...claimedRow.row, sessionId: victim.sessionId }), claimedRow.entry.revision);
    const mismatched = await redeem(claimed);
    measurement("C4 a row whose sessionId differs from its key is refused at redemption and mints no bearer", mismatched.status !== 200 && mismatched.body.token === undefined);
    const rewrittenRow = await readRow(sessionKv, claimed.sessionId, claimed.serving.instanceId);
    if (rewrittenRow) await sessionKv.update(core.sessionLedgerKeyAt(claimed.serving.instanceId, claimed.sessionId), JSON.stringify(claimedRow.row), rewrittenRow.entry.revision).catch(() => undefined);

    // C3: a row served by another owner's hosted Manager is not redeemable by a rewritten holder
    rowWriter = await openAuthorityClient({ server: fx.servers, space: a.space, dataAccount: { pub: a.auth.account.pub, signingSeed: a.auth.account.signingSeed! }, label: `session-ledger-isolation:${a.space}`, grants: (id: string) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
    const writerKv = await new Kvm(rowWriter.nc).open(core.sessionsBucket(a.space));
    check("C3 setup: the two owners' hosted Managers are distinct and owned by distinct owners", otherParticipant.owner === otherOwner && otherParticipant.state.instanceId !== participant.state.instanceId);
    const uidOf = async (idpToken: string, instanceId: string) => (decodeJwt((await exchange({ idpToken, actor: "cli", view: "manager-caller", managerInstanceId: instanceId })).body.token) as any).act.lifecycleUid as string;
    const ownerUid = claimedRow.row.holder.lifecycleUid, otherUid = await uidOf(otherToken, otherParticipant.state.instanceId);
    // A live row and the grant for it, signed with the serving Manager's own session key as its attach would sign it.
    const liveRow = async (m: NonNullable<typeof participant>, principal: string, lifecycleUid: string) => {
      const signer = (m.manager as unknown as { servePlane: { sessionSigner: { keyId: string; sign(input: Uint8Array): Uint8Array } } }).servePlane.sessionSigner;
      const sessionId = core.mintSessionId(), serving = { instanceId: m.state.instanceId, epoch: m.epoch };
      const grant = core.mintSessionGrant({ space: a.space, endpoint: claimedRow.row.endpoint, sessionId, holder: { id: principal, lifecycleUid, processEpoch: 0 }, serving, ttlMs: 300_000, issuerKeyId: signer.keyId }, { sign: (input) => signer.sign(input) });
      const row = { ...claimedRow.row, sessionId, serving, holder: { principal, lifecycleUid }, grantSig: grant.sig, state: "active", exp: grant.exp };
      await writerKv.create(core.sessionLedgerKeyAt(serving.instanceId, sessionId), JSON.stringify(row));
      return { sessionId, grant };
    };
    const foreign = await liveRow(otherParticipant, `${otherOwner}.cli`, otherUid);
    check("C3 positive control: the other owner's holder redeems the row its own Manager serves", (await redeem(foreign.grant, otherToken)).status === 200);
    const foreignEntry = (await readRow(writerKv, foreign.sessionId, otherParticipant.state.instanceId))!;
    await writerKv.update(core.sessionLedgerKeyAt(otherParticipant.state.instanceId, foreign.sessionId), JSON.stringify({ ...foreignEntry.row, holder: { principal: `${owner}.cli`, lifecycleUid: ownerUid } }), foreignEntry.entry.revision);
    const own = await liveRow(participant, `${owner}.cli`, ownerUid);
    check("C3 control: the same owner redeems a row served by its own hosted Manager", (await redeem(own.grant)).status === 200);
    const rewritten = await redeem(foreign.grant);
    measurement("C3 a holder rewrite onto a row served by another owner's hosted Manager is refused at redemption", rewritten.status !== 200 && rewritten.body.token === undefined);

    // C5: a rewritten holder on a live row evicts the connection; the receipt is not dropped over a live socket
    const liveGrant = await attachGrant();
    const liveExchange = await redeem(liveGrant);
    check("C5 positive control: the legitimate holder redeems the live session", liveExchange.status === 200);
    liveNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ bearer: liveExchange.body.token, sentinelCreds: a.sentinelCreds, tls: false }), reconnect: false });
    let liveReady = false;
    liveTransport = meshSessionTransport(liveNc, liveGrant); liveTransport.onReady(() => { liveReady = true; });
    check("C5 positive control: the session connection completes the terminal handshake", await until(() => liveReady));
    const liveEntry = (await readRow(writerKv, liveGrant.sessionId, liveGrant.serving.instanceId))!;
    await writerKv.update(core.sessionLedgerKeyAt(liveGrant.serving.instanceId, liveGrant.sessionId), JSON.stringify({ ...liveEntry.row, holder: { principal: `${otherOwner}.cli`, lifecycleUid: otherUid } }), liveEntry.entry.revision);
    const evictedAfterRewrite = await until(() => liveNc!.isClosed());
    measurement("C5 the session-connection sweep evicts the connection once the live row's holder is rewritten", evictedAfterRewrite);

    // C6: the ledger credential is pinned to the instance it serves, so the BROKER refuses a write to
    // another Manager's session row. `sessionKv` is a real minted `session-ledger` credential for the
    // participant, and the two Managers are already proved distinct above.
    const crossKey = core.sessionLedgerKeyAt(otherParticipant.state.instanceId, core.mintSessionId());
    const ownKey = core.sessionLedgerKeyAt(participant.state.instanceId, core.mintSessionId());
    const createAt = async (key: string) => { try { await sessionKv.create(key, JSON.stringify(claimedRow.row)); return "written"; } catch (e) { return (e as Error).message; } };
    const ownResult = await createAt(ownKey);
    check("C6 positive control: the ledger credential writes a row under its OWN serving instance", ownResult === "written");
    const crossResult = await createAt(crossKey);
    measurement("C6 the same credential cannot create a row under another Manager's serving instance",
      crossResult !== "written" && /[Pp]ermission/.test(crossResult));
    // The dated compatibility row (AGTEC-9287): a Manager of an earlier release writes the bare key
    // and this auth service answers its registration too, so the same credential must still reach it.
    // Without this the auth update alone would stop every older Manager creating a session.
    const bareResult = await createAt(core.sessionLedgerKey(core.mintSessionId()));
    measurement("C6 the same credential still creates a row at the bare key an earlier release writes",
      bareResult === "written");

    // C1 (a host-local Manager row rewritten to name another owner) is not expressible here: the hosted
    // composition passes no local Manager (service-host.ts startAuthService), so no host-local gate can be a
    // candidate. It needs the CLI composition and lives in its own suite.

    console.log(`session ledger isolation: ${passed} passed, ${failed} failed`); emitSentinel({ passed, failed });
    if (failed) process.exitCode = 1;
  } finally {
    const teardown = async (name: string, step: () => unknown) => { try { await step(); } catch (e) { process.exitCode = 1; console.error(`teardown ${name} failed: ${e instanceof Error ? e.message : String(e)}`); } };
    await teardown("session transport", () => liveTransport?.close());
    await teardown("session connection", () => liveNc?.close());
    await teardown("ledger connection", () => ledgerConn?.close());
    await teardown("row writer", () => rowWriter?.close());
    await teardown("caller connection", () => caller?.close());
    await teardown("other participant Manager", () => otherParticipant?.manager.stop({ withAgents: true }));
    await teardown("participant Manager", () => participant?.manager.stop({ withAgents: true }));
    await teardown("control Manager", () => control?.manager.stop());
    await teardown("auth service", () => service?.close());
    await teardown("delivery service", () => delivery?.close());
    await teardown("fixture broker", () => fx.close());
    await teardown("IdP", () => new Promise<void>((r) => idp.close(() => r())));
    if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome;
  }
}
