/**
 * Runs in the `linux-daemon` job of `.github/workflows/desktop.yml`, twice on one disposable machine: first with no state folder, then
 * with a test-owned one. No package script and no ci-suites.d fragment names this file, because only that machine can be both hosts.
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
 * A cell its host cannot reach reads NOT REACHED with the reason, and the suite exits 1 then, unless the host was declared:
 * COTAL_SMOKE_TEST_OWNED_STATE=0 declares the first host and =1 the second. On a declared host exactly the cells that host cannot reach
 * may read NOT REACHED, and all of them must; any other set fails. Every printed line is a fixed label or a count: nothing the CLI
 * printed, no path.
 *
 * Cells, on any host:
 *  K0  control: an npm layout never starts the unit;
 *  K1  control: a desktop bundle with no `package-update` never starts the unit, and is refused;
 *  U0  with no state folder, `update --self` on a package-owned layout starts nothing, reads no unit, calls no npm and is refused;
 *  P5  `update --check` on a package-owned layout reads the check unit's definition, then starts it once;
 *  C0  that check, with no state folder, ends unknown (exit 3) and says Cotal couldn't check for updates, without the registry check or npm;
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
 *  R7  an install unit already activating, whose run has ended installed, beside a second ended installed run: each run makes exactly
 *      the unit's definition read and then its state read, and nothing else, so it joins and starts nothing, with no installing line.
 *      With no last-installed pointer, or with the pointer naming the second run, the joined run is not proven, unknown (exit 3) with
 *      the unconfirmed sentence; with the worker's own pointer naming the joined run, that run's result (exit 0). The three runs, in
 *      that order, are one cell;
 *  C1-C4  a new ended check run that found nothing ends no-op (exit 0) and one that found a newer version ends ok (exit 0), each
 *      without the registry check or npm; a check unit already activating is joined with no start and its run reported; a check
 *      start that leaves no run ends unknown (exit 3) and says Cotal couldn't check for updates;
 *  D1  a plain install whose start exits 4 (systemctl's AccessDenied) and leaves no run: refused by an administrator (exit 2),
 *      the refusal's own sentence, no npm, no update record;
 *  D2  a plain install whose start fails otherwise (exit 1) and leaves no run, with the unit not running after: not started
 *      (exit 2), naming that no update was started and why one may need an administrator, no npm, no update record;
 *  T1  at a terminal, an install the system refuses goes on as the administrator install, which may ask there, and its run is reported;
 *  T2  at a terminal, when that one is not approved either: refused (exit 2), naming the command an administrator can run;
 *  T3  at a terminal, a refused check starts once more and may ask there, and its run is reported;
 *  T4  at a terminal with --json, nothing asks: one start, refused (exit 2);
 *  T5  at a terminal as root, nothing would ask: one start, refused (exit 2), naming the unit to look at;
 *  T6  at a terminal, a unit that did run and failed without a run file: one start, refused (exit 2), naming the unit to look at;
 *  D3  a plain install whose start is killed by a signal, so no exit status, and leaves no run: unknown (exit 3), as before;
 *  E1-E3  a start that leaves one run file the worker ended on its own before stage install, and exits 1: a plain install whose
 *      file reads failed lock-wait at the lock says the update didn't start because the updater's lock stayed held (exit 5); one
 *      whose file reads failed stopped at download says the update stopped before installing (exit 5); a check whose file reads
 *      failed stopped at check says Cotal couldn't check for updates (exit 5). Each reads the file alone, with the unit failed;
 *  E4-E6  controls: the same start leaving a file that never ended, waiting at the lock, running at check, or running at install
 *      changed maybe, with the unit failed: unknown (exit 3) and the unconfirmed sentence;
 *  J1  a check unit already activating while the runs folder cannot be listed (the suite's own runs/ made unreadable for this cell
 *      only, and restored before cleanup): no start, unknown (exit 3) with the check-incomplete sentence, never a refusal, no npm;
 *  N1–N2  a check unit already activating with a matching run that never ends, or with no matching file, says Cotal couldn't
 *      check for updates (exit 3); the install twins keep the unconfirmed sentence (exit 3).
 *  N3  while only the install instance is activating, a check that leaves its own current run says up to date (exit 0);
 *      the control that leaves no check run says Cotal couldn't check for updates (exit 3).
 *  N4  an activating check whose invocation names a running install file says unconfirmed (exit 3); with no matching file,
 *      it says Cotal couldn't check for updates (exit 3).
 * Over every run:
 *  A1, A2  the only units started are the install and check instances with `--system --no-ask-password`, the administrator
 *      instance with `--system`, and at a terminal the check instance with `--system`; the unit's definition was read before every start. NOT REACHED while no run made a start;
 *  R8  no run calls a package manager (dpkg, apt, apt-get, rpm, dnf);
 *  R9  no run says the start half's placeholder ("its result was not read").
 *
 * Needs the CLI built (`bin/dist`). Run: tsx bin/smoke/update-linux-package.smoke.ts
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, statSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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

const EXPECTED_CELLS = 64;
const PACKAGE_MANAGERS = ["dpkg", "apt", "apt-get", "rpm", "dnf"];
const PLACEHOLDER = "its result was not read";
const INSTALLING = "A Cotal update is installing.";
const READY = "Cotal 0.207.0 is installed.";
const RUN_MS = 90_000;
const STATE_DIRECTORY = "/var/lib/cotal-package-update";
const RUNS_DIRECTORY = join(STATE_DIRECTORY, "runs");
const OFF_MARKER = join(STATE_DIRECTORY, "automatic-off");
const POINTER_FILE = join(STATE_DIRECTORY, "last-installed.json");
/** The last-installed pointer as the worker writes it after a verified install (installers/linux-update/package-update pointer()). */
const pointerOf = (id: string): string => `{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"${id}"}\n`;
const UNCONFIRMED = "Cotal couldn\u2019t confirm whether the update finished.";
const ADMINISTRATOR_REFUSED = "the system did not allow this account to start the update";
const ADMINISTRATOR_REMEDY = "no update was started; an administrator can run `cotal update --self`";
const NOT_STARTED = "the system updater did not start";
const NO_UPDATE_STARTED = "No update was started.";
const REGISTRY_CHECK = "Registry latest";
const START_INSTALL = "--system --no-ask-password start cotal-package-update@install.service";
const START_CHECK = "--system --no-ask-password start cotal-package-update@check.service";
const START_ADMIN = "--system start cotal-package-update@admin-install.service";
const START_ASKING_CHECK = "--system start cotal-package-update@check.service";
const LOOK_AT_UNIT = "systemctl status cotal-package-update@install.service";
const ADMINISTRATOR_COMMAND = "sudo systemctl start cotal-package-update@admin-install.service";
/** The two reads of the install unit a joined run makes, as the stand-in logs them (update-linux-package.ts readUnit). */
const READ_INSTALL_DEFINITION = "--system --no-pager show --property=ExecStart --value cotal-package-update@install.service";
const READ_INSTALL_STATE = "--system --no-pager show --property=ActiveState --property=InvocationID cotal-package-update@install.service";
const RECORDS = ["update-attempt.json", "update-recovery.json", "update-recovery-observed.json"];
let passed = 0, failed = 0;
const unreached: string[] = [];
const allRuns: Run[] = [];
const cell = (name: string, ok: boolean): void => { if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`); } };
const notReached = (name: string, why: string): void => { unreached.push(name); console.log(`  NOT REACHED ${name}: ${why}`); };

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
  "  *\" start \"*) ls -A \"$COTAL_HOME\" > \"$STAND_IN_HOME_AT_START\" 2>&1",
  "    case \"$*\" in *--no-ask-password*) [ -z \"$STAND_IN_QUIET_EXIT\" ] || exit \"$STAND_IN_QUIET_EXIT\" ;; esac",
  "    [ -z \"$STAND_IN_RUN_SOURCE\" ] || cp \"$STAND_IN_RUN_SOURCE\" \"$STAND_IN_RUN_TARGET\"",
  "    [ -z \"$STAND_IN_START_SIGNAL\" ] || kill -\"$STAND_IN_START_SIGNAL\" $$",
  "    exit \"${STAND_IN_START_EXIT:-0}\" ;;",
  "  *ExecStart*) [ \"${STAND_IN_SHOW_EXIT:-0}\" = 0 ] || exit \"$STAND_IN_SHOW_EXIT\"; printf '%s\\n' \"$STAND_IN_EXECSTART\"; exit 0 ;;",
  "  *\"--property=ActiveState --property=InvocationID\"*cotal-package-update*)",
  "    [ \"${STAND_IN_STATE_STUCK:-0}\" = 0 ] || exec sleep 60",
  "    [ \"${STAND_IN_STATE_EXIT:-0}\" = 0 ] || exit \"$STAND_IN_STATE_EXIT\"",
  "    if [ \"${STAND_IN_ACTIVE:-0}\" = 1 ] || { [ -n \"$STAND_IN_ACTIVE_INSTANCE\" ] && [ \"${*##* }\" = \"cotal-package-update@$STAND_IN_ACTIVE_INSTANCE.service\" ]; }; then echo ActiveState=activating; elif [ -n \"$STAND_IN_UNIT_STATE\" ]; then echo \"ActiveState=$STAND_IN_UNIT_STATE\"; else echo ActiveState=inactive; fi",
  "    if [ -n \"$STAND_IN_INVOCATION_AFTER\" ] && grep -q ' start ' \"$STAND_IN_LOG\"; then STAND_IN_INVOCATION=$STAND_IN_INVOCATION_AFTER; fi",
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

interface Run { readonly status: number | null; readonly calls: readonly string[]; readonly atStart: readonly string[] | undefined; readonly recordsAfter: number; readonly packageCalls: number; readonly npmCalls: number; readonly output: string; readonly stdout: string; readonly pauseCalls: number; readonly pausePid?: number; readonly pauseElapsed?: number }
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
  readonly active?: boolean; readonly unitState?: string; readonly invocation?: string; readonly stateExit?: number; readonly stateStuck?: boolean; readonly startSignal?: string;
  readonly activeInstance?: "install" | "check";
  readonly runFile?: { readonly name: string; readonly text: string };
  readonly pause?: string;
  /** Run the command in a terminal of its own. */
  readonly terminal?: boolean;
  /** How a start that may not ask for a password ends, with nothing run. */
  readonly quietExit?: number;
  /** What the unit's invocation reads as once a start was asked for. */
  readonly invocationAfter?: string;
  /** Run the command as if by root. */
  readonly root?: boolean;
}
function run(entry: string, args: readonly string[], startExit: number, npm = false, show: Show = "valid", extra: Extra = {}): Run {
  const dir = join(root, `run${++runs}`);
  const home = join(dir, "home"), config = join(dir, "config"), cotal = join(dir, "cotal"), runtime = join(dir, "runtime");
  for (const path of [home, config, cotal, runtime]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const log = join(dir, "calls.log"), atStartFile = join(dir, "home-at-start.log"), packageLog = join(dir, "package-calls.log"), npmLog = join(dir, "npm-calls.log");
  const pauseLog = join(dir, "pause-calls.log");
  writeFileSync(log, "");
  writeFileSync(packageLog, "");
  writeFileSync(npmLog, "");
  const runSource = extra.runFile ? join(dir, "run-file.json") : "";
  if (extra.runFile) writeFileSync(runSource, extra.runFile.text);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:cotal_|(?:https?_proxy|all_proxy|proxy|no_proxy|npm_config_(?:https?_)?proxy)$)/i.test(key)));
  const env: NodeJS.ProcessEnv = {
    ...clean, HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, COTAL_HOME: cotal, COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1", NO_COLOR: "1",
    PATH: `${tools}:${process.env.PATH ?? ""}`, STAND_IN_LOG: log, STAND_IN_HOME_AT_START: atStartFile, STAND_IN_START_EXIT: String(startExit),
    STAND_IN_PACKAGE_LOG: packageLog, STAND_IN_ACTIVE: extra.active ? "1" : "0", STAND_IN_UNIT_STATE: extra.unitState ?? "", STAND_IN_STATE_STUCK: extra.stateStuck ? "1" : "0", STAND_IN_START_SIGNAL: extra.startSignal ?? "",
    STAND_IN_NPM_LOG: npmLog, STAND_IN_INVOCATION: extra.invocation ?? "", STAND_IN_STATE_EXIT: String(extra.stateExit ?? 0), STAND_IN_ACTIVE_INSTANCE: extra.activeInstance ?? "",
    STAND_IN_PAUSE: extra.pause ?? "clear", STAND_IN_PAUSE_LOG: pauseLog, STAND_IN_QUIET_EXIT: extra.quietExit === undefined ? "" : String(extra.quietExit),
    STAND_IN_INVOCATION_AFTER: extra.invocationAfter ?? "", ...(extra.root ? { NODE_OPTIONS: "--import=data:text/javascript,process.getuid=()=>0" } : {}),
    STAND_IN_RUN_SOURCE: runSource, STAND_IN_RUN_TARGET: extra.runFile ? own(join(RUNS_DIRECTORY, extra.runFile.name)) : "",
    ...(existsSync(worker) ? { STAND_IN_EXECSTART: execStart(show).text, STAND_IN_SHOW_EXIT: String(execStart(show).exit) } : { STAND_IN_EXECSTART: "", STAND_IN_SHOW_EXIT: "0" }),
    npm_config_registry: "http://127.0.0.1:1", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "1000",
    ...(npm ? { npm_config_prefix: npmPrefix } : {}),
  };
  const quoted = [process.execPath, entry, ...args].map(part => `'${part.replaceAll("'", "'\\''")}'`).join(" ");
  const [file, argv] = extra.terminal ? ["script", ["-qec", quoted, "/dev/null"]] : [process.execPath, [entry, ...args]];
  const result = spawnSync(file, argv, { cwd: dir, env, encoding: "utf8", timeout: RUN_MS });
  const finished = Date.now();
  const calls = readFileSync(log, "utf8").split("\n").filter(line => line !== "");
  const atStart = existsSync(atStartFile) ? readFileSync(atStartFile, "utf8").split("\n").filter(line => line !== "") : undefined;
  const recordsAfter = readdirSync(cotal).filter(name => RECORDS.includes(name)).length;
  const packageCalls = readFileSync(packageLog, "utf8").split("\n").filter(line => line !== "").length;
  const npmCalls = readFileSync(npmLog, "utf8").split("\n").filter(line => line !== "").length;
  const probes = existsSync(pauseLog) ? readFileSync(pauseLog, "utf8").trim().split("\n") : [];
  const [pausePid, pauseStarted] = probes[0]?.split(" ").map(Number) ?? [];
  return { status: result.status, calls, atStart, recordsAfter, packageCalls, npmCalls, output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
    stdout: result.stdout ?? "", pauseCalls: probes.length, pausePid, pauseElapsed: pauseStarted === undefined ? undefined : finished - pauseStarted };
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
  t1: "at a terminal, an install the system refuses goes on as the administrator install, and its run is reported",
  t2: "at a terminal, an install that is not approved there either is refused and names the administrator's command, exit 2",
  t3: "at a terminal, a refused check starts once more where the system can ask, and its run is reported",
  t4: "at a terminal with --json, a refused install asks nothing and is refused, exit 2",
  t5: "at a terminal as root, a refused install is started once and names the unit to look at, exit 2",
  t6: "at a terminal, an install unit that ran and failed without a run is started once and names the unit to look at, exit 2",
  d3: "a plain install whose start ends with no exit status and leaves no run stays unknown, exit 3",
  e1: "a plain install whose run ended failed lock-wait at the lock says the update didn't start, exit 5",
  e2: "a plain install whose run ended failed stopped at download says the update stopped before installing, exit 5",
  e3: "a check whose run ended failed stopped at check says Cotal couldn't check for updates, exit 5",
  e4: "a plain install whose run never ended, waiting at the lock, stays unknown, exit 3",
  e5: "a plain install whose run never ended, running at check, stays unknown, exit 3",
  e6: "a plain install whose run never ended, running at install, stays unknown, exit 3",
  j1: "a check unit already activating whose runs folder cannot be listed gets no start and ends unknown, not refused",
  n1: "a joined check that never ends says it could not check, while the install twin stays unconfirmed",
  n2: "an activating check with no matching run says it could not check, while the install twin stays unconfirmed",
  n3: "a check reads its own result while an install is activating",
  n4: "an activating check with an install-mode file uses the file's mode; without a file it uses the check instance",
  a1: "the only units started are the install and check instances and the administrator instance, and only a terminal's second check may ask",
  a2: "in every run that started the system updater, the unit's definition was read before the start",
  r8: "no run calls a package manager",
  r9: "no run says the start half's placeholder",
};
const administratorUnit = "systemctl start cotal-package-update@admin-install.service";
/** One pause cell each: what the worker answers, and what the command says and prints with it. */
const PAUSE_ROWS = [
  { name: "clear check", reply: "clear", installs: "clear", text: "available" },
  { name: "running check", reply: "running", installs: "running", text: "available" },
  { name: "paused check", reply: "paused", installs: "paused", text: "available", remedy: administratorUnit },
  { name: "no answer", reply: "unreadable", installs: "unknown", text: "available" },
  { name: "old worker", reply: "old", installs: "unknown", text: "available" },
  { name: "extra output", reply: "extra", installs: "unknown", text: "available" },
  { name: "already current", reply: "paused", installs: "paused", text: "current", remedy: "cotal update --self", off: true },
  { name: "already current and clear", reply: "clear", installs: "clear", text: "current" },
  { name: "already current and running", reply: "running", installs: "running", text: "current" },
  { name: "already current and unreadable", reply: "unreadable", installs: "unknown", text: "current" },
  { name: "failed check", reply: "paused", installs: "paused", text: "failed", remedy: administratorUnit },
  { name: "failed check and clear", reply: "clear", installs: "clear", text: "failed" },
  { name: "failed check and running", reply: "running", installs: "running", text: "failed" },
  { name: "failed check and unreadable", reply: "unreadable", installs: "unknown", text: "failed" },
  { name: "unresolved refusal", reply: "paused", installs: "paused", text: "refused", remedy: administratorUnit },
  { name: "unresolved refusal and clear", reply: "clear", installs: "clear", text: "refused", remedy: administratorUnit },
  { name: "unresolved refusal and running", reply: "running", installs: "running", text: "refused", remedy: administratorUnit },
  { name: "unresolved refusal and unreadable", reply: "unreadable", installs: "unknown", text: "refused", remedy: administratorUnit },
  { name: "slow worker", reply: "slow", installs: "unknown", text: "available", slow: true },
] as const;
const pauseCell = (row: { name: string }): string => `install pause: ${row.name}`;
/** The cells that need no state folder, and the ones that run on either host. Every other cell needs the test-owned folder. */
const WITHOUT_STATE = [names.u0, names.c0];
const ON_ANY_HOST = [names.k0, names.k1, names.p5, names.c5, names.c6, names.s1, names.a1, names.a2, names.r8, names.r9];
/** The cells the declared host cannot reach, or undefined when no host was declared. */
function outOfReach(): readonly string[] | undefined {
  const declared = process.env.COTAL_SMOKE_TEST_OWNED_STATE;
  if (declared === "1") return WITHOUT_STATE;
  if (declared === "0") return [...Object.values(names), ...PAUSE_ROWS.map(pauseCell)].filter(name => !WITHOUT_STATE.includes(name) && !ON_ANY_HOST.includes(name));
  return undefined;
}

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
/** A run file of `mode` at `stage`: ended failed with `code` and changed no when `code` is given, and otherwise not ended. */
const ownEndRun = (id: string, mode: "install" | "check", state: "waiting" | "running" | "ended", stage: string, code: string | null): string => JSON.stringify({
  kind: "cotal-linux-package-update-run", schema: 1, run: id, mode, started: 1000, state, stage, outcome: code === null ? null : "failed",
  code, changed: stage === "install" ? "maybe" : "no", installedBefore: "0.206.0", candidate: state === "waiting" ? null : "0.207.0",
  installedAfter: null, resolvedBy: null, ended: code === null ? null : 2000,
});
const LOCK_WAIT = "The update didn\u2019t start: the updater\u2019s lock stayed held.";
const STOPPED = "The update stopped before installing. It didn\u2019t change the installed Cotal.";
const CHECK_INCOMPLETE = "Cotal couldn\u2019t check for updates.";
const incompleteCheck = (r: Run): boolean => r.status === 3 && r.output.includes(CHECK_INCOMPLETE) && !r.output.includes(UNCONFIRMED);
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

const pauseNotice = "Installs are paused because Cotal couldn’t confirm whether the last update finished.";
const unreadPause = "Cotal couldn’t read whether installs are paused.";

function pauseCases(stateOwned: boolean): void {
  for (const [index, row] of PAUSE_ROWS.entries()) {
    const name = pauseCell(row);
    if (!stateOwned) { notReached(name, "needs a test-owned state folder"); continue; }
    const id = (index + 100).toString(16).padStart(32, "0");
    const current = row.text === "current", failed = row.text === "failed", refused = row.text === "refused";
    const sent = current ? "You are up to date." : failed ? CHECK_INCOMPLETE : refused ? "refused: an earlier update’s result is unconfirmed" : "Cotal 0.207.0 is available.";
    const check = checkRun(id, current ? "none" : "newer-available");
    const text = failed ? ownEndRun(id, "check", "ended", "check", "stopped") : refused
      ? JSON.stringify({ ...JSON.parse(check), mode: "install", outcome: "refused", code: "unresolved" }) : check;
    const args = ["update", refused ? "--self" : "--check"];
    const trial = (pause: string, json = false): Run => {
      setState("off" in row && row.off);
      writeFileSync(own(join(STATE_DIRECTORY, "last-install.json")), pointerOf("a".repeat(32)), { flag: "wx" });
      writeFileSync(own(POINTER_FILE), pointerOf("b".repeat(32)), { flag: "wx" });
      return run(bundleEntry, json ? [...args, "--json"] : args, 0, false, "valid", { pause, runFile: { name: `${id}.json`, text } });
    };
    const control = trial("clear");
    const observed = trial(row.reply);
    const envelope = trial("slow" in row ? "unreadable" : row.reply, true);
    let result: { result?: { installs?: string }; error?: { remedy?: string } } = {};
    try { result = JSON.parse(envelope.stdout) as typeof result; } catch { /* a missing envelope fails this cell */ }
    const status = failed ? 5 : refused ? 2 : 0;
    const remedy = "remedy" in row ? row.remedy : undefined;
    const textOf = (r: Run) => r.output.replace(/\s+/g, " ");
    const noNotice = (r: Run) => !r.output.includes(pauseNotice) && !r.output.includes(unreadPause);
    const saysPause = !failed && !refused && row.installs === "paused";
    const saysUnknown = !failed && !refused && row.installs === "unknown";
    let stopped = true;
    if ("slow" in row) {
      stopped = !!observed.pausePid && (observed.pauseElapsed ?? 0) >= 19_500 && (observed.pauseElapsed ?? Infinity) < 30_000;
      try { process.kill(observed.pausePid ?? process.pid, 0); stopped = false; }
      catch (error) { stopped &&= (error as NodeJS.ErrnoException).code === "ESRCH"; }
    }
    cell(name, [control, observed, envelope].every(r => r.status === status && r.pauseCalls === 1 && stayedInPackage(r))
      && textOf(control).includes(sent) && noNotice(control) && textOf(observed).includes(sent)
      && observed.output.includes(pauseNotice) === saysPause && observed.output.includes(unreadPause) === saysUnknown
      && (remedy === undefined || textOf(observed).includes(remedy)) && result.result?.installs === row.installs
      && (failed || refused ? (remedy === undefined ? result.error?.remedy === undefined : result.error?.remedy?.includes(remedy) === true)
        : result.error === undefined)
      && (!refused || control.output === observed.output) && stopped);
    allRuns.push(control, observed, envelope);
  }
}

try {
  const npmRun = run(npmEntry, ["update", "--self"], 0, true);
  const npmJson = run(npmEntry, ["update", "--self", "--json"], 0, true);
  line("npm_layout", npmRun);
  if (npmRun.status === null) notReached(names.k0, "the run did not end");
  else cell(names.k0, updaterCalls(npmRun).length === 0 && updaterCalls(npmJson).length === 0
    && npmJson.status === 2 && npmJson.stdout.includes("UNSUPPORTED"));

  const noWorker = run(bundleEntry, ["update", "--self"], 0);
  line("bundle_without_worker", noWorker);
  if (noWorker.status === null) notReached(names.k1, "the run did not end"); else cell(names.k1, updaterCalls(noWorker).length === 0 && noWorker.status !== 0);
  allRuns.push(npmRun, npmJson, noWorker);

  writeFileSync(worker, `#!/bin/bash
[[ "$*" == paused ]] || exit 2
printf '%s %s\n' "$$" "$(date +%s%3N)" >> "$STAND_IN_PAUSE_LOG"
case "$STAND_IN_PAUSE" in
  clear|running|paused) printf '%s\n' "$STAND_IN_PAUSE" ;;
  unreadable) exit 1 ;;
  old) exit 2 ;;
  extra) printf 'paused\nextra\n' ;;
  slow) exec sleep 60 ;;
esac
`, { mode: 0o755 });
  const stateOwned = testOwnedState();

  const withoutState = (): [Run, Run, boolean] => {
    // The test-owned path is inside a disposable /var/lib. Move it aside for the missing-folder controls.
    const saved = `${STATE_DIRECTORY}.smoke-held`;
    const canMove = stateOwned && process.env.COTAL_SMOKE_PRIVATE_VAR_LIB === "1" && !existsSync(saved);
    if (canMove) renameSync(STATE_DIRECTORY, saved);
    try { return [run(bundleEntry, ["update", "--self"], 0), run(bundleEntry, ["update", "--check"], 0), !existsSync(STATE_DIRECTORY)]; }
    finally { if (canMove) renameSync(saved, STATE_DIRECTORY); }
  };
  const [unread, check, absent] = withoutState();
  allRuns.push(unread);
  line("package_owned_setting_unread", unread);
  if (unread.status === null) notReached(names.u0, "the run did not end");
  else if (!absent) notReached(names.u0, "this host has a system updater state folder, so the setting may read");
  else cell(names.u0, !updaterRead(unread) && unread.status === 2 && stayedInPackage(unread));

  allRuns.push(check);
  line("package_owned_check", check);
  if (check.status === null) notReached(names.p5, "the run did not end");
  else cell(names.p5, starts(check) === 1 && startCalls(check)[0] === START_CHECK && unitReadFirst(check));
  if (check.status === null) notReached(names.c0, "the run did not end");
  else if (!absent) notReached(names.c0, "this host has a system updater state folder, so a run may be read");
  else cell(names.c0, starts(check) === 1 && incompleteCheck(check) && stayedInPackage(check));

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
    else if (expect === "not-started") cell(name, quiet && failedStart.status === 2 && failedStart.output.includes(NOT_STARTED) && failedStart.output.includes(NO_UPDATE_STARTED)
      && failedStart.output.replace(/\s+/g, " ").includes(ADMINISTRATOR_COMMAND));
    else cell(name, quiet && failedStart.status === 3 && failedStart.output.includes(UNCONFIRMED));
  }
  // The system wants a password and a person is at a terminal: the second start may ask there.
  for (const [key, args, quietExit, askedExit, extra, order, holds] of [
    ["t1", ["--self"], 1, 0, { runFile: { name: `${"7".repeat(32)}.json`, text: JSON.stringify({ ...JSON.parse(installRun("7".repeat(32))), mode: "admin-install" }) } },
      [START_INSTALL, START_ADMIN], (r: Run) => r.status === 0 && r.output.includes(READY)],
    ["t2", ["--self"], 1, 4, {}, [START_INSTALL, START_ADMIN], (r: Run) => r.status === 2 && r.output.includes(ADMINISTRATOR_REFUSED) && r.output.replace(/\s+/g, " ").includes(ADMINISTRATOR_COMMAND)],
    ["t3", ["--check"], 1, 0, { runFile: { name: `${"8".repeat(32)}.json`, text: checkRun("8".repeat(32), "newer-available") } },
      [START_CHECK, START_ASKING_CHECK], (r: Run) => r.status === 0 && r.output.includes("Cotal 0.207.0 is available.")],
    ["t4", ["--self", "--json"], 1, 0, {}, [START_INSTALL], (r: Run) => r.status === 2 && r.output.includes("DEPENDENCY_UNAVAILABLE")],
    ["t5", ["--self"], 1, 0, { root: true }, [START_INSTALL], (r: Run) => r.status === 2 && r.output.replace(/\s+/g, " ").includes(LOOK_AT_UNIT)],
    ["t6", ["--self"], 1, 0, { unitState: "failed", invocationAfter: "6".repeat(32) }, [START_INSTALL], (r: Run) => r.status === 2 && r.output.replace(/\s+/g, " ").includes(LOOK_AT_UNIT)],
  ] as const) {
    const name = names[key];
    if (!needState(name)) continue;
    setState(false);
    if (key === "t1") writeFileSync(own(POINTER_FILE), pointerOf("7".repeat(32)), { flag: "wx" });
    const terminal = run(bundleEntry, ["update", ...args], askedExit, false, "valid", { ...extra, terminal: true, quietExit });
    allRuns.push(terminal);
    line(`terminal_${key}`, terminal);
    if (terminal.status === null) { notReached(name, "the run did not end"); continue; }
    cell(name, JSON.stringify(startCalls(terminal)) === JSON.stringify(order) && holds(terminal) && terminal.recordsAfter === 0 && stayedInPackage(terminal));
  }
  // A start that leaves a run the worker ended on its own before stage install reads as that record, and one that never ended
  // stays unknown, whatever the unit says: the unit reads failed throughout.
  for (const [key, digit, mode, state, stage, code, said] of [
    ["e1", "1", "install", "ended", "lock", "lock-wait", LOCK_WAIT], ["e2", "2", "install", "ended", "download", "stopped", STOPPED],
    ["e3", "3", "check", "ended", "check", "stopped", CHECK_INCOMPLETE], ["e4", "4", "install", "waiting", "lock", null, UNCONFIRMED],
    ["e5", "5", "install", "running", "check", null, UNCONFIRMED], ["e6", "6", "install", "running", "install", null, UNCONFIRMED],
  ] as const) {
    const name = names[key];
    if (!needState(name)) continue;
    setState(false);
    const id = digit.repeat(32);
    const args = mode === "check" ? ["update", "--check"] : ["update", "--self"];
    const left = run(bundleEntry, args, 1, false, "valid", { unitState: "failed", runFile: { name: `${id}.json`, text: ownEndRun(id, mode, state, stage, code) } });
    allRuns.push(left);
    line(`package_owned_own_end_${key}`, left);
    if (left.status === null) { notReached(name, "the run did not end"); continue; }
    const quiet = starts(left) === 1 && left.recordsAfter === 0 && stayedInPackage(left);
    cell(name, quiet && left.status === (code === null ? 3 : 5) && left.output.includes(said) && (code === null || !left.output.includes(UNCONFIRMED)));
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
    const id = "f".repeat(32), other = "e".repeat(32);
    // The same joined run three times, beside a second ended installed run in its own file: with no last-installed pointer, and with
    // a pointer naming the second run, it is not proven; with the worker's pointer naming it, it is. Only the pointer changes.
    const joinedState = [{ name: `${id}.json`, text: installRun(id) }, { name: `${other}.json`, text: installRun(other) }];
    // Each run reads the unit's definition and then its state, and makes no other systemctl call at all, on this unit or any other:
    // it joined and started nothing.
    const joinedReads = (r: Run): boolean => r.calls.length === 2 && r.calls[0] === READ_INSTALL_DEFINITION && r.calls[1] === READ_INSTALL_STATE;
    setState(false, joinedState);
    const unproven = run(bundleEntry, ["update", "--self"], 0, false, "valid", { active: true, invocation: id });
    allRuns.push(unproven);
    line("package_owned_unit_activating_no_pointer", unproven);
    const unprovenInstalling = unproven.output.split(INSTALLING).length - 1;
    console.log(`  COUNT unit_activating_no_pointer installing_lines=${unprovenInstalling}`);
    setState(false, joinedState);
    writeFileSync(own(POINTER_FILE), pointerOf(other), { flag: "wx" });
    const otherPointer = run(bundleEntry, ["update", "--self"], 0, false, "valid", { active: true, invocation: id });
    allRuns.push(otherPointer);
    line("package_owned_unit_activating_other_pointer", otherPointer);
    const otherInstalling = otherPointer.output.split(INSTALLING).length - 1;
    console.log(`  COUNT unit_activating_other_pointer installing_lines=${otherInstalling}`);
    setState(false, joinedState);
    writeFileSync(own(POINTER_FILE), pointerOf(id), { flag: "wx" });
    const alreadyActive = run(bundleEntry, ["update", "--self"], 0, false, "valid", { active: true, invocation: id });
    allRuns.push(alreadyActive);
    line("package_owned_unit_activating", alreadyActive);
    const installingLines = alreadyActive.output.split(INSTALLING).length - 1;
    console.log(`  COUNT unit_activating installing_lines=${installingLines}`);
    if (unproven.status === null || otherPointer.status === null || alreadyActive.status === null) notReached(names.r7, "the run did not end");
    else cell(names.r7, joinedReads(unproven) && unprovenInstalling === 0 && unproven.status === 3 && unproven.output.includes(UNCONFIRMED)
      && !unproven.output.includes(READY)
      && joinedReads(otherPointer) && otherInstalling === 0 && otherPointer.status === 3 && otherPointer.output.includes(UNCONFIRMED)
      && !otherPointer.output.includes(READY)
      && joinedReads(alreadyActive) && installingLines === 0 && alreadyActive.status === 0 && alreadyActive.output.includes(READY)
      && !alreadyActive.output.includes(UNCONFIRMED));
  }

  const stateCells: [keyof typeof names, Extra, readonly { readonly name: string; readonly text: string }[], (r: Run) => boolean][] = [
    ["c1", { runFile: { name: `${"c".repeat(32)}.json`, text: checkRun("c".repeat(32), "none") } }, [], r => starts(r) === 1 && r.status === 0 && stayedInPackage(r)],
    ["c2", { runFile: { name: `${"d".repeat(32)}.json`, text: checkRun("d".repeat(32), "newer-available") } }, [], r => starts(r) === 1 && r.status === 0 && stayedInPackage(r)],
    ["c3", { active: true, invocation: "e".repeat(32) }, [{ name: `${"e".repeat(32)}.json`, text: checkRun("e".repeat(32), "none") }], r => starts(r) === 0 && r.status === 0],
    ["c4", {}, [], r => starts(r) === 1 && incompleteCheck(r)],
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
  pauseCases(stateOwned);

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
    else cell(names.j1, starts(unlisted) === 0 && incompleteCheck(unlisted) && stayedInPackage(unlisted));
  }

  for (const [key, running] of [["n1", true], ["n2", false]] as const) {
    if (!needState(names[key])) continue;
    const id = "a".repeat(32);
    const joined = (mode: "check" | "install"): Run => {
      setState(false, running ? [{ name: `${id}.json`, text: ownEndRun(id, mode, "running", "check", null) }] : []);
      const result = run(bundleEntry, ["update", mode === "check" ? "--check" : "--self"], 0, false, "valid", { active: true, invocation: id });
      allRuns.push(result);
      line(`${key}_${mode}`, result);
      return result;
    };
    const check = joined("check"), install = joined("install");
    cell(names[key], starts(check) === 0 && incompleteCheck(check) && stayedInPackage(check)
      && starts(install) === 0 && install.status === 3 && install.output.includes(UNCONFIRMED) && !install.output.includes(CHECK_INCOMPLETE));
  }

  if (needState(names.n3)) {
    const installId = "a".repeat(32), checkId = "b".repeat(32);
    const running = [{ name: `${installId}.json`, text: ownEndRun(installId, "install", "running", "check", null) }];
    const active = { activeInstance: "install", invocation: installId } as const;
    setState(false, running);
    const current = run(bundleEntry, ["update", "--check"], 0, false, "valid", {
      ...active, runFile: { name: `${checkId}.json`, text: checkRun(checkId, "none") },
    });
    setState(false, running);
    const missing = run(bundleEntry, ["update", "--check"], 0, false, "valid", active);
    allRuns.push(current, missing);
    line("n3_current", current);
    line("n3_missing", missing);
    const onlyCheckStarted = (r: Run): boolean => starts(r) === 1 && startCalls(r)[0] === START_CHECK && stayedInPackage(r);
    cell(names.n3, onlyCheckStarted(current) && current.status === 0 && current.output.includes("You are up to date.")
      && !current.output.includes(UNCONFIRMED) && !current.output.includes(CHECK_INCOMPLETE)
      && onlyCheckStarted(missing) && incompleteCheck(missing));
  }

  if (needState(names.n4)) {
    const id = "a".repeat(32);
    const active = { active: true, invocation: id };
    setState(false, [{ name: `${id}.json`, text: ownEndRun(id, "install", "running", "check", null) }]);
    const named = run(bundleEntry, ["update", "--check"], 0, false, "valid", active);
    setState(false);
    const missing = run(bundleEntry, ["update", "--check"], 0, false, "valid", active);
    allRuns.push(named, missing);
    line("n4_named", named);
    line("n4_missing", missing);
    cell(names.n4, starts(named) === 0 && named.status === 3 && named.output.includes(UNCONFIRMED) && !named.output.includes(CHECK_INCOMPLETE)
      && starts(missing) === 0 && incompleteCheck(missing) && stayedInPackage(named) && stayedInPackage(missing));
  }

  // The two properties an access review reads, over every run above. Both are NOT REACHED while no run made a start, so they never
  // pass for want of anything to look at.
  const started = allRuns.filter(r => starts(r) > 0);
  if (started.length === 0) { notReached(names.a1, "no run started the system updater, so there is no start to read"); notReached(names.a2, "no run started the system updater, so there is no start to read"); }
  else {
    const everyStart = started.flatMap(r => startCalls(r));
    const allowed = [START_INSTALL, START_CHECK, START_ADMIN, START_ASKING_CHECK];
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

const ran = passed + failed + unreached.length;
if (ran !== EXPECTED_CELLS) { failed++; console.log(`  ✗ FAIL: the suite ran ${ran} of its ${EXPECTED_CELLS} cells`); }
if (unreached.length > 0) console.log(`NOT REACHED: ${unreached.length} cell(s) were not put to the code, so this run proves nothing for them`);
const expected = outOfReach();
if (expected) {
  for (const name of unreached.filter(name => !expected.includes(name))) { failed++; console.log(`  ✗ FAIL: the declared host reaches this cell, but it was not reached: ${name}`); }
  for (const name of expected.filter(name => !unreached.includes(name))) { failed++; console.log(`  ✗ FAIL: the declared host cannot reach this cell, but it ran: ${name}`); }
}
console.log(`update-linux-package.smoke: ${passed} passed, ${failed} failed, ${unreached.length} not reached`);
emitSentinel({ passed, failed });
process.exit(failed > 0 || (unreached.length > 0 && !expected) ? 1 : 0);
