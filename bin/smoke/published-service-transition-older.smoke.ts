/** A computer on published 0.202.8 with a daemon-hosted Manager and two agents: `cotal update --self`
 *  to the current release, on Linux and macOS. Prints named facts and fails only when the rig could
 *  not set its case up. Runs through the Native cell workflow on a GitHub-hosted runner. */
import { runSuite } from "./fixtures/old-release-update.js";
import { transitionCell } from "./fixtures/published-service-transition.js";

await runSuite("published-service-transition-older", [
  transitionCell("E", "0.202.8", [{ by: "update", to: "0.203.3" }]),
], async () => ({ close() {}, version: "published releases" }));
