import { TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { bearerExpiryMs, decodeBearerPrincipal } from "./endpoint-dial.js";
import { DISPLAY_LABEL_PURGE, DISPLAY_LABEL_SERVICE_UPDATE } from "./display-label-commands.js";
import { DISPLAY_LABEL_CONTRACTS, type DisplayLabelEditData, type DisplayLabelListData } from "./display-label-contract.js";
import type { EpAttributedReply } from "./endpoint-call.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { DISPLAY_LABEL_COMMANDS, TAGS_CAPABILITY } from "./endpoint-grants.js";
import { describeEndpoint, invokeCommand, resolveService } from "./endpoint-invoke.js";
import { assertLifecycleToken, AUTH_ENDPOINT, type EpCaller } from "./endpoint-subjects.js";
import { registryListingCaller } from "./registry-client.js";
import { connectOperation } from "./standalone-connect.js";

export const DISPLAY_LABEL_UPGRADE = "Display labels require a supported auth service and your own signed-in session with tags and channel read access.";

export class ChannelLabelPurgeError extends Error {
  constructor(readonly outcome: "not-executed" | "executed" | "unknown", readonly code: string, message: string, cause?: unknown) {
    super(`${message} ${outcome === "not-executed" ? "Nothing was removed." : "Nothing else was removed."}`, { cause });
  }
}

function purgeCaller(bearer: string): EpCaller {
  const { owner, actor } = decodeBearerPrincipal(bearer);
  const { act } = JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString("utf8")) as { act?: { lifecycleUid?: string } };
  return { owner, actor, uid: assertLifecycleToken(act?.lifecycleUid ?? "", "display label purge lifecycle") };
}

export async function purgeDisplayLabelsOnAuth(nc: NatsConnection, opts: {
  servers: string; space: string; tls?: boolean; channel: string; bearer: string; sentinelCreds?: string;
  labelDiscoveryBearer?: string;
}, connId: string): Promise<"cleared" | "restored-empty"> {
  const { space, channel, bearer } = opts;
  const caller = purgeCaller(bearer);
  let invoked = false;
  try {
    let discovery = nc;
    if (opts.labelDiscoveryBearer) {
      discovery = await connectOperation(opts.servers, { ...opts, bearer: opts.labelDiscoveryBearer }, { reconnect: false });
    }
    let issued;
    let described;
    try {
      issued = await registryListingCaller(nc, space, caller, { connId, exp: bearerExpiryMs(bearer) / 1000 });
      if (discovery === nc && !issued)
        throw new EpEnvelopeError("unimplemented", "The auth service does not offer display labels.");
      described = await describeEndpoint(discovery, space, AUTH_ENDPOINT, discovery === nc ? issued! : caller);
    } finally { if (discovery !== nc) await discovery.close(); }
    const { answer, responder } = described;
    if (!answer.descriptor.clusters.some(cluster => cluster.commands.includes(DISPLAY_LABEL_PURGE)))
      throw new EpEnvelopeError("unimplemented", "The auth service does not offer display labels.");
    if (!issued) throw new EpEnvelopeError("permission-denied", "You are not authorized to purge that channel.");
    const command = DISPLAY_LABEL_PURGE;
    const service = { endpoint: AUTH_ENDPOINT, owner: answer.descriptor.owner, caller, responder,
      commands: new Map([[command, { command, contract: DISPLAY_LABEL_CONTRACTS[command], class: "ephemeral", capability: "admin", targeted: false, modes: [] }]]) };
    invoked = true;
    const { reply, labelPurge } = await invokeCommand(nc, space, service, command, { channel }, { caller: issued, noInstanceRepair: true });
    if (!reply.ok) {
      const outcome = reply.error.outcome ?? "unknown";
      throw new ChannelLabelPurgeError(outcome, reply.error.code, outcome === "unknown"
        ? "Display label clearing could not be confirmed." : reply.error.message);
    }
    if (!labelPurge) throw new EpEnvelopeError("internal", "The display label purge reply has no completion receipt.", undefined, "unknown");
    return labelPurge;
  } catch (error) {
    if (error instanceof ChannelLabelPurgeError) throw error;
    const native = error instanceof EpEnvelopeError ? error : undefined;
    const outcome = !invoked ? "not-executed" : native?.outcome ?? "unknown";
    if (outcome === "unknown")
      throw new ChannelLabelPurgeError(outcome, native?.code ?? "unavailable", "Display label clearing could not be confirmed.", error);
    throw new ChannelLabelPurgeError(outcome, native?.code ?? "unavailable",
      native?.message ?? "Display label support could not be checked.", error);
  }
}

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
