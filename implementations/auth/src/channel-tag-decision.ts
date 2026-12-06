import { isDeepStrictEqual } from "node:util";
import { continueOriginalChannelTagEntry, firstCreatorProof, type EntryResult, type Registered } from "./channel-tag-entry.js";
import { selectTagGates, type ChannelTagDecisionEvidence } from "./channel-tag-gates.js";
import { checkTagGuarantees } from "./channel-tag-guarantee.js";
import { isChannelTagTuple, operationStamp } from "./channel-tag-input.js";
import { ChannelTagStoreUnavailable, pinnedChannelTagAuthority, readChannelTagPolicy, type PinnedChannelTagSpace } from "./channel-tag-policy.js";
import { acquireTagControls, inspectTagControls, tagControls, type TagControl } from "./channel-tag-staging.js";
import { isAgentId, isPersonId, liveFloor, nonempty, registrationKey, terminalRefusal,
  type ChannelTagEntryStore, type RegistrationHead, type RegistrationSnapshot, type Standing } from "./channel-tag-store.js";
import { boundedTagReference, verifiedTagTerminal, type ChannelTagTerminal } from "./channel-tag-terminal.js";

type Cut = { kind: "prior"; reason: "A" | "K" | "P" | "F" } | { kind: "expired" } | { kind: "unresolved" }
  | { kind: "prior"; terminal: ChannelTagTerminal }
  | { kind: "stopped"; reason: Extract<ChannelTagTerminal, { kind: "stop" }>["reason"]; terminal: ChannelTagTerminal }
  | { kind: "unchanged"; terminal: Extract<ChannelTagTerminal, { kind: "unchanged" }> };
type Selection = { kind: "legacy-prior"; reason: "A" | "K" | "P" | "F" } | { kind: "expired" }
  | { kind: "unresolved"; basis: number } | { kind: "terminal"; basis: number; chosen: ChannelTagTerminal; result: "landed" | "unknown" | "prior" };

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
const atSaveSeam = new WeakSet<Registered>();

type CreatorProof = NonNullable<ReturnType<typeof firstCreatorProof>>;

/** The first creator selects under the same ordered authority that bound the pin. */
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
    if (atSaveSeam.has(original)) throw new Error("ChannelTagSaveUnavailable: this preparation already reached the Save seam");
    const cut = await selectCut(original, pinned, proof, owner, bound.decisionEvidence);
    const relinquish = (basis: number) => {
      relinquished.add(original);
      proof.authority.relinquish({ key: original.key, attempt: original.attempt, basis });
    };
    if (cut.kind === "unresolved") relinquish(cut.basis);
    if (cut.kind !== "terminal") {
      const release = cut.kind === "legacy-prior" ? cut.reason === "K" ? "silent" : cut.reason === "F" ? "failed-projection" : "prior" : cut.kind;
      const application = await continueOriginalChannelTagEntry(proof.authority, original, release);
      if (cut.kind === "legacy-prior") return { kind: "prior", reason: cut.reason, application };
      return cut.kind === "expired" ? { kind: "expired", application } : { kind: "unresolved", application };
    }
    let terminal: ChannelTagTerminal | undefined = cut.chosen.phase !== "failed-target" && cut.result === "prior" ? cut.chosen : undefined;
    const application = await continueOriginalChannelTagEntry(proof.authority, original,
      {
        ...(cut.chosen.phase === "failed-target" ? { failedProjection: true as const } : {}),
        ...(cut.chosen.phase === "continuity" ? { silentAtCut: true as const } : {}),
        observeTerminal: (observed) => { terminal = observed; },
      });
    if (!terminal) {
      if (cut.result === "landed" && cut.chosen.phase !== "failed-target" && application.kind === "silent") {
        terminal = cut.chosen;
      } else {
        relinquish(cut.basis);
        return { kind: "unresolved", application };
      }
    }
    if (cut.result === "prior" || !isDeepStrictEqual(terminal, cut.chosen)) return { kind: "prior", terminal, application };
    return terminal.kind === "unchanged" ? { kind: "unchanged", terminal, application }
      : { kind: "stopped", reason: terminal.reason, terminal, application };
  });
}

async function selectCut(original: Registered, pinned: PinnedChannelTagSpace, proof: CreatorProof, owner: string | null,
  evidence: ChannelTagDecisionEvidence,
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
  const { stop: _stop, decision: _decision, terminal: _terminal, ...registration } = row;
  if (!isDeepStrictEqual(registration, proof.row)) return unresolved;
  const prior = verifiedTagTerminal(row, snapshot);
  if (prior === "unknown") return unresolved;
  if (prior) return { kind: "terminal", basis: revision, chosen: prior, result: "prior" };
  const refusal = terminalRefusal(row, snapshot);
  if (refusal === "unknown") return unresolved;
  if (refusal) return { kind: "legacy-prior", reason: refusal };
  if (owner !== row.owner) return unresolved;
  const stamp = operationStamp(row.operationId)!;
  const floor = liveFloor(head);
  if (floor === undefined || head.now === null || stamp > head.now) return unresolved;
  if (stamp < floor) {
    if (head.floor !== floor && await appendCut(store, snapshot, { ...head, floor, lastTime: head.now }) !== "landed") return unresolved;
    return { kind: "expired" };
  }
  const policy = readChannelTagPolicy(head);
  const admission = continuity(head, original.writer);
  let chosen: ReturnType<typeof selectTagGates>;
  let owned: readonly TagControl[] = [];
  let staged = false;
  const operation = { space: head.space, key: original.key, attempt: original.attempt, owner: row.owner, fence: head.fence };
  if (admission !== "continues") {
    chosen = { kind: "stop", phase: "continuity", reason: admission === "lost" ? "A" : "K",
      at: head.now, predecessor: revision, revision: policy.revision };
  } else {
    if (!isChannelTagTuple(row.input) || !evidence) return unresolved;
    const [, channel, tag, expected] = row.input;
    const cut = { snapshot, writer: original.writer, channel, tag, registrationCeiling: row.ceiling,
      key: original.key, attempt: original.attempt };
    chosen = selectTagGates(policy, cut, evidence, expected, pinned);
    if (chosen !== "unresolved" && chosen.kind === "prepared") {
      const authority = evidence.gate6!;
      const { ready, generations, ownerAfter, policyReadGeneration, formGeneration } = chosen;
      const controls = tagControls(ready.analysis, policyReadGeneration);
      staged = controls.length > 0;
      if (staged && !Number.isSafeInteger(head.fence + 1)) return unresolved;
      const installed = await acquireTagControls(authority, operation, controls);
      const final = await store.read().catch((cause: unknown) => {
        if (cause instanceof ChannelTagStoreUnavailable) return undefined;
        throw cause;
      });
      if (!final || final.revision !== revision || !store.historyProved(final)) return unresolved;
      const finalCut = { ...cut, snapshot: final };
      const current = authority.generations(finalCut);
      const installedProof = inspectTagControls(authority, operation, controls, finalCut);
      owned = installedProof.owned;
      const { at, predecessor, ceiling } = ready;
      const checks = (["authority", "sources", "effect"] as const).map((key) => ({ before: generations[key], after: current[key] }));
      if (formGeneration !== undefined) checks.push({ before: formGeneration, after: evidence.formTags(finalCut).generation });
      if (installedProof.changed || checks.some(({ before, after }) => boundedTagReference(after) && after !== before)) {
        chosen = { at, predecessor, revision: ready.revision, kind: "stop", phase: "projected", ceiling, reason: "A" };
      } else {
        const assurance = !installed || installedProof.missing || checks.some(({ after }) => !boundedTagReference(after)) ? { kind: "stop", reason: "K" } as const
          : checkTagGuarantees(ready.analysis, policy.schedules, finalCut, evidence.tagGuarantee!(finalCut), ownerAfter);
        if (assurance.kind === "assured") {
          const maySave = { ...ready, kind: "may-save", fence: head.fence, assurance, controls } as const;
          atSaveSeam.add(original);
          throw new Error("ChannelTagSaveUnavailable: installed and revalidated registration requires Save", { cause: maySave });
        }
        chosen = { at, predecessor, revision: ready.revision, phase: "projected", ceiling, ...assurance };
      }
    }
  }
  if (chosen === "unresolved") return unresolved;
  const fence = head.fence + (staged || chosen.phase === "continuity" || chosen.kind === "stop" && chosen.reason === "A" ? 1 : 0);
  if (!Number.isSafeInteger(fence)) return unresolved;
  const result = await appendCut(store, snapshot, { ...head, lastTime: head.now, fence,
    registrations: { ...head.registrations, [original.key]: { ...row, terminal: chosen } } });
  if (result === "landed") {
    for (const intent of owned) await evidence.gate6!.retire(operation, intent, fence);
  }
  if (result === "unavailable" && chosen.phase !== "continuity") return unresolved;
  return { kind: "terminal", basis: revision, chosen, result: result === "landed" ? result : "unknown" };
}

function appendCut(store: ChannelTagEntryStore, snapshot: RegistrationSnapshot, head: RegistrationHead) {
  return store.append(snapshot, head).catch((cause: unknown) => {
    if (cause instanceof ChannelTagStoreUnavailable) return "unavailable" as const;
    throw cause;
  });
}
