/**
 * A Jcode seat takes its owner's `turn` from the agent endpoint as the user's own message: the text
 * as typed and the images as Jcode's attachments, in a turn of its own that carries no inbox traffic.
 * The turn starts once Jcode acknowledges the send, Jcode refusing it first is a refusal, and a send
 * Jcode never acknowledged leaves the outcome unknown. Its `usage` is the context Jcode's last call
 * used against the budget Jcode reported with it, read by Jcode's own rule. A turn's run closes with
 * the turn's outcome: one Jcode failed closes with its error, whether the host or the TUI drove it.
 * A model switch holds the session until Jcode answers it, so no turn starts in between, and a
 * switch Jcode refuses releases it.
 *
 * The shipped turn closures and dispatcher run over a fake client that answers a host turn's send as
 * Jcode 0.99.0 was measured to: `message_accepted` for the session, then the turn's end. The command queue
 * is a stand-in that reports what connector-core's lane would record. No broker is started.
 *
 * Run: pnpm smoke:jcode-endpoint
 */
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessError, type ApiEvent, type ImageAttachment, type JcodeClient } from "@1jehuang/jcode-sdk";
import { CommandRefused, type AgentCommand, type AgentTurn, type InboxItem, type MeshAgent } from "@cotal-ai/connector-core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { jcodeCommands } from "../src/commands.js";
import { createHostTurns, type HostTurnDeps, type HostTurnState } from "../src/host-turns.js";
import { beginStop, retireOnLostReply, steerGate } from "../src/session-steer-host.js";
import { acceptedKey, promoteAccepted } from "../src/turn-ledgers.js";
import { SoftHandovers } from "../src/soft-handover.js";
import { registerSteerReplies } from "../src/steer-replies.js";
import { JcodeDeltaStream } from "../src/stream-deltas.js";

let passed = 0;
let failed = 0;
const check = (label: string, ok: boolean, extra?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); return; }
  failed++;
  console.log(`  FAIL  ${label}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`);
};
const tick = (ms = 20) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const SESSION = "session_owner";
const PNG = "iVBORw0KGgo=";

type Answer = "ack" | "refuse" | "silent";
type Frame = Record<string, unknown>;
interface Sent { content: string; images: ImageAttachment[]; end(): void; finish(): void; fail(code: string, message: string): void; turnDone(): void }

/** Answers each host turn's send as told: acknowledged then held until ended, refused before any
 *  acknowledgement, or never acknowledged and held until ended. `finish` and `fail` end the turn as
 *  Jcode does, with its frames: a failed turn's error frame, then its turn_done. */
class FakeClient extends EventEmitter {
  answer: Answer = "ack";
  readonly sent: Sent[] = [];
  /** Each `set_model` is held until the smoke releases it, as Jcode holds one asked for mid-turn. */
  readonly switches: Array<{ model: string; release(): void }> = [];
  setModel(_sessionId: string, model: string): Promise<void> {
    return new Promise((resolve) => this.switches.push({ model, release: resolve }));
  }
  async setReasoningEffort(): Promise<void> {}
  /** The capabilities the bridge advertised. Jcode 0.99.0's lists `runtime_commands` (measured). */
  capabilities = ["sessions", "streaming", "runtime_info", "runtime_commands", "soft_interrupt_ids"];
  /** Soft interrupts the bridge took and no turn has named yet, by client id, and the cancels asked. */
  readonly queuedSteers = new Map<string, string>();
  readonly cancels: string[][] = [];
  /** Jcode adds the queued words to a turn, and names their ids: what `soft_interrupt_injected` says. */
  inject(point: string, ids: string[] = [...this.queuedSteers.keys()]): void {
    for (const id of ids) this.queuedSteers.delete(id);
    this.emit("soft_interrupt_injected", { ev: "soft_interrupt_injected", session_id: SESSION, client_ids: ids, point });
  }
  supports(capability: string): boolean {
    return this.capabilities.includes(capability);
  }
  /** The context window `info` reports for the session's model, and whether Jcode refuses `info` as
   *  busy, as it does while a turn holds the session (it takes the agent lock with try_lock). */
  contextWindow = 1_000_000;
  infoModel = "claude-haiku-5-5";
  infoBusy = false;
  readonly infoAsked: string[] = [];
  /** `info` gets no answer: the request rejects with this error. */
  infoFails?: Error;
  /** `info` answers this instead, as another error Jcode or the bridge could send. */
  infoReply?: Record<string, unknown>;
  /** Holds the next `info` until `releaseInfo` answers it. */
  holdNextInfo = false;
  private heldInfo?: (reply: Record<string, unknown>) => void;
  releaseInfo(reply: Record<string, unknown>): void {
    const answer = this.heldInfo;
    this.heldInfo = undefined;
    answer?.(reply);
  }
  /** The request-id observer `registerSteerReplies` keeps for this client, as `connectSteerClient`'s
   *  transport fills it: each written request reports its id here. */
  readonly replies: { capture?: (id: number) => void; late: Map<number, (reply: unknown) => void> } = { late: new Map() };
  private nextId = 1;
  /** The bridge never answers the next soft interrupts: the SDK's waiter times out, and the words
   *  are not queued. `lateReply` answers the last such request now, correlated by its id. */
  steerTimesOut = false;
  /** Holds the next soft interrupt's reply until `releaseSteerReply`. Jcode v1.11.8's bridge writes each
   *  request to the daemon and reads on without waiting for its reply (harness-api-server
   *  src/lib.rs:536-667 at the tag), and the daemon acks a request only when its loop reaches it
   *  (client_lifecycle.rs:993-1004). A turn another client starts fans out its echo meanwhile
   *  (client_lifecycle.rs:1115-1160), so that echo and its phases can come before the reply. */
  holdNextSteerReply = false;
  private heldSteerReply?: () => void;
  releaseSteerReply(): void {
    const release = this.heldSteerReply;
    this.heldSteerReply = undefined;
    release?.();
  }
  lastSteerId = 0;
  lateReply(reply: Record<string, unknown>): void {
    this.emit(reply.ev === "error" ? "harness_error" : String(reply.ev), { v: 1, reply_to: this.lastSteerId, ...reply });
  }
  async request(req: { req?: string; session_id?: string; command?: string; content?: string; client_id?: string; client_ids?: string[] }): Promise<Record<string, unknown>> {
    if (req.req === "soft_interrupt") {
      this.lastSteerId = this.nextId++;
      this.replies.capture?.(this.lastSteerId);
      if (this.steerTimesOut) throw new HarnessError("timeout", "no reply to soft_interrupt");
      if (this.holdNextSteerReply) {
        this.holdNextSteerReply = false;
        return new Promise<Record<string, unknown>>((resolve) => {
          this.heldSteerReply = () => { this.queuedSteers.set(req.client_id!, req.content ?? ""); resolve({ v: 1, ev: "ok" }); };
        });
      }
      this.queuedSteers.set(req.client_id!, req.content ?? "");
      return { v: 1, ev: "ok" };
    }
    if (req.req === "runtime_command") {
      this.infoAsked.push(`${req.session_id}:${req.command}`);
      if (this.infoFails) throw this.infoFails;
      if (this.holdNextInfo) {
        this.holdNextInfo = false;
        return new Promise<Record<string, unknown>>((resolve) => { this.heldInfo = resolve; });
      }
      if (this.infoReply) return this.infoReply;
      if (this.infoBusy) return { v: 1, ev: "error", code: "internal", message: "Session is busy. Retry this runtime command after the current turn." };
      // As Jcode 0.99.0 answered it (out/R2-jcode-native.jsonl), trimmed to the fields read.
      return { v: 1, ev: "runtime_command_result", session_id: req.session_id, command: req.command, data: { context_window: this.contextWindow, model: this.infoModel, provider: "cliproxy" }, message: "{}" };
    }
    return { v: 1, ev: "runtime_info", model: this.switches.at(-1)?.model ?? "gpt-6" };
  }
  /** Each `compact` is held until the smoke releases it, as a native command Jcode is still running. */
  readonly compacts: Array<() => void> = [];
  compact(): Promise<string> {
    return new Promise((resolve) => this.compacts.push(() => resolve("compaction scheduled")));
  }
  /** The sessions each `cancel` named, as the owner's interrupt sends it. */
  readonly cancelled: string[] = [];
  async cancel(sessionId: string): Promise<void> {
    this.cancelled.push(sessionId);
  }
  /** As the SDK's `ingest`: every frame reaches `event` first, then its own kind's listeners. */
  override emit(name: string | symbol, ...args: any[]): boolean {
    const frame = args[0] as { ev?: unknown } | undefined;
    if (name !== "event" && name !== "close" && typeof frame?.ev === "string") super.emit("event", frame);
    return super.emit(name, ...args);
  }
  /** As the SDK's `events()`: the session's frames, and frames that name no session, in wire order.
   *  The send that follows ends this stream with `end`, as a closed connection ends it. */
  private lastStop?: () => void;
  events(sessionId: string): AsyncIterableIterator<Frame> {
    const queue: Frame[] = [];
    let wake: ((r: IteratorResult<Frame>) => void) | undefined;
    let done = false;
    const onEvent = (frame: Frame): void => {
      if ("session_id" in frame && frame.session_id !== sessionId) return;
      if (wake) { const w = wake; wake = undefined; w({ value: frame, done: false }); } else queue.push(frame);
    };
    const stop = (): Promise<IteratorResult<Frame>> => {
      done = true;
      queue.length = 0;
      this.off("event", onEvent);
      if (wake) { const w = wake; wake = undefined; w({ value: undefined, done: true }); }
      return Promise.resolve({ value: undefined, done: true });
    };
    // The connection's end: frames already read are still taken, in order, before the stream ends.
    const end = (): void => {
      done = true;
      this.off("event", onEvent);
      if (wake && !queue.length) { const w = wake; wake = undefined; w({ value: undefined, done: true }); }
    };
    const next = (): Promise<IteratorResult<Frame>> => {
      const frame = queue.shift();
      if (frame) return Promise.resolve({ value: frame, done: false });
      if (done) return stop();
      return new Promise<IteratorResult<Frame>>((resolve) => { wake = resolve; });
    };
    this.on("event", onEvent);
    this.lastStop = end;
    return { [Symbol.asyncIterator]() { return this; }, next, return: stop, throw: stop };
  }
  /** A host turn's send. Acknowledged, refused, or never acknowledged, as `answer` says. `finish` and
   *  `fail` end the turn with Jcode's frames; `end` ends the host's read of it with no frame. */
  async sendMessage(sessionId: string, content: string, images: ImageAttachment[] = []): Promise<void> {
    const end = this.lastStop ?? (() => {});
    const done = () => this.emit("turn_done", { ev: "turn_done", session_id: sessionId });
    const finish = () => { done(); end(); };
    const fail = (code: string, message: string) => {
      this.emit("harness_error", { ev: "error", session_id: sessionId, code, message });
      done();
    };
    this.sent.push({ content, images, end, finish, fail, turnDone: done });
    if (this.answer === "refuse") throw new HarnessError("invalid_request", "the model takes no images");
    if (this.answer === "ack") setTimeout(() => this.emit("message_accepted", { ev: "message_accepted", session_id: sessionId }), 5);
  }
  /** Permission answers the host sent, as `request_id:decision`. */
  readonly permissions: string[] = [];
  async respondToPermission(_sessionId: string, requestId: string, decision: string): Promise<void> {
    this.permissions.push(`${requestId}:${decision}`);
  }
  /** A request with no SDK waiter. A cancel is answered on a later read, as Jcode answers it then,
   *  unless `holdCancels`: then `answerCancel` delivers the oldest held answer now. */
  holdCancels = false;
  readonly heldCancels: Array<() => void> = [];
  /** How the bridge answers the next cancels: as asked, refused with an `error` to the request, or
   *  with an answer that names none of the ids. */
  cancelReply: "answer" | "refuse" | "omit" = "answer";
  notify(req: { req?: string; client_ids?: string[] }): void {
    if (req.req !== "cancel_soft_interrupts") return;
    const ids = req.client_ids ?? [];
    const replyTo = this.nextId++;
    this.replies.capture?.(replyTo);
    this.cancels.push(ids);
    const mode = this.cancelReply;
    const answer = () => {
      if (mode === "refuse") return void this.emit("harness_error", { v: 1, reply_to: replyTo, ev: "error", code: "internal", message: "busy" });
      const cancelled = mode === "omit" ? [] : ids.filter((id) => this.queuedSteers.delete(id));
      const notQueued = mode === "omit" ? [] : ids.filter((id) => !cancelled.includes(id));
      this.emit("soft_interrupts_cancelled", { v: 1, reply_to: replyTo, ev: "soft_interrupts_cancelled", cancelled, not_queued: notQueued });
    };
    if (this.holdCancels) this.heldCancels.push(answer);
    else setTimeout(answer, 0);
  }
  answerCancel(): void {
    this.heldCancels.shift()?.();
  }
  /** How many times the host closed this connection, as it does when it retires it. */
  closeCalls = 0;
  /** Keep each close pending until `releaseClose`, so a cell can see what the host does before the
   *  close settles. */
  holdClose = false;
  readonly heldCloses: Array<() => void> = [];
  async close(): Promise<void> {
    this.closeCalls++;
    if (this.holdClose) await new Promise<void>((settle) => this.heldCloses.push(() => settle()));
  }
  /** Settle every close held so far. */
  releaseClose(): void {
    for (const settle of this.heldCloses.splice(0)) settle();
  }
}

/** A seat over the shipped turn closures. `eventsOn` gives it an event holder that settles a moment
 *  later, as the real host's does, so `drive()` awaits it before it claims the session. */
function seat(eventsOn = false, gate: (operation: () => Promise<unknown>) => Promise<unknown> = (operation) => operation()) {
  const client = new FakeClient();
  const outcomes: string[] = [];
  const closes: string[] = [];
  const activity: boolean[] = [];
  const jobs: (AgentTurn | AgentCommand)[] = [];
  let claims = true;
  let pendingTurn: { text: string; goalIds: string[] } | undefined;
  const acked: string[] = [];
  const releasedKeys: string[] = [];
  let inbox: InboxItem[] = [];
  const hostState = {
    client: client as unknown as JcodeClient, sessionId: SESSION, initialized: true, stopping: false, reconnecting: false,
    driving: false, turnActive: false, briefed: false, pendingKickoff: undefined, pendingMentionWake: undefined,
    surfacedIds: [], native: { ids: [] }, hostCarry: [], reservedIds: new Set<string>(), steerSettled: Promise.resolve(), plainSends: 0,
    unsettledLapsedDispatches: 0, acceptanceSuspectUntilBridgeReplaced: false, consecutiveFailures: 0, errorRetryMs: 1_000,
    nativeTreePreserved: false, wakeQueued: false, steering: false, softInterruptFailed: false, queuedTurnTierStopped: true,
    fallbackDelayMs: 60_000, fallbackRunning: false,
  } as unknown as HostTurnState;
  let startTurn: (turn: AgentTurn) => Promise<void> = async () => { throw new Error("not bound"); };
  let released: () => void = () => {};
  const dispatcher = jcodeCommands(hostState, (turn) => startTurn(turn), () => released());
  const agent = {
    get queuedCommands() { return jobs.length; },
    // connector-core's lane records a CommandRefused as refused and any other failure as unknown.
    async dispatchNextCommand() {
      const job = jobs.shift();
      if (!job) return "empty";
      try {
        if ("name" in job) await dispatcher.dispatch(job);
        else await dispatcher.turn!(job);
        outcomes.push("started");
      } catch (e) {
        outcomes.push(e instanceof CommandRefused ? `refused ${e.code}: ${e.message}` : `unknown: ${(e as Error).message}`);
      }
      return "dispatched";
    },
    // As the agent's: the chooser picks among the automatic inbox, and the pick is returned. The drive
    // calls it only to record takes, and reads the inbox itself.
    takeChosen: async (_scope: string, choose: (preview: InboxItem[]) => InboxItem[]) => choose(inbox),
    peekInbox: () => inbox,
    inboxPreview: () => inbox,
    peekPendingTurns: () => pendingTurn,
    channelBriefing: () => "BRIEFING",
    holdInFlight: () => true,
    drainInboxDeliveries: (keys: string[]) => { acked.push(...keys); inbox = inbox.filter((item) => !keys.includes(item.recvKey)); },
    releaseInFlight: (keys: string[]) => { releasedKeys.push(...keys); },
    // As the agent's: a once task its manager settled is refused and not offered again; a send
    // that carries no turns needs no permit.
    claimTurns: (ids: string[]) => { if (!claims) pendingTurn = undefined; return claims || ids.length === 0; },
    releaseTurns: () => {},
    commitSurfacedTurns: () => {},
    unsurfaceTurns: () => {},
    setStatus: async () => {},
    noteActivity: () => {},
  } as unknown as MeshAgent;
  const onceAccepted = (on: JcodeClient, session: string): Promise<void> => new Promise<void>((resolve) => {
    const listener = (event: ApiEvent) => { if ("session_id" in event && event.session_id === session) done(); };
    // Stands in for Jcode's 10 s acceptance window.
    const timer = setTimeout(() => done(), 100);
    const done = () => { clearTimeout(timer); on.off("message_accepted", listener); resolve(); };
    on.on("message_accepted", listener);
  });
  const refuseCall = () => { throw new Error("not reached in this smoke"); };
  const hasDriveWork = (): boolean => hostState.pendingKickoff !== undefined || hostState.parkedPrompt !== undefined || jobs.length > 0 || inbox.length > 0;
  const sessionBusy = (): boolean => hostState.driving || hostState.turnActive || (hostState.sessionSteerHold?.inFlight() ?? 0) > 0;
  const handovers = new SoftHandovers(hostState);
  // Registered as the shipped client is, so a timed-out soft interrupt's late reply reaches the host.
  registerSteerReplies(client as unknown as JcodeClient, client.replies as Parameters<typeof registerSteerReplies>[1]);
  const deps = {
    agent, events: eventsOn ? { settled: () => tick(5) } : undefined, deltaStream: new JcodeDeltaStream(),
    closeEventRun: (error?: Error) => { closes.push(error ? `error: ${error.message}` : "finished"); }, ensureEventsBound: async () => {},
    handovers, oweAcceptanceDebt: () => {},
    // As the host's: what no turn was named for is cancelled by id; the answer releases and drives.
    releaseUnansweredSteers: () => handovers.cancelUnnamed(hostState.client, hostState.sessionId),
    withExclusiveDispatch: gate, onceAccepted,
    heldReservations: new Set(), releaseUnheldReservations: () => {}, promoteToSurfaced: (keys: string[]) => promoteAccepted(hostState, keys), reserveForHandover: (keys: string[]) => {
      for (const k of keys) hostState.reservedIds.add(k);
      return () => { for (const k of keys) hostState.reservedIds.delete(k); agent.releaseInFlight(keys.filter((k) => !acceptedKey(hostState, k))); };
    },
    stopPrivateJcode: refuseCall, launchPrivateJcode: refuseCall, shutdown: refuseCall,
    ERROR_RETRY_INITIAL_MS: 1_000, ERROR_RETRY_GIVE_UP: 8, relayTurnCondition: () => {}, BRIDGE_RECOVERY_RETRY_MS: 1_000,
    sleep: tick, scheduleErrorRetry: () => {}, hasDriveWork, sessionBusy,
    publishInboundHealth: () => activity.push(hostState.driving || hostState.turnActive),
    // As the host's: a native turn's own deliveries were settled at its turn_done; with the seat free
    // it acks what the session took in during a host run, then drives what waited.
    finishHostIdleTurn: async () => {
      await hostState.steerSettled;
      if (!hostState.driving && hostState.surfacedIds.length) {
        const committed = hostState.surfacedIds;
        hostState.surfacedIds = [];
        agent.drainInboxDeliveries(committed);
        agent.releaseInFlight(committed);
      }
      if (!sessionBusy() && !hostState.reconnecting && hasDriveWork()) void turns.drive();
    },
  } as unknown as HostTurnDeps;
  const turns = createHostTurns(hostState, deps);
  startTurn = turns.runOwnerTurn;
  // As the host binds it: a switch that released the session drives what waited for it.
  released = () => { if (!hostState.driving && !hostState.turnActive) void turns.drive(); };
  turns.watchClient(client as unknown as JcodeClient);
  const queue = (job: AgentTurn | AgentCommand) => jobs.push(job);
  const dm = (text: string) => inbox.push({ id: text, recvKey: text, ts: Date.now(), fromId: "u_peer.peer", fromName: "peer", kind: "dm", mentionsMe: false, historical: false, text } as InboxItem);
  const stop = () => { hostState.stopping = true; };
  const frame = (ev: string, extra: Record<string, unknown> = {}) => client.emit(ev === "error" ? "harness_error" : ev, { ev, session_id: SESSION, ...extra });
  /** A once task its manager settled: the turns' permit is refused at the gate. */
  const refuseClaims = () => { claims = false; };
  /** A once task this seat pulled, which the next drive carries. */
  const onceTask = () => { pendingTurn = { text: "ONCE TASK", goalIds: ["once-1"] }; };
  /** A delivery Jcode names as injected into the turn running now, through the shipped handover:
   *  handed over under an id of its own, then named. */
  const accept = (key: string) => { const id = `cell-${key}`; handovers.add(id, [key], () => agent.releaseInFlight([key].filter((k) => !acceptedKey(hostState, k)))); handovers.injected([id]); };
  /** The host hands the waiting inbox to the running turn, as the steer path does. */
  const steer = () => turns.steerPending();
  /** Positive control: the handover of `key` was consumed, so the frame that named it reached the host. */
  const named = (key: string) => !handovers.heldKeys().has(key);
  return { client, outcomes, closes, activity, acked, releasedKeys, accept, steer, refuseClaims, onceTask, hostState, dispatcher, drive: turns.drive, turnBusy: turns.turnBusy, queue, dm, stop, frame, named };
}

console.log("Jcode owner's turn");
{
  const s = seat();
  check("the dispatcher takes turns, images included", typeof s.dispatcher.turn === "function" && s.dispatcher.images === true);
  s.queue({ text: "Reply with exactly: owner-turn-ok", images: [] });
  await s.drive();
  check("a queued turn is sent as one Jcode message, with no images", s.client.sent.length === 1 && s.client.sent[0].images.length === 0, s.client.sent.map((x) => x.images));
  check("the seat's first turn opens with its briefing, then the owner's words as typed",
    s.client.sent[0]?.content === "BRIEFING\n\nReply with exactly: owner-turn-ok", s.client.sent[0]?.content);
  await tick();
  check("the turn starts at Jcode's acknowledgement, while the turn still runs", JSON.stringify(s.outcomes) === '["started"]' && s.hostState.turnActive, s.outcomes);
  check("the turn holds the session until it ends", s.hostState.driving);
  s.frame("permission_request", { request_id: "perm-1", tool_name: "bash", description: "ls" });
  await tick();
  check("a permission prompt in a host turn is approved, as every host turn has", JSON.stringify(s.client.permissions) === '["perm-1:allow"]', s.client.permissions);
  s.client.sent[0].end();
  await tick();
  check("its end releases the session", !s.hostState.driving && !s.hostState.turnActive);

  s.queue({ text: "What colour is this image?", images: [{ mimeType: "image/png", data: PNG }] });
  await s.drive();
  await tick();
  check("a later turn carries no briefing, and its images go as Jcode's [media type, base64] attachments",
    s.client.sent[1]?.content === "What colour is this image?" && JSON.stringify(s.client.sent[1]?.images) === JSON.stringify([["image/png", PNG]]),
    s.client.sent[1] && { content: s.client.sent[1].content, images: s.client.sent[1].images });
  s.client.sent[1].end();
  await tick();

  s.queue({ text: "", images: [{ mimeType: "image/jpeg", data: PNG }] });
  await s.drive();
  await tick();
  check("a turn of images alone sends no text", s.client.sent[2]?.content === "" && s.client.sent[2]?.images.length === 1, s.client.sent[2]?.content);
  s.client.sent[2].end();
  await tick();
  s.stop();
}
{
  const s = seat();
  s.dm("peer says hello");
  s.queue({ text: "owner words", images: [] });
  await s.drive();
  await tick();
  check("the owner's turn carries no inbox traffic", s.client.sent.length === 1 && !s.client.sent[0].content.includes("peer says hello"), s.client.sent.map((x) => x.content));
  s.client.sent[0].end();
  await tick();
  check("the inbox waiting behind it goes in the next turn", s.client.sent.length === 2 && s.client.sent[1].content.includes("peer says hello"), s.client.sent.map((x) => x.content));
  s.client.sent[1]?.end();
  await tick();
  s.stop();
}
{
  const s = seat();
  s.hostState.briefed = true;
  s.client.answer = "refuse";
  s.queue({ text: "look", images: [{ mimeType: "image/png", data: PNG }] });
  await s.drive();
  await tick();
  check("Jcode refusing the send before its acknowledgement is the turn's refusal, with Jcode's reason",
    s.outcomes[0] === "refused failed-precondition: invalid_request: the model takes no images", s.outcomes);
  check("a refused turn releases the session", !s.hostState.driving && !s.hostState.turnActive);
  s.stop();
}
{
  const s = seat();
  s.hostState.briefed = true;
  s.client.answer = "silent";
  s.queue({ text: "anyone there?", images: [] });
  await s.drive();
  await tick(200);
  check("a send Jcode never acknowledged leaves the outcome unknown, since the turn may still run",
    /^unknown: Jcode did not acknowledge the turn within 10 s, so it may still run$/.test(s.outcomes[0] ?? ""), s.outcomes);
  check("and the unacknowledged turn keeps the session until it ends", s.hostState.driving && s.hostState.turnActive);
  s.client.sent[0].end();
  await tick();
  check("its end releases the session", !s.hostState.driving && !s.hostState.turnActive);
  s.stop();
}
{
  const s = seat();
  s.hostState.sessionId = undefined;
  const refused = await s.dispatcher.turn!({ text: "hi", images: [] }).then(() => "started", (e) => (e instanceof CommandRefused ? `${e.code}: ${e.message}` : String(e)));
  check("a turn before Jcode's session is ready is refused and sends nothing",
    refused === "failed-precondition: Jcode's session is not ready" && s.client.sent.length === 0, refused);
  s.stop();
}

{
  const s = seat();
  s.frame("connection_phase", { session_id: "another", phase: "sending request" });
  s.frame("connection_phase", { phase: "unknown" });
  check("another session and an unknown phase leave the seat idle", !s.hostState.turnActive && !s.activity.length);
  // Jcode 0.99.0 can report the terminal's request without sending session_status.
  s.frame("connection_phase", { phase: "sending request" });
  s.queue({ text: "after the terminal", images: [] });
  await s.drive();
  check("the owner stays queued before the terminal's first token", !s.client.sent.length && !s.outcomes.length, s.outcomes);
  s.frame("connection_phase", { phase: "waiting for response" });
  s.frame("turn_done", { session_id: "another" });
  await s.drive();
  check("the same terminal turn keeps the seat working", !s.client.sent.length && JSON.stringify(s.activity) === "[true]", s.activity);
  s.frame("turn_done");
  check("terminal completion publishes idle without a status frame", JSON.stringify(s.activity) === "[true,false]", s.activity);
  await s.drive();
  check("the next drive starts the queued owner turn once", s.client.sent.length === 1 &&
    s.client.sent[0]?.content.endsWith("after the terminal") && JSON.stringify(s.outcomes) === '["started"]', s.outcomes);
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}

console.log("a turn's run closes with the turn's outcome");
{
  const s = seat();
  s.hostState.briefed = true;
  s.queue({ text: "FAILSTREAM please", images: [] });
  await s.drive();
  await tick();
  s.client.sent[0].fail("internal", "fake provider refused this request");
  await tick();
  check("an owner's turn Jcode fails closes its run with the error, not as finished",
    s.closes.length === 1 && /^error: .*fake provider refused this request$/.test(s.closes[0]!), s.closes);
  s.closes.length = 0;
  s.queue({ text: "Say hello.", images: [] });
  await s.drive();
  await tick();
  s.client.sent[1].finish();
  await tick();
  check("an owner's turn that ends well closes its run as finished", s.closes.length > 0 && s.closes.every((c) => c === "finished"), s.closes);
  s.stop();
}
{
  const s = seat();
  s.frame("session_status", { status: "busy" });
  s.frame("error", { code: "internal", message: "provider refused" });
  s.frame("turn_done");
  check("a turn the TUI owns that Jcode fails closes its run with the error", s.closes.length === 1 && /^error: .*provider refused$/.test(s.closes[0]!), s.closes);
  s.closes.length = 0;
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done");
  check("a turn the TUI owns that ends well closes its run as finished", JSON.stringify(s.closes) === '["finished"]', s.closes);
  s.closes.length = 0;
  s.frame("error", { code: "internal", message: "between turns" });
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done");
  check("an error frame between turns does not fail the next turn", JSON.stringify(s.closes) === '["finished"]', s.closes);
  s.stop();
}
{
  // A request's late reply, as the SDK emits an error reply after its waiter timed out.
  const s = seat();
  s.frame("session_status", { status: "busy" });
  s.hostState.surfacedIds = ["accepted-1"];
  s.frame("error", { code: "unknown_session", message: "not attached", reply_to: 42 });
  check("a late unknown_session reply leaves the accepted ledger as it was", JSON.stringify(s.hostState.surfacedIds) === '["accepted-1"]', s.hostState.surfacedIds);
  s.frame("turn_done");
  check("and does not fail the TUI turn", JSON.stringify(s.closes) === '["finished"]', s.closes);
  s.closes.length = 0;
  s.frame("session_status", { status: "busy" });
  s.frame("error", { code: "internal", message: "provider refused" });
  s.frame("turn_done");
  check("control: an error frame with no reply_to during a TUI turn is still that turn's error", s.closes.length === 1 && /provider refused$/.test(s.closes[0]!), s.closes);
  s.stop();
}

{
  const s = seat();
  // The attached terminal can run a tool and fail without a session_status frame.
  s.frame("turn_stopped", { reason: "failure" });
  s.client.emit("harness_error", { ev: "error", code: "internal", message: "unscoped detail" });
  check("a terminal stop waits for turn_done", s.closes.length === 0, s.closes);
  s.frame("turn_done", { session_id: "another" });
  s.frame("turn_done");
  check("a scoped terminal failure without busy closes as an error without the unscoped detail",
    s.closes.length === 1 && s.closes[0]!.startsWith("error:") && !s.closes[0]!.includes("unscoped detail"), s.closes);
  s.closes.length = 0;
  s.frame("turn_done");
  check("the next terminal turn finishes normally", JSON.stringify(s.closes) === '["finished"]', s.closes);
  s.closes.length = 0;
  s.frame("connection_phase", { phase: "sending request" });
  s.frame("turn_stopped", { reason: "failure" });
  s.client.emit("harness_error", { ev: "error", code: "internal", message: "unscoped detail" });
  s.frame("turn_done");
  check("a provider phase does not let unscoped detail replace the terminal failure",
    s.closes.length === 1 && s.closes[0]!.startsWith("error:") && !s.closes[0]!.includes("unscoped detail"), s.closes);
  s.closes.length = 0;
  s.frame("turn_stopped", { session_id: "another", reason: "failure" });
  s.client.emit("turn_stopped", { ev: "turn_stopped", reason: "failure" });
  s.frame("turn_done");
  check("foreign and unscoped stops do not mark a turn failed", JSON.stringify(s.closes) === '["finished"]', s.closes);
  s.closes.length = 0;
  s.frame("turn_stopped", { reason: "interrupted" });
  s.frame("turn_done", { success: false, stop_reason: "interrupted" });
  check("an interrupted terminal turn closes its run with the stop, never as finished", s.closes.length === 1 && /stopped: interrupted/.test(s.closes[0]!), s.closes);
  s.closes.length = 0;
  s.hostState.hostRun = s.hostState.hostTurnOpen = true;
  s.frame("turn_stopped", { reason: "failure" });
  s.frame("turn_done");
  check("the host still owns its own failed turn's close", s.closes.length === 0, s.closes);
  s.hostState.hostRun = s.hostState.hostTurnOpen = false;
  s.frame("turn_stopped", { reason: "failure" });
  s.hostState.sessionId = "replacement";
  s.frame("turn_done", { session_id: "replacement" });
  check("a replacement session does not inherit the stop", JSON.stringify(s.closes) === '["finished"]', s.closes);
  s.stop();
}

console.log("Jcode usage");
{
  const s = seat();
  const emit = (ev: string, fields: Record<string, unknown>, session = SESSION) => s.client.emit(ev, { v: 1, ev, session_id: session, ...fields });
  const usage = () => s.dispatcher.usage!();
  check("the dispatcher answers usage", typeof s.dispatcher.usage === "function");
  check("before Jcode reported a call, usage has no context", JSON.stringify(await usage()) === "{}", await usage());
  // Jcode 0.99.0 sends no effective_budget with a call (measured: 10 of 10 token_usage frames). It
  // reports the window its own context meter uses through the `info` runtime command, which takes
  // the session's lock, so it is read while the session is idle: at a model's arrival and a turn's end.
  s.client.infoBusy = true;
  emit("runtime_info", { provider: "cliproxy", model: "gpt-6.2-sol", routes: [] });
  emit("model_info", { provider: "cliproxy", model: "claude-haiku-5-5" });
  emit("token_usage", { input: 10250, output: 5, cache_read_input: 9728 });
  await tick();
  check("while Jcode refuses `info` as busy and sent no budget, usage has no context yet", JSON.stringify(await usage()) === "{}", await usage());
  s.client.infoBusy = false;
  emit("turn_done", {});
  await tick();
  check("at the turn's end the seat asks Jcode's `info` for this session", s.client.infoAsked.at(-1) === `${SESSION}:info`, s.client.infoAsked);
  check("a Jcode that sends no budget, as 0.99.0 does, gives the call's context against the window `info` reports",
    JSON.stringify(await usage()) === JSON.stringify({ context: { used: 10250, size: 1_000_000 } }), await usage());
  s.client.contextWindow = 200_000;
  emit("model_info", { provider: "cliproxy", model: "claude-haiku-5-5" });
  await tick();
  check("the same model reported again reads no new window", (await usage()).context?.size === 1_000_000, await usage());
  s.client.infoBusy = true;
  s.client.infoModel = "claude-sonnet-5-5";
  emit("model_info", { provider: "cliproxy", model: "claude-sonnet-5-5" });
  await tick();
  check("another model drops the previous model's window, and a busy Jcode leaves it unknown", JSON.stringify(await usage()) === "{}", await usage());
  s.client.infoBusy = false;
  emit("turn_done", {});
  await tick();
  check("the next turn's end reads the new model's window", (await usage()).context?.size === 200_000, await usage());
  emit("turn_done", {}, "session_other");
  await tick();
  check("another session's turn end asks Jcode nothing for this seat", s.client.infoAsked.every((x) => x.startsWith(`${SESSION}:`)), s.client.infoAsked);
  emit("token_usage", { input: 10250, output: 5, cache_read_input: 9728, effective_budget: 1_050_000 });
  check("an OpenAI-compatible call counts its input, which holds the cache reads, against Jcode's budget",
    JSON.stringify(await usage()) === JSON.stringify({ context: { used: 10250, size: 1_050_000 } }), await usage());
  emit("token_usage", { input: 120, output: 5, cache_read_input: 9000, cache_creation_input: 300, effective_budget: 1_050_000 });
  check("a call whose cache reads exceed its input is split accounting, so reads and writes are added",
    JSON.stringify(await usage()) === JSON.stringify({ context: { used: 9420, size: 1_050_000 } }), await usage());
  emit("model_info", { provider: "Anthropic", model: "claude-opus-5" });
  emit("token_usage", { input: 40, output: 9, cache_read_input: 30, effective_budget: 200_000 });
  check("on Anthropic, cache reads are always added to the input",
    JSON.stringify(await usage()) === JSON.stringify({ context: { used: 70, size: 200_000 } }), await usage());
  emit("model_info", { provider: "OpenAI", model: "gpt-5.5" });
  emit("token_usage", { input: 400, output: 9, cache_read_input: 900, cache_creation_input: 50, effective_budget: 400_000 });
  check("on OpenAI, the input alone is the context", JSON.stringify(await usage()) === JSON.stringify({ context: { used: 400, size: 400_000 } }), await usage());
  emit("token_usage", { input: 1, output: 1, effective_budget: 9 }, "session_other");
  check("another session's call is not this seat's", (await usage()).context?.used === 400, await usage());
  s.stop();
}
{
  console.log("a Jcode bridge without runtime commands");
  const s = seat();
  s.client.capabilities = ["sessions", "streaming", "runtime_info"];
  const emit = (ev: string, fields: Record<string, unknown>) => s.client.emit(ev, { v: 1, ev, session_id: SESSION, ...fields });
  emit("model_info", { provider: "cliproxy", model: "claude-haiku-5-5" });
  emit("token_usage", { input: 10250, output: 5, cache_read_input: 9728 });
  emit("turn_done", {});
  await tick();
  check("is asked nothing, and with no budget usage has no context", s.client.infoAsked.length === 0 && JSON.stringify(await s.dispatcher.usage!()) === "{}", s.client.infoAsked);
  s.stop();
}

for (const eventsOn of [false, true]) {
  console.log(`a model switch holds turns out until Jcode answers it, events ${eventsOn ? "on" : "off"}`);
  const s = seat(eventsOn);
  const switching = s.dispatcher.setModel!("gpt-7", undefined);
  await tick();
  check("the switch is sent to Jcode", s.client.switches.length === 1);
  s.dm("peer asks during the switch");
  // A drive that started a turn would not settle until the turn ended.
  void s.drive();
  await tick();
  check("inbox traffic that arrives while Jcode has not answered the switch starts no turn", s.client.sent.length === 0, s.client.sent.map((x) => x.content));
  check("a second switch while the first is unanswered is refused",
    await s.dispatcher.setModel!("gpt-8", undefined).then(() => "took", (e) => (e instanceof CommandRefused ? e.code : String(e))) === "failed-precondition");
  s.client.switches[0]!.release();
  const switched = await switching;
  check("the switch answers with the model Jcode runs", switched.model === "gpt-7", switched);
  await tick();
  check("once Jcode answers, the inbox waiting behind it goes in a turn", s.client.sent.length === 1 && s.client.sent[0]!.content.includes("peer asks during the switch"),
    s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}

{
  console.log("a drive already waiting on events when a switch starts does not start a turn");
  const s = seat(true);
  s.dm("peer asks before the switch");
  void s.drive();
  const switching = s.dispatcher.setModel!("gpt-7", undefined);
  await tick();
  check("the drive that passed its first check before the switch starts no turn", s.client.sent.length === 0 && s.client.switches.length === 1, s.client.sent.map((x) => x.content));
  s.client.switches[0]!.release();
  await switching;
  await tick();
  check("the waiting inbox goes in a turn once the switch is answered", s.client.sent.length === 1, s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}

console.log("a model switch Jcode refuses releases the session");
{
  const s = seat();
  s.client.setModel = async () => { throw new HarnessError("invalid_request", "unknown model gpt-0"); };
  const refused = await s.dispatcher.setModel!("gpt-0", undefined).then(() => "took", (e) => (e instanceof CommandRefused ? e.code : String(e)));
  check("Jcode's refusal is the switch's refusal, and the session is free again", refused === "failed-precondition" && !s.hostState.driving, { refused, driving: s.hostState.driving });
  s.dm("peer asks after the refusal");
  void s.drive();
  await tick();
  check("the next drive starts a turn", s.client.sent.length === 1, s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}

for (const eventsOn of [false, true]) {
  console.log(`a native command holds turns out until Jcode answers it, events ${eventsOn ? "on" : "off"}`);
  const s = seat(eventsOn);
  s.queue({ target: "command", name: "compact", args: "" });
  s.dm("peer asks during the compact");
  // Two drives at once, as the host's wake and command listeners both start one.
  void s.drive();
  void s.drive();
  await tick();
  check("the compact is sent to Jcode", s.client.compacts.length === 1);
  check("while Jcode has not answered the compact, no drive starts a turn", s.client.sent.length === 0, s.client.sent.map((x) => x.content));
  s.client.compacts[0]!();
  await tick();
  check("once Jcode answers it, the inbox waiting behind it goes in one turn", s.client.sent.length === 1 && s.client.sent[0]!.content.includes("peer asks during the compact"),
    s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}

console.log("a session steer the bridge has not answered holds queued work (J2)");
{
  const s = seat();
  let held = 1;
  s.hostState.sessionSteerHold = { inFlight: () => held, settled: async () => true, idle: () => {}, onChange: () => {} };
  s.queue({ target: "command", name: "compact", args: "" });
  await s.drive();
  await tick();
  check("a queued command waits while a session steer is in flight", s.client.compacts.length === 0 && !s.hostState.driving);
  held = 0;
  // `drive` runs a queued command to its answer (host-turns.ts, the queued-command loop's
  // `await agent.dispatchNextCommand()`), and the compact answers only below.
  void s.drive();
  await tick();
  check("it runs once the steer settles", s.client.compacts.length === 1);
  s.client.compacts[0]!();
  await tick();
  s.stop();
}
{
  const s = seat(true);
  let held = 0;
  s.hostState.sessionSteerHold = { inFlight: () => held, settled: async () => true, idle: () => {}, onChange: () => {} };
  s.queue({ target: "command", name: "compact", args: "" });
  const driving = s.drive();
  held = 1;
  await driving;
  await tick();
  check("a steer written while the drive awaited its events stops the command too", s.client.compacts.length === 0 && !s.hostState.driving);
  s.stop();
}
{
  const s = seat();
  s.hostState.sessionSteerHold = { inFlight: () => 0, settled: async () => true, idle: () => {}, onChange: () => {} };
  s.queue({ target: "command", name: "compact", args: "" });
  void s.drive();
  await tick();
  check("control: with no steer in flight, the queued command runs at once", s.client.compacts.length === 1);
  s.client.compacts[0]!();
  await tick();
  s.stop();
}

console.log("a send that meets a steer's hold at the gate is given back unsent, and only a native turn takes the automatic steer");
/** A seat whose dispatch gate is busy with another send until `open()`, and whose steer hold is `held`. */
function gatedSeat() {
  let open!: () => void;
  let busyGate = true;
  const gate = async (operation: () => Promise<unknown>) => {
    if (busyGate) { busyGate = false; await new Promise<void>((res) => { open = res; }); }
    return operation();
  };
  const s = seat(false, gate);
  const hold = { held: 0 };
  s.hostState.sessionSteerHold = { inFlight: () => hold.held, idle: () => {}, onChange: () => {}, settled: async () => hold.held === 0 };
  return { s, hold, open: () => open() };
}
{
  const { s, hold, open } = gatedSeat();
  s.queue({ text: "owner words", images: [] });
  const driving = s.drive();
  await tick();
  hold.held = 1;
  open();
  await tick();
  check("a selected owner turn that met a steer's hold at the gate sends nothing, and goes back unsent",
    s.client.sent.length === 0 && s.hostState.parkedPrompt !== undefined && !s.hostState.driving && !s.hostState.hostRun);
  hold.held = 0;
  void s.drive();
  await tick(60);
  check("control: a steer that starts no turn lets the owner turn run once it settles", s.client.sent.length === 1 && s.client.sent[0]!.content.endsWith("owner words"), s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await driving.catch(() => undefined);
  await tick();
  s.stop();
}
{
  const { s, hold, open } = gatedSeat();
  s.hostState.pendingKickoff = "KICKOFF";
  void s.drive();
  await tick();
  hold.held = 1;
  open();
  await tick();
  check("a kickoff that met a hold at the gate stays pending, so a reconnect redrives it", s.client.sent.length === 0 && s.hostState.pendingKickoff === "KICKOFF");
  hold.held = 0;
  void s.drive();
  await tick(60);
  check("it runs once the hold ends", s.client.sent.length === 1 && s.client.sent[0]!.content.includes("KICKOFF"), s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  const { s, hold, open } = gatedSeat();
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  hold.held = 1;
  open();
  await tick();
  // The steer starts a native turn, which fails and ends while the owner turn is parked.
  s.frame("session_status", { status: "busy" });
  hold.held = 0;
  void s.drive();
  await tick(60);
  check("while the steer's native turn runs, the owner turn is not sent", s.client.sent.length === 0 && s.hostState.turnActive);
  s.frame("error", { code: "internal", message: "steer turn failed" });
  s.frame("turn_done");
  check("that native turn reports its own error and end", s.closes.some((c) => /steer turn failed$/.test(c)), s.closes);
  void s.drive();
  await tick(60);
  check("the owner turn runs only after that turn's turn_done", s.client.sent.length === 1, s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  const s = seat();
  s.hostState.sessionSteerHold = { inFlight: () => 1, settled: async () => true, idle: () => {}, onChange: () => {} };
  s.hostState.driving = true;
  check("a directed DM during inbox selection, with only a hold, is not soft-interrupted", !s.turnBusy());
  s.hostState.driving = false;
  s.frame("session_status", { status: "busy" });
  check("control: during a native turn, a directed DM is still steered in", s.turnBusy());
  s.frame("turn_done");
  s.stop();
}

{
  // The fallback's message waits at the gate while a steer takes the hold: the check it makes once
  // it has the gate writes nothing.
  let held = 0;
  const host = {
    unsettledLapsedDispatches: 0, acceptanceSuspectUntilBridgeReplaced: false, nativeTurn: false, hostRun: false,
    sessionSteerHold: { inFlight: () => held, idle: () => {}, onChange: () => {}, settled: async () => true },
  } as unknown as HostTurnState;
  const gate = steerGate(host, { releaseInFlight: () => {} } as never, () => async () => {}, () => {});
  check("control: with no hold, a fallback message at the gate may write", gate.mayWrite());
  held = 1;
  check("a fallback message waiting at the gate while a steer takes the hold writes nothing", !gate.mayWrite());
}

console.log("the gate writes only on the current, trusted client and never into a native turn");
{
  // A lost reply starts recovery while a send waits at the gate: nothing on the old client.
  const { s, open } = gatedSeat();
  s.hostState.pendingKickoff = "KICKOFF";
  void s.drive();
  await tick();
  const old = s.hostState.client;
  s.hostState.acceptanceSuspectUntilBridgeReplaced = true;
  s.hostState.reconnecting = true;
  open();
  await tick();
  check("control: a lost reply, with the recovery unused, still gives a waiting send back: nothing on the old client, kickoff kept",
    s.client.sent.length === 0 && s.hostState.pendingKickoff === "KICKOFF");
  // The replacement: a new client, the suspicion cleared, and recovery's own redrive.
  const fresh = new (s.client.constructor as new () => typeof s.client)();
  s.hostState.client = fresh as unknown as JcodeClient;
  s.hostState.reconnecting = false;
  s.hostState.acceptanceSuspectUntilBridgeReplaced = false;
  void s.drive();
  await tick(60);
  check("the kickoff then runs once, on the replacement", s.client.sent.length === 0 && fresh.sent.length === 1 && fresh.sent[0]!.content.includes("KICKOFF"),
    { old: s.client.sent.length, fresh: fresh.sent.length });
  void old;
  fresh.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // The queued tier marks the client suspect before it requests a replacement. A host turn still
  // dispatches once, unattributed, and no give-back loop runs.
  const s = seat();
  s.hostState.acceptanceSuspectUntilBridgeReplaced = true;
  s.hostState.pendingKickoff = "KICKOFF";
  void s.drive();
  await tick(80);
  check("with the queued tier's suspect flag set and no recovery yet, a host turn is dispatched once, with no give-back loop",
    s.client.sent.length === 1 && s.client.sent[0]!.content.includes("KICKOFF") && s.hostState.pendingKickoff === undefined, s.client.sent.length);
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // Control: with no waiter at the gate, the kickoff runs once on the replacement.
  const s = seat();
  s.hostState.pendingKickoff = "KICKOFF";
  const fresh = new (s.client.constructor as new () => typeof s.client)();
  s.hostState.client = fresh as unknown as JcodeClient;
  void s.drive();
  await tick(60);
  check("control: with no waiter, the kickoff runs once on the replacement", fresh.sent.length === 1 && s.client.sent.length === 0);
  fresh.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // A native turn reported while a host prompt waits, with the steer answered: nothing until turn_done.
  const { s, open } = gatedSeat();
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  s.frame("session_status", { status: "busy" });
  open();
  await tick();
  check("a native turn reported while a host prompt waits at the gate: nothing is sent", s.client.sent.length === 0);
  s.frame("turn_done");
  await tick(60);
  check("after its turn_done the prompt runs once, driven by the idle end's redrive", s.client.sent.length === 1, s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // The reply lands between the gate's answer and giveBack; the kickoff is sent once, unprompted.
  // The hold is taken inside the gate, so the gate answers held; it ends before giveBack runs, and the
  // hold's own settle callback never drives, so only giveBack's redrive can send the kickoff.
  let held = 0;
  const answers: unknown[] = [];
  const s = seat(false, async (operation) => {
    // Only the first send meets the hold.
    if (answers.length === 0) held = 1;
    const r = await operation();
    answers.push(r);
    held = 0;
    return r;
  });
  s.hostState.sessionSteerHold = { inFlight: () => held, idle: () => {}, onChange: () => {}, settled: async () => held === 0 };
  s.hostState.pendingKickoff = "KICKOFF";
  void s.drive();
  await tick(80);
  check("the gate answered held for the first send", JSON.stringify(answers[0]) === '{"held":true}', answers);
  check("a hold that ends between the gate's answer and giving back still gets the kickoff sent once", s.client.sent.length === 1 && s.client.sent[0]!.content.includes("KICKOFF"),
    s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // A first automatic prompt given back, then sent: its text carries the briefing once.
  const { s, hold, open } = gatedSeat();
  s.dm("first message");
  void s.drive();
  await tick();
  hold.held = 1;
  open();
  await tick();
  check("a first prompt given back leaves the briefing owed", s.client.sent.length === 0 && s.hostState.briefed === false);
  hold.held = 0;
  void s.drive();
  await tick(60);
  const text = s.client.sent[0]?.content ?? "";
  check("sent later, its text carries the briefing once", s.client.sent.length === 1 && text.split("BRIEFING").length === 2, text);
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // A first owner turn carrying the briefing is given back, then runs; a later automatic prompt
  // carries no second briefing.
  const { s, hold, open } = gatedSeat();
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  hold.held = 1;
  open();
  await tick();
  check("a parked owner turn keeps its briefing given", s.client.sent.length === 0 && s.hostState.briefed === true && s.hostState.parkedPrompt !== undefined);
  hold.held = 0;
  void s.drive();
  await tick(60);
  s.client.sent[0]?.finish();
  await tick();
  s.dm("after the owner turn");
  void s.drive();
  await tick(60);
  const texts = s.client.sent.map((x) => x.content);
  check("the briefing appears once, in the owner turn", texts.length === 2 && texts[0]!.startsWith("BRIEFING") && !texts[1]!.includes("BRIEFING"), texts);
  s.client.sent[1]?.finish();
  await tick();
  s.stop();
}
{
  // A hold, an owner turn given back, then a stop: the owner's run is refused, and nothing is written.
  const { s, hold, open } = gatedSeat();
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  hold.held = 1;
  open();
  await tick();
  await beginStop(s.hostState);
  await tick();
  check("a parked owner turn is refused when the seat stops, and nothing is written",
    s.client.sent.length === 0 && s.hostState.parkedPrompt === undefined && s.outcomes.some((o) => o.startsWith("refused failed-precondition: the seat stopped")), s.outcomes);
}

{
  // A request released with no reply retires its connection before the next host turn.
  const host = { client: { id: "old" }, acceptanceSuspectUntilBridgeReplaced: false, bridgeRecoveryUsed: false, stopping: false } as unknown as HostTurnState;
  const recovered: unknown[] = [];
  let ended = 0;
  retireOnLostReply(host, async (lost, preserve) => { recovered.push([lost, preserve]); }, async () => { ended++; });
  host.replyLost!({ id: "other" } as never);
  check("control: a reply lost on a client already replaced changes nothing", recovered.length === 0 && !host.acceptanceSuspectUntilBridgeReplaced);
  host.replyLost!(host.client!);
  check("a reply lost on the current client marks it suspect and replaces only the API connection",
    host.acceptanceSuspectUntilBridgeReplaced && recovered.length === 1 && (recovered[0] as unknown[])[1] === true && ended === 0);
  // Once the one recovery is spent, a lost reply ends the seat.
  host.bridgeRecoveryUsed = true;
  host.replyLost!(host.client!);
  check("a lost reply with the recovery spent ends the seat", ended === 1 && recovered.length === 1);
}

console.log("one recovery per connection, own ids at give-back, a stopping seat parks nothing, native phases at the gate");
{
  // Two lost replies on the same client before the replacement attaches: one recovery, no shutdown.
  const host = { client: { id: "old" }, acceptanceSuspectUntilBridgeReplaced: false, bridgeRecoveryUsed: false, stopping: false, reconnecting: false } as unknown as HostTurnState;
  const recovered: unknown[] = [];
  let ended = 0;
  // As recoverBridge does: the recovery is spent and the connection is being replaced before any await.
  retireOnLostReply(host, async (lost) => { recovered.push(lost); host.bridgeRecoveryUsed = true; host.reconnecting = true; }, async () => { ended++; });
  const old = host.client!;
  host.replyLost!(old);
  host.replyLost!(old);
  check("two lost replies on one client before its replacement: one recovery, and the seat does not end", recovered.length === 1 && ended === 0, { recovered: recovered.length, ended });
  host.client = { id: "fresh" } as never;
  host.reconnecting = false;
  host.replyLost!(host.client!);
  check("control: a lost reply on the replacement, with the recovery spent, ends the seat", ended === 1 && recovered.length === 1);
}
{
  // An owner prompt waits at the gate; a native turn starts and takes a peer delivery in; the gate
  // gives the prompt back. The delivery is the native turn's: acked once at its end, never sent again.
  const { s, open } = gatedSeat();
  s.dm("peer delivery");
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  s.frame("session_status", { status: "busy" });
  // As the soft interrupt's acceptance does: the delivery is promoted into the containing turn's ledger.
  s.accept("peer delivery");
  open();
  await tick();
  check("the owner prompt goes back unsent, and the native turn keeps the delivery", s.client.sent.length === 0 && s.hostState.native.ids.includes("peer delivery"), s.hostState.native.ids);
  s.frame("turn_done");
  await tick(60);
  check("the delivery is acked once at the native turn's end, and its hold released",
    s.acked.filter((k) => k === "peer delivery").length === 1 && s.releasedKeys.includes("peer delivery"), { acked: s.acked, released: s.releasedKeys });
  s.client.sent[0]?.finish();
  await tick(60);
  s.client.sent[1]?.finish();
  await tick();
  check("the parked owner turn runs once, and the delivery is never sent again",
    s.client.sent.filter((x) => x.content.endsWith("owner words")).length === 1 && !s.client.sent.some((x) => x.content.includes("peer delivery")), s.client.sent.map((x) => x.content));
  s.stop();
}
{
  // Stop starts while an owner turn waits at the gate under a hold.
  const { s, hold, open } = gatedSeat();
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  hold.held = 1;
  s.stop();
  open();
  await tick();
  check("stop while an owner turn waits at the gate: failed-precondition, nothing written, nothing parked",
    s.client.sent.length === 0 && s.hostState.parkedPrompt === undefined && s.outcomes.some((o) => o.startsWith("refused failed-precondition: the seat stopped")), s.outcomes);
}
{
  // Stop starts between the gate's answer and giveBack.
  let held = 0;
  let stopNow = (): void => {};
  const s = seat(false, async (operation) => {
    held = 1;
    const r = await operation();
    stopNow();
    held = 0;
    return r;
  });
  stopNow = () => s.stop();
  s.hostState.sessionSteerHold = { inFlight: () => held, idle: () => {}, onChange: () => {}, settled: async () => held === 0 };
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick(60);
  check("stop between the gate's answer and giving back: failed-precondition, nothing written, nothing parked",
    s.client.sent.length === 0 && s.hostState.parkedPrompt === undefined && s.outcomes.some((o) => o.startsWith("refused failed-precondition: the seat stopped")), s.outcomes);
}
{
  // A native "sending request" phase, with no session_status, while a host prompt waits at the gate.
  const { s, open } = gatedSeat();
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  s.frame("connection_phase", { phase: "sending request" });
  check("a native phase while a host prompt waits at the gate marks a native turn", s.hostState.nativeTurn === true);
  open();
  await tick();
  check("nothing is written while that native turn runs", s.client.sent.length === 0);
  s.frame("turn_done");
  await tick(60);
  check("after its end the prompt runs once", s.client.sent.length === 1 && s.client.sent[0]!.content.endsWith("owner words"), s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // Control: the phases of the host's own dispatched run mark no native turn.
  const s = seat();
  s.hostState.briefed = true;
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  s.frame("connection_phase", { phase: "sending request" });
  s.frame("connection_phase", { phase: "streaming" });
  check("control: the host's own run's phases mark no native turn", s.client.sent.length === 1 && s.hostState.hostRun && s.hostState.nativeTurn !== true);
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}

console.log("a native turn's deliveries are settled by that turn, and an unsent prompt touches no run but its own");
{
  // Completion first: the native turn takes P and ends cleanly before the gate opens; then stop
  // refuses the owner turn before its send.
  const { s, open } = gatedSeat();
  s.dm("P");
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  s.frame("session_status", { status: "busy" });
  s.accept("P");
  s.frame("turn_done");
  await tick(20);
  check("a native turn that took P and ended cleanly while an owner prompt waits at the gate acks P once",
    s.acked.filter((k) => k === "P").length === 1 && s.hostState.native.ids.length === 0, s.acked);
  const releasedBefore = s.releasedKeys.filter((k) => k === "P").length;
  s.stop();
  open();
  await tick(20);
  check("the owner's refusal before send then neither releases P again nor sends it",
    s.outcomes.some((o) => o.startsWith("refused failed-precondition: the seat stopped")) && s.client.sent.length === 0
    && s.releasedKeys.filter((k) => k === "P").length === releasedBefore && s.acked.filter((k) => k === "P").length === 1, { outcomes: s.outcomes, released: s.releasedKeys });
}
{
  // The native turn fails; then the owner's run succeeds.
  const { s, open } = gatedSeat();
  s.hostState.briefed = true;
  s.dm("P");
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  s.frame("session_status", { status: "busy" });
  s.accept("P");
  s.frame("error", { code: "internal", message: "native turn failed" });
  s.frame("turn_done");
  await tick(20);
  check("a native turn that failed releases P, unacked", s.releasedKeys.includes("P") && !s.acked.includes("P") && s.hostState.native.ids.length === 0, { acked: s.acked, released: s.releasedKeys });
  open();
  await tick(60);
  s.client.sent.find((x) => x.content.endsWith("owner words"))?.finish();
  await tick(60);
  check("the owner's run then succeeds without acking P", s.client.sent.some((x) => x.content.endsWith("owner words")) && !s.acked.includes("P"), { acked: s.acked, sent: s.client.sent.map((x) => x.content) });
  for (const x of s.client.sent) x.finish();
  await tick();
  s.stop();
}
{
  // Control: during a dispatched host run, an accepted delivery is the run's, acked at its end.
  const s = seat();
  s.hostState.briefed = true;
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  s.accept("Q");
  check("control: a delivery accepted during a dispatched host run joins that run's ledger", s.hostState.surfacedIds.includes("Q") && !s.hostState.native.ids.includes("Q"));
  s.client.sent[0]?.finish();
  await tick(20);
  check("control: and is acked once, at the run's end", s.acked.filter((k) => k === "Q").length === 1, s.acked);
  s.stop();
}
{
  // Stop while an owner prompt waits, with a native turn holding a promoted delivery and events on.
  let open!: () => void;
  let first = true;
  const s = seat(true, async (operation) => {
    if (first) { first = false; await new Promise<void>((res) => { open = res; }); }
    return operation();
  });
  s.hostState.sessionSteerHold = { inFlight: () => 0, idle: () => {}, onChange: () => {}, settled: async () => true };
  s.dm("P");
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick(20);
  s.frame("session_status", { status: "busy" });
  s.accept("P");
  s.stop();
  open();
  await tick(20);
  check("stop before dispatch: the owner turn gets failed-precondition, nothing is closed or counted, P stays with the native turn",
    s.outcomes.some((o) => o.startsWith("refused failed-precondition: the seat stopped")) && s.closes.length === 0
    && s.hostState.consecutiveFailures === 0 && s.hostState.native.ids.includes("P") && s.hostState.turnActive && s.hostState.nativeTurn === true,
    { outcomes: s.outcomes, closes: s.closes, failures: s.hostState.consecutiveFailures, native: s.hostState.native.ids });
  s.frame("turn_done");
  await tick(20);
  check("the native run then ends with its own result and acks its own delivery", JSON.stringify(s.closes) === '["finished"]' && s.acked.filter((k) => k === "P").length === 1, { closes: s.closes, acked: s.acked });
}
{
  // A once task settled while its send waited at the gate. No native turn runs, so the gate's
  // own checks pass and the turns' permit is what refuses; the ledgers hold nothing of other runs.
  let open!: () => void;
  let first = true;
  const s = seat(true, async (operation) => {
    if (first) { first = false; await new Promise<void>((res) => { open = res; }); }
    return operation();
  });
  s.hostState.briefed = true;
  s.dm("mine");
  s.onceTask();
  void s.drive();
  await tick(20);
  s.refuseClaims();
  open();
  await tick(60);
  check("a once task settled at the gate: no turn failure, no run closed, only the prompt's own id released, and its delivery sent again at once without the task",
    s.hostState.consecutiveFailures === 0 && s.closes.length === 0 && JSON.stringify(s.releasedKeys) === '["mine"]'
    && s.client.sent.length === 1 && s.client.sent[0]!.content.includes("mine") && !s.client.sent[0]!.content.includes("ONCE TASK"),
    { failures: s.hostState.consecutiveFailures, closes: s.closes, released: s.releasedKeys, sent: s.client.sent.map((x) => x.content) });
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // Control: a send that failed after dispatch still counts as a turn failure.
  const s = seat();
  s.hostState.briefed = true;
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  s.client.sent[0]?.fail("internal", "provider failed");
  await tick(20);
  check("control: a send that failed after dispatch counts one turn failure and closes its run with the error",
    s.hostState.consecutiveFailures === 1 && s.closes.some((c) => c.startsWith("error:")), { failures: s.hostState.consecutiveFailures, closes: s.closes });
  s.stop();
}

console.log("a native turn's end acks only when clean and complete, and each delivery goes with the turn that took it");
{
  // A interrupted: turn_stopped interrupted, then turn_done success false.
  const s = seat();
  s.dm("P");
  s.frame("session_status", { status: "busy" });
  s.accept("P");
  s.frame("turn_stopped", { reason: "interrupted" });
  s.frame("turn_done", { success: false, stop_reason: "interrupted" });
  await tick();
  check("an interrupted native turn releases P unacked, and its run closes with the stop",
    s.releasedKeys.includes("P") && !s.acked.includes("P") && s.closes.length === 1 && /interrupted/.test(s.closes[0]!), { acked: s.acked, closes: s.closes });
  s.stop();
}
{
  // Controls: an ordinary native failure releases P unacked; a plain clean end acks P once.
  const f = seat();
  f.dm("P");
  f.frame("session_status", { status: "busy" });
  f.accept("P");
  f.frame("error", { code: "internal", message: "provider failed" });
  f.frame("turn_done");
  await tick();
  check("control: a native provider failure releases P unacked", f.releasedKeys.includes("P") && !f.acked.includes("P"), { acked: f.acked });
  f.stop();
  const c = seat();
  c.dm("P");
  c.frame("session_status", { status: "busy" });
  c.accept("P");
  c.frame("turn_done", { success: true });
  await tick();
  check("control: a plain clean native end acks P once", c.acked.filter((k) => k === "P").length === 1 && c.closes.length === 1 && c.closes[0] === "finished", { acked: c.acked, closes: c.closes });
  c.stop();
}

console.log("each turn settles exactly the deliveries Jcode names it took");
/** A seat in a native turn, with P handed over as a soft interrupt that no turn has taken yet. */
async function handedSeat() {
  const s = seat();
  s.hostState.briefed = true;
  s.dm("P");
  s.frame("session_status", { status: "busy" });
  await s.steer();
  await tick();
  return s;
}
{
  // Written during A, A ends clean before any turn took it, B's turn_start takes it, B fails.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0];
  check("a handover goes out as a soft_interrupt under a client_id of its own", typeof id === "string" && s.client.queuedSteers.get(id!)!.includes("P"));
  s.frame("turn_done", { success: true });
  await tick();
  check("A's clean end, which no injection named P for, acks nothing and cancels P by id",
    !s.acked.includes("P") && s.client.cancels.some((c) => c.includes(id!)), { acked: s.acked, cancels: s.client.cancels });
  check("P cancelled before any turn took it is released unacked, so the drive sends it once as a prompt",
    s.releasedKeys.includes("P") && s.client.sent.filter((x) => x.content.includes("P")).length === 1, { released: s.releasedKeys, sent: s.client.sent.map((x) => x.content) });
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // Written during A; Jcode starts B for it at turn_start, and B fails: P is released, never acked by A.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  // Jcode starts B for P at turn_start before the host's cancel of P is answered.
  s.frame("turn_done", { success: true });
  s.frame("session_status", { status: "busy" });
  s.client.inject("turn_start", [id]);
  check("control: the turn_start injection naming P was consumed", s.named("P"));
  s.frame("error", { code: "internal", message: "B failed" });
  s.frame("turn_done");
  await tick();
  check("P injected at B's turn_start, B fails: released unacked, never acked by A", !s.acked.includes("P") && s.releasedKeys.includes("P"), { acked: s.acked, released: s.releasedKeys });
  s.stop();
}
{
  // The inverse: A fails; B takes P and ends clean.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  s.client.inject("D", [id]);
  s.frame("error", { code: "internal", message: "A failed" });
  s.frame("turn_done");
  await tick();
  check("a turn that took P and failed releases it unacked", s.releasedKeys.includes("P") && !s.acked.includes("P"));
  s.stop();
  // The inverse, with A failing before any turn took P; B takes P and ends clean: P is acked once.
  const r = await handedSeat();
  const rid = [...r.client.queuedSteers.keys()][0]!;
  // A fails; before the host's cancel of P is answered, Jcode starts B for P at turn_start.
  r.frame("error", { code: "internal", message: "A failed" });
  r.frame("turn_done");
  r.frame("session_status", { status: "busy" });
  r.client.inject("turn_start", [rid]);
  check("control: B's turn_start injection naming P was consumed", r.named("P"));
  // A's end may rightly cancel P by id; only a cancel after B's injection would be wrong.
  const cancelsBeforeB = r.client.cancels.length;
  r.frame("turn_done", { success: true });
  await tick();
  check("the inverse: A fails, B takes P and ends clean: P is acked once, its only release is that ack, it is not sent again, and no cancel names it after B's injection",
    r.acked.filter((k) => k === "P").length === 1 && r.releasedKeys.filter((k) => k === "P").length === 1 && !r.client.sent.some((x) => x.content.includes("P")) &&
    !r.client.cancels.slice(cancelsBeforeB).some((c) => c.includes(rid)), { acked: r.acked, released: r.releasedKeys, cancels: r.client.cancels });
  r.stop();
}
{
  // M: P injected into B, B ends clean; C then fails.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  s.client.inject("D", [id]);
  check("control: the D injection naming P was consumed", s.named("P"));
  s.frame("turn_done", { success: true });
  await tick();
  check("M: P injected into B, B's clean end acks P once", s.acked.filter((k) => k === "P").length === 1, s.acked);
  s.frame("session_status", { status: "busy" });
  s.frame("error", { code: "internal", message: "C failed" });
  s.frame("turn_done");
  await tick();
  check("and C's failure does not touch P", s.acked.filter((k) => k === "P").length === 1 && s.releasedKeys.filter((k) => k === "P").length === 1, { acked: s.acked, released: s.releasedKeys });
  s.stop();
}
{
  // An owner turn Jcode reports took P acks P once at its clean end; one that took no P leaves it.
  const o = seat();
  o.hostState.briefed = true;
  o.queue({ text: "owner words", images: [] });
  void o.drive();
  await tick();
  o.dm("P");
  await o.steer();
  const oid = [...o.client.queuedSteers.keys()][0]!;
  o.client.inject("D", [oid]);
  check("control: the owner turn's D injection naming P was consumed", o.named("P"));
  o.client.sent[0]?.finish();
  await tick(20);
  check("an owner turn that Jcode reports took P acks P once at its clean end", o.acked.filter((k) => k === "P").length === 1, o.acked);
  o.stop();
  const n = seat();
  n.hostState.briefed = true;
  n.queue({ text: "owner words", images: [] });
  void n.drive();
  await tick();
  n.client.sent[0]?.finish();
  await tick(20);
  check("an owner turn that took no P leaves P untouched", !n.acked.includes("P") && !n.releasedKeys.includes("P"));
  n.stop();
}
{
  // Control: an interrupted turn that took P releases it.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  s.client.inject("D", [id]);
  s.frame("turn_stopped", { reason: "interrupted" });
  s.frame("turn_done", { success: false, stop_reason: "interrupted" });
  await tick();
  check("control: an interrupted turn that took P releases it unacked", s.releasedKeys.includes("P") && !s.acked.includes("P"), { acked: s.acked });
  s.stop();
}
{
  // Control: a bridge without soft_interrupt_ids gets no mid-turn handoff.
  const s = seat();
  s.client.capabilities = s.client.capabilities.filter((c) => c !== "soft_interrupt_ids");
  s.dm("P");
  s.frame("session_status", { status: "busy" });
  await s.steer();
  check("control: without soft_interrupt_ids, nothing is handed over mid-turn", s.client.queuedSteers.size === 0);
  s.frame("turn_done");
  await tick(20);
  check("and P goes out once the turn ends, as a host run", s.client.sent.filter((x) => x.content.includes("P")).length === 1, s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // A cancel not answered yet releases nothing: Jcode may still hold the words.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  s.client.holdCancels = true;
  s.frame("turn_done", { success: true });
  await tick();
  check("a cancel not answered yet leaves P held, and the drive does not send it again",
    s.client.cancels.some((c) => c.includes(id)) && !s.releasedKeys.includes("P") && !s.client.sent.some((x) => x.content.includes("P")), { released: s.releasedKeys, sent: s.client.sent.map((x) => x.content) });
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done", { success: true });
  check("an id already in an unanswered cancel is not asked for again", s.client.cancels.filter((c) => c.includes(id)).length === 1, s.client.cancels);
  s.frame("session_status", { status: "busy" });
  s.client.inject("turn_start", [id]);
  s.frame("turn_done", { success: true });
  await tick();
  check("a later turn that Jcode names for P settles it once, and P is never resent",
    s.acked.filter((k) => k === "P").length === 1 && !s.client.sent.some((x) => x.content.includes("P")), { acked: s.acked, sent: s.client.sent.map((x) => x.content) });
  s.stop();
}
{
  // Control: not_queued is no proof of removal, since Jcode may have drained P into a turn whose
  // injection is still on its way. With no injection, P is released at the next turn's end.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  s.client.queuedSteers.clear();
  s.frame("turn_done", { success: true });
  await tick();
  check("control: a cancel answered not_queued keeps P held and unsent",
    s.client.cancels.some((c) => c.includes(id)) && !s.releasedKeys.includes("P") && !s.acked.includes("P") && !s.client.sent.some((x) => x.content.includes("P")), { released: s.releasedKeys, sent: s.client.sent.map((x) => x.content) });
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done", { success: true });
  await tick();
  check("and the next turn's end, with no injection naming P, releases it, and the drive sends it once",
    s.releasedKeys.includes("P") && !s.acked.includes("P") && s.client.sent.filter((x) => x.content.includes("P")).length === 1, { released: s.releasedKeys, sent: s.client.sent.map((x) => x.content) });
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
/** A seat in a host run with P handed over to it as a soft interrupt that no turn has taken yet. */
async function hostRunHandedSeat() {
  const s = seat();
  s.hostState.briefed = true;
  s.dm("run-q");
  void s.drive();
  await tick();
  s.dm("P");
  await s.steer();
  await tick();
  const id = [...s.client.queuedSteers.entries()].find(([, content]) => content.includes("P"))?.[0];
  return { s, id: id! };
}
{
  // An advisory idle between a host run's tool rounds is not a turn's end.
  const { s, id } = await hostRunHandedSeat();
  s.frame("session_status", { status: "idle" });
  await tick();
  s.frame("session_status", { status: "busy" });
  check("an idle pulse between a host run's tool rounds cancels nothing", typeof id === "string" && s.client.cancels.length === 0 && s.client.queuedSteers.has(id), s.client.cancels);
  s.client.inject("D", [id]);
  s.client.sent[0]?.finish();
  await tick();
  check("P is injected at D into the host run, whose clean end acks it once", s.acked.filter((k) => k === "P").length === 1 && !s.client.sent.slice(1).some((x) => x.content.includes("P")), { acked: s.acked, sent: s.client.sent.map((x) => x.content) });
  s.stop();
}
{
  // The host run's turn_done, then in the same chunk a native turn Jcode starts for P, which fails,
  // all before run() settles.
  const { s, id } = await hostRunHandedSeat();
  s.frame("turn_done", { success: true });
  s.frame("session_status", { status: "busy" });
  s.client.inject("turn_start", [id]);
  check("control: the turn_start injection after the host run's turn_done was consumed", s.named("P"));
  s.frame("error", { code: "internal", message: "native turn failed" });
  s.frame("turn_done");
  s.client.sent[0]?.end();
  await tick();
  check("P injected at turn_start after the host run's turn_done goes to the native turn: released, not acked by the host run",
    s.releasedKeys.includes("P") && !s.acked.includes("P") && s.acked.includes("run-q"), { acked: s.acked, released: s.releasedKeys });
  s.stop();
}

console.log("a host run's outcome is fixed at its own turn_done");
{
  // One synchronous chunk: A takes P at D, A ends clean, B starts and fails, all before run() settles.
  const { s, id } = await hostRunHandedSeat();
  s.client.inject("D", [id]);
  check("control: the D injection into the host run was consumed", s.named("P"));
  s.frame("turn_done", { success: true });
  s.frame("session_status", { status: "busy" });
  s.frame("turn_stopped", { reason: "failure" });
  s.frame("error", { code: "internal", message: "B failed" });
  s.frame("turn_done", { success: false, stop_reason: "failure" });
  s.client.sent[0]?.end();
  await tick();
  check("A injects P, A ends clean, B fails: P is acked once, by A", s.acked.filter((k) => k === "P").length === 1, { acked: s.acked, released: s.releasedKeys });
  check("and is never sent again", !s.client.sent.slice(1).some((x) => x.content.includes("P")), s.client.sent.map((x) => x.content));
  s.stop();
}
{
  // Control: a host run that took P and was itself stopped releases P.
  const { s, id } = await hostRunHandedSeat();
  s.client.inject("D", [id]);
  s.frame("turn_stopped", { reason: "interrupted" });
  s.frame("turn_done", { success: false, stop_reason: "interrupted" });
  s.client.sent[0]?.end();
  await tick();
  check("control: a stopped host run that took P releases it unacked", s.releasedKeys.includes("P") && !s.acked.includes("P"), { acked: s.acked });
  s.stop();
}

console.log("not_queued holds an id to the next terminal frame");
{
  // Jcode drained P into a turn, then answers the cancel not_queued before the injection naming P.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  s.client.queuedSteers.clear();
  s.frame("turn_done", { success: true });
  await tick();
  check("control: the cancel was asked and answered not_queued", s.client.cancels.some((c) => c.includes(id)) && !s.named("P"));
  s.frame("session_status", { status: "busy" });
  s.client.inject("turn_start", [id]);
  check("control: the injection naming P after not_queued was consumed", s.named("P"));
  s.frame("turn_done", { success: true });
  await tick();
  check("not_queued before the injection that names P, then that turn ends clean: P acked once, never resent",
    s.acked.filter((k) => k === "P").length === 1 && !s.client.sent.some((x) => x.content.includes("P")), { acked: s.acked, sent: s.client.sent.map((x) => x.content) });
  s.stop();
}
{
  // cancelled releases P at once, before any later terminal frame.
  const s = await handedSeat();
  s.frame("turn_done", { success: true });
  await tick();
  check("cancelled: P is released at the cancel's answer, and the drive sends it once",
    s.named("P") && s.releasedKeys.includes("P") && s.client.sent.filter((x) => x.content.includes("P")).length === 1, { released: s.releasedKeys, sent: s.client.sent.map((x) => x.content) });
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}

console.log("a late correlated refusal releases a timed-out handover");
{
  const s = seat();
  s.hostState.briefed = true;
  s.dm("P");
  s.frame("session_status", { status: "busy" });
  s.client.steerTimesOut = true;
  await s.steer();
  await tick();
  check("a soft interrupt that timed out keeps P held, unsent", !s.named("P") && !s.releasedKeys.includes("P") && s.hostState.softInterruptFailed, { released: s.releasedKeys });
  s.client.lateReply({ ev: "error", code: "invalid_request", message: "late refusal" });
  check("a late correlated refusal releases P", s.named("P") && s.releasedKeys.includes("P"), s.releasedKeys);
  s.frame("turn_done", { success: true });
  await tick(20);
  check("and P is sent once, after the turn", s.client.sent.filter((x) => x.content.includes("P")).length === 1, s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // Control: a late ok changes nothing, since only an injection assigns a turn.
  const s = seat();
  s.hostState.briefed = true;
  s.dm("P");
  s.frame("session_status", { status: "busy" });
  s.client.steerTimesOut = true;
  await s.steer();
  await tick();
  s.client.lateReply({ ev: "ok" });
  check("control: a late ok keeps P held, neither acked nor released", !s.named("P") && !s.releasedKeys.includes("P") && !s.acked.includes("P"), { released: s.releasedKeys });
  s.stop();
}

console.log("a reply to a request never ends a host run");
{
  // A soft interrupt handed to the host run times out; its refusal comes late, before the run's clean turn_done.
  const s = seat();
  s.hostState.briefed = true;
  s.dm("run-q");
  void s.drive();
  await tick();
  s.dm("P");
  s.client.steerTimesOut = true;
  await s.steer();
  await tick();
  check("control: the timed-out handover holds P", !s.named("P") && !s.releasedKeys.includes("P"), s.releasedKeys);
  s.client.lateReply({ ev: "error", code: "invalid_request", message: "late refusal" });
  await tick();
  check("with the read held open, a late refusal alone leaves the run pending",
    !s.acked.includes("run-q") && s.closes.length === 0, { acked: s.acked, closes: s.closes });
  // The terminal only, with the read still open: the reader itself must take it.
  s.client.sent[0]?.turnDone();
  await tick();
  check("a late refusal ahead of a clean turn_done: the run ends clean and its batch is acked",
    s.acked.includes("run-q") && JSON.stringify(s.closes) === '["finished"]', { acked: s.acked, closes: s.closes });
  check("and the refused handover is released, unacked", s.named("P") && s.releasedKeys.includes("P") && !s.acked.includes("P"), { acked: s.acked, released: s.releasedKeys });
  s.stop();
}
{
  // The late refusal and the clean turn_done in one read, with the read held open after them.
  const s = seat();
  s.hostState.briefed = true;
  s.dm("run-q");
  void s.drive();
  await tick();
  s.dm("P");
  s.client.steerTimesOut = true;
  await s.steer();
  await tick();
  s.client.lateReply({ ev: "error", code: "invalid_request", message: "late refusal" });
  s.client.sent[0]?.turnDone();
  await tick();
  check("a late refusal and turn_done in one read: the reader takes the terminal, the run ends clean and acks",
    s.acked.includes("run-q") && JSON.stringify(s.closes) === '["finished"]', { acked: s.acked, closes: s.closes });
  s.stop();
}
{
  // Control: the turn's own error frame, which carries no reply_to, still fails the run.
  const s = seat();
  s.hostState.briefed = true;
  s.dm("run-q");
  void s.drive();
  await tick();
  s.client.sent[0]?.fail("internal", "provider failed");
  await tick();
  check("control: the turn's own error fails the run and leaves its batch unacked",
    !s.acked.includes("run-q") && s.closes.length === 1 && /provider failed$/.test(s.closes[0]!), { acked: s.acked, closes: s.closes });
  s.stop();
}

console.log("cancel answers apply in wire order, late or not");
{
  // A's end asks the cancel. Jcode drains P, and B's read carries not_queued, then B's turn_done.
  const s = await handedSeat();
  s.client.holdCancels = true;
  s.frame("turn_done", { success: true });
  await tick();
  s.client.queuedSteers.clear();
  s.frame("session_status", { status: "busy" });
  s.client.answerCancel();
  s.frame("turn_done", { success: true });
  check("not_queued, then turn_done, in one read: P is released at that turn_done", s.named("P") && s.releasedKeys.includes("P") && !s.acked.includes("P"), s.releasedKeys);
  s.stop();
}
{
  // Control: turn_done, then not_queued, in one read: held to the next terminal.
  const s = await handedSeat();
  s.client.holdCancels = true;
  s.frame("turn_done", { success: true });
  await tick();
  s.client.queuedSteers.clear();
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done", { success: true });
  s.client.answerCancel();
  check("control: turn_done, then not_queued, in one read: P is held", !s.named("P") && !s.releasedKeys.includes("P"), s.releasedKeys);
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done", { success: true });
  check("and released at the next terminal", s.named("P") && s.releasedKeys.includes("P") && !s.acked.includes("P"), s.releasedKeys);
  s.stop();
}
{
  // `cancelled` long after the cancel was asked, past where an SDK waiter would have timed out.
  const s = await handedSeat();
  s.client.holdCancels = true;
  s.frame("turn_done", { success: true });
  await tick(150);
  check("control: P is held while the cancel is unanswered", !s.named("P"), s.releasedKeys);
  s.client.answerCancel();
  await tick(20);
  check("a late cancelled releases P at once, and the drive sends it once",
    s.named("P") && s.releasedKeys.includes("P") && s.client.sent.filter((x) => x.content.includes("P")).length === 1, { released: s.releasedKeys, sent: s.client.sent.map((x) => x.content) });
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // Control: a timely cancelled releases P as well.
  const s = await handedSeat();
  s.client.holdCancels = true;
  s.frame("turn_done", { success: true });
  s.client.answerCancel();
  check("control: a timely cancelled releases P", s.named("P") && s.releasedKeys.includes("P"), s.releasedKeys);
  s.stop();
}

console.log("a cancel's answer is matched to the cancel it answers");
{
  // A refusal of the cancel clears its mark: the next terminal asks again.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  s.client.cancelReply = "refuse";
  s.frame("turn_done", { success: true });
  await tick();
  check("a refused cancel leaves P held", !s.releasedKeys.includes("P") && s.client.cancels.filter((c) => c.includes(id)).length === 1, s.client.cancels);
  s.client.cancelReply = "answer";
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done", { success: true });
  await tick();
  check("after a refusal the id is asked again at the next terminal", s.client.cancels.filter((c) => c.includes(id)).length === 2, s.client.cancels);
  s.stop();
}
{
  // An answer that names an asked id in neither list holds it as not_queued: released at the next terminal.
  const s = await handedSeat();
  s.client.cancelReply = "omit";
  s.frame("turn_done", { success: true });
  await tick();
  check("an answer that omits P holds it to the next terminal", !s.releasedKeys.includes("P"), s.releasedKeys);
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done", { success: true });
  await tick();
  check("an answer that omits P: released unacked at the next terminal", s.named("P") && s.releasedKeys.includes("P") && !s.acked.includes("P"), { acked: s.acked, released: s.releasedKeys });
  s.stop();
}

console.log("a same-daemon recovery watches before it attaches");
/** A bridge on a real socket, read by the SDK's own decoder: it answers hello and attach_session, and
 *  answers every cancel not_queued. `sameRead` writes its frames with the `attached` reply, in one write;
 *  `beforeReply` writes its frames ahead of the reply in that same write. `status` is the attach's snapshot.
 *  `sent` lists the content of each `send_message` it reads, which it never answers. `failFirstAttach`
 *  answers the first attach with an `error` after `beforeReply`, and later attaches as usual.
 *  `connections()` counts the connections it accepted. */
async function fakeBridge(sameRead?: Record<string, unknown> | Record<string, unknown>[], beforeReply?: Record<string, unknown> | Record<string, unknown>[], status = "busy", failFirstAttach = false) {
  const dir = mkdtempSync(join(tmpdir(), "jcode-endpoint-"));
  const path = join(dir, "api.sock");
  const sent: string[] = [];
  let attaches = 0;
  let connections = 0;
  let conn: Socket | undefined;
  const send = (...frames: Record<string, unknown>[]) => conn?.write(frames.map((f) => `${JSON.stringify({ v: 1, ...f })}\n`).join(""));
  const server = createServer((socket) => {
    connections++;
    conn = socket;
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      for (let at = buffer.indexOf("\n"); at !== -1; at = buffer.indexOf("\n")) {
        const frame = JSON.parse(buffer.slice(0, at)) as { id: number; req: string; client_ids?: string[]; content?: string };
        buffer = buffer.slice(at + 1);
        if (frame.req === "send_message") sent.push(frame.content ?? "");
        else if (frame.req === "hello") send({ reply_to: frame.id, ev: "hello_ok", version: 1, server: "fake-bridge", capabilities: ["soft_interrupt_ids"] });
        else if (frame.req === "attach_session" && failFirstAttach && attaches++ === 0)
          send(...[beforeReply ?? []].flat(), { reply_to: frame.id, ev: "error", code: "internal", message: "attach failed" });
        else if (frame.req === "attach_session")
          send(...[failFirstAttach ? [] : beforeReply ?? []].flat(), { reply_to: frame.id, ev: "attached", session: { session_id: SESSION, status } }, ...[sameRead ?? []].flat());
        else if (frame.req === "cancel_soft_interrupts") send({ reply_to: frame.id, ev: "soft_interrupts_cancelled", cancelled: [], not_queued: frame.client_ids ?? [] });
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  return { path, send, sent, connections: () => connections, close: () => { conn?.destroy(); server.close(); rmSync(dir, { recursive: true, force: true }); } };
}
for (const sameRead of [true, false]) {
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  const injected = { ev: "soft_interrupt_injected", session_id: SESSION, client_ids: [id], point: "D" };
  const bridge = await fakeBridge(sameRead ? injected : undefined);
  s.hostState.instance = { socketPath: bridge.path } as never;
  s.hostState.replyLost!(s.hostState.client!);
  await tick(150);
  const replacement = s.hostState.client as unknown as JcodeClient;
  check(`control: the recovery attached a replacement connection (${sameRead ? "injection in the attach read" : "injection after attach"})`,
    replacement !== (s.client as unknown) && !s.hostState.reconnecting && s.hostState.turnActive);
  if (!sameRead) {
    bridge.send(injected);
    await tick(20);
  }
  check(sameRead ? "an injection in the same read as the attached reply is consumed" : "control: an injection after attach is consumed", s.named("P"));
  bridge.send({ ev: "turn_done", session_id: SESSION, success: true });
  await tick(20);
  check(sameRead ? "and the delivery is acked once at the clean terminal" : "control: and acked once at the clean terminal",
    s.acked.filter((k) => k === "P").length === 1 && !s.client.sent.some((x) => x.content.includes("P")), { acked: s.acked, released: s.releasedKeys });
  s.stop();
  await replacement.close();
  bridge.close();
}

console.log("an injection before the attach reply, with no session set yet, is kept");
for (const sessionId of ["", "session_other"]) {
  // Jcode 1.11.8 sends it with session_id "" before the bridge's session is set, client_ids kept.
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  const bridge = await fakeBridge(undefined, { ev: "soft_interrupt_injected", session_id: sessionId, client_ids: [id], point: "D" });
  s.hostState.instance = { socketPath: bridge.path } as never;
  s.hostState.replyLost!(s.hostState.client!);
  await tick(150);
  const replacement = s.hostState.client as unknown as JcodeClient;
  check(`control: the recovery attached a replacement connection (pre-reply injection, session_id ${JSON.stringify(sessionId)})`,
    replacement !== (s.client as unknown) && !s.hostState.reconnecting);
  if (sessionId === "")
    check("a pre-reply injection with session_id \"\" is this host's: consumed and released unacked at the reply",
      s.named("P") && s.releasedKeys.includes("P") && !s.acked.includes("P"), { acked: s.acked, released: s.releasedKeys });
  bridge.send({ ev: "turn_done", session_id: SESSION, success: true });
  await tick(20);
  if (sessionId === "")
    check("and a later clean turn_done does not ack it", !s.acked.includes("P"), { acked: s.acked, released: s.releasedKeys });
  else check("control: a pre-reply injection naming another session is ignored, so the delivery is not acked",
    !s.acked.includes("P"), { acked: s.acked, released: s.releasedKeys });
  s.stop();
  await replacement.close();
  bridge.close();
}

console.log("a pickup before the attach reply is released unacked at the reply, whatever the snapshot");
for (const c of [
  { status: "idle", failAttach: false, name: "an idle reply: released unacked at the reply" },
  { status: "processing", failAttach: false, name: "a processing reply: released unacked at the reply, joining no turn" },
  { status: "processing", failAttach: true, name: "a failed attach: released unacked at the failure" },
]) {
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  const bridge = await fakeBridge(undefined, { ev: "soft_interrupt_injected", session_id: "", client_ids: [id], point: "D" }, c.status, c.failAttach);
  s.hostState.instance = { socketPath: bridge.path } as never;
  s.hostState.replyLost!(s.hostState.client!);
  // A failed attach is retried after the recovery's 1 s pause, on a new connection to the same bridge.
  await tick(c.failAttach ? 1_300 : 150);
  const replacement = s.hostState.client as unknown as JcodeClient;
  check(`control: the recovery attached a replacement connection (${c.failAttach ? "failed attach, then " : ""}${c.status} reply, pre-reply pickup)`,
    replacement !== (s.client as unknown) && !s.hostState.reconnecting && s.named("P"));
  check(c.name, s.releasedKeys.includes("P") && !s.acked.includes("P") && !s.hostState.native.ids.includes("P"), { acked: s.acked, released: s.releasedKeys, native: s.hostState.native.ids });
  if (c.status === "idle") check("and it is redriven on the idle seat", s.hostState.driving, { driving: s.hostState.driving });
  // A redriven run's send is never answered here, so its own settlement cannot run in this cell.
  bridge.send({ ev: "session_status", session_id: SESSION, status: "busy" }, { ev: "turn_done", session_id: SESSION, success: true });
  await tick(20);
  check(`${c.name}: and a later clean turn_done does not ack it`, !s.hostState.native.ids.includes("P") && !s.acked.includes("P"), { acked: s.acked });
  s.stop();
  await replacement.close();
  bridge.close();
}

console.log("a pickup held with a native error before the attach reply is released unacked at the reply");
for (const c of [
  { status: "processing", name: "an unsolicited error, then a processing reply: released unacked at the reply" },
  { status: "idle", name: "an unsolicited error, then an idle reply: released unacked at the reply" },
]) {
  const s = await handedSeat();
  const id = [...s.client.queuedSteers.keys()][0]!;
  // As Jcode 1.11.8 forwards a failed turn's error before the attach: no session_id.
  const bridge = await fakeBridge(undefined, [
    { ev: "soft_interrupt_injected", session_id: "", client_ids: [id], point: "D" },
    { ev: "error", code: "internal", message: "provider failed" },
  ], c.status);
  s.hostState.instance = { socketPath: bridge.path } as never;
  s.hostState.replyLost!(s.hostState.client!);
  await tick(150);
  const replacement = s.hostState.client as unknown as JcodeClient;
  check(`control: the recovery attached a replacement connection (${c.status} reply, pre-reply pickup and error)`,
    replacement !== (s.client as unknown) && !s.hostState.reconnecting && s.named("P"));
  check(c.name, s.releasedKeys.includes("P") && !s.acked.includes("P") && !s.hostState.native.ids.includes("P"),
    { acked: s.acked, released: s.releasedKeys, native: s.hostState.native.ids });
  bridge.send({ ev: "session_status", session_id: SESSION, status: "busy" }, { ev: "turn_done", session_id: SESSION, success: true });
  await tick(20);
  check(`${c.name}: and a later clean turn_done does not ack it`, !s.acked.includes("P"), { acked: s.acked });
  s.stop();
  await replacement.close();
  bridge.close();
}

console.log("the attach snapshot does not override newer activity");
{
  const cases: Array<{ name: string; status: string; after?: Record<string, unknown> | Record<string, unknown>[]; before?: Record<string, unknown>; busy: boolean }> = [
    { name: "an idle attach followed by native streaming in the same read: busy at redrive", status: "idle", after: { ev: "connection_phase", session_id: SESSION, phase: "streaming" }, busy: true },
    { name: "a processing attach followed by a clean turn_done in the same read: idle at redrive", status: "processing", after: { ev: "turn_done", session_id: SESSION, success: true }, busy: false },
    { name: "control: an unchanged idle attach stays idle", status: "idle", busy: false },
    { name: "control: an unchanged processing attach stays busy", status: "processing", busy: true },
    { name: "control: a state frame before the reply does not beat the idle snapshot", status: "idle", before: { ev: "session_status", session_id: SESSION, status: "busy" }, busy: false },
    // The subscribe notice `attached` is no activity, and a frame before the reply cannot hide a later phase.
    { name: "an idle reply followed by an attached notice: idle at redrive", status: "idle", after: { ev: "session_status", session_id: SESSION, status: "attached" }, busy: false },
    { name: "an attached notice before an idle reply, then streaming after it: busy at redrive", status: "idle",
      before: { ev: "session_status", session_id: SESSION, status: "attached" }, after: { ev: "connection_phase", session_id: SESSION, phase: "streaming" }, busy: true },
    { name: "a running status before an idle reply, then streaming after it: busy at redrive", status: "idle",
      before: { ev: "session_status", session_id: SESSION, status: "running" }, after: { ev: "connection_phase", session_id: SESSION, phase: "streaming" }, busy: true },
    // A native prompt Jcode confirmed for the bound session is activity; one for another session is not.
    { name: "an idle reply, then attached, then a same-session peer_user_message in the same read: busy at redrive", status: "idle",
      after: [{ ev: "session_status", session_id: SESSION, status: "attached" }, { ev: "peer_user_message", session_id: SESSION, content: "native prompt" }], busy: true },
    { name: "control: an idle reply, then attached, then a peer_user_message naming another session: idle at redrive", status: "idle",
      after: [{ ev: "session_status", session_id: SESSION, status: "attached" }, { ev: "peer_user_message", session_id: "session_other", content: "native prompt" }], busy: false },
  ];
  for (const c of cases) {
    const s = seat();
    s.hostState.briefed = true;
    s.dm("Q");
    s.frame("session_status", { status: "busy" });
    const bridge = await fakeBridge(c.after, c.before, c.status);
    s.hostState.instance = { socketPath: bridge.path } as never;
    s.hostState.replyLost!(s.hostState.client!);
    await tick(150);
    const replacement = s.hostState.client as unknown as JcodeClient;
    // The recovery's redrive runs once reconnecting clears: a busy seat defers Q, an idle one drives it.
    // An idle row is judged by the native state and the sent work, since the host's own run sets turnActive.
    const state = { reconnecting: s.hostState.reconnecting, turnActive: s.hostState.turnActive, nativeTurn: s.hostState.nativeTurn, driving: s.hostState.driving,
      sentQ: bridge.sent.some((content) => content.includes("Q")) };
    check(c.name, replacement !== (s.client as unknown) && !state.reconnecting &&
      (c.busy ? state.nativeTurn === true && state.turnActive === true : state.nativeTurn !== true), state);
    check(c.busy ? `${c.name}: the queued host work waits` : `${c.name}: the queued host work is driven`,
      c.busy ? !state.driving && !state.sentQ : state.driving && state.sentQ, state);
    s.stop();
    await replacement.close();
    bridge.close();
  }
}
{
  // Control, no recovery: an `attached` notice on an idle seat leaves it idle, and queued work is driven.
  const s = seat();
  s.hostState.briefed = true;
  s.dm("Q");
  s.frame("session_status", { status: "attached" });
  await tick();
  check("control: an attached notice on an idle seat leaves it idle", !s.hostState.turnActive && s.hostState.nativeTurn !== true,
    { turnActive: s.hostState.turnActive, nativeTurn: s.hostState.nativeTurn });
  void s.drive();
  await tick();
  check("control: and the queued host work is driven", s.hostState.driving && s.client.sent.some((x) => x.content.includes("Q")), s.client.sent.map((x) => x.content));
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // A host send into a native turn the seat did not see is refused as busy: not delivered, offered again.
  const s = seat();
  s.hostState.briefed = true;
  s.dm("Q");
  void s.drive();
  await tick();
  check("control: the queued host work is sent and acknowledged", s.client.sent.some((x) => x.content.includes("Q")) && s.hostState.driving, s.client.sent.map((x) => x.content));
  // As Jcode refuses a send while its session runs a turn: a session error with no reply_to.
  s.frame("error", { code: "internal", message: "Already processing a message" });
  await tick();
  check("a host send answered \"Already processing a message\" releases its batch unacked and acks nothing",
    s.releasedKeys.includes("Q") && s.acked.length === 0 && s.hostState.surfacedIds.length === 0, { acked: s.acked, released: s.releasedKeys });
  s.stop();
}

console.log("a same-session prompt echo holds the seat until Jcode's next status or turn end");
/** A seat in the echo window: an idle snapshot, then a same-session `peer_user_message`, and no
 *  status or phase after it. */
function echoSeat() {
  const s = seat();
  s.hostState.briefed = true;
  s.frame("session_status", { status: "idle" });
  s.frame("peer_user_message", { content: "native prompt" });
  return s;
}
{
  const s = echoSeat();
  s.dm("Q");
  void s.drive();
  await tick();
  check("an inbox DM in the echo window sends nothing before the native turn_done", s.client.sent.length === 0 && s.hostState.turnActive,
    { sent: s.client.sent.map((x) => x.content), turnActive: s.hostState.turnActive });
  s.frame("turn_done", { success: true });
  await tick();
  check("the native turn_done acks nothing from the inbox, and the host send follows it", !s.acked.includes("Q") &&
    s.client.sent.length === 1 && s.client.sent[0]!.content.includes("Q"), { acked: s.acked, sent: s.client.sent.map((x) => x.content) });
  s.client.sent[0]?.finish();
  await tick();
  check("the host send is acked once, at its own clean end", s.acked.filter((k) => k === "Q").length === 1, s.acked);
  s.stop();
}
{
  const s = echoSeat();
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  await tick();
  check("an owner prompt in the echo window does not resolve, and the lane records no started", s.client.sent.length === 0 && s.outcomes.length === 0, s.outcomes);
  s.frame("turn_done", { success: true });
  await tick(60);
  check("after the native turn_done the owner prompt is dispatched once, then started", s.client.sent.length === 1 &&
    s.client.sent[0]!.content.endsWith("owner words") && JSON.stringify(s.outcomes) === '["started"]', { outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content) });
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  const s = echoSeat();
  const answer = await s.dispatcher.interrupt!();
  check("an interrupt in the echo window sends one cancel and returns interrupted", answer === "interrupted" &&
    JSON.stringify(s.client.cancelled) === JSON.stringify([SESSION]), { answer, cancelled: s.client.cancelled });
  s.stop();
}
{
  // An echo that arrives after its own turn's turn_done holds the seat until the next one, when that comes first.
  const s = seat();
  s.hostState.briefed = true;
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done", { success: true });
  s.frame("peer_user_message", { content: "native prompt" });
  s.dm("Q");
  void s.drive();
  await tick();
  check("an echo after a turn_done holds queued work: nothing sent, nothing acked", s.client.sent.length === 0 && s.acked.length === 0 && s.hostState.turnActive,
    { sent: s.client.sent.map((x) => x.content), acked: s.acked });
  s.frame("turn_done", { success: true });
  await tick();
  check("at the next turn_done the queued work is driven, not yet acked", s.client.sent.length === 1 && s.client.sent[0]!.content.includes("Q") && !s.acked.includes("Q"),
    { acked: s.acked, sent: s.client.sent.map((x) => x.content) });
  s.client.sent[0]?.finish();
  await tick();
  check("and acked once at its own clean end", s.acked.filter((k) => k === "Q").length === 1, s.acked);
  s.stop();
}

console.log("a busy state that rests only on a late echo, and a native turn that starts while a host run waits on its steer");
{
  // Jcode v1.11.8 starts the turn before it fans out the echo (client_lifecycle.rs:1115-1160), so a
  // short turn's terminal can come first, and then nothing more.
  const s = seat();
  s.hostState.briefed = true;
  s.frame("session_status", { status: "busy" });
  s.frame("turn_done", { success: true });
  s.frame("peer_user_message", { content: "native prompt" });
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  for (let waited = 0; waited < 5_000 && s.client.sent.length === 0; waited += 50) await tick(50);
  await tick(60);
  check("an echo after its own turn's end, then no frame: a queued owner prompt is dispatched once within 5 s, then started",
    s.client.sent.length === 1 && s.client.sent[0]!.content.endsWith("owner words") && JSON.stringify(s.outcomes) === '["started"]',
    { outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content), turnActive: s.hostState.turnActive });
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // Control: an echo before its own turn's end, with that turn still holding the session, so Jcode
  // refuses `info` as busy.
  const s = seat();
  s.hostState.briefed = true;
  s.client.infoBusy = true;
  s.frame("peer_user_message", { content: "native prompt" });
  s.queue({ text: "owner words", images: [] });
  void s.drive();
  for (let waited = 0; waited < 5_000 && s.client.sent.length === 0; waited += 50) await tick(50);
  check("control: an echo before its turn's end holds the owner prompt for the same 5 s, while Jcode answers `info` as busy",
    s.client.sent.length === 0 && s.outcomes.length === 0 && s.hostState.turnActive && s.client.infoAsked.includes(`${SESSION}:info`),
    { outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content), asked: s.client.infoAsked });
  s.frame("turn_done", { success: true });
  await tick(60);
  check("control: at that turn's end the owner prompt is dispatched once, then started",
    s.client.sent.length === 1 && s.client.sent[0]!.content.endsWith("owner words") && JSON.stringify(s.outcomes) === '["started"]',
    { outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content) });
  s.client.sent[0]?.finish();
  await tick();
  s.stop();
}
{
  // The host run's turn_done, then a native prompt's echo and phases, all before the reply to the
  // soft interrupt the run handed over.
  const s = seat();
  s.hostState.briefed = true;
  s.dm("run-q");
  void s.drive();
  await tick();
  s.dm("P");
  s.client.holdNextSteerReply = true;
  const steering = s.steer();
  await tick();
  s.client.sent[0]?.finish();
  await tick();
  s.frame("peer_user_message", { content: "native prompt" });
  s.frame("connection_phase", { phase: "sending request" });
  s.frame("connection_phase", { phase: "streaming" });
  await tick();
  s.queue({ text: "owner words", images: [] });
  s.client.releaseSteerReply();
  await steering;
  await tick(60);
  check("a native turn that starts between the host run's turn_done and its steer's reply keeps the seat busy: the owner prompt waits, unsent",
    s.hostState.turnActive && s.client.sent.length === 1 && s.outcomes.length === 0,
    { turnActive: s.hostState.turnActive, outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content) });
  s.frame("turn_done", { success: true });
  await tick(60);
  check("at that native turn's end the owner prompt is dispatched once, then started",
    s.client.sent.length === 2 && s.client.sent[1]!.content.endsWith("owner words") && JSON.stringify(s.outcomes) === '["started"]',
    { outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content) });
  s.client.sent.at(-1)?.finish();
  await tick();
  s.stop();
}
{
  // Control: the same host run and held steer reply, with no native turn in the gap.
  const s = seat();
  s.hostState.briefed = true;
  s.dm("run-q");
  void s.drive();
  await tick();
  s.dm("P");
  s.client.holdNextSteerReply = true;
  const steering = s.steer();
  await tick();
  s.client.sent[0]?.finish();
  await tick();
  s.queue({ text: "owner words", images: [] });
  await tick();
  check("control: while the steer's reply is held after the host run's turn_done, the owner prompt waits, unsent",
    s.client.sent.length === 1 && s.outcomes.length === 0, { outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content) });
  s.client.releaseSteerReply();
  await steering;
  await tick(60);
  check("control: with no native turn in the gap, the owner prompt goes out once the steer's reply arrives, then started",
    s.client.sent.length === 2 && s.client.sent[1]!.content.endsWith("owner words") && JSON.stringify(s.outcomes) === '["started"]' && s.hostState.nativeTurn !== true,
    { outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content), nativeTurn: s.hostState.nativeTurn });
  s.client.sent.at(-1)?.finish();
  await tick();
  s.stop();
}

console.log("only Jcode's result for this session's `info` frees an inferred busy state, any other reply retires the connection, and a newer echo starts a fresh wait");
// Waits on the probe's schedule: the first `info` 1.5 s after the echo, then 3 s after that.
const probes = (s: ReturnType<typeof seat>) => s.client.infoAsked.filter((x) => x === `${SESSION}:info`).length;
const waitProbes = async (s: ReturnType<typeof seat>, n: number) => {
  for (let waited = 0; waited < 6_000 && probes(s) < n; waited += 50) await tick(50);
  await tick(60);
};
{
  // An `info` that times out is no answer: the owner prompt stays queued, and the connection is
  // retired as a lost reply. Control, in the same seat: Jcode's next answer that no turn holds the
  // session frees it.
  const s = seat();
  try {
    s.hostState.briefed = true;
    const lost: unknown[] = [];
    s.hostState.replyLost = (client) => { lost.push(client); };
    s.client.infoFails = new HarnessError("timeout", "no reply to runtime_command within 30000ms");
    s.frame("session_status", { status: "busy" });
    s.frame("turn_done", { success: true });
    s.frame("peer_user_message", { content: "native prompt" });
    s.queue({ text: "owner words", images: [] });
    void s.drive();
    await waitProbes(s, 1);
    check("an `info` that times out keeps the owner prompt queued: nothing sent, the seat still busy",
      probes(s) === 1 && s.client.sent.length === 0 && s.outcomes.length === 0 && s.hostState.turnActive,
      { probes: probes(s), sent: s.client.sent.map((x) => x.content), outcomes: s.outcomes });
    check("and the timed-out `info` is a reply lost on this connection", lost.length === 1 && lost[0] === s.client, lost.length);
    s.client.infoFails = undefined;
    await waitProbes(s, 2);
    check("control: the next `info`, answered with no turn holding the session, sends the owner prompt once, then started",
      s.client.sent.length === 1 && s.client.sent[0]!.content.endsWith("owner words") && JSON.stringify(s.outcomes) === '["started"]',
      { probes: probes(s), outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content) });
    s.client.sent[0]?.finish();
    await tick();
  } finally {
    s.stop();
  }
}
for (const c of [
  // Replies that say nothing about the session: none frees the seat, and each is reported as a reply
  // lost on this connection. The reattach cells below follow that report through a real retirement.
  { reply: { v: 1, ev: "error", code: "internal", message: "session is not busy" }, name: "another error from `info`, though its text says busy" },
  { reply: { v: 1, ev: "ok" }, name: "a bare `ok` to `info`" },
  { reply: { v: 1, ev: "runtime_command_result", session_id: "session_other", command: "info", data: {}, message: "{}" }, name: "an `info` result for another session" },
  { reply: { v: 1, ev: "runtime_command_result", session_id: SESSION, command: "fast", data: {}, message: "{}" }, name: "a result for another command" },
  // Control: Jcode's refusal of the session lock keeps the seat busy and reports no lost reply.
  { reply: { v: 1, ev: "error", code: "internal", message: "Session is busy. Retry this runtime command after the current turn." }, name: "control: Jcode's refusal of the session lock", control: true },
]) {
  const s = seat();
  try {
    s.hostState.briefed = true;
    const lost: unknown[] = [];
    s.hostState.replyLost = (client) => { lost.push(client); };
    s.client.infoReply = c.reply;
    s.frame("session_status", { status: "busy" });
    s.frame("turn_done", { success: true });
    s.frame("peer_user_message", { content: "native prompt" });
    s.queue({ text: "owner words", images: [] });
    void s.drive();
    await waitProbes(s, 1);
    check(`${c.name}: the owner prompt stays queued, nothing sent, the seat still busy`,
      probes(s) === 1 && s.client.sent.length === 0 && s.outcomes.length === 0 && s.hostState.turnActive,
      { probes: probes(s), sent: s.client.sent.map((x) => x.content), outcomes: s.outcomes });
    check(c.control ? `${c.name}: no lost reply is reported` : `${c.name}: it is reported as a reply lost on this connection`,
      c.control ? lost.length === 0 : lost.length === 1 && lost[0] === s.client, lost.length);
    s.frame("turn_done", { success: true });
    await tick(60);
    s.client.sent[0]?.finish();
    await tick();
  } finally {
    s.stop();
  }
}
{
  // Echo A's `info` is out when echo B arrives; then A's answer says no turn holds the session. It
  // answers A's wait, not B's, so the owner prompt still waits.
  const s = seat();
  try {
    s.hostState.briefed = true;
    s.client.holdNextInfo = true;
    s.frame("session_status", { status: "busy" });
    s.frame("turn_done", { success: true });
    s.frame("peer_user_message", { content: "native prompt A" });
    s.queue({ text: "owner words", images: [] });
    void s.drive();
    await waitProbes(s, 1);
    s.frame("peer_user_message", { content: "native prompt B" });
    s.client.infoBusy = true;
    s.client.releaseInfo({ v: 1, ev: "runtime_command_result", session_id: SESSION, command: "info", data: {}, message: "{}" });
    await tick(60);
    check("an answer to an earlier echo's `info` does not free a newer echo's wait: the owner prompt waits, unsent",
      s.client.sent.length === 0 && s.outcomes.length === 0 && s.hostState.turnActive, { sent: s.client.sent.map((x) => x.content), outcomes: s.outcomes });
    s.frame("turn_done", { success: true });
    await tick(60);
    s.client.sent[0]?.finish();
    await tick();
  } finally {
    s.stop();
  }
}
{
  // Control: with no newer echo, the same answer frees the seat.
  const s = seat();
  try {
    s.hostState.briefed = true;
    s.client.holdNextInfo = true;
    s.frame("session_status", { status: "busy" });
    s.frame("turn_done", { success: true });
    s.frame("peer_user_message", { content: "native prompt A" });
    s.queue({ text: "owner words", images: [] });
    void s.drive();
    await waitProbes(s, 1);
    s.client.releaseInfo({ v: 1, ev: "runtime_command_result", session_id: SESSION, command: "info", data: {}, message: "{}" });
    await tick(60);
    check("control: with no newer echo, that answer sends the owner prompt once, then started",
      s.client.sent.length === 1 && s.client.sent[0]!.content.endsWith("owner words") && JSON.stringify(s.outcomes) === '["started"]',
      { outcomes: s.outcomes, sent: s.client.sent.map((x) => x.content) });
    s.client.sent[0]?.finish();
    await tick();
  } finally {
    s.stop();
  }
}

console.log("a native turn whose end Jcode's bridge dropped after a refused `info` is settled as an end of unknown outcome");
{
  // Jcode refuses the probe while the native turn holding P runs, which clears the bridge's record of
  // that turn; the turn then ends with no turn_done. Jcode's later answer that no turn holds the
  // session is that turn's end: P goes back unacked, and the run closes as unknown.
  const s = seat();
  try {
    s.hostState.briefed = true;
    s.dm("P");
    s.frame("peer_user_message", { content: "native prompt" });
    s.accept("P");
    s.client.infoBusy = true;
    await waitProbes(s, 1);
    s.client.infoBusy = false;
    await waitProbes(s, 2);
    check("the turn's later 'no turn holds the session' releases P unacked and closes its run as an unseen end",
      s.releasedKeys.includes("P") && !s.acked.includes("P") && s.hostState.native.ids.length === 0 &&
        s.closes.includes("error: Jcode's terminal turn ended without a turn end this seat could see."),
      { released: s.releasedKeys, acked: s.acked, closes: s.closes, probes: probes(s) });
    for (const x of s.client.sent) x.finish();
    await tick();
  } finally {
    s.stop();
  }
}
{
  // Control: the same refusal, then the turn's own turn_done: P is acked at that clean end, and no
  // unseen end follows.
  const s = seat();
  try {
    s.hostState.briefed = true;
    s.dm("P");
    s.frame("peer_user_message", { content: "native prompt" });
    s.accept("P");
    s.client.infoBusy = true;
    await waitProbes(s, 1);
    s.client.infoBusy = false;
    s.frame("turn_done", { success: true });
    await tick(3_200);
    check("control: with its turn_done, P is acked once at that clean end, and no unseen end is recorded",
      s.acked.filter((k) => k === "P").length === 1 && !s.closes.some((c) => c.includes("without a turn end")),
      { released: s.releasedKeys, acked: s.acked, closes: s.closes, probes: probes(s) });
    for (const x of s.client.sent) x.finish();
    await tick();
  } finally {
    s.stop();
  }
}

{
  // After the refusal, an idle status is that turn's end too: P goes back unacked and the run closes
  // as unknown, so P leaves the native ledger before any later turn's end could ack it.
  const s = seat();
  try {
    s.hostState.briefed = true;
    s.dm("P");
    s.frame("peer_user_message", { content: "native prompt" });
    s.accept("P");
    s.client.infoBusy = true;
    await waitProbes(s, 1);
    s.client.infoBusy = false;
    s.frame("session_status", { status: "idle" });
    await tick();
    check("an idle status after a refused `info` releases P unacked and closes its run as an unseen end",
      probes(s) === 1 && s.releasedKeys.includes("P") && !s.acked.includes("P") && !s.hostState.native.ids.includes("P") &&
        s.closes.includes("error: Jcode's terminal turn ended without a turn end this seat could see.") && s.hostState.nativeTurn !== true,
      { released: s.releasedKeys, acked: s.acked, native: s.hostState.native.ids, closes: s.closes, probes: probes(s) });
    for (const x of s.client.sent) x.finish();
    await tick();
  } finally {
    s.stop();
  }
}
{
  // Control: the same refusal, then that turn's own turn_done, then the idle status: P is acked once
  // at the turn's clean end, and the idle records no unseen end.
  const s = seat();
  try {
    s.hostState.briefed = true;
    s.dm("P");
    s.frame("peer_user_message", { content: "native prompt" });
    s.accept("P");
    s.client.infoBusy = true;
    await waitProbes(s, 1);
    s.client.infoBusy = false;
    s.frame("turn_done", { success: true });
    s.frame("session_status", { status: "idle" });
    await tick();
    check("control: with its turn_done before the idle status, P is acked once and no unseen end is recorded",
      probes(s) === 1 && s.acked.filter((k) => k === "P").length === 1 && !s.closes.some((c) => c.includes("without a turn end")),
      { released: s.releasedKeys, acked: s.acked, closes: s.closes, probes: probes(s) });
    for (const x of s.client.sent) x.finish();
    await tick();
  } finally {
    s.stop();
  }
}

console.log("a native turn still open when an `info` that timed out or got an unreadable reply retires the connection");
for (const c of [
  { status: "idle", trigger: "timed-out `info`", suffix: "" },
  { status: "processing", trigger: "timed-out `info`", suffix: "" },
  { status: "idle", trigger: "unreadable `info` reply", suffix: ", after an unreadable `info` reply" },
]) {
  // The native turn holding P is known only from its echo. The `info` asked about it times out, or
  // gets a reply that says nothing about the session, and the shipped lost-reply path retires the
  // connection. The same-session reattach's snapshot says whether that turn is still running.
  const { status } = c;
  const s = seat();
  const bridge = await fakeBridge(undefined, undefined, status);
  let replacement: JcodeClient | undefined;
  try {
    s.hostState.briefed = true;
    s.hostState.instance = { socketPath: bridge.path } as never;
    s.dm("P");
    s.frame("peer_user_message", { content: "native prompt" });
    s.accept("P");
    if (c.suffix) s.client.infoReply = { v: 1, ev: "error", code: "internal", message: "session is not busy" };
    else s.client.infoFails = new HarnessError("timeout", "no reply to runtime_command within 30000ms");
    s.client.holdClose = true;
    const closedBefore = s.client.closeCalls;
    await waitProbes(s, 1);
    await tick(150);
    // Recovery awaits the old connection's close before it connects the replacement: while that
    // close is held, nothing connects to the bridge. Released, the replacement connects and attaches.
    const whileHeld = { closeCalls: s.client.closeCalls, connections: bridge.connections() };
    s.client.releaseClose();
    await tick(150);
    replacement = s.hostState.client as unknown as JcodeClient;
    check(`control: the ${c.trigger} retired the connection, and a replacement connected only after its close settled (${status} snapshot)`,
      closedBefore === 0 && whileHeld.closeCalls === 1 && whileHeld.connections === 0 && s.client.closeCalls === 1 &&
        bridge.connections() === 1 && replacement !== (s.client as unknown) && !s.hostState.reconnecting,
      { closedBefore, whileHeld, closeCalls: s.client.closeCalls, connections: bridge.connections(), reconnecting: s.hostState.reconnecting });
    const unseen = s.closes.includes("error: Jcode's terminal turn ended without a turn end this seat could see.");
    if (status === "idle") {
      check(`a reattach that finds the session idle releases P unacked and closes its run as an unseen end${c.suffix}`,
        s.releasedKeys.includes("P") && !s.acked.includes("P") && !s.hostState.native.ids.includes("P") && unseen,
        { released: s.releasedKeys, acked: s.acked, native: s.hostState.native.ids, closes: s.closes });
    } else {
      check("control: a reattach that finds the session busy keeps P with its turn, unsettled",
        s.hostState.native.ids.includes("P") && !s.releasedKeys.includes("P") && !s.acked.includes("P") && !unseen,
        { released: s.releasedKeys, acked: s.acked, native: s.hostState.native.ids, closes: s.closes });
      bridge.send({ ev: "turn_done", session_id: SESSION, success: true });
      await tick(20);
      check("control: that turn's clean turn_done on the new connection acks P once",
        s.acked.filter((k) => k === "P").length === 1 && !s.hostState.native.ids.includes("P"), { released: s.releasedKeys, acked: s.acked });
    }
  } finally {
    s.stop();
    await replacement?.close();
    bridge.close();
    s.client.releaseClose();
  }
}

console.log("a handover held after not_queued when a timed-out `info` retires the connection");
for (const status of ["idle", "processing"]) {
  // The cancel at a turn's end answers not_queued, so P's handover is held to the next terminal. The
  // native turn after it is known only from its echo, and its `info` times out, which retires the
  // connection before that terminal can show. An idle reattach is that terminal; a busy one is not.
  const s = await handedSeat();
  const bridge = await fakeBridge(undefined, undefined, status);
  let replacement: JcodeClient | undefined;
  try {
    const id = [...s.client.queuedSteers.keys()][0]!;
    s.client.queuedSteers.clear();
    s.frame("turn_done", { success: true });
    await tick();
    check(`control: the cancel answered not_queued, so P is held (${status} snapshot)`,
      s.client.cancels.some((ids) => ids.includes(id)) && !s.named("P") && !s.releasedKeys.includes("P"), { released: s.releasedKeys, cancels: s.client.cancels });
    s.hostState.instance = { socketPath: bridge.path } as never;
    s.client.infoFails = new HarnessError("timeout", "no reply to runtime_command within 30000ms");
    s.client.holdClose = true;
    const closedBefore = s.client.closeCalls;
    s.frame("peer_user_message", { content: "native prompt" });
    await waitProbes(s, probes(s) + 1);
    await tick(150);
    const whileHeld = { closeCalls: s.client.closeCalls, connections: bridge.connections() };
    s.client.releaseClose();
    await tick(150);
    replacement = s.hostState.client as unknown as JcodeClient;
    check(`control: the timed-out \`info\` retired the connection, and a replacement connected only after its close settled (held P, ${status} snapshot)`,
      closedBefore === 0 && whileHeld.closeCalls === 1 && whileHeld.connections === 0 && s.client.closeCalls === 1 &&
        bridge.connections() === 1 && replacement !== (s.client as unknown) && !s.hostState.reconnecting,
      { closedBefore, whileHeld, closeCalls: s.client.closeCalls, connections: bridge.connections(), reconnecting: s.hostState.reconnecting });
    if (status === "idle") {
      check("an idle reattach is the terminal P was held for: P is released unacked",
        s.named("P") && s.releasedKeys.includes("P") && !s.acked.includes("P"), { released: s.releasedKeys, acked: s.acked });
    } else {
      check("control: a busy reattach keeps P held", !s.named("P") && !s.releasedKeys.includes("P"), { released: s.releasedKeys });
      bridge.send({ ev: "turn_done", session_id: SESSION, success: true });
      await tick(20);
      check("control: and the turn_done the new connection sees releases P unacked",
        s.named("P") && s.releasedKeys.includes("P") && !s.acked.includes("P"), { released: s.releasedKeys, acked: s.acked });
    }
  } finally {
    s.stop();
    await replacement?.close();
    bridge.close();
    s.client.releaseClose();
  }
}

console.log(`\n${failed === 0 ? "JCODE-ENDPOINT SMOKE OK" : "JCODE-ENDPOINT SMOKE FAILED"}  (${passed} passed, ${failed} failed)`);
emitSentinel({ passed, failed });
process.exit(failed === 0 ? 0 : 1);
