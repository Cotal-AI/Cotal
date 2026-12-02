/**
 * The OpenCode connector's cooperative sleep gate: the shared `quiesce`/`unquiesce`
 * control-op bodies both plugin lines use (`plugin.ts` for 1.x, `plugin2.ts` for 2.x), so the two
 * cannot drift on what a refusal means, the way connector-core's control ops and the Pi driver
 * established the shape.
 *
 * THE REFUSAL ORDER, and why each step sits where it does:
 *  1. A seat that has begun its teardown REFUSES FIRST, before the already-quiesced fast path, so
 *     a late frame can never rewrite a `quit` session-state marker back to `running`.
 *  2. An already-quiesced seat answers read-only (`{ok:true,sessionId}`), with no second write of
 *     the state file — the gate is already held, the id already proven.
 *  3. A held workflow turn or an in-flight turn pull refuses: a trapped turn under a gated seat has
 *     no yield path until `unquiesce`, which a refusal never triggers.
 *  4. The seat-local in-flight checks (turn, batch, submission, command, ask, boot prompt) refuse
 *     and leave the seat live and answering — one callback per plugin line, because what "a turn is
 *     in flight" means is that line's own state.
 *  5. The session state is PERSISTED BEFORE the gate rises, so a failed write answers `{ok:false}`
 *     with the gate down (connector-core's `resolveQuiesceReply` also unlatches a half-raised gate
 *     on any throw).
 */
import { startControlServer, type MeshAgent, type QuiesceReply, type UnquiesceReply } from "@cotal-ai/connector-core";
import type { ControlEndpoint } from "@cotal-ai/core";
import { persistSessionState } from "./session-continuation.js";

/** What a plugin line reports about its own in-flight work: its OpenCode session id (undefined
 *  when the session is not ready yet — itself a refusal), and a sentence for why a turn, batch,
 *  submission, command, ask or boot prompt is still in flight (undefined when idle). */
export interface QuiesceSeatState {
  sessionId(): string | undefined;
  inFlight(): string | undefined;
}

/** The in-flight refusal sentence for a line whose "busy" is one boolean per source (the 1.x
 *  shape): turn-or-batch, a connector-submitted prompt, queued owner commands, an open permission
 *  ask, and the not-yet-submitted boot prompt. First true reason wins; undefined when all idle. */
export function reasonWhenInFlight(
  agent: MeshAgent,
  sources: { turnOrBatch: boolean; submitting: boolean; bootPending: boolean },
): string | undefined {
  return sources.turnOrBatch ? "an opencode turn is still in flight"
    : sources.submitting ? "a connector-submitted prompt is still in flight"
    : agent.queuedCommands > 0 ? "an owner command is in flight"
    : (agent.prompts?.waiting ?? 0) > 0 ? "a permission ask is still open"
    : sources.bootPending ? "the launch prompt has not been submitted yet"
    : undefined;
}

/** The `onQuiesce` body both plugin lines share. See the module note for the ordering. */
export function quiesceSeat(
  agent: MeshAgent,
  stopping: boolean,
  seat: QuiesceSeatState,
  statePath: string | undefined,
): QuiesceReply {
  if (stopping) return { ok: false, reason: "this opencode seat is shutting down" };
  if (agent.quiesced) return { ok: true, sessionId: seat.sessionId()! };
  const turnRefusal = agent.quiesceTurnRefusalReason();
  if (turnRefusal) return { ok: false, reason: turnRefusal };
  const id = seat.sessionId();
  if (!id) return { ok: false, reason: "opencode session is not ready" };
  const inFlight = seat.inFlight();
  if (inFlight) return { ok: false, reason: inFlight };
  persistSessionState(statePath, id, "running");
  agent.quiesce();
  return { ok: true, sessionId: id };
}

/** The `onUnquiesce` body both plugin lines share: lift the gate, then dispatch whatever waited
 *  through the line's own wake path — the same dispatch a turn end does, so a wake after unquiesce
 *  is not lost to a seat that believes nothing is pending. */
export async function unquiesceSeat(agent: MeshAgent, dispatch: () => void): Promise<UnquiesceReply> {
  await agent.unquiesce();
  dispatch();
  return { ok: true };
}

/** The final `status:"quit"` write at teardown, both plugin lines share: after the departure
 *  attempts, best-effort (logged, never thrown — the teardown still exits), because the next
 *  launch's GET-and-adopt checks the recorded id against the live store rather than trusting the
 *  file. */
export function persistQuitState(
  statePath: string | undefined,
  sessionId: string | undefined,
  log: (line: string) => void,
): void {
  if (!sessionId) return;
  try {
    persistSessionState(statePath, sessionId, "quit");
  } catch (e) {
    log(`session-state quit write failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The whole authenticated control server a sleep-gated line serves: `session`, `quiesce`,
 *  `unquiesce` and a cooperative `shutdown` that runs the line's own teardown. The hook-frame
 *  handle stays a refusal — both lines serve hooks in-process, so the control plane is lifecycle
 *  only. Returned for the teardown to close. */
export function startSleepControl(
  agent: MeshAgent,
  control: ControlEndpoint,
  opts: {
    statePath: string | undefined;
    stopping(): boolean;
    shutdown(): void;
    seat: QuiesceSeatState;
    wake(): void;
  },
): ReturnType<typeof startControlServer> {
  const handle = async (): Promise<Record<string, unknown>> => ({
    ok: false,
    error: "opencode runs cotal hooks in-process; only the control operations are supported",
  });
  return startControlServer(agent, control, handle, {
    fatalBind: true,
    onShutdown: opts.shutdown,
    onSession: () => opts.seat.sessionId(),
    onQuiesce: () => quiesceSeat(agent, opts.stopping(), opts.seat, opts.statePath),
    onUnquiesce: () => unquiesceSeat(agent, opts.wake),
  });
}
