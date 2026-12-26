/**
 * The choice about Full access for Claude Code on this computer, as the app's window shows it
 * (`packages/workspace/src/full-access.ts` keeps it). `cotal daemon desktop` is a public command, so what
 * it changes here only takes away: Never, and an Allowed back to Not decided. Everything that gives needs
 * the question in the app's own window (`full-access-review.ts`) or a yes typed in a terminal.
 */
import { createHash } from "node:crypto";
import { LockTimeoutError } from "@cotal-ai/core";
import { fullAccessPath, isDiskFull, readFullAccess, sameFullAccess, setFullAccess, type FullAccessRecord } from "@cotal-ai/workspace";

/** A look, Never, or the end of the Allowed decision (`record`) that stood in the window. */
export type FullAccessRequest =
  | { readonly op: "full-access"; readonly choice?: "never" }
  | { readonly op: "full-access"; readonly choice: "undecided"; readonly record: string };

/** These forms and no other. */
export function parseFullAccessRequest(o: Record<string, unknown>): FullAccessRequest {
  const fields = Object.keys(o).length;
  if (o.choice === undefined && fields === 1) return { op: "full-access" };
  if (o.choice === "never" && fields === 2) return { op: "full-access", choice: "never" };
  if (o.choice === "undecided" && fields === 3 && typeof o.record === "string" && /^[0-9a-f]{64}$/.test(o.record)) return { op: "full-access", choice: "undecided", record: o.record };
  throw new Error("invalid Full access choice");
}

/** Names the decision that was read and the file it was read from. No two decisions leave the same bytes. A file that couldn't be opened
 *  has no name, so nobody can answer a question about it. One that doesn't exist yet has: nobody has decided. */
export const recordName = ({ choice, saved }: FullAccessRecord): string | undefined =>
  choice === "unreadable" && saved === undefined ? undefined : createHash("sha256").update(JSON.stringify([fullAccessPath(), saved ?? null])).digest("hex");

/** The choice as it is now. `saved` says whether the one that was sent went in. It doesn't where another decision stood there. */
export function fullAccessStands(saved?: boolean): unknown {
  const now = readFullAccess();
  return { v: 1, event: "result", ok: true, result: { choice: now.choice, record: recordName(now), ...(saved === undefined ? {} : { saved }) } };
}

/** What stopped the change. The error itself names a path, which the window doesn't show, so this says it in words. Nothing was changed where
 *  the same decision still stands there. Two reads that both got nothing don't say that. The window looks again, and never sends the change
 *  once more. */
export function fullAccessFailed(error: unknown, before: FullAccessRecord): unknown {
  const why = isDiskFull(error) ? "This computer's disk is full." : error instanceof LockTimeoutError ? "Another program is saving this choice."
    : "Cotal couldn't save it in its own folder. Make the same choice in a terminal to see which file is in the way.";
  const [code, message] = recordName(before) !== undefined && sameFullAccess(readFullAccess(), before) ? ["OPERATION_FAILED", `Nothing was changed. ${why}`] : ["OPERATION_UNKNOWN", "Cotal couldn't confirm that this choice was saved."];
  return { v: 1, event: "result", ok: false, error: { code, message, detail: { recovery: "check-again" } } };
}

export function fullAccessFrame(req: FullAccessRequest): unknown {
  if (req.choice === undefined) return fullAccessStands();
  const before = readFullAccess();
  try {
    // Only from Allowed. From Never or a damaged file the same word would let agents start again.
    if (req.choice === "undecided") return fullAccessStands(before.choice === "allowed" && recordName(before) === req.record && setFullAccess("undecided", undefined, before));
    return fullAccessStands(setFullAccess("never"));
  } catch (error) { return fullAccessFailed(error, before); }
}
