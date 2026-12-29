import type { Msg, NatsConnection, Subscription } from "@nats-io/transport-node";
import {
  assertArgsValid, assertClassMatches, assertOutputValid, checkRequestSubjectAgreement, deriveReplySubject, EP_BIND_REFUSED,
  EpEnvelopeError, epClassQueueGroup, epRequestSubject, hasStoredOrigin, isAccountNkey, isIssuedCaller, parseEndpointRequest, parseEpSubject, principalKey,
  requestAccountBrokerFault, requestClassCommandSubjects, spacePrefix, statedPublisherConnection,
  type EndpointReply, type EndpointRequest, type EpCommandDef, type EpServeContext, type EpServeGrant, type EpServeHandle, type ParsedEpRequest,
} from "@cotal-ai/core";
import { LiveManagerRequest, type LiveManagerAuthority } from "./live-ingress-authority.js";
import { withTimeout } from "./manager-timeout.js";

const decoder = new TextDecoder("utf-8", { fatal: true });
const encoder = new TextEncoder();
const beforeEffect = new WeakMap<EpServeContext, () => Promise<void>>();

export function liveManagerEffectCheck(ctx: EpServeContext): (() => Promise<void>) | undefined {
  return beforeEffect.get(ctx);
}

function publisherOf(msg: Msg, subject: ParsedEpRequest, dataAccount: string) {
  if (hasStoredOrigin(msg.headers)) return undefined;
  const stated = statedPublisherConnection(msg.headers, dataAccount);
  return stated && stated.serverName.length <= 256 && stated.principal === principalKey(subject.caller.owner, subject.caller.actor).key ? stated : undefined;
}

function parseIngress(space: string, subject: string): ParsedEpRequest | undefined {
  if (!subject.startsWith(`${spacePrefix(space)}.ep.`)) return undefined;
  const parsed = parseEpSubject(subject);
  if (parsed?.plane !== "request" || parsed.route !== "one" || parsed.endpoint !== "manager" || parsed.target !== null || !parsed.command.startsWith("live-")) return undefined;
  try {
    const { endpoint, command, caller, nonce } = parsed;
    if (subject !== epRequestSubject(space, { endpoint, command, caller, nonce, route: { mode: "one" } })) return undefined;
  } catch { return undefined; }
  return parsed;
}

function validateRequest(request: EndpointRequest, subject: ParsedEpRequest, def: EpCommandDef, identity: EpServeContext["identity"]): void {
  checkRequestSubjectAgreement(request, subject);
  if (!request.replyExpected) throw new EpEnvelopeError("bad-request", "the dedicated Manager ingress accepts calls only");
  if (request.bind && (request.bind.instanceId !== identity.instanceId || request.bind.epoch !== identity.epoch))
    throw new EpEnvelopeError(request.bind.instanceId === identity.instanceId ? "expired" : "failed-precondition",
      "the dedicated request reached a different Manager incarnation", [{ kind: EP_BIND_REFUSED, endpoint: identity.endpoint,
        command: subject.command, boundTo: request.bind, servedBy: { instanceId: identity.instanceId, epoch: identity.epoch } }]);
  assertClassMatches(request, "ephemeral");
  if (request.op.inputDigest !== def.contract.input.closureDigest || request.op.outputDigest !== def.contract.output.closureDigest)
    throw new EpEnvelopeError("contract-mismatch", "the pinned contracts do not match the served Manager command");
  assertArgsValid(def.contract.input.validate, request.args);
}

async function dispatchLiveRequest(nc: NatsConnection, msg: Msg, authority: LiveManagerAuthority,
  identity: EpServeContext["identity"], defs: ReadonlyMap<string, EpCommandDef>): Promise<void> {
  const receivedAt = performance.now();
  const subject = parseIngress(authority.space, msg.subject);
  const publisher = subject && publisherOf(msg, subject, authority.dataAccount);
  if (!subject || !publisher) return;
  const live = new LiveManagerRequest(authority, authority.space, subject.caller, publisher, receivedAt);
  let request: EndpointRequest | undefined;
  let invoked = false;
  let returned = false;
  let reply: EndpointReply;
  try {
    await live.assertAdmission();
    const command = subject.command.slice("live-".length);
    if (command !== "spawn" && command !== "run-start") throw new EpEnvelopeError("unimplemented", "this command is outside the dedicated Manager ingress");
    const def = defs.get(command);
    if (!def) throw new EpEnvelopeError("unimplemented", "the Manager's authority does not serve this dedicated command");
    request = readRequest(msg.data);
    validateRequest(request, subject, def, identity);
    if (command === "run-start" && !isIssuedCaller(subject.caller))
      throw new EpEnvelopeError("permission-denied", "workflow admission requires a versioned caller");
    live.capDeadline(request.deadlineMs!);
    await live.assertCapability(command);
    await live.claimNonce(subject.nonce);
    authority.observeRequest?.({ subject: msg.subject, headers: msg.headers, data: msg.data, admittedAtMonotonicMs: receivedAt });
    const deadlineMs = request.deadlineMs!;
    const ctx: EpServeContext = {
      identity, subject: { ...subject, command }, requestSubject: msg.subject,
      request: { ...request, op: { ...request.op, command } }, requestBytes: msg.data.byteLength, receivedAtMonotonicMs: receivedAt,
    };
    beforeEffect.set(ctx, async () => {
      live.startEffectCheck(deadlineMs);
      await live.assertAdmission();
      await live.assertCapability(command);
    });
    invoked = true;
    const data = await def.handler(ctx);
    returned = true;
    assertOutputValid(def.contract.output.validate, data);
    reply = { v: 1, id: request.id, ok: true, data };
  } catch (error) {
    // For an authority refusal, decoding after the check only provides the caller's reply id.
    if (!request) try { request = readRequest(msg.data); } catch { /* malformed requests have no id */ }
    if (request?.replyExpected === false) return;
    const failure = error instanceof EpEnvelopeError ? error.toEpError() : { code: "internal" as const, message: "the Manager could not handle the live request" };
    reply = { v: 1, id: request?.id ?? "invalid", ok: false, error: returned ? { ...failure, outcome: "executed" }
      : invoked ? failure : { ...failure, outcome: "not-executed" } };
  }
  const rail = deriveReplySubject(authority.space, subject, identity);
  try { nc.publish(rail, encoder.encode(JSON.stringify(reply))); }
  catch {
    const outcome = reply.ok ? "executed" : reply.error?.outcome;
    nc.publish(rail, encoder.encode(JSON.stringify({ v: 1, id: reply.id, ok: false,
      error: { code: "internal", message: "the Manager could not publish the live reply", ...(outcome ? { outcome } : {}) } })));
  }
}

function readRequest(data: Uint8Array): EndpointRequest {
  try { return parseEndpointRequest(JSON.parse(decoder.decode(data))); }
  catch (error) {
    if (error instanceof EpEnvelopeError) throw error;
    throw new EpEnvelopeError("bad-request", "the dedicated request has no valid envelope");
  }
}

/** Bind only on the scoped request account. Replies keep the regular Manager's attribution. */
export async function serveLiveManagerIngress(nc: NatsConnection, grant: EpServeGrant, defs: EpCommandDef[], authority: LiveManagerAuthority): Promise<EpServeHandle> {
  if (grant.space !== authority.space || grant.endpoint !== "manager" || !isAccountNkey(authority.dataAccount) ||
      !isAccountNkey(authority.requestAccount) || authority.dataAccount === authority.requestAccount)
    throw new Error("the dedicated Manager ingress requires trusted authority for its own space and data account");
  if ([authority.openRequestConnection, authority.resolveBrokerServer, authority.resolveLiveRightsCaller,
    authority.readLiveCapability, authority.claimNonce].some(method => typeof method !== "function"))
    throw new Error("the dedicated Manager ingress requires a complete per-call authority");
  const supported = new Map<string, EpCommandDef>();
  for (const command of new Set(authority.commands)) {
    if (command !== "spawn" && command !== "run-start") throw new Error("a command is outside the dedicated Manager ingress");
    const surface = grant.surface[command];
    const def = defs.find(def => def.command === command);
    if (!def || !surface || surface.class !== "ephemeral" || surface.targeted || surface.traits.length || surface.authorities !== undefined ||
        def.contract.input.closureDigest !== surface.inputDigest || def.contract.output.closureDigest !== surface.outputDigest)
      throw new Error(`the dedicated Manager ingress cannot serve the registered ${command} contract`);
    supported.set(command, def);
  }
  const identity = { endpoint: grant.endpoint, instanceId: grant.instanceId, epoch: grant.epoch };
  const signal = AbortSignal.timeout(2_000);
  const opening = authority.openRequestConnection(signal);
  const { nc: requests, account } = await withTimeout(opening, 2_000, "the dedicated Manager request connection did not open").catch(error => {
    void opening.then(async late => { if (late.nc !== nc) await late.nc.close(); }).catch(() => undefined);
    throw error;
  });
  const pending = new Set<Promise<void>>();
  const subscriptions: Subscription[] = [];
  let refusal: unknown;
  let bound = false;
  try {
    const fault = requestAccountBrokerFault(requests.info?.version);
    if (requests === nc || account !== authority.requestAccount) throw new Error("live Manager requests require a separate request-account connection");
    if (fault) throw new Error(fault);
    for (const command of supported.keys()) {
      for (const subject of requestClassCommandSubjects(grant.space, { endpoint: grant.endpoint, command: `live-${command}` })) {
        subscriptions.push(requests.subscribe(subject, {
          queue: epClassQueueGroup(grant.endpoint),
          callback: (error, msg) => {
            if (error) { refusal ??= error; return; }
            if (!bound || nc.isClosed() || requestAccountBrokerFault(requests.info?.version)) return;
            const call = dispatchLiveRequest(nc, msg, authority, identity, supported).catch(() => undefined);
            pending.add(call);
            void call.finally(() => pending.delete(call));
          },
        }));
      }
    }
    await withTimeout(requests.flush(), 2_000, "the dedicated Manager request subscriptions did not bind");
    if (refusal) throw refusal;
    bound = true;
  } catch (error) {
    if (requests !== nc) await requests.close();
    throw error;
  }
  let stopped: Promise<void> | undefined;
  const stop = async () => {
    bound = false;
    try {
      const closed = requests.closed().then(() => undefined);
      await withTimeout(Promise.all(subscriptions.map(sub => Promise.race([sub.drain().catch(() => undefined), closed]))),
        2_000, "the dedicated Manager request subscriptions did not drain").catch(() => requests.close());
      await Promise.allSettled([...pending]);
    } finally { await requests.close(); }
  };
  return {
    bound: async () => { if (requests.isClosed() || refusal) throw new Error("the dedicated Manager request ingress is not bound"); },
    stop: () => stopped ??= stop(),
  };
}
