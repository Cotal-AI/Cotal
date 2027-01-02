import { basename, dirname } from "node:path";
import { endSeatSignIn, listSeatSignIns, rejectionText, removeSeatSignIn, removeSeatStore, type SeatSignIn } from "@cotal-ai/core";
import type { ManagerParts } from "./manager-parts.js";

/** How long this Manager waits for the last of an agent's program to go. What is left then is taken up by the next one who looks. */
const PROGRAM_GONE_MS = 10_000;

/** What finds the agent app again. Without it the sign-in is only marked, which is what keeps every start away from it. */
export type SeatLifeParts = Partial<Pick<ManagerParts, "harnessResolution">>;

/** Called wherever a seat's life has ended for good, and nowhere else. Its harness store goes, and so does a sign-in that the agent had
 *  for itself. From this call on no start can use that one. Its removal goes on beside the caller, so that nobody's Stop waits for the
 *  sign-out at a maker's server, and it begins only once the agent's own program has ended for certain: a Manager that closes also comes
 *  here for an agent that it couldn't stop. */
export function seatLifeEnded(workspaceRoot: string, lifecycleUid: string, parts: SeatLifeParts | undefined): void {
  removeSeatStore(workspaceRoot, lifecycleUid);
  for (const found of listSeatSignIns(workspaceRoot))
    if (found.state.kind === "life" && found.state.lifecycleUid === lifecycleUid)
      endOwnSignIn(found, parts?.harnessResolution).catch((error: unknown) => console.error(`! ${found.name}: the sign-in it had for itself is still on this computer: ${rejectionText(error)}`));
}

async function endOwnSignIn(found: SeatSignIn, harnessResolution: SeatLifeParts["harnessResolution"]): Promise<void> {
  const ending = endSeatSignIn(found);
  if (!ending || !harnessResolution) return;
  // A seat home lies in the folder of its connector's name.
  const connector = await harnessResolution.resolveConnector(basename(dirname(found.home)));
  const { ownSignIn } = connector;
  if (!ownSignIn) return;
  const harness = harnessResolution.launchHarness(connector);
  const programs = "refusal" in harness ? {} : { resolvedBinaries: harness.binaries, resolvedPath: harness.path };
  for (const until = Date.now() + PROGRAM_GONE_MS; ;) {
    const done = await removeSeatSignIn(ending, ownSignIn.credentials, () => ownSignIn.signOut(found.home, programs));
    if (done !== "in-use" || Date.now() > until) return;
    await new Promise<void>((next) => { setTimeout(next, 500).unref(); });
  }
}
