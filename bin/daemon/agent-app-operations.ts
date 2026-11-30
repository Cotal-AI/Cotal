import { randomUUID } from "node:crypto";

/** Transport-authenticated identity, never a field decoded from an app action. */
export type AgentAppRequester =
  | { readonly kind: "native"; readonly session: string }
  | { readonly kind: "manager"; readonly caller: string; readonly instance: string };

type Terminal = "succeeded" | "refused" | "failed" | "cancelled" | "expired" | "unknown";
export type OperationState = "running" | Terminal;
type Outcome<Row, Reason, Result> = { readonly state: Terminal; readonly app?: Row; readonly reason?: Reason; readonly result?: Result };
type CodeInput = { readonly valid: (code: string) => boolean; readonly send: (code: string) => boolean };
type Entry<Row, Event, Reason, Result> = {
  key: string;
  app: Row;
  state: OperationState;
  reason?: Reason;
  result?: Result;
  events: { seq: number; event: Event }[];
  next: number;
  timer: ReturnType<typeof setTimeout>;
  controller: AbortController;
  stop?: "cancelled" | "expired";
  approval?: { seq: number; event: Event; expiresAt: number; timer: ReturnType<typeof setTimeout> };
  accept?: CodeInput;
  challenged?: true;
};
export type OperationSnapshot<Row, Event, Reason, Result = never> = {
  readonly operationId: string;
  readonly app: Row;
  readonly state: OperationState;
  readonly reason?: Reason;
  readonly result?: Result;
  readonly events: readonly { readonly seq: number; readonly event: Event }[];
  readonly lostBefore?: number;
};

type OperationWork<Row, Event, Reason, Result> = (work: {
  readonly signal: AbortSignal;
  event(event: Event): void;
  /** Challenge data lives beside the event log, never in its retained ring. */
  approval(event: Event, expiresAt: number, answer?: CodeInput): void;
}) => Promise<Outcome<Row, Reason, Result>>;

const scopeKey = (scope: AgentAppRequester) => scope.kind === "native"
  ? JSON.stringify([scope.kind, scope.session])
  : JSON.stringify([scope.kind, scope.caller, scope.instance]);

/** Process-local handles. A terminated operation keeps its final snapshot briefly, not its input. */
export class AgentAppOperations<Row, Event, Reason, Result = never> {
  private readonly entries = new Map<string, Entry<Row, Event, Reason, Result>>();

  constructor(private readonly retentionMs = 120_000, private readonly maxRetained = 32, private readonly maxEvents = 20) {}

  start(scope: AgentAppRequester, app: Row, timeoutMs: number, run: OperationWork<Row, Event, Reason, Result>): OperationSnapshot<Row, Event, Reason, Result> | undefined {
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
    const entry: Entry<Row, Event, Reason, Result> = { key: scopeKey(scope), app, state: "running", events: [], next: 1, controller, timer };
    this.entries.set(id, entry);
    const finish = (outcome: Outcome<Row, Reason, Result>) => {
      clearTimeout(entry.timer);
      clearApproval(entry);
      // Cancellation requests termination, not rollback. Preserve success or uncertainty
      // reported by the worker, and hold admission until it settles.
      entry.state = outcome.state === "cancelled" ? entry.stop ?? "cancelled" : outcome.state;
      entry.app = outcome.app ?? entry.app;
      entry.reason = outcome.reason;
      entry.result = outcome.result;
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
      approval: (event, expiresAt, answer) => {
        const delay = expiresAt - Date.now();
        if (entry.stop || entry.state !== "running" || entry.challenged || !Number.isSafeInteger(expiresAt) || delay <= 0 || delay > timeoutMs) return;
        const timer = setTimeout(() => clearApproval(entry), delay);
        timer.unref();
        entry.approval = { seq: entry.next++, event, expiresAt, timer };
        entry.accept = answer;
        entry.challenged = true;
      },
    })).then(finish, () => finish({ state: "unknown" }));
    return this.snapshot(id, entry, 0);
  }

  read(scope: AgentAppRequester, id: string, after = 0): OperationSnapshot<Row, Event, Reason, Result> | undefined {
    const entry = this.owned(scope, id);
    return entry && this.snapshot(id, entry, after);
  }

  cancel(scope: AgentAppRequester, id: string): OperationSnapshot<Row, Event, Reason, Result> | undefined {
    const entry = this.owned(scope, id);
    if (!entry) return undefined;
    this.stop(entry, "cancelled");
    return this.snapshot(id, entry, 0);
  }

  answer(scope: AgentAppRequester, id: string, code: string): boolean {
    const entry = this.owned(scope, id);
    if (!entry?.accept || entry.stop || entry.state !== "running") return false;
    if (this.approvalExpired(entry)) return false;
    const accept = entry.accept;
    if (typeof code !== "string" || code.length > 512 || /[\u0000-\u0020\u007f]/u.test(code)) return false;
    try {
      if (!accept.valid(code)) return false;
      // A failed write might still have partly delivered. Consume before writing, not after.
      clearApproval(entry);
      return accept.send(code);
    } catch { return false; }
  }

  disconnect(scope: AgentAppRequester): void {
    const key = scopeKey(scope);
    for (const entry of this.entries.values()) if (entry.key === key) this.stop(entry, "cancelled");
  }

  private stop(entry: Entry<Row, Event, Reason, Result>, state: "cancelled" | "expired"): void {
    if (entry.stop || entry.state !== "running") return;
    entry.stop = state;
    clearApproval(entry);
    entry.controller.abort();
  }

  private owned(scope: AgentAppRequester, id: string): Entry<Row, Event, Reason, Result> | undefined {
    const entry = this.entries.get(id);
    return entry?.key === scopeKey(scope) ? entry : undefined;
  }

  private snapshot(id: string, entry: Entry<Row, Event, Reason, Result>, after: number): OperationSnapshot<Row, Event, Reason, Result> {
    this.approvalExpired(entry);
    const live = entry.approval;
    const window = live
      ? [...entry.events, { seq: live.seq, event: live.event }].sort((a, b) => a.seq - b.seq)
      : entry.events;
    const first = window[0]?.seq ?? entry.next;
    return { operationId: id, app: entry.app, state: entry.state,
      ...(entry.reason === undefined ? {} : { reason: entry.reason }),
      ...(entry.result === undefined ? {} : { result: entry.result }),
      events: window.filter(item => item.seq > after),
      ...(after < first - 1 ? { lostBefore: first } : {}),
    };
  }

  private approvalExpired(entry: Entry<Row, Event, Reason, Result>): boolean {
    if (!entry.approval || entry.approval.expiresAt > Date.now()) return false;
    clearApproval(entry);
    return true;
  }
}

function clearApproval<Row, Event, Reason, Result>(entry: Entry<Row, Event, Reason, Result>): void {
  if (entry.approval) clearTimeout(entry.approval.timer);
  entry.approval = undefined;
  entry.accept = undefined;
}
