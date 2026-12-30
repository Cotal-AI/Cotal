import { join } from "node:path";
import { ensureDirNoSymlink, realDirNoSymlink, writeSecretFileAtomic } from "@cotal-ai/core";
import { localRecordObject, localRecordText, readLocalRecordSource } from "./protected-records.js";

/** An agent of a team that the Manager was asked to start and did not, with the reason it gave last. */
export interface TeamStartRefusal { name: string; at: string; reason: string }

const LIMIT = 512 * 1024;
const TEXT_LIMIT = 1_000;
/** The record of launch `runId`. It lies beside the other files of that launch, so it is removed with them. */
export const teamStartsPath = (root: string, runId: string): string => join(root, ".cotal", "run", runId, "starts.json");

/** The agents of launch `runId` that the Manager did not start. Empty when it refused none, and for a launch by a version that
 *  kept no record. Throws when the record can't be read. */
export function readTeamStartRefusals(root: string, runId: string): TeamStartRefusal[] {
  const bytes = realDirNoSymlink(root, ".cotal", "run", runId) === null ? undefined : readLocalRecordSource(teamStartsPath(root, runId), LIMIT, true);
  if (bytes === undefined) return [];
  const record = localRecordObject(JSON.parse(bytes.toString("utf8")), ["version", "refused"]);
  if (record.version !== 1 || !Array.isArray(record.refused)) throw new Error("the record of a team's starts has an unknown form");
  return record.refused.map((entry) => {
    const row = localRecordObject(entry, ["name", "at", "reason"]);
    return { name: localRecordText(row.name, TEXT_LIMIT), at: localRecordText(row.at, TEXT_LIMIT), reason: localRecordText(row.reason, TEXT_LIMIT) };
  });
}

/** Keep the reason why agent `name` was not started, or drop the kept one when it was. A record that can't be read is replaced,
 *  as a Manager asks for every agent of the launch when it starts. */
export function recordTeamStart(root: string, runId: string, name: string, reason: string | undefined): void {
  let before: TeamStartRefusal[] | undefined;
  try { before = readTeamStartRefusals(root, runId); } catch { /* Replaced below. */ }
  if (reason === undefined && before?.every((row) => row.name !== name)) return;
  const refused = (before ?? []).filter((row) => row.name !== name);
  if (reason !== undefined) refused.push({ name, at: new Date().toISOString(), reason: reason.slice(0, TEXT_LIMIT) });
  ensureDirNoSymlink(root, ".cotal", "run", runId);
  writeSecretFileAtomic(teamStartsPath(root, runId), `${JSON.stringify({ version: 1, refused }, null, 2)}\n`);
}
