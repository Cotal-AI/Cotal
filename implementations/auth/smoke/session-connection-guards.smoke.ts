import "./_session-build-freshness.js";
import { createHmac, randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { Kvm } from "@nats-io/kv";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator, tokenAuthenticator } from "@nats-io/transport-node";
import { emitSentinel, killAndAwaitExit } from "@cotal-ai/smoke-kit";
import { EP_AUTH_MARKER_TTL_MS, epAuthBucket, sessionsBucket, sessionLedgerKey, mintSessionId, mintLifecycleUid, mintCreds, newIdentity, setupSpaceStreams, standaloneConnectOpts } from "@cotal-ai/core";
import { recordSessionConnection, reconcileSessionConnections } from "../src/session-connections.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { makeDeliveryAdminEvictor } from "../src/barrier-evict.js";
import { startAuthService } from "../src/service-host.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { startDeliveryService } from "../../delivery/src/index.js";
import { executeEviction } from "../../delivery/src/evict-exec.js";
import { authDir, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import * as core from "@cotal-ai/core";
import type { NativeIssuance } from "../src/native-issuance.js";
import { listConnectionRecords, recordConnection } from "../src/connection-records.js";
import { bindNativeServiceName } from "../src/native-service-name.js";
import { acquirePlaneClaim } from "../src/plane-claim.js";
import { openServiceCustodyHost, runServiceBootstrap, sealServiceBootstrapIntent } from "../src/service-custody.js";
import type { ValidatedUserToken } from "../src/token.js";
import { deriveOwnerForIdpSubject } from "../src/derive.js";
import { grantManagedActor, newActorToken } from "../src/ledger.js";
import { makeLedgerScannerOverConnection } from "../src/ledger-scanner.js";
import { openLifecycleRegistry, registryStores } from "../src/lifecycle-registry.js";
import { cutPluginChannelConnections } from "../src/plugin-channel-cut.js";
import { loadOwnerSecret } from "../src/store.js";

let passed = 0, failed = 0;
const check = (name: string, ok: boolean) => { if (ok) { passed++; console.log(`PASS ${name}`); } else { failed++; console.error(`FAIL ${name}`); } };
const fx = await startHostedAuthFixture("sessionguards", 1), a = fx.accounts[0]!;
const dataAccount = { pub: a.auth.account.pub, signingSeed: a.auth.account.signingSeed! };
const admin = await openAuthorityClient({ server: fx.servers, space: a.space, dataAccount, label: `guards:${a.space}`,
  grants: (id) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
let delivery: Awaited<ReturnType<typeof startDeliveryService>> | undefined;
const sockets: Awaited<ReturnType<typeof connect>>[] = [];
try {
  await setupSpaceStreams({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  const composition = { injected: true as const };
  await a.store.put(deliveryCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "delivery"));
  await a.store.put(membershipRwCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "membership-rw"));
  await a.store.put(membershipObserverCredsKey(a.space, composition), await core.mintMembershipObserverCreds(a.auth, newIdentity()));
  await a.store.put(connectionEvictorCredsKey(a.space, composition), await core.mintConnectionEvictorCreds(a.auth, newIdentity()));
  delivery = await startDeliveryService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
  const kv = await new Kvm(admin.nc).open(epAuthBucket(a.space));
  const sessions = await new Kvm(admin.nc).open(sessionsBucket(a.space));
  const jsm = await jetstreamManager(admin.nc);
  const authority = { jsm, space: a.space, secret: dataAccount.signingSeed };
  const evict = makeDeliveryAdminEvictor({ server: fx.servers, space: a.space, dataAccount, log: () => {} });
  const logs: string[] = [];
  const retryLogged = new Set<string>();
  const sweep = (overrides: Partial<Parameters<typeof reconcileSessionConnections>[0]> = {}) => reconcileSessionConnections({ ...authority, kv, seq: 1, maxRows: 256, releaseWindowMs: -1, signal: new AbortController().signal, evict, retryLogged, log: (s) => logs.push(s), ...overrides });
  const session = async () => {
    const identity = newIdentity(), sessionId = mintSessionId(), uid = mintLifecycleUid();
    const owner = core.DEV_OWNER, actor = `fixture_${passed}_${sockets.length}`;
    const principal = `${owner}.${actor}`;
    const nc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: await mintCreds(a.auth, identity, "agent", { principal: { owner, actor }, lifecycleUid: uid }), tls: false }), reconnect: false });
    sockets.push(nc);
    const row = { sessionId, holder: { principal, lifecycleUid: uid }, state: "active", exp: Date.now() + 60_000 };
    await sessions.create(sessionLedgerKey(sessionId), JSON.stringify(row));
    const issuance = { userNkey: identity.id, token: { owner, act: { actor, lifecycleUid: uid, view: "session-caller", session: { sessionId } } }, connection: { serverId: nc.info!.server_id!, cid: nc.info!.client_id! } } as NativeIssuance;
    return { nc, row, issuance, key: `sessionconn.${identity.id}`, end: async () => { await sessions.put(sessionLedgerKey(sessionId), JSON.stringify({ ...row, state: "closed" })); } };
  };
  const victim = await session();
  await victim.nc.flush();
  check("G1 live victim answers broker PING before forged evidence", !victim.nc.isClosed());
  const forgedVictimKey = `sessionconn.${newIdentity().id}`;
  await kv.create(forgedVictimKey, JSON.stringify({ sessionId: mintSessionId(), principal: victim.row.holder.principal, lifecycleUid: victim.row.holder.lifecycleUid, connection: victim.issuance.connection, releaseAfter: Date.now() }));
  await sweep();
  try { await victim.nc.flush(); } catch { /* The named cell reports an evicted victim. */ }
  check("G2 a row naming another principal's connection evicts nothing", !victim.nc.isClosed());
  await kv.purge(forgedVictimKey);
  const macControl = await session();
  await recordSessionConnection(kv, macControl.issuance, authority);
  const macReceipt = (await kv.get(macControl.key))!.json<any>();
  const receiptRow = macReceipt.row ?? { sessionId: macControl.row.sessionId, principal: macControl.row.holder.principal, lifecycleUid: macControl.row.holder.lifecycleUid, connection: macControl.issuance.connection, releaseAfter: Date.now(), sessionRevision: 1 };
  const signedControl = { v: 1, row: receiptRow, mac: createHmac("sha256", authority.secret).update(JSON.stringify(["cotal-session-connection-v1", a.space, macControl.key, receiptRow])).digest("base64url") };
  const macRow = { ...receiptRow, sessionId: mintSessionId() };
  const macFor = (space: string, key: string, row: unknown, secret = authority.secret) => createHmac("sha256", secret).update(JSON.stringify(["cotal-session-connection-v1", space, key, row])).digest("base64url");
  const macCases = [
    { name: "M1 well-formed garbage MAC cannot evict live control for nonexistent session", key: `sessionconn.${newIdentity().id}`, value: { v: 1, row: macRow, mac: Buffer.alloc(32, 7).toString("base64url") } },
    { name: "M2 signed receipt copied to another key is refused", key: `sessionconn.${newIdentity().id}`, value: signedControl },
    { name: "M3 receipt signed for another space is refused", key: `sessionconn.${newIdentity().id}`, value: undefined as any },
    { name: "M4 receipt signed under another secret is refused", key: `sessionconn.${newIdentity().id}`, value: undefined as any },
  ];
  macCases[2]!.value = { v: 1, row: macRow, mac: macFor(`${a.space}-other`, macCases[2]!.key, macRow) };
  macCases[3]!.value = { v: 1, row: macRow, mac: macFor(a.space, macCases[3]!.key, macRow, "different-auth-host-secret") };
  for (const entry of macCases) {
    await kv.create(entry.key, JSON.stringify(entry.value));
    let rejected = false;
    try { await sweep(); } catch { rejected = true; }
    try { await macControl.nc.flush(); } catch { /* The named cell records loss of the control. */ }
    check(entry.name, !rejected && !macControl.nc.isClosed() && (await kv.get(entry.key))?.operation === "PURGE");
    if ((await kv.get(entry.key))?.operation === "PUT") await kv.purge(entry.key);
  }
  const authenticatedControlKey = `sessionconn.${newIdentity().id}`;
  await kv.create(authenticatedControlKey, JSON.stringify({ v: 1, row: macRow, mac: macFor(a.space, authenticatedControlKey, macRow) }));
  let authenticatedControlFailed = false;
  try { await sweep(); } catch { authenticatedControlFailed = true; }
  await wait(100);
  check("M0 identical missing-session row with correct MAC selects the control connection", !authenticatedControlFailed && macControl.nc.isClosed() && (await kv.get(authenticatedControlKey))?.operation === "PURGE");
  if ((await kv.get(authenticatedControlKey))?.operation === "PUT") await kv.purge(authenticatedControlKey);
  const revision = await session();
  await recordSessionConnection(kv, revision.issuance, authority);
  const revisionReceipt = (await kv.get(revision.key))!.json<any>();
  const revisionRow = { ...(revisionReceipt.row ?? { sessionId: revision.row.sessionId, principal: revision.row.holder.principal, lifecycleUid: revision.row.holder.lifecycleUid, connection: revision.issuance.connection, releaseAfter: Date.now() }), sessionRevision: 1_000_000 };
  await kv.put(revision.key, JSON.stringify({ v: 1, row: revisionRow, mac: macFor(a.space, revision.key, revisionRow) }));
  await revision.end();
  const revisionRetryLogged = new Set<string>();
  const revisionRetries = new Map<string, { nextAt: number; delayMs: number }>();
  for (let i = 0; i < 1024; i++) { revisionRetryLogged.add(`old-${i}`); revisionRetries.set(`old-${i}`, { nextAt: 0, delayMs: 1000 }); }
  let revisionTransient = 0;
  try { await sweep({ transient: () => revisionTransient++, retryLogged: revisionRetryLogged, retries: revisionRetries }); } catch { revisionTransient++; }
  const revisionWarnings = logs.filter((line) => line.includes("precedes authenticated receipt revision"));
  await sweep({ retryLogged: revisionRetryLogged, retries: revisionRetries });
  check("L1 revision lag logs both sequence numbers once and bounds retained key state", revisionWarnings.length === 1 && /revision \d+ precedes authenticated receipt revision 1000000/.test(revisionWarnings[0]!) && logs.filter((line) => line.includes("precedes authenticated receipt revision")).length === 1 && revisionRetryLogged.size <= 1024 && revisionRetries.size <= 1024);
  check("M8 session authority older than authenticated observed revision cannot evict", !revision.nc.isClosed() && (await kv.get(revision.key))?.operation === "PUT" && revisionTransient > 0);
  await kv.purge(revision.key);
  const absent = await session();
  await sessions.purge(sessionLedgerKey(absent.row.sessionId));
  absent.issuance.token.act.session!.sessionId = mintSessionId();
  let missingRefused = false;
  try { await recordSessionConnection(kv, absent.issuance, authority); } catch { missingRefused = true; }
  check("G3 a never-observed missing session cannot obtain eviction evidence", missingRefused && (await kv.get(absent.key)) === null && !absent.nc.isClosed());
  await kv.purge(absent.key);
  const real = await session();
  await recordSessionConnection(kv, real.issuance, authority);
  const signed = (await kv.get(real.key))!.json<any>();
  check("G4 honest receipt authenticates a real session revision", signed.v === 1 && typeof signed.mac === "string" && signed.row?.sessionRevision > 0);
  const forgedKey = `sessionconn.${newIdentity().id}`;
  await kv.create(forgedKey, JSON.stringify({ ...signed, row: { ...signed.row, principal: victim.row.holder.principal, connection: victim.issuance.connection } }));
  const malformedKey = `sessionconn.${newIdentity().id}`, invalidIdKey = `sessionconn.${newIdentity().id}`;
  await kv.create(malformedKey, "not-json");
  await kv.create(invalidIdKey, JSON.stringify({ ...signed, row: { ...signed.row, sessionId: "invalid.id" } }));
  await real.end();
  let poisoned = false;
  try { await sweep(); } catch { poisoned = true; }
  await wait(100);
  check("G5 malformed and tampered rows do not block the honest ended connection", !poisoned && real.nc.isClosed() && !victim.nc.isClosed());
  const count = logs.length;
  const quarantined = await Promise.all([forgedKey, malformedKey, invalidIdKey].map(async (key) => (await kv.get(key))?.operation === "PURGE"));
  let repeatedBad = false;
  try { await sweep(); } catch { repeatedBad = true; }
  check("G6 reconciler quarantines every bad receipt and logs each only once", !repeatedBad && quarantined.every(Boolean) && count >= 3 && logs.length === count);
  for (const key of [forgedKey, malformedKey, invalidIdKey]) if ((await kv.get(key))?.operation === "PUT") await kv.purge(key);
  const marker = await kv.get(real.key);
  check("G7 verified eviction leaves a bounded purge marker", marker?.operation === "PURGE");
  const purgeMessage = await jsm.streams.getMessage(`KV_${epAuthBucket(a.space)}`, { last_by_subj: `$KV.${epAuthBucket(a.space)}.${real.key}` });
  check("G8 marker TTL is the established auth marker retention", purgeMessage?.header?.get("Nats-TTL") === `${EP_AUTH_MARKER_TTL_MS / 1000}s`);
  const retry = await session();
  await recordSessionConnection(kv, retry.issuance, authority); await retry.end();
  let transient = 0;
  try { await sweep({ evict: async (principal) => ({ principal, kicked: 0, remaining: 1, verifiedGone: false, scanComplete: false, note: "fixture transient" }), transient: () => transient++ }); } catch { transient++; }
  check("G9 failed eviction retains evidence and live socket", (await kv.get(retry.key))?.operation === "PUT" && !retry.nc.isClosed() && transient > 0);
  await sweep(); await wait(100);
  check("G10 retry after failed eviction closes the honest socket", retry.nc.isClosed());
  const lateRelease = await session();
  await recordSessionConnection(kv, lateRelease.issuance, authority); await lateRelease.end();
  const releaseWindowMs = 1500;
  await sweep({ releaseWindowMs, evict: async (principal, connections) => {
    const result = await evict(principal, connections);
    if (principal === lateRelease.row.holder.principal) await wait(releaseWindowMs);
    return result;
  } });
  check("verification begun inside the release window retains the receipt", (await kv.get(lateRelease.key))?.operation === "PUT");
  await sweep({ releaseWindowMs });
  check("verification begun after the release window removes the receipt", (await kv.get(lateRelease.key))?.operation === "PURGE");
  const missing = await session();
  await recordSessionConnection(kv, missing.issuance, authority);
  await jsm.streams.purge(`KV_${sessionsBucket(a.space)}`, { filter: `$KV.${sessionsBucket(a.space)}.${sessionLedgerKey(missing.row.sessionId)}` });
  await sweep(); await wait(100);
  check("G11 a missing session with authenticated prior issuance evicts", missing.nc.isClosed());
  const legacy = await session();
  await recordSessionConnection(kv, legacy.issuance, authority); await legacy.end();
  await delivery.close(); delivery = undefined;
  const releasedDelivery = process.env.COTAL_SMOKE_RELEASED_DELIVERY;
  if (releasedDelivery !== undefined) {
    const root = a.stateDir;
    const store = workspaceSecretStore(root);
    saveSpaceAuth(authDir(root), a.auth);
    const keys = [deliveryCredsKey, membershipRwCredsKey, membershipObserverCredsKey, connectionEvictorCredsKey];
    for (const key of keys) await store.put(key(a.space, { injected: false, root }), (await a.store.get(key(a.space, composition)))!);
    const daemonEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(daemonEnv)) if (key.startsWith("COTAL_")) delete daemonEnv[key];
    Object.assign(daemonEnv, { COTAL_HOME: root, COTAL_TELEMETRY: "off", COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" });
    const daemon = spawn(releasedDelivery, ["deliver", "--space", a.space, "--root", root, "--server", fx.servers], { cwd: root, env: daemonEnv, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    for (const stream of [daemon.stdout, daemon.stderr]) stream.on("data", (data: Buffer) => { output = (output + data.toString()).slice(-8192); });
    let spawnError: Error | undefined;
    daemon.on("error", (error) => { spawnError = error; });
    try {
      const deadline = Date.now() + 15_000;
      while (!output.includes("delivery daemon up") && daemon.exitCode === null && !spawnError && Date.now() < deadline) await wait(50);
      if (!output.includes("delivery daemon up")) throw new Error(`released delivery failed to start: ${spawnError ?? output}`);
      const result = await evict(legacy.row.holder.principal, [legacy.issuance.connection!]);
      console.log(`OBSERVED released delivery targeted reply: ${result.note}`);
      check("released delivery cannot confirm a targeted eviction and leaves the connection open",
        !result.verifiedGone && /not supported on the delivery admin service/.test(result.note ?? "") && !legacy.nc.isClosed());
      await sweep();
      check("released delivery leaves the ended connection receipt for retry", (await kv.get(legacy.key))?.operation === "PUT");
    } finally { await killAndAwaitExit(daemon); }
  } else console.log("SKIP released delivery compatibility: set COTAL_SMOKE_RELEASED_DELIVERY to a released Cotal binary");
  const legacyResponder = new core.CotalEndpoint({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "delivery"), card: { name: "legacy-fixture", kind: "endpoint" }, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false });
  await legacyResponder.start();
  let useHook = false;
  const { deliveryPlane: adminHandler } = legacyResponder as unknown as { deliveryPlane: {
    plane3: { evictPrincipal?: (principal: string, connections?: core.KickTarget[]) => Promise<unknown> };
    handleDeliveryAdmin: (request: core.ControlRequest) => Promise<core.ControlReply>;
  } };
  let ignoredHookCalled = false;
  adminHandler.plane3 = { evictPrincipal: async (principal) => { ignoredHookCalled = true; return { principal, kicked: 0, remaining: 0, verifiedGone: true, scanComplete: true }; } };
  const refusal = "eviction executor unavailable; restart the delivery service";
  const legacyReplies = legacyResponder.serveControl(core.CONTROL_DELIVERY_ADMIN, (request) => useHook ? adminHandler.handleDeliveryAdmin(request) : { ok: false, error: refusal });
  let adminCaller: core.CotalEndpoint | undefined;
  try {
    const principal = legacy.row.holder.principal;
    const coordinates = [legacy.issuance.connection!];
    const diagnostics: string[] = [];
    const reportEviction = makeDeliveryAdminEvictor({ server: fx.servers, space: a.space, dataAccount, log: (line) => diagnostics.push(line) });
    const principalRefusal = await reportEviction(principal);
    const targetedRefusal = await reportEviction(principal, coordinates);
    console.log(JSON.stringify({ principalRefusal: principalRefusal.note, targetedRefusal: targetedRefusal.note }));
    check("G12 the targeted caller preserves and logs the same daemon refusal as the principal caller",
      !principalRefusal.verifiedGone && !targetedRefusal.verifiedGone && principalRefusal.note === targetedRefusal.note &&
      diagnostics.length === 2 && diagnostics.every((line) => line.includes(refusal)));
    try { await sweep(); } catch { /* The legacy refusal must retain the receipt. */ }
    check("G13 older delivery refusal retains record and evicts nothing", (await kv.get(legacy.key))?.operation === "PUT" && !legacy.nc.isClosed());
    useHook = true;
    adminCaller = new core.CotalEndpoint({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "supervisor"), card: { name: "exact-hook-fixture", kind: "endpoint" }, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false });
    await adminCaller.start();
    const args = { principal: legacy.row.holder.principal, connections: coordinates };
    const request = (args: Record<string, unknown>, op = "evictSessionConnections") => adminCaller!.requestDeliveryAdmin(op, args);
    const ordinary = await request({ principal: args.principal }, "evictPrincipal");
    check("H0 the one-argument executor still serves principal eviction", ordinary.ok && ignoredHookCalled);
    ignoredHookCalled = false;
    const ignored = await request(args);
    check("H1 a hook ignoring the exact filter is refused before execution", !ignored.ok && !ignoredHookCalled && ignored.error?.includes("accept the exact connection filter as its second argument") === true);
    adminHandler.plane3.evictPrincipal = async (principal, _connections) => ({ principal, kicked: 0, remaining: 0, verifiedGone: true, scanComplete: true });
    const noEcho = await request(args);
    check("H3 core refuses an executor result without its own filter echo", !noEcho.ok && noEcho.error?.includes("return the exact filter in its connections result") === true);
    adminHandler.plane3 = {};
    const noExecutor = await request(args);
    check("H4 a missing executor names a compatible delivery daemon as the remedy", !noExecutor.ok && noExecutor.error?.includes("install and restart a delivery daemon that supports targeted session eviction") === true);
    let calls = 0;
    adminHandler.plane3.evictPrincipal = async (principal, connections) => {
      calls++;
      return { principal, kicked: 0, remaining: 0, verifiedGone: true, scanComplete: true, connections: connections?.map(({ cid, serverId }) => ({ cid, serverId })) };
    };
    const missingFilter = await request({ principal: args.principal });
    check("H5 a missing filter is refused before execution", !missingFilter.ok && missingFilter.error?.includes("send connections with the exact broker serverId and cid") === true && calls === 0);
    const missingPrincipal = await request({ connections: coordinates });
    check("H6 a missing principal is refused before execution", !missingPrincipal.ok && missingPrincipal.error?.includes("set principal to the session holder's owner.actor") === true && calls === 0);
    const badFilter = await request({ ...args, connections: [{ ...coordinates[0], cid: 0 }] });
    check("H7 an invalid filter is refused before execution", !badFilter.ok && badFilter.error?.includes("send 1 to 256 exact serverId and positive cid pairs") === true && calls === 0);
    const acknowledged = await request(args);
    check("H2 an installed executor accepting and returning the corrected filter is accepted", acknowledged.ok && calls === 1);
    const reordered = await reportEviction(principal, coordinates);
    check("H8 the auth caller accepts an exact echo with fields in a different order", reordered.verifiedGone && calls === 2);
  } finally { await adminCaller?.stop(); legacyReplies.unsubscribe(); await legacyResponder.stop(); }
  const stalled = await session(), followingStall = await session();
  for (const target of [stalled, followingStall]) {
    await recordSessionConnection(kv, target.issuance, authority);
    await target.end();
  }
  const timingResponder = new core.CotalEndpoint({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "delivery"), card: { name: "timing-fixture", kind: "endpoint" }, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false });
  timingResponder.on("error", (error) => console.error(error));
  await timingResponder.start();
  let stalledAt: number | undefined, followingAt: number | undefined;
  let timingLease: number | undefined;
  let releaseStalled!: () => void;
  const stalledReply = new Promise<void>((resolve) => { releaseStalled = resolve; });
  try {
    timingLease = await timingResponder.acquireDeliveryLease(0);
    await timingResponder.startPlane3(() => [], { evictPrincipal: async (principal, connections) => {
      if (principal === stalled.row.holder.principal) {
        stalledAt = performance.now();
        await stalledReply;
      }
      if (principal === followingStall.row.holder.principal) {
        followingAt = performance.now();
        return executeEviction(fx.servers, { root: a.stateDir, tls: false, source: { secrets: a.store, injected: true, space: a.space }, expectedAccount: a.accountPublicKey }, principal, undefined, connections);
      }
      return { principal, connections, kicked: 0, remaining: 1, verifiedGone: false, scanComplete: false };
    } });
    timingLease = await timingResponder.markDeliveryLeaseReady(0, timingLease);
    await sweep();
    const gap = stalledAt === undefined || followingAt === undefined ? Infinity : Math.round(followingAt - stalledAt);
    console.log(`OBSERVED targeted requests arrived ${gap} ms apart while the first reply was withheld`);
    check("a stalled targeted reply does not block the following receipt", gap < 5000);
    check("the healthy neighbor disconnects while unverified evidence is retained",
      followingStall.nc.isClosed() && (await kv.get(followingStall.key))?.operation === "PURGE" && (await kv.get(stalled.key))?.operation === "PUT");
  } finally {
    releaseStalled();
    try { await timingResponder.releaseDeliveryLease(0, timingLease); } finally { await timingResponder.stop(); }
  }
  delivery = await startDeliveryService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
  await sweep(); await wait(100);
  check("G14 supported delivery retry evicts the ended legacy-held connection", legacy.nc.isClosed());
  const mismatch = await session(), bystander = await session();
  await recordSessionConnection(kv, mismatch.issuance, authority);
  await sessions.put(sessionLedgerKey(mismatch.row.sessionId), JSON.stringify({ ...mismatch.row, holder: bystander.row.holder }));
  const following = await session();
  await recordSessionConnection(kv, following.issuance, authority); await following.end();
  let mismatchThrew = false;
  // An eviction that has not verified the socket gone keeps the receipt.
  try {
    await sweep({ evict: async (principal, connections) => principal === mismatch.row.holder.principal
      ? { principal, connections, kicked: 0, remaining: 1, verifiedGone: false, scanComplete: false } : evict(principal, connections) });
  } catch { mismatchThrew = true; }
  const keptWhileLive = (await kv.get(mismatch.key))?.operation === "PUT" && !mismatch.nc.isClosed();
  try { await sweep(); } catch { mismatchThrew = true; }
  await wait(100);
  check("G17 a holder mismatch evicts the recorded connection and keeps its receipt until the eviction is verified",
    !mismatchThrew && keptWhileLive && mismatch.nc.isClosed() && (await kv.get(mismatch.key))?.operation === "PURGE");
  check("G17 the holder the rewritten row names keeps its connection and the following honest session still evicts", !bystander.nc.isClosed() && following.nc.isClosed());
  const invalidKey = `sessionconn.${newIdentity().id}`;
  const invalidRow = { ...signed.row, sessionId: "invalid.id" };
  const invalidMac = createHmac("sha256", authority.secret).update(JSON.stringify(["cotal-session-connection-v1", a.space, invalidKey, invalidRow])).digest("base64url");
  await kv.create(invalidKey, JSON.stringify({ v: 1, row: invalidRow, mac: invalidMac }));
  let invalidThrew = false;
  try { await sweep(); } catch { invalidThrew = true; }
  check("G18 invalid session identifiers are quarantined without stopping the pass", !invalidThrew && (await kv.get(invalidKey))?.operation === "PURGE");
  await kv.purge(invalidKey);
  const unreadable = await session();
  await recordSessionConnection(kv, unreadable.issuance, authority);
  const unreadableReceipt = (await kv.get(unreadable.key))!.json<any>();
  const unreadableRow = unreadableReceipt.row ?? { sessionId: unreadable.row.sessionId, principal: unreadable.row.holder.principal, lifecycleUid: unreadable.row.holder.lifecycleUid, connection: unreadable.issuance.connection, releaseAfter: Date.now(), sessionRevision: 1 };
  await kv.put(unreadable.key, JSON.stringify({ v: 1, row: unreadableRow, mac: macFor(a.space, unreadable.key, unreadableRow) }));
  await sessions.put(sessionLedgerKey(unreadable.row.sessionId), "not-json");
  let retryCount = 0;
  try { await sweep({ transient: () => retryCount++ }); } catch { retryCount++; }
  const warnings = logs.filter((line) => line.includes("unreadable")).length;
  try { await sweep({ transient: () => retryCount++ }); } catch { retryCount++; }
  check("M5 unreadable session authority retains authenticated evidence without eviction", (await kv.get(unreadable.key))?.operation === "PUT" && !unreadable.nc.isClosed() && retryCount >= 2);
  check("M6 repeated unreadable session authority logs once", warnings === 1 && logs.filter((line) => line.includes("unreadable")).length === 1);
  await unreadable.end();
  let recoveryFailed = false;
  try { await sweep(); } catch { recoveryFailed = true; }
  await wait(100);
  check("M7 restored terminal authority retries retained receipt and evicts", !recoveryFailed && unreadable.nc.isClosed());
  if ((await kv.get(unreadable.key))?.operation === "PUT") await kv.purge(unreadable.key);
  const permanentlyUnreadable = await session();
  await recordSessionConnection(kv, permanentlyUnreadable.issuance, authority);
  await sessions.put(sessionLedgerKey(permanentlyUnreadable.row.sessionId), "not-json");
  let timingHost: Awaited<ReturnType<typeof startAuthService>> | undefined;
  try {
    timingHost = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
    await wait(10_000);
    const healthyNeighbor = await session();
    await recordSessionConnection(kv, healthyNeighbor.issuance, authority);
    const neighborEndedAt = performance.now();
    await healthyNeighbor.end();
    while (!healthyNeighbor.nc.isClosed() && performance.now() - neighborEndedAt < 4500) await wait(25);
    check("T1 permanently unreadable receipt does not slow a healthy ended neighbor", healthyNeighbor.nc.isClosed() && performance.now() - neighborEndedAt < 4500 && !permanentlyUnreadable.nc.isClosed() && (await kv.get(permanentlyUnreadable.key))?.operation === "PUT");
  } finally { await timingHost?.close(); }
  await kv.purge(permanentlyUnreadable.key);
  const outagePrototype = Object.getPrototypeOf(jsm.streams) as { getMessage: typeof jsm.streams.getMessage };
  const outageRead = outagePrototype.getMessage;
  const failureTimes: number[] = [];
  let failingPasses = true, recoveredPass = false;
  const consoleError = console.error;
  let outageLogCount = 0;
  console.error = (...args: unknown[]) => {
    if (args.some((arg) => String(arg).includes("session connection eviction failed"))) outageLogCount++;
    consoleError(...args);
  };
  outagePrototype.getMessage = async function (stream, query) {
    if ((query as { next_by_subj?: string }).next_by_subj?.includes(".sessionconn.")) {
      if (failingPasses) { failureTimes.push(performance.now()); throw new Error("fixture whole session stream read unavailable"); }
      const result = await outageRead.call(this, stream, query);
      recoveredPass = true;
      return result;
    }
    return outageRead.call(this, stream, query);
  };
  let outageHost: Awaited<ReturnType<typeof startAuthService>> | undefined;
  try {
    outageHost = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
    const failureDeadline = performance.now() + 12_000;
    while (failureTimes.length < 3 && performance.now() < failureDeadline) await wait(25);
    check("O1 whole-pass stream failures back off and log one outage line", failureTimes.length >= 3 && failureTimes[1]! - failureTimes[0]! >= 1800 && failureTimes[2]! - failureTimes[1]! >= 3800 && outageLogCount === 1);
    failingPasses = false;
    const recoverDeadline = performance.now() + 10_000;
    while (!recoveredPass && performance.now() < recoverDeadline) await wait(25);
    check("O2 whole-pass stream recovery completes", recoveredPass);
    const recoveredNeighbor = await session();
    await recordSessionConnection(kv, recoveredNeighbor.issuance, authority);
    const recoveredEnd = performance.now();
    await recoveredNeighbor.end();
    while (!recoveredNeighbor.nc.isClosed() && performance.now() - recoveredEnd < 4500) await wait(25);
    check("O3 completed recovery resets healthy ended-session cadence", recoveredNeighbor.nc.isClosed() && performance.now() - recoveredEnd < 4500 && outageLogCount === 1);
  } finally { failingPasses = false; outagePrototype.getMessage = outageRead; console.error = consoleError; await outageHost?.close(); }
  const streamsPrototype = Object.getPrototypeOf(jsm.streams) as { getMessage: typeof jsm.streams.getMessage };
  const getMessage = streamsPrototype.getMessage;
  let entered = false, release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  streamsPrototype.getMessage = async function (stream, query) {
    const result = await getMessage.call(this, stream, query);
    if ((query as { next_by_subj?: string }).next_by_subj?.includes(".sessionconn.")) { entered = true; await gate; }
    return result;
  };
  const abort = AbortController.prototype.abort;
  let sessionAborted = false, aborted!: () => void;
  const abortObserved = new Promise<void>((resolve) => { aborted = resolve; });
  AbortController.prototype.abort = function (reason?: unknown) {
    if (reason instanceof Error && reason.message === "auth session sweep stopped") { sessionAborted = true; aborted(); }
    return abort.call(this, reason);
  };
  let host: Awaited<ReturnType<typeof startAuthService>> | undefined;
  try {
    host = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
    for (let i = 0; i < 150 && !entered; i++) await wait(20);
    check("G15 session sweep enters a real broker pass before shutdown", entered);
    let closed = false;
    const closing = host.close().then(() => { closed = true; });
    const boundary = await Promise.race([abortObserved.then(() => "aborted"), closing.then(() => "closed"), wait(5000).then(() => "timeout")]);
    if (boundary === "aborted") await wait(3000);
    const awaited = boundary === "aborted" && sessionAborted && !closed;
    release();
    await closing;
    check("G16 auth close reaches session abort and awaits that held pass", awaited && closed);
  } finally { release?.(); streamsPrototype.getMessage = getMessage; AbortController.prototype.abort = abort; await host?.close(); }
  // The plugin channel cut, on connections the auth service's callout admits and records.
  const cutHost = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, connectLimits: { actorPerMinute: 2000, ownerPerMinute: 4000 } });
  try {
    type Socket = Awaited<ReturnType<typeof connect>>;
    const enc = (s: string) => new TextEncoder().encode(s);
    const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, "https://idp.invalid", "cut-human");
    const seat = async (actor: string) => {
      const { actorToken, tokenHash } = newActorToken();
      grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, owner, actor, scope: [], allowSubscribe: ["general"], allowPublish: ["general"], tokenHash, lifecycleUid: mintLifecycleUid() });
      const res = await fetch(`${cutHost.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${cutHost.cap}` }, body: JSON.stringify({ owner, actor, actorToken }) });
      const { token } = await res.json() as { token?: string };
      if (!token) throw new Error(`cut cells: the exchange for ${actor} answered ${res.status}`);
      const dial = async () => {
        const nonce = `ibx${randomUUID().replace(/-/g, "")}`;
        const nc = await connect({ servers: fx.servers, authenticator: [credsAuthenticator(enc(a.sentinelCreds)), tokenAuthenticator(token)], name: nonce, inboxPrefix: `_INBOX_${nonce}`, reconnect: false, timeout: 15_000 });
        sockets.push(nc);
        return nc;
      };
      return { principal: `${owner}.${actor}`, dial };
    };
    const pairOf = (nc: Socket): core.KickTarget => ({ serverId: nc.info!.server_id!, cid: nc.info!.client_id! });
    const recorded = async () => { let n = 0; for await (const _ of await kv.keys("conn.>")) n++; return n; };
    const gone = async (...ncs: Socket[]) => {
      const deadline = performance.now() + 5_000;
      while (ncs.some((nc) => !nc.isClosed()) && performance.now() < deadline) await wait(25);
      return ncs.every((nc) => nc.isClosed());
    };
    const works = async (nc: Socket) => { try { await nc.flush(); return !nc.isClosed(); } catch { return false; } };
    const observer = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(await core.mintMembershipObserverCreds(a.auth, newIdentity()))), inboxPrefix: core.MEMBERSHIP_INBOX_PREFIX, reconnect: false });
    sockets.push(observer);
    const planeNames = ["auth-mint", "auth-barrier", "auth-reader", "auth-scan", "records-scan", "remote-manager-issuer"].map((role) => `cotal:${role}:${a.space}`);
    const planeConnections = async () => {
      const reply = await observer.request(core.connzRequestSubject(a.accountPublicKey), enc(JSON.stringify({ auth: true, limit: 1024 })), { timeout: 3000 });
      const listed = reply.json<{ data?: { connections?: Array<{ cid: number; name?: string }> } }>().data?.connections ?? [];
      return listed.filter((c) => planeNames.includes(c.name ?? "")).map((c) => `${c.name} ${c.cid}`);
    };
    const registry = await openLifecycleRegistry(admin.nc, a.space, makeLedgerScannerOverConnection(admin.nc, a.space));
    // The bound is the one read of the whole auth bucket's last message.
    let onBound = () => {};
    const streams = registryStores(registry).jsm.streams, leaderRead = streams.getMessage.bind(streams);
    streams.getMessage = (stream, query) => {
      if ((query as { last_by_subj?: string }).last_by_subj === `$KV.${epAuthBucket(a.space)}.>`) onBound();
      return leaderRead(stream, query);
    };
    // The two timing values and the clock are this fixture's own, not product defaults.
    const responseDeadlineMs = 1_500, brokerClockToleranceMs = 500;
    const releaseWindow = responseDeadlineMs + 2_000 + brokerClockToleranceMs;
    let clock = 0;
    type Hooks = { during?: () => Promise<void>; onList?: (evictions: number) => Promise<void>; narrowed?: string };
    type Timing = { responseDeadlineMs?: number; brokerClockToleranceMs?: number };
    const run = ({ during, onList, narrowed }: Hooks = {}, timing: Timing = {}) => {
      let toNarrow = narrowed;
      const events: Array<{ name: "bound" | "list" | "evict"; at: number; principal?: string; pairs?: number }> = [];
      const lines: string[] = [], sleeps: number[] = [];
      const note = (name: "bound" | "list" | "evict", extra: { principal?: string; pairs?: number } = {}) => { events.push({ name, at: clock, ...extra }); };
      onBound = () => note("bound");
      const done = cutPluginChannelConnections({
        space: a.space, registry, log: (line) => lines.push(line),
        ...({ responseDeadlineMs, brokerClockToleranceMs, ...timing } as Required<Timing>),
        sleep: async (ms) => { sleeps.push(ms); clock += ms; await during?.(); },
        listRecords: async (...args) => { note("list"); await onList?.(events.filter((e) => e.name === "evict").length); return listConnectionRecords(...args); },
        evict: async (principal, connections) => {
          note("evict", { principal, pairs: connections!.length });
          if (principal !== toNarrow) return evict(principal, connections);
          toNarrow = undefined;
          return evict(principal, connections!.slice(1));
        },
      });
      return { done, events, lines, sleeps };
    };
    const left = (result: Awaited<ReturnType<typeof cutPluginChannelConnections>>) => result.unverified.flatMap((group) => group.connections);

    const one = await seat("cut_one");
    const first = await one.dial();
    const openBefore = await works(first) && await recorded() === 1;
    const planeBefore = await planeConnections();
    const acknowledgedAt = clock;
    const single = run();
    const singleResult = await single.done;
    const firstGone = await gone(first);
    const requestsSent = single.events.filter((e) => e.name === "evict");
    check("C1 a recorded connection admitted before the bound is cut and verified gone: cut 1, unverified empty, one request and one verifying request",
      openBefore && singleResult.cut === 1 && singleResult.unverified.length === 0 && firstGone && requestsSent.map((e) => e.pairs).join() === "1,1");
    const planeAfter = await planeConnections();
    check("C3 the auth service's own standing connections keep their broker ids across the cut that closed C1's connection",
      planeBefore.length === planeNames.length && planeBefore.every((c) => planeAfter.includes(c)) && firstGone);
    check("C6 one wait of the response deadline, 2 s and the broker clock tolerance comes before the bound, and the verifying request starts no earlier than that after the acknowledgement",
      single.sleeps.join() === String(releaseWindow) && /^bound,(list,)+evict,(list,)+evict$/.test(single.events.map((e) => e.name).join()) &&
      single.events.every((e) => e.at >= acknowledgedAt + releaseWindow) && requestsSent[1]!.at >= acknowledgedAt + responseDeadlineMs + 2_000 + brokerClockToleranceMs);
    let refusals = 0, touched = 0;
    const refuses = async (timing: Timing, reason: string) => {
      const refused = run({}, timing);
      try { await refused.done; } catch (e) { if ((e as Error).message.includes(reason)) refusals++; }
      touched += refused.events.length + refused.sleeps.length;
    };
    for (const value of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY])
      await refuses({ responseDeadlineMs: value }, "responseDeadlineMs must be a positive finite number");
    for (const value of [undefined, -1, Number.NaN, Number.POSITIVE_INFINITY])
      await refuses({ brokerClockToleranceMs: value }, "brokerClockToleranceMs must be a finite number of milliseconds, zero or more");
    await refuses({ responseDeadlineMs: 2 ** 31 }, "longer than a timer can wait");
    check("C10 with the response deadline unset, zero or unusable, or the clock tolerance unset or unusable, the call is refused by name before it waits, reads or sends a request",
      refusals === 10 && touched === 0 && requestsSent.length === 2);
    const exact = run({}, { brokerClockToleranceMs: 0 });
    const exactResult = await exact.done;
    check("C10 a zero clock tolerance is accepted: one wait of the response deadline and 2 s, then the same reads and requests as with a tolerance",
      exact.sleeps.join() === String(responseDeadlineMs + 2_000) && single.sleeps.join() === String(responseDeadlineMs + 2_000 + brokerClockToleranceMs) &&
      /^bound,(list,)+evict,(list,)+evict$/.test(exact.events.map((e) => e.name).join()) && exactResult.cut === 1 && exactResult.unverified.length === 0);

    const two = await seat("cut_two");
    const before = await two.dial();
    let after: Socket | undefined, inWindow: Socket | undefined, atBound = -1;
    const windowed = run({
      during: async () => { inWindow = await two.dial(); },
      onList: async () => {
        if (atBound >= 0) return;
        atBound = await recorded();
        after = await two.dial();
      },
    });
    const windowedResult = await windowed.done;
    const bothGone = inWindow !== undefined && await gone(before, inWindow);
    check("C2 a connection recorded after the bound is not cut and still works, while the earlier ones of the same run are cut",
      atBound === 3 && windowedResult.cut === 3 && windowedResult.unverified.length === 0 && bothGone && after !== undefined && await works(after));
    check("C7 a connection admitted after the call and inside the release window is cut", inWindow !== undefined && inWindow.isClosed() && windowedResult.unverified.length === 0);

    const many = await seat("cut_many");
    const bulk: Socket[] = [];
    while (bulk.length < 257) bulk.push(...await Promise.all(Array.from({ length: Math.min(4, 257 - bulk.length) }, () => many.dial())));
    const bulkPairs = bulk.map(pairOf);
    const total = await recorded();
    const large = run();
    const largeResult = await large.done;
    const sizes = large.events.filter((e) => e.principal === many.principal).map((e) => e.pairs!);
    const oversized = await evict(many.principal, bulkPairs.slice(0, Math.max(...sizes) + 1));
    check("C4 257 pairs of one principal go out as 256 and 1, every recorded pair is accounted for, and the daemon refuses one more than the group",
      total === 261 && largeResult.cut === total && largeResult.unverified.length === 0 && sizes.join() === "256,1,256,1" &&
      await gone(...bulk) && !oversized.verifiedGone && /send 1 to 256 exact serverId/.test(oversized.note ?? ""));

    const survivor = await (await seat("cut_five")).dial();
    const survivorPair = pairOf(survivor);
    await delivery!.close(); delivery = undefined;
    const held = await recorded();
    const down = run();
    const downResult = await down.done;
    check("C5 with no delivery daemon every recorded pair comes back unverified, nothing is counted cut and the call does not throw",
      downResult.cut === 0 && left(downResult).length === held && left(downResult).some((p) => p.serverId === survivorPair.serverId && p.cid === survivorPair.cid) &&
      downResult.unverified.every((group) => group.reply?.verifiedGone === false) && await works(survivor));
    delivery = await startDeliveryService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
    const up = run();
    const upResult = await up.done;
    check("C5 control: with the daemon answering, the same call returns an empty unverified list and closes the connection",
      upResult.unverified.length === 0 && upResult.cut === held && await gone(survivor));

    const unread = await (await seat("cut_six")).dial();
    const unreadPair = pairOf(unread);
    const failing = run({ onList: async (evictions) => { if (evictions > 0) throw new Error("fixture: records unreadable"); } });
    const failingResult = await failing.done;
    const sent = failing.events.filter((e) => e.name === "evict");
    check("C8 when the records cannot be read again every pair is unverified: the bound, the lists and the first requests come before the failing read, and no request follows it",
      /^bound,(list,)+(evict,)+list$/.test(failing.events.map((e) => e.name).join()) && failingResult.cut === 0 &&
      failingResult.unverified.length === sent.length && left(failingResult).length === sent.reduce((n, e) => n + e.pairs!, 0) &&
      left(failingResult).some((p) => p.serverId === unreadPair.serverId && p.cid === unreadPair.cid) &&
      failingResult.unverified.every((group) => group.reply === undefined) && failing.lines.some((line) => line.includes("could not be read again")));

    const late = await seat("cut_seven");
    const pair = [await late.dial(), await late.dial()];
    const all = await recorded();
    const caught = run({ narrowed: late.principal });
    const caughtResult = await caught.done;
    const [group] = caughtResult.unverified;
    check("C9 a verifying request that kicks one pair of a group leaves the whole group unverified with its counts and counts neither pair as cut",
      caughtResult.cut === all - 2 && caughtResult.unverified.length === 1 && group?.principal === late.principal && group.connections.length === 2 &&
      group.reply?.kicked === 1 && group.reply.remaining === 0 && await gone(...pair));

    let rowKey = "";
    for await (const key of await kv.keys("cred.>")) rowKey ||= key;
    const stored = (await kv.get(rowKey))!.value;
    await kv.put(rowKey, JSON.stringify({ ...JSON.parse(new TextDecoder().decode(stored)), serviceCustody: null }));
    const marked = run();
    let thrown = "";
    try { await marked.done; } catch (e) { thrown = (e as Error).message; }
    await kv.put(rowKey, stored);
    const restored = await run().done;
    check("C11 an ordinary lifecycle's row carrying a custody mark makes the call throw, naming the row, with no request sent; with the row restored the same call verifies every pair",
      thrown.includes(rowKey) && thrown.includes("has no service reservation") && marked.events.filter((e) => e.name === "evict").length === 0 &&
      restored.unverified.length === 0 && restored.cut > 0);

    // A service root from the shipped custody writer. The writer needs the plane claim, which the auth
    // service releases on close. The connection is made with minted credentials, not admitted by the
    // service callout, and its record is written with `recordConnection`, the call that callout makes.
    await cutHost.close();
    const accountPublicKey = a.accountPublicKey, endpoint = "org.example.cut";
    const instanceId = mintLifecycleUid(), lifecycleUid = mintLifecycleUid();
    const actor = core.serviceEndpointActor({ accountPublicKey, space: a.space, owner, endpoint, instanceId });
    const reservation: core.ServiceUidCustodyV1 = {
      v: 1, kind: "native-service-uid", native: { accountPublicKey, space: a.space, lifecycleUid },
      assignment: { owner, actor, endpoint, instanceId, duty: "serve" },
      creation: { operationId: mintLifecycleUid(), requestDigest: core.contractDigest({ fixture: "cut", lifecycleUid }) },
    };
    await bindNativeServiceName(registry, { accountPublicKey, space: a.space }, {
      v: 1, kind: "service-endpoint-host", requestId: "c".repeat(32), operation: "name-bind",
      granter: { kind: "operator", auditId: "fixture-verified-claim" },
      input: { endpoint, owner, expectedRevision: 0, claimReference: "fixture-namespace-claim" },
    });
    const tuple = (n: number) => ({ serverId: `NFIXTURE${n}`, cid: n, userNkey: `U${String.fromCharCode(64 + n).repeat(55)}` });
    const hold = await acquirePlaneClaim({ nc: admin.nc, space: a.space, ledger: tuple(1), records: tuple(2), oracle: async () => { throw new Error("fixture: the auth service did not release the plane claim"); }, log: () => {} });
    const custody = openServiceCustodyHost({ registry, hold, accountPublicKey }).host;
    const booted = await runServiceBootstrap(sealServiceBootstrapIntent(custody, { reservation, notAfterMs: Date.now() + 60_000 }));
    await hold.release();
    if (booted.kind !== "active") throw new Error(`cut cells: the service bootstrap answered ${JSON.stringify(booted)}`);
    const identity = newIdentity();
    const service = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(await mintCreds(a.auth, identity, "agent", { principal: { owner, actor }, lifecycleUid }))), inboxPrefix: `_INBOX_${identity.id}`, reconnect: false });
    sockets.push(service);
    await recordConnection(registryStores(registry).authKv, { space: a.space, token: { space: a.space, act: { lifecycleUid, credentialId: booted.root.credentialId } } as ValidatedUserToken, connection: pairOf(service), exp: Math.floor(Date.now() / 1000) + 60 });
    const stamped = (await kv.get(`cred.${lifecycleUid}.${booted.root.credentialId}`))!.json<{ serviceCustody?: unknown }>().serviceCustody !== undefined;
    const liveBefore = await works(service), serviceRecorded = await recorded();
    const hosted = run();
    const hostedResult = await hosted.done;
    check("C12 the recorded connection of a service root the custody writer wrote is cut: its principal is asked for, it closes and every record is counted",
      stamped && liveBefore && hosted.events.some((e) => e.principal === `${owner}.${actor}` && e.pairs === 1) &&
      hostedResult.unverified.length === 0 && hostedResult.cut === serviceRecorded && await gone(service));
  } finally { await cutHost.close(); }
} finally {
  for (const nc of sockets) await nc.close();
  await delivery?.close(); await admin.close(); await fx.stopBroker();
}
console.log(`SESSION CONNECTION GUARDS: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exitCode = failed ? 1 : 0;
