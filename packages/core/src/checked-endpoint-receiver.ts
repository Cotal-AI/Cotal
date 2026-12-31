import { setTimeout as delay } from "node:timers/promises";
import {
  assertCheckedEndpointTime, checkedEndpointUnavailable, checkedHandoffDigest, checkedOutcomeUnknown,
  parseCheckedEndpointAdvertisement, parseCheckedEndpointRequest, type CheckedEndpointAdvertised, type CheckedEndpointHandoff,
} from "./checked-endpoint-contract.js";
import { assertArgsValid, assertOutputValid, EP_ERROR_CODES, EpEnvelopeError, parseEndpointReply, type EndpointReply } from "./endpoint-envelope.js";
import { assertCommandToken, assertGeneration, assertNonce, epRequestSubject, isIssuedCaller, parseEpSubject } from "./endpoint-subjects.js";
import type { EpCommandDef, EpServeContext } from "./endpoint-serve.js";
import type { ServiceRegistrationWitness } from "./remote-service-authority.js";
import { assertCompiledContract } from "./schema-profile.js";

const MAX_REPLY_BYTES = 2 * 1024 * 1024;
type ReceiverAction = { action: "poll"; commands: CheckedEndpointAdvertised[] } | { action: "dispatch"; handoff: string; digest: string } |
  { action: "effect"; handoff: string } | { action: "reply"; handoff: string; reply: EndpointReply };

export interface CheckedReceiverOptions {
  loopbackUrl: string;
  witness: ServiceRegistrationWitness;
  accessBearer(): string;
  commands: readonly EpCommandDef[];
  signal: AbortSignal;
}

async function receiverAnswer(response: Response): Promise<unknown> {
  if (!/^application\/json\b/.test(response.headers.get("content-type") ?? "") || response.headers.get("cache-control") !== "no-store") {
    await response.body?.cancel();
    throw checkedEndpointUnavailable();
  }
  const reader = response.body?.getReader();
  if (!reader) throw checkedEndpointUnavailable();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let length = 0, text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.length;
      if (length > MAX_REPLY_BYTES) throw checkedEndpointUnavailable();
      text += decoder.decode(value, { stream: true });
    }
    const raw = JSON.parse(text + decoder.decode());
    if (response.ok && raw && Object.keys(raw).join() === "data") return raw.data;
    if (raw?.failure) {
      const parsed = parseEndpointReply({ v: 1, id: "receiver", ok: false, error: raw.failure });
      const e = parsed.error;
      if (e?.outcome) {
        const code = EP_ERROR_CODES.find(known => known === e.code) ?? "unavailable";
        throw new EpEnvelopeError(code, e.message, e.details, e.outcome);
      }
    }
    throw checkedEndpointUnavailable();
  } finally { await reader.cancel().catch(() => undefined); reader.releaseLock(); }
}

function parseHandoff(raw: unknown, witness: ServiceRegistrationWitness): CheckedEndpointHandoff {
  const { caller, receiver, request: incoming } = raw as CheckedEndpointHandoff;
  const request = parseCheckedEndpointRequest(incoming);
  if (request.op !== "invoke" || !caller || caller.account !== witness.accountPublicKey || caller.space !== witness.space ||
      !isIssuedCaller(caller.caller) || !caller.credentialId || !caller.serverId || !Number.isSafeInteger(caller.cid) || caller.cid <= 0 ||
      request.target.endpoint !== witness.endpoint || request.target.instanceId !== witness.instanceId ||
      request.target.registrationRevision !== witness.registrationRevision || request.target.processEpoch !== witness.processEpoch) throw checkedEndpointUnavailable();
  assertGeneration(caller.caller.generation);
  assertNonce(receiver);
  assertCheckedEndpointTime(request, Date.now());
  return { caller, receiver, request };
}

const checkedEffects = new WeakMap<EpServeContext, () => Promise<void>>();

export function checkedEndpointEffect(ctx: EpServeContext): (() => Promise<void>) | undefined {
  return checkedEffects.get(ctx);
}

/** A receiver explicitly opts in by polling the local authority with its current service bearer. */
export async function receiveCheckedEndpoints(opts: CheckedReceiverOptions): Promise<void> {
  const base = new URL(opts.loopbackUrl);
  if (!/^http:\/\/127\.0\.0\.1:[0-9]+\/?$/.test(opts.loopbackUrl) || base.pathname !== "/")
    throw new Error("Checked endpoint handoff requires an explicit loopback service authority URL.");
  base.pathname = "/service-endpoint-authority";
  const defs = new Map<string, EpCommandDef>();
  for (const def of opts.commands) {
    assertCommandToken(def.command);
    assertCompiledContract(def.contract.input, "checked command input");
    assertCompiledContract(def.contract.output, "checked command output");
    if (defs.has(def.command)) throw new Error("Duplicate checked endpoint command definition.");
    defs.set(def.command, def);
  }
  const commands = parseCheckedEndpointAdvertisement([...defs.values()].map(({ command, contract }) =>
    ({ command, inputDigest: contract.input.closureDigest, outputDigest: contract.output.closureDigest })));
  const ask = async (action: ReceiverAction, budget: number): Promise<unknown> => {
    if (budget <= 0) throw checkedEndpointUnavailable();
    const response = await fetch(base, { method: "POST", redirect: "error", signal: AbortSignal.any([opts.signal, AbortSignal.timeout(budget)]),
      headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: JSON.stringify({ request: { operation: "checked-receiver", ...action }, proof: { kind: "service-access", token: opts.accessBearer() } }) });
    return receiverAnswer(response);
  };
  while (!opts.signal.aborted) {
    try {
      const raw = await ask({ action: "poll", commands }, 3_000);
      if (raw !== null) await runHandoff(parseHandoff(raw, opts.witness), defs, ask);
    } catch { if (!opts.signal.aborted) await delay(100, undefined, { signal: opts.signal }).catch(() => undefined); }
  }
}

async function runHandoff(binding: CheckedEndpointHandoff, defs: ReadonlyMap<string, EpCommandDef>,
  ask: (action: ReceiverAction, budget: number) => Promise<unknown>): Promise<void> {
  const { receiver, request, caller } = binding, { endpoint, instanceId, processEpoch: epoch, command } = request.target;
  const { id, inputDigest, outputDigest, args } = request;
  const left = () => Math.min(1_500, request.deadline - Date.now());
  let admittedEffect = false, returned = false;
  let reply: EndpointReply;
  try {
    const def = defs.get(command);
    if (!def || inputDigest !== def.contract.input.closureDigest || outputDigest !== def.contract.output.closureDigest)
      throw new EpEnvelopeError("unimplemented", "The receiver does not serve this checked command contract.", undefined, "not-executed");
    assertArgsValid(def.contract.input.validate, args);
    await ask({ action: "dispatch", handoff: receiver, digest: checkedHandoffDigest(binding) }, left());
    const requestSubject = epRequestSubject(caller.space, { endpoint, command, route: { mode: "inst", instanceId }, caller: caller.caller, nonce: receiver });
    const subject = parseEpSubject(requestSubject);
    if (subject?.plane !== "request") throw checkedEndpointUnavailable();
    const deadlineMs = request.deadline - Date.now();
    const ctx: EpServeContext = { identity: { endpoint, instanceId, epoch }, subject, receivedAtMonotonicMs: performance.now(),
      request: { v: 1, id, op: { endpoint, command, inputDigest, outputDigest }, class: "ephemeral", replyExpected: true,
        bind: { instanceId, epoch }, from: { id: `${caller.caller.owner}.${caller.caller.actor}`, name: caller.caller.actor }, args, deadlineMs } };
    checkedEffects.set(ctx, async () => {
      await ask({ action: "effect", handoff: receiver }, left());
      assertCheckedEndpointTime(request, Date.now());
      admittedEffect = true;
    });
    const data = await def.handler(ctx);
    returned = true;
    assertOutputValid(def.contract.output.validate, data);
    reply = { v: 1, id, ok: true, data };
  } catch (error) {
    let failure = error instanceof EpEnvelopeError && error.outcome ? error : checkedOutcomeUnknown(id);
    if (returned) failure = new EpEnvelopeError("internal", "Invalid checked command result.", undefined, "executed");
    else if (admittedEffect && failure.outcome === "not-executed") failure = checkedOutcomeUnknown(id);
    reply = { v: 1, id, ok: false, error: failure.toEpError() };
  }
  await ask({ action: "reply", handoff: receiver, reply }, left());
}
