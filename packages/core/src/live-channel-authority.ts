import { EpEnvelopeError } from "./endpoint-error.js";
import type { EpServeContext } from "./endpoint-serve.js";
import { isIssuedCaller } from "./endpoint-subjects.js";
import { EVENT_CHANNEL_PREFIX } from "./event-channel.js";
import type { NativeConnectionBinding } from "./native-connection.js";
import { PLUGIN_CHANNEL_ROOT } from "./plugin-channel-route.js";
import type { StatedPublisherConnection } from "./request-account.js";
import { assertValidChannel, isConcreteChannel, parsePrincipalKey, principalKey } from "./subjects.js";
import type { LiveRight, LiveRightsAskStatus, LiveRightsWireView } from "./live-rights-wire.js";
import type { ControlReply } from "./types.js";

export interface LiveRightsTarget {
  space: string;
  owner: string;
  actor: string;
  lifecycleUid: string;
}

export type LiveChannelAction = "read" | "post";

export type LiveChannelDecision = {
  decision: "allowed" | "denied" | "unavailable";
  revision?: number;
  /** Membership issued before this revision cannot resume on a later grant. */
  cutRevision?: number;
  /** Count of expired channel grant rows covering this right. */
  expiredGrants?: number;
};

/** Host-only authority. The requester cannot supply these connection coordinates in its payload. */
export interface LiveChannelAuthority extends LiveRightsCallerAuthority {
  readLiveChannel(target: LiveRightsTarget, action: LiveChannelAction, channel: string): Promise<LiveChannelDecision>;
  /** Immutable channel profile, independent of current mediation readiness. */
  channelProfile(target: LiveRightsTarget): Promise<"native" | "mediated" | "unavailable">;
}

export interface LiveRightsCallerAuthority {
  resolveLiveRightsCaller(connection: NativeConnectionBinding & { owner: string; actor: string; generation?: string }): Promise<LiveRightsTarget>;
}

export interface LiveRightsWireAuthority extends LiveRightsCallerAuthority {
  current(target: LiveRightsTarget): Promise<LiveRightsWireView>;
  ask?(target: LiveRightsTarget, rights: readonly LiveRight[], reason: string): Promise<LiveRightsAskStatus>;
}

/** Host wiring for an attributed request reader. The resolver uses the host's trusted broker view. */
export interface LiveRightsAdmission {
  space: string;
  serverIdFor: (publisher: StatedPublisherConnection) => Promise<string | undefined>;
}

export interface LiveChannelAdmission extends LiveRightsAdmission { authority: LiveChannelAuthority }

const unavailable = () => new EpEnvelopeError("unavailable", "the current channel right could not be verified", undefined, "not-executed");
const denied = () => new EpEnvelopeError("permission-denied", "the current channel right does not permit this request", undefined, "not-executed");

export function liveChannelName(value: unknown): string {
  if (typeof value !== "string" || !isConcreteChannel(value))
    throw new EpEnvelopeError("bad-request", "a concrete channel is required", undefined, "not-executed");
  try { assertValidChannel(value); }
  catch { throw new EpEnvelopeError("bad-request", "a valid channel is required", undefined, "not-executed"); }
  if (value === PLUGIN_CHANNEL_ROOT || value.startsWith(`${PLUGIN_CHANNEL_ROOT}.`) || value.startsWith(EVENT_CHANNEL_PREFIX))
    throw new EpEnvelopeError("unimplemented", "this channel does not support live rights", undefined, "not-executed");
  return value;
}

export async function resolveLiveRightsRequest(
  admission: LiveRightsAdmission, authority: LiveRightsCallerAuthority, context: EpServeContext,
): Promise<LiveRightsTarget> {
  const { publisherConnection: publisher, subject: { caller } } = context;
  if (!publisher) throw unavailable();
  if (principalKey(caller.owner, caller.actor).key !== publisher.principal) throw denied();
  try {
    const serverId = await admission.serverIdFor(publisher);
    if (!serverId || !/^N[A-Z2-7]{55}$/.test(serverId)) throw unavailable();
    const target = await authority.resolveLiveRightsCaller({ owner: caller.owner, actor: caller.actor, serverId, cid: publisher.cid,
      ...(isIssuedCaller(caller) ? { generation: caller.generation } : {}) });
    if (target.space !== admission.space || target.owner !== caller.owner || target.actor !== caller.actor ||
        target.lifecycleUid !== caller.uid) throw denied();
    return target;
  } catch (error) {
    if (error instanceof EpEnvelopeError && error.code === "permission-denied") throw denied();
    throw unavailable();
  }
}

/** Use this at the serving boundary; only the request-account transport supplies publisher proof. */
export async function authorizeLiveChannel(
  admission: LiveChannelAdmission, context: EpServeContext, action: LiveChannelAction | undefined, channel: string,
): Promise<LiveRightsTarget> {
  const name = liveChannelName(channel);
  const target = await resolveLiveRightsRequest(admission, admission.authority, context);
  if (action === undefined) return target;
  await requireLiveChannelRight(admission.authority, target, action, name);
  return target;
}

/** Use the verified request target and read the channel's effective authority at release. */
export async function requireLiveChannelRight(authority: LiveChannelAuthority, target: LiveRightsTarget, action: LiveChannelAction, channel: string): Promise<LiveChannelDecision> {
  let result: LiveChannelDecision;
  try { result = await authority.readLiveChannel(target, action, liveChannelName(channel)); }
  catch (error) {
    if (error instanceof EpEnvelopeError && (error.code === "bad-request" || error.code === "unimplemented")) throw error;
    throw unavailable();
  }
  if (result?.decision === "allowed") return result;
  if (result?.decision === "denied") throw denied();
  throw unavailable();
}

export const deliveryProfileRefusal = (operation: string): ControlReply => ({ ok: false, code: "unavailable",
  error: `${operation}: native channel delivery is not available for this admission` });

export async function readChannelAdmissionProfile(read: LiveChannelAuthority["channelProfile"] | undefined, space: string,
  principal: string, lifecycleUid: string): Promise<"native" | "mediated" | "unavailable"> {
  if (!read) return "native";
  const caller = parsePrincipalKey(principal);
  if (!caller) return "unavailable";
  try { return await read({ space, ...caller, lifecycleUid }); }
  catch { return "unavailable"; }
}
