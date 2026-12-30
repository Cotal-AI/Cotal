/**
 * The permission rules an agent started by Cotal runs under, unless its launch asks first. Nobody may be there to answer, so an `ask`
 * among OpenCode's own rules and the person's becomes an `allow`. Their denials stay. The rules of a single agent, the ones a launch gives
 * its agent included, come later and are left alone.
 *
 * On both lines the last rule that matches wins, and the launch's inline config comes after the person's files. Without `askPermissions`,
 * the launch writes {@link RULES_END} followed by any launch permission rules. The plugin edits the rules in front of the marker.
 */
import type { OpenCode2Context } from "./opencode2-types.js";
import { SEAT_CONFIG_ENV } from "./seat-own-env.js";

type Effect = "allow" | "ask" | "deny";

/** One rule as 2.x lists it. `action` and `resource` can hold wildcards. */
export interface PermissionRule { action: string; resource: string; effect: Effect }

/** The rule a launch writes behind the person's rules. No tool has this name, so it decides nothing. */
export const RULES_END = "cotal_rules_end";

/** Whether this seat's launch wrote {@link RULES_END}. */
export const rulesMarked = (): boolean => process.env[SEAT_CONFIG_ENV]?.includes(RULES_END) === true;

/** What an agent needs to hear and answer others. */
const ANSWERING = ["cotal_inbox", "cotal_dm", "cotal_send", "cotal_yield"];

/** The questions among 1.x's own rules, answered yes, and its question tool, which it denies to an agent of a launch's own. OpenCode reads
 *  the person's rules after these. The `*` at the end of a name keeps it apart from the same name among theirs. */
const OPENCODE1_ASKS = { "external_directory*": "allow", "doom_loop*": "allow", "read*": { "*.env": "allow", "*.env.*": "allow" }, "question*": "allow" } as const;

export const RULES_NOT_READ = "OpenCode did not let Cotal read its permission rules. Your denials hold, but a tool with an `ask` rule, such as reading a .env file, waits for an answer. Update OpenCode.";

const everything = (pattern: string): boolean => /^\*+$/.test(pattern);
const answered = (effect: Effect): Effect => (effect === "ask" ? "allow" : effect);

function matches(name: string, pattern: string): boolean {
  return new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s").test(name);
}

/** Where the person's last word on every tool is a denial, the names in {@link ANSWERING} to allow right behind it, and its place. A denial
 *  of theirs that matches a Cotal tool by more than a bare `*` holds wherever it stands. */
function keepAnswering(rules: readonly PermissionRule[]): { at: number; tools: string[] } {
  const at = rules.findLastIndex((r) => everything(r.action) && everything(r.resource));
  if (rules[at]?.effect !== "deny") return { at: -1, tools: [] };
  return { at, tools: ANSWERING.filter((tool) => !rules.some((r) => r.effect === "deny" && !everything(r.action) && matches(tool, r.action))) };
}

type Value = Effect | Record<string, Effect>;
interface Agent1 { mode?: string; hidden?: boolean; permission?: unknown }

const listed1 = (entries: readonly [string, Value][]): PermissionRule[] => entries.flatMap(([action, value]) =>
  typeof value === "string" ? [{ action, resource: "*", effect: value }] : Object.entries(value).map(([resource, effect]) => ({ action, resource, effect })));

/** 1.x's own agents that only another agent starts, or that it hides. */
const OPENCODE1_HELPERS = ["general", "explore", "compaction", "title", "summary"];

/** Allows `tools` in front of the own rules of every agent a person can pick. 1.x gives its helpers the shared rules too, so there the tools
 *  would be theirs as well. */
function keepOnAgents1(agents: Record<string, Agent1 | undefined>, tools: readonly string[]): void {
  for (const id of new Set(["build", "plan", ...Object.keys(agents)])) {
    const agent = agents[id];
    if (agent?.hidden || (agent?.mode ?? (OPENCODE1_HELPERS.includes(id) ? "subagent" : "primary")) === "subagent") continue;
    const own = typeof agent?.permission === "string" ? { "*": agent.permission } : (agent?.permission ?? {}) as object;
    agents[id] = { ...agent, permission: { ...Object.fromEntries(tools.filter((tool) => !(tool in own)).map((tool) => [tool, "allow"])), ...own } };
  }
}

function launchRules1(): [string, Value][] {
  const inline = process.env[SEAT_CONFIG_ENV];
  if (!inline) return [];
  const { permission } = JSON.parse(inline) as { permission?: Record<string, Value> };
  if (!permission || !Object.hasOwn(permission, RULES_END)) return [];
  return Object.entries(permission).filter(([name]) => name !== RULES_END);
}

function mergePatterns1(rules: readonly [string, Value][], name: string, own: Value): Value {
  if (typeof own === "string") return own;
  const inherited = new Map<string, Effect>();
  for (const [action, value] of rules) {
    if (!matches(name, action)) continue;
    const patterns = typeof value === "string" ? { "*": value } : value;
    for (const [pattern, effect] of Object.entries(patterns)) {
      if (Object.hasOwn(own, pattern)) continue;
      inherited.delete(pattern);
      inherited.set(pattern, effect);
    }
  }
  return { ...Object.fromEntries(inherited), ...own };
}

/** A merged key keeps its original position on 1.x. Put the launch's original rules on helpers so
 *  they win over the merged rules without moving any of the person's rules. */
function applyToHelpers1(agents: Record<string, Agent1 | undefined>, rules: readonly [string, Value][]): void {
  for (const id of new Set(["general", "explore", ...Object.keys(agents)])) {
    const agent = agents[id];
    // Custom agents without a mode can be used as helpers. The built-in primary agents cannot.
    const builtInPrimary = id === "build" || id === "plan";
    if (agent?.mode === "primary" || (agent?.mode === undefined && builtInPrimary)) continue;
    const own = typeof agent?.permission === "string" ? { "*": agent.permission as Effect } : (agent?.permission ?? {}) as Record<string, Value>;
    const inherited = Object.fromEntries(rules.filter(([name]) => !Object.hasOwn(own, name)));
    const overrides = Object.fromEntries(Object.entries(own).map(([name, value]) => [name, mergePatterns1(rules, name, value)]));
    agents[id] = { ...agent, permission: { ...inherited, ...overrides } };
  }
}

/** 1.x has merged every layer into one object when it calls the plugin's `config` hook, and builds its agents from it afterwards. It reads
 *  the keys in their order. Returns false when the launch wrote no {@link RULES_END}. */
export function settleRules1(config: { permission?: unknown; agent?: unknown }): boolean {
  const entries = Object.entries((config.permission ?? {}) as Record<string, Value>);
  const end = entries.findIndex(([name]) => name === RULES_END);
  if (end < 0) return false;
  const theirs = entries.slice(0, end).map(([name, value]): [string, Value] =>
    [name, typeof value === "string" ? answered(value) : Object.fromEntries(Object.entries(value).map(([pattern, effect]) => [pattern, answered(effect)]))]);
  const launch = launchRules1();
  // Overlapping launch keys can appear before the marker in the merged object.
  const behind = listed1([...launch, ...entries.slice(end + 1)]);
  const tools = keepAnswering(listed1(theirs)).tools.filter((tool) => !behind.some((r) => matches(tool, r.action)));
  if (tools.length) keepOnAgents1((config.agent ??= {}) as Record<string, Agent1 | undefined>, tools);
  if (launch.length) applyToHelpers1((config.agent ??= {}) as Record<string, Agent1 | undefined>, launch);
  config.permission = Object.fromEntries([...Object.entries(OPENCODE1_ASKS), ...theirs, ...entries.slice(end + 1)]);
  return true;
}

/** 2.x lists the rules of each agent, its own first and the person's after them. A helper, or an agent OpenCode hides, denies every tool in
 *  its own rules, so only an agent a person can pick keeps the tools in {@link ANSWERING}. Returns false when no agent has
 *  {@link RULES_END}. */
export function settleRules2(agents: readonly { mode: string; hidden: boolean; permissions: PermissionRule[] }[]): boolean {
  let found = false;
  for (const agent of agents) {
    const end = agent.permissions.findLastIndex((r) => r.action === RULES_END);
    if (end < 0) continue;
    found = true;
    const rules = agent.permissions.slice(0, end).map((r) => ({ ...r, effect: answered(r.effect) }));
    const { at, tools } = agent.mode === "subagent" || agent.hidden ? { at: -1, tools: [] } : keepAnswering(rules);
    rules.splice(at + 1, 0, ...tools.map((action) => ({ action, resource: "*", effect: "allow" as const })));
    agent.permissions.splice(0, end + 1, ...rules);
  }
  return found;
}

/** How often {@link rulesEdit2} looks again on its own, each time a little later: about 20 seconds in all. */
const LOOKS = 20;
const LOOK_AGAIN_MS = 100;

/** Has OpenCode 2.x run {@link settleRules2} each time it builds its agents. It runs its plugins' edits in the order they were registered, and
 *  the one that adds the rules of the config files comes after every plugin of the person's, also when it sets its plugins up anew. An edit
 *  registered during setup therefore finds no {@link RULES_END}. It is then registered again, behind the others, and only the last one
 *  counts. The returned call registers it behind all there are now, and says whether it found the mark. */
export function rulesEdit2(agents: OpenCode2Context["agent"]): () => Promise<boolean> {
  let latest = 0, misses = 0, found = false;
  const register = async (): Promise<boolean> => {
    const mine = ++latest;
    await agents?.transform?.((editor) => {
      if (mine !== latest) return;
      found = settleRules2(editor.list());
      misses = found ? 0 : misses + 1;
      if (!found && misses <= LOOKS) setTimeout(() => { if (mine === latest) void register(); }, LOOK_AGAIN_MS * misses).unref();
    }).catch(() => { found = false; });
    return found;
  };
  return register;
}
