import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import {
  assertControlEndpoint,
  assertControlSocketDir,
  controlCall,
  createPrivateRecord,
  mkSecretDir,
  type ControlEndpoint,
} from "@cotal-ai/core";
import { agentLifecycleSecretFilePaths } from "@cotal-ai/workspace";

const MAX_RECORD_BYTES = 16 * 1024;
const ADOPTION_CALL_TIMEOUT_MS = 3_000;

export interface RetainedControlRecord {
  readonly version: 1;
  readonly space: string;
  readonly name: string;
  readonly lifecycleUid: string;
  readonly instanceId: string;
  readonly control: ControlEndpoint;
}

export interface AdoptedControlProof {
  readonly path: string;
  readonly control: ControlEndpoint;
  readonly version: string;
  readonly sessionId: string;
}

/** Persist a seat's local control endpoint inside its lifecycle secret family (`0600`, `O_EXCL`, non-symlink). */
export function writeRetainedControlRecord(root: string, record: RetainedControlRecord): string {
  assertControlEndpoint(record.control);
  const file = agentLifecycleSecretFilePaths(root, record.space, record.name, record.lifecycleUid).control;
  mkSecretDir(dirname(file));
  createPrivateRecord(file, JSON.stringify(record));
  return file;
}

/** Remove the lifecycle-keyed retained control record if present. */
export function removeRetainedControlRecord(root: string, space: string, name: string, lifecycleUid: string): void {
  const file = agentLifecycleSecretFilePaths(root, space, name, lifecycleUid).control;
  rmSync(file, { force: true });
}

function readPrivateRecordNoFollow(file: string): string | undefined {
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return undefined;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return undefined;
    if (process.platform !== "win32") {
      if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return undefined;
      if ((stat.mode & 0o077) !== 0) return undefined;
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

function parseControlRecord(
  raw: string,
  expected: { space: string; name: string; lifecycleUid: string; instanceId: string },
): ControlEndpoint | undefined {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  if (
    parsed.version !== 1 ||
    parsed.space !== expected.space ||
    parsed.name !== expected.name ||
    parsed.lifecycleUid !== expected.lifecycleUid ||
    parsed.instanceId !== expected.instanceId
  ) {
    return undefined;
  }
  const control = parsed.control as ControlEndpoint | undefined;
  if (!control || typeof control !== "object") return undefined;
  try {
    assertControlEndpoint(control);
  } catch {
    return undefined;
  }
  return { path: control.path, token: control.token, version: control.version };
}

function verifySocketPath(socketPath: string): boolean {
  try {
    assertControlSocketDir(socketPath);
  } catch {
    return false;
  }
  if (process.platform === "win32") return true;
  const st = lstatSync(socketPath, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isSocket()) return false;
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return false;
  return true;
}

async function controlRequest(control: ControlEndpoint, frame: Record<string, unknown>): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await controlCall(control, frame, { timeoutMs: ADOPTION_CALL_TIMEOUT_MS, maxReplyBytes: 64 * 1024 });
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

/**
 * Re-verify a retained control record and prove the live endpoint before attaching it to an adopted seat.
 * Refuses symlinks, permissive file modes, identity/instance mismatches, bad socket directories, and
 * endpoints that fail authenticated `version` or `session` proof. Never logs the record or token.
 */
export async function adoptRetainedControlEndpoint(opts: {
  root: string;
  space: string;
  name: string;
  lifecycleUid: string;
  instanceId: string;
  expectedSessionId?: string;
}): Promise<AdoptedControlProof | undefined> {
  const path = agentLifecycleSecretFilePaths(opts.root, opts.space, opts.name, opts.lifecycleUid).control;
  const raw = readPrivateRecordNoFollow(path);
  if (raw === undefined) return undefined;
  const control = parseControlRecord(raw, opts);
  if (!control || !verifySocketPath(control.path)) return undefined;

  const verReply = await controlRequest(control, { op: "version" });
  if (verReply?.ok !== true || typeof verReply.version !== "string" || !verReply.version) return undefined;

  const sessReply = await controlRequest(control, { op: "session" });
  if (sessReply?.ok !== true || typeof sessReply.sessionId !== "string" || !sessReply.sessionId) return undefined;
  if (opts.expectedSessionId !== undefined && sessReply.sessionId !== opts.expectedSessionId) return undefined;

  return { path, control, version: verReply.version, sessionId: sessReply.sessionId };
}
