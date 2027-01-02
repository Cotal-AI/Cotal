import { setTimeout as wait } from "node:timers/promises";
import type { JsMsg } from "@nats-io/jetstream";
import { READER_MAX_REDELIVERIES } from "./endpoint-retired-reader.js";
import { ReadRulesUnavailable } from "./read-rules.js";

export class ReaderRulesWait {
  private readonly dropped = new Map<string, number>();
  private waiting = false;

  constructor(private readonly warn: (line: string) => void) {}

  private report(reader: string) {
    const count = this.dropped.get(reader);
    if (count === undefined) return;
    this.dropped.delete(reader);
    this.warn(`plane-3 reader: gave up ${count} entries while reader ${reader} was undecided`);
  }

  close() {
    for (const reader of this.dropped.keys()) this.report(reader);
  }

  async read(m: JsMsg, reader: string, mayAct: () => boolean, acl: () => string[] | undefined | Promise<string[] | undefined>) {
    while (mayAct()) {
      try {
        const allow = await acl();
        if (!mayAct()) return { handled: true } as const;
        this.resume();
        this.report(reader);
        return { allow };
      } catch (error) {
        if (!(error instanceof ReadRulesUnavailable)) throw error;
        if (!mayAct()) return { handled: true } as const;
        if (error.reader === "one") {
          this.resume();
          if ((m.info?.deliveryCount ?? 1) >= READER_MAX_REDELIVERIES) {
            m.term();
            const count = this.dropped.get(reader) ?? 0;
            this.dropped.set(reader, count + 1);
            if (!count) this.warn(`plane-3 reader: gave up the first entry for undecided reader ${reader}`);
          } else m.nak(2000);
          return { handled: true } as const;
        }
        if (!this.waiting) {
          this.waiting = true;
          const cause = error.cause;
          this.warn(`plane-3 reader: delivery waits for the whole space: ${cause instanceof Error ? cause.message : "policy unavailable"}`);
        }
        m.working();
        await wait(1000);
      }
    }
    return { handled: true } as const;
  }

  private resume() {
    if (!this.waiting) return;
    this.waiting = false;
    this.warn("plane-3 reader: delivery resumed");
  }
}
