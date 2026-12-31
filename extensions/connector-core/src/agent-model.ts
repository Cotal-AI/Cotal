/**
 * Models on the agent endpoint (SPEC 13.22). `model-choices` searches the live harness inventory;
 * `set-model` changes what the harness runs and records the model and variant on the agent card.
 */
import {
  AGENT_CONTRACTS, AGENT_MODEL_CHOICE_VARIANTS_MAX, AGENT_MODEL_CHOICES_MAX, AGENT_MODEL_CHOICES_REPLY_MAX_BYTES, EpEnvelopeError, processRuntime,
  type EpErrorCode, type EpPrincipalCommandDef, type EpPrincipalServeContext, type ModelChoice, type ModelChoicesInput, type ModelChoicesOutput,
  type SetModelInput, type SetModelOutput,
} from "@cotal-ai/core";
import { AGENT_ASLEEP } from "./agent-asleep.js";
import { CommandRefused, notSelf, type CommandDispatcher } from "./agent-commands.js";

export interface ModelLane {
  readonly handler: EpPrincipalCommandDef;
  readonly choices: EpPrincipalCommandDef;
  /** A switch is waiting or with the harness. One answered `unknown` is over: its caller knows that the
   *  model is not known. */
  readonly busy: boolean;
  /** Refuse later model changes and reads as `unavailable`. */
  close(): void;
}

const refused = (code: EpErrorCode, message: string) => new EpEnvelopeError(code, message, undefined, "not-executed");
const MODEL_LIST_MS = 8500;

function matchingChoices(choices: ModelChoice[], query: string): Pick<ModelChoicesOutput, "items" | "more"> {
  const needle = query.toLowerCase();
  const matches = choices.filter(({ model }) => model.toLowerCase().includes(needle));
  matches.sort((a, b) => a.model === b.model ? 0 : a.model === query ? -1 : b.model === query ? 1 : a.model < b.model ? -1 : 1);
  return {
    items: matches.slice(0, AGENT_MODEL_CHOICES_MAX).map(({ model, variants }) => ({ model, variants: [...variants].sort() })),
    more: matches.length > AGENT_MODEL_CHOICES_MAX,
  };
}

/** What the model lane needs besides the dispatcher. */
export interface ModelLaneOptions {
  /** Puts a switch on the agent's card once the harness took it. */
  show(switched: SetModelOutput): Promise<void>;
  warn(msg: string): void;
  /** The role whose `modelPolicy` the agent launched under. Such an agent refuses every switch. */
  policed?: string;
  /** The connection authenticates the owner. Open meshes do not expose the live catalog. */
  authed?: boolean;
  /** Run each switch as one operation of the settings lane, in FIFO order with `options` and
   *  `set-option` (SPEC 13.22). Without it, switches run one at a time on their own. */
  exclusive?<T>(fn: () => Promise<T>): Promise<T>;
  /** The agent agreed to sleep, so a switch now would be lost at its next start. */
  asleep?(): boolean;
}

/** Serve `set-model` through `dispatcher`. Calls run one at a time, so the harness and the card take
 *  the switches in the order they came. A card that did not take a switch is warned about, since the
 *  harness runs the model already. */
export function createModelLane(dispatcher: CommandDispatcher | undefined, o: ModelLaneOptions): ModelLane {
  let closed = false;
  let pending = 0;
  let tail: Promise<unknown> = Promise.resolve();

  /** Refuse a switch that cannot be taken when its turn comes. Once the agent agreed to sleep, it is
   *  refused on arrival too, so it does not wait and then run if the agent goes on. */
  function admit(): void {
    if (!dispatcher?.setModel) throw refused("unimplemented", "this agent's harness cannot switch the model it runs");
    if (o.policed !== undefined)
      throw refused("failed-precondition", `this agent launched under modelPolicy.${o.policed} in the Cotal configuration, which judges its model at launch only. Start a new agent on a model the policy allows.`);
    const cause = dispatcher.unsupported?.();
    if (cause !== undefined) throw refused("unimplemented", `this agent's connector cannot switch its model now: ${cause}`);
    if (closed) throw refused("unavailable", "this agent is stopping");
    if (o.asleep?.()) throw refused("unavailable", AGENT_ASLEEP);
  }

  async function switchTo({ model, variant }: SetModelInput): Promise<SetModelOutput> {
    admit();
    let runs: SetModelOutput;
    try {
      runs = await dispatcher!.setModel!(model, variant);
    } catch (e) {
      const message = String((e as Error)?.message ?? e);
      if (e instanceof CommandRefused) throw refused(e.code, `the harness refused the switch: ${message}`);
      throw new EpEnvelopeError("internal", `the harness failed, so the model it runs is not known: ${message}`, undefined, "unknown");
    }
    const switched: SetModelOutput = { model: runs.model, ...(runs.variant !== undefined ? { variant: runs.variant } : {}) };
    try {
      await o.show(switched);
    } catch (e) {
      o.warn(`set-model: presence does not show ${switched.model} yet: ${(e as Error).message}`);
    }
    return switched;
  }

  async function list(ctx: EpPrincipalServeContext): Promise<ModelChoicesOutput> {
    notSelf(ctx, "lists its own model choices");
    if (!o.authed || !dispatcher?.setModel || dispatcher.unsupported?.() !== undefined)
      throw refused("unimplemented", "this agent does not serve live model choices");
    const cause = dispatcher.modelChoicesUnsupported?.();
    if (cause !== undefined || !dispatcher.listModelChoices)
      throw refused("unimplemented", cause ?? "this agent does not serve live model choices");
    if (o.policed !== undefined) throw refused("failed-precondition", "this agent's launch policy locks its model");
    if (closed) throw refused("unavailable", "this agent is stopping");
    const { query } = ctx.request.args as unknown as ModelChoicesInput;
    const remaining = (ctx.request.deadlineMs ?? 30_000) - (performance.now() - ctx.receivedAtMonotonicMs);
    if (remaining <= 0) throw refused("unavailable", "the model choices request expired");
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(Math.ceil(Math.min(MODEL_LIST_MS, remaining)))]);
    let matches: Pick<ModelChoicesOutput, "items" | "more">;
    try {
      matches = matchingChoices(await dispatcher.listModelChoices(signal), query?.trim() ?? "");
    } catch {
      // A native model inventory can carry credentials, including in an error. Never forward it.
      throw refused("unavailable", "the harness could not list this session's model choices");
    }
    if (closed || signal.aborted) throw refused("unavailable", "the model choices read ended before it could reply");
    const runtime = { id: ctx.principal.runtimeId, startedAt: processRuntime(ctx.principal.uid).startedAt };
    const answer = { runtime, ...matches };
    if (matches.items.some(({ variants }) => variants.length > AGENT_MODEL_CHOICE_VARIANTS_MAX))
      throw refused("resource-exhausted", "a model has too many variants to list");
    if (!ctx.replyFits(answer, AGENT_MODEL_CHOICES_REPLY_MAX_BYTES)) throw refused("resource-exhausted", "the model choices reply is too large; refine the search");
    return answer;
  }

  return {
    handler: {
      command: "set-model",
      contract: AGENT_CONTRACTS["set-model"],
      handler: (ctx: EpPrincipalServeContext) => {
        notSelf(ctx, "switches its own model");
        if (o.asleep?.()) admit();
        const args = ctx.request.args as unknown as SetModelInput;
        const run = o.exclusive ? o.exclusive(() => switchTo(args)) : tail.then(() => switchTo(args));
        pending++;
        const answered = run.finally(() => { pending--; });
        tail = answered.catch(() => {});
        return answered;
      },
    },
    choices: { command: "model-choices", contract: AGENT_CONTRACTS["model-choices"], handler: list },
    get busy() { return pending > 0; },
    close() {
      closed = true;
    },
  };
}
