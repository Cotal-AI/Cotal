import type { AgentSession } from "@earendil-works/pi-coding-agent";

export const PI_SKILL_SESSION = Symbol.for("cotal.pi.skill-session");

export type PiSkillGlobal = typeof globalThis & {
  [PI_SKILL_SESSION]?: (session: AgentSession, phase: "bind" | "prompt") => Promise<void> | undefined;
};

/** Use Pi's own SDK session before it expands a terminal prompt or a skill command. */
export function installPiSkillSession(Session: typeof AgentSession): void {
  if (typeof Session?.prototype?.prompt !== "function" || typeof Session.prototype.bindExtensions !== "function") return;
  const prompt = Session.prototype.prompt;
  const bind = Session.prototype.bindExtensions;
  const root = globalThis as PiSkillGlobal;
  Session.prototype.prompt = async function (text, options) {
    const settle = root[PI_SKILL_SESSION]?.(this, "prompt");
    if (settle) await settle;
    return prompt.call(this, text, options);
  };
  Session.prototype.bindExtensions = function (bindings) {
    root[PI_SKILL_SESSION]?.(this, "bind");
    return bind.call(this, bindings);
  };
}
