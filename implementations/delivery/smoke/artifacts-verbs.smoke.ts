/**
 * The artifacts verbs end to end, against a real nats-server with real minted credentials and the real
 * delivery daemon serving `artifacts` (A1, checkpoint 2; plan sections 5 and 6).
 *
 *  - put, publish a reference with `multicastWithAck`, confirm-attach on the acknowledged sequence, then a
 *    reader on the channel fetches the bytes and the client verifies the digest;
 *  - fetch runs the read gate first: a peer who may not read the channel gets the gate's refusal for a
 *    digest that exists and for one that does not, byte for byte (S7);
 *  - a reader of the channel asking for a digest nobody attached there gets `unknown digest`;
 *  - every confirm-attach refusal is the same collapsed tuple with no details, across probe shapes: no
 *    such sequence, someone else's post, another channel, a post that does not reference the digest,
 *    and a caller with no possession (S6);
 *  - a repeated confirm leaves the row and its expiry unchanged;
 *  - put refuses before staging past the artifact cap, and a chunk out of order kills the upload;
 *  - the sweep: an unpinned attachment past its expiry turns into `artifact expired` for the next fetch;
 *    a commit with no live attachment and a lapsed reservation is reclaimed (meta and chunks purged,
 *    possession gone), emits `artifact.unconfirmed-commit` once, and a re-put after that needs a new
 *    commit: the old post can no longer be confirmed by the old possession;
 *  - pin clears the expiry, and a pinned attachment survives a sweep past its old expiry;
 *  - S10: a direct get whose body names a sequence (not a subject) yields nothing on the artifact-data
 *    credential.
 *
 * The sweep is driven by calling `sweepOnce` on the daemon's own sweeper credential with a clock moved
 * forward, so lifetimes of days are tested in seconds without touching the daemon's timer.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  ARTIFACT_ATTACHMENT_TTL_MS, ARTIFACT_MAX_BYTES, ARTIFACT_RESERVATION_TTL_MS, ARTIFACTS_CAPABILITY, ARTIFACTS_COMMANDS, ARTIFACTS_ENDPOINT, ARTIFACTS_READ_CAPABILITY,
  ARTIFACTS_CONFIRM_ATTACH_COMMAND, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND,
  artifactAttachBucket, artifactBucket, composeSpaceAuth, confirmAttach,
  CotalEndpoint, createBrokerAuth, createSpaceAccountAuth, DEV_OWNER, fetchArtifact, idFromCreds, isReachable,
  listArtifacts, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity,
  LEASE_TTL_MS, objectStoreStream, pinArtifact, provisionAgentDurables, putArtifact, serverConfig, setupSpaceStreams, fitPutChunk, fetchArtifactTo, EP_REQUEST_HEADER_ALLOWANCE, beginPut, commitPut, type SecretStore,
} from "@cotal-ai/core";
import {
  ARTIFACT_SWEEPER_CREDS_KIND, DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, daemonEndpointKey,
  deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey, ARTIFACT_DATA_CREDS_KIND,
} from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { sweepOnce, UNCONFIRMED_COMMIT_EVENT } from "../src/artifact-sweep.js";
import { ARTIFACT_GRANT_POLICIES, artifactsCommandDefs } from "../src/artifacts-endpoint.js";
import { ArtifactVerbs, DigestLocks } from "../src/artifact-verbs.js";
import type { ServeScope } from "../src/endpoint-bind.js";
import { ArtifactObjects, metaSubject } from "../src/stores/jetstream-store.js";
import { JETSTREAM_ARTIFACT_STORE } from "../src/stores/jetstream-name.js";
import { servedIndex } from "./_artifact-index.js";
import { pickFreePort } from "./_free-port.js";
import { withRequestAccount } from "./_request-account.js";

const EXPECTED_CELLS = 35;
const { check, finish, passed, failed } = createSuite();

const unused = () => { throw new Error("the census must not run a handler"); };
const verbs = new ArtifactVerbs({} as ConstructorParameters<typeof ArtifactVerbs>[0]);
const defs = artifactsCommandDefs({} as ServeScope, verbs, unused);
const policies = new Map(defs.map(def => [def.command, def.grantPolicy]));
check("artifact verb policy census", policies.size === defs.length && defs.length === ARTIFACTS_COMMANDS.length &&
  ARTIFACTS_COMMANDS.every(command => policies.has(command)) && defs.every(def => ARTIFACT_GRANT_POLICIES.includes(def.grantPolicy)), defs.length);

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
const dial = async (servers: string, creds: string): Promise<NatsConnection> =>
  connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}`, reconnect: false });
/** The serialized error of a refused call, or "ok". */
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: { code?: string; message?: string; outcome?: string; details?: unknown }) =>
  JSON.stringify({ code: e.code, message: e.message, outcome: e.outcome, ...(e.details !== undefined ? { details: e.details } : {}) }));

const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-verbs");
const space = `artverbs-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const requestAccount = await withRequestAccount(broker, account, auth);
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js"), extraAccounts: requestAccount.extraAccounts }));
let nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
let release = teardownOnSignal(nats, brokerDir);
let handle: DeliveryServiceHandle | undefined;
const endpoints: CotalEndpoint[] = [];
const conns: NatsConnection[] = [];
const events: string[] = [];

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
  handle = await startDeliveryService({
    context: { accountPublicKey: account.account.pub, lifecycleUid: "artverbs-ctx" },
    space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, "state"), endpoints: [ARTIFACTS_ENDPOINT],
  });
  await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());

  const channel = "work.files", other = "work.other";
  const lifecycles = new Map<string, string>();
  const agentOf = async (actor: string, read: string[], write: string[], capabilities: string[] = [ARTIFACTS_CAPABILITY]) => {
    const uid = mintLifecycleUid();
    lifecycles.set(actor, uid);
    const principal = { owner: DEV_OWNER, actor };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid: uid }, { subscribe: [], allowSubscribe: read });
    const id = newIdentity();
    const creds = await mintCreds(auth, id, "agent", { principal, lifecycleUid: uid, allowSubscribe: read, allowPublish: write, capabilities });
    const ep = new CotalEndpoint({ space, servers, creds, lifecycleUid: uid, channels: [], allowSubscribe: read, watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return ep;
  };
  const alice = await agentOf("alice", [channel, other], [channel, other]);
  const bob = await agentOf("bob", [channel], [channel]);
  const eve = await agentOf("eve", ["elsewhere"], ["elsewhere"]);

  // ---- put, publish, confirm, fetch ----
  const bytes = new Uint8Array(300_000).map((_, i) => (i * 31) % 251);
  const digest = sha(bytes);
  const put = await putArtifact(alice, bytes, { name: "report.bin", mediaType: "application/octet-stream" });
  check("putArtifact commits the bytes and the daemon returns the digest it hashed", put.digest === digest && put.size === bytes.byteLength, put);
  // beginPut and commitPut on a store without the direct path: no link, so the bytes go by put-chunk.
  {
    const small = new Uint8Array(1000).map((_, i) => (i * 7) % 253);
    const begun = await beginPut(alice, { name: "begun.bin", mediaType: "application/octet-stream", size: small.byteLength, digest: sha(small) });
    const chunk = await alice.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId: begun.uploadId, seq: 0, data: Buffer.from(small).toString("base64") });
    if (!chunk.reply.ok) throw new Error(`put-chunk refused: ${chunk.reply.error?.message}`);
    const committed = await commitPut(alice, begun.uploadId);
    check("beginPut returns no link on an inline store, and commitPut commits the chunks sent under its upload id",
      begun.upload === undefined && committed.digest === sha(small) && committed.size === small.byteLength, { begun, committed });
    // Confirmed on the other channel, which nothing here lists, so no later count of unconfirmed
    // commits or of this channel's attachments sees it.
    const begunPart = { kind: "artifact" as const, name: "begun.bin", mediaType: "application/octet-stream", digest: committed.digest, size: committed.size };
    const begunPost = await alice.multicastWithAck("begun", { channel: other, parts: [begunPart] });
    await confirmAttach(alice, { digest: committed.digest, channel: other, seq: begunPost.seq });
  }
  const part = { kind: "artifact" as const, name: "report.bin", mediaType: "application/octet-stream", digest, size: bytes.byteLength };
  const posted = await alice.multicastWithAck("here it is", { channel, parts: [{ kind: "text", text: "here it is" }, part] });
  check("multicastWithAck returns the chat sequence the broker acknowledged", Number.isSafeInteger(posted.seq) && posted.seq > 0 && posted.duplicate === false, posted);
  await confirmAttach(alice, { digest, channel, seq: posted.seq });
  const listed = await listArtifacts(bob, { channel });
  check("after confirm-attach the artifact is listed in the channel", listed.rows.length === 1 && listed.rows[0]!.digest === digest, listed);
  const fetched = await fetchArtifact(bob, digest, channel);
  check("a reader of the channel fetches the bytes and the client verifies the digest", sha(fetched.bytes) === digest && fetched.name === "report.bin", { size: fetched.bytes.byteLength });

  // ---- artifacts-read opens a file and does nothing else, and only for as long as its holder can read the channel ----
  const rita = await agentOf("rita", [channel], [channel], [ARTIFACTS_READ_CAPABILITY]);
  const opened = await fetchArtifact(rita, digest, channel);
  check("artifacts-read opens a file attached in a channel its holder reads", sha(opened.bytes) === digest && opened.name === "report.bin", { size: opened.bytes.byteLength });
  const elsewhere = await refusal(fetchArtifact(rita, digest, other));
  check("artifacts-read opens nothing through a channel its holder does not read", /not authorized for that channel/.test(elsewhere), elsewhere);
  const readerPut = await refusal(putArtifact(rita, new Uint8Array([1, 2, 3]), { name: "no.bin", mediaType: "application/octet-stream" }));
  const readerList = await refusal(listArtifacts(rita, { channel }));
  check("artifacts-read can neither store nor list: the broker refuses both, not-executed",
    [readerPut, readerList].every((r) => /"permission-denied"/.test(r) && /"not-executed"/.test(r)), { readerPut, readerList });
  await provisionAgentDurables(provisionerEp, { owner: DEV_OWNER, actor: "rita", lifecycleUid: lifecycles.get("rita")! }, { subscribe: [], allowSubscribe: ["elsewhere"] });
  const afterwards = await refusal(fetchArtifact(rita, digest, channel));
  check("once its holder may not read the channel any more, the same connection opens the file no longer", /not authorized for that channel/.test(afterwards), afterwards);
  const bobStill = await fetchArtifact(bob, digest, channel);
  check("another reader of the channel still opens it", sha(bobStill.bytes) === digest);

  // ---- E21: each put-chunk is sized inside its own attempt, against that attempt's frame ----
  // The measuring function every attempt runs, on stated budgets over a REAL frame: the actual
  // put-chunk request this agent's attempt would send (route, bind, caller, nonce, deadline).
  const frames: { seq: number; frame: (raw: number) => number }[] = [];
  const probeId = "a".repeat(32);
  for (const seq of [9, 10]) {
    await alice.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId: probeId, seq, data: "AA==" }, {
      fitArgs: (measure) => { frames.push({ seq, frame: (raw) => measure({ uploadId: probeId, seq, data: Buffer.alloc(raw).toString("base64") }) }); return { uploadId: probeId, seq, data: "AA==" }; },
    }).catch(() => undefined);
  }
  const f9 = frames.find((f) => f.seq === 9)!.frame, f10 = frames.find((f) => f.seq === 10)!.frame;
  const budget = f9(3000);
  const fit9 = fitPutChunk(f9, budget, 1 << 20), fit10 = fitPutChunk(f10, budget, 1 << 20);
  check("the attempt's own frame grows a digit from seq 9 to 10, and the fit at the same budget is strictly smaller",
    f10(fit9) === f9(fit9) + 1 && fit10 < fit9 && f9(fit9) <= budget && f10(fit10) <= budget && f10(fit10 + 1) > budget, { fit9, fit10, budget });
  let floor = "";
  try { fitPutChunk(f9, f9(1) - 1, 1 << 20); } catch (e) { floor = `${(e as { code?: string }).code}/${(e as { outcome?: string }).outcome}: ${(e as Error).message}`; }
  check("below the request floor the measuring function refuses before any publish, not-executed, naming the limit",
    /^resource-exhausted\/not-executed: put-chunk: the broker's message limit leaves \d+ bytes for a request and one raw byte/.test(floor), floor);

  // ---- the read gate first (S7) ----
  const unknownDigest = sha(new Uint8Array([9, 9, 9]));
  const gateKnown = await refusal(eve.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest, channel }).then((r) => { if (!r.reply.ok) throw r.reply.error; }));
  const gateUnknown = await refusal(eve.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest: unknownDigest, channel }).then((r) => { if (!r.reply.ok) throw r.reply.error; }));
  check("a peer who may not read the channel gets the same gate refusal for an existing and a missing digest",
    gateKnown === gateUnknown && /not authorized for that channel/.test(gateKnown), { gateKnown, gateUnknown });
  const unknown = await refusal(fetchArtifact(bob, unknownDigest, channel));
  check("a reader asking for a digest nobody attached in the channel gets unknown digest", /unknown digest/.test(unknown), unknown);

  // ---- confirm-attach collapses every refusal (S6) ----
  const confirmRaw = (ep: CotalEndpoint, args: Record<string, unknown>) =>
    refusal(ep.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_CONFIRM_ATTACH_COMMAND, args).then((r) => { if (!r.reply.ok) throw r.reply.error; }));
  const noRef = await alice.multicastWithAck("no reference here", { channel });
  const onOther = await alice.multicastWithAck("on another channel", { channel: other, parts: [part] });
  const probes = {
    noSuchSeq: await confirmRaw(alice, { digest, channel, seq: 9_999_999 }),
    notYourPost: await confirmRaw(bob, { digest, channel, seq: posted.seq }),
    wrongChannel: await confirmRaw(alice, { digest, channel, seq: onOther.seq }),
    noReference: await confirmRaw(alice, { digest, channel, seq: noRef.seq }),
  };
  const bobPost = await bob.multicastWithAck("i did not upload it", { channel, parts: [part] });
  const noPossession = await confirmRaw(bob, { digest, channel, seq: bobPost.seq });
  const shapes = [...Object.values(probes), noPossession];
  const expected = JSON.stringify({ code: "permission-denied", message: "confirm-attach: not authorized for that artifact", outcome: "not-executed" });
  check("every confirm-attach refusal is one collapsed tuple with no details, across five probe shapes",
    shapes.every((s) => s === expected), { ...probes, noPossession });
  const attachKvData = await new Kvm(await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_DATA_CREDS_KIND)))!)).open(artifactAttachBucket(space));
  const before = (await attachKvData.get(`${channel}.${digest.slice(7)}`))!;
  await confirmAttach(alice, { digest, channel, seq: posted.seq });
  const after = (await attachKvData.get(`${channel}.${digest.slice(7)}`))!;
  check("a repeated confirm leaves the attachment row and its expiry unchanged", before.revision === after.revision, { before: before.revision, after: after.revision });

  // ---- put bounds, on agents of their own so their staged uploads block no later put ----
  const carol = await agentOf("carol", [channel], [channel]);
  const begin = (ep: CotalEndpoint, size: number, d: string) =>
    refusal(ep.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "x", mediaType: "x/y", size, digest: d }).then((r) => { if (!r.reply.ok) throw r.reply.error; }));
  const firstHalf = await begin(carol, ARTIFACT_MAX_BYTES, unknownDigest);
  const secondHalf = await begin(carol, ARTIFACT_MAX_BYTES, unknownDigest);
  const small = [await begin(carol, 1, unknownDigest), await begin(carol, 1, unknownDigest)];
  const fifth = await begin(carol, 1, unknownDigest);
  check("uploads that do not fit in memory together are taken, and put-begin refuses an agent's fifth one before staging anything",
    firstHalf === "ok" && secondHalf === "ok" && small.every((r) => r === "ok") && /resource-exhausted/.test(fifth) && /not-executed/.test(fifth), { firstHalf, secondHalf, small, fifth });
  const dave = await agentOf("dave", [channel], [channel]);
  const begun = await dave.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "y", mediaType: "x/y", size: 4, digest: sha(new Uint8Array([1, 2, 3, 4])) });
  const uploadId = (begun.reply.data as { uploadId: string }).uploadId;
  const outOfOrder = await refusal(dave.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId, seq: 1, data: "AQID" }).then((r) => { if (!r.reply.ok) throw r.reply.error; }));
  const afterDead = await refusal(dave.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId, seq: 0, data: "AQID" }).then((r) => { if (!r.reply.ok) throw r.reply.error; }));
  check("a chunk out of order kills the upload, and the next chunk finds no upload", /the upload is dead/.test(outOfOrder) && /no upload/.test(afterDead), { outOfOrder, afterDead });

  // ---- a file larger than the daemon holds in memory, through the default store ----
  const erin = await agentOf("erin", [channel], [channel]);
  const largeSize = ARTIFACT_MAX_BYTES + 1024 * 1024 + 5;
  // Every 4 KiB block starts with its own number, so a piece out of place changes the digest.
  const pieceOf = (offset: number, length: number) => {
    const b = Buffer.alloc(length, 0xa5);
    for (let block = Math.ceil(offset / 4096); block * 4096 + 8 <= offset + length; block++) b.writeBigUInt64LE(BigInt(block), block * 4096 - offset);
    return b;
  };
  const large = await putArtifact(erin, { size: largeSize, read: async (offset, length) => pieceOf(offset, length) }, { name: "large.bin", mediaType: "application/octet-stream" });
  const largePost = await erin.multicastWithAck("large", { channel, parts: [{ ...part, name: "large.bin", digest: large.digest, size: large.size }] });
  await confirmAttach(erin, { digest: large.digest, channel, seq: largePost.seq });
  let taken = 0;
  const gotLarge = await fetchArtifactTo(bob, large.digest, channel, () => (piece) => { taken += piece.length; });
  check("a file of more than 256 MiB goes through the default store, and a reader gets it back with its digest verified",
    large.size === largeSize && gotLarge.size === largeSize && taken === largeSize, { size: large.size, taken });

  // ---- S10: a sequence-addressed direct get yields nothing on artifact-data ----
  const dataNc = await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_DATA_CREDS_KIND)))!);
  conns.push(dataNc);
  let seqRead = "";
  try { await dataNc.request(`$JS.API.DIRECT.GET.${objectStoreStream(artifactBucket(space))}`, JSON.stringify({ seq: 1 }), { timeout: 2000 }); seqRead = "answered"; }
  catch (e) { seqRead = (e as Error).message; }
  check("a body-addressed direct get on the object stream is not authorized for artifact-data (S10)", seqRead !== "answered" && /permission|violation|timeout|no responders/i.test(seqRead), seqRead);

  // ---- pin ----
  await pinArtifact(alice, { digest, channel });
  const pinnedRow = JSON.parse(new TextDecoder().decode((await attachKvData.get(`${channel}.${digest.slice(7)}`))!.value)) as { pinned: boolean };
  check("pin clears the attachment's expiry", pinnedRow.pinned === true, pinnedRow);

  // ---- the sweep, on the daemon's sweeper credential, with the clock moved forward ----
  const sweeperNc = await dial(servers, (await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_SWEEPER_CREDS_KIND)))!);
  conns.push(sweeperNc);
  const sweepKv = await servedIndex(sweeperNc, space, store, JETSTREAM_ARTIFACT_STORE);
  const sweep = (offsetMs: number) => sweepOnce({ space, objects: new ArtifactObjects(dataNc, space, sweeperNc), kv: sweepKv, locks: new DigestLocks(), fence: () => {}, emit: (e) => events.push(JSON.stringify(e)), now: () => Date.now() + offsetMs });

  // A second artifact, attached and unpinned, and a third, committed and never confirmed.
  const b2 = new Uint8Array([5, 6, 7, 8, 9]), d2 = sha(b2);
  await putArtifact(alice, b2, { name: "two.bin", mediaType: "application/octet-stream" });
  const p2 = await alice.multicastWithAck("two", { channel, parts: [{ ...part, name: "two.bin", digest: d2, size: b2.byteLength }] });
  await confirmAttach(alice, { digest: d2, channel, seq: p2.seq });
  const b3 = new Uint8Array([1, 1, 2, 3, 5, 8]), d3 = sha(b3);
  await putArtifact(bob, b3, { name: "three.bin", mediaType: "application/octet-stream" });
  const p3 = await bob.multicastWithAck("three", { channel, parts: [{ ...part, name: "three.bin", digest: d3, size: b3.byteLength }] });

  const r1 = await sweep(ARTIFACT_ATTACHMENT_TTL_MS + 60_000);
  const expired = await refusal(fetchArtifact(bob, d2, channel));
  check("an unpinned attachment past its expiry is tombstoned and the next fetch says artifact expired", r1.tombstoned >= 1 && /artifact expired/.test(expired), { r1, expired });
  const d2meta = (await (await jetstreamManager(sweeperNc, { checkAPI: false })).streams.info(objectStoreStream(artifactBucket(space)), { subjects_filter: metaSubject(space, d2) })).state.subjects ?? {};
  check("the tombstoned artifact's bytes are reclaimed in the same sweep: a tombstone holds nothing", Object.keys(d2meta).length === 0, d2meta);
  const stillPinned = await fetchArtifact(bob, digest, channel);
  check("a pinned attachment survives a sweep past its old expiry", sha(stillPinned.bytes) === digest);
  check("the sweep emits artifact.unconfirmed-commit once, for the finished commit whose confirm never came",
    r1.unconfirmedCommits === 1 && events.length === 1 && JSON.parse(events[0]!).event === UNCONFIRMED_COMMIT_EVENT && JSON.parse(events[0]!).digest === d3, { r1, events });
  check("a digest with no live attachment and a lapsed reservation is reclaimed", r1.digestsReclaimed >= 1, r1);
  const jsm = await jetstreamManager(sweeperNc, { checkAPI: false });
  const metaLeft = (await jsm.streams.info(objectStoreStream(artifactBucket(space)), { subjects_filter: metaSubject(space, d3) })).state.subjects ?? {};
  check("the reclaimed digest's meta is purged from the object stream", Object.keys(metaLeft).length === 0, metaLeft);
  const lateConfirm = await confirmRaw(bob, { digest: d3, channel, seq: p3.seq });
  check("after GC the old post cannot be confirmed: possession died with the blob", lateConfirm === expected, lateConfirm);
  const r2 = await sweep(ARTIFACT_ATTACHMENT_TTL_MS + ARTIFACT_RESERVATION_TTL_MS + 120_000);
  check("a second sweep emits no second unconfirmed-commit event", r2.unconfirmedCommits === 0 && events.length === 1, { r2, events });
  const reput = await putArtifact(bob, b3, { name: "three.bin", mediaType: "application/octet-stream" });
  const p3b = await bob.multicastWithAck("three again", { channel, parts: [{ ...part, name: "three.bin", digest: d3, size: b3.byteLength }] });
  await confirmAttach(bob, { digest: d3, channel, seq: p3b.seq });
  const back = await fetchArtifact(alice, d3, channel);
  check("a re-put after GC is a new verified commit that confirms and fetches", reput.digest === d3 && sha(back.bytes) === d3);

  // ---- E23 on a real broker between the transport and storage floors ----
  // The daemon renews its lease every half TTL, and a renewal the restart swallows unbinds the endpoint
  // until the signer holder's next adoption. So each restart follows a renewal, with a whole interval to spare.
  const leaseRenewed = async () => {
    const before = await alice.readDeliveryLease(0);
    for (const end = Date.now() + LEASE_TTL_MS; Date.now() < end; await wait(100)) {
      const now = await alice.readDeliveryLease(0);
      if (before?.ready && now?.ready && now.incarnation === before.incarnation && now.since > before.since) return wait(500);
    }
    throw new Error(`the delivery daemon did not renew its lease within ${LEASE_TTL_MS} ms`);
  };
  // Restarted over the same store with a limit that carries a small stored chunk and every request and
  // reply this flow needs, but not one full 64 KiB stored chunk. A tiny artifact is stored and fetched;
  // a large one is refused at put-begin, before any byte is staged, naming the limit.
  const restartWith = async (maxPayload: number) => {
    await leaseRenewed();
    await release();
    await new Promise((r) => nats.once("exit", r));
    writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js"), extraAccounts: requestAccount.extraAccounts, maxPayload }));
    nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
    release = teardownOnSignal(nats, brokerDir);
    let ok = false;
    for (let i = 0; i < 150 && !ok; i++) { await wait(200); try { ok = alice.maxPayload === maxPayload && bob.maxPayload === maxPayload; } catch { /* still reconnecting */ } }
    // The daemon's own store connections reconnect too; give them their own moment.
    await wait(2_000);
    return ok;
  };
  const mid = 48 * 1024;
  const midUp = await restartWith(mid);
  const tinyBytes = new Uint8Array(500).map((_, i) => (i * 7) % 251), tinyDigest = sha(tinyBytes);
  const tinyPut = await putArtifact(alice, tinyBytes, { name: "tiny.bin", mediaType: "application/octet-stream" }).then((r) => r.digest, (e: Error) => `!${e.message}`);
  const tinyPost = await alice.multicastWithAck("tiny", { channel, parts: [{ ...part, name: "tiny.bin", digest: tinyDigest, size: tinyBytes.byteLength }] });
  await confirmAttach(alice, { digest: tinyDigest, channel, seq: tinyPost.seq });
  const tinyBack = await fetchArtifact(bob, tinyDigest, channel).then((r) => sha(r.bytes), (e: Error) => `!${e.message}`);
  check("on a broker between the transport and storage floors, a tiny artifact is stored, confirmed and fetched",
    midUp && tinyPut === tinyDigest && tinyBack === tinyDigest, { midUp, tinyPut, tinyBack });
  const big = new Uint8Array(100_000).map((_, i) => (i * 13) % 251);
  const bigRefusal = await refusal(alice.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "big.bin", mediaType: "x/y", size: big.byteLength, digest: sha(big) })
    .then((r) => { if (!r.reply.ok) throw r.reply.error; }));
  check("on that broker a large artifact is refused at put-begin, resource-exhausted, not-executed, naming the limit and what it needs",
    /"code":"resource-exhausted"/.test(bigRefusal) && /not-executed/.test(bigRefusal)
      && new RegExp(`payload limit is too small for this artifact: its max_payload is ${mid} bytes, and storing ${big.byteLength} bytes needs at least`).test(bigRefusal), bigRefusal);

  // ---- E21 on a real broker that is too small: restarted over the same store with a lower limit ----
  // A caller's describe is cached per endpoint and kept across a reconnect (endpoint-control-plane.ts
  // clears it only on refresh, a permission recovery, a currency split or a registry listing), and each
  // attempt reads the connection's CURRENT max_payload. So alice's next put-chunk, after the broker
  // comes back with a limit below one raw byte of that request, meets the request floor for real.
  const low = f9(1) + EP_REQUEST_HEADER_ALLOWANCE - 64;
  const reconnected = await restartWith(low);
  let lowFloor = "";
  const lowStarted = Date.now();
  try {
    await alice.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId: probeId, seq: 0, data: "AA==" }, {
      fitArgs: (measure, budget) => { fitPutChunk((raw) => measure({ uploadId: probeId, seq: 0, data: Buffer.alloc(raw).toString("base64") }), budget, 1000); return {}; },
    });
  } catch (e) { lowFloor = `${(e as { code?: string }).code}/${(e as { outcome?: string }).outcome}: ${(e as Error).message}`; }
  check("after the broker restarts with a lower limit, a put-chunk on the describe the caller already holds refuses before any publish, not-executed, naming the limit",
    reconnected && /^resource-exhausted\/not-executed: put-chunk: the broker's message limit leaves \d+ bytes/.test(lowFloor) && Date.now() - lowStarted < 5_000, { reconnected, low, lowFloor });
  // A caller that must describe now: the reply cannot be published under this limit, and the caller
  // gets a named refusal inside its deadline, not a hang, a bare timeout or a retry loop.
  let tooSmall = "";
  const describeStarted = Date.now();
  try { await alice.describeService(ARTIFACTS_ENDPOINT, { refresh: true, deadlineMs: 20_000 }); tooSmall = "described"; }
  catch (e) { tooSmall = `${(e as { code?: string }).code}: ${(e as Error).message}`; }
  const describeMs = Date.now() - describeStarted;
  check("on a broker whose limit is below the describe reply, the caller gets resource-exhausted naming the payload limit, inside its deadline",
    /^resource-exhausted: describe\(artifacts\) failed: the broker's payload limit is too small: the serialized reply is \d+ bytes and the broker's max_payload is \d+/.test(tooSmall) && describeMs < 20_000, { tooSmall, describeMs });
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const nc of conns) await nc.close().catch(() => {});
  await handle?.close().catch(() => {});
  await release();
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
