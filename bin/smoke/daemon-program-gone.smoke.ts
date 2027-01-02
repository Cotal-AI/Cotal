/** A service whose program is gone: the three answers (gone, there, can't be read) for a systemd unit, a LaunchAgent and a Windows task, when a
 *  package counts as removed and not merely not found, and what the plan does with it. Also the fixed path to Homebrew's Node.js, which outlives
 *  each version's folder, and agent hosts that ended before they reported. Needs no service manager, so it runs on every system. */
import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { missingLaunchAgentProgram, renderLaunchAgent } from "../daemon/install-darwin.js";
import { missingSystemdProgram } from "../daemon/install-linux-repair.js";
import { homebrewNode, startLineNode } from "../daemon/homebrew-node.js";
import { recordedSourceIdentity, recordedTaskFiles } from "../daemon/install-identity.js";
import { packageRemoved, programsState, programState } from "../daemon/program-state.js";
import { recordedPackageRemoved } from "../daemon/recorded-program.js";
import { renderScheduledTask } from "../daemon/install-win32.js";
import { createHash } from "node:crypto";
import { movedSaid, planFrom, type RepairProbe } from "../daemon/repair.js";
import { writeReceipt } from "../daemon/install-receipt.js";
import type { UnitReceipt } from "../daemon/install.js";
import { didExit } from "../daemon/manager-launchd-definition.js";
import { findManagerUnit } from "../daemon/manager-unit.js";
import type { HostedManager } from "../daemon/protocol.js";
import { onlyUnstartedHosts } from "../daemon/update-generation.js";

const VERSION = "2.4.0";
const root = mkdtempSync(join(tmpdir(), "dpg-"));
const failed: string[] = [];
let cells = 0;
async function cell(name: string, run: () => Promise<void> | void): Promise<void> {
  cells++;
  try { await run(); console.log(`PASS ${name}`); }
  catch (error) { failed.push(name); console.log(`FAIL ${name}: ${(error as Error).message.split("\n")[0]}`); }
}
const code = (run: () => unknown): string | undefined => { try { run(); return undefined; } catch (error) { return (error as { code?: string }).code; } };
const unit = (executable: string, cli: string, home?: string) => `[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${executable}" "${cli}" daemon serve${home ? ` --daemon-home "${home}"` : ""}\nRestart=always\n`;

const node = join(root, "node"), entry = join(root, "cli", "dist", "cotal.js");
mkdirSync(join(root, "cli", "dist"), { recursive: true });
writeFileSync(node, "x"); writeFileSync(entry, "x");

await cell("a file is there, a path that is not there is gone, and a folder or a relative path can't be told", () => {
  assert.equal(programState(entry), "there");
  assert.equal(programState(join(root, "nothing.js")), "gone");
  assert.equal(programState(join(root, "cli")), "unread", "a folder is not a program");
  assert.equal(programState("cotal.js"), "unread", "a relative path says nothing");
  // A path under a file is ENOTDIR, which says nothing about whether the program was removed. Windows calls it not found.
  if (process.platform !== "win32") assert.equal(programState(join(entry, "below")), "unread");
});

await cell("several files give one answer: what can't be told decides, then what is gone", () => {
  assert.equal(programsState([node, entry]), "there");
  assert.equal(programsState([node, join(root, "nothing.js")]), "gone");
  assert.equal(programsState([join(root, "nothing.js"), join(root, "cli")]), "unread");
  assert.equal(programsState([]), "there");
});

await cell("a path that this account may not search is not taken for gone", () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const locked = join(root, "locked");
  mkdirSync(locked);
  writeFileSync(join(locked, "cotal.js"), "x");
  chmodSync(locked, 0o000);
  try { assert.equal(programState(join(locked, "cotal.js")), "unread"); } finally { chmodSync(locked, 0o700); }
});

await cell("a link to a file that is gone is gone, and a link to a file is there", () => {
  if (process.platform === "win32") return;
  const link = join(root, "link.js"), dangling = join(root, "dangling.js");
  symlinkSync(entry, link); symlinkSync(join(root, "nothing.js"), dangling);
  assert.equal(programState(link), "there");
  assert.equal(programState(dangling), "gone");
});

/** A package folder as npm lays it out: <prefix>/lib/node_modules/cotal-ai/dist/cotal.js. */
const prefix = join(root, "prefix"), modules = join(prefix, "lib", "node_modules"), packageDir = join(modules, "cotal-ai"), program = join(packageDir, "dist", "cotal.js");
const lay = () => { mkdirSync(join(packageDir, "dist"), { recursive: true }); writeFileSync(program, "x"); };
const take = () => rmSync(packageDir, { recursive: true, force: true });

await cell("removed package: moves, because the folder that held it is still there and nothing stands at its path", () => {
  lay();
  assert.equal(packageRemoved(program), "there");
  take();
  assert.equal(packageRemoved(program), "gone");
});

await cell("missing volume: nothing is removed when the folder that held the package is not there either", () => {
  lay();
  renameSync(prefix, `${prefix}-away`);
  try {
    assert.equal(programState(program), "gone", "the plain answer is not found");
    assert.equal(packageRemoved(program), "unread", "and the strict one can't tell");
  } finally { renameSync(`${prefix}-away`, prefix); }
  take();
});

await cell("unreadable path: nothing is removed when the folder that held the package can't be read or searched", () => {
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  lay(); take();
  chmodSync(modules, 0o000);
  try {
    assert.equal(packageRemoved(program), "unread");
    assert.throws(() => missingSystemdProgram(unit(node, program)), { code: "TARGET_UNAVAILABLE", message: /EACCES|EPERM/ });
    assert.throws(() => programState(program, true), { code: "TARGET_UNAVAILABLE", message: /EACCES|EPERM/ });
  } finally { chmodSync(modules, 0o700); }
});

await cell("a link at the package folder, as npm link and pnpm leave it: nothing is removed, whether it leads somewhere or nowhere", () => {
  if (process.platform === "win32") return;
  take(); mkdirSync(modules, { recursive: true });
  symlinkSync(join(root, "nowhere"), packageDir);
  assert.equal(programState(program), "gone", "a link to nothing reads as not found");
  assert.equal(packageRemoved(program), "unread", "and is not a removed package");
  rmSync(packageDir);
  mkdirSync(join(root, "elsewhere", "dist"), { recursive: true }); writeFileSync(join(root, "elsewhere", "dist", "cotal.js"), "x");
  symlinkSync(join(root, "elsewhere"), packageDir);
  assert.equal(packageRemoved(program), "there", "a link that leads to the package is there");
  rmSync(packageDir); rmSync(join(root, "elsewhere"), { recursive: true });
});

await cell("a link at the program itself: nothing is removed either", () => {
  if (process.platform === "win32") return;
  take(); mkdirSync(join(packageDir, "dist"), { recursive: true });
  symlinkSync(join(root, "nowhere.js"), program);
  assert.equal(programState(program), "gone", "a link to nothing reads as not found");
  assert.equal(packageRemoved(program), "unread", "the package folder is still there, so this is a broken package");
  rmSync(program);
  symlinkSync(entry, program);
  assert.equal(packageRemoved(program), "there");
  take();
});

await cell("a package folder that is there without its program is broken, not removed, and the question stays", () => {
  take(); mkdirSync(join(packageDir, "dist"), { recursive: true });
  assert.equal(programState(program), "gone");
  assert.equal(packageRemoved(program), "unread");
  take();
});

await cell("a package that npm is replacing is not removed: its old folder stands beside the empty place until npm is done", () => {
  take(); mkdirSync(modules, { recursive: true });
  assert.equal(packageRemoved(program), "gone");
  const retired = join(modules, ".cotal-ai-Ab12Cd34"), its = join(retired, "package.json"), old = join(retired, "dist", "cotal.js");
  mkdirSync(join(retired, "dist"), { recursive: true }); writeFileSync(its, "{}"); writeFileSync(old, "x");
  assert.equal(packageRemoved(program), "unread");
  rmSync(its);
  assert.equal(packageRemoved(program), "unread", "its program alone may still come back");
  rmSync(old); writeFileSync(its, "{}");
  assert.equal(packageRemoved(program), "unread", "and so may its package.json");
  rmSync(retired, { recursive: true });
  assert.equal(packageRemoved(program), "gone", "control: without it the package is removed");
});

await cell("a package that npm removed while its service ran is removed, although npm left the files that were open", () => {
  take(); mkdirSync(modules, { recursive: true });
  const left = join(modules, ".cotal-ai-Ab12Cd34"), open = join(left, "node_modules", "@cotal-ai", "workspace", "build", "Release", "win32-x64");
  mkdirSync(open, { recursive: true }); writeFileSync(join(open, "creation.node"), "x");
  assert.equal(packageRemoved(program), "gone");
  lay();
  assert.equal(packageRemoved(program), "there", "and npm can put the package back beside it");
  take(); rmSync(left, { recursive: true });
});

await cell("a broken but present program is there, so the question stays", () => {
  lay(); writeFileSync(program, "");
  assert.equal(programState(program), "there");
  assert.equal(packageRemoved(program), "there");
  take();
});

await cell("a folder where the program was, and a path that is not under node_modules, can't be told", () => {
  take(); mkdirSync(program, { recursive: true });
  assert.equal(packageRemoved(program), "unread");
  take();
  assert.equal(packageRemoved(join(root, "other", "dist", "cotal.js")), "unread", "a copy that was never under node_modules is asked about, not moved");
  assert.equal(packageRemoved("cotal.js"), "unread");
});


await cell("a systemd unit: gone when the runtime or the entry is gone, there when both are, and a refusal for a folder", () => {
  assert.equal(missingSystemdProgram(unit(node, entry)), false);
  assert.equal(missingSystemdProgram(unit(node, join(root, "nothing.js"))), true);
  assert.equal(missingSystemdProgram(unit(join(root, "no-node"), entry)), true);
  assert.equal(missingSystemdProgram(unit(node, entry, join(root, "home"))), false, "a daemon home option is read");
  assert.equal(code(() => missingSystemdProgram(unit(node, join(root, "cli")))), "CONFLICT");
  assert.equal(code(() => missingSystemdProgram(unit("node", entry))), "CONFLICT", "a relative executable is refused");
});

await cell("a LaunchAgent: gone, there, and a refusal for a folder", () => {
  const receipt = (program: string): UnitReceipt => {
    const { text, sha256 } = renderLaunchAgent({ label: "ai.cotal.daemon", argv: [program, entry, "daemon", "serve"], searchPath: "/usr/bin", workingDirectory: root, logPath: join(root, "daemon.log") });
    const unitPath = join(root, "daemon.plist");
    writeFileSync(unitPath, text);
    return { v: 1, mechanism: "launchd-agent", unit: "ai.cotal.daemon", unitPath, unitSha256: sha256, installedAt: "2026-12-28T00:00:00Z" };
  };
  assert.equal(missingLaunchAgentProgram(receipt(node)), false);
  assert.equal(missingLaunchAgentProgram(receipt(join(root, "no-node"))), true);
  assert.equal(code(() => missingLaunchAgentProgram(receipt(join(root, "cli")))), "CONFLICT");
});

/** Homebrew's layout under `at`: one folder per version, and the fixed link of each formula to the version it has now. */
const brew = realpathSync(mkdtempSync(join(root, "brew-")));
const keg = (formula: string, version: string) => join(brew, "Cellar", formula, version, "bin", "node"), fixed = (formula: string) => join(brew, "opt", formula, "bin", "node");
function pour(formula: string, version: string, from?: string): void {
  mkdirSync(join(keg(formula, version), ".."), { recursive: true }); mkdirSync(join(brew, "opt"), { recursive: true });
  if (from) copyFileSync(from, keg(formula, version)); else writeFileSync(keg(formula, version), "x");
  chmodSync(keg(formula, version), 0o755);
  rmSync(join(brew, "opt", formula), { force: true }); symlinkSync(join("..", "Cellar", formula, version), join(brew, "opt", formula));
}
/** The rule asks for a Mac. Everything else about it is real, so a stand-in for the system's name is enough on Linux. */
function onMac<T>(run: () => T, name = "darwin"): T {
  const own = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...own, value: name });
  try { return run(); } finally { Object.defineProperty(process, "platform", own); }
}

await cell("Homebrew's Node.js: its fixed path stands for the folder of each version, and for no other Node.js", () => {
  if (process.platform === "win32") return;
  pour("node", "24.1.0"); pour("node@22", "22.4.0");
  onMac(() => {
    assert.equal(homebrewNode(keg("node", "24.1.0")), fixed("node"));
    assert.equal(homebrewNode(fixed("node")), fixed("node"));
    assert.equal(homebrewNode(keg("node@22", "22.4.0")), fixed("node@22"), "each formula has its own");
    for (const other of [node, join(root, ".nvm", "versions", "node", "v24.1.0", "bin", "node"), "/usr/local/bin/node", keg("nodenv", "1.0"), `${keg("node", "24.1.0")}.js`]) assert.equal(homebrewNode(other), undefined, other);
  });
  assert.equal(onMac(() => homebrewNode(keg("node", "24.1.0")), "linux"), undefined, "on a Mac only");
});

await cell("an upgrade: the fixed path leads to the next version, and a path that is gone keeps its own name until a repair", () => {
  if (process.platform === "win32") return;
  pour("node", "24.1.0"); pour("node", "26.0.0");
  onMac(() => {
    assert.equal(startLineNode(keg("node", "24.1.0")), fixed("node"), "the old folder is still there");
    rmSync(join(brew, "Cellar", "node", "24.1.0"), { recursive: true });
    assert.equal(startLineNode(keg("node", "24.1.0")), keg("node", "24.1.0"));
    assert.equal(startLineNode(keg("node", "26.0.0")), fixed("node"));
    assert.equal(startLineNode(node), node);
  });
});

await cell("the fixed path isn't used when it is missing, leads elsewhere, or others can write the file", () => {
  if (process.platform === "win32") return;
  pour("node", "26.0.0");
  const real = keg("node", "26.0.0"), link = join(brew, "opt", "node");
  const refused = (why: string) => onMac(() => { assert.equal(homebrewNode(real), undefined, why); assert.equal(startLineNode(real), real, why); });
  chmodSync(real, 0o775); refused("the group can write it");
  chmodSync(real, 0o757); refused("everybody can write it");
  chmodSync(real, 0o755);
  rmSync(link); refused("no link");
  symlinkSync(join("..", "Cellar", "node@22", "22.4.0"), link); refused("another formula");
  rmSync(link); mkdirSync(join(root, "away", "bin"), { recursive: true }); writeFileSync(join(root, "away", "bin", "node"), "x"); symlinkSync(join(root, "away"), link); refused("outside Homebrew");
  rmSync(link); symlinkSync(join("..", "Cellar", "node", "27.0.0"), link); refused("a version that isn't there");
  pour("node", "26.0.0");
  assert.equal(onMac(() => homebrewNode(real)), fixed("node"), "control");
});

await cell("one installation: a start line with Homebrew's fixed path and one with the version's folder are the same, another formula or entry isn't", () => {
  if (process.platform === "win32") return;
  pour("node", "26.0.0"); pour("node@22", "22.4.0");
  const wrapper = join(root, "cli", "dist", "daemon-cwd.js"), unitPath = join(root, "brew.plist");
  writeFileSync(wrapper, "x");
  const same = (recorded: string, now: string, cli = entry) => {
    const source = `<key>ProgramArguments</key><array>${[recorded, "--max-semi-space-size=1", wrapper, root, "daemon", "serve"].map(arg => `<string>${arg}</string>`).join("")}</array>`;
    writeFileSync(unitPath, source);
    const receipt: UnitReceipt = { v: 1, mechanism: "launchd-agent", unit: "ai.cotal.daemon", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: "2026-12-28T00:00:00Z" };
    return onMac(() => recordedSourceIdentity(receipt, "launchd-agent", [now, cli, "daemon", "serve"]).same);
  };
  const real = keg("node", "26.0.0");
  assert.equal(same(fixed("node"), real), true);
  assert.equal(same(real, fixed("node")), true);
  assert.equal(same(fixed("node"), fixed("node")), true);
  assert.equal(same(fixed("node"), fixed("node@22")), false, "another formula");
  assert.equal(same(fixed("node"), node), false, "another Node.js");
  assert.equal(same(fixed("node"), real, node), false, "another entry");
  assert.equal(same(keg("node", "24.9.0"), fixed("node")), false, "a folder that is gone still asks for the repair");
});

await cell("the service and its Managers go on with the fixed path that launchd started them through, and nothing else does", () => {
  if (process.platform === "win32") return;
  pour("node", "26.0.0", process.execPath);
  const real = keg("node", "26.0.0"), script = `Object.defineProperty(process, "platform", { value: "darwin" });
    const { keepHomebrewNode } = await import(process.argv[1]);
    keepHomebrewNode(JSON.parse(process.argv[2]), process.argv[3] === "launchd");
    console.log(process.execPath);`;
  const kept = (program: string, words: string[], by = "launchd") => {
    const run = spawnSync(program, ["--import", "tsx", "--input-type=module", "-e", script, new URL("../daemon/homebrew-node.ts", import.meta.url).href, JSON.stringify(words), by], { encoding: "utf8", cwd: join(import.meta.dirname, ".."), timeout: 60_000, windowsHide: true });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  assert.equal(kept(fixed("node"), ["daemon", "serve"]), fixed("node"));
  assert.equal(kept(fixed("node"), ["__machine-manager", "--space", "s"]), fixed("node"));
  assert.equal(kept(fixed("node"), ["daemon", "status"]), real, "a command keeps Node's own path");
  assert.equal(kept(fixed("node"), ["daemon", "serve"], "shell"), real, "so does a start that isn't launchd's");
  assert.equal(kept(real, ["daemon", "serve"]), real, "and a service whose start line names the version's folder");
});

const task = (argv: string[]) => renderScheduledTask({ sid: "S-1-5-21-1-2-3-1001", argv, workingDirectory: "C:\\Users\\a" }).bytes;

await cell("a Windows task: the app's launcher alone, and a command line install's program and script", () => {
  assert.deepEqual(recordedTaskFiles(task(["C:\\Users\\a\\AppData\\Local\\Cotal\\cotal-desktop.exe", "--daemon"])), ["C:\\Users\\a\\AppData\\Local\\Cotal\\cotal-desktop.exe"]);
  assert.deepEqual(recordedTaskFiles(task(["C:\\Program Files\\nodejs\\node.exe", "--max-semi-space-size=1", "C:\\npm\\node_modules\\cotal-ai\\dist\\cotal.js", "daemon", "serve"])),
    ["C:\\Program Files\\nodejs\\node.exe", "C:\\npm\\node_modules\\cotal-ai\\dist\\daemon-native.js"], "the script the task really runs is the native one, not the CLI entry");
  assert.deepEqual(recordedTaskFiles(task(["C:\\Program Files\\nodejs\\node.exe", "C:\\npm\\cotal.js", "daemon", "serve", "--daemon-home", "C:\\h\\"])),
    ["C:\\Program Files\\nodejs\\node.exe", "C:\\npm\\daemon-native.js"], "a daemon home option does not change what is read");
});

await cell("a Windows task is judged by those files, with a path that is not there gone", () => {
  // The task's paths are Windows paths, which mean nothing on another system.
  if (process.platform !== "win32") return;
  const files = recordedTaskFiles(task([node, "--max-semi-space-size=1", entry, "daemon", "serve"]));
  assert.equal(files.length, 2);
  assert.equal(programsState(files), "gone", "the task runs daemon-native.js, which is not beside the entry here");
  writeFileSync(files[1]!, "x");
  assert.equal(programsState(files), "there");
  rmSync(files[1]!);
});

const state = (name: string) => ({ state: join(root, name) });
function record(name: string, executable: string, cli: string): { state: string } {
  const paths = state(name), source = unit(executable, cli), unitPath = join(root, name, "cotal-daemon.service");
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  writeFileSync(unitPath, source, { mode: 0o600 });
  writeReceipt(paths, { v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: "2026-12-28T00:00:00Z" });
  return paths;
}

await cell("the record says removed only for a runtime that is there and a package that is gone from a folder that is still there", () => {
  if (process.platform !== "linux") return;
  lay();
  const paths = record("rec-a", node, program);
  assert.equal(recordedPackageRemoved(paths), false, "there");
  take();
  assert.equal(recordedPackageRemoved(paths), true, "removed");
  const recordedUnit = join(paths.state, "cotal-daemon.service");
  writeFileSync(recordedUnit, unit(node, program) + "# changed since install\n");
  assert.equal(recordedPackageRemoved(paths), false, "a readable but changed unit no longer proves removal");
  const runtimeGone = record("rec-b", join(root, "no-node"), program);
  assert.equal(recordedPackageRemoved(runtimeGone), false, "the runtime goes with the app and a shell installation, so nothing says that a package was removed");
  const elsewhere = record("rec-c", node, join(root, "other", "dist", "cotal.js"));
  assert.equal(recordedPackageRemoved(elsewhere), false, "a copy that is not under node_modules is asked about");
  assert.equal(recordedPackageRemoved({ state: join(root, "nothing-recorded") }), false, "no record");
});

await cell("on a Mac a LaunchAgent's record says removed under the same conditions", () => {
  if (process.platform !== "darwin") return;
  const agent = (name: string, executable: string, cli: string): { state: string } => {
    const paths = state(name), unitPath = join(root, name, "ai.cotal.daemon.plist");
    const { text } = renderLaunchAgent({ label: "ai.cotal.daemon", argv: [executable, "--max-semi-space-size=1", cli, "daemon", "serve"], searchPath: "/usr/bin", workingDirectory: root, logPath: join(root, "daemon.log") });
    // The renderer names the start file of the installation that runs it, here this checkout's.
    const source = text.replace(/<string>[^<]*daemon-cwd\.js<\/string>/, `<string>${join(dirname(cli), "daemon-cwd.js")}</string>`);
    assert.ok(source.includes(join(dirname(cli), "daemon-cwd.js")), "the record names the start file of that package");
    mkdirSync(paths.state, { recursive: true, mode: 0o700 });
    writeFileSync(unitPath, source, { mode: 0o600 });
    writeReceipt(paths, { v: 1, mechanism: "launchd-agent", unit: "ai.cotal.daemon", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: "2027-01-01T00:00:00Z" });
    return paths;
  };
  lay();
  const paths = agent("mac-a", node, program);
  assert.equal(recordedPackageRemoved(paths), false, "there");
  take();
  assert.equal(recordedPackageRemoved(paths), true, "removed");
  const retired = join(modules, ".cotal-ai-Ab12Cd34");
  mkdirSync(retired); writeFileSync(join(retired, "package.json"), "{}");
  assert.equal(recordedPackageRemoved(paths), false, "npm is replacing it");
  rmSync(retired, { recursive: true });
  assert.equal(recordedPackageRemoved(agent("mac-b", join(root, "no-node"), program)), false, "its Node.js is gone too");
  assert.equal(recordedPackageRemoved(agent("mac-c", node, join(root, "Cotal.app", "Contents", "Resources", "runtime", "dist", "cotal.js"))), false, "an app that was moved or removed is asked about");
  writeFileSync(join(root, "mac-a", "ai.cotal.daemon.plist"), "<!-- changed -->", { flag: "a" });
  assert.equal(recordedPackageRemoved(paths), false, "a changed file proves nothing");
});

await cell("a receipt for a different native mechanism does not prove removal", () => {
  take(); mkdirSync(modules, { recursive: true });
  if (process.platform !== "linux") {
    assert.equal(recordedPackageRemoved(record("foreign-mechanism", node, program)), false);
  } else {
    const paths = record("foreign-mechanism", node, program);
    const unitPath = join(paths.state, "cotal-daemon.service");
    // The script the task really runs. The renderer turns a CLI entry into a Windows path, which no other system can look up.
    const script = join(packageDir, "dist", "daemon-native.js");
    const bytes = task([node, script, "daemon", "serve"]);
    assert.deepEqual(recordedTaskFiles(bytes), [node, script]);
    assert.equal(packageRemoved(script), "gone", "read as a task's, these files would say removed");
    writeFileSync(unitPath, bytes);
    writeReceipt(paths, { v: 1, mechanism: "scheduled-task", unit: "cotal-daemon", unitPath, unitSha256: createHash("sha256").update(bytes).digest("hex"), installedAt: "2026-12-28T00:00:00Z" });
    assert.equal(recordedPackageRemoved(paths), false);
  }
});

const other = (more: Record<string, unknown> = {}): RepairProbe["service"] => ({ kind: "other", installed: "/opt/cotal", entry: "/opt/cotal/dist/cotal.js", ...more }) as RepairProbe["service"];
const owner = (probe: Partial<RepairProbe>) => planFrom({ status: undefined, statusUnknown: false, service: other(), ...probe }, VERSION).steps.find(item => item.step === "service-owner")!;

await cell("the plan moves a program that is not found with the person's yes, and calls it removed only when the package was removed", () => {
  const notFound = owner({ service: other({ missing: true }) });
  assert.equal(notFound.outcome, "fix"); assert.equal(notFound.consent, "takeover"); assert.equal(notFound.removed, undefined, "an ejected disk image is asked about, as today");
  const removed = owner({ service: other({ missing: true, removed: true }) });
  assert.equal(removed.consent, "takeover"); assert.equal(removed.removed, true);
  assert.equal(owner({ service: other({ missing: true, removed: true }), statusUnknown: true }).removed, undefined);
  assert.equal(owner({ service: other({ missing: true, removed: true }), status: {} as NonNullable<RepairProbe["status"]> }).removed, undefined);
  assert.equal(owner({ service: other({ missing: true, removed: true, version: "9.0.0" }) }).removed, true, "a newer version that can't run is moved too");
  for (const service of [other(), other({ version: "2.3.0" })]) assert.equal(owner({ service }).removed, undefined, "a program that is there is never removed");
});

await cell("a program that is there keeps the version guard, and an older copy moves with consent as before", () => {
  assert.equal(owner({ service: other() }).outcome, "cannot");
  assert.equal(owner({ service: other({ version: "9.0.0" }) }).outcome, "cannot");
  assert.equal(owner({ service: other({ version: "2.3.0" }) }).consent, "takeover");
});

await cell("a temporary copy of this app refuses first, also when the other package was removed", () => {
  const step = owner({ thisTemporary: true, service: other({ missing: true, removed: true }) });
  assert.equal(step.outcome, "cannot"); assert.equal(step.action, "move"); assert.equal(step.removed, undefined);
});

await cell("the plan names agents that stop, and an inventory that can't be read is not an empty one", () => {
  const unknown = owner({ service: other({ missing: true, removed: true }), offlineAgents: null });
  assert.equal(unknown.agentsUnknown, true);
  const none = owner({ service: other({ missing: true, removed: true }), offlineAgents: [] });
  assert.deepEqual(none.agents, []); assert.equal(none.agentsUnknown, undefined);
});

await cell("the sentence after a move names what was done, that the choices stayed and the way back, and a move of another kind keeps its words", () => {
  const said = movedSaid(true, 1);
  assert.equal(said, "The copy of Cotal that ran the background service was removed, so this app runs it now. 1 space was kept. Your settings stay as they were. If you don't want that, choose Remove under Background service in Settings.");
  assert.equal(movedSaid(false, 1), "This app now runs the background service. 1 space was kept.", "as before");
  assert.equal(movedSaid(false, 2, " acme is held."), "This app now runs the background service. 2 spaces were kept. acme is held.");
  assert.equal(movedSaid(true, 0), said.replace("1 space was kept.", "Your spaces were kept."), "a service that didn't answer named none, and none is lost");
});

const launchd = (...lines: string[]) => `gui/501/ai.cotal.manager = {\n${lines.map((line) => `\t${line}\n`).join("")}}\n`;

await cell("an agent host that the system refused to load has ended, and one that launchd may still start has not", () => {
  // These are the lines that macOS 26 prints.
  assert.equal(didExit(launchd("state = not running", "runs = 1", "successive crashes = 1", "last exit reason = OS_REASON_DYLD")), true, "a library is missing");
  assert.equal(didExit(launchd("state = not running", "runs = 1", "last exit code = 3")), true);
  assert.equal(didExit(launchd("state = not running", "runs = 1", "last terminating signal = Abort trap: 6")), true);
  assert.equal(didExit(launchd("state = not running", "runs = 0", "last exit code = (never exited)")), false);
  assert.equal(didExit(launchd("state = running", "runs = 2", "pid = 4711", "last exit reason = OS_REASON_DYLD")), false, "it runs again");
  assert.equal(didExit(launchd("state = spawn scheduled", "runs = 1", "last exit code = 78: EX_CONFIG")), false, "launchd starts it once its program is there");
});

await cell("an update starts an older service again only when every agent host of it has ended before it reported", async () => {
  const host = (space: string, more: Partial<HostedManager> = {}): HostedManager => ({ space, state: "starting", restarts: 0, unitUnconfirmedSince: 1, ...more });
  const ended = async () => true;
  assert.equal(await onlyUnstartedHosts([host("one"), host("two")], ended), true);
  assert.equal(await onlyUnstartedHosts([host("one"), host("off", { state: "stopped", unitUnconfirmedSince: undefined })], ended), true);
  assert.equal(await onlyUnstartedHosts([], ended), false, "nothing waits");
  assert.equal(await onlyUnstartedHosts([host("one"), host("live", { state: "answering", pid: 4711, unitUnconfirmedSince: undefined })], ended), false, "one runs");
  assert.equal(await onlyUnstartedHosts([host("one"), host("new", { unitUnconfirmedSince: undefined })], ended), false, "one is starting");
  assert.equal(await onlyUnstartedHosts([host("one"), host("two")], async (space) => space === "one"), false, "one may still start");
  assert.equal(await onlyUnstartedHosts([host("one")], async () => { throw new Error("launchd didn't answer"); }), false, "it can't be told");
});

await cell("a host without a record of a launch has ended, and the service manager isn't asked", async () => {
  const state = join(root, "no-record"), paths = { state, dir: root, socket: join(root, "d.sock"), lock: join(state, "daemon.lock") };
  mkdirSync(state);
  assert.equal(await findManagerUnit(state, "one", paths, false), undefined);
});

rmSync(root, { recursive: true, force: true });
if (failed.length) { console.log(`${failed.length} of ${cells} cells failed`); process.exit(1); }
console.log(`${cells} cells`);
