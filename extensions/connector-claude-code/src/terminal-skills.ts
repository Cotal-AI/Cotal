import { SKILLS_DIR_ENV, SkillsBusy, SkillsNeedRestart, skillSyncFromEnv, type SkillHarness } from "@cotal-ai/connector-core";
import { readdirSync } from "node:fs";
import { claudeReleaseRefusal } from "./claude-release.js";
import type { CommandFeed } from "./command-feed.js";
import { managedPluginSkill, reloadSkillPlugins, skillPluginsDir } from "./skill-plugins.js";

type ListedSkill = NonNullable<Awaited<ReturnType<SkillHarness["list"]>>>[number];

export function terminalSkills(env: NodeJS.ProcessEnv, feed: CommandFeed | undefined, idle: () => boolean) {
  const dir = env[SKILLS_DIR_ENV]?.trim();
  if (!dir) return;
  const pluginDir = skillPluginsDir(dir);
  const packages = new Set(readdirSync(pluginDir));
  const version = (): string | undefined => feed?.claudeVersion?.();
  const canReload = (): boolean => {
    const release = version();
    return release !== undefined && claudeReleaseRefusal(release, [2, 1, 358]) === undefined;
  };
  const attachBy = Date.now() + 15_000;
  let listed: Awaited<ReturnType<typeof read>>;
  async function read(reload?: true): ReturnType<SkillHarness["list"]> {
    if (!feed || !canReload()) return undefined;
    const timer = AbortSignal.timeout(2_000);
    const answer = await feed.request({ op: "skills", ...(reload && { reload }) }, timer);
    if (answer.op === "error" && answer.reason === "Claude Code is not idle.") throw new SkillsBusy();
    if (answer.op !== "skills") throw new Error(answer.op === "error" ? answer.reason : "Claude Code did not confirm the skill list.");
    return answer.skills.map<ListedSkill>(({ name, source, plugin, ambiguous }) => {
      if (source === "plugin" && plugin && packages.has(plugin) && /^[a-z0-9-]+$/.test(plugin) && name.startsWith(`${plugin}:`)) {
        const plain = name.slice(plugin.length + 1);
        if (/^[a-z0-9-]+$/.test(plain)) return { name: plain, path: managedPluginSkill(pluginDir, plugin, plain) };
      }
      // Two loaded plugins of one name: Claude Code does not say which of them brings the skill.
      return { name: name.slice(name.lastIndexOf(":") + 1), ...(ambiguous ? {} : { other: true }) };
    });
  }
  return skillSyncFromEnv({
    get harness() { return ["Claude Code", version()].filter(Boolean).join(" "); },
    idle: () => idle() && (!feed?.awaiting() || Date.now() >= attachBy),
    async apply(view) {
      if (!feed || !canReload()) {
        throw new SkillsNeedRestart("This terminal cannot reload the agent's skills. Restart the agent to use this list.");
      }
      const state = await feed.request({ op: "state" }, AbortSignal.timeout(2_000));
      if (state.op !== "state" || state.running || !idle()) throw new SkillsBusy();
      const before = new Set(packages);
      for (const skill of view.skills) packages.add(skill.package);
      // While a reload is not confirmed, Claude Code may hold the new set.
      let unsure = false;
      try {
        await reloadSkillPlugins(dir, view, async () => {
          unsure = true;
          listed = await read(true);
          if (!listed) throw new Error("Claude Code disconnected during plugin reload.");
          unsure = false;
        });
      } catch (error) {
        if (!unsure || error instanceof SkillsBusy) for (const name of packages) if (!before.has(name)) packages.delete(name);
        listed = undefined;
        throw error;
      }
    },
    async list() {
      const rows = listed;
      listed = undefined;
      return rows ?? await read();
    },
  }, env);
}
