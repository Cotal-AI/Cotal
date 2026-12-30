import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { seatRecordPath, spaceSegment } from "@cotal-ai/workspace";

type JsonRecord = Record<string, unknown>;
type EndingState = "running" | "requested" | "shutdown" | "unexplained";

export interface EndingEvidence {
  seat: { file: string; version: unknown; state: unknown; lifecycle: unknown; stopped: unknown; boot: unknown; work: unknown } | null;
  endings: { file: string; state: EndingState; at: unknown; runId: string; recordDigestMatches: boolean }[];
}

function readObject(file: string): JsonRecord | undefined {
  try {
    if (statSync(file).size > 64 * 1024) return undefined;
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (value && typeof value === "object" && !Array.isArray(value)) return value as JsonRecord;
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return undefined;
}

function isEndingState(value: unknown): value is EndingState {
  return value === "running" || value === "requested" || value === "shutdown" || value === "unexplained";
}

function endings(root: string, space: string, lifecycle: string, currentSeatPath: string, instanceId: unknown): EndingEvidence["endings"] {
  if (typeof instanceId !== "string" || !/^[a-z0-9]{26,32}$/.test(instanceId) || !/^[a-z0-9]{26,32}$/.test(lifecycle)) return [];
  const dir = join(root, ".cotal", "seat-endings", spaceSegment(space), instanceId, lifecycle);
  let files: string[];
  let digest: string;
  try {
    files = readdirSync(dir);
    digest = createHash("sha256").update(readFileSync(currentSeatPath)).digest("hex");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const found: EndingEvidence["endings"] = [];
  for (const entry of files) {
    if (!/^[a-z0-9]{26,32}\.json$/.test(entry)) continue;
    const file = join(dir, entry);
    const row = readObject(file), runId = entry.slice(0, -5);
    if (!row || row.lifecycleUid !== lifecycle || row.instanceId !== instanceId || row.runId !== runId || !isEndingState(row.state)) continue;
    found.push({ file: relative(root, file), state: row.state, at: row.at, runId, recordDigestMatches: row.recordDigest === digest });
  }
  return found.sort((a, b) => a.file.localeCompare(b.file));
}

export function endingState(root: string, space: string, name: string, lifecycle: string): EndingEvidence {
  const file = seatRecordPath(root, space, name);
  const row = readObject(file);
  const identity = (row?.agent as JsonRecord | undefined)?.identity as JsonRecord | undefined;
  return {
    seat: row ? {
      file: relative(root, file), version: row.version, state: row.state ?? null, lifecycle: identity?.lifecycleUid ?? null,
      stopped: (row.stopped as JsonRecord | undefined)?.reason ?? null,
      boot: row.launchBoot ?? (row.priorProcesses as JsonRecord | undefined)?.boot ?? null,
      work: (row.launchWorkReference as JsonRecord | undefined)?.kind ?? null,
    } : null,
    endings: endings(root, space, lifecycle, file, row?.instanceId),
  };
}

export function printEndingEvidence(cell: string, checkpoints: Record<string, unknown>): void {
  console.log(`ending-evidence ${JSON.stringify({ cell, ...checkpoints })}`);
}
