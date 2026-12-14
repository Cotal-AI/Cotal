/**
 * An automatic update that stops is counted as a failed attempt only when its stop is typed as one that stands. A stop that records nothing and carries
 * no such type keeps the sixty second deferral and counts nothing, so an update that would go through on the next tick is not made to wait an hour.
 *
 * Three arms, each in its own homes and its own copy of the built CLI under a private prefix, with a stub npm first on PATH and the registry closed. The
 * daemon's automatic updater runs with its test option for a detached child, so each launch is `cotal update --self` with COTAL_AUTO_UPDATE=1 at the
 * copy's entry. Each arm is driven for 8 timers of 30 seconds, and a launched updater is waited for up to 90 seconds.
 *
 *   install    a writable location. The staged install reaches the stub, which exits 1. That failure carries no type, so it does not stand.
 *   claim      `.cotal-update-child` is a folder, which the install lock claim cannot read. That failure carries no type either. A held lock reaches the
 *              same catch after the ten minutes the claim waits, which a cell does not wait for.
 *   standing   the runtime belongs to the desktop app. That refusal is typed as unsupported, which stands.
 *
 * Graded on the record after each attempt: the count, whether the record is a deferral, and the seconds to its next attempt. A launch is counted when the
 * scheduler starts an updater, so one that stops before it reads a release is counted too. The record's text is never printed.
 *
 * Not covered by a cell: the two staged pre-install stops that clear by themselves (a daemon whose lifetime changed and a target that changed during the
 * checks), which need a daemon observed to change under the updater; the closure snapshot stop; the installed daemon preflight, which a staged Linux
 * update skips; and the connector configuration preflight. Each of them reaches the same untyped catch as the install arm, or a typed permission refusal
 * that stands, and none of them is driven here.
 *
 * Service commands: systemctl, systemd-run and busctl are fail-closed stand-ins first on PATH. Each logs its call and exits 1, and none is ever made to
 * succeed. Each arm prints "calls systemctl=N systemd-run=N busctl=N" as a fact.
 *
 * A cell whose setup does not hold prints NOT REACHED, counted in neither passed nor failed; any NOT REACHED exits 1. Needs the `bin` package built.
 * Run: pnpm smoke:auto-update-stop-classes
 */
import "../../implementations/cli/smoke/update-isolation.js";
import { spawn } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { emitSentinel, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";

if (process.platform !== "linux") skipSuite("auto-update-stop-classes: the staged install and the scheduler's detached updater are Linux's");
if (process.getuid?.() === 0) skipSuite("auto-update-stop-classes: an unprivileged account is required");
process.umask(0o077);

let passed = 0, failed = 0, unreached = 0;
const check = (label: string, ok: boolean, facts: string): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); return; }
  failed++; console.log(`  ✗ FAIL: ${label} [${facts}]`);
};
const notReached = (label: string, why: string): void => { unreached++; console.log(`  NOT REACHED: ${label} [${why}]`); };

const repo = resolve(import.meta.dirname, "../..");
const base = realpathSync(mkdtempSync(join(tmpdir(), "asc-")));
const version = (JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")) as { version: string }).version;
const newer = version.replace(/(\d+)(?=(?:[-+].*)?$)/, n => String(Number(n) + 1));
const HOUR = 3_600_000, DAY = 86_400_000;
const TICKS = 8;
const driver = join(import.meta.dirname, "_unwritable-install-driver.ts");
const tsx = import.meta.resolve("tsx");

interface Rec { version?: string; failures?: number; result?: string; next?: number; deferred?: string }
interface Arm { name: string; root: string; cotal: string; calls: string; attemptsFile: string; env: NodeJS.ProcessEnv; entry: string }

function prepare(name: string, opts: { marker?: boolean; desktop?: boolean }): Arm {
  const root = join(base, name);
  const prefix = join(root, "p"), modules = join(prefix, "lib/node_modules"), installed = join(modules, "cotal-ai");
  const stubBin = join(root, "s"), calls = join(root, "calls"), attemptsFile = join(root, "attempts");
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
  writeFileSync(join(stubBin, "npm"), `#!${process.execPath}
const { appendFileSync } = require("node:fs");
const args = process.argv.slice(2), verb = args[0];
const note = (text) => appendFileSync(${JSON.stringify(calls)}, text + "\\n");
if (verb === "view") {
  const spec = args[1] ?? "";
  if (spec === "cotal-ai@latest") { console.log(${JSON.stringify(JSON.stringify(newer))}); process.exit(0); }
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
  const env = smokeTelemetryEnv({ ...clean, HOME: folders.h, XDG_CONFIG_HOME: folders.c, XDG_RUNTIME_DIR: folders.r, XDG_DATA_HOME: folders.x, XDG_STATE_HOME: folders.d,
    XDG_CACHE_HOME: folders.t, COTAL_HOME: folders.k, TMPDIR: folders.t, DO_NOT_TRACK: "1", NO_COLOR: "1", npm_config_prefix: prefix, PATH: `${stubBin}:${clean.PATH ?? ""}`,
    npm_config_registry: "http://127.0.0.1:1", npm_config_fetch_retries: "0", npm_config_fetch_timeout: "1000" });
  if (opts.marker) mkdirSync(join(modules, ".cotal-update-child"), { mode: 0o700 });
  if (opts.desktop) writeFileSync(join(installed, "desktop-runtime.json"), "{}");
  const now = Date.now();
  writeFileSync(join(folders.k!, "update-check.json"), `${JSON.stringify({ v: 1, latest: newer, checkedAt: now, attemptedAt: now, firstSeenAt: now - 2 * HOUR })}\n`, { mode: 0o600 });
  const arm: Arm = { name, root, cotal: folders.k!, calls, attemptsFile, env, entry: join(installed, "dist/cotal.js") };
  writeRecord(arm, { version: newer, failures: 0, result: "due", next: 0 });
  return arm;
}

const recordFile = (arm: Arm): string => join(arm.cotal, "update-attempt.json");
const readRecord = (arm: Arm): Rec | undefined => { try { return JSON.parse(readFileSync(recordFile(arm), "utf8")) as Rec; } catch { return undefined; } };
function writeRecord(arm: Arm, record: Rec): void {
  const temporary = `${recordFile(arm)}.cell`;
  writeFileSync(temporary, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  renameSync(temporary, recordFile(arm));
}
const lines = (path: string): string[] => { try { return readFileSync(path, "utf8").split("\n").filter(Boolean); } catch { return []; } };
const attempts = (arm: Arm): number => lines(arm.attemptsFile).length;
const installReached = (arm: Arm): boolean => lines(arm.calls).includes("install");
const serviceCalls = (arm: Arm, tool: string): number => lines(arm.calls).filter(line => line === `service-${tool}`).length;
/** The record an updater or the scheduler left after a stop: a deferral, or a count. The scheduler's own record while an updater runs is neither. */
const stopped = (record: Rec | undefined): boolean => record !== undefined && (record.deferred !== undefined || (record.failures ?? 0) >= 1);
const secondsToNext = (record: Rec | undefined): number | undefined => typeof record?.next === "number" ? Math.round((record.next - Date.now()) / 1000) : undefined;

async function waitFor(done: () => boolean, ms: number): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (done()) return true; await pause(1_000); }
  return done();
}

/** The automatic updater, driven for the arm's timers of 30 seconds on its homes; resolves with whether the driver ended in time. */
async function drive(arm: Arm): Promise<boolean> {
  const child = spawn(process.execPath, ["--import", tsx, driver], {
    env: { ...arm.env, DRIVER_ENTRY: arm.entry, DRIVER_VERSION: version, DRIVER_WAITS: String(TICKS), DRIVER_ATTEMPTS_FILE: arm.attemptsFile }, cwd: arm.root, stdio: "ignore",
  });
  const exited = new Promise<boolean>(resolveExit => { child.once("exit", code => resolveExit(code === 0)); child.once("error", () => resolveExit(false)); });
  const limit = setTimeout(() => child.kill("SIGKILL"), TICKS * 30_000 + 200_000);
  const ended = await Promise.race([exited, pause(TICKS * 30_000 + 210_000, false)]);
  clearTimeout(limit);
  return ended;
}

interface Stop { settled: boolean; record: Rec | undefined; seconds: number | undefined; again: boolean }
/** The record after the first stop, and whether a second attempt starts within two minutes of it. */
async function untypedArm(arm: Arm): Promise<Stop> {
  const settled = await waitFor(() => attempts(arm) >= 1 && stopped(readRecord(arm)), 150_000);
  const record = readRecord(arm);
  return { settled, record, seconds: secondsToNext(record), again: settled && await waitFor(() => attempts(arm) >= 2, 120_000) };
}

interface Standing { first: Stop; second: { settled: boolean; record: Rec | undefined; seconds: number | undefined } }
/** The record after the first stop, then after a second one that the cell makes due at once. */
async function standingArm(arm: Arm): Promise<Standing> {
  const settled = await waitFor(() => attempts(arm) >= 1 && stopped(readRecord(arm)), 150_000);
  const record = readRecord(arm);
  const first: Stop = { settled, record, seconds: secondsToNext(record), again: false };
  if (!settled || !record) return { first, second: { settled: false, record: undefined, seconds: undefined } };
  writeRecord(arm, { ...record, next: 0 });
  const second = await waitFor(() => attempts(arm) >= 2 && (readRecord(arm)?.failures ?? 0) >= 2, 120_000);
  const after = readRecord(arm);
  return { first, second: { settled: second, record: after, seconds: secondsToNext(after) } };
}

const armLine = (arm: Arm, extra = ""): string => {
  const record = readRecord(arm);
  return `  ${arm.name}: attempts=${attempts(arm)} install-reached=${installReached(arm) ? "yes" : "no"} failures=${record?.failures ?? "n/a"} deferred=${record?.deferred !== undefined ? "yes" : "no"} record-next-s=${secondsToNext(record) ?? "n/a"}${extra} calls systemctl=${serviceCalls(arm, "systemctl")} systemd-run=${serviceCalls(arm, "systemd-run")} busctl=${serviceCalls(arm, "busctl")}`;
};
const facts = (stop: Stop): string => `failures=${stop.record?.failures ?? "n/a"} deferred=${stop.record?.deferred !== undefined ? "yes" : "no"} next-in-s=${stop.seconds ?? "n/a"} attempted-again=${stop.again ? "yes" : "no"}`;
/** A sixty second deferral: nothing counted, a deferral recorded, the next attempt within the minute and the start-up of the updater. */
const keepsMinute = (stop: Stop): boolean => stop.record?.failures === 0 && stop.record.deferred !== undefined && stop.seconds !== undefined && stop.seconds <= 90 && stop.again;

try {
  if (!existsSync(join(repo, "bin/dist/cotal.js")) || !existsSync(driver)) throw new Error("setup");
  const install = prepare("install", {}), claim = prepare("claim", { marker: true }), standing = prepare("standing", { desktop: true });
  const [, , , installStop, claimStop, standingStops] = await Promise.all([drive(install), drive(claim), drive(standing), untypedArm(install), untypedArm(claim), standingArm(standing)]);
  console.log(armLine(install));
  console.log(armLine(claim));
  console.log(armLine(standing));

  const labels = {
    guard: "control: a writable install is attempted and reaches the stub's install",
    install: "a failing install that is not typed as standing keeps its sixty second deferral, counts no failure and is attempted again within two minutes",
    claim: "a stop at the install lock claim that is not typed as standing keeps its sixty second deferral, counts no failure and is attempted again within two minutes",
    first: "a stop typed as standing is counted as a failed attempt and its next attempt is an hour out",
    second: "the same stop on its next attempt is counted again and its next attempt is a day out",
  };
  if (!installStop.settled || !installReached(install)) {
    for (const label of Object.values(labels)) notReached(label, "the install arm did not reach the stub's install");
  } else {
    check(labels.guard, true, "");
    check(labels.install, keepsMinute(installStop), facts(installStop));
    if (!claimStop.settled) notReached(labels.claim, "the claim arm recorded no stop");
    else check(labels.claim, keepsMinute(claimStop) && !installReached(claim), `${facts(claimStop)} install-reached=${installReached(claim) ? "yes" : "no"}`);
    const first = standingStops.first;
    if (!first.settled) { notReached(labels.first, "the typed arm recorded no stop"); notReached(labels.second, "the typed arm recorded no stop"); }
    else {
      check(labels.first, first.record?.failures === 1 && first.record.deferred === undefined && first.seconds !== undefined && first.seconds > 3300 && first.seconds <= 3660, facts(first));
      const second = standingStops.second;
      if (!second.settled) notReached(labels.second, "the second attempt recorded no stop");
      else check(labels.second, (second.record?.failures ?? 0) >= 2 && second.record?.deferred === undefined && second.seconds !== undefined && second.seconds >= DAY / 1000 - 300, `failures=${second.record?.failures ?? "n/a"} deferred=${second.record?.deferred !== undefined ? "yes" : "no"} next-in-s=${second.seconds ?? "n/a"}`);
    }
  }
} catch {
  notReached("the suite ran to its end", "the arms could not be set up");
} finally {
  rmSync(base, { recursive: true, force: true });
}

if (unreached) console.log(`  ${unreached} cell(s) NOT REACHED: their setup stopped before the step they grade`);
emitSentinel({ passed, failed });
process.exit(failed || unreached ? 1 : 0);
