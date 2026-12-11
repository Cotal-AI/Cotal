/** Cell F: a computer on published 0.202.8 with a daemon-hosted Manager, two agents and two chat sessions,
 *  that sleeps for about 17 minutes during `cotal update --self` to 0.203.3. Prints named facts and fails only
 *  when the rig could not set its case up. Runs through the Native cell workflow on a GitHub-hosted runner. */
import { runSuite } from "./fixtures/old-release-update.js";
import { suspendCell } from "./fixtures/update-across-a-suspend.js";

await runSuite("published-service-transition-suspend-older", [
  suspendCell("F", "0.202.8", "0.203.3"),
], async () => ({ close() {}, version: "published releases" }));
