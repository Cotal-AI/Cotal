import { isPresenceRow, presenceBucket, presenceKeySubject, ttlBuckets, type CredentialLedgerRow, type EndpointGateRow } from "@cotal-ai/core";
import type { JetStreamManager } from "@nats-io/jetstream";

interface PresenceEvidence {
  gates: readonly Pick<EndpointGateRow, "principal">[];
  credentials: readonly Pick<CredentialLedgerRow, "holderPrincipal">[];
  // Every old publisher that held a presence write row, including completed cuts. Null means
  // reissue/revocation and eviction are not both verified. An empty list must be positively proved.
  oldPublishers: readonly { credential: string; verifiedEndAt: number | null }[];
}

type PresenceHold =
  | { condition: "old-publisher"; credential: string }
  | { condition: "endpoint-card"; principal: string }
  | { condition: "publisher-evidence-unavailable" | "presence-unavailable" | "presence-window" };

type PresenceStreams = Pick<JetStreamManager["streams"], "info" | "getMessage">;

async function endpointCard(streams: PresenceStreams, space: string, stream: string, principal: string): Promise<boolean> {
  const [owner, actor, extra] = principal.split(".");
  if (!owner || !actor || extra !== undefined) throw new Error("invalid presence holder principal");
  const subject = presenceKeySubject(space, owner, actor);
  let message;
  try { message = await streams.getMessage(stream, { last_by_subj: subject }); }
  catch (error) {
    if ((error as { code?: unknown }).code === 10037) return false;
    throw error;
  }
  if (!message) return false;
  if (message.subject !== subject) throw new Error("unexpected presence subject");
  const operation = message.header?.get("KV-Operation");
  if (operation === "DEL" || operation === "PURGE") return false;
  if (operation && operation !== "PUT") throw new Error("unknown presence operation");
  const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(message.data));
  if (!isPresenceRow(value, principal)) throw new Error("invalid presence row");
  if (value.card.kind === "endpoint") return true;
  if (value.card.kind === "agent") return false;
  throw new Error("unknown presence card kind");
}

function verifiedTime(time: number, now: number): boolean {
  return Number.isSafeInteger(time) && time >= 0 && time <= now;
}

async function observeBucket(streams: PresenceStreams, space: string, stream: string, ttlMs: number, principals: string[], holds: PresenceHold[]) {
  let created: string | undefined;
  let unreadable = false;
  try {
    const info = await streams.info(stream);
    if (info.config.max_age !== ttlMs * 1_000_000) throw new Error("unexpected presence bucket TTL");
    created = info.created;
  } catch { unreadable = true; }
  for (const principal of principals) {
    try {
      if (await endpointCard(streams, space, stream, principal)) holds.push({ condition: "endpoint-card", principal });
    } catch { unreadable = true; }
  }
  if (unreadable) holds.push({ condition: "presence-unavailable" });
  return created;
}

/** One reader per affected endpoint and commit fence. The trusted view supplies a fresh, complete
 *  snapshot of the endpoint's epgate/epcred holders (including revoked rows) and old-publisher
 *  cut evidence on each call, or throws. The reader never performs a cut or records its result.
 *  Calls are serialized; a fresh reader safely starts a new observation window after restart. */
export function openEndpointPresenceCondition(opts: {
  space: string;
  streams: PresenceStreams;
  fenceAt: number;
  readEvidence(): Promise<PresenceEvidence>;
  clock?: () => { unixMs: number; monotonicMs: number };
}): () => Promise<PresenceHold[]> {
  const { space, streams, fenceAt, readEvidence,
    clock = () => ({ unixMs: Date.now(), monotonicMs: performance.now() }) } = opts;
  const bucket = presenceBucket(space);
  const config = ttlBuckets(space).find(([name]) => name === bucket);
  if (!config) throw new Error("missing provisioned presence bucket configuration");
  const [, ttlMs] = config;
  const stream = `KV_${bucket}`;
  let clean: { since: number; lastReadAt: number; evidence: string } | undefined;
  let tail = Promise.resolve();

  async function observe(): Promise<PresenceHold[]> {
    const holds: PresenceHold[] = [];
    let evidence: PresenceEvidence;
    let anchor = fenceAt;
    try {
      evidence = await readEvidence();
      const observedAt = clock().unixMs;
      if (!verifiedTime(fenceAt, observedAt)) throw new Error("invalid presence fence time");
      for (const { credential, verifiedEndAt } of evidence.oldPublishers) {
        if (verifiedEndAt === null) holds.push({ condition: "old-publisher", credential });
        else if (!verifiedTime(verifiedEndAt, observedAt)) throw new Error("invalid publisher end time");
        else anchor = Math.max(anchor, verifiedEndAt);
      }
    } catch {
      clean = undefined;
      return [...holds, { condition: "publisher-evidence-unavailable" }];
    }

    const principals = [...new Set([...evidence.gates.map((row) => row.principal),
      ...evidence.credentials.map((row) => row.holderPrincipal)])].sort();
    const started = clock();
    const created = await observeBucket(streams, space, stream, ttlMs, principals, holds);
    if (holds.length > 0) {
      clean = undefined;
      return [...holds, { condition: "presence-window" }];
    }

    const completed = clock();
    const key = JSON.stringify([created, anchor, principals, evidence.oldPublishers.map((row) => row.credential).sort()]);
    if (started.unixMs < anchor || completed.unixMs < started.unixMs || completed.monotonicMs < started.monotonicMs) {
      clean = undefined;
    } else if (!clean || clean.evidence !== key || started.monotonicMs < clean.lastReadAt) {
      clean = { since: completed.monotonicMs, lastReadAt: completed.monotonicMs, evidence: key };
    } else {
      clean.lastReadAt = completed.monotonicMs;
      if (started.monotonicMs - clean.since >= ttlMs) return [];
    }
    return [{ condition: "presence-window" }];
  }

  return () => {
    const result = tail.then(observe);
    tail = result.then(() => undefined, () => { clean = undefined; });
    return result;
  };
}
