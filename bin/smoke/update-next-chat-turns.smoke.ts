/** `cotal update --self` from this tree's candidate to candidate+1 with two running agents that answer chat
 *  turns: numbered turns through `cotal chat --stdio` before, during and right after the update, with the time to
 *  the first useful answer, the same session, queued delivery, gaps and duplicates, and the Manager and
 *  connector versions at each stage, on the user-auth space the service hosts (sessions open through the auth
 *  service) and on a static-auth stack (sessions open through the Manager's chat-session-open). A last cell, a
 *  comparison only, repeats the field pattern: five
 *  respawning chat processes from 1.5 s after the update begins and a second updater while the first runs.
 *  Runs through the Native cell workflow on a GitHub-hosted runner, with natives_run set.
 *
 *  Run: pnpm smoke:update-next-chat-turns */
import { runSuite } from "./fixtures/old-release-update.js";
import { candidatePair } from "./fixtures/old-release-update-next.js";
import { chatChurnCell, chatTurnsCell } from "./fixtures/update-chat-turns.js";
import { staticChatTurnsCell } from "./fixtures/update-chat-static.js";

await runSuite("update-next-chat-turns", [chatTurnsCell(), staticChatTurnsCell(), chatChurnCell()], () => candidatePair());
