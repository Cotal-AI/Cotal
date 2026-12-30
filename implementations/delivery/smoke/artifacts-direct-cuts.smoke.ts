/**
 * The direct path under crash cuts and takeover races, through the REAL direct handlers and the REAL
 * direct sweep, against the reference direct store on loopback and a real broker's index buckets. The
 * caller fence, read gate and chat read are stubs: `artifacts-direct` proves them live. A "crash" is a
 * barrier that throws; a "takeover" is the reconciler or a second commit on the same rows.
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
 *    `configId` change refuses;
 *  - a download link ends after 30 s on the store's own clock, also where this computer's clock is wrong, and a
 *    store that does not tell its time keeps its longer links, which the log names;
 *  - two spaces on one store never see or touch each other's keys;
 *  - an attachment row the service did not write gives no link and keeps the object; one of its own made for
 *    an earlier object of the digest gives no link to the object kept now;
 *  - a copy whose kept pointer is gone stays while a value the service did not write stands in a
 *    reservation's place, and goes once that value does.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  ARTIFACT_RESERVATION_TTL_MS, ARTIFACTS_ENDPOINT,
  artifactAttachBucket, artifactPossessBucket, artifactReserveBucket, artifactsClusterArtifacts, EpEnvelopeError, isReachable, principalKey, setupSpaceStreams,
  type ArtifactStoreGuard, type EpServeContext, type SecretStore,
} from "@cotal-ai/core";
import { readDirectMaterialSnapshot, snapshotMaterialReader } from "@cotal-ai/workspace";
import { referenceDirectStore, referenceServer, stopReferenceServers, type ReferenceDirect } from "@cotal-ai/reference-direct-store";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { ArtifactIndex, type AttachmentRow, type Caller } from "../src/artifact-index.js";
import { ArtifactVerbs, DigestLocks } from "../src/artifact-verbs.js";
import type { ChatEntryForConfirm } from "../src/artifact-chat-read.js";
import { DaemonEndpointBinder, type ServeScope } from "../src/endpoint-bind.js";
import { DirectIndex } from "../src/artifact-direct-index.js";
import { DirectCharges } from "../src/artifact-direct-charges.js";
import { DirectObjects } from "../src/artifact-direct-objects.js";
import { directSweep } from "../src/artifact-direct-sweep.js";
import { sweepOnce, UNCONFIRMED_COMMIT_EVENT } from "../src/artifact-sweep.js";
import { currentGeneration, directPutCommit, RECONCILE_AFTER_MS, RECOVERY_WINDOW_MS, type DirectDeps, type DirectHoldPoint } from "../src/artifact-direct.js";
import { attachmentIndexKey, attachmentKey, directGenerationKey, directPointerKey, principalDigestKey } from "../src/artifact-keys.js";
import { pickFreePort } from "./_free-port.js";
import { testIndex, unfenced } from "./_artifact-index.js";
import { bindReference } from "./_reference-bind.js";

const EXPECTED_CELLS = 65;
const { check, finish, passed, failed } = createSuite();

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

// ---- the reference store and the broker ----
const storeRoot = mkdtempSync(join(tmpdir(), "a4-cuts-ref-"));
const settings = { root: storeRoot, port: await pickFreePort() };
const objectServer = await referenceServer(settings);
const spaceToken = (name: string) => createHash("sha256").update(name).digest("hex");
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const sd = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", sd, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, sd);
let nc: NatsConnection | undefined;
const space = "artcuts";
const who = (actor: string, ch: string): Caller => ({ owner: "local", actor, uid: ch.repeat(26) });

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(100); }
  if (!up) throw new Error("broker never came up");
  await setupSpaceStreams({ servers, space });
  nc = await connect({ servers });
  const kv = await testIndex(nc, space, "the reference store");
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
  /** No cell here shares a file with one agent. */
  const noPeer = { liveLifecycle: async () => undefined };
  const verbs = new ArtifactVerbs({
    space, stores: () => ({ index, objects }), locks,
    fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }),
    mayReadChannel: async (c, channel) => { if (revoked.has(`${c.actor}/${channel}`)) throw new EpEnvelopeError("permission-denied", "fetch-chunk: not authorized for that channel", undefined, "not-executed"); },
    readChatEntry: async (seq) => chat.get(seq), ...noPeer,
    direct: () => direct,
    now,
  });
  const binder = new DaemonEndpointBinder({ space, servers: "nats://127.0.0.1:1", tls: false,
    endpoint: { endpoint: ARTIFACTS_ENDPOINT, cluster: artifactsClusterArtifacts(), defs: () => [] }, log: () => {} });
  const live = (binder as unknown as { live: Map<number, number> }).live;
  let generation = 0;
  const scope = (): ServeScope => { binder.leaseRegained(); live.set(++generation, Number.MAX_SAFE_INTEGER / 1000); return { generation, incarnation: (binder as unknown as { incarnation: number }).incarnation, fence: binder.fence }; };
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
  const keys = async (prefix: string) => objectServer.list(prefix).map((o) => o.key);
  const seg = spaceToken(space);
  const alice = who("alice", "a"), bob = who("bob", "b"), carol = who("carol", "c");

  // ---- an upload link used again after commit, while it is still valid ----
  {
    const bytes = randomBytes(4321);
    const b = await begin(alice, bytes);
    const firstPut = await send(b, bytes);
    await commit(alice, b.uploadId);
    const secondPut = await send(b, bytes);
    const stageKeys = objectServer.list(`staging/${seg}/`).filter((o) => o.key.endsWith(b.uploadId));
    check("an upload link used again after its commit, before it expires, is refused (412) and stores nothing: the key stays, without its bytes",
      firstPut === 200 && secondPut === 412 && stageKeys.length === 1 && stageKeys[0]!.size === 0, { firstPut, secondPut, stageKeys });
    // Once the link is spent, the stray pass removes the stage.
    clock += 12 * 60 * 1000;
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

  // ---- what ended uploads leave in the store ----
  {
    const fred = who("fred", "f"), bytes = randomBytes(8765), d = sha(bytes);
    const ids: string[] = [];
    const held = (prefix: string) => objectServer.list(`${prefix}/${seg}/`).filter((o) => ids.some((id) => o.key.endsWith(id))).reduce((n, o) => n + o.size, 0);
    for (let i = 0; i < 6; i++) ids.push((await putAll(fred, bytes)).uploadId);
    check("the same file put and committed six times under one lifecycle leaves the store one copy of it, and no charge",
      held("staging") === 0 && held("objects") === bytes.length && (await pointer(d))?.uploadId === ids[0] && charges.countOf(fred) === 0, { staged: held("staging"), kept: held("objects"), charged: charges.countOf(fred) });

    // The store stops taking the daemon's writes over a stage.
    const empty = ref.empty.bind(ref);
    (ref as unknown as { empty: typeof empty }).empty = () => { throw new Error("the store did not answer"); };
    const declared = (c: DirectCharges) => { const sums = new Map<string, number>(); c.addTo(sums); return sums.get(fred.owner) ?? 0; };
    const before = declared(charges);
    const more = await Promise.all(Array.from({ length: 4 }, () => putAll(fred, bytes)));
    for (const m of more) ids.push(m.uploadId);
    const fifth = await refusal(begin(fred, bytes));
    await dsweep();
    // A daemon that starts now finds them in the index.
    const { attachDirect } = await import("../src/artifact-direct-wire.js");
    const state = { charges: undefined as DirectCharges | undefined, proofFailedFor: undefined, restored: false };
    await attachDirect({ objects, sweepKv: kv }, kv, state, (await dindex.generation()).value);
    objects.bindIndex(dindex);
    const stuck = { staged: held("staging"), charged: charges.countOf(fred), restarted: state.charges!.countOf(fred, "ended"), declared: declared(charges) - before };
    (ref as unknown as { empty: typeof empty }).empty = empty;
    await dsweep();
    const sixth = await refusal(begin(fred, bytes));
    check("ended uploads whose bytes the store still holds stay charged, across a restart too, so a fifth is refused; the sweep that clears them ends that, and they count for no storage limit",
      more.every((m) => (m.receipt as { digest: string }).digest === d) && /4 of them ended ones that the store has yet to clear/.test(fifth)
        && stuck.staged === 4 * bytes.length && stuck.charged === 4 && stuck.restarted === 4 && stuck.declared === 0 && held("staging") === 0 && sixth === "ok", { fifth, stuck, sixth, staged: held("staging") });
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
    clock += 12 * 60 * 1000;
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
  {
    const sender = who("cut_sender", "d");
    for (const point of ["after-copy", "after-intent"] as const) {
      const bytes = randomBytes(1000), digest = sha(bytes);
      const b = await begin(sender, bytes);
      const sent = await send(b, bytes);
      let permitted = true;
      const checkIntent = async () => {
        if (!permitted) throw new EpEnvelopeError("permission-denied", "the current file right does not permit the intent", undefined, "not-executed");
      };
      const cut = arm(point);
      const committing = refusal(directPutCommit(direct, sender, b.uploadId, checkIntent,
        (d, work) => locks.run(d, work), { checkIntent, lease: unfenced.guard }));
      await cut.reached;
      permitted = false;
      const copied = (await keys(`objects/${seg}/`)).filter(k => k.endsWith(b.uploadId));
      if (point === "after-copy") {
        cut.release();
        const answer = await committing;
        const ended = await row(b.uploadId);
        clock = (await row(b.uploadId))!.deadline + RECOVERY_WINDOW_MS + 1;
        await dsweep();
        check("removing the right after the copy prevents the intent and the sweep discards the copy and charge",
          sent === 200 && copied.length === 1 && /permission-denied/.test(answer) && ended?.state === "failed" && (await pointer(digest)) === undefined &&
          (await callerRows(digest, sender)).possession.value === undefined && (await row(b.uploadId))?.state === "failed" &&
          !(await keys(`objects/${seg}/`)).includes(copied[0]!) && charges.countOf(sender) === 0);
      } else {
        const intent = await row(b.uploadId);
        cut.crash();
        await committing;
        clock += RECONCILE_AFTER_MS + 1;
        await dsweep();
        const once = await pointer(digest);
        const receipt = (await row(b.uploadId))?.receipt;
        await dsweep();
        const fetched = await refusal(verbs.fetchBegin(s)(ctx(bob, { digest, channel: "team.r" })));
        check("removing the right after the intent leaves one committed copy and grants no new access",
          sent === 200 && intent?.state === "publishing" && once?.uploadId === b.uploadId && (await pointer(digest))?.epoch === once?.epoch &&
          receipt?.digest === digest && (await keys(`objects/${seg}/`)).filter(k => k.endsWith(b.uploadId)).length === 1 && /not-found/.test(fetched));
      }
    }
  }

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
      if (!raced && k === key) { raced = true; await kv.reserve.put(key, { deadline: clock + ARTIFACT_RESERVATION_TTL_MS, reservationId: "fresh", pointerEpoch: (await pointer(d))!.epoch, publishedSeq: 1e9 }, unfenced); }
      return origDelete(k, o);
    };
    await sweepOnce({ space, objects, kv: sweepKv, locks: new DigestLocks(), fence: () => {}, emit: () => {}, now, direct: async () => ({}) as never });
    (kv.reserve as unknown as { delete: typeof kv.reserve.delete }).delete = origDelete;
    const after = await kv.reserve.get(key);
    check("pass 2 on a direct store deletes a lapsed reservation only at the revision it read; a fresh hold landing in between stays",
      before !== null && raced && after !== null && after.operation === "PUT" && after.json<{ reservationId: string }>().reservationId === "fresh", { raced });
  }

  // ---- generations ----
  {
    const g1 = (await dindex.generation()).value!.generation;
    // An emptied index (a restore): drop every direct row and the generation. The daemon that serves it was
    // started since, so it remembers no marker.
    for (const rows of [kv.possess, kv.reserve, kv.attach]) for (const e of await rows.live()) await rows.delete(e.key, unfenced);
    dindex.known = undefined;
    const oldKeys = await keys(`objects/${seg}/${g1}/`);
    const bytes = randomBytes(16_000);
    await putAll(alice, bytes);
    const g2 = (await dindex.generation()).value!.generation;
    await dsweep();
    const oldAfter = await keys(`objects/${seg}/${g1}/`);
    check("after an emptied index the next upload allocates a new generation, and the old generation's objects are never swept from it",
      g2 !== g1 && oldKeys.length > 0 && oldAfter.length === oldKeys.length, { g1, g2, old: oldKeys.length, after: oldAfter.length });
    // The marker goes away while the daemon serves.
    const kept = randomBytes(18_000), d = sha(kept), late = randomBytes(19_000);
    await putAll(alice, kept);
    await confirm(alice, "team.marker", d);
    const open = await begin(alice, late);
    await send(open, late);
    await kv.possess.delete(directGenerationKey(), unfenced);
    const link = () => verbs.fetchChunk(s)(ctx(bob, { digest: d, channel: "team.marker", offset: 0, accept: ["link"] }));
    const unproved = [
      await refusal(verbs.fetchBegin(s)(ctx(bob, { digest: d, channel: "team.marker" }))), await refusal(link()),
      await refusal(confirm(alice, "team.marker", d)), await refusal(pin(alice, "team.marker", d)), await refusal(commit(alice, open.uploadId)),
    ];
    const untouched = (await kv.possess.get(directGenerationKey()))?.operation;
    check("with its generation marker gone, a direct store serves nothing: fetch, confirm, pin and commit answer unavailable and write no marker",
      unproved.every((r) => /unavailable/.test(r) && /cannot verify right now/.test(r)) && untouched === "DEL", { unproved, untouched });
    const lines: string[] = [];
    await dsweep({ log: (l) => lines.push(l) });
    const back = (await dindex.generation()).value;
    check("the next sweep puts the same marker back and says so; the file opens and the open upload commits",
      back?.generation === g2 && lines.filter((l) => /it is back/.test(l)).length === 1 && await refusal(link()) === "ok" && await refusal(commit(alice, open.uploadId)) === "ok", { back, g2, lines });
    // A configId change refuses.
    const elsewhere = await testIndex(nc, space, "another location");
    const changed = await refusal(currentGeneration({ index: new DirectIndex(elsewhere), objects: objects as DirectDeps["objects"] }, () => {}, true));
    check("a space whose artifacts are in another store refuses with the remedy", /in another store/.test(changed), changed);
  }

  // ---- an attached file whose index row, or kept pointer, is gone ----
  {
    const bytes = randomBytes(18_500), d = sha(bytes);
    const copies = async () => (await keys(`objects/${seg}/`)).filter((k) => k.includes(d.slice(7)));
    const opens = () => refusal(verbs.fetchBegin(s)(ctx(bob, { digest: d, channel: "team.hold" })));
    await putAll(alice, bytes);
    await confirm(alice, "team.hold", d);
    await kv.attach.delete(attachmentIndexKey(d, "team.hold"), unfenced);
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    await dsweep();
    check("on a direct store a channel row whose index row is gone keeps its file, and it opens", (await copies()).length === 1 && await opens() === "ok", { copies: (await copies()).length });
    await kv.possess.delete(directPointerKey(d), unfenced);
    await dsweep();
    const kept = await copies(), closed = await opens();
    await putAll(alice, bytes);
    const again = await refusal(confirm(alice, "team.hold", d));
    await dsweep();
    const now1 = await copies();
    check("with the kept pointer gone too, the copy stays while the channel row does; once the sender has put and confirmed it again, only the new copy is left",
      kept.length === 1 && /artifact expired/.test(closed) && again === "ok" && now1.length === 1 && now1[0] !== kept[0] && await opens() === "ok", { kept, closed, again, now1 });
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
      objectEpoch: (await pointer(d))!.epoch,
    }, () => {});
    cut.crash();
    await dying;
    const mid = (await pointer(d))?.state;
    // Recovery: the next pass resolves the claim before anything is removed.
    const rep = await dsweep();
    const after = await pointer(d);
    const durable = (await keys(`objects/${seg}/`)).filter((k) => k.includes(d.slice(7)));
    check("a removal that crashed after its claim and before its attachment re-check: recovery sees the attachment, hands the pointer back, and removes nothing",
      att !== undefined && mid === "claiming" && after?.state === "kept" && durable.length === 1 && rep.removalsFinished === 0, { mid, after: after?.state, durable: durable.length, rep });
  }

  // ---- a stage whose stored checksum is not full-object is refused at commit ----
  for (const type of ["COMPOSITE", undefined] as const) {
    const bytes = randomBytes(18_000 + (type ? 1 : 2));
    const b = await begin(bob, bytes); await send(b, bytes);
    const orig = ref.head.bind(ref);
    (ref as unknown as { head: typeof orig }).head = (key) => {
      const r = orig(key);
      if (r === "absent" || !key.includes(b.uploadId)) return r;
      const { checksumType: _t, ...rest } = r;
      return type === undefined ? rest : { ...rest, checksumType: type };
    };
    const r = await refusal(commit(bob, b.uploadId));
    (ref as unknown as { head: typeof orig }).head = orig;
    check(`a stage whose checksum type is ${type ?? "missing"} is refused at commit by name, and the upload ends`,
      /did not record a full-object SHA-256/.test(r) && (await row(b.uploadId))?.state === "failed", r);
  }

  // ---- the link expired before the bytes arrived ----
  {
    const bytes = randomBytes(19_000);
    const b = await begin(carol, bytes);
    clock += 12 * 60 * 1000;
    const r = await refusal(commit(carol, b.uploadId));
    check("a commit after the link expired and nothing arrived: refused as expired, and the upload ends", /link expired before the bytes arrived/.test(r) && (await row(b.uploadId))?.state === "failed", r);
  }

  // ---- a large upload that is still on its way after the link expired ----
  {
    // 16 MiB take 64 s at the slowest rate that is waited for.
    const bytes = randomBytes(16 * 1024 * 1024);
    const b = await begin(carol, bytes);
    clock += 12 * 60 * 1000;
    const early = await refusal(commit(carol, b.uploadId));
    const sent = await send(b, bytes);
    const late = await refusal(commit(carol, b.uploadId));
    await dsweep();
    const kept = await keys(`staging/${seg}/`);
    clock += 5_000;
    await dsweep();
    const left = await keys(`staging/${seg}/`);
    check("an upload may land for as long as its bytes take after the link expired: a commit before that says it has not arrived, a commit after it lands is done, and the stage stays until then",
      /has not arrived at the store/.test(early) && sent === 200 && late === "ok" && kept.some((k) => k.endsWith(b.uploadId)) && !left.some((k) => k.endsWith(b.uploadId)), { early, sent, late });
  }

  // ---- a large upload that never comes ----
  {
    const size = 1024 * 1024 * 1024, sendMs = 4096_000, dora = who("dora", "d");
    const declared = () => { const sums = new Map<string, number>(); charges.addTo(sums); return sums.get(dora.owner) ?? 0; };
    const before = declared();
    const b = await verbs.putBegin(s)(ctx(dora, { name: "f.bin", mediaType: "x/y", size, digest: sha(randomBytes(8)), accept: ["link"] })) as { uploadId: string };
    const counted: number[] = [];
    // Its hold ends after an hour and the time its bytes take; the sweep ends it an hour later.
    for (const ms of [60_000, 60 * 60_000 + sendMs, 60 * 60_000 - 120_000, 120_000]) { clock += ms; await dsweep(); counted.push(declared() - before); }
    check("an upload that never comes counts against the storage limit until the sweep ends it, an hour after its hold",
      JSON.stringify(counted) === JSON.stringify([size, size, size, 0]) && (await row(b.uploadId))?.state === "failed" && charges.countOf(dora) === 0, { counted });
  }

  // ---- an upload that is committed while a sweep runs, and one whose second copy stays past the receipt window ----
  {
    const gina = who("gina", "g"), bytes = randomBytes(9876), store = ref as unknown as { at: typeof ref.at; empty: typeof ref.empty; remove: typeof ref.remove };
    const real = { at: ref.at.bind(ref), empty: ref.empty.bind(ref), remove: ref.remove.bind(ref) };
    const refuse = () => { throw new Error("the store did not answer"); };
    const late = await begin(gina, bytes);
    store.at = (g) => { const at = real.at(g); return { ...at, inventory: async () => {
      const before = await at.inventory();
      store.at = real.at; store.empty = refuse;
      await send(late, bytes); await commit(gina, late.uploadId);
      return before;
    } }; };
    await dsweep();
    const during = { ended: charges.countOf(gina, "ended"), row: await row(late.uploadId) };
    store.empty = real.empty;
    await dsweep();
    check("an upload committed after a sweep listed the store stays charged when the store does not let its bytes go, and the next sweep ends that",
      during.ended === 1 && during.row?.state === "committed" && during.row.left === true && charges.countOf(gina) === 0 && (await row(late.uploadId))?.left === undefined, { during, after: charges.countOf(gina) });

    store.remove = refuse;
    const copy = await putAll(gina, bytes);
    clock += 8 * 24 * 60 * 60 * 1000;
    const sweep = await refusal(dsweep());
    const copies = () => objectServer.list(`objects/${seg}/`).filter((o) => o.key.endsWith(copy.uploadId)).length;
    const stuck = { sweep, copies: copies(), row: await row(copy.uploadId), ended: charges.countOf(gina, "ended") };
    store.remove = real.remove;
    await dsweep();
    const cleared = { copies: copies(), row: await row(copy.uploadId), ended: charges.countOf(gina) };
    await dsweep();
    check("the row of an upload whose second copy the store keeps outlives the receipt window, and goes after the copy went",
      stuck.copies === 1 && stuck.row?.left === true && stuck.ended === 1 && cleared.copies === 0 && cleared.row !== undefined && cleared.row.left === undefined && cleared.ended === 0
        && (await row(copy.uploadId)) === undefined, { stuck, cleared });

    // Another writer moves the row while its bytes go, so the clearing is not recorded.
    store.empty = (key, guard) => { store.empty = real.empty; real.empty(key, guard); return moved(); };
    let moving = "";
    const moved = async () => { const r = await dindex.upload(moving); await dindex.writeUpload(moving, r, r.value!, () => {}, "the same row again"); };
    const raced = await begin(gina, bytes);
    moving = raced.uploadId;
    await send(raced, bytes); await commit(gina, raced.uploadId);
    const unrecorded = { left: (await row(raced.uploadId))?.left, ended: charges.countOf(gina, "ended") };
    await dsweep();
    check("an upload whose row moved while it was cleared stays charged until a sweep records that its bytes are gone",
      unrecorded.left === true && unrecorded.ended === 1 && (await row(raced.uploadId))?.left === undefined && charges.countOf(gina) === 0, { unrecorded, after: charges.countOf(gina) });

    // The pointer that would say which copy is the kept one is not the service's own.
    store.remove = refuse;
    const second = await putAll(gina, bytes), pointerKey = directPointerKey(sha(bytes));
    store.remove = real.remove;
    const own = (await kv.possess.get(pointerKey))!.json<object>();
    await (await new Kvm(nc).open(artifactPossessBucket(space))).put(pointerKey, JSON.stringify(own));
    await dsweep();
    const kept = () => objectServer.list(`objects/${seg}/`).filter((o) => o.key.endsWith(second.uploadId)).length;
    const unsure = { copies: kept(), left: (await row(second.uploadId))?.left, ended: charges.countOf(gina, "ended") };
    await kv.possess.put(pointerKey, own, unfenced);
    await dsweep();
    check("while the pointer cannot say which copy is kept, a second copy stays and its upload stays charged; both end once it can",
      unsure.copies === 1 && unsure.left === true && unsure.ended === 1 && kept() === 0 && (await row(second.uploadId))?.left === undefined && charges.countOf(gina) === 0,
      { unsure, copies: kept(), after: charges.countOf(gina) });
  }

  // ---- a link that ends later than its row says ----
  {
    const ivan = who("ivan", "i"), bytes = randomBytes(2345), store = ref as unknown as { at: typeof ref.at }, real = ref.at.bind(ref);
    const signed = await begin(ivan, bytes), named = (await row(signed.uploadId))!.linkExpiresAt;
    const shifted = (ms: number) => { store.at = (g) => { const at = real(g); return { ...at, uploadLink: async (...a) => {
      const link = await at.uploadLink(...a);
      return { ...link, expiresAt: new Date(clock + 300_000 + ms).toISOString() };
    } }; }; };
    shifted(59_000);
    const slow = await refusal(begin(ivan, bytes));
    shifted(61_000);
    const late = await refusal(begin(ivan, bytes));
    store.at = real;
    check("a row never says that its link ends before it does: a link that ends later than the row allows for is not handed out, and its upload keeps no place",
      named >= Date.parse((signed as unknown as { upload: { expiresAt: string } }).upload.expiresAt) && slow === "ok" && /could not sign an upload link/.test(late) && charges.countOf(ivan) === 2, { named, slow, late, charged: charges.countOf(ivan) });
  }

  // ---- a store that takes the bytes and then never answers while the uploads are cleared ----
  {
    const jana = who("jana", "j"), store = ref as unknown as { empty: typeof ref.empty }, real = ref.empty.bind(ref);
    let asked = 0;
    store.empty = () => { asked++; return new Promise<void>(() => {}) as unknown as void; };
    const files = [randomBytes(1111), randomBytes(2222)], started = Date.now();
    const puts = await Promise.all(files.map((bytes) => putAll(jana, bytes)));
    const replied = Date.now() - started, before = asked;
    const never = await begin(jana, randomBytes(3333));
    clock += 3 * 60 * 60 * 1000;
    // Emptying is not asked for once the link is spent, so the rows are kept young for this sweep.
    for (const p of puts) { const r = await dindex.upload(p.uploadId); await dindex.writeUpload(p.uploadId, r, { ...r.value!, linkExpiresAt: clock }, () => {}, "a younger link"); }
    const from = Date.now();
    await dsweep();
    const swept = { ms: Date.now() - from, asked: asked - before, never: (await row(never.uploadId))?.state, charged: charges.countOf(jana, "ended") };
    store.empty = real;
    await dsweep();
    check("a store that never answers holds up a commit's reply and a sweep for seconds: the sweep asks twice and goes on, and the uploads stay charged until it answers",
      puts.every((p, i) => (p.receipt as { digest: string }).digest === sha(files[i]!)) && replied < 9_000 && swept.ms < 14_000 && swept.asked === 2 && swept.never === "failed" && swept.charged >= 2 && charges.countOf(jana) === 0,
      { replied, swept, after: charges.countOf(jana) });
  }

  // ---- removals that never answer, or are refused, sweep after sweep, beside ones that work ----
  {
    const kate = who("kate", "k"), store = ref as unknown as { empty: typeof ref.empty; remove: typeof ref.remove }, real = { empty: ref.empty.bind(ref), remove: ref.remove.bind(ref) };
    const bytes = randomBytes(4444), d = sha(bytes), unheld = [randomBytes(555), randomBytes(666)];
    await putAll(kate, bytes); await confirm(kate, "team.kate", d);
    const [silent, refused] = [await putAll(kate, unheld[0]!), await putAll(kate, unheld[1]!)];
    const refuse = () => { throw new Error("the store did not answer"); };
    store.empty = store.remove = refuse;
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push((await putAll(kate, bytes)).uploadId);
    // Their links are spent and nothing holds the other two files any more.
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    store.empty = real.empty;
    const never = (key: string) => key.endsWith(silent.uploadId) || (key.startsWith("staging/") && key.endsWith(ids[0]!)) || (key.startsWith("objects/") && key.endsWith(ids[1]!));
    let asked: string[] = [];
    store.remove = (key, guard) => {
      if (never(key)) { asked.push(key); return new Promise<void>(() => {}) as unknown as void; }
      if (key.startsWith("objects/") && key.endsWith(refused.uploadId)) refuse();
      real.remove(key, guard);
    };
    const states = async () => Promise.all(ids.map(async (id) => (await row(id))?.left === true));
    const copies = () => ids.map((id) => objectServer.list(`objects/${seg}/`).filter((o) => o.key.endsWith(id)).length);
    const log: string[] = [];
    const pass = async () => {
      asked = [];
      const from = Date.now(), report = await dsweep({ log: (l) => log.push(l) }).then(() => "ok", (e: Error) => e.message);
      return { report, ms: Date.now() - from, asked: asked.length, twice: asked.length - new Set(asked).size, left: await states(), copies: copies(), charged: charges.countOf(kate, "ended") };
    };
    const one = await pass(), two = await pass();
    const pointers = async () => Promise.all(unheld.map(async (b) => (await pointer(sha(b)))?.state));
    const during = await pointers(), fits = await refusal(begin(kate, bytes));
    store.remove = real.remove;
    const three = await pass();
    check("removals that never answer cost a sweep seconds and are asked for once in it; the next sweep clears the others, a second copy goes although its upload's stage does not, and a refused removal ends no sweep",
      one.report === "ok" && two.report === "ok" && one.ms < 25_000 && two.ms < 25_000 && one.asked >= 3 && one.twice === 0 && two.twice === 0 && one.charged === 4 && JSON.stringify(one.copies) === "[0,1,1,1]" && JSON.stringify(two.copies) === "[0,1,0,0]"
        && JSON.stringify(two.left) === "[true,true,false,false]" && two.charged === 2 && fits === "ok" && JSON.stringify(during) === '["deleting","deleting"]' && log.some((l) => /refused to remove a file that nothing holds/.test(l))
        && three.left.every((l) => !l) && three.charged === 0 && (await pointers()).every((p) => p === undefined) && (await pointer(d))?.state === "kept",
      { one, two, three, during, after: await pointers(), fits, log });
  }

  // ---- a store that throws before it makes a request ----
  {
    const mona = who("mona", "m"), store = ref as unknown as { at: typeof ref.at; empty: typeof ref.empty; remove: typeof ref.remove };
    const real = { at: ref.at.bind(ref), empty: ref.empty.bind(ref), remove: ref.remove.bind(ref) };
    const bytes = randomBytes(3131), d = sha(bytes), unheld = randomBytes(1313);
    await putAll(mona, bytes); await confirm(mona, "team.mona", d);
    const dropped = await putAll(mona, unheld);
    store.empty = store.remove = () => { throw new Error("the store did not answer"); };
    const second = await putAll(mona, bytes);
    store.empty = real.empty; store.remove = real.remove;
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    const unconfigured = (): never => { throw new Error("the store is not configured"); };
    store.at = (g) => { const at = real.at(g); return { ...at, removeStaged: unconfigured, removeDurable: (digest, id, guard) => (id === dropped.uploadId ? unconfigured() : at.removeDurable(digest, id, guard)) }; };
    const copies = () => objectServer.list(`objects/${seg}/`).filter((o) => o.key.endsWith(second.uploadId)).length;
    const log: string[] = [], had = copies();
    const one = await dsweep({ log: (l) => log.push(l) }).then(() => "ok", (e: Error) => e.message);
    const during = { copies: copies(), left: (await row(second.uploadId))?.left, dropped: (await pointer(sha(unheld)))?.state, charged: charges.countOf(mona, "ended") };
    store.at = real.at;
    await dsweep();
    check("a removal that throws before it makes a request counts as refused: the sweep goes on, and a second copy goes although its upload's stage does not",
      one === "ok" && had === 1 && during.copies === 0 && during.left === true && during.dropped === "deleting" && during.charged === 1 && log.some((l) => /refused to remove a file that nothing holds \(the store is not configured\)/.test(l))
        && (await row(second.uploadId))?.left === undefined && (await pointer(sha(unheld))) === undefined && charges.countOf(mona) === 0 && (await pointer(d))?.state === "kept",
      { one, had, during, log, after: charges.countOf(mona) });
  }

  // ---- a commit that the store keeps waiting, while the sweep runs beside it with the daemon's own lock ----
  {
    const nora = who("nora", "n"), store = ref as unknown as { at: typeof ref.at; empty: typeof ref.empty; remove: typeof ref.remove };
    const real = { at: ref.at.bind(ref), empty: ref.empty.bind(ref), remove: ref.remove.bind(ref) };
    const bytes = randomBytes(5151), d = sha(bytes), other = randomBytes(1515);
    await putAll(nora, bytes); await confirm(nora, "team.nora", d);
    store.empty = store.remove = () => { throw new Error("the store did not answer"); };
    const [ended, free] = [await putAll(nora, bytes), await putAll(nora, other)];
    store.empty = real.empty; store.remove = real.remove;
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    const waiting = await begin(nora, bytes); await send(waiting, bytes);
    let answer!: () => void, reached!: () => void;
    const answered = new Promise<void>((r) => { answer = r; }), asked = new Promise<void>((r) => { reached = r; });
    store.at = (g) => { const at = real.at(g); return { ...at, staged: async (id) => { if (id === waiting.uploadId) { reached(); await answered; } return at.staged(id); } }; };
    const committing = commit(nora, waiting.uploadId);
    await asked;
    const from = Date.now();
    const outcome = await Promise.race([
      sweepOnce({ space, objects, kv: sweepKv, locks, fence: () => {}, emit: () => {}, now, direct: (_now, given) => dsweep({ locks: given }) }).then(() => "ok", (e: Error) => e.message),
      new Promise<string>((r) => setTimeout(() => r("the sweep still waits"), 20_000)),
    ]);
    const during = { outcome, ms: Date.now() - from, ended: (await row(ended.uploadId))?.left, free: (await row(free.uploadId))?.left, other: await pointer(sha(other)) };
    answer();
    const receipt = await committing as { digest: string };
    store.at = real.at;
    await dsweep({ locks });
    check("a commit that the store keeps waiting holds up its own file only: the sweep passes that file by and does the rest, and a sweep after the commit clears it",
      outcome === "ok" && during.ended === true && during.free === undefined && during.other === undefined && receipt.digest === d && (await row(ended.uploadId))?.left === undefined
        && (await pointer(d))?.state === "kept" && charges.countOf(nora) === 0, { during, receipt, after: charges.countOf(nora) });
  }

  // ---- a request that holds a digest only while a sweep looks for lapsed reservations ----
  {
    const omar = who("omar", "o"), bytes = randomBytes(2718), d = sha(bytes);
    await putAll(omar, bytes);
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    const events: string[] = [];
    const sweep = (locks: DigestLocks, before = async () => {}) => sweepOnce({ space, objects, kv: sweepKv, locks, fence: () => {}, emit: (e) => { if (e.digest === d) events.push(e.event); }, now,
      direct: async (_now, given) => { await before(); return dsweep({ locks: given }); } });
    const locks = new DigestLocks();
    let release!: () => void;
    const held = locks.run(d, () => new Promise<void>((r) => { release = r; }));
    await sweep(locks, async () => { release(); await held; });
    const rows = await callerRows(d, omar);
    const passedBy = { events: [...events], state: (await pointer(d))?.state, reservation: rows.reservation.value !== undefined, possession: rows.possession.value !== undefined };
    await sweep(locks);
    check("a request that holds a file only while a sweep looks for lapsed reservations costs no audit event: that sweep leaves the file and its rows, and the next gives the event once and removes them",
      passedBy.events.length === 0 && passedBy.state === "kept" && passedBy.reservation && passedBy.possession
        && JSON.stringify(events) === JSON.stringify([UNCONFIRMED_COMMIT_EVENT]) && (await pointer(d)) === undefined, { passedBy, events, after: (await pointer(d))?.state });
  }

  // ---- spent stage keys and stray copies whose removals fail, while new ones keep coming ----
  {
    const lena = who("lena", "l"), store = ref as unknown as { remove: typeof ref.remove }, real = ref.remove.bind(ref);
    const spent = async (n: number) => { const ids: string[] = []; for (let i = 0; i < n; i++) ids.push((await putAll(lena, randomBytes(700 + i))).uploadId); clock += 20 * 60 * 1000; return ids; };
    const silent = new Set<string>(), refused = new Set<string>();
    store.remove = (key, guard) => {
      const id = key.split("/").at(-1)!;
      if (silent.has(id)) return new Promise<void>(() => {}) as unknown as void;
      if (refused.has(id)) throw new Error("the store refused");
      real(key, guard);
    };
    const left = (ids: string[]) => ids.filter((id) => objectServer.list(`staging/${seg}/`).some((o) => o.key.endsWith(id))).length;
    const old = await spent(5);
    silent.add(old[0]!); silent.add(old[1]!); refused.add(old[2]!);
    await dsweep();
    await dsweep();
    const kept = [left(old.slice(0, 2)), left(old.slice(2, 3)), left(old.slice(3))];
    // The first one would go now, but two new ones do not answer either.
    const fresh = await spent(2);
    silent.delete(old[0]!); for (const id of fresh) silent.add(id);
    await dsweep();
    const turn = [left(old.slice(0, 1)), left(old.slice(1, 2)), left(fresh)];
    // One request a line: the refused one uses up its own turn, and no turn of a stray copy.
    silent.clear();
    const generation = (await dindex.generation()).value!.generation, stray = `objects/${seg}/${generation}/${"ab".repeat(32)}/${"c".repeat(32)}`;
    ref.server.write(stray, randomBytes(10), {});
    await dsweep({ strayBatch: 1 });
    const copyGone = (await keys(stray)).length === 0;
    for (let i = 0; i < 3; i++) await dsweep({ strayBatch: 1 });
    const last = [left(old.slice(2, 3)), left([...old.slice(0, 2), ...old.slice(3), ...fresh])];
    store.remove = real;
    await dsweep();
    check("spent stage keys whose removals fail keep neither the others nor an old one from their turn, also while new ones fail, and use up no turn of a stray copy",
      JSON.stringify(kept) === "[2,1,0]" && JSON.stringify(turn) === "[0,1,2]" && copyGone && JSON.stringify(last) === "[1,0]" && left([...old, ...fresh]) === 0, { kept, turn, copyGone, last, end: left([...old, ...fresh]) });
  }

  // ---- an upload so large that a request on its link can land after the receipt window ----
  {
    const hugo = who("hugo", "h"), bytes = randomBytes(3456), day = 24 * 60 * 60 * 1000;
    const b = await putAll(hugo, bytes);
    const r = await dindex.upload(b.uploadId);
    // 200 GiB at 256 KiB a second is nine and a half days.
    await dindex.writeUpload(b.uploadId, r, { ...r.value!, size: 200 * 1024 ** 3 }, () => {}, "a larger upload");
    const stage = () => objectServer.list(`staging/${seg}/`).filter((o) => o.key.endsWith(b.uploadId)).map((o) => o.size);
    clock += 8 * day;
    await dsweep(); await dsweep();
    const early = { row: (await row(b.uploadId))?.state, stage: stage(), charged: charges.countOf(hugo), again: await send(b, bytes),
      receipt: await commit(hugo, b.uploadId).then((o) => (o as { digest: string }).digest, (e: Error) => e.message) };
    clock += 2 * day;
    await dsweep(); await dsweep();
    check("the row of an ended upload and its stage's empty key stay past the receipt window while a request on its link can still land, uncharged, a retried commit gets its receipt, and both go after that",
      early.row === "committed" && JSON.stringify(early.stage) === "[0]" && early.charged === 0 && early.again === 412 && early.receipt === sha(bytes) && (await row(b.uploadId)) === undefined && stage().length === 0,
      { early, row: await row(b.uploadId), stage: stage() });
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

  // ---- how long a download link lasts ----
  {
    const bytes = randomBytes(30_000), d = sha(bytes), { faults } = objectServer;
    await putAll(alice, bytes);
    await confirm(alice, "team.short", d);
    type Range = { link: { url: string; headers: Record<string, string>; expiresAt: string } };
    const linkOf = async () => (await verbs.fetchChunk(s)(ctx(bob, { digest: d, channel: "team.short", offset: 0, accept: ["link"] })) as unknown as Range).link;
    const get = async (link: Range["link"]) => { const r = await fetch(link.url, { headers: link.headers }); return { status: r.status, whole: sha(new Uint8Array(await r.arrayBuffer())) === d }; };
    /** How long the store will take the link from now, in seconds. */
    const lasts = (link: Range["link"]) => (Date.parse(link.expiresAt) - objectServer.now()) / 1000;
    const short = (n: number) => n > 20 && n <= 30;
    const link = await linkOf(), atFirst = await get(link), left = lasts(link);
    faults.clockAheadMs = 31_000;
    const later = await get(link);
    faults.clockAheadMs = 0;
    check("a download link reads the file, and starts nothing 31 seconds later", short(left) && atFirst.whole && later.status === 403 && !later.whole, { left, atFirst, later });

    const wrong: { ahead: number; left: number; status: number; whole: boolean }[] = [];
    for (const ahead of [120_000, -120_000]) {
      faults.clockAheadMs = ahead;
      const l = await linkOf();
      wrong.push({ ahead, left: lasts(l), ...await get(l) });
    }
    faults.clockAheadMs = 0;
    check("where this computer's clock is two minutes behind the store's, or ahead of it, a download link lasts as long and reads the file",
      wrong.every((w) => short(w.left) && w.status === 206 && w.whole), { wrong });

    const { directInstalled } = await import("../src/artifact-direct-wire.js");
    const state = { charges, proofFailedFor: undefined, restored: true }, lines: string[] = [];
    const install = () => directInstalled({ objects, sweepKv: kv, directIndex: dindex }, state, (l: string) => { lines.push(l); });
    install();
    const quiet = lines.length;
    Object.defineProperty(ref, "now", { value: undefined, configurable: true });
    install();
    install();
    const long = await linkOf(), longLeft = lasts(long), longGet = await get(long);
    Reflect.deleteProperty(ref, "now");
    check("a store that does not tell its time still opens the file, its links last as long as it is set to, and the log says so once",
      quiet === 0 && lines.length === 1 && /can't end a download link after 30 s, so one works for up to 300 s/.test(lines[0]!) && longGet.whole && longLeft > 60, { quiet, lines, longLeft, longGet });
  }

  // ---- the daily proof: a failure stops new links, and a passing proof clears it ----
  {
    const { directSweepFor } = await import("../src/artifact-direct-wire.js");
    const { proofFailedOf } = await import("../src/artifacts-endpoint.js");
    const state = { charges, proofFailedFor: undefined as string | undefined, restored: true };
    const setLike = { objects, sweepKv: kv, directIndex: dindex };
    const origProve = ref.prove.bind(ref);
    (ref as unknown as { prove: typeof origProve }).prove = async () => { throw new Error("the store refused"); };
    const hook = directSweepFor(setLike, state, () => {}, () => {});
    await hook.direct!(clock, new DigestLocks(), undefined);
    await hook.direct!(clock + 25 * 60 * 60 * 1000, new DigestLocks(), undefined);
    const failedNow = state.proofFailedFor === ref.configId;
    // What serveState reports for this bound set, through the function it uses.
    const reportedFailed = proofFailedOf(referenceDirectStore, objects, state);
    (ref as unknown as { prove: typeof origProve }).prove = origProve;
    await hook.direct!(clock + 25 * 60 * 60 * 1000 + 5 * 60 * 1000, new DigestLocks(), undefined);
    const reportedCleared = proofFailedOf(referenceDirectStore, objects, state);
    check("a failed daily proof refuses new links for that store, and serveState reports proofFailed true; the next passing proof clears both",
      failedNow && state.proofFailedFor === undefined && reportedFailed.proofFailed === true && reportedCleared.proofFailed === false,
      { failedNow, after: state.proofFailedFor, reportedFailed, reportedCleared });
  }

  {
    // The proof fails while the upload waits for the storage limit.
    let proofFailed = false, fails = true;
    const waiting = new ArtifactVerbs({ space, stores: () => ({ index, objects }), locks, fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }),
      mayReadChannel: async () => {}, readChatEntry: async () => undefined, ...noPeer, direct: () => ({ ...direct, proofFailed: () => proofFailed }), now,
      admit: async (_c, _d, _size, begin) => { proofFailed = fails; return begin(); } });
    const one = () => { const bytes = randomBytes(900); return refusal(waiting.putBegin(s)(ctx(carol, { name: "f.bin", mediaType: "x/y", size: bytes.byteLength, digest: sha(bytes), accept: ["link"] }))); };
    const refused = await one();
    fails = false;
    check("an upload that waits for the storage limit while the daily proof fails gets no link; once the proof passes it does", /unavailable/.test(refused) && refused !== "ok" && await one() === "ok", { refused });
  }

  // ---- two spaces on one store ----
  {
    const other = new MemoryStore();
    const otherSpace = "artcuts-two";
    await bindReference(other, otherSpace, settings);
    const two = referenceDirectStore.open(otherSpace, { material: snapshotMaterialReader(await readDirectMaterialSnapshot(other, otherSpace, referenceDirectStore)) });
    await two.prove();
    const twoDirect = two.direct as ReferenceDirect;
    const g = "abcdef0123456789";
    const at2 = twoDirect.at(g);
    const inv = await at2.inventory();
    const someKey = (await keys(`objects/${seg}/`))[0]!;
    const parts = someKey.split("/");
    await at2.removeDurable(`sha256:${parts[3]}`, parts[4]!, () => {}).catch(() => {});
    const otherSeg = spaceToken(otherSpace);
    check("two spaces on one store: one space's inventory sees nothing of the other, and its removal of the same digest and upload id leaves the other's object",
      inv.staged.length === 0 && inv.durable.length === 0 && (await keys(someKey)).length === 1 && otherSeg !== seg, { someKey });
  }

  // ---- a held object delete from an old holder lands after a new commit of the same bytes ----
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

  // ---- an attachment row the service did not write, and one of its own for an object no longer kept ----
  {
    const bytes = randomBytes(22_000);
    const d = sha(bytes);
    await putAll(alice, bytes);
    await confirm(alice, "team.auth", d);
    const link = () => refusal(verbs.fetchChunk(s)(ctx(bob, { digest: d, channel: "team.auth", offset: 0, accept: ["link"] })));
    const before = await link();
    const key = attachmentKey("team.auth", d);
    const own = (await kv.attach.get(key))!.json<AttachmentRow>();
    await (await new Kvm(nc).open(artifactAttachBucket(space))).put(key, JSON.stringify(own));
    const forged = await link();
    clock += ARTIFACT_RESERVATION_TTL_MS + 60_000;
    await pass2(); await dsweep();
    const kept = (await pointer(d))?.state;
    check("on a direct store, the same attachment row without the service's tag gives no link, and the object it names stays",
      before === "ok" && forged !== "ok" && kept === "kept", { before, forged, kept });
    await kv.attach.put(key, { ...own, objectEpoch: "an-earlier-object" }, unfenced);
    const earlier = await link();
    await dsweep();
    check("an attachment row made for an earlier object of the same digest gives no link to the one kept now, and does not hold it",
      earlier !== "ok" && (await pointer(d)) === undefined, { earlier, pointer: (await pointer(d))?.state });
  }

  // ---- a copy whose kept pointer is gone, with a value the service did not write in a reservation's place ----
  {
    const bytes = randomBytes(22_500), d = sha(bytes), key = principalDigestKey(d, alice);
    const copies = async () => (await keys(`objects/${seg}/`)).filter((k) => k.includes(d.slice(7))).length;
    await putAll(alice, bytes);
    const own = (await kv.reserve.get(key))!.json<object>();
    await (await new Kvm(nc).open(artifactReserveBucket(space))).put(key, JSON.stringify(own));
    await kv.possess.delete(directPointerKey(d), unfenced);
    await dsweep();
    const kept = await copies();
    await kv.reserve.delete(key, unfenced);
    await dsweep();
    check("a copy whose kept pointer is gone stays while a value the service did not write stands in a reservation's place, and goes once that value does",
      kept === 1 && await copies() === 0, { kept, after: await copies() });
  }

  {
    const bytes = randomBytes(1024);
    const staging = await begin(alice, bytes);
    const sent = await send(staging, bytes);
    if (sent !== 200) throw new Error(`direct guard fixture upload returned ${sent}`);
    const ending = await begin(alice, bytes);
    if (await send(ending, bytes) !== 200) throw new Error("direct race fixture did not stage its file");
    const guards: string[] = [];
    let promised = 0, wrote = false, authorized = false, cleanupAuthorized = true;
    const lease = () => { wrote = true; };
    const callerGate = () => Promise.resolve().then(() => { authorized = true; });
    const guard = () => wrote ? lease() : callerGate().then(lease);
    const inspect = (name: string, storeGuard: ArtifactStoreGuard): ArtifactStoreGuard => step => {
      guards.push(name);
      const result = (storeGuard as (what: string) => void | Promise<void>)(step);
      if (result !== undefined) promised++;
      return result;
    };
    const at = ref.at.bind(ref);
    const readUpload = dindex.upload.bind(dindex);
    const originalClock = clock;
    const commitWithGuard = (id: string) => directPutCommit(direct, alice, id, guard, (digest, work) => locks.run(digest, work),
      { checkIntent: callerGate, lease });
    ref.at = generation => {
      const store = at(generation);
      return { ...store,
        copy: (id, digest, etag, g) => store.copy(id, digest, etag, inspect("copy", g)),
        emptyStaged: (id, g) => { cleanupAuthorized &&= authorized; return store.emptyStaged(id, inspect("empty", g)); },
        removeStaged: (id, g) => { cleanupAuthorized &&= authorized; return store.removeStaged(id, inspect("remove staged", g)); },
        removeDurable: (digest, id, g) => store.removeDurable(digest, id, inspect("remove durable", g)),
      };
    };
    try {
      const receipt = await commitWithGuard(staging.uploadId);
      check("live direct file commit gives the reference store only synchronous guards", receipt.digest === sha(bytes) &&
        guards.includes("copy") && guards.includes("empty") && promised === 0, { guards, promised });

      guards.length = 0;
      promised = 0;
      wrote = false;
      authorized = false;
      cleanupAuthorized = true;
      const before = await readUpload(ending.uploadId);
      if (!before.value) throw new Error("direct race fixture lost its upload row");
      clock = before.value.deadline + 1;
      let reads = 0, ended = false;
      dindex.upload = async id => {
        const read = await readUpload(id);
        if (id !== ending.uploadId || ++reads !== 2 || read.value?.state !== "open") return read;
        ended = (await dindex.writeUpload(id, read, { ...read.value, state: "failed", endedAt: clock, left: true }, () => {},
          "another daemon ending the upload")) !== undefined;
        return read;
      };
      const refusalText = await refusal(commitWithGuard(ending.uploadId));
      const after = await readUpload(ending.uploadId);
      check("a direct upload ended by another daemon before failRow reads it uses only a synchronous cleanup guard",
        ended && /failed-precondition/.test(refusalText) && after.value?.state === "failed" && after.value.left === undefined &&
        guards.some(name => name === "empty" || name === "remove staged") && promised === 0 && cleanupAuthorized,
        { ended, reads, refusalText, guards, promised, cleanupAuthorized, left: after.value?.left });
    } finally { ref.at = at; dindex.upload = readUpload; clock = originalClock; }
  }
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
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
