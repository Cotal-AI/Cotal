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
 *     the state file. The gate is already held and the id already proven.
 *  3. A held workflow turn or an in-flight turn pull refuses. A trapped turn under a gated seat has
 *     no yield path until `unquiesce`, which a refusal never triggers.
 *  4. The seat-local in-flight checks (turn, batch, submission, command, ask, boot prompt, a session
 *     steer OpenCode has not answered, a native hook still inside its await) refuse at once, before
 *     the latch rises, and leave the seat live.
 *  5. The server is asked for background commands and subagents of this session. They end with the seat.
 *  6. The attached TUI is detached, then the native server is asked whether the session is idle.
 *     Local state alone can return success after a prompt was admitted and before the busy event.
 *  7. Every local check is read again. A refusal reattaches the TUI and leaves the gate down.
 *  8. The session state is PERSISTED BEFORE the gate rises, so a failed write answers `{ok:false}`
 *     with the gate down.
 */
import {
  askBackgroundWork, backgroundWorkRefusal, startControlServer,
  type BackgroundWork, type MeshAgent, type QuiesceReply, type SleepCheckReply, type UnquiesceReply,
} from "@cotal-ai/connector-core";
import type { ControlEndpoint } from "@cotal-ai/core";
import { persistSessionState } from "./session-continuation.js";
import { callTuiControl, type TuiControlOp } from "./tui-control.js";

/** What a plugin line reports about its own in-flight work. */
export interface QuiesceSeatState {
  /** The OpenCode session id, undefined when the session is not ready yet. */
  sessionId(): string | undefined;
  /** A sentence for a turn, batch, submission, command, ask or boot prompt still in flight. */
  inFlight(): string | undefined;
  /** True while a native prompt or command hook is inside its own await. */
  nativeHook(): boolean;
  /** The server's own view, after the TUI is gone. False means the server did not confirm idle. */
  confirmIdle(sessionId: string): Promise<boolean>;
  /** Commands and subagents that the session left running outside its turn. */
  background(sessionId: string): Promise<BackgroundWork>;
  /** Ask the launcher to take the TUI off, or put it back. Absent on a headless launch. */
  tui?: { call(op: TuiControlOp, sessionId: string): Promise<void> };
  /** Held true from the first idle check until the gate is up or the refusal is answered. */
  quiescing?: { value: boolean };
  credentialCustody?: boolean;
}

/** The in-flight refusal sentence for a line whose "busy" is one boolean per source. First true
 *  reason wins. Undefined when all idle. */
export function reasonWhenInFlight(
  agent: MeshAgent,
  sources: { turnOrBatch: boolean; submitting: boolean; bootPending: boolean; nativeHook?: boolean; sessionSteer?: boolean },
): string | undefined {
  return sources.turnOrBatch ? "an opencode turn is still in flight"
    : sources.submitting ? "a connector-submitted prompt is still in flight"
    : sources.sessionSteer ? "a session steer OpenCode has not answered is in flight"
    : agent.queuedCommands > 0 ? "an owner command is in flight"
    : (agent.prompts?.waiting ?? 0) > 0 ? "a permission ask is still open"
    : sources.bootPending ? "the launch prompt has not been submitted yet"
    : sources.nativeHook ? "a native prompt is still being admitted"
    : undefined;
}

/** Why this seat cannot sleep right now. Undefined when the local checks are clear. */
function localRefusal(agent: MeshAgent, stopping: boolean, seat: QuiesceSeatState): QuiesceReply | undefined {
  if (stopping) return { ok: false, reason: "this opencode seat is shutting down" };
  const id = seat.sessionId();
  if (agent.quiesced) return id ? { ok: true, sessionId: id } : { ok: false, reason: "opencode session is not ready" };
  const turnRefusal = agent.quiesceTurnRefusalReason();
  if (turnRefusal) return { ok: false, reason: turnRefusal };
  if (!id) return { ok: false, reason: "opencode session is not ready" };
  const inFlight = seat.inFlight();
  if (inFlight) return { ok: false, reason: inFlight };
  if (seat.nativeHook()) return { ok: false, reason: "a native prompt is still being admitted" };
  return undefined;
}

/** The `onQuiesce` body both plugin lines share. See the module note for the ordering. `stopping`
 *  is a live read: teardown can begin while the gate is between two awaits (the TUI detach, the
 *  server's idle answer), and a value captured before those awaits would let `finishQuiesce` write
 *  `status:"running"` over a quit already recorded and latch a seat that is going away. */
export function quiesceSeat(
  agent: MeshAgent,
  stopping: () => boolean,
  seat: QuiesceSeatState,
  statePath: string | undefined,
  quiescing?: { promise?: Promise<QuiesceReply> },
): QuiesceReply | Promise<QuiesceReply> {
  if (stopping()) return { ok: false, reason: "this opencode seat is shutting down" };
  if (agent.quiesced) {
    const id = seat.sessionId();
    return id ? { ok: true, sessionId: id } : { ok: false, reason: "opencode session is not ready" };
  }
  if (quiescing?.promise) return quiescing.promise;
  const running = finishQuiesce(agent, stopping, seat, statePath).finally(() => {
    if (quiescing) quiescing.promise = undefined;
  });
  if (quiescing) quiescing.promise = running;
  return running;
}

/** What {@link quiesceSeat} would answer now. The gate, the TUI and the state file stay as they are. */
async function checkSeatSleep(agent: MeshAgent, stopping: () => boolean, seat: QuiesceSeatState): Promise<SleepCheckReply> {
  const first = localRefusal(agent, stopping(), seat);
  if (first && !first.ok) return first;
  const id = seat.sessionId()!;
  const background = await askBackgroundWork(() => seat.background(id));
  const reason = backgroundWorkRefusal(background);
  if (reason) return { ok: false, reason };
  if (!await seat.confirmIdle(id).catch(() => false)) return { ok: false, reason: "OpenCode did not confirm an idle session" };
  const last = localRefusal(agent, stopping(), seat);
  if (last && !last.ok) return last;
  return { ok: true, sessionId: id, background: background === "none" ? "none" : "unknown" };
}

async function finishQuiesce(
  agent: MeshAgent,
  stopping: () => boolean,
  seat: QuiesceSeatState,
  statePath: string | undefined,
): Promise<QuiesceReply> {
  const first = localRefusal(agent, stopping(), seat);
  if (first?.ok !== true && first) return first;
  if (first?.ok) return first;
  const id = seat.sessionId()!;
  let detached = false;
  if (seat.quiescing) seat.quiescing.value = true;
  try {
    const background = backgroundWorkRefusal(await askBackgroundWork(() => seat.background(id)));
    if (background) return { ok: false, reason: background };
    if (seat.tui) {
      await seat.tui.call("detach", id);
      // Live read: teardown may have begun while the detach was awaited. A stale false would let
      // the steps below overwrite a quit already recorded and latch a seat that is going away.
      if (stopping()) return { ok: false, reason: "this opencode seat is shutting down" };
      detached = true;
    }
    const again = localRefusal(agent, stopping(), seat);
    if (again) return again;
    if (seat.sessionId() !== id) return { ok: false, reason: "the opencode session changed during quiesce" };
    if (!await seat.confirmIdle(id)) return { ok: false, reason: "OpenCode did not confirm an idle session" };
    // Live read again: the shutdown path may have opened the state file's "quit" marker while
    // the server was answering the idle probe, and the persist below must never bury it.
    if (stopping()) return { ok: false, reason: "this opencode seat is shutting down" };
    const last = localRefusal(agent, stopping(), seat);
    if (last) return last;
    if (seat.sessionId() !== id) return { ok: false, reason: "the opencode session changed during quiesce" };
    persistSessionState(statePath, id, "running", seat.credentialCustody);
    agent.quiesce();
    detached = false;
    return { ok: true, sessionId: id };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e) };
  } finally {
    if (seat.quiescing) seat.quiescing.value = false;
    if (detached && !stopping() && !agent.quiesced && seat.tui) {
      await seat.tui.call("attach", seat.sessionId() ?? id).catch((e: unknown) => {
        const reason = e instanceof Error ? e.message : String(e);
        process.stderr.write(`[cotal-connector] the OpenCode TUI did not reattach after a refused quiesce: ${reason}\n`);
      });
    }
  }
}

/** The `onUnquiesce` body both plugin lines share. A wake that races a quiesce still in flight is
 *  refused. Otherwise the gate lifts, the TUI comes back, and whatever waited is dispatched. The
 *  stopping check is a live read on both sides of every await, for the same reason as quiesce. */
export async function unquiesceSeat(agent: MeshAgent, stopping: () => boolean, seat: QuiesceSeatState, dispatch: () => void, statePath?: string): Promise<UnquiesceReply> {
  if (stopping()) return { ok: false, reason: "this opencode seat is shutting down" };
  if (seat.quiescing?.value) return { ok: false, reason: "opencode quiesce is still in progress" };
  if (seat.credentialCustody) {
    const id = seat.sessionId();
    if (id) persistSessionState(statePath, id, "running");
  }
  await agent.unquiesce();
  if (stopping()) return { ok: false, reason: "this opencode seat is shutting down" };
  const id = seat.sessionId();
  if (seat.tui && id) {
    await seat.tui.call("attach", id);
    if (stopping()) return { ok: false, reason: "this opencode seat is shutting down" };
  }
  dispatch();
  return { ok: true };
}

/** The final `status:"quit"` write at teardown. Best-effort: a failed write is logged and the
 *  stop goes on, because the next launch checks the recorded id against the live store. */
export function persistQuitState(
  statePath: string | undefined,
  sessionId: string | undefined,
  log: (line: string) => void,
  quiesced = false,
): void {
  if (!sessionId) return;
  try {
    persistSessionState(statePath, sessionId, "quit", quiesced);
  } catch (e) {
    log(`session-state quit write failed: ${e instanceof Error ? e.message : String(e)}`);
  }
}

/** The authenticated control server a sleep-gated line serves. The hook-frame handle stays a
 *  refusal because both lines serve hooks in-process. */
export function startSleepControl(
  agent: MeshAgent,
  control: ControlEndpoint,
  opts: {
    statePath: string | undefined;
    forkSource?: (request: unknown, signal: AbortSignal) => Promise<Record<string, unknown>>;
    stopping(): boolean;
    shutdown(): void;
    seat: QuiesceSeatState;
    wake(): void;
  },
): ReturnType<typeof startControlServer> {
  // Per-seat, per-server: one promise this seat's concurrent quiesce calls share, so a second
  // seat in the same process can neither see this seat's flight nor leak its reply across.
  const quiescing: { promise?: Promise<QuiesceReply> } = {};
  const handle = async (): Promise<Record<string, unknown>> => ({
    ok: false,
    error: "opencode runs cotal hooks in-process; only the control operations are supported",
  });
  return startControlServer(agent, control, handle, {
    fatalBind: true,
    onShutdown: opts.shutdown,
    onSession: () => opts.stopping() ? undefined : opts.seat.sessionId(),
    ...(opts.forkSource && { onForkSource: opts.forkSource }),
    onSleepCheck: (asked) => asked ? checkSeatSleep(agent, opts.stopping, opts.seat) : undefined,
    onQuiesce: () => quiesceSeat(agent, opts.stopping, opts.seat, opts.statePath, quiescing),
    onUnquiesce: () => unquiesceSeat(agent, opts.stopping, opts.seat, opts.wake, opts.statePath),
  });
}

/** The seat's TUI caller, when the launch published one. A missing endpoint is a headless launch. */
export function tuiCaller(endpoint: ControlEndpoint | undefined): QuiesceSeatState["tui"] {
  if (!endpoint) return undefined;
  return { call: (op, sessionId) => callTuiControl(endpoint, op, sessionId) };
}
