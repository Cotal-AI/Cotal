// The context compaction marker, as the browser reads it.
//
// A connector publishes `CUSTOM cotal.context.compaction { attemptId, phase, reason? }` when the app
// compacts the agent's context inside a turn. The name is restated here because the client imports
// nothing from `@cotal-ai/*` at runtime. The shape rule matches `compactionValue` in connector-core's
// `agui-compaction.ts`: a bounded `attemptId`, a `phase` of started, completed, failed or skipped, an optional
// `reason` of auto or manual, and no other key. Anything else is drawn as the plain custom event.

/** The name of the context compaction marker. */
export const COMPACTION_EVENT = "cotal.context.compaction";

const ATTEMPT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
const PHASES = ["started", "completed", "failed", "skipped"];
const REASONS = ["auto", "manual"];

/** What the frame renderer does with each marker of one frame, by the reader rule of SPEC 13.19 (the
 *  rule `CompactionLines` in connector-core's `agui-compaction.ts` states): the first completed or
 *  failed for an attempt is its end, a skipped gives way to it, and no attempt shows two ends. */
export class CompactionLines {
  private readonly ended = new Map<string, { phase: string; line: number }>();

  place(attemptId: string, phase: string, line: number): { replace: number } | "skip" | "add" {
    if (phase === "started") return "add";
    const had = this.ended.get(attemptId);
    if (had === undefined) {
      this.ended.set(attemptId, { phase, line });
      return "add";
    }
    if (had.phase === "skipped" && phase !== "skipped") {
      this.ended.set(attemptId, { phase, line: had.line });
      return { replace: had.line };
    }
    return "skip";
  }
}

/** The attempt and phase of a well-formed marker, or `undefined`. */
export function compactionOf(e: unknown): { attemptId: string; phase: string } | undefined {
  if (compactionLineOf(e) === undefined) return undefined;
  const v = (e as { value: { attemptId: string; phase: string } }).value;
  return { attemptId: v.attemptId, phase: v.phase };
}

/** The plain line the marker draws as, or `undefined` when `e` is not a marker of the closed shape. */
export function compactionLineOf(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const ev = e as { type?: unknown; name?: unknown; value?: unknown };
  if (ev.type !== "CUSTOM" || ev.name !== COMPACTION_EVENT) return undefined;
  // `rawEvent` is the one place an app's own record could ride along, so the shape refuses it.
  if ("rawEvent" in ev) return undefined;
  const value = ev.value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  if (Object.keys(value).some((k) => k !== "attemptId" && k !== "phase" && k !== "reason")) return undefined;
  const v = value as { attemptId?: unknown; phase?: unknown; reason?: unknown };
  if (typeof v.attemptId !== "string" || !ATTEMPT_ID.test(v.attemptId)) return undefined;
  if (typeof v.phase !== "string" || !PHASES.includes(v.phase)) return undefined;
  if ("reason" in v && (typeof v.reason !== "string" || !REASONS.includes(v.reason))) return undefined;
  if (v.phase === "started") return "context compaction started";
  if (v.phase === "skipped") return "context compaction skipped";
  return v.phase === "completed" ? "context compacted" : "context compaction failed";
}
