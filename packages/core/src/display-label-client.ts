import type { NatsConnection } from "@nats-io/transport-node";
import { bearerExpiryMs } from "./endpoint-dial.js";
import { DISPLAY_LABEL_CONTRACTS } from "./display-label-contract.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { DISPLAY_LABEL_COMMANDS, TAGS_CAPABILITY } from "./endpoint-grants.js";
import { describeEndpoint, invokeCommand } from "./endpoint-invoke.js";
import { AUTH_ENDPOINT, type EpCaller } from "./endpoint-subjects.js";
import { registryListingCaller } from "./registry-client.js";

export const DISPLAY_LABEL_UPGRADE = "Update the auth service, check your tags grant, and sign in again.";
export const DISPLAY_LABEL_PERMISSION_DENIED = "You are not authorized to use display labels on that channel.";

export function validDisplayLabel(label: unknown): label is string {
  return typeof label === "string" && /^[a-z0-9][a-z0-9_-]{0,63}(?::[a-z0-9][a-z0-9_-]{0,63})?$/.test(label);
}

/** Prepare a single bound call on the ordinary user credential's accepted generation. */
export async function resolveDisplayLabelCall(nc: NatsConnection, space: string, credential: { connId: string; caller: EpCaller } &
  ({ bearer: string } | { exp: number; isCurrent(): boolean }),
  action: keyof typeof DISPLAY_LABEL_COMMANDS, deadlineMs = 10_000) {
  const command = DISPLAY_LABEL_COMMANDS[action];
  const deadline = Date.now() + deadlineMs;
  const checkCurrent = () => {
    if ("isCurrent" in credential && !credential.isCurrent())
      throw new EpEnvelopeError("unavailable", "The agent connection changed before the display label request was sent.", undefined, "not-executed");
  };
  checkCurrent();
  const { answer, responder } = await describeEndpoint(nc, space, AUTH_ENDPOINT, credential.caller, { deadlineMs });
  checkCurrent();
  if (answer.public)
    throw new EpEnvelopeError("unimplemented", `The auth service does not offer scoped display labels. ${DISPLAY_LABEL_UPGRADE}`, undefined, "not-executed");
  const exp = "bearer" in credential ? bearerExpiryMs(credential.bearer) / 1000 : credential.exp;
  const caller = await registryListingCaller(nc, space, credential.caller, { connId: credential.connId, exp });
  checkCurrent();
  if (!caller)
    throw new EpEnvelopeError("permission-denied", DISPLAY_LABEL_PERMISSION_DENIED, undefined, "not-executed");
  // Discovery can omit the command. Direct invocation pins its known schema and the answering
  // incarnation, then lets the broker and handler independently decide whether it may execute.
  const service = { endpoint: AUTH_ENDPOINT, owner: answer.descriptor.owner, caller: credential.caller, responder,
    commands: new Map([[command, { command, contract: DISPLAY_LABEL_CONTRACTS[command]!, class: "ephemeral",
      capability: TAGS_CAPABILITY, modes: [], targeted: false }]]) };
  return (args: Record<string, unknown>) => {
    checkCurrent();
    if (Date.now() >= deadline) throw new EpEnvelopeError("unavailable", "The display label request expired before it was sent.", undefined, "not-executed");
    return invokeCommand(nc, space, service, command, args, { caller, deadlineMs: deadline - Date.now(), noInstanceRepair: true });
  };
}
