import type { EventEmitter } from "node:events";
import type { ReadCommittedEvent } from "./agent-inbox-model.js";

const EMPTY_IDS = Object.freeze([]) as readonly string[];

/** Copy and freeze the payload for one read batch that just committed. */
export function readCommittedEvent(
  committedIds: readonly string[],
  handedOverIds: readonly string[],
): ReadCommittedEvent {
  return Object.freeze({
    committedIds: committedIds.length ? Object.freeze([...committedIds]) : EMPTY_IDS,
    handedOverIds: handedOverIds.length ? Object.freeze([...handedOverIds]) : EMPTY_IDS,
  });
}

/** Notify passive observers independently so one throwing listener cannot affect another or its caller. */
export function emitReadCommitted(emitter: EventEmitter, payload: ReadCommittedEvent): void {
  for (const listener of emitter.rawListeners("read-committed")) {
    try { Reflect.apply(listener, emitter, [payload]); } catch { /* Passive observation cannot change the read. */ }
  }
}
