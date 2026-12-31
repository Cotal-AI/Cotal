/**
 * The opt-in launch fields on the OpenCode launch path. Every cell calls `buildLaunch` and reads the
 * config it renders into `OPENCODE_CONFIG_CONTENT`, the only place OpenCode learns its permission
 * rules.
 *
 * Without `askPermissions` a launch writes a mark the plugin finds the person's rules by, followed
 * by any launch rules (`smoke:opencode-permission-rules` grades what the plugin does with the rules).
 *
 * `askPermissions` writes T3 Code's approval-required rules instead:
 * every tool asks, except the ones T3 always allows and the agent's own `cotal_*` tools, and reading
 * an `.env` file asks. OpenCode applies the last rule that matches, so the catch-all must come first.
 *
 * `reasoningEvents` rides to the seat in its launch material, where the plugin reads it and turns on
 * the mapper's reasoning arm (`smoke:opencode-reasoning-events` grades that half).
 *
 * Run: pnpm smoke:opencode-launch-fields
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LAUNCH_MATERIAL_ENV, discardLaunchArtifacts, discardLaunchMaterial, parseAgentFileSource, readLaunchMaterial } from "@cotal-ai/core";
import { opencodeConnector } from "../src/extension.js";
import { RULES_END } from "../src/permission-rules.js";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) {
    pass++;
  } else {
    fail++;
    console.log(`  x FAIL: ${name}`, extra ?? "");
  }
};

const WS = "/tmp/cotal-opencode-launch-fields-workspace";
type Config = {
  permission?: unknown;
  permissions?: unknown;
  agent?: { cotal?: Record<string, unknown> };
  agents?: { cotal?: { permissions?: unknown } };
};
const config = (extra: Record<string, unknown>): Config => {
  const spec = opencodeConnector.buildLaunch({ space: "s", name: "seat", workspaceRoot: WS, ...extra } as never);
  try {
    return JSON.parse(spec.env!.OPENCODE_CONFIG_CONTENT!) as Config;
  } finally {
    discardLaunchArtifacts(spec.artifacts);
  }
};
const refusalFor = (extra: Record<string, unknown>): string | null => {
  try {
    config(extra);
    return null;
  } catch (e) {
    return String((e as Error).message);
  }
};

const mark = JSON.stringify({ [RULES_END]: "allow" });
check("control:a launch without askPermissions writes no rule for a tool, so none of the person's loses to it",
  JSON.stringify(config({}).permission) === mark, config({}).permission);
check("control:askPermissions false is the same", JSON.stringify(config({ askPermissions: false }).permission) === mark);
check("supports:the connector declares askPermissions, so the Manager passes it on",
  opencodeConnector.supportsAskPermissions === true, opencodeConnector.supportsAskPermissions);

{
  const rules = config({ askPermissions: true }).permission as Record<string, unknown> | string;
  const r = typeof rules === "object" ? rules : {};
  check("ask:an askPermissions launch writes permission rules, not a blanket allow", typeof rules === "object", rules);
  check("ask:the catch-all asks and comes first, so a later rule can narrow it", Object.keys(r)[0] === "*" && r["*"] === "ask", Object.keys(r));
  check("ask:shell, edit, fetch and outside-directory access have no rule of their own, so they ask",
    ["bash", "edit", "webfetch", "websearch", "codesearch", "external_directory", "doom_loop"].every((k) => r[k] === undefined), r);
  check("allow:the tools T3 always allows are allowed",
    ["question", "glob", "grep", "lsp", "todowrite", "task", "skill"].every((k) => r[k] === "allow"), r);
  check("allow:the agent's own cotal_* tools are allowed", r["cotal_*"] === "allow", r);
  const read = (r.read ?? {}) as Record<string, unknown>;
  check("read:reading is allowed, an .env file asks, and .env.example is allowed after the .env rules",
    JSON.stringify(Object.entries(read)) === JSON.stringify([["*", "allow"], ["*.env", "ask"], ["*.env.*", "ask"], ["*.env.example", "allow"]]), read);
}
{
  const dir = mkdtempSync(join(tmpdir(), "cotal-opencode-launch-fields-"));
  const skills = { dir, view: { revision: 1, store: join(dir, "store"), skills: [] } };
  try {
    const asking = config({ askPermissions: true, skills }).permission as Record<string, unknown>;
    check("ask:an asking launch opens the folder of the agent's chosen skills and still asks for every other folder outside the project",
      JSON.stringify(Object.entries(asking.external_directory ?? {})) === JSON.stringify([["*", "ask"], [join(dir, "links", "*"), "allow"]]) && Object.keys(asking)[0] === "*", asking);
    check("control:chosen skills change nothing for a launch that asks nothing", JSON.stringify(config({ skills }).permission) === mark);
    if (process.platform !== "win32") {
      const wide = config({ askPermissions: true, skills: { ...skills, dir: join(dir, "seat*") } }).permission as Record<string, unknown>;
      check("ask:a folder of links whose path would match other folders as a pattern is not opened", typeof wide === "object" && wide.external_directory === undefined, wide);
    }
    const seat = join(dir, "refused");
    check("refuse:a launch refused for its permission option writes no folder of links",
      refusalFor({ askPermissions: true, launchOptions: { permission: "allow" }, skills: { ...skills, dir: seat } })?.includes("askPermissions") === true && !existsSync(seat));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
{
  const c = config({ askPermissions: true, launchOptions: { temperature: "0.2" } });
  check("options:other launch options still reach the cotal agent beside the asking rules",
    c.agent?.cotal?.temperature === "0.2" && typeof c.permission === "object" && c.agent?.cotal?.permission === undefined, c);
}
{
  const refusal = refusalFor({ askPermissions: true, launchOptions: { permission: "allow" } });
  check("refuse:askPermissions with a `permission` launch option, which would override the rules, refuses the launch",
    refusal?.includes("askPermissions") === true && refusal.includes("permission"), refusal);
  check("control:a `permission` launch option without askPermissions still launches",
    refusalFor({ launchOptions: { permission: "allow" } }) === null);
}

// OpenCode helpers use the shared rules and their own rules.
{
  const both = (permission: unknown) => {
    const c = config({ launchOptions: { permission } });
    return { top: c.permission, cotal: c.agent?.cotal?.permission };
  };
  const marked = (rules: Record<string, unknown>) => JSON.stringify({ [RULES_END]: "allow", ...rules });
  const denied = { bash: "deny", skill: { "old-*": "deny" } };
  const some = both(denied);
  check("helpers:a launch's rules hold for helpers and add no blanket allow",
    JSON.stringify(some.top) === marked(denied), some.top);
  check("helpers:the cotal agent keeps the rules as the launch gave them",
    JSON.stringify(some.cotal) === JSON.stringify(denied), some.cotal);
  const closed = both({ read: "allow", "*": "deny", glob: "allow" });
  check("helpers:a launch that brings its own catch-all keeps it, in its own order",
    JSON.stringify(closed.top) === marked({ read: "allow", "*": "deny", glob: "allow" }), closed.top);
  const deny = both("deny").top;
  const ask = both("ask").top;
  check("helpers:one action for every tool holds for the helpers too",
    JSON.stringify(deny) === marked({ "*": "deny" }) && JSON.stringify(ask) === marked({ "*": "ask" }), [deny, ask]);
  const older = config({ launchOptions: { tools: { bash: false, write: false, glob: true }, permission: { read: "allow", glob: "ask" } } });
  check("helpers:the older `tools` form holds for them as well, and a `permission` for the same tool wins",
    JSON.stringify(older.permission) === marked({ bash: "deny", edit: "deny", read: "allow", glob: "ask" }), older.permission);
  check("control:other launch options leave the existing tool rules alone",
    JSON.stringify(config({ launchOptions: { temperature: 0.2 } }).permission) === mark);
}

type Rule = { action?: string; resource?: string; effect?: string };

function shellDenied(c: Config): boolean {
  const mapEffect = (rules: unknown): unknown => {
    if (typeof rules === "string") return rules;
    if (!rules || typeof rules !== "object") return undefined;
    return Object.entries(rules).findLast(([action]) => action === "shell" || action === "*")?.[1];
  };
  const listEffect = (rules: Rule[]): unknown => rules.findLast((rule) =>
    (rule?.action === "shell" || rule?.action === "*") && rule.resource === "*")?.effect;
  const shared = Array.isArray(c.permissions) ? listEffect(c.permissions) : mapEffect(c.permission);
  const native = c.agents?.cotal?.permissions;
  const own = Array.isArray(native) ? listEffect(native) : mapEffect(c.agent?.cotal?.permission);
  return (own ?? shared) === "deny";
}

for (const form of ["list", "map"] as const) {
  const rule = form === "list" ? 'permissions: [{action: shell, resource: "*", effect: deny}]' : "permission: {shell: deny}";
  const persona = parseAgentFileSource(`---\nname: seat\nagent: opencode\nlaunchOptions:\n  ${rule}\n---\n`, "seat.md");
  let agentConfig: Config | undefined;
  let refusal: unknown;
  try {
    agentConfig = config({ name: persona.name, launchOptions: persona.launchOptions, events: false });
  } catch (error) {
    refusal = error;
  }
  const refused = refusal instanceof Error && /\blaunchOptions\.permissions\b/.test(refusal.message)
    && /\blaunchOptions\.permission\b/.test(refusal.message);
  if (refusal !== undefined && !refused) throw refusal;
  const helperConfig = agentConfig && config({ name: "seat-helper", launchOptions: persona.launchOptions, events: false });
  const agentShellDenied = agentConfig !== undefined && shellDenied(agentConfig);
  const helperShellDenied = helperConfig !== undefined && shellDenied(helperConfig);
  console.log(`opencode-persona-shell ${form}: refused=${refused} agentShellDenied=${agentShellDenied} helperShellDenied=${helperShellDenied}`);
  check(form === "list" ? "options:list persona refuses or denies shell for both seats" : "control:map persona denies shell for both seats",
    (form === "list" && refused) || (agentShellDenied && helperShellDenied));
}

{
  const c = config({ launchOptions: { tools: { shell: false }, providerTuning: "still forwarded" } });
  check("control:OpenCode still carries the tools denial and other launch options",
    (c.agent?.cotal?.tools as { shell?: unknown } | undefined)?.shell === false && c.agent?.cotal?.providerTuning === "still forwarded", c);
}

{
  const launchOptions = { permissions: [{ action: "edit", resource: "*", effect: "deny" }], tools: { shell: false } };
  const missingRecord = refusalFor({ continueSession: "saved", launchOptions });
  check("opencode-permissions: a session ID alone does not make a launch retained", missingRecord?.includes("launchOptions.permissions") === true, missingRecord);
  const spec = opencodeConnector.buildLaunch({ space: "s", name: "seat", workspaceRoot: WS, fromRetainedRecord: true, launchOptions });
  try {
    const c = JSON.parse(spec.env!.OPENCODE_CONFIG_CONTENT!) as Config;
    check("opencode-permissions: a retained build without a session ID carries a notice and preserves its launch options",
      spec.startupNotice === "`seat` was started with `launchOptions.permissions`, which OpenCode ignores. The rule in it isn't in force. To apply it, write it as a map under `launchOptions.permission` and start a new agent from the corrected persona."
      && JSON.stringify(c.agent?.cotal?.permissions) === JSON.stringify(launchOptions.permissions)
      && c.permissions === undefined
      && JSON.stringify(c.permission) === JSON.stringify({ [RULES_END]: "allow", shell: "deny" })
      && (c.agent?.cotal?.tools as { shell?: boolean } | undefined)?.shell === false, c);
  } finally { discardLaunchArtifacts(spec.artifacts); }
}

{
  const material = (extra: Record<string, unknown>) => {
    const env = opencodeConnector.buildLaunch({ space: "s", name: "seat", workspaceRoot: WS, creds: "creds", ...extra } as never).env as Record<string, string>;
    const read = readLaunchMaterial(env[LAUNCH_MATERIAL_ENV]!);
    discardLaunchMaterial(env[LAUNCH_MATERIAL_ENV]!);
    return read;
  };
  check("supports:the connector declares reasoningEvents, so the Manager passes it on",
    opencodeConnector.supportsReasoningEvents === true, opencodeConnector.supportsReasoningEvents);
  check("reasoning:a launch with reasoningEvents carries it to the seat", material({ reasoningEvents: true }).reasoningEvents === true);
  check("control:a launch without it carries nothing", material({}).reasoningEvents === undefined);
}

{
  type Pinned = Record<string, unknown> & { model?: unknown; default_agent?: unknown; agent?: Record<string, { model?: unknown }> };
  const launch = (extra: Record<string, unknown>) => {
    const env = opencodeConnector.buildLaunch({ space: "s", name: "seat", workspaceRoot: WS, ...extra } as never).env as Record<string, string>;
    return { env, config: JSON.parse(env.OPENCODE_CONFIG_CONTENT!) as Pinned };
  };
  const pinned = launch({ model: "prov/m" });
  check("pin:a launch with a model names it on the config, on the cotal agent, on the plan agent and in COTAL_MODEL",
    pinned.config.model === "prov/m" && pinned.config.agent?.cotal?.model === "prov/m" && pinned.config.agent?.["cotal-plan"]?.model === "prov/m"
      && pinned.config.default_agent === "cotal" && pinned.env.COTAL_MODEL === "prov/m", { config: pinned.config, model: pinned.env.COTAL_MODEL });
  check("pin:the launch names no provider list, no small model and no fallback, so OpenCode alone decides what runs when the pin cannot",
    ["enabled_providers", "disabled_providers", "small_model", "provider", "providers"].every((k) => !(k in pinned.config)), Object.keys(pinned.config));
  const bare = launch({});
  check("pin:a launch with no model pins nothing, on the config or in the env",
    bare.config.model === undefined && bare.config.agent === undefined && bare.config.default_agent === undefined && bare.env.COTAL_MODEL === undefined,
    { config: bare.config, model: bare.env.COTAL_MODEL });
}

const EXPECTED = process.platform === "win32" ? 32 : 33;
check(`meta:every cell ran - ${EXPECTED} expected`, pass + fail === EXPECTED, `${pass + fail} cells reported`);
console.log(`opencode-launch-fields smoke: ${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
