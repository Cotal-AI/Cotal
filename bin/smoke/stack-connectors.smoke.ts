/**
 * STACK-CONNECTORS smoke — what each of the six harnesses does with a persona's `stacks:`, and what
 * it does without one.
 *
 * The second half of every pair is the product requirement at the launch boundary: a persona that
 * did not ask for a stack gets a launch with NO trace of the bundle, on the same harness that would
 * have loaded it for a persona that did. Each cell therefore greps the whole launch (argv, env, and
 * the config or files the launch writes) for the bundle's path, rather than checking one key.
 *
 * Each harness takes the stack through its own documented door: Claude Code a second
 * `--plugin-dir`, pi a `--skill` folder, OpenCode the inline config's `skills`, Hermes the managed
 * profile's `skills.external_dirs`, and Jcode and Codex a `skills` folder of links in the private
 * home Cotal owns for that seat. A connector receives stacks the launcher already resolved, so the
 * refusal of a name this build does not ship is the resolver's: the last cell of each group asks the
 * resolver every launcher calls, under that harness's name, and no connector runs in it. A Jcode or
 * Codex seat that launches again with no stack keeps none of the links its earlier launch made.
 *
 * Pure (no NATS, no broker, no harness binary). It writes under its own temporary root and removes
 * every launch artifact. Needs dist built (imports the packages by name).
 * Run with: pnpm smoke:stack-connectors
 */
import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, type Connector, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { type AgentConfig } from "@cotal-ai/connector-core";
import { resolveSkillStacks } from "@cotal-ai/workspace";
import { claudeConnector } from "@cotal-ai/connector-claude-code";
import { opencodeConnector } from "@cotal-ai/connector-opencode";
import { codexConnector } from "@cotal-ai/connector-codex";
import { hermesConnector } from "@cotal-ai/connector-hermes";
import { jcodeConnector } from "@cotal-ai/connector-jcode";
import { piConnector } from "@cotal-ai/pi";
import { seatSkillsForLine } from "../../extensions/connector-opencode/src/seat-own-env.js";
import { setupProfile } from "../../extensions/connector-hermes/src/launch.js";
import { codexStackSkillsRoot } from "../../extensions/connector-codex/src/stack-skills.js";
import { STRUCTURED_PLAN_ENV, type StructuredLaunchPlan } from "../../extensions/connector-claude-code/src/structured-launch.js";
import { STRUCTURED_FLOOR } from "../../extensions/connector-claude-code/src/structured-transport.js";
import { createSuite } from "@cotal-ai/smoke-kit";

const { check, finish, passed, failed } = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-stack-connectors-"));
const STACK = resolveSkillStacks("smoke", ["coding"])![0]!;
const SKILLS = join(STACK.root, "skills");
const A_SKILL = "cstack-fix-bug";

const base = {
  space: "smoke", name: "t", role: "worker", id: "id1", creds: join(root, "none.creds"), events: false,
  servers: "nats://127.0.0.1:1", subscribe: ["general"], allowSubscribe: ["general"], allowPublish: [],
  workspaceRoot: root,
};

/** Everything a launch said, as one string: argv, every env value, and every file it wrote. */
function launchText(spec: LaunchSpec): string {
  const files = (spec.artifacts ?? []).flatMap((dir) => {
    try { return readdirSync(dir, { recursive: true }) as string[]; } catch { return []; }
  });
  return [spec.command, ...spec.args, ...Object.entries(spec.env ?? {}).flat(), ...files].join("\n");
}

function built(connector: Connector, opts: Partial<LaunchOpts>): { spec: LaunchSpec; text: string } {
  const spec = connector.buildLaunch({ ...base, ...opts } as LaunchOpts);
  return { spec, text: launchText(spec) };
}

const stacksFor = (harness: string, names: string[] | undefined) => resolveSkillStacks(harness, names);

const argPair = (args: readonly string[], flag: string, val: string): boolean => {
  for (let i = 0; i < args.length; i++) if (args[i] === flag && args[i + 1] === val) return true;
  return false;
};

const stackPluginArgs = (args: readonly string[]): number =>
  args.filter((arg, i) => arg === STACK.root && args[i - 1] === "--plugin-dir").length;

/** The resolver every launcher calls before a connector refuses a stack this build does not ship,
 *  in one shape for every harness name. No connector runs here. */
function resolverRefusesUnknown(label: string, harness: string): void {
  let message = "did not throw";
  try { stacksFor(harness, ["cooking"]); } catch (e) { message = (e as Error).message; }
  check(`the resolver refuses a stack this build does not ship for ${label}, naming the harness and the stack`,
    message === `the ${harness} connector cannot load the "cooking" skill stack for this launch: this build ships "coding"`, message);
}

try {
  console.log("claude code — one more --plugin-dir");
  {
    const on = built(claudeConnector, { name: "claude-on", stacks: stacksFor("claude", ["coding"]) });
    const off = built(claudeConnector, { name: "claude-off" });
    check("the launch adds a plugin directory for the stack", argPair(on.spec.args, "--plugin-dir", STACK.root), on.spec.args);
    check("and keeps the connector's own plugin directory before it",
      on.spec.args.filter((a) => a === "--plugin-dir").length === 2, on.spec.args);
    check("a persona without a stack gets no trace of the bundle", !off.text.includes(SKILLS) && !off.text.includes("cstack"), off.spec.args);
    discardLaunchArtifacts(on.spec.artifacts);
    discardLaunchArtifacts(off.spec.artifacts);
  }
  // A structured seat starts Claude Code with the arguments in the plan its controller reads, not
  // with `spec.args`. The stand-in `claude` only reports a version. Structured mode is Linux only.
  if (process.platform === "linux") {
    const stacks = stacksFor("claude", ["coding"]);
    const claude = join(root, "claude");
    writeFileSync(claude, `#!/bin/sh\necho '${STRUCTURED_FLOOR} (Claude Code)'\n`, { mode: 0o755 });
    writeFileSync(join(root, ".claude.json"), JSON.stringify({ projects: { [realpathSync(root)]: { hasTrustDialogAccepted: true } } }));
    const interactive = built(claudeConnector, { name: "claude-interactive", stacks });
    const configDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = root;
    const structured = built(claudeConnector, {
      name: "claude-structured", stacks, cwd: root, resolvedBinaries: { claude }, launchOptions: { "seat-mode": "structured" },
    });
    if (configDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = configDir;
    const plan = JSON.parse(readFileSync(structured.spec.env![STRUCTURED_PLAN_ENV]!, "utf8")) as StructuredLaunchPlan;
    const interactiveCount = stackPluginArgs(interactive.spec.args);
    const structuredCount = stackPluginArgs(plan.args);
    check(`interactive launch, --plugin-dir arguments naming the stack root: ${interactiveCount}`, interactiveCount === 1);
    check(`structured launch, --plugin-dir arguments naming the stack root: ${structuredCount}`, structuredCount === 1);
    discardLaunchArtifacts(interactive.spec.artifacts);
    discardLaunchArtifacts(structured.spec.artifacts);
  }
  resolverRefusesUnknown("claude code", "claude");

  console.log("\npi — one --skill folder per stack");
  {
    const on = built(piConnector, { name: "pi-on", stacks: stacksFor("pi", ["coding"]) });
    const off = built(piConnector, { name: "pi-off" });
    check("the launch names the stack's skills folder", argPair(on.spec.args, "--skill", SKILLS), on.spec.args);
    check("a persona without a stack gets no trace of the bundle", !off.text.includes(SKILLS) && !off.text.includes("cstack"), off.spec.args);
    discardLaunchArtifacts(on.spec.artifacts);
    discardLaunchArtifacts(off.spec.artifacts);
  }
  resolverRefusesUnknown("pi", "pi");

  console.log("\nopencode — the inline config's skills");
  {
    const on = built(opencodeConnector, { name: "opencode-on", stacks: stacksFor("opencode", ["coding"]) });
    const off = built(opencodeConnector, { name: "opencode-off" });
    const config = JSON.parse(on.spec.env!.OPENCODE_CONFIG_CONTENT!) as Record<string, unknown>;
    check("the launch writes the 2.x shape: a list of folders", JSON.stringify(config.skills) === JSON.stringify([SKILLS]), config.skills);
    const forOne = seatSkillsForLine(config, 1);
    check("the launcher converts it to the 1.x shape when the resolved binary is on that line",
      JSON.stringify(forOne.skills) === JSON.stringify({ paths: [SKILLS] }), forOne.skills);
    check("and leaves the 2.x shape alone", seatSkillsForLine(config, 2) === config);
    const offConfig = JSON.parse(off.spec.env!.OPENCODE_CONFIG_CONTENT!) as Record<string, unknown>;
    check("a persona without a stack gets no skills key and no trace of the bundle",
      offConfig.skills === undefined && !off.text.includes(SKILLS) && !off.text.includes("cstack"), offConfig);
    check("and the launcher leaves a config with no skills alone", seatSkillsForLine(offConfig, 1) === offConfig);
    discardLaunchArtifacts(on.spec.artifacts);
    discardLaunchArtifacts(off.spec.artifacts);
  }
  resolverRefusesUnknown("opencode", "opencode");

  console.log("\nhermes — the managed profile's skills.external_dirs");
  {
    const on = built(hermesConnector, { name: "hermes-on", model: "vendor/m", stacks: stacksFor("hermes", ["coding"]) });
    const off = built(hermesConnector, { name: "hermes-off", model: "vendor/m" });
    check("the launch carries the stack's skills folder to the profile the launcher writes",
      (on.spec.env?.COTAL_STACK_SKILLS ?? "").includes(SKILLS), on.spec.env?.COTAL_STACK_SKILLS);
    check("a persona without a stack carries nothing", off.spec.env?.COTAL_STACK_SKILLS === undefined && !off.text.includes("cstack"), off.spec.env?.COTAL_STACK_SKILLS);
    // The profile the launcher regenerates per launch, written here with the same inputs.
    const config: AgentConfig = {
      space: "smoke", name: "hermes-on", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
      subscribe: [], allowSubscribe: [], allowPublish: [],
    };
    const profile = join(root, "hermes-profile");
    setupProfile(profile, { model: "vendor/m", config, skills: [SKILLS] });
    const yaml = readFileSync(join(profile, "config.yaml"), "utf8");
    check("the managed profile declares the folder under skills.external_dirs",
      /^skills:\n {2}external_dirs:\n {4}- "/m.test(yaml) && yaml.includes(SKILLS), yaml);
    const bare = join(root, "hermes-profile-bare");
    setupProfile(bare, { model: "vendor/m", config: { ...config, name: "hermes-off" } });
    check("and a profile for a persona without a stack declares no skills at all", !readFileSync(join(bare, "config.yaml"), "utf8").includes("skills"), readFileSync(join(bare, "config.yaml"), "utf8"));
    discardLaunchArtifacts(on.spec.artifacts);
    discardLaunchArtifacts(off.spec.artifacts);
  }
  resolverRefusesUnknown("hermes", "hermes");
  {
    // The adopted profile is the person's own and this mode does not edit its config.yaml.
    process.env.COTAL_HERMES_ADOPT_HOME = root;
    try {
      const spec = hermesConnector.buildLaunch({ ...base, name: "hermes-adopt", model: "vendor/m", stacks: stacksFor("hermes", ["coding"]) } as LaunchOpts);
      discardLaunchArtifacts(spec.artifacts);
      check("hermes refuses a stack on an adopted profile", false, "did not throw");
    } catch (e) {
      check("hermes refuses a stack on an adopted profile, naming the harness, the stack and the variable",
        /the hermes connector cannot load the "coding" skill stack for this launch: COTAL_HERMES_ADOPT_HOME/.test((e as Error).message), (e as Error).message);
    }
    delete process.env.COTAL_HERMES_ADOPT_HOME;
  }

  console.log("\njcode — links in the seat's own JCODE_HOME");
  {
    const on = built(jcodeConnector, { name: "jcode-on", stacks: stacksFor("jcode", ["coding"]) });
    const home = readdirSync(join(root, ".cotal", "jcode")).find((d) => d.startsWith("smoke-jcode-on"))!;
    const skills = join(root, ".cotal", "jcode", home, "skills");
    check("the seat's private home carries one link per skill", readdirSync(skills).length === 17, readdirSync(skills).length);
    check("and each link names the shipped folder",
      lstatSync(join(skills, A_SKILL)).isSymbolicLink() && readlinkSync(join(skills, A_SKILL)) === join(SKILLS, A_SKILL), readlinkSync(join(skills, A_SKILL)));
    discardLaunchArtifacts(on.spec.artifacts);
    const off = built(jcodeConnector, { name: "jcode-off" });
    // A launch without a stack makes no private home at build time, so there may be no folder to look in.
    const offHome = readdirSync(join(root, ".cotal", "jcode")).find((d) => d.startsWith("smoke-jcode-off"));
    check("a persona without a stack writes no skills folder and leaves no trace in its launch",
      (offHome === undefined || !existsSync(join(root, ".cotal", "jcode", offHome, "skills"))) && !off.text.includes("cstack"), off.text);
    discardLaunchArtifacts(off.spec.artifacts);
  }
  {
    // The same seat again, its persona no longer naming the stack: the home outlives the launch.
    const again = built(jcodeConnector, { name: "jcode-on" });
    const home = readdirSync(join(root, ".cotal", "jcode")).find((d) => d.startsWith("smoke-jcode-on"))!;
    const left = readdirSync(join(root, ".cotal", "jcode", home, "skills"));
    check("the same seat launched again with no stack keeps none of the links", left.length === 0 && !again.text.includes("cstack"), left);
    discardLaunchArtifacts(again.spec.artifacts);
  }
  resolverRefusesUnknown("jcode", "jcode");

  console.log("\ncodex — links in the seat's own CODEX_HOME (pnpm proof:stack-discovery-codex asks the real binary)");
  {
    const on = built(codexConnector, { name: "codex-on", stacks: stacksFor("codex", ["coding"]) });
    const skills = codexStackSkillsRoot({ space: "smoke", name: "codex-on", workspaceRoot: root });
    check("the seat's private home carries one link per skill", readdirSync(skills).length === 17, readdirSync(skills).length);
    check("and each link names the shipped folder",
      lstatSync(join(skills, A_SKILL)).isSymbolicLink() && readlinkSync(join(skills, A_SKILL)) === join(SKILLS, A_SKILL), readlinkSync(join(skills, A_SKILL)));
    discardLaunchArtifacts(on.spec.artifacts);
    const off = built(codexConnector, { name: "codex-off" });
    check("a persona without a stack writes no skills folder and leaves no trace in its launch",
      !existsSync(codexStackSkillsRoot({ space: "smoke", name: "codex-off", workspaceRoot: root })) && !off.text.includes("cstack"), off.text);
    discardLaunchArtifacts(off.spec.artifacts);
  }
  {
    const again = built(codexConnector, { name: "codex-on" });
    const left = readdirSync(codexStackSkillsRoot({ space: "smoke", name: "codex-on", workspaceRoot: root }));
    check("the same seat launched again with no stack keeps none of the links", left.length === 0 && !again.text.includes("cstack"), left);
    discardLaunchArtifacts(again.spec.artifacts);
  }
  resolverRefusesUnknown("codex", "codex");
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nstack-connectors smoke: ${passed()} passed, ${failed()} failed`);
finish();
