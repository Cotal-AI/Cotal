/** A computer on published 0.203.1 with a daemon-hosted Manager and two agents: the path through 0.203.2 to
 *  the current release. Prints named facts and fails only when the rig
 *  could not set its case up. Runs through the Native cell workflow on a GitHub-hosted runner. */
import { runSuite } from "./fixtures/old-release-update.js";
import { transitionCell } from "./fixtures/published-service-transition.js";

await runSuite("published-service-transition-chain", [
  transitionCell("A", "0.203.1", [{ by: "install-restart", to: "0.203.2" }, { by: "update", to: "0.203.3" }]),
], async () => ({ close() {}, version: "published releases" }));
