/** launchd owns this one-shot process until the existing updater has exited. */
import { closeSync, ftruncateSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openPrivateAppend, writeSecretFileAtomic } from "@cotal-ai/core";
import { homeCotalDir, readUpdateSettings, UPDATE_HOUR_MS } from "@cotal-ai/workspace";
import { admitLaunchUpdate, launchUpdateFailureCount, launchUpdateResultPath, readLaunchUpdateResult } from "./update-launchd.js";
import { runUpdaterWithLimit } from "./update-launchd-child.js";
import { UPDATE_HANDOFF_LIMIT_MS, UPDATE_HANDOFF_TIMEOUT } from "./update-handoff-limit.js";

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
try {
  if (!readUpdateSettings().auto || process.env.COTAL_NO_UPDATE_CHECK === "1") {
    const attempt = JSON.parse(readFileSync(attemptPath, "utf8"));
    writeSecretFileAtomic(attemptPath, `${JSON.stringify({ ...attempt, result: "automatic updates disabled before launchd handoff", next: Date.now() + UPDATE_HOUR_MS })}\n`);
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
    if (exit.code !== 0) throw new Error(`updater exited with ${exit.code ?? "a signal"}; inspect update-attempt.log`);
  }
} catch (error) {
  const attempt = JSON.parse(readFileSync(attemptPath, "utf8"));
  const timedOut = error instanceof HandoffTimeout;
  const result = timedOut ? UPDATE_HANDOFF_TIMEOUT
    : `launchd automatic update refused: ${error instanceof Error ? error.message : String(error)}. Run \`cotal update --self\``;
  // A timeout is a counted failure; the receipt's prior count keeps a repeated cleanup from counting it twice.
  const failures = timedOut ? { failures: launchUpdateFailureCount(attempt.failures, admitted.failures) } : {};
  writeSecretFileAtomic(attemptPath, `${JSON.stringify({ ...attempt, ...failures, result, next: Date.now() + UPDATE_HOUR_MS })}\n`);
  process.exitCode = 1;
} finally {
  const result = readLaunchUpdateResult();
  if (!result || result.pid !== process.pid) throw new Error("automatic update runner lost its result receipt");
  // With termination uncertain the result stays done:false, so cleanup counts a failure, never a completion.
  if (!uncertain) writeSecretFileAtomic(launchUpdateResultPath(), `${JSON.stringify({ ...result, done: true })}\n`);
}
