/** Step 1: `cotal update --self` from this tree's candidate to candidate+1 with two running agents,
 *  from the checkout-shaped CLI of the report, the exchange host answering. The update finishes while the agents run, names what the background
 *  service does next for the space, and leaves nothing to repair. Red until step 1. Runs through the
 *  Native cell workflow on a GitHub-hosted runner, with natives_run set so the pack job packs both
 *  releases. A second cell is the control for the local Manager census: a Manager process the hosted
 *  census did not read is still refused.
 *
 *  Run: pnpm smoke:update-next-checkout */
import { runSuite } from "./fixtures/old-release-update.js";
import { candidatePair, nextCell, unreadManagerCell } from "./fixtures/old-release-update-next.js";

await runSuite("update-next-checkout", [nextCell("checkout", "answering"), unreadManagerCell("checkout")], () => candidatePair());
