// The roster as the dashboard shows it: rows, ordering, counts, and the one place that writes a
// row's status text.
import type { PresenceView, RosterEntry } from "../api/types.js";
import { visibleName } from "./names.js";
import type { StaleMark } from "./snapshot.js";

export type Status = RosterEntry["status"];

/** Waiting first: the Agents view leads with who needs a human. */
export const STATUS_ORDER = Object.keys({ waiting: true, working: true, idle: true, asleep: true, offline: true } satisfies Record<Status, true>) as Status[];

export interface RosterRow {
  id: string;
  name: string;
  role?: string;
  status: Status;
  activity?: string;
  harness?: string;
  host?: string;
  attention?: string;
  model?: string;
  /** Last heartbeat (Presence.ts), not work progress and not status-entered-at. */
  ts: number;
  statusSince?: number;
  /** The reported condition (`rate_limit`, `approval`, …) and when it began, as presence states it. */
  condition?: RosterEntry["condition"];
  /** When the activity text was set, and when the agent last reported work; both optional stamps. */
  activitySince?: number;
  activeAt?: number;
  /** The card's `ai.cotal.events`: "on" or "off" when it says, absent when it does not. */
  events?: "on" | "off";
}

// `card.meta` is free-form advisory display metadata, so a reserved key is read only when it is a string.
const metaText = (meta: Record<string, unknown> | undefined, key: string): string | undefined => {
  const v = meta?.[key];
  return typeof v === "string" ? v : undefined;
};

/** The payload writer reports only one of these fixed reasons in its public presence card. */
export function payloadRecordingWarning(entry: RosterEntry | undefined): string | undefined {
  const stop = metaText(entry?.card.meta, "ai.cotal.eventPayloadStop");
  if (stop === "payload-capacity") return "Transcript recording stopped: tool payload storage is full.";
  if (stop === "broker-storage") return "Transcript recording stopped: the broker could not store a tool payload.";
  if (stop === "sequence") return "Transcript recording stopped: the broker could not confirm the tool payload sequence.";
  return undefined;
}

/** Whether the agent publishes its event plane, as its card says, as a row field that is absent when
 *  the card does not say. Any value but the two the connector writes says nothing, so the view never
 *  calls a plane on or off on a guess. */
const eventsFlag = (meta: Record<string, unknown> | undefined): Pick<RosterRow, "events"> => {
  const v = metaText(meta, "ai.cotal.events");
  return v === "on" || v === "off" ? { events: v } : {};
};

/** A status's place in `STATUS_ORDER`. A status outside the list sorts
 *  after all of them rather than before them. */
const rank = (status: string): number => {
  const i = STATUS_ORDER.indexOf(status as Status);
  return i === -1 ? STATUS_ORDER.length : i;
};

/** The roster shaped for a list: hide offline peers unless asked, sorted by status then name. */
export function rosterRows(roster: RosterEntry[], opts: { includeOffline?: boolean } = {}): RosterRow[] {
  return roster
    .filter((p) => opts.includeOffline || p.status !== "offline")
    .sort((a, b) => rank(a.status) - rank(b.status) || a.card.name.localeCompare(b.card.name))
    .map((p): RosterRow => ({
      id: p.card.id,
      name: visibleName(p.card.name) ?? p.card.id,
      role: visibleName(p.card.role),
      status: p.status,
      activity: p.activity,
      harness: metaText(p.card.meta, "connector"),
      host: metaText(p.card.meta, "host"),
      attention: p.attention, // open/absent both render as nothing
      model: metaText(p.card.meta, "model"),
      ts: p.ts,
      statusSince: p.statusSince,
      condition: p.condition,
      activitySince: p.activitySince,
      activeAt: p.activeAt,
      ...eventsFlag(p.card.meta),
    }));
}

/** How many rows hold each known status. A row whose status is none of them counts toward
 *  none, so no count becomes `NaN`. */
export function statusCounts(rows: RosterRow[]): Record<Status, number> {
  const counts: Record<Status, number> = { working: 0, waiting: 0, idle: 0, asleep: 0, offline: 0 };
  for (const r of rows) if (STATUS_ORDER.includes(r.status)) counts[r.status] += 1;
  return counts;
}

export const waiting = (rows: RosterRow[]): RosterRow[] => rows.filter((r) => r.status === "waiting");

/** Stalest heartbeat among LIVE rows only. Offline ages grow forever and are pure noise in a
 *  golden-signal slot; among live rows this catches a lapsed heartbeat before the offline flip. */
export function oldestLiveBeat(rows: RosterRow[]): number | undefined {
  const beats = rows.filter((r) => r.status !== "offline" && r.status !== "asleep" && typeof r.ts === "number").map((r) => r.ts);
  return beats.length ? Math.min(...beats) : undefined;
}

/** A row's status text: the status presence reports, with no progress claim, since no surface can
 *  observe progress yet. */
export const statusLabel = (p: Pick<RosterRow, "status">): string => p.status;

/** The observer's own presence watch, not a peer. A stall past TTL is "the window went blind", not
 *  "everyone left": the page keeps last-known online rows and names the roster source stale. */
export function presenceViewMark(view: PresenceView): StaleMark | undefined {
  if (!view || view.fresh) return undefined;
  if (view.state === "unpopulated") return { kind: "refused", name: "roster", reason: "observer presence snapshot still loading" };
  const since = Number.isFinite(view.staleSince) ? new Date(view.staleSince).toISOString() : "unknown";
  const mark: StaleMark = { kind: "refused", name: "roster", reason: `observer presence watch silent since ${since}` };
  return Number.isFinite(view.staleSince) ? { ...mark, since: view.staleSince } : mark;
}
