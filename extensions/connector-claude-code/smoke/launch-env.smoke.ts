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
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, LAUNCH_MATERIAL_ENV, readLaunchMaterial } from "@cotal-ai/core";
import { claudeConnector, CLAUDE_PROVIDER_KEYS } from "../src/extension.js";
import { claudeSeatModes, STRUCTURED_PLAN_ENV, structuredChildEnv } from "../src/structured-launch.js";
import { STRUCTURED_FLOOR, structuredHandshakeRefusal, structuredInitFrameRefusal } from "../src/structured-transport.js";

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
try { claudeConnector.buildLaunch({ space: "smoke", name: "claude-7", events: false, cwd: bareCwd } as never); } catch (e) { refusal = (e as Error).message; }
if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
check("a managed launch with no declared cotal server refuses and names the remedy", /server:cotal/.test(refusal) && /cotal setup/.test(refusal), refusal);
const managed = claudeConnector.buildLaunch({ space: "smoke", name: "claude-3", events: false, cwd: managedCwd } as never), defaultArgs = managed.args;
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
    space: "smoke", name: "claude-4", events: false, cwd: managedCwd, launchOptions: { "permission-mode": mode },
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
  launchOptions: { "dangerously-skip-permissions": "" },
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
    claudeConnector.buildLaunch({ space: "smoke", name: "claude-8", events: false, cwd: managedCwd, ...extra } as never);
  const refusalOf = (extra: Record<string, unknown>): string => {
    try {
      discardLaunchArtifacts(launch(extra).artifacts ?? []);
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  const material = (spec: { env?: Record<string, string> }) => readLaunchMaterial(spec.env![LAUNCH_MATERIAL_ENV]!);
  const asking = launch({ askPermissions: true, reasoningEvents: true });
  const plain = launch({});
  const foreground = claudeConnector.buildLaunch({ space: "smoke", name: "claude-9", events: false, askPermissions: true } as never);
  const settings = (args: string[]): string[] => args.flatMap((a, i) => (a === "--settings" ? [args[i + 1] ?? ""] : []));
  check("askPermissions launches a managed seat in Claude's default mode, not bypass", JSON.stringify(permissionModes(asking.args)) === JSON.stringify(["default"]), permissionModes(asking.args));
  check("askPermissions launches a foreground seat in the default mode too", JSON.stringify(permissionModes(foreground.args)) === JSON.stringify(["default"]), permissionModes(foreground.args));
  for (const option of [{ "permission-mode": "plan" }, { "dangerously-skip-permissions": "" }]) {
    const why = refusalOf({ askPermissions: true, launchOptions: option });
    check(`askPermissions with the launch option ${Object.keys(option)[0]} refuses the launch`, /askPermissions/.test(why) && why.includes(Object.keys(option)[0]!), why);
  }
  check("reasoningEvents turns on Claude's thinking summaries", JSON.stringify(settings(asking.args)) === JSON.stringify(['{"showThinkingSummaries":true}']), settings(asking.args));
  const why = refusalOf({ reasoningEvents: true, launchOptions: { settings: "{}" } });
  check("reasoningEvents with a settings launch option refuses the launch", /reasoningEvents/.test(why), why);
  check("both fields reach the launch material", material(asking).askPermissions === true && material(asking).reasoningEvents === true, material(asking));
  check(
    "a launch without the fields uses Auto, passes no --settings and carries neither field",
    JSON.stringify(permissionModes(plain.args)) === JSON.stringify(["auto"]) && settings(plain.args).length === 0 &&
      material(plain).askPermissions === undefined && material(plain).reasoningEvents === undefined,
    plain.args,
  );
  check(
    "the connector declares askPermissions where it serves prompts, and reasoningEvents",
    claudeConnector.supportsAskPermissions === (process.platform !== "win32") && claudeConnector.prompts === claudeConnector.supportsAskPermissions && claudeConnector.supportsReasoningEvents === true,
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

if (process.platform === "linux") {
  const cwd = mkdtempSync(join(managedRoot, "structured-"));
  const claude = join(cwd, "claude");
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = cwd;
  writeFileSync(claude, "#!/bin/sh\necho '2.1.332 (Claude Code)'\n", { mode: 0o755 });
  const resolvedBinaries = { claude };
  const structured = { name: "structured", space: "smoke", cwd, resolvedBinaries, events: false, launchOptions: { "seat-mode": "structured" } };
  try {
    check("qualified Claude exposes interactive and structured choices", claudeSeatModes({ resolvedBinaries }).map((s) => s.id).join(",") === "interactive,structured");
    const refusal = (extra: object): string => {
      try { claudeConnector.buildLaunch({ ...structured, ...extra, validateOnly: true }); return ""; }
      catch (e) { return (e as Error).message; }
    };
    check("structured seat refuses an untrusted directory", /Trust this working directory/.test(refusal({})));
    writeFileSync(join(cwd, ".claude.json"), JSON.stringify({ projects: { [cwd]: { hasTrustDialogAccepted: true } } }));
    check("structured seat refuses kickoff prompts", /does not start with a prompt/.test(refusal({ prompt: "kickoff" })));
    check("structured seat refuses terminal permission bypass", /default or plan/.test(refusal({ launchOptions: { "seat-mode": "structured", "permission-mode": "bypassPermissions" } })));
    check("structured seat refuses attempts to replace its protocol flags", /only seat-mode and permission-mode/.test(refusal({ launchOptions: { "seat-mode": "structured", "output-format": "text" } })));
    check("structured seat refuses an unknown mode", /must be interactive or structured/.test(refusal({ launchOptions: { "seat-mode": "unexpected" } })));
    const launch = claudeConnector.buildLaunch(structured);
    try {
      const plan = JSON.parse(readFileSync(launch.env![STRUCTURED_PLAN_ENV]!, "utf8")) as { args: string[] };
      check("structured launch is headless and starts the controller", launch.headless === true && launch.command === process.execPath && launch.args[0]?.endsWith("structured-host.cjs") && launch.confirm === undefined);
      check("native Claude uses only stream JSON and no interactive loader", plan.args.includes("stdio") && plan.args.filter((a) => a === "stream-json").length === 2 && !plan.args.includes("--plugin-dir"));
      const native = structuredChildEnv({ childEnvAllow: [], sharedServers: {} }, { ANTHROPIC_AUTH_TOKEN: "test-only", COTAL_LAUNCH_MATERIAL: "test-only" });
      check("Claude receives the provider route but not mesh launch material", native.ANTHROPIC_AUTH_TOKEN === "test-only" && native.COTAL_LAUNCH_MATERIAL === undefined);
    } finally { discardLaunchArtifacts(launch.artifacts); }
    // A structured seat proves its session the way an interactive one does: the launch pins the id
    // and names it in the session-state file before the host starts.
    const proved = claudeConnector.buildLaunch({ ...structured, workspaceRoot: cwd, lifecycleUid: "b".repeat(32) });
    try {
      check("a structured launch names the folder its seat starts in", proved.env?.COTAL_SEAT_CWD === cwd, proved.env?.COTAL_SEAT_CWD);
      const plan = JSON.parse(readFileSync(proved.env![STRUCTURED_PLAN_ENV]!, "utf8")) as { args: string[] };
      const id = plan.args[plan.args.indexOf("--session-id") + 1];
      const statePath = proved.env?.COTAL_CLAUDE_SESSION_STATE;
      const state = statePath && existsSync(statePath) ? JSON.parse(readFileSync(statePath, "utf8")) as { sessionId?: string; status?: string } : undefined;
      check("a structured launch pins its session id and names it in the session-state file before the host starts",
        plan.args.includes("--session-id") && state?.sessionId === id && state?.status === "running", { args: plan.args, state });
    } finally { discardLaunchArtifacts(proved.artifacts); }
    const modes = (): string => claudeSeatModes({ resolvedBinaries }).map((s) => s.id).join(",");
    for (const version of [STRUCTURED_FLOOR, "2.1.346", "2.1.348", "2.1.1000"]) {
      writeFileSync(claude, `#!/bin/sh\necho '${version} (Claude Code)'\n`);
      check(`Claude Code ${version} exposes structured mode`, modes() === "interactive,structured" && refusal({}) === "");
    }
    for (const version of ["2.1.331", "2.1.0", "2.0.999", "2.2.0", "3.0.0", "2.1.348-beta", "2.1.0348"]) {
      writeFileSync(claude, `#!/bin/sh\necho '${version} (Claude Code)'\n`);
      check(`Claude Code ${version} is refused with the reason, not started in the terminal`,
        modes() === "interactive" && refusal({}).includes(`requires Claude Code ${STRUCTURED_FLOOR} or later`) && /below 2\.1\.332|did not report a 2\.1\.x version/.test(refusal({})), refusal({}));
    }
    writeFileSync(claude, "#!/bin/sh\necho '2.1.331 (Claude Code)'\n");
    check("a version below the floor names the version and the floor", refusal({}).includes("Claude Code 2.1.331 is below 2.1.332"), refusal({}));
    writeFileSync(claude, "#!/bin/sh\necho 'not a version'\nexit 0\n");
    check("a binary that reports no version is refused", modes() === "interactive" && /did not report a 2\.1\.x version/.test(refusal({})), refusal({}));
    writeFileSync(claude, "#!/bin/sh\necho '2.1.348 (Claude Code)'\nexit 1\n");
    check("a binary whose --version fails is refused", modes() === "interactive" && /did not report its version/.test(refusal({})), refusal({}));

    const reply = { claude_code_version: "2.1.348", current_permission_mode: "default", account: { tokenSource: "claude.ai" } };
    check("a handshake at the floor and on 2.1.348 passes every check",
      structuredHandshakeRefusal(reply, "default") === undefined && structuredHandshakeRefusal({ ...reply, claude_code_version: STRUCTURED_FLOOR }, "default") === undefined);
    const failed = (patch: object, mode = "default"): string => structuredHandshakeRefusal({ ...reply, ...patch }, mode) ?? "";
    check("a handshake from a version below the floor is refused naming the version check", /version check: Claude Code 2\.1\.331 is below/.test(failed({ claude_code_version: "2.1.331" })));
    check("a handshake with no version is refused naming the version check", /version check/.test(failed({ claude_code_version: undefined })));
    check("a handshake that does not confirm the starting permission mode is refused naming that check", /permission-mode check/.test(failed({ current_permission_mode: "acceptEdits" })) && /permission-mode check/.test(failed({}, "plan")));
    check("a handshake with no provider credential is refused naming the credential check", /credential check/.test(failed({ account: { tokenSource: "none", apiKeySource: "none" } })));
    const init = { type: "system", subtype: "init", session_id: "s", cwd: "/w", claude_code_version: "2.1.348" };
    const session = { threadId: "s", cwd: "/w" };
    check("an init frame of this session on 2.1.348 passes", structuredInitFrameRefusal(init, session) === undefined);
    check("an init frame is refused for a version below the floor, another session, a subagent and another directory",
      structuredInitFrameRefusal({ ...init, claude_code_version: "2.1.331" }, session) === "version" && structuredInitFrameRefusal({ ...init, session_id: "o" }, session) === "session id" &&
      structuredInitFrameRefusal({ ...init, parent_tool_use_id: "t" }, session) === "parent tool use" && structuredInitFrameRefusal({ ...init, cwd: "/x" }, session) === "working directory");
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
  }
}

rmSync(managedRoot, { recursive: true, force: true });
rmSync(scratch, { recursive: true, force: true });
if (fail) {
  console.log(`SUITE COMPLETE: ${pass} passed, ${fail} failed`);
  process.exit(1);
}
console.log(`SUITE COMPLETE: ${pass} passed, 0 failed`);
