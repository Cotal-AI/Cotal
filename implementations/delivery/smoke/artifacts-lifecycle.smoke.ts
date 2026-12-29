/**
 * The artifacts lifecycle through the REAL handlers, under ordered interleavings and crash cuts (A1, plan
 * section 6; engineering E17, E18, E20, E22). Real broker, real index buckets and object store, the real
 * `ArtifactVerbs` handlers, the real sweep and a real serve fence (`DaemonEndpointBinder`). The caller
 * fence, read gate and chat read are stubs: they are proven live in `artifacts-verbs` and
 * `artifacts-endpoint`, and this suite is about what happens after them.
 *
 * Interleavings are ordered by barriers inside the real handlers (`hold`), each released only after the
 * cell observed the other side waiting, and each has a control that shows the outcome differs when the
 * protection is absent.
 *
 *  E17  re-puts of the same bytes in other transport framings, and a retry of a commit cut after its
 *       first chunk, leave the stored bytes intact; a chunk subject holding other bytes refuses a commit.
 *  E20  an empty chunk is refused; a committing upload stays charged until its commit settles.
 *  E18  a confirm held across a quiesce writes nothing (not-executed); a commit whose generation ends
 *       after its first write refuses with `unknown`, never `not-executed`; a fetch held across a quiesce
 *       sends no bytes, and fetch-begin refuses after one.
 *  E22  commit vs sweep and confirm vs sweep, each held before its first write, with a control digest
 *       the same sweep reclaims; the next chunk of a fetch begun before a sweep says `artifact expired`;
 *       the collapsed confirm refusals read possession exactly where they must; crash cuts: index-first,
 *       channel-row delete, reservation-only, re-put before possession, chunks only, and between the meta
 *       and chunk purges, each with its pre-repair state shown; a channel row whose index row is gone.
 *  An upload too large to hold: its blocks go to the store as they arrive and nothing reads them before the
 *       commit; the sweep keeps the blocks of an upload under way and of a kept one, and removes all others, at the
 *       latest once the upload's own end has passed, also in a daemon that starts again and again.
 *  Values the service did not write in the index: they open no file, and they keep bytes until the service
 *       writes a row in their place. A confirm or a pin whose attachment changed after it was read is never
 *       answered from the row it read.
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, headers, type NatsConnection } from "@nats-io/transport-node";
import { jetstream, jetstreamManager, type JetStreamClient, type JetStreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  ARTIFACT_ATTACHMENT_TTL_MS, ARTIFACT_MAX_STAGED_UPLOADS, ARTIFACT_RESERVATION_TTL_MS, ARTIFACTS_ENDPOINT,
  artifactAttachBucket, artifactBucket, artifactReserveBucket, artifactsClusterArtifacts, isReachable, objectStoreStream, principalKey,
  setupSpaceStreams, type ArtifactsFetchChunkOutput, type EpServeContext,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { ArtifactIndex, type AttachmentRow, type Caller } from "../src/artifact-index.js";
import { ARTIFACT_STORE_CHUNK_BYTES, ArtifactObjects, chunkFilter, chunkSubject, metaSubject, storedChunkCount, UPLOAD_GROUP_CHUNKS, uploadChunkFilter, uploadChunkSubject } from "../src/stores/jetstream-store.js";
import { attachmentIndexKey, attachmentKey, digestPrincipalFilter, principalDigestKey } from "../src/artifact-keys.js";
import { type IndexRows } from "../src/artifact-index-rows.js";
import { StagingLedger, STREAM_WINDOW_BYTES } from "../src/artifact-staging.js";
import { sweepOnce, UnheldUploads } from "../src/artifact-sweep.js";
import { ArtifactVerbs, DigestLocks } from "../src/artifact-verbs.js";
import type { ChatEntryForConfirm } from "../src/artifact-chat-read.js";
import { DaemonEndpointBinder, type ServeScope } from "../src/endpoint-bind.js";
import { JETSTREAM_ARTIFACT_STORE } from "../src/stores/jetstream-name.js";
import { testIndex, unfenced } from "./_artifact-index.js";
import { pickFreePort } from "./_free-port.js";

const EXPECTED_CELLS = 77;
const { check, finish, passed, failed } = createSuite();
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const sd = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", sd, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, sd);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const bytesOf = (n: number, seed: number) => new Uint8Array(n).map((_, i) => (i * seed + 7) % 251);
const space = "artlife";
const who = (actor: string, ch: string): Caller => ({ owner: "local", actor, uid: ch.repeat(26) });
const alice = who("alice", "a"), bob = who("bob", "b"), carol = who("carol", "c"), dave = who("dave", "d"), erin = who("erin", "e");
/** The serialized error of a refused call, or "ok". */
const refusal = (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: { code?: string; message?: string; outcome?: string }) =>
  JSON.stringify({ code: e.code, message: e.message, outcome: e.outcome }));
let nc: NatsConnection | undefined;

/** Ordered barriers: `arm(point)` makes the next arrival at `point` wait; `reached` resolves when it
 *  arrives, `release` lets it go (or makes it throw, a crash at that point). */
const barriers = new Map<string, { arrived: () => void; gate: Promise<void> }>();
function arm(point: string): { reached: Promise<void>; release: () => void; crash: () => void } {
  let arrived!: () => void, open!: () => void, fail!: (e: Error) => void;
  const reached = new Promise<void>((r) => { arrived = r; });
  const gate = new Promise<void>((r, j) => { open = r; fail = j; });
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
/** Whether `p` is still pending after `ms`. */
const pendingAfter = async (p: Promise<unknown>, ms: number): Promise<boolean> => {
  let settled = false;
  void p.then(() => { settled = true; }, () => { settled = true; });
  await wait(ms);
  return !settled;
};

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(100); }
  if (!up) throw new Error("broker never came up");
  await setupSpaceStreams({ servers, space });
  nc = await connect({ servers });
  const kv = await testIndex(nc, space, JETSTREAM_ARTIFACT_STORE);
  // The handlers' possession reads are counted (S6), on their own handle.
  let possessionReads = 0;
  const counted = new Proxy(kv.possess, { get: (t, p) => {
    const v = Reflect.get(t, p) as unknown;
    if (p === "get") return (...a: unknown[]) => { possessionReads++; return (v as (...x: unknown[]) => unknown).apply(t, a); };
    return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
  } }) as IndexRows;
  // A reservation write that quiesces right after it lands, armed per cell (E18).
  let afterReservation: (() => Promise<void>) | undefined;
  const reserveHook = new Proxy(kv.reserve, { get: (t, p) => {
    const v = Reflect.get(t, p) as unknown;
    if (p === "put") return async (...a: unknown[]) => { const r = await (v as (...x: unknown[]) => Promise<unknown>).apply(t, a); const f = afterReservation; afterReservation = undefined; await f?.(); return r; };
    return typeof v === "function" ? (v as (...x: unknown[]) => unknown).bind(t) : v;
  } }) as IndexRows;
  const index = new ArtifactIndex({ attach: kv.attach, possess: counted, reserve: reserveHook });
  const objects = new ArtifactObjects(nc, space, nc);
  const jsm = await jetstreamManager(nc);
  const stream = objectStoreStream(artifactBucket(space));
  const locks = new DigestLocks();
  const events: string[] = [];
  const chat = new Map<number, ChatEntryForConfirm>();
  let chatSeq = 0;
  const post = (c: Caller, channel: string, digests: string[]): number => {
    chat.set(++chatSeq, { subject: { kind: "chat", owner: c.owner, actor: c.actor, sender: principalKey(c.owner, c.actor).key, rest: channel }, artifactDigests: digests });
    return chatSeq;
  };
  const verbs = new ArtifactVerbs({
    space, stores: () => ({ index, objects }), locks,
    fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }),
    mayReadChannel: async () => {}, liveLifecycle: async () => { throw new Error("this cell names no peer"); },
    readChatEntry: async (seq) => chat.get(seq),
    hold: (point) => hold(point),
  });
  // A real serve fence; generations are made live directly, as a bound candidate's would be.
  const binder = new DaemonEndpointBinder({ space, servers: "nats://127.0.0.1:1", tls: false,
    endpoint: { endpoint: ARTIFACTS_ENDPOINT, cluster: artifactsClusterArtifacts(), defs: () => [] }, log: () => {} });
  const live = (binder as unknown as { live: Map<number, number> }).live;
  let generation = 0;
  const scope = (): ServeScope => { binder.leaseRegained(); live.set(++generation, Number.MAX_SAFE_INTEGER / 1000); return { generation, incarnation: (binder as unknown as { incarnation: number }).incarnation, fence: binder.fence }; };
  let s = scope();
  const ctx = (c: Caller, args: Record<string, unknown>) => ({
    identity: {}, subject: { caller: c }, request: { args },
    replyFits: (data: unknown, ceiling: number) => JSON.stringify({ v: 1, id: "x".repeat(32), ok: true, data }).length <= Math.min(ceiling, 1 << 20),
  }) as unknown as EpServeContext;
  /** Stage `bytes` through the real put-begin and put-chunk, cut in `cuts` (the last size repeats). */
  const stage = async (c: Caller, bytes: Uint8Array, cuts: number[]) => {
    const digest = sha(bytes);
    const { uploadId } = await verbs.putBegin(s)(ctx(c, { name: "f.bin", mediaType: "x/y", size: bytes.byteLength, digest }));
    let off = 0, seq = 0;
    while (off < bytes.byteLength) {
      const n = Math.min(cuts[Math.min(seq, cuts.length - 1)]!, bytes.byteLength - off);
      await verbs.putChunk(s)(ctx(c, { uploadId, seq, data: Buffer.from(bytes.subarray(off, off + n)).toString("base64") }));
      off += n; seq++;
    }
    return { digest, uploadId, commit: () => verbs.putCommit(s)(ctx(c, { uploadId })) };
  };
  const put = async (c: Caller, bytes: Uint8Array, cuts: number[] = [100_000]) => { const st = await stage(c, bytes, cuts); await st.commit(); return st.digest; };
  const confirm = (c: Caller, channel: string, digest: string) => verbs.confirmAttach(s)(ctx(c, { digest, channel, seq: post(c, channel, [digest]) }));
  const fetchAll = async (c: Caller, channel: string, digest: string) => {
    await verbs.fetchBegin(s)(ctx(c, { digest, channel }));
    const parts: Buffer[] = [];
    for (let off = 0; ;) {
      const r = await verbs.fetchChunk(s)(ctx(c, { digest, channel, offset: off })) as ArtifactsFetchChunkOutput;
      const b = Buffer.from(r.data, "base64");
      parts.push(b); off += b.byteLength;
      if (r.complete) return Buffer.concat(parts);
    }
  };
  const subjects = async (filter: string) => Object.keys((await jsm.streams.info(stream, { subjects_filter: filter })).state.subjects ?? {}).length;
  const metaPresent = async (d: string) => (await subjects(metaSubject(space, d))) > 0;
  /** Later than the hour that an index row with no attachment stays. */
  const ORPHANED = 2 * 60 * 60 * 1000;
  const sweep = (offsetMs = 0) => sweepOnce({ space, objects, kv, locks, fence: () => {}, emit: (e) => events.push(e.digest), now: () => Date.now() + offsetMs, hold: (point, d) => hold(`${point}:${d}`) });
  const lapse = ARTIFACT_RESERVATION_TTL_MS + 60_000;

  // ---- E17: storage framing is independent of how the bytes arrived ----
  {
    const bytes = bytesOf(200_000, 31);
    const d = await put(alice, bytes, [100_000]);
    await confirm(alice, "team.r", d);
    await put(alice, bytes, [50_000]);
    await put(alice, bytes, [128 * 1024, 7_000]);
    const back = await fetchAll(bob, "team.r", d);
    check("re-puts of the same bytes in three transport framings leave the attached bytes intact, in fixed storage chunks",
      sha(back) === d && (await subjects(chunkFilter(space, d))) === storedChunkCount(bytes.byteLength) && (await objects.stat(d))?.blocks === storedChunkCount(bytes.byteLength),
      { stored: await subjects(chunkFilter(space, d)), want: storedChunkCount(bytes.byteLength) });
  }
  {
    const bytes = bytesOf(150_000, 17), d = sha(bytes);
    const blocks = [0, 1, 2].map((i) => bytes.subarray(i * ARTIFACT_STORE_CHUNK_BYTES, Math.min(bytes.byteLength, (i + 1) * ARTIFACT_STORE_CHUNK_BYTES)));
    let cut = "";
    try { await objects.put({ digest: d, name: "f", mediaType: "x/y" }, blocks, (what) => { if (what === "chunk 1") throw new Error("crash"); }); } catch (e) { cut = (e as Error).message; }
    const partial = await subjects(chunkFilter(space, d));
    const retried = await put(alice, bytes, [10_000]);
    await confirm(alice, "team.r2", retried);
    const back = await fetchAll(bob, "team.r2", d);
    check("a retry of a commit cut after its first chunk, sent in another framing, completes with exactly the hashed bytes",
      cut === "crash" && partial === 1 && sha(back) === d && (await subjects(chunkFilter(space, d))) === 3, { partial, cut });
  }
  {
    const bytes = bytesOf(70_000, 13), d = sha(bytes);
    await jetstream(nc).publish(chunkSubject(space, d, 0), new Uint8Array([1, 2, 3]));
    const refused = await refusal(put(alice, bytes, [70_000]));
    check("a chunk subject already holding other bytes refuses the commit before any meta record",
      /already holds different bytes/.test(refused) && !(await metaPresent(d)), refused);
  }

  // ---- E20: staging ----
  {
    const { uploadId } = await verbs.putBegin(s)(ctx(dave, { name: "e", mediaType: "x/y", size: 4, digest: sha(new Uint8Array(4)) }));
    const empty = await refusal(verbs.putChunk(s)(ctx(dave, { uploadId, seq: 0, data: "" })));
    const after = await refusal(verbs.putChunk(s)(ctx(dave, { uploadId, seq: 0, data: "AAAAAA==" })));
    check("an empty put-chunk is refused, not-executed, and ends the upload", /carries no byte/.test(empty) && /not-executed/.test(empty) && /no upload/.test(after), { empty, after });
  }
  {
    // C15/E23: a data connection whose broker limit cannot carry this artifact's largest stored chunk
    // refuses at put-begin, before any byte is staged. The real handler over a connection reporting it.
    const small = new ArtifactObjects({ info: { max_payload: 1_000 } } as unknown as NatsConnection, space, { info: { max_payload: 1_000 } } as unknown as NatsConnection);
    const smallVerbs = new ArtifactVerbs({ space, stores: () => ({ index, objects: small }), locks: new DigestLocks(),
      fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }), mayReadChannel: async () => {}, liveLifecycle: async () => { throw new Error("this cell names no peer"); }, readChatEntry: async () => undefined });
    const refused = await refusal(smallVerbs.putBegin(s)(ctx(dave, { name: "s", mediaType: "x/y", size: 10, digest: sha(bytesOf(10, 7)) })));
    check("on a broker limit below this artifact's stored chunk, put-begin refuses before staging, resource-exhausted, not-executed, naming the limit",
      /"code":"resource-exhausted"/.test(refused) && /payload limit is too small for this artifact: its max_payload is 1000 bytes, and storing 10 bytes needs at least 1034/.test(refused) && /not-executed/.test(refused)
        && smallVerbs.staging.chargeOf(dave).uploads === 0, refused);
    // The limit drops between put-begin and put-commit: the commit refuses before its reservation.
    const info = { max_payload: 1 << 20 };
    const dropping = new ArtifactObjects({ info } as unknown as NatsConnection, space, { info } as unknown as NatsConnection);
    const droppingVerbs = new ArtifactVerbs({ space, stores: () => ({ index, objects: dropping }), locks: new DigestLocks(),
      fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }), mayReadChannel: async () => {}, liveLifecycle: async () => { throw new Error("this cell names no peer"); }, readChatEntry: async () => undefined });
    const bytes = bytesOf(10, 9), d = sha(bytes);
    const { uploadId } = await droppingVerbs.putBegin(s)(ctx(dave, { name: "s", mediaType: "x/y", size: 10, digest: d }));
    await droppingVerbs.putChunk(s)(ctx(dave, { uploadId, seq: 0, data: Buffer.from(bytes).toString("base64") }));
    info.max_payload = 1_000;
    const atCommit = await refusal(droppingVerbs.putCommit(s)(ctx(dave, { uploadId })));
    check("a limit that drops below this artifact's stored chunk after put-begin refuses the commit not-executed, with no reservation written",
      /"code":"resource-exhausted"/.test(atCommit) && /not-executed/.test(atCommit) && /nothing was committed/.test(atCommit)
        && (await kv.reserve.get(principalDigestKey(d, dave))) === null, atCommit);
  }
  {
    const first = await stage(carol, bytesOf(1000, 3), [1000]);
    const held = arm("commit-locked");
    const committing = first.commit();
    await held.reached;
    const others: string[] = [];
    for (let i = 1; i < ARTIFACT_MAX_STAGED_UPLOADS; i++) others.push(await refusal(verbs.putBegin(s)(ctx(carol, { name: "o", mediaType: "x/y", size: 10, digest: sha(bytesOf(10, i)) }))));
    const over = await refusal(verbs.putBegin(s)(ctx(carol, { name: "o", mediaType: "x/y", size: 10, digest: sha(bytesOf(10, 99)) })));
    const chargedWhileHeld = verbs.staging.chargeOf(carol);
    held.release();
    await committing;
    const afterSettle = await refusal(verbs.putBegin(s)(ctx(carol, { name: "o", mediaType: "x/y", size: 10, digest: sha(bytesOf(10, 98)) })));
    check("a committing upload stays charged until its commit settles: the bound refuses while it is held, and admits after",
      others.every((o) => o === "ok") && /uploads staged or committing/.test(over) && chargedWhileHeld.uploads === ARTIFACT_MAX_STAGED_UPLOADS && chargedWhileHeld.bytes === 1030 && afterSettle === "ok",
      { others, over, chargedWhileHeld, afterSettle });
  }

  // The commit's first step reads where the index stream ends. Without an answer nothing was written yet.
  {
    const st = await stage(dave, bytesOf(5_000, 88), [5_000]);
    const { o } = kv.reserve as unknown as { o: { jsm: typeof jsm; tail: { last?: number } } };
    const real = o.jsm;
    o.jsm = { streams: { info: async () => { throw new Error("no answer from the broker"); } } } as unknown as typeof jsm;
    o.tail.last = undefined;
    const unanswered = await refusal(st.commit());
    o.jsm = real;
    const nothing = (await kv.reserve.get(principalDigestKey(st.digest, dave))) === null, charged = verbs.staging.chargeOf(dave).uploads;
    const again = await refusal(st.commit());
    check("a commit that fails before its first write is refused unavailable, not-executed, and keeps the upload: the same commit goes through later",
      /"code":"unavailable"/.test(unanswered) && /not-executed/.test(unanswered) && nothing && charged === 1 && again === "ok" && (await metaPresent(st.digest)), { unanswered, nothing, charged, again });
  }

  // The broker stores the reservation, and its answer is lost: the commit has written, so it must not say it did not run.
  {
    const st = await stage(dave, bytesOf(5_000, 89), [5_000]);
    const { o } = kv.reserve as unknown as { o: { js: Pick<JetStreamClient, "publish"> } };
    const real = o.js;
    let sent = 0;
    o.js = { publish: async (...a) => { await real.publish(...a); sent++; throw new Error("the answer was lost"); } };
    const lost = await refusal(st.commit());
    o.js = real;
    const stored = (await kv.reserve.get(principalDigestKey(st.digest, dave))) !== null, charged = verbs.staging.chargeOf(dave).uploads;
    check("a commit whose reservation is stored but whose answer is lost does not answer not-executed, and ends the upload",
      sent === 1 && stored && /the answer was lost/.test(lost) && !/not-executed/.test(lost) && charged === 0 && !(await metaPresent(st.digest)), { sent, stored, lost, charged });
  }

  // ---- E18: the serve fence at each write and reply, across a real quiesce ----
  {
    const bytes = bytesOf(5_000, 5);
    const d = await put(bob, bytes);
    const held = arm("confirm-locked");
    const confirming = refusal(confirm(bob, "team.q", d));
    await held.reached;
    await binder.quiesce("the lease is being re-checked");
    held.release();
    const r = await confirming;
    check("a confirm held across a quiesce writes nothing and refuses not-executed",
      /"code":"unavailable"/.test(r) && /not-executed/.test(r) && (await kv.attach.get(attachmentKey("team.q", d))) === null, r);
    s = scope();
  }
  {
    const bytes = bytesOf(5_000, 6), d = sha(bytes);
    const st = await stage(dave, bytes, [5_000]);
    afterReservation = () => binder.quiesce("lost the lease");
    const r = await refusal(st.commit());
    const reservation = await kv.reserve.get(principalDigestKey(d, dave));
    check("a commit whose generation ends after its reservation landed refuses with outcome unknown, never not-executed",
      /"outcome":"unknown"/.test(r) && reservation?.operation === "PUT" && !(await metaPresent(d)), r);
    s = scope();
  }
  {
    const bytes = bytesOf(5_000, 8);
    const d = await put(bob, bytes);
    await confirm(bob, "team.f", d);
    const held = arm("fetch-read");
    const fetching = refusal(verbs.fetchChunk(s)(ctx(bob, { digest: d, channel: "team.f", offset: 0 })));
    await held.reached;
    await binder.quiesce("lost the lease");
    held.release();
    const r = await fetching;
    const begin = await refusal(verbs.fetchBegin(s)(ctx(bob, { digest: d, channel: "team.f" })));
    check("a fetch-chunk held across a quiesce sends no bytes, and fetch-begin refuses after it",
      /unavailable/.test(r) && /not-executed/.test(r) && /unavailable/.test(begin), { r, begin });
    s = scope();
  }
  {
    // E18: a fetch held after its read gate, released after a quiesce, for a digest NOT attached here:
    // it answers the fence refusal, never the stale `unknown digest`.
    const held = arm("fetch-gated");
    const fetching = refusal(verbs.fetchBegin(s)(ctx(bob, { digest: sha(bytesOf(7, 77)), channel: "team.nothing" })));
    await held.reached;
    await binder.quiesce("lost the lease");
    held.release();
    const r = await fetching;
    s = scope();
    const control = await refusal(verbs.fetchBegin(s)(ctx(bob, { digest: sha(bytesOf(7, 77)), channel: "team.nothing" })));
    check("a fetch held past its gate across a quiesce answers unavailable not-executed, not unknown digest; the same fetch on the new generation says unknown digest",
      /"code":"unavailable"/.test(r) && /not-executed/.test(r) && !/unknown digest/.test(r) && /unknown digest/.test(control), { r, control });
  }
  {
    // E18: a commit held at its caller admission, released after a quiesce, refuses before taking the
    // upload; the renewed generation commits the very same upload.
    const bytes = bytesOf(4_000, 61), d = sha(bytes);
    const st = await stage(dave, bytes, [4_000]);
    const slowFence = new ArtifactVerbs({ space, stores: () => ({ index, objects }), locks,
      fenceCaller: async (c) => { await hold("caller-admitted"); return { owner: c.owner, actor: c.actor, uid: c.uid }; },
      mayReadChannel: async () => {}, liveLifecycle: async () => { throw new Error("this cell names no peer"); }, readChatEntry: async () => undefined });
    // The same staged upload, reached through the handler of a generation that is about to end.
    (slowFence as unknown as { staging: unknown }).staging = verbs.staging;
    const held = arm("caller-admitted");
    const stale = refusal(slowFence.putCommit(s)(ctx(dave, { uploadId: st.uploadId })));
    await held.reached;
    await binder.quiesce("lost the lease");
    held.release();
    const r = await stale;
    s = scope();
    const renewed = await refusal(verbs.putCommit(s)(ctx(dave, { uploadId: st.uploadId })));
    check("a commit held across a quiesce refuses not-executed without consuming the upload; the renewed generation commits that same upload",
      /"code":"unavailable"/.test(r) && /not-executed/.test(r) && renewed === "ok" && await metaPresent(d), { r, renewed });
  }
  {
    // E18: a commit refused by the fence at its FIRST write (the reservation) puts the upload back.
    const bytes = bytesOf(4_000, 62), d = sha(bytes);
    const st = await stage(dave, bytes, [4_000]);
    const held = arm("commit-locked");
    const stale = refusal(st.commit());
    await held.reached;
    await binder.quiesce("lost the lease");
    held.release();
    const r = await stale;
    s = scope();
    const renewed = await refusal(verbs.putCommit(s)(ctx(dave, { uploadId: st.uploadId })));
    check("a commit fenced at its reservation, before any write, keeps the upload for the renewed generation",
      /not-executed/.test(r) && renewed === "ok" && await metaPresent(d), { r, renewed });
  }
  {
    // E18b: the lease ends while a commit waits for its digest AND the limit drops. The fence answers
    // first, so the upload is kept; once the limit is valid again the renewed generation commits it.
    const info = { max_payload: 1 << 20 };
    const shrinking = new ArtifactObjects(new Proxy(nc!, { get: (t, p) => p === "info" ? info : Reflect.get(t, p) }) as NatsConnection, space, nc!);
    const shrinkVerbs = new ArtifactVerbs({ space, stores: () => ({ index, objects: shrinking }), locks,
      fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }), mayReadChannel: async () => {}, liveLifecycle: async () => { throw new Error("this cell names no peer"); }, readChatEntry: async () => undefined,
      hold: (point) => hold(`shrink-${point}`) });
    const bytes = bytesOf(4_000, 63), d = sha(bytes);
    const { uploadId } = await shrinkVerbs.putBegin(s)(ctx(dave, { name: "g", mediaType: "x/y", size: bytes.byteLength, digest: d }));
    await shrinkVerbs.putChunk(s)(ctx(dave, { uploadId, seq: 0, data: Buffer.from(bytes).toString("base64") }));
    const held = arm("shrink-commit-locked");
    const stale = refusal(shrinkVerbs.putCommit(s)(ctx(dave, { uploadId })));
    await held.reached;
    await binder.quiesce("lost the lease");
    info.max_payload = 1_000;
    held.release();
    const r = await stale;
    s = scope();
    info.max_payload = 1 << 20;
    const renewed = await refusal(shrinkVerbs.putCommit(s)(ctx(dave, { uploadId })));
    check("a lease lost while a commit waits, with the limit dropped too, answers the fence and keeps the upload; the renewed generation commits that upload once the limit is valid",
      /"code":"unavailable"/.test(r) && /not-executed/.test(r) && !/resource-exhausted/.test(r) && renewed === "ok" && await metaPresent(d), { r, renewed });
  }

  // ---- E22: interleavings through the real handlers, each held before its first write ----
  {
    // X: bob committed, never confirmed, reservation lapsed; alice re-puts while the sweep arrives.
    // Y: the same state with no re-put: the control the same sweep reclaims.
    const x = bytesOf(3_000, 21), y = bytesOf(3_000, 22);
    const dx = await put(bob, x), dy = await put(bob, y);
    // Bob's meta record's stream sequence: unchanged only if the sweep never purged it. A sweep that did
    // not wait would reclaim dx (bob's reservation lapsed, alice's not yet written) and alice's commit
    // would then write a NEW meta record, so presence alone would not tell the two apart.
    const metaSeq = async () => (await jsm.streams.getMessage(stream, { last_by_subj: metaSubject(space, dx) }).catch(() => null))?.seq;
    const seqBefore = await metaSeq();
    const reput = await stage(alice, x, [3_000]);
    const held = arm("commit-locked");
    const committing = reput.commit();
    await held.reached;
    const sweeping = sweep(lapse);
    const waited = await pendingAfter(sweeping, 300);
    held.release();
    await committing;
    await sweeping;
    check("a sweep arriving while a commit holds the digest (before its first write) waits, then finds its reservation and keeps the very same meta record",
      waited && seqBefore !== undefined && (await metaSeq()) === seqBefore, { waited, seqBefore });
    check("the control digest with no commit in front of it is reclaimed by the same sweep", !(await metaPresent(dy)));
  }
  {
    const z = bytesOf(3_000, 23), w = bytesOf(3_000, 24);
    const dz = await put(bob, z), dw = await put(bob, w);
    const held = arm("confirm-locked");
    const confirming = confirm(bob, "team.z", dz);
    await held.reached;
    const sweeping = sweep(lapse);
    const waited = await pendingAfter(sweeping, 300);
    held.release();
    const confirmed = await refusal(confirming);
    await sweeping;
    check("a sweep arriving while a confirm holds the digest waits; the confirm attaches and the bytes stay, while the unconfirmed control is reclaimed",
      waited && confirmed === "ok" && await metaPresent(dz) && !(await metaPresent(dw)) && sha(await fetchAll(alice, "team.z", dz)) === dz, { waited, confirmed });
  }
  {
    const bytes = bytesOf(300_000, 29);
    const d = await put(bob, bytes);
    await confirm(bob, "team.e", d);
    const first = await verbs.fetchChunk(s)(ctx(alice, { digest: d, channel: "team.e", offset: 0 })) as ArtifactsFetchChunkOutput;
    const got = Buffer.from(first.data, "base64").byteLength;
    await sweep(ARTIFACT_ATTACHMENT_TTL_MS + 60_000);
    const next = await refusal(verbs.fetchChunk(s)(ctx(alice, { digest: d, channel: "team.e", offset: got })));
    check("the next chunk of a fetch begun before a sweep that expired its attachment says artifact expired",
      got > 0 && !first.complete && /artifact expired/.test(next), { got, next });
  }
  {
    const bytes = bytesOf(2_000, 31), d = await put(alice, bytes);
    const counts: number[] = [];
    const shapes: string[] = [];
    const probe = async (p: () => Promise<unknown>) => { const before = possessionReads; shapes.push(await refusal(p())); counts.push(possessionReads - before); };
    await probe(() => verbs.confirmAttach(s)(ctx(alice, { digest: d, channel: "team.p", seq: 9_999_999 })));
    await probe(() => verbs.confirmAttach(s)(ctx(bob, { digest: d, channel: "team.p", seq: post(alice, "team.p", [d]) })));
    await probe(() => verbs.confirmAttach(s)(ctx(alice, { digest: d, channel: "team.p", seq: post(alice, "team.other", [d]) })));
    await probe(() => verbs.confirmAttach(s)(ctx(alice, { digest: d, channel: "team.p", seq: post(alice, "team.p", []) })));
    await probe(() => verbs.confirmAttach(s)(ctx(carol, { digest: d, channel: "team.p", seq: post(carol, "team.p", [d]) })));
    check("every collapsed confirm refusal is one tuple, and possession is read only on the path that reaches it: 0,0,0,0,1",
      new Set(shapes).size === 1 && /confirm-attach: not authorized for that artifact/.test(shapes[0]!) && JSON.stringify(counts) === "[0,0,0,0,1]", { counts, shapes });
  }

  // ---- E22: crash cuts, each with its pre-repair state shown ----
  const row = (): AttachmentRow => ({ state: "attached", confirmerLifecycleUid: alice.uid, name: "f", mediaType: "x/y", size: 1, createdAt: Date.now(), expiresAt: Date.now() + 60_000, pinned: false });
  const settled = async (bytes: Uint8Array) => { const d = await put(alice, bytes); await kv.reserve.delete(principalDigestKey(d, alice), unfenced); return d; };
  {
    const d = await settled(bytesOf(1_000, 41));
    await kv.attach.put(attachmentIndexKey(d, "team.b"), { channel: "team.b" }, unfenced);
    const before = (await kv.attach.get(attachmentIndexKey(d, "team.b")))?.operation === "PUT" && await metaPresent(d) && (await kv.attach.get(attachmentKey("team.b", d))) === null;
    await sweep();
    const young = (await kv.attach.get(attachmentIndexKey(d, "team.b")))?.operation;
    await sweep(ORPHANED);
    const idx = await kv.attach.get(attachmentIndexKey(d, "team.b"));
    check("index-first cut: an index row with no channel row goes once it is an hour old, and the bytes are reclaimed",
      before && young === "PUT" && (idx === null || idx.operation !== "PUT") && !(await metaPresent(d)));
  }
  {
    const d = await settled(bytesOf(1_000, 42));
    await index.attachIfAbsent("team.c", d, row(), () => {});
    await kv.attach.delete(attachmentKey("team.c", d), unfenced);
    const before = (await kv.attach.get(attachmentIndexKey(d, "team.c")))?.operation === "PUT" && await metaPresent(d);
    await sweep(ORPHANED);
    const idx = await kv.attach.get(attachmentIndexKey(d, "team.c"));
    check("channel-row-delete cut: the stranded index row is reconciled and the bytes reclaimed", before && (idx === null || idx.operation !== "PUT") && !(await metaPresent(d)));
  }
  {
    // The index row is gone and the channel row is not: a lease change between the two writes, or another writer.
    const mine = await settled(bytesOf(1_000, 47)), other = await settled(bytesOf(1_000, 48));
    for (const d of [mine, other]) await index.attachIfAbsent("team.e", d, row(), () => {});
    await (await new Kvm(nc).open(artifactAttachBucket(space))).put(attachmentKey("team.e", other), "not a row of this service");
    for (const d of [mine, other]) await kv.attach.delete(attachmentIndexKey(d, "team.e"), unfenced);
    await sweep();
    const kept = [await metaPresent(mine), await metaPresent(other)], opened = await refusal(fetchAll(bob, "team.e", mine));
    for (const d of [mine, other]) await kv.attach.delete(attachmentKey("team.e", d), unfenced);
    await sweep();
    const gone = [await metaPresent(mine), await metaPresent(other)];
    check("a channel row whose index row is gone keeps its bytes, and so does a value in its place the service did not write; without either row they are reclaimed",
      kept.every(Boolean) && opened === "ok" && !gone.some(Boolean), { kept, opened, gone });
  }
  {
    events.length = 0;
    const bytes = bytesOf(1_000, 43), d = sha(bytes);
    const st = await stage(alice, bytes, [1_000]);
    afterReservation = async () => { live.clear(); };
    await refusal(st.commit());
    s = scope();
    const early = await sweep();
    const reservationKept = (await kv.reserve.get(principalDigestKey(d, alice)))?.operation === "PUT";
    const late = await sweep(lapse);
    check("reservation-only cut: inside its deadline nothing is touched; past it the reservation goes silently",
      reservationKept && early.reservationsDeleted === 0 && late.reservationsDeleted >= 1 && !events.includes(d), { early, late });
  }
  {
    events.length = 0;
    const d = await put(alice, bytesOf(1_000, 44));
    await index.attachIfAbsent("team.d", d, { ...row(), pinned: true }, () => {});
    await kv.reserve.delete(principalDigestKey(d, alice), unfenced);
    await index.writeReservation(d, alice, { deadline: Date.now() + ARTIFACT_RESERVATION_TTL_MS, reservationId: randomUUID() }, () => {});
    const r = await sweep(lapse);
    check("re-put cut before its possession write: the lapsed reservation emits nothing, the possession row still carries the earlier id",
      !events.includes(d) && r.reservationsDeleted >= 1 && await metaPresent(d), { r, events });
  }
  {
    const bytes = bytesOf(150_000, 45), d = sha(bytes);
    const blocks = [0, 1, 2].map((i) => bytes.subarray(i * ARTIFACT_STORE_CHUNK_BYTES, Math.min(bytes.byteLength, (i + 1) * ARTIFACT_STORE_CHUNK_BYTES)));
    await index.writeReservation(d, alice, { deadline: Date.now() + ARTIFACT_RESERVATION_TTL_MS, reservationId: randomUUID() }, () => {});
    await objects.put({ digest: d, name: "f", mediaType: "x/y" }, blocks, (what) => { if (what === "the meta record") throw new Error("crash"); }).catch(() => undefined);
    const chunksOnly = (await subjects(chunkFilter(space, d))) === 3 && !(await metaPresent(d));
    await sweep();
    const keptInside = (await subjects(chunkFilter(space, d))) === 3;
    await sweep(lapse);
    check("chunks-only cut: chunks with no meta are kept inside the reservation deadline and purged after it",
      chunksOnly && keptInside && (await subjects(chunkFilter(space, d))) === 0);
  }
  {
    const d = await settled(bytesOf(150_000, 46));
    const cut = arm(`between-purges:${d}`);
    const crashing = sweep().catch((e: Error) => e.message);
    await cut.reached;
    cut.crash();
    const crashed = await crashing;
    const between = !(await metaPresent(d)) && (await subjects(chunkFilter(space, d))) === 3;
    await sweep();
    check("a cut between the meta and chunk purges leaves chunks only, and the next sweep purges them",
      /crashed at between-purges/.test(String(crashed)) && between && (await subjects(chunkFilter(space, d))) === 0, { crashed, between });
  }

  // ---- an upload too large to hold until its commit ----
  {
    const largeDeps: ConstructorParameters<typeof ArtifactVerbs>[0] = {
      space, stores: () => ({ index, objects }), locks, heldBytes: 100_000,
      fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }),
      mayReadChannel: async () => {}, liveLifecycle: async () => { throw new Error("this cell names no peer"); }, readChatEntry: async (seq) => chat.get(seq), hold: (point) => hold(point),
    };
    const large = new ArtifactVerbs(largeDeps);
    /** As when the passes have found every upload that nobody holds for long. */
    const longAgo = new (class extends Map<string, number> { override get() { return 0; } })();
    const sweepLarge = (offsetMs = 0, unheld: Map<string, number> = longAgo) => sweepOnce({ space, objects, kv, locks, fence: () => {}, emit: () => {}, now: () => Date.now() + offsetMs, holdsUpload: (id) => large.staging.holds(id) }, unheld);
    const beginLarge = async (c: Caller, size: number, digest: string) =>
      (await large.putBegin(s)(ctx(c, { name: "l.bin", mediaType: "x/y", size, digest }))).uploadId;
    const send = async (c: Caller, uploadId: string, bytes: Uint8Array) => {
      for (let off = 0, seq = 0; off < bytes.byteLength; off += 90_000, seq++)
        await large.putChunk(s)(ctx(c, { uploadId, seq, data: Buffer.from(bytes.subarray(off, off + 90_000)).toString("base64") }));
    };
    const commitLarge = (c: Caller, uploadId: string) => large.putCommit(s)(ctx(c, { uploadId }));
    const stored = (d: string, uploadId: string) => subjects(uploadChunkFilter(space, d, uploadId, "*"));
    const bytes = bytesOf(300_000, 61), d = sha(bytes), count = storedChunkCount(bytes.byteLength);

    const first = await beginLarge(alice, bytes.byteLength, d);
    await send(alice, first, bytes);
    const held = large.staging.own(first, alice)!;
    check("the blocks of an upload too large to hold are in the store before its commit, none is held, and no record names them",
      (await stored(d, first)) === count && held.blocks.length === 0 && held.tail === undefined && !(await metaPresent(d)) && (await objects.stat(d)) === undefined,
      { stored: await stored(d, first), count, heldBlocks: held.blocks.length });
    const during = await sweepLarge(lapse);
    check("a sweep leaves the blocks of an upload that is under way", (await stored(d, first)) === count && during.uploadsRemoved === 0, during);
    await commitLarge(alice, first);
    await confirm(alice, "team.large", d);
    const back = await fetchAll(bob, "team.large", d);
    const unread = new ArtifactObjects(nc, space, nc);
    const middle = await unread.read(d, 130_000, 70_000);
    check("once committed it opens with the same bytes, also for a store that has not read its record yet, and has no chunk outside its upload",
      sha(back) === d && (await objects.stat(d))?.blocks === count && Buffer.compare(Buffer.from(middle!), Buffer.from(bytes.subarray(130_000, 200_000))) === 0 && (await subjects(chunkFilter(space, d))) === 0);

    const second = await beginLarge(carol, bytes.byteLength, d);
    await send(carol, second, bytes);
    await commitLarge(carol, second);
    const both = [await stored(d, first), await stored(d, second)];
    const after = await sweepLarge();
    check("a second upload of the same bytes is committed, the first one's blocks stay the file, and the sweep removes the second's",
      both.every((n) => n === count) && after.uploadsRemoved === 1 && (await stored(d, second)) === 0 && (await stored(d, first)) === count
        && (await kv.possess.get(principalDigestKey(d, carol)))?.operation === "PUT" && sha(await fetchAll(bob, "team.large", d)) === d, { both, after });

    const other = bytesOf(200_000, 62), claimed = sha(bytesOf(200_000, 63));
    const wrong = await beginLarge(dave, other.byteLength, claimed);
    await send(dave, wrong, other);
    const mismatch = await refusal(commitLarge(dave, wrong));
    const left = await stored(claimed, wrong);
    const unwired = await sweepOnce({ space, objects, kv, locks, fence: () => {}, emit: () => {} });
    const leftUnwired = await stored(claimed, wrong);
    await sweepLarge();
    check("bytes that are not the declared ones are refused at the commit with no record, and the next sweep removes their blocks, but never one that cannot ask which uploads are under way",
      /the bytes hash to/.test(mismatch) && /not-executed/.test(mismatch) && !(await metaPresent(claimed)) && left === 4 && unwired.uploadsRemoved === 0 && leftUnwired === 4 && (await stored(claimed, wrong)) === 0,
      { mismatch, left, leftUnwired });

    // The bound on held bytes is one for all callers.
    const near = [71, 72, 73].map((seed) => bytesOf(60_000, seed)), ids: string[] = [];
    for (const [i, c] of [alice, carol].entries()) ids.push(await beginLarge(c, 60_000, sha(near[i])));
    const inMemory = large.staging.own(ids[0], alice)!, spilled = large.staging.own(ids[1], carol)!, together = large.staging.heldBytes();
    for (const [i, c] of [alice, carol].entries()) { await send(c, ids[i], near[i]); await commitLarge(c, ids[i]); await confirm(c, "team.large", sha(near[i])); }
    const opened = await Promise.all([0, 1].map(async (i) => sha(await fetchAll(bob, "team.large", sha(near[i]))) === sha(near[i])));
    const third = await beginLarge(carol, 60_000, sha(near[2])), again = large.staging.own(third, carol)!.streamed === undefined;
    large.staging.drop(third);
    check("uploads of two agents that do not fit in memory together: the second goes to the store as it arrives, both open, and the next one is held again",
      inMemory.streamed === undefined && spilled.streamed !== undefined && together === 60_000 && opened.every(Boolean) && again && large.staging.heldBytes() === 0, { together, opened, again });

    // An upload that is cut while its bytes go up, by the name of a saved session's transfer that then ends (SPEC 13.22).
    const mover = who(`transfer_${"ab".repeat(16)}_out`, "e"), torn = [mover, dave].map((c, i) => ({ c, d: sha(bytesOf(200_000, 90 + i)), id: "" }));
    for (const t of torn) { t.id = await beginLarge(t.c, 200_000, t.d); await send(t.c, t.id, bytesOf(200_000, 95).subarray(0, 180_000)); }
    let moverRuns = true;
    const cutAges = new Map<string, number>();
    const sweepAt = (minutes: number) => sweepOnce({ space, objects, kv, locks, fence: () => {}, emit: () => {}, now: () => Date.now() + minutes * 60_000, holdsUpload: (id) => large.staging.holds(id),
      dropUploads: (over) => large.staging.dropOver(over), over: async (c) => c.actor === mover.actor && !moverRuns }, cutAges);
    const blocks = () => Promise.all(torn.map((t) => stored(t.d, t.id)));
    await sweepAt(0);
    const underWay = await blocks();
    moverRuns = false;
    await sweepAt(5);
    const goesOn = torn.map((t) => large.staging.holds(t.id));
    await sweepAt(66);
    const moverEnded = await blocks();
    large.staging.drop(torn[1].id);
    await sweepLarge();
    check("an upload that was cut ends with the first sweep after its transfer's name has ended, and its blocks go an hour later; another agent's goes on",
      underWay.every((n) => n > 0) && moverEnded[0] === 0 && moverEnded[1] === underWay[1] && goesOn.join() === "false,true", { underWay, moverEnded, goesOn });
    // The same once such a name has stored a whole file, for a daemon that started since and never held the upload.
    const chatFile = bytesOf(200_000, 97), chatDigest = sha(chatFile), finished = await beginLarge(mover, chatFile.byteLength, chatDigest);
    await send(mover, finished, chatFile);
    await commitLarge(mover, finished);
    const inStore = await stored(chatDigest, finished);
    const restarted = (runs: boolean) => sweepOnce({ space, objects, kv, locks, fence: () => {}, emit: () => {}, holdsUpload: () => false, over: async (c) => c.actor === mover.actor && !runs }, new Map());
    await restarted(true);
    const whileItRuns = await stored(chatDigest, finished);
    await restarted(false);
    check("a large file that a transfer's name stored goes with the first sweep after that name has ended, record and blocks, also for a daemon that started since",
      inStore === storedChunkCount(chatFile.byteLength) && whileItRuns === inStore && (await stored(chatDigest, finished)) === 0 && !(await metaPresent(chatDigest)), { inStore, whileItRuns, left: await stored(chatDigest, finished) });

    // The age of an upload that this daemon never held counts under one hold of the lease only.
    const awayBytes = bytesOf(150_000, 80), awayDigest = sha(awayBytes), minutes = (n: number) => n * 60_000, ages = new UnheldUploads();
    const blocksOfAnother = async () => {
      const id = randomUUID().replaceAll("-", "");
      for (let i = 0; i < 3; i++) await objects.uploads.putBlock(awayDigest, id, i, awayBytes.subarray(i * ARTIFACT_STORE_CHUNK_BYTES, (i + 1) * ARTIFACT_STORE_CHUNK_BYTES), () => {});
      return id;
    };
    const passAt = async (at: number) => (await sweepLarge(minutes(at), ages.under(s.incarnation))).uploadsRemoved;
    const onTheOther = await blocksOfAnother();
    const seenFirst = await passAt(0);
    await binder.quiesce("the lease goes to another daemon");
    const whileAway = await passAt(30);
    s = scope();
    const backAgain = [await passAt(61), await passAt(100)], keptAway = await stored(awayDigest, onTheOther);
    s = scope();
    const oneHourOn = await passAt(122);
    check("an upload of another daemon keeps its blocks until this one has held the lease for an hour without a break, also when it was seen before that; a new bind under the same hold does not start the hour again",
      seenFirst === 0 && whileAway === 0 && backAgain.every((n) => n === 0) && keptAway === 3 && oneHourOn === 1 && (await stored(awayDigest, onTheOther)) === 0, { seenFirst, whileAway, backAgain, keptAway, oneHourOn });

    {
      // Uploads of this daemon during which the lease goes to another one and comes back. Three chunks fill blocks 0; 1 and 2; 3 and 4.
      const leaving = async (seed: number) => {
        const all = bytesOf(300_000, seed), digest = sha(all), uploadId = await beginLarge(alice, all.byteLength, digest);
        return {
          digest, uploadId, commit: () => refusal(commitLarge(alice, uploadId)),
          part: (seq: number) => refusal(large.putChunk(s)(ctx(alice, { uploadId, seq, data: Buffer.from(all.subarray(seq * 100_000, (seq + 1) * 100_000)).toString("base64") }))),
        };
      };
      const away = async (meanwhile: () => Promise<unknown> = async () => {}) => { await binder.quiesce("the lease goes to another daemon"); await meanwhile(); s = scope(); };
      const removedBy = (uploadId: string) => sweepOnce({ space, objects, kv, locks: new DigestLocks(), fence: () => {}, emit: () => {}, now: Date.now, holdsUpload: (id) => id !== uploadId }, longAgo);

      const lost = await leaving(82), lostSent = [await lost.part(0), await lost.part(1)];
      await away(() => removedBy(lost.uploadId));
      const lostNext = await lost.part(2), lostLeft = await stored(lost.digest, lost.uploadId), lostCommit = await lost.commit();
      check("an upload whose blocks another daemon removed while it held the lease takes no further chunk, so none of its blocks stays behind, and it can't be committed",
        lostSent.every((x) => x === "ok") && /not-executed/.test(lostNext) && /begin a new one/.test(lostNext) && lostLeft === 0 && /"not-found"/.test(lostCommit) && !(await metaPresent(lost.digest)), { lostSent, lostNext, lostLeft, lostCommit });

      const full = await leaving(84), fullSent = [await full.part(0), await full.part(1), await full.part(2)];
      await away(() => removedBy(full.uploadId));
      const fullCommit = await full.commit();
      check("an upload that had every block before another daemon removed them is refused at its commit, and no record names it",
        fullSent.every((x) => x === "ok") && /not-executed/.test(fullCommit) && /were removed while another files service/.test(fullCommit) && !(await metaPresent(full.digest)), { fullSent, fullCommit });

      const intact = await leaving(83), intactSent = [await intact.part(0)];
      await away();
      intactSent.push(...await Promise.all([intact.part(1), intact.part(2)]));
      const intactCommit = await intact.commit();
      if (intactCommit === "ok") await confirm(alice, "team.large", intact.digest);
      check("an upload that lost no block while another daemon held the lease takes the chunks sent at once after that in their order, commits, and opens with the same bytes",
        intactSent.every((x) => x === "ok") && intactCommit === "ok" && sha(await fetchAll(bob, "team.large", intact.digest)) === intact.digest, { intactSent, intactCommit });

      // Block 2 is on its way when the hold ends. The other daemon removes blocks 0 and 1, and only then it lands.
      const { putBlock: putNow, holdsBlock } = objects.uploads;
      let landLate = (): void => {}, onTheWay = (): void => {};
      const lateLanding = new Promise<void>((r) => { landLate = r; }), sentLate = new Promise<void>((r) => { onTheWay = r; });
      const crossedFrom = Date.now(), crossed = await leaving(85), crossedTo = Date.now(), crossedSent = [await crossed.part(0)];
      objects.uploads.putBlock = async (digest, id, index, block, guard, endsAt) => {
        if (index !== 2) return putNow(digest, id, index, block, guard, endsAt);
        guard("block 2");
        onTheWay();
        await lateLanding;
        return putNow(digest, id, index, block, () => {}, endsAt);
      };
      const underWay = crossed.part(1);
      await sentLate;
      for (let t = 0; t < 5_000 && (await stored(crossed.digest, crossed.uploadId)) < 2; t += 10) await wait(10);
      await away(() => removedBy(crossed.uploadId));
      const following = crossed.part(2);
      await wait(50);
      landLate();
      crossedSent.push(await underWay, await following);
      objects.uploads.putBlock = putNow;
      const crossedLeft = await stored(crossed.digest, crossed.uploadId), crossedCommit = await crossed.commit();
      check("a block that lands after its hold of the lease ended does not stand for the blocks before it: the upload is over, nothing is sent after that block, and no record names it",
        crossedSent[0] === "ok" && /"outcome":"unknown"/.test(crossedSent[1]!) && /not-executed/.test(crossedSent[2]!) && crossedLeft === 1 && crossedCommit !== "ok" && !(await metaPresent(crossed.digest)), { crossedSent, crossedLeft, crossedCommit });

      // Now that block is there without a block 0. The other one is as an earlier version wrote it, without an end.
      const endless = randomUUID().replaceAll("-", ""), endlessDigest = sha(bytesOf(10, 88));
      await jetstream(nc).publish(uploadChunkSubject(space, endlessDigest, endless, UPLOAD_GROUP_CHUNKS + 904), new Uint8Array(1));
      const ordinary = bytesOf(70_000, 89), ordinaryDigest = sha(ordinary), inMemory = await beginLarge(alice, ordinary.byteLength, ordinaryDigest);
      await send(alice, inMemory, ordinary);
      await commitLarge(alice, inMemory);
      await confirm(alice, "team.large", ordinaryDigest);
      const clock = { at: Date.now() }, started = new ArtifactObjects(nc, space, nc, () => clock.at);
      const day = 24 * 60 * 60_000, from = clock.at, seenAfter = new Map<string, number>();
      for (; clock.at < from + 4 * day; clock.at += 5 * 60_000)
        for (const { uploadId } of await started.uploads.list())
          if ((uploadId === crossed.uploadId || uploadId === endless) && !seenAfter.has(uploadId)) seenAfter.set(uploadId, clock.at - from);
      const passOf = (at: number, unheld: Map<string, number>) => sweepOnce({ space, objects: started, kv, locks, fence: () => {}, emit: () => {}, now: () => at, holdsUpload: (id) => large.staging.holds(id) }, unheld);
      const lateLeft: number[] = [];
      for (const at of [crossedFrom + 59 * 60_000, crossedTo + 61 * 60_000]) { await passOf(at, new Map()); lateLeft.push(await stored(crossed.digest, crossed.uploadId)); }
      check("a block that landed after its upload was removed is found without block 0 by a service that just started, and goes with the first pass after the end it carries",
        seenAfter.has(crossed.uploadId) && lateLeft.join() === "1,0", { seenAfter: [...seenAfter], lateLeft });
      const endlessYoung = await stored(endlessDigest, endless);
      await passOf(Date.now(), longAgo);
      check("such a block without an end waits for the hour of the passes and goes then",
        seenAfter.has(endless) && endlessYoung === 1 && (await stored(endlessDigest, endless)) === 0, { seenAfter: [...seenAfter], endlessYoung });
      check("after a full round of that search and those passes an ordinary file and a kept upload are whole and open with the same bytes",
        (await subjects(chunkFilter(space, ordinaryDigest))) === 2 && sha(await fetchAll(bob, "team.large", ordinaryDigest)) === ordinaryDigest
        && (await stored(intact.digest, intact.uploadId)) === 5 && sha(await fetchAll(bob, "team.large", intact.digest)) === intact.digest);

      // The end of these three has passed. One is still held, a save of the second one's digest is under way.
      const ended = async (seed: number) => {
        const digest = sha(bytesOf(10, seed)), uploadId = randomUUID().replaceAll("-", "");
        for (const i of [0, 1]) await objects.uploads.putBlock(digest, uploadId, i, new Uint8Array(1), () => {}, Date.now() - 60_000);
        return { digest, uploadId };
      };
      const three = [await ended(90), await ended(91), await ended(92)];
      await index.writeReservation(three[1]!.digest, alice, { deadline: Date.now() + ARTIFACT_RESERVATION_TTL_MS, reservationId: randomUUID() }, () => {});
      const passHolding = async (held: string | undefined, at: number, unheld: Map<string, number>) => {
        await sweepOnce({ space, objects: new ArtifactObjects(nc!, space, nc!), kv, locks, fence: () => {}, emit: () => {}, now: () => at, holdsUpload: (id) => id === held }, unheld);
        return Promise.all(three.map((u) => stored(u.digest, u.uploadId)));
      };
      const overdue = await passHolding(three[0]!.uploadId, Date.now(), new Map()), released = await passHolding(undefined, Date.now() + lapse, longAgo);
      check("an end that has passed takes no block of an upload that the service still holds, nor of one while a save of its digest is reserved, also right after a start",
        overdue.join() === "2,2,0" && released.join() === "0,0,0", { overdue, released });

      // A block that is the first one of a later group, and an upload that has its block 0 as well. The end of both has passed.
      const past = Date.now() - 60_000, firstOfGroup = { digest: sha(bytesOf(10, 93)), uploadId: randomUUID().replaceAll("-", "") }, withBlock0 = { digest: sha(bytesOf(10, 94)), uploadId: randomUUID().replaceAll("-", "") };
      for (const [u, i] of [[firstOfGroup, UPLOAD_GROUP_CHUNKS], [withBlock0, 0], [withBlock0, UPLOAD_GROUP_CHUNKS]] as const)
        await objects.uploads.putBlock(u.digest, u.uploadId, i, new Uint8Array(1), () => {}, past);
      // The search of this service begins at place 0.
      const round = UPLOAD_GROUP_CHUNKS * 75_000, place0 = Math.ceil(Date.now() / round) * round, beginning = new ArtifactObjects(nc, space, nc, () => place0);
      const named = (await beginning.uploads.list()).map((u) => u.uploadId), times = [firstOfGroup, withBlock0].map((u) => named.filter((id) => id === u.uploadId).length);
      await sweepOnce({ space, objects: beginning, kv, locks, fence: () => {}, emit: () => {}, now: () => Date.now(), holdsUpload: (id) => large.staging.holds(id) }, new Map());
      const groupLeft = await Promise.all([firstOfGroup, withBlock0].map((u) => stored(u.digest, u.uploadId)));
      check("a block that is the first one of a later group is found without block 0 by a service that just started with its search at place 0, and goes after its end; an upload that has its block 0 as well is named once",
        times.join() === "1,1" && groupLeft.join() === "0,0", { times, groupLeft });

      // A full round of that search, with a pass every five minutes. The broker's answers are made up here.
      const turning = new ArtifactObjects(nc, space, nc, () => clock.at), places: number[] = [];
      const asking = (await (turning as unknown as { sweeperManager(): Promise<JetStreamManager> }).sweeperManager()).streams, realAsk = asking.info;
      asking.info = async (_name, query) => {
        const [group, place] = String((query as { subjects_filter?: string }).subjects_filter).split(".").slice(-2);
        if (group === "*") places.push(Number(place));
        return { state: { subjects: {} } } as unknown as Awaited<ReturnType<typeof realAsk>>;
      };
      await turning.uploads.list();
      const caughtUp = places.splice(0).length, passes = UPLOAD_GROUP_CHUNKS * 75 / 300;
      for (let pass = 0; pass < passes; pass++) { clock.at += 5 * 60_000; await turning.uploads.list(); }
      asking.info = realAsk;
      check("in a full round, three and a half days of passes, the search asks for each of the 4,096 places in a group once",
        caughtUp === 8 && places.length === UPLOAD_GROUP_CHUNKS && new Set(places).size === UPLOAD_GROUP_CHUNKS && places.every((p) => p >= 0 && p < UPLOAD_GROUP_CHUNKS), { caughtUp, asked: places.length, places: new Set(places).size });

      // The same search over passes that come late, stop half way or follow a sleep of this computer, and over a clock that was set back.
      {
        let at = place0, answers = Infinity;
        const asked: number[] = [], uneven = new ArtifactObjects(nc, space, nc, () => at);
        (await (uneven as unknown as { sweeperManager(): Promise<JetStreamManager> }).sweeperManager()).streams.info = async (_name, query) => {
          const [group, place] = String((query as { subjects_filter?: string }).subjects_filter).split(".").slice(-2);
          if (group === "*") { if (answers-- <= 0) throw new Error("no answer from the store"); asked.push(Number(place)); }
          return { state: { subjects: {} } } as unknown as Awaited<ReturnType<typeof realAsk>>;
        };
        const look = async (later: number) => { const before = asked.length; at += later; await uneven.uploads.list().catch(() => {}); return asked.length - before; };
        const minute = 60_000, first = await look(0), late = await look(60 * minute);
        answers = 20; const cut = await look(60 * minute); answers = Infinity; const rest = await look(0);
        const slept = [await look(2 * 24 * 60 * minute)]; while (slept.at(-1)! > 4) slept.push(await look(5 * minute));
        const all = asked.length === 8 + (at - place0) / 75_000 && asked.every((place, i) => i === 0 || place === (asked[i - 1]! + 1) % UPLOAD_GROUP_CHUNKS);
        const back = await look(-24 * 60 * minute), on = await look(5 * minute);
        check("the search leaves no place out after a pass that comes an hour late, one that stops half way or two days of sleep, asks for 256 places at most in one pass, and goes on after the clock was set back",
          [first, late, cut, rest].join() === "8,48,20,28" && all && Math.max(...slept) === 256 && back === 0 && on === 4, { first, late, cut, rest, all, slept, back, on });
      }

      // The store does not answer the question once.
      let silent = 0;
      objects.uploads.holdsBlock = async (digest, id, index) => { if (silent-- > 0) throw new Error("no answer from the store"); return holdsBlock(digest, id, index); };
      const asked = await leaving(86), askedSent = [await asked.part(0), await asked.part(1)];
      await away();
      silent = 1;
      askedSent.push(await asked.part(2), await asked.part(2));
      const askedCommit = await asked.commit();
      check("a chunk that comes while the store does not say whether the earlier blocks are there is refused not-executed and keeps the upload, which takes the same chunk again and commits",
        askedSent[0] === "ok" && askedSent[1] === "ok" && /"unavailable"/.test(askedSent[2]!) && /not-executed/.test(askedSent[2]!) && askedSent[3] === "ok" && askedCommit === "ok", { askedSent, askedCommit });

      const waited = await leaving(87), waitedSent = [await waited.part(0), await waited.part(1), await waited.part(2)];
      await away();
      silent = 1;
      const waitedCommits = [await waited.commit(), await waited.commit()];
      objects.uploads.holdsBlock = holdsBlock;
      check("a commit that comes while the store does not say it is refused not-executed and keeps the upload, and the same commit goes through later",
        waitedSent.every((x) => x === "ok") && /"unavailable"/.test(waitedCommits[0]!) && /not-executed/.test(waitedCommits[0]!) && waitedCommits[1] === "ok", { waitedSent, waitedCommits });
    }

    // A commit cut between its reservation and its record, by a daemon that is gone.
    const cutBytes = bytesOf(150_000, 64), cutDigest = sha(cutBytes), gone = randomUUID().replaceAll("-", "");
    for (let i = 0; i < 3; i++) await objects.uploads.putBlock(cutDigest, gone, i, cutBytes.subarray(i * ARTIFACT_STORE_CHUNK_BYTES, (i + 1) * ARTIFACT_STORE_CHUNK_BYTES), () => {});
    await index.writeReservation(cutDigest, alice, { deadline: Date.now() + ARTIFACT_RESERVATION_TTL_MS, reservationId: randomUUID() }, () => {});
    await sweepLarge();
    const inside = await stored(cutDigest, gone);
    await sweepLarge(lapse);
    check("blocks without a record stay while a reservation for their digest does, and go once it has lapsed", inside === 3 && (await stored(cutDigest, gone)) === 0, { inside });

    // Another daemon commits an upload while a sweep here looks at it: between the sweep's first read and its second.
    const elsewhere = new ArtifactVerbs({ ...largeDeps, locks: new DigestLocks() });
    const crossing = bytesOf(150_000, 76), crossingDigest = sha(crossing);
    const { uploadId: crossed } = await elsewhere.putBegin(s)(ctx(carol, { name: "l.bin", mediaType: "x/y", size: crossing.byteLength, digest: crossingDigest }));
    for (let seq = 0; seq * 2 * ARTIFACT_STORE_CHUNK_BYTES < crossing.byteLength; seq++)
      await elsewhere.putChunk(s)(ctx(carol, { uploadId: crossed, seq, data: Buffer.from(crossing.subarray(seq * 2 * ARTIFACT_STORE_CHUNK_BYTES, (seq + 1) * 2 * ARTIFACT_STORE_CHUNK_BYTES)).toString("base64") }));
    const readRecord = objects.uploads.record, scanReserve = kv.reserve.scan.bind(kv.reserve);
    let readsOfIt = 0;
    const afterRead = async <T>(answer: T): Promise<T> => {
      // By that daemon alone: the sweep holds this one's lock on the digest.
      if (++readsOfIt === 1) {
        await elsewhere.putCommit(s)(ctx(carol, { uploadId: crossed }));
        await elsewhere.confirmAttach(s)(ctx(carol, { digest: crossingDigest, channel: "team.large", seq: post(carol, "team.large", [crossingDigest]) }));
      }
      return answer;
    };
    objects.uploads.record = async (digest) => { const answer = await readRecord(digest); return digest === crossingDigest ? afterRead(answer) : answer; };
    kv.reserve.scan = async (filter) => { const answer = await scanReserve(filter); return filter === digestPrincipalFilter(crossingDigest) ? afterRead(answer) : answer; };
    const amidCommit = await sweepLarge();
    objects.uploads.record = readRecord;
    kv.reserve.scan = scanReserve;
    check("a file that another daemon commits and attaches while the sweep looks at its upload keeps its blocks and opens",
      readsOfIt >= 2 && amidCommit.uploadsRemoved === 0 && (await stored(crossingDigest, crossed)) === 3 && sha(await fetchAll(bob, "team.large", crossingDigest)) === crossingDigest, { readsOfIt, amidCommit });

    const alone = randomUUID().replaceAll("-", ""), aloneDigest = sha(bytesOf(10, 77)), seen = new Map<string, number>();
    await objects.uploads.putBlock(aloneDigest, alone, 0, new Uint8Array(1), () => {});
    const young: number[] = [];
    for (const minutes of [0, 59]) { await sweepLarge(minutes * 60_000, seen); young.push(await stored(aloneDigest, alone)); }
    await sweepLarge(61 * 60_000, seen);
    check("an upload that this daemon does not hold loses its blocks once the passes have found it so for an hour, and not before",
      young.join() === "1,1" && (await stored(aloneDigest, alone)) === 0 && !seen.has(alone), { young, seen: [...seen] });

    {
      // A daemon that starts again and again finds no upload for an hour. Every pass here is the first one of its daemon.
      const firstPassAt = (at: number) => sweepOnce({ space, objects, kv, locks, fence: () => {}, emit: () => {}, now: () => at, holdsUpload: (id) => large.staging.holds(id) }, new Map());
      const beginElsewhere = async (size: number, seed: number) => {
        const some = bytesOf(150_000, seed), digest = sha(some), from = Date.now();
        const { uploadId } = await elsewhere.putBegin(s)(ctx(erin, { name: "l.bin", mediaType: "x/y", size, digest }));
        await elsewhere.putChunk(s)(ctx(erin, { uploadId, seq: 0, data: Buffer.from(some.subarray(0, 90_000)).toString("base64") }));
        return { digest, uploadId, from, to: Date.now() };
      };
      const left = await beginElsewhere(150_000, 101), leftAt: number[] = [await stored(left.digest, left.uploadId)];
      for (const at of [left.from + minutes(59), left.to + minutes(61)]) { await firstPassAt(at); leftAt.push(await stored(left.digest, left.uploadId)); }
      check("an upload that was cut loses its blocks with the first pass after its own end, also of a daemon that just started, and a kept one stays",
        leftAt.join() === "1,1,0" && (await stored(crossingDigest, crossed)) === 3 && sha(await fetchAll(bob, "team.large", crossingDigest)) === crossingDigest, { leftAt });

      // 2 GiB take 8,192 s at the slowest rate that is waited for, so this one ends 3 h 16 min after its begin.
      const longer = await beginElsewhere(2 * 1024 ** 3, 102), longerAt: number[] = [];
      for (const at of [longer.from + minutes(61), longer.from + minutes(195), longer.to + minutes(198)]) { await firstPassAt(at); longerAt.push(await stored(longer.digest, longer.uploadId)); }
      check("the end of an upload has room for sending its declared size", longerAt.join() === "1,1,0", { longerAt });

      // Blocks that an earlier version wrote carry no end, and one may be garbled.
      const noEnd = randomUUID().replaceAll("-", ""), garbled = randomUUID().replaceAll("-", ""), endless = sha(bytesOf(10, 103)), soon = headers();
      await objects.uploads.putBlock(endless, noEnd, 0, new Uint8Array(1), () => {});
      soon.set("Cotal-Upload-Ends", "soon");
      await jetstream(nc).publish(uploadChunkSubject(space, endless, garbled, 0), new Uint8Array(1), { headers: soon });
      await firstPassAt(Date.now() + minutes(600));
      const withoutEnd = [await stored(endless, noEnd), await stored(endless, garbled)];
      await sweepLarge();
      check("blocks whose first one names no readable end wait for the hour of the passes", withoutEnd.join() === "1,1" && (await stored(endless, noEnd)) + (await stored(endless, garbled)) === 0, { withoutEnd });

      // The bytes of a finished file, sent again and cut: of a file that was held until its commit, and of one that went to the store as it arrived.
      const whole = await put(alice, bytesOf(150_000, 105));
      await confirm(alice, "team.large", whole);
      const again105 = await beginElsewhere(150_000, 105), again76 = await beginElsewhere(150_000, 76);
      const blocks = () => Promise.all([stored(whole, again105.uploadId), stored(crossingDigest, again76.uploadId), subjects(chunkFilter(space, whole)), stored(crossingDigest, crossed)]);
      const beforeEnd = await blocks();
      await firstPassAt(again76.to + minutes(61));
      const afterEnd = await blocks();
      for (const { uploadId } of [again105, again76]) elsewhere.staging.drop(uploadId);
      const opened = [sha(await fetchAll(bob, "team.large", whole)), sha(await fetchAll(bob, "team.large", crossingDigest))];
      check("a cut upload of the same bytes as a finished file goes after its own end, and the file keeps every block and opens, however it was stored",
        again105.digest === whole && again76.digest === crossingDigest && beforeEnd.join() === "1,1,3,3" && afterEnd.join() === "0,0,3,3" && opened.join() === [whole, crossingDigest].join(), { beforeEnd, afterEnd, opened });

      // Its end does not move, or the blocks could go before the upload does.
      const ledger = new StagingLedger(3_000), again = "e".repeat(32);
      ledger.begin(again, { caller: alice, name: "l.bin", mediaType: "x/y", size: 10, digest: endless, blockBytes: ARTIFACT_STORE_CHUNK_BYTES });
      await wait(1_500);
      const notYet = await refusal(ledger.commit(again, async () => { throw new Error("the lease is away"); }, () => true)), refusedAt = performance.now(), openAgain = ledger.own(again, alice) !== undefined;
      while (ledger.own(again, alice) !== undefined && performance.now() - refusedAt < 10_000) await wait(20);
      const lasted = performance.now() - refusedAt;
      check("a commit that was refused before its first write leaves the upload open, and does not move its end", /the lease is away/.test(notYet) && openAgain && lasted < 2_500, { notYet, openAgain, lasted });
    }

    // The sweep finds an upload by its first block, so the writes themselves have to keep that true.
    const { putBlock } = objects.uploads;
    const blockOf = async (d: string, uploadId: string) => ({ first: await subjects(uploadChunkSubject(space, d, uploadId, 0)), all: await stored(d, uploadId) });
    const failing = bytesOf(250_000, 65), failingDigest = sha(failing);
    objects.uploads.putBlock = async (digest, id, index, block, guard) => {
      if (index > 0) return putBlock(digest, id, index, block, guard);
      guard("the first block");
      throw new Error("no answer for the first block");
    };
    const headless = await beginLarge(alice, failing.byteLength, failingDigest);
    const failingPiece = (seq: number) => refusal(large.putChunk(s)(ctx(alice, { uploadId: headless, seq, data: Buffer.from(failing.subarray(seq * 2 * ARTIFACT_STORE_CHUNK_BYTES, (seq + 1) * 2 * ARTIFACT_STORE_CHUNK_BYTES)).toString("base64") })));
    const [lostFirst, behind] = await Promise.all([failingPiece(0), failingPiece(1)]);
    const without = await blockOf(failingDigest, headless);
    check("when the first block does not land, no other block of the upload is written, not even by a chunk sent right behind it",
      /no answer for the first block/.test(lostFirst) && /"outcome":"unknown"/.test(lostFirst) && /not-executed/.test(behind) && without.all === 0 && !large.staging.holds(headless), { lostFirst, behind, without });

    let land = (): void => {}, reached = (): void => {};
    const landing = new Promise<void>((r) => { land = r; }), atStore = new Promise<void>((r) => { reached = r; });
    objects.uploads.putBlock = async (digest, id, index, block, guard) => {
      if (index === 2) { reached(); await landing; }
      return putBlock(digest, id, index, block, guard);
    };
    const slow = await beginLarge(alice, failing.byteLength, failingDigest);
    const sending = send(alice, slow, failing).catch((e: unknown) => String(e));
    await atStore;
    large.staging.drop(slow);
    const amid = await sweepLarge(lapse), heldAmid = large.staging.holds(slow);
    land();
    await sending;
    const landed = await blockOf(failingDigest, slow), afterwards = await sweepLarge(lapse);
    check("an upload that ends while a block is on its way is swept only once that block has landed, so none is left behind",
      amid.uploadsRemoved === 0 && heldAmid && landed.first === 1 && landed.all >= 3 && !large.staging.holds(slow) && afterwards.uploadsRemoved === 1 && (await stored(failingDigest, slow)) === 0,
      { amid, heldAmid, landed, afterwards });

    let open = (): void => {}, sent = 0;
    const opening = new Promise<void>((r) => { open = r; });
    objects.uploads.putBlock = async (digest, id, index, block, guard) => { await opening; return putBlock(digest, id, index, block, guard); };
    const big = bytesOf(STREAM_WINDOW_BYTES + 200_000, 66), eager = await beginLarge(alice, big.byteLength, sha(big)), piece = 2 * ARTIFACT_STORE_CHUNK_BYTES;
    const answers: Promise<string>[] = [];
    for (; sent * piece < STREAM_WINDOW_BYTES + 1; sent++)
      answers.push(refusal(large.putChunk(s)(ctx(alice, { uploadId: eager, seq: sent, data: Buffer.from(big.subarray(sent * piece, (sent + 1) * piece)).toString("base64") }))));
    const tooFast = await answers.at(-1)!, ended = large.staging.own(eager, alice) === undefined, stillHeld = large.staging.holds(eager);
    open();
    await Promise.all(answers);
    const swept = await sweepLarge(lapse);
    check("a client that does not wait for the store is refused at the window, and what it had sent is swept",
      sent === STREAM_WINDOW_BYTES / piece + 1 && /has yet to take 16777216 bytes/.test(tooFast) && /not-executed/.test(tooFast) && ended && stillHeld && swept.uploadsRemoved === 1 && (await stored(sha(big), eager)) === 0,
      { sent, tooFast, ended, stillHeld, swept });
    objects.uploads.putBlock = putBlock;

    // The same serve fence as above, lost before, between and after the writes of one chunk.
    const pieceAt = (from: Uint8Array, seq: number) => Buffer.from(from.subarray(seq * piece, (seq + 1) * piece)).toString("base64");
    const sendPiece = (c: Caller, uploadId: string, from: Uint8Array, seq: number, on = s) => large.putChunk(on)(ctx(c, { uploadId, seq, data: pieceAt(from, seq) }));
    const fenced = bytesOf(250_000, 67), fencedDigest = sha(fenced), moved = await beginLarge(dave, fenced.byteLength, fencedDigest);
    const ending = s;
    await binder.quiesce("the lease ends before the chunk's first write");
    const early = await refusal(sendPiece(dave, moved, fenced, 0, ending));
    const untouched = { staged: large.staging.own(moved, dave)?.nextSeq, stored: await stored(fencedDigest, moved) };
    s = scope();
    await sendPiece(dave, moved, fenced, 0);
    await sendPiece(dave, moved, fenced, 1);
    await commitLarge(dave, moved);
    check("a lease lost before a chunk's first write refuses not-executed and keeps the upload; the renewed generation takes the same chunk again and commits",
      /not-executed/.test(early) && untouched.staged === 0 && untouched.stored === 0 && (await objects.stat(fencedDigest))?.size === fenced.byteLength, { early, untouched });

    const split = bytesOf(250_000, 68), splitDigest = sha(split), between = await beginLarge(dave, split.byteLength, splitDigest);
    objects.uploads.putBlock = async (digest, id, index, block, guard) => { await putBlock(digest, id, index, block, guard); if (index === 0) await binder.quiesce("the lease ends after the first block"); };
    const half = await refusal(sendPiece(dave, between, split, 0));
    objects.uploads.putBlock = putBlock;
    const landedHalf = await blockOf(splitDigest, between), over = large.staging.own(between, dave) === undefined;
    s = scope();
    await sweepLarge();
    check("a lease lost between two blocks of one chunk refuses with outcome unknown, writes no block after it and ends the upload, whose blocks the next sweep removes",
      /"unavailable"/.test(half) && /"outcome":"unknown"/.test(half) && landedHalf.first === 1 && landedHalf.all === 1 && over && (await stored(splitDigest, between)) === 0, { half, landedHalf, over });

    const ended2 = bytesOf(250_000, 78), endedDigest = sha(ended2), last = await beginLarge(dave, ended2.byteLength, endedDigest);
    objects.uploads.putBlock = async (digest, id, index, block, guard) => { await putBlock(digest, id, index, block, guard); if (index === 1) await binder.quiesce("the lease ends after the chunk's last block"); };
    const unsaid = await refusal(sendPiece(dave, last, ended2, 0));
    objects.uploads.putBlock = putBlock;
    check("a lease lost after the last write of a chunk refuses with outcome unknown, and does not say the chunk was taken",
      /"unavailable"/.test(unsaid) && /"outcome":"unknown"/.test(unsaid) && (await stored(endedDigest, last)) === 2, unsaid);
    s = scope();
    large.staging.drop(last);

    let go = (): void => {};
    const going = new Promise<void>((r) => { go = r; });
    let onItsWay = (): void => {};
    const firstOnItsWay = new Promise<void>((r) => { onItsWay = r; });
    objects.uploads.putBlock = async (digest, id, index, block, guard) => { if (index === 0) { onItsWay(); await going; } return putBlock(digest, id, index, block, guard); };
    const stale = bytesOf(250_000, 79), staleUpload = await beginLarge(dave, stale.byteLength, sha(stale)), before = s;
    const firstPiece = refusal(sendPiece(dave, staleUpload, stale, 0));
    await firstOnItsWay;
    await binder.quiesce("the lease ends while block 0 is on its way");
    // Block 0 lands only after `go`, so an answer that waited for it would never come.
    const refusedAtOnce = await Promise.race([refusal(sendPiece(dave, staleUpload, stale, 1, before)), new Promise<string>((r) => setTimeout(r, 5_000, "it waited for block 0"))]), window = large.staging.own(staleUpload, dave)?.streamed?.waiting;
    go();
    await firstPiece;
    objects.uploads.putBlock = putBlock;
    s = scope();
    large.staging.drop(staleUpload);
    check("a chunk that comes in under an ended lease is refused at once, not after the first block, and takes no part of the window", /not-executed/.test(refusedAtOnce) && window === 0, { refusedAtOnce, window });

    let pass = (): void => {};
    const passing = new Promise<void>((r) => { pass = r; });
    objects.uploads.putBlock = async (digest, id, index, block, guard) => { if (index === 0) await passing; return putBlock(digest, id, index, block, guard); };
    const waiting = bytesOf(250_000, 69), waitingDigest = sha(waiting), queued = await beginLarge(dave, waiting.byteLength, waitingDigest);
    const one = refusal(sendPiece(dave, queued, waiting, 0));
    const two = refusal(sendPiece(dave, queued, waiting, 1));
    await new Promise((r) => setTimeout(r, 50));
    const taken = large.staging.own(queued, dave)?.nextSeq;
    pass();
    const answered = [await one, await two];
    objects.uploads.putBlock = putBlock;
    await commitLarge(dave, queued);
    check("a chunk that comes before the first block has landed waits for it, and the upload commits", taken === 1 && answered.every((x) => x === "ok") && (await objects.stat(waitingDigest))?.size === waiting.byteLength, { taken, answered });

    let late = (): void => {};
    const lateBlock = new Promise<void>((r) => { late = r; });
    objects.uploads.putBlock = async (digest, id, index, block, guard) => { if (index === 3) await lateBlock; return putBlock(digest, id, index, block, guard); };
    const long = bytesOf(60 * piece + 10, 71), longDigest = sha(long), lagging = await beginLarge(dave, long.byteLength, longDigest);
    const slowAnswer = refusal((async () => { await sendPiece(dave, lagging, long, 0); await sendPiece(dave, lagging, long, 1); })());
    for (let t = 0; t < 5_000 && large.staging.own(lagging, dave)?.nextSeq !== 2; t += 10) await new Promise((r) => setTimeout(r, 10));
    for (let seq = 2; seq <= 60; seq++) await sendPiece(dave, lagging, long, seq);
    const state = large.staging.own(lagging, dave)!.streamed!, kept = { unsettled: state.unsettled, keys: Object.keys(state).sort() };
    const committing = refusal(commitLarge(dave, lagging));
    await new Promise((r) => setTimeout(r, 50));
    const beforeLate = await metaPresent(longDigest);
    late();
    const outcome = await committing;
    objects.uploads.putBlock = putBlock;
    check("one late block keeps only itself waiting while 59 later chunks are taken and let go, and the commit waits for it",
      kept.unsettled === ARTIFACT_STORE_CHUNK_BYTES && !beforeLate && outcome === "ok" && (await slowAnswer) === "ok" && (await stored(longDigest, lagging)) === 121, { kept, beforeLate, outcome });

    // A record that can't be read is no proof that nothing names the blocks.
    await confirm(dave, "team.large", longDigest);
    const goodRecord = (await jsm.direct.getMessage(objectStoreStream(artifactBucket(space)), { last_by_subj: metaSubject(space, longDigest) }))!.string();
    const readable: number[] = [];
    for (const broken of ["not json", JSON.stringify({ ...JSON.parse(goodRecord), upload: 7 }), JSON.stringify({ ...JSON.parse(goodRecord), deleted: true })]) {
      await jetstream(nc).publish(metaSubject(space, longDigest), broken);
      await sweepLarge(ARTIFACT_RESERVATION_TTL_MS + 60_000);
      readable.push(await stored(longDigest, lagging));
    }
    await jetstream(nc).publish(metaSubject(space, longDigest), goodRecord);
    check("the sweep keeps the blocks of an attached file whose commit record can't be read, and the file opens again once the record can",
      readable.every((n) => n === 121) && sha(await fetchAll(bob, "team.large", longDigest)) === longDigest, { readable });

    // A replica that is behind still names the upload of a commit that was reclaimed since. The broker here has one
    // replica, so the late answer and the stream's replica count are put in by hand.
    const twice = bytesOf(150_000, 73), twiceDigest = sha(twice), twiceMeta = metaSubject(space, twiceDigest);
    const older = await beginLarge(dave, twice.byteLength, twiceDigest);
    await send(dave, older, twice);
    await commitLarge(dave, older);
    const objectStream = objectStoreStream(artifactBucket(space)), lateRecord = (await jsm.direct.getMessage(objectStream, { last_by_subj: twiceMeta }))!;
    await sweepLarge(ARTIFACT_RESERVATION_TTL_MS + 60_000);
    const olderGone = !(await metaPresent(twiceDigest)) && (await stored(twiceDigest, older)) === 0;
    const newer = await beginLarge(dave, twice.byteLength, twiceDigest);
    await send(dave, newer, twice);
    await commitLarge(dave, newer);
    const dropped = await beginLarge(dave, 150_000, sha(bytesOf(150_000, 74)));
    await sendPiece(dave, dropped, twice, 0);
    large.staging.drop(dropped);
    const inner = objects as unknown as { manager(): Promise<JetStreamManager>; sweeperManager(): Promise<JetStreamManager> };
    const reads = (await inner.manager()).direct, infos = (await inner.sweeperManager()).streams, getMessage = reads.getMessage.bind(reads), info = infos.info.bind(infos);
    reads.getMessage = ((name, query) => "last_by_subj" in query && query.last_by_subj === twiceMeta ? Promise.resolve(lateRecord) : getMessage(name, query)) as typeof reads.getMessage;
    infos.info = async (name, query) => { const i = await info(name, query); return { ...i, config: { ...i.config, num_replicas: 3 } }; };
    await sweepLarge();
    const underLate = { newer: await stored(twiceDigest, newer), dropped: await stored(sha(bytesOf(150_000, 74)), dropped) };
    reads.getMessage = getMessage;
    infos.info = info;
    check("on a store with several replicas a record that may be out of date removes no blocks, while those of an upload without any record still go",
      olderGone && underLate.newer === 3 && underLate.dropped === 0 && (await objects.stat(twiceDigest))?.size === twice.byteLength, { olderGone, underLate });

    // The broker takes no write to the store while a purge runs, so a removal takes one group of chunks at a time.
    const wideDigest = sha(bytesOf(10, 75)), wide = randomUUID().replaceAll("-", ""), chunks = 3 * UPLOAD_GROUP_CHUNKS + 2;
    const writeChunk = (i: number) => objects.uploads.putBlock(wideDigest, wide, i, new Uint8Array(1), () => {});
    await writeChunk(0);
    // The first chunks of the last two groups never landed, as when their writes failed while later ones were on their way.
    for (let from = 1; from < chunks; from += 500)
      await Promise.all(Array.from({ length: Math.min(500, chunks - from) }, (_, k) => from + k).filter((i) => i !== 2 * UPLOAD_GROUP_CHUNKS && i !== 3 * UPLOAD_GROUP_CHUNKS).map(writeChunk));
    let purges = 0;
    const inGroups = () => Promise.all([0, 1, 2, 3].map((group) => subjects(uploadChunkFilter(space, wideDigest, wide, group))));
    const whole = await inGroups();
    const cutOff = await refusal(objects.uploads.remove(wideDigest, wide, () => { if (++purges === 3) throw new Error("the daemon stopped"); }));
    const afterCut = await inGroups(), found = (await objects.uploads.list()).some((u) => u.uploadId === wide);
    await sweepLarge();
    const none = await inGroups();
    check("a removal takes one group of an upload's chunks at a time, the first group last, so the sweep finds and finishes one that was cut off",
      whole.join() === [UPLOAD_GROUP_CHUNKS, UPLOAD_GROUP_CHUNKS, UPLOAD_GROUP_CHUNKS - 1, 1].join() && /the daemon stopped/.test(cutOff) && afterCut.join() === [UPLOAD_GROUP_CHUNKS, UPLOAD_GROUP_CHUNKS, 0, 0].join() && found && none.join() === "0,0,0,0", { whole, cutOff, afterCut, found, none });

    // An upload of 40 TB has 150,000 groups. The broker's answer is made up here, and the guard stops before any purge.
    const sweeper = (await (objects as unknown as { sweeperManager(): Promise<JetStreamManager> }).sweeperManager()).streams, realInfo = sweeper.info, realPurge = sweeper.purge;
    const manyGroups = Object.fromEntries(Array.from({ length: 150_000 }, (_, g) => [uploadChunkSubject(space, wideDigest, wide, g * UPLOAD_GROUP_CHUNKS), 1]));
    const filters: string[] = [];
    sweeper.info = async (name, query) => { const i = await realInfo.call(sweeper, name, query); return { ...i, state: { ...i.state, subjects: String((query as { subjects_filter?: string }).subjects_filter).endsWith(".*.0") ? manyGroups : {} } }; };
    sweeper.purge = async (_name, opts) => { filters.push(String(opts?.filter)); return { success: true, purged: 0 }; };
    let asked = 0;
    const huge = await refusal(objects.uploads.remove(wideDigest, wide, () => { if (++asked === 3) throw new Error("the daemon stopped"); }));
    sweeper.info = realInfo;
    sweeper.purge = realPurge;
    check("a removal finds the last group of an upload with 150,000 of them and starts there", /the daemon stopped/.test(huge)
      && filters.join() === [149_999, 149_998].map((group) => uploadChunkFilter(space, wideDigest, wide, group)).join(), { huge, filters });

    const many: string[] = [];
    for (let i = 0; i < ARTIFACT_MAX_STAGED_UPLOADS; i++) many.push(await beginLarge(bob, 2 ** 40, sha(bytesOf(10, 70 + i))));
    const fifth = await refusal(beginLarge(bob, 100_001, d));
    many.forEach((id) => large.staging.drop(id));
    check("uploads of a terabyte each are let in, up to the number one lifecycle may have open", many.length === ARTIFACT_MAX_STAGED_UPLOADS && /the most one lifecycle may hold/.test(fifth), fifth);

    const reclaimed = await sweepLarge(ARTIFACT_ATTACHMENT_TTL_MS + 60_000);
    check("once its attachment has lapsed, the same sweep removes the record and every block", reclaimed.digestsReclaimed >= 1 && !(await metaPresent(d)) && (await stored(d, first)) === 0, reclaimed);
  }

  // ---- values the service did not write, where its rows were ----
  {
    const d = await put(alice, bytesOf(1_000, 47));
    await confirm(alice, "team.forged", d);
    const forgedDigest = await put(alice, bytesOf(1_000, 48));
    // What anything else on the mesh can do: write the bucket. One key held a row, the other never did.
    const rawAttach = await new Kvm(nc).open(artifactAttachBucket(space));
    await rawAttach.put(attachmentKey("team.forged", d), JSON.stringify(row()));
    await rawAttach.put(attachmentKey("team.forged", forgedDigest), JSON.stringify(row()));
    const overwritten = await refusal(fetchAll(bob, "team.forged", d));
    const invented = await refusal(fetchAll(bob, "team.forged", forgedDigest));
    const swept = await sweep(lapse);
    const kept = await metaPresent(d);
    await confirm(alice, "team.forged", d);
    const again = await refusal(fetchAll(bob, "team.forged", d));
    check("an attachment row anything else wrote opens no file, whether it replaced a row or never was one; its bytes stay through a sweep, and a new confirm by the holder serves it again",
      /not-found|artifact/.test(overwritten) && overwritten !== "ok" && invented !== "ok" && kept && again === "ok", { overwritten, invented, swept, kept, again });
  }
  {
    const d = await put(alice, bytesOf(1_000, 49));
    const key = principalDigestKey(d, alice);
    await (await new Kvm(nc).open(artifactReserveBucket(space))).put(key, JSON.stringify({ deadline: 0, reservationId: randomUUID() }));
    await sweep(365 * 24 * 60 * 60 * 1000);
    const kept = await metaPresent(d), stays = (await kv.reserve.get(key))?.operation;
    await put(alice, bytesOf(1_000, 49));
    await sweep(lapse);
    check("a value anything else wrote in the reservation bucket keeps the bytes a year on, whatever it says, and stays; once a new commit replaced it, they go when that lapses",
      kept && stays === "REFUSED" && !(await metaPresent(d)), { kept, stays });
  }
  {
    // The key changes between the row a verb was judged by and its write, as another writer does it.
    const rawAttach = await new Kvm(nc).open(artifactAttachBucket(space));
    const takeKeyOnce = (key: string) => {
      const own = { put: kv.attach.put.bind(kv.attach), putBehind: kv.attach.putBehind.bind(kv.attach) };
      const take = async (k: string) => { if (k === key) { Object.assign(kv.attach, own); await rawAttach.put(key, JSON.stringify(row())); } };
      Object.assign(kv.attach, {
        put: (async (k, r, o) => { await take(k); return own.put(k, r, o); }) satisfies typeof own.put,
        putBehind: (async (f, k, r, o) => { await take(k); return own.putBehind(f, k, r, o); }) satisfies typeof own.putBehind,
      });
    };
    const d = await put(alice, bytesOf(1_000, 50));
    takeKeyOnce(attachmentKey("team.taken", d));
    const confirmed = await refusal(confirm(alice, "team.taken", d));
    const opened = await refusal(fetchAll(bob, "team.taken", d));
    check("a confirm whose key something else wrote just before its own write is not taken for an attachment already there: it writes its own, and the file opens",
      confirmed === "ok" && opened === "ok", { confirmed, opened });
    takeKeyOnce(attachmentKey("team.taken", d));
    const pinned = await refusal(verbs.pin(s)(ctx(alice, { digest: d, channel: "team.taken" })));
    check("a pin whose attachment changed after the caller was judged by it writes nothing and says to retry",
      /changed underneath the pin; retry/.test(pinned) && (await kv.attach.get(attachmentKey("team.taken", d)))?.operation === "REFUSED", { pinned });
  }
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  await nc?.close().catch(() => {});
  await release();
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
