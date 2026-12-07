import { isCasLoss } from "./endpoint-records.js";
import type { JetStreamClient } from "@nats-io/jetstream";
import { dmAddressFenceSubject, dmStream } from "./subjects.js";

/** An issuer creates this non-message marker for a fresh approved lifecycle. A positive broker
 * sequence is the only revision an offline send accepts. The issuer persists it with the address. */
export async function openDmAddressFence(js: JetStreamClient, space: string, owner: string, actor: string, uid: string): Promise<number> {
  const ack = await js.publish(dmAddressFenceSubject(space, owner, actor, uid), "active", {
    expect: { streamName: dmStream(space), lastSubjectSequence: 0 },
  });
  return ack.seq;
}

/** Invalidate outstanding send proofs before retiring or replacing the binding. The issuer does
 * not release the name on an unknown result. A new approval must use a fresh lifecycle UID. */
export async function closeDmAddressFence(js: JetStreamClient, space: string, owner: string, actor: string, uid: string, sequence: number): Promise<void> {
  if (!Number.isSafeInteger(sequence) || sequence <= 0) throw new Error("a DM address fence requires its active revision");
  try {
    await js.publish(dmAddressFenceSubject(space, owner, actor, uid), "closed", {
      expect: { streamName: dmStream(space), lastSubjectSequence: sequence },
    });
  } catch (error) {
    // A definitive comparison loss proves sends pinned to this exact revision cannot land. That
    // includes retry after a lost close acknowledgement. A timeout or denial proves no such thing.
    if (!isCasLoss(error)) throw error;
  }
}
