/** Update and removal of agent apps, through the maintenance module the service calls: Claude Code's
 *  native layout, its release channel, the update it offers and runs, and the removal it offers
 *  only for the build Cotal installed. Fixture builds stand in for Claude Code and a fixture feed
 *  for its release service, so no real installer, download or account is used. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { probeMaintenance, recordInstalled, runMaintenance, type MaintenanceApp, type MaintenanceContext } from "../daemon/agent-app-maintenance/index.js";
import { groupIsPrivate } from "../daemon/agent-app-maintenance/artifact.js";
import { codexCells } from "./agent-app-maintenance-codex.js";

if (process.platform !== "linux" && process.platform !== "darwin") skipSuite("daemon-desktop-agent-app-maintenance: the native Claude Code layout is macOS and Linux only");
if (existsSync(process.platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code")) skipSuite("daemon-desktop-agent-app-maintenance: this host has a managed Claude Code policy, which decides the channel");
delete process.env.CLAUDE_CONFIG_DIR;

const root = mkdtempSync(join(realpathSync(tmpdir()), "agent-app-maintenance-"));
const sentinel = "private_vendor_fixture_value_maintenance";
let checks = 0;
const check = (ok: unknown, what: string) => { assert.ok(ok, what); checks++; };

const claude: MaintenanceApp = {
  name: "claude", pkg: "@cotal-ai/connector-claude-code", requires: ["claude"], official: true,
  install: {
    title: "Claude Code", maker: "Anthropic",
    installers: {
      darwin: { script: "https://claude.ai/install.sh", shell: "bash", binDir: "~/.local/bin" },
      linux: { script: "https://claude.ai/install.sh", shell: "bash", binDir: "~/.local/bin" },
    },
    signIn: { status: ["claude", "auth", "status"], login: ["claude", "auth", "login"] },
    maintenance: { update: ["claude", "update"], signOut: ["claude", "auth", "logout"] },
  },
};

/** A fixture build. `update` installs the version in ~/.fixture/next the way the maker's does: a new
 *  file beside the old one, then the launcher link moved in one rename. */
function build(version: string): string {
  return `#!/bin/sh
V=${version}
case "$1" in
  --version) echo "$V (Claude Code)"; echo "${sentinel}_version" >&2;;
  update)
    echo update >> "$HOME/.fixture/calls"
    echo "${sentinel}_stdout"; echo "${sentinel}_stderr" >&2
    mode=$(cat "$HOME/.fixture/mode" 2>/dev/null || echo ok)
    [ "$mode" = fail ] && exit 3
    [ "$mode" = noop ] && exit 0
    next=$(cat "$HOME/.fixture/next")
    d="$HOME/.local/share/claude/versions"
    sed "s/^V=.*/V=$next/" "$0" > "$d/.$next.tmp" && chmod 755 "$d/.$next.tmp" && mv "$d/.$next.tmp" "$d/$next"
    ln -s "$d/$next" "$HOME/.local/bin/.claude.new" && mv -f "$HOME/.local/bin/.claude.new" "$HOME/.local/bin/claude";;
  agent) while :; do echo "$V $$" > "$2.tmp" && mv "$2.tmp" "$2"; sleep 0.1; done;;
  *) exit 2;;
esac
`;
}

interface Account { home: string; state: string; path: string; feed: Map<string, string | undefined>; fetched: string[]; agents?: number | undefined }

function account(name: string, version?: string): Account {
  const home = join(root, name, "home");
  const state = join(root, name, "state");
  for (const dir of [home, state, join(home, ".fixture"), join(home, ".local", "bin")]) mkdirSync(dir, { recursive: true, mode: 0o755 });
  chmodSync(home, 0o755);
  const feed = new Map<string, string | undefined>();
  const target: Account = { home, state, path: `${join(home, ".local", "bin")}:/usr/bin:/bin`, feed, fetched: [] };
  if (version) installNative(target, version);
  return target;
}

function installNative(target: Account, version: string): void {
  const versions = join(target.home, ".local", "share", "claude", "versions");
  mkdirSync(versions, { recursive: true, mode: 0o755 });
  writeFileSync(join(versions, version), build(version), { mode: 0o755 });
  rmSync(join(target.home, ".local", "bin", "claude"), { force: true });
  symlinkSync(join(versions, version), join(target.home, ".local", "bin", "claude"));
}

const feedUrl = (channel: string) => `https://downloads.claude.ai/claude-code-releases/${channel}`;

function context(target: Account, signal = new AbortController().signal, hook?: (file: string, args: readonly string[]) => void): MaintenanceContext {
  return {
    platform: process.platform as "linux" | "darwin", home: target.home, stateDir: target.state, path: target.path, signal,
    run(file, args, opts) {
      hook?.(file, args);
      return new Promise((resolve, reject) => {
        const child = spawn(file, args, { env: { PATH: target.path, HOME: target.home }, stdio: ["ignore", "pipe", "pipe"] });
        let stdout = "", timedOut = false;
        child.stdout.on("data", (chunk: Buffer) => { if (opts.capture && stdout.length < 4096) stdout += chunk; });
        child.stderr.resume();
        const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, opts.timeoutMs);
        child.once("error", reject);
        child.once("close", code => { clearTimeout(timer); resolve({ code, timedOut, stdout }); });
      });
    },
    async fetchText(url) { target.fetched.push(url); return target.feed.get(url); },
    ...(Object.hasOwn(target, "agents") ? { runningAgents: async () => target.agents } : {}),
  };
}

const calls = (target: Account) => existsSync(join(target.home, ".fixture", "calls")) ? readFileSync(join(target.home, ".fixture", "calls"), "utf8").trim().split("\n").filter(Boolean).length : 0;
const launcherTarget = (target: Account) => readlinkSync(join(target.home, ".local", "bin", "claude"));

async function updateCells() {
  // U1: a native build older than its channel's newest offers that version.
  const u1 = account("u1", "2.1.300");
  u1.feed.set(feedUrl("latest"), "2.1.332\n");
  const offered = await probeMaintenance(claude, context(u1));
  check(offered.update.state === "available" && offered.update.version === "2.1.332", "U1 an older native build offers the channel's newest version");
  check(offered.actions.join() === "update", "U1 the offered actions are update only, with no install record");

  // U2: the same version is current.
  const u2 = account("u2", "2.1.332");
  u2.feed.set(feedUrl("latest"), "2.1.332");
  const current = await probeMaintenance(claude, context(u2));
  check(current.update.state === "current" && current.actions.length === 0, "U2 the newest version is current, with nothing to offer");

  // U3: an unreachable, odd or older feed answer is unknown, never current.
  for (const [what, answer] of [["unreachable", undefined], ["an HTML page", "<html>error</html>"], ["a short version", "2.1"], ["an older version", "2.1.100"], ["an empty answer", ""]] as const) {
    const u3 = account(`u3-${what.replaceAll(" ", "-")}`, "2.1.300");
    u3.feed.set(feedUrl("latest"), answer);
    const probe = await probeMaintenance(claude, context(u3));
    check(probe.update.state === "unknown" && probe.actions.length === 0, `U3 ${what} gives unknown and no action`);
  }

  // U4: any other layout gives unknown and no action, and the feed is not read.
  const npm = account("u4-npm");
  const lib = join(npm.home, ".local", "lib", "node_modules", "@anthropic-ai", "claude-code", "bin");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "claude.exe"), build("2.1.300"), { mode: 0o755 });
  symlinkSync("../lib/node_modules/@anthropic-ai/claude-code/bin/claude.exe", join(npm.home, ".local", "bin", "claude"));
  const plain = account("u4-plain");
  writeFileSync(join(plain.home, ".local", "bin", "claude"), build("2.1.300"), { mode: 0o755 });
  const shadowed = account("u4-shadowed", "2.1.300");
  mkdirSync(join(shadowed.home, "other"), { mode: 0o755 });
  writeFileSync(join(shadowed.home, "other", "claude"), build("2.1.300"), { mode: 0o755 });
  shadowed.path = `${join(shadowed.home, "other")}:${shadowed.path}`;
  const writable = account("u4-writable", "2.1.300");
  chmodSync(join(writable.home, ".local", "share", "claude", "versions", "2.1.300"), 0o777);
  const lying = account("u4-lying", "2.1.300");
  writeFileSync(join(lying.home, ".local", "share", "claude", "versions", "2.1.300"), build("9.9.9"), { mode: 0o755 });
  for (const [what, target] of [["an npm install", npm], ["a plain file launcher", plain], ["another claude earlier on PATH", shadowed], ["a build others can write", writable], ["a build whose version differs from its name", lying]] as const) {
    target.feed.set(feedUrl("latest"), "2.1.332");
    const probe = await probeMaintenance(claude, context(target));
    check(probe.update.state === "unknown" && probe.actions.length === 0 && target.fetched.length === 0, `U4 ${what} gives unknown, no action and no feed read`);
    const refused = await runMaintenance(claude, "update", context(target));
    check(refused.state === "refused" && calls(target) === 0, `U4 ${what} refuses an update without running the maker`);
  }
  const thirdParty = await probeMaintenance({ ...claude, official: false }, context(u1));
  check(thirdParty.update.state === "unknown" && thirdParty.actions.length === 0, "U4 a third-party declaration of the same name gets no action");

  // U8: the channel the person chose decides the feed; anything else is unknown.
  const stable = account("u8-stable", "2.1.300");
  mkdirSync(join(stable.home, ".claude"));
  writeFileSync(join(stable.home, ".claude", "settings.json"), JSON.stringify({ autoUpdatesChannel: "stable", theme: "dark" }));
  stable.feed.set(feedUrl("stable"), "2.1.326");
  stable.feed.set(feedUrl("latest"), "2.1.332");
  const fromStable = await probeMaintenance(claude, context(stable));
  check(fromStable.update.state === "available" && fromStable.update.version === "2.1.326" && stable.fetched.join() === feedUrl("stable"), "U8 the stable channel reads only the stable feed");
  const odd = account("u8-odd", "2.1.300");
  mkdirSync(join(odd.home, ".claude"));
  writeFileSync(join(odd.home, ".claude", "settings.json"), JSON.stringify({ autoUpdatesChannel: "nightly" }));
  odd.feed.set(feedUrl("latest"), "2.1.332");
  const fromOdd = await probeMaintenance(claude, context(odd));
  check(fromOdd.update.state === "unknown" && odd.fetched.length === 0, "U8 a channel Cotal does not know gives unknown");
  const broken = account("u8-broken", "2.1.300");
  mkdirSync(join(broken.home, ".claude"));
  writeFileSync(join(broken.home, ".claude", "settings.json"), "{ not json");
  broken.feed.set(feedUrl("latest"), "2.1.332");
  check((await probeMaintenance(claude, context(broken))).update.state === "unknown", "U8 unreadable settings give unknown");
  process.env.CLAUDE_CONFIG_DIR = join(root, "elsewhere");
  try { check((await probeMaintenance(claude, context(u1))).update.state === "unknown", "U8 another Claude config folder gives unknown"); }
  finally { delete process.env.CLAUDE_CONFIG_DIR; }
  writeFileSync(join(stable.home, ".claude", "settings.json"), JSON.stringify({ autoUpdatesChannel: "stable", theme: "dark" }));
}

async function runUpdateCells() {
  // U6: an update leaves a running agent on its build, and a fresh launch gets the new one.
  const u6 = account("u6", "2.1.300");
  u6.feed.set(feedUrl("latest"), "2.1.332");
  writeFileSync(join(u6.home, ".fixture", "next"), "2.1.332");
  const beat = join(root, "u6", "agent-beat");
  const agent = spawn(join(u6.home, ".local", "bin", "claude"), ["agent", beat], { env: { PATH: u6.path, HOME: u6.home }, stdio: "ignore" });
  try {
    const read = () => existsSync(beat) ? readFileSync(beat, "utf8").trim() : "";
    for (let i = 0; i < 50 && !read(); i++) await delay(100);
    check(read() === `2.1.300 ${agent.pid}`, "U6 the fixture agent runs the old build");
    const stages: string[] = [];
    const outcome = await runMaintenance(claude, "update", { ...context(u6), stage: stage => stages.push(stage) });
    check(outcome.state === "succeeded" && outcome.version === "2.1.332", "U6 the update is verified at the offered version");
    check(stages.join() === "checking,applying,verifying", "U6 the host gets ordered stages");
    check(launcherTarget(u6).endsWith("/2.1.332") && calls(u6) === 1, "U6 the maker's own update ran once and moved the launcher");
    const before = read();
    await delay(400);
    check(agent.exitCode === null && agent.signalCode === null, "U6 the running agent was not stopped");
    check(read() === `2.1.300 ${agent.pid}` && before === read(), "U6 the running agent still answers from its old build");
    const fresh = await context(u6).run(join(u6.home, ".local", "bin", "claude"), ["--version"], { timeoutMs: 5_000, capture: true });
    check(fresh.stdout.startsWith("2.1.332 "), "U6 a fresh launch starts the new version");
    check((await probeMaintenance(claude, context(u6))).update.state === "current", "U6 the row then reads current");
    check(!JSON.stringify(outcome).includes(sentinel), "U6 no maker output enters the outcome");
  } finally { agent.kill("SIGKILL"); }

  // U5: a launcher moved between the check and the maker's update refuses, and nothing runs.
  const u5 = account("u5", "2.1.300");
  installNative(u5, "2.1.301");
  installNative(u5, "2.1.300");
  u5.feed.set(feedUrl("latest"), "2.1.332");
  writeFileSync(join(u5.home, ".fixture", "next"), "2.1.332");
  let swapped = false;
  const racing = await runMaintenance(claude, "update", context(u5, undefined, (_file, args) => {
    if (args[0] !== "--version" || swapped) return;
    swapped = true;
    const bin = join(u5.home, ".local", "bin");
    symlinkSync(join(u5.home, ".local", "share", "claude", "versions", "2.1.301"), join(bin, ".swap"));
    renameSync(join(bin, ".swap"), join(bin, "claude"));
  }));
  check(racing.state === "refused" && racing.code === "conflict" && calls(u5) === 0, "U5 a launcher moved after the check refuses before the maker runs");

  // U7: the maker reports success but nothing moved, or fails; neither is success, and its output stays out.
  for (const [mode, state] of [["noop", "failed"], ["fail", "failed"]] as const) {
    const u7 = account(`u7-${mode}`, "2.1.300");
    u7.feed.set(feedUrl("latest"), "2.1.332");
    writeFileSync(join(u7.home, ".fixture", "mode"), mode);
    const outcome = await runMaintenance(claude, "update", context(u7));
    check(outcome.state === state && calls(u7) === 1 && launcherTarget(u7).endsWith("/2.1.300"), `U7 a maker that ${mode === "noop" ? "exits 0 without moving" : "exits 3"} is a failed update`);
    check(!JSON.stringify(outcome).includes(sentinel), `U7 ${mode}: no maker output enters the outcome`);
  }
  const current = account("u7-current", "2.1.332");
  current.feed.set(feedUrl("latest"), "2.1.332");
  check((await runMaintenance(claude, "update", context(current))).state === "refused" && calls(current) === 0, "U7 an update with nothing newer is refused without running the maker");
  const unknownFeed = account("u7-unknown", "2.1.300");
  check((await runMaintenance(claude, "update", context(unknownFeed))).state === "refused" && calls(unknownFeed) === 0, "U7 an update with an unknown feed is refused without running the maker");
}

function survivors(target: Account) {
  mkdirSync(join(target.home, ".claude"), { recursive: true });
  const files = {
    settings: join(target.home, ".claude", "settings.json"),
    credentials: join(target.home, ".claude", ".credentials.json"),
    config: join(target.home, ".claude.json"),
    other: join(target.home, ".local", "bin", "codex"),
  };
  writeFileSync(files.settings, "{}"); writeFileSync(files.credentials, `{"token":"${sentinel}"}`, { mode: 0o600 });
  writeFileSync(files.config, "{}"); writeFileSync(files.other, "#!/bin/sh\n", { mode: 0o755 });
  const npmDir = join(target.home, "npm-bin");
  mkdirSync(npmDir, { mode: 0o755 });
  writeFileSync(join(npmDir, "claude"), build("2.1.200"), { mode: 0o755 });
  target.path = `${target.path}:${npmDir}`;
  return [...Object.values(files), join(npmDir, "claude")];
}

async function removeCells() {
  // R1: no record of Cotal's own install means no Remove, even with the host's agent check.
  const r1 = account("r1", "2.1.300");
  r1.agents = 0;
  r1.feed.set(feedUrl("latest"), "2.1.300");
  check(!(await probeMaintenance(claude, context(r1))).actions.includes("remove"), "R1 a native build Cotal did not install offers no Remove");
  check((await runMaintenance(claude, "remove", context(r1))).state === "refused" && lstatSync(join(r1.home, ".local", "bin", "claude")).isSymbolicLink(), "R1 a Remove request without a record removes nothing");

  // R2: Remove deletes only the recorded launcher and build. Settings, sign-in, other copies and apps stay.
  const r2 = account("r2", "2.1.300");
  r2.feed.set(feedUrl("latest"), "2.1.300");
  const kept = survivors(r2);
  installNative(r2, "2.1.299");
  installNative(r2, "2.1.300");
  await recordInstalled(claude, context(r2));
  check(!(await probeMaintenance(claude, context(r2))).actions.includes("remove"), "R2 without the host's running-agent check nothing is removable");
  r2.agents = 0;
  check((await probeMaintenance(claude, context(r2))).actions.join() === "remove", "R2 a recorded native install offers Remove");
  const removed = await runMaintenance(claude, "remove", context(r2));
  check(removed.state === "succeeded", "R2 Remove succeeds");
  check(!lstatSync(join(r2.home, ".local", "bin", "claude"), { throwIfNoEntry: false }) && !existsSync(join(r2.home, ".local", "share", "claude", "versions", "2.1.300")), "R2 the launcher and the recorded build are gone");
  check(existsSync(join(r2.home, ".local", "share", "claude", "versions", "2.1.299")), "R2 another build in the versions folder stays");
  check(kept.every(file => existsSync(file)) && readFileSync(join(r2.home, ".claude", ".credentials.json"), "utf8").includes(sentinel), "R2 settings, sign-in, config, the npm copy and other apps stay");
  check((await probeMaintenance(claude, context(r2))).actions.length === 0, "R2 afterwards nothing is offered for the npm copy PATH now finds");
  check(!JSON.stringify(removed).includes(sentinel), "R2 no file contents enter the outcome");

  // R3: a build changed after it was recorded is refused, and nothing is deleted.
  const r3 = account("r3", "2.1.300");
  r3.agents = 0;
  await recordInstalled(claude, context(r3));
  const buildFile = join(r3.home, ".local", "share", "claude", "versions", "2.1.300");
  writeFileSync(`${buildFile}.x`, build("2.1.300").replace("exit 2", "exit 4"), { mode: 0o755 });
  renameSync(`${buildFile}.x`, buildFile);
  check(!(await probeMaintenance(claude, context(r3))).actions.includes("remove"), "R3 a replaced build is no longer offered for removal");
  check((await runMaintenance(claude, "remove", context(r3))).state === "refused" && existsSync(buildFile) && lstatSync(join(r3.home, ".local", "bin", "claude")).isSymbolicLink(), "R3 Remove of a replaced build deletes nothing");

  // R4: running agents, or a count that cannot be read, refuse as busy and delete nothing.
  for (const [what, agents] of [["one running agent", 1], ["an unreadable agent count", undefined]] as const) {
    const r4 = account(`r4-${agents ?? "unknown"}`, "2.1.300");
    r4.agents = 0;
    await recordInstalled(claude, context(r4));
    r4.agents = agents;
    const busy = await runMaintenance(claude, "remove", context(r4));
    check(busy.state === "refused" && busy.code === "busy" && existsSync(join(r4.home, ".local", "share", "claude", "versions", "2.1.300")), `R4 ${what} refuses as busy and deletes nothing`);
  }

  // An update of a recorded build keeps Remove available for the new build.
  const kept2 = account("r5", "2.1.300");
  kept2.agents = 0;
  kept2.feed.set(feedUrl("latest"), "2.1.332");
  writeFileSync(join(kept2.home, ".fixture", "next"), "2.1.332");
  await recordInstalled(claude, context(kept2));
  check((await runMaintenance(claude, "update", context(kept2))).state === "succeeded", "R5 the recorded build updates");
  const after = await probeMaintenance(claude, context(kept2));
  check(after.update.state === "current" && after.actions.join() === "remove", "R5 the updated build stays removable");
  const record = JSON.parse(readFileSync(join(kept2.state, "agent-apps", "installed", "claude.json"), "utf8"));
  check(record.version === "2.1.332" && (lstatSync(join(kept2.state, "agent-apps", "installed", "claude.json")).mode & 0o077) === 0, "R5 the record names the new build and only this account can read it");
}

async function edgeCells() {
  // E1: a launcher whose target is outside the versions folder is not the native layout.
  const outside = account("e1", "2.1.300");
  const elsewhere = join(root, "e1", "elsewhere-2.1.300");
  writeFileSync(elsewhere, build("2.1.300"), { mode: 0o755 });
  rmSync(join(outside.home, ".local", "bin", "claude"));
  symlinkSync(elsewhere, join(outside.home, ".local", "bin", "claude"));
  outside.feed.set(feedUrl("latest"), "2.1.332");
  check((await probeMaintenance(claude, context(outside))).update.state === "unknown" && outside.fetched.length === 0, "E1 a launcher pointing outside the versions folder gives unknown");

  // E2: a versions folder that is itself a link is refused.
  const linked = account("e2");
  const real = join(root, "e2", "real-versions");
  mkdirSync(real, { mode: 0o755 });
  writeFileSync(join(real, "2.1.300"), build("2.1.300"), { mode: 0o755 });
  mkdirSync(join(linked.home, ".local", "share", "claude"), { recursive: true, mode: 0o755 });
  symlinkSync(real, join(linked.home, ".local", "share", "claude", "versions"));
  symlinkSync(join(linked.home, ".local", "share", "claude", "versions", "2.1.300"), join(linked.home, ".local", "bin", "claude"));
  linked.feed.set(feedUrl("latest"), "2.1.332");
  check((await probeMaintenance(claude, context(linked))).update.state === "unknown", "E2 a versions folder that is a link gives unknown");

  // E3: a tampered or malformed record offers no Remove and removes nothing.
  for (const [what, text] of [["not JSON", "{"], ["another app's name", null], ["a bad digest", null]] as const) {
    const tampered = account(`e3-${what.replaceAll(" ", "-").replaceAll("'", "")}`, "2.1.300");
    tampered.agents = 0;
    await recordInstalled(claude, context(tampered));
    const file = join(tampered.state, "agent-apps", "installed", "claude.json");
    const record = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, text ?? JSON.stringify(what === "another app's name" ? { ...record, app: "codex" } : { ...record, identity: { ...record.identity, sha256: "0".repeat(64) } }));
    const offered = (await probeMaintenance(claude, context(tampered))).actions.includes("remove");
    // The probe compares the cheap identity only; the content digest is read at removal itself.
    if (what === "a bad digest") check(offered, "E3 a bad digest is still offered by the cheap probe, and refused at removal below");
    else check(!offered, `E3 ${what}: no Remove offered from a record that does not read back`);
    const outcome = await runMaintenance(claude, "remove", context(tampered));
    check(outcome.state === "refused" && existsSync(join(tampered.home, ".local", "share", "claude", "versions", "2.1.300")), `E3 ${what}: Remove refuses and deletes nothing`);
  }

  // E4: an update made outside Cotal moves the launcher off the record, so Remove is no longer offered.
  const external = account("e4", "2.1.300");
  external.agents = 0;
  external.feed.set(feedUrl("latest"), "2.1.332");
  await recordInstalled(claude, context(external));
  installNative(external, "2.1.332");
  const afterExternal = await probeMaintenance(claude, context(external));
  check(afterExternal.update.state === "current" && afterExternal.actions.length === 0, "E4 after an update outside Cotal the new build is not offered for removal");
  check((await runMaintenance(claude, "remove", context(external))).state === "refused" && existsSync(join(external.home, ".local", "share", "claude", "versions", "2.1.332")), "E4 Remove of a build Cotal did not record deletes nothing");

  // E5: an update cancelled while the maker runs ends unknown, never succeeded or rolled back.
  const cancelled = account("e5", "2.1.300");
  cancelled.feed.set(feedUrl("latest"), "2.1.332");
  writeFileSync(join(cancelled.home, ".fixture", "next"), "2.1.332");
  const controller = new AbortController();
  const outcome = await runMaintenance(claude, "update", context(cancelled, controller.signal, (_file, args) => { if (args[0] === "update") controller.abort(); }));
  check(outcome.state === "unknown", "E5 an update cancelled during the maker's run ends unknown");
}

async function hostFailureCells() {
  // H1: the host's runner rejecting, or its fetch throwing, never makes the probe throw: unknown, no action.
  const h1 = account("h1", "2.1.300");
  h1.agents = 0;
  await recordInstalled(claude, context(h1));
  const failingRun: MaintenanceContext = { ...context(h1), run: async () => { throw new Error(`${sentinel}_runner`); } };
  const probeRun = await probeMaintenance(claude, failingRun);
  check(probeRun.update.state === "unknown" && probeRun.actions.length === 0, "H1 a runner that throws gives unknown and no action");
  const failingFetch: MaintenanceContext = { ...context(h1), fetchText: async () => { throw new Error(`${sentinel}_fetch`); } };
  const probeFetch = await probeMaintenance(claude, failingFetch);
  check(probeFetch.update.state === "unknown" && !probeFetch.actions.includes("update"), "H1 a fetch that throws gives unknown and no Update");
  const updateRun = await runMaintenance(claude, "update", failingRun);
  check(updateRun.state !== "succeeded" && !JSON.stringify(updateRun).includes(sentinel), "H1 an update whose runner throws is not success and carries no host text");
  check(existsSync(join(h1.home, ".local", "share", "claude", "versions", "2.1.300")), "H1 nothing was removed");

  // H2: a probe on a system with no native adapter answers unknown without touching the runner.
  let ran = 0;
  const windows: MaintenanceContext = { ...context(h1), platform: "win32", run: async () => { ran++; return { code: 0, timedOut: false, stdout: "" }; } };
  const onWindows = await probeMaintenance(claude, windows);
  check(onWindows.update.state === "unknown" && onWindows.actions.length === 0 && ran === 0, "H2 Windows gives unknown and runs nothing");
  check((await runMaintenance(claude, "update", windows)).state === "refused" && ran === 0, "H2 an update on Windows is refused and runs nothing");

  // H3: a runner that times out during --version gives unknown; during update it is unknown, never success.
  const timedOut: MaintenanceContext = { ...context(h1), run: async () => ({ code: null, timedOut: true, stdout: "" }) };
  check((await probeMaintenance(claude, timedOut)).update.state === "unknown", "H3 a timed-out version check gives unknown");
  const h3 = account("h3", "2.1.300");
  h3.feed.set(feedUrl("latest"), "2.1.332");
  const base3 = context(h3);
  const slowUpdate: MaintenanceContext = { ...base3, run: (file, args, opts) => args[0] === "update" ? Promise.resolve({ code: null, timedOut: true, stdout: "" }) : base3.run(file, args, opts) };
  check((await runMaintenance(claude, "update", slowUpdate)).state === "unknown", "H3 an update that times out ends unknown");

  // H4: probing an unchanged install twice gives the same answer and writes nothing.
  const h4 = account("h4", "2.1.300");
  h4.feed.set(feedUrl("latest"), "2.1.332");
  const first = JSON.stringify(await probeMaintenance(claude, context(h4)));
  const second = JSON.stringify(await probeMaintenance(claude, context(h4)));
  check(first === second && !existsSync(join(h4.state, "agent-apps")), "H4 probing is repeatable and writes no record");
}

async function confirmedVersionCells() {
  // V1: the channel moved after the person confirmed 2.1.332: refused before the maker runs.
  const v1 = account("v1", "2.1.300");
  v1.feed.set(feedUrl("latest"), "2.1.333");
  writeFileSync(join(v1.home, ".fixture", "next"), "2.1.333");
  const moved = await runMaintenance(claude, "update", context(v1), "2.1.332");
  check(moved.state === "refused" && moved.code === "conflict" && calls(v1) === 0, "V1 a channel that moved after confirmation refuses, and the maker never runs");
  const again = await runMaintenance(claude, "update", context(v1), "2.1.333");
  check(again.state === "succeeded" && again.version === "2.1.333", "V1 confirming the new version updates");

  // V2: the maker installs a newer release than the one checked: success, reporting what it verified.
  const v2 = account("v2", "2.1.300");
  v2.feed.set(feedUrl("latest"), "2.1.332");
  writeFileSync(join(v2.home, ".fixture", "next"), "2.1.334");
  const newer = await runMaintenance(claude, "update", context(v2), "2.1.332");
  check(newer.state === "succeeded" && newer.version === "2.1.334", "V2 the outcome names the version actually installed and verified");
  // An older build after the maker's run is never success.
  const v3 = account("v3", "2.1.300");
  v3.feed.set(feedUrl("latest"), "2.1.332");
  writeFileSync(join(v3.home, ".fixture", "next"), "2.1.301");
  check((await runMaintenance(claude, "update", context(v3), "2.1.332")).state !== "succeeded", "V2 a build older than the offered one is not success");
}

async function groupCells() {
  // G1: the maker's folders on a umask 002 system (Ubuntu's default) are group-writable by this
  // account's own private group. That is still this account's install, so Update is offered.
  const g1 = account("g1", "2.1.300");
  g1.feed.set(feedUrl("latest"), "2.1.332");
  for (const dir of [join(g1.home, ".local"), join(g1.home, ".local", "share"), join(g1.home, ".local", "share", "claude"), join(g1.home, ".local", "share", "claude", "versions")]) chmodSync(dir, 0o775);
  const uid = process.getuid!(), gid = process.getgid!();
  const privateGroup = groupIsPrivate(gid, uid);
  const offered = await probeMaintenance(claude, context(g1));
  if (privateGroup) check(offered.update.state === "available", "G1 folders writable only by this account's private group are this account's install");
  else check(offered.update.state === "unknown", "G1 on a host whose primary group is shared, group-writable folders give unknown");

  // G2: a group with other members, or one that is another account's primary group, is not private.
  const files = join(root, "g2");
  mkdirSync(files, { recursive: true });
  const write = (group: string, passwd: string) => { writeFileSync(join(files, "group"), group); writeFileSync(join(files, "passwd"), passwd); return { group: join(files, "group"), passwd: join(files, "passwd") }; };
  check(groupIsPrivate(1000, 1000, write("ubuntu:x:1000:\n", "ubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n")), "G2 an empty group that is only this account's primary group is private");
  check(!groupIsPrivate(1000, 1000, write("ubuntu:x:1000:alice\n", "ubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n")), "G2 a group with listed members is not private");
  check(!groupIsPrivate(100, 1000, write("users:x:100:\n", "ubuntu:x:1000:100::/home/ubuntu:/bin/bash\nalice:x:1001:100::/home/alice:/bin/bash\n")), "G2 a primary group shared by two accounts is not private");
  check(!groupIsPrivate(1000, 1000, write("other:x:999:\n", "ubuntu:x:1000:1000::/home/ubuntu:/bin/bash\n")), "G2 a group missing from the group file is not private");

  // G3: world-writable stays refused whatever the group.
  const g3 = account("g3", "2.1.300");
  g3.feed.set(feedUrl("latest"), "2.1.332");
  chmodSync(join(g3.home, ".local", "share", "claude", "versions"), 0o777);
  check((await probeMaintenance(claude, context(g3))).update.state === "unknown", "G3 a world-writable versions folder gives unknown");
}

async function abortCell() {
  const aborted = account("abort", "2.1.300");
  aborted.feed.set(feedUrl("latest"), "2.1.332");
  const controller = new AbortController();
  controller.abort();
  check((await probeMaintenance(claude, context(aborted, controller.signal))).update.state === "unknown", "A an aborted probe answers unknown");
  check((await runMaintenance(claude, "update", context(aborted, controller.signal))).state === "refused" && calls(aborted) === 0, "A an aborted update runs nothing");
}

try {
  await updateCells();
  await runUpdateCells();
  await removeCells();
  await edgeCells();
  await hostFailureCells();
  await confirmedVersionCells();
  await groupCells();
  await codexCells({ root, check, account: name => account(name), context: (target, signal, hook) => context(target as Account, signal, hook) });
  await abortCell();
  console.log(`daemon-desktop-agent-app-maintenance: ${checks} checks passed`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
