import {
  EpEnvelopeError, assertDerivedOwnerToken, assertIssuedSpace, assertLifecycleToken, assertValidOwnerToken,
  isContractDigest, isLinkOperationId, parseAgentStartChain, parseAgentUid, parsePrincipalKey, type AgentChainEntry,
} from "@cotal-ai/core";

export interface LinkTarget {
  space: string;
  agentUid: string;
  operationId: string;
  owner: string;
  actor: string;
  lifecycleUid: string;
}

export type LinkAuthorization = {
  principalRef: string;
  requestDigest: string;
  proofDigest: string;
} & ({ kind: "owner" } | { kind: "mint" } | {
  kind: "launcher"; permissionId: string; permissionRevision: number; registrationRevision: number;
});

// Owner question 5: pin the original custody and delegation, including an independent root.
export interface LinkCustody {
  incarnation: string;
  custodianId: string;
  managerInstance: string;
  launcherRegistrationId?: string;
  /** `started` names the starter a managed row records. The row holds its attested edge when it has one. */
  originalDelegation: { kind: "independent" } | { kind: "started"; parent: string } | {
    kind: "delegated";
    parents: { owner: string; actor: string; lifecycleUid: string }[];
    scope: string[];
    allowSubscribe: string[];
    allowPublish: string[];
  };
}

export interface ReleasePins {
  rootId: string;
  identityRevision: number;
  headRevision: number;
  gateRevision: number;
  rootRevision: number;
}

export type LinkPlan = LinkTarget & {
  authorization: LinkAuthorization;
  custody: LinkCustody;
  expectedIdentityRevision: number;
  linkSeq: number;
  /** The chain a first link records beside its identity record. Absent records none. */
  startChain?: AgentChainEntry[];
};

export type LinkJournal = LinkPlan & { v: 1 } & (
  { stage: "reserved" } |
  { stage: "bound"; bindingRevision: number } |
  { stage: "release-prepared"; bindingRevision: number; pins: ReleasePins }
);

export function refuseLink(detail: string): never {
  throw new EpEnvelopeError("failed-precondition", `Agent link ${detail}.`);
}

function exact(value: unknown, required: string[], optional: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      !required.every(key => Object.hasOwn(value, key)) ||
      Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    return refuseLink("has an invalid private record");
  }
  return value as Record<string, unknown>;
}

function text(value: unknown): string {
  if (typeof value !== "string" || !value.length) return refuseLink("has an invalid private record field");
  return value;
}

function ref(value: unknown): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(text(value))) return refuseLink("has an invalid opaque reference");
  return value as string;
}

/** The managerInstance prefix the auth service writes when it activates a lifecycle itself. */
const SERVICE_INSTANCE = "auth-service:";

/** A custody's managerInstance: an opaque reference, or the auth service's own instance, written
 *  exactly as the service writes it. The space after the prefix must be a canonical space token. */
function managerInstanceRef(value: unknown): string {
  const instance = text(value);
  if (!instance.startsWith(SERVICE_INSTANCE)) return ref(instance);
  try { assertIssuedSpace(instance.slice(SERVICE_INSTANCE.length)); } catch { return refuseLink("has an invalid opaque reference"); }
  return instance;
}

/** A custody naming the auth service names this space's service and no other. */
export function assertServiceInstanceSpace(managerInstance: string, space: string): void {
  if (managerInstance.startsWith(SERVICE_INSTANCE) && managerInstance !== `${SERVICE_INSTANCE}${space}`) {
    refuseLink("custody names another space's auth service");
  }
}

function revision(value: unknown, minimum = 1): void {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < minimum) refuseLink("has an invalid revision");
}

export function linkTarget(value: LinkTarget, space: string): LinkTarget {
  if (value.space !== space || !isLinkOperationId(value.operationId)) return refuseLink("has a foreign space or invalid operation");
  return {
    space, agentUid: parseAgentUid(value.agentUid), operationId: value.operationId,
    owner: assertDerivedOwnerToken(text(value.owner)), actor: assertValidOwnerToken(text(value.actor)),
    lifecycleUid: assertLifecycleToken(text(value.lifecycleUid)),
  };
}

function authorization(value: unknown): LinkAuthorization {
  const launcher = (value as { kind?: unknown } | null)?.kind === "launcher";
  const fields = ["kind", "principalRef", "requestDigest", "proofDigest"];
  const row = exact(value, launcher ? [...fields, "permissionId", "permissionRevision", "registrationRevision"] : fields);
  if ((!launcher && row.kind !== "owner" && row.kind !== "mint") || !isContractDigest(row.requestDigest) || !isContractDigest(row.proofDigest)) {
    return refuseLink("has invalid authorization pins");
  }
  ref(row.principalRef);
  if (launcher) {
    ref(row.permissionId);
    revision(row.permissionRevision);
    revision(row.registrationRevision);
  }
  return row as unknown as LinkAuthorization;
}

// Owner question 5: pin the original custody and delegation, including an independent root.
export function linkCustody(value: unknown): LinkCustody {
  const row = exact(value, ["incarnation", "custodianId", "managerInstance", "originalDelegation"], ["launcherRegistrationId"]);
  assertLifecycleToken(text(row.incarnation));
  ref(row.custodianId);
  managerInstanceRef(row.managerInstance);
  if (Object.hasOwn(row, "launcherRegistrationId")) ref(row.launcherRegistrationId);
  const origin = (row.originalDelegation as { kind?: unknown } | null)?.kind;
  if (origin === "independent") {
    exact(row.originalDelegation, ["kind"]);
  } else if (origin === "started") {
    if (parsePrincipalKey(text(exact(row.originalDelegation, ["kind", "parent"]).parent)) === null) return refuseLink("has an invalid starter");
  } else {
    const delegation = exact(row.originalDelegation, ["kind", "parents", "scope", "allowSubscribe", "allowPublish"]);
    if (delegation.kind !== "delegated" || !Array.isArray(delegation.parents) || delegation.parents.length === 0) {
      return refuseLink("has no original delegation chain");
    }
    for (const value of delegation.parents) {
      const parent = exact(value, ["owner", "actor", "lifecycleUid"]);
      assertDerivedOwnerToken(text(parent.owner));
      assertValidOwnerToken(text(parent.actor));
      assertLifecycleToken(text(parent.lifecycleUid));
    }
    for (const field of [delegation.scope, delegation.allowSubscribe, delegation.allowPublish]) {
      if (!Array.isArray(field) || field.some(entry => typeof entry !== "string" || !entry.length)) {
        return refuseLink("has an invalid original delegation ceiling");
      }
    }
  }
  return row as unknown as LinkCustody;
}

export function releasePins(value: unknown): ReleasePins {
  const row = exact(value, ["rootId", "identityRevision", "headRevision", "gateRevision", "rootRevision"]);
  assertLifecycleToken(text(row.rootId));
  for (const pin of [row.identityRevision, row.headRevision, row.gateRevision, row.rootRevision]) revision(pin);
  return row as unknown as ReleasePins;
}

export function linkPlan(value: LinkPlan, space: string): LinkPlan {
  const auth = authorization(value.authorization);
  const custody = linkCustody(value.custody);
  assertServiceInstanceSpace(custody.managerInstance, space);
  if (auth.kind === "launcher" && auth.principalRef !== custody.launcherRegistrationId) {
    return refuseLink("has mismatched launcher custody");
  }
  revision(value.expectedIdentityRevision, 0);
  revision(value.linkSeq);
  if ((value.linkSeq === 1) !== (value.expectedIdentityRevision === 0)) {
    return refuseLink("has a link sequence and an expected identity revision that disagree");
  }
  // The authority draws an ID for one lifecycle. It never carries one on to another.
  if (auth.kind === "mint" && value.linkSeq !== 1) return refuseLink("was drawn at a sign-in and cannot be a second link");
  const target = linkTarget(value, space);
  const plan = { ...target, authorization: auth, custody,
    expectedIdentityRevision: value.expectedIdentityRevision, linkSeq: value.linkSeq };
  if (!Object.hasOwn(value, "startChain")) return plan;
  if (value.linkSeq !== 1) return refuseLink("carries a start chain past its first link");
  try {
    return { ...plan, startChain: parseAgentStartChain(value.startChain, target.agentUid) };
  } catch {
    return refuseLink("has an unreadable start chain");
  }
}

// Owner question 2: private rows are closed and versioned from their first write.
export function parseLinkJournal(value: unknown, target: LinkTarget): LinkJournal {
  const stage = (value as { stage?: unknown } | null)?.stage;
  const fields = ["v", "space", "agentUid", "operationId", "owner", "actor", "lifecycleUid",
    "authorization", "custody", "expectedIdentityRevision", "linkSeq", "stage"];
  if (stage === "bound" || stage === "release-prepared") fields.push("bindingRevision");
  if (stage === "release-prepared") fields.push("pins");
  const row = exact(value, fields, ["startChain"]) as unknown as LinkJournal;
  if (row.v !== 1 || row.agentUid !== target.agentUid || row.operationId !== target.operationId ||
      row.owner !== target.owner || row.actor !== target.actor || row.lifecycleUid !== target.lifecycleUid ||
      (stage !== "reserved" && stage !== "bound" && stage !== "release-prepared")) return refuseLink("journal does not match the exact target");
  linkPlan(row, target.space);
  if (row.stage !== "reserved") revision(row.bindingRevision);
  if (row.stage === "release-prepared") releasePins(row.pins);
  return row;
}

/** The winner row `recordAgentLinkWinner` writes: the target, the journal and binding revisions it
 *  committed from, and the release pins. The row is closed: a missing, extra or mistyped field is refused. */
export function parseLinkWinner(value: unknown, expected: { space: string; agentUid: string }) {
  const row = exact(value, ["v", "space", "agentUid", "operationId", "owner", "actor", "lifecycleUid",
    "journalRevision", "bindingRevision", "pins"]);
  const { v, journalRevision, bindingRevision } = row;
  if (v !== 1 || typeof journalRevision !== "number" || typeof bindingRevision !== "number") {
    return refuseLink("has an invalid winner row");
  }
  revision(journalRevision);
  revision(bindingRevision);
  const target = linkTarget({
    space: text(row.space), agentUid: text(row.agentUid), operationId: text(row.operationId),
    owner: text(row.owner), actor: text(row.actor), lifecycleUid: text(row.lifecycleUid),
  }, expected.space);
  if (target.agentUid !== expected.agentUid) return refuseLink("has a winner row for another permanent ID");
  return { v, ...target, journalRevision, bindingRevision, pins: releasePins(row.pins) };
}
