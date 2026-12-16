import { constants, closeSync, fstatSync, openSync, readSync, mkdirSync, lstatSync, readdirSync, rmSync, unlinkSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { CONTROL_PROTOCOL_VERSION, assertControlSocketDir, type ControlEndpoint } from "@cotal-ai/core/control-exchange";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";
import type { HookEvent } from "@cotal-ai/connector-core";
import { wakeServerAlive } from "./wake-paths.js";

export const NATIVE_ID = /^[A-Za-z0-9_-]{1,128}$/;
export const PERSONAL_LIFECYCLE: ReadonlySet<string> = new Set([
  "SessionStart", "UserPromptSubmit", "PreToolUse", "PostToolBatch", "Notification", "Stop", "StopFailure", "SessionEnd",
]);
const ROUTE_ENTRY = /^([1-9]\d{0,9})-([A-Za-z0-9_-]{12})$/;
const KEY = /^[A-Za-z0-9_-]{43}$/;

export function personalSession(value: unknown): { session: string; path: string; event: HookEvent } | undefined {
  if (!value || typeof value !== "object") return undefined;
  const event = value as HookEvent;
  const session = event.session_id, path = event.transcript_path;
  if (typeof event.hook_event_name !== "string" || typeof session !== "string" || !NATIVE_ID.test(session) ||
      typeof path !== "string" || !isAbsolute(path) || basename(path) !== `${session}.jsonl`) return undefined;
  return { session, path, event };
}

function routesRoot(): string {
  return join(tmpdir(), `cch-${process.getuid!()}`);
}

function routeDir(id: string): string {
  return join(routesRoot(), id);
}

function readPrivate(file: string): Record<string, unknown> | undefined {
  let fd: number;
  try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.uid !== process.getuid!() || (st.mode & 0o077) !== 0 || st.size > 8192) return undefined;
    const data = Buffer.alloc(8193);
    const size = readSync(fd, data, 0, data.length, 0);
    if (size === data.length) return undefined;
    const value: unknown = JSON.parse(data.subarray(0, size).toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } finally { closeSync(fd); }
}

function endpoint(dir: string, token: string): ControlEndpoint {
  return { path: join(dir, "ctl"), token, version: CONTROL_PROTOCOL_VERSION };
}

interface PersonalRoute {
  endpoint: ControlEndpoint;
  serverPid: number;
  hostPid: number;
  bound: boolean;
}

/** Read private per-server announcements. Each publisher owns its directory; no shared claim is taken. */
export function personalRoutes(session: string, path: string, hostPid?: number): PersonalRoute[] {
  if (process.platform !== "linux" || !NATIVE_ID.test(session)) return [];
  const root = routesRoot();
  if (!lstatSync(root, { throwIfNoEntry: false })) return [];
  assertControlSocketDir(join(root, "ctl"));
  return readdirSync(root).sort().flatMap((id) => {
    const entry = ROUTE_ENTRY.exec(id);
    const serverPid = Number(entry?.[1]);
    if (!entry || !wakeServerAlive(serverPid)) return [];
    try {
      const dir = routeDir(id);
      assertControlSocketDir(join(dir, "ctl"));
      const record = readPrivate(join(dir, "host.json"));
      if (!record || record.version !== CONTROL_PROTOCOL_VERSION || typeof record.token !== "string" || !KEY.test(record.token) ||
          typeof record.hostPid !== "number" || !Number.isSafeInteger(record.hostPid) || record.hostPid <= 0 ||
          record.serverPid !== serverPid ||
          (hostPid !== undefined && hostPid !== record.hostPid) || !lstatSync(join(dir, "ctl"), { throwIfNoEntry: false })?.isSocket()) return [];
      const bound = readPrivate(join(dir, `s-${session}.json`))?.path === path;
      if (hostPid === undefined && !bound) return [];
      return [{ endpoint: endpoint(dir, record.token), serverPid: record.serverPid, hostPid: record.hostPid, bound }];
    } catch { return []; }
  });
}

/** Start from a fresh private directory and publish only once its socket listens. */
export function createPersonalRoute(hostPid: number) {
  const root = routesRoot();
  mkdirSync(root, { mode: 0o700, recursive: true });
  assertControlSocketDir(join(root, "ctl"));
  for (const id of readdirSync(root)) {
    const entry = ROUTE_ENTRY.exec(id);
    if (entry && !wakeServerAlive(Number(entry[1]))) {
      const stale = routeDir(id);
      try { assertControlSocketDir(join(stale, "ctl")); rmSync(stale, { recursive: true, force: true }); }
      catch { /* another host may have removed it */ }
    }
  }
  const dir = routeDir(`${process.pid}-${randomBytes(9).toString("base64url")}`);
  mkdirSync(dir, { mode: 0o700 });
  const token = randomBytes(32).toString("base64url");
  return {
    endpoint: endpoint(dir, token),
    publish() {
      writeSecretFileAtomic(join(dir, "host.json"), JSON.stringify({ hostPid, serverPid: process.pid, token, version: CONTROL_PROTOCOL_VERSION }));
    },
    bind(session: string, path: string) {
      const file = join(dir, `s-${session}.json`);
      if (readPrivate(file)?.path === path) return;
      writeSecretFileAtomic(file, JSON.stringify({ path }));
    },
    unbind(session: string) {
      try { unlinkSync(join(dir, `s-${session}.json`)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    },
    close() { rmSync(dir, { recursive: true, force: true }); },
  };
}
