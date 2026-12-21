/**
 * Inbox read observation reports wire ids only after their read disposition commits.
 *
 * This uses the same private buffer seam as inbox-overflow-directed.smoke.ts so each cell controls
 * the acknowledgement outcome while crossing the real drain, commit, and overflow paths.
 */
import assert from "node:assert/strict";
import { MAX_INBOX, MeshAgent, type InboxItem, type ReadCommittedEvent } from "../src/agent.js";
import { readCommittedEvent } from "../src/read-committed-event.js";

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

console.log(`\ninbox read committed: ${pass} cells OK, ${failures.length} failed`);
if (failures.length) assert.fail(`inbox read committed: ${failures.length} cell(s) failed\n  - ${failures.join("\n  - ")}`);
