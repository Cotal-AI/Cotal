/**
 * What both ends of a tool permission build: the hook output Claude Code applies, and the digest
 * that names the call a decision answers.
 *
 * A session Cotal launched builds the output in this process, where the prompt module answers the
 * held hook. A linked conversation builds it in the hook process, from the closed decision shape
 * its host sent over that session's control endpoint, and the digest is what lets the hook tell
 * that the decision answers the call it is holding. The hook process cannot import the prompt
 * module, which loads the core barrel, so both shapes live on their own here.
 */
import { createHash } from "node:crypto";

/** Claude's hook output for one `PermissionRequest` decision. */
export const permissionDecision = (decision: Record<string, unknown>): Record<string, unknown> => ({
  hookSpecificOutput: { hookEventName: "PermissionRequest", decision },
});

/** The digest of one call: its tool name and the input Claude sent with it. Both ends compute it
 *  over the same parsed event, so the same call gives the same bytes on either side. */
export function callDigest(tool: string, input: unknown): string {
  return createHash("sha256").update(JSON.stringify([tool, input])).digest("hex");
}
