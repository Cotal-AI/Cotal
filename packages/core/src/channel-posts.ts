// One page of a channel's retained posts, for an agent that asks for them.
import type { JsMsg } from "@nats-io/jetstream";
import type { CotalMessage, HistoryMessage } from "./types.js";

/** Which page of a channel's posts to read. */
export interface ChannelPostsOptions {
  /** The most posts the page may hold. */
  limit: number;
  /** Read the posts before this position. Without it the page holds the channel's newest posts. */
  before?: number;
  signal?: AbortSignal;
}

export interface ChannelPostsPage {
  /** Oldest first. `seq` is the post's position in the stream, `at` when the broker stored it, in milliseconds. */
  posts: { seq: number; at: number; msg: CotalMessage }[];
  /** Whether the channel still replays posts from before these. */
  older: boolean;
  /** False when the channel's replay is off. Nothing was read then. */
  replay: boolean;
}

/** What one read needs from its endpoint. */
export interface ChannelPostsSource {
  /** The channel's replay setting, read now, as a join reads it. */
  policy: () => Promise<{ replay: boolean; windowMs?: number }>;
  /** The stream's first and last position, and how many posts of this channel it holds. */
  held: () => Promise<{ first: number; last: number; count: number }>;
  /** Hands over the channel's posts from `start` to `end` in stream order. Stops when `active` says so. */
  read: (start: number, end: number, visit: (rows: readonly JsMsg[]) => Promise<void>, active: () => boolean) => Promise<unknown>;
  decode: (row: JsMsg) => HistoryMessage | undefined;
}

/** How long one page may take. */
const PAGE_TIMEOUT_MS = 10_000;

/** Reads the newest `limit` posts before a position, as far back as the channel replays.
 *
 *  A channel whose replay is off gives none, and a replay window ends the read where it ends a join's
 *  catch-up, so this read shows an agent no post that a fresh join would keep from it.
 *
 *  The broker cannot count back from a position. So the read takes a stretch of the stream that should
 *  hold the page, sized from how many posts of the channel the stream holds, and a longer one while the
 *  stretch holds fewer. */
export async function readChannelPosts(source: ChannelPostsSource, options: ChannelPostsOptions): Promise<ChannelPostsPage> {
  const { limit, before } = options;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error("a page of channel posts needs a positive whole number as its limit");
  if (before !== undefined && (!Number.isSafeInteger(before) || before < 1)) throw new Error("a channel position is a positive whole number");
  const signal = AbortSignal.any([AbortSignal.timeout(PAGE_TIMEOUT_MS), ...(options.signal ? [options.signal] : [])]);
  const policy = await source.policy();
  if (!policy.replay) return { posts: [], older: false, replay: false };
  const { first, last, count } = await source.held();
  const end = before === undefined ? last : Math.min(last, before - 1);
  if (count === 0 || end < first) {
    // The broker checks the right to read when a read opens, so a refusal never comes back as an empty channel.
    await source.read(last + 1, last, async () => {}, () => !signal.aborted);
    return { posts: [], older: false, replay: true };
  }
  const since = policy.windowMs === undefined ? 0 : Date.now() - policy.windowMs;
  let span = Math.ceil((last - first + 1) * Math.min(1, (2 * (limit + 1)) / count));
  for (;;) {
    signal.throwIfAborted();
    const start = Math.max(first, end - span + 1);
    const kept: ChannelPostsPage["posts"] = [];
    let outside = false;
    await source.read(start, end, async (rows) => {
      for (const row of rows) {
        const at = row.time.getTime();
        if (at < since) { outside = true; continue; }
        const msg = source.decode(row);
        if (!msg) continue;
        kept.push({ seq: row.seq, at, msg });
        if (kept.length > limit + 1) kept.shift();
      }
    }, () => !signal.aborted);
    signal.throwIfAborted();
    if (kept.length > limit || outside || start === first)
      return { posts: kept.slice(-limit), older: kept.length > limit, replay: true };
    span *= 4;
  }
}
