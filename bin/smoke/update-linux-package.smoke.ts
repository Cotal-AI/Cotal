/**
 * HELD OUT of the gate: no package script and no ci-suites.d fragment names this file.
 *
 * On a Linux install that came from the desktop package with its system updater, `cotal update --self` and `cotal update --check`
 * go to that system updater and report the run it left. The update starts the unit the machine's automatic-install setting picks
 * (on: `@install`; off: `@admin-install`, with the system's own approval; unread: none), and a check starts `@check`.
 *
 * Every claim here is made through the real `cotal.js` of the built CLI, in a process of its own, over a scratch tree. The tree has
 * three layouts: a package-owned one (the bundled runtime with `desktop-runtime.json`, and beside it `package-format` and
 * `package-update`, as `/usr/lib/Cotal` holds them), a desktop bundle with no `package-update`, and an npm install. `systemctl` and
 * npm are stand-ins found first on PATH. `systemctl` records every call, answers the unit's ExecStart and its one ActiveState and
 * InvocationID read as the cell chooses, ends a `start` with the exit status the cell chose, and exits 1 for any other call. At a
 * `start` it writes what the Cotal home held, and may copy a run file into the state folder as the worker would.
 *
 * Every cell runs the CLI as the ordinary user. Two hosts:
 *  - with no `/var/lib/cotal-package-update`, the update's setting is unread, so `--self` starts nothing; only the check reaches a
 *    start there;
 *  - with a TEST-OWNED state folder: COTAL_SMOKE_TEST_OWNED_STATE=1, and `/var/lib/cotal-package-update` is a real directory (not a
 *    link), owned by this account and EMPTY when the suite starts, and the suite creates `runs/` in it itself. Root only provides
 *    that empty folder for this account in a disposable container (an empty ephemeral mount); the CLI never runs as root. If
 *    anything is already there, those cells read NOT REACHED and nothing is touched. The suite removes only the exact files it wrote,
 *    by name, and the `runs/` folder it created. The administrator's approval is not modelled: the stand-in's start never prompts.
 * A cell its host cannot reach reads NOT REACHED with the reason, and the suite exits 1 then. Every printed line is a fixed label or
 * a count: nothing the CLI printed, no path.
 *
 * Cells, on any host:
 *  K0  control: an npm layout never starts the unit;
 *  K1  control: a desktop bundle with no `package-update` never starts the unit, and is refused;
 *  U0  with no state folder, `update --self` on a package-owned layout starts nothing, reads no unit, calls no npm and is refused;
 *  P5  `update --check` on a package-owned layout reads the check unit's definition, then starts it once;
 *  C0  that check, with no state folder, ends unknown (exit 3) with the unconfirmed sentence, without the registry check or npm;
 *  C5  a check unit that names another installation's worker: no start, refused, no npm;
 *  C6  a check unit whose state read fails: no start, refused, no npm;
 *  S1  a check unit whose state read hangs: no start, refused within the read's bound, no npm;
 * Cells with a test-owned state folder (automatic installs on unless the cell says otherwise):
 *  P1  `update --self` reads the install unit's definition, then starts it once, with `--system --no-ask-password`;
 *  P2  at that start the Cotal home holds no update-attempt, update-recovery or recovery-observation record;
 *  P3  a refused start ends in failure and writes no update record;
 *  P4  a start that leaves no run ends unknown (exit 3) and writes no update record;
 *  O1  automatic installs off: `update --self` starts `@admin-install` once, without `--no-ask-password`, and the install unit never;
 *  V1-V3  an install unit whose definition names another worker, reads as empty, or cannot be read: no start, a non-zero exit and no
 *      update record;
 *  R7  an install unit already activating, whose run has ended: no start, no installing line, and that run's result (exit 0);
 *  C1-C4  a new ended check run that found nothing ends no-op (exit 0) and one that found a newer version ends ok (exit 0), each
 *      without the registry check or npm; a check unit already activating is joined with no start and its run reported; a check
 *      start that leaves no run ends unknown (exit 3);
 *  D1  a plain install whose start exits 4 (systemctl's AccessDenied) and leaves no run: refused by an administrator (exit 2),
 *      the refusal's own sentence, no npm, no update record;
 *  D2  a plain install whose start fails otherwise (exit 1) and leaves no run, with the unit not running after: not started
 *      (exit 2), naming that no update was started and why one may need an administrator, no npm, no update record;
 *  D3  a plain install whose start is killed by a signal, so no exit status, and leaves no run: unknown (exit 3), as before;
 *  W1  a plain install whose start leaves its run waiting at the lock (stage lock, changed no, outcome and ended null) and exits 1,
 *      with the unit read as failed after the start: the update didn't start, exit 5, not the unconfirmed sentence;
 *  W2  control: the same with the run past the lock (running at install, changed maybe): unknown, exit 3, the unconfirmed sentence;
 *  W3  control: the same waiting run but changed maybe, which is not a run the record allows: unknown, exit 3, unconfirmed;
 *  W4  a plain install whose start leaves its run running at stage check, changed no, outcome and ended null, and exits 1, with
 *      the unit read as failed after the start: the update stopped before installing, exit 5, not the unconfirmed sentence;
 *  W5  control: the same run but changed maybe, which the record allows only at stage install: unknown, exit 3, unconfirmed;
 *  W6  W1's run, whose file is replaced at the unit read after the start by a valid waiting record naming another run: unknown,
 *      exit 3, unconfirmed, neither new sentence;
 *  W6C control: the same replacement keeping the run's own id: the update didn't start, exit 5;
 *  W7  control: W1's run with the unit read after the start as activating with the run's own invocation id: unknown, exit 3.
 *      Before the start every W cell's unit reads inactive, so only the read after the start tells W7 from W1. Each W cell
 *      whose start leaves a valid run reads the unit after the start; W3 and W5 do not. Every read after the start answers
 *      with the run's own invocation id, except W9's;
 *  W9  W1's run with the unit read after the start as failed with another invocation id, so the run did not answer this
 *      command's start request: unknown, exit 3, unconfirmed, neither new sentence;
 *  W8  the first unit read answers activating with A while runs/ holds no A file, and A's waiting file is written one second
 *      later, after the command's reads: no start, unknown, exit 3, unconfirmed, neither new sentence, and A's file present
 *      afterwards. The stand-in acts only inside a systemctl call and the join path makes none between its listing and its
 *      re-read, so this cell holds on the code before this change too: it guards the rule, it does not reproduce a failure;
 *  J1  a check unit already activating while the runs folder cannot be listed (the suite's own runs/ made unreadable for this cell
 *      only, and restored before cleanup): no start, unknown (exit 3) with the unconfirmed sentence, never a refusal, no npm;
 * Over every run:
 *  A1, A2  the only units started are the install and check instances with `--system --no-ask-password` and the administrator
 *      instance with `--system`; the unit's definition was read before every start. NOT REACHED while no run made a start;
 *  R8  no run calls a package manager (dpkg, apt, apt-get, rpm, dnf);
 *  R9  no run says the start half's placeholder ("its result was not read").
 *
 * Needs the CLI built (`bin/dist`). Run: tsx bin/smoke/update-linux-package.smoke.ts
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, statSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

const EXPECTED_CELLS = 39;
const PACKAGE_MANAGERS = ["dpkg", "apt", "apt-get", "rpm", "dnf"];
const PLACEHOLDER = "its result was not read";
const INSTALLING = "A Cotal update is installing.";
const READY = "Cotal 0.207.0 is installed.";
const RUN_MS = 90_000;
const STATE_DIRECTORY = "/var/lib/cotal-package-update";
const RUNS_DIRECTORY = join(STATE_DIRECTORY, "runs");
const OFF_MARKER = join(STATE_DIRECTORY, "automatic-off");
const UNCONFIRMED = "Cotal couldn\u2019t confirm whether the update finished.";
const ADMINISTRATOR_REFUSED = "the system did not allow this account to start the update";
const ADMINISTRATOR_REMEDY = "no update was started; an administrator can run `cotal update --self`";
const NOT_STARTED = "the system updater did not start";
const NO_UPDATE_STARTED = "No update was started.";
const REGISTRY_CHECK = "Registry latest";
const START_INSTALL = "--system --no-ask-password start cotal-package-update@install.service";
const START_CHECK = "--system --no-ask-password start cotal-package-update@check.service";
const START_ADMIN = "--system start cotal-package-update@admin-install.service";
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
  "  *\" start \"*) ls -A \"$COTAL_HOME\" > \"$STAND_IN_HOME_AT_START\" 2>&1; : > \"$STAND_IN_STARTED\"",
  "    [ -z \"$STAND_IN_RUN_SOURCE\" ] || cp \"$STAND_IN_RUN_SOURCE\" \"$STAND_IN_RUN_TARGET\"",
  "    [ -z \"$STAND_IN_START_SIGNAL\" ] || kill -\"$STAND_IN_START_SIGNAL\" $$",
  "    exit \"${STAND_IN_START_EXIT:-0}\" ;;",
  "  *ExecStart*) [ \"${STAND_IN_SHOW_EXIT:-0}\" = 0 ] || exit \"$STAND_IN_SHOW_EXIT\"; printf '%s\\n' \"$STAND_IN_EXECSTART\"; exit 0 ;;",
  "  *\"--property=ActiveState --property=InvocationID\"*cotal-package-update*)",
  "    if [ -n \"$STAND_IN_LATE_SOURCE\" ] && [ ! -e \"$STAND_IN_LATE_SCHEDULED\" ]; then",
  "      : > \"$STAND_IN_LATE_SCHEDULED\"",
  "      ( sleep 1; cp \"$STAND_IN_LATE_SOURCE\" \"$STAND_IN_RUN_TARGET\" ) >/dev/null 2>&1 &",
  "    fi",
  "    [ \"${STAND_IN_STATE_STUCK:-0}\" = 0 ] || exec sleep 60",
  "    [ \"${STAND_IN_STATE_EXIT:-0}\" = 0 ] || exit \"$STAND_IN_STATE_EXIT\"",
  "    if [ -n \"$STAND_IN_AFTER_STATE\" ] && [ -e \"$STAND_IN_STARTED\" ]; then",
  "      [ -z \"$STAND_IN_REPLACE_SOURCE\" ] || cp \"$STAND_IN_REPLACE_SOURCE\" \"$STAND_IN_RUN_TARGET\"",
  "      printf 'ActiveState=%s\\nInvocationID=%s\\n' \"$STAND_IN_AFTER_STATE\" \"$STAND_IN_AFTER_INVOCATION\"; exit 0",
  "    fi",
  "    if [ \"${STAND_IN_ACTIVE:-0}\" = 1 ]; then echo ActiveState=activating; else echo ActiveState=inactive; fi",
  "    printf 'InvocationID=%s\\n' \"$STAND_IN_INVOCATION\"; exit 0 ;;",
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
// npm is a stand-in too, so a packaged check that went on to the CLI's own registry check is seen by its call.
writeFileSync(join(tools, "npm"), `#!/bin/sh\nprintf 'npm\\n' >> "$STAND_IN_NPM_LOG"\nexit 1\n`);
chmodSync(join(tools, "npm"), 0o755);

interface Run { readonly status: number | null; readonly calls: readonly string[]; readonly atStart: readonly string[] | undefined; readonly recordsAfter: number; readonly packageCalls: number; readonly npmCalls: number; readonly output: string }
let runs = 0;
type Show = "valid" | "other" | "empty" | "fails";
/** What the stand-in prints for a show of the unit's ExecStart. The row is systemctl's property form as remembered, NOT as read from a manual (the D-Bus page types the property `a(sasbttttuii)` and does not print the text form), and it is the one place these cells hold a guess about real output: the worker's path is in it as its own word, and the cells that use it say so. The hosted run, which has the real systemctl, reads the real text and decides whether the entry's reading of it holds. */
const execStart = (show: Show): { readonly text: string; readonly exit: number } => {
  const row = (worker: string) => `{ path=/bin/bash ; argv[]=/bin/bash ${worker} install ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`;
  if (show === "valid") return { text: row(realpathSync(worker)), exit: 0 };
  if (show === "other") return { text: row("/opt/elsewhere/package-update"), exit: 0 };
  return { text: "", exit: show === "fails" ? 1 : 0 };
};
/** What a cell asks of the stand-in beyond the defaults: the invocation it answers, and a run file it writes into the state folder
 *  at the start, as the worker would. */
interface Extra {
  readonly active?: boolean; readonly invocation?: string;
  /** The unit as read after the start, and the text the run file is replaced by just before that read. */
  readonly afterStart?: { readonly state: string; readonly invocation?: string; readonly replaceWith?: string }; readonly stateExit?: number; readonly stateStuck?: boolean; readonly startSignal?: string;
  readonly runFile?: { readonly name: string; readonly text: string };
  /** A run file written one second after the first unit read, at runFile's name, instead of at the start. */
  readonly late?: boolean;
}
function run(entry: string, args: readonly string[], startExit: number, npm = false, show: Show = "valid", extra: Extra = {}): Run {
  const dir = join(root, `run${++runs}`);
  const home = join(dir, "home"), config = join(dir, "config"), cotal = join(dir, "cotal"), runtime = join(dir, "runtime");
  for (const path of [home, config, cotal, runtime]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const log = join(dir, "calls.log"), atStartFile = join(dir, "home-at-start.log"), packageLog = join(dir, "package-calls.log"), npmLog = join(dir, "npm-calls.log");
  writeFileSync(log, "");
  writeFileSync(packageLog, "");
  writeFileSync(npmLog, "");
  const runSource = extra.runFile && !extra.late ? join(dir, "run-file.json") : "";
  const lateSource = extra.runFile && extra.late ? join(dir, "run-file-late.json") : "";
  if (extra.runFile && extra.late) writeFileSync(lateSource, extra.runFile.text);
  if (extra.runFile && !extra.late) writeFileSync(runSource, extra.runFile.text);
  const replaceSource = extra.afterStart?.replaceWith === undefined ? "" : join(dir, "run-file-replaced.json");
  if (extra.afterStart?.replaceWith !== undefined) writeFileSync(replaceSource, extra.afterStart.replaceWith);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:cotal_|(?:https?_proxy|all_proxy|proxy|no_proxy|npm_config_(?:https?_)?proxy)$)/i.test(key)));
  const env: NodeJS.ProcessEnv = {
    ...clean, HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, COTAL_HOME: cotal, COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1", NO_COLOR: "1",
    PATH: `${tools}:${process.env.PATH ?? ""}`, STAND_IN_LOG: log, STAND_IN_HOME_AT_START: atStartFile, STAND_IN_START_EXIT: String(startExit),
    STAND_IN_PACKAGE_LOG: packageLog, STAND_IN_ACTIVE: extra.active ? "1" : "0", STAND_IN_STARTED: join(dir, "started"), STAND_IN_LATE_SOURCE: lateSource, STAND_IN_LATE_SCHEDULED: join(dir, "late-scheduled"), STAND_IN_AFTER_STATE: extra.afterStart?.state ?? "",
    STAND_IN_AFTER_INVOCATION: extra.afterStart?.invocation ?? "", STAND_IN_REPLACE_SOURCE: replaceSource, STAND_IN_STATE_STUCK: extra.stateStuck ? "1" : "0", STAND_IN_START_SIGNAL: extra.startSignal ?? "",
    STAND_IN_NPM_LOG: npmLog, STAND_IN_INVOCATION: extra.invocation ?? "", STAND_IN_STATE_EXIT: String(extra.stateExit ?? 0),
    STAND_IN_RUN_SOURCE: runSource, STAND_IN_RUN_TARGET: extra.runFile ? own(join(RUNS_DIRECTORY, extra.runFile.name)) : "",
    ...(existsSync(worker) ? { STAND_IN_EXECSTART: execStart(show).text, STAND_IN_SHOW_EXIT: String(execStart(show).exit) } : { STAND_IN_EXECSTART: "", STAND_IN_SHOW_EXIT: "0" }),
    npm_config_registry: "http://127.0.0.1:1", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "1000",
    ...(npm ? { npm_config_prefix: npmPrefix } : {}),
  };
  const result = spawnSync(process.execPath, [entry, ...args], { cwd: dir, env, encoding: "utf8", timeout: RUN_MS });
  const calls = readFileSync(log, "utf8").split("\n").filter(line => line !== "");
  const atStart = existsSync(atStartFile) ? readFileSync(atStartFile, "utf8").split("\n").filter(line => line !== "") : undefined;
  const recordsAfter = readdirSync(cotal).filter(name => RECORDS.includes(name)).length;
  const packageCalls = readFileSync(packageLog, "utf8").split("\n").filter(line => line !== "").length;
  const npmCalls = readFileSync(npmLog, "utf8").split("\n").filter(line => line !== "").length;
  return { status: result.status, calls, atStart, recordsAfter, packageCalls, npmCalls, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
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
  k1: "a desktop bundle with no package-update never starts the system updater, and is refused",
  u0: "with no state folder, update --self on a package-owned install starts nothing, reads no unit, calls no npm and is refused",
  p5: "on a package-owned install, update --check reads the unit's definition, then starts the system updater once, in check mode",
  c0: "with no state folder, update --check starts the check unit once and ends unknown, without the registry check or npm",
  c5: "update --check on a check unit that names another installation's worker starts nothing and is refused",
  c6: "update --check whose check unit's state cannot be read starts nothing and is refused",
  s1: "update --check whose check unit's state read hangs starts nothing and is refused within the read's bound",
  p1: "with automatic installs on, update --self reads the install unit's definition, then starts it once, in install mode",
  p2: "at that start the Cotal home holds no update-attempt, update-recovery or recovery-observation record",
  p3: "a refused start ends in failure and writes no update record",
  p4: "a start that leaves no run ends unknown and writes no update record",
  o1: "with automatic installs off, update --self starts the administrator unit once, never the install unit",
  v1: "a unit whose worker is another path than this installation's package-update is not this installation's updater: no start",
  v2: "a unit whose definition reads as empty is not this installation's updater: no start",
  v3: "a unit whose definition cannot be read is not this installation's updater: no start",
  r7: "an install unit already activating gets no start and no installing line, and its ended run is reported",
  c1: "a new ended check run that found nothing ends no-op, without the registry check or npm",
  c2: "a new ended check run that found a newer version ends ok, without the registry check or npm",
  c3: "a check unit already activating is joined with no start, and its ended run is reported",
  c4: "a check start that leaves no new run ends unknown",
  d1: "a plain install whose start exits 4 and leaves no run is refused as an administrator's refusal, exit 2",
  d2: "a plain install whose start fails otherwise and leaves no run, the unit not running, says no update was started, exit 2",
  d3: "a plain install whose start ends with no exit status and leaves no run stays unknown, exit 3",
  w1: "a plain install whose run is left waiting at the lock, its unit failed, says the update didn't start, exit 5",
  w2: "a plain install whose run is left past the lock, its unit failed, stays unknown, exit 3",
  w3: "a plain install whose waiting run says changed maybe, its unit failed, stays unknown, exit 3",
  w4: "a plain install whose run stopped at the check stage, its unit failed, says the update stopped before installing, exit 5",
  w5: "a plain install whose run at the check stage says changed maybe, its unit failed, stays unknown, exit 3",
  w6: "a plain install whose waiting run's file is replaced, at the unit read after the start, by a record naming another run stays unknown, exit 3",
  w6c: "a plain install whose waiting run's file is replaced, at the unit read after the start, by a record with its own id says the update didn't start, exit 5",
  w7: "a plain install whose waiting run's unit reads after the start as still running it stays unknown, exit 3",
  w9: "a plain install whose waiting run's unit reads after the start with another invocation id stays unknown, exit 3",
  w8: "an install unit already activating whose run's waiting file appears after the listing is joined, gets no start and stays unknown, exit 3",
  j1: "a check unit already activating whose runs folder cannot be listed gets no start and ends unknown, not refused",
  a1: "the only units started are the install and check instances with --no-ask-password and the administrator instance, in every run",
  a2: "in every run that started the system updater, the unit's definition was read before the start",
  r8: "no run calls a package manager",
  r9: "no run says the start half's placeholder",
};

/** An install run file as the worker writes it, ended after a verified install. */
const installRun = (id: string): string => JSON.stringify({
  kind: "cotal-linux-package-update-run", schema: 1, run: id, mode: "install", started: 1000, state: "ended", stage: "install",
  outcome: "installed", code: null, changed: "yes", installedBefore: "0.206.0", candidate: "0.207.0", installedAfter: "0.207.0",
  resolvedBy: null, ended: 2000,
});
/** A check run file as the worker writes it, ended at the check stage with `outcome`. */
const checkRun = (id: string, outcome: "none" | "newer-available"): string => JSON.stringify({
  kind: "cotal-linux-package-update-run", schema: 1, run: id, mode: "check", started: 1000, state: "ended", stage: "check", outcome,
  code: null, changed: "no", installedBefore: "0.206.0", candidate: outcome === "newer-available" ? "0.207.0" : null, installedAfter: null,
  resolvedBy: null, ended: 2000,
});
/** An install run file that has not ended, as the worker leaves one it never ended: waiting at the lock, or running at a stage. */
const unendedRun = (id: string, state: "waiting" | "running", stage: string, changed: string, started = 1000): string => JSON.stringify({
  kind: "cotal-linux-package-update-run", schema: 1, run: id, mode: "install", started, state, stage, outcome: null, code: null,
  changed, installedBefore: "0.206.0", candidate: state === "waiting" ? null : "0.207.0", installedAfter: null, resolvedBy: null, ended: null,
});
const DIDNT_START = "The update didn\u2019t start.";
const STOPPED_BEFORE = "The update stopped before installing. It didn\u2019t change the installed Cotal.";
/** Whether the unit's state was read after its first start. */
const stateReadAfterStart = (r: Run): boolean => {
  const start = r.calls.findIndex(call => / start /.test(` ${call} `) && call.includes("cotal-package-update"));
  return start !== -1 && r.calls.slice(start + 1).some(call => call.includes("--property=ActiveState --property=InvocationID") && call.includes("cotal-package-update"));
};
/** Whether the packaged run stopped short of the CLI's own registry check and of npm. */
const stayedInPackage = (r: Run): boolean => r.npmCalls === 0 && !r.output.includes(REGISTRY_CHECK);
/** The state folder is this suite's only when root made it for this account in a disposable container and said so. */
/** Whether this suite created `runs/` itself; only then does it remove that folder, and only once it is empty again. */
let createdRuns = false;
function testOwnedState(): boolean {
  if (process.env.COTAL_SMOKE_TEST_OWNED_STATE !== "1") return false;
  try {
    const state = lstatSync(STATE_DIRECTORY);
    if (!state.isDirectory() || state.uid !== process.getuid?.() || readdirSync(STATE_DIRECTORY).length !== 0) return false;
    mkdirSync(RUNS_DIRECTORY);
    createdRuns = true;
    return true;
  } catch { return false; }
}
/** The exact files this suite put in the state folder, by name: the only things it ever removes there. */
const written = new Set<string>();
const own = (path: string): string => { written.add(path); return path; };
function removeWritten(): void {
  for (const path of written) rmSync(path, { force: true });
  written.clear();
}
/** The state as a cell needs it: this suite's earlier files gone, automatic installs on or off, and the cell's own run files. */
function setState(off: boolean, files: readonly { readonly name: string; readonly text: string }[] = []): void {
  removeWritten();
  if (off) writeFileSync(own(OFF_MARKER), "", { flag: "wx" });
  for (const file of files) writeFileSync(own(join(RUNS_DIRECTORY, file.name)), file.text, { flag: "wx" });
}
const updaterRead = (r: Run): boolean => updaterCalls(r).length > 0;

try {
  const npmRun = run(npmEntry, ["update", "--self"], 0, true);
  line("npm_layout", npmRun);
  if (npmRun.status === null) notReached(names.k0, "the run did not end"); else cell(names.k0, updaterCalls(npmRun).length === 0);

  const noWorker = run(bundleEntry, ["update", "--self"], 0);
  line("bundle_without_worker", noWorker);
  if (noWorker.status === null) notReached(names.k1, "the run did not end"); else cell(names.k1, updaterCalls(noWorker).length === 0 && noWorker.status !== 0);
  allRuns.push(npmRun, noWorker);

  writeFileSync(worker, "#!/bin/bash\n", { mode: 0o755 });
  const stateOwned = testOwnedState();

  const unread = run(bundleEntry, ["update", "--self"], 0);
  allRuns.push(unread);
  line("package_owned_setting_unread", unread);
  if (unread.status === null) notReached(names.u0, "the run did not end");
  else if (existsSync(STATE_DIRECTORY)) notReached(names.u0, "this host has a system updater state folder, so the setting may read");
  else cell(names.u0, !updaterRead(unread) && unread.status === 2 && stayedInPackage(unread));

  const check = run(bundleEntry, ["update", "--check"], 0);
  allRuns.push(check);
  line("package_owned_check", check);
  if (check.status === null) notReached(names.p5, "the run did not end");
  else cell(names.p5, starts(check) === 1 && startCalls(check)[0] === START_CHECK && unitReadFirst(check));
  if (check.status === null) notReached(names.c0, "the run did not end");
  else if (existsSync(STATE_DIRECTORY)) notReached(names.c0, "this host has a system updater state folder, so a run may be read");
  else cell(names.c0, starts(check) === 1 && check.status === 3 && check.output.includes(UNCONFIRMED) && stayedInPackage(check));

  const checkStarted = check.status !== null && starts(check) === 1;
  for (const [key, show, extra] of [["c5", "other", {}], ["c6", "valid", { stateExit: 1 }], ["s1", "valid", { stateStuck: true }]] as const) {
    const began = Date.now();
    const refusedCheck = run(bundleEntry, ["update", "--check"], 0, false, show, extra);
    const tookMs = Date.now() - began;
    allRuns.push(refusedCheck);
    line(`check_${key}`, refusedCheck);
    const name = names[key];
    if (refusedCheck.status === null) notReached(name, "the run did not end");
    else if (!checkStarted) notReached(name, "the valid check did not start the check unit in this run of the suite, so no start here says nothing");
    else cell(name, starts(refusedCheck) === 0 && refusedCheck.status === 2 && stayedInPackage(refusedCheck) && (key !== "s1" || tookMs < 30_000));
  }

  // The cells below need the test-owned state folder; without it each reads NOT REACHED with that reason.
  const needState = (name: string): boolean => {
    if (!stateOwned) notReached(name, "no test-owned system updater state folder on this host");
    return stateOwned;
  };
  let validStarted = false;
  if (!stateOwned) for (const name of [names.p1, names.p2, names.p4]) needState(name);
  else {
    setState(false);
    const owned = run(bundleEntry, ["update", "--self"], 0);
    allRuns.push(owned);
    line("package_owned_start_ok", owned);
    validStarted = owned.status !== null && starts(owned) === 1 && unitReadFirst(owned);
    if (owned.status === null) { notReached(names.p1, "the run did not end"); notReached(names.p2, "the run did not end"); notReached(names.p4, "the run did not end"); }
    else {
      cell(names.p1, starts(owned) === 1 && startCalls(owned)[0] === START_INSTALL && unitReadFirst(owned));
      if (owned.atStart === undefined) notReached(names.p2, "no start of the system updater was made, so the Cotal home was never read at one");
      else cell(names.p2, owned.atStart.filter(name => RECORDS.includes(name)).length === 0);
      cell(names.p4, starts(owned) === 1 && owned.status === 3 && owned.output.includes(UNCONFIRMED) && owned.recordsAfter === 0);
    }
  }
  if (needState(names.p3)) {
    setState(false);
    const refused = run(bundleEntry, ["update", "--self"], 1);
    allRuns.push(refused);
    line("package_owned_start_refused", refused);
    if (refused.status === null) notReached(names.p3, "the run did not end");
    else if (starts(refused) !== 1) notReached(names.p3, "no start of the system updater was made, so no refusal of a start was read");
    else cell(names.p3, refused.status !== 0 && refused.recordsAfter === 0);
  }
  // A start that failed and left no run: what the exit says. The worker writes its waiting record before it takes the lock and
  // long before anything is installed, so no new run file means nothing was installed.
  for (const [key, startExit, extra, expect] of [
    ["d1", 4, {}, "administrator"], ["d2", 1, {}, "not-started"], ["d3", 0, { startSignal: "KILL" }, "unknown"],
  ] as const) {
    const name = names[key];
    if (!needState(name)) continue;
    setState(false);
    const failedStart = run(bundleEntry, ["update", "--self"], startExit, false, "valid", extra);
    allRuns.push(failedStart);
    line(`package_owned_start_${key}`, failedStart);
    if (failedStart.status === null) { notReached(name, "the run did not end"); continue; }
    const quiet = starts(failedStart) === 1 && failedStart.recordsAfter === 0 && stayedInPackage(failedStart);
    if (expect === "administrator") cell(name, quiet && failedStart.status === 2 && failedStart.output.includes(ADMINISTRATOR_REFUSED) && failedStart.output.includes(ADMINISTRATOR_REMEDY));
    else if (expect === "not-started") cell(name, quiet && failedStart.status === 2 && failedStart.output.includes(NOT_STARTED) && failedStart.output.includes(NO_UPDATE_STARTED));
    else cell(name, quiet && failedStart.status === 3 && failedStart.output.includes(UNCONFIRMED));
  }
  // A start whose run is left as the worker leaves it when its wait for the install lock runs out, or killed there: the unit failed.
  const w = (digit: string) => digit.repeat(32);
  const failed = (id: string) => ({ state: "failed", invocation: id });
  const cases: readonly (readonly [keyof typeof names, string, string, Extra["afterStart"], "didnt-start" | "stopped-before" | "unknown", boolean])[] = [
    ["w1", w("1"), unendedRun(w("1"), "waiting", "lock", "no"), failed(w("1")), "didnt-start", true],
    ["w2", w("2"), unendedRun(w("2"), "running", "install", "maybe"), failed(w("2")), "unknown", true],
    ["w3", w("3"), unendedRun(w("3"), "waiting", "lock", "maybe"), failed(w("3")), "unknown", false],
    ["w4", w("4"), unendedRun(w("4"), "running", "check", "no"), failed(w("4")), "stopped-before", true],
    ["w5", w("5"), unendedRun(w("5"), "running", "check", "maybe"), failed(w("5")), "unknown", false],
    ["w6", w("6"), unendedRun(w("6"), "waiting", "lock", "no"), { ...failed(w("6")), replaceWith: unendedRun(w("7"), "waiting", "lock", "no") }, "unknown", true],
    ["w6c", w("8"), unendedRun(w("8"), "waiting", "lock", "no"), { ...failed(w("8")), replaceWith: unendedRun(w("8"), "waiting", "lock", "no", 2000) }, "didnt-start", true],
    ["w7", w("9"), unendedRun(w("9"), "waiting", "lock", "no"), { state: "activating", invocation: w("9") }, "unknown", true],
    ["w9", w("a"), unendedRun(w("a"), "waiting", "lock", "no"), failed(w("b")), "unknown", true],
  ];
  for (const [key, id, file, afterStart, expect, readsAfter] of cases) {
    const name = names[key];
    if (!needState(name)) continue;
    setState(false);
    const left = run(bundleEntry, ["update", "--self"], 1, false, "valid", { afterStart, runFile: { name: `${id}.json`, text: file } });
    allRuns.push(left);
    line(`package_owned_run_left_${key}`, left);
    if (left.status === null) { notReached(name, "the run did not end"); continue; }
    const quiet = starts(left) === 1 && left.recordsAfter === 0 && stayedInPackage(left) && stateReadAfterStart(left) === readsAfter;
    if (expect === "didnt-start") cell(name, quiet && left.status === 5 && left.output.includes(DIDNT_START) && !left.output.includes(UNCONFIRMED));
    else if (expect === "stopped-before") cell(name, quiet && left.status === 5 && left.output.includes(STOPPED_BEFORE) && !left.output.includes(UNCONFIRMED));
    else cell(name, quiet && left.status === 3 && left.output.includes(UNCONFIRMED) && !left.output.includes(DIDNT_START) && !left.output.includes(STOPPED_BEFORE));
  }
  // A run already in progress whose file is not yet listed when the command begins: it is joined, and nothing reads it as this
  // command's own.
  if (needState(names.w8)) {
    setState(false);
    const a = w("c");
    const target = join(RUNS_DIRECTORY, `${a}.json`);
    const joined = run(bundleEntry, ["update", "--self"], 0, false, "valid", { active: true, invocation: a, late: true,
      runFile: { name: `${a}.json`, text: unendedRun(a, "waiting", "lock", "no") } });
    allRuns.push(joined);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    const appeared = existsSync(target);
    line("package_owned_joined_late_file_w8", joined);
    console.log(`  COUNT joined_late_file_w8 appeared=${appeared ? 1 : 0}`);
    if (joined.status === null) notReached(names.w8, "the run did not end");
    else if (!appeared) notReached(names.w8, "the late run file never appeared, so the state under test did not arise");
    else cell(names.w8, starts(joined) === 0 && joined.recordsAfter === 0 && stayedInPackage(joined) && joined.status === 3
      && joined.output.includes(UNCONFIRMED) && !joined.output.includes(DIDNT_START) && !joined.output.includes(STOPPED_BEFORE));
  }
  if (needState(names.o1)) {
    setState(true);
    const off = run(bundleEntry, ["update", "--self"], 0);
    allRuns.push(off);
    line("package_owned_automatic_off", off);
    if (off.status === null) notReached(names.o1, "the run did not end");
    else cell(names.o1, starts(off) === 1 && startCalls(off)[0] === START_ADMIN && unitReadFirst(off) && !startCalls(off).includes(START_INSTALL));
  }
  // A different answer is a reason not to start only when the VALID answer is read and starts the unit.
  for (const [show, name] of [["other", names.v1], ["empty", names.v2], ["fails", names.v3]] as const) {
    if (!needState(name)) continue;
    setState(false);
    const answered = run(bundleEntry, ["update", "--self"], 0, false, show);
    allRuns.push(answered);
    line(`unit_definition_${show}`, answered);
    if (answered.status === null) notReached(name, "the run did not end");
    else if (!validStarted) notReached(name, "the valid answer did not read and start the unit in this run of the suite, so no start after another answer says nothing about the answer");
    else if (!answered.calls.some(call => call.includes("ExecStart"))) notReached(name, "the unit's definition was never read, so the answer was never put to the code");
    else cell(name, starts(answered) === 0 && answered.status !== 0 && answered.recordsAfter === 0);
  }
  if (needState(names.r7)) {
    const id = "f".repeat(32);
    setState(false, [{ name: `${id}.json`, text: installRun(id) }]);
    const alreadyActive = run(bundleEntry, ["update", "--self"], 0, false, "valid", { active: true, invocation: id });
    allRuns.push(alreadyActive);
    line("package_owned_unit_activating", alreadyActive);
    const installingLines = alreadyActive.output.split(INSTALLING).length - 1;
    console.log(`  COUNT unit_activating installing_lines=${installingLines}`);
    if (alreadyActive.status === null) notReached(names.r7, "the run did not end");
    else cell(names.r7, starts(alreadyActive) === 0 && installingLines === 0 && alreadyActive.status === 0 && alreadyActive.output.includes(READY));
  }

  const stateCells: [keyof typeof names, Extra, readonly { readonly name: string; readonly text: string }[], (r: Run) => boolean][] = [
    ["c1", { runFile: { name: `${"c".repeat(32)}.json`, text: checkRun("c".repeat(32), "none") } }, [], r => starts(r) === 1 && r.status === 0 && stayedInPackage(r)],
    ["c2", { runFile: { name: `${"d".repeat(32)}.json`, text: checkRun("d".repeat(32), "newer-available") } }, [], r => starts(r) === 1 && r.status === 0 && stayedInPackage(r)],
    ["c3", { active: true, invocation: "e".repeat(32) }, [{ name: `${"e".repeat(32)}.json`, text: checkRun("e".repeat(32), "none") }], r => starts(r) === 0 && r.status === 0],
    ["c4", {}, [], r => starts(r) === 1 && r.status === 3 && r.output.includes(UNCONFIRMED)],
  ];
  for (const [key, extra, files, holds] of stateCells) {
    const name = names[key];
    if (!needState(name)) continue;
    setState(false, files);
    const stateRun = run(bundleEntry, ["update", "--check"], 0, false, "valid", extra);
    allRuns.push(stateRun);
    line(`check_${key}`, stateRun);
    if (stateRun.status === null) notReached(name, "the run did not end");
    else cell(name, holds(stateRun));
  }

  if (needState(names.j1)) {
    setState(false);
    // The suite created runs/ itself, so it may take read access away from its own folder for this one cell; the CLI, as the same
    // ordinary user, then fails the listing. Access is restored even if the cell throws, before cleanup removes the written files.
    const mode = statSync(RUNS_DIRECTORY).mode & 0o7777;
    chmodSync(RUNS_DIRECTORY, 0o000);
    const unlisted = ((): Run => {
      try { return run(bundleEntry, ["update", "--check"], 0, false, "valid", { active: true, invocation: "9".repeat(32) }); }
      finally { chmodSync(RUNS_DIRECTORY, mode); }
    })();
    allRuns.push(unlisted);
    line("check_j1", unlisted);
    if (unlisted.status === null) notReached(names.j1, "the run did not end");
    else cell(names.j1, starts(unlisted) === 0 && unlisted.status === 3 && unlisted.output.includes(UNCONFIRMED) && stayedInPackage(unlisted));
  }

  // The two properties an access review reads, over every run above. Both are NOT REACHED while no run made a start, so they never
  // pass for want of anything to look at.
  const started = allRuns.filter(r => starts(r) > 0);
  if (started.length === 0) { notReached(names.a1, "no run started the system updater, so there is no start to read"); notReached(names.a2, "no run started the system updater, so there is no start to read"); }
  else {
    const everyStart = started.flatMap(r => startCalls(r));
    const allowed = [START_INSTALL, START_CHECK, START_ADMIN];
    console.log(`  COUNT starts_over_all_runs runs_with_a_start=${started.length} starts=${everyStart.length} install_starts=${everyStart.filter(call => call === START_INSTALL).length} check_starts=${everyStart.filter(call => call === START_CHECK).length} admin_starts=${everyStart.filter(call => call === START_ADMIN).length} other_starts=${everyStart.filter(call => !allowed.includes(call)).length} runs_with_a_start_before_the_unit_was_read=${started.filter(r => !unitReadFirst(r)).length}`);
    cell(names.a1, everyStart.every(call => allowed.includes(call)));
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
  // Only the exact files this suite wrote, and the runs/ folder it created; nothing that was there before is touched.
  removeWritten();
  if (createdRuns) { try { rmdirSync(RUNS_DIRECTORY); } catch { console.log("  NOTE: the runs folder this suite created was not empty, so it was left"); } }
  rmSync(root, { recursive: true, force: true });
}

if (passed + failed + unreached !== EXPECTED_CELLS) { failed++; console.log(`  ✗ FAIL: the suite ran ${passed + failed + unreached} of its ${EXPECTED_CELLS} cells`); }
if (unreached > 0) console.log(`NOT REACHED: ${unreached} cell(s) were not put to the code, so this run proves nothing for them`);
console.log(`update-linux-package.smoke: ${passed} passed, ${failed} failed, ${unreached} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
