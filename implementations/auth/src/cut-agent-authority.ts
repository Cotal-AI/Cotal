import { createHash } from "node:crypto";
import { canonicalJson, endpointToken, isDerivedOwner, type EpErrorDetail } from "@cotal-ai/core";
import { evaluateAccess, type AccessAction, type AccessAgent, type AccessInput, type AccessPrincipal, type AccessRule } from "./access-evaluator.js";
import { deadChannel, parseRule } from "./access-records.js";
import { nextPolicyRevision, ownerKey, receiptKey, type PolicyHeadState } from "./channel-tag-policy-head.js";
import type { RegistrationHead } from "./channel-tag-store.js";
import { CUT_DETAIL_KINDS, CUT_REFUSALS, type CutAction, type CutAgentRequest, type CutRefusalReply } from "./cut-agent-contract.js";
import { checkCutAgentRequest } from "./cut-agent-request.js";

// This pure admission slice stops before checking what the cut changes or committing it. An admitted
// value is material for those later steps, not a completed cut.

export type CutEntity = { readonly kind: "person" | "agent"; readonly id: string };
/** The broker-resolved acting entity and the current-link result for an agent. */
export type CutCaller = { readonly entity: CutEntity; readonly currentLink: boolean };
type CutReceipt = PolicyHeadState["receipts"][string];

export type CutAgentAuthorityInput = {
  readonly raw: unknown;
  readonly head: RegistrationHead;
  readonly assignments: AccessInput["assignments"];
  readonly agents: AccessInput["agents"];
  readonly grants: AccessInput["grants"];
  readonly instances?: AccessInput["instances"];
  readonly pluginChannelsEnabled: boolean;
  readonly boundEndpoints: readonly (readonly [name: string, owner: string])[];
  readonly caller: CutCaller | undefined;
  readonly ruleId: unknown;
  readonly now: unknown;
};

export type CutAgentAuthorityResult =
  | { readonly status: "refused"; readonly reply: CutRefusalReply }
  | { readonly status: "replay"; readonly receipt: CutReceipt }
  | { readonly status: "in-progress"; readonly receiptKey: string }
  | { readonly status: "admitted"; readonly rule: AccessRule; readonly receiptKey: string; readonly inputDigest: string; readonly baseRevision: string; readonly nextRevision: string };

type Snapshot = {
  readonly rules: readonly unknown[];
  readonly people: AccessInput["people"];
  readonly agents: readonly AccessAgent[];
  readonly baseRevision: string;
};

const NO_ROUTE = "the caller has no route that may cut the target";

function refused(row: keyof typeof CUT_REFUSALS, reason: string, conflict = false): CutAgentAuthorityResult {
  const refusal = CUT_REFUSALS[row];
  const details: EpErrorDetail[] = refusal.clauses.map(clause => ({ kind: CUT_DETAIL_KINDS.refused, clause }));
  if (conflict) details.push({ kind: CUT_DETAIL_KINDS.requestConflict });
  return {
    status: "refused",
    reply: { v: 1, ok: false, error: { code: refusal.code, message: `Nothing was stored: ${reason}`, outcome: "not-executed", details } },
  };
}

function personFromKey(key: string): string {
  const value: unknown = JSON.parse(key);
  if (typeof value !== "string" || !isDerivedOwner(value) || ownerKey(value) !== key) throw new Error("a member key is not a person key");
  return value;
}

function revisionOf(head: RegistrationHead): string {
  const withPolicy: unknown = head;
  const policy: unknown = typeof withPolicy === "object" && withPolicy !== null && "policy" in withPolicy ? withPolicy.policy : undefined;
  if (typeof policy !== "object" || policy === null || !("revision" in policy) || typeof policy.revision !== "string") throw new Error("the head has no policy revision");
  nextPolicyRevision(policy.revision);
  return policy.revision;
}

function endpointReadable(endpoint: readonly [string, string]): void {
  const [name, owner] = endpoint;
  endpointToken(name);
  if (!isDerivedOwner(owner)) throw new Error("an endpoint owner is not a person key");
}

function snapshotOf(input: CutAgentAuthorityInput): Snapshot {
  const ownerKeys = input.head.owners ?? {};
  for (const [key, value] of Object.entries(ownerKeys)) if (value !== true) throw new Error("an owner entry is not true"); else personFromKey(key);
  const memberKeys = new Set(Object.keys(input.head.members));
  for (const key of Object.keys(ownerKeys)) if (!memberKeys.has(key)) throw new Error("an owner has no recorded membership");
  const people = Object.entries(input.head.members).map(([key, interval]) => {
    const person = personFromKey(key);
    return { key: person, active: interval !== null, spaceOwner: Object.hasOwn(ownerKeys, ownerKey(person)) };
  });
  for (const endpoint of input.boundEndpoints) endpointReadable(endpoint);
  if (new Set(input.boundEndpoints.map(endpoint => canonicalJson(endpoint))).size !== input.boundEndpoints.length) throw new Error("a bound endpoint ID is repeated");
  const cut = input.head.cut;
  if (cut === undefined) throw new Error("the head has no readable cut state");
  if (new Set(input.agents.map(agent => canonicalJson(agent))).size !== input.agents.length) throw new Error("an agent identity is stored twice");
  const rules = Object.values(cut.rules).map(entry => entry.rule);
  evaluateAccess({
    rules, assignments: input.assignments, people, agents: input.agents, grants: input.grants, queries: [],
    pluginChannelsEnabled: input.pluginChannelsEnabled, instances: input.instances ?? [],
  });
  return { rules, people, agents: input.agents, baseRevision: revisionOf(input.head) };
}

function principalOf(entity: CutEntity): AccessPrincipal {
  return entity.kind === "person" ? { kind: "person", id: entity.id } : { kind: "agent", agentUid: entity.id };
}

const sameEntity = (entity: CutEntity, entry: { readonly kind: "person" | "agent"; readonly id: string }): boolean =>
  entity.kind === entry.kind && entity.id === entry.id;

function liveCaller(snapshot: Snapshot, caller: CutCaller | undefined): { readonly entity: CutEntity; readonly owner: string } | CutAgentAuthorityResult {
  if (caller === undefined) return refused("noActingEntity", "the authenticated credential has no acting entity");
  const { entity } = caller;
  if (entity.kind === "person") {
    const person = snapshot.people.find(candidate => candidate.key === entity.id);
    return person?.active === true ? { entity, owner: entity.id } : refused("retiredCaller", "the caller has no active membership");
  }
  const agent = snapshot.agents.find(candidate => candidate.agentUid === entity.id);
  return agent?.active === true && caller.currentLink ? { entity, owner: agent.owner }
    : refused("retiredCaller", "the caller has no live identity at its current link");
}

function mayAccessTarget(input: CutAgentAuthorityInput, snapshot: Snapshot, person: string, target: string): boolean {
  const decision = evaluateAccess({
    rules: snapshot.rules, assignments: input.assignments, people: snapshot.people, agents: snapshot.agents, grants: input.grants,
    queries: [{ subject: { kind: "person", id: person }, action: "access", object: { kind: "agent", id: target } }],
    pluginChannelsEnabled: input.pluginChannelsEnabled, instances: input.instances ?? [],
  })[0];
  return decision?.allowed === true;
}

function hasRoute(input: CutAgentAuthorityInput, snapshot: Snapshot, caller: { readonly entity: CutEntity; readonly owner: string }, targetId: string): boolean {
  const target = snapshot.agents.find(candidate => candidate.agentUid === targetId);
  const own = caller.entity.kind === "agent" ? snapshot.agents.find(candidate => candidate.agentUid === caller.entity.id) : undefined;
  if (caller.entity.kind === "agent" && caller.entity.id === targetId) return false;
  if (own?.startChain?.some(entry => sameEntity({ kind: "agent", id: targetId }, entry))) return false;
  const person = caller.entity.kind === "person" ? snapshot.people.find(candidate => candidate.key === caller.entity.id) : undefined;
  if (person?.spaceOwner === true) return true;
  if (target?.startChain?.some(entry => sameEntity(caller.entity, entry))) return true;
  if (caller.entity.kind !== "person" || target?.owner !== caller.entity.id) return false;
  return mayAccessTarget(input, snapshot, caller.entity.id, targetId);
}

function digestOf(raw: unknown): string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("the checked request is not an object");
  const body = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "requestId"));
  return createHash("sha256").update(canonicalJson(body)).digest("hex");
}

function receiptResult(head: RegistrationHead, caller: CutEntity, request: CutAgentRequest, digest: string): CutAgentAuthorityResult | undefined {
  const key = receiptKey(caller, request.requestId);
  const receipt = head.cut?.receipts[key];
  if (receipt !== undefined) {
    if (receipt.inputDigest === digest) return { status: "replay", receipt };
    return refused("requestConflict", "the same caller and requestId name another input", true);
  }
  const open = Object.values(head.cut?.intents ?? {}).some(intent => intent.receiptKey === key);
  return open ? { status: "in-progress", receiptKey: key } : undefined;
}

function exactReferenceRefusal(input: CutAgentAuthorityInput, snapshot: Snapshot, request: CutAgentRequest): CutAgentAuthorityResult | undefined {
  const which = request.which;
  if (!("id" in which) || which.kind === "channel") return undefined;
  if (which.kind === "person") return snapshot.people.some(person => person.key === which.id) ? undefined : refused("notFound", "the exact person reference was never recorded");
  if (which.kind === "agent") {
    const agent = snapshot.agents.find(candidate => candidate.agentUid === which.id);
    if (agent === undefined) return refused("notFound", "the exact agent reference was never recorded");
    return agent.active ? undefined : refused("revoked", "the exact agent reference is revoked");
  }
  for (const endpoint of input.boundEndpoints) endpointReadable(endpoint);
  const bound = input.boundEndpoints.some(endpoint => endpoint[0] === which.id[0] && endpoint[1] === which.id[1]);
  return bound ? undefined : refused("notFound", "the exact endpoint reference is not bound");
}

const acceptedAction = (action: CutAction): action is AccessAction => action !== "manage" && action !== "see";

function ruleOf(request: CutAgentRequest, caller: { readonly entity: CutEntity; readonly owner: string }, id: unknown, now: unknown, spaceOwner: boolean): AccessRule | undefined {
  if (!acceptedAction(request.action)) return undefined;
  if (typeof id !== "string" || typeof now !== "number") return undefined;
  const author = principalOf(caller.entity);
  const rule: AccessRule = {
    v: 1, id, who: { kind: "agent", id: request.agent }, action: request.action, which: request.which,
    ...(request.same === undefined ? {} : { same: request.same }), effect: "may-not", author, authorOwner: caller.owner,
    reach: spaceOwner ? "space" : "owner", spaceOwnerTags: spaceOwner, createdAt: now,
  };
  try { return parseRule(rule); }
  catch { return undefined; }
}

/** Decides admission through the reference checks. It does not check narrowing or commit the cut. */
export function authorizeCutAgent(input: CutAgentAuthorityInput): CutAgentAuthorityResult {
  const checked = checkCutAgentRequest(input.raw, input.head);
  if (!checked.ok) return { status: "refused", reply: checked.reply };
  const channel = checked.request.which.kind === "channel" && ("id" in checked.request.which || "pattern" in checked.request.which)
    ? deadChannel({ pluginChannelsEnabled: input.pluginChannelsEnabled }, ["id" in checked.request.which ? checked.request.which.id : checked.request.which.pattern]) : undefined;
  if (channel !== undefined) return refused("malformedBody", channel);
  if (typeof input.pluginChannelsEnabled !== "boolean") return refused("snapshotUnavailable", "the policy snapshot cannot be read completely");
  let snapshot: Snapshot;
  try { snapshot = snapshotOf(input); }
  catch { return refused("snapshotUnavailable", "the policy snapshot cannot be read completely"); }
  const caller = liveCaller(snapshot, input.caller);
  if ("status" in caller) return caller;
  const routed = hasRoute(input, snapshot, caller, checked.request.agent);
  if (!routed) return refused("noRoute", NO_ROUTE);
  const digest = digestOf(input.raw), receipt = receiptResult(input.head, caller.entity, checked.request, digest);
  if (receipt !== undefined) return receipt;
  const target = snapshot.agents.find(candidate => candidate.agentUid === checked.request.agent);
  if (target === undefined) return refused("notFound", "the target agent was never recorded");
  if (!target.active) return refused("revoked", "the target agent is revoked");
  const reference = exactReferenceRefusal(input, snapshot, checked.request);
  if (reference !== undefined) return reference;
  const person = caller.entity.kind === "person" ? snapshot.people.find(candidate => candidate.key === caller.entity.id) : undefined;
  const key = receiptKey(caller.entity, checked.request.requestId);
  const rule = ruleOf(checked.request, caller, input.ruleId, input.now, person?.spaceOwner === true);
  if (rule === undefined) return refused("malformedBody", "the chosen rule id or time cannot build a readable rule");
  return { status: "admitted", rule, receiptKey: key,
    inputDigest: digest, baseRevision: snapshot.baseRevision, nextRevision: nextPolicyRevision(snapshot.baseRevision) };
}
