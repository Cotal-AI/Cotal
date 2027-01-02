import { setTimeout as wait } from "node:timers/promises";

export type ReadRulesPosition = { readonly incarnation: string; readonly sequence: number };

/** A change with readSteps must not go live before its readers are decided. Otherwise an ordinary
 *  rule change could cause the delivery loop to give up entries that should still be delivered. */
export interface ReadRules {
  /** What the stored rules say about this reader now. Throws when the rules can't be read. */
  decide(reader: { owner: string; actor: string; lifecycleUid: string }): Promise<"by-list" | "denied" | "undecided">;
  readAt(position: ReadRulesPosition): Promise<boolean>;
}

/** The rules, or this reader's part of them, are unavailable right now. */
export class ReadRulesUnavailable extends Error {
  constructor(readonly reader: "one" | "all", cause?: unknown) {
    super("The current read ACL could not be verified; retry", { cause });
  }
}

export type ReadRuleOptions = { withoutRules: true };

export const CONFIRM_READ_RULES = "confirmReadRules";

export function readRulesPosition(value: unknown): ReadRulesPosition | undefined {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 2) return undefined;
  const { incarnation, sequence } = value as Partial<ReadRulesPosition>;
  if (typeof incarnation !== "string" || !incarnation || typeof sequence !== "number" || !Number.isSafeInteger(sequence) || sequence < 1) return undefined;
  return { incarnation, sequence };
}

/** Work stays here until its last effect on the old reading has been sent or dropped. */
export class ReadRulesWork {
  private readonly running = new Set<Promise<void>>();
  private linkEnd = 0;

  begin(): () => void {
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    this.running.add(done);
    return () => { this.running.delete(done); finish(); };
  }

  async waitForRunning(): Promise<boolean> {
    const timer = new AbortController();
    try {
      return await Promise.race([
        Promise.all([...this.running]).then(() => true),
        wait(10_000, false, { signal: timer.signal, ref: false }),
      ]);
    } finally { timer.abort(); }
  }

  link(expiresAt: string) {
    const expires = Date.parse(expiresAt);
    this.linkEnd = Math.max(this.linkEnd, Number.isFinite(expires) ? expires : Infinity);
  }

  linksEnd(): number { return this.linkEnd; }
}
