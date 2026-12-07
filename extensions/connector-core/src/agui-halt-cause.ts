/** The stable cause of a refused frame, independent of its first-attempt or retry wording. */
export const haltCause = new WeakMap<Error, string>();

/** An unchanged retry's diagnostic: `null` is silent, a count is a short summary. */
export const haltRetryReport = new WeakMap<Error, number | null>();
