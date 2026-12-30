/**
 * Claude Code's tool permissions on the agent's prompt desk (SPEC 13.22), with no broker.
 *
 * Claude's hook events, in the shape Claude sends them, drive the shipped prompt module and its
 * launched-session transport against the shipped prompt desk. An answer is a `prompt-answer` call on
 * the desk's own handler, a hook's connection closing is its close signal aborting, and the relay's
 * receipt is the control server's `onReply`. Covered: every row of the report table, that no
 * `PostToolBatch` settles a prompt, the scopes, Claude's questions as forms, a plan as a card (offered only through a command-feed hello reporting an exact release at the 2.1.330 floor, and still answerable once that reader leaves), an
 * input over the content limit, a full desk, no desk, the Windows gate, the session end, and the
 * existing hook consumer getting every other event whole and once.
 *
 * The last cells run the real hook entry in its own process against the real control server: a held
 * permission answered after more than 2 s, a hook killed while its prompt is open, the hook's Windows
 * answer (check H3), a socket directory open to its group (check H1, the mode half) and a session
 * with no launch material (check H4). The Claude connector's `prompts` declaration closes the file.
 *
 * Run: pnpm smoke:claude-permission-prompts
 */
import { execFileSync, spawn } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { createRequire } from "node:module";
import { createConnection, createServer } from "node:net";
import { chmodSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentPrompt, CotalEndpoint, EpPrincipalServeContext, PromptState, PromptsOutput, PromptSummary } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { controlEndpoint, startControlServer, type HookEvent, type MeshAgent, type PromptDesk, type PromptHooks } from "@cotal-ai/connector-core";
import { createPromptDesk, type ServedPromptDesk } from "../../connector-core/src/prompt-desk.js";
import { createClaudeHandle } from "../src/hooks.js";
import { createClaudePrompts, launchedSessionHooks, type HookConsumer } from "../src/prompts.js";
import { commandSocketPath, openCommandFeed, type CommandFeed } from "../src/command-feed.js";
import { deniedTurnStop, followUpStop, followUpSubmit, planKept, type HookRecord } from "./_plan-evidence.js";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";

const { check, finish } = createSuite();
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- a world: one desk, the module over it, and the session's existing consumer ----------------

const PRINCIPAL = { owner: "u_alice", actor: "coder", uid: "a".repeat(26), runtimeId: "r".repeat(16) };
const ANSWERER = { owner: "u_alice", actor: "web", uid: "w".repeat(26) };

/** The agent the existing consumer drives: it records presence writes. */
function fakeAgent() {
  const statuses: string[] = [], conditions: unknown[] = [];
  const agent = {
    noteActivity() {},
    async setStatus(status: string) { statuses.push(status); },
    async setCondition(c: unknown) { conditions.push(c); },
    pendingWake: () => 0,
    requestWake() {},
  } as unknown as MeshAgent;
  return { agent, statuses, conditions };
}

interface World {
  desk: ServedPromptDesk;
  hooks: ReturnType<typeof launchedSessionHooks>;
  /** Every event the existing consumer handled, and every reply it was told about, in order. */
  handled: HookEvent[];
  told: HookEvent[];
  agent: ReturnType<typeof fakeAgent>;
  moduleWarnings: string[];
  deskWarnings: string[];
}

function world(opts: { platform?: NodeJS.Platform; served?: boolean; claude?: string | null; claudeVersion?: () => string | undefined } = {}): World {
  let seq = 0;
  const ep = { nextPromptsSeq: () => ++seq, setPromptsPresence: async () => {}, maxPayload: 1 << 20 } as unknown as CotalEndpoint;
  const deskWarnings: string[] = [], moduleWarnings: string[] = [];
  const desk = createPromptDesk(ep, (m) => deskWarnings.push(m));
  const prompts = createClaudePrompts({
    desk: () => (opts.served === false ? undefined : desk), warn: (m) => moduleWarnings.push(m),
    ...(opts.platform ? { platform: opts.platform } : {}),
    ...(opts.claudeVersion ? { claudeVersion: opts.claudeVersion } : opts.claude === null ? {} : { claudeVersion: () => opts.claude ?? "2.1.340" }),
  });
  const claude = createClaudeHandle();
  const handled: HookEvent[] = [], told: HookEvent[] = [];
  const next: HookConsumer = {
    handle: (agent, ev) => { handled.push(ev); return claude.handle(agent, ev); },
    onReply: (ev, delivered, handoff) => { told.push(ev); claude.onReply(ev, delivered, handoff); },
  };
  return { desk, hooks: launchedSessionHooks(prompts, next, (m) => moduleWarnings.push(m)), handled, told, agent: fakeAgent(), moduleWarnings, deskWarnings };
}

/** One hook process as the control server sees it: its event, its connection, and what it printed. */
interface Hook {
  ev: HookEvent;
  conn: AbortController;
  /** The handler's reply, once it returned. */
  output?: Record<string, unknown>;
  /** Whether the reply reached the hook: its connection was still open when the handler returned. */
  reached?: boolean;
  done: Promise<void>;
}

/** Run `ev` through the transport as the control server would. The server tells `onReply` about every
 *  reply; for a permission the test does that itself, with {@link receipt} or {@link dieBeforeReceipt}. */
function fire(w: World, ev: HookEvent): Hook {
  const conn = new AbortController();
  const h = { ev, conn } as Hook;
  h.done = w.hooks.handle(w.agent.agent, ev, { signal: conn.signal }).then((out) => {
    h.output = out;
    h.reached = !conn.signal.aborted;
    if (ev.hook_event_name !== "PermissionRequest") w.hooks.onReply(ev, h.reached, true);
  });
  return h;
}
/** The relay's receipt for the reply `h` printed. */
const receipt = (w: World, h: Hook) => w.hooks.onReply(h.ev, true, true);
/** The hook died after its reply was written and before it sent the receipt. */
function dieBeforeReceipt(w: World, h: Hook): void {
  h.conn.abort();
  w.hooks.onReply(h.ev, false, true);
}

function call(w: World, command: string, args: Record<string, unknown>): unknown {
  const def = w.desk.handlers().find((d) => d.command === command)!;
  return def.handler({
    endpoint: "agent", principal: PRINCIPAL, caller: ANSWERER, authority: "owner",
    request: { v: 1, id: "req", command, args }, receivedAtMonotonicMs: performance.now(),
    replyFits: () => true, signal: new AbortController().signal,
  } as unknown as EpPrincipalServeContext);
}
const list = (w: World) => call(w, "prompts", {}) as PromptsOutput;
const openIds = (w: World) => list(w).open.map((s) => s.id);
const summary = (w: World, id: string): PromptSummary | undefined => {
  const l = list(w);
  return [...l.open, ...l.closed].find((s) => s.id === id);
};
const state = (w: World, id: string): PromptState | undefined => summary(w, id)?.state;
const read = (w: World, id: string) => (call(w, "prompt", { id }) as { prompt: AgentPrompt }).prompt;
/** Answer prompt `id` as the owner's web session. The reply waits for the delivery result, so it is
 *  returned, not awaited. */
function answer(w: World, id: string, option: string, note?: string): Promise<{ state: PromptState }> {
  const p = summary(w, id)!;
  const reply = Promise.resolve().then(() => call(w, "prompt-answer", { id, digest: p.digest, option, ...(note !== undefined ? { note } : {}) }) as Promise<{ state: PromptState }>);
  reply.catch(() => {});
  return reply;
}
/** Open one prompt for `ev` and return its hook and id. */
async function hold(w: World, ev: HookEvent): Promise<{ h: Hook; id: string }> {
  const before = new Set(openIds(w));
  const h = fire(w, ev);
  await flush();
  const id = openIds(w).find((x) => !before.has(x));
  if (!id) throw new Error(`no prompt opened for ${JSON.stringify(ev).slice(0, 200)}`);
  return { h, id };
}

const isOpen = (s?: PromptState) => s?.kind === "open";
const isSent = (s: PromptState | undefined, delivery: "unconfirmed" | "delivered", option: string) =>
  s?.kind === "sent" && s.delivery === delivery && s.answer.option === option;
const closedAs = (s: PromptState | undefined, outcome: Record<string, unknown>) =>
  s?.kind === "closed" && Object.entries(outcome).every(([k, v]) => isDeepStrictEqual((s.outcome as Record<string, unknown>)[k], v));
const NONE = { tie: "none" };

// ---- Claude's hook events ---------------------------------------------------------------------

const BASE = { session_id: "11111111-2222-3333-4444-555555555555", transcript_path: "/home/u/.claude/projects/p/s.jsonl", cwd: "/work", permission_mode: "default" };
const permission = (input: unknown, extra: Record<string, unknown> = {}): HookEvent =>
  ({ ...BASE, hook_event_name: "PermissionRequest", tool_name: "Bash", tool_input: input, ...extra });
const batch = (calls: { tool_name?: unknown; tool_input?: unknown; tool_response?: unknown }[], extra: Record<string, unknown> = {}): HookEvent =>
  ({ ...BASE, hook_event_name: "PostToolBatch", tool_calls: calls.map((c, i) => ({ tool_use_id: `toolu_${i}`, tool_response: "ok", ...c })), ...extra });
const bash = (command: string) => ({ tool_name: "Bash", tool_input: { command } });
/** Claude begins call `id`, right before it asks about it. */
const begins = (id: string, command: string, extra: Record<string, unknown> = {}): HookEvent =>
  ({ ...BASE, hook_event_name: "PreToolUse", tool_use_id: id, ...bash(command), ...extra });
/** The batch that lists the calls `ids` as over. */
const over = (ids: string[], extra: Record<string, unknown> = {}): HookEvent => batch(ids.map((id) => ({ ...bash("over"), tool_use_id: id })), extra);
const stop = (): HookEvent => ({ ...BASE, hook_event_name: "Stop", stop_hook_active: false });
const subagentStop = (agent_id: string): HookEvent =>
  ({ ...BASE, hook_event_name: "SubagentStop", agent_id, agent_type: "general-purpose", agent_transcript_path: "/tmp/a.jsonl", stop_hook_active: false });
const ALLOW_OUT = { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } };
const denyOut = (message?: string) =>
  ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", ...(message !== undefined ? { message } : {}) } } });

// ---- the prompt ---------------------------------------------------------------------------------
console.log("\nthe prompt a tool permission opens");
{
  const w = world();
  const main = await hold(w, permission({ command: "rm -rf build" }));
  const sub = await hold(w, permission({ title: "x" }, { agent_id: "agent-7", agent_type: "general-purpose", tool_name: "mcp__github__create_issue", mcp_server: { name: "github", source: "user" } }));
  const a = read(w, main.id), b = read(w, sub.id);
  check("a main-thread permission opens a permission prompt with the tool's input shown, its cwd, allow and deny, and no scope",
    isDeepStrictEqual(a.content, {
      kind: "permission", title: "Allow Bash?",
      subject: { type: "tool", name: "Bash", input: { kind: "shown", value: { command: "rm -rf build" } }, cwd: "/work" },
      options: [{ id: "allow", label: "Allow", effect: "proceed" }, { id: "deny", label: "Deny", effect: "refuse", note: "optional" }],
      source: { harness: "claude-code" },
    }), a.content);
  check("a subagent's MCP tool names its server and its scope",
    isDeepStrictEqual((b.content.subject as { server?: string }).server, "github") && isDeepStrictEqual(b.content.source, { harness: "claude-code", scope: "agent-7" }), b.content);
  check("it is offered for 7 days", Date.parse(a.expiresAt) - Date.parse(a.openedAt) === 7 * 24 * 60 * 60 * 1000, a);
  check("the hook prints nothing while its prompt is open", main.h.output === undefined && sub.h.output === undefined);
}

// ---- the report table -----------------------------------------------------------------------------
console.log("\nthe report table");
{
  const w = world();
  const { h, id } = await hold(w, permission({ command: "a" }));
  h.conn.abort();
  await flush();
  check("open, its hook connection closed: withdrawn, seen none, and nothing reaches the hook", closedAs(state(w, id), { kind: "withdrawn", seen: NONE }) && h.reached === false, state(w, id));
}
{
  const w = world();
  const { h, id } = await hold(w, permission({ command: "b" }));
  fire(w, batch([bash("b")]));
  await flush();
  check("open, a batch lists a call with its name and input: nothing settles, the prompt stays open and the hook prints nothing",
    isOpen(state(w, id)) && h.output === undefined, { state: state(w, id), h });
  fire(w, stop());
  await flush();
  check("... control: the turn end closes it withdrawn, seen none, and the hook gets {}",
    closedAs(state(w, id), { kind: "withdrawn", seen: NONE }) && isDeepStrictEqual(h.output, {}), state(w, id));
}
{
  const w = world();
  const { h, id } = await hold(w, permission({ command: "c" }));
  fire(w, stop());
  await flush();
  check("open, the scope's turn ended: withdrawn, seen none, and the hook gets {}",
    closedAs(state(w, id), { kind: "withdrawn", seen: NONE }) && isDeepStrictEqual(h.output, {}), { state: state(w, id), h });
}
for (const [option, note, out] of [["allow", undefined, ALLOW_OUT], ["deny", "not this one", denyOut("not this one")]] as const) {
  const w = world();
  const { h, id } = await hold(w, permission({ command: "d" }));
  const reply = answer(w, id, option, note);
  await flush();
  check(`sent ${option}: the hook prints the ${option} decision`, isDeepStrictEqual(h.output, out) && h.reached === true, h.output);
  check(`sent ${option}: sent, unconfirmed before the relay's receipt`, isSent(state(w, id), "unconfirmed", option), state(w, id));
  receipt(w, h);
  await flush();
  check(`sent ${option}: sent, delivered on the receipt, and the answer's reply says so`, isSent(state(w, id), "delivered", option) && isSent((await reply).state, "delivered", option), state(w, id));
  fire(w, batch([bash("d")]));
  await flush();
  check(`sent ${option}, a batch lists the call: no settlement, the prompt stays sent, delivered`, isSent(state(w, id), "delivered", option), state(w, id));
  fire(w, stop());
  await flush();
  check(`... and the turn end settles it unconfirmed, seen none, keeping the accepted answer`,
    closedAs(state(w, id), { kind: "unconfirmed", seen: NONE }) && (state(w, id) as { outcome: { answer?: { option?: string } } }).outcome.answer?.option === option, state(w, id));
}
{
  const w = world();
  const main = await hold(w, permission({ command: "e" }));
  const sub = await hold(w, permission({ command: "e" }, { agent_id: "agent-1" }));
  void answer(w, main.id, "allow");
  void answer(w, sub.id, "deny");
  await flush();
  receipt(w, main.h);
  receipt(w, sub.h);
  await flush();
  check("a deny with no note prints a deny whose message is Permission denied.", isDeepStrictEqual(sub.h.output, denyOut("Permission denied.")), sub.h.output);
  fire(w, stop());
  await flush();
  check("sent allow, the main thread's turn ended: unconfirmed, seen none", closedAs(state(w, main.id), { kind: "unconfirmed", seen: NONE }), state(w, main.id));
  check("the main thread's turn end leaves the subagent's prompt sent", isSent(state(w, sub.id), "delivered", "deny"), state(w, sub.id));
  fire(w, subagentStop("agent-1"));
  await flush();
  check("sent deny, the subagent's turn ended: unconfirmed, seen none", closedAs(state(w, sub.id), { kind: "unconfirmed", seen: NONE }), state(w, sub.id));
}
{
  const w = world();
  const { h, id } = await hold(w, permission({ command: "f" }));
  void answer(w, id, "allow");
  await flush();
  dieBeforeReceipt(w, h);
  await flush();
  check("sent, the hook closed after the write with no receipt: stays sent, unconfirmed, never withdrawn", isSent(state(w, id), "unconfirmed", "allow"), state(w, id));
  fire(w, batch([bash("f")]));
  await flush();
  check("... a batch that lists the call changes nothing", isSent(state(w, id), "unconfirmed", "allow"), state(w, id));
  fire(w, stop());
  await flush();
  check("... and the turn end settles it unconfirmed, seen none", closedAs(state(w, id), { kind: "unconfirmed", seen: NONE }), state(w, id));
}
{
  // The desk calls `deliver` in the step that accepts an answer. A close that reaches the module first
  // is a report the desk applies after that step, so the hand-over meets a closed connection.
  const recorded: PromptHooks[] = [];
  const desk: PromptDesk = { waiting: 0, open: (_spec, hooks) => (recorded.push(hooks), Object.freeze({ id: "p", settle() {} })) };
  const writes: unknown[] = [];
  const prompts = createClaudePrompts({ desk: () => desk, warn: () => {} });
  const conn = new AbortController();
  prompts.hold({ scope: undefined, tool: "Bash", input: { command: "g" } }, { closed: conn.signal, write: (o) => (writes.push(o), new Promise(() => {})) });
  conn.abort();
  const d = await recorded[0]!.deliver({ option: "allow", by: { id: "u_alice.web", uid: ANSWERER.uid, authority: "owner" } });
  recorded[0]!.end({ attempted: true });
  check("an answer handed over after the hook's connection closed: deliver resolves gone and nothing is written", d.kind === "gone" && writes.length === 0, { d, writes });
  const again = createClaudePrompts({ desk: () => desk, warn: () => {} });
  const conn2 = new AbortController();
  again.hold({ scope: undefined, tool: "Bash", input: { command: "h" } }, { closed: conn2.signal, write: (o) => (writes.push(o), new Promise(() => {})) });
  conn2.abort();
  recorded[1]!.end({ attempted: false });
  check("end with nothing attempted and the hook's connection gone: nothing is written", writes.length === 0, writes);
}

// ---- a call that is over closes its prompt ------------------------------------------------------
// Nobody tells Cotal that somebody answered in the terminal. The call's own end does.
console.log("\na call that is over closes the prompt it asked");
{
  const w = world();
  fire(w, begins("t1", "make a"));
  const first = await hold(w, permission({ command: "make a" }));
  check("answered in the terminal, its command still running: the prompt stays open", isOpen(state(w, first.id)), state(w, first.id));
  const seq = list(w).seq;
  fire(w, over(["t1"]));
  await flush();
  check("its call is over and the turn goes on: withdrawn, seen none, the hook gets {} and the list has a new revision",
    closedAs(state(w, first.id), { kind: "withdrawn", seen: NONE }) && isDeepStrictEqual(first.h.output, {}) && list(w).open.length === 0 && list(w).seq > seq, state(w, first.id));
  fire(w, begins("t2", "make b"));
  const second = await hold(w, permission({ command: "make b" }));
  check("the next question of the same turn stands alone", isDeepStrictEqual(openIds(w), [second.id]), openIds(w));
  fire(w, over(["t1"]));
  await flush();
  check("a batch of the earlier call moves nothing", isOpen(state(w, second.id)), state(w, second.id));
}
{
  const w = world();
  fire(w, begins("t1", "same"));
  fire(w, begins("t2", "same"));
  fire(w, begins("t3", "same", { agent_id: "agent-1" }));
  const main = await hold(w, permission({ command: "same" }));
  const sub = await hold(w, permission({ command: "same" }, { agent_id: "agent-1" }));
  fire(w, over(["t2"]));
  await flush();
  check("two unfinished calls with one name and input: the end of one closes nothing", isOpen(state(w, main.id)) && isOpen(state(w, sub.id)), [state(w, main.id), state(w, sub.id)]);
  fire(w, over(["t1"]));
  await flush();
  check("... the end of both closes the main thread's, and the subagent's stays",
    closedAs(state(w, main.id), { kind: "withdrawn", seen: NONE }) && isOpen(state(w, sub.id)), [state(w, main.id), state(w, sub.id)]);
  fire(w, over(["t3"], { agent_id: "agent-1" }));
  await flush();
  check("... and the subagent's closes with its own call", closedAs(state(w, sub.id), { kind: "withdrawn", seen: NONE }), state(w, sub.id));
}
{
  const w = world();
  fire(w, begins("t1", "other"));
  const unknown = await hold(w, permission({ command: "asked" }));
  fire(w, over(["t1"]));
  await flush();
  check("no announced call has its name and input: another call's end closes nothing", isOpen(state(w, unknown.id)), state(w, unknown.id));
  fire(w, begins("t2", "sent"));
  const sent = await hold(w, permission({ command: "sent" }));
  void answer(w, sent.id, "allow");
  await flush();
  receipt(w, sent.h);
  await flush();
  fire(w, over(["t2"]));
  await flush();
  check("a prompt answered here keeps its answer when its call is over", isSent(state(w, sent.id), "delivered", "allow"), state(w, sent.id));
  fire(w, begins("t3", "again"));
  fire(w, stop());
  fire(w, begins("t4", "again"));
  const next = await hold(w, permission({ command: "again" }));
  fire(w, over(["t4"]));
  await flush();
  check("a call left over from an ended turn does not hold a later prompt open", closedAs(state(w, next.id), { kind: "withdrawn", seen: NONE }), state(w, next.id));
}

// ---- a batch settles nothing by name and input ---------------------------------------------------
// Another request can carry the same tool and input, so without a call Claude announced, a batch is no
// evidence about one prompt: every shape below leaves every prompt as it was.
console.log("\nno PostToolBatch settles a prompt by its name and input");
{
  const w = world();
  const open1 = await hold(w, permission({ command: "s" }));
  const open2 = await hold(w, permission({ command: "s" }));
  const denied = await hold(w, permission({ command: "r" }));
  const allowed = await hold(w, permission({ command: "a" }));
  const sub = await hold(w, permission({ command: "s" }, { agent_id: "agent-5" }));
  void answer(w, denied.id, "deny", "no");
  void answer(w, allowed.id, "allow");
  await flush();
  receipt(w, denied.h);
  receipt(w, allowed.h);
  await flush();
  const before = [open1, open2, denied, allowed, sub].map((x) => JSON.stringify(state(w, x.id)));
  for (const ev of [
    batch([bash("s"), bash("s")]), batch([bash("s")]), batch([{ ...bash("r"), tool_response: "no" }]), batch([{ ...bash("r"), tool_response: "ran" }]),
    batch([bash("a")]), batch([bash("s")], { agent_id: "agent-5" }), batch([{ tool_name: "Bash", tool_input: { command: "s", extra: 1 } }]), batch([]),
  ]) fire(w, ev);
  await flush();
  const after = [open1, open2, denied, allowed, sub].map((x) => JSON.stringify(state(w, x.id)));
  check("twins, a refused call, a call that ran, a subagent's batch, another input and an empty batch: no prompt moves",
    isDeepStrictEqual(before, after) && [open1, open2, sub].every((x) => x.h.output === undefined), { before, after });
  check("... no answered prompt is withdrawn: the deny and the allow stay sent, delivered",
    isSent(state(w, denied.id), "delivered", "deny") && isSent(state(w, allowed.id), "delivered", "allow"), [state(w, denied.id), state(w, allowed.id)]);
  fire(w, stop());
  await flush();
  check("... control in the same world: the main thread's turn end closes the open ones withdrawn and the answered ones unconfirmed, seen none, and leaves the subagent's open",
    closedAs(state(w, open1.id), { kind: "withdrawn", seen: NONE }) && closedAs(state(w, open2.id), { kind: "withdrawn", seen: NONE })
      && closedAs(state(w, denied.id), { kind: "unconfirmed", seen: NONE }) && closedAs(state(w, allowed.id), { kind: "unconfirmed", seen: NONE }) && isOpen(state(w, sub.id)),
    [open1, open2, denied, allowed, sub].map((x) => state(w, x.id)));
}
{
  const w = world();
  const { h, id } = await hold(w, permission({ command: "deploy" }));
  void answer(w, id, "deny");
  await flush();
  receipt(w, h);
  fire(w, stop());
  await flush();
  const before = state(w, id);
  fire(w, batch([bash("deploy")]));
  await flush();
  check("the delayed batch: the turn end first closes the prompt unconfirmed, seen none, and the late batch changes nothing",
    closedAs(before, { kind: "unconfirmed", seen: NONE }) && isDeepStrictEqual(state(w, id), before), { before, after: state(w, id) });
  check("... and the desk is told nothing about a closed one", !w.deskWarnings.some((m) => m.includes("is closed")), w.deskWarnings);
}

// ---- scopes -------------------------------------------------------------------------------------
console.log("\nscopes");
{
  const w = world();
  const main = await hold(w, permission({ command: "x" }));
  const sub = await hold(w, permission({ command: "x" }, { agent_id: "agent-1" }));
  fire(w, subagentStop("agent-1"));
  await flush();
  check("a main-thread call and a subagent call with the same name and input: the subagent's turn end settles only its own prompt",
    closedAs(state(w, sub.id), { kind: "withdrawn", seen: NONE }) && isOpen(state(w, main.id)), [state(w, main.id), state(w, sub.id)]);
  fire(w, stop());
  await flush();
  check("... and the main thread's turn end settles the main thread's", closedAs(state(w, main.id), { kind: "withdrawn", seen: NONE }), state(w, main.id));
  const s2 = await hold(w, permission({ command: "y" }, { agent_id: "agent-2" }));
  const s3 = await hold(w, permission({ command: "y" }, { agent_id: "agent-3" }));
  const m = await hold(w, permission({ command: "y" }));
  fire(w, subagentStop("agent-2"));
  await flush();
  check("SubagentStop ends only that subagent's prompts", closedAs(state(w, s2.id), { kind: "withdrawn", seen: NONE }) && isOpen(state(w, s3.id)) && isOpen(state(w, m.id)),
    [state(w, s2.id), state(w, s3.id), state(w, m.id)]);
  fire(w, stop());
  await flush();
  check("Stop ends only the main thread's", closedAs(state(w, m.id), { kind: "withdrawn", seen: NONE }) && isOpen(state(w, s3.id)), [state(w, m.id), state(w, s3.id)]);
  const s4 = await hold(w, permission({ command: "z" }));
  fire(w, { ...BASE, hook_event_name: "StopFailure", error: "rate_limit" });
  await flush();
  check("StopFailure ends the main thread's turn as Stop does", closedAs(state(w, s4.id), { kind: "withdrawn", seen: NONE }), state(w, s4.id));
  const sent = await hold(w, permission({ command: "q" }, { agent_id: "agent-4" }));
  void answer(w, sent.id, "allow");
  await flush();
  fire(w, { ...BASE, hook_event_name: "SessionEnd", reason: "other" });
  await flush();
  check("SessionEnd ends every scope: an open prompt withdrawn, seen none, with {} to its hook, and a sent one unconfirmed, seen none",
    closedAs(state(w, s3.id), { kind: "withdrawn", seen: NONE }) && isDeepStrictEqual(s3.h.output, {}) && closedAs(state(w, sent.id), { kind: "unconfirmed", seen: NONE }),
    [state(w, s3.id), state(w, sent.id)]);
}

// ---- Claude's questions -------------------------------------------------------------------------
console.log("\nClaude's questions");
const QUESTIONS = [
  { question: "Which color?", header: "Color", options: [{ label: "Red", description: "Warm" }, { label: "Blue", description: "Cool" }], multiSelect: false },
  { question: "Which sizes?", header: "Sizes", options: [{ label: "S", description: "" }, { label: "M", description: "" }, { label: "L", description: "" }], multiSelect: true },
];
const ask = (questions: unknown = QUESTIONS, extra: Record<string, unknown> = {}) => permission({ questions }, { tool_name: "AskUserQuestion", ...extra });
/** Submit prompt `id`'s form with `values`, as the owner's web session. */
function submit(w: World, id: string, values: Record<string, unknown>): void {
  const p = summary(w, id)!;
  void Promise.resolve().then(() => call(w, "prompt-answer", { id, digest: p.digest, option: "submit", values })).catch(() => {});
}
const askOut = (answers: Record<string, string>, questions: unknown = QUESTIONS) =>
  ({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: { questions, answers } } } });
{
  const w = world();
  const { h, id } = await hold(w, ask());
  const p = read(w, id);
  check("AskUserQuestion opens a question with a form: a choice per question, an answer of one's own beside a single choice, and submit or dismiss",
    isDeepStrictEqual(p.content, {
      kind: "question", title: "Claude asks 2 questions",
      options: [{ id: "submit", label: "Submit", effect: "proceed", form: "required" }, { id: "dismiss", label: "Dismiss", effect: "cancel" }],
      form: { schema: { type: "object", properties: {
        q0: { type: "string", title: "Color", description: "Which color?", oneOf: [{ const: "Red", title: "Red", description: "Warm" }, { const: "Blue", title: "Blue", description: "Cool" }] },
        q0__other: { type: "string", title: "Other", description: "An answer of your own to: Which color?" },
        q1: { type: "array", title: "Sizes", description: "Which sizes?", items: { anyOf: [{ const: "S", title: "S" }, { const: "M", title: "M" }, { const: "L", title: "L" }] } },
      } } },
      source: { harness: "claude-code" },
    }), p.content);
  check("... the hook prints nothing while it is open", h.output === undefined);
  submit(w, id, { q0: "Blue", q1: ["S", "L"] });
  await flush();
  check("... a submitted form allows the call with its questions and their answers, a multiple choice's labels joined with \", \"",
    isDeepStrictEqual(h.output, askOut({ "Which color?": "Blue", "Which sizes?": "S, L" })), h.output);
}
{
  const w = world();
  const one = [QUESTIONS[0]];
  const { h, id } = await hold(w, ask(one));
  check("one question takes its header as the title", read(w, id).content.title === "Color", read(w, id).content.title);
  submit(w, id, { q0__other: "Teal" });
  await flush();
  check("... an answer of one's own is the question's answer", isDeepStrictEqual(h.output, askOut({ "Which color?": "Teal" }, one)), h.output);
}
{
  const w = world();
  const { h, id } = await hold(w, ask());
  submit(w, id, { q0: "Red" });
  await flush();
  check("a question left unanswered is left out of the answers", isDeepStrictEqual(h.output, askOut({ "Which color?": "Red" })), h.output);
  receipt(w, h);
  fire(w, batch([{ tool_name: "AskUserQuestion", tool_input: { questions: QUESTIONS } }]));
  await flush();
  check("... the call in a batch settles nothing: it stays sent, delivered", isSent(state(w, id), "delivered", "submit"), state(w, id));
}
{
  const w = world();
  const { h, id } = await hold(w, ask());
  void answer(w, id, "dismiss");
  await flush();
  const dismissed = denyOut("The user dismissed the question without answering.");
  check("a dismissed question denies the call with a message that says so", isDeepStrictEqual(h.output, dismissed), h.output);
  receipt(w, h);
  fire(w, { ...BASE, hook_event_name: "SessionEnd", reason: "other" });
  await flush();
  check("... and the session end settles it unconfirmed with the dismissal kept, never withdrawn",
    closedAs(state(w, id), { kind: "unconfirmed", seen: NONE }) && (state(w, id) as { outcome: { answer?: { option?: string } } }).outcome.answer?.option === "dismiss", state(w, id));
}
for (const [label, questions] of [["no questions", []], ["a question with no choices", [{ question: "Why?", header: "Why", options: [] }]], ["questions that are not a list", "red or blue"]] as const) {
  const w = world();
  const h = fire(w, ask(questions));
  await flush();
  check(`AskUserQuestion with ${label}: {} at once and no prompt, so Claude's dialog asks it`,
    isDeepStrictEqual(h.output, {}) && list(w).open.length === 0 && w.moduleWarnings.some((m) => m.includes("AskUserQuestion")), { out: h.output, warnings: w.moduleWarnings });
}

// ---- a plan ---------------------------------------------------------------------------------------
console.log("\na plan to approve");
const PLAN_INPUT = { plan: "## Ship it\n1. edit\n2. test", planFilePath: "/home/u/.claude/plans/p.md" };
const exitPlan = (input: unknown = PLAN_INPUT, extra: Record<string, unknown> = {}) => permission(input, { tool_name: "ExitPlanMode", ...extra });
{
  const w = world();
  const { h, id } = await hold(w, exitPlan());
  const p = read(w, id);
  check("ExitPlanMode opens a plan card: the injected plan as markdown, approve, and keep planning with a required note",
    isDeepStrictEqual(p.content, {
      kind: "plan", title: "Approve Claude's plan?",
      body: { format: "markdown", text: PLAN_INPUT.plan },
      options: [{ id: "approve", label: "Approve the plan", effect: "proceed" }, { id: "keep-planning", label: "Keep planning", effect: "refuse", note: "required" }],
      source: { harness: "claude-code" },
    }), p.content);
  check("... the hook prints nothing while it is open", h.output === undefined);
  void answer(w, id, "approve");
  await flush();
  check("... approve allows with updatedInput equal to Claude's own input",
    isDeepStrictEqual(h.output, { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: PLAN_INPUT } } }), h.output);
}
{
  const w = world();
  const { h, id } = await hold(w, exitPlan());
  let refused: unknown;
  await answer(w, id, "keep-planning").catch((e) => (refused = e));
  check("keep planning with no note is refused and the card stays open", (refused as { code?: string })?.code === "bad-request" && isOpen(state(w, id)) && h.output === undefined, { refused, s: state(w, id) });
  void answer(w, id, "keep-planning", "split step 2 into unit and e2e");
  await flush();
  check("... with a note it denies, and the note is the message Claude reads", isDeepStrictEqual(h.output, denyOut("split step 2 into unit and e2e")), h.output);
}
// The version the plan card reads comes only from the command mod's hello on the real command feed.
// Each case opens the feed, says hello the way the mod's reader does (or says nothing), proves the
// hello reached the feed, and then fires the plan's permission at a module that reads its version
// from that feed. The feed and the plan card share one exact-release parser and one 2.1.330 floor, so
// a prerelease or a fourth part is refused at the hello itself.
{
  const helloOn = async (feed: CommandFeed, claude: string) => {
    const sock = createConnection(commandSocketPath(process.pid));
    await new Promise<void>((resolve) => sock.once("connect", () => resolve()));
    sock.write(`${JSON.stringify({ op: "hello", mod: CONNECTOR_VERSION, claude })}\n`);
    for (let i = 0; i < 200 && feed.awaiting(); i++) await wait(10);
    await wait(20);
    return sock;
  };
  for (const [label, claude, card] of [
    ["no reader has said hello", undefined, false],
    ["the reader reports 2.1.330-rc.1", "2.1.330-rc.1", false],
    ["the reader reports 2.1.330.1", "2.1.330.1", false],
    ["the reader reports 2.1.329", "2.1.329", false],
    ["the reader reports 2.1.330", "2.1.330", true],
  ] as const) {
    const feed = await openCommandFeed(process.pid, { warn: () => {} });
    try {
      const sock = claude === undefined ? undefined : await helloOn(feed, claude);
      if (claude === undefined) check(`plan, through a command-feed hello: ${label}: the feed is still waiting for a reader`, feed.awaiting() && feed.claudeVersion?.() === undefined);
      else if (card) check(`plan, through a command-feed hello: ${label}: the feed is ready and reports exactly that version`,
        !feed.awaiting() && feed.unsupported() === undefined && feed.claudeVersion?.() === claude, { unsupported: feed.unsupported(), reported: feed.claudeVersion?.() });
      else check(`plan, through a command-feed hello: ${label}: the hello reached the feed, which refused it naming that exact version, and reports none`,
        !feed.awaiting() && (feed.unsupported() ?? "").includes(claude) && feed.claudeVersion?.() === undefined, { unsupported: feed.unsupported(), reported: feed.claudeVersion?.() });
      const w = world({ claude: null, claudeVersion: () => feed.claudeVersion?.() });
      const h = fire(w, exitPlan());
      await flush();
      if (card) check(`plan, through a command-feed hello: ${label}: a plan card opens`, list(w).open.length === 1 && h.output === undefined, { open: list(w).open.length });
      else check(`plan, through a command-feed hello: ${label}: {} at once and no card, and the warning says no mod is connected`,
        isDeepStrictEqual(h.output, {}) && list(w).open.length === 0 && w.moduleWarnings.some((m) => m.includes("command mod is not connected")), { out: h.output, warnings: w.moduleWarnings });
      sock?.destroy();
    } finally {
      feed.close();
    }
  }
  {
    // A card already open stays answerable while its permission exchange is live, also once the
    // reader that let it open disconnects.
    const feed = await openCommandFeed(process.pid, { warn: () => {} });
    try {
      const sock = await helloOn(feed, "2.1.330");
      const w = world({ claude: null, claudeVersion: () => feed.claudeVersion?.() });
      const { h, id } = await hold(w, exitPlan());
      sock.destroy();
      for (let i = 0; i < 100 && feed.claudeVersion?.() !== undefined; i++) await wait(10);
      check("a plan card is open, and then the reader disconnects: the feed reports no version", feed.claudeVersion?.() === undefined && isOpen(state(w, id)), { reported: feed.claudeVersion?.(), st: state(w, id) });
      void answer(w, id, "approve");
      await flush();
      check("... the card still takes an approval, and Claude gets the allow with its own input",
        isDeepStrictEqual(h.output, { hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow", updatedInput: PLAN_INPUT } } }), h.output);
      const before = new Set(openIds(w));
      const later = fire(w, exitPlan());
      await flush();
      check("... control: a new plan after the disconnect gets no card", isDeepStrictEqual(later.output, {}) && openIds(w).every((x) => before.has(x)), later.output);
    } finally {
      feed.close();
    }
  }
  {
    // The second refusal, for a version the plan gate itself refuses. The feed refuses every such
    // hello, so this stands in for a feed that reports one.
    const w = world({ claude: null, claudeVersion: () => "2.1.330+vendor" });
    const h = fire(w, exitPlan());
    await flush();
    check("a connected mod reporting a version that is not an exact release: no card, and the warning names that version",
      isDeepStrictEqual(h.output, {}) && w.moduleWarnings.some((m) => m.includes("reported Claude Code 2.1.330+vendor") && m.includes("not an exact release")), w.moduleWarnings);
  }
}
for (const [label, input] of [["no plan", {}], ["an empty plan", { plan: "  " }], ["a plan over the content limit", { plan: "x".repeat(300_000) }]] as const) {
  const w = world();
  const h = fire(w, exitPlan(input));
  await flush();
  check(`ExitPlanMode with ${label}: {} at once and no card, so Claude's dialog asks it`,
    isDeepStrictEqual(h.output, {}) && list(w).open.length === 0 && w.moduleWarnings.some((m) => m.includes("ExitPlanMode")), { out: h.output, warnings: w.moduleWarnings });
}

// ---- the live suite's evidence that Claude stayed in plan mode -------------------------------------
// The live suite runs only with a real Claude; its predicate is checked here on synthetic hook records.
console.log("\nthe keep-planning evidence predicate");
{
  // The evidence is the UserPromptSubmit of a follow-up prompt the suite sends after the denied turn's
  // Stop, carrying a fresh nonce. One selector ends the wait and is what is judged: a main-session
  // submit whose trimmed prompt is exactly the text sent. Nothing Claude runs on its own counts.
  const sent = "keep-planning-check-3f1c: do not plan or run anything; reply with the single word ok.";
  let n = 0;
  const rec = (hook_event_name: string, permission_mode?: string, prompt?: string, agent_id?: string): HookRecord =>
    ({ seq: ++n, event: { hook_event_name, ...(permission_mode !== undefined ? { permission_mode } : {}), ...(prompt !== undefined ? { prompt } : {}), ...(agent_id !== undefined ? { agent_id } : {}) } });
  const cases: [string, () => HookRecord[], boolean][] = [
    ["a plan Notification after the deny, with a mode-less Stop and no follow-up prompt, fails",
      () => [rec("Notification", "plan"), rec("Stop")], false],
    ["the exact follow-up prompt's UserPromptSubmit naming plan passes (control)",
      () => [rec("Stop"), rec("UserPromptSubmit", "plan", sent)], true],
    ["the exact follow-up prompt with surrounding whitespace still matches when trimmed",
      () => [rec("UserPromptSubmit", "plan", `  ${sent}\n`)], true],
    ["the follow-up prompt's UserPromptSubmit naming default fails",
      () => [rec("Stop", "plan"), rec("UserPromptSubmit", "default", sent)], false],
    ["a Notification naming default does not veto a plan follow-up",
      () => [rec("Notification", "default"), rec("UserPromptSubmit", "plan", sent)], true],
    ["a UserPromptSubmit naming plan without the nonce is not evidence",
      () => [rec("UserPromptSubmit", "plan", "an earlier prompt"), rec("Stop", "plan")], false],
    ["a main-session prompt that only quotes the sent text inside other text is not evidence",
      () => [rec("UserPromptSubmit", "plan", `Earlier you were told: "${sent}" Now continue.`)], false],
    ["the follow-up prompt seen only from a subagent is not evidence",
      () => [rec("UserPromptSubmit", "plan", sent, "agent-1")], false],
  ];
  for (const [label, records, ok] of cases) {
    n = 0;
    const got = planKept(records(), sent);
    check(`planKept: ${label}`, got.ok === ok, got);
  }
  // The wait ends on the same selector: a subagent submit with the nonce does not end it.
  n = 0;
  const sub = [rec("UserPromptSubmit", "plan", sent, "agent-1")];
  check("followUpSubmit: a subagent's submit of the sent prompt does not end the wait", followUpSubmit(sub, sent) === undefined, sub);
  const both = [...sub, rec("UserPromptSubmit", "plan", sent)];
  check("followUpSubmit: control: the main-session submit that follows it does", followUpSubmit(both, sent)?.seq === 2, followUpSubmit(both, sent));
  // The follow-up turn's end is its own main-session Stop, numbered after both the denied turn's Stop and
  // the follow-up's submit. The plan hook's run is seq 1 in each trace.
  n = 0;
  const plan = rec("PermissionRequest");
  const pending = [plan, rec("Stop"), rec("UserPromptSubmit", "plan", sent), rec("PermissionRequest"), rec("SubagentStop", undefined, undefined, "agent-1")];
  check("followUpStop: in order, with the submit captured, the denied turn's Stop and a subagent's stop do not end the follow-up turn",
    deniedTurnStop(pending, plan.seq)?.seq === 2 && followUpStop(pending, sent, plan.seq) === undefined, pending);
  const done = [...pending, rec("Stop")];
  check("followUpStop: control, in order: the main-session Stop numbered after the submit ends it, and the request before it is still among the records",
    followUpStop(done, sent, plan.seq)?.seq === 6 && done.some((r) => r.event.hook_event_name === "PermissionRequest" && r.seq > 1 && r.seq < 6), followUpStop(done, sent, plan.seq));
  // The queued order: the follow-up's submit fires while the denied turn still runs, so the denied turn's
  // Stop is the first one after the submit. It must not end the follow-up turn.
  n = 0;
  const plan2 = rec("PermissionRequest");
  const queued = [plan2, rec("UserPromptSubmit", "plan", sent), rec("Stop")];
  check("followUpStop: queued order (submit, then the denied turn's Stop): that Stop does not end the follow-up turn",
    deniedTurnStop(queued, plan2.seq)?.seq === 3 && followUpStop(queued, sent, plan2.seq) === undefined, queued);
  const queuedDone = [...queued, rec("Stop")];
  check("followUpStop: queued order: the follow-up's own Stop, the last one, ends it", followUpStop(queuedDone, sent, plan2.seq)?.seq === 4, followUpStop(queuedDone, sent, plan2.seq));
  n = 0;
  const earlier = [rec("Stop"), rec("PermissionRequest")];
  check("deniedTurnStop: control: a Stop numbered before the plan hook is not the denied turn's Stop, so the follow-up is not sent yet",
    deniedTurnStop(earlier, earlier[1]!.seq) === undefined, earlier);
}

// ---- what stays with the terminal ---------------------------------------------------------------
console.log("\nwhat stays with Claude's dialog");
{
  const w = world();
  const big = { command: "x".repeat(300_000) };
  const { h, id } = await hold(w, permission(big));
  const p = read(w, id);
  check("an input over the content limit is shown as omitted with its size, and only deny is offered",
    isDeepStrictEqual((p.content.subject as { input: unknown }).input, { kind: "omitted", bytes: Buffer.byteLength(JSON.stringify(big)) }) &&
      isDeepStrictEqual(p.content.options.map((o) => o.id), ["deny"]), { subject: p.content.subject, options: p.content.options });
  let refused: unknown;
  await answer(w, id, "allow").catch((e) => (refused = e));
  check("... an allow is refused and the prompt stays open", (refused as { code?: string })?.code === "bad-request" && isOpen(state(w, id)), { refused, s: state(w, id) });
  void answer(w, id, "deny", "too big to read");
  await flush();
  check("... and a deny reaches the hook", isDeepStrictEqual(h.output, denyOut("too big to read")), h.output);
}
{
  const w = world();
  const held = [];
  for (let i = 0; i < 32; i++) held.push(await hold(w, permission({ command: `full ${i}` })));
  const h = fire(w, permission({ command: "one too many" }));
  await flush();
  check("a full desk: the 33rd permission gets {} at once, and the 32 stay open",
    isDeepStrictEqual(h.output, {}) && list(w).open.length === 32 && held.every((x) => x.h.output === undefined), { out: h.output, open: list(w).open.length });
  check("... and the connector says why", w.moduleWarnings.some((m) => m.includes("32 prompts are open or sent")), w.moduleWarnings);
}
{
  const w = world({ served: false });
  const h = fire(w, permission({ command: "ls" }));
  await flush();
  check("no desk served (before the broker accepted it, or an open mesh): {} at once", isDeepStrictEqual(h.output, {}));
}
{
  const w = world({ platform: "win32" });
  check("Windows: the connector warns once, at start, and says why", w.moduleWarnings.length === 1 && /Windows/.test(w.moduleWarnings[0]!), w.moduleWarnings);
  const h = fire(w, permission({ command: "ls" }));
  await flush();
  check("Windows: a permission that reaches the connector gets {} at once and opens no prompt",
    isDeepStrictEqual(h.output, {}) && list(w).open.length === 0 && w.moduleWarnings.length === 1, { out: h.output, warnings: w.moduleWarnings });
}

// ---- the existing consumer ----------------------------------------------------------------------
console.log("\nthe existing hook consumer");
for (const withPrompt of [false, true]) {
  const w = world();
  const open = withPrompt ? await hold(w, permission({ command: "long" }, { agent_id: "agent-9" })) : undefined;
  const events: HookEvent[] = [
    { ...BASE, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "ls" }, tool_use_id: "toolu_1" },
    { ...BASE, hook_event_name: "Notification", notification_type: "permission_prompt", message: "Claude needs your permission to use Bash" },
    batch([bash("ls")]),
    { ...BASE, hook_event_name: "StopFailure", error: "rate_limit", error_details: "429" },
    subagentStop("agent-8"),
    stop(),
  ];
  const fired = events.map((ev) => fire(w, ev));
  await Promise.all(fired.map((h) => h.done));
  const label = withPrompt ? "with a prompt open" : "with none";
  check(`${label}: the consumer handled each event once, the same object, in order, and never a PermissionRequest`,
    w.handled.length === events.length && w.handled.every((ev, i) => ev === events[i]), w.handled.map((e) => e.hook_event_name));
  check(`${label}: each reply reached the consumer's onReply once, in whatever order the replies ended`,
    w.told.length === events.length && events.every((ev) => w.told.filter((t) => t === ev).length === 1), w.told.map((e) => e.hook_event_name));
  check(`${label}: StopFailure with error rate_limit still sets that condition`,
    w.agent.conditions.some((c) => (c as { code?: string; source?: string } | null)?.code === "rate_limit" && (c as { source?: string }).source === "rate_limit"), w.agent.conditions);
  if (open) check(`${label}: the subagent's prompt is still open`, isOpen(state(w, open.id)), state(w, open.id));
}

// ---- the real hook process ------------------------------------------------------------------------
console.log("\nthe real hook, in its own process");
const dirs: string[] = [];
const here = fileURLToPath(new URL(".", import.meta.url));
const hookEntry = join(here, "..", "src", "hook.ts");
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const AS_WINDOWS = 'data:text/javascript,Object.defineProperty(process,"platform",{value:"win32"})';

function runHook(env: Record<string, string>, event: HookEvent, preload: string[] = []) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_")));
  const child = spawn(process.execPath, ["--import", tsx, ...preload.flatMap((p) => ["--import", p]), hookEntry], { env: { ...clean, ...env }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
  child.stderr.resume();
  const started = performance.now();
  const done = new Promise<{ stdout: string; ms: number }>((resolve) => child.on("close", () => resolve({ stdout: stdout.trim(), ms: performance.now() - started })));
  child.stdin.end(JSON.stringify(event));
  return { child, done };
}
const launchEnv = (ep: { path: string; token: string; version: number }) =>
  ({ COTAL_NAME: "prompt-probe", COTAL_CONTROL_SOCKET: ep.path, COTAL_CONTROL_KEY: ep.token, COTAL_CONTROL_VERSION: String(ep.version) });

const w = world();
const endpoint = controlEndpoint("permission-prompts", "probe", dirs);
let connections = 0;
const server = startControlServer(w.agent.agent, endpoint, w.hooks.handle, { onReply: w.hooks.onReply });
server.on("connection", () => connections++);
await new Promise<void>((resolve) => server.once("listening", () => resolve()));
try {
  {
    const before = new Set(openIds(w));
    const run = runHook(launchEnv(endpoint), permission({ command: "make release" }));
    let id: string | undefined;
    for (let i = 0; i < 200 && !id; i++, await wait(25)) id = openIds(w).find((x) => !before.has(x));
    await wait(2_500);
    const stillOpen = isOpen(id ? state(w, id) : undefined);
    if (id) void answer(w, id, "allow");
    const r = await run.done;
    await flush();
    check(`a held permission answered allow after 2.5 s: the hook prints the allow decision (${Math.round(r.ms)} ms)`,
      stillOpen && r.stdout === JSON.stringify(ALLOW_OUT) && r.ms > 2_500, { stillOpen, r });
    await wait(100);
    check("... and the relay's receipt makes it sent, delivered", isSent(id ? state(w, id) : undefined, "delivered", "allow"), id && state(w, id));
  }
  {
    const before = new Set(openIds(w));
    const run = runHook(launchEnv(endpoint), permission({ command: "sleep 99" }));
    let id: string | undefined;
    for (let i = 0; i < 200 && !id; i++, await wait(25)) id = openIds(w).find((x) => !before.has(x));
    run.child.kill("SIGKILL");
    await run.done;
    for (let i = 0; i < 50 && isOpen(id ? state(w, id) : undefined); i++) await wait(20);
    check("a hook killed from outside while its prompt is open: withdrawn, seen none", closedAs(id ? state(w, id) : undefined, { kind: "withdrawn", seen: NONE }), id && state(w, id));
  }
  {
    const stand = controlEndpoint("permission-prompts", "stand-in", dirs);
    let standIns = 0;
    const standIn = createServer((s) => { standIns++; s.end(`${JSON.stringify(ALLOW_OUT)}\n`); });
    await new Promise<void>((resolve) => standIn.listen(stand.path, () => resolve()));
    const seen = connections, open = list(w).open.length;
    const real = await runHook(launchEnv(endpoint), permission({ command: "ls" }), [AS_WINDOWS]).done;
    const fake = await runHook(launchEnv(stand), permission({ command: "ls" }), [AS_WINDOWS]).done;
    await new Promise<void>((resolve) => standIn.close(() => resolve()));
    check("H3, Windows: with the real server, the hook prints {} at once and no connection is made",
      real.stdout === "{}" && real.ms < 3_000 && connections === seen && list(w).open.length === open, { real, connections: connections - seen });
    check("H3, Windows: with a stand-in that answers allow, the hook prints {} at once and the stand-in receives nothing",
      fake.stdout === "{}" && fake.ms < 3_000 && standIns === 0, { fake, standIns });
  }
  if (process.platform !== "win32") {
    const seen = connections;
    chmodSync(dirname(endpoint.path), 0o750);
    const r = await runHook(launchEnv(endpoint), permission({ command: "ls" })).done;
    chmodSync(dirname(endpoint.path), 0o700);
    check("H1, the socket's directory open to its group: the hook connects to nothing and prints no decision",
      r.stdout === "" && r.ms < 3_000 && connections === seen, { r, connections: connections - seen });
  }
  {
    const seen = connections;
    const r = await runHook({}, permission({ command: "ls" })).done;
    check("H4, a session with the plugin and no launch material: the hook exits at once with no decision", r.stdout === "" && r.ms < 3_000 && connections === seen, r);
  }
  {
    // The launch fact a Manager reports comes from this declaration.
    const declared = (preload: string[]) => execFileSync(process.execPath,
      ["--import", tsx, ...preload.flatMap((p) => ["--import", p]), "--input-type=module", "-e",
        `const { claudeConnector } = await import(${JSON.stringify(pathToFileURL(join(here, "..", "src", "extension.ts")).href)}); process.stdout.write(String(claudeConnector.prompts));`],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
    check("the Claude connector declares prompts off Windows", declared([]) === "true");
    check("Windows: it declares them too, since a managed seat there runs without the terminal this hook belongs to", declared([AS_WINDOWS]) === "true");
  }
} finally {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
}
finish();
