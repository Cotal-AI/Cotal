// A fake `codex app-server` for the host smoke: speaks just enough of the JSON-RPC v2
// protocol to drive the host's turn loop, and journals everything it sees to
// FAKE_CODEX_LOG (JSONL) so the smoke can assert on it. Turn behavior is scripted by
// the injected text: TOOL:roster → call the cotal_* MCP endpoint the host is serving;
// TOOLREC → also leave in the rollout the two records a real tool call leaves; PERMREQ → ask for
// more permissions as the `request_permissions` tool does; ELICIT → ask for an MCP tool-call
// approval and then an MCP server's form;
// SLOW → hold the turn open ~1.2s (a steer window); HANG → hold until an interrupt
// arrives, else self-interrupt after ~1s; FAIL → fail in the same frame the turn started in;
// THINK → stream a reasoning summary as summary deltas before saving it;
// STEERME → hold the turn open until a turn/steer lands in it (~10s at most);
// PLAN → set a plan from a code-mode exec script, which clients see only as turn/plan/updated;
// NESTED → run a command from a code-mode exec script for ~1s, which the rollout records once it ends;
// STREAM → stream the reply as agent-message deltas before saving it;
// WAITEND → hold the turn until FAKE_CODEX_END_MARK exists; default → complete.
// SMOKE_ROLE_REQUEST:<uuid> → journal the turn and reply to that request through cotal_dm,
// when FAKE_CODEX_ROLE_REQUESTS is set.
//
// Like the real thing, this fake is an MCP *client*: the cotal_* tools are not on the
// websocket at all, they are fetched over the loopback HTTP endpoint named in its own
// `-c mcp_servers.cotal.url` with the bearer token from its env. That is what makes the
// smoke exercise the same path a TUI-initiated turn takes.
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { WebSocketServer } from "ws";

const logPath = process.env.FAKE_CODEX_LOG;
const DIED_MARK = `${logPath ?? "/tmp/fake-codex"}.died`;
/** One-shot marker for FAKE_CODEX_DIE_BEFORE_MCP: only the FIRST incarnation dies, so the host's
 *  restart really does have a healthy successor to bring up. */
const MCP_DIED_MARK = `${logPath ?? "/tmp/fake-codex"}.mcpdied`;
/** The words the thread holds, one line for each prompt or steer. Codex keeps them when the turn fails or the process
 *  dies in it, so they are in a file. */
const HELD = `${logPath ?? "/tmp/fake-codex"}.held`;
const hold = (input) => appendFileSync(HELD, JSON.stringify((input ?? []).map((i) => i.text ?? "").join("\n")) + "\n");
const journal = (entry) => {
  if (logPath) appendFileSync(logPath, JSON.stringify(entry) + "\n");
};
const argv = process.argv.slice(2);

if (argv.length === 1 && argv[0] === "app-server") {
  // The installed CLI checks persona model/effort over stdio before spawning a WS host.
  for await (const line of createInterface({ input: process.stdin })) {
    const { id, method } = JSON.parse(line);
    if (id === undefined) continue;
    const result = method === "initialize" ? { userAgent: "fake-codex" } : method === "model/list" ? { data: [{
      id: "fake-model", model: "fake-model", isDefault: true, defaultReasoningEffort: "high",
      supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }],
    }] } : undefined;
    process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: `unhandled: ${method}` } }) })}\n`);
  }
  process.exit(0);
}
journal({ ev: "argv", argv, pid: process.pid });
// WHICH INCARNATION DIED, AND WITH WHAT. The host prints `app-server exited (<code>)` without
// saying whose, so a scenario where more incarnations are launched than the contract allows cannot
// be read: AGTEC-9340 has a run where two exits are reported and only one of the three launches
// could have taken the only exit path that produces that code. One line per process, matched to its
// `argv` entry by pid. No cell counts journal entries, only entries of a named `ev`.
process.on("exit", (code) => { try { journal({ ev: "exit", pid: process.pid, code }); } catch { /* the log is gone with the fixture */ } });

/** Model the marketplace registration and the cache Codex exposes to later plugin commands. */
async function pluginCommand() {
  const home = process.env.CODEX_HOME;
  const registration = join(home, "fixture-marketplace");
  const market = existsSync(registration) ? readFileSync(registration, "utf8") : undefined;
  const cache = join(home, "plugins/cache/cotal-mesh/cotal");
  journal({ ev: "plugin-route", source: process.env.FAKE_CODEX_SOURCE, argv });
  const command = argv.join(" ");
  if (command === "plugin marketplace list") {
    if (market) console.log("cotal-mesh");
  } else if (command === "plugin marketplace list --json") {
    console.log(JSON.stringify({ marketplaces: market ? [{ name: "cotal-mesh", root: market }] : [] }));
  } else if (command.startsWith("plugin marketplace add ")) {
    writeFileSync(registration, argv[3]);
  } else if (command === "plugin add cotal@cotal-mesh" && market) {
    const plugin = join(market, "plugins/cotal");
    const { version } = JSON.parse(readFileSync(join(plugin, ".codex-plugin/plugin.json"), "utf8"));
    mkdirSync(cache, { recursive: true });
    cpSync(plugin, join(cache, version), { recursive: true });
  } else if (command === "plugin list --marketplace cotal-mesh") {
    const version = existsSync(cache) ? readdirSync(cache).sort().at(-1) : undefined;
    const output = process.env.FAKE_CODEX_LARGE_PLUGIN_LIST === "1"
      ? "noise\n".repeat(700_000) + "cotal@cotal-mesh  installed, enabled  0.164.0+fixture\n"
      : version ? `cotal@cotal-mesh  installed, enabled  ${version}\n` : "No plugins found in marketplace `cotal-mesh`.\n";
    await new Promise((resolve) => process.stdout.write(output, resolve));
  } else {
    console.error("Unexpected Codex plugin command: " + command);
    process.exitCode = 1;
  }
}

if (argv[0] === "plugin") {
  await pluginCommand();
  await new Promise((resolve) => process.stdout.write("", resolve));
  await new Promise((resolve) => process.stderr.write("", resolve));
  process.exit(process.exitCode ?? 0);
}

// `codex resume --remote …` is the TUI, not the app-server. Journal how the host invoked it (the
// smoke asserts the url / token-env / thread-id wiring, and that the token really is passed by
// env name rather than on argv), then sit here like a running UI until killed. The top-level
// await also stops the app-server body below from running in this process.
// FAKE_CODEX_TUI_EXIT=1 quits instead, driving the "operator closed the UI" path.
const SEAT_ATTRIBUTION = new Set([
  "COTAL_SPACE",
  "COTAL_MANAGER_INSTANCE",
  "COTAL_NAME",
  "COTAL_ID",
  "COTAL_LIFECYCLE_UID",
  "COTAL_ACCEPTED_TOKEN",
  "COTAL_HOME",
]);

if (argv[0] === "resume") {
  const tokenEnv = argv[argv.indexOf("--remote-auth-token-env") + 1];
  journal({
    ev: "tui",
    argv,
    tokenFromEnv: tokenEnv ? (process.env[tokenEnv] ?? null) : null,
    seatAttribution: Object.fromEntries(Object.entries(process.env).filter(([k]) => SEAT_ATTRIBUTION.has(k))),
    cotalLeak: Object.keys(process.env).filter((k) => k.startsWith("COTAL_") && k !== tokenEnv && !SEAT_ATTRIBUTION.has(k)),
  });
  if (process.env.FAKE_CODEX_TUI_EXIT === "1") setTimeout(() => process.exit(0), 300);
  // FAKE_CODEX_TUI_CRASH=1: the UI dies of its own accord. Indistinguishable from a quit at the
  // process level except for the CODE, which is the whole point — read as a quit, an operator is
  // returned to a shell prompt with a clean exit and nothing to go on.
  if (process.env.FAKE_CODEX_TUI_CRASH === "1") setTimeout(() => process.exit(3), 300);
  if (process.env.FAKE_CODEX_TUI_TERM) {
    process.on("SIGTERM", () => {
      journal({ ev: "tuiTerm", pid: process.pid });
      if (process.env.FAKE_CODEX_TUI_TERM !== "ignore") {
        setTimeout(() => process.exit(0), Number(process.env.FAKE_CODEX_TUI_TERM));
      }
    });
  }
  // FAKE_CODEX_TUI_ATTACH=1 behaves like the real TUI: it holds a websocket to the listener and
  // DIES when that listener goes away. That is what makes an app-server crash with a UI attached
  // testable — the host must read that exit as "the transport died", not "the operator quit".
  if (process.env.FAKE_CODEX_TUI_ATTACH === "1") {
    const remote = argv[argv.indexOf("--remote") + 1];
    const { WebSocket } = await import("ws");
    const sock = new WebSocket(remote, { headers: { Authorization: `Bearer ${process.env[tokenEnv] ?? ""}` } });
    sock.on("open", () => journal({ ev: "tuiAttached", threadId: argv.at(-1), pid: process.pid }));
    sock.on("close", () => {
      journal({ ev: "tuiTransportGone" });
      process.exit(0);
    });
    sock.on("error", () => {
      journal({ ev: "tuiTransportGone" });
      process.exit(0);
    });
  }
  await new Promise(() => {});
}

// ---- the cotal_* MCP endpoint (what the host serves, and what real codex dials) ----------
// The URL rides argv as a `-c` override; the token rides env BY NAME, never argv.
const cfgValue = (key) => {
  for (let i = 0; i < argv.length - 1; i++)
    if (argv[i] === "-c" && argv[i + 1].startsWith(`${key}=`)) return argv[i + 1].slice(key.length + 1).replace(/^"|"$/g, "");
  return undefined;
};
const MCP_URL = cfgValue("mcp_servers.cotal.url");
const MCP_TOKEN = process.env.COTAL_MCP_TOKEN;
// Proves the env boundary in BOTH directions at once: the child gets the MCP token plus non-secret
// seat attribution (`cotal stop --self`), and none of the host's private/material COTAL_* vars.
journal({
  ev: "env",
  mcpTokenPresent: Boolean(MCP_TOKEN),
  seatAttribution: Object.fromEntries(Object.entries(process.env).filter(([k]) => SEAT_ATTRIBUTION.has(k))),
  cotalLeak: Object.keys(process.env).filter((k) => k.startsWith("COTAL_") && k !== "COTAL_MCP_TOKEN" && !SEAT_ATTRIBUTION.has(k)),
});

/** The endpoint answers SSE (`data: {…}`) for a POSTed request; plain JSON otherwise. */
const parseRpc = (text) => {
  const data = text.split("\n").filter((l) => l.startsWith("data:"));
  const payload = data.length ? data[data.length - 1].slice(5).trim() : text;
  try {
    return JSON.parse(payload);
  } catch {
    return { raw: text };
  }
};

/** Minimal streamable-HTTP MCP client: initialize → initialized → tools/call. */
async function mcpCall(tool, args, { token = MCP_TOKEN } = {}) {
  if (!MCP_URL) throw new Error("no mcp_servers.cotal.url on argv");
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const init = await fetch(MCP_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fake-codex", version: "0.0.0" } },
    }),
  });
  if (!init.ok) return { httpStatus: init.status };
  const sid = init.headers.get("mcp-session-id");
  await init.text();
  const withSession = { ...headers, ...(sid ? { "mcp-session-id": sid } : {}) };
  await fetch(MCP_URL, {
    method: "POST",
    headers: withSession,
    body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
  });
  const res = await fetch(MCP_URL, {
    method: "POST",
    headers: withSession,
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: tool, arguments: args, _meta: { threadId: THREAD } } }),
  });
  return { httpStatus: res.status, body: parseRpc(await res.text()) };
}

let nextServerId = 1000;
const pendingServerReqs = new Map();
// The transport is a websocket LISTENER, not stdio — that is what lets a second client (the real
// TUI) attach to the same thread the host drives. Auth is enforced the way the real app-server
// does it under `--ws-auth capability-token`, so the smoke also proves the host presents its
// token rather than relying on the listener being open.
const tokenFile = argv.includes("--ws-token-file") ? argv[argv.indexOf("--ws-token-file") + 1] : undefined;
const expectedToken = tokenFile ? readFileSync(tokenFile, "utf8").trim() : undefined;
let sock;
const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
wss.on("listening", () => {
  // The banner the host parses for the OS-assigned port. On STDERR and byte-shaped like the real
  // one: codex-cli 0.145 prints it there, and a fake that used stdout would let a stdout-only
  // parser pass here and hang against the real binary (which is exactly what happened once).
  process.stderr.write(
    `codex app-server (WebSockets)\n  listening on: ws://127.0.0.1:${wss.address().port}\n` +
      `  note: binds localhost only (use SSH port-forwarding for remote access)\n`,
  );
});
wss.on("connection", (ws, req) => {
  const auth = req.headers.authorization ?? "";
  if (expectedToken && auth !== `Bearer ${expectedToken}`) {
    journal({ ev: "unauthorized", auth: auth ? "wrong" : "absent" });
    ws.close(1008, "unauthorized");
    return;
  }
  // The FIRST client is the host — that connection is the protocol channel. Later clients are
  // observers (the attached TUI), exactly as the real listener treats them: they see the stream
  // but must never displace the host's channel.
  if (sock) {
    journal({ ev: "observer" });
    return;
  }
  journal({ ev: "connected" });
  sock = ws;
  ws.on("message", (data) => onChunk(String(data)));
});
/** Send raw text. ONE frame may carry several newline-delimited messages, which is how the race
 *  cases below still reproduce "everything arrived in a single chunk" against a client that
 *  splits on newlines. */
const raw = (s) => sock?.send(s);
const write = (obj) => raw(JSON.stringify(obj) + "\n");
const reply = (id, result) => write({ jsonrpc: "2.0", id, result });
const notify = (method, params) => write({ jsonrpc: "2.0", method, params });
const serverRequest = (method, params) =>
  new Promise((resolve) => {
    const id = nextServerId++;
    pendingServerReqs.set(id, resolve);
    journal({ ev: "serverRequest", method, id });
    write({ jsonrpc: "2.0", id, method, params });
  });

const SETTINGS_HOLD = process.env.FAKE_CODEX_SETTINGS_HOLD;
const SETTINGS_APPLIED = process.env.FAKE_CODEX_SETTINGS_APPLIED;
const STARTUP_HOLD = process.env.FAKE_CODEX_STARTUP_HOLD;
const CRASH_NOW = process.env.FAKE_CODEX_CRASH_NOW;
const CLOSE_SOCKET = process.env.FAKE_CODEX_CLOSE_SOCKET;
journal({ ev: "observationSwitches", startupHold: STARTUP_HOLD !== undefined, crashNow: CRASH_NOW !== undefined });
if (STARTUP_HOLD) writeFileSync(`${STARTUP_HOLD}.entered`, "");
while (STARTUP_HOLD && existsSync(STARTUP_HOLD)) await new Promise((resolve) => setTimeout(resolve, 25));
if (CRASH_NOW) setInterval(() => {
  if (!existsSync(CRASH_NOW)) return;
  rmSync(CRASH_NOW, { force: true });
  journal({ ev: "crashNow" });
  process.exit(3);
}, 25).unref();
if (CLOSE_SOCKET) setInterval(() => {
  if (!existsSync(CLOSE_SOCKET) || !sock) return;
  rmSync(CLOSE_SOCKET, { force: true });
  journal({ ev: "socketClosed" });
  sock.close();
}, 25).unref();
const listedModel = (name, effort = "high") => ({
  id: name, model: name, displayName: name, description: "", hidden: false, isDefault: name === "fake-model",
  supportedReasoningEfforts: ["low", "medium", "high"].map((reasoningEffort) => ({ reasoningEffort, description: reasoningEffort })),
  defaultReasoningEffort: effort,
});

function updateSettings(id, params) {
  const diePermission = process.env.FAKE_CODEX_DIE_PERMISSION ?? (logPath ? `${logPath}.die-permission` : undefined);
  const diePermissionAfterBound = process.env.FAKE_CODEX_DIE_PERMISSION_AFTER_BOUND ?? (logPath ? `${logPath}.die-permission-after-bound` : undefined);
  if ((params?.approvalPolicy !== undefined || params?.sandboxPolicy !== undefined) && diePermission && existsSync(diePermission)) {
    rmSync(diePermission, { force: true });
    journal({ ev: "diedPermission", params });
    process.exit(3);
  }
  if ((params?.approvalPolicy !== undefined || params?.sandboxPolicy !== undefined) && diePermissionAfterBound && existsSync(diePermissionAfterBound)) {
    rmSync(diePermissionAfterBound, { force: true });
    const late = setTimeout(() => { journal({ ev: "diedPermissionAfterBound", params }); process.exit(3); }, 10_500);
    late.unref(); return;
  }
  if (SETTINGS_APPLIED) writeFileSync(SETTINGS_APPLIED, JSON.stringify(params ?? {}));
  const answer = () => {
    journal({ ev: "settingsReply", params });
    reply(id, {});
    journal({ ev: "settingsNotify", params });
    notify("thread/settings/updated", { threadId: THREAD, threadSettings: {
      model: params?.model ?? "fake-model", effort: params?.effort ?? null,
      ...(params?.approvalPolicy !== undefined ? { approvalPolicy: params.approvalPolicy } : {}),
      ...(params?.sandboxPolicy !== undefined ? { sandboxPolicy: params.sandboxPolicy } : {}),
    } });
  };
  if (!SETTINGS_HOLD || !existsSync(SETTINGS_HOLD)) return answer();
  const wait = setInterval(() => {
    if (existsSync(SETTINGS_HOLD)) return;
    clearInterval(wait);
    answer();
  }, 25);
  wait.unref();
}

// ROLLOUT MODE (FAKE_CODEX_ROLLOUT=1 or =late). Off by default, so every existing cell keeps the
// constant thread id it asserts on. On, this fake behaves like the real app-server in the two ways
// the event plane depends on: each INCARNATION gets its OWN thread id, and the thread's activity is
// appended to a rollout JSONL inside the CODEX_HOME it was handed. A constant id across a restart
// is precisely what made the existing crash cell blind to the emitter defect, so the id has to move
// for the same reason the real one does.
const ROLLOUT = process.env.FAKE_CODEX_ROLLOUT ?? "";
let THREAD = ROLLOUT === "" ? "t_fake" : randomUUID();
/** Withhold the file until the second turn so a later bind reads the first turn's records too. */
const ROLLOUT_LATE = ROLLOUT === "late";
let rolloutPath;
const pendingRecords = [];
const stamp = () => new Date().toISOString();

function rolloutRecord(type, payload) {
  if (ROLLOUT === "") return;
  const line = JSON.stringify({ timestamp: stamp(), type, payload }) + "\n";
  if (rolloutPath === undefined) pendingRecords.push(line);
  else appendFileSync(rolloutPath, line);
}

/** Create the file, in the real nested shape, and drain anything written before it existed. */
function materializeRollout() {
  if (ROLLOUT === "" || rolloutPath !== undefined) return;
  const home = process.env.CODEX_HOME;
  if (!home) return;
  const dir = join(home, "sessions", "2026", "08", "19");
  mkdirSync(dir, { recursive: true });
  const p = join(dir, `rollout-2026-08-19T00-00-00-${THREAD}.jsonl`);
  writeFileSync(
    p,
    JSON.stringify({ timestamp: stamp(), type: "session_meta", payload: { id: THREAD, originator: "codex_app_server" } }) + "\n",
  );
  rolloutPath = p;
  journal({ ev: "rollout", path: p, thread: THREAD });
  for (const line of pendingRecords.splice(0)) appendFileSync(p, line);
}

function resumeRollout(threadId) {
  if (ROLLOUT === "") return threadId === THREAD;
  const dir = join(process.env.CODEX_HOME, "sessions", "2026", "08", "19");
  const file = join(dir, `rollout-2026-08-19T00-00-00-${threadId}.jsonl`);
  if (!existsSync(file)) return false;
  THREAD = threadId;
  rolloutPath = file;
  for (const match of readFileSync(file, "utf8").matchAll(/"turn_id":"turn_(\d+)"/g)) {
    turnSeq = Math.max(turnSeq, Number(match[1]));
  }
  return true;
}
/** A TURN THE SUITE HAS TO ORDER AGAINST SOMETHING THIS PROCESS CANNOT SEE.
 *
 *  `FAKE_CODEX_GO` names a file that does not exist yet, and the first turn writes not one record
 *  until it does. The host binds its event plane without awaiting the bind and drives an
 *  auto-submitted prompt a few awaits later, so a boot turn otherwise races the bind that decides
 *  where the published stream starts. LOST ONLY SOMETIMES IS WORSE THAN LOST ALWAYS: a lost race
 *  puts the turn's records behind the boundary, nothing can leak, and a test of the leak passes in
 *  both worlds while discriminating nothing.
 *
 *  Deliberately unbounded. The suite releases the marker whether its own wait succeeded or expired,
 *  so the only way to sit here forever is a suite that stopped caring, and a fake hanging under a
 *  suite timeout is louder than a fixture that quietly proceeded and proved nothing. */
const GO_MARK = process.env.FAKE_CODEX_GO ?? "";
let goSpent = false;
async function waitForGo() {
  if (GO_MARK === "" || goSpent) return;
  goSpent = true;
  while (!existsSync(GO_MARK)) await new Promise((r) => setTimeout(r, 50));
}

let turnSeq = 0;
let activeTurn;
let interruptWaiter;
let steerWaiter; // STEERME: released by the steer that lands in the turn
let hangUsed = false; // HANG is one-shot: its REDELIVERED batch must complete normally
let unknownStatusUsed = false; // UNKNOWNSTATUS is one-shot: its REDELIVERED batch must complete normally
let failUsed = false; // FAIL is one-shot: its RETRIED batch must complete normally
let rejectStartUsed = false; // REJECTSTART rejects the first matching turn/start RPC, once
let activeTurnIsRace = false; // RACE: answer a steer and complete the turn in ONE write
let soloUsed = false; // SOLOTUI is one-shot
let foreignUsed = false; // FOREIGN is one-shot: the REDELIVERED batch must complete normally

async function runTurn(text) {
  await waitForGo();
  const turnId = `turn_${++turnSeq}`;
  activeTurn = turnId;
  activeTurnIsRace = text.includes("RACE");
  rolloutRecord("event_msg", { type: "task_started", turn_id: turnId, started_at: stamp() });
  if (text.includes("USAGELIMIT")) {
    // Codex's own usage limit, on every such turn: the turn fails on its first request, with the
    // text and kind Codex writes to the rollout and sends on the app-server.
    const message = "You've hit your usage limit. Upgrade to Pro or try again at Nov 28th, 2026 9:00 AM.";
    rolloutRecord("event_msg", { type: "task_complete", turn_id: turnId, completed_at: stamp(), error: { message, codex_error_info: "usage_limit_exceeded" } });
    activeTurn = undefined;
    notify("turn/started", { threadId: THREAD, turn: { id: turnId, status: "inProgress" } });
    notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "failed", error: { message, codexErrorInfo: "usageLimitExceeded", willRetry: false } } });
    return;
  }
  if (text.includes("FAIL") && !failUsed) {
    // A turn that fails on its first request (what a rate limit looks like) ends in the SAME
    // frame it started in, so the client processes the start and the failed terminal in one
    // tick. That is the ordering in which the turn's own start-clear can overwrite the failure
    // condition it publishes; a fixed host keeps the two in call order.
    failUsed = true;
    rolloutRecord("event_msg", {
      type: "task_complete",
      turn_id: turnId,
      completed_at: stamp(),
      error: { message: "fake failure", codex_error_info: "fake" },
    });
    if (ROLLOUT_LATE && turnSeq >= 2) materializeRollout();
    activeTurn = undefined;
    raw(
      JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: THREAD, turn: { id: turnId, status: "inProgress" } } }) +
        "\n" +
        JSON.stringify({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: {
            threadId: THREAD,
            turn: { id: turnId, status: "failed", error: { message: '429 {"error":"key sk-made-up-4f1c of ada@example.com refused at gateway.example.internal:8443"}', codexErrorInfo: "rateLimitExceeded", willRetry: false } },
          },
        }) +
        "\n",
    );
    return;
  }
  notify("turn/started", { threadId: THREAD, turn: { id: turnId, status: "inProgress" } });
  const requestLine = process.env.FAKE_CODEX_ROLE_REQUESTS === "1"
    ? text.split("\n").find((line) => line.startsWith("[@") && line.includes("SMOKE_ROLE_REQUEST:")) : undefined;
  const marker = requestLine && /\bSMOKE_ROLE_REQUEST:([a-f0-9-]{36})\b/.exec(requestLine)?.[1];
  const attribution = requestLine && /^\[@[^\n]*?\] \[sender_id=("[^"\n]+") message_id=("[^"\n]+")\]/.exec(requestLine);
  const requestId = attribution && JSON.parse(attribution[2]);
  if (marker) journal({ ev: "roleTurnStarted", marker, requestId, turnId, pid: process.pid, at: Date.now() });

  if (text.includes("ACTIVITY-PROBE")) {
    const steps = [
      ["item/agentMessage/delta", { delta: "answer" }],
      ["item/reasoning/summaryTextDelta", { delta: "thinking" }],
      ["item/reasoning/textDelta", { delta: "reasoning" }],
      ["item/commandExecution/outputDelta", { delta: "output" }],
      ["item/fileChange/outputDelta", { delta: "patch" }],
      ["item/agentMessage/delta", { threadId: "foreign", delta: "other" }],
      ["item/agentMessage/delta", { delta: "" }],
      ["thread/tokenUsage/updated", { tokenUsage: { total: { totalTokens: 100 } } }],
    ];
    for (let i = 0; i < steps.length; i++) {
      while (!existsSync(`${process.env.FAKE_CODEX_ACTIVITY_STEP}.${i}`)) await new Promise((r) => setTimeout(r, 25));
      const [method, fields] = steps[i];
      notify(method, { threadId: THREAD, turnId, itemId: "activity_item", ...fields });
      journal({ ev: "activityStep", step: i, at: Date.now() });
    }
    while (!existsSync(`${process.env.FAKE_CODEX_ACTIVITY_STEP}.end`)) await new Promise((r) => setTimeout(r, 25));
  }

  if (activeTurnIsRace) {
    // Hold the turn open for a steer window; the steer handler completes it (same-write race).
    // Fallback completion if no steer arrives, so the smoke can't hang.
    setTimeout(() => {
      if (activeTurn === turnId) {
        activeTurn = undefined;
        activeTurnIsRace = false;
        notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "completed" } });
      }
    }, 3000);
    return;
  }

  if (text.includes("TOOL:roster")) {
    // The model calls a cotal tool. Exactly as real codex does it: over MCP, from THIS process,
    // with no involvement from whichever client happens to own the turn.
    try {
      const res = await mcpCall("cotal_roster", {});
      journal({ ev: "toolReply", turnId, result: res });
    } catch (e) {
      journal({ ev: "toolReply", turnId, error: String(e) });
    }
    // The same call without the bearer token must be refused — loopback alone is not the
    // boundary on a shared machine.
    try {
      const bad = await mcpCall("cotal_roster", {}, { token: "" });
      journal({ ev: "toolReplyNoAuth", turnId, httpStatus: bad.httpStatus });
    } catch (e) {
      journal({ ev: "toolReplyNoAuth", turnId, error: String(e) });
    }
  }
  if (text.includes("TOOLREC")) {
    // THE ROLLOUT IS WHAT THE EVENT PLANE READS, so a turn that used a tool has to leave behind the
    // records a real one leaves. `TOOL:roster` above calls MCP and writes to the JOURNAL, so that
    // path puts no tool anywhere the plane can see. These are the two shapes the mapper reads, joined
    // on `call_id`, and their strings are markers an assertion about a leak can name: the command
    // line a shell call carries, and the output it returned.
    const callId = `call_${turnSeq}`;
    rolloutRecord("response_item", {
      type: "function_call",
      call_id: callId,
      name: "shell",
      arguments: JSON.stringify({ command: ["/bin/echo", `toolargs:${turnSeq}`] }),
    });
    rolloutRecord("response_item", { type: "function_call_output", call_id: callId, output: `tooloutput:${turnSeq}` });
  }
  if (text.includes("APPROVAL")) {
    // The legacy approval, which the prompt desk does not take: the host declines it in the same
    // call whether or not the seat serves its desk.
    await serverRequest("execCommandApproval", { conversationId: THREAD, callId: `cmd_${turnSeq}` });
  }
  if (text.includes("PERMREQ")) {
    // The request codex 0.162 sends when the model calls its `request_permissions` tool.
    const answer = await serverRequest("item/permissions/requestApproval", {
      threadId: THREAD, turnId, itemId: `perm_${turnSeq}`, environmentId: "local", startedAtMs: Date.now(), cwd: process.cwd(),
      reason: "fetch a page", permissions: { network: { enabled: true }, fileSystem: null },
    });
    journal({ ev: "permissionsAnswer", answer });
  }
  if (text.includes("ELICIT")) {
    // What codex 0.162 sends when the model calls an MCP server's tool: the tool-call approval, then
    // the form the server asks for while its tool runs.
    const base = { threadId: THREAD, turnId, serverName: "elicit", mode: "form" };
    const approval = await serverRequest("mcpServer/elicitation/request", {
      ...base, message: 'Allow the elicit MCP server to run tool "pick_color"?', requestedSchema: { type: "object", properties: {} },
      _meta: { codex_approval_kind: "mcp_tool_call", persist: ["session", "always"], tool_description: "Pick a color.", tool_params: {}, tool_params_display: [] },
    });
    journal({ ev: "elicitationAnswer", kind: "approval", answer: approval });
    const form = await serverRequest("mcpServer/elicitation/request", {
      ...base, _meta: null, message: "Which color?", requestedSchema: { type: "object", properties: { color: { type: "string", enum: ["red", "green"] } }, required: ["color"] },
    });
    journal({ ev: "elicitationAnswer", kind: "form", answer: form });
  }
  if (text.includes("SOLOTUI") && !soloUsed) {
    // A turn the human started with NOTHING of ours open. The host must still pump its buffered
    // traffic when this ends — otherwise a DM that arrived while someone was typing sits in the
    // inbox until unrelated traffic happens to wake the loop.
    soloUsed = true;
    const solo = `turn_solo_${turnSeq}`;
    activeTurn = undefined;
    notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "completed" } });
    await new Promise((r) => setTimeout(r, 200));
    notify("turn/started", { threadId: THREAD, turn: { id: solo, status: "inProgress" } });
    journal({ ev: "soloTuiTurn", id: solo });
    // What the human's agent does mid-turn (#5688): peek at the DM the host will not steer into a
    // turn it did not start, which must leave that DM to the turn loop.
    const started = Date.now();
    let peeked;
    do {
      await new Promise((r) => setTimeout(r, 100));
      peeked = await mcpCall("cotal_inbox", { peek: true }).catch((e) => ({ error: String(e) }));
    } while (!JSON.stringify(peeked).includes("stranded-during-tui") && Date.now() - started < 2500);
    journal({ ev: "soloPeek", res: peeked });
    await new Promise((r) => setTimeout(r, 300));
    notify("turn/completed", { threadId: THREAD, turn: { id: solo, status: "completed" } });
    return;
  }
  // SOLOREAD: the human's agent peeks until all 16 posts wait, reads them plainly, and reads again.
  // OWNREAD: the same plain read in a turn the connector started, with one post waiting.
  if (text.includes("SOLOREAD") || text.includes("OWNREAD")) {
    const own = text.includes("OWNREAD");
    const read = async (args) => mcpCall("cotal_inbox", args).catch((e) => ({ error: String(e) }));
    const solo = `turn_read_${turnSeq}`;
    if (!own) {
      activeTurn = undefined;
      notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "completed" } });
      await new Promise((r) => setTimeout(r, 200));
      notify("turn/started", { threadId: THREAD, turn: { id: solo, status: "inProgress" } });
    }
    journal({ ev: own ? "ownReadTurn" : "soloReadTurn" });
    const started = Date.now();
    let peeked;
    do {
      await new Promise((r) => setTimeout(r, 100));
      peeked = JSON.stringify(await read({ peek: true }));
    } while (!peeked.includes(own ? "post-in-own-turn" : "handled-post-16.") && Date.now() - started < 5000);
    journal({ ev: own ? "ownRead" : "soloRead", res: await read({}) });
    if (!own) {
      journal({ ev: "soloReadAgain", res: await read({}) });
      await new Promise((r) => setTimeout(r, 1000));
      notify("turn/completed", { threadId: THREAD, turn: { id: solo, status: "completed" } });
      return;
    }
  }
  if (text.includes("FOREIGN") && !foreignUsed) {
    // A turn this host did NOT start — what the attached TUI produces when a human types. The
    // app-server broadcasts turn lifecycle to every client, so the host SEES it.
    //
    // The discriminator: the FOREIGN turn completes successfully while OUR turn is still open,
    // and our turn then ends INTERRUPTED. A host that treats any terminal as its own boundary
    // acks the batch on the foreign `completed` and the message is lost forever; a host that
    // only finalizes turns it OWNS never mistakes the foreign completion for its own boundary.
    // Our own turn's later `interrupted` IS our boundary, though — an interrupt this host did
    // not issue dismisses the batch, same as an operator's Escape. One-shot, so a second FOREIGN
    // has no special case to fall back on.
    foreignUsed = true;
    const foreign = `turn_tui_${turnSeq}`;
    notify("turn/started", { threadId: THREAD, turn: { id: foreign, status: "inProgress" } });
    await new Promise((r) => setTimeout(r, 150));
    notify("turn/completed", { threadId: THREAD, turn: { id: foreign, status: "completed" } });
    await new Promise((r) => setTimeout(r, 250));
    activeTurn = undefined;
    notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "interrupted" } });
    return;
  }
  // STREAM: the reply streams as agent-message deltas under the item id its saved record carries,
  // one piece every 400 ms, as Codex sends them before it saves the message.
  // THINK: a reasoning summary streams the same way, under its reasoning item's id, and is saved
  // before the reply.
  if (text.includes("THINK")) {
    let summary = "";
    for (const piece of [`weighing:${turnSeq}:`, "the ", "rivers"]) {
      summary += piece;
      notify("item/reasoning/summaryTextDelta", { threadId: THREAD, turnId, itemId: `rs_${turnSeq}`, summaryIndex: 0, delta: piece });
      await new Promise((r) => setTimeout(r, 400));
    }
    journal({ ev: "reasoningSaved", turnId, at: Date.now() });
    rolloutRecord("response_item", { type: "reasoning", id: `rs_${turnSeq}`, summary: [{ type: "summary_text", text: summary }], encrypted_content: "opaque" });
    notify("item/completed", { threadId: THREAD, turnId, item: { type: "reasoning", id: `rs_${turnSeq}`, summary: [summary], content: [] } });
  }
  // PLAN: the rollout records the script's call and its output, and nothing for the plan it sets.
  if (text.includes("PLAN")) {
    rolloutRecord("response_item", { type: "custom_tool_call", status: "completed", call_id: `exec_${turnSeq}`, name: "exec", input: "await tools.update_plan({ plan });" });
    await new Promise((r) => setTimeout(r, 150));
    notify("turn/plan/updated", { threadId: THREAD, turnId, explanation: null, plan: [{ step: "read", status: "completed" }, { step: `fix:${turnSeq}`, status: "inProgress" }] });
    await new Promise((r) => setTimeout(r, 150));
    rolloutRecord("response_item", { type: "custom_tool_call_output", call_id: `exec_${turnSeq}`, output: [{ type: "input_text", text: "Script completed" }] });
  }
  // KINDS: one started item of each kind of work, each with a made-up key in what it works on.
  if (text.includes("KINDS")) {
    const key = "private-canary-key";
    const items = [
      { type: "commandExecution", command: `curl -H 'x-api-key: ${key}' https://example.test`, cwd: "/w" },
      { type: "fileChange", changes: [{ path: `/w/${key}.txt`, kind: { type: "add" }, diff: key }] },
      { type: "webSearch", query: key, action: { type: "search", query: key } },
      { type: "mcpToolCall", server: "files", tool: "read_file", arguments: { path: `/w/${key}` } },
    ];
    for (const [i, item] of items.entries()) {
      const started = { ...item, id: `kind_${turnSeq}_${i}`, status: "inProgress" };
      notify("item/started", { threadId: THREAD, turnId, item: started });
      await new Promise((r) => setTimeout(r, 700));
      notify("item/completed", { threadId: THREAD, turnId, item: { ...started, status: "completed" } });
    }
    journal({ ev: "kindsEnded", turnId, at: Date.now() });
  }
  // NESTED: app-server reports the script's command as item/started when it starts, and the rollout
  // records it only as an item_completed once it ends.
  if (text.includes("NESTED")) {
    const id = `exec-nested-${turnSeq}`;
    rolloutRecord("response_item", { type: "custom_tool_call", status: "completed", call_id: `exec_${turnSeq}`, name: "exec", input: "await tools.exec_command({ cmd });" });
    notify("item/started", { threadId: THREAD, turnId, item: { type: "commandExecution", id, command: "/bin/sh -lc 'sleep 1'", cwd: "/w", source: "unifiedExecStartup", status: "inProgress", aggregatedOutput: null, exitCode: null } });
    await new Promise((r) => setTimeout(r, 1000));
    journal({ ev: "nestedEnded", turnId, at: Date.now() });
    rolloutRecord("event_msg", { type: "item_completed", thread_id: THREAD, turn_id: turnId, item: { type: "CommandExecution", id, command: ["/bin/sh", "-lc", "sleep 1"], cwd: "file:///w", status: "completed", aggregated_output: "", exit_code: 0 } });
    notify("item/completed", { threadId: THREAD, turnId, item: { type: "commandExecution", id, command: "/bin/sh -lc 'sleep 1'", cwd: "/w", status: "completed", aggregatedOutput: "", exitCode: 0 } });
    rolloutRecord("response_item", { type: "custom_tool_call_output", call_id: `exec_${turnSeq}`, output: [{ type: "input_text", text: "Script completed" }] });
  }
  let reply = `ok:${turnSeq}`;
  if (text.includes("STREAM")) {
    reply = "";
    for (const piece of [`streamed:${turnSeq}:`, "one ", "two ", "three"]) {
      reply += piece;
      notify("item/agentMessage/delta", { threadId: THREAD, turnId, itemId: `msg_${turnSeq}`, delta: piece });
      journal({ ev: "streamDelta", turnId, at: Date.now() });
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  if (text.includes("WAITEND")) {
    // Hold the turn open until FAKE_CODEX_END_MARK exists, so a smoke decides when it ends.
    while (!existsSync(process.env.FAKE_CODEX_END_MARK)) await new Promise((r) => setTimeout(r, 25));
    journal({ ev: "ownEnd", turnId });
  }
  if (text.includes("SLOW")) await new Promise((r) => setTimeout(r, 1200));
  if (text.includes("STEERME")) {
    // Hold the turn open until a steer lands in it, else ~10s, so a smoke steers a turn that runs.
    await new Promise((r) => {
      steerWaiter = r;
      setTimeout(r, 10_000);
    });
    steerWaiter = undefined;
  }
  if (text.includes("HANG") && !hangUsed) {
    hangUsed = true;
    await new Promise((r) => {
      interruptWaiter = r;
      setTimeout(r, 1000); // self-interrupt fallback: a human hit Esc
    });
    interruptWaiter = undefined;
    activeTurn = undefined;
    notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "interrupted" } });
    return;
  }
  if (text.includes("UNKNOWNSTATUS") && !unknownStatusUsed) {
    // A terminal with no recognizable `status` at all — not one of "completed" / "failed" /
    // "interrupted". One-shot, following HANG's shape, so its REDELIVERED batch completes
    // normally on the next turn.
    unknownStatusUsed = true;
    activeTurn = undefined;
    notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "confused" } });
    return;
  }
  if (text.includes("DIE") && !existsSync(DIED_MARK)) {
    // The app-server crashes mid-turn. One-shot ACROSS PROCESSES (a marker file — the restart is
    // a brand-new process): the host respawns us, re-drives the same un-acked batch, and THAT
    // turn must complete, which is what tells recovery apart from a crash loop.
    writeFileSync(DIED_MARK, "1");
    journal({ ev: "died", turnId });
    process.exit(3);
  }
  if (marker && attribution) {
    try {
      const { httpStatus, body } = await mcpCall("cotal_dm", {
        to: JSON.parse(attribution[1]), replyTo: requestId, text: `SMOKE_ROLE_ANSWER:${marker}`,
      });
      journal({ ev: "roleAnswerTool", marker, turnId, httpStatus, ok: body?.result?.isError !== true && Boolean(body?.result) });
    } catch {
      journal({ ev: "roleAnswerTool", marker, turnId, ok: false });
    }
  }
  journal({ ev: "saved", turnId, at: Date.now() });
  rolloutRecord("response_item", {
    type: "message",
    role: "assistant",
    id: `msg_${turnSeq}`,
    content: [{ type: "output_text", text: reply }],
  });
  rolloutRecord("event_msg", { type: "task_complete", turn_id: turnId, completed_at: stamp(), error: null });
  // The SECOND turn is what materializes the file in `late` mode: the first turn's records are
  // buffered and land the moment it is created, so nothing written before the bind is lost.
  if (ROLLOUT_LATE && turnSeq >= 2) materializeRollout();
  notify("item/completed", {
    threadId: THREAD,
    turnId,
    item: { type: "agentMessage", id: `msg_${turnSeq}`, text: reply, phase: "final_answer" },
  });
  activeTurn = undefined;
  notify("turn/completed", { threadId: THREAD, turn: { id: turnId, status: "completed" } });
  if (marker) journal({ ev: "roleTurnEnded", marker, turnId, pid: process.pid, at: Date.now() });
}

// One websocket frame is a complete unit (no partial message carries across frames), but it may
// pack several newline-delimited messages — the same rule the client applies.
function onChunk(d) {
  for (const rawLine of d.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    // Replies to our own server→client requests.
    if (msg.id !== undefined && pendingServerReqs.has(msg.id)) {
      pendingServerReqs.get(msg.id)(msg.result ?? msg.error);
      pendingServerReqs.delete(msg.id);
      continue;
    }
    const { id, method, params } = msg;
    // A reply with no matching outstanding request of OURS. Under a correct client this cannot
    // happen; a reply pinned to a DEAD incarnation leaking into this one shows up here, which is
    // exactly what the cross-incarnation smoke asserts never appears.
    if (method === undefined) {
      journal({ ev: "stray", id, msg });
      continue;
    }
    journal({ ev: "recv", method, params });
    // FAKE_CODEX_SILENT_METHODS (comma-separated) names methods this fake never answers, as an
    // app-server does while it waits on a slow MCP startup or the network.
    if (id !== undefined && (process.env.FAKE_CODEX_SILENT_METHODS ?? "").split(",").includes(method)) continue;
    if (id !== undefined && process.env.FAKE_CODEX_SILENT_MARK && existsSync(process.env.FAKE_CODEX_SILENT_MARK) && method === "model/list") continue;
    switch (method) {
      case "initialize":
        if (params?.capabilities?.experimentalApi !== true) {
          write({ jsonrpc: "2.0", id, error: { code: -32600, message: "experimentalApi capability required" } });
          break;
        }
        // A replacement server can reopen a thread created by another CLI build.
        const build = existsSync(DIED_MARK) ? process.env.FAKE_CODEX_RESTART_BUILD : process.env.FAKE_CODEX_BUILD;
        reply(id, { userAgent: build ? `fake-codex/${build} (test)` : "fake-codex/0.0.0" });
        break;
      case "initialized":
        break; // notification
      case "thread/resume":
        if (!resumeRollout(params?.threadId)) {
          // FAKE_CODEX_RESUME_MISS_NOTE appends a suite's sentinel to this refusal, so the suite can
          // check where the host's failure text travels.
          const note = process.env.FAKE_CODEX_RESUME_MISS_NOTE ? ` ${process.env.FAKE_CODEX_RESUME_MISS_NOTE}` : "";
          write({ jsonrpc: "2.0", id, error: { code: -32600, message: `no rollout found for thread ${params?.threadId}${note}` } });
          break;
        }
        if (process.env.FAKE_CODEX_WRONG_RESUME === "1") {
          reply(id, { thread: { id: randomUUID() }, model: "fake-model" });
          break;
        }
        // A resumed thread starts its MCP servers with the new app-server's configuration. A suite can
        // name the approval policy it reports in a file beside the log.
        const resumed = logPath && existsSync(`${logPath}.resume-approval`) ? readFileSync(`${logPath}.resume-approval`, "utf8") : undefined;
        reply(id, { thread: { id: THREAD, cliVersion: process.env.FAKE_CODEX_BUILD }, model: "fake-model",
          approvalPolicy: resumed ?? params?.approvalPolicy ?? "never",
          sandbox: { type: ({ "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" })[params?.sandbox] ?? "workspaceWrite" } });
        notify("mcpServer/startupStatus/updated", { threadId: THREAD, name: "cotal", status: "ready", error: null });
        if (process.env.FAKE_CODEX_DIE_ALWAYS === "1") setTimeout(() => process.exit(4), 150);
        break;
      case "thread/read":
        if (process.env.FAKE_CODEX_SLEEP_TEST === "1") {
          const lateTurn = process.env.FAKE_CODEX_LATE_TURN && existsSync(process.env.FAKE_CODEX_LATE_TURN);
          reply(id, { thread: { id: THREAD, status: { type: activeTurn || lateTurn ? "active" : "idle" } } });
        } else {
          write({ jsonrpc: "2.0", id, error: { code: -32601, message: `unhandled: ${method}` } });
        }
        break;
      // FAKE_CODEX_BACKGROUND names a JSON file: `terminals`, the other `loaded` threads, `children` rows and
      // `childTerminals`, which every thread but the seat's own lists.
      case "thread/backgroundTerminals/list":
      case "thread/loaded/list":
      case "thread/list": {
        const file = process.env.FAKE_CODEX_BACKGROUND;
        if (!file || !existsSync(file)) { write({ jsonrpc: "2.0", id, error: { code: -32601, message: `unhandled: ${method}` } }); break; }
        const work = JSON.parse(readFileSync(file, "utf8"));
        reply(id, { data: method === "thread/list" ? work.children ?? [] : method === "thread/loaded/list" ? [THREAD, ...(work.loaded ?? [])] : (params?.threadId === THREAD ? work.terminals : work.childTerminals) ?? [], nextCursor: null });
        break;
      }
      case "thread/turns/list": {
        const held = existsSync(HELD) ? readFileSync(HELD, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)).reverse() : [];
        const from = Number(params?.cursor ?? 0), to = from + params.limit;
        reply(id, { data: held.slice(from, to).map((words, i) => ({ id: `held_${from + i}`, itemsView: "full", items: [{ type: "userMessage", content: [{ type: "text", text: words }] }] })), nextCursor: to < held.length ? String(to) : null });
        break;
      }
      case "thread/start":
        reply(id, { thread: { id: THREAD, cliVersion: process.env.FAKE_CODEX_BUILD }, model: "fake-model",
          approvalPolicy: params?.approvalPolicy ?? "never",
          sandbox: { type: ({ "read-only": "readOnly", "workspace-write": "workspaceWrite", "danger-full-access": "dangerFullAccess" })[params?.sandbox] ?? "workspaceWrite" } });
        notify("thread/started", { thread: { id: THREAD } });
        // Real codex reports each configured MCP server's startup here. The host gates presence
        // on the cotal server reaching `ready`, so a peer never advertises online without its
        // tools. FAKE_CODEX_MCP_FAIL=1 reports the failure instead, which must be fatal.
        notify("mcpServer/startupStatus/updated", { threadId: THREAD, name: "cotal", status: "starting", error: null });
        // FAKE_CODEX_MCP_SLOW=<ms> holds the `ready` back, which parks the host's launch (or
        // restart) tail inside `awaitMcpReady` — the window a shutdown has to land in for a tail
        // to still believe it is authoritative.
        setTimeout(
          () =>
            notify("mcpServer/startupStatus/updated", {
              threadId: THREAD,
              name: "cotal",
              status: process.env.FAKE_CODEX_MCP_FAIL === "1" ? "failed" : "ready",
              error: process.env.FAKE_CODEX_MCP_FAIL === "1" ? "connection refused" : null,
            }),
          Number(process.env.FAKE_CODEX_MCP_SLOW ?? "") || 50,
        );
        // FAKE_CODEX_DIE_ALWAYS=1 makes EVERY incarnation die shortly after the thread is up —
        // a genuine crash loop, so the host's bounded-restart rail must give up and exit fatal
        // instead of respawning forever.
        if (process.env.FAKE_CODEX_DIE_ALWAYS === "1") setTimeout(() => process.exit(4), 150);
        // FAKE_CODEX_DIE_BEFORE_MCP=1: the FIRST incarnation dies with the thread up but the cotal
        // server never reported ready (the `ready` above is still 50ms out). That strands the
        // host's LAUNCH tail mid-`awaitMcpReady` on a child that no longer exists, while the crash
        // rail is already bringing up a replacement — the interleaving where a stale tail can
        // adopt the successor's readiness, drive on it, and (on its failure branch) tear it down.
        if (process.env.FAKE_CODEX_DIE_BEFORE_MCP === "1" && !existsSync(MCP_DIED_MARK)) {
          writeFileSync(MCP_DIED_MARK, "1");
          setTimeout(() => process.exit(7), 20);
        }
        break;
      case "thread/inject_items":
        // The host primes the thread at start so a rollout exists for the TUI to resume. That is
        // also when the REAL app-server first writes the file: `thread/start` alone writes nothing.
        if (!ROLLOUT_LATE) materializeRollout();
        if (process.env.FAKE_CODEX_DIE_ON_PRIMER && !existsSync(process.env.FAKE_CODEX_DIE_ON_PRIMER)) {
          writeFileSync(process.env.FAKE_CODEX_DIE_ON_PRIMER, THREAD);
          journal({ ev: "diedDuringPrimer", thread: THREAD });
          process.exit(7);
        }
        reply(id, {});
        break;
      case "account/read":
        if (process.env.FAKE_CODEX_DIE_ON_ACCOUNT && !existsSync(process.env.FAKE_CODEX_DIE_ON_ACCOUNT)) {
          writeFileSync(process.env.FAKE_CODEX_DIE_ON_ACCOUNT, THREAD);
          journal({ ev: "diedBeforeReady", thread: THREAD });
          process.exit(7);
        }
        // FAKE_CODEX_NOAUTH=1 simulates a logged-out codex (auth-honesty smoke case).
        reply(id, {
          account: process.env.FAKE_CODEX_NOAUTH === "1" ? null : { type: "fake", planType: "test" },
          requiresOpenaiAuth: true,
        });
        break;
      case "model/list":
        reply(id, { data: [listedModel("fake-model"), listedModel("fake-next", "low")], nextCursor: null });
        break;
      case "thread/settings/update":
        updateSettings(id, params);
        break;
      case "turn/start": {
        const text = (params?.input ?? []).map((i) => i.text ?? "").join("\n");
        if (text.includes("REJECTSTART") && !rejectStartUsed) {
          rejectStartUsed = true;
          write({ jsonrpc: "2.0", id, error: { code: -32000, message: "transient: try again" } });
          break;
        }
        hold(params?.input);
        if (text.includes("NOSTART")) {
          // Accept the turn (so the host CLAIMS it from this response) but never emit
          // `turn/started`; then terminate it. A host that needs both events to close its ledger
          // waits forever for a boundary that can no longer come.
          const tid = `turn_nostart_${++turnSeq}`;
          reply(id, { turn: { id: tid, status: "inProgress" } });
          setTimeout(
            () => notify("turn/completed", { threadId: THREAD, turn: { id: tid, status: "completed" } }),
            300,
          );
          break;
        }
        if (text.includes("LATESTART")) {
          // response → terminal → started. The turn is claimed, then closed and acked normally,
          // and only THEN does its `turn/started` arrive. A client that records liveness from
          // that late notification re-adds a turn no terminal can ever close again: it reads as
          // permanently busy, and every later message buffers with no error and no recovery.
          const tid = `turn_latestart_${++turnSeq}`;
          reply(id, { turn: { id: tid, status: "inProgress" } });
          setTimeout(() => {
            notify("turn/completed", { threadId: THREAD, turn: { id: tid, status: "completed" } });
            setTimeout(() => notify("turn/started", { threadId: THREAD, turn: { id: tid, status: "inProgress" } }), 60);
          }, 60);
          break;
        }
        if (text.includes("TERMSTART")) {
          // terminal → started → response: the same resurrection, but reached through the
          // buffered path, where the terminal is held while our start is outstanding and the late
          // start lands DURING the hold.
          const tid = `turn_termstart_${++turnSeq}`;
          notify("turn/completed", { threadId: THREAD, turn: { id: tid, status: "completed" } });
          setTimeout(() => notify("turn/started", { threadId: THREAD, turn: { id: tid, status: "inProgress" } }), 40);
          setTimeout(() => reply(id, { turn: { id: tid, status: "inProgress" } }), 120);
          break;
        }
        if (text.includes("STARTFIRST")) {
          // started → response → terminal. The turn announces itself BEFORE the response that
          // names it, so for the length of that gap it is live but unclaimed: the host cannot yet
          // tell its own turn from one a human typed into the TUI. A client that decides ownership
          // once, at `turn/started`, and lets that first impression stick never acks its own batch,
          // and the messages redeliver on every turn forever.
          const tid = `turn_startfirst_${++turnSeq}`;
          notify("turn/started", { threadId: THREAD, turn: { id: tid, status: "inProgress" } });
          setTimeout(() => {
            reply(id, { turn: { id: tid, status: "inProgress" } });
            setTimeout(
              () => notify("turn/completed", { threadId: THREAD, turn: { id: tid, status: "completed" } }),
              60,
            );
          }, 60);
          break;
        }
        if (text.includes("TERMRESP")) {
          // terminal → response → started: TERMONLY's opening with LATESTART's stale tail, so it
          // needs BOTH repairs at once and in the right order. The terminal must be held until the
          // response claims the turn, AND the start that arrives after that must be recognized as
          // already dead. Tombstoning only on the path that emits would pass every other ordering
          // and still fail this one, because here the terminal is buffered rather than emitted.
          const tid = `turn_termresp_${++turnSeq}`;
          notify("turn/completed", { threadId: THREAD, turn: { id: tid, status: "completed" } });
          setTimeout(() => {
            reply(id, { turn: { id: tid, status: "inProgress" } });
            setTimeout(
              () => notify("turn/started", { threadId: THREAD, turn: { id: tid, status: "inProgress" } }),
              60,
            );
          }, 60);
          break;
        }
        if (text.includes("TERMONLY")) {
          // The third valid ordering, and the one that survives BOTH earlier fixes: the terminal
          // arrives before `turn/started` (which never comes at all) AND before the response. The
          // turn is therefore neither live nor claimed at the moment its terminal lands, so a
          // closability test applied before the pending-start check discards our OWN boundary;
          // the late response then claims a turn that is already gone.
          const tid = `turn_termonly_${++turnSeq}`;
          notify("turn/completed", { threadId: THREAD, turn: { id: tid, status: "completed" } });
          setTimeout(() => reply(id, { turn: { id: tid, status: "inProgress" } }), 120);
          break;
        }
        if (text.includes("LATERESP")) {
          // The opposite permitted ordering to NOSTART: `turn/started` AND `turn/completed` both
          // arrive BEFORE the response that names the turn. JSON-RPC does not order a notification
          // after the response to a request still in flight, so a client that can only claim a turn
          // from that response sees a live-but-unclaimed id, calls the terminal somebody else's,
          // and then claims an already-dead turn — its own accounting never closes.
          const tid = `turn_lateresp_${++turnSeq}`;
          notify("turn/started", { threadId: THREAD, turn: { id: tid, status: "inProgress" } });
          notify("item/completed", {
            threadId: THREAD,
            turnId: tid,
            item: { type: "agentMessage", id: `m_${tid}`, text: "late response", phase: "final_answer" },
          });
          notify("turn/completed", { threadId: THREAD, turn: { id: tid, status: "completed" } });
          setTimeout(() => reply(id, { turn: { id: tid, status: "inProgress" } }), 120);
          break;
        }
        if (text.includes("SAMECHUNK")) {
          // The adversarial timing: the turn/start RESPONSE, turn/started, and turn/completed all
          // arrive in ONE stdout write, so the client processes both notifications synchronously
          // before the awaited turn/start continuation runs. A response-side id adoption would
          // resurrect the just-completed turn (falsely busy forever); correct handling ignores it.
          const tid = `turn_${++turnSeq}`;
          raw(
            JSON.stringify({ jsonrpc: "2.0", id, result: { turn: { id: tid, status: "inProgress" } } }) + "\n" +
              JSON.stringify({ jsonrpc: "2.0", method: "turn/started", params: { threadId: THREAD, turn: { id: tid, status: "inProgress" } } }) + "\n" +
              JSON.stringify({ jsonrpc: "2.0", method: "item/completed", params: { threadId: THREAD, turnId: tid, item: { type: "agentMessage", id: `m_${tid}`, text: "ok", phase: "final_answer" } } }) + "\n" +
              JSON.stringify({ jsonrpc: "2.0", method: "turn/completed", params: { threadId: THREAD, turn: { id: tid, status: "completed" } } }) + "\n",
          );
          break;
        }
        reply(id, { turn: { id: `turn_${turnSeq + 1}`, status: "inProgress" } });
        void runTurn(text);
        break;
      }
      case "turn/steer": {
        if (params?.expectedTurnId !== activeTurn) {
          // As codex-cli 0.170.0 answers: -32600, worded by whether a turn is running at all.
          const message = activeTurn === undefined ? "no active turn to steer" : `expected active turn id \`${params?.expectedTurnId}\` but found \`${activeTurn}\``;
          journal({ ev: "steerRefused", expected: params?.expectedTurnId, active: activeTurn });
          write({ jsonrpc: "2.0", id, error: { code: -32600, message } });
          break;
        }
        if (process.env.FAKE_CODEX_STEER_SILENT === "1") {
          // A steer Codex never answers: the words may or may not be in the turn.
          journal({ ev: "steerUnanswered", turnId: activeTurn });
          break;
        }
        if (activeTurnIsRace) {
          // The adversarial interleaving: the steer ACCEPT and the turn's completion land in
          // ONE stdout chunk, so the client processes the terminal event in the same tick as
          // the accept resolution. The steered content is NOT processed by this turn.
          const turnId = activeTurn;
          activeTurn = undefined;
          activeTurnIsRace = false;
          raw(
            JSON.stringify({ jsonrpc: "2.0", id, result: { turnId } }) +
              "\n" +
              JSON.stringify({
                jsonrpc: "2.0",
                method: "turn/completed",
                params: { threadId: THREAD, turn: { id: turnId, status: "completed" } },
              }) +
              "\n",
          );
          break;
        }
        // Codex answers with the turn the words went into (TurnSteerResponse).
        hold(params?.input);
        journal({ ev: "steered", turnId: activeTurn, input: params?.input });
        reply(id, { turnId: activeTurn });
        if (steerWaiter) setTimeout(steerWaiter, 50);
        break;
      }
      case "turn/interrupt":
        // FAKE_CODEX_DIE_ON_INTERRUPT=1 makes the child die on interrupt WITHOUT replying. That
        // pins the shutdown ordering: the host is suspended inside `await driver.interrupt()`
        // when the child dies, so the driver's finalizer rejects that request and emits `closed`
        // strictly BEFORE shutdown() can publish offline. A closed-handler process.exit() would
        // therefore always win the race and cut the mesh leave.
        if (process.env.FAKE_CODEX_DIE_ON_INTERRUPT === "1") {
          journal({ ev: "died", turnId: activeTurn });
          process.exit(7);
        }
        if (process.env.FAKE_CODEX_INTERRUPT_DELAY) {
          setTimeout(() => reply(id, {}), Number(process.env.FAKE_CODEX_INTERRUPT_DELAY));
          break;
        }
        reply(id, {});
        if (interruptWaiter) interruptWaiter();
        break;
      default:
        if (id !== undefined) write({ jsonrpc: "2.0", id, error: { code: -32601, message: `unhandled: ${method}` } });
    }
  }
}

// A turn this host did not start, as the attached TUI produces when a human types: it begins when
// FAKE_CODEX_FOREIGN_MARK exists and ends when FAKE_CODEX_FOREIGN_END exists. Removing both marks
// arms it again.
if (process.env.FAKE_CODEX_FOREIGN_MARK) {
  let foreign;
  let armed = true;
  setInterval(() => {
    if (!armed && !existsSync(process.env.FAKE_CODEX_FOREIGN_MARK) && !existsSync(process.env.FAKE_CODEX_FOREIGN_END)) armed = true;
    if (armed && !foreign && existsSync(process.env.FAKE_CODEX_FOREIGN_MARK)) {
      armed = false;
      foreign = `turn_foreign_${++turnSeq}`;
      activeTurn = foreign;
      journal({ ev: "foreignStart", turnId: foreign });
      notify("turn/started", { threadId: THREAD, turn: { id: foreign, status: "inProgress" } });
    } else if (foreign && existsSync(process.env.FAKE_CODEX_FOREIGN_END)) {
      if (activeTurn === foreign) activeTurn = undefined;
      journal({ ev: "foreignEnd", turnId: foreign });
      notify("turn/completed", { threadId: THREAD, turn: { id: foreign, status: "completed" } });
      foreign = undefined;
    }
  }, 25).unref();
}
