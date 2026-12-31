import { TimeoutError, type NatsConnection } from "@nats-io/transport-node";
import { bearerExpiryMs, decodeBearerPrincipal } from "./endpoint-dial.js";
import { DISPLAY_LABEL_COMMANDS, DISPLAY_LABEL_LIST_MANY, DISPLAY_LABEL_PURGE, DISPLAY_LABEL_PURGE_SCOPE, DISPLAY_LABEL_SERVICE_UPDATE, TAGS_CAPABILITY } from "./display-label-commands.js";
import { DISPLAY_LABEL_CONTRACTS, type DisplayLabelBatchData, type DisplayLabelClaimData, type DisplayLabelCommand, type DisplayLabelEditData, type DisplayLabelListData } from "./display-label-contract.js";
import type { EpAttributedReply } from "./endpoint-call.js";
import { EpEnvelopeError } from "./endpoint-error.js";
import { invokeCommand, resolveService } from "./endpoint-invoke.js";
import type { ResolvedCommand } from "./endpoint-caller.js";
import { assertLifecycleToken, AUTH_ENDPOINT, type EpCaller } from "./endpoint-subjects.js";
import { registryListingCaller } from "./registry-client.js";
import { connectOperation } from "./standalone-connect.js";

export const DISPLAY_LABEL_UPGRADE = "Display labels require a supported auth service and your own signed-in session with tags and channel read access.";

/** The sentence that tells a person outside a terminal how to look at a channel's labels after an unconfirmed clearing. */
export function labelReadback(space: string, channel: string): string {
  return `To check the labels, run \`cotal tags list ${channel.startsWith("-") ? `#${channel}` : channel} --space ${space}\` in a terminal.`;
}

/** What a caller that shows only text tells the person after a failed purge: the message and, when the outcome needs one, how to look at the labels. */
export function purgeFailureText(error: unknown): string {
  const { message, readback } = error as Error & { readback?: string };
  return readback ? `${message} ${readback}` : message;
}

/** The message is the whole truthful sentence for the outcome. `readback` says how to look at the labels when the outcome is not known. */
export class ChannelLabelPurgeError extends Error {
  constructor(readonly outcome: "not-executed" | "executed" | "unknown", readonly code: string, message: string, cause?: unknown, readonly readback?: string) {
    super(outcome === "executed" ? "Display labels: cleared. History and channel metadata were not removed."
      : `${message} ${outcome === "not-executed" ? "Nothing was removed." : "Nothing else was removed."}`, { cause });
  }
}

function purgeCaller(bearer: string): EpCaller {
  const { owner, actor } = decodeBearerPrincipal(bearer);
  const { act } = JSON.parse(Buffer.from(bearer.split(".")[1]!, "base64url").toString("utf8")) as { act?: { lifecycleUid?: string } };
  return { owner, actor, uid: assertLifecycleToken(act?.lifecycleUid ?? "", "display label purge lifecycle") };
}

function assertSupportedContract(declared: ResolvedCommand, command: keyof typeof DISPLAY_LABEL_CONTRACTS, capability: string) {
  const expected = DISPLAY_LABEL_CONTRACTS[command];
  if (declared.targeted || declared.class !== "ephemeral" || declared.capability !== capability ||
    declared.contract.input.closureDigest !== expected.input.closureDigest || declared.contract.output.closureDigest !== expected.output.closureDigest)
    throw new EpEnvelopeError("failed-precondition", "The auth service offers an unsupported display label contract.", undefined, "not-executed");
}

type PurgeResult = "cleared" | "restored-empty" | "lost";

export async function purgeDisplayLabelsOnAuth(nc: NatsConnection, opts: {
  servers: string; space: string; tls?: boolean; channel: string; bearer: string; sentinelCreds?: string;
  labelDiscoveryBearer?: string;
}, connId: string): Promise<PurgeResult> {
  const { space, channel, bearer } = opts;
  const caller = purgeCaller(bearer);
  let invoked = false;
  try {
    if (!opts.labelDiscoveryBearer)
      throw new EpEnvelopeError("failed-precondition", "A display label purge needs the signed-in session to find the auth service. Pass it as `labelDiscoveryBearer`.");
    const discovery = await connectOperation(opts.servers, { ...opts, bearer: opts.labelDiscoveryBearer }, { reconnect: false });
    let issued;
    let service;
    try {
      issued = await registryListingCaller(nc, space, caller, { connId, exp: bearerExpiryMs(bearer) / 1000 });
      service = await resolveService(discovery, space, AUTH_ENDPOINT, caller,
        { commands: [DISPLAY_LABEL_PURGE], optionalCommands: [DISPLAY_LABEL_PURGE] });
    } finally { await discovery.close(); }
    const declared = service.commands.get(DISPLAY_LABEL_PURGE);
    if (!declared)
      throw new EpEnvelopeError("unimplemented", "The auth service does not offer display labels.");
    assertSupportedContract(declared, DISPLAY_LABEL_PURGE, DISPLAY_LABEL_PURGE_SCOPE);
    if (!issued) throw new EpEnvelopeError("permission-denied", "You are not authorized to purge that channel.");
    invoked = true;
    const { reply } = await invokeCommand(nc, space, service, DISPLAY_LABEL_PURGE, { channel }, { caller: issued, noInstanceRepair: true });
    if (!reply.ok) {
      const outcome = reply.error.outcome ?? "unknown";
      throw new ChannelLabelPurgeError(outcome, reply.error.code, outcome === "unknown"
        ? "Display label clearing could not be confirmed." : reply.error.message, undefined, outcome === "unknown" ? labelReadback(space, channel) : undefined);
    }
    return (reply.data as { result: PurgeResult }).result;
  } catch (error) {
    if (error instanceof ChannelLabelPurgeError) throw error;
    const native = error instanceof EpEnvelopeError ? error : undefined;
    const outcome = !invoked ? "not-executed" : native?.outcome ?? "unknown";
    if (outcome === "unknown")
      throw new ChannelLabelPurgeError(outcome, native?.code ?? "unavailable", "Display label clearing could not be confirmed.", error, labelReadback(space, channel));
    throw new ChannelLabelPurgeError(outcome, native?.code ?? "unavailable",
      native?.message ?? "Display label support could not be checked.", error);
  }
}

export type SessionDisplayLabelCommand = Exclude<DisplayLabelCommand, typeof DISPLAY_LABEL_PURGE>;

/** Successful replies have passed the pinned stock output contract. */
export type SessionDisplayLabelReply<Command extends SessionDisplayLabelCommand> = EpAttributedReply & {
  reply: { ok: false } | { ok: true; data: Command extends typeof DISPLAY_LABEL_LIST_MANY ? DisplayLabelBatchData
    : Command extends typeof DISPLAY_LABEL_COMMANDS.list ? DisplayLabelListData
    : Command extends typeof DISPLAY_LABEL_COMMANDS.claim ? DisplayLabelClaimData : DisplayLabelEditData };
};

/** Resolve the label contract and the caller this connection may use on its class rail. */
export async function prepareDisplayLabelCall(nc: NatsConnection, space: string,
  credential: { caller: EpCaller; connId: string; readonly exp: number }, command: SessionDisplayLabelCommand, deadlineMs: number,
) {
  const deadline = performance.now() + deadlineMs;
  const remaining = () => {
    const ms = Math.floor(deadline - performance.now());
    if (ms <= 0) throw new EpEnvelopeError("unavailable", "The display label request expired before it was sent.", undefined, "not-executed");
    return ms;
  };
  const resolve = async (deadlineMs: number) => {
    const service = await resolveService(nc, space, AUTH_ENDPOINT, credential.caller, { commands: [command], optionalCommands: [command], deadlineMs });
    const declared = service.commands.get(command);
    if (!declared)
      throw new EpEnvelopeError("unimplemented", DISPLAY_LABEL_SERVICE_UPDATE, undefined, "not-executed");
    assertSupportedContract(declared, command, TAGS_CAPABILITY);
    return service;
  };
  const service = await resolve(deadlineMs);
  const { exp } = credential;
  const caller = await registryListingCaller(nc, space, credential.caller, { connId: credential.connId, exp }, Math.min(3000, remaining()))
    .catch((error: unknown) => {
      if (error instanceof TimeoutError)
        throw new EpEnvelopeError("deadline-exceeded", "The display label credential's accepted row did not answer in time.", undefined, "not-executed");
      throw error;
    });
  remaining();
  if (!caller)
    throw new EpEnvelopeError("permission-denied", `The credential cannot use display labels. ${DISPLAY_LABEL_UPGRADE}`, undefined, "not-executed");
  return { service, caller, resolve, remaining };
}

type DisplayLabelActionReply<Action extends keyof typeof DISPLAY_LABEL_COMMANDS> = EpAttributedReply & {
  reply: { data?: Action extends "list" ? DisplayLabelListData : Action extends "claim" ? DisplayLabelClaimData : DisplayLabelEditData };
};

/** Prepare a single bound call on the ordinary user credential's accepted generation. */
export async function resolveDisplayLabelCall<Action extends keyof typeof DISPLAY_LABEL_COMMANDS>(nc: NatsConnection, space: string,
  credential: { bearer: string; connId: string; caller: EpCaller }, action: Action, deadlineMs = 10_000): Promise<
    (args: Record<string, unknown>) => Promise<DisplayLabelActionReply<Action>>
  > {
  const command = DISPLAY_LABEL_COMMANDS[action];
  const { service, caller, remaining } = await prepareDisplayLabelCall(nc, space, {
    // Keep bearer decoding after Auth discovery and contract verification.
    caller: credential.caller, connId: credential.connId, get exp() { return bearerExpiryMs(credential.bearer) / 1000; },
  }, command, deadlineMs);
  return async (args) => await invokeCommand(nc, space, service, command, args, { caller, deadlineMs: remaining(), noInstanceRepair: true }) as
    DisplayLabelActionReply<Action>;
}
