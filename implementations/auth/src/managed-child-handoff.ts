import type { KV } from "@nats-io/kv";
import { canonicalJson, contractDigest, isCasLoss } from "@cotal-ai/core";

const handoffRow = (space: string, served: string, child: unknown): string =>
  canonicalJson({ v: 1, space, served, childDigest: contractDigest(child) });

/** What one start has handed off. `none`: no step of any handoff is recorded. `exact`: this child's own handoff was
 *  admitted. `consumed`: it was used up for a grant. A store that cannot be read throws, so `none` is always a read. */
export async function readChildHandoff(kv: KV, space: string, served: string, child: unknown): Promise<{ none: boolean; exact: boolean; consumed: boolean }> {
  const key = contractDigest([space, served]).slice(7), row = handoffRow(space, served, child);
  const [prepared, admitted, released, consumed] = await Promise.all(
    ["prepared", "admitted", "released", "consumed"].map(step => kv.get(`agentlinkchild${step}.${key}`)));
  const matches = (entry: typeof prepared) => entry?.operation === "PUT" && new TextDecoder().decode(entry.value) === row;
  return { none: !prepared && !admitted && !released && !consumed, exact: matches(prepared) && matches(released), consumed: !!consumed };
}

/** Prepare one exact child before checking live authority. An incomplete handoff is never resumed. */
export async function authorizeChildHandoff(kv: KV, space: string, served: string, child: unknown,
  confirmLive: () => Promise<boolean>): Promise<boolean> {
  const key = contractDigest([space, served]).slice(7);
  const prepared = `agentlinkchildprepared.${key}`;
  const admitted = `agentlinkchildadmitted.${key}`;
  const released = `agentlinkchildreleased.${key}`;
  const bytes = new TextEncoder().encode(handoffRow(space, served, child));
  try {
    await kv.put(prepared, bytes, { previousSeq: 0 });
  } catch (error) {
    if (!isCasLoss(error)) return false;
    return (await readChildHandoff(kv, space, served, child)).exact;
  }
  // The prepared child is fixed before the authority observation. Only this call can finalize it.
  try { if (!await confirmLive()) return false; }
  catch { return false; }
  try {
    await kv.put(admitted, bytes, { previousSeq: 0 });
    // The admission write is provisional. The fresh read after it is the entitlement cut:
    // a close before that read wins; a close after it does not cancel this exact child.
    if (!await confirmLive()) return false;
    await kv.put(released, bytes, { previousSeq: 0 });
    return true;
  } catch { return false; }
}

/** Burn one admitted start before making a grant. A crash can strand it, never duplicate it. */
export async function consumeChildHandoff(kv: KV, space: string, served: string): Promise<boolean> {
  const key = contractDigest([space, served]).slice(7);
  const released = await kv.get(`agentlinkchildreleased.${key}`);
  if (released?.operation !== "PUT") return false;
  try {
    await kv.put(`agentlinkchildconsumed.${key}`, released.value, { previousSeq: 0 });
    return true;
  } catch (error) {
    if (isCasLoss(error)) return false;
    throw error;
  }
}

export async function childHandoffWasConsumed(kv: KV, space: string, served: string): Promise<boolean> {
  const key = contractDigest([space, served]).slice(7);
  return (await kv.get(`agentlinkchildconsumed.${key}`)) !== null;
}
