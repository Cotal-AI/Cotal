import { lstatSync } from "node:fs";
import * as prompts from "../lib/prompts.js";
import type { ParsedArgs } from "@cotal-ai/core";
import {
  ConfirmationRequired,
  CommandFailure, acquireMaintenanceLock, assertSingleSpaceBroker, assessMaintenanceClaim, assessRestoreClaim, authDir,
  cleanupRestoreFallback, DISPLAY_LABEL_SEAL_OWED_REFUSAL, isCommandFailure, isMaintenanceError, oneLine, presentationOf,
  readMaintenanceJournal, recoverStaleMaintenanceClaim, releaseMaintenanceLock, writeResult, type Report,
  restoreLeftOut, restoreLeftOutParts, restoreLeftOutReason, restoreOnlyCopyClause, restoreOtherAccounts, restoreRolledBackRuns,
} from "@cotal-ai/workspace";
import { rollbackRestoreWithBroker } from "../lib/controller-restore.js";
import { heldClaim, restoreNextStep, rolledBackNotes } from "../lib/restore.js";
import { attemptProcessesGone } from "../lib/isolated-broker.js";
import { acquireStackOperationLock } from "../lib/stack-journal.js";
import { MissingFlags } from "../lib/missing-flags.js";
import { localDiagnostic } from "../telemetry.js";
import { foreignEntriesRefusal, listEntries, oldStoreForeignEntries } from "../lib/store-dir.js";
import { cotalRoot } from "../lib/paths.js";
import { canPrompt } from "./meshes-wizard.js";
import { recoverLabelStep, takesLabelStep } from "./backup-label-removal.js";

type RecoveryRecord = NonNullable<ReturnType<typeof readMaintenanceJournal>> & { state: "restore-ready" | "active" };

/** The original journal and full attempt are the target, never the source artifact or active selection. */
export async function backupMaintenance(args: ParsedArgs): Promise<void> {
  const [mode, attemptId] = args.positionals as ["recover" | "cleanup-fallback", string];
  const root = cotalRoot(), presentation = presentationOf(args.values);
  const discardHistory = args.values["discard-history"] === true;
  let recorded: ReturnType<typeof readMaintenanceJournal>;
  try { assertSingleSpaceBroker(authDir(root), `cotal backup ${mode}`); recorded = readMaintenanceJournal(root); }
  catch (error) { throw new CommandFailure("refused", isMaintenanceError(error) && error.code === "journal-missing" ? "TARGET_NOT_FOUND" : "LIFECYCLE_BLOCKED", "the local root has no safely readable single-space maintenance record; no recovery or cleanup was attempted", { target: { root, attemptId } }); }
  if (attemptId.startsWith("backup-")) return recoverBackupAttempt(args, root, recorded, attemptId);
  if (!recorded || !("restore" in recorded) || recorded.restore.attemptId !== attemptId) throw new CommandFailure("refused", "TARGET_NOT_FOUND", "no maintenance record at this root names that full restore attempt; no source manifest or prefix was used", { target: { root, attemptId }, remedy: recorded && "restore" in recorded ? `this root holds restore attempt ${recorded.restore.attemptId} (state ${recorded.state}); ${restoreNextStep(recorded.state, recorded.restore.attemptId, recorded, { previewDiscard: discardHistory })}` : mode === "cleanup-fallback" ? "this root holds no restore attempt. Check that you are in the original project folder before retrying" : "this root holds no restore attempt; `cotal status` shows its maintenance state" });
  if (mode === "recover" && takesLabelStep(recorded) && await recoverLabelStep(args, root, recorded, attemptId, presentation)) return;
  if (mode === "recover" && recorded.state !== "restore-ready") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "pre-commit recovery requires restore-ready; a committed, active or degraded restore must recover forward instead of rolling back", { target: { root, space: recorded.space, attemptId, state: recorded.state }, remedy: restoreNextStep(recorded.state, attemptId, recorded, { forwardOnly: true }) });
  if (mode === "cleanup-fallback" && recorded.state !== "active") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "fallback cleanup requires the matching healthy active restore; no stopped or degraded state was promoted", { target: { root, space: recorded.space, attemptId, state: recorded.state }, remedy: restoreNextStep(recorded.state, attemptId, recorded) });
  if (mode === "cleanup-fallback" && "launch" in recorded && recorded.launch.displayLabelSealOwed === true) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", DISPLAY_LABEL_SEAL_OWED_REFUSAL, { target: { root, space: recorded.space, attemptId, state: recorded.state }, remedy: restoreNextStep(recorded.state, attemptId, recorded) });
  const snapshot = recorded as RecoveryRecord;
  const target = { root, space: snapshot.space, attemptId, revision: snapshot.revision };
  const restore = snapshot.restore;
  // A registry-only restore left every other stream out, a full restore of an artifact with no runs
  // left the runs out, one of an artifact older than the cut it replaced left out what was written
  // since, and any restore left out another account's streams in the store it replaced, so its
  // previous store holds their only copy: the preview warns, and the delete needs --discard-history.
  const leftOut = mode === "cleanup-fallback" ? restoreLeftOut(snapshot) : undefined;
  const onlyCopy = leftOut ? restore.previousSource?.identity.path : undefined;
  const parts = restoreLeftOutParts(snapshot);
  const onlyCopyText = `${restoreLeftOutReason(snapshot)}, so the previous store at ${onlyCopy} ${restoreOnlyCopyClause(parts, "hold", { tail: " it left out" })}`;
  // A restore over a newer cut also names each run it rolled back and the steps open again.
  const rolledBack = onlyCopy ? restoreRolledBackRuns(snapshot) : { runs: [], more: 0 };
  const otherAccounts = onlyCopy ? restoreOtherAccounts(snapshot) : [];
  // A file in the old store that no Cotal store writes is someone's, so the preview names it and the
  // cleanup refuses until it is moved out.
  const oldStore = mode === "cleanup-fallback" ? restore.previousSource?.identity.path : undefined;
  const foreign = oldStoreForeignEntries(oldStore);
  const retry = `cotal backup ${mode} ${attemptId} --yes${discardHistory ? " --discard-history" : ""}`;
  const keepHistory = onlyCopy ? `. ${onlyCopyText[0]!.toUpperCase()}${onlyCopyText.slice(1)}. Keep that store unless you choose to discard that data.` : "";
  const historyWarnings = onlyCopy ? [{ code: "HISTORY_ONLY_IN_PREVIOUS_STORE", target: { space: snapshot.space, previousStore: onlyCopy, ...(otherAccounts.length ? { otherAccounts } : {}), ...(rolledBack.runs.length ? { rolledBackRuns: rolledBack.runs } : {}) }, message: `${onlyCopyText[0]!.toUpperCase()}${onlyCopyText.slice(1)}. Cleanup deletes it only with --discard-history.` }] : [];
  const assessment = snapshot.state === "restore-ready" ? assessRestoreClaim(snapshot, { unrecordedOwnersDead: attemptProcessesGone(root) }) : null;
  const claim = snapshot.state === "restore-ready" ? snapshot.claim : undefined;
  const preview = { kind: "backup-maintenance-preview", operation: mode, ...target, state: snapshot.state, preservedSource: snapshot.source.path, restoreTarget: restore.targetPath, previousSource: restore.previousSource?.identity.path ?? null, previousSourceForeignEntries: foreign, restoreMethod: restore.method, selection: restore.selection ?? null, claimAssessment: assessment, claimDeadline: claim?.deadline ?? null, claimHolderPid: claim?.coordinator.pid ?? null, effectAttempted: false, nativeGuardsStillRequired: true };
  if (args.values["dry-run"]) {
    writeResult(presentation, { command: `backup ${mode}`, target, result: preview, warnings: historyWarnings }, (data): Report => ({ sections: [{ title: "Maintenance operation plan", blocks: [
      { kind: "fields", rows: [["Operation", data.operation], ["Root", data.root], ["Space", data.space], ["Restore attempt", data.attemptId], ["Journal revision", String(data.revision)], ["Recorded state", data.state], ["Preserved source", data.preservedSource], ["Restore target", data.restoreTarget], ["Previous source", data.previousSource ?? (data.restoreMethod === "disaster" ? "none retained; the restore replaced a missing source" : "not recorded")], ["Claim observation", data.claimAssessment ?? "not a pre-commit claim"], ...(data.claimDeadline ? [["Claim deadline", data.claimDeadline], ["Restore process", String(data.claimHolderPid)]] as [string, string][] : [])] },
      ...(rolledBack.runs.length ? [{ kind: "lines" as const, lines: rolledBackNotes(rolledBack) }] : []),
      ...(foreign.length ? [{ kind: "lines" as const, lines: [{ text: `The previous store ${oldStore} also holds ${listEntries(foreign)}, which no Cotal store writes, so apply refuses and deletes nothing until ${foreign.length === 1 ? "it is" : "they are"} moved out.`, tone: "waiting" as const }] }] : []),
      { kind: "lines", lines: [mode === "recover" ? "Apply requires the restore process and every recorded watchdog and broker proven dead, and either every broker this root started proven gone or the claim deadline passed. It uses native rollback; a live or ambiguous owner refuses. No coordinator override or process kill is supplied." : data.restoreMethod === "disaster" ? "Apply retires the completed restore journal after the native healthy-active and finalization checks. This restore retained no old store, so nothing is removed, and the active restored target is never deleted." : `Apply removes only the matching unchanged old-store identity after the native healthy-active and finalization checks${onlyCopy ? `, and only with --discard-history, because that store ${restoreOnlyCopyClause(parts, "hold", { tail: " this restore left out" })}` : ""}. It never deletes the active restored target and retires the completed restore journal only after cleanup.`, "Preview took no maintenance lock and made no filesystem change. Store identity, liveness and journal revision must pass again at apply; this is not permission to delete a path by hand."] },
    ] }] }));
    return;
  }
  if (foreign.length) throw foreignEntriesRefusal(oldStore!, foreign, "the previous store", `nothing was deleted${keepHistory}`, `\`${retry}\``, target);
  if (onlyCopy && !discardHistory)
    throw localDiagnostic(new MissingFlags(`${onlyCopyText}, and cleanup deletes it only with --discard-history; nothing was deleted`, `keep that store, or delete it and the ${leftOut} it holds with \`cotal backup cleanup-fallback ${attemptId} --yes --discard-history\``, target));
  if (!args.values.yes) {
    if (!canPrompt() || presentation === "json") throw new ConfirmationRequired("scripted maintenance recovery/cleanup requires --yes after reviewing the exact attempt and paths", { target, remedy: `review it with \`cotal backup ${mode} ${attemptId} --dry-run\`, then run \`${retry}\`` });
    const confirmed = await prompts.confirm({ message: `${mode === "recover" ? "Recover the stale pre-commit attempt" : restore.method === "disaster" ? "Retire the completed restore journal for" : onlyCopy ? `Remove the unchanged retained old source, which ${restoreOnlyCopyClause(parts, "hold", { tail: " the restore left out" })}, for` : "Remove only the unchanged retained old source for"} ${oneLine(attemptId)} in ${oneLine(snapshot.space)}? Root ${oneLine(root)}; source ${oneLine(mode === "recover" ? snapshot.source.path : restore.previousSource?.identity.path ?? "not recorded")}. No live-owner, identity or journal guard is bypassed.`, initialValue: false });
    if (prompts.isCancel(confirmed) || !confirmed) {
      writeResult(presentation, { command: `backup ${mode}`, target, result: { kind: "backup-maintenance-cancelled", operation: mode, changed: false }, noOp: true }, () => ({ sections: [{ title: "Maintenance state kept", blocks: [{ kind: "lines", lines: ["No recovery, cleanup or process signal was requested."] }] }] }));
      return;
    }
  }
  let lock: ReturnType<typeof acquireMaintenanceLock> | undefined;
  let invoked = false;
  let result: { kind: string; operation: string; root: string; space: string; attemptId: string; state: string; preservedSource: string; activeTarget: string | null; restoreMethod: string; historyDiscarded?: boolean; originalRevision: number; processSignals: false } | undefined;
  let failure: CommandFailure | undefined;
  let fatal: unknown;
  try {
    lock = acquireStackOperationLock(root);
    assertSingleSpaceBroker(authDir(root), `cotal backup ${mode}`);
    const current = readMaintenanceJournal(root);
    if (!current || current.revision !== snapshot.revision || current.state !== snapshot.state || !("restore" in current) || current.restore.attemptId !== attemptId) throw new CommandFailure("refused", "CONFLICT", "the reviewed maintenance journal changed; no recovery or cleanup was submitted", { target });
    if (mode === "recover") {
      if (current.state !== "restore-ready") throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", "pre-commit recovery requires restore-ready; no rollback was submitted", { target, remedy: restoreNextStep(current.state, attemptId, current) });
      const unrecordedOwnersDead = attemptProcessesGone(root);
      const held = assessRestoreClaim(current, { unrecordedOwnersDead });
      if (held !== "stale") throw heldClaim(root, attemptId, current.claim, "cotal backup recover", held);
      invoked = true;
      const ready = rollbackRestoreWithBroker(lock, { unrecordedOwnersDead });
      result = { kind: "backup-attempt-recovered", operation: mode, root, space: ready.space, attemptId, state: ready.state, preservedSource: ready.source.path, activeTarget: null, restoreMethod: restore.method, historyDiscarded: false, originalRevision: snapshot.revision, processSignals: false };
    } else {
      invoked = true;
      const active = cleanupRestoreFallback(lock, attemptId, { discardHistory });
      result = { kind: "backup-fallback-cleaned", operation: mode, root, space: active.space, attemptId, state: "completed-restore-journal-retired", preservedSource: active.source.path, activeTarget: active.restore.target.path, restoreMethod: active.restore.method, ...(onlyCopy && parts.maybe && !parts.known && !parts.sure ? {} : { historyDiscarded: Boolean(onlyCopy) }), originalRevision: snapshot.revision, processSignals: false };
    }
  } catch (error) {
    // A file put into the old store after the check above is refused by the cleanup itself, which
    // moves that store back first.
    if (isMaintenanceError(error) && error.code === "store-holds-foreign-entries") error = new CommandFailure("refused", "CONFLICT", `${error.message}; it was not deleted${keepHistory}`, { target, remedy: `move them out of that store, then run \`${retry}\` again` });
    fatal = isCommandFailure(error) ? error : new CommandFailure(invoked ? "unknown" : "refused", invoked ? "OPERATION_UNKNOWN" : "LIFECYCLE_BLOCKED", invoked ? "the native maintenance operation did not confirm completion; the original attempt was not retried" : "the native maintenance preflight or lock refused before operation submission", { target, ...(isMaintenanceError(error) ? { native: { code: error.code } } : {}), remedy: "re-read the original maintenance attempt and retain both source and target until its native recovery state is established" });
  } finally {
    if (lock) {
      try { releaseMaintenanceLock(lock); }
      catch {
        if (result) failure = new CommandFailure("partial", "OPERATION_PARTIAL", "the native operation returned its result, but maintenance-lock cleanup was not confirmed", { target, changed: [result] });
        else if (!fatal) fatal = new CommandFailure("unknown", "OPERATION_UNKNOWN", "maintenance-lock cleanup is unconfirmed; no operation was retried", { target });
      }
    }
  }
  if (fatal) throw fatal;
  writeResult(presentation, { command: `backup ${mode}`, target, result: result!, failure, ...(mode === "cleanup-fallback" && parts.maybe && !parts.known && !parts.sure ? { warnings: [{ code: "DISPLAY_LABEL_HISTORY_DISCARDED_UNPROVED", target: { space: snapshot.space, previousStore: onlyCopy }, message: "The deleted previous store may have held display label history; no inspection proved that it did." }] } : {}) }, (data): Report => ({ sections: [{ title: mode === "recover" ? "Stale restore attempt recovered" : data.restoreMethod === "disaster" ? "Completed restore journal retired" : "Retained old source cleaned", blocks: [
    { kind: "fields", rows: [["Root", data.root], ["Space", data.space], ["Restore attempt", data.attemptId], ["State", data.state], ["Preserved source", data.preservedSource], ["Active target", data.activeTarget ?? "not activated by this operation"], ["Process signals", "none"]] },
    { kind: "lines", lines: [{ text: mode === "recover" ? "The native stale-attempt rollback returned the source to its ready state. No live coordinator override, broker start or restore retry was performed. Resuming the space remains a separate guarded operation." : data.restoreMethod === "disaster" ? "This restore replaced a missing source and retained no old store, so nothing was removed. The completed restore journal was retired after the native finalization checks, so a later down --preserve-state can start a new backup cycle. The restored target was not deleted." : `Native cleanup completed for the recorded old-source identity and retired the completed restore journal.${onlyCopy ? ` That store ${restoreOnlyCopyClause(parts, "hold", { tail: " the restore left out" }).replace(/holds the only copy/g, "held the only copy").replace("has a display label stream", "had a display label stream").replace("may hold", "may have held")}. It was deleted.` : ""} The restored target was not deleted. No broad reset, identity rotation or live process signal was performed.`, tone: "hint" }] },
  ] }, ...(mode === "recover" ? [{ title: "Next", blocks: [{ kind: "commands" as const, items: [
    { command: "cotal up", description: "Resume the space from its preserved state" },
    { command: "cotal backup restore <directory>", description: "Try the restore again from its artifact" },
  ] }] }] : [])] }));
}

/** Release an interrupted `backup create`: once its claim is stale, remove only the paths it owns
 *  (its partial artifact, clone and broker files, each matched by inode) and return the cut to ready.
 *  A published artifact is kept. */
async function recoverBackupAttempt(args: ParsedArgs, root: string, recorded: ReturnType<typeof readMaintenanceJournal>, attemptId: string): Promise<void> {
  const presentation = presentationOf(args.values);
  if (recorded?.state !== "claimed" || recorded.claim.attemptId !== attemptId)
    throw new CommandFailure("refused", "TARGET_NOT_FOUND", "no maintenance record at this root names that backup attempt; nothing was removed", { target: { root, attemptId }, remedy: recorded?.state === "claimed" ? `this root holds backup attempt ${recorded.claim.attemptId}; release it with \`cotal backup recover ${recorded.claim.attemptId} --yes\`` : "cotal status shows this root's maintenance state" });
  const target = { root, space: recorded.space, attemptId, revision: recorded.revision };
  const claim = recorded.claim, paths = (claim.ownedPaths ?? []).map((owned) => owned.path);
  if (args.values["dry-run"]) {
    const assessment = assessMaintenanceClaim(claim, { unrecordedOwnersDead: attemptProcessesGone(root) });
    writeResult(presentation, { command: "backup recover", target, result: { kind: "backup-maintenance-preview", operation: "recover", ...target, state: recorded.state, claimAssessment: assessment, claimDeadline: claim.deadline, claimHolderPid: claim.coordinator.pid, ownedPaths: paths, effectAttempted: false } }, (data): Report => ({ sections: [{ title: "Maintenance operation plan", blocks: [
      { kind: "fields", rows: [["Operation", data.operation], ["Root", data.root], ["Space", data.space], ["Backup attempt", data.attemptId], ["Recorded state", data.state], ["Claim observation", data.claimAssessment], ["Claim deadline", data.claimDeadline], ["Backup process", String(data.claimHolderPid)]] },
      { kind: "lines", lines: [...data.ownedPaths.map((path) => `Removes ${path}`), "Apply requires the backup process and its recorded watchdog and broker proven dead, and either every broker this root started proven gone or the claim deadline passed. It removes only these paths, each matched by inode, and keeps a published artifact. Preview took no maintenance lock and made no filesystem change."] },
    ] }] }));
    return;
  }
  if (!args.values.yes) {
    if (!canPrompt() || presentation === "json") throw new ConfirmationRequired("scripted maintenance recovery/cleanup requires --yes after reviewing the exact attempt and paths", { target, remedy: `review it with \`cotal backup recover ${attemptId} --dry-run\`, then run \`cotal backup recover ${attemptId} --yes\`` });
    const confirmed = await prompts.confirm({ message: `Release the interrupted backup ${oneLine(attemptId)} in ${oneLine(recorded.space)}? Root ${oneLine(root)}; removes ${paths.map(oneLine).join(", ") || "nothing"}. No live-owner, identity or journal guard is bypassed.`, initialValue: false });
    if (prompts.isCancel(confirmed) || !confirmed) {
      writeResult(presentation, { command: "backup recover", target, result: { kind: "backup-maintenance-cancelled", operation: "recover", changed: false }, noOp: true }, () => ({ sections: [{ title: "Maintenance state kept", blocks: [{ kind: "lines", lines: ["No recovery, cleanup or process signal was requested."] }] }] }));
      return;
    }
  }
  const lock = acquireStackOperationLock(root);
  try {
    const current = readMaintenanceJournal(root);
    if (current?.state !== "claimed" || current.revision !== recorded.revision || current.claim.attemptId !== attemptId) throw new CommandFailure("refused", "CONFLICT", "the reviewed maintenance journal changed; nothing was removed", { target });
    try { recoverStaleMaintenanceClaim(lock, { unrecordedOwnersDead: attemptProcessesGone(root) }); }
    catch (error) {
      if (isMaintenanceError(error) && ["claim-not-expired", "claim-live", "claim-owner-ambiguous"].includes(error.code))
        throw heldClaim(root, attemptId, current.claim, "cotal backup recover", error.code === "claim-owner-ambiguous" ? "ambiguous" : "live");
      throw new CommandFailure("unknown", "OPERATION_UNKNOWN", "the interrupted backup's removal did not confirm; its claim is kept for a retry", { target, ...(isMaintenanceError(error) ? { native: { code: error.code } } : {}), remedy: `run \`cotal backup recover ${attemptId} --yes\` again` });
    }
  } finally {
    releaseMaintenanceLock(lock);
  }
  const kept = paths.filter((path) => lstatSync(path, { throwIfNoEntry: false }));
  writeResult(presentation, { command: "backup recover", target, result: { kind: "backup-attempt-recovered", operation: "recover", ...target, state: "ready", removed: paths.filter((path) => !kept.includes(path)), kept } }, (data): Report => ({ sections: [{ title: "Interrupted backup released", blocks: [
    { kind: "fields", rows: [["Root", data.root], ["Space", data.space], ["Backup attempt", data.attemptId], ["State", data.state]] },
    { kind: "lines", lines: [...data.removed.map((path) => `Removed ${path}`), ...data.kept.map((path) => `Kept ${path}: a published artifact, or no longer this attempt's`), { text: "The preserved cut is ready again.", tone: "hint" }] },
  ] }, { title: "Next", blocks: [{ kind: "commands", items: [
    { command: "cotal backup create <directory>", description: "Create a new backup from the preserved cut" },
    { command: "cotal up", description: "Resume the space from its preserved state" },
  ] }] }] }));
}
