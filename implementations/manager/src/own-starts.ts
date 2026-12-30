import { setTimeout as sleep } from "node:timers/promises";
import { lifecycleBlockedFrom, rejectionText, type ControlReply, type MeshLaunchAgent, type MeshLaunchSpec } from "@cotal-ai/core";
import { c, recordTeamStart } from "@cotal-ai/workspace";
import { launchAgentToStartOpts, materializePersona, personaMaterialized } from "./launch.js";
import { RELEASED_RETRY_STEPS_MS } from "./released-adoption-retry.js";
import type { SpawnHooks, StartAgentOpts } from "./seat-types.js";

/** The pauses before an agent whose name is still held is asked for again, about two minutes together. */
const NAME_RETRY_STEPS_MS = RELEASED_RETRY_STEPS_MS.slice(0, 6);

/** One agent the Manager starts by itself, from its roster, `--spawn` or a saved team. */
export interface OwnStart {
  /** What the person named it by. The reply can carry another name, the persona's own. */
  ref: string;
  /** The owner it is started for. Another owner is not told that its name waits. */
  owner?: string;
  /** Ask the Manager to start it. `name` is the mesh name an earlier try was refused for: with it, a name that is taken
   *  by now is refused instead of numbered, so nothing starts beside an agent the person started in between. A start that
   *  waits for an agent outside this Manager to leave the name tells `onNameHeld` who has it. */
  start(name: string | undefined, onNameHeld: NonNullable<SpawnHooks["onNameHeld"]>): Promise<ControlReply>;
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

/** An agent of a saved team. Its declared name is never numbered. Someone ordered the first start of a launch, and an agent
 *  whose tab was closed just before can still be on the mesh then, so that start waits until it has left. A Manager that
 *  starts again with the same launch does not wait: nobody ordered it, and the person may have closed that tab for good. */
export function teamStart(root: string, launch: Pick<MeshLaunchSpec, "runId" | "owner">, agent: MeshLaunchAgent, startAgent: (opts: StartAgentOpts, hooks: SpawnHooks | undefined) => Promise<ControlReply>): OwnStart {
  const first = !personaMaterialized(root, launch.runId, agent.name);
  return {
    ref: agent.name, owner: launch.owner, stagger: true,
    start: async (_name, onNameHeld) => {
      let configPath: string;
      try { configPath = materializePersona(root, launch.runId, agent); }
      catch (e) { return { ok: false, error: rejectionText(e) }; }
      return startAgent(launchAgentToStartOpts(agent, configPath, launch.owner, launch.runId), first ? { onNameHeld } : undefined);
    },
    started: (name) => c.green(`✓ launched ${name}`) + c.dim(` (${agent.agent})`), refused: (error) => `${agent.name}: ${error}`,
    answered: (reply) => keepTeamStart(root, launch.runId, agent.name, reply),
  };
}

/** The mesh name and the retirement a start was refused for. Only the Manager's check of the name says it, before it reserves
 *  or mints anything, so nothing was started and asking again repeats nothing. */
function retiring(reply: ControlReply): { name: string; by: string } | undefined {
  const blocked = reply.ok ? undefined : lifecycleBlockedFrom(reply);
  const name = (reply.data as { heldName?: unknown } | undefined)?.heldName;
  return blocked?.blockedOp === "retirement" && blocked.remedy === "retry" && blocked.opId !== undefined && typeof name === "string"
    ? { name, by: blocked.opId } : undefined;
}

/** Start the Manager's own agents one after another. A refused one is logged and the others still start.
 *
 *  A Manager that starts again soon after a stop with its agents is still retiring them, so their names are held for a
 *  moment. An agent outside this Manager can hold one too ({@link teamStart}). Such a start is asked for again after the
 *  others, each time as a new start, until its name is free or the pauses are used up. Any other answer ends that, and so does
 *  another agent that had the name in between.
 *
 *  `waitingNames` holds the names that are waited for, each with its owner, so a stop by name can say that the agent still
 *  comes ({@link ManagerConfig.waitingStarts}). */
export async function startOwnAgents(
  starts: readonly OwnStart[],
  waitForPresence: (name: string) => Promise<boolean>,
  pauses: readonly number[] = NAME_RETRY_STEPS_MS,
  waitingNames: Map<string, string | undefined> = new Map(),
): Promise<void> {
  /** `by` is the retirement or the agent on the mesh that holds the name. */
  interface Waiting { entry: OwnStart; name: string; by: string; onMesh: boolean; error: string | undefined }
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
    const holder: { id: string | undefined } = { id: undefined };
    const reply = await entry.start(before && !own.has(before.name) ? before.name : undefined, (id) => { holder.id = id; });
    entry.answered?.(reply);
    const onMesh = !reply.ok && holder.id !== undefined, held = onMesh ? { name: entry.ref, by: holder.id! } : retiring(reply);
    if (held && (!before || before.by === held.by)) return { entry, ...held, onMesh, error: reply.error };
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
    waitingNames.set(held.name, entry.owner);
    console.log(c.dim(held.onMesh ? `• ${entry.ref}: another agent on the mesh still has this name; it starts once that agent has left`
      : `• ${entry.ref}: the agent that had this name before is still being retired; it starts once the name is free`));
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
      else waitingNames.delete(before.name);
    }
  }
  for (const { entry, name, error, onMesh } of waiting) {
    waitingNames.delete(name);
    console.error(c.red(`✗ ${entry.refused(error)}`) + c.dim(`\n  ${entry.ref} was not started. ${onMesh ? "Close the other agent that has this name, then" : "Once this log says that the name is free,"} start this Manager again, and it starts ${entry.ref} with it.`));
  }
}
