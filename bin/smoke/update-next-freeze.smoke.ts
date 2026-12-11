/** `cotal update --self` from this tree's candidate to candidate+1 with two running agents, while the computer
 *  freezes: every process the rig started is stopped for a while in a time-limited step, as a system sleep
 *  stops them. The update must still finish without the person running it again. Red today. Runs through the
 *  Native cell workflow on a GitHub-hosted runner, with natives_run set so the pack job packs both releases.
 *
 *  Run: pnpm smoke:update-next-freeze */
import { runSuite } from "./fixtures/old-release-update.js";
import { candidatePair } from "./fixtures/old-release-update-next.js";
import { freezeCell } from "./fixtures/update-freeze.js";

await runSuite("update-next-freeze", [
  freezeCell("R", "the release archive check", "release archives", 90_000),
  freezeCell("S", "target staging", "beside the running version", 60_000, target => ["npm", "install", `cotal-ai@${target}`]),
], () => candidatePair());
