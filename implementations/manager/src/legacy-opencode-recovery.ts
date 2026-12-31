import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeSync, type Stats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { DEV_OWNER, principalKey } from "@cotal-ai/core";
import { seatStoreDir } from "@cotal-ai/core/seat-store";
import type { LegacyRecoveryInput, LegacySessionRecoveryResult } from "./legacy-session-recovery.js";
import { readLegacyEventWalSession } from "./legacy-wal-recovery.js";

const SAFE_SEAT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const OPENCODE_SESSION_ID = /^ses[A-Za-z0-9_-]{1,128}$/;
const DB_FILES = ["opencode.db", "opencode.db-wal", "opencode.db-shm"] as const;
const COPY_CHUNK_BYTES = 64 * 1024;
const PROBE_READY_TIMEOUT_MS = 15_000;
const SESSION_FETCH_TIMEOUT_MS = 5_000;
const MAX_SESSION_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_STDOUT_SCAN_BYTES = 8 * 1024;
const LISTENING_URL_PATTERN = /(?:opencode )?server listening on (http:\/\/127\.0\.0\.1:(\d+))/;
const PROBE_CONFIG_JSON = JSON.stringify({ plugin: [], mcp: {}, provider: {}, autoupdate: false });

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

function copyPrivateFileExclusive(srcPath: string, dstPath: string, myUid: number): "ok" | "check-failed" {
  const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
  const writeFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let srcFd: number | undefined;
  let dstFd: number | undefined;
  try {
    srcFd = openSync(srcPath, readFlags);
    const st = fstatSync(srcFd);
    if (!st.isFile() || st.uid !== myUid || (st.mode & 0o077) !== 0) return "check-failed";
    dstFd = openSync(dstPath, writeFlags, 0o600);
    fchmodSync(dstFd, 0o600);
    const buf = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
    for (;;) {
      const n = readSync(srcFd, buf, 0, COPY_CHUNK_BYTES, null);
      if (n <= 0) break;
      let written = 0;
      while (written < n) written += writeSync(dstFd, buf, written, n - written);
    }
    return "ok";
  } catch {
    return "check-failed";
  } finally {
    if (dstFd !== undefined) { try { closeSync(dstFd); } catch { /* already closed */ } }
    if (srcFd !== undefined) { try { closeSync(srcFd); } catch { /* already closed */ } }
  }
}

function copyOldOpenCodeStore(workspaceRoot: string, seatName: string, lifecycleUid: string, myUid: number): { status: "ok"; destDir: string } | { status: "none-found" | "check-failed" } {
  if (!SAFE_SEAT_NAME.test(seatName)) return { status: "check-failed" };
  const cotalDir = resolve(workspaceRoot, ".cotal");
  const ocRoot = join(cotalDir, "opencode");
  const oldDir = join(ocRoot, seatName);
  for (const dir of [cotalDir, ocRoot, oldDir]) {
    const status = checkOwnedDir(dir, myUid);
    if (status === "absent") return { status: "none-found" };
    if (status === "check-failed") return { status: "check-failed" };
  }

  const present: string[] = [];
  for (const file of DB_FILES) {
    const full = join(oldDir, file);
    const st = lstatOrAbsent(full);
    if (st === "absent") {
      if (file === "opencode.db") return { status: "none-found" };
      continue;
    }
    if (st === "error" || st.isSymbolicLink() || !st.isFile() || st.uid !== myUid || (st.mode & 0o077) !== 0) {
      return { status: "check-failed" };
    }
    present.push(file);
  }

  const storesRoot = join(cotalDir, "seat-stores");
  const storesStatus = checkOwnedDir(storesRoot, myUid);
  if (storesStatus === "check-failed") return { status: "check-failed" };
  if (storesStatus === "absent") {
    try { mkdirSync(storesRoot, { mode: 0o700 }); } catch { return { status: "check-failed" }; }
  }

  let destDir: string;
  try { destDir = seatStoreDir(workspaceRoot, lifecycleUid); } catch { return { status: "check-failed" }; }
  try {
    mkdirSync(destDir, { mode: 0o700 });
  } catch {
    return { status: "check-failed" };
  }
  for (const file of present) {
    if (copyPrivateFileExclusive(join(oldDir, file), join(destDir, file), myUid) !== "ok") {
      return { status: "check-failed" };
    }
  }
  return { status: "ok", destDir };
}

function validateResolvedHarnessBinary(bin: string | undefined): string | undefined {
  const trimmed = bin?.trim();
  if (!trimmed || !isAbsolute(trimmed)) return undefined;
  try {
    accessSync(trimmed, constants.X_OK);
    return statSync(trimmed).isFile() ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

function buildProbeEnvironment(destDir: string, probeDir: string, password: string): { env: NodeJS.ProcessEnv; probeCwd: string } {
  const subdirs = {
    home: join(probeDir, "home"),
    cfg: join(probeDir, "cfg"),
    data: join(probeDir, "data"),
    state: join(probeDir, "state"),
    cache: join(probeDir, "cache"),
    cwd: join(probeDir, "cwd"),
  };
  for (const dir of Object.values(subdirs)) mkdirSync(dir, { mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
    HOME: subdirs.home,
    TMPDIR: probeDir,
    XDG_CONFIG_HOME: subdirs.cfg,
    XDG_DATA_HOME: subdirs.data,
    XDG_STATE_HOME: subdirs.state,
    XDG_CACHE_HOME: subdirs.cache,
    OPENCODE_DB: join(destDir, "opencode.db"),
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_CONFIG_CONTENT: PROBE_CONFIG_JSON,
    OPENCODE_DISABLE_AUTOUPDATE: "1",
    OPENCODE_DISABLE_CLAUDE_CODE: "1",
  };
  return { env, probeCwd: subdirs.cwd };
}

function awaitBoundLoopbackUrl(child: ChildProcess, timeoutMs: number): Promise<string | undefined> {
  return new Promise((done) => {
    let settled = false;
    let buf = "";
    const finish = (url: string | undefined): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners("data");
      done(url);
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    child.once("exit", () => finish(undefined));
    child.once("error", () => finish(undefined));
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      buf = (buf + chunk).slice(-MAX_STDOUT_SCAN_BYTES);
      const match = LISTENING_URL_PATTERN.exec(buf);
      if (!match) return;
      const port = Number(match[2]);
      if (Number.isInteger(port) && port >= 1 && port <= 65535) finish(match[1]!);
    });
  });
}

const JSON_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i;

function isIdleRecord(record: Record<string, unknown>): boolean {
  if (record.status === undefined || record.status === null) return true;
  if (typeof record.status === "string") return record.status === "idle";
  if (typeof record.status === "object") return (record.status as { type?: unknown }).type === "idle";
  return false;
}

function sessionDirectoryOf(rec: Record<string, unknown>): string | undefined {
  if (rec.revert !== undefined && rec.revert !== null) return undefined;
  const loc = rec.location;
  if (loc && typeof loc === "object") {
    const l = loc as { directory?: unknown; workspaceID?: unknown };
    if (l.workspaceID !== undefined && l.workspaceID !== null) return undefined;
    if (typeof l.directory === "string" && l.directory.trim()) return l.directory;
  }
  if (typeof rec.directory === "string" && rec.directory.trim()) return rec.directory;
  return undefined;
}

async function fetchSessionsEndpoint(
  baseUrl: string,
  routePath: "/api/session" | "/session",
  cwd: string,
  authHeader?: string,
): Promise<{ kind: "json"; data: unknown } | { kind: "not-found" } | { kind: "check-failed" }> {
  let target: URL;
  try {
    target = new URL(`${routePath}?directory=${encodeURIComponent(cwd)}`, baseUrl);
  } catch {
    return { kind: "check-failed" };
  }
  if (target.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(target.hostname)) {
    return { kind: "check-failed" };
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), SESSION_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(target, {
      method: "GET",
      headers: {
        accept: "application/json",
        "x-opencode-directory": cwd,
        ...(authHeader ? { authorization: authHeader } : {}),
      },
      signal: ac.signal,
    });
    if (res.status === 404 || res.status === 405) return { kind: "not-found" };
    if (!res.ok) return { kind: "check-failed" };
    const contentType = res.headers.get("content-type")?.trim() ?? "";
    if (!JSON_CONTENT_TYPE.test(contentType)) return { kind: "check-failed" };
    const text = await res.text();
    if (Buffer.byteLength(text, "utf8") > MAX_SESSION_RESPONSE_BYTES) return { kind: "check-failed" };
    return { kind: "json", data: JSON.parse(text) };
  } catch {
    return { kind: "check-failed" };
  } finally {
    clearTimeout(timer);
  }
}

async function countOpenCodeSessions(baseUrl: string, cwd: string, authHeader?: string): Promise<LegacySessionRecoveryResult> {
  let fetched = await fetchSessionsEndpoint(baseUrl, "/api/session", cwd, authHeader);
  if (fetched.kind === "not-found") {
    fetched = await fetchSessionsEndpoint(baseUrl, "/session", cwd, authHeader);
  }
  if (fetched.kind !== "json") return { kind: "no-binding", cause: "check-failed", disposition: "held" };
  const parsed = fetched.data;
  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === "object" && Array.isArray((parsed as { data?: unknown }).data)
      ? (parsed as { data: unknown[] }).data
      : undefined;
  if (!list) return { kind: "no-binding", cause: "check-failed", disposition: "held" };
  const expectedCwd = resolve(cwd);
  const matches: string[] = [];
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown> & { id?: unknown; parentID?: unknown; time?: { archived?: unknown } };
    if (typeof rec.id !== "string" || !OPENCODE_SESSION_ID.test(rec.id)) continue;
    const recDir = sessionDirectoryOf(rec);
    if (!recDir || resolve(recDir) !== expectedCwd) continue;
    if (rec.parentID !== undefined && rec.parentID !== null) continue;
    if (rec.time?.archived !== undefined && rec.time?.archived !== null) continue;
    if (!isIdleRecord(rec)) continue;
    matches.push(rec.id);
  }
  const outcome = matches.length === 0
    ? "kind=no-binding cause=none-found"
    : matches.length === 1
      ? "kind=bound"
      : "kind=no-binding cause=more-than-one";
  console.error(`legacy opencode probe: sessions_counted=${matches.length} ${outcome}`);
  if (matches.length === 0) return { kind: "no-binding", cause: "none-found", disposition: "held" };
  if (matches.length === 1) return { kind: "bound", sessionId: matches[0]! };
  return { kind: "no-binding", cause: "more-than-one", disposition: "held" };
}

function signalProcessGroup(pid: number, signal: NodeJS.Signals): "ok" | "esrch" | "eperm" {
  try {
    process.kill(-pid, signal);
    return "ok";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EPERM") {
      console.error(`legacy opencode probe: process-group ${signal} refused (EPERM)`);
      return "eperm";
    }
    return "esrch";
  }
}

async function terminateProcessGroup(child: ChildProcess, exited: () => boolean): Promise<"ok" | "eperm"> {
  const pid = child.pid;
  if (pid === undefined) return "ok";
  let eperm = false;
  const first = signalProcessGroup(pid, "SIGTERM");
  if (first === "eperm") eperm = true;
  if (first === "ok" && !exited()) {
    await new Promise<void>((done) => {
      const killTimer = setTimeout(() => {
        if (signalProcessGroup(pid, "SIGKILL") === "eperm") eperm = true;
        done();
      }, 2_000);
      child.once("exit", () => { clearTimeout(killTimer); done(); });
    });
  }
  if (signalProcessGroup(pid, "SIGKILL") === "eperm") eperm = true;
  return eperm ? "eperm" : "ok";
}

async function probeCopiedStoreSessions(
  destDir: string,
  seatCwd: string,
  resolvedBinary: string | undefined,
): Promise<LegacySessionRecoveryResult> {
  const bin = validateResolvedHarnessBinary(resolvedBinary);
  if (!bin) return { kind: "no-binding", cause: "check-failed", disposition: "held" };
  let probeDir: string;
  try {
    probeDir = mkdtempSync(join(destDir, ".probe-"));
  } catch {
    return { kind: "no-binding", cause: "check-failed", disposition: "held" };
  }
  const password = randomBytes(24).toString("hex");
  const authHeader = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const { env, probeCwd } = buildProbeEnvironment(destDir, probeDir, password);
  const child = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: probeCwd,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  let exited = false;
  child.once("exit", () => { exited = true; });
  child.once("error", () => { exited = true; });
  let probeResult: LegacySessionRecoveryResult = { kind: "no-binding", cause: "check-failed", disposition: "held" };
  let teardownStatus: "ok" | "eperm" = "ok";
  try {
    const baseUrl = await awaitBoundLoopbackUrl(child, PROBE_READY_TIMEOUT_MS);
    if (baseUrl && !exited) {
      probeResult = await countOpenCodeSessions(baseUrl, seatCwd, authHeader);
    }
  } finally {
    teardownStatus = await terminateProcessGroup(child, () => exited);
    try { rmSync(probeDir, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  }
  if (teardownStatus === "eperm") return { kind: "no-binding", cause: "check-failed", disposition: "held" };
  return probeResult;
}

/** Recover a pre-continuation OpenCode seat by raw-copying its store after proved exit and resolving
 *  one session from its Cotal WAL or a copy-side loopback OpenCode server probe. */
export async function recoverLegacyOpenCodeSession(input: LegacyRecoveryInput): Promise<LegacySessionRecoveryResult> {
  if (process.platform === "win32" || typeof process.getuid !== "function") {
    return { kind: "no-binding", cause: "check-failed" };
  }
  if (input.context?.exitProved !== true) {
    return { kind: "no-binding", cause: "check-failed" };
  }
  const myUid = process.getuid();
  const copied = copyOldOpenCodeStore(input.workspaceRoot, input.entry.name, input.entry.identity.lifecycleUid, myUid);
  if (copied.status !== "ok") return { kind: "no-binding", cause: copied.status };

  let principal: string;
  try {
    principal = input.entry.identity.mode === "user"
      ? principalKey(input.entry.identity.owner, input.entry.identity.actor).key
      : principalKey(DEV_OWNER, input.entry.identity.id).key;
  } catch {
    return { kind: "no-binding", cause: "check-failed", disposition: "held" };
  }

  const walResult = readLegacyEventWalSession({
    workspaceRoot: input.workspaceRoot,
    space: input.entry.space,
    principal,
    startedAt: input.entry.startedAt,
    threadIdPattern: OPENCODE_SESSION_ID,
  });
  if (walResult.kind === "bound") return walResult;
  if (walResult.cause !== "none-found") {
    return { kind: "no-binding", cause: walResult.cause, disposition: "held" };
  }
  return await probeCopiedStoreSessions(copied.destDir, input.entry.launch.cwd, input.context.resolvedBinary);
}
