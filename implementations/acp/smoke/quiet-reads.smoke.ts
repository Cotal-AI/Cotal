/**
 * What a thread does with the two quiet reads of a seat's read-back copy when the seat has not shown its
 * `agent` endpoint yet, over the ACP SDK's own client and a fake space, with no broker and no manager.
 *
 * A seat can show its endpoint a moment after it started, so for that moment `served(seat)` is
 * undefined, as it is for a seat that never shows one. The owner's words in a loaded thread (`sent`,
 * then `sent-item`) are read in that moment and come back empty. The load waits for the card only on
 * evidence that one is coming: the seat is live in the roster, not asleep, and its process started less
 * than 20 seconds ago by the start time its presence carries. A seat that is offline or asleep, one that
 * started longer ago, one whose start time is in the future or missing, and a seat that shows a card
 * that keeps no read-back copy are read at once, as they were. A command's answer is never waited for:
 * the command was accepted by a served endpoint, so its card is there or never will be.
 *
 * The one cell for a seat that started a second ago and never shows a card waits out the bound.
 *
 * Run: pnpm smoke:acp-quiet-reads
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, methods, PROTOCOL_VERSION, type SessionNotification } from "@agentclientprotocol/sdk";
import type { PresenceAgentEndpoint, SentItem } from "@cotal-ai/core";
import { AgentCallFailed, type AgentCatalog, type Mesh, type SeatFrame, type SeatRef, type SeatRow, type SpawnRequest } from "@cotal-ai/workspace/owner-session";
import { cotalAgent, type HiddenSessions, type ThreadLink, type ThreadLinks } from "../src/agent.js";

let pass = 0, fail = 0;
const check = (n: string, c: boolean, x?: unknown): void => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ FAIL: ${n}`, x ?? ""); } };
const tick = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "acp-quiet-reads-"));

const CATALOGS: AgentCatalog[] = [{ agent: "jcode", available: true, eventPlane: true, models: [{ id: "gpt", variants: [] }] }];
const SEAT: SeatRow = { name: "cody", owner: "local", actor: "actor-cody", lifecycleUid: "life-cody", agent: "jcode", status: "idle", managerInstanceId: "m1" };
const SHOWN: PresenceAgentEndpoint = { interrupt: true, turn: true, images: false, usage: false, sent: true };
const WORDS = "THE-OWNERS-FIRST-WORDS";
const ANSWER = "Compaction scheduled: 42 messages will be summarized.";
/** How long a read for a seat that never shows a card must have waited: well under the 20 s the other waits use. */
const WAITED_MS = 10_000;

const frame = (seq: number, runId: string, events: { type: string; [k: string]: unknown }[]): SeatFrame =>
  ({ plane: "events", owner: SEAT.owner, actor: SEAT.actor, threadId: "t1", runId, epoch: "e", seq, events, ts: seq });
const HISTORY: SeatFrame[] = [
  frame(1, "r1", [{ type: "RUN_STARTED", runId: "r1", threadId: "t1" }]),
  frame(2, "r1", [{ type: "TEXT_MESSAGE_START", messageId: "m1", role: "assistant" }, { type: "TEXT_MESSAGE_CONTENT", messageId: "m1", delta: "AN-ANSWER" }, { type: "TEXT_MESSAGE_END", messageId: "m1" }]),
  frame(3, "r1", [{ type: "RUN_FINISHED", runId: "r1", threadId: "t1" }]),
];
const ITEMS: SentItem[] = [{ id: "t1", n: 1, kind: "turn", status: "started", at: "2026-11-30T10:00:01.000Z", preview: WORDS, run: { threadId: "t1", runId: "r1" } }];

/** A space held in memory: a seat to load, and a seat a first prompt spawns, whose card is whatever `serving` says. */
class FakeMesh implements Partial<Mesh> {
  readonly space = "fake";
  readonly defaultAgent = "jcode";
  calls: { command: string; args: Record<string, unknown> }[] = [];
  serving: PresenceAgentEndpoint | undefined = SHOWN;
  /** What the roster says of the seat: joined and working, asleep, or not there (offline or never joined). */
  live: "idle" | "asleep" | "offline" = "idle";
  /** When the seat's process started, as its presence says. Undefined: the presence carries no runtime. */
  startedAt: number | undefined;
  private n = 0;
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
  async seats() { return { rows: [SEAT], silent: [], removable: [] }; }
  async despawn() {}
  async interrupt() {}
  async agentCall(_seat: SeatRef, command: string, args: Record<string, unknown>) {
    this.calls.push({ command, args });
    const runtime = { id: "rt", startedAt: 1 };
    switch (command) {
      case "sent": return { runtime, seq: 7, accepted: 1, dropped: 0, items: ITEMS };
      case "sent-item": return args.id === "t1"
        ? { runtime, seq: 7, id: "t1", state: { kind: "started" }, text: WORDS }
        : { runtime, seq: 7, id: args.id, state: { kind: "started" }, output: ANSWER };
      case "commands": return { supported: true, commands: [{ name: "compact", target: "command", description: "Compact the conversation." }] };
      case "command": return { id: `cmd${++this.n}` };
      case "command-state": return { state: { kind: "started" } };
      case "usage": return { supported: false };
      case "prompts": return { runtime, seq: 0, open: [], closed: [] };
    }
    throw new AgentCallFailed(`unexpected ${command}`, "unimplemented");
  }
  promptCounter() { return { runtime: "rt", open: 0, seq: 0 }; }
  served() { return this.serving; }
  async rename(_s: SeatRef, name: string) { return name; }
  async relabel(_s: SeatRef, label: string) { return label; }
  spawnNameError() { return undefined; }
  async input() {}
  followFrames(on: (f: SeatFrame) => void) { this.listeners.push(on); return () => (this.listeners = this.listeners.filter((l) => l !== on)); }
  async frameHistory() { return { frames: HISTORY }; }
  presence() {
    if (this.live === "offline") return undefined;
    return { status: this.live, ...(this.startedAt !== undefined ? { runtime: { id: "rt", startedAt: this.startedAt, source: "endpoint-process" as const } } : {}) };
  }
  shownName() { return undefined; }
  followRoster() { return () => {}; }
  condition() { return undefined; }
  async roster() { return []; }
  async channels() { return []; }
  async close() {}
}
class MemoryLinks implements ThreadLinks { read() { return [] as ThreadLink[]; } add() {} }
class MemoryHidden implements HiddenSessions { read() { return new Set<string>(); } add() {} }

function connect(space: FakeMesh) {
  const updates: SessionNotification[] = [];
  let n = 0;
  const app = cotalAgent({ mesh: async () => space as unknown as Mesh, hidden: new MemoryHidden(), links: new MemoryLinks(), log: () => {}, version: "0.0.0-smoke", newName: () => `s${++n}`, waits: { startMs: 300, settleMs: 100 }, canSignIn: async () => true });
  const conn = client({ name: "smoke" }).onNotification(methods.client.session.update, ({ params }) => void updates.push(params)).connect(app);
  return { conn, updates, init: conn.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }) };
}
const said = (updates: SessionNotification[], from: number, kind: "user_message_chunk" | "agent_message_chunk"): string =>
  updates.slice(from).filter((u) => u.update.sessionUpdate === kind).map((u) => (u.update as { content: { text: string } }).content.text).join("");
const callsOf = (space: FakeMesh, command: string) => space.calls.filter((x) => x.command === command);

/** Load the thread of the seat the space already has. */
async function loaded(space: FakeMesh) {
  const c = connect(space);
  await c.init;
  const start = Date.now();
  await c.conn.agent.request(methods.agent.session.load, { sessionId: "cody", cwd: dir, mcpServers: [] });
  return { c, ms: Date.now() - start, owners: said(c.updates, 0, "user_message_chunk") };
}

/** A thread that runs a seat command, and what that command said. The card is read when `say` runs. */
async function running(space: FakeMesh) {
  const c = connect(space);
  await c.init;
  const s = await c.conn.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [] });
  await c.conn.agent.request(methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text: "go" }] });
  await tick(100);
  const say = async (text: string) => {
    const from = c.updates.length;
    const start = Date.now();
    const r = await c.conn.agent.request(methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text }] });
    return { stop: r.stopReason, said: said(c.updates, from, "agent_message_chunk"), ms: Date.now() - start };
  };
  return { c, say };
}

try {
  console.log("\nthe owner's words in a loaded thread, with the card shown a moment late");
  {
    const space = new FakeMesh();
    space.serving = undefined;
    space.startedAt = Date.now() - 1_000;
    setTimeout(() => { space.serving = SHOWN; }, 400);
    const { c, owners } = await loaded(space);
    check("a loaded thread of a seat that started a second ago waits for the card and then replays the owner's words", owners.includes(WORDS) && callsOf(space, "sent").length === 1, { owners, sent: callsOf(space, "sent").length });
    c.conn.close();
  }

  console.log("\na seat that started a second ago and never shows a card");
  {
    const space = new FakeMesh();
    space.serving = undefined;
    space.startedAt = Date.now() - 1_000;
    const load = await loaded(space);
    check("a loaded thread of a seat that started a second ago and never shows a card replays no owner words, only after it waited, and asks for no sent list", load.owners === "" && load.ms >= WAITED_MS && callsOf(space, "sent").length === 0, { owners: load.owners, ms: load.ms });
    load.c.conn.close();
  }

  console.log("\na seat that is live, has no card, and gives no evidence that one is coming");
  {
    const old = new FakeMesh();
    old.serving = undefined;
    old.startedAt = Date.now() - 60_000;
    const a = await loaded(old);
    check("a loaded thread of a seat that started a minute ago and shows no card is read at once, with no owner words and no sent list", a.owners === "" && a.ms < 5_000 && callsOf(old, "sent").length === 0, { owners: a.owners, ms: a.ms });
    a.c.conn.close();
    const future = new FakeMesh();
    future.serving = undefined;
    future.startedAt = Date.now() + 60_000;
    const b = await loaded(future);
    check("a loaded thread of a seat whose start time is in the future is read at once, so a wrong clock cannot make it wait", b.owners === "" && b.ms < 5_000 && callsOf(future, "sent").length === 0, { owners: b.owners, ms: b.ms });
    b.c.conn.close();
    const unknown = new FakeMesh();
    unknown.serving = undefined;
    const c = await loaded(unknown);
    check("a loaded thread of a seat whose presence carries no start time is read at once", c.owners === "" && c.ms < 5_000 && callsOf(unknown, "sent").length === 0, { owners: c.owners, ms: c.ms });
    c.c.conn.close();
  }

  console.log("\na command's answer is never waited for");
  {
    const space = new FakeMesh();
    const { c, say } = await running(space);
    space.serving = undefined;
    space.startedAt = Date.now() - 1_000;
    const compact = await say("/compact");
    check("a command's answer for a seat that started a second ago and shows no card is read at once, and nothing is said or asked", compact.stop === "end_turn" && !compact.said.includes(ANSWER) && compact.ms < 5_000 && callsOf(space, "sent-item").length === 0, compact);
    c.conn.close();
  }

  console.log("\nthe controls");
  {
    const space = new FakeMesh();
    const { c, ms, owners } = await loaded(space);
    check("a card shown from the start is read at once: the owner's words are replayed with no wait", owners.includes(WORDS) && ms < 5_000, { owners, ms });
    c.conn.close();
    const ask = new FakeMesh();
    const { c: c2, say } = await running(ask);
    const compact = await say("/compact");
    check("a card shown from the start gives the command's answer at once", compact.said.includes(ANSWER) && compact.ms < 5_000, compact);
    c2.conn.close();
    const off = new FakeMesh();
    off.serving = { ...SHOWN, sent: false };
    const { c: c3, ms: offMs, owners: offOwners } = await loaded(off);
    check("a card that says sent false is not waited for and no sent list is asked", offOwners === "" && offMs < 5_000 && callsOf(off, "sent").length === 0, { offOwners, offMs });
    c3.conn.close();
    const gone = new FakeMesh();
    gone.serving = undefined;
    gone.live = "offline";
    const { c: c4, ms: goneMs, owners: goneOwners } = await loaded(gone);
    check("a loaded seat that is offline has no card and is read with no wait: no owner words and no sent list, as before", goneOwners === "" && goneMs < 5_000 && callsOf(gone, "sent").length === 0, { goneOwners, goneMs });
    c4.conn.close();
    const asleep = new FakeMesh();
    asleep.serving = undefined;
    asleep.live = "asleep";
    const { c: c5, ms: asleepMs, owners: asleepOwners } = await loaded(asleep);
    check("a loaded seat that is asleep has no card and is read with no wait: no owner words and no sent list, as before", asleepOwners === "" && asleepMs < 5_000 && callsOf(asleep, "sent").length === 0, { asleepOwners, asleepMs });
    c5.conn.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nCOTAL_SMOKE_SENTINEL cells=${pass + fail} passed=${pass} failed=${fail}`);
process.exit(fail === 0 ? 0 : 1);
