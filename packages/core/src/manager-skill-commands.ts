/** The Manager's skill commands. A module of its own, because the browser entry reads them through `endpoint-caller.ts`
 *  and `endpoint-grants.ts` reaches the Node transport. */
export const MANAGER_SKILL_COMMANDS = Object.freeze(["skill-packages", "add-skill-package", "agent-skills", "change-agent-skills"] as const);
/** Installs, updates or removes an agent app on the computer of the signed-in person who asks (SPEC 13.22). */
export const MANAGER_AGENT_APP_MANAGE_COMMAND = "agent-app-manage" as const;
/** Signs an agent app in or out, or gives it an API key, on the computer of the signed-in person who asks (SPEC 13.22). */
export const MANAGER_AGENT_APP_ACCOUNT_COMMAND = "agent-app-account" as const;
