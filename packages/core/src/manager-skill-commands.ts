/** The Manager's skill commands. A module of its own, because the browser entry reads them through `endpoint-caller.ts`
 *  and `endpoint-grants.ts` reaches the Node transport. */
export const MANAGER_SKILL_COMMANDS = Object.freeze(["skill-packages", "add-skill-package", "agent-skills", "change-agent-skills"] as const);
