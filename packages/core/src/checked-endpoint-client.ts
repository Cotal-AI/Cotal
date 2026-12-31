import type { NatsConnection } from "@nats-io/transport-node";
import { assertDeadline, exchangeCheckedEndpoint, type EpAttributedReply } from "./endpoint-call.js";
import { assertCommandToken, type IssuedCaller } from "./endpoint-subjects.js";
import { assertArgsValid, assertOutputValid, EP_ERROR_CODES, EpEnvelopeError } from "./endpoint-envelope.js";
import { checkedOutcomeUnknown, CHECKED_ENDPOINT_LIFETIME_MS, newCheckedEndpointId, parseCheckedEndpointRequest,
  type CheckedEndpointDescription, type CheckedEndpointSelector } from "./checked-endpoint-contract.js";
import type { ResolvedService, ResolvedCommand } from "./endpoint-caller.js";
import { compileContract } from "./schema-profile.js";

export function checkedEndpointClient(nc: NatsConnection, space: string, caller: IssuedCaller, assertCurrent: () => void) {
  async function describe(target: CheckedEndpointSelector, end: number, signal?: AbortSignal) {
    assertCurrent();
    const now = Date.now();
    const request = parseCheckedEndpointRequest({ v: 1, id: newCheckedEndpointId(now), deadline: end, op: "describe", target });
    const answer = await exchangeCheckedEndpoint(nc, space, caller, request, signal);
    if (!answer.ok) {
      const e = answer.error;
      const code = EP_ERROR_CODES.find(known => known === e?.code) ?? "unavailable";
      throw new EpEnvelopeError(code, e?.message ?? "Checked discovery failed.", e?.details, "not-executed");
    }
    const data = answer.data as CheckedEndpointDescription | undefined;
    if (!data || data.endpoint !== target.endpoint || data.instanceId !== target.instanceId || typeof data.owner !== "string" ||
        !Number.isSafeInteger(data.registrationRevision) || data.registrationRevision <= 0 || !Number.isSafeInteger(data.processEpoch) ||
        data.processEpoch < 0 || !Array.isArray(data.commands) || !data.commands.length)
      throw new EpEnvelopeError("internal", "Invalid checked endpoint description.", undefined, "not-executed");
    const commands = new Map<string, ResolvedCommand>();
    for (const entry of data.commands) {
      const { command, capability } = entry;
      assertCommandToken(command);
      const input = compileContract(entry.input), output = compileContract(entry.output);
      if (command === "describe" || commands.has(command) || typeof capability !== "string" ||
          input.closureDigest !== entry.inputDigest || output.closureDigest !== entry.outputDigest)
        throw new EpEnvelopeError("contract-mismatch", "Invalid checked endpoint contract.", undefined, "not-executed");
      commands.set(command, { command, capability, class: "ephemeral", targeted: false, modes: [], contract: { input, output } });
    }
    const service: ResolvedService = { endpoint: data.endpoint, owner: data.owner, caller, commands, pinnedInstanceId: data.instanceId,
      responder: { instanceId: data.instanceId, epoch: data.processEpoch } };
    return { service, registrationRevision: data.registrationRevision };
  }

  return {
    async describe(target: CheckedEndpointSelector, opts: { deadlineMs?: number; signal?: AbortSignal } = {}): Promise<ResolvedService> {
      const end = Date.now() + Math.min(assertDeadline(opts.deadlineMs ?? 10_000), CHECKED_ENDPOINT_LIFETIME_MS);
      return (await describe(target, end, opts.signal)).service;
    },
    async invoke(target: CheckedEndpointSelector, command: string, args: Record<string, unknown> | undefined,
      opts: { deadlineMs?: number; signal?: AbortSignal } = {}): Promise<EpAttributedReply> {
      const started = Date.now(), end = started + Math.min(assertDeadline(opts.deadlineMs ?? CHECKED_ENDPOINT_LIFETIME_MS), CHECKED_ENDPOINT_LIFETIME_MS);
      const id = newCheckedEndpointId(started);
      const { service, registrationRevision } = await describe(target, end, opts.signal);
      const def = service.commands.get(command);
      if (!def) throw new EpEnvelopeError("not-found", "No checked endpoint command is available for that instance.", undefined, "not-executed");
      const { input, output } = def.contract;
      const payload = JSON.parse(JSON.stringify(args ?? null));
      assertArgsValid(input.validate, payload);
      assertCurrent();
      const request = parseCheckedEndpointRequest({ v: 1, id, deadline: end, op: "invoke", target: { ...target, command, registrationRevision,
        processEpoch: service.responder.epoch }, inputDigest: input.closureDigest, outputDigest: output.closureDigest, args: payload });
      const reply = await exchangeCheckedEndpoint(nc, space, caller, request, opts.signal);
      if (reply.ok) {
        try { assertOutputValid(output.validate, reply.data); }
        catch { throw checkedOutcomeUnknown(id); }
      }
      return { reply, responder: { endpoint: service.endpoint, ...service.responder } };
    },
  };
}
