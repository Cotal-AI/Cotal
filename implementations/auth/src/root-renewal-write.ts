import { epAuthBucket } from "@cotal-ai/core";
import { registryStores, type LifecycleRegistry } from "./lifecycle-registry.js";

const DAY_MS = 24 * 60 * 60 * 1000;
// Leave room for clock error and delayed broker delivery beyond the 1 s attempt budget.
// The broker does not enforce this margin or cancel a publish when the host stops waiting.
const MIN_REMAINING_MS = 60_000;
const MAX_REMAINING_MS = 30 * DAY_MS;
export const ROOT_RENEWAL_BUDGET_MS = 1_000;

/** Check the window again at dispatch, not just when the authenticated use starts. */
export function rootRenewalDue(exp: number, now: number): boolean {
  const remaining = exp - now;
  return remaining > MIN_REMAINING_MS && remaining <= MAX_REMAINING_MS;
}

/** The same auth stream holds the native gate, root, and (for services) endpoint gate.
 * A missing or ambiguous acknowledgement stops the attempt. Never resend a publish. */
export async function publishRootRenewalStep(reg: LifecycleRegistry, key: string, value: Uint8Array, revision: number,
  expectedSequence: number | undefined, deadline: number, predecessorExpiresAt: number): Promise<number | undefined> {
  const timeout = Math.floor(deadline - performance.now());
  if (timeout <= 0 || !rootRenewalDue(predecessorExpiresAt, Date.now())) return undefined;
  const { js, space } = registryStores(reg), bucket = epAuthBucket(space);
  const ack = await js.publish(`$KV.${bucket}.${key}`, value, {
    timeout, retries: 1,
    expect: { streamName: `KV_${bucket}`, lastSubjectSequence: revision, lastSequence: expectedSequence },
  });
  return ack.stream === `KV_${bucket}` && !ack.duplicate && Number.isSafeInteger(ack.seq) && ack.seq > revision ? ack.seq : undefined;
}
