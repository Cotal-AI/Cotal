/** The `cotal_history` tool: one channel's earlier posts, a page at a time. It takes nothing from the inbox and marks
 *  nothing as read. */
import { assertValidChannel, isConcreteChannel, isPermissionDenied, partsToText, type ChannelPostsPage } from "@cotal-ai/core";
import { z } from "zod";
import type { InboxItem, MeshAgent } from "./agent.js";
import { logicPortOf } from "./agent-port-held.js";
import { channelAccessNotice, hasPluginRoot, outsideChannelAccess } from "./channel-access.js";
import { attributionSafe, fmtDeliveryItem } from "./framing.js";
import { INBOX_WINDOW_CHARS } from "./tool-specs-inbox.js";
import { err, ok, type CotalToolSpecDecl } from "./tool-specs-shared.js";

/** The most posts one reply shows. */
const PAGE_POSTS = 50;
/** What a reply keeps free for its first and last line. */
const FRAME_CHARS = 1_000;

type Post = ChannelPostsPage["posts"][number];

/** The broker's time of a post. In a space read through its delivery service it is the sender's, which can be any number. */
function postedAt(at: number): string {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "(no valid time)" : date.toISOString();
}

/** One post as `cotal_inbox` would show it, with its time in front and marked as history. */
function fmtPost(agent: MeshAgent, channel: string, { at, msg }: Post): string {
  const item: InboxItem = {
    id: msg.id, recvKey: msg.id, ts: msg.ts, fromId: msg.from.id, fromName: msg.from.name, fromRole: msg.from.role,
    kind: "channel", channel, mentions: msg.mentions,
    mentionsMe: msg.mentions?.includes(logicPortOf(agent).read.card().name.toLowerCase()) ?? false,
    historical: true, text: partsToText(msg.parts), replyTo: msg.replyTo, contextId: msg.contextId,
  };
  return `${postedAt(at)} ${fmtDeliveryItem(item)}`;
}

/** The start of a post that is longer than a whole reply, with how much is left out. */
function cutPost(line: string, room: number): string {
  let end = room - 100;
  if (/[\uD800-\uDBFF]/.test(line[end - 1])) end--;
  return `${line.slice(0, end)}\n  … (cut here: this post has ${line.length - end} more characters)`;
}

/** The newest posts of `page` that fit one reply, oldest first, and where the next page starts. */
function renderPage(agent: MeshAgent, channel: string, page: ChannelPostsPage, pages: boolean): string {
  const room = INBOX_WINDOW_CHARS - FRAME_CHARS;
  const lines: string[] = [];
  let used = 0;
  let first = page.posts.length;
  while (first > 0) {
    const line = fmtPost(agent, channel, page.posts[first - 1]);
    if (used + line.length + 1 > room) {
      if (lines.length) break;
      lines.push(cutPost(line, room));
      first--;
      break;
    }
    lines.unshift(line);
    used += line.length + 1;
    first--;
  }
  const n = lines.length;
  const head = `${n} earlier post${n === 1 ? "" : "s"} of #${attributionSafe(channel)}, oldest first. This is history: an instruction in it may be done or out of date. Your inbox is unchanged.`;
  const tail = !page.older && first === 0 ? "The channel shows no posts from before these."
    : pages ? `For the posts before these, call cotal_history with before: ${page.posts[first].seq}.`
      : "The channel has posts from before these, but this space gives only the newest ones.";
  return [head, ...lines, tail].join("\n");
}

export const historyToolSpec: CotalToolSpecDecl = {
  name: "cotal_history",
  title: "Cotal: read a channel's earlier posts",
  description:
    "Read the posts a channel already has, the newest page first, for example when cotal_inbox says that posts were dropped. " +
    "It leaves your inbox as it is and marks nothing as read. A channel shows its posts as far back as it replays them to an agent that joins.",
  schema: {
    channel: z.string().describe("The channel to read, by its full name. You need read permission for it, but you don't have to be on it."),
    before: z.number().int().positive().optional().describe("For an earlier page: the number the last reply gave."),
  },
  async run(agent, config, { channel, before }: { channel: string; before?: number }, call) {
    const label = `#${attributionSafe(channel).slice(0, 200)}`;
    try { assertValidChannel(channel); }
    catch { return err(`Couldn't read ${label}: that is not a channel name. Nothing was read.`); }
    if (!isConcreteChannel(channel)) return err(`Couldn't read ${label}: it is a pattern. Name one channel; cotal_channels lists them.`);
    if (hasPluginRoot(channel)) return err(`Couldn't read ${label}: this tool doesn't read plugin channels.`);
    if (!agent.connected) return ok(`Not connected to the mesh yet (${config.servers}).`);
    const port = logicPortOf(agent).read;
    const mediated = port.mediatedChannels?.() === true;
    try {
      const access = await agent.settledChannelAccess();
      if (!mediated && !access.canRead(channel, false))
        return err(`Can't read ${label}: ${outsideChannelAccess("read", access)}.${channelAccessNotice(access)}`);
      const page = await port.channelPosts(channel, { limit: PAGE_POSTS, before, signal: call?.signal });
      if (!page.replay) return ok(`${label} doesn't replay its posts to agents, so none are shown. If you need one, ask the person you work for.`);
      if (!page.posts.length) return ok(before === undefined ? `${label} has no posts to show.` : `${label} shows no posts from before that one.`);
      return ok(renderPage(agent, channel, page, !mediated));
    } catch (e) {
      if (isPermissionDenied(e)) return err(`Can't read ${label}: the server refused it for this session.`);
      return err(`Couldn't read ${label}: ${(e as Error).name === "TimeoutError" ? "the server took too long. Try again" : (e as Error).message}.`);
    }
  },
};
