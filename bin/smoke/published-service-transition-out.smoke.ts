/** A computer on published 0.203.2 with a daemon-hosted Manager and two agents: what a plain `cotal update`
 *  to the current release leaves, and what a service restart on 0.203.2 leaves. Prints named facts and fails
 *  only when the rig could not set its case up. Runs through the Native cell workflow on a GitHub-hosted
 *  runner. */
import { runSuite } from "./fixtures/old-release-update.js";
import { transitionCell } from "./fixtures/published-service-transition.js";

await runSuite("published-service-transition-out", [
  transitionCell("B", "0.203.2", [{ by: "update", to: "0.203.3" }]),
  transitionCell("R", "0.203.2", [{ by: "restart", to: "0.203.2" }]),
], async () => ({ close() {}, version: "published releases" }));
