import { TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { bearerExpiryMs } from "./endpoint-dial.js";
import { DISPLAY_LABEL_SERVICE_UPDATE } from "./display-label-commands.js";
import { DISPLAY_LABEL_CONTRACTS, type DisplayLabelEditData, type DisplayLabelListData } from "./display-label-contract.js";
import type { EpAttributedReply } from "./endpoint-call.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { DISPLAY_LABEL_COMMANDS, TAGS_CAPABILITY } from "./endpoint-grants.js";
import { invokeCommand, resolveService } from "./endpoint-invoke.js";
import { AUTH_ENDPOINT, type EpCaller } from "./endpoint-subjects.js";
import { registryListingCaller } from "./registry-client.js";

export const DISPLAY_LABEL_UPGRADE = "Display labels require a supported auth service and your own signed-in session with tags and channel read access.";

/** Prepare a single bound call on the ordinary user credential's accepted generation. */
export async function resolveDisplayLabelCall<Action extends keyof typeof DISPLAY_LABEL_COMMANDS>(nc: NatsConnection, space: string,
  credential: { bearer: string; connId: string; caller: EpCaller }, action: Action, deadlineMs = 10_000): Promise<
    (args: Record<string, unknown>) => Promise<EpAttributedReply & { reply: { data?: Action extends "list" ? DisplayLabelListData : DisplayLabelEditData } }>
  > {
  const command = DISPLAY_LABEL_COMMANDS[action];
  const deadline = performance.now() + deadlineMs;
  const remaining = () => {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new EpEnvelopeError("unavailable", "The display label request expired before it was sent.", undefined, "not-executed");
    return ms;
  };
  const service = await resolveService(nc, space, AUTH_ENDPOINT, credential.caller, { commands: [command], optionalCommands: [command], deadlineMs });
  const declared = service.commands.get(command);
  if (!declared)
    throw new EpEnvelopeError("unimplemented", DISPLAY_LABEL_SERVICE_UPDATE, undefined, "not-executed");
  const expected = DISPLAY_LABEL_CONTRACTS[command];
  if (declared.targeted || declared.class !== "ephemeral" || declared.capability !== TAGS_CAPABILITY ||
    declared.contract.input.closureDigest !== expected.input.closureDigest || declared.contract.output.closureDigest !== expected.output.closureDigest)
    throw new EpEnvelopeError("failed-precondition", "The auth service offers an unsupported display label contract.", undefined, "not-executed");
  const exp = bearerExpiryMs(credential.bearer) / 1000;
  const caller = await registryListingCaller(nc, space, credential.caller, { connId: credential.connId, exp }, Math.min(3000, remaining()))
    .catch((error: unknown) => {
      if (error instanceof TimeoutError)
        throw new EpEnvelopeError("deadline-exceeded", "The display label credential's accepted row did not answer in time.", undefined, "not-executed");
      throw error;
    });
  remaining();
  if (!caller)
    throw new EpEnvelopeError("permission-denied", `The credential cannot use display labels. ${DISPLAY_LABEL_UPGRADE}`, undefined, "not-executed");
  return async (args) => await invokeCommand(nc, space, service, command, args, { caller, deadlineMs: remaining(), noInstanceRepair: true }) as
    EpAttributedReply & { reply: { data?: Action extends "list" ? DisplayLabelListData : DisplayLabelEditData } };
}
