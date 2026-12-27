/**
 * How a Claude Code agent gets its chosen skills. Claude Code takes skills from plugins, so each chosen
 * package becomes one plugin in a folder of the agent's own, with a link per chosen skill. The folder
 * of plugins is given at launch, and a package chosen later is one more plugin in it.
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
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

/** The launch arguments that give Claude Code the agent's folder of plugins. */
export function skillPluginArgs(skills: LaunchSkills | undefined): string[] {
  if (skills?.dir === undefined) return [];
  const { root, commit } = stagePlugins(skills.dir, skills.view);
  commit();
  return ["--plugin-dir", root];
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
