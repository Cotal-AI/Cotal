import { jetstreamManager, type StreamInfo } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import type { NatsConnection } from "@nats-io/transport-node";
import { isAccountNkey, isUserNkey, observeBrokerConnectionIdentity } from "@cotal-ai/core";
import { isChannelTagName, isChannelTagValue, isTagPolicyRevision } from "./channel-tag-input.js";
import { channelTagHeadKey, isAgentId, isPersonId, nonempty, openChannelTagEntryStore,
  type ChannelTagEntryStore, type PersonId, type RegistrationSnapshot } from "./channel-tag-store.js";

interface SpaceStoreIdentity {
  account: string;
  space: string;
  created: string;
  incarnation: string;
}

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

const stores = new WeakMap<ChannelTagEntryStore, { identity: Readonly<SpaceStoreIdentity>; withExclusiveSelection: ExclusiveSelection }>();
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function verifyStream(info: StreamInfo, identity: SpaceStoreIdentity, stream: string, subject: string) {
  const { config } = info;
  if (info.created !== identity.created || config.metadata?.cotal_tag_incarnation !== identity.incarnation) {
    throw new Error("ChannelTagStoreReplaced: the broker stream does not match the provisioned incarnation");
  }
  if (config.name !== stream || config.subjects?.length !== 1 || config.subjects[0] !== subject || config.storage !== "file"
    || config.retention !== "limits" || config.discard !== "new" || config.max_age !== 0 || config.allow_msg_ttl
    || config.max_msgs !== -1 || config.max_bytes !== -1 || config.max_msgs_per_subject < 2 || config.no_ack
    || !Number.isSafeInteger(config.max_msg_size) || config.max_msg_size <= 0 || config.sealed
    || !config.deny_delete || !config.deny_purge || config.allow_rollup_hdrs || config.mirror || config.sources?.length
    || config.subject_transform || config.republish) {
    throw new Error("ChannelTagStoreUnsupported: the stream cannot retain the private ordered head");
  }
}

/** Bind on one broker-attributed connection. Provisioning is outside this reader. */
export async function openChannelTagPolicyStore(options: PolicyStoreOptions): Promise<ChannelTagEntryStore> {
  const { nc, user, account, space, created, incarnation, historyProved, withExclusiveSelection } = options;
  if (!/^[A-Za-z0-9_-]+(?![\s\S])/.test(space) || !nonempty(created) || !nonempty(incarnation)) {
    throw new Error("ChannelTagStoreUnsupported: invalid provisioned identity");
  }
  if (!isAccountNkey(account) || !isUserNkey(user) || !nc.info?.server_id) {
    throw new Error("ChannelTagStoreAccountUnproved: invalid or unavailable broker identity");
  }
  const broker = await observeBrokerConnectionIdentity(nc, { user, account });
  if (broker.state !== "matched") throw new Error("ChannelTagStoreAccountUnproved: cannot bind the broker account");
  const identity = Object.freeze({ account, space, created, incarnation });
  const server = broker.serverId;
  const bucket = `cotal_tag_operations_${space}`, stream = `KV_${bucket}`;
  const subject = `$KV.${bucket}.${channelTagHeadKey}`;
  const unavailable = (cause?: unknown): never => { throw new ChannelTagStoreUnavailable("cannot read the private head", cause); };
  const manager = await jetstreamManager(nc).catch(unavailable);
  const kv = await new Kvm(nc).open(bucket).catch(unavailable);
  let highest = 0;
  let latestRevision: string | undefined;
  const store = openChannelTagEntryStore({ manager, kv, bucket, space, created, historyProved, pinned: {
    unavailable,
    verifyStream(info) {
      if (nc.info?.server_id !== server || nc.isClosed()) throw new ChannelTagStoreUnavailable("broker connection identity changed");
      if (info.config.max_msg_size > (nc.info?.max_payload ?? 0)) throw new Error("ChannelTagStoreUnsupported: head limit exceeds the broker payload limit");
      verifyStream(info, identity, stream, subject);
    },
    verifyHead(raw) {
      if (raw === undefined) unavailable();
      if (!object(raw) || raw.v !== 1 || raw.space !== space || raw.policyVersion !== 1) {
        throw new Error("ChannelTagStoreUnsupported: the head lacks the private policy schema");
      }
      if (raw.incarnation !== incarnation) throw new Error("ChannelTagStoreReplaced: head incarnation differs");
    },
    verifyPosition(info, position, head) {
      if (position < highest || position !== info.state.last_seq) {
        throw new ChannelTagStoreUnavailable("leader position does not prove a current, non-rollback head");
      }
      const current = policyRevision((head as { policy?: unknown }).policy);
      if (current !== null && latestRevision !== undefined && (current.length < latestRevision.length
        || (current.length === latestRevision.length && current < latestRevision))) {
        throw new ChannelTagStoreUnavailable("space revision rolled back within the pinned store");
      }
      if (current !== null) latestRevision = current;
      highest = position;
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
  const policy = readPolicy((snapshot.head as { policy?: unknown }).policy);
  const basis = freezeJson({ ...bound.identity, position: snapshot.revision, revision: policy.revision, policy });
  bases.set(basis, store);
  return basis;
}
