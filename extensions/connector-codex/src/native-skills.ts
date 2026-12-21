/**
 * `extension-enable` and `extension-disable` of one skill the seat's Codex lists, as Codex's own
 * skill toggle does: `skills/config/write` with the skill's listed path and the new state. Codex
 * writes `[[skills.config]]` into the config of the seat's private CODEX_HOME, clears its skill
 * cache, and answers `effectiveEnabled` only once the edit is on disk (codex-cli 0.173.0,
 * catalog_processor `skills_config_write_response_inner`). So an answer that reports the asked
 * state is `applied`, and an error answer is refused with nothing changed. A plugin row offers
 * neither: Codex's plugin switch writes the operator's shared config, not the seat's.
 */
import { NativeRefused, type NativeActRequest, type NativeSettlement } from "@cotal-ai/connector-core";
import type { NativeExtensionRow } from "@cotal-ai/core";
import { AppServerRpcError } from "./app-server.js";
import type { NativeWriteMethod, NativeWriteParams } from "./native.js";

/** What the skill switch needs from the seat's app-server client. */
export interface SkillSwitchHost {
  nativeWrite(method: NativeWriteMethod, params: NativeWriteParams): Promise<unknown>;
}

/** One skill `skills/list` listed: its path, and whether Codex reported it enabled. */
export interface ListedSkill { readonly path: string; readonly enabled: boolean }

export function skillSwitch(host: () => SkillSwitchHost) {
  /** The skill behind each extension row id the latest read issued. */
  const skills = new Map<string, ListedSkill>();

  async function act(req: NativeActRequest, _settle: (o: NativeSettlement) => void): Promise<{ status: "applied" }> {
    const enable = req.action === "extension-enable";
    const skill = skills.get(req.resourceId);
    if (!skill) throw new NativeRefused("the extension is not a skill this seat listed", "not-found");
    if (skill.enabled === enable) throw new NativeRefused(enable ? "the skill is already enabled" : "the skill is already disabled", "failed-precondition");
    let answer: unknown;
    try {
      answer = await host().nativeWrite("skills/config/write", { path: skill.path, enabled: enable });
    } catch (e) {
      if (e instanceof AppServerRpcError) throw new NativeRefused("Codex refused the skill setting", "failed-precondition");
      throw e;
    }
    if ((answer as { effectiveEnabled?: unknown } | undefined)?.effectiveEnabled !== enable) throw new Error("Codex answered the skill setting with another state");
    skills.set(req.resourceId, { ...skill, enabled: enable });
    return { status: "applied" };
  }

  return {
    act,
    /** Offer each skill row one extensions read listed the switch to the state it is not in. The
     *  skill lookup, by the row id each was read as, changes only through the returned commit, which
     *  runs once the lane admits the page. */
    listed(rows: NativeExtensionRow[], listedSkills: ReadonlyMap<string, ListedSkill>): () => void {
      const next = new Map<string, ListedSkill>();
      for (const row of rows) {
        const skill = listedSkills.get(row.id);
        if (row.category !== "skill" || !skill) continue;
        next.set(row.id, skill);
        row.actions = [{ action: skill.enabled ? "extension-disable" : "extension-enable", availability: "enabled" }];
      }
      return () => { for (const [id, skill] of next) skills.set(id, skill); };
    },
  };
}
