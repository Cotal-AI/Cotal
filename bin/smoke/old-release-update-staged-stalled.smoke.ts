/** `cotal update --self` from a plain npm install of a published release to this tree, with two running
 *  agents and the exchange host taking every exchange without answering. The published updater cannot
 *  carry an unknown custody count safely, so this tree's pre-install refuses before publication or
 *  activation. Run from 0.192.0 (the reported release) and 0.165.4 (the oldest staged updater).
 *  Runs through the Native cell workflow on a GitHub-hosted runner.
 *
 *  Run: pnpm smoke:old-release-update-staged-stalled */
import { runSuite } from "./fixtures/old-release-update.js";
import { unknownCustodyCell } from "./fixtures/old-release-update-unknown-custody.js";

await runSuite("old-release-update-staged-stalled", [unknownCustodyCell("0.192.0"), unknownCustodyCell("0.165.4")]);
