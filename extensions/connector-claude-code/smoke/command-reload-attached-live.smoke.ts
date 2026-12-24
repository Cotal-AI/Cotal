/**
 * Observe one native /reload-plugins in a disposable attached Claude Code seat. This is an
 * acceptance observation, not a stand-in: the built plugin runs under the real interactive CLI.
 *
 * Expected when the unsigned test machine can start a session:
 * OBS refusal: reader without reload handoff capability was refused before native run
 * OBS reader started: session-bearing command reader connected
 * OBS handoff recorded: reload request armed
 * OBS reload ran: fresh command reader connected
 * OBS new mod read command list: applied (changed=<boolean>, count=<number>)
 * OBS one answer: Claude Code reloaded its active plugins.
 *
 * Expected when Claude Code requires sign-in:
 * NOT REACHED attached reload: Claude Code requires sign-in (<screen line>)
 * Expected failure when reload does not fire session.start:
 * FAIL reload: no fresh session.start; old mod answered error
 *
 * Run: pnpm smoke:claude-command-reload-attached:live
 */
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, createConnection, type Server, type Socket } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";
import { PLUGIN_RELOAD_SUCCESS } from "../dist/index.js";
import { commandSocketPath, openCommandFeed } from "../src/command-feed.js";
import { parseModFrame, type ModHello, type ModReloadArm, type ModReloadHandoff } from "../src/command-frames.js";

const REQUEST_ID = "abcdefghijklmnopqrstuvwxyz";
const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";
const CHANNEL_REF = "server:cotal";
const root = mkdtempSync(join(tmpdir(), "cotal-attached-reload-"));
const home = join(root, "home");
const profile = join(root, "claude");
const project = join(root, "project");
const plugin = resolve(import.meta.dirname, "..");
const launchSource = readFileSync(join(plugin, "src", "extension.ts"), "utf8");
if (!launchSource.includes('const MCP_SERVER_NAME = "cotal";') ||
    !launchSource.includes('const CHANNEL_REF = `server:${MCP_SERVER_NAME}`;'))
  throw new Error(`attached observation channel ${CHANNEL_REF} differs from the shipped launcher`);
process.env.TMPDIR = root;
for (const path of [home, profile, project]) mkdirSync(path, { recursive: true, mode: 0o700 });
const launcher = join(root, "claude-after-socket");
writeFileSync(launcher, "#!/bin/sh\nsleep 1\nexec claude \"$@\"\n", { mode: 0o700 });

const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !key.startsWith("CLAUDE") && !key.startsWith("ANTHROPIC_") && !key.startsWith("COTAL_")));
const env = {
  ...inherited,
  HOME: home,
  USERPROFILE: home,
  CLAUDE_CONFIG_DIR: profile,
  COTAL_HOME: join(home, ".cotal"),
  XDG_CONFIG_HOME: join(home, ".config"),
  XDG_CACHE_HOME: join(home, ".cache"),
  XDG_DATA_HOME: join(home, ".local", "share"),
  TMPDIR: root,
  DISABLE_AUTOUPDATER: "1",
};

const wait = (ms: number) => new Promise<void>((resolveWait) => setTimeout(resolveWait, ms));

function lineReader(socket: Socket): () => Promise<string> {
  let buffer = "";
  const ready: string[] = [];
  const waiting: Array<(line: string) => void> = [];
  socket.setEncoding("utf8");
  socket.on("data", (piece: string) => {
    buffer += piece;
    for (let end; (end = buffer.indexOf("\n")) >= 0; buffer = buffer.slice(end + 1)) {
      const line = buffer.slice(0, end);
      const take = waiting.shift();
      if (take) take(line); else ready.push(line);
    }
  });
  return () => ready.length ? Promise.resolve(ready.shift()!) : new Promise((resolveLine) => waiting.push(resolveLine));
}

async function observeLegacyRefusal(): Promise<void> {
  const feed = await openCommandFeed(process.pid, { warn: () => {} });
  const reader = createConnection(commandSocketPath(process.pid));
  const next = lineReader(reader);
  reader.on("connect", () => reader.write(`${JSON.stringify({ op: "hello", mod: CONNECTOR_VERSION, claude: "2.1.400" })}\n`));
  if ((await next()) !== '{"op":"ready"}') throw new Error("legacy reader was not accepted for ordinary commands");
  void feed.request({ op: "run", command: "reload-plugins", args: "" }).catch(() => undefined);
  const asked = JSON.parse(await next()) as { id: string };
  const control = createConnection(commandSocketPath(process.pid));
  const reply = lineReader(control);
  control.on("connect", () => control.write(`${JSON.stringify({
    op: "reload-arm", id: asked.id, session: SESSION, command: "reload-plugins", args: "", before: { digest: "0a1b2c3d", count: 1 },
  })}\n`));
  if ((await reply()) !== "refused") throw new Error("reader without a session capability armed reload");
  console.log("OBS refusal: reader without reload handoff capability was refused before native run");
  control.destroy();
  reader.destroy();
  feed.close();
}

type Observation = {
  server: Server;
  done: Promise<void>;
};

async function observeAttached(claudePid: number): Promise<Observation> {
  const path = commandSocketPath(claudePid);
  rmSync(path, { force: true });
  let newReader: Socket | undefined;
  let reader: Socket | undefined;
  let session: string | undefined;
  let before: ModReloadArm["before"] | undefined;
  let handoff: ModReloadHandoff | undefined;
  let hellos = 0;
  let terminal = 0;
  let described = false;
  let answerPrinted = false;
  let answerTaken = false;
  let settle!: () => void;
  let reject!: (error: Error) => void;
  let newReaderConnected!: () => void;
  const newReaderSeen = new Promise<void>((resolveReader) => { newReaderConnected = resolveReader; });
  const done = new Promise<void>((resolveDone, rejectDone) => { settle = resolveDone; reject = rejectDone; });
  const server = createServer((socket) => {
    const next = lineReader(socket);
    void next().then((line) => {
      const frame = parseModFrame(line);
      if (frame.op === "hello") {
        const hello = frame as ModHello;
        if (hello.mod !== CONNECTOR_VERSION) throw new Error(`reader version ${hello.mod} did not match ${CONNECTOR_VERSION}`);
        if (!hello.session) throw new Error("real reader announced no reload handoff capability");
        if (session !== undefined && hello.session !== session) throw new Error("reload changed the native session");
        session = hello.session;
        hellos++;
        if (reader) newReader = socket; else reader = socket;
        socket.write('{"op":"ready"}\n');
        if (hellos === 1) {
          console.log("OBS reader started: session-bearing command reader connected");
          socket.write(`${JSON.stringify({ id: REQUEST_ID, op: "run", command: "reload-plugins", args: "" })}\n`);
        } else {
          newReaderConnected();
        }
        return;
      }
      if (frame.op === "reload-arm") {
        if (frame.id !== REQUEST_ID || frame.session !== session) throw new Error("reload arm did not name the active request and session");
        before = frame.before;
        console.log("OBS handoff recorded: reload request armed");
        socket.end("armed\n");
        return;
      }
      if (frame.op === "reload-handoff") {
        if (frame.id !== REQUEST_ID || frame.session !== session || frame.outcome !== "applied" || !frame.after || frame.changed === undefined)
          throw new Error("fresh mod did not prove its command-list read");
        if (!before || frame.before.digest !== before.digest || frame.before.count !== before.count)
          throw new Error("reload handoff did not match the armed inventory");
        handoff = frame;
        terminal++;
        socket.end("taken\n", () => {
          answerTaken = true;
          void newReaderSeen.then(describeHandoff).catch(reject);
        });
        return;
      }
      if (frame.id === REQUEST_ID) {
        terminal++;
        socket.end("ok\n");
        console.log(`FAIL reload: no fresh session.start; old mod answered ${frame.op}`);
        throw new Error(`reload answered before a fresh session.start handoff (${frame.op})`);
      }
      throw new Error(`unexpected command frame ${frame.op}`);
    }).catch(reject);
  });
  server.listen(path);
  await once(server, "listening");
  chmodSync(path, 0o600);
  function describeHandoff(): void {
    if (!handoff || described || !answerTaken) return;
    console.log("OBS reload ran: fresh command reader connected");
    console.log(`OBS new mod read command list: applied (changed=${String(handoff.changed)}, count=${String(handoff.after?.count)})`);
    described = true;
    if (terminal !== 1) throw new Error(`reload produced ${terminal} answers`);
    if (!answerPrinted) {
      answerPrinted = true;
      console.log(`OBS one answer: ${PLUGIN_RELOAD_SUCCESS}`);
      reader?.destroy();
      newReader?.destroy();
      reader = undefined;
      newReader = undefined;
      settle();
    }
  }
  return { server, done };
}

interface Pty { pid: number; write(data: string): void; kill(signal?: string): void; onData(cb: (data: string) => void): unknown; onExit(cb: () => void): unknown }
interface XTerm { write(data: string): void; buffer: { active: { baseY: number; getLine(index: number): { translateToString(trim?: boolean): string } | undefined } } }
type Outcome = "pending" | "done" | "login";

function screenOf(term: XTerm): string {
  const buffer = term.buffer.active;
  const lines: string[] = [];
  for (let i = buffer.baseY; i < buffer.baseY + 40; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
  return lines.join("\n");
}

let pty: Pty | undefined;
let observation: Observation | undefined;
let exited = false;
let waitForExit: Promise<void> | undefined;
let outcome: Outcome = "pending";
try {
  const version = spawnSync("claude", ["--version"], { env, encoding: "utf8" });
  if (version.status !== 0) throw new Error("this observation needs Claude Code on PATH");
  await observeLegacyRefusal();
  const require = createRequire(join(resolve(import.meta.dirname, "../../.."), "packages", "seat", "package.json"));
  const nodePty = require("@lydell/node-pty") as { spawn(file: string, args: string[], options: Record<string, unknown>): Pty };
  const { Terminal } = require("@xterm/headless") as { Terminal: new (options: Record<string, unknown>) => XTerm };
  const term = new Terminal({ cols: 120, rows: 40, allowProposedApi: true });
  // The shell exec keeps its pid. Its short delay lets the observer bind the pid-keyed socket before
  // Claude's SessionStart can start the command reader.
  pty = nodePty.spawn(launcher, ["--dangerously-load-development-channels", CHANNEL_REF, "--plugin-dir", plugin], {
    name: "xterm-256color", cols: 120, rows: 40, cwd: project, env,
  });
  pty.onData((data) => term.write(data));
  waitForExit = new Promise((resolveExit) => pty!.onExit(() => { exited = true; resolveExit(); }));
  observation = await observeAttached(pty.pid);
  let acceptedDevGate = false;
  let acceptedStyle = false;
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const screen = screenOf(term);
    const login = screen.split("\n").map((line) => line.trim()).find((line) =>
      /Select login method|Log in to Claude Code|Please log in|Authentication required/i.test(line));
    if (login) {
      console.log(`NOT REACHED attached reload: Claude Code requires sign-in (${login})`);
      outcome = "login";
      break;
    }
    if (exited) throw new Error(`Claude Code exited before reload completed; screen: ${screen}`);
    if (!acceptedDevGate && screen.includes("WARNING: Loading development channels")) {
      acceptedDevGate = true;
      pty.write("\r");
    }
    if (!acceptedStyle && screen.includes("Choose the text style")) {
      acceptedStyle = true;
      pty.write("\r");
    }
    const observed = await Promise.race([
      observation.done.then(() => "done" as const, (error: Error) => { throw error; }),
      wait(100).then(() => "waiting" as const),
    ]);
    if (observed === "done") { outcome = "done"; break; }
  }
  if (outcome === "pending" && Date.now() >= deadline) {
    console.log("FAIL reload: fresh session.start did not connect a command reader");
    throw new Error(`attached reload did not complete; screen: ${screenOf(term)}`);
  }
  if (outcome === "pending") throw new Error("attached reload ended without an outcome");
} finally {
  pty?.kill("SIGTERM");
  if (waitForExit && !exited) await Promise.race([waitForExit, wait(5_000)]);
  if (pty && !exited) pty.kill("SIGKILL");
  if (waitForExit && !exited) await Promise.race([waitForExit, wait(5_000)]);
  if (observation?.server.listening) await new Promise<void>((resolveClose) => observation!.server.close(() => resolveClose()));
  rmSync(root, { recursive: true, force: true });
}
