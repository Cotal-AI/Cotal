import { HarnessError, type JcodeClient } from "@1jehuang/jcode-sdk";
import { SteerRefused, type DisplayedRun, type SteerDispatcher, type SteerPending, type SteerSettled } from "@cotal-ai/connector-core";

export type SteerClient = Pick<JcodeClient, "request" | "supports"> & {
  on?: JcodeClient["on"];
  softInterruptWithId?: (sessionId: string, content: string, options?: { clientId?: string; urgent?: boolean }) => Promise<void>;
  cancelSoftInterruptsById?: (sessionId: string, clientIds: string[]) => Promise<{ cancelled: string[]; notQueued: string[] }>;
};

export interface JcodeSteerTarget {
  readonly threadId: string;
  readonly runId: string;
}

export interface JcodeSteerHost {
  readonly client?: SteerClient;
  readonly sessionId?: string;
  readonly turnActive?: boolean;
  readonly hostRun?: boolean;
  readonly reconnecting?: boolean;
  readonly stopping?: boolean;
  readonly eventsArmed?: boolean;
  readonly openRun?: () => JcodeSteerTarget | undefined;
}

export interface JcodeSteerController {
  readonly dispatcher: SteerDispatcher<JcodeSteerTarget>;
  watch(client: SteerClient | undefined): void;
  retract(opts?: { runId?: string }): Promise<void>;
  cancelById(steerId: string): Promise<boolean>;
}

const PRE_QUEUE_REFUSALS = new Set(["invalid_request", "unknown_session", "unknown_request", "unsupported_version"]);
const STEER_ID_PREFIX = "cotal-steer-";

/** Queue a soft interrupt tagged with `clientId`, using the SDK method when present or the protocol-v1 frame. */
export async function softInterruptWithId(
  client: SteerClient,
  sessionId: string,
  content: string,
  options: { clientId?: string; urgent?: boolean } = {},
): Promise<void> {
  if (typeof client.softInterruptWithId === "function") {
    await client.softInterruptWithId(sessionId, content, options);
    return;
  }
  const request = {
    req: "soft_interrupt",
    session_id: sessionId,
    content,
    urgent: options.urgent ?? false,
    ...(options.clientId !== undefined ? { client_id: options.clientId } : {}),
  };
  const frame = (await client.request(request as unknown as Parameters<JcodeClient["request"]>[0])) as unknown as Record<string, unknown>;
  if (frame.ev === "error") throw new HarnessError(String(frame.code ?? "internal"), String(frame.message ?? "soft interrupt refused"));
  if (frame.ev !== "ok") throw new HarnessError("unexpected_reply", `expected ok, got ${String(frame.ev)}`);
}

/** Retract specific queued soft interrupts by `client_id`, decided atomically against injection. */
export async function cancelSoftInterruptsById(
  client: SteerClient,
  sessionId: string,
  clientIds: string[],
): Promise<{ cancelled: string[]; notQueued: string[] }> {
  if (typeof client.cancelSoftInterruptsById === "function") {
    return client.cancelSoftInterruptsById(sessionId, clientIds);
  }
  const request = { req: "cancel_soft_interrupts", session_id: sessionId, client_ids: clientIds };
  const frame = (await client.request(request as unknown as Parameters<JcodeClient["request"]>[0])) as unknown as Record<string, unknown>;
  if (frame.ev === "error") throw new HarnessError(String(frame.code ?? "internal"), String(frame.message ?? "cancel soft interrupts refused"));
  if (frame.ev !== "soft_interrupts_cancelled") {
    throw new HarnessError("unexpected_reply", `expected soft_interrupts_cancelled, got ${String(frame.ev)}`);
  }
  const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  return { cancelled: list(frame.cancelled), notQueued: list(frame.not_queued) };
}

interface PendingEntry {
  readonly clientId: string;
  readonly client: SteerClient;
  readonly sessionId: string;
  readonly runId: string;
  readonly promise: Promise<SteerSettled>;
  state: "queued" | "appended" | "dropped" | "unknown";
  settle(value: SteerSettled): void;
  fail(error: Error): void;
}

interface SteerLedger {
  readonly pending: Map<string, PendingEntry>;
  readonly retracting: Map<string, PendingEntry>;
  readonly ambiguous: Map<string, { client: SteerClient; sessionId: string }>;
}

function makePendingEntry(clientId: string, client: SteerClient, sessionId: string, runId: string): PendingEntry {
  let resolve!: (value: SteerSettled) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<SteerSettled>((res, rej) => { resolve = res; reject = rej; });
  promise.catch(() => {});
  const entry: PendingEntry = {
    clientId,
    client,
    sessionId,
    runId,
    promise,
    state: "queued",
    settle(value) {
      if (entry.state !== "queued") return;
      entry.state = value.outcome;
      resolve(value);
    },
    fail(error) {
      if (entry.state !== "queued") return;
      entry.state = "unknown";
      reject(error);
    },
  };
  return entry;
}

function applyInjectedEvent(ledger: SteerLedger, client: SteerClient, event: unknown): void {
  if (!event || typeof event !== "object") return;
  const raw = event as { session_id?: unknown; client_ids?: unknown; point?: unknown };
  if (typeof raw.session_id !== "string" || !Array.isArray(raw.client_ids)) return;
  for (const id of raw.client_ids) {
    if (typeof id !== "string") continue;
    ledger.ambiguous.delete(id);
    const entry = ledger.pending.get(id) ?? ledger.retracting.get(id);
    if (!entry || entry.client !== client || entry.sessionId !== raw.session_id) continue;
    ledger.pending.delete(id);
    ledger.retracting.delete(id);
    if (raw.point === "turn_start") entry.fail(new Error("soft interrupt started a new turn instead of joining the target run"));
    else entry.settle({ outcome: "appended" });
  }
}

async function retractMatching(
  ledger: SteerLedger,
  filter: (e: { client: SteerClient; sessionId: string; runId?: string }) => boolean,
): Promise<void> {
  const byPair = new Map<SteerClient, Map<string, { entries: PendingEntry[]; ids: string[] }>>();
  const bucket = (client: SteerClient, sessionId: string) => {
    let bySession = byPair.get(client);
    if (!bySession) { bySession = new Map(); byPair.set(client, bySession); }
    let b = bySession.get(sessionId);
    if (!b) { b = { entries: [], ids: [] }; bySession.set(sessionId, b); }
    return b;
  };
  for (const [id, entry] of ledger.pending) {
    if (!filter(entry)) continue;
    ledger.pending.delete(id);
    ledger.retracting.set(id, entry);
    const b = bucket(entry.client, entry.sessionId);
    b.entries.push(entry);
    b.ids.push(id);
  }
  for (const [id, item] of ledger.ambiguous) {
    if (!filter(item)) continue;
    ledger.ambiguous.delete(id);
    bucket(item.client, item.sessionId).ids.push(id);
  }
  for (const [client, bySession] of byPair) {
    for (const [sessionId, { entries, ids }] of bySession) {
      if (!ids.length) continue;
      try {
        const { cancelled } = await cancelSoftInterruptsById(client, sessionId, ids);
        const dropped = new Set(cancelled);
        for (const entry of entries) {
          ledger.retracting.delete(entry.clientId);
          if (dropped.has(entry.clientId)) entry.settle({ outcome: "dropped" });
          else entry.fail(new Error("Jcode reported the soft interrupt was not queued without an injection event"));
        }
      } catch (error) {
        const failure = error instanceof Error ? error : new Error(String(error));
        for (const entry of entries) {
          ledger.retracting.delete(entry.clientId);
          entry.fail(failure);
        }
      }
    }
  }
}

function failClosedClient(ledger: SteerLedger, client: SteerClient): void {
  const closed = new Error("Jcode Harness connection closed while the steer waited in the queue");
  for (const [id, entry] of ledger.pending) if (entry.client === client) { ledger.pending.delete(id); entry.fail(closed); }
  for (const [id, entry] of ledger.retracting) if (entry.client === client) { ledger.retracting.delete(id); entry.fail(closed); }
  for (const [id, item] of ledger.ambiguous) if (item.client === client) ledger.ambiguous.delete(id);
}

async function cancelSingleSteer(ledger: SteerLedger, host: JcodeSteerHost, steerId: string): Promise<boolean> {
  const clientId = `${STEER_ID_PREFIX}${steerId}`;
  const entry = ledger.pending.get(clientId);
  const client = entry?.client ?? host.client;
  const sessionId = entry?.sessionId ?? host.sessionId;
  if (!client || !sessionId) return false;
  if (entry) { ledger.pending.delete(clientId); ledger.retracting.set(clientId, entry); }
  try {
    const { cancelled } = await cancelSoftInterruptsById(client, sessionId, [clientId]);
    const didCancel = cancelled.includes(clientId);
    if (entry) {
      ledger.retracting.delete(clientId);
      if (didCancel) entry.settle({ outcome: "dropped" });
      else entry.fail(new Error("Jcode reported the soft interrupt was not queued without an injection event"));
    }
    return didCancel;
  } catch (error) {
    if (entry) {
      ledger.retracting.delete(clientId);
      entry.fail(error instanceof Error ? error : new Error(String(error)));
    }
    throw error;
  }
}

/** Build the Jcode seat's owner `steer` controller over tagged soft interrupts and per-id cancellation. */
export function createJcodeSteer(host: JcodeSteerHost): JcodeSteerController {
  const watched = new WeakSet<object>();
  const ledger: SteerLedger = { pending: new Map(), retracting: new Map(), ambiguous: new Map() };

  const watch = (client: SteerClient | undefined): void => {
    if (!client || watched.has(client) || typeof client.on !== "function") return;
    watched.add(client);
    client.on("soft_interrupt_injected" as Parameters<JcodeClient["on"]>[0], (ev: unknown) => applyInjectedEvent(ledger, client, ev));
    client.on("turn_done", (ev: unknown) => {
      const sid = (ev as { session_id?: unknown } | null)?.session_id;
      if (typeof sid === "string") void retractMatching(ledger, (e) => e.client === client && e.sessionId === sid);
    });
    client.on("close", () => failClosedClient(ledger, client));
  };

  const dispatcher: SteerDispatcher<JcodeSteerTarget> = {
    reach: "tool-boundary",
    as: "user",
    unsupported: () => {
      if (host.eventsArmed === false) return "this Jcode seat publishes no activity, so no run is displayed for a steer to name";
      if (!host.client) return "Jcode's session is not ready";
      if (typeof host.client.supports !== "function" || !host.client.supports("soft_interrupt_ids")) {
        return "this Jcode bridge does not support tagged soft interrupts";
      }
      return undefined;
    },
    steerTarget(run: DisplayedRun): JcodeSteerTarget {
      const open = host.openRun?.();
      if (!open) throw new SteerRefused("no run is open");
      if (open.threadId !== run.threadId || open.runId !== run.runId) throw new SteerRefused("the run open now is another one");
      if (!host.client || host.reconnecting || host.stopping || host.sessionId !== open.threadId) {
        throw new SteerRefused("Jcode runs another session now");
      }
      if (!host.turnActive && !host.hostRun) throw new SteerRefused("no turn is running");
      return open;
    },
    async steer(target, { id, text }): Promise<void | SteerPending> {
      const client = host.client;
      const sessionId = host.sessionId;
      if (!client || host.reconnecting || host.stopping || sessionId !== target.threadId) {
        throw new SteerRefused("Jcode runs another session now");
      }
      if ((!host.turnActive && !host.hostRun) || host.openRun?.()?.runId !== target.runId) {
        throw new SteerRefused("the target run is not open");
      }
      watch(client);
      const clientId = `${STEER_ID_PREFIX}${id}`;
      const entry = makePendingEntry(clientId, client, sessionId, target.runId);
      ledger.pending.set(clientId, entry);
      try {
        await softInterruptWithId(client, sessionId, text, { clientId, urgent: false });
      } catch (error) {
        ledger.pending.delete(clientId);
        if (error instanceof HarnessError && PRE_QUEUE_REFUSALS.has(error.code)) throw new SteerRefused(error.message);
        if (host.client === client && !host.reconnecting) ledger.ambiguous.set(clientId, { client, sessionId });
        throw error;
      }
      return entry.state === "appended" ? undefined : { pending: entry.promise };
    },
  };

  return {
    dispatcher,
    watch,
    retract: (opts) => retractMatching(ledger, (e) => (opts?.runId ? e.runId === opts.runId : e.client === host.client && e.sessionId === host.sessionId)),
    cancelById: (steerId) => cancelSingleSteer(ledger, host, steerId),
  };
}
