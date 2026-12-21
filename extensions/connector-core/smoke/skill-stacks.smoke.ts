/**
 * Skill-stack bundle smoke — the shipped `stacks/` folder, the resolution helpers over it, and the
 * symbolic-link materialization the two harnesses with a fixed skills folder use.
 *
 * It reads the bundle on disk rather than a fixture, because the bundle IS the shipped artifact:
 * a stack that loses a skill, a folder whose name stops matching its front matter (the name the
 * harness lists), or a `files` entry that stops carrying `stacks` all ship silently otherwise.
 *
 * Run with: pnpm smoke:skill-stacks
 */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createSuite } from "@cotal-ai/smoke-kit";
import {
  STACK_NAMES,
  STACK_SKILLS_ENV,
  materializeStackSkills,
  stackDirs,
  stackPluginDir,
  stackRefusal,
  stackSkillNames,
  stackSkillsDir,
  stackSkillsDirs,
  stackSkillsEnv,
  stackSkillsFromEnv,
} from "../src/stacks.js";

const { check, finish } = createSuite();
const PKG = join(import.meta.dirname, "..");
const CODING_SKILLS = 17;

console.log("the shipped bundle");
check("the table ships one stack and it is the coding one", STACK_NAMES.length === 1 && STACK_NAMES[0] === "coding", STACK_NAMES);
check("the plugin dir is the bundle root, and the skills dir sits inside it",
  stackPluginDir("coding") === join(PKG, "stacks", "coding") && stackSkillsDir("coding") === join(PKG, "stacks", "coding", "skills"),
  [stackPluginDir("coding"), stackSkillsDir("coding")]);

const plugin = JSON.parse(readFileSync(join(stackPluginDir("coding"), ".claude-plugin", "plugin.json"), "utf8")) as { name?: string; description?: string; version?: string };
check("the coding stack carries a Claude Code plugin manifest named cstack with a description and a version",
  plugin.name === "cstack" && typeof plugin.description === "string" && plugin.description.length > 0 && typeof plugin.version === "string" && plugin.version.length > 0,
  plugin);

const names = stackSkillNames("coding");
check(`the coding stack holds ${CODING_SKILLS} skills`, names.length === CODING_SKILLS, names.length);
check("every skill folder name starts with cstack-", names.every((n) => n.startsWith("cstack-")), names.filter((n) => !n.startsWith("cstack-")));

const mismatched: string[] = [];
for (const name of names) {
  const src = readFileSync(join(stackSkillsDir("coding"), name, "SKILL.md"), "utf8");
  const front = /^---\n([\s\S]*?)\n---/.exec(src)?.[1] ?? "";
  const declared = /^name:[ \t]*(.+)$/m.exec(front)?.[1]?.trim();
  if (declared !== name) mismatched.push(`${name} declares ${JSON.stringify(declared)}`);
}
check("each folder name equals its SKILL.md front-matter name, which is what a harness lists", mismatched.length === 0, mismatched);

const files = (JSON.parse(readFileSync(join(PKG, "package.json"), "utf8")) as { files?: string[] }).files ?? [];
check("the package's files list carries stacks, so the bundle ships in the npm release", files.includes("stacks"), files);

console.log("\nresolution");
check("an unknown stack name throws and names the stacks this build ships", (() => {
  try { stackSkillsDir("cooking"); return false; }
  catch (e) { return /unknown skill stack "cooking"/.test((e as Error).message) && (e as Error).message.includes('"coding"'); }
})());
check("one bad name in a list adds nothing", (() => {
  try { stackSkillsDirs(["coding", "cooking"]); return false; } catch { return true; }
})());
check("a connector resolving an unknown name refuses in the shared shape, naming the harness", (() => {
  try { stackDirs("opencode", ["cooking"], "skills"); return false; }
  catch (e) { return (e as Error).message === 'the opencode connector cannot load the "cooking" skill stack for this launch: this build ships "coding"'; }
})());
check("the plugin kind resolves the bundle root and the skills kind its skills folder",
  stackDirs("claude", ["coding"], "plugin")[0] === stackPluginDir("coding") && stackDirs("claude", ["coding"], "skills")[0] === stackSkillsDir("coding"));
check("the refusal shape names the harness and the stack",
  stackRefusal("hermes", "coding", "that profile is the person's own") === 'the hermes connector cannot load the "coding" skill stack for this launch: that profile is the person\'s own',
  stackRefusal("hermes", "coding", "that profile is the person's own"));

console.log("\nthe env carrier");
check("a launch with no stacks sets no carrier", Object.keys(stackSkillsEnv("hermes", undefined)).length === 0 && Object.keys(stackSkillsEnv("hermes", [])).length === 0);
check("a launch with the coding stack carries its skills folder", stackSkillsEnv("hermes", ["coding"])[STACK_SKILLS_ENV] === JSON.stringify([stackSkillsDir("coding")]));
check("the seat reads back what the launch carried", (() => {
  const dirs = stackSkillsFromEnv({ [STACK_SKILLS_ENV]: stackSkillsEnv("hermes", ["coding"])[STACK_SKILLS_ENV] });
  return dirs.length === 1 && dirs[0] === stackSkillsDir("coding");
})());
check("an absent carrier reads as no folders", stackSkillsFromEnv({}).length === 0);
check("a carrier that is not a list of paths throws", (() => {
  try { stackSkillsFromEnv({ [STACK_SKILLS_ENV]: '"nope"' }); return false; } catch { return true; }
})());

console.log("\nmaterialization into a Cotal-owned home");
const root = mkdtempSync(join(tmpdir(), "cotal-stacks-smoke-"));
try {
  const home = join(root, "home", "skills");
  const made = materializeStackSkills("jcode", home, ["coding"]);
  check("it links every skill of the stack into the home", made.length === CODING_SKILLS && readdirSync(home).length === CODING_SKILLS, readdirSync(home).length);
  check("each entry is a link to the shipped folder", readlinkSync(join(home, "cstack-fix-bug")) === join(stackSkillsDir("coding"), "cstack-fix-bug"), readlinkSync(join(home, "cstack-fix-bug")));

  // An upgrade: the same seat relaunches while its links point into an older install.
  const older = join(root, "older", "stacks", "coding", "skills", "cstack-fix-bug");
  mkdirSync(older, { recursive: true });
  rmSync(join(home, "cstack-fix-bug"), { force: true });
  symlinkSync(older, join(home, "cstack-fix-bug"), "dir");
  materializeStackSkills("jcode", home, ["coding"]);
  check("a relaunch after an upgrade re-points the link and leaves no second entry",
    readdirSync(home).length === CODING_SKILLS && readlinkSync(join(home, "cstack-fix-bug")) === join(stackSkillsDir("coding"), "cstack-fix-bug"),
    readdirSync(home));

  // A skill a stack no longer ships, left behind by an older install.
  const dropped = join(root, "older", "stacks", "coding", "skills", "cstack-gone");
  mkdirSync(dropped, { recursive: true });
  symlinkSync(dropped, join(home, "cstack-gone"), "dir");
  materializeStackSkills("jcode", home, ["coding"]);
  check("a link to a skill the stack no longer ships is swept", !readdirSync(home).includes("cstack-gone"), readdirSync(home));

  // Anything a person put there is left alone and refuses the launch.
  const own = join(root, "own");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "SKILL.md"), "---\nname: cstack-fix-bug\n---\nmine\n");
  rmSync(join(home, "cstack-fix-bug"), { force: true });
  symlinkSync(own, join(home, "cstack-fix-bug"), "dir");
  check("a link a person put there refuses the launch rather than being replaced", (() => {
    try { materializeStackSkills("jcode", home, ["coding"]); return false; }
    catch (e) { return /jcode connector cannot load the "coding" skill stack/.test((e as Error).message); }
  })());
  check("and it is left exactly as it was", readlinkSync(join(home, "cstack-fix-bug")) === own, readlinkSync(join(home, "cstack-fix-bug")));

  const real = join(root, "real", "skills");
  mkdirSync(join(real, "cstack-fix-bug"), { recursive: true });
  check("a real directory of that name refuses the launch and is never followed", (() => {
    try { materializeStackSkills("codex", real, ["coding"]); return false; }
    catch (e) { return /codex connector cannot load the "coding" skill stack/.test((e as Error).message); }
  })());
  check("and nothing was written into it", readdirSync(join(real, "cstack-fix-bug")).length === 0);
} finally {
  rmSync(root, { recursive: true, force: true });
}

finish();
