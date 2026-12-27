import { SKILLS_DIR_ENV, SkillsBusy, SkillsNeedRestart, skillSyncFromEnv } from "@cotal-ai/connector-core";
import { isAbsolute } from "node:path";
import { reloadSkillPlugins } from "./skill-plugins.js";
import { ClaudeControlRefused, record } from "./structured-transport.js";
import type { AskClaude } from "./claude-initialize.js";

export function structuredSkills(initialized: Record<string, unknown>, ask: AskClaude, idle: () => boolean, invalidate: () => void) {
  const dir = process.env[SKILLS_DIR_ENV]?.trim();
  if (!dir) return;
  const reloadWhenIdle = Array.isArray(initialized.capabilities) && initialized.capabilities.includes("reload_plugins_refuse_if_busy_v1");
  return skillSyncFromEnv({
    harness: `Claude Code ${String(initialized.claude_code_version)}`,
    idle,
    async apply(view) {
      if (!reloadWhenIdle) throw new SkillsNeedRestart("This version of Claude Code cannot reload skills safely between turns. Restart the agent to use this list.");
      await reloadSkillPlugins(dir, view, async () => {
        try {
          // A selection is an explicit request to change the next turn, even if the cache is lost.
          const reply = await ask({ subtype: "reload_plugins", refuse_if_busy: true });
          // An error count can come from a plugin of the person's own. The list that is read next says what loaded.
          if (!Array.isArray(reply.plugins) || !Array.isArray(reply.commands)) throw new Error("Claude Code did not confirm the plugin reload.");
        } catch (error) {
          if (error instanceof ClaudeControlRefused && error.code === "reload_plugins_busy") throw new SkillsBusy();
          throw error;
        } finally { invalidate(); }
      });
    },
    async list() {
      const { skills } = await ask({ subtype: "get_context_usage" });
      const inventory = record(skills);
      const rows = inventory?.skillFrontmatter;
      if (!Array.isArray(rows) || rows.length !== inventory?.totalSkills) return undefined;
      return rows.map((value) => {
        const row = record(value);
        if (typeof row?.name !== "string") throw new Error("Claude Code listed a skill without a name.");
        return { name: row.name.slice(row.name.lastIndexOf(":") + 1), ...(typeof row.path === "string" && isAbsolute(row.path) ? { path: row.path } : {}) };
      });
    },
  });
}
