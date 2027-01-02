/** Agent apps change side by side, and the person can stop anything the desktop app started. Every cell drives the built CLI's desktop
 *  bridge the way the app does: one request on its input, then the line `{"cancel":true}`. The makers' installers are held stand-ins.
 *  Run: tsx bin/smoke/daemon-agent-app-cancel.smoke.ts */
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { withServiceChange } from "../daemon/agent-app-admission.js";
import { daemonPaths } from "../daemon/endpoint.js";
import { userServiceFixture } from "./_user-service-fixture.js";
import { createSuite } from "./sentinel.mjs";

if (process.platform === "win32") skipSuite("daemon-agent-app-cancel: the recording curl and login-shell PATH are POSIX");
const shell = basename(userInfo().shell ?? "");
if (!["zsh", "bash"].includes(shell)) skipSuite(`daemon-agent-app-cancel: the login shell ${shell || "(none)"} is not zsh or bash`);

const { check, finish } = createSuite();
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const root = mkdtempSync(join(realpathSync(tmpdir()), "app-cancel-"));
const dirs = { home: "home", cotal: "cotal", config: "config", native: "native", cache: "cache", data: "data", state: "state", installers: "installers", sys: "sys", node: "node" };
const at = (name: keyof typeof dirs, ...rest: string[]) => join(root, dirs[name], ...rest);
for (const name of Object.keys(dirs) as (keyof typeof dirs)[]) mkdirSync(at(name), { mode: 0o700 });
if (process.platform === "darwin") mkdirSync(at("home", "Library"), { mode: 0o700 });
const runtime = process.platform === "linux" ? userServiceFixture(at("native"), at("config")) : mkdtempSync("/tmp/cotal-app-rt-");
for (const tool of ["sh", "bash", "zsh", "mkdir", "cat", "chmod", "rm", "env", "sleep", "uname", "dirname"]) {
  const found = ["/bin", "/usr/bin"].map(dir => join(dir, tool)).find(existsSync);
  if (found) symlinkSync(found, at("sys", tool));
}
// The bridge also looks for apps in its own Node's folder, so Node runs from a folder that holds nothing else.
const node = at("node", "node");
copyFileSync(process.execPath, node); chmodSync(node, 0o700);
const env: NodeJS.ProcessEnv = {
  HOME: at("home"), COTAL_HOME: at("cotal"), XDG_CONFIG_HOME: at("config"), XDG_RUNTIME_DIR: runtime, XDG_CACHE_HOME: at("cache"), XDG_DATA_HOME: at("data"),
  XDG_STATE_HOME: at("state"), PATH: `${at("native")}:${at("sys")}`, TMPDIR: tmpdir(), LANG: "C.UTF-8", USER: userInfo().username, LOGNAME: userInfo().username,
  DO_NOT_TRACK: "1", COTAL_ALLOW_CHECKOUT_SEED: "1", FAKE_INSTALLERS: at("installers"), CURL_CALLS: join(root, "curl.calls"),
};
for (const profile of [".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(at("home", profile), `export PATH="${env.PATH}"\n`, { mode: 0o600 });
const paths = daemonPaths(env, env.COTAL_HOME);

// curl records the host, prints that host's script and, for a host with a `.slow` file, stays connected after it.
writeFileSync(at("native", "curl"), `#!/bin/sh
for last; do :; done
host=\${last#https://}; host=\${host%%/*}
printf '%s\\n' "$host" >> "$CURL_CALLS"
printf '%s\\n' "$$" > "$HOME/.curl-$host"
cat "$FAKE_INSTALLERS/$host"
[ ! -e "$FAKE_INSTALLERS/$host.slow" ] || exec sleep 600
`, { mode: 0o700 });

/** An installer that starts a child of its own, records both pids, and finishes only once `.release-<binary>` appears. */
function heldInstaller(host: string, binary: string, slowDownload = false): void {
  writeFileSync(at("installers", host), `set -e
sleep 600 &
child=$!
printf '%s %s\\n' "$$" "$child" > "$HOME/.pids-${binary}"
echo "Installing ${binary}"
while [ ! -e "$HOME/.release-${binary}" ]; do sleep 0.1; done
kill "$child"
mkdir -p "$HOME/.local/bin"
printf '#!/bin/sh\\necho 9.8.7\\n' > "$HOME/.local/bin/${binary}"
chmod 700 "$HOME/.local/bin/${binary}"
echo "Installed ${binary}"
exit 0
`, { mode: 0o600 });
  if (slowDownload) writeFileSync(at("installers", `${host}.slow`), "");
}

interface Frame { event: string; ok?: boolean; line?: string; result?: Record<string, any>; error?: { code: string; message: string; native?: { code: string } } }
const STOP = '{"cancel":true}\n';

/** One desktop request. `then` is written with the request, in the same chunk; the input stays open unless `end` is set. */
function start(body: Record<string, unknown>, { then = "", end = false } = {}) {
  const child = spawn(node, [cli, "daemon", "desktop"], { env: smokeTelemetryEnv(env), cwd: root, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", err = "";
  child.stdout.on("data", (chunk: Buffer) => { out += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { err += chunk; });
  child.stdin.on("error", () => {});
  const timer = setTimeout(() => child.kill("SIGKILL"), 120_000);
  const read = () => out.split("\n").slice(0, -1).map(line => JSON.parse(line) as Frame);
  const result = new Promise<Frame>((resolve, reject) => child.once("close", () => {
    clearTimeout(timer);
    const last = read().at(-1);
    if (last?.event === "result") resolve(last); else reject(new Error(`no result for ${JSON.stringify(body)}\n${out}\n${err}`));
  }));
  child.stdin.write(`${JSON.stringify(body)}\n${then}`);
  if (end) child.stdin.end();
  return { result, stop: () => { child.stdin.write(STOP); }, lines: () => read().flatMap(frame => frame.line ?? []) };
}

async function until<T>(read: () => T | undefined, what: string, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== undefined && value !== false) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await delay(50);
  }
}
const pids = (binary: string) => until(() => existsSync(at("home", `.pids-${binary}`)) ? readFileSync(at("home", `.pids-${binary}`), "utf8").trim().split(" ").map(Number) : undefined, `${binary}'s installer`);
const running = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const curlCalls = (host: string) => existsSync(env.CURL_CALLS!) ? readFileSync(env.CURL_CALLS!, "utf8").split("\n").filter(line => line === host).length : 0;
const stopped = (frame: Frame) => frame.ok === false && frame.error?.code === "USAGE_INVALID" && frame.error.native?.code === "CANCELLED";
const install = (name: string) => ({ op: "agent-app-install", name });

async function sideBySide() {
  heldInstaller("claude.ai", "claude");
  heldInstaller("opencode.ai", "opencode");
  const claude = start(install("claude"));
  const opencode = start(install("opencode"), { end: true });
  const claudePids = await pids("claude"), openCodePids = await pids("opencode");
  check("two agent apps install at the same time", [...claudePids, ...openCodePids].every(running), { claudePids, openCodePids });

  const asked = Date.now();
  const listed = await start({ op: "agent-apps", refresh: true }, { end: true }).result;
  const took = Date.now() - asked;
  console.log(`  COUNT list_during_installs ok=${Number(listed.ok === true)} apps=${listed.result?.apps?.length} ms=${took}`);
  check("Check again answers while both run", listed.ok === true && listed.result?.apps?.length === 6 && [...claudePids, ...openCodePids].every(running), listed);

  const again = await start(install("opencode"), { end: true }).result;
  check("a second change of the same app is refused", again.ok === false && again.error?.code === "LIFECYCLE_BLOCKED" && curlCalls("opencode.ai") === 1, again);

  const stopAsked = Date.now();
  claude.stop();
  const end = await claude.result;
  const stopMs = Date.now() - stopAsked;
  await until(() => !claudePids.some(running) || undefined, "the stopped installer to end");
  console.log(`  COUNT stop_install ms=${stopMs}`);
  check("a stopped install says so", stopped(end) && end.error?.message === "You stopped the installation of Claude Code.", end);
  check("its installer and the installer's own child have ended", !claudePids.some(running));
  check("nothing was installed", !existsSync(at("home", ".local", "bin", "claude")));
  check("the other install keeps running", openCodePids.every(running));

  writeFileSync(at("home", ".release-opencode"), "");
  const done = await opencode.result;
  check("the other install finishes, and the end of its input did not stop it", done.ok === true && done.result?.app?.version === "9.8.7" && opencode.lines().includes("Installed opencode"), done);

  rmSync(at("home", ".pids-claude"));
  writeFileSync(at("home", ".release-claude"), "");
  const retried = await start(install("claude"), { end: true }).result;
  check("a stopped install can be started again at once", retried.ok === true && retried.result?.app?.version === "9.8.7", retried);
}

/** The whole script has arrived, and its download is still open. */
async function stopADownload() {
  heldInstaller("jcode.sh", "jcode", true);
  const installing = start(install("jcode"));
  const curlFile = at("home", ".curl-jcode.sh");
  const curlPid = await until(() => existsSync(curlFile) ? Number(readFileSync(curlFile, "utf8")) || undefined : undefined, "the download to start");
  await delay(1_000);
  const wasDownloading = running(curlPid);
  installing.stop();
  const end = await installing.result;
  check("an install stopped during its download says so", stopped(end) && end.error?.message === "You stopped the installation of Jcode.", end);
  check("the download has ended, and nothing of its script ran", wasDownloading && !running(curlPid) && !existsSync(at("home", ".pids-jcode")) && !existsSync(at("home", ".local", "bin", "jcode")));
}

async function stopACheck() {
  writeFileSync(at("home", ".local", "bin", "opencode"), `#!/bin/sh\necho asked > "$HOME/.asked-opencode"\nexec sleep 30\n`, { mode: 0o700 });
  const asked = () => until(() => existsSync(at("home", ".asked-opencode")) || undefined, "the check to ask OpenCode for its version");
  const checking = start({ op: "agent-apps", refresh: true });
  await asked();
  const stopAsked = Date.now();
  checking.stop();
  const end = await checking.result, stopMs = Date.now() - stopAsked;
  rmSync(at("home", ".asked-opencode"));
  const again = Date.now();
  const whole = await start({ op: "agent-apps", refresh: true }, { end: true }).result, wholeMs = Date.now() - again;
  await asked();
  console.log(`  COUNT stop_check ms=${stopMs} whole_check_ms=${wholeMs}`);
  check("a check that waits for an app is stopped at once", stopped(end) && stopMs < 5_000 && whole.ok === true && whole.result?.apps?.length === 6 && wholeMs > 8_000, { end, whole });
}

async function beforeAnythingStarts() {
  const earlier = curlCalls("jcode.sh");
  const together = await start(install("jcode"), { then: STOP }).result;
  check("a stop sent with the request starts no download", stopped(together) && curlCalls("jcode.sh") === earlier, together);

  await withServiceChange(paths, async () => {
    const waiting = start(install("jcode"));
    await delay(4_000);
    const held = curlCalls("jcode.sh") === earlier;
    waiting.stop();
    const end = await waiting.result;
    check("an install that waits for a change of the service can be stopped", held && stopped(end) && curlCalls("jcode.sh") === earlier, end);
  });

  const idp = "https://example.test/api/auth";
  for (const body of [{ op: "setup", space: "team", idp }, { op: "install" }, { op: "login", idp }]) {
    const end = await start(body, { then: STOP }).result;
    check(`${body.op} can be stopped and has set up nothing`, stopped(end) && !existsSync(join(paths.state, "service-unit.json")), end);
  }
  const other = await start(install("jcode"), { then: '{"op":"status"}\n' }).result;
  check("a second request on the same input is refused", other.ok === false && other.error?.code === "BAD_REQUEST" && curlCalls("jcode.sh") === earlier, other);
}

try {
  await sideBySide();
  await stopADownload();
  await stopACheck();
  await beforeAnythingStarts();
} finally {
  for (const file of [".release-claude", ".release-opencode"]) writeFileSync(at("home", file), "");
  rmSync(root, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
}
finish();
