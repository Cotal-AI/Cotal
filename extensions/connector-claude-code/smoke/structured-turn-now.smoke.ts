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
 * is sent once the seat has joined, ahead of waiting mail. A run's turn and a once task are handed over
 * at most once, marked taken when Claude replays them, given back when it never does, and end `blocked`
 * with Claude's words when the turn fails.
 *
 * Run: pnpm smoke:claude-structured-turn-now
 */
import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import type { AgentConfig, CommandDispatch, InboxItem, MeshAgent } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
// The built lane, so its `CommandRefused` is the class the seat throws.
import { createCommandLane, servedCommands, type CommandLane } from "../../connector-core/dist/agent-commands.js";
import { StructuredSeat } from "../src/structured-seat.js";
import { ClaudeControlRefused, type ClaudeStructuredTransport } from "../src/structured-transport.js";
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
    send: async (frame: Record<string, unknown>) => { this.sent.push(frame); },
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

function inboxRig() {
  const claude = new FakeClaude();
  const bus = new EventEmitter();
  const item = { id: "dm-1", recvKey: "dm-1", ts: Date.now(), fromId: "peer", fromName: "peer", kind: "dm", mentionsMe: false, historical: false, text: "structured wake" } as InboxItem;
  let pending = true;
  const held: string[][] = [];
  const agent = Object.assign(bus, {
    config: { reasoningEvents: false } as AgentConfig,
    queuedCommands: 0,
    pendingWake: () => pending ? 1 : 0,
    peekPendingTurns: () => undefined,
    takeChosen: async (_scope: string, choose: (items: InboxItem[]) => readonly InboxItem[]) => pending ? [...choose([item])] : [],
    holdInFlight: (keys: string[]) => { held.push(keys); pending = false; return true; },
    releaseInFlight: () => {}, drainInboxDeliveries: () => {}, reportSentRun: () => {}, setStatus: async () => {},
  }) as unknown as MeshAgent;
  const prompts = { request() {}, cancel() {}, observed() {}, finish() {} } as unknown as StructuredPrompts;
  const seat = new StructuredSeat(agent, claude.transport, prompts, THREAD, undefined, () => { throw new Error("fatal"); }, () => {}, () => {});
  claude.seat = seat;
  seat.open({ commands: [], models: [] });
  return { claude, held };
}

/** A seat with a run's turn waiting, a first message, and what the seat tells the mesh about both. */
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
    peekPendingTurns: () => waiting ? { text: `run turn ${waiting}`, goalIds: [waiting], once: true } : undefined,
    claimTurns: (ids: string[]) => { said.push(`claim ${ids.join()}`); if (o.permit === false) { waiting = undefined; return false; } return true; },
    commitSurfacedTurns: (ids: string[]) => { said.push(`taken ${ids.join()}`); waiting = undefined; },
    releaseTurns: (ids: string[]) => { said.push(`given back ${ids.join()}`); waiting = undefined; },
    takeChosen: async () => [],
    holdInFlight: () => true,
    releaseInFlight: () => {}, drainInboxDeliveries: () => {}, reportSentRun: () => {},
    setStatus: async (status: string, _activity?: string, failure?: string) => { said.push(failure ? `${status}: ${failure}` : status); },
  }) as unknown as MeshAgent;
  const prompts = { request() {}, cancel() {}, observed() {}, finish() {} } as unknown as StructuredPrompts;
  const seat = new StructuredSeat(agent, claude.transport, prompts, THREAD, undefined, () => { fatal++; }, () => {}, () => {});
  claude.seat = seat;
  seat.open({ commands: [], models: [] }, o.first);
  return { claude, seat, said, fatals: () => fatal };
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

// ── the launch's first message ──
{
  let join!: () => void;
  const { claude, said } = turnRig({ first: "begin here", goal: "g1", joined: new Promise((r) => { join = r; }) });
  await flush();
  check("the first message waits until the seat has joined", claude.users().length === 0, claude.users());
  join();
  await flush();
  check("the first message is sent alone, ahead of a waiting run turn", claude.users().join() === "begin here" && said.length === 0, { users: claude.users(), said });
  claude.replay();
  claude.result();
  await flush();
  check("the waiting run turn follows it, and the first message is not sent again", claude.users().join() === "begin here,run turn g1", claude.users());
  claude.replay();
  claude.result();
  await flush();
}

// ── a run's turn and a once task ──
{
  const { claude, said } = turnRig({ goal: "g2" });
  await flush();
  check("a run's turn wakes the seat, and its permit is taken before it is sent", claude.users().join() === "run turn g2" && said.join() === "claim g2", { users: claude.users(), said });
  claude.replay();
  await flush();
  check("it counts as taken only once Claude has it", said.join() === "claim g2,taken g2,working", said);
  claude.result();
  await flush();
  check("a turn that ended well goes idle with no failure", said.at(-1) === "idle", said);
}
{
  const { claude, said } = turnRig({ goal: "g3" });
  await flush();
  claude.replay();
  claude.result("success", { is_error: true, result: " Credit balance is too low " });
  await flush();
  check("a turn that failed ends with Claude's own words", said.at(-1) === "idle: Credit balance is too low", said);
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
  check("a turn the person stopped is not called done", said.at(-1) === "idle: The turn was stopped.", said);
}
{
  const { claude, said } = turnRig({ goal: "g5", permit: false });
  await flush();
  check("a once task another caller holds is not sent", claude.users().length === 0 && said.join() === "claim g5", { users: claude.users(), said });
}
{
  const { seat, said, fatals } = turnRig({ goal: "g6" });
  await flush();
  seat.close();
  await flush();
  check("a task Claude never took is given back when the seat ends", said.join() === "claim g6,given back g6" && fatals() <= 1, { said, fatals: fatals() });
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
