/**
 * The Claude Code seat's commands on its `agent` endpoint (SPEC 13.22). The plugin's command mod
 * (`hooks/commands.js`) lists, runs and interrupts inside Claude Code, and the seat's command socket
 * (`command-feed.ts`) carries each request to it. It switches the model from the next main request,
 * including during a running turn (`model-switch.ts`), and hands the owner's words to that turn
 * (`steer.ts`). The mod lists only what may run remotely. Claude's list does not say which entries
 * are skills, so every entry is a `command`.
 */
import { CommandRefused, turnImagesPrompt, type AgentTurn, type AgentUsage, type CommandDispatcher, type McpDispatcher, type MeshAgent, type NativeDispatcher, type TurnImageStore } from "@cotal-ai/connector-core";
import type { CommandEntry, ModelChoice } from "@cotal-ai/core";
import type { CommandFeed } from "./command-feed.js";
import type { ModAnswer } from "./command-frames.js";
import { switchClaudeModel, type ClaudeModelSwitch } from "./model-switch.js";
import { claudeSteer, type ClaudeSteerHost } from "./steer.js";
import { promptWithImages } from "./turn-images.js";
import { usageOutput } from "./usage-output.js";

/** How long Claude Code has to start a command or take a prompt, and the mod to stop a turn. A panel
 *  or dialog open at the seat holds a command's start until someone there closes it. `/compact` has
 *  longer: the mod answers it once Claude Code said how the compaction ended, and waits up to 240 s
 *  after the command returned for that. */
const BOUNDS = { runMs: 30_000, interruptMs: 10_000, compactMs: 300_000 };

/** How long a started command's turn has to show in presence before the next command goes. The
 *  turn's prompt hook relays from a process of its own, after the mod's answer. */
const TURN_SHOWS_MS = 1_000;

const NO_FEED =
  "this session's MCP server serves no command socket, because the host that runs it named no Claude Code process for it";

interface ClaudeCommandsOptions {
  settleSkills?: () => Promise<void> | undefined;
  /** The seat's command socket, read at each call because it opens after the agent that owns the
   *  dispatcher. Undefined when the session names no Claude Code process. */
  feed(): CommandFeed | undefined;
  /** Marks a remote interrupt. The call it returns ends the turn that interrupt stopped, which Claude
   *  Code reports with no hook. Undefined when no hooks follow the session's turns. */
  interrupting(): (() => Promise<void>) | undefined;
  warn(msg: string): void;
  /** The seat's image folder (turn-images.ts). Without one, a turn takes no images. */
  imageDir?: string;
  /** Where a turn's images are held for a session with no image folder: the prompt names the
   *  reference and the conversation reads them with `cotal_turn_images`. Without either, a turn
   *  takes no images. */
  imageStore?: TurnImageStore;
  /** What the seat's model switch reads. Without it the seat does not switch its model. */
  models?: ClaudeModelSwitch;
  /** Hands over what stops the feed's calls to `watch`, to run when the agent stops. */
  onStop?(stop: () => void): void;
  /** Whether the seat's event plane publishes this session's events, read at each admission. Claude
   *  Code's transcript records an owner's prompt as a human turn, and the plane publishes it as a user
   *  message, so a turn admitted while this is true is marked `published` (SPEC 13.22). */
  publishes?(): boolean;
  /** The event plane's view the steer lane reads (`steer.ts`). Without it the seat serves no steer. */
  steer?: Omit<ClaudeSteerHost, "feed">;
  /** The event plane's open run, given only on a seat whose plane is armed: the prompt it began with
   *  names the turn `turn-now` stops. Without it the seat serves no `turn-now`. */
  openTurn?: ClaudeSteerHost["openTurn"];
  /** The seat's native reads (`interactive-native.ts`). Without it the seat serves no native controls. */
  native?: NativeDispatcher;
  /** The seat's MCP changes (`mcp-change.ts`). */
  mcp?: McpDispatcher;
  bounds?: typeof BOUNDS;
}

function within(answer: Promise<ModAnswer>, ms: number, late: string): Promise<ModAnswer> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(late)), ms); });
  return Promise.race([answer, timeout]).finally(() => clearTimeout(timer));
}

/** The feed answers a request with its own op or with `error`. */
function expect<Op extends ModAnswer["op"]>(answer: ModAnswer, op: Op): Extract<ModAnswer, { op: Op }> {
  if (answer.op === "error") throw new Error(`the command mod failed: ${answer.reason}`);
  if (answer.op !== op) throw new Error(`the command mod answered a ${op} request with ${answer.op}`);
  return answer as Extract<ModAnswer, { op: Op }>;
}

export function claudeCommands(o: ClaudeCommandsOptions): CommandDispatcher {
  const bounds = o.bounds ?? BOUNDS;
  let choices: Promise<ModelChoice[]> | undefined;
  const unsupported = (): string | undefined => {
    const feed = o.feed();
    return feed ? feed.unsupported() : NO_FEED;
  };
  /** The feed, or a refusal naming why no mod serves it. Nothing was sent. */
  const served = (): CommandFeed => {
    const cause = unsupported();
    if (cause !== undefined) throw new CommandRefused("failed-precondition", `the command mod does not serve this session now: ${cause}`);
    return o.feed()!;
  };
  /** The status line's figures. A field Claude has not reported yet is absent. */
  const readUsage = async (): Promise<AgentUsage> => {
    const late = `the command mod did not report usage within ${bounds.interruptMs / 1000} s`;
    const { window, tokens, usd } = expect(await within(served().request({ op: "usage" }), bounds.interruptMs, late), "usage");
    return {
      ...(tokens !== undefined ? { context: { used: tokens, size: window } } : {}),
      ...(usd !== undefined ? { cost: { amount: usd, currency: "USD" } } : {}),
    };
  };
  return {
    targets: new Set(["command"]),
    get publishesTurns(): boolean {
      return o.publishes?.() === true;
    },
    unsupported,
    commandIssue: () => o.feed()?.versionMismatch ? "claude-mod-version-mismatch" : undefined,
    awaiting: () => o.feed()?.awaiting() ?? false,
    watch(changed) {
      const stop = o.feed()?.watch(changed);
      if (stop) o.onStop?.(stop);
    },
    async list(): Promise<CommandEntry[]> {
      const { commands } = expect(await served().request({ op: "list" }), "list");
      return commands.map((c) => ({ name: c.name, target: "command", description: c.description, inputHint: c.argumentHint }));
    },
    async dispatch({ name, args }) {
      const compact = name === "compact";
      const late = compact
        ? `Claude Code did not say how /compact ended within ${bounds.compactMs / 1000} s. A panel or dialog open at the seat holds a command until someone there closes it, and a long compaction may still run`
        : `Claude Code did not start /${name} within ${bounds.runMs / 1000} s. A panel or dialog open at the seat holds it until someone there closes it, so it may still run`;
      const answer = expect(await within(served().request({ op: "run", command: name, args }), compact ? bounds.compactMs : bounds.runMs, late), "run");
      if (answer.outcome === "started") {
        if (answer.output !== undefined) return { output: answer.output };
        // Claude Code draws /context as a panel and hands a mod no text for it. The command ran, so a
        // failed read of its totals leaves the output empty and does not fail the command.
        if (name !== "context" || args) return undefined;
        try { return { output: usageOutput(await readUsage()) }; }
        catch (e) { o.warn(`/context ran, and its totals could not be read: ${(e as Error).message}`); return undefined; }
      }
      throw new CommandRefused(answer.outcome === "not-found" ? "not-found" : "failed-precondition", answer.reason);
    },
    ...(o.imageDir !== undefined || o.imageStore ? { images: true } : {}),
    ...(o.imageStore ? { turnImages: o.imageStore } : {}),
    ...(o.native ? { native: o.native } : {}),
    ...(o.mcp ? { mcp: o.mcp } : {}),
    ...(o.settleSkills ? { prepare: o.settleSkills } : {}),
    async turn({ text, images }: AgentTurn) {
      const feed = served();
      const late = `Claude Code did not take the prompt within ${bounds.runMs / 1000} s. A panel or dialog open at the seat holds it until someone there closes it, so it may still run`;
      // The folder is the seat's; a session with none holds the images for its own Cotal tool, and
      // a refusal there leaves nothing held and sends nothing.
      const held = images.length && o.imageDir === undefined ? o.imageStore!.hold(images) : undefined;
      const prompt = !images.length ? text
        : held !== undefined ? turnImagesPrompt(text, images.length, held)
          : promptWithImages(o.imageDir!, text, images);
      try {
        const answer = expect(await within(feed.request({ op: "prompt", text: prompt }), bounds.runMs, late), "prompt");
        if (answer.outcome === "refused") throw new CommandRefused("failed-precondition", answer.reason);
      } catch (e) {
        if (held !== undefined) o.imageStore!.release(held);
        throw e;
      }
    },
    usage: readUsage,
    ...(o.models ? {
      setModel: async (model: string | undefined, variant: string | undefined) => {
        const request = { model: model ?? null, variant: variant ?? null };
        const report = (answer: unknown) => o.warn(`${new Date().toISOString()} model switch ${JSON.stringify({ request, answer })}`);
        try {
          const taken = await switchClaudeModel(o.models!, model, variant, async (ask) => {
            const late = `the command mod did not take the switch within ${bounds.interruptMs / 1000} s`;
            return expect(await within(served().request(ask), bounds.interruptMs, late), "model");
          });
          report({ outcome: "taken", ...taken });
          return taken;
        } catch (error) {
          report(error instanceof CommandRefused ? { outcome: "refused", code: error.code } : { outcome: "unknown" });
          throw error;
        }
      },
      // The models and efforts `claude` lists for the seat's login: what /model and /effort offer, and
      // the list a switch is checked against.
      listModelChoices: async (signal: AbortSignal): Promise<ModelChoice[]> => {
        // Reading the list starts a headless `claude`, so the seat keeps the first list it read.
        const reading: Promise<ModelChoice[]> = choices ?? o.models!.catalog().then((catalog) => {
          if (catalog.unavailable !== undefined) throw new Error(catalog.unavailable);
          return catalog.models.map((m) => ({ model: m.id, variants: (m.variants ?? []).map((v) => v.name) }));
        });
        choices = reading;
        const listed = await reading.catch((e: unknown): never => { choices = undefined; throw e; });
        signal.throwIfAborted();
        return listed;
      },
    } : {}),
    ...(o.steer ? { steer: claudeSteer({ ...o.steer, feed: o.feed }) } : {}),
    ...(o.openTurn ? { running: () => o.openTurn!()?.promptId } : {}),
    async interrupt(handle?: unknown) {
      const feed = served();
      const stopped = o.interrupting();
      const late = `the command mod did not answer within ${bounds.interruptMs / 1000} s`;
      const ask = typeof handle === "string" ? { op: "interrupt" as const, prompt: handle } : { op: "interrupt" as const };
      const answer = expect(await within(feed.request(ask), bounds.interruptMs, late), "interrupt");
      if (answer.reason) o.warn(`a remote interrupt stopped the turn, and ${answer.reason}`);
      if (answer.outcome === "interrupted") await stopped?.();
      return answer.outcome;
    },
  };
}

type Seat = Pick<MeshAgent, "status" | "queuedCommands" | "dispatchNextCommand" | "on">;

/** Starts the agent's queued commands one at a time while the seat runs no turn. Claude Code holds
 *  a command it gets mid-turn until the turn ends, which would count that turn against the
 *  command's start bound. Call `idle` at each turn end. */
export function commandTurns(seat: Seat): { idle(): void } {
  let taking = false;
  const pump = (): void => {
    if (taking || seat.queuedCommands === 0 || seat.status === "working" || seat.status === "waiting") return;
    taking = true;
    void seat.dispatchNextCommand().then((outcome) => {
      setTimeout(() => {
        taking = false;
        pump();
      }, outcome === "dispatched" ? TURN_SHOWS_MS : 0).unref?.();
    });
  };
  seat.on("command", pump);
  return { idle: pump };
}
