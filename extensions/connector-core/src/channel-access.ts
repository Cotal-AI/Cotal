import { isConcreteChannel, PLUGIN_CHANNEL_ROOT, type ChannelAccess } from "@cotal-ai/core";

export const hasPluginRoot = (channel: string) => channel === PLUGIN_CHANNEL_ROOT || channel.startsWith(`${PLUGIN_CHANNEL_ROOT}.`);

export function defaultPostChannel(access: ChannelAccess, reading: readonly string[], route: "legacy" | "isolated" | undefined): string | undefined {
  return reading.find((channel) => isConcreteChannel(channel) && (access.state === "open" ||
    ((route !== undefined || !hasPluginRoot(channel)) && access.canPost(channel, route === "isolated"))));
}

/** One direction of a connection's channel rights, as every surface shows it. A family with an excluded
 *  channel is named and marked, rights this connection does not know read as unknown, and `none` is
 *  said only where it knows them and they are empty. */
export function channelAccessList(state: ChannelAccess["state"] | undefined, whole: readonly string[], partial: readonly string[] | undefined, none: string): string {
  const named = [...whole.map((channel) => `#${channel}`), ...(partial ?? []).map((channel) => `#${channel} (partly)`)];
  if (named.length) return named.join(", ");
  return state === "unknown" ? "unknown" : none;
}

export function channelAccessNotice(access: ChannelAccess): string {
  if (access.unreadable) return " The channel rights of this connection are unknown: its credential's channel permissions could not be read.";
  if (access.state === "unknown") return " The channel rights of this connection are unknown; no new permission is assumed.";
  return access.state === "last-known"
    ? " Using last-known channel rights. A new permission may need the owner's change to reach this agent."
    : "";
}

/** Why a call on a channel is refused here. Rights this connection does not know are no denial, so it says that instead. */
export function outsideChannelAccess(direction: "read" | "post", access: ChannelAccess): string {
  if (access.state === "unknown") return `this connection cannot tell whether your ${direction} ACL covers it`;
  const list = direction === "read" ? channelAccessList(access.state, access.read, access.partialRead, "none") : channelAccessList(access.state, access.post, access.partialPost, "none");
  return `it's outside your ${direction} ACL (${direction === "read" ? "allowSubscribe" : "allowPublish"}: ${list})`;
}

/** A post refused here, before anything was sent. */
export class PostRefused extends Error {}

export function partialChannelAccessNotice(access: ChannelAccess): string {
  const describe = (kind: string, channels: readonly string[] | undefined) => channels?.length
    ? ` Partial ${kind} access under ${channels.map((channel) => `#${channel}`).join(", ")}; some channels are excluded.`
    : "";
  return describe("read", access.partialRead) + describe("post", access.partialPost);
}

/** The grants of one connection with their freshness, as a connect result states them. */
export function channelAccessLine(joined: readonly string[], access: ChannelAccess): string {
  const notice = (channelAccessNotice(access) + partialChannelAccessNotice(access)).trim();
  return `Reads ${channelAccessList("current", joined, undefined, "none")}; may join ${channelAccessList(access.state, access.read, access.partialRead, "none")}; may post to ${channelAccessList(access.state, access.post, access.partialPost, "none")}.${notice ? `\n${notice}` : ""}`;
}
