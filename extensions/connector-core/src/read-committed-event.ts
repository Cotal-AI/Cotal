import type { EventEmitter } from "node:events";
import type { ReadCommittedEvent } from "./agent-inbox-model.js";

const EMPTY_IDS = Object.freeze([]) as readonly string[];

function uniqueIds(ids: readonly string[], excluded: ReadonlySet<string> = new Set()): string[] {
  const seen = new Set(excluded);
  const unique: string[] = [];
  for (const id of ids) {
    if (id === "" || seen.has(id)) continue;
    seen.add(id);
    unique.push(id);
  }
  return unique;
}

/** Copy and freeze the payload for one read batch that just committed. */
export function readCommittedEvent(
  committedIds: readonly string[],
  handedOverIds: readonly string[],
): ReadCommittedEvent | undefined {
  const committed = uniqueIds(committedIds);
  const handedOver = uniqueIds(handedOverIds, new Set(committed));
  if (!committed.length && !handedOver.length) return undefined;
  return Object.freeze({
    committedIds: committed.length ? Object.freeze(committed) : EMPTY_IDS,
    handedOverIds: handedOver.length ? Object.freeze(handedOver) : EMPTY_IDS,
  });
}

/** Notify passive observers independently so one throwing listener cannot affect another or its caller. */
export function emitReadCommitted(emitter: EventEmitter, payload: ReadCommittedEvent): void {
  for (const listener of emitter.rawListeners("read-committed")) {
    try {
      const result: unknown = Reflect.apply(listener, emitter, [payload]);
      const then = result !== null && (typeof result === "object" || typeof result === "function")
        ? (result as { then?: unknown }).then : undefined;
      if (typeof then === "function") void Promise.resolve(result).catch(() => {});
    } catch { /* Passive observation cannot change the read. */ }
  }
}
