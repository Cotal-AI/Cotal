import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileReplacer } from "@cotal-ai/core";
import { claimGlobalNpmUpdateLock, connectorSetHeld, forgetEndedPrograms, keptVersionRuns, markGoing, readUpdateRecovery } from "@cotal-ai/workspace";
import { executionDescriptorPath, executionRecord, executionStore, type ExecutionDescriptor } from "./cotal.js";
import { heldFileBudgetMs, writeExecutionDescriptor } from "./execution-store.js";

const ID = /^[a-f0-9]{32}$/;

/** Delete an entry with all that is in it. Everything must belong to this account, and no link is followed. */
export function removeOwned(path: string): void {
  const writable = (entry: string): void => {
    const info = lstatSync(entry);
    if (info.uid !== process.getuid?.()) throw new Error(`not an owned update entry: ${entry}`);
    if (!info.isDirectory() || info.isSymbolicLink()) return;
    chmodSync(entry, (info.mode & 0o777) | 0o700);
    for (const name of readdirSync(entry)) writable(join(entry, name));
  };
  writable(path);
  rmSync(path, { recursive: true, force: true });
}

/** Whether Windows refused to move a folder because another program has a file in it open. */
const heldOpen = (error: unknown): boolean => process.platform === "win32" && ["EACCES", "EPERM", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "");

/** Delete a generation that was moved aside. Windows needs seconds for its files, so there they go while the service answers, and `later` gets the end
 *  of it. No link is followed. What can't be deleted stays for the next clean-up. */
function removeAside(path: string, report: (line: string) => void, later: Promise<unknown>[]): void {
  if (process.platform !== "win32") return removeOwned(path);
  later.push(rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    .catch((error: Error) => report(`some files of a removed version stay until the next clean-up: ${error.message.replace(/[\r\n]+/g, " ")}`)));
}

/** The version in a generation's own package file and whether its programs record that they run, or undefined when it cannot be read as one. Windows
 *  has a sign of its own, because the first version with the other sign makes no record there. */
function generationPackage(container: string): { version: string; records: boolean } | undefined {
  try {
    const { version, cotalRunningRecords, cotalRunningRecordsOnWindows } = JSON.parse(readFileSync(join(container, "cotal-ai", "package.json"), "utf8")) as Record<string, unknown>;
    const sign = process.platform === "win32" ? cotalRunningRecordsOnWindows : cotalRunningRecords;
    return typeof version === "string" && /^\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?$/.test(version) ? { version, records: sign === 1 } : undefined;
  } catch { return undefined; }
}

const stillRuns = (version: string): string => `kept Cotal ${version}: a program started from it still runs, or its end could not be shown`;

/** Remove a generation that nothing runs from, or return why it stays. The records beside the generations speak for every Cotal home on the
 *  installation, and the ones in this home's settings folder for this home. A program records itself before it loads anything and then looks for the mark made here.
 *  Without one its record is found here, and with one it waits for the decision. The second look is for a clean-up that was paused for longer than
 *  a program waits. The records alone say that nothing runs from it. Windows can also refuse the move while a file is open, and then it stays too. */
function removeUnused(installed: string, store: string, id: string, report: (line: string) => void, later: Promise<unknown>[]): string | undefined {
  const found = generationPackage(join(store, id));
  if (!found) return `kept the generation ${id}: its version could not be read`;
  if (!found.records) return `kept Cotal ${found.version}: that version does not record which programs run from it, so their end can't be shown`;
  const aside = join(store, `.removing-${id}`), decided = markGoing(store, id);
  try {
    if (connectorSetHeld(join(installed, "dist", "cotal.js"), found.version) || keptVersionRuns(store, id)) return stillRuns(found.version);
    try { renameSync(join(store, id), aside); }
    catch (error) {
      if (heldOpen(error)) return `kept Cotal ${found.version}: another program has one of its files open`;
      throw error;
    }
    if (keptVersionRuns(store, id)) { fileReplacer(heldFileBudgetMs)(aside, join(store, id)); return stillRuns(found.version); }
  } finally { decided(); }
  removeAside(aside, report, later);
}

/** The generation ids an unfinished update transaction still needs, or undefined when one cannot be read. */
function transactionIds(store: string): Set<string> | undefined {
  const ids = new Set<string>();
  for (const name of readdirSync(store).filter(entry => /^\.transaction-[A-Za-z0-9]+$/.test(entry))) {
    try {
      const record = executionRecord(join(store, name, "execution.json")) as { completed?: boolean; target: { id: string }; previous: { descriptor: ExecutionDescriptor | null } };
      if (record.completed === true) continue;
      ids.add(record.target.id);
      if (record.previous.descriptor) ids.add(record.previous.descriptor.generation.id);
    } catch { return undefined; }
  }
  return ids;
}

/** Once a release has answered, the store keeps the generation that is selected, the one it replaced, and any other
 *  that a program can still run from: an agent started there can name files of that folder for as long as it lives.
 *  A generation the guard left is retired first: the descriptor names what it fell back to, and the
 *  failed release's directory goes with the rest. Never runs beside an update, and never waits for one. `later` gets what is still being deleted
 *  when this returns, and the update lock is held until that is done. */
export function retireSupersededGenerations(installed: string, report: (line: string) => void = line => process.stderr.write(`${line}\n`), later: Promise<unknown>[] = []): string[] {
  const store = executionStore(installed), removed: string[] = [];
  if (!existsSync(store)) return removed;
  let release: (() => void) | undefined;
  try {
    if (readUpdateRecovery() !== undefined) return removed;
    release = claimGlobalNpmUpdateLock(dirname(installed));
  } catch { return removed; }
  try {
    // What a clean-up that was cut off had moved away: back to its place if a program runs from it.
    for (const name of readdirSync(store)) {
      const id = /^\.removing-([a-f0-9]{32})$/.exec(name)?.[1];
      if (!id) continue;
      if (keptVersionRuns(store, id)) fileReplacer(heldFileBudgetMs)(join(store, name), join(store, id));
      else removeAside(join(store, name), report, later);
    }
    const descriptorPath = executionDescriptorPath(installed);
    let descriptor = existsSync(descriptorPath) ? executionRecord(descriptorPath) as ExecutionDescriptor : undefined;
    if (descriptor && existsSync(join(store, `.left-${descriptor.generation.id}.json`))) {
      const left = descriptor.generation.id;
      if (descriptor.previous) {
        const { previous, ...rest } = descriptor;
        descriptor = { ...rest, generation: previous };
        writeExecutionDescriptor(installed, descriptor);
        rmSync(join(store, `.left-${left}.json`), { force: true });
        report(`retired the generation that did not start: ${left}`);
      }
    }
    const protectedIds = transactionIds(store);
    if (!protectedIds) return removed;
    const keep = new Set([descriptor?.generation.id, descriptor?.previous?.id, ...protectedIds]);
    // It replaced the installed tree, which selection returns while the mark stands. The descriptor and the mark stay (a
    // published bootstrap with no descriptor is refused), and the failed generation's files go like any other's.
    const failed = descriptor && !descriptor.previous && existsSync(join(store, `.left-${descriptor.generation.id}.json`)) ? descriptor.generation.id : undefined;
    if (failed) keep.delete(failed);
    for (const name of readdirSync(store)) {
      if (!ID.test(name) || keep.has(name)) continue;
      const kept = removeUnused(installed, store, name, report, later);
      if (kept) report(kept);
      else if (name === failed) report(`removed the files of the generation that did not start: ${name}`);
      else removed.push(name);
    }
    forgetEndedPrograms(store);
    // A mark or a start record outlives nothing: it goes with the generation it names.
    const present = new Set(readdirSync(store).filter(name => ID.test(name)));
    for (const name of readdirSync(store)) {
      const mark = /^\.(?:confirmed|left)-([a-f0-9]{32})\.json$/.exec(name)?.[1];
      // The mark of the descriptor's own generation stays: it is what keeps selection on the installed tree.
      if (mark !== undefined && !present.has(mark) && mark !== descriptor?.generation.id) rmSync(join(store, name), { force: true });
      if (/^\.start-[a-f0-9]{64}\.json$/.test(name)) {
        let generation: unknown;
        try { generation = (executionRecord(join(store, name)) as { generation?: unknown }).generation; } catch { continue; }
        if (typeof generation === "string" && !present.has(generation)) rmSync(join(store, name), { force: true });
      }
    }
    if (removed.length) report(`removed ${removed.length} superseded generation${removed.length === 1 ? "" : "s"} from the store`);
  } catch (error) {
    report(`generation cleanup: ${error instanceof Error ? error.message.replace(/[\r\n]+/g, " ") : "could not remove old generations"}`);
  } finally {
    const free = (): void => { try { release?.(); } catch { /* the lock is released by its owner's exit */ } };
    if (later.length) later.push(Promise.all(later).then(free));
    else free();
  }
  return removed;
}
