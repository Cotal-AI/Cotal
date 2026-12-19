/**
 * PROBE, not a gate suite. Two cases cloud_plugins asked for on AGTEC-9349, measured against the
 * landed fix so the daemon-side interval design rests on readings rather than on reasoning.
 *
 * F. The prefix-eviction case proper: the reader asks from zero, the stream's first sequences are
 *    gone, and the whole retained span belongs to this channel. The question is what the zero
 *    frontier answers, and whether it can tell "the prefix was mine" from "the prefix was someone
 *    else's".
 * G. A hole ABOVE the reader's last result: the reader's bounded page ends below a gap that opens
 *    later. The question is whether a page is bound to the snapshot it was computed from, or
 *    whether a later hole retroactively changes what that page claimed.
 *
 * Every cell PRINTS its reading. Cells that assert do so only where the correct answer is already
 * settled; where it is the open design question, the cell records the observation and says so.
 */
import { setTimeout as wait } from "node:timers/promises";
import type { CotalMessage } from "../src/index.js";
import { startEnabledPluginSpace } from "./fixtures/enabled-plugin-space.js";
import { setHistoryLimit } from "../src/streams.js";
import { pluginChannelStream } from "../src/plugin-channel-route.js";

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
const observe = (label: string, detail: unknown): void => console.log(`  • ${label} ${JSON.stringify(detail)}`);

const fixture = await startEnabledPluginSpace();
const { channel, hiddenChannel, endpoint, mintAgent, space, jsm, close } = fixture;
const streamState = async () => {
  const i = await jsm.streams.info(pluginChannelStream(space));
  const span = i.state.last_seq - i.state.first_seq + 1;
  return { first_seq: i.state.first_seq, last_seq: i.state.last_seq, messages: i.state.messages, span, holes: span - i.state.messages };
};
try {
  const sender = await mintAgent({ post: [channel, hiddenChannel] });
  const peer = await mintAgent({ post: [channel] });
  const recipient = await mintAgent({ read: [channel], post: [channel] });

  const writer = endpoint({ creds: sender.creds, lifecycleUid: sender.lifecycleUid, consume: false,
    registerPresence: false, watchPresence: false, card: { kind: "agent", name: "probe-writer" } });
  const other = endpoint({ creds: peer.creds, lifecycleUid: peer.lifecycleUid, consume: false,
    registerPresence: false, watchPresence: false, card: { kind: "agent", name: "probe-peer" } });
  const reader = endpoint({ creds: recipient.creds, lifecycleUid: recipient.lifecycleUid, channels: [channel],
    registerPresence: false, watchPresence: false, card: { kind: "agent", name: "probe-reader" } });
  reader.on("message", (_m, d) => { d.ack(); });
  await Promise.all([writer.start(), other.start(), reader.start()]);

  console.log("\nF. the prefix-eviction case proper: since=0 with first_seq > 1");

  // Build a prefix on THIS channel and evict it with the stream's own per-subject retention, so
  // the stream's first_seq moves above 1 and every surviving message belongs to this channel.
  // perSubject 1 means each sender keeps only its newest post here.
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1 });
  await writer.multicast("f1 doomed prefix from the writer", { channel });
  await wait(200);
  await other.multicast("f2 doomed prefix from the peer", { channel });
  await wait(200);
  await writer.multicast("f3 the writer's survivor", { channel });
  await wait(200);
  await other.multicast("f4 the peer's survivor", { channel });
  await wait(400);

  const sF = await streamState();
  console.log(`    stream: first_seq=${sF.first_seq} last_seq=${sF.last_seq} messages=${sF.messages} span=${sF.span} holes=${sF.holes}`);
  check("PRECONDITION the prefix really was evicted, so this is the prefix case and not an empty one",
    sF.first_seq > 1 || sF.holes > 0, sF);

  const fromZero = await reader.recallChannel(channel, 0);
  check("CONTROL the survivors are returned and the evicted prefix is not",
    fromZero.unanswered === false && says(fromZero.messages, "f3 the writer's survivor")
      && says(fromZero.messages, "f4 the peer's survivor") && !says(fromZero.messages, "f1 doomed prefix"),
    { n: fromZero.messages.length, texts: fromZero.messages.map(textOf) });

  check("a prefix eviction on THIS channel is reported at the zero frontier",
    fromZero.dropped === true || fromZero.unanswered === true,
    { dropped: fromZero.dropped, unanswered: fromZero.unanswered, seqs: fromZero.seqs, first_seq: sF.first_seq });

  console.log("\nF2. the same frontier when the evicted prefix was ANOTHER channel's");

  // A second space-shared channel takes the low sequences and loses them, while this channel's own
  // span stays intact from its first post. If the zero frontier cannot tell these apart it reports
  // a loss this reader never had. Fresh channel pair, so the two cases do not contaminate.
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 100 },
    { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1 });
  await wait(300);
  const sF2 = await streamState();
  observe("the stream still carries the earlier hole, which the reader below never shared", sF2);
  const afterRaise = await reader.recallChannel(channel, 0);
  observe("zero frontier with a hole that is partly this channel's and partly not", {
    dropped: afterRaise.dropped, unanswered: afterRaise.unanswered, seqs: afterRaise.seqs,
    texts: afterRaise.messages.map(textOf),
  });
  console.log("    (This is the OPEN question, not an assertion: the frontier cannot currently");
  console.log("     attribute a hole to a channel, which is what the daemon-side walk would add.)");

  console.log("\nG. a hole that opens ABOVE a page the reader already took");

  // The reader takes a bounded page while the stream is intact. Then a message above that page is
  // evicted. The question is whether the page the reader already holds is bound to the snapshot it
  // was computed from, or whether the later hole changes what that earlier answer claimed.
  await writer.multicast("g1 inside the page", { channel });
  await wait(200);
  const page = await reader.recallChannel(channel, fromZero.seqs[fromZero.seqs.length - 1] ?? 0);
  const pageTop = page.seqs[page.seqs.length - 1]!;
  check("CONTROL the page is non-empty and complete when it is taken",
    page.unanswered === false && page.dropped === false && says(page.messages, "g1 inside the page"),
    { dropped: page.dropped, n: page.messages.length, seqs: page.seqs });

  // Now open a hole ABOVE that page: the peer posts twice under a cap of one, so its first of the
  // two is evicted, and both sit above `pageTop`.
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1 },
    { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 100 });
  await other.multicast("g2 above the page, doomed", { channel });
  await wait(250);
  await other.multicast("g3 above the page, displacing g2", { channel });
  await wait(400);
  const sG = await streamState();
  console.log(`    stream: first_seq=${sG.first_seq} last_seq=${sG.last_seq} messages=${sG.messages} span=${sG.span} holes=${sG.holes}`);

  const rePage = await reader.recallChannel(channel, fromZero.seqs[fromZero.seqs.length - 1] ?? 0);
  observe("the SAME request re-asked after the hole opened above it", {
    dropped: rePage.dropped, unanswered: rePage.unanswered, texts: rePage.messages.map(textOf),
  });
  const above = await reader.recallChannel(channel, pageTop);
  check("resuming from the top of that page reports the loss that opened above it",
    above.dropped === true || above.unanswered === true,
    { dropped: above.dropped, unanswered: above.unanswered, since: pageTop, texts: above.messages.map(textOf) });

  console.log(`\nRECALL FRONTIER PROBE ${failed === 0 ? "OK ✅" : "FAILED ❌"}  (${passed} passed, ${failed} failed)`);
  console.log(`COTAL_SMOKE_SENTINEL cells=${passed + failed} passed=${passed} failed=${failed}`);
} finally {
  await close();
}
if (failed > 0) process.exitCode = 1;
