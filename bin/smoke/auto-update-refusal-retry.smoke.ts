/**
 * Deterministic automatic-update refusals must count as failures and back off like failed attempts
 * (at least one hour after the first, one day after the second), rather than recording a 60-second
 * deferral that loops every minute. A real workflow wait still retries at 60 seconds, and an
 * ordinary non-deferred failure keeps its existing 1-hour / 24-hour backoff.
 *
 * Run: pnpm smoke:auto-update-refusal-retry
 */
import "../../implementations/cli/smoke/update-isolation.js";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { emitSentinel, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { isWorkflowUpdateWait, UPDATE_DAY_MS, UPDATE_HOUR_MS, workflowUpdateWait } from "@cotal-ai/workspace";
import { automaticUpdates } from "../daemon/auto-update.js";

const savedPath = process.env.PATH;
const savedXdg = process.env.XDG_CONFIG_HOME;
const savedHome = process.env.HOME;
const savedCotalHome = process.env.COTAL_HOME;

for (const key of Object.keys(process.env)) {
  if (key.startsWith("COTAL_")) delete process.env[key];
}
Object.assign(process.env, smokeTelemetryOff);
process.env.NO_COLOR = "1";
process.env.COTAL_SKIP_CONNECTOR_SEED = "1";

interface AttemptRecord {
  version?: string;
  failures: number;
  result: string;
  next: number;
  deferred?: string;
}

let passed = 0;
let failed = 0;
const check = (label: string, cond: boolean): void => {
  if (cond) {
    passed++;
    console.log(`  ✓ ${label}`);
  } else {
    failed++;
    console.log(`  ✗ FAIL: ${label}`);
  }
};
const notReached = (label: string): void => {
  failed++;
  console.log(`  ✗ NOT REACHED: ${label}`);
};

const BIN = join(import.meta.dirname, "..", "dist", "cotal.js");
const identityKey = Symbol.for("cotal.execution.identity");

const scratch = mkdtempSync(join(tmpdir(), "autoupd-refusal-retry-"));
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
): Promise<{ attempt: AttemptRecord; reported: number; before: number }> => {
  Reflect.set(globalThis, identityKey, Object.freeze({ logicalEntry: entry, loadedEntry: entry }));
  process.env.COTAL_HOME = cotalHome;
  const reports: string[] = [];
  const before = Date.now();
  mock.timers.enable({ apis: ["setInterval"] });
  const updater = automaticUpdates({
    version: "0.0.1",
    testDetachedUpdater: true,
    eligible: () => true,
    prepare: opts.prepare ?? (async () => {}),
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
  return { attempt: readAttempt(cotalHome), reported: reports.length, before };
};

const LABELS = {
  refusalFirst: "first deterministic refusal counts as a failure and backs off at least one hour without deferring",
  refusalSecond: "second deterministic refusal counts as two failures and backs off at least one day without deferring",
  workflowWait: "control: a real workflow wait still retries at 60 seconds without counting a failure",
  ordinaryFailure: "control: an ordinary non-deferred failure backs off one hour then one day",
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
      if (first.reported < 1) {
        notReached(LABELS.refusalFirst);
      } else {
        firstReached = true;
        firstAttempt = first.attempt;
        check(
          LABELS.refusalFirst,
          first.attempt.deferred === undefined
            && first.attempt.failures >= 1
            && first.attempt.next >= first.before + UPDATE_HOUR_MS - 5_000,
        );
      }
    } catch {
      notReached(LABELS.refusalFirst);
    }

    if (!firstReached || firstAttempt === undefined) {
      notReached(LABELS.refusalSecond);
    } else {
      try {
        writeAttempt(refCotal, { ...firstAttempt, next: 0 });
        const second = await runDetachedTick(refCotal, BIN);
        if (second.reported < 1) {
          notReached(LABELS.refusalSecond);
        } else {
          check(
            LABELS.refusalSecond,
            second.attempt.deferred === undefined
              && second.attempt.failures >= 2
              && second.attempt.next >= second.before + UPDATE_DAY_MS - 5_000,
          );
        }
      } catch {
        notReached(LABELS.refusalSecond);
      }
    }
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
    writeAttempt(wfCotal, { version: "99.0.0", failures: 0, result: "due", next: 0 });
    const waitReason = workflowUpdateWait("alpha", "run-1");
    try {
      const wf = await runDetachedTick(wfCotal, BIN, {
        prepare: async () => { throw new Error(waitReason); },
        waitForReport: false,
      });
      if (wf.attempt.next <= 0) {
        notReached(LABELS.workflowWait);
      } else {
        const delta = wf.attempt.next - wf.before;
        check(
          LABELS.workflowWait,
          isWorkflowUpdateWait(wf.attempt.result)
            && wf.attempt.failures === 0
            && delta >= 30_000
            && delta <= 90_000,
        );
      }
    } catch {
      notReached(LABELS.workflowWait);
    }
  }

  // Cell 4: control — ordinary non-deferred failure counts 1 then 2 and backs off 1 hour then 1 day.
  {
    const failDir = join(scratch, "ordinary-fail");
    const failHome = join(failDir, "home");
    const failCotal = join(failHome, ".cotal");
    const failXdg = join(failDir, "xdg");
    const failEntry = join(failDir, "failing-updater.cjs");
    mkPrivate(failDir, failHome, failCotal, failXdg);
    process.env.HOME = failHome;
    process.env.XDG_CONFIG_HOME = failXdg;
    writeFileSync(failEntry, 'console.error("ordinary failure"); process.exit(3);\n', { mode: 0o600 });
    seedCheck(failCotal, "99.0.0");
    writeAttempt(failCotal, { version: "99.0.0", failures: 0, result: "due", next: 0 });
    try {
      const first = await runDetachedTick(failCotal, failEntry);
      if (first.reported < 1) {
        notReached(LABELS.ordinaryFailure);
      } else {
        writeAttempt(failCotal, { ...first.attempt, next: 0 });
        const second = await runDetachedTick(failCotal, failEntry);
        if (second.reported < 1) {
          notReached(LABELS.ordinaryFailure);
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

emitSentinel({ passed, failed });
process.exit(failed ? 1 : 0);
