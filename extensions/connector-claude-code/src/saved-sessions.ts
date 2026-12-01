import type { SavedSessionInfo } from "@cotal-ai/core";

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const MAX_SESSIONS = 256;

/** The read-only Claude Agent SDK call, run in the environment of the launch profile. */
type ListNativeSessions = (opts: {
  dir: string;
  includeWorktrees: false;
  includeProgrammatic: false;
  limit: number;
}) => Promise<readonly unknown[]>;

function updatedAt(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value >= 253402300800000) return undefined;
  return new Date(value).toISOString();
}

/** Read one folder. Claude's project key can map more than one folder to the same directory, so
 * a row must also name the canonical cwd itself. Never pass native summaries or title text to the
 * Manager: a summary can be the first prompt, and either field can contain a path or native id. */
export async function listClaudeSavedSessions(cwd: string, listSessions: ListNativeSessions): Promise<SavedSessionInfo[]> {
  const rows = await listSessions({ dir: cwd, includeWorktrees: false, includeProgrammatic: false, limit: MAX_SESSIONS + 1 });
  if (!Array.isArray(rows) || rows.length > MAX_SESSIONS)
    throw new Error("Claude Code did not return a bounded saved-session listing");

  const visible = new Map<string, SavedSessionInfo>();
  const seen = new Set<string>();
  for (const row of rows) {
    if (row === null || typeof row !== "object") continue;
    const { sessionId, cwd: recordedCwd, lastModified, archived } = row as Record<string, unknown>;
    if (typeof sessionId !== "string" || !SESSION_ID.test(sessionId)) continue;
    const key = sessionId.toLowerCase();
    if (seen.has(key)) {
      visible.delete(key);
      continue;
    }
    seen.add(key);
    if (recordedCwd !== cwd) continue;
    const timestamp = updatedAt(lastModified);
    if (!timestamp) continue;
    visible.set(key, { id: sessionId, title: "Claude session", updatedAt: timestamp, state: archived === true ? "archived" : "saved" });
  }
  return [...visible.values()].sort((a, b) => b.updatedAt!.localeCompare(a.updatedAt!));
}
