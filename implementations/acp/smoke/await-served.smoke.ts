/**
 * What a thread does when its seat has not shown its `agent` endpoint yet, over the ACP SDK's own client
 * and a fake space, with no broker and no manager.
 *
 * A seat can serve its endpoint a moment after it started, so for that moment `served(seat)` is undefined,
 * as it is for a seat that never serves it. The two choices a person makes on a running thread that end in
 * a refusal, a model switch and a seat setting, wait for the seat's card for a bounded time before they
 * read it, and then act on what it says: the switch reaches `set-model`, the setting reaches `set-option`.
 * A seat that never shows a card is refused, once the wait has passed, with a sentence that says it is
 * still starting and to try again in a moment, for a switch and for a setting each. A card that is shown
 * keeps the sentences it had.
 * Controls: a seat whose card is shown from the start is switched at once, and a card that is shown and
 * says `setModel` false reaches the seat and is refused with its cause at once, one with no `setModel`
 * flag is refused at once with nothing called, and so is one that says `setOption` false.
 *
 * The cells for a seat that never shows a card wait out the whole bound and run side by side.
 *
 * Run: pnpm smoke:acp-await-served
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, methods, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import type { PresenceAgentEndpoint } from "@cotal-ai/core";
import { AgentCallFailed, type AgentCatalog, type Mesh, type SeatFrame, type SeatRef, type SpawnRequest } from "@cotal-ai/workspace/owner-session";
import { cotalAgent, type HiddenSessions, type ThreadLink, type ThreadLinks } from "../src/agent.js";
import type { SeatOption } from "../src/seat-options.js";

let pass = 0, fail = 0;
const check = (n: string, c: boolean, x?: unknown): void => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ FAIL: ${n}`, x ?? ""); } };
const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "acp-await-served-"));

const CATALOGS: AgentCatalog[] = [{ agent: "codex", available: true, eventPlane: true, models: [{ id: "gpt", variants: [] }, { id: "mini", variants: [] }] }];
const MODE: SeatOption = {
  id: "collaboration-mode", name: "Collaboration mode", category: "mode", type: "select", applies: "next-turn", value: "default",
  choices: [{ value: "default", name: "Default" }, { value: "plan", name: "Plan" }],
};
const SHOWN: PresenceAgentEndpoint = { interrupt: true, turn: true, images: false, usage: false, setModel: true, options: true, setOption: true };

/** A space held in memory with one seat the first prompt spawns, whose card is whatever `serving` says. */
class FakeMesh implements Partial<Mesh> {
  readonly space = "fake";
  readonly defaultAgent = "codex";
  calls: { command: string; args: Record<string, unknown> }[] = [];
  serving: PresenceAgentEndpoint | undefined = SHOWN;
  /** The roster no longer shows the seat, as when it went offline. */
  gone = false;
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
    switch (command) {
      case "set-model":
        if (this.serving?.setModel === false) throw new AgentCallFailed(CANNOT, "unimplemented");
        return { model: args.model };
      case "set-option": return { runtime: { id: "rt", startedAt: 1 }, seq: 1, written: args.id, options: [{ ...MODE, pending: args.value }] };
      case "options": return { supported: false };
      case "commands": return { supported: false };
      case "usage": return { supported: false };
      case "prompts": return { runtime: { id: "rt", startedAt: 1 }, seq: 0, open: [], closed: [] };
    }
    throw new Error(`unexpected ${command}`);
  }
  promptCounter() { return { runtime: "rt", open: 0, seq: 0 }; }
  optionsCounter() { return undefined; }
  served() { return this.serving; }
  async rename(_s: SeatRef, name: string) { return name; }
  async relabel(_s: SeatRef, label: string) { return label; }
  spawnNameError() { return undefined; }
  async input() {}
  followFrames(on: (f: SeatFrame) => void) { this.listeners.push(on); return () => (this.listeners = this.listeners.filter((l) => l !== on)); }
  async frameHistory() { return { frames: [] }; }
  presence() { return this.gone ? undefined : { status: "idle" as const }; }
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

/** A thread that drives a running seat, opened by its first prompt. */
async function running(space: FakeMesh) {
  let n = 0;
  const app = cotalAgent({ mesh: async () => space as unknown as Mesh, hidden: new MemoryHidden(), links: new MemoryLinks(), log: () => {}, version: "0.0.0-smoke", newName: () => `s${++n}`, waits: { startMs: 300, settleMs: 100 }, canSignIn: async () => true });
  const conn = client({ name: "smoke" }).connect(app);
  await conn.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  const s = await conn.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [] });
  await conn.agent.request(methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text: "go" }] });
  const set = (configId: string, value: string) => conn.agent.request(methods.agent.session.setConfigOption, { sessionId: s.sessionId, configId, value });
  return { conn, set };
}

type Outcome = { ok: true; ms: number } | { ok: false; code?: number; message: string; ms: number };
/** Run `p`, and say how it ended and how long it took. A call that never ends is cut at `capMs`. */
async function outcome(p: Promise<unknown>, capMs = 45_000): Promise<Outcome> {
  const start = Date.now();
  const cut = tick(capMs).then(() => ({ ok: false as const, message: "no answer", ms: capMs }));
  const done = p.then(() => ({ ok: true as const, ms: Date.now() - start }), (e: { code?: number; message?: string }) => ({ ok: false as const, code: e.code, message: String(e.message), ms: Date.now() - start }));
  return Promise.race([done, cut]);
}
const callsOf = (space: FakeMesh, command: string) => space.calls.filter((x) => x.command === command);
const TODAY = "whose connector cannot switch the model of a running agent";
const STARTING_MODEL = "is still starting, so its model cannot be switched yet. Try again in a moment.";
const STARTING_SETTING = "is still starting, so this setting cannot be changed yet. Try again in a moment.";
const CANNOT = "this agent's connector cannot switch its model now: the command mod is not running in this Claude Code session";
/** How long a refusal for a seat that never shows a card must have waited: well under the 20 s the spawn path waits for a turn. */
const WAITED_MS = 10_000;

try {
  console.log("\na seat whose card is shown a moment after it started");
  {
    const space = new FakeMesh();
    const { conn, set } = await running(space);
    space.serving = undefined;
    setTimeout(() => { space.serving = SHOWN; }, 400);
    const switched = await outcome(set("model", "codex/mini"));
    check("a model switch waits for the card and then reaches set-model once, with the chosen model", switched.ok && switched.ms >= 300 && callsOf(space, "set-model").length === 1 && callsOf(space, "set-model")[0]!.args.model === "mini", { switched, calls: callsOf(space, "set-model") });
    conn.close();
  }
  {
    const space = new FakeMesh();
    const { conn, set } = await running(space);
    space.serving = undefined;
    setTimeout(() => { space.serving = SHOWN; }, 400);
    const written = await outcome(set("seat.collaboration-mode", "plan"));
    check("a seat setting waits for the card and then reaches set-option once, with the seat's own id and the value", written.ok && written.ms >= 300 && callsOf(space, "set-option").length === 1 && JSON.stringify(callsOf(space, "set-option")[0]!.args) === '{"id":"collaboration-mode","value":"plan"}', { written, calls: callsOf(space, "set-option") });
    conn.close();
  }

  console.log("\na seat that never shows a card, side by side");
  {
    const modelSpace = new FakeMesh();
    const optionSpace = new FakeMesh();
    const [a, b] = await Promise.all([running(modelSpace), running(optionSpace)]);
    modelSpace.serving = undefined;
    optionSpace.serving = undefined;
    const [model, option] = await Promise.all([outcome(a.set("model", "codex/mini")), outcome(b.set("seat.collaboration-mode", "plan"))]);
    check("a model switch is refused, only after it waited, with the sentence for a seat that is still starting, and set-model is never called", !model.ok && model.ms >= WAITED_MS && model.code === -32602 && model.message.includes(STARTING_MODEL) && !model.message.includes("/despawn") && callsOf(modelSpace, "set-model").length === 0, { model, calls: callsOf(modelSpace, "set-model") });
    check("a seat setting is refused, only after it waited, with the sentence for a seat that is still starting, and set-option is never called", !option.ok && option.ms >= WAITED_MS && option.code === -32602 && option.message.includes(STARTING_SETTING) && callsOf(optionSpace, "set-option").length === 0, { option, calls: callsOf(optionSpace, "set-option") });
    a.conn.close();
    b.conn.close();
  }

  console.log("\na seat the roster no longer shows");
  {
    const space = new FakeMesh();
    const { conn, set } = await running(space);
    space.serving = undefined;
    space.gone = true;
    const switched = await outcome(set("model", "codex/mini"));
    check("a model switch on a seat that is offline is refused at once, with nothing called", !switched.ok && switched.code === -32602 && switched.ms < 5_000 && callsOf(space, "set-model").length === 0, { switched });
    conn.close();
  }

  console.log("\nthe controls");
  {
    const space = new FakeMesh();
    const { conn, set } = await running(space);
    const switched = await outcome(set("model", "codex/mini"));
    check("a seat whose card is shown from the start is switched at once", switched.ok && switched.ms < 2_000 && callsOf(space, "set-model").length === 1, { switched });
    space.serving = { ...SHOWN, setModel: false, setOption: false };
    const cannot = await outcome(set("model", "codex/gpt"));
    check("a card that says setModel false reaches the seat, which refuses with its own cause, at once and not after a wait", !cannot.ok && cannot.code === -32602 && cannot.ms < 2_000 && cannot.message.includes("the command mod is not running") && callsOf(space, "set-model").length === 2, { cannot, calls: callsOf(space, "set-model").length });
    const older: PresenceAgentEndpoint = { ...SHOWN };
    delete older.setModel;
    space.serving = older;
    const predates = await outcome(set("model", "codex/gpt"));
    check("a card that is shown with no setModel flag is refused at once with the sentence it had before, and nothing is called", !predates.ok && predates.ms < 2_000 && predates.message.includes(TODAY) && callsOf(space, "set-model").length === 2, { predates });
    space.serving = { ...SHOWN, setOption: false };
    const off = await outcome(set("seat.collaboration-mode", "plan"));
    check("a card that says setOption false is refused at once with nothing called", !off.ok && off.code === -32602 && off.ms < 2_000 && callsOf(space, "set-option").length === 0, { off });
    conn.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nCOTAL_SMOKE_SENTINEL cells=${pass + fail} passed=${pass} failed=${fail}`);
process.exit(fail === 0 ? 0 : 1);
