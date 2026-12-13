/**
 * macOS: a leftover or damaged launchd update record must not hold the daemon's update check for good.
 *
 * A real `cotal daemon serve` runs in a private Cotal home beside a valid attempt record whose next
 * check is ten minutes away. Each arm plants one record, waits out two update ticks, and reads
 * `cotal daemon status --json` twice. A record the daemon cannot settle makes every tick rewrite the
 * attempt a further hour out, so the next attempt advances between the two reads. With no record it
 * stays where it was.
 *
 *  - control: no record. The next attempt stays put, so the rig can tell the two apart.
 *  - an orphan result file with no receipt beside it.
 *  - a damaged receipt.
 *
 * What a private foreground daemon can and cannot show. It is not a service the platform started, so it is
 * not eligible to install an update and status reports `automatic: false` in every arm, control included.
 * The tick still settles the launchd records before it asks about eligibility, so the rewrite of the next
 * attempt is reachable and is what each arm grades. That status claims automatic updates are on while the
 * records block them is not reachable here and is not graded.
 *
 * Graded on typed status fields and on whether the daemon reached ready, never on message text. Closed
 * labels only: hosted job logs are public, so nothing a child printed, no path and no error text is shown.
 * The one path outside this suite's temp root is the daemon's own socket directory under the user cache,
 * which the product fixes and a private home does not move.
 *
 * Run by the native-cell workflow with this file as its suite. It skips elsewhere. A cell that could not
 * reach its condition prints NOT REACHED, counts as neither a pass nor a failure, and exits 1.
 */
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { absent, closeCell, complete, label, observeArm, openCell, plant, seedAttempt, slides, unplant, type Cell, type Observation, type Read } from "./_native-update-records.js";

if (process.platform !== "darwin") skipSuite("macOS launchd update records: macOS only");

const { check, passed, failed } = createSuite();
const notReached: string[] = [];

/** One arm, from the same starting home: plant, observe, print its closed label, and hand back a complete read or undefined. */
async function arm(cell: Cell, name: string, files: Record<string, string>, control?: Read): Promise<Read | undefined> {
  seedAttempt(cell);
  for (const [file, text] of Object.entries(files)) plant(cell, file, text);
  let observed: Observation;
  try { observed = await observeArm(cell, []); } finally { unplant(cell, ...Object.keys(files)); }
  console.log(`  · ${label(name, observed, control)}`);
  if (!complete(observed)) { notReached.push(name); return undefined; }
  return observed;
}

const cell = openCell();
try {
  const control = await arm(cell, "control, no record", {});
  if (control) check("control: with no record the next attempt stays where it was and status reports one", !slides(control) && !absent(control));

  const orphan = await arm(cell, "an orphan result file", { "update-launchd-result.json": `${JSON.stringify({ pid: 99999, start: "1", done: true })}\n` }, control);
  if (orphan) check("an orphan launchd result file does not make every tick push the next attempt further out", !slides(orphan));

  const receipt = await arm(cell, "a damaged receipt", { "update-launchd.json": "{bad\n" }, control);
  if (receipt) check("a damaged launchd receipt does not make every tick push the next attempt further out", !slides(receipt));
} catch {
  notReached.push("the cell");
} finally {
  await closeCell(cell);
}

if (notReached.length > 0) {
  console.log(`NOT REACHED: ${notReached.length} arm(s) did not produce a complete read; no verdict`);
  process.exit(1);
}
console.log(`native-launchd-update-records: ${passed()} passed, ${failed()} failed`);
process.exit(failed() === 0 ? 0 : 1);
