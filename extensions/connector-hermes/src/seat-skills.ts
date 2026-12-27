import { linkSkills, readSkillLinks, seatSkillLinks, skillSyncFromEnv, SkillsBusy, SkillsNeedRestart, SKILLS_DIR_ENV } from "@cotal-ai/connector-core";
import { GatewayRefused, type BridgeServer } from "./bridge.js";

export const hermesLiveSkills = (version: string): boolean => version === "0.19.0";

export function hermesSeatSkills(bridge: () => BridgeServer | undefined, version: string, adopted: boolean) {
  const dir = process.env[SKILLS_DIR_ENV]?.trim();
  if (!dir) return undefined;
  return skillSyncFromEnv({
    harness: `Hermes ${version}${adopted ? " (own profile)" : ""}`,
    idle: () => bridge()?.skillIdle() === true,
    async apply(view) {
      if (adopted) throw new Error("This Hermes profile manages its own skills.");
      if (!hermesLiveSkills(version))
        throw new SkillsNeedRestart(`Restart Hermes ${version} to change the skills for this agent.`);
      const links = seatSkillLinks(dir);
      const current = bridge()!;
      const previous = readSkillLinks(links, view.store);
      try {
        linkSkills("Hermes", links, view);
        await current.ask("skills_apply", undefined, AbortSignal.timeout(10_000));
      } catch (error) {
        linkSkills("Hermes", links, previous);
        // The gateway refuses this request only while a turn or a session control holds it.
        throw error instanceof GatewayRefused ? new SkillsBusy(error.message) : error;
      }
    },
    async list() {
      const answer = await bridge()!.ask("skills_list", undefined, AbortSignal.timeout(5000));
      if (!Array.isArray(answer.skills)) throw new Error("Hermes did not return its skill list");
      return answer.skills as { name: string; path?: string }[];
    },
  });
}
