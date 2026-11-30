/**
 * The owner's own words in a loaded ACP thread (SPEC 13.22 `sent` and `sent-item`; plan 5.3), driven
 * by the ACP SDK's own client over an in-process connection against a fake space. No broker, no manager.
 *
 * Covered:
 *  - a turn whose item names its run is replayed as a user message just before that run, with the
 *    whole text from `sent-item`, marked as replay;
 *  - a turn with no run is not placed in the transcript; it is listed after the replay with when it
 *    was sent, under a line saying where it is cannot be shown;
 *  - a turn whose run is not in the space's history is listed the same way;
 *  - a turn the seat published on its event channel, a command, and a turn that did not start are
 *    not shown;
 *  - images are said as a count, not kept; a cut text says so;
 *  - items the seat dropped are counted;
 *  - a seat that keeps no read-back copy (`sent` false) is not asked and the replay is as before;
 *  - a `sent` reply that fails the list checks is not used;
 *  - `/open` replays the same way.
 *
 * Run: pnpm smoke:acp-load-sent
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { client, methods, PROTOCOL_VERSION, type SessionNotification } from "@agentclientprotocol/sdk";
import type { PresenceAgentEndpoint, SentItem, SentItemOutput, SentOutput } from "@cotal-ai/core";
import { AgentCallFailed, type AgentCatalog, type Mesh, type SeatFrame, type SeatRef, type SeatRow } from "@cotal-ai/workspace/owner-session";
import { cotalAgent, type HiddenSessions, type ThreadLink, type ThreadLinks } from "../src/agent.js";

let pass = 0, fail = 0;
const check = (n: string, c: boolean, x?: unknown): void => { if (c) { pass++; console.log(`  ✓ ${n}`); } else { fail++; console.log(`  ✗ FAIL: ${n}`, x ?? ""); } };
const tick = (ms = 5): Promise<void> => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), "acp-load-sent-"));
const CATALOGS: AgentCatalog[] = [{ agent: "codex", available: true, eventPlane: true, models: [{ id: "gpt", variants: [] }] }];
const SEAT: SeatRow = { name: "cody", owner: "local", actor: "actor-cody", lifecycleUid: "life-cody", agent: "codex", status: "idle", managerInstanceId: "m1" };

const frame = (seq: number, runId: string, events: { type: string; [k: string]: unknown }[]): SeatFrame =>
  ({ plane: "events", owner: SEAT.owner, actor: SEAT.actor, threadId: "t1", runId, epoch: "e", seq, events, ts: seq });
const reply = (seq: number, runId: string, text: string): SeatFrame[] => [
  frame(seq, runId, [{ type: "RUN_STARTED", runId, threadId: "t1" }]),
  frame(seq + 1, runId, [{ type: "TEXT_MESSAGE_START", messageId: `m-${runId}`, role: "assistant" }, { type: "TEXT_MESSAGE_CONTENT", messageId: `m-${runId}`, delta: text }, { type: "TEXT_MESSAGE_END", messageId: `m-${runId}` }]),
  frame(seq + 2, runId, [{ type: "RUN_FINISHED", runId, threadId: "t1" }]),
];
const HISTORY: SeatFrame[] = [...reply(1, "r1", "ANSWER-ONE"), ...reply(10, "r2", "ANSWER-TWO")];
const at = (s: number) => `2026-11-30T10:00:0${s}.000Z`;
const ITEMS: SentItem[] = [
  { id: "t1", n: 1, kind: "turn", status: "started", at: at(1), preview: "FIRST-WORDS-PREVIEW", run: { threadId: "t1", runId: "r1" } },
  { id: "c1", n: 2, kind: "command", status: "started", at: at(2), target: "command", name: "compact" },
  { id: "t2", n: 3, kind: "turn", status: "started", at: at(3), preview: "NO-RUN-WORDS", images: 2 },
  { id: "t3", n: 4, kind: "turn", status: "started", at: at(4), preview: "PUBLISHED-WORDS", published: true, run: { threadId: "t1", runId: "r2" } },
  { id: "t4", n: 5, kind: "turn", status: "refused", code: "failed-precondition", at: at(5), preview: "REFUSED-WORDS" },
  { id: "t5", n: 6, kind: "turn", status: "started", at: at(6), preview: "GONE-RUN-WORDS", run: { threadId: "t1", runId: "r9" } },
  { id: "t6", n: 7, kind: "turn", status: "started", at: at(7), preview: "SECOND-RUN", run: { threadId: "t1", runId: "r2" } },
];
const TEXTS: Record<string, Partial<SentItemOutput>> = {
  t1: { text: "FIRST-WORDS-PREVIEW and the rest of the owner's first turn" },
  t5: { text: "GONE-RUN-WORDS whole" },
  t6: { text: "SECOND-RUN", cut: { text: { of: 2_000_000, kept: 10 } } },
};

class FakeMesh implements Partial<Mesh> {
  readonly space = "fake";
  readonly defaultAgent = "codex";
  calls: { command: string; args: Record<string, unknown> }[] = [];
  serving: PresenceAgentEndpoint = { interrupt: true, turn: true, images: true, usage: false, sent: true };
  sent: SentOutput = { runtime: { id: "rt", startedAt: 1 }, seq: 7, accepted: 9, dropped: 2, items: ITEMS };
  async catalogs() { return CATALOGS; }
  async managers() { return [{ instanceId: "m1", host: "here", local: true, live: true }]; }
  async manager(instanceId: string) { return { instanceId, local: true }; }
  async startManager() { return ""; }
  machineUnreadable() { return undefined; }
  async personas() { return [{ name: "default" }]; }
  async spawn(): Promise<SeatRef> { throw new Error("no spawn here"); }
  async seats() { return { rows: [SEAT], silent: [], removable: [] }; }
  async despawn() {}
  async interrupt() {}
  async agentCall(_seat: SeatRef, command: string, args: Record<string, unknown>) {
    this.calls.push({ command, args });
    switch (command) {
      case "sent": return this.sent;
      case "sent-item": return { runtime: { id: "rt", startedAt: 1 }, seq: 7, id: args.id, state: { kind: "started" }, ...TEXTS[args.id as string] };
      case "commands": return { supported: false };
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
  followFrames() { return () => {}; }
  async frameHistory() { return { frames: HISTORY }; }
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

function connect(space: FakeMesh) {
  const updates: SessionNotification[] = [];
  let n = 0;
  const app = cotalAgent({ mesh: async () => space as unknown as Mesh, hidden: new MemoryHidden(), links: new MemoryLinks(), log: () => {}, version: "0.0.0-smoke", newName: () => `s${++n}`, waits: { startMs: 300, settleMs: 100 }, canSignIn: async () => true });
  const conn = client({ name: "smoke" }).onNotification(methods.client.session.update, ({ params }) => void updates.push(params)).connect(app);
  return { conn, updates, init: conn.agent.request(methods.agent.initialize, { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} }) };
}
/** The text of each message chunk in order, prefixed by who said it. */
const transcript = (updates: SessionNotification[], sessionId: string): string[] => updates
  .filter((u) => u.sessionId === sessionId && (u.update.sessionUpdate === "user_message_chunk" || u.update.sessionUpdate === "agent_message_chunk"))
  .map((u) => `${u.update.sessionUpdate === "user_message_chunk" ? "user" : "agent"}: ${(u.update as { content: { text: string } }).content.text}`);
const replayMarked = (updates: SessionNotification[], sessionId: string) => updates
  .filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "user_message_chunk")
  .every((u) => (u as { _meta?: { isReplay?: boolean } })._meta?.isReplay === true);

try {
  console.log("\nsession/load with the owner's words");
  {
    const space = new FakeMesh();
    const c = connect(space);
    await c.init;
    await c.conn.agent.request(methods.agent.session.load, { sessionId: "cody", cwd: dir, mcpServers: [] });
    const t = transcript(c.updates, "cody");
    const firstUser = t.findIndex((l) => l.startsWith("user: FIRST-WORDS-PREVIEW and the rest"));
    const firstAnswer = t.findIndex((l) => l === "agent: ANSWER-ONE");
    check("a turn tied to its run is replayed as a user message just before that run, with its whole text", firstUser >= 0 && firstAnswer === firstUser + 1, t);
    check("its replay is marked as replay", replayMarked(c.updates, "cody"));
    const second = t.findIndex((l) => l.startsWith("user: SECOND-RUN"));
    check("a cut text is placed before its run and says it was cut", second >= 0 && t[second + 1] === "agent: ANSWER-TWO" && t[second]!.includes("[cut]"), t);
    const note = t.find((l) => l.includes("cannot show where")) ?? "";
    check("a turn with no run is not placed; it is listed after the replay with when it was sent and its images as a count",
      !t.some((l) => l.startsWith("user: NO-RUN")) && note.includes(`${at(3)}: NO-RUN-WORDS [2 images]`) && t.indexOf(note) > t.indexOf("agent: ANSWER-TWO"), t);
    check("a turn whose run is not in the history is listed the same way", note.includes(`${at(6)}: GONE-RUN-WORDS whole`), note);
    check("a published turn, a command and a turn that did not start are not shown",
      !t.some((l) => l.includes("PUBLISHED-WORDS") || l.includes("REFUSED-WORDS") || l.includes("compact")), t);
    check("the items the seat dropped are counted", note.includes("no longer keeps 2 earlier items"), note);
    check("only tied turns are read whole from sent-item", JSON.stringify(space.calls.filter((x) => x.command === "sent-item").map((x) => x.args.id).sort()) === '["t1","t5","t6"]', space.calls.filter((x) => x.command === "sent-item"));
    c.conn.close();
  }
  {
    const space = new FakeMesh();
    space.serving = { ...space.serving, sent: false };
    const c = connect(space);
    await c.init;
    await c.conn.agent.request(methods.agent.session.load, { sessionId: "cody", cwd: dir, mcpServers: [] });
    const t = transcript(c.updates, "cody");
    check("a seat that keeps no read-back copy is not asked, and the replay is as before",
      !space.calls.some((x) => x.command === "sent" || x.command === "sent-item") && JSON.stringify(t) === '["agent: ANSWER-ONE","agent: ANSWER-TWO"]', { t, calls: space.calls.map((x) => x.command) });
    c.conn.close();
  }
  {
    const space = new FakeMesh();
    space.sent = { ...space.sent, accepted: 3 };
    const c = connect(space);
    await c.init;
    await c.conn.agent.request(methods.agent.session.load, { sessionId: "cody", cwd: dir, mcpServers: [] });
    const t = transcript(c.updates, "cody");
    check("a sent reply that fails the list checks is not used", JSON.stringify(t) === '["agent: ANSWER-ONE","agent: ANSWER-TWO"]', t);
    c.conn.close();
  }

  console.log("\n/open replays the same way");
  {
    const space = new FakeMesh();
    const c = connect(space);
    await c.init;
    const s = await c.conn.agent.request(methods.agent.session.new, { cwd: dir, mcpServers: [] });
    await c.conn.agent.request(methods.agent.session.prompt, { sessionId: s.sessionId, prompt: [{ type: "text", text: "/open cody" }] });
    await tick(50);
    const t = transcript(c.updates, s.sessionId);
    const i = t.findIndex((l) => l.startsWith("user: FIRST-WORDS-PREVIEW and the rest"));
    check("/open places the owner's words before their runs and lists the rest", i >= 0 && t[i + 1] === "agent: ANSWER-ONE" && t.some((l) => l.includes("cannot show where")), t);
    c.conn.close();
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log(`\nCOTAL_SMOKE_SENTINEL cells=${pass + fail} passed=${pass} failed=${fail}`);
process.exit(fail === 0 ? 0 : 1);
