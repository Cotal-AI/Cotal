/**
 * Child process for `daemon-damaged-update-recovery.smoke.ts`: the restore of an update snapshot over a seed folder with many entries.
 *
 * It runs the real `snapshotUpdateClosure` and `restore()` of the CLI in this process, under the private config and Cotal home it is given
 * through its environment, and prints one closed line per fact, never a path or an error text:
 *   made=<yes|no>      the seed folder holds the entries the run asked for
 *   refused=<yes|no>   restore() threw
 *   typed=<yes|no>     what it threw is an Error whose message is exactly the one sentence the suite expects
 *   moved=<n>          how many of the seed entries are not where they were
 *   readable=<yes|no>  the record that was on disk before restore() is still read as valid, with the same bytes
 *   created=<yes|no>   the folder restore() moves the failed seed into exists
 *   layout=<yes|no|na> layout mode only: the journal this child predicts for a restore that succeeds has the bytes the restore left on disk
 *   window=<yes|no|na> window mode only: an entry count exists whose journal fits with every entry done and does not fit as first written
 *
 * Usage: _damaged-recovery-restore.ts <entries> <sentence> [restore|layout|window]
 *   restore  makes <entries> entries and restores
 *   layout   the same with a small count, which must succeed; it checks the row layout the window mode relies on
 *   window   finds the largest count whose journal fits with every entry done, using the product's own fit check, and restores over that many
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { globalConfigDir } from "@cotal-ai/core";
import { assertUpdateRecoveryFits, claimUpdateClosureAccess, readUpdateRecovery, writeUpdateRecovery, type UpdateRecovery } from "@cotal-ai/workspace";
import { claimSnapshotLocks, snapshotUpdateClosure } from "../../implementations/cli/src/lib/update-snapshot.js";

const [countText, sentence, modeText] = process.argv.slice(2);
const mode = modeText ?? "restore";
const asked = Number(countText);
if (!Number.isSafeInteger(asked) || asked < 1 || sentence === undefined || !["restore", "layout", "window"].includes(mode)) throw new Error("usage: _damaged-recovery-restore.ts <entries> <sentence> [restore|layout|window]");

/** The largest count the search tries. A count at this ceiling means the limit was not found. */
const SEARCH_CEILING = 100_000;
const word = (value: boolean): string => (value ? "yes" : "no");
const entryName = (index: number): string => `entry-${String(index).padStart(6, "0")}-${"n".repeat(48)}`;

interface Rename { readonly from: string; readonly to: string; readonly done: boolean }

/** The rows restore() journals for a seed that holds the stamp and `entries` made entries, taken over a snapshot that holds the stamp only: each
 *  seed entry moves to the failed seed, then the snapshot's stamp moves back. Every row is as long as the real one, whatever the order. */
function journalRows(seed: string, snapshot: string, entries: number, done: boolean): Rename[] {
  const failed = join(snapshot, "failed-seed");
  const rows: Rename[] = ["stamp", ...Array.from({ length: entries }, (_, index) => entryName(index))].map((name) => ({ from: join(seed, name), to: join(failed, name), done }));
  rows.push({ from: join(snapshot, "seed", "stamp"), to: join(seed, "stamp"), done });
  return rows;
}

/** The product's own fit check over a record, as restore() would write it. */
function fits(base: UpdateRecovery, renames: readonly Rename[]): boolean {
  try { assertUpdateRecoveryFits({ ...base, phase: "restoring", renames }); return true; } catch { return false; }
}

function largestFitting(base: UpdateRecovery, seed: string, snapshot: string): number {
  let low = 0, high = SEARCH_CEILING;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (fits(base, journalRows(seed, snapshot, middle, true))) low = middle; else high = middle - 1;
  }
  return low;
}

const config = globalConfigDir();
const seed = join(config, "seed");
mkdirSync(seed, { recursive: true, mode: 0o700 });
writeFileSync(join(seed, "stamp"), "previous");
const recordFile = join(process.env.COTAL_HOME!, "update-recovery.json");
const release = claimUpdateClosureAccess();
let made = false, refused = false, typed = false, moved = -1, readable = false, created = false, layout = "na", found = "na";
try {
  const snapshot = snapshotUpdateClosure(claimSnapshotLocks());
  writeUpdateRecovery({ previous: "1.0.0", target: "2.0.0", installed: "2.0.0", phase: "restoring", snapshot: snapshot.path, reason: "restore of many entries" });
  const base = readUpdateRecovery();
  if (base === undefined) throw new Error("the record was not written");
  let count = asked;
  if (mode === "window") {
    count = largestFitting(base, seed, snapshot.path);
    found = word(count > 0 && count < SEARCH_CEILING && !fits(base, journalRows(seed, snapshot.path, count, false)));
  }
  if (found !== "no") {
    // The snapshot was taken before these entries exist, so the previous seed holds the stamp only and each entry made is journalled once.
    const names: string[] = ["stamp"];
    for (let index = 0; index < count; index++) {
      const name = entryName(index);
      writeFileSync(join(seed, name), "");
      names.push(name);
    }
    made = readdirSync(seed).length >= count;
    const before = readFileSync(recordFile);
    try { snapshot.restore(); } catch (error) { refused = true; typed = error instanceof Error && error.message === sentence; }
    moved = names.filter((name) => !existsSync(join(seed, name))).length;
    created = existsSync(join(snapshot.path, "failed-seed"));
    const after = readFileSync(recordFile);
    let record;
    try { record = readUpdateRecovery(); } catch { record = undefined; }
    readable = record !== undefined && before.equals(after);
    if (mode === "layout") {
      const predicted = `${JSON.stringify({ ...base, phase: "restoring", renames: journalRows(seed, snapshot.path, count, true) }, null, 2)}\n`;
      layout = word(!refused && after.length === Buffer.byteLength(predicted));
    }
  }
} finally {
  release();
}
console.log(`made=${word(made)} refused=${word(refused)} typed=${word(typed)} moved=${moved} readable=${word(readable)} created=${word(created)} layout=${layout} window=${found}`);
