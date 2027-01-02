/** The scheduled helper owns its job until native accounting proves it empty. */
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { UPDATE_HANDOFF_TIMEOUT, WINDOWS_HELPER_DRAIN_MS, windowsHelperEnd, windowsHelperLeft } from "./update-handoff-limit.js";
import { handoffAttemptResult, windowsUpdaterExitResult } from "./update-handoff-attempt.js";

const home = process.argv[3];
if (process.platform !== "win32" || !home || !isAbsolute(home)) throw new Error("Windows automatic helper needs its exact recorded home");
process.env.COTAL_HOME = home;
const { admitWindowsUpdate, windowsAutomaticPrefix, windowsInstalledEntry } = await import("./update-windows.js");
const { win32ProcessBinding, windowsCommandLine, windowsEnvironmentBlock, readUpdateSettings, UPDATE_HOUR_MS } = await import("@cotal-ai/workspace");
const { writeSecretFile, writeSecretFileAtomic } = await import("@cotal-ai/core");
const { captureWindowsAutomaticActivation } = await import("./update-windows-activation.js");
const custody = admitWindowsUpdate(process.argv[2] ?? "");
Object.assign(process.env, custody.receipt.env);
const native = win32ProcessBinding();
const attemptPath = join(home, "update-attempt.json");
let launched = false, done = false, drained = false, drainAttempted = false;
// Admitted too late to cover the drain: nothing is launched, and the attempt counts as timed out.
class LateAdmission extends Error {}
// The updater did not exit by the helper's end: the attempt counts as timed out, as a late admission does.
class HelperTimeout extends Error {}
class UpdaterExit extends Error { constructor(readonly code: number) { super(`updater exited with ${code}; inspect update-attempt.log`); } }
const failed = (error: unknown) => {
  const attempt = JSON.parse(readFileSync(attemptPath, "utf8"));
  const result = error instanceof HelperTimeout || error instanceof LateAdmission ? UPDATE_HANDOFF_TIMEOUT
    : `Windows automatic update refused: ${error instanceof Error ? error.message : String(error)}; retrying automatically`;
  const outcome = error instanceof UpdaterExit ? windowsUpdaterExitResult(attempt, error.code) : handoffAttemptResult(attempt, result, false);
  writeSecretFileAtomic(attemptPath, `${JSON.stringify({ ...outcome, failures: Math.max(attempt.failures ?? 0, custody.receipt.failures + 1), next: Date.now() + UPDATE_HOUR_MS })}\n`);
  process.exitCode = 1;
};
try {
  const cliEntry = windowsInstalledEntry(fileURLToPath(new URL("../cotal.js", import.meta.url)));
  const prefix = windowsAutomaticPrefix(cliEntry);
  if (custody.receipt.env.npm_config_prefix !== prefix) throw new Error("Windows automatic update destination differs from its owned installation");
  process.argv[1] = cliEntry;
  for (const key of Object.keys(process.env)) if (key.toLowerCase() === "npm_config_prefix") delete process.env[key];
  process.env.npm_config_prefix = prefix;
  if (!readUpdateSettings().auto || process.env.COTAL_NO_UPDATE_CHECK === "1") {
    const attempt = JSON.parse(readFileSync(attemptPath, "utf8"));
    writeSecretFileAtomic(attemptPath, `${JSON.stringify({ ...attempt, checkRefusal: undefined, result: "automatic updates disabled before Windows handoff", next: Date.now() + UPDATE_HOUR_MS })}\n`);
    done = true; drained = true;
  } else {
    // One monotonic end, fixed now from what the receipt's own deadline leaves. The time left to it is
    // checked again just before the launch, and the wait after the launch runs to the same end.
    const end = windowsHelperEnd(custody.receipt.deadline);
    if (end === undefined) throw new LateAdmission();
    const activation = await captureWindowsAutomaticActivation(custody.receipt.nonce);
    const logPath = join(home, "update-attempt.log");
    writeSecretFile(logPath, "");
    const args = [cliEntry, "update", "--self"];
    if (windowsHelperLeft(end) === undefined) throw new LateAdmission();
    native.launch({ application: process.execPath, commandLine: windowsCommandLine(process.execPath, args), cwd: home,
      environment: windowsEnvironmentBlock({ ...process.env, COTAL_AUTO_UPDATE: "1", COTAL_NO_UPDATE_CHECK: "1" }), log: logPath });
    launched = true;
    let code = native.rootExit();
    while (code === undefined && performance.now() < end) { await delay(100); code = native.rootExit(); }
    // No member is trusted to outlive the updater. Drain also covers descendants born late.
    drainAttempted = true;
    if (native.drain(WINDOWS_HELPER_DRAIN_MS) !== "drained") throw new Error("Windows updater descendants did not drain by the custody deadline");
    drained = true;
    if (code === undefined) throw new HelperTimeout();
    if (code !== 0) throw new UpdaterExit(code);
    done = true;
    custody.complete(true);
    await activation.activate();
    // The update is over and recorded. Whatever goes wrong from here only leaves the start to the service's own timer.
    try { await activation.startNext(custody.receipt.deadline); }
    catch (error) { appendFileSync(logPath, `The background service was not started at once: ${error instanceof Error ? error.message : String(error)}\n`); }
  }
} catch (error) {
  if (!launched) drained = true;
  else if (!drainAttempted) {
    drainAttempted = true;
    try { drained = native.drain(WINDOWS_HELPER_DRAIN_MS) === "drained"; } catch { /* Completion stays unconfirmed and pauses on owner death. */ }
  }
  if (done) {
    process.stderr.write(`Windows automatic activation result could not be recorded: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  } else failed(error);
} finally {
  if (drained) custody.complete(done);
  custody.release();
}
