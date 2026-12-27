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
 * The shipped turn closures and dispatcher run over a fake client that answers `run()` as Jcode
 * 0.99.0 was measured to: `message_accepted` for the session, then the turn's end. The command queue
 * is a stand-in that reports what connector-core's lane would record. No broker is started.
 *
 * Run: pnpm smoke:jcode-endpoint
 */
import { EventEmitter } from "node:events";
import { HarnessError, type ApiEvent, type JcodeClient, type RunOptions } from "@1jehuang/jcode-sdk";
import { CommandRefused, type AgentCommand, type AgentTurn, type InboxItem, type MeshAgent } from "@cotal-ai/connector-core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { jcodeCommands } from "../src/commands.js";
import { createHostTurns, type HostTurnDeps, type HostTurnState } from "../src/host-turns.js";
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
interface Sent { content: string; options: RunOptions | undefined; finish(): void; fail(code: string, message: string, ended?: boolean): void }

/** Answers each run() as told: acknowledged then held until ended, refused before any
 *  acknowledgement, or never acknowledged and held until ended. `finish` and `fail` end the turn as
 *  Jcode does, with its frames: a failed turn's error frame, then its turn_done unless `ended` is
 *  false, delivered to the listeners before run() rejects. */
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
  capabilities = ["sessions", "streaming", "runtime_info", "runtime_commands"];
  supports(capability: string): boolean {
    return this.capabilities.includes(capability);
  }
  /** The context window `info` reports for the session's model, and whether Jcode refuses `info` as
   *  busy, as it does while a turn holds the session (it takes the agent lock with try_lock). */
  contextWindow = 1_000_000;
  infoModel = "claude-haiku-5-5";
  infoBusy = false;
  readonly infoAsked: string[] = [];
  async request(req: { req?: string; session_id?: string; command?: string }): Promise<Record<string, unknown>> {
    if (req.req === "runtime_command") {
      this.infoAsked.push(`${req.session_id}:${req.command}`);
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
  run(sessionId: string, content: string, options?: RunOptions): Promise<unknown> {
    const answer = this.answer;
    return new Promise((resolve, reject) => {
      const done = () => this.emit("turn_done", { ev: "turn_done", session_id: sessionId });
      const finish = () => { done(); resolve({ text: "", reasoning: "", toolCalls: [] }); };
      const fail = (code: string, message: string, ended = true) => {
        this.emit("harness_error", { ev: "error", session_id: sessionId, code, message });
        if (ended) done();
        reject(new HarnessError(code, message));
      };
      this.sent.push({ content, options, finish, fail });
      if (answer === "refuse") reject(new HarnessError("invalid_request", "the model takes no images"));
      else if (answer === "ack") setTimeout(() => this.emit("message_accepted", { ev: "message_accepted", session_id: sessionId }), 5);
    });
  }
}

/** A seat over the shipped turn closures. `eventsOn` gives it an event holder that settles a moment
 *  later, as the real host's does, so `drive()` awaits it before it claims the session. */
function seat(eventsOn = false) {
  const client = new FakeClient();
  const outcomes: string[] = [];
  const closes: string[] = [];
  const activity: boolean[] = [];
  /** What a presence write waits for. */
  const presence: { write?: Promise<void> } = {};
  /** Whether a turn still may be sent when its send comes up. */
  const permit = { given: true };
  const jobs: (AgentTurn | AgentCommand)[] = [];
  let inbox: InboxItem[] = [];
  const hostState = {
    client: client as unknown as JcodeClient, sessionId: SESSION, initialized: true, stopping: false, reconnecting: false,
    driving: false, turnActive: false, briefed: false, pendingKickoff: undefined, pendingMentionWake: undefined,
    surfacedIds: [], reservedIds: new Set<string>(), steerSettled: Promise.resolve(), plainSends: 0,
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
    takeChosen: async () => [],
    peekInbox: () => inbox,
    inboxPreview: () => inbox,
    peekPendingTurns: () => undefined,
    channelBriefing: () => "BRIEFING",
    holdInFlight: () => true,
    drainInboxDeliveries: (keys: string[]) => { inbox = inbox.filter((item) => !keys.includes(item.recvKey)); },
    releaseInFlight: () => {},
    claimTurns: () => permit.given,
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
  // As the host keeps it.
  const relayTurnCondition: HostTurnDeps["relayTurnCondition"] = (condition) => {
    if (condition) hostState.lastTurnError = condition.message;
    hostState.turnConditionPublished = condition !== null;
  };
  const deps = {
    agent, events: eventsOn ? { settled: () => tick(5) } : undefined, deltaStream: new JcodeDeltaStream(),
    closeEventRun: (error?: Error) => { closes.push(error ? `error: ${error.message}` : "finished"); }, ensureEventsBound: async () => {},
    unansweredSteers: new Set(), releaseUnansweredSteers: () => {}, oweAcceptanceDebt: () => {},
    withExclusiveDispatch: (operation: () => Promise<unknown>) => operation(), onceAccepted,
    heldReservations: new Set(), releaseUnheldReservations: () => {}, promoteToSurfaced: () => {}, reserveForHandover: () => () => {},
    stopPrivateJcode: refuseCall, launchPrivateJcode: refuseCall, shutdown: refuseCall,
    ERROR_RETRY_INITIAL_MS: 1_000, ERROR_RETRY_GIVE_UP: 8, relayTurnCondition, BRIDGE_RECOVERY_RETRY_MS: 1_000,
    sleep: tick, hasDriveWork: () => jobs.length > 0 || inbox.length > 0, scheduleErrorRetry: () => {},
    sessionBusy: () => hostState.driving || hostState.turnActive,
    publishInboundHealth: async () => { activity.push(hostState.driving || hostState.turnActive); await presence.write; }, finishHostIdleTurn: async () => {},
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
  return { client, outcomes, closes, activity, presence, permit, hostState, dispatcher, drive: turns.drive, queue, dm, stop, frame };
}

console.log("Jcode owner's turn");
{
  const s = seat();
  check("the dispatcher takes turns, images included", typeof s.dispatcher.turn === "function" && s.dispatcher.images === true);
  s.queue({ text: "Reply with exactly: owner-turn-ok", images: [] });
  await s.drive();
  check("a queued turn is sent as Jcode's run, with auto-approval as every host turn has", s.client.sent.length === 1 &&
    s.client.sent[0].options?.autoApprove === true && s.client.sent[0].options?.images === undefined, s.client.sent.map((x) => x.options));
  check("the seat's first turn opens with its briefing, then the owner's words as typed",
    s.client.sent[0]?.content === "BRIEFING\n\nReply with exactly: owner-turn-ok", s.client.sent[0]?.content);
  await tick();
  check("the turn starts at Jcode's acknowledgement, while the turn still runs", JSON.stringify(s.outcomes) === '["started"]' && s.hostState.turnActive, s.outcomes);
  check("the turn holds the session until it ends", s.hostState.driving);
  s.client.sent[0].finish();
  await tick();
  check("its end releases the session", !s.hostState.driving && !s.hostState.turnActive);

  s.queue({ text: "What colour is this image?", images: [{ mimeType: "image/png", data: PNG }] });
  await s.drive();
  await tick();
  check("a later turn carries no briefing, and its images go as Jcode's [media type, base64] attachments",
    s.client.sent[1]?.content === "What colour is this image?" && JSON.stringify(s.client.sent[1]?.options?.images) === JSON.stringify([["image/png", PNG]]),
    s.client.sent[1] && { content: s.client.sent[1].content, images: s.client.sent[1].options?.images });
  s.client.sent[1].finish();
  await tick();

  s.queue({ text: "", images: [{ mimeType: "image/jpeg", data: PNG }] });
  await s.drive();
  await tick();
  check("a turn of images alone sends no text", s.client.sent[2]?.content === "" && s.client.sent[2]?.options?.images?.length === 1, s.client.sent[2]?.content);
  s.client.sent[2].finish();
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
  s.client.sent[0].finish();
  await tick();
  check("the inbox waiting behind it goes in the next turn", s.client.sent.length === 2 && s.client.sent[1].content.includes("peer says hello"), s.client.sent.map((x) => x.content));
  s.client.sent[1]?.finish();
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
  s.client.sent[0].finish();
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

{
  // Jcode 0.99.0's terminal reminds it of open todos right after a turn, before the host has closed that turn's run.
  const s = seat(true);
  const phase = () => s.frame("connection_phase", { phase: "sending request" });
  const held = () => ({ sent: s.client.sent.length, activity: s.activity, turnActive: s.hostState.turnActive, driving: s.hostState.driving });
  const next = async (text: string) => { s.queue({ text, images: [] }); await s.drive(); await tick(); };
  /** Whether Jcode's own turn keeps the next message waiting, and the seat shows it. */
  const waits = async (sent: number) => { await tick(50); await s.drive(); return s.client.sent.length === sent && !s.hostState.driving && s.hostState.turnActive && s.activity.at(-1) === true; };
  const free = () => !s.hostState.turnActive && s.activity.at(-1) === false;
  s.hostState.briefed = true;
  await next("leaves todos open");
  s.queue({ text: "comes next", images: [] });
  s.client.sent[0]?.finish();
  phase();
  check("a turn that Jcode starts by itself right after the host's run keeps the next message waiting", await waits(1), held());
  s.frame("turn_done");
  check("its end frees the seat", free(), held());
  await s.drive();
  await tick();
  s.queue({ text: "comes last", images: [] });
  s.client.sent[1]?.finish();
  phase();
  s.frame("turn_done");
  await tick(50);
  check("one that has ended before the run is closed holds nothing up", JSON.stringify(s.client.sent.map((x) => x.content)) ===
    '["leaves todos open","comes next","comes last"]' && JSON.stringify(s.outcomes) === '["started","started","started"]', { sent: s.client.sent.map((x) => x.content), outcomes: s.outcomes });
  s.queue({ text: "comes after a status", images: [] });
  s.client.sent[2]?.finish();
  s.frame("session_status", { status: "busy" });
  check("one that shows only a busy status keeps the next message waiting too", await waits(3), held());
  s.frame("session_status", { status: "idle" });
  check("and an idle status ends it", free(), held());
  await s.drive();
  await tick();
  check("the message that waited is sent then", s.client.sent[3]?.content === "comes after a status", held());

  const failure = () => ({ published: s.hostState.turnConditionPublished, last: s.hostState.lastTurnError });
  s.client.sent[3]?.fail("rate_limited", "provider refused");
  phase();
  check("one that follows a failed run is shown as work", await waits(4), held());
  check("and takes the failure back, as every next turn does", failure().published === false && failure().last !== undefined, failure());
  s.frame("turn_done");
  check("its end frees the seat, and a clean one leaves no error", free() && failure().last === undefined, { ...held(), ...failure() });
  s.stop();
}

{
  const s = seat(true);
  s.hostState.briefed = true;
  s.queue({ text: "fails without an end", images: [] });
  await s.drive();
  await tick();
  s.frame("connection_phase", { phase: "sending request" });
  s.client.sent[0]?.fail("internal", "provider refused", false);
  await tick(50);
  check("a run that fails without a turn_done frees the session", !s.hostState.driving && !s.hostState.turnActive, s.hostState.turnActive);
  s.permit.given = false;
  s.queue({ text: "is not sent", images: [] });
  await s.drive();
  await tick(50);
  check("so does one that is not sent any more", s.client.sent.length === 1 && !s.hostState.driving && !s.hostState.turnActive, s.hostState.turnActive);
  s.permit.given = true;
  s.hostState.consecutiveFailures = 0;
  s.queue({ text: "loses its connection", images: [] });
  await s.drive();
  await tick();
  // As the recovery does: another client, whose session is idle.
  s.hostState.turnActive = false;
  s.hostState.client = new FakeClient() as unknown as JcodeClient;
  s.frame("connection_phase", { phase: "sending request" });
  s.frame("session_status", { status: "busy" });
  check("a connection that is gone does not make the new one busy", !s.hostState.turnActive);
  s.hostState.turnActive = true;
  s.client.sent[1]?.fail("internal", "connection closed", false);
  await tick(50);
  check("nor does its run free it", s.hostState.turnActive && !s.hostState.driving, s.hostState.turnActive);
  s.frame("session_status", { status: "idle" });
  s.frame("turn_done");
  check("nor do its later events", s.hostState.turnActive);
  s.stop();
}

{
  // The idle that ends a turn also ends every workflow turn shown before it is written.
  const s = seat(true);
  s.hostState.briefed = true;
  s.frame("connection_phase", { phase: "sending request" });
  let written = () => {};
  s.presence.write = new Promise((resolve) => { written = resolve; });
  s.frame("turn_done");
  s.queue({ text: "a new goal", images: [] });
  const driven = s.drive();
  await tick(50);
  check("the next message waits until the idle after Jcode's own turn is written", s.client.sent.length === 0 && s.hostState.driving, s.client.sent.length);
  s.presence.write = undefined;
  written();
  await driven;
  await tick();
  check("and is sent then", s.client.sent.length === 1, s.client.sent.length);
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
  s.frame("turn_stopped", { reason: "interrupted" });
  s.frame("turn_done");
  check("foreign, unscoped and non-failure stops do not mark a turn failed", JSON.stringify(s.closes) === '["finished"]', s.closes);
  s.closes.length = 0;
  s.hostState.hostRun = true;
  s.frame("turn_stopped", { reason: "failure" });
  s.frame("turn_done");
  check("the host still owns its own failed turn's close", s.closes.length === 0, s.closes);
  s.hostState.hostRun = false;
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
  await tick(); // The release drives once, with nothing to send.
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

console.log(`\n${failed === 0 ? "JCODE-ENDPOINT SMOKE OK" : "JCODE-ENDPOINT SMOKE FAILED"}  (${passed} passed, ${failed} failed)`);
emitSentinel({ passed, failed });
process.exit(failed === 0 ? 0 : 1);
