import {
  assertCheckedEndpointTime, checkedEndpointUnavailable, checkedHandoffDigest, checkedOutcomeUnknown, EpEnvelopeError, serviceWitnessDigest,
  type CheckedEndpointAdvertised, type CheckedEndpointHandoff, type EndpointReply, type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import { randomBytes } from "node:crypto";
import { checkedEndpointRefused } from "./checked-endpoint-caller.js";

type WaitingReceiver = { receive(handoff: CheckedEndpointHandoff | null): void; expiresAt: number; commands: readonly CheckedEndpointAdvertised[] };
type Pending = {
  handoff: CheckedEndpointHandoff;
  witness: ServiceRegistrationWitness;
  complete(reply: EndpointReply): void;
  state: "queued" | "consuming" | "dispatched" | "effect";
};

/** Checked-only rendezvous. Losing a host loses pending replies, never the durable dispatch fence. */
export function checkedEndpointDispatch(opts: {
  now(): number;
  recheck(handoff: CheckedEndpointHandoff, witness: ServiceRegistrationWitness): Promise<void>;
  consume(handoff: CheckedEndpointHandoff): Promise<void>;
}) {
  const waiting = new Map<string, WaitingReceiver>(), pending = new Map<string, Pending>();
  const advertised = new Map<string, { expiresAt: number; commands: readonly CheckedEndpointAdvertised[] }>();
  let closed = false;

  const matches = (entry: CheckedEndpointAdvertised, command: CheckedEndpointAdvertised) =>
    entry.command === command.command && entry.inputDigest === command.inputDigest && entry.outputDigest === command.outputDigest;

  const available = (witness: ServiceRegistrationWitness, command: CheckedEndpointAdvertised) => {
    const ad = advertised.get(serviceWitnessDigest(witness));
    return !closed && ad !== undefined && ad.expiresAt > opts.now() && ad.commands.some(entry => matches(entry, command));
  };

  async function poll(witness: ServiceRegistrationWitness, commands: readonly CheckedEndpointAdvertised[], signal: AbortSignal): Promise<CheckedEndpointHandoff | null> {
    const key = serviceWitnessDigest(witness);
    if (closed || waiting.size >= 256 || waiting.has(key)) throw checkedEndpointUnavailable();
    const now = opts.now();
    for (const [digest, ad] of advertised) if (ad.expiresAt <= now) advertised.delete(digest);
    if (!advertised.has(key) && advertised.size >= 256) throw checkedEndpointUnavailable();
    advertised.set(key, { commands, expiresAt: now + 5_000 });
    let timer: ReturnType<typeof setTimeout> | undefined;
    let leased: WaitingReceiver | undefined;
    let end: () => void = () => {};
    try {
      return await new Promise(resolve => {
        end = () => resolve(null);
        signal.addEventListener("abort", end, { once: true });
        timer = setTimeout(end, 2_000);
        if (signal.aborted) end();
        else waiting.set(key, leased = { receive: resolve, expiresAt: opts.now() + 2_000, commands });
      });
    } finally { if (waiting.get(key) === leased) waiting.delete(key); clearTimeout(timer); signal.removeEventListener("abort", end); }
  }

  async function forward(handoff: CheckedEndpointHandoff, witness: ServiceRegistrationWitness): Promise<EndpointReply> {
    const { request } = handoff, key = serviceWitnessDigest(witness);
    const command = { command: request.target.command, inputDigest: request.inputDigest, outputDigest: request.outputDigest };
    // A receiver completes one handoff before polling again. Allow the next poll to bind without
    // changing the request ID, handing it off twice, or dispatching under a stale policy read.
    const waitUntil = Math.min(request.deadline, opts.now() + 250);
    while (!closed && !waiting.has(key) && opts.now() < waitUntil) await new Promise(resolve => setTimeout(resolve, 10));
    await opts.recheck(handoff, witness);
    const ready = waiting.get(key);
    const now = opts.now();
    assertCheckedEndpointTime(request, now);
    if (closed || !ready || ready.expiresAt <= now || pending.size >= 256 ||
      !ready.commands.some(entry => matches(entry, command))) throw checkedEndpointUnavailable();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await new Promise(resolve => {
        waiting.delete(key);
        pending.set(handoff.receiver, { handoff, witness, complete: resolve, state: "queued" });
        timer = setTimeout(() => resolve({ v: 1, id: request.id, ok: false, error: checkedOutcomeUnknown(request.id).toEpError() }), request.deadline - now);
        ready.receive(handoff);
      });
    } finally { pending.delete(handoff.receiver); clearTimeout(timer); }
  }

  function fromReceiver(witness: ServiceRegistrationWitness, receiver: string): Pending {
    const entry = pending.get(receiver);
    if (!entry || serviceWitnessDigest(entry.witness) !== serviceWitnessDigest(witness)) throw checkedEndpointRefused();
    assertCheckedEndpointTime(entry.handoff.request, opts.now());
    return entry;
  }

  return {
    available, poll, forward,
    newReceiver: () => randomBytes(24).toString("base64url"),
    async dispatch(witness: ServiceRegistrationWitness, receiver: string, digest: string): Promise<void> {
      const entry = fromReceiver(witness, receiver);
      if (entry.state !== "queued" || digest !== checkedHandoffDigest(entry.handoff)) throw checkedOutcomeUnknown(entry.handoff.request.id);
      entry.state = "consuming";
      await opts.recheck(entry.handoff, witness);
      await opts.consume(entry.handoff);
      await opts.recheck(entry.handoff, witness);
      if (pending.get(receiver) !== entry || closed) throw checkedOutcomeUnknown(entry.handoff.request.id);
      entry.state = "dispatched";
    },
    async effect(witness: ServiceRegistrationWitness, receiver: string): Promise<void> {
      const entry = fromReceiver(witness, receiver);
      if (entry.state === "queued" || entry.state === "consuming") throw checkedOutcomeUnknown(entry.handoff.request.id);
      try { await opts.recheck(entry.handoff, witness); }
      catch (error) {
        if (entry.state === "effect") throw checkedOutcomeUnknown(entry.handoff.request.id);
        throw error;
      }
      if (pending.get(receiver) !== entry || closed) throw checkedOutcomeUnknown(entry.handoff.request.id);
      entry.state = "effect";
    },
    respond(witness: ServiceRegistrationWitness, receiver: string, reply: EndpointReply): void {
      const entry = fromReceiver(witness, receiver);
      if (reply.id !== entry.handoff.request.id || reply.ok && entry.state !== "effect") throw checkedEndpointRefused();
      if (entry.state === "effect" && !reply.ok && reply.error?.outcome === "not-executed")
        reply = { v: 1, id: reply.id, ok: false, error: checkedOutcomeUnknown(reply.id).toEpError() };
      if (!reply.ok && !reply.error?.outcome)
        throw new EpEnvelopeError("bad-request", "Checked endpoint failures require an outcome.", undefined, "not-executed");
      pending.delete(receiver);
      entry.complete(reply);
    },
    close(): void {
      closed = true;
      for (const wait of waiting.values()) wait.receive(null);
      waiting.clear();
      for (const entry of pending.values()) {
        const { id } = entry.handoff.request;
        entry.complete({ v: 1, id, ok: false, error: checkedOutcomeUnknown(id).toEpError() });
      }
      pending.clear();
      advertised.clear();
    },
  };
}
