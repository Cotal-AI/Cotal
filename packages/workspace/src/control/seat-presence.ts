import { AmbiguousPeerError, DEV_OWNER, assertLifecycleToken, freshRelaySleepRefusal, resolvePeer, type Presence } from "@cotal-ai/core";
import { CommandFailure } from "../output.js";
import type { ManagerPin } from "./manager.js";

/** Resolve a live presence address before submitting any manager request. The hint grants no
 * authority. Keep its canonical name and incarnation with the instance selected for the mint.
 * With `instanceId`, a seat that manager holds is taken before a peer elsewhere with the same name. */
export function presenceSeat(roster: readonly Presence[], name: string, opts: { freshRelay?: boolean; includeAsleep?: boolean; space?: string; instanceId?: string } = {}): { instanceId: string; expectedSeat: NonNullable<ManagerPin["expectedSeat"]> } {
  const target = { agent: name };
  const live = roster.filter(p => p.status !== "offline" && (opts.freshRelay || opts.includeAsleep || p.status !== "asleep"));
  // Static/open manager rows expose the bare actor, while presence keys include its owner.
  const address = live.some(p => p.card.id === `${DEV_OWNER}.${name}`) ? `${DEV_OWNER}.${name}` : name;
  const held = opts.instanceId === undefined ? [] : live.filter(p => p.card.meta?.["ai.cotal.manager.instance"] === opts.instanceId);
  let peer: Presence | undefined;
  try { peer = resolvePeer(held, address) ?? resolvePeer(live, address); }
  catch (error) {
    if (error instanceof AmbiguousPeerError) throw new CommandFailure("refused", "TARGET_AMBIGUOUS", error.message, { target });
    throw new CommandFailure("refused", "USAGE_INVALID", error instanceof Error ? error.message : String(error), { target });
  }
  if (opts.freshRelay) {
    const refusal = freshRelaySleepRefusal(peer, peer?.card.name || name);
    if (refusal) throw new CommandFailure("refused", "LIFECYCLE_BLOCKED", refusal.message, {
      target: { ...target, space: opts.space }, native: { code: refusal.code, outcome: "not-executed" },
    });
  }
  if (!peer) throw new CommandFailure("refused", "TARGET_NOT_FOUND", `no managed agent "${name}" in live presence for this space`, { target });
  const instance = peer.card.meta?.["ai.cotal.manager.instance"];
  if (typeof instance !== "string" || !peer.lifecycleUid)
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `agent "${peer.card.name}" reports no holding manager instance or lifecycle`, { target });
  try {
    return { instanceId: assertLifecycleToken(instance, "holding manager instance"), expectedSeat: { name: peer.card.name, id: peer.card.id, lifecycleUid: assertLifecycleToken(peer.lifecycleUid, "seat lifecycle") } };
  } catch {
    throw new CommandFailure("refused", "TARGET_UNAVAILABLE", `agent "${peer.card.name}" reports an invalid holding manager instance or lifecycle`, { target });
  }
}
