import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { mock } from "node:test";
import {
  AGENT_QUEUE_MOVE_INPUT_SCHEMA, AGENT_QUEUE_ORDER_MAX, AGENT_QUEUE_OUTPUT_SCHEMA, AGENT_SENT_OUTPUT_SCHEMA,
  AGENT_TURN_NOW_R13_INPUT_SCHEMA, AGENT_TURN_OUTPUT_SCHEMA, queueMoveDefect, queueOrderDefect,
  type EpPrincipalServeContext, type QueueMoveInput, type QueueMoveOutput, type QueueOutput, type SentOutput,
} from "@cotal-ai/core";
import { createCommandLane, MAX_QUEUED_COMMANDS, type CommandLane } from "../src/agent-commands.js";
import { createSentStore, SENT_SEQ_RESERVE } from "../src/sent-store.js";

const launch = { id: "a".repeat(26), target: "command" as const, name: "launch" };
let counter = 0;
const key = () => `queue-test-${String(++counter).padStart(10, "0")}`;

function fixture(opts: { launch?: boolean; held?: boolean; seqMax?: number; authed?: boolean; asleep?: () => boolean } = {}) {
  let blocked = opts.held ?? false;
  let failPublish = false;
  let onPublish: (() => void) | undefined;
  let running: unknown;
  let finishStop: (() => void) | undefined;
  const taken: string[] = [];
  const store = createSentStore({
    authed: opts.authed ?? true,
    ...(opts.seqMax === undefined ? {} : { seqMax: opts.seqMax }),
    changed() { onPublish?.(); if (failPublish) throw new Error("presence write failed"); },
  });
  const lane = createCommandLane({
    targets: new Set(["command"]), list: async () => [], dispatch: async () => { taken.push(launch.id); },
    turn: async (turn) => { taken.push(turn.id!); }, unsupported: () => blocked ? "not ready" : undefined,
    running: () => running,
    interrupt: () => new Promise<"idle">((resolve) => { finishStop = () => resolve("idle"); }),
  }, () => {}, opts.launch ? launch : undefined, store.serves ? store : undefined, opts.asleep);
  return {
    lane, store, taken, ready: (ready: boolean) => { blocked = !ready; },
    run: () => { running = "running"; }, stop: () => { running = undefined; finishStop?.(); },
    failPublish: (callback?: () => void) => { onPublish = callback; failPublish = true; },
    restorePublish: () => { onPublish = undefined; failPublish = false; },
  };
}

function context(args: Record<string, unknown>, id: string, actor: string): EpPrincipalServeContext {
  return {
    request: { id, args, deadlineMs: 20_000 }, receivedAtMonotonicMs: performance.now(),
    principal: { owner: "owner", actor: "agent", uid: "process", runtimeId: "runtime" },
    caller: { owner: "owner", actor, uid: actor }, authority: "owner",
  } as EpPrincipalServeContext;
}

function invoke<T>(lane: Pick<CommandLane, "handlers">, name: string, args: Record<string, unknown> = {}, id = key(), actor = "web"): T {
  const handler = lane.handlers.find((entry) => entry.command === name);
  assert.ok(handler, name);
  return handler.handler(context(args, id, actor)) as T;
}

const order = (lane: CommandLane) => invoke<QueueOutput>(lane, "queue");
const turn = (lane: CommandLane) => invoke<{ id: string }>(lane, "turn", { text: "waiting" }).id;
const move = (lane: CommandLane, input: QueueMoveInput, envelope?: string, actor?: string) =>
  invoke<QueueMoveOutput>(lane, "queue-move", input, envelope, actor);
const ids = (out: QueueOutput) => out.order.map((entry) => entry.id);
const refuses = (code: string, detail?: unknown) => (error: unknown) => {
  const got = error as { code: string; outcome: string; details?: unknown[] };
  return got.code === code && got.outcome === "not-executed" && (detail === undefined || JSON.stringify(got.details) === JSON.stringify([detail]));
};

assert.deepEqual(AGENT_QUEUE_OUTPUT_SCHEMA.properties.runtime, AGENT_SENT_OUTPUT_SCHEMA.properties.runtime);
assert.deepEqual(AGENT_QUEUE_OUTPUT_SCHEMA.properties.held, AGENT_TURN_OUTPUT_SCHEMA.properties.id);
assert.deepEqual(AGENT_QUEUE_MOVE_INPUT_SCHEMA.oneOf[0]!.properties.key, AGENT_TURN_NOW_R13_INPUT_SCHEMA.properties.key);
assert.equal(AGENT_QUEUE_ORDER_MAX, MAX_QUEUED_COMMANDS);
assert.equal(SENT_SEQ_RESERVE, 293);

{
  const { lane, store, taken, failPublish, restorePublish } = fixture({ launch: true });
  const first = turn(lane), second = turn(lane), third = turn(lane);
  const base = order(lane);
  assert.equal(base.held, undefined);
  assert.deepEqual(base.order[0], { id: launch.id, kind: "command", launch: true });
  assert.equal(queueOrderDefect(base), undefined);
  assert.equal([...lane.handlers, ...store.handlers].filter((h) => h.command === "queue").length, 1);
  const input = { id: third, to: "front", key: key() } as const;
  let replay: QueueMoveOutput | undefined;
  failPublish(() => { replay = move(lane, input, "first"); });
  const receipt = move(lane, input, "first");
  restorePublish();
  assert.deepEqual(replay, receipt);
  assert.equal(queueMoveDefect(receipt, input), undefined);
  assert.deepEqual(ids(receipt), [launch.id, third, first, second]);
  assert.equal(receipt.seq, base.seq + 1);
  const sent = invoke<SentOutput>(store, "sent");
  assert.equal(sent.seq, receipt.seq);
  assert.deepEqual(sent.items.map((row) => row.id), [launch.id, first, second, third]);
  assert.equal(move(lane, { ...input, key: key() }).seq, receipt.seq);
  assert.throws(() => move(lane, { ...input, key: key() }, "first"), refuses("bad-request"));
  assert.throws(() => move(lane, { ...input, to: "back" }, "first"), refuses("bad-request"));
  assert.deepEqual(move(lane, input, "first"), receipt);
  assert.deepEqual(move(lane, input, "alias"), receipt);
  assert.throws(() => move(lane, { ...input, to: "back" }, "other"), refuses("bad-request", { kind: "ai.cotal.agent.turn-now-key-conflict", heldId: third }));
  assert.deepEqual(ids(move(lane, { id: first, before: third, key: key() }, "first", "another")), [launch.id, first, third, second]);
  assert.deepEqual(move(lane, input, "alias"), receipt);
  assert.throws(() => move(lane, { id: first, before: launch.id, key: key() }), refuses("failed-precondition"));
  await lane.dispatchNext();
  await lane.dispatchNext();
  assert.deepEqual(taken, [launch.id, first]);
  const afterTake = order(lane);
  assert.throws(() => move(lane, { id: first, to: "back", key: key() }), refuses("conflict", { kind: "ai.cotal.agent.command-state", id: first, state: { kind: "started" } }));
  assert.deepEqual(order(lane), afterTake);
  assert.throws(() => move(lane, { id: first, before: "z".repeat(26), key: key() }), refuses("not-found"));
}

{
  mock.timers.enable({ apis: ["setInterval", "Date"] });
  const { lane, ready, run, stop } = fixture({ launch: true, held: true });
  const held = order(lane);
  assert.equal(held.held, launch.id);
  assert.deepEqual(held.order, []);
  ready(true);
  mock.timers.tick(250);
  mock.timers.reset();
  assert.equal(order(lane).seq, held.seq + 1);
  assert.equal(order(lane).order[0]?.launch, true);
  const first = turn(lane), second = turn(lane), third = turn(lane);
  assert.deepEqual(ids(move(lane, { id: third, to: "front", key: key() })), [launch.id, third, first, second]);
  run();
  const before = order(lane).seq;
  const pending = invoke<Promise<unknown>>(lane, "turn-now", { id: second, key: key() });
  assert.equal(order(lane).seq, before + 1);
  assert.deepEqual(order(lane).order[0], { id: second, kind: "turn", now: true });
  assert.throws(() => move(lane, { id: third, before: second, key: key() }), refuses("failed-precondition"));
  assert.throws(() => move(lane, { id: second, to: "back", key: key() }), refuses("unavailable"));
  stop();
  await pending;
  await invoke<Promise<unknown>>(lane, "turn-now", { id: second, key: key() });
  assert.equal(order(lane).seq, before + 1);
  invoke(lane, "command-cancel", { id: third });
  assert.equal(order(lane).seq, before + 2);
  lane.close();
  assert.deepEqual(order(lane).order, []);
  assert.equal(order(lane).seq, before + 5);
  assert.throws(() => move(lane, { id: second, to: "back", key: key() }), refuses("unavailable"));
}

{
  const { lane } = fixture({ seqMax: 295 });
  const first = turn(lane), second = turn(lane);
  assert.throws(() => move(lane, { id: second, to: "front", key: key() }), refuses("resource-exhausted", { kind: "ai.cotal.agent.queue-limit", limit: "sequence" }));
  assert.equal(move(lane, { id: first, to: "front", key: key() }).seq, 2);
  await invoke<Promise<unknown>>(lane, "turn-now", { id: second, key: key() });
  assert.equal(order(lane).seq, 3);
  const unlisted = fixture({ launch: true, seqMax: 293 });
  assert.deepEqual(order(unlisted.lane).order, []);
  assert.equal(order(unlisted.lane).held, undefined);
  await unlisted.lane.dispatchNext();
  assert.deepEqual(unlisted.taken, [launch.id]);
}

{
  const { lane, ready } = fixture();
  const id = turn(lane);
  const input = { id, to: "front", key: key() } as const;
  const first = move(lane, input, "first");
  ready(false);
  assert.deepEqual(move(lane, input, "first"), first);
  assert.throws(() => move(lane, { ...input, key: key() }), refuses("unimplemented"));
  assert.throws(() => move(lane, { id, before: id, key: key() }), refuses("bad-request"));
  ready(true);
  for (let i = 1; i < 128; i++) move(lane, { ...input, key: key() });
  assert.deepEqual(move(lane, input), first);
  assert.throws(() => move(lane, { ...input, id: "z".repeat(26), key: key() }), refuses("resource-exhausted", { kind: "ai.cotal.agent.queue-limit", limit: "keys" }));
  const open = fixture({ authed: false });
  assert.throws(() => order(open.lane), refuses("unimplemented"));
  assert.throws(() => move(open.lane, input), refuses("unimplemented"));
  assert.throws(() => move(open.lane, input, "self", "agent"), refuses("permission-denied"));
}

{
  // A connector closes the lane while the agent stays connected: a repeat of a bound move still gets
  // its first answer, and a new move is refused with the lane's reason.
  let close!: (reason: string) => void;
  const store = createSentStore({ authed: true, changed() {} });
  const lane = createCommandLane({
    targets: new Set(["command"]), list: async () => [], dispatch: async () => {}, turn: async () => {},
    closer: (c) => { close = c; },
  }, () => {}, undefined, store);
  const first = turn(lane), second = turn(lane);
  const input = { id: second, to: "front", key: key() } as const;
  const answer = move(lane, input, "bound");
  assert.deepEqual(move(lane, input, "bound"), answer, "control: before the close, an envelope repeat gets its first answer");
  assert.deepEqual(move(lane, input), answer, "control: before the close, a key repeat gets its first answer");
  close("the harness will run nothing more");
  assert.deepEqual(move(lane, input, "bound"), answer, "after the close, an envelope repeat gets its first answer");
  assert.deepEqual(move(lane, input), answer, "after the close, a key repeat gets its first answer");
  assert.throws(() => move(lane, { id: first, to: "front", key: key() }),
    (e) => refuses("unavailable")(e) && (e as Error).message === "the harness will run nothing more", "a new move after the close is refused with the lane's reason");
  assert.throws(() => createCommandLane({
    targets: new Set(["command"]), list: async () => [], dispatch: async () => {}, turn: async () => {},
    interrupt: async () => "idle" as const, running: () => undefined, closer: () => {},
  }, () => {}), TypeError, "a dispatcher with both closer and running makes the lane throw");
}

{
  let asleep = false;
  const { lane } = fixture({ asleep: () => asleep });
  const first = turn(lane), second = turn(lane), input = { id: second, to: "front", key: key() } as const;
  asleep = true;
  assert.throws(() => move(lane, input), (e) => refuses("unavailable")(e) && (e as Error).message === "this agent is about to sleep", "a new move after the agent agreed to sleep is refused");
  assert.deepEqual(ids(order(lane)), [first, second], "the refused move changed no order, and the queue is still read");
  asleep = false;
  const answer = move(lane, input);
  assert.deepEqual(ids(order(lane)), [second, first], "control: the same key is taken once the agent goes on");
  asleep = true;
  assert.deepEqual(move(lane, input), answer, "a repeat of a bound move still gets its first answer");
}

console.log("queue reads, moves, replays, launch order and sequence reserve passed");
