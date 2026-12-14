/**
 * What a seat's card says about `turn` while its harness has not yet said whether it takes one, with no broker.
 *
 * A dispatcher that says it is awaiting its harness (`awaiting()`) shows no `agentEndpoint` yet, so a
 * caller that reads the card first does not read a false that is about to change, and the rest of the
 * gate (here the settings presence) is shown as before. The endpoint, not the dispatcher, bounds the wait:
 * FIRST_COMMAND_READY_MS after it first met an awaiting dispatcher it stops honouring `awaiting()` and
 * shows the card with the flags as they are, once, with no call from the dispatcher. At a hello the card
 * is shown once, with `turn` true, and no timer is left to show another. A late hello turns a card shown
 * at the bound true. An endpoint closed before the bound shows nothing and leaves no timer to show
 * anything later. Controls: a dispatcher that is not awaiting shows its card at once and arms no timer,
 * and a turn sent while the cause stands is refused unimplemented, not-executed, naming it, whether or
 * not the dispatcher is awaiting.
 *
 * The fake dispatcher keeps answering `awaiting() === true` after the bound, as a feed with no timer of
 * its own would, so a card shown at the bound is the endpoint's doing.
 *
 * Run: pnpm smoke:turn-ready
 */
import { mock } from "node:test";
import type { EpEnvelopeError, PresenceAgentEndpoint } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { FIRST_COMMAND_READY_MS, type CommandDispatcher } from "../src/agent-commands.js";
import { openAgentEndpoint } from "../src/agent-endpoint.js";

const { check, finish } = createSuite();
const CAUSE = "the command mod is not running in this Claude Code session";

mock.timers.enable({ apis: ["setTimeout"] });

type Handler = { command: string; handler: (ctx: unknown) => unknown };

async function rig(start: { cause: string | undefined; awaiting: boolean }) {
  const seat = { ...start };
  const watchers: (() => void)[] = [];
  const shown: PresenceAgentEndpoint[] = [];
  let optionsShown = 0;
  let handlers: Handler[] = [];
  const dispatcher: CommandDispatcher & { awaiting?(): boolean } = {
    targets: new Set(["command"]),
    list: async () => [],
    dispatch: async () => {},
    turn: async () => {},
    unsupported: () => seat.cause,
    awaiting: () => seat.awaiting,
    watch: (changed) => void watchers.push(changed),
  };
  const ep = {
    maxPayload: 1 << 20,
    on() {}, off() {},
    nextPromptsSeq: () => 0,
    setPromptsPresence: async () => {},
    setSentPresence: async () => {},
    setOptionsPresence: async () => void optionsShown++,
    setNativeControlsPresence: async () => {},
    nextSentSeqStart: () => 0,
    noteSentSeq: () => {},
    setAgentEndpointPresence: async (v: PresenceAgentEndpoint) => void shown.push(v),
    runtimeId: "rt-turn-ready-1",
    servePrincipal: (spec: { handlers: Handler[] }) => {
      handlers = spec.handlers;
      return { ready: Promise.resolve(), failed: new Promise<Error>(() => {}), stop: async () => {} };
    },
  };
  const endpoint = await openAgentEndpoint(ep as never, { warn: () => {}, dispatcher });
  const turn = async (text: string): Promise<{ ok: boolean; code?: string; outcome?: string; message?: string }> => {
    const ctx = { request: { args: { text } }, principal: { owner: "u_a", actor: "coder" }, caller: { owner: "u_a", actor: "web" } };
    try {
      await handlers.find((h) => h.command === "turn")!.handler(ctx);
      return { ok: true };
    } catch (e) {
      const err = e as EpEnvelopeError;
      return { ok: false, code: err.code, outcome: err.outcome, message: err.message };
    }
  };
  /** The dispatcher reports a change, as a feed does when a hello comes: it calls each watcher. */
  const change = (next: { cause?: string | undefined; awaiting?: boolean }): void => {
    if ("cause" in next) seat.cause = next.cause;
    if (next.awaiting !== undefined) seat.awaiting = next.awaiting;
    for (const changed of watchers) changed();
  };
  return { endpoint, shown, turn, change, optionsShown: () => optionsShown };
}

const TICK = 250;

console.log("\nthe card while the harness is expected to say hello");
{
  const r = await rig({ cause: CAUSE, awaiting: true });
  check("while the dispatcher is awaiting its harness, no agentEndpoint is shown, and the settings presence still is", r.shown.length === 0 && r.optionsShown() >= 1, { shown: r.shown, options: r.optionsShown() });
  r.change({ cause: undefined, awaiting: false });
  check("at the hello the card is shown once and says turn true, with no turn false before it", r.shown.length === 1 && r.shown[0]!.turn === true, r.shown);
  mock.timers.tick(FIRST_COMMAND_READY_MS + TICK);
  check("the hello cleared the bound: past it, no second card is shown", r.shown.length === 1, r.shown);
  await r.endpoint.close();
}

console.log("\nthe bound, with no hello");
{
  const r = await rig({ cause: CAUSE, awaiting: true });
  mock.timers.tick(FIRST_COMMAND_READY_MS - TICK);
  const before = r.shown.length;
  mock.timers.tick(TICK * 2);
  check("nothing is shown up to the bound, and one card with turn false is shown after it, though the dispatcher still says awaiting", before === 0 && r.shown.length === 1 && r.shown[0]!.turn === false, { before, shown: r.shown });
  r.change({ cause: undefined, awaiting: false });
  check("a hello after the bound turns the card true", r.shown.length === 2 && r.shown.at(-1)?.turn === true, r.shown);
  await r.endpoint.close();
}

console.log("\nthe endpoint closes first");
{
  const r = await rig({ cause: CAUSE, awaiting: true });
  mock.timers.tick(FIRST_COMMAND_READY_MS / 2);
  await r.endpoint.close();
  mock.timers.tick(FIRST_COMMAND_READY_MS);
  check("an endpoint closed before the bound shows nothing, and leaves no timer to show a card later", r.shown.length === 0, r.shown);
}

console.log("\nthe controls");
{
  const refused = await rig({ cause: CAUSE, awaiting: false });
  mock.timers.tick(FIRST_COMMAND_READY_MS + TICK);
  check("a dispatcher that is not awaiting shows its card at once with turn false, and arms no timer that shows another", refused.shown.length === 1 && refused.shown[0]!.turn === false, refused.shown);
  const sent = await refused.turn("x");
  check("a turn sent while the cause stands is refused unimplemented, not-executed, naming the cause", !sent.ok && sent.code === "unimplemented" && sent.outcome === "not-executed" && sent.message?.includes(CAUSE) === true, sent);
  await refused.endpoint.close();

  const awaitingTurn = await rig({ cause: CAUSE, awaiting: true });
  const early = await awaitingTurn.turn("early");
  check("...and the same while the dispatcher is awaiting its harness: the turn is not held", !early.ok && early.code === "unimplemented" && early.outcome === "not-executed" && early.message?.includes(CAUSE) === true, early);
  await awaitingTurn.endpoint.close();

  const ready = await rig({ cause: undefined, awaiting: false });
  check("a harness that runs commands from the start shows turn true at once", ready.shown.length === 1 && ready.shown[0]!.turn === true, ready.shown);
  await ready.endpoint.close();
}

mock.timers.reset();
finish();
