import { join } from "node:path";
import { linkSkills, replacesSkillLinks, SkillsNeedRestart, skillSyncFromEnv } from "@cotal-ai/connector-core";
import type { HostTurnState } from "./host-turns.js";
import { runtimeRead } from "./native-controls.js";

export function watchJcodeSkills(home: string, state: HostTurnState) {
  const root = join(home, "skills");
  return skillSyncFromEnv({
    links: root,
    get harness() { return `Jcode ${state.jcodeRelease ?? "(unknown version)"}`; },
    idle: () => !!state.client && !!state.sessionId && !state.hostRun && !state.turnActive && !state.reconnecting && !state.stopping,
    async apply(view) {
      if (!state.client?.supports("runtime_commands") || state.jcodeRelease !== "0.99.0") throw new SkillsNeedRestart("This Jcode version needs a restart to change skills.");
      // The running prompt keeps the names and descriptions it already offered.
      if (replacesSkillLinks(root, view)) throw new SkillsNeedRestart("Restart the agent to replace or switch off a skill.");
      linkSkills("jcode", root, view);
    },
    async list() {
      const { client, sessionId } = state;
      if (!client?.supports("runtime_commands") || !sessionId) return undefined;
      const reply = await runtimeRead(client, sessionId, "skills");
      if (!Array.isArray(reply?.skills)) throw new Error("Jcode did not return a skill list");
      return reply.skills.map((skill: { name?: unknown; path?: unknown }) => {
        if (typeof skill?.name !== "string") throw new Error("Jcode listed a skill without a name");
        return { name: skill.name, ...(typeof skill.path === "string" && { path: skill.path }) };
      });
    },
  });
}
