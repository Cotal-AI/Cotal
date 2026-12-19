/**
 * The registry client (SPEC 13.15, 13.20): the caller a listing rides on a connection, and one
 * question asked over it. The describe and the question may ride two
 * connections of one caller triple: a connector describes on the session's own connection and asks
 * over its manager-call connection, whose view holds no registry describe.
 */
import type { NatsConnection } from "@nats-io/transport-node";
import { BIND_SPLIT_REISSUES, invokeCommand, type ResolvedService } from "./endpoint-caller.js";
import { EpEnvelopeError, replyRefusedBeforeEffect } from "./endpoint-error.js";
import { isIssuedCaller, type EpCaller, type IssuedCaller } from "./endpoint-subjects.js";
import type { EpAttributedReply } from "./endpoint-verbs.js";
import { issuedCallerOfToken, listingAcceptedToken } from "./issued-authority.js";
import { isPermissionDenied } from "./permission-denied.js";
import {
  REGISTRY_CONTRACTS, REGISTRY_CONTRACTS_V2, REGISTRY_ENDPOINTS_COMMAND, REGISTRY_RESOLVE_COMMAND,
  type RegistryEndpointsInput, type RegistryEndpointsOutput, type RegistryResolveInput, type RegistryResolveOutput,
} from "./registry-contract.js";

type RegistryDescribe = (deadlineMs: number, signal?: AbortSignal) => Promise<ResolvedService>;
type RegistryCallOptions = { deadlineMs?: number; signal?: AbortSignal };


function checkContract(service: ResolvedService, command: string): void {
  const theirs = service.commands.get(command)?.contract;
  if ([REGISTRY_CONTRACTS, REGISTRY_CONTRACTS_V2].some((contracts) => {
    const ours = contracts[command];
    return ours !== undefined && theirs?.input.closureDigest === ours.input.closureDigest
      && theirs.output.closureDigest === ours.output.closureDigest;
  })) return;
  throw new EpEnvelopeError("contract-mismatch", `the registry serves a version of "${command}" this client does not implement; upgrade the client (SPEC 13.20)`);
}

async function askRegistry<T extends EpAttributedReply | undefined>(
  describe: RegistryDescribe,
  invoke: (service: ResolvedService, deadlineMs: number) => Promise<T>,
  opts: RegistryCallOptions,
  requireFreshReply = false,
): Promise<T> {
  const deadline = performance.now() + (opts.deadlineMs ?? 10_000);
  const remaining = () => Math.floor(deadline - performance.now());
  let last: T | undefined;
  const beforeDeadline = () => new EpEnvelopeError("deadline-exceeded", "the registry was not reached before the deadline", undefined, "not-executed");
  for (let attempt = 0; attempt <= BIND_SPLIT_REISSUES; attempt++) {
    opts.signal?.throwIfAborted();
    const describeBudget = remaining();
    if (describeBudget <= 0) {
      if (requireFreshReply) throw beforeDeadline();
      break;
    }
    const service = await describe(describeBudget, opts.signal);
    opts.signal?.throwIfAborted();
    const invokeBudget = remaining();
    if (invokeBudget <= 0) {
      if (requireFreshReply) throw beforeDeadline();
      break;
    }
    const reply = await invoke(service, invokeBudget);
    if (reply === undefined || reply.reply.ok !== false || !replyRefusedBeforeEffect(reply.reply.error)) return reply;
    last = reply;
  }
  if (last === undefined) throw beforeDeadline();
  return last;
}

/** The caller a listing rides on `nc`. An issued caller lists as itself. Any other reads the
 *  listing generation the issuer bound to the credential the connection presented, under the token
 *  its connection id and that credential's expiry derive. `undefined`: that credential carries no
 *  listing binding, because it predates listing issuance or has no expiry. */
export async function registryListingCaller(
  nc: NatsConnection,
  space: string,
  caller: EpCaller,
  credential: { connId: string; exp?: number },
  timeoutMs?: number,
): Promise<IssuedCaller | undefined> {
  if (isIssuedCaller(caller)) return caller;
  if (credential.exp === undefined) return undefined;
  try {
    return await issuedCallerOfToken(nc, space, listingAcceptedToken(credential.connId, credential.exp), caller, timeoutMs);
  } catch (e) {
    // The broker refused the read: the credential holds no row for this token.
    if (isPermissionDenied(e)) return undefined;
    throw e;
  }
}

/** One page of the `endpoints` answer. `describe` resolves the registry; `ask` is the connection the
 *  question rides, under `caller` on a mesh with a permission system. The registry must serve the
 *  contract this client implements. A call the answering instance refused before running (a
 *  class-queue split) is resolved and asked again, up to {@link BIND_SPLIT_REISSUES} times.
 *  `unbound`: the broker refused the question, so the caller's credential holds no listing row, as
 *  an issued credential minted before listing issuance does not. */
export async function listRegistryEndpoints(
  space: string,
  describe: RegistryDescribe,
  ask: { nc: NatsConnection; caller?: IssuedCaller },
  input: RegistryEndpointsInput,
  opts: RegistryCallOptions = {},
): Promise<{ unbound: true } | { unbound?: false; reply: EpAttributedReply; page?: RegistryEndpointsOutput }> {
  const reply = await askRegistry(describe, async (service, deadlineMs) => {
    checkContract(service, REGISTRY_ENDPOINTS_COMMAND);
    try {
      return await invokeCommand(ask.nc, space, service, REGISTRY_ENDPOINTS_COMMAND, { ...input }, {
        deadlineMs, signal: opts.signal, ...(ask.caller ? { caller: ask.caller } : {}),
      });
    } catch (e) {
      if (ask.caller !== undefined && e instanceof EpEnvelopeError && e.code === "permission-denied" && e.outcome === "not-executed") return undefined;
      throw e;
    }
  }, opts);
  if (reply === undefined) return { unbound: true };
  return { reply, ...(reply.reply.ok === true ? { page: reply.reply.data as RegistryEndpointsOutput } : {}) };
}

/** Ask revision 2 `resolve` on the listing generation. A responder refusal stays in `reply`;
 *  a broker refusal or an absent responder throws. Before invoking a resolved instance, the
 *  consumer must check that it implements the instance's `protocol.v` (SPEC 13.20). */
export async function resolveRegistryEndpoint(
  space: string,
  describe: RegistryDescribe,
  ask: { nc: NatsConnection; caller: IssuedCaller },
  input: RegistryResolveInput,
  opts: RegistryCallOptions = {},
): Promise<{ reply: EpAttributedReply; resolution?: RegistryResolveOutput }> {
  const reply = await askRegistry(describe, (service, deadlineMs) => {
    if (!service.commands.has(REGISTRY_RESOLVE_COMMAND))
      throw new EpEnvelopeError("unavailable", "the registry does not advertise resolve", undefined, "not-executed");
    checkContract(service, REGISTRY_RESOLVE_COMMAND);
    return invokeCommand(ask.nc, space, service, REGISTRY_RESOLVE_COMMAND, { ...input }, {
      deadlineMs, signal: opts.signal, caller: ask.caller, noInstanceRepair: true,
    });
  }, opts, input.answeredBy !== undefined);
  if (reply.reply.ok !== true) return { reply };
  const resolution = reply.reply.data as RegistryResolveOutput;
  const [row] = resolution.rows;
  if (row.endpoint !== input.endpoint)
    throw new EpEnvelopeError("internal", "the registry resolved a different endpoint from the one requested (SPEC 13.20)");
  for (const command of row.commands) {
    if ("declarations" in command && command.declarations.some((declaration) => declaration.name !== command.name))
      throw new EpEnvelopeError("internal", "the registry returned a declaration under a different command name (SPEC 13.20)");
  }
  return { reply, resolution };
}
