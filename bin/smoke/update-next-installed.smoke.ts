/** Step 1: `cotal update --self` from this tree's candidate to candidate+1 with two running agents,
 *  from a plain npm install, the exchange host answering. The update finishes while the agents run, names what the background
 *  service does next for the space, and leaves nothing to repair. Red until step 1. Runs through the
 *  Native cell workflow on a GitHub-hosted runner, with natives_run set so the pack job packs both
 *  releases. A second cell is the control for the local Manager census: a Manager process the hosted
 *  census did not read is named and the update completes (today). A third, red today: a project stack's own
 *  Manager, outside the machine service, runs candidate+1 after the update.
 *
 *  Run: pnpm smoke:update-next-installed */
import { runSuite } from "./fixtures/old-release-update.js";
import { candidatePair, nextCell, unreadManagerCell } from "./fixtures/old-release-update-next.js";
import { stackManagerMovedCell } from "./fixtures/update-chat-static.js";

await runSuite("update-next-installed", [nextCell("npm", "answering"), unreadManagerCell("npm"), stackManagerMovedCell()], () => candidatePair());
