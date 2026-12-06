import "../../implementations/cli/smoke/update-isolation.js";
import strictAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { automaticUpdates } from "../daemon/auto-update.js";
const home = mkdtempSync(join(tmpdir(), "autoupd-state-"));
process.env.COTAL_HOME = home;
const path = join(home, "update-attempt.json");
writeFileSync(path, JSON.stringify({ version: "2.0.0", failures: 2, result: "failed twice", next: Date.now() + 3600_000 }));
let eligible = true;
const updater = automaticUpdates({ version: "1.0.0", eligible: () => eligible, prepare: async () => {}, abort: async () => {}, report: () => {} });
try {
 assert.equal(updater.status().failures, 2);
 const { recordUpdateCompletion, writeUpdateRecovery, clearUpdateRecovery } = await import("@cotal-ai/workspace");
 const fallback = { version: "2.0.0", to: "1.0.0", reason: "3 starts in a row ended with an error before the daemon answered", at: "2026-12-05T04:00:00.000Z" };
 const sentence = "Cotal 2.0.0 did not start, so Cotal went back to 1.0.0. It will not install 2.0.0 again by itself; a newer version will be taken when there is one.";
 writeFileSync(path, JSON.stringify({ version: "2.0.0", failures: 2, result: sentence, next: Date.now() + 86_400_000, fallback }));
 {
  const { writeFileSync: write } = await import("node:fs");
  write(join(home, "update-check.json"), JSON.stringify({ v: 1, latest: "2.0.0", checkedAt: Date.now(), attemptedAt: Date.now(), firstSeenAt: Date.now() - 7_200_000 }));
 }
 assert.equal(updater.status().lastResult, sentence, "the cap text does not replace the fallback sentence while the failed release is the newest");
 assert.deepEqual(updater.status().fallback, fallback);
 writeFileSync(path, JSON.stringify({ version: "2.0.0", failures: 2, result: "failed twice", next: Date.now() + 3600_000 }));
 assert.equal(updater.status().fallback, undefined, "an old record without the field shows what it showed before");
 recordUpdateCompletion("2.0.0", "updated to 2.0.0", true);
 assert.equal(updater.status().failures, 0);
 assert.ok(updater.status().lastResult.startsWith("updated to 2.0.0"));
 const timing = { startedAt: 1, totalMs: 2, exitCode: 0, stepsMs: { latest: 2 } };
 writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), lastAttemptTiming: timing }));
 recordUpdateCompletion("2.0.0", "updated to 2.0.0", true);
 assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).lastAttemptTiming, timing, "a result record keeps the last timing");
 const { withUpdateTiming, updateStep, UPDATE_STEPS } = await import("@cotal-ai/workspace");
 await assert.rejects(withUpdateTiming(async () => { updateStep("install"); throw new Error("boom"); }), /boom/);
 const failed = JSON.parse(readFileSync(path, "utf8"));
 assert.equal(failed.lastAttemptTiming.exitCode, 1, "a failed update records its timing");
 assert.deepEqual(Object.keys(failed.lastAttemptTiming.stepsMs), [...UPDATE_STEPS]);
 assert.equal(failed.result, "updated to 2.0.0", "timing leaves the attempt record's own fields alone");
 writeFileSync(path, "{");
 await withUpdateTiming(async () => { updateStep("latest"); });
 assert.equal(readFileSync(path, "utf8"), "{", "an unreadable attempt record is left as it is and the update still returns");
 writeFileSync(path, JSON.stringify(failed));
 writeUpdateRecovery({ previous: "1.0.0", target: "2.0.0", installed: "2.0.0", phase: "paused", reason: "repair failed" });
 assert.equal(updater.status().automatic, false);
 assert.match(updater.status().lastResult, /installed 2.0.0.*repair failed/);
 clearUpdateRecovery();
 if (process.platform === "linux" && process.env.COTAL_NO_UPDATE_CHECK !== "1") {
   eligible = false;
   assert.equal(updater.status().automatic, false);
   assert.match(updater.status().lastResult, /Automatic updates require (?:the installed background service|a running systemd user manager).*`cotal update --self`/);
   const savedPath = process.env.PATH;
   try {
     process.env.PATH = home;
     assert.equal(updater.status().lastResult, "Automatic updates require a running systemd user manager. Run `cotal update --self` manually.");
   } finally { if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath; }
   eligible = true;
 }
 assert.equal(updater.status().automatic, ["linux", "darwin", "win32"].includes(process.platform) && process.env.COTAL_NO_UPDATE_CHECK !== "1");
 const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
 try {
  Object.defineProperty(process, "platform", { value: "darwin" });
  assert.equal(updater.status().automatic, process.env.COTAL_NO_UPDATE_CHECK !== "1", "macOS must schedule automatic installation");
  const { setUpdateSetting } = await import("@cotal-ai/workspace");
  setUpdateSetting("auto", false);
  assert.equal(updater.status().automatic, false, "macOS off switch disables scheduling");
  setUpdateSetting("auto", true);
  process.env.COTAL_NO_UPDATE_CHECK = "1";
  assert.equal(updater.status().automatic, false, "macOS environment opt-out disables scheduling");
  delete process.env.COTAL_NO_UPDATE_CHECK;
  const { renderUpdateLaunchAgent, startLaunchUpdate, readLaunchUpdateResult, cleanLaunchUpdate, launchUpdatePid, launchUpdateDisposition, launchUpdateFailureCount } = await import("../daemon/update-launchd.js");
  assert.equal(readLaunchUpdateResult(), undefined);
  writeFileSync(join(home, "update-launchd-result.json"), JSON.stringify({ pid: -1, start: "bad", done: true }), { mode: 0o600 });
  assert.throws(readLaunchUpdateResult, /result is invalid/);
  rmSync(join(home, "update-launchd-result.json"));
  writeFileSync(join(home, "update-launchd.json"), JSON.stringify({ label: "ai.cotal.daemon", source: "/foreign", sha256: "x", argv: [] }), { mode: 0o600 });
  assert.throws(cleanLaunchUpdate, /receipt is invalid/);
  rmSync(join(home, "update-launchd.json"));
  const plist = renderUpdateLaunchAgent("ai.cotal.update.test", ["/node", "/entry with & space", "label"], { PATH: "/bin", HOME: "/private/home", COTAL_TOKEN: "never-copy" });
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>/);
  assert.match(plist, /<key>KeepAlive<\/key><false\/>/);
  assert.match(plist, /<string>\/entry with &amp; space<\/string>/);
  assert.doesNotMatch(plist, /AbandonProcessGroup|never-copy|COTAL_TOKEN|StartInterval|StartCalendarInterval/);
  assert.throws(() => renderUpdateLaunchAgent("bad\nlabel", ["/node"], {}));
  Object.defineProperty(process, "platform", platform);
  assert.equal(launchUpdatePid("PID\tStatus\tLabel\n123\t0\tai.cotal.update.test\n", "ai.cotal.update.test"), 123);
  assert.equal(launchUpdatePid("PID\tStatus\tLabel\n-\t-9\tai.cotal.update.test\n", "ai.cotal.update.test"), 0);
  assert.equal(launchUpdatePid("PID\tStatus\tLabel\n", "ai.cotal.update.test"), undefined);
  assert.throws(() => launchUpdatePid("unknown format", "ai.cotal.update.test"));
  assert.equal(launchUpdateDisposition(123, false, false), "pending");
  assert.equal(launchUpdateDisposition(undefined, true, false), "pending");
  assert.equal(launchUpdateDisposition(0, false, false), "failed");
  assert.equal(launchUpdateDisposition(undefined, false, false), "failed");
  assert.equal(launchUpdateDisposition(undefined, false, true), "completed");
  assert.equal(launchUpdateFailureCount(0, 0), 1);
  assert.equal(launchUpdateFailureCount(1, 0), 1, "recovery re-observation does not double count");
  assert.equal(launchUpdateFailureCount(1, 1), 2);
  assert.equal(launchUpdateFailureCount(2, 1), 2, "replacement already counted the attempt");
  assert.throws(() => launchUpdateFailureCount(-1, 0));
  if (process.platform !== "darwin") assert.throws(() => startLaunchUpdate(0), /requires macOS/);
  Object.defineProperty(process, "platform", { value: "win32" });
  assert.equal(updater.status().automatic, true, "Windows schedules through its one-shot owned task");
  for (const value of ["freebsd"]) {
   Object.defineProperty(process, "platform", { value });
   assert.equal(updater.status().automatic, false, `${value} must not install automatically`);
   assert.match(updater.status().lastResult, /Automatic installation is unavailable on freebsd in this release\. Run `cotal update --self` here/);
  }
 } finally { Object.defineProperty(process, "platform", platform); }
 emitSentinel({ passed: counted.cells(), failed: 0 });
} finally { await updater.close(); rmSync(home, { recursive: true, force: true }); }
