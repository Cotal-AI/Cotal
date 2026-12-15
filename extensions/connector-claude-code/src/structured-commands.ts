import { AGENT_CONTRACTS, AGENT_MODEL_CHOICE_VARIANTS_MAX, type CommandEntry, type FixedOptions, type ModelChoice, type SetModelOutput } from "@cotal-ai/core";
import { CommandRefused, OptionRefused, type AgentUsage, type OptionDispatcher, type OptionValue } from "@cotal-ai/connector-core";
import { CLAUDE_EFFORT_LEVELS } from "./models.js";
import { PERMISSION_MODE_ID, STRUCTURED_PERMISSION_MODES, type ClaudePermissionMode } from "./structured-launch.js";
import { ClaudeControlRefused, record } from "./structured-transport.js";
import type { AskClaude } from "./claude-initialize.js";

// Only the named operations the structured dispatcher implements, never arbitrary slash input.
const NATIVE_COMMANDS = new Set(["compact", "context", "cost", "reload-plugins", "usage"]);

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

export function readMode(value: unknown): ClaudePermissionMode | undefined {
  return value === "default" || value === "plan" ? value : undefined;
}

export class StructuredOptions implements OptionDispatcher {
  private changed?: () => void;
  private known?: ClaudePermissionMode;

  constructor(private readonly ask: AskClaude, private readonly fixed: FixedOptions | undefined) {}

  get permissionMode(): ClaudePermissionMode | undefined { return this.known; }

  watchOptions(changed: () => void): void { this.changed = changed; }

  observe(value: unknown): void {
    const next = readMode(value);
    if (this.known !== next) {
      this.known = next;
      this.changed?.();
    }
  }

  async options() {
    const mode = this.known;
    if (!mode) return { supported: false as const };
    const allowed = this.fixed?.[PERMISSION_MODE_ID] ?? [mode];
    return { supported: true as const, options: [{
      id: PERMISSION_MODE_ID, type: "select" as const, name: "Permission mode", value: mode, applies: "now" as const,
      choices: STRUCTURED_PERMISSION_MODES.filter((value) => allowed.includes(value)).map((value) => ({ value, name: value === "default" ? "Default" : "Plan" })),
      ...(allowed.length <= 1 ? { locked: "The launcher fixed this seat's permission mode." } : {}),
    }] };
  }

  async setOption(id: string, value: OptionValue): Promise<void> {
    if (id !== PERMISSION_MODE_ID) throw new OptionRefused("Claude Code does not serve that option.", "not-found");
    const mode = readMode(value);
    if (!this.known || !mode || !this.fixed?.[PERMISSION_MODE_ID]?.includes(mode)) {
      throw new OptionRefused("The launch does not allow that Claude Code permission mode.");
    }
    try { await this.ask({ subtype: "set_permission_mode", mode }); }
    catch (error) {
      if (error instanceof ClaudeControlRefused) throw new OptionRefused("Claude Code refused the permission mode.");
      this.observe(undefined);
      throw error;
    }
    const observed = readMode((await this.ask({ subtype: "initialize" })).current_permission_mode);
    this.observe(observed);
    if (observed !== mode) throw new Error("Claude Code did not confirm the permission mode it applied.");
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
