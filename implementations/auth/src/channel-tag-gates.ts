import { isDeepStrictEqual } from "node:util";
import { isChannelTagName, isChannelTagValue } from "./channel-tag-input.js";
import { rowObject, type AssignmentRecord, type ChannelTagPolicy } from "./channel-tag-policy.js";
import { isPersonId, type PersonId, type RegistrationSnapshot, type Standing } from "./channel-tag-store.js";
import { boundedTagReference, isRuleId, type ChannelTagTerminal, type RuleIdentity } from "./channel-tag-terminal.js";

type Fact = boolean | null;
type BaseSupport = {
  userAuthenticated: Fact; hidingOff: Fact; ordinaryChannel: Fact; ownerKeys: Fact; ruleSemantics: Fact;
  atomicDecisionAudit: Fact; recovery: Fact; boundReply: Fact; prohibited: "none" | "form" | "replacement" | null;
};
export type DecisionCut = { snapshot: RegistrationSnapshot; writer: Standing; channel: string; tag: string; registrationCeiling: string;
  key: string; attempt: string };
type Rule = RuleIdentity & {
  action: string; side: "subject" | "object"; reach: "all-eligible" | "future-owner-agents";
  target: string; tags: string[]; except: string[]; trustedOwners: PersonId[]; forbid: boolean;
};
type Visibility = "visible" | "absent" | "unknown";
type Projection = { visibility: "visible"; ceiling: string } | { visibility: Exclude<Visibility, "visible"> };

/** STAND-IN producers attest facts at the supplied ordered head, under the bound initiating writer. */
export interface ChannelTagDecisionEvidence {
  formTags(cut: DecisionCut): { persona: Fact; global: Fact; generation: string | null };
  projectTarget(cut: DecisionCut): Projection;
  effectiveTags(cut: DecisionCut, ceiling: string): Fact;
  assignmentInventory(cut: DecisionCut): Fact;
  historicalOwner(row: AssignmentRecord, cut: DecisionCut): Fact;
  retirement(writer: string, cut: DecisionCut): Fact;
  ruleInventory(cut: DecisionCut): Fact;
  delegationFacts(rule: Rule, cut: DecisionCut): { recordedSideAuthority: Fact; entireReachAuthority: Fact; eligibleFutureReachAuthority: Fact };
  readRule(rule: RuleIdentity, cut: DecisionCut, decisionCeiling: string): Fact;
  baseSupport(cut: DecisionCut): BaseSupport;
  decisionVisibility(cut: DecisionCut, ceiling: string): Visibility;
  reportScope(cut: DecisionCut, decisionCeiling: string): { registration: Fact; decision: Fact; current: Fact };
  firstFormGeneration(cut: DecisionCut, preliminaryPosition: number): string | null;
}

type GateResult = ChannelTagTerminal | "unresolved";
type RecordedWriter = { kind: "agent"; id: string } | { kind: "person"; id: PersonId };

function readRuleRecord(id: string, record: string): Rule | undefined {
  const value = rowObject(record);
  if (!value || value.v !== 1 || Object.keys(value).some((key) => !["v", "incarnation", "action", "side", "reach", "target", "tags", "except", "trustedOwners", "forbid"].includes(key))
    || (value.forbid !== undefined && typeof value.forbid !== "boolean")
    || !isRuleId(id) || !boundedTagReference(value.incarnation) || !boundedTagReference(value.action)
    || (value.side !== "subject" && value.side !== "object") || (value.reach !== "all-eligible" && value.reach !== "future-owner-agents")
    || !isChannelTagName(value.target) || !Array.isArray(value.tags) || !value.tags.every(isChannelTagValue)
    || !Array.isArray(value.except) || !value.except.every(isChannelTagValue)
    || !Array.isArray(value.trustedOwners) || !value.trustedOwners.every(isPersonId)) return undefined;
  const { incarnation, action, side, reach, target, tags, except, trustedOwners } = value;
  return { id, incarnation, action, side, reach, target, tags, except, trustedOwners, forbid: value.forbid === true };
}

function assignmentEdit(cut: DecisionCut, evidence: ChannelTagDecisionEvidence, rows: ChannelTagPolicy["assignments"], owner: PersonId) {
  if (!rows) return "unknown";
  let sameOwner: RecordedWriter | undefined;
  for (const row of rows) {
    if (row.object.kind !== "channel" || row.object.id !== cut.channel || row.tag !== cut.tag) continue;
    const recorded = JSON.parse(row.record) as { writerOwner?: PersonId; addedBy: RecordedWriter };
    if (recorded.writerOwner === undefined && evidence.historicalOwner(row, cut) !== true) return "unknown";
    if (isDeepStrictEqual(row.owner, owner)) sameOwner = recorded.addedBy;
  }
  if (!sameOwner) return "new";
  if (sameOwner.kind === "person") return "unchanged";
  const retired = evidence.retirement(sameOwner.id, cut);
  return retired === true ? "replace" : retired === false ? "unchanged" : "unknown";
}

function ruleConsultation(policy: ChannelTagPolicy, cut: DecisionCut, evidence: ChannelTagDecisionEvidence, owner: PersonId, ceiling: string,
  actualEdit: boolean,
) {
  let complete = policy.rules !== null && evidence.ruleInventory(cut) === true;
  let blocker: RuleIdentity | undefined;
  let consultingRead = false;
  for (const row of policy.rules ?? []) {
    const rule = readRuleRecord(row.id, row.record);
    if (!rule) { complete = false; continue; }
    if (rule.target !== cut.channel || !rule.trustedOwners.some((trusted) => isDeepStrictEqual(trusted, owner))
      || (!rule.tags.includes(cut.tag) && !rule.except.includes(cut.tag))) continue;
    if (rule.action === "read") consultingRead = true;
    if (!actualEdit) continue;
    const facts = evidence.delegationFacts(rule, cut);
    const proofs = [facts.recordedSideAuthority, facts.entireReachAuthority, facts.eligibleFutureReachAuthority];
    if (proofs.every((proof) => proof === true)) continue;
    complete = false;
    if (proofs.includes(false) && evidence.readRule(rule, cut, ceiling) === true && (!blocker || rule.id < blocker.id)) {
      blocker = { id: rule.id, incarnation: rule.incarnation };
    }
  }
  return { blocker, complete, consultingRead };
}

export function isFrozenRulePresent(policy: ChannelTagPolicy, identity: RuleIdentity): boolean {
  const row = policy.rules?.find((item) => item.id === identity.id);
  return !!row && readRuleRecord(row.id, row.record)?.incarnation === identity.incarnation;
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
): GateResult {
  const { snapshot, writer } = cut;
  const at = snapshot.head.now!;
  const position = { at, predecessor: snapshot.revision, revision: policy.revision };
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
  }
  const projection = evidence.projectTarget(cut);
  if (projection.visibility === "absent") return { ...position, kind: "stop", reason: "F", phase: "failed-target" };
  if (projection.visibility !== "visible" || !boundedTagReference(projection.ceiling)) return "unresolved";
  const projected = { ...position, phase: "projected", ceiling: projection.ceiling } as const;
  const stop = (reason: "P" | "K" | "S" | "Q") => ({ ...projected, kind: "stop", reason }) as const;
  const effective = evidence.effectiveTags(cut, projection.ceiling);
  if (effective !== true) return stop(effective === false ? "P" : "K");
  const owner = writer.kind === "person" ? writer.id : writer.member;
  const edit = assignmentEdit(cut, evidence, policy.assignments, owner);
  if (edit === "unknown") return stop("K");
  const rules = edit === "unchanged" ? undefined : ruleConsultation(policy, cut, evidence, owner, projection.ceiling, true);
  if (rules?.blocker) return { ...projected, kind: "stop", reason: "B", blocker: rules.blocker };
  if (rules && !rules.complete) return stop("K");
  if (policy.revision === null) return stop("K");
  if (expected !== policy.revision) return stop("S");
  if (edit === "new") {
    const count = countOwnerAssignments(policy, cut, evidence, owner);
    if (count === undefined) return stop("K");
    if (count >= 64) return stop("Q");
  }
  const consultation = rules ?? ruleConsultation(policy, cut, evidence, owner, projection.ceiling, false);
  if (!consultation.complete || !consultation.consultingRead || !supported(evidence.baseSupport(cut))) return stop("K");
  if (edit === "unchanged") return { ...projected, kind: "unchanged" };
  throw new Error("ChannelTagGate4Unavailable: whole-effect proof is required for an actual edit");
}
