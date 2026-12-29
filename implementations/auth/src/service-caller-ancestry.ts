/** Exact current ledger ancestry for endpoint caller policy. Every managed link needs concrete
 * active grant ids, never an alias-only parent, admin exemption or a child's asserted lineage. */
import { EpEnvelopeError, canonicalJson, endpointCapabilitiesWithin, parsePrincipalKey, type EpCapability, type ServicePrincipal } from "@cotal-ai/core";
import { findActorUnified } from "./ledger.js";
import type { NativeServiceCallerPolicy } from "./service-caller-policy.js";
import type { ServiceCallerGrant, ServiceParentRef } from "./service-host-contract.js";

interface CallerAncestry {
  space: string; ledgerDir: string; grantee: ServicePrincipal; capabilities: EpCapability[];
  service: { endpoint: string; instanceId: string; approvalDigest: string };
  readPolicy: (principal: ServicePrincipal) => Promise<NativeServiceCallerPolicy | undefined>;
  readActor?: ReadActor;
}

const fail = (): never => { throw new EpEnvelopeError("permission-denied", "endpoint caller ancestry has no current exact-lifecycle covering grants"); };
const caller = (p: ServicePrincipal) => ({ owner: p.owner, actor: p.actor, uid: p.lifecycleUid });

type ReadActor = (owner: string, actor: string) => ReturnType<typeof findActorUnified>;

function parentAlias(readActor: ReadActor, principal: ServicePrincipal, seen: Set<string>): Pick<ServicePrincipal, "owner" | "actor"> | undefined {
  if (seen.size >= 32 || seen.has(principal.lifecycleUid)) return fail();
  seen.add(principal.lifecycleUid);
  const row = readActor(principal.owner, principal.actor);
  if (!row || row.lifecycleUid !== principal.lifecycleUid) return fail();
  if (!row.parent) {
    if (row.kind !== "interactive") return fail();
    return undefined;
  }
  if (row.kind !== "managed-agent") return fail();
  const parent = parsePrincipalKey(row.parent);
  if (!parent || parent.owner !== principal.owner) return fail();
  return { owner: parent.owner, actor: parent.actor };
}

function currentParent(readActor: ReadActor, principal: ServicePrincipal, seen: Set<string>): ServicePrincipal | undefined {
  const parent = parentAlias(readActor, principal, seen);
  if (!parent) return undefined;
  const parentRow = readActor(parent.owner, parent.actor);
  if (!parentRow?.lifecycleUid) return fail();
  return { ...parent, lifecycleUid: parentRow.lifecycleUid };
}

async function activeGrants(args: CallerAncestry, principal: ServicePrincipal): Promise<ServiceCallerGrant[]> {
  const policy = await args.readPolicy(principal);
  if (!policy || canonicalJson(policy.grantee) !== canonicalJson(principal)) return fail();
  return policy.grants.filter(g => g.status.state === "active" && grantMatchesService(g, args.service));
}

function grantMatchesService(g: ServiceCallerGrant, { endpoint, instanceId, approvalDigest }: CallerAncestry["service"]): boolean {
  return g.endpoint === endpoint
    && g.instanceId === instanceId && g.serviceApprovalDigest === approvalDigest
    && g.source.kind === "service-owner" && g.source.approvalDigest === approvalDigest;
}

function covers(args: CallerAncestry, parent: ServicePrincipal, grants: ServiceCallerGrant[]): boolean {
  return grants.length > 0 && endpointCapabilitiesWithin({ space: args.space,
    child: { caller: caller(args.grantee), capabilities: args.capabilities },
    parent: { caller: caller(parent), capabilities: grants.flatMap(g => g.capabilities) } });
}

function withParent(ancestors: ServiceParentRef[], p: ServicePrincipal, grants: ServiceCallerGrant[]): ServiceParentRef[] {
  return [...ancestors, { principal: p, grants: grants.map(g => ({ granteeUid: p.lifecycleUid, grantId: g.grantId })).sort((a, b) => a.grantId < b.grantId ? -1 : 1) }]
    .sort((a, b) => a.principal.lifecycleUid < b.principal.lifecycleUid ? -1 : 1);
}

type ExactAncestry = CallerAncestry & { expectedRefs: ServiceParentRef[] };
type CallerAncestryResult = { kind: "current"; refs: ServiceParentRef[] } | { kind: "stale" };

export async function callerParentRefs(args: ExactAncestry): Promise<ServiceParentRef[]> {
  const result = await currentCallerAncestry(args);
  return result.kind === "current" ? result.refs : fail();
}

/** A missing or retired named dependency can remove this grant. Read errors and invalid proofs still refuse. */
export async function currentCallerAncestry(args: ExactAncestry): Promise<CallerAncestryResult> {
  const readActor = args.readActor ?? ((owner, actor) => findActorUnified(args.ledgerDir, owner, actor));
  const byAlias = new Map(args.expectedRefs.map(ref => [`${ref.principal.owner}.${ref.principal.actor}`, ref]));
  if (byAlias.size !== args.expectedRefs.length || byAlias.has(`${args.grantee.owner}.${args.grantee.actor}`) ||
      args.expectedRefs.some(ref => ref.principal.owner !== args.grantee.owner || ref.principal.lifecycleUid === args.grantee.lifecycleUid)) return fail();
  const seen = new Set<string>();
  const walk = async (principal: ServicePrincipal): Promise<CallerAncestryResult> => {
    const alias = parentAlias(readActor, principal, seen);
    if (!alias) return { kind: "current", refs: [] };
    const expected = byAlias.get(`${alias.owner}.${alias.actor}`);
    if (!expected) return fail();
    const p = expected.principal;
    if (seen.has(p.lifecycleUid)) return fail();
    const row = readActor(p.owner, p.actor);
    if (!row || (row.lifecycleUid && row.lifecycleUid !== p.lifecycleUid)) return { kind: "stale" };
    if (!row.lifecycleUid) return fail();
    const policy = await args.readPolicy(p);
    if (policy && canonicalJson(policy.grantee) !== canonicalJson(p)) return fail();
    const wantedIds = new Set(expected.grants.map(ref => ref.grantId));
    const active = policy?.grants.filter(g => g.status.state === "active" && wantedIds.has(g.grantId)) ?? [];
    // Validate the named grants against the recorded upstream chain even if a later read finds it stale.
    const ancestors = args.expectedRefs.filter(ref => ref !== expected && !seen.has(ref.principal.lifecycleUid));
    if (active.some(g => !grantMatchesService(g, args.service) || canonicalJson(g.parentRefs) !== canonicalJson(ancestors))) return fail();
    const upstream = await walk(p);
    if (upstream.kind === "stale") return upstream;
    if (active.length !== wantedIds.size) return { kind: "stale" };
    if (!covers(args, p, active)) return fail();
    return { kind: "current", refs: withParent(upstream.refs, p, active) };
  };
  const result = await walk(args.grantee);
  if (result.kind === "current" && canonicalJson(result.refs) !== canonicalJson(args.expectedRefs)) return fail();
  return result;
}

export async function planCallerParentRefs(args: CallerAncestry): Promise<ServiceParentRef[]> {
  // Reuse ledger reads within this plan. The pre-append check reads the selected chain afresh.
  const actors = new Map<string, ReturnType<ReadActor>>();
  const readActor: ReadActor = (owner, actor) => {
    const key = JSON.stringify([owner, actor]);
    if (!actors.has(key)) actors.set(key, findActorUnified(args.ledgerDir, owner, actor));
    return actors.get(key);
  };
  const seen = new Set<string>();
  const parent = currentParent(readActor, args.grantee, seen);
  if (!parent) return [];
  const policies = new Map<string, NativeServiceCallerPolicy | undefined>();
  const readPolicy = async (p: ServicePrincipal) => {
    const key = canonicalJson(p);
    if (!policies.has(key)) policies.set(key, await args.readPolicy(p));
    return policies.get(key);
  };
  const planning = { ...args, readPolicy };
  const parentGrants: ServiceCallerGrant[] = [];
  for (let principal: ServicePrincipal | undefined = parent; principal; principal = currentParent(readActor, principal, seen)) {
    const grants = await activeGrants(planning, principal);
    for (const grant of grants) {
      const ancestry = await currentCallerAncestry({ ...planning, grantee: principal, capabilities: grant.capabilities, expectedRefs: grant.parentRefs, readActor });
      if (ancestry.kind === "current" && principal === parent) parentGrants.push(grant);
    }
  }

  // The exact checker requires every selected parent grant to name the same ancestor grant IDs.
  const byWitness = new Map<string, ServiceCallerGrant[]>();
  for (const grant of parentGrants) {
    const key = canonicalJson(grant.parentRefs);
    const group = byWitness.get(key);
    if (group) group.push(grant);
    else byWitness.set(key, [grant]);
  }
  for (const grants of byWitness.values()) {
    if (covers(args, parent, grants)) return withParent(grants[0]!.parentRefs, parent, grants);
  }
  return fail();
}
