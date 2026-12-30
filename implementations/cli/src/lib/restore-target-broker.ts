import { lstatSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { displayLabelStream } from "@cotal-ai/core";
import {
  assertMaintenanceLock, assertStoreIdentity, getSpaceAuth, parseRestoreGateProofs, readMaintenanceJournal,
  workspaceSecretStore, type CommitIntentRecord, type MaintenanceLock, type RestoreActiveRecord,
  type RestoreDegradedRecord, type RestoreManagerCommittedRecord,
} from "@cotal-ai/workspace";
import { c } from "../ui.js";
import { BrokerAnsweredError, hasDisplayLabelFiles, startsStack, type BrokerCheckCaller } from "./display-label-store.js";
import { attemptProcessesGone, startIsolatedBroker, type IsolatedBroker } from "./isolated-broker.js";
import { applyRestoreGateProofs, restoreGateIdentities, verifyLiveRestoreGates } from "./restore-gates.js";
import { RESTORE_TIMEOUT_MS } from "./restore-streams.js";

export type RecoverableRestoreRecord = CommitIntentRecord | RestoreManagerCommittedRecord | RestoreActiveRecord | RestoreDegradedRecord;

async function startTargetBroker(root: string, journal: RecoverableRestoreRecord, auth: Awaited<ReturnType<typeof getSpaceAuth>> | undefined): Promise<IsolatedBroker> {
  return startIsolatedBroker({ root, storeDir: journal.restore.target.path, space: journal.space, mode: journal.mode, auth, deadline: new Date(Date.now() + RESTORE_TIMEOUT_MS), label: "restore", attemptId: journal.restore.attemptId, initialScope: { profile: "restore", scope: { operation: "validate", stream: displayLabelStream(journal.space) } } });
}

/** Recover the recorded gate writes before a stopped target is exposed, or verify a proved live listener. */
export async function completeRestoreGates(root: string, attemptId: string, lock: MaintenanceLock, live?: { tls: boolean }): Promise<void> {
  assertMaintenanceLock(lock, root);
  const record = readMaintenanceJournal(root);
  if (!record || (record.state !== "commit-intent" && record.state !== "manager-committed" && record.state !== "degraded") || record.restore.attemptId !== attemptId)
    throw new Error(`restore attempt ${attemptId}: the journal changed before gate recovery`);
  if (record.launch.restoreGates === undefined) return;
  const proofs = parseRestoreGateProofs(record.launch.restoreGates);
  const { space, mode } = record;
  if (live) {
    const server = record.listenerProof?.serverEndpoint;
    if (!server) throw new Error(`restore attempt ${attemptId}: no bound listener proof for gate verification`);
    return verifyLiveRestoreGates({ root, space, mode, server }, proofs, live.tls);
  }
  assertNoMaintenanceBroker(root, record, lock, startsStack());
  assertStoreIdentity(record.restore.target);
  const auth = mode === "open" ? undefined : await getSpaceAuth(workspaceSecretStore(root), space);
  const ids = await restoreGateIdentities(root, space, mode === "open");
  const broker = await startTargetBroker(root, record, auth);
  try { await applyRestoreGateProofs(broker, space, ids, proofs); }
  finally { await broker.stop(); }
}

/** Runs `work` on a private broker over the stopped target. Whether the label stream's files are on disk
 *  is read before the broker opens and handed to `work`. The first failure is the one reported, and
 *  every failure names the label stream and ends with what the caller's command did not do (`ending`). */
export async function onTargetBroker(root: string, journal: RecoverableRestoreRecord, ending: "started" | "removed", work: (broker: IsolatedBroker, labelFiles: boolean) => Promise<void>): Promise<void> {
  const stream = displayLabelStream(journal.space);
  const named = (what: string, error: unknown) => new Error(`${stream}: could not establish read-only restore storage: ${what}: ${withoutStreamName((error as Error).message, stream)}; nothing was ${ending}`, { cause: error });
  let broker: IsolatedBroker;
  let labelFiles: boolean;
  let auth: Awaited<ReturnType<typeof getSpaceAuth>> | undefined;
  try {
    auth = journal.mode === "open" ? undefined : await getSpaceAuth(workspaceSecretStore(root), journal.space);
    labelFiles = hasDisplayLabelFiles(journal.restore.target.path, auth ? auth.account.pub : "$G", stream);
  } catch (error) { throw named("the stopped label store could not be read", error); }
  try { broker = await startTargetBroker(root, journal, auth); }
  catch (error) { throw named("the maintenance broker did not start", error); }
  let failure: unknown;
  try { await work(broker, labelFiles); }
  catch (error) {
    if (error instanceof BrokerAnsweredError) failure = error.closing(ending);
    else failure = (error as Error).message?.startsWith(`${stream}:`) ? error : named("the label stream could not be read", error);
  }
  try { await broker.stop(); } catch (error) { failure ??= named("the maintenance broker did not stop", error); }
  if (failure) throw failure;
}

export const withoutStreamName = (message: string, stream: string): string => message.startsWith(`${stream}: `) ? message.slice(stream.length + 2) : message;

/** An empty record that is older than this was left by a start that was interrupted, not by one still going
 *  on: a private broker whose start process is gone is stopped by its watchdog within 3.25 s (a check every
 *  250 ms, then 3 s before it is killed), and a start waits at most 15 s for its broker. 30 s leaves margin. */
const INTERRUPTED_START_AGE_MS = 30_000;

interface BrokerRecord { path: string; shape: "names" | "young" | "future" | "leftover" | "evidence" | "other" | "folder" | "special" }

const isPid = (pid: unknown): pid is number => typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0;
const pidGone = (pid: number): boolean => {
  try { process.kill(pid, 0); return false; } catch (error) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
};

/** Whether a broker started for this record has written its log: a start that died before any broker
 *  leaves that log absent or empty, one whose broker ran leaves the broker's startup lines in it. */
function brokerLogWritten(record: string): boolean {
  try { return lstatSync(record.replace(/\.pids$/, ".log")).size > 0; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

/** The handshake records that keep `attemptProcessesGone` from answering true, each with what it is: one
 *  that names a process not proven gone, or one that is empty, unreadable or names no process. A
 *  `leftover` is an empty regular file older than the bound with no broker log beside it; `evidence` is
 *  the same with a broker log, so a broker may run unwatched; `future` is an empty regular file whose time
 *  is later than now, so its age cannot be told. `special` is an entry that is not a regular file, `folder`
 *  the attempts folder itself when it cannot be listed: none of these three is ever offered for removal. */
function blockingBrokerRecords(root: string): BrokerRecord[] {
  const attempts = join(resolve(root), ".cotal", "maintenance", "attempts");
  let names: string[];
  try { names = readdirSync(attempts); } catch { return [{ path: attempts, shape: "folder" }]; }
  const blocking: BrokerRecord[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".pids"))) {
    const path = join(attempts, name);
    let named: unknown[] = [undefined];
    try {
      const pids = JSON.parse(readFileSync(path, "utf8")) as { broker?: unknown; watchdog?: unknown } | null;
      named = [pids?.broker, pids?.watchdog];
    } catch { /* unreadable */ }
    if (named.every(isPid)) {
      if (!named.every(pidGone)) blocking.push({ path, shape: "names" });
      continue;
    }
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) continue;
    const empty = stat.size === 0, future = stat.mtimeMs > Date.now(), old = Date.now() - stat.mtimeMs > INTERRUPTED_START_AGE_MS;
    blocking.push({ path, shape: !stat.isFile() ? "special" : !empty ? "other" : future ? "future" : !old ? "young" : brokerLogWritten(path) ? "evidence" : "leftover" });
  }
  return blocking;
}

/** Refuses a start while a record shows that a maintenance broker of this root may still hold the store. A
 *  record that only an interrupted start can have left is removed, and only under `lock`, which every
 *  creator of such a record holds from creating it until its watchdog is spawned, except the previous-store
 *  inspection broker (`inspectPreviousStore`), which starts with no lock held. That is safe because
 *  that broker can exist only while the journal is restore-ready: `cotal up` refuses a restore-ready journal
 *  right after reading it, `backup recover` takes no label step on it, and the callers of this check need a
 *  commit-intent, degraded or active journal, which only `writeRestoreCommitIntent` moves it on to, after
 *  the inspection and under the lock. */
export function assertNoMaintenanceBroker(root: string, journal: RecoverableRestoreRecord, lock: MaintenanceLock, caller: BrokerCheckCaller): void {
  if (attemptProcessesGone(root)) return;
  let blocking = blockingBrokerRecords(root);
  if (blocking.length && blocking.every((record) => record.shape === "leftover")) {
    assertMaintenanceLock(lock, root);
    for (const record of blocking) {
      rmSync(record.path);
      process.stderr.write(`${c.dim(`removed the leftover record of an interrupted start: ${record.path}`)}\n`);
    }
    if (attemptProcessesGone(root)) return;
    blocking = blockingBrokerRecords(root);
  }
  if (!blocking.length && attemptProcessesGone(root)) return;
  const stream = displayLabelStream(journal.space), store = journal.restore.target.path;
  const unreadable = blocking.find((record) => record.shape !== "names");
  if (unreadable?.shape === "folder") throw new Error(`${stream}: the folder ${unreadable.path} could not be read, so it cannot be shown that no maintenance broker holds ${store}; nothing was ${caller.ending}; this release has no command that clears it`);
  if (unreadable?.shape === "special") throw new Error(`${stream}: the entry at ${unreadable.path} is not a regular file, so it cannot be shown that no maintenance broker holds ${store}; nothing was ${caller.ending}; this release has no command that clears it`);
  if (unreadable?.shape === "future") throw new Error(`${stream}: the record of a maintenance broker at ${unreadable.path} is empty and its time lies in the future, so its age cannot be told; nothing was ${caller.ending}; remove that file once no broker of this root runs, or wait: this ends by itself once this computer's clock passes the record's time`);
  if (unreadable?.shape === "young") throw new Error(`${stream}: the record of a maintenance broker at ${unreadable.path} is empty; it was written less than ${INTERRUPTED_START_AGE_MS / 1000} seconds ago, so a start may still be under way; run ${caller.again} again in half a minute; nothing was ${caller.ending}`);
  if (unreadable) throw new Error(`${stream}: the record of a maintenance broker at ${unreadable.path} is empty, unreadable or names no process, so it cannot be shown that none holds ${store}; nothing was ${caller.ending}; remove that file once no broker of this root runs`);
  throw new Error(`${stream}: a maintenance broker this root started may still hold ${store}; its watchdog stops it within seconds, then run ${caller.again} again; nothing was ${caller.ending}`);
}
