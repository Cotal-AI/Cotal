/**
 * REAL-BINARY PROOF: does Claude Code load the coding stack from a `--plugin-dir`, and does it then
 * know `cstack-fix-bug`?
 *
 * The connector adds one `--plugin-dir <stack bundle>` per stack, beside its own plugin on an
 * interactive launch (extensions/connector-claude-code/src/extension.ts) and in the launch plan of a
 * structured seat (structured-launch.ts). Claude Code's own plugin loading is the documented door,
 * so this proof watches the binary rather than the argv.
 *
 * What it does, with no provider sign-in and nothing outside its own temporary directory:
 *   1. installs `@anthropic-ai/claude-code` into a temporary npm prefix, or uses CLAUDE_PROOF_BIN
 *   2. runs `claude plugin validate <bundle>` and prints what it reports about the bundle
 *   3. runs `claude -p x --plugin-dir <bundle> --debug-file <file>` against a closed loopback model
 *      endpoint with a mock token, ends the process once the file has been written, and prints
 *      whether the debug output names the plugin and `cstack-fix-bug`
 *   4. runs the same launch WITHOUT `--plugin-dir` as the control
 *   5. runs the structured seat's stream-json arguments, with and without the `--plugin-dir` its
 *      launch plan carries, sends one turn to the same closed endpoint, and prints the plugins and
 *      skills the session's init frame names (the plan is built only where structured mode runs)
 *
 * WHAT IT CANNOT SHOW. Claude Code lists a session's skills to the model, not to a file, so a debug
 * log that does not name the skill is NOT proof that the session cannot see it: it may only mean
 * the log does not say. That outcome is graded NOT REACHED and says so, and settling it then needs
 * a run with a real sign-in that asks the session to name its skills.
 *
 * Run: pnpm proof:stack-discovery-claude
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discardLaunchArtifacts, type LaunchSkillStack } from "@cotal-ai/core";
import { resolveSkillStacks } from "@cotal-ai/workspace";
import { claudeControlRequest } from "../../extensions/connector-claude-code/src/claude-initialize.js";
import { STRUCTURED_PLAN_ENV, buildStructuredLaunch, type StructuredLaunchPlan } from "../../extensions/connector-claude-code/src/structured-launch.js";
import { record, structuredArgs } from "../../extensions/connector-claude-code/src/structured-transport.js";

const SKILL = "cstack-fix-bug";
const INSTALL_MS = 300_000;
const LOAD_MS = 90_000;
const results: string[] = [];
let passed = 0;
let failed = 0;
let notReached = 0;
const grade = (label: string, verdict: boolean | undefined, detail?: unknown): void => {
  const word = verdict === undefined ? "NOT REACHED" : verdict ? "PASS" : "FAIL";
  if (verdict === true) passed++;
  else if (verdict === false) failed++;
  else notReached++;
  results.push(`${word} claude stack discovery: ${label}${verdict === true || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
  console.log(results.at(-1));
};

const root = mkdtempSync(join(tmpdir(), "cotal-claude-stack-proof-"));
const claudeEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "",
  HOME: join(root, "home"),
  TMPDIR: join(root, "tmp"),
  CLAUDE_CONFIG_DIR: join(root, "config"),
  ANTHROPIC_AUTH_TOKEN: "mock",
  ANTHROPIC_BASE_URL: "http://127.0.0.1:9",
  DISABLE_AUTOUPDATER: "1",
  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
  CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: "1",
  DO_NOT_TRACK: "1",
  COTAL_TELEMETRY: "off",
});

/** Run one short launch and return what it wrote to its debug file. */
async function debugOf(bin: string, args: string[], file: string): Promise<string> {
  const child = spawn(bin, [...args, "--debug-file", file], { env: claudeEnv(), cwd: join(root, "work"), stdio: "ignore" });
  const end = Date.now() + LOAD_MS;
  try {
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 500));
      if (existsSync(file) && readFileSync(file, "utf8").length > 0) break;
    }
    await new Promise((r) => setTimeout(r, 2000));
    return existsSync(file) ? readFileSync(file, "utf8") : "";
  } finally {
    child.kill("SIGKILL");
  }
}

/** The `--plugin-dir` arguments in the plan a structured launch writes for these stacks. */
function plannedPluginDirs(bin: string, stacks: LaunchSkillStack[]): string[] {
  const cwd = join(root, "work");
  process.env.HOME = join(root, "home");
  process.env.CLAUDE_CONFIG_DIR = join(root, "trust");
  writeFileSync(join(root, "trust", ".claude.json"), JSON.stringify({ projects: { [realpathSync(cwd)]: { hasTrustDialogAccepted: true } } }));
  const spec = buildStructuredLaunch({ space: "proof", name: "structured", cwd, events: false, stacks, resolvedBinaries: { claude: bin } }, "unused");
  try {
    const plan = JSON.parse(readFileSync(spec.env![STRUCTURED_PLAN_ENV]!, "utf8")) as StructuredLaunchPlan;
    return plan.args.flatMap((arg, i) => (arg === "--plugin-dir" ? [arg, plan.args[i + 1]!] : []));
  } finally {
    discardLaunchArtifacts(spec.artifacts);
  }
}

/** Send one turn over stream-json and return the session's init frame, or the frames that came instead. */
async function initFrameOf(bin: string, args: string[]): Promise<{ init?: Record<string, unknown>; seen: string[]; stderr: string }> {
  const child = spawn(bin, args, { env: claudeEnv(), cwd: join(root, "work"), stdio: "pipe" });
  let out = "";
  let err = "";
  let closed = false;
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { out += chunk; });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { err += chunk; });
  child.on("close", () => { closed = true; });
  child.on("error", () => {});
  child.stdin.on("error", () => {});
  child.stdin.write(`${JSON.stringify(claudeControlRequest("proof", { subtype: "initialize" }))}\n`);
  child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: "x" }, parent_tool_use_id: null })}\n`);
  const frames = (): Record<string, unknown>[] => out.split("\n").slice(0, -1).flatMap((line) => {
    try { return [record(JSON.parse(line)) ?? {}]; } catch { return []; }
  });
  const isInit = (frame: Record<string, unknown>): boolean => frame.type === "system" && frame.subtype === "init";
  const end = Date.now() + LOAD_MS;
  try {
    while (Date.now() < end && !closed && !frames().some(isInit)) await new Promise((r) => setTimeout(r, 500));
    const seen = frames().map((frame) => `${String(frame.type)}/${String(frame.subtype)}`).slice(0, 10);
    return { init: frames().find(isInit), seen, stderr: err.trim().slice(-300) };
  } finally {
    child.kill("SIGKILL");
  }
}

const STRUCTURED_PLANS = "a structured launch with the stack plans its --plugin-dir";
const STRUCTURED_WITH = "a structured launch with the stack names its skills in the init frame";
const STRUCTURED_WITHOUT = "a structured launch without the stack does not name them";

/** What an init frame's lists say about the stack. A list the frame lacks leaves its answers undefined. */
type Named = { plugin?: boolean; skill?: boolean; stackSkills?: number; missing: string[] };

/** One structured-shape launch: print what its init frame names, or answer undefined when none arrived. */
async function structuredLaunch(bin: string, which: string, pluginDirs: string[]): Promise<Named | undefined> {
  const { init, seen, stderr } = await initFrameOf(bin, [...structuredArgs(), ...pluginDirs]);
  if (!init) {
    console.log(`observed structured launch ${which}: no init frame, frames ${JSON.stringify(seen)}, stderr ${JSON.stringify(stderr)}`);
    return undefined;
  }
  const plugins = Array.isArray(init.plugins) ? init.plugins.map((plugin) => String(record(plugin)?.name)) : undefined;
  const skills = Array.isArray(init.skills) ? init.skills.map(String) : undefined;
  const skill = skills?.some((name) => name === SKILL || name.endsWith(`:${SKILL}`));
  const stackSkills = skills?.filter((name) => name.includes("cstack")).length;
  const saidPlugins = plugins ? `plugins ${JSON.stringify(plugins)}` : "no plugins list";
  const saidSkills = skills ? `${stackSkills} cstack skills, ${SKILL} ${skill ? "listed" : "not listed"}` : "no skills list";
  const errors = init.plugin_errors === undefined ? "" : `, plugin errors ${JSON.stringify(init.plugin_errors).slice(0, 300)}`;
  console.log(`observed structured launch ${which}: init frame ${saidPlugins}, ${saidSkills}${errors}`);
  const missing = [...(plugins ? [] : ["plugins"]), ...(skills ? [] : ["skills"])];
  return { plugin: plugins?.includes("cstack"), skill, stackSkills, missing };
}

/** A list the init frame carries can disprove the claim. A list it lacks can neither prove nor
 *  disprove it, so only that and a missing frame are NOT REACHED. */
function gradeInit(label: string, named: Named | undefined, disproved: boolean): void {
  if (!named) grade(label, undefined, { reason: "no init frame arrived" });
  else if (disproved) grade(label, false, named);
  else if (named.missing.length) grade(label, undefined, { reason: `the init frame has no ${named.missing.join(" or ")} list` });
  else grade(label, true);
}

async function structuredPair(bin: string, stacks: LaunchSkillStack[]): Promise<void> {
  let planned: string[];
  let bare: string[];
  try {
    planned = plannedPluginDirs(bin, stacks);
    bare = plannedPluginDirs(bin, []);
  } catch (e) {
    for (const label of [STRUCTURED_PLANS, STRUCTURED_WITH, STRUCTURED_WITHOUT]) grade(label, undefined, { reason: (e as Error).message.slice(0, 300) });
    return;
  }
  grade(STRUCTURED_PLANS, planned.join(" ") === `--plugin-dir ${stacks[0]!.root}`, { planned });
  const withStack = await structuredLaunch(bin, "with the stack", planned);
  gradeInit(STRUCTURED_WITH, withStack, withStack?.plugin === false || withStack?.skill === false);
  const control = await structuredLaunch(bin, "without the stack", bare);
  gradeInit(STRUCTURED_WITHOUT, control, control?.plugin === true || (control?.stackSkills ?? 0) > 0);
}

try {
  for (const dir of ["home", "tmp", "config", "trust", "work"]) mkdirSync(join(root, dir), { recursive: true });
  const stacks = resolveSkillStacks("claude", ["coding"])!;
  const bundle = stacks[0]!.root;

  let bin = process.env.CLAUDE_PROOF_BIN?.trim();
  if (!bin) {
    const prefix = join(root, "prefix");
    mkdirSync(prefix, { recursive: true });
    try {
      execFileSync("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "@anthropic-ai/claude-code"], {
        env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), npm_config_cache: join(root, "npm-cache") },
        stdio: ["ignore", "ignore", "inherit"], timeout: INSTALL_MS,
      });
    } catch (e) {
      grade("install claude code into a temporary prefix", undefined, { reason: (e as Error).message.slice(0, 200) });
    }
    const installed = join(prefix, "node_modules", ".bin", "claude");
    if (existsSync(installed)) {
      bin = installed;
      grade("install claude code into a temporary prefix", true);
    }
  } else {
    grade("install claude code into a temporary prefix", true, { source: "CLAUDE_PROOF_BIN" });
  }

  if (!bin) {
    grade("claude code accepts the stack bundle as a plugin", undefined, { reason: "no claude binary" });
    grade("a launch with the stack names its skills in the debug output", undefined, { reason: "no claude binary" });
    grade("a launch without the stack does not name them", undefined, { reason: "no claude binary" });
    for (const label of [STRUCTURED_PLANS, STRUCTURED_WITH, STRUCTURED_WITHOUT]) grade(label, undefined, { reason: "no claude binary" });
  } else {
    try {
      const out = execFileSync(bin, ["plugin", "validate", bundle], { env: claudeEnv(), encoding: "utf8", timeout: LOAD_MS, stdio: ["ignore", "pipe", "pipe"] });
      grade("claude code accepts the stack bundle as a plugin", /skill/i.test(out) || /valid/i.test(out), { reported: out.trim().slice(0, 400) });
    } catch (e) {
      grade("claude code accepts the stack bundle as a plugin", false, { reported: String((e as { stdout?: string; stderr?: string }).stdout ?? "").slice(0, 200) + String((e as { stderr?: string }).stderr ?? "").slice(0, 200) });
    }

    const withStack = await debugOf(bin, [" x", "--plugin-dir", bundle], join(root, "with.log"));
    const control = await debugOf(bin, [" x"], join(root, "without.log"));
    const names = (text: string): boolean => text.includes(SKILL) || text.includes("cstack");
    if (!withStack.trim()) grade("a launch with the stack names its skills in the debug output", undefined, { reason: "the debug file stayed empty" });
    else if (names(withStack)) grade("a launch with the stack names its skills in the debug output", true, { skill: SKILL });
    else grade("a launch with the stack names its skills in the debug output", undefined,
      { reason: `the debug output does not mention ${SKILL}, which does not show whether the session can see it; settle it with a signed-in run that asks the session to name its skills` });
    grade("a launch without the stack does not name them", !names(control), { bytes: control.length });
    await structuredPair(bin, stacks);
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nclaude stack discovery proof: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exit(failed === 0 ? 0 : 1);
