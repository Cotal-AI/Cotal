/**
 * Large artifacts on a direct store: the store's declared limits in place of the daemon's per-artifact
 * limit, and uploads in parts, through the REAL direct handlers, the REAL part probe and the REAL direct
 * sweep, against the reference direct store on loopback and a real broker's index buckets. The caller
 * fence, read gate and chat read are stubs, as in `artifacts-direct-cuts`. A "crash" is a barrier that
 * throws; a "lapse" is the clock moved past a hold's bound while its holder waits at a barrier.
 *
 * Cells, each with its control:
 *  - a declared size past 256 MiB is admitted when the store declares a larger single upload, and
 *    refused past the store's largest object and past its single upload when it takes no parts; a store
 *    that declares nothing keeps the revision 3 limit; four uploads in flight bound a lifecycle, bytes do not;
 *  - the part probe: parts are not offered when the store takes a part with other bytes, or when its
 *    abandon rule covers the probe's key and not every key uploads in parts go to; a start whose end
 *    the store set away from its declared age is refused and withholds parts;
 *  - the begin table: one link, parts, or a refusal by name, from size, digest and `accept`;
 *  - the part size: the 16 MiB floor gives way to a store whose largest part is below it;
 *  - one signed link per part, the commit from the store's own list, a read back by range links;
 *  - parts of varied length with `maxSize` or neither: the store's part range at `put-part` and at the
 *    commit, and the issued total against the ceiling, also under two racing `put-part` calls;
 *  - a missing part and a size mismatch refused at commit, leaving the upload open;
 *  - a holder whose completion outlives its hold while the sweep commits changes nothing and answers
 *    `unknown`; a restore paused past its hold is only finished by the resume;
 *  - a restart resumes a `finalizing` row past every deadline and never aborts it; an `open` row past
 *    its deadline is ended and aborted; a resume never undoes, and writes a missing part list row from
 *    the store's record;
 *  - the sweep removes part list rows and objects in parts that nothing names;
 *  - a store without the direct path is unchanged;
 *  - the revision 4 put schemas, against the revision 3 ones.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import {
  ARTIFACTS_CONTRACTS, ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND, ARTIFACTS_PUT_CONTRACTS_R4, ARTIFACTS_PUT_PART_COMMAND,
  artifactAttachBucket, artifactPartsDigest, artifactPossessBucket, artifactReserveBucket, artifactsClusterArtifacts, isReachable, principalKey, setupSpaceStreams,
  type ArtifactStoreDirectLimits, type ArtifactStoreGuard, type ArtifactStoreRecord, type ArtifactStoreSpace, type EpServeContext, type SecretStore,
} from "@cotal-ai/core";
import { readDirectMaterialSnapshot, snapshotMaterialReader } from "@cotal-ai/workspace";
import { referenceDirectStore, referenceServer, stopReferenceServers, type ReferenceDirect } from "@cotal-ai/reference-direct-store";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { ArtifactIndex, type Caller } from "../src/artifact-index.js";
import { ArtifactVerbs, DigestLocks } from "../src/artifact-verbs.js";
import type { ChatEntryForConfirm } from "../src/artifact-chat-read.js";
import { DaemonEndpointBinder, type ServeScope } from "../src/endpoint-bind.js";
import { DirectIndex } from "../src/artifact-direct-index.js";
import { directPartListKey } from "../src/artifact-keys.js";
import { DirectCharges } from "../src/artifact-direct-charges.js";
import { DirectObjects } from "../src/artifact-direct-objects.js";
import { directSweep } from "../src/artifact-direct-sweep.js";
import type { DirectDeps, DirectHoldPoint } from "../src/artifact-direct.js";
import { PART_HOLD_MS } from "../src/artifact-direct-parts.js";
import { probeParts, type DirectState } from "../src/artifact-direct-wire.js";
import { pickFreePort } from "./_free-port.js";
import { bindReference } from "./_reference-bind.js";

const EXPECTED_CELLS = 35;
const { check, finish, passed, failed } = createSuite();

class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  readonly identity = { kind: "injected" as const, coordinate: "memory:parts" };
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}

/** A store without the direct path, in memory: the daemon stages and hashes the bytes itself. */
class MemoryObjects implements ArtifactStoreSpace {
  readonly blockBytes = 64 * 1024;
  private readonly records = new Map<string, { record: ArtifactStoreRecord; bytes: Buffer }>();
  admits(): string | undefined { return undefined; }
  async put(record: Omit<ArtifactStoreRecord, "blocks" | "size">, blocks: readonly Uint8Array[], guard: ArtifactStoreGuard): Promise<ArtifactStoreRecord> {
    guard("the memory write");
    const bytes = Buffer.concat(blocks.map((b) => Buffer.from(b)));
    if (!this.records.has(record.digest)) this.records.set(record.digest, { record: { ...record, size: bytes.length, blocks: blocks.length }, bytes });
    return this.records.get(record.digest)!.record;
  }
  async stat(digest: string): Promise<ArtifactStoreRecord | undefined> { return this.records.get(digest)?.record; }
  async read(digest: string, offset: number, length: number): Promise<Uint8Array | undefined> { return this.records.get(digest)?.bytes.subarray(offset, offset + length); }
  async removeRecord(digest: string): Promise<void> { this.records.delete(digest); }
  async removeBytes(): Promise<void> {}
  async digests(): Promise<string[]> { return [...this.records.keys()]; }
  async prove(): Promise<void> {}
}

const MIB = 1024 * 1024;
const GIB = 1024 * MIB;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
type Refusal = { code?: string; message?: string; outcome?: string };
const refusal = (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Refusal) => JSON.stringify({ code: e.code, message: e.message, outcome: e.outcome }));
const outcomeOf = (p: Promise<unknown>): Promise<{ ok: true; value: unknown } | { ok: false; code?: string; message?: string; outcome?: string }> =>
  p.then((value) => ({ ok: true as const, value }), (e: Refusal) => ({ ok: false as const, code: e.code, message: e.message, outcome: e.outcome }));
const slices = (bytes: Buffer, size: number): Buffer[] => Array.from({ length: Math.ceil(bytes.length / size) }, (_, i) => bytes.subarray(i * size, (i + 1) * size));

/** Ordered barriers: `arm(point)` makes the next arrival wait; `release` lets it go, `crash` throws. */
const barriers = new Map<string, { arrived: () => void; gate: Promise<void> }>();
function arm(point: string): { reached: Promise<void>; release: () => void; crash: () => void } {
  let arrived!: () => void, open!: () => void, fail!: (e: Error) => void;
  const reached = new Promise<void>((r) => { arrived = r; });
  const gate = new Promise<void>((r, j) => { open = r; fail = j; });
  gate.catch(() => {});
  barriers.set(point, { arrived, gate });
  return { reached, release: () => open(), crash: () => fail(new Error(`crashed at ${point}`)) };
}
const hold = async (point: string): Promise<void> => {
  const b = barriers.get(point);
  if (b === undefined) return;
  barriers.delete(point);
  b.arrived();
  await b.gate;
};

// ---- the reference store and the broker ----
const storeRoot = mkdtempSync(join(tmpdir(), "a4-parts-ref-"));
const settings = { root: storeRoot, port: await pickFreePort() };
const objectServer = await referenceServer(settings);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const sd = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", sd, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, sd);
let nc: NatsConnection | undefined;
const space = "artparts";
const inlineSpace = "artpartsinline";
const who = (actor: string, ch: string): Caller => ({ owner: "local", actor, uid: ch.repeat(26) });
let inlineVerbs: ArtifactVerbs | undefined;

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(100); }
  if (!up) throw new Error("broker never came up");
  await setupSpaceStreams({ servers, space });
  await setupSpaceStreams({ servers, space: inlineSpace });
  nc = await connect({ servers });
  const kvm = new Kvm(nc);
  const kv: { attach: KV; possess: KV; reserve: KV } = { attach: await kvm.open(artifactAttachBucket(space)), possess: await kvm.open(artifactPossessBucket(space)), reserve: await kvm.open(artifactReserveBucket(space)) };
  const index = new ArtifactIndex(kv);
  const dindex = new DirectIndex({ possess: kv.possess, reserve: kv.reserve });
  const store = new MemoryStore();
  await bindReference(store, space, settings);
  const material = snapshotMaterialReader(await readDirectMaterialSnapshot(store, space, referenceDirectStore));
  const objects = new DirectObjects(referenceDirectStore.open(space, { material }), referenceDirectStore);
  await objects.prove();
  objects.bindIndex(dindex);
  const ref = objects.inner.direct as ReferenceDirect;
  const charges = new DirectCharges();
  const state: DirectState = { charges, proofFailedFor: undefined, restored: true };
  const daemonLog: string[] = [];
  const probe = () => probeParts(objects, state, "bind", () => {}, (l) => daemonLog.push(l));
  let clock = Date.now();
  const now = () => clock;
  // The store sets each upload's end on the test's clock.
  ref.now = now;
  const direct: DirectDeps = {
    objects: objects as DirectDeps["objects"], index: dindex, charges, proofFailed: () => false, now, hold: (p: DirectHoldPoint) => hold(p),
    partsOffered: () => state.partsFor?.get(ref.configId) ?? { offered: false, reason: "the part probe has not run" },
    withholdParts: (reason) => { (state.partsFor ??= new Map()).set(ref.configId, { offered: false, reason }); },
  };
  const locks = new DigestLocks();
  const chat = new Map<number, ChatEntryForConfirm>();
  let chatSeq = 0;
  const post = (c: Caller, channel: string, digests: string[]): number => {
    chat.set(++chatSeq, { subject: { kind: "chat", owner: c.owner, actor: c.actor, sender: principalKey(c.owner, c.actor).key, rest: channel }, artifactDigests: digests });
    return chatSeq;
  };
  const verbs = new ArtifactVerbs({
    space, stores: () => ({ index, objects }), locks, revision: 4,
    fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }),
    mayReadChannel: async () => {},
    readChatEntry: async (seq) => chat.get(seq),
    direct: () => direct,
    now,
  });
  const binder = new DaemonEndpointBinder({ space, servers: "nats://127.0.0.1:1", tls: false,
    endpoint: { endpoint: ARTIFACTS_ENDPOINT, cluster: artifactsClusterArtifacts(), defs: () => [] }, log: () => {} });
  const live = (binder as unknown as { live: Set<number> }).live;
  let generation = 0;
  const scope = (): ServeScope => { binder.leaseRegained(); live.add(++generation); return { generation, fence: binder.fence }; };
  const s = scope();
  const ctx = (c: Caller, args: Record<string, unknown>) => ({
    identity: {}, subject: { caller: c }, request: { args },
    replyFits: (data: unknown, ceiling: number) => JSON.stringify({ v: 1, id: "x".repeat(32), ok: true, data }).length <= Math.min(ceiling, 1 << 20),
  }) as unknown as EpServeContext;

  type Link = { url: string; origin: string; headers: Record<string, string>; expiresAt: string };
  type Begun = { uploadId: string; upload?: Link; parts?: { partSize?: number; minPartSize?: number; maxPartSize?: number; maxParts: number; expiresAt: string; endsAt: string } };
  type PartLink = { upload: Link };
  const begin = (c: Caller, args: Record<string, unknown>) => verbs.putBegin(s)(ctx(c, { name: "big.bin", mediaType: "x/y", accept: ["link", "parts"], ...args })) as Promise<Begun>;
  const partLink = (c: Caller, uploadId: string, part: number, bytes: Uint8Array, length = bytes.byteLength) =>
    verbs.putPart(s)(ctx(c, { uploadId, part, sha256: sha(bytes), length })) as Promise<PartLink>;
  const sendPart = async (link: PartLink, bytes: Uint8Array): Promise<number> => {
    const { "content-length": _l, ...headers } = link.upload.headers;
    return (await fetch(link.upload.url, { method: "PUT", headers, body: bytes })).status;
  };
  const sendAll = async (c: Caller, uploadId: string, pieces: Buffer[], skip: number[] = []): Promise<number[]> => {
    const out: number[] = [];
    for (let i = 0; i < pieces.length; i++) if (!skip.includes(i + 1)) out.push(await sendPart(await partLink(c, uploadId, i + 1, pieces[i]!), pieces[i]!));
    return out;
  };
  const commit = (c: Caller, uploadId: string, extra: Record<string, unknown> = {}) => verbs.putCommit(s)(ctx(c, { uploadId, ...extra })) as Promise<{ digest: string; size: number; check: { kind: string; partSize?: number; parts?: number; partsDigest?: string } }>;
  /** Read an attached artifact back through range links. */
  const readBack = async (c: Caller, d: string, channel: string, size: number): Promise<Buffer> => {
    const got: Buffer[] = [];
    for (let offset = 0; offset < size;) {
      const r = await verbs.fetchChunk(s)(ctx(c, { digest: d, channel, offset, accept: ["link"] })) as { link: { url: string; headers: Record<string, string> }; length: number };
      got.push(Buffer.from(await (await fetch(r.link.url, { headers: r.link.headers })).arrayBuffer()));
      offset += r.length;
    }
    return Buffer.concat(got);
  };
  const row = async (id: string) => (await dindex.upload(id)).value;
  const pointer = async (d: string) => (await dindex.pointer(d)).value;
  const dsweep = () => directSweep({ objects, index: dindex, kv, charges, locks: new DigestLocks(), fence: () => {}, now: clock, log: (l) => daemonLog.push(l), publishHold: (p) => hold(p) });
  const KIB = 1024;
  const PARTS_LIMITS: ArtifactStoreDirectLimits = {
    maxSingleBytes: 1 * MIB, maxObjectBytes: 4 * GIB,
    parts: { minPartBytes: 256 * KIB, maxPartBytes: 1 * MIB, maxParts: 10_000, abandonAgeDays: 8, absentAfterCompletion: true },
  };
  /** Begin an upload of `bytes` in parts and send every part. */
  const staged = async (c: Caller, bytes: Buffer, args: Record<string, unknown> = { size: bytes.length, digest: sha(bytes) }) => {
    const b = await begin(c, args);
    await sendAll(c, b.uploadId, slices(bytes, b.parts!.partSize!));
    return b;
  };
  /** Split `bytes` into parts of the given lengths. */
  const cut = (bytes: Buffer, lengths: number[]): Buffer[] => {
    let at = 0;
    return lengths.map((n) => bytes.subarray(at, (at += n)));
  };
  const checksOf = (pieces: Buffer[]) => pieces.map((q) => ({ size: q.length, sha256: sha(q) }));

  // ---- the store's declared limits in place of the daemon's per-artifact limit ----
  {
    ref.limits = undefined;
    const fred = who("fred", "f");
    const before = await refusal(begin(fred, { size: 300 * MIB, digest: sha(randomBytes(8)), accept: ["link"] }));
    ref.limits = { maxSingleBytes: 1 * GIB, maxObjectBytes: 2 * GIB };
    const admitted = await outcomeOf(begin(fred, { size: 300 * MIB, digest: sha(randomBytes(8)), accept: ["link"] }));
    const pastObject = await refusal(begin(fred, { size: 2 * GIB + 1, digest: sha(randomBytes(8)), accept: ["link"] }));
    const pastSingle = await refusal(begin(fred, { size: 1 * GIB + 1, digest: sha(randomBytes(8)), accept: ["link", "parts"] }));
    const link = admitted.ok ? (admitted.value as Begun).upload : undefined;
    check("a store that declares no limits keeps the revision 3 limit: 300 MiB is refused by name",
      /resource-exhausted/.test(before) && /over the 268435456-byte artifact limit/.test(before) && /not-executed/.test(before), before);
    check("a store that declares a 1 GiB single upload takes a 300 MiB upload in one request, with the link's origin",
      admitted.ok && link !== undefined && link.origin === objectServer.origin && link.headers["content-length"] === String(300 * MIB), admitted);
    check("past the store's largest object, and past its single upload when it takes no parts, put-begin refuses naming the store's limit",
      /past the store's largest object of 2147483648 bytes/.test(pastObject) && /resource-exhausted/.test(pastObject)
        && /past the store's largest single upload of 1073741824 bytes/.test(pastSingle) && /resource-exhausted/.test(pastSingle), { pastObject, pastSingle });
    const gina = who("gina", "g");
    const four = await Promise.all(Array.from({ length: 4 }, () => refusal(begin(gina, { size: 600 * MIB, digest: sha(randomBytes(8)), accept: ["link"] }))));
    const fifth = await refusal(begin(gina, { size: 1 * MIB, digest: sha(randomBytes(8)), accept: ["link"] }));
    check("a direct store charges no staged bytes: four 600 MiB uploads are in flight at once, and the fifth is refused by the in-flight bound",
      four.every((r) => r === "ok") && /resource-exhausted/.test(fifth) && /4 uploads staged/.test(fifth), { four, fifth });
  }

  // ---- the part probe ----
  {
    ref.limits = PARTS_LIMITS;
    const hank = who("hank", "h");
    const want = { size: 40 * MIB, digest: sha(randomBytes(8)) };
    objectServer.faults.acceptAnyPart = true;
    await probe();
    const takesOther = state.partsFor?.get(ref.configId);
    const refused = await refusal(begin(hank, want));
    objectServer.faults.acceptAnyPart = false;
    await probe();
    const offered = await outcomeOf(begin(hank, want));
    check("parts are withheld while the store takes a part whose bytes are not the signed ones, and offered once the probe passes",
      takesOther?.offered === false && /was taken/.test((takesOther as { reason: string }).reason)
        && /unavailable/.test(refused) && /past its largest single upload/.test(refused) && /not-executed/.test(refused)
        && offered.ok && (offered.value as Begun).parts !== undefined && (offered.value as Begun).upload === undefined,
      { takesOther, refused, offered });
    objectServer.faults.abandonPrefix = `objects/${ref.spaceToken}/=proof/`;
    await probe();
    const proofOnly = state.partsFor?.get(ref.configId);
    objectServer.faults.abandonPrefix = undefined;
    await probe();
    const whole = state.partsFor?.get(ref.configId);
    check("parts are withheld when the store's abandon rule covers the probe's key and not every key uploads in parts go to",
      proofOnly?.offered === false && /abandon rule/.test((proofOnly as { reason: string }).reason) && whole?.offered === true, { proofOnly, whole });
    ref.limits = { ...PARTS_LIMITS, parts: { ...PARTS_LIMITS.parts!, abandonAgeDays: 3 } };
    await probe();
    const shortAge = state.partsFor?.get(ref.configId);
    ref.limits = PARTS_LIMITS;
    await probe();
    check("parts are withheld while the store's declared abandon age is not 8 to 14 days",
      shortAge?.offered === false && /abandon age of 3 days/.test((shortAge as { reason: string }).reason) && state.partsFor?.get(ref.configId)?.offered === true, shortAge);
    const plain = await refusal(begin(hank, { ...want, accept: ["link"] }));
    check("an upload that needs parts and does not accept them is refused by name",
      /failed-precondition/.test(plain) && /must be uploaded in parts/.test(plain), plain);

    // The store's abandon rule ends uploads at 3 days while it declares 8: the probe passes, and the start
    // of a production upload shows the end.
    const holly = who("holly", "y");
    objectServer.faults.abandonDays = 3;
    await probe();
    const probed = state.partsFor?.get(ref.configId);
    const early = await outcomeOf(begin(holly, want));
    const withheld = state.partsFor?.get(ref.configId);
    const next = await refusal(begin(holly, want));
    objectServer.faults.abandonDays = undefined;
    await probe();
    const kept = await outcomeOf(begin(holly, want));
    const keptRow = kept.ok ? await row((kept.value as Begun).uploadId) : undefined;
    check("a start the store would end before its declared abandon age is refused unknown, ends its upload, and withholds parts until the next probe; control: the declared end keeps the upload and records it",
      probed?.offered === true && !early.ok && early.outcome === "unknown" && /would not end this upload at its declared abandon age/.test(early.message ?? "")
        && withheld?.offered === false && /unavailable/.test(next) && /does not offer uploads in parts now/.test(next) && charges.countOf(holly) === 1
        && kept.ok && keptRow?.parts?.storeEndsAt === clock + 8 * 24 * 60 * 60 * 1000 && keptRow.parts.handle !== undefined,
      { probed, early, withheld, next, kept: kept.ok, storeEndsAt: keptRow?.parts?.storeEndsAt });
  }

  // ---- the begin table ----
  {
    const ike = who("ike", "e");
    const small = randomBytes(1000);
    const one = { size: small.length, digest: sha(small) };
    const linked = await begin(ike, { ...one, accept: ["link"] });
    const partsOnly = await begin(ike, { ...one, accept: ["parts"] });
    const none = await refusal(begin(ike, { ...one, accept: [] }));
    const neither = await begin(ike, { accept: ["parts"] });
    const neitherNoParts = await refusal(begin(ike, { accept: ["link"] }));
    const zero = await refusal(begin(ike, { maxSize: 0 }));
    check("put-begin answers by the first row of the begin table: one link when it fits and link is accepted, parts when only parts are, a direct client needed for neither; with no size, parts of varied length, or a refusal by name",
      linked.upload !== undefined && linked.parts === undefined && partsOnly.parts?.partSize === MIB && partsOnly.parts.maxParts === 1 && partsOnly.upload === undefined
        && /failed-precondition/.test(none) && /needs a client that uploads directly/.test(none)
        && neither.parts?.partSize === undefined && neither.parts?.minPartSize === 256 * KIB && neither.parts.maxPartSize === MIB && neither.parts.maxParts === 10_000
        && /must be uploaded in parts/.test(neitherNoParts) && /bad-request/.test(zero) && /at least one byte/.test(zero),
      { linked: linked.upload !== undefined, partsOnly: partsOnly.parts, none, neither: neither.parts, neitherNoParts, zero });
  }

  // ---- the part size ----
  {
    const ivan = who("ivan", "i");
    const low = await begin(ivan, { size: 5 * MIB / 2, digest: sha(randomBytes(8)) });
    ref.limits = { ...PARTS_LIMITS, parts: { ...PARTS_LIMITS.parts!, maxPartBytes: 64 * MIB } };
    const high = await begin(ivan, { size: 40 * MIB, digest: sha(randomBytes(8)) });
    ref.limits = PARTS_LIMITS;
    check("the part size is the 16 MiB floor where the store allows it, and gives way to a store whose largest part is 1 MiB",
      high.parts?.partSize === 16 * MIB && high.parts.maxParts === 3 && low.parts?.partSize === MIB && low.parts.maxParts === 3
        && Date.parse(low.parts.endsAt) - clock === 7 * 24 * 60 * 60 * 1000, { low: low.parts, high: high.parts });
  }

  let janes: { uploadId: string; generation: string; attempt: string; digest: string } | undefined;
  // ---- one link per part, the commit from the store's own list, and the read back ----
  {
    const jane = who("jane", "j");
    const bytes = randomBytes(5 * MIB / 2);
    const d = sha(bytes);
    const b = await begin(jane, { size: bytes.length, digest: d });
    const pieces = slices(bytes, b.parts!.partSize!);
    const links = await Promise.all(pieces.map((p, i) => partLink(jane, b.uploadId, i + 1, p)));
    const wrongLength = await refusal(partLink(jane, b.uploadId, 3, pieces[2]!.subarray(1)));
    const statuses = await Promise.all(links.map((l, i) => sendPart(l, pieces[i]!)));
    const receipt = await commit(jane, b.uploadId);
    const ptr = await pointer(d);
    const r = await row(b.uploadId);
    const list = await dindex.partList(b.uploadId, ptr?.parts?.attempt ?? "0".repeat(32), 3);
    if (ptr?.parts !== undefined && r !== undefined) janes = { uploadId: b.uploadId, generation: r.generation, attempt: ptr.parts.attempt, digest: d };
    check("put-part signs one link per part, and refuses a length the declared size does not give that part",
      new Set(links.map((l) => l.upload.url)).size === 3 && links.every((l) => l.upload.origin === objectServer.origin)
        && statuses.every((st) => st === 200) && /bad-request/.test(wrongLength), { statuses, wrongLength });
    check("put-commit completes from the store's own list: the receipt names the part check over each part's length and SHA-256, the pointer is the upload's own object, and the part list holds each part with its offset",
      receipt.digest === d && receipt.size === bytes.length && receipt.check.kind === "parts" && receipt.check.parts === 3 && receipt.check.partSize === MIB
        && receipt.check.partsDigest === artifactPartsDigest(checksOf(pieces))
        && ptr?.uploadId === b.uploadId && ptr.parts?.partsDigest === receipt.check.partsDigest && r?.state === "committed" && r.parts?.hold === undefined
        && JSON.stringify(list) === JSON.stringify(checksOf(pieces).map((q, i) => ({ ...q, offset: i * MIB }))), { receipt, ptr, state: r?.state, list });
    const channel = "general";
    await verbs.confirmAttach(s)(ctx(jane, { digest: d, channel, seq: post(jane, channel, [d]) }));
    const got: Buffer[] = [];
    for (let offset = 0; offset < bytes.length;) {
      const c = await verbs.fetchChunk(s)(ctx(jane, { digest: d, channel, offset, accept: ["link"] })) as { link: { url: string; headers: Record<string, string> }; length: number };
      const res = await fetch(c.link.url, { headers: c.link.headers });
      got.push(Buffer.from(await res.arrayBuffer()));
      offset += c.length;
    }
    check("an object stored in parts is confirmed and read back by range links, and its bytes hash to the digest",
      sha(Buffer.concat(got)) === d, { read: Buffer.concat(got).length });
  }

  // ---- parts of varied length, with maxSize or neither ----
  type Receipt = { digest: string; size: number; check: { kind: string; partSize?: number; parts?: number; partsDigest?: string } };
  const total = (lengths: number[]) => lengths.reduce((a, b) => a + b, 0);
  {
    const vic = who("vic", "v");
    const lengths = [512 * KIB, MIB, 1];
    const bytes = randomBytes(total(lengths));
    const pieces = cut(bytes, lengths);
    const ceilinged = await begin(vic, { maxSize: 4 * MIB });
    await sendAll(vic, ceilinged.uploadId, pieces);
    const byMax = await outcomeOf(commit(vic, ceilinged.uploadId, { digest: sha(bytes), size: bytes.length }));
    const other = randomBytes(total(lengths));
    const otherPieces = cut(other, lengths);
    const open = await begin(vic, {});
    await sendAll(vic, open.uploadId, otherPieces);
    const byNeither = await outcomeOf(commit(vic, open.uploadId, { digest: sha(other), size: other.length }));
    const list = await dindex.partList(open.uploadId, (await row(open.uploadId))?.parts?.attempt ?? "0".repeat(32), 3);
    const channel = "general";
    await verbs.confirmAttach(s)(ctx(vic, { digest: sha(other), channel, seq: post(vic, channel, [sha(other)]) }));
    const readOther = await readBack(vic, sha(other), channel, other.length);
    const third = randomBytes(total(lengths));
    const sized = await staged(vic, third);
    const sizedReceipt = await commit(vic, sized.uploadId);
    const rm = byMax.ok ? byMax.value as Receipt : undefined, rn = byNeither.ok ? byNeither.value as Receipt : undefined;
    check("(a) parts of 512 KiB, 1 MiB and 1 byte commit with maxSize and with neither: put-begin answers the store's part range and no partSize, the check binds each part's length and SHA-256, the part list gives each offset, and the bytes read back; control: a declared size keeps partSize",
      ceilinged.parts?.partSize === undefined && ceilinged.parts?.minPartSize === 256 * KIB && ceilinged.parts.maxPartSize === MIB && ceilinged.parts.maxParts === 10_000
        && rm !== undefined && rm.check.kind === "parts" && rm.check.partSize === undefined && rm.check.parts === 3 && rm.check.partsDigest === artifactPartsDigest(checksOf(pieces))
        && rn !== undefined && rn.check.partSize === undefined && rn.check.partsDigest === artifactPartsDigest(checksOf(otherPieces))
        && JSON.stringify(list?.map((q) => q.offset)) === JSON.stringify([0, 512 * KIB, 512 * KIB + MIB]) && sha(readOther) === sha(other)
        && sizedReceipt.check.partSize === MIB && sizedReceipt.check.parts === 2,
      { begun: ceilinged.parts, byMax, byNeither, offsets: list?.map((q) => q.offset), sized: sizedReceipt.check });

    const wes = who("wes", "w");
    const shortBytes = randomBytes(total([512 * KIB, 256 * KIB - 1, 1]));
    const shortBegun = await begin(wes, { maxSize: 4 * MIB });
    await sendAll(wes, shortBegun.uploadId, cut(shortBytes, [512 * KIB, 256 * KIB - 1, 1]));
    const below = await refusal(commit(wes, shortBegun.uploadId, { digest: sha(shortBytes), size: shortBytes.length }));
    const shortRow = await row(shortBegun.uploadId);
    const shortAt = ref.at(shortRow!.generation).parts!;
    const stillListed = await shortAt.listParts(shortBegun.uploadId, shortRow!.parts!.handle!);
    const noObject = await shortAt.object(shortBegun.uploadId);
    const minBytes = randomBytes(total([512 * KIB, 256 * KIB, 1]));
    const minBegun = await begin(wes, { maxSize: 4 * MIB });
    await sendAll(wes, minBegun.uploadId, cut(minBytes, [512 * KIB, 256 * KIB, 1]));
    const atMin = await refusal(commit(wes, minBegun.uploadId, { digest: sha(minBytes), size: minBytes.length }));
    check("(b) a part below the store's smallest that is not the last is refused at commit by name from the store's record, the upload open and the store never asked to complete it; control: a part at the smallest commits",
      /put-commit: part 2 holds 262143 bytes, below the store's smallest part of 262144/.test(below) && /not-executed/.test(below) && shortRow?.state === "open"
        && Array.isArray(stillListed) && stillListed.length === 3 && noObject === "absent" && atMin === "ok", { below, state: shortRow?.state, atMin });

    const xan = who("xan", "x");
    const wide = await begin(xan, {});
    const tooLong = await refusal(partLink(xan, wide.uploadId, 1, randomBytes(8), MIB + 1));
    const atMax = await outcomeOf(partLink(xan, wide.uploadId, 1, randomBytes(8), MIB));
    check("(c) put-part refuses a length one byte above the store's largest part by name and issues no link; control: a part at the largest gets its link",
      /bad-request/.test(tooLong) && /put-part: a part holds at most 1048576 bytes/.test(tooLong) && /not-executed/.test(tooLong)
        && atMax.ok && (await row(wide.uploadId))?.parts?.issued === MIB, { tooLong, atMax: atMax.ok });

    const yul = who("yul", "a");
    const full = randomBytes(MIB);
    const fullBegun = await begin(yul, { maxSize: MIB });
    const sent = await sendAll(yul, fullBegun.uploadId, cut(full, [512 * KIB, 512 * KIB]));
    const past = await refusal(partLink(yul, fullBegun.uploadId, 3, randomBytes(1)));
    const atCeiling = await refusal(commit(yul, fullBegun.uploadId, { digest: sha(full), size: MIB }));
    check("(d) once the part links issued sum to maxSize, one more of 1 byte is refused by name; control: the same upload commits at maxSize",
      sent.every((x) => x === 200) && /bad-request/.test(past) && /put-part: this part would take the upload past 1048576 bytes/.test(past) && /not-executed/.test(past)
        && atCeiling === "ok", { sent, past, atCeiling });

    // Two put-part calls race: the first is paused after its check and before its conditioned write.
    const zed = who("zed", "z");
    const race = async (maxSize: number) => {
      const b = await begin(zed, { maxSize });
      const paused = arm("part-checked");
      const first = outcomeOf(partLink(zed, b.uploadId, 1, randomBytes(768 * KIB)));
      await paused.reached;
      const second = await outcomeOf(partLink(zed, b.uploadId, 2, randomBytes(768 * KIB)));
      paused.release();
      return { first: await first, second, issued: (await row(b.uploadId))?.parts?.issued };
    };
    const tight = await race(MIB);
    const roomy = await race(2 * MIB);
    check("two racing put-part calls that together pass maxSize: the one whose write lost reads the row again and is refused, so the issued total stays within the ceiling; control: with room for both, both get links",
      tight.second.ok && !tight.first.ok && tight.first.code === "bad-request" && tight.first.outcome === "not-executed"
        && /put-part: this part would take the upload past 1048576 bytes/.test(tight.first.message ?? "") && tight.issued === 768 * KIB
        && roomy.first.ok && roomy.second.ok && roomy.issued === 2 * 768 * KIB,
      { tight: { first: tight.first, second: tight.second.ok, issued: tight.issued }, roomy: { first: roomy.first.ok, second: roomy.second.ok, issued: roomy.issued } });
  }

  // ---- the sweep removes what no commit names ----
  {
    const j = janes!;
    const at = ref.at(j.generation).parts!;
    const orphanAttempt = "a".repeat(32);
    await dindex.writePartList(j.uploadId, orphanAttempt, [{ size: 1, sha256: sha(Buffer.from("x")) }], () => {});
    // An object in parts that no upload row records.
    const strayId = randomBytes(16).toString("hex");
    const strayBytes = randomBytes(1000);
    const started = await at.start(strayId, () => {});
    const link = await at.partLink(strayId, started.handle, 1, sha(strayBytes), strayBytes.length);
    const strayStatus = await sendPart({ upload: { ...link, origin: new URL(link.url).origin } }, strayBytes);
    const listed = await at.listParts(strayId, started.handle);
    const completed = listed === "absent" ? "absent" : await at.complete(strayId, started.handle, listed.map((q) => ({ number: q.number, etag: q.etag, sha256: q.sha256! })), () => {});
    const strayBefore = await at.object(strayId);
    await dsweep();
    const orphanAfter = await dindex.partList(j.uploadId, orphanAttempt, 1);
    const keptList = await dindex.partList(j.uploadId, j.attempt, 3);
    const strayAfter = await at.object(strayId);
    const keptObject = await at.object(j.uploadId);
    check("the sweep removes the part list rows of an attempt that no row or pointer names, and an object in parts that no row or pointer names; control: a committed object and its part list stay",
      strayStatus === 200 && completed === "completed" && strayBefore !== "absent" && orphanAfter === undefined && strayAfter === "absent"
        && keptList?.length === 3 && keptObject !== "absent" && (await pointer(j.digest))?.uploadId === j.uploadId,
      { strayStatus, completed, orphanAfter, strayAfter, keptList: keptList?.length, keptObject: keptObject !== "absent" });
  }

  // ---- a missing part, and a size mismatch ----
  {
    const kate = who("kate", "k");
    const bytes = randomBytes(5 * MIB / 2);
    const b = await begin(kate, { size: bytes.length, digest: sha(bytes) });
    const pieces = slices(bytes, b.parts!.partSize!);
    await sendAll(kate, b.uploadId, pieces, [2]);
    const missing = await refusal(commit(kate, b.uploadId));
    const stillOpen = (await row(b.uploadId))?.state;
    await sendPart(await partLink(kate, b.uploadId, 2, pieces[1]!), pieces[1]!);
    const done = await refusal(commit(kate, b.uploadId));
    check("a commit with a part missing is refused by name, not-executed, and the upload stays open; once the part is sent the commit lands",
      /part 2 is missing/.test(missing) && /not-executed/.test(missing) && stillOpen === "open" && done === "ok", { missing, stillOpen, done });

    const leo = who("leo", "l");
    const stream = randomBytes(5 * MIB / 2);
    const m = await begin(leo, { maxSize: 3 * MIB });
    await sendAll(leo, m.uploadId, slices(stream, m.parts!.maxPartSize!));
    const noSize = await refusal(commit(leo, m.uploadId, { digest: sha(stream) }));
    const wrongSize = await refusal(commit(leo, m.uploadId, { digest: sha(stream), size: stream.length + 1 }));
    const pastCeiling = await refusal(commit(leo, m.uploadId, { digest: sha(stream), size: 3 * MIB + 1 }));
    const noDigest = await refusal(commit(leo, m.uploadId, { size: stream.length }));
    const right = await outcomeOf(commit(leo, m.uploadId, { digest: sha(stream), size: stream.length }));
    check("an upload begun with maxSize: a commit without its size, with a size the parts do not hold, past the ceiling, or without a digest is refused; the right size and digest commit",
      /the final size was not declared/.test(noSize) && /the parts hold 2621440 bytes, not the declared 2621441/.test(wrongSize) && /past the upload's 3145728-byte ceiling/.test(pastCeiling)
        && /no digest was declared/.test(noDigest) && right.ok && (right.value as { size: number }).size === stream.length
        && [noSize, wrongSize, pastCeiling, noDigest].every((x) => /not-executed/.test(x)), { noSize, wrongSize, pastCeiling, noDigest, right });

    const mia = who("mia", "m");
    const other = randomBytes(5 * MIB / 2);
    const early = await begin(mia, { size: other.length, digest: sha(other) });
    await sendAll(mia, early.uploadId, slices(other, early.parts!.partSize!));
    const otherDigest = await refusal(commit(mia, early.uploadId, { digest: sha(randomBytes(8)) }));
    const otherSize = await refusal(commit(mia, early.uploadId, { size: other.length - 1 }));
    const same = await refusal(commit(mia, early.uploadId, { digest: sha(other), size: other.length }));
    check("a digest or a size declared at both ends must agree: another one is refused, the same one commits",
      /declared at put-begin/.test(otherDigest) && /declared at put-begin/.test(otherSize) && same === "ok", { otherDigest, otherSize, same });
  }

  // ---- a completion that outlives its hold while the sweep commits ----
  {
    const ned = who("ned", "n");
    const bytes = randomBytes(5 * MIB / 2);
    const d = sha(bytes);
    const b = await staged(ned, bytes);
    objectServer.faults.completeAnswer = "part-changed";
    const after = arm("parts-completed");
    const a = outcomeOf(commit(ned, b.uploadId));
    await after.reached;
    objectServer.faults.completeAnswer = undefined;
    clock += PART_HOLD_MS + 60_000;
    await dsweep();
    const byB = await row(b.uploadId);
    after.release();
    const answer = await a;
    const r = await row(b.uploadId);
    const ptr = await pointer(d);
    const rows = await dindex.callerRows(d, ned);
    const list = await dindex.partList(b.uploadId, r?.parts?.attempt ?? "0".repeat(32), 3);
    check("a holder whose completion outlives its hold while the sweep commits writes nothing more and answers unknown: one possession, the part list intact",
      byB?.state === "committed" && !answer.ok && answer.outcome === "unknown" && r?.state === "committed" && ptr?.uploadId === b.uploadId
        && rows.possession.value?.pointerEpoch === ptr.epoch && list?.length === 3, { byB: byB?.state, answer, state: r?.state, list: list?.length });

    const olga = who("olga", "o");
    const more = randomBytes(5 * MIB / 2);
    const c = await staged(olga, more);
    objectServer.faults.completeAnswer = "part-changed";
    const control = await outcomeOf(commit(olga, c.uploadId));
    objectServer.faults.completeAnswer = undefined;
    const rc = await row(c.uploadId);
    check("control: the same answer with no lapse restores the upload to open, removes its part list and answers not-executed",
      !control.ok && control.outcome === "not-executed" && /a part changed during the commit/.test(control.message ?? "") && rc?.state === "open"
        && rc.parts?.final === undefined && (await pointer(sha(more))) === undefined, { control, state: rc?.state });
  }

  // ---- a restore paused past its hold ----
  {
    const pam = who("pam", "p");
    const bytes = randomBytes(5 * MIB / 2);
    const b = await begin(pam, { size: bytes.length, digest: sha(bytes) });
    const pieces = slices(bytes, b.parts!.partSize!);
    const swap = Buffer.from(pieces[1]!); swap[0] = swap[0]! ^ 1;
    const later = await partLink(pam, b.uploadId, 2, swap);
    await sendAll(pam, b.uploadId, pieces);
    const listed = arm("parts-listed");
    const restoring = arm("parts-restoring");
    const a = outcomeOf(commit(pam, b.uploadId));
    await listed.reached;
    // A link issued before the commit started replaces part 2 after the part list was written, so the
    // store refuses the completion and the commit restores.
    const replaced = await sendPart(later, swap);
    listed.release();
    await restoring.reached;
    const markedRow = await row(b.uploadId);
    const marked = markedRow?.parts?.restoring;
    const attempt = markedRow?.parts?.attempt ?? "f".repeat(32);
    const listBefore = await dindex.partList(b.uploadId, attempt, 3);
    clock += PART_HOLD_MS + 60_000;
    await dsweep();
    const byB = await row(b.uploadId);
    restoring.release();
    const answer = await a;
    check("a restore paused past its hold after its restoring write: the resume only finishes the restore, and the paused holder answers unknown",
      replaced === 200 && marked === true && listBefore?.length === 3 && byB?.state === "open" && byB.parts?.attempt === undefined && !answer.ok && answer.outcome === "unknown"
        && /could not be undone/.test(answer.message ?? "") && (await pointer(sha(bytes))) === undefined && (await dindex.partList(b.uploadId, attempt, 3)) === undefined,
      { replaced, marked, list: listBefore?.length, byB: byB?.state, answer });

    const quin = who("quin", "q");
    const more = randomBytes(5 * MIB / 2);
    const c = await begin(quin, { size: more.length, digest: sha(more) });
    const morePieces = slices(more, c.parts!.partSize!);
    const moreSwap = Buffer.from(morePieces[1]!); moreSwap[0] = moreSwap[0]! ^ 1;
    const moreLater = await partLink(quin, c.uploadId, 2, moreSwap);
    await sendAll(quin, c.uploadId, morePieces);
    const listed2 = arm("parts-listed");
    const ctl = outcomeOf(commit(quin, c.uploadId));
    await listed2.reached;
    const attempt2 = (await row(c.uploadId))?.parts?.attempt ?? "f".repeat(32);
    await sendPart(moreLater, moreSwap);
    listed2.release();
    const control = await ctl;
    check("control: with no pause the restore runs to the end: the upload is open, its part list is gone and the commit answers not-executed",
      !control.ok && control.outcome === "not-executed" && /a part changed during the commit/.test(control.message ?? "") && (await row(c.uploadId))?.state === "open"
        && (await dindex.partList(c.uploadId, attempt2, 3)) === undefined, control);
  }

  // ---- a restart resumes a finalizing row and never aborts it ----
  {
    const rita = who("rita", "r");
    const bytes = randomBytes(5 * MIB / 2);
    const d = sha(bytes);
    const b = await staged(rita, bytes);
    const listed = arm("parts-listed");
    const crashed = outcomeOf(commit(rita, b.uploadId));
    await listed.reached;
    listed.crash();
    const first = await crashed;
    const sam = who("sam", "s");
    const openOne = await begin(sam, { size: 5 * MIB / 2, digest: sha(randomBytes(8)) });
    const samRow = (await row(openOne.uploadId))!;
    const samParts = ref.at(samRow.generation).parts!;
    const heldBefore = await samParts.listParts(openOne.uploadId, samRow.parts!.handle!);
    // The restart: a fresh charge ledger rebuilt from the rows, and the clock past the hold, the deadline,
    // the recovery window and the end of an open upload.
    const restarted = new DirectCharges();
    restarted.restore([{ uploadId: b.uploadId, caller: rita, size: 0 }, { uploadId: openOne.uploadId, caller: sam, size: 0 }], clock);
    clock += 8 * 24 * 60 * 60 * 1000;
    await directSweep({ objects, index: dindex, kv, charges: restarted, locks: new DigestLocks(), fence: () => {}, now: clock, log: (l) => daemonLog.push(l) });
    const r = await row(b.uploadId);
    const ptr = await pointer(d);
    const o = await row(openOne.uploadId);
    check("a restart resumes a finalizing row past every deadline: it completes and commits, and the store's upload is never aborted",
      !first.ok && r?.state === "committed" && ptr?.uploadId === b.uploadId && (await ref.at(r.generation).parts!.object(b.uploadId)) !== "absent"
        && restarted.countOf(rita) === 0, { first, state: r?.state });
    const heldAfter = await samParts.listParts(openOne.uploadId, samRow.parts!.handle!);
    check("control: an open upload in parts past its deadline is ended and aborted at the store by the same sweep",
      o?.state === "failed" && o.parts?.abortPending === false && heldBefore !== "absent" && heldAfter === "absent" && restarted.countOf(sam) === 0,
      { state: o?.state, abortPending: o?.parts?.abortPending, heldBefore, heldAfter });
  }

  // ---- a resume never undoes ----
  {
    const bea = who("bea", "b");
    const bytes = randomBytes(5 * MIB / 2);
    const b = await begin(bea, { size: bytes.length, digest: sha(bytes) });
    const pieces = slices(bytes, b.parts!.partSize!);
    const swap = Buffer.from(pieces[1]!); swap[0] = swap[0]! ^ 1;
    const later = await partLink(bea, b.uploadId, 2, swap);
    await sendAll(bea, b.uploadId, pieces);
    const more = randomBytes(5 * MIB / 2);
    const c = await staged(bea, more);
    // Both commits stop after their part list is written and before the completion.
    for (const id of [b.uploadId, c.uploadId]) {
      const listed = arm("parts-listed");
      const stopped = outcomeOf(commit(bea, id));
      await listed.reached;
      listed.crash();
      await stopped;
    }
    const attempt = (await row(b.uploadId))?.parts?.attempt ?? "0".repeat(32);
    const replaced = await sendPart(later, swap);
    clock += PART_HOLD_MS + 60_000;
    await dsweep();
    const rb = await row(b.uploadId);
    const rc = await row(c.uploadId);
    const retried = await outcomeOf(commit(bea, b.uploadId));
    const after = await row(b.uploadId);
    check("a resume that finds a part changed after a stop never undoes: the sweep and a retry answer unknown and keep the row finalizing with its part list; control: the same stop with no change is resumed and committed",
      replaced === 200 && rb?.state === "finalizing" && rb.parts?.restoring !== true && rb.parts?.attempt === attempt
        && !retried.ok && retried.outcome === "unknown" && /a part changed during the commit; retry later/.test(retried.message ?? "")
        && after?.state === "finalizing" && after.parts?.attempt === attempt && (await dindex.partList(b.uploadId, attempt, 3))?.length === 3
        && rc?.state === "committed" && (await pointer(sha(more)))?.uploadId === c.uploadId,
      { replaced, rb: rb?.state, restoring: rb?.parts?.restoring, retried, rc: rc?.state });
  }

  // ---- a resume writes each missing part list row from the store's record ----
  {
    const cal = who("cal", "c");
    const stopAt = async (bytes: Buffer, point: DirectHoldPoint) => {
      const b = await staged(cal, bytes);
      const barrier = arm(point);
      const stopped = outcomeOf(commit(cal, b.uploadId));
      await barrier.reached;
      barrier.crash();
      await stopped;
      return { uploadId: b.uploadId, attempt: (await row(b.uploadId))!.parts!.attempt! };
    };
    // Stopped before the part list: the resume writes it from the store's list of the parts.
    const one = randomBytes(5 * MIB / 2);
    const early = await stopAt(one, "parts-finalizing");
    const noListYet = await dindex.partList(early.uploadId, early.attempt, 3);
    // Stopped after the completion, then a part list row lost: the resume writes it from the object's record.
    const two = randomBytes(5 * MIB / 2);
    const late = await stopAt(two, "parts-completed");
    await kv.possess.delete(directPartListKey(late.uploadId, late.attempt, 0));
    // Control: a row of the attempt that holds other values.
    const three = randomBytes(5 * MIB / 2);
    const wrong = await stopAt(three, "parts-completed");
    await kv.possess.put(directPartListKey(wrong.uploadId, wrong.attempt, 0), JSON.stringify({ o: 0, p: Buffer.alloc(40, 1).toString("base64") }));
    clock += PART_HOLD_MS + 60_000;
    await dsweep();
    const re = await row(early.uploadId), rl = await row(late.uploadId), rw = await row(wrong.uploadId);
    const listEarly = await dindex.partList(early.uploadId, early.attempt, 3);
    const listLate = await dindex.partList(late.uploadId, late.attempt, 3);
    const want = (b: Buffer) => JSON.stringify(checksOf(slices(b, MIB)).map((q, i) => ({ ...q, offset: i * MIB })));
    check("a resume writes each missing part list row before it commits: from the store's list after a stop before the list, and from the completed object's record after a row was lost; control: a row that holds other values keeps the upload finalizing for an operator",
      noListYet === undefined && re?.state === "committed" && JSON.stringify(listEarly) === want(one)
        && rl?.state === "committed" && JSON.stringify(listLate) === want(two)
        && rw?.state === "finalizing" && (await pointer(sha(three))) === undefined
        && daemonLog.some((l) => l.includes(wrong.uploadId) && /held for an operator: put-commit: the stored object does not match the commit/.test(l)),
      { early: re?.state, late: rl?.state, wrong: rw?.state, listEarly: listEarly?.length, listLate: listLate?.length });
  }

  // ---- a store without the direct path is unchanged ----
  {
    const kvi = { attach: await kvm.open(artifactAttachBucket(inlineSpace)), possess: await kvm.open(artifactPossessBucket(inlineSpace)), reserve: await kvm.open(artifactReserveBucket(inlineSpace)) };
    const memory = new MemoryObjects();
    inlineVerbs = new ArtifactVerbs({
      space: inlineSpace, stores: () => ({ index: new ArtifactIndex(kvi), objects: memory }), locks: new DigestLocks(), revision: 4,
      fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }), mayReadChannel: async () => {}, readChatEntry: async () => undefined, now,
    });
    const tom = who("tom", "t");
    const big = await refusal(inlineVerbs.putBegin(s)(ctx(tom, { name: "a", mediaType: "x/y", size: 300 * MIB, digest: sha(randomBytes(8)), accept: ["link", "parts"] })));
    const late = await refusal(inlineVerbs.putBegin(s)(ctx(tom, { name: "a", mediaType: "x/y", maxSize: 1000, accept: ["parts"] })));
    const bytes = randomBytes(1000);
    const b = await inlineVerbs.putBegin(s)(ctx(tom, { name: "a", mediaType: "x/y", size: bytes.length, digest: sha(bytes), accept: ["parts"] })) as Begun;
    await inlineVerbs.putChunk(s)(ctx(tom, { uploadId: b.uploadId, seq: 0, data: bytes.toString("base64") }));
    const out = await inlineVerbs.putCommit(s)(ctx(tom, { uploadId: b.uploadId })) as { digest: string; size: number; check: { kind: string } };
    ref.limits = { maxSingleBytes: 1 * GIB, maxObjectBytes: 2 * GIB };
    const onDirect = await refusal(begin(who("uma", "u"), { size: 300 * MIB, digest: sha(randomBytes(8)), accept: ["link"] }));
    ref.limits = PARTS_LIMITS;
    check("a store without the direct path keeps the 256 MiB limit and stages the bytes itself, while a direct store that declares more takes the same size",
      /over the 268435456-byte artifact limit/.test(big) && onDirect === "ok", { big, onDirect });
    check("a store without the direct path needs the size and the digest at put-begin, ignores accept, and commits with a whole-artifact check",
      /needs the size and the digest/.test(late) && b.upload === undefined && b.parts === undefined && out.digest === sha(bytes) && out.check.kind === "sha256", { late, b, out });
  }

  // ---- the revision 4 put schemas ----
  {
    const r4 = (command: string, dir: "input" | "output", v: unknown) => ARTIFACTS_PUT_CONTRACTS_R4[command]![dir].validate(v) as boolean;
    const r3 = (command: string, dir: "input" | "output", v: unknown) => ARTIFACTS_CONTRACTS[command]![dir].validate(v) as boolean;
    const d = sha(randomBytes(8));
    const big = { name: "a", mediaType: "x/y", size: 3 * GIB, digest: d, accept: ["link", "parts"] };
    const times = { expiresAt: "x", endsAt: "y" };
    check("revision 4 put-begin takes a size past 256 MiB and accept parts, which revision 3 refuses; it takes size, maxSize or neither, never both, and answers one of the two shapes of parts",
      r4(ARTIFACTS_PUT_BEGIN_COMMAND, "input", big) && !r3(ARTIFACTS_PUT_BEGIN_COMMAND, "input", big)
        && r4(ARTIFACTS_PUT_BEGIN_COMMAND, "input", { name: "a", mediaType: "x/y", maxSize: 5 })
        && r4(ARTIFACTS_PUT_BEGIN_COMMAND, "input", { name: "a", mediaType: "x/y" })
        && !r4(ARTIFACTS_PUT_BEGIN_COMMAND, "input", { name: "a", mediaType: "x/y", size: 5, maxSize: 5 })
        && r4(ARTIFACTS_PUT_BEGIN_COMMAND, "output", { uploadId: "a".repeat(32), parts: { partSize: MIB, maxParts: 3, ...times } })
        && r4(ARTIFACTS_PUT_BEGIN_COMMAND, "output", { uploadId: "a".repeat(32), parts: { minPartSize: 1, maxPartSize: MIB, maxParts: 3, ...times } })
        && !r4(ARTIFACTS_PUT_BEGIN_COMMAND, "output", { uploadId: "a".repeat(32), parts: { partSize: MIB, minPartSize: 1, maxPartSize: MIB, maxParts: 3, ...times } }));
    const parts = { kind: "parts", partSize: MIB, parts: 3, partsDigest: d };
    const varied = { kind: "parts", parts: 3, partsDigest: d };
    check("revision 4 put-part and put-commit carry the part shapes, and revision 3 put-commit still refuses a check",
      r4(ARTIFACTS_PUT_PART_COMMAND, "input", { uploadId: "a".repeat(32), part: 1, sha256: d, length: MIB }) && !r4(ARTIFACTS_PUT_PART_COMMAND, "input", { uploadId: "a".repeat(32), part: 0, sha256: d, length: MIB })
        && r4(ARTIFACTS_PUT_PART_COMMAND, "output", { upload: { url: "http://127.0.0.1:1/o", origin: "http://127.0.0.1:1", headers: {}, expiresAt: "x" } })
        && r4(ARTIFACTS_PUT_COMMIT_COMMAND, "output", { digest: d, size: 3 * GIB, check: parts }) && r4(ARTIFACTS_PUT_COMMIT_COMMAND, "output", { digest: d, size: 3 * GIB, check: varied })
        && r4(ARTIFACTS_PUT_COMMIT_COMMAND, "output", { digest: d, size: 1, check: { kind: "sha256" } })
        && !r3(ARTIFACTS_PUT_COMMIT_COMMAND, "output", { digest: d, size: 1, check: { kind: "sha256" } }));
  }
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  inlineVerbs?.dropStaged();
  await nc?.close().catch(() => {});
  await release();
  await stopReferenceServers();
  rmSync(storeRoot, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
