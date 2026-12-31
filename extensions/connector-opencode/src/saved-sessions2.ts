/**
 * The operator's saved OpenCode sessions, for the Manager's saved-session picker, read through the
 * operator's own running OpenCode background service.
 *
 * That service already owns the operator's store, so reading through it opens no second writer.
 * OpenCode's standalone `session list` and `export` open the store themselves, and `session list`
 * starts the service when none runs, so neither is used. When no qualified service is running the
 * listing says so and starts nothing. Only the service's own state file is read, and its password
 * goes only to the loopback address that file names.
 *
 * A listed row is a top-level, idle session recorded for exactly the launch directory, with no
 * workspace and no staged revert. Its revision is the digest of the session's native export, the
 * same bytes a live fork carries (fork-source2.ts). The capture exports the session again when its
 * handle is redeemed and returns the bytes only when the digest still matches, and the launch forks
 * them through the approved-fork path (approved-fork2.ts). Titles are never shown: OpenCode names a
 * session after its first prompt.
 */
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import {
  LOCAL_FORK_SNAPSHOT_MAX_BYTES as MAX_BYTES,
  type SavedSessionCaptureOpts,
  type SavedSessionInfo,
  type SavedSessionList,
  type SavedSessionListOpts,
  type SavedSessionSource,
} from "@cotal-ai/core";
import { activeSessionsOf, sessionRecordIdle } from "./native-idle.js";
import { array, object, time } from "./native-rows2.js";
import { qualifiedOpenCode2Version, unqualifiedOpenCode2 } from "./opencode-line.js";
import { privateOpenCodeApi, readOpenCodeExport } from "./opencode2-http.js";

/** How many rows one listing offers, newest first. */
const SESSIONS_MAX = 16;
/** How many of the directory's sessions one listing asks the service for. */
const PAGE = 50;
const TIMEOUT_MS = 6_000;
const STATE_MAX = 64 * 1024;
const ID = /^ses[a-zA-Z0-9_-]+$/;
/** The service listens on loopback only; any other address is refused before a password is sent. */
const LOOPBACK = /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d{1,5}$/;

interface Service {
  url: string;
  auth: string;
  store: string;
}

/** OpenCode's state directory, as OpenCode resolves it. */
function stateHome(): string {
  const xdg = process.env.XDG_STATE_HOME?.trim();
  return xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state");
}

/** The running service's address and password, read from its private state file without following a
 *  link, and a name for the store it serves. Throws when there is none to use. */
function service(): Service {
  const path = join(stateHome(), "opencode", "service.json");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0 || st.size < 2 || st.size > STATE_MAX)
      throw new Error("the service state file is not private to this user");
    const bytes = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < bytes.length) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (n === 0) break;
      offset += n;
    }
    text = bytes.subarray(0, offset).toString("utf8");
  } finally {
    closeSync(fd);
  }
  const state = object(JSON.parse(text));
  const { id, url, password, version } = state;
  if (typeof id !== "string" || !id || id.length > 512 || typeof url !== "string" || !LOOPBACK.test(url) ||
    typeof password !== "string" || !password) throw new Error("the service state file does not name a private OpenCode service");
  const reportedVersion = typeof version === "string" ? version : undefined;
  if (!qualifiedOpenCode2Version(reportedVersion)) throw new Error(unqualifiedOpenCode2(reportedVersion));
  const username = process.env.OPENCODE_SERVER_USERNAME?.trim() || "opencode";
  return {
    url,
    auth: `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
    store: createHash("sha256").update(JSON.stringify(["opencode-service", realpathSync(dirname(path)), id])).digest("hex"),
  };
}

/** A session record that may be listed for `cwd`, or undefined. */
function listable(value: unknown, cwd: string, active: Record<string, unknown>): { id: string; updated: string | undefined } | undefined {
  const info = object(value);
  const location = object(info.location);
  const id = info.id;
  if (typeof id !== "string" || !ID.test(id) || location.directory !== cwd || location.workspaceID !== undefined ||
    info.revert != null || info.parentID != null || !sessionRecordIdle(active, info, id)) return undefined;
  return { id, updated: time(object(info.time).updated) };
}

/** The session's native export, checked to name this session and directory unchanged since `updated`. */
async function exported(svc: Service, id: string, cwd: string, updated: string | undefined, signal: AbortSignal): Promise<Buffer> {
  const bytes = await readOpenCodeExport(svc.url, svc.auth, id, signal, MAX_BYTES);
  const data = object(object(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))).data);
  const info = object(data.info);
  const location = object(info.location);
  if (info.id !== id || location.directory !== cwd || location.workspaceID !== undefined || info.revert != null ||
    !Array.isArray(data.messages) || time(object(info.time).updated) !== updated) throw new Error("the export does not match its session");
  return bytes;
}

/** The idle record for `id` in `cwd`, read from the service now. */
async function current(svc: Service, id: string, cwd: string, signal: AbortSignal) {
  const api = privateOpenCodeApi(svc.url, svc.auth);
  const init = { redirect: "error", signal } as const;
  const active = activeSessionsOf(await api("/api/session/active", init, TIMEOUT_MS, MAX_BYTES));
  if (!active) throw new Error("OpenCode returned an invalid active-session map");
  const row = await api(`/api/session/${encodeURIComponent(id)}`, init, TIMEOUT_MS, MAX_BYTES);
  const found = listable(object(row).data, cwd, active);
  if (!found || found.id !== id) throw new Error("the session is busy, moved or reverted");
  return found;
}

/** The saved sessions recorded for exactly `cwd` in the operator's store. */
export async function listOpenCodeSavedSessions(opts: SavedSessionListOpts): Promise<SavedSessionList> {
  if (process.platform !== "linux") return { supported: false, reason: "OpenCode saved sessions are offered on Linux only" };
  let svc: Service;
  try {
    svc = service();
  } catch (e) {
    return { supported: false, reason: `OpenCode saved sessions are unavailable: ${(e as Error).message}` };
  }
  const signal = AbortSignal.timeout(4 * TIMEOUT_MS);
  const api = privateOpenCodeApi(svc.url, svc.auth);
  const init = { redirect: "error", signal } as const;
  const active = activeSessionsOf(await api("/api/session/active", init, TIMEOUT_MS, MAX_BYTES));
  if (!active) throw new Error("OpenCode returned an invalid active-session map");
  const page = object(await api(`/api/session?directory=${encodeURIComponent(opts.cwd)}&limit=${PAGE}`, init, TIMEOUT_MS, MAX_BYTES));
  const sessions: SavedSessionInfo[] = [];
  for (const value of array(page.data)) {
    if (sessions.length >= SESSIONS_MAX) break;
    const found = listable(value, opts.cwd, active);
    if (!found) continue;
    let bytes: Buffer;
    try {
      bytes = await exported(svc, found.id, opts.cwd, found.updated, signal);
    } catch {
      continue; // Too large, or changed while it was read. It cannot be selected now.
    }
    sessions.push({ id: found.id, title: "OpenCode session", revision: createHash("sha256").update(bytes).digest("hex"), state: "saved",
      ...(found.updated && { updatedAt: found.updated }) });
  }
  return { supported: true, store: svc.store, sessions };
}

/** A listed session's export, read again through the same service and returned only when the
 *  session is still idle and its digest is the revision it was listed at. */
export async function captureOpenCodeSavedSession(opts: SavedSessionCaptureOpts): Promise<Uint8Array> {
  if (process.platform !== "linux") throw new Error("OpenCode saved sessions are offered on Linux only");
  const svc = service();
  if (svc.store !== opts.store) throw new Error("another store");
  return stableExport(svc, opts.id, opts.cwd, opts.revision);
}

/** Capture one operator-named session from the same private store the picker reads. */
export async function captureOpenCodeResume(opts: SavedSessionListOpts & { id: string }): Promise<SavedSessionSource> {
  if (process.platform !== "linux" || !ID.test(opts.id) || opts.id.length > 128) throw new Error("invalid OpenCode resume source");
  const svc = service();
  const snapshot = await stableExport(svc, opts.id, opts.cwd);
  return { cwd: opts.cwd, store: svc.store, revision: createHash("sha256").update(snapshot).digest("hex"), snapshot };
}

async function stableExport(svc: Service, id: string, cwd: string, revision?: string): Promise<Buffer> {
  const signal = AbortSignal.timeout(3 * TIMEOUT_MS);
  const before = await current(svc, id, cwd, signal);
  const bytes = await exported(svc, id, cwd, before.updated, signal);
  if (revision !== undefined && createHash("sha256").update(bytes).digest("hex") !== revision) throw new Error("changed since it was listed");
  if ((await current(svc, id, cwd, signal)).updated !== before.updated) throw new Error("changed while it was read");
  return bytes;
}
