import { writeSecretFileAtomic } from "@cotal-ai/core";
import { canonicalLocalProcessPath, type LocalProcessContext } from "./local-process.js";
import { MAX_MANAGER_MAX_AGENTS } from "./manager-seat-limit.js";
import { CommandFailure } from "./output.js";
import { localRecordObject, readLocalRecordSource } from "./protected-records.js";

export { MAX_MANAGER_MAX_AGENTS } from "./manager-seat-limit.js";

export const DEFAULT_MANAGER_MAX_AGENTS = 50;
/** Count accepted by older resume readers, independent of the current admission setting. */
export const LEGACY_MANAGER_RESUME_MAX_AGENTS = 50;
export const MANAGER_MAX_AGENTS_RECORD = "manager.{space}.max-agents.json";
export const managerMaxAgentsFlag = {
  name: "max-agents", type: "string", value: "<n>",
  description: "seat slots on this Manager (1 to 120, default 50); kept for later starts in this root",
} as const;

export function validManagerMaxAgents(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 1 && value <= MAX_MANAGER_MAX_AGENTS;
}

export function parseManagerMaxAgentsFlag(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !validManagerMaxAgents(value))
    throw new CommandFailure("refused", "USAGE_INVALID", `\`--max-agents\` must be a whole number from 1 to ${MAX_MANAGER_MAX_AGENTS}`);
  return value;
}

/** Read the protected ceiling for this root and space. Missing records use the shipped default. */
export function readManagerMaxAgents(context: LocalProcessContext): number | undefined {
  const path = canonicalLocalProcessPath(MANAGER_MAX_AGENTS_RECORD, context);
  const bytes = readLocalRecordSource(path, 4096, true);
  if (bytes === undefined) return undefined;
  const corrupt = (why: string) => new CommandFailure("refused", "SCHEMA_INVALID", `the Manager max-agents record ${path} ${why}`, { target: { path } });
  let value: unknown;
  try { value = JSON.parse(bytes.toString("utf8")); }
  catch { throw corrupt("is not valid JSON"); }
  let record: Record<string, unknown>;
  try { record = localRecordObject(value, ["version", "maxAgents"]); }
  catch { throw corrupt("is not an object of version and maxAgents"); }
  if (record.version !== 1) throw corrupt("has an unsupported version");
  if (!validManagerMaxAgents(record.maxAgents)) throw corrupt(`does not hold a whole number from 1 to ${MAX_MANAGER_MAX_AGENTS}`);
  return record.maxAgents;
}

export function inspectManagerMaxAgents(context: LocalProcessContext): { recorded?: number; path: string; warning?: string } {
  const path = canonicalLocalProcessPath(MANAGER_MAX_AGENTS_RECORD, context);
  try { return { path, recorded: readManagerMaxAgents(context) }; }
  catch {
    return { path, warning: `The Manager could not read the slot limit at ${path}. Without a startup override, new spawns use the default limit of ${DEFAULT_MANAGER_MAX_AGENTS}. Start with \`cotal up --max-agents <n>\` to rewrite the record. For an unsupported record version, use a release that reads it to keep its setting.` };
  }
}

/** Record the ceiling as fixed at the next start of this root's Manager. */
export function recordManagerMaxAgents(context: LocalProcessContext, maxAgents: number): void {
  if (!validManagerMaxAgents(maxAgents)) throw new Error(`maxAgents must be a whole number from 1 to ${MAX_MANAGER_MAX_AGENTS}`);
  writeSecretFileAtomic(canonicalLocalProcessPath(MANAGER_MAX_AGENTS_RECORD, context), JSON.stringify({ version: 1, maxAgents }));
}
