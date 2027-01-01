/**
 * Deterministic automatic-update refusals must count as failures and back off like failed attempts
 * (at least one hour after the first, one day after the second), rather than recording a 60-second
 * deferral that loops every minute. A real workflow wait still retries at 60 seconds, and an
 * ordinary non-deferred failure keeps its existing 1-hour / 24-hour backoff.
 *
 * Run: pnpm smoke:auto-update-refusal-retry
 */
import "../../implementations/cli/smoke/update-isolation.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { spawnSync } from "node:child_process";
import { emitSentinel, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { isWorkflowUpdateWait, recordUpdateCompletion, UPDATE_DAY_MS, UPDATE_HOUR_MS, workflowUpdateWait } from "@cotal-ai/workspace";
import { automaticUpdates } from "../daemon/auto-update.js";

const savedPath = process.env.PATH;
const savedXdg = process.env.XDG_CONFIG_HOME;
const savedHome = process.env.HOME;
const savedCotalHome = process.env.COTAL_HOME;

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
Object.assign(process.env, smokeTelemetryOff);
process.env.NO_COLOR = "1";
process.env.COTAL_SKIP_CONNECTOR_SEED = "1";

interface AttemptRecord {
  version?: string;
  failures: number;
  result: string;
  next: number;
  deferred?: string;
  checkRefusal?: string;
  fallback?: { version: string; to?: string; reason: string; at: string };
}

interface ObservedFields {
  attempts: number;
  failures: number;
  nextSec: number;
  deferred: "yes" | "no";
}

let passed = 0;
let failed = 0;
let unreached = 0;
const check = (label: string, cond: boolean, obs?: ObservedFields): void => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    const detail = obs
      ? ` [attempts=${obs.attempts} failures=${obs.failures} next_sec=${obs.nextSec} deferred=${obs.deferred}]`
      : "";
    console.log(`  ✗ FAIL: ${label}${detail}`);
  }
};
/** An arm that needs something this platform does not have is skipped and counts nowhere. */
const skipArm = (label: string, why: string): void => { console.log(`  SKIP ${label}: ${why}`); };
/** A cell whose setup did not reach the step it grades says nothing about that step: it is neither a pass nor a failure. */
const notReached = (label: string, obs?: ObservedFields, why?: string): void => {
  unreached++;
  const detail = obs
    ? ` [attempts=${obs.attempts} failures=${obs.failures} next_sec=${obs.nextSec} deferred=${obs.deferred}${why ? `; ${why}` : ""}]`
    : why ? ` [${why}]` : "";
  console.log(`  NOT REACHED: ${label}${detail}`);
};
/** Where the updater stopped, named by a closed label. The log can hold npm's own output and paths under the home, so no line of it is printed. */
const STOPS: readonly [RegExp, string][] = [
  [/could not resolve npm's global root before install/, "stopped at npm's global root"],
  [/excludes this release/, "stopped at the date filter"],
  [/update preflight failed/, "stopped at the release preflight"],
  [/npm dependency check was terminated/, "stopped at the dependency check"],
  [/running manager continuity check|installed daemon preflight|update admission refused/, "stopped at a continuity or admission check"],
  [/config folder protection/, "stopped at the config folder check"],
  [/could not establish the invoked install prefix|could not verify npm's selected global root/, "stopped at the install prefix"],
];
const updaterSaid = (cotal: string): string => {
  try {
    const log = readFileSync(join(cotal, "update-attempt.log"), "utf8");
    return `the updater ${STOPS.find(([pattern]) => pattern.test(log))?.[1] ?? "named no known stop"}`;
  } catch { return "no update-attempt.log"; }
};

const observed = (attempts: number, attempt: AttemptRecord, before: number): ObservedFields => ({
  attempts,
  failures: attempt.failures,
  nextSec: Math.round((attempt.next - before) / 1000),
  deferred: attempt.deferred !== undefined ? "yes" : "no",
});

const BIN_RAW = join(import.meta.dirname, "..", "dist", "cotal.js");
const BIN = existsSync(BIN_RAW) ? realpathSync.native(BIN_RAW) : BIN_RAW;
const identityKey = Symbol.for("cotal.execution.identity");

const scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "autoupd-refusal-retry-")));
if (process.platform !== "win32") chmodSync(scratch, 0o700);

const mkPrivate = (...dirs: string[]): void => {
  for (const dir of dirs) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") chmodSync(dir, 0o700);
  }
};

const stubBin = join(scratch, "stub-bin");
mkPrivate(stubBin);
if (process.platform === "win32") {
  writeFileSync(join(stubBin, "npm.cmd"), '@echo off\r\nif "%1 %2 %3"=="view cotal-ai@latest version" (echo "99.0.0"& exit /b 0)\r\nif "%1"=="--version" (echo 10.0.0& exit /b 0)\r\nexit /b 1\r\n');
} else {
  const npmStub = join(stubBin, "npm");
  writeFileSync(npmStub, '#!/bin/sh\nif [ "$1 $2 $3" = "view cotal-ai@latest version" ]; then printf \'"99.0.0"\\n\'; exit 0; fi\nif [ "$1" = "--version" ]; then printf \'10.0.0\\n\'; exit 0; fi\nexit 1\n', { mode: 0o755 });
  chmodSync(npmStub, 0o755);
}

const seedCheck = (cotalHome: string, latest: string): void => {
  const now = Date.now();
  writeFileSync(
    join(cotalHome, "update-check.json"),
    `${JSON.stringify({ v: 1, latest, checkedAt: now, attemptedAt: now, firstSeenAt: now - 2 * UPDATE_HOUR_MS })}\n`,
    { mode: 0o600 },
  );
};

const readAttempt = (cotalHome: string): AttemptRecord =>
  JSON.parse(readFileSync(join(cotalHome, "update-attempt.json"), "utf8")) as AttemptRecord;

const writeAttempt = (cotalHome: string, record: AttemptRecord): void => {
  writeFileSync(join(cotalHome, "update-attempt.json"), `${JSON.stringify(record)}\n`, { mode: 0o600 });
};

const runDetachedTick = async (
  cotalHome: string,
  entry: string,
  opts: { prepare?: () => Promise<void>; waitForReport?: boolean } = {},
): Promise<{ attempt: AttemptRecord; reported: number; schedulerError: boolean; attempts: number; before: number }> => {
  Reflect.set(globalThis, identityKey, Object.freeze({ logicalEntry: entry, loadedEntry: entry }));
  process.env.COTAL_HOME = cotalHome;
  const reports: string[] = [];
  let attempts = 0;
  const before = Date.now();
  mock.timers.enable({ apis: ["setInterval"] });
  const updater = automaticUpdates({
    version: "0.0.1",
    testDetachedUpdater: true,
    eligible: () => true,
    prepare: async () => {
      attempts += 1;
      await opts.prepare?.();
    },
    abort: async () => {},
    report: (line) => { reports.push(line); },
  });
  try {
    mock.timers.tick(30_000);
    const deadline = Date.now() + 30_000;
    const settled = () => (opts.waitForReport === false ? readAttempt(cotalHome).next > 0 : reports.length > 0);
    while (!settled() && Date.now() < deadline) await delay(25);
  } finally {
    await updater.close();
    mock.timers.reset();
    Reflect.deleteProperty(globalThis, identityKey);
  }
  const schedulerError = reports.some((line) => line.startsWith("automatic update:"));
  return { attempt: readAttempt(cotalHome), reported: reports.length, schedulerError, attempts, before };
};

const LABELS = {
  refusalFirst: "first deterministic refusal counts as a failure and backs off at least one hour without deferring",
  refusalSecond: "second deterministic refusal counts as two failures and backs off at least one day without deferring",
  workflowWait: "control: a real workflow wait still retries at 60 seconds without counting a failure",
  ordinaryFailure: "control: an ordinary non-deferred failure backs off one hour then one day",
  refusalReason: "the counted refusal records the preflight check, not a wait for agents",
  manualRun: "a manual update refused the same way leaves the attempt record as it was",
  ancestorVersion: "a refusal before the preflight marker is recorded under the release it was scheduled for",
  ancestorSecond: "that refusal counts again on the next attempt and backs off at least one day",
  globalRoot: "npm failing to name its global root is not typed as standing, so it keeps its sixty second deferral and counts no failure",
  dateExcluded: "a release that npm's date filter excludes waits an hour without counting a failure, not a minute",
  signalDeath: "an updater ended by a signal during the preflight carries no standing type, so it keeps its sixty second deferral and counts no failure",
  killBeforeStart: "an updater ended at its first registry call, twice for one release, leaves the third automatic attempt free to start",
  manualBackoff: "a manual update under a recorded two-failure backoff exits and prints as it does with no record, and leaves the record as it was",
  unsafeCount: "an automatic update that stops while the recorded count is not a safe integer leaves that count as it was and exits as it would otherwise",
  leftOutReconcile: "a version that did not start is not installed again by itself a day after a person ran a plain update",
  leftOutSelf: "a version that did not start is not installed again by itself after a person tried it once more and it was taken back",
  leftOutNewer: "control: a newer version is taken after the same plain update",
} as const;

try {
  process.env.PATH = `${stubBin}${delimiter}${savedPath ?? ""}`;

  // Cells 1 & 2: real built CLI hitting a deterministic MeshRegistryError (SCHEMA_INVALID) in meshes/broken.json.
  if (!existsSync(BIN)) {
    notReached(LABELS.refusalFirst);
    notReached(LABELS.refusalSecond);
  } else {
    const refDir = join(scratch, "refusal");
    const refHome = join(refDir, "home");
    const refCotal = join(refHome, ".cotal");
    const refMeshes = join(refCotal, "meshes");
    const refXdg = join(refDir, "xdg");
    mkPrivate(refDir, refHome, refCotal, refMeshes, refXdg);
    process.env.HOME = refHome;
    process.env.XDG_CONFIG_HOME = refXdg;
    writeFileSync(join(refMeshes, "broken.json"), "{corrupt\n", { mode: 0o600 });
    seedCheck(refCotal, "99.0.0");
    writeAttempt(refCotal, { version: "99.0.0", failures: 0, result: "due", next: 0 });

    let firstReached = false;
    let firstAttempt: AttemptRecord | undefined;
    try {
      const first = await runDetachedTick(refCotal, BIN);
      const obs1 = observed(first.attempts, first.attempt, first.before);
      if (first.reported < 1 || first.schedulerError) {
        notReached(LABELS.refusalFirst, obs1);
      } else {
        firstReached = true;
        firstAttempt = first.attempt;
        check(
          LABELS.refusalFirst,
          first.attempt.deferred === undefined
            && first.attempt.failures >= 1
            && first.attempt.next >= first.before + UPDATE_HOUR_MS - 5_000,
          obs1,
        );
        check(
          LABELS.refusalReason,
          first.attempt.result === "Automatic updater ended before completing" &&
            /^(?:update preflight|the running Manager check) stopped the update(?: \(SCHEMA_INVALID\))?; see update-attempt\.log$/.test(first.attempt.checkRefusal ?? ""),
          obs1,
        );
      }
    } catch {
      notReached(LABELS.refusalFirst);
    }

    if (!firstReached) notReached(LABELS.refusalReason);
    if (!firstReached || firstAttempt === undefined) {
      notReached(LABELS.refusalSecond);
    } else {
      try {
        writeAttempt(refCotal, { ...firstAttempt, next: 0 });
        const second = await runDetachedTick(refCotal, BIN);
        const obs2 = observed(1 + second.attempts, second.attempt, second.before);
        if (second.reported < 1 || second.schedulerError) {
          notReached(LABELS.refusalSecond, obs2);
        } else {
          check(
            LABELS.refusalSecond,
            second.attempt.deferred === undefined
              && second.attempt.failures >= 2
              && second.attempt.next >= second.before + UPDATE_DAY_MS - 5_000,
            obs2,
          );
        }
      } catch {
        notReached(LABELS.refusalSecond);
      }
    }
  }

  // Cells 7 & 8: a world-writable config ancestor is refused before the preflight marker (update.ts assertConfigAncestorProtected).
  if (!existsSync(BIN)) {
    notReached(LABELS.ancestorVersion);
    notReached(LABELS.ancestorSecond);
  } else {
    const ancDir = join(scratch, "ancestor");
    const ancHome = join(ancDir, "home");
    const ancCotal = join(ancHome, ".cotal");
    const ancXdg = join(ancDir, "xdg");
    mkPrivate(ancDir, ancHome, ancCotal, ancXdg);
    chmodSync(ancXdg, 0o777);
    process.env.HOME = ancHome;
    process.env.XDG_CONFIG_HOME = ancXdg;
    seedCheck(ancCotal, "99.0.0");
    writeAttempt(ancCotal, { version: "99.0.0", failures: 0, result: "due", next: 0 });
    // Reached only when the updater stopped at that check: its fixed label is in the log the updater wrote.
    const stopped = (): boolean => /config folder protection/.test(readFileSync(join(ancCotal, "update-attempt.log"), "utf8"));
    let ancFirst: AttemptRecord | undefined;
    try {
      const first = await runDetachedTick(ancCotal, BIN);
      const obs = observed(first.attempts, first.attempt, first.before);
      if (first.reported < 1 || first.schedulerError || !stopped()) notReached(LABELS.ancestorVersion, obs);
      else {
        ancFirst = first.attempt;
        check(LABELS.ancestorVersion, first.attempt.version === "99.0.0" && first.attempt.failures >= 1 && first.attempt.deferred === undefined, obs);
      }
    } catch { notReached(LABELS.ancestorVersion); }
    if (ancFirst === undefined) notReached(LABELS.ancestorSecond);
    else {
      try {
        writeAttempt(ancCotal, { ...ancFirst, next: 0 });
        const second = await runDetachedTick(ancCotal, BIN);
        const obs = observed(2, second.attempt, second.before);
        if (second.reported < 1 || second.schedulerError || !stopped()) notReached(LABELS.ancestorSecond, obs);
        else check(LABELS.ancestorSecond, second.attempt.failures >= 2 && second.attempt.deferred === undefined && second.attempt.next >= second.before + UPDATE_DAY_MS - 5_000, obs);
      } catch { notReached(LABELS.ancestorSecond); }
    }
  }

  // Cells 9 & 10: refusals after the preflight marker, which record nothing themselves (update.ts after the release check).
  // The stub answers the release check for the target and for the installed release, whose recovery archives a source checkout also checks,
  // then fails at the step under test; the updater's own log must show that step.
  const afterMarker = async (label: string, name: string, view: (dir: string) => string, reached: (cotal: string, dir: string) => boolean, expect: "counted" | "hour" | "minute" = "counted"): Promise<void> => {
    if (process.platform === "win32") return skipArm(label, "its npm stub is a POSIX shell script");
    if (!existsSync(BIN)) return notReached(label);
    const dir = join(scratch, name), home = join(dir, "home"), cotal = join(home, ".cotal"), xdg = join(dir, "xdg"), bin = join(dir, "bin");
    mkPrivate(dir, home, cotal, xdg, bin);
    const stub = join(bin, "npm");
    writeFileSync(stub, `#!/bin/sh\nif [ "$1 $2 $3" = "view cotal-ai@latest version" ]; then printf '"99.0.0"\\n'; exit 0; fi\nif [ "$1" = "--version" ]; then printf '10.0.0\\n'; exit 0; fi\nif [ "$1 $2" = "view cotal-ai@99.0.0" ]; then ${view(dir)}; fi\nif [ "$1" = "view" ]; then case "$2" in cotal-ai@*) v=$(printf %s "$2" | sed 's/^cotal-ai@//'); printf '{"name":"cotal-ai","version":"%s","dist":{"tarball":"https://registry.invalid/cotal-ai.tgz","integrity":"sha512-AAAA"}}\\n' "$v"; exit 0;; esac; fi\nif [ "$1 $2" = "cache add" ]; then exit 0; fi\nexit 1\n`, { mode: 0o755 });
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
    seedCheck(cotal, "99.0.0");
    writeAttempt(cotal, { version: "99.0.0", failures: 0, result: "due", next: 0 });
    try {
      const run = await runDetachedTick(cotal, BIN);
      const obs = observed(run.attempts, run.attempt, run.before);
      if (run.reported < 1 || run.schedulerError || !reached(cotal, dir)) notReached(label, obs, updaterSaid(cotal));
      else if (expect === "minute") check(label, run.attempt.failures === 0 && run.attempt.deferred !== undefined && run.attempt.next >= run.before && run.attempt.next <= run.before + 120_000, obs);
      else check(label, (expect === "counted" ? run.attempt.failures >= 1 && run.attempt.deferred === undefined : run.attempt.failures === 0 && run.attempt.deferred !== undefined) && run.attempt.next >= run.before + UPDATE_HOUR_MS - 5_000 && run.attempt.next < run.before + UPDATE_DAY_MS - 60_000, obs);
    } catch { notReached(label); }
    finally { process.env.PATH = `${stubBin}${delimiter}${savedPath ?? ""}`; }
  };
  const logShows = (pattern: RegExp) => (cotal: string): boolean => pattern.test(readFileSync(join(cotal, "update-attempt.log"), "utf8"));
  const release = () => `printf '{"name":"cotal-ai","version":"99.0.0","dist":{"tarball":"https://registry.invalid/cotal-ai.tgz","integrity":"sha512-AAAA"}}\\n'; exit 0`;
  const excluded = () => `printf '{"error":{"code":"ETARGET","summary":"No matching version found for cotal-ai@99.0.0 with a date before 2020-01-01"}}\\n'; exit 1`;
  await afterMarker(LABELS.globalRoot, "global-root", release, logShows(/could not resolve npm's global root before install/), "minute");
  await afterMarker(LABELS.dateExcluded, "date-excluded", excluded, logShows(/excludes this release/), "hour");
  // The first call after the preflight marker ends the updater itself; the stub leaves a file first, since a killed updater logs nothing.
  const killsUpdater = (dir: string) => `: > "${join(dir, "killed")}"; kill -KILL $PPID; exit 1`;
  await afterMarker(LABELS.signalDeath, "signal-death", killsUpdater, (_cotal, dir) => existsSync(join(dir, "killed")), "minute");

  // An updater ended at its first registry call has written nothing of its own. Two such ends must not close automatic installation: a third attempt starts.
  // The ending here is graded on the fixture's settlement. A shipped Linux, macOS or Windows settlement counts an ended updater by its own rules, so a pass here says nothing about one.
  if (process.platform === "win32") skipArm(LABELS.killBeforeStart, "its npm stub is a POSIX shell script");
  else if (!existsSync(BIN)) notReached(LABELS.killBeforeStart, undefined, "the CLI is not built");
  else {
    const dir = join(scratch, "kill-before-start"), home = join(dir, "home"), cotal = join(home, ".cotal"), xdg = join(dir, "xdg"), bin = join(dir, "bin");
    const marker = join(dir, "reached");
    mkPrivate(dir, home, cotal, xdg, bin);
    // The marker is left only when the stub's parent is the updater, and the stub prints nothing from the process listing.
    writeFileSync(join(bin, "npm"), `#!/bin/sh\nif [ "$1 $2 $3" = "view cotal-ai@latest version" ]; then case "$(ps -o args= -p $PPID 2>/dev/null)" in *"update --self"*) echo reached >> "${marker}"; kill -KILL $PPID;; esac; exit 1; fi\nif [ "$1" = "--version" ]; then printf '10.0.0\\n'; exit 0; fi\nexit 1\n`, { mode: 0o755 });
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = xdg;
    process.env.PATH = `${bin}${delimiter}${savedPath ?? ""}`;
    seedCheck(cotal, "99.0.0");
    writeAttempt(cotal, { version: "99.0.0", failures: 0, result: "due", next: 0 });
    const reached = (): number => { try { return readFileSync(marker, "utf8").split("\n").filter(Boolean).length; } catch { return 0; } };
    try {
      const first = await runDetachedTick(cotal, BIN);
      if (first.schedulerError || reached() !== 1) notReached(LABELS.killBeforeStart, undefined, "the first updater was not ended at its first registry call");
      else {
        writeAttempt(cotal, { ...first.attempt, next: 0 });
        const second = await runDetachedTick(cotal, BIN);
        if (second.schedulerError || reached() !== 2) notReached(LABELS.killBeforeStart, undefined, "the second updater was not ended at its first registry call");
        else {
          writeAttempt(cotal, { ...second.attempt, next: 0 });
          const third = await runDetachedTick(cotal, BIN);
          check(LABELS.killBeforeStart, reached() === 3 && third.attempts === 1 && third.attempt.failures === 0 && third.attempt.deferred === undefined,
            observed(first.attempts + second.attempts + third.attempts, third.attempt, third.before));
        }
      }
    } catch { notReached(LABELS.killBeforeStart, undefined, "the three attempts could not be driven"); }
    finally { process.env.PATH = `${stubBin}${delimiter}${savedPath ?? ""}`; }
  }

  // Cell 6: a manual update --self with the same corrupt registry record writes nothing to the attempt record.
  if (!existsSync(BIN)) notReached(LABELS.manualRun);
  else {
    const manDir = join(scratch, "manual");
    const manHome = join(manDir, "home");
    const manCotal = join(manHome, ".cotal");
    const manMeshes = join(manCotal, "meshes");
    const manXdg = join(manDir, "xdg");
    mkPrivate(manDir, manHome, manCotal, manMeshes, manXdg);
    writeFileSync(join(manMeshes, "broken.json"), "{corrupt\n", { mode: 0o600 });
    seedCheck(manCotal, "99.0.0");
    writeAttempt(manCotal, { version: "99.0.0", failures: 0, result: "due", next: 12345 });
    // Every timed update run, manual ones included, adds lastAttemptTiming and rewrites the file
    // (update-timing.ts withUpdateTiming), so the cell compares the outcome fields only.
    const outcome = () => {
      const { version, failures, result, next, deferred } = JSON.parse(readFileSync(join(manCotal, "update-attempt.json"), "utf8")) as AttemptRecord;
      return JSON.stringify({ version, failures, result, next, deferred });
    };
    const before = outcome();
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "COTAL_AUTO_UPDATE"));
    const run = spawnSync(process.execPath, [BIN, "update", "--self"], {
      cwd: manDir, encoding: "utf8", timeout: 120_000,
      env: { ...env, ...smokeTelemetryOff, HOME: manHome, COTAL_HOME: manCotal, XDG_CONFIG_HOME: manXdg, NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1" },
    });
    // Reached only when the manual run stopped at the continuity check, the site the automatic run records.
    if (run.status === null || run.status === 0 || !/running manager continuity check/.test(run.stderr ?? "")) notReached(LABELS.manualRun);
    else {
      const after = outcome(), same = after === before;
      check(LABELS.manualRun, same);
      if (!same) console.log(`    manual-run facts: outcome-fields-unchanged=${same} deferred-written=${after.includes('"deferred"')}`);
    }
  }

  // Cell 12: the same manual run under a recorded two-failure backoff behaves as it does with no record at all.
  if (!existsSync(BIN)) notReached(LABELS.manualBackoff);
  else {
    const dir = join(scratch, "manual-backoff"), home = join(dir, "home"), cotal = join(home, ".cotal"), xdg = join(dir, "xdg");
    mkPrivate(dir, home, cotal, join(cotal, "meshes"), xdg);
    writeFileSync(join(cotal, "meshes", "broken.json"), "{corrupt\n", { mode: 0o600 });
    seedCheck(cotal, "99.0.0");
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key !== "COTAL_AUTO_UPDATE"));
    const manual = () => spawnSync(process.execPath, [BIN, "update", "--self"], {
      cwd: dir, encoding: "utf8", timeout: 120_000,
      env: { ...env, ...smokeTelemetryOff, HOME: home, COTAL_HOME: cotal, XDG_CONFIG_HOME: xdg, NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1" },
    });
    const shape = (text: string | null): string => (text ?? "").replace(/\d+(?:\.\d+)?/g, "#");
    const outcome = () => {
      const { version, failures, result, next, deferred } = readAttempt(cotal);
      return JSON.stringify({ version, failures, result, next, deferred });
    };
    const attemptFile = join(cotal, "update-attempt.json");
    const capped: AttemptRecord = { version: "99.0.0", failures: 2, result: "version 99.0.0 failed twice; waiting for a newer version or manual update", next: Date.now() + UPDATE_DAY_MS };
    writeAttempt(cotal, capped);
    const before = outcome();
    const withRecord = manual();
    const after = outcome();
    rmSync(attemptFile);
    const bare = manual();
    // Reached only when both runs stopped at the continuity check, so the record could have been consulted.
    if ([withRecord, bare].some(result => result.status === null || result.status === 0 || !/running manager continuity check/.test(result.stderr ?? ""))) notReached(LABELS.manualBackoff);
    else {
      const same = withRecord.status === bare.status && shape(withRecord.stderr) === shape(bare.stderr) && shape(withRecord.stdout) === shape(bare.stdout) && after === before;
      check(LABELS.manualBackoff, same);
      if (!same) console.log(`    manual-backoff facts: exit ${withRecord.status} vs ${bare.status}, stdout-same=${shape(withRecord.stdout) === shape(bare.stdout)} stderr-same=${shape(withRecord.stderr) === shape(bare.stderr)} record-same=${after === before}`);
    }
  }

  // Cell 13: the count is only ever taken from a safe integer. The scheduler caps such a record before it launches anything, so the updater is run directly.
  if (!existsSync(BIN)) notReached(LABELS.unsafeCount);
  else {
    const dir = join(scratch, "unsafe-count"), home = join(dir, "home"), cotal = join(home, ".cotal"), xdg = join(dir, "xdg");
    mkPrivate(dir, home, cotal, join(cotal, "meshes"), xdg);
    writeFileSync(join(cotal, "meshes", "broken.json"), "{corrupt\n", { mode: 0o600 });
    seedCheck(cotal, "99.0.0");
    const unsafe: AttemptRecord = { version: "99.0.0", failures: 9007199254740992, result: "due", next: 0 };
    writeAttempt(cotal, unsafe);
    const automatic = spawnSync(process.execPath, [BIN, "update", "--self"], {
      cwd: dir, encoding: "utf8", timeout: 120_000,
      env: { ...process.env, ...smokeTelemetryOff, COTAL_AUTO_UPDATE: "1", COTAL_NO_UPDATE_CHECK: "1", HOME: home, COTAL_HOME: cotal, XDG_CONFIG_HOME: xdg, NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1" },
    });
    // Reached only when the updater stopped at the check the other refusal cells use, so a count could have been taken.
    if (automatic.status === null || automatic.status === 0 || !/running manager continuity check/.test(automatic.stderr ?? "")) notReached(LABELS.unsafeCount);
    else {
      const kept = readAttempt(cotal).failures === unsafe.failures;
      check(LABELS.unsafeCount, kept && automatic.status === 1);
      if (!kept) console.log(`    unsafe-count facts: count-kept=no exit=${automatic.status}`);
    }
  }

  // Cells 14 to 16: an update that a person runs sets the failure count back. The version that did not start stays out all the same, and a newer one doesn't.
  const reconciled = () => recordUpdateCompletion("0.0.1", "manual update reconciled", true);
  for (const [label, name, latest, byHand] of [
    [LABELS.leftOutReconcile, "left-out-reconcile", "99.0.0", reconciled],
    [LABELS.leftOutSelf, "left-out-self", "99.0.0", () => recordUpdateCompletion("99.0.0", "update failed; restored and reconciled 0.0.1", false)],
    [LABELS.leftOutNewer, "left-out-newer", "99.0.1", reconciled],
  ] as const) {
    const dir = join(scratch, name), home = join(dir, "home"), cotal = join(home, ".cotal"), xdg = join(dir, "xdg");
    mkPrivate(dir, home, cotal, xdg);
    Object.assign(process.env, { HOME: home, XDG_CONFIG_HOME: xdg, COTAL_HOME: cotal });
    seedCheck(cotal, latest);
    writeAttempt(cotal, { version: "99.0.0", failures: 2, result: "Cotal 99.0.0 did not start, so Cotal went back to 0.0.1.", next: Date.now() + UPDATE_DAY_MS,
      fallback: { version: "99.0.0", to: "0.0.1", reason: "3 starts in a row ended with an error before the daemon answered", at: new Date().toISOString() } });
    byHand();
    // The day, or the hour, that the update by hand set has passed.
    writeAttempt(cotal, { ...readAttempt(cotal), next: 0 });
    try {
      const run = await runDetachedTick(cotal, BIN, { prepare: async () => { throw new Error("stopped before the updater starts"); }, waitForReport: false });
      const obs = observed(run.attempts, run.attempt, run.before);
      if (run.attempt.next <= 0 || run.schedulerError) notReached(label, obs);
      else if (latest === "99.0.1") check(label, run.attempts === 1 && run.attempt.version === latest, obs);
      else check(label, run.attempts === 0 && run.attempt.failures === 2 && run.attempt.next >= run.before + UPDATE_DAY_MS - 5_000
        && run.attempt.result.startsWith("Cotal 99.0.0 did not start, so Cotal went back to 0.0.1. It will not install 99.0.0 again by itself"), obs);
    } catch { notReached(label); }
  }

  // Cell 3: control — real workflow wait from prepare() still schedules a 60-second retry with failures=0.
  {
    const wfDir = join(scratch, "workflow");
    const wfHome = join(wfDir, "home");
    const wfCotal = join(wfHome, ".cotal");
    const wfXdg = join(wfDir, "xdg");
    mkPrivate(wfDir, wfHome, wfCotal, wfXdg);
    process.env.HOME = wfHome;
    process.env.XDG_CONFIG_HOME = wfXdg;
    seedCheck(wfCotal, "99.0.0");
    writeAttempt(wfCotal, { version: "99.0.0", failures: 0, result: "config folder protection refused: repair it", next: 0,
      checkRefusal: "config folder protection stopped the update; see update-attempt.log" });
    const waitReason = workflowUpdateWait("alpha", "run-1");
    try {
      const wf = await runDetachedTick(wfCotal, BIN, {
        prepare: async () => { throw new Error(waitReason); },
        waitForReport: false,
      });
      const obsW = observed(wf.attempts, wf.attempt, wf.before);
      if (wf.attempt.next <= 0 || wf.schedulerError) {
        notReached(LABELS.workflowWait, obsW);
      } else {
        const delta = wf.attempt.next - wf.before;
        check(
          LABELS.workflowWait,
          isWorkflowUpdateWait(wf.attempt.result)
            && wf.attempt.checkRefusal === undefined
            && wf.attempt.failures === 0
            && delta >= 30_000
            && delta <= 90_000,
          obsW,
        );
      }
    } catch {
      notReached(LABELS.workflowWait);
    }
  }

  // Cell 4: control — ordinary non-deferred failure counts 1 then 2 and backs off 1 hour then 1 day.
  // executionIdentity() requires a canonical `<pkg>/dist/cotal.js` whose package.json declares cotal-ai.
  {
    const failDir = join(scratch, "ordinary-fail");
    const failHome = join(failDir, "home");
    const failCotal = join(failHome, ".cotal");
    const failXdg = join(failDir, "xdg");
    const failPkg = join(failDir, "pkg");
    const failDist = join(failPkg, "dist");
    const failEntry = join(failDist, "cotal.js");
    mkPrivate(failDir, failHome, failCotal, failXdg, failPkg, failDist);
    process.env.HOME = failHome;
    process.env.XDG_CONFIG_HOME = failXdg;
    writeFileSync(join(failPkg, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "./dist/cotal.js" } }), { mode: 0o600 });
    writeFileSync(failEntry, 'console.error("ordinary failure"); process.exit(3);\n', { mode: 0o600 });
    seedCheck(failCotal, "99.0.0");
    writeAttempt(failCotal, { version: "99.0.0", failures: 0, result: "due", next: 0 });
    try {
      const first = await runDetachedTick(failCotal, failEntry);
      const obsF1 = observed(first.attempts, first.attempt, first.before);
      if (first.reported < 1 || first.schedulerError) {
        notReached(LABELS.ordinaryFailure, obsF1);
      } else {
        writeAttempt(failCotal, { ...first.attempt, next: 0 });
        const second = await runDetachedTick(failCotal, failEntry);
        const obsF2 = observed(first.attempts + second.attempts, second.attempt, second.before);
        if (second.reported < 1 || second.schedulerError) {
          notReached(LABELS.ordinaryFailure, obsF2);
        } else {
          check(
            LABELS.ordinaryFailure,
            first.attempt.deferred === undefined
              && first.attempt.failures === 1
              && first.attempt.next >= first.before + UPDATE_HOUR_MS - 5_000
              && first.attempt.next < first.before + UPDATE_DAY_MS - 60_000
              && second.attempt.deferred === undefined
              && second.attempt.failures === 2
              && second.attempt.next >= second.before + UPDATE_DAY_MS - 5_000,
            obsF2,
          );
        }
      }
    } catch {
      notReached(LABELS.ordinaryFailure);
    }
  }
} finally {
  Reflect.deleteProperty(globalThis, identityKey);
  if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
  if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedCotalHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = savedCotalHome;
  rmSync(scratch, { recursive: true, force: true });
}

// An unreached cell is in neither count, and the suite still exits 1 so that it cannot read as a pass.
if (unreached) console.log(`  ${unreached} cell(s) NOT REACHED: their setup stopped before the step they grade`);
emitSentinel({ passed, failed });
process.exit(failed || unreached ? 1 : 0);
