// Where the ordinary chat stream and each plugin channel stand, and recall from a saved position, as an
// internal component of CotalEndpoint. It reads the endpoint's shared state when it uses it.
import type { ConnectionState } from "./endpoint-connection-state.js";
import { isRoutedPluginChannel } from "./endpoint-channel-route.js";
import type { EndpointIdentity } from "./endpoint-identity.js";
import type { EndpointParts } from "./endpoint-parts.js";
import { readPluginChannelRouteProjection } from "./plugin-channel-projection.js";
import { isConcreteChannel } from "./subjects.js";
import type { CotalMessage } from "./types.js";

/** A retained position on one concrete plugin channel. It carries no authority. */
export interface PluginChannelPosition {
  readonly space: string;
  readonly channel: string;
  readonly epoch: number;
  readonly seq: number;
}

/** What the component reads from its endpoint. Every method is looked up on the endpoint at call time,
 *  so a member a caller replaced on the endpoint is the one that runs. */
export interface EndpointChannelPositionsDeps {
  channelRoutingMode: () => "legacy" | "isolated" | undefined;
  chatFrontier: () => Promise<number>;
}

export class EndpointChannelPositions {
  constructor(private readonly identity: Readonly<EndpointIdentity>, private readonly conn: Readonly<ConnectionState>, private readonly deps: EndpointChannelPositionsDeps, private readonly parts: Pick<EndpointParts, "history">) {}

  /** A saved plugin position must agree with both this bind and the current registry,
   *  even if a switch finished before this connection was cut. */
  private async inPluginEpoch<T>(channel: string, epoch: number | undefined, read: (epoch: number) => Promise<T>): Promise<T> {
    const nc = this.conn.nc;
    if (!nc || epoch === undefined || this.deps.channelRoutingMode() !== "isolated" || this.conn.pluginChannelEpoch !== epoch ||
        !isConcreteChannel(channel) || !isRoutedPluginChannel(true, channel))
      throw new Error("plugin channel position is no longer current");
    const verify = async () => {
      const projection = await readPluginChannelRouteProjection(nc, this.identity.space);
      if (!projection.enabled || projection.epoch !== epoch || this.conn.nc !== nc ||
          this.deps.channelRoutingMode() !== "isolated" || this.conn.pluginChannelEpoch !== epoch)
        throw new Error("plugin channel position is no longer current");
    };
    await verify();
    const result = await read(epoch);
    await verify();
    return result;
  }

  /** A position for recall on this isolated plugin channel only. */
  bound(channel: string): Promise<PluginChannelPosition> {
    return this.inPluginEpoch(channel, this.conn.pluginChannelEpoch, async epoch => ({
      space: this.identity.space, channel, epoch, seq: await this.parts.history.channelFrontier(channel),
    }));
  }

  /** The CHAT stream frontier or the last matching plugin sequence. Never mix the two positions. */
  async channelFrontier(channel: string): Promise<number> {
    if (!isRoutedPluginChannel(true, channel)) return this.deps.chatFrontier();
    const mode = this.deps.channelRoutingMode();
    if (mode === undefined) throw new Error("channel routing is not ready");
    const epoch = this.conn.pluginChannelEpoch;
    const seq = await this.parts.history.channelFrontier(channel);
    if (this.deps.channelRoutingMode() !== mode || this.conn.pluginChannelEpoch !== epoch)
      throw new Error("channel routing changed during frontier read");
    return seq;
  }

  /** Capture the legacy CHAT frontiers before opening live subscriptions. */
  async armJoin(channels: string[]): Promise<Map<string, number>> {
    const frontiers = new Map<string, number>();
    for (const ch of channels) {
      frontiers.set(ch, await this.deps.chatFrontier());
    }
    return frontiers;
  }

  /**
   * Replay-gated pull of a channel's retained ambient from `sinceSeq` (exclusive) forward — the
   * focus-recall read behind `cotal_inbox`. Returns the messages (NOT emitted — this is a pull,
   * not a push into context) plus `dropped: true` when the window may not be complete: the stream's
   * limits may have removed posts after the watermark ({@link EndpointHistory.chatMayHaveLost}: a sender at the
   * per-sender limit, or the stream's oldest post already past the watermark), or replay is off
   * for the channel below. Either way the caller must say so rather than silently reporting an
   * empty, complete window. `seqs[i]` is the chat
   * stream sequence of `messages[i]`, the one identity two identical messages do not share.
   * `unanswered` is true when no history read answered (replay is off, or the read failed), so
   * `messages` says nothing about what the channel retains.
   *
   * Honors the **same** per-channel replay gate as join-backfill ({@link EndpointHistory.joinPolicyFresh}): a
   * `replay=off` channel returns no messages, so `focus` can't become a history bypass for a
   * channel that denies replay to everyone else (the read ACL bounds *which* channels recall can
   * touch; this app gate bounds *whether* a permitted channel replays). Ingest still ack-drops
   * focus-mode ambient/mentions on this channel on the promise that they stay recallable (#977) —
   * the gate means that promise cannot be kept, so it reports `dropped: true` rather than pretend
   * the window was empty and complete.
   */
  async recallChannel(
    channel: string,
    sinceSeq: number | PluginChannelPosition,
  ): Promise<{ messages: CotalMessage[]; seqs: number[]; dropped: boolean; unanswered: boolean }> {
    if (typeof sinceSeq === "number") return this.parts.history.recallChannel(channel, sinceSeq);
    const { space, channel: savedChannel, epoch, seq } = sinceSeq;
    if (space !== this.identity.space || savedChannel !== channel || !Number.isSafeInteger(seq) || seq < 0 || seq >= Number.MAX_SAFE_INTEGER)
      throw new Error("invalid plugin channel position");
    return this.inPluginEpoch(channel, epoch, () => this.parts.history.recallChannel(channel, seq));
  }
}
