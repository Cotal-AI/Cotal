/** `cotal update --self` from a plain npm install of published 0.192.0 to this tree, with two running
 *  agents and the exchange host answering: the path every installed CLI on Linux and macOS takes.
 *  Runs through the Native cell workflow on a GitHub-hosted runner.
 *
 *  Run: pnpm smoke:old-release-update-staged */
import { runSuite } from "./fixtures/old-release-update.js";
import { stagedCell } from "./fixtures/old-release-update-staged.js";

await runSuite("old-release-update-staged", [stagedCell("0.192.0", "answering")]);
