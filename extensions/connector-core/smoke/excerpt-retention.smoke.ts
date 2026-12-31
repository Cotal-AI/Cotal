/**
 * A kept excerpt costs about its own length, and its text is what it always was.
 *
 * One session keeps up to 1,024 excerpts of messages waiting for an answer and 1,024 of messages it
 * sent. V8 stores a slice as a view of the whole message and an appended string as a chain of its
 * parts, so an excerpt can hold far more memory than its text. Each cell here fills one map through
 * the shipped `AgentMessaging`, drops the messages, collects, and reads the heap that is left. The
 * text cells pin both cuts, including one inside a surrogate pair.
 *
 * Run: pnpm smoke:excerpt-retention
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { declaredChannelAccess, type CotalMessage } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { InboxItem } from "../src/agent-inbox.js";
import { AgentMessaging, type AgentMessagingDeps } from "../src/agent-messaging.js";

const { check, finish } = createSuite();
setFlagsFromString("--expose_gc");
const gc = runInNewContext("gc") as () => void;
const heap = (): number => { gc(); gc(); return process.memoryUsage().heapUsed; };

const ENTRIES = 1024;
/** Generous for one entry's ID, sender, map slot and excerpt; a kept 8 KiB message is far above it. */
const PER_ENTRY = 1_000;

function session() {
  const unanswered = new Map<string, { text?: string }>();
  let sent = 0;
  const messaging = new AgentMessaging({
    id: () => "me",
    unanswered: () => unanswered,
    settledChannelAccess: async () => declaredChannelAccess(["general"], [], "open"),
    port: () => ({
      read: {
        channelRoutingMode: () => "legacy",
        joinedChannels: () => ["general"],
      },
      publish: { multicast: async (text: string) => ({ id: `sent-${sent++}`, ts: 1, from: { id: "me", name: "me" }, parts: [{ kind: "text", text }] }) },
    }),
  } as unknown as AgentMessagingDeps);
  return { messaging, unanswered };
}
/** A direct message as the wire delivers it: its text comes out of a parsed document. */
const received = (id: string, text: string) =>
  JSON.parse(JSON.stringify({ id, kind: "dm", fromId: "peer", fromName: "peer", text })) as InboxItem;
const reply = (to: string) => ({ replyTo: to, from: { id: "peer" } }) as unknown as CotalMessage;
const body = (i: number) => `${i} `.padEnd(8_192, "message text ");

const waiting = session();
const beforeWaiting = heap();
for (let i = 0; i < ENTRIES; i++) waiting.messaging.noteDirected(received(`m-${i}`, body(i)));
const perWaiting = Math.round((heap() - beforeWaiting) / ENTRIES);
check(`${ENTRIES} unanswered 8 KiB messages keep under ${PER_ENTRY} bytes each`, waiting.unanswered.size === ENTRIES && perWaiting < PER_ENTRY, { perWaiting });

const sender = session();
await sender.messaging.send("warm up");
const beforeSent = heap();
for (let i = 0; i < ENTRIES; i++) await sender.messaging.send(body(i));
const perSent = Math.round((heap() - beforeSent) / ENTRIES);
// The warm-up is `sent-0`, so the full map holds `sent-1` to `sent-1024` and no longer the warm-up.
const quotable = Array.from({ length: ENTRIES + 1 }, (_, i) => i).filter((i) => sender.messaging.replyExcerpt(reply(`sent-${i}`), "dm") !== undefined);
check(`${ENTRIES} sent 8 KiB messages keep under ${PER_ENTRY} bytes each`, quotable.length === ENTRIES && quotable[0] === 1 && perSent < PER_ENTRY, { perSent, kept: quotable.length, oldest: quotable[0] });

const texts = {
  empty: "", short: "hello", "one byte": "café ".repeat(40), "wide characters": "漢字かな".repeat(40),
  // The 80th UTF-16 unit is the first half of the emoji, and the 120th code point is the accent.
  "a surrogate pair at the cut": `${"a".repeat(79)}😀 tail`, "a combining mark at the cut": `${"b".repeat(118)}e\u0301 tail`,
  "emoji past the cut": "😀".repeat(130),
};
for (const [name, text] of Object.entries(texts)) {
  const one = session();
  one.messaging.noteDirected(received("in", text));
  const kept = one.unanswered.get("in")?.text;
  check(`the unanswered excerpt keeps its first 80 UTF-16 units: ${name}`, kept === text.slice(0, 80), kept);
  await one.messaging.send(text);
  const points = [...text];
  const quoted = one.messaging.replyExcerpt(reply("sent-0"), "dm")?.text;
  check(`the sent excerpt keeps its first 120 code points: ${name}`, quoted === (points.length > 120 ? `${points.slice(0, 120).join("")}…` : text), quoted);
}
finish();
