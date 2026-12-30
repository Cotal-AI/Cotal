/**
 * Claude seat env: the documented auth vars must reach the child; host-session markers must not.
 * No seat launch turns Claude's mods off, so the command mod runs.
 *
 * THE BLOCKER THIS GRADES. After launchEnv stopped inheriting, CLAUDE_CODE_OAUTH_TOKEN (the name
 * docs/deploy.mdx and deploy/ tell operators a container Claude authenticates with) was silently
 * absent: this connector called launchEnv with no providerKeys. A container has no Keychain, so
 * the seat boots and then cannot reach Anthropic. That is the fallback failure mode an allowlist
 * must not have: dropping a credential the docs promise.
 *
 * THE LIST IS NOT "every CLAUDE_CODE_*". CLAUDE_CODE_CHILD_SESSION / CLAUDECODE /
 * CLAUDE_CODE_ENTRYPOINT stay withheld — those are how a nested `claude` decides it must not
 * save a transcript, which is the defect #866 closed. The cells below name both sides so a
 * prefix-forward of CLAUDE_CODE_* cannot pass as a fix.
 *
 * SPECIFIER BOUNDARY. The suite imports the connector by relative source path
 * (`../src/extension.js`) and calls buildLaunch directly: no dist in the path, no build in the
 * command. Mutation-proof can therefore grade src/extension.ts without a rebuild.
 *
 * Run: pnpm smoke:claude-launch-env
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, LAUNCH_MATERIAL_ENV, readLaunchMaterial } from "@cotal-ai/core";
import { claudeConnector, CLAUDE_PROVIDER_KEYS } from "../src/extension.js";
import { ownRecordArgs } from "../src/own-records.js";
import { readRules, skillPluginArgs } from "../src/skill-plugins.js";
import { UNASKED_TOOLS } from "../src/unasked-tools.js";

// Each launch makes its private directories under the temp dir, and nothing here starts a child to
// remove them, so they go in a scratch temp dir this suite removes.
const scratch = mkdtempSync(join(tmpdir(), "claude-launch-env-"));
process.env.TMPDIR = scratch;

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ FAIL: ${name}`, extra ?? "");
  }
};

interface ProviderEnvFixture {
  providerKeys: string[];
  providerCredentialKeys: Record<string, string[]>;
  hostSessionMarkers: string[];
  scope: string;
}

const parsedFixture: unknown = JSON.parse(
  readFileSync(new URL("./fixtures/claude-provider-env.json", import.meta.url), "utf8"),
);
const EXPECTED_HOST_MARKERS = ["CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_ENTRYPOINT"] as const;
const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === "string");
const fixtureShapeValid =
  typeof parsedFixture === "object" &&
  parsedFixture !== null &&
  isStringArray((parsedFixture as Partial<ProviderEnvFixture>).providerKeys) &&
  typeof (parsedFixture as Partial<ProviderEnvFixture>).providerCredentialKeys === "object" &&
  (parsedFixture as Partial<ProviderEnvFixture>).providerCredentialKeys !== null &&
  Object.values((parsedFixture as Partial<ProviderEnvFixture>).providerCredentialKeys ?? {}).every(isStringArray) &&
  isStringArray((parsedFixture as Partial<ProviderEnvFixture>).hostSessionMarkers) &&
  typeof (parsedFixture as Partial<ProviderEnvFixture>).scope === "string" &&
  ((parsedFixture as Partial<ProviderEnvFixture>).scope?.length ?? 0) > 0;
check("the external provider fixture has the required shape", fixtureShapeValid);
if (!fixtureShapeValid) throw new Error("invalid Claude provider environment fixture");
const fixture = parsedFixture as ProviderEnvFixture;
const markerSet = new Set(fixture.hostSessionMarkers);
check(
  "the external fixture pins all three and only the excluded Claude host-session markers",
  markerSet.size === EXPECTED_HOST_MARKERS.length && EXPECTED_HOST_MARKERS.every((marker) => markerSet.has(marker)),
  fixture.hostSessionMarkers,
);
const HOST_MARKERS = fixture.hostSessionMarkers;
const UNRELATED = ["GH_TOKEN", "P3_OPERATOR_SECRET", "SOME_UNRELATED_SECRET"] as const;

const expectedKeys = new Set(fixture.providerKeys);
const actualKeys = new Set<string>(CLAUDE_PROVIDER_KEYS);
const missingKeys = fixture.providerKeys.filter((key) => !actualKeys.has(key));
const unexpectedKeys = CLAUDE_PROVIDER_KEYS.filter((key) => !expectedKeys.has(key));
check(
  "CLAUDE_PROVIDER_KEYS matches the external documented-key fixture in both directions",
  missingKeys.length === 0 && unexpectedKeys.length === 0,
  { missingKeys, unexpectedKeys },
);
check(
  "the external documented-key fixture and CLAUDE_PROVIDER_KEYS contain no duplicates",
  expectedKeys.size === fixture.providerKeys.length && actualKeys.size === CLAUDE_PROVIDER_KEYS.length,
);

for (const [flag, credentialKeys] of Object.entries(fixture.providerCredentialKeys)) {
  const missingCredentials = credentialKeys.filter((key) => !actualKeys.has(key));
  check(
    `${flag} is not allowed without its documented credential set`,
    actualKeys.has(flag) && credentialKeys.length > 0 && missingCredentials.length === 0,
    { credentialKeys, missingCredentials },
  );
}

for (const k of CLAUDE_PROVIDER_KEYS) process.env[k] = `smoke-${k}`;
for (const k of HOST_MARKERS) process.env[k] = `parent-${k}`;
for (const k of UNRELATED) process.env[k] = `parent-${k}`;

const launch = claudeConnector.buildLaunch({ space: "smoke", name: "claude-1", events: false } as never);
const env = launch.env ?? {};

check(
  "the connector declares the unique development-channels dialog title for PTY confirmation",
  launch.confirm === "WARNING: Loading development channels",
  launch.confirm,
);

check(
  "CLAUDE_CODE_OAUTH_TOKEN reached the child",
  env.CLAUDE_CODE_OAUTH_TOKEN === "smoke-CLAUDE_CODE_OAUTH_TOKEN",
  env.CLAUDE_CODE_OAUTH_TOKEN,
);
check(
  "ANTHROPIC_API_KEY reached the child",
  env.ANTHROPIC_API_KEY === "smoke-ANTHROPIC_API_KEY",
  env.ANTHROPIC_API_KEY,
);
check(
  "ANTHROPIC_AUTH_TOKEN reached the child",
  env.ANTHROPIC_AUTH_TOKEN === "smoke-ANTHROPIC_AUTH_TOKEN",
  env.ANTHROPIC_AUTH_TOKEN,
);
check(
  "CLAUDE_CODE_USE_BEDROCK reached the child",
  env.CLAUDE_CODE_USE_BEDROCK === "smoke-CLAUDE_CODE_USE_BEDROCK",
  env.CLAUDE_CODE_USE_BEDROCK,
);

for (const k of CLAUDE_PROVIDER_KEYS) {
  check(`${k} is on CLAUDE_PROVIDER_KEYS and crossed`, env[k] === `smoke-${k}`, env[k]);
}

const leakedMarkers = HOST_MARKERS.filter((k) => k in env);
check("Claude host-session markers were withheld", leakedMarkers.length === 0, leakedMarkers);

for (const k of UNRELATED) {
  check(`${k} was withheld (not a declared auth var)`, !(k in env));
}

// PATH reaches the child under either spelling. Windows env names are case-insensitive but keep
// their source casing, so a host spelling `Path` must forward as `Path` and one spelling `PATH` must
// forward as `PATH` — exactly once each, never both, since a case-duplicate chokes Windows process
// creation. Both rows run on every platform on purpose: fixturing one spelling leaves the other free
// to regress unseen, and asserting only `env.PATH` is how the `Path` failure (#1141) reached CI.
const ambientPath = process.env.PATH ?? process.env.Path ?? "";
check("the ambient PATH fixture is non-empty, so the rows below can discriminate", ambientPath.length > 0);
for (const spelling of ["PATH", "Path"] as const) {
  delete process.env.PATH;
  delete process.env.Path;
  process.env[spelling] = ambientPath;
  const row =
    claudeConnector.buildLaunch({ space: "smoke", name: `claude-path-${spelling}`, events: false } as never).env ?? {};
  const forwarded = Object.keys(row).filter((k) => k.toLowerCase() === "path");
  check(
    `a host spelling of ${spelling} is forwarded exactly once, keeping its source casing`,
    forwarded.length === 1 && forwarded[0] === spelling,
    forwarded,
  );
  check(`${spelling} reaches the child with its value unchanged`, row[spelling] === ambientPath, row[spelling]);
}
delete process.env.Path;
process.env.PATH = ambientPath;

const opted = claudeConnector.buildLaunch({
  space: "smoke",
  name: "claude-2",
  events: false,
  envAllow: ["CLAUDE_CODE_CHILD_SESSION"],
} as never).env ?? {};
check(
  "a host marker named on spawn.env is the explicit opt-in",
  opted.CLAUDE_CODE_CHILD_SESSION === "parent-CLAUDE_CODE_CHILD_SESSION",
  opted.CLAUDE_CODE_CHILD_SESSION,
);
check("an unnamed host marker stays withheld even when a sibling is opted in", !("CLAUDECODE" in opted));
check(
  "opt-in does not drop CLAUDE_CODE_OAUTH_TOKEN",
  opted.CLAUDE_CODE_OAUTH_TOKEN === "smoke-CLAUDE_CODE_OAUTH_TOKEN",
);

// The cells below are about Claude's terminal, which a managed seat on Windows has only when its launch asks for it.
// Its headless seats are structured-launch.smoke.ts's.
const windows = process.platform === "win32";
const terminal = windows ? { "seat-mode": "interactive" } : {};
// A managed launch (cwd set) must work without accepting Full access. Foreground keeps Claude's own mode.
const permissionModes = (args: string[]): string[] =>
  args.flatMap((a, i) => (a === "--permission-mode" ? [args[i + 1] ?? ""] : []));
// A managed launch needs a declared cotal server: this project's .mcp.json names one, so the cells
// below launch; a cwd without one, under a user config without one, refuses.
const managedRoot = mkdtempSync(join(tmpdir(), "cotal-launch-env-"));
const managedCwd = join(managedRoot, "project"); mkdirSync(managedCwd);
writeFileSync(join(managedCwd, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node" } } }));
const emptyProfile = join(managedRoot, "profile"); mkdirSync(emptyProfile);
const bareCwd = join(managedRoot, "bare"); mkdirSync(bareCwd);
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
process.env.CLAUDE_CONFIG_DIR = emptyProfile;
let refusal = "";
try { claudeConnector.buildLaunch({ space: "smoke", name: "claude-7", events: false, cwd: bareCwd, launchOptions: terminal } as never); } catch (e) { refusal = (e as Error).message; }
if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
check("a managed launch with no declared cotal server refuses and names the remedy", /server:cotal/.test(refusal) && /cotal setup/.test(refusal), refusal);
const managed = claudeConnector.buildLaunch({ space: "smoke", name: "claude-3", events: false, cwd: managedCwd, launchOptions: terminal } as never), defaultArgs = managed.args;
check(
  "a managed launch defaults to Auto without requesting bypass",
  JSON.stringify(permissionModes(defaultArgs)) === JSON.stringify(["auto"]) && !defaultArgs.includes("--dangerously-skip-permissions"),
  permissionModes(defaultArgs),
);
const foreground = claudeConnector.buildLaunch({ space: "smoke", name: "claude-6", events: false } as never), foregroundArgs = foreground.args;
check("a managed launch names the folder its seat starts in, and a foreground launch names none",
  managed.env?.COTAL_SEAT_CWD === managedCwd && foreground.env?.COTAL_SEAT_CWD === undefined, managed.env?.COTAL_SEAT_CWD);
check(
  "a foreground launch with no permission option keeps Claude's own mode",
  permissionModes(foregroundArgs).length === 0 && !foregroundArgs.includes("--dangerously-skip-permissions"),
  foregroundArgs.filter((a) => a.includes("permission")),
);
for (const mode of ["default", "acceptEdits", "auto", "plan", "dontAsk", "bypassPermissions"]) {
  const launch = claudeConnector.buildLaunch({
    space: "smoke", name: "claude-4", events: false, cwd: managedCwd, launchOptions: { ...terminal, "permission-mode": mode },
  } as never);
  try {
    check(`an explicit ${mode} replaces the managed default exactly once`,
      JSON.stringify(permissionModes(launch.args)) === JSON.stringify([mode]) && !launch.args.includes("--dangerously-skip-permissions"), permissionModes(launch.args));
  } finally { discardLaunchArtifacts(launch.artifacts ?? []); }
}
const skippedArgs = claudeConnector.buildLaunch({
  space: "smoke",
  name: "claude-5",
  events: false,
  cwd: managedCwd,
  launchOptions: { ...terminal, "dangerously-skip-permissions": "" },
} as never).args;
check(
  "an operator skip-permissions option keeps the launch to that one flag",
  permissionModes(skippedArgs).length === 0 && skippedArgs.includes("--dangerously-skip-permissions"),
  skippedArgs.filter((a) => a.includes("permission")),
);

// The opt-in launch fields. askPermissions launches in Claude's asking mode, managed or foreground, and
// refuses an operator permission option; reasoningEvents turns on Claude's thinking summaries. Both
// reach the launch material, and a launch without them carries neither.
{
  const launch = (extra: Record<string, unknown>) =>
    claudeConnector.buildLaunch({ space: "smoke", name: "claude-8", events: false, cwd: managedCwd, launchOptions: terminal, ...extra } as never);
  const refusalOf = (extra: Record<string, unknown>): string => {
    try {
      discardLaunchArtifacts(launch(extra).artifacts ?? []);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  const material = (spec: { env?: Record<string, string> }) => readLaunchMaterial(spec.env![LAUNCH_MATERIAL_ENV]!);
  // Claude's terminal on Windows can't send its permission requests to Cotal, so there it refuses askPermissions.
  const asks = windows ? {} : { askPermissions: true };
  const asking = launch({ ...asks, reasoningEvents: true });
  const plain = launch({});
  const foreground = claudeConnector.buildLaunch({ space: "smoke", name: "claude-9", events: false, ...asks } as never);
  const settings = (args: string[]): string[] => args.flatMap((a, i) => (a === "--settings" ? [args[i + 1] ?? ""] : []));
  if (windows) {
    const said = refusalOf({ askPermissions: true });
    check("a terminal seat on Windows refuses askPermissions and says how to be asked", /cannot send its permission requests to Cotal/.test(said) && /without seat-mode=interactive/.test(said), said);
  }
  if (!windows) check("askPermissions launches a managed seat in Claude's default mode, not bypass", JSON.stringify(permissionModes(asking.args)) === JSON.stringify(["default"]), permissionModes(asking.args));
  if (!windows) check("askPermissions launches a foreground seat in the default mode too", JSON.stringify(permissionModes(foreground.args)) === JSON.stringify(["default"]), permissionModes(foreground.args));
  if (!windows) for (const option of [{ "permission-mode": "plan" }, { "dangerously-skip-permissions": "" }]) {
    const why = refusalOf({ askPermissions: true, launchOptions: option });
    check(`askPermissions with the launch option ${Object.keys(option)[0]} refuses the launch`, /askPermissions/.test(why) && why.includes(Object.keys(option)[0]!), why);
  }
  check("reasoningEvents turns on Claude's thinking summaries", JSON.stringify(settings(asking.args)) === JSON.stringify(['{"showThinkingSummaries":true}']), settings(asking.args));
  const why = refusalOf({ reasoningEvents: true, launchOptions: { ...terminal, settings: "{}" } });
  check("reasoningEvents with a settings launch option refuses the launch", /reasoningEvents/.test(why), why);
  check(windows ? "reasoningEvents reaches the launch material" : "both fields reach the launch material", (windows || material(asking).askPermissions === true) && material(asking).reasoningEvents === true, material(asking));
  check(
    "a launch without the fields uses Auto, passes no --settings and carries neither field",
    JSON.stringify(permissionModes(plain.args)) === JSON.stringify(["auto"]) && settings(plain.args).length === 0 &&
      material(plain).askPermissions === undefined && material(plain).reasoningEvents === undefined,
    plain.args,
  );
  check(
    "the connector declares askPermissions where it serves prompts, and reasoningEvents",
    claudeConnector.supportsAskPermissions === true && claudeConnector.prompts === true && claudeConnector.supportsReasoningEvents === true,
  );
  // The command mod serves agent commands and set-model, and these turn mods off.
  const modsOff = (args: string[]) => args.includes("--bare") || args.includes("--safe-mode") || settings(args).some((v) => v.includes("disableAllHooks"));
  check("no seat launch turns Claude's mods off: no --bare, --safe-mode or disableAllHooks, and the plugin loads",
    [defaultArgs, foregroundArgs, asking.args, plain.args, foreground.args].every((args) => !modsOff(args) && args.includes("--plugin-dir")),
    [defaultArgs, asking.args].map((args) => args.filter((a) => a.startsWith("--"))));
  for (const spec of [asking, plain, foreground]) discardLaunchArtifacts(spec.artifacts ?? []);
}

// A turn's images go to a folder the launch makes for the seat: private, removed with the launch's
// artifacts, and readable by the model without a permission prompt.
if (process.platform !== "win32") {
  const spec = claudeConnector.buildLaunch({ space: "smoke", name: "claude-10", events: false, cwd: managedCwd, askPermissions: true } as never);
  const dir = spec.env!.COTAL_CLAUDE_TURN_IMAGES ?? "";
  const rules = spec.args.flatMap((a, i) => (a === "--allowedTools" ? [spec.args[i + 1] ?? ""] : []));
  check("the launch names a private image folder that is one of its artifacts",
    dir !== "" && (statSync(dir).mode & 0o777) === 0o700 && (spec.artifacts ?? []).includes(dir), { dir, artifacts: spec.artifacts });
  check("the model may read that folder without asking", rules.includes(`Read(/${dir}/**)`), rules);
  discardLaunchArtifacts(spec.artifacts ?? []);
  check("discarding the launch's artifacts removes the folder", !existsSync(dir));
}

// A managed agent in a mode that asks still answers whoever wrote to it. What reaches beyond the agent keeps asking.
{
  const rules = (args: readonly string[]) => args.flatMap((a, i) => (a === "--allowedTools" ? (args[i + 1] ?? "").split(",") : [])).filter((rule) => rule.startsWith("mcp__"));
  const base = { space: "smoke", name: "claude-11", events: false }, wanted = [...UNASKED_TOOLS].map((tool) => `mcp__cotal__${tool}`);
  const managed = claudeConnector.buildLaunch({ ...base, cwd: managedCwd, launchOptions: { "permission-mode": "default" } } as never), foreground = claudeConnector.buildLaunch(base as never);
  check("a managed agent may answer, read and listen without a question", ["cotal_dm", "cotal_send", "cotal_yield", "cotal_inbox"].every((tool) => UNASKED_TOOLS.has(tool)) && JSON.stringify(rules(managed.args)) === JSON.stringify(wanted), rules(managed.args));
  check("each rule names one tool, so none allows a tool that is added later", rules(managed.args).every((rule) => /^mcp__cotal__cotal_[a-z_]+$/.test(rule)), rules(managed.args));
  check("starting and ending agents, personas, runs, services and files ask", ["spawn", "despawn", "persona", "run", "invoke", "artifact_send", "artifact_fetch", "artifact_unshare"].every((tool) => !rules(managed.args).includes(`mcp__cotal__cotal_${tool}`)), rules(managed.args));
  check("an agent in the person's own terminal gets no such rule", rules(foreground.args).length === 0, rules(foreground.args));
  for (const spec of [managed, foreground]) discardLaunchArtifacts(spec.artifacts ?? []);
}

// Claude Code doesn't guard Cotal's own records in a project, so each launch denies its file tools there.
{
  const denied = (args: readonly string[]) => args.flatMap((a, i) => (a === "--disallowedTools" ? [args[i + 1] ?? ""] : [])).join(",");
  const wanted = ["run", "claude-sessions", "opencode-sessions", "pi-sessions", "seat-records", "seat-stores", "stopped-agents", "continuity", "host-restart-drops",
    "manifests", "team-summaries", "nats", "auth", "account-jwts", "maintenance", "space.*"].map((folder) => `${folder}/**`)
    .concat("stack-*.json", "team-*.json", "update-*.json", "maintenance-journal.json", "broker-policy.json", "*.pid", "*.conf", "*.creds");
  const rules = (path: string) => wanted.map((name) => `Edit(/${path}/.cotal/${name})`).join(",");
  const base = { space: "smoke", name: "claude-12", events: false, workspaceRoot: managedRoot };
  const managed = claudeConnector.buildLaunch({ ...base, cwd: managedCwd } as never), foreground = claudeConnector.buildLaunch(base as never), none = claudeConnector.buildLaunch({ ...base, workspaceRoot: undefined } as never);
  check("a managed launch denies edits of what Cotal alone writes", denied(managed.args) === ownRecordArgs(managedRoot)[1] && wanted.every((name) => denied(managed.args).includes(`/.cotal/${name})`)), denied(managed.args));
  check("so does a launch in the person's own terminal", denied(foreground.args) === denied(managed.args), denied(foreground.args));
  check("a person may still ask for an agent file, a saved attachment or a setting", ["agents", "attachments", "config.json", "channels.json", "telemetry.json"].every((name) => !denied(managed.args).includes(`/.cotal/${name}`)));
  check("a launch that names no workspace denies nothing", denied(none.args) === "", denied(none.args));
  for (const spec of [managed, foreground, none]) discardLaunchArtifacts(spec.artifacts ?? []);

  const said = (root: string, platform: NodeJS.Platform = "linux") => ownRecordArgs(root, platform)[1];
  // Tried with Claude Code 2.1.358: with this folder's name it refused Write, Edit, rm, sed, cp and mv on a record.
  check("a folder with spaces, a comma, a pair of parentheses and brackets is named as it is", said("/home/a (1), [x] y") === rules("/home/a (1), \\[x\\] y"), said("/home/a (1), [x] y"));
  check("a Windows folder is named by its drive letter and forward slashes", said("C:\\Users\\Alice Smith\\work", "win32") === rules("/c/Users/Alice Smith/work"), said("C:\\Users\\Alice Smith\\work", "win32"));
  check("a folder whose name could end its rule and begin another gets none", ["/home/x) Bash Edit(y", "/home/x)", "/home/a*", "/home/a\nb"].every((root) => said(root) === undefined));
}

// The rule that lets Claude Code read a chosen skill's folder names that folder and no other.
{
  const said = (folder: string, platform: NodeJS.Platform = "linux") => readRules([folder], platform);
  check("a folder is named by its absolute path, spaces included", said("/home/a b/Finance 2024")[0] === "Read(//home/a b/Finance 2024/**)", said("/home/a b/Finance 2024"));
  check("a bracket in a folder's name is a bracket and not a pattern", said("/home/x[1]")[0] === "Read(//home/x\\[1\\]/**)", said("/home/x[1]"));
  check("a folder whose name can only be written as a pattern gets no rule", ["/home/a*", "/home/a?", "/home/a\\b"].every((folder) => said(folder).length === 0));
  // Claude Code 2.1.358 ran a command without asking with the rule `Read(//…/x) Bash Read(y/**)`.
  check("a folder whose name could end its rule and begin another gets none", ["/home/x) Bash Read(y", "/home/x),Bash,Read(y", "/home/x (1)", "/home/a, b", "/home/a\nb"].every((folder) => said(folder).length === 0));
  check("a Windows folder is named by its drive letter and forward slashes", said("C:\\Users\\Alice Smith\\.cotal", "win32")[0] === "Read(//c/Users/Alice Smith/.cotal/**)", said("C:\\Users\\Alice Smith\\.cotal", "win32"));

  const open = [["", "linux"], ["/", "linux"], ["//", "linux"], ["/home/..", "linux"], ["relative/dir", "linux"], ["C:\\", "win32"], ["C:relative", "win32"], ["\\dir", "win32"], ["\\\\server\\share\\dir", "win32"], ["", "win32"]] as const;
  check("only a folder below the root or below a Windows drive gets a rule", open.every(([folder, platform]) => said(folder, platform).length === 0), open.map(([folder, platform]) => said(folder, platform)));

  const base = mkdtempSync(join(managedRoot, "skills-"));
  const [store, dir, elsewhere] = ["store", "seat", "elsewhere"].map((name) => join(base, name)) as [string, string, string];
  for (const folder of [join(store, "inside"), dir, elsewhere]) mkdirSync(folder, { recursive: true });
  symlinkSync(elsewhere, join(store, "leaves"), "junction");
  const skills = ["inside", "leaves"].map((name) => ({ package: "probe", version: "1.0.0", name, path: join(store, name) }));
  const args = skillPluginArgs({ dir, view: { store, skills } } as never).filter((arg) => arg.startsWith("Read("));
  check("a skill folder that leads out of the store gets no rule", args.length === 2 && JSON.stringify(args) === JSON.stringify(readRules([join(dir, "plugins"), realpathSync(join(store, "inside"))])), args);
  const before = readdirSync(join(dir, "plugins")), gone = [{ ...skills[0]!, package: "other", path: join(store, "gone") }];
  let refused = false;
  try { skillPluginArgs({ dir, view: { store, skills: gone } } as never); } catch { refused = true; }
  check("a launch whose skill folder is gone leaves the agent's folder of plugins as it was", refused && before.length === 1 && JSON.stringify(readdirSync(join(dir, "plugins"))) === JSON.stringify(before), { refused, before, after: readdirSync(join(dir, "plugins")) });
}

// A step after the mint that throws (here the carried transcript is gone when it is placed) leaves
// none of the launch's artifacts behind: not the control socket's directory, not the launch material.
// The stand-in `claude` only reports a version, so this runs where a shell script can.
if (process.platform !== "win32") {
  const work = mkdtempSync(join(managedRoot, "carried-"));
  const claude = join(work, "claude");
  writeFileSync(claude, "#!/bin/sh\necho '2.1.300 (Claude Code)'\n", { mode: 0o755 });
  mkdirSync(join(work, "home"), { mode: 0o700 });
  const token = process.env.CLAUDE_CODE_OAUTH_TOKEN;
  process.env.CLAUDE_CODE_OAUTH_TOKEN = "smoke-carried";
  const before = new Set(readdirSync(tmpdir()));
  let thrown = "";
  try {
    claudeConnector.buildLaunch({
      space: "smoke",
      name: "carried-gone",
      events: false,
      resolvedBinaries: { claude },
      resume: "gone-session",
      carried: { home: join(work, "home"), transcript: join(work, "missing.jsonl"), cwd: work },
    } as never);
  } catch (e) {
    thrown = (e as Error).message;
  }
  if (token === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
  else process.env.CLAUDE_CODE_OAUTH_TOKEN = token;
  const left = readdirSync(tmpdir()).filter((n) => n.startsWith("cotal-") && !before.has(n));
  check(
    "a carried launch that fails to place its transcript leaves no control directory or launch material behind",
    /ENOENT/.test(thrown) && left.length === 0,
    { thrown, left },
  );
  for (const n of left) rmSync(join(tmpdir(), n), { recursive: true, force: true });
}

rmSync(managedRoot, { recursive: true, force: true });
rmSync(scratch, { recursive: true, force: true });
if (fail) {
  console.log(`SUITE COMPLETE: ${pass} passed, ${fail} failed`);
  process.exit(1);
}
console.log(`SUITE COMPLETE: ${pass} passed, 0 failed`);
