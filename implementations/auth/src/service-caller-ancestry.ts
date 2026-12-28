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

function currentParent(readActor: ReadActor, principal: ServicePrincipal, seen: Set<string>): ServicePrincipal | undefined {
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
  const parentRow = readActor(parent.owner, parent.actor);
  if (!parentRow?.lifecycleUid) return fail();
  return { owner: parent.owner, actor: parent.actor, lifecycleUid: parentRow.lifecycleUid };
}

async function activeGrants(args: CallerAncestry, principal: ServicePrincipal): Promise<ServiceCallerGrant[]> {
  const policy = await args.readPolicy(principal);
  if (!policy || canonicalJson(policy.grantee) !== canonicalJson(principal)) return fail();
  const { endpoint, instanceId, approvalDigest } = args.service;
  return policy.grants.filter(g => g.status.state === "active" && g.endpoint === endpoint
    && g.instanceId === instanceId && g.serviceApprovalDigest === approvalDigest
    && g.source.kind === "service-owner" && g.source.approvalDigest === approvalDigest);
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

export function callerParentRefs(args: ExactAncestry): Promise<ServiceParentRef[]> {
  return exactRefs(args, args.readActor ?? ((owner, actor) => findActorUnified(args.ledgerDir, owner, actor)));
}

async function exactRefs(args: ExactAncestry, readActor: ReadActor): Promise<ServiceParentRef[]> {
  const seen = new Set<string>();
  const walk = async (principal: ServicePrincipal): Promise<ServiceParentRef[]> => {
    const p = currentParent(readActor, principal, seen);
    if (!p) return [];
    const covering = await activeGrants(args, p);
    const expected = args.expectedRefs.find(ref => ref.principal.lifecycleUid === p.lifecycleUid);
    if (!expected || canonicalJson(expected.principal) !== canonicalJson(p)) return fail();
    const wantedIds = new Set(expected.grants.map(ref => ref.grantId));
    const usable = covering.filter(g => wantedIds.has(g.grantId));
    if (usable.length !== expected.grants.length) return fail();
    const ancestors = await walk(p);
    if (usable.some(g => canonicalJson(g.parentRefs) !== canonicalJson(ancestors))) return fail();
    if (!covers(args, p, usable)) return fail();
    return withParent(ancestors, p, usable);
  };
  return walk(args.grantee);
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
  const parentGrants = await activeGrants(planning, parent);
  for (let principal: ServicePrincipal | undefined = parent; principal; principal = currentParent(readActor, principal, seen)) {
    const grants = await activeGrants(planning, principal);
    for (const grant of grants) {
      const refs = await exactRefs({ ...planning, grantee: principal, capabilities: grant.capabilities, expectedRefs: grant.parentRefs }, readActor);
      if (canonicalJson(refs) !== canonicalJson(grant.parentRefs)) return fail();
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
