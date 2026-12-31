/**
 * A running seat's session operations in an ACP thread (plan 5.4): commands the seat lists, such as
 * Jcode's `compact`, `rewind` and `rename`, and what each answered, read where the seat keeps it for
 * its owner, `sent-item` (SPEC 13.22). Driven by the ACP SDK's own client over an in-process connection
 * against a fake space. No broker, no manager.
 *
 * Covered:
 *  - the seat's commands are offered in the command list once it runs;
 *  - `/compact` runs through `command`, and the answer the seat keeps on `sent-item` is said in the
 *    thread before the prompt ends;
 *  - an answer the seat reports a moment after the command started is still said;
 *  - an answer the seat cut is said with how much of it is shown;
 *  - a command that answers nothing ends its prompt with nothing more said;
 *  - a skill (a turn of its own) is not asked for an answer;
 *  - a seat that keeps no read-back copy (`sent` false) is never asked `sent-item`;
 *  - a `sent-item` reply that names another id is not used.
 *
 * Run: pnpm smoke:acp-session-ops
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, methods, PROTOCOL_VERSION, type SessionNotification } from "@agentclientprotocol/sdk";
import type { PresenceAgentEndpoint, SentItemOutput } from "@cotal-ai/core";
import { AgentCallFailed, type AgentCatalog, type Mesh, type SeatFrame, type SeatRef, type SpawnRequest } from "@cotal-ai/workspace/owner-session";
import { cotalAgent, type HiddenSessions, type ThreadLink, type ThreadLinks } from "../src/agent.js";

let pass = 0, fail = 0;
const check = (n: string, c: boolean, x?: unknown): void => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ FAIL: ${n}`, x ?? ""); } };
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "acp-session-ops-"));
const CATALOGS: AgentCatalog[] = [{ agent: "jcode", available: true, eventPlane: true, models: [{ id: "m", variants: [] }] }];

/** A space held in memory with one seat the first prompt spawns, running Jcode's session operations. */
class FakeMesh implements Partial<Mesh> {
  readonly space = "fake";
  readonly defaultAgent = "jcode";
  calls: { command: string; args: Record<string, unknown> }[] = [];
  serving: PresenceAgentEndpoint = { interrupt: true, turn: true, images: false, usage: false, sent: true };
  /** What `sent-item` answers for each id, by read: each read takes the next answer, the last repeats. */
  answers = new Map<string, Partial<SentItemOutput>[]>();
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
  async seats() { return { rows: [], silent: [], removable: [] }; }
  async despawn() {}
  async interrupt() {}
  async agentCall(_seat: SeatRef, command: string, args: Record<string, unknown>) {
    this.calls.push({ command, args });
    switch (command) {
      case "commands": return { supported: true, commands: [
        { name: "compact", target: "command", description: "Compact the conversation so far to free context." },
        { name: "rewind", target: "command", description: "Keep the first N messages.", inputHint: "message number" },
        { name: "plan", target: "skill" },
      ] };
      case "command": return { id: `cmd${++this.n}` };
      case "command-state": return { state: { kind: "started" } };
      case "sent-item": {
        const id = args.id as string;
        const list = this.answers.get(id) ?? [{}];
        const next = list.length > 1 ? list.shift()! : list[0]!;
        return { runtime: { id: "rt", startedAt: 1 }, seq: 1, id, state: { kind: "started" }, ...next };
      }
      case "usage": return { supported: false };
      case "prompts": return { runtime: { id: "rt", startedAt: 1 }, seq: 0, open: [], closed: [] };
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
  async frameHistory() { return { frames: [] }; }
  presence() { return { status: "idle" as const }; }
  shownName() { return undefined; }
  followRoster() { return () => {}; }
  condition() { return undefined; }
  async roster() { return []; }
  async channels() { return []; }
  async close() {}
}
class MemoryLinks implements ThreadLinks { read() { return [] as ThreadLink[]; } add() {} }
class MemoryHidden implements HiddenSessions { read() { return new Set<string>(); } add() {} }

async function running(space: FakeMesh) {
  const updates: SessionNotification[] = [];
  let n = 0;
  const app = cotalAgent({ mesh: async () => space as unknown as Mesh, hidden: new MemoryHidden(), links: new MemoryLinks(), log: () => {}, version: "0.0.0-smoke", newName: () => `s${++n}`, waits: { startMs: 300, settleMs: 100 }, canSignIn: async () => true });
  const conn = client({ name: "smoke" }).onNotification(methods.client.session.update, ({ params }) => void updates.push(params)).connect(app);
  await conn.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
  const s = await conn.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [] });
  await conn.agent.request(methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text: "go" }] });
  await tick(100);
  /** Run `text` and resolve with the stop reason and every line the thread was told meanwhile. */
  const say = async (text: string): Promise<{ stop?: string; said: string }> => {
    const from = updates.length;
    const r = await conn.agent.request(methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text }] });
    const said = updates.slice(from).filter((u) => u.update.sessionUpdate === "agent_message_chunk").map((u) => (u.update as { content: { text: string } }).content.text).join("");
    return { stop: r.stopReason, said };
  };
  return { conn, updates, sessionId: s.sessionId, say };
}
const sentItems = (space: FakeMesh) => space.calls.filter((x) => x.command === "sent-item");

try {
  console.log("\nsession operations and their answers");
  {
    const space = new FakeMesh();
    space.answers.set("cmd1", [{ output: "Compaction scheduled: 42 messages will be summarized." }]);
    const { conn, updates, sessionId, say } = await running(space);
    const offered = updates.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "available_commands_update").at(-1)?.update as { availableCommands: { name: string }[] } | undefined;
    const names = offered?.availableCommands.map((c) => c.name) ?? [];
    check("the seat's session operations are offered in the command list", names.includes("compact") && names.includes("rewind") && names.includes("$plan"), names);
    const compact = await say("/compact");
    const sent = space.calls.filter((x) => x.command === "command").at(-1);
    check("/compact runs through command", JSON.stringify(sent?.args) === '{"target":"command","name":"compact"}', sent);
    check("the answer the seat keeps on sent-item is said in the thread before the prompt ends",
      compact.stop === "end_turn" && compact.said.includes("Compaction scheduled: 42 messages will be summarized.") && sentItems(space).some((x) => x.args.id === "cmd1"), compact);

    space.answers.set("cmd2", [{}, {}, { output: "Kept the first 3 messages." }]);
    const rewind = await say("/rewind 3");
    check("an answer the seat reports a moment after the command started is still said", rewind.said.includes("Kept the first 3 messages."), rewind);

    space.answers.set("cmd3", [{ output: "a".repeat(10), cut: { output: { of: 900_000, kept: 10 } } }]);
    const cut = await say("/compact");
    check("an answer the seat cut is said with how much is shown", cut.said.includes("aaaaaaaaaa") && cut.said.includes("answered 900000 bytes; 10 are shown"), cut);

    space.answers.set("cmd4", [{}]);
    const quiet = await say("/rewind 1");
    check("a command that answers nothing ends its prompt with nothing more said", quiet.stop === "end_turn" && quiet.said === "", quiet);

    const before = sentItems(space).length;
    await say("$plan");
    check("a skill, a turn of its own, is not asked for an answer", sentItems(space).length === before, sentItems(space).slice(before));

    space.answers.set("cmd6", [{ id: "someone-else", output: "not mine" } as Partial<SentItemOutput>]);
    const other = await say("/compact");
    check("a sent-item reply that names another id is not used", !other.said.includes("not mine"), other);
    conn.close();
  }
  {
    const space = new FakeMesh();
    space.serving = { ...space.serving, sent: false };
    const { conn, say } = await running(space);
    const r = await say("/compact");
    check("a seat that keeps no read-back copy is never asked sent-item", r.stop === "end_turn" && sentItems(space).length === 0, space.calls.map((x) => x.command));
    conn.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nCOTAL_SMOKE_SENTINEL cells=${pass + fail} passed=${pass} failed=${fail}`);
process.exit(fail === 0 ? 0 : 1);
