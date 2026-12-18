import { PubHeaders } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";

export const isTagAttemptId = (id: unknown): id is string => typeof id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id);

export function tagAppendHeaders(stream: string, attemptId: string, seq: number, previousId?: string) {
  const h = headers();
  h.set(PubHeaders.ExpectedStreamHdr, stream);
  h.set(PubHeaders.ExpectedLastSubjectSequenceHdr, String(seq));
  if (previousId !== undefined) h.set(PubHeaders.ExpectedLastMsgIdHdr, previousId);
  h.set(PubHeaders.MsgIdHdr, attemptId);
  return h;
}
