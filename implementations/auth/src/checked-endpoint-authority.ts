import {
  assertArgsValid, assertCheckedEndpointTime, assertOutputValid, checkedOutcomeUnknown, compileContract, EpEnvelopeError,
  type CheckedEndpointAdvertised, type CheckedEndpointCaller, type CheckedEndpointDescription, type CheckedEndpointHandoff, type CheckedEndpointInvoke,
  type CheckedEndpointRequest, type EndpointReply, type ServiceRegistrationWitness,
} from "@cotal-ai/core";
import { checkedEndpointRefused, type checkedEndpointCallerAuthority } from "./checked-endpoint-caller.js";
import { checkedEndpointDispatch } from "./checked-endpoint-dispatch.js";
import type { checkedEndpointRegistration } from "./checked-endpoint-registration.js";
import type { checkedEndpointClaims } from "./checked-endpoint-claims.js";
import { effectiveEndpointCaller } from "./service-caller-effective.js";
import type { LifecycleRegistry } from "./lifecycle-registry.js";
import type { ValidatedUserToken } from "./token.js";

export function checkedEndpointAuthority(opts: {
  registry: LifecycleRegistry; dir: string; account: string; now(): number; onRead?(kind: "actor" | "policy"): void;
  callers: ReturnType<typeof checkedEndpointCallerAuthority>;
  registration: ReturnType<typeof checkedEndpointRegistration>;
  claims: ReturnType<typeof checkedEndpointClaims>;
}) {
  const { callers, registration, claims, now } = opts;

  async function allowed(caller: CheckedEndpointCaller, witness: ServiceRegistrationWitness, command: string) {
    const { owner, actor, uid } = caller.caller;
    try {
      const { capabilities } = await effectiveEndpointCaller(opts.registry, opts.account, opts.dir, { owner, actor, lifecycleUid: uid },
        { endpoint: witness.endpoint, instanceId: witness.instanceId, command, ...(opts.onRead ? { onRead: opts.onRead } : {}) });
      return new Set(capabilities.filter(cap => cap.endpoint === witness.endpoint && cap.instanceId === witness.instanceId &&
        cap.instanceOnly === true && !cap.target && !cap.journal).map(cap => cap.command));
    } catch (error) {
      if (error instanceof EpEnvelopeError && error.code === "permission-denied") throw checkedEndpointRefused();
      throw error;
    }
  }

  async function recheck({ caller, request }: CheckedEndpointHandoff, witness: ServiceRegistrationWitness) {
    assertCheckedEndpointTime(request, now());
    if (request.target.registrationRevision !== witness.registrationRevision || request.target.processEpoch !== witness.processEpoch ||
      request.target.endpoint !== witness.endpoint || request.target.instanceId !== witness.instanceId) throw checkedEndpointRefused();
    await callers.recheck(caller);
    await registration.assertCurrent(witness);
    if (!(await allowed(caller, witness, request.target.command)).has(request.target.command)) throw checkedEndpointRefused();
    await registration.assertCurrent(witness);
    assertCheckedEndpointTime(request, now());
  }

  const dispatch = checkedEndpointDispatch({ now, recheck, consume: claims.consume });

  async function describe(caller: CheckedEndpointCaller, request: CheckedEndpointRequest, witness: ServiceRegistrationWitness): Promise<CheckedEndpointDescription> {
    const rights = await allowed(caller, witness, "describe");
    if (!rights.size) throw checkedEndpointRefused();
    const registered = await registration.commands(witness);
    const visible = [...registered.values()].filter(command => rights.has(command.command));
    if (!visible.length) throw checkedEndpointRefused();
    const supported = visible.filter(command => dispatch.available(witness, command));
    if (!supported.length) throw new EpEnvelopeError("unimplemented", "The service has not advertised checked endpoint support.", undefined, "not-executed");
    const commands = await Promise.all(supported.map(async def => ({ ...def, input: await registration.schema(def.inputDigest), output: await registration.schema(def.outputDigest) })));
    await callers.recheck(caller);
    const current = await allowed(caller, witness, "describe");
    await registration.assertCurrent(witness);
    assertCheckedEndpointTime(request, now());
    const granted = commands.filter(command => current.has(command.command) && dispatch.available(witness, command));
    if (!granted.length) throw checkedEndpointRefused();
    const { endpoint, instanceId, registrationRevision, processEpoch } = witness;
    return { endpoint, instanceId, registrationRevision, processEpoch, owner: witness.principal.owner, commands: granted };
  }

  async function invoke(caller: CheckedEndpointCaller, request: CheckedEndpointInvoke, witness: ServiceRegistrationWitness): Promise<EndpointReply> {
    const handoff = { caller, request, receiver: dispatch.newReceiver() };
    await recheck(handoff, witness);
    await claims.checkRepeat(handoff);
    const command = (await registration.commands(witness)).get(request.target.command);
    if (!command) throw checkedEndpointRefused();
    if (!dispatch.available(witness, command)) throw new EpEnvelopeError("unimplemented", "The service has not advertised this checked command.", undefined, "not-executed");
    if (command.inputDigest !== request.inputDigest || command.outputDigest !== request.outputDigest)
      throw new EpEnvelopeError("contract-mismatch", "The checked command contract changed.", undefined, "not-executed");
    const [input, output] = await Promise.all([registration.schema(command.inputDigest), registration.schema(command.outputDigest)]);
    assertArgsValid(compileContract(input).validate, request.args);
    await recheck(handoff, witness);
    await claims.reserve(handoff);
    await recheck(handoff, witness);
    const reply = await dispatch.forward(handoff, witness).catch(error => {
      if (error instanceof EpEnvelopeError && error.outcome === "not-executed") throw error;
      throw checkedOutcomeUnknown(request.id);
    });
    if (reply.ok) {
      try { assertOutputValid(compileContract(output).validate, reply.data); }
      catch { throw new EpEnvelopeError("internal", "Invalid checked command result.", undefined, "executed"); }
    }
    return reply;
  }

  return {
    close: dispatch.close,
    async handle(caller: CheckedEndpointCaller, request: CheckedEndpointRequest): Promise<EndpointReply> {
      assertCheckedEndpointTime(request, now());
      const witness = await registration.current(request.target);
      if (!witness) throw checkedEndpointRefused();
      if (request.op === "invoke") return invoke(caller, request, witness);
      return { v: 1, id: request.id, ok: true, data: await describe(caller, request, witness) };
    },
    async receiver(token: ValidatedUserToken) {
      const witness = await registration.authenticate(token);
      if (witness.accountPublicKey !== opts.account) throw checkedEndpointRefused();
      const check = () => registration.assertCurrent(witness);
      return {
        poll: (commands: readonly CheckedEndpointAdvertised[], signal: AbortSignal) => dispatch.poll(witness, commands, signal),
        dispatch: async (id: string, digest: string) => { await check(); await dispatch.dispatch(witness, id, digest); },
        effect: async (id: string) => { await check(); await dispatch.effect(witness, id); },
        reply: async (id: string, reply: EndpointReply) => { await check(); dispatch.respond(witness, id, reply); },
      };
    },
  };
}
