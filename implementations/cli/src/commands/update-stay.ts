import { shellPath } from "@cotal-ai/workspace";
import { compareSemver } from "../seed/reconcile.js";
import { legacyStayLine } from "./update-legacy-cutover.js";

/** The first version in which an agent can be put to sleep and woken again. */
const SLEEP_SINCE = "0.239.0";
const NAMED_AGENTS = 8;

interface RunningAgent {
  readonly name: string;
  readonly connector: string;
}

/** A Manager's agents, as its own list shows them. */
export interface ListedAgents {
  readonly running: readonly RunningAgent[];
  /** The rows of agents whose process has ended. */
  readonly ended: readonly unknown[];
}

/**
 * Read which agents of a Manager have a process, from its reply to `ps`. Undefined when the list is
 * missing or a row in it cannot be read: such a reply never means that no agent runs.
 *
 * A state this version does not know counts as running. An agent held asleep is in neither list. It
 * has no process, and a new Manager holds it as the old one did.
 */
export function listedAgents(rows: unknown): ListedAgents | undefined {
  if (!Array.isArray(rows)) return undefined;
  const running: RunningAgent[] = [];
  const ended: unknown[] = [];
  for (const row of rows as unknown[]) {
    if (!row || typeof row !== "object") return undefined;
    const { name, agent, status } = row as { name?: unknown; agent?: unknown; status?: unknown };
    if (typeof name !== "string" || !name) return undefined;
    if (status === "asleep") continue;
    if (status === "exited") ended.push(row);
    else running.push({ name, connector: typeof agent === "string" ? agent : "" });
  }
  return { running, ended };
}

/** The Manager an update leaves on its earlier version. */
export interface StayingManager {
  readonly space: string;
  readonly root: string;
  readonly oldVersion: string;
  readonly targetVersion: string;
  /** Its space signs in elsewhere, so this computer runs the Manager but not the stack. */
  readonly remote: boolean;
}

/** What a person reads when the list of agents could not be read. */
export function uncheckedAgentsLine(manager: StayingManager): string {
  return `${legacyStayLine(manager.space, manager.oldVersion)} The update could not check which agents are running on it, so it changed nothing there. Run \`cotal update\` again.`;
}

/** What a person reads when agents are running on the Manager. */
export function runningAgentsLines(manager: StayingManager, running: readonly RunningAgent[], platform: NodeJS.Platform = process.platform): string[] {
  const more = running.length - NAMED_AGENTS;
  const names = running.slice(0, NAMED_AGENTS).map(agent => agent.name).join(", ") + (more > 0 ? ` and ${more} more` : "");
  const space = shellPath(manager.space);
  const inFolder = `cd ${shellPath(manager.root)} && `;
  const end = manager.remote
    ? `${inFolder}cotal manager restart --with-agents --yes --space ${space}`
    : `${inFolder}cotal down --with-agents --yes --space ${space} && cotal up --space ${space}`;
  const stay = `${legacyStayLine(manager.space, manager.oldVersion)} Agents are running on it: ${names}. They keep working, but no new agent can start there until it restarts.`;
  // Sleep and wake across a version change is known to keep the conversation for these agents only.
  const keeps = platform === "linux" && !manager.remote && compareSemver(manager.oldVersion, SLEEP_SINCE) >= 0 && running.every(agent => agent.connector === "claude");
  if (!keeps) return [stay, `To finish the update, restart it. This ends these agents: \`${end}\``];
  return [
    stay,
    "To finish the update and keep these agents with their conversations, run these commands in this order:",
    `  npm install -g cotal-ai@${manager.oldVersion}`,
    `  cotal sleep <name> --space ${space}   (for each of these agents)`,
    `  npm install -g cotal-ai@${manager.targetVersion}`,
    `  ${inFolder}cotal down --yes --space ${space} && cotal up --space ${space}`,
    `  cotal wake <name> --space ${space}   (for each of these agents)`,
    `To finish it without keeping them: \`${end}\``,
    "Next time, before you install a new version, run `cotal sleep <name>` for each running agent that `cotal ps` lists. Then install, run `cotal down` and `cotal up`, and wake each with `cotal wake <name>`.",
  ];
}
