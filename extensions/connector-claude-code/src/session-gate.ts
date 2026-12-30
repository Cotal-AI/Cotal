/** The sleep side of a launched Claude Code seat's control socket: which conversation the seat holds
 *  (`session`) and the cooperative gate the Manager raises before it stops the seat to sleep
 *  (`quiesce`). The seat's lifecycle hooks are the only source of both, so this wraps the hook handler
 *  and watches the main session's events on their way through. */
import { lstatSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { HookHandle, MeshAgent, QuiesceReply } from "@cotal-ai/connector-core";
import { isClaudeSessionId } from "./saved-session-record.js";

export interface SessionGate {
  /** The hook handler to serve: it records the main session's state, then hands the event on. */
  handle: HookHandle;
  /** The session the last main SessionStart named, or undefined before one: the state file the launch
   *  wrote is not an observation of the host. */
  session(): string | undefined;
  quiesce(): QuiesceReply;
  exportState(): { session: { id: string; transcript: string } | undefined; turnOpen: boolean };
}

/** The agent object itself carries its running resume, under a name every bundle knows. A live connector upgrade replaces the worker's bundle and
 *  not the supervisor's, so a map in this module would exist twice, and the side that is asked to sleep would not see the resume of the other. */
const RESUMING = Symbol.for("cotal.claude.resuming");
type Resuming = MeshAgent & { [RESUMING]?: Promise<void> };
const FILE_UNAVAILABLE = "Claude could not verify its saved conversation file";

/** Hold the fence until replay and any mode-specific resume work have finished. */
export function unquiesceClaudeSession(agent: MeshAgent, resume?: () => void): Promise<void> {
  const held: Resuming = agent;
  return held[RESUMING] ??= Promise.resolve().then(() => agent.unquiesce()).then(resume).finally(() => { delete held[RESUMING]; });
}

const OPENS_TURN = new Set(["UserPromptSubmit", "PreToolUse"]);
const ENDS_TURN = new Set(["Stop", "StopFailure", "SessionEnd"]);

export function createSessionGate(
  agent: MeshAgent,
  next: HookHandle,
  initial?: { session?: { id: string; transcript: string }; turnOpen?: boolean },
  /** Whether a wake would find this conversation. Without it, only the Manager judges where the file lies. */
  reopenable?: (session: { id: string; transcript: string }) => boolean,
): SessionGate {
  let current: { id: string; transcript: string } | undefined = initial?.session ? { ...initial.session } : undefined;
  let turnOpen = initial?.turnOpen ?? false;
  const handle: HookHandle = async (seat, ev, ctx) => {
    const main = ev.agent_id === undefined;
    const event = ev.hook_event_name ?? "";
    if (main && event === "SessionStart") current = sessionOf(ev) ?? current;
    const before = turnOpen;
    if (main && OPENS_TURN.has(event)) turnOpen = true;
    try {
      const reply = await next(seat, ev, ctx);
      // A prompt the seat refuses starts no turn.
      if (main && event === "UserPromptSubmit" && reply.decision === "block") turnOpen = before;
      return reply;
    } finally {
      if (main && ENDS_TURN.has(event)) turnOpen = false;
    }
  };
  return {
    handle,
    session: () => current?.id,
    quiesce: () => {
      const session = current;
      const checked = session && reopenable ? () => {
        if (!reopenable(session)) throw new Error(FILE_UNAVAILABLE);
        return session;
      } : session;
      return quiesceClaudeSession(agent, checked, turnOpen ? "Claude turn is active" : undefined);
    },
    exportState: () => ({ session: current ? { ...current } : undefined, turnOpen }),
  };
}

/** Both Claude seat modes use the same inbox gate and session checkpoint reply. */
export function quiesceClaudeSession(agent: MeshAgent, session: { id: string; transcript?: string } | (() => { id: string; transcript?: string }) | undefined, busy?: string): QuiesceReply {
  if ((agent as Resuming)[RESUMING]) return { ok: false, reason: "Claude is resuming its conversation" };
  if (!session) return { ok: false, reason: "Claude session is not ready" };
  if (!agent.quiesced) {
    const refused = refusal(agent, busy);
    if (refused) return { ok: false, reason: refused };
  }
  let held: { id: string; transcript?: string };
  try {
    held = typeof session === "function" ? session() : session;
    const file = held.transcript === undefined ? undefined : lstatSync(held.transcript, { throwIfNoEntry: false });
    if (!file?.isFile() || file.size === 0) held = { id: held.id };
  } catch { return { ok: false, reason: FILE_UNAVAILABLE }; }
  if (!agent.quiesced) agent.quiesce();
  return { ok: true, sessionId: held.id, ...(held.transcript !== undefined ? { sessionFile: held.transcript } : {}) };
}

/** The main session a SessionStart names, when its transcript path is that session's own file. */
function sessionOf(ev: Record<string, unknown>): { id: string; transcript: string } | undefined {
  const id = ev.session_id;
  const transcript = ev.transcript_path;
  if (!isClaudeSessionId(id) || typeof transcript !== "string" || !isAbsolute(transcript) || basename(transcript) !== `${id}.jsonl`) return undefined;
  return { id, transcript };
}

/** Why the seat cannot be quiesced now. */
function refusal(agent: MeshAgent, busy?: string): string | undefined {
  if (agent.stopping) return "the seat is stopping";
  if (busy) return busy;
  const held = agent.quiesceTurnRefusalReason();
  if (held) return held;
  if (agent.queuedCommands > 0) return "owner command is in flight";
  return undefined;
}
