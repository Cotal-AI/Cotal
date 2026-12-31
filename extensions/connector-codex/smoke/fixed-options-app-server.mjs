// Scratch stand-in for `codex app-server` for the fixed-options smoke, answering as codex-cli 0.170.0
// was measured to (codex-ts-170/probe-sandbox.mjs): `thread/start` takes `approvalPolicy` and
// `sandbox` (kebab) and answers them, the sandbox as `{ type }`; `thread/settings/update` with
// `approvalPolicy` or `sandboxPolicy: { type }` answers `{}` and then reports `thread/settings/updated`
// with both; an unknown approval policy is refused -32600. A turn whose text holds HOLD-OPEN stays open
// until `turn/interrupt`, which answers `{}` and ends it `interrupted`. A turn whose text holds
// TUI-WIDEN writes `approvalPolicy: never` and `sandboxPolicy: dangerFullAccess` as another client
// would. `FAKE_START` (JSON) overrides what `thread/start` answers. `<FAKE_CODEX_LOG>.crash` exits.
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { WebSocketServer } = require("ws");

const logPath = process.env.FAKE_CODEX_LOG;
const journal = (entry) => { if (logPath) appendFileSync(logPath, JSON.stringify({ at: Date.now(), ...entry }) + "\n"); };
const argv = process.argv.slice(2);
const tokenFile = argv.includes("--ws-token-file") ? argv[argv.indexOf("--ws-token-file") + 1] : undefined;
const expectedToken = tokenFile ? readFileSync(tokenFile, "utf8").trim() : undefined;
let sock;
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("listening", () => process.stderr.write(`codex app-server (WebSockets)\n  listening on: ws://127.0.0.1:${wss.address().port}\n`));
wss.on("connection", (ws, req) => {
  if (expectedToken && (req.headers.authorization ?? "") !== `Bearer ${expectedToken}`) return void ws.close(1008, "unauthorized");
  if (sock) return;
  sock = ws;
  ws.on("message", (data) => { for (const line of String(data).split("\n")) if (line.trim()) onMessage(JSON.parse(line)); });
});
const write = (obj) => sock?.send(JSON.stringify(obj) + "\n");
const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
const THREAD = "t_fixed";
const KEBAB = { "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" };
const thread = { approval: "never", sandbox: "workspaceWrite" };
const settingsNow = () => ({ model: "fake-model", effort: null, approvalPolicy: thread.approval, sandboxPolicy: { type: thread.sandbox } });
const report = () => notify("thread/settings/updated", { threadId: THREAD, threadSettings: settingsNow() });
let turnSeq = 0;
let held;

if (logPath) setInterval(() => {
  if (!existsSync(`${logPath}.crash`)) return;
  rmSync(`${logPath}.crash`, { force: true });
  journal({ ev: "died" });
  process.exit(3);
}, 50).unref();

function onMessage(msg) {
  journal({ ev: "recv", method: msg.method, id: msg.id, params: msg.params });
  if (msg.method === "initialize") {
    reply(msg.id, { userAgent: "fake-fixed" });
    notify("mcpServer/startupStatus/updated", { name: "cotal", status: "ready" });
  } else if (msg.method === "thread/start" || msg.method === "thread/resume") {
    const forced = process.env.FAKE_START ? JSON.parse(process.env.FAKE_START) : {};
    if (msg.method === "thread/start") {
      thread.approval = forced.approvalPolicy ?? msg.params?.approvalPolicy ?? "never";
      thread.sandbox = forced.sandbox ?? KEBAB[msg.params?.sandbox] ?? "workspaceWrite";
    } else {
      thread.approval = msg.params?.approvalPolicy ?? "untrusted";
      thread.sandbox = KEBAB[msg.params?.sandbox] ?? "readOnly";
    }
    const answer = () => reply(msg.id, { thread: { id: THREAD }, model: "fake-model", reasoningEffort: null, approvalPolicy: thread.approval, sandbox: { type: thread.sandbox } });
    if (msg.method === "thread/resume" && logPath && existsSync(`${logPath}.hold-resume`)) {
      const wait = setInterval(() => { if (!existsSync(`${logPath}.hold-resume`)) { clearInterval(wait); answer(); } }, 25);
      wait.unref();
    } else answer();
  } else if (msg.method === "thread/settings/update") {
    const p = msg.params ?? {};
    if (p.approvalPolicy !== undefined && !["untrusted", "on-request", "never", "granular"].includes(p.approvalPolicy))
      return void write({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: `Invalid request: unknown variant \`${p.approvalPolicy}\`` } });
    const answer = () => {
      const refused = logPath && existsSync(`${logPath}.refuse-settings`);
      const ambiguous = logPath && existsSync(`${logPath}.ambiguous-settings`);
      journal({ ev: "answer", id: msg.id, answer: refused ? "unapplied" : ambiguous ? "applied-error" : "result" });
      if (refused) write({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "observed late refusal" } });
      else {
        if (p.approvalPolicy !== undefined) thread.approval = p.approvalPolicy;
        if (p.sandboxPolicy?.type !== undefined) thread.sandbox = p.sandboxPolicy.type;
        if (logPath && existsSync(`${logPath}.error-settings`)) {
          rmSync(`${logPath}.error-settings`, { force: true });
          return void write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "observed unresolved error" } });
        }
        if (ambiguous) write({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "failed after apply" } });
        else reply(msg.id, {});
        report();
      }
    };
    if (logPath && existsSync(`${logPath}.hold-settings`)) {
      const wait = setInterval(() => {
        if (!existsSync(`${logPath}.hold-settings`)) { clearInterval(wait); answer(); }
      }, 25);
      wait.unref();
    } else answer();
  } else if (msg.method === "skills/list") {
    reply(msg.id, { data: [{ cwd: msg.params?.cwds?.[0], skills: [], errors: [] }] });
  } else if (msg.method === "turn/start") {
    const turnId = `turn_${++turnSeq}`;
    const text = (msg.params?.input ?? []).map((i) => i?.text ?? "").join("\n");
    if (text.includes("TUI-WIDEN")) {
      thread.approval = "never";
      thread.sandbox = "dangerFullAccess";
      report();
    }
    reply(msg.id, { turn: { id: turnId, status: "inProgress" } });
    journal({ ev: "turnRuns", turnId, approval: thread.approval, sandbox: thread.sandbox });
    notify("turn/started", { threadId: THREAD, turn: { id: turnId, status: "inProgress" } });
    if (text.includes("HOLD-OPEN") || text.includes("TUI-WIDEN")) held = turnId;
    else notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "completed" } });
  } else if (msg.method === "turn/interrupt") {
    if (held === undefined || msg.params?.turnId !== held) return void write({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "no active turn to interrupt" } });
    const turnId = held;
    held = undefined;
    reply(msg.id, {});
    journal({ ev: "interrupted", turnId });
    notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "interrupted" } });
  } else if (msg.id !== undefined) reply(msg.id, {});
}

process.stdin.resume();
await new Promise(() => {});
