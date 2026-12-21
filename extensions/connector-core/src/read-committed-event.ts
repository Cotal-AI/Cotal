import type { EventEmitter } from "node:events";
import type { ReadCommittedEvent } from "./agent-inbox-model.js";

const EMPTY_IDS = Object.freeze([]) as readonly string[];

/** Build the immutable payload for one read disposition that just committed. */
export function readCommittedEvent(kind: "committed" | "handed-over", id: string): ReadCommittedEvent {
  const ids = Object.freeze([id]);
  return Object.freeze(kind === "committed"
    ? { committedIds: ids, handedOverIds: EMPTY_IDS }
    : { committedIds: EMPTY_IDS, handedOverIds: ids });
}

/** Notify passive observers independently so one throwing listener cannot affect another or its caller. */
export function emitReadCommitted(emitter: EventEmitter, payload: ReadCommittedEvent): void {
  for (const listener of emitter.rawListeners("read-committed")) {
    try { Reflect.apply(listener, emitter, [payload]); } catch { /* Passive observation cannot change the read. */ }
  }
}
