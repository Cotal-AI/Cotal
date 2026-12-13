import { stripVTControlCharacters } from "node:util";
import { recordPrintedTelemetryFailure } from "../telemetry.js";
import { LEGACY_REPORT_HEADLINE } from "./update-continuity.js";
import { openUpdateFailureNotes } from "./update-failure-note.js";
import type { UpdateRuntime } from "./update.js";

/**
 * Run an update and, when it ends with exit 1, record for telemetry the legacy Manager report's headline when
 * that check answered legacy (every path stops the update on that answer), else the fixed reason the update
 * named where it decided to fail (`failUpdate`). A failure with no named reason sends its code only. Printed
 * text is never read for a reason: once printed, a value and the update's own words are the same bytes. A
 * failure the update recorded itself takes precedence. The runtime is wrapped in place, because callers read
 * fields the update sets on it.
 */
export async function withPrintedUpdateFailure<T>(rt: UpdateRuntime, run: () => Promise<T>): Promise<T> {
  const { err, reportRunningManager } = rt;
  let printed = false, legacy = false;
  const closeNotes = openUpdateFailureNotes(rt);
  rt.err = (line: string) => {
    if (stripVTControlCharacters(line).trim()) printed = true;
    err.call(rt, line);
  };
  rt.reportRunningManager = async (target: Record<string, unknown>) => {
    const verdict = await reportRunningManager.call(rt, target);
    if (verdict === "legacy") legacy = true;
    return verdict;
  };
  try {
    return await run();
  } finally {
    rt.err = err;
    rt.reportRunningManager = reportRunningManager;
    const reason = closeNotes();
    if (process.exitCode === 1) {
      if (legacy) recordPrintedTelemetryFailure("refused", "LIFECYCLE_BLOCKED", LEGACY_REPORT_HEADLINE);
      else if (reason !== undefined) recordPrintedTelemetryFailure("failed", "OPERATION_FAILED", reason);
      else if (printed) recordPrintedTelemetryFailure("failed", "OPERATION_FAILED", null);
    }
  }
}
