/** Cell G, the control for cell F: the same sleep during `cotal update --self`, from published 0.203.1, whose
 *  lock and update waits count only the time spent waiting, to 0.203.3. Prints named facts and fails only
 *  when the rig could not set its case up. Runs through the Native cell workflow on a GitHub-hosted runner. */
import { runSuite } from "./fixtures/old-release-update.js";
import { suspendCell } from "./fixtures/update-across-a-suspend.js";

await runSuite("published-service-transition-suspend-control", [
  suspendCell("G", "0.203.1", "0.203.3"),
], async () => ({ close() {}, version: "published releases" }));
