/** The sleep side of a launched Claude Code seat's control socket: which conversation the seat holds
 *  (`session`) and the cooperative gate the Manager raises before it stops the seat to sleep
 *  (`quiesce`). The seat's lifecycle hooks are the only source of both, so this wraps the hook handler
 *  and watches the main session's events on their way through. */
import { lstatSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import type { HookEvent, HookHandle, MeshAgent, QuiesceReply, SleepCheckReply } from "@cotal-ai/connector-core";
import { claudeReleaseRefusal } from "./claude-release.js";
import { ClaudeSessionOutOfReach, isClaudeSessionId } from "./saved-session-record.js";

export interface SessionGate {
  /** The hook handler to serve: it records the main session's state, then hands the event on. */
  handle: HookHandle;
  /** The session the last main SessionStart named, or undefined before one: the state file the launch
   *  wrote is not an observation of the host. */
  session(): string | undefined;
  /** {@link session}, when the last event of the main conversation named it too. Every hook event carries the
   *  id of the conversation it belongs to. Undefined from a SessionEnd until the next event. */
  confirmedSession(): string | undefined;
  quiesce(): QuiesceReply;
  /** What `quiesce` would answer now. */
  sleepCheck(): SleepCheckReply;
  /** End the open turn on an interrupt, which reaches the gate through no hook. */
  interrupted(): void;
  exportState(): SessionGateState;
}

/** Work of the main session that goes on outside a turn and ends with the process. */
export type ClaudeBackground = "none" | "command" | "task" | "wake-up" | "schedule" | "unknown";

export interface SessionGateState {
  readonly session: { id: string; transcript: string } | undefined;
  readonly turnOpen: boolean;
  /** Absent in the state of an earlier worker, which did not follow this work. */
  readonly background?: ClaudeBackground;
  /** The session the last event of the main conversation named. Absent from an earlier worker too. */
  readonly seen?: string;
  /** Whether the session began empty and has had no turn. Absent in the state of an earlier worker. */
  readonly unused?: boolean;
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
/** How a SessionStart names a session that begins empty. A resumed or forked one has a history. */
const BEGINS_EMPTY = new Set(["startup", "clear"]);

export function createSessionGate(
  agent: MeshAgent,
  next: HookHandle,
  initial?: Partial<SessionGateState>,
  /** Refuses a conversation that a wake would not find. */
  assertInReach?: (session: { id: string; transcript: string }) => void,
  claudeVersion?: () => string | undefined,
): SessionGate {
  let current: { id: string; transcript: string } | undefined = initial?.session ? { ...initial.session } : undefined;
  let turnOpen = initial?.turnOpen ?? false;
  let seen = initial?.seen;
  let background = initial?.background ?? "unknown";
  let unused = initial?.unused ?? false;
  const handle: HookHandle = async (seat, ev, ctx) => {
    const main = ev.agent_id === undefined;
    const event = ev.hook_event_name ?? "";
    if (main && event === "SessionStart") {
      const started = sessionOf(ev);
      if (started && started.id !== current?.id) unused = BEGINS_EMPTY.has(String(ev.source));
      current = started ?? current;
    }
    const before = { turnOpen, unused };
    if (main) seen = event === "SessionEnd" ? undefined : sessionOf(ev)?.id;
    if (main && OPENS_TURN.has(event)) { turnOpen = true; unused = false; }
    try {
      const reply = await next(seat, ev, ctx);
      // A prompt the seat refuses starts no turn.
      if (main && event === "UserPromptSubmit" && reply.decision === "block") ({ turnOpen, unused } = before);
      return reply;
    } finally {
      if (main && ENDS_TURN.has(event)) turnOpen = false;
      if (main && event === "Stop") background = backgroundOf(ev);
      if (main && event === "StopFailure") background = "unknown";
    }
  };
  const busy = () => turnOpen ? "Claude turn is active" : undefined;
  const held = () => background === "schedule" && schedulesReturn(claudeVersion?.()) ? "none" : background;
  const checked = () => {
    const session = current && { ...current, unused };
    return session && assertInReach ? () => { assertInReach(session); return session; } : session;
  };
  return {
    handle,
    session: () => current?.id,
    confirmedSession: () => seen === current?.id ? seen : undefined,
    quiesce: () => quiesceClaudeSession(agent, checked(), busy(), held()),
    sleepCheck: () => checkClaudeSleep(agent, checked(), busy(), held()),
    // Work an earlier turn reported goes on. What the interrupted turn started is not known.
    interrupted: () => { turnOpen = false; if (background === "none") background = "unknown"; },
    exportState: () => ({ session: current ? { ...current } : undefined, turnOpen, background, seen, unused }),
  };
}

/** Whether a reopened conversation has its repeating schedules again, also those made for one session only. Measured on
 *  2.1.330 and 2.1.358, with a compaction in between. Before 2.1.295 a compaction could lose them. */
function schedulesReturn(version: string | undefined): boolean {
  return version !== undefined && claudeReleaseRefusal(version) === undefined;
}

/** What a `Stop` hook reports. `schedule` when every wake-up repeats: one that fires once is lost when its time passes
 *  during the sleep. */
function backgroundOf({ background_tasks: tasks, session_crons: crons }: HookEvent): ClaudeBackground {
  if (!Array.isArray(tasks) || !Array.isArray(crons)) return "unknown";
  if (tasks.length > 0) return tasks.some((task: { type?: unknown } | null) => task?.type === "shell") ? "command" : "task";
  if (crons.length === 0) return "none";
  return crons.every((cron: { recurring?: unknown } | null) => cron?.recurring === true) ? "schedule" : "wake-up";
}

/** What this turn end means for the run turns it was shown: `kept` when a `Stop` reports work after which Claude begins
 *  another turn by itself. */
export const claudeTurnEnd = (ev: HookEvent): "kept" | undefined =>
  ev.hook_event_name === "Stop" && ["command", "task", "wake-up"].includes(backgroundOf(ev)) ? "kept" : undefined;

const BACKGROUND_WORK: Partial<Record<ClaudeBackground, string>> = {
  command: "a background command is running",
  task: "a background task is running",
  "wake-up": "a wake-up is scheduled",
  schedule: "a repeating wake-up is scheduled",
};

/** `unused`: the conversation has had no turn, so Claude has not written its transcript. */
export type ClaudeHeldSession = { id: string; transcript?: string; unused?: boolean };
type HeldSession = ClaudeHeldSession | (() => ClaudeHeldSession) | undefined;

/** Both Claude seat modes use the same inbox gate and session checkpoint reply. */
export function quiesceClaudeSession(agent: MeshAgent, session: HeldSession, busy?: string, background?: ClaudeBackground): QuiesceReply {
  const answer = sleepAnswer(agent, session, busy, background);
  if (answer.ok && !agent.quiesced) agent.quiesce();
  return answer;
}

/** What {@link quiesceClaudeSession} would answer now. It leaves the inbox gate as it is. */
export function checkClaudeSleep(agent: MeshAgent, session: HeldSession, busy?: string, background?: ClaudeBackground): SleepCheckReply {
  const answer = sleepAnswer(agent, session, busy, background);
  return answer.ok ? { ...answer, background: background === "none" ? "none" : "unknown" } : answer;
}

function sleepAnswer(agent: MeshAgent, session: HeldSession, busy?: string, background?: ClaudeBackground): QuiesceReply {
  if ((agent as Resuming)[RESUMING]) return { ok: false, reason: "Claude is resuming its conversation" };
  if (!session) return { ok: false, reason: "Claude session is not ready" };
  if (!agent.quiesced) {
    const refused = refusal(agent, busy) ?? (background && BACKGROUND_WORK[background]);
    if (refused) return { ok: false, reason: refused };
  }
  let held: ClaudeHeldSession;
  try {
    held = typeof session === "function" ? session() : session;
    const file = held.transcript === undefined ? undefined : lstatSync(held.transcript, { throwIfNoEntry: false });
    if (!file?.isFile() || file.size === 0) held = { id: held.id, unused: held.unused };
  } catch (error) { return { ok: false, reason: error instanceof ClaudeSessionOutOfReach ? error.message : FILE_UNAVAILABLE }; }
  return { ok: true, sessionId: held.id, ...(held.transcript !== undefined ? { sessionFile: held.transcript } : held.unused ? { unused: true } : {}) };
}

/** The main session an event names, when its transcript path is that session's own file. */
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
