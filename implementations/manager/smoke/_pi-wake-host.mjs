import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = process.env.PI_WAKE_ROOT;
const name = process.env.COTAL_NAME;
const leaveUnwritten = name?.startsWith("pi-late-file-");
const argv = process.argv.slice(2);
const value = (flag) => argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : undefined;
const personaFile = value("--append-system-prompt");
const persona = personaFile ? readFileSync(personaFile, "utf8") : "";
const transcript = (id, cwd) => [
  { type: "session", version: 3, id, timestamp: new Date().toISOString(), cwd },
  { type: "message", id: "2b88e777", parentId: null, timestamp: new Date().toISOString(),
    message: { role: "user", content: [{ type: "text", text: "Pi wake smoke marker" }], timestamp: Date.now() } },
].map((row) => JSON.stringify(row)).join("\n") + "\n";

function saveObservation(path, id) {
  if (!leaveUnwritten && !existsSync(path)) writeFileSync(path, transcript(id, process.cwd()));
  const observation = join(root, `${name}.json`);
  writeFileSync(`${observation}.tmp`, JSON.stringify({ path, id, persona }));
  renameSync(`${observation}.tmp`, observation);
}

// Real Pi creates its session manager; write a made-up transcript to its chosen file. No model is used.
export default function observePi(pi) {
  pi.on("session_start", (_event, ctx) => saveObservation(ctx.sessionManager.getSessionFile(), ctx.sessionManager.getSessionId()));
}

// Stand in for Pi's CLI and ExtensionAPI while running the real Cotal Pi extension and control server.
export async function startFakePi() {
  const reopen = value("--session");
  const id = reopen ?? value("--session-id");
  const agentDir = process.env.PI_CODING_AGENT_DIR ?? join(process.env.HOME, ".pi", "agent");
  const settings = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
  const sessionDir = process.env.PI_CODING_AGENT_SESSION_DIR ?? settings.sessionDir ??
    join(agentDir, "sessions", `--${process.cwd().slice(1).replaceAll("/", "-")}--`);
  mkdirSync(sessionDir, { recursive: true });
  const path = join(sessionDir, `${id}.jsonl`);
  if (reopen && !existsSync(path)) process.exit(3);
  process.env.PI_SESSION_ID = id;
  const hooks = new Map();
  const pi = {
    on: (event, hook) => hooks.set(event, hook),
    sendMessage() {}, registerMessageRenderer() {}, registerTool() {}, getCommands: () => [],
  };
  const ctx = {
    isIdle: () => true, hasUI: false, shutdown: () => process.exit(0),
    sessionManager: { getSessionId: () => id, getSessionFile: () => existsSync(join(root, `${name}.no-file`)) ? undefined : path },
  };
  const { default: cotalMesh } = await import("../../../extensions/pi/dist/extension.js");
  await cotalMesh(pi, { piVersion: "0.79.10" });
  await hooks.get("session_start")({ reason: "startup" }, ctx);
  saveObservation(path, id);
}
