import { basename, isAbsolute, join } from "node:path";
import { accessSync, constants, readFileSync, readdirSync, rmSync, statSync, type Stats } from "node:fs";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { spaceFromSegment, spaceSegment } from "./auth-paths.js";
import { MeshRegistryError, canonicalRoot, homeCotalDir, isMeshRegistryError, registryRecordDirectory } from "./mesh-registry.js";
import { recordOperationWarning, type OutputWarning } from "./output.js";
import { prepareCotalHomeForWrite } from "./protected-records.js";
import { localWriteFailure } from "./local-write.js";
import { shellPath } from "./local-record-source.js";
import { migrateProjectTrust } from "./trusted-projects.js";

/**
 * A local space `cotal space create` prepared and no `cotal up` has started: its name and root.
 *
 * Prepared spaces are kept apart from the mesh registry on purpose. The registry holds spaces a
 * command can connect to, and every reader of it may dial a record's server; a prepared space has
 * no broker yet, so a record there would let a reader, or an older binary that knows nothing of a
 * prepared state, dial the planned address as that space while another broker answers on it.
 */
export interface PreparedSpace {
  readonly space: string;
  /** Absolute path whose `.cotal/` the space will use once `cotal up` starts it there. */
  readonly root: string;
  /** ISO timestamp of when it was prepared. */
  readonly ts: string;
}

export type ProjectRootProblem = "missing" | "not-directory" | "inaccessible";

/** Whether this account can reach and enter the recorded project directory. */
export function projectRootProblem(path: string): ProjectRootProblem | undefined {
  try {
    if (!statSync(path).isDirectory()) return "not-directory";
    accessSync(path, constants.X_OK);
    return undefined;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "missing" : code === "ENOTDIR" ? "not-directory" : "inaccessible";
  }
}

/** An unavailable path that cannot contain the original project's journal. */
export function projectRootDisplaced(problem: ProjectRootProblem | undefined): boolean {
  return problem === "missing" || problem === "not-directory";
}

export function projectRootProblemText(problem: ProjectRootProblem): string {
  if (problem === "missing") return "no longer exists";
  if (problem === "not-directory") return "is not a directory";
  return "could not be accessed";
}

export function preparedSpacesDir(): string {
  return join(homeCotalDir(), "prepared");
}

const preparedFile = (space: string): string => join(preparedSpacesDir(), `${spaceSegment(space)}.json`);

/** The space a prepared record's file is named for, or undefined for a name no record is written under. */
export function preparedRecordSpace(file: string): string | undefined {
  return spaceFromSegment(basename(file, ".json"));
}

/** Every prepared space, with each record that cannot be read returned beside them instead of thrown,
 *  so a report can name it. A folder that exists and cannot be read throws a {@link MeshRegistryError}
 *  naming it, and so does a file in its place, with the step that moves it aside. A record removed
 *  between listing and reading is absent. */
export function readPreparedSpaces(): { spaces: PreparedSpace[]; unusable: MeshRegistryError[] } {
  let files: string[];
  try {
    files = readdirSync(preparedSpacesDir()).filter((f) => f.endsWith(".json"));
  } catch (e) {
    const dir = preparedSpacesDir(), code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { spaces: [], unusable: [] };
    if (code === "EACCES" || code === "EPERM") {
      const summary = `this account cannot list the prepared spaces folder ${dir} (${code})`;
      const remedy = `restore this account's access to list and enter ${shellPath(dir)}, then retry. The prepared spaces are kept.`;
      throw new MeshRegistryError(dir, `${summary}. ${remedy}`, { cause: e, summary, remedy, refusal: "PERMISSION_DENIED" });
    }
    // Something other than a folder at its path holds no records: moving it aside loses none. A
    // folder above it that is not one fails the stat too, and is the read failure below.
    let stat: Stats | undefined;
    try { stat = code === "ENOTDIR" ? statSync(dir) : undefined; } catch { stat = undefined; }
    if (stat) {
      const summary = stat.isFile() ? `${dir} is a file, not a folder` : `${dir} is not a folder`;
      throw new MeshRegistryError(dir, summary, { cause: e, summary, remedy: `move ${dir} aside, for example \`mv -- ${shellPath(dir)} ${shellPath(`${dir}.old`)}\`; Cotal makes the folder when it next prepares a space` });
    }
    throw new MeshRegistryError(dir, `the prepared spaces folder ${dir} could not be read: ${(e as Error).message}`, { cause: e });
  }
  const spaces: PreparedSpace[] = [], unusable: MeshRegistryError[] = [];
  for (const f of files.sort()) {
    try {
      const p = readPreparedFile(join(preparedSpacesDir(), f));
      if (p) spaces.push(p);
    } catch (e) {
      if (!isMeshRegistryError(e)) throw e;
      unusable.push(e);
    }
  }
  return { spaces, unusable };
}

/** Every prepared space this build can read. A record it cannot read is skipped with a warning naming
 *  its file and the forget that removes it, so one damaged record stops only a command about its own
 *  space, which {@link findPreparedSpace} refuses. */
export function loadPreparedSpaces(): PreparedSpace[] {
  const { spaces, unusable } = readPreparedSpaces();
  for (const e of unusable) warnSkipped(e);
  return spaces;
}

/** The step that removes a damaged record: `space forget` for a file named for a space. */
const removeStep = (file: string): string => {
  const space = preparedRecordSpace(file);
  return space === undefined ? "remove it" : `remove it with \`cotal space forget ${space}\``;
};

/** The warning a prepared record that cannot be read is skipped with, naming its file and the step
 *  that clears it. */
export function preparedRecordSkipped(e: MeshRegistryError): OutputWarning {
  const step = e.remedy ?? removeStep(e.file);
  return {
    code: "PREPARED_RECORD_SKIPPED",
    target: { file: e.file, space: preparedRecordSpace(e.file) ?? null },
    message: `${e.message.slice(0, -` - ${step}`.length)}, so it is skipped; ${step}`,
  };
}

function warnSkipped(e: MeshRegistryError): void {
  recordOperationWarning(preparedRecordSkipped(e));
}

/** The refusal of a command about the space a damaged record was written for names the file and the
 *  forget that removes it, and repeats nothing the file holds. */
const unusableRecord = (file: string, problem: string, cause?: unknown): MeshRegistryError =>
  new MeshRegistryError(file, `${file} ${problem} - ${removeStep(file)}`, { cause, summary: `${file} is not a usable prepared space record`, remedy: removeStep(file) });

/** A record this account may not read, as one left owned by root, says nothing about its content,
 *  so its step gives the file back and keeps it, where a damaged record's step removes it. */
const deniedRecord = (file: string, cause: unknown): MeshRegistryError => {
  const remedy = process.platform === "win32"
    ? "give this account read access to it again; the record is kept"
    : `make it readable by this account again, for example with \`sudo chown "$(id -un)" ${shellPath(file)}\` and \`chmod 600 ${shellPath(file)}\`; the record is kept`;
  return new MeshRegistryError(file, `${file} could not be read (${(cause as Error).message}) - ${remedy}`, { cause, summary: `${file} cannot be read by this account`, remedy, refusal: "PERMISSION_DENIED" });
};

function readPreparedFile(file: string): PreparedSpace | undefined {
  let doc: Partial<PreparedSpace> | null;
  try {
    doc = JSON.parse(readFileSync(file, "utf8")) as Partial<PreparedSpace> | null;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "EISDIR") throw registryRecordDirectory(file, e);
    if (code === "EACCES" || code === "EPERM") throw deniedRecord(file, e);
    throw unusableRecord(file, `does not parse as a prepared space record (${(e as Error).message})`, e);
  }
  if (doc === null || typeof doc.space !== "string" || typeof doc.root !== "string" || !isAbsolute(doc.root) || typeof doc.ts !== "string" || preparedRecordSpace(file) !== doc.space)
    throw unusableRecord(file, "is not a usable prepared space record");
  return { space: doc.space, root: doc.root, ts: doc.ts };
}

/** The space prepared under `space`. Its own record that cannot be read throws, naming the file; a
 *  damaged record of another space is skipped with a warning, as in {@link loadPreparedSpaces}. */
export function findPreparedSpace(space: string): PreparedSpace | undefined {
  const { spaces, unusable } = readPreparedSpaces();
  const own = unusable.find((e) => preparedRecordSpace(e.file) === space);
  if (own) throw own;
  for (const e of unusable) warnSkipped(e);
  return spaces.find((p) => p.space === space);
}

/** The space prepared at `root`, matched by its canonical path. */
export function preparedSpaceAt(root: string): PreparedSpace | undefined {
  const key = canonicalRoot(root);
  return loadPreparedSpaces().find((p) => canonicalRoot(p.root) === key);
}

/** Write a prepared space: atomic, 0600, in a directory only this user can list. Returns the file. */
export function recordPreparedSpace(p: PreparedSpace): string {
  const file = preparedFile(p.space);
  try {
    prepareCotalHomeForWrite();
    migrateProjectTrust(true);
    mkSecretDir(preparedSpacesDir());
    writeSecretFileAtomic(file, JSON.stringify(p, null, 2));
  } catch (error) { throw localWriteFailure(error, file, { requested: p.space }); }
  return file;
}

/** Drop a prepared space. Absent is a no-op. */
export function removePreparedSpace(space: string): void {
  rmSync(preparedFile(space), { force: true });
}
