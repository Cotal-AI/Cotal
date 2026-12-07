/**
 * The context compaction marker: a `CUSTOM` event named {@link COMPACTION_EVENT} that says a compaction
 * of the agent's context began, and how it ended. It exists only inside a run, so it rides the frame
 * of the turn that was open when the app compacted.
 *
 * The value is closed: an attempt id, a phase and, when the app says which, a reason. A summary, the
 * instructions a person gave, an app's error text and token counts have no key, so the marker cannot
 * carry them. The live brackets and the frozen-body check read the marker through this one rule.
 */
import { AGUI_EVENT_TYPE } from "@cotal-ai/core";
import type { CustomEvent } from "@ag-ui/core";
import type { CotalMeta, WithCotal } from "./agui.js";

/** The name of the context compaction marker. */
export const COMPACTION_EVENT = "cotal.context.compaction";

/**
 * `started` opens an attempt; the others end it. `completed` replaced the conversation with its
 * summary, `failed` ended with an error, and `skipped` ended with the conversation unchanged: the
 * app vetoed it, or the turn ended before the app reported a result.
 */
export const COMPACTION_PHASES: readonly string[] = ["started", "completed", "failed", "skipped"];
export const COMPACTION_REASONS: readonly string[] = ["auto", "manual"];

/** What a marker's `value` holds. `reason` is left out when the app does not say. */
export interface CompactionValue {
  attemptId: string;
  phase: "started" | "completed" | "failed" | "skipped";
  reason?: "auto" | "manual";
}

const VALUE_KEYS: ReadonlySet<string> = new Set(["attemptId", "phase", "reason"]);

/** Opaque and bounded: an app's own id or a minted one, never a sentence. */
const ATTEMPT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Where a marker's `value` leaves its closed shape, relative to the event, or `undefined` when it holds
 * a bounded `attemptId`, a known `phase`, at most a known `reason` and nothing else. An extra key is
 * named (`value.<key>`); anything else answers `value`.
 */
function compactionValueDefect(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return "value";
  for (const key of Object.keys(value)) {
    if (!VALUE_KEYS.has(key)) return `value.${key}`;
  }
  const v = value as { attemptId?: unknown; phase?: unknown; reason?: unknown };
  if (typeof v.attemptId !== "string" || !ATTEMPT_ID.test(v.attemptId)) return "value";
  if (typeof v.phase !== "string" || !COMPACTION_PHASES.includes(v.phase)) return "value";
  if ("reason" in v && (typeof v.reason !== "string" || !COMPACTION_REASONS.includes(v.reason))) return "value";
  return undefined;
}

/**
 * Why a {@link COMPACTION_EVENT} event is not the closed marker, as a sentence, or `undefined` when it
 * is. `rawEvent` is the one place an app's own record, summary included, could ride onto the plane, so
 * the marker refuses it.
 */
export function compactionMarkerDefect(e: { value?: unknown; rawEvent?: unknown }): string | undefined {
  if ("rawEvent" in e) return "carries rawEvent, which the closed marker never does";
  const defect = compactionValueDefect(e.value);
  if (defect === undefined) return undefined;
  return defect === "value"
    ? "value is not { attemptId: string, phase: started | completed | failed | skipped, reason?: auto | manual }"
    : `${defect} is not a key the marker's value carries`;
}

/** Where a frozen event leaves the closed marker, as the path `extraPropertyPath` reports it. */
export function compactionDefectPath(e: Record<string, unknown>): string | undefined {
  if ("rawEvent" in e) return "rawEvent";
  return compactionValueDefect(e.value);
}

/** A {@link COMPACTION_EVENT} marker's `value` when it has the closed shape, or `undefined`. */
export function compactionValue(value: unknown): CompactionValue | undefined {
  if (compactionValueDefect(value) !== undefined) return undefined;
  const v = value as CompactionValue;
  return { attemptId: v.attemptId, phase: v.phase, ...(v.reason === undefined ? {} : { reason: v.reason }) };
}

/** The journal record a connector writes for one edge of a compaction its app reports and never saves. */
export interface CompactionRecord extends CompactionValue {
  type: "compaction";
  /** When the app reported the edge, in milliseconds since the epoch. */
  at: number;
}

/** The record a journal line's own record is, when it has the closed shape, or `undefined`. */
export function compactionRecordOf(value: unknown): CompactionRecord | undefined {
  const r = value as Partial<CompactionRecord> | null;
  if (typeof r !== "object" || r === null || r.type !== "compaction" || !Number.isFinite(r.at)) return undefined;
  const v = compactionValue({ attemptId: r.attemptId, phase: r.phase, ...(r.reason === undefined ? {} : { reason: r.reason }) });
  return v === undefined ? undefined : { type: "compaction", ...v, at: r.at! };
}

/** The plain line a text renderer prints for a marker. The browser's `compaction.ts` restates it. */
export function compactionLine(v: CompactionValue): string {
  if (v.phase === "started") return "context compaction started";
  if (v.phase === "skipped") return "context compaction skipped";
  return v.phase === "completed" ? "context compacted" : "context compaction failed";
}

/**
 * What a text renderer does with each marker of one frame, by the reader rule of SPEC 13.19: the first
 * `completed` or `failed` for an attempt is its end, a `skipped` gives way to it, and no attempt shows
 * two ends. `at` is the line the attempt's `skipped` was printed on, which a later `completed` or
 * `failed` takes over. A `started` and a marker with no end are shown as they come.
 */
export class CompactionLines {
  private readonly ended = new Map<string, { phase: CompactionValue["phase"]; line: number }>();

  /** `{ replace }` names the line to overwrite, `"skip"` draws nothing, `"add"` draws a new line at `line`. */
  place(v: CompactionValue, line: number): { replace: number } | "skip" | "add" {
    if (v.phase === "started") return "add";
    const had = this.ended.get(v.attemptId);
    if (had === undefined) {
      this.ended.set(v.attemptId, { phase: v.phase, line });
      return "add";
    }
    if (had.phase === "skipped" && v.phase !== "skipped") {
      this.ended.set(v.attemptId, { phase: v.phase, line: had.line });
      return { replace: had.line };
    }
    return "skip";
  }
}

/**
 * The marker for one edge of a compaction. A mapper builds one at the start of an attempt and one at
 * its end, with the same `attemptId`. It throws on a value outside the closed shape, so a bad one never
 * reaches the brackets as a half-built event. `reason` is left out when the app does not say.
 */
export function compactionMarker(o: CompactionValue & { timestamp?: number; cotal?: CotalMeta }): WithCotal<CustomEvent> {
  const value: CompactionValue = { attemptId: o.attemptId, phase: o.phase, ...(o.reason === undefined ? {} : { reason: o.reason }) };
  const defect = compactionValueDefect(value);
  if (defect !== undefined) throw new Error(`${COMPACTION_EVENT} ${compactionMarkerDefect({ value })}`);
  return {
    type: AGUI_EVENT_TYPE.CUSTOM,
    name: COMPACTION_EVENT,
    value,
    ...(o.timestamp !== undefined ? { timestamp: o.timestamp } : {}),
    ...(o.cotal ? { cotal: o.cotal } : {}),
  } as WithCotal<CustomEvent>;
}

/**
 * The compaction attempts a run has open, so that within one mapper's life each `started` it published
 * gets one end before its run closes when the connector can say how the compaction ended, and an end
 * already given is not given twice. A mapper calls {@link markers} for each journal line and publishes
 * what it returns. Where it closes a run itself it calls {@link skipOpen}; for a run the holder closes
 * out of band the holder asks {@link pendingEnds} through its `endOpen` hook, and the mapper's
 * `forgetOpenRun` calls {@link reset} once the close went through. Several attempts may be open at once
 * and each ends once. An end for an attempt it never saw start is admitted: the app's own end is
 * authoritative. An attempt whose end the connector lost (`isLost`) is left unended, because `skipped`
 * would claim the conversation is unchanged.
 *
 * It lives as long as its mapper, which is as long as the emitter: within that life no end is published
 * twice, at any number of attempts. A restarted emitter builds a new one, so an attempt open across a
 * restart gets no end and an end given before it may repeat. Nothing here is persisted.
 */
export class CompactionAttempts {
  private readonly open = new Map<string, "auto" | "manual" | undefined>();
  /**
   * Every attempt this mapper life ended, with no bound: an end for one is never published a second time.
   * It grows by one id per compaction and is dropped with the mapper, which a restart builds anew. An id is at
   * most 128 characters, so an attempt costs about 80 to 200 bytes (the string and the set's entry); a turn
   * compacts a handful of times, and a seat that compacted 100,000 times in one emitter life would hold
   * about 20 MB.
   */
  private readonly settled = new Set<string>();

  /** @param isLost Whether the connector lost this attempt's end, so how it ended is not known. */
  constructor(private readonly isLost: (attemptId: string) => boolean = () => false) {}

  /** The markers for the compaction records among `records` that this admits, in order. */
  markers(records: readonly unknown[]): WithCotal<CustomEvent>[] {
    return records.flatMap((r) => {
      const c = compactionRecordOf(r);
      if (c === undefined || !this.admit(c)) return [];
      return [compactionMarker({ attemptId: c.attemptId, phase: c.phase, ...(c.reason ? { reason: c.reason } : {}), timestamp: c.at })];
    });
  }

  /** Whether the marker for `v` is published now. */
  private admit(v: CompactionValue): boolean {
    if (this.settled.has(v.attemptId) || (v.phase === "started" && this.open.has(v.attemptId))) return false;
    if (v.phase === "started") {
      this.open.set(v.attemptId, v.reason);
      return true;
    }
    this.open.delete(v.attemptId);
    this.remember(v.attemptId);
    return true;
  }

  /** The `skipped` markers that would end every open attempt, oldest first, and leave the state as it is. */
  pendingEnds(timestamp: number): WithCotal<CustomEvent>[] {
    return [...this.open]
      .filter(([attemptId]) => !this.isLost(attemptId))
      .map(([attemptId, reason]) => compactionMarker({ attemptId, phase: "skipped", ...(reason ? { reason } : {}), timestamp }));
  }

  /** {@link pendingEnds}, then the attempts are over: the run they belong to closes in the same step. */
  skipOpen(timestamp: number): WithCotal<CustomEvent>[] {
    const ended = this.pendingEnds(timestamp);
    this.reset();
    return ended;
  }

  /** Forget the open attempts, remembering them as settled: their run is closed. */
  reset(): void {
    for (const attemptId of this.open.keys()) this.remember(attemptId);
    this.open.clear();
  }

  private remember(attemptId: string): void {
    this.settled.add(attemptId);
  }
}
