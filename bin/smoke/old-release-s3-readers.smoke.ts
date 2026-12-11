/** What released code does beside a paused recovery record that carries the retained decision: a 0.192.0
 *  service's observed-updater timer across the cut and the updater's death, a 0.192.0 service start while a
 *  finisher holds the update closure, and an older installation's plain `cotal update` on the record a published
 *  update leaves, with two agents running and with none. Each cell prints named facts and fails only when the rig
 *  could not set its case up. Runs through the Native cell workflow on a GitHub-hosted runner (macOS and Linux).
 *
 *  Run: pnpm smoke:old-release-s3-readers */
import { runSuite } from "./fixtures/old-release-update.js";
import { chainCell, plainUpdateCell, preArmedTimerCell, SOURCE, startUnderFinisherCell } from "./fixtures/old-release-s3-readers.js";

await runSuite("old-release-s3-readers", [preArmedTimerCell(), startUnderFinisherCell(), plainUpdateCell(2), plainUpdateCell(0), chainCell()], async () => ({ close() {}, version: `published ${SOURCE} and later` }));
