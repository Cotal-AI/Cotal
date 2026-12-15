/**
 * The dashboard lists and backfills CHAT, and an agent's event channel is not chat.
 *
 * WHAT THE DEFECT WAS. `/api/channels` and `/api/activity` both walked `listChannels()` with no
 * classifier: the sidebar listed one row per agent that has ever run, the graph page grew a hub node
 * for each, and the activity route pulled every event channel's history across the link and then
 * merged it into a global top-N nobody reading chat asked for. `listChannels()` derives a row from
 * every retained concrete subject and the chat stream caps per subject rather than by age, so those
 * rows never age out: the cost scales with the number of agents ever run.
 *
 * THE CLAIM THIS SUITE EXISTS TO MAKE IS ABOUT ORDER, NOT ABOUT OUTPUT. Filtering the merged result
 * would produce the same JSON while still moving every byte. So the load-bearing cell is not "no
 * event channel appears in the answer" but "no event channel was ever ASKED FOR", and the mock
 * records exactly that. A suite that only checked the output would pass against the version this
 * change replaces.
 *
 * WHERE "ASKED FOR" LIVES SINCE #1210. All of chat is one read of one stream, so the classifier now
 * decides that read's FILTER SET rather than which of seventy reads to issue. The evidence is the
 * same and the mock records the same thing: the exact channel list handed to the read. An event
 * channel left out of that list is dropped by the broker and never crosses the link.
 *
 * IT USES THE REAL CLASSIFIER, NOT A LOCAL PREFIX TEST. `isEventChannel` is a full derivation rather
 * than `startsWith("events.")`, and the difference is a silent chat loss: a human channel called
 * `events.standup` is not principal-shaped, so it must stay in the sidebar. Those near-misses are in
 * the fixture data below and asserted in both directions, because a filter that is too eager deletes
 * a person's messages from the view they were sent to.
 *
 * WHAT IS DELIBERATELY NOT FILTERED is asserted here too. `/api/channels/<name>/history` (a caller
 * naming an event channel gets it, or the surface could render a frame it could never fetch) is
 * pinned as SOURCE-SHAPE cells and labelled as such, because the request handler is a closure inside
 * `web()` and no seam reaches it. Stated as the weaker evidence it is, so a later reader does not
 * mistake it for a behavioural test. The live tap is a behavioural cell over `classifyTap`: it sends
 * an agent's frames only to the feeds watching that agent, so a frame is never a `message`, and it
 * uses the same derivation, so the near-miss names still are.
 *
 * Run: pnpm smoke:web-events-filter
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CotalMessage } from "@cotal-ai/core";
import { chatStream, chatSubject, eventChannelPrincipal, HISTORY_READERS, historyReaderConsumer } from "@cotal-ai/core";
import { fixedReaderActivity } from "../src/web-read.js";
import { activityBackfill, chatOnly, classifyTap, type ActivitySource } from "../src/web.js";

const here = dirname(fileURLToPath(import.meta.url));

let cells = 0;
let failed = 0;
const ok = (name: string, cond: boolean, detail?: unknown) => {
  cells++;
  if (cond) return;
  failed++;
  console.log(`  x FAIL  ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
};

// The channel list a real mesh hands back once a few agents have run: two channels a human talks on,
// three per-agent event channels, and the two near-misses a bare prefix test also swallowed.
const CHANNELS = [
  { channel: "general", messages: 12 },
  { channel: "fix-lane", messages: 4 },
  { channel: "events.local.alice", messages: 900 },
  { channel: "events.local.bob", messages: 850 },
  { channel: "events.acme.carol", messages: 77 },
  { channel: "events.standup", messages: 3 },
  { channel: "events.my-team.notes", messages: 2 },
];
const EVENT_CHANNELS = ["events.local.alice", "events.local.bob", "events.acme.carol"];
const KEPT = ["general", "fix-lane", "events.standup", "events.my-team.notes"];

let n = 0;
const msg = (channel: string, ts: number): CotalMessage =>
  ({
    id: `m${++n}`,
    ts,
    space: "filter-test",
    from: { id: "ID_A", name: "alice", role: "agent" },
    parts: [{ kind: "text", text: `on ${channel}` }],
    channel,
  }) as CotalMessage;

/** Records the channel list history was ASKED for. That list is the order-of-operations evidence. */
class Source implements ActivitySource {
  readonly historyAsked: string[] = [];
  readonly limitsSeen: number[] = [];
  historyCalls = 0;
  batch?: number;
  dmAsked = 0;
  constructor(private readonly rows = CHANNELS) {}
  async listChannels() {
    return this.rows.map((r) => ({ ...r }));
  }
  async multiChannelHistory(channels: readonly string[], opts: { limit: number; batch?: number }): Promise<{ channel: string; msg: CotalMessage }[]> {
    this.historyCalls++;
    this.batch = opts.batch;
    this.historyAsked.push(...channels);
    this.limitsSeen.push(opts.limit);
    // Two messages per channel, timestamps spread so the merge order is observable. The tag comes
    // from the read, as it does in production from the delivered subject.
    return channels.flatMap((channel, i) => {
      const base = 1000 + (i + 1) * 10;
      return [{ channel, msg: msg(channel, base) }, { channel, msg: msg(channel, base + 1) }];
    });
  }
  async dmHistory(opts: { limit: number }): Promise<CotalMessage[]> {
    this.dmAsked++;
    this.limitsSeen.push(opts.limit);
    return [msg("dm", 5000)];
  }
}

console.log("web-events-filter smoke");

// ── 1. the classifier, in both directions ────────────────────────────────────────────────────────
{
  const kept = chatOnly(CHANNELS).map((c) => c.channel);
  ok("1.1 every per-agent event channel is dropped", EVENT_CHANNELS.every((c) => !kept.includes(c)), kept);
  ok("1.2 the chat channels are kept", kept.includes("general") && kept.includes("fix-lane"));
  ok("1.3 `events.standup` STAYS: prefix-shaped, not principal-shaped", kept.includes("events.standup"));
  ok("1.4 `events.my-team.notes` STAYS: a hyphen is not an owner token", kept.includes("events.my-team.notes"));
  ok("1.5 exactly the expected set, no more and no fewer", JSON.stringify(kept) === JSON.stringify(KEPT), kept);
  ok("1.6 order is preserved", kept[0] === "general");

  // CONTROL. Without this, 1.3 and 1.4 could pass against a filter that is simply broken, and the
  // whole point of using the derivation over a prefix test would be unmeasured.
  const naive = CHANNELS.filter((c) => !c.channel.startsWith("events.")).map((c) => c.channel);
  ok("1.7 CONTROL: a bare prefix test would have deleted both near-misses", naive.length === 2 && !naive.includes("events.standup"), naive);

  ok("1.8 an empty list yields an empty list", chatOnly([]).length === 0);
}

// ── 2. the backfill asks only for chat, and asks BEFORE it merges ────────────────────────────────
{
  const src = new Source();
  const page = await activityBackfill(src, 200);
  const out = page.entries;

  ok("2.0 the page is complete: every source answered inside the deadline",
    page.partial === false && page.read === page.of && page.missing.length === 0, page);
  ok("2.1 no event channel was ever ASKED for", EVENT_CHANNELS.every((c) => !src.historyAsked.includes(c)), src.historyAsked);
  ok("2.2 history was asked for exactly the chat channels", JSON.stringify(src.historyAsked) === JSON.stringify(KEPT), src.historyAsked);
  ok("2.3 four channels named, not seven", src.historyAsked.length === 4, src.historyAsked.length);
  ok("2.3b and ONE read carries all four, not one read per channel", src.historyCalls === 1, src.historyCalls);
  ok("2.4 the limit is passed down", src.limitsSeen.every((l) => l === 200));
  ok("2.5 DM history is still read", src.dmAsked === 1);

  const chatRows = out.filter((e) => e.mode === "chat") as { mode: "chat"; channel: string; msg: CotalMessage }[];
  ok("2.6 no event-channel message reaches the feed", chatRows.every((e) => !EVENT_CHANNELS.includes(e.channel)));
  ok("2.7 chat rows are tagged by the READ, not by the payload's own claim", chatRows.every((e) => e.channel === e.msg.channel));
  ok("2.8 DMs are merged as unicast", out.some((e) => e.mode === "unicast"));
  ok("2.9 oldest first", out.every((e, i) => i === 0 || out[i - 1].msg.ts <= e.msg.ts));
  ok("2.10 the DM is newest, so it survives the cap", out[out.length - 1]?.mode === "unicast");
}

// A dashboard with a fixed, named-reader credential must use filter-bearing creates.
{
  const space = "filter-test", reader = "testreader", create = `$JS.API.CONSUMER.CREATE.${chatStream(space)}`;
  const route = (i: number, channel: string) => `${create}.${historyReaderConsumer(reader, i)}.${chatSubject(space, "*", "*", channel)}`;
  const allow = Array.from({ length: HISTORY_READERS }, (_, i) => route(i, ">"));
  const deny = Array.from({ length: HISTORY_READERS }, (_, i) => route(i, "fix-lane"));
  const src = new Source();
  const page = await activityBackfill(fixedReaderActivity(src, space, { sub: reader, nats: { pub: { allow, deny } } }), 200);
  ok("named reads omit a denied channel before requesting history", !page.partial && JSON.stringify(src.historyAsked) === JSON.stringify(KEPT.filter(c => c !== "fix-lane")), src.historyAsked);
  ok("named channels use single-filter creates even when several are readable", src.batch === 1, src.batch);
  ok("the ordinary unfiltered reader keeps its combined read", fixedReaderActivity(src, space, { sub: reader, nats: { pub: { allow: [create] } } }) === src);
  const inconsistent = new Source();
  const partial = await activityBackfill(fixedReaderActivity(inconsistent, space, { sub: reader, nats: { pub: { allow: [route(0, "general")] } } }), 200);
  ok("inconsistent reader slots do not produce a successful incomplete chat page", partial.missing.includes("chat") && inconsistent.historyCalls === 0 && inconsistent.dmAsked === 1, partial.missing);
}

// ── 3. the cap keeps the NEWEST, which is what a top-N means ─────────────────────────────────────
{
  const src = new Source();
  const out = (await activityBackfill(src, 3)).entries;
  ok("3.1 capped to the limit", out.length === 3, out.length);
  ok("3.2 and it is the newest three, not the first three", out[out.length - 1]?.mode === "unicast");
}

// ── 4. a mesh with nothing but event channels ────────────────────────────────────────────────────
{
  const src = new Source(EVENT_CHANNELS.map((channel) => ({ channel, messages: 10 })));
  const out = (await activityBackfill(src, 200)).entries;
  ok("4.1 no channel is named to the read at all", src.historyAsked.length === 0, src.historyAsked);
  ok("4.2 the feed is DMs only, not an error", out.every((e) => e.mode === "unicast"));
}

// ── 5. what is NOT filtered ─────────────────────────────────────────────────────────────────────
// 5.1 to 5.3 are SOURCE-SHAPE claims, weaker evidence than the cells above, and labelled so: the
// request handler is a closure inside `web()`, so these read the shipped source instead of issuing
// a request. 5.4 calls the tap's classifier.
{
  const src = readFileSync(join(here, "..", "src", "web.ts"), "utf8");
  // The declaration plus two call sites: the channel list and the activity backfill. Every mention
  // of the name is counted, so a third use moves the count however it is spelled, an alias
  // included. A third call site is a behaviour change this cell should force someone to look at.
  const mentions = src.split("chatOnly").length - 1;
  ok("5.1 SOURCE-SHAPE: chatOnly has exactly two call sites", mentions === 3, mentions);

  // The GET-only guard shares the path predicate. Match the handler through its name extraction
  // and stop at its own closing brace, not an inner block's.
  const routeStart = src.indexOf(
    '\n    if (path.startsWith("/api/channels/") && path.endsWith("/history")) {\n      const name = channelNameFromPath(',
  );
  const routeEnd = src.indexOf("\n    }\n", routeStart);
  const routeBody = routeStart < 0 || routeEnd < 0 ? "" : src.slice(routeStart, routeEnd);
  const returnsPage = routeBody.includes("json(res, page)");
  ok("5.2 SOURCE-SHAPE: the by-name history route applies no filter", returnsPage && !routeBody.includes("chatOnly"), routeBody.slice(-300));
  ok("5.3 SOURCE-SHAPE: it still serves whatever channel is named", returnsPage && routeBody.includes("channelHistory(name,"));

  // Every channel in the fixture, as the live tap would receive it on the chat plane. An event
  // channel is published by its own principal, since the tap drops a frame from anyone else; a
  // near-miss name has no principal, and alice publishes it.
  const tapped = Object.fromEntries(CHANNELS.map(({ channel }) => {
    const by = eventChannelPrincipal(channel) ?? { owner: "local", actor: "alice" };
    return [channel, classifyTap(chatSubject("filter-test", by.owner, by.actor, channel), msg(channel, 1))?.event];
  }));
  ok("5.4 the live tap sends a frame on a principal-shaped channel as no `message`, and the near-miss names as `message`",
    EVENT_CHANNELS.every((c) => tapped[c] === "agent-frame") && KEPT.every((c) => tapped[c] === "message"), tapped);
}

console.log(`web-events-filter smoke: ${cells - failed} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
