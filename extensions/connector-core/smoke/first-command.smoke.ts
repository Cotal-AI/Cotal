/**
 * The first command a launch hands its agent (SPEC 13.22), with no broker. The launch file is read
 * once and removed. The command lane queues the command before any other under the id its spawn
 * named, holds it while the harness runs no commands yet, and ends it refused with the harness's
 * cause when the harness cannot run it. The held command counts against the queue's cap, and the
 * lane takes one command at a time however many calls the connector makes.
 *
 * Run: pnpm smoke:first-command
 */
import { existsSync, statSync, writeFileSync } from "node:fs";
import { mock } from "node:test";
import { AGENT_COMMAND_MESSAGE_MAX, discardLaunchArtifacts, firstCommandId, type CommandState, type FirstCommand } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { CommandRefused, FIRST_COMMAND_READY_MS, MAX_QUEUED_COMMANDS, createCommandLane, type AgentCommand, type CommandDispatcher, type CommandLane } from "../src/agent-commands.js";
import { firstCommandEnv, takeFirstCommand } from "../src/first-command.js";

const { check, finish } = createSuite();
const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
const FIRST: FirstCommand = { id: firstCommandId("spawn-goal-1"), target: "skill", name: "review", args: "the diff" };
const ctx = (args: Record<string, unknown>) =>
  ({ request: { args }, principal: { owner: "u_a", actor: "agent" }, caller: { owner: "u_a", actor: "web", uid: "u1" } }) as never;
const call = async (lane: CommandLane, command: string, args: Record<string, unknown>): Promise<unknown> =>
  lane.handlers.find((h) => h.command === command)!.handler(ctx(args));
const stateOf = async (lane: CommandLane, id = FIRST.id): Promise<CommandState> => ((await call(lane, "command-state", { id })) as { state: CommandState }).state;

function harness(o: { targets?: ("command" | "skill")[]; unsupported?: () => string | undefined; refuse?: CommandRefused } = {}) {
  const ran: AgentCommand[] = [];
  const dispatcher: CommandDispatcher = {
    targets: new Set(o.targets ?? ["command", "skill"]),
    ...(o.unsupported ? { unsupported: o.unsupported } : {}),
    async list() { return []; },
    async dispatch(c) {
      if (o.refuse) throw o.refuse;
      ran.push(c);
    },
  };
  return { dispatcher, ran };
}

// ---- the launch file ----------------------------------------------------------------------------
{
  const artifacts: string[] = [];
  const env = firstCommandEnv(FIRST, artifacts);
  const path = env.COTAL_FIRST_COMMAND_FILE!;
  check("the launch names a private file inside a launch artifact", artifacts.length === 1 && path.startsWith(artifacts[0]!) && (statSync(path).mode & 0o077) === 0, { artifacts, path });
  const procEnv: NodeJS.ProcessEnv = { ...env };
  const taken = takeFirstCommand(procEnv);
  check("the seat takes the command the launch wrote", same(taken, FIRST), taken);
  check("taking it removes the file and drops the variable", !existsSync(path) && procEnv.COTAL_FIRST_COMMAND_FILE === undefined);
  check("a restarted process with the same launch env finds nothing to run again", takeFirstCommand({ ...env }) === undefined);
  check("a launch with no first command writes nothing", same(firstCommandEnv(undefined, artifacts), {}) && artifacts.length === 1);
  writeFileSync(path, JSON.stringify({ ...FIRST, id: "not-an-id" }));
  let thrown: unknown;
  try { takeFirstCommand({ ...env }); } catch (e) { thrown = e; }
  check("a file that is not a first command refuses the seat rather than running something else", thrown instanceof Error && /id/.test(thrown.message), String(thrown));
  check("the launch's id is 26 base32 characters and the same for a retried spawn", /^[a-z2-7]{26}$/.test(FIRST.id) && firstCommandId("spawn-goal-1") === FIRST.id && firstCommandId("spawn-goal-2") !== FIRST.id);
  discardLaunchArtifacts(artifacts);
}

// ---- a harness that runs commands ---------------------------------------------------------------
{
  const h = harness();
  let told = 0;
  const lane = createCommandLane(h.dispatcher, () => { told++; }, FIRST);
  check("the first command waits for the connector at once, under the spawn's id", lane.queued === 1 && same(await stateOf(lane), { kind: "queued" }));
  const later = (await call(lane, "command", { target: "command", name: "later" })) as { id: string };
  check("a command queued after it is announced to the connector", told === 1, told);
  await lane.dispatchNext();
  check("the connector takes the first command before any other, with its args", same(h.ran, [{ target: "skill", name: "review", args: "the diff" }]), h.ran);
  check("its state reads started", same(await stateOf(lane), { kind: "started" }));
  await lane.dispatchNext();
  check("the later command runs next", h.ran[1]?.name === "later" && same(await stateOf(lane, later.id), { kind: "started" }), h.ran);
}

// ---- what a harness cannot run --------------------------------------------------------------------
{
  const none = createCommandLane(undefined, () => {}, FIRST);
  const s = await stateOf(none);
  check("with no dispatcher it ends refused, failed-precondition, and nothing waits", none.queued === 0 && s.kind === "refused" && s.code === "failed-precondition" && /runs no commands or skills/.test(s.message), s);

  const commandsOnly = createCommandLane(harness({ targets: ["command"] }).dispatcher, () => {}, FIRST);
  const t = await stateOf(commandsOnly);
  check("a target the harness does not run ends refused, naming it", commandsOnly.queued === 0 && t.kind === "refused" && t.code === "failed-precondition" && /runs no skills/.test(t.message), t);

  const refusing = harness({ refuse: new CommandRefused("not-found", 'Codex has no enabled skill named "review"') });
  const lane = createCommandLane(refusing.dispatcher, () => {}, FIRST);
  await lane.dispatchNext();
  const r = await stateOf(lane);
  check("a name the harness does not have ends refused not-found with the harness's reason", same(r, { kind: "refused", code: "not-found", message: 'Codex has no enabled skill named "review"' }), r);
}

// ---- a harness that does not run commands yet -------------------------------------------------------
mock.timers.enable({ apis: ["setInterval", "Date"] });
{
  let cause: string | undefined = "the command mod is not running in this Claude Code session";
  const h = harness({ unsupported: () => cause });
  let told = 0;
  const lane = createCommandLane(h.dispatcher, () => { told++; }, FIRST);
  check("while the harness runs no commands, the first command reads queued and the connector is not shown it", lane.queued === 0 && same(await stateOf(lane), { kind: "queued" }) && told === 0);
  mock.timers.tick(1_000);
  check("it stays held while the cause stands", lane.queued === 0 && told === 0);
  cause = undefined;
  mock.timers.tick(250);
  check("once the harness runs commands the connector is told, and it waits for a turn", told === 1 && lane.queued === 1, { told, queued: lane.queued });
  await lane.dispatchNext();
  check("it then runs", h.ran.length === 1 && same(await stateOf(lane), { kind: "started" }));
}
{
  const h = harness({ unsupported: () => "the command mod is not running in this Claude Code session" });
  const lane = createCommandLane(h.dispatcher, () => {}, FIRST);
  mock.timers.tick(FIRST_COMMAND_READY_MS - 250);
  check("it is held up to the bound", same(await stateOf(lane), { kind: "queued" }));
  mock.timers.tick(500);
  const s = await stateOf(lane);
  check("past the bound it ends refused, failed-precondition, with the harness's cause", s.kind === "refused" && s.code === "failed-precondition" && /within 60 s: the command mod is not running/.test(s.message) && lane.queued === 0 && h.ran.length === 0, s);
}
{
  let cause: string | undefined = "not yet";
  const h = harness({ unsupported: () => cause });
  let told = 0;
  const lane = createCommandLane(h.dispatcher, () => { told++; }, FIRST);
  const cancelled = (await call(lane, "command-cancel", { id: FIRST.id })) as { state: CommandState };
  cause = undefined;
  mock.timers.tick(500);
  check("a held first command can be cancelled, and the harness is never shown it", same(cancelled.state, { kind: "cancelled" }) && told === 0 && lane.queued === 0 && h.ran.length === 0, { cancelled, told });
}
{
  const lane = createCommandLane(harness({ unsupported: () => "not yet" }).dispatcher, () => {}, FIRST);
  lane.close();
  const s = await stateOf(lane);
  check("closing the lane refuses a held first command as unavailable", s.kind === "refused" && s.code === "unavailable", s);
}
{
  // A connector whose harness will run nothing more closes the lane with its own reason while the
  // agent stays connected: what is queued ends refused with it, and so is every later command.
  let close!: (reason: string) => void;
  const h = harness();
  const lane = createCommandLane({ ...h.dispatcher, closer: (c) => { close = c; } }, () => {}, FIRST);
  const before = (await call(lane, "command", { target: "command", name: "queued-before" })) as { id: string };
  check("control: before the connector closes the lane, a command is accepted and queued", (await stateOf(lane, before.id)).kind === "queued");
  close("the harness's session was deleted");
  const ended = await Promise.all([stateOf(lane), stateOf(lane, before.id)]);
  check("the connector's close ends every queued command refused unavailable with its reason",
    ended.every((st) => st.kind === "refused" && st.code === "unavailable" && st.message === "the harness's session was deleted"), ended);
  let refusal: unknown;
  try { await call(lane, "command", { target: "command", name: "after" }); } catch (e) { refusal = e; }
  check("a command after it is refused unavailable with the same reason",
    (refusal as { code?: string })?.code === "unavailable" && (refusal as Error).message === "the harness's session was deleted", String(refusal));
  lane.close();
  const kept = await stateOf(lane);
  check("the agent's own stop later keeps the connector's reason on what it ended", kept.kind === "refused" && kept.message === "the harness's session was deleted", kept);
}
for (const length of [AGENT_COMMAND_MESSAGE_MAX + 1, AGENT_COMMAND_MESSAGE_MAX]) {
  // The lane cuts the connector's reason once, to the message bound, and every refusal after uses it.
  let close!: (reason: string) => void;
  const lane = createCommandLane({ ...harness().dispatcher, closer: (c) => { close = c; } }, () => {});
  const queued = (await call(lane, "command", { target: "command", name: "queued" })) as { id: string };
  const reason = "🛑".repeat(length);
  close(reason);
  const ended = await stateOf(lane, queued.id);
  const message = ended.kind === "refused" ? ended.message : "";
  let refusal: unknown;
  try { await call(lane, "command", { target: "command", name: "after" }); } catch (e) { refusal = e; }
  const whole = length <= AGENT_COMMAND_MESSAGE_MAX;
  check(`a reason of ${length} code points: the queued item's message has ${Math.min(length, AGENT_COMMAND_MESSAGE_MAX)}${whole ? " and is the reason whole" : ""}, and a later command is refused with the same message`,
    [...message].length === Math.min(length, AGENT_COMMAND_MESSAGE_MAX) && (whole ? message === reason : message !== reason)
    && (refusal as { code?: string })?.code === "unavailable" && (refusal as Error).message === message,
    { length: [...message].length, refusal: String(refusal).slice(0, 80) });
}
{
  // The held first command counts against the cap, also in the moment the harness becomes ready and
  // before the lane's poll releases it, so the agent never holds more than the cap waiting.
  let cause: string | undefined = "not yet";
  const h = harness({ unsupported: () => cause });
  const lane = createCommandLane(h.dispatcher, () => {}, FIRST);
  cause = undefined;
  const accepted: string[] = [];
  let refusal: unknown;
  for (let i = 0; i < MAX_QUEUED_COMMANDS + 2; i++) {
    try { accepted.push(((await call(lane, "command", { target: "command", name: `c${i}` })) as { id: string }).id); }
    catch (e) { refusal = e; break; }
  }
  const states = await Promise.all([FIRST.id, ...accepted].map((id) => stateOf(lane, id)));
  check(`with the first command held, the cap admits ${MAX_QUEUED_COMMANDS - 1} more and refuses the next as resource-exhausted`,
    accepted.length === MAX_QUEUED_COMMANDS - 1 && (refusal as { code?: string })?.code === "resource-exhausted"
    && states.length === MAX_QUEUED_COMMANDS && states.every((st) => st.kind === "queued"), { accepted: accepted.length, refusal: String(refusal) });
  lane.close();
}
mock.timers.reset();

// ---- one take at a time -------------------------------------------------------------------------
{
  // A harness that answers only when told.
  const gates: (() => void)[] = [];
  const started: string[] = [];
  const dispatcher: CommandDispatcher = {
    targets: new Set(["command"]),
    async list() { return []; },
    dispatch: (c) => new Promise<void>((resolve) => { started.push(c.name); gates.push(resolve); }),
  };
  const lane = createCommandLane(dispatcher, () => {});
  const ids: string[] = [];
  for (let i = 0; i < 3; i++) ids.push(((await call(lane, "command", { target: "command", name: `n${i}` })) as { id: string }).id);
  const first = lane.dispatchNext();
  const overlapping = [lane.dispatchNext(), lane.dispatchNext(), lane.dispatchNext()];
  await new Promise((r) => setImmediate(r));
  const kinds = async () => (await Promise.all(ids.map((id) => stateOf(lane, id)))).map((st) => st.kind);
  check("four calls at once take one command: one is taken, two still wait", started.length === 1 && same(await kinds(), ["taken", "queued", "queued"]), { started, kinds: await kinds() });
  let early = false;
  void Promise.race(overlapping).then(() => { early = true; });
  await new Promise((r) => setTimeout(r, 30));
  check("a call made while a take is in flight does not answer before that take settles", !early);
  gates.shift()!();
  const settled = [await first, ...(await Promise.all(overlapping))];
  check("once it settles, the first call answers dispatched and each overlapping call answers busy, having taken nothing",
    same(settled, ["dispatched", "busy", "busy", "busy"]) && started.length === 1 && same(await kinds(), ["started", "queued", "queued"]), { settled, started, kinds: await kinds() });
  // The connector checks the harness is free, then calls again.
  const second = lane.dispatchNext();
  await new Promise((r) => setImmediate(r));
  check("the next call takes the next command", started.length === 2 && same(await kinds(), ["started", "taken", "queued"]), { started, kinds: await kinds() });
  gates.shift()!();
  await second;
  const third = lane.dispatchNext();
  const leftOver = lane.dispatchNext();
  gates.shift()!();
  check("each command ran once, in order, and a call overlapping the last take answers empty",
    same(started, ["n0", "n1", "n2"]) && same([await third, await leftOver], ["dispatched", "empty"]), { started });
  check("with nothing queued, dispatchNext answers empty at once", (await Promise.race([lane.dispatchNext(), new Promise((r) => setTimeout(() => r("waited"), 50))])) === "empty");
}
{
  // A harness that never answers: the taken entry stays taken, nothing else is taken, and close
  // refuses what waits and answers the call that waited on the take.
  const started: string[] = [];
  const dispatcher: CommandDispatcher = {
    targets: new Set(["command"]),
    async list() { return []; },
    dispatch: (c) => { started.push(c.name); return new Promise<void>(() => {}); },
  };
  const lane = createCommandLane(dispatcher, () => {});
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) ids.push(((await call(lane, "command", { target: "command", name: `s${i}` })) as { id: string }).id);
  void lane.dispatchNext();
  const waiting = lane.dispatchNext();
  await new Promise((r) => setTimeout(r, 30));
  check("with a harness that never answers, one entry stays taken and the next is never taken",
    same(started, ["s0"]) && same((await Promise.all(ids.map((id) => stateOf(lane, id)))).map((st) => st.kind), ["taken", "queued"]));
  lane.close();
  const after = await Promise.all(ids.map((id) => stateOf(lane, id)));
  check("close refuses the waiting entry as unavailable and keeps the taken one taken",
    after[0]!.kind === "taken" && after[1]!.kind === "refused" && (after[1] as { code?: string }).code === "unavailable", after);
  check("close answers the call that waited on the silent take, with empty", (await Promise.race([waiting, new Promise((r) => setTimeout(() => r("waited"), 50))])) === "empty");
  check("a call after close answers empty at once, since nothing is queued", (await Promise.race([lane.dispatchNext(), new Promise((r) => setTimeout(() => r("waited"), 50))])) === "empty");
}
{
  // A dispatcher that calls dispatchNext from inside its own dispatch, before its first await: the
  // inner call is an overlapping call, so it takes nothing, and only one entry is ever taken.
  const started: string[] = [];
  const inner: Promise<string>[] = [];
  const gates: (() => void)[] = [];
  let lane!: CommandLane;
  const dispatcher: CommandDispatcher = {
    targets: new Set(["command"]),
    async list() { return []; },
    dispatch: (c) => {
      started.push(c.name);
      inner.push(lane.dispatchNext());
      return new Promise<void>((resolve) => gates.push(resolve));
    },
  };
  lane = createCommandLane(dispatcher, () => {});
  const ids: string[] = [];
  for (const name of ["r0", "r1"]) ids.push(((await call(lane, "command", { target: "command", name })) as { id: string }).id);
  const outer = lane.dispatchNext();
  await new Promise((r) => setImmediate(r));
  check("a dispatcher that calls dispatchNext from inside its dispatch takes only one entry",
    same(started, ["r0"]) && same((await Promise.all(ids.map((id) => stateOf(lane, id)))).map((st) => st.kind), ["taken", "queued"]), { started });
  gates.shift()!();
  check("the inner call answers busy once the outer take settles", same([await outer, await inner[0]], ["dispatched", "busy"]));
  lane.close();
}
{
  // A call made while a take is in flight and nothing else is queued still waits for that take, and
  // decides when it settles: an entry queued during the hold makes it answer busy, not empty.
  const gates: (() => void)[] = [];
  const dispatcher: CommandDispatcher = {
    targets: new Set(["command"]),
    async list() { return []; },
    dispatch: () => new Promise<void>((resolve) => gates.push(resolve)),
  };
  const lane = createCommandLane(dispatcher, () => {});
  await call(lane, "command", { target: "command", name: "e0" });
  const first = lane.dispatchNext();
  let answered: unknown;
  const overlap = lane.dispatchNext().then((v) => { answered = v; return v; });
  await new Promise((r) => setTimeout(r, 30));
  check("an overlapping call made with nothing queued does not answer before the take settles", answered === undefined);
  await call(lane, "command", { target: "command", name: "e1" });
  gates.shift()!();
  check("it answers busy when an entry was queued during the hold", same([await first, await overlap], ["dispatched", "busy"]));
  const third = lane.dispatchNext();
  const last = lane.dispatchNext();
  gates.shift()!();
  check("and empty when nothing is queued at settlement", same([await third, await last], ["dispatched", "empty"]));
}
{
  // The overlap answers from the queue at settlement. Two queued, one take and one overlap; the first
  // call's own continuation takes the second before the overlap resumes. The overlap still saw one
  // entry queued when the take settled, so it answers busy, not empty.
  const gates: (() => void)[] = [];
  const dispatcher: CommandDispatcher = {
    targets: new Set(["command"]),
    async list() { return []; },
    dispatch: () => new Promise<void>((resolve) => gates.push(resolve)),
  };
  const lane = createCommandLane(dispatcher, () => {});
  for (const name of ["q0", "q1"]) await call(lane, "command", { target: "command", name });
  let third: Promise<string> | undefined;
  const first = lane.dispatchNext().then((v) => { third = lane.dispatchNext(); return v; });
  const overlap = lane.dispatchNext();
  await new Promise((r) => setImmediate(r));
  gates.shift()!();
  const answers: string[] = [await first, await overlap];
  gates.shift()!();
  answers.push(await third!);
  check("an overlap answers from the queue at settlement, even when the first call's continuation takes next",
    same(answers, ["dispatched", "busy", "dispatched"]), answers);
}
{
  const dispatcher: CommandDispatcher = {
    targets: new Set(["command"]), startsTurn: () => false,
    async list() { return []; }, async dispatch() { return { turn: false }; },
  };
  const lane = createCommandLane(dispatcher, () => {});
  await call(lane, "command", { target: "command", name: "setting" });
  check("a command declared turnless ends started and returns completed", lane.nextStartsTurn() === false && await lane.dispatchNext() === "completed");
}
{
  // A take that fails does not stop the next one.
  let first = true;
  const ran: string[] = [];
  const dispatcher: CommandDispatcher = {
    targets: new Set(["command"]),
    async list() { return []; },
    async dispatch(c) { ran.push(c.name); if (first) { first = false; throw new Error("the harness dropped the call"); } },
  };
  const lane = createCommandLane(dispatcher, () => {});
  for (const name of ["a", "b"]) await call(lane, "command", { target: "command", name });
  const both = await Promise.all([lane.dispatchNext(), lane.dispatchNext()]);
  check("a take that fails ends its command unknown, and the call that overlapped it answers busy", same(both, ["failed", "busy"]) && same(ran, ["a"]), { both, ran });
  check("the next call takes the next one", (await lane.dispatchNext()) === "dispatched" && same(ran, ["a", "b"]), ran);
}

finish();
