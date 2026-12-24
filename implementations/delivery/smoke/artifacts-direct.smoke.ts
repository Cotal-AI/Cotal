/**
 * A store that takes bytes directly, end to end (SPEC 13.23, revision 3): a real nats-server, real
 * minted credentials, the real delivery daemon serving `artifacts` for a space bound to the reference
 * direct store, a test double that enforces signed links, create-only uploads, a full-object SHA-256,
 * a conditional copy with safe headers and exact ranges on loopback.
 *
 * Cells: the whole put, commit, attach and fetch path; every named commit refusal; a begin of someone
 * else's digest that sends nothing; possession refused when the store holds other bytes of the same
 * length at the stage or at the kept copy; a revision 2 client; the read gate before any link; dedupe;
 * parallel begins; a file of more than 256 MiB, put from a source and read a piece at a time, and the store's
 * own limit; the sweep and the stray pass; another location refused at re-adoption; a reader
 * narrowed out of the channel through the real read ACL; no link in any log.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND, ARTIFACTS_PUT_BEGIN_COMMAND,
  ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND, ARTIFACT_RANGE_MAX, ARTIFACT_RESERVATION_TTL_MS,
  ARTIFACT_ATTACHMENT_TTL_MS, ARTIFACT_LINK_MAX_TTL_SECONDS, composeSpaceAuth, confirmAttach, CotalEndpoint,
  ARTIFACT_MAX_BYTES, ARTIFACT_STAGE_TTL_MS, createBrokerAuth, createSpaceAccountAuth, DEV_OWNER, fetchArtifact, fetchArtifactTo, idFromCreds, isReachable, listArtifacts, mintConnectionEvictorCreds, mintCreds,
  mintLifecycleUid, mintMembershipObserverCreds, newIdentity, pinArtifact, provisionAgentDurables, putArtifact, serverConfig, setupSpaceStreams,
  beginPut, commitPut, principalKey, type SecretStore,
} from "@cotal-ai/core";
import {
  ARTIFACT_DATA_CREDS_KIND, ARTIFACT_SWEEPER_CREDS_KIND, DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey,
  daemonEndpointKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey, readArtifactStoreProof, readDirectMaterialSnapshot, renewDaemonEndpoint, snapshotMaterialReader,
  type ArtifactStoreProofRecord,
} from "@cotal-ai/workspace";
import { REFERENCE_MAX_OBJECT_BYTES, referenceDirectStore, referenceOpenFacets, referenceServer, stopReferenceServers, type ReferenceObjectServer } from "@cotal-ai/reference-direct-store";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { directSweep } from "../src/artifact-direct-sweep.js";
import { DirectCharges } from "../src/artifact-direct-charges.js";
import { DirectIndex } from "../src/artifact-direct-index.js";
import { DigestLocks } from "../src/artifact-verbs.js";
import { servedIndex } from "./_artifact-index.js";
import { pickFreePort } from "./_free-port.js";
import { withRequestAccount } from "./_request-account.js";
import { bindReference } from "./_reference-bind.js";

const EXPECTED_CELLS = 34;
const { check, finish, passed, failed } = createSuite();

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

// ---- the reference store on loopback ----
const storeRoot = mkdtempSync(join(tmpdir(), "a4-ref-"));
const settings = { root: storeRoot, port: await pickFreePort() };
const otherRoot = mkdtempSync(join(tmpdir(), "a4-ref2-"));
const otherSettings = { root: otherRoot, port: await pickFreePort() };
const objectServer: ReferenceObjectServer = await referenceServer(settings);
const spaceToken = (name: string) => createHash("sha256").update(name).digest("hex");

// ---- the broker and the daemon ----
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-direct");
const space = `artdir-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const requestAccount = await withRequestAccount(broker, account, auth);
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js"), extraAccounts: requestAccount.extraAccounts }));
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

try {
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
  await requestAccount.save(store);
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  await bindReference(store, space, settings);
  const start = async () => {
    const h = await startDeliveryService({
      context: { accountPublicKey: account.account.pub, lifecycleUid: `artdir-ctx-${Date.now()}` },
      space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, "state"), endpoints: [ARTIFACTS_ENDPOINT],
    });
    await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
    return h;
  };
  handle = await start();

  const channel = "work.files";
  const uidOf = new Map<CotalEndpoint, string>();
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
    uidOf.set(ep, uid);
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
  const seg = spaceToken(space);
  const listKeys = async (prefix: string) => objectServer.list(prefix).map((o) => o.key);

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
  // stray pass removes it after that. `artifacts-direct-cuts` checks the removal with a moved clock.
  check("the bytes sit in the store under the space's own prefix and generation; each stage stays while its link is valid",
    objects.length === 3 && objects.every((k) => /^objects\/[0-9a-f]{64}\/[0-9a-f]{16}\/[0-9a-f]{64}\/[0-9a-f]{32}$/.test(k)) && staged.filter((k) => !k.includes("=proof")).length === 3, { objects, staged });
  const listed = await listArtifacts(bob, { channel });
  check("list shows the three attachments", listed.rows.length === 3, listed.rows.map((r) => r.name));

  // ---- a begin's link: lifetime, signed headers ----
  const probeBytes = randomBytes(1000);
  const begun = await raw(alice, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "p", mediaType: "x/y", size: probeBytes.length, digest: sha(probeBytes), accept: ["link"] });
  const upload = begun.upload as { url: string; headers: Record<string, string>; expiresAt: string };
  const { "content-length": _len, ...sendable } = upload.headers;
  const editedPut = await fetch(upload.url, { method: "PUT", headers: { ...sendable, "content-type": "text/html" }, body: probeBytes });
  check("the upload link carries the checksum, the length, create-only and the content type as signed headers, refuses another, and lives at most 300 s",
    ["x-content-sha256", "content-length", "if-none-match", "content-type"].every((h) => h in upload.headers) && editedPut.status === 403
    && Date.parse(upload.expiresAt) - Date.now() <= 300_000, { headers: Object.keys(upload.headers), status: editedPut.status });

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
  const forge = async (bytes: Uint8Array, write: (key: string) => unknown) => {
    const b = await beginFor(bob, bytes);
    const gen = (await listKeys(`objects/${seg}/`))[0]!.split("/")[2];
    const key = `staging/${seg}/${gen}/${b.uploadId}`;
    await write(key);
    const out = await commit(bob, b.uploadId);
    const again = await commit(bob, b.uploadId);
    return { out, ended: /no longer open/.test(again) };
  };
  const target = randomBytes(3000);
  objectServer.faults.omitChecksum = true;
  const noSha = await forge(target, (key) => objectServer.create(key, target, { contentType: "application/octet-stream" }));
  objectServer.faults.omitChecksum = false;
  check("a stage with no stored SHA-256: refused by name, and the upload ends",
    /recorded no SHA-256/.test(noSha.out) && noSha.ended, noSha);
  const elsewhere = randomBytes(3000);
  const otherSha = await forge(target, (key) => objectServer.create(key, elsewhere, { contentType: "application/octet-stream" }));
  check("a stage holding other bytes with a valid checksum of those bytes: refused, the store does not hold the declared bytes, and the upload ends",
    /does not hold the declared bytes/.test(otherSha.out) && otherSha.ended, otherSha);
  const shortBytes = target.subarray(0, 2999);
  const wrongLen = await forge(target, (key) => objectServer.create(key, shortBytes, { contentType: "application/octet-stream" }));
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

  // ---- possession: after a valid upload, the store holds other bytes of the same length ----
  // The link cells show the store refuses a bad upload. These show the daemon refuses bytes the store
  // reports truthfully but which are not the declared ones, at the stage and at the kept copy.
  const swapped = async (where: "stage" | "durable") => {
    const bytes = randomBytes(6000);
    const digest = sha(bytes);
    const b = await beginFor(bob, bytes);
    const gen = (await listKeys(`objects/${seg}/`))[0]!.split("/")[2];
    const sent = await fetch(b.upload.url, { method: "PUT", headers: putHeaders(b.upload.headers), body: bytes });
    const swap = (key: string) => objectServer.replaceBytes(key, randomBytes(bytes.length));
    let out: string;
    if (where === "stage") {
      swap(`staging/${seg}/${gen}/${b.uploadId}`);
      out = await commit(bob, b.uploadId);
    } else {
      // The kept copy is made inside commit; it is swapped the moment it lands, before commit checks it.
      const real = objectServer.create.bind(objectServer);
      const kept = `objects/${seg}/${gen}/${digest.slice(7)}/${b.uploadId}`;
      objectServer.create = (key, body, meta) => { const r = real(key, body, meta); if (key === kept) swap(key); return r; };
      try { out = await commit(bob, b.uploadId); } finally { objectServer.create = real; }
    }
    const posted = await bob.multicastWithAck("mine", { channel, parts: [part("p", digest, bytes.length)] });
    const confirm = await refusal(confirmAttach(bob, { digest, channel, seq: posted.seq }));
    const ptr = await index.pointer(digest);
    return { status: sent.status, out, confirm, pointer: ptr.value?.state ?? null };
  };

  const possessNc = await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_DATA_CREDS_KIND)))!);
  conns.push(possessNc);
  const configId = (await readArtifactStoreProof(store, space) as ArtifactStoreProofRecord).configId;
  const index = new DirectIndex(await servedIndex(possessNc, space, store, configId));
  const atStage = await swapped("stage");
  check("possession: the stage holds other bytes of the same length with their real SHA-256; commit refuses by name, keeps no pointer, grants no possession",
    atStage.status === 200 && /does not hold the declared bytes/.test(atStage.out) && atStage.pointer === null && /not authorized for that artifact/.test(atStage.confirm), atStage);
  const atCopy = await swapped("durable");
  check("possession: the kept copy holds other bytes of the same length with their real SHA-256; commit refuses by name, keeps no pointer, grants no possession",
    atCopy.status === 200 && /copy does not hold the declared bytes/.test(atCopy.out) && atCopy.pointer !== "kept" && /not authorized for that artifact/.test(atCopy.confirm), atCopy);

  // ---- a request paused inside the store while the endpoint is re-adopted ----
  // The replaced set's store space is closed only after the requests still running on it finish: a
  // commit held inside the store's stage read finishes on the store it began with.
  {
    const bytes = randomBytes(7000);
    const b = await beginFor(alice, bytes);
    await fetch(b.upload.url, { method: "PUT", headers: putHeaders(b.upload.headers), body: bytes });
    let entered!: () => void, release!: () => void;
    const inside = new Promise<void>((r) => { entered = r; });
    const opened = new Promise<void>((r) => { release = r; });
    objectServer.faults.gate = async () => { objectServer.faults.gate = undefined; entered(); await opened; };
    const committing = commit(alice, b.uploadId);
    await inside;
    const facetsBefore = referenceOpenFacets();
    const renewing = refusal(renewDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
    await wait(1500);
    release();
    const [committed, renewed] = await Promise.all([committing, renewing]);
    // The renewal answers while the bind it replaced still closes, so the old store space goes a little later.
    const atAnswer = referenceOpenFacets(), closing = Date.now();
    while (referenceOpenFacets() !== facetsBefore && Date.now() - closing < 15_000) await wait(20);
    check("a commit paused inside the store while the endpoint is re-adopted finishes on the store it began with, the re-adoption completes, and no store space is left open",
      committed === "ok" && renewed === "ok" && referenceOpenFacets() === facetsBefore, { committed, renewed, facetsBefore, atAnswer, after: referenceOpenFacets() });
  }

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
  check("two callers upload the same bytes: same reply, both hold possession, and the store keeps one copy",
    JSON.stringify(a1) === JSON.stringify(b1) && bConfirm === "ok" && copies.length === 1, { a1, b1, bConfirm, copies: copies.length });

  // ---- parallel begins never pass the staging bound ----
  const carol = await agentOf("carol", [channel], [channel]);
  const many = await Promise.all(Array.from({ length: 10 }, () => refusal(raw(carol, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "m", mediaType: "x/y", size: 1000, digest: sha(randomBytes(4)), accept: ["link"] }))));
  check("ten parallel begins by one caller: at most four staged, the rest refused by the bound",
    many.filter((r) => r === "ok").length === 4 && many.filter((r) => /resource-exhausted/.test(r)).length === 6, many.map((r) => r.slice(0, 40)));

  // ---- the sweep and the stray pass, driven on the daemon's own credentials with a moved clock ----
  const dataNc = await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_DATA_CREDS_KIND)))!);
  const sweeperNc = await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_SWEEPER_CREDS_KIND)))!);
  conns.push(dataNc, sweeperNc);
  const sweepKv = await servedIndex(sweeperNc, space, store, configId);
  const { DirectObjects } = await import("../src/artifact-direct-objects.js");
  const material = snapshotMaterialReader(await readDirectMaterialSnapshot(store, space, referenceDirectStore));
  const objs = new DirectObjects(referenceDirectStore.open(space, { material }), referenceDirectStore);
  await objs.prove();
  objs.bindIndex(index);

  // ---- a file larger than a server could hold for everyone: the store says how large ----
  const dora = await agentOf("dora", [channel], [channel]);
  const largeSize = ARTIFACT_MAX_BYTES + 1024 * 1024 + 5;
  // Every 4 KiB block starts with its own number, so a piece out of place changes the digest.
  const pieceOf = (offset: number, length: number) => {
    const b = Buffer.alloc(length, 0xa5);
    for (let block = Math.ceil(offset / 4096); block * 4096 + 8 <= offset + length; block++) b.writeBigUInt64LE(BigInt(block), block * 4096 - offset);
    return b;
  };
  let longest = 0;
  const large = await putArtifact(dora, { size: largeSize, read: async (offset, length) => { longest = Math.max(longest, length); return pieceOf(offset, length); } }, { name: "large.bin", mediaType: "application/octet-stream" });
  const largePost = await dora.multicastWithAck("large", { channel, parts: [part("large.bin", large.digest, large.size)] });
  await confirmAttach(dora, { digest: large.digest, channel, seq: largePost.seq });
  let taken = 0, whole = true;
  const gotLarge = await fetchArtifactTo(bob, large.digest, channel, () => (piece) => { whole &&= taken % 4096 !== 0 || pieceOf(taken, piece.length).equals(piece); taken += piece.length; });
  check("a file of more than 256 MiB goes in from a source read at most 1 MiB at a time, and comes out a piece at a time with its digest verified",
    large.size === largeSize && longest <= 1024 * 1024 && gotLarge.size === largeSize && taken === largeSize && whole, { size: large.size, longest, taken });
  const sized = (size: number) => ({ name: "n", mediaType: "x/y", size, digest: sha(randomBytes(4)), accept: ["link"] });
  const atLimit = await raw(dora, ARTIFACTS_PUT_BEGIN_COMMAND, sized(REFERENCE_MAX_OBJECT_BYTES));
  const beside = await refusal(raw(dora, ARTIFACTS_PUT_BEGIN_COMMAND, sized(REFERENCE_MAX_OBJECT_BYTES)));
  const pastLimit = await refusal(raw(dora, ARTIFACTS_PUT_BEGIN_COMMAND, sized(REFERENCE_MAX_OBJECT_BYTES + 1)));
  check("the store's own limit holds: an upload of that size begins, also beside another one, and one byte more is refused by name before anything is staged",
    beside === "ok" && /resource-exhausted/.test(pastLimit) && pastLimit.includes(`over the ${REFERENCE_MAX_OBJECT_BYTES}-byte artifact limit; nothing was staged`) && /not-executed/.test(pastLimit), { beside, pastLimit });
  const heldFor = (await index.upload(atLimit.uploadId as string)).value!.deadline - Date.now();
  check("an upload is held for an hour and for the time that its bytes take at 256 KiB a second", heldFor > ARTIFACT_STAGE_TTL_MS + 4000_000 && heldFor <= ARTIFACT_STAGE_TTL_MS + 4096_000, { heldFor });
  // A store that names no limit, and one that names a bad one, over the same proven facet.
  const facet = objs.direct as { maxObjectBytes?: number };
  facet.maxObjectBytes = undefined;
  const unnamed = [objs.admits(ARTIFACT_MAX_BYTES), objs.admits(ARTIFACT_MAX_BYTES + 1)];
  const badStore = new DirectObjects({ get direct() { return { ...facet, maxObjectBytes: 0.5 }; }, prove: async () => {} } as never, referenceDirectStore);
  const badLimit = await refusal(badStore.prove());
  const older = await refusal(new DirectObjects({ direct: { at: () => ({}) }, prove: async () => {} } as never, referenceDirectStore).prove());
  facet.maxObjectBytes = REFERENCE_MAX_OBJECT_BYTES;
  check("a store that names no limit takes 256 MiB, and one that names no whole number, or cannot empty an upload, is not bound",
    unnamed[0] === undefined && /over the 268435456-byte artifact limit/.test(unnamed[1] ?? "") && /not a positive whole number/.test(badLimit) && /has no emptyStaged/.test(older), { unnamed, badLimit, older });
  const sweep = (offsetMs: number) => directSweep({ objects: objs, index, kv: sweepKv, charges: new DirectCharges(), locks: new DigestLocks(), fence: () => {}, now: Date.now() + offsetMs, log: (l) => daemonLog.push(l) });

  const s1 = await sweep(2 * 60 * 60 * 1000 + 60_000);
  const copiesAfter = (await listKeys(`objects/${seg}/`)).filter((k) => k.includes(a1.digest.slice(7)));
  check("the stray pass removes the failed uploads' leftovers, and keeps the kept copy",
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

  // ---- a re-adoption over another, valid location is refused while the space's artifacts are elsewhere ----
  {
    const otherServer = await referenceServer(otherSettings);
    await bindReference(store, space, otherSettings);
    const renewed = await refusal(renewDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
    const stillServes = await fetchArtifact(bob, theirs.digest, channel).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
    const otherKeys = otherServer.list("").map((o) => o.key).filter((k) => !k.includes("=proof"));
    const ptr = await index.pointer(theirs.digest);
    check("a re-adoption over another location is refused before it installs: the old store keeps serving, its index is untouched, nothing lands in the other location",
      /in the direct store \(configId [0-9a-f]{12}\); this binding would make them unreachable/.test(renewed) && stillServes === theirs.digest && ptr.value?.state === "kept" && otherKeys.length === 0, { renewed, stillServes, otherKeys });
    // Put the original store back; a renewal over it binds again.
    await bindReference(store, space, settings);
    const back = await refusal(renewDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
    const afterBack = await fetchArtifact(bob, theirs.digest, channel).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
    check("putting the original store back binds again, and the artifact is still there", back === "ok" && afterBack === theirs.digest, { back, afterBack });
  }

  // ---- beginPut and commitPut: the caller hashes, PUTs to the link itself as a browser does, and commits ----
  {
    const bytes = randomBytes(5000);
    const begun = await beginPut(alice, { name: "begun.bin", mediaType: "application/octet-stream", size: bytes.byteLength, digest: sha(bytes) });
    const headers = { ...begun.upload?.headers };
    delete headers["content-length"];
    const sent = begun.upload !== undefined ? (await fetch(begun.upload.url, { method: "PUT", headers, body: new Blob([bytes]) })).status : undefined;
    const committed = await commitPut(alice, begun.uploadId);
    check("beginPut returns an upload link on a direct store, and commitPut commits the bytes PUT there",
      begun.upload !== undefined && sent !== undefined && sent < 300 && committed.digest === sha(bytes) && committed.size === bytes.byteLength, { link: begun.upload !== undefined, sent, committed });
  }

  // ---- a reader removed through the real read ACL ----
  // The provisioner narrows bob's live row in the registry the daemon reads, as a revoke does. Every
  // read verb then refuses him before anything digest-dependent is read. A range link issued before
  // the narrowing is not revoked: it stays usable until its signed expiry, at most 300 s after issue.
  {
    const bytes = randomBytes(70_001);
    const x = await share(alice, bytes, "revoked.bin");
    const listedBefore = (await listArtifacts(bob, { channel })).rows.some((r) => r.digest === x.digest);
    const readBefore = sha((await fetchArtifact(bob, x.digest, channel)).bytes) === x.digest;
    const inlineBefore = await refusal(raw(bob, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest: x.digest, channel, offset: 0 }));
    const issued = await raw(bob, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest: x.digest, channel, offset: 0, accept: ["link"] });
    const receivedAt = Date.now();
    const held = issued.link as { url: string; headers: Record<string, string>; expiresAt: string };

    const bobKey = principalKey(DEV_OWNER, "bob").key;
    await provisionerEp.commitAcl(bobKey, uidOf.get(bob)!, []);
    const denied = async (p: Promise<unknown>) => p.then(() => "ok", (e: { code?: string; message?: string; outcome?: string; details?: unknown }) =>
      JSON.stringify({ code: e.code, message: e.message, outcome: e.outcome, details: e.details }));
    const missing = sha(randomBytes(5));
    const after = {
      list: await denied(listArtifacts(bob, { channel })),
      begin: await denied(raw(bob, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest: x.digest, channel })),
      beginMissing: await denied(raw(bob, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest: missing, channel })),
      inline: await denied(raw(bob, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest: x.digest, channel, offset: 0 })),
      link: await denied(raw(bob, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest: x.digest, channel, offset: 0, accept: ["link"] })),
      linkMissing: await denied(raw(bob, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest: missing, channel, offset: 0, accept: ["link"] })),
    };
    const refusedAs = (r: string, command: string) =>
      r === JSON.stringify({ code: "permission-denied", message: `${command}: not authorized for that channel`, outcome: "not-executed" });
    const collapsed = refusedAs(after.list, "list") && refusedAs(after.begin, "fetch-begin") && refusedAs(after.inline, "fetch-chunk")
      && refusedAs(after.link, "fetch-chunk") && after.beginMissing === after.begin && after.linkMissing === after.link;

    // The held link: its signed expiry is the one the store enforces, and it lies within 300 s of issue.
    const claims = JSON.parse(Buffer.from(new URL(held.url).searchParams.get("c")!, "base64url").toString("utf8")) as
      { method: "GET"; key: string; exp: number; offset: number; length: number };
    const bounded = claims.exp === Date.parse(held.expiresAt) && claims.exp - receivedAt <= ARTIFACT_LINK_MAX_TTL_SECONDS * 1000;
    const honoured = await fetch(held.url, { headers: held.headers });
    const stillHonoured = honoured.status;
    await honoured.arrayBuffer();
    // The held link's own claims, signed by the store with only the expiry reached: the store's rule
    // refuses it, so the held link stops at its signed `exp` without the cell waiting 300 s. The
    // daemon shares this process, so its clock is not moved.
    const lapsed = await fetch(objectServer.sign({ ...claims, exp: Date.now() - 1 }), { headers: held.headers });
    const lapsedBody = await lapsed.text();

    await provisionerEp.commitAcl(bobKey, uidOf.get(bob)!, [channel]);
    const restored = sha((await fetchArtifact(bob, x.digest, channel)).bytes) === x.digest;
    check("a reader narrowed out of the channel through the real read ACL is refused list, fetch-begin and fetch-chunk with the collapsed refusal; a range link already issued is not revoked and stays usable until its signed expiry, at most 300 s after issue, and the store refuses it after that expiry",
      listedBefore && readBefore && /needs a client that downloads directly/.test(inlineBefore) && collapsed
        && bounded && stillHonoured === 206 && lapsed.status === 403 && lapsedBody === "the link has expired" && restored,
      { listedBefore, readBefore, inlineBefore, after, bounded, exp: claims.exp, receivedAt, stillHonoured, lapsed: lapsed.status, lapsedBody, restored });
  }

  // ---- no link anywhere ----
  const all = daemonLog.join("\n");
  check("no link or signature appears in the daemon's log",
    !/[?&]s=[A-Za-z0-9_-]{20}/.test(all) && !all.includes(`127.0.0.1:${settings.port}/o/`), { lines: daemonLog.length });

} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const nc of conns) await nc.close().catch(() => {});
  await handle?.close().catch(() => {});
  await release();
  await stopReferenceServers();
  rmSync(storeRoot, { recursive: true, force: true });
  rmSync(otherRoot, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
