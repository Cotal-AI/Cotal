import { EpEnvelopeError, type CotalEndpoint, type EpAttributedReply } from "@cotal-ai/core";
import type { LogicPort } from "./agent-port.js";

export function invokeCheckedEndpoint(admitted: boolean | undefined, getCall: () => LogicPort["call"], endpoint: string,
  command: string, args: Record<string, unknown> | undefined, opts: NonNullable<Parameters<CotalEndpoint["invokeService"]>[3]>): Promise<EpAttributedReply> {
  if (!admitted)
    throw new EpEnvelopeError("permission-denied", "This session is not admitted to checked endpoint ingress.", undefined, "not-executed");
  if (!opts.instanceId || opts.target || opts.follow)
    throw new EpEnvelopeError("bad-request", "Checked endpoint calls require an explicit instance, no target agent, and no goal follow.", undefined, "not-executed");
  const call = getCall();
  if (!call.invokeCheckedService)
    throw new EpEnvelopeError("unavailable", "Checked endpoint ingress is unavailable. Try again later.", undefined, "not-executed");
  return call.invokeCheckedService(endpoint, opts.instanceId, command, args, opts);
}
