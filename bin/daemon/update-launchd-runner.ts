/** launchd owns this one-shot process until the existing updater has exited. */
import { closeSync, ftruncateSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openPrivateAppend, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir, readUpdateSettings, UPDATE_HOUR_MS } from "@cotal-ai/workspace";
import { admitLaunchUpdate, launchUpdateFailureCount, launchUpdateResultPath, readLaunchUpdateResult } from "./update-launchd.js";
import { runUpdaterWithLimit } from "./update-launchd-child.js";
import { UPDATE_HANDOFF_LIMIT_MS, UPDATE_HANDOFF_TIMEOUT } from "./update-handoff-limit.js";
import { handoffAttemptResult } from "./update-handoff-attempt.js";

const admitted = admitLaunchUpdate(process.argv[2] ?? "");
// A receipt from before limits existed carries none; the runner still holds its updater to the hand-off limit.
// With a deadline, the updater gets only what that deadline leaves after the stop's own grace, so a
// forced stop lands by the deadline, never more than the limit; none left means nothing is launched.
// It is measured when the updater is about to start, after every step before it.
const UPDATER_STOP_GRACE_MS = 5000;
const limitLeft = () => admitted.deadline === undefined ? admitted.limitMs ?? UPDATE_HANDOFF_LIMIT_MS
  : Math.min(admitted.limitMs ?? UPDATE_HANDOFF_LIMIT_MS, Math.floor(admitted.deadline - Date.now() - UPDATER_STOP_GRACE_MS));
const attemptPath = join(homeCotalDir(), "update-attempt.json");
class HandoffTimeout extends Error {}
// An updater whose termination could not be confirmed may still run in this job; that is never completion.
let uncertain = false;
// Complete only on a clean exit, an updater that counted its own failed attempt or recorded a hold, a finished refusal or timeout write, or the
// disabled-setting write. Every other end, an exception that leaves a block included, stays false, and cleanLaunchUpdate counts it.
let done = false;
try {
  if (!readUpdateSettings().auto || process.env.COTAL_NO_UPDATE_CHECK === "1") {
    const attempt = JSON.parse(readFileSync(attemptPath, "utf8"));
    writeSecretFileAtomic(attemptPath, `${JSON.stringify({ ...attempt, checkRefusal: undefined, result: "automatic updates disabled before launchd handoff", next: Date.now() + UPDATE_HOUR_MS })}\n`);
    done = true;
  } else {
    const log = openPrivateAppend(join(homeCotalDir(), "update-attempt.log"));
    let exit: Awaited<ReturnType<typeof runUpdaterWithLimit>>;
    try {
      ftruncateSync(log, 0);
      const limitMs = limitLeft();
      // No time left before the deadline once everything before the launch is done: counted as timed out.
      if (limitMs <= 0) throw new HandoffTimeout();
      exit = await runUpdaterWithLimit(process.execPath, [process.argv[3] ?? fileURLToPath(new URL("../cotal.js", import.meta.url)), "update", "--self"], {
        env: { ...process.env, COTAL_AUTO_UPDATE: "1", COTAL_NO_UPDATE_CHECK: "1" }, stdio: ["ignore", log, log],
      }, limitMs).catch((error: unknown) => { uncertain = true; throw error; });
    } finally { closeSync(log); }
    if (exit.timedOut) throw new HandoffTimeout();
    if (exit.code === 0) done = true;
    else {
      process.exitCode = 1;
      const attempt = JSON.parse(readFileSync(attemptPath, "utf8"));
      const wellFormed = Number.isSafeInteger(attempt.failures) && attempt.failures >= 0 && typeof attempt.result === "string" && Number.isFinite(attempt.next);
      if (wellFormed && (attempt.failures > admitted.failures || attempt.next === Number.MAX_SAFE_INTEGER)) done = true;
      else if (wellFormed) {
        const result = `launchd automatic update refused: updater exited with ${exit.code ?? "a signal"}; inspect update-attempt.log. Run \`cotal update --self\``;
        // A stop that did not count itself is not counted here either: it waits an hour.
        writeSecretFileAtomic(attemptPath, `${JSON.stringify({ ...handoffAttemptResult(attempt, result, exit.code !== null), next: Date.now() + UPDATE_HOUR_MS })}\n`);
        done = true;
      }
    }
  }
} catch (error) {
  // A timeout is a counted failure; the receipt's prior count keeps a repeated cleanup from counting it twice.
  // Any other failure leaves the record as the updater wrote it, and cleanup counts it.
  process.exitCode = 1;
  if (error instanceof HandoffTimeout) {
    const attempt = JSON.parse(readFileSync(attemptPath, "utf8"));
    writeSecretFileAtomic(attemptPath, `${JSON.stringify({ ...attempt, checkRefusal: undefined, failures: launchUpdateFailureCount(attempt.failures, admitted.failures), result: UPDATE_HANDOFF_TIMEOUT, next: Date.now() + UPDATE_HOUR_MS })}\n`);
    // Only a finished write makes the timeout complete. If the read, the count or the write throws, done stays false and cleanup counts it.
    done = true;
  }
} finally {
  const result = readLaunchUpdateResult();
  if (!result || result.pid !== process.pid) throw new Error("automatic update runner lost its result receipt");
  // With termination uncertain the result stays done:false, so cleanup counts a failure, never a completion.
  if (!uncertain) writeSecretFileAtomic(launchUpdateResultPath(), `${JSON.stringify({ ...result, done })}\n`);
}
