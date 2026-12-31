/**
 * Connection records live smoke (SPEC 10, "Connection records"): the authority plane and the callout
 * composed as the daemon composes them, on an owned broker with a system account for CONNZ.
 *
 *  R1 every admitted user-mode connection leaves exactly one record `conn.<uid>.<credid>.<serverId>.<cid>`
 *     whose serverId and cid are the broker's own CONNZ values for it, body `{"v":1}`;
 *  R2 the record exists before the callout answers, so before the client sees the connect succeed;
 *  R3 a record is create-only: an existing key is never overwritten;
 *  R4 the record carries a per-key TTL no shorter than the JWT's remaining lifetime;
 *  R5 a failed record write is a signed deny and nothing is admitted;
 *  R6 enumerating `conn.<uid>.<credid>.>` returns exactly that credential's pairs;
 *  R7 control: the session-caller connection receipt and the ordinary arm's other rows are unchanged;
 *  R8 a service-endpoint connection leaves exactly one record under the lifecycleUid and credentialId of
 *     the cred. row it was admitted under, and the sealed scanner returns exactly its pair;
 *  R9 a service admission whose cred. row is absent is a signed deny and writes no record (the bearer's
 *     credential is always a cred. root, so an epcred. credential cannot reach the key; see the notes);
 *  R10 a failed record write on the service-endpoint arm is a signed deny and nothing is admitted;
 *  R11 the bind check refuses a broker below NATS 2.12 and accepts 2.12.0 (per-key TTL needs 2.12);
 *  R12 the key's TTL follows the JWT's own exp, for a user credential and for a service one;
 *  M1 what the sealed scan returns for an expired, a purged and a deleted conn. row (printed as M1 lines), and that
 *     a purge marker written with a TTL of its own, as the natkey and session walks write it, expires to nothing;
 *  R13 the service callout writer's own credential writes the four-token record and is refused outside it;
 *  R14 listing one credential: an expired row is skipped; a DEL or a PURGE marker, a one-segment tail and
 *      a long tail whose last pair is no serverId.cid throw; a MaxAge reason on a non-empty body or
 *      beside a KV operation and an unknown marker reason throw; a longer dotted credential is skipped; a foreign-space scanner is refused;
 *  R15 a callout replica's store bind is refused on an auth stream whose allow_msg_ttl is off; the broker never reports it absent.
 *
 * The `hook` around plane.recordIssuance is instrumentation: it observes or pre-seeds around the
 * shipped recorder, which still performs every write. The service arm runs the shipped native
 * service callout over a fixture host assembled like service-access-callout.smoke.ts does.
 *
 * Run: pnpm smoke:connection-records   (needs nats-server on PATH; local-only)
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, headers, type NatsConnection, type ConnectionOptions } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { createUser } from "@nats-io/nkeys";
import {
  MEMBERSHIP_INBOX_PREFIX, connectionRecordKey, connzRequestSubject, contractDigest, createEndpointStreams, createSpaceAuth,
  endpointRegistrationBarrier, epAuthBucket, isReachable, mintLifecycleUid, mintMembershipObserverCreds, mintSessionId,
  newIdentity, recordsBucket, registerServiceInstance, serverConfig, serviceEndpointActor, sessionLedgerKey, sessionsBucket, standaloneConnectOpts,
  type KickTarget, type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import {
  calloutPermissions, createCalloutAuth, createUserTokenIssuer, deriveOwnerToken, generateSigningKey,
  grantManagedActor, ledgerAclResolver, newActorToken, openAuthAuthorityPlane, startAuthCallout,
} from "../src/index.js";
import type { StartAuthCalloutOpts } from "../src/callout.js";
import { calloutReplicaGrants, openAuthorityClient, serviceCalloutWriterGrants } from "../src/authority-client.js";
import { openConnectReader } from "../src/connect-reader.js";
import { listConnectionRecords, recordConnection } from "../src/connection-records.js";
import { credRowKey } from "../src/credential-ledger.js";
import { openLifecycleRegistry, registryStores } from "../src/lifecycle-registry.js";
import { makeLedgerScannerOverConnection, type RawScanEntry } from "../src/ledger-scanner.js";
import { createNativeServiceCalloutAuthority } from "../src/native-service-callout.js";
import { approveNativeServiceGate, createPendingServiceGate, markNativeServiceActivated, readNativeServiceGate } from "../src/native-service-gate.js";
import { bindNativeServiceName, nativeServiceNameAuthority } from "../src/native-service-name.js";
import { recordSessionConnection } from "../src/session-connections.js";
import type { NativeIssuance } from "../src/native-issuance.js";
import { validateUserToken } from "../src/token.js";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const enc = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => { if (cond) { pass++; console.log(`  ✓ ${name}`); } else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); } };

const space = `connrec-${randomUUID().slice(0, 8)}`;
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
const minted: string[] = [];
const open: NatsConnection[] = [];
const clients: Array<{ close(): Promise<void> }> = [];

/** One connect through the callout. A refusal is `undefined`; any other failure is the smoke's. */
async function admit(bearer: string): Promise<NatsConnection | undefined> {
  try {
    const nc = await connect({ servers: SERVERS, reconnect: false, ...(standaloneConnectOpts({ bearer, sentinelCreds: callout.sentinelCreds, tls: false }) as Partial<ConnectionOptions>) });
    open.push(nc);
    return nc;
  } catch (e) {
    if (/authorization|authentication/i.test((e as Error)?.message ?? "")) return undefined;
    throw e;
  }
}
const brokerId = (nc: NatsConnection): { serverId: string; cid: number } => ({ serverId: nc.info?.server_id ?? "", cid: nc.info?.client_id ?? 0 });
const expSeconds = (jwt: string): number => {
  const claims: { exp?: unknown } = JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString("utf8"));
  if (typeof claims.exp !== "number") throw new Error("the minted JWT carries no exp");
  return claims.exp;
};

let plane: Awaited<ReturnType<typeof openAuthAuthorityPlane>> | undefined;
let calloutNc: NatsConnection | undefined;
let setup: Awaited<ReturnType<typeof openAuthorityClient>> | undefined;
try {
  let up = false;
  for (let i = 0; i < 50; i++) { if (await isReachable(SERVERS)) { up = true; break; } await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
  setup = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:smoke-streams:${space}`, grants: (id) => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: quiet });
  const jsm = await jetstreamManager(setup.nc);
  await createEndpointStreams(jsm, new Kvm(setup.nc), space);
  plane = await openAuthAuthorityPlane({ server: SERVERS, space, dir, identityRoot: dir, dataAccount, log: quiet });
  const kv = await new Kvm(setup.nc).open(epAuthBucket(space)); // instrumentation: full-grant test reader
  const observerCreds = await mintMembershipObserverCreds(auth, newIdentity());

  /** The broker's own account CONNZ: its server id and every connection id it lists. */
  const connz = async (): Promise<{ serverId: string; cids: Set<number> }> => {
    const obs = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(observerCreds)), inboxPrefix: MEMBERSHIP_INBOX_PREFIX, maxReconnectAttempts: 0 });
    try {
      const reply = await obs.request(connzRequestSubject(auth.account.pub), enc(JSON.stringify({ auth: true, limit: 1024 })), { timeout: 3000 });
      const body = reply.json<{ server?: { id?: string }; data?: { connections?: Array<{ cid?: number }> } }>();
      return { serverId: body.server?.id ?? "", cids: new Set((body.data?.connections ?? []).flatMap((c) => (typeof c.cid === "number" ? [c.cid] : []))) };
    } finally { await obs.close(); }
  };
  interface ConnRecord { key: string; uid: string; credid: string; serverId: string; cid: string }
  const records = async (filter = "conn.>"): Promise<ConnRecord[]> => {
    const out: ConnRecord[] = [];
    for await (const key of await kv.keys(filter)) {
      const p = key.split(".");
      out.push({ key, uid: p[1] ?? "", credid: p.slice(2, -2).join("."), serverId: p[p.length - 2] ?? "", cid: p[p.length - 1] ?? "" });
    }
    return out.sort((a, b) => (a.key < b.key ? -1 : 1));
  };
  const pairs = (rows: ConnRecord[]) => rows.map((r) => `${r.serverId}.${r.cid}`).sort();
  const sessionConns = async (): Promise<number> => { const keys: string[] = []; for await (const k of await kv.keys("sessionconn.>")) keys.push(k); return keys.length; };
  const ttlOf = async (key: string): Promise<string | null | undefined> => {
    try {
      const m = await jsm.streams.getMessage(`KV_${epAuthBucket(space)}`, { last_by_subj: `$KV.${epAuthBucket(space)}.${key}` });
      return m?.header?.get("Nats-TTL");
    } catch (e) {
      if ((e as { code?: unknown }).code !== 10037) throw e;
      return undefined;
    }
  };

  const grant = async (actor: string) => {
    const uid = mintLifecycleUid();
    grantManagedActor(dir, { custody: { kind: "foreground" }, owner: OWNER, actor, scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"], tokenHash: newActorToken().tokenHash, lifecycleUid: uid });
    return { uid, actor, credid: await plane!.mintConnectCredential({ owner: OWNER, actor, lifecycleUid: uid }) };
  };
  const key = await generateSigningKey();
  const issuer = createUserTokenIssuer({ issuer: ISS, key });
  const bearerOf = (g: { uid: string; actor: string; credid: string }) => issuer.issue({ owner: OWNER, space, actor: g.actor, scope: ["spawn"], lifecycleUid: g.uid, credentialId: g.credid });

  let hook: ((i: NativeIssuance) => Promise<void>) | undefined;
  calloutNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  const calloutOpts: StartAuthCalloutOpts = {
    xkeySeed: callout.xkey.seed,
    authAccount: { pub: callout.account.pub, signingSeed: callout.account.signingSeed },
    dataAccount, space, token: { key: issuer.localKeySet(), issuer: ISS },
    authorizeActor: plane.authorizeConnect,
    permissionsFor: calloutPermissions(ledgerAclResolver(dir, plane.links)),
    recordIssuance: (i) => (hook ? hook(i) : plane!.recordIssuance(i)),
    onMint: ({ jwt }) => { minted.push(jwt); },
    log: quiet,
  };
  startAuthCallout(calloutNc as never, calloutOpts);
  await calloutNc.flush();

  const w = await grant("worker"), p = await grant("peer");
  const bearerW = await bearerOf(w), bearerP = await bearerOf(p);

  // ---- R2 (first admission): the record is there while the callout still holds its answer ----
  let inHook = -1;
  hook = async (i) => { await plane!.recordIssuance(i); inHook = (await records(`conn.${w.uid}.>`)).length; };
  const t0 = Math.floor(Date.now() / 1000);
  const w1 = await admit(bearerW);
  const t1 = Math.floor(Date.now() / 1000);
  hook = undefined;
  check("R2 the first connect is admitted", w1 !== undefined);
  check("R2 exactly one record for the lifecycle existed before the callout answered", inHook === 1, inHook);
  check("R2 and it is still the only one when the client sees the connect succeed", (await records(`conn.${w.uid}.>`)).length === 1);

  const w2 = await admit(bearerW), w3 = await admit(bearerW), p1 = await admit(bearerP), p2 = await admit(bearerP);
  const wLive = [w1, w2, w3].flatMap((nc) => (nc ? [nc] : [])), pLive = [p1, p2].flatMap((nc) => (nc ? [nc] : []));
  check("R1 five connections are admitted (three of one credential, two of another)", wLive.length === 3 && pLive.length === 2);

  // ---- R1: one record per connection, parts equal to the broker's CONNZ values ----
  const z = await connz();
  const rows = await records();
  check("R1 five admissions leave exactly five records, no more", rows.length === 5, rows.map((r) => r.key));
  const slots = [[w, w1], [w, w2], [w, w3], [p, p1], [p, p2]] as const;
  for (const [i, [who, nc]] of slots.entries()) {
    const id = nc ? brokerId(nc) : undefined;
    const mine = id ? rows.filter((r) => r.uid === who.uid && r.credid === who.credid && r.serverId === z.serverId && r.cid === String(id.cid)) : [];
    const name = id ? `R1 ${who.actor} connection ${id.cid}: CONNZ lists it under this server and exactly one record carries its coordinates`
      : `R1 ${who.actor} slot ${i + 1}: the connect was refused, so no CONNZ entry or record carries its coordinates`;
    check(name, id !== undefined && z.cids.has(id.cid) && z.serverId === id.serverId && mine.length === 1, { cid: id?.cid, connz: z.serverId, mine: mine.length });
  }
  const bodies = await Promise.all(rows.map(async (r) => (await kv.get(r.key))?.string()));
  check("R1 every record body is {\"v\":1}", rows.length > 0 && bodies.every((b) => b === JSON.stringify({ v: 1 })), bodies);

  // ---- R4: the per-key TTL covers the JWT's remaining lifetime at admission ----
  const first = rows.find((r) => w1 && r.cid === String(brokerId(w1).cid));
  const ttl = first ? await ttlOf(first.key) : undefined;
  const seconds = /^(\d+)s$/.exec(ttl ?? "");
  const jwtExp = minted[0] === undefined ? 0 : expSeconds(minted[0]);
  check("R4 the first connection's record carries a per-key TTL in seconds", seconds !== null, ttl);
  check("R4 that TTL is no shorter than the JWT's remaining lifetime at admission", seconds !== null && Number(seconds[1]) >= jwtExp - t1 && jwtExp > t0, { ttl, jwtExp, t0, t1 });

  // ---- R6: enumeration of one credential returns exactly its pairs ----
  const wRows = await records(`conn.${w.uid}.${w.credid}.>`), pRows = await records(`conn.${p.uid}.${p.credid}.>`);
  check("R6 enumerating the first credential returns exactly its three {serverId, cid} pairs",
    JSON.stringify(pairs(wRows)) === JSON.stringify(wLive.map((nc) => `${z.serverId}.${brokerId(nc).cid}`).sort()), pairs(wRows));
  check("R6 enumerating the second credential returns exactly its two pairs",
    JSON.stringify(pairs(pRows)) === JSON.stringify(pLive.map((nc) => `${z.serverId}.${brokerId(nc).cid}`).sort()), pairs(pRows));
  check("R6 another lifecycle's enumeration returns none", (await records(`conn.${mintLifecycleUid()}.${w.credid}.>`)).length === 0);
  check("R6 one lifecycle with another credential's id returns none", (await records(`conn.${w.uid}.${p.credid}.>`)).length === 0);

  // ---- R3 and R5: a colliding key is never overwritten, and the failed write is a signed deny ----
  // The next connection the broker accepts takes the next client id: a probe shows which one, so the
  // collision is staged at the exact coordinates the callout request will carry, by no hook.
  const s = await grant("seeded");
  const bearerS = await bearerOf(s);
  const seedBody = JSON.stringify({ v: 1, seeded: true });
  // Nothing else may connect between the probe and the admission, or the ids would shift.
  const cidsBefore = [...(await connz()).cids].sort((a, b) => a - b);
  const probe = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(observerCreds)), inboxPrefix: MEMBERSHIP_INBOX_PREFIX, maxReconnectAttempts: 0 });
  open.push(probe);
  const next = brokerId(probe);
  const seededKey = `conn.${s.uid}.${s.credid}.${next.serverId}.${next.cid + 1}`;
  const seeded = await kv.create(seededKey, enc(seedBody));
  const refused = await admit(bearerS);
  const after = await kv.get(seededKey);
  const cidsAfter = [...(await connz()).cids].sort((a, b) => a - b);
  check("R3 the colliding record is byte-identical afterwards and still at its first revision (create-only, never overwritten)", after?.string() === seedBody && after.revision === seeded, after?.revision);
  check("R5 a failed record write is a signed deny: the connect is refused", refused === undefined);
  check("R5 nothing was admitted: CONNZ lists the same connections as before and the lifecycle has no record but the colliding one",
    JSON.stringify(cidsAfter) === JSON.stringify(cidsBefore) && JSON.stringify((await records(`conn.${s.uid}.>`)).map((r) => r.key)) === JSON.stringify([seededKey]), { cidsBefore, cidsAfter });

  // ---- R7: the session-caller receipt and the ordinary arm's other rows are unchanged ----
  check("R7 five ordinary admissions wrote no session connection receipt", (await sessionConns()) === 0);
  const sessionId = mintSessionId(), sessionUid = mintLifecycleUid(), sessionActor = "terminal";
  const sessions = await new Kvm(setup.nc).open(sessionsBucket(space));
  await sessions.create(sessionLedgerKey(sessionId), JSON.stringify({ sessionId, holder: { principal: `${OWNER}.${sessionActor}`, lifecycleUid: sessionUid }, state: "active", exp: Date.now() + 60_000 }));
  const sessionBearer = await issuer.issue({ owner: OWNER, space, actor: sessionActor, scope: [], view: "session-caller", lifecycleUid: sessionUid, credentialId: "session_fixture",
    session: { endpoint: "manager", sessionId, epoch: 1, exp: Math.floor(Date.now() / 1000) + 600 } });
  const sessionToken = await validateUserToken(sessionBearer, { key: issuer.localKeySet(), issuer: ISS, audience: space });
  const userNkey = createUser().getPublicKey();
  const conn = brokerId(setup.nc);
  const connsBefore = (await records()).length;
  await recordSessionConnection(kv, { userNkey, token: sessionToken, connId: "session_fixture", iat: 10, exp: 20, connection: conn }, { jsm, space, secret: dataAccount.signingSeed });
  const receipt = (await kv.get(`sessionconn.${userNkey}`))?.json<{ v?: number; row?: { connection?: { serverId?: string; cid?: number }; lifecycleUid?: string }; mac?: string }>();
  check("R7 a session-caller connection still leaves exactly one signed sessionconn receipt", (await sessionConns()) === 1 && receipt?.v === 1 && typeof receipt.mac === "string");
  check("R7 the receipt still names the broker coordinates and the holder's lifecycle", receipt?.row?.connection?.serverId === conn.serverId && receipt.row.connection.cid === conn.cid && receipt.row.lifecycleUid === sessionUid);
  check("R7 recording the session receipt writes no connection record itself", (await records()).length === connsBefore);

  // ---- R12 (user credential): the key's TTL follows this JWT's own exp, and this lifetime is not the default ----
  const TOLERANCE_S = 5, SLACK_S = 2;
  const ttlSeconds = async (key: string): Promise<number | undefined> => { const m = /^(\d+)s$/.exec((await ttlOf(key)) ?? ""); return m ? Number(m[1]) : undefined; };
  const checkTtl = async (label: string, key: string | undefined, jwt: string | undefined, t0: number, t1: number) => {
    const ttl = key === undefined ? undefined : await ttlSeconds(key);
    const exp = jwt === undefined ? 0 : expSeconds(jwt);
    check(`${label}: the record carries a per-key TTL in whole seconds`, ttl !== undefined, ttl);
    check(`${label}: the TTL is at least the JWT's own exp minus now`, ttl !== undefined && ttl >= exp - t1, { ttl, exp, t1 });
    check(`${label}: the TTL is at most that plus ${TOLERANCE_S}s and ${SLACK_S}s of slack`, ttl !== undefined && ttl <= exp - t0 + TOLERANCE_S + SLACK_S, { ttl, exp, t0 });
  };
  const sh = await grant("short");
  const shortBearer = await issuer.issue({ owner: OWNER, space, actor: sh.actor, scope: ["spawn"], lifecycleUid: sh.uid, credentialId: sh.credid, ttlSec: 120 });
  const shortFrom = minted.length, u0 = Math.floor(Date.now() / 1000);
  const shortConn = await admit(shortBearer);
  const u1 = Math.floor(Date.now() / 1000);
  const shortRows = await records(`conn.${sh.uid}.${sh.credid}.>`), shortJwt = minted[shortFrom];
  check("R12 the 120 s credential is admitted and leaves exactly one record", shortConn !== undefined && shortRows.length === 1, shortRows.map((r) => r.key));
  check("R12 its JWT lifetime differs from the default (at most 120 s, not the 900 s cap)", shortJwt !== undefined && expSeconds(shortJwt) - u0 <= 120, shortJwt === undefined ? undefined : expSeconds(shortJwt) - u0);
  await checkTtl("R12 user credential", shortRows[0]?.key, shortJwt, u0, u1);

  // ---- M1 and R14: what an expired, a deleted and a purged conn. row leaves, and how listing treats each ----
  const ledger = makeLedgerScannerOverConnection(setup.nc, space);
  const BODY1 = enc(JSON.stringify({ v: 1 }));
  const family = () => ({ uid: mintLifecycleUid(), credid: mintLifecycleUid() });
  type Family = ReturnType<typeof family>;
  type HeaderRows = Array<[string, string]>;
  const headersOf = async (key: string): Promise<HeaderRows | undefined> => {
    try {
      const m = await jsm.streams.getMessage(`KV_${epAuthBucket(space)}`, { last_by_subj: `$KV.${epAuthBucket(space)}.${key}` });
      const hdr = m?.header;
      return hdr ? hdr.keys().map((k): [string, string] => [k, hdr.get(k)]) : undefined;
    } catch (e) {
      if ((e as { code?: unknown }).code !== 10037) throw e;
      return undefined;
    }
  };
  const header = (h: HeaderRows | undefined, name: string): string | undefined => h?.find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
  const printHeaders = (label: string, h: HeaderRows | undefined) => {
    if (!h) console.log(`  M1 ${label}: no stored message`);
    else for (const [k, v] of [...h].sort()) console.log(`  M1 ${label} header ${k}=${v}`);
  };
  const observed = (e: RawScanEntry): string => `cid=${e.key.split(".").pop()} op=${e.op ?? "none"} reason=${e.markerReason ?? "none"} bytes=${e.data.length}`;
  const printScan = async (label: string, f: Family) => {
    const entries = await ledger.scanConnectionRecords(f.uid, f.credid);
    console.log(`  M1 ${label}: scan returned ${entries.length} entries`);
    for (const e of entries) console.log(`  M1 ${label}: ${observed(e)}`);
    return entries;
  };
  const printListing = async (label: string, f: Family, r: { targets: KickTarget[] | undefined; error: string | undefined }) => {
    for (const e of await ledger.scanConnectionRecords(f.uid, f.credid))
      console.log(`  R14 ${label}: ${observed(e)} -> ${r.error === undefined ? `listed ${r.targets?.length ?? 0}` : `threw ${JSON.stringify(r.error)}`}`);
  };
  const listing = async (f: Family, scanner: Parameters<typeof listConnectionRecords>[0] = ledger) => {
    try { return { targets: await listConnectionRecords(scanner, f.uid, f.credid, space), error: undefined }; }
    catch (e) { return { targets: undefined, error: e instanceof Error ? e.message : String(e) }; }
  };
  const fe = family(), fd = family(), fp = family(), ft = family();
  const expKey = connectionRecordKey(fe.uid, fe.credid, z.serverId, 7001), liveKey = connectionRecordKey(fe.uid, fe.credid, z.serverId, 7002);
  const delKey = connectionRecordKey(fd.uid, fd.credid, z.serverId, 7003), purKey = connectionRecordKey(fp.uid, fp.credid, z.serverId, 7004);
  await kv.create(expKey, BODY1, "1s");
  await kv.create(liveKey, BODY1, "600s");
  await kv.create(delKey, BODY1); await kv.delete(delKey);
  await kv.create(purKey, BODY1); await kv.purge(purKey);
  const ttlPurKey = connectionRecordKey(ft.uid, ft.credid, z.serverId, 7005);
  await kv.create(ttlPurKey, BODY1); await kv.purge(ttlPurKey, { ttl: "2s" });
  const ttlPurged = await headersOf(ttlPurKey);
  let expHeaders: HeaderRows | undefined;
  for (let i = 0; i < 30; i++) {
    expHeaders = await headersOf(expKey);
    if (expHeaders === undefined || header(expHeaders, "KV-Operation") || header(expHeaders, "Nats-Marker-Reason")) break;
    await wait(500);
  }
  const delHeaders = await headersOf(delKey), purHeaders = await headersOf(purKey);
  const expScan = await printScan("expired entry", fe);
  await printScan("deleted entry", fd);
  await printScan("purged entry", fp);
  printHeaders("expired row", expHeaders); printHeaders("deleted row", delHeaders); printHeaders("purged row", purHeaders);
  const expEntries = expScan.filter((e) => e.key === expKey), expEntry = expEntries[0];
  check("M1 an expired conn. row is one entry in the scan: op none, marker reason MaxAge, 0 bytes",
    expEntries.length === 1 && expEntry?.op === undefined && expEntry?.markerReason === "MaxAge" && expEntry?.data.length === 0, expEntries);
  check("M1 the expiry marker names its cause in Nats-Marker-Reason", header(expHeaders, "Nats-Marker-Reason") === "MaxAge", expHeaders);
  check("M1 a kv.purge marker is KV-Operation PURGE and its reason is not MaxAge", header(purHeaders, "KV-Operation") === "PURGE" && header(purHeaders, "Nats-Marker-Reason") !== "MaxAge", purHeaders);
  check("M1 a kv.delete marker is KV-Operation DEL and its reason is not MaxAge", header(delHeaders, "KV-Operation") === "DEL" && header(delHeaders, "Nats-Marker-Reason") !== "MaxAge", delHeaders);

  let ttlPurgedLater = ttlPurged;
  for (let i = 0; i < 30 && ttlPurgedLater !== undefined && header(ttlPurgedLater, "KV-Operation"); i++) {
    await wait(500);
    ttlPurgedLater = await headersOf(ttlPurKey);
  }
  const ttlPurScan = await printScan("purge marker with a TTL, after it", ft);
  check("M1 a purge marker written with a TTL is there first and expires to nothing, with no MaxAge entry",
    header(ttlPurged, "KV-Operation") === "PURGE" && ttlPurgedLater === undefined && ttlPurScan.length === 0, { ttlPurged, ttlPurgedLater, ttlPurScan });

  const expired = await listing(fe);
  check("R14 listing skips an expired row and returns the live one", JSON.stringify(expired.targets) === JSON.stringify([{ serverId: z.serverId, cid: 7002 }]), expired);
  await printListing("expired row", fe, expired);
  const deleted = await listing(fd), purged = await listing(fp);
  await printListing("deleted row", fd, deleted); await printListing("purged row", fp, purged);
  check("R14 a kv.delete of a row makes the list throw", deleted.error !== undefined, deleted);
  check("R14 a kv.purge of a row makes the list throw", purged.error !== undefined, purged);
  const foreign = await listing(fe, makeLedgerScannerOverConnection(setup.nc, `${space}-other`));
  check("R14 a scanner bonded to another space is refused by its space bond", foreign.error?.includes("is bonded to space") === true, foreign);
  const handAssembled = await listing(fe, { ...ledger, scanConnectionRecords: async () => [] });
  check("R14 a hand-assembled scanner is refused as not built by the scanner module", handAssembled.error?.includes("was not built by") === true, handAssembled);
  const fl = family(), f1 = family(), f3 = family();
  await kv.create(connectionRecordKey(fl.uid, fl.credid, z.serverId, 7201), BODY1);
  await kv.create(`conn.${fl.uid}.${fl.credid}.ext.${z.serverId}.7202`, BODY1);
  await kv.create(`conn.${f1.uid}.${f1.credid}.corrupt`, BODY1);
  await kv.create(`conn.${f3.uid}.${f3.credid}.ext.notaserver.5`, BODY1);
  const longer = await listing(fl);
  check("R14 a longer dotted credential's record is skipped, not thrown on", JSON.stringify(longer.targets) === JSON.stringify([{ serverId: z.serverId, cid: 7201 }]), longer);
  const oneSegment = await listing(f1), badPair = await listing(f3);
  check("R14 a one-segment tail throws", oneSegment.error !== undefined, oneSegment);
  check("R14 a three-segment tail whose last pair is not a serverId.cid throws", badPair.error !== undefined, badPair);
  const setupJs = jetstream(setup.nc);
  const forgedRow = async (cid: number, reason: string, body = BODY1, op?: string): Promise<Family> => {
    const f = family(), hdr = headers();
    hdr.set("Nats-Marker-Reason", reason);
    if (op) hdr.set("KV-Operation", op);
    await setupJs.publish(`$KV.${epAuthBucket(space)}.${connectionRecordKey(f.uid, f.credid, z.serverId, cid)}`, body, { headers: hdr });
    return f;
  };
  const fm = await forgedRow(7301, "MaxAge"), fo = await forgedRow(7302, "Bogus");
  const forgedMaxAge = await listing(fm), forgedOther = await listing(fo);
  await printListing("forged MaxAge row", fm, forgedMaxAge); await printListing("forged unknown reason row", fo, forgedOther);
  check("R14 a MaxAge marker reason on a non-empty body throws, naming the empty marker it is not", forgedMaxAge.error?.includes("not an empty marker") === true, forgedMaxAge);
  const fk = await forgedRow(7303, "MaxAge", new Uint8Array(), "PURGE"), forgedOp = await listing(fk);
  await printListing("forged MaxAge row with an operation", fk, forgedOp);
  check("R14 an empty MaxAge marker that also names a KV operation throws", forgedOp.error?.includes("not an empty marker") === true, forgedOp);
  check("R14 an unknown marker reason throws, naming it", forgedOther.error?.includes("marker reason \"Bogus\"") === true, forgedOther);

  // ---- R11: the bind check refuses a broker below NATS 2.12 and accepts 2.12.0 ----
  const setupNc = setup.nc;
  const reporting = (version: string): NatsConnection => new Proxy(setupNc, {
    get: (target, prop) => {
      if (prop === "info") return { ...target.info, version };
      const value: unknown = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const bindError = async (version: string): Promise<string | undefined> => {
    try { await openLifecycleRegistry(reporting(version), space); return undefined; } catch (e) { return e instanceof Error ? e.message : String(e); }
  };
  const below = await bindError("2.11.9"), atFloor = await bindError("2.12.0");
  check("R11 the bind check refuses a server that reports 2.11.9", below !== undefined, below);
  check("R11 and the refusal names the 2.12 floor", below !== undefined && below.includes("2.12"), below);
  check("R11 the bind check accepts a server that reports 2.12.0", atFloor === undefined, atFloor);

  // ---- R15: a callout replica's store bind refuses an auth stream whose per-key TTL is off ----
  const noTtl = `${space}-nottl`, kvm = new Kvm(setup.nc);
  await kvm.create(recordsBucket(noTtl), { allow_direct: true });
  await kvm.create(epAuthBucket(noTtl), { allow_direct: false });
  const replica = await openAuthorityClient({ server: SERVERS, space: noTtl, dataAccount, label: `cotal:smoke-replica-store:${noTtl}`,
    grants: (id) => calloutReplicaGrants(noTtl, id), log: quiet });
  clients.push(replica);
  let noTtlBind: string | undefined;
  try { await openLifecycleRegistry(replica.nc, noTtl); } catch (e) { noTtlBind = e instanceof Error ? e.message : String(e); }
  check("R15 a callout replica's store bind on an auth stream with allow_msg_ttl off is refused, naming allow_msg_ttl", noTtlBind?.includes("allow_msg_ttl") === true, noTtlBind);
  const noTtlCfg = (await (await jetstreamManager(setup.nc)).streams.info(`KV_${epAuthBucket(noTtl)}`)).config as { allow_msg_ttl?: boolean };
  console.log(`  R15 the auth stream of ${noTtl} reads back allow_msg_ttl=${String(noTtlCfg.allow_msg_ttl)}; the bind said ${JSON.stringify(noTtlBind)}`);
  check("R15 the broker reads a store created without markerTTL back as allow_msg_ttl=false, never absent, and the refusal names allow_msg_ttl=false",
    noTtlCfg.allow_msg_ttl === false && noTtlBind?.includes("allow_msg_ttl=false") === true, { cfg: noTtlCfg.allow_msg_ttl, noTtlBind });

  // ---- the service-endpoint arm: a fixture host assembled as service-access-callout.smoke.ts does ----
  await calloutNc.close();
  const svcOwner = `u_${"a".repeat(26)}`, instanceId = "i".repeat(32), endpoint = "org.example.orders";
  const identity = { accountPublicKey: auth.account.pub, space, owner: svcOwner, endpoint, instanceId };
  const svcActor = serviceEndpointActor(identity), svcUid = mintLifecycleUid(), rootCredentialId = mintLifecycleUid();
  const reg = await openLifecycleRegistry(setupNc, space), stores = registryStores(reg);
  const jsonBytes = (v: unknown) => enc(JSON.stringify(v));
  const custody = { v: 1, kind: "native-service-uid", native: { accountPublicKey: auth.account.pub, space, lifecycleUid: svcUid },
    assignment: { owner: svcOwner, actor: svcActor, endpoint, instanceId, duty: "serve" },
    creation: { operationId: mintLifecycleUid(), requestDigest: contractDigest({ syntheticFixture: true }) } };
  const mirror = { v: 1, uidDigest: contractDigest(custody) };
  await stores.recordsKv.create(`uid.${svcUid}`, jsonBytes(custody));
  await stores.recordsKv.create(`lifecycle.${svcOwner}.${svcActor}`, jsonBytes({ owner: svcOwner, actor: svcActor, lifecycleUid: svcUid, managerInstance: instanceId,
    processEpoch: 1, state: "active", currentCredentialId: rootCredentialId, serviceCustody: mirror }));
  await stores.authKv.create(`gate.${svcUid}`, jsonBytes({ lifecycleUid: svcUid, state: "open", generation: 1, serviceCustody: mirror }));
  await stores.authKv.create(credRowKey(svcUid, rootCredentialId), jsonBytes({ credentialId: rootCredentialId, holderPrincipal: `${svcOwner}.${svcActor}`,
    lifecycleUid: svcUid, sourceChain: ["root"], state: "active", exp: Date.now() + 600_000, serviceCustody: mirror }));
  const binding = { ...identity, lifecycleUid: svcUid, assignmentDigest: mirror.uidDigest };
  const name = await bindNativeServiceName(reg, identity, { v: 1, kind: "service-endpoint-host", operation: "name-bind", requestId: "a".repeat(32),
    granter: { kind: "operator", auditId: "fixture-operator" }, input: { endpoint, owner: svcOwner, expectedRevision: 0, claimReference: "fixture-namespace" } });
  let gate = await createPendingServiceGate(reg, binding);
  gate = await approveNativeServiceGate(reg, binding, { expectedRevision: gate.revision, rootCredentialId,
    approvalDigest: contractDigest({ approval: binding.assignmentDigest }), nameAuthorityRevision: name.revision, approvalExpiresAt: null, callerCeiling: [] });
  const schema = { type: "object" }, document = { urn: endpoint, revision: 1, attributes: [], events: [], commands: [{ name: "read",
    class: "ephemeral", targeted: false, capability: "orders.read", inputDigest: contractDigest(schema), outputDigest: contractDigest(schema) }] };
  const manifest = { v: 1, root: contractDigest(document), members: [] };
  const artifacts = new Map([schema, document, manifest].map((artifact) => [contractDigest(artifact), artifact]));
  const readClusterArtifact = (digest: string) => artifacts.get(digest);
  await registerServiceInstance(stores.recordsKv, { space, instanceId, spec: { endpoint, owner: svcOwner, clusterDigests: [contractDigest(manifest)], protocol: { v: 1 } },
    registrant: { owner: svcOwner }, authority: nativeServiceNameAuthority(reg, identity), readClusterArtifact,
    barrier: endpointRegistrationBarrier(stores.authKv, space, { endpoint, instanceId, opId: mintLifecycleUid(),
      serviceRegistration: { requestId: "b".repeat(32), requestDigest: contractDigest({ registration: manifest }) } }) });
  gate = (await readNativeServiceGate(reg, binding))!;
  const stamp = gate.row.serviceAuthority.registration!;
  const witness: ServiceRegistrationWitness = { accountPublicKey: auth.account.pub, space, endpoint, instanceId,
    principal: { owner: svcOwner, actor: svcActor, lifecycleUid: svcUid }, rootCredentialId, approvalDigest: gate.row.serviceAuthority.approvalDigest!,
    processEpoch: gate.row.processEpoch, registrationRevision: gate.row.registrationRevision, nameAuthorityRevision: name.revision,
    registrationRequestId: stamp.requestId, registrationProof: stamp.registrationProof };
  await markNativeServiceActivated(reg, binding, { expectedRevision: gate.revision, witness });
  const reader = await openConnectReader(setupNc, space);
  const serviceWriter = await openAuthorityClient({ server: SERVERS, space, dataAccount, label: `cotal:smoke-service-callout:${space}`,
    grants: (id) => serviceCalloutWriterGrants(space, id), log: quiet });
  clients.push(serviceWriter);
  const serviceAuthority = createNativeServiceCalloutAuthority({ registry: await openLifecycleRegistry(serviceWriter.nc, space), reader: () => reader, dataAccount, resolveAssignment: async () => binding,
    readClusterArtifact, assertOpen: () => {} });
  calloutNc = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(callout.calloutCreds)) });
  startAuthCallout(calloutNc as never, { ...calloutOpts, serviceAuthority });
  await calloutNc.flush();
  const svcBearer = (seconds: number) => issuer.issueServiceAccess({ witness, expiresAt: Math.floor(Date.now() / 1000) + seconds });

  // ---- R8 and R12 (service credential): one admission, one record under the cred. row's own pair, TTL from its exp ----
  const svcFrom = minted.length, s0 = Math.floor(Date.now() / 1000);
  const svc1 = await admit(await svcBearer(30));
  const s1 = Math.floor(Date.now() / 1000);
  const svcId = svc1 ? brokerId(svc1) : { serverId: "", cid: 0 };
  check("R8 the service-endpoint connection is admitted and released exactly one mint", svc1 !== undefined && minted.length === svcFrom + 1, minted.length - svcFrom);
  const svcRows = await records(`conn.${svcUid}.>`), only = svcRows[0];
  const credRow = only === undefined ? undefined : (await kv.get(credRowKey(only.uid, only.credid)))?.json<{ lifecycleUid?: string; credentialId?: string }>();
  const expectedKey = svc1 ? connectionRecordKey(svcUid, rootCredentialId, svcId.serverId, svcId.cid) : undefined;
  check("R8 exactly one record exists, keyed by the lifecycleUid and credentialId of the cred. row it was admitted under",
    svcRows.length === 1 && only?.key === expectedKey
      && credRow?.lifecycleUid === svcUid && credRow.credentialId === rootCredentialId, svcRows.map((r) => r.key));
  const scanner = makeLedgerScannerOverConnection(setupNc, space);
  const listed = await listConnectionRecords(scanner, svcUid, rootCredentialId, space);
  check("R8 scanConnectionRecords for that credential returns exactly its one pair",
    listed.length === 1 && JSON.stringify(listed) === JSON.stringify([{ serverId: svcId.serverId, cid: svcId.cid }]), listed);
  await checkTtl("R12 service credential", only?.key, minted[svcFrom], s0, s1);

  // ---- R10: a failed record write on the service-endpoint arm is a signed deny ----
  const svcSeedBody = JSON.stringify({ v: 1, seeded: true });
  const svcCidsBefore = [...(await connz()).cids].sort((a, b) => a - b);
  const svcProbe = await connect({ servers: SERVERS, authenticator: credsAuthenticator(enc(observerCreds)), inboxPrefix: MEMBERSHIP_INBOX_PREFIX, maxReconnectAttempts: 0 });
  open.push(svcProbe);
  const svcNext = brokerId(svcProbe);
  const svcSeededKey = `conn.${svcUid}.${rootCredentialId}.${svcNext.serverId}.${svcNext.cid + 1}`;
  const svcSeeded = await kv.create(svcSeededKey, enc(svcSeedBody));
  const mintsAtR10 = minted.length;
  const svcRefused = await admit(await svcBearer(30));
  const svcAfter = await kv.get(svcSeededKey);
  const svcCidsAfter = [...(await connz()).cids].sort((a, b) => a - b);
  check("R10 a failed record write on the service-endpoint arm is a signed deny: the connect is refused", svcRefused === undefined);
  check("R10 nothing was admitted: CONNZ lists the same connections, no mint was released, and the lifecycle holds only its first record and the colliding one",
    JSON.stringify(svcCidsAfter) === JSON.stringify(svcCidsBefore) && minted.length === mintsAtR10
      && JSON.stringify((await records(`conn.${svcUid}.>`)).map((r) => r.key).sort()) === JSON.stringify([only?.key, svcSeededKey].sort()), { svcCidsBefore, svcCidsAfter });
  check("R10 the colliding record is byte-identical and still at its first revision", svcAfter?.string() === svcSeedBody && svcAfter.revision === svcSeeded, svcAfter?.revision);

  // ---- R9: no cred. row, no record. The epcred. key itself is not reachable (see NOTES-S1A3.md); the gone cred. row is. ----
  await stores.authKv.delete(credRowKey(svcUid, rootCredentialId));
  const mintsAtR9 = minted.length, recordsAtR9 = (await records(`conn.${svcUid}.>`)).length;
  const goneRefused = await admit(await svcBearer(30));
  check("R9 a service admission whose cred. row is gone is a signed deny", goneRefused === undefined);
  check("R9 it wrote no record and released no mint", minted.length === mintsAtR9 && (await records(`conn.${svcUid}.>`)).length === recordsAtR9 && recordsAtR9 === 2, { recordsAtR9 });

  // ---- R13: the service callout writer's own credential writes the record, and only inside its four-token pattern ----
  const writerKv = await new Kvm(serviceWriter.nc).open(epAuthBucket(space));
  const writerToken = await validateUserToken(await svcBearer(30), { key: issuer.localKeySet(), issuer: ISS, audience: space });
  const written = { serverId: svcId.serverId, cid: 990001 };
  let writerError: string | undefined;
  try { await recordConnection(writerKv, { space, token: writerToken, connection: written, exp: Math.floor(Date.now() / 1000) + 60 }); }
  catch (e) { writerError = e instanceof Error ? e.message : String(e); }
  check("R13 the service callout writer's own credential writes the connection record", writerError === undefined && (await kv.get(connectionRecordKey(svcUid, rootCredentialId, written.serverId, written.cid))) !== null, writerError);
  const outsideKey = `conn.${svcUid}.${rootCredentialId}.extra.${svcId.serverId}.990002`;
  let outsideError: string | undefined;
  try { await writerKv.create(outsideKey, BODY1); } catch (e) { outsideError = e instanceof Error ? e.message : String(e); }
  check("R13 a write outside the four-token pattern is refused and leaves no row", outsideError !== undefined && (await kv.get(outsideKey)) === null, outsideError);

  console.log(JSON.stringify({ connRecords: (await records()).length, mintedJwts: minted.length }));
  console.log(`\nCONNECTION-RECORDS SMOKE ${fail === 0 ? "OK" : "FAILED"}  (${pass} passed, ${fail} failed)`);
  if (fail) process.exitCode = 1;
} catch (e) {
  fail++;
  console.error("  ✗ smoke crashed:", e instanceof Error ? (e.stack ?? e.message) : e);
  process.exitCode = 1;
} finally {
  for (const nc of open) await nc.close().catch(() => {});
  await plane?.close().catch(() => {});
  for (const client of clients) await client.close().catch(() => {});
  await setup?.close().catch(() => {});
  await calloutNc?.close().catch(() => {});
  srv.kill();
  await new Promise((r) => { if (srv.exitCode !== null || srv.signalCode !== null) return r(undefined); srv.once("exit", r); setTimeout(r, 3000); });
  rmSync(tmp, { recursive: true, force: true });
  releaseBroker();
}
