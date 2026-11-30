import { randomUUID } from "node:crypto";

/** Transport-authenticated identity, never a field decoded from an app action. */
export type AgentAppRequester =
  | { readonly kind: "native"; readonly session: string }
  | { readonly kind: "manager"; readonly caller: string; readonly instance: string };

type Terminal = "succeeded" | "refused" | "failed" | "cancelled" | "expired" | "unknown";
export type OperationState = "running" | Terminal;
type Outcome<Row, Reason> = { readonly state: Terminal; readonly app?: Row; readonly reason?: Reason };
type CodeInput = { readonly valid: (code: string) => boolean; readonly send: (code: string) => boolean };
type Entry<Row, Event, Reason> = {
  key: string;
  app: Row;
  state: OperationState;
  reason?: Reason;
  events: { seq: number; event: Event }[];
  next: number;
  timer: ReturnType<typeof setTimeout>;
  controller: AbortController;
  stop?: "cancelled" | "expired";
  accept?: CodeInput;
  answered?: true;
};
export type OperationSnapshot<Row, Event, Reason> = {
  readonly operationId: string;
  readonly app: Row;
  readonly state: OperationState;
  readonly reason?: Reason;
  readonly events: readonly { readonly seq: number; readonly event: Event }[];
  readonly lostBefore?: number;
};

type OperationWork<Row, Event, Reason> = (work: {
  readonly signal: AbortSignal;
  event(event: Event): void;
  /** Supply a synchronous validator and writer bound to this operation's live child stdin. */
  acceptCode(input: CodeInput): void;
}) => Promise<Outcome<Row, Reason>>;

const scopeKey = (scope: AgentAppRequester) => scope.kind === "native"
  ? JSON.stringify([scope.kind, scope.session])
  : JSON.stringify([scope.kind, scope.caller, scope.instance]);

/** Process-local handles. A terminated operation keeps its final snapshot briefly, not its input. */
export class AgentAppOperations<Row, Event, Reason> {
  private readonly entries = new Map<string, Entry<Row, Event, Reason>>();

  constructor(private readonly retentionMs = 120_000, private readonly maxRetained = 32, private readonly maxEvents = 20) {}

  start(scope: AgentAppRequester, app: Row, timeoutMs: number, run: OperationWork<Row, Event, Reason>): OperationSnapshot<Row, Event, Reason> | undefined {
    // The caller also holds OS-level mutation admission across processes while `run` is unsettled.
    if ([...this.entries.values()].some(entry => entry.state === "running")) return undefined;
    for (const [oldId, old] of this.entries) {
      if (this.entries.size < this.maxRetained) break;
      clearTimeout(old.timer);
      this.entries.delete(oldId);
    }
    const id = randomUUID();
    const controller = new AbortController();
    const timer = setTimeout(() => this.stop(entry, "expired"), timeoutMs);
    timer.unref();
    const entry: Entry<Row, Event, Reason> = { key: scopeKey(scope), app, state: "running", events: [], next: 1, controller, timer };
    this.entries.set(id, entry);
    const finish = (outcome: Outcome<Row, Reason>) => {
      clearTimeout(entry.timer);
      entry.accept = undefined;
      // Cancellation requests termination, not rollback. Preserve success or uncertainty
      // reported by the worker, and hold admission until it settles.
      entry.state = outcome.state === "cancelled" ? entry.stop ?? "cancelled" : outcome.state;
      entry.app = outcome.app ?? entry.app;
      entry.reason = outcome.reason;
      entry.timer = setTimeout(() => this.entries.delete(id), this.retentionMs);
      entry.timer.unref();
    };
    void Promise.resolve().then(() => run({
      signal: controller.signal,
      event: event => {
        if (entry.stop || entry.state !== "running") return;
        entry.events.push({ seq: entry.next++, event });
        if (entry.events.length > this.maxEvents) entry.events.shift();
      },
      acceptCode: accept => {
        if (!entry.stop && !entry.accept && !entry.answered && entry.state === "running") entry.accept = accept;
      },
    })).then(finish, () => finish({ state: "unknown" }));
    return this.snapshot(id, entry, 0);
  }

  read(scope: AgentAppRequester, id: string, after = 0): OperationSnapshot<Row, Event, Reason> | undefined {
    const entry = this.owned(scope, id);
    return entry && this.snapshot(id, entry, after);
  }

  cancel(scope: AgentAppRequester, id: string): OperationSnapshot<Row, Event, Reason> | undefined {
    const entry = this.owned(scope, id);
    if (!entry) return undefined;
    this.stop(entry, "cancelled");
    return this.snapshot(id, entry, 0);
  }

  answer(scope: AgentAppRequester, id: string, code: string): boolean {
    const entry = this.owned(scope, id);
    if (!entry?.accept || entry.stop || entry.state !== "running") return false;
    const accept = entry.accept;
    if (typeof code !== "string" || code.length > 512 || /[\u0000-\u0020\u007f]/u.test(code)) return false;
    try {
      if (!accept.valid(code)) return false;
      // A failed write might still have partly delivered. Consume before writing, not after.
      entry.accept = undefined;
      entry.answered = true;
      return accept.send(code);
    } catch { return false; }
  }

  disconnect(scope: AgentAppRequester): void {
    const key = scopeKey(scope);
    for (const entry of this.entries.values()) if (entry.key === key) this.stop(entry, "cancelled");
  }

  private stop(entry: Entry<Row, Event, Reason>, state: "cancelled" | "expired"): void {
    if (entry.stop || entry.state !== "running") return;
    entry.stop = state;
    entry.accept = undefined;
    entry.controller.abort();
  }

  private owned(scope: AgentAppRequester, id: string): Entry<Row, Event, Reason> | undefined {
    const entry = this.entries.get(id);
    return entry?.key === scopeKey(scope) ? entry : undefined;
  }

  private snapshot(id: string, entry: Entry<Row, Event, Reason>, after: number): OperationSnapshot<Row, Event, Reason> {
    const first = entry.events[0]?.seq ?? entry.next;
    return { operationId: id, app: entry.app, state: entry.state,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      events: entry.events.filter(item => item.seq > after),
      ...(after < first - 1 ? { lostBefore: first } : {}),
    };
  }
}
