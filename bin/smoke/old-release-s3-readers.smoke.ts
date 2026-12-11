/** What released 0.192.0 code does beside a paused recovery record that carries the retained decision: its
 *  observed-updater timer across the cut and the updater's death, its start while a finisher holds the update
 *  closure, and its plain `cotal update`. Each cell prints named facts and fails only when the rig could not
 *  set its case up. Runs through the Native cell workflow on a GitHub-hosted runner (macOS and Linux).
 *
 *  Run: pnpm smoke:old-release-s3-readers */
import { runSuite } from "./fixtures/old-release-update.js";
import { plainUpdateCell, preArmedTimerCell, SOURCE, startUnderFinisherCell } from "./fixtures/old-release-s3-readers.js";

await runSuite("old-release-s3-readers", [preArmedTimerCell(), startUnderFinisherCell(), plainUpdateCell()], async () => ({ close() {}, version: `published ${SOURCE}` }));
