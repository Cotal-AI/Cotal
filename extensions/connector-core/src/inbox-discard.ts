/** `cotal_inbox` with `discard: "history"`: clear the old channel posts a session has waiting, without showing them to it. */
import type { InboxItem, MeshAgent } from "./agent.js";
import { attributionSafe } from "./framing.js";

/** How many channels the reply names before it counts the rest. */
const NAMED_CHANNELS = 5;

const counted = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;
const label = (channel: string): string => `#${attributionSafe(channel).slice(0, 40)}`;
const mentioning = (n: number): string => (n ? ` (${n} ${n === 1 ? "mentions" : "mention"} you)` : "");

/** How many of `posts` came from each channel and how many of those mention this session, in words. Channels with a mention come
 *  first, then the largest. */
function byChannel(posts: readonly InboxItem[]): string {
  const counts = new Map<string, { posts: number; mentions: number }>();
  for (const { channel = "", mentionsMe } of posts) {
    const of = counts.get(channel) ?? { posts: 0, mentions: 0 };
    counts.set(channel, { posts: of.posts + 1, mentions: of.mentions + (mentionsMe ? 1 : 0) });
  }
  const all = [...counts].sort(([, a], [, b]) => b.mentions - a.mentions || b.posts - a.posts);
  const parts = all.slice(0, NAMED_CHANNELS).map(([channel, of]) => `${of.posts} from ${label(channel)}${mentioning(of.mentions)}`);
  const rest = all.slice(NAMED_CHANNELS).map(([, of]) => of);
  if (rest.length) {
    const total = (key: "posts" | "mentions"): number => rest.reduce((sum, of) => sum + of[key], 0);
    parts.push(`${total("posts")} from ${counted(rest.length, "more channel")}${mentioning(total("mentions"))}`);
  }
  return parts.join(", ");
}

/** What the session still has waiting, in words. */
function stillWaiting(items: readonly InboxItem[]): string {
  const of = (kind: InboxItem["kind"], backlog = false): number => items.filter((i) => i.kind === kind && (i.backlog === true) === backlog).length;
  const waiting = ([[of("dm"), "direct message"], [of("anycast"), "role request"], [of("channel"), "channel post"], [of("channel", true), "old channel post"]] as const)
    .filter(([n]) => n > 0).map(([n, one]) => counted(n, one));
  return waiting.length ? `Still waiting: ${waiting.join(", ")}.` : "Nothing else is waiting.";
}

/** Clear the old channel posts among `listed`, all of them or those of one channel, and say in counts what went and what stays. Old is
 *  what {@link InboxItem.backlog} marks. Every other message stays, and so does one that is not in `listed`. A channel nobody has and one
 *  with nothing to clear get the same answer. */
export function discardHistory(agent: MeshAgent, listed: ReadonlySet<string>, channel?: string): string {
  const old = agent.inboxPending().filter((i) => i.kind === "channel" && i.backlog && listed.has(i.recvKey) && (channel === undefined || i.channel === channel));
  const failed = old.length ? agent.drainInboxDeliveries(old.map((i) => i.recvKey)).failedAckKeys?.length ?? 0 : 0;
  const rest = stillWaiting(agent.inboxPending());
  if (!old.length) return `Cleared 0 old channel posts from your inbox${channel === undefined ? "" : ` for ${label(channel)}`}. ${rest}`;
  const one = old.length === 1;
  return [
    `Cleared ${counted(old.length, "old channel post")} from your inbox without showing ${one ? "it" : "them"}: ${byChannel(old)}.`,
    `${one ? "It stays" : "They stay"} in the channel's history as long as the channel keeps ${one ? "it" : "them"}. No cotal_* tool reads it, so if you need ${one ? "that post" : "those posts"}, ask the user.`,
    failed ? `The server did not confirm ${failed} of them, so ${failed === 1 ? "it" : "they"} may come back.` : "",
    rest,
  ].filter(Boolean).join(" ");
}
