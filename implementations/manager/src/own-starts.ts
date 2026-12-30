import { setTimeout as sleep } from "node:timers/promises";
import { lifecycleBlockedFrom, rejectionText, type ControlReply } from "@cotal-ai/core";
import { c, recordTeamStart } from "@cotal-ai/workspace";
import { RELEASED_RETRY_STEPS_MS } from "./released-adoption-retry.js";

/** The pauses before an agent whose name is still held is asked for again, about two minutes together. */
const NAME_RETRY_STEPS_MS = RELEASED_RETRY_STEPS_MS.slice(0, 6);

/** One agent the Manager starts by itself, from its roster, `--spawn` or a saved team. */
export interface OwnStart {
  /** What the person named it by. The reply can carry another name, the persona's own. */
  ref: string;
  /** Ask the Manager to start it. `name` is the mesh name an earlier try was refused for: with it, a name that is taken
   *  by now is refused instead of numbered, so nothing starts beside an agent the person started in between. */
  start(name?: string): Promise<ControlReply>;
  started(name: string): string;
  refused(error: string | undefined): string;
  /** Told of every answer, also of a refusal after which it is asked for again. */
  answered?(reply: ControlReply): void;
  /** It joins before the next one starts, so several heavy agents do not start at once. */
  stagger: boolean;
}

/** Keep the answer for agent `name` of launch `runId`, so `cotal team show` can say why the agent is missing. A record that
 *  can't be written stops no agent. */
export function keepTeamStart(root: string, runId: string, name: string, reply: ControlReply): void {
  try { recordTeamStart(root, runId, name, reply.ok ? undefined : reply.error || "the manager gave no reason"); }
  catch (error) { console.error(c.dim(`  the start of ${name} could not be recorded for \`cotal team show ${runId}\`: ${rejectionText(error)}`)); }
}

/** The mesh name and the retirement a start was refused for. Only the Manager's check of the name says it, before it reserves
 *  or mints anything, so nothing was started and asking again repeats nothing. */
function heldBy(reply: ControlReply): { name: string; opId: string } | undefined {
  const blocked = reply.ok ? undefined : lifecycleBlockedFrom(reply);
  const name = (reply.data as { heldName?: unknown } | undefined)?.heldName;
  return blocked?.blockedOp === "retirement" && blocked.remedy === "retry" && blocked.opId !== undefined && typeof name === "string"
    ? { name, opId: blocked.opId } : undefined;
}

/** Start the Manager's own agents one after another. A refused one is logged and the others still start.
 *
 *  A Manager that starts again soon after a stop with its agents is still retiring them, so their names are held for a
 *  moment. Such an agent is asked for again after the others, each time as a new start, until its name is free or the pauses
 *  are used up. Any other answer ends that, and so does another agent that had the name in between. */
export async function startOwnAgents(
  starts: readonly OwnStart[],
  waitForPresence: (name: string) => Promise<boolean>,
  pauses: readonly number[] = NAME_RETRY_STEPS_MS,
): Promise<void> {
  interface Waiting { entry: OwnStart; name: string; opId: string; error: string | undefined }
  const own = new Set<string>();
  let joining: string | undefined;
  /** One try. The answer is what to wait for, or nothing when the entry is settled and logged. */
  const ask = async (entry: OwnStart, before?: Waiting): Promise<Waiting | undefined> => {
    if (joining !== undefined) {
      const name = joining;
      joining = undefined;
      console.log(c.dim(await waitForPresence(name) ? `  ${name} joined; starting next` : `  ${name} still starting; continuing`));
    }
    // Two entries can share one persona, and the second is numbered beside the first as ever.
    const reply = await entry.start(before && !own.has(before.name) ? before.name : undefined);
    entry.answered?.(reply);
    const held = heldBy(reply);
    if (held && (!before || before.opId === held.opId)) return { entry, ...held, error: reply.error };
    if (!reply.ok) console.error(c.red(`✗ ${entry.refused(reply.error)}`));
    else {
      const name = (reply.data as { name?: string } | undefined)?.name ?? entry.ref;
      own.add(name);
      console.log(entry.started(name));
      if (entry.stagger) joining = name;
    }
    return undefined;
  };
  let waiting: Waiting[] = [];
  for (const entry of starts) {
    const held = await ask(entry);
    if (!held) continue;
    waiting.push(held);
    console.log(c.dim(`• ${entry.ref}: the agent that had this name before is still being retired; it starts once the name is free`));
  }
  for (const pause of pauses) {
    if (!waiting.length) return;
    // The pause must not keep a Manager that stops from exiting.
    await sleep(pause, undefined, { ref: false });
    const again = waiting;
    waiting = [];
    for (const before of again) {
      const held = await ask(before.entry, before);
      if (held) waiting.push(held);
    }
  }
  for (const { entry, error } of waiting)
    console.error(c.red(`✗ ${entry.refused(error)}`) + c.dim(`\n  ${entry.ref} was not started. Once this log says that the name is free, start this Manager again, and it starts ${entry.ref} with it.`));
}
