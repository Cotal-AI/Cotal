// A scripted `claude` for the Manager's Claude Code suites. It does what the real program does for a
// managed seat, with no model: it answers the development-channels gate, starts the `cotal` MCP
// server from --mcp-config (which joins the mesh and binds the control socket) and drives the
// plugin's real hook relay (dist/hook.cjs). The launch passes no test variable through, so the
// seat's own name picks what it does:
//   late-start   fires SessionStart once the suite writes `go-late-start` in the working folder;
//   never-start  never fires it;
//   picker-*     holds at a session picker, as `--resume` with no id or `--continue` does, and picks a
//                new session once the suite writes `go-<name>`;
//   stray-*      starts at once, but its SessionStart names a session other than the launch's;
//   slow-resume-*  starts at once, but a launch that resumes a session fires SessionStart 19 s after
//                it began, as a slow host can: past 15 s, and well inside a 30 s readiness budget;
//   stuck-resume-* starts at once, but a launch that resumes a session never fires SessionStart;
//   late-join-*  a launch that resumes a session launches its MCP server (which then joins the mesh)
//                20 s after it began, then fires SessionStart 12 s after that launch, as a host slow to
//                start and slow to open its session can: past the 30 s readiness budget, inside 15 s of
//                the launch, and so inside 15 s of the join that follows it;
//   idle-no-channel-* starts at once without showing the channel prompt and ignores channel notifications;
//   background-* reports in `Stop` what the suite wrote to `<name>.json`, or ends the turn as an interrupt does, with a record and no
//                hook, when that says `interrupted`; without a terminal, its task list follows the messages START_STRUCTURED_TASK
//                and END_STRUCTURED_TASK;
//   any other    starts at once and, on each `claude/channel` notification, writes a user row to its
//                transcript, fires UserPromptSubmit and Stop, and logs what the hook handed it. Once the
//                suite writes `switch-<name>` it switches to a new session, as `/clear` does: a
//                SessionStart with source "clear" under a new id.
// Each hook but SessionStart names the permission mode the run is in, as the real program's do. It is the
// one its launch names until the suite writes another to `mode-<name>`, as a person does at the terminal.
// Every run appends its argv and each hook reply to `claude-log.jsonl` in the working folder, each line
// tagged with the run's pid so a reader can tell one launch of a seat from the next, and with the time
// it was written.
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";

const args = process.argv.slice(2);
const flag = (name) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
const log = (entry) => appendFileSync(join(process.cwd(), "claude-log.jsonl"), `${JSON.stringify({ seat: process.env.COTAL_NAME, pid: process.pid, at: Date.now(), ...entry })}\n`);
if (args.includes("--version")) {
  console.log("2.1.358 (Claude Code)");
  process.exit(0);
}
if (flag("--input-format") === "stream-json") {
  const resumed = flag("--resume");
  const sessionId = resumed ? basename(resumed, ".jsonl") : flag("--session-id");
  let mode = flag("--permission-mode");
  const transcript = join(process.env.CLAUDE_CONFIG_DIR, "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"), `${sessionId}.jsonl`);
  const send = (frame) => console.log(JSON.stringify(frame));
  log({ seat: "structured-dozer", argv: args });
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.type === "control_request") {
      if (frame.request.subtype === "set_permission_mode") mode = frame.request.mode;
      const reply = frame.request.subtype === "initialize" ? { claude_code_version: "2.1.358", current_permission_mode: mode, commands: [], models: [] }
        : frame.request.subtype === "mcp_status" ? { mcpServers: [{ name: "cotal", status: "connected" }] } : {};
      send({ type: "control_response", response: { subtype: "success", request_id: frame.request_id, response: reply } });
    }
    if (frame.type !== "user") continue;
    const text = frame.message.content.map((part) => part.text ?? "").join("\n");
    mkdirSync(dirname(transcript), { recursive: true, mode: 0o700 });
    appendFileSync(transcript, `${JSON.stringify({ type: "user", sessionId, cwd: process.cwd(), uuid: frame.uuid, message: { role: "user", content: text } })}\n`, { mode: 0o600 });
    send({ type: "user", isReplay: true, uuid: frame.uuid, session_id: sessionId });
    log({ seat: "structured-dozer", reply: text });
    if (text.includes("HOLD_STRUCTURED_TURN")) {
      const end = Date.now() + 15_000;
      while (!existsSync(join(process.cwd(), "release-structured-turn")) && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 25));
    }
    for (const [word, tasks] of [["START_STRUCTURED_TASK", [{ task_id: "task-1", run_id: "run-1", task_type: "local_bash" }]], ["END_STRUCTURED_TASK", []]])
      if (text.includes(word)) send({ type: "system", subtype: "background_tasks_changed", session_id: sessionId, tasks });
    send({ type: "result", subtype: "success", uuid: randomUUID(), session_id: sessionId });
  }
  process.exit(0);
}
log({ argv: args });

const config = flag("--mcp-config");
const server = JSON.parse(config.startsWith("{") ? config : readFileSync(config, "utf8")).mcpServers.cotal;
const name = process.env.COTAL_NAME ?? "";
log({ readerGatePresent: name === "idle-command-late-no-channel" && existsSync(join(process.cwd(), `attach-reader-${name}`)) });
const resumed = flag("--resume");
const launched = resumed ? basename(resumed, ".jsonl") : flag("--session-id") ?? randomUUID();
// A stray seat runs under a session its launch did not name, as a misrouted start would.
let sessionId = name.startsWith("stray-") ? randomUUID() : launched;
const transcriptOf = (id) => join(process.env.CLAUDE_CONFIG_DIR ?? join(process.env.HOME, ".claude"), "projects", process.cwd().replace(/[^A-Za-z0-9]/g, "-"), `${id}.jsonl`);
let transcript = resumed ?? transcriptOf(sessionId);
const picks = name.startsWith("picker-");
// The suite, not a clock, says when a held seat starts its session.
const held = name === "late-start" || picks;
const channelsOff = name.includes("no-channel");
const commandReader = name.startsWith("idle-command-");
const commandReaderHeld = name === "idle-command-late-no-channel" || name === "idle-command-pending-unproved-no-channel" || name.startsWith("idle-command-held-");
const readerGo = join(process.cwd(), `attach-reader-${name}`);

if (!channelsOff) {
  process.stdout.write("WARNING: Loading development channels\r\n");
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  await new Promise((resolve) => process.stdin.on("data", (chunk) => { if (String(chunk).includes("\r")) resolve(); }));
}
process.stdout.write(picks ? "Resume Session\r\n" : "? for shortcuts\r\n");

let mode = args.includes("--dangerously-skip-permissions") ? "bypassPermissions" : flag("--permission-mode") ?? "default";
const modeTo = join(process.cwd(), `mode-${name}`);
const hook = (event) => {
  if (existsSync(modeTo)) { mode = readFileSync(modeTo, "utf8"); rmSync(modeTo); }
  const run = spawnSync(process.execPath, [join(flag("--plugin-dir"), "dist", "hook.cjs")], {
    input: JSON.stringify({ session_id: sessionId, transcript_path: transcript, cwd: process.cwd(),
      ...(event.hook_event_name === "SessionStart" ? {} : { permission_mode: mode }), ...event }), env: process.env, encoding: "utf8",
  });
  log({ hook: event.hook_event_name, reply: run.stdout });
};
const row = (text, origin) => {
  mkdirSync(dirname(transcript), { recursive: true, mode: 0o700 });
  appendFileSync(transcript, `${JSON.stringify({ type: "user", sessionId, cwd: process.cwd(), ...(origin ? { origin } : {}), message: { role: "user", content: text } })}\n`, { mode: 0o600 });
};

const lateJoin = name.startsWith("late-join-") && resumed;
if (lateJoin) await new Promise((resolve) => setTimeout(resolve, 20_000));
log({ mcpStart: true }); // the MCP server's launch; the seat joins the mesh after it
const mcp = spawn(server.command, server.args ?? [], { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
const send = (message) => mcp.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
let started = false;
const turns = [];
let turning = false;
let turnCount = 0;
let dispatchCommandWake = () => {};
let commandReaderSocket;
const turn = async () => {
  if (turning || !started || !turns.length) return;
  turning = true;
  const { text, origin } = turns.shift();
  turnCount++;
  row(text, origin);
  hook({ hook_event_name: "UserPromptSubmit", prompt: text });
  if (name === "idle-command-busy" && turnCount === 1) await new Promise((resolve) => setTimeout(resolve, 1_000));
  const reported = join(process.cwd(), `${name}.json`);
  const { interrupted, ...work } = name.startsWith("background-") && existsSync(reported) ? JSON.parse(readFileSync(reported, "utf8")) : {};
  if (interrupted) {
    row([{ type: "text", text: "[Request interrupted by user]" }]);
    log({ hook: "interrupted" });
  } else hook({ hook_event_name: "Stop", ...work });
  turning = false;
  dispatchCommandWake();
  void turn();
};
createInterface({ input: mcp.stdout }).on("line", (line) => {
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (message.method === "notifications/claude/channel") {
    log({ channel: message.params });
    if (channelsOff) return;
    turns.push({ text: String(message.params?.content ?? "channel") });
    void turn();
  }
});
send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: { experimental: { "claude/channel": {} } }, clientInfo: { name: "scripted-claude", version: "0" } } });
send({ method: "notifications/initialized" });

if (commandReader) {
  const commandDir = join(tmpdir(), `cotal-claude-cmd-${process.getuid()}`);
  const claudeVersion = name.startsWith("idle-command-old-") ? "2.1.329" : "2.1.330";
  const modVersion = name === "idle-command-mismatch-no-channel" ? "0.0.0-mismatch" : CONNECTOR_VERSION;
  const commandWakes = [];
  const answer = (route, frame) => {
    const socket = createConnection(route, () => socket.write(`${JSON.stringify(frame)}\n`));
    socket.on("error", () => {});
  };
  dispatchCommandWake = () => {
    if (turning || !commandWakes.length) return;
    const { route, request } = commandWakes.shift();
    const submit = () => {
      log({ commandWake: true });
      answer(route, { id: request.id, op: "wake", outcome: "submitted" });
      turns.push({ text: request.text, origin: { kind: "plugin", name: "cotal", asUser: false } });
      void turn();
    };
    if (name === "idle-command-delayed") setTimeout(submit, 1_000);
    else submit();
  };
  const attachReader = () => {
    if (!existsSync(commandDir)) return false;
    const entry = readdirSync(commandDir).find((file) => file.startsWith(`${process.pid}-`) && file.endsWith(".sock"));
    if (!entry) return false;
    const route = join(commandDir, entry);
    const reader = commandReaderSocket = createConnection(route, () => reader.write(`${JSON.stringify({ op: "hello", mod: modVersion, claude: claudeVersion })}\n`));
    createInterface({ input: reader }).on("line", (line) => {
      const request = JSON.parse(line);
      if (request.op !== "wake") return;
      commandWakes.push({ route, request });
      dispatchCommandWake();
    });
    reader.on("error", () => {});
    return true;
  };
  const scan = setInterval(() => { if ((!commandReaderHeld || existsSync(readerGo)) && attachReader()) clearInterval(scan); }, 100);
}

const start = () => {
  if (name === "picker-resume") row("The picked conversation must survive Stop.");
  hook({ hook_event_name: "SessionStart", source: resumed ? "resume" : "startup" });
  started = true;
  process.stdout.write(picks ? "? for shortcuts\r\nsession started\r\n" : "session started\r\n");
   void turn();
};
const go = join(process.cwd(), `go-${name}`);
const stuck = name === "never-start" || (name.startsWith("stuck-resume-") && resumed);
const delay = name.startsWith("slow-resume-") && resumed ? 19_000 : lateJoin ? 12_000 : 0;
const timer = stuck ? undefined : held
  ? setInterval(() => { if (existsSync(go)) { clearInterval(timer); start(); } }, 100)
  : setTimeout(start, delay);
const switchTo = join(process.cwd(), `switch-${name}`);
const switching = setInterval(() => {
  if (!started || !existsSync(switchTo)) return;
  clearInterval(switching);
  sessionId = randomUUID();
  transcript = transcriptOf(sessionId);
  hook({ hook_event_name: "SessionStart", source: "clear" });
}, 100);
const dropping = setInterval(() => {
  if (!commandReaderSocket || !existsSync(join(process.cwd(), `drop-reader-${name}`))) return;
  commandReaderSocket.destroy();
  commandReaderSocket = undefined;
  log({ commandReaderDropped: true });
  clearInterval(dropping);
}, 100);
const keep = setInterval(() => {}, 1 << 30);
const bye = () => { clearInterval(timer); clearInterval(switching); clearInterval(dropping); clearInterval(keep); mcp.kill("SIGTERM"); process.exit(0); };
process.on("SIGTERM", bye);
process.on("SIGHUP", bye);
mcp.on("exit", bye);
