import { linkSkills, readSkillLinks, seatSkillLinks, skillSyncFromEnv, SkillsNeedRestart, SKILLS_DIR_ENV } from "@cotal-ai/connector-core";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { PI_SKILL_SESSION, type PiSkillGlobal } from "./skill-session.js";

export function piSeatSkills(version: string, host: () => ExtensionAPI | undefined, context: () => ExtensionContext | undefined, idle: () => boolean) {
  const dir = process.env[SKILLS_DIR_ENV]?.trim();
  if (!dir) return undefined;
  let native: AgentSession | undefined;
  let reloading = false;
  let rebound = false;
  const restart = () => new SkillsNeedRestart("Restart Pi to change the skills for this agent.");
  const sync = skillSyncFromEnv({
    harness: `Pi ${version}`,
    idle,
    async apply(view) {
      if (!native || !context()?.hasUI || typeof native.extensionRunner?.createCommandContext !== "function")
        throw restart();
      const command = native.extensionRunner.createCommandContext();
      if (typeof command.reload !== "function") throw restart();
      const links = seatSkillLinks(dir);
      const previous = readSkillLinks(links, view.store);
      reloading = true;
      rebound = false;
      try {
        linkSkills("Pi", links, view);
        await command.reload();
        if (!rebound) throw new SkillsNeedRestart("Pi did not reopen the session after reloading skills. Restart the agent to change its skills.");
      } catch (error) {
        linkSkills("Pi", links, previous);
        throw error;
      } finally { reloading = false; }
    },
    async list() {
      const current = host();
      if (typeof current?.getCommands !== "function") return undefined;
      return current.getCommands().flatMap((entry) => entry.source === "skill" && entry.name.startsWith("skill:")
        ? [{ name: entry.name.slice("skill:".length), path: entry.sourceInfo?.path }] : []);
    },
  })!;
  const root = globalThis as PiSkillGlobal;
  root[PI_SKILL_SESSION] = (session, phase) => {
    if (phase === "bind") native = session;
    else if (native === session && sync.pending && !session.isStreaming && !session.isCompacting) return sync.settle();
    return undefined;
  };
  return {
    get pending() { return sync.pending; },
    get reloading() { return reloading; },
    started() { rebound = true; },
    start: () => sync.start(),
    stop() {
      sync.stop();
      delete root[PI_SKILL_SESSION];
    },
    settle: () => sync.settle(),
  };
}
