import { channelRoute, PLUGIN_CHANNEL_ROOT } from "./plugin-channel-route.js";
import { chatStream, chatSubject, spacePrefix } from "./subjects.js";

/** History recovery uses the same freshness boundary as stored channel copies. */
export const PLUGIN_CHANNEL_CATCHUP_AGE_MS = 5 * 60_000;

/** `backlog` for a post the broker stored more than {@link PLUGIN_CHANNEL_CATCHUP_AGE_MS} ago: its timestamp against this computer's clock. */
export const storedLongAgo = (row: { time: Date }): { backlog?: true } =>
  (Date.now() - row.time.getTime() > PLUGIN_CHANNEL_CATCHUP_AGE_MS ? { backlog: true } : {});

/** A literal reserved root selects the plugin rail only while the space has switched on. */
export function isRoutedPluginChannel(enabled: boolean | undefined, channel: string): boolean {
  return enabled === true && (channel === PLUGIN_CHANNEL_ROOT || channel.startsWith(`${PLUGIN_CHANNEL_ROOT}.`));
}

export function channelSubjectInSpace(space: string, subject: string): boolean {
  return subject.startsWith(`${spacePrefix(space)}.`);
}

export function endpointChannelRoute(space: string, enabled: boolean | undefined, channel: string) {
  if (!enabled) return {
    kind: "chat" as const,
    stream: chatStream(space),
    subject: (owner: string, actor: string) => chatSubject(space, owner, actor, channel),
  };
  const wildcard = channelRoute(space, "*", "*", channel, "isolated");
  return {
    kind: wildcard.rail.kind,
    stream: wildcard.stream,
    subject: (owner: string, actor: string) => owner === "*" && actor === "*"
      ? wildcard.subject : channelRoute(space, owner, actor, channel, "isolated").subject,
  } as const;
}
