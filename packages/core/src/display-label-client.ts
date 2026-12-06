import type { NatsConnection } from "@nats-io/transport-node";
import { bearerExpiryMs } from "./endpoint-dial.js";
import { DISPLAY_LABEL_CONTRACTS } from "./display-label-contract.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { DISPLAY_LABEL_COMMANDS, TAGS_CAPABILITY } from "./endpoint-grants.js";
import { invokeCommand, resolveService } from "./endpoint-invoke.js";
import { AUTH_ENDPOINT, type EpCaller } from "./endpoint-subjects.js";
import { registryListingCaller } from "./registry-client.js";

export const DISPLAY_LABEL_UPGRADE = "Update the auth service and check your tags grant, then sign in again or restart your managed agent.";

export function validDisplayLabel(label: unknown): label is string {
  return typeof label === "string" && /^[a-z0-9][a-z0-9_-]{0,63}(?::[a-z0-9][a-z0-9_-]{0,63})?$/.test(label);
}

/** Prepare a single bound call on the ordinary user credential's accepted generation. */
export async function resolveDisplayLabelCall(nc: NatsConnection, space: string, credential: { bearer: string; connId: string; caller: EpCaller },
  action: keyof typeof DISPLAY_LABEL_COMMANDS, deadlineMs = 10_000) {
  const command = DISPLAY_LABEL_COMMANDS[action];
  const deadline = Date.now() + deadlineMs;
  const service = await resolveService(nc, space, AUTH_ENDPOINT, credential.caller, { commands: [command], optionalCommands: [command], deadlineMs });
  const declared = service.commands.get(command);
  if (!declared)
    throw new EpEnvelopeError("unimplemented", `The auth service does not offer display labels. ${DISPLAY_LABEL_UPGRADE}`, undefined, "not-executed");
  const expected = DISPLAY_LABEL_CONTRACTS[command];
  if (declared.targeted || declared.class !== "ephemeral" || declared.capability !== TAGS_CAPABILITY ||
    declared.contract.input.closureDigest !== expected.input.closureDigest || declared.contract.output.closureDigest !== expected.output.closureDigest)
    throw new EpEnvelopeError("failed-precondition", "The auth service offers an unsupported display label contract.", undefined, "not-executed");
  const caller = await registryListingCaller(nc, space, credential.caller, { connId: credential.connId, exp: bearerExpiryMs(credential.bearer) / 1000 });
  if (!caller)
    throw new EpEnvelopeError("permission-denied", `The credential cannot use display labels. ${DISPLAY_LABEL_UPGRADE}`, undefined, "not-executed");
  return (args: Record<string, unknown>) => {
    if (Date.now() >= deadline) throw new EpEnvelopeError("unavailable", "The display label request expired before it was sent.", undefined, "not-executed");
    return invokeCommand(nc, space, service, command, args, { caller, deadlineMs: deadline - Date.now(), noInstanceRepair: true });
  };
}
