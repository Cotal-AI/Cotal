/**
 * A running seat's own settings (SPEC 13.22 `options` and `set-option`) as ACP session config
 * options, driven by the ACP SDK's own client over an in-process connection against a fake space.
 * No broker, no manager.
 *
 * Covered:
 *  - before the thread drives a seat, no seat option is shown;
 *  - once it drives one that serves `options`, its settings are sent as `config_option_update`
 *    after the launch options, each under a `seat.` id;
 *  - a select with `pending` shows the pending value, says it applies from the next turn and which
 *    value this turn runs; a locked select offers only its current choice and gives the reason; an
 *    unsettled write is said in the description;
 *  - a boolean is offered only to a client that advertised `session.configOptions.boolean`, and a
 *    locked boolean to none;
 *  - a seat that does not serve `options` shows none and is never asked;
 *  - `set_config_option` on a `seat.` id is sent as `set-option` with the seat's own id and the
 *    client's value (a boolean as a boolean), and the reply's options are shown;
 *  - a `set-option` refusal with outcome `not-executed` is invalid params; one with outcome `unknown`
 *    is an internal error that says the change may have applied;
 *  - a seat that shows `setOption` false is refused without a call;
 *  - a change at the seat's terminal moves `options.seq`, the bridge reads again and sends the new
 *    value; a read older than one taken is not shown;
 *  - a `seat.` id on a thread with no seat is invalid params.
 *
 * Run: pnpm smoke:acp-seat-options
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, methods, PROTOCOL_VERSION, type ClientCapabilities, type SessionConfigOption, type SessionNotification } from "@agentclientprotocol/sdk";
import type { PresenceAgentEndpoint } from "@cotal-ai/core";
import { AgentCallFailed, type AgentCatalog, type Mesh, type SeatFrame, type SeatRef, type SpawnRequest } from "@cotal-ai/workspace/owner-session";
import { cotalAgent, type HiddenSessions, type ThreadLink, type ThreadLinks } from "../src/agent.js";
import type { SeatOption } from "../src/seat-options.js";

let pass = 0, fail = 0;
const check = (n: string, c: boolean, x?: unknown): void => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ FAIL: ${n}`, x ?? ""); } };
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 3000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await tick(20)) if (read()) return true;
  return read();
};
const dir = mkdtempSync(join(tmpdir(), "acp-seat-options-"));

const CATALOGS: AgentCatalog[] = [{ agent: "codex", available: true, eventPlane: true, models: [{ id: "gpt", variants: [] }] }];

/** Codex's options as #11465 serves them: the collaboration mode with a pending value, approvals locked. */
const MODE: SeatOption = {
  id: "collaboration-mode", name: "Collaboration mode", description: "How Codex works with you, from the next turn.", category: "mode",
  type: "select", applies: "next-turn", value: "default", choices: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }],
};
const APPROVALS: SeatOption = {
  id: "approval-policy", name: "Approvals", category: "mode", type: "select", applies: "next-turn", value: "never",
  choices: [{ value: "never", name: "Never ask" }, { value: "on-request", name: "When the model asks" }], locked: "needs fixedOptions (O3)",
};
const FAST: SeatOption = { id: "fast", name: "Fast mode", type: "boolean", applies: "now", value: false };
const SECRET: SeatOption = { id: "yolo", name: "Skip approvals", type: "boolean", applies: "now", value: false, locked: "the launch fixed it" };

/** A space held in memory with one seat the first prompt spawns. */
class FakeMesh implements Partial<Mesh> {
  readonly space = "fake";
  readonly defaultAgent = "codex";
  calls: { command: string; args: Record<string, unknown> }[] = [];
  serving: PresenceAgentEndpoint = { interrupt: true, turn: true, images: false, usage: false, setModel: false, options: true, setOption: true };
  counter: { runtime: string; seq: number } | undefined = { runtime: "rt", seq: 0 };
  options: SeatOption[] = [MODE, APPROVALS, FAST, SECRET];
  /** What `set-option` does. A throw is its refusal. */
  onSet: (args: Record<string, unknown>) => SeatOption[] = (args) => {
    this.options = this.options.map((o) => (o.id === args.id ? ({ ...o, ...(o.applies === "next-turn" ? { pending: args.value } : { value: args.value }) } as SeatOption) : o));
    return this.options;
  };
  /** A read that answers with this seq instead of the counter's, as an old read that lands late. */
  staleSeq: number | undefined;
  private listeners: ((f: SeatFrame) => void)[] = [];
  async catalogs() { return CATALOGS; }
  async managers() { return [{ instanceId: "m1", host: "here", local: true, live: true }]; }
  async manager(instanceId: string) { return { instanceId, local: true }; }
  async startManager() { return ""; }
  machineUnreadable() { return undefined; }
  async personas() { return [{ name: "default" }]; }
  async spawn(req: SpawnRequest): Promise<SeatRef> {
    const seat: SeatRef = { name: req.name, owner: "local", actor: `actor-${req.name}`, lifecycleUid: `life-${req.name}`, managerInstanceId: "m1" };
    setTimeout(() => {
      let seq = 0;
      for (const events of [[{ type: "RUN_STARTED", runId: "r1" }], [{ type: "RUN_FINISHED", runId: "r1" }]])
        for (const l of this.listeners) l({ plane: "events", owner: seat.owner, actor: seat.actor, threadId: "t", runId: "r1", epoch: "e", seq: ++seq, events, ts: Date.now() });
    }, 10);
    return seat;
  }
  async seats() { return { rows: [], silent: [], removable: [] }; }
  async despawn() {}
  async interrupt() {}
  async agentCall(_seat: SeatRef, command: string, args: Record<string, unknown>) {
    this.calls.push({ command, args });
    const at = { runtime: { id: this.counter?.runtime ?? "rt", startedAt: 1 }, seq: this.counter?.seq ?? 0 };
    switch (command) {
      case "options": return { supported: true, ...at, ...(this.staleSeq !== undefined ? { seq: this.staleSeq } : {}), options: this.options };
      case "set-option": { const options = this.onSet(args); if (this.counter) this.counter.seq++; return { ...at, seq: this.counter?.seq ?? 0, written: args.id, options }; }
      case "commands": return { supported: false };
      case "usage": return { supported: false };
      case "prompts": return { runtime: at.runtime, seq: 0, open: [], closed: [] };
    }
    throw new AgentCallFailed(`unexpected ${command}`, "unimplemented");
  }
  promptCounter() { return { runtime: "rt", open: 0, seq: 0 }; }
  optionsCounter() { return this.counter; }
  served() { return this.serving; }
  async rename(_s: SeatRef, name: string) { return name; }
  async relabel(_s: SeatRef, label: string) { return label; }
  spawnNameError() { return undefined; }
  async input() {}
  followFrames(on: (f: SeatFrame) => void) { this.listeners.push(on); return () => (this.listeners = this.listeners.filter((l) => l !== on)); }
  async frameHistory() { return { frames: [] }; }
  presence() { return { status: "idle" as const }; }
  shownName() { return undefined; }
  followRoster() { return () => {}; }
  condition() { return undefined; }
  async roster() { return []; }
  async channels() { return []; }
  async close() {}
}

class MemoryLinks implements ThreadLinks {
  read() { return [] as ThreadLink[]; }
  add() {}
}
class MemoryHidden implements HiddenSessions {
  read() { return new Set<string>(); }
  add() {}
}

function connect(space: FakeMesh, capabilities: ClientCapabilities) {
  const updates: SessionNotification[] = [];
  const logs: string[] = [];
  let n = 0;
  const app = cotalAgent({ mesh: async () => space as unknown as Mesh, hidden: new MemoryHidden(), links: new MemoryLinks(), log: (l) => void logs.push(l), version: "0.0.0-smoke", newName: () => `s${++n}`, waits: { startMs: 300, settleMs: 100 }, canSignIn: async () => true });
  const conn = client({ name: "smoke" }).onNotification(methods.client.session.update, ({ params }) => void updates.push(params)).connect(app);
  const init = conn.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: capabilities });
  return { agent: conn.agent, conn, updates, init, logs };
}
type Conn = ReturnType<typeof connect>;
const errorOf = async (p: Promise<unknown>): Promise<{ code?: number; message?: string } | undefined> => {
  try { await p; return undefined; } catch (e) { return e as { code?: number; message?: string }; }
};
/** The config options the last `config_option_update` for `sessionId` carried. */
const lastOptions = (c: Conn, sessionId: string): SessionConfigOption[] | undefined =>
  (c.updates.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "config_option_update").at(-1)?.update as { configOptions?: SessionConfigOption[] } | undefined)?.configOptions;
const seatOnes = (list: readonly SessionConfigOption[] | undefined) => (list ?? []).filter((o) => o.id.startsWith("seat."));
const byId = (list: readonly SessionConfigOption[] | undefined, id: string) => (list ?? []).find((o) => o.id === id) as (SessionConfigOption & { currentValue?: unknown; options?: { value: string }[]; description?: string }) | undefined;

/** A session that drives a running seat, opened by its first prompt. */
async function running(space: FakeMesh, capabilities: ClientCapabilities): Promise<{ c: Conn; sessionId: string; fresh: readonly SessionConfigOption[] }> {
  const c = connect(space, capabilities);
  await c.init;
  const s = await c.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [] });
  await c.agent.request(methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text: "go" }] });
  return { c, sessionId: s.sessionId, fresh: s.configOptions ?? [] };
}

try {
  console.log("\nthe seat's settings, projected");
  {
    const space = new FakeMesh();
    const { c, sessionId, fresh } = await running(space, {});
    check("before the thread drives a seat, no seat option is shown", seatOnes(fresh).length === 0, fresh.map((o) => o.id));
    const shown = await until(() => seatOnes(lastOptions(c, sessionId)).length > 0);
    const list = lastOptions(c, sessionId);
    check("once it drives a seat that serves options, they follow the launch options under seat. ids",
      shown && list?.[0]?.id === "model" && JSON.stringify(seatOnes(list).map((o) => o.id)) === JSON.stringify(["seat.collaboration-mode", "seat.approval-policy"]), list?.map((o) => o.id));
    const mode = byId(list, "seat.collaboration-mode");
    check("a select keeps its choices and its value, and says it applies from the next turn",
      mode?.type === "select" && mode.currentValue === "default" && mode.options?.length === 2 && String(mode.description).includes("Applies from the next turn"), mode);
    const locked = byId(list, "seat.approval-policy");
    check("a locked select offers only its current choice and gives the seat's reason",
      locked?.currentValue === "never" && locked.options?.length === 1 && locked.options[0]!.value === "never" && String(locked.description).includes("Locked: needs fixedOptions (O3)"), locked);
    check("a client that did not advertise booleans is offered no boolean", byId(list, "seat.fast") === undefined && byId(list, "seat.yolo") === undefined);

    console.log("\nset_config_option on a seat option");
    const before = space.calls.length;
    const set = await c.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "seat.collaboration-mode", value: "plan" });
    const sent = space.calls.slice(before).find((x) => x.command === "set-option");
    check("it is sent as set-option with the seat's own id and the value", JSON.stringify(sent?.args) === '{"id":"collaboration-mode","value":"plan"}', space.calls.slice(before));
    const after = byId(set.configOptions ?? undefined, "seat.collaboration-mode");
    check("the reply's options are shown: a pending value is the current one, with what this turn runs",
      after?.currentValue === "plan" && String(after.description).includes("this turn runs default"), after);
    const n = space.calls.length;
    await tick(400);
    check("the counter that write moved is not read again", space.calls.slice(n).filter((x) => x.command === "options").length === 0, space.calls.slice(n));

    space.onSet = () => { throw new AgentCallFailed("Codex refused the mode: busy", "failed-precondition", undefined, "not-executed"); };
    const refused = await errorOf(c.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "seat.collaboration-mode", value: "default" }));
    check("a refusal with outcome not-executed is invalid params with the seat's reason", refused?.code === -32602 && String(refused.message).includes("did not change collaboration-mode") && String(refused.message).includes("busy"), refused);
    space.onSet = () => { throw new AgentCallFailed("the harness did not answer in time", "internal", undefined, "unknown"); };
    const unknown = await errorOf(c.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "seat.collaboration-mode", value: "default" }));
    check("one with outcome unknown is an internal error that says it may have applied", unknown?.code === -32603 && String(unknown.message).includes("may or may not have changed"), unknown);

    space.serving = { ...space.serving, setOption: false };
    const calls = space.calls.length;
    const off = await errorOf(c.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "seat.collaboration-mode", value: "default" }));
    check("a seat that shows setOption false is refused, and nothing is called", off?.code === -32602 && space.calls.length === calls, off);
    space.serving = { ...space.serving, setOption: true };

    console.log("\na change at the seat's terminal");
    space.onSet = () => space.options;
    space.options = space.options.map((o) => (o.id === "collaboration-mode" ? { ...o, value: "plan", pending: undefined } as SeatOption : o));
    const updatesBefore = c.updates.length;
    space.counter = { runtime: "rt", seq: space.counter!.seq + 1 };
    const newer = () => c.updates.slice(updatesBefore).filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "config_option_update");
    const moved = await until(() => newer().length > 0);
    const terminal = byId(lastOptions(c, sessionId), "seat.collaboration-mode");
    check("the counter moves, the bridge reads again and sends the new value", moved && terminal?.currentValue === "plan" && !String(terminal.description).includes("this turn runs"), terminal);
    const sentBefore = c.updates.length;
    space.staleSeq = 0;
    space.options = space.options.map((o) => (o.id === "collaboration-mode" ? { ...o, value: "default" } as SeatOption : o));
    space.counter = { runtime: "rt", seq: space.counter!.seq + 1 };
    await tick(400);
    check("a read whose own seq is older than one taken is not shown",
      c.updates.slice(sentBefore).filter((u) => u.update.sessionUpdate === "config_option_update").length === 0, c.updates.slice(sentBefore).map((u) => u.update.sessionUpdate));
    c.conn.close();
  }

  console.log("\nbooleans, and seats without options");
  {
    const space = new FakeMesh();
    space.options = [{ ...MODE, unsettled: "plan" }, FAST, SECRET];
    const { c, sessionId } = await running(space, { session: { configOptions: { boolean: {} } } });
    await until(() => seatOnes(lastOptions(c, sessionId)).length > 0);
    const list = lastOptions(c, sessionId);
    const fast = byId(list, "seat.fast");
    check("a client that advertised booleans is offered an open boolean", fast?.type === "boolean" && fast.currentValue === false, fast);
    check("...and no locked boolean", byId(list, "seat.yolo") === undefined, list?.map((o) => o.id));
    check("an unsettled write is said in the description", String(byId(list, "seat.collaboration-mode")?.description).includes("change to plan is not confirmed yet"), byId(list, "seat.collaboration-mode"));
    const before = space.calls.length;
    await c.agent.request(methods.agent.session.setConfigOption, { sessionId, configId: "seat.fast", type: "boolean", value: true });
    const sent = space.calls.slice(before).find((x) => x.command === "set-option");
    check("a boolean is sent as a boolean", sent?.args.value === true && sent.args.id === "fast", sent);
    c.conn.close();
  }
  {
    const space = new FakeMesh();
    space.serving = { ...space.serving, options: false, setOption: false };
    space.counter = undefined;
    const { c, sessionId } = await running(space, {});
    await tick(500);
    check("a seat that does not serve options shows none and is never asked",
      seatOnes(lastOptions(c, sessionId)).length === 0 && !space.calls.some((x) => x.command === "options"), space.calls.map((x) => x.command));
    const fresh = await c.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [] });
    const none = await errorOf(c.agent.request(methods.agent.session.setConfigOption, { sessionId: fresh.sessionId, configId: "seat.fast", value: "x" }));
    check("a seat. id on a thread with no seat is invalid params", none?.code === -32602 && String(none.message).includes("drives no agent"), none);
    c.conn.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nCOTAL_SMOKE_SENTINEL cells=${pass + fail} passed=${pass} failed=${fail}`);
process.exit(fail === 0 ? 0 : 1);
