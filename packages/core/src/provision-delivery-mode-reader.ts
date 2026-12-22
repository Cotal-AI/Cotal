import { recordsBucket } from "./endpoint-records.js";

/** A delivery issuer's read of the space's plugin channel record: one leader read and its own reply
 *  inbox. `MSG.GET` carries the key in the request body, so for at most 60 seconds this credential can
 *  read any key of the space's records bucket. */
export function deliveryModeReaderPermissions(space: string, connId: string): { pub: { allow: string[] }; sub: { allow: string[] } } {
  return {
    pub: { allow: [`$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}`] },
    sub: { allow: [`_INBOX_${connId}.>`] },
  };
}
