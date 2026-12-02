/**
 * What "the native server says this session is idle" means, asked after the TUI has been detached.
 * 1.x answers `GET /session/status` with a map. An absent entry, or one whose type is `idle`, is idle.
 * 2.x answers `GET /api/session/:id`. The body must name that id, and a live execution or a pending
 * compaction is not idle. A transport or shape failure is not idle: quiesce refuses rather than guess.
 */

/** A 1.x status map entry. OpenCode reports `busy`, `idle`, and `retry`. */
export function sessionStatusIdle(body: unknown, sessionId: string): boolean {
  if (typeof body !== "object" || body === null) return false;
  const entry = (body as Record<string, unknown>)[sessionId];
  if (entry === undefined) return true;
  return typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "idle";
}

/** A 2.x session body. The id must match, and neither an execution nor a compaction may be open. */
export function sessionRecordIdle(body: unknown, sessionId: string): boolean {
  const data = typeof body === "object" && body !== null && "data" in body ? (body as { data?: unknown }).data : body;
  if (typeof data !== "object" || data === null) return false;
  const record = data as { id?: unknown; time?: { compact?: unknown }; status?: unknown; execution?: unknown };
  if (record.id !== sessionId) return false;
  if (record.execution !== undefined && record.execution !== null) return false;
  if (record.time?.compact) return false;
  if (typeof record.status === "string" && record.status !== "idle") return false;
  return true;
}
