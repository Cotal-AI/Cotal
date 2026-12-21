/**
 * LAB, not product and not gated: the repro for how `cotal update` reads the pause that last-install.json sets. Predictions:
 * lab/9442/PREDICTIONS.md (main), lab/9442/PREDICTIONS-fix.md (the fix head) and lab/9442/PREDICTIONS-fix2.md (the fold head, and
 * every table's values for L5-L8), each committed before the suite that checks it. LAB_EXPECT=main|fix|fix2 picks the table; main
 * is the default.
 *
 * The machinery is lab/9436/pointer.smoke.ts's, itself from bin/smoke/update-linux-package.smoke.ts: the real `cotal.js` of the
 * built CLI in a process of its own over a scratch package layout, with `systemctl` and npm stand-ins found first on PATH; the
 * stand-in `systemctl` copies the cell's run file into runs/ at the start, as the worker would. Its rules hold: a non-root account
 * only; `/var/lib/cotal-package-update` must be a real directory owned by this account and EMPTY at the start, or every cell reads
 * NOT REACHED and nothing is touched; only the exact files it wrote are removed, by name, and the runs/ folder it made; only labels
 * and counts are printed.
 *
 * Each cell writes last-install.json and last-installed.json, then runs `update --self` or `update --check`. R is the run the start
 * leaves, P an earlier proven run, U an earlier unresolved one:
 *  L1  last-install R, last-installed P; R ended installed;
 *  L2  last-install U, last-installed P; R a plain install that ended refused unresolved;
 *  L3  last-install U, last-installed P; `--check`, R ended none;
 *  L4  last-install U, last-installed P; `--check`, R ended newer-available;
 *  B1  last-install broken, last-installed P; R refused unresolved;
 *  B2  last-install broken, last-installed P; `--check`, R ended none;
 *  B3  last-install broken, last-installed R; R ended installed;
 *  C1  control: both name R; R ended installed;
 *  C2  control: both name P; `--check`, R ended none;
 *  L5  last-install U, last-installed P, and U's run file ended (failed at its install command); `--check`, R ended none;
 *  L6  the same; `--check`, R ended newer-available;
 *  L7  last-install U, last-installed P, and U's run file still running at install; `--check`, R ended none;
 *  L8  the same; `--self`, R ended installed.
 * Each cell records the exit and nine booleans, each one exact text: unconfirmed, the worker's pause sentence, the app's paused
 * sentence, each administrator remedy in either of its two forms (a failure's, or the UPDATES_PAUSED warning's), the current, ready
 * and available sentences, and the warning's note. It checks them against the chosen table, and writes one raw file `<cell>.txt` to
 * LAB_OUT, with a tally in `tally.txt`.
 *
 * Needs the CLI built (`bin/dist`). Run: LAB_OUT=<dir> tsx lab/9442/last-install.smoke.ts
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (process.platform !== "linux") { console.log("SKIP: the system updater is Linux only"); process.exit(1); }
if (process.getuid?.() === 0) { console.log("SKIP: these cells need an unprivileged account"); process.exit(1); }

const repo = resolve(import.meta.dirname, "../..");
const out = process.env.LAB_OUT;
if (!out) { console.log("  ✗ FAIL: LAB_OUT is not set"); process.exit(1); }
mkdirSync(out, { recursive: true });
if (!existsSync(join(repo, "bin/dist/cotal.js"))) { console.log("  ✗ FAIL: the CLI is not built"); process.exit(1); }

const EXPECTED_CELLS = 13;
const EXPECT = process.env.LAB_EXPECT ?? "main";
if (EXPECT !== "main" && EXPECT !== "fix" && EXPECT !== "fix2") { console.log("  ✗ FAIL: LAB_EXPECT is neither main, fix nor fix2"); process.exit(1); }
const RUN_MS = 90_000;
const STATE_DIRECTORY = "/var/lib/cotal-package-update";
const RUNS_DIRECTORY = join(STATE_DIRECTORY, "runs");
const LAST_INSTALLED = join(STATE_DIRECTORY, "last-installed.json");
const LAST_INSTALL = join(STATE_DIRECTORY, "last-install.json");
const UNCONFIRMED = "Cotal couldn\u2019t confirm whether the update finished. It may have changed the installed Cotal.";
const PAUSE = "refused: an earlier update\u2019s result is unconfirmed, so installs are paused until an administrator installs the update";
const PAUSED = "Automatic updates are paused because Cotal couldn\u2019t confirm whether the last update finished. An administrator can install the update to continue.";
const REMEDY_ON = "an administrator can install the update with `systemctl start cotal-package-update@admin-install.service`";
const REMEDY_OFF = "an administrator can install the update with `cotal update --self`";
// The UPDATES_PAUSED warning's forms of the same two remedies, and its note.
const REMEDY_ON_WARNING = "An administrator can install the update with `systemctl start cotal-package-update@admin-install.service`.";
const REMEDY_OFF_WARNING = "An administrator can install the update with `cotal update --self`.";
const NOTE = "Installs are paused because Cotal couldn\u2019t confirm whether an earlier update finished.";
const CURRENT = "You are up to date.";
const READY = "Cotal 0.207.0 is installed.";
const AVAILABLE = "Cotal 0.207.0 is available.";
const RUN = "a".repeat(32), PROVEN = "b".repeat(32), UNRESOLVED = "c".repeat(32);
const pointer = (id: string) => `{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"${id}"}\n`;

let passed = 0, failed = 0, unreached = 0;
const cell = (name: string, ok: boolean): void => { if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`); } };
const notReached = (name: string, why: string): void => { unreached++; console.log(`  NOT REACHED ${name}: ${why}`); };

const root = mkdtempSync(join(tmpdir(), "lab-9442-"));

/** A copy of the built CLI as an installed runtime at `dir`, as bin/smoke/update-linux-package.smoke.ts makes it. */
function runtimeAt(dir: string): string {
  mkdirSync(dir, { recursive: true });
  cpSync(join(repo, "bin/dist"), join(dir, "dist"), { recursive: true });
  cpSync(join(repo, "bin/package.json"), join(dir, "package.json"));
  symlinkSync(join(repo, "bin/node_modules"), join(dir, "node_modules"));
  writeFileSync(join(dir, "desktop-runtime.json"), "{}");
  return join(dir, "dist/cotal.js");
}
const bundle = join(root, "Cotal");
const entry = runtimeAt(join(bundle, "runtime"));
writeFileSync(join(bundle, "package-format"), "deb\n");
const worker = join(bundle, "package-update");
writeFileSync(worker, "#!/bin/bash\n", { mode: 0o755 });

const tools = join(root, "tools");
mkdirSync(tools);
writeFileSync(join(tools, "systemctl"), [
  "#!/bin/sh",
  "printf '%s\\n' \"$*\" >> \"$STAND_IN_LOG\"",
  "case \"$*\" in",
  "  *\" start \"*) [ -z \"$STAND_IN_RUN_SOURCE\" ] || cp \"$STAND_IN_RUN_SOURCE\" \"$STAND_IN_RUN_TARGET\"; exit 0 ;;",
  "  *ExecStart*) printf '%s\\n' \"$STAND_IN_EXECSTART\"; exit 0 ;;",
  "  *\"--property=ActiveState --property=InvocationID\"*cotal-package-update*) echo ActiveState=inactive; echo InvocationID=; exit 0 ;;",
  "  *\"show --property=ActiveState\"*) echo inactive; exit 0 ;;",
  "esac",
  "exit 1",
  "",
].join("\n"));
chmodSync(join(tools, "systemctl"), 0o755);
writeFileSync(join(tools, "npm"), "#!/bin/sh\nexit 1\n");
chmodSync(join(tools, "npm"), 0o755);
const execStart = `{ path=/bin/bash ; argv[]=/bin/bash ${realpathSync(worker)} install ; ignore_errors=no ; start_time=[n/a] ; stop_time=[n/a] ; pid=0 ; code=(null) ; status=0/0 }`;

/** The state folder is this suite's only when root made it for this account, empty, in a disposable container. */
let createdRuns = false;
function testOwnedState(): boolean {
  try {
    const state = lstatSync(STATE_DIRECTORY);
    if (!state.isDirectory() || state.uid !== process.getuid?.() || readdirSync(STATE_DIRECTORY).length !== 0) return false;
    mkdirSync(RUNS_DIRECTORY);
    createdRuns = true;
    return true;
  } catch { return false; }
}
/** The exact paths this suite put in the state folder: the only things it ever removes there. */
const written = new Set<string>();
const own = (path: string): string => { written.add(path); return path; };
function removeWritten(): void {
  for (const path of written) {
    try { chmodSync(path, 0o600); } catch { /* a symlink or a path already gone */ }
    rmSync(path, { force: true });
  }
  written.clear();
}

interface Flags {
  readonly unconfirmed: boolean; readonly pause: boolean; readonly paused: boolean; readonly remedyOn: boolean; readonly remedyOff: boolean;
  readonly current: boolean; readonly ready: boolean; readonly available: boolean; readonly note: boolean;
}
interface Result extends Flags { readonly exit: number | null }
/** One `cotal update <flag>` whose start leaves `runFile` in runs/, as the worker would. */
function run(flag: "--self" | "--check", runFile: string, label: string): Result {
  const dir = join(root, label);
  const home = join(dir, "home"), config = join(dir, "config"), cotal = join(dir, "cotal"), runtime = join(dir, "runtime");
  for (const path of [home, config, cotal, runtime]) mkdirSync(path, { recursive: true, mode: 0o700 });
  const log = join(dir, "calls.log"), source = join(dir, "run-file.json");
  writeFileSync(log, "");
  writeFileSync(source, runFile);
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:cotal_|(?:https?_proxy|all_proxy|proxy|no_proxy|npm_config_(?:https?_)?proxy)$)/i.test(key)));
  const env: NodeJS.ProcessEnv = {
    ...clean, HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, COTAL_HOME: cotal, COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1", NO_COLOR: "1",
    PATH: `${tools}:${process.env.PATH ?? ""}`, STAND_IN_LOG: log, STAND_IN_EXECSTART: execStart,
    STAND_IN_RUN_SOURCE: source, STAND_IN_RUN_TARGET: own(join(RUNS_DIRECTORY, `${RUN}.json`)),
    npm_config_registry: "http://127.0.0.1:1", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "1000",
  };
  const result = spawnSync(process.execPath, [entry, "update", flag], { cwd: dir, env, encoding: "utf8", timeout: RUN_MS });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  return {
    exit: result.status, unconfirmed: output.includes(UNCONFIRMED), pause: output.includes(PAUSE), paused: output.includes(PAUSED),
    remedyOn: output.includes(REMEDY_ON) || output.includes(REMEDY_ON_WARNING), remedyOff: output.includes(REMEDY_OFF) || output.includes(REMEDY_OFF_WARNING),
    current: output.includes(CURRENT), ready: output.includes(READY), available: output.includes(AVAILABLE), note: output.includes(NOTE),
  };
}

const ended = (fields: Record<string, unknown>): string => JSON.stringify({
  kind: "cotal-linux-package-update-run", schema: 1, run: RUN, mode: "install", started: 1000, state: "ended", stage: "install",
  outcome: "installed", code: null, changed: "yes", installedBefore: "0.206.0", candidate: "0.207.0", installedAfter: "0.207.0",
  resolvedBy: null, ended: 2000, ...fields,
});
const INSTALLED = ended({});
const REFUSED = ended({ stage: "check", outcome: "refused", code: "unresolved", changed: "no", installedAfter: null });
const CHECK_NONE = ended({ mode: "check", stage: "check", outcome: "none", changed: "no", candidate: null, installedAfter: null });
const CHECK_NEWER = ended({ mode: "check", stage: "check", outcome: "newer-available", changed: "no", installedAfter: null });
const BROKEN = '{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"not a run id"}\n';
// U's own run file: ended after failing at its install command, or still running there. Both are valid run files.
const U_ENDED = JSON.stringify({
  kind: "cotal-linux-package-update-run", schema: 1, run: UNRESOLVED, mode: "install", started: 500, state: "ended", stage: "install",
  outcome: "failed", code: "install", changed: "maybe", installedBefore: "0.206.0", candidate: "0.207.0", installedAfter: null, resolvedBy: null, ended: 600,
});
const U_RUNNING = JSON.stringify({
  kind: "cotal-linux-package-update-run", schema: 1, run: UNRESOLVED, mode: "install", started: 500, state: "running", stage: "install",
  outcome: null, code: null, changed: "maybe", installedBefore: "0.206.0", candidate: "0.207.0", installedAfter: null, resolvedBy: null, ended: null,
});

interface Cell {
  readonly key: string; readonly flag: "--self" | "--check"; readonly runFile: string;
  readonly lastInstall: string; readonly lastInstalled: string;
  /** U's own run file, written into runs/ before the start, when the cell has one. */
  readonly unresolvedRun?: string;
  readonly expect: Readonly<Record<"main" | "fix" | "fix2", Flags & { readonly exit: number }>>;
}
/** One row of a prediction table: exit, then unconfirmed, pause, paused, remedy_on, remedy_off, current, ready, available, note as
 *  0 or 1. */
const row = (exit: number, ...bits: readonly [number, number, number, number, number, number, number, number, number]): Flags & { readonly exit: number } => ({
  exit, unconfirmed: bits[0] === 1, pause: bits[1] === 1, paused: bits[2] === 1, remedyOn: bits[3] === 1, remedyOff: bits[4] === 1,
  current: bits[5] === 1, ready: bits[6] === 1, available: bits[7] === 1, note: bits[8] === 1,
});
// PREDICTIONS.md (main, with note 0), PREDICTIONS-fix.md (fix) and PREDICTIONS-fix2.md (fix2, and every table's L5-L8), row for row.
const cells: readonly Cell[] = [
  { key: "L1", flag: "--self", runFile: INSTALLED, lastInstall: pointer(RUN), lastInstalled: pointer(PROVEN),
    expect: { main: row(3, 1, 0, 0, 0, 0, 0, 0, 0, 0), fix: row(3, 0, 0, 1, 1, 0, 0, 0, 0, 0), fix2: row(3, 0, 0, 1, 1, 0, 0, 0, 0, 0) } },
  { key: "L2", flag: "--self", runFile: REFUSED, lastInstall: pointer(UNRESOLVED), lastInstalled: pointer(PROVEN),
    expect: { main: row(2, 0, 1, 0, 0, 0, 0, 0, 0, 0), fix: row(2, 0, 1, 0, 1, 0, 0, 0, 0, 0), fix2: row(2, 0, 1, 0, 1, 0, 0, 0, 0, 0) } },
  { key: "L3", flag: "--check", runFile: CHECK_NONE, lastInstall: pointer(UNRESOLVED), lastInstalled: pointer(PROVEN),
    expect: { main: row(0, 0, 0, 0, 0, 0, 1, 0, 0, 0), fix: row(0, 0, 0, 0, 1, 0, 1, 0, 0, 1), fix2: row(0, 0, 0, 0, 0, 0, 1, 0, 0, 0) } },
  { key: "L4", flag: "--check", runFile: CHECK_NEWER, lastInstall: pointer(UNRESOLVED), lastInstalled: pointer(PROVEN),
    expect: { main: row(0, 0, 0, 0, 0, 0, 0, 0, 1, 0), fix: row(0, 0, 0, 0, 1, 0, 0, 0, 1, 1), fix2: row(0, 0, 0, 0, 0, 0, 0, 0, 1, 0) } },
  { key: "B1", flag: "--self", runFile: REFUSED, lastInstall: BROKEN, lastInstalled: pointer(PROVEN),
    expect: { main: row(2, 0, 1, 0, 0, 0, 0, 0, 0, 0), fix: row(2, 0, 1, 0, 1, 0, 0, 0, 0, 0), fix2: row(2, 0, 1, 0, 1, 0, 0, 0, 0, 0) } },
  { key: "B2", flag: "--check", runFile: CHECK_NONE, lastInstall: BROKEN, lastInstalled: pointer(PROVEN),
    expect: { main: row(0, 0, 0, 0, 0, 0, 1, 0, 0, 0), fix: row(0, 0, 0, 0, 1, 0, 1, 0, 0, 1), fix2: row(0, 0, 0, 0, 1, 0, 1, 0, 0, 1) } },
  { key: "B3", flag: "--self", runFile: INSTALLED, lastInstall: BROKEN, lastInstalled: pointer(RUN),
    expect: { main: row(0, 0, 0, 0, 0, 0, 0, 1, 0, 0), fix: row(0, 0, 0, 0, 1, 0, 0, 1, 0, 1), fix2: row(0, 0, 0, 0, 1, 0, 0, 1, 0, 1) } },
  { key: "C1", flag: "--self", runFile: INSTALLED, lastInstall: pointer(RUN), lastInstalled: pointer(RUN),
    expect: { main: row(0, 0, 0, 0, 0, 0, 0, 1, 0, 0), fix: row(0, 0, 0, 0, 0, 0, 0, 1, 0, 0), fix2: row(0, 0, 0, 0, 0, 0, 0, 1, 0, 0) } },
  { key: "C2", flag: "--check", runFile: CHECK_NONE, lastInstall: pointer(PROVEN), lastInstalled: pointer(PROVEN),
    expect: { main: row(0, 0, 0, 0, 0, 0, 1, 0, 0, 0), fix: row(0, 0, 0, 0, 0, 0, 1, 0, 0, 0), fix2: row(0, 0, 0, 0, 0, 0, 1, 0, 0, 0) } },
  { key: "L5", flag: "--check", runFile: CHECK_NONE, lastInstall: pointer(UNRESOLVED), lastInstalled: pointer(PROVEN), unresolvedRun: U_ENDED,
    expect: { main: row(0, 0, 0, 0, 0, 0, 1, 0, 0, 0), fix: row(0, 0, 0, 0, 1, 0, 1, 0, 0, 1), fix2: row(0, 0, 0, 0, 1, 0, 1, 0, 0, 1) } },
  { key: "L6", flag: "--check", runFile: CHECK_NEWER, lastInstall: pointer(UNRESOLVED), lastInstalled: pointer(PROVEN), unresolvedRun: U_ENDED,
    expect: { main: row(0, 0, 0, 0, 0, 0, 0, 0, 1, 0), fix: row(0, 0, 0, 0, 1, 0, 0, 0, 1, 1), fix2: row(0, 0, 0, 0, 1, 0, 0, 0, 1, 1) } },
  { key: "L7", flag: "--check", runFile: CHECK_NONE, lastInstall: pointer(UNRESOLVED), lastInstalled: pointer(PROVEN), unresolvedRun: U_RUNNING,
    expect: { main: row(0, 0, 0, 0, 0, 0, 1, 0, 0, 0), fix: row(0, 0, 0, 0, 1, 0, 1, 0, 0, 1), fix2: row(0, 0, 0, 0, 0, 0, 1, 0, 0, 0) } },
  { key: "L8", flag: "--self", runFile: INSTALLED, lastInstall: pointer(UNRESOLVED), lastInstalled: pointer(PROVEN), unresolvedRun: U_RUNNING,
    expect: { main: row(3, 1, 0, 0, 0, 0, 0, 0, 0, 0), fix: row(3, 0, 0, 1, 1, 0, 0, 0, 0, 0), fix2: row(3, 1, 0, 0, 0, 0, 0, 0, 0, 0) } },
];
const KEYS = ["unconfirmed", "pause", "paused", "remedyOn", "remedyOff", "current", "ready", "available", "note"] as const;
const LABELS: Readonly<Record<(typeof KEYS)[number], string>> = {
  unconfirmed: "unconfirmed", pause: "pause", paused: "paused", remedyOn: "remedy_on", remedyOff: "remedy_off", current: "current", ready: "ready", available: "available",
  note: "note",
};

const tally: string[] = [];
const raw = (key: string, lines: readonly string[]): void => writeFileSync(join(out, `${key}.txt`), `${lines.join("\n")}\n`);
const bit = (value: boolean): number => value ? 1 : 0;
try {
  const owned = testOwnedState();
  for (const c of cells) {
    if (!owned) { notReached(c.key, "no empty, test-owned system updater state folder on this host"); raw(c.key, ["not-reached"]); tally.push(`${c.key} not-reached`); continue; }
    removeWritten();
    writeFileSync(own(LAST_INSTALL), c.lastInstall, { flag: "wx" });
    if (c.unresolvedRun) writeFileSync(own(join(RUNS_DIRECTORY, `${UNRESOLVED}.json`)), c.unresolvedRun, { flag: "wx" });
    writeFileSync(own(LAST_INSTALLED), c.lastInstalled, { flag: "wx" });
    const got = run(c.flag, c.runFile, c.key);
    const lines = [`exit=${got.exit ?? "none"}`, ...KEYS.map(key => `${LABELS[key]}=${bit(got[key])}`)];
    raw(c.key, lines);
    console.log(`  COUNT ${c.key} ${lines.join(" ")}`);
    if (got.exit === null) { notReached(c.key, "the run did not end"); tally.push(`${c.key} not-reached`); continue; }
    const want = c.expect[EXPECT];
    const asPredicted = got.exit === want.exit && KEYS.every(key => got[key] === want[key]);
    tally.push(`${c.key} ${lines.join(" ")} predicted=${bit(asPredicted)}`);
    cell(`${c.key} as predicted (${EXPECT})`, asPredicted);
  }
} catch {
  failed++;
  console.log("  ✗ FAIL: the suite could not run to its cells");
} finally {
  removeWritten();
  if (createdRuns) { try { rmdirSync(RUNS_DIRECTORY); } catch { console.log("  NOTE: the runs folder this suite created was not empty, so it was left"); } }
  rmSync(root, { recursive: true, force: true });
}

const ran = passed + failed + unreached;
if (ran !== EXPECTED_CELLS) { failed++; console.log(`  ✗ FAIL: the suite ran ${ran} of its ${EXPECTED_CELLS} cells`); }
tally.push(`expect=${EXPECT} cells=${ran} expected=${EXPECTED_CELLS} passed=${passed} failed=${failed} not_reached=${unreached}`);
writeFileSync(join(out, "tally.txt"), `${tally.join("\n")}\n`);
console.log(`lab-9442 last-install: ${passed} passed, ${failed} failed, ${unreached} not reached`);
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
