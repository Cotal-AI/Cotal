import { isDeepStrictEqual } from "node:util";
import { continueOriginalChannelTagEntry, firstCreatorProof, isUnavailableReply, type EntryResult, type Registered } from "./channel-tag-entry.js";
import { selectTagGates, type ChannelTagDecisionEvidence } from "./channel-tag-gates.js";
import { checkTagGuarantees } from "./channel-tag-guarantee.js";
import { isChannelTagTuple, operationStamp } from "./channel-tag-input.js";
import { ChannelTagStoreUnavailable, pinnedChannelTagAuthority, readChannelTagPolicy, rowObject, type PinnedChannelTagSpace } from "./channel-tag-policy.js";
import { buildTagSaveWork } from "./channel-tag-save-work.js";
import { proposeTagSave } from "./channel-tag-save-records.js";
import { acquireTagControls, inspectTagControls, revalidateTagPaths, tagControls } from "./channel-tag-staging.js";
import { isAgentId, isPersonId, liveFloor, nonempty, recordedTagActor, recoverChannelTagEntries, terminalRefusal,
  type AbandonedAppend, type ChannelTagEntryStore, type RegistrationHead, type RegistrationSnapshot, type Standing } from "./channel-tag-store.js";
import { boundedTagReference, verifiedTagTerminal, type ChannelTagTerminal, type StoredTagTerminal } from "./channel-tag-terminal.js";

type Cut = { kind: "prior"; reason: "A" | "K" | "P" | "F" } | { kind: "expired" } | { kind: "unresolved" }
  | { kind: "prior"; terminal: ChannelTagTerminal }
  | { kind: "stopped"; reason: Extract<ChannelTagTerminal, { kind: "stop" }>["reason"]; terminal: ChannelTagTerminal }
  | { kind: "unchanged"; terminal: Extract<ChannelTagTerminal, { kind: "unchanged" }> }
  | { kind: "stored"; terminal: StoredTagTerminal };
type Selection = { kind: "legacy-prior"; reason: "A" | "K" | "P" | "F" } | { kind: "expired" }
  | { kind: "unresolved"; basis: number } | { kind: "terminal"; basis: number; chosen: ChannelTagTerminal; result: "landed" | "unknown" | "prior" | "unsent" };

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
  if (!proof) throw new Error("ChannelTagFirstCreatorUnproved: the coordinate must come from this acknowledged entry");
  const bound = pinnedChannelTagAuthority(pinned);
  if (!bound || bound.store !== proof.store || bound.store !== proof.authority.store) {
    throw new Error("ChannelTagBasisUnproved: pin and entry must belong to the same broker store binding");
  }
  return bound.withExclusiveSelection(async (currentOwner) => {
    if (relinquished.has(original)) throw new Error("ChannelTagDecisionRelinquished: recovery owns the original attempt");
    if (atSaveSeam.has(original)) throw new Error("ChannelTagSaveUnavailable: this preparation already reached the Save seam");
    const cut = await selectCut(original, pinned, proof, currentOwner, bound.decisionEvidence);
    const relinquish = (basis: number) => {
      relinquished.add(original);
      proof.authority.relinquish({ key: original.key, attempt: original.attempt, basis });
    };
    if (cut.kind === "unresolved") relinquish(cut.basis);
    if (cut.kind !== "terminal") {
      const release = cut.kind === "legacy-prior" ? cut.reason === "K" ? "silent" : cut.reason === "F" ? "failed-projection" : "prior" : cut.kind;
      let observed: "A" | "F" | "P" | undefined;
      const application = await continueOriginalChannelTagEntry(proof.authority, original, release,
        cut.kind === "legacy-prior" ? (refusal) => { observed = refusal; } : undefined);
      if (cut.kind === "legacy-prior") {
        if (observed === cut.reason) return { kind: "prior", reason: cut.reason, application };
        return { kind: "unresolved", application: isUnavailableReply(application, original.transportId) ? application : { kind: "silent" } };
      }
      return cut.kind === "expired" ? { kind: "expired", application } : { kind: "unresolved", application };
    }
    let terminal = undefined as ChannelTagTerminal | undefined;
    const application = await continueOriginalChannelTagEntry(proof.authority, original,
      {
        ...(cut.chosen.phase === "failed-target" ? { failedProjection: true as const } : {}),
        ...(cut.chosen.phase === "continuity" ? { silentAtCut: true as const } : {}),
        observeTerminal: (observed) => { terminal = observed; },
      });
    if (bound.store.epochProved?.() === false) {
      relinquish(cut.basis);
      return { kind: "unresolved", application: { kind: "silent" } };
    }
    if (!terminal) {
      relinquish(cut.basis);
      const mayHaveSent = cut.chosen.kind === "stored" && cut.result !== "unsent";
      return { kind: "unresolved", application: !mayHaveSent && isUnavailableReply(application, original.transportId) ? application : { kind: "silent" } };
    }
    if (terminal.kind === "stored" && !(application.kind === "reply" && application.reply.ok)) return { kind: "unresolved", application };
    if (cut.result === "prior" || !isDeepStrictEqual(terminal, cut.chosen)) return { kind: "prior", terminal, application };
    if (terminal.kind === "stored") return { kind: "stored", terminal, application };
    return terminal.kind === "unchanged" ? { kind: "unchanged", terminal, application }
      : { kind: "stopped", reason: terminal.reason, terminal, application };
  });
}

function readCut(store: ChannelTagEntryStore) {
  return store.read().catch((cause: unknown) => {
    if (cause instanceof ChannelTagStoreUnavailable) return undefined;
    throw cause;
  });
}

function decisionCut(snapshot: RegistrationSnapshot | undefined, original: Registered, proof: CreatorProof, owner: string | null, minimum: number) {
  const basis = snapshot?.revision ?? minimum;
  const unresolved = { kind: "unresolved", basis } as const;
  if (!snapshot || !proof.store.historyProved(snapshot) || basis < minimum || basis <= proof.predecessor) return unresolved;
  const { head } = snapshot;
  const row = head.registrations[original.key];
  if (!row) return unresolved;
  const { stop: _stop, decision: _decision, terminal: _terminal, ...registration } = row;
  if (!isDeepStrictEqual(registration, proof.row)) return unresolved;
  const prior = verifiedTagTerminal(row, snapshot);
  if (prior === "unknown") return unresolved;
  if (prior) return { kind: "terminal", basis, chosen: prior, result: "prior", snapshot } as const;
  const refusal = terminalRefusal(row, snapshot);
  if (refusal === "unknown") return unresolved;
  if (refusal) return { kind: "legacy-prior", reason: refusal } as const;
  if (owner !== row.owner) return unresolved;
  const stamp = operationStamp(row.operationId)!;
  const floor = liveFloor(head);
  const at = head.now;
  if (floor === undefined || at === null || stamp > at) return unresolved;
  if (stamp < floor) return { kind: "expiry", basis, snapshot, floor, at } as const;
  return { kind: "live", basis, snapshot, row, at, policy: readChannelTagPolicy(head), admission: continuity(head, original.writer) } as const;
}

type LiveCut = Extract<ReturnType<typeof decisionCut>, { kind: "live" }>;
type GateCut = Parameters<typeof selectTagGates>[1];

function continuityStop(cut: LiveCut): ChannelTagTerminal {
  return { kind: "stop", phase: "continuity", reason: cut.admission === "lost" ? "A" : "K",
    at: cut.at, predecessor: cut.basis, revision: cut.policy.revision };
}

async function selectCut(original: Registered, pinned: PinnedChannelTagSpace, proof: CreatorProof, currentOwner: () => string | null,
  evidence: ChannelTagDecisionEvidence,
): Promise<Selection> {
  const { store } = proof;
  const first = decisionCut(await readCut(store), original, proof, currentOwner(), pinned.position);
  if (first.kind === "expiry") return closeExpired(store, first);
  if (first.kind !== "live") return first;
  if (first.admission !== "continues") return appendTerminal(store, first, original.key, continuityStop(first));
  if (!isChannelTagTuple(first.row.input) || !evidence) return { kind: "unresolved", basis: first.basis };
  const [, channel, tag, expected] = first.row.input;
  const cut = { snapshot: first.snapshot, writer: original.writer, channel, tag, registrationCeiling: first.row.ceiling,
    key: original.key, attempt: original.attempt };
  const chosen = selectTagGates(first.policy, cut, evidence, expected, pinned);
  if (chosen === "unresolved") return { kind: "unresolved", basis: first.basis };
  if (chosen.kind !== "prepared") return appendTerminal(store, first, original.key, chosen);
  return stageDecision(original, cut, proof, first, evidence, chosen, expected, currentOwner, pinnedChannelTagAuthority(pinned)?.commitRegisteredTagMutation);
}

async function stageDecision(original: Registered, cut: GateCut, proof: CreatorProof, initial: LiveCut, evidence: ChannelTagDecisionEvidence,
  preparation: Extract<ReturnType<typeof selectTagGates>, { kind: "prepared" }>, expected: string, currentOwner: () => string | null,
  commit: NonNullable<ReturnType<typeof pinnedChannelTagAuthority>>["commitRegisteredTagMutation"],
): Promise<Selection> {
  const authority = evidence.gate6!;
  const { ready, generations, ownerAfter, policyReadGeneration, formGeneration } = preparation;
  const controls = tagControls(ready.analysis, policyReadGeneration);
  const { head } = initial.snapshot;
  const operation = { space: head.space, key: original.key, attempt: original.attempt, owner: initial.row.owner, fence: head.fence };
  const { store } = proof;
  if (controls.length && !Number.isSafeInteger(head.fence + 1)) return { kind: "unresolved", basis: initial.basis };
  const installed = await acquireTagControls(authority, operation, controls, currentOwner);
  await authority.beforeRevalidate?.(cut);
  const final = decisionCut(await readCut(store), original, proof, currentOwner(), initial.basis);
  const cleanup = controls.length ? async (snapshot: RegistrationSnapshot, fence: number) => {
    const { owned } = inspectTagControls(authority, operation, controls, { ...cut, snapshot });
    for (const intent of owned) await authority.retire(operation, intent, fence);
  } : undefined;
  if (final.kind === "expiry") return closeExpired(store, final, cleanup && ((fence) => cleanup(final.snapshot, fence)));
  if (final.kind === "terminal" && cleanup) return { kind: "unresolved", basis: final.basis };
  if (final.kind !== "live") return final;
  const finalCut = { ...cut, snapshot: final.snapshot };
  const release = cleanup && ((fence: number) => cleanup(final.snapshot, fence));
  if (final.admission !== "continues") return appendTerminal(store, final, original.key, continuityStop(final), release);
  if (final.snapshot.head.fence !== operation.fence) return { kind: "unresolved", basis: final.basis };
  if (final.policy.revision !== ready.revision) {
    const earlier = selectTagGates(final.policy, finalCut, evidence, expected, { revision: null, position: final.basis }, "revised");
    if (earlier === "unresolved" || earlier.kind === "prepared") return { kind: "unresolved", basis: final.basis };
    return appendTerminal(store, final, original.key, earlier, release);
  }
  if (commit && !isDeepStrictEqual(final.policy, initial.policy)) return { kind: "unresolved", basis: final.basis };
  const paths = revalidateTagPaths(authority, finalCut, ready.analysis, controls);
  const current = authority.generations(finalCut);
  const installedProof = inspectTagControls(authority, operation, controls, finalCut);
  const retireOwned = controls.length ? async (fence: number) => {
    for (const intent of installedProof.owned) await authority.retire(operation, intent, fence);
  } : undefined;
  const { ceiling } = ready;
  const projected = { at: final.at, predecessor: final.basis, revision: ready.revision, phase: "projected", ceiling } as const;
  const checks = (["authority", "sources", "effect"] as const).map((key) => ({ before: generations[key], after: current[key] }));
  if (formGeneration !== undefined) checks.push({ before: formGeneration, after: evidence.formTags(finalCut).generation });
  if (paths.changed || installedProof.changed || checks.some(({ before, after }) => boundedTagReference(after) && after !== before)) {
    return appendTerminal(store, final, original.key, { ...projected, kind: "stop", reason: "A" }, retireOwned);
  }
  const missing = !installed || paths.missing || installedProof.missing || checks.some(({ after }) => !boundedTagReference(after));
  const guarantee = missing ? null : evidence.tagGuarantee!(finalCut);
  const assurance = missing
    ? { kind: "stop", reason: "K" } as const
    : checkTagGuarantees(ready.analysis, final.policy.schedules, finalCut, guarantee, ownerAfter);
  if (assurance.kind === "stop") return appendTerminal(store, final, original.key, { ...projected, ...assurance }, retireOwned);
  if (commit) {
    const before = ready.analysis.overlay.before;
    const addedBy = before && recordedTagActor(rowObject(before.record)?.addedBy);
    const retired = addedBy?.kind === "agent" && addedBy.id !== final.row.writer?.id
      && evidence.retirement(addedBy.id, finalCut) === true ? addedBy.id : undefined;
    const proposal = proposeTagSave(final.snapshot.head, final.row, final.at, retired);
    const work = buildTagSaveWork(ready.analysis, controls, assurance, guarantee);
    if (proposal && work && isDeepStrictEqual(proposal.audit.before, before)) {
      const chosen: StoredTagTerminal = { ...projected, kind: "stored", ...proposal, work };
      const result = await commit(final.snapshot, original.key, chosen, proof, currentOwner, current).catch((cause: unknown) => {
        if (cause instanceof ChannelTagStoreUnavailable) return "unknown" as const;
        throw cause;
      });
      if (result === "landed" || result === "unknown" || result === "moved" || result === "unsent") return { kind: "terminal", basis: final.basis,
        chosen: { ...chosen, predecessor: final.basis + 1 }, result: result === "landed" || result === "unsent" ? result : "unknown" };
      if (result === "unavailable") return { kind: "unresolved", basis: final.basis };
    }
    return appendTerminal(store, final, original.key, { ...projected, kind: "stop", reason: "K" }, retireOwned);
  }
  const maySave = { ...ready, kind: "may-save", at: final.at, predecessor: final.basis, fence: operation.fence, assurance, controls } as const;
  atSaveSeam.add(original);
  throw new Error("ChannelTagSaveUnavailable: installed and revalidated registration requires Save", { cause: maySave });
}

async function closeExpired(store: ChannelTagEntryStore, cut: Extract<ReturnType<typeof decisionCut>, { kind: "expiry" }>,
  cleanup?: (fence: number) => Promise<void>,
): Promise<Selection> {
  const { snapshot, floor, at, basis } = cut;
  const { head } = snapshot;
  const fence = head.fence + Number(cleanup !== undefined);
  if (!Number.isSafeInteger(fence)) return { kind: "unresolved", basis };
  if ((cleanup || head.floor !== floor) && await appendCut(store, snapshot, { ...head, floor, lastTime: at, fence }) !== "landed") {
    return { kind: "unresolved", basis };
  }
  await cleanup?.(fence);
  return { kind: "expired" };
}

async function appendTerminal(store: ChannelTagEntryStore, cut: LiveCut, key: string, chosen: ChannelTagTerminal,
  cleanup?: (fence: number) => Promise<void>,
): Promise<Selection> {
  const { snapshot, row, at, basis } = cut;
  const { head } = snapshot;
  const fence = head.fence + (cleanup || chosen.phase === "continuity" || chosen.kind === "stop" && chosen.reason === "A" ? 1 : 0);
  if (!Number.isSafeInteger(fence)) return { kind: "unresolved", basis };
  const result = await appendCut(store, snapshot, { ...head, lastTime: at, fence,
    registrations: { ...head.registrations, [key]: { ...row, terminal: chosen } } });
  if (store.preparedTerminals) chosen = { ...chosen, predecessor: basis + 1 };
  if (result === "landed") await cleanup?.(fence);
  if (result !== "landed" && cleanup) {
    const current = await readCut(store);
    const stored = current?.head.registrations[key];
    if (current && stored?.attempt === row.attempt && store.historyProved(current) && current.head.fence >= fence
      && isDeepStrictEqual(verifiedTagTerminal(stored, current), chosen) && store.ownsTerminal?.(current, row.attempt) === true) {
      await cleanup(current.head.fence);
      return { kind: "terminal", basis, chosen, result: "landed" };
    }
  }
  if (result === "unavailable" && chosen.phase !== "continuity") return { kind: "unresolved", basis };
  return { kind: "terminal", basis, chosen, result: result === "landed" ? result : "unknown" };
}

function appendCut(store: ChannelTagEntryStore, snapshot: RegistrationSnapshot, head: RegistrationHead) {
  return store.append(snapshot, head).catch((cause: unknown) => {
    if (cause instanceof ChannelTagStoreUnavailable) return "unavailable" as const;
    throw cause;
  });
}

/** Use only a C7 relinquishment ticket or independently proved abandonment handed to recovery. */
export async function recoverStagedChannelTagWrite(pinned: PinnedChannelTagSpace, ticket: AbandonedAppend): Promise<"reconciled" | "owed"> {
  const bound = pinnedChannelTagAuthority(pinned);
  if (!bound) throw new Error("ChannelTagBasisUnproved: recovery requires the ordered broker store");
  return bound.withExclusiveSelection(async () => {
    const { store, decisionEvidence } = bound;
    const authority = decisionEvidence.gate6;
    const recovered = await recoverChannelTagEntries(store, ticket).catch((cause: unknown) => {
      if (cause instanceof ChannelTagStoreUnavailable) return "owed" as const;
      throw cause;
    });
    if (recovered === "owed" || !authority) return recovered;
    const snapshot = await readCut(store);
    if (!snapshot || !store.historyProved(snapshot)) return "owed";
    const { head } = snapshot;
    const found = Object.entries(head.registrations).find(([, candidate]) => candidate.attempt === ticket.attempt);
    if (!found) {
      if (snapshot.revision <= ticket.basis) return "owed";
      try { return await authority.close(head.space, ticket.key, ticket.attempt) === true ? "reconciled" : "owed"; }
      catch { return "owed"; }
    }
    const [foundKey, row] = found;
    if (foundKey !== ticket.key) return "owed";
    if (row.attempt !== ticket.attempt || !row.writer || !isChannelTagTuple(row.input)) return "owed";
    const registered = await authority.intents(head.space, ticket.key, ticket.attempt);
    if (registered === "absent") return "reconciled";
    if (!registered) return "owed";
    const { operation, intents } = registered;
    if (operation.space !== head.space || operation.key !== ticket.key || operation.attempt !== row.attempt || operation.owner !== row.owner
      || !Number.isSafeInteger(operation.fence) || operation.fence < row.fence || operation.fence > head.fence || intents.length > 2050) return "owed";
    const terminal = verifiedTagTerminal(row, snapshot);
    const floor = liveFloor(head);
    if (terminal === "unknown" || terminal?.kind === "unchanged" || terminal?.kind === "stored"
      || !terminal && (floor === undefined || operationStamp(row.operationId)! >= floor)) return "owed";
    const fence = head.fence + Number(head.fence === operation.fence);
    if (!Number.isSafeInteger(fence)) return "owed";
    if ((fence !== head.fence || !terminal && floor !== head.floor) && await appendCut(store, snapshot, {
      ...head, fence, floor: !terminal ? floor! : head.floor,
    }) !== "landed") return "owed";
    const [, channel, tag] = row.input;
    const inspected = inspectTagControls(authority, operation, intents, { snapshot, writer: row.writer, channel, tag,
      registrationCeiling: row.ceiling, key: ticket.key, attempt: ticket.attempt });
    for (const intent of inspected.proved) await authority.retire(operation, intent, fence);
    return inspected.unexplained || inspected.proved.length < inspected.owned.length ? "owed" : "reconciled";
  });
}
