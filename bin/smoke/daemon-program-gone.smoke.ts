/** A service whose program is gone: the three answers (gone, there, can't be read) for a systemd unit, a LaunchAgent and a Windows task, when a
 *  package counts as removed and not merely not found, and what the plan does with it. Needs no service manager, so it runs on every system. */
import "@cotal-ai/smoke-kit";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { missingLaunchAgentProgram, renderLaunchAgent } from "../daemon/install-darwin.js";
import { missingSystemdProgram } from "../daemon/install-linux-repair.js";
import { recordedTaskFiles } from "../daemon/install-identity.js";
import { packageRemoved, programsState, programState } from "../daemon/program-state.js";
import { recordedPackageRemoved } from "../daemon/recorded-program.js";
import { renderScheduledTask } from "../daemon/install-win32.js";
import { createHash } from "node:crypto";
import { movedSaid, planFrom, type RepairProbe } from "../daemon/repair.js";
import { writeReceipt } from "../daemon/install-receipt.js";
import type { UnitReceipt } from "../daemon/install.js";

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

rmSync(root, { recursive: true, force: true });
if (failed.length) { console.log(`${failed.length} of ${cells} cells failed`); process.exit(1); }
console.log(`${cells} cells`);
