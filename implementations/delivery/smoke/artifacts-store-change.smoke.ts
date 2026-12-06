/**
 * A space changing artifact store, through the real delivery daemon (SPEC 13.23): a real nats-server,
 * real minted credentials, versitygw on loopback, the daemon started over an injected store as a
 * hosted composition starts it. No cloud bucket and no cloud credential.
 *
 * Cells: `artifactHolders` answers from a fresh scan and counts every hold kind, a jetstream
 * reservation alone included; a binding that would orphan live artifacts is refused at the stage and
 * names the fix; a hot adoption over another store is refused and deletes nothing; a takeover of an
 * empty index removes the left store's rows with the marker last and records them first; a cut after
 * the pending record is finished at the next start under the record's identity, even with the binding
 * put back; a pending record with a hold refuses; an inconsistent index is served as before; a mixed
 * pair after a cut refuses with "rerun bind"; `serveState.proofFailed`; and no key in any log.
 *
 * Needs `versitygw` on PATH. On Windows, where no runner installs it, the suite says so and passes.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path, { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import { S3Client, CreateBucketCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND, artifactAttachBucket,
  artifactMaterialFingerprint, artifactPossessBucket, artifactReserveBucket, composeSpaceAuth, confirmAttach, CotalEndpoint, createBrokerAuth,
  createSpaceAccountAuth, DEV_OWNER, fetchArtifact, idFromCreds, isReachable, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid,
  mintMembershipObserverCreds, newIdentity, liveKvEntries, provisionAgentDurables, putArtifact, serverConfig, setupSpaceStreams, type SecretStore,
} from "@cotal-ai/core";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, askArtifactsEndpoint, bootstrapDaemonEndpoint,
  clearArtifactStoreBinding, connectionEvictorCredsKey, daemonEndpointKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey,
  readArtifactStoreResidue, renewDaemonEndpoint, writeArtifactStoreBound, writeArtifactStoreResidue,
} from "@cotal-ai/workspace";
import "@cotal-ai/artifact-store-s3";
import { parseS3Config } from "@cotal-ai/artifact-store-s3";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";

const EXPECTED_CELLS = 21;
const { check, finish, passed, failed } = createSuite();

function which(name: string): boolean {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) for (const ext of exts) if (dir && existsSync(join(dir, name + ext))) return true;
  return false;
}
if (process.platform === "win32" && !which("versitygw")) { console.log("  - SKIP: versitygw is installed only on the Linux runner"); process.exit(0); }
if (!which("versitygw")) { console.error("✗ versitygw is not on PATH; this suite needs a local S3-compatible server"); process.exit(1); }

class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  constructor(readonly identity: { kind: "injected"; coordinate: string }) {}
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error) => `!${e.message}`);
const raw = (ep: CotalEndpoint, command: string, args: Record<string, unknown>) =>
  ep.invokeService(ARTIFACTS_ENDPOINT, command, args).then((r) => { if (!r.reply.ok) throw r.reply.error; return r.reply.data as Record<string, unknown>; });

// ---- versitygw ----
const vgwPort = await pickFreePort();
const vgwDir = mkdtempSync(join(tmpdir(), "bind-vgw-"));
mkdirSync(join(vgwDir, "data")); mkdirSync(join(vgwDir, "meta"));
const ACCESS = "bindsmoke", SECRET = randomBytes(18).toString("hex"), SESSION_MARK = `tok${randomBytes(9).toString("hex")}`;
const startVgw = (): ChildProcess => spawn("versitygw", ["--port", `127.0.0.1:${vgwPort}`, "posix", "--sidecar", join(vgwDir, "meta"), join(vgwDir, "data")],
  { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), ROOT_ACCESS_KEY: ACCESS, ROOT_SECRET_KEY: SECRET }, stdio: "ignore" });
let vgw: ChildProcess = startVgw();
const endpoint = `http://127.0.0.1:${vgwPort}`;
const admin = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET } });
const BUCKET_A = "bind-a", BUCKET_B = "bind-b";

// ---- broker ----
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-store-change");
const space = `artchg-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js") }));
const nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
const release = teardownOnSignal(nats, brokerDir);
const daemonLog: string[] = [];
for (const k of ["log", "error", "warn"] as const) {
  const orig = console[k].bind(console);
  console[k] = (...a: unknown[]) => { daemonLog.push(a.map(String).join(" ")); orig(...a); };
}
let handle: DeliveryServiceHandle | undefined;
const endpoints: CotalEndpoint[] = [];
const conns: NatsConnection[] = [];

const creds = Object.fromEntries(["uploadSigner", "downloadSigner", "verifier", "promoter", "sweeper"].map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: SECRET }]));
const configFor = (bucket: string) => JSON.stringify({ endpoint, region: "us-east-1", bucket, forcePathStyle: true });
const configIdFor = (bucket: string) => parseS3Config(configFor(bucket)).configId;
/** Bind as the CLI writes it: the proof record over the exact bytes, then the material, the binding last. */
const bindTo = async (store: SecretStore, bucket: string) => {
  const config = configFor(bucket), credentials = JSON.stringify(creds);
  await writeArtifactStoreBound(store, space, { store: "s3", config, credentials,
    proof: { at: new Date().toISOString(), store: "s3", configId: configIdFor(bucket), fingerprint: artifactMaterialFingerprint([config, credentials]), level: "bind", outcome: "passed" } });
};

try {
  for (const b of [BUCKET_A, BUCKET_B]) for (let i = 0; i < 100; i++) { try { await admin.send(new CreateBucketCommand({ Bucket: b })); break; } catch { await wait(200); } }
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  const provisionerId = newIdentity();
  const provisioner = await mintCreds(auth, provisionerId, "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisioner });
  const provisionerEp = new CotalEndpoint({ space, servers, creds: provisioner, channels: [], consume: false, registerPresence: false, watchPresence: false,
    card: { id: provisionerId.id, name: "provisioner", role: "provisioner", kind: "agent" } });
  provisionerEp.on("error", () => {});
  endpoints.push(provisionerEp);
  await provisionerEp.start();

  const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  let gen = 0;
  /** Start the daemon and register `artifacts`; returns the registration's outcome, never throws. */
  const start = async (): Promise<string> => {
    await handle?.close().catch(() => {});
    handle = await startDeliveryService({
      context: { accountPublicKey: account.account.pub, lifecycleUid: `artchg-${++gen}` },
      space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, `state-${gen}`), endpoints: [ARTIFACTS_ENDPOINT],
    });
    return refusal(bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
  };
  const ask = (op: "serveState" | "artifactHolders") => askArtifactsEndpoint({ space, servers, auth }, op) as Promise<Record<string, unknown>>;

  const channel = "work.chg";
  const agentOf = async (actor: string) => {
    const uid = mintLifecycleUid();
    const principal = { owner: DEV_OWNER, actor };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const id = newIdentity();
    const c = await mintCreds(auth, id, "agent", { principal, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers, creds: c, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return ep;
  };
  const share = async (ep: CotalEndpoint, bytes: Uint8Array) => {
    const put = await putArtifact(ep, bytes, { name: "f.bin", mediaType: "application/octet-stream" });
    const posted = await ep.multicastWithAck("f", { channel, parts: [{ kind: "artifact", name: "f.bin", mediaType: "application/octet-stream", digest: put.digest, size: put.size }] });
    await confirmAttach(ep, { digest: put.digest, channel, seq: posted.seq });
    return put;
  };
  // The index, on the sweeper credential, for planting and reading rows as a hand edit would.
  const sweeperCreds = await mintCreds(auth, newIdentity(), "artifact-sweeper");
  const nc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(sweeperCreds)), inboxPrefix: `_INBOX_${idFromCreds(sweeperCreds)}` });
  conns.push(nc);
  const kvm = new Kvm(nc);
  const kv: Record<"attach" | "possess" | "reserve", KV> = {
    attach: await kvm.open(artifactAttachBucket(space)), possess: await kvm.open(artifactPossessBucket(space)), reserve: await kvm.open(artifactReserveBucket(space)),
  };
  const keys = async (b: KV, filter = ">") => { const out: string[] = []; for await (const k of await b.keys(filter)) out.push(k); return out.sort(); };
  // The sweeper credential scans; it holds no keyed read.
  const marker = async () => {
    const live = await liveKvEntries(kv.possess, "=g.current");
    return live[0]?.json<{ configId: string; generation: string }>();
  };
  /** Every artifacts entry but the two that hold keys (the credentials, and the NATS creds). */
  const snapshot = () => JSON.stringify([...store.values.entries()].filter(([k]) => k.includes("/endpoints/artifacts/") && !k.endsWith(".creds") && !k.endsWith("/s3-credentials.json")).sort());

  // ---- jetstream first: a live artifact and a reservation alone ----
  const firstUp = await start();
  const alice = await agentOf("alice"), bob = await agentOf("bob");
  const js1 = await share(alice, randomBytes(30_000));
  const resvOnly = randomBytes(9000);
  {
    const b = await raw(bob, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "r", mediaType: "x/y", size: resvOnly.length, digest: sha(resvOnly) });
    await raw(bob, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId: b.uploadId, seq: 0, data: Buffer.from(resvOnly).toString("base64") });
    await raw(bob, ARTIFACTS_PUT_COMMIT_COMMAND, { uploadId: b.uploadId });
  }
  const h1 = await ask("artifactHolders");
  check("artifactHolders on jetstream: no marker, consistent, and it counts the attachment and a reservation with no attachment",
    firstUp === "ok" && h1.marker === null && h1.consistent === true && (h1.live as number) >= 2 && h1.serving === "jetstream", { firstUp, h1 });

  // ---- a binding to s3 over live jetstream artifacts: refused at the stage, naming unbind ----
  await bindTo(store, BUCKET_A);
  const refusedUp = await start();
  const sState = await ask("serveState");
  const hRefused = await ask("artifactHolders");
  check("a binding to s3 over live jetstream artifacts is refused at the stage and names `cotal artifacts store unbind`; the rest of the daemon serves",
    refusedUp !== "ok" && /would make them unreachable/.test(refusedUp) && /cotal artifacts store unbind --space/.test(refusedUp) && sState.bound === false, { refusedUp, sState });
  check("after a refused stage, artifactHolders still answers from a fresh scan and carries the refusal",
    hRefused.marker === null && (hRefused.live as number) >= 2 && hRefused.serving === null && /would make them unreachable/.test(String(hRefused.refused)), hRefused);
  // Put it back as the refusal says.
  await clearArtifactStoreBinding(store, space);
  const back = await start();
  const stillThere = await fetchArtifact(alice, js1.digest, channel).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
  check("unbinding as named serves again, and the jetstream artifact is readable", back === "ok" && stillThere === js1.digest, { back, stillThere });

  // ---- an inconsistent index (a direct row with no marker, as a hand edit makes) is served as before ----
  const strayKey = `=k.${"ab".repeat(32)}`;
  await kv.possess.put(strayKey, JSON.stringify({ uploadId: "0".repeat(32), epoch: "e", size: 1, name: "x", mediaType: "x/y", generation: "0".repeat(16), state: "kept" }));
  daemonLog.length = 0;
  const inc = await start();
  const hInc = await ask("artifactHolders");
  check("an index holding rows of two stores is served as before, logged once at start, and reported inconsistent",
    inc === "ok" && hInc.consistent === false && daemonLog.filter((l) => /holds rows of two stores/.test(l)).length === 1, { inc, hInc, lines: daemonLog.filter((l) => /two stores/.test(l)) });
  await kv.possess.delete(strayKey);

  // ---- every jetstream hold lapses; then a takeover to s3 ----
  // A hold "lapses" here by its rows being removed, as the sweep removes them once their times pass.
  for (const k of await keys(kv.attach)) await kv.attach.delete(k);
  for (const k of await keys(kv.reserve)) await kv.reserve.delete(k);
  const before = { possess: (await keys(kv.possess)).length };
  await bindTo(store, BUCKET_A);
  daemonLog.length = 0;
  const took = await start();
  const residueA = await readArtifactStoreResidue(store, space);
  const afterTake = await keys(kv.possess);
  check("with nothing live, the bind to s3 takes over: jetstream's rows go, the record says done with completed counts, and the daemon logs it",
    took === "ok" && afterTake.length === 0 && residueA !== undefined && residueA !== "does not parse" && residueA.state === "done" && residueA.left === "jetstream"
      && (residueA.completed?.possessions ?? 0) === before.possess && daemonLog.some((l) => /leaves jetstream; removing its index rows/.test(l)) && daemonLog.some((l) => /left jetstream; removed its index rows/.test(l)),
    { took, afterTake, residueA, before });
  const s3a = await share(alice, randomBytes(40_000));
  const mA = await marker();
  check("the s3 store then serves a put and a fetch and allocates its own marker", mA?.configId === configIdFor(BUCKET_A)
    && await fetchArtifact(bob, s3a.digest, channel).then((r) => sha(r.bytes) === s3a.digest, () => false), mA);
  const sBound = await ask("serveState");
  const hBound = await ask("artifactHolders");
  check("serveState on a bound s3 store carries proofFailed (false after a passing bind), and artifactHolders carries no refusal while it serves",
    sBound.bound === true && (sBound.state as Record<string, unknown>).proofFailed === false && hBound.refused === undefined && hBound.serving === "s3", { sBound, hBound });

  // The store fails its proof at start (versitygw stopped). The start proof is the bind proof: a store
  // that fails it is not served at all, so serveState is unbound with the proof's failure as the cause,
  // and a put-begin is refused because nothing serves. `proofFailed: true` is the daily proof's state on
  // a store already serving; the daemon's daily pass runs it a day after the bind, which the s3 cuts
  // suite drives with a moved clock.
  {
    vgw.kill();
    await new Promise((r) => vgw.once("exit", r));
    const broken = await start();
    const sBroken = await ask("serveState");
    const hBroken = await ask("artifactHolders");
    const beginBroken = await refusal(raw(alice, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "x", mediaType: "x/y", size: 10, digest: sha(Buffer.alloc(10)), accept: ["link"] }));
    check("with the store unreachable at start, the bind proof fails: artifacts is not served, serveState names the proof failure, artifactHolders carries it as refused, and a put-begin is refused",
      broken !== "ok" && /do not prove/.test(broken) && sBroken.bound === false && /the last bind was refused: .*do not prove/.test(String(sBroken.cause))
        && /do not prove/.test(String(hBroken.refused)) && beginBroken !== "ok", { broken, sBroken, hBroken: hBroken.refused, beginBroken });
    vgw = startVgw();
    for (let i = 0; i < 100; i++) { try { await admin.send(new ListObjectsV2Command({ Bucket: BUCKET_A, MaxKeys: 1 })); break; } catch { await wait(200); } }
    const restored = await start();
    const sRestored = await ask("serveState");
    const hRestored = await ask("artifactHolders");
    check("with the store back, the next start binds again: proofFailed false, no refusal, and the artifact reads",
      restored === "ok" && sRestored.bound === true && (sRestored.state as Record<string, unknown>).proofFailed === false && hRestored.refused === undefined
        && await fetchArtifact(bob, s3a.digest, channel).then((r) => sha(r.bytes) === s3a.digest, () => false), { restored, sRestored });
  }

  // ---- a hot adoption over another bucket: refused, nothing deleted ----
  const keysBefore = JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)]);
  await bindTo(store, BUCKET_B);
  const hot = await refusal(renewDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
  const keysAfter = JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)]);
  const served = await fetchArtifact(bob, s3a.digest, channel).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
  check("a hot adoption over another bucket is refused, the last-good set keeps serving, and no index row is deleted",
    hot !== "ok" && keysBefore === keysAfter && served === s3a.digest, { hot, served });

  // ---- a binding to bucket B at start while A holds live artifacts: refused, naming bind with A ----
  const toB = await start();
  // The stored config is bucket B's, so the refusal cannot name A's settings: it names A by its configId.
  check("a start bound to another bucket while the first holds live artifacts is refused, naming the first bucket by its configId",
    toB !== "ok" && /would make them unreachable/.test(toB) && toB.includes(configIdFor(BUCKET_A).slice(0, 12)) && !toB.includes("--bucket bind-b"), toB);
  await bindTo(store, BUCKET_A);
  await start();

  // ---- a mixed pair after a cut (record first, then only the credentials): refused, "rerun bind" ----
  {
    const config = configFor(BUCKET_A), rotated = JSON.stringify(Object.fromEntries(Object.keys(creds).map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: SECRET, sessionToken: SESSION_MARK }])));
    await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, "store-proof.json"), JSON.stringify({ at: new Date().toISOString(), store: "s3", configId: configIdFor(BUCKET_A), fingerprint: artifactMaterialFingerprint([config, rotated]), level: "bind", outcome: "passed" }));
    // The cut: the credentials write did not happen.
    const mixed = await start();
    check("a cut after the proof record leaves material its record does not vouch for; the stage refuses with rerun bind, even though both key sets would prove",
      mixed !== "ok" && /does not match its last bind; rerun `cotal artifacts store bind`/.test(mixed), mixed);
    await bindTo(store, BUCKET_A);
    const repaired = await start();
    check("rerunning bind repairs it and the daemon serves again", repaired === "ok", repaired);
  }

  // ---- s3 → jetstream once nothing is live: a cut after the pending record, with the binding put back ----
  for (const k of await keys(kv.attach)) await kv.attach.delete(k);
  for (const k of await keys(kv.reserve)) if (!k.startsWith("=u.") && !k.startsWith("=p.")) await kv.reserve.delete(k);
  const mBefore = (await marker())!;
  const planned = { possessions: (await keys(kv.possess, "*.*.*.*")).length, pointers: (await keys(kv.possess, "=k.*")).length, marker: 1 };
  // The cut: the daemon wrote its pending record and removed the pointers, then stopped. The operator
  // then put the binding back to s3 before the next start.
  await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: mBefore.configId, generation: mBefore.generation, state: "pending", planned });
  for (const k of await keys(kv.possess, "=k.*")) await kv.possess.delete(k);
  const resumed = await start();
  const residueB = await readArtifactStoreResidue(store, space);
  const mAfter = await marker();
  check("a takeover cut after its pending record is finished at the next start under the record's identity, even with the binding put back to the left store",
    resumed === "ok" && residueB !== undefined && residueB !== "does not parse" && residueB.state === "done" && residueB.configId === mBefore.configId
      && residueB.generation === mBefore.generation && mAfter === undefined, { resumed, residueB, mAfter });
  const s3again = await share(alice, randomBytes(20_000));
  const mNew = await marker();
  check("the store bound again starts a new generation, and the old one's objects stay in the bucket",
    mNew !== undefined && mNew.generation !== mBefore.generation && await fetchArtifact(bob, s3again.digest, channel).then((r) => sha(r.bytes) === s3again.digest, () => false)
      && ((await admin.send(new ListObjectsV2Command({ Bucket: BUCKET_A, Prefix: "objects/" }))).Contents ?? []).some((o) => o.Key!.includes(`/${mBefore.generation}/`)), { mNew, mBefore });

  // ---- a pending record with a hold beside it: refused, nothing removed ----
  {
    const m = (await marker())!;
    await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: m.configId, generation: m.generation, state: "pending", planned: { marker: 1 } });
    const snap = JSON.stringify([await keys(kv.possess), await keys(kv.attach)]);
    const held = await start();
    check("a pending record with a live hold refuses the stage and removes nothing",
      held !== "ok" && /changed while a store change was being finished/.test(held) && snap === JSON.stringify([await keys(kv.possess), await keys(kv.attach)]), held);
    await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: m.configId, generation: m.generation, state: "done", planned: { marker: 1 }, completed: { marker: 1 } });
  }

  // ---- a pending record whose new store fails its proof: nothing is removed ----
  {
    for (const k of await keys(kv.attach)) await kv.attach.delete(k);
    for (const k of await keys(kv.reserve)) if (!k.startsWith("=u.") && !k.startsWith("=p.")) await kv.reserve.delete(k);
    const m = (await marker())!;
    await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: m.configId, generation: m.generation, state: "pending", planned: { marker: 1 } });
    // The bound store's keys no longer prove: a wrong secret, bound as the command would bind it.
    const config = configFor(BUCKET_A), bad = JSON.stringify(Object.fromEntries(Object.keys(creds).map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: `x${SECRET}` }])));
    await writeArtifactStoreBound(store, space, { store: "s3", config, credentials: bad,
      proof: { at: new Date().toISOString(), store: "s3", configId: configIdFor(BUCKET_A), fingerprint: artifactMaterialFingerprint([config, bad]), level: "bind", outcome: "passed" } });
    const snap = JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)]);
    const failedProof = await start();
    const rec = await readArtifactStoreResidue(store, space);
    check("a pending store change whose bound store fails its proof removes nothing and stays pending",
      failedProof !== "ok" && /do not prove/.test(failedProof) && snap === JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)])
        && rec !== undefined && rec !== "does not parse" && rec.state === "pending", { failedProof, rec });
    // A record that does not parse: refused, so the left store's identity is not lost.
    await store.put(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, "store-residue.json"), "{not json");
    await bindTo(store, BUCKET_A);
    const unreadable = await start();
    check("a store-change record that does not parse refuses the stage and removes nothing",
      unreadable !== "ok" && /record does not parse/.test(unreadable) && snap === JSON.stringify([await keys(kv.possess), await keys(kv.reserve), await keys(kv.attach)]), unreadable);
    await writeArtifactStoreResidue(store, space, { at: new Date().toISOString(), left: "direct", configId: m.configId, generation: m.generation, state: "pending", planned: { marker: 1 } });
    const finished = await start();
    const done = await readArtifactStoreResidue(store, space);
    check("with the keys fixed, the next start finishes the pending change",
      finished === "ok" && done !== undefined && done !== "does not parse" && done.state === "done" && (await marker()) === undefined, { finished, done });
  }

  // ---- no key anywhere ----
  const leaks = (text: string) => text.includes(SECRET) || text.includes(SESSION_MARK) || /X-Amz-Signature|X-Amz-Credential/.test(text);
  const log = daemonLog.join("\n"), entries = snapshot();
  check("no secret, session token or signed link appears in the daemon's log or in any non-credential entry",
    !leaks(log) && !leaks(entries), { inLog: leaks(log), inEntries: leaks(entries), lines: daemonLog.length });
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const c of conns) await c.close().catch(() => {});
  await handle?.close().catch(() => {});
  await release();
  vgw.kill();
  rmSync(vgwDir, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) { console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`); process.exitCode = 1; }
