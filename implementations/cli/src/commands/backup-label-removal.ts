import * as prompts from "../lib/prompts.js";
import type { ParsedArgs } from "@cotal-ai/core";
import { displayLabelStream } from "@cotal-ai/core";
import {
  CommandFailure, ConfirmationRequired, assertSingleSpaceBroker, authDir, isCommandFailure, oneLine, readMaintenanceJournal,
  releaseMaintenanceLock, writeResult, type CommitIntentRecord, type MaintenanceLock, type Presentation, type Report,
} from "@cotal-ai/workspace";
import { BrokerAnsweredError, isEarlierReleaseIntent, labelFilesListed } from "../lib/display-label-store.js";
import { ListenerRunning, removeLabelStreamOfStoppedTarget } from "../lib/label-stream-removal.js";
import { displayCmd } from "../lib/self-exec.js";
import { withoutStreamName } from "../lib/restore.js";
import { acquireStackOperationLock } from "../lib/stack-journal.js";
import { canPrompt } from "./meshes-wizard.js";

type Recorded = NonNullable<ReturnType<typeof readMaintenanceJournal>>;

/** Whether `backup recover` takes the label step for this root's journal: an earlier release's commit intent. */
export function takesLabelStep(recorded: Recorded): recorded is CommitIntentRecord {
  return recorded.state === "commit-intent" && isEarlierReleaseIntent(recorded);
}

/** `cotal backup recover` for an earlier release's interrupted restore whose stopped target holds label
 *  stream files. `--dry-run` reads the journal and the directory listing alone. `--yes` takes the root's
 *  lock, opens the target as `cotal up` would and removes the label stream only if it is not an empty one
 *  that `cotal up` accepts (sealed, or left unsealed and empty by a crash). Returns false when the answer is the usual refusal: no label files, or nothing to remove. */
export async function recoverLabelStep(args: ParsedArgs, root: string, recorded: CommitIntentRecord, attemptId: string, presentation: Presentation): Promise<boolean> {
  const stream = displayLabelStream(recorded.space);
  const target = { root, space: recorded.space, attemptId, revision: recorded.revision };
  let listed: boolean;
  try { listed = labelFilesListed(recorded.restore.targetPath, recorded.space); }
  catch (error) { throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", `${stream}: the display label files of the stopped target ${recorded.restore.targetPath} could not be listed: ${withoutStreamName((error as Error).message, stream)}; nothing was removed`, { target, cause: error }); }
  if (!listed) return false;
  if (args.values["dry-run"]) {
    writeResult(presentation, { command: "backup recover", target, result: { kind: "backup-maintenance-preview", operation: "recover", ...target, state: recorded.state, restoreTarget: recorded.restore.targetPath, labelStream: stream, effectAttempted: false } }, (data): Report => ({ sections: [{ title: "Maintenance operation plan", blocks: [
      { kind: "fields", rows: [["Operation", data.operation], ["Root", data.root], ["Space", data.space], ["Restore attempt", data.attemptId], ["Journal revision", String(data.revision)], ["Recorded state", data.state], ["Restore target", data.restoreTarget], ["Label stream", data.labelStream]] },
      { kind: "lines", lines: [`If the target is stopped, apply opens it privately and removes ${data.labelStream} only if it is not an empty display label stream that \`cotal up\` accepts (sealed, or left unsealed and empty by a crash). For such a stream it refuses, removes nothing, and the next step is \`cotal up\`. Nothing was changed: preview took no maintenance lock, started no broker and made no filesystem change.`] },
    ] }] }));
    return true;
  }
  if (!args.values.yes) {
    if (!canPrompt() || presentation === "json") throw new ConfirmationRequired("scripted maintenance recovery/cleanup requires --yes after reviewing the exact attempt and paths", { target, remedy: `review it with \`cotal backup recover ${attemptId} --dry-run\`, then run \`cotal backup recover ${attemptId} --yes\`` });
    const confirmed = await prompts.confirm({ message: `Open the stopped target of ${oneLine(attemptId)} in ${oneLine(recorded.space)} and remove ${stream} only if it is not an empty display label stream that \`cotal up\` accepts (sealed, or left unsealed and empty by a crash)? Root ${oneLine(root)}.`, initialValue: false });
    if (prompts.isCancel(confirmed) || !confirmed) {
      writeResult(presentation, { command: "backup recover", target, result: { kind: "backup-maintenance-cancelled", operation: "recover", changed: false }, noOp: true }, () => ({ sections: [{ title: "Maintenance state kept", blocks: [{ kind: "lines", lines: ["No recovery, cleanup or process signal was requested."] }] }] }));
      return true;
    }
  }
  return removeUnderLock(root, recorded, attemptId, target, presentation);
}

async function removeUnderLock(root: string, recorded: CommitIntentRecord, attemptId: string, target: { root: string; space: string; attemptId: string; revision: number }, presentation: Presentation): Promise<boolean> {
  let lock: MaintenanceLock | undefined;
  let removing = false;
  let removed: { stream: string; rows: number } | undefined;
  let fatal: unknown;
  try {
    lock = acquireStackOperationLock(root);
    assertSingleSpaceBroker(authDir(root), "cotal backup recover");
    const current = readMaintenanceJournal(root);
    if (!current || current.revision !== recorded.revision || current.state !== recorded.state || !("restore" in current) || current.restore.attemptId !== attemptId)
      throw new CommandFailure("refused", "CONFLICT", "the reviewed maintenance journal changed; no recovery or cleanup was submitted", { target });
    removed = await removeLabelStreamOfStoppedTarget(root, recorded, lock, (stream, rows) => {
      removing = true;
      if (presentation !== "json") process.stderr.write(`Removing ${stream}: ${rows} ${rows === 1 ? "row" : "rows"}\n`);
    });
  } catch (error) {
    const remedy = removing ? "run `cotal backup recover " + attemptId + " --dry-run` to see whether the stream is still there"
      : error instanceof ListenerRunning ? `run \`${displayCmd()} up\``
      : error instanceof BrokerAnsweredError ? undefined
      : "check the stopped target and the root's processes, then run the command again";
    fatal = isCommandFailure(error) ? error : new CommandFailure(removing ? "unknown" : "refused", removing ? "OPERATION_UNKNOWN" : "LIFECYCLE_BLOCKED", removing ? "the label stream removal did not confirm completion; it was not retried" : (error as Error).message, { target, remedy });
  } finally {
    if (lock) {
      try { releaseMaintenanceLock(lock); }
      catch { if (!fatal) fatal = new CommandFailure("unknown", "OPERATION_UNKNOWN", "maintenance-lock cleanup is unconfirmed; no operation was retried", { target }); }
    }
  }
  if (fatal) throw fatal;
  if (!removed) return false;
  const result = { kind: "backup-label-stream-removed", operation: "recover", root, space: recorded.space, attemptId, state: recorded.state, stream: removed.stream, rows: removed.rows, originalRevision: recorded.revision, processSignals: false };
  writeResult(presentation, { command: "backup recover", target, result }, (data): Report => ({ sections: [{ title: "Display label stream removed", blocks: [
    { kind: "fields", rows: [["Root", data.root], ["Space", data.space], ["Restore attempt", data.attemptId], ["State", data.state], ["Removed stream", data.stream], ["Rows it held", String(data.rows)], ["Process signals", "none"]] },
    { kind: "lines", lines: ["Only this stream was removed from the stopped target. The journal, the other streams and the previous store were not changed. Bare up now creates and seals the stream empty and continues the attempt."] },
  ] }, { title: "Next", blocks: [{ kind: "commands" as const, items: [{ command: "cotal up", description: "Continue the interrupted restore" }] }] }] }));
  return true;
}
