/**
 * ISOLATED CHECK of one thing only: a hole in the MIDDLE of the window `recallChannel` returns.
 *
 * The landed fix (f1b7f41eb1) made the completeness test read the first position the caller is
 * given instead of the unfiltered head. That test still looks only at the HEAD. This file asks
 * whether a message of THIS channel's, evicted between two messages the caller does receive, is
 * reported at all.
 *
 * The asymmetry this would expose: a gap at the head over-reports (an unrelated channel's traffic
 * on the shared stream reads as a loss), while a gap in the middle would under-report. Over and
 * under in the same read, decided by where the gap falls.
 */
import { setTimeout as wait } from "node:timers/promises";
import type { CotalMessage } from "../src/index.js";
import { startEnabledPluginSpace } from "./fixtures/enabled-plugin-space.js";
import { setHistoryLimit } from "../src/streams.js";
import { pluginChannelStream } from "../src/plugin-channel-route.js";

const textOf = (m: CotalMessage): string =>
  m.parts.filter((p): p is { kind: "text"; text: string } => p.kind === "text").map((p) => p.text).join(" ");
const says = (ms: readonly CotalMessage[], needle: string): boolean => ms.some((m) => textOf(m).includes(needle));

let passed = 0, failed = 0;
const check = (label: string, ok: boolean, detail?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); return; }
  failed++;
  console.log(`  ✗ FAIL: ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};

const fixture = await startEnabledPluginSpace();
const { channel, endpoint, mintAgent, space, jsm, close } = fixture;
try {
  const a = await mintAgent({ post: [channel] });
  const b = await mintAgent({ post: [channel] });
  const c = await mintAgent({ post: [channel] });
  const r = await mintAgent({ read: [channel], post: [channel] });

  const mk = (m: { creds: string; lifecycleUid: string }, name: string) =>
    endpoint({ creds: m.creds, lifecycleUid: m.lifecycleUid, consume: false, registerPresence: false,
      watchPresence: false, card: { kind: "agent", name } });
  const A = mk(a, "hole-a"), B = mk(b, "hole-b"), C = mk(c, "hole-c");
  const reader = endpoint({ creds: r.creds, lifecycleUid: r.lifecycleUid, channels: [channel],
    registerPresence: false, watchPresence: false, card: { kind: "agent", name: "hole-reader" } });
  reader.on("message", (_m, d) => { d.ack(); });
  await Promise.all([A.start(), B.start(), C.start(), reader.start()]);

  // The watermark. One post from A, which the reader reads, fixing its saved position.
  await A.multicast("w, the watermark post", { channel });
  await wait(300);
  const base = await reader.recallChannel(channel, 0);
  const since = base.seqs[base.seqs.length - 1]!;
  check("CONTROL the watermark exists, so the cells below are not vacuous",
    base.unanswered === false && base.seqs.length === 1, { seqs: base.seqs });

  // Three posts above it, all on THIS channel, from three different senders so the per-subject cap
  // governs them independently:
  //   B's first  -> will be evicted, and it sits BETWEEN two survivors
  //   C's only   -> survives, above the evicted one
  // Order matters: the survivor from B must come last so it displaces B's first, leaving the hole
  // strictly inside the returned window rather than at its head or its top.
  await setHistoryLimit(jsm, space, "plugin-history", { maxAgeMs: 30 * 24 * 60 * 60 * 1000, perSubject: 1 });
  await A.multicast("x1 from A, the first survivor above the watermark", { channel });
  await wait(250);
  await B.multicast("x2 from B, doomed and in the middle", { channel });
  await wait(250);
  await C.multicast("x3 from C, above the doomed one", { channel });
  await wait(250);
  await B.multicast("x4 from B, displacing x2", { channel });
  await wait(450);

  const info = await jsm.streams.info(pluginChannelStream(space));
  const span = info.state.last_seq - info.state.first_seq + 1;
  console.log(`    stream: first_seq=${info.state.first_seq} last_seq=${info.state.last_seq} messages=${info.state.messages} span=${span} holes=${span - info.state.messages}`);

  const out = await reader.recallChannel(channel, since);
  console.log(`    recall(since=${since}) -> dropped=${out.dropped} unanswered=${out.unanswered} seqs=${JSON.stringify(out.seqs)}`);
  console.log(`    texts: ${JSON.stringify(out.messages.map(textOf))}`);

  check("CONTROL x2 really was evicted, so the loss below is real and not assumed",
    out.unanswered === false && !says(out.messages, "x2 from B, doomed"),
    { texts: out.messages.map(textOf) });
  check("CONTROL the window does not start at the hole: a survivor sits BELOW it",
    says(out.messages, "x1 from A, the first survivor"), { seqs: out.seqs });
  check("CONTROL the window does not end at the hole: a survivor sits ABOVE it",
    says(out.messages, "x3 from C, above the doomed one"), { seqs: out.seqs });
  check("CONTROL the head is contiguous, so a head-only test has nothing to report",
    out.seqs.length > 0 && out.seqs[0]! === since + 1,
    { firstReturned: out.seqs[0], since, expected: since + 1 });
  check("THE QUESTION: a loss strictly INSIDE the returned window is reported",
    out.dropped === true || out.unanswered === true,
    { dropped: out.dropped, unanswered: out.unanswered, seqs: out.seqs });

  console.log(`\nRECALL INTERIOR HOLE ${failed === 0 ? "OK ✅" : "FAILED ❌"}  (${passed} passed, ${failed} failed)`);
  console.log(`COTAL_SMOKE_SENTINEL cells=${passed + failed} passed=${passed} failed=${failed}`);
} finally {
  await close();
}
if (failed > 0) process.exitCode = 1;
