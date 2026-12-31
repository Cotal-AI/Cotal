import type { JetStreamManager, JsMsg } from "@nats-io/jetstream";
import { aclRetired } from "./acls.js";
import type { EndpointDurableBackstop } from "./endpoint-durable-backstop.js";
import { isJetStreamMissing } from "./jetstream-missing.js";
import { inboxStream } from "./subjects.js";
import type { Plane3Entry } from "./types.js";

export const READER_MAX_REDELIVERIES = 10;

export async function removeRetiredEntry(
  backstop: EndpointDurableBackstop, jsm: JetStreamManager, space: string,
  m: JsMsg, entry: Plane3Entry, owner: string, pr: { lifecycleUid: string }, redeliveries: number,
  mayAct: () => boolean, emit: (event: string, error: Error) => boolean,
  removeRetiredMemberRow: (channel: string, owner: string, lifecycleUid: string) => Promise<void>,
): Promise<boolean> {
  // RETIRED lifecycle: its exact ACL key carries retirement's tombstone, so no attempt can ever
  // deliver this entry. Drop it AND remove it from the store. Deferring it to the ceiling and
  // keeping it would make every reader that starts from a fresh cursor pay the same sweep again.
  // An ACL row that is merely absent proves nothing and still defers below.
  if (await aclRetired(await backstop.aclRegistry(), owner, pr.lifecycleUid)) {
    if (!mayAct()) return true;
    // Remove BEFORE the ack. The ack ends the reader's work on this entry, so acking first and
    // then failing the delete would keep the entry with nothing left to remove it. A failed delete
    // stays pending and retries, bounded by the same ceiling; an entry that is missing from the stream
    // is already removed (the broker answers a delete of a missing sequence with 10043).
    let failure: Error | undefined;
    try { await jsm.streams.deleteMessage(inboxStream(space), m.seq, false); }
    catch (e) { if (!isJetStreamMissing(e, 10043)) failure = e instanceof Error ? e : new Error(String(e)); }
    // FENCE AFTER THE DELETE, which is broker I/O. A daemon that stopped serving while it was in
    // flight leaves the entry to the holder: a term here would move the shared durable past an entry
    // the failed delete left stored, so the holder would never retry it.
    if (!mayAct()) return true;
    if (failure) {
      if (redeliveries >= READER_MAX_REDELIVERIES) {
        m.term();
        emit("error", new Error(`plane-3 reader: gave up removing entry ${m.seq} for retired lifecycle ${owner}.${pr.lifecycleUid} after ${redeliveries} redeliveries: ${failure.message}`));
        return true;
      }
      m.nak(2000);
      return true;
    }
    // The member row that addressed this entry is one a daemon left behind when it died between
    // its create and its post-write ACL read. It authorizes nothing, but fan-out copies
    // every later message on the channel into this inbox until it goes, and this reader then
    // removes each copy. Remove the row where that cost is paid, by its exact key, only when it
    // exists: a purge of an absent key would write a marker per dropped entry.
    if (entry.reason === "durable-channel") await removeRetiredMemberRow(entry.row ?? entry.channel, owner, pr.lifecycleUid);
    if (!mayAct()) return true;
    m.ack();
    return true;
  }
  return false;
}
