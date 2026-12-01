import "../../implementations/cli/smoke/update-isolation.js";
import strictAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "./sentinel.mjs";
const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { automaticUpdates } from "../daemon/auto-update.js";
const home = mkdtempSync(join(tmpdir(), "autoupd-state-"));
process.env.COTAL_HOME = home;
const path = join(home, "update-attempt.json");
writeFileSync(path, JSON.stringify({ version: "2.0.0", failures: 2, result: "failed twice", next: Date.now() + 3600_000 }));
const updater = automaticUpdates({ version: "1.0.0", eligible: () => true, prepare: async () => {}, abort: async () => {}, report: () => {} });
try {
 assert.equal(updater.status().failures, 2);
 const { recordUpdateCompletion, writeUpdateRecovery, clearUpdateRecovery } = await import("@cotal-ai/workspace");
 recordUpdateCompletion("2.0.0", "updated to 2.0.0", true);
 assert.equal(updater.status().failures, 0);
 assert.ok(updater.status().lastResult.startsWith("updated to 2.0.0"));
 writeUpdateRecovery({ previous: "1.0.0", target: "2.0.0", installed: "2.0.0", phase: "paused", reason: "repair failed" });
 assert.equal(updater.status().automatic, false);
 assert.match(updater.status().lastResult, /installed 2.0.0.*repair failed/);
 clearUpdateRecovery();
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
} finally { await updater.close(); rmSync(home, { recursive: true, force: true }); }
if (process.platform !== "win32" && process.getuid?.() !== 0) {
 process.env.npm_config_registry = "http://127.0.0.1:1";
 const fresh = (label: string) => {
  const home = mkdtempSync(join(tmpdir(), `autoupd-${label}-`));
  process.env.COTAL_HOME = home;
  chmodSync(home, 0o500);
  const reports: string[] = [];
  const updater = automaticUpdates({ version: "1.0.0", eligible: () => false, prepare: async () => {}, abort: async () => {}, report: line => reports.push(line) });
  assert.match(reports.join("\n"), /automatic updates paused/, `${label}: the first attempt write failed`);
  return { home, updater, attempt: join(home, "update-attempt.json") };
 };
 const tick = () => new Promise(resolve => setTimeout(resolve, 31_000));
 const blocked = fresh("blocked");
 const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
 try {
  // A read-only home also blocks the registry lock, so native custody is the observation this cell can see.
  Object.defineProperty(process, "platform", { value: "darwin" });
  try { await tick(); } finally { Object.defineProperty(process, "platform", platform); }
  assert.match(blocked.updater.status().lastResult, /launchd automatic update custody unresolved/, "custody is still observed while the record cannot be saved");
  assert.equal(existsSync(blocked.attempt), false);
  chmodSync(blocked.home, 0o700);
  await tick();
  assert.equal(existsSync(blocked.attempt), true, "the scheduler saves its attempt record once the home accepts writes");
  assert.ok(blocked.updater.status().nextAttempt, "a failed first attempt write does not pause automatic updates until a restart");
 } finally { await blocked.updater.close(); chmodSync(blocked.home, 0o700); rmSync(blocked.home, { recursive: true, force: true }); }
 const raced = fresh("raced");
 try {
  chmodSync(raced.home, 0o700);
  const published = `${JSON.stringify({ version: "2.0.0", failures: 1, result: "published by another writer", next: Date.now() + 3600_000 })}\n`;
  writeFileSync(raced.attempt, published);
  await tick();
  assert.equal(readFileSync(raced.attempt, "utf8"), published, "a record another writer published is never replaced");
 } finally { await raced.updater.close(); rmSync(raced.home, { recursive: true, force: true }); }
}
emitSentinel({ passed: counted.cells(), failed: 0 });
