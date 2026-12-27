import { lstatSync, mkdirSync, readdirSync, readlinkSync, rmSync, symlinkSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import type { LaunchSkills } from "@cotal-ai/core";
import type { SkillViewEntry } from "@cotal-ai/core/agent-selection";

/** Throw the shared refusal of a harness that cannot use the chosen skills. */
export function refuseSkills(harness: string, view: { skills: readonly Pick<SkillViewEntry, "name">[] }, reason: string): never {
  throw new Error(`the ${harness} connector cannot load the chosen skills (${view.skills.map((skill) => skill.name).join(", ")}): ${reason}`);
}

/** Links made by releases that kept the shipped coding skills in a `stacks` folder. */
const EARLIER_LINK = /(?:^|[\\/])stacks[\\/][A-Za-z0-9_-]+[\\/]skills[\\/][a-z0-9-]+$/;

/** A link this code made: it points into the package store. */
function ourLink(root: string, entry: string, store: string): boolean {
  const path = join(root, entry);
  if (!lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return false;
  const target = readlinkSync(path).replace(/[\\/]$/, "");
  return isAbsolute(target) && (resolve(target).startsWith(resolve(store) + sep) || EARLIER_LINK.test(target));
}

/** Record only the links this writer owns, for a connector that must roll back a reload. */
export function readSkillLinks(root: string, store: string) {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return { store, skills: [] };
  return { store, skills: readdirSync(root).filter((name) => ourLink(root, name, store))
    .map((name) => ({ name, path: readlinkSync(join(root, name)) })) };
}

/** Make `root` hold one link per chosen skill and no other link of ours. Something else at a chosen
 *  name refuses the whole change before any link moves. Returns the folder. */
export function linkSkills(harness: string, root: string, view: { store: string; skills: readonly Pick<SkillViewEntry, "name" | "path">[] }): string {
  if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink())
    refuseSkills(harness, view, `${root} is a symbolic link and is left alone`);
  if (view.skills.length) mkdirSync(root, { recursive: true, mode: 0o700 });
  else if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return root;
  for (const { name } of view.skills)
    if (lstatSync(join(root, name), { throwIfNoEntry: false }) && !ourLink(root, name, view.store))
      refuseSkills(harness, view, `${join(root, name)} is already there and Cotal did not put it there, so it is left alone`);
  const wanted = new Map(view.skills.map((skill) => [skill.name, skill.path]));
  for (const entry of readdirSync(root)) {
    if (!ourLink(root, entry, view.store)) continue;
    if (wanted.has(entry) && resolve(readlinkSync(join(root, entry))) === resolve(wanted.get(entry)!)) wanted.delete(entry);
    else rmSync(join(root, entry), { force: true });
  }
  // A junction needs no privilege on Windows. Elsewhere the type is ignored.
  for (const [name, path] of wanted) symlinkSync(path, join(root, name), "junction");
  return root;
}

/** Whether applying the view would replace or take away a link we own. */
export function replacesSkillLinks(root: string, view: { store: string; skills: readonly Pick<SkillViewEntry, "name" | "path">[] }): boolean {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return false;
  const wanted = new Map(view.skills.map(({ name, path }) => [name, resolve(path)]));
  return readdirSync(root).some((entry) => ourLink(root, entry, view.store) &&
    wanted.get(entry) !== resolve(readlinkSync(join(root, entry))));
}

/** The agent's own folder of skill links, for a harness that takes any folder at launch. */
export function seatSkillLinks(dir: string): string {
  return join(dir, "links");
}

/** Fill the agent's own folder of links for a launch and return it, or undefined for a launch that only
 *  checks its options. The folder is made even when it is empty, so skills can be added later. */
export function launchSkillLinks(harness: string, skills: LaunchSkills | undefined): string | undefined {
  if (skills?.dir === undefined) return undefined;
  const root = seatSkillLinks(skills.dir);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  return linkSkills(harness, root, skills.view);
}
