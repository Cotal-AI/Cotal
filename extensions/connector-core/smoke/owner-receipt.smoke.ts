/**
 * The owner of an agent's connection settles a delivered copy only on a receipt it can match to a
 * reference it issued itself, on the port that is current, once. The logic never holds the broker's
 * handle, so a reference it builds itself, or one from a port the owner retired, acknowledges
 * nothing. An acknowledgement that throws while a reconnect has the endpoint unbound waits for the
 * bind, as the inbox's did: it is made once the bind is back, reported failed if it still cannot be
 * made, and dropped on stop. One that throws while bound is reported at once.
 *
 * The endpoint is an event emitter standing in for CotalEndpoint, and each copy's acknowledgement
 * is recorded, so "acknowledges nothing" is observed rather than inferred. No broker is needed.
 *
 * Run: pnpm smoke:owner-receipt
 */
import { EventEmitter } from "node:events";
import type { CotalEndpoint, CotalMessage, Delivery, MessageMeta } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { AgentOwner } from "../src/agent-owner.js";
import type { DeliveryRef, Inbound, LogicPort } from "../src/agent-port.js";

const { check, finish } = createSuite();

type Settled = "committed" | "failed";
/** The members this suite needs; a port that lacks one fails the cell that uses it. */
type ReceiptPort = LogicPort & {
  onMessage?: (handler: (inbound: Inbound) => void) => void;
  onSettled?: (handler: (ref: DeliveryRef, outcome: Settled) => void) => void;
};
type Owner = AgentOwner & { stop?: () => void };

function setup(opts: { bound?: boolean } = {}) {
  const ep = new EventEmitter();
  const owner = new (AgentOwner as unknown as new (ep: CotalEndpoint, o: object) => Owner)(ep as unknown as CotalEndpoint, { log: () => {} });
  const port = owner.port() as ReceiptPort;
  const inbound: Inbound[] = [];
  const settled: [DeliveryRef, Settled][] = [];
  port.onMessage?.((i) => inbound.push(i));
  port.onSettled?.((ref, outcome) => settled.push([ref, outcome]));
  const link = (up: boolean) => {
    ep.emit("transport", { connected: up });
    ep.emit("connection", { connected: up });
  };
  if (opts.bound !== false) link(true);
  /** Deliver one durable copy; `ack` decides whether its acknowledgement goes out now. */
  const deliver = (id: string, ack: { works: boolean } = { works: true }, durable = true) => {
    const acks: string[] = [];
    const delivery: Delivery = {
      ack: () => { if (!ack.works) throw new Error("no open connection"); acks.push(id); },
      nak: () => { acks.push(`nak:${id}`); },
      durable,
      ...(durable ? { redelivery: { deliveryCount: 1, ackWaitMs: 60_000, working: () => acks.push(`wpi:${id}`) } } : {}),
    };
    ep.emit("message", { id, ts: Date.now() } as CotalMessage, delivery, { historical: false, kind: "dm" } satisfies MessageMeta);
    return { acks, ack, ref: () => inbound.find((i) => i.message.id === id)?.delivery };
  };
  return { owner, port, inbound, settled, link, deliver };
}

function attempt(run: () => unknown): { value?: unknown; error?: Error } {
  try {
    return { value: run() };
  } catch (e) {
    return { error: e as Error };
  }
}

try {
  console.log("[1] a delivered copy reaches the logic as a reference that carries no handle");
  {
    const s = setup();
    const copy = s.deliver("m1");
    const ref = copy.ref();
    const reachable = ref ? Object.values(ref).every((v) => v === undefined || ["boolean", "number"].includes(typeof v)) : false;
    check("1a the copy reaches the port's message handler", ref !== undefined, { inbound: s.inbound.length });
    check("1b its reference holds only plain values, no function and no handle", reachable && ref !== undefined && Object.isFrozen(ref), ref);
  }

  console.log("[2] a surfaced receipt acknowledges its copy once");
  {
    const s = setup();
    const copy = s.deliver("m2");
    const ref = copy.ref();
    const first = ref ? attempt(() => s.port.receipt(ref, "surfaced")) : { error: new Error("no reference") };
    const second = ref ? attempt(() => s.port.receipt(ref, "surfaced")) : { error: new Error("no reference") };
    check("2a the first receipt acknowledges the copy", first.error === undefined && copy.acks.join() === "m2", { first: String(first.error ?? first.value), acks: copy.acks });
    check("2b a second receipt for the same reference is refused and acknowledges nothing more", second.error !== undefined && copy.acks.join() === "m2", { second: String(second.error), acks: copy.acks });
  }

  console.log("[3] a reference the owner did not issue acknowledges nothing");
  {
    const s = setup();
    const copy = s.deliver("m3");
    const forged = Object.freeze({ durable: true, deliveryCount: 1, ackWaitMs: 60_000, takeable: false }) as DeliveryRef;
    const result = attempt(() => s.port.receipt(forged, "surfaced"));
    check("3a a forged reference of the same shape is refused", result.error !== undefined, { result: String(result.error ?? result.value) });
    check("3b the forged receipt acknowledges no delivered copy", copy.acks.length === 0 && copy.ref() !== undefined, { acks: copy.acks });
  }

  console.log("[4] a reference from a retired port acknowledges nothing, on either port");
  {
    const s = setup();
    const copy = s.deliver("m4");
    const ref = copy.ref();
    const next = s.owner.port();
    const onNew = ref ? attempt(() => next.receipt(ref, "surfaced")) : { error: undefined };
    const onOld = ref ? attempt(() => s.port.receipt(ref, "surfaced")) : { error: undefined };
    check("4a a reference issued on the retired port is refused on the current one", ref !== undefined && onNew.error !== undefined, { onNew: String(onNew.error) });
    check("4b and refused on the retired port itself", ref !== undefined && onOld.error !== undefined, { onOld: String(onOld.error) });
    check("4c the copy stays unacknowledged for the broker to deliver again", copy.acks.length === 0, { acks: copy.acks });
  }

  console.log("[5] an acknowledgement made while unbound waits for the bind");
  {
    const s = setup();
    const copy = s.deliver("m5", { works: false });
    const ref = copy.ref();
    s.link(false);
    const result = ref ? attempt(() => s.port.receipt(ref, "surfaced")) : { error: new Error("no reference") };
    check("5a the receipt is accepted as waiting, not reported failed", result.error === undefined && result.value === "waiting", { result: String(result.error ?? result.value) });
    copy.ack.works = true;
    s.link(true);
    check("5b the bind sends the acknowledgement once", copy.acks.join() === "m5", { acks: copy.acks });
    check("5c the logic is told the waiting copy was committed", s.settled.length === 1 && s.settled[0]?.[0] === ref && s.settled[0]?.[1] === "committed", { settled: s.settled.map(([, o]) => o) });
  }

  console.log("[6] a waiting acknowledgement that still cannot be made after the bind is reported failed");
  {
    const s = setup();
    const copy = s.deliver("m6", { works: false });
    const ref = copy.ref();
    s.link(false);
    if (ref) attempt(() => s.port.receipt(ref, "surfaced"));
    s.link(true);
    check("6a the logic is told the copy failed, and nothing was acknowledged", s.settled.length === 1 && s.settled[0]?.[1] === "failed" && copy.acks.length === 0, { settled: s.settled.map(([, o]) => o), acks: copy.acks });
  }

  console.log("[7] stop drops a waiting acknowledgement unsent");
  {
    const s = setup();
    const copy = s.deliver("m7", { works: false });
    const ref = copy.ref();
    s.link(false);
    if (ref) attempt(() => s.port.receipt(ref, "surfaced"));
    s.owner.stop?.();
    copy.ack.works = true;
    s.link(true);
    check("7a nothing is acknowledged after stop, even once a bind is reported", typeof s.owner.stop === "function" && copy.acks.length === 0, { acks: copy.acks });
    check("7b nothing is reported committed after stop", !s.settled.some(([, o]) => o === "committed"), { settled: s.settled.map(([, o]) => o) });
  }

  console.log("[8] an acknowledgement that throws while bound is reported at once");
  {
    const s = setup();
    const copy = s.deliver("m8", { works: false });
    const ref = copy.ref();
    const result = ref ? attempt(() => s.port.receipt(ref, "surfaced")) : { error: undefined };
    check("8a the receipt throws, so the logic records the failure now", ref !== undefined && result.error !== undefined && copy.acks.length === 0, { result: String(result.error ?? result.value) });
    s.link(false);
    s.link(true);
    check("8b no later bind sends it", copy.acks.length === 0 && s.settled.length === 0, { acks: copy.acks, settled: s.settled.length });
  }
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  finish();
}
