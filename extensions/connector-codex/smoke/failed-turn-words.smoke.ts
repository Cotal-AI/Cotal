/**
 * What the Codex turn loop sends after a turn that did not complete, with no broker: the shipped loop and a real
 * MeshAgent over a stand-in driver. Its thread keeps words as codex-cli 0.145.0 and 0.180.0 do: a turn keeps the words
 * it was given when it fails and when the app-server dies in it, and a steer is lost when the app-server dies before
 * Codex passed it on.
 *
 * Run: pnpm smoke:codex-failed-turn-words
 */
import type { AnycastTakeOutcome, CotalMessage, Delivery } from "@cotal-ai/core";
import { MeshAgent, takeShowable, type InboxItem } from "@cotal-ai/connector-core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { AppServerDriver, AppServerRpcError } from "../src/app-server.js";
import type { CodexSupervisorSurface } from "../src/host-surface.js";
import { hostPresence } from "../src/host-presence.js";
import { CodexTurnLoop, type TurnLoopDeps } from "../src/host-turn-loop.js";

if (process.platform === "win32") skipSuite("managed Codex agents are POSIX-only");
const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Codex starts a turn at most this long after a failed one, on the loop's first retry. */
const RETRY_MS = 1_300;

/** With `relay` the seat writes its presence as shipped, and its Manager can hand it a workflow's steps. `wired` is the
 *  shipped driver in place of the stand-in. */
function seat(initial?: TurnLoopDeps["initial"], handoff?: unknown, relay = false, wired?: AppServerDriver) {
  const agent = new MeshAgent({
    name: "coder", space: "main", connector: "codex", kind: "agent", servers: "nats://127.0.0.1:4222", tls: false,
    subscribe: [], allowSubscribe: [], allowPublish: [], ...(relay ? { managerInstanceId: "m".repeat(26) } : {}),
  }, {}, handoff === undefined ? {} : { handoff });
  agent.on("error", () => {});
  const inner = agent as unknown as { _connected: boolean; _transportConnected: boolean; ep: { stop(): Promise<void>; emit(name: string, ...args: unknown[]): void } };
  Object.assign(inner, { _connected: true, _transportConnected: true });
  inner.ep.stop = async () => {};
  /** The thread's turns, newest first, each with the words it holds. */
  const turns: string[][] = [];
  const prompts: string[] = [], steers: string[] = [], acked: string[] = [], taken: string[] = [], pages: number[] = [];
  const next = {
    startError: undefined as Error | undefined, steerAnswer: true, readError: undefined as Error | undefined,
    /** Runs while the thread is being read. */
    duringRead: undefined as (() => Promise<void>) | undefined,
    /** The cursors the thread names one after the other, over and over. */
    cycle: [] as string[],
  };
  let busy = false;
  const { safeStatus, safeCondition } = relay ? hostPresence(agent) : { safeStatus: async () => {}, safeCondition: async () => {} };
  const driver = wired ?? {
    get busy() { return busy; },
    thread: "thread-1",
    startTurn: async (text: string) => {
      const refused = next.startError;
      next.startError = undefined;
      prompts.push(text);
      if (refused) throw refused;
      turns.unshift([text]);
      busy = true;
      void safeStatus("working");
    },
    steer: async (text: string) => { steers.push(text); if (next.steerAnswer) turns[0]!.push(text); return next.steerAnswer; },
    nativeRequest: async (method: string, p: { threadId: string; limit: number; sortDirection: string; itemsView: string; cursor?: string }) => {
      const failed = next.readError;
      next.readError = undefined;
      if (failed) throw failed;
      if (method !== "thread/turns/list" || p.threadId !== "thread-1" || p.sortDirection !== "desc" || p.itemsView !== "full") throw new Error(`unexpected ${method} ${JSON.stringify(p)}`);
      const from = Number(p.cursor ?? 0), to = from + p.limit;
      pages.push(from);
      const meanwhile = next.duringRead;
      next.duringRead = undefined;
      await meanwhile?.();
      if (next.cycle.length > 0) return { data: [], nextCursor: next.cycle[(pages.length - 1) % next.cycle.length] };
      return { data: turns.slice(from, to).map((words, i) => ({ id: `turn-${from + i}`, items: [...words.map((text) => ({ type: "userMessage", content: [{ type: "text", text }] })), { type: "agentMessage", text: "I am on it" }] })), nextCursor: to < turns.length ? String(to) : null };
    },
  };
  const log: string[] = [];
  const surface = { driver, isStopping: () => false, isReady: () => true, log: (line: string) => log.push(line), onLatchCleared: () => {} } as unknown as CodexSupervisorSurface;
  const loop = new CodexTurnLoop({ agent, surface, safeStatus, safeCondition, ...(initial ? { initial } : {}) });
  agent.on("incoming", (item: InboxItem) => loop.onIncoming(item));
  if (relay) agent.on("wake", () => { if (!driver.busy) void loop.drive(); });
  const arrive = async (id: string, kind: "dm" | "anycast", count = 1, take = async (): Promise<AnycastTakeOutcome> => ({ taken: true })): Promise<void> => {
    const message = { id, ts: Date.now(), space: "main", from: { id: "peer", name: "Peer" }, ...(kind === "dm" ? { to: agent.id } : { toService: "coder" }), parts: [{ kind: "text", text: `text of ${id}` }] } as CotalMessage;
    const delivery: Delivery = {
      durable: true, ack: () => { acked.push(id); }, nak: () => {}, redelivery: { deliveryCount: count, ackWaitMs: 60_000, working: () => {} },
      ...(kind === "anycast" ? { take: () => { taken.push(id); return take(); } } : {}),
    };
    inner.ep.emit("message", message, delivery, { historical: false, kind });
    await sleep(30);
  };
  const dm = (id: string, count = 1): Promise<void> => arrive(id, "dm", count);
  const end = async (status: "completed" | "failed", failure?: string): Promise<void> => { busy = false; loop.completeTurn(status, true, failure); await sleep(30); };
  /** The app-server dies in the running turn and its successor resumes the thread. */
  const crash = async (): Promise<void> => { busy = false; loop.resetForCrash(); loop.resume(); await sleep(30); };
  /** Codex runs a turn the loop did not start, or ends it. */
  const ownerTurn = (runs: boolean): void => { busy = runs; if (!runs) loop.completeTurn("completed", false); };
  return { agent, loop, safeStatus, turns, prompts, steers, acked, taken, pages, next, log, arrive, dm, end, crash, ownerTurn };
}
/** A seat of a workflow run. `away` cuts its mesh connection and brings it back, `yields` is what the Manager is told. */
function relaySeat(wired?: AppServerDriver) {
  const s = seat(undefined, undefined, true, wired);
  const inner = s.agent as unknown as { _connected: boolean; managerInvoke: unknown; pollTurns(): Promise<void>; ep: object };
  const yields: string[] = [];
  let open: string | undefined;
  Object.assign(inner.ep, { setStatus: async () => {}, setCondition: async () => {} });
  inner.managerInvoke = async (command: string, args: { goalId: string; status: string; note?: string }) => {
    if (command === "turn-yield") {
      yields.push([args.goalId, args.status, ...(args.note !== undefined ? [args.note] : [])].join(": "));
      if (open === args.goalId) open = undefined;
      return { ok: true, data: { goalId: args.goalId, state: "succeeded" } };
    }
    const payload = JSON.stringify({ run: "r1", step: "/turn#0", context: `work of ${open}`, noticeIds: [] });
    return { ok: true, data: { turns: open === undefined ? [] : [{ goalId: open, payload, acceptedAt: Date.now(), deadlineAt: Date.now() + 300_000 }], notices: true } };
  };
  const give = async (goalId: string): Promise<void> => { open = goalId; await inner.pollTurns(); await sleep(30); };
  const away = async (gone: boolean): Promise<void> => { inner._connected = !gone; if (!gone) await sleep(700); };
  const carried = (goalId: string): number[] => s.prompts.flatMap((text, i) => text.includes(`work of ${goalId}`) ? [i + 1] : []);
  return { ...s, yields, give, away, carried };
}
/** A seat of a workflow run with the shipped driver. The test sends what Codex says: `frame` is one frame of it, and the
 *  words are those of the newest turn that Codex was asked to start. */
function wiredSeat() {
  const driver = new AppServerDriver({ cwd: "/", codexHome: "/nonexistent", configOverrides: [], log: () => {} });
  const starts: { id: number; text: string }[] = [], reasons: string[] = [];
  const inner = driver as unknown as { onData(frame: string): void };
  const send = (line: string): void => {
    const asked = JSON.parse(line) as { id: number; method: string; params: { input: { text: string }[] } };
    if (asked.method === "turn/start") starts.push({ id: asked.id, text: asked.params.input[0]!.text });
  };
  Object.assign(inner, { threadId: "thread-1", ws: { readyState: 1, send } });
  const s = relaySeat(driver);
  driver.on("turnStarted", () => { s.loop.bumpBoundaryGen(); void s.safeStatus("working"); });
  driver.on("turnCompleted", ({ status, condition, owned }: { status: string; condition?: { message: string }; owned: boolean }) => {
    if (condition) reasons.push(condition.message);
    s.loop.completeTurn(status, owned, condition?.message);
  });
  const frame = async (...words: object[]): Promise<void> => { inner.onData(words.map((w) => JSON.stringify(w)).join("\n")); await sleep(30); };
  const turn = (): string => `turn-${starts.length}`;
  return {
    ...s, starts, reasons, frame,
    answer: () => ({ id: starts.at(-1)!.id, result: { turn: { id: turn() } } }),
    refusal: () => ({ id: starts.at(-1)!.id, error: { code: -32000, message: "transient: try again" } }),
    started: () => ({ method: "turn/started", params: { threadId: "thread-1", turn: { id: turn() } } }),
    completed: (status: "completed" | "failed") => ({ method: "turn/completed", params: { threadId: "thread-1",
      turn: { id: turn(), status, ...(status === "failed" ? { error: { message: "the provider refused it", codexErrorInfo: "badRequest" } } : {}) } } }),
  };
}
const GO_ON = "is already in this conversation, so it is not repeated. Go on where it stopped.";
const holds = (text: string | undefined, id: string): boolean => text?.includes(`text of ${id}`) === true;

{
  const s = seat();
  await s.dm("task");
  await s.end("failed");
  await sleep(RETRY_MS);
  check("after a failed turn the agent is told to go on, and the message is not repeated",
    s.prompts.length === 2 && holds(s.prompts[0], "task") && s.prompts[1]!.includes(GO_ON) && !holds(s.prompts[1], "task"), s.prompts);
  await s.end("completed");
  check("the message is acknowledged when the next turn completes, and nothing more is sent",
    s.acked.join() === "task" && s.prompts.length === 2 && s.agent.inboxPreview().length === 0, { acked: s.acked, prompts: s.prompts.length });
  await s.dm("later");
  check("an ordinary message afterwards is sent as always, without a look into the thread", holds(s.prompts[2], "later") && !s.prompts[2]!.includes("earlier turn") && s.pages.length === 1, s.pages);
}
{
  const s = seat();
  await s.dm("task");
  await s.end("failed");
  await s.dm("second");
  check("a message that comes after the failed turn is sent in full beside the word to go on",
    s.prompts.length === 2 && s.prompts[1]!.includes(GO_ON) && !holds(s.prompts[1], "task") && holds(s.prompts[1], "second"), s.prompts[1]);
}
{
  const s = seat();
  s.next.startError = new AppServerRpcError(-32000, "transient: try again");
  await s.dm("task");
  await sleep(RETRY_MS);
  check("a turn Codex refused to start left nothing in the thread, so the message is sent again in full", s.prompts.length === 2 && holds(s.prompts[1], "task") && !s.prompts[1]!.includes("earlier turn") && s.pages.length === 1, { prompts: s.prompts, pages: s.pages });
}
{
  const s = seat();
  s.next.startError = new AppServerRpcError(-32000, "transient: try again");
  await s.dm("task");
  s.next.readError = new AppServerRpcError(-32600, "thread thread-1 is not materialized yet; thread/turns/list is unavailable before first user message");
  await sleep(RETRY_MS);
  check("so it is on a thread that has had no words yet", s.prompts.length === 2 && holds(s.prompts[1], "task") && s.next.readError === undefined, { prompts: s.prompts, unread: s.next.readError });
}
{
  const s = seat();
  await s.dm("task");
  await s.dm("steered");
  s.turns[0]!.pop();
  await s.crash();
  check("after the app-server died, words it had passed on are not repeated and a steer it lost is sent again",
    holds(s.steers[0], "steered") && s.prompts.length === 2 && s.prompts[1]!.includes(GO_ON) && !holds(s.prompts[1], "task") && holds(s.prompts[1], "steered"), s.prompts[1]);
}
{
  const s = seat();
  await s.dm("task");
  s.next.steerAnswer = false;
  await s.dm("unanswered");
  // The words arrived although Codex never said so.
  s.turns[0]!.push(s.steers[0]!);
  s.next.steerAnswer = true;
  await s.dm("third");
  const steered = s.steers.length === 2 && !holds(s.steers[1], "unanswered") && holds(s.steers[1], "third");
  await s.end("completed");
  check("a steer without an answer is not steered in again, and the next turn finds it in the thread",
    steered && s.prompts.length === 2 && s.prompts[1]!.includes(GO_ON) && !holds(s.prompts[1], "unanswered") && s.acked.join() === "task,third", { steers: s.steers, prompt: s.prompts[1], acked: s.acked });
}
{
  const s = seat();
  await s.dm("task");
  await s.end("failed");
  s.next.readError = new Error("thread/turns/list timed out");
  await sleep(RETRY_MS);
  const silent = s.prompts.length === 1 && s.log.some((line) => line.includes("timed out"));
  await sleep(2_000);
  check("while the thread cannot be read nothing is sent, and the next try reads it again", silent && s.prompts.length === 2 && s.prompts[1]!.includes(GO_ON), { prompts: s.prompts, log: s.log });
}
{
  const s = seat();
  await s.dm("task");
  await s.end("failed");
  s.next.readError = new Error("thread/turns/list timed out");
  await s.arrive("request", "anycast");
  const unread = [...s.taken];
  // The thread can be read again, and an owner starts a turn meanwhile.
  s.next.duringRead = async () => s.ownerTurn(true);
  await sleep(RETRY_MS + 1_000);
  const closed = [...s.taken], reads = s.pages.length;
  s.ownerTurn(false);
  await sleep(100);
  check("a role request is not taken while the thread cannot be read", unread.length === 0 && s.log.some((line) => line.includes("timed out")), { unread, log: s.log });
  check("or when no prompt goes out after the read", closed.length === 0 && reads === 1, { closed, reads });
  check("it is taken for the prompt that shows it", s.taken.join() === "request" && s.prompts.length === 2 && holds(s.prompts[1], "request") && s.prompts[1]!.includes(GO_ON), { taken: s.taken, prompts: s.prompts });
}
{
  const s = seat();
  await s.dm("task");
  await s.end("failed");
  s.loop.clearErrorRetry();
  // The copy leaves the inbox without an answer, as when other messages push it out, and other work goes first.
  const inbox = (s.agent as unknown as { inboxState: { inbox: unknown[] } }).inboxState;
  const pushedOut = inbox.inbox.splice(0);
  await s.dm("other");
  await s.end("completed");
  await s.dm("task", 2);
  check("a message that was away from the inbox for a while is still looked for in the thread",
    pushedOut.length === 1 && s.prompts.length === 3 && s.prompts[2]!.includes(GO_ON) && !holds(s.prompts[2], "task"), { pushedOut: pushedOut.length, prompts: s.prompts });
}
{
  const s = seat();
  await s.dm("task");
  await s.end("failed");
  s.loop.clearErrorRetry();
  // While the thread is read, a steer without an answer makes one more message uncertain.
  const given = (s.loop as unknown as { given: Set<string> }).given;
  s.next.duringRead = async () => { given.add("second"); s.turns.unshift(["[DM from someone]"]); };
  await s.dm("second");
  const first = s.prompts[1];
  await s.end("completed");
  await sleep(100);
  check("a message whose turn failed while the thread was read waits for the next look", first?.includes(GO_ON) === true && !holds(first, "second") && holds(s.prompts[2], "second") && s.pages.length === 2, { prompts: s.prompts, pages: s.pages });
}
{
  const s = seat();
  await s.dm("task");
  await s.end("failed");
  // While the thread is read, the message it is read for leaves the inbox and one of another failed turn comes back.
  const { given } = s.loop as unknown as { given: Set<string> };
  const { inboxState } = s.agent as unknown as { inboxState: { inbox: unknown[] } };
  s.next.duringRead = async () => { inboxState.inbox.splice(0); given.add("second"); await s.dm("second", 2); };
  await sleep(RETRY_MS);
  check("when nothing else is left to show, it is looked for at once instead of being left lying", s.prompts.length === 2 && holds(s.prompts[1], "second") && s.pages.length === 2, { prompts: s.prompts, pages: s.pages });
}
{
  const s = seat();
  await s.arrive("request", "anycast", 1, async () => { await s.dm("fresh"); return { taken: false, drop: true, reason: "cancelled", detail: "its sender cancelled it" }; });
  await sleep(100);
  check("so is one that comes while the only other message turns out to be cancelled", s.taken.join() === "request" && s.prompts.length === 1 && holds(s.prompts[0], "fresh"), { taken: s.taken, prompts: s.prompts });
}
{
  const refused = { id: "request", recvKey: "request" } as InboxItem;
  const agent = { inboxPreview: () => [refused], takeChosen: async (_: unknown, choose: (preview: InboxItem[]) => readonly InboxItem[]) => { choose([refused]); return []; } };
  const shown = await takeShowable(agent, { given: () => true, read: async () => new Set(["request"]), closed: () => false });
  check("a message whose take was refused is not named among those the thread holds", shown?.items.length === 0 && shown.held.size === 0, shown);

  // While the take is refused, one of a failed turn comes back and the person starts a turn.
  const back = { id: "second", recvKey: "second" } as InboxItem;
  let waiting = [refused], closed = false, reads = 0;
  const busy = { inboxPreview: () => waiting, takeChosen: async (_: unknown, choose: (preview: InboxItem[]) => readonly InboxItem[]) => { choose(waiting); waiting = [back]; closed = true; return []; } };
  const none = await takeShowable(busy, { given: (item) => item === back, read: async () => { reads++; return new Set<string>(); }, closed: () => closed });
  check("nothing is looked for again once no prompt goes out", none === undefined && reads === 0, { none, reads });
}
for (const cycle of [["20"], ["20", "40"]]) {
  const s = seat();
  await s.dm("task");
  await s.end("failed");
  s.next.cycle = cycle;
  await sleep(RETRY_MS);
  check(`a thread that lists the same ${cycle.length} page(s) again is not asked without end`, s.prompts.length === 1 && s.pages.length === cycle.length + 1 && s.log.some((line) => line.includes("the same turns again")), { pages: s.pages, log: s.log });
  s.loop.clearErrorRetry();
}
{
  const s = seat();
  await s.dm("task");
  for (let i = 0; i < 45; i++) s.turns.unshift([`the owner's words ${i}`]);
  await s.end("failed");
  await sleep(RETRY_MS);
  check("the thread is read page by page until the message is found", s.pages.join() === "0,20,40" && s.prompts[1]!.includes(GO_ON), s.pages);
}
{
  const s = seat();
  await s.dm("task");
  await s.end("failed");
  s.loop.clearErrorRetry();
  const state = JSON.parse(JSON.stringify(s.loop.exportState()));
  const successor = seat(state, JSON.parse(JSON.stringify(await s.agent.suspendForHandoff())));
  successor.turns.push(...s.turns);
  await successor.dm("task", 2);
  check("the worker of an update that takes over looks into the thread too", successor.prompts.length === 1 && successor.prompts[0]!.includes(GO_ON) && !holds(successor.prompts[0], "task"), successor.prompts);
}
{
  // What the shared presence code reads as the end of a turn, and as why it failed.
  const s = seat();
  const writes: unknown[][] = [];
  let refused: string | undefined;
  const write = async (...status: unknown[]): Promise<void> => {
    if (status[0] === refused) { refused = undefined; throw new Error("the connection is gone"); }
    writes.push(status.slice(0, 3));
  };
  let shown: string[] = [];
  const mesh = { connected: true, setStatus: write, resetStatus: write, shownTurns: () => shown };
  const { safeStatus } = hostPresence(mesh as unknown as MeshAgent);
  const loop = new CodexTurnLoop({ agent: s.agent, surface: { driver: { busy: false }, isStopping: () => false, isReady: () => true, log: () => {}, onLatchCleared: () => {} } as unknown as CodexSupervisorSurface, safeStatus, safeCondition: async () => {} });
  const failed = ["idle", undefined, "The model provider refused the request (400)."];
  loop.completeTurn("failed", true, failed[2]);
  await sleep(30);
  check("a failed turn's idle says why it failed", JSON.stringify(writes) === JSON.stringify([failed]), writes);
  loop.completeTurn("failed", false, failed[2]);
  await sleep(30);
  check("so does the idle of a turn the loop did not start", JSON.stringify(writes) === JSON.stringify([failed, failed]), writes);
  loop.completeTurn("completed", true);
  await sleep(30);
  check("a completed turn's idle names no failure", JSON.stringify(writes.at(-1)) === JSON.stringify(["idle", undefined, undefined]), writes);
  mesh.connected = false;
  loop.completeTurn("failed", true, failed[2]);
  await sleep(30);
  mesh.connected = true;
  await sleep(700);
  check("a failed turn that ended while the mesh was away still says why", writes.length === 4 && JSON.stringify(writes[3]) === JSON.stringify(failed), writes);
  loop.resetForCrash();
  await sleep(30);
  check("a turn whose app-server died says that it failed", JSON.stringify(writes.at(-1)) === JSON.stringify(["waiting", "restarting codex", "The turn failed."]), writes);
  shown = ["step"];
  refused = "working";
  const before = writes.length;
  mesh.connected = false;
  loop.completeTurn("failed", true, failed[2]);
  await sleep(30);
  void safeStatus("working");
  mesh.connected = true;
  await sleep(1_400);
  const once = writes.slice(before);
  check("a failure that went out is not told again when the status after it did not", refused === undefined && once.filter((w) => w[2] === failed[2]).length === 1 && once.at(-1)?.[0] === "working", once);
  loop.clearErrorRetry();
}
const REFUSED = "The model provider refused the request (400).", BUSY = "The model provider is overloaded (529).";
{
  const s = relaySeat();
  await s.dm("task");
  await s.give("later");
  await s.away(true);
  await s.end("failed", REFUSED);
  await sleep(RETRY_MS);
  const carried = s.carried("later");
  await s.away(false);
  check("a failure the mesh hears late does not end a step that only the next turn was given", carried.join() === "2" && s.yields.length === 0, { carried, yields: s.yields });
  await s.end("completed");
  check("that step ends with its own turn", s.yields.join() === "later: done", s.yields);
}
for (const again of [false, true]) {
  const s = relaySeat();
  await s.give("step");
  await s.away(true);
  await s.end("failed", REFUSED);
  await s.dm("second");
  if (again) {
    await s.end("failed", BUSY);
    await s.dm("third");
  }
  await s.away(false);
  const turns = s.prompts.length;
  await s.end("completed");
  check(`a step whose turn failed while the mesh was away ends with that turn's reason, also after ${again ? "another failed turn" : "the next turn started"}`,
    s.carried("step").join() === "1" && turns === (again ? 3 : 2) && s.yields.join() === `step: blocked: ${REFUSED}`, { turns, yields: s.yields });
}
{
  const s = relaySeat();
  await s.give("step");
  await s.away(true);
  await s.crash();
  await s.safeStatus("idle");
  await s.away(false);
  check("so does one whose app-server died and was back before the mesh was", s.yields.join() === "step: blocked: The turn failed.", s.yields);
}
{
  const s = relaySeat();
  await s.give("step");
  await s.away(true);
  await s.end("completed");
  await s.dm("second");
  await s.end("failed", REFUSED);
  await s.away(false);
  check("a step whose turn completed while the mesh was away is done, also when the next turn failed", s.yields.join() === "step: done", s.yields);
  s.loop.clearErrorRetry();
}
for (const order of ["before Codex answers the start", "in one frame with that answer"]) {
  const s = wiredSeat();
  await s.give("step");
  if (order.startsWith("before")) {
    await s.frame(s.started(), s.completed("failed"));
    await s.frame(s.answer());
  } else await s.frame(s.answer(), s.started(), s.completed("failed"));
  await sleep(50);
  check(`a step whose turn fails ${order} ends with its reason`, s.reasons.length === 1 && s.yields.join() === `step: blocked: ${s.reasons[0]}`, { reasons: s.reasons, yields: s.yields });
}
{
  const s = wiredSeat();
  await s.give("step");
  await s.frame(s.started());
  await s.away(true);
  await s.frame(s.completed("failed"));
  await s.frame(s.answer());
  await s.dm("second");
  await s.frame(s.answer(), s.started());
  await s.away(false);
  const late = s.yields.join();
  await s.frame(s.completed("completed"));
  check("so does one whose failure the mesh hears only after the next turn started",
    s.starts.length === 2 && s.reasons.length === 1 && late === `step: blocked: ${s.reasons[0]}` && s.yields.length === 1, { starts: s.starts.length, late, yields: s.yields });
}
{
  const s = wiredSeat();
  await s.give("step");
  await s.away(true);
  await s.frame(s.answer(), s.started(), s.completed("completed"));
  await s.away(false);
  check("a step whose whole turn ran while the mesh was away is done", s.starts.length === 1 && s.yields.join() === "step: done", { starts: s.starts.length, yields: s.yields });
}
{
  const s = wiredSeat();
  await s.give("step");
  await s.frame(s.refusal());
  await sleep(RETRY_MS);
  const refused = [...s.yields];
  await s.frame(s.answer(), s.started());
  await s.frame(s.completed("completed"));
  check("a step that Codex refused to start is not ended and goes into the next turn",
    refused.length === 0 && s.starts.length === 2 && s.starts.every(({ text }) => text.includes("work of step")) && s.yields.join() === "step: done", { refused, starts: s.starts, yields: s.yields });
}
finish();
process.exit(process.exitCode ?? 0);
