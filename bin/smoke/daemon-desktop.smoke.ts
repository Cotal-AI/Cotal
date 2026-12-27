/** Live Linux local-control checks through the actual desktop stdio entry, with an owned daemon. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { peerCredentials } from "@cotal-ai/seat";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { homeCotalDir, recordMesh, spaceSegment } from "@cotal-ai/workspace";
import { daemonPaths } from "../daemon/endpoint.js";
import { daemonAnswers, openVerified, readLine } from "../daemon/client.js";
import { agentAppRows } from "../daemon/command.js";
import { hostedManagerStatus, installableApplications, noAgentAppYet, withoutAgentApp } from "../daemon/manager-status.js";
import { agentAppFailure } from "../daemon/account-state.js";
import { unmanagedReason } from "../../implementations/manager/src/connector-inventory.js";
import { exchangeDesktopRequest, parseDesktopRequest, readDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { holdLifetime } from "../daemon/lifetime.js";
import { createDiskFullState } from "../daemon/disk-state.js";
import { serveDaemon, type DaemonRequestWorker, type RunningDaemon, type ServerCounters } from "../daemon/server.js";
import { createHostedManagers, daemonManagerRoot, HostedManagerRefusal } from "../daemon/manager.js";
import { createDaemonWorker } from "../daemon/worker.js";
import { DAEMON_OWNER_PROTOCOLS } from "../daemon/worker-protocol.js";
import { parseRequest } from "../daemon/protocol.js";
import { desktopNativeFixture } from "./fixtures/daemon-desktop-native.js";

if (process.platform !== "linux") skipSuite("daemon-desktop: live Linux control only; native macOS/Windows acceptance is separate");
let checks = 0;
function check(name: string, value: unknown): void { assert.ok(value, name); checks++; console.log(`  ✓ ${name}`); }
for (const input of [{ op: "exec", command: "sh" }, { op: "status", path: "/tmp/foreign" }, { op: "install", argv: [] }, { op: "spaces", refresh: "yes" }, { op: "register", space: "a b" }, { op: "login", idp: "file:///tmp/auth" }, { op: "login", idp: "https://user:pass@example.com" }]) {
  assert.throws(() => parseDesktopRequest(input)); checks++;
}
check("status admits only its closed shape", parseDesktopRequest({ op: "status" }).op === "status");
{
  const missing = { agent: "claude", state: "missing" as const, reason: "the claude harness needs claude on PATH" };
  const host = (more: Record<string, unknown>) => ({ state: "answering", connectors: [missing], ...more }) as Parameters<typeof withoutAgentApp>[0];
  const connection = { state: "unreachable", reason: "the space did not answer" };
  check("an agent host lacks an agent app only when it runs, has its space and none is available", withoutAgentApp(host({})) && !withoutAgentApp(host({ connection })) && !withoutAgentApp(host({ state: "starting" }))
    && !withoutAgentApp(host({ connectors: undefined })) && !withoutAgentApp(host({ connectors: [missing, { agent: "pi", state: "available" }] })) && !withoutAgentApp(undefined));
  const down = (reason: string, agent = "claude") => ({ agent, state: "unavailable", reason }), path = "claude harness needs claude on PATH - not found";
  check("an app list that couldn't be read or an app that couldn't be set up is not taken for a missing app", [
    [down("the manifest is damaged", "(inventory)")], [down("pi harness needs pi on PATH - not found", "pi"), down("Claude wake channel setup failed: no channel")],
    [down(`${path}; the login shell did not answer`)], [down("claude harness needs pinned claude (/a) on PATH - found /b instead (restart this Manager to use it)")],
  ].every(connectors => !withoutAgentApp(host({ connectors })) && agentAppFailure(connectors) === connectors.at(-1)!.reason)
    && [path, "claude harness needs pinned claude (/a) on PATH - not found (no fallback to another copy on PATH)", "aider harness needs aider, uv on PATH - not found"].every(reason => withoutAgentApp(host({ connectors: [down(reason)] })) && agentAppFailure([down(reason)]) === undefined)
    && agentAppFailure([down("the manifest is damaged"), { agent: "pi", state: "available" }]) === undefined);
  const moved = "aider harness needs pinned aider (/a) on PATH - found /b instead (restart this Manager to use it)";
  check("Claude Code's own setup comes before what is wrong with another app, and a path may hold what stands between two reasons",
    ["Claude wake channel setup failed: no channel", "Claude Code was found. Wake setup is running."].every(reason => agentAppFailure([down(moved, "aider"), down(reason)]) === reason)
    && agentAppFailure([down("claude harness needs pinned claude (/home/a; b/claude) on PATH - not found (no fallback to another copy on PATH)")]) === undefined
    && agentAppFailure([down(`${moved}; aider harness needs uv on PATH - not found`, "aider")]) === `${moved}; aider harness needs uv on PATH - not found`);
  const names = (...connectors: Record<string, unknown>[]) => installableApplications({ connectors } as unknown as Parameters<typeof installableApplications>[0]).join(", ");
  check("the apps to install go by their own names, and all of them are named where nothing says which", names(missing, { agent: "codex", state: "missing" }) === "Claude Code, Codex"
    && names({ agent: "aider", state: "missing", reason: "the aider harness needs aider, uv on PATH" }) === "aider, uv" && names({ agent: "(inventory)", state: "failed" }) === "Claude Code, Codex, Hermes, Jcode, OpenCode, pi");
  const notHere = (["linux", "darwin", "win32"] as const).flatMap(system => (["never", "terminal"] as const).map(limit => down(unmanagedReason("jcode", { [system]: limit }, system)!, "jcode")));
  check("an app whose agents this system can't run is no failure, and none to install", notHere.length === 6
    && notHere.every(connector => withoutAgentApp(host({ connectors: [down(path), connector] })) && agentAppFailure([connector]) === undefined && names(down(path), connector) === "Claude Code")
    && names(...["jcode", "hermes"].map(agent => down(unmanagedReason(agent, { win32: "never" }, "win32")!, agent))) === "Claude Code, Codex, OpenCode, pi"
    && agentAppFailure([...notHere, down("the manifest is damaged", "(inventory)")]) === "the manifest is damaged");
  const next = (connectors: unknown[]) => agentAppRows({ ...host({ connectors }), space: "acme" } as unknown as Parameters<typeof agentAppRows>[0], undefined)[0]?.[1].split(", then run")[0];
  const none = ["claude", "codex", "hermes", "jcode", "opencode", "pi"].map(agent => down(unmanagedReason(agent, { linux: "never" }, "linux")!, agent));
  check("where none of the known apps can run here, nobody is told to install one by name",
    JSON.stringify([next(none), noAgentAppYet(installableApplications({ connectors: none } as unknown as Parameters<typeof installableApplications>[0])).split(" and make sure")[0]]) === JSON.stringify(["Install an agent application", "no agent app runs here yet; install one"])
    && JSON.stringify([next([down(path), none[1]]), noAgentAppYet(["Claude Code", "pi"]).split(" and make sure")[0]]) === JSON.stringify(["Install an agent application (Claude Code)", "no agent app runs here yet; install Claude Code or pi"]));
  const odd = down("constructor harness needs constructor on PATH - not found", "constructor");
  check("an extension may give its agent a name that every object has, such as constructor",
    JSON.stringify([next([down(path), odd]), next([{ agent: "constructor", state: "available" }]) ?? "nothing to install", names(down(unmanagedReason("toString", { linux: "never" }, "linux")!, "toString"))])
      === JSON.stringify(["Install an agent application (Claude Code or constructor)", "nothing to install", "Claude Code, Codex, Hermes, Jcode, OpenCode, pi"]));
  check("an agent without a name is none to install", names(down(path), { agent: " ", state: "missing" }) === "Claude Code");
  const failed = [down("Claude wake channel setup failed: no channel")], rows = (more: Record<string, unknown>) => agentAppRows({ ...host({ connectors: failed, ...more }), space: "acme" } as unknown as Parameters<typeof agentAppRows>[0], undefined);
  check("the status says what is wrong with an agent app while the agent host has its space, and not from before it lost it", rows({})[0]?.[0] === "Agent applications" && rows({ connection }).length === 0);
}
{
  const waits = { space: "acme", state: "restarting" as const, restarts: 1 }, timer = setTimeout(() => {}, 60_000);
  timer.unref();
  const next = (stopping: boolean) => hostedManagerStatus("acme", waits, { view: waits, stopping, failures: 1, timer, retryAt: Date.now() + 60_000 }, "/nonexistent", () => undefined, text => text).nextTryAt;
  check("a space that is being turned off names no next try", next(false) !== undefined && next(true) === undefined);
  clearTimeout(timer);
}
{
  const run = { version: "0.231.0", pid: 7, startedAt: "2026-12-25T20:00:00.000Z" }, yes = { confirm: true, agents: ["host:s"] };
  for (const op of ["restart", "remove-service"]) for (const asked of [run, "none"]) assert.deepEqual(parseDesktopRequest({ op, ...yes, run: asked }), { op, ...yes, run: asked });
  for (const bad of [null, "any", {}, { ...run, pid: 0 }, { ...run, pid: "7" }, { ...run, startedAt: "today" }, { ...run, version: "" }, { ...run, more: 1 }]) assert.throws(() => parseDesktopRequest({ op: "restart", ...yes, run: bad }), /invalid service confirmation/);
  assert.throws(() => parseDesktopRequest({ op: "restart", run }), /invalid service confirmation/);
  assert.throws(() => parseDesktopRequest({ op: "stop", ...yes, run }), /unknown operation or field/);
  check("Restart and Remove name the run that was asked about, whole or none, and Stop takes whatever runs", true);
}
check("status-watch admits only its closed shape", parseDesktopRequest({ op: "status-watch" }).op === "status-watch" && parseRequest('{"v":1,"id":"w1","op":"status-watch"}').ok);
const recover = { op: "space-recover", space: "team", candidate: "b".repeat(64), holder: "https://example.test/api/auth" };
const recoveryFrame = (request: Record<string, unknown>) => parseRequest(JSON.stringify({ v: 1, id: "recovery", ...request }));
assert.deepEqual(parseDesktopRequest(recover), recover);
check("confirmed recovery has the same shape on both boundaries", recoveryFrame(recover).ok);
for (const invalid of [{ ...recover, candidate: "B".repeat(64) }, { ...recover, holder: "file:///tmp/auth" }, { ...recover, unsafe: true }]) {
  assert.throws(() => parseDesktopRequest(invalid));
  check("both boundaries reject an invalid recovery request", !recoveryFrame(invalid).ok);
}
check("spaces refresh remains a typed field", parseDesktopRequest({ op: "spaces", refresh: true }).op === "spaces");
assert.equal(parseRequest(JSON.stringify({ v: 1, id: "app", op: "agent-app-install", appVersion: "1.0.0", name: "claude", url: "https://example.test" })).ok, false, "app mutation does not accept a caller URL");
checks++;
await assert.rejects(readDesktopRequest(Readable.from(["x".repeat(65537)]))); checks++;
await assert.rejects(readDesktopRequest(Readable.from(['{"op":"status"}\n{"op":"install"}\n']))); checks++;
check("one framed request is decoded", (await readDesktopRequest(Readable.from(['{"op":"status"}\n']))).op === "status");

/** The app's input in the given chunks, read one by one: which request it was, if any, and how often it was then stopped. */
async function readInput(chunks: readonly string[]): Promise<string> {
  const input = new PassThrough();
  let stops = 0;
  const read = readDesktopRequest(input, () => { stops++; }).then(request => request.op, () => "refused");
  const turn = () => new Promise(resolve => setImmediate(resolve));
  for (const chunk of chunks) { input.write(chunk); await turn(); }
  input.end();
  const op = await read;
  await turn();
  return `${op} ${stops}`;
}
{
  const bad: string[] = [];
  let read = 0;
  const expectInput = async (expected: string, ...chunks: string[]) => {
    read++;
    const got = await readInput(chunks);
    if (got !== expected) bad.push(`${JSON.stringify(chunks)}: ${got}, expected ${expected}`);
  };
  for (const eol of ["\n", "\r\n"]) {
    const whole = `{"op":"status"}${eol}{"cancel":true}${eol}`;
    for (let at = 1; at < whole.length; at++) await expectInput("status 1", whole.slice(0, at), whole.slice(at));
    await expectInput("status 1", whole);
    await expectInput("status 1", ...whole);
    for (let end = whole.indexOf("\n") + 1; end < whole.length; end++) await expectInput("status 0", ...whole.slice(0, end));
  }
  for (const other of ['{"cancel":true}x\n', '{"cancel":false}\n', '{"cancel":true,"id":1}\n', '{"op":"install"}\n']) {
    await expectInput("refused 0", `{"op":"status"}\n${other}`);
    await expectInput("status 0", '{"op":"status"}\n', other, '{"cancel":true}\n');
  }
  // Nothing before or inside the line is passed over, wherever the chunks end.
  for (const pad of [" ", "\t", "\n", "\r"]) {
    const line = `${pad}{"cancel":true}\n`;
    await expectInput("refused 0", `{"op":"status"}\n${line}`);
    await expectInput("status 0", `{"op":"status"}\n${pad}`, line.slice(1));
    await expectInput("status 0", '{"op":"status"}\n', pad, line.slice(1));
    await expectInput("status 0", ...`{"op":"status"}\n${line}`);
  }
  console.log(`  COUNT stop_line inputs=${read}`);
  check(`the line that stops a request is read however it is split, and nothing else is: ${bad.join("; ")}`, read === 125 && bad.length === 0);
}

const repo = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
/** Hides /run/user/<uid> from a bridge child, so a configured runtime that cannot be used is refused as on a machine with no per-user directory. */
const noPerUserRuntime = new URL("fixtures/no-per-user-runtime.mjs", import.meta.url).href;
const root = mkdtempSync(join(tmpdir(), "cotal-desktop-")); chmodSync(root, 0o700);
// Restoration-only entries, never a child environment.
const saved = Object.entries(process.env);
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
for (const name of ["home", "config", "data", "cache"]) mkdirSync(join(root, name), { mode: 0o700 });
// A selected daemon home's socket is `<runtime>/cotal/home-<16 hex>/daemon.sock`, and Linux allows 107 bytes.
// Under a 39-byte TMPDIR that path was 108, so the runtime directory sits directly under /tmp, whatever TMPDIR is.
const runtime = mkdtempSync("/tmp/cotal-rt-");
Object.assign(process.env, { HOME: join(root, "home"), XDG_RUNTIME_DIR: runtime, XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache"), DO_NOT_TRACK: "1" });
process.env.COTAL_HOME = join(root, "home", ".cotal");
const paths = daemonPaths();
const native = desktopNativeFixture(root);
const version = (JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string }).version;
let daemon: RunningDaemon | undefined;
async function request(value: unknown, opts: { runtime?: boolean | string; daemonHome?: string; cli?: string[]; exit?: number; timeoutMs?: number } = {}): Promise<Record<string, any>> {
  const env: NodeJS.ProcessEnv = {
    HOME: process.env.HOME, COTAL_HOME: process.env.COTAL_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    TMPDIR: root, POSIXLY_CORRECT: process.env.POSIXLY_CORRECT,
    ...native.env,
  };
  if (opts.runtime === false) delete env.XDG_RUNTIME_DIR;
  else if (typeof opts.runtime === "string") env.XDG_RUNTIME_DIR = opts.runtime;
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...(typeof opts.runtime === "string" ? [`--import=${noPerUserRuntime}`] : []), `--import=${native.preload}`, `--import=${import.meta.resolve("tsx")}`, join(repo, "bin/cotal.ts"), "daemon", ...(opts.cli ?? ["desktop"]), ...(opts.daemonHome ? ["--daemon-home", opts.daemonHome] : [])], { cwd: root, env: smokeTelemetryEnv(env), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const deadline = setTimeout(() => { child.kill("SIGKILL"); }, opts.timeoutMs ?? 30_000);
    child.stdout.on("data", (chunk: Buffer) => { stdout += chunk.toString(); if (stdout.length > 256 * 1024) child.kill("SIGKILL"); });
    child.stderr.on("data", (chunk: Buffer) => { stderr += chunk.toString(); if (stderr.length > 256 * 1024) child.kill("SIGKILL"); });
    child.once("error", (e) => { clearTimeout(deadline); reject(e); });
    child.once("close", (code, signal) => {
      clearTimeout(deadline);
      try {
        assert.equal(signal, null, `CLI signal ${signal}; stdout bytes ${stdout.length}; diagnostic bytes ${stderr.length}; operation ${String((value as { op?: unknown }).op)}`);
        assert.equal(code, opts.exit ?? 0, `CLI exit ${code}; diagnostic bytes ${stderr.length}`);
        resolve(opts.cli && !opts.cli.includes("--json") ? { stdout, stderr } : JSON.parse(stdout.trim()));
      }
      catch (e) { reject(e); }
    });
    child.stdin.end(`${JSON.stringify(value)}\n`);
  });
}
try {
  const about = await request({ op: "about" });
  check("real stock CLI bridge reports its package version", about.ok === true && about.result.version === version);
  check("about does not install or start a daemon", !existsSync(paths.socket));
  const noRuntime = await request({ op: "about" }, { runtime: false });
  check("about returns host metadata without a runtime directory", noRuntime.v === 1 && noRuntime.event === "result" && noRuntime.ok === true && noRuntime.result.version === version && typeof noRuntime.result.memoryBytes === "number");
  const runtimeMessage = "Cotal can't use the private folder this computer makes for your account when you sign in, so it can't reach its background service.";
  for (const op of ["status", "install", "spaces"]) {
    const refused = await request({ op }, { runtime: join(root, "x".repeat(160)) });
    check(`${op} frames an unavailable runtime directory without raw diagnostics`, refused.v === 1 && refused.event === "result" && refused.ok === false && refused.error.code === "NO_RUNTIME_DIR" && refused.error.message === runtimeMessage);
  }
  const longRuntime = await request({ op: "status" }, { runtime: join(root, "x".repeat(160)) });
  check("an overlong runtime path gets the same truthful fixed message", longRuntime.ok === false && longRuntime.error.code === "NO_RUNTIME_DIR" && longRuntime.error.message === runtimeMessage);
  const malformed = await request({ op: "status", path: "PRIVATE_PATH_MARKER" }, { runtime: false });
  check("malformed input is framed before daemon-path resolution", malformed.ok === false && malformed.error.code === "BAD_REQUEST" && !JSON.stringify(malformed).includes("PRIVATE_PATH_MARKER"));
  check("metadata and path refusals created no daemon state", !existsSync(paths.socket) && !existsSync(paths.state));
  const absent = await request({ op: "status" });
  const emptyLog = await request({ op: "log" });
  check("missing log is an explicit empty result without starting the service", emptyLog.ok === true && emptyLog.result.text === "" && !existsSync(paths.socket));
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const logFile = join(paths.state, "daemon.log");
  writeFileSync(logFile, `earlier output\n${"x".repeat(9000)}\ndaemon startup refused: test reason\neyJtest.token.signature\n`, { mode: 0o600 });
  const recentLog = await request({ op: "log" });
  check("recent log is bounded and preserves the service reason", recentLog.ok === true && recentLog.result.truncated === true && recentLog.result.text.includes("daemon startup refused: test reason") && !recentLog.result.text.includes("earlier output") && !recentLog.result.text.includes("eyJtest"));
  const foreignLog = await request({ op: "log", path: logFile });
  check("log never accepts a renderer path", foreignLog.ok === false && foreignLog.error.code === "BAD_REQUEST");
  writeFileSync(logFile, `${"x".repeat(5 * 1024 * 1024)}\nlarge log final reason\n`, { mode: 0o600 });
  const largeLog = await request({ op: "log" });
  check("large native logs return only their recent tail", largeLog.ok === true && largeLog.result.truncated === true && largeLog.result.text.endsWith("large log final reason\n") && Buffer.byteLength(largeLog.result.text) <= 8192);
  const previousLog = join(paths.state, "daemon.previous.log");
  writeFileSync(previousLog, `older launch output\n${"y".repeat(9000)}\nprevious launch final reason\neyJprevious.token\n`, { mode: 0o600 });
  const bothLogs = await request({ op: "log" });
  check("the previous and current launches have independent redacted tails", bothLogs.ok === true && bothLogs.result.truncated === true
    && /^Previous launch:\n.*previous launch final reason\n<redacted>\n.*Current launch:\n.*large log final reason\n$/s.test(bothLogs.result.text)
    && !bothLogs.result.text.includes("older launch output") && Buffer.byteLength(bothLogs.result.text) <= 8192);
  const [, previousPart = "", currentPart = ""] = /^Previous launch:\n(.*)\n\nCurrent launch:\n(.*)$/s.exec(bothLogs.result.text) ?? [];
  check("two long launches share the view evenly", previousPart.length > 4000 && currentPart.length > 4000);
  writeFileSync(previousLog, "short previous launch\n", { mode: 0o600 });
  const unevenLogs = await request({ op: "log" });
  check("a short previous launch leaves its room to the current one", unevenLogs.ok === true && unevenLogs.result.text.startsWith("Previous launch:\nshort previous launch\n\n\nCurrent launch:\n")
    && Buffer.byteLength(unevenLogs.result.text) === 8192);
  rmSync(previousLog);
  symlinkSync(logFile, previousLog);
  const unsafeHistory = await request({ op: "log" });
  check("an unsafe previous log is named as unread and does not block the current log", unsafeHistory.ok === true && Buffer.byteLength(unsafeHistory.result.text) <= 8192
    && unsafeHistory.result.text.startsWith("Previous launch:\nThis log couldn't be read.\n\nCurrent launch:\n") && unsafeHistory.result.text.endsWith("large log final reason\n"));
  rmSync(previousLog);
  writeFileSync(logFile, "service is writing\n", { mode: 0o600 });
  const writer = spawn(process.execPath, ["--input-type=module", "-e", 'import { appendFileSync } from "node:fs"; const file = process.argv[1]; setInterval(() => appendFileSync(file, "concurrent service output\\n".repeat(200)), 1);', logFile], { env: {}, stdio: "ignore" });
  try {
    for (let i = 0; i < 4; i++) {
      const growing = await request({ op: "log" });
      check("a writing service does not conflict with its bounded log view", growing.ok === true && growing.result.text.includes("concurrent service output") && Buffer.byteLength(growing.result.text) <= 8192);
    }
  } finally { writer.kill(); await new Promise(resolve => writer.once("exit", resolve)); }
  rmSync(logFile);
  const spaceRoot = daemonManagerRoot("team", homeCotalDir()), spaceLog = join(spaceRoot, "manager.log");
  const noSpaceLog = await request({ op: "log", space: "team" });
  check("a space without a log is an explicit empty result", noSpaceLog.ok === true && noSpaceLog.result.text === "" && noSpaceLog.result.truncated === false);
  mkdirSync(spaceRoot, { recursive: true, mode: 0o700 });
  writeFileSync(spaceLog, `earlier agent host output\n${"z\\".repeat(20_000)}\nagent start failed: test reason\neyJspace.token.signature\n`, { mode: 0o600 });
  const ofSpace = await request({ op: "log", space: "team" });
  check("a space's log is its own, bounded and redacted", ofSpace.ok === true && ofSpace.result.truncated === true && ofSpace.result.text.endsWith("agent start failed: test reason\n<redacted>\n")
    && !ofSpace.result.text.includes("earlier agent host output") && Buffer.byteLength(ofSpace.result.text) <= 24 * 1024);
  check("a space's log fits one reply line of the app", Buffer.byteLength(JSON.stringify(ofSpace)) <= 64 * 1024);
  writeFileSync(spaceLog, `${"eyJ ".repeat(8000)}\nagent start failed: last line\n`, { mode: 0o600 });
  const hidden = await request({ op: "log", space: "team" }), line = Buffer.byteLength(JSON.stringify(hidden));
  check("a log that grows by what it hides fits too, and keeps its newest part", hidden.ok === true && hidden.result.truncated === true && line <= 64 * 1024 && line > 48 * 1024
    && hidden.result.text.endsWith("agent start failed: last line\n") && !hidden.result.text.includes("eyJ"));
  const consoleLink = "console: http://127.0.0.1:41234/#t=consolekey0123456789\n", afterLink = "agent start failed: after the link\n";
  writeFileSync(spaceLog, consoleLink + afterLink, { mode: 0o600 });
  const linked = await request({ op: "log", space: "team" });
  check("a space's log shows a console link without its key", linked.ok === true && linked.result.text === `console: http://127.0.0.1:41234/#t=<redacted>\n${afterLink}`);
  // The shown part of this log begins inside the key.
  writeFileSync(spaceLog, consoleLink + "w".repeat(24 * 1024 - afterLink.length - 9) + "\n" + afterLink, { mode: 0o600 });
  const cutLink = await request({ op: "log", space: "team" });
  check("a log whose shown part begins inside a key shows no part of the key", cutLink.ok === true && cutLink.result.truncated === true && cutLink.result.text.startsWith("\nwww")
    && !/[0-9]/.test(cutLink.result.text) && cutLink.result.text.endsWith(afterLink));
  const ownLog = await request({ op: "log" });
  check("the background service's own log stays apart", ownLog.ok === true && ownLog.result.text === "");
  const escaped = await request({ op: "log", space: "../team" });
  check("a space's log never accepts a path", escaped.ok === false && escaped.error.code === "BAD_REQUEST");
  chmodSync(spaceLog, 0o644);
  const readable = await request({ op: "log", space: "team" });
  check("a log that others can read is not shown", readable.ok === false && !JSON.stringify(readable).includes("agent start failed"));
  rmSync(spaceRoot, { recursive: true });

  check("missing daemon is not reported connected", absent.ok === false);
  daemon = await serveDaemon({ paths, version, peerUid: (sock) => peerCredentials(sock).uid });
  const appPeer = await openVerified({ paths });
  try {
    appPeer.write(`${JSON.stringify({ v: 1, id: "app", op: "agent-app-install", appVersion: version, name: "claude" })}\n`);
    const refused = JSON.parse(await readLine(appPeer, 5000));
    check("the daemon socket never runs an installer directly", refused.ok === false && refused.error.code === "UNKNOWN_OP");
  } finally { appPeer.destroy(); }
  const foregroundApps = await request({ op: "agent-apps" });
  check("the actual Desktop bridge names a foreground daemon without native provenance", foregroundApps.ok === true && foregroundApps.result.management === "foreground");
  const status = await request({ op: "status" });
  check("kernel-authenticated bridge reaches the actual daemon pid", status.ok === true && status.result.pid === process.pid);
  check("local readiness is explicit", status.result.state === "ready");
  for (const id of ["hold", "hold-again"]) {
    const peer = await openVerified({ paths });
    try {
      peer.write(`${JSON.stringify({ v: 1, id, op: "service-hold-admission" })}\n`);
      const reply = JSON.parse(await readLine(peer, 5000));
      check("the live daemon grants a connection-scoped hold with a fresh agent list", reply.ok === true && reply.id === id && Array.isArray(reply.result.agents) && reply.result.agents.length === 0);
    } finally { peer.end(); await new Promise<void>(resolve => peer.once("close", resolve)); }
  }
  const managed = join(root, "managed"); mkdirSync(managed, { mode: 0o700 });
  const selected = await request({ op: "status" }, { daemonHome: managed });
  check("lazy resolution preserves the explicitly selected daemon home", selected.ok === false && selected.error.code === "NOT_RUNNING");
  chmodSync(managed, 0o755);
  const loose = await request({ op: "status" }, { daemonHome: managed });
  check("selected-home protection refusals remain framed without repairing permissions", loose.ok === false && loose.error.code === "DIR_WRONG_MODE" && (statSync(managed).mode & 0o777) === 0o755);
  const list = await request({ op: "spaces", refresh: false });
  check("fresh daemon has an empty truthful space list", list.ok === true && list.result.kind === "spaces" && list.result.refresh === "not-requested" && list.result.spaces.length === 0);
  const sync = await request({ op: "spaces", refresh: true });
  check("unsigned-in catalog refresh reports that sign-in is required", sync.ok === true && sync.result.refresh === "not-signed-in" && sync.result.signedInProviders.length === 0 && sync.result.spaces.length === 0);
  recordMesh({ space: "saved-local", server: "nats://127.0.0.1:4222", mode: "open", root, ts: new Date().toISOString() });
  const savedList = await request({ op: "spaces", refresh: true });
  check("unsigned-in desktop refresh retains saved spaces", savedList.ok === true && savedList.result.refresh === "not-signed-in" && savedList.result.spaces[0]?.space === "saved-local");
  check("local spaces omit catalog kind and role", !("kind" in savedList.result.spaces[0]) && !("role" in savedList.result.spaces[0]));
  recordMesh({ space: "saved-local", server: "nats://127.0.0.1:4222", mode: "open", root, ts: new Date().toISOString(), catalogId: "sp_saved", catalogKind: "personal", catalogRole: "owner" });
  const metadata = await request({ op: "spaces" });
  check("desktop reply carries saved catalog kind and role", metadata.ok === true && metadata.result.spaces[0]?.kind === "personal" && metadata.result.spaces[0]?.role === "owner");
  for (const flags of [[], ["--plain"]]) {
    const refused = await request({}, { cli: ["spaces", "--refresh", ...flags], exit: 2 });
    check(`unsigned-in CLI refresh ${flags.join(" ") || "default"} refuses with a sign-in step`, refused.stdout.includes("saved-local") && refused.stdout.includes("Catalog refresh: not-signed-in") && !refused.stdout.includes("Catalog refresh: complete") && refused.stderr.includes("No provider is signed in") && /cotal daemon login --idp (?:'<url>'|<url>)/.test(refused.stderr));
  }
  const refused = await request({}, { cli: ["spaces", "--refresh", "--json"], exit: 2 });
  check("unsigned-in JSON refresh retains the list with an authentication refusal", refused.outcome === "refused" && refused.error.code === "AUTH_REQUIRED" && refused.result.refresh === "not-signed-in" && refused.result.spaces[0]?.space === "saved-local");
  const unchanged = await request({}, { cli: ["spaces", "--json"] });
  check("listing without refresh still succeeds when signed out", unchanged.outcome === "ok" && unchanged.result.refresh === "not-requested");
  const invalidNames = ["space.with.dot", "s".repeat(65), "équipe"];
  const validNames = ["space_with_dot", "A", "s".repeat(64)];
  for (const space of [...invalidNames, ...validNames]) recordMesh({ space, server: "nats://127.0.0.1:4222", mode: "open", root, ts: new Date().toISOString() });
  const records = invalidNames.map((space) => join(homeCotalDir(), "meshes", `${spaceSegment(space)}.json`));
  const beforeRecords = records.map((file) => readFileSync(file, "utf8"));
  const control = await request({}, { cli: ["connect-check", "--space", "space_with_dot", "--json"], exit: 2 });
  check("addressable open-mode control reaches the connection check", control.error.code === "UNSUPPORTED" && control.error.cause.code === "NOT_USER_AUTH");
  const broken = join(homeCotalDir(), "meshes", "broken.json");
  writeFileSync(broken, "{", { mode: 0o600 });
  const filtered = await request({ op: "spaces" });
  check("desktop lists only addressable spaces and counts unsupported names beside damaged records", filtered.ok === true && filtered.result.unreadable === invalidNames.length + 1 && filtered.result.spaces.length === validNames.length + 1 && filtered.result.spaces.every((entry: { space: string }) => ["saved-local", ...validNames].includes(entry.space)));
  const partial = await request({}, { cli: ["spaces", "--json"], exit: 4 });
  check("CLI JSON reports a partial listing with the same unreadable count and spaces", partial.outcome === "partial" && partial.result.unreadable === filtered.result.unreadable && JSON.stringify(partial.result.spaces) === JSON.stringify(filtered.result.spaces));
  const partialText = await request({}, { cli: ["spaces", "--plain"], exit: 4 });
  check("CLI text does not offer dotted names and reports unreadable registrations", !partialText.stdout.includes("space.with.dot") && partialText.stdout.includes("space_with_dot") && /Unreadable:\s+4/.test(partialText.stdout));
  for (const entry of filtered.result.spaces as { space: string }[]) {
    for (const op of ["connect-check", "register", "service-connect", "service-disconnect", "service-status"] as const) {
      check(`listed ${entry.space} is addressable by ${op} on both boundaries`, parseDesktopRequest({ op, space: entry.space }).op === op && parseRequest(JSON.stringify({ v: 1, id: "test", op, space: entry.space })).ok);
    }
  }
  for (const space of invalidNames) {
    assert.throws(() => parseDesktopRequest({ op: "connect-check", space }));
    check("unsupported registry name remains refused by the daemon protocol", !parseRequest(JSON.stringify({ v: 1, id: "test", op: "connect-check", space })).ok);
  }
  check("listing leaves unsupported and damaged records unchanged", records.every((file, i) => readFileSync(file, "utf8") === beforeRecords[i]) && readFileSync(broken, "utf8") === "{");
  const callsBeforeInstall = native.operations().length;
  const foreignInstall = await request({ op: "install" });
  check(`an answering daemon without an installed service is not adopted (got ${foreignInstall.error?.code ?? foreignInstall.ok})`, foreignInstall.ok === false && foreignInstall.error.code === "CONFLICT");
  check("the conflict identifies the unowned daemon", foreignInstall.error.message === "an unowned daemon is already running; no service was installed");
  check("refused adoption creates neither a service receipt nor a unit", !existsSync(join(paths.state, "service-unit.json")) && !existsSync(native.unitPath));
  assert.deepEqual(native.operations().slice(callsBeforeInstall), ["directory-read"], "refused adoption reads only the native unit directory"); checks++;
  const before = daemon.counters.framesDecoded;
  const bad = await request({ op: "install", command: "foreign" });
  check("extra fields are refused before daemon effects", bad.ok === false && bad.error.code === "BAD_REQUEST" && daemon.counters.framesDecoded === before);

  // Stream > 100 pushed status frames over one status-watch connection without hitting MAX_REQUESTS_PER_CONNECTION (64).
  const watchFrames: Record<string, any>[] = [];
  const watchOut = new PassThrough();
  let watchBuf = "";
  watchOut.setEncoding("utf8");
  watchOut.on("data", (chunk: string) => {
    watchBuf += chunk;
    for (;;) {
      const nl = watchBuf.indexOf("\n");
      if (nl < 0) break;
      const line = watchBuf.slice(0, nl);
      watchBuf = watchBuf.slice(nl + 1);
      if (line.trim()) watchFrames.push(JSON.parse(line));
    }
  });
  const watchDone = runDesktopBridge({
    version,
    resolveTarget: () => ({ paths }),
    peerUid: (sock) => peerCredentials(sock).uid,
    input: Readable.from(['{"op":"status-watch"}\n']),
    output: watchOut,
  });
  const waitWatchCount = async (targetCount: number) => {
    const until = Date.now() + 10_000;
    while (watchFrames.filter(f => f.event === "status").length < targetCount && Date.now() < until) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  await waitWatchCount(1);
  check("status-watch emits initial status frame with watchMode push", watchFrames[0]?.event === "status" && watchFrames[0]?.watchMode === "push" && watchFrames[0]?.result?.version === version);
  const peerUid = (sock: import("node:net").Socket) => peerCredentials(sock).uid;
  for (let i = 1; i <= 105; i++) {
    await exchangeDesktopRequest({ paths, peerUid }, { op: "name", name: `watch-host-${i}` });
    await waitWatchCount(i + 1);
  }
  const statusEvents = watchFrames.filter(f => f.event === "status");
  check("status-watch streams > 100 pushed status frames on one connection", statusEvents.length === 106 && statusEvents.at(-1)?.result?.computer === "watch-host-105");
  await daemon.close(); daemon = undefined;
  await watchDone;
  check("status-watch emits closed result when daemon closes", watchFrames.at(-1)?.event === "result" && watchFrames.at(-1)?.ok === true && watchFrames.at(-1)?.result?.closed === true);

  daemon = await serveDaemon({ paths, version: "0.0.0-test-skew", peerUid: (sock) => peerCredentials(sock).uid });
  const skewFrames: any[] = [];
  const skewDaemon = daemon;
  const skewOutput = new PassThrough();
  skewOutput.on("data", bytes => {
    skewFrames.push(JSON.parse(String(bytes)));
    if (skewFrames.length === 1) void skewDaemon.close();
  });
  await runDesktopBridge({ resolveTarget: () => ({ paths }), version, input: Readable.from(['{"op":"status-watch"}\n']),
    output: skewOutput });
  check("status-watch streams the compatible service's actual version", skewFrames[0]?.event === "status" && skewFrames[0]?.result.version === "0.0.0-test-skew");
  const update = { current: "0.0.0-test-skew", automatic: false, failures: 0, lastResult: "fixture" };
  daemon = await serveDaemon({ paths, version: "0.0.0-test-skew", updateStatus: () => update, peerUid: (sock) => peerCredentials(sock).uid });
  daemon.generationPending(version, "The old service cannot activate. Run `cotal daemon restart`.");
  const pending = await request({ op: "status" });
  check("desktop status does not expose a terminal instruction in generation state", !JSON.stringify(pending.result.generation).includes("cotal daemon restart"));
  for (const op of ["name", "update-settings"] as const) {
    const reply = await request({ op });
    check(`${op} returns sanitized generation state`, reply.ok && !JSON.stringify(reply.result).includes("cotal daemon restart"));
  }
  const beforeRegister = daemon.counters.framesDecoded;
  const skew = await request({ op: "register", space: "test" });
  check("compatible service decides whether to register", skew.ok === true || skew.error.code !== "VERSION_MISMATCH");
  check("register request reached the compatible service", daemon.counters.framesDecoded === beforeRegister + 2);
  const savedAcrossUpgrade = await request({ op: "spaces", refresh: false });
  check("a replacement app can list saved spaces without mutating a compatible old daemon", savedAcrossUpgrade.ok === true && Array.isArray(savedAcrossUpgrade.result.spaces));
  const refreshAcrossUpgrade = await request({ op: "spaces", refresh: true });
  check("catalog refresh is forwarded to the compatible service", refreshAcrossUpgrade.ok === true || refreshAcrossUpgrade.error.code !== "VERSION_MISMATCH");
  await daemon.close(); daemon = undefined;

  daemon = await serveDaemon({ paths, version });
  daemon.generationPending("1.0.0", "The old service cannot activate. Run `cotal daemon restart`.");
  mkdirSync(dirname(native.unitPath), { recursive: true, mode: 0o700 });
  const unit = `[Service]\nExecStart="${process.execPath}" "${join(repo, "bin/cotal.ts")}" daemon serve\n`;
  writeFileSync(native.unitPath, unit, { mode: 0o600 });
  const receipt = join(paths.state, "service-unit.json");
  writeFileSync(receipt, JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath: native.unitPath, unitSha256: createHash("sha256").update(unit).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
  try {
    const installed = await request({ op: "install" });
    check("install returns sanitized nested status", installed.ok && installed.result.status.generation?.waiting === "The background service is checking the installed version.");
  } finally {
    await daemon.close(); daemon = undefined;
    rmSync(receipt); rmSync(native.unitPath);
  }

  // `install` picks up an older service without touching any space. Every daemon below counts the requests its worker handles.
  const seen: string[] = [];
  const counters: ServerCounters = { accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0, loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0, serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0 };
  type Hosted = ReturnType<typeof createHostedManagers>;
  const countingDaemon = (served: string, hosted?: (real: Hosted) => Partial<Hosted>) => serveDaemon({ paths, version: served, worker: async (opts, home, services, notify): Promise<DaemonRequestWorker> => {
    const createManagers = (...args: Parameters<typeof createHostedManagers>): Hosted => { const real = createHostedManagers(...args); return hosted ? { ...real, ...hosted(real) } as Hosted : real; };
    const real = await createDaemonWorker(DAEMON_OWNER_PROTOCOLS, { opts, machineHome: home, services, diskFull: createDiskFullState(notify), counters, notifyStatusWatchers: notify, createManagers });
    return { ...real, handle: (req: Parameters<DaemonRequestWorker["handle"]>[0], ...rest: unknown[]) => { seen.push(req.op); return (real.handle as (...args: unknown[]) => unknown)(req, ...rest) as ReturnType<DaemonRequestWorker["handle"]>; } };
  } });
  const spaceOps = ["space-intent", "manager-start", "register", "register-again", "service-connect"];
  const changingOps = ["stop", "start", "restart", "daemon-reload", "enable", "disable"];
  const nativeChanges = () => native.operations().filter(op => changingOps.includes(op));
  const olderVersion = "0.0.0-older";
  const owned = (entry = join(repo, "bin/cotal.ts")) => {
    mkdirSync(dirname(native.unitPath), { recursive: true, mode: 0o700 });
    const text = `[Service]\nExecStart="${process.execPath}" "${entry}" daemon serve\n`;
    writeFileSync(native.unitPath, text, { mode: 0o600 });
    writeFileSync(join(paths.state, "service-unit.json"), JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath: native.unitPath, unitSha256: createHash("sha256").update(text).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
    return () => { rmSync(join(paths.state, "service-unit.json"), { force: true }); rmSync(native.unitPath, { force: true }); };
  };
  // A stand-in Manager set (the worker's own `createManagers` parameter) answers the restart fence and the resume. This harness stands no live agent and no
  // running hosted Manager, so those two are read at the daemon's own calls. The stand-in swaps in a daemon of the served version when the recorder sees `stop`.
  const alpha = { space: "alpha", state: "answering", restarts: 0 } as ReturnType<Hosted["all"]>[number];
  const refuse = (code: "SEATS_ACTIVE" | "GENERATION_PENDING") => new HostedManagerRefusal(code, `hosted Manager for alpha: ${code}`, "wait");
  const swapOnStop = (served: string, hosted?: (real: Hosted) => Partial<Hosted>) => {
    const stops = native.operations().filter(op => op === "stop").length;
    let swapped: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (swapped || native.operations().filter(op => op === "stop").length === stops) return;
      swapped = (async () => { await daemon?.close(); daemon = await countingDaemon(served, hosted); })();
    }, 20);
    return async () => { clearInterval(timer); await swapped; };
  };
  // Every row of this block records its own reading, so one failing row does not hide the rows after it. The suite ends 1 with the list.
  const failedRows: string[] = [];
  let rowTotal = 0;
  const row = (id: string, name: string, ok: unknown, detail = "") => {
    rowTotal++;
    if (ok) { checks++; console.log(`  ✓ ${id} ${name}`); return; }
    failedRows.push(id);
    console.log(`  ✗ ${id} ${name}${detail ? ` | ${detail}` : ""}`);
  };
  const shape = (r: Record<string, any>) => JSON.stringify({ ok: r.ok, code: r.error?.code, installed: r.result?.installed, refresh: r.result?.serviceRefresh, owner: r.result?.serviceOwner, version: r.result?.status?.version });
  const FIELD = "acceptsPending";
  const pickup = { op: "install", [FIELD]: true };
  const group = async (name: string, run: () => Promise<void>) => {
    try { await run(); } catch (error) { failedRows.push(name); console.log(`  ✗ ${name} threw | ${String((error as Error).message ?? error).slice(0, 200)}`); }
  };
  await group("G1-controls", async () => {
    daemon = await countingDaemon(version);
    const undo = owned();
    try {
      const changes = nativeChanges().length;
      const same = await request({ op: "install" });
      row("R1", "install at the same version returns the installed status", same.ok === true && same.result?.installed === true && same.result.status?.version === version, shape(same));
      row("R2", "install at the same version changes nothing native", nativeChanges().length === changes, `native changes=${nativeChanges().length - changes}`);
    } finally { undo(); await daemon?.close(); daemon = undefined; }
  });
  await group("G2-unowned", async () => {
    daemon = await countingDaemon(olderVersion);
    try {
      const before = native.operations().length;
      const foreign = await request({ op: "install" });
      row("R3", "install against an older daemon this installation does not own answers CONFLICT", foreign.ok === false && foreign.error?.code === "CONFLICT" && foreign.error.message === "an unowned daemon is already running; no service was installed", shape(foreign));
      row("R4", "that refusal reads only the native unit directory", JSON.stringify(native.operations().slice(before)) === JSON.stringify(["directory-read"]), JSON.stringify(native.operations().slice(before)));
    } finally { await daemon?.close(); daemon = undefined; }
  });
  await group("G3-older-owned", async () => {
    daemon = await countingDaemon(olderVersion);
    const undo = owned();
    const settle = swapOnStop(version);
    try {
      const counted = await request({ op: "register", space: "counted" });
      row("R5", "the stand-in counts a request the bridge forwards", counted.v === 1 && seen.filter(op => op === "register").length === 1, `register seen=${seen.filter(op => op === "register").length}`);
      seen.length = 0;
      const opsBefore = native.operations().length;
      const picked = await request(pickup);
      await settle();
      row("R6", "install against an older owned daemon sends no space-intent, manager-start, registration or service-connect", spaceOps.every(op => !seen.includes(op)), `seen=${seen.join(",")}`);
      row("R7", "install against an older owned daemon is not refused as a conflict", picked.error?.code !== "CONFLICT" && picked.ok === true && picked.result?.installed === true, shape(picked));
      const ran = native.operations().slice(opsBefore);
      row("R8", "the recorded service was stopped and started to load this version", ran.includes("stop") && ran.includes("start"), `native changes=${ran.filter(op => changingOps.includes(op)).length}`);
      const after = await request({ op: "status" });
      row("R9", "the service answers at this version after install", after.ok === true && after.result?.version === version, `status version=${after.result?.version}`);
    } finally { await settle(); undo(); await daemon?.close(); daemon = undefined; }
  });
  await group("G4-other-installation", async () => {
    daemon = await countingDaemon(olderVersion);
    const undo = owned(join(root, "other-installation", "cotal.ts"));
    try {
      const changes = nativeChanges().length;
      seen.length = 0;
      const other = await request(pickup);
      row("R10", "install against an older daemon another installation owns restarts nothing", nativeChanges().length === changes, `native changes=${nativeChanges().length - changes}`);
      row("R11", "that daemon still answers at its own version", (await request({ op: "status" })).result?.version === olderVersion);
      row("R12", "the result names the installation that owns the service, and no restart was requested", other.ok === true && other.result?.serviceOwner?.kind === "cli" && other.result?.serviceRefresh?.state !== "refreshed" && nativeChanges().length === changes, shape(other));
      row("R13", "the closed reason is another-installation", other.result?.serviceRefresh?.state === "pending" && other.result.serviceRefresh.reason === "another-installation", shape(other));
      row("R14", "no space operation reached the daemon while that was answered", spaceOps.every(op => !seen.includes(op)), `seen=${seen.join(",")}`);
    } finally { undo(); await daemon?.close(); daemon = undefined; }
  });
  await group("G6-fence", async () => {
    let fenced = 0;
    daemon = await countingDaemon(olderVersion, () => ({ all: () => [alpha], prepareGenerationRestart: async () => { fenced++; throw refuse("SEATS_ACTIVE"); } }));
    const undo = owned();
    try {
      seen.length = 0;
      const changes = nativeChanges().length;
      const held = await request(pickup);
      row("R15", "install with a seat held asks the restart fence once", fenced === 1 && seen.includes("managers-prepare-restart"), `fence calls=${fenced}`);
      row("R16", "the fence's refusal restarts nothing and stops no agent", nativeChanges().length === changes && !seen.includes("managers-stop"), `native changes=${nativeChanges().length - changes}`);
      row("R17", "the result says the refresh is pending because agents are running", held.ok === true && held.result?.serviceRefresh?.state === "pending" && held.result.serviceRefresh.reason === "agents-running", shape(held));
    } finally { undo(); await daemon?.close(); daemon = undefined; }
  });
  await group("G7-space-stays-on", async () => {
    const intent = join(homeCotalDir(), "daemon", spaceSegment("alpha"), "manager-host.json");
    mkdirSync(dirname(intent), { recursive: true, mode: 0o700 });
    writeFileSync(intent, JSON.stringify({ v: 1, space: "alpha" }), { mode: 0o600 });
    const resumed: boolean[] = [];
    const resuming = () => ({ resume: async () => { resumed.push(existsSync(intent)); } });
    daemon = await countingDaemon(olderVersion, resuming);
    const undo = owned();
    const settle = swapOnStop(version, resuming);
    try {
      seen.length = 0;
      const picked = await request(pickup);
      await settle();
      await daemon?.workerReady;
      row("R18", "install picks the older service up", picked.ok === true && picked.result?.installed === true, shape(picked));
      row("R19", "the new daemon resumed the hosted spaces itself, from the intent still on disk", resumed.length === 2 && resumed[1] === true && existsSync(intent), `resumes=${JSON.stringify(resumed)}`);
      row("R20", "no space operation was sent to turn that space on", spaceOps.every(op => !seen.includes(op)), `seen=${seen.join(",")}`);
    } finally { await settle(); undo(); rmSync(dirname(intent), { recursive: true, force: true }); await daemon?.close(); daemon = undefined; }
  });
  await group("G8-unconfirmed", async () => {
    daemon = await countingDaemon(olderVersion);
    const undo = owned();
    try {
      const opsBefore = native.operations().length;
      const silent = await request(pickup, { timeoutMs: 100_000 });
      const ran = native.operations().slice(opsBefore);
      row("R21", "install requested the restart", ran.includes("stop") && ran.includes("start"), `native changes=${ran.filter(op => changingOps.includes(op)).length}`);
      row("R22", "a restart not confirmed within the wait answers pending and unconfirmed", silent.ok === true && silent.result?.serviceRefresh?.state === "pending" && silent.result.serviceRefresh.reason === "unconfirmed", shape(silent));
      row("R23", "it does not answer installed with the current version", silent.result?.status?.version !== version, shape(silent));
    } finally { undo(); await daemon?.close(); daemon = undefined; }
  });
  await group("G9-failed-restart", async () => {
    const nativeContext = join(root, "native-context.json");
    const contextBefore = readFileSync(nativeContext, "utf8");
    let prepared = 0, aborted = 0;
    daemon = await countingDaemon(olderVersion, () => ({ all: () => [alpha], prepareGenerationRestart: async () => { prepared++; }, abortGenerationRestart: async () => { aborted++; } }));
    const undo = owned();
    writeFileSync(nativeContext, JSON.stringify({ ...JSON.parse(contextBefore), failStart: true }), { mode: 0o600 });
    try {
      seen.length = 0;
      const opsBefore = native.operations().length;
      const failed = await request(pickup, { timeoutMs: 100_000 });
      row("R24", "a failed restart answers an error, not an installed result", failed.ok === false && failed.result === undefined && typeof failed.error?.code === "string", shape(failed));
      row("R25", "the native start was attempted", native.operations().slice(opsBefore).filter(op => op === "start").length >= 1, `starts=${native.operations().slice(opsBefore).filter(op => op === "start").length}`);
      row("R26", "the fence was taken once and released once", prepared === 1 && aborted === 1 && seen.filter(op => op === "managers-abort-restart").length === 1, `taken=${prepared} released=${aborted}`);
      row("R27", "no agent was stopped", !seen.includes("managers-stop") && !seen.includes("despawn"), `seen=${seen.join(",")}`);
    } finally { writeFileSync(nativeContext, contextBefore, { mode: 0o600 }); undo(); await daemon?.close(); daemon = undefined; }
  });

  await group("G10-generation-pending", async () => {
    daemon = await countingDaemon(olderVersion, () => ({ all: () => [alpha], prepareGenerationRestart: async () => { throw refuse("GENERATION_PENDING"); } }));
    const undo = owned();
    try {
      seen.length = 0;
      const changes = nativeChanges().length;
      const pending = await request(pickup);
      row("R28", "the fence answering generation-pending gives pending and generation-pending, and restarts nothing", pending.ok === true && pending.result?.serviceRefresh?.state === "pending" && pending.result.serviceRefresh.reason === "generation-pending" && nativeChanges().length === changes && !seen.includes("managers-stop"), shape(pending));
    } finally { undo(); await daemon?.close(); daemon = undefined; }
  });

  const mainRefusal = "the installed daemon does not match this app; no service was started";
  await group("G11-earlier-window", async () => {
    // An earlier window sends the plain request. It must read main's refusal and change nothing, for every pending reason.
    const plain = async (id: string, name: string, hosted: ((real: Hosted) => Partial<Hosted>) | undefined, unit: string | undefined, fenceCalls: () => number) => {
      daemon = await countingDaemon(olderVersion, hosted);
      const undo = owned(unit);
      try {
        seen.length = 0;
        const changes = nativeChanges().length;
        const reply = await request({ op: "install" });
        const stayed = (await request({ op: "status" })).result?.version === olderVersion;
        row(id, name, reply.ok === false && reply.error?.code === "CONFLICT" && reply.error.message === mainRefusal && reply.result === undefined && nativeChanges().length === changes && fenceCalls() === 0 && !seen.includes("managers-prepare-restart") && stayed, `${shape(reply)} native changes=${nativeChanges().length - changes} fence calls=${fenceCalls()}`);
      } finally { undo(); await daemon?.close(); daemon = undefined; }
    };
    let asked = 0;
    await plain("R29", "a plain install against an older owned daemon, the fence saying seats active, reads the conflict and asks nothing", () => ({ all: () => [alpha], prepareGenerationRestart: async () => { asked++; throw refuse("SEATS_ACTIVE"); } }), undefined, () => asked);
    asked = 0;
    await plain("R30", "a plain install, the fence saying generation-pending, reads the conflict and asks nothing", () => ({ all: () => [alpha], prepareGenerationRestart: async () => { asked++; throw refuse("GENERATION_PENDING"); } }), undefined, () => asked);
    await plain("R31", "a plain install, nothing to confirm a restart, reads the conflict and restarts nothing", undefined, undefined, () => 0);
    await plain("R32", "a plain install against a service another installation owns reads the conflict and names no owner", undefined, join(root, "other-installation", "cotal.ts"), () => 0);
  });
  await group("G12-strict-field", async () => {
    // Only the exact request gets the pickup. Every other shape is refused by the bridge before any daemon request or native change.
    daemon = await countingDaemon(olderVersion);
    const undo = owned();
    const idp = "https://example.test/api/auth";
    const refused = async (id: string, name: string, body: Record<string, unknown>, without: Record<string, unknown>) => {
      let parsesWithout = true;
      try { parseDesktopRequest(without); } catch { parsesWithout = false; }
      const frames = daemon!.counters.framesDecoded, changes = nativeChanges().length;
      seen.length = 0;
      const reply = await request(body);
      row(id, name, parsesWithout && reply.ok === false && reply.error?.code === "BAD_REQUEST" && daemon!.counters.framesDecoded === frames && nativeChanges().length === changes && seen.length === 0, `${shape(reply)} parses without the field=${parsesWithout} frames=${daemon!.counters.framesDecoded - frames}`);
    };
    try {
      await refused("R33", "the field as the string true is refused before any effect", { op: "install", [FIELD]: "true" }, { op: "install" });
      await refused("R34", "the field on status is refused before any effect", { op: "status", [FIELD]: true }, { op: "status" });
      await refused("R39", "the field as false is refused before any effect", { op: "install", [FIELD]: false }, { op: "install" });
      await refused("R40", "the field as null is refused before any effect", { op: "install", [FIELD]: null }, { op: "install" });
      await refused("R41", "the field as a number is refused before any effect", { op: "install", [FIELD]: 1 }, { op: "install" });
      await refused("R42", "the field in snake case is refused before any effect", { op: "install", accepts_pending: true }, { op: "install" });
      await refused("R43", "the field with an extra field is refused before any effect", { op: "install", [FIELD]: true, space: "alpha" }, { op: "install" });
      await refused("R44", "the field on setup is refused before any effect", { op: "setup", space: "alpha", idp, [FIELD]: true }, { op: "setup", space: "alpha", idp });
    } finally { undo(); await daemon?.close(); daemon = undefined; }
  });
  await group("G13-already-current-and-unowned", async () => {
    daemon = await countingDaemon(version);
    let undo = owned();
    try {
      const changes = nativeChanges().length;
      const current = await request(pickup);
      row("R36", "the field against a service already at this version answers the status with no refresh and changes nothing", current.ok === true && current.result?.installed === true && !("serviceRefresh" in (current.result ?? {})) && current.result.status?.version === version && nativeChanges().length === changes, shape(current));
    } finally { undo(); await daemon?.close(); daemon = undefined; }
    daemon = await countingDaemon(olderVersion);
    try {
      const before = native.operations().length;
      const foreign = await request(pickup);
      row("R37", "the field against an older daemon this installation does not own answers the unowned conflict", foreign.ok === false && foreign.error?.code === "CONFLICT" && foreign.error.message === "an unowned daemon is already running; no service was installed" && JSON.stringify(native.operations().slice(before)) === JSON.stringify(["directory-read"]), shape(foreign));
    } finally { await daemon?.close(); daemon = undefined; }
  });
  await group("G14-handwritten-service", async () => {
    // A hand-written service stands for one this daemon code cannot be: it reports no inventory, or does not know the restart fence.
    const handwritten = async (managers: unknown[] | undefined, run: (got: string[]) => Promise<void>) => {
      const got: string[] = [];
      const lock = holdLifetime(paths.lock);
      const server = createServer((sock) => {
        sock.setEncoding("utf8");
        let buf = "";
        sock.on("data", (chunk: string) => {
          buf += chunk;
          const nl = buf.indexOf("\n");
          if (nl < 0) return;
          const req = JSON.parse(buf.slice(0, nl)) as { id: string; op: string };
          buf = buf.slice(nl + 1);
          got.push(req.op);
          sock.end(`${JSON.stringify(req.op === "status"
            ? { v: 1, id: req.id, ok: true, result: { state: "ready", protocol: 1, version: olderVersion, pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 10, ...(managers ? { managers } : {}), agents: [] } }
            : { v: 1, id: req.id, ok: false, error: { code: "UNKNOWN_OP", message: `unknown op "${req.op}"` } })}\n`);
        });
      });
      await new Promise<void>((resolve) => server.listen(paths.socket, () => resolve()));
      chmodSync(paths.socket, 0o600);
      const undo = owned();
      try { await run(got); }
      finally { undo(); await new Promise<void>((resolve) => server.close(() => resolve())); rmSync(paths.socket, { force: true }); lock.release(); }
    };
    await handwritten(undefined, async (got) => {
      const changes = nativeChanges().length;
      const unknown = await request(pickup);
      row("R35", "a service that reports no inventory is refused with nothing restarted and no fence asked", unknown.ok === false && unknown.error?.code === "LIFECYCLE_BLOCKED" && unknown.error.message === "This service did not report its running agents. Nothing was restarted." && nativeChanges().length === changes && !got.includes("managers-prepare-restart"), `${shape(unknown)} native changes=${nativeChanges().length - changes} got=${got.join(",")}`);
    });
    await handwritten([{ space: "alpha", state: "answering", restarts: 0 }], async (got) => {
      const changes = nativeChanges().length;
      const earlier = await request(pickup);
      row("R38", "a service that does not know the restart fence is refused as unsupported, with nothing restarted and no space request", earlier.ok === false && earlier.error?.code === "UNKNOWN_OP" && nativeChanges().length === changes && got.every(op => op === "status" || op === "managers-prepare-restart") && got.includes("managers-prepare-restart"), `${shape(earlier)} native changes=${nativeChanges().length - changes} got=${got.join(",")}`);
    });
  });

  // Simulate an older pre-status-watch daemon that replies UNKNOWN_OP to status-watch and answers status.
  const lock = holdLifetime(paths.lock);
  const oldServer = createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as { id: string; op: string };
      if (req.op === "status-watch") {
        sock.end(`${JSON.stringify({ v: 1, id: req.id, ok: false, error: { code: "UNKNOWN_OP", message: 'unknown op "status-watch"' } })}\n`);
      } else if (req.op === "spaces") {
        sock.end(`${JSON.stringify({ v: 1, id: req.id, ok: false, error: { code: "UNKNOWN_FIELD", message: 'unknown request field "refresh"' } })}\n`);
      } else if (req.op === "status") {
        sock.end(`${JSON.stringify({ v: 1, id: req.id, ok: true, result: { state: "ready", protocol: 1, version: "0.164.15", pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 10, managers: [], agents: [] } })}\n`);
      }
    });
  });
  await new Promise<void>((resolve) => oldServer.listen(paths.socket, () => resolve()));
  chmodSync(paths.socket, 0o600);
  try {
    const unknownField = await request({ op: "spaces", refresh: true });
    check("a compatible service that lacks a requested field returns a plain refusal", unknownField.error?.code === "UNKNOWN_OP" && unknownField.error.message === "The running background service does not support this action.");
    const unknownOpReply = await request({ op: "status-watch" });
    check(
      "pre-status-watch daemon reports only the unsupported operation",
      unknownOpReply.ok === false &&
        unknownOpReply.error?.code === "UNKNOWN_OP" &&
        unknownOpReply.error?.message === "The running background service does not support this action.",
    );
  } finally {
    await new Promise<void>((resolve) => oldServer.close(() => resolve()));
    rmSync(paths.socket, { force: true });
    lock.release();
  }

  // A service that hangs keeps the connection of a watch open. Only asking it again tells that from one that has nothing to say.
  const hangLock = holdLifetime(paths.lock);
  let questions = 0, said = "";
  const hanging = createServer((sock) => {
    sock.setEncoding("utf8").on("error", () => {}).once("data", (line: string) => {
      const { id } = JSON.parse(line) as { id: string };
      // The watch and the two questions after it are answered, and the third question is not.
      if (++questions <= 3) sock.write(`${JSON.stringify({ v: 1, id, ok: true, event: "status", result: { state: "ready", protocol: 1, version, pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 10, managers: [], agents: [] } })}\n`);
    });
  });
  await new Promise<void>((resolve) => hanging.listen(paths.socket, () => resolve()));
  chmodSync(paths.socket, 0o600);
  try {
    const output = new PassThrough();
    output.setEncoding("utf8").on("data", (chunk: string) => { said += chunk; });
    await runDesktopBridge({ version, resolveTarget: () => ({ paths }), peerUid: (sock) => peerCredentials(sock).uid, watchCheck: { everyMs: 20, replyMs: 1500 }, input: Readable.from(['{"op":"status-watch"}\n']), output });
    await new Promise(resolve => setImmediate(resolve));
    const frames = said.trim().split("\n").map(line => JSON.parse(line) as Record<string, any>);
    check(`a watch goes on while the service answers, and ends as a failure once it hangs (${questions} questions, ${said.trim()})`,
      questions === 4 && frames.map(frame => frame.event).join() === "status,result" && frames[1]!.ok === false && frames[1]!.error?.code === "OPERATION_FAILED");
  } finally {
    await new Promise<void>((resolve) => hanging.close(() => resolve()));
    rmSync(paths.socket, { force: true });
    hangLock.release();
  }
  // The right envelope around nothing is no answer. Only a status or a refusal says how the service is.
  const saysLock = holdLifetime(paths.lock);
  let body: Record<string, unknown> = {};
  const saying = createServer((sock) => {
    sock.setEncoding("utf8").on("error", () => {}).once("data", (line: string) => { sock.write(`${JSON.stringify({ v: 1, id: (JSON.parse(line) as { id: string }).id, ...body })}\n`); });
  });
  await new Promise<void>((resolve) => saying.listen(paths.socket, () => resolve()));
  chmodSync(paths.socket, 0o600);
  try {
    const verdicts: string[] = [];
    for (const next of [
      { ok: true, event: "status", result: { state: "ready" } }, { ok: false, error: { code: "UNKNOWN_OP", message: "no" } },
      { ok: true }, { ok: true, event: "status", result: null }, { ok: true, event: "status" }, { ok: true, result: { state: "ready" } }, { ok: false }, { ok: false, error: { message: "no" } }, {},
    ]) {
      body = next;
      verdicts.push(await daemonAnswers({ paths, peerUid: (sock) => peerCredentials(sock).uid }, 1500).then(() => "answers", () => "silent"));
    }
    check(`a service counts as answering only with its status or a refusal (${verdicts.join(", ")})`, verdicts.join() === ["answers", "answers", ...Array<string>(7).fill("silent")].join());
  } finally {
    await new Promise<void>((resolve) => saying.close(() => resolve()));
    rmSync(paths.socket, { force: true });
    saysLock.release();
  }
  const confirmedEmptyRestart = await request({ op: "restart", confirm: true, agents: [] });
  assert.equal(confirmedEmptyRestart.error?.native?.code, "SERVICE_ABSENT",
    `confirming an empty list must reach service dispatch: ${JSON.stringify(confirmedEmptyRestart)}`);
  checks++;
  console.log(`install rows: ${rowTotal - failedRows.length} PASS, ${failedRows.length} FAIL of ${rowTotal}`);
  assert.equal(failedRows.length, 0, `install rows that failed: ${failedRows.join(" ")}`);
  console.log(`daemon-desktop: ${checks} passed, 0 failed (native Linux IPC; no service install, login or broker)`);
} finally {
  await daemon?.close();
  for (const key of Object.keys(process.env)) if (!saved.some(([name]) => name === key)) delete process.env[key];
  for (const [key, value] of saved) process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
}
