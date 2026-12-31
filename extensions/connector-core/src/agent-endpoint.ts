/**
 * The agent's own `agent` endpoint (SPEC 13.22), served once on the principal route (SPEC 13.21). A
 * process serves an endpoint once for its lifecycle, and the served table is exactly the cluster's
 * commands, so this module is the one owner of that serve.
 */
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { AGENT_CONTRACTS, type CotalEndpoint, type FirstCommand, type McpConsent, type SetModelOutput } from "@cotal-ai/core";
import { createCommandLane, FIRST_COMMAND_READY_MS, servedCommands, type CommandDispatcher, type CommandQueue } from "./agent-commands.js";
import { createModelLane } from "./agent-model.js";
import { createNameLane } from "./agent-name.js";
import { PROMPT_DESK_MIN_MAX_PAYLOAD, createPromptDesk, type PromptAnswerers, type PromptDesk } from "./prompt-desk.js";
import { steerHandler, steerLaneFor } from "./agent-steer.js";
import type { SteerAttachment } from "./steer-lane.js";
import { sessionSteerHandler, sessionSteerLaneFor } from "./agent-session-steer.js";
import type { SessionSteerAttachment } from "./session-steer-lane.js";
import { optionHandlers, optionLaneFor } from "./agent-options.js";
import { mcpHandlers, mcpLaneFor, nativeHandlers, nativeLaneFor } from "./agent-native.js";
import { mcpOffNow } from "./mcp-consent.js";
import { createSentStore, type SentReports } from "./sent-store.js";

export interface AgentEndpoint {
  /** The prompt desk, where an adapter opens its harness's dialogs. */
  readonly prompts: PromptDesk;
  /** The commands waiting for an idle turn, which the connector runs one per turn. */
  readonly commands: CommandQueue;
  /** Where a connector reports, late, the run an owner's turn shows in and a command's answer, for
   *  the read-back store `sent` lists. A report for an id the store has evicted is dropped. */
  readonly sent: SentReports;
  /** Whether the settings lane has admitted a write that has not definitively settled. */
  hasPendingOptionWrite(): boolean;
  /** Fence new settings admissions while the worker prepares a live handoff. */
  pauseOptionAdmissions(): void;
  /** Remove a handoff fence after a cancelled drain. */
  resumeOptionAdmissions(): void;
  /** Close every prompt and reply to every caller still waiting, refuse every queued command and
   *  every later `set-name`, `set-label` and `set-model`, then stop serving and wait for the handlers
   *  in flight.
   *  Does not wait for a `deliver` call that has not ended. */
  close(): Promise<void>;
}

/**
 * Whether the `agentEndpoint` card is held back for a dispatcher that is still awaiting its harness. It
 * is held until the dispatcher stops awaiting or {@link FIRST_COMMAND_READY_MS} passes from the first time it
 * was asked, and then `show` runs once more with the flags as they are. One timer, cleared as soon as the
 * hold ends and by `stop`.
 */
function cardHold(dispatcher: CommandDispatcher | undefined, show: () => void): { held(): boolean; stop(): void } {
  let timer: NodeJS.Timeout | undefined;
  let gaveUp = false;
  const stop = (): void => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    held(): boolean {
      if (gaveUp || dispatcher?.awaiting?.() !== true) {
        stop();
        return false;
      }
      if (!timer) {
        timer = setTimeout(() => {
          gaveUp = true;
          timer = undefined;
          show();
        }, FIRST_COMMAND_READY_MS);
        timer.unref?.();
      }
      return true;
    },
    stop,
  };
}

/** The steer attachment the serve's handler reads, bound once the serve is accepted. Before that it
 *  serves nothing. */
function lateSteer(current: () => SteerAttachment | undefined): SteerAttachment {
  return {
    served: () => current()?.served() ?? false,
    reach: () => current()?.reach(),
    as: () => current()?.as(),
    steer: (req, budget, signal) => current()!.steer(req, budget, signal),
    detach: () => current()?.detach(),
  };
}

// Each getter compiles and caches one command's validators. Share the cold pass so concurrent
// opens leave room for I/O between commands and none can register a partial table.
let contractsReady: Promise<void> | undefined;
async function prepareContracts(): Promise<void> {
  for (const command of Object.keys(AGENT_CONTRACTS)) {
    await yieldToLoop();
    void AGENT_CONTRACTS[command];
  }
}

/**
 * Serve this process's `agent` endpoint on `ep` and show the `prompts` and `agentEndpoint` presence
 * fields. Resolves once the broker accepted the subscription. `dispatcher` runs the agent's harness
 * commands, and `onQueued` is told each time a command waits for a turn. Without a dispatcher,
 * `commands` answers `supported: false`, `command` is refused, and `agentEndpoint` shows nothing
 * served. Each time the dispatcher's `watch` reports a change, `agentEndpoint` is derived again. While the
 * dispatcher is `awaiting` its harness, `agentEndpoint` is not shown at all, for at most
 * FIRST_COMMAND_READY_MS.
 * `first` is the command its launch handed the agent, queued before any other. `onNamed` is told
 * when an owner's `set-name` or `set-label` is about to change the name or the label. `showModel`
 * puts the model and variant an owner's `set-model` switched the harness to on the agent's card;
 * without it the card takes them as they are. `policed` names the role whose `modelPolicy` the agent launched under, and then every
 * `set-model` is refused. `authed` says the seat's connection authenticates its owner; only then does
 * the agent keep a read-back copy and serve `sent` and `sent-item` (SPEC 13.22). `promptAnswerers`
 * `"owner"` serves the prompt commands to caller authority `owner` only, for a personally connected
 * conversation; the default also serves a `grant` caller. MCP changes are served only while it is
 * authenticated and the endpoint's live connection is protected (TLS on the socket, or a loopback
 * server), read on each request. While `asleep` answers true the agent agreed to sleep: a new command,
 * turn or change is refused `unavailable`, since the next start would not have it. `watchChanges`
 * receives a check for the other side of that: whether an owner's change of the model, the name, a
 * setting, a native resource or an MCP server is unanswered or has not settled. It must not throw.
 *
 * Rejects without a lifecycle UID, when the broker refuses the subscription (a credential minted
 * before the rows existed), and when the connection's
 * `max_payload` is under {@link PROMPT_DESK_MIN_MAX_PAYLOAD}, which the largest prompt replies need.
 * Then nothing is served and presence shows neither field. The same checks run on every replaced
 * connection, and a failure there closes the endpoint and warns. Stopping `ep` ends the serve and not
 * the prompts, so call `close()` first: it ends every prompt and gives each open dialog back.
 */
export async function openAgentEndpoint(
  ep: CotalEndpoint,
  opts: { warn(msg: string): void; dispatcher?: CommandDispatcher; onQueued?(): void; onOptionPendingChanged?(pending: boolean): void; first?: FirstCommand; onNamed?(): void; showModel?(switched: SetModelOutput): Promise<void>; policed?: string; authed?: boolean; promptAnswerers?: PromptAnswerers; mcpConsent?: McpConsent; mcpLookAgain?: string; asleep?(): boolean; watchChanges?(changing: () => boolean): void },
): Promise<AgentEndpoint> {
  if (typeof opts?.warn !== "function") throw new TypeError("openAgentEndpoint needs opts.warn");
  if (opts.dispatcher?.steer && opts.dispatcher.sessionSteer) throw new TypeError("a connector serves at most one of steer and session-steer");
  await (contractsReady ??= prepareContracts());
  const max = ep.maxPayload;
  if (max < PROMPT_DESK_MIN_MAX_PAYLOAD)
    throw new Error(`the agent endpoint needs a connection whose max_payload is at least ${PROMPT_DESK_MIN_MAX_PAYLOAD} bytes, and this one is ${max}`);
  const warn = (msg: string): void => {
    try {
      opts.warn(msg);
    } catch { /* a logger that throws stops nothing */ }
  };
  const desk = createPromptDesk(ep, warn, opts.promptAnswerers);
  let showSent = (): void => {};
  // A store opened again under this runtime starts above every `seq` an earlier one used, and records
  // each step, so a reader never sees a lower counter for one runtime (SPEC 13.22).
  const authed = opts.authed === true;
  const store = createSentStore({
    authed,
    warn,
    ...(authed ? { seqStart: ep.nextSentSeqStart() } : {}),
    changed: (now) => {
      ep.noteSentSeq(now.seq);
      showSent();
    },
  });
  const lane = createCommandLane(opts.dispatcher, opts.onQueued ?? (() => {}), opts.first, store.serves ? store : undefined, opts.asleep);
  const naming = createNameLane(ep, warn, opts.onNamed, opts.asleep);
  // The settings lane is the runtime's, and `set-model` runs through it. A serve attaches only once
  // `servePrincipal` accepted it, so a second serve this endpoint refuses leaves the first serve's
  // connector in place, and detaches when the close starts.
  let showOptions = (): void => {};
  const options = optionLaneFor(ep.runtimeId, { warn });
  const stopPendingWatch = opts.onOptionPendingChanged ? options.onPendingChanged(opts.onOptionPendingChanged) : undefined;
  const model = createModelLane(opts.dispatcher, { show: opts.showModel ?? ((s) => ep.setCardModel(s.model, s.variant)), warn, policed: opts.policed, authed, exclusive: (fn) => options.runExclusive(fn), asleep: opts.asleep });
  // The steer lane is the runtime's: attach once the serve is accepted, detach when the close starts,
  // so no steer is handed over while the serve drains.
  const steerLane = steerLaneFor(ep.runtimeId, warn);
  // The native lane is the runtime's too. It serves only where the connection authenticates the
  // owner, so an open mesh answers every revision 11 command `unimplemented`.
  let onNative = (): void => {};
  const native = nativeLaneFor(ep.runtimeId, { warn });
  // MCP changes carry definitions in clear, so they are served only over a protected connection too.
  const mcp = mcpLaneFor(ep.runtimeId, native, { warn, consent: opts.mcpConsent ?? "off", denied: () => mcpOffNow(opts.mcpLookAgain) });
  let steer: SteerAttachment | undefined;
  const steerFor = lateSteer(() => steer);
  // The session-steer lane is the runtime's too, with its own keys and slot, and serves only where the
  // connection authenticates the owner.
  const sessionSteerLane = sessionSteerLaneFor(ep.runtimeId, warn);
  let sessionSteer: SessionSteerAttachment | undefined;
  const serve = ep.servePrincipal({ handlers: [
    ...desk.handlers(), ...lane.handlers, ...naming.handlers, model.handler, model.choices,
    ...store.handlers, steerHandler(steerFor), sessionSteerHandler(() => sessionSteer ?? sessionSteerLane.attach(undefined, authed)),
    ...optionHandlers(options), ...nativeHandlers(native), ...mcpHandlers(mcp),
  ] });
  // After the serve is accepted, so a refused second serve leaves the first check, and before any request.
  opts.watchChanges?.(() => model.busy || naming.busy || options.unanswered || native.changing || mcp.changing);
  steer = steerLane.attach(opts.dispatcher?.steer, store.serves ? store : undefined);
  sessionSteer = sessionSteerLane.attach(opts.dispatcher?.sessionSteer, authed);
  const detachOptions = options.attach(opts.dispatcher?.options, () => showOptions(), opts.asleep);
  const detachNative = native.attach(opts.dispatcher?.native, authed, () => onNative(), opts.asleep);
  // The live connection decides, read on each request: a reconnect can move it to another server.
  const detachMcp = mcp.attach(opts.dispatcher?.mcp, () => authed && ep.connectionProtected(), opts.asleep);
  desk.served(serve.ready);

  let closing: Promise<void> | undefined;
  const hold = cardHold(opts.dispatcher, () => showServed());
  const showServed = (): void => {
    if (closing) return;
    if (!hold.held()) {
      // The native flags and the native counter go out in one presence record (SPEC §6), so no reader
      // sees the flag without its counter or a counter beside a false flag.
      const nativeFlagsNow = native.flags();
      const sessionSteered = sessionSteer?.served() === true;
      const reach = sessionSteered ? sessionSteer?.reach() : steerFor.reach();
      const steerAs = sessionSteered ? sessionSteer?.as() : steerFor.as();
      ep.setAgentEndpointPresence({ ...servedCommands(opts.dispatcher, lane.closed() !== undefined), sent: store.serves, steer: steerFor.served(), ...(opts.dispatcher?.sessionSteer ? { sessionSteer: sessionSteered } : {}),
        ...(reach ? { steerReach: reach } : {}), ...(steerAs ? { steerAs } : {}), ...options.flags(), ...nativeFlagsNow },
        nativeFlagsNow.nativeControls ? { seq: native.seq } : null).catch((e) => warn(`presence does not show what the agent endpoint serves: ${(e as Error).message}`));
    }
    // The settings counter is shown exactly while the flag says `options` is served (SPEC §6).
    showOptions();
  };
  showOptions = (): void => {
    if (closing) return;
    const cursor = options.flags().options ? { seq: options.seq } : undefined;
    ep.setOptionsPresence(cursor).catch((e) => warn(`presence does not show the settings counter: ${(e as Error).message}`));
  };
  // A native change can also change whether the connector serves native controls now, so it
  // derives both flags again, and the counter with them.
  onNative = showServed;
  showSent = (): void => {
    if (closing || !store.serves) return;
    ep.setSentPresence(store.presence()).catch((e) => warn(`presence does not show the read-back store: ${(e as Error).message}`));
  };
  lane.onClosed(showServed);
  showServed();
  showSent();
  opts.dispatcher?.watch?.(showServed);
  opts.dispatcher?.sessionSteer?.watch?.(showServed);
  const close = (): Promise<void> => (closing ??= (() => {
    hold.stop();
    ep.off("transport", onTransport);
    steerFor.detach();
    sessionSteer?.detach();
    detachOptions();
    stopPendingWatch?.();
    detachNative();
    detachMcp();
    desk.close();
    lane.close();
    naming.close();
    model.close();
    return serve.stop();
  })());
  const onTransport = (t: { connected: boolean }): void => {
    if (!t.connected || closing) return;
    let now: number;
    try {
      now = ep.maxPayload;
    } catch {
      return; // not live after all; the next connection runs the check
    }
    if (now >= PROMPT_DESK_MIN_MAX_PAYLOAD) return;
    warn(`the agent endpoint closed: the connection's max_payload is ${now} bytes, under the ${PROMPT_DESK_MIN_MAX_PAYLOAD} its largest replies need`);
    void close();
  };
  ep.on("transport", onTransport);
  void serve.failed.then((err) => {
    if (closing) return;
    warn(`the agent endpoint closed: ${err.message}`);
    void close();
  });
  try {
    await serve.ready;
  } catch (e) {
    void close();
    throw e;
  }
  return {
    prompts: desk, commands: lane, sent: store,
    hasPendingOptionWrite: () => options.hasPendingWrite,
    pauseOptionAdmissions: () => options.pauseAdmissions(),
    resumeOptionAdmissions: () => options.resumeAdmissions(),
    close,
  };
}
