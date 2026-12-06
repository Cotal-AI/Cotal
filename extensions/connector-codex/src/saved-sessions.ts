/**
 * The operator's saved Codex conversations, for the Manager's saved-session picker, and the approved
 * copy a launch forks from one.
 *
 * Codex records each conversation as a rollout under `<CODEX_HOME>/sessions/YYYY/MM/DD/`. A listed
 * row is an interactive conversation (the sources Codex's own `/resume` lists) recorded for exactly
 * the launch directory, with paginated history. Its revision is the digest of the same snapshot a
 * live fork carries (fork-bundle.ts): the rollout and every ancestor it references. When the handle
 * is redeemed, the capture reads that snapshot again and checks the store and revision, and the launch
 * forks it through the approved-fork path, so the operator's own files are only read. Titles are never read: Codex derives a thread's name
 * from its first prompt, which would put transcript text in the picker.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, openSync, readdirSync, readSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SavedSessionCaptureOpts, SavedSessionInfo, SavedSessionList, SavedSessionListOpts } from "@cotal-ai/core";
import { readForkBundle } from "./fork-bundle.js";

/** How many rows one listing offers, newest first. */
const SESSIONS_MAX = 16;
/** How many rollouts one listing opens before it stops looking. */
const SCAN_MAX = 512;
/** The largest first record a listing reads: the session record carries the base instructions. */
const META_MAX = 1024 * 1024;
const ROLLOUT = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;
const DATE_PART = /^\d+$/;
/** The interactive sources, as Codex's own `/resume` lists them. */
const INTERACTIVE = new Set(["cli", "vscode"]);

/** The operator's Codex home, as Codex itself resolves it. */
export function codexSourceHome(): string {
  return process.env.CODEX_HOME?.trim() || join(homedir(), ".codex");
}

/** The home's real path and a name for the store it holds: the same value each time the same
 *  `sessions` directory is read, and another one for any other directory at that path. */
function store(home: string): { home: string; store: string } {
  const real = realpathSync(home);
  const sessions = statSync(join(real, "sessions"));
  if (!sessions.isDirectory()) throw new Error("no sessions directory");
  return { home: real, store: createHash("sha256").update(JSON.stringify([real, sessions.dev, sessions.ino])).digest("hex") };
}

/** Entries of `dir` that match `pattern`, newest name first, or none when it cannot be read. */
function names(dir: string, pattern: RegExp): string[] {
  try {
    return readdirSync(dir).filter((name) => pattern.test(name)).sort().reverse();
  } catch {
    return [];
  }
}

/** The rollout's first record, read without following a link, or undefined when it is not one. */
function sessionMeta(path: string): Record<string, unknown> | undefined {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const buffer = Buffer.alloc(META_MAX);
    let length = 0;
    while (length < buffer.length) {
      const n = readSync(fd, buffer, length, buffer.length - length, null);
      if (n === 0) break;
      const newline = buffer.indexOf(10, length);
      length += n;
      if (newline >= 0 && newline < length) break;
    }
    const end = buffer.subarray(0, length).indexOf(10);
    if (end < 0) return undefined;
    const record = JSON.parse(buffer.subarray(0, end).toString("utf8")) as { type?: unknown; payload?: unknown };
    return record.type === "session_meta" && record.payload && typeof record.payload === "object" ? record.payload as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The saved conversations recorded for exactly `cwd` in the operator's Codex home. */
export async function listCodexSavedSessions(opts: SavedSessionListOpts): Promise<SavedSessionList> {
  if (process.platform !== "linux") return { supported: false, reason: "Codex saved sessions are offered on Linux only" };
  let found: { home: string; store: string };
  try {
    found = store(codexSourceHome());
  } catch {
    return { supported: false, reason: "the Codex home has no readable sessions directory" };
  }
  const sessions: SavedSessionInfo[] = [];
  let scanned = 0;
  const root = join(found.home, "sessions");
  walk: for (const year of names(root, DATE_PART))
    for (const month of names(join(root, year), DATE_PART))
      for (const day of names(join(root, year, month), DATE_PART))
        for (const file of names(join(root, year, month, day), ROLLOUT)) {
          if (sessions.length >= SESSIONS_MAX || ++scanned > SCAN_MAX) break walk;
          const path = join(root, year, month, day, file);
          const id = ROLLOUT.exec(file)![1]!;
          const meta = sessionMeta(path);
          if (!meta || meta.id !== id || meta.cwd !== opts.cwd || meta.history_mode !== "paginated" ||
            typeof meta.source !== "string" || !INTERACTIVE.has(meta.source)) continue;
          let bytes: Buffer;
          try {
            bytes = readForkBundle(found.home, id, opts.cwd);
          } catch {
            continue; // Too large, or a chain this connector cannot carry. It cannot be selected.
          }
          let updatedAt: string | undefined;
          try { updatedAt = statSync(path).mtime.toISOString(); } catch { updatedAt = undefined; }
          sessions.push({ id, title: "Codex session", revision: createHash("sha256").update(bytes).digest("hex"), state: "saved", ...(updatedAt && { updatedAt }) });
        }
  return { supported: true, store: found.store, sessions };
}

/** A listed conversation's snapshot, read again from the operator's Codex home and checked against
 *  the store and revision it was listed at. */
export async function captureCodexSavedSession(opts: SavedSessionCaptureOpts): Promise<Uint8Array> {
  if (process.platform !== "linux") throw new Error("Codex saved sessions are offered on Linux only");
  const found = store(codexSourceHome());
  if (found.store !== opts.store) throw new Error("another store");
  const bytes = readForkBundle(found.home, opts.id, opts.cwd);
  if (createHash("sha256").update(bytes).digest("hex") !== opts.revision) throw new Error("changed since it was listed");
  return bytes;
}
