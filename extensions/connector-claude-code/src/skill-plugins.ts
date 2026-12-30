/**
 * How a Claude Code agent gets its chosen skills. Claude Code takes skills from plugins, so each chosen
 * package becomes one plugin in a folder of the agent's own, with a link per chosen skill. The folder
 * of plugins is given at launch, and a package chosen later is one more plugin in it.
 */
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join, posix, resolve, sep, win32 } from "node:path";
import { linkSkills, SkillsBusy } from "@cotal-ai/connector-core";
import { rejectionText, type LaunchSkills } from "@cotal-ai/core";
import type { SkillView, SkillViewEntry } from "@cotal-ai/core/agent-selection";
import { writeSecretFileAtomic } from "@cotal-ai/core/secret-fs";

export function skillPluginsDir(dir: string): string {
  return join(dir, "plugins");
}

export function managedPluginSkill(root: string, plugin: string, skill: string): string {
  return join(root, plugin, "skills", skill, "SKILL.md");
}

function writeSkillPlugins(root: string, view: SkillView): void {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const packages = new Map<string, SkillViewEntry[]>();
  for (const skill of view.skills) packages.set(skill.package, [...(packages.get(skill.package) ?? []), skill]);
  for (const [name, skills] of packages) {
    const plugin = join(root, name);
    mkdirSync(join(plugin, ".claude-plugin"), { recursive: true, mode: 0o700 });
    linkSkills("claude", join(plugin, "skills"), { ...view, skills });
    const manifest = `${JSON.stringify({ name, version: skills[0]!.version, description: `Skills of the package ${name}, chosen for this agent.` }, null, 2)}\n`;
    const path = join(plugin, ".claude-plugin", "plugin.json");
    writeSecretFileAtomic(path, manifest);
  }
}

/** The launch arguments that give Claude Code the agent's folder of plugins and let it read what is in there. */
export function skillPluginArgs(skills: LaunchSkills | undefined): string[] {
  if (skills?.dir === undefined) return [];
  const dir = resolve(skills.dir), root = skillPluginsDir(dir), { skills: chosen, store } = skills.view;
  // Claude Code allows a file behind a link only when both the path it was asked for and the file itself
  // have a rule. The second one names the chosen skill's own folder, so the rest of the store stays closed.
  const inStore = (folder: string) => folder.startsWith(realpathSync(store) + sep);
  const rules = chosen.length ? readRules([root, ...chosen.map((skill) => realpathSync(skill.path)).filter(inStore)]) : [];
  stagePlugins(dir, skills.view).commit();
  return ["--plugin-dir", root, ...rules.flatMap((rule) => ["--allowedTools", rule])];
}

/** Each folder as a permission rule of Claude Code writes it. A rule is a gitignore pattern with an absolute
 *  path behind `//`, and `C:\Users` is written `//c/Users`. Only a folder below `/` or below a Windows drive
 *  is answered: a relative path would name another folder, and the top of a disk is every file on it. A path
 *  with a line break, `*`, `?` or a backslash of its own can't be written as itself and is left out. */
export function rulePaths(folders: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  const windows = platform === "win32", { normalize, parse } = windows ? win32 : posix;
  return folders
    .map((folder) => normalize(folder).replace(windows ? /\\$/ : /\/$/, ""))
    .filter((folder) => (windows ? /^[A-Za-z]:\\/ : /^\//).test(folder) && parse(folder).base !== "")
    .map((folder) => windows ? folder.replace(/^[A-Za-z]:/, (drive) => `/${drive[0]!.toLowerCase()}`).replaceAll("\\", "/") : folder)
    .filter((path) => !/[*?\\\r\n]/.test(path))
    .map((path) => `/${path.replace(/[[\]]/g, "\\$&")}`);
}

/** One rule per folder that lets Claude Code read its files without asking. Claude Code reads what follows
 *  a `)` and a space or a comma as another rule, so a folder with a parenthesis or a comma gets none. */
export function readRules(folders: readonly string[], platform: NodeJS.Platform = process.platform): string[] {
  return rulePaths(folders, platform).filter((path) => !/[(),]/.test(path)).map((path) => `Read(${path}/**)`);
}

function stagePlugins(dir: string, view: SkillView) {
  const root = skillPluginsDir(dir);
  const staging = mkdtempSync(join(dir, ".plugins-"));
  const next = join(staging, "next");
  const previous = join(staging, "previous");
  // Claude Code reads nothing in here, so a folder that cannot be removed, as one in use on Windows, fails no change.
  const commit = () => {
    try { rmSync(staging, { recursive: true, force: true }); }
    catch (error) { console.error(`could not remove ${staging}: ${rejectionText(error)}`); }
  };
  const restore = () => { if (existsSync(previous)) renameSync(previous, root); };
  try {
    writeSkillPlugins(next, view);
    if (existsSync(root)) renameSync(root, previous);
    renameSync(next, root);
  } catch (error) {
    restore();
    commit();
    throw error;
  }
  return { root, commit, undo() { renameSync(root, next); restore(); commit(); } };
}

/** Prepare the complete set before replacing the folder Claude Code reads on reload. A reload that
 *  failed may still have read the new set, so Claude Code reads the old one again. */
export async function reloadSkillPlugins(dir: string, view: SkillView, reload: () => Promise<void>): Promise<void> {
  const staged = stagePlugins(dir, view);
  try { await reload(); }
  catch (error) {
    staged.undo();
    if (error instanceof SkillsBusy) throw error;
    try { await reload(); }
    catch { throw new Error(`${rejectionText(error)} Claude Code did not confirm its earlier skills either. Restart the agent to be sure of its list.`, { cause: error }); }
    throw error;
  }
  staged.commit();
}
