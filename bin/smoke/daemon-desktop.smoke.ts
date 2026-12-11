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
import { openVerified, readLine } from "../daemon/client.js";
import { exchangeDesktopRequest, parseDesktopRequest, readDesktopRequest, runDesktopBridge } from "../daemon/desktop.js";
import { holdLifetime } from "../daemon/lifetime.js";
import { serveDaemon, type RunningDaemon } from "../daemon/server.js";
import { parseRequest } from "../daemon/protocol.js";
import { desktopNativeFixture } from "./fixtures/daemon-desktop-native.js";

if (process.platform !== "linux") skipSuite("daemon-desktop: live Linux control only; native macOS/Windows acceptance is separate");
let checks = 0;
function check(name: string, value: unknown): void { assert.ok(value, name); checks++; console.log(`  ✓ ${name}`); }
for (const input of [{ op: "exec", command: "sh" }, { op: "status", path: "/tmp/foreign" }, { op: "install", argv: [] }, { op: "spaces", refresh: "yes" }, { op: "register", space: "a b" }, { op: "login", idp: "file:///tmp/auth" }, { op: "login", idp: "https://user:pass@example.com" }]) {
  assert.throws(() => parseDesktopRequest(input)); checks++;
}
check("status admits only its closed shape", parseDesktopRequest({ op: "status" }).op === "status");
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
async function request(value: unknown, opts: { runtime?: boolean | string; daemonHome?: string; cli?: string[]; exit?: number } = {}): Promise<Record<string, any>> {
  const env: NodeJS.ProcessEnv = {
    HOME: process.env.HOME, COTAL_HOME: process.env.COTAL_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, XDG_DATA_HOME: process.env.XDG_DATA_HOME, XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    TMPDIR: root, POSIXLY_CORRECT: process.env.POSIXLY_CORRECT,
    ...native.env,
  };
  if (opts.runtime === false) delete env.XDG_RUNTIME_DIR;
  else if (typeof opts.runtime === "string") env.XDG_RUNTIME_DIR = opts.runtime;
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [...(typeof opts.runtime === "string" ? ["--import", noPerUserRuntime] : []), "--import", native.preload, "--import", import.meta.resolve("tsx"), join(repo, "bin/cotal.ts"), "daemon", ...(opts.cli ?? ["desktop"]), ...(opts.daemonHome ? ["--daemon-home", opts.daemonHome] : [])], { cwd: root, env: smokeTelemetryEnv(env), stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "", stderr = "";
    const deadline = setTimeout(() => { child.kill("SIGKILL"); }, 30_000);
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
  const runtimeMessage = "The daemon runtime path is unavailable or too long. On Linux, check XDG_RUNTIME_DIR for the intended operating-system user.";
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
    && !bothLogs.result.text.includes("older launch output") && Buffer.byteLength(bothLogs.result.text) <= 2 * 8192 + 64);
  rmSync(previousLog);
  symlinkSync(logFile, previousLog);
  const unsafeHistory = await request({ op: "log" });
  check("an unsafe previous log does not block the current log", unsafeHistory.ok === true && unsafeHistory.result.text === largeLog.result.text);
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

  check("missing daemon is not reported connected", absent.ok === false);
  daemon = await serveDaemon({ paths, version, peerUid: (sock) => peerCredentials(sock).uid });
  const appPeer = await openVerified({ paths });
  try {
    appPeer.write(`${JSON.stringify({ v: 1, id: "app", op: "agent-app-install", appVersion: version, name: "claude" })}\n`);
    const refused = JSON.parse(await readLine(appPeer, 5000));
    check("the daemon socket never runs an installer directly", refused.ok === false && refused.error.code === "UNKNOWN_OP");
  } finally { appPeer.destroy(); }
  const refusedApp = await request({ op: "agent-app-install", name: "claude" });
  check("the actual Desktop bridge refuses install against a foreground daemon without native provenance", refusedApp.ok === false && refusedApp.error.code === "LIFECYCLE_BLOCKED" && refusedApp.error.native?.code === "APP_FOREGROUND");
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

  // A service whose Manager rows carry the internal fields: no app frame may carry them.
  const internalRow = { space: "internal-fields", state: "starting", restarts: 0, instanceId: "inst-internal", pid: process.pid, unitBirth: "birth-internal", localProof: true, probeClass: "unavailable" };
  const internalStatus = { state: "ready", protocol: 1, version, pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 10, managers: [internalRow, { ...internalRow, space: "internal-fields-2" }], agents: [] };
  const internalLock = holdLifetime(paths.lock);
  const internalServer = createServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";
    sock.on("data", (chunk: string) => {
      buf += chunk;
      const nl = buf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(buf.slice(0, nl)) as { id: string; op: string };
      if (req.op === "status") sock.end(`${JSON.stringify({ v: 1, id: req.id, ok: true, result: internalStatus })}\n`);
      else if (req.op === "status-watch") sock.end(`${JSON.stringify({ v: 1, id: req.id, ok: true, event: "status", result: internalStatus })}\n`);
    });
  });
  await new Promise<void>((resolve) => internalServer.listen(paths.socket, () => resolve()));
  chmodSync(paths.socket, 0o600);
  try {
    const shown = await request({ op: "status" });
    const watched: Record<string, any>[] = [];
    const watchOutput = new PassThrough();
    watchOutput.setEncoding("utf8");
    let watchText = "";
    watchOutput.on("data", (chunk: string) => { watchText += chunk; });
    await runDesktopBridge({ resolveTarget: () => ({ paths }), version, input: Readable.from(['{"op":"status-watch"}\n']), output: watchOutput });
    for (const line of watchText.split("\n")) if (line.trim()) watched.push(JSON.parse(line));
    const rows = [...(shown.result?.managers ?? []), ...watched.filter(frame => frame.event === "status").flatMap(frame => frame.result?.managers ?? [])] as Record<string, unknown>[];
    check(`the app frames carried the service's Manager rows (checked ${rows.length})`, shown.ok === true && rows.length === 4);
    check(`no app frame carries an internal Manager field (rows checked: ${rows.length})`,
      rows.every(row => !["unitBirth", "localProof", "probeClass"].some(key => key in row)) && !/unitBirth|localProof|probeClass/.test(JSON.stringify(shown) + watchText));
    check("the app frames keep the other Manager fields", rows.every(row => row.instanceId === "inst-internal" && row.state === "starting"));
  } finally {
    await new Promise<void>((resolve) => internalServer.close(() => resolve()));
    rmSync(paths.socket, { force: true });
    internalLock.release();
  }
  const confirmedEmptyRestart = await request({ op: "restart", confirm: true, agents: [] });
  assert.equal(confirmedEmptyRestart.error?.native?.code, "SERVICE_ABSENT",
    `confirming an empty list must reach service dispatch: ${JSON.stringify(confirmedEmptyRestart)}`);
  checks++;
  console.log(`daemon-desktop: ${checks} passed, 0 failed (native Linux IPC; no service install, login or broker)`);
} finally {
  await daemon?.close();
  for (const key of Object.keys(process.env)) if (!saved.some(([name]) => name === key)) delete process.env[key];
  for (const [key, value] of saved) process.env[key] = value;
  rmSync(root, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
}
