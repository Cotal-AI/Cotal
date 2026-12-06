import { isDeepStrictEqual } from "node:util";
import { continueOriginalChannelTagEntry, firstCreatorProof, type EntryResult, type Registered } from "./channel-tag-entry.js";
import { operationStamp } from "./channel-tag-input.js";
import { ChannelTagStoreUnavailable, pinnedChannelTagAuthority, type PinnedChannelTagSpace } from "./channel-tag-policy.js";
import { isAgentId, isPersonId, liveFloor, nonempty, registrationKey, terminalRefusal,
  type ChannelTagEntryStore, type Registration, type RegistrationHead, type RegistrationSnapshot, type Standing } from "./channel-tag-store.js";

type Cut = { kind: "stopped"; reason: "A" | "K" } | { kind: "prior"; reason: "P" | "A" | "K" }
  | { kind: "expired" } | { kind: "unresolved" };

type Selection = Exclude<Cut, { kind: "unresolved" }> | { kind: "unresolved"; basis: number };

function continuity(head: RegistrationHead, writer: Standing): "continues" | "lost" | "unknown" {
  const member = writer.kind === "person" ? writer.id : writer.member;
  const interval = head.members[JSON.stringify(member)];
  if (interval === null || (nonempty(interval) && interval !== writer.interval)) return "lost";
  if (writer.kind === "agent") {
    const link = head.agents[writer.lifecycle];
    if (link === null || link?.id === null || (isAgentId(link?.id) && link.id !== writer.id)
      || (nonempty(link?.link) && link.link !== writer.link)
      || (isPersonId(link?.member) && !isDeepStrictEqual(link.member, writer.member))) return "lost";
    if (!isAgentId(link?.id) || !nonempty(link?.link) || !isPersonId(link?.member)) return "unknown";
  }
  return interval === writer.interval ? "continues" : "unknown";
}

const relinquished = new WeakSet<Registered>();

/** First decision cut only. The exclusive producer owns all clock/admission writes and the
 * selecting owner through the native CAS. No policy gate can yet authorize a decision. */
export async function decideChannelTagWrite(original: Registered, pinned: PinnedChannelTagSpace): Promise<Cut & { application: EntryResult }> {
  const proof = firstCreatorProof(original);
  if (!proof?.row.writer || !isDeepStrictEqual(proof.request.requester, original.requester) || proof.request.transportId !== original.transportId
    || proof.row.attempt !== original.attempt || !isDeepStrictEqual(proof.row.writer, original.writer)
    || original.key !== registrationKey(proof.row.writer, proof.row.operationId)) {
    throw new Error("ChannelTagFirstCreatorUnproved: the coordinate must come from this acknowledged entry");
  }
  const bound = pinnedChannelTagAuthority(pinned);
  if (!bound || bound.store !== proof.store || bound.store !== proof.authority.store) {
    throw new Error("ChannelTagBasisUnproved: pin and entry must belong to the same broker store binding");
  }
  return bound.withExclusiveSelection(async (owner) => {
    if (relinquished.has(original)) throw new Error("ChannelTagDecisionRelinquished: recovery owns the original attempt");
    const cut = await selectCut(original, pinned, proof, owner);
    if (cut.kind === "unresolved") {
      relinquished.add(original);
      proof.authority.relinquish({ key: original.key, attempt: original.attempt, basis: cut.basis });
    }
    const release = cut.kind === "stopped" || (cut.kind === "prior" && cut.reason === "K") ? "silent" : cut.kind;
    const application = await continueOriginalChannelTagEntry(proof.authority, original, release)
      .catch((cause: unknown) => {
        if (cause instanceof ChannelTagStoreUnavailable) return { kind: "silent" } as const;
        throw cause;
      });
    return cut.kind === "unresolved" ? { kind: "unresolved", application } : { ...cut, application };
  });
}

async function selectCut(original: Registered, pinned: PinnedChannelTagSpace,
  proof: NonNullable<ReturnType<typeof firstCreatorProof>>, owner: string | null,
): Promise<Selection> {
  const { store } = proof;
  const snapshot = await store.read().catch((cause: unknown) => {
    if (cause instanceof ChannelTagStoreUnavailable) return undefined;
    throw cause;
  });
  if (!snapshot || !store.historyProved(snapshot) || snapshot.revision < pinned.position
    || snapshot.revision <= proof.predecessor) return { kind: "unresolved", basis: pinned.position };
  const { head, revision } = snapshot;
  const unresolved = { kind: "unresolved", basis: revision } as const;
  const row = head.registrations[original.key];
  if (!row) return unresolved;
  const { stop: _stop, decision: _decision, ...registration } = row;
  if (!isDeepStrictEqual(registration, proof.row)) return unresolved;
  const refusal = terminalRefusal(row, snapshot);
  if (refusal === "A" || refusal === "K" || refusal === "P") return { kind: "prior", reason: refusal };
  if (refusal === "F") throw new Error("ChannelTagFailedProjectionUnavailable: use the E1 failed-projection cut");
  if (refusal === "unknown" || owner !== row.owner) return unresolved;
  const stamp = operationStamp(row.operationId)!;
  const floor = liveFloor(head);
  if (floor === undefined || head.now === null || stamp > head.now) return unresolved;
  if (stamp < floor) {
    if (head.floor !== floor && await appendCut(store, snapshot, { ...head, floor, lastTime: head.now }) !== "landed") return unresolved;
    return { kind: "expired" };
  }
  const admission = continuity(head, original.writer);
  if (admission === "continues") {
    if (revision !== pinned.position) throw new Error("ChannelTagBasisMoved: the pinned space position is no longer current");
    throw new Error("ChannelTagGate1Unavailable: form-level tags and target projection are outside the first cut");
  }
  if (!Number.isSafeInteger(head.fence + 1)) return unresolved;
  const reason = admission === "lost" ? "A" : "K";
  const terminal: Registration = { ...row, stop: reason, decision: { phase: "continuity", at: head.now, predecessor: revision } };
  const result = await appendCut(store, snapshot, { ...head, lastTime: head.now, fence: head.fence + 1,
    registrations: { ...head.registrations, [original.key]: terminal } });
  return result === "landed" ? { kind: "stopped", reason } : unresolved;
}

function appendCut(store: ChannelTagEntryStore, snapshot: RegistrationSnapshot, head: RegistrationHead) {
  return store.append(snapshot, head).catch((cause: unknown) => {
    if (cause instanceof ChannelTagStoreUnavailable) return "unavailable" as const;
    throw cause;
  });
}
