/**
 * The operator's saved Jcode sessions, for the Manager's saved-session picker, and the snapshot a
 * launch forks from one.
 *
 * Jcode keeps each session as `<home>/sessions/<id>.json`, with a journal of later saves beside it.
 * A listed row is one Jcode's own session picker shows by default: a session snapshot (not an
 * import) with conversation history, not a debug session, recorded for exactly the launch directory.
 * A session still running in a live process is left out. Each read folds the journal through the
 * stable reader a fork uses (session-fork.ts), and the row's revision is the digest of the single
 * export a live fork carries, so a listed session forks through the same approved path. The
 * operator's files are only read. Titles are never shown: Jcode titles a session with its first
 * prompt.
 */
import { createHash } from "node:crypto";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { userJcodeHome } from "@1jehuang/jcode-sdk";
import { LOCAL_FORK_SNAPSHOT_MAX_BYTES as MAX_BYTES, type SavedSessionCaptureOpts, type SavedSessionInfo, type SavedSessionList, type SavedSessionListOpts } from "@cotal-ai/core";
import { jcodeExport, readJcodeForkSource, type JcodeForkSource } from "./session-fork.js";

/** How many rows one listing offers, newest first. */
const SESSIONS_MAX = 16;
/** How many of the newest sessions one listing reads before it stops looking. */
const SCAN_MAX = 128;
const SNAPSHOT = /^(session_[A-Za-z0-9_.-]{1,200})\.json$/;

/** The home's real path and a name for the store it holds: the same value each time the same
 *  `sessions` directory is read, and another one for any other directory at that path. */
function store(): { home: string; store: string } {
  const home = realpathSync(userJcodeHome());
  const sessions = statSync(join(home, "sessions"));
  if (!sessions.isDirectory()) throw new Error("no sessions directory");
  return { home, store: createHash("sha256").update(JSON.stringify([home, sessions.dev, sessions.ino])).digest("hex") };
}

/** Whether a process with this id is running now. */
function running(pid: number | undefined): boolean {
  if (pid === undefined || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The export for a session that may be listed for `cwd`, or undefined. */
function listable(source: JcodeForkSource, cwd: string): Buffer | undefined {
  if (source.workingDir !== cwd || source.isDebug || source.messages.length === 0 ||
    (source.status === "Active" && running(source.lastPid))) return undefined;
  const bytes = Buffer.from(jcodeExport(source, cwd), "utf8");
  return bytes.length <= MAX_BYTES ? bytes : undefined;
}

/** An RFC 3339 UTC time for a Jcode `updated_at`, or undefined. */
function utc(value: string): string | undefined {
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

/** The saved sessions recorded for exactly `cwd` in the operator's Jcode home. */
export async function listJcodeSavedSessions(opts: SavedSessionListOpts): Promise<SavedSessionList> {
  if (process.platform !== "linux") return { supported: false, reason: "Jcode saved sessions are offered on Linux only" };
  let found: { home: string; store: string };
  try {
    found = store();
  } catch {
    return { supported: false, reason: "the Jcode home has no readable sessions directory" };
  }
  const dir = join(found.home, "sessions");
  const candidates: { id: string; at: number }[] = [];
  for (const name of readdirSync(dir)) {
    const id = SNAPSHOT.exec(name)?.[1];
    if (!id) continue;
    let at = 0;
    for (const file of [`${id}.json`, `${id}.journal.jsonl`]) {
      try { at = Math.max(at, statSync(join(dir, file)).mtimeMs); } catch { /* no journal */ }
    }
    candidates.push({ id, at });
  }
  candidates.sort((a, b) => b.at - a.at);
  const sessions: SavedSessionInfo[] = [];
  for (const { id } of candidates.slice(0, SCAN_MAX)) {
    if (sessions.length >= SESSIONS_MAX) break;
    let source: JcodeForkSource;
    try {
      source = readJcodeForkSource(found.home, id);
    } catch {
      continue; // Unreadable, or kept changing while it was read. It cannot be selected now.
    }
    const bytes = listable(source, opts.cwd);
    if (!bytes) continue;
    const updatedAt = utc(source.updatedAt);
    sessions.push({ id, title: "Jcode session", revision: createHash("sha256").update(bytes).digest("hex"), state: "saved", ...(updatedAt && { updatedAt }) });
  }
  return { supported: true, store: found.store, sessions };
}

/** A listed session's export, read again from the operator's Jcode home and checked against the
 *  store and revision it was listed at. */
export async function captureJcodeSavedSession(opts: SavedSessionCaptureOpts): Promise<Uint8Array> {
  if (process.platform !== "linux") throw new Error("Jcode saved sessions are offered on Linux only");
  const found = store();
  if (found.store !== opts.store) throw new Error("another store");
  if (!SNAPSHOT.test(`${opts.id}.json`)) throw new Error("not a Jcode session id");
  const bytes = listable(readJcodeForkSource(found.home, opts.id), opts.cwd);
  if (!bytes || createHash("sha256").update(bytes).digest("hex") !== opts.revision) throw new Error("changed since it was listed");
  return bytes;
}
