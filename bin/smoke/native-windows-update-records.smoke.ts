/**
 * Windows: a leftover pause, a damaged activation record, or a damaged update receipt must not hold the
 * background service or its update check for good.
 *
 * A real `cotal daemon serve` runs in a private Cotal home beside a valid attempt record whose next
 * check is ten minutes away. Each arm plants one record, waits out two update ticks, and reads
 * `cotal daemon status --json` twice. A tick that cannot settle a receipt rewrites the attempt a further
 * hour out, so the next attempt advances between the two reads. A pause makes status report no next
 * attempt at all.
 *
 *  - control: no record. Status reports a next attempt and it stays put, so the rig can tell the arms apart.
 *  - the pause file alone, with no receipt.
 *  - a damaged activation record. Compared with the control by the reason status gives, not by its text.
 *  - a damaged receipt planted under a running daemon.
 *  - a second start with that damaged receipt still on disk. The startup read of it is not guarded, so the
 *    condition is whether the service reaches ready.
 *
 * What a private foreground daemon can and cannot show. It is not a service the platform started, so it is
 * not eligible to install an update and status reports `automatic: false` in every arm, control included.
 * The tick settles the Windows records before it asks about eligibility, so the rewrite of the next attempt
 * is reachable and is graded; the startup read runs on any start. That status claims automatic updates are
 * on while a receipt blocks them is not reachable here and is not graded. The activation arm cannot show
 * that automatic updates are off for good, only that status reports the record unreadable.
 *
 * Graded on typed status fields and on whether the daemon reached ready, never on message text. Closed
 * labels only: hosted job logs are public, so nothing a child printed, no path and no error text is shown.
 * Nothing is installed: no scheduled task is created, and the daemon's endpoint is a named pipe.
 *
 * Run by the native-cell workflow with this file as its suite. It skips elsewhere. A cell that could not
 * reach its condition prints NOT REACHED, counts as neither a pass nor a failure, and exits 1.
 */
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { absent, closeCell, complete, label, observeArm, openCell, plant, reasonDiffers, seedAttempt, slides, startServe, stop, unplant, type Cell, type Observation, type Read } from "./_native-update-records.js";

if (process.platform !== "win32") skipSuite("Windows update records: Windows only");

const { check, passed, failed } = createSuite();
const notReached: string[] = [];

const NONCE = "a".repeat(32);
const DAMAGED_RECEIPT = `${JSON.stringify({ v: 1, nonce: "bad" })}\n`;

/** One arm, from the same starting home: plant `files` before the start and `whileRunning` once the daemon is ready, observe, print the closed label, and hand back a complete read or undefined. */
async function arm(cell: Cell, name: string, files: Record<string, string>, control?: Read, whileRunning?: Record<string, string>): Promise<Read | undefined> {
  seedAttempt(cell);
  for (const [file, text] of Object.entries(files)) plant(cell, file, text);
  let observed: Observation;
  try {
    observed = await observeArm(cell, [], whileRunning ? () => { for (const [file, text] of Object.entries(whileRunning)) plant(cell, file, text); } : undefined);
  } finally {
    unplant(cell, ...Object.keys(files), ...Object.keys(whileRunning ?? {}));
  }
  console.log(`  · ${label(name, observed, control)}`);
  if (!complete(observed)) { notReached.push(name); return undefined; }
  return observed;
}

const cell = openCell();
try {
  const control = await arm(cell, "control, no record", {});
  if (control) check("control: with no record status reports a next attempt and it stays where it was", !slides(control) && !absent(control));

  const pause = await arm(cell, "the pause file alone", { "update-windows-paused.json": `${JSON.stringify({ v: 1, nonce: NONCE, bootId: 1 })}\n` }, control);
  if (pause) check("a pause file with no receipt does not leave status without a next attempt", !absent(pause));

  const activation = await arm(cell, "a damaged activation record", { "update-windows-activation.json": "{bad\n" }, control);
  if (activation && control) check("a damaged activation record does not change the reason status gives for the update", !reasonDiffers(activation, control));

  const running = await arm(cell, "a damaged receipt under a running daemon", {}, control, { "update-windows.json": DAMAGED_RECEIPT });
  if (running) check("a damaged receipt does not make every tick push the next attempt further out", !slides(running));

  seedAttempt(cell);
  plant(cell, "update-windows.json", DAMAGED_RECEIPT);
  const restart = await startServe(cell, []);
  await stop(restart.child);
  unplant(cell, "update-windows.json");
  console.log(`  · a second start with the damaged receipt on disk: ready=${restart.state === "ready" ? "yes" : "no"}`);
  if (restart.state === "silent") notReached.push("a second start with the damaged receipt on disk");
  else check("a damaged receipt on disk does not stop the background service from starting", restart.state === "ready");
} catch {
  notReached.push("the cell");
} finally {
  await closeCell(cell);
}

if (notReached.length > 0) {
  console.log(`NOT REACHED: ${notReached.length} arm(s) did not produce a complete read; no verdict`);
  process.exit(1);
}
console.log(`native-windows-update-records: ${passed()} passed, ${failed()} failed`);
process.exit(failed() === 0 ? 0 : 1);
