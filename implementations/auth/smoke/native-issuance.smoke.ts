/**
 * Native-key issuance evidence live smoke (SPEC 13.1 `natkey.`): the authority plane and the
 * callout composed as the daemon composes them, on an owned broker.
 *
 *  - every successful connect leaves exactly one create-only row keyed by the minted JWT's
 *    subject (the broker's `req.user_nkey`), bound to the bearer's own space/owner/actor/uid/
 *    credential/view and the minted iat/exp, readable as soon as the connect resolves;
 *  - reconnects and siblings get disjoint rows; claimless, foreign-space and revoked bearers
 *    get none; non-callout connections get none;
 *  - a held record keeps the JWT in the process; a revoke landing while the plane's real record
 *    write is held is caught by the post-write re-read (deny; the row stays as evidence only);
 *  - a refused write and a pre-existing row under a foreign uid both take the signed deny;
 *  - a callout without a recorder refuses to start.
 *
 * The `hook` around plane.recordIssuance is instrumentation: it delays, refuses or pre-seeds
 * around the shipped recorder, which still performs every write and re-read.
 *
 * Run: pnpm exec tsx smoke/native-issuance.smoke.ts   (needs nats-server 2.12 or newer on PATH; local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection, type ConnectionOptions } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import { decode } from "@nats-io/jwt";
import { createUser } from "@nats-io/nkeys";
import {
  contractDigest, createEndpointStreams, createSpaceAuth, endpointRegistrationBarrier, epAuthBucket, isReachable,
  acceptedBucket, acceptedKey, acceptedReadGrant, calloutReaderId, connectionAcceptedToken, listingAcceptedToken, readAcceptedRow, registerServiceInstance, serverConfig, serviceEndpointActor,
  standaloneConnectOpts, legacyPluginChannelFilters, listingGrantRows, mintLifecycleUid,
  type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import {
  calloutPermissions, createCalloutAuth, createUserTokenIssuer, deriveOwnerToken, generateSigningKey,
  grantActor, grantManagedActor, ledgerAclResolver, newActorToken, openAuthAuthorityPlane, startAuthCallout,
} from "../src/index.js";
import { credRowKey, markLedgerRowRevoked } from "../src/credential-ledger.js";
import { openLifecycleRegistry, registryStores } from "../src/lifecycle-registry.js";
import { authorityWriterGrants, openAuthorityClient } from "../src/authority-client.js";
import { readNativeIssuance, type NativeIssuance, type NativeIssuanceRecord } from "../src/native-issuance.js";
import { validateUserToken } from "../src/token.js";
import { bindNativeServiceName, nativeServiceNameAuthority } from "../src/native-service-name.js";
import { approveNativeServiceGate, createPendingServiceGate, markNativeServiceActivated, readNativeServiceGate } from "../src/native-service-gate.js";
import { createNativeServiceCalloutAuthority } from "../src/native-service-callout.js";
import { openConnectReader } from "../src/connect-reader.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { pluginChannelSpaceStateSubject } from "../../../packages/core/src/plugin-channel-space-state.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const enc = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); } };

const space = `natkey-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const callout = await createCalloutAuth({ space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
const tmp = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const dir = join(tmp, "state");
writeFileSync(join(tmp, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(tmp, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }] }));
const srv = spawn("nats-server", ["-c", join(tmp, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, tmp);

const ISS = "https://auth.cotal.test";
const OWNER = deriveOwnerToken("s".repeat(32), "better-auth|human-1");
const dataAccount = { pub: auth.account.pub, signingSeed: auth.account.signingSeed };
const quiet = () => {};
const ROUTING_CHANGED = "the space's plugin channel state changed while this connection was being admitted; connect again";
const ROUTING_READ_FAILED = "could not re-read the space's plugin channel state before release; connect again";

/** Connect through the callout; `minted` collects the JWTs the callout released. */
const minted: string[] = [];
const logs: string[] = [];
async function tryConnect(bearer: string): Promise<"connected" | "denied"> {
  return tryConnectAs(bearer);
}
async function tryConnectAs(bearer: string, connId?: string): Promise<"connected" | "denied"> {
  try {
    const defaults = standaloneConnectOpts({ bearer, sentinelCreds: callout.sentinelCreds, tls: false }) as Partial<ConnectionOptions>;
    const nc = await connect({ servers: SERVERS, reconnect: false, ...defaults,
      ...(connId === undefined ? {} : { name: connId, inboxPrefix: `_INBOX_${connId}` }) });
    await nc.close();
    return "connected";
  } catch (e) {
    const msg = (e as Error)?.message ?? String(e);
    if (/authorization|authentication/i.test(msg)) return "denied";
    throw e;
  }
}
async function natkeys(kv: KV): Promise<string[]> {
  const out: string[] = [];
  for await (const k of await kv.keys("natkey.>")) out.push(k.slice("natkey.".length));
  return out.sort();
}

let plane: Awaited<ReturnType<typeof openAuthAuthorityPlane>> | undefined;
let calloutNc: NatsConnection | undefined;
let setup: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
let writer: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
try {
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
  setup = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:smoke-streams:${space}`, grants: (id) => (void id, { publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: quiet });
  await createEndpointStreams(await jetstreamManager(setup.nc), new Kvm(setup.nc), space);
  plane = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: quiet });
  const kv = await new Kvm(setup.nc).open(epAuthBucket(space)); // instrumentation: full-grant test reader

  const grant = async (actor: string, scope: string[] = ["spawn"]) => {
    const uid = mintLifecycleUid();
    grantManagedActor(dir, { custody: { kind: "foreground" }, owner: OWNER, actor, scope, allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: uid });
    return { uid, credid: await plane!.mintConnectCredential({ owner: OWNER, actor, lifecycleUid: uid }) };
  };
  const key = await generateSigningKey();
  const issuer = createUserTokenIssuer({ issuer: ISS, key });
  let holdListing: Promise<void> | undefined, listingEntered: (() => void) | undefined;
  let afterListingFinalize: (() => Promise<void>) | undefined, listingFinalized = 0;
  let cleanupDroppedListing: (() => Promise<void>) | undefined;
  const issueListing: typeof plane.issueListing = async (args) => {
    const answer = await plane!.issueListing(args);
    if (!("permissions" in answer) || typeof answer.finalize !== "function") return answer;
    const finalize = answer.finalize;
    listingEntered?.();
    await holdListing;
    cleanupDroppedListing = () => finalize(false);
    return { permissions: answer.permissions, finalize: async (release, beforeCommit) => {
      listingFinalized++;
      await finalize(release, beforeCommit);
      if (release) await afterListingFinalize?.();
    } };
  };
  let endpointRevoked = false, endpointRecheckCalls = 0;
  const resolveEndpointCaller: typeof plane.resolveEndpointCaller = async (token) => {
    const resolved = await plane!.resolveEndpointCaller(token);
    return { ...resolved, recheck: async () => {
      endpointRecheckCalls++;
      await resolved.recheck?.();
      if (endpointRevoked) throw new Error("fixture endpoint caller authority was revoked");
    } };
  };
  const base = {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount, space, token: { key: issuer.localKeySet(), issuer: ISS },
    authorizeActor: plane.authorizeConnect,
    permissionsFor: calloutPermissions(ledgerAclResolver(dir, plane.links), async () => {}, plane.verifySession,
      plane.issueUserCaller, resolveEndpointCaller, issueListing, plane.resolvePluginChannelState),
    log: (line: string) => { logs.push(line); },
  };
  let threw = "";
  try { startAuthCallout({ subscribe: () => { throw new Error("subscribed"); } } as never, base as never); } catch (e) { threw = (e as Error).message; }
  check("STARTUP: a callout without a recorder refuses to start", threw.includes("recordIssuance is required"), threw);

  const reg = await openLifecycleRegistry(setup.nc, space), stores = registryStores(reg);
  const serviceOwner = `u_${"a".repeat(26)}`, serviceInstance = "i".repeat(32), serviceEndpoint = "org.example.mint-check";
  const serviceIdentity = { accountPublicKey: auth.account.pub, space, owner: serviceOwner, endpoint: serviceEndpoint, instanceId: serviceInstance };
  const serviceActor = serviceEndpointActor(serviceIdentity), serviceUid = mintLifecycleUid(), rootCredentialId = mintLifecycleUid();
  const json = (value: unknown) => enc(JSON.stringify(value));
  const custody = { v: 1, kind: "native-service-uid", native: { accountPublicKey: auth.account.pub, space, lifecycleUid: serviceUid },
    assignment: { owner: serviceOwner, actor: serviceActor, endpoint: serviceEndpoint, instanceId: serviceInstance, duty: "serve" },
    creation: { operationId: mintLifecycleUid(), requestDigest: contractDigest({ mintCheck: true }) } };
  const mirror = { v: 1, uidDigest: contractDigest(custody) };
  await stores.recordsKv.create(`uid.${serviceUid}`, json(custody));
  await stores.recordsKv.create(`lifecycle.${serviceOwner}.${serviceActor}`, json({ owner: serviceOwner, actor: serviceActor, lifecycleUid: serviceUid,
    managerInstance: serviceInstance, processEpoch: 1, state: "active", currentCredentialId: rootCredentialId, serviceCustody: mirror }));
  await stores.authKv.create(`gate.${serviceUid}`, json({ lifecycleUid: serviceUid, state: "open", generation: 1, serviceCustody: mirror }));
  await stores.authKv.create(credRowKey(serviceUid, rootCredentialId), json({ credentialId: rootCredentialId,
    holderPrincipal: `${serviceOwner}.${serviceActor}`, lifecycleUid: serviceUid, sourceChain: ["root"], state: "active",
    exp: Date.now() + 600_000, serviceCustody: mirror }));
  const binding = { ...serviceIdentity, lifecycleUid: serviceUid, assignmentDigest: mirror.uidDigest };
  const serviceName = await bindNativeServiceName(reg, serviceIdentity, { v: 1, kind: "service-endpoint-host", operation: "name-bind", requestId: "a".repeat(32),
    granter: { kind: "operator", auditId: "mint-check" }, input: { endpoint: serviceEndpoint, owner: serviceOwner, expectedRevision: 0, claimReference: "mint-check" } });
  let serviceGate = await createPendingServiceGate(reg, binding);
  serviceGate = await approveNativeServiceGate(reg, binding, { expectedRevision: serviceGate.revision, rootCredentialId,
    approvalDigest: contractDigest({ approval: binding.assignmentDigest }), nameAuthorityRevision: serviceName.revision, approvalExpiresAt: null, callerCeiling: [] });
  const schema = { type: "object" }, document = { urn: serviceEndpoint, revision: 1, attributes: [], events: [], commands: [{ name: "read",
    class: "ephemeral", targeted: false, capability: "mint-check.read", inputDigest: contractDigest(schema), outputDigest: contractDigest(schema) }] };
  const manifest = { v: 1, root: contractDigest(document), members: [] };
  const artifacts = new Map([schema, document, manifest].map((artifact) => [contractDigest(artifact), artifact]));
  const readClusterArtifact = (digest: string) => artifacts.get(digest);
  await registerServiceInstance(stores.recordsKv, { space, instanceId: serviceInstance,
    spec: { endpoint: serviceEndpoint, owner: serviceOwner, clusterDigests: [contractDigest(manifest)], protocol: { v: 1 } },
    registrant: { owner: serviceOwner }, authority: nativeServiceNameAuthority(reg, serviceIdentity), readClusterArtifact,
    barrier: endpointRegistrationBarrier(stores.authKv, space, { endpoint: serviceEndpoint, instanceId: serviceInstance, opId: mintLifecycleUid(),
      serviceRegistration: { requestId: "b".repeat(32), requestDigest: contractDigest({ registration: manifest }) } }) });
  serviceGate = (await readNativeServiceGate(reg, binding))!;
  const registration = serviceGate.row.serviceAuthority.registration!;
  const serviceWitness: ServiceRegistrationWitness = { accountPublicKey: auth.account.pub, space, endpoint: serviceEndpoint, instanceId: serviceInstance,
    principal: { owner: serviceOwner, actor: serviceActor, lifecycleUid: serviceUid }, rootCredentialId,
    approvalDigest: serviceGate.row.serviceAuthority.approvalDigest!, processEpoch: serviceGate.row.processEpoch,
    registrationRevision: serviceGate.row.registrationRevision, nameAuthorityRevision: serviceName.revision,
    registrationRequestId: registration.requestId, registrationProof: registration.registrationProof };
  await markNativeServiceActivated(reg, binding, { expectedRevision: serviceGate.revision, witness: serviceWitness });
  const connectReader = await openConnectReader(setup.nc, space);
  let serviceTransition: (() => Promise<void>) | undefined, assignmentReads = 0;
  const serviceAuthority = createNativeServiceCalloutAuthority({ registry: reg, reader: () => connectReader, dataAccount,
    resolveAssignment: async () => { assignmentReads++; if (assignmentReads === 2) await serviceTransition?.(); return binding; },
    readClusterArtifact, assertOpen: () => {} });

  let hook: ((i: NativeIssuance) => Promise<void>) | undefined;
  let userTransition: (() => Promise<void>) | undefined;
  calloutNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  startAuthCallout(calloutNc as never, {
    ...base,
    recordIssuance: async (i) => {
      await (hook ? hook(i) : plane!.recordIssuance(i));
      await userTransition?.();
    },
    serviceAuthority,
    onMint: ({ jwt }) => { minted.push(jwt); },
  });
  await calloutNc.flush();

  // ---- P1: one bound row per success, keyed by the minted JWT subject, before connect resolves ----
  const w = await grant("worker");
  const bearerW = await issuer.issue({ owner: OWNER, space, actor: "worker", scope: ["spawn"], lifecycleUid: w.uid, credentialId: w.credid });
  check("P1 a bearer with its stamped credential CONNECTS", (await tryConnect(bearerW)) === "connected");
  const keys1 = await natkeys(kv);
  const jwt1 = decode(minted[0]!);
  check("P1 exactly one natkey row exists once the connect resolved", keys1.length === 1, keys1.length);
  check("P1 the row key is the minted JWT's subject (the broker user key)", keys1[0] === jwt1.sub, { key: keys1[0]?.slice(0, 6), sub: String(jwt1.sub).slice(0, 6) });
  const r1 = keys1[0] ? await readNativeIssuance(kv, keys1[0]) : undefined;
  check("P1 the row binds the bearer's space/owner/actor/uid/credential/view",
    r1?.space === space && r1.owner === OWNER && r1.actor === "worker" && r1.lifecycleUid === w.uid && r1.credentialId === w.credid && r1.view === "agent", r1 && { ...r1, connId: "-" });
  check("P1 the row carries the minted JWT's own iat and exp", r1?.iat === jwt1.iat && r1?.exp === (jwt1 as { exp?: number }).exp, { iat: r1?.iat, exp: r1?.exp });
  check("P1 the nonce is an attribute only (non-empty, not the key)", typeof r1?.connId === "string" && r1.connId.length > 0 && r1.connId !== keys1[0]);

  // ---- P2: an elevated view records its view ----
  const a = await grant("boss", ["spawn", "admin"]);
  const bearerA = await issuer.issue({ owner: OWNER, space, actor: "boss", scope: ["admin"], view: "admin", lifecycleUid: a.uid, credentialId: a.credid });
  const aRes = await tryConnect(bearerA);
  const rA = aRes === "connected" ? await readNativeIssuance(kv, String(decode(minted[minted.length - 1]!).sub)) : undefined;
  check("P2 an admin-view connect records view \"admin\" under its own uid", aRes === "connected" && rA?.view === "admin" && rA.lifecycleUid === a.uid, { aRes, view: rA?.view });

  // ---- P3/P4: reconnect and sibling are disjoint ----
  const before = (await natkeys(kv)).length;
  check("P3 a reconnect with the same bearer CONNECTS", (await tryConnect(bearerW)) === "connected");
  const keys3 = await natkeys(kv);
  const fresh = keys3.filter((k) => !keys1.includes(k) && k !== String(rA ? decode(minted[1]!).sub : ""));
  const r3 = fresh.length === 1 ? await readNativeIssuance(kv, fresh[0]!) : undefined;
  check("P3 the reconnect adds exactly one NEW row under a different key, same uid and credential",
    keys3.length === before + 1 && fresh.length === 1 && r3?.lifecycleUid === w.uid && r3.credentialId === w.credid, { before, after: keys3.length });
  const s = await grant("peer");
  const bearerS = await issuer.issue({ owner: OWNER, space, actor: "peer", scope: ["spawn"], lifecycleUid: s.uid, credentialId: s.credid });
  check("P4 a sibling actor CONNECTS", (await tryConnect(bearerS)) === "connected");
  const all4 = await Promise.all((await natkeys(kv)).map(async (k) => [k, await readNativeIssuance(kv, k)] as const));
  check("P4 the sibling's row carries only its own uid; no other row carries it",
    all4.filter(([, r]) => r?.lifecycleUid === s.uid).length === 1 && all4.filter(([, r]) => r?.actor === "peer").every(([, r]) => r?.lifecycleUid === s.uid));

  // ---- N: denied bearers leave no row ----
  const n0 = (await natkeys(kv)).length;
  const claimless = await issuer.issue({ owner: OWNER, space, actor: "worker", scope: [], lifecycleUid: w.uid });
  check("N1 a claimless (pre-cut) bearer is DENIED", (await tryConnect(claimless)) === "denied");
  const foreign = await issuer.issue({ owner: OWNER, space: `${space}-other`, actor: "worker", scope: [], lifecycleUid: w.uid, credentialId: w.credid });
  check("N2 a foreign-space bearer is DENIED", (await tryConnect(foreign)) === "denied");
  check("N1/N2 denied bearers left no natkey row", (await natkeys(kv)).length === n0);

  // ---- N3: a held record keeps the JWT; a revoke during the REAL held write is caught ----
  const h = await grant("held");
  const bearerH = await issuer.issue({ owner: OWNER, space, actor: "held", scope: ["spawn"], lifecycleUid: h.uid, credentialId: h.credid });
  let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
  let entered = false;
  hook = async (i) => { entered = true; await gate; return plane!.recordIssuance(i); };
  let settled = false;
  const heldConnect = tryConnect(bearerH).then((r) => { settled = true; return r; });
  for (let i = 0; i < 40 && !entered; i++) await wait(25);
  await wait(200);
  check("N3 while the record is held the connect has NOT resolved and no row exists", entered && !settled && (await natkeys(kv)).length === n0, { entered, settled });
  writer = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:smoke-writer:${space}`, grants: (id) => authorityWriterGrants(space, id), log: quiet });
  const writerReg = await openLifecycleRegistry(writer.nc, space);
  await markLedgerRowRevoked(registryStores(writerReg).authKv, credRowKey(h.uid, h.credid));
  release();
  check("N3 a revoke landing during the held real record write is caught: the connect is DENIED", (await heldConnect) === "denied");
  const heldKeys: string[] = [];
  for (const k of await natkeys(kv)) if ((await readNativeIssuance(kv, k))?.lifecycleUid === h.uid) heldKeys.push(k);
  check("N3 the written row stays as evidence of an issuance that was never released (one row, honest)", heldKeys.length === 1, heldKeys.length);
  hook = undefined;
  check("N3 the revoked credential's next connect is DENIED with no new row", (await tryConnect(bearerH)) === "denied" && (await natkeys(kv)).length === n0 + 1);

  // ---- M: no callout credential crosses a plugin-channel state transition ----
  const routing = jetstream(setup.nc);
  const setRouting = async (epoch: number, enabled: boolean) => { await routing.publish(pluginChannelSpaceStateSubject(space), json({ version: 1, epoch, enabled })); };
  await setRouting(0, false);
  type MintAttempt = { status: "connected" | "denied"; handedOut: number; reason: string; rows: string[] };
  type MintedClaims = { nats?: { pub?: { allow?: string[]; deny?: string[] }; sub?: { allow?: string[]; deny?: string[] } } };
  const totals = { admitted: 0, refused: 0, handedOut: 0 }, outcomes: MintAttempt[] = [], raceUnreleased: string[] = [];
  const probeMint = async (bearer: string, connId?: string): Promise<MintAttempt> => {
    const beforeRows = await natkeys(kv), beforeMints = minted.length, beforeLogs = logs.length;
    const status = await tryConnectAs(bearer, connId), handedOut = minted.length - beforeMints;
    const rows = (await natkeys(kv)).filter((key) => !beforeRows.includes(key));
    return { status, handedOut, reason: logs.slice(beforeLogs).join("\n"), rows };
  };
  const attemptMint = async (bearer: string, connId?: string): Promise<MintAttempt> => {
    const result = await probeMint(bearer, connId);
    const { status, handedOut, rows } = result;
    totals[status === "connected" ? "admitted" : "refused"]++;
    totals.handedOut += handedOut;
    outcomes.push(result);
    if (status === "denied") raceUnreleased.push(...rows);
    return result;
  };
  const control = async (name: string, bearer: string) => {
    hook = undefined; userTransition = undefined; serviceTransition = undefined; assignmentReads = 0;
    const result = await attemptMint(bearer);
    check(`${name} control: the same connect without a transition is admitted once`, result.status === "connected" && result.handedOut === 1, result);
  };

  const mintRace = await grant("mint_race");
  const mintRaceBearer = await issuer.issue({ owner: OWNER, space, actor: "mint_race", scope: ["spawn"], lifecycleUid: mintRace.uid, credentialId: mintRace.credid });
  const mintRaceToken = await validateUserToken(mintRaceBearer, { key: issuer.localKeySet(), issuer: ISS, audience: space });
  const syncPermissions = calloutPermissions(() => ({ allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: mintRace.uid, scope: ["spawn"] }));
  const syncAnswer = syncPermissions(mintRaceToken, `sync${mintLifecycleUid()}`, "syncreader0123456789");
  const asyncPermissions = calloutPermissions(async () => ({ allowSubscribe: ["general"], allowPublish: ["general"], lifecycleUid: mintRace.uid, scope: ["spawn"] }));
  const asyncAnswer = asyncPermissions(mintRaceToken, `async${mintLifecycleUid()}`, "asyncreader01234567");
  console.log(`  C0 synchronous calloutPermissions returned ${syncAnswer instanceof Promise ? "promise" : "record"}; async control returned ${asyncAnswer instanceof Promise ? "promise" : "record"}`);
  check("C0 a synchronous resolver returns a permission record while an asynchronous resolver returns a promise",
    !(syncAnswer instanceof Promise) && asyncAnswer instanceof Promise);
  await asyncAnswer;

  const reconnect = await grant("mint_reconnect");
  const reconnectBearer = await issuer.issue({ owner: OWNER, space, actor: "mint_reconnect", scope: ["spawn"], lifecycleUid: reconnect.uid, credentialId: reconnect.credid });
  const forcedConnId = `forced${mintLifecycleUid()}`;
  const forcedDefaults = standaloneConnectOpts({ bearer: reconnectBearer, sentinelCreds: callout.sentinelCreds, tls: false }) as Partial<ConnectionOptions>;
  const forced = await connect({ servers: SERVERS, ...forcedDefaults, name: forcedConnId, inboxPrefix: `_INBOX_${forcedConnId}` });
  const reconnectToken = await validateUserToken(reconnectBearer, { key: issuer.localKeySet(), issuer: ISS, audience: space });
  const forcedToken = listingAcceptedToken(forcedConnId, reconnectToken.exp);
  const forcedAccepted = await readAcceptedRow(setup.nc, space, forcedToken);
  const forcedListingRows = listingGrantRows(space, { owner: OWNER, actor: "mint_reconnect", uid: reconnect.uid },
    { acceptedToken: forcedToken, generation: forcedAccepted.generation });
  const forcedEvents: string[] = [];
  const forcedStatus = (async () => { for await (const status of forced.status()) {
    forcedEvents.push(status.type === "error" ? `${status.type}:${status.error.name}:${status.error.message}` : status.type);
  } })();
  const beforeForcedRows = await natkeys(kv), beforeForcedMints = minted.length, beforeForcedLogs = logs.length;
  const forcedError = await forced.reconnect().then(() => undefined, (error: unknown) => error);
  for (let i = 0; i < 30 && !forced.isClosed() && !forcedEvents.includes("reconnect"); i++) await wait(100);
  const forcedRows = (await natkeys(kv)).filter(key => !beforeForcedRows.includes(key));
  const forcedHandedOut = minted.length - beforeForcedMints;
  if (forcedHandedOut === 0) raceUnreleased.push(...forcedRows);
  const forcedJwt = forcedHandedOut === 1 ? decode(minted[minted.length - 1]!) as MintedClaims : undefined;
  const forcedReason = logs.slice(beforeForcedLogs).map(line => /reason=(".*")$/.exec(line)?.[1]).find(Boolean) ?? "no refusal logged";
  const forcedClientError = forcedError instanceof Error ? `${forcedError.name}:${forcedError.message}`
    : forcedEvents.find(event => event.startsWith("error:")) ?? `${typeof forcedError}:${String(forcedError)}`;
  const forcedRowsAfter = [...forcedListingRows.pub.filter(row => forcedJwt?.nats?.pub?.allow?.includes(row)),
    ...forcedListingRows.sub.filter(row => forcedJwt?.nats?.sub?.allow?.includes(row))];
  const expectedForced = await calloutPermissions(ledgerAclResolver(dir, plane.links))(reconnectToken, forcedConnId,
    calloutReaderId(forced.info!.server_id, forced.info!.client_id)) as { pub?: unknown; sub?: unknown };
  const sameRows = (actual: unknown, expected: unknown) => JSON.stringify(actual) === JSON.stringify(expected);
  const forcedOutcome = forcedHandedOut === 1 && forcedEvents.includes("reconnect") ? "admitted"
    : forcedClientError.includes("Authorization") ? "denied" : "timeout";
  console.log(`  C2 healthy forced same-name reconnect: ${forcedOutcome}; listing rows: ${forcedRowsAfter.length}; client error: ${forcedClientError}; reason: ${forcedReason}`);
  const forcedControl = await probeMint(reconnectBearer, `forcedControl${mintLifecycleUid()}`);
  check("C2 a forced same-name reconnect under a healthy issuer is admitted without its old listing generation",
    forcedOutcome === "admitted" && forcedHandedOut === 1 && forcedRows.length === 1 && forcedRowsAfter.length === 0
      && sameRows(forcedJwt?.nats?.pub, expectedForced.pub) && sameRows(forcedJwt?.nats?.sub, expectedForced.sub)
      && forcedControl.status === "connected" && forcedControl.handedOut === 1,
    { forcedHandedOut, forcedRows: forcedRows.length, forcedRowsAfter, forcedEvents, forcedClientError, forcedReason,
      exactGrantSet: sameRows(forcedJwt?.nats?.pub, expectedForced.pub) && sameRows(forcedJwt?.nats?.sub, expectedForced.sub), forcedControl });
  await forced.close().catch(() => {});
  await forcedStatus;

  const seeConnId = `see${mintLifecycleUid()}`;
  const seeMint = (reader: string) => (listing?: { acceptedToken: string; generation: string }) => ({
    pub: { allow: [`cell.${reader}`, ...(listing ? [acceptedReadGrant(space, listing.acceptedToken)] : [])] },
    sub: { allow: [`_INBOX_${seeConnId}.>`] },
  });
  const seeFirst = await plane.issueListing({ t: reconnectToken, connId: seeConnId, seeActivation: "activated", defer: true, mint: seeMint("first") });
  if (!("permissions" in seeFirst) || typeof seeFirst.finalize !== "function") throw new Error("C2 see control did not return deferred permissions");
  await seeFirst.finalize(true);
  const seeRefusal = await plane.issueListing({ t: reconnectToken, connId: seeConnId, seeActivation: "activated", defer: true,
    mint: seeMint("changed") }).then(() => undefined, (error: unknown) => error);
  const seeOff = await plane.issueListing({ t: reconnectToken, connId: seeConnId, seeActivation: "not-activated", defer: true,
    mint: seeMint("changed") });
  const seeOffRows = "permissions" in seeOff ? seeOff.permissions as { pub?: { allow?: string[] } } : seeOff as { pub?: { allow?: string[] } };
  check("C2 see activation refuses a mismatched live generation while the inactive control returns the changed set without listing rows",
    seeRefusal instanceof Error && seeRefusal.message.includes("cannot reuse a live listing generation")
      && seeOffRows.pub?.allow?.includes("cell.changed") === true
      && seeOffRows.pub.allow.some(row => row === acceptedReadGrant(space, listingAcceptedToken(seeConnId, reconnectToken.exp))) === false,
    { seeRefusal: seeRefusal instanceof Error ? seeRefusal.message : seeRefusal, seeOffRows });
  if ("finalize" in seeOff && typeof seeOff.finalize === "function") await seeOff.finalize(false);

  userTransition = () => setRouting(1, false);
  const epochRaised = await attemptMint(mintRaceBearer);
  check("C1 user arm, epoch raised: the connect is refused after writing one unreleased issuance row, and names the changed state",
    epochRaised.status === "denied" && epochRaised.handedOut === 0 && epochRaised.rows.length === 1 && epochRaised.reason.includes(ROUTING_CHANGED), epochRaised);
  await control("C1 user arm, epoch raised", mintRaceBearer);

  const retryConnId = `retry${mintLifecycleUid()}`;
  userTransition = () => setRouting(1, true);
  const enabledFlipped = await attemptMint(mintRaceBearer, retryConnId);
  const acceptedToken = listingAcceptedToken(retryConnId, (await validateUserToken(mintRaceBearer,
    { key: issuer.localKeySet(), issuer: ISS, audience: space })).exp);
  const refusedAccepted = await readAcceptedRow(setup.nc, space, acceptedToken).then(row => row, (error: unknown) => error);
  check("C2 user arm, enabled flipped: the connect is refused after writing one unreleased issuance row, and names the changed state",
    enabledFlipped.status === "denied" && enabledFlipped.handedOut === 0 && enabledFlipped.rows.length === 1 && enabledFlipped.reason.includes(ROUTING_CHANGED),
    { ...enabledFlipped, refusedAccepted: refusedAccepted instanceof Error ? refusedAccepted.message : refusedAccepted });
  userTransition = undefined;
  const retry = await attemptMint(mintRaceBearer, retryConnId);
  const retryJwt = retry.handedOut === 1 ? decode(minted[minted.length - 1]!) as MintedClaims : undefined;
  const retriedAccepted = await readAcceptedRow(setup.nc, space, acceptedToken).then(row => row, (error: unknown) => error);
  const routedFilters = legacyPluginChannelFilters(space);
  const freshConnId = `fresh${mintLifecycleUid()}`, freshToken = listingAcceptedToken(freshConnId, mintRaceToken.exp);
  const freshRetry = await attemptMint(mintRaceBearer, freshConnId);
  const freshJwt = freshRetry.handedOut === 1 ? decode(minted[minted.length - 1]!) as MintedClaims : undefined;
  const freshRouted = routedFilters.every(row => freshJwt?.nats?.pub?.deny?.includes(row) && freshJwt.nats?.sub?.deny?.includes(row));
  console.log(`  C2 stayed switch: accepted row ${refusedAccepted instanceof Error ? "absent" : "present"}; same name ${retry.status}; fresh name ${freshRetry.status}`);
  const retryHasListing = retryJwt?.nats?.pub?.allow?.includes(acceptedReadGrant(space, acceptedToken)) === true;
  const retryRouted = routedFilters.every(row => retryJwt?.nats?.pub?.deny?.includes(row) && retryJwt.nats?.sub?.deny?.includes(row));
  const sameListingShape = retryJwt?.nats?.pub?.allow?.length === freshJwt?.nats?.pub?.allow?.length
    && retryJwt?.nats?.pub?.deny?.length === freshJwt?.nats?.pub?.deny?.length
    && retryJwt?.nats?.sub?.allow?.length === freshJwt?.nats?.sub?.allow?.length
    && retryJwt?.nats?.sub?.deny?.length === freshJwt?.nats?.sub?.deny?.length;
  check("C2 a stayed switch makes a retry with no accepted row an ordinary current-routing issuance",
    refusedAccepted instanceof Error && enabledFlipped.rows.length === 1
      && retry.status === "connected" && retry.handedOut === 1 && retryHasListing && !(retriedAccepted instanceof Error) && retryRouted
      && freshRetry.status === "connected" && freshRetry.handedOut === 1
      && freshJwt?.nats?.pub?.allow?.includes(acceptedReadGrant(space, freshToken)) === true && freshRouted && sameListingShape,
    { refusedAccepted: refusedAccepted instanceof Error ? refusedAccepted.message : refusedAccepted,
      refusedRows: enabledFlipped.rows.length, retry, retryHasListing,
      retriedAccepted: retriedAccepted instanceof Error ? retriedAccepted.message : retriedAccepted, retryRouted,
      freshRetry, hasAcceptedRead: freshJwt?.nats?.pub?.allow?.includes(acceptedReadGrant(space, freshToken)), freshRouted, sameListingShape });

  await setRouting(2, false);
  const callerRow = grantActor(dir, { owner: OWNER, actor: "mint_caller", scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"] });
  const callerCredid = await plane.mintConnectCredential({ owner: OWNER, actor: "mint_caller", lifecycleUid: callerRow.lifecycleUid! });
  const callerBearer = await issuer.issue({ owner: OWNER, space, actor: "mint_caller", scope: ["spawn"], view: "manager-caller",
    managerInstanceId: "m".repeat(32), lifecycleUid: callerRow.lifecycleUid, credentialId: callerCredid });
  const callerConnId = `caller${mintLifecycleUid()}`, callerAcceptedToken = connectionAcceptedToken(callerConnId);
  userTransition = () => setRouting(2, true);
  const callerFlipped = await attemptMint(callerBearer, callerConnId);
  const refusedCallerAccepted = await readAcceptedRow(setup.nc, space, callerAcceptedToken).then(row => row, (error: unknown) => error);
  userTransition = undefined;
  const callerRetry = await attemptMint(callerBearer, callerConnId);
  const callerRetryJwt = callerRetry.handedOut === 1 ? decode(minted[minted.length - 1]!) as MintedClaims : undefined;
  const retriedCallerAccepted = await readAcceptedRow(setup.nc, space, callerAcceptedToken).then(row => row, (error: unknown) => error);
  const callerRouted = routedFilters.every(row => callerRetryJwt?.nats?.pub?.deny?.includes(row) && callerRetryJwt.nats?.sub?.deny?.includes(row));
  console.log(`  C2 issued caller accepted row after refusal: ${refusedCallerAccepted instanceof Error ? "absent" : "present"}; same-connId retry: ${callerRetry.status}; full post-transition issued caller: ${callerRetryJwt?.nats?.pub?.allow?.includes(acceptedReadGrant(space, callerAcceptedToken)) === true && callerRouted}`);
  check("C2 issued manager-caller retry: the refusal leaves no accepted row, then the same-connId retry is admitted with its complete post-transition issued generation",
    callerFlipped.status === "denied" && callerFlipped.handedOut === 0 && callerFlipped.rows.length === 1 && callerFlipped.reason.includes(ROUTING_CHANGED) && refusedCallerAccepted instanceof Error
      && callerRetry.status === "connected" && callerRetry.handedOut === 1 && !(retriedCallerAccepted instanceof Error)
      && callerRetryJwt?.nats?.pub?.allow?.includes(acceptedReadGrant(space, callerAcceptedToken)) === true && callerRouted,
    { callerFlipped, refusedCallerAccepted: refusedCallerAccepted instanceof Error ? refusedCallerAccepted.message : refusedCallerAccepted,
      callerRetry, retriedCallerAccepted: retriedCallerAccepted instanceof Error ? retriedCallerAccepted.message : retriedCallerAccepted,
      hasAcceptedRead: callerRetryJwt?.nats?.pub?.allow?.includes(acceptedReadGrant(space, callerAcceptedToken)), callerRouted });

  await setRouting(3, false);
  let enteredListing!: () => void, releaseListing!: () => void;
  const enteredListingPromise = new Promise<void>(resolve => { enteredListing = resolve; });
  holdListing = new Promise<void>(resolve => { releaseListing = resolve; });
  listingEntered = enteredListing;
  listingFinalized = 0;
  const deadlineAttempt = attemptMint(mintRaceBearer);
  await enteredListingPromise;
  await wait(2200);
  releaseListing();
  const deadlineResult = await deadlineAttempt;
  await wait(50);
  console.log(`  C2 deadline after prepared permissions: ${deadlineResult.status}; finalizer calls: ${listingFinalized}`);
  check("C2 a deadline after deferred permission preparation aborts the finalizer", deadlineResult.status === "denied" && listingFinalized === 1, deadlineResult);
  if (listingFinalized === 0) await cleanupDroppedListing?.();
  holdListing = undefined; listingEntered = undefined; cleanupDroppedListing = undefined; listingFinalized = 0;
  const deadlineControl = await attemptMint(mintRaceBearer);
  check("C2 deadline control: without the hold the connect is admitted and finalizes once", deadlineControl.status === "connected" && listingFinalized === 1, deadlineControl);

  await setRouting(4, false);
  const commitConnId = `commit${mintLifecycleUid()}`, commitToken = listingAcceptedToken(commitConnId, mintRaceToken.exp);
  const acceptedKv = await new Kvm(setup.nc).open(acceptedBucket(space));
  afterListingFinalize = () => setRouting(4, true);
  const duringCommit = await attemptMint(mintRaceBearer, commitConnId);
  const committedRow = await readAcceptedRow(setup.nc, space, commitToken).then(row => row, (error: unknown) => error);
  const committedEntry = await acceptedKv.get(acceptedKey(commitToken));
  const committedBytes = committedEntry === null ? undefined : [...committedEntry.value];
  console.log(`  C2 routing change during deferred commit: ${duringCommit.status}; accepted row: ${committedRow instanceof Error ? "absent" : "present"}`);
  check("C2 a routing change during the deferred commit refuses after leaving its live accepted row",
    duringCommit.status === "denied" && duringCommit.reason.includes(ROUTING_CHANGED) && !(committedRow instanceof Error), duringCommit);
  afterListingFinalize = undefined; listingFinalized = 0;
  const heldRetry = await attemptMint(mintRaceBearer, commitConnId);
  const heldJwt = heldRetry.handedOut === 1 ? decode(minted[minted.length - 1]!) as MintedClaims : undefined;
  const heldRow = await readAcceptedRow(setup.nc, space, commitToken);
  const heldEntry = await acceptedKv.get(acceptedKey(commitToken));
  const committedGeneration = committedRow && typeof committedRow === "object" && "generation" in committedRow
    && typeof committedRow.generation === "string" ? committedRow.generation : undefined;
  const heldListingRows = committedGeneration === undefined ? undefined : listingGrantRows(space,
    { owner: OWNER, actor: "mint_race", uid: mintRace.uid }, { acceptedToken: commitToken, generation: committedGeneration });
  const heldHasListing = heldListingRows !== undefined && (heldListingRows.pub.some(row => heldJwt?.nats?.pub?.allow?.includes(row))
    || heldListingRows.sub.some(row => heldJwt?.nats?.sub?.allow?.includes(row)));
  const heldRouted = routedFilters.every(row => heldJwt?.nats?.pub?.deny?.includes(row) && heldJwt.nats?.sub?.deny?.includes(row));
  check("C2 same-connId retry while changed routing holds is admitted with current routing but no listing rows and leaves its accepted row unchanged",
    heldRetry.status === "connected" && heldRetry.handedOut === 1 && heldRouted && !heldHasListing
      && committedBytes !== undefined && JSON.stringify([...(heldEntry?.value ?? [])]) === JSON.stringify(committedBytes),
    { heldRetry, heldRouted, heldHasListing, committedBytes, heldBytes: heldEntry && [...heldEntry.value], heldRow });
  await setRouting(4, false);
  const restoredRetry = await attemptMint(mintRaceBearer, commitConnId);
  const restoredRow = await readAcceptedRow(setup.nc, space, commitToken);
  const restoredEntry = await acceptedKv.get(acceptedKey(commitToken));
  const restoredJwt = restoredRetry.handedOut === 1 ? decode(minted[minted.length - 1]!) as MintedClaims : undefined;
  const restoredHasListing = heldListingRows !== undefined && (heldListingRows.pub.some(row => restoredJwt?.nats?.pub?.allow?.includes(row))
    || heldListingRows.sub.some(row => restoredJwt?.nats?.sub?.allow?.includes(row)));
  // A new broker connection has a new reader id (callout.ts builds it from the server/client ids),
  // so its history-reader rows differ from the recorded ceiling (provision-permissions.ts keys them by reader id).
  check("C2 restored-routing retry has a new reader ceiling, so it is admitted without listing rows and preserves the accepted row",
    restoredRetry.status === "connected" && restoredRetry.handedOut === 1
      && !restoredHasListing && committedBytes !== undefined
      && JSON.stringify([...(restoredEntry?.value ?? [])]) === JSON.stringify(committedBytes),
    { restoredRetry, restoredHasListing, committedBytes, restoredBytes: restoredEntry && [...restoredEntry.value], restoredRow });

  await setRouting(5, false); endpointRevoked = false; endpointRecheckCalls = 0;
  const endpointConnId = `endpoint${mintLifecycleUid()}`;
  afterListingFinalize = async () => { endpointRevoked = true; };
  const endpointDuringCommit = await attemptMint(mintRaceBearer, endpointConnId);
  const endpointRetry = await attemptMint(mintRaceBearer, endpointConnId);
  console.log(`  C2 endpoint revocation during deferred commit: ${endpointDuringCommit.status}; retry: ${endpointRetry.status}; checks: ${endpointRecheckCalls}`);
  // The first admission checks at the accepted-row commit gate and again at the final response-release gate.
  // Its retry checks at the existing-generation commit gate and stops there on the same revocation.
  check("C2 endpoint-caller revocation during commit refuses it and the same-connId retry while revocation holds",
    endpointDuringCommit.status === "denied" && endpointDuringCommit.reason.includes("endpoint caller authority was revoked")
      && endpointRetry.status === "denied" && endpointRetry.handedOut === 0
      && endpointRetry.reason.includes("endpoint caller authority was revoked") && endpointRecheckCalls === 3,
    { endpointDuringCommit, endpointRetry, firstNamesAuthority: endpointDuringCommit.reason.includes("endpoint caller authority was revoked"),
      retryNamesAuthority: endpointRetry.reason.includes("endpoint caller authority was revoked"), endpointRecheckCalls });
  afterListingFinalize = undefined; endpointRevoked = false; endpointRecheckCalls = 0;

  const expiryRace = await grant("expiry_race"), expiryBearer = await issuer.issue({ owner: OWNER, space, actor: "expiry_race", scope: ["spawn"],
    lifecycleUid: expiryRace.uid, credentialId: expiryRace.credid, ttlSec: 2 });
  const expiryToken = await validateUserToken(expiryBearer, { key: issuer.localKeySet(), issuer: ISS, audience: space });
  await wait(Math.max(0, expiryToken.exp * 1000 - Date.now() - 900));
  afterListingFinalize = async () => { await wait(Math.max(0, expiryToken.exp * 1000 - Date.now() + 25)); };
  const expiredDuringCommit = await attemptMint(expiryBearer);
  console.log(`  C2 expiry during deferred commit: ${expiredDuringCommit.status}`);
  check("C2 expiry during the deferred commit refuses the connection", expiredDuringCommit.status === "denied"
    && expiredDuringCommit.reason.includes("authority expired before response release"), expiredDuringCommit);
  afterListingFinalize = undefined;

  await setRouting(6, false);
  const labelRace = await grant("label_race", ["spawn", "tags"]);
  const labelBearer = await issuer.issue({ owner: OWNER, space, actor: "label_race", scope: ["spawn", "tags"],
    lifecycleUid: labelRace.uid, credentialId: labelRace.credid });
  afterListingFinalize = () => setRouting(6, true);
  const labelDuringCommit = await attemptMint(labelBearer);
  check("C2 label-caller beforeRelease path repeats the routing check after commit",
    labelDuringCommit.status === "denied" && labelDuringCommit.reason.includes(ROUTING_CHANGED), labelDuringCommit);
  afterListingFinalize = undefined;

  const serviceBearer = () => issuer.issueServiceAccess({ witness: serviceWitness, expiresAt: Math.floor(Date.now() / 1000) + 45 });
  await setRouting(7, false);
  serviceTransition = () => setRouting(8, true); assignmentReads = 0;
  const serviceEpoch = await attemptMint(await serviceBearer());
  check("C3 service arm, epoch raised: the connect is refused after writing one unreleased issuance row, and names the changed state",
    serviceEpoch.status === "denied" && serviceEpoch.handedOut === 0 && serviceEpoch.rows.length === 1 && serviceEpoch.reason.includes(ROUTING_CHANGED), serviceEpoch);
  await control("C3 service arm, epoch raised", await serviceBearer());
  await setRouting(9, true);
  serviceTransition = () => setRouting(9, false); assignmentReads = 0;
  const serviceEnabled = await attemptMint(await serviceBearer());
  check("C3 service arm, enabled flipped: the connect is refused after writing one unreleased issuance row, and names the changed state",
    serviceEnabled.status === "denied" && serviceEnabled.handedOut === 0 && serviceEnabled.rows.length === 1 && serviceEnabled.reason.includes(ROUTING_CHANGED), serviceEnabled);
  await control("C3 service arm, enabled flipped", await serviceBearer());

  userTransition = async () => { await routing.publish(pluginChannelSpaceStateSubject(space), json({ version: 2 })); };
  const readFailed = await attemptMint(mintRaceBearer);
  check("C4 failed second read: the connect is refused after writing one unreleased issuance row, and names the routing-state read",
    readFailed.status === "denied" && readFailed.handedOut === 0 && readFailed.rows.length === 1 && readFailed.reason.includes(ROUTING_READ_FAILED), readFailed);
  await setRouting(10, false);
  await control("C4 failed second read", mintRaceBearer);
  const derived = { admitted: outcomes.filter(({ status }) => status === "connected").length,
    refused: outcomes.filter(({ status }) => status === "denied").length,
    handedOut: outcomes.reduce((sum, result) => sum + result.handedOut, 0) };
  check("C5 all twenty-two connects were counted, every admission handed out one credential, and every refusal handed out none",
    outcomes.length === 22 && outcomes.every(result => result.handedOut === (result.status === "connected" ? 1 : 0))
      && JSON.stringify(totals) === JSON.stringify(derived), { totals, derived, outcomes: outcomes.map(({ status, handedOut }) => ({ status, handedOut })) });
  console.log(JSON.stringify({ mintCheck: totals }));
  hook = undefined; userTransition = undefined; serviceTransition = undefined;
  // ---- N4: refused write and foreign-uid collision both deny ----
  const n4 = (await natkeys(kv)).length;
  hook = async () => { throw new Error("instrument: store refused"); };
  check("N4 a refused record write is DENIED (no JWT released)", (await tryConnect(bearerW)) === "denied");
  check("N4 the refused write left no row", (await natkeys(kv)).length === n4);
  const foreignRow: NativeIssuanceRecord = { v: 1, space, owner: OWNER, actor: "worker", lifecycleUid: mintLifecycleUid(), credentialId: w.credid, view: "agent", connId: "seeded", iat: 1, exp: 2 };
  let seededKey = "";
  hook = async (i) => { seededKey = i.userNkey; await kv.create(`natkey.${i.userNkey}`, enc(JSON.stringify(foreignRow))); return plane!.recordIssuance(i); };
  check("N4 a pre-existing row for the same broker key under a foreign uid makes the connect DENIED", (await tryConnect(bearerW)) === "denied");
  const seeded = seededKey ? await readNativeIssuance(kv, seededKey) : undefined;
  check("N4 the colliding row is unchanged (create-only, never overwritten)", seeded?.lifecycleUid === foreignRow.lifecycleUid && seeded.connId === "seeded");
  hook = undefined;

  // ---- direct plane recorder: foreign space and duplicate key refuse ----
  const tok = await validateUserToken(bearerW, { key: issuer.localKeySet(), issuer: ISS, audience: space });
  const userNkey = createUser().getPublicKey();
  const nowSec = Math.floor(Date.now() / 1000), where = { serverId: setup!.nc.info!.server_id, cid: setup!.nc.info!.client_id };
  let err = "";
  try { await plane.recordIssuance({ userNkey, token: { ...tok, space: `${space}-other` }, connId: "c", iat: nowSec, exp: nowSec + 300, connection: where }); } catch (e) { err = (e as Error).message; }
  check("D1 the plane recorder refuses a foreign-space token and writes nothing", err.includes("space") && (await readNativeIssuance(kv, userNkey)) === undefined, err);
  await plane.recordIssuance({ userNkey, token: tok, connId: "c", iat: nowSec, exp: nowSec + 300, connection: where });
  err = "";
  try { await plane.recordIssuance({ userNkey, token: { ...tok, act: { ...tok.act, lifecycleUid: mintLifecycleUid() } }, connId: "c", iat: nowSec, exp: nowSec + 300, connection: where }); } catch (e) { err = (e as Error).message; }
  check("D2 a second record for the same key refuses (create-only, any uid)", err !== "" && (await readNativeIssuance(kv, userNkey))?.lifecycleUid === w.uid, err);

  // ---- static absence ----
  const subs = new Set(minted.map((j) => String(decode(j).sub)));
  const rows = await natkeys(kv);
  const unreleased = [userNkey, seededKey, ...heldKeys, ...raceUnreleased].sort();
  check("S1 rows are exactly the released callout keys plus the unreleased and direct ones; no static connection has a row",
    JSON.stringify(rows.filter((k) => !subs.has(k))) === JSON.stringify(unreleased) && [...subs].every((k) => rows.includes(k)), { rows: rows.length, minted: subs.size });

  console.log(JSON.stringify({ natkeyRows: rows.length, mintedJwts: minted.length }));
  console.log(`\nNATIVE-ISSUANCE SMOKE ${fail === 0 ? "OK" : "FAILED"}  (${pass} passed, ${fail} failed)`);
  if (fail) process.exitCode = 1;
} catch (e) {
  fail++;
  const name = e instanceof Error ? e.name : `non-Error ${typeof e}`;
  const message = e instanceof Error ? e.message : String(e);
  const stack = e instanceof Error ? e.stack ?? "(no stack)" : "(non-Error value; no stack)";
  console.error(`  ✗ smoke crashed: name=${name} message=${JSON.stringify(message)} stack=${stack}`);
  process.exitCode = 1;
} finally {
  await plane?.close().catch(() => {});
  await writer?.close().catch(() => {});
  await setup?.close().catch(() => {});
  await calloutNc?.close().catch(() => {});
  srv.kill();
  await new Promise((r) => { if (srv.exitCode !== null || srv.signalCode !== null) return r(undefined); srv.once("exit", r); setTimeout(r, 3000); });
  rmSync(tmp, { recursive: true, force: true });
  releaseBroker();
}
