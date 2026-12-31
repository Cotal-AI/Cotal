import { realpathSync } from "node:fs";
import { join } from "node:path";
import type { SkillView } from "@cotal-ai/core/agent-selection";
import { linkSkills, readSkillLinks, seatSkillLinks, skillSyncFromEnv, SkillsNeedRestart, SKILLS_DIR_ENV } from "@cotal-ai/connector-core";
import type { OpenCodeApi } from "./opencode2-http.js";
import { openCodeLocation } from "./native-writes2.js";
import type { OpenCode2Context } from "./opencode2-types.js";

export const SHARED_SKILLS_UNAVAILABLE = "A shared OpenCode server cannot keep skill choices separate. Use a private server for this agent.";

const restart = (harness: string) => new SkillsNeedRestart(`${harness} needs a restart to change skills. Restart this agent to apply its choices.`);

async function listOpenCodeSkills(api: OpenCodeApi, path: string, line: 1 | 2) {
  type Entry = { id?: unknown; name?: unknown; path?: unknown; location?: unknown; description?: unknown };
  const response = await api<unknown>(path);
  const entries = line === 1 ? response : (response as { data?: unknown } | null)?.data;
  if (!Array.isArray(entries)) throw new Error(`OpenCode answered ${path} with no skill list`);
  return entries.map((entry: Entry) => {
    const name = line === 1 ? entry?.name : entry?.id;
    const location = line === 1 ? entry?.location : entry?.path;
    if (typeof name !== "string") throw new Error(`OpenCode answered ${path} with an unnamed skill`);
    const description = typeof entry.description === "string" ? entry.description : undefined;
    if (typeof location !== "string") return { name, description };
    // The catalog can give the link's path instead of the versioned file it points to.
    let file = location;
    try { file = realpathSync(location); } catch { /* Built-ins and stale paths have no file to resolve. */ }
    return { name, path: file, description };
  });
}

export function openCode2SkillSync(options: {
  api: OpenCodeApi; directory: () => string | undefined; idle: () => boolean;
  context: () => OpenCode2Context; shared: boolean;
}) {
  const { api, directory, idle, context, shared } = options;
  const dir = process.env[SKILLS_DIR_ENV]?.trim();
  if (!dir) return undefined;
  const root = seatSkillLinks(dir);
  const harness = harnessName("2.x");
  let applied: SkillView | undefined;
  return skillSyncFromEnv({
    harness: shared ? `${harness} (shared)` : harness, idle,
    async apply(view) {
      if (shared) throw new Error(SHARED_SKILLS_UNAVAILABLE);
      const { skill } = context();
      if (typeof skill?.reload !== "function") throw restart(harness);
      // Check the whole view before changing any link. A published store copy should always exist.
      for (const { path } of view.skills) realpathSync(join(path, "SKILL.md"));
      const previous = readSkillLinks(root, view.store);
      try {
        linkSkills(harness, root, view);
        await skill.reload();
      } catch (error) {
        linkSkills(harness, root, previous);
        // A failed refresh may have left the catalog untouched or partly rebuilt.
        try { await skill.reload(); }
        catch { throw new Error("OpenCode could not restore its skill list. Restart this agent to apply its choices.", { cause: error }); }
        throw error;
      }
      applied = view;
    },
    async list() {
      const cwd = directory();
      if (!cwd) return undefined;
      const list = await listOpenCodeSkills(api, openCodeLocation("/api/skill", cwd), 2);
      for (const { name, path, description } of applied?.skills ?? []) {
        const found = list.find((entry) => entry.name === name);
        if (!found) continue;
        // A repointed link can resolve to the new path before OpenCode drops the old entry.
        if (found.path !== realpathSync(join(path, "SKILL.md")) || found.description?.trim() !== description)
          throw new Error(`OpenCode still lists another copy of ${name}`);
      }
      return list.map(({ name, path }) => ({ name, ...(path && { path }) }));
    },
  });
}

export function openCode1SkillSync(api: OpenCodeApi, idle: () => boolean) {
  const harness = harnessName("1.x");
  return skillSyncFromEnv({
    harness, idle,
    async apply() { throw restart(harness); },
    list: () => listOpenCodeSkills(api, "/skill", 1),
  });
}

function harnessName(line: string): string {
  const version = process.env.COTAL_OPENCODE_VERSION?.trim().replace(/^opencode\s+/i, "");
  return `OpenCode ${version || line}`;
}
