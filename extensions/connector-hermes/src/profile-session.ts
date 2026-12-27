import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, rmSync, renameSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { acquireLock, ensureDirNoSymlink, realDirNoSymlink, writeSecretFileAtomic, type LaunchOpts } from "@cotal-ai/core";
import { durableHermesHome, HERMES_FORK_RECORD, isHermesForkRef } from "./seat-home.js";
import { profileHost, recordedGatewayExited, type GatewayProcess } from "./profile-process.js";

const SESSION = "cotal-profile-session.json";
const PROCESS = "cotal-gateway-process.json";
const ID = /^hcs1_[A-Za-z0-9_-]{24}$/;
const CONTINUE = "COTAL_HERMES_CONTINUE_SESSION";
const REOPEN = "COTAL_HERMES_REOPEN_SESSION";
const DURABLE = "COTAL_HERMES_DURABLE_PROFILE";
const RESUME = "COTAL_HERMES_RESUME";

export function supportsHermesProfile(platform = process.platform, adopt = process.env.COTAL_HERMES_ADOPT_HOME): boolean {
  return (platform === "linux" || platform === "darwin") && !adopt?.trim();
}

function exactTarget({ resume, continueSession, reopenSession }: Pick<LaunchOpts, "resume" | "continueSession" | "reopenSession">) {
  if ([resume, continueSession, reopenSession].filter((value) => value !== undefined).length > 1)
    throw new Error("Hermes: resume, continueSession and reopenSession are mutually exclusive");
  const id = continueSession === undefined ? reopenSession : continueSession;
  if (id !== undefined && (typeof id !== "string" || !ID.test(id))) throw new Error("Hermes needs a valid recorded profile session id");
  return id === undefined ? undefined : { id, key: reopenSession === undefined ? CONTINUE : REOPEN };
}

function requireManagedProfile(adopt = process.env.COTAL_HERMES_ADOPT_HOME) {
  if (adopt?.trim())
    throw new Error("Hermes cannot continue or reopen a COTAL_HERMES_ADOPT_HOME profile");
  if (!supportsHermesProfile(process.platform, adopt)) {
    const platform = process.platform === "win32" ? "Windows" : process.platform;
    throw new Error(`Hermes on ${platform} does not support profile continuation or reopening`);
  }
}

export function profileLaunch(opts: LaunchOpts) {
  const target = exactTarget(opts);
  if (target) requireManagedProfile();
  // The Manager supplies the authorized launch cwd. Foreground CLI launches also mint a lifecycle
  // for mesh delivery, but they have no Manager to record or reopen their profile.
  const managed = supportsHermesProfile() && !!opts.lifecycleUid && opts.cwd !== undefined && !opts.once;
  if (!managed) {
    if (target) throw new Error("Hermes profile continuation and reopening need a managed lifecycle and cannot run as a once task");
    return undefined;
  }
  const workspace = opts.workspaceRoot;
  if (!workspace || !isAbsolute(workspace)) throw new Error("a managed Hermes profile needs an absolute workspace root");
  const seat = durableHermesHome(workspace, opts.space.trim(), opts.name.trim());
  if (target || isHermesForkRef(opts.resume)) {
    readSession(seat, target?.id);
    if (!opts.validateOnly) requireGatewayGone(join(seat.root, PROCESS));
  }
  return { ...seat, sessionStatePath: checkpointPath(seat, opts.lifecycleUid!), env: { [DURABLE]: "1", ...(target && { [target.key]: target.id }) } };
}

export function profileRequest(env: NodeJS.ProcessEnv) {
  const target = exactTarget({ resume: env[RESUME], continueSession: env[CONTINUE], reopenSession: env[REOPEN] });
  const durable = env[DURABLE] === "1";
  if (target || durable) requireManagedProfile(env.COTAL_HERMES_ADOPT_HOME ?? "");
  if ((target && !durable) || (durable && (!env.COTAL_LIFECYCLE_UID || !isAbsolute(env.COTAL_WORKSPACE_ROOT ?? ""))))
    throw new Error("Hermes profile continuation and reopening need a managed lifecycle and an absolute workspace root");
  return { durable, sessionId: target?.id, resume: env[RESUME]?.trim(), lifecycleUid: env.COTAL_LIFECYCLE_UID };
}

type Seat = ReturnType<typeof durableHermesHome>;

/** What the Manager reads while this lifecycle runs and removes when it ends. It is a file of its own, beside
 *  the profile, because the profile's record must outlive a stop for a later start to open the conversation again. */
function checkpointPath(seat: Seat, lifecycleUid: string): string {
  return `${seat.root}.session-${createHash("sha256").update(lifecycleUid).digest("hex").slice(0, 16)}.json`;
}

function privateRecord(path: string): unknown {
  const info = lstatSync(path);
  if (!info.isFile() || info.nlink !== 1 || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0 || info.size > 4096)
    throw new Error(`Hermes profile record ${basename(path)} is not a private regular file`);
  return JSON.parse(readFileSync(path, "utf8"));
}

function checkSeat(seat: Seat): boolean {
  if (!realDirNoSymlink(dirname(seat.root), basename(seat.root))) return false;
  for (const dir of [seat.root, join(seat.root, "profiles"), seat.home]) {
    const info = lstatSync(dir, { throwIfNoEntry: false });
    if (!info) break;
    if (!info.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0)
      throw new Error(`Hermes profile directory ${dir} is not private or is a link`);
  }
  return true;
}

function checkSavedEntry(path: string, directory: boolean): void {
  const info = lstatSync(path);
  if (info.uid !== process.getuid!() || (directory ? !info.isDirectory() : !info.isFile() || info.nlink !== 1))
    throw new Error(`Hermes cannot keep session data at ${path}: it is not owned profile data`);
}

function readSession(seat: Seat, expected?: string): string {
  checkSeat(seat);
  let state: { version?: unknown; sessionId?: unknown; status?: unknown } | null;
  try { state = privateRecord(join(seat.home, SESSION)) as { version?: unknown; sessionId?: unknown; status?: unknown } | null; }
  catch (error) { throw new Error(`Hermes cannot reopen its recorded conversation: ${SESSION} is missing or unreadable (${(error as Error).message})`); }
  if (state?.version !== 1 || state.status !== "running" || typeof state.sessionId !== "string" || !ID.test(state.sessionId))
    throw new Error(`Hermes cannot reopen its recorded conversation: ${SESSION} is malformed`);
  if (expected !== undefined && expected !== state.sessionId)
    throw new Error("Hermes cannot reopen its recorded conversation: the profile session id does not match");
  return state.sessionId;
}

function requireGatewayGone(path: string, host = profileHost()) {
  let record: unknown;
  try { record = privateRecord(path); }
  catch (error) { throw new Error(`Hermes cannot prove the previous gateway exited: ${(error as Error).message}`); }
  if (!recordedGatewayExited(record, host))
    throw new Error("Hermes cannot prove the previous gateway exited from its host, boot and process record");
}

// SQLite can leave committed changes in the WAL after an interrupted shutdown. The sessions
// directory holds Hermes's chat-key index and native transcripts. Keep both with the fork record.
const SAVED = new Set([SESSION, HERMES_FORK_RECORD, "state.db", "state.db-wal", "state.db-shm", "state.db-journal", "sessions", "cron"]);
const ROOT_FILES = new Set([PROCESS, "profiles", "kanban", "kanban.db", "kanban.db-wal", "kanban.db-shm", "kanban.db-journal"]);

export function cleanHermesProfile(seat: Seat) {
  const saved: string[] = [];
  for (const entry of readdirSync(seat.home)) {
    const path = join(seat.home, entry);
    if (SAVED.has(entry)) saved.push(path);
    else rmSync(path, { recursive: true, force: true });
  }
  for (const path of saved) checkSavedEntry(path, ["sessions", "cron"].includes(basename(path)));
  const cron = realDirNoSymlink(seat.home, "cron");
  if (cron) {
    for (const entry of readdirSync(cron)) {
      const path = join(cron, entry);
      if (entry === "jobs.json") checkSavedEntry(path, false);
      else rmSync(path, { recursive: true, force: true });
    }
  }
  const kanban = realDirNoSymlink(seat.root, "kanban");
  if (kanban) {
    for (const entry of readdirSync(kanban)) {
      const path = join(kanban, entry);
      if (/\.db(?:-wal|-shm|-journal)?$/.test(entry)) checkSavedEntry(path, false);
      else rmSync(path, { recursive: true, force: true });
    }
  }
  for (const entry of readdirSync(seat.root)) {
    const path = join(seat.root, entry);
    if (ROOT_FILES.has(entry)) checkSavedEntry(path, entry === "profiles" || entry === "kanban");
    else rmSync(path, { recursive: true, force: true });
  }
}

export function claimHermesProfile(workspace: string, space: string, name: string, request: ReturnType<typeof profileRequest>) {
  const seat = durableHermesHome(workspace, space, name);
  const host = profileHost();
  const parent = ensureDirNoSymlink(workspace, ".cotal", "hermes");
  const info = lstatSync(parent);
  if (info.uid !== process.getuid!() || (info.mode & 0o077) !== 0)
    throw new Error(`Hermes profile directory ${parent} is not private`);
  // The lock is outside the profile so a fresh launch holds the same barrier across deletion.
  const lock = acquireLock(`${seat.root}.lock`, {
    waitMs: 0, label: "Hermes profile launcher",
    onTimeout: (owner) => new Error(`Hermes cannot prove the previous profile launcher (pid ${owner.pid}) exited`),
  });
  const processPath = join(seat.root, PROCESS);
  const recordProcess = (process: GatewayProcess | null | "starting") =>
    writeSecretFileAtomic(processPath, JSON.stringify({ ...host, process }));
  try {
    const exists = checkSeat(seat);
    if (exists) requireGatewayGone(processPath, host);
    const reopen = request.sessionId !== undefined || isHermesForkRef(request.resume);
    let existingId: string | undefined;
    if (reopen) {
      existingId = readSession(seat, request.sessionId);
      cleanHermesProfile(seat);
    } else {
      if (exists) {
        // Move the closed generation out of the way first. A failed recursive removal must not
        // leave half a store under the canonical name where an exact launch could reopen it.
        const closed = `${seat.root}.closed-${randomBytes(8).toString("hex")}`;
        renameSync(seat.root, closed);
        rmSync(closed, { recursive: true });
      }
      ensureDirNoSymlink(dirname(seat.root), basename(seat.root));
      recordProcess(null);
      ensureDirNoSymlink(seat.root, "profiles", basename(seat.home));
    }
    // Codex materializes the conversation before the first turn so recovery never needs a fresh
    // fallback. Hermes has no chat to prime: bind the empty profile before its first turn instead.
    const sessionId = existingId ?? `hcs1_${randomBytes(18).toString("base64url")}`;
    const publish = () => {
      const state = JSON.stringify({ version: 1, sessionId, status: "running" });
      if (!reopen) writeSecretFileAtomic(join(seat.home, SESSION), state);
      writeSecretFileAtomic(checkpointPath(seat, request.lifecycleUid!), state);
    };
    return { ...seat, sessionId, publish, recordProcess, release: () => lock.release() };
  } catch (error) {
    lock.release();
    throw error;
  }
}
