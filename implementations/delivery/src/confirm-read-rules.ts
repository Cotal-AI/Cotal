import { readRulesPosition, type KickTarget, type ReadRules, type ReadRulesPosition, type ReadRulesWork } from "@cotal-ai/core";

type Holder = KickTarget & { incarnation: string; acquiredAt?: number };
type Lease = Pick<Holder, "incarnation" | "acquiredAt">;
type ProvedReading = ReadRulesPosition & { linksEnd: number };
const sameLease = (a: Lease, b: Lease) => a.incarnation === b.incarnation && a.acquiredAt === b.acquiredAt;
const sameHolder = (a: Holder, b: Holder) => sameLease(a, b) && a.serverId === b.serverId && a.cid === b.cid;

export function confirmReadRules(deps: {
  rules: ReadRules;
  work: ReadRulesWork;
  holder(): Promise<Holder | undefined>;
  closePredecessors(): Promise<boolean>;
  retryWaitingFollows?(): void;
  predecessorLinkLifetimeMs: number;
  now?: () => number;
}) {
  const now = deps.now ?? Date.now;
  let proved: { lease: Lease; linksEnd: number; readings: ProvedReading[]; expired?: ReadRulesPosition } | undefined;
  async function holderNow() {
    const holder = await deps.holder();
    if (!holder || (proved && !sameLease(holder, proved.lease))) proved = undefined;
    return holder;
  }
  function answer(position: ReadRulesPosition, reading: ProvedReading) {
    if (now() < reading.linksEnd) throw new Error(`confirmReadRules: a file link may live until second ${Math.ceil(reading.linksEnd / 1000)}`);
    return { confirmed: position };
  }
  return async (value: unknown) => {
    const position = readRulesPosition(value);
    if (!position) throw new Error("confirmReadRules: expected a policy position");
    const holder = await holderNow();
    if (!holder) throw new Error("confirmReadRules: the delivery lease is not held");
    if (!proved) {
      const closed = await deps.closePredecessors();
      const closedAt = now();
      const current = await holderNow();
      if (!closed || !current || !sameHolder(holder, current))
        throw new Error("confirmReadRules: predecessor connections were not verified gone under this lease");
      // Another request may have proved the same lease while this sweep was in flight.
      proved ??= { lease: { incarnation: holder.incarnation, acquiredAt: holder.acquiredAt }, linksEnd: closedAt + deps.predecessorLinkLifetimeMs, readings: [] };
    }
    const proof = proved;
    const covering = (reading: ProvedReading) => reading.incarnation === position.incarnation && reading.sequence >= position.sequence;
    const at = now();
    proof.readings = proof.readings.filter((reading, index, list) => {
      if (index === list.length - 1 || at < reading.linksEnd) return true;
      proof.expired = { incarnation: reading.incarnation, sequence: reading.sequence };
      return false;
    });
    if (proof.expired?.incarnation === position.incarnation && proof.expired.sequence >= position.sequence)
      return { confirmed: position };
    const saved = proof.readings.find(covering);
    if (saved) return answer(position, saved);

    let read = false;
    try { read = await deps.rules.readAt(position); }
    catch (error) { throw new Error(`confirmReadRules: policy position could not be read: ${(error as Error).message}`, { cause: error }); }
    if (!read) throw new Error("confirmReadRules: policy position was not proved");
    deps.retryWaitingFollows?.();
    if (!await deps.work.waitForRunning()) throw new Error("confirmReadRules: older delivery work did not finish in ten seconds");
    const current = await holderNow();
    if (!current || !sameHolder(holder, current) || proof !== proved)
      throw new Error("confirmReadRules: the delivery lease changed during confirmation");
    const concurrent = proof.readings.find(covering);
    if (concurrent) return answer(position, concurrent);
    const reading = { ...position, linksEnd: Math.max(deps.work.linksEnd(), proof.linksEnd) };
    proof.readings.push(reading);
    return answer(position, reading);
  };
}
