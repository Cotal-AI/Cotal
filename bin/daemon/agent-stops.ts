/**
 * An account's orders to stop an agent on this computer.
 *
 * An order comes in the answer to a request that this computer's own key signed. It names one agent: its space, its lifecycle
 * and when it started. The service finds that agent itself, and Stop takes the route that it takes for the desktop app.
 *
 * - An order runs at most once. Its id is saved and flushed before Stop is sent, and nothing runs when that save fails. Where
 *   nobody knows whether it was carried out, also after a restart of the service, the answer is `not-confirmed`.
 * - An order has a fixed time. It counts from before the request that brought the order, and after it nothing is sent.
 * - The answer goes with each heartbeat until that time is over.
 * - An order that can't be read is left alone. No word of an order reaches a log.
 */
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mkSecretDir, writeSecretFileAtomic } from "@cotal-ai/core";
import { CommandFailure, isCommandFailure } from "@cotal-ai/workspace";
import { flushRecord } from "./own-file.js";

export const AGENT_STOP_CAPABILITY = "agent-stop-v1";
export const AGENT_STOPS_RECORD = "agent-stops.json";
/** The most orders in one answer, answers in one heartbeat, and orders that the record keeps. */
const ORDERS_MAX = 16, ACKS_MAX = 32, KEPT_MAX = 256;
/** No order lives longer. */
const ORDER_MAX_MS = 600_000;

const OUTCOMES = ["stopped", "not-found", "manager-not-running", "refused", "not-confirmed"] as const;
export type StopOutcome = (typeof OUTCOMES)[number];
export interface StopAck { readonly orderId: string; readonly outcome: StopOutcome }
/** Which start of an agent is meant. `current` refuses once the order's time is over. */
export interface StopOrder { readonly startedAt: string; current(): void }

/** When a request went out, on both clocks: one stands still while the computer sleeps, and the other can be set. */
export interface Asked { readonly mono: number; readonly wall: number }
export const askedNow = (): Asked => ({ mono: performance.now(), wall: Date.now() });
const since = (asked: Asked): number => Math.max(performance.now() - asked.mono, Date.now() - asked.wall);

/** The agent's Manager does not answer on this computer, so nothing was sent. */
export class ManagerSilent extends CommandFailure {}

/** Looks at the agent once more right before a request leaves. When that refuses, nothing is sent, and `found` says why. */
export function lastLook(look: () => Promise<unknown>) {
  let why: unknown;
  return { found: () => why, journal: { async beforeSubmit() { try { await look(); } catch (error) { why = error; throw error; } }, accepted() {} } };
}

interface ReadOrder { readonly orderId: string; readonly spaceId: string; readonly lifecycleUid: string; readonly startedAt: string; readonly ms: number }
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 128 && !/[\u0000-\u001f\u007f]/.test(value);

/** The orders in an answer that can be read. */
export function readStopOrders(raw: unknown): ReadOrder[] {
  if (!Array.isArray(raw)) return [];
  return raw.slice(0, ORDERS_MAX).flatMap((row: Record<string, unknown> | null) => {
    const { orderId, spaceId, lifecycleUid, startedAt, remainingSeconds: left } = row ?? {};
    if (typeof orderId !== "string" || !UUID.test(orderId) || !text(spaceId) || !text(lifecycleUid) || !text(startedAt) || !Number.isFinite(Date.parse(startedAt))
      || !Number.isSafeInteger(left) || Number(left) < 1 || Number(left) * 1_000 > ORDER_MAX_MS) return [];
    return [{ orderId, spaceId, lifecycleUid, startedAt, ms: Number(left) * 1_000 }];
  });
}

/** One order as the record keeps it. Without an outcome it was about to run. */
interface Entry { readonly orderId: string; readonly until: number; outcome?: StopOutcome }

/** The saved orders. Undefined where the record is there and can't be used. */
function readRecord(file: string): Entry[] | undefined {
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as { v?: unknown; kind?: unknown; orders?: unknown } | null;
    const usable = raw?.v === 1 && raw.kind === "cotal-agent-stops" && Array.isArray(raw.orders) && raw.orders.every((entry: Partial<Entry> | null) =>
      typeof entry?.orderId === "string" && Number.isFinite(entry.until) && (entry.outcome === undefined || OUTCOMES.includes(entry.outcome)));
    return usable ? raw.orders as Entry[] : undefined;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : undefined; }
}

interface Orders { readonly file: string; readonly entries: Map<string, Entry>; unsureUntil?: number; unsaved?: true }

/** What a failed Stop says about the agent. Only a proved refusal says that nothing was done. */
function outcomeOf(error: unknown): StopOutcome {
  if (!isCommandFailure(error) || error.outcome !== "refused") return "not-confirmed";
  return error instanceof ManagerSilent ? "manager-not-running" : error.code === "TARGET_NOT_FOUND" ? "not-found" : "refused";
}

/** One signed-in account: its key and the folder that keeps its records. */
export interface StopAccount { readonly key: string; readonly dir: string }

export function createAgentStops({ stop, spaces, log }: {
  readonly stop: (space: string, lifecycleUid: string, order: StopOrder) => Promise<void>;
  /** The account's own spaces on this computer, each name with its catalog id. */
  readonly spaces: (owner: string) => ReadonlyMap<string, string>;
  readonly log: (line: string) => void;
}) {
  const accounts = new Map<string, Orders>();
  /** Another service has taken over, or this one ends. The record belongs to the other one then, and no Stop leaves here. */
  let handedOver = false;
  /** Takes in what the file holds. An order without an outcome was running when its service ended. */
  const load = (orders: Orders): void => {
    const saved = readRecord(orders.file);
    for (const entry of saved ?? []) if (!orders.entries.has(entry.orderId)) orders.entries.set(entry.orderId, { ...entry, outcome: entry.outcome ?? "not-confirmed" });
    if (saved) return;
    // Without the record nobody knows which orders ran. It stays until every order from before is over.
    log("daemon: this computer's record of Stop orders from the account can't be read, so it carries none out for ten minutes");
    orders.unsureUntil = performance.now() + ORDER_MAX_MS;
  };
  const ordersOf = ({ dir }: StopAccount): Orders => {
    let orders = accounts.get(dir);
    if (!orders) { orders = { file: join(dir, AGENT_STOPS_RECORD), entries: new Map() }; accounts.set(dir, orders); load(orders); }
    if (orders.unsureUntil !== undefined && performance.now() >= orders.unsureUntil) delete orders.unsureUntil;
    return orders;
  };
  const save = (orders: Orders): boolean => {
    if (handedOver || orders.unsureUntil !== undefined) return false;
    for (const orderId of [...orders.entries.keys()].slice(0, -KEPT_MAX)) orders.entries.delete(orderId);
    // The helper flushes too, but ignores a failed folder flush; flushRecord here makes that one fail the save.
    try { mkSecretDir(dirname(orders.file)); writeSecretFileAtomic(orders.file, JSON.stringify({ v: 1, kind: "cotal-agent-stops", orders: [...orders.entries.values()] })); flushRecord(orders.file); }
    catch {
      if (!orders.unsaved) log("daemon: could not save a Stop order from the account, so it does not run");
      orders.unsaved = true;
      return false;
    }
    delete orders.unsaved;
    return true;
  };
  async function run(orders: Orders, entry: Entry, space: string, { lifecycleUid, startedAt, ms }: ReadOrder, asked: Asked): Promise<void> {
    const current = () => {
      if (handedOver) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "Another service has taken over this computer's Stop orders.");
      if (since(asked) >= ms) throw new CommandFailure("refused", "TARGET_UNAVAILABLE", "The time of this Stop order is over.");
    };
    try { await stop(space, lifecycleUid, { startedAt, current }); entry.outcome = "stopped"; }
    catch (error) { entry.outcome = outcomeOf(error); }
    save(orders);
    log(`daemon: the account asked to stop an agent in ${space}: ${entry.outcome}`);
  }
  return {
    /** Takes the orders of one answer. Only the caller knows that the answer was for this computer's key. */
    offer(account: StopAccount, raw: unknown, asked: Asked): void {
      const read = readStopOrders(raw);
      if (!read.length || handedOver) return;
      const orders = ordersOf(account);
      let held: ReadonlyMap<string, string>;
      // Without this computer's own list of spaces nobody can check an order. It comes again with the next answer.
      try { held = spaces(account.key); } catch { return; }
      for (const order of read) {
        const left = order.ms - since(asked);
        if (orders.entries.has(order.orderId) || left <= 0) continue;
        const space = [...held].find(([, id]) => id === order.spaceId)?.[0];
        const entry: Entry = { orderId: order.orderId, until: Date.now() + left, ...(orders.unsureUntil !== undefined ? { outcome: "not-confirmed" } : space === undefined ? { outcome: "refused" } : {}) };
        orders.entries.set(entry.orderId, entry);
        if (orders.unsureUntil !== undefined) continue;
        if (!save(orders)) orders.entries.delete(entry.orderId);
        else if (space !== undefined) void run(orders, entry, space, order, asked);
      }
    },
    /** The answers that the account can still take. */
    acks(account: StopAccount): StopAck[] {
      return [...ordersOf(account).entries.values()].flatMap(({ orderId, until, outcome }) => outcome && until > Date.now() ? [{ orderId, outcome }] : []).slice(-ACKS_MAX);
    },
    /** From here on another service may run. A Stop that has left goes on, and only this service learns how it ended. */
    pause(): void { handedOver = true; },
    /** This service goes on after all. It keeps what the other one wrote and saves what ended in between. */
    resume(): void {
      handedOver = false;
      for (const orders of accounts.values()) { load(orders); if (orders.entries.size) save(orders); }
    },
  };
}

export type AgentStops = ReturnType<typeof createAgentStops>;
