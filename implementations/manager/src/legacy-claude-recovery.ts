import { DEV_OWNER, principalKey } from "@cotal-ai/core";
import type { LegacyRecoveryInput, LegacySessionRecoveryResult } from "./legacy-session-recovery.js";
import { readLegacyEventWalSession } from "./legacy-wal-recovery.js";

const CLAUDE_SESSION_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Recover a pre-continuation Claude Code seat's session id from Cotal's own `.cotal/events/` WAL only. */
export function recoverLegacyClaudeSession(input: LegacyRecoveryInput): LegacySessionRecoveryResult {
  let principal: string;
  try {
    principal = input.entry.identity.mode === "user"
      ? principalKey(input.entry.identity.owner, input.entry.identity.actor).key
      : principalKey(DEV_OWNER, input.entry.identity.id).key;
  } catch {
    return { kind: "no-binding", cause: "check-failed" };
  }
  return readLegacyEventWalSession({
    workspaceRoot: input.workspaceRoot,
    space: input.entry.space,
    principal,
    startedAt: input.entry.startedAt,
    threadIdPattern: CLAUDE_SESSION_UUID,
  });
}
