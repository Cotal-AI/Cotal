/**
 * What the native supervisors do with an automatic updater that stopped on a refusal. The portable suite
 * (smoke:auto-update-refusal-retry) uses the detached fixture, which neither settleLinuxUpdate nor the launchd
 * runner and cleanLaunchUpdate ever see.
 *
 * Linux: starts transient systemd user units through startLinuxUpdate, records each by its exact name and
 * touches it with `systemctl --user` only. macOS: bootstraps one launchd job of its own label into the user's
 * gui domain. An arm for the other platform prints SKIP and counts as nothing. An arm that should run here and
 * cannot (no user manager, no gui domain, no build) prints NOT REACHED, which counts as neither a pass nor a
 * failure and still makes the suite exit 1.
 *
 * Run: pnpm smoke:auto-update-refusal-supervisors
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { emitSentinel, skipSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";

// Everything that can throw runs inside the one try at the bottom. A throw prints a fixed line naming the step it stopped at: never a
// message, a stack or a path, since this suite runs in a public log. The platform modules load there too, so that a load failure is caught.
type Linux = typeof import("../daemon/update-linux.js");
type Launchd = typeof import("../daemon/update-launchd.js");
let LaunchUpdateBudgetRefusal: Launchd["LaunchUpdateBudgetRefusal"];
let UPDATE_HOUR_MS = 0;
let updaterEndedBeforeCompleting = "";
let readAutomaticUpdateNotice: typeof import("@cotal-ai/workspace").readAutomaticUpdateNotice;
let createSystemdSource: typeof import("@cotal-ai/cli/service-systemd-files").createSystemdSource;
let cleanLinuxUpdate: Linux["cleanLinuxUpdate"], linuxUpdateReceipt: Linux["linuxUpdateReceipt"], startLinuxUpdate: Linux["startLinuxUpdate"];
let cleanLaunchUpdate: Launchd["cleanLaunchUpdate"], readLaunchUpdateResult: Launchd["readLaunchUpdateResult"], renderUpdateLaunchAgent: Launchd["renderUpdateLaunchAgent"];
/** The words this suite may print for where it stopped. */
const STEPS = ["isolation", "imports", "scratch", "linux arm", "launchd arm", "cleanup"] as const;
let step: (typeof STEPS)[number] = "isolation";
let savedEnv: Record<string, string | undefined> = {};

interface AttemptRecord { version?: string; failures: number; result: string; next: number; deferred?: string; linuxInterrupted?: boolean; }

let passed = 0;
let failed = 0;
let unreached = 0;
const check = (label: string, cond: boolean, facts: string): void => {
  if (cond) { passed++; console.log(`  ✓ ${label}`); return; }
  failed++;
  console.log(`  ✗ FAIL: ${label} [${facts}]`);
};
const skipArm = (arm: string): void => { console.log(`  SKIP ${arm}: other platform`); };
/** A cell whose setup did not reach the step it grades says nothing about that step: it is neither a pass nor a failure. */
const notReached = (label: string, reason: string): void => {
  unreached++;
  console.log(`  NOT REACHED: ${label} [${reason}]`);
};
const facts = (record: AttemptRecord, before: number): string =>
  `failures=${record.failures} next_sec=${Math.round((record.next - before) / 1000)} deferred=${record.deferred !== undefined ? "yes" : "no"} interrupted=${record.linuxInterrupted === true ? "yes" : "no"} fixed_result=${record.result === updaterEndedBeforeCompleting ? "yes" : "no"}`;

const LABELS = {
  linuxSettle: "linux: the supervisor counts a refusal once, leaves it undeferred and does not mark it interrupted",
  linuxKilledTwice: "linux: an updater that ends itself by a signal before it writes anything, twice for one release, is not counted and the next attempt is an hour out",
  launchdCount: "launchd: an updater that stopped on a refusal is counted as a failed attempt",
  launchdText: "launchd: the recorded result does not tell a person to run the update again",
  launchdCheck: "launchd: exit 1 preserves the child’s config protection notice",
  launchdSignal: "launchd: an updater ended by a signal is not counted and waits an hour",
  launchdSecond: "launchd: the second counted refusal waits a day and keeps the updater's own result",
  launchdSignalSecond: "launchd: a second updater ended by a signal keeps the earlier count and waits an hour",
  launchdUnsafeCount: "launchd: a recorded count that is not a safe integer is refused, and the receipt and the record stay",
  launchdBadResult: "launchd: a recorded result that is not a string is repaired by the settlement, not kept",
  launchdBadNext: "launchd: a recorded next attempt that is not a finite number is repaired by the settlement, not kept",
  launchdTimeoutUnsafe: "launchd: a timeout that meets a count that is not a safe integer is not read as complete, and the receipt and the record stay",
} as const;

const BIN_RAW = join(import.meta.dirname, "..", "dist", "cotal.js");
const RUNNER_RAW = join(import.meta.dirname, "..", "dist", "daemon", "update-launchd-runner.js");
let BIN = BIN_RAW;
let RUNNER = RUNNER_RAW;
let scratch = "";
let stubBin = "";

const mkPrivate = (...dirs: string[]): void => {
  for (const dir of dirs) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o700); }
};
function prepareScratch(): void {
  BIN = existsSync(BIN_RAW) ? realpathSync.native(BIN_RAW) : BIN_RAW;
  RUNNER = RUNNER_RAW;
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "autoupd-refusal-sup-")));
  chmodSync(scratch, 0o700);
  stubBin = join(scratch, "stub-bin");
  mkPrivate(stubBin);
  writeFileSync(join(stubBin, "npm"), '#!/bin/sh\nif [ "$1 $2 $3" = "view cotal-ai@latest version" ]; then printf \'"99.0.0"\\n\'; exit 0; fi\nif [ "$1" = "--version" ]; then printf \'10.0.0\\n\'; exit 0; fi\nexit 1\n', { mode: 0o755 });
}

/** A private home whose Cotal folder holds a corrupt mesh record, so the real updater stops at its Manager continuity check. */
const fixture = (name: string): string => {
  const dir = join(scratch, name), home = join(dir, "home"), cotal = join(home, ".cotal"), xdg = join(dir, "xdg");
  mkPrivate(dir, home, cotal, join(cotal, "meshes"), xdg);
  writeFileSync(join(cotal, "meshes", "broken.json"), "{corrupt\n", { mode: 0o600 });
  const now = Date.now();
  writeFileSync(join(cotal, "update-check.json"), `${JSON.stringify({ v: 1, latest: "99.0.0", checkedAt: now, attemptedAt: now, firstSeenAt: now - 2 * UPDATE_HOUR_MS })}\n`, { mode: 0o600 });
  Object.assign(process.env, { HOME: home, COTAL_HOME: cotal, XDG_CONFIG_HOME: xdg });
  return cotal;
};
/** The record the scheduler writes before it hands the attempt to a supervisor, after `failures` earlier failed attempts. */
const scheduled = (cotal: string, failures = 0): number => {
  const before = Date.now();
  writeFileSync(join(cotal, "update-attempt.json"), `${JSON.stringify({ version: "99.0.0", failures, result: "updating to 99.0.0", next: before + UPDATE_HOUR_MS })}\n`, { mode: 0o600 });
  return before;
};
const readAttempt = (cotal: string): AttemptRecord => JSON.parse(readFileSync(join(cotal, "update-attempt.json"), "utf8")) as AttemptRecord;
const until = async (read: () => boolean, ms: number): Promise<boolean> => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (read()) return true; await delay(100); }
  return false;
};
const run = (tool: string, args: string[]) => spawnSync(tool, args, { encoding: "utf8", timeout: 20_000 });

async function linuxCell(): Promise<void> {
  if (process.platform !== "linux") return skipArm("linux");
  if (!existsSync(BIN)) return notReached(LABELS.linuxSettle, "bin/dist/cotal.js is not built");
  if (run("systemctl", ["--user", "show-environment"]).status !== 0) return notReached(LABELS.linuxSettle, "no systemd user manager answers systemctl --user");
  const cotal = fixture("linux");
  const before = scheduled(cotal);
  let unit: string | undefined;
  const ctl = (...args: string[]) => run("systemctl", ["--user", ...args]);
  try {
    startLinuxUpdate(process.execPath, BIN, "99.0.0", 0, false, 120_000);
    unit = `cotal-update-${(JSON.parse(readFileSync(linuxUpdateReceipt(), "utf8")) as { id: string }).id}.service`;
    const ended = await until(() => ["failed", "exited"].includes(ctl("show", "-p", "SubState", "--value", unit!).stdout.trim()), 90_000);
    // Reached only when the updater ran, exited 1 and rewrote the record the scheduler left.
    if (!ended || ctl("show", "-p", "ExecMainStatus", "--value", unit).stdout.trim() !== "1" || readAttempt(cotal).result === "updating to 99.0.0")
      return notReached(LABELS.linuxSettle, "the transient updater did not exit 1 after rewriting its record");
    if (cleanLinuxUpdate() !== "settled") return notReached(LABELS.linuxSettle, "the supervisor did not settle the unit");
    const record = readAttempt(cotal);
    check(LABELS.linuxSettle,
      record.failures === 1 && record.deferred === undefined && record.linuxInterrupted !== true
        && record.next >= before + UPDATE_HOUR_MS - 5_000 && record.next < before + 24 * UPDATE_HOUR_MS - 60_000,
      facts(record, before));
  } catch (error) {
    notReached(LABELS.linuxSettle, `the supervisor could not start or settle its unit (${(error as { code?: string }).code ?? "no code"})`);
  } finally {
    if (unit) { ctl("stop", unit); ctl("reset-failed", unit); }
  }
}

/** One transient unit whose entry ends itself by SIGKILL at its start, settled as the daemon settles it. Returns the record after the settlement, or why the arm was not reached. */
async function killedUnit(cotal: string, entry: string, failures: number): Promise<{ record: AttemptRecord; before: number } | string> {
  const before = scheduled(cotal, failures);
  let unit: string | undefined;
  const ctl = (...args: string[]) => run("systemctl", ["--user", ...args]);
  try {
    startLinuxUpdate(process.execPath, entry, "99.0.0", failures, false, 120_000);
    unit = `cotal-update-${(JSON.parse(readFileSync(linuxUpdateReceipt(), "utf8")) as { id: string }).id}.service`;
    if (!await until(() => ["failed", "exited"].includes(ctl("show", "-p", "SubState", "--value", unit!).stdout.trim()), 60_000)) return "the unit did not end";
    if (ctl("show", "-p", "Result", "--value", unit).stdout.trim() !== "signal") return "the unit did not end by a signal";
    const own = readAttempt(cotal);
    if (own.failures !== failures || own.result !== "updating to 99.0.0" || own.deferred !== undefined) return "the record was not the scheduler's at the end";
    if (cleanLinuxUpdate() !== "settled") return "the supervisor did not settle the unit";
    return { record: readAttempt(cotal), before };
  } catch (error) {
    return `the unit could not be started or settled (${(error as { code?: string }).code ?? "no code"})`;
  } finally {
    if (unit) { ctl("stop", unit); ctl("reset-failed", unit); }
  }
}

/** An updater ended by its own signal before it writes anything, twice for one release: the second end must not close automatic installation.
 *  The second start follows the first settlement directly, as the scheduler's next attempt would, so no stored time is moved. */
async function linuxKilledCell(): Promise<void> {
  if (process.platform !== "linux") return;
  if (run("systemctl", ["--user", "show-environment"]).status !== 0) return notReached(LABELS.linuxKilledTwice, "no systemd user manager answers systemctl --user");
  const cotal = fixture("linux-killed");
  const entry = join(scratch, "linux-killed-updater.js");
  writeFileSync(entry, 'process.kill(process.pid, "SIGKILL");\n', { mode: 0o600 });
  const first = await killedUnit(cotal, entry, 0);
  if (typeof first === "string") return notReached(LABELS.linuxKilledTwice, `first start: ${first}`);
  const second = await killedUnit(cotal, entry, first.record.failures);
  if (typeof second === "string") return notReached(LABELS.linuxKilledTwice, `second start: ${second}`);
  const { record, before } = second;
  check(LABELS.linuxKilledTwice,
    record.failures === 0 && record.deferred === undefined && record.linuxInterrupted !== true
      && record.next >= before + UPDATE_HOUR_MS - 5_000 && record.next < before + 24 * UPDATE_HOUR_MS - 60_000,
    facts(record, before));
}

/** One launchd job of this suite's own label: the real runner starts `entry update --self`, and the real cleanLaunchUpdate settles it. */
async function launchdRun(cotal: string, entry: string, earlier = 0, settleWith: (ms: number) => Promise<string | undefined> = settle, plan: { recordFailures?: number; receipt?: Record<string, unknown> } = {}): Promise<{ record: AttemptRecord; before: number; settled: string } | string> {
  const uid = process.getuid!();
  const label = `ai.cotal.update.${randomBytes(16).toString("hex")}`;
  const argv = [process.execPath, realpathSync.native(RUNNER), label, entry];
  const source = join(cotal, `${label}.plist`);
  const text = renderUpdateLaunchAgent(label, argv, process.env);
  const sha256 = createHash("sha256").update(text).digest("hex");
  const before = scheduled(cotal, plan.recordFailures ?? earlier);
  createSystemdSource(source, text, sha256, true);
  writeFileSync(join(cotal, "update-launchd.json"), `${JSON.stringify({ label, source, sha256, argv, failures: earlier, ...plan.receipt })}\n`, { mode: 0o600 });
  try {
    if (run("/bin/launchctl", ["bootstrap", `gui/${uid}`, source]).status !== 0) return "launchctl cannot bootstrap a job into this account's gui domain";
    // Before the runner admits itself there is no result file, and the settlement would read that as a dead updater.
    if (!await until(() => { try { return readLaunchUpdateResult() !== undefined; } catch { return false; } }, 30_000)) return "the launchd runner did not start";
    // The runner leaves `done` false on a refusal or a signal, so only the settlement says the job has ended. Its first answer is kept: it removes its receipt.
    const settled = await settleWith(90_000);
    if (settled === undefined) return "launchd still holds the updater job";
    return { record: readAttempt(cotal), before, settled };
  } catch (error) {
    return `the launchd job could not be settled (${(error as { code?: string }).code ?? "no code"})`;
  } finally {
    run("/bin/launchctl", ["bootout", `gui/${uid}/${label}`]);
  }
}

/** Settle the recorded job as the daemon does, until it is no longer pending. A custody observation that disagrees while the job exits is retried. */
async function settle(ms: number): Promise<"failed" | "completed" | "absent" | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await delay(500)) {
    try { const answer = cleanLaunchUpdate(); if (answer !== "pending") return answer; }
    catch { /* observed again on the next poll */ }
  }
  return undefined;
}

/** Like settle, but the settlement's own refusal of an unsafe count is an answer, told by its class and never by its message. Any other throw,
 *  from a custody check that has not settled yet, is retried; one that never ends is not an answer, and is not reached. */
async function settleOrRefuse(ms: number): Promise<"failed" | "completed" | "absent" | "refused" | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await delay(500)) {
    try { const answer = cleanLaunchUpdate(); if (answer !== "pending") return answer; }
    catch (error) { if (error instanceof LaunchUpdateBudgetRefusal) return "refused"; }
  }
  return undefined;
}

/** An updater that writes the given attempt record text itself, then exits 1: what a settlement meets when the record is not one the scheduler wrote. */
function plantingUpdater(name: string, recordText: string): string {
  const entry = join(scratch, `${name}.js`);
  writeFileSync(entry, `require("node:fs").writeFileSync(require("node:path").join(process.env.COTAL_HOME, "update-attempt.json"), ${JSON.stringify(recordText)});\nprocess.exit(1);\n`, { mode: 0o600 });
  return entry;
}

/** The three records the settlement must not preserve as they are. Each ends as the record before the preservation rule ended: the unsafe count as a refusal, the others as a repaired record. */
async function plantedRecordCells(): Promise<void> {
  const flags = (cotal: string, run: { record: AttemptRecord; before: number; settled: string }): string =>
    `outcome=${run.settled} receipt=${existsSync(join(cotal, "update-launchd.json")) ? "kept" : "removed"} result_string=${typeof run.record.result === "string" ? "yes" : "no"} next_finite=${Number.isFinite(run.record.next) ? "yes" : "no"} failures=${String(run.record.failures)}`;
  const raw = (cotal: string): string => { try { return readFileSync(join(cotal, "update-attempt.json"), "utf8"); } catch { return ""; } };

  const unsafeCotal = fixture("launchd-unsafe-count");
  const unsafe = await launchdRun(unsafeCotal, plantingUpdater("plant-unsafe", '{"version":"99.0.0","failures":9007199254740992,"result":"x","next":1}'), 1, settleOrRefuse);
  if (typeof unsafe === "string") notReached(LABELS.launchdUnsafeCount, unsafe);
  else check(LABELS.launchdUnsafeCount, unsafe.settled === "refused" && existsSync(join(unsafeCotal, "update-launchd.json")) && raw(unsafeCotal).includes("9007199254740992"), flags(unsafeCotal, unsafe));

  const repaired = async (label: string, name: string, recordText: string): Promise<void> => {
    const cotal = fixture(name);
    const run = await launchdRun(cotal, plantingUpdater(`plant-${name}`, recordText), 0, settleOrRefuse);
    if (typeof run === "string") return notReached(label, run);
    check(label, run.settled === "failed" && typeof run.record.result === "string" && Number.isFinite(run.record.next)
      && run.record.next >= run.before + UPDATE_HOUR_MS - 5_000 && !existsSync(join(cotal, "update-launchd.json")), flags(cotal, run));
  };
  // A receipt whose deadline has passed leaves the runner no time, so it throws its timeout at once; the record it then reads holds an unsafe count.
  const lateCotal = fixture("launchd-timeout-unsafe");
  const late = await launchdRun(lateCotal, BIN, 0, settleOrRefuse, { recordFailures: 9007199254740992, receipt: { limitMs: 1000, deadline: Date.now() - 60_000 } });
  if (typeof late === "string") notReached(LABELS.launchdTimeoutUnsafe, late);
  else check(LABELS.launchdTimeoutUnsafe, late.settled === "refused" && existsSync(join(lateCotal, "update-launchd.json")) && raw(lateCotal).includes("9007199254740992"), flags(lateCotal, late));

  await repaired(LABELS.launchdBadResult, "launchd-bad-result", '{"version":"99.0.0","failures":1,"result":5,"next":1}');
  await repaired(LABELS.launchdBadNext, "launchd-bad-next", '{"version":"99.0.0","failures":1,"result":"x","next":null}');
}

async function launchdCells(): Promise<void> {
  const all = [LABELS.launchdCount, LABELS.launchdText, LABELS.launchdCheck, LABELS.launchdSignal, LABELS.launchdSecond, LABELS.launchdSignalSecond, LABELS.launchdUnsafeCount, LABELS.launchdBadResult, LABELS.launchdBadNext, LABELS.launchdTimeoutUnsafe];
  if (process.platform !== "darwin") return skipArm("launchd");
  if (!existsSync(BIN) || !existsSync(RUNNER)) return all.forEach(label => notReached(label, "bin/dist is not built"));

  const refused = await launchdRun(fixture("launchd-refusal"), BIN);
  const log = (): string => { try { return readFileSync(join(process.env.COTAL_HOME!, "update-attempt.log"), "utf8"); } catch { return ""; } };
  // Reached only when the real updater stopped at the check the portable suite's refusal cells use.
  if (typeof refused === "string" || !/running manager continuity check/.test(log())) {
    const reason = typeof refused === "string" ? refused : "the updater did not stop at its continuity check";
    notReached(LABELS.launchdCount, reason); notReached(LABELS.launchdText, reason);
  } else {
    check(LABELS.launchdCount, refused.record.failures >= 1 && refused.record.next >= refused.before + UPDATE_HOUR_MS - 5_000, facts(refused.record, refused.before));
    check(LABELS.launchdText, !/cotal update --self/.test(refused.record.result), facts(refused.record, refused.before));
  }

  const checkHome = fixture("launchd-config-refusal");
  const configRefusal = { version: "99.0.0", failures: 0, result: "config folder protection refused: repair it", next: Date.now() + UPDATE_HOUR_MS,
    checkRefusal: "config folder protection stopped the update (PERMISSION_DENIED); see update-attempt.log" };
  const stoppedCheck = await launchdRun(checkHome, plantingUpdater("config-refusal", JSON.stringify(configRefusal)));
  if (typeof stoppedCheck === "string") notReached(LABELS.launchdCheck, stoppedCheck);
  else {
    const notice = readAutomaticUpdateNotice("0.0.1", "99.0.0", true, checkHome);
    check(LABELS.launchdCheck, stoppedCheck.settled === "completed" && notice?.state === "check"
      && notice.check === "config folder protection" && notice.code === "PERMISSION_DENIED", facts(stoppedCheck.record, stoppedCheck.before));
  }

  const second = await launchdRun(fixture("launchd-second"), BIN, 1);
  const secondLog = (): string => { try { return readFileSync(join(process.env.COTAL_HOME!, "update-attempt.log"), "utf8"); } catch { return ""; } };
  if (typeof second === "string" || !/running manager continuity check/.test(secondLog())) notReached(LABELS.launchdSecond, typeof second === "string" ? second : "the updater did not stop at its continuity check");
  else check(LABELS.launchdSecond, second.record.failures === 2 && second.record.next >= second.before + 24 * UPDATE_HOUR_MS - 5_000 && second.record.result === updaterEndedBeforeCompleting, facts(second.record, second.before));

  const cotal = fixture("launchd-signal");
  const entry = join(scratch, "killed-updater.js");
  writeFileSync(entry, 'process.kill(process.pid, "SIGKILL");\n', { mode: 0o600 });
  const killed = await launchdRun(cotal, entry);
  if (typeof killed === "string") notReached(LABELS.launchdSignal, killed);
  else check(LABELS.launchdSignal, killed.record.failures === 0 && killed.record.next >= killed.before + UPDATE_HOUR_MS - 5_000 && killed.record.next <= killed.before + UPDATE_HOUR_MS + 120_000, facts(killed.record, killed.before));

  const killedAgain = await launchdRun(fixture("launchd-signal-second"), entry, 1);
  if (typeof killedAgain === "string") notReached(LABELS.launchdSignalSecond, killedAgain);
  else check(LABELS.launchdSignalSecond, killedAgain.record.failures === 1 && killedAgain.record.next >= killedAgain.before + UPDATE_HOUR_MS - 5_000 && killedAgain.record.next <= killedAgain.before + UPDATE_HOUR_MS + 120_000, facts(killedAgain.record, killedAgain.before));

  await plantedRecordCells();
}

const stopped = (): void => {
  console.log(`  NOT REACHED [the suite stopped at: ${step}]`);
  process.exitCode = 1;
};
// A throw nothing here catches, a rejected promise included, ends the suite with the same fixed line and no text.
process.on("uncaughtException", () => { stopped(); emitSentinel({ passed, failed }); process.exit(1); });
process.on("unhandledRejection", () => { stopped(); emitSentinel({ passed, failed }); process.exit(1); });

try {
  step = "isolation";
  await import("../../implementations/cli/smoke/update-isolation.js");
  savedEnv = { PATH: process.env.PATH, HOME: process.env.HOME, COTAL_HOME: process.env.COTAL_HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("COTAL_")) delete process.env[key];
  }
  Object.assign(process.env, smokeTelemetryOff);
  process.env.NO_COLOR = "1";
  process.env.COTAL_SKIP_CONNECTOR_SEED = "1";
  step = "imports";
  ({ createSystemdSource } = await import("@cotal-ai/cli/service-systemd-files"));
  ({ UPDATE_HOUR_MS, updaterEndedBeforeCompleting, readAutomaticUpdateNotice } = await import("@cotal-ai/workspace"));
  ({ cleanLinuxUpdate, linuxUpdateReceipt, startLinuxUpdate } = await import("../daemon/update-linux.js"));
  ({ cleanLaunchUpdate, readLaunchUpdateResult, renderUpdateLaunchAgent, LaunchUpdateBudgetRefusal } = await import("../daemon/update-launchd.js"));
  step = "scratch";
  prepareScratch();
  process.env.PATH = `${stubBin}${delimiter}${savedEnv.PATH ?? ""}`;
  step = "linux arm";
  await linuxCell();
  await linuxKilledCell();
  step = "launchd arm";
  await launchdCells();
} catch {
  stopped();
} finally {
  step = "cleanup";
  try {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  } catch { stopped(); }
}

if (passed + failed + unreached === 0 && process.exitCode !== 1) skipSuite(`no arm of this suite runs on ${process.platform}`);
// An unreached cell is in neither count, and the suite still exits 1 so that it cannot read as a pass.
if (unreached) console.log(`  ${unreached} cell(s) NOT REACHED: their setup stopped before the step they grade`);
emitSentinel({ passed, failed });
process.exit(failed || unreached || process.exitCode === 1 ? 1 : 0);
