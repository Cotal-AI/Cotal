/**
 * Skill-stack bundle smoke: the shipped `stacks/` folder and the composition-root resolver.
 *
 * It reads the bundle on disk rather than a fixture, because the bundle IS the shipped artifact:
 * a stack that loses a skill, a folder whose name stops matching its front matter (the name the
 * harness lists), or a `files` entry that stops carrying `stacks` all ship silently otherwise.
 *
 * Run with: pnpm smoke:skill-stacks
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import { SKILL_STACK_NAMES, resolveSkillStacks, unknownSkillStackRefusal } from "../src/skill-stacks.js";

const { check, finish } = createSuite();
const PKG = join(import.meta.dirname, "..");
const CODING_SKILLS = 17;
const coding = resolveSkillStacks("claude", ["coding"])![0]!;
const skills = join(coding.root, "skills");

console.log("the shipped bundle");
check("the table ships one stack and it is the coding one", SKILL_STACK_NAMES.length === 1 && SKILL_STACK_NAMES[0] === "coding", SKILL_STACK_NAMES);
check("the resolver returns its identity and absolute bundle root",
  coding.name === "coding" && coding.version === "0.1.5" && /^sha256:[0-9a-f]{64}$/.test(coding.digest) && coding.root === join(PKG, "stacks", "coding"), coding);

const plugin = JSON.parse(readFileSync(join(coding.root, ".claude-plugin", "plugin.json"), "utf8")) as { name?: string; description?: string; version?: string };
check("the coding stack carries a Claude Code plugin manifest named cstack with a description and a version",
  plugin.name === "cstack" && typeof plugin.description === "string" && plugin.description.length > 0 && typeof plugin.version === "string" && plugin.version.length > 0,
  plugin);

const names = readdirSync(skills, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort();
check(`the coding stack holds ${CODING_SKILLS} skills`, names.length === CODING_SKILLS, names.length);
check("every skill folder name starts with cstack-", names.every((n) => n.startsWith("cstack-")), names.filter((n) => !n.startsWith("cstack-")));

const mismatched: string[] = [];
for (const name of names) {
  const src = readFileSync(join(skills, name, "SKILL.md"), "utf8");
  const front = /^---\n([\s\S]*?)\n---/.exec(src)?.[1] ?? "";
  const declared = /^name:[ \t]*(.+)$/m.exec(front)?.[1]?.trim();
  if (declared !== name) mismatched.push(`${name} declares ${JSON.stringify(declared)}`);
}
check("each folder name equals its SKILL.md front-matter name, which is what a harness lists", mismatched.length === 0, mismatched);

const files = (JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { files?: string[] }).files ?? [];
check("the workspace package's files list carries stacks", files.includes("stacks"), files);

console.log("\nresolution");
check("an unknown stack refuses once in the shared shape", (() => {
  try { resolveSkillStacks("opencode", ["coding", "cooking"]); return false; }
  catch (error) { return (error as Error).message === unknownSkillStackRefusal("opencode", "cooking"); }
})());
check("a persona without stacks resolves to nothing", resolveSkillStacks("claude", undefined) === undefined);

finish();
