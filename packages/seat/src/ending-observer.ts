import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { EndingNote, readRunEnding, type RunEnding, type RunEndingTarget } from "./ending-file.js";

const token = /^[a-z0-9]{26,32}$/;
const MAX_FILES = 4_096;

type Observation = {
  recordsDir: string;
  endingsDir: string;
  boot: string;
  host: string;
  manager: { pid: number; start: string };
};

function realDir(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

function privateRecord(path: string): Buffer {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.nlink !== 1 || info.size > 256 * 1024 ||
        (process.platform !== "win32" && (info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0))) throw new Error("unverified seat record");
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

function runFor(endingDir: string, instanceId: string, uid: string, bytes: Buffer, observation: Observation, deadline: number): { row: RunEnding; target: RunEndingTarget } | undefined {
  const instance = join(endingDir, instanceId), dir = join(instance, uid);
  if (!realDir(instance) || !realDir(dir)) return;
  const digest = createHash("sha256").update(bytes).digest("hex");
  let match: { row: RunEnding; target: RunEndingTarget } | undefined;
  const files = readdirSync(dir);
  if (files.length > MAX_FILES) return;
  for (const file of files) {
    if (performance.now() >= deadline) return;
    const runId = file.slice(0, -5);
    if (!file.endsWith(".json") || !token.test(runId)) continue;
    const path = join(dir, file);
    try {
      const row = readRunEnding(path);
      if (row.recordDigest !== digest || row.runId !== runId || row.lifecycleUid !== uid || row.instanceId !== instanceId || row.boot !== observation.boot || row.host !== observation.host) continue;
      if (match) return;
      match = { row, target: { path, runId } };
    } catch { /* An unreadable run is not evidence. */ }
  }
  const manager = match?.row.manager;
  if (manager?.processBound && manager.pid === observation.manager.pid && manager.start === observation.manager.start) return match;
}

/** Record only runs bound to this Manager occurrence. Returns false if a matched requested note
 * could not be made durable. An absent, foreign or already changed record authorizes nothing. */
export function recordObservedManagerEnd(observation: Observation, end: "requested" | "unexplained", cause: string, at: number): boolean {
  const { recordsDir, endingsDir } = observation;
  if (!realDir(recordsDir) || !realDir(endingsDir)) return true;
  let confirmed = true;
  const files = readdirSync(recordsDir);
  const deadline = performance.now() + 1_000;
  for (const file of files.slice(0, MAX_FILES)) {
    if (performance.now() >= deadline) return false;
    if (!/^[\w-]+\.json$/.test(file)) continue;
    const path = join(recordsDir, file);
    try {
      const bytes = privateRecord(path);
      const value = JSON.parse(bytes.toString("utf8"));
      const uid = value?.agent?.identity?.lifecycleUid;
      const instance = value?.instanceId;
      if ((value?.version !== "cotal-seat-record/v1" && (value?.version !== "cotal-seat-record/v2" || value?.state !== "live")) ||
          value.agent?.name !== file.slice(0, -5) || typeof uid !== "string" || !token.test(uid) || typeof instance !== "string" || !token.test(instance)) continue;
      const match = runFor(endingsDir, instance, uid, bytes, observation, deadline);
      if (performance.now() >= deadline) return false;
      if (!match || !privateRecord(path).equals(bytes)) continue;
      if (end === "requested") confirmed = EndingNote.requested(match.target, cause).confirmed && confirmed;
      else EndingNote.unasked(match.target, end, cause, at);
    } catch { /* A record without proof of its owner is held for its usual reader. */ }
  }
  return confirmed && files.length <= MAX_FILES;
}
