/**
 * The artifact index's row tags (`artifact-index-rows.ts`) against a real nats-server: which stored values
 * the service takes as its own rows, and how it writes them.
 *
 *  - A row reads back; a value written by anything else on the same key is refused, whether it has no tag,
 *    a tag under another key, or a real tag moved from another key, bucket, space, store or position or
 *    from a stream made before this one, or with one field changed. A refused value yields no row.
 *  - The same bytes published again are refused (a replay), also after the key was deleted.
 *  - A write names the next position of the stream. With another writer on the stream it reads the end
 *    again and lands; with the key moved it fails with the broker's own CAS error, and nothing is stored.
 *  - Many writes at once, on two connections of one service and from two services, all land with tags that
 *    hold.
 *  - A guard that throws stops the write, a retry's included.
 *  - A stream deleted and made again under a running service takes no write from it.
 *  - A deletion marker goes by itself, in a new bucket and in one from before, and no row goes with it.
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import { artifactAttachBucket, artifactPossessBucket, artifactReserveBucket, isCasLoss, isReachable, setupSpaceStreams, type ArtifactStoreSpace } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { IndexSeal, IndexTails, openIndex, type IndexBucket, type IndexRows, type IndexStream } from "../src/artifact-index-rows.js";
import { startSweeps } from "../src/artifact-sweep.js";
import { DigestLocks } from "../src/artifact-verbs.js";
import { TEST_INDEX_KEY, afterWriteOf, testIndex, unfenced } from "./_artifact-index.js";
import { pickFreePort } from "./_free-port.js";

const EXPECTED_CELLS = 30;
const DAY = 24 * 60 * 60 * 1000;
const { check, finish, passed, failed } = createSuite();
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const sd = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-sd", sd, "-p", String(port), "-a", "127.0.0.1"], { stdio: "ignore" });
const release = teardownOnSignal(broker, sd);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const space = "idxrows", otherSpace = "idxrowsother", STORE = "jetstream";
const conns: NatsConnection[] = [];

/** What a read of `key` gives: the operation, and the row or the refusal to give one. */
const read = async (rows: IndexRows, key: string) => {
  const e = await rows.get(key);
  let row: unknown;
  try { row = e?.json(); } catch { row = "no row"; }
  return { operation: e?.operation, row, scanned: (await rows.live()).some((l) => l.key === key) };
};
const refused = (r: { operation?: string; row: unknown; scanned: boolean }) => r.operation === "REFUSED" && r.row === "no row" && !r.scanned;

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(100); }
  if (!up) throw new Error("broker never came up");
  await setupSpaceStreams({ servers, space });
  await setupSpaceStreams({ servers, space: otherSpace });
  const nc = await connect({ servers });
  conns.push(nc);
  const kvm = new Kvm(nc), jsm = await jetstreamManager(nc);
  const names: Record<IndexBucket, string> = { attach: artifactAttachBucket(space), possess: artifactPossessBucket(space), reserve: artifactReserveBucket(space) };
  // The buckets as anything else on the mesh reaches them.
  const raw: Record<IndexBucket, KV> = {
    attach: await kvm.open(names.attach), possess: await kvm.open(names.possess), reserve: await kvm.open(names.reserve),
  };
  const stream = async (bucket: IndexBucket): Promise<IndexStream> => ({ bucket, made: (await jsm.streams.info(`KV_${names[bucket]}`)).created });
  const at = { attach: await stream("attach"), possess: await stream("possess"), reserve: await stream("reserve") };
  const kv = await testIndex(nc, space, STORE);
  const row = { state: "attached", name: "f", size: 3, pinned: false };
  /** The position the next message of a bucket lands at. */
  const next = async (bucket: IndexBucket) => (await jsm.streams.info(`KV_${names[bucket]}`)).state.last_seq + 1;

  // ---- a row of the service's own ----
  const wrote = await kv.attach.put("team.a", row, unfenced);
  const own = await kv.attach.get("team.a");
  check("a row reads back as it was written, without its tag, at the revision the write returned",
    own?.operation === "PUT" && own.revision === wrote && JSON.stringify(own.json()) === JSON.stringify(row), own);

  // ---- values the service did not write ----
  await raw.attach.put("team.plain", JSON.stringify(row));
  check("a value with no tag is refused: it yields no row and no scan lists it", refused(await read(kv.attach, "team.plain")));
  await raw.attach.put("team.junk", "not json");
  check("a value that does not parse is refused", refused(await read(kv.attach, "team.junk")));

  const seal = (key: Uint8Array, sp = space, store = STORE) => new IndexSeal(sp, key, store);
  const right = seal(TEST_INDEX_KEY);
  /** Publish `bytes` for `key` at the position they were sealed for; it reads back as what the service makes of it. */
  const plant = async (bucket: IndexBucket, key: string, make: (seq: number) => Uint8Array) => {
    await raw[bucket].put(key, make(await next(bucket)));
    return read(kv[bucket], key);
  };
  const control = await plant("attach", "team.control", (seq) => right.seal(at.attach, "team.control", seq, row));
  check("the control: a value sealed for this very space, bucket, key, store and position is a row", control.operation === "PUT" && control.scanned, control);
  const wrongKey = await plant("attach", "team.x", (seq) => seal(new Uint8Array(32).fill(9)).seal(at.attach, "team.x", seq, row));
  check("a tag under another key is refused", refused(wrongKey), wrongKey);
  const movedKey = await plant("attach", "team.x", (seq) => right.seal(at.attach, "team.secret", seq, row));
  check("a tag made for another channel's key is refused", refused(movedKey), movedKey);
  const movedBucket = await plant("possess", "team.x", (seq) => right.seal(at.reserve, "team.x", seq, row));
  check("a tag made for another bucket is refused", refused(movedBucket), movedBucket);
  const movedSpace = await plant("attach", "team.x", (seq) => seal(TEST_INDEX_KEY, otherSpace).seal(at.attach, "team.x", seq, row));
  check("a tag made for another space is refused, under the same key bytes too", refused(movedSpace), movedSpace);
  const movedStream = await plant("attach", "team.x", (seq) => right.seal({ ...at.attach, made: "2026-01-01T00:00:00Z" }, "team.x", seq, row));
  check("a tag made for the bucket's stream before it was made again is refused", refused(movedStream), movedStream);
  const edited = await plant("attach", "team.x", (seq) => {
    const o = JSON.parse(new TextDecoder().decode(right.seal(at.attach, "team.x", seq, row))) as Record<string, unknown>;
    return new TextEncoder().encode(JSON.stringify({ ...o, pinned: true }));
  });
  check("a row with one field changed under its old tag is refused", refused(edited), edited);

  // ---- another store ----
  await (await openIndex(nc, space, seal(TEST_INDEX_KEY, space, "elsewhere"), new IndexTails())).possess.put("other.store", row, unfenced);
  const otherStore = await read(kv.possess, "other.store");
  const named = (await kv.possess.get("other.store"))?.store;
  const any = (await kv.possess.scan("other.store", { anyStore: true }))[0];
  check("a row the service wrote for another store is refused for the bound one, names that store, and is readable where any store is asked for",
    refused(otherStore) && named === "elsewhere" && any?.operation === "PUT" && any.store === "elsewhere" && (await kv.attach.get("team.plain"))?.store === undefined, { otherStore, named, any });

  // ---- the same bytes again ----
  await kv.attach.put("team.old", row, unfenced);
  const oldBytes = (await raw.attach.get("team.old"))!.value;
  await kv.attach.put("team.old", { ...row, state: "expired" }, unfenced);
  await raw.attach.put("team.old", oldBytes);
  const replayed = await read(kv.attach, "team.old");
  await kv.attach.delete("team.old", unfenced);
  const deleted = (await kv.attach.get("team.old"))?.operation;
  await raw.attach.put("team.old", oldBytes);
  const revived = await read(kv.attach, "team.old");
  check("an earlier row's bytes published again are refused, over a newer row and over a deletion", refused(replayed) && deleted === "DEL" && refused(revived), { replayed, deleted, revived });

  // ---- writing ----
  const recreated = await kv.attach.create("team.old", row, () => {});
  const overRow = await kv.attach.create("team.old", { ...row, name: "g" }, () => {}).then(() => "ok", (e: unknown) => isCasLoss(e) ? "cas" : String(e));
  check("create writes over a refused value and refuses over a row",
    (await kv.attach.get("team.old"))?.revision === recreated && overRow === "cas" && (await kv.attach.get("team.old"))?.json<{ name: string }>().name === "f", { overRow });

  await kv.reserve.put("k.one", { n: 1 }, unfenced);
  const held = await kv.reserve.put("k.two", { n: 1 }, unfenced);
  for (let i = 0; i < 3; i++) await raw.reserve.put("someone.else", String(i));
  const followed = await kv.reserve.update("k.two", { n: 2 }, held, () => {});
  check("a write whose stream another writer moved lands at the new end, and its row reads back",
    followed === held + 4 && (await kv.reserve.get("k.two"))?.json<{ n: number }>().n === 2, { held, followed });
  const before = await next("reserve");
  const stale = await kv.reserve.update("k.two", { n: 3 }, held, () => {}).then(() => "ok", (e: unknown) => isCasLoss(e) ? "cas" : String(e));
  check("a write at a revision the key has left fails with the broker's CAS error and stores nothing, though the stream's end was right",
    stale === "cas" && (await next("reserve")) === before && (await kv.reserve.get("k.two"))?.json<{ n: number }>().n === 2, { stale });
  await raw.reserve.put("someone.else", "again");
  const staleBoth = await kv.reserve.update("k.two", { n: 3 }, held, () => {}).then(() => "ok", (e: unknown) => isCasLoss(e) ? "cas" : String(e));
  check("the same when the stream moved as well: the retry at the new end still fails on the key", staleBoth === "cas" && (await kv.reserve.get("k.two"))?.json<{ n: number }>().n === 2, { staleBoth });

  // ---- many writers ----
  const nc2 = await connect({ servers }), nc3 = await connect({ servers });
  conns.push(nc2, nc3);
  const tails = new IndexTails();
  const one = await openIndex(nc, space, right, tails), two = await openIndex(nc2, space, right, tails);
  await Promise.all(Array.from({ length: 200 }, (_, i) => (i % 2 ? one : two).possess.put(`many.${i}`, { i }, unfenced)));
  const all = await kv.possess.live("many.*");
  check("200 writes at once on a service's two connections all land with tags that hold", all.length === 200 && all.every((e) => e.key === `many.${e.json<{ i: number }>().i}`), all.length);
  const second = await openIndex(nc3, space, right, new IndexTails());
  await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? one : second).possess.put(`pair.${i}`, { i }, unfenced)));
  check("two services that do not know each other's last position both land every row", (await kv.possess.live("pair.*")).length === 40);

  // ---- deletion markers ----
  {
    // A space whose buckets were made before setup let markers expire, and one that setup makes now.
    const TTL = 1500, make = async (sp: string) => { await setupSpaceStreams({ servers, space: sp }); return sp; };
    const newSpace = await make("idxmarksnew"), oldSpace = await make("idxmarksold");
    const bucketsOf = (sp: string) => [artifactAttachBucket(sp), artifactPossessBucket(sp), artifactReserveBucket(sp)];
    for (const name of bucketsOf(oldSpace)) {
      await jsm.streams.delete(`KV_${name}`);
      await kvm.create(name, { history: 1, max_bytes: -1, maxValueSize: 4096, allow_direct: false, storage: "file" });
    }
    const open = (sp: string) => openIndex(nc, sp, new IndexSeal(sp, TEST_INDEX_KEY, STORE), new IndexTails(), TTL);
    const stored = async (sp: string) => { const n = []; for (const name of bucketsOf(sp)) n.push((await jsm.streams.info(`KV_${name}`)).state.messages); return n.join(); };
    const churn = async (set: Awaited<ReturnType<typeof open>>) => {
      for (const rows of [set.attach, set.possess, set.reserve]) {
        for (const k of ["live.a", "live.b", "again"]) await rows.put(k, row, unfenced);
        for (let i = 0; i < 100; i++) { await rows.put(`gone.${i}`, row, unfenced); await rows.delete(`gone.${i}`, unfenced); }
        await rows.delete("again", unfenced);
        await rows.put("again", row, unfenced);
      }
    };
    const whole = async (set: Awaited<ReturnType<typeof open>>) => (await Promise.all([set.attach, set.possess, set.reserve].map(async (rows) => (await rows.scan()).map((e) => `${e.key} ${e.operation}`).sort().join()))).every((s) => s === "again PUT,live.a PUT,live.b PUT");
    const fresh = await open(newSpace);
    await churn(fresh);
    const full = await stored(newSpace);
    await wait(TTL + 2500);
    check("in a new bucket the markers of deleted rows go by themselves, and the rows stay, one written over a marker too",
      full === "103,103,103" && await stored(newSpace) === "3,3,3" && await whole(fresh), { full, now: await stored(newSpace) });

    const before2 = await open(oldSpace);
    await churn(before2);
    await wait(TTL + 2500);
    const keptThere = await stored(oldSpace), notYet = await before2.attach.expireOldMarkers(Date.now() + DAY, unfenced.guard);
    await setupSpaceStreams({ servers, space: oldSpace });
    const upgraded = await open(oldSpace), all3 = [upgraded.attach, upgraded.possess, upgraded.reserve];
    const young = await upgraded.attach.expireOldMarkers(Date.now() - DAY, unfenced.guard), rewritten = [];
    for (const rows of all3) rewritten.push(await rows.expireOldMarkers(Date.now(), unfenced.guard));
    await wait(TTL + 2500);
    check("in a bucket from before, a delete works as it did; once setup has changed the bucket, its old markers get a lifetime and go, and the rows stay",
      keptThere === "103,103,103" && notYet === 0 && young === 0 && rewritten.join() === "100,100,100" && await stored(oldSpace) === "3,3,3" && await whole(upgraded), { keptThere, notYet, young, rewritten, now: await stored(oldSpace) });

    // The daemon from before the update still serves the changed bucket: it reads every row, and its markers wait for the next one.
    await before2.attach.put("live.c", row, unfenced);
    await before2.attach.delete("live.c", unfenced);
    await before2.attach.put("live.a", { ...row, name: "h" }, unfenced);
    await wait(2 * TTL + 500);
    const itsMarker = (await upgraded.attach.get("live.c"))?.operation, reads = (await upgraded.attach.get("live.a"))?.json<{ name: string }>().name;
    const later = await upgraded.attach.expireOldMarkers(Date.now(), unfenced.guard);
    check("a daemon that opened the bucket before setup changed it works on, and the next one gives its markers a lifetime", itsMarker === "DEL" && reads === "h" && later === 1, { itsMarker, reads, later });

    // A row that was taken: no reader finds one, and its marker keeps it until it is written back or deleted.
    await fresh.possess.put("taken.a", row, unfenced);
    await fresh.possess.put("taken.b", row, unfenced);
    for (const key of ["taken.a", "taken.b"]) await fresh.possess.take((await fresh.possess.get(key))!, unfenced.guard);
    await wait(2 * TTL + 1000);
    const over = await fresh.possess.expireOldMarkers(Date.now() + DAY, unfenced.guard);
    const [a, b] = [(await fresh.possess.get("taken.a"))!, (await fresh.possess.one("taken.b"))!], seen = (await fresh.possess.live("taken.*")).length;
    const elsewhere = await openIndex(nc, newSpace, new IndexSeal(newSpace, TEST_INDEX_KEY, "another-store"), new IndexTails(), TTL);
    const foreign = (await elsewhere.possess.get("taken.a"))!.taken;
    await fresh.possess.put("taken.a", a.taken!, { ...unfenced, previousSeq: a.revision });
    await fresh.possess.delete("taken.b", { ...unfenced, previousSeq: b.revision });
    const back = (await fresh.possess.get("taken.a"))!;
    await wait(TTL + 2500);
    check("a row that was taken is no row to any reader, its marker does not expire, and it can be written back as it was; only the store it was written for reads it",
      over === 0 && a.operation === "DEL" && b.operation === "DEL" && seen === 0 && JSON.stringify([a.taken, b.taken]) === JSON.stringify([row, row]) && foreign === undefined && back.operation === "PUT" && JSON.stringify(back.json()) === JSON.stringify(row) && await fresh.possess.get("taken.b") === null, { over, a, b, seen, foreign, back });

    // The daemon's own schedule, over one set of buckets that it opened before setup changed them. A marker from right
    // before the change is too young for the first pass, and an older daemon writes another one after it.
    {
      const sp = await make("idxmarkssched"), names3 = bucketsOf(sp);
      for (const name of names3) {
        await jsm.streams.delete(`KV_${name}`);
        await kvm.create(name, { history: 1, max_bytes: -1, maxValueSize: 4096, allow_direct: false, storage: "file" });
      }
      const older = await open(sp), set = await open(sp);
      for (const rows of [older.attach, older.possess, older.reserve]) { await rows.put("kept", row, unfenced); await rows.put("early", row, unfenced); await rows.delete("early", unfenced); }
      await setupSpaceStreams({ servers, space: sp });
      const lines: string[] = [];
      const stop = startSweeps({
        intervalMs: 200, tidyMs: 500, log: (line) => lines.push(line),
        current: () => ({ space: sp, objects: { digests: async () => [] } as unknown as ArtifactStoreSpace, kv: set, locks: new DigestLocks(), fence: () => {}, emit: () => {} }),
      });
      await wait(1000);
      const young2 = await stored(sp);
      for (const rows of [older.attach, older.possess, older.reserve]) { await rows.put("late", row, unfenced); await rows.delete("late", unfenced); }
      await wait(2 * TTL + 1000 + TTL + 2500);
      stop();
      await stop.settled();
      check("the daemon's own schedule gives a lifetime to markers that were too young at its first pass, and to those that an older daemon writes later, without opening the buckets again",
        young2 === "2,2,2" && await stored(sp) === "1,1,1" && (await set.attach.get("kept"))?.operation === "PUT" && lines.length === 0, { young2, now: await stored(sp), lines });
    }

    // The bytes of a row that is gone, marker and all.
    const rawNew = await kvm.open(artifactAttachBucket(newSpace));
    await fresh.attach.put("replayed", row, unfenced);
    const bytes = (await rawNew.get("replayed"))!.value;
    await fresh.attach.delete("replayed", unfenced);
    await wait(TTL + 2500);
    const nothing = await fresh.attach.get("replayed");
    await rawNew.put("replayed", bytes);
    check("an earlier row's bytes published again are refused also once its marker is gone", nothing === null && refused(await read(fresh.attach, "replayed")), { nothing: nothing?.operation });
  }

  // ---- the guard ----
  const endBefore = await next("attach");
  const stopped = await kv.attach.put("team.guard", row, { guard: () => { throw new Error("the generation ended"); } }).then(() => "ok", (e: Error) => e.message);
  check("a guard that throws stops the write before it is published", stopped === "the generation ended" && (await next("attach")) === endBefore, { stopped });
  // The service remembers the end its last write left. Another writer moves it, so the first attempt fails
  // and the second is guarded again.
  await kv.attach.put("team.a", row, unfenced);
  await raw.attach.put("someone.else", "x");
  let asked = 0;
  const midway = await kv.attach.put("team.guard", row, { guard: () => { if (++asked === 2) throw new Error("the generation ended"); } }).then(() => "ok", (e: Error) => e.message);
  check("the guard runs again before a write is repeated, and stops it", asked === 2 && midway === "the generation ended" && (await kv.attach.get("team.guard")) === null, { asked, midway });

  // ---- a write that depends on another row ----
  {
    const stands = async (key: string) => (await kv.attach.get(key))?.operation === "PUT", another = await testIndex(nc, space, STORE);
    const pair = (first: string, key: string, previousSeq = 0) => kv.attach.putBehind({ key: first, guard: () => {} }, key, row, { ...unfenced, previousSeq }).then((r) => r, (e: Error) => ({ refused: isCasLoss(e) }));
    // Another writer removes the first row as soon as it is stored.
    afterWriteOf(kv.attach, "pair.index", () => raw.attach.delete("pair.index"));
    const cut = await pair("pair.index", "pair.row"), taken = await pair("pair.other", "pair.row");
    check("a row that another one stands for lands right behind it: both are written again when another writer comes between them, and a refusal about the row is the caller's",
      "row" in cut && cut.row === cut.first + 1 && (await kv.attach.get("pair.index"))?.revision === cut.first && await stands("pair.row") && "refused" in taken && taken.refused, { cut, taken });

    let asks = 0, slow: () => void = () => {};
    /** Whether `key` does not stand; right after the first time, `meanwhile` happens. */
    const unless = (key: string, meanwhile: () => Promise<unknown>) => { asks = 0; return async () => { const is = !(await stands(key)); if (++asks === 1) await meanwhile(); return is; }; };
    const first = await kv.attach.put("cond.index", row, unfenced);
    await kv.attach.deleteIf("cond.index", first, unless("cond.row", () => another.attach.put("cond.row", row, unfenced)), () => {});
    const heldBack = [asks, await stands("cond.index")];
    await kv.attach.deleteIf("cond.index", first, unless("cond.none", () => raw.attach.put("cond.other", "y")), () => {});
    const landed = [asks, await stands("cond.index")];
    const later = await kv.attach.put("cond.index", row, unfenced);
    await kv.attach.deleteIf("cond.index", first, unless("cond.none", async () => {}), () => {});
    const moved = [asks, (await kv.attach.get("cond.index"))?.revision === later];
    check("a delete that depends on another row is asked again when anything was written meanwhile: it removes nothing once that row stands or its own key has moved, and lands when neither is so",
      heldBack.join() === "2,true" && landed.join() === "2,false" && moved.join() === "1,true", { heldBack, landed, moved });

    const reading = kv.attach.deleteIf("cond.index", later, unless("cond.none", () => new Promise<void>((resolve) => { slow = resolve; })), () => {});
    while (asks === 0) await wait(5);
    const others = await Promise.race([Promise.all([kv.attach.put("cond.free", row, unfenced), kv.attach.delete("pair.row", unfenced)]).then(() => "written"), wait(3000).then(() => "waiting")]);
    slow();
    await reading;
    check("while a delete is still reading what it depends on, other writes of the bucket go on",
      others === "written" && asks === 2 && !(await stands("cond.index")), { others, asks });
  }

  // ---- a stream made again under a running service ----
  await jsm.streams.delete(`KV_${names.attach}`);
  await setupSpaceStreams({ servers, space });
  const remade = await kv.attach.put("team.a", row, unfenced).then(() => "ok", (e: Error) => e.message);
  check("a bucket deleted and made again while the service runs takes no write from it, and the refusal says to restart",
    /was deleted and made again while this daemon served it; restart the delivery daemon/.test(remade) && (await next("attach")) === 1, { remade });
} catch (e) {
  check("the suite ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const c of conns) await c.close().catch(() => {});
  await release();
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) { console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`); process.exitCode = 1; }
