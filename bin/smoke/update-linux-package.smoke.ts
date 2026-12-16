/**
 * HELD OUT of the gate: no package script and no ci-suites.d fragment names this file. The start half's cells (K0 to A2, P5) read
 * green since the start half; R7 and R9 read RED until the result half, and the file moves into the gate with that commit.
 *
 * On a Linux install that came from the desktop package, `cotal update --self` updates that installation through the system updater
 * the desktop's Update button and the automatic trigger use, and does not refuse.
 *
 * Today `update --self` meets `desktop-runtime.json` at the CLI's package root and ends in a refusal (update.ts, the `if` after the
 * `--check` line). So on a package-owned layout it never calls `systemctl`.
 *
 * Every claim here is made through the real `cotal.js` of the built CLI, in a process of its own, over a scratch tree. The tree has
 * three layouts: a package-owned one (the bundled runtime with `desktop-runtime.json`, and beside it `package-format` and
 * `package-update`, as `/usr/lib/Cotal` holds them), a desktop bundle with no `package-update`, and an npm install. `systemctl` is a
 * stand-in found first on PATH. It records every call, answers `ActiveState` with `inactive`, ends a `start` with the exit status the
 * cell chose, and exits 1 for any other call. At a `start` it also writes what the Cotal home held at that moment.
 *
 * What this file does NOT put to the code: the receipt. The receipt is read from a fixed system path that an unprivileged account
 * cannot create, so the cells that need a receipt run as root in a container and are not here. With no receipt on this host, a start
 * that exits 0 is a start that wrote nothing (the `not-started` outcome).
 *
 * Cells:
 *  K0  control: an npm layout never starts the unit;
 *  K1  control: a desktop bundle with no `package-update` never starts the unit;
 *  P1  RED: a package-owned layout starts the unit once, in install mode, with exactly `--system --no-ask-password start
 *      cotal-package-update@install.service`, as the first call that names the updater's unit (the CLI's own reads of the user instance
 *      reach the same stand-in, and are counted apart);
 *  P2  at that first start the Cotal home holds no update-attempt, update-recovery or recovery-observation record. It reads NOT
 *      REACHED while no start is made, so it is not a second reading of the refusal; it turns red only if a start is made after one of
 *      the records was written;
 *  P3  a refused start (exit 1) ends in failure and writes none of the three records. NOT REACHED while no start is made, for the
 *      same reason; it turns red only if a start is made and then a record is written or the run ends in success;
 *  P4  a start that exits 0 on a host with no receipt ends in failure and writes none of the three records. NOT REACHED while no
 *      start is made, or where this host has the system updater's state directory;
 *  V1-V3 the unit's own definition decides whether this installation is the one the unit updates: the entry reads the unit's ExecStart
 *      through systemctl and requires its worker path to equal the realpath of its sibling package-update. A different path, an empty
 *      answer and a failed read each mean no start, a non-zero exit and no update record. They read NOT REACHED while the entry never
 *      reads the unit's definition (today it refuses before any call), and turn red only if a start is made after such an answer;
 *  A1, A2  the two properties an access review reads, over every run: the only units started are the system updater's install and check
 *      instances, always with `--system --no-ask-password`; and the unit's definition was read before any start. Both read NOT REACHED
 *      while no run made a start;
 *  P5  `update --check` on a package-owned layout starts the unit once, in check mode;
 *  R7  RED: when the system updater's install unit is already activating, `update --self` starts nothing, says once that an update is
 *      installing, and waits for that run to leave activating. The stand-in answers activating for its first reads of the unit;
 *  R8  over every run, the entry never calls a package manager (dpkg, apt, apt-get, rpm, dnf): each is a stand-in first on PATH
 *      that records its call. It guards the result half, which reads the worker's record and asks no package manager;
 *  R9  RED: over every run, the start half's placeholder ("its result was not read") is never said. The entry's output is read
 *      for that one fixed phrase and is never printed.
 * A cell whose run did not reach its end, or whose precondition did not hold, is NOT REACHED, counts as neither passed nor failed, and
 * makes the suite exit 1. Every printed line is a fixed label or a count: nothing the CLI printed, no path.
 *
 * Needs the CLI built (`bin/dist`). Run: tsx bin/smoke/update-linux-package.smoke.ts
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") skipSuite("the system updater is Linux only");
if (process.getuid?.() === 0) skipSuite("these cells need an unprivileged account; the receipt cells run as root in a container");

const repo = resolve(import.meta.dirname, "../..");
if (!existsSync(join(repo, "bin/dist/cotal.js"))) {
  console.log("  ✗ FAIL: the CLI is not built");
  process.exit(1);
}

const EXPECTED_CELLS = 15;
const PACKAGE_MANAGERS = ["dpkg", "apt", "apt-get", "rpm", "dnf"];
const PLACEHOLDER = "its result was not read";
const INSTALLING = "A Cotal update is installing.";
const RUN_MS = 90_000;
const STATE_DIRECTORY = "/var/lib/cotal-package-update";
const START_INSTALL = "--system --no-ask-password start cotal-package-update@install.service";
const START_CHECK = "--system --no-ask-password start cotal-package-update@check.service";
const RECORDS = ["update-attempt.json", "update-recovery.json", "update-recovery-observed.json"];
let passed = 0, failed = 0, unreached = 0;
const allRuns: Run[] = [];
const cell = (name: string, ok: boolean): void => { if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`); } };
const notReached = (name: string, why: string): void => { unreached++; console.log(`  NOT REACHED ${name}: ${why}`); };

const root = mkdtempSync(join(tmpdir(), "update-linux-package-"));

/** A copy of the built CLI as an installed runtime at `dir`: its own `dist` and `package.json`, so its package root is `dir`. */
function runtimeAt(dir: string, desktop: boolean): string {
  mkdirSync(dir, { recursive: true });
  cpSync(join(repo, "bin/dist"), join(dir, "dist"), { recursive: true });
  cpSync(join(repo, "bin/package.json"), join(dir, "package.json"));
  symlinkSync(join(repo, "bin/node_modules"), join(dir, "node_modules"));
  if (desktop) writeFileSync(join(dir, "desktop-runtime.json"), "{}");
  return join(dir, "dist/cotal.js");
}

const bundle = join(root, "Cotal");
const bundleEntry = runtimeAt(join(bundle, "runtime"), true);
writeFileSync(join(bundle, "package-format"), "deb\n");
const worker = join(bundle, "package-update");
const npmPrefix = join(root, "npm prefix");
const npmEntry = runtimeAt(join(npmPrefix, "lib/node_modules/cotal-ai"), false);

const tools = join(root, "tools");
mkdirSync(tools);
writeFileSync(join(tools, "systemctl"), [
  "#!/bin/sh",
  "printf '%s\\n' \"$*\" >> \"$STAND_IN_LOG\"",
  "case \"$*\" in",
  "  *\" start \"*) ls -A \"$COTAL_HOME\" > \"$STAND_IN_HOME_AT_START\" 2>&1; exit \"${STAND_IN_START_EXIT:-0}\" ;;",
  "  *ExecStart*) [ \"${STAND_IN_SHOW_EXIT:-0}\" = 0 ] || exit \"$STAND_IN_SHOW_EXIT\"; printf '%s\\n' \"$STAND_IN_EXECSTART\"; exit 0 ;;",
  "  *\"show --property=ActiveState\"*cotal-package-update*)",
  "    n=$(cat \"$STAND_IN_ACTIVE_COUNT\" 2>/dev/null || echo 0); echo $((n + 1)) > \"$STAND_IN_ACTIVE_COUNT\"",
  "    if [ \"$n\" -lt \"${STAND_IN_ACTIVE_READS:-0}\" ]; then echo activating; else echo inactive; fi; exit 0 ;;",
  "  *\"show --property=ActiveState\"*) echo inactive; exit 0 ;;",
  "esac",
  "exit 1",
  "",
].join("\n"));
chmodSync(join(tools, "systemctl"), 0o755);
for (const name of PACKAGE_MANAGERS) {
  writeFileSync(join(tools, name), `#!/bin/sh\nprintf '%s\\n' "${name}" >> "$STAND_IN_PACKAGE_LOG"\nexit 1\n`);
  chmodSync(join(tools, name), 0o755);
}

interface Run { readonly status: number | null; readonly calls: readonly string[]; readonly atStart: readonly string[] | undefined; readonly recordsAfter: number; readonly packageCalls: number; readonly output: string }
let runs = 0;
type Show = "valid" | "other" | "empty" | "fails";
/** What the stand-in prints for a show of the unit's ExecStart. The row is systemctl's property form as remembered, NOT as read from a manual (the D-Bus page types the property `a(sasbttttuii)` and does not print the text form), and it is the one place these cells hold a guess about real output: the worker's path is in it as its own word, and the cells that use it say so. The hosted run, which has the real systemctl, reads the real text and decides whether the entry's reading of it holds. */
const execStart = (show: Show): { readonly text: string; readonly exit: number } => {
  const row = (worker: string) => `{ path=/bin/bash ; argv[]=/bin/bash ${worker} install ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`;
  if (show === "valid") return { text: row(realpathSync(worker)), exit: 0 };
  if (show === "other") return { text: row("/opt/elsewhere/package-update"), exit: 0 };
  return { text: "", exit: show === "fails" ? 1 : 0 };
};
function run(entry: string, args: readonly string[], startExit: number, npm = false, show: Show = "valid", activeReads = 0): Run {
  const dir = join(root, `run${++runs}`);
  const home = join(dir, "home"), config = join(dir, "config"), cotal = join(dir, "cotal"), runtime = join(dir, "runtime");
  for (const path of [home, config, cotal, runtime]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const log = join(dir, "calls.log"), atStartFile = join(dir, "home-at-start.log"), packageLog = join(dir, "package-calls.log");
  writeFileSync(log, "");
  writeFileSync(packageLog, "");
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:cotal_|(?:https?_proxy|all_proxy|proxy|no_proxy|npm_config_(?:https?_)?proxy)$)/i.test(key)));
  const env: NodeJS.ProcessEnv = {
    ...clean, HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, COTAL_HOME: cotal, COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1", NO_COLOR: "1",
    PATH: `${tools}:${process.env.PATH ?? ""}`, STAND_IN_LOG: log, STAND_IN_HOME_AT_START: atStartFile, STAND_IN_START_EXIT: String(startExit),
    STAND_IN_PACKAGE_LOG: packageLog, STAND_IN_ACTIVE_COUNT: join(dir, "active-reads"), STAND_IN_ACTIVE_READS: String(activeReads),
    ...(existsSync(worker) ? { STAND_IN_EXECSTART: execStart(show).text, STAND_IN_SHOW_EXIT: String(execStart(show).exit) } : { STAND_IN_EXECSTART: "", STAND_IN_SHOW_EXIT: "0" }),
    npm_config_registry: "http://127.0.0.1:1", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "1000",
    ...(npm ? { npm_config_prefix: npmPrefix } : {}),
  };
  const result = spawnSync(process.execPath, [entry, ...args], { cwd: dir, env, encoding: "utf8", timeout: RUN_MS });
  const calls = readFileSync(log, "utf8").split("\n").filter(line => line !== "");
  const atStart = existsSync(atStartFile) ? readFileSync(atStartFile, "utf8").split("\n").filter(line => line !== "") : undefined;
  const recordsAfter = readdirSync(cotal).filter(name => RECORDS.includes(name)).length;
  const packageCalls = readFileSync(packageLog, "utf8").split("\n").filter(line => line !== "").length;
  return { status: result.status, calls, atStart, recordsAfter, packageCalls, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
}
/** The calls that name the system updater's unit. The CLI's own reads of the user instance reach the same stand-in and are not the updater's. */
const updaterCalls = (r: Run): readonly string[] => r.calls.filter(call => call.includes("cotal-package-update"));
const startCalls = (r: Run): readonly string[] => updaterCalls(r).filter(call => / start /.test(` ${call} `));
const starts = (r: Run): number => startCalls(r).length;
/** Whether a call that reads the unit's ExecStart was made before the first start. */
const unitReadFirst = (r: Run): boolean => {
  const read = r.calls.findIndex(call => call.includes("ExecStart") && call.includes("cotal-package-update") && !/ start /.test(` ${call} `));
  const start = r.calls.findIndex(call => / start /.test(` ${call} `) && call.includes("cotal-package-update"));
  return read !== -1 && start !== -1 && read < start;
};
const line = (name: string, r: Run): void => console.log(`  COUNT ${name} exit=${r.status ?? "none"} calls=${r.calls.length} updater_calls=${updaterCalls(r).length} starts=${starts(r)} first_start_is_install=${startCalls(r)[0] === START_INSTALL ? 1 : 0} first_start_is_check=${startCalls(r)[0] === START_CHECK ? 1 : 0} unit_read_before_start=${unitReadFirst(r) ? 1 : 0} home_listed_at_start=${r.atStart === undefined ? "none" : r.atStart.length} records_in_home_at_start=${r.atStart === undefined ? "none" : r.atStart.filter(name => RECORDS.includes(name)).length} records_after=${r.recordsAfter}`);

const names = {
  k0: "an npm install never starts the system updater",
  k1: "a desktop bundle with no package-update never starts the system updater",
  p1: "on a package-owned install, update --self reads the unit's definition, then starts the system updater once, in install mode",
  p2: "at that start the Cotal home holds no update-attempt, update-recovery or recovery-observation record",
  p3: "a refused start ends in failure and writes no update record",
  p4: "a start that exits 0 on a host with no receipt ends in failure and writes no update record",
  v1: "a unit whose worker is another path than this installation's package-update is not this installation's updater: no start",
  v2: "a unit whose definition reads as empty is not this installation's updater: no start",
  v3: "a unit whose definition cannot be read is not this installation's updater: no start",
  a1: "the only units the entry starts are the system updater's install and check instances, with --system --no-ask-password, in every run",
  a2: "in every run that started the system updater, the unit's definition was read before the start",
  p5: "on a package-owned install, update --check reads the unit's definition, then starts the system updater once, in check mode",
  r7: "an install unit already activating gets no start, one installing line, and is waited for",
  r8: "no run calls a package manager",
  r9: "no run says the start half's placeholder",
};

try {
  const npmRun = run(npmEntry, ["update", "--self"], 0, true);
  line("npm_layout", npmRun);
  if (npmRun.status === null) notReached(names.k0, "the run did not end"); else cell(names.k0, updaterCalls(npmRun).length === 0);

  const noWorker = run(bundleEntry, ["update", "--self"], 0);
  line("bundle_without_worker", noWorker);
  if (noWorker.status === null) notReached(names.k1, "the run did not end"); else cell(names.k1, updaterCalls(noWorker).length === 0 && noWorker.status !== 0);

  writeFileSync(worker, "#!/bin/bash\n", { mode: 0o755 });
  const owned = run(bundleEntry, ["update", "--self"], 0);
  line("package_owned_start_ok", owned);
  if (owned.status === null) { notReached(names.p1, "the run did not end"); notReached(names.p2, "the run did not end"); }
  else {
    cell(names.p1, starts(owned) === 1 && startCalls(owned)[0] === START_INSTALL && unitReadFirst(owned));
    // Absent a start there is nothing to read: the cell is NOT REACHED then, so it never reads red for the refusal that P1 already names.
    if (owned.atStart === undefined) notReached(names.p2, "no start of the system updater was made, so the Cotal home was never read at one");
    else cell(names.p2, owned.atStart.filter(name => RECORDS.includes(name)).length === 0);
  }
  if (owned.status === null) notReached(names.p4, "the run did not end");
  else if (existsSync(STATE_DIRECTORY)) notReached(names.p4, "this host has a system updater state directory, so a receipt may exist");
  else if (starts(owned) !== 1) notReached(names.p4, "no start of the system updater was made, so no result of a start was read");
  else cell(names.p4, owned.status !== 0 && owned.recordsAfter === 0);

  const refused = run(bundleEntry, ["update", "--self"], 1);
  line("package_owned_start_refused", refused);
  if (refused.status === null) notReached(names.p3, "the run did not end");
  else if (starts(refused) !== 1) notReached(names.p3, "no start of the system updater was made, so no refusal of a start was read");
  else cell(names.p3, refused.status !== 0 && refused.recordsAfter === 0);

  // A different answer is a reason not to start only when the VALID answer is read and starts the unit: otherwise "no start" could be
  // the entry failing to read any answer at all, and the cell would pass for the wrong reason.
  const validStarted = owned.status !== null && starts(owned) === 1 && unitReadFirst(owned);
  allRuns.push(npmRun, noWorker, owned, refused);
  for (const [show, name] of [["other", names.v1], ["empty", names.v2], ["fails", names.v3]] as const) {
    const answered = run(bundleEntry, ["update", "--self"], 0, false, show);
    allRuns.push(answered);
    line(`unit_definition_${show}`, answered);
    if (answered.status === null) notReached(name, "the run did not end");
    else if (!validStarted) notReached(name, "the valid answer did not read and start the unit in this run of the suite, so no start after another answer says nothing about the answer");
    else if (!answered.calls.some(call => call.includes("ExecStart"))) notReached(name, "the unit's definition was never read, so the answer was never put to the code");
    else cell(name, starts(answered) === 0 && answered.status !== 0 && answered.recordsAfter === 0);
  }

  const check = run(bundleEntry, ["update", "--check"], 0);
  allRuns.push(check);
  line("package_owned_check", check);
  if (check.status === null) notReached(names.p5, "the run did not end");
  else cell(names.p5, starts(check) === 1 && startCalls(check)[0] === START_CHECK && unitReadFirst(check));

  // An install already running: the stand-in answers activating for the unit's first two state reads, then inactive.
  const alreadyActive = run(bundleEntry, ["update", "--self"], 0, false, "valid", 2);
  allRuns.push(alreadyActive);
  line("package_owned_unit_activating", alreadyActive);
  const stateReads = alreadyActive.calls.filter(call => call.includes("--property=ActiveState") && call.includes("cotal-package-update")).length;
  const installingLines = alreadyActive.output.split(INSTALLING).length - 1;
  console.log(`  COUNT unit_activating state_reads=${stateReads} installing_lines=${installingLines}`);
  if (alreadyActive.status === null) notReached(names.r7, "the run did not end");
  else if (!validStarted) notReached(names.r7, "the valid answer did not read and start the unit in this run of the suite, so no start here says nothing about the running unit");
  else cell(names.r7, starts(alreadyActive) === 0 && installingLines === 1 && stateReads >= 3);

  // The two properties an access review reads, over every run above. Both are NOT REACHED while no run made a start, so they never
  // pass for want of anything to look at.
  const started = allRuns.filter(r => starts(r) > 0);
  if (started.length === 0) { notReached(names.a1, "no run started the system updater, so there is no start to read"); notReached(names.a2, "no run started the system updater, so there is no start to read"); }
  else {
    const everyStart = started.flatMap(r => startCalls(r));
    console.log(`  COUNT starts_over_all_runs runs_with_a_start=${started.length} starts=${everyStart.length} install_starts=${everyStart.filter(call => call === START_INSTALL).length} check_starts=${everyStart.filter(call => call === START_CHECK).length} other_starts=${everyStart.filter(call => call !== START_INSTALL && call !== START_CHECK).length} runs_with_a_start_before_the_unit_was_read=${started.filter(r => !unitReadFirst(r)).length}`);
    cell(names.a1, everyStart.every(call => call === START_INSTALL || call === START_CHECK));
    cell(names.a2, started.every(r => unitReadFirst(r)));
  }

  const ended = allRuns.filter(r => r.status !== null);
  const packageCalls = ended.reduce((sum, r) => sum + r.packageCalls, 0);
  const placeholders = ended.filter(r => r.output.includes(PLACEHOLDER)).length;
  console.log(`  COUNT over_all_runs runs=${ended.length} package_manager_calls=${packageCalls} runs_saying_the_placeholder=${placeholders}`);
  if (ended.length === 0) { notReached(names.r8, "no run ended"); notReached(names.r9, "no run ended"); }
  else { cell(names.r8, packageCalls === 0); cell(names.r9, placeholders === 0); }
} catch {
  failed++;
  console.log("  ✗ FAIL: the suite could not run to its cells");
} finally {
  rmSync(root, { recursive: true, force: true });
}

if (passed + failed + unreached !== EXPECTED_CELLS) { failed++; console.log(`  ✗ FAIL: the suite ran ${passed + failed + unreached} of its ${EXPECTED_CELLS} cells`); }
if (unreached > 0) console.log(`NOT REACHED: ${unreached} cell(s) were not put to the code, so this run proves nothing for them`);
console.log(`update-linux-package.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
