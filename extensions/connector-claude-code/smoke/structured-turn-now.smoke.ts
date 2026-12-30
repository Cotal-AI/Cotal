/**
 * `turn-now` on the structured Claude Code seat (SPEC 13.22, revision 13), with the shipped command
 * lane, the real `StructuredSeat`, and this suite as Claude Code: it answers the seat's control
 * requests and writes the replay and result frames the pinned CLI writes. No broker and no Claude.
 *
 * Covered: presence shows `turnNow` for the seat. A running turn is named by its replayed user UUID;
 * `turn-now` stops that turn with Claude's interrupt, and the owner's words start once its terminal
 * frame arrives, ahead of an older queued turn. A turn that ended before the stop is not stopped, and
 * the interrupt names no later turn. A stop Claude refuses leaves the words queued behind the running
 * turn, and they start when it ends. With no turn running nothing is stopped. The launch's first message
 * is sent once the seat has joined, ahead of waiting mail. A once task is handed over at most once, marked
 * taken when Claude starts on it, however long the model's first answer takes, given back when it never
 * does, and its end carries the kind of failure when the turn fails. Presence shows that failure too, and
 * a call Claude Code tries again while it still tries.
 *
 * On a real mesh agent, whose endpoint and Manager are scripted: a run turn that ended or passed its deadline
 * before the seat could send it is not sent, one that came meanwhile is, and the end of a turn is yielded for
 * the run turns it carried and for no other.
 *
 * Run: pnpm smoke:claude-structured-turn-now
 */
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { MeshAgent, type AgentConfig, type CommandDispatch, type InboxItem } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
// The built lane, so its `CommandRefused` is the class the seat throws.
import { createCommandLane, servedCommands, type CommandLane } from "../../connector-core/dist/agent-commands.js";
import { StructuredSeat } from "../src/structured-seat.js";
import { ClaudeControlRefused, ClaudeFrameTooLarge, STRUCTURED_FRAME_BYTES, type ClaudeStructuredTransport } from "../src/structured-transport.js";
import type { StructuredPrompts } from "../src/structured-prompts.js";

const { check, finish } = createSuite();
const flush = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
const THREAD = "thread-1";
let env = 0;
let keySeq = 0;

/** Claude Code as the suite plays it: every frame the seat writes, and the control requests it asks. */
class FakeClaude {
  readonly sent: Record<string, unknown>[] = [];
  readonly asked: Record<string, unknown>[] = [];
  refuseInterrupt = false;
  seat!: StructuredSeat;
  readonly transport = {
    send: async (frame: Record<string, unknown>) => {
      if (Buffer.byteLength(JSON.stringify(frame)) > STRUCTURED_FRAME_BYTES) throw new ClaudeFrameTooLarge("too large");
      this.sent.push(frame);
    },
    ask: async (request: Record<string, unknown>) => {
      this.asked.push(request);
      if (request.subtype === "interrupt" && this.refuseInterrupt) throw new ClaudeControlRefused("busy");
      return {};
    },
  } as unknown as ClaudeStructuredTransport;
  /** The user frames the seat wrote, by their text. */
  users(): string[] {
    return this.sent.filter((f) => f.type === "user").map((f) => ((f.message as { content: { text?: string }[] }).content[0]?.text ?? ""));
  }
  last(): string { return String(this.sent.filter((f) => f.type === "user").at(-1)?.uuid); }
  replay(uuid = this.last()): void { this.seat.frame({ type: "user", uuid, isReplay: true, session_id: THREAD, parent_tool_use_id: null }); }
  /** What Claude Code says about a message before the model has answered. */
  lifecycle(state: string, uuid = this.last()): void { this.seat.frame({ type: "command_lifecycle", command_uuid: uuid, state, uuid: `l-${Math.random()}`, session_id: THREAD }); }
  result(subtype = "success", more: object = {}): void { this.seat.frame({ type: "result", subtype, uuid: `r-${Math.random()}`, session_id: THREAD, parent_tool_use_id: null, ...more }); }
}

function rig() {
  const claude = new FakeClaude();
  const bus = new EventEmitter();
  let lane!: CommandLane;
  const agent = Object.assign(bus, {
    config: { reasoningEvents: false } as AgentConfig,
    dispatchNextCommand: (): Promise<CommandDispatch> => lane.dispatchNext(),
    pendingWake: () => 0,
    peekPendingTurns: () => undefined,
    takeChosen: async () => [],
    holdInFlight: () => true,
    releaseInFlight: () => {},
    drainInboxDeliveries: () => {},
    reportSentRun: () => {},
    setStatus: async () => {},
    setCondition: async () => {},
  }) as unknown as MeshAgent;
  // Defined after the copy: Object.assign would read a getter before the lane exists.
  Object.defineProperty(agent, "queuedCommands", { get: () => lane.queued });
  const prompts = { request() {}, cancel() {}, observed() {}, finish() {} } as unknown as StructuredPrompts;
  const seat = new StructuredSeat(agent, claude.transport, prompts, THREAD, undefined, () => { throw new Error("fatal"); }, () => {}, () => {});
  claude.seat = seat;
  lane = createCommandLane(seat, () => bus.emit("command"));
  seat.open({ commands: [], models: [] });
  return { claude, seat, lane };
}

/** A seat with messages waiting, and with the text of a run turn when `run` gives one each time it is asked. */
function inboxRig(texts = ["structured wake"], run: () => string | undefined = () => undefined) {
  const claude = new FakeClaude();
  const bus = new EventEmitter();
  let waiting = texts.map((text, i) => ({ id: `dm-${i + 1}`, recvKey: `dm-${i + 1}`, ts: Date.now(), fromId: "peer", fromName: "peer", kind: "dm", mentionsMe: false, historical: false, text }) as InboxItem);
  const held: string[][] = [];
  let shown = false;
  let fatal = 0;
  const agent = Object.assign(bus, {
    config: { reasoningEvents: false } as AgentConfig,
    queuedCommands: 0,
    pendingWake: () => waiting.length,
    peekPendingTurns: () => { const text = shown ? undefined : run(); return text === undefined ? undefined : { text, goalIds: ["goal-1"] }; },
    claimTurns: () => true, commitSurfacedTurns: () => { shown = true; }, releaseTurns: () => {},
    takeChosen: async (_scope: string, choose: (items: InboxItem[]) => readonly InboxItem[]) => [...choose(waiting)],
    carryRequests: (keys: string[]) => keys,
    holdInFlight: (keys: string[]) => { if (keys.length) held.push(keys); waiting = waiting.filter((i) => !keys.includes(i.recvKey)); return true; },
    releaseInFlight: () => {}, drainInboxDeliveries: () => {}, reportSentRun: () => {}, setStatus: async () => {}, setCondition: async () => {},
  }) as unknown as MeshAgent;
  const prompts = { request() {}, cancel() {}, observed() {}, finish() {} } as unknown as StructuredPrompts;
  const seat = new StructuredSeat(agent, claude.transport, prompts, THREAD, undefined, () => { fatal++; }, () => {}, () => {});
  claude.seat = seat;
  seat.open({ commands: [], models: [] });
  return { claude, held, queued: () => waiting.map((item) => item.recvKey).join(), fatal: () => fatal };
}

/** A seat with a once task waiting, a first message, and what the seat tells the mesh about both. */
function turnRig(o: { first?: string; goal?: string; permit?: boolean; joined?: Promise<void> }) {
  const claude = new FakeClaude();
  const bus = new EventEmitter();
  const said: string[] = [];
  let waiting = o.goal;
  let fatal = 0;
  const agent = Object.assign(bus, {
    config: { reasoningEvents: false } as AgentConfig,
    queuedCommands: 0,
    waitUntilConnected: () => o.joined ?? Promise.resolve(),
    pendingWake: () => waiting ? 1 : 0,
    peekPendingTurns: () => waiting ? { text: `task ${waiting}`, goalIds: [waiting], once: true } : undefined,
    claimTurns: (ids: string[]) => { said.push(`claim ${ids.join()}`); if (o.permit === false) { waiting = undefined; return false; } return true; },
    commitSurfacedTurns: (ids: string[]) => { said.push(`taken ${ids.join()}`); waiting = undefined; },
    releaseTurns: (ids: string[]) => { said.push(`given back ${ids.join()}`); waiting = undefined; },
    takeChosen: async () => [],
    holdInFlight: () => true,
    releaseInFlight: () => {}, drainInboxDeliveries: () => {}, reportSentRun: () => {},
    setStatus: async (status: string, _activity?: string, failure?: string) => { said.push(failure ? `${status}: ${failure}` : status); },
    setCondition: async (condition: { code: string; source?: string; message?: string } | null) => { said.push(condition ? `${condition.code} ${condition.source}: ${condition.message}` : "no condition"); },
  }) as unknown as MeshAgent;
  const prompts = { request() {}, cancel() {}, observed() {}, finish() {} } as unknown as StructuredPrompts;
  const seat = new StructuredSeat(agent, claude.transport, prompts, THREAD, undefined, () => { fatal++; }, () => {}, () => {});
  claude.seat = seat;
  seat.open({ commands: [], models: [] }, o.first);
  return { claude, seat, said, fatals: () => fatal };
}

type RunTurn = { goalId: string; payload: string; acceptedAt: number; deadlineAt: number };
const runTurn = (goalId: string, context: string, forMs = 300_000): RunTurn =>
  ({ goalId, payload: JSON.stringify({ run: "r1", step: "/turn#0", context, noticeIds: [] }), acceptedAt: Date.now(), deadlineAt: Date.now() + forMs });

/** The seat on a real mesh agent. `pending` is what the Manager answers the next pull with, `yields` what it was
 *  told, `mail` is settled when the inbox answers a look, and `idle` when the end of a turn is on record. */
function meshRig() {
  const claude = new FakeClaude();
  const agent = new MeshAgent({ space: "smoke", name: "seat", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
    managerInstanceId: "m".repeat(26), subscribe: [], allowSubscribe: [], allowPublish: [] });
  const plane = { pending: [] as RunTurn[], yields: [] as string[], mail: Promise.resolve(), idle: Promise.resolve(), waiting: 0 };
  const inside = agent as unknown as { ep: unknown; _connected: boolean; pollTurns(): Promise<void> };
  inside.ep = {
    principal: { owner: "local", actor: "seat" },
    setStatus: async (status: string) => { if (status === "idle") await plane.idle; },
    setActivity: async () => {}, setCondition: async () => {},
    invokeService: async (_endpoint: string, command: string, args: { goalId: string; status: string; note?: string }) => {
      if (command === "turn-pending") return { reply: { ok: true, data: { turns: [...plane.pending], notices: true } } };
      if (command !== "turn-yield") return { reply: { ok: false, error: { message: `not scripted: ${command}` } } };
      plane.yields.push(`${args.goalId} ${args.status}${args.note ? `: ${args.note}` : ""}`);
      plane.pending = plane.pending.filter((t) => t.goalId !== args.goalId);
      return { reply: { ok: true, data: { goalId: args.goalId, state: "succeeded" } } };
    },
  };
  inside._connected = true;
  const take = agent.takeChosen.bind(agent), wake = agent.pendingWake.bind(agent);
  agent.takeChosen = async (...args) => { await plane.mail; return take(...args); };
  agent.pendingWake = () => plane.waiting + wake();
  const prompts = { request() {}, cancel() {}, observed() {}, finish() {} } as unknown as StructuredPrompts;
  const seat = new StructuredSeat(agent, claude.transport, prompts, THREAD, undefined, () => { throw new Error("fatal"); }, () => {}, () => {});
  claude.seat = seat;
  seat.open({ commands: [], models: [] });
  return { claude, agent, plane, pull: () => inside.pollTurns() };
}
function held(): { until: Promise<void>; end: () => void } {
  let end!: () => void;
  return { until: new Promise<void>((resolve) => { end = resolve; }), end };
}

const handler = (lane: CommandLane, command: string) => lane.handlers.find((h) => h.command === command)!.handler;
const ctx = (args: Record<string, unknown>) => ({
  endpoint: "agent", request: { id: `env${++env}`, args, deadlineMs: 20_000 }, principal: { owner: "u_a", actor: "agent" },
  caller: { owner: "u_a", actor: "web", uid: "u1" }, authority: "owner", receivedAtMonotonicMs: performance.now(),
  replyFits: () => true, signal: new AbortController().signal,
}) as never;
type Answer = { id: string; stopped: string; where: string; ahead?: number; as: string };
const now = (lane: CommandLane, text: string) => handler(lane, "turn-now")(ctx({ text, key: `structured-key-${String(++keySeq).padStart(6, "0")}` })) as Promise<Answer>;
const turn = (lane: CommandLane, text: string) => handler(lane, "turn")(ctx({ text })) as { id: string };

// ── presence ──
{
  const { seat } = rig();
  check("presence shows turnNow for the structured seat", servedCommands(seat).turnNow === true, servedCommands(seat));
}

// ── structured idle wake ──
{
  const { claude, held } = inboxRig();
  await flush();
  check("a headless structured seat starts its own turn from an incoming message without Channel or command-reader proof",
    claude.users()[0]?.includes("structured wake") === true && held[0]?.join() === "dm-1", { users: claude.users(), held });
  claude.replay();
  await flush();
  claude.result();
  await flush();
}

// ── a message larger than a batch ──
{
  const large = `large ${"x".repeat(60_000)} end`;
  const { claude, held } = inboxRig(["small one", large, "small two"]);
  await flush();
  for (let turns = 0; turns < 3; turns++) { claude.replay(); claude.result(); await flush(); }
  check("a message over the batch size gets a turn of its own, whole, and none overtakes it",
    held.map((keys) => keys.join()).join(" ") === "dm-1 dm-2 dm-3" && claude.users()[1]?.includes(large) === true, { held, sent: claude.users().map((t) => t.length) });
}
{
  const { claude, held } = inboxRig(["a".repeat(10_000), "b".repeat(10_000), "small"]);
  await flush();
  for (let turns = 0; turns < 2; turns++) { claude.replay(); claude.result(); await flush(); }
  check("messages go in the order they came: one that no longer fits starts the next turn, together with those behind it",
    held.map((keys) => keys.join()).join(" ") === "dm-1 dm-2,dm-3" && claude.users().length === 2, { held, sent: claude.users().map((t) => t.length) });
}
{
  const { claude, held, queued } = inboxRig(["x".repeat(5 * 1024 * 1024), "y".repeat(3 * 1024 * 1024), "small"]);
  await flush();
  for (let turns = 0; turns < 2; turns++) { claude.replay(); claude.result(); await flush(); }
  check("a message Claude Code's input cannot take stays queued and holds up no other one, and one it can take goes",
    held.map((keys) => keys.join()).join(" ") === "dm-2 dm-3" && queued() === "dm-1" && claude.users().length === 2, { held, queued: queued(), sent: claude.users().map((t) => t.length) });
}
{
  const { claude, held, queued } = inboxRig(["small one", "x".repeat(5 * 1024 * 1024), "small two"], () => "a waiting run turn");
  await flush();
  const text = claude.users()[0] ?? "";
  check("a message Claude Code's input cannot take holds up no other one beside a run turn either",
    ["a waiting run turn", "small one", "small two"].every((part) => text.includes(part)) && held.map((keys) => keys.join()).join(" ") === "dm-1,dm-3" && queued() === "dm-2", { held, queued: queued(), sent: text.slice(0, 400) });
  claude.replay();
  claude.result();
  await flush();
}
{
  const run = "r".repeat(3.5 * 1024 * 1024), large = "x".repeat(1024 * 1024);
  const { claude, held, fatal } = inboxRig([large, "small"], () => run);
  await flush();
  for (let turns = 0; turns < 3; turns++) { claude.replay(); claude.result(); await flush(); }
  const users = claude.users();
  check("a large message does not join a run turn it does not fit beside: it goes after it, and the session lives",
    fatal() === 0 && users.length === 3 && users[0] === run && users[1]!.includes(large) && held.map((keys) => keys.join()).join(" ") === "dm-1 dm-2", { fatal: fatal(), held, sent: users.map((t) => t.length) });
}
{
  let asked = 0;
  const { claude, held } = inboxRig(["x".repeat(60_000), "small"], () => asked++ ? "a run turn that comes while the messages are chosen" : undefined);
  await flush();
  const first = { large: claude.users()[0]?.includes("x".repeat(60_000)) === true, run: claude.users()[0]?.includes("a run turn") === true, held: held.map((keys) => keys.join()) };
  for (let turns = 0; turns < 3; turns++) { claude.replay(); claude.result(); await flush(); }
  check("a large message that was taken is shown, and a run turn that came meanwhile has the next turn",
    first.large && !first.run && first.held.join() === "dm-1" && claude.users().length === 2 && claude.users()[1]!.startsWith("a run turn that comes") && held.map((keys) => keys.join()).join(" ") === "dm-1 dm-2", { first, held });
}
{
  let asked = 0;
  const { claude, held } = inboxRig(["x".repeat(60_000)], () => asked++ ? undefined : "a run turn that ends while the messages are chosen");
  await flush();
  check("a large message that waited for a run turn goes when that turn is gone", held.join() === "dm-1" && claude.users().length === 1, { held, asked });
  claude.replay();
  claude.result();
  await flush();
}

// ── the launch's first message ──
{
  let join!: () => void;
  const { claude, said } = turnRig({ first: "begin here", goal: "g1", joined: new Promise((r) => { join = r; }) });
  await flush();
  check("the first message waits until the seat has joined", claude.users().length === 0, claude.users());
  join();
  await flush();
  check("the first message is sent alone, ahead of a waiting once task", claude.users().join() === "begin here" && said.length === 0, { users: claude.users(), said });
  claude.replay();
  claude.result();
  await flush();
  check("the waiting once task follows it, and the first message is not sent again", claude.users().join() === "begin here,task g1", claude.users());
  claude.replay();
  claude.result();
  await flush();
}

// ── a once task ──
{
  const { claude, said } = turnRig({ goal: "g2" });
  await flush();
  check("a once task wakes the seat, and its permit is taken before it is sent", claude.users().join() === "task g2" && said.join() === "claim g2", { users: claude.users(), said });
  claude.replay();
  await flush();
  check("it counts as taken only once Claude has it", said.join() === "claim g2,taken g2,working", said);
  claude.result();
  await flush();
  check("a turn that ended well is written idle with no failure", said.at(-1) === "idle", said);
}
{
  const { claude, said } = turnRig({ goal: "g3" });
  await flush();
  claude.replay();
  claude.result("success", { is_error: true, api_error_status: 401, result: 'API Error: 401 {"error":"key sk-made-up-4f1c of ada@example.com refused at gateway.example.internal:8443","prompt":"tell nobody about the merger"}' });
  await flush();
  check("a turn that failed is written idle with the HTTP status, and none of the provider's answer", said.at(-1) === "idle: The model provider refused the sign-in (401).", said);
}
{
  // The frames Claude Code 2.1.358 writes for a call refused with 402, and for one it tries again after 529.
  const refusal = { type: "assistant", error: "unknown", session_id: THREAD, parent_tool_use_id: null, message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: 402 made-up-words" }] } };
  const { claude, seat, said } = turnRig({ first: "hello" });
  await flush();
  claude.replay();
  await flush();
  said.length = 0;
  seat.frame(refusal);
  claude.result("success", { is_error: true, api_error_status: 402, result: "API Error: 402 made-up-words" });
  await flush();
  check("a turn the provider refused shows why before it is idle", said.join() === "billing unknown: The quota is used up or a payment is due (402).,idle: The quota is used up or a payment is due (402).", said);
}
{
  const retry = { type: "system", subtype: "api_retry", attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: "overloaded", session_id: THREAD };
  const answer = { type: "assistant", session_id: THREAD, parent_tool_use_id: null, message: { content: [{ type: "text", text: "done" }] } };
  const { claude, seat, said } = turnRig({ first: "hello" });
  await flush();
  claude.lifecycle("started");
  await flush();
  said.length = 0;
  seat.frame(retry);
  await flush();
  check("a call Claude tries again shows while it still tries", said.join() === "retrying overloaded: The turn failed and is tried again (529).", said);
  claude.replay();
  seat.frame(answer);
  await flush();
  check("its answer clears that while the turn still runs", said.slice(1).join() === "no condition", said);
  seat.frame(answer);
  claude.result();
  await flush();
  check("the next answer adds nothing, and the turn ends with no failure", said.slice(1).join() === "no condition,idle", said);
}
{
  const { claude, seat, said } = turnRig({ first: "hello" });
  await flush();
  claude.lifecycle("started");
  await flush();
  said.length = 0;
  seat.frame({ type: "system", subtype: "api_retry", error_status: 401, error: "authentication_failed", session_id: THREAD });
  const stopping = seat.interrupt();
  await flush();
  claude.result("error_during_execution");
  await stopping;
  await flush();
  check("a turn the person stopped while Claude tried again keeps no failure", said.slice(1).join() === "no condition,idle: The turn was stopped.", said);
}
{
  const { claude, seat, said } = turnRig({ goal: "g4" });
  await flush();
  claude.replay();
  await flush();
  const stopping = seat.interrupt();
  await flush();
  claude.result("error_during_execution");
  await stopping;
  await flush();
  check("a turn the person stopped is written idle with that reason", said.at(-1) === "idle: The turn was stopped.", said);
}
{
  const { claude, said } = turnRig({ goal: "g5", permit: false });
  await flush();
  check("a once task another caller holds is not sent", claude.users().length === 0 && said.join() === "claim g5", { users: claude.users(), said });
}
{
  const { claude, seat, said } = turnRig({ goal: "g7" });
  await flush();
  claude.lifecycle("queued");
  claude.lifecycle("started", "another-message");
  await flush();
  check("a queued message, or another one that started, is not taken yet", said.join() === "claim g7" && seat.running() === undefined, said);
  claude.lifecycle("started");
  await flush();
  check("Claude's word that it started takes the message before the model answers", said.join() === "claim g7,taken g7,working" && seat.running() === claude.last(), said);
  claude.replay();
  claude.result();
  await flush();
  check("its copy of the message, which comes with the answer, takes nothing twice", said.join() === "claim g7,taken g7,working,idle", said);
}
{
  // The model's first answer takes longer than the seat waits for Claude to take the message.
  const { claude, seat, fatals } = turnRig({ goal: "g8" });
  // Another seat's message waits for a turn that Claude runs of its own, as after a background command ended.
  const waiting = turnRig({ goal: "g9" });
  await flush();
  waiting.claude.lifecycle("queued");
  claude.lifecycle("queued");
  claude.lifecycle("started");
  await new Promise((resolve) => setTimeout(resolve, 8_500));
  check("a first answer that takes longer than eight seconds does not end the seat", fatals() === 0 && seat.running() === claude.last(), { fatals: fatals() });
  check("nor does a message that waits longer for Claude's own turn to end", waiting.fatals() === 0 && waiting.said.join() === "claim g9", { fatals: waiting.fatals(), said: waiting.said });
  waiting.claude.lifecycle("started");
  waiting.claude.replay();
  waiting.claude.result();
  claude.replay();
  claude.result();
  await flush();
  check("and it is taken and answered after that turn", waiting.said.join() === "claim g9,taken g9,working,idle", waiting.said);
}
{
  const { seat, said, fatals } = turnRig({ goal: "g6" });
  await flush();
  seat.close();
  await flush();
  check("a task Claude never took is given back when the seat ends", said.join() === "claim g6,given back g6" && fatals() <= 1, { said, fatals: fatals() });
}

// ── run turns on a real mesh agent ──
for (const [why, left, wait] of [["ended", [] as RunTurn[], 0], ["passed its deadline", undefined, 400]] as const) {
  const { claude, plane, pull } = meshRig();
  const mail = held();
  plane.mail = mail.until;
  plane.pending = [runTurn("g10", "work nobody waits for", wait ? 200 : undefined)];
  await pull();
  await flush();
  check(`a run turn is not sent while the inbox has not answered (${why})`, claude.users().length === 0, claude.users());
  if (left) { plane.pending = [...left]; await pull(); }
  await new Promise((resolve) => setTimeout(resolve, wait));
  mail.end();
  await flush();
  check(`a run turn that ${why} during that wait is not sent afterwards`, claude.users().length === 0, claude.users());
}
{
  const { claude, agent, plane, pull } = meshRig();
  const mail = held();
  plane.mail = mail.until;
  plane.waiting = 1;
  agent.emit("incoming");
  await flush();
  plane.pending = [runTurn("g11", "work that came meanwhile")];
  await pull();
  plane.waiting = 0;
  mail.end();
  await flush();
  check("a run turn that came while the seat waited for mail that is gone starts without another wake", claude.users()[0]?.includes("work that came meanwhile") === true, claude.users());
  claude.replay();
  await flush();
  claude.result();
  await flush();
}
{
  const { claude, plane, pull } = meshRig();
  plane.pending = [runTurn("g12", "first work")];
  await pull();
  await flush();
  claude.replay();
  await flush();
  const record = held();
  plane.idle = record.until;
  plane.pending = [...plane.pending, runTurn("g13", "second work")];
  await pull();
  claude.result();
  await flush();
  // Were the second one sent by now, Claude would take it here.
  claude.replay();
  await flush();
  record.end();
  plane.idle = Promise.resolve();
  await flush();
  check("the end of a turn is yielded for the run turn it carried and for no other", plane.yields.join() === "g12 done", plane.yields);
  check("the next run turn starts once that end is on record", claude.users().length === 2 && claude.users()[1]!.includes("second work"), claude.users());
  claude.replay();
  await flush();
  claude.result("success", { is_error: true, result: "Credit balance is too low" });
  await flush();
  check("and ends with its own outcome", plane.yields.join() === "g12 done,g13 blocked: The turn failed.", plane.yields);
}

// ── mail that comes while the seat already looks ──
{
  const claude = new FakeClaude();
  const bus = new EventEmitter();
  const answer = held();
  const item = { id: "dm-2", recvKey: "dm-2", ts: Date.now(), fromId: "peer", fromName: "peer", kind: "dm", mentionsMe: false, historical: false, text: "came during the look" } as InboxItem;
  let looks = 0, waiting = 1;
  const agent = Object.assign(bus, {
    config: { reasoningEvents: false } as AgentConfig,
    queuedCommands: 0,
    pendingWake: () => waiting,
    peekPendingTurns: () => undefined,
    takeChosen: async (_scope: string, choose: (items: InboxItem[]) => readonly InboxItem[]) => {
      if (looks++) return [...choose([item])];
      await answer.until;
      return [];
    },
    carryRequests: (keys: string[]) => keys,
    holdInFlight: () => { waiting = 0; return true; },
    releaseInFlight: () => {}, drainInboxDeliveries: () => {}, reportSentRun: () => {}, setStatus: async () => {}, setCondition: async () => {},
  }) as unknown as MeshAgent;
  const prompts = { request() {}, cancel() {}, observed() {}, finish() {} } as unknown as StructuredPrompts;
  const seat = new StructuredSeat(agent, claude.transport, prompts, THREAD, undefined, () => { throw new Error("fatal"); }, () => {}, () => {});
  claude.seat = seat;
  seat.open({ commands: [], models: [] });
  await flush();
  bus.emit("incoming");
  answer.end();
  await flush();
  check("a message that came during a look that found nothing starts a turn", claude.users()[0]?.includes("came during the look") === true, { users: claude.users(), looks });
  claude.replay();
  await flush();
  claude.result();
  await flush();
}

// ── a running turn is stopped, and the words start next, ahead of an older queued turn ──
{
  const { claude, seat, lane } = rig();
  turn(lane, "running");
  await flush();
  claude.replay();
  await flush();
  const running = claude.last();
  check("the running turn is named by its replayed user UUID", seat.running() === running, seat.running());
  turn(lane, "older");
  const p = now(lane, "mine");
  await flush();
  check("turn-now asks Claude Code to interrupt", claude.asked.some((r) => r.subtype === "interrupt"), claude.asked);
  check("nothing new is written while the stop is in flight", claude.users().join() === "running", claude.users());
  claude.result("error_during_execution");
  await flush();
  const a = await p;
  check("the answer says interrupted, as user", a.stopped === "interrupted" && a.as === "user", a);
  claude.replay();
  await flush();
  check("the owner's words start before the older queued turn", claude.users().join() === "running,mine", claude.users());
}

// ── a turn that ended before the stop is not stopped, and no later turn is hit ──
{
  const { claude, seat, lane } = rig();
  turn(lane, "first");
  await flush();
  claude.replay();
  await flush();
  const handle = claude.last();
  claude.result();
  await flush();
  check("the first turn ended, so none runs", claude.users().join() === "first");
  const p = now(lane, "late");
  await flush();
  const a = await p;
  check("with no turn running nothing is stopped", a.stopped === "idle" && !claude.asked.some((r) => r.subtype === "interrupt"), { a, asked: claude.asked });
  await flush();
  claude.replay();
  await flush();
  const stale = await seat.interrupt(handle);
  check("an interrupt that names an ended turn answers idle and leaves the new turn running", stale === "idle" && seat.running() === claude.last() && !claude.asked.some((r) => r.subtype === "interrupt"), { stale, asked: claude.asked });
}

// ── a stop Claude refuses leaves the words queued behind the running turn ──
{
  const { claude, lane } = rig();
  claude.refuseInterrupt = true;
  turn(lane, "running");
  await flush();
  claude.replay();
  await flush();
  const a = await now(lane, "wait");
  check("a refused stop answers refused, queued, one ahead", a.stopped === "refused" && a.where === "queued" && a.ahead === 1, a);
  check("the running turn keeps running", claude.users().join() === "running");
  claude.result();
  await flush();
  check("the words start when that turn ends", claude.users().join() === "running,wait", claude.users());
  claude.replay();
  await flush();
}

finish();
