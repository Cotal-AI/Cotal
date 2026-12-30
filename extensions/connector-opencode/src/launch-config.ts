/**
 * The OpenCode config a launch writes into `OPENCODE_CONFIG_CONTENT`, and the env that names the
 * model, the variant, and the mode agents. Kept beside `buildLaunch` so that function stays a
 * sequence of refusals and assignments rather than the config's own assembly.
 */
import { join, resolve } from "node:path";
import type { LaunchOpts } from "@cotal-ai/core";
import { connectorLaunchOptions, launchSkillLinks } from "@cotal-ai/connector-core";
import { MODE_AGENTS, planAgentConfig } from "./options2.js";
import { RULES_END } from "./permission-rules.js";
import { RECONNECT_COMMAND } from "./reconnect-command.js";
import { SEAT_CONFIG_ENV } from "./seat-own-env.js";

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

/** The permission rules a launch writes. Without `askPermissions` that is only the mark the plugin edits the person's rules in front of
 *  (permission-rules.ts). An `askPermissions` launch may not also set `permission`. */
export function launchPermission(opts: LaunchOpts): unknown {
  if (!opts.askPermissions) return { [RULES_END]: "allow" };
  if (connectorLaunchOptions("opencode", opts.launchOptions).some(([k]) => k === "permission"))
    throw new Error("opencode connector: askPermissions sets the permission rules, so the launch options may not set `permission` too");
  return ASKING_PERMISSION;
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
