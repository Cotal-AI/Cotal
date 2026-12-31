import { resolve } from "node:path";
import type { ParsedArgs } from "@cotal-ai/core";
import { brokerAddressForDisplay, CommandFailure, isCommandFailure, presentationOf, restoreOnlyCopyClause, writeResult, type Report } from "@cotal-ai/workspace";
import { cotalRoot } from "../lib/paths.js";
import { heldRestoreAttempt, leftOutNotes, restoreComposition, restoreDisplayLabelReceipt, restoreHistory } from "../lib/restore.js";
import { assertStoreDirArgument } from "../lib/store-dir.js";
import { startRestore, type RestoreStartupResult } from "./up.js";

/** `backup restore <dir>`: the guarded native restore through `up --restore`'s own authority. It
 *  restores only into the stopped preserved cut this root recorded, through the same maintenance
 *  lock, claim, trust and space proofs, and resumes the retained stack from it. A controller cut
 *  restores through its own recorded members and broker definition (`prepareRestore`). */
export async function backupRestore(args: ParsedArgs): Promise<void> {
  const values = args.values as { only?: string; "store-dir"?: string; "accept-missing-source"?: boolean; json?: boolean; plain?: boolean };
  const directory = resolve(args.positionals[1]!);
  const target = { directory };
  if (values["store-dir"] !== undefined) assertStoreDirArgument(values["store-dir"], cotalRoot(), "restore");
  let result: RestoreStartupResult;
  try {
    result = await startRestore({
      restore: directory,
      ...(values.only === "registry" ? { "restore-only": "registry" } : {}),
      ...(values["accept-missing-source"] === true ? { "accept-missing-source": true } : {}),
      ...(values["store-dir"] !== undefined ? { "store-dir": values["store-dir"] } : {}),
    }, presentationOf(values));
  } catch (error) {
    if (isCommandFailure(error)) throw error;
    const message = (error as Error).message;
    // Every other native restore guard throws a plain error. Its message is the operator's evidence,
    // kept verbatim; whether the attempt advanced is the journal's to say, so it is read and named.
    const root = cotalRoot();
    const held = heldRestoreAttempt(root);
    throw new CommandFailure("unknown", "OPERATION_UNKNOWN", message, {
      target: { ...target, root, ...(held ? { attemptId: held.attemptId, journalState: held.journalState } : {}) },
      remedy: held?.remedy ?? "this root's maintenance journal names no restore attempt; check it with `cotal status` before another restore",
    });
  }
  // A registry restore leaves chat and DM history and workflow runs empty, a full restore of an
  // artifact with no runs leaves the runs empty. Warn about history that may be missing from an
  // older artifact or one of another store, and about other accounts' streams left in the store the restore replaced.
  const registryOnly = result.selection === "registry";
  const { onlyCopy, emptyNote, previousStore, warning: historyWarning } = restoreHistory(result.root, result.attemptId);
  const leftOutLines = leftOutNotes(result.attemptId, result.selection, onlyCopy);
  const { displayLabels, warning: displayLabelWarning } = restoreDisplayLabelReceipt(result.root, result.attemptId, result.selection);
  const labelHistoryLeftOut = leftOutLines.length > 0 && onlyCopy?.parts.maybe === true;
  // The code main picks for what the journal records the restore left out; none when only label history was.
  const mainCode = registryOnly || (onlyCopy?.newer && onlyCopy.otherStore) ? "HISTORY_NOT_RESTORED" : onlyCopy?.newer ? "NEWER_HISTORY_NOT_RESTORED" : onlyCopy?.parts.sure?.startsWith("workflow runs") ? "RUNS_NOT_RESTORED" : onlyCopy?.parts.sure ? "OTHER_ACCOUNTS_NOT_RESTORED" : undefined;
  const composition = restoreComposition(result.space, result.restoredStreams, result.mode, displayLabels !== undefined);
  // The native activation throws on a degraded control plane or auth service before this point, so
  // a returned result is a healthy one. A static or open mesh has no auth service to report.
  const data = {
    kind: "backup-restore" as const,
    attemptId: result.attemptId,
    space: result.space,
    root: result.root,
    server: brokerAddressForDisplay(result.server) ?? "not displayable",
    mode: result.mode,
    selection: result.selection,
    restored: composition.restored,
    recreatedEmpty: composition.recreatedEmpty,
    ...(displayLabels ? { displayLabels } : {}),
    store: result.targetPath,
    runtime: result.runtime,
    brokerPid: result.brokerPid,
    delivery: result.delivery,
    authService: result.mode === "user" ? result.authService : null,
    manager: result.manager,
    controlPlane: result.controlPlane,
    journalState: "active" as const,
    // The native finalize evidence names only the attempt, its active state and the commit token, so
    // there is no per-seat outcome to report: a full restore hands retained seats to the manager's
    // resume, and a registry restore drops them from the inventory (restore.ts, staleConsent).
    seatResume: result.selection === "full" ? "requested" as const : "not-requested" as const,
    ...(historyWarning ? {} : { previousStore: previousStore ?? null }),
  };
  writeResult(presentationOf(values), {
    command: "backup restore",
    target: { directory, space: result.space, root: result.root, attemptId: result.attemptId },
    result: data,
    // The restore itself succeeded (outcome ok); what it does not observe is completeness, as for
    // `team boot`. `partial` here would make a successful restore exit 4.
    completeness: data.seatResume === "requested" ? "partial" : "complete",
    warnings: [
      ...(displayLabelWarning ? [displayLabelWarning] : []),
      ...(historyWarning ? [historyWarning] : []),
      ...(data.seatResume === "requested" ? [{ code: "AGENT_READINESS_NOT_CHECKED", target: { space: result.space }, message: "Retained seats were offered to the manager's resume; whether each one joined is not checked." }] : []),
      ...(leftOutLines.length ? [{ code: mainCode ?? "DISPLAY_LABEL_HISTORY_NOT_RESTORED", target: { space: result.space, ...(previousStore ? { previousStore } : {}), ...(onlyCopy?.otherAccounts.length ? { otherAccounts: onlyCopy.otherAccounts } : {}), ...(onlyCopy?.rolledBack.runs.length ? { rolledBackRuns: onlyCopy.rolledBack.runs } : {}) }, message: leftOutLines.join(" ") }] : []),
      ...(labelHistoryLeftOut && mainCode ? [{ code: "DISPLAY_LABEL_HISTORY_NOT_RESTORED", target: { space: result.space, previousStore }, message: `Display label history in the previous store at ${previousStore} was not restored; that store ${onlyCopy?.parts.known ? "has a display label stream that was written to and may hold the only copy of its display label history" : `${onlyCopy?.previousLabelsUnreadable ? "could not be inspected and " : ""}may hold the only copy of it`}.` }] : []),
    ],
  }, (row): Report => ({ sections: [
    { title: "Backup restored", blocks: [
      { kind: "fields", rows: [["Space", row.space], ["Root", row.root], ["Restore attempt", row.attemptId], ["Selection", row.selection], ["Restored", composition.restoredWords], ["Recreated empty", composition.emptyWords], ["Store", row.store], ["Broker", row.server], ["Broker PID", String(row.brokerPid)], ["Manager", row.manager ? "started" : "not started"], ["Delivery", row.delivery ? "started" : "not started"], ["Seat resume", row.seatResume], ["Journal", "active"]] },
      ...(row.seatResume === "requested" ? [] : [{ kind: "lines" as const, lines: ["A registry-only restore resumes no seat."] }]),
      ...(composition.note ? [{ kind: "lines" as const, lines: [composition.note] }] : []),
      ...(row.displayLabels ? [{ kind: "lines" as const, lines: row.displayLabels.notes }] : []),
      ...(emptyNote ? [{ kind: "lines" as const, lines: [emptyNote] }] : []),
    ] },
    { title: "Next", blocks: [{ kind: "commands", items: [
      { command: `cotal status --space ${row.space}`, description: "Check the restored stack" },
      { command: `cotal backup cleanup-fallback ${row.attemptId}`, description: row.previousStore && onlyCopy ? `Retire the restore journal; the previous store ${restoreOnlyCopyClause(onlyCopy.parts, "hold", { tail: " this restore left out", unreadable: onlyCopy.previousLabelsUnreadable })}, so deleting it needs --discard-history` : "Retire the restore journal and any unchanged retained old store, after review" },
    ] }] },
  ] }));
}
