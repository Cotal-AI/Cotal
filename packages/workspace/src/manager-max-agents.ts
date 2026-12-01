import { writeSecretFileAtomic } from "@cotal-ai/core";
import { canonicalLocalProcessPath, type LocalProcessContext } from "./local-process.js";
import { CommandFailure } from "./output.js";
import { localRecordObject, readLocalRecordSource } from "./protected-records.js";
import { parseSeatCapFlag, SEAT_CAP_UNLIMITED, type SeatCap } from "./seat-cap.js";

export const DEFAULT_MANAGER_MAX_AGENTS = 50;
/** Count accepted by older resume readers, independent of the current admission setting. */
export const LEGACY_MANAGER_RESUME_MAX_AGENTS = 50;

export function legacyManagerResumeRefusal(count: number): string | undefined {
  if (count > LEGACY_MANAGER_RESUME_MAX_AGENTS)
    return `preservation cannot hand ${count} seats to an older Manager, which reads at most ${LEGACY_MANAGER_RESUME_MAX_AGENTS}. No seats were stopped.`;
}
export const MANAGER_MAX_AGENTS_RECORD = "manager.{space}.max-agents.json";
export const managerMaxAgentsFlag = {
  name: "max-agents", type: "string", value: "<n|unlimited>",
  description: "seat slots on this Manager (default 50); kept for later starts in this root",
} as const;

export function parseManagerMaxAgentsFlag(raw: string | undefined): SeatCap | undefined {
  return parseSeatCapFlag("--max-agents", raw);
}

/** Read the protected ceiling for this root and space. Missing records use the shipped default. */
export function readManagerMaxAgents(context: LocalProcessContext): SeatCap | undefined {
  const path = canonicalLocalProcessPath(MANAGER_MAX_AGENTS_RECORD, context);
  const bytes = readLocalRecordSource(path, 4096, true);
  if (bytes === undefined) return undefined;
  const corrupt = (why: string) => new CommandFailure("refused", "SCHEMA_INVALID", `the manager max-agents record ${path} ${why}`, { target: { path }, remedy: "remove or repair that record, then start the manager again" });
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw corrupt("is not valid JSON"); }
  let record: Record<string, unknown>;
  try { record = localRecordObject(value, ["version", "maxAgents"]); }
  catch { throw corrupt("is not an object of version and maxAgents"); }
  if (record.version !== 1) throw corrupt("has an unsupported version");
  const cap = record.maxAgents;
  if (cap === SEAT_CAP_UNLIMITED || (typeof cap === "number" && Number.isSafeInteger(cap) && cap > 0)) return cap;
  throw corrupt(`holds neither a positive integer nor "${SEAT_CAP_UNLIMITED}"`);
}

/** Record the ceiling as fixed at the next start of this root's Manager. */
export function recordManagerMaxAgents(context: LocalProcessContext, maxAgents: SeatCap): void {
  writeSecretFileAtomic(canonicalLocalProcessPath(MANAGER_MAX_AGENTS_RECORD, context), JSON.stringify({ version: 1, maxAgents }));
}
