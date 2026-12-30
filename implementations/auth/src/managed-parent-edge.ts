import {
  EpEnvelopeError, assertDerivedOwnerToken, assertGeneration, assertLifecycleToken, assertValidOwnerToken,
  canonicalJson, isContractDigest, issuedPermitsSubject, parseActorLedgerSource, principalKey,
  type IssuedCaller, type IssuedSourceRef, type IssuedStore,
} from "@cotal-ai/core";
import type { ActorRow, assertWithinRunDelegation } from "./ledger.js";
import { randomBytes } from "node:crypto";
import { captureGrantOccurrence } from "./managed-parent-admission.js";
import { isLinkOperationId } from "@cotal-ai/core";

type Identity = { owner: string; actor: string; lifecycleUid: string };
type Ceiling = Pick<ActorRow, "scope" | "allowSubscribe" | "allowPublish" | "role">;
type ChildGrant = Ceiling & Pick<ActorRow, "owner" | "actor" | "parent" | "lifecycleUid">;
type Reader = (owner: string, actor: string) => (ActorRow & { kind: "interactive" | "managed-agent" }) | undefined;
type Occurrence = { kind: "issued-spawn"; subject: string } | { kind: "run-admission"; runId: string; admissionDigest: string };
export type ParentAdmission = { caller: IssuedCaller; occurrence: Occurrence };
export interface ManagedParentEdge {
  v: 1;
  space: string;
  child: Identity;
  grantOccurrence: string;
  parent: Identity & { generation: string; grantOccurrence: string };
  occurrence: Occurrence;
  ceiling: Ceiling;
}

function deny(reason: string): never {
  throw new EpEnvelopeError("permission-denied", `Managed parent delegation ${reason}.`);
}

/** The rights of a grant that an edge keeps as its ceiling. */
export function ceilingOf(row: Ceiling): Ceiling {
  return { scope: [...row.scope], allowSubscribe: [...row.allowSubscribe], allowPublish: [...row.allowPublish],
    ...(row.role !== undefined ? { role: row.role } : {}) };
}

/** The trusted interactive ledger is the only independent delegation root. */
export function isIndependentDelegationRoot(row: Pick<ActorRow, "parent"> & { kind: string }): boolean {
  return row.kind === "interactive" && row.parent === undefined;
}

export async function verifyIssuedSpawnDelegation(issued: IssuedStore, live: (source: IssuedSourceRef) => Promise<boolean>,
  space: string, caller: IssuedCaller, subject: string): Promise<ParentAdmission> {
  const { evidence } = await issued.resolve({ space, ...caller }, live);
  if (!evidence.sources.some(source => {
    const ref = parseActorLedgerSource(source);
    return source.space === space && ref?.owner === caller.owner && ref.actor === caller.actor && ref.lifecycleUid === caller.uid;
  })) deny("has no issued source for the initiating parent grant");
  if (!issuedPermitsSubject(evidence.permissions.publish, subject)) deny("was not permitted to publish the observed spawn");
  return { caller, occurrence: { kind: "issued-spawn", subject } };
}

export function assertParentAdmissionCeiling(parent: { owner: string; actor: string },
  ceiling: Parameters<typeof assertWithinRunDelegation>[2], child: ChildGrant, enabled: boolean,
  assertBound: typeof assertWithinRunDelegation): void {
  assertBound("parent admission", parent, ceiling, child, enabled);
}

/** Use the existing transaction's read: no alias-only edge, and no new proof from an old row. `startOf` names the start a link
 *  rests on. Only display labels pass one of their own. */
export function assertManagedParentContinuity(read: Reader, space: string, edge: ManagedParentEdge, enabled: boolean,
  assertBound: typeof assertWithinRunDelegation, dir: string, allowUnattested = false,
  startOf: (row: ActorRow) => ManagedParentEdge | undefined = row => row.originalDelegation): boolean {
  const seen = new Set([edge.child.lifecycleUid]);
  let link = edge;
  for (;;) {
    const { parent } = link;
    if (link.space !== space || seen.has(parent.lifecycleUid)) deny("crosses spaces or contains a cycle");
    seen.add(parent.lifecycleUid);
    const row = read(parent.owner, parent.actor);
    const occurrence = captureGrantOccurrence(dir, { owner: parent.owner, actor: parent.actor, uid: parent.lifecycleUid });
    if (!row || row.lifecycleUid !== parent.lifecycleUid || occurrence?.grantOccurrence !== parent.grantOccurrence) {
      if (allowUnattested) return false;
      return deny("no longer names the original parent grant");
    }
    const child = read(link.child.owner, link.child.actor);
    const grant = child?.restrictionRevision !== undefined && child.lifecycleUid === link.child.lifecycleUid &&
      child.originalDelegation?.grantOccurrence === link.grantOccurrence ? ceilingOf(child) : link.ceiling;
    assertBound(link.grantOccurrence, parent, row, { ...link.child, ...grant }, enabled);
    if (isIndependentDelegationRoot(row)) return true;
    const start = startOf(row);
    if (!start) {
      if (allowUnattested) return false;
      return deny("has an unattested ancestor");
    }
    link = start;
  }
}

export function captureManagedParent(read: Reader, space: string, child: ChildGrant,
  admission: ParentAdmission & { grantOccurrence: string }, enabled: boolean, assertBound: typeof assertWithinRunDelegation,
  dir: string): ManagedParentEdge | undefined {
  const { caller, occurrence, grantOccurrence } = admission;
  if (!child.lifecycleUid || child.parent !== principalKey(caller.owner, caller.actor).key) return deny("does not match the child grant");
  const edge: ManagedParentEdge = { v: 1, space, child: { owner: child.owner, actor: child.actor, lifecycleUid: child.lifecycleUid },
    grantOccurrence: randomBytes(16).toString("hex"), parent: { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid, generation: caller.generation, grantOccurrence },
    occurrence, ceiling: ceilingOf(child) };
  return assertManagedParentContinuity(read, space, edge, enabled, assertBound, dir, true) ? edge : undefined;
}

export function assertManagedParentEdge(value: unknown, child: ChildGrant): asserts value is ManagedParentEdge {
  const row = value as ManagedParentEdge;
  const keys = (value: object, names: string) => !!value && Object.keys(value).sort().join(",") === names;
  if (!keys(row, "ceiling,child,grantOccurrence,occurrence,parent,space,v") || row.v !== 1 || typeof row.space !== "string" || !row.space ||
      !keys(row.child, "actor,lifecycleUid,owner") || !keys(row.parent, "actor,generation,grantOccurrence,lifecycleUid,owner") ||
      row.child.owner !== child.owner || row.child.actor !== child.actor || row.child.lifecycleUid !== child.lifecycleUid ||
      !isLinkOperationId(row.grantOccurrence) || !isLinkOperationId(row.parent.grantOccurrence) || principalKey(row.parent.owner, row.parent.actor).key !== child.parent ||
      canonicalJson(row.ceiling) !== canonicalJson(ceilingOf(child))) deny("record is malformed or names a different grant");
  assertDerivedOwnerToken(row.parent.owner);
  assertValidOwnerToken(row.parent.actor);
  if (typeof row.parent.lifecycleUid !== "string" || typeof row.child.lifecycleUid !== "string" || typeof row.parent.generation !== "string") deny("record has invalid parent coordinates");
  assertLifecycleToken(row.parent.lifecycleUid);
  assertLifecycleToken(row.child.lifecycleUid);
  assertGeneration(row.parent.generation);
  const occurrence = row.occurrence;
  if (occurrence?.kind === "issued-spawn" && keys(occurrence, "kind,subject") && typeof occurrence.subject === "string" && occurrence.subject) return;
  if (occurrence?.kind === "run-admission" && keys(occurrence, "admissionDigest,kind,runId") &&
      typeof occurrence.runId === "string" && occurrence.runId && isContractDigest(occurrence.admissionDigest)) return;
  deny("record has no valid admission occurrence");
}
