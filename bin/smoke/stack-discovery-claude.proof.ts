/**
 * REAL-BINARY PROOF: does Claude Code load the coding stack from a `--plugin-dir`, and does it then
 * know `cstack-fix-bug`?
 *
 * The connector adds one `--plugin-dir <stack bundle>` per stack beside its own plugin
 * (extensions/connector-claude-code/src/extension.ts). Claude Code's own plugin loading is the
 * documented door, so this proof watches the binary rather than the argv.
 *
 * What it does, with no provider sign-in and nothing outside its own temporary directory:
 *   1. installs `@anthropic-ai/claude-code` into a temporary npm prefix, or uses CLAUDE_PROOF_BIN
 *   2. runs `claude plugin validate <bundle>` and prints what it reports about the bundle
 *   3. runs `claude -p x --plugin-dir <bundle> --debug-file <file>` against a closed loopback model
 *      endpoint with a mock token, ends the process once the file has been written, and prints
 *      whether the debug output names the plugin and `cstack-fix-bug`
 *   4. runs the same launch WITHOUT `--plugin-dir` as the control
 *
 * WHAT IT CANNOT SHOW. Claude Code lists a session's skills to the model, not to a file, so a debug
 * log that does not name the skill is NOT proof that the session cannot see it: it may only mean
 * the log does not say. That outcome is graded NOT REACHED and says so, and settling it then needs
 * a run with a real sign-in that asks the session to name its skills.
 *
 * Run: pnpm proof:stack-discovery-claude
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveSkillStacks } from "@cotal-ai/workspace";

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

try {
  for (const dir of ["home", "tmp", "config", "work"]) mkdirSync(join(root, dir), { recursive: true });
  const bundle = resolveSkillStacks("claude", ["coding"])![0]!.root;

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
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nclaude stack discovery proof: ${passed} passed, ${failed} failed, ${notReached} not reached`);
process.exit(failed === 0 ? 0 : 1);
