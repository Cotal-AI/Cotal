import { createHash } from "node:crypto";
import { lstatSync, rmSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { writeSecretFileAtomic, type LaunchOpts } from "@cotal-ai/core";

const CONTINUE = "COTAL_CODEX_CONTINUE_SESSION";
const REOPEN = "COTAL_CODEX_REOPEN_SESSION";
const SESSION_STATE = "COTAL_CODEX_SESSION_STATE";

type SessionOptions = Pick<LaunchOpts, "continueSession" | "reopenSession" | "resume">;

/** A target is a native thread ID and never a rollout path or a search query. */
function exactTarget({ continueSession, reopenSession, resume }: SessionOptions) {
  if ([resume, continueSession, reopenSession].filter((value) => value !== undefined).length > 1)
    throw new Error("codex connector: resume, continueSession and reopenSession are mutually exclusive");
  const target = continueSession !== undefined ? continueSession : reopenSession;
  if (target !== undefined && (typeof target !== "string" || !target || target !== target.trim() || target.length > 4096 || /[\p{Cc}]/u.test(target)))
    throw new Error("codex connector: expected a nonempty thread id without control characters or surrounding whitespace");
  if (target !== undefined) return { threadId: target, mode: reopenSession !== undefined ? "reopen" : "continue" } as const;
  return undefined;
}

export function codexSessionEnv(opts: SessionOptions): Record<string, string> {
  const target = exactTarget(opts);
  return target ? { [target.mode === "reopen" ? REOPEN : CONTINUE]: target.threadId } : {};
}

export function codexSessionTarget(env: NodeJS.ProcessEnv) {
  return exactTarget({ continueSession: env[CONTINUE], reopenSession: env[REOPEN] });
}

/** Derive the same private home for the same seat; refuse links before touching managed paths. */
export function codexSeatHome(dataRoot: string, space: string, name: string): string {
  const slug = `${space}-${name}`.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40);
  const key = createHash("sha256").update(`${space}\0${name}`).digest("hex").slice(0, 12);
  const cotal = resolve(dataRoot, ".cotal");
  const root = join(cotal, "codex");
  const agentHome = join(root, `${slug || "agent"}-${key}`);
  if (!agentHome.startsWith(root + sep)) throw new Error(`Codex home ${agentHome} escapes ${root}`);
  for (const path of [cotal, root, agentHome]) {
    try {
      if (lstatSync(path).isSymbolicLink()) throw new Error(`refusing symlinked managed path: ${path}`);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return agentHome;
}

function statePath(codexHome: string, lifecycleUid: string): string {
  const key = createHash("sha256").update(lifecycleUid).digest("hex");
  return join(codexHome, `session-state-${key}.json`);
}

/** Clear the prior process's proof before a new process may prove this lifecycle. */
export function prepareCodexSessionState(env: Record<string, string>, opts: Pick<LaunchOpts, "space" | "name" | "lifecycleUid">): string | undefined {
  if (opts.lifecycleUid === undefined) return undefined;
  const path = statePath(codexSeatHome(env.COTAL_CODEX_HOME.trim(), opts.space.trim(), opts.name.trim()), opts.lifecycleUid);
  rmSync(path, { force: true });
  env[SESSION_STATE] = path;
  return path;
}

export function codexSessionCheckpoint(codexHome: string, lifecycleUid: string | undefined): string | undefined {
  const path = process.env[SESSION_STATE];
  if (path === undefined) return undefined;
  if (!lifecycleUid || statePath(codexHome, lifecycleUid) !== path) throw new Error("Codex session state path does not match this lifecycle");
  return path;
}

export function persistCodexSession(path: string | undefined, sessionId: string, status: "running" | "quit"): void {
  if (path) writeSecretFileAtomic(path, `${JSON.stringify({ version: 1, sessionId, status })}\n`);
}
