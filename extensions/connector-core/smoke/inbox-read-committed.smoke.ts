/**
 * Inbox read observation reports wire ids only after their read disposition commits.
 *
 * This uses the same private buffer seam as inbox-overflow-directed.smoke.ts so each cell controls
 * the acknowledgement outcome while crossing the real drain, commit, and overflow paths.
 */
import assert from "node:assert/strict";
import type { AnycastTakeOutcome, CotalMessage, Delivery } from "@cotal-ai/core";
import { MAX_INBOX, MeshAgent, type InboxItem, type ReadCommittedEvent } from "../src/agent.js";
import { MAX_CORRELATIONS } from "../src/agent-messaging.js";
import { formatInjection } from "../src/control.js";
import { readCommittedEvent } from "../src/read-committed-event.js";
import { cotalToolSpecs } from "../src/tool-specs.js";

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

type Ack = () => "waiting" | void;
interface InboxPrivate {
  buffer(item: InboxItem, delivery: { ack: Ack }, pullOnly: boolean): void;
  settled(ack: Ack, outcome: "committed" | "failed"): void;
}
interface Harness {
  agent: MeshAgent;
  events: ReadCommittedEvent[];
  push(id: string, ack?: Ack, recvKey?: string): Ack;
  ids(): string[];
}

function harness(observe = true): Harness {
  const agent = new MeshAgent({
    name: "reader", space: "main", connector: "test", kind: "agent",
    servers: "nats://127.0.0.1:4222", tls: false, subscribe: [], allowSubscribe: [], allowPublish: [],
  });
  const events: ReadCommittedEvent[] = [];
  if (observe) agent.on("read-committed", (event: ReadCommittedEvent) => events.push(event));
  const inbox = (agent as unknown as { inboxState: InboxPrivate }).inboxState;
  const push = (id: string, ack: Ack = () => {}, recvKey = id): Ack => {
    const item: InboxItem = {
      id, recvKey, ts: Date.now(), fromId: "peer", fromName: "Peer", kind: "dm",
      mentionsMe: false, historical: false, text: id || "id-less",
    };
    inbox.buffer(item, { ack }, false);
    return ack;
  };
  const ids = () => agent.peekInbox().map((item) => item.id);
  return { agent, events, push, ids };
}

const named = (events: readonly ReadCommittedEvent[], field: keyof ReadCommittedEvent): string[] =>
  events.flatMap((event) => event[field]);

console.log("\n1. a plain exact read reports only the wire ids it commits");
{
  const h = harness();
  for (const id of ["plain-a", "plain-b", "plain-c", "plain-d"]) h.push(id);
  const result = h.agent.drainInboxDeliveries(["plain-b", "plain-d"]);
  check("the stock exact drain returns the selected two deliveries", result.items.map((item) => item.id).join(",") === "plain-b,plain-d", result);
  check("one event names exactly the two committed wire ids", h.events.length === 1 && h.events[0]!.committedIds.join(",") === "plain-b,plain-d", h.events);
  check("the plain read reports no missing handoff", named(h.events, "handedOverIds").length === 0, h.events);
  let mutationThrew = false;
  try { (h.events[0]!.committedIds as string[]).push("mutated"); } catch { mutationThrew = true; }
  check("the payload and both id lists are immutable", mutationThrew && Object.isFrozen(h.events[0]) && Object.isFrozen(h.events[0]!.committedIds) && Object.isFrozen(h.events[0]!.handedOverIds), h.events[0]);
}

console.log("\n2. overflow emits nothing for eviction and reports the id only after redelivery is read");
{
  const h = harness();
  for (let i = 0; i < MAX_INBOX; i++) h.push(`cap-${i}`);
  h.push("cap-extra");
  check("the oldest directed id was evicted unreported", !h.ids().includes("cap-0") && named(h.events, "committedIds").length === 0 && named(h.events, "handedOverIds").length === 0, h.events);
  const present = h.agent.peekInbox().map((item) => item.recvKey);
  const read = h.agent.drainInboxDeliveries(present);
  check("reading the capped inbox reports every present wire id in one event", h.events.length === 1 && h.events[0]!.committedIds.join(",") === read.items.map((item) => item.id).join(","), { events: h.events.length, items: read.items.length });
  check("the evicted id was not reported by that read", !named(h.events, "committedIds").includes("cap-0"), h.events);
  h.push("cap-0");
  h.agent.drainInboxDeliveries(["cap-0"]);
  check("the redelivered id is reported once, when read", named(h.events, "committedIds").filter((id) => id === "cap-0").length === 1, h.events);
}

console.log("\n3. confirmed handoff of an item evicted during the turn is reported separately");
{
  const h = harness();
  h.push("handoff");
  const surfaced = h.agent.peekInbox()[0]!.recvKey;
  for (let i = 0; i < MAX_INBOX; i++) h.push(`handoff-fill-${i}`);
  const result = h.agent.drainInboxDeliveries([surfaced, "handoff-fill-199"]);
  check("the surfaced delivery became a confirmed missing key", result.missingKeys.join(",") === "handoff", result);
  check("one event separates the missing handoff from the present commit", h.events.length === 1 && h.events[0]!.handedOverIds.join(",") === "handoff" && h.events[0]!.committedIds.join(",") === "handoff-fill-199", h.events);
  check("the missing handoff is not reported as an ack commit", !named(h.events, "committedIds").includes("handoff"), h.events);
}

console.log("\n4. a failed acknowledgement is returned but never observed as committed");
{
  const h = harness();
  h.push("failed", () => { throw new Error("ack failed"); });
  const result = h.agent.drainInboxDeliveries(["failed"]);
  check("the failed receive key remains in failedAckKeys", result.failedAckKeys?.join(",") === "failed", result);
  check("the failed wire id is absent from both event lists", named(h.events, "committedIds").length === 0 && named(h.events, "handedOverIds").length === 0, h.events);
}

console.log("\n5. a deferred acknowledgement is reported only when it later commits");
{
  const h = harness();
  const ack = h.push("deferred", () => "waiting");
  const result = h.agent.drainInboxDeliveries(["deferred"]);
  check("the waiting drain returns the item without a commit event", result.items.length === 1 && h.events.length === 0, { result, events: h.events });
  ((h.agent as unknown as { inboxState: InboxPrivate }).inboxState).settled(ack, "committed");
  check("the deferred wire id is reported when settlement commits", named(h.events, "committedIds").join(",") === "deferred", h.events);
}

console.log("\n6. an id-less delivery never exposes its minted receive key");
{
  const h = harness();
  h.push("", () => {}, "minted.receive.key");
  const result = h.agent.drainInboxDeliveries(["minted.receive.key"]);
  check("the id-less delivery is still read and acknowledged", result.items.length === 1 && result.items[0]!.id === "", result);
  check("neither event list names the minted key", named(h.events, "committedIds").length === 0 && named(h.events, "handedOverIds").length === 0, h.events);
}

console.log("\n7. public exact drains do not report empty or repeated requested ids");
{
  const empty = harness();
  const emptyResult = empty.agent.drainInboxDeliveries([""]);
  check("an empty requested key emits no event and names no id", emptyResult.missingKeys.join(",") === "" && empty.events.length === 0, { result: emptyResult, events: empty.events });

  const repeated = harness();
  repeated.push("repeated");
  repeated.agent.drainInboxDeliveries(["repeated", "repeated"]);
  check("a wire id requested twice appears once", repeated.events.length === 1 && repeated.events[0]!.committedIds.join(",") === "repeated" && repeated.events[0]!.handedOverIds.length === 0, repeated.events);
}

console.log("\n8. builder normalization enforces the payload contract");
{
  const overlap = readCommittedEvent(["shared"], ["shared"]);
  check("builder: an id in both inputs appears only as committed", overlap?.committedIds.join(",") === "shared" && overlap.handedOverIds.length === 0, overlap);
  const repeated = readCommittedEvent(["first", "first", "second", "first"], []);
  check("builder: repeated committed ids appear once in first-seen order", repeated?.committedIds.join(",") === "first,second" && repeated.handedOverIds.length === 0, repeated);
  check("builder: all-empty input yields no-event", readCommittedEvent(["", ""], [""]) === undefined);
}

console.log("\n9. throwing and rejecting listeners cannot alter a drain or stop later listeners");
{
  const baseline = harness(false);
  baseline.push("listener");
  const expected = baseline.agent.drainInboxDeliveries(["listener"]);
  const h = harness(false);
  h.push("listener");
  const expectedItem = expected.items.map(({ ts: _ts, ...item }) => item);
  const received: ReadCommittedEvent[] = [];
  const unhandled: unknown[] = [];
  let once = 0;
  const onUnhandled = (reason: unknown): void => { unhandled.push(reason); };
  process.on("unhandledRejection", onUnhandled);
  h.agent.on("read-committed", () => { throw new Error("observer failed"); });
  h.agent.on("read-committed", async () => { throw new Error("async observer failed"); });
  h.agent.once("read-committed", () => { once++; });
  h.agent.on("read-committed", (event: ReadCommittedEvent) => received.push(event));
  let actual: typeof expected | undefined;
  let thrown: unknown;
  try { actual = h.agent.drainInboxDeliveries(["listener"]); } catch (error) { thrown = error; }
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  process.off("unhandledRejection", onUnhandled);
  const actualItem = actual?.items.map(({ ts: _ts, ...item }) => item);
  check("the drain returns the same result as it does without the listener", thrown === undefined && JSON.stringify(actualItem) === JSON.stringify(expectedItem) && JSON.stringify(actual?.missingKeys) === JSON.stringify(expected.missingKeys) && JSON.stringify(actual?.failedAckKeys) === JSON.stringify(expected.failedAckKeys), { thrown: String(thrown), actual, expected });
  check("a later listener still receives the committed wire id", named(received, "committedIds").join(",") === "listener", received);
  check("a rejecting listener causes no unhandled rejection after two event-loop turns", unhandled.length === 0, unhandled);
  check("a once listener runs once and is then removed", once === 1 && h.agent.listenerCount("read-committed") === 3, { once, listeners: h.agent.listenerCount("read-committed") });
}

/** An agent whose connection is a stand-in: messages come in as the endpoint emits them, and a DM goes out through
 *  `cotal_dm`'s own path, which tells the inbox what it answered. */
function talker(handoff?: unknown) {
  const agent = new MeshAgent({
    name: "talker", space: "main", connector: "test", kind: "agent", role: "helper",
    servers: "nats://127.0.0.1:4222", tls: false, subscribe: [], allowSubscribe: [], allowPublish: [],
  }, {}, handoff === undefined ? {} : { handoff });
  agent.on("error", () => {});
  const peer = { card: { id: "peer", name: "Peer", kind: "agent" }, status: "idle", ts: Date.now() };
  const inner = agent as unknown as { _connected: boolean; _transportConnected: boolean; ep: Record<string, unknown> & { emit(name: string, ...args: unknown[]): void } };
  const online = (): void => { inner._connected = true; inner._transportConnected = true; };
  online();
  const sent: string[] = [];
  Object.assign(inner.ep, {
    getRoster: () => [peer],
    readPresence: async () => [peer],
    unicastAttributed: async (to: string, text: string) => { sent.push(text); return { msg: { id: `out-${sent.length}`, ts: 1, space: "main", from: { id: "talker", name: "talker" }, to, parts: [{ kind: "text", text }] }, ack: { seq: 1, duplicate: false } }; },
    stop: async () => {},
  });
  const acked: string[] = [];
  const push = (id: string, opts: { count?: number; ackWaitMs?: number; take?: () => Promise<AnycastTakeOutcome>; channel?: string } = {}): void => {
    const role = opts.take !== undefined;
    const message = { id, ts: Date.now(), space: "main", from: { id: "peer", name: "Peer" }, ...(role ? { toService: "helper" } : opts.channel ? { channel: opts.channel } : { to: agent.id }), parts: [{ kind: "text", text: `text of ${id}` }] } as CotalMessage;
    const delivery: Delivery = {
      durable: true, ack: () => { acked.push(id); }, nak: () => {}, ...(opts.take ? { take: opts.take } : {}),
      redelivery: { deliveryCount: opts.count ?? 1, ackWaitMs: opts.ackWaitMs ?? 60_000, working: () => {} },
    };
    inner.ep.emit("message", message, delivery, { historical: false, kind: role ? "anycast" : opts.channel ? "channel" : "dm" });
  };
  const peek = async (): Promise<string> => {
    const spec = cotalToolSpecs(agent.config, "test").find((tool) => tool.name === "cotal_inbox")!;
    return (await spec.run(agent, agent.config, { peek: true } as never)).text;
  };
  const answer = async (id: string): Promise<string> => {
    try { await agent.dm("Peer", `answer to ${id}`, { replyTo: id }); return "sent"; } catch (e) { return (e as Error).message; }
  };
  const waiting = () => agent.inboxPreview().map((item) => item.id);
  return { agent, sent, acked, push, peek, answer, waiting, online };
}
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 20));

console.log("\n10. an answer that names a peeked message settles it wherever its copy went");
{
  // 200 others push the peeked copy out, so the answer finds nothing buffered.
  const before = talker();
  before.push("asked");
  const shown = await before.peek();
  for (let i = 0; i < MAX_INBOX; i++) before.push(`fill-${i}`);
  const evicted = !before.waiting().includes("asked");
  const sent = await before.answer("asked");
  before.push("asked", { count: 2 });
  check("a peeked message that was pushed out and answered is acknowledged when it comes back, and not shown",
    shown.includes("text of asked") && evicted && sent === "sent" && before.acked.join() === "asked" && !before.waiting().includes("asked"), { evicted, sent, acked: before.acked });

  // It comes back first, on a copy that no peek has shown.
  const after = talker();
  after.push("asked");
  await after.peek();
  for (let i = 0; i < MAX_INBOX; i++) after.push(`fill-${i}`);
  after.push("asked", { count: 2 });
  const back = after.waiting().includes("asked");
  const late = await after.answer("asked");
  check("so is one that came back before it was answered", back && late === "sent" && after.acked.join() === "asked" && !after.waiting().includes("asked"), { back, late, acked: after.acked });

  const unseen = talker();
  unseen.push("asked");
  const blind = await unseen.answer("asked");
  check("one that no peek showed stays, answered or not", blind === "sent" && unseen.acked.length === 0 && unseen.waiting().join() === "asked", { blind, acked: unseen.acked });
}
{
  const old = talker();
  old.push("asked");
  await old.peek();
  const next = talker(JSON.parse(JSON.stringify(await old.agent.suspendForHandoff())));
  next.push("asked", { count: 2 });
  const back = next.waiting().join() === "asked";
  const sent = await next.answer("asked");
  check("a peek before a connector swap counts after it", back && sent === "sent" && next.acked.join() === "asked" && next.waiting().length === 0, { back, sent, acked: next.acked });
}
{
  // More messages than the list of peeked ones holds. The one a peek showed again last stays on it.
  const busy = talker();
  busy.push("asked");
  await busy.peek();
  busy.agent.notePeeked(Array.from({ length: MAX_CORRELATIONS - 1 }, (_, i) => `older-${i}`));
  busy.push("another");
  const shown = await busy.peek();
  const sent = await busy.answer("asked");
  check("a message shown again by the last peek counts, however many were peeked at before",
    shown.includes("text of asked") && shown.includes("text of another") && sent === "sent" && busy.acked.join() === "asked", { sent, acked: busy.acked });

  busy.push("post", { channel: "general" });
  const posted = await busy.peek();
  const kept = (await busy.agent.suspendForHandoff() as { inbox: { peekedIds: string[] } }).inbox.peekedIds;
  check("a channel post takes no place among the peeked ones, because no answer names it",
    posted.includes("text of post") && kept.includes("another") && !kept.includes("post") && kept.length === MAX_CORRELATIONS - 1, { kept: kept.slice(-3), length: kept.length });

  const state = JSON.parse(JSON.stringify(await talker().agent.suspendForHandoff())) as { inbox: { peekedIds: string[] } };
  state.inbox.peekedIds = ["", ...Array.from({ length: MAX_CORRELATIONS + 5 }, (_, i) => `peeked-${i}`)];
  const taken = (await talker(state).agent.suspendForHandoff() as typeof state).inbox.peekedIds;
  check("a connector swap hands on the newest ones up to the limit, and no empty id",
    taken.length === MAX_CORRELATIONS && !taken.includes("") && taken[0] === "peeked-5", { length: taken.length, first: taken[0] });
}
{
  let takes = 0;
  const holder = talker();
  const take = async (): Promise<AnycastTakeOutcome> => { takes++; return { taken: true }; };
  holder.push("role-task", { take, ackWaitMs: 300 });
  const shown = await holder.peek();
  await new Promise<void>((resolve) => setTimeout(resolve, 400));
  const lapsed = !holder.waiting().includes("role-task");
  holder.push("role-task", { take, count: 2 });
  const sent = await holder.answer("role-task");
  await settle();
  check("a role request whose take ran out after the peek is settled by the answer, without a second take",
    shown.includes("text of role-task") && lapsed && sent === "sent" && takes === 1 && holder.acked.join() === "role-task" && !(await holder.peek()).includes("text of role-task"), { lapsed, sent, takes, acked: holder.acked });
}
{
  const asleep = talker();
  asleep.push("asked");
  await asleep.peek();
  asleep.agent.quiesce();
  const sent = await asleep.answer("asked");
  check("an answer while the session is closed down acknowledges nothing", sent === "sent" && asleep.acked.length === 0, { sent, acked: asleep.acked });
}

console.log("\n11. a peek is no delivery to the agent's own turn");
{
  const SHOWN = "(cotal_inbox has shown you this one already) ", UNCONFIRMED = "an earlier handoff in this session was not confirmed";
  const host = talker();
  const hand = async (): Promise<string> => formatInjection(await host.agent.takeChosen("automatic", (preview) => preview)) ?? "";
  for (const id of ["dm", "post"]) host.push(id, id === "post" ? { channel: "general" } : {});
  await host.peek();
  for (const id of ["dm", "post"]) host.push(id, { count: 3, ...(id === "post" ? { channel: "general" } : {}) });
  const again = await host.peek();
  check("a message that the broker repeats after a peek carries no word of a failed handoff in the next peek", again.includes("text of dm") && again.includes("text of post") && !again.includes("redelivery"), again);
  const first = await hand();
  check("nor when it is handed over, which says that a peek has shown it", first.includes(`${SHOWN}text of dm`) && first.includes(`${SHOWN}text of post`) && !first.includes("redelivery"), first);
  host.push("dm", { count: 4 });
  const second = await hand();
  check("after a handover that nothing confirmed, both are said", second.includes(`delivery 4: ${UNCONFIRMED}) ${SHOWN}text of dm`), second);

  // The peek waits for a take. Meanwhile others push out the message it is about to show, and the broker repeats that one.
  const replaced = talker();
  replaced.push("dm");
  replaced.push("role-task", { take: async () => {
    for (let i = 0; i < MAX_INBOX; i++) replaced.push(`fill-${i}`);
    replaced.agent.drainInboxDeliveries(["fill-0", "fill-1"]);
    replaced.push("dm", { count: 2 });
    return { taken: true };
  } });
  const seen = await replaced.peek();
  const copy = formatInjection(replaced.agent.inboxPreview().filter((item) => item.id === "dm")) ?? "";
  check("a copy that took the place of the shown one during the peek says so as well",
    seen.includes("text of role-task") && seen.includes("] text of dm") && copy.includes(`${SHOWN}text of dm`), { seen: seen.slice(0, 400), copy });

  // The connector is swapped, so its successor gets a copy of its own.
  const next = talker(JSON.parse(JSON.stringify(await host.agent.suspendForHandoff())));
  next.push("dm", { count: 5 });
  const text = formatInjection(next.agent.inboxPreview()) ?? "";
  check("a direct message that a peek had shown says so in the connector's next version too", text.includes(`prior model handoff unknown) ${SHOWN}text of dm`), text);
}

console.log(`\ninbox read committed: ${pass} cells OK, ${failures.length} failed`);
if (failures.length) assert.fail(`inbox read committed: ${failures.length} cell(s) failed\n  - ${failures.join("\n  - ")}`);
