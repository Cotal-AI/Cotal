/**
 * LAB, not product and not gated: the repro for how `cotal update` reads a broken last-installed pointer, at main 844b05d81c.
 * Predictions: lab/9436/PREDICTIONS.md (main), and lab/9436/PREDICTIONS-fix.md (the fix head, and main's table extended with R6 and
 * the new columns), each committed before the suite that checks it. LAB_EXPECT=main|fix picks the table; main is the default.
 *
 * Every claim is made through the real `cotal.js` of the built CLI, in a process of its own, over a scratch tree laid out as the
 * Linux package installs it (the bundled runtime with `desktop-runtime.json`, and beside it `package-format` and `package-update`).
 * `systemctl` and npm are stand-ins found first on PATH, copied from bin/smoke/update-linux-package.smoke.ts: `systemctl` answers the
 * unit's ExecStart and one ActiveState/InvocationID read, and at a `start` copies the cell's run file into the state folder as the
 * worker would. The machinery and its rules are that suite's:
 *  - it runs only as a non-root account;
 *  - `/var/lib/cotal-package-update` must be a real directory owned by this account and EMPTY when the suite starts, which root
 *    provides in a disposable container; otherwise every cell reads NOT REACHED and nothing is touched;
 *  - it removes only the exact files it wrote, by name, and the `runs/` folder it created;
 *  - every printed line is a fixed label or a count.
 *
 * Cells. The attributed `update --self` run ends installed 0.207.0 unless the cell says otherwise:
 *  R1  last-installed.json holds bytes that are not one pointer;
 *  R2  last-installed.json is a symlink to a file that holds a valid pointer for that run;
 *  R3  a valid pointer for that run, padded past 4096 bytes;
 *  R4  last-installed.json at mode 000; the cell first opens it itself, as the same account, and must get EACCES, or it reads SETUP
 *      FAILED and fails;
 *  R5  `update --check`, whose run ended newer-available, with R1's bytes;
 *  R6  last-installed.json is a listening socket, made by this suite as the same account;
 *  C1  control: a valid pointer naming the run;
 *  C2  control: a valid pointer, and the run a plain install that ended refused unresolved.
 * Each cell records the exit and six booleans: the unconfirmed sentence, the worker's pause sentence, any administrator-install
 * wording, the app's paused sentence, and each of the two administrator remedies, each by its exact text. It checks them against
 * the chosen table, and writes one raw file `<cell>.txt` to LAB_OUT: `exit=<n>` and the six booleans. A tally goes to `tally.txt`.
 *
 * Needs the CLI built (`bin/dist`). Run: LAB_OUT=<dir> tsx lab/9436/pointer.smoke.ts
 */
import { spawnSync } from "node:child_process";
import { createServer, type Server } from "node:net";
import { chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

if (process.platform !== "linux") { console.log("SKIP: the system updater is Linux only"); process.exit(1); }
if (process.getuid?.() === 0) { console.log("SKIP: these cells need an unprivileged account"); process.exit(1); }

const repo = resolve(import.meta.dirname, "../..");
const out = process.env.LAB_OUT;
if (!out) { console.log("  ✗ FAIL: LAB_OUT is not set"); process.exit(1); }
mkdirSync(out, { recursive: true });
if (!existsSync(join(repo, "bin/dist/cotal.js"))) { console.log("  ✗ FAIL: the CLI is not built"); process.exit(1); }

const EXPECTED_CELLS = 8;
const EXPECT = process.env.LAB_EXPECT ?? "main";
if (EXPECT !== "main" && EXPECT !== "fix") { console.log("  ✗ FAIL: LAB_EXPECT is neither main nor fix"); process.exit(1); }
const RUN_MS = 90_000;
const STATE_DIRECTORY = "/var/lib/cotal-package-update";
const RUNS_DIRECTORY = join(STATE_DIRECTORY, "runs");
const LAST_INSTALLED = join(STATE_DIRECTORY, "last-installed.json");
const UNCONFIRMED = "Cotal couldn\u2019t confirm whether the update finished. It may have changed the installed Cotal.";
const PAUSE = "refused: an earlier update\u2019s result is unconfirmed, so installs are paused until an administrator installs the update";
const ADMINISTRATOR = ["administrator installs the update", "Install as administrator", "admin-install", "an administrator can run"];
const PAUSED = "Automatic updates are paused because Cotal couldn\u2019t confirm whether the last update finished. An administrator can install the update to continue.";
const REMEDY_ON = "an administrator can install the update with `systemctl start cotal-package-update@admin-install.service`";
const REMEDY_OFF = "an administrator can install the update with `cotal update --self`";
const RUN = "a".repeat(32);
const pointer = (id: string) => `{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"${id}"}\n`;

let passed = 0, failed = 0, unreached = 0;
const cell = (name: string, ok: boolean): void => { if (ok) { passed++; console.log(`  ✓ ${name}`); } else { failed++; console.log(`  ✗ FAIL: ${name}`); } };
const notReached = (name: string, why: string): void => { unreached++; console.log(`  NOT REACHED ${name}: ${why}`); };

const root = mkdtempSync(join(tmpdir(), "lab-9436-"));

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
  readonly unconfirmed: boolean; readonly pause: boolean; readonly administrator: boolean;
  readonly paused: boolean; readonly remedyOn: boolean; readonly remedyOff: boolean;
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
    exit: result.status, unconfirmed: output.includes(UNCONFIRMED), pause: output.includes(PAUSE), administrator: ADMINISTRATOR.some(words => output.includes(words)),
    paused: output.includes(PAUSED), remedyOn: output.includes(REMEDY_ON), remedyOff: output.includes(REMEDY_OFF),
  };
}

const ended = (fields: Record<string, unknown>): string => JSON.stringify({
  kind: "cotal-linux-package-update-run", schema: 1, run: RUN, mode: "install", started: 1000, state: "ended", stage: "install",
  outcome: "installed", code: null, changed: "yes", installedBefore: "0.206.0", candidate: "0.207.0", installedAfter: "0.207.0",
  resolvedBy: null, ended: 2000, ...fields,
});
const INSTALLED = ended({});
const NEWER = ended({ mode: "check", stage: "check", outcome: "newer-available", changed: "no", installedAfter: null });
const REFUSED = ended({ stage: "check", outcome: "refused", code: "unresolved", changed: "no", installedAfter: null });
const NOT_ONE_POINTER = '{"kind":"cotal-linux-package-update-pointer","schema":1,"run":"not a run id"}\n';

interface Cell {
  readonly key: string; readonly flag: "--self" | "--check"; readonly runFile: string;
  /** Seeds last-installed.json; returns a setup failure, or undefined. */
  readonly seed: () => string | undefined;
  readonly expect: Readonly<Record<"main" | "fix", Flags & { readonly exit: number }>>;
}
const write = (text: string) => (): undefined => { writeFileSync(own(LAST_INSTALLED), text, { flag: "wx" }); return undefined; };
/** One row of a prediction table: exit, then unconfirmed, pause, administrator, paused, remedy_on, remedy_off as 0 or 1. */
const row = (exit: number, ...bits: readonly [number, number, number, number, number, number]): Flags & { readonly exit: number } => ({
  exit, unconfirmed: bits[0] === 1, pause: bits[1] === 1, administrator: bits[2] === 1, paused: bits[3] === 1, remedyOn: bits[4] === 1, remedyOff: bits[5] === 1,
});
// PREDICTIONS.md and PREDICTIONS-fix.md, row for row.
const MAIN_BROKEN = row(3, 1, 0, 0, 0, 0, 0);
const FIX_BROKEN = row(3, 0, 0, 1, 1, 1, 0);
let socket: Server | undefined;
const cells: readonly Cell[] = [
  { key: "R1", flag: "--self", runFile: INSTALLED, seed: write(NOT_ONE_POINTER), expect: { main: MAIN_BROKEN, fix: FIX_BROKEN } },
  { key: "R2", flag: "--self", runFile: INSTALLED, seed: () => {
    const target = own(join(STATE_DIRECTORY, "pointer-target.json"));
    writeFileSync(target, pointer(RUN), { flag: "wx" });
    symlinkSync(target, own(LAST_INSTALLED));
    return lstatSync(LAST_INSTALLED).isSymbolicLink() ? undefined : "last-installed.json is not a symlink";
  }, expect: { main: MAIN_BROKEN, fix: FIX_BROKEN } },
  { key: "R3", flag: "--self", runFile: INSTALLED, seed: () => {
    writeFileSync(own(LAST_INSTALLED), pointer(RUN) + " ".repeat(4097), { flag: "wx" });
    return lstatSync(LAST_INSTALLED).size > 4096 ? undefined : "the padded pointer is not past 4096 bytes";
  }, expect: { main: MAIN_BROKEN, fix: FIX_BROKEN } },
  { key: "R4", flag: "--self", runFile: INSTALLED, seed: () => {
    writeFileSync(own(LAST_INSTALLED), pointer(RUN), { flag: "wx" });
    chmodSync(LAST_INSTALLED, 0o000);
    try { closeSync(openSync(LAST_INSTALLED, "r")); return "the file opened at mode 000"; }
    catch (error) { return (error as NodeJS.ErrnoException).code === "EACCES" ? undefined : "opening it did not fail with EACCES"; }
  }, expect: { main: row(3, 1, 0, 0, 0, 0, 0), fix: row(3, 1, 0, 1, 0, 1, 0) } },
  { key: "R5", flag: "--check", runFile: NEWER, seed: write(NOT_ONE_POINTER), expect: { main: row(0, 0, 0, 0, 0, 0, 0), fix: row(0, 0, 0, 0, 0, 0, 0) } },
  { key: "R6", flag: "--self", runFile: INSTALLED, seed: () => undefined, expect: { main: MAIN_BROKEN, fix: FIX_BROKEN } },
  { key: "C1", flag: "--self", runFile: INSTALLED, seed: write(pointer(RUN)), expect: { main: row(0, 0, 0, 0, 0, 0, 0), fix: row(0, 0, 0, 0, 0, 0, 0) } },
  { key: "C2", flag: "--self", runFile: REFUSED, seed: write(pointer("b".repeat(32))), expect: { main: row(2, 0, 1, 1, 0, 0, 0), fix: row(2, 0, 1, 1, 0, 1, 0) } },
];

const tally: string[] = [];
const raw = (key: string, lines: readonly string[]): void => writeFileSync(join(out, `${key}.txt`), `${lines.join("\n")}\n`);
const bit = (value: boolean): number => value ? 1 : 0;
try {
  const owned = testOwnedState();
  for (const c of cells) {
    if (!owned) { notReached(c.key, "no empty, test-owned system updater state folder on this host"); raw(c.key, ["not-reached"]); tally.push(`${c.key} not-reached`); continue; }
    removeWritten();
    let setup = c.seed();
    if (c.key === "R6") {
      // A listening socket at the path, as the same account: it cannot be opened, and lstat says it is not a regular file.
      socket = createServer();
      const listening = socket;
      await new Promise<void>((done, fail) => { listening.once("error", fail); listening.listen(own(LAST_INSTALLED), done); });
      setup = lstatSync(LAST_INSTALLED).isSocket() ? undefined : "last-installed.json is not a socket";
    }
    if (setup !== undefined) {
      console.log(`  SETUP FAILED ${c.key}`);
      raw(c.key, ["setup-failed"]);
      tally.push(`${c.key} setup-failed`);
      cell(c.key, false);
      continue;
    }
    const got = run(c.flag, c.runFile, c.key);
    if (socket) { const closing = socket; socket = undefined; await new Promise<void>(done => closing.close(() => done())); }
    const lines = [`exit=${got.exit ?? "none"}`, `unconfirmed=${bit(got.unconfirmed)}`, `pause=${bit(got.pause)}`, `administrator=${bit(got.administrator)}`,
      `paused=${bit(got.paused)}`, `remedy_on=${bit(got.remedyOn)}`, `remedy_off=${bit(got.remedyOff)}`];
    raw(c.key, lines);
    console.log(`  COUNT ${c.key} ${lines.join(" ")}`);
    if (got.exit === null) { notReached(c.key, "the run did not end"); tally.push(`${c.key} not-reached`); continue; }
    const want = c.expect[EXPECT];
    const asPredicted = got.exit === want.exit && (["unconfirmed", "pause", "administrator", "paused", "remedyOn", "remedyOff"] as const).every(key => got[key] === want[key]);
    tally.push(`${c.key} ${lines.join(" ")} predicted=${bit(asPredicted)}`);
    cell(`${c.key} as predicted (${EXPECT})`, asPredicted);
  }
} catch {
  failed++;
  console.log("  ✗ FAIL: the suite could not run to its cells");
} finally {
  if (socket) socket.close();
  removeWritten();
  if (createdRuns) { try { rmdirSync(RUNS_DIRECTORY); } catch { console.log("  NOTE: the runs folder this suite created was not empty, so it was left"); } }
  rmSync(root, { recursive: true, force: true });
}

const ran = passed + failed + unreached;
if (ran !== EXPECTED_CELLS) { failed++; console.log(`  ✗ FAIL: the suite ran ${ran} of its ${EXPECTED_CELLS} cells`); }
tally.push(`expect=${EXPECT} cells=${ran} expected=${EXPECTED_CELLS} passed=${passed} failed=${failed} not_reached=${unreached}`);
writeFileSync(join(out, "tally.txt"), `${tally.join("\n")}\n`);
console.log(`lab-9436 pointer: ${passed} passed, ${failed} failed, ${unreached} not reached`);
process.exit(failed > 0 || unreached > 0 ? 1 : 0);
