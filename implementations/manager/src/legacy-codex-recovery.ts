import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import { namedSeatHomeDir } from "@cotal-ai/core/seat-store";
import type { LegacyRecoveryInput, LegacySessionRecoveryResult } from "./legacy-session-recovery.js";

const MAX_ROLLOUT_WALK_ENTRIES = 1024;
const MAX_FIRST_LINE_BYTES = 64 * 1024;
const YEAR_DIR = /^\d{4}$/;
const TWO_DIGIT_DIR = /^\d{2}$/;
const ROLLOUT_FILE = /^rollout-.+\.jsonl$/;
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]{1,128}$/;

function lstatOrAbsent(path: string): Stats | "absent" | "error" {
  try {
    return lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "error";
  }
}

/** Codex creates rollouts with OpenOptions::create (0o666 & ~umask, typically 0o644) in 0o755
 *  directories. Refuse group or other write bits across the chain; read bits are allowed. */
function isNotGroupOrWorldWritable(mode: number): boolean {
  return (mode & 0o022) === 0;
}

function readBoundedFirstLine(path: string, myUid: number): string | "check-failed" {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch {
    return "check-failed";
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== myUid || !isNotGroupOrWorldWritable(st.mode)) return "check-failed";
    const buf = Buffer.allocUnsafe(MAX_FIRST_LINE_BYTES);
    const bytesRead = readSync(fd, buf, 0, MAX_FIRST_LINE_BYTES, 0);
    if (bytesRead <= 0) return "check-failed";
    const slice = buf.subarray(0, bytesRead);
    const nl = slice.indexOf(0x0a);
    return (nl === -1 ? slice : slice.subarray(0, nl)).toString("utf8");
  } catch {
    return "check-failed";
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

function parseRolloutSessionId(filePath: string, fileName: string, expectedCwd: string, myUid: number): string | "check-failed" {
  const line = readBoundedFirstLine(filePath, myUid);
  if (line === "check-failed") return "check-failed";
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return "check-failed";
  }
  const meta = parsed as { type?: unknown; payload?: { id?: unknown; cwd?: unknown } };
  if (meta.type !== "session_meta" || !meta.payload || typeof meta.payload !== "object") return "check-failed";
  const { id, cwd } = meta.payload;
  if (typeof id !== "string" || !SAFE_SESSION_ID.test(id)) return "check-failed";
  if (!fileName.endsWith(`-${id}.jsonl`)) return "check-failed";
  if (typeof cwd !== "string" || !cwd.trim() || resolve(cwd) !== resolve(expectedCwd)) return "check-failed";
  return id;
}

function walkDayDir(
  dayPath: string,
  expectedCwd: string,
  floorMs: number,
  myUid: number,
  budget: { seen: number },
  matches: string[],
): "ok" | "check-failed" {
  let entries: string[];
  try {
    entries = readdirSync(dayPath);
  } catch {
    return "check-failed";
  }
  budget.seen += entries.length;
  if (budget.seen > MAX_ROLLOUT_WALK_ENTRIES) return "check-failed";
  for (const name of entries) {
    const full = join(dayPath, name);
    const st = lstatOrAbsent(full);
    if (st === "absent" || st === "error" || st.isSymbolicLink() || !st.isFile()) return "check-failed";
    if (!ROLLOUT_FILE.test(name)) continue;
    if (st.uid !== myUid || !isNotGroupOrWorldWritable(st.mode)) return "check-failed";
    if (st.mtimeMs < floorMs) continue;
    const sessionId = parseRolloutSessionId(full, name, expectedCwd, myUid);
    if (sessionId === "check-failed") return "check-failed";
    matches.push(sessionId);
  }
  return "ok";
}

function listSubdirs(dirPath: string, pattern: RegExp, myUid: number, budget: { seen: number }): string[] | "check-failed" {
  let entries: string[];
  try {
    entries = readdirSync(dirPath);
  } catch {
    return "check-failed";
  }
  budget.seen += entries.length;
  if (budget.seen > MAX_ROLLOUT_WALK_ENTRIES) return "check-failed";
  const subdirs: string[] = [];
  for (const name of entries) {
    if (!pattern.test(name)) return "check-failed";
    const full = join(dirPath, name);
    const st = lstatOrAbsent(full);
    if (st === "absent" || st === "error" || st.isSymbolicLink() || !st.isDirectory()) return "check-failed";
    if (st.uid !== myUid || !isNotGroupOrWorldWritable(st.mode)) return "check-failed";
    subdirs.push(full);
  }
  return subdirs;
}

function checkOwnedDir(path: string, myUid: number): "ok" | "absent" | "check-failed" {
  const st = lstatOrAbsent(path);
  if (st === "absent") return "absent";
  if (st === "error" || st.isSymbolicLink() || !st.isDirectory()) return "check-failed";
  if (st.uid !== myUid || !isNotGroupOrWorldWritable(st.mode)) return "check-failed";
  return "ok";
}

/** Recover a pre-continuation Codex seat's session id via a bounded walk of its private CODEX_HOME. */
export function recoverLegacyCodexSession(input: LegacyRecoveryInput): LegacySessionRecoveryResult {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    return { kind: "no-binding", cause: "check-failed" };
  }
  const myUid = process.getuid();
  const startedAtMs = Date.parse(input.entry.startedAt);
  if (!Number.isFinite(startedAtMs) || !input.entry.launch.cwd.trim()) {
    return { kind: "no-binding", cause: "check-failed" };
  }
  const floorMs = Math.floor(startedAtMs / 1000) * 1000;
  let home: string;
  try {
    home = namedSeatHomeDir(input.workspaceRoot, "codex", input.entry.space, input.entry.name);
  } catch {
    return { kind: "no-binding", cause: "check-failed" };
  }

  const cotalDir = resolve(input.workspaceRoot, ".cotal");
  const codexRoot = join(cotalDir, "codex");
  const sessionsDir = join(home, "sessions");
  for (const dir of [cotalDir, codexRoot, home, sessionsDir]) {
    const status = checkOwnedDir(dir, myUid);
    if (status === "absent") return { kind: "no-binding", cause: "none-found" };
    if (status === "check-failed") return { kind: "no-binding", cause: "check-failed" };
  }

  const budget = { seen: 0 };
  const matches: string[] = [];
  const years = listSubdirs(sessionsDir, YEAR_DIR, myUid, budget);
  if (years === "check-failed") return { kind: "no-binding", cause: "check-failed" };
  for (const yearDir of years) {
    const months = listSubdirs(yearDir, TWO_DIGIT_DIR, myUid, budget);
    if (months === "check-failed") return { kind: "no-binding", cause: "check-failed" };
    for (const monthDir of months) {
      const days = listSubdirs(monthDir, TWO_DIGIT_DIR, myUid, budget);
      if (days === "check-failed") return { kind: "no-binding", cause: "check-failed" };
      for (const dayDir of days) {
        if (walkDayDir(dayDir, input.entry.launch.cwd, floorMs, myUid, budget, matches) === "check-failed") {
          return { kind: "no-binding", cause: "check-failed" };
        }
      }
    }
  }

  if (matches.length === 0) return { kind: "no-binding", cause: "none-found" };
  if (matches.length === 1) return { kind: "bound", sessionId: matches[0]! };
  return { kind: "no-binding", cause: "more-than-one" };
}
