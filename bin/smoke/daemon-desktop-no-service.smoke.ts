/** The desktop bridge's refusal when no service answers: a status read marks installed false only when install's own presence check finds no service. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { runDesktopBridge } from "../daemon/desktop.js";
import { daemonUnitName, EndpointRefusal, type DaemonPaths } from "../daemon/endpoint.js";
import { writeReceipt } from "../daemon/install-receipt.js";

if (process.platform !== "linux") skipSuite("daemon-desktop-no-service: Linux runtime folder and systemd user manager only");
const root = mkdtempSync(join(tmpdir(), "cotal-no-service-"));
const fixture = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
const savedPath = process.env.PATH, savedFixture = process.env.DAEMON_UNIT_FIXTURE;
// The shipped lock, loaded in a child that holds it: acquireLock from @cotal-ai/core, as install.ts takes its locks.
const core = import.meta.resolve("@cotal-ai/core");

type Setup = {
  receipt?: boolean; stoppedByYou?: boolean; unitFile?: boolean; parked?: boolean; unitFolderUnreadable?: boolean;
  loaded?: boolean; unitReadFails?: boolean; pause?: boolean; managerKnows?: boolean;
};

/**
 * A daemon home of its own, whose runtime folder does not exist, so no daemon answers and every read is NOT_RUNNING. The shared
 * systemd fixture answers `systemctl --user show-environment` with this row's own config folder, so the unit folder install
 * uses is `<row>/config/systemd/user`, and the unit is the one install names for this daemon home. Unless the row says the unit
 * is loaded, `observeMissingUnit` makes the fixture read LoadState `not-found` while no unit file exists; a row whose unit read
 * fails leaves the unit out of the fixture's list, so it refuses the read. `recordLoadState` makes the fixture log each LoadState
 * read with its answer. With `managerKnows`, the fixture's user manager knows the unit while `<row>/manager-knows` exists, with no
 * unit file. The home is the row's own, so no account outside the row is read.
 */
function home(name: string, setup: Setup): { paths: DaemonPaths; home: string; unitFolder: string } {
  const dir = join(root, name), state = join(dir, "daemon"), config = join(dir, "config"), unitFolder = join(config, "systemd", "user");
  for (const folder of [state, unitFolder, join(dir, "native")]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const unit = daemonUnitName(dir), unitPath = join(unitFolder, unit);
  writeFileSync(join(dir, "context.json"), JSON.stringify({ home: dir, config, calls: join(dir, "calls.jsonl"),
    units: setup.unitReadFails ? [] : [unit], recordLoadState: true, ...(setup.loaded ? {} : { observeMissingUnit: true }),
    ...(setup.pause ? { pauseLoadState: join(dir, "pause") } : {}), ...(setup.managerKnows ? { managerKnows: join(dir, "manager-knows") } : {}) }), { mode: 0o600 });
  writeFileSync(join(dir, "native", "systemctl"), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  if (setup.receipt) writeReceipt({ state }, { v: 1, unit, unitPath, unitSha256: "0".repeat(64), installedAt: "2026-12-01T00:00:00.000Z" });
  if (setup.stoppedByYou) writeFileSync(join(state, "service-stopped-by-you"), "stopped\n", { mode: 0o600 });
  if (setup.unitFile) writeFileSync(unitPath, "[Unit]\n", { mode: 0o600 });
  if (setup.parked) writeFileSync(join(state, "service-startup-recovery.json"), "{}\n", { mode: 0o600 });
  const runtime = join(dir, "rt");
  return { paths: { dir: runtime, socket: join(runtime, "daemon.sock"), state, lock: join(state, "daemon.lock") }, home: dir, unitFolder };
}

/**
 * A second process for a paused row, started before the bridge's read. The bridge's LoadState read blocks this process, so the
 * second one acts on its own: once the read is waiting, it does `act` (take a lock with the shipped acquireLock, write the unit
 * file and the receipt, or make the user manager know the unit by writing `managerKnows`), optionally releases the lock, and then
 * lets the read answer. It holds anything it still holds until it is stopped.
 */
function during(target: { home: string }, act: { lock?: string; writeUnit?: string; writeReceipt?: string; release?: boolean; managerKnows?: string }): ChildProcess {
  const pause = join(target.home, "pause");
  const receipt = act.writeReceipt === undefined ? undefined
    : JSON.stringify({ v: 1, unit: daemonUnitName(target.home), unitPath: act.writeUnit ?? "", unitSha256: "0".repeat(64), installedAt: "2026-12-01T00:00:00.000Z" });
  const script = `
    import { existsSync, writeFileSync } from "node:fs";
    const { acquireLock } = await import(${JSON.stringify(core)});
    const until = Date.now() + 2500;
    while (!existsSync(${JSON.stringify(`${pause}.waiting`)})) { if (Date.now() > until) process.exit(3); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); }
    const held = ${act.lock ? `acquireLock(${JSON.stringify(act.lock)}, { waitMs: 0 })` : "undefined"};
    ${act.writeUnit ? `writeFileSync(${JSON.stringify(act.writeUnit)}, "[Unit]\\n", { mode: 0o600 });` : ""}
    ${act.writeReceipt ? `writeFileSync(${JSON.stringify(act.writeReceipt)}, ${JSON.stringify(`${receipt}
`)}, { mode: 0o600 });` : ""}
    ${act.managerKnows ? `writeFileSync(${JSON.stringify(act.managerKnows)}, "known\\n");` : ""}
    ${act.release ? "held?.release();" : ""}
    writeFileSync(${JSON.stringify(`${pause}.go`)}, "go\\n");
    console.log("done");
    setInterval(() => {}, 1000);`;
  return spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: ["ignore", "pipe", "inherit"] });
}

/** Whether the second process finished its part: it prints "done" once it has let the read answer. */
async function finished(child: ChildProcess): Promise<boolean> {
  return await new Promise<boolean>(resolve => {
    let text = "";
    child.stdout!.on("data", chunk => { text += String(chunk); if (text.includes("done")) resolve(true); });
    child.once("exit", () => resolve(text.includes("done")));
    setTimeout(() => resolve(text.includes("done")), 3000);
  });
}

/** A lock file's identity, so a cell can tell it was left alone: absent, or the same inode and modification time. */
function lockMark(path: string): string {
  const stat = statSync(path, { throwIfNoEntry: false });
  return stat ? `${stat.ino}:${stat.mtimeMs}` : "absent";
}

/** A child process that takes `path` with the shipped acquireLock and holds it until it is killed. Resolves once the lock is held. */
async function holdLock(path: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `const { acquireLock } = await import(${JSON.stringify(core)}); acquireLock(${JSON.stringify(path)}, { waitMs: 0 }); console.log("held"); setInterval(() => {}, 1000);`],
  { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", chunk => { if (String(chunk).includes("held")) resolve(); });
    child.once("exit", code => reject(new Error(`the lock holder exited ${code}`)));
  });
  return child;
}
async function stop(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

const LOCK_NAMES = ["service-repair.lock", "service-startup-recovery.lock"];
/** Watch `folder` (inotify, through fs.watch) while `run` runs and for 200 ms after, and return every event whose file name starts
 *  with one of the two lock names, so a lock's own file, its `.tmp` publish file and its `.reclaim` sentinel all count. */
async function lockEvents<T>(folder: string, run: () => Promise<T>): Promise<{ result: T; events: string[] }> {
  const events: string[] = [];
  const watcher = watch(folder, (kind, file) => { if (file && LOCK_NAMES.some(name => String(file).startsWith(name))) events.push(`${kind}:${file}`); });
  try {
    const result = await run();
    await new Promise(resolve => setTimeout(resolve, 200));
    return { result, events };
  } finally { watcher.close(); }
}

/** What the row's fixture answered to each LoadState read, in order. */
function loadStates(target: { home: string }): string[] {
  const calls = join(target.home, "calls.jsonl");
  if (!existsSync(calls)) return [];
  return readFileSync(calls, "utf8").trim().split("\n").filter(Boolean)
    .map(line => JSON.parse(line) as { loadState?: string }).flatMap(row => row.loadState === undefined ? [] : [row.loadState]);
}

/** One request through the bridge, with this row's fixture first on PATH and this row's daemon home. */
async function ask(request: object, target: { paths: DaemonPaths; home: string } | (() => never)): Promise<{ code?: string; message?: string; detail?: unknown }> {
  const output = new PassThrough();
  let text = "";
  output.on("data", chunk => { text += String(chunk); });
  if (typeof target !== "function") {
    process.env.PATH = `${join(target.home, "native")}:${savedPath}`;
    process.env.DAEMON_UNIT_FIXTURE = join(target.home, "context.json");
  }
  try {
    await runDesktopBridge({ version: "0.0.0", resolveTarget: typeof target === "function" ? target : () => ({ paths: target.paths, home: target.home }), input: Readable.from([`${JSON.stringify(request)}\n`]), output });
  } finally {
    process.env.PATH = savedPath;
    if (savedFixture === undefined) delete process.env.DAEMON_UNIT_FIXTURE; else process.env.DAEMON_UNIT_FIXTURE = savedFixture;
  }
  const frames = text.trim().split("\n").map(line => JSON.parse(line) as { ok?: boolean; error?: { code?: string; message?: string; detail?: unknown } });
  assert.equal(frames.length, 1, "one reply");
  assert.equal(frames[0]!.ok, false);
  return frames[0]!.error ?? {};
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const notRunning = (reply: { code?: string; detail?: unknown }, detail: unknown) => reply.code === "NOT_RUNNING" && same(reply.detail, detail);
try {
  const unreadable = home("unit-folder-unreadable", {});
  chmodSync(unreadable.unitFolder, 0o000);
  const noneHome = home("none", {});
  const absent = await ask({ op: "status" }, noneHome);
  const installed = await ask({ op: "status" }, home("recorded", { receipt: true }));
  const byYou = await ask({ op: "status" }, home("stopped", { receipt: true, stoppedByYou: true }));
  const unresolved = await ask({ op: "status" }, () => { throw new EndpointRefusal("NOT_RUNNING", "no daemon home could be resolved"); });
  const named = await ask({ op: "name" }, home("named", {}));
  const unitPresentHome = home("unit-present", { unitFile: true }), parkedHome = home("parked", { parked: true });
  const unitPresent = await ask({ op: "status" }, unitPresentHome);
  const parked = await ask({ op: "status" }, parkedHome);
  const folderUnreadable = await ask({ op: "status" }, unreadable);
  chmodSync(unreadable.unitFolder, 0o700);
  const loadedHome = home("unit-loaded", { loaded: true });
  const loaded = await ask({ op: "status" }, loadedHome);
  const repairHome = home("repair-lock", {});
  const repairHolder = await holdLock(join(repairHome.paths.state, "service-repair.lock"));
  const repairHeld = await ask({ op: "status" }, repairHome).finally(() => stop(repairHolder));
  const readFailsHome = home("unit-read-fails", { unitReadFails: true });
  const readFails = await ask({ op: "status" }, readFailsHome);
  const recoveryHome = home("recovery-lock", {});
  const recoveryLock = join(recoveryHome.paths.state, "service-startup-recovery.lock");
  const recoveryHolder = await holdLock(recoveryLock);
  const recoveryHeld = await ask({ op: "status" }, recoveryHome);
  const recoveryHeldReads = loadStates(recoveryHome);
  await stop(recoveryHolder);
  const staleLeft = existsSync(recoveryLock);
  const recoveryStale = await ask({ op: "status" }, recoveryHome);
  const recoveryStaleReads = loadStates(recoveryHome).slice(recoveryHeldReads.length);

  // The paused rows: the LoadState read waits while a second process changes the state, then answers not-found.
  const pausedRow = async (name: string, act: (state: string, unitPath: string) => Parameters<typeof during>[1], setup: Setup = {}) => {
    const target = home(name, { ...setup, pause: true });
    const child = during(target, act(target.paths.state, join(target.unitFolder, daemonUnitName(target.home))));
    const done = finished(child);
    const reply = await ask({ op: "status" }, target);
    const ran = await done;
    await stop(child);
    return { reply, ran, reads: loadStates(target) };
  };
  const installHolding = await pausedRow("concurrent-install-holding", (state, unitPath) => ({ lock: join(state, "service-repair.lock"), writeUnit: unitPath, writeReceipt: join(state, "service-unit.json") }));
  const installReleased = await pausedRow("concurrent-install-released", (state, unitPath) => ({ lock: join(state, "service-repair.lock"), writeUnit: unitPath, writeReceipt: join(state, "service-unit.json"), release: true }));
  const recoveryDuring = await pausedRow("recovery-lock-during-read", state => ({ lock: join(state, "service-startup-recovery.lock") }));
  const managerDuring = await pausedRow("manager-unit-during-read", () => ({ managerKnows: join(root, "manager-unit-during-read", "manager-knows") }), { managerKnows: true });
  const quietHome = home("paused-nothing-changes", { pause: true });
  const quietLocks = LOCK_NAMES.map(name => join(quietHome.paths.state, name));
  const quietBefore = quietLocks.map(lockMark);
  const quietChild = during(quietHome, {});
  const quietDone = finished(quietChild);
  const { result: quiet, events: quietEvents } = await lockEvents(quietHome.paths.state, () => ask({ op: "status" }, quietHome));
  const quietRan = await quietDone;
  await stop(quietChild);
  const quietAfter = quietLocks.map(lockMark);
  // The watch's control: the same watch sees a lock taken by the shipped acquireLock in another process.
  const takenHome = home("lock-watch-sees-a-take", {});
  const { events: takenEvents } = await lockEvents(takenHome.paths.state, async () => { await stop(await holdLock(join(takenHome.paths.state, "service-repair.lock"))); });
  const rows = [
    ["status_no_receipt", notRunning(absent, { installed: false }) && same(loadStates(noneHome), ["not-found", "not-found"])
      && absent.message === "The background service is not running on this computer. Choose Start service to set it up and start it."],
    ["status_receipt", notRunning(installed, { installed: true }) && notRunning(byYou, { installed: true, stopped: "by-you" })],
    ["target_unresolved", notRunning(unresolved, undefined)],
    ["name_no_receipt", notRunning(named, undefined)],
    ["unit_present", notRunning(unitPresent, undefined) && same(loadStates(unitPresentHome), [])],
    ["parked_receipt", notRunning(parked, undefined) && same(loadStates(parkedHome), [])],
    ["unit_folder_unreadable", notRunning(folderUnreadable, undefined) && same(loadStates(unreadable), [])],
    ["unit_loaded", notRunning(loaded, undefined) && same(loadStates(loadedHome), ["loaded"])],
    ["repair_lock_held", notRunning(repairHeld, undefined) && same(loadStates(repairHome), [])],
    ["load_state_read_fails", notRunning(readFails, undefined) && same(loadStates(readFailsHome), ["failed"])],
    ["recovery_lock_held", notRunning(recoveryHeld, undefined) && same(recoveryHeldReads, [])],
    ["recovery_lock_stale", staleLeft && notRunning(recoveryStale, { installed: false }) && same(recoveryStaleReads, ["not-found", "not-found"])],
    ["concurrent_install_holding", installHolding.ran && notRunning(installHolding.reply, undefined) && same(installHolding.reads, ["not-found"])],
    ["concurrent_install_released", installReleased.ran && notRunning(installReleased.reply, undefined) && same(installReleased.reads, ["not-found"])],
    ["recovery_lock_during_read", recoveryDuring.ran && notRunning(recoveryDuring.reply, undefined) && same(recoveryDuring.reads, ["not-found"])],
    ["paused_read_nothing_changes", quietRan && notRunning(quiet, { installed: false }) && same(loadStates(quietHome), ["not-found", "not-found"])],
    ["no_lock_file_touched", same(quietEvents, []) && same(quietBefore, ["absent", "absent"]) && same(quietAfter, quietBefore)],
    ["manager_unit_during_read", managerDuring.ran && notRunning(managerDuring.reply, undefined) && same(managerDuring.reads, ["not-found", "loaded"])],
    ["lock_watch_sees_a_take", takenEvents.some(event => event.endsWith(":service-repair.lock"))],
  ] as const;
  const wrong = rows.filter(([, ok]) => !ok).map(([label]) => label);
  console.log(`  COUNT bridge_no_service rows=${rows.length} wrong=${wrong.length}${wrong.map(label => ` ${label}`).join("")}`);
  for (const [label, reply] of [["status_no_receipt", absent], ["status_receipt", installed], ["status_stopped_by_you", byYou], ["target_unresolved", unresolved],
    ["name_no_receipt", named], ["unit_present", unitPresent], ["parked_receipt", parked], ["unit_folder_unreadable", folderUnreadable], ["unit_loaded", loaded],
    ["repair_lock_held", repairHeld], ["load_state_read_fails", readFails], ["recovery_lock_held", recoveryHeld], ["recovery_lock_stale", recoveryStale],
    ["concurrent_install_holding", installHolding.reply], ["concurrent_install_released", installReleased.reply], ["recovery_lock_during_read", recoveryDuring.reply],
    ["paused_read_nothing_changes", quiet], ["manager_unit_during_read", managerDuring.reply]] as const) {
    console.log(`  ${label}: ${JSON.stringify(reply)}`);
  }
  console.log(`  stale recovery lock file left: ${staleLeft}`);
  console.log(`  PAUSED ran holding=${installHolding.ran} released=${installReleased.ran} recovery=${recoveryDuring.ran} manager=${managerDuring.ran} quiet=${quietRan}; quiet locks before=${quietBefore.join(",")} after=${quietAfter.join(",")}`);
  console.log(`  WATCH quiet events=${quietEvents.length}${quietEvents.map(event => ` ${event}`).join("")}; control events=${takenEvents.length}${takenEvents.map(event => ` ${event}`).join("")}`);
  for (const [label, reads] of [["status_no_receipt", loadStates(noneHome)], ["unit_present", loadStates(unitPresentHome)], ["parked_receipt", loadStates(parkedHome)],
    ["unit_folder_unreadable", loadStates(unreadable)], ["unit_loaded", loadStates(loadedHome)], ["repair_lock_held", loadStates(repairHome)],
    ["load_state_read_fails", loadStates(readFailsHome)], ["recovery_lock_held", recoveryHeldReads], ["recovery_lock_stale", recoveryStaleReads],
    ["concurrent_install_holding", installHolding.reads], ["concurrent_install_released", installReleased.reads], ["recovery_lock_during_read", recoveryDuring.reads],
    ["paused_read_nothing_changes", loadStates(quietHome)], ["manager_unit_during_read", managerDuring.reads]] as const) {
    console.log(`  LOADSTATE ${label} reads=${reads.length}${reads.map(answer => ` ${answer}`).join("")}`);
  }
  assert.deepEqual({ rows: rows.length, wrong }, { rows: 19, wrong: [] });
  console.log("daemon-desktop-no-service: passed");
} finally { rmSync(root, { recursive: true, force: true }); }
