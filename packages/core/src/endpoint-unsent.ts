/** Errors that ended a call before its command was published, among them those that carry no outcome. Kept beside the
 *  errors: some are not this package's, and an outcome on one would change what the call does to recover from it. */
const unsent = new WeakSet<object>();

const isObject = (e: unknown): e is object => typeof e === "object" && e !== null;

/** Note that `e` ends a call whose command was not published. */
export function noteUnsent(e: unknown): void { if (isObject(e)) unsent.add(e); }

/** Whether `e` ended a call before its command was published, as far as that was noted. */
export const wasUnsent = (e: unknown): boolean => isObject(e) && unsent.has(e);
