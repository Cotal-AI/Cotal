import { join } from "node:path";
import { JetStreamApiError } from "@nats-io/jetstream";
import { CotalEndpoint, mintCreds, newIdentity } from "@cotal-ai/core";
import { CommandFailure, boundedValue, brokerUrlKey, isCommandFailure, loadMeshes, localProcessPath, NATS_PIDFILE, oneLine, resolveMeshTarget, type MeshTarget } from "@cotal-ai/workspace";
import { pidfileState } from "../commands/down.js";
import { shellWord } from "./endpoint-errors.js";
import { readOwnedLogTail, readServiceLog } from "./service-process.js";
import { serviceInstances, instanceProjection, observeServiceProcess } from "./service-instances.js";
import { readStackJournal, STACK_DEFINITION, stackStartedWithoutManager } from "./stack-journal.js";

/** What the running local broker's own log says about its JetStream store: a write it could not
 *  make, or damage it found in a stored file. nats-server reports a stream's write error natively
 *  only through `healthz`, which needs a system-account user, so this reads the log the broker writes
 *  on this machine: a bounded tail, and only lines tagged with the running broker's process id since
 *  its last start. A broker whose log is not on this machine is not checked. `full` is
 *  {@link storeFull}'s reading instead. */
export type StoreWriteObservation =
  | { state: "write-failed"; pid: number; log: string; at: string; cause: string; path: string | null; jetStreamDisabled: boolean }
  | { state: "damaged"; pid: number; log: string; at: string; warning: string }
  | { state: "full"; used: number; cap: number; path: string }
  | { state: "none-recorded"; pid: number; log: string }
  | { state: "not-checked"; reason: string };

/** The store a space's broker started from `root` runs on, and its `--max-file-store` cap, as this
 *  machine records them: the stack journal's broker inputs, else the space's registration, else the
 *  default `.cotal/nats` with no cap. */
export function recordedStore(root: string, space: string): { path: string; cap?: number } {
  const stack = readStackJournal(root)?.journal;
  const recorded = stack?.space === space && stack.broker ? stack.broker : loadMeshes().find((mesh) => mesh.space === space && mesh.root === root);
  return storeLocation(root, recorded);
}

/** Local store details only when the journal or a local start record names this broker. */
export function recordedStoreAtBroker(root: string, space: string, server: string): ReturnType<typeof recordedStore> | undefined {
  const inputs = localBrokerInputs(root, space, server, readStackJournal(root));
  return inputs && storeLocation(root, inputs);
}

function localBrokerInputs(root: string, space: string, server: string, record: ReturnType<typeof readStackJournal>) {
  const stack = record?.journal;
  if (stack) return stack.space === space && brokerUrlKey(stack.server) === brokerUrlKey(server) ? stack.broker : undefined;
  return loadMeshes().find(mesh => mesh.space === space && mesh.root === root && mesh.origin === "up" && brokerUrlKey(mesh.server) === brokerUrlKey(server));
}

function storeLocation(root: string, recorded: { storeDir?: string; maxFileStore?: number } | undefined): { path: string; cap?: number } {
  return { path: recorded?.storeDir ?? join(root, ".cotal", "nats"), ...(recorded?.maxFileStore !== undefined ? { cap: recorded.maxFileStore } : {}) };
}

/** Whether `error`, or an error that caused it, is JetStream's 10023, insufficient resources, which
 *  the broker answers to every file-store write while its store holds more than its cap. */
export function storeRefusedWrite(error: unknown): boolean {
  for (let e: unknown = error; e instanceof Error; e = e.cause) if (e instanceof JetStreamApiError && e.code === 10023) return true;
  return false;
}

/** The broker's timeout behind a control credential that could not be prepared: the refused
 *  TARGET_UNAVAILABLE the workspace raises with that timeout as its cause. Undefined for every other
 *  error, so a manager's own answer is never read as one. */
export function preparationTimeout(error: unknown): Error | undefined {
  if (!isCommandFailure(error) || error.outcome !== "refused" || error.code !== "TARGET_UNAVAILABLE") return undefined;
  return error.cause instanceof Error && error.cause.name === "TimeoutError" ? error.cause : undefined;
}

/** JetStream's stream-store failure, whose message is the native write error. */
export function storeWriteError(error: unknown): error is JetStreamApiError {
  return error instanceof JetStreamApiError && error.code === 10077;
}

/** The refusal of a manager stop on a full store. Its native stop rides a control credential whose
 *  issuance record must be stored before the credential is released (SPEC 13.15), and a store over
 *  its cap refuses that write as every other, so the stop refuses before any signal. */
export function fullStoreStopRefusal(stopping: string, store: { path: string; cap?: number } | undefined, outcome: string, target: Record<string, unknown>, remedy: string): CommandFailure {
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the broker's JetStream store${store ? ` ${store.path}` : ""} is full${store?.cap !== undefined ? ` at its --max-file-store cap of ${store.cap} bytes` : ""}, and stopping ${stopping} needs a credential whose issuance record the full store cannot take; ${outcome}`, {
    target: { ...target, ...(store ? { store: store.path, ...(store.cap !== undefined ? { cap: store.cap } : {}) } : {}) },
    native: { code: "10023" },
    remedy,
  });
}

/** One read of the bytes `target`'s space holds in its broker's file store, over an observer
 *  credential, which writes nothing. Undefined for a user-auth space, for which this machine mints
 *  no observer, and when the read fails. */
export async function readStoredBytes(target: MeshTarget, name: string): Promise<number | undefined> {
  if (target.mode === "user") return undefined;
  const id = newIdentity();
  let ep: CotalEndpoint | undefined;
  try {
    ep = new CotalEndpoint({ space: target.space, servers: target.server, tls: target.tlsRequired, creds: target.auth ? await mintCreds(target.auth, id, "observer") : undefined, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { id: id.id, name, kind: "endpoint" } });
    ep.on("error", () => {});
    ep.on("warning", () => {});
    await ep.start();
    return await ep.storedBytes();
  } catch {
    return undefined;
  } finally {
    await ep?.stop().catch(() => {});
  }
}

/** A space holding more JetStream file storage than its broker's recorded cap. nats-server refuses
 *  every write once its stored bytes exceed `max_file_store`, so nothing more is stored until room is
 *  made. Undefined when no cap is recorded, as nats-server then sizes the store from the free disk at
 *  start, or while the space is under its cap. */
export function storeFull(root: string, space: string, used: number): Extract<StoreWriteObservation, { state: "full" }> | undefined {
  let store: ReturnType<typeof recordedStore>;
  try { store = recordedStore(root, space); } catch { return undefined; }
  return store.cap !== undefined && used > store.cap ? { state: "full", used, cap: store.cap, path: store.path } : undefined;
}

/** The step that repairs the store write `failed` names, by its cause: a permission this account
 *  lost, a read-only file system, a full disk, or else the cause as the broker logged it. It names the
 *  store this machine records for `space` at `root`, else the file the write failed on. */
export function storeWriteRepair(failed: Extract<StoreWriteObservation, { state: "write-failed" }>, root: string | undefined, space: string): string {
  let store: string | undefined;
  try { store = root ? recordedStore(root, space).path : undefined; } catch { store = undefined; }
  const where = store ?? failed.path ?? "the broker's store";
  if (/permission denied|operation not permitted/i.test(failed.cause)) return `make ${where} writable by this account again${store ? `, as chmod -R u+w ${shellWord(store)} does` : ""}`;
  if (/read-only file system/i.test(failed.cause)) return `make the file system that holds ${where} writable again`;
  if (/no space left|quota exceeded/i.test(failed.cause)) return `free space on the disk that holds ${where}`;
  return `fix what failed the write to ${where}: ${failed.cause}`;
}

/** Keep a deliberately omitted manager out of the restart of the broker named by the journal. */
export function storeWriteRestart(root: string | undefined, space: string, server: string): string {
  try {
    const journal = root === undefined ? undefined : readStackJournal(root)?.journal;
    if (journal?.space === space && brokerUrlKey(journal.server) === brokerUrlKey(server) && stackStartedWithoutManager(journal))
      return "cotal up --no-manager";
  } catch { /* an unreadable journal cannot attribute a launch option */ }
  return "cotal up";
}

/** The warnings nats-server logs for damage it finds in a stored file: a message block whose records
 *  do not parse, which it rebuilds without the messages from the damage on; a stream whose recovery
 *  rolled back past what a consumer had delivered; and a stream metafile that fails its checksum,
 *  which it does not load. Recovery can leave `STREAM.INFO`'s lost-data field empty. */
const STORE_DAMAGE = /^\[\d+\] (\S+ \S+) \[WRN\] +((?:Filestore \[[^\]]+\] indexCacheBuf corrupt |JetStream consumer '.+' delivered sequence \d+ past last stream sequence of |Stream metafile ".+": checksums do not match).*)$/;

/** The newest native store write failure the running broker logged since it started, else the newest
 *  damage it logged in a stored file. */
export function brokerStoreWrite(root: string, space: string, server?: string): StoreWriteObservation {
  let broker: { pid: number; read: () => { lines: string[]; path: string | null } } | undefined;
  try {
    const record = readStackJournal(root);
    if (server !== undefined && !localBrokerInputs(root, space, server, record)) return { state: "not-checked", reason: "no local start record matches the selected broker" };
    if (record?.journal.space === space) {
      const row = serviceInstances(space).map(instanceProjection).find((item) => item.definition === STACK_DEFINITION.broker && item.observedProcess === "running");
      if (row?.pid) broker = { pid: row.pid, read: () => readServiceLog(space, row.instanceId, 20_000) };
    } else {
      const record = pidfileState(localProcessPath(NATS_PIDFILE, { root, space }));
      if (record.liveness === "alive" && record.pid) broker = { pid: record.pid, read: () => readOwnedLogTail(join(root, ".cotal", "nats.log"), 20_000) };
    }
  } catch {
    return { state: "not-checked", reason: "the local broker records could not be read" };
  }
  if (!broker) return { state: "not-checked", reason: "no running broker of this space is recorded on this machine" };
  let tail: { lines: string[]; path: string | null };
  try { tail = broker.read(); }
  catch { return { state: "not-checked", reason: "the broker's log could not be read" }; }
  if (!tail.path) return { state: "not-checked", reason: "the broker's log is not recorded on this machine" };
  const tag = `[${broker.pid}] `;
  const own = tail.lines.filter((line) => line.startsWith(tag));
  const started = own.findLastIndex((line) => line.includes("[INF] Starting nats-server"));
  // nats-server disables JetStream when a write is refused for permission or for space, and only a
  // restart, or a reload that logs JetStream starting again, brings it back.
  const since = own.slice(started + 1);
  const enabled = since.findLastIndex((line) => line.includes("[INF] Starting JetStream"));
  const jetStreamDisabled = since.slice(enabled + 1).some((line) => /disabling JetStream|JetStream out of space, will be DISABLED/.test(line));
  for (const line of [...since].reverse()) {
    const failed = /^\[\d+\] (\S+ \S+) \[(?:ERR|WRN)\] (?:.*?ritical write error: |Filesystem permission denied while writing msg, disabling JetStream: |JetStream failed to store a msg on stream '[^']+': )(.+)$/.exec(line);
    if (!failed) continue;
    // Go reports a failed file operation as `<op> <path>: <cause>`.
    const parts = /^\S+ (\/.+): ([^:]+)$/.exec(failed[2]!);
    return { state: "write-failed", pid: broker.pid, log: tail.path, at: failed[1]!.replace(/\.\d+$/, ""), cause: parts ? parts[2]! : failed[2]!, path: parts ? parts[1]! : null, jetStreamDisabled };
  }
  for (const line of [...since].reverse()) {
    const damage = STORE_DAMAGE.exec(line);
    if (damage) return { state: "damaged", pid: broker.pid, log: tail.path, at: damage[1]!.replace(/\.\d+$/, ""), warning: oneLine(boundedValue(damage[2]!, 400)) };
  }
  return { state: "none-recorded", pid: broker.pid, log: tail.path };
}

/** The warning `up` and `history` give for damage the space's broker on this machine logged since it
 *  started. It quotes the broker and claims no loss: nats-server serves what it can still read. */
export function storeDamageNotice(damage: Extract<StoreWriteObservation, { state: "damaged" }>): string {
  return `the broker on this machine logged damage in a stored file at ${damage.at}: ${damage.warning}; it serves what it can still read there, so history may miss messages it stored (broker log: ${damage.log})`;
}

/** The running local broker's store write failure when the broker then disabled JetStream. Until it
 *  restarts it answers no stream request, so no credential issuance record, stream check or lease
 *  write reaches it. */
export function jetStreamDisabled(root: string, space: string): Extract<StoreWriteObservation, { state: "write-failed" }> | undefined {
  const write = brokerStoreWrite(root, space);
  return write.state === "write-failed" && write.jetStreamDisabled ? write : undefined;
}

/** The refusal of a step that needs JetStream from a broker that disabled it. Only a restart brings
 *  JetStream back, the broker stops only after the manager, and the manager's own stop needs an
 *  issuance record, so the way out ends the manager's process on this host with a plain SIGTERM. */
export function jetStreamDisabledRefusal(write: Extract<StoreWriteObservation, { state: "write-failed" }>, root: string, space: string, needs: string, outcome: string, target: Record<string, unknown>, managerPid: number | undefined): CommandFailure {
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `the broker logged a store write failure at ${write.at}: ${write.cause}, and disabled JetStream until it restarts, so ${needs}; ${outcome}`, {
    target: { ...target, brokerLog: write.log },
    remedy: storeWriteRoute(write, root, space, managerPid),
  });
}

/** The refusal of a step whose issuance write failed while JetStream stayed enabled. A stream that
 *  cannot grow may refuse the write explicitly or leave it waiting until its deadline. The logged
 *  failure is named and the step's own failure is kept as its native detail. */
export function storeWriteFailedRefusal(write: Extract<StoreWriteObservation, { state: "write-failed" }>, root: string, space: string, step: string, failure: unknown, outcome: string, target: Record<string, unknown>, managerPid: number | undefined): CommandFailure {
  const detail = failure instanceof Error ? failure.message : String(failure);
  return new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `${step} ${storeWriteError(failure) ? "was refused" : "got no answer"} (${detail}), and the broker logged a store write failure at ${write.at}: ${write.cause}; ${outcome}`, {
    target: { ...target, brokerLog: write.log },
    native: isCommandFailure(failure) ? { code: failure.code, outcome: failure.outcome, detail } : { code: failure instanceof Error ? failure.name : "UNKNOWN", outcome: "unknown", detail },
    remedy: storeWriteRoute(write, root, space, managerPid),
  });
}

/** The way out of a stop blocked on a store write failure: a plain SIGTERM ends the manager without
 *  a credential, so the next `down` can stop the rest; then repair the store and start again. */
function storeWriteRoute(write: Extract<StoreWriteObservation, { state: "write-failed" }>, root: string, space: string, managerPid: number | undefined): string {
  return `${managerPid !== undefined ? `end the manager on this host with kill -TERM ${managerPid}, which stops its agents by its default policy, then run \`cotal down\`` : "run `cotal down`"}; ${storeWriteRepair(write, root, space)}, then run \`cotal up\``;
}

/** Why the space's broker took no write of a member that failed to start, with the way out: its store
 *  is over the recorded cap, read over an observer credential, or its log shows a failed write that
 *  `before`, read ahead of the start, does not. Undefined when neither shows. The time in the log is
 *  not compared with this process's clock, since the broker can log in another time zone. */
export async function storeRefusalAfterStart(root: string, space: string, before: StoreWriteObservation): Promise<{ says: string; remedy: string } | undefined> {
  const managerPid = serviceInstances(space, STACK_DEFINITION.manager).map((row) => row.record.value).find((value) => observeServiceProcess(value) === "running")?.process?.pid;
  let used: number | undefined;
  try { used = await readStoredBytes(resolveMeshTarget(root, { space, readOnly: true }), "up-diagnosis"); } catch { used = undefined; }
  const full = used === undefined ? undefined : storeFull(root, space, used);
  if (full) return {
    says: `the broker's JetStream store ${full.path} is full at its --max-file-store cap of ${full.cap} bytes, so it refuses every write`,
    // A larger cap keeps the store's history but needs the broker restarted, so the manager's own process is ended
    // first where it runs, as a full store refuses its stop. No history purge is named: a purge frees only the channel
    // history's bytes, which may leave the store over its cap, as on a new space whose cap is below the stack's own
    // first writes.
    remedy: `from ${root}, ${managerPid !== undefined ? `end the manager on this host with kill -TERM ${managerPid}, which stops its agents by its default policy, then ` : ""}run \`cotal down --yes\` and \`cotal up --max-file-store <bytes>\` with a larger cap; the store keeps its history`,
  };
  const write = brokerStoreWrite(root, space);
  if (write.state !== "write-failed") return undefined;
  if (before.state === "write-failed" && before.pid === write.pid && before.at === write.at && before.cause === write.cause) return undefined;
  return { says: `the broker logged a store write failure at ${write.at}: ${write.cause}`, remedy: `from ${root}, ${storeWriteRoute(write, root, space, managerPid)}` };
}
