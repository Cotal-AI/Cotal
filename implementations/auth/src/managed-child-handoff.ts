import type { KV } from "@nats-io/kv";
import { canonicalJson, contractDigest, isCasLoss } from "@cotal-ai/core";

/** Prepare one exact child before checking live authority. An incomplete handoff is never resumed. */
export async function authorizeChildHandoff(kv: KV, space: string, served: string, child: unknown,
  confirmLive?: () => Promise<boolean>): Promise<boolean> {
  const key = contractDigest([space, served]).slice(7);
  const prepared = `agentlinkchildprepared.${key}`;
  const admitted = `agentlinkchildadmitted.${key}`;
  const row = canonicalJson({ v: 1, space, served, childDigest: contractDigest(child) });
  const bytes = new TextEncoder().encode(row);
  const existing = async () => {
    const [intent, result] = await Promise.all([kv.get(prepared), kv.get(admitted)]);
    const matches = (entry: Awaited<ReturnType<KV["get"]>>) => entry?.operation === "PUT" && new TextDecoder().decode(entry.value) === row;
    return matches(intent) && matches(result);
  };
  if (!confirmLive) return existing();
  try {
    await kv.put(prepared, bytes, { previousSeq: 0 });
  } catch (error) {
    if (!isCasLoss(error)) return false;
    return existing();
  }
  // The prepared child is fixed before the authority observation. Only this call can finalize it.
  try { if (!await confirmLive()) return false; }
  catch { return false; }
  try {
    await kv.put(admitted, bytes, { previousSeq: 0 });
    return true;
  } catch { return false; }
}
