import { EP_ERROR_CODES, EpEnvelopeError } from "./endpoint-error.js";
import { randomUUID } from "node:crypto";
import { isPlane3DeliveryFrame } from "./endpoint-delivery-frame.js";
import { LIVE_CHANNEL_ENDPOINT, LIVE_CHANNEL_LIST_CONTRACTS, type LiveChannelJoin, type LiveChannelPage } from "./live-channel-contract.js";
import { DescribeNoResponders } from "./endpoint-caller.js";
import { LIVE_RIGHTS_ASK_COMMAND, LIVE_RIGHTS_ASK_MINT_ENABLED, MAX_LIVE_RIGHTS_WAIT_MS, type LiveRightsAskStatus, type LiveRightsWireAsk, type LiveRightsWireQuery, type LiveRightsWireView } from "./live-rights-wire.js";
import type { CotalEndpoint } from "./endpoint.js";
import type { HistoryPage } from "./endpoint-options.js";
import type { ChannelPostsOptions, ChannelPostsPage } from "./channel-posts.js";
import { assertPartsSerializable, type MulticastOptions } from "./endpoint-messaging.js";
import { isConcreteChannel } from "./subjects.js";
import type { CotalMessage, Delivery, MessageMeta } from "./types.js";

type Endpoint = Pick<CotalEndpoint, "invokeService">;

async function call<T>(endpoint: Endpoint, command: string, args: Record<string, unknown>, signal?: AbortSignal, deadlineMs?: number): Promise<T> {
  const { reply } = await endpoint.invokeService(LIVE_CHANNEL_ENDPOINT, command, args, { signal, deadlineMs });
  if (!reply.ok) {
    const error = reply.error;
    if (!error) throw new EpEnvelopeError("unavailable", "channel delivery did not return a decision");
    const code = EP_ERROR_CODES.find(known => known === error.code) ?? "unavailable";
    throw new EpEnvelopeError(code, error.message, error.details, error.outcome);
  }
  return reply.data as T;
}

export async function readOwnLiveRights(endpoint: Endpoint & Pick<CotalEndpoint, "describeService">,
  options: LiveRightsWireQuery & { signal?: AbortSignal } = {},
): Promise<LiveRightsWireView | "unavailable" | undefined> {
  const { signal, afterRevision, waitMs } = options;
  const args = { rights: { ...(afterRevision !== undefined && { afterRevision }), ...(waitMs !== undefined && { waitMs }) } };
  try {
    const surface = await endpoint.describeService(LIVE_CHANNEL_ENDPOINT, { signal, reportNoResponders: true });
    const list = surface.commands.get("list");
    if (list?.contract.input.closureDigest !== LIVE_CHANNEL_LIST_CONTRACTS.list?.input.closureDigest) return undefined;
  } catch (error) {
    if (error instanceof DescribeNoResponders) return undefined;
    throw error;
  }
  const data = await call<{ rights?: LiveRightsWireView | "unavailable" }>(endpoint, "list", args, signal, MAX_LIVE_RIGHTS_WAIT_MS + 5_000);
  return data?.rights;
}

export function askLiveRight(endpoint: Endpoint, input: LiveRightsWireAsk, signal?: AbortSignal): Promise<LiveRightsAskStatus> {
  return call(endpoint, LIVE_RIGHTS_ASK_COMMAND, { rights: input.rights, reason: input.reason }, signal);
}

export async function canAskLiveRight(endpoint: Pick<CotalEndpoint, "describeService" | "mediatedChannels">): Promise<boolean> {
  if (!LIVE_RIGHTS_ASK_MINT_ENABLED || !endpoint.mediatedChannels) return false;
  try { return (await endpoint.describeService(LIVE_CHANNEL_ENDPOINT)).commands.has(LIVE_RIGHTS_ASK_COMMAND); }
  catch { return false; }
}

/** Ask the posting route for an exact channel decision without publishing a message. */
export async function checkLiveChannelPost(endpoint: Endpoint, channel: string, signal?: AbortSignal): Promise<boolean> {
  const reply = await call<{ decision?: "allowed" }>(endpoint, "post", { channel, check: true }, signal);
  return reply?.decision === "allowed";
}

export function joinLiveChannel(endpoint: Endpoint, channel: string, signal?: AbortSignal): Promise<LiveChannelJoin> {
  return call(endpoint, "join", { channel }, signal);
}

export function leaveLiveChannel(endpoint: Endpoint, channel: string, generation: string, signal?: AbortSignal): Promise<void> {
  return call(endpoint, "leave", { channel, generation }, signal);
}

export async function readLiveChannelPage(endpoint: Endpoint, channel: string, options: { after?: number; generation?: string; limit?: number; signal?: AbortSignal } = {}): Promise<{
  entries: { sequence: number; message: CotalMessage }[]; cursor: number; complete: boolean;
}> {
  const { after, generation, limit, signal } = options;
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))
    throw new EpEnvelopeError("bad-request", "channel history limit must be a positive whole number", undefined, "not-executed");
  const page = await call<LiveChannelPage>(endpoint, "list", { channel, ...(after !== undefined && { after, generation }), ...(limit !== undefined && { limit: Math.min(limit, 100) }) }, signal);
  const entries = page.entries.map(entry => {
    const message: unknown = JSON.parse(entry.message);
    const frame = { version: 1, channel, msg: message };
    if (!isPlane3DeliveryFrame(frame)) throw new EpEnvelopeError("unavailable", "channel delivery returned a malformed message");
    return { sequence: entry.sequence, message: frame.msg };
  });
  return { entries, cursor: page.cursor, complete: page.complete };
}

export async function readLiveChannelHistory(endpoint: Endpoint, channel: string, limit?: number, signal?: AbortSignal): Promise<HistoryPage> {
  const { entries, complete } = await readLiveChannelPage(endpoint, channel, { limit, signal });
  return { items: entries.map(entry => entry.message), complete };
}

/** The newest posts of a channel, in a space whose channels are read through its delivery service. That
 *  service gives no positions to page back from, so an earlier page is refused. */
export async function readLiveChannelPosts(endpoint: Endpoint, channel: string, { limit, before, signal }: ChannelPostsOptions): Promise<ChannelPostsPage> {
  if (before !== undefined)
    throw new EpEnvelopeError("unimplemented", "this space gives only the newest posts of a channel", undefined, "not-executed");
  const { entries, complete } = await readLiveChannelPage(endpoint, channel, { limit, signal });
  return { posts: entries.map(({ sequence, message }) => ({ seq: sequence, at: message.ts, msg: message })), older: !complete, replay: true };
}

interface Subscription extends LiveChannelJoin {
  scope: AbortController;
}

/** A mediated subscriber advances its retained cursor only after its existing inbox handler acks. */
export class LiveChannelReader {
  private readonly subscriptions = new Map<string, Subscription>();
  private readonly joining = new Map<string, Promise<void>>();
  private readonly lifetime = new AbortController();

  constructor(private readonly endpoint: Endpoint, private readonly ownerId: string,
    private readonly deliver: (msg: CotalMessage, delivery: Delivery, meta: MessageMeta) => void,
    private readonly warn: (error: unknown) => void) {}

  channels(): string[] { return [...this.subscriptions.keys()]; }

  async post(text: string, options?: MulticastOptions): Promise<{ msg: CotalMessage; seq: number; duplicate: boolean }> {
    const channel = options?.channel ?? this.channels()[0];
    if (!channel || !isConcreteChannel(channel)) throw new EpEnvelopeError("bad-request", "name a concrete channel or join one first", undefined, "not-executed");
    const id = randomUUID();
    const parts = options?.parts ?? [{ kind: "text" as const, text }];
    assertPartsSerializable(parts);
    const content = JSON.stringify({ parts, mentions: options?.mentions,
      replyTo: options?.replyTo, contextId: options?.contextId });
    const reply = await call<{ sequence: number; duplicate: boolean; message: string }>(this.endpoint, "post", { channel, id, content }, this.lifetime.signal);
    const frame = { version: 1, channel, msg: JSON.parse(reply.message) as unknown };
    if (!isPlane3DeliveryFrame(frame) || frame.msg.from.id !== this.ownerId || frame.msg.id !== id)
      throw new EpEnvelopeError("unavailable", "channel delivery returned no matching post receipt");
    return { msg: frame.msg, seq: reply.sequence, duplicate: reply.duplicate };
  }

  async join(channel: string): Promise<{ joined: boolean; backfilled: number; durable: boolean }> {
    if (this.subscriptions.has(channel)) return { joined: false, backfilled: 0, durable: true };
    let active = this.joining.get(channel);
    if (active) { await active; return { joined: false, backfilled: 0, durable: true }; }
    active = this.startChannel(channel);
    this.joining.set(channel, active);
    try { await active; return { joined: true, backfilled: 0, durable: true }; }
    finally { this.joining.delete(channel); }
  }

  private async startChannel(channel: string): Promise<void> {
    const membership = await joinLiveChannel(this.endpoint, channel, this.lifetime.signal);
    this.lifetime.signal.throwIfAborted();
    const sub = { ...membership, scope: new AbortController() };
    this.subscriptions.set(channel, sub);
    void this.pump(channel, sub).catch(error => { if (!sub.scope.signal.aborted) this.warn(error); });
  }

  async leave(channel: string): Promise<{ left: boolean }> {
    await this.joining.get(channel);
    const sub = this.subscriptions.get(channel);
    if (!sub) return { left: false };
    await leaveLiveChannel(this.endpoint, channel, sub.generation, this.lifetime.signal);
    sub.scope.abort();
    this.subscriptions.delete(channel);
    return { left: true };
  }

  stop(): void {
    this.lifetime.abort();
    for (const sub of this.subscriptions.values()) sub.scope.abort();
    this.subscriptions.clear();
  }

  private async pump(channel: string, sub: Subscription): Promise<void> {
    const { signal } = sub.scope;
    while (!signal.aborted) {
      try {
        const page = await readLiveChannelPage(this.endpoint, channel, { after: sub.cursor, generation: sub.generation, limit: 1, signal });
        for (const { sequence, message } of page.entries) {
          if (signal.aborted) return;
          if (message.from.id !== this.ownerId && !await this.surfaced(message, signal)) break;
          sub.cursor = sequence;
        }
        if (page.entries.length === 0 || sub.cursor === page.entries.at(-1)?.sequence) sub.cursor = page.cursor;
      } catch (error) {
        if (signal.aborted) return;
        if (error instanceof EpEnvelopeError && (error.code === "permission-denied" || error.code === "failed-precondition")) {
          if (this.subscriptions.get(channel) === sub) this.subscriptions.delete(channel);
          return;
        }
        this.warn(error);
      }
      if (!signal.aborted) await new Promise(resolve => setTimeout(resolve, 400));
    }
  }

  private surfaced(message: CotalMessage, signal: AbortSignal): Promise<boolean> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { resolve(false); return; }
      const finish = (accepted: boolean) => { signal.removeEventListener("abort", cancel); resolve(accepted); };
      const cancel = () => finish(false);
      signal.addEventListener("abort", cancel, { once: true });
      try {
        this.deliver(message, { durable: true, ack: () => finish(true), nak: () => finish(false) }, { historical: false, kind: "channel" });
      } catch (error) {
        signal.removeEventListener("abort", cancel);
        reject(error);
      }
    });
  }
}
