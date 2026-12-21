/**
 * Skill stacks: folders of agent skills Cotal ships inside this package and a connector points its
 * harness at per launch.
 *
 * A stack is selected by the persona's `stacks:` list, never by which harness a seat runs on, so a
 * non-coding persona on the same harness gets none of it. Nothing is copied into a person's own
 * skill folders, nothing machine-global is written, and no skill body is put into a prompt: each
 * harness lists the stack's names and descriptions and reads a body only when it uses one.
 *
 * The table below is closed. A name it does not hold throws, so a typo in a persona refuses the
 * launch instead of starting a seat that silently has no stack.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Package root (parent of dist/), which carries `stacks/` beside it. The built file sits one level
 *  below the root, as `src/stacks.ts` does when a suite runs it under tsx.
 *
 *  THIS IS RIGHT ONLY WHERE THIS MODULE RESOLVES FROM ITS OWN PACKAGE. Every connector's `build`
 *  bundles this package into its own `dist/index.js` (only `@cotal-ai/core` is external), so in a
 *  published connector `import.meta.url` is the CONNECTOR's bundle and this points at the
 *  connector's root. The docs data has the same property, which is why each connector's build
 *  copies `docs-index.bin` and `docs-bundle.bin` into its own `dist/` and the pack step dedupes
 *  them through `SEEDED_SHARED_FILES`. The stack is a folder of 17 files that all share one
 *  basename, which that file-level dedupe does not cover, so where the bundle reaches a published
 *  connector from is an open packaging decision. {@link bundleDir} refuses rather than handing a
 *  harness a folder that is not there. */
const PACKAGE_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Every stack this package ships, by the name a persona writes in `stacks:`, to its directory
 *  under `stacks/`. One entry today; a later stack is one more row and nothing else. */
const STACK_BUNDLES: Readonly<Record<string, string | undefined>> = { coding: "coding" };

/** The stack names a persona may name, in table order. */
export const STACK_NAMES: readonly string[] = Object.keys(STACK_BUNDLES);

function bundleDir(name: string): string {
  const dir = Object.hasOwn(STACK_BUNDLES, name) ? STACK_BUNDLES[name] : undefined;
  if (dir === undefined)
    throw new Error(`unknown skill stack ${JSON.stringify(name)}; this build ships ${STACK_NAMES.map((n) => JSON.stringify(n)).join(", ")}`);
  const path = resolve(PACKAGE_ROOT, "stacks", dir);
  // A build that resolved this module from somewhere the bundle did not ship to would otherwise
  // hand the harness a folder that is not there, and every harness here treats a missing skills
  // folder as no skills. That is the silent degrade this check exists to prevent: the launch
  // refuses and names the path it looked at.
  if (!existsSync(join(path, "skills")))
    throw new Error(`the ${name} skill stack is not in this build: ${path} carries no skills folder`);
  return path;
}

/** The absolute folder holding one stack's `<skill>/SKILL.md` folders. */
export function stackSkillsDir(name: string): string {
  return join(bundleDir(name), "skills");
}

/** The absolute folder a Claude Code `--plugin-dir` names for one stack: the bundle root, which
 *  carries `.claude-plugin/plugin.json` beside `skills/`. */
export function stackPluginDir(name: string): string {
  return bundleDir(name);
}

/** One stack's skill folder names, read from the shipped bundle. */
export function stackSkillNames(name: string): string[] {
  return readdirSync(stackSkillsDir(name), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
}

/** The skills folders a launch points its harness at, one per requested stack, in the order given.
 *  Validates every name first, so a launch with one bad name adds nothing. */
export function stackSkillsDirs(stacks: readonly string[]): string[] {
  return stacks.map((s) => stackSkillsDir(s));
}

/** The one refusal shape the connectors share, so six harnesses cannot word it six ways. It names
 *  the harness and the stack, because those are what the person has to change. */
export function stackRefusal(harness: string, stack: string, reason: string): string {
  return `the ${harness} connector cannot load the "${stack}" skill stack for this launch: ${reason}`;
}

/** Throw the shared refusal for every requested stack, naming them in the message. */
export function refuseStacks(harness: string, stacks: readonly string[], reason: string): never {
  throw new Error(stackRefusal(harness, stacks.join(", "), reason));
}

/** The folders one launch points `harness` at, in the order the persona named them: each stack's
 *  `skills/`, or its bundle root for a harness that takes a plugin directory. A name this build
 *  does not ship refuses in the shared shape before any path is returned, so a launch with one
 *  bad name points the harness at nothing. */
export function stackDirs(harness: string, stacks: readonly string[], kind: "skills" | "plugin"): string[] {
  for (const stack of stacks)
    if (!Object.hasOwn(STACK_BUNDLES, stack))
      throw new Error(stackRefusal(harness, stack, `this build ships ${STACK_NAMES.map((n) => JSON.stringify(n)).join(", ")}`));
  return stacks.map((s) => (kind === "skills" ? stackSkillsDir(s) : stackPluginDir(s)));
}

/** A link this code made: a symbolic link whose text names a shipped stack's skill folder of the
 *  same name. Version-independent on purpose, so an upgrade re-points the link an older install
 *  wrote rather than refusing it or leaving a second entry beside it. */
function ourLink(dir: string, entry: string): boolean {
  let target: string;
  try {
    if (!lstatSync(join(dir, entry)).isSymbolicLink()) return false;
    target = readlinkSync(join(dir, entry));
  } catch {
    return false;
  }
  return new RegExp(`(^|[\\\\/])stacks[\\\\/][A-Za-z0-9_-]+[\\\\/]skills[\\\\/]${entry.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`).test(target);
}

/**
 * Point a harness home that reads one fixed skills folder at the shipped stacks, as symbolic links.
 *
 * Only for a home Cotal owns and disposes of per seat. It replaces links this code made, so an
 * upgrade and relaunch re-point them and leave no second entry, sweeps a link it made for a skill
 * outside the current set, and refuses rather than following or overwriting anything else that is
 * already there. Returns the link paths it left behind.
 */
export function materializeStackSkills(harness: string, skillsRoot: string, stacks: readonly string[]): string[] {
  stackDirs(harness, stacks, "skills");
  const wanted = new Map<string, string>();
  for (const stack of stacks) for (const skill of stackSkillNames(stack)) wanted.set(skill, join(stackSkillsDir(stack), skill));
  mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
  // Every target is judged before the first write, so a refusal leaves the folder as it was.
  for (const skill of wanted.keys())
    if (lstatSync(join(skillsRoot, skill), { throwIfNoEntry: false }) && !ourLink(skillsRoot, skill))
      refuseStacks(harness, stacks, `${join(skillsRoot, skill)} is already there and this launch did not put it there, so it is left alone`);
  for (const entry of readdirSync(skillsRoot))
    if (!wanted.has(entry) && ourLink(skillsRoot, entry)) rmSync(join(skillsRoot, entry), { force: true });
  const made: string[] = [];
  for (const [skill, source] of wanted) {
    const link = join(skillsRoot, skill);
    rmSync(link, { force: true });
    symlinkSync(source, link, "dir");
    made.push(link);
  }
  return made;
}

/** The env name a seat's own launcher reads the stack skills folders from, as a JSON array of
 *  absolute paths. Used by the two harnesses whose config is written by the seat process rather
 *  than by `buildLaunch`. */
export const STACK_SKILLS_ENV = "COTAL_STACK_SKILLS";

/** The env a launch sets for those two, or nothing when the launch names no stack. */
export function stackSkillsEnv(harness: string, stacks: readonly string[] | undefined): Record<string, string> {
  if (!stacks?.length) return {};
  return { [STACK_SKILLS_ENV]: JSON.stringify(stackDirs(harness, stacks, "skills")) };
}

/** The folders {@link stackSkillsEnv} carried, read back in the seat's own process. */
export function stackSkillsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[STACK_SKILLS_ENV]?.trim();
  if (!raw) return [];
  const dirs: unknown = JSON.parse(raw);
  if (!Array.isArray(dirs) || dirs.some((d) => typeof d !== "string" || !d))
    throw new Error(`${STACK_SKILLS_ENV} must be a JSON array of absolute skill folder paths`);
  return dirs as string[];
}
