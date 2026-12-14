/** The desktop bridge's agent apps through the built CLI: detection, a maker's installer run with no
 *  terminal, the PATH line it leaves to the app, a failed installer, a missing prerequisite, browser
 *  sign-in, the stop when the app goes away, and routing without a service restart.
 *  A recording curl stands in for the network, so no real installer is downloaded and the host's own
 *  PATH and startup files are never read. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { once } from "node:events";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { daemonPaths } from "../daemon/endpoint.js";
import { generationOf, holdLifetime } from "../daemon/lifetime.js";
import { withAppMutation } from "../daemon/agent-app-admission.js";
import { daemonAppApproval } from "../daemon/desktop-agent-apps.js";
import { codexReplacementConsole, stopCodexConsole } from "../daemon/desktop-codex-replace.js";
import { queryDaemon } from "../daemon/client.js";

if (process.platform === "win32") skipSuite("daemon-desktop-agent-apps: the recording curl and login-shell PATH are POSIX; Windows runs the real installers in the setup proof");
const shell = basename(userInfo().shell ?? "");
if (!["zsh", "bash"].includes(shell)) skipSuite(`daemon-desktop-agent-apps: the login shell ${shell || "(none)"} is not one whose startup files this smoke writes (zsh or bash)`);
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const root = mkdtempSync(join(realpathSync(tmpdir()), "desktop-agent-apps-"));
// Keep kernel socket paths short even when the runner's fixture root is long or no user session exists.
const runtimes: string[] = [];
let checks = 0;
const check = (ok: unknown, what: string) => { assert.ok(ok, what); checks++; };

// The bridge adds its own Node's folder to PATH, so Node runs from a folder that holds nothing else.
const nodeDir = join(root, "node");
mkdirSync(nodeDir, { mode: 0o700 });
const node = join(nodeDir, "node");
copyFileSync(process.execPath, node); chmodSync(node, 0o700);
// Only the system tools the fixture installers and the login shell need, never the host's PATH.
const sys = join(root, "sys");
mkdirSync(sys, { mode: 0o700 });
for (const tool of ["sh", "bash", "zsh", "mkdir", "cat", "chmod", "touch", "rm", "env", "sleep", "uname", "dirname"]) {
  const found = ["/bin", "/usr/bin"].map(dir => join(dir, tool)).find(existsSync);
  if (found) symlinkSync(found, join(sys, tool));
}

interface Frame { v: number; event: string; ok?: boolean; name?: string; line?: string; attempt?: string; outcome?: string; app?: App; result?: Record<string, unknown>; error?: { code: string; message: string; remedy?: string; native?: { code: string; detail?: unknown } } }
interface App { name: string; title: string; maker?: string; state: string; version?: string; missing?: string[]; install?: { source: string; needs?: string[] }; signIn?: true }

function isolated(name: string) {
  const dir = join(root, name);
  const runtime = process.platform === "linux" ? mkdtempSync("/tmp/cotal-app-rt-") : undefined;
  if (runtime) runtimes.push(runtime);
  for (const leaf of ["home", "cotal", "config", "rt", "native", "cache", "data", "state"]) mkdirSync(join(dir, leaf), { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    HOME: join(dir, "home"), COTAL_HOME: join(dir, "cotal"), XDG_CONFIG_HOME: join(dir, "config"), XDG_RUNTIME_DIR: runtime ?? join(dir, "rt"),
    XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    PATH: `${join(dir, "native")}:${sys}`, TMPDIR: tmpdir(), LANG: "C.UTF-8", USER: userInfo().username, LOGNAME: userInfo().username,
    DO_NOT_TRACK: "1", COTAL_ALLOW_CHECKOUT_SEED: "1", FAKE_INSTALLERS: join(dir, "installers"), CURL_CALLS: join(dir, "curl.calls"),
  };
  for (const profile of [".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(join(dir, "home", profile), `export PATH="${env.PATH}"\n`, { mode: 0o600 });
  mkdirSync(env.FAKE_INSTALLERS!, { mode: 0o700 });
  // curl records its arguments and prints the fixture script named after the address's host.
  writeFileSync(join(dir, "native", "curl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$CURL_CALLS"\nfor last; do :; done\nhost=\${last#https://}; host=\${host%%/*}\n[ -f "$FAKE_INSTALLERS/$host" ] || { echo "curl: (6) Could not resolve host: $host" >&2; exit 6; }\ncat "$FAKE_INSTALLERS/$host"\n`, { mode: 0o700 });
  if (process.platform === "linux") {
    writeFileSync(join(dir, "native", "systemctl"), '#!/bin/sh\ncase "$*" in\n "--user show-environment") printf "HOME=%s\\nXDG_CONFIG_HOME=%s\\n" "$HOME" "$XDG_CONFIG_HOME";;\n "--user show --no-pager --property=LoadState --value cotal-daemon.service") printf "not-found\\n";;\n *) exit 99;;\nesac\n', { mode: 0o700 });
    mkdirSync(join(env.XDG_CONFIG_HOME!, "systemd", "user"), { recursive: true, mode: 0o700 });
  }
  // A macOS account already has Library. Keep LaunchAgents absent and probe the real GUI domain.
  if (process.platform === "darwin") mkdirSync(join(dir, "home", "Library"), { mode: 0o700 });
  return { dir, env, home: join(dir, "home") };
}
type Isolated = ReturnType<typeof isolated>;

/** A fixture installer that puts a stub harness in ~/.local/bin, the way the makers' scripts do. */
function installer(target: Isolated, host: string, binary: string, body: string, exit = 0, before = ""): void {
  writeFileSync(join(target.env.FAKE_INSTALLERS!, host), `set -e\necho "Installing ${binary} for $USER"\nprintf 'progress 50%%\\r'\n${before}\nmkdir -p "$HOME/.local/bin"\ncat > "$HOME/.local/bin/${binary}" <<'STUB'\n#!/bin/sh\n${body}\nSTUB\nchmod +x "$HOME/.local/bin/${binary}"\ncase ":$PATH:" in *":$HOME/.local/bin:"*) echo "PATH already holds ~/.local/bin";; *) echo "PATH lacks ~/.local/bin";; esac\necho "Installed ${binary}"\nexit ${exit}\n`, { mode: 0o600 });
}
const claudeStub = `case "$1 $2" in\n  "--version ") echo "9.8.7 (Claude Code)";;\n  "auth status") [ -f "$HOME/.signed-in" ];;\n  "auth login") echo "Opening browser to sign in…"; echo "If the browser didn't open, visit:"; echo "https://claude.ai/oauth/authorize?x=eyJsecret"; touch "$HOME/.signed-in";;\n  *) exit 2;;\nesac`;

function request(target: Isolated, body: Record<string, unknown>, timeoutMs = 120_000, spawned?: (child: ReturnType<typeof spawn>) => void): Promise<Frame[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [cli, "daemon", "desktop"], { env: smokeTelemetryEnv(target.env), cwd: target.dir, stdio: ["pipe", "pipe", "pipe"] });
    spawned?.(child);
    let out = "", err = "";
    const timer = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`timed out: ${JSON.stringify(body)}\n${out}\n${err}`)); }, timeoutMs);
    child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
    child.stderr.on("data", (chunk: Buffer) => { err += chunk; });
    child.once("close", () => { clearTimeout(timer); try { resolve(out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Frame)); } catch (error) { reject(new Error(`${String(error)}\n${out}\n${err}`)); } });
    child.stdin.end(`${JSON.stringify(body)}\n`);
  });
}
const resultOf = (frames: Frame[]) => frames.at(-1)!;
const appsOf = (frames: Frame[]) => (resultOf(frames).result!.apps as App[]);
const progressOf = (frames: Frame[], name: string) => frames.filter(frame => frame.event === "agent-app-progress" && frame.name === name && typeof frame.line === "string").map(frame => frame.line!);

async function waitFor<T>(read: () => T | Promise<T>, what: string, signal?: AbortSignal): Promise<NonNullable<T>> {
  const deadline = Date.now() + 15_000;
  do {
    const value = await read();
    if (value) return value;
    await delay(100, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error(`timed out waiting for ${what}`);
}

function launchService(target: Isolated, servicePath = target.env.PATH) {
  const child = spawn(node, [cli, "daemon", "serve"], {
    env: smokeTelemetryEnv({ ...target.env, PATH: servicePath, COTAL_DAEMON_NATIVE_SERVICE: "1" }),
    cwd: target.dir, stdio: ["ignore", "ignore", "ignore"],
  });
  const exited = once(child, "exit");
  const status = () => queryDaemon({ paths: daemonPaths(target.env, target.env.COTAL_HOME), timeoutMs: 500 });
  return { child, exited, status, stop: async () => { child.kill("SIGTERM"); await exited; } };
}

function fakeSystemd(target: Isolated) {
  const nativeState = join(target.dir, "native-state");
  const calls = join(target.dir, "native-actions");
  writeFileSync(nativeState, "inactive\n");
  writeFileSync(calls, "");
  writeFileSync(join(target.dir, "native", "systemctl"), `#!/bin/sh
case "$*" in
 "--user show-environment") printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' "$HOME" "$XDG_CONFIG_HOME";;
 "--user show --no-pager --property=ActiveState --value cotal-daemon.service") cat "${nativeState}";;
 "--user --no-ask-password --no-pager show cotal-daemon.service --property=UnitFileState --value") printf 'enabled\\n';;
 "--user --no-ask-password --no-pager daemon-reload"|"--user --no-ask-password --no-pager start cotal-daemon.service") printf '%s\\n' "$4" >> "${calls}";;
 "--user --no-ask-password --no-pager stop cotal-daemon.service")
   printf 'stop\\n' >> "${calls}"
   while [ "$(cat "${nativeState}")" != inactive ]; do sleep 0.1; done;;
 *) exit 99;;
esac
`, { mode: 0o700 });
  const state = () => readFileSync(nativeState, "utf8").trim();
  const setState = (value: string) => writeFileSync(nativeState, `${value}\n`);
  const actions = () => readFileSync(calls, "utf8").trim().split("\n").filter(Boolean);
  return { state, setState, actions };
}

function recordService(target: Isolated, entry = cli) {
  const paths = daemonPaths(target.env, target.env.COTAL_HOME);
  const unitPath = join(target.env.XDG_CONFIG_HOME!, "systemd", "user", "cotal-daemon.service");
  const unit = `[Service]\nEnvironment=PATH="${target.env.PATH}"\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${node}" "${entry}" daemon serve\nRestart=always\n`;
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const receiptFile = join(paths.state, "service-unit.json");
  const receipt = `${JSON.stringify({ v: 1, mechanism: "systemd-user", unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(unit).digest("hex"), installedAt: new Date().toISOString() })}\n`;
  writeFileSync(unitPath, unit, { mode: 0o600 });
  writeFileSync(receiptFile, receipt, { mode: 0o600 });
  return { paths, unitPath, unit, receiptFile, receipt };
}

async function ownedInstall() {
  const target = isolated("owned-install");
  const service = recordService(target);
  installer(target, "claude.ai", "claude", claudeStub);
  const native = fakeSystemd(target);
  let running = launchService(target);
  try {
    native.setState("active");
    const initial = await waitFor(() => running.status().catch(() => undefined), "owned daemon endpoint");
    assert.ok(initial.ok);
    const installing = request(target, { op: "agent-app-install", name: "claude" });
    const frames = await replaceForPickup(installing, target, service, native, () => running.stop(), next => { running = next; });
    check(resultOf(frames).ok, `owned daemon installed Claude: ${JSON.stringify(frames)}`);
    check(progressOf(frames, "claude")[0] === "Downloading the Claude Code installer from claude.ai", `service-authorized installer emitted download progress: ${JSON.stringify(frames)}`);
    check(!progressOf(frames, "claude").includes("progress 50%"), "service-authorized bridge does not relay arbitrary installer output");
    check(readFileSync(target.env.CURL_CALLS!, "utf8").trim().split("\n").length === 1, "one installer download through the owned daemon");
    assert.deepEqual(resultOf(frames).result?.serviceRefresh, { state: "refreshed" }, JSON.stringify({ frames, actions: native.actions() })); checks++;
    assert.deepEqual(native.actions(), ["daemon-reload", "stop", "start"]); checks++;
    const current = await running.status();
    check(current.ok && current.result.pid !== initial.result.pid, "the replacement daemon owns the service endpoint");
    const checked = await request(target, { op: "agent-apps", refresh: true });
    check(appsOf(checked).some(app => app.name === "claude" && app.version === "9.8.7"), "Check again sees the installed Claude from the fresh daemon");
    check(native.actions().length === 3 && native.state() === "active", "Check again does not restart a service that already picked up Claude");
  } finally { await running.stop(); }
}

async function replaceForPickup(
  pending: Promise<Frame[]>, target: Isolated, service: ReturnType<typeof recordService>, native: ReturnType<typeof fakeSystemd>,
  stop: () => Promise<void>, replace: (next: ReturnType<typeof launchService>) => void,
) {
  const polling = new AbortController();
  const started = await Promise.race([
    pending.then(frames => ({ frames })),
    waitFor(() => native.actions().includes("stop") || undefined, "native pickup stop", polling.signal).then(() => ({})),
  ]).finally(() => polling.abort());
  if ("frames" in started) return started.frames;
  await stop();
  native.setState("inactive");
  await waitFor(() => native.actions().includes("start") || undefined, "native pickup start");
  native.setState("activating");
  const unit = readFileSync(service.unitPath, "utf8");
  const receipt = JSON.parse(readFileSync(service.receiptFile, "utf8"));
  assert.equal(receipt.unitSha256, createHash("sha256").update(unit).digest("hex"));
  const servicePath = /^Environment=PATH="([^"]+)"$/m.exec(unit)?.[1];
  assert.ok(servicePath?.split(":").includes(join(target.home, ".local", "bin")), "the rewritten unit gives the replacement daemon Claude's directory");
  replace(launchService(target, servicePath));
  const frames = await pending;
  native.setState("active");
  return frames;
}

async function checkAgainAfterSeat() {
  const target = isolated("deferred-pickup");
  const service = recordService(target);
  const native = fakeSystemd(target);
  const { paths } = service;
  installer(target, "claude.ai", "claude", claudeStub);
  const bin = join(target.home, ".local", "bin");
  mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });
  const lifetime = holdLifetime(paths.lock);
  const seat = spawn(join(sys, "sleep"), ["60"], { env: target.env, stdio: "ignore" });
  const seatExited = once(seat, "exit");
  let seatRunning = true;
  void seatExited.then(() => { seatRunning = false; });
  const requests: string[] = [];
  const daemon = createServer(peer => {
    peer.setEncoding("utf8");
    let buffer = "";
    peer.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline === -1) return;
      const { id, v, op, refresh } = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      requests.push(op);
      const result = op === "agent-apps" ? { apps: [], management: "service", serviceAppPickup: true,
        ...(refresh && existsSync(join(bin, "claude")) ? { serviceRefreshNeeded: true, serviceAppDirs: [bin] } : {}) }
        : { state: "ready", protocol: 1, version: JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version, pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 0 };
      const reply = op === "managers-prepare-restart" && seatRunning ? { ok: false, error: { code: "SEATS_ACTIVE", message: "hosted Manager holds 1 active seat" } } : { ok: true, result };
      peer.write(`${JSON.stringify({ id, v, ...reply })}\n`);
    });
  });
  await new Promise<void>(resolve => daemon.listen(paths.socket, resolve));
  chmodSync(paths.socket, 0o600);
  lifetime.publishing(generationOf(paths.socket));
  const stop = async () => { if (daemon.listening) { await new Promise<void>(resolve => daemon.close(() => resolve())); lifetime.release(); } };
  let running: ReturnType<typeof launchService> | undefined;
  try {
    native.setState("active");
    const installing = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    assert.deepEqual(installing.result?.serviceRefresh, { state: "pending", reason: "agents-running" }, JSON.stringify(installing)); checks++;
    check(seatRunning && native.actions().length === 0 && readFileSync(service.unitPath, "utf8") === service.unit && readFileSync(service.receiptFile, "utf8") === service.receipt,
      "the active seat keeps the unit and service untouched");
    seat.kill("SIGTERM");
    await seatExited;
    // The renderer's status-driven retry emits the same refresh request as Check again.
    const frames = await replaceForPickup(request(target, { op: "agent-apps", refresh: true }), target, service, native, stop, next => { running = next; });
    assert.deepEqual(resultOf(frames).result?.serviceRefresh, { state: "refreshed" }, JSON.stringify(frames)); checks++;
    check(requests.filter(op => op === "managers-prepare-restart").length === 2, "both pickup attempts prove seat safety");
    const current = await running?.status();
    check(current?.ok && current.result.pid === running?.child.pid && native.state() === "active", "the fresh daemon, not the fixture, owns the active endpoint");
    check(readFileSync(target.env.CURL_CALLS!, "utf8").trim().split("\n").length === 1, "pickup runs without reinstalling Claude");
  } finally {
    seat.kill("SIGTERM");
    await seatExited;
    await stop();
    await running?.stop();
  }
}

async function startupDuringInstall() {
  const target = isolated("startup-during-install");
  target.env.PATH += `:${join(target.home, ".local", "bin")}`;
  const service = recordService(target);
  const native = fakeSystemd(target);
  const release = join(target.home, ".installer-release");
  installer(target, "claude.ai", "claude", claudeStub, 0, `touch "$HOME/.installer-entered"\nwhile [ ! -e "$HOME/.installer-release" ]; do sleep 0.1; done`);
  const installing = request(target, { op: "agent-app-install", name: "claude" });
  let running: ReturnType<typeof launchService> | undefined;
  try {
    await waitFor(() => existsSync(join(target.home, ".installer-entered")), "held local installer");
    const start = spawnSync(node, [cli, "daemon", "start"], { env: smokeTelemetryEnv(target.env), cwd: target.dir, encoding: "utf8", timeout: 10_000 });
    check(start.status === 0 && native.actions().join() === "start", `CLI start submitted through fixture systemd during install: ${start.stderr}`);
    native.setState("activating");
    running = launchService(target);
    const started = await Promise.race([running.exited.then(exit => ({ exit })), waitFor(() => running!.status().catch(() => undefined), "native daemon during held installer")]);
    check(!("exit" in started) && started.ok, `native daemon must reach readiness during held installer: ${JSON.stringify(started)}`);
    native.setState("active");
    check(!existsSync(release) && native.state() === "active", "native activation completed before the installer was released");
    assert.ok(!("exit" in started) && started.ok);
    await running.stop();
    native.setState("activating");
    running = launchService(target);
    const recovered = await waitFor(() => running!.status().catch(() => undefined), "supervisor auto-recovery during held installer");
    native.setState("active");
    check(recovered.ok && recovered.result.pid !== started.result.pid && !existsSync(release), "automatic recovery reaches readiness while the original installer remains held");
    const duplicate = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(!duplicate.ok && duplicate.error?.code === "LIFECYCLE_BLOCKED", "the recovered daemon does not admit a second installer");
    assert.deepEqual(native.actions(), ["start"], "automatic recovery does not add a CLI start or mutate registration"); checks++;
    check(readFileSync(service.unitPath, "utf8") === service.unit && readFileSync(service.receiptFile, "utf8") === service.receipt, "startup does not rewrite the unit or its receipt");
  } finally {
    writeFileSync(release, "");
    await installing;
    await running?.stop();
  }
  check(resultOf(await installing).ok, "the held installer completed once admitted");
}

function fixtureProcessAlive(pid: number, target: Isolated): boolean {
  try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${target.home}`); }
  catch { return false; }
}

async function bridgeDeathDuringInstall() {
  const target = isolated("bridge-crash");
  const entered = join(target.home, ".installer-pid");
  const release = join(target.home, ".installer-release");
  installer(target, "claude.ai", "claude", claudeStub, 0, `printf '%s\\n' "$$" > "$HOME/.installer-pid"\nwhile [ ! -e "$HOME/.installer-release" ]; do sleep 0.1; done`);
  let bridge: ReturnType<typeof spawn> | undefined;
  let pid: number | undefined;
  const install = request(target, { op: "agent-app-install", name: "claude" }, 120_000, child => { bridge = child; });
  try {
    pid = await waitFor(() => existsSync(entered) ? Number(readFileSync(entered, "utf8")) : undefined, "the installer PID");
    check(fixtureProcessAlive(pid, target), "the held installer is live before the bridge is killed");
    const refused = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(!refused.ok && refused.error?.code === "LIFECYCLE_BLOCKED", "a second install cannot pass the held bridge gate");
    const exited = once(bridge!, "exit");
    bridge!.kill("SIGKILL");
    assert.deepEqual(await exited, [null, "SIGKILL"]);
    await withAppMutation(daemonPaths(target.env, target.env.COTAL_HOME), async () => {
      check(!fixtureProcessAlive(bridge!.pid!, target), "the next gate holder acquired admission after the original bridge died");
    });
    // The fixture owns this PID. SIGKILL of a bridge cannot itself prove arbitrary makers exited.
    if (fixtureProcessAlive(pid, target)) process.kill(pid, "SIGTERM");
    await waitFor(() => !fixtureProcessAlive(pid!, target) || undefined, "the fixture installer to exit");
    check(!existsSync(join(target.home, ".local", "bin", "claude")), "the interrupted installer did not reach its writes");
    installer(target, "claude.ai", "claude", claudeStub);
    const retry = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(retry.ok && (retry.result?.app as App).version === "9.8.7", "a new bridge can install after the gate is released");
  } finally {
    writeFileSync(release, "");
    await install;
    if (pid && fixtureProcessAlive(pid, target)) await waitFor(() => !fixtureProcessAlive(pid!, target) || undefined, "fixture installer cleanup");
  }
}

async function refusedApps(target: Isolated, management: string, reason: string) {
  const listed = resultOf(await request(target, { op: "agent-apps", refresh: true }));
  check(listed.ok && listed.result?.management === management, `${management} read-only discovery: ${JSON.stringify(listed)}`);
  const mutation = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
  check(!mutation.ok && mutation.error?.code === "LIFECYCLE_BLOCKED" && mutation.error.native?.code === reason, `${reason} safe installation refusal: ${JSON.stringify(mutation)}`);
}

async function foreignOwnerCells() {
  const target = isolated("other-copy");
  const root = join(target.dir, "other");
  const entry = join(root, "dist", "cotal.js");
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(entry, "");
  const native = fakeSystemd(target);
  const service = recordService(target, entry);
  for (const kind of ["cli", "app"]) {
    if (kind === "app") writeFileSync(join(root, "desktop-runtime.json"), "{}");
    const listed = resultOf(await request(target, { op: "agent-apps", refresh: true }));
    check(listed.ok && listed.result?.management === "other-copy" && !listed.result.serviceRefresh, `foreign ${kind} inventory remains read-only: ${JSON.stringify(listed)}`);
    assert.deepEqual(listed.result?.serviceOwner, { kind }); checks++;
    const refused = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(!refused.ok && refused.error?.native?.code === "APP_OTHER_COPY", `foreign ${kind} refuses before install: ${JSON.stringify(refused)}`);
    assert.deepEqual(refused.error?.native?.detail, { owner: { kind } }); checks++;
    check(!JSON.stringify({ listed, refused }).includes(root), "foreign installation path is not public");
  }
  check(!existsSync(target.env.CURL_CALLS!) && native.actions().length === 0, "no maker or native mutation for a foreign owner");
  check(readFileSync(service.unitPath, "utf8") === service.unit && readFileSync(service.receiptFile, "utf8") === service.receipt, "foreign unit and receipt remain unchanged");
}

async function codexConsoleCells() {
  const replies: string[] = [], stages: string[] = [];
  const dir = "C:\\Users\\Test User\\AppData\\Local\\Programs\\OpenAI\\Codex\\bin";
  const prompt = "Replace it with the current Codex setup now? [y/N]:";
  const npm = "Uninstall the existing npm-managed Codex now? [y/N]:";
  let replaced = false;
  const consoleFor = () => codexReplacementConsole(dir, value => replies.push(value), value => stages.push(value), () => replaced);
  const folderLine = `==> We found an older Codex install at ${dir}\r\n`;
  const diagnostic = consoleFor().push(`${folderLine}Diagnostic: ${prompt} \r\n`);
  check(diagnostic?.question === `Diagnostic: ${prompt}` && !replies.length, "a diagnostic containing the prompt is refused without replying");
  const replacement = consoleFor();
  replacement.push(folderLine);
  replacement.push("Replace it with the current Codex");
  check(!replacement.confirmed && !replies.length, "replacement waits for the full prompt");
  replacement.push(" setup now? \x1b[0m[y/N]: ");
  check(replacement.push("\x1b[?25h\x1b[0m") === undefined, "a control-only chunk before the echo does not repeat the prompt");
  check(replacement.push(`y\r\n${npm} `)?.question === npm, "uninstall is refused if the replacement has not happened");
  const completed = consoleFor();
  completed.push(`${folderLine}${prompt} `);
  replaced = true;
  check(completed.push(`y\r\n${npm} `) === undefined, "decline npm uninstall after replacing the folder");
  const launch = completed.push("n\r\nCodex CLI 0.174.0 installed successfully.\r\nStart Codex now? [y/N]: ");
  check(launch?.installed, "the completed installer stops at its optional launch offer");
  const repeated = consoleFor();
  repeated.push(`${folderLine}${prompt} `);
  check(repeated.push(`y\r\n${prompt} `)?.installed === false, "a repeated replacement question stops the installer");
  assert.deepEqual(replies, ["y\r", "y\r", "n\r", "y\r"]); checks++;
  const replacing = "Replacing the older Codex installation…";
  assert.deepEqual(stages, [replacing, replacing, "Keeping your npm-managed Codex installation…", replacing]); checks++;
  const bun = consoleFor();
  bun.push(`${folderLine}${prompt} `);
  check(bun.push("y\r\nUninstall the existing bun-managed Codex now? [y/N]: ") === undefined && replies.at(-1) === "n\r"
    && stages.at(-1) === "Keeping your bun-managed Codex installation…", "decline bun removal after replacing the folder");
  const guarded = codexReplacementConsole(dir, () => assert.fail("unexpected confirmation"), () => {}, () => false);
  check(guarded.push("Continue with another installation?")?.question === "Continue with another installation?", "an unexpected question stops without a yes/no hint");
  const otherFolder = codexReplacementConsole(dir, () => assert.fail("approved a different folder"), () => {}, () => false);
  const mismatch = otherFolder.push(`==> We found an older Codex install at C:\\Other\\Codex\\bin\r\n${prompt} `);
  check(mismatch?.question === prompt && "differentFolder" in mismatch && mismatch.differentFolder, "a replacement question for a different directory requests a fresh check");
  const quiet = consoleFor();
  check(quiet.push("Enter your choice") === undefined && quiet.quiet()?.question === "Enter your choice", "an unterminated line left waiting is refused without prompt punctuation");

  const taskkill = "C:\\Windows\\System32\\taskkill.exe";
  const stopped = await stopCodexConsole(taskkill, 123, Promise.resolve(1), () => undefined, () => assert.fail("confirmed stop timed out"), (file, args, options, done) => {
    assert.equal(file, taskkill);
    assert.deepEqual(args, ["/T", "/F", "/PID", "123"]);
    assert.equal(options.timeout, 10_000);
    assert.equal(options.cwd, "C:\\Windows\\System32");
    done(null);
  });
  check(!stopped.stopFailure && stopped.code === 1, "taskkill includes descendants and waits for console exit");
  let recordExit!: (code: number) => void;
  const exitsAfterKill = new Promise<number>(resolve => { recordExit = resolve; });
  const alreadyExited = await stopCodexConsole(taskkill, 123, exitsAfterKill, () => undefined,
    () => assert.fail("an exited console needs no fallback"), (_file, _args, _options, done) => {
      done(new Error("process already exited"));
      queueMicrotask(() => recordExit(1));
    });
  check(!alreadyExited.stopFailure && alreadyExited.code === 1, "a taskkill error does not hide a later console exit event");
  const started = Date.now();
  let closed = false;
  const unconfirmed = await Promise.race([
    stopCodexConsole(taskkill, 123, new Promise(() => {}), () => undefined, () => { closed = true; }, (_file, _args, _options, done) => done(null)),
    delay(12_000, undefined, { ref: false }),
  ]);
  check(unconfirmed?.stopFailure?.includes("couldn’t confirm that OpenAI’s installer stopped") && closed && Date.now() - started >= 9_900, "a missing exit triggers the 10 second deadline and reports an unconfirmed stop");
}

/** Codex sign-in outcomes through the built bridge. The stand-in `codex` has no network and no account: `.status-code` is the
 *  exit code of `login status`, `.login-mode` is how `login` ends. Fixture evidence, never OpenAI's own acceptance. */
async function codexSignInCells() {
  const target = isolated("codex-signin");
  const approval = new URL(`https://auth.openai.com/oauth/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&code_challenge_method=S256&code_challenge=${"a".repeat(43)}&state=${"b".repeat(32)}`).href;
  mkdirSync(join(target.home, ".local", "bin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(target.home, ".local", "bin", "codex"), `#!/bin/sh\ncase "$1 $2" in\n  "--version ") echo "codex-cli 0.1.0";;\n  "login status") exit "$(cat "$HOME/.status-code" 2>/dev/null || echo 1)";;\n  "login ") echo "Starting local login server"; echo '${approval}'; case "$(cat "$HOME/.login-mode")" in ok) echo 0 > "$HOME/.status-code";; unknown) echo 2 > "$HOME/.status-code";; refuse) exit 1;; esac; exit 0;;\n  *) exit 2;;\nesac\n`, { mode: 0o700 });
  const set = (name: string, value: string) => writeFileSync(join(target.home, name), `${value}\n`);
  const listed = async () => appsOf(await request(target, { op: "agent-apps" })).find(app => app.name === "codex")!;
  const signIn = async (mode: string) => { set(".login-mode", mode); const frames = await request(target, { op: "agent-app-sign-in", name: "codex" }); return { frames, end: resultOf(frames) }; };
  // Cell 1: signed out and unable to check come from the status command's exit code, before any space exists.
  const before = await listed();
  check(before.state === "signed-out" && before.signIn === true, `status exit 1 lists Codex signed out with Sign in: ${JSON.stringify(before)}`);
  set(".status-code", "2");
  check((await listed()).state === "auth-unknown", "status exit 2 lists Codex as unable to check");
  set(".status-code", "1");
  // Cell 2: a refused login names its exit code, is never called cancelled, and leaves the account signed out.
  const refused = await signIn("refuse");
  check(refused.end.ok === false && refused.end.error?.native?.code === "SIGN_IN_FAILED", JSON.stringify(refused.end));
  check(refused.end.error!.message === "Codex sign-in stopped with exit code 1" && !/cancel/i.test(refused.end.error!.message), refused.end.error!.message);
  check((await listed()).state === "signed-out", "a refused login leaves the account signed out");
  // Cell 3: a login that exits 0 is not a sign-in by itself; the row is whatever the status command then reports.
  const stayed = await signIn("stay");
  check(stayed.end.ok === true && (stayed.end.result!.app as App).state === "signed-out", `exit 0 with status 1 stays signed out: ${JSON.stringify(stayed.end)}`);
  const unknown = await signIn("unknown");
  check(unknown.end.ok === true && (unknown.end.result!.app as App).state === "auth-unknown", `exit 0 with status 2 is unable to check: ${JSON.stringify(unknown.end)}`);
  // Cell 4: success. The approved link is the only https line sent, and the row is signed in.
  const signedIn = await signIn("ok");
  check(signedIn.end.ok === true && (signedIn.end.result!.app as App).state === "signed-in", `status exit 0 after the login: ${JSON.stringify(signedIn.end)}`);
  const lines = progressOf(signedIn.frames, "codex");
  check(lines.includes(approval) && lines.filter(line => line.includes("https://")).length === 1, `the approved link is the one https line: ${lines.join(" | ")}`);
  // Cell 5: every list is a fresh bridge, so a reopen reads the account again, whichever way it moved.
  check((await listed()).state === "signed-in", "a fresh bridge lists the new sign-in");
  set(".status-code", "2");
  check((await listed()).state === "auth-unknown", "a fresh bridge lists an unreadable status as unable to check");
  set(".status-code", "1");
  check((await listed()).state === "signed-out", "a fresh bridge lists a signed-out account");
}

const ATTEMPT = /^[A-Za-z0-9_-]{22}$/;

/** A request whose frames can be read while it runs, for a sign-in that is still waiting on its browser. */
function startRequest(target: Isolated, body: Record<string, unknown>) {
  const child = spawn(node, [cli, "daemon", "desktop"], { env: smokeTelemetryEnv(target.env), cwd: target.dir, stdio: ["pipe", "pipe", "pipe"] });
  const frames: Frame[] = [];
  const diagnostics = { text: "", code: undefined as number | null | undefined };
  let buffer = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buffer += chunk;
    for (let newline; (newline = buffer.indexOf("\n")) !== -1; buffer = buffer.slice(newline + 1)) {
      const line = buffer.slice(0, newline).trim();
      if (line) frames.push(JSON.parse(line) as Frame);
    }
  });
  child.stderr.on("data", (chunk: Buffer) => { diagnostics.text += chunk; });
  const closed = once(child, "close").then(([code]) => { diagnostics.code = code as number | null; });
  child.stdin.on("error", () => undefined);
  child.stdin.write(`${JSON.stringify(body)}\n`);
  return { child, frames, closed, diagnostics };
}
type Started = ReturnType<typeof startRequest>;

/** A stand-in `codex` steered by files under HOME. `login` records its pid and each start, then by `.login-mode`: `silent`
 *  waits for `.login-release`; `mute` prints nothing until released; `ignore` also ignores a terminate signal; `linger`
 *  writes the signed-in marker on release and then stays alive until `.login-exit`. Fixture evidence, never OpenAI's. */
function codexStandIn(target: Isolated) {
  const approval = new URL(`https://auth.openai.com/oauth/authorize?response_type=code&client_id=fixture&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&code_challenge_method=S256&code_challenge=${"a".repeat(43)}&state=${"b".repeat(32)}`).href;
  mkdirSync(join(target.home, ".local", "bin"), { recursive: true, mode: 0o700 });
  writeFileSync(join(target.home, ".local", "bin", "codex"), `#!/bin/sh
mode=$(cat "$HOME/.login-mode" 2>/dev/null)
case "$1 $2" in
  "--version ") echo "codex-cli 0.1.0";;
  "login status") exit "$(cat "$HOME/.status-code" 2>/dev/null || echo 1)";;
  "login ")
    echo "$$" > "$HOME/.login-pid"; echo x >> "$HOME/.login-starts"
    [ "$mode" = ignore ] && trap '' TERM
    [ "$mode" = mute ] && while [ ! -e "$HOME/.login-release" ]; do sleep 0.1; done
    echo "Starting local login server"; echo '${approval}'
    while [ ! -e "$HOME/.login-release" ]; do sleep 0.1; done
    [ "$mode" = refuse ] && exit 1
    echo 0 > "$HOME/.status-code"
    [ "$mode" = linger ] && while [ ! -e "$HOME/.login-exit" ]; do sleep 0.1; done
    exit 0;;
  *) exit 2;;
esac
`, { mode: 0o700 });
  const file = (name: string) => join(target.home, name);
  const read = (name: string) => existsSync(file(name)) ? readFileSync(file(name), "utf8").trim() : "";
  return {
    mode: (value: string) => writeFileSync(file(".login-mode"), `${value}\n`),
    status: (code: number) => writeFileSync(file(".status-code"), `${code}\n`),
    release: () => writeFileSync(file(".login-release"), "\n"),
    exit: () => writeFileSync(file(".login-exit"), "\n"),
    reset: () => { for (const name of [".login-release", ".login-exit", ".login-pid"]) rmSync(file(name), { force: true }); },
    read,
    starts: () => read(".login-starts").split("\n").filter(Boolean).length,
    pid: () => Number(read(".login-pid")) || 0,
  };
}
type StandIn = ReturnType<typeof codexStandIn>;

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const attemptOf = (frames: Frame[]) => frames.find(frame => frame.event === "agent-app-progress" && typeof frame.attempt === "string")?.attempt;
/** The cancel is a control line on the original sidecar's own stdin, after its one request: no second helper and no file.
 *  The line's shape and the `agent-app-cancel` answer frame are this commit's proposal; the product commit sets both. */
const cancelAttempt = async (run: Started, attempt: string) => {
  run.child.stdin.write(`${JSON.stringify({ op: "agent-app-sign-in-cancel", name: "codex", attempt })}\n`);
  return await waitFor(() => run.frames.find(frame => frame.event === "agent-app-cancel" && frame.attempt === attempt), `a cancel answer for ${attempt}`);
};
const finalOf = (run: Started) => run.frames.findLast(frame => frame.event === "result");
const settled = async (run: Started, what: string) => {
  await Promise.race([run.closed, delay(20_000, undefined, { ref: false }).then(() => { throw new Error(`${what}: the original sign-in request never settled`); })]);
};
const begin = async (target: Isolated, stand: StandIn, mode: string) => {
  stand.mode(mode); stand.status(1); stand.reset();
  const run = startRequest(target, { op: "agent-app-sign-in", name: "codex" });
  await waitFor(() => stand.pid() || undefined, `${mode}: the login started`);
  return run;
};
const end = async (stand: StandIn, run: Started) => {
  const pid = stand.pid();
  stand.exit(); stand.release(); run.child.kill("SIGKILL");
  const gone = Date.now() + 8_000;
  while (pid && alive(pid) && Date.now() < gone) await delay(100);
};

/** The attempt id comes first, once the request is accepted, while the login has printed nothing. */
async function attemptBeforeVendorOutput(target: Isolated, stand: StandIn, route: string) {
  stand.mode("mute"); stand.status(1); stand.reset();
  const run = startRequest(target, { op: "agent-app-sign-in", name: "codex" });
  try {
    const progress = await waitFor(() => run.frames.find(frame => frame.event === "agent-app-progress"), `${route}: a progress frame while the login prints nothing`);
    check(typeof progress.attempt === "string" && ATTEMPT.test(progress.attempt), `${route}: the first progress frame carries the attempt id: ${JSON.stringify(progress)}`);
    check(progress.name === "codex", `${route}: the first progress frame names the requested app: ${JSON.stringify(progress)}`);
    check(progress.line === undefined, `${route}: the first progress frame carries no line while the login prints nothing: ${JSON.stringify(progress)}`);
    check(stand.read(".login-release") === "", `${route}: the login was still mute`);
  } finally { await end(stand, run); }
}

/** A silent login: only this attempt ends, one login process ever, and the answer comes after it settled. */
async function cancelSilentLogin(target: Isolated, stand: StandIn, route: string, mode: "silent" | "ignore") {
  const before = stand.starts();
  const run = await begin(target, stand, mode);
  try {
    const attempt = attemptOf(run.frames) ?? "A".repeat(22);
    const answer = await cancelAttempt(run, attempt);
    check(answer.outcome === "cancelled", `${route}/${mode}: cancel answers cancelled: ${JSON.stringify(answer)}`);
    check(answer.app?.state === "signed-out", `${route}/${mode}: the fresh check reads signed out: ${JSON.stringify(answer)}`);
    check(!alive(stand.pid()), `${route}/${mode}: the login ended before the answer`);
    await settled(run, `${route}/${mode}`);
    const original = finalOf(run);
    check(run.frames.filter(frame => frame.event === "result").length === 1 && original?.ok === true && (original.result?.app as App | undefined)?.state === answer.app?.state, `${route}/${mode}: one settled outcome on both frames: ${JSON.stringify(run.frames.slice(-2))}`);
    check(stand.starts() === before + 1, `${route}/${mode}: one login process, no second sign-in`);
  } finally { await end(stand, run); }
}

/** Completion races the cancel: the account is already signed in when the cancel arrives, so signed in wins. */
async function cancelAfterCompletion(target: Isolated, stand: StandIn, route: string) {
  const run = await begin(target, stand, "linger");
  try {
    const attempt = attemptOf(run.frames) ?? "A".repeat(22);
    stand.release();
    await waitFor(() => stand.read(".status-code") === "0" || undefined, `${route}: the account became signed in`);
    const answer = await cancelAttempt(run, attempt);
    check(answer.outcome === "completed", `${route}: a cancel that raced a completed sign-in answers completed: ${JSON.stringify(answer)}`);
    check(answer.app?.state === "signed-in", `${route}: the row reads signed in, never cancelled: ${JSON.stringify(answer)}`);
    await settled(run, route);
    check((finalOf(run)?.result?.app as App | undefined)?.state === "signed-in", `${route}: the original request settles on the same outcome: ${JSON.stringify(finalOf(run))}`);
    check(!alive(stand.pid()), `${route}: the lingering login ended`);
  } finally { await end(stand, run); }
}

/** A wrong id, a stale id after settlement and a repeat each end nothing that is running. */
async function cancelWrongStaleRepeated(target: Isolated, stand: StandIn, route: string) {
  const first = await begin(target, stand, "silent");
  let second: Started | undefined;
  try {
    const attemptA = attemptOf(first.frames) ?? "A".repeat(22);
    const wrong = await cancelAttempt(first, "Z".repeat(22));
    check(wrong.outcome === "not-found", `${route}: an unknown attempt is not-found: ${JSON.stringify(wrong)}`);
    check(alive(stand.pid()), `${route}: the unknown cancel left the login running`);
    stand.release();
    await settled(first, route);
    stand.reset(); stand.status(1);
    const started = stand.starts();
    second = startRequest(target, { op: "agent-app-sign-in", name: "codex" });
    await waitFor(() => stand.pid() || undefined, `${route}: the successor login started`);
    const stale = await cancelAttempt(second, attemptA);
    check(stale.outcome === "not-found", `${route}: a stale id on the successor's helper is not-found: ${JSON.stringify(stale)}`);
    check(alive(stand.pid()), `${route}: the stale cancel left the successor running`);
    const attemptB = attemptOf(second.frames) ?? "B".repeat(22);
    second.child.stdin.write(`${JSON.stringify({ op: "agent-app-sign-in-cancel", name: "codex", attempt: attemptB })}\n`);
    second.child.stdin.write(`${JSON.stringify({ op: "agent-app-sign-in-cancel", name: "codex", attempt: attemptB })}\n`);
    await settled(second, route);
    const answers = second.frames.filter(frame => frame.event === "agent-app-cancel" && frame.attempt === attemptB).map(frame => frame.outcome);
    check(answers[0] === "cancelled" && answers.every(outcome => outcome === "cancelled" || outcome === "not-found"), `${route}: the first answer is cancelled and a repeat adds none else: ${JSON.stringify(answers)}`);
    check(stand.starts() === started + 1, `${route}: a repeat starts no second login`);
  } finally { await end(stand, first); if (second) await end(stand, second); }
}

/** A login the maker refuses ends non-zero on its own: the original request fails, and nothing calls that cancelled. Guard, green today. */
async function refusalIsNotCancelled(target: Isolated, stand: StandIn, route: string) {
  const run = await begin(target, stand, "refuse");
  try {
    stand.release();
    await settled(run, route);
    const original = finalOf(run);
    // The service route reports any failure as a generic OPERATION_FAILED (worker.ts:92), so only the failure itself is asserted.
    check(original?.ok === false && original.error?.code === "OPERATION_FAILED", `${route}: a refused login fails: ${JSON.stringify(original)}`);
    check(!run.frames.some(frame => frame.outcome === "cancelled"), `${route}: no frame calls a refusal cancelled`);
  } finally { await end(stand, run); }
}

/** After the stop the status cannot be read: the answer is unknown, never cancelled and never signed in, with no second login. */
async function unreadableAfterStop(target: Isolated, stand: StandIn, route: string) {
  const before = stand.starts();
  const run = await begin(target, stand, "silent");
  try {
    stand.status(2);
    const attempt = attemptOf(run.frames) ?? "A".repeat(22);
    const answer = await cancelAttempt(run, attempt);
    check(answer.outcome === "unknown", `${route}: an unreadable status after the stop answers unknown: ${JSON.stringify(answer)}`);
    check(answer.app?.state === "auth-unknown", `${route}: the row is unable to check, not signed out: ${JSON.stringify(answer)}`);
    check(!alive(stand.pid()), `${route}: the login still ended`);
    await settled(run, route);
    check(stand.starts() === before + 1, `${route}: one login process, no retry`);
  } finally { await end(stand, run); }
}

/** The app closing its end of the sidecar's input after the request is not a cancel: the sign-in keeps running. Guard, green today. */
async function inputEndIsNotCancel(target: Isolated, stand: StandIn, route: string) {
  const run = await begin(target, stand, "silent");
  try {
    run.child.stdin.end();
    await delay(1500);
    check(alive(stand.pid()), `${route}: the sign-in outlived the end of its input`);
    stand.release();
    await settled(run, route);
    check((finalOf(run)?.result?.app as App | undefined)?.state === "signed-in", `${route}: it then completed normally: ${JSON.stringify(finalOf(run))}`);
  } finally { await end(stand, run); }
}

/** The sidecar ended the way Rust expects of a completed request: by itself, with status 0, nothing on stderr, and no
 *  unhandled rejection from a reader that was closed on purpose. */
const endedCleanly = (run: Started, route: string, what: string) => {
  check(run.diagnostics.code === 0, `${route}: ${what}: the sidecar exited 0 on its own, not by a kill or a timeout: ${String(run.diagnostics.code)}`);
  check(!/unhandled|rejection|ERR_STREAM|Error:/i.test(run.diagnostics.text), `${route}: ${what}: nothing unhandled on stderr: ${run.diagnostics.text.slice(0, 200)}`);
};

/** The app's side of the input stays open the whole time, as Rust holds it until the request returns. Normal completion and a
 *  refusal with no Cancel must settle and exit by themselves: settlement waits on neither end of input nor a pending read. */
async function settlesWithoutWaitingOnInput(target: Isolated, stand: StandIn, route: string) {
  for (const [mode, ok] of [["silent", true], ["refuse", false]] as const) {
    const run = await begin(target, stand, mode);
    try {
      stand.release();
      await settled(run, `${route}/${mode}`);
      const result = finalOf(run);
      check(run.frames.filter(frame => frame.event === "result").length === 1, `${route}/${mode}: exactly one result frame`);
      check(result?.ok === ok, `${route}/${mode}: the one result is ${ok ? "signed in" : "the refusal"}: ${JSON.stringify(result)}`);
      endedCleanly(run, route, mode);
    } finally { await end(stand, run); }
  }
}

/** A cancel whose reader-close rejection arrives after the sign-in already confirmed must not replace that result or
 *  escape as an unhandled rejection: the confirmed result stays the one result and the sidecar still exits 0.
 *  The login stays alive until the sidecar has answered the cancel, so the cancel is read first and the login exit
 *  comes second. A run where the login exits first and no cancel was read proves nothing, so it fails the cell. */
async function readerCloseDoesNotReplaceResult(target: Isolated, stand: StandIn, route: string) {
  const run = await begin(target, stand, "linger");
  try {
    stand.release();
    await waitFor(() => stand.read(".status-code") === "0" || undefined, `${route}: the account became signed in`);
    const attempt = attemptOf(run.frames) ?? "A".repeat(22);
    run.child.stdin.write(`${JSON.stringify({ op: "agent-app-sign-in-cancel", name: "codex", attempt })}\n`);
    await waitFor(() => run.frames.find(frame => frame.event === "agent-app-cancel" && frame.attempt === attempt), `${route}: the sidecar to read the cancel while the login was alive (exit first, no cancel read)`);
    console.log(`daemon-desktop-agent-apps: ${route}: reader closed on purpose: order run: the cancel was read, then the login exited`);
    stand.exit();
    await settled(run, route);
    check(run.frames.filter(frame => frame.event === "result").length === 1, `${route}: exactly one result frame`);
    check((finalOf(run)?.result?.app as App | undefined)?.state === "signed-in", `${route}: the confirmed sign-in is the one result: ${JSON.stringify(finalOf(run))}`);
    endedCleanly(run, route, "reader closed on purpose");
  } finally { await end(stand, run); }
}

/** The end of the app's input after a Cancel was already sent changes nothing: the cancel still settles once, then the sidecar exits. */
async function inputEndsAfterCancel(target: Isolated, stand: StandIn, route: string) {
  const run = await begin(target, stand, "silent");
  try {
    const attempt = await waitFor(() => attemptOf(run.frames), `${route}: the attempt id`);
    run.child.stdin.write(`${JSON.stringify({ op: "agent-app-sign-in-cancel", name: "codex", attempt })}\n`);
    run.child.stdin.end();
    await settled(run, route);
    check(run.frames.filter(frame => frame.event === "result").length === 1, `${route}: exactly one result frame`);
    check(!alive(stand.pid()), `${route}: the login ended`);
    endedCleanly(run, route, "input ended after the cancel");
  } finally { await end(stand, run); }
}

/** Normal completion with no Cancel while the app still holds the sidecar's input open (Rust holds it until the request returns):
 *  the sign-in completes, the one result arrives, and the sidecar exits by itself. Guard, green today. */
async function completionWithInputHeldOpen(target: Isolated, stand: StandIn, route: string) {
  const run = await begin(target, stand, "silent");
  try {
    stand.release();
    await settled(run, route);
    check(run.frames.filter(frame => frame.event === "result").length === 1, `${route}: exactly one result frame: ${JSON.stringify(run.frames.map(frame => frame.event))}`);
    check((finalOf(run)?.result?.app as App | undefined)?.state === "signed-in", `${route}: signed in with the input held open: ${JSON.stringify(finalOf(run))}`);
    check(!run.frames.some(frame => frame.event === "agent-app-cancel"), `${route}: no cancel frame without a Cancel`);
  } finally { await end(stand, run); }
}

/** The cancel reaches the owner before the login is spawned: nothing is started, and no login process ever exists. */
async function cancelBeforeSpawn(target: Isolated, stand: StandIn, route: string) {
  const before = stand.starts();
  stand.mode("mute"); stand.status(1); stand.reset();
  const run = startRequest(target, { op: "agent-app-sign-in", name: "codex" });
  try {
    const attempt = await waitFor(() => attemptOf(run.frames), `${route}: the attempt id before the login is spawned`);
    const answer = await cancelAttempt(run, attempt);
    check(answer.outcome === "cancelled", `${route}: a cancel before the spawn answers cancelled: ${JSON.stringify(answer)}`);
    await settled(run, route);
    check(stand.starts() === before, `${route}: no login process was started`);
    check(run.frames.filter(frame => frame.event === "result").length === 1, `${route}: one result frame`);
  } finally { await end(stand, run); }
}

/** A cancel that names the previous sign-in's attempt has no effect at all on the one now running: it is answered not-found,
 *  the new sign-in gets its own id, and it then completes as if nothing had been sent. Nothing is stopped, replayed or called cancelled. */
async function staleCancelChangesNothing(target: Isolated, stand: StandIn, route: string) {
  const first = await begin(target, stand, "silent");
  let second: Started | undefined;
  try {
    const attemptA = await waitFor(() => attemptOf(first.frames), `${route}: the first sign-in's attempt id`);
    stand.release();
    await settled(first, route);
    stand.reset(); stand.status(1);
    const started = stand.starts();
    second = startRequest(target, { op: "agent-app-sign-in", name: "codex" });
    await waitFor(() => stand.pid() || undefined, `${route}: the successor login started`);
    const attemptB = await waitFor(() => attemptOf(second!.frames), `${route}: the successor's attempt id`);
    check(attemptB !== attemptA, `${route}: the successor has its own attempt id`);
    const stale = await cancelAttempt(second, attemptA);
    check(stale.outcome === "not-found", `${route}: the previous attempt's cancel is not-found: ${JSON.stringify(stale)}`);
    check(alive(stand.pid()), `${route}: the stale cancel left the successor's login running`);
    check(!second.frames.some(frame => frame.event === "result"), `${route}: the stale cancel settled nothing`);
    stand.release();
    await settled(second, route);
    check(second.frames.filter(frame => frame.event === "result").length === 1, `${route}: exactly one result frame`);
    check((finalOf(second)?.result?.app as App | undefined)?.state === "signed-in", `${route}: the successor completed as it would have anyway: ${JSON.stringify(finalOf(second))}`);
    check(!second.frames.some(frame => frame.outcome === "cancelled"), `${route}: nothing was called cancelled`);
    check(stand.starts() === started + 1, `${route}: the stale cancel started no second login`);
  } finally { await end(stand, first); if (second) await end(stand, second); }
}

/** A cancel and the login's end at the same moment, with the sidecar still open: the cancel is read and answered on its own
 *  frame, once, and whichever won, the one result agrees with that answer. A sidecar that ignores the cancel line fails it. */
async function cancelRacesFinalResult(target: Isolated, stand: StandIn, route: string) {
  const run = await begin(target, stand, "silent");
  try {
    const attempt = await waitFor(() => attemptOf(run.frames), `${route}: the attempt id`);
    stand.release();
    run.child.stdin.write(`${JSON.stringify({ op: "agent-app-sign-in-cancel", name: "codex", attempt })}\n`);
    const answer = await waitFor(() => run.frames.find(frame => frame.event === "agent-app-cancel" && frame.attempt === attempt), `${route}: an answer on the cancel's own frame while the sidecar was open`);
    check(answer.outcome === "completed" || answer.outcome === "cancelled", `${route}: the race is answered completed or cancelled: ${JSON.stringify(answer)}`);
    await settled(run, route);
    check(run.frames.filter(frame => frame.event === "agent-app-cancel" && frame.attempt === attempt).length === 1, `${route}: one answer for the one cancel`);
    check(run.frames.filter(frame => frame.event === "result").length === 1, `${route}: exactly one result frame: ${JSON.stringify(run.frames.map(frame => frame.event))}`);
    const state = (finalOf(run)?.result?.app as App | undefined)?.state;
    check(answer.outcome === "completed" ? state === "signed-in" : state !== "signed-in", `${route}: the one result agrees with the answer ${String(answer.outcome)}: ${String(state)}`);
    endedCleanly(run, route, "a cancel racing the final result");
  } finally { await end(stand, run); }
}

/** GUARD, green with no cancel op and not evidence for one: a cancel sent after the one result frame is already out, while the
 *  sidecar is closing, may be answered or never read, but it cannot replace the result, call anything cancelled, start a second
 *  login or make the sidecar exit badly. A sidecar that ignores the cancel line passes it. */
async function cancelAfterResultFrame(target: Isolated, stand: StandIn, route: string) {
  const run = await begin(target, stand, "silent");
  try {
    const attempt = await waitFor(() => attemptOf(run.frames), `${route}: the attempt id`);
    const started = stand.starts();
    stand.release();
    await waitFor(() => finalOf(run), `${route}: the one result frame`);
    run.child.stdin.write(`${JSON.stringify({ op: "agent-app-sign-in-cancel", name: "codex", attempt })}\n`);
    await settled(run, route);
    check(run.frames.filter(frame => frame.event === "result").length === 1, `${route}: still exactly one result frame: ${JSON.stringify(run.frames.map(frame => frame.event))}`);
    check((finalOf(run)?.result?.app as App | undefined)?.state === "signed-in", `${route}: the confirmed sign-in is still the one result: ${JSON.stringify(finalOf(run))}`);
    check(!run.frames.some(frame => frame.outcome === "cancelled"), `${route}: nothing was called cancelled after completion`);
    const answers = run.frames.filter(frame => frame.event === "agent-app-cancel").map(frame => frame.outcome);
    check(answers.every(outcome => outcome === "completed" || outcome === "not-found"), `${route}: a late cancel is answered completed or not-found, or not at all: ${JSON.stringify(answers)}`);
    check(stand.starts() === started, `${route}: the late cancel started no login`);
    endedCleanly(run, route, "a cancel after the result frame");
  } finally { await end(stand, run); }
}

/** Not-found, a lost delivery and a failed stop each leave the attempt running, and a later confirmed sign-in is what shows. */
async function laterConfirmedSignInWins(target: Isolated, stand: StandIn, route: string) {
  const run = await begin(target, stand, "linger");
  try {
    const attempt = attemptOf(run.frames) ?? "A".repeat(22);
    const wrong = await cancelAttempt(run, "Z".repeat(22));
    check(wrong.outcome === "not-found", `${route}: a wrong id is not-found: ${JSON.stringify(wrong)}`);
    run.child.stdin.write("not json\n");
    run.child.stdin.write(`${JSON.stringify({ op: "agent-apps" })}\n`);
    check(alive(stand.pid()), `${route}: a malformed or foreign control line ends nothing`);
    stand.release();
    await waitFor(() => stand.read(".status-code") === "0" || undefined, `${route}: the account became signed in`);
    stand.exit();
    await settled(run, route);
    const original = finalOf(run);
    check((original?.result?.app as App | undefined)?.state === "signed-in", `${route}: the confirmed sign-in is what the one result shows: ${JSON.stringify(original)}`);
    check(run.frames.filter(frame => frame.event === "result").length === 1, `${route}: exactly one result frame`);
    check(!run.frames.some(frame => frame.event === "agent-app-cancel" && frame.attempt === attempt && frame.outcome === "cancelled"), `${route}: nothing said cancelled`);
  } finally { await end(stand, run); }
}

/** A verified, stopped native service record plus a lifetime and a socket the cell's fake service listens on, as routingCells does:
 *  the bridge then selects the service route and talks to the fake over one connection. */
function verifiedServiceSlot(target: Isolated) {
  const { paths } = recordService(target);
  const nativeState = join(target.dir, "native-state");
  writeFileSync(nativeState, "inactive\n");
  writeFileSync(join(target.dir, "native", "systemctl"), `#!/bin/sh\nif [ "$*" = "--user show-environment" ]; then printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' "$HOME" "$XDG_CONFIG_HOME"; exit 0; fi\nif [ "$*" = "--user show --no-pager --property=ActiveState --value cotal-daemon.service" ]; then cat "${nativeState}"; exit $?; fi\nexit 99\n`, { mode: 0o700 });
  mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });
  return { paths, lifetime: holdLifetime(paths.lock) };
}

/** The service on one connection, both reply orders, both request ids matched. A fake service stands in for the worker; it answers
 *  the sign-in's id and the cancel's id as two requests on the one socket, and the bridge must settle once whichever comes first. */
async function serviceBothReplyOrders() {
  const target = isolated("cancel-replies");
  const stand = codexStandIn(target);
  const { paths, lifetime } = verifiedServiceSlot(target);
  const row = (state: string) => ({ name: "codex", title: "Codex", state, version: "0.1.0" });
  const seen: { id: string; op: string }[] = [];
  let order: "cancel-first" | "result-first" = "cancel-first";
  const attempt = "S".repeat(22);
  const daemon = createServer(peer => {
    peer.setEncoding("utf8");
    let buffer = "";
    let signId = "";
    peer.on("data", (chunk: string) => {
      buffer += chunk;
      for (let newline; (newline = buffer.indexOf("\n")) !== -1; buffer = buffer.slice(newline + 1)) {
        const wire = JSON.parse(buffer.slice(0, newline)) as { id: string; v: number; op: string };
        const { id, v, op } = wire;
        if (op === "status") { peer.write(`${JSON.stringify({ id, v, ok: true, result: { state: "ready", protocol: v, version: "0.183.1", pid: process.pid, managers: [] } })}\n`); continue; }
        seen.push({ id, op });
        if (op === "agent-apps") { peer.write(`${JSON.stringify({ id, v, ok: true, result: { apps: [row("signed-out")], management: "service", serviceAppPickup: true } })}\n`); continue; }
        if (op === "agent-app-sign-in") {
          signId = id;
          peer.write(`${JSON.stringify({ id, v, ok: true, event: "agent-app-progress", name: "codex", attempt, line: "Starting local login server" })}\n`);
          continue;
        }
        if (op === "agent-app-sign-in-cancel") {
          const answer = { id, v, ok: true, result: { outcome: "cancelled", attempt, app: row("signed-out") } };
          const final = { id: signId, v, ok: true, result: { app: row("signed-out") } };
          const frames = order === "cancel-first" ? [answer, final] : [final, answer];
          for (const frame of frames) peer.write(`${JSON.stringify(frame)}\n`);
        }
      }
    });
  });
  await new Promise<void>(resolve => daemon.listen(paths.socket, resolve));
  chmodSync(paths.socket, 0o600);
  lifetime.publishing(generationOf(paths.socket));
  try {
    for (const next of ["cancel-first", "result-first"] as const) {
      order = next; seen.length = 0; stand.mode("silent"); stand.status(1); stand.reset();
      const run = startRequest(target, { op: "agent-app-sign-in", name: "codex" });
      try {
        await waitFor(() => run.frames.find(frame => frame.event === "agent-app-progress"), `${next}: any progress frame from the service`);
        await waitFor(() => attemptOf(run.frames), `${next}: the attempt id from the service's progress`);
        const answered = await cancelAttempt(run, attempt);
        check(answered.outcome === "cancelled", `${next}: one cancel answer whichever frame came first: ${JSON.stringify(answered)}`);
        await settled(run, next);
        check(run.frames.filter(frame => frame.event === "result").length === 1, `${next}: exactly one result frame: ${JSON.stringify(run.frames.map(frame => frame.event))}`);
        check((finalOf(run)?.result?.app as App | undefined)?.state === "signed-out", `${next}: the one result is the settled row: ${JSON.stringify(finalOf(run))}`);
        const ids = seen.filter(entry => entry.op === "agent-app-sign-in" || entry.op === "agent-app-sign-in-cancel");
        check(ids.length === 2 && ids[0]!.id !== ids[1]!.id, `${next}: two distinct request ids on the one connection: ${JSON.stringify(ids)}`);
        check(seen.filter(entry => entry.op === "agent-app-sign-in").length === 1, `${next}: the sign-in was not replayed`);
      } finally { await end(stand, run); }
    }
  } finally {
    await new Promise<void>(resolve => daemon.close(() => resolve()));
    lifetime.release();
  }
}

/** A not-found or a missing reply from the service must not suppress a sign-in the service later confirms. */
async function serviceNotFoundThenConfirmed() {
  const target = isolated("cancel-notfound");
  const stand = codexStandIn(target);
  const { paths, lifetime } = verifiedServiceSlot(target);
  const row = (state: string) => ({ name: "codex", title: "Codex", state, version: "0.1.0" });
  let mode: "not-found" | "missing" | "failed-stop" = "not-found";
  const attempt = "N".repeat(22);
  const daemon = createServer(peer => {
    peer.setEncoding("utf8");
    let buffer = "";
    let signId = "";
    peer.on("data", (chunk: string) => {
      buffer += chunk;
      for (let newline; (newline = buffer.indexOf("\n")) !== -1; buffer = buffer.slice(newline + 1)) {
        const { id, v, op } = JSON.parse(buffer.slice(0, newline)) as { id: string; v: number; op: string };
        if (op === "status") { peer.write(`${JSON.stringify({ id, v, ok: true, result: { state: "ready", protocol: v, version: "0.183.1", pid: process.pid, managers: [] } })}\n`); continue; }
        if (op === "agent-apps") { peer.write(`${JSON.stringify({ id, v, ok: true, result: { apps: [row("signed-out")], management: "service", serviceAppPickup: true } })}\n`); continue; }
        if (op === "agent-app-sign-in") {
          signId = id;
          peer.write(`${JSON.stringify({ id, v, ok: true, event: "agent-app-progress", name: "codex", attempt, line: "Starting local login server" })}\n`);
          continue;
        }
        if (op === "agent-app-sign-in-cancel") {
          if (mode === "not-found") peer.write(`${JSON.stringify({ id, v, ok: true, result: { outcome: "not-found", attempt } })}\n`);
          if (mode === "failed-stop") peer.write(`${JSON.stringify({ id, v, ok: true, result: { outcome: "failed-to-stop", attempt, app: row("auth-unknown") } })}\n`);
          setTimeout(() => peer.write(`${JSON.stringify({ id: signId, v, ok: true, result: { app: row("signed-in") } })}\n`), 400);
        }
      }
    });
  });
  await new Promise<void>(resolve => daemon.listen(paths.socket, resolve));
  chmodSync(paths.socket, 0o600);
  lifetime.publishing(generationOf(paths.socket));
  try {
    for (const next of ["not-found", "missing", "failed-stop"] as const) {
      mode = next; stand.mode("silent"); stand.status(1); stand.reset();
      const run = startRequest(target, { op: "agent-app-sign-in", name: "codex" });
      try {
        await waitFor(() => run.frames.find(frame => frame.event === "agent-app-progress"), `${next}: any progress frame from the service`);
        await waitFor(() => attemptOf(run.frames), `${next}: the attempt id from the service's progress`);
        run.child.stdin.write(`${JSON.stringify({ op: "agent-app-sign-in-cancel", name: "codex", attempt })}\n`);
        await settled(run, next);
        check((finalOf(run)?.result?.app as App | undefined)?.state === "signed-in", `${next}: the later confirmed sign-in is the one result: ${JSON.stringify(finalOf(run))}`);
        check(run.frames.filter(frame => frame.event === "result").length === 1, `${next}: exactly one result frame`);
        check(!run.frames.some(frame => frame.outcome === "cancelled"), `${next}: nothing was called cancelled`);
      } finally { await end(stand, run); }
    }
  } finally {
    await new Promise<void>(resolve => daemon.close(() => resolve()));
    lifetime.release();
  }
}

/** Guard, green today and after the attempt lands: a service that sends progress lines and no attempt (an older one) still works
 *  through the bridge as before. Lines are relayed, no frame invents an attempt, and the one result is the settled row. */
async function serviceWithoutAttemptStillWorks() {
  const target = isolated("cancel-older");
  const stand = codexStandIn(target);
  const { paths, lifetime } = verifiedServiceSlot(target);
  const row = (state: string) => ({ name: "codex", title: "Codex", state, version: "0.1.0" });
  const daemon = createServer(peer => {
    peer.setEncoding("utf8");
    let buffer = "";
    peer.on("data", (chunk: string) => {
      buffer += chunk;
      for (let newline; (newline = buffer.indexOf("\n")) !== -1; buffer = buffer.slice(newline + 1)) {
        const { id, v, op } = JSON.parse(buffer.slice(0, newline)) as { id: string; v: number; op: string };
        if (op === "status") { peer.write(`${JSON.stringify({ id, v, ok: true, result: { state: "ready", protocol: v, version: "0.183.1", pid: process.pid, managers: [] } })}\n`); continue; }
        if (op === "agent-apps") { peer.write(`${JSON.stringify({ id, v, ok: true, result: { apps: [row("signed-out")], management: "service", serviceAppPickup: true } })}\n`); continue; }
        if (op === "agent-app-sign-in") {
          for (const line of ["Starting local login server", "Waiting for the browser"]) peer.write(`${JSON.stringify({ id, v, ok: true, event: "agent-app-progress", name: "codex", line })}\n`);
          peer.write(`${JSON.stringify({ id, v, ok: true, result: { app: row("signed-in") } })}\n`);
        }
      }
    });
  });
  await new Promise<void>(resolve => daemon.listen(paths.socket, resolve));
  chmodSync(paths.socket, 0o600);
  lifetime.publishing(generationOf(paths.socket));
  try {
    stand.mode("silent"); stand.status(1); stand.reset();
    const run = startRequest(target, { op: "agent-app-sign-in", name: "codex" });
    try {
      await settled(run, "older service");
      const lines = run.frames.filter(frame => frame.event === "agent-app-progress").map(frame => frame.line);
      check(lines.length === 2 && lines[0] === "Starting local login server" && lines[1] === "Waiting for the browser", `the older service's lines are relayed as they are: ${JSON.stringify(lines)}`);
      check(!run.frames.some(frame => frame.attempt !== undefined), `no frame invents an attempt: ${JSON.stringify(run.frames)}`);
      check(run.frames.filter(frame => frame.event === "result").length === 1, "exactly one result frame");
      check((finalOf(run)?.result?.app as App | undefined)?.state === "signed-in", `the one result is the service's row: ${JSON.stringify(finalOf(run))}`);
      check(!run.frames.some(frame => frame.event === "agent-app-cancel"), "no cancel frame without a Cancel");
    } finally { await end(stand, run); }
  } finally {
    await new Promise<void>(resolve => daemon.close(() => resolve()));
    lifetime.release();
  }
}

/** Guard, green today: the bridge still refuses a second request line sent with the first, so a cancel is never a second request. */
async function secondRequestLineStaysRefused(target: Isolated) {
  const both = spawn(node, [cli, "daemon", "desktop"], { env: smokeTelemetryEnv(target.env), cwd: target.dir, stdio: ["pipe", "pipe", "pipe"] });
  let out = "";
  both.stdout.on("data", (chunk: Buffer) => { out += chunk; });
  both.stdin.on("error", () => undefined);
  both.stdin.end(`${JSON.stringify({ op: "agent-apps" })}\n${JSON.stringify({ op: "agent-app-sign-in-cancel", name: "codex", attempt: "A".repeat(22) })}\n`);
  await once(both, "close");
  check(out.includes("BAD_REQUEST"), `two request lines in the first write are still refused: ${out.slice(0, 160)}`);
}

const CODEX_CANCEL_CELLS = 37;

/** Local management before any space: the first bridge owns the attempt; the service route: the service's worker does. */
async function codexCancelCells() {
  const failed: string[] = [];
  let ran = 0;
  const cell = async (name: string, run: () => Promise<void>) => {
    ran++;
    try { await run(); console.log(`daemon-desktop-agent-apps: ${name} passed`); }
    catch (error) {
      const why = (error instanceof Error ? error.message : String(error)).split("\n")[0];
      failed.push(`${name}: ${why}`);
      console.log(`daemon-desktop-agent-apps: ${name} failed: ${why}`);
    }
  };
  const local = isolated("cancel-local");
  const localStand = codexStandIn(local);
  await cell("local: a second request line in the first write stays refused", () => secondRequestLineStaysRefused(local));
  await cell("local: the attempt id comes before vendor output", () => attemptBeforeVendorOutput(local, localStand, "local"));
  await cell("local: cancel of a silent login", () => cancelSilentLogin(local, localStand, "local", "silent"));
  await cell("local: cancel of a login that ignores terminate", () => cancelSilentLogin(local, localStand, "local", "ignore"));
  await cell("local: completion races the cancel", () => cancelAfterCompletion(local, localStand, "local"));
  await cell("local: wrong, stale and repeated ids", () => cancelWrongStaleRepeated(local, localStand, "local"));
  await cell("local: a stale cancel changes nothing", () => staleCancelChangesNothing(local, localStand, "local"));
  await cell("local: a cancel after the result frame changes nothing", () => cancelAfterResultFrame(local, localStand, "local"));
  await cell("local: a cancel racing the final result is answered on its own frame", () => cancelRacesFinalResult(local, localStand, "local"));
  await cell("local: a refused login is not cancelled", () => refusalIsNotCancelled(local, localStand, "local"));
  await cell("local: an unreadable status after the stop is unknown", () => unreadableAfterStop(local, localStand, "local"));
  await cell("local: the end of the input is not a cancel", () => inputEndIsNotCancel(local, localStand, "local"));
  await cell("local: completion with the input held open and no Cancel", () => completionWithInputHeldOpen(local, localStand, "local"));
  await cell("local: completion and refusal settle without waiting on the input", () => settlesWithoutWaitingOnInput(local, localStand, "local"));
  await cell("local: a reader closed on purpose does not replace a confirmed result", () => readerCloseDoesNotReplaceResult(local, localStand, "local"));
  await cell("local: the end of the input after a cancel changes nothing", () => inputEndsAfterCancel(local, localStand, "local"));
  await cell("local: a cancel before the login is spawned", () => cancelBeforeSpawn(local, localStand, "local"));
  await cell("local: not-found and a malformed line leave a later confirmed sign-in", () => laterConfirmedSignInWins(local, localStand, "local"));
  await cell("service route: both reply orders on one connection, both ids matched", serviceBothReplyOrders);
  await cell("service route: not-found, a missing reply and a failed stop leave a later confirmed sign-in", serviceNotFoundThenConfirmed);
  await cell("service route: a service that sends no attempt still works as before", serviceWithoutAttemptStillWorks);
  const service = isolated("cancel-service");
  const serviceStand = codexStandIn(service);
  recordService(service);
  const native = fakeSystemd(service);
  const running = launchService(service);
  try {
    native.setState("active");
    await waitFor(() => running.status().catch(() => undefined), "the owned service endpoint");
    await cell("service: the attempt id comes before vendor output", () => attemptBeforeVendorOutput(service, serviceStand, "service"));
    await cell("service: cancel of a silent login", () => cancelSilentLogin(service, serviceStand, "service", "silent"));
    await cell("service: completion races the cancel", () => cancelAfterCompletion(service, serviceStand, "service"));
    await cell("service: wrong, stale and repeated ids", () => cancelWrongStaleRepeated(service, serviceStand, "service"));
    await cell("service: a stale cancel changes nothing", () => staleCancelChangesNothing(service, serviceStand, "service"));
    await cell("service: a cancel after the result frame changes nothing", () => cancelAfterResultFrame(service, serviceStand, "service"));
    await cell("service: a cancel racing the final result is answered on its own frame", () => cancelRacesFinalResult(service, serviceStand, "service"));
    await cell("service: a refused login is not cancelled", () => refusalIsNotCancelled(service, serviceStand, "service"));
    await cell("service: an unreadable status after the stop is unknown", () => unreadableAfterStop(service, serviceStand, "service"));
    await cell("service: the end of the input is not a cancel", () => inputEndIsNotCancel(service, serviceStand, "service"));
    await cell("service: completion with the input held open and no Cancel", () => completionWithInputHeldOpen(service, serviceStand, "service"));
    await cell("service: completion and refusal settle without waiting on the input", () => settlesWithoutWaitingOnInput(service, serviceStand, "service"));
    await cell("service: a reader closed on purpose does not replace a confirmed result", () => readerCloseDoesNotReplaceResult(service, serviceStand, "service"));
    await cell("service: the end of the input after a cancel changes nothing", () => inputEndsAfterCancel(service, serviceStand, "service"));
    await cell("service: a cancel before the login is spawned", () => cancelBeforeSpawn(service, serviceStand, "service"));
    await cell("service: not-found and a malformed line leave a later confirmed sign-in", () => laterConfirmedSignInWins(service, serviceStand, "service"));
  } catch (error) {
    const why = (error instanceof Error ? error.message : String(error)).split("\n")[0];
    failed.push(`service: ${why}`);
    console.log(`daemon-desktop-agent-apps: service setup failed: ${why}`);
  } finally { await running.stop(); }
  console.log(`daemon-desktop-agent-apps: Codex cancel cells: ${ran} run, ${ran - failed.length} passed, ${failed.length} failed`);
  if (ran !== CODEX_CANCEL_CELLS) throw new Error(`only ${ran} of ${CODEX_CANCEL_CELLS} Codex cancel cells ran; a partial run is not a pass`);
  if (failed.length) throw new Error(`${failed.length} Codex cancel cells failed`);
}

async function standardCells() {
  await codexConsoleCells();
  const approval = new URL("https://auth.openai.com/oauth/authorize");
  approval.search = new URLSearchParams({ client_id: "fixture", response_type: "code", redirect_uri: "http://localhost:1455/auth/callback", code_challenge_method: "S256", code_challenge: "a".repeat(43), state: "b".repeat(64) }).toString();
  check(approval.href.length > 200 && daemonAppApproval("codex", `Visit ${approval.href}`) === approval.href, "the full approved URL survives the service hop");
  for (const line of [`${approval.href}&access_token=private`, `${approval.href}&code=pasteback`, `${approval.href}&state=duplicate`, "https://auth.openai.com/auth/callback?code=pasteback", "raw non-JWT secret"]) {
    check(daemonAppApproval("codex", line) === undefined, "credential or callback output never becomes daemon progress");
  }
  const target = isolated("main");
  // Cell 1: every seeded connector's application is listed; none is installed on this PATH.
  {
    const frames = await request(target, { op: "agent-apps" });
    const end = resultOf(frames);
    check(end.ok === true, `agent-apps answers: ${JSON.stringify(end)}`);
    check(end.result?.management === "local", `an unseeded profile with no service has local management (management=${String(end.result?.management)}${end.error?.native ? `, native=${end.error.native.code}` : ""})`);
    const apps = appsOf(frames);
    assert.deepEqual(apps.map(app => app.name).sort(), ["claude", "codex", "hermes", "jcode", "opencode", "pi"]); checks++;
    const claude = apps.find(app => app.name === "claude")!;
    assert.deepEqual(claude, { name: "claude", title: "Claude Code", maker: "Anthropic", install: { source: "claude.ai" }, signIn: true, state: "missing", missing: ["claude"] }); checks++;
    assert.deepEqual(apps.find(app => app.name === "hermes")?.missing, ["uv"]); checks++;
    const openCode = apps.find(app => app.name === "opencode")!;
    check(openCode.install?.source === "opencode.ai" && openCode.signIn === undefined, "OpenCode installs from opencode.ai and offers no sign-in");
    assert.deepEqual(apps.find(app => app.name === "pi")?.install, { source: "pi.dev", needs: ["npm"] }, "pi's installer needs node and npm; this PATH's bridge Node folder supplies node only"); checks++;
  }
  // Cell 2: a missing prerequisite refuses before any download.
  {
    const frames = await request(target, { op: "agent-app-install", name: "pi" });
    const end = resultOf(frames);
    check(end.ok === false && end.error?.code === "DEPENDENCY_UNAVAILABLE" && end.error.native?.code === "INSTALLER_NEEDS", `pi refused for its prerequisite: ${JSON.stringify(end)}`);
    check(/needs npm on PATH/.test(end.error!.message), end.error!.message);
    check(!existsSync(target.env.CURL_CALLS!), "nothing was downloaded");
  }
  // Cell 3: Claude Code's installer runs with no terminal, leaves ~/.local/bin off PATH, and the app adds it.
  {
    installer(target, "claude.ai", "claude", claudeStub);
    const frames = await request(target, { op: "agent-app-install", name: "claude" });
    const end = resultOf(frames);
    check(end.ok === true, `claude installs: ${JSON.stringify(end)}`);
    const lines = progressOf(frames, "claude");
    check(lines[0] === "Downloading the Claude Code installer from claude.ai", lines[0]);
    check(lines.includes("Installing claude for " + userInfo().username) && lines.includes("progress 50%") && lines.includes("Installed claude"), `installer output streamed line by line: ${lines.join(" | ")}`);
    // The installer already runs with the PATH the account gets, so it never stops to ask about PATH.
    check(lines.includes("PATH already holds ~/.local/bin") && !lines.includes("PATH lacks ~/.local/bin"), `the installer sees its folder on PATH: ${lines.join(" | ")}`);
    assert.deepEqual(readFileSync(target.env.CURL_CALLS!, "utf8").trim().split("\n"), ["-fsSL --proto =https --tlsv1.2 https://claude.ai/install.sh"], "curl fetched the declared https script only"); checks++;
    const app = end.result!.app as App;
    assert.deepEqual({ state: app.state, version: app.version }, { state: "signed-out", version: "9.8.7" }); checks++;
    check(end.result!.pathAdded === undefined, "the shipped folder is discovered without editing shell startup files");
    check(!existsSync(join(daemonPaths(target.env, target.env.COTAL_HOME).state, "service-unit.json")), "local install did not install the Cotal background service");
    const again = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(again.ok === true && again.result!.pathAdded === undefined, "a second install finds claude on PATH and adds nothing");
  }
  // Cell 3b: Hermes runs through uv, so its install downloads uv's installer and says so.
  {
    installer(target, "astral.sh", "uv", `echo "uv 0.13.10"`);
    const frames = await request(target, { op: "agent-app-install", name: "hermes" });
    const end = resultOf(frames);
    check(end.ok === true && (end.result!.app as App).state === "installed", `hermes installs uv: ${JSON.stringify(end)}`);
    check(progressOf(frames, "hermes")[0] === "Downloading the uv installer from astral.sh", `the download names uv: ${progressOf(frames, "hermes")[0]}`);
  }
  // Cell 4: browser sign-in through the harness's own command, then its status check.
  {
    const frames = await request(target, { op: "agent-app-sign-in", name: "claude" });
    const end = resultOf(frames);
    check(end.ok === true && (end.result!.app as App).state === "signed-in", `claude signs in: ${JSON.stringify(end)}`);
    const lines = progressOf(frames, "claude");
    check(lines.includes("Opening browser to sign in…"), lines.join(" | "));
    check(!lines.some(line => line.includes("https://") || line.includes("eyJsecret")), `an unverified URL is not sent as sign-in progress: ${lines.join(" | ")}`);
    const listed = appsOf(await request(target, { op: "agent-apps" })).find(app => app.name === "claude")!;
    check(listed.state === "signed-in" && listed.version === "9.8.7", "the list reads the new state");
  }
  // Cell 5: a failing installer is refused with its last lines, and an unreachable one names curl's error.
  {
    installer(target, "jcode.sh", "jcode", "echo 1.0.0", 3);
    const failed = resultOf(await request(target, { op: "agent-app-install", name: "jcode" }));
    check(failed.ok === false && failed.error?.code === "OPERATION_FAILED" && failed.error.native?.code === "INSTALLER_FAILED", JSON.stringify(failed));
    check(failed.error!.message === "the Jcode installer stopped with exit code 3", failed.error!.message);
    check(String(failed.error!.native!.detail).split("\n").includes("Installed jcode"), "the installer's last lines travel as detail");
    const unreachable = resultOf(await request(target, { op: "agent-app-install", name: "opencode" }));
    check(unreachable.ok === false && /could not be downloaded from https:\/\/opencode\.ai\/v2\/install: curl: \(6\) Could not resolve host: opencode\.ai/.test(unreachable.error!.message), JSON.stringify(unreachable));
  }
  // Cell 6: the webview can name an application and nothing else.
  {
    for (const body of [{ op: "agent-app-install", name: "claude", script: "https://example.com/x.sh" }, { op: "agent-app-install", name: "../claude" }, { op: "agent-app-sign-in" }, { op: "agent-apps", refresh: "yes" }, { op: "agent-app-install", name: "claude", replace: true }, { op: "agent-app-install", name: "codex", replace: "yes" }]) {
      const end = resultOf(await request(target, body));
      check(end.ok === false && end.error?.code === "BAD_REQUEST", `refused ${JSON.stringify(body)}`);
    }
    const replace = resultOf(await request(target, { op: "agent-app-install", name: "codex", replace: true }));
    check(replace.ok === false && replace.error?.native?.code === "CODEX_REPLACE_FAILED", `replacement is refused on ${process.platform}: ${JSON.stringify(replace)}`);
    const unknown = resultOf(await request(target, { op: "agent-app-install", name: "nonesuch" }));
    check(unknown.ok === false && unknown.error?.code === "TARGET_NOT_FOUND", JSON.stringify(unknown));
  }
  // Cell 7: when the app's process ends mid sign-in, the harness's process group ends with it.
  {
    writeFileSync(join(target.home, ".local", "bin", "codex"), `#!/bin/sh\ncase "$1 $2" in\n  "--version ") echo "codex-cli 0.1.0";;\n  "login status") exit 1;;\n  "login ") echo "Starting local login server"; exec sleep 600;;\nesac\n`, { mode: 0o700 });
    const app = spawn("/bin/sh", ["-c", `printf '%s\\n' '{"op":"agent-app-sign-in","name":"codex"}' | "$0" "$1" daemon desktop > /dev/null 2>&1 & wait`, node, cli], { env: smokeTelemetryEnv(target.env), cwd: target.dir, stdio: "ignore" });
    const deadline = Date.now() + 30_000;
    const sleepers = () => readdirSync("/proc").filter(pid => /^\d+$/.test(pid)).filter(pid => { try { return readFileSync(`/proc/${pid}/environ`, "utf8").split("\0").includes(`HOME=${target.home}`) && readFileSync(`/proc/${pid}/comm`, "utf8").trim() === "sleep"; } catch { return false; } });
    if (process.platform === "linux") {
      while (!sleepers().length && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 200));
      check(sleepers().length === 1, "the sign-in is running");
      app.kill("SIGKILL");
      const gone = Date.now() + 15_000;
      while (sleepers().length && Date.now() < gone) await new Promise(resolve => setTimeout(resolve, 250));
      check(sleepers().length === 0, "the sign-in stopped once the app's process was gone");
    } else app.kill("SIGKILL");
  }
  await codexSignInCells();
  if (process.platform === "linux") {
    await routingCells(target);
    await foreignOwnerCells();
    await ownedInstall();
    await checkAgainAfterSeat();
    await startupDuringInstall();
    await bridgeDeathDuringInstall();
    await codexCancelCells();
  }
}

async function routingCells(target: Isolated) {
  // A verified owner receives sign-in once. Reading the listing does not restart the service.
  {
    const { paths, unit, unitPath, receiptFile, receipt } = recordService(target);
    // The user manager answers only where its unit directory is; any other systemctl call is recorded.
    const systemctlCalls = join(target.dir, "systemctl.calls");
    const nativeState = join(target.dir, "native-state");
    writeFileSync(nativeState, "activating\n");
    writeFileSync(join(target.dir, "native", "systemctl"), `#!/bin/sh\nif [ "$*" = "--user show-environment" ]; then printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' "$HOME" "$XDG_CONFIG_HOME"; exit 0; fi\nif [ "$*" = "--user show --no-pager --property=ActiveState --value cotal-daemon.service" ]; then cat "${nativeState}"; exit $?; fi\nprintf '%s\\n' "$*" >> "${systemctlCalls}"\nexit 99\n`, { mode: 0o700 });
    const identity = spawnSync(node, ["--input-type=module", "-e", `import { installedDaemonIdentity } from ${JSON.stringify(new URL("../dist/daemon/install.js", import.meta.url).href)}; installedDaemonIdentity({ state: process.argv[1] }, undefined, process.argv.slice(2));`, paths.state, node, cli, "daemon", "serve"], { env: smokeTelemetryEnv(target.env), encoding: "utf8" });
    check(identity.status === 0, `fixture identity is readable: ${identity.stderr}`);
    const activating = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(!activating.ok && activating.error?.native?.code === "APP_OWNER_CHECKING", "systemd activation without a socket or lock never falls back");
    writeFileSync(nativeState, "inactive\n");
    const stopped = resultOf(await request(target, { op: "agent-apps" }));
    check(stopped.ok && stopped.result?.management === "local", "a verified stopped service permits local discovery without starting it");
    await withAppMutation(paths, async () => {
      const maintenance = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
      check(!maintenance.ok && maintenance.error?.code === "LIFECYCLE_BLOCKED", "sidecar does not mutate while setup holds admission");
      const start = resultOf(await request(target, { op: "install" }));
      check(!start.ok && start.error?.code === "LIFECYCLE_BLOCKED", "Desktop Start service does not bypass app admission");
    });
    // Keep the lifetime acquired before exposing the endpoint, as the real daemon does.
    const ops: string[] = [];
    let dropMutation = false;
    let refusal: { code: string; message: string } | undefined;
    mkdirSync(paths.dir!, { recursive: true, mode: 0o700 });
    const lifetime = holdLifetime(paths.lock);
    const blocked = resultOf(await request(target, { op: "agent-app-install", name: "claude" }));
    check(blocked.ok === false && blocked.error?.native?.code === "APP_OWNER_CHECKING", "startup without a published socket never falls back");
    const daemon = createServer(peer => {
      let buffer = "";
      peer.setEncoding("utf8");
      peer.on("data", chunk => {
        buffer += chunk;
        for (let newline; (newline = buffer.indexOf("\n")) !== -1; buffer = buffer.slice(newline + 1)) {
          const wire = JSON.parse(buffer.slice(0, newline)) as { id: string; v: number; op: string; appVersion?: string };
          const { id, v, op } = wire;
          if (op === "status") {
            peer.write(`${JSON.stringify({ id, v, ok: true, result: { state: "ready", protocol: v, version: "0.183.1", pid: process.pid, managers: [] } })}\n`);
            continue;
          }
          ops.push(op);
          assert.equal(wire.appVersion, "0.183.1", "agent app operations use the compatible service's version");
          if (dropMutation && op === "agent-app-sign-in") { peer.destroy(); return; }
          if (refusal) {
            assert.equal(Object.keys(wire)[2], "appVersion");
            assert.equal(typeof wire.appVersion, "string");
            peer.write(`${JSON.stringify({ id, v, ok: false, error: refusal })}\n`);
            return;
          }
          const row = { name: "claude", title: "Claude Code", state: "signed-in", version: "9.8.7" };
          const reply = op === "agent-app-sign-in" ? { ok: true, result: { app: row } }
            : op === "agent-apps" ? { ok: true, result: { apps: [row], management: "service", serviceAppPickup: true } }
              : { ok: false, error: { code: "UNKNOWN_OP", message: `unexpected ${op}` } };
          peer.write(`${JSON.stringify({ id, v, ...reply })}\n`);
        }
      });
    });
    await new Promise<void>(resolve => daemon.listen(paths.socket, resolve));
    chmodSync(paths.socket, 0o600);
    lifetime.publishing(generationOf(paths.socket));
    try {
      const downloads = readFileSync(target.env.CURL_CALLS!, "utf8");
      rmSync(receiptFile);
      await refusedApps(target, "foreground", "APP_FOREGROUND");
      writeFileSync(receiptFile, receipt, { mode: 0o600 });
      const frames = await request(target, { op: "agent-app-sign-in", name: "claude" });
      const end = resultOf(frames);
      check(end.ok === true && (end.result?.app as App).state === "signed-in", `the verified service answers sign-in: ${JSON.stringify(end)}`);
      const checked = resultOf(await request(target, { op: "agent-apps", refresh: true }));
      check(checked.ok === true && checked.result?.management === "service", `the verified service answers the fresh list: ${JSON.stringify(checked)}`);
      assert.deepEqual(ops, ["agent-apps", "agent-app-sign-in", "agent-apps"], "authorization precedes one mutation, with no restart request"); checks++;
      dropMutation = true;
      const lost = resultOf(await request(target, { op: "agent-app-sign-in", name: "claude" }));
      check(!lost.ok && lost.error?.code === "OPERATION_UNKNOWN", "losing the mutation reply does not report a definite failure");
      assert.deepEqual(ops, ["agent-apps", "agent-app-sign-in", "agent-apps", "agent-apps", "agent-app-sign-in"], "the lost mutation reply was not replayed"); checks++;
      dropMutation = false;
      // Exact output of dist/daemon/protocol.js in cotal-ai@0.183.1 (tarball SHA-256
      // 6d06e8fe82edb3a4af325035d972aba9936a5d363e90223f7b1b18f7c24635f5).
      refusal = { code: "UNKNOWN_FIELD", message: 'unknown request field "appVersion"' };
      await refusedApps(target, "older-service", "APP_OLDER_SERVICE");
      // BAD_FIELD is a distinct older-parser reply, not the v0.183.1 reply to the Apps request.
      refusal = { code: "BAD_FIELD", message: "refresh must be a boolean" };
      await refusedApps(target, "older-service", "APP_OLDER_SERVICE");
      refusal = { code: "CONFLICT", message: "This app and the background service have different versions." };
      await refusedApps(target, "version-conflict", "APP_VERSION_CONFLICT");
      assert.deepEqual(ops.slice(5), Array(6).fill("agent-apps"), "parser refusals never get past read-only install authorization"); checks++;
      check(readFileSync(target.env.CURL_CALLS!, "utf8") === downloads, "the Desktop sidecar did not run a second installer");
      check(readFileSync(unitPath, "utf8") === unit && readFileSync(receiptFile, "utf8") === receipt, "the unit and its receipt are unchanged");
      check(!existsSync(systemctlCalls), `the service was never reloaded or restarted: ${existsSync(systemctlCalls) ? readFileSync(systemctlCalls, "utf8") : ""}`);
    } finally {
      await new Promise<void>(resolve => daemon.close(() => resolve()));
      lifetime.release();
    }
  }
  {
    const unrecorded = isolated("unrecorded");
    const receipt = recordService(unrecorded);
    rmSync(receipt.receiptFile);
    await refusedApps(unrecorded, "unrecorded-service", "APP_UNRECORDED_SERVICE");
    const unavailable = isolated("no-user-services");
    writeFileSync(join(unavailable.dir, "native", "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
    await refusedApps(unavailable, "no-user-services", "APP_NO_USER_SERVICES");
  }
}

// Last in the file: the run starts only once every module-level binding above is initialized.
const focused = new Map([
  ["--owned-install", ownedInstall], ["--deferred-pickup", checkAgainAfterSeat],
  ["--startup-during-install", startupDuringInstall], ["--bridge-crash", bridgeDeathDuringInstall],
  ["--codex-cancel", codexCancelCells],
]).get(process.argv[2] ?? "");

try {
  if (focused) await focused();
  else await standardCells();
  console.log(`daemon-desktop-agent-apps: ${checks} checks passed (${process.platform}, login shell ${shell})`);
} finally {
  rmSync(root, { recursive: true, force: true });
  for (const runtime of runtimes) rmSync(runtime, { recursive: true, force: true });
}
