/**
 * Continuity of `recallChannel` on a plugin channel.
 *
 * `recallChannel` answers "did this channel lose anything above my saved position" by comparing a
 * STREAM sequence number to that position. Every plugin channel in a space shares one stream
 * (`plugin-channel-route.ts`, `pluginChannelStream(space)`), so that number moves for reasons that
 * have nothing to do with this channel.
 *
 * Section A pins the direction that still over-reports, the way `chat-history-limit.smoke.ts` pins
 * its own documented reads: unrelated traffic on the shared stream is reported as a loss here.
 * Over-reporting is the safe direction and removing it needs a daemon-side interval walk.
 *
 * Sections B and C pin the direction that must never exist: a real loss hidden behind the reader's
 * own post, which a test of the first fetched row alone answered `dropped: false`. They are earlier
 * controls: a test of the returned positions alone passes them too.
 * Sections D and E hold the ground a repair must not trade away.
 * Section G pins that every fetched position counts, returned or not. Its cells are G1 to G5 in
 * order. G1 to G3 are complete windows
 * holding an unreturned row, which a test of the returned positions reports as loss. G4 has a hole
 * below an unreturned row. G5 has one above the last returned post, which a test of the returned
 * positions answers `false`.
 */
import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { jetstream } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { standaloneConnectOpts, type CotalMessage } from "../src/index.js";
import { startEnabledPluginSpace } from "./fixtures/enabled-plugin-space.js";
import { setHistoryLimit } from "../src/streams.js";
import { pluginChannelStream, pluginChannelSubject } from "../src/plugin-channel-route.js";

/** A message's text, from `parts`. There is no `.text` on a CotalMessage, and reading one returns
 *  undefined for every message, which makes `!messages.some((m) => m.text?.includes(x))` true for
 *  free. That is a control that passes without looking at anything, so the accessor is written
 *  once here and positive-controlled below before any cell rests on it. */
const textOf = (m: CotalMessage): string =>
  m.parts.filter((p): p is { kind: "text"; text: string } => p.kind === "text").map((p) => p.text).join(" ");
const says = (ms: readonly CotalMessage[], needle: string): boolean => ms.some((m) => textOf(m).includes(needle));

let passed = 0;
let failed = 0;
const check = (label: string, ok: boolean, detail?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); return; }
  failed++;
  console.log(`  ✗ FAIL: ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};

const fixture = await startEnabledPluginSpace();
const { channel, hiddenChannel, endpoint, mintAgent, servers, space, jsm, close } = fixture;
try {
  console.log("\nA. unrelated traffic on the shared stream");

  const sender = await mintAgent({ post: [channel, hiddenChannel] });
  const peer = await mintAgent({ post: [channel] });
  const recipient = await mintAgent({ read: [channel], post: [channel] });

  const writer = endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
    registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recall-writer" } });
  const other = endpoint({ creds: peer.creds, lifecycleUid: peer.lifecycleUid, consume: false,
    registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recall-peer" } });
  const reader = endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [channel],
    registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recall-reader" } });
  reader.on("message", (_msg, delivery) => { delivery.ack(); });
  await Promise.all([writer.start(), other.start(), reader.start()]);

  // One post on the channel under test, so the reader has a saved position that is its own.
  await writer.multicast("a1", { channel });
  await wait(300);
  const first = await reader.recallChannel(channel, 0);
  check("the reader has a position to recall from, so the cells below are not vacuous",
    first.unanswered === false && first.messages.length === 1 && first.seqs.length === 1,
    { unanswered: first.unanswered, n: first.messages.length });
  const since = first.seqs[0]!;

  // CONTROL: contiguous. One more post on this channel and nothing else in between.
  await writer.multicast("a2", { channel });
  await wait(300);
  const contiguous = await reader.recallChannel(channel, since);
  check("CONTROL contiguous: one later post on this channel and nothing between is complete",
    contiguous.dropped === false && contiguous.unanswered === false && contiguous.messages.length === 1,
    { dropped: contiguous.dropped, n: contiguous.messages.length });

  // Interleave an unrelated channel's post on the same stream, then post here again. Nothing of
  // this channel's was lost; only the stream's numbering moved. A plugin credential cannot read
  // stream-wide retention metadata, so the gap is reported as possible loss. This cell records
  // that over-report so a later interval walk has a stated starting point to change.
  const since2 = contiguous.seqs[0]!;
  await writer.multicast("b1 on another channel entirely", { channel: hiddenChannel });
  await wait(200);
  await writer.multicast("a3", { channel });
  await wait(300);
  const interleaved = await reader.recallChannel(channel, since2);
  check("interleaved traffic on another channel of the same stream is reported as a loss (documented over-report)",
    interleaved.dropped === true && interleaved.unanswered === false && interleaved.messages.length === 1,
    { dropped: interleaved.dropped, n: interleaved.messages.length, seqs: interleaved.seqs, since: since2 });

  console.log("\nB. a real loss is reported, including behind the reader's own post");

  const since3 = interleaved.seqs[0]!;

  // THE ORDER IS THE WHOLE POINT. The reader's OWN post has to take the position right after the
  // watermark: a test of the first fetched row alone is satisfied by it and hides whatever was
  // removed above it. B and C are earlier controls: a test of the returned positions alone passes
  // them too.
  const r1 = await reader.multicastWithAck("r1, the reader's own", { channel });
  await wait(200);
  await other.multicast("p1 from a peer", { channel });
  await wait(300);

  // CONTROL: a genuine loss must be seen, so the fix cannot pass by answering false always.
  const beforeEviction = await reader.recallChannel(channel, since3);
  check("CONTROL the peer's post is retained and readable before anything is removed",
    beforeEviction.unanswered === false && says(beforeEviction.messages, "p1 from a peer"),
    { dropped: beforeEviction.dropped, n: beforeEviction.messages.length });

  // Evict the peer's earlier post with the stream's OWN retention policy rather than an admin
  // purge: one message per subject means the peer's next post displaces p1. This is a real loss
  // produced the way production produces one, and it needs no purge grant, which neither an agent
  // nor the fixture's channel-purger holds on this stream.
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1 });
  const p2 = await other.multicastWithAck("p2 from the same peer, displacing p1", { channel });
  await wait(400);

  const retained = await reader.recallChannel(channel, 0);
  check("the peer's first post really was evicted, so the loss below is real and not assumed",
    retained.unanswered === false && says(retained.messages, "p2 from the same peer") && !says(retained.messages, "p1 from a peer"),
    { n: retained.messages.length, texts: retained.messages.map(textOf) });

  const masked = await reader.recallChannel(channel, since3);
  check("an evicted peer post is reported even when the reader's own post follows the watermark",
    masked.dropped === true || masked.unanswered === true,
    { dropped: masked.dropped, unanswered: masked.unanswered, n: masked.messages.length, since: since3 });
  // The cell above also passes on an unanswered read, so this one requires the answer itself.
  check("CONTROL that read is answered, reports the loss and returns the surviving peer post",
    r1.seq === since3 + 1 && p2.seq === since3 + 3 && masked.unanswered === false && masked.dropped === true &&
      JSON.stringify(masked.messages.map(textOf)) === JSON.stringify(["p2 from the same peer, displacing p1"]) &&
      JSON.stringify(masked.seqs) === JSON.stringify([p2.seq]),
    { own: r1.seq, survivor: p2.seq, dropped: masked.dropped, unanswered: masked.unanswered, seqs: masked.seqs, since: since3 });

  console.log("\nC. the cap that caused the loss is not the cap a later reader observes");

  // A CAP CHECK IS NOT A LOSS CHECK, and this cell is the counterexample. The eviction above
  // happened at perSubject 1. Raising the cap to 2 does not bring p1 back, but it does put every
  // sender on this channel back UNDER the cap, so any rule of the form "nobody is at the cap,
  // therefore nothing was evicted" answers "complete" over a loss that is still there. The cap
  // describes the configuration a reader finds, not the one the stream was under when the message
  // went.
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 2 },
    { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1 });
  await wait(300);

  const afterRaise = await reader.recallChannel(channel, 0);
  check("CONTROL raising the cap does not restore the evicted post, so the loss is still real",
    afterRaise.unanswered === false && !says(afterRaise.messages, "p1 from a peer"),
    { n: afterRaise.messages.length, texts: afterRaise.messages.map(textOf) });

  const raised = await reader.recallChannel(channel, since3);
  check("the same loss is still reported after the cap is raised above every sender's retained count",
    raised.dropped === true || raised.unanswered === true,
    { dropped: raised.dropped, unanswered: raised.unanswered, n: raised.messages.length, since: since3 });

  console.log("\nD. the premise a sequence-interval proof would rest on");

  // Does a limits eviction leave a HOLE in the stream's sequence numbering? Every proposal of the
  // form "walk the interval and see whether it is intact" depends on this, and it is the kind of
  // premise that is comfortable to assume and cheap to check. Measured, not reasoned about: p1 has
  // been evicted by max_msgs_per_subject, so if removal leaves a hole the live span must exceed the
  // retained count by at least one.
  const info = await jsm.streams.info(pluginChannelStream(space));
  const span = info.state.last_seq - info.state.first_seq + 1;
  const holes = span - info.state.messages;
  console.log(`    stream state: first_seq=${info.state.first_seq} last_seq=${info.state.last_seq} messages=${info.state.messages} span=${span} holes=${holes}`);
  check("a per-subject eviction leaves a HOLE in the stream sequence, so an interval walk can see it",
    holes > 0,
    { first_seq: info.state.first_seq, last_seq: info.state.last_seq, messages: info.state.messages, span, holes,
      num_deleted: (info.state as { num_deleted?: number }).num_deleted });

  console.log("\nE. a hole OUTSIDE the reader's interval is not the reader's loss");

  // Cell D measured that a hole exists, not WHERE. A rule that reads any hole in the stream as this
  // reader's loss would replace one over-report with another, so these cells pin the other side:
  // the hole from section B sits below the position used here, and a reader resuming above it must
  // be told its window is complete.
  //
  // The cap goes high first so nothing new is evicted and the only hole in the stream is the old one.
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 100 },
    { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 2 });
  await writer.multicast("m1 well after the hole", { channel });
  await wait(300);
  const atM1 = await reader.recallChannel(channel, 0);
  const lastSeq = atM1.seqs[atM1.seqs.length - 1]!;

  await writer.multicast("m2, the only post in the window below", { channel });
  await wait(300);
  const afterHole = await reader.recallChannel(channel, lastSeq);

  const stillHoled = await jsm.streams.info(pluginChannelStream(space));
  const stillSpan = stillHoled.state.last_seq - stillHoled.state.first_seq + 1;
  console.log(`    stream state: span=${stillSpan} messages=${stillHoled.state.messages} holes=${stillSpan - stillHoled.state.messages}`);
  check("CONTROL the stream still carries the earlier hole, so this cell is not vacuous",
    stillSpan - stillHoled.state.messages > 0, { span: stillSpan, messages: stillHoled.state.messages });

  check("a resume ABOVE an older hole reports its own window complete",
    afterHole.unanswered === false && afterHole.dropped === false && says(afterHole.messages, "m2, the only post"),
    { dropped: afterHole.dropped, unanswered: afterHole.unanswered, since: lastSeq, texts: afterHole.messages.map(textOf) });

  console.log("\nF. a loss strictly INSIDE the returned window");

  // The completeness test used to look only at the HEAD of the window, so the same eviction was
  // reported or hidden depending on where it fell: a gap before the first returned message was
  // reported, a gap between the second and the third was not. These cells pin the interior, with
  // controls that establish the hole really is interior. Measured before the window rule:
  // `seqs [2,4,5]` with this channel's own position 3 evicted returned `dropped: false`.
  const third = await mintAgent({ post: [channel] });
  const C = endpoint({ creds: third.creds, lifecycleUid: third.lifecycleUid, consume: false,
    registerPresence: false, watchPresence: false, card: { kind: "agent", name: "recall-third" } });
  await C.start();

  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 100 },
    { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 100 });
  await writer.multicast("w, the interior watermark", { channel });
  await wait(300);
  const wBase = await reader.recallChannel(channel, 0);
  const wSince = wBase.seqs[wBase.seqs.length - 1]!;

  // Three posts above it from three senders, so the per-subject cap governs them independently:
  // the writer's survivor, then the peer's doomed post, then the third sender's survivor above it,
  // then the peer's replacement, which displaces the doomed one and leaves the hole in the middle.
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1 },
    { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 100 });
  await writer.multicast("x1 the first survivor above the watermark", { channel });
  await wait(250);
  await other.multicast("x2 doomed and in the middle", { channel });
  await wait(250);
  await C.multicast("x3 above the doomed one", { channel });
  await wait(250);
  await other.multicast("x4 displacing x2", { channel });
  await wait(450);

  const inner = await reader.recallChannel(channel, wSince);
  console.log(`    recall(since=${wSince}) -> dropped=${inner.dropped} seqs=${JSON.stringify(inner.seqs)}`);
  check("CONTROL the middle post really was evicted, so the loss below is real and not assumed",
    inner.unanswered === false && !says(inner.messages, "x2 doomed"), { texts: inner.messages.map(textOf) });
  check("CONTROL a survivor sits BELOW the hole, so the window does not start at it",
    says(inner.messages, "x1 the first survivor"), { seqs: inner.seqs });
  check("CONTROL a survivor sits ABOVE the hole, so the window does not end at it",
    says(inner.messages, "x3 above the doomed one"), { seqs: inner.seqs });
  check("CONTROL the head is contiguous, so a head-only test has nothing to report",
    inner.seqs.length > 0 && inner.seqs[0]! === wSince + 1,
    { firstReturned: inner.seqs[0], since: wSince, expected: wSince + 1 });
  check("a loss strictly inside the returned window is reported",
    inner.dropped === true || inner.unanswered === true,
    { dropped: inner.dropped, unanswered: inner.unanswered, seqs: inner.seqs });

  console.log("\nG. a row the read fetches and does not return");

  // The cap goes high again, so nothing is removed until G4.
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 100 },
    { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1 });
  const save = async (text: string): Promise<number> => (await writer.multicastWithAck(text, { channel })).seq;
  // `posted` are the positions published above `since`, in order. Each cell requires them to be the
  // next ones, so a post that was never stored cannot pass for a complete window.
  const recallIs = async (label: string, since: number, posted: number[],
    want: { dropped: boolean; texts: string[]; seqs: number[] }): Promise<void> => {
    const read = await reader.recallChannel(channel, since);
    const got = { dropped: read.dropped, texts: read.messages.map(textOf), seqs: read.seqs };
    check(label, posted.every((seq, i) => seq === since + 1 + i) && read.unanswered === false &&
      JSON.stringify(got) === JSON.stringify(want), { since, posted, unanswered: read.unanswered, ...got });
  };

  const beforeOwn = await save("g1 saved");
  const alone = await reader.multicastWithAck("g1 own", { channel });
  await recallIs("the reader's own post alone, at the next position, is a complete window",
    beforeOwn, [alone.seq], { dropped: false, texts: [], seqs: [] });

  const beforePair = await save("g2 saved");
  const own = await reader.multicastWithAck("g2 own", { channel });
  const after = await other.multicastWithAck("g2 peer", { channel });
  await recallIs("the reader's own post, then a peer's post, is a complete window",
    beforePair, [own.seq, after.seq], { dropped: false, texts: ["g2 peer"], seqs: [after.seq] });

  // The peer publishes on its own subject, under its own grant, a post whose `from.id` names the
  // writer, so the read fetches it and refuses it on the sender check.
  const beforeRefused = await save("g3 saved");
  const wire = await connect({ servers, ...standaloneConnectOpts({ creds: peer.creds, tls: false }) });
  let refusedSeq: number;
  try {
    refusedSeq = (await jetstream(wire).publish(
      pluginChannelSubject(space, peer.owner, peer.actor, channel),
      JSON.stringify({ id: randomUUID(), ts: Date.now(), space, channel,
        from: { id: sender.principal, name: "recall-writer" }, parts: [{ kind: "text", text: "g3 mismatched sender" }] }),
    )).seq;
  } finally {
    await wire.close();
  }
  const behind = await other.multicastWithAck("g3 peer", { channel });
  await recallIs("a post refused on its sender, then a peer's post, is a complete window",
    beforeRefused, [refusedSeq, behind.seq], { dropped: false, texts: ["g3 peer"], seqs: [behind.seq] });

  // Paired with the first cell: the same own-only read, with the position before it removed. The cap
  // is per sender, so the reader's second post displaces its first.
  const beforeHole = await save("g4 saved");
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1 },
    { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 100 });
  const displaced = await reader.multicastWithAck("g4 own, displaced", { channel });
  const kept = await reader.multicastWithAck("g4 own, retained", { channel });
  await recallIs("the reader's own post alone, above a removed position, is possible loss",
    beforeHole, [displaced.seq, kept.seq], { dropped: true, texts: [], seqs: [] });

  // The returned rows are contiguous and the hole is above them, between two fetched positions.
  const beforeMiddle = await save("g5 saved");
  const survivor = await other.multicastWithAck("g5 peer", { channel });
  const gone = await reader.multicastWithAck("g5 own, displaced", { channel });
  const last = await reader.multicastWithAck("g5 own, retained", { channel });
  await recallIs("a removed position between a returned post and an unreturned one is possible loss",
    beforeMiddle, [survivor.seq, gone.seq, last.seq], { dropped: true, texts: ["g5 peer"], seqs: [survivor.seq] });

  console.log(`\nPLUGIN CHANNEL RECALL ${failed === 0 ? "OK ✅" : "FAILED ❌"}  (${passed} passed, ${failed} failed)`);
  console.log(`COTAL_SMOKE_SENTINEL cells=${passed + failed} passed=${passed} failed=${failed}`);
} finally {
  await close();
}
if (failed > 0) process.exitCode = 1;
