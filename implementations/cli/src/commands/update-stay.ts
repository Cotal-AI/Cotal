import { randomUUID } from "node:crypto";
import { findMesh, shellPath } from "@cotal-ai/workspace";
import type { ManagerAsker } from "@cotal-ai/workspace/control";
import { isValidSemver } from "../seed/paths.js";
import { compareSemver } from "../seed/reconcile.js";
import { controllerStackRecorded } from "./stack-down.js";
import { legacyStayLine } from "./update-legacy-cutover.js";

/** The first version in which an agent can be put to sleep and woken again. */
const SLEEP_SINCE = "0.239.0";
const NAMED_AGENTS = 8;

export interface RunningAgent {
  readonly name: string;
  readonly connector: string;
  /** What the Manager runs it in: a terminal of its own (`pty`), tmux and so on. */
  readonly runtime: string;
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
    const { name, agent, mode, status } = row as { name?: unknown; agent?: unknown; mode?: unknown; status?: unknown };
    if (typeof name !== "string" || !name) return undefined;
    if (status === "asleep") continue;
    if (status === "exited") ended.push(row);
    else running.push({ name, connector: typeof agent === "string" ? agent : "", runtime: typeof mode === "string" ? mode : "" });
  }
  return { running, ended };
}

/** What a Manager belongs to, which decides how a person restarts it. `remote`: its space signs in
 *  elsewhere, so this computer runs the Manager but not the stack. `recorded`: its folder holds the
 *  record that plain `cotal up` keeps of a stack. `unrecorded`: it holds none, as after `cotal up -f`,
 *  and `cotal down` takes no `--space` there. */
export type ManagerStack = "remote" | "recorded" | "unrecorded";

interface LocalManager {
  readonly space: string;
  readonly root: string;
}

export function managerStack(manager: LocalManager): ManagerStack {
  if (findMesh(manager.space)?.userAuth?.remote) return "remote";
  // The words for a stack without a record also hold where the record cannot be read.
  try { return controllerStackRecorded(manager.root) ? "recorded" : "unrecorded"; }
  catch { return "unrecorded"; }
}

/** The end of a sentence that tells a person how to restart a Manager. It ends the agents there. Command Prompt and
 *  Windows PowerShell quote a folder and join commands differently, so on Windows each command stands alone. */
export function restartStep(manager: LocalManager, stack: ManagerStack = managerStack(manager), platform: NodeJS.Platform = process.platform): string {
  const space = shellPath(manager.space);
  const [open, inFolder, next] = platform === "win32"
    ? [`open a terminal in ${manager.root}, run `, "", "`, then `"]
    : ["", `cd ${shellPath(manager.root)} && `, " && "];
  if (stack === "remote") return `${open}\`${inFolder}cotal manager restart --with-agents --yes --space ${space}\``;
  if (stack === "recorded") return `${open}\`${inFolder}cotal down --with-agents --yes --space ${space}${next}cotal up --space ${space}\``;
  return `${open}\`${inFolder}cotal down --with-agents --yes\`, then start it again the way you started it.`;
}

/** What a person reads about a Manager that the update does not move. */
export function keepsVersionLine(manager: LocalManager & { readonly instanceId: string }): string {
  return `Manager ${manager.instanceId} keeps its agents on the previous version and takes the installed version at its next restart. When their work is finished, restart from its recorded folder: ${restartStep(manager)}`;
}

/** The same where agents sleep for an update. `cotal down` leaves them asleep, and `--with-agents` would end them too.
 *  They wake once the Manager runs the installed version. Undefined in a space that signs in elsewhere, where no such
 *  step is known: {@link restartStep} ends the sleeping agents there. */
export function restartAsleepStep(manager: LocalManager, stack: ManagerStack = managerStack(manager)): string | undefined {
  const space = shellPath(manager.space);
  if (stack === "remote") return undefined;
  const inFolder = `cd ${shellPath(manager.root)} && `;
  if (stack === "recorded") return `\`${inFolder}cotal down --space ${space} && cotal up --space ${space}\`.`;
  return `\`${inFolder}cotal down\`, then start it again the way you started it and run \`cotal update\`.`;
}

/** The Manager an update leaves on its earlier version. */
export interface StayingManager extends LocalManager {
  readonly oldVersion: string;
  readonly targetVersion: string;
  readonly stack: ManagerStack;
  /** The space's agents sign in with a key on this computer. */
  readonly localKey: boolean;
  /** The Cotal that runs the update belongs to an app or a system package, not to npm. */
  readonly packaged: boolean;
}

/** Whether installing the earlier version again, then sleep, restart and wake, is known to keep every
 *  one of these agents with its conversation. The Manager can still refuse to put one to sleep. */
function canKeep(manager: StayingManager, running: readonly RunningAgent[], platform: NodeJS.Platform): boolean {
  return platform === "linux" && manager.stack === "recorded" && manager.localKey && !manager.packaged &&
    isValidSemver(manager.oldVersion) && compareSemver(manager.oldVersion, SLEEP_SINCE) >= 0 &&
    running.every(agent => agent.connector === "claude" && agent.runtime === "pty");
}

/** What a person reads when the list of agents could not be read. */
export function uncheckedAgentsLine(manager: StayingManager): string {
  return `${legacyStayLine(manager.space, manager.oldVersion)} The update could not check which agents are running on it, so it changed nothing there. Run \`cotal update\` again.`;
}

/** What a person reads when the Manager answered before the connectors were updated, and not after. `failure`
 *  is why it could not even be asked, such as a sign-in that failed. */
export function silentManagerLine(manager: LocalManager, failure?: string): string {
  return `The agent host for ${manager.space} ${failure === undefined ? "did not answer" : `could not be asked (${failure})`} when the update came to it, so it stays on its earlier version. Run \`cotal update\` again. To restart it instead, which ends its agents: ${restartStep(manager)}`;
}

/** Whether this sign-in may move the Manager. `unknown`: no definite answer came. */
export type MoveRight = "may" | "denied" | "unknown";

/** Ask whether this sign-in may move the Manager. In a space with sign-in the move needs the `admin` scope, and the
 *  broker alone can tell. So the update asks to take back a move that nobody began: that changes nothing, and it is
 *  refused where the move itself would be. Any other answer of the Manager shows that the request reached it. */
export async function moveRight(ask: ManagerAsker["ask"]): Promise<MoveRight> {
  const reply = await ask("abortPreservation", { attemptId: randomUUID() }, 10_000).catch(() => undefined);
  if (reply?.ok === false && reply.code === "permission-denied") return "denied";
  return reply?.ok === true || reply?.answered === true ? "may" : "unknown";
}

/** What a person reads when their sign-in may not move the Manager, or when that could not be checked. No agent was put
 *  to sleep for it. After `cotal update --self` the Manager still starts agents. `asleep`: an earlier update left agents
 *  asleep there. */
export function noMoveLines(manager: StayingManager, right: Exclude<MoveRight, "may">, startsAgents: boolean, asleep: boolean): string[] {
  const stay = legacyStayLine(manager.space, manager.oldVersion);
  if (right === "unknown") return [`${stay} It did not answer when the update asked whether it may move it, so the update changed nothing there. Run \`cotal update\` again.`];
  const effect = asleep
    ? startsAgents ? "" : " No new agent can start there until it restarts."
    : ` Its agents keep working${startsAgents ? "" : ", but no new agent can start there until it restarts"}.`;
  const keep = asleep ? restartAsleepStep(manager, manager.stack) : undefined;
  return [
    `${stay} Moving it needs the \`admin\` scope in this space, which your grant does not have.${effect}`,
    "To finish the update, whoever runs this space stores your grant again with `cotal auth grant` and `admin` added to its `--scope`. That replaces the whole grant, so they name its other fields as `cotal auth grants` shows them. Then run `cotal update` again.",
    keep
      ? `To restart it instead: ${keep} That wakes the agents an update had put to sleep. \`cotal down\` ends an agent that is not asleep.`
      : `To restart it instead, which ends its agents${asleep ? ", the sleeping ones too" : ""}: ${restartStep(manager, manager.stack)}`,
  ];
}

/** The agents that run on the Manager, by name. */
function runningOn(manager: StayingManager, running: readonly RunningAgent[]): string {
  const more = running.length - NAMED_AGENTS;
  const names = running.slice(0, NAMED_AGENTS).map(agent => agent.name).join(", ") + (more > 0 ? ` and ${more} more. \`cotal ps --space ${shellPath(manager.space)}\` lists them all` : "");
  return `${legacyStayLine(manager.space, manager.oldVersion)} Agents are running on it: ${names}. They keep working`;
}

/** What a person reads after `cotal update --self`, which puts no agent to sleep. The Manager is not asked then
 *  whether it could move: plain `cotal update` asks it, and prints the other steps where it can't. */
export function finishLaterLines(manager: StayingManager, running: readonly RunningAgent[]): string[] {
  return [
    `${runningOn(manager, running)}.`,
    `To finish the update, run \`cotal update --space ${shellPath(manager.space)}\`. It puts these agents to sleep, moves the agent host and wakes them in their conversations. Where it can't, it says why and what to do.`,
  ];
}

/** What a person reads when agents are running on the Manager. */
export function runningAgentsLines(manager: StayingManager, running: readonly RunningAgent[], platform: NodeJS.Platform = process.platform): string[] {
  const space = shellPath(manager.space);
  const inFolder = `cd ${shellPath(manager.root)} && `;
  const end = restartStep(manager, manager.stack);
  const stay = `${runningOn(manager, running)}, but no new agent can start there until it restarts.`;
  if (!canKeep(manager, running, platform)) return [stay, `To finish the update, restart it. This ends these agents: ${end}`];
  return [
    stay,
    "To finish the update and keep these agents with their conversations, run these commands in this order:",
    `  npm install -g cotal-ai@${manager.oldVersion}`,
    `  cotal sleep <name> --space ${space}   (for each of these agents)`,
    "    If it refuses an agent, it says why, and the agent keeps running. Let that agent finish or stop it before you go on: `cotal down` ends an agent that is not asleep.",
    `  npm install -g cotal-ai@${manager.targetVersion}`,
    `  ${inFolder}cotal down --space ${space} && cotal up --space ${space}`,
    `  cotal wake <name> --space ${space}   (for each of these agents)`,
    `To finish it without keeping them: ${end}`,
    "Next time, before you install a new version, run `cotal sleep <name>` for each running agent that `cotal ps` lists. Then install, run `cotal down` and `cotal up`, and wake each with `cotal wake <name>`.",
  ];
}
