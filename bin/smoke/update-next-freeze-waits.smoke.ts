/** `cotal update --self` from this tree's candidate to candidate+1 with two running agents, while the computer freezes in one of
 *  two more waits: the target's pre-install check (120 s), and a command's wait for the background service's reply (20 s for a
 *  status read). Each pause is held past its limit; the step must still finish and its timeout sentence must not appear. Runs
 *  through the Native cell workflow on a GitHub-hosted runner, with natives_run set so the pack job packs both releases.
 *
 *  Run: pnpm smoke:update-next-freeze-waits */
import { runSuite } from "./fixtures/old-release-update.js";
import { candidatePair } from "./fixtures/old-release-update-next.js";
import { freezeCell } from "./fixtures/update-freeze.js";
import { replyFreezeCell } from "./fixtures/reply-freeze.js";

await runSuite("update-next-freeze-waits", [
  // With a wall-clock limit this pause ends the check as "target pre-install checks timed out".
  freezeCell("P", "the target's pre-install check", "beside the running version", 150_000, () => ["execution-preinstall.js"],
    { absent: "target pre-install checks timed out", waitMs: 300_000 }),
  replyFreezeCell("Q"),
], () => candidatePair());
