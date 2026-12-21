/**
 * REAL-BINARY PROOF: does Codex list a skill placed in `$CODEX_HOME/skills`?
 *
 * This is the one observation that decides whether the Codex arm of the coding skill stack ships or
 * becomes a refusal. Codex documents no flag, env name or config key for an extra skills root, so
 * the connector writes links into the private per-agent `CODEX_HOME` it owns
 * (extensions/connector-codex/src/stack-skills.ts) on the hypothesis that Codex reads skills from
 * there. Nothing in the vendor documentation says it does.
 *
 * What it does, with no provider sign-in and nothing outside its own temporary directory:
 *   1. installs `@openai/codex` into a temporary npm prefix, or uses CODEX_PROOF_BIN when set
 *   2. makes two scratch Codex homes, materializes the coding stack into one of them as the
 *      connector would, and leaves the other empty
 *   3. asks a short-lived `codex app-server` for `skills/list` under each home, for a scratch
 *      working directory with no repo skills of its own
 *   4. prints whether `cstack-fix-bug` was listed under each
 *
 * Codex may list a skill under its bare name or behind a qualifier and a colon, so a name counts
 * when it is `cstack-fix-bug` or ends in `:cstack-fix-bug`, and the proof prints the name it saw.
 *
 * PASS needs both: listed with the stack, and NOT listed without it. A control that also lists it
 * would mean the list came from somewhere else and proves nothing. Anything that could not run is
 * NOT REACHED, never a pass.
 *
 * If it fails, the Codex arm is refuted: replace the materialization in stack-skills.ts with
 * `refuseStacks("codex", stacks, ...)`, as the adopted Hermes profile already does.
 *
 * Run: pnpm proof:stack-discovery-codex
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { materializeStackSkills } from "@cotal-ai/connector-core";
import { resolveSkillStacks } from "@cotal-ai/workspace";
import { askAppServer } from "../../extensions/connector-codex/src/app-server-once.js";

const SKILL = "cstack-fix-bug";
const INSTALL_MS = 300_000;
const ASK_MS = 120_000;
const results: string[] = [];
let passed = 0;
let failed = 0;
const grade = (label: string, verdict: boolean | undefined, detail?: unknown): void => {
  const word = verdict === undefined ? "NOT REACHED" : verdict ? "PASS" : "FAIL";
  if (verdict === true) passed++;
  if (verdict === false) failed++;
  results.push(`${word} codex stack discovery: ${label}${verdict === true || detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
  console.log(results.at(-1));
};

const root = mkdtempSync(join(tmpdir(), "cotal-codex-stack-proof-"));
const closedEnv = (home: string): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH ?? "",
  HOME: join(root, "home"),
  TMPDIR: join(root, "tmp"),
  CODEX_HOME: home,
  // No credential and a closed model endpoint: `skills/list` reads the filesystem, so a run that
  // reached the provider would be the wrong observation.
  OPENAI_API_KEY: "mock",
  OPENAI_BASE_URL: "http://127.0.0.1:9",
  DO_NOT_TRACK: "1",
  COTAL_TELEMETRY: "off",
});

try {
  mkdirSync(join(root, "home"), { recursive: true });
  mkdirSync(join(root, "tmp"), { recursive: true });
  const cwd = join(root, "work");
  mkdirSync(cwd, { recursive: true });

  let bin = process.env.CODEX_PROOF_BIN?.trim();
  if (!bin) {
    const prefix = join(root, "prefix");
    mkdirSync(prefix, { recursive: true });
    try {
      execFileSync("npm", ["install", "--prefix", prefix, "--no-audit", "--no-fund", "@openai/codex"], {
        env: { PATH: process.env.PATH ?? "", HOME: join(root, "home"), npm_config_cache: join(root, "npm-cache") },
        stdio: ["ignore", "ignore", "inherit"], timeout: INSTALL_MS,
      });
    } catch (e) {
      grade("install codex into a temporary prefix", undefined, { reason: (e as Error).message.slice(0, 200) });
    }
    const installed = join(prefix, "node_modules", ".bin", "codex");
    if (existsSync(installed)) {
      bin = installed;
      grade("install codex into a temporary prefix", true);
    }
  } else {
    grade("install codex into a temporary prefix", true, { source: "CODEX_PROOF_BIN" });
  }

  if (!bin) {
    grade("codex lists a skill from its own CODEX_HOME", undefined, { reason: "no codex binary" });
    grade("a home without the stack does not list it", undefined, { reason: "no codex binary" });
  } else {
    const withStack = join(root, "home-with-stack");
    const withoutStack = join(root, "home-without-stack");
    mkdirSync(withStack, { recursive: true });
    mkdirSync(withoutStack, { recursive: true });
    materializeStackSkills("codex", join(withStack, "skills"), resolveSkillStacks("codex", ["coding"])!);

    const names = async (home: string): Promise<string[]> => {
      const answer = await askAppServer({
        bin: bin!, env: closedEnv(home), cwd, method: "skills/list",
        params: { cwds: [cwd], forceReload: true }, boundMs: ASK_MS,
      }) as { data?: { skills?: { name?: string }[] }[] } | undefined;
      if (!Array.isArray(answer?.data)) throw new Error("skills/list answered with no data list");
      return answer.data.flatMap((entry) => entry.skills ?? []).map((s) => String(s.name ?? ""));
    };

    const asListed = (all: string[]): string[] => all.filter((name) => name === SKILL || name.endsWith(`:${SKILL}`));
    try {
      console.log(`OBSERVED codex version: ${execFileSync(bin, ["--version"], { env: closedEnv(withoutStack), encoding: "utf8", timeout: ASK_MS }).trim()}`);
    } catch (e) {
      console.log(`OBSERVED codex version: not read (${(e as Error).message.slice(0, 120)})`);
    }
    try {
      const listed = await names(withStack);
      console.log(`OBSERVED with the stack, ${listed.length} skills listed, ${SKILL} listed as: ${JSON.stringify(asListed(listed))}`);
      grade("codex lists a skill from its own CODEX_HOME", asListed(listed).length === 1, { skill: SKILL, got: listed });
    } catch (e) {
      grade("codex lists a skill from its own CODEX_HOME", undefined, { reason: (e as Error).message.slice(0, 200) });
    }
    try {
      const control = await names(withoutStack);
      console.log(`OBSERVED without the stack: ${JSON.stringify(control)}`);
      grade("a home without the stack does not list it", asListed(control).length === 0, { skill: SKILL, got: control });
    } catch (e) {
      grade("a home without the stack does not list it", undefined, { reason: (e as Error).message.slice(0, 200) });
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}

console.log(`\ncodex stack discovery proof: ${passed} passed, ${failed} failed, ${results.length - passed - failed} not reached`);
process.exit(failed === 0 && passed === 3 ? 0 : 1);
