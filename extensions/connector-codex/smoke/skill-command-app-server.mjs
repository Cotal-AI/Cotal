// Scratch stand-in for `codex app-server`, answering as codex-cli 0.170.0 was measured to:
// `skills/list` is `{ data: [{ cwd, skills: [{ name, description, path, scope, enabled }], errors }] }`,
// a `turn/start` that names a skill carries it as `{ type: "skill", name, path }`, and
// `turn/interrupt` answers `{}` for a live turn, which then ends `interrupted`, or the error
// -32600 "no active turn to interrupt" when none runs.
// A turn whose text contains HOLD-OPEN stays open until interrupted. One whose text contains
// RACE-END also stays open, and an interrupt finds it already ending: the interrupt is refused, then
// the turn completes. Every other turn completes at once, after `thread/tokenUsage/updated` reports
// 1000 + the turn's number as the last call's total tokens, in a 258400-token window.
// `model/list` answers MODELS over two pages. `thread/settings/update`
// sets the model and effort later turns run on, answers `{}` and sends `thread/settings/updated`,
// except for fake-refused, which it refuses as Codex refuses an override it cannot apply. A
// `collaborationMode` in the update sets the thread's mode and replaces its model and effort with the
// ones the mode carries, as codex-cli 0.170.0 does, and a mode it does not know is refused -32600.
// `thread/start` answers the model, effort, approval policy and
// sandbox, but not the mode, which starts `default`. A turn whose text contains TUI-PLAN switches the
// thread to plan as an attached TUI would, which sends `thread/settings/updated` and nothing else. Each
// journaled `turn/start` carries `runs`, the model, effort and mode that turn runs on.
// `thread/compact/start` answers `{}` with no turn id, as codex-cli 0.173.0 does, then runs the
// compaction as a turn of its own: `turn/started`, an unrelated `item/started` first, then the
// `contextCompaction` item started and completed, each naming the turn, and `turn/completed`. While a
// turn runs it first ends that turn `interrupted`, as Codex replaces a running task. When
// `<FAKE_CODEX_LOG>.crash` exists, this app-server removes it and exits, as a crash does.
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const logPath = process.env.FAKE_CODEX_LOG;
const journal = (entry) => {
  if (logPath) appendFileSync(logPath, JSON.stringify({ at: Date.now(), ...entry }) + "\n");
};
const argv = process.argv.slice(2);
const tokenFile = argv.includes("--ws-token-file") ? argv[argv.indexOf("--ws-token-file") + 1] : undefined;
const expectedToken = tokenFile ? readFileSync(tokenFile, "utf8").trim() : undefined;
let sock;
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("listening", () => {
  process.stderr.write(`codex app-server (WebSockets)\n  listening on: ws://127.0.0.1:${wss.address().port}\n`);
});
wss.on("connection", (ws, req) => {
  if (expectedToken && (req.headers.authorization ?? "") !== `Bearer ${expectedToken}`) return void ws.close(1008, "unauthorized");
  if (sock) return;
  sock = ws;
  ws.on("message", (data) => { for (const line of String(data).split("\n")) if (line.trim()) onMessage(JSON.parse(line)); });
});
const write = (obj) => sock?.send(JSON.stringify(obj) + "\n");
const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });

const THREAD = "t_skills";
const cwd = process.cwd();
const skill = (name, description, path, scope, enabled = true) => ({ name, description, path, scope, enabled, pluginId: null });
const SKILLS = [
  skill("smoke-echo", "Reply with the word PINEAPPLE.", `${cwd}/.agents/skills/smoke-echo/SKILL.md`, "repo"),
  skill("smoke-off", "A skill the user turned off.", `${cwd}/.agents/skills/smoke-off/SKILL.md`, "repo", false),
  skill("smoke-echo", "A user skill the repo skill shadows.", "/home/someone/.agents/skills/smoke-echo/SKILL.md", "user"),
  skill("imagegen", "Generate or edit raster images.", "/codex-home/skills/.system/imagegen/SKILL.md", "system"),
];
let turnSeq = 0;
let compactSeq = 0;
let held;
let racing;
const model = (name, efforts, effort) => ({
  id: name, model: name, displayName: name, description: "", hidden: false, isDefault: name === "fake-model",
  supportedReasoningEfforts: efforts.map((e) => ({ reasoningEffort: e, description: e })), defaultReasoningEffort: effort,
});
const MODELS = [[model("fake-model", ["low", "medium", "high"], "medium")], [model("fake-next", ["low", "high"], "high"), model("fake-refused", ["low"], "low"), model("fake-late", ["low"], "low")]];
const thread = { model: "fake-model", effort: null, mode: "default", approval: "never", sandbox: "workspaceWrite" };
const MODES = new Set(["plan", "code", "custom", "default", "execute", "pair_programming"]);
const settingsNow = () => ({
  model: thread.model, effort: thread.effort, approvalPolicy: thread.approval, sandboxPolicy: { type: thread.sandbox, networkAccess: true },
  collaborationMode: { mode: thread.mode, settings: { model: thread.model, reasoning_effort: thread.effort, developer_instructions: null } },
});

/** What the journal keeps of a request besides its method. */
function seen(msg) {
  if (msg.method === "turn/start")
    return { input: msg.params?.input, model: msg.params?.model, effort: msg.params?.effort, runs: { model: msg.params?.model ?? thread.model, effort: msg.params?.effort ?? thread.effort, mode: thread.mode }, permissions: { approval: thread.approval, sandbox: thread.sandbox } };
  if (["thread/resume", "thread/settings/update", "model/list", "turn/interrupt", "thread/compact/start"].includes(msg.method)) return { params: msg.params };
  return {};
}

function listModels(msg) {
  const page = msg.params?.cursor === "page-2" ? 1 : 0;
  reply(msg.id, { data: MODELS[page], nextCursor: page === 0 ? "page-2" : null });
}

function updateSettings(msg) {
  const { model: name, effort, collaborationMode: cm, approvalPolicy, sandboxPolicy } = msg.params ?? {};
  if ((approvalPolicy !== undefined || sandboxPolicy !== undefined) && DIE_PERMISSION && existsSync(DIE_PERMISSION)) {
    rmSync(DIE_PERMISSION, { force: true });
    journal({ ev: "diedPermission", params: msg.params });
    process.exit(3);
  }
  if ((approvalPolicy !== undefined || sandboxPolicy !== undefined) && DIE_PERMISSION_AFTER_BOUND && existsSync(DIE_PERMISSION_AFTER_BOUND)) {
    rmSync(DIE_PERMISSION_AFTER_BOUND, { force: true });
    const late = setTimeout(() => { journal({ ev: "diedPermissionAfterBound", params: msg.params }); process.exit(3); }, 10_500);
    late.unref(); return;
  }
  if ((approvalPolicy !== undefined || sandboxPolicy !== undefined) && REFUSE_PERMISSION && existsSync(REFUSE_PERMISSION)) {
    rmSync(REFUSE_PERMISSION, { force: true });
    return void write({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "permission write refused" } });
  }
  if (name === "fake-refused") return void write({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: `invalid thread settings override: ${name} is not available here` } });
  if (cm) {
    if (!MODES.has(cm.mode)) return void write({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: `Invalid request: unknown variant \`${cm.mode}\`` } });
    thread.mode = cm.mode;
    thread.model = cm.settings?.model ?? thread.model;
    thread.effort = cm.settings?.reasoning_effort ?? null;
  }
  if (name !== undefined) thread.model = name;
  if (effort !== undefined) thread.effort = effort;
  if (LATE_PERMISSION_ERROR && existsSync(LATE_PERMISSION_ERROR)) {
    rmSync(LATE_PERMISSION_ERROR, { force: true });
    const late = setTimeout(() => write({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "late permission refusal" } }), 10_500);
    late.unref(); return;
  }
  if (approvalPolicy !== undefined) thread.approval = approvalPolicy;
  if (sandboxPolicy?.type !== undefined) thread.sandbox = sandboxPolicy.type;
  if ((approvalPolicy !== undefined || sandboxPolicy !== undefined) && AMBIGUOUS_PERMISSION_ERROR && existsSync(AMBIGUOUS_PERMISSION_ERROR)) {
    rmSync(AMBIGUOUS_PERMISSION_ERROR, { force: true });
    notify("thread/settings/updated", { threadId: THREAD, threadSettings: settingsNow() });
    return void write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "permission write failed after apply" } });
  }
  if (LATE_PERMISSION && existsSync(LATE_PERMISSION)) { rmSync(LATE_PERMISSION, { force: true }); const late = setTimeout(() => reply(msg.id, {}), 10_500); late.unref(); return; }
  if (LATE_MODEL && existsSync(LATE_MODEL)) { rmSync(LATE_MODEL, { force: true }); const late = setTimeout(() => reply(msg.id, {}), 10_500); late.unref(); return; }
  const answer = () => { reply(msg.id, {}); notify("thread/settings/updated", { threadId: THREAD, threadSettings: settingsNow() }); };
  if (HOLD_SETTINGS && existsSync(HOLD_SETTINGS)) {
    const held = setInterval(() => { if (!existsSync(HOLD_SETTINGS)) { clearInterval(held); answer(); } }, 25);
    held.unref(); return;
  }
  answer();
}

const CRASH = logPath ? `${logPath}.crash` : undefined;
const HOLD_SETTINGS = logPath ? `${logPath}.hold-settings` : undefined;
const LATE_MODEL = logPath ? `${logPath}.late-model` : undefined;
const LATE_PERMISSION = logPath ? `${logPath}.late-permission` : undefined;
const LATE_PERMISSION_ERROR = logPath ? `${logPath}.late-permission-error` : undefined;
const DIE_PERMISSION = logPath ? `${logPath}.die-permission` : undefined;
const DIE_PERMISSION_AFTER_BOUND = logPath ? `${logPath}.die-permission-after-bound` : undefined;
const REFUSE_PERMISSION = logPath ? `${logPath}.refuse-permission` : undefined;
const AMBIGUOUS_PERMISSION_ERROR = logPath ? `${logPath}.ambiguous-permission-error` : undefined;
if (CRASH) setInterval(() => {
  if (!existsSync(CRASH)) return;
  rmSync(CRASH, { force: true });
  journal({ ev: "died" });
  process.exit(3);
}, 50).unref();

function endTurn(turnId, status) {
  notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status } });
}

function reportUsage(turnId) {
  const tokens = (total) => ({ totalTokens: total, inputTokens: total - 10, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 0 });
  notify("thread/tokenUsage/updated", { threadId: THREAD, turnId, tokenUsage: { total: tokens(5000), last: tokens(1000 + turnSeq), modelContextWindow: 258400 } });
}

function compact(msg) {
  reply(msg.id, {});
  if (held !== undefined) {
    endTurn(held, "interrupted");
    held = undefined;
  }
  // Its own id space, so turn numbers (and the usage they report) still count turn/start only.
  const turnId = `compact_${++compactSeq}`;
  const item = (method, it) => notify(method, { threadId: THREAD, turnId, item: it, startedAtMs: Date.now() });
  notify("turn/started", { threadId: THREAD, turn: { id: turnId, status: "inProgress" } });
  item("item/started", { type: "reasoning", id: `r_${turnId}`, summary: [], content: [] });
  item("item/started", { type: "contextCompaction", id: `c_${turnId}` });
  item("item/completed", { type: "contextCompaction", id: `c_${turnId}` });
  endTurn(turnId, "completed");
}

function onMessage(msg) {
  journal({ ev: "recv", method: msg.method, id: msg.id, ...seen(msg) });
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "fake-skills", codexHome: process.env.CODEX_HOME ?? null });
    notify("mcpServer/startupStatus/updated", { name: "cotal", status: "ready" });
  } else if (msg.method === "account/read") reply(msg.id, { account: { type: "fake" }, requiresOpenaiAuth: true });
  else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    if (msg.method === "thread/resume" && msg.params?.threadId !== THREAD) {
      return void write({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "thread not found" } });
    }
    thread.mode = "default";
    thread.approval = "never";
    thread.sandbox = "workspaceWrite";
    reply(msg.id, { thread: { id: THREAD }, model: thread.model, reasoningEffort: thread.effort, approvalPolicy: thread.approval, sandbox: { type: thread.sandbox, networkAccess: true } });
  }
  else if (msg.method === "skills/list") reply(msg.id, { data: [{ cwd, skills: SKILLS, errors: [] }] });
  // The native controls' reads, as codex-cli 0.172.0 answers them for this thread.
  else if (msg.method === "mcpServerStatus/list") reply(msg.id, { data: [{ name: "cotal", runtimeStatus: "connected", tools: { cotal_dm: {}, cotal_send: {} }, toolsError: null, authStatus: "bearerToken", httpOrigin: "http://127.0.0.1:1" }], nextCursor: null });
  else if (msg.method === "config/read") reply(msg.id, { config: { mcp_servers: { cotal: { url: "http://127.0.0.1:1/mcp", enabled: true } } }, origins: { "mcp_servers.cotal.url": { name: { type: "sessionFlags" }, version: "x" } }, layers: null });
  else if (msg.method === "thread/read") reply(msg.id, { thread: { id: THREAD, name: null, preview: "first words", status: { type: "idle" }, updatedAt: 1796113493 } });
  else if (msg.method === "thread/list") reply(msg.id, { data: [], nextCursor: null });
  else if (msg.method === "plugin/installed") reply(msg.id, { marketplaces: [], marketplaceLoadErrors: [] });
  else if (msg.method === "model/list") listModels(msg);
  else if (msg.method === "thread/settings/update") updateSettings(msg);
  else if (msg.method === "thread/compact/start") compact(msg);
  else if (msg.method === "turn/start") {
    const turnId = `turn_${++turnSeq}`;
    reply(msg.id, { turn: { id: turnId, status: "inProgress" } });
    notify("turn/started", { threadId: THREAD, turn: { id: turnId, status: "inProgress" } });
    const text = (msg.params?.input ?? []).map((i) => i?.text ?? "").join("\n");
    if (text.includes("TUI-PLAN")) {
      thread.mode = "plan";
      notify("thread/settings/updated", { threadId: THREAD, threadSettings: settingsNow() });
    }
    if (text.includes("HOLD-OPEN")) held = turnId;
    else if (text.includes("RACE-END")) racing = turnId;
    else {
      reportUsage(turnId);
      endTurn(turnId, "completed");
    }
  } else if (msg.method === "turn/interrupt") {
    if (racing !== undefined && msg.params?.turnId === racing) {
      write({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "no active turn to interrupt" } });
      endTurn(racing, "completed");
      racing = undefined;
      return;
    }
    if (held === undefined || msg.params?.turnId !== held) return void write({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "no active turn to interrupt" } });
    const turnId = held;
    held = undefined;
    reply(msg.id, {});
    endTurn(turnId, "interrupted");
  } else if (msg.id !== undefined) reply(msg.id, {});
}

process.stdin.resume();
await new Promise(() => {});
