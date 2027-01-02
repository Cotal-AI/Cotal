/**
 * RUN TURNS ON THE CLAUDE CODE HOOK FRAMES — the adapter half of the seat-side relay.
 *
 * The MeshAgent buffers pulled turns (graded in connector-core's `turn-intake` smoke); what THIS
 * suite grades is the claude-code adapter's delivery discipline around them:
 *
 *   1. An injectable frame (`UserPromptSubmit`, `SessionStart` in an open turn) carries the pending turn as
 *      context, and the surface COMMITS ONLY ON THE FRAME'S DELIVERY VERDICT — the same
 *      format-then-verdict rail peer messages ride. An undelivered reply re-surfaces the turn on
 *      the next frame instead of arming a `done` for work the model never saw.
 *   2. Once delivered, the coming `Stop` auto-yields `done` through the presence funnel.
 *   3. `PreToolUse`, `Notification` and `Stop` never surface an ordinary run turn.
 *   4. A turn that ends on `StopFailure` yields `blocked`, never `done`. The note and the presence condition name
 *      claude's kind of error and hold none of its text.
 *   5. A `Stop` that leaves work claude comes back for keeps the run turn open, and the agent is asked once whether
 *      the turn waits for it. Where that work ended during a turn about something else, the run turn stays open for
 *      one more, because claude brings the result back only after it.
 *   6. The seat's own notice that nothing wakes it goes when its command reader is back, also during a turn, and
 *      takes no condition away that another source reported since.
 *
 * No broker and no relay process: the shipped handle + onReply are driven directly with
 * synthesized frames over a scripted endpoint. Run: pnpm smoke:claude-turn-frames
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshAgent } from "@cotal-ai/connector-core";
import type { AgentConfig, HookEvent } from "@cotal-ai/connector-core";
import { createClaudeHandle } from "../src/hooks.js";
import { managedWake } from "../src/managed-wake.js";

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra ?? ""); }
};
const tick = () => new Promise((r) => setTimeout(r, 25));

const cfg: AgentConfig = {
  space: "smoke", name: "seat", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};

const yields: Record<string, unknown>[] = [];
const conditions: unknown[] = [];
const statuses: { status: string; activity?: string }[] = [];
let pending = [{ goalId: "g1", payload: JSON.stringify({ run: "r1", step: "/turn#0", context: "fix the flaky test", noticeIds: [] }), acceptedAt: Date.now(), deadlineAt: Date.now() + 300_000 }];
const agent = new MeshAgent(cfg);
(agent as unknown as { ep: unknown }).ep = {
  principal: { owner: "local", actor: "seat" },
  setStatus: async (status: string, activity?: string) => { statuses.push({ status, activity }); },
  noteActivity() {},
  setActivity: async () => {},
  setAttention: async () => {},
  setCondition: async (condition: unknown) => { conditions.push(condition); },
  joinedChannels: () => [],
  getChannelConfig: () => undefined,
  invokeService: async (_ep: string, command: string, args: unknown) => {
    if (command === "turn-pending") return { reply: { ok: true, data: { turns: [...pending] } } };
    if (command === "turn-yield") {
      yields.push(args as Record<string, unknown>);
      pending = pending.filter((t) => t.goalId !== (args as { goalId?: unknown }).goalId);
      return { reply: { ok: true, data: { goalId: (args as { goalId?: unknown }).goalId, state: "succeeded" } } };
    }
    return { reply: { ok: false, error: { message: `unscripted ${command}` } } };
  },
};
(agent as unknown as { _connected: boolean })._connected = true;
await (agent as unknown as { pollTurns(): Promise<void> }).pollTurns();

const claude = createClaudeHandle();
const contextOf = (reply: Record<string, unknown>): string =>
  String((reply.hookSpecificOutput as { additionalContext?: unknown } | undefined)?.additionalContext ?? "");
const frame = (name: string): HookEvent => ({ hook_event_name: name, transcript_path: "/tmp/none.jsonl" });

console.log("1 — the injectable frame carries the turn; the verdict is what commits it");
{
  const ev1 = frame("UserPromptSubmit");
  const r1 = await claude.handle(agent, ev1);
  check("the frame's context carries the turn payload", contextOf(r1).includes("fix the flaky test"), contextOf(r1).slice(0, 120));
  check("formatting alone commits nothing: the turn still peeks", agent.peekPendingTurns() !== undefined);
  claude.onReply(ev1, false);
  check("an UNDELIVERED reply leaves it unsurfaced, to ride the next frame", agent.peekPendingTurns() !== undefined);
  const ev2 = frame("UserPromptSubmit");
  const r2 = await claude.handle(agent, ev2);
  check("the next frame re-surfaces the same turn", contextOf(r2).includes("fix the flaky test"), contextOf(r2).slice(0, 120));
  claude.onReply(ev2, true);
  check("the DELIVERED verdict commits the surface", agent.peekPendingTurns() === undefined);
}

console.log("2 — the delivered turn's Stop auto-yields done through the presence funnel");
{
  await claude.handle(agent, frame("Stop"));
  await tick();
  check("Stop yields done for the surfaced turn", yields.some((y) => y.goalId === "g1" && y.status === "done"), JSON.stringify(yields));
}

console.log("3 — tool and notification frames leave ordinary run turns pending");
{
  pending = [{ goalId: "g2", payload: JSON.stringify({ run: "r1", step: "/turn#1", context: "next task", noticeIds: [] }), acceptedAt: Date.now(), deadlineAt: Date.now() + 300_000 }];
  await (agent as unknown as { pollTurns(): Promise<void> }).pollTurns();
  const pre = await claude.handle(agent, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: {} });
  const note = await claude.handle(agent, { hook_event_name: "Notification", message: "waiting" });
  check("PreToolUse and Notification return no turn context",
    contextOf(pre) === "" && contextOf(note) === "", { pre, note });
  check("the turn is still waiting for an injectable frame", agent.peekPendingTurns()?.goalIds[0] === "g2");
  check("a waiting seat's activity is the pending tool's name", statuses.at(-1)?.status === "waiting" && statuses.at(-1)?.activity === "Bash", statuses.at(-1));
  const kinds: [string, string][] = [["permission_prompt", "permission"], ["agent_needs_input", "input"], ["elicitation_dialog", "input"]];
  for (const [type, kind] of kinds) {
    const fresh = createClaudeHandle();
    await fresh.handle(agent, { hook_event_name: "Notification", notification_type: type, message: "private-canary touch /private-canary/key" });
    check(`with no pending tool, ${type} reads ${kind} and carries none of the notification's text`,
      statuses.at(-1)?.status === "waiting" && statuses.at(-1)?.activity === kind, statuses.at(-1));
  }
  check("a permission prompt and a wait for input publish a condition each, with none of the notification's text",
    JSON.stringify(conditions.filter((c) => c !== null).map((c) => (c as { code?: string }).code)) === '["approval","input"]' && !JSON.stringify(conditions).includes("private-canary"), conditions);
  const boot = frame("SessionStart");
  const r = await claude.handle(agent, boot);
  claude.onReply(boot, true);
  check("SessionStart in an open turn is an injectable frame too", contextOf(r).includes("next task") && agent.peekPendingTurns() === undefined, contextOf(r).slice(0, 120));
}

console.log("4 — a turn that ends on StopFailure yields blocked with claude's kind of error, never done");
{
  pending = [{ goalId: "g3", payload: JSON.stringify({ run: "r1", step: "/turn#2", context: "carry out this task with gpt sol 6.1", noticeIds: [] }), acceptedAt: Date.now(), deadlineAt: Date.now() + 300_000 }];
  await (agent as unknown as { pollTurns(): Promise<void> }).pollTurns();
  // A session that only starts has no turn that could end, so the run's turn waits for its first prompt.
  const started = createClaudeHandle(), start = frame("SessionStart");
  const shown = contextOf(await started.handle(agent, start));
  started.onReply(start, true);
  check("SessionStart outside a turn leaves the run's turn for the first prompt", !shown.includes("carry out this task") && agent.peekPendingTurns()?.goalIds[0] === "g3", shown.slice(0, 120));
  const ev = frame("UserPromptSubmit");
  await claude.handle(agent, ev);
  claude.onReply(ev, true);
  // Claude 2.1.358 repeats the provider's whole answer in `last_assistant_message`.
  const text = 'API Error: 401 {"error":"key sk-made-up-4f1c of ada@example.com refused at gateway.example.internal:8443","prompt":"tell nobody about the merger"}';
  await claude.handle(agent, { hook_event_name: "StopFailure", transcript_path: "/tmp/none.jsonl", error: "authentication_failed", error_details: text, last_assistant_message: text });
  await tick();
  const failed = yields.find((y) => y.goalId === "g3");
  check("StopFailure yields blocked for the surfaced turn, not done", failed?.status === "blocked", JSON.stringify(yields));
  check("...with claude's error code and our sentence as its note", failed?.note === "authentication_failed: The model provider refused the sign-in (401).", failed);
  const condition = conditions.at(-1) as { code?: string; source?: string; message?: string } | undefined;
  check("...and presence carries the same in an auth condition", condition?.code === "auth" && condition.source === "authentication_failed" && condition.message === "The model provider refused the sign-in (401).", conditions);
  const published = JSON.stringify({ yields, conditions, statuses });
  check("...and neither holds a word of the provider's answer", ["sk-made-up", "ada@example.com", "gateway.example", "8443", "merger"].every((word) => !published.includes(word)), published);
  // Claude 2.1.358 names a refusal with 402 `unknown` and gives the status only in its sentence.
  const shownFor = async (sentence: string): Promise<string> => {
    await claude.handle(agent, frame("UserPromptSubmit"));
    await claude.handle(agent, { hook_event_name: "StopFailure", transcript_path: "/tmp/none.jsonl", error: "unknown", last_assistant_message: sentence });
    const { code, message } = conditions.at(-1) as { code?: string; message?: string };
    return `${code}: ${message}`;
  };
  const unpaid = await shownFor("API Error: 402 account 4711 of ada@example.com has no credit");
  check("a refusal Claude calls unknown is named by the HTTP status in its sentence", unpaid === "billing: The quota is used up or a payment is due (402).", unpaid);
  const unnamed = await shownFor("The gateway said 402");
  check("...and a sentence without that status stays a plain failure", unnamed === "failed: The turn failed.", unnamed);
}

console.log("5 — work that goes on after a Stop keeps the run turn open");
{
  const seat = createClaudeHandle();
  const command = { id: "b1", type: "shell", status: "running" }, cron = { id: "c1", recurring: false };
  const give = async (goalId: string, extra: Record<string, unknown> = {}): Promise<void> => {
    pending = [...pending, { goalId, payload: JSON.stringify({ run: "r1", step: `/turn:${goalId}#0`, context: `do ${goalId}`, noticeIds: [], ...extra }), acceptedAt: Date.now(), deadlineAt: Date.now() + 300_000 }];
    await (agent as unknown as { pollTurns(): Promise<void> }).pollTurns();
    await prompt();
  };
  const prompt = async (delivered = true): Promise<string> => {
    const ev = frame("UserPromptSubmit"), text = contextOf(await seat.handle(agent, ev));
    seat.onReply(ev, delivered);
    return text;
  };
  const stop = async (tasks: unknown[], crons: unknown[] = [], event = "Stop"): Promise<void> => {
    await seat.handle(agent, { ...frame(event), background_tasks: tasks, session_crons: crons });
    await tick();
  };
  const of = (goalId: string) => yields.filter((y) => y.goalId === goalId).map((y) => `${y.status}:${y.note ?? ""}`).join(",");

  await give("w1");
  await stop([command]);
  check("a Stop with a running command yields nothing, reads idle and wakes the agent once more", of("w1") === "" && statuses.at(-1)?.status === "idle" && agent.pendingWake() === 1, { yields: of("w1"), wake: agent.pendingWake() });
  const lost = await prompt(false), asked = await prompt();
  check("the next prompt asks about that turn and does not hand its work out again", asked.includes("turn w1 stays open") && asked.includes("cotal_yield") && !asked.includes("do w1"), asked);
  check("...and a prompt that never arrived did not count", lost === asked, lost);
  await stop([command]);
  check("the same turn is asked about once", of("w1") === "" && agent.pendingWake() === 0 && !(await prompt()).includes("w1"), { yields: of("w1"), wake: agent.pendingWake() });
  await stop([]);
  check("the first Stop that leaves no work yields done", of("w1") === "done:", of("w1"));

  await give("w2");
  await stop([{ ...command, type: "subagent" }]);
  const found = await agent.yieldTurn("blocked", { note: "two tests failed" });
  await prompt();
  await stop([]);
  check("what the agent reports for an open turn is its one result", found.ok && of("w2") === "blocked:two tests failed", { found, yields: of("w2") });

  await give("w3");
  await stop([], [cron]);
  check("a wake-up that fires once keeps the turn open too", of("w3") === "" && agent.pendingWake() === 1, of("w3"));
  await prompt();
  await stop([command], [], "StopFailure");
  check("a turn that failed yields blocked whatever still runs", of("w3").startsWith("blocked:"), of("w3"));

  await give("w4");
  await stop([], [{ ...cron, recurring: true }]);
  check("a repeating wake-up alone keeps nothing open", of("w4") === "done:", of("w4"));

  await give("w5", { ask: { token: "t", schema: { ok: "boolean" }, attempt: 1, attempts: 1 } });
  await stop([command]);
  check("a turn that waits for an answer stays open and is not asked about", of("w5") === "" && agent.pendingWake() === 0, { yields: of("w5"), wake: agent.pendingWake() });
  await agent.yieldTurn("done");

  await give("w6");
  await stop([command]);
  await prompt();
  await stop([]);
  check("work that ended while the agent answered the question keeps the turn open once more", of("w6") === "" && agent.pendingWake() === 1, { yields: of("w6"), wake: agent.pendingWake() });
  const ended = await prompt();
  check("...and the agent is told that the work is over, without its task again", ended.includes("has ended, and turn w6 is still open") && !ended.includes("do w6"), ended);
  await stop([]);
  check("...and the next Stop yields done", of("w6") === "done:" && agent.pendingWake() === 0, of("w6"));

  await give("w7");
  await stop([command]);
  await prompt();
  await stop([command]);
  await give("w8");
  await stop([]);
  check("work that ended during another step keeps its own turn open and not that step's", of("w7") === "" && of("w8") === "done:" && agent.pendingWake() === 1, { w7: of("w7"), w8: of("w8"), wake: agent.pendingWake() });
  await prompt(false);
  await stop([command]);
  check("...and work started since keeps it open again", of("w7") === "" && agent.pendingWake() === 1, { yields: of("w7"), wake: agent.pendingWake() });
  await prompt(false);
  await stop([]);
  check("...until a turn that was handed nothing leaves none", of("w7") === "done:" && agent.pendingWake() === 0, of("w7"));

  await give("w9");
  await stop([command]);
  await prompt();
  await stop([command]);
  await prompt();
  (agent as unknown as { inboxState: { _lastInboxDrainedAt: number } }).inboxState._lastInboxDrainedAt = Date.now();
  await stop([]);
  check("work that ended while the agent read a message keeps the turn open once more", of("w9") === "" && agent.pendingWake() === 1, { yields: of("w9"), wake: agent.pendingWake() });
  await prompt(false);
  await stop([]);
  check("...and claude's own next turn ends it", of("w9") === "done:" && agent.pendingWake() === 0, of("w9"));

  await give("w10");
  await stop([command]);
  const open10 = (agent as unknown as { activeTurns: Map<string, { deadlineAt?: number; result?: unknown }> }).activeTurns.get("w10")!;
  const wakes = (change: object): boolean => { const was = { ...open10 }; Object.assign(open10, change); const n = agent.pendingWake(), text = agent.peekPendingTurns()?.text; Object.assign(open10, { result: undefined, ...was }); return n > 0 || text !== undefined; };
  check("a turn that has its result, or whose deadline has passed, is not asked about", wakes({}) && !wakes({ result: { status: "done" } }) && !wakes({ deadlineAt: Date.now() - 1 }));
  await prompt();
  await agent.yieldTurn("done");
}

// A turn end settled after its hook was answered, as a linked conversation's is. A fault while it
// is settled must not leave the run open, the seat busy or the queue waiting.
{
  const dir = mkdtempSync(join(tmpdir(), "turn-frames-"));
  const path = join(dir, "session.jsonl");
  writeFileSync(path, [
    { type: "user", uuid: "u", promptId: "p-1", message: { content: "prompt" } },
    { type: "assistant", uuid: "a", message: { id: "m", content: [{ type: "text", text: "done" }] } },
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
  const ep = (agent as unknown as { ep: { setStatus: (...a: unknown[]) => Promise<void> } }).ep;
  const statuses: unknown[] = [];
  const prior = ep.setStatus;
  ep.setStatus = async (...a) => { statuses.push(a[0]); };
  const closes: unknown[] = [];
  let faulty = false;
  let idles = 0;
  const holder = {
    adopt() {},
    flush() { if (faulty) { faulty = false; throw new Error("fault"); } },
    closeRun: async (_timestamp: number, _error?: unknown, position?: string) => { closes.push(position); },
    sourceEnd: () => Promise.resolve("at-1"),
  };
  const linked = createClaudeHandle({ events: () => holder, delivery: false, turns: true, replyFirst: true, idle: () => { idles++; } });
  await linked.handle(agent, { hook_event_name: "SessionStart", transcript_path: path, source: "resume" });
  await linked.handle(agent, { hook_event_name: "UserPromptSubmit", transcript_path: path, prompt_id: "p-1" });
  faulty = true;
  const answered = await linked.handle(agent, {
    hook_event_name: "Stop", transcript_path: path, prompt_id: "p-1", last_assistant_sha256: createHash("sha256").update("done").digest("hex"),
  });
  await linked.handle(agent, { hook_event_name: "PostToolUse", transcript_path: path }); // waits for the turn end before it
  check("a fault while a deferred turn end is settled still closes the run at the checked position",
    JSON.stringify(answered) === "{}" && closes.length === 1 && closes[0] === "at-1", closes);
  check("...and leaves the seat idle and the queue told", idles === 1 && statuses.at(-1) === "idle", { idles, statuses });
  ep.setStatus = prior;
  rmSync(dir, { recursive: true, force: true });
}

console.log("6 — the notice that nothing wakes the seat goes with its command reader");
{
  let attached = false;
  const feed = { readerStatus: () => ({ attached, awaiting: false }) } as NonNullable<ReturnType<Parameters<typeof managedWake>[3]>>;
  const wake = managedWake(agent, process.pid, () => false, () => feed);
  const report = async (there: boolean) => { attached = there; wake.report(); await tick(); };
  await agent.setStatus("working", "a long command");
  await report(false);
  const shown = conditions.at(-1) as { source?: string } | null;
  await report(true);
  check("a reader that comes back during the turn takes the notice away at once", shown?.source === "claude-idle-wake" && conditions.at(-1) === null, { shown, now: conditions.at(-1) });
  await report(false);
  await agent.setCondition({ code: "approval", source: "permission_prompt" });
  await report(true);
  check("...and leaves a condition that came after the notice", (conditions.at(-1) as { code?: string } | null)?.code === "approval", conditions.slice(-3));
  await agent.setCondition(null);
}

const EXPECTED_CELLS = 44;
const ran = pass + fail;
console.log(`\nturn-frames.smoke: ${pass} passed, ${fail} failed`);
if (ran !== EXPECTED_CELLS) {
  console.log(`SUITE INCOMPLETE — ran ${ran} of ${EXPECTED_CELLS} cells; a partial run is not a pass`);
  process.exitCode = 1;
} else process.exitCode = fail === 0 ? 0 : 1;
