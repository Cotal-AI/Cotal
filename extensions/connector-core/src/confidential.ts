import { inspect } from "node:util";

const REDACTED = "[redacted]";

/** A value that must never reach a log, an error, a reply or a record. Printing, string conversion,
 *  JSON and `util.inspect` all give `[redacted]`. The one way out is {@link Confidential.reveal},
 *  called where the value is handed to the native writer. */
export class Confidential<T> {
  readonly #value: T;
  constructor(value: T) {
    this.#value = value;
  }
  reveal(): T {
    return this.#value;
  }
  toString(): string {
    return REDACTED;
  }
  toJSON(): string {
    return REDACTED;
  }
  [inspect.custom](): string {
    return REDACTED;
  }
}
