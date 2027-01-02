import { rmSync } from "node:fs";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { canonicalLocalProcessPath, type LocalProcessContext } from "./local-process.js";
import { CommandFailure } from "./output.js";
import { localRecordObject, readLocalRecordSource } from "./protected-records.js";

export const MANAGER_MAX_SESSIONS_RECORD = "manager.{space}.max-sessions.json";

/**
 * The session ceiling a root's Manager serves, kept for a later start.
 *
 * `--max-sessions` also travels with whatever starts the Manager: the mesh's registration or a saved service
 * definition. A change on the running Manager is therefore saved with the number its start named. A later
 * start that names none, or that same number, serves the saved ceiling. One that names another sets it.
 */
export interface ManagerMaxSessions { maxSessions: number; /** Null: no start named a ceiling. */ start: number | null }

export function validManagerMaxSessions(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
}

export function readManagerMaxSessions(context: LocalProcessContext): ManagerMaxSessions | undefined {
  const path = canonicalLocalProcessPath(MANAGER_MAX_SESSIONS_RECORD, context);
  const bytes = readLocalRecordSource(path, 4096, true);
  if (bytes === undefined) return undefined;
  const corrupt = (why: string) => new CommandFailure("refused", "SCHEMA_INVALID", `the Manager max-sessions record ${path} ${why}`, { target: { path }, remedy: "remove that record, then run the command again" });
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw corrupt("is not valid JSON"); }
  let record: Record<string, unknown>;
  try { record = localRecordObject(value, ["version", "maxSessions", "start"]); }
  catch { throw corrupt("is not an object of version, maxSessions and start"); }
  if (record.version !== 1) throw corrupt("has an unsupported version");
  const { maxSessions, start } = record;
  if (!validManagerMaxSessions(maxSessions) || (start !== null && !validManagerMaxSessions(start))) throw corrupt("does not hold positive whole numbers");
  return { maxSessions, start };
}

export function recordManagerMaxSessions(context: LocalProcessContext, { maxSessions, start }: ManagerMaxSessions): void {
  writeSecretFileAtomic(canonicalLocalProcessPath(MANAGER_MAX_SESSIONS_RECORD, context), JSON.stringify({ version: 1, maxSessions, start }));
}

/** Drop the saved ceiling before a start whose own number has to count, also when it is the one saved with it. */
export function forgetManagerMaxSessions(context: LocalProcessContext): void {
  rmSync(canonicalLocalProcessPath(MANAGER_MAX_SESSIONS_RECORD, context), { force: true });
}

/** The ceiling of a Manager whose start names `start`: the saved one, unless the start names another number. */
export function startedMaxSessions(context: LocalProcessContext, start: number | undefined): number | undefined {
  const saved = readManagerMaxSessions(context);
  return saved !== undefined && (start === undefined || start === saved.start) ? saved.maxSessions : start;
}
