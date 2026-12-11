/** `cotal update --self` from a plain npm install of published 0.192.0 to this tree, with two running
 *  agents and the exchange host taking every exchange without answering. The service must still switch
 *  once no agent runs. Red until step 1. Runs through the Native cell workflow on a GitHub-hosted runner.
 *
 *  Run: pnpm smoke:old-release-update-staged-stalled */
import { runSuite } from "./fixtures/old-release-update.js";
import { stagedCell } from "./fixtures/old-release-update-staged.js";

await runSuite("old-release-update-staged-stalled", [stagedCell("0.192.0", "stalled")]);
