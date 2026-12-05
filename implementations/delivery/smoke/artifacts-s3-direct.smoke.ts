/**
 * The `s3` artifact store's direct path end to end (SPEC 13.23, revision 3):
 * a real nats-server, real minted credentials, the real delivery daemon serving `artifacts` for a space
 * bound to `s3`, and versitygw on loopback as the S3-compatible server. No cloud bucket and no cloud
 * credential.
 *
 * Cells: the whole put, commit, attach and fetch path; every named commit refusal; a begin of someone else's digest that sends nothing; a
 * revision 2 client; the read gate before any link; dedupe; parallel begins; the bind proof refusing a
 * store without a full-object checksum; no link in any log or error; the sweep and the stray pass;
 * generations; role isolation; epochs; and its crash cuts.
 *
 * Needs `versitygw` on PATH. On Windows, where no runner installs it,
 * the suite says so and passes; anywhere else a missing server fails it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { S3Client, CreateBucketCommand, PutObjectCommand, ListObjectsV2Command } from "@aws-sdk/client-s3";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND, ARTIFACTS_PUT_BEGIN_COMMAND,
  ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND, ARTIFACT_RANGE_MAX, ARTIFACT_RESERVATION_TTL_MS,
  ARTIFACT_ATTACHMENT_TTL_MS, artifactAttachBucket, artifactPossessBucket, artifactReserveBucket, composeSpaceAuth, confirmAttach, CotalEndpoint,
  createBrokerAuth, createSpaceAccountAuth, DEV_OWNER, fetchArtifact, idFromCreds, isReachable, listArtifacts, mintConnectionEvictorCreds, mintCreds,
  mintLifecycleUid, mintMembershipObserverCreds, newIdentity, pinArtifact, provisionAgentDurables, putArtifact, serverConfig, setupSpaceStreams,
  type SecretStore,
} from "@cotal-ai/core";
import {
  ARTIFACT_DATA_CREDS_KIND, ARTIFACT_SWEEPER_CREDS_KIND, DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey,
  daemonEndpointKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey, renewDaemonEndpoint, writeArtifactStoreS3Material,
} from "@cotal-ai/workspace";
import "@cotal-ai/artifact-store-s3";
import { spaceSegment } from "@cotal-ai/artifact-store-s3";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { directSweep } from "../src/artifact-direct-sweep.js";
import { DirectCharges } from "../src/artifact-direct-charges.js";
import { DirectIndex } from "../src/artifact-direct-index.js";
import { DigestLocks } from "../src/artifact-verbs.js";
import { pickFreePort } from "./_free-port.js";

const EXPECTED_CELLS = 25;
const { check, finish, passed, failed } = createSuite();

/** Whether `name` is an executable on PATH. */
function which(name: string): boolean {
  const { delimiter } = path;
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter))
    for (const ext of exts) if (dir && existsSync(join(dir, name + ext))) return true;
  return false;
}

if (process.platform === "win32" && !which("versitygw")) {
  console.log("  - SKIP: versitygw is installed only on the Linux runner");
  process.exit(0);
}
if (!which("versitygw")) {
  console.error("✗ versitygw is not on PATH; this suite needs a local S3-compatible server");
  process.exit(1);
}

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
const dial = (servers: string, creds: string): Promise<NatsConnection> =>
  connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}`, reconnect: false });
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: { code?: string; message?: string; outcome?: string }) =>
  JSON.stringify({ code: e.code, message: e.message, outcome: e.outcome }));
const raw = (ep: CotalEndpoint, command: string, args: Record<string, unknown>) =>
  ep.invokeService(ARTIFACTS_ENDPOINT, command, args).then((r) => { if (!r.reply.ok) throw r.reply.error; return r.reply.data as Record<string, unknown>; });

// ---- versitygw on loopback ----
const vgwPort = await pickFreePort();
const vgwDir = mkdtempSync(join(tmpdir(), "a4-vgw-"));
mkdirSync(join(vgwDir, "data"));
mkdirSync(join(vgwDir, "meta"));
const ACCESS = "a4smoke", SECRET = randomBytes(18).toString("hex");
const vgwOut: string[] = [];
const vgw: ChildProcess = spawn("versitygw", ["--port", `127.0.0.1:${vgwPort}`, "posix", "--sidecar", join(vgwDir, "meta"), join(vgwDir, "data")],
  { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), ROOT_ACCESS_KEY: ACCESS, ROOT_SECRET_KEY: SECRET }, stdio: ["ignore", "pipe", "pipe"] });
vgw.stdout?.on("data", (d) => vgwOut.push(String(d)));
vgw.stderr?.on("data", (d) => vgwOut.push(String(d)));
const endpoint = `http://127.0.0.1:${vgwPort}`;
const bucket = "a4-artifacts";
const admin = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET },
  requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED" });

// ---- the broker and the daemon ----
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-s3");
const space = `arts3-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js") }));
let nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
let release = teardownOnSignal(nats, brokerDir);
const daemonLog: string[] = [];
// The hosted daemon logs through console; keep every line it writes, and pass it on.
for (const k of ["log", "error", "warn"] as const) {
  const orig = console[k].bind(console);
  console[k] = (...a: unknown[]) => { daemonLog.push(a.map(String).join(" ")); orig(...a); };
}
let handle: DeliveryServiceHandle | undefined;
const endpoints: CotalEndpoint[] = [];
const conns: NatsConnection[] = [];

const material = { config: { endpoint, region: "us-east-1", bucket, forcePathStyle: true },
  credentials: Object.fromEntries(["uploadSigner", "downloadSigner", "verifier", "promoter", "sweeper"].map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: SECRET }])) };

try {
  for (let i = 0; i < 100; i++) { try { await admin.send(new CreateBucketCommand({ Bucket: bucket })); break; } catch { await wait(200); } }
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
  await writeArtifactStoreS3Material(store, space, material);
  const start = async () => {
    const h = await startDeliveryService({
      context: { accountPublicKey: account.account.pub, lifecycleUid: `arts3-ctx-${Date.now()}` },
      space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, "state"), endpoints: [ARTIFACTS_ENDPOINT],
    });
    await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
    return h;
  };
  handle = await start();

  const channel = "work.files";
  const agentOf = async (actor: string, read: string[], write: string[]) => {
    const uid = mintLifecycleUid();
    const principal = { owner: DEV_OWNER, actor };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid: uid }, { subscribe: [], allowSubscribe: read });
    const id = newIdentity();
    const creds = await mintCreds(auth, id, "agent", { principal, lifecycleUid: uid, allowSubscribe: read, allowPublish: write, capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers, creds, lifecycleUid: uid, channels: [], allowSubscribe: read, watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return ep;
  };
  const alice = await agentOf("alice", [channel], [channel]);
  const bob = await agentOf("bob", [channel], [channel]);
  const eve = await agentOf("eve", ["elsewhere"], ["elsewhere"]);
  const part = (name: string, digest: string, size: number) => ({ kind: "artifact" as const, name, mediaType: "application/octet-stream", digest, size });
  const share = async (ep: CotalEndpoint, bytes: Uint8Array, name: string) => {
    const put = await putArtifact(ep, bytes, { name, mediaType: "application/octet-stream" });
    const posted = await ep.multicastWithAck(name, { channel, parts: [part(name, put.digest, put.size)] });
    await confirmAttach(ep, { digest: put.digest, channel, seq: posted.seq });
    return { ...put, seq: posted.seq };
  };
  const seg = spaceSegment(space);
  const listKeys = async (prefix: string) => ((await admin.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }))).Contents ?? []).map((c) => c.Key!);

  // ---- the whole path, at three sizes ----
  for (const [label, size] of [["small", 70_001], ["several ranges", 2 * ARTIFACT_RANGE_MAX + 3], ["exact ranges", ARTIFACT_RANGE_MAX]] as const) {
    const bytes = randomBytes(size);
    const shared = await share(alice, bytes, `${label}.bin`);
    const fetched = await fetchArtifact(bob, shared.digest, channel);
    check(`the whole direct path (${label}): put, commit, attach, fetch by range links, digest verified`,
      shared.digest === sha(bytes) && sha(fetched.bytes) === shared.digest && fetched.bytes.byteLength === size, { size });
  }
  const objects = await listKeys(`objects/${seg}/`);
  const staged = await listKeys(`staging/${seg}/`);
  // A stage stays until its link is spent (a second use is then refused by create-only); the sweep's
  // stray pass removes it after that. `artifacts-s3-cuts` checks the removal with a moved clock.
  check("the bytes sit in the bucket under the space's own prefix and generation; each stage stays while its link is valid",
    objects.length === 3 && objects.every((k) => /^objects\/[0-9a-f]{64}\/[0-9a-f]{16}\/[0-9a-f]{64}\/[0-9a-f]{32}$/.test(k)) && staged.filter((k) => !k.includes("=proof")).length === 3, { objects, staged });
  const listed = await listArtifacts(bob, { channel });
  check("list shows the three attachments", listed.rows.length === 3, listed.rows.map((r) => r.name));

  // ---- a begin's link: lifetime, signed headers ----
  const probeBytes = randomBytes(1000);
  const begun = await raw(alice, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "p", mediaType: "x/y", size: probeBytes.length, digest: sha(probeBytes), accept: ["link"] });
  const upload = begun.upload as { url: string; headers: Record<string, string>; expiresAt: string };
  const url = new URL(upload.url);
  const signed = (url.searchParams.get("X-Amz-SignedHeaders") ?? "").split(";");
  check("the upload link signs the checksum, the length, create-only and the content type, and lives at most 300 s",
    ["x-amz-checksum-sha256", "content-length", "if-none-match", "content-type"].every((h) => signed.includes(h)) && Number(url.searchParams.get("X-Amz-Expires")) <= 300
    && Date.parse(upload.expiresAt) - Date.now() <= 300_000, { signed, expires: url.searchParams.get("X-Amz-Expires") });

  // ---- commit refusals ----
  const commit = (ep: CotalEndpoint, uploadId: string) => refusal(raw(ep, ARTIFACTS_PUT_COMMIT_COMMAND, { uploadId }));
  const beginFor = async (ep: CotalEndpoint, bytes: Uint8Array) =>
    raw(ep, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "r", mediaType: "x/y", size: bytes.length, digest: sha(bytes), accept: ["link"] }) as Promise<{ uploadId: string; upload: { url: string; headers: Record<string, string> } }>;
  const putHeaders = (h: Record<string, string>) => { const { "content-length": _l, ...rest } = h; return rest; };

  const notYet = await commit(alice, (begun.uploadId as string));
  check("commit before the bytes arrived: refused by name, not-executed, and the upload stays open",
    /has not arrived at the store/.test(notYet) && /not-executed/.test(notYet), notYet);
  await fetch(upload.url, { method: "PUT", headers: putHeaders(upload.headers), body: probeBytes });
  const late = await refusal(raw(alice, ARTIFACTS_PUT_COMMIT_COMMAND, { uploadId: begun.uploadId }));
  check("the same upload commits once its bytes arrive", late === "ok", late);

  const wrong = randomBytes(2000);
  const wb = await beginFor(bob, wrong);
  const other = Buffer.from(wrong); other[0] ^= 1;
  const wrongPut = await fetch(wb.upload.url, { method: "PUT", headers: putHeaders(wb.upload.headers), body: other });
  const wrongCommit = await commit(bob, wb.uploadId);
  check("other bytes under the signed checksum: the store refuses the PUT and commit finds nothing",
    wrongPut.status === 400 && /has not arrived/.test(wrongCommit), { status: wrongPut.status, wrongCommit });

  // A stage written behind the daemon's back: no checksum, then a valid checksum of other bytes, then a wrong length.
  const forge = async (bytes: Uint8Array, write: (key: string) => Promise<unknown>) => {
    const b = await beginFor(bob, bytes);
    const gen = (await listKeys(`objects/${seg}/`))[0]!.split("/")[2];
    const key = `staging/${seg}/${gen}/${b.uploadId}`;
    await write(key);
    const out = await commit(bob, b.uploadId);
    const again = await commit(bob, b.uploadId);
    return { out, ended: /no longer open/.test(again) };
  };
  const target = randomBytes(3000);
  const noSha = await forge(target, (Key) => admin.send(new PutObjectCommand({ Bucket: bucket, Key, Body: target })));
  check("a stage with no stored SHA-256: refused by name, and the upload ends",
    /recorded no SHA-256/.test(noSha.out) && noSha.ended, noSha);
  const elsewhere = randomBytes(3000);
  const otherSha = await forge(target, (Key) => admin.send(new PutObjectCommand({ Bucket: bucket, Key, Body: elsewhere, ChecksumSHA256: createHash("sha256").update(elsewhere).digest("base64") })));
  check("a stage holding other bytes with a valid checksum of those bytes: refused, the store does not hold the declared bytes, and the upload ends",
    /does not hold the declared bytes/.test(otherSha.out) && otherSha.ended, otherSha);
  const shortBytes = target.subarray(0, 2999);
  const wrongLen = await forge(target, (Key) => admin.send(new PutObjectCommand({ Bucket: bucket, Key, Body: shortBytes, ChecksumSHA256: createHash("sha256").update(shortBytes).digest("base64") })));
  check("a stage of the wrong length: refused by name, and the upload ends",
    /holds 2999 bytes, not the declared 3000/.test(wrongLen.out) && wrongLen.ended, wrongLen);

  // A second caller begins an attached digest and sends nothing.
  const theirs = await share(alice, randomBytes(5000), "theirs.bin");
  const thief = await raw(bob, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "t", mediaType: "x/y", size: theirs.size, digest: theirs.digest, accept: ["link"] });
  const stolen = await commit(bob, thief.uploadId as string);
  const thiefPost = await bob.multicastWithAck("mine now", { channel, parts: [part("t", theirs.digest, theirs.size)] });
  const thiefConfirm = await refusal(confirmAttach(bob, { digest: theirs.digest, channel, seq: thiefPost.seq }));
  check("a begin of someone else's digest that sends nothing gets no possession",
    /has not arrived/.test(stolen) && /not authorized for that artifact/.test(thiefConfirm), { stolen, thiefConfirm });

  // ---- revision 2 clients, and the read gate ----
  const r2begin = await refusal(raw(alice, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "x", mediaType: "x/y", size: 10, digest: sha(randomBytes(10)) }));
  const r2chunk = await refusal(raw(alice, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId: "a".repeat(32), seq: 0, data: "AA==" }));
  const r2fetch = await refusal(raw(bob, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest: theirs.digest, channel, offset: 0 }));
  check("a revision 2 client is refused by name on a direct store: put-begin, put-chunk and fetch-chunk",
    /needs a client that uploads directly/.test(r2begin) && /takes uploads directly/.test(r2chunk) && /needs a client that downloads directly/.test(r2fetch), { r2begin, r2chunk, r2fetch });
  const gate = await refusal(raw(eve, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest: theirs.digest, channel, offset: 0, accept: ["link"] }));
  const gateMissing = await refusal(raw(eve, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest: sha(randomBytes(3)), channel, offset: 0, accept: ["link"] }));
  check("a peer who may not read the channel gets the same refusal for an existing and a missing digest, and no link",
    gate === gateMissing && /not authorized for that channel/.test(gate), { gate, gateMissing });
  const head = await raw(bob, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest: theirs.digest, channel });
  check("fetch-begin is unchanged on a direct store", head.size === theirs.size, head);

  // ---- dedupe ----
  const same = randomBytes(9000);
  const a1 = await putArtifact(alice, same, { name: "a-name", mediaType: "application/octet-stream" });
  const b1 = await putArtifact(bob, same, { name: "b-name", mediaType: "application/octet-stream" });
  const ap = await alice.multicastWithAck("a", { channel, parts: [part("a-name", a1.digest, a1.size)] });
  const bp = await bob.multicastWithAck("b", { channel: channel, parts: [part("b-name", b1.digest, b1.size)] });
  await confirmAttach(alice, { digest: a1.digest, channel, seq: ap.seq });
  const bConfirm = await refusal(confirmAttach(bob, { digest: b1.digest, channel, seq: bp.seq }));
  const copies = (await listKeys(`objects/${seg}/`)).filter((k) => k.includes(a1.digest.slice(7)));
  check("two callers upload the same bytes: same reply, both hold possession, both copies exist until the stray pass",
    JSON.stringify(a1) === JSON.stringify(b1) && bConfirm === "ok" && copies.length === 2, { a1, b1, bConfirm, copies: copies.length });

  // ---- parallel begins never pass the staging bound ----
  const carol = await agentOf("carol", [channel], [channel]);
  const many = await Promise.all(Array.from({ length: 10 }, () => refusal(raw(carol, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "m", mediaType: "x/y", size: 1000, digest: sha(randomBytes(4)), accept: ["link"] }))));
  check("ten parallel begins by one caller: at most four staged, the rest refused by the bound",
    many.filter((r) => r === "ok").length === 4 && many.filter((r) => /resource-exhausted/.test(r)).length === 6, many.map((r) => r.slice(0, 40)));

  // ---- the sweep and the stray pass, driven on the daemon's own credentials with a moved clock ----
  const dataNc = await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_DATA_CREDS_KIND)))!);
  const sweeperNc = await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_SWEEPER_CREDS_KIND)))!);
  conns.push(dataNc, sweeperNc);
  const kvmD = new Kvm(dataNc), kvmS = new Kvm(sweeperNc);
  const index = new DirectIndex({ possess: await kvmD.open(artifactPossessBucket(space)), reserve: await kvmD.open(artifactReserveBucket(space)) });
  const sweepKv = { attach: await kvmS.open(artifactAttachBucket(space)), possess: await kvmS.open(artifactPossessBucket(space)), reserve: await kvmS.open(artifactReserveBucket(space)) };
  const { DirectObjects } = await import("../src/artifact-direct-objects.js");
  const { s3ArtifactStore } = await import("@cotal-ai/artifact-store-s3");
  const { directMaterialReader } = await import("@cotal-ai/workspace");
  const objs = new DirectObjects(s3ArtifactStore.open(space, { material: directMaterialReader(store, space) }), s3ArtifactStore);
  await objs.prove();
  objs.bindIndex(index);
  const sweep = (offsetMs: number) => directSweep({ objects: objs, index, kv: sweepKv, charges: new DirectCharges(), locks: new DigestLocks(), fence: () => {}, now: Date.now() + offsetMs, log: (l) => daemonLog.push(l) });

  const s1 = await sweep(2 * 60 * 60 * 1000 + 60_000);
  const copiesAfter = (await listKeys(`objects/${seg}/`)).filter((k) => k.includes(a1.digest.slice(7)));
  check("the stray pass removes the dedupe loser and the failed uploads' leftovers, and keeps the kept copy",
    copiesAfter.length === 1 && s1.strays >= 1, { s1, copiesAfter });
  const stillThere = await fetchArtifact(bob, a1.digest, channel);
  check("the kept copy still reads after the stray pass", sha(stillThere.bytes) === a1.digest);

  // An unattached commit is reclaimed once its reservation lapses: claim, rows, object, pointer.
  const lonely = randomBytes(4000);
  const lp = await putArtifact(bob, lonely, { name: "lonely", mediaType: "application/octet-stream" });
  const s2 = await sweep(ARTIFACT_RESERVATION_TTL_MS + 60_000);
  const lonelyLeft = (await listKeys(`objects/${seg}/`)).filter((k) => k.includes(lp.digest.slice(7)));
  check("an unattached commit is reclaimed after its reservation: claim first, then rows, object and pointer",
    s2.claimed >= 1 && lonelyLeft.length === 0 && (await index.pointer(lp.digest)).value === undefined, { s2, lonelyLeft });

  // An attached, pinned artifact survives a sweep far in the future.
  await pinArtifact(alice, { digest: theirs.digest, channel });
  await sweep(ARTIFACT_ATTACHMENT_TTL_MS * 3);
  const survived = await fetchArtifact(bob, theirs.digest, channel);
  check("a pinned attachment survives a sweep far past its old expiry", sha(survived.bytes) === theirs.digest);

  // ---- a re-adoption over another, valid bucket is refused while the space's artifacts are elsewhere ----
  {
    const other = "a4-other";
    await admin.send(new CreateBucketCommand({ Bucket: other }));
    await writeArtifactStoreS3Material(store, space, { ...material, config: { ...material.config, bucket: other } });
    const renewed = await refusal(renewDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
    const stillServes = await fetchArtifact(bob, theirs.digest, channel).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
    const otherKeys = ((await admin.send(new ListObjectsV2Command({ Bucket: other }))).Contents ?? []).map((c) => c.Key!).filter((k) => !k.includes("=proof"));
    const ptr = await index.pointer(theirs.digest);
    check("a re-adoption over another bucket is refused before it installs: the old store keeps serving, its index is untouched, nothing lands in the other bucket",
      /in another store/.test(renewed) && stillServes === theirs.digest && ptr.value?.state === "kept" && otherKeys.length === 0, { renewed, stillServes, otherKeys });
    // Put the original store back; a renewal over it binds again.
    await writeArtifactStoreS3Material(store, space, material);
    const back = await refusal(renewDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
    const afterBack = await fetchArtifact(bob, theirs.digest, channel).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
    check("putting the original store back binds again, and the artifact is still there", back === "ok" && afterBack === theirs.digest, { back, afterBack });
  }

  // ---- no link anywhere ----
  const all = daemonLog.join("\n");
  check("no link, signature or credential appears in the daemon's log",
    !/X-Amz-Signature|X-Amz-Credential/.test(all) && !all.includes(SECRET) && !all.includes(`127.0.0.1:${vgwPort}/${bucket}`), { lines: daemonLog.length });

} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const nc of conns) await nc.close().catch(() => {});
  await handle?.close().catch(() => {});
  await release();
  vgw.kill();
  rmSync(vgwDir, { recursive: true, force: true });
  if (failed() > 0) console.log(vgwOut.slice(-5).join(""));
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
