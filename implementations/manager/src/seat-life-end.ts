import { endSeatSignIn, listSeatSignIns, rejectionText, removeSeatSignIn, removeSeatStore, type SeatSignIn } from "@cotal-ai/core";

/** How long this Manager waits for the last of an agent's program to go. What is left then is taken up by the next one who looks. */
const PROGRAM_GONE_MS = 10_000;

/** Called wherever a seat's life has ended for good, and nowhere else. Its harness store goes, and so does a sign-in that the agent had
 *  for itself. From this call on no start can use that one. It is deleted beside the caller, and only once the agent's own program has
 *  ended for certain: a Manager that closes also comes here for an agent that it couldn't stop. */
export function seatLifeEnded(workspaceRoot: string, lifecycleUid: string): void {
  removeSeatStore(workspaceRoot, lifecycleUid);
  for (const found of listSeatSignIns(workspaceRoot))
    if (found.state.kind === "life" && found.state.lifecycleUid === lifecycleUid)
      endOwnSignIn(found).catch((error: unknown) => console.error(`! ${found.name}: the sign-in it had for itself is still on this computer: ${rejectionText(error)}`));
}

async function endOwnSignIn(found: SeatSignIn): Promise<void> {
  const ending = endSeatSignIn(found);
  for (const until = Date.now() + PROGRAM_GONE_MS; ending && removeSeatSignIn(ending) === "in-use" && Date.now() < until;) {
    await new Promise<void>((next) => { setTimeout(next, 500).unref(); });
  }
}
