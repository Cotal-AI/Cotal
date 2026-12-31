import { isDeepStrictEqual } from "node:util";
import type { TagEffectDomain } from "./channel-tag-effect-domain.js";
import { analyzeChannelTagEffects, type TagEffectAnalysis } from "./channel-tag-effects.js";
import type { TagGate6Authority, TagPrerequisiteGenerations } from "./channel-tag-staging.js";
import { checkTagGuarantees, type TagGuaranteeProof } from "./channel-tag-guarantee.js";
import { consultsChannelTag, readTagRule, type TagActor, type TagRule } from "./channel-tag-match.js";
import { rowObject, type AssignmentRecord, type ChannelTagPolicy } from "./channel-tag-policy.js";
import { recordedTagActor, type PersonId, type RegistrationSnapshot, type Standing } from "./channel-tag-store.js";
import { boundedTagReference, type ChannelTagTerminal, type RuleIdentity } from "./channel-tag-terminal.js";

type Fact = boolean | null;
type BaseSupport = {
  userAuthenticated: Fact; hidingOff: Fact; ordinaryChannel: Fact; ownerKeys: Fact; ruleSemantics: Fact;
  atomicDecisionAudit: Fact; recovery: Fact; boundReply: Fact; prohibited: "none" | "form" | "replacement" | null;
};
export type DecisionCut = { snapshot: RegistrationSnapshot; writer: Standing; channel: string; tag: string; registrationCeiling: string;
  key: string; attempt: string };
/** `no-channel` is a valid channel name that has no channel; its policy object is still taggable (SPEC 15.2). */
type Visibility = "visible" | "no-channel" | "absent" | "unknown";
type Projection = { visibility: "visible" | "no-channel"; ceiling: string } | { visibility: "absent" } | { visibility: "unknown" };

/** STAND-IN producers attest facts at the supplied ordered head, under the bound initiating writer. */
export interface ChannelTagDecisionEvidence {
  formTags(cut: DecisionCut): { persona: Fact; global: Fact; generation: string | null };
  projectTarget(cut: DecisionCut): Projection;
  effectiveTags(cut: DecisionCut, ceiling: string): Fact;
  assignmentInventory(cut: DecisionCut): Fact;
  historicalOwner(row: AssignmentRecord, cut: DecisionCut): Fact;
  retirement(writer: string, cut: DecisionCut): Fact;
  ruleInventory(cut: DecisionCut): Fact;
  delegationFacts(rule: TagRule, cut: DecisionCut): { recordedSideAuthority: Fact; entireReachAuthority: Fact; eligibleFutureReachAuthority: Fact };
  readRule(rule: RuleIdentity, cut: DecisionCut, decisionCeiling: string): Fact;
  baseSupport(cut: DecisionCut): BaseSupport;
  decisionVisibility(cut: DecisionCut, ceiling: string): Visibility;
  reportScope(cut: DecisionCut, decisionCeiling: string): { registration: Fact; decision: Fact; current: Fact };
  firstFormGeneration(cut: DecisionCut, preliminaryPosition: number): string | null;
  effectDomain?(cut: DecisionCut): TagEffectDomain | null;
  tagGuarantee?(cut: DecisionCut): TagGuaranteeProof | null;
  gate6?: TagGate6Authority;
}

type Assurance = Extract<ReturnType<typeof checkTagGuarantees>, { kind: "assured" }>;
export type TagPreparation = { kind: "ready"; at: number; predecessor: number; revision: string;
  key: string; attempt: string; ceiling: string; analysis: TagEffectAnalysis; assurance: Assurance; application: { kind: "silent" } };
type GateResult = ChannelTagTerminal | "unresolved" | {
  kind: "prepared"; ready: TagPreparation; generations: TagPrerequisiteGenerations; ownerAfter: ReadonlySet<string>;
  policyReadGeneration: string; formGeneration?: string;
};

function assignmentEdit(cut: DecisionCut, evidence: ChannelTagDecisionEvidence, rows: ChannelTagPolicy["assignments"], owner: PersonId) {
  if (!rows) return "unknown";
  let sameOwner: TagActor | undefined;
  for (const row of rows) {
    if (row.object.kind !== "channel" || row.object.id !== cut.channel || row.tag !== cut.tag) continue;
    const recorded = JSON.parse(row.record) as { writerOwner?: PersonId; addedBy: unknown };
    const actor = recordedTagActor(recorded.addedBy);
    if (!actor || (recorded.writerOwner === undefined && evidence.historicalOwner(row, cut) !== true)) return "unknown";
    if (isDeepStrictEqual(row.owner, owner)) sameOwner = actor;
  }
  if (!sameOwner) return "new";
  if (sameOwner.kind === "person") return "unchanged";
  const retired = evidence.retirement(sameOwner.id, cut);
  return retired === true ? "replace" : retired === false ? "unchanged" : "unknown";
}

function ruleConsultation(policy: ChannelTagPolicy, cut: DecisionCut, evidence: ChannelTagDecisionEvidence, owner: PersonId, ceiling: string,
  actualEdit: boolean,
) {
  let inventory = policy.rules !== null && evidence.ruleInventory(cut) === true;
  let complete = inventory;
  let blocker: RuleIdentity | undefined;
  let hidden = false, undecided = false;
  let consultingRead = false;
  const parsed: TagRule[] = [];
  for (const row of policy.rules ?? []) {
    const rule = readTagRule(row.id, row.record);
    if (!rule) { inventory = false; complete = false; continue; }
    parsed.push(rule);
    if (!consultsChannelTag(rule, cut.channel, cut.tag, owner)) continue;
    if (rule.action === "read") consultingRead = true;
    if (!actualEdit) continue;
    const facts = evidence.delegationFacts(rule, cut);
    const proofs = [facts.recordedSideAuthority, facts.entireReachAuthority, facts.eligibleFutureReachAuthority];
    if (proofs.every((proof) => proof === true)) continue;
    complete = false;
    if (proofs.includes(null)) undecided = true;
    if (!proofs.includes(false)) continue;
    const readable = evidence.readRule(rule, cut, ceiling);
    if (readable === false) hidden = true;
    else if (readable !== true) undecided = true;
    else if (!blocker || rule.id < blocker.id) blocker = { id: rule.id, incarnation: rule.incarnation };
  }
  return { blocker, unseenBlocker: inventory && !blocker && hidden && !undecided, complete, consultingRead, parsed };
}

export function isFrozenRulePresent(policy: ChannelTagPolicy, identity: RuleIdentity): boolean {
  const row = policy.rules?.find((item) => item.id === identity.id);
  return !!row && readTagRule(row.id, row.record)?.incarnation === identity.incarnation;
}

function countOwnerAssignments(policy: ChannelTagPolicy, cut: DecisionCut, evidence: ChannelTagDecisionEvidence, owner: PersonId) {
  if (!policy.assignments) return undefined;
  let count = 0;
  let unknown = evidence.assignmentInventory(cut) !== true;
  for (const row of policy.assignments) {
    if (row.object.kind !== "channel" || row.object.id !== cut.channel) continue;
    if (rowObject(row.record)?.writerOwner === undefined && evidence.historicalOwner(row, cut) !== true) unknown = true;
    else if (isDeepStrictEqual(row.owner, owner)) count++;
  }
  return !unknown || count >= 64 ? count : undefined;
}

function supported(base: BaseSupport): boolean {
  return base.userAuthenticated === true && base.hidingOff === true && base.ordinaryChannel === true && base.ownerKeys === true
    && base.ruleSemantics === true && base.atomicDecisionAudit === true && base.recovery === true && base.boundReply === true
    && (base.prohibited === "none" || base.prohibited === "replacement");
}

export function selectTagGates(policy: ChannelTagPolicy, cut: DecisionCut, evidence: ChannelTagDecisionEvidence,
  expected: string, preliminary: { revision: string | null; position: number },
  phase: "prepare" | "revised" = "prepare",
): GateResult {
  const { snapshot, writer } = cut;
  const at = snapshot.head.now!;
  const position = { at, predecessor: snapshot.revision, revision: policy.revision };
  let formGeneration: string | undefined;
  if (writer.kind === "agent") {
    const form = evidence.formTags(cut);
    const pre = { ...position, kind: "stop", phase: "before-target" } as const;
    const firstUse = preliminary.revision !== null && preliminary.revision === policy.revision
      ? evidence.firstFormGeneration(cut, preliminary.position) : null;
    if (firstUse !== null) {
      if (!boundedTagReference(firstUse)) return { ...pre, reason: "K" };
      if (boundedTagReference(form.generation) && form.generation !== firstUse) return { ...pre, reason: "A" };
      if (!boundedTagReference(form.generation)) return { ...pre, reason: "K" };
    }
    if (form.persona === false || form.global === false) return { ...pre, reason: "P" };
    if (form.persona !== true || form.global !== true || !boundedTagReference(form.generation)) return { ...pre, reason: "K" };
    formGeneration = form.generation;
  }
  const projection = evidence.projectTarget(cut);
  if (projection.visibility === "absent") return { ...position, kind: "stop", reason: "F", phase: "failed-target" };
  if (projection.visibility === "unknown" || !boundedTagReference(projection.ceiling)) return "unresolved";
  const projected = { ...position, phase: "projected", ceiling: projection.ceiling } as const;
  const stop = (reason: "P" | "K" | "S" | "Q" | "R") => ({ ...projected, kind: "stop", reason }) as const;
  const effective = evidence.effectiveTags(cut, projection.ceiling);
  if (effective !== true) return stop(effective === false ? "P" : "K");
  const owner = writer.kind === "person" ? writer.id : writer.member;
  const edit = assignmentEdit(cut, evidence, policy.assignments, owner);
  if (edit === "unknown") return stop("K");
  const rules = edit === "unchanged" ? undefined : ruleConsultation(policy, cut, evidence, owner, projection.ceiling, true);
  if (rules?.blocker) return { ...projected, kind: "stop", reason: "B", blocker: rules.blocker };
  if (rules?.unseenBlocker) return stop("R");
  if (rules && !rules.complete) return stop("K");
  if (policy.revision === null) return stop("K");
  if (expected !== policy.revision) return stop("S");
  if (phase === "revised") return "unresolved";
  if (edit === "new") {
    const count = countOwnerAssignments(policy, cut, evidence, owner);
    if (count === undefined) return stop("K");
    if (count >= 64) return stop("Q");
  }
  const consultation = rules ?? ruleConsultation(policy, cut, evidence, owner, projection.ceiling, false);
  if (!consultation.complete || !consultation.consultingRead || !supported(evidence.baseSupport(cut))) return stop("K");
  if (edit === "unchanged") return { ...projected, kind: "unchanged" };
  const generations = evidence.gate6?.generations(cut);
  if (generations && ![generations.authority, generations.sources, generations.effect].every(boundedTagReference)) return stop("K");
  if (!evidence.effectDomain) throw new Error("ChannelTagGate4Unavailable: no whole-policy producer is configured");
  let ownerAfter: ReadonlySet<string> | undefined;
  const domain = evidence.effectDomain(cut);
  const analysis = analyzeChannelTagEffects(policy, cut, evidence, domain, consultation.parsed, owner,
    (facts) => { ownerAfter = facts; });
  if (typeof analysis === "string") return stop("K");
  if (!evidence.tagGuarantee) throw new Error("ChannelTagGate4Unavailable: no guarantee producer is configured", { cause: analysis });
  if (!ownerAfter) throw new Error("ChannelTagOwnerAttributionUnproved: successful analysis lacks owner evidence");
  const assurance = checkTagGuarantees(analysis, policy.schedules, cut, evidence.tagGuarantee(cut), ownerAfter);
  if (assurance.kind === "stop") {
    return assurance.reason === "W" ? { ...projected, ...assurance } : { ...projected, kind: "stop", reason: assurance.reason };
  }
  const ready: TagPreparation = { ...position, revision: policy.revision, kind: "ready", key: cut.key, attempt: cut.attempt,
    ceiling: projection.ceiling, analysis, assurance, application: { kind: "silent" } };
  if (generations) return { kind: "prepared", ready, generations: { ...generations }, ownerAfter,
    policyReadGeneration: domain!.world!.policyReadPath.generation, formGeneration };
  throw new Error("ChannelTagGate6Unavailable: controlled closes and final revalidation are required", { cause: ready });
}
