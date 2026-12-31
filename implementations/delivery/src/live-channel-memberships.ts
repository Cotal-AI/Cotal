import { EpEnvelopeError, mintLifecycleUid, type LiveChannelDecision, type LiveChannelJoin } from "@cotal-ai/core";

const MAX_LIFECYCLES = 1024;
const MAX_CHANNELS = 32;
const MEMBERSHIP_IDLE_MS = 60_000;

interface Membership extends LiveChannelJoin {
  cut: number;
  expiredGrants: number;
  touched: number;
}

function cutOf(decision: LiveChannelDecision): number {
  const cut = decision.cutRevision ?? 0;
  if (typeof decision.revision !== "number" || !Number.isSafeInteger(decision.revision) || !Number.isSafeInteger(cut) || cut < 0 || cut > decision.revision)
    throw new EpEnvelopeError("unavailable", "the channel membership revision could not be verified", undefined, "not-executed");
  return cut;
}

function expiriesOf(decision: LiveChannelDecision): number {
  const count = decision.expiredGrants ?? 0;
  if (!Number.isSafeInteger(count) || count < 0)
    throw new EpEnvelopeError("unavailable", "the channel membership expiry count could not be verified", undefined, "not-executed");
  return count;
}

function notJoined() {
  return new EpEnvelopeError("failed-precondition", "join the channel again before reading its live delivery cursor", undefined, "not-executed");
}

/** Mediated follows have no Plane-3 membership or per-member message copies. */
export class LiveChannelMemberships {
  private readonly rows = new Map<string, Map<string, Membership>>();

  join(lifecycle: string, channel: string, cursor: number, decision: LiveChannelDecision): LiveChannelJoin {
    const cut = cutOf(decision);
    const expiredGrants = expiriesOf(decision);
    const now = performance.now();
    const existing = this.row(lifecycle, channel, now);
    if (existing?.cut === cut && existing.expiredGrants === expiredGrants) { existing.touched = now; return this.publicJoin(existing); }
    if (existing && (existing.cut > cut || existing.expiredGrants > expiredGrants)) throw notJoined();
    let channels = this.rows.get(lifecycle);
    if (!channels) {
      if (this.rows.size >= MAX_LIFECYCLES) this.expire(now);
      if (this.rows.size >= MAX_LIFECYCLES) throw this.capacity();
      this.rows.set(lifecycle, channels = new Map());
    }
    if (!existing && channels.size >= MAX_CHANNELS) {
      for (const [name, row] of channels) if (now - row.touched >= MEMBERSHIP_IDLE_MS) channels.delete(name);
      if (channels.size >= MAX_CHANNELS) throw this.capacity();
    }
    const row = { cut, expiredGrants, cursor, generation: mintLifecycleUid(), touched: now };
    channels.set(channel, row);
    return this.publicJoin(row);
  }

  require(lifecycle: string, channel: string, generation: string | undefined, after: number, decision: LiveChannelDecision): void {
    const now = performance.now();
    const row = this.row(lifecycle, channel, now);
    if (!row || row.generation !== generation || after < row.cursor) throw notJoined();
    if (row.cut !== cutOf(decision) || row.expiredGrants !== expiriesOf(decision)) {
      this.leave(lifecycle, channel, generation);
      throw notJoined();
    }
    row.touched = now;
  }

  requireOpen(lifecycle: string, channel: string, generation: string | undefined): void {
    if (generation === undefined || this.row(lifecycle, channel, performance.now())?.generation !== generation) throw notJoined();
  }

  private row(lifecycle: string, channel: string, now: number): Membership | undefined {
    const row = this.rows.get(lifecycle)?.get(channel);
    if (!row || now - row.touched < MEMBERSHIP_IDLE_MS) return row;
    this.leave(lifecycle, channel, row.generation);
    return undefined;
  }

  private expire(now: number): void {
    for (const [lifecycle, channels] of this.rows)
      for (const [channel, row] of channels)
        if (now - row.touched >= MEMBERSHIP_IDLE_MS) this.leave(lifecycle, channel, row.generation);
  }

  leave(lifecycle: string, channel: string, generation: string | undefined): void {
    const channels = this.rows.get(lifecycle);
    const row = channels?.get(channel);
    if (!channels || !row || row.generation !== generation) return;
    channels.delete(channel);
    if (channels.size === 0) this.rows.delete(lifecycle);
  }

  private publicJoin({ cursor, generation }: Membership): LiveChannelJoin { return { cursor, generation }; }

  private capacity() {
    return new EpEnvelopeError("resource-exhausted", "the live channel membership limit was reached", undefined, "not-executed");
  }
}
