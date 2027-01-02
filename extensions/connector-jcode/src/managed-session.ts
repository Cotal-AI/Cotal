import { createHash } from "node:crypto";
import { join } from "node:path";
import { unlinkFileNoFollow, writeSecretFileAtomic, type LaunchOpts } from "@cotal-ai/core";
import { JcodeConnectorError } from "./startup-diagnostics.js";

const CONTINUE = "COTAL_JCODE_CONTINUE_SESSION";
const REOPEN = "COTAL_JCODE_REOPEN_SESSION";
const STATE = "COTAL_JCODE_SESSION_STATE";

type SessionOptions = Pick<LaunchOpts, "resume" | "continueSession" | "reopenSession" | "once">;

export function isJcodeSessionId(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,199}$/.test(value) && !value.includes("..");
}

export function jcodeSessionTarget({ resume, continueSession, reopenSession, once }: SessionOptions) {
  if ([resume, continueSession, reopenSession].filter((value) => value !== undefined).length > 1)
    throw new JcodeConnectorError("session_refused", "jcode connector: resume, continueSession and reopenSession are mutually exclusive");
  const sessionId = continueSession ?? reopenSession;
  if (sessionId === undefined) return undefined;
  if (once) throw new JcodeConnectorError("session_refused", "jcode connector: a once seat cannot continue or reopen a session");
  if (!isJcodeSessionId(sessionId))
    throw new JcodeConnectorError("session_refused", "jcode connector: expected a Jcode session id");
  return { sessionId, mode: reopenSession !== undefined ? "reopen" : "continue" } as const;
}

export type JcodeSessionTarget = NonNullable<ReturnType<typeof jcodeSessionTarget>>;

export function jcodeSessionEnv(target: JcodeSessionTarget | undefined): Record<string, string> {
  return target ? { [target.mode === "reopen" ? REOPEN : CONTINUE]: target.sessionId } : {};
}

export function readJcodeSessionTarget(env: NodeJS.ProcessEnv) {
  return jcodeSessionTarget({ resume: env.COTAL_JCODE_RESUME, continueSession: env[CONTINUE], reopenSession: env[REOPEN], once: env.COTAL_JCODE_ONCE === "1" });
}

function statePath(home: string, lifecycleUid: string): string {
  const key = createHash("sha256").update(lifecycleUid).digest("hex");
  return join(home, `session-state-${key}.json`);
}

export function prepareJcodeSessionState(env: Record<string, string>, home: string, lifecycleUid: string | undefined, once: boolean | undefined): string | undefined {
  if (!lifecycleUid || once) return undefined;
  const path = statePath(home, lifecycleUid);
  unlinkFileNoFollow(path);
  env[STATE] = path;
  return path;
}

export function jcodeSessionCheckpoint(env: NodeJS.ProcessEnv, home: string, lifecycleUid: string | undefined): string | undefined {
  const path = env[STATE];
  if (path === undefined) return undefined;
  if (!lifecycleUid || env.COTAL_JCODE_ONCE === "1" || statePath(home, lifecycleUid) !== path)
    throw new JcodeConnectorError("session_refused", "Jcode session state path does not match this lifecycle");
  return path;
}

export function persistJcodeSession(path: string | undefined, sessionId: string | undefined, status: "running" | "quit"): void {
  if (!path || !sessionId) return;
  try {
    writeSecretFileAtomic(path, `${JSON.stringify({ version: 1, sessionId, status })}\n`);
  } catch (error) {
    throw new JcodeConnectorError("session_refused", "could not write the seat's Jcode session state", { cause: error });
  }
}
