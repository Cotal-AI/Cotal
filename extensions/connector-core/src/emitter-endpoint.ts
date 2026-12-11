import type { Part } from "@cotal-ai/core";

/**
 * The endpoint surface the emitter needs, declared STRUCTURALLY rather than as `CotalEndpoint`.
 *
 * Not for testability as an end in itself — for a specific one. A cell that needs a live broker to
 * exercise the duplicate-ack halt cannot be written at all before a broker exists, and a cell that
 * re-implements `encodedSize` is measuring a copy. This interface is the exact set of methods the
 * emitter calls, so a cell substitutes an instrument and the production path substitutes the real
 * endpoint, and neither one is a re-implementation of the other.
 */
export interface EmitterEndpoint {
  readonly principal: { owner: string; actor: string };
  readonly actorIsEphemeral: boolean;
  eventPayloadLimit?(): Promise<number | null>;
  publishEventPayload?(o: { parts: Part[]; id: string; expectedLastSubjectSeq: number }, retry?: boolean): Promise<{ ack: { seq: number; duplicate: boolean } }>;
  /** The broker's live `max_payload`. Throws when not connected — never guesses a default. */
  readonly maxPayload: number;
  /** The single-replica preflight. The emitter calls this at startup, before anything can publish. */
  assertExpectationSemantics(): Promise<void>;
  encodedSize(o: { channel: string; parts: Part[]; id: string; expectedLastSubjectSeq: number; expectedLastMsgId?: string }): number;
  multicastExpecting(o: {
    channel: string;
    parts: Part[];
    id: string;
    expectedLastSubjectSeq: number;
    expectedLastMsgId?: string;
  }): Promise<{ ack: { seq: number; duplicate: boolean } }>;
  /** The newest messages of a channel this credential may read, oldest first. Used only to tell
   *  whether a refused retry's frame is the newest one on the event channel. */
  channelHistoryPage?(channel: string, o: { limit: number }): Promise<{ items: { id: string }[] }>;
}
