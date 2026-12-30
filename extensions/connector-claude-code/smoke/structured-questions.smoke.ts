/**
 * Claude Code's questions on the seat without a terminal, with the real `StructuredSeat`, `StructuredPrompts` and mesh agent, and
 * this suite as Claude Code, as the prompt desk and as the agent's endpoint. No broker and no Claude.
 *
 * Covered: in "plan", where Claude Code asks for every tool that may change something, the seat itself lets the agent read and answer
 * Cotal messages. Every other tool, reason, source and mode goes to the owner. The list of those tools and the tools that ask are together
 * the tools a seat has. While a question waits the roster says so beside the status, which stays as it is, and the turn's end still counts.
 *
 * Run: pnpm smoke:claude-structured-questions
 */
import { MeshAgent, cotalToolSpecs, type AgentConfig } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { StructuredPrompts } from "../src/structured-prompts.js";
import { UNASKED_TOOLS } from "../src/unasked-tools.js";
import { StructuredSeat } from "../src/structured-seat.js";
import type { ClaudeStructuredTransport } from "../src/structured-transport.js";

const { check, finish } = createSuite();
const flush = async () => { for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r)); };
const THREAD = "thread-1", SECRET = "rm -rf /made-up";

type Frame = Record<string, unknown>;
type Hooks = { deliver(verdict: { option: string }): Promise<unknown>; end(info: { attempted: boolean }): void };
type Asked = { title: string; hooks: Hooks; open: boolean };

/** A seat in `mode` with one workflow turn running, or no answer about its mode when that is undefined. */
async function rig(mode: string | undefined) {
  const sent: Frame[] = [], asked: Asked[] = [], shown: string[] = [], yields: string[] = [];
  let number = 0, look = Promise.resolve();
  const transport = {
    send: async (frame: Frame) => { sent.push(frame); },
    ask: async (request: Frame) => {
      if (request.subtype !== "initialize") return {};
      await look;
      if (mode === undefined) throw new Error("Claude Code did not answer its control request in time.");
      return { current_permission_mode: mode };
    },
  } as unknown as ClaudeStructuredTransport;
  const agent = new MeshAgent({ space: "smoke", name: "seat", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
    managerInstanceId: "m".repeat(26), subscribe: [], allowSubscribe: [], allowPublish: [] });
  let pending = [{ goalId: "goal-1", payload: JSON.stringify({ run: "r1", step: "/turn#0", context: "work", noticeIds: [] }), acceptedAt: Date.now(), deadlineAt: Date.now() + 300_000 }];
  const inside = agent as unknown as { ep: unknown; agentEndpoint: unknown; _connected: boolean; pollTurns(): Promise<void> };
  inside.ep = {
    principal: { owner: "local", actor: "seat" },
    setStatus: async (status: string, activity?: string) => { shown.push(activity === undefined ? status : `${status}: ${activity}`); },
    setActivity: async (activity: string) => { shown.push(`: ${activity}`); },
    setCondition: async (condition: { code: string } | null) => { shown.push(condition ? `(${condition.code})` : "(none)"); },
    invokeService: async (_endpoint: string, command: string, args: { goalId: string; status: string }) => {
      if (command === "turn-pending") return { reply: { ok: true, data: { turns: pending, notices: true } } };
      if (command !== "turn-yield") return { reply: { ok: false, error: { message: `not scripted: ${command}` } } };
      yields.push(`${args.goalId} ${args.status}`);
      pending = [];
      return { reply: { ok: true, data: { goalId: args.goalId, state: "succeeded" } } };
    },
  };
  inside.agentEndpoint = { commands: { queued: 0, ownerFirst: false }, sent: { run() {}, output() {} }, prompts: { waiting: 0, open: (spec: { content: { title: string } }, hooks: Hooks) => {
    const row: Asked = { title: spec.content.title, hooks, open: true };
    asked.push(row);
    return { id: `p${asked.length}`, settle: () => { if (row.open) { row.open = false; hooks.end({ attempted: false }); } } };
  } } };
  inside._connected = true;
  const fatal = () => { throw new Error("fatal"); };
  const seat = new StructuredSeat(agent, transport, new StructuredPrompts(agent, transport, fatal), THREAD, undefined, fatal, () => {}, () => {});
  seat.open({ commands: [], models: [] });
  await inside.pollTurns();
  await flush();
  const turn = String(sent.find((f) => f.type === "user")?.uuid);
  seat.frame({ type: "user", uuid: turn, isReplay: true, session_id: THREAD, parent_tool_use_id: null });
  await flush();
  shown.length = 0;
  /** Claude Code asks about a tool, as 2.1.358 does in "plan" unless `more` says otherwise. */
  const question = async (tool: string, more: Frame = {}, input: Frame = { text: SECRET }) => {
    const id = `q${++number}`;
    seat.frame({ type: "control_request", request_id: id, request: { subtype: "can_use_tool", tool_name: tool, tool_use_id: `t${number}`, input,
      mcp_server: { name: "cotal", source: "dynamic" }, decision_reason_type: "mode", ...more } });
    await flush();
    return id;
  };
  const answer = (id: string) => (sent.find((f) => f.type === "control_response" && (f.response as Frame).request_id === id)?.response as { response: Frame } | undefined)?.response;
  return { seat, sent, asked, shown, yields, question, answer, wait: (until: Promise<void>) => { look = until; },
    end: async () => { seat.frame({ type: "result", subtype: "success", uuid: "r1", session_id: THREAD, parent_tool_use_id: null }); await flush(); } };
}

// ── the agent answers in "plan" ──
{
  const { asked, shown, question, answer } = await rig("plan");
  const id = await question("mcp__cotal__cotal_dm", {}, { to: "peer", text: "hi" });
  check("in plan the agent answers a message without a question to its owner", asked.length === 0 && shown.length === 0
    && JSON.stringify(answer(id)) === JSON.stringify({ behavior: "allow", updatedInput: { to: "peer", text: "hi" } }), { asked: asked.length, shown, said: answer(id) });
  for (const tool of UNASKED_TOOLS) await question(`mcp__cotal__${tool}`);
  check("and uses every other tool of the list", asked.length === 0, asked.map((a) => a.title));
}

// ── what still asks ──
{
  const asks: [string, string, string, Frame][] = [
    ["starting an agent", "plan", "mcp__cotal__cotal_spawn", {}],
    ["sending a file", "plan", "mcp__cotal__cotal_artifact_send", {}],
    ["a tool of another kind", "plan", "Bash", { mcp_server: undefined }],
    ["a person's own ask rule", "plan", "mcp__cotal__cotal_dm", { decision_reason_type: "rule" }],
    ["a question without a reason", "plan", "mcp__cotal__cotal_dm", { decision_reason_type: undefined }],
    ["a project's own server of the same name", "plan", "mcp__cotal__cotal_dm", { mcp_server: { name: "cotal", source: "project" } }],
    ["a question that names no server", "plan", "mcp__cotal__cotal_dm", { mcp_server: undefined }],
    ["the same reason in another mode", "default", "mcp__cotal__cotal_dm", {}],
  ];
  for (const [what, mode, tool, more] of asks) {
    const { asked, question, answer } = await rig(mode);
    const id = await question(tool, more);
    check(`${what} asks the owner`, asked.length === 1 && asked[0]!.title === `Allow ${tool}?` && answer(id) === undefined, { asked: asked.map((a) => a.title), said: answer(id) });
  }
  const silent = await rig(undefined);
  await silent.question("mcp__cotal__cotal_dm");
  check("the owner is asked when Claude Code doesn't say which mode it is in", silent.asked.length === 1, silent.asked.length);
}

// ── the list and the tools a seat has ──
{
  const ASKS = ["cotal_spawn", "cotal_run", "cotal_invoke", "cotal_persona", "cotal_despawn", "cotal_artifact_fetch", "cotal_artifact_send",
    "cotal_artifact_unshare", "cotal_reconnect", "cotal_feedback", "cotal_tags"];
  const config = { space: "s", name: "n", servers: "nats://127.0.0.1:1", kind: "agent", tls: false, subscribe: [], allowSubscribe: [], allowPublish: [],
    capabilities: ["spawn", "run", "artifacts", "tags"] } as unknown as AgentConfig;
  const has = cotalToolSpecs(config, "claude-code", {}).map((spec) => spec.name).sort();
  check("each tool of a seat either runs without a question or asks", JSON.stringify([...UNASKED_TOOLS, ...ASKS].sort()) === JSON.stringify(has), { has, listed: [...UNASKED_TOOLS, ...ASKS].sort() });
}

// ── what the roster says ──
{
  const { asked, shown, yields, question, answer, end } = await rig("default");
  const id = await question("Bash", { mcp_server: undefined, decision_reason_type: "rule" }, { command: SECRET });
  check("while a question waits the roster says so, and the status and the activity stay", shown.join(", ") === "(approval)", shown);
  shown.length = 0;
  await asked[0]!.hooks.deliver({ option: "allow" });
  await flush();
  check("once it is answered the roster stops saying so", shown.join(", ") === "(none)" && answer(id)?.behavior === "allow", { shown, said: answer(id) });
  shown.length = 0;
  const own = await question("AskUserQuestion", { mcp_server: undefined, decision_reason_type: undefined }, { questions: [{ question: "Which one?", header: "Pick", multiSelect: false, options: [{ label: "A", description: "a" }, { label: "B", description: "b" }] }] });
  check("a question of the agent's own is shown as one", shown.join(", ") === "(input)", { shown, said: answer(own) });
  await asked[1]?.hooks.deliver({ option: "deny" });
  await flush();
  shown.length = 0;
  await question("Bash", { mcp_server: undefined, decision_reason_type: "rule" }, { command: SECRET });
  await end();
  check("a turn that ends with a question open still ends its workflow turn", yields.join() === "goal-1 done" && shown.join(", ") === "(approval), (none), idle", { yields, shown });
}

// ── a question that is withdrawn while the mode is looked up ──
{
  const { seat, asked, shown, sent, question, wait } = await rig("plan");
  let answered!: () => void;
  wait(new Promise((resolve) => { answered = resolve; }));
  const id = await question("mcp__cotal__cotal_dm");
  seat.frame({ type: "control_cancel_request", request_id: id });
  answered();
  await flush();
  check("a withdrawn question gets no answer and no prompt", asked.length === 0 && shown.length === 0 && !sent.some((f) => f.type === "control_response"), { asked: asked.length, shown });
}

finish();
