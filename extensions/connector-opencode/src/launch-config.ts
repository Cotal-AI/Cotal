/**
 * The OpenCode config a launch writes into `OPENCODE_CONFIG_CONTENT`, and the env that names the
 * model, the variant, and the mode agents. Kept beside `buildLaunch` so that function stays a
 * sequence of refusals and assignments rather than the config's own assembly.
 */
import { join, resolve } from "node:path";
import { EpEnvelopeError, type LaunchOpts } from "@cotal-ai/core";
import { connectorLaunchOptions, launchSkillLinks } from "@cotal-ai/connector-core";
import { MODE_AGENTS, planAgentConfig } from "./options2.js";
import { RULES_END } from "./permission-rules.js";
import { RECONNECT_COMMAND } from "./reconnect-command.js";
import { SEAT_CONFIG_ENV } from "./seat-own-env.js";

const hasPermissionList = (options: LaunchOpts["launchOptions"]): boolean => options !== undefined && Object.hasOwn(options, "permissions");

export function validateOpenCodeLaunchOptions({ name, configPath, launchOptions }: Pick<LaunchOpts, "name" | "configPath" | "launchOptions">): void {
  if (!hasPermissionList(launchOptions)) return;
  const persona = configPath ? `Persona file ${JSON.stringify(configPath)}: ` : `Persona ${JSON.stringify(name)}: `;
  throw new EpEnvelopeError("bad-request", persona +
    "OpenCode does not support `launchOptions.permissions`. Use `launchOptions.permission` as a map, for example `permission: {shell: deny}` on OpenCode 2.x or `permission: {bash: deny}` on OpenCode 1.x.",
    undefined, "not-executed");
}

export function openCodeLaunchNotice(opts: LaunchOpts): string | undefined {
  if (opts.fromRetainedRecord !== true) {
    validateOpenCodeLaunchOptions(opts);
    return undefined;
  }
  if (!hasPermissionList(opts.launchOptions)) return undefined;
  return `\`${opts.name}\` was started with \`launchOptions.permissions\`, which OpenCode ignores. The rule in it isn't in force. To apply it, write it as a map under \`launchOptions.permission\` and start a new agent from the corrected persona.`;
}

/** The permission rules of a launch with `askPermissions`. Every tool asks except the ones always
 *  allowed and the agent's own `cotal_*` tools. The last matching rule wins, so the catch-all is first. */
export const ASKING_PERMISSION = {
  "*": "ask",
  question: "allow",
  read: { "*": "allow", "*.env": "ask", "*.env.*": "ask", "*.env.example": "allow" },
  glob: "allow",
  grep: "allow",
  lsp: "allow",
  todowrite: "allow",
  task: "allow",
  skill: "allow",
  "cotal_*": "allow",
};

const EDIT_TOOLS = new Set(["write", "edit", "patch", "multiedit"]);

/** Convert OpenCode's `tools` booleans to rules. File-changing tools share the `edit` rule. */
function toolRules(tools: unknown): Record<string, unknown> {
  if (typeof tools !== "object" || tools === null || Array.isArray(tools)) return {};
  return Object.fromEntries(Object.entries(tools).map(([tool, on]) => [EDIT_TOOLS.has(tool) ? "edit" : tool, on ? "allow" : "deny"]));
}

/** Helpers read the shared rules and their own agent's rules. The marker lets the plugin answer
 *  earlier asks without changing the launch's rules. Only an explicit launch rule overrides an
 *  earlier denial. */
export function launchPermission(opts: LaunchOpts): unknown {
  const options = new Map(connectorLaunchOptions("opencode", opts.launchOptions));
  if (opts.askPermissions) {
    if (options.has("permission"))
      throw new Error("opencode connector: askPermissions sets the permission rules, so the launch options may not set `permission` too");
    return ASKING_PERMISSION;
  }
  const own = options.get("permission");
  if (typeof own === "string") return { [RULES_END]: "allow", "*": own };
  if (own !== undefined && (typeof own !== "object" || own === null || Array.isArray(own))) return own;
  const rules = toolRules(options.get("tools"));
  // An explicit permission keeps its position relative to the other permissions, including `*`.
  for (const tool of Object.keys(own ?? {})) delete rules[tool];
  return { [RULES_END]: "allow", ...rules, ...own };
}

/** The asking rules of an agent with a folder of skill links. OpenCode asks before a tool uses a file
 *  outside the project, and the links lie outside it. That folder holds nothing else, so it is opened. A
 *  rule's path is a pattern, and one whose own `*` or `?` would match other folders is left out. */
function askingWithSkills(skills: string): object {
  return /[*?]/.test(skills) ? ASKING_PERMISSION : { ...ASKING_PERMISSION, external_directory: { "*": "ask", [join(skills, "*")]: "allow" } };
}

/** Write the inline OpenCode config and the model env onto `env`. Returns nothing. The plugin
 *  reads the config from the env, and the attached TUI inherits the same model. */
export function applyOpenCodeConfig(env: Record<string, string>, opts: LaunchOpts, pluginDir: string): void {
  const permission = launchPermission(opts);
  const skills = launchSkillLinks("opencode", opts.skills);
  const config: Record<string, unknown> = {
    $schema: "https://opencode.ai/config.json",
    permission: opts.askPermissions && skills !== undefined ? askingWithSkills(skills) : permission,
    plugin: [pluginDir],
    command: { [RECONNECT_COMMAND.name]: { description: RECONNECT_COMMAND.description, template: RECONNECT_COMMAND.template } },
  };
  if (opts.configPath) env.COTAL_AGENT_FILE = resolve(opts.configPath);
  // The chosen skills, as the 2.x line reads them: a list of folders OpenCode lists by
  // name and description and loads a body from only when the session uses one. The launcher
  // converts this to the 1.x shape when the binary it resolves is on that line
  // (`seatSkillsForLine`), because the line is not known until `opencode --version` runs. The one
  // folder is the agent's own and is named even when it is empty, so skills can be added later.
  if (skills !== undefined) config.skills = [skills];
  const { model, variant } = opts;
  const cotalAgent: Record<string, unknown> = { mode: "primary" };
  if (model) {
    config.model = model;
    env.COTAL_MODEL = model;
    cotalAgent.model = model;
  }
  if (variant) {
    env.COTAL_VARIANT = variant;
    cotalAgent.variant = variant;
  }
  let hasLaunchOptions = false;
  for (const [k, v] of connectorLaunchOptions("opencode", opts.launchOptions)) {
    cotalAgent[k] = v;
    hasLaunchOptions = true;
  }
  if (model || variant || hasLaunchOptions) {
    config.agent = { cotal: cotalAgent, [MODE_AGENTS.plan]: planAgentConfig(cotalAgent) };
    config.default_agent = "cotal";
    env.COTAL_OPENCODE_MODES = "1";
  }
  env[SEAT_CONFIG_ENV] = JSON.stringify(config);
}
