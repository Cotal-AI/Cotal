import { AGENT_CONTRACTS, AGENT_MODEL_CHOICE_VARIANTS_MAX, type CommandEntry, type FixedOptions, type ModelChoice, type SetModelOutput } from "@cotal-ai/core";
import { CommandRefused, OptionRefused, type AgentUsage, type OptionDispatcher, type OptionValue } from "@cotal-ai/connector-core";
import { CLAUDE_EFFORT_LEVELS } from "./models.js";
import { FULL_ACCESS_MODE, PERMISSION_MODE_ID, STRUCTURED_PERMISSION_MODES, readMode, type ClaudePermissionMode } from "./structured-launch.js";
import { ClaudeControlRefused, record } from "./structured-transport.js";
import type { AskClaude } from "./claude-initialize.js";

// Only the named operations the structured dispatcher implements, never arbitrary slash input.
const NATIVE_COMMANDS = new Set(["compact", "context", "cost", "reload-plugins", "usage"]);
const MODE_NAMES: Readonly<Record<ClaudePermissionMode, string>> = { default: "Default", acceptEdits: "Accept edits", auto: "Auto", plan: "Plan", [FULL_ACCESS_MODE]: "Full access" };

export function structuredCommands(value: unknown): CommandEntry[] {
  if (!Array.isArray(value)) return [];
  const entries: CommandEntry[] = [];
  for (const valueRow of value) {
    const row = record(valueRow);
    if (typeof row?.name !== "string" || !NATIVE_COMMANDS.has(row.name)) continue;
    entries.push({ target: "command", name: row.name,
      ...(typeof row.description === "string" && row.description ? { description: row.description.slice(0, 240) } : {}),
    });
  }
  return entries;
}

const LOCKED = "The launcher fixed this seat's permission mode.";

export class StructuredOptions implements OptionDispatcher {
  private changed?: () => void;
  /** The mode of the last read, only to tell when it moved. No answer is made from it. */
  private last?: ClaudePermissionMode;

  /** `recordMode` keeps the mode for the launch that starts this seat again. */
  constructor(private readonly ask: AskClaude, private readonly fixed: FixedOptions | undefined, private readonly recordMode: (mode: ClaudePermissionMode) => void = () => {}) {}

  watchOptions(changed: () => void): void { this.changed = changed; }

  /** Take the mode an `initialize` reply names, or undefined where there is none. */
  observe(value: unknown): ClaudePermissionMode | undefined {
    const mode = readMode(value);
    if (this.last !== mode) {
      // The first one is the launch's own, which is recorded already.
      if (this.last !== undefined && mode !== undefined) this.recordMode(mode);
      this.last = mode;
      this.changed?.();
    }
    return mode;
  }

  /** The mode Claude Code is in now, or undefined when it does not say. It answers `initialize` again at any time, also during a turn. */
  async permissionMode(): Promise<ClaudePermissionMode | undefined> {
    const reply = await this.ask({ subtype: "initialize" }).catch(() => undefined);
    return this.observe(reply?.current_permission_mode);
  }

  /** The modes to choose from while Claude Code is in `mode`. Full access is only among them while the
   *  seat is in it: a seat that left it cannot go back. */
  private choices(mode: ClaudePermissionMode): ClaudePermissionMode[] {
    const allowed = this.fixed?.[PERMISSION_MODE_ID] ?? [mode];
    return [...STRUCTURED_PERMISSION_MODES.filter((value) => allowed.includes(value)), ...(mode === FULL_ACCESS_MODE ? [mode] : [])];
  }

  /** Whether the launch leaves nothing to choose besides `mode`, the one in force. */
  private locked(mode: ClaudePermissionMode): boolean { return this.choices(mode).every((value) => value === mode); }

  async options() {
    const mode = await this.permissionMode();
    if (!mode) return { supported: false as const };
    return { supported: true as const, options: [{
      id: PERMISSION_MODE_ID, type: "select" as const, name: "Permission mode", value: mode, applies: "now" as const,
      choices: this.choices(mode).map((value) => ({ value, name: MODE_NAMES[value] })),
      ...(this.locked(mode) ? { locked: LOCKED } : {}),
    }] };
  }

  async setOption(id: string, value: OptionValue): Promise<void> {
    if (id !== PERMISSION_MODE_ID) throw new OptionRefused("Claude Code does not serve that option.", "not-found");
    const mode = readMode(value);
    if (mode === FULL_ACCESS_MODE) throw new OptionRefused("Claude Code only gets Full access when the agent starts.");
    if (!mode || !this.fixed?.[PERMISSION_MODE_ID]?.includes(mode)) {
      throw new OptionRefused("The launch does not allow that Claude Code permission mode.");
    }
    const now = await this.permissionMode();
    if (!now) throw new OptionRefused("Claude Code does not say which permission mode it is in, so it was not changed.", "unavailable");
    if (this.locked(now)) throw new OptionRefused(LOCKED);
    // Until Claude Code confirms the change, a seat that ends here comes back asking.
    this.recordMode("default");
    try { await this.ask({ subtype: "set_permission_mode", mode }); }
    catch (error) {
      if (error instanceof ClaudeControlRefused) {
        this.recordMode(now);
        throw new OptionRefused("Claude Code refused the permission mode.");
      }
      this.observe(undefined);
      throw error;
    }
    const applied = await this.permissionMode();
    if (applied !== undefined) this.recordMode(applied);
    if (applied !== mode) throw new Error("Claude Code did not confirm the permission mode it applied.");
  }
}

const validCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
export async function structuredUsage(ask: AskClaude): Promise<AgentUsage> {
  const [context, usage] = await Promise.all([ask({ subtype: "get_context_usage" }), ask({ subtype: "get_usage" })]);
  const amount = record(usage.session)?.total_cost_usd;
  return {
    ...(validCount(context.totalTokens) && validCount(context.maxTokens) && context.maxTokens > 0 ? { context: { used: context.totalTokens, size: context.maxTokens } } : {}),
    ...(typeof amount === "number" && Number.isFinite(amount) && amount >= 0 ? { cost: { amount, currency: "USD" } } : {}),
  };
}

const modelIdAllowed = (model: string): boolean => !model.startsWith("-") && (!model.includes("/") || model.startsWith("arn:"));

/** Project only selectable aliases and effort tokens from the running process's initialization. */
export function structuredModelChoices(raw: unknown): ModelChoice[] | undefined {
  if (!Array.isArray(raw) || raw.length > 256) return undefined;
  const choices = new Map<string, ModelChoice>();
  const selectable = AGENT_CONTRACTS["set-model"].input;
  for (const native of raw) {
    const row = record(native);
    const model = row?.value;
    if (typeof model !== "string" || !modelIdAllowed(model) || !selectable.validate({ model }) || choices.has(model)) return undefined;
    const levels = row?.supportedEffortLevels;
    const supportsEffort = row?.supportsEffort;
    if ((supportsEffort !== undefined && typeof supportsEffort !== "boolean") ||
      (levels !== undefined && (!Array.isArray(levels) || levels.length > AGENT_MODEL_CHOICE_VARIANTS_MAX || levels.some(level => typeof level !== "string")))) return undefined;
    const variants = supportsEffort === false || !Array.isArray(levels) ? [] :
      [...new Set<string>(levels.filter(level => CLAUDE_EFFORT_LEVELS.includes(level)))];
    choices.set(model, { model, variants });
  }
  return [...choices.values()];
}

export async function setStructuredModel(ask: AskClaude, model: string | undefined, variant: string | undefined): Promise<SetModelOutput> {
  if (model !== undefined && !modelIdAllowed(model)) throw new CommandRefused("failed-precondition", "Claude Code does not accept that model id.");
  if (variant !== undefined && !CLAUDE_EFFORT_LEVELS.includes(variant)) throw new CommandRefused("failed-precondition", "Claude Code does not accept that effort level.");
  let handed = false;
  try {
    if (model !== undefined) { await ask({ subtype: "set_model", model }); handed = true; }
    if (variant !== undefined) await ask({ subtype: "apply_flag_settings", settings: { effortLevel: variant } });
  } catch (error) {
    if (!handed && error instanceof ClaudeControlRefused) throw new CommandRefused("failed-precondition", "Claude Code refused that model or effort.");
    throw error;
  }
  const applied = record((await ask({ subtype: "get_settings" })).applied);
  if (typeof applied?.model !== "string" || !applied.model || (variant !== undefined && applied.effort !== variant)) {
    throw new Error("Claude Code did not confirm its applied model and effort.");
  }
  return { model: applied.model, ...(typeof applied.effort === "string" && applied.effort ? { variant: applied.effort } : {}) };
}
