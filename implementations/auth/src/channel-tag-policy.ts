import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { jetstream, jetstreamManager, type StreamInfo } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { isAccountNkey, isUserNkey, observeBrokerConnectionIdentity } from "@cotal-ai/core";
import { isChannelTagName, isChannelTagValue, isTagPolicyRevision } from "./channel-tag-input.js";
import { channelTagAppendResult, channelTagHeadKey, isAgentId, isPersonId, nonempty, openChannelTagEntryStore,
  type ChannelTagEntryStore, type PersonId, type RegistrationSnapshot } from "./channel-tag-store.js";

interface SpaceStoreIdentity {
  account: string;
  space: string;
  created: string;
  incarnation: string;
}

const incarnationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}(?![\s\S])/;

type ExclusiveSelection = <T>(run: (owner: string | null) => Promise<T>) => Promise<T>;
type PolicyStoreOptions = SpaceStoreIdentity & {
  nc: NatsConnection;
  user: string;
  historyProved(snapshot: RegistrationSnapshot): boolean;
  withExclusiveSelection: ExclusiveSelection;
};

export class ChannelTagStoreUnavailable extends Error {
  constructor(message: string, cause?: unknown) {
    super(`ChannelTagStoreUnavailable: ${message}`, { cause });
    this.name = "ChannelTagStoreUnavailable";
  }
}

class ChannelTagStoreReplaced extends Error {
  constructor() {
    super("ChannelTagStoreReplaced: the broker store does not match the provisioned incarnation");
    this.name = "ChannelTagStoreReplaced";
  }
}

const stores = new WeakMap<ChannelTagEntryStore, { identity: Readonly<SpaceStoreIdentity>; withExclusiveSelection: ExclusiveSelection }>();
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function verifyStream(info: StreamInfo, identity: SpaceStoreIdentity, stream: string, subject: string) {
  const { config } = info;
  if (info.created !== identity.created || config.metadata?.cotal_tag_incarnation !== identity.incarnation) {
    throw new ChannelTagStoreReplaced();
  }
  if (config.name !== stream || config.subjects?.length !== 1 || config.subjects[0] !== subject || config.storage !== "file"
    || config.retention !== "limits" || config.discard !== "new" || config.max_age !== 0 || config.allow_msg_ttl
    || config.max_msgs !== -1 || config.max_bytes !== -1 || config.max_msgs_per_subject < 2 || config.no_ack
    || !Number.isSafeInteger(config.max_msg_size) || config.max_msg_size <= 0 || config.sealed
    || config.num_replicas !== 1 || !config.deny_delete || !config.deny_purge || config.allow_rollup_hdrs || config.mirror || config.sources?.length
    || config.subject_transform || config.republish) {
    throw new Error("ChannelTagStoreUnsupported: the stream cannot retain the private ordered head");
  }
}

function verifyHead(raw: unknown, identity: SpaceStoreIdentity): void {
  if (raw === undefined) throw new ChannelTagStoreUnavailable("cannot read the private head");
  if (!object(raw) || raw.v !== 1 || raw.space !== identity.space || raw.policyVersion !== 1) {
    throw new Error("ChannelTagStoreUnsupported: the head lacks the private policy schema");
  }
  if (raw.incarnation !== identity.incarnation) throw new ChannelTagStoreReplaced();
}

function rawPolicy(head: RegistrationSnapshot["head"]): unknown {
  return (head as RegistrationSnapshot["head"] & { policy?: unknown }).policy;
}

/** Bind on one broker-attributed connection. Provisioning is outside this reader. */
export async function openChannelTagPolicyStore(options: PolicyStoreOptions): Promise<ChannelTagEntryStore> {
  const { nc, user, account, space, created, incarnation, historyProved, withExclusiveSelection } = options;
  if (!/^[A-Za-z0-9_-]+(?![\s\S])/.test(space) || !nonempty(created) || !incarnationId.test(incarnation)) {
    throw new Error("ChannelTagStoreUnsupported: invalid provisioned identity");
  }
  if (!isAccountNkey(account) || !isUserNkey(user) || !nc.info?.server_id) {
    throw new Error("ChannelTagStoreAccountUnproved: invalid or unavailable broker identity");
  }
  const broker = await observeBrokerConnectionIdentity(nc, { user, account });
  if (broker.state !== "matched") throw new Error("ChannelTagStoreAccountUnproved: cannot bind the broker account");
  const identity = Object.freeze({ account, space, created, incarnation });
  const server = broker.serverId;
  if (nc.info?.cluster) throw new Error("ChannelTagStoreUnsupported: the predecessor ID fence requires a standalone broker");
  const bucket = `cotal_tag_operations_${space}`, stream = `KV_${bucket}`;
  const subject = `$KV.${bucket}.${channelTagHeadKey}`;
  const unavailable = (cause?: unknown): never => { throw new ChannelTagStoreUnavailable("cannot read the private head", cause); };
  const manager = await jetstreamManager(nc).catch(unavailable);
  const js = jetstream(nc);
  const predecessors = new WeakMap<RegistrationSnapshot, { id: string; policy: unknown }>();
  let highest = 0;
  let latestMessageId: string | undefined;
  let latestRevision: string | undefined;
  const checkStream = (info: StreamInfo) => {
    if (nc.info?.server_id !== server || nc.isClosed()) throw new ChannelTagStoreUnavailable("broker connection identity changed");
    verifyStream(info, identity, stream, subject);
    if (info.config.max_msg_size > (nc.info?.max_payload ?? 0)) throw new Error("ChannelTagStoreUnsupported: head limit exceeds the broker payload limit");
  };
  const store = openChannelTagEntryStore({ manager, bucket, space, created, historyProved, pinned: {
    unavailable, verifyStream: checkStream,
    verifyHead: (raw) => verifyHead(raw, identity),
    readProof(info, message, snapshot) {
      const { revision: position, head } = snapshot;
      const id = message.header?.get("Nats-Msg-Id");
      if (!id || !id.startsWith(`${incarnation}:`) || !incarnationId.test(id.slice(incarnation.length + 1))
        || position < highest || position !== info.state.last_seq
        || (position === highest && id !== latestMessageId)) {
        throw new ChannelTagStoreUnavailable("leader position does not prove a current, non-rollback head");
      }
      const current = policyRevision(rawPolicy(head));
      if (current !== null && latestRevision !== undefined && (current.length < latestRevision.length
        || (current.length === latestRevision.length && current < latestRevision))) {
        throw new ChannelTagStoreUnavailable("space revision rolled back within the pinned store");
      }
      if (current !== null) latestRevision = current;
      highest = position;
      latestMessageId = id;
      predecessors.set(freezeJson(snapshot), { id, policy: rawPolicy(head) });
    },
    async update(snapshot, head) {
      const predecessor = predecessors.get(snapshot);
      if (!predecessor) return "unavailable";
      const config = await manager.streams.info(stream).catch(unavailable);
      checkStream(config);
      if (config.state.last_seq < snapshot.revision) return "unavailable";
      verifyHead(head, identity);
      if (!isDeepStrictEqual(predecessor.policy, rawPolicy(head))) {
        throw new Error("ChannelTagPolicyEditUnavailable: registration and cut controls cannot change policy");
      }
      // The server compares the last message ID as well as the sequence: a replaced stream can reuse a sequence.
      return channelTagAppendResult(async () => {
        const ack = await js.publish(subject, JSON.stringify(head), { msgID: `${incarnation}:${randomUUID()}`,
          expect: { streamName: stream, lastSubjectSequence: snapshot.revision, lastMsgID: predecessor.id } });
        return ack.seq;
      }, snapshot.revision);
    },
  } });
  await store.read();
  stores.set(store, { identity, withExclusiveSelection });
  return store;
}

type AssignmentRecord = { object: { kind: "channel" | "agent"; id: string }; owner: PersonId; tag: string; record: string };
type RuleRecord = { id: string; record: string };

function rowObject(record: unknown): Record<string, unknown> | undefined {
  if (!nonempty(record)) return undefined;
  try {
    const value: unknown = JSON.parse(record);
    return object(value) ? value : undefined;
  } catch { return undefined; }
}

function assignmentKey(row: unknown): string | undefined {
  if (!object(row) || !object(row.object) || !isPersonId(row.owner)) return undefined;
  const { kind, id } = row.object;
  if ((kind === "channel" ? !isChannelTagName(id) : kind !== "agent" || !isAgentId(id)) || !isChannelTagValue(row.tag)) return undefined;
  const record = rowObject(row.record);
  if (record?.v !== 1 || !object(record.object) || record.object.kind !== kind || record.object.id !== id || record.tag !== row.tag
    || typeof record.addedAt !== "number" || !Number.isSafeInteger(record.addedAt) || record.addedAt < 0 || !object(record.addedBy)
    || (record.addedBy.kind === "person" ? !isPersonId(record.addedBy.id)
      : record.addedBy.kind !== "agent" || !isAgentId(record.addedBy.id))
    || (record.writerOwner !== undefined && JSON.stringify(record.writerOwner) !== JSON.stringify(row.owner))) return undefined;
  return JSON.stringify([kind, id, row.tag, row.owner]);
}

function ruleKey(row: unknown): string | undefined {
  return object(row) && typeof row.id === "string" && /^[0-9a-f]+(?![\s\S])/.test(row.id)
    && rowObject(row.record)?.v === 1 ? row.id : undefined;
}

function section<T>(raw: unknown, key: (row: unknown) => string | undefined): readonly T[] | null {
  if (!Array.isArray(raw)) return null;
  const keys = new Set<string>();
  for (const row of raw) {
    const coordinate = key(row);
    if (coordinate === undefined || keys.has(coordinate)) return null;
    keys.add(coordinate);
  }
  return raw as T[];
}

function records(raw: unknown): readonly string[] | null {
  return Array.isArray(raw) && raw.every((row: unknown) => rowObject(row)?.v === 1) ? raw : null;
}

function policyRevision(raw: unknown): string | null {
  return object(raw) && raw.v === 1 && isTagPolicyRevision(raw.revision) ? raw.revision : null;
}

function readPolicy(raw: unknown) {
  const policy = object(raw) && raw.v === 1 ? raw : undefined;
  return {
    v: 1 as const,
    revision: policyRevision(raw),
    assignments: section<AssignmentRecord>(policy?.assignments, assignmentKey),
    rules: section<RuleRecord>(policy?.rules, ruleKey),
    directGrants: records(policy?.directGrants), baselineGrants: records(policy?.baselineGrants),
    membershipGrants: records(policy?.membershipGrants), managementGrants: records(policy?.managementGrants),
    modes: records(policy?.modes), schedules: records(policy?.schedules),
  };
}

export type PinnedChannelTagSpace = Readonly<SpaceStoreIdentity & {
  position: number;
  revision: string | null;
  policy: ReturnType<typeof readPolicy>;
}>;
const bases = new WeakMap<PinnedChannelTagSpace, ChannelTagEntryStore>();

function freezeJson<T>(value: T): Readonly<T> {
  if (value !== null && typeof value === "object") {
    for (const child of Object.values(value)) freezeJson(child);
  }
  return Object.freeze(value);
}

export function pinnedChannelTagAuthority(pinned: PinnedChannelTagSpace) {
  const store = bases.get(pinned);
  return store && { store, withExclusiveSelection: stores.get(store)!.withExclusiveSelection };
}

export async function pinChannelTagSpace(store: ChannelTagEntryStore): Promise<PinnedChannelTagSpace> {
  const bound = stores.get(store);
  if (!bound) throw new Error("ChannelTagBasisUnproved: store was not opened with its broker pin");
  const snapshot = await store.read();
  if (!snapshot || !store.historyProved(snapshot)) throw new Error("ChannelTagOrderUnproved: cannot pin the live index and broker history");
  const policy = readPolicy(rawPolicy(snapshot.head));
  const basis = freezeJson({ ...bound.identity, position: snapshot.revision, revision: policy.revision, policy });
  bases.set(basis, store);
  return basis;
}
