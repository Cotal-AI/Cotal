/**
 * macOS: a leftover or damaged launchd update record must not hold the daemon's update check for good.
 *
 * A real `cotal daemon serve` runs in a private Cotal home beside a valid attempt record whose next
 * check is ten minutes away. Each arm plants one record, waits out three update ticks, and reads
 * `cotal daemon status --json` after each. A record the daemon cannot settle makes every tick rewrite the
 * attempt a further hour out, so the next attempt advances between reads. With no record it stays where it was.
 *
 *  - control: no record. The next attempt stays put, so the rig can tell the arms apart.
 *  - an orphan result file with no receipt beside it.
 *  - a damaged receipt.
 *
 * What a private foreground daemon can and cannot show. It is not a service the platform started, so it is
 * not eligible to install an update and status reports `automatic: false` in every arm, control included.
 * The tick settles the launchd records before it asks about eligibility, so the rewrite of the next attempt
 * is reachable and is what each arm grades. Two things are reachable only through an installed service and
 * are not graded here: that status claims automatic updates are on while the records block them, and that a
 * damaged record refuses a new automatic update through `startLaunchUpdate`, which a daemon not owned by
 * its launchd unit never calls.
 *
 * "Does not advance" is also what no tick at all looks like. An arm passes only when the daemon touched its
 * record (removed or rewrote it), which a tick that ran must have done. An arm with no advance and its record
 * untouched prints NOT REACHED and is counted as neither a pass nor a failure.
 *
 * Graded on typed status fields and on whether the daemon reached ready, never on message text. Closed
 * labels only: hosted job logs are public, so nothing a child printed, no path and no error text is shown.
 * The one place outside this suite's temp root is the daemon's own socket folder under the user cache,
 * which the product fixes and a private home does not move: its existence is recorded before the run and
 * the folder is removed afterwards only if this run created it and it is empty.
 *
 * Run by the native-cell workflow with this file as its suite. It skips elsewhere. Any NOT REACHED arm
 * exits 1 with one fixed line.
 */
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { NO_TICK_REASON, absent, closeCell, complete, hasNext, label, noteSocketFolder, observeArm, openCell, plant, releaseSocketFolder, seedAttempt, slides, touched, unplant, type Cell, type Observation, type Read } from "./_native-update-records.js";

if (process.platform !== "darwin") skipSuite("macOS launchd update records: macOS only");

const { check, passed, failed } = createSuite();
const notReached: string[] = [];

interface Arm { read: Read; acted: boolean }

/** One arm, from the same starting home: plant, observe, print its closed label, and hand back a complete read, or undefined. */
async function arm(cell: Cell, name: string, files: Record<string, string>, control?: Read): Promise<Arm | undefined> {
  seedAttempt(cell);
  for (const [file, text] of Object.entries(files)) plant(cell, file, text);
  let observed: Observation;
  let acted = false;
  try { observed = await observeArm(cell, []); acted = touched(cell, files); } finally { unplant(cell, ...Object.keys(files)); }
  console.log(`  · ${label(name, observed, control)}`);
  if (!complete(observed)) { notReached.push(`${name}: no ready daemon with every read`); return undefined; }
  return { read: observed, acted };
}

/** "Does not slide" holds either because the daemon settled the record or because no tick ran. Only a record the
 *  daemon touched shows a tick ran, so an arm with no slide and an untouched record is NOT REACHED, never a pass. */
function noSlide(name: string, message: string, got: Arm | undefined): void {
  if (!got) return;
  if (!slides(got.read) && !got.acted) { notReached.push(`${name}: ${NO_TICK_REASON}`); return; }
  check(message, !slides(got.read));
}

const cell = openCell();
const folder = noteSocketFolder(cell.env);
try {
  const control = await arm(cell, "control, no record", {});
  if (control) check("control: with no record the next attempt stays where it was and status reports one", !slides(control.read) && !absent(control.read) && hasNext(control.read));

  const orphan = await arm(cell, "an orphan result file", { "update-launchd-result.json": `${JSON.stringify({ pid: 99999, start: "1", done: true })}\n` }, control?.read);
  noSlide("an orphan result file", "an orphan launchd result file does not make every tick push the next attempt further out", orphan);

  const receipt = await arm(cell, "a damaged receipt", { "update-launchd.json": "{bad\n" }, control?.read);
  noSlide("a damaged receipt", "a damaged launchd receipt does not make every tick push the next attempt further out", receipt);
} catch {
  notReached.push("the cell: it did not run to the end");
} finally {
  await closeCell(cell);
}
console.log(`  · socket folder: ${releaseSocketFolder(folder)}`);

if (notReached.length > 0) {
  console.log(`NOT REACHED: ${notReached.length} arm(s) did not produce the reads their verdict needs; no verdict`);
  process.exit(1);
}
console.log(`native-launchd-update-records: ${passed()} passed, ${failed()} failed`);
process.exit(failed() === 0 ? 0 : 1);
