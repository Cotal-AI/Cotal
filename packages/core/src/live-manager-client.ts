import type { NatsConnection } from "@nats-io/transport-node";
import { assertDeadline, epCall, type EpAttributedReply } from "./endpoint-call.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { BASELINE_LIFECYCLE_ENDPOINT } from "./endpoint-grants.js";
import { resolveService } from "./endpoint-invoke.js";
import { isIssuedCaller, type EpCaller } from "./endpoint-subjects.js";
import { withServiceReplyTracking } from "./endpoint-service-replies.js";

export type LiveManagerStart = "spawn" | "run-start";

/** Use the registered native contract on the dedicated class rail. Never retry a submission. */
export async function callLiveManager(
  nc: NatsConnection, space: string, caller: EpCaller, command: LiveManagerStart, args: Record<string, unknown>,
  opts: { deadlineMs?: number; managerInstanceId?: string; signal?: AbortSignal }, assertCurrent: () => void,
): Promise<EpAttributedReply> {
  if (!isIssuedCaller(caller))
    throw new EpEnvelopeError("unavailable", "The current connection has no issued authority for live starts.", undefined, "not-executed");
  if (command !== "spawn" && command !== "run-start")
    throw new EpEnvelopeError("unimplemented", "This operation has no dedicated live start route.", undefined, "not-executed");
  const deadlineMs = assertDeadline(opts.deadlineMs ?? 20_000);
  const now = performance.now();
  const endpoint = BASELINE_LIFECYCLE_ENDPOINT;
  const service = await resolveService(nc, space, endpoint, caller, { deadlineMs, commands: [command], signal: opts.signal,
    classInstanceId: opts.managerInstanceId });
  const resolved = service.commands.get(command);
  if (!resolved || resolved.class !== "ephemeral" || resolved.targeted)
    throw new EpEnvelopeError("unimplemented", "The registered Manager does not serve the live start contract.", undefined, "not-executed");
  const { responder } = service;
  const remaining = Math.floor(deadlineMs - (performance.now() - now));
  if (remaining <= 0)
    throw new EpEnvelopeError("deadline-exceeded", "The live start deadline elapsed before submission.", undefined, "not-executed");
  assertCurrent();
  return withServiceReplyTracking(nc, () => epCall(nc, space, { mode: "one" },
    { endpoint, command: `live-${command}`, contract: resolved.contract, caller, args, bind: responder }, {
      deadlineMs: remaining, signal: opts.signal, currencyReference: "bind",
      currentEpoch: instance => {
        if (instance !== responder.instanceId)
          throw new EpEnvelopeError("failed-precondition", "The live start reply came from a different Manager.", undefined, "unknown");
        return responder.epoch;
      },
    }));
}
