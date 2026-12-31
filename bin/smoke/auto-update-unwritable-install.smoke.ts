/**
 * An automatic update that is refused because the install location cannot be written is tried again, and the record never reads "never".
 *
 * Five arms, each in its own homes and its own copy of the built CLI under a private prefix, with a stub npm first on PATH and the registry closed. The
 * daemon's automatic updater runs with its test option for a detached child, so each launch is `cotal update --self` with COTAL_AUTO_UPDATE=1 at the
 * copy's entry. An unwritable location is a user-owned folder without the write bit on a filesystem that refuses chmod: the preload makes chmod of the
 * installed folder fail with EROFS and leaves every other call alone, so the location check refuses and nothing else is changed.
 *
 *   old       a record as an earlier release wrote it: next attempt "never" (the largest safe integer), the refusal sentence, a writable location.
 *   once      unwritable. After the first refusal the location is made writable and a newer release is offered.
 *   stays     unwritable throughout, three attempts.
 *   typed     a refusal that is a typed failure (the desktop runtime), which records nothing itself.
 *   control   a writable location and a fresh record: the update reaches the stub's install, which exits 1. It is also the proof that the harness launches.
 *
 * An hour of waiting is not waited for: after an attempt the cell moves the record's next attempt back by one hour, which is what an hour passing does to a
 * stored time, and only when that record holds a time within two hours. A record that holds "never" is not moved, so a computer that is stuck stays stuck.
 * An attempt is counted when the scheduler starts an updater, so one that stops before it reads a release is counted too.
 *
 * The cell takes about seven minutes: its longest arm drives 12 timers of 30 seconds, and a launched updater is waited for up to 90 seconds. That time is the
 * scheduler's own clock, and the cell grades counts and recorded times, never elapsed time.
 *
 * Service commands: systemctl, systemd-run and busctl are fail-closed stand-ins first on PATH. Each logs its call and exits 1, and none is ever made to
 * succeed. Each arm prints "calls systemctl=N systemd-run=N busctl=N" as a fact.
 *
 * Each arm prints one line of numbers and closed words: attempts, whether the stub's install was reached, the record's next attempt as seconds or the word
 * never, whether the record is deferred, and its count. A cell whose setup does not hold prints NOT REACHED, counted in neither passed nor failed; any
 * NOT REACHED exits 1. Needs the `bin` package built.
 * Run: pnpm smoke:auto-update-unwritable-install
 */
import "../../implementations/cli/smoke/update-isolation.js";
import { spawn } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { emitSentinel, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") skipSuite("auto-update-unwritable-install: the staged install location check and the scheduler's detached updater are Linux's");
if (process.getuid?.() === 0) skipSuite("auto-update-unwritable-install: an unprivileged account is required");
process.umask(0o077);

let passed = 0, failed = 0, unreached = 0;
const check = (label: string, ok: boolean, facts: string): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); return; }
  failed++; console.log(`  ✗ FAIL: ${label} [${facts}]`);
};
const notReached = (label: string, why: string): void => { unreached++; console.log(`  NOT REACHED: ${label} [${why}]`); };

const repo = resolve(import.meta.dirname, "../..");
const base = realpathSync(mkdtempSync(join(tmpdir(), "auw-")));
const version = (JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string }).version;
const bump = (steps: number): string => version.replace(/(\d+)(?=(?:[-+].*)?$)/, n => String(Number(n) + steps));
const newer = bump(1), newest = bump(2);
const NEVER = Number.MAX_SAFE_INTEGER;
const HOUR = 3_600_000;
const driver = join(import.meta.dirname, "_unwritable-install-driver.ts");
const tsx = import.meta.resolve("tsx");

interface Rec { version?: string; failures?: number; result?: string; next?: number; deferred?: string }
interface Arm { name: string; root: string; installed: string; cotal: string; calls: string; attemptsFile: string; env: NodeJS.ProcessEnv; entry: string; ticks: number }

/** The sentence an unwritable location records, in the shape an earlier release wrote it. */
const REFUSAL = "This installation cannot update itself from this account: installation directory is not writable; no changes were made";

function prepare(name: string, opts: { unwritable?: boolean; desktop?: boolean; record: Rec; ticks: number }): Arm {
  const root = join(base, name);
  const prefix = join(root, "p"), modules = join(prefix, "lib/node_modules"), installed = join(modules, "cotal-ai");
  const stubBin = join(root, "s"), calls = join(root, "calls"), attemptsFile = join(root, "attempts"), latest = join(root, "latest");
  const folders = Object.fromEntries(["h", "c", "r", "x", "d", "t", "k"].map(key => [key, join(root, key)]));
  for (const folder of [root, ...Object.values(folders)]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  mkdirSync(installed, { recursive: true });
  cpSync(join(repo, "bin/dist"), join(installed, "dist"), { recursive: true });
  cpSync(join(repo, "bin/package.json"), join(installed, "package.json"));
  symlinkSync(join(repo, "bin/node_modules"), join(installed, "node_modules"));
  mkdirSync(join(prefix, "bin"));
  symlinkSync("../lib/node_modules/cotal-ai/dist/cotal.js", join(prefix, "bin/cotal"));
  mkdirSync(join(prefix, "lib/.cotal-generations"), { mode: 0o700 });
  mkdirSync(stubBin, { mode: 0o700 });
  writeFileSync(latest, `${newer}\n`);
  writeFileSync(join(stubBin, "npm"), `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2), verb = args[0];
const note = (text) => appendFileSync(${JSON.stringify(calls)}, text + "\\n");
if (verb === "view") {
  const spec = args[1] ?? "";
  if (spec === "cotal-ai@latest") { console.log(JSON.stringify(readFileSync(${JSON.stringify(latest)}, "utf8").trim())); process.exit(0); }
  const at = spec.lastIndexOf("@");
  console.log(JSON.stringify({ name: spec.slice(0, at), version: spec.slice(at + 1), dist: { tarball: "http://127.0.0.1:1/package.tgz", integrity: "sha512-AAAA" } }));
  process.exit(0);
}
if (verb === "cache") process.exit(0);
if (verb === "root") { console.log(${JSON.stringify(modules)}); process.exit(0); }
if (verb === "config") process.exit(1);
if (verb === "install") { note("install"); process.exit(1); }
process.exit(2);
`, { mode: 0o700 });
  for (const tool of ["systemctl", "systemd-run", "busctl"]) {
    writeFileSync(join(stubBin, tool), `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, ${JSON.stringify(`service-${tool}`)} + "\\n");\nprocess.exit(1);\n`, { mode: 0o700 });
  }
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(?:cotal_|claude_|codex_|dbus_session_bus_address$|(?:https?_proxy|all_proxy|proxy|no_proxy|npm_config_)|opencode_|node_options$)/i.test(key)));
  const preload = join(root, "read-only-install.mjs");
  writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const chmod = fs.chmodSync;
fs.chmodSync = (path, ...rest) => { if (path === ${JSON.stringify(installed)}) throw Object.assign(new Error('read-only filesystem'), { code: 'EROFS' }); return chmod(path, ...rest); };
syncBuiltinESMExports();\n`);
  const env = smokeTelemetryEnv({ ...clean, HOME: folders.h, XDG_CONFIG_HOME: folders.c, XDG_RUNTIME_DIR: folders.r, XDG_DATA_HOME: folders.x, XDG_STATE_HOME: folders.d,
    XDG_CACHE_HOME: folders.t, COTAL_HOME: folders.k, TMPDIR: folders.t, DO_NOT_TRACK: "1", NO_COLOR: "1", npm_config_prefix: prefix, PATH: `${stubBin}:${clean.PATH ?? ""}`,
    npm_config_registry: "http://127.0.0.1:1", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "1000",
    ...(opts.unwritable ? { NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` } : {}) });
  if (opts.desktop) writeFileSync(join(installed, "desktop-runtime.json"), "{}");
  if (opts.unwritable) chmodSync(installed, 0o500);
  const arm: Arm = { name, root, installed, cotal: folders.k!, calls, attemptsFile, env, entry: join(installed, "dist/cotal.js"), ticks: opts.ticks };
  offer(arm, newer);
  writeRecord(arm, opts.record);
  return arm;
}

/** A release is offered by the cached check and by the stub's registry answer, so the scheduler and the updater agree on it. */
function offer(arm: Arm, release: string): void {
  const now = Date.now();
  writeFileSync(join(arm.root, "latest"), `${release}\n`);
  writeFileSync(join(arm.cotal, "update-check.json"), `${JSON.stringify({ v: 1, latest: release, checkedAt: now, attemptedAt: now, firstSeenAt: now - 2 * HOUR })}\n`, { mode: 0o600 });
}

const recordFile = (arm: Arm): string => join(arm.cotal, "update-attempt.json");
const readRecord = (arm: Arm): Rec | undefined => { try { return JSON.parse(readFileSync(recordFile(arm), "utf8")) as Rec; } catch { return undefined; } };
function writeRecord(arm: Arm, record: Rec): void {
  const temporary = `${recordFile(arm)}.cell`;
  writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(temporary, recordFile(arm));
}
/** What an hour passing does to a stored time. A record that holds "never" or a time outside the next two hours is left as it is. */
function shiftAnHour(arm: Arm): void {
  const record = readRecord(arm);
  if (!record || typeof record.next !== "number" || record.next === NEVER) return;
  if (record.next > Date.now() + HOUR / 6 && record.next < Date.now() + 2 * HOUR) writeRecord(arm, { ...record, next: record.next - HOUR });
}

const lines = (path: string): string[] => { try { return readFileSync(path, "utf8").split("\n").filter(Boolean); } catch { return []; } };
const attempts = (arm: Arm): number => lines(arm.attemptsFile).length;
const installReached = (arm: Arm): boolean => lines(arm.calls).includes("install");
const serviceCalls = (arm: Arm, tool: string): number => lines(arm.calls).filter(line => line === `service-${tool}`).length;
/** A refusal is recorded when the record holds "never", or holds a deferral that is at least half an hour out. */
const refusalRecorded = (record: Rec | undefined): boolean =>
  record !== undefined && (record.next === NEVER || (record.deferred !== undefined && typeof record.next === "number" && record.next > Date.now() + HOUR / 2));
/** The record's next attempt as whole seconds from now, or "never". */
const nextWord = (record: Rec | undefined): string =>
  record === undefined || typeof record.next !== "number" ? "n/a" : record.next === NEVER ? "never" : String(Math.round((record.next - Date.now()) / 1000));
const withinAnHour = (word: string): boolean => /^\d+$/.test(word) && Number(word) > 0 && Number(word) <= 3660;
const aboutAnHour = (word: string): boolean => /^\d+$/.test(word) && Number(word) > 3300 && Number(word) <= 3660;

async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (done()) return true; await pause(1_000); }
  return done();
}

/** The automatic updater, driven for the arm's timers of 30 seconds on its homes; resolves with whether the driver ended in time. */
async function drive(arm: Arm): Promise<boolean> {
  const child = spawn(process.execPath, ["--import", tsx, driver], {
    env: { ...arm.env, DRIVER_ENTRY: arm.entry, DRIVER_VERSION: version, DRIVER_WAITS: String(arm.ticks), DRIVER_ATTEMPTS_FILE: arm.attemptsFile }, cwd: arm.root, stdio: "ignore",
  });
  const exited = new Promise<boolean>(resolveExit => { child.once("exit", code => resolveExit(code === 0)); child.once("error", () => resolveExit(false)); });
  const limit = setTimeout(() => child.kill("SIGKILL"), arm.ticks * 30_000 + 200_000);
  const ended = await Promise.race([exited, pause(arm.ticks * 30_000 + 210_000, false)]);
  clearTimeout(limit);
  return ended;
}

/** Wait for the first attempt's refusal to be recorded; the facts of the record at that moment. */
async function firstRefusal(arm: Arm): Promise<{ settled: boolean; word: string; never: boolean }> {
  const settled = await waitFor(() => attempts(arm) >= 1 && refusalRecorded(readRecord(arm)), 150_000);
  const record = readRecord(arm);
  return { settled, word: nextWord(record), never: record?.next === NEVER };
}
/** Move the record back an hour until one more attempt has been started, or the wait is spent. */
async function untilNextAttempt(arm: Arm): Promise<number> {
  const before = attempts(arm);
  await waitFor(() => { shiftAnHour(arm); return attempts(arm) > before; }, 100_000);
  return attempts(arm) - before;
}

async function onceArm(arm: Arm): Promise<{ settled: boolean; word: string; never: boolean; after: number }> {
  const first = await firstRefusal(arm);
  if (!first.settled) return { ...first, after: 0 };
  chmodSync(arm.installed, 0o755);
  offer(arm, newest);
  return { ...first, after: await untilNextAttempt(arm) };
}

async function staysArm(arm: Arm): Promise<{ words: string[]; never: boolean }> {
  const words: string[] = [];
  for (let round = 1; round <= 3; round++) {
    if (!await waitFor(() => attempts(arm) >= round && refusalRecorded(readRecord(arm)), 150_000)) break;
    const record = readRecord(arm);
    words.push(nextWord(record));
    if (record?.next === NEVER || round === 3) break;
    await untilNextAttempt(arm);
  }
  return { words, never: words.includes("never") };
}

const armLine = (arm: Arm, extra = ""): string => {
  const record = readRecord(arm);
  return `  ${arm.name}: attempts=${attempts(arm)} install-reached=${installReached(arm) ? "yes" : "no"} record-next=${nextWord(record)} deferred=${record?.deferred !== undefined ? "yes" : "no"} failures=${record?.failures ?? "n/a"}${extra} calls systemctl=${serviceCalls(arm, "systemctl")} systemd-run=${serviceCalls(arm, "systemd-run")} busctl=${serviceCalls(arm, "busctl")}`;
};

try {
  if (!existsSync(join(repo, "bin/dist/cotal.js")) || !existsSync(driver)) throw new Error("setup");
  const fresh = (): Rec => ({ version: newer, failures: 0, result: "due", next: 0 });
  const old = prepare("old", { record: { version, failures: 0, result: REFUSAL, next: NEVER }, ticks: 4 });
  const once = prepare("once", { unwritable: true, record: fresh(), ticks: 12 });
  const stays = prepare("stays", { unwritable: true, record: fresh(), ticks: 12 });
  const typed = prepare("typed", { desktop: true, record: fresh(), ticks: 6 });
  const control = prepare("control", { record: fresh(), ticks: 4 });
  const [, , , , , onceFacts, staysFacts, typedSettled] = await Promise.all([
    drive(old), drive(once), drive(stays), drive(typed), drive(control),
    onceArm(once), staysArm(stays), waitFor(() => (readRecord(typed)?.failures ?? 0) >= 1, 150_000),
  ]);
  const typedRecord = readRecord(typed);
  const typedWord = nextWord(typedRecord);
  console.log(armLine(old));
  console.log(armLine(once, ` attempts-after-fix=${onceFacts.after} first-record-next=${onceFacts.word}`));
  console.log(armLine(stays, ` next-after-each-attempt=${staysFacts.words.join(",") || "none"}`));
  console.log(armLine(typed));
  console.log(armLine(control));

  const guard = attempts(control) >= 1 && installReached(control);
  const labels = {
    old: "an old record that holds never is repaired and an attempt is made",
    once: "a refusal for an unwritable install records its next attempt within an hour and never reads never",
    fixed: "once the location is writable and a newer release is offered an attempt is made and it reaches the install",
    stays: "an install that stays unwritable is attempted about every hour and its record never reads never",
    typed: "control: a refusal that is a typed failure is recorded as it is",
    control: "control: a writable install is attempted and reaches the stub's install",
  };
  if (!guard) {
    for (const label of Object.values(labels)) notReached(label, "the control did not reach the stub's install");
  } else {
    check(labels.control, true, "");
    check(labels.old, attempts(old) >= 1 && readRecord(old)?.next !== NEVER, `attempts=${attempts(old)} record-next=${nextWord(readRecord(old))}`);
    if (!onceFacts.settled) {
      notReached(labels.once, "the first attempt recorded no refusal");
      notReached(labels.fixed, "the first attempt recorded no refusal");
    } else {
      check(labels.once, withinAnHour(onceFacts.word) && !onceFacts.never, `record-next=${onceFacts.word}`);
      check(labels.fixed, onceFacts.after >= 1 && installReached(once), `attempts-after-fix=${onceFacts.after} install-reached=${installReached(once) ? "yes" : "no"}`);
    }
    if (staysFacts.words.length === 0) notReached(labels.stays, "the first attempt recorded no refusal");
    else check(labels.stays, staysFacts.words.length >= 3 && staysFacts.words.every(aboutAnHour) && !staysFacts.never, `attempts-recorded=${staysFacts.words.length} next-after-each-attempt=${staysFacts.words.join(",")}`);
    if (!typedSettled) notReached(labels.typed, "the typed refusal ended no attempt");
    else check(labels.typed, typedRecord?.failures === 1 && typedRecord.deferred === undefined && withinAnHour(typedWord), `failures=${typedRecord?.failures ?? "n/a"} deferred=${typedRecord?.deferred !== undefined ? "yes" : "no"} record-next=${typedWord}`);
  }
} catch {
  notReached("the suite ran to its end", "the arms could not be set up");
} finally {
  for (const name of ["old", "once", "stays", "typed", "control"]) {
    try { chmodSync(join(base, name, "p/lib/node_modules/cotal-ai"), 0o755); } catch { /* the arm was not set up */ }
  }
  rmSync(base, { recursive: true, force: true });
}

if (unreached) console.log(`  ${unreached} cell(s) NOT REACHED: their setup stopped before the step they grade`);
emitSentinel({ passed, failed });
process.exit(failed || unreached ? 1 : 0);
