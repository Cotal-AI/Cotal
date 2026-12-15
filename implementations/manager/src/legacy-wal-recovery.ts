import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, type Stats } from "node:fs";
import { join, resolve } from "node:path";
import type { LegacySessionRecoveryResult } from "./legacy-session-recovery.js";

const MAX_WAL_WALK_ENTRIES = 1024;
const MAX_WAL_BYTES = 256 * 1024;

function hashPart(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function lstatOrAbsent(path: string): Stats | "absent" | "error" {
  try {
    return lstatSync(path);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "error";
  }
}

function checkOwnedDir(path: string, myUid: number): "ok" | "absent" | "check-failed" {
  const st = lstatOrAbsent(path);
  if (st === "absent") return "absent";
  if (st === "error" || st.isSymbolicLink() || !st.isDirectory()) return "check-failed";
  if (st.uid !== myUid || (st.mode & 0o022) !== 0) return "check-failed";
  return "ok";
}

function readPrivateWalFile(path: string, myUid: number, floorMs: number): { status: "ok"; text: string } | { status: "stale" } | { status: "check-failed" } {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(path, flags);
  } catch {
    return { status: "check-failed" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== myUid || (st.mode & 0o077) !== 0 || st.size <= 0 || st.size > MAX_WAL_BYTES) {
      return { status: "check-failed" };
    }
    if (st.mtimeMs < floorMs) return { status: "stale" };
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { status: "ok", text: buf.subarray(0, offset).toString("utf8") };
  } catch {
    return { status: "check-failed" };
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

/** Options for reading a pre-continuation seat's Cotal-owned `.cotal/events/` WAL directory. */
export interface LegacyWalRecoveryOptions {
  workspaceRoot: string;
  space: string;
  principal: string;
  startedAt: string;
  threadIdPattern: RegExp;
}

/** Recover a single session thread id from `<workspaceRoot>/.cotal/events/<h(space)>/<h(principal)>`. */
export function readLegacyEventWalSession(opts: LegacyWalRecoveryOptions): LegacySessionRecoveryResult {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    return { kind: "no-binding", cause: "check-failed" };
  }
  const myUid = process.getuid();
  const startedAtMs = Date.parse(opts.startedAt);
  if (!Number.isFinite(startedAtMs)) return { kind: "no-binding", cause: "check-failed" };
  const floorMs = Math.floor(startedAtMs / 1000) * 1000;

  const cotalDir = resolve(opts.workspaceRoot, ".cotal");
  const eventsDir = join(cotalDir, "events");
  const spaceDir = join(eventsDir, hashPart(opts.space));
  const principalDir = join(spaceDir, hashPart(opts.principal));
  for (const dir of [cotalDir, eventsDir, spaceDir, principalDir]) {
    const status = checkOwnedDir(dir, myUid);
    if (status === "absent") return { kind: "no-binding", cause: "none-found" };
    if (status === "check-failed") return { kind: "no-binding", cause: "check-failed" };
  }

  let threadDirs: string[];
  try {
    threadDirs = readdirSync(principalDir);
  } catch {
    return { kind: "no-binding", cause: "check-failed" };
  }
  if (threadDirs.length > MAX_WAL_WALK_ENTRIES) return { kind: "no-binding", cause: "check-failed" };

  const matches: string[] = [];
  for (const dirName of threadDirs) {
    const threadDir = join(principalDir, dirName);
    const dirStatus = checkOwnedDir(threadDir, myUid);
    if (dirStatus !== "ok") return { kind: "no-binding", cause: "check-failed" };
    const walPath = join(threadDir, "wal.json");
    const walStat = lstatOrAbsent(walPath);
    if (walStat === "absent") continue;
    if (walStat === "error" || walStat.isSymbolicLink() || !walStat.isFile()) {
      return { kind: "no-binding", cause: "check-failed" };
    }
    const read = readPrivateWalFile(walPath, myUid, floorMs);
    if (read.status === "stale") continue;
    if (read.status === "check-failed") return { kind: "no-binding", cause: "check-failed" };
    let parsed: unknown;
    try {
      parsed = JSON.parse(read.text);
    } catch {
      return { kind: "no-binding", cause: "check-failed" };
    }
    const doc = parsed as { space?: unknown; principal?: unknown; threadId?: unknown };
    if (doc.space !== opts.space || doc.principal !== opts.principal) {
      return { kind: "no-binding", cause: "check-failed" };
    }
    if (typeof doc.threadId !== "string" || !opts.threadIdPattern.test(doc.threadId) || hashPart(doc.threadId) !== dirName) {
      return { kind: "no-binding", cause: "check-failed" };
    }
    matches.push(doc.threadId);
  }

  if (matches.length === 0) return { kind: "no-binding", cause: "none-found" };
  if (matches.length === 1) return { kind: "bound", sessionId: matches[0]! };
  return { kind: "no-binding", cause: "more-than-one" };
}
