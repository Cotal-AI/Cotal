import { lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import type { LaunchSkillStack } from "@cotal-ai/core";

/** The shared refusal for a harness that cannot use an already resolved stack. */
export function stackRefusal(harness: string, stack: string, reason: string): string {
  return `the ${harness} connector cannot load the ${JSON.stringify(stack)} skill stack for this launch: ${reason}`;
}

/** Throw the shared refusal for the requested stacks. */
export function refuseStacks(harness: string, stacks: readonly LaunchSkillStack[], reason: string): never {
  throw new Error(stackRefusal(harness, stacks.map((stack) => stack.name).join(", "), reason));
}

/** The `skills/` folders from already resolved stack bundle roots. */
export function stackSkillsDirs(stacks: readonly LaunchSkillStack[]): string[] {
  return stacks.map((stack) => join(stack.root, "skills"));
}

/** The bundle roots a harness that accepts plugins receives. */
export function stackPluginDirs(stacks: readonly LaunchSkillStack[]): string[] {
  return stacks.map((stack) => stack.root);
}

/** A symbolic link this code made for a shipped stack skill of the same name. */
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

/** Point a Cotal-owned harness home at the requested stack skills as symbolic links, and take away
 *  the links an earlier launch of that home made for a skill this launch does not name. A launch
 *  that names no stack makes no folder and removes only those links. */
export function materializeStackSkills(harness: string, skillsRoot: string, stacks: readonly LaunchSkillStack[]): string[] {
  const wanted = new Map<string, string>();
  for (const stack of stacks) {
    const sourceRoot = join(stack.root, "skills");
    for (const skill of readdirSync(sourceRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name))
      wanted.set(skill, join(sourceRoot, skill));
  }
  if (wanted.size) mkdirSync(skillsRoot, { recursive: true, mode: 0o700 });
  else if (!lstatSync(skillsRoot, { throwIfNoEntry: false })?.isDirectory()) return [];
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

/** The env name a seat launcher reads resolved stack skills folders from. */
export const STACK_SKILLS_ENV = "COTAL_STACK_SKILLS";

/** The env a launch sets, or nothing when the launch names no stack. */
export function stackSkillsEnv(stacks: readonly LaunchSkillStack[] | undefined): Record<string, string> {
  if (!stacks?.length) return {};
  return { [STACK_SKILLS_ENV]: JSON.stringify(stackSkillsDirs(stacks)) };
}

/** The folders carried by {@link stackSkillsEnv}, read in the seat process. */
export function stackSkillsFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = env[STACK_SKILLS_ENV]?.trim();
  if (!raw) return [];
  const dirs: unknown = JSON.parse(raw);
  if (!Array.isArray(dirs) || dirs.some((dir) => typeof dir !== "string" || !dir))
    throw new Error(`${STACK_SKILLS_ENV} must be a JSON array of absolute skill folder paths`);
  return dirs as string[];
}
