import type { JetStreamManager, StoredMsg, StreamInfo } from "@nats-io/jetstream";
import type { KV } from "@nats-io/kv";
import {
  aclBucket, assertAuthorityStreamShape, isPresenceRow, lifecycleSubjectKey, parseLifecycleSubjectKey,
  parsePrincipalKey, presenceBucket, walkKvLatest, type AclRecord,
} from "@cotal-ai/core";
import { listChatSessionRowNames, parseChatSessionRowFilename, readChatSessionRow } from "./chat-session-row.js";

export interface RecordedCandidate {
  key: string;
  owner: string;
  actor: string;
  lifecycleUid: string;
  manager?: boolean;
  conflictingMode?: boolean;
}

const decoder = new TextDecoder("utf-8", { fatal: true });

function parse(message: StoredMsg): unknown {
  return JSON.parse(decoder.decode(message.data));
}

function marker(message: StoredMsg): boolean {
  const operation = message.header?.get("KV-Operation");
  if (!operation) return false;
  if (operation === "DEL" || operation === "PURGE") return true;
  throw new Error("unsupported KV operation");
}

export async function readStoredAcl(jsm: JetStreamManager, space: string, key: string) {
  const bucket = aclBucket(space), subject = `$KV.${bucket}.${key}`;
  const row = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: subject });
  if (!row) return undefined;
  if (row.subject !== subject) throw new Error("foreign read ACL reply");
  if (marker(row)) return { marker: true as const, revision: row.seq };
  const value = parse(row) as AclRecord;
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 1 || !Number.isSafeInteger(value.updatedAt) || value.updatedAt < 0)
    throw new Error("unreadable read ACL");
  return { marker: false as const, revision: row.seq, value };
}

async function collectVisibleIdentities(jsm: JetStreamManager, space: string, presence: KV, add: (candidate: RecordedCandidate) => void): Promise<void> {
  const bucket = presenceBucket(space);
  const { config } = await jsm.streams.info(`KV_${bucket}`);
  if (config.mirror || config.sources?.length || config.max_msgs_per_subject !== 1 ||
      config.subjects?.length !== 1 || config.subjects[0] !== `$KV.${bucket}.>`)
    throw new Error("unverified presence registry");
  for (const { key, operation, value: bytes } of await walkKvLatest(presence, "*.*")) {
    if (operation === "DEL" || operation === "PURGE") continue;
    if (operation !== "PUT") throw new Error("unsupported presence operation");
    const value: unknown = JSON.parse(decoder.decode(bytes));
    if (!isPresenceRow(value, key)) throw new Error("unreadable presence record");
    if (value.status === "offline") continue;
    const manager = value.card.role === "manager" && value.card.kind === "endpoint";
    if (!manager && value.card.kind !== "agent") continue;
    const principal = parsePrincipalKey(key);
    if (!principal || typeof value.lifecycleUid !== "string") throw new Error("unreadable presence identity");
    add({ key: lifecycleSubjectKey(principal.owner, principal.actor, value.lifecycleUid), ...principal, lifecycleUid: value.lifecycleUid, manager });
  }
}

function collectChatRows(dir: string, add: (candidate: RecordedCandidate) => void, known: (owner: string, actor: string) => boolean): void {
  for (const name of listChatSessionRowNames(dir, "", Number.MAX_SAFE_INTEGER)) {
    const { owner, actor } = parseChatSessionRowFilename(name);
    let rec;
    try { rec = readChatSessionRow(dir, owner, actor); }
    catch (error) { if (known(owner, actor)) continue; throw error; }
    if (!rec) throw new Error("chat row moved during scan");
    const { lifecycleUid } = rec.row;
    add({ key: lifecycleSubjectKey(owner, actor, lifecycleUid), owner, actor, lifecycleUid });
  }
}

export function aclStreamStamp(bucket: string, { created, state, config }: StreamInfo): string {
  if (config.name !== `KV_${bucket}`) throw new Error("foreign read ACL stream");
  assertAuthorityStreamShape(config, bucket);
  if (config.max_msgs_per_subject !== 1) throw new Error("unverified read ACL history");
  return JSON.stringify([created, state.first_seq, state.last_seq, state.messages, config]);
}

export async function readRecordedPage(jsm: JetStreamManager, presence: KV, options: { space: string; dir: string; lifecycleUid?: string; after?: string; limit: number }) {
  const { space, dir, lifecycleUid, after = "", limit } = options;
  const bucket = aclBucket(space);
  const prefix = `$KV.${bucket}.`;
  // The SDK follows STREAM.INFO offsets. List the whole KV family so the stream's message count
  // can prove the assembled subject list is complete, even when the caller selects only one UID.
  const start = await jsm.streams.info(`KV_${bucket}`, { subjects_filter: `${prefix}>` });
  const stamp = aclStreamStamp(bucket, start);
  const subjects = Object.entries(start.state.subjects ?? {});
  if (subjects.length !== start.state.messages) throw new Error("incomplete read ACL subject listing");
  const candidates = new Map<string, RecordedCandidate>();
  const aclAliases = new Set<string>();
  const add = (candidate: RecordedCandidate) => {
    if (candidate.key <= after || (lifecycleUid !== undefined && candidate.lifecycleUid !== lifecycleUid)) return;
    const prior = candidates.get(candidate.key);
    if (prior) {
      if (candidate.manager) prior.conflictingMode = true;
      return;
    }
    candidates.set(candidate.key, candidate);
    if (candidates.size > limit + 1) {
      const last = [...candidates.keys()].sort().at(-1)!;
      candidates.delete(last);
    }
  };
  for (const [subject, count] of subjects) {
    const key = subject.slice(prefix.length);
    const principal = parseLifecycleSubjectKey(key);
    if (!subject.startsWith(prefix) || !principal || count !== 1) throw new Error("unreadable ACL identity");
    if (lifecycleUid !== undefined && principal.lifecycleUid !== lifecycleUid) continue;
    aclAliases.add(`${principal.owner}.${principal.actor}`);
    add({ key, ...principal });
  }
  collectChatRows(dir, add, (owner, actor) => aclAliases.has(`${owner}.${actor}`));
  await collectVisibleIdentities(jsm, space, presence, add);
  const rows = [...candidates.keys()].sort().slice(0, limit).map(key => candidates.get(key)!);
  return { rows, more: candidates.size > limit, stamp };
}
