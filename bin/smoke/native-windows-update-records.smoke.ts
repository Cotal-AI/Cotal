/**
 * Windows: a leftover pause, a damaged activation record, or a damaged update receipt must not hold the
 * background service or its update check for good.
 *
 * A real `cotal daemon serve` runs in a private Cotal home beside a valid attempt record whose next
 * check is ten minutes away. Each arm plants one record, waits out three update ticks, and reads
 * `cotal daemon status --json` after each. A tick that cannot settle a receipt rewrites the attempt a
 * further hour out, so the next attempt advances between reads. A pause makes status report no next attempt.
 *
 *  - control: no record. Status reports a next attempt and it stays put, so the rig can tell the arms apart.
 *  - the pause file alone, with no receipt: status must still give a next attempt.
 *  - a damaged activation record: status must still give a next attempt and it must not advance. The reason
 *    status gives is printed as a label and not graded, because a fix may keep a distinct one.
 *  - a damaged receipt planted under a running daemon.
 *  - a second start with a damaged receipt on disk. The startup read of it is not guarded, so the condition
 *    is whether the service reaches ready.
 *
 * What a private foreground daemon can and cannot show. It is not a service the platform started, so it is
 * not eligible to install an update and status reports `automatic: false` in every arm, control included.
 * The tick settles the Windows records before it asks about eligibility, so the rewrite of the next attempt
 * is reachable and is graded; the startup read runs on any start. Not reachable here and not graded: that
 * status claims automatic updates are on while a receipt blocks them, that a damaged activation record turns
 * automatic updates off for good, and that a damaged receipt refuses a manual update at its end. The
 * activation arm therefore passes on today's code: it holds the reachable part of that condition, and its
 * reason label is the only trace of the rest.
 *
 * "Does not advance" is also what no tick at all looks like. The receipt arm passes only when the daemon
 * touched its record (removed or rewrote it), which a tick that ran must have done. With no advance and the
 * record untouched it prints NOT REACHED and is counted as neither a pass nor a failure.
 *
 * Graded on typed status fields and on whether the daemon reached ready, never on message text. Closed
 * labels only: hosted job logs are public, so nothing a child printed, no path and no error text is shown.
 * Nothing is installed: no scheduled task is created, and the daemon's endpoint is a named pipe.
 *
 * Run by the native-cell workflow with this file as its suite. It skips elsewhere. Any NOT REACHED arm
 * exits 1 with one fixed line.
 */
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { NO_TICK_REASON, absent, closeCell, complete, hasNext, label, observeArm, openCell, plant, seedAttempt, slides, startServe, stop, touched, unplant, type Cell, type Observation, type Read } from "./_native-update-records.js";

if (process.platform !== "win32") skipSuite("Windows update records: Windows only");

const { check, passed, failed } = createSuite();
const notReached: string[] = [];

const NONCE = "a".repeat(32);
const DAMAGED_RECEIPT = `${JSON.stringify({ v: 1, nonce: "bad" })}\n`;

interface Arm { read: Read; acted: boolean }

/** One arm, from the same starting home: plant `files` before the start and `whileRunning` once the daemon is ready, observe, print the closed label, and hand back a complete read, or undefined. */
async function arm(cell: Cell, name: string, files: Record<string, string>, control?: Read, whileRunning: Record<string, string> = {}): Promise<Arm | undefined> {
  seedAttempt(cell);
  for (const [file, text] of Object.entries(files)) plant(cell, file, text);
  let observed: Observation;
  let acted = false;
  try {
    observed = await observeArm(cell, [], () => { for (const [file, text] of Object.entries(whileRunning)) plant(cell, file, text); });
    acted = touched(cell, { ...files, ...whileRunning });
  } finally {
    unplant(cell, ...Object.keys(files), ...Object.keys(whileRunning));
  }
  console.log(`  · ${label(name, observed, control)}`);
  if (!complete(observed)) { notReached.push(`${name}: no ready daemon with every read`); return undefined; }
  return { read: observed, acted };
}

const cell = openCell();
try {
  const control = await arm(cell, "control, no record", {});
  if (control) check("control: with no record status reports a next attempt and it stays where it was", !slides(control.read) && !absent(control.read) && hasNext(control.read));

  const pause = await arm(cell, "the pause file alone", { "update-windows-paused.json": `${JSON.stringify({ v: 1, nonce: NONCE, bootId: 1 })}\n` }, control?.read);
  if (pause) check("a pause file with no receipt does not leave status without a next attempt", hasNext(pause.read));

  const activation = await arm(cell, "a damaged activation record", { "update-windows-activation.json": "{bad\n" }, control?.read);
  if (activation) check("a damaged activation record leaves status a next attempt that does not advance", hasNext(activation.read) && !slides(activation.read));

  const running = await arm(cell, "a damaged receipt under a running daemon", {}, control?.read, { "update-windows.json": DAMAGED_RECEIPT });
  if (running) {
    if (!slides(running.read) && !running.acted) notReached.push(`a damaged receipt under a running daemon: ${NO_TICK_REASON}`);
    else check("a damaged receipt does not make every tick push the next attempt further out", !slides(running.read));
  }

  seedAttempt(cell);
  plant(cell, "update-windows.json", DAMAGED_RECEIPT);
  const restart = await startServe(cell, []);
  await stop(restart.child);
  unplant(cell, "update-windows.json");
  console.log(`  · a second start with the damaged receipt on disk: ready=${restart.state === "ready" ? "yes" : "no"}`);
  if (restart.state === "silent") notReached.push("a second start with the damaged receipt on disk: the daemon neither became ready nor exited");
  else check("a damaged receipt on disk does not stop the background service from starting", restart.state === "ready");
} catch {
  notReached.push("the cell: it did not run to the end");
} finally {
  await closeCell(cell);
}

if (notReached.length > 0) {
  console.log(`NOT REACHED: ${notReached.length} arm(s) did not produce the reads their verdict needs; no verdict`);
  process.exit(1);
}
console.log(`native-windows-update-records: ${passed()} passed, ${failed()} failed`);
process.exit(failed() === 0 ? 0 : 1);
