/**
 * The `s3` direct path under crash cuts and takeover races, through the REAL direct
 * handlers and the REAL direct sweep, against versitygw on loopback and a real broker's index buckets.
 * The caller fence, read gate and chat read are stubs: `artifacts-s3-direct` proves them live. A
 * "crash" is a barrier that throws; a "takeover" is the reconciler or a second commit on the same rows.
 *
 * Cells:
 *  - a crash after the marker and before `open → finalizing`: the retry repairs the marker and commits;
 *  - a crash after `finalizing`, and a takeover: the retry resumes from the verified ETag;
 *  - a crash after the pointer and before the stamp: the reconciler stamps, writes the rows, commits;
 *    the dropped reply is retried and gets the same receipt;
 *  - a restart right after the stamp: the stored `publishedSeq` is used, ordering unchanged;
 *  - a crash after the caller's rows and before the receipt, with a re-put by the same caller in
 *    between: the later publication keeps its hold, the retry writes nothing and gets its receipt;
 *  - a receipt retry after a confirm consumed the hold: no older hold is re-created;
 *  - expiry while a copy is held: the commit loses at the publishing CAS and writes nothing;
 *  - a removal claimed and crashed before its row cleanup: Phase 0 finishes it, a new upload of the
 *    digest succeeds under a new epoch, and no stale possession remains;
 *  - a held old possession write landing under a new epoch: confirm and pin refuse it, it does not
 *    protect the digest, and the stale-row pass deletes it;
 *  - a removal held after its row scan, overtaken by a new holder and a new commit: the old removal
 *    fails its claim check and deletes nothing;
 *  - two publications by one caller, the newer writing its reservation first: the older leaves it;
 *  - a confirm held while the same caller re-puts: only the old reservation is consumed;
 *  - a begin held between its charge and its row while the sweep reconciles: the cap holds;
 *  - re-puts over deletion markers: after removal, and after a confirm consumed the reservation;
 *  - pass 2 on a direct store deletes a lapsed reservation at its observed revision only;
 *  - generations: an emptied index allocates a new generation and leaves old objects alone; a
 *    `configId` change refuses; teardown refuses the current generation and removes an old one;
 *  - role isolation: across every cell, no role called outside its row.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import path, { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import { S3Client, CreateBucketCommand, ListObjectsV2Command, PutObjectCommand } from "@aws-sdk/client-s3";
import {
  ARTIFACT_RESERVATION_TTL_MS, ARTIFACTS_ENDPOINT, artifactAttachBucket, artifactPossessBucket, artifactReserveBucket,
  artifactsClusterArtifacts, EpEnvelopeError, isReachable, principalKey, setupSpaceStreams, type EpServeContext, type SecretStore,
} from "@cotal-ai/core";
import { directMaterialReader, writeArtifactStoreS3Material } from "@cotal-ai/workspace";
import { s3ArtifactStore, spaceSegment, removeArtifactGeneration, listArtifactGenerations, type S3DirectStore } from "@cotal-ai/artifact-store-s3";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { ArtifactIndex, type Caller } from "../src/artifact-index.js";
import { ArtifactVerbs, DigestLocks } from "../src/artifact-verbs.js";
import type { ChatEntryForConfirm } from "../src/artifact-chat-read.js";
import { DaemonEndpointBinder, type ServeScope } from "../src/endpoint-bind.js";
import { DirectIndex } from "../src/artifact-direct-index.js";
import { DirectCharges } from "../src/artifact-direct-charges.js";
import { DirectObjects } from "../src/artifact-direct-objects.js";
import { directSweep } from "../src/artifact-direct-sweep.js";
import { sweepOnce } from "../src/artifact-sweep.js";
import { currentGeneration, directPutCommit, type DirectDeps, type DirectHoldPoint } from "../src/artifact-direct.js";
import { directPointerKey, principalDigestKey } from "../src/artifact-keys.js";
import { pickFreePort } from "./_free-port.js";

const EXPECTED_CELLS = 37;
const { check, finish, passed, failed } = createSuite();

function which(name: string): boolean {
  const exts = process.platform === "win32" ? (process.env.PATHEXT ?? ".EXE").split(";") : [""];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) for (const ext of exts) if (dir && existsSync(join(dir, name + ext))) return true;
  return false;
}
if (!which("versitygw")) {
  if (process.platform === "win32") { console.log("  - SKIP: versitygw is installed only on the Linux runner"); process.exit(0); }
  console.error("✗ versitygw is not on PATH; this suite needs a local S3-compatible server");
  process.exit(1);
}

class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  readonly identity = { kind: "injected" as const, coordinate: "memory:cuts" };
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const refusal = (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: { code?: string; message?: string; outcome?: string }) =>
  JSON.stringify({ code: e.code, message: e.message, outcome: e.outcome }));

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

// ---- versitygw and the broker ----
const vgwPort = await pickFreePort();
const vgwDir = mkdtempSync(join(tmpdir(), "a4-cuts-vgw-"));
mkdirSync(join(vgwDir, "data")); mkdirSync(join(vgwDir, "meta"));
const ACCESS = "a4cuts", SECRET = randomBytes(18).toString("hex");
const vgw: ChildProcess = spawn("versitygw", ["--port", `127.0.0.1:${vgwPort}`, "posix", "--sidecar", join(vgwDir, "meta"), join(vgwDir, "data")],
  { env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))), ROOT_ACCESS_KEY: ACCESS, ROOT_SECRET_KEY: SECRET }, stdio: "ignore" });
const endpoint = `http://127.0.0.1:${vgwPort}`;
const bucket = "a4-cuts";
const admin = new S3Client({ endpoint, region: "us-east-1", forcePathStyle: true, credentials: { accessKeyId: ACCESS, secretAccessKey: SECRET },
  requestChecksumCalculation: "WHEN_REQUIRED", responseChecksumValidation: "WHEN_REQUIRED" });
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const sd = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", sd, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, sd);
let nc: NatsConnection | undefined;
const space = "artcuts";
const who = (actor: string, ch: string): Caller => ({ owner: "local", actor, uid: ch.repeat(26) });

try {
  for (let i = 0; i < 100; i++) { try { await admin.send(new CreateBucketCommand({ Bucket: bucket })); break; } catch { await wait(200); } }
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(100); }
  if (!up) throw new Error("broker never came up");
  await setupSpaceStreams({ servers, space });
  nc = await connect({ servers });
  const kvm = new Kvm(nc);
  const kv: { attach: KV; possess: KV; reserve: KV } = { attach: await kvm.open(artifactAttachBucket(space)), possess: await kvm.open(artifactPossessBucket(space)), reserve: await kvm.open(artifactReserveBucket(space)) };
  const index = new ArtifactIndex(kv);
  const dindex = new DirectIndex({ possess: kv.possess, reserve: kv.reserve });
  const store = new MemoryStore();
  await writeArtifactStoreS3Material(store, space, {
    config: { endpoint, region: "us-east-1", bucket, forcePathStyle: true },
    credentials: Object.fromEntries(["uploadSigner", "downloadSigner", "verifier", "promoter", "sweeper"].map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: SECRET }])),
  });
  const material = directMaterialReader(store, space);
  const objects = new DirectObjects(s3ArtifactStore.open(space, { material }), s3ArtifactStore);
  await objects.prove();
  objects.bindIndex(dindex);
  const s3 = objects.inner.direct as S3DirectStore;
  s3.clients.recording = true;
  const charges = new DirectCharges();
  let clock = Date.now();
  const now = () => clock;
  const direct: DirectDeps = { objects: objects as DirectDeps["objects"], index: dindex, charges, proofFailed: () => false, now, hold: (p: DirectHoldPoint) => hold(p) };
  const locks = new DigestLocks();
  const chat = new Map<number, ChatEntryForConfirm>();
  const revoked = new Set<string>();
  let chatSeq = 0;
  const post = (c: Caller, channel: string, digests: string[]): number => {
    chat.set(++chatSeq, { subject: { kind: "chat", owner: c.owner, actor: c.actor, sender: principalKey(c.owner, c.actor).key, rest: channel }, artifactDigests: digests });
    return chatSeq;
  };
  const verbs = new ArtifactVerbs({
    space, stores: () => ({ index, objects }), locks,
    fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }),
    mayReadChannel: async (c, channel) => { if (revoked.has(`${c.actor}/${channel}`)) throw new EpEnvelopeError("permission-denied", "fetch-chunk: not authorized for that channel", undefined, "not-executed"); },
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

  const begin = async (c: Caller, bytes: Uint8Array) =>
    verbs.putBegin(s)(ctx(c, { name: "f.bin", mediaType: "x/y", size: bytes.byteLength, digest: sha(bytes), accept: ["link"] })) as Promise<{ uploadId: string; upload: { url: string; headers: Record<string, string> } }>;
  const send = async (b: { upload: { url: string; headers: Record<string, string> } }, bytes: Uint8Array) => {
    const { "content-length": _l, ...headers } = b.upload.headers;
    return (await fetch(b.upload.url, { method: "PUT", headers, body: bytes })).status;
  };
  const commit = (c: Caller, uploadId: string) => verbs.putCommit(s)(ctx(c, { uploadId }));
  /** A commit by another daemon: the same direct path, without this process's digest lock. */
  const commitElsewhere = (c: Caller, uploadId: string) => directPutCommit(direct, c, uploadId, () => {}, (_d, work) => work());
  /** A sweep barrier that fires only for `digest`. */
  const holdFor = (digest: string) => (p: string, d: string) => (d === digest ? hold(p) : Promise.resolve());
  const putAll = async (c: Caller, bytes: Uint8Array) => { const b = await begin(c, bytes); await send(b, bytes); return { ...b, receipt: await commit(c, b.uploadId) }; };
  const confirm = (c: Caller, channel: string, digest: string) => verbs.confirmAttach(s)(ctx(c, { digest, channel, seq: post(c, channel, [digest]) }));
  const pin = (c: Caller, channel: string, digest: string) => verbs.pin(s)(ctx(c, { digest, channel }));
  const row = async (id: string) => (await dindex.upload(id)).value;
  const pointer = async (d: string) => (await dindex.pointer(d)).value;
  const callerRows = (d: string, c: Caller) => dindex.callerRows(d, c);
  const sweepKv = kv;
  const dsweep = (extra: Partial<Parameters<typeof directSweep>[0]> = {}) =>
    directSweep({ objects, index: dindex, kv: sweepKv, charges, locks: new DigestLocks(), fence: () => {}, now: clock, log: () => {}, ...extra });
  const pass2 = () => sweepOnce({ space, objects, kv: sweepKv, locks: new DigestLocks(), fence: () => {}, emit: () => {}, now, direct: async () => ({}) as never });
  const keys = async (prefix: string) => ((await admin.send(new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix }))).Contents ?? []).map((c) => c.Key!);
  const seg = spaceSegment(space);
  const alice = who("alice", "a"), bob = who("bob", "b"), carol = who("carol", "c");

  // ---- an upload link used again after commit, while it is still valid ----
  {
    const bytes = randomBytes(4321);
    const b = await begin(alice, bytes);
    const firstPut = await send(b, bytes);
    await commit(alice, b.uploadId);
    const secondPut = await send(b, bytes);
    const stageKeys = (await keys(`staging/${seg}/`)).filter((k) => k.endsWith(b.uploadId));
    check("an upload link used again after its commit, before it expires, is refused (412) and stores nothing",
      firstPut === 200 && secondPut === 412 && stageKeys.length <= 1, { firstPut, secondPut, stageKeys: stageKeys.length });
    // Once the link is spent, the stray pass removes the stage.
    clock += 11 * 60 * 1000;
    await dsweep();
    const after = (await keys(`staging/${seg}/`)).filter((k) => k.endsWith(b.uploadId));
    check("once the link is spent, the stray pass removes the committed upload's stage", stageKeys.length === 1 && after.length === 0, { before: stageKeys.length, after: after.length });
  }

  // ---- a verified upload commits even while its caller's staging bound is full ----
  {
    const erin = who("erin", "e");
    const first = randomBytes(6543);
    const b = await begin(erin, first); await send(b, first);
    const fill = await Promise.all(Array.from({ length: 3 }, () => refusal(begin(erin, randomBytes(64)))));
    const over = await refusal(begin(erin, randomBytes(64)));
    const committed = await refusal(commit(erin, b.uploadId));
    check("a verified upload commits while its caller's other uploads fill the staging bound: its charge was taken at begin and is not counted again",
      fill.every((r) => r === "ok") && /resource-exhausted/.test(over) && committed === "ok", { fill, over, committed });
  }

  // ---- crash after the marker, before finalizing ----
  const firstBytes = randomBytes(5000);
  {
    const bytes = firstBytes;
    const b = await begin(alice, bytes);
    await send(b, bytes);
    const cut = arm("after-marker");
    const first = refusal(commit(alice, b.uploadId));
    await cut.reached; cut.crash();
    const r1 = await first;
    const stillOpen = (await row(b.uploadId))?.state;
    const retry = await commit(alice, b.uploadId);
    check("a crash after the marker and before finalizing: the row stays open, the retry repairs the marker and commits",
      /crashed at after-marker/.test(r1) && stillOpen === "open" && retry.digest === sha(bytes) && (await row(b.uploadId))?.state === "committed", { r1, stillOpen });
  }

  // ---- crash after finalizing; the retry resumes from the verified ETag ----
  {
    const bytes = randomBytes(6000);
    const b = await begin(alice, bytes);
    await send(b, bytes);
    const cut = arm("after-finalizing");
    const first = refusal(commit(alice, b.uploadId));
    await cut.reached; cut.crash();
    await first;
    const mid = await row(b.uploadId);
    const retry = await commit(alice, b.uploadId);
    check("a crash after finalizing: the retry resumes from the stored ETag, copies, and commits",
      mid?.state === "finalizing" && typeof mid.verified?.etag === "string" && retry.digest === sha(bytes), { state: mid?.state });
  }

  // ---- crash after the pointer, before the stamp; the reconciler finishes; the dropped reply is retried ----
  let reconciledDigest = "";
  {
    const bytes = randomBytes(7000);
    const b = await begin(bob, bytes);
    await send(b, bytes);
    const cut = arm("after-pointer");
    const first = refusal(commit(bob, b.uploadId));
    await cut.reached; cut.crash();
    await first;
    const mid = await row(b.uploadId);
    clock += 11 * 60 * 1000;
    const rep = await dsweep();
    const after = await row(b.uploadId);
    const retry = await commit(bob, b.uploadId);
    const rows = await callerRows(sha(bytes), bob);
    reconciledDigest = sha(bytes);
    check("a crash after the pointer and before the stamp: the reconciler stamps, writes the caller's rows and commits; the retried reply gets the same receipt",
      mid?.state === "publishing" && mid.pointerEpoch === undefined && rep.reconciled === 1 && after?.state === "committed"
        && retry.digest === sha(bytes) && rows.possession.value?.pointerEpoch === after.pointerEpoch && rows.reservation.value?.pointerEpoch === after.pointerEpoch, { rep, mid: mid?.state, after: after?.state });
  }

  // ---- a restart right after the stamp: the stored publishedSeq is used ----
  {
    const bytes = randomBytes(7100);
    const b = await begin(carol, bytes);
    await send(b, bytes);
    const cut = arm("after-stamp");
    const first = refusal(commit(carol, b.uploadId));
    await cut.reached; cut.crash();
    await first;
    const stamped = await row(b.uploadId);
    const r = await dindex.upload(b.uploadId);
    const rev = "revision" in r ? r.revision : -1;
    const retry = await commit(carol, b.uploadId);
    const pos = (await callerRows(sha(bytes), carol)).possession.value;
    check("a restart right after the epoch and sequence stamp: the resumed publication uses the stored publishedSeq, not the row's later revision",
      typeof stamped?.publishedSeq === "number" && stamped.publishedSeq < rev && pos?.publishedSeq === stamped.publishedSeq && retry.digest === sha(bytes),
      { stamped: stamped?.publishedSeq, rev, pos: pos?.publishedSeq });
  }

  // ---- crash after the caller's rows, a re-put by the same caller in between, then the retry ----
  {
    const bytes = randomBytes(8000);
    const b1 = await begin(alice, bytes);
    await send(b1, bytes);
    const cut = arm("before-receipt");
    const first = refusal(commit(alice, b1.uploadId));
    await cut.reached; cut.crash();
    await first;
    const b2 = await begin(alice, bytes);
    await send(b2, bytes);
    await commit(alice, b2.uploadId);
    const later = await callerRows(sha(bytes), alice);
    const retry = await commit(alice, b1.uploadId);
    const afterRetry = await callerRows(sha(bytes), alice);
    check("a crash before the receipt, then a re-put by the same caller: the later publication's rows stay, the retry writes nothing and gets its receipt",
      retry.digest === sha(bytes) && afterRetry.possession.value?.reservationId === later.possession.value?.reservationId
        && afterRetry.reservation.value?.reservationId === later.reservation.value?.reservationId
        && "revision" in afterRetry.possession && "revision" in later.possession && afterRetry.possession.revision === later.possession.revision,
      { later: later.possession.value?.reservationId, after: afterRetry.possession.value?.reservationId });
  }

  // ---- receipt retry after a confirm consumed the hold: no older hold comes back ----
  {
    const bytes = randomBytes(8100);
    const b = await begin(bob, bytes);
    await send(b, bytes);
    const cut = arm("before-receipt");
    const first = refusal(commit(bob, b.uploadId));
    await cut.reached; cut.crash();
    await first;
    await confirm(bob, "team.r", sha(bytes));
    const consumed = (await callerRows(sha(bytes), bob)).reservation.value;
    const retry = await commit(bob, b.uploadId);
    const after = (await callerRows(sha(bytes), bob)).reservation.value;
    check("a receipt retry after a confirm consumed the hold re-creates no reservation",
      consumed === undefined && after === undefined && retry.digest === sha(bytes), { consumed, after });
  }

  // ---- expiry while a copy is held ----
  {
    const bytes = randomBytes(9000);
    const b = await begin(carol, bytes);
    await send(b, bytes);
    const cut = arm("after-copy");
    const first = refusal(commit(carol, b.uploadId));
    await cut.reached;
    clock += 2 * 60 * 60 * 1000 + 60_000;
    await dsweep();
    const expired = (await row(b.uploadId))?.state;
    cut.release();
    const r = await first;
    check("expiry while a copy is held: the sweep fails the row, and the commit loses the publishing CAS and publishes nothing",
      expired === "failed" && /no longer open|could not be finished/.test(r) && (await pointer(sha(bytes))) === undefined
        && (await callerRows(sha(bytes), carol)).possession.value === undefined, { expired, r });
  }

  // ---- a removal claimed and crashed before its row cleanup; Phase 0 finishes; a new upload under a new epoch ----
  let removedDigest = "";
  {
    const bytes = randomBytes(10_000);
    const d = sha(bytes);
    removedDigest = d;
    await putAll(alice, bytes);
    const oldEpoch = (await pointer(d))!.epoch;
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    // Pass 2 removes the lapsed reservation; then the claim, held and crashed.
    await pass2();
    const cut = arm("claimed");
    const crashed = refusal(dsweep({ hold: holdFor(d) }));
    await cut.reached; cut.crash();
    await crashed;
    const claimed = (await pointer(d))?.state;
    const stale = (await callerRows(d, alice)).possession.value;
    const r0 = await dsweep();
    const gone = await pointer(d);
    const staleGone = (await callerRows(d, alice)).possession.value;
    const again = await putAll(bob, bytes);
    const newEpoch = (await pointer(d))?.epoch;
    check("a removal crashed after its claim and before its row cleanup: recovery resolves the claim, then deletes the rows, the object and the pointer; a new upload gets a new epoch",
      claimed === "claiming" && stale !== undefined && r0.removalsFinished >= 1 && gone === undefined && staleGone === undefined
        && again.receipt.digest === d && newEpoch !== undefined && newEpoch !== oldEpoch, { claimed, r0, newEpoch, oldEpoch });
  }

  // ---- a held old possession write lands under a new epoch ----
  {
    const d = removedDigest;
    const epoch = (await pointer(d))!.epoch;
    const forged = { size: 1, name: "x", mediaType: "x/y", committedAt: clock, reservationId: "00000000-0000-4000-8000-000000000000", pointerEpoch: "f".repeat(32), publishedSeq: 1 };
    const r = await dindex.callerRows(d, carol);
    await dindex.writePossession(d, carol, r.possession, forged, () => {});
    await dindex.writeReservation(d, carol, r.reservation, { deadline: clock + ARTIFACT_RESERVATION_TTL_MS, reservationId: forged.reservationId, pointerEpoch: forged.pointerEpoch, publishedSeq: 1 }, () => {});
    const conf = await refusal(confirm(carol, "team.s", d));
    await confirm(bob, "team.s", d);
    const pinned = await refusal(pin(carol, "team.s", d));
    const rep = await dsweep();
    const left = await dindex.callerRows(d, carol);
    check("a stale-epoch possession landing late: confirm and pin refuse it, and the stale-row pass deletes it and its reservation",
      /not authorized for that artifact/.test(conf) && /not authorized for that artifact/.test(pinned) && rep.staleRows >= 2
        && left.possession.value === undefined && left.reservation.value === undefined && (await pointer(d))?.epoch === epoch, { conf, pinned, rep });
  }

  // ---- a removal held after its row scan, overtaken ----
  {
    const bytes = randomBytes(11_000);
    const d = sha(bytes);
    await putAll(alice, bytes);
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    await pass2();
    const scanned = arm("rows-scanned");
    const oldHolder = dsweep({ hold: holdFor(d) });
    await scanned.reached;
    // A new holder finishes the removal, then a new verified commit by another caller.
    await dsweep();
    const fresh = await putAll(carol, bytes);
    const freshRows = await callerRows(d, carol);
    scanned.release();
    await oldHolder;
    const after = await callerRows(d, carol);
    await confirm(carol, "team.o", d);
    check("a removal held after its scan and overtaken: the old holder fails its claim check and deletes nothing of the new epoch; the new committer confirms",
      fresh.receipt.digest === d && after.possession.value?.reservationId === freshRows.possession.value?.reservationId
        && (await pointer(d))?.state === "kept", { after: after.possession.value?.reservationId });
  }

  // ---- two publications by one caller: the newer writes its rows while the older is stalled ----
  {
    const bytes = randomBytes(12_000);
    const d = sha(bytes);
    const older = await begin(bob, bytes); await send(older, bytes);
    const newer = await begin(bob, bytes); await send(newer, bytes);
    // The older takes the lower sequence and stalls right after its stamp, before its rows.
    const olderHold = arm("after-stamp");
    const olderRun = refusal(commit(bob, older.uploadId));
    await olderHold.reached;
    // The newer, on another daemon, takes a higher sequence and writes its reservation and possession.
    const newerHold = arm("after-rows");
    const newerRun = commitElsewhere(bob, newer.uploadId);
    await newerHold.reached;
    const newerRes = (await callerRows(d, bob)).reservation.value;
    olderHold.release();
    const or = await olderRun;
    const mid = await callerRows(d, bob);
    newerHold.release();
    const nr = await newerRun;
    const fin = await callerRows(d, bob);
    check("an older publication never replaces the rows a newer one wrote; both get receipts, and the newer keeps its own hold",
      or === "ok" && nr.digest === d && mid.reservation.value?.reservationId === newerRes?.reservationId
        && fin.reservation.value?.reservationId === newerRes?.reservationId && fin.possession.value?.reservationId === newerRes?.reservationId,
      { or, newer: newerRes?.reservationId, mid: mid.reservation.value?.reservationId });
  }

  // ---- the handoff between reservation and possession, across publishers of one caller ----
  {
    // Older A pauses right after its own reservation; newer B then writes both rows. A must not write
    // possession past B, and B's rows are what remain.
    const bytes = randomBytes(12_500);
    const d = sha(bytes);
    const a = await begin(carol, bytes); await send(a, bytes);
    const b = await begin(carol, bytes); await send(b, bytes);
    const aHold = arm("after-reservation");
    const aRun = refusal(commit(carol, a.uploadId));
    await aHold.reached;
    const aRes = (await callerRows(d, carol)).reservation.value?.reservationId;
    const br = await commitElsewhere(carol, b.uploadId);
    const bRows = await callerRows(d, carol);
    aHold.release();
    const ar = await aRun;
    const fin = await callerRows(d, carol);
    check("an older publication paused after its own reservation writes no possession past a newer one; the newer one's rows remain",
      ar === "ok" && br.digest === d && aRes !== undefined && aRes !== bRows.reservation.value?.reservationId
        && fin.possession.value?.reservationId === bRows.possession.value?.reservationId && fin.reservation.value?.reservationId === bRows.reservation.value?.reservationId,
      { ar, aRes, b: bRows.reservation.value?.reservationId, fin: fin.possession.value?.reservationId });
  }
  {
    // Newer B pauses between its reservation and its possession; older A then runs. A sees only B's
    // newer reservation, writes neither row, and does not acknowledge until B's pair is whole; then
    // both finish, with B's rows.
    const bytes = randomBytes(12_700);
    const d = sha(bytes);
    const a = await begin(alice, bytes); await send(a, bytes);
    const b = await begin(alice, bytes); await send(b, bytes);
    const aStamp = arm("after-stamp");
    const aRun = refusal(commit(alice, a.uploadId));
    await aStamp.reached;
    const bHold = arm("after-reservation");
    const bRun = commitElsewhere(alice, b.uploadId);
    await bHold.reached;
    const mid = await callerRows(d, alice);
    aStamp.release();
    const aEarly = await aRun;
    const afterA = await callerRows(d, alice);
    bHold.release();
    const br = await bRun;
    const aLater = await refusal(commit(alice, a.uploadId));
    const fin = await callerRows(d, alice);
    check("an older publication that sees only a newer reservation writes neither row and waits; once the newer pair is whole, both get receipts with the newer rows",
      /later upload of the same bytes by you is still being committed/.test(aEarly) && (await row(a.uploadId))?.state !== "failed" && br.digest === d && aLater === "ok"
        && mid.possession.value === undefined && afterA.possession.value === undefined
        && afterA.reservation.value?.reservationId === mid.reservation.value?.reservationId
        && fin.possession.value?.reservationId === mid.reservation.value?.reservationId, { aEarly, aLater, mid: mid.reservation.value?.reservationId, afterA: afterA.possession.value });
  }

  {
    // The precise handoff cut: older A has read its own reservation and is about to write possession;
    // newer B then replaces the reservation and pauses before its own possession. A's possession CAS may
    // land, but A does not acknowledge on B's hold alone: it settles only once B's pair is whole.
    const bytes = randomBytes(12_900);
    const d = sha(bytes);
    const a = await begin(bob, bytes); await send(a, bytes);
    const b = await begin(bob, bytes); await send(b, bytes);
    // Hold A right before its possession write. The hold wraps the index call itself, so it marks the
    // same point whatever barriers the code under test has.
    const aCut = arm("possession-write");
    const origWrite = dindex.writePossession.bind(dindex);
    let heldA = false;
    (dindex as unknown as { writePossession: typeof origWrite }).writePossession = async (...args) => {
      if (!heldA) { heldA = true; await hold("possession-write"); }
      return origWrite(...args);
    };
    const aRun = refusal(commit(bob, a.uploadId));
    await aCut.reached;
    const bCut = arm("after-reservation");
    const bRun = commitElsewhere(bob, b.uploadId);
    await bCut.reached;
    aCut.release();
    const aEarly = await Promise.race([aRun.then((r) => `settled:${r}`), new Promise<string>((r) => setTimeout(() => r("waiting"), 1500))]);
    const aRow = await row(a.uploadId);
    (dindex as unknown as { writePossession: typeof origWrite }).writePossession = origWrite;
    bCut.release();
    const br = await bRun;
    const ar = await aRun;
    const fin = await callerRows(d, bob);
    check("an older publication whose reservation is replaced just before its possession write does not acknowledge on the newer hold alone",
      !aEarly.startsWith("settled:ok") && aRow?.state === "publishing" && br.digest === d
        && fin.possession.value?.reservationId === fin.reservation.value?.reservationId, { aEarly, aRow: aRow?.state, ar, fin: fin.possession.value?.reservationId });
  }

  // ---- a confirm racing a re-put: the re-put lands between the confirm's possession read and its consume ----
  {
    const bytes = randomBytes(13_000);
    const d = sha(bytes);
    const first = await putAll(alice, bytes);
    const r1 = (await callerRows(d, alice)).reservation.value?.reservationId;
    const b2 = await begin(alice, bytes); await send(b2, bytes);
    const orig = index.consumeReservation.bind(index);
    let reput = "";
    (index as unknown as { consumeReservation: typeof orig }).consumeReservation = async (...a) => {
      reput = await refusal(commitElsewhere(alice, b2.uploadId));
      return orig(...a);
    };
    await confirm(alice, "team.h", d);
    (index as unknown as { consumeReservation: typeof orig }).consumeReservation = orig;
    const res = (await callerRows(d, alice)).reservation.value;
    check("a confirm racing a re-put by the same caller consumes only the reservation it read; the re-put's new 24 h hold survives",
      first.receipt.digest === d && reput === "ok" && res !== undefined && res.reservationId !== r1, { reput, r1, res: res?.reservationId });
  }

  // ---- a begin held between charge and row create while the sweep reconciles ----
  {
    const dave = who("dave", "d");
    const holds: Promise<unknown>[] = [];
    const firstGate = arm("begin-row");
    const origWrite = dindex.writeUpload.bind(dindex);
    let heldOnce = false;
    (dindex as unknown as { writeUpload: typeof dindex.writeUpload }).writeUpload = async (...a) => {
      if (!heldOnce) { heldOnce = true; await hold("begin-row"); }
      return origWrite(...a);
    };
    holds.push(refusal(begin(dave, randomBytes(100))));
    await firstGate.reached;
    await charges.reconcile(async () => undefined, clock, 60 * 60 * 1000);
    const more = await Promise.all(Array.from({ length: 6 }, () => refusal(begin(dave, randomBytes(100)))));
    firstGate.release();
    await Promise.all(holds);
    (dindex as unknown as { writeUpload: typeof dindex.writeUpload }).writeUpload = origWrite;
    check("a begin held between its charge and its row survives a reconcile: with it, at most four uploads are charged",
      more.filter((r) => r === "ok").length === 3 && more.filter((r) => /resource-exhausted/.test(r)).length === 3, more.map((r) => r.slice(0, 30)));
  }

  // ---- re-puts over deletion markers ----
  {
    const bytes = randomBytes(14_000);
    const d = sha(bytes);
    await putAll(bob, bytes);
    await confirm(bob, "team.t", d);
    const rereput = await refusal(putAll(bob, bytes));
    const res = (await callerRows(d, bob)).reservation.value;
    check("a re-put after a confirm consumed the reservation writes over the deletion marker", rereput === "ok" && res !== undefined, { rereput });
    const d1 = sha(firstBytes);
    const markers = await Promise.all([kv.possess.get(directPointerKey(d1)), kv.possess.get(principalDigestKey(d1, alice)), kv.reserve.get(principalDigestKey(d1, alice))]);
    const allDeleted = markers.every((m) => m !== null && m.operation !== "PUT");
    const again = await refusal(putAll(alice, firstBytes));
    check("a re-put of a digest whose pointer, possession and reservation were all deleted writes over every marker",
      allDeleted && again === "ok" && (await pointer(d1))?.state === "kept", { allDeleted, again, ops: markers.map((m) => m?.operation ?? null), removedDigest, reconciledDigest });
  }

  // ---- pass 2 on a direct store: CAS at the observed revision ----
  {
    const bytes = randomBytes(15_000);
    const d = sha(bytes);
    await putAll(carol, bytes);
    const key = principalDigestKey(d, carol);
    const before = await kv.reserve.get(key);
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    // A re-put lands a fresh hold between pass 2's read and its delete.
    const origDelete = kv.reserve.delete.bind(kv.reserve);
    let raced = false;
    (kv.reserve as unknown as { delete: typeof kv.reserve.delete }).delete = async (k, o) => {
      if (!raced && k === key) { raced = true; await kv.reserve.put(key, new TextEncoder().encode(JSON.stringify({ deadline: clock + ARTIFACT_RESERVATION_TTL_MS, reservationId: "fresh", pointerEpoch: (await pointer(d))!.epoch, publishedSeq: 1e9 }))); }
      return origDelete(k, o);
    };
    await sweepOnce({ space, objects, kv: sweepKv, locks: new DigestLocks(), fence: () => {}, emit: () => {}, now, direct: async () => ({}) as never });
    (kv.reserve as unknown as { delete: typeof kv.reserve.delete }).delete = origDelete;
    const after = await kv.reserve.get(key);
    check("pass 2 on a direct store deletes a lapsed reservation only at the revision it read; a fresh hold landing in between stays",
      before !== null && raced && after !== null && after.operation === "PUT" && JSON.parse(new TextDecoder().decode(after.value)).reservationId === "fresh", { raced });
  }

  // ---- generations ----
  {
    const g1 = (await dindex.generation()).value!.generation;
    // An emptied index (a restore): drop every direct row and the generation.
    for (const k of await kv.possess.keys().then(async (it) => { const out: string[] = []; for await (const x of it) out.push(x); return out; })) await kv.possess.purge(k);
    for (const k of await kv.reserve.keys().then(async (it) => { const out: string[] = []; for await (const x of it) out.push(x); return out; })) await kv.reserve.purge(k);
    for (const k of await kv.attach.keys().then(async (it) => { const out: string[] = []; for await (const x of it) out.push(x); return out; })) await kv.attach.purge(k);
    const oldKeys = await keys(`objects/${seg}/${g1}/`);
    const bytes = randomBytes(16_000);
    await putAll(alice, bytes);
    const g2 = (await dindex.generation()).value!.generation;
    await dsweep();
    const oldAfter = await keys(`objects/${seg}/${g1}/`);
    check("after an emptied index the next upload allocates a new generation, and the old generation's objects are never swept from it",
      g2 !== g1 && oldKeys.length > 0 && oldAfter.length === oldKeys.length, { g1, g2, old: oldKeys.length, after: oldAfter.length });
    const gens = await listArtifactGenerations(material, space);
    const readCurrent = async () => ({ kind: "current" as const, generation: (await dindex.generation()).value!.generation });
    const refuseCurrent = await refusal(removeArtifactGeneration({ material, space, generation: g2, readCurrent, root: vgwDir, settleMs: 10 }));
    // A late object under the old generation, landing between the passes, is removed too.
    let lateDone = false;
    const late = setTimeout(() => { void admin.send(new PutObjectCommand({ Bucket: bucket, Key: `staging/${seg}/${g1}/${"e".repeat(32)}`, Body: "late" })).then(() => { lateDone = true; }); }, 5);
    const removed = await removeArtifactGeneration({ material, space, generation: g1, readCurrent, root: vgwDir, settleMs: 300 });
    clearTimeout(late);
    const leftOld = [...await keys(`objects/${seg}/${g1}/`), ...await keys(`staging/${seg}/${g1}/`)];
    check("generation teardown lists both namespaces, refuses the generation in use, and removes an old one including a late arrival",
      gens.includes(g1) && gens.includes(g2) && /in use/.test(refuseCurrent) && removed.passes.length >= 2 && leftOld.length === 0 && lateDone,
      { gens, refuseCurrent, passes: removed.passes, leftOld });
    const ambiguous = await refusal(removeArtifactGeneration({ material, space, generation: g1, readCurrent: async () => { throw new Error("the index is unreachable"); }, root: vgwDir, settleMs: 10 }));
    check("teardown refuses when it cannot read the index", /unreachable/.test(ambiguous), ambiguous);
    // A configId change refuses.
    const changed = await refusal(currentGeneration({ index: dindex, objects: { direct: { configId: "0".repeat(64) } } } as never, () => {}, true));
    check("a space whose artifacts are in another store refuses with the remedy", /in another store/.test(changed), changed);
  }

  // ---- a confirm racing a removal claim on another daemon ----
  {
    const bytes = randomBytes(17_000);
    const d = sha(bytes);
    await putAll(alice, bytes);
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    await pass2();
    // The confirm reads possession and the kept pointer, then pauses; the claim lands; the confirm inserts.
    const held = arm("confirm-locked");
    (verbs as unknown as { deps: { hold?: (p: string) => Promise<void> } }).deps.hold = (p) => hold(p);
    let claimedNow!: () => void;
    const claimed = new Promise<void>((r) => { claimedNow = r; });
    const origStat = objects.stat.bind(objects);
    let statCalls = 0;
    (objects as unknown as { stat: typeof origStat }).stat = async (dg) => { const r = await origStat(dg); if (dg === d && ++statCalls === 1) await claimed; return r; };
    const confirming = refusal(confirm(alice, "team.race", d));
    await held.reached;
    (verbs as unknown as { deps: { hold?: unknown } }).deps.hold = undefined;
    held.release();
    const otherDaemon = dsweep({ hold: async (p, dg) => { if (dg === d && p === "claimed") claimedNow(); } });
    const [cr] = await Promise.all([confirming, otherDaemon]);
    (objects as unknown as { stat: typeof origStat }).stat = origStat;
    const attachRow = await kv.attach.get(`team.race.${d.slice(7)}`);
    const ptrAfter = await pointer(d);
    const bothWon = cr === "ok" && ptrAfter === undefined;
    check("a confirm racing a removal claim never leaves an attachment over removed bytes: either the confirm is refused and rolled back, or the claim is handed back",
      !bothWon && ((cr !== "ok" && (attachRow === null || attachRow.operation !== "PUT")) || (cr === "ok" && ptrAfter?.state === "kept")), { cr, ptr: ptrAfter?.state ?? null, attach: attachRow?.operation ?? null });
  }

  // ---- a removal that crashed between its claim and its attachment re-check ----
  {
    const bytes = randomBytes(17_500);
    const d = sha(bytes);
    await putAll(carol, bytes);
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    await pass2();
    // The sweeper claims, then dies before it looks at attachments again.
    const cut = arm("claimed");
    const dying = refusal(dsweep({ hold: holdFor(d) }));
    await cut.reached;
    // In that gap a confirm attaches (it read the pointer as kept before the claim).
    const att = await index.attachIfAbsent("team.gap", d, {
      state: "attached", confirmerLifecycleUid: carol.uid, name: "f", mediaType: "x/y", size: bytes.length, createdAt: clock, expiresAt: clock + 14 * 24 * 60 * 60 * 1000, pinned: false,
    }, () => {});
    cut.crash();
    await dying;
    const mid = (await pointer(d))?.state;
    // Recovery: the next pass resolves the claim before anything is removed.
    const rep = await dsweep();
    const after = await pointer(d);
    const durable = (await keys(`objects/${seg}/`)).filter((k) => k.includes(d.slice(7)));
    check("a removal that crashed after its claim and before its attachment re-check: recovery sees the attachment, hands the pointer back, and removes nothing",
      att === true && mid === "claiming" && after?.state === "kept" && durable.length === 1 && rep.removalsFinished === 0, { mid, after: after?.state, durable: durable.length, rep });
  }

  // ---- a stage whose stored checksum is not full-object is refused at commit ----
  for (const type of ["COMPOSITE", undefined] as const) {
    const bytes = randomBytes(18_000 + (type ? 1 : 2));
    const b = await begin(bob, bytes); await send(b, bytes);
    const orig = s3.head.bind(s3);
    (s3 as unknown as { head: typeof orig }).head = async (key) => {
      const r = await orig(key);
      if (r === "absent" || !key.includes(b.uploadId)) return r;
      const { checksumType: _t, ...rest } = r;
      return type === undefined ? rest : { ...rest, checksumType: type };
    };
    const r = await refusal(commit(bob, b.uploadId));
    (s3 as unknown as { head: typeof orig }).head = orig;
    check(`a stage whose checksum type is ${type ?? "missing"} is refused at commit by name, and the upload ends`,
      /did not record a full-object SHA-256/.test(r) && (await row(b.uploadId))?.state === "failed", r);
  }

  // ---- the link expired before the bytes arrived ----
  {
    const bytes = randomBytes(19_000);
    const b = await begin(carol, bytes);
    clock += 11 * 60 * 1000;
    const r = await refusal(commit(carol, b.uploadId));
    check("a commit after the link expired and nothing arrived: refused as expired, and the upload ends", /link expired before the bytes arrived/.test(r) && (await row(b.uploadId))?.state === "failed", r);
  }

  // ---- the receipt window ----
  {
    const bytes = randomBytes(20_000);
    const p = await putAll(alice, bytes);
    clock += 7 * 24 * 60 * 60 * 1000 + 60_000;
    await dsweep();
    const r = await refusal(commit(alice, p.uploadId));
    check("a commit retried after the receipt window finds no upload", /no upload .* is staged for you/.test(r), r);
  }

  // ---- read revoked between ranges ----
  {
    const bytes = randomBytes(9 * 1024 * 1024);
    const d = sha(bytes);
    await putAll(bob, bytes);
    await confirm(bob, "team.rev", d);
    const chunk = (offset: number) => refusal(verbs.fetchChunk(s)(ctx(carol, { digest: d, channel: "team.rev", offset, accept: ["link"] })));
    const first = await chunk(0);
    revoked.add("carol/team.rev");
    const second = await chunk(8 * 1024 * 1024);
    revoked.delete("carol/team.rev");
    check("a reader revoked between ranges gets the first range's link and no link for the next", first === "ok" && /not authorized for that channel/.test(second), { first, second });
  }

  // ---- the daily proof: a failure stops new links, and a passing proof clears it ----
  {
    const { directSweepFor } = await import("../src/artifact-direct-wire.js");
    const { proofFailedOf } = await import("../src/artifacts-endpoint.js");
    const state = { charges, proofFailedFor: undefined as string | undefined, restored: true };
    const setLike = { objects, sweepKv: kv, directIndex: dindex };
    const origProve = s3.prove.bind(s3);
    (s3 as unknown as { prove: typeof origProve }).prove = async () => { throw new Error("the store refused"); };
    const hook = directSweepFor(setLike, state, new DigestLocks(), () => {}, () => {});
    await hook.direct!(clock);
    await hook.direct!(clock + 25 * 60 * 60 * 1000);
    const failedNow = state.proofFailedFor === s3.configId;
    // What serveState reports for this bound set, through the function it uses.
    const reportedFailed = proofFailedOf(s3ArtifactStore, objects, state);
    (s3 as unknown as { prove: typeof origProve }).prove = origProve;
    await hook.direct!(clock + 25 * 60 * 60 * 1000 + 5 * 60 * 1000);
    const reportedCleared = proofFailedOf(s3ArtifactStore, objects, state);
    check("a failed daily proof refuses new links for that store, and serveState reports proofFailed true; the next passing proof clears both",
      failedNow && state.proofFailedFor === undefined && reportedFailed.proofFailed === true && reportedCleared.proofFailed === false,
      { failedNow, after: state.proofFailedFor, reportedFailed, reportedCleared });
  }

  // ---- two spaces on one bucket ----
  {
    const other = new MemoryStore();
    const otherSpace = "artcuts-two";
    await writeArtifactStoreS3Material(other, otherSpace, {
      config: { endpoint, region: "us-east-1", bucket, forcePathStyle: true },
      credentials: Object.fromEntries(["uploadSigner", "downloadSigner", "verifier", "promoter", "sweeper"].map((r) => [r, { accessKeyId: ACCESS, secretAccessKey: SECRET }])),
    });
    const two = s3ArtifactStore.open(otherSpace, { material: directMaterialReader(other, otherSpace) });
    await two.prove();
    const twoDirect = two.direct as S3DirectStore;
    twoDirect.clients.recording = true;
    const g = "abcdef0123456789";
    const at2 = twoDirect.at(g);
    const inv = await at2.inventory();
    const someKey = (await keys(`objects/${seg}/`))[0]!;
    const parts = someKey.split("/");
    let crossed = "refused";
    try { await at2.removeDurable(`sha256:${parts[3]}`, parts[4]!, () => {}); crossed = (await keys(someKey)).length === 0 ? "deleted" : "kept"; } catch { crossed = "refused"; }
    const otherSeg = spaceSegment(otherSpace);
    check("two spaces on one bucket: one space's inventory sees nothing of the other, and its calls never name the other's keys",
      inv.staged.length === 0 && inv.durable.length === 0 && (await keys(someKey)).length === 1
        && twoDirect.clients.calls.every((c) => c.key.startsWith(`staging/${otherSeg}/`) || c.key.startsWith(`objects/${otherSeg}/`)), { crossed, calls: twoDirect.clients.calls.length });
    twoDirect.clients.destroy();
  }

  // ---- a held DeleteObject from an old holder lands after a new commit of the same bytes ----
  {
    const bytes = randomBytes(21_000);
    const d = sha(bytes);
    await putAll(alice, bytes);
    const oldObject = (await pointer(d))!.uploadId;
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    await pass2();
    const before = arm("before-object-delete");
    const oldHolder = dsweep({ hold: holdFor(d) });
    await before.reached;
    // The old holder's delete is about to go out. Meanwhile its claim is finished elsewhere, and the bytes
    // are committed again under a new pointer.
    await dsweep();
    const fresh = await putAll(bob, bytes);
    const freshObject = (await pointer(d))!.uploadId;
    before.release();
    await oldHolder;
    const durable = await keys(`objects/${seg}/`);
    check("an old holder's delete released after a new commit touches only the object it claimed; the new pointer's object stays",
      fresh.receipt.digest === d && freshObject !== oldObject && durable.some((k) => k.endsWith(`/${freshObject}`)) && !durable.some((k) => k.endsWith(`/${oldObject}`)), { oldObject, freshObject });
  }

  // ---- role isolation across every cell ----
  {
    const rows: Record<string, string[]> = { uploadSigner: [], downloadSigner: ["GetObject"], verifier: ["HeadObject", "ListObjectsV2"], promoter: ["CopyObject"], sweeper: ["ListObjectsV2", "DeleteObject"] };
    const bad = s3.clients.calls.filter((c) => !rows[c.role]!.includes(c.op) || !(c.key.startsWith(`staging/${seg}/`) || c.key.startsWith(`objects/${seg}/`)));
    const roles = new Set(s3.clients.calls.map((c) => c.role));
    check("across every cell no role made a call outside its row, and each calling role was used",
      bad.length === 0 && roles.has("verifier") && roles.has("promoter") && roles.has("sweeper"), { bad: bad.slice(0, 3), roles: [...roles] });
  }
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  await nc?.close().catch(() => {});
  await release();
  vgw.kill();
  rmSync(vgwDir, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
