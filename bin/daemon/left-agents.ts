import { homedir } from "node:os";
import { join } from "node:path";
import { writeSecretFileAtomic } from "@cotal-ai/core";
import { loadRemoteManagerInstanceId } from "@cotal-ai/manager/remote-authority";
import { seatsLeftBy, stopSeatsOf } from "@cotal-ai/seat";
import type { Live } from "./manager.js";
import { readManagerCleanup } from "./manager-cleanup.js";
import { HostedManagerRefusal } from "./manager-hosted-ops.js";
import { daemonManagerRoot } from "./manager-root.js";

/** The custody root of every hosted Manager. It never receives `COTAL_SEAT_ROOT`. */
const seatRoot = (): string => join(homedir(), ".cotal", "seats");

/** The Manager instances this home names for a space. An identity file that can't be read is an error: whose agents to look for isn't known then. */
function instancesOf(home: string, space: string, known?: string): Set<string> {
  let recorded: string | undefined;
  try { recorded = readManagerCleanup(home, space)?.instanceId; } catch { /* A damaged cleanup record has a way out of its own. */ }
  const all = [known, recorded, loadRemoteManagerInstanceId(daemonManagerRoot(space, home), space)];
  return new Set(all.filter(id => id !== undefined));
}

/** Whether agents of this space may run although no Manager holds them. Only Linux keeps an agent running without its Manager. */
export async function agentsLeftIn(home: string, space: string): Promise<boolean> {
  if (process.platform !== "linux") return false;
  try {
    const { running, unread } = await seatsLeftBy(seatRoot(), space, instancesOf(home, space));
    return running.length > 0 || unread.length > 0;
  } catch { return true; }
}

/** Why the agents of a space aren't known to have ended, and what to do. */
export interface AgentsLeft { reason: string; next: string }
const passedOver = new Set<string>();

/** End the agents that this space's Managers left running for a next start, once there is none. Answers nothing where all have ended. */
export async function endAgentsLeftIn(home: string, space: string, known?: string): Promise<AgentsLeft | undefined> {
  if (process.platform !== "linux") return undefined;
  const again = `retry \`cotal daemon service-disconnect --space ${space}\``;
  try {
    const { running, unread, passedOver: gone } = await stopSeatsOf(seatRoot(), space, instancesOf(home, space, known));
    for (const file of gone) if (!passedOver.has(file)) {
      passedOver.add(file);
      console.error(`daemon: passed over the agent record ${file}: it can't be read, and nothing listens for it`);
    }
    if (running.length) return { reason: `${running.length === 1 ? "1 agent of this space is" : `${running.length} agents of this space are`} still running`, next: again };
    if (unread.length) return { reason: `Cotal couldn't read ${unread[0]}, so it can't tell whether an agent of this space still runs`, next: `make that file readable or restart this computer, then ${again}` };
    return undefined;
  } catch { return { reason: "Cotal couldn't check whether agents of this space still run", next: again }; }
}

/** The rest of a removal is done, and only the space's agents aren't known to have ended. */
export class AgentsStillRun extends HostedManagerRefusal {}

/** Keep a removal open for its agents alone. `unregistered`: the space is known to have forgotten this computer's Manager, so another try asks it nothing. */
export function leftUnfinished(l: Live, { reason, next }: AgentsLeft, unregistered: boolean, refuse: (l: Live, reason: string, next: string) => unknown, command: (text: string) => string): never {
  l.view = { ...l.view, registrationCleanup: "pending", ...(unregistered ? { agentsLeft: true as const } : {}) };
  refuse(l, reason, next);
  throw new AgentsStillRun("MANAGER_UNAVAILABLE", reason, command(next));
}

/** The registration that a removal without the server leaves is still recorded, and so is its instance, by which the agents are found again. */
export function reopenCleanup(home: string, space: string, save: (record: NonNullable<ReturnType<typeof readManagerCleanup>>) => void): boolean {
  let record: ReturnType<typeof readManagerCleanup>;
  try { record = readManagerCleanup(home, space); } catch { return false; }
  if (!record?.instanceId) return false;
  save({ ...record, phase: "pending" });
  return true;
}

/** A Manager that a failed removal left running goes on hosting its space, which was turned on again. */
export function stayHosted(l: Live, intent: string, observe: (l: Live) => void): void {
  l.leaveFailed = undefined;
  l.stopping = false;
  writeSecretFileAtomic(intent, JSON.stringify({ v: 1, space: l.view.space }));
  observe(l);
}
