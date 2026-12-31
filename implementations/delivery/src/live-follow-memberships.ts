import { EpEnvelopeError, mintLifecycleUid, type LiveChannelDecision, type LiveFollowPosition, type SecretStore } from "@cotal-ai/core";

interface Membership {
  generation: string;
  cursor: number;
  issued: number[];
  cut: number;
  expired: number;
}

const unavailable = () => new EpEnvelopeError("unavailable", "the stored channel membership could not be read", undefined, "not-executed");
const invalid = () => new EpEnvelopeError("failed-precondition", "the cursor was not issued for this membership", undefined, "not-executed");
const sequence = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

export class LiveFollowMemberships {
  private readonly transactions = new Set<string>();

  constructor(private readonly store: SecretStore, private readonly space: string) {}

  private key(lifecycle: string, channel: string): string {
    return `live-follow/${this.space}/${lifecycle}/${channel}`;
  }

  async read(lifecycle: string, channel: string): Promise<Membership | undefined> {
    try {
      const text = await this.store.get(this.key(lifecycle, channel));
      if (text === undefined) return undefined;
      const row = JSON.parse(text) as Membership;
      if (!row || !/^[a-z0-9]{26,32}$/.test(row.generation) || !sequence(row.cursor) || !sequence(row.cut) || !sequence(row.expired) ||
          !Array.isArray(row.issued) || row.issued.length > 101 || row.issued.some(item => !sequence(item) || item <= row.cursor)) throw unavailable();
      return row;
    } catch { throw unavailable(); }
  }

  private async write(lifecycle: string, channel: string, row: Membership): Promise<void> {
    try { await this.store.put(this.key(lifecycle, channel), JSON.stringify(row)); }
    catch { throw unavailable(); }
  }

  private async running<T>(lifecycle: string, channel: string, work: () => Promise<T>): Promise<T> {
    const key = this.key(lifecycle, channel);
    if (this.transactions.has(key)) throw unavailable();
    this.transactions.add(key);
    try { return await work(); }
    finally { this.transactions.delete(key); }
  }

  sameRight(row: Membership, decision: LiveChannelDecision): boolean {
    const cut = decision.cutRevision ?? 0, expired = decision.expiredGrants ?? 0;
    if (!sequence(decision.revision) || !sequence(cut) || cut > decision.revision! || !sequence(expired)) throw unavailable();
    return row.cut === cut && row.expired === expired;
  }

  async join(lifecycle: string, channel: string, cursor: number, decision: LiveChannelDecision): Promise<LiveFollowPosition> {
    return this.running(lifecycle, channel, async () => {
      const current = await this.read(lifecycle, channel);
      if (current && this.sameRight(current, decision)) return { channel, generation: current.generation, cursor: current.cursor };
      return this.reset(lifecycle, channel, cursor, decision);
    });
  }

  private async reset(lifecycle: string, channel: string, cursor: number, decision: LiveChannelDecision): Promise<LiveFollowPosition> {
    const next = { generation: mintLifecycleUid(), cursor, issued: [], cut: decision.cutRevision ?? 0, expired: decision.expiredGrants ?? 0 };
    this.sameRight(next, decision);
    await this.write(lifecycle, channel, next);
    return { channel, generation: next.generation, cursor };
  }

  verify(row: Membership, position: LiveFollowPosition): void {
    if (row.generation !== position.generation || (position.cursor !== row.cursor && !row.issued.includes(position.cursor))) throw invalid();
  }

  async issue(lifecycle: string, position: LiveFollowPosition, issued: number[], stillCurrent: () => void): Promise<void> {
    await this.running(lifecycle, position.channel, async () => {
      const current = await this.read(lifecycle, position.channel);
      if (!current) throw invalid();
      this.verify(current, position);
      const retained = [...new Set([...current.issued, ...issued])].filter(cursor => cursor > position.cursor).sort((a, b) => a - b);
      if (retained.length > 101) throw unavailable();
      if (position.cursor === current.cursor && retained.length === current.issued.length && retained.every((cursor, i) => cursor === current.issued[i])) return;
      stillCurrent();
      await this.write(lifecycle, position.channel, { ...current, cursor: position.cursor, issued: retained });
    });
  }

  async leave(lifecycle: string, channel: string, generation: string | undefined): Promise<void> {
    await this.running(lifecycle, channel, async () => {
      if ((await this.read(lifecycle, channel))?.generation !== generation || generation === undefined) return;
      try { await this.store.delete(this.key(lifecycle, channel)); }
      catch { throw unavailable(); }
    });
  }
}
