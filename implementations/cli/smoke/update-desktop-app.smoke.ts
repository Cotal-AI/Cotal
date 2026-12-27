import "./update-isolation.js";
import nodeAssert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { countedAssert } from "@cotal-ai/smoke-kit";
import { desktopUpdateHost, updateDesktopApp } from "../src/commands/update-desktop-app.js";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;

const root = mkdtempSync(join(tmpdir(), "update-desktop-app-"));
const fixture = pathToFileURL(join(import.meta.dirname, "update-desktop-app.fixture.ts")).href;
const APP = `#!${process.execPath}
const fs = require("fs"), path = require("path");
const env = process.env, mode = env.FAKE_APP_MODE, dir = env.FAKE_APP_CONFIG, log = env.FAKE_APP_LOG;
fs.appendFileSync(log, "launch " + process.argv.slice(2).join(" ") + "\\n");
fs.appendFileSync(log, "temp " + [env.TMPDIR, env.TMP, env.TEMP].join("|") + "\\n");
fs.mkdirSync(dir, { recursive: true });
const file = path.join(dir, "desktop-update-run.json");
const run = { schema: 1, id: "run-" + process.pid, pid: process.pid, start: "tok", phase: "starting" };
const staged = file + "." + process.pid;
fs.writeFileSync(staged, JSON.stringify(run));
const terminal = ["installed", "current", "failed", "handed-off"];
const runs = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const claim = () => {
  for (let attempt = 0; attempt < 3; attempt++) {
    try { fs.linkSync(staged, file); return true; }
    catch (error) {
      if (error.code !== "EEXIST") throw error;
      const held = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!terminal.includes(held.phase) && runs(held.pid)) return false;
      fs.renameSync(file, path.join(dir, "desktop-update-run.previous"));
    }
  }
  return false;
};
const owned = claim();
fs.unlinkSync(staged);
if (!owned) process.exit(0);
const set = (phase, more) => { Object.assign(run, { phase }, more); fs.writeFileSync(staged, JSON.stringify(run)); fs.renameSync(staged, file); };
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
(async () => {
  fs.appendFileSync(log, "owner\\n");
  await sleep(150); set("downloading", { target: "9.9.9" });
  while (env.FAKE_APP_HOLD && !fs.existsSync(env.FAKE_APP_HOLD)) await sleep(20);
  await sleep(150);
  if (mode === "dies") process.exit(1);
  if (mode === "blocked") return set("failed", { reason: "1 agent is running from this installation.", code: 20 });
  if (mode === "handoff") { set("handed-off"); await sleep(600); return; }
  set("installing"); await sleep(150); set("installed");
})();
`;

function tree(name: string, platform: "darwin" | "win32") {
  const base = join(root, name);
  const runtime = platform === "darwin" ? join(base, "Cotal.app/Contents/Resources/runtime") : join(base, "runtime");
  mkdirSync(runtime, { recursive: true });
  writeFileSync(join(runtime, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.0.1" }));
  writeFileSync(join(runtime, "desktop-runtime.json"), "{}");
  writeFileSync(join(runtime, "entry.mjs"), `await import(${JSON.stringify(fixture)});\n`);
  const program = platform === "darwin" ? join(base, "Cotal.app/Contents/MacOS/cotal-desktop") : join(base, "cotal-desktop.exe");
  mkdirSync(join(program, ".."), { recursive: true });
  writeFileSync(program, APP);
  chmodSync(program, 0o755);
  if (platform === "win32") writeFileSync(join(base, "uninstall.exe"), "");
  const folders = { TMPDIR: join(base, "caller-tmpdir"), TMP: join(base, "caller-tmp"), TEMP: join(base, "caller-temp") };
  for (const folder of Object.values(folders)) mkdirSync(folder);
  return { entry: join(runtime, "entry.mjs"), config: join(base, "config"), log: join(base, "app.log"), result: join(base, "setup-result.json"), temp: folders };
}

type Cell = ReturnType<typeof tree> & { platform: string; mode?: string; service?: string; hold?: string };
function command(cell: Cell) {
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", DO_NOT_TRACK: "1",
    FAKE_PLATFORM: cell.platform, FAKE_APP_CONFIG: cell.config, FAKE_APP_LOG: cell.log, FAKE_SETUP_RESULT: cell.result, FAKE_APP_MODE: cell.mode ?? "installed", FAKE_SERVICE: cell.service ?? "9.9.9",
    TMPDIR: cell.temp.TMPDIR, TMP: cell.temp.TMP, TEMP: cell.temp.TEMP,
    ...(cell.hold ? { FAKE_APP_HOLD: cell.hold } : {}) };
  return { args: [...process.execArgv, cell.entry, "update", "--self"], env };
}
const run = (cell: Cell) => { const { args, env } = command(cell); return spawnSync(process.execPath, args, { env, encoding: "utf8", timeout: 30_000 }); };
const start = (cell: Cell) => {
  const { args, env } = command(cell);
  const child = spawn(process.execPath, args, { env });
  let stdout = "", stderr = "";
  child.stdout.on("data", d => stdout += d); child.stderr.on("data", d => stderr += d);
  const done = new Promise<{ status: number | null; stdout: string; stderr: string }>(resolve => child.on("close", status => resolve({ status, stdout, stderr })));
  return { done, shows: () => flat(stdout) };
};
const logged = (cell: Cell) => existsSync(cell.log) ? readFileSync(cell.log, "utf8").split("\n").filter(Boolean) : [];
const log = (cell: Cell) => logged(cell).filter(line => !line.startsWith("temp "));
const inheritedTemp = (cell: Cell) => logged(cell).filter(line => line.startsWith("temp "));
const record = (cell: Cell, value: object) => {
  mkdirSync(cell.config, { recursive: true });
  const file = join(cell.config, "desktop-update-run.json");
  writeFileSync(`${file}.new`, JSON.stringify({ schema: 1, id: "earlier", start: "tok", ...value }));
  renameSync(`${file}.new`, file);
};
const flat = (text: string) => text.replace(/\s+/g, " ");
const ended = () => spawnSync(process.execPath, ["-e", ""]).pid!;
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
/** Waits until a running command has printed a line, which proves what record it has read. */
async function until(shows: () => string, pattern: RegExp): Promise<void> {
  for (const deadline = Date.now() + 20_000; !pattern.test(shows()); await sleep(20)) {
    if (Date.now() > deadline) throw new Error(`the command never printed ${pattern}`);
  }
}

try {
  // The app updates itself and this command prints the result once the background service answers on the new version.
  const installed: Cell = { ...tree("installed", "darwin"), platform: "darwin" };
  const done = run(installed);
  assert.equal(done.status, 0, done.stderr);
  assert.match(flat(done.stdout), /Downloading Cotal 9\.9\.9/);
  assert.match(flat(done.stdout), /Updated Cotal to 9\.9\.9\. The background service runs 9\.9\.9\./);
  assert.deepEqual(log(installed), ["launch --update", "owner"], "the app was started once, headless");
  assert.deepEqual(inheritedTemp(installed), [`temp ${installed.temp.TMPDIR}|${installed.temp.TMP}|${installed.temp.TEMP}`], "the app inherits the caller's temporary folders, not the command's scratch folder");

  // An installed app whose service still runs the old version is not a success.
  const lagging: Cell = { ...tree("lagging", "darwin"), platform: "darwin", service: "9.9.8" };
  const late = run(lagging);
  assert.equal(late.status, 3, late.stderr);
  assert.match(flat(late.stderr), /background service still runs 9\.9\.8/);
  assert.doesNotMatch(flat(late.stdout), /Updated Cotal/);

  // A service that never answers is not a success either.
  const quiet = run({ ...tree("quiet", "darwin"), platform: "darwin", service: "" });
  assert.equal(quiet.status, 3, quiet.stderr);
  assert.match(flat(quiet.stderr), /the background service did not answer; the update is not confirmed/);
  assert.doesNotMatch(flat(quiet.stdout), /Updated Cotal/);

  // With no service set up there is nothing to wait for: the installed app is the result.
  const alone = run({ ...tree("alone", "darwin"), platform: "darwin", service: "none" });
  assert.equal(alone.status, 0, alone.stderr);
  assert.match(flat(alone.stdout), /Updated Cotal to 9\.9\.9\. No background service is set up\./);

  // Two callers at once run one update and both report it.
  const pair: Cell = { ...tree("pair", "darwin"), platform: "darwin", hold: join(root, "pair-release") };
  const callers = [start(pair), start(pair)];
  await Promise.all(callers.map(one => until(one.shows, /Downloading Cotal 9\.9\.9/)));
  writeFileSync(pair.hold!, "");
  const both = await Promise.all(callers.map(one => one.done));
  for (const one of both) { assert.equal(one.status, 0, one.stderr); assert.match(flat(one.stdout), /Updated Cotal to 9\.9\.9/); }
  assert.equal(log(pair).filter(line => line === "owner").length, 1, "one update ran");

  // A caller that finds a live update starts nothing and waits for it.
  const joined: Cell = { ...tree("joined", "darwin"), platform: "darwin" };
  record(joined, { pid: process.pid, phase: "downloading", target: "9.9.9" });
  const waiting = start(joined);
  await until(waiting.shows, /Downloading Cotal 9\.9\.9/);
  record(joined, { pid: process.pid, phase: "installed", target: "9.9.9" });
  const result = await waiting.done;
  assert.equal(result.status, 0, result.stderr);
  assert.match(flat(result.stdout), /Updated Cotal to 9\.9\.9/);
  assert.deepEqual(log(joined), [], "the app was not started again");

  // A finished record does not block the next update: the app sets it aside and runs a new one.
  const afterDone: Cell = { ...tree("finished", "darwin"), platform: "darwin" };
  record(afterDone, { pid: ended(), phase: "installed", target: "9.9.8" });
  const second = run(afterDone);
  assert.equal(second.status, 0, second.stderr);
  assert.match(flat(second.stdout), /Updated Cotal to 9\.9\.9/);
  assert.deepEqual(log(afterDone), ["launch --update", "owner"], "an update ran over the finished record");

  // An owner that vanished before a terminal phase is an unconfirmed outcome, never success.
  const dies: Cell = { ...tree("dies", "darwin"), platform: "darwin", mode: "dies" };
  const lost = run(dies);
  assert.equal(lost.status, 3, lost.stderr);
  assert.match(flat(lost.stderr), /outcome is unconfirmed/);
  assert.doesNotMatch(flat(lost.stdout), /Updated Cotal/);

  // A record left by a dead owner is reported once, and nothing restarts it. The command leaves the record where it is, because the app
  // may have begun a new one there by then. The next call starts an update.
  const stale: Cell = { ...tree("stale", "darwin"), platform: "darwin" };
  record(stale, { pid: ended(), phase: "installing", target: "9.9.9" });
  const left = run(stale);
  assert.equal(left.status, 3, left.stderr);
  assert.match(flat(left.stderr), /nothing restarted it/);
  assert.deepEqual(log(stale), [], "no app was started over a stale run");
  assert.equal(JSON.parse(readFileSync(join(stale.config, "desktop-update-run.json"), "utf8")).id, "earlier", "the command moved no record");
  const after = run(stale);
  assert.equal(after.status, 0, after.stderr);
  assert.match(flat(after.stdout), /Updated Cotal to 9\.9\.9/);
  assert.deepEqual(log(stale), ["launch --update", "owner"], "the next call started one update");
  assert.equal(JSON.parse(readFileSync(join(stale.config, "desktop-update-run.previous"), "utf8")).id, "earlier", "the app moved the old record aside");

  // The app begins an update after the command read the old record and before it speaks of it. The new record stays where it is.
  for (const phase of ["installing", "handed-off"]) {
    const both = { ...tree(`both-${phase}`, "darwin"), platform: "darwin" };
    record(both, { pid: ended(), phase, target: "9.9.9" });
    const host = desktopUpdateHost(both.config, { platform: "darwin", configDir: both.config, out: () => {}, ownerStart() { record(both, { id: "new", pid: process.pid, phase: "starting" }); return undefined; } });
    await assert.rejects(updateDesktopApp(host, false), /its outcome is unconfirmed|the update is not confirmed/, phase);
    assert.equal(JSON.parse(readFileSync(join(both.config, "desktop-update-run.json"), "utf8")).id, "new", `${phase}: the record of the app's new update`);
  }

  // A refusal from the app keeps its reason and names the blocking agent.
  const blocked: Cell = { ...tree("blocked", "darwin"), platform: "darwin", mode: "blocked" };
  const refused = run(blocked);
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(flat(refused.stderr), /1 agent is running from this installation/);
  assert.match(flat(refused.stderr), /Nothing was changed/);

  // `cotal update --auto` from the app's own copy sets the choice the app reads, except on Linux.
  for (const [platform, effective] of [["darwin", true], ["win32", true], ["linux", false]] as const) {
    const cell: Cell = { ...tree(`choice-${platform}`, platform === "win32" ? "win32" : "darwin"), platform };
    const { env } = command(cell), choiceHome = join(root, `choice-home-${platform}`);
    mkdirSync(choiceHome, { mode: 0o700 });
    const choice = (...args: string[]) => spawnSync(process.execPath, [...process.execArgv, cell.entry, "update", "--auto", ...args], { env: { ...env, COTAL_HOME: choiceHome }, encoding: "utf8", timeout: 30_000 });
    const on = choice("on");
    assert.equal(on.status, 0, on.stderr);
    if (effective) assert.match(flat(on.stdout), /Automatic updates: on Cotal Desktop uses this choice for its own updates\./);
    else assert.match(flat(on.stdout), /On Linux, Cotal Desktop doesn't use this choice\. Turn automatic updates on or off in the app's Settings\./);
    const result = JSON.parse(choice("--json").stdout).result;
    assert.deepEqual([result.enabled, result.effective], [true, effective], `${platform}: ${JSON.stringify(result)}`);
    assert.equal(JSON.parse(choice("off", "--json").stdout).result.effective, false);
    assert.deepEqual(log(cell), [], "a choice starts no update");
  }

  // Linux packages have no updater: refuse with the package manager as the remedy, and start nothing.
  const linux: Cell = { ...tree("linux", "darwin"), platform: "linux" };
  const none = run(linux);
  assert.equal(none.status, 2, none.stderr);
  assert.match(flat(none.stderr), /nothing was changed/);
  assert.match(flat(none.stderr), /\.deb with apt or the newer \.rpm with dnf/);
  assert.doesNotMatch(flat(none.stderr), /signed platform installer/);
  assert.deepEqual(log(linux), []);

  // Windows: once the installer takes over, this command says so and never says updated.
  const win: Cell = { ...tree("win", "win32"), platform: "win32", mode: "handoff" };
  const handed = run(win);
  assert.equal(handed.status, 0, handed.stderr);
  assert.match(flat(handed.stdout), /installer is replacing Cotal with 9\.9\.9/);
  assert.doesNotMatch(flat(handed.stdout), /Updated Cotal/);
  await sleep(900);

  // The next call reports that finished run from the installer's own result.
  writeFileSync(win.result, JSON.stringify({ schema: 1, toVersion: "9.9.9", code: 0, outcome: "updated" }));
  record(win, { pid: ended(), phase: "handed-off", target: "9.9.9" });
  const next = run({ ...win, mode: "installed" });
  assert.equal(next.status, 0, next.stderr);
  assert.match(flat(next.stdout), /Updated Cotal to 9\.9\.9/);
  assert.deepEqual(log(win), ["launch --update", "owner"], "the app was not started again to read the result");
  const newer = run({ ...win, mode: "handoff" });
  assert.equal(newer.status, 0, newer.stderr);
  assert.match(flat(newer.stdout), /installer is replacing Cotal with 9\.9\.9/, "a result is told once, and the next call starts an update");
  assert.deepEqual(log(win), ["launch --update", "owner", "launch --update", "owner"]);

  // An installer that left no result is unconfirmed.
  const silent: Cell = { ...tree("silent", "win32"), platform: "win32" };
  record(silent, { pid: ended(), phase: "handed-off", target: "9.9.9" });
  const nothing = run(silent);
  assert.equal(nothing.status, 3, nothing.stderr);
  assert.match(flat(nothing.stderr), /no result was recorded/);
  assert.deepEqual(log(silent), []);
} finally {
  rmSync(root, { recursive: true, force: true });
}
console.log(`COTAL_SMOKE_SENTINEL cells=${counted.cells()} passed=${counted.cells()} failed=0`);
