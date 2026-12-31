/**
 * Where a Codex agent's chosen skills go. The home is Cotal's, not the person's: the connector gives
 * each agent its own `CODEX_HOME` under the workspace (`codexSeatHome`), and Codex lists the skills in
 * its `skills` folder. The person's own `~/.codex` is never that folder; the agent's home only links to
 * its `auth.json`. The home is keyed by space and name and outlives one launch, so each launch with
 * a skill list goes through this function, which also takes away the links of skills that are not on it.
 */
import { join } from "node:path";
import { linkSkills, SkillsNeedRestart, skillSyncFromEnv } from "@cotal-ai/connector-core";
import type { LaunchOpts } from "@cotal-ai/core";
import type { SkillView } from "@cotal-ai/core/agent-selection";
import { codexSeatHome } from "./session.js";
import { compareSemver } from "./worker-loader.js";
import type { AppServerDriver } from "./app-server.js";

type Seat = Pick<LaunchOpts, "space" | "name" | "workspaceRoot">;

/** The skills folder of the agent's own `CODEX_HOME`, derived the way host.ts derives that home. */
export function codexSkillsRoot(opts: Seat): string {
  return join(codexSeatHome(opts.workspaceRoot ?? process.cwd(), opts.space, opts.name), "skills");
}

export function linkCodexSkills(opts: Seat, view: SkillView): string {
  return linkSkills("codex", codexSkillsRoot(opts), view);
}

/** The first version whose next turn was seen to offer the changed list. */
const LIVE_SKILLS_FROM = "0.179.0";

export function watchCodexSkills(home: string, driver: () => AppServerDriver) {
  const links = join(home, "skills");
  return skillSyncFromEnv({
    links,
    get harness() { return `Codex ${driver().activeBuild ?? "(unknown version)"}`; },
    idle: () => driver().thread !== undefined && !driver().busy && !driver().turnRequestPending,
    async apply(view) {
      const build = driver().activeBuild;
      if (build === undefined || compareSemver(build, LIVE_SKILLS_FROM) < 0)
        throw new SkillsNeedRestart(`Codex takes a new skill list while it runs from version ${LIVE_SKILLS_FROM} on. Restart the agent to use this list.`);
      linkSkills("codex", links, view);
    },
    async list() { return (await driver().listSkills()).filter((skill) => skill.enabled); },
  });
}
