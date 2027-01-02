/** Agent app install receipts, declared updates and guarded removal through a real daemon. The
 * recording curl and stub harness stand in for the maker, so this suite downloads nothing. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { connect } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { scriptRecordFile } from "../daemon/agent-app-script.js";
import { agentAppReceiptFile, maintainAgentApp, maintenanceOffers, recordAgentAppInstall, runningAgentCount } from "../daemon/agent-app-maintenance.js";
import { DAEMON_PROTOCOL_VERSION, daemonPaths } from "../daemon/endpoint.js";
import { queryDaemon } from "../daemon/client.js";
import { userServiceFixture } from "./_user-service-fixture.js";

if (process.platform !== "linux") skipSuite("daemon-desktop-agent-app-maintenance: the service and declared-path proof is Linux-specific");
const shell = basename(userInfo().shell ?? "");
if (!["zsh", "bash"].includes(shell)) skipSuite(`daemon-desktop-agent-app-maintenance: ${shell || "no login shell"} cannot drive the account PATH fixture`);

const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const root = mkdtempSync(join(realpathSync(tmpdir()), "agent-app-maintenance-"));
const nodeDir = join(root, "node"), sys = join(root, "sys");
mkdirSync(nodeDir, { mode: 0o700 }); mkdirSync(sys, { mode: 0o700 });
const node = join(nodeDir, "node"); copyFileSync(process.execPath, node); chmodSync(node, 0o700);
for (const tool of ["sh", "bash", "zsh", "mkdir", "cat", "chmod", "rm", "env", "sleep", "touch", "ln"]) {
  const found = ["/bin", "/usr/bin"].map(dir => join(dir, tool)).find(existsSync);
  if (found) symlinkSync(found, join(sys, tool));
}

type Frame = { ok?: boolean; event?: string; result?: { app?: { state?: string; version?: string; remove?: boolean }; otherCopy?: boolean; signOut?: unknown }; error?: { code?: string; message?: string; outcome?: string; native?: { code?: string } } };
/** What the app's main window sets for its own requests. */
const WINDOW = { COTAL_DESKTOP_MAIN_WINDOW: "1" };
function fixture(name: string, more: NodeJS.ProcessEnv = {}) {
  const dir = join(root, name);
  for (const leaf of ["home", "cotal", "config", "native", "cache", "data", "state", "installers"]) mkdirSync(join(dir, leaf), { recursive: true, mode: 0o700 });
  const runtime = userServiceFixture(join(dir, "native"), join(dir, "config"));
  const env: NodeJS.ProcessEnv = {
    HOME: join(dir, "home"), COTAL_HOME: join(dir, "cotal"), XDG_CONFIG_HOME: join(dir, "config"), XDG_RUNTIME_DIR: runtime,
    XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"),
    PATH: `${join(dir, "native")}:${sys}`, TMPDIR: tmpdir(), LANG: "C.UTF-8", USER: userInfo().username, LOGNAME: userInfo().username,
    COTAL_ALLOW_CHECKOUT_SEED: "1", FAKE_INSTALLERS: join(dir, "installers"), CURL_CALLS: join(dir, "curl.calls"), ...more,
  };
  for (const profile of [".bash_profile", ".bashrc", ".zshrc"]) writeFileSync(join(dir, "home", profile), `export PATH="${env.PATH}"\n`, { mode: 0o600 });
  writeFileSync(env.CURL_CALLS!, "");
  writeFileSync(join(dir, "native", "curl"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "$CURL_CALLS"\nfor last; do :; done\nhost=\${last#https://}; host=\${host%%/*}\ncat "$FAKE_INSTALLERS/$host"\n`, { mode: 0o700 });
  writeFileSync(join(dir, "installers", "claude.ai"), `set -e\nmkdir -p "$HOME/.local/bin" "$HOME/.local/share/claude/versions"\ncat > "$HOME/.local/share/claude/versions/1.0.0" <<'STUB'\n#!/bin/sh\ncase "$1" in\n  --version) cat "$HOME/.claude-version";;\n  update) printf '2.0.0 (Claude Code)\\n' > "$HOME/.claude-version";;\n  auth) [ "$2" = status ] && { echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; };;\nesac\nSTUB\nchmod +x "$HOME/.local/share/claude/versions/1.0.0"\nln -sf "$HOME/.local/share/claude/versions/1.0.0" "$HOME/.local/bin/claude"\nprintf '1.0.0 (Claude Code)\\n' > "$HOME/.claude-version"\ntouch "$HOME/.local/share/claude/owned"\n`, { mode: 0o600 });
  // As OpenCode 2.6.7: its own uninstall empties the cache, leaves the program in place and still ends with 0.
  writeFileSync(join(dir, "installers", "opencode.ai"), `set -e\nmkdir -p "$HOME/.opencode/bin" "$HOME/.opencode/agents" "$HOME/.cache/opencode"\ntouch "$HOME/.opencode/agents/mine.md"\ncat > "$HOME/.opencode/bin/opencode" <<'STUB'\n#!/bin/sh\ncase "$1" in\n  --version) echo 'opencode v2.6.7';;\n  uninstall) rm -rf "$HOME/.cache/opencode";;\nesac\nSTUB\nchmod +x "$HOME/.opencode/bin/opencode"\nprintf '#!/bin/sh\\nexec opencode "$@"\\n' > "$HOME/.opencode/bin/opencode2"\nchmod +x "$HOME/.opencode/bin/opencode2"\n`, { mode: 0o600 });
  // As pi's and Jcode's installers leave them: a command, the versions behind it, and the person's own files around both.
  writeFileSync(join(dir, "installers", "pi.dev"), `set -e
mkdir -p "$HOME/.pi/agent/bin" "$HOME/.pi/agent/install/releases/1.0.0"
for file in auth.json settings.json bin/fd; do printf keep > "$HOME/.pi/agent/$file"; done
echo 1.0.0 > "$HOME/.pi/agent/install/current-version"
cat > "$HOME/.pi/agent/bin/pi" <<'STUB'
#!/bin/sh
case "$1" in
  --version) cat "$HOME/.pi/agent/install/current-version";;
  update) echo 1.1.0 > "$HOME/.pi/agent/install/current-version";;
esac
STUB
chmod +x "$HOME/.pi/agent/bin/pi"
`);
  writeFileSync(join(dir, "installers", "jcode.sh"), `set -e
builds="$HOME/.jcode/builds"
mkdir -p "$builds/versions/1.0.0" "$builds/stable" "$HOME/.local/bin"
printf keep > "$HOME/.jcode/config.toml"
printf '#!/bin/sh\\necho "jcode v1.0.0"\\n' > "$builds/versions/1.0.0/jcode"
chmod +x "$builds/versions/1.0.0/jcode"
ln -sfn "$builds/versions/1.0.0/jcode" "$builds/stable/jcode"
ln -sfn "$builds/stable/jcode" "$HOME/.local/bin/jcode"
`);
  const paths = daemonPaths(env, env.COTAL_HOME);
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const unitPath = join(env.XDG_CONFIG_HOME!, "systemd", "user", "cotal-daemon.service");
  mkdirSync(join(env.XDG_CONFIG_HOME!, "systemd", "user"), { recursive: true, mode: 0o700 });
  // With the folders the installers use, so that an install does not have to restart the service.
  const servicePath = `${[".local", ".opencode", ".pi/agent"].map(folder => join(env.HOME!, folder, "bin")).join(":")}:${env.PATH}`;
  const unit = `[Service]\nEnvironment=PATH="${servicePath}"\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${node}" "${cli}" daemon serve\nRestart=always\n`;
  writeFileSync(unitPath, unit, { mode: 0o600 });
  writeFileSync(join(paths.state, "service-unit.json"), `${JSON.stringify({ v: 1, mechanism: "systemd-user", unit: "cotal-daemon.service", unitPath,
    unitSha256: createHash("sha256").update(unit).digest("hex"), installedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  writeFileSync(join(dir, "native", "systemctl"), `#!/bin/sh
[ ! -e "$HOME/.slow-service-manager" ] || sleep 12
case "$*" in
 "--user show-environment") printf 'HOME=%s\\nXDG_CONFIG_HOME=%s\\n' "$HOME" "$XDG_CONFIG_HOME";;
 "--user show --no-pager --property=ActiveState --value cotal-daemon.service") [ -e "$HOME/.service-stopped" ] && echo inactive || echo active;;
 "--user --no-ask-password --no-pager show cotal-daemon.service --property=UnitFileState --value") printf 'enabled\\n';;
 "--user --no-ask-password --no-pager show cotal-daemon.service --property=ActiveState --value") [ -e "$HOME/.service-stopped" ] && echo inactive || echo active;;
 *) exit 99;;
esac
`, { mode: 0o700 });
  const service = spawn(node, [cli, "daemon", "serve"], { cwd: dir, env: smokeTelemetryEnv({ ...env, PATH: servicePath, COTAL_DAEMON_NATIVE_SERVICE: "1" }), stdio: "ignore" });
  return { dir, env, paths, service, stop: async () => { service.kill("SIGTERM"); await once(service, "exit"); } };
}

async function ready(target: ReturnType<typeof fixture>): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if ((await queryDaemon({ paths: target.paths, timeoutMs: 200 }).catch(() => undefined))?.ok) return;
    await delay(50);
  }
  throw new Error("real background service did not become ready");
}

function request(target: ReturnType<typeof fixture>, op: string, name = "claude", extra: Record<string, unknown> = {}, env: NodeJS.ProcessEnv = {}): Promise<Frame[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(node, [cli, "daemon", "desktop"], { cwd: target.dir, env: smokeTelemetryEnv({ ...target.env, ...env }), stdio: ["pipe", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", chunk => { out += chunk; }); child.stderr.on("data", chunk => { err += chunk; });
    child.once("close", () => { try { resolve(out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Frame)); } catch (error) { reject(new Error(`${String(error)}\n${out}\n${err}`)); } });
    child.stdin.end(`${JSON.stringify({ op, name, ...extra })}\n`);
  });
}

const last = (frames: Frame[]) => frames.at(-1)!;
const sha256 = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
/** What Cotal wrote down about the maker's script that it ran. */
const scriptRecord = (target: ReturnType<typeof fixture>, name: string): Record<string, unknown> | undefined => {
  const file = scriptRecordFile(target.paths, name);
  return existsSync(file) ? { ...JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>, mode: statSync(file).mode & 0o777 } : undefined;
};
let checks = 0;
async function codexStandaloneRemoval(): Promise<void> {
  const home = join(root, "codex-removal");
  const previous = { HOME: process.env.HOME, CODEX_HOME: process.env.CODEX_HOME, CODEX_INSTALL_DIR: process.env.CODEX_INSTALL_DIR };
  const paths = daemonPaths(process.env, join(home, "cotal"));
  const store = join(home, ".codex"), standalone = join(store, "packages", "standalone");
  const bin = join(home, ".local", "bin"), program = join(bin, "codex");
  const release = join(standalone, "releases", "fixture"), external = join(home, "external");
  for (const dir of [paths.state, release, bin, external]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(release, "codex"), "fixture");
  for (const name of ["auth.json", "config.toml"]) writeFileSync(join(store, name), "keep");
  writeFileSync(join(external, "keep"), "keep");
  symlinkSync(join(release, "codex"), program);
  symlinkSync(external, join(release, "external"));
  writeFileSync(join(external, "codex"), "same version, different install");
  const removal = { kind: "paths", paths: ["~/.local/bin/codex", "~/.codex/packages/standalone"] } as const;
  const app = { name: "codex", requires: ["codex"], install: { title: "Codex", maker: "OpenAI", installers: {}, remove: { linux: removal } } };
  process.env.HOME = home;
  delete process.env.CODEX_HOME;
  delete process.env.CODEX_INSTALL_DIR;
  try {
    recordAgentAppInstall(paths, "codex", "1.0.0");
    const host = { paths, path: bin, program, fresh: async () => existsSync(program) ? { state: "installed", version: "1.0.0" } : { state: "missing" },
      runningAgents: async () => 0, run: async () => assert.fail("no maker command"), rerunInstaller: async () => assert.fail("no installer") };
    assert.equal(maintenanceOffers(app, paths, "1.0.0", program).remove, true); checks++;
    // The app updated itself: Remove waits for an update through Cotal, and only where that is offered.
    const updating = { ...app, install: { ...app.install, update: { linux: { kind: "installer" } } } } as const;
    assert.deepEqual(maintenanceOffers(updating, paths, "2.0.0", program), { update: true, removeAfterUpdate: true }); checks++;
    assert.deepEqual(maintenanceOffers(updating, paths, "1.0.0", program), { update: true, remove: true }); checks++;
    assert.deepEqual(maintenanceOffers(app, paths, "2.0.0", program), {}); checks++;
    assert.deepEqual(maintenanceOffers(updating, paths, "2.0.0", join(external, "codex")), { update: true }); checks++;
    for (const key of ["CODEX_HOME", "CODEX_INSTALL_DIR"]) {
      process.env[key] = external;
      assert.equal(maintenanceOffers(app, paths, "1.0.0", program).remove, undefined); checks++;
      await assert.rejects(maintainAgentApp(app, "remove", host), /can't remove this copy of Codex/); checks++;
      delete process.env[key];
    }
    rmSync(program); symlinkSync(join(external, "codex"), program);
    assert.equal(maintenanceOffers(app, paths, "1.0.0", program).remove, undefined); checks++;
    await assert.rejects(maintainAgentApp(app, "remove", host), /can't remove this copy of Codex/); checks++;
    assert.ok([program, standalone, join(external, "codex")].every(existsSync)); checks++;
    rmSync(program); symlinkSync(join(release, "codex"), program);
    await assert.rejects(maintainAgentApp(app, "remove", { ...host, program: join(external, "codex") }), /can't remove this copy of Codex/); checks++;
    await assert.rejects(maintainAgentApp(app, "remove", { ...host, runningAgents: async () => 1 }), /Running agents must stop/); checks++;
    await assert.rejects(maintainAgentApp(app, "remove", { ...host, runningAgents: async () => undefined }), /can't confirm which agents/); checks++;
    assert.ok(existsSync(program) && existsSync(standalone)); checks++;
    assert.equal((await maintainAgentApp(app, "remove", host)).state, "missing"); checks++;
    assert.ok(!existsSync(standalone) && !existsSync(program)); checks++;
    for (const file of [join(store, "auth.json"), join(store, "config.toml"), join(external, "keep")]) assert.equal(readFileSync(file, "utf8"), "keep");
    checks++;
    // A redirected parent is never treated as another place to remove an installation.
    mkdirSync(join(external, "standalone"));
    const partial = { ...app, name: "fixture", install: { ...app.install, remove: { linux: { kind: "paths", paths: ["~/.local/bin/first", "~/redirected/standalone"] } as const } } };
    const first = join(bin, "first");
    writeFileSync(first, "first");
    symlinkSync(external, join(home, "redirected"));
    recordAgentAppInstall(paths, "fixture", "1.0.0");
    await assert.rejects(maintainAgentApp(partial, "remove", { ...host, program: first, fresh: async () => ({ state: "installed", version: "1.0.0" }) }), /could not confirm its current state/); checks++;
    assert.ok(!existsSync(first) && existsSync(join(external, "standalone")) && existsSync(agentAppReceiptFile(paths, "fixture"))); checks++;
  } finally {
    for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

async function signOutThroughBridge(): Promise<void> {
  const target = fixture("sign-out");
  await ready(target);
  try {
    assert.equal(last(await request(target, "agent-app-install")).ok, true);
    const program = join(target.env.HOME!, ".local", "bin", "claude");
    const logout = join(target.env.HOME!, ".logout-ran");
    writeFileSync(program, `#!/bin/sh
case "$1 $2" in
 '--version ') echo '2.0.0 (Claude Code)';;
 'auth logout') touch "$HOME/.logout-ran";;
 'auth status')
   if test -f "$HOME/.logout-ran"; then echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; fi
   echo '{"loggedIn":true,"authMethod":"claude.ai"}';;
 *) exit 99;;
esac
`, { mode: 0o700 });
    const signOut = (extra: Record<string, unknown>) => request(target, "agent-app-sign-out", "claude", extra, WINDOW).then(last);
    const before = await signOut({ check: true });
    assert.deepEqual([before.ok, before.result?.app?.state, before.result?.signOut, existsSync(logout)],
      [true, "signed-in", { remaining: ["your terminal sign-in"], running: [], inventoryUnknown: false }, false], `a look says what is there and signs nobody out: ${JSON.stringify(before)}`); checks++;
    // The service runs, but nothing on this computer says who installed it. The person must not be told to start it.
    const unit = join(target.paths.state, "service-unit.json");
    renameSync(unit, `${unit}.away`);
    const blocked = await signOut({ stop: [] });
    renameSync(`${unit}.away`, unit);
    assert.deepEqual([blocked.error?.native?.code, blocked.error?.message, existsSync(logout)],
      ["APP_FOREGROUND", "Cotal is running without an installed background service.", false], `the refusal names the service's real state: ${JSON.stringify(blocked)}`); checks++;
    const answer = await signOut({ stop: [] });
    assert.equal(answer.ok, true, JSON.stringify(answer));
    assert.equal(answer.result?.app?.state, "signed-out");
    assert.deepEqual(answer.result?.signOut, { remaining: [], running: [], inventoryUnknown: false }, "the bridge hands on what the sign-out found");
    assert.ok(existsSync(logout), "the maker logout ran through the bridge and service");
    checks += 4;
  } finally { await target.stop(); }
}

/** With a folder of its own for Claude Code, the row and the agents would mean two sign-ins. Nothing is signed out then, and the person reads why. */
async function signOutWithAnotherFolder(): Promise<void> {
  const target = fixture("sign-out-folder", { CLAUDE_CONFIG_DIR: join(root, "sign-out-folder", "claude-folder") });
  await ready(target);
  try {
    assert.equal(last(await request(target, "agent-app-install")).ok, true);
    const logout = join(target.env.HOME!, ".logout-ran");
    writeFileSync(join(target.env.HOME!, ".local", "bin", "claude"), `#!/bin/sh
case "$1 $2" in
 '--version ') echo '2.0.0 (Claude Code)';;
 'auth logout') touch "$HOME/.logout-ran";;
 'auth status') echo '{"loggedIn":true,"authMethod":"claude.ai"}';;
 *) exit 99;;
esac
`, { mode: 0o700 });
    for (const extra of [{ stop: [] }, { check: true }]) {
      const refused = last(await request(target, "agent-app-sign-out", "claude", extra, WINDOW));
      assert.deepEqual([refused.error?.code, refused.error?.message, existsSync(logout)], ["UNSUPPORTED",
        "Cotal can't sign out Claude Code here, because CLAUDE_CONFIG_DIR names another folder for its sign-in. Nothing was changed. Sign out with claude auth logout in a terminal that has the same setting.", false],
      `the reason reaches the window: ${JSON.stringify(refused)}`); checks++;
    }
  } finally { await target.stop(); }
}

/** A look at the sign-out ends with whoever asked for it, so what they start next doesn't wait for it. */
async function lookEndsWithItsRequest(): Promise<void> {
  const target = fixture("sign-out-look");
  await ready(target);
  try {
    assert.equal(last(await request(target, "agent-app-install")).ok, true);
    const file = join(target.env.HOME!, ".status-calls"), calls = () => existsSync(file) ? readFileSync(file, "utf8").length : 0;
    writeFileSync(join(target.env.HOME!, ".local", "bin", "claude"), `#!/bin/sh
case "$1 $2" in
 '--version ') echo '2.0.0 (Claude Code)';;
 'auth status') printf x >> "$HOME/.status-calls"; sleep 1; echo '{"loggedIn":false,"authMethod":"none"}'; exit 1;;
 *) exit 99;;
esac
`, { mode: 0o700 });
    const hello = await queryDaemon({ paths: target.paths, timeoutMs: 5_000 });
    assert.ok(hello.ok);
    const look = () => {
      const socket = connect(target.paths.socket);
      let answer = "";
      socket.setEncoding("utf8").on("data", chunk => { answer += chunk; });
      socket.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id: "look", op: "agent-app-sign-out", appVersion: hello.result.version, name: "claude", check: true })}\n`);
      return { socket, answered: () => answer.includes('"signOut"') };
    };
    const left = look();
    await until(() => calls() === 1, "the look to ask Claude Code");
    left.socket.destroy();
    await delay(5_000);
    assert.equal(calls(), 1, "nothing more is asked once nobody waits for the answer"); checks++;
    // The control: with somebody waiting, the same look asks again for the row.
    const waited = look();
    await until(waited.answered, "the look to answer");
    waited.socket.destroy();
    assert.ok(calls() >= 3, `a look that is waited for goes on after the first question: ${calls()}`); checks++;
  } finally { await target.stop(); }
}

async function installedLifecycle(): Promise<void> {
  const target = fixture("lifecycle"); await ready(target);
  try {
    const install = await request(target, "agent-app-install");
    assert.equal(last(install).ok, true, "install succeeds through the real service");
    const receipt = JSON.parse(readFileSync(agentAppReceiptFile(target.paths, "claude"), "utf8"));
    assert.deepEqual(Object.keys(receipt).sort(), ["app", "installedAt", "method", "v", "version"], "install receipt contains no command, URL, output or credential"); checks++;
    assert.equal(receipt.version, "1.0.0", "install receipt records the freshly verified version"); checks++;
    // The stand-in curl serves this file as it is, so its digest is the digest of what the shell got.
    const served = sha256(join(target.dir, "installers", "claude.ai")), written = scriptRecord(target, "claude");
    assert.deepEqual({ ...written, recordedAt: typeof written?.recordedAt }, { v: 1, app: "claude", script: "https://claude.ai/install.sh", scriptSha256: served,
      programSha256: sha256(join(target.env.HOME!, ".local", "bin", "claude")), version: "1.0.0", recordedAt: "string", mode: 0o600 }, "the record beside the receipt names the script that ran and the program it left"); checks++;
    assert.doesNotMatch(JSON.stringify(install), new RegExp(served), "no answer names the digest"); checks++;
  const listed = last(await request(target, "agent-apps", "claude", { name: undefined }));
    const rows = (listed.result as { apps?: { name: string; update?: boolean; remove?: boolean }[] } | undefined)?.apps;
    const claude = rows?.find(row => row.name === "claude");
    assert.ok(claude?.update && claude.remove, "the installed copy with a matching receipt offers both actions"); checks++;
    const update = await request(target, "agent-app-update");
    assert.equal(last(update).result?.app?.version, "2.0.0", "declared update returns the fresh changed version"); checks++;
    assert.equal(JSON.parse(readFileSync(agentAppReceiptFile(target.paths, "claude"), "utf8")).version, "2.0.0", "verified update advances Cotal's removal receipt"); checks++;
    assert.deepEqual(scriptRecord(target, "claude"), written, "an update by the app itself runs no script, so the record stays as it was"); checks++;
    // Somebody keeps Claude Code's own settings in the folder around its versions.
    const around = join(target.env.HOME!, ".local", "share", "claude"), kept = [".credentials.json", "settings.json"].map(name => join(around, name));
    for (const file of kept) writeFileSync(file, "keep");
    const remove = await request(target, "agent-app-remove");
    assert.equal(last(remove).result?.app?.state, "missing", "receipt-backed removal returns a fresh missing state"); checks++;
    assert.equal(existsSync(join(around, "versions")), false, "receipt-backed removal deletes the second declared path"); checks++;
    assert.deepEqual(kept.map(file => readFileSync(file, "utf8")), ["keep", "keep"], "what lies beside the versions stays"); checks++;
    assert.equal(existsSync(agentAppReceiptFile(target.paths, "claude")), false, "verified removal deletes its install receipt"); checks++;
    assert.equal(scriptRecord(target, "claude"), undefined, "and the record of its script"); checks++;
  } finally { await target.stop(); }
}

/** OpenCode, whose own uninstall leaves the program, and removals that another copy outlives. */
async function openCodeRemoval(): Promise<void> {
  const target = fixture("opencode"); await ready(target);
  const home = (...parts: string[]) => join(target.env.HOME!, ...parts);
  try {
    // Nothing can be written where the record belongs.
    const record = scriptRecordFile(target.paths, "opencode");
    mkdirSync(join(record, "in the way"), { recursive: true, mode: 0o700 });
    assert.deepEqual([last(await request(target, "agent-app-install", "opencode")).ok, existsSync(agentAppReceiptFile(target.paths, "opencode"))], [true, true], "OpenCode installs through the real service, also without a record of its script"); checks++;
    const removed = last(await request(target, "agent-app-remove", "opencode"));
    assert.deepEqual([removed.ok, removed.result?.app?.state, removed.result?.otherCopy], [true, "missing", undefined], `removing OpenCode says that it is gone: ${JSON.stringify(removed)}`); checks++;
    assert.deepEqual([home(".opencode", "bin", "opencode"), home(".opencode", "bin", "opencode2"), home(".cache", "opencode"), home(".opencode", "agents", "mine.md")].map(existsSync), [false, false, false, true],
      "removing OpenCode deletes its program and its cache and keeps the person's own agents"); checks++;
    rmdirSync(join(record, "in the way")); rmdirSync(record);
    await request(target, "agent-app-install", "opencode");
    assert.equal(scriptRecord(target, "opencode")?.version, "2.6.7"); checks++;
    // As an install from before Cotal wrote this down.
    rmSync(record);
    // Another copy of the same version, ahead of Cotal's own on the PATH.
    const other = home(".local", "bin", "opencode"), receipt = agentAppReceiptFile(target.paths, "opencode"), program = readFileSync(home(".opencode", "bin", "opencode"), "utf8");
    mkdirSync(home(".local", "bin"), { recursive: true });
    writeFileSync(other, program, { mode: 0o700 });
    const row = async () => (last(await request(target, "agent-apps", "opencode", { name: undefined })).result as { apps?: { name: string; version?: string; remove?: boolean }[] } | undefined)?.apps?.find(({ name }) => name === "opencode");
    assert.equal((await row())?.remove, true, "Remove is offered while Cotal's own copy is there"); checks++;
    chmodSync(home(".cache"), 0o500);
    const stuck = last(await request(target, "agent-app-remove", "opencode"));
    chmodSync(home(".cache"), 0o700);
    assert.deepEqual([stuck.ok, stuck.error?.code, existsSync(home(".cache", "opencode")), existsSync(receipt)], [false, "OPERATION_UNKNOWN", true, true],
      `a removal that leaves one of Cotal's own files isn't confirmed and keeps its record: ${JSON.stringify(stuck)}`); checks++;
    const done = last(await request(target, "agent-app-remove", "opencode"));
    assert.deepEqual([done.ok, done.result?.app?.version, done.result?.app?.remove, done.result?.otherCopy], [true, "2.6.7", undefined, true],
      `a removal that another copy outlives is done and says that there is another copy: ${JSON.stringify(done)}`); checks++;
    assert.deepEqual([home(".opencode", "bin", "opencode"), home(".opencode", "bin", "opencode2"), home(".cache", "opencode"), receipt].map(existsSync), [false, false, false, false],
      "Cotal's own copy and the record of its install are gone"); checks++;
    const left = await row();
    assert.deepEqual([left?.version, left?.remove, readFileSync(other, "utf8")], ["2.6.7", undefined, program], `the other copy is untouched, and no removal is offered for it: ${JSON.stringify(left)}`); checks++;
    // Another copy that says its version only while Cotal's own is there.
    rmSync(other);
    assert.equal(last(await request(target, "agent-app-install", "opencode")).ok, true); checks++;
    writeFileSync(other, "#!/bin/sh\n[ -e \"$HOME/.opencode/bin/opencode\" ] && echo 'opencode v2.6.7'\n", { mode: 0o700 });
    const silent = last(await request(target, "agent-app-remove", "opencode"));
    assert.deepEqual([silent.ok, silent.result?.app?.version, silent.result?.otherCopy, existsSync(receipt)], [true, undefined, true, false],
      `another copy that names no version doesn't hold the removal up: ${JSON.stringify(silent)}`); checks++;
  } finally { await target.stop(); }
}

/** pi and Jcode: only what their installers wrote goes, and only where PATH finds that copy. */
async function piAndJcode(): Promise<void> {
  const target = fixture("pi-and-jcode");
  const home = (...parts: string[]) => join(target.env.HOME!, ...parts), text = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : undefined;
  // pi's installer needs Node and npm on PATH.
  symlinkSync(node, join(target.dir, "native", "node")); writeFileSync(join(target.dir, "native", "npm"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
  await ready(target);
  const row = async (name: string) => (last(await request(target, "agent-apps", name, { name: undefined })).result as { apps?: { name: string; version?: string; update?: boolean; remove?: boolean }[] } | undefined)?.apps?.find(item => item.name === name);
  try {
    for (const { name, gone, kept } of [
      { name: "pi", gone: [home(".pi", "agent", "bin", "pi"), home(".pi", "agent", "install")], kept: ["auth.json", "settings.json", "bin/fd"].map(file => home(".pi", "agent", file)) },
      { name: "jcode", gone: [home(".local", "bin", "jcode"), home(".jcode", "builds")], kept: [home(".jcode", "config.toml")] },
    ]) {
      const installed = last(await request(target, "agent-app-install", name)), offered = await row(name);
      assert.deepEqual([installed.ok, offered?.version, offered?.update, offered?.remove], [true, "1.0.0", true, true], `${name}: an installed copy offers both: ${JSON.stringify([installed, offered])}`); checks++;
      const script = join(target.dir, "installers", name === "pi" ? "pi.dev" : "jcode.sh"), first = sha256(script);
      assert.equal(scriptRecord(target, name)?.scriptSha256, first, `${name}: the install's script is written down`); checks++;
      writeFileSync(script, `${readFileSync(script, "utf8")}# A later version of the script.\n`);
      const updated = last(await request(target, "agent-app-update", name)), version = name === "pi" ? "1.1.0" : "1.0.0";
      // pi updates itself. Jcode's update runs its maker's script again.
      assert.equal(scriptRecord(target, name)?.scriptSha256, name === "pi" ? first : sha256(script), `${name}: the record names the script that ran last`); checks++;
      assert.deepEqual([updated.ok, updated.result?.app?.version, updated.result?.app?.remove], [true, version, true], `${name}: an update through Cotal keeps Remove: ${JSON.stringify(updated)}`); checks++;
      // Somebody's own copy of the same version comes first on PATH.
      const command = gone[0]!, own = join(target.dir, "native", name);
      copyFileSync(realpathSync(command), own);
      assert.deepEqual([(await row(name))?.version, (await row(name))?.remove], [version, undefined], `${name}: no Remove for a copy that Cotal didn't install`); checks++;
      const refused = last(await request(target, "agent-app-remove", name));
      assert.deepEqual([refused.error?.code, [own, ...gone, ...kept].every(existsSync)], ["UNSUPPORTED", true], `${name}: and nothing is removed: ${JSON.stringify(refused)}`); checks++;
      rmSync(own);
      const removed = last(await request(target, "agent-app-remove", name));
      assert.deepEqual([removed.ok, removed.result?.app?.state, gone.filter(existsSync), kept.map(text), existsSync(agentAppReceiptFile(target.paths, name))], [true, "missing", [], kept.map(() => "keep"), false],
        `${name}: its program and versions go, the person's files stay: ${JSON.stringify(removed)}`); checks++;
    }
  } finally { await target.stop(); }
}

/** The list on disk is still the one 0.244.0 wrote: it names the whole folder around the versions. */
async function olderListOnDisk(): Promise<void> {
  const target = fixture("older-list"); await ready(target);
  try {
    const folder = join(target.env.XDG_CONFIG_HOME!, "cotal", "extensions"), wide = { kind: "paths", paths: ["~/.local/bin/claude", "~/.local/share/claude"] };
    const installer = { script: "https://claude.ai/install.sh", shell: "bash", binDir: "~/.local/bin" }, update = { kind: "command", argv: ["claude", "update"] };
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, "extensions.json"), JSON.stringify({ extensions: [{ pkg: "@cotal-ai/connector-claude-code", version: "0.244.0", source: "seeded", commands: [], provides: [{ kind: "connector", name: "claude" }],
      connectors: [{ name: "claude", requires: ["claude"], eventPlane: true, install: { title: "Claude Code", maker: "Anthropic", installers: { linux: installer, darwin: installer },
        signIn: { status: ["claude", "auth", "status"], login: ["claude", "auth", "login"] }, update: { linux: update, darwin: update }, remove: { linux: wide, darwin: wide } } }] }] }), { mode: 0o600 });
    const row = async () => (last(await request(target, "agent-apps", "claude", { name: undefined })).result as { apps?: { name: string; version?: string; remove?: boolean }[] } | undefined)?.apps?.find(({ name }) => name === "claude");
    assert.equal(last(await request(target, "agent-app-install")).ok, true);
    assert.deepEqual([(await row())?.version, (await row())?.remove], ["1.0.0", true], "Remove is offered while the older list is on disk"); checks++;
    const around = join(target.env.HOME!, ".local", "share", "claude"), launcher = join(target.env.HOME!, ".local", "bin", "claude"), installedTarget = readlinkSync(launcher);
    const kept = [".credentials.json", "settings.json"].map(name => join(around, name)), direct = join(around, "claude");
    for (const file of kept) writeFileSync(file, "keep");
    // A command straight in the folder around the versions belongs to somebody's own setup.
    copyFileSync(installedTarget, direct); rmSync(launcher); symlinkSync(direct, launcher);
    assert.deepEqual([(await row())?.version, (await row())?.remove], ["1.0.0", undefined], "a link beside the versions offers no Remove"); checks++;
    assert.equal(last(await request(target, "agent-app-remove")).error?.code, "UNSUPPORTED"); checks++;
    assert.ok([launcher, direct, installedTarget, ...kept].every(existsSync), "and nothing is deleted"); checks++;
    rmSync(launcher); rmSync(direct); symlinkSync(installedTarget, launcher);
    const removed = last(await request(target, "agent-app-remove"));
    assert.equal(removed.result?.app?.state, "missing", JSON.stringify(removed)); checks++;
    assert.deepEqual([existsSync(join(around, "versions")), existsSync(launcher), ...kept.map(file => readFileSync(file, "utf8"))], [false, false, "keep", "keep"], "only the versions and the command go"); checks++;
  } finally { await target.stop(); }
}

async function removalRefusals(): Promise<void> {
  const target = fixture("refusals"); await ready(target);
  try {
    mkdirSync(join(target.env.HOME!, ".local", "bin"), { recursive: true }); writeFileSync(join(target.env.HOME!, ".local", "bin", "claude"), "keep\n");
    const noReceipt = await request(target, "agent-app-remove");
    assert.equal(last(noReceipt).error?.code, "UNSUPPORTED", "remove without Cotal's receipt is refused"); checks++;
    assert.equal(readFileSync(join(target.env.HOME!, ".local", "bin", "claude"), "utf8"), "keep\n", "remove without a receipt leaves the app intact"); checks++;
    const unsupported = await request(target, "agent-app-remove", "hermes");
    assert.equal(last(unsupported).error?.code, "UNSUPPORTED", "an app with no remove declaration is refused as unsupported"); checks++;
    assert.match(last(unsupported).error?.message ?? "", /no declared remove/, "an app with no remove declaration answers unsupported for that reason"); checks++;
    await request(target, "agent-app-install");
    const version = join(target.env.HOME!, ".claude-version");
    writeFileSync(version, "9.0.0 (Claude Code)\n");
    const replaced = last(await request(target, "agent-app-remove"));
    assert.equal(replaced.error?.code, "CONFLICT", "a different installed version is not removed with an older receipt"); checks++;
    assert.ok(existsSync(join(target.env.HOME!, ".local", "bin", "claude")) && existsSync(agentAppReceiptFile(target.paths, "claude"))); checks++;
    writeFileSync(version, "1.0.0 (Claude Code)\n");
    const launcher = join(target.env.HOME!, ".local", "bin", "claude"), unrelated = join(target.dir, "unrelated-claude");
    copyFileSync(launcher, unrelated);
    const installedTarget = readlinkSync(launcher);
    rmSync(launcher); symlinkSync(unrelated, launcher);
    const list = last(await request(target, "agent-apps", "claude", { name: undefined }));
    const rows = (list.result as { apps?: { name: string; version?: string; remove?: boolean }[] } | undefined)?.apps;
    const claude = rows?.find(row => row.name === "claude");
    assert.deepEqual([claude?.version, claude?.remove], ["1.0.0", undefined], "the same version reached through a redirected launcher offers no Remove"); checks++;
    assert.equal(last(await request(target, "agent-app-remove")).error?.code, "UNSUPPORTED"); checks++;
    assert.ok([launcher, unrelated, installedTarget].every(existsSync)); checks++;
    rmSync(launcher); symlinkSync(installedTarget, launcher);
    const callsBefore = readFileSync(target.env.CURL_CALLS!, "utf8");
    const marker = join(target.dir, "caller-command-ran");
    const injected = await request(target, "agent-app-update", "claude", { argv: ["sh", "-c", `touch ${marker}`] });
    assert.equal(last(injected).error?.code, "BAD_REQUEST", "the closed request parser refuses caller-supplied update commands with its parse code"); checks++;
    assert.equal(last(injected).error?.message, "The app request was incomplete, oversized or unsupported.", "the caller-supplied command gets the fixed parse-refusal message"); checks++;
    assert.equal(readFileSync(target.env.CURL_CALLS!, "utf8"), callsBefore, "the rejected caller command starts no additional declared installer"); checks++;
    assert.equal(existsSync(marker), false, "the rejected caller command creates no marker"); checks++;
  } finally { await target.stop(); }
}

/** Claude Code that comes with the Claude desktop app belongs to that app, so Cotal neither updates nor removes it. What Cotal
 *  installed is updated and removed as if that copy weren't there. */
async function claudeDesktopApp(): Promise<void> {
  const target = fixture("claude-desktop-app"); await ready(target);
  try {
    const folder = join(target.env.XDG_CONFIG_HOME!, "Claude", "claude-code", "2.1.340", "0123456789ab"), touched = join(target.dir, "copy-updated");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, ".verified"), "");
    writeFileSync(join(folder, "claude"), `#!/bin/sh\ncase "$1" in\n  --version) echo "2.1.340 (Claude Code)";;\n  update) touch "${touched}";;\n  auth) echo '{"loggedIn":false,"authMethod":"none"}'; exit 1;;\nesac\n`, { mode: 0o700 });
    const receipt = agentAppReceiptFile(target.paths, "claude"), command = join(target.env.HOME!, ".local", "bin", "claude");
    const recorded = () => existsSync(receipt) ? (JSON.parse(readFileSync(receipt, "utf8")) as { version: string }).version : undefined;
    const update = last(await request(target, "agent-app-update"));
    assert.deepEqual([update.error?.code, existsSync(touched)], ["DEPENDENCY_UNAVAILABLE", false], `an update of the desktop app's copy is refused, and runs nothing: ${JSON.stringify(update)}`); checks++;
    const installed = last(await request(target, "agent-app-install"));
    assert.deepEqual([installed.result?.app?.version, recorded()], ["1.0.0", "1.0.0"], "an installed copy comes first"); checks++;
    // An update that ends well and leaves no command behind. The version of the desktop app's copy must not pass for the result.
    const kept = readFileSync(command, "utf8"), leavesNone = kept.replace(/^(\s*)update\) .*$/m, '$1update) rm "$HOME/.local/bin/claude";;');
    const installedTarget = readlinkSync(command);
    assert.notEqual(leavesNone, kept);
    writeFileSync(command, leavesNone, { mode: 0o700 });
    const lost = last(await request(target, "agent-app-update"));
    assert.deepEqual([lost.error?.code, existsSync(command), recorded()], ["OPERATION_UNKNOWN", false, "1.0.0"], `an update that left no command is not confirmed by the copy, and the receipt stays: ${JSON.stringify(lost)}`); checks++;
    writeFileSync(installedTarget, kept, { mode: 0o700 });
    symlinkSync(installedTarget, command);
    const removed = last(await request(target, "agent-app-remove"));
    assert.deepEqual([removed.ok, removed.result?.app?.state, recorded(), existsSync(join(folder, "claude")), existsSync(touched)], [true, "missing", undefined, true, false],
      `removing the installed copy says so and leaves the desktop app's alone: ${JSON.stringify(removed)}`); checks++;
    // A link that a person put on PATH. Agents run what it leads to, so the receipt is there to show that it gives no right to change that.
    symlinkSync(join(folder, "claude"), command);
    recordAgentAppInstall(target.paths, "claude", "2.1.340");
    for (const op of ["agent-app-update", "agent-app-remove"]) {
      const refused = last(await request(target, op));
      assert.deepEqual([refused.error?.code, refused.error?.message, existsSync(touched), readlinkSync(command), existsSync(join(folder, "claude")), recorded()],
        ["UNSUPPORTED", "This copy of Claude Code belongs to the Claude desktop app, which updates it itself. Cotal doesn't change it.", false, join(folder, "claude"), true, "2.1.340"],
        `${op} doesn't reach the desktop app's copy through a link: ${JSON.stringify(refused)}`); checks++;
    }
    // The control: a link to a copy elsewhere is followed as before.
    const elsewhere = join(target.dir, "elsewhere"), elsewhereTouched = join(target.dir, "elsewhere-updated");
    writeFileSync(elsewhere, readFileSync(join(folder, "claude"), "utf8").replace(touched, elsewhereTouched), { mode: 0o700 });
    rmSync(command); symlinkSync(elsewhere, command);
    const followed = last(await request(target, "agent-app-update"));
    assert.deepEqual([followed.ok, existsSync(elsewhereTouched), existsSync(touched)], [true, true, false], `an update through a link to another copy runs there: ${JSON.stringify(followed)}`); checks++;
    // The app's own folder can't be read: it is a link to itself, which stops everybody, root included. What the command leads to may be the app's.
    const store = join(target.env.XDG_CONFIG_HOME!, "Claude", "claude-code"), moved = join(target.dir, "moved"), linked = join(moved, "2.1.340", "0123456789ab", "claude"), before = recorded();
    renameSync(store, moved); symlinkSync(store, store);
    rmSync(command); symlinkSync(linked, command);
    for (const op of ["agent-app-update", "agent-app-remove"]) {
      const refused = last(await request(target, op));
      assert.deepEqual([refused.error?.code, refused.error?.message, existsSync(touched), readlinkSync(command), existsSync(linked), recorded()],
        ["DEPENDENCY_UNAVAILABLE", "Cotal can't tell whether this copy of Claude Code belongs to the Claude desktop app, because a folder can't be read. Nothing was changed.", false, linked, true, before],
        `${op} changes nothing while Cotal can't tell whose copy it is: ${JSON.stringify(refused)}`); checks++;
    }
    // The control: the same link, once the folder is gone.
    rmSync(store);
    const known = last(await request(target, "agent-app-update"));
    assert.deepEqual([known.ok, existsSync(touched)], [true, true], `with nothing of the app there, the link is followed: ${JSON.stringify(known)}`); checks++;
  } finally { await target.stop(); }
}

function runningAgentGuard(): void {
  assert.equal(runningAgentCount([{ state: "read", agents: [{ state: "running", application: "claude" }] }], "claude"), 1,
    "a running Claude seat is counted before declared removal"); checks++;
  assert.equal(runningAgentCount([{ state: "unreadable" }], "claude"), undefined,
    "an unreadable Manager inventory cannot authorize declared removal"); checks++;
}

async function unreadableAfterStart(): Promise<void> {
  const target = fixture("unknown"); await ready(target);
  try {
    await request(target, "agent-app-install");
    writeFileSync(join(target.env.HOME!, ".local", "bin", "claude"), `#!/bin/sh
case "$1" in
 --version) cat "$HOME/.claude-version";;
 update) printf 'unreadable\\n' > "$HOME/.claude-version";;
 auth) [ "$2" = status ] && { echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; };;
esac
`, { mode: 0o700 });
    const result = await request(target, "agent-app-update");
    assert.equal(last(result).error?.code, "OPERATION_UNKNOWN", "an update that makes the resulting version unreadable is not success"); checks++;
    assert.notEqual(last(result).error?.code, "OPERATION_FAILED", "the window-facing error code identifies the unreadable post-update state as unknown, not plain failed"); checks++;
  } finally { await target.stop(); }
}

/** One request whose input stays open, as the app holds it. */
function open(target: ReturnType<typeof fixture>, op: string) {
  const child = spawn(node, [cli, "daemon", "desktop"], { cwd: target.dir, env: smokeTelemetryEnv(target.env), stdio: ["pipe", "pipe", "ignore"] });
  let out = "";
  child.stdout.on("data", chunk => { out += chunk; });
  child.stdin.on("error", () => {});
  const ended = new Promise<Frame>(resolve => child.once("close", () => resolve(out.trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Frame).at(-1) ?? {})));
  child.stdin.write(`${JSON.stringify({ op, name: "claude" })}\n`);
  return { ended, stop: () => { child.stdin.write('{"cancel":true}\n'); }, quitApp: () => { child.kill("SIGKILL"); } };
}

/** An update the service runs, held until `release`. */
async function heldUpdate(target: ReturnType<typeof fixture>, version: string) {
  const file = (name: string) => join(target.env.HOME!, name);
  for (const name of [".update-pid", ".release-update"]) rmSync(file(name), { force: true });
  writeFileSync(file(".next-version"), version);
  const update = open(target, "agent-app-update");
  await until(() => existsSync(file(".update-pid")) && readFileSync(file(".update-pid"), "utf8").trim() !== "", "the update to start");
  const pid = Number(readFileSync(file(".update-pid"), "utf8"));
  return {
    ...update, running: () => { try { process.kill(pid, 0); return true; } catch { return false; } },
    release: () => writeFileSync(file(".release-update"), ""),
  };
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (const deadline = Date.now() + 30_000; !done(); await delay(50)) if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
}

/** The person stops an update that the service runs: the answer is what became of the update. */
async function stoppedUpdate(): Promise<void> {
  const target = fixture("stop"); await ready(target);
  const installed = () => (JSON.parse(readFileSync(agentAppReceiptFile(target.paths, "claude"), "utf8")) as { version: string }).version;
  try {
    await request(target, "agent-app-install");
    writeFileSync(join(target.env.HOME!, ".local", "bin", "claude"), `#!/bin/sh
case "$1" in
 --version) cat "$HOME/.claude-version";;
 update) echo "$$" > "$HOME/.update-pid"; while [ ! -e "$HOME/.release-update" ]; do sleep 0.1; done; printf '%s (Claude Code)\\n' "$(cat "$HOME/.next-version")" > "$HOME/.claude-version";;
 auth) [ "$2" = status ] && { echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; };;
esac
`, { mode: 0o700 });

    const first = await heldUpdate(target, "2.0.0");
    const during = async (extra: Record<string, unknown>) => last(await request(target, "agent-app-sign-out", "claude", extra, WINDOW));
    const looked = await during({ check: true }), change = await during({ stop: [] });
    assert.deepEqual([looked.ok, looked.result?.signOut, change.error?.message], [true, { remaining: [], running: [], inventoryUnknown: false }, "Wait for the current change to finish, then try again."],
      `during an update a look is answered and a sign-out waits: ${JSON.stringify([looked, change])}`); checks++;
    // The service manager is slow to answer from here on, as it is on Windows. A stop goes to the process that was checked before the update.
    writeFileSync(join(target.env.HOME!, ".slow-service-manager"), "");
    const wasRunning = first.running(), asked = Date.now();
    first.stop();
    const stopped = await first.ended;
    rmSync(join(target.env.HOME!, ".slow-service-manager"));
    console.log(`  COUNT stop_update ms=${Date.now() - asked} code=${stopped.error?.code}:${stopped.error?.native?.code}`);
    assert.deepEqual([stopped.error?.code, stopped.error?.native?.code, stopped.error?.message], ["USAGE_INVALID", "CANCELLED", "You stopped the update of Claude Code."], "a stopped update says so"); checks++;
    assert.ok(wasRunning && !first.running(), "the update the service ran has ended by then"); checks++;
    assert.equal(installed(), "1.0.0", "the version Cotal recorded stays"); checks++;

    const second = await heldUpdate(target, "2.0.0");
    second.quitApp();
    await second.ended; await delay(500);
    assert.ok(second.running(), "an update goes on when the app that asked for it goes away"); checks++;
    second.release();
    await until(() => installed() === "2.0.0", "that update to finish");

    const third = await heldUpdate(target, "3.0.0");
    target.service.kill("SIGSTOP");
    let unheard: Frame, waited: number, untouched: boolean;
    try {
      const from = Date.now();
      third.stop();
      unheard = await third.ended; waited = Date.now() - from; untouched = third.running();
    } finally { target.service.kill("SIGCONT"); }
    console.log(`  COUNT stop_update_unheard ms=${waited} code=${unheard.error?.code}`);
    assert.ok(untouched && waited < 10_000, "the service did not hear the stop, and the answer came within the app's ten seconds"); checks++;
    assert.equal(unheard.error?.code, "OPERATION_UNKNOWN", "an update whose end nobody saw is not called stopped"); checks++;
    // The stop was sent all the same, so the service acts on it as soon as it runs again.
    await until(() => !third.running(), "the late stop to end the update"); checks++;
    await delay(500);
    assert.equal(installed(), "2.0.0", "an update that a late stop ended records no new version"); checks++;
  } finally { await target.stop(); }
}

/** The person stops a removal or an update while Cotal still reads the app before it. Nothing is changed after that. */
async function stoppedBeforeItBegan(): Promise<void> {
  const target = fixture("stop-early"); await ready(target);
  const file = (...name: string[]) => join(target.env.HOME!, ...name);
  const program = file(".local", "bin", "claude"), data = file(".local", "share", "claude", "owned"), receipt = agentAppReceiptFile(target.paths, "claude");
  try {
    await request(target, "agent-app-install");
    writeFileSync(program, `#!/bin/sh
case "$1" in
 --version) if [ -e "$HOME/.hold-version" ]; then touch "$HOME/.version-held"; while [ ! -e "$HOME/.release-version" ]; do sleep 0.1; done; fi; cat "$HOME/.claude-version";;
 update) touch "$HOME/.update-started"; printf '2.0.0 (Claude Code)\\n' > "$HOME/.claude-version";;
 auth) [ "$2" = status ] && { echo '{"loggedIn":false,"authMethod":"none"}'; exit 1; };;
esac
`, { mode: 0o700 });
    const seen: { op: string; answered: boolean; answer: Frame; state: Record<"app" | "receipt" | "started", boolean> }[] = [];
    for (const op of ["agent-app-update", "agent-app-remove"]) {
      const recorded = readFileSync(receipt, "utf8");
      for (const name of [".version-held", ".release-version", ".update-started"]) rmSync(file(name), { force: true });
      writeFileSync(file(".hold-version"), "");
      const change = open(target, op);
      await until(() => existsSync(file(".version-held")), `${op} to read the version`);
      const asked = Date.now();
      change.stop();
      const answered = await Promise.race([change.ended.then(() => true), delay(3_000, false)]), waited = Date.now() - asked;
      writeFileSync(file(".release-version"), "");
      const answer = await change.ended;
      await delay(1_000);
      const state = { app: existsSync(program) && existsSync(data), receipt: existsSync(receipt) && readFileSync(receipt, "utf8") === recorded, started: existsSync(file(".update-started")) };
      console.log(`  COUNT stop_before_${op.slice(10)} ms=${waited} during_read=${Number(answered)} code=${answer.error?.code}:${answer.error?.native?.code} app=${Number(state.app)} receipt=${Number(state.receipt)} started=${Number(state.started)}`);
      seen.push({ op, answered, answer, state });
    }
    for (const { op, answered, answer, state } of seen) {
      assert.deepEqual(state, { app: true, receipt: true, started: false }, `${op} that was stopped before it began changes nothing`); checks++;
      assert.deepEqual([answer.error?.code, answer.error?.native?.code], ["USAGE_INVALID", "CANCELLED"], `${op} that was stopped before it began says so`); checks++;
      assert.ok(answered, `${op} is stopped without waiting for the app to say its version`); checks++;
    }
    // Agents can go on without the service, so nothing is removed while it can't say which ones do.
    const recorded = readFileSync(receipt, "utf8");
    await target.stop();
    const silent = last(await request(target, "agent-app-remove"));
    assert.deepEqual([silent.error?.code, silent.error?.message], ["LIFECYCLE_BLOCKED", "This copy of Cotal can't verify the background service."], `nobody is told to start a service that runs and doesn't answer: ${JSON.stringify(silent)}`); checks++;
    writeFileSync(file(".service-stopped"), "");
    const alone = last(await request(target, "agent-app-remove"));
    assert.deepEqual([alone.error?.code, alone.error?.message], ["LIFECYCLE_BLOCKED", "Start the background service so Cotal can check the affected agents."], JSON.stringify(alone)); checks++;
    assert.deepEqual([existsSync(program), existsSync(data), readFileSync(receipt, "utf8")], [true, true, recorded], "a removal without the service changes nothing"); checks++;
  } finally {
    writeFileSync(file(".release-version"), "");
    if (target.service.exitCode === null && target.service.signalCode === null) await target.stop();
  }
}

try {
  await installedLifecycle();
  await openCodeRemoval();
  await piAndJcode();
  await signOutThroughBridge();
  await signOutWithAnotherFolder();
  await lookEndsWithItsRequest();
  await codexStandaloneRemoval();
  await olderListOnDisk();
  await removalRefusals();
  await claudeDesktopApp();
  runningAgentGuard();
  await unreadableAfterStart();
  await stoppedUpdate();
  await stoppedBeforeItBegan();
  console.log(`daemon-desktop-agent-app-maintenance: ${checks} reason-named checks passed`);
} finally { rmSync(root, { recursive: true, force: true }); }
