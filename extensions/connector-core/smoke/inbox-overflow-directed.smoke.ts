/**
 * A peer flooding a channel must not be able to silence directed mail.
 *
 * The overflow valve sacrifices `pullOnly` entries first. Live mentions still bypass that tier,
 * and `mentionsMe` comes from the payload `mentions` field, which the code itself calls forgeable.
 * A hostile peer stamping the victim's name on every flooded message made
 * none of its traffic pull-only, so `findIndex` returned -1 and eviction fell through to index 0 -
 * the OLDEST entry, i.e. the DM that had been waiting longest. It was spliced out and `ack()`ed
 * without being marked handled, so JetStream never redelivered it: silent, unrecoverable loss (#791).
 *
 * Plain ambient channel traffic at volume did the same thing with no forgery at all.
 *
 * This suite crosses the real valve. The suite shipped with #776 buffered 120 items against a
 * MAX_INBOX of 200, so it never reached the overflow path it was meant to cover.
 */
import assert from "node:assert/strict";
import { MAX_INBOX, MeshAgent } from "../src/agent.js";
import type { InboxItem } from "../src/agent.js";

let pass = 0;
const failures: string[] = [];
const check = (name: string, cond: boolean, extra?: unknown): void => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
    return;
  }
  const detail = `${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`;
  failures.push(detail);
  console.log(`  ✗ ${detail}`);
};

interface Harness {
  agent: MeshAgent;
  acked: Set<string>;
  push: (item: Partial<InboxItem> & { id: string }, opts?: { pullOnly?: boolean }) => void;
  ids: () => string[];
}

function harness(): Harness {
  const agent = new MeshAgent({
    name: "victim", space: "main", connector: "test", kind: "agent",
    servers: "nats://127.0.0.1:4222", tls: false, subscribe: [], allowSubscribe: [], allowPublish: [],
  });
  const acked = new Set<string>();
  const push: Harness["push"] = (partial, opts) => {
    const item = {
      kind: "channel",
      channel: "team.noise",
      from: "flooder",
      text: "x",
      mentionsMe: false,
      historical: false,
      // The ingest seam mints recvKey (= the wire id for real ids) before buffer() ever sees an
      // item; fabricating below that seam means carrying the invariant here too.
      recvKey: partial.id,
      ...partial,
    } as InboxItem;
    // Reach the private valve directly: this suite grades eviction, not ingest classification.
    ((agent as unknown as { inboxState: unknown }).inboxState as unknown as { buffer: (i: InboxItem, d: { ack: () => void }, p: boolean) => void }).buffer(
      item,
      { ack: () => acked.add(item.id) },
      opts?.pullOnly ?? (item.kind === "channel" && item.historical),
    );
  };
  const ids = () =>
    ((agent as unknown as { inboxState: unknown }).inboxState as unknown as { inbox: { item: InboxItem }[] }).inbox.map((p) => p.item.id);
  return { agent, acked, push, ids };
}

console.log("\n1. the attack: a forged-mention flood must not evict a waiting DM");
{
  const h = harness();
  h.push({ id: "dm-1", kind: "dm", channel: "", fromId: "colleague", text: "the answer is 4" });
  // Every flooded message claims to mention the victim, so none of it is pullOnly.
  for (let i = 0; i < 400; i++) h.push({ id: `flood-${i}`, mentionsMe: true, historical: false });

  check("the inbox stayed bounded", h.ids().length <= MAX_INBOX, h.ids().length);
  check("the waiting DM is STILL PRESENT after the flood", h.ids().includes("dm-1"));
  check("the waiting DM was never acked (redelivery stays possible)", !h.acked.has("dm-1"));
}

console.log("\n2. the no-forgery case: plain live ambient channel traffic at volume");
{
  const h = harness();
  h.push({ id: "dm-2", kind: "dm", channel: "", fromId: "colleague", text: "ping" });
  for (let i = 0; i < 400; i++) h.push({ id: `ambient-${i}` });

  check("the DM survives ordinary ambient volume", h.ids().includes("dm-2"));
  check("the DM was not acked", !h.acked.has("dm-2"));
}

console.log("\n3. anycast is directed too and gets the same protection");
{
  const h = harness();
  h.push({ id: "any-1", kind: "anycast", channel: "", fromId: "dispatcher", text: "claim me" });
  for (let i = 0; i < 300; i++) h.push({ id: `f-${i}`, mentionsMe: true, historical: false });

  check("an anycast task survives a mention-forged flood", h.ids().includes("any-1"));
  check("the anycast task was not acked", !h.acked.has("any-1"));
}

console.log("\n4. channel ambient is still what gets sacrificed, and is still acked");
{
  const h = harness();
  for (let i = 0; i < 260; i++) h.push({ id: `c-${i}` });

  check("the inbox is capped", h.ids().length === MAX_INBOX, h.ids().length);
  check("evicted channel traffic WAS acked (replaying it is the history flood)", h.acked.size === 60, h.acked.size);
  check("the oldest channel items are the ones dropped", !h.ids().includes("c-0"));
}

console.log("\n5. pull-only backlog is still sacrificed before anything else");
{
  const h = harness();
  h.push({ id: "keep-live", text: "live ambient" });
  for (let i = 0; i < 250; i++) h.push({ id: `hist-${i}`, historical: true });

  check("a live channel item outlives historical backlog", h.ids().includes("keep-live"));
  check("historical backlog absorbed the eviction", h.acked.size > 0);
}

console.log("\n6. an all-directed inbox still bounds memory (no attacker advantage)");
{
  const h = harness();
  for (let i = 0; i < 260; i++) h.push({ id: `dm-${i}`, kind: "dm", channel: "", fromId: "peer" });

  check("the inbox is still capped when everything is directed", h.ids().length === MAX_INBOX, h.ids().length);
  check(
    "sacrificed DMs are NOT acked, so the broker can redeliver them",
    h.acked.size === 0,
    [...h.acked].slice(0, 3),
  );
}

console.log("\n7. the in-flight ceiling refuses all-or-nothing, and a refused DM is still not lost");
{
  // holdInFlight caps at MAX_IN_FLIGHT. A flood can exhaust that ceiling, at which point the guard
  // refuses a whole batch and the caller must not surface it. The contract is a DEFERRAL, so the
  // messages must still be buffered and un-acked; a refusal that also dropped them would turn a
  // protection into the very loss it exists to prevent (audit finding 2 on #776).
  const h = harness();
  const held: string[] = [];
  for (let i = 0; i < 420; i++) {
    const id = `hold-${i}`;
    h.push({ id, kind: "dm", channel: "", fromId: "peer" });
    held.push(id);
  }
  const agent = h.agent as unknown as { holdInFlight: (ids: readonly string[]) => boolean };
  const first = agent.holdInFlight(held.slice(0, 300));
  const past = agent.holdInFlight(held.slice(300));
  check("a batch within the ceiling is held", first === true);
  check("a batch that would cross the ceiling is refused whole", past === false);
  check(
    "the refused DMs were NOT acked - refusal is a deferral, not a drop",
    !held.slice(300).some((id) => h.acked.has(id)),
  );
}

console.log("\n8. what a running turn holds does not use up the room of what arrives meanwhile");
{
  const h = harness();
  const turn = Array.from({ length: MAX_INBOX }, (_, i) => `turn-${i}`);
  for (const id of turn) h.push({ id, mentionsMe: true });
  const agent = h.agent as unknown as { holdInFlight: (ids: readonly string[]) => boolean; omittedChannelPosts: number };
  check("instrument: the turn holds a full inbox", agent.holdInFlight(turn) && h.ids().length === MAX_INBOX);
  h.push({ id: "new-mention", mentionsMe: true });
  h.push({ id: "new-dm", kind: "dm", channel: "", fromId: "peer" });
  check("a new mention and a new DM stay in the inbox", h.ids().includes("new-mention") && h.ids().includes("new-dm"), h.ids().slice(-3));
  check("nothing is dropped for them", h.acked.size === 0 && agent.omittedChannelPosts === 0, { acked: h.acked.size, omitted: agent.omittedChannelPosts });
  for (let i = 0; i < 300; i++) h.push({ id: `late-${i}` });
  check("held and waiting messages together stay within the in-flight ceiling", h.ids().length === MAX_INBOX * 2, h.ids().length);
  check("and the turn's own messages are all still there", turn.every((id) => h.ids().includes(id)) && !turn.some((id) => h.acked.has(id)));
}

console.log("\n9. nor the room of a message that focus mode catches up on");
{
  // Recall reads a message back out of the channel's stream; one without an id goes back into the inbox.
  const catchUp = async (hold: boolean) => {
    const h = harness();
    const turn = Array.from({ length: MAX_INBOX }, (_, i) => `turn-${i}`);
    for (const id of turn) h.push({ id, mentionsMe: true });
    if (hold) h.agent.holdInFlight(turn);
    const missed = { id: "", ts: Date.now(), channel: "team", from: { id: "peer", name: "peer", role: "worker" }, parts: [{ kind: "text", text: "missed" }] };
    (h.agent as unknown as { ep: unknown }).ep = {
      card: { name: "victim" }, joinedChannels: () => ["team"], channelRoutingMode: () => "legacy",
      recallChannel: async () => ({ messages: [missed], seqs: [7], dropped: false, unanswered: false }),
    };
    Object.assign((h.agent as unknown as { inboxState: object }).inboxState, { _attention: "focus", focusSince: 1 });
    const { droppedChannels } = await h.agent.recallAmbient();
    return { back: h.agent.inboxPreview().some((item) => item.text === "missed"), droppedChannels };
  };
  const held = await catchUp(true), waiting = await catchUp(false);
  check("beside a turn that holds 200 messages it comes back, and the channel is not reported", held.back && held.droppedChannels.length === 0, held);
  check("with 200 messages still waiting it stays in the stream, and the channel is reported", !waiting.back && waiting.droppedChannels.length === 1, waiting);
}

console.log(`\ninbox overflow directed: ${pass} cells OK, ${failures.length} failed`);
if (failures.length) {
  assert.fail(`inbox overflow directed: ${failures.length} cell(s) failed\n  - ${failures.join("\n  - ")}`);
}
