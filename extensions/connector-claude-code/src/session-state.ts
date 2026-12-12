/** The seat's session-state file: which Claude Code conversation the seat holds now. The launch mints
 *  its path and the seat's lifecycle hooks write it, in the `{version:1, sessionId, status}` shape the
 *  Manager reads for Pi and OpenCode. */
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";
import { isClaudeSessionId } from "./saved-session-record.js";

const SESSION_STATE_ENV = "COTAL_CLAUDE_SESSION_STATE";

/** A launch's pinned session: the id Claude starts under, written to the session-state file before
 *  the program runs, so the seat proves its session as soon as it joins, whatever Claude shows before
 *  its first SessionStart. Empty for a launch with no workspace or lifecycle. */
export interface PinnedSession {
  env: Record<string, string>;
  /** `--session-id <id>`, or nothing when the launch keeps an id it already has. */
  args: string[];
  /** The state file the Manager reads, named only when the id was written before start. A launch
   *  whose session only Claude knows until the person picks names none, and is not armed. */
  sessionStatePath?: string;
}

/** The launch fields a pin reads. */
export interface PinOptions {
  name: string;
  workspaceRoot?: string;
  lifecycleUid?: string;
  validateOnly?: boolean;
  reopenSession?: string;
  continueSession?: string;
  launchOptions?: Record<string, unknown>;
}

/** Pin a new id for a launch that starts a session, or the given `keep` id for one that continues
 *  or reopens a session Claude already has. With `pin` false the file is named but left for the
 *  seat's first SessionStart to write. */
export function pinSession(opts: PinOptions, keep?: string, pin = true): PinnedSession {
  if (opts.validateOnly) return { env: {}, args: [] };
  const path = mintSessionStatePath(opts);
  if (!path) return { env: {}, args: [] };
  if (!pin) return { env: { [SESSION_STATE_ENV]: path }, args: [] };
  const id = keep ?? randomUUID();
  writeState(path, id, "running");
  return { env: { [SESSION_STATE_ENV]: path }, args: keep === undefined ? ["--session-id", id] : [], sessionStatePath: path };
}

/** The pinned id the launch hands `pinSession`: the session a reopen or continue keeps, the id of a
 *  native fork copy the launch resumes, or undefined for a launch that starts a new session. */
function keptSession(opts: PinOptions, nativePath: string | undefined): string | undefined {
  return opts.reopenSession ?? opts.continueSession ?? (nativePath === undefined ? undefined : basename(nativePath, ".jsonl"));
}

/** Operator launch options that choose Claude's session themselves. Claude refuses --session-id
 *  beside --resume or --continue without --fork-session, so the launch adds none of its own. */
const OWN_SESSION_OPTIONS = ["resume", "r", "continue", "c", "session-id", "fork-session", "from-pr"];

/** The session id the operator's own options name, when they name one Claude will run under: a
 *  `session-id`, or a `resume` by id that does not fork. Undefined when only Claude knows the session
 *  before it starts: the picker, `continue`, a fork without its own id, a resume by name. */
function operatorSession(options: Record<string, unknown>): string | undefined {
  const text = (key: string): string | undefined => (typeof options[key] === "string" ? options[key] as string : undefined);
  const chosen = text("session-id");
  if (isClaudeSessionId(chosen)) return chosen;
  const resumed = text("resume") ?? text("r");
  const forks = Object.hasOwn(options, "fork-session");
  return !forks && isClaudeSessionId(resumed) ? resumed : undefined;
}

/** Pin the launch's session into `env`, and return the argv it adds (with `--resume` for a native
 *  fork copy the launch reopens) and the state file the Manager may read. A launch whose own options
 *  choose the session is pinned to the id they name, with no flag added; when they name none, its
 *  seat names its session at its first SessionStart. */
export function applyPin(opts: PinOptions, nativePath: string | undefined, env: Record<string, string>): { args: string[]; sessionStatePath?: string } {
  const options = opts.launchOptions ?? {};
  const own = Object.keys(options).some((key) => OWN_SESSION_OPTIONS.includes(key));
  const named = own ? operatorSession(options) : undefined;
  const pin = pinSession(opts, own ? named : keptSession(opts, nativePath), !own || named !== undefined);
  Object.assign(env, pin.env);
  const resume = nativePath === undefined ? [] : ["--resume", nativePath];
  return { args: [...resume, ...(own ? [] : pin.args)], ...(pin.sessionStatePath ? { sessionStatePath: pin.sessionStatePath } : {}) };
}

/** `<workspaceRoot>/.cotal/claude-sessions/<name>-<lifecycleUid>.json`, or undefined for a launch with
 *  no workspace or lifecycle. A stale file of the same lifecycle is removed, so the new process is the
 *  only writer and nothing reads a dead seat's session as current. */
function mintSessionStatePath(opts: { name: string; workspaceRoot?: string; lifecycleUid?: string }): string | undefined {
  if (!opts.workspaceRoot || !opts.lifecycleUid) return undefined;
  const root = join(opts.workspaceRoot, ".cotal", "claude-sessions");
  const path = join(root, `${opts.name}-${opts.lifecycleUid}.json`);
  mkSecretDir(root);
  rmSync(path, { force: true });
  return path;
}

/** Record the main session a hook names. Subagent hooks and an id that does not name its own
 *  transcript file write nothing. A failed write must not cost the hook its reply, and the Manager
 *  refuses to sleep or restart a seat whose file does not name its session, so it is reported, not
 *  thrown. */
export function recordSessionState(env: NodeJS.ProcessEnv, ev: Record<string, unknown>, status: "running" | "quit"): void {
  try {
    writeSessionState(env, ev, status);
  } catch (e) {
    process.stderr.write(`[cotal-connector] session state not written: ${e instanceof Error ? e.message : String(e)}\n`);
  }
}

function writeSessionState(env: NodeJS.ProcessEnv, ev: Record<string, unknown>, status: "running" | "quit"): void {
  const path = env[SESSION_STATE_ENV]?.trim();
  if (!path || ev.agent_id !== undefined) return;
  const id = ev.session_id;
  const transcript = ev.transcript_path;
  if (!isClaudeSessionId(id) || typeof transcript !== "string" || !isAbsolute(transcript) || basename(transcript) !== `${id}.jsonl`) return;
  // The record follows the host, /clear and /resume included. The Manager holds the seat to the
  // session its launch pinned, so a record that names another one makes it refuse sleep and retire the
  // seat rather than continue it.
  writeState(path, id, status);
}

function writeState(path: string, sessionId: string, status: "running" | "quit"): void {
  mkSecretDir(dirname(path));
  writeSecretFileAtomic(path, `${JSON.stringify({ version: 1, sessionId, status })}\n`);
}
