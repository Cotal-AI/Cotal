import { isDeepStrictEqual } from "node:util";
import { endpointToken } from "@cotal-ai/core";
import type { ChannelTagDecisionEvidence } from "./channel-tag-gates.js";
import { isChannelTagName, isChannelTagValue } from "./channel-tag-input.js";
import { isAgentId, isPersonId, nonempty, recordedTagActor, type AbandonedAppend, type ChannelTagEntryStore, type PersonId, type Registration, type RegistrationHead, type RegistrationSnapshot } from "./channel-tag-store.js";
import { isRuleId, tagPolicyRevision, type StoredTagTerminal } from "./channel-tag-terminal.js";
import { appendRequestLog, ChannelTagStoreUnavailable, inspectRequestLog, logTime, openRequestLog, provisionRequestLog, readRequestLog,
  type RequestLogConnection, type RequestLogHistory } from "./channel-tag-log-broker.js";
import { logChanges, rawTagPolicy } from "./channel-tag-log-records.js";
import { ownsPreparedTerminal, publishPreparedTerminal, recoverRequestLog } from "./channel-tag-log-write.js";
import { tagSaveHead } from "./channel-tag-save-records.js";
import type { RequestLogLimits } from "./channel-tag-log-proof.js";
import type { TagPrerequisiteGenerations } from "./channel-tag-staging.js";
import { removeForRegistration } from "./channel-tag-log-write.js";

export { ChannelTagStoreUnavailable } from "./channel-tag-log-broker.js";

interface SpaceStoreIdentity {
  account: string;
  space: string;
  created: string;
  incarnation: string;
}

type ExclusiveSelection = <T>(run: (currentOwner: () => string | null) => Promise<T>) => Promise<T>;
type PolicyStoreOptions = SpaceStoreIdentity & RequestLogConnection & {
  historyProved(snapshot: RegistrationSnapshot): boolean;
  withExclusiveSelection: ExclusiveSelection;
  decisionEvidence: ChannelTagDecisionEvidence;
  privateSave?: true;
};

type PrivateBinding = Pick<PolicyStoreOptions, "withExclusiveSelection" | "decisionEvidence"> & {
  identity: Readonly<SpaceStoreIdentity>;
  commitRegisteredTagMutation?(snapshot: RegistrationSnapshot, key: string, terminal: StoredTagTerminal,
    creator: { store: ChannelTagEntryStore; row: Registration }, currentOwner: () => string | null,
    checked: TagPrerequisiteGenerations): ReturnType<typeof publishPreparedTerminal>;
  inspectSaveAttempt?(ticket: AbandonedAppend): Promise<"stored" | "excluded" | "unresolved">;
};
const stores = new WeakMap<ChannelTagEntryStore, PrivateBinding>();
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

export function provisionChannelTagPolicyStore(options: RequestLogConnection, seed: RegistrationHead, limits: RequestLogLimits,
  auditMaxBytes: number,
): Promise<string> {
  return provisionRequestLog(options, seed, limits, auditMaxBytes);
}

/** Bind on one broker-attributed connection. Provisioning is outside this reader. */
export async function openChannelTagPolicyStore(options: PolicyStoreOptions): Promise<ChannelTagEntryStore> {
  const bound = await openRequestLog(options);
  const { historyProved, withExclusiveSelection, decisionEvidence, created } = options;
  const identity = Object.freeze({ ...bound.placement, created });
  const snapshots = new WeakMap<RegistrationSnapshot, RequestLogHistory>();
  const readHistory = async () => {
    const history = await readRequestLog(bound);
    const snapshot = history.snapshot!;
    if ((snapshot.head as RegistrationHead & { policyVersion?: unknown }).policyVersion !== 1) {
      throw new Error("ChannelTagStoreUnsupported: the head lacks the private policy schema");
    }
    const revision = history.points.at(-1)!.revision;
    if (revision !== null && history.points.some(point => point.revision !== null && (revision.length < point.revision.length
      || revision.length === point.revision.length && revision < point.revision))) {
      throw new ChannelTagStoreUnavailable("space revision rolled back within the pinned store");
    }
    snapshots.set(freezeJson(snapshot), history);
    return history;
  };
  const store: ChannelTagEntryStore = {
    preparedTerminals: true,
    epochProved() {
      try { logTime(bound); return true; }
      catch (error) {
        if (error instanceof ChannelTagStoreUnavailable) return false;
        throw error;
      }
    },
    async read() { return (await readHistory()).snapshot!; },
    historyProved(snapshot) {
      logTime(bound);
      return snapshots.has(snapshot) && historyProved(snapshot);
    },
    ownsTerminal(snapshot, attempt) {
      const history = snapshots.get(snapshot);
      return history !== undefined && ownsPreparedTerminal(bound, history, attempt);
    },
    async append(snapshot, head) {
      const history = snapshots.get(snapshot);
      if (!history) return "unavailable";
      await inspectRequestLog(bound);
      if (!isDeepStrictEqual(rawTagPolicy(head), rawTagPolicy(snapshot.head))) {
        throw new Error("ChannelTagPolicyEditUnavailable: registration and cut controls cannot change policy");
      }
      if (!store.historyProved(snapshot)) return "unavailable";
      const changes = logChanges(snapshot.head, head);
      if (!changes && Object.keys(head.registrations).length === Object.keys(snapshot.head.registrations).length + 1) {
        const capacity = snapshot.head.capacity;
        if (typeof capacity === "number" && Number.isSafeInteger(capacity + 1)) {
          const enlarged = { ...snapshot.head, capacity: capacity + 1 }, candidate = { ...head, capacity: capacity + 1 };
          const over = logChanges(enlarged, candidate);
          const change = over?.[0];
          if (over?.length === 1 && change && !Object.hasOwn(snapshot.head.registrations, change[0])) {
            const authority = decisionEvidence.gate6;
            return authority ? removeForRegistration(bound, history, head, change[1], authority) : "unavailable";
          }
        }
        return "unavailable";
      }
      if (changes?.length === 0) return appendRequestLog(bound, history, head, { kind: "control", epoch: bound.epoch });
      if (changes?.length === 1) {
        const change = changes[0];
        if (!change) throw new Error("ChannelTagTransitionUnproved: immutable registration or terminal");
        const [key, row] = change;
        if (!Object.hasOwn(snapshot.head.registrations, key)) {
          const overCapacity = typeof snapshot.head.capacity !== "number"
            || Object.keys(head.registrations).length > snapshot.head.capacity;
          if (overCapacity) {
            const authority = decisionEvidence.gate6;
            return authority ? removeForRegistration(bound, history, head, row, authority) : "unavailable";
          }
          const direct = await appendRequestLog(bound, history, head,
            { kind: "registration", epoch: bound.epoch, ref: row.attempt }, undefined, row);
          if (direct !== "unavailable") return direct;
          const authority = decisionEvidence.gate6;
          return authority ? removeForRegistration(bound, history, head, row, authority) : "unavailable";
        }
        if (row.terminal && row.terminal.kind !== "stored") {
          const result = await publishPreparedTerminal(bound, history, head, key, row, false, historyProved);
          return result === "oversize" ? "unavailable" : result === "unsent" ? "unknown" : result;
        }
      }
      throw new Error("ChannelTagTransitionUnproved: immutable registration or terminal");
    },
    async recover(abandoned) {
      try {
        if (!store.historyProved((await readHistory()).snapshot!)) return "owed";
      } catch (error) {
        if (error instanceof ChannelTagStoreUnavailable) return "owed";
        throw error;
      }
      return recoverRequestLog(bound, abandoned, historyProved);
    },
  };
  await store.read();
  const binding: PrivateBinding = { identity, withExclusiveSelection, decisionEvidence };
  if (options.privateSave === true) {
    const commit = async (snapshot: RegistrationSnapshot, key: string, terminal: StoredTagTerminal, checked: TagPrerequisiteGenerations) => {
      const history = snapshots.get(snapshot);
      if (!history || !store.historyProved(snapshot)) return "unavailable";
      await inspectRequestLog(bound);
      const head = tagSaveHead(snapshot.head, key, terminal);
      if (!head) throw new Error("ChannelTagTransitionUnproved: cannot save this registration");
      return publishPreparedTerminal(bound, history, head, key, head.registrations[key]!, false, historyProved, checked);
    };
    binding.commitRegisteredTagMutation = async (snapshot, key, terminal, creator, currentOwner, checked) => {
      const original = snapshot.head.registrations[key];
      if (original) {
        const { stop: _stop, decision: _decision, terminal: _terminal, ...registration } = original;
        if (creator.store === store && isDeepStrictEqual(registration, creator.row) && currentOwner() === original.owner) return commit(snapshot, key, terminal, checked);
      }
      throw new Error("ChannelTagCreatorUnproved: the Save commit needs the first creator's proof and the current owner");
    };
    binding.inspectSaveAttempt = async ({ key, attempt }) => {
      const { rows, snapshot, points } = await readHistory();
      if (!store.historyProved(snapshot!)) return "unresolved";
      const row = snapshot?.head.registrations[key], allocation = rows.get(attempt);
      const marker = allocation?.marker;
      if (row?.attempt !== attempt || allocation?.key !== key || marker?.kind !== "prepare-save") return "unresolved";
      const terminal = row.terminal;
      if (!allocation.recovery && terminal?.kind === "stored" && terminal.predecessor === marker.position) return "stored";
      const successor = points.find(point => point.seq >= marker.position + 1);
      return successor ? "excluded" : "unresolved";
    };
  }
  stores.set(store, binding);
  return store;
}

type AssignmentObject = { kind: "channel"; id: string } | { kind: "agent"; id: string } | { kind: "person"; id: string }
  | { kind: "endpoint"; id: readonly [string, string] };
export type AssignmentRecord = { object: AssignmentObject; owner: PersonId; tag: string; record: string };
type RuleRecord = { id: string; record: string };

export function rowObject(record: unknown): Record<string, unknown> | undefined {
  if (!nonempty(record)) return undefined;
  try {
    const value: unknown = JSON.parse(record);
    return object(value) ? value : undefined;
  } catch { return undefined; }
}

function isAssignmentObjectId(kind: unknown, id: unknown): boolean {
  if (kind === "channel") return isChannelTagName(id);
  if (kind === "agent") return isAgentId(id);
  if (kind === "person") return isPersonId(id);
  if (kind !== "endpoint" || !Array.isArray(id) || id.length !== 2 || typeof id[0] !== "string" || !isPersonId(id[1])) return false;
  try { endpointToken(id[0]); return true; }
  catch { return false; }
}

function assignmentKey(row: unknown): string | undefined {
  if (!object(row) || !object(row.object) || !isPersonId(row.owner)) return undefined;
  const { kind, id } = row.object;
  if (!isAssignmentObjectId(kind, id) || !isChannelTagValue(row.tag)) return undefined;
  const record = rowObject(row.record);
  const actor = recordedTagActor(record?.addedBy);
  if (record?.v !== 1 || !object(record.object) || record.object.kind !== kind || !isDeepStrictEqual(record.object.id, id) || record.tag !== row.tag
    || typeof record.addedAt !== "number" || !Number.isSafeInteger(record.addedAt) || record.addedAt < 0 || !actor
    || (actor.kind === "person" && !isDeepStrictEqual(actor.id, row.owner))
    || (record.writerOwner !== undefined && JSON.stringify(record.writerOwner) !== JSON.stringify(row.owner))) return undefined;
  return JSON.stringify([kind, id, row.tag, row.owner]);
}

function ruleKey(row: unknown): string | undefined {
  return object(row) && isRuleId(row.id)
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

export function readChannelTagPolicy(head: RegistrationHead) {
  const raw = rawTagPolicy(head);
  const policy = object(raw) && raw.v === 1 ? raw : undefined;
  return {
    v: 1 as const,
    revision: tagPolicyRevision(raw),
    assignments: section<AssignmentRecord>(policy?.assignments, assignmentKey),
    rules: section<RuleRecord>(policy?.rules, ruleKey),
    directGrants: records(policy?.directGrants), baselineGrants: records(policy?.baselineGrants),
    membershipGrants: records(policy?.membershipGrants), managementGrants: records(policy?.managementGrants),
    modes: records(policy?.modes), schedules: records(policy?.schedules),
  };
}

export type ChannelTagPolicy = ReturnType<typeof readChannelTagPolicy>;

export type PinnedChannelTagSpace = Readonly<SpaceStoreIdentity & {
  position: number;
  revision: string | null;
  policy: ChannelTagPolicy;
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
  return store && { store, ...stores.get(store)! };
}

export function tagDecisionEvidence(store: ChannelTagEntryStore): ChannelTagDecisionEvidence | undefined {
  return stores.get(store)?.decisionEvidence;
}

export async function pinChannelTagSpace(store: ChannelTagEntryStore): Promise<PinnedChannelTagSpace> {
  const bound = stores.get(store);
  if (!bound) throw new Error("ChannelTagBasisUnproved: store was not opened with its broker pin");
  const snapshot = await store.read();
  if (!snapshot || !store.historyProved(snapshot)) throw new Error("ChannelTagOrderUnproved: cannot pin the live index and broker history");
  const policy = readChannelTagPolicy(snapshot.head);
  const basis = freezeJson({ ...bound.identity, position: snapshot.revision, revision: policy.revision, policy });
  bases.set(basis, store);
  return basis;
}
