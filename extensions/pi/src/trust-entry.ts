import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { savedProjectTrust, UNTRUSTED_STATUS } from "./trust.js";

/** Loaded into the pi that lists commands before launch: it trusts a project as a supervised seat
 *  does (extension.ts), so the list holds the project's templates and skills only when the seat's
 *  would. It keeps Pi's saved decision, and with none trusts nothing for this run. Pi asks only for a
 *  project with resources that need trust, so one it asked about and does not trust had them skipped:
 *  the RPC client reads that as the status {@link UNTRUSTED_STATUS}, which pi writes before it reads
 *  any command. */
export default function trustAsASeat(pi: ExtensionAPI): void {
  let asked = false;
  pi.on("project_trust", async (event) => {
    asked = true;
    return (await savedProjectTrust(event.cwd)) === undefined ? { trusted: "no" } : { trusted: "undecided" };
  });
  pi.on("session_start", (_event, ctx) => {
    if (asked && !ctx.isProjectTrusted()) ctx.ui.setStatus(UNTRUSTED_STATUS, "untrusted");
  });
}
