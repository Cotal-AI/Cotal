/**
 * What "the native server says this session is idle" means, asked after the TUI has been detached.
 * 1.x answers `GET /session/status` with a map. An absent entry, or one whose type is `idle`, is idle.
 *
 * 2.x answers TWO routes, because upstream's own contract (OpenAPI 2.0.20/2.2.5/2.4.3) says so:
 * `GET /api/session/active` is the live active-sessions map — a session present there is running,
 * and a session absent is not — and `GET /api/session/:id` is `Session.Info`, whose `time` carries
 * `busy` and `idle` timestamps only from 2.2.5 on (2.0.20 has neither). The two checks are ordered
 * active-map first, and a failure or malformed shape on either is NOT idle: quiesce refuses rather
 * than guess. `time.busy` without a `time.idle` at least as new is busy; its ABSENCE is no verdict
 * at all (a 2.0.20-shaped body), which is why the active map is required and never advisory.
 */

/** A 1.x status map entry. OpenCode reports `busy`, `idle`, and `retry`. */
export function sessionStatusIdle(body: unknown, sessionId: string): boolean {
  if (typeof body !== "object" || body === null) return false;
  const entry = (body as Record<string, unknown>)[sessionId];
  if (entry === undefined) return true;
  return typeof entry === "object" && entry !== null && (entry as { type?: unknown }).type === "idle";
}

/** Unwrap a 2.x `{data: ...}` reply body, if it is wrapped. */
function dataOf(body: unknown): unknown {
  return typeof body === "object" && body !== null && "data" in body ? (body as { data?: unknown }).data : body;
}

/** A 2.x active map: `GET /api/session/active` wraps `{data: {ses_...: {type: "running"}}}`. True
 *  only when the shape is a map of objects; the caller decides what absence means, and a malformed
 *  reply is `undefined` so it can refuse rather than read it as "all idle". */
export function activeSessionsOf(body: unknown): Record<string, unknown> | undefined {
  const data = dataOf(body);
  if (typeof data !== "object" || data === null || Array.isArray(data)) return undefined;
  const map = data as Record<string, unknown>;
  for (const value of Object.values(map)) if (typeof value !== "object" || value === null) return undefined;
  return map;
}

/** A 2.x Session.Info id check: the record must name the id it was fetched for. */
export function sessionInfoNames(body: unknown, sessionId: string): boolean {
  const data = dataOf(body);
  if (typeof data !== "object" || data === null) return false;
  return (data as { id?: unknown }).id === sessionId;
}

/** A 2.x Session.Info busy/idle ordering. True when the session is idle by its own timestamps:
 *  `time.busy` absent is NO verdict (a 2.0.20-shaped record; the active map decides), `time.busy`
 *  present with no `time.idle` at least as new is busy, and both present is idle exactly when
 *  `time.idle >= time.busy`. A record without a `time` object at all is no verdict either. */
export function sessionInfoIdleByTime(body: unknown): boolean | undefined {
  const data = dataOf(body);
  if (typeof data !== "object" || data === null) return undefined;
  const time = (data as { time?: unknown }).time;
  if (typeof time !== "object" || time === null) return undefined;
  const { busy, idle } = time as { busy?: unknown; idle?: unknown };
  if (typeof busy !== "number") return undefined;
  if (typeof idle !== "number") return false;
  return idle >= busy;
}

/** The whole 2.x verdict: `active` is the `/api/session/active` map (required, already
 *  shape-checked), `info` the `GET /api/session/:id` record. Idle only when the id matches, the
 *  session is absent from the active map, and the timestamps (when the version has them) agree. */
export function sessionRecordIdle(active: Record<string, unknown> | undefined, info: unknown, sessionId: string): boolean {
  if (active === undefined) return false;
  if (sessionId in active) return false;
  if (!sessionInfoNames(info, sessionId)) return false;
  const byTime = sessionInfoIdleByTime(info);
  return byTime === undefined ? true : byTime;
}
