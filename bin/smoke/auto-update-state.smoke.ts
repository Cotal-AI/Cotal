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
 assert.deepEqual(updater.status().installResult, { kind: "stopped", version: "2.0.0" });
 writeFileSync(path, JSON.stringify({ version: "2.0.0", failures: 1, result: "Windows automatic update refused: updater exited with 1; retrying automatically", next: Date.now() + 3600_000 }));
 assert.deepEqual(updater.status().installResult, { kind: "retry", version: "2.0.0" });
 writeFileSync(path, JSON.stringify({ version: "1.0.0", failures: 2, result: "version 1.0.0 failed twice; waiting for a newer version or manual update", next: Date.now() + 3600_000 }));
 assert.equal(updater.status().installResult, undefined, "a version that runs by now is not one that couldn't be installed");
 const { recordUpdateCompletion, writeUpdateRecovery, clearUpdateRecovery, UPDATE_HANDOFF_INTERRUPTED } = await import("@cotal-ai/workspace");
 if (process.platform === "win32") {
  const nonce = "a".repeat(32);
  writeFileSync(path, JSON.stringify({ version: "2.0.0", failures: 1, result: UPDATE_HANDOFF_INTERRUPTED, next: Date.now() + 3600_000 }));
  writeFileSync(join(home, "update-windows-paused.json"), JSON.stringify({ v: 1, nonce, bootId: 1 }), { mode: 0o600 });
  const paused = updater.status();
  assert.deepEqual(paused.windowsPause, { version: "2.0.0" });
  assert.equal(paused.automatic, false);
  assert.equal(paused.nextAttempt, undefined);
  writeFileSync(join(home, "update-windows-clear.json"), JSON.stringify({ v: 1, nonce }), { mode: 0o600 });
  const cleared = updater.status();
  assert.equal(cleared.windowsPause, undefined);
  assert.doesNotMatch(cleared.lastResult, /was interrupted/);
  rmSync(join(home, "update-windows-paused.json"));
  rmSync(join(home, "update-windows-clear.json"));
 }
 const fallback = { version: "2.0.0", to: "1.0.0", reason: "3 starts in a row ended with an error before the daemon answered", at: "2026-12-05T04:00:00.000Z" };
 const sentence = "Cotal 2.0.0 did not start, so Cotal went back to 1.0.0. It will not install 2.0.0 again by itself; a newer version will be taken when there is one.";
 writeFileSync(path, JSON.stringify({ version: "2.0.0", failures: 2, result: sentence, next: Date.now() + 86_400_000, fallback }));
 {
  const { writeFileSync: write } = await import("node:fs");
  write(join(home, "update-check.json"), JSON.stringify({ v: 1, latest: "2.0.0", checkedAt: Date.now(), attemptedAt: Date.now(), firstSeenAt: Date.now() - 7_200_000 }));
 }
 assert.equal(updater.status().lastResult, sentence, "the cap text does not replace the fallback sentence while the failed release is the newest");
 assert.deepEqual(updater.status().fallback, fallback);
 if (process.platform === "win32") {
  const activation = join(home, "update-windows-activation.json");
  writeFileSync(activation, JSON.stringify({ v: 1, nonce: "b".repeat(32), source: "1.0.0", target: "2.0.0", activation: "failed", observedAt: Date.now() }), { mode: 0o600 });
  assert.equal(updater.status().lastResult, sentence, "what the Windows updater saved about the start of that release does not replace it either");
  rmSync(activation);
 }
 writeFileSync(path, JSON.stringify({ version: "2.0.0", failures: 2, result: "failed twice", next: Date.now() + 3600_000 }));
 assert.equal(updater.status().fallback, undefined, "an old record without the field shows what it showed before");
 recordUpdateCompletion("2.0.0", "updated to 2.0.0", true);
 assert.equal(updater.status().failures, 0);
 assert.ok(updater.status().lastResult.startsWith("updated to 2.0.0"));
 const timing = { startedAt: 1, totalMs: 2, exitCode: 0, stepsMs: { latest: 2 } };
 writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), lastAttemptTiming: timing }));
 recordUpdateCompletion("2.0.0", "updated to 2.0.0", true);
 assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).lastAttemptTiming, timing, "a result record keeps the last timing");
 const { withUpdateTiming, withChildUpdateParts, updateStep, startUpdatePart, timeUpdatePart, updateSnapshotEntries, UPDATE_STEPS, UPDATE_PARTS } = await import("@cotal-ai/workspace");
 await assert.rejects(withUpdateTiming(async () => { updateStep("install"); throw new Error("boom"); }), /boom/);
 const failed = JSON.parse(readFileSync(path, "utf8"));
 assert.equal(failed.lastAttemptTiming.exitCode, 1, "a failed update records its timing");
 assert.deepEqual(Object.keys(failed.lastAttemptTiming.stepsMs), [...UPDATE_STEPS]);
 assert.equal(failed.result, "updated to 2.0.0", "timing leaves the attempt record's own fields alone");
 // Parts: named pieces of the archives and reconcile steps. Additive: the step names and the existing fields are unchanged.
 const partNames = ["archives-view", "archives-cache", "reconcile-seed", "reconcile-verify", "reconcile-refresh", "reconcile-replay"];
 assert.deepEqual([...UPDATE_PARTS], partNames, "the part list is the six names");
 const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
 // A part's charge covers all the time inside it, so the floor for a charge is what the suite measured inside the timed work, not the wait it asked
 // for: a timer can fire a millisecond early, and a loaded machine can fire it late. Rounding keeps that order.
 const inner = async (ms: number): Promise<number> => { const from = performance.now(); await wait(ms); return performance.now() - from; };
 assert.doesNotThrow(() => { startUpdatePart("reconcile-seed")(); updateSnapshotEntries(3); }, "a part outside a timed update does nothing");
 // The suite times the first end itself, so the bound on a single charge is what this run measured, whatever the machine's load.
 let verifyMs = 0, seedInnerMs = 0, verifyInnerMs = 0, cacheInnerMs = 0;
 await withUpdateTiming(async () => {
  updateStep("reconcile");
  await timeUpdatePart("reconcile-seed", async () => { seedInnerMs = await inner(30); });
  const verifyFrom = performance.now(); const end = startUpdatePart("reconcile-verify"); verifyInnerMs = await inner(20); end(); verifyMs = performance.now() - verifyFrom; await wait(100); end();
  await assert.rejects(timeUpdatePart("archives-cache", async () => { cacheInnerMs = await inner(10); throw new Error("part failed"); }), /part failed/);
  updateSnapshotEntries(7); updateSnapshotEntries(5);
 });
 const parted = JSON.parse(readFileSync(path, "utf8")).lastAttemptTiming;
 assert.deepEqual(Object.keys(parted.partsMs), partNames, "every part name is present, in order");
 assert.ok(parted.partsMs["reconcile-seed"] >= Math.round(seedInnerMs) && parted.partsMs["reconcile-verify"] >= Math.round(verifyInnerMs) && parted.partsMs["archives-cache"] >= Math.round(cacheInnerMs), "a timed part is charged, also when it throws");
 assert.equal(parted.partsMs["archives-view"], 0, "a part this update did not reach is 0");
 assert.ok(parted.partsMs["reconcile-verify"] <= Math.round(verifyMs) + 1, "ending a part twice charges it once");
 assert.equal(parted.snapshotEntries, 12, "snapshot entries add up");
 assert.deepEqual(Object.keys(parted).filter(key => !["partsMs", "snapshotEntries"].includes(key)).sort(), ["exitCode", "startedAt", "stepsMs", "totalMs"], "the existing fields are unchanged");
 assert.deepEqual(Object.keys(parted.stepsMs), [...UPDATE_STEPS], "the step names are unchanged");
 await withUpdateTiming(async () => { updateStep("latest"); });
 assert.equal("snapshotEntries" in JSON.parse(readFileSync(path, "utf8")).lastAttemptTiming, false, "an update that took no snapshot records no entry count");
 // The reconcile of a global update runs in a child process that leaves its parts for its parent to add. A child has no timed update
 // of its own, so it is called here outside one; inside a timed update the same call only charges that update.
 let childSeedMs = 0, childRefreshMs = 0;
 await withChildUpdateParts(async () => { await timeUpdatePart("reconcile-seed", async () => { childSeedMs = await inner(40); }); await timeUpdatePart("reconcile-refresh", async () => { childRefreshMs = await inner(20); }); });
 const left = JSON.parse(readFileSync(path, "utf8")).lastAttemptTiming;
 assert.ok(left.partsHandoff && left.partsHandoff.partsMs["reconcile-seed"] >= Math.round(childSeedMs) && left.partsHandoff.partsMs["reconcile-refresh"] >= Math.round(childRefreshMs), "the child leaves its parts in the attempt record");
 assert.deepEqual(Object.keys(left.stepsMs), [...UPDATE_STEPS], "the child leaves the parent's record fields as they were");
 let ownSeedMs = 0;
 await withUpdateTiming(async () => {
  updateStep("reconcile");
  await timeUpdatePart("reconcile-seed", async () => { ownSeedMs = await inner(10); });
  // The child ran after this update began.
  const record = JSON.parse(readFileSync(path, "utf8"));
  record.lastAttemptTiming.partsHandoff = { at: Date.now() + 1, partsMs: { "reconcile-seed": 40, "reconcile-refresh": 20 } };
  writeFileSync(path, JSON.stringify(record));
 });
 const merged = JSON.parse(readFileSync(path, "utf8")).lastAttemptTiming;
 assert.ok(merged.partsMs["reconcile-seed"] >= Math.round(ownSeedMs) + 40 && merged.partsMs["reconcile-refresh"] === 20, "the parent adds the child's parts to its own");
 assert.equal("partsHandoff" in merged, false, "the hand-off is not kept in the final record");
 writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), lastAttemptTiming: { ...merged, partsHandoff: { at: 1, partsMs: { "reconcile-seed": 99999 } } } }));
 await withUpdateTiming(async () => { updateStep("reconcile"); await timeUpdatePart("reconcile-seed", () => wait(5)); });
 assert.ok(JSON.parse(readFileSync(path, "utf8")).lastAttemptTiming.partsMs["reconcile-seed"] < 1000, "a hand-off from an earlier update is ignored");
 await withUpdateTiming(async () => { updateStep("reconcile"); await withChildUpdateParts(async () => { await timeUpdatePart("reconcile-seed", () => wait(5)); }); });
 assert.equal("partsHandoff" in JSON.parse(readFileSync(path, "utf8")).lastAttemptTiming, false, "a call inside a timed update leaves no hand-off");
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
  const { writeUpdateChoices } = await import("@cotal-ai/workspace");
  writeUpdateChoices({ auto: false });
  assert.equal(updater.status().automatic, false, "macOS off switch disables scheduling");
  writeUpdateChoices({ auto: true });
  process.env.COTAL_NO_UPDATE_CHECK = "1";
  assert.equal(updater.status().automatic, false, "macOS environment opt-out disables scheduling");
  delete process.env.COTAL_NO_UPDATE_CHECK;
  writeFileSync(path, JSON.stringify({ version: "2.0.0", failures: 1, result: "failed once", next: Date.now() + 3600_000 }));
  assert.equal(typeof updater.status().nextAttempt, "string", "automatic updates on: the status names the next attempt");
  const recovery = join(home, "update-recovery.json");
  writeFileSync(recovery, "{", { mode: 0o600 });
  const damaged = updater.status();
  assert.deepEqual([damaged.automatic, damaged.nextAttempt, damaged.windowsPause], [false, undefined, undefined], "a damaged recovery record is not a Windows pause and names no next attempt");
  rmSync(recovery);
  writeUpdateChoices({ auto: false });
  assert.equal(updater.status().nextAttempt, undefined, "automatic updates off: the status names no next attempt");
  writeUpdateChoices({ auto: true });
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
 // The service looks for an agent app's old copy a minute after its start and then once a day.
 {
  const { owedRefresh } = await import("../daemon/owed-refresh.js");
  const clock = Date.now, minute = 60_000, day = 24 * 60 * minute, said: string[] = [];
  let now = clock(), may: boolean | "pending" = "pending", runs = 0, answer: () => Promise<string[] | undefined> = async () => undefined, given: AbortSignal | undefined;
  Date.now = () => now;
  try {
   const owed = owedRefresh({ version: "1.0.0", eligible: () => may, report: line => { said.push(line); } }, async (_version, signal) => { runs++; given = signal; return answer(); });
   const look = async (later = 0) => { now += later; owed.look(); await new Promise(done => setImmediate(done)); return runs; };
   may = true;
   assert.equal(await look(minute - 1), 0, "nothing in the first minute");
   may = "pending";
   assert.equal(await look(1), 0, "nothing while the service's ownership is not confirmed");
   may = true;
   assert.equal(await look(), 1, "then it looks");
   assert.equal(await look(5 * minute - 1), 1);
   answer = async () => ["Refresh the Claude Code plugin: current"];
   assert.equal(await look(1), 2, "connectors that were not set up yet: again after five minutes");
   assert.deepEqual(said.splice(0), ["daemon: Refresh the Claude Code plugin: current"], "what was refreshed is logged");
   assert.equal(await look(day - 1), 2, "after an answer not before the next day");
   answer = async () => { throw new Error("it could not run"); };
   assert.equal(await look(1), 3);
   assert.deepEqual(said.splice(0), ["daemon: it could not run"]);
   assert.equal(await look(day - 1), 3, "a failure waits a day as well");
   answer = () => new Promise((_done, refuse) => given!.addEventListener("abort", () => refuse(new Error("stopped"))));
   assert.equal(await look(1), 4);
   assert.equal(await look(2 * day), 4, "one look at a time");
   owed.close();
   await new Promise(done => setImmediate(done));
   assert.equal(given!.aborted, true, "closing ends a look that is under way");
   assert.deepEqual(said, [], "and logs nothing about it");
  } finally { Date.now = clock; }
 }
 emitSentinel({ passed: counted.cells(), failed: 0 });
} finally { await updater.close(); rmSync(home, { recursive: true, force: true }); }
