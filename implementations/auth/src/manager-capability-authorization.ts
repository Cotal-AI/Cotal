import {
  EpEnvelopeError, acceptedReadGrant, assertGeneration, isDerivedOwner, isIssuedCaller, issuedPermitsPattern, issuedPermitsSubject, parseActorLedgerSource,
  presenceKeySubject,
  parseEpSubject, parseRemoteManagerCapabilityAuthorizationRequest, parseRemoteManagerCapabilityAuthorizationResult,
  type EpCaller, type IssuedBinding, type IssuedStore, type ManagerGrantQuery, type RemoteManagerCapabilityDecision,
} from "@cotal-ai/core";
import { requireCurrentServeTimeManager } from "./manager-admin-authorization.js";
import { withCurrentGrantRead } from "./ledger.js";
import { readRunCallerRecord } from "./run-caller-record.js";
import { liveCapabilityRestricted, requiredManagerRight } from "./live-native-restriction.js";
import { retainedManagedGrant } from "./current-capability-grant.js";
import type { ManagerAuthorityHolder } from "./platform-control.js";
import type { ObserveManagerGate } from "./managed-agent-enrollment.js";

type ManagerGate = NonNullable<Awaited<ReturnType<ObserveManagerGate>>>;

export type HostedManagerGrantReader = (request: {
  caller: EpCaller;
  query: ManagerGrantQuery;
  signal: AbortSignal;
  deadline: number;
}) => RemoteManagerCapabilityDecision | { decision: "unavailable" } | Promise<RemoteManagerCapabilityDecision | { decision: "unavailable" }>;

export interface HostedManagerCapabilityAuthority {
  /** Resolve the declared grant policy for this registered command. */
  policyFor(command: string): ManagerGrantQuery["policy"] | undefined;
  /** Account- and space-bound fresh decision. */
  read: HostedManagerGrantReader;
}

type Host = {
  space: string;
  dir: string;
  accountPublicKey: string;
  proofSecret: string;
  observeManagerGate: ObserveManagerGate;
  withIssued: <T>(read: (store: IssuedStore) => Promise<T>) => Promise<T>;
  policyFor: (owner: string, instanceId: string, observed: ManagerGate, command: string) => Promise<ManagerGrantQuery["policy"] | undefined>;
  assertServing: () => void;
  read?: HostedManagerGrantReader;
};

const unavailable = () => new EpEnvelopeError("unavailable", "the Manager capability authority could not verify this request", undefined, "not-executed");

export async function verifyManagerCapabilityRequest(host: Omit<Host, "read">, holder: ManagerAuthorityHolder, raw: unknown, signal: AbortSignal) {
  const request = parseRemoteManagerCapabilityAuthorizationRequest(raw);
  if (request.accountPublicKey !== host.accountPublicKey || request.space !== host.space) throw unavailable();
  const subject = parseEpSubject(request.subject);
  if (subject?.plane !== "request" || subject.caller.owner !== holder.owner || !isDerivedOwner(subject.caller.owner))
    return { request, decision: "denied" as const };
  try {
    host.assertServing();
    signal.throwIfAborted();
    const observed = await requireCurrentServeTimeManager({ ...host, managerOwner: holder.owner,
      ...(holder.holder === "platform" ? { managerAssignment: holder.assignment } : { managerScope: holder.scope }),
    }, request, "manager capability authorization");
    const { caller, command } = subject;
    const policy = await host.policyFor(holder.owner, request.instanceId, observed, command);
    if (policy === undefined) throw unavailable();
    if (!isIssuedCaller(caller)) {
      const driver = await withCurrentGrantRead(host.dir, read => read(caller.owner, caller.actor) === undefined
        ? readRunCallerRecord(host.dir, host.space, request.instanceId, subject) : undefined, { signal });
      if (driver) { host.assertServing(); return { request, ...driver }; }
    }
    const issued = isIssuedCaller(caller) ? await host.withIssued(async store => {
      const { evidence } = await store.observe({ owner: caller.owner, actor: caller.actor, uid: caller.uid, generation: caller.generation, space: host.space });
      const source = evidence.sources.length === 1 ? parseActorLedgerSource(evidence.sources[0]!) : undefined;
      if (!issuedPermitsSubject(evidence.permissions.publish, request.subject)) return null;
      // The signed evidence carries the mint's presence permission. Agent credentials always
      // publish their own presence; operator instruments without a saved source never do.
      if (evidence.sources.length === 0) return issuedPermitsPattern(evidence.permissions.publish, presenceKeySubject(host.space, caller.owner, caller.actor))
        ? "no-saved-grant" as const : "operator-instrument" as const;
      if (source?.owner !== caller.owner || source.actor !== caller.actor || source.lifecycleUid !== caller.uid ||
          evidence.sources[0]!.space !== host.space)
        return null;
      const prefix = acceptedReadGrant(host.space, "0".repeat(32)).slice(0, -32);
      const allow = evidence.permissions.publish.allow;
      const matching = allow.mode === "patterns" ? allow.patterns.filter(row => row.startsWith(prefix)) : [];
      if (matching.length !== 1) throw unavailable();
      return { generation: caller.generation, acceptedToken: assertGeneration(matching[0]!.slice(prefix.length)) } satisfies IssuedBinding;
    }) : undefined;
    signal.throwIfAborted();
    host.assertServing();
    if (issued === null || issued === "no-saved-grant") return { request, decision: "denied" as const, noSavedGrant: issued === "no-saved-grant" };
    if (issued === "operator-instrument") return { request, decision: "outside-managed-scope" as const, authority: issued };
    const query = { space: host.space, instanceId: request.instanceId, subject: request.subject, policy, issued };
    return { request, caller, query, decision: "current" as const };
  } catch (error) {
    if (error instanceof EpEnvelopeError && error.code === "permission-denied") return { request, decision: "denied" as const };
    throw unavailable();
  }
}

export async function authorizeManagerCapability(host: Host, holder: ManagerAuthorityHolder, raw: unknown) {
  if (!host.read) throw unavailable();
  const deadline = performance.now() + 2_000;
  const signal = AbortSignal.timeout(2_000);
  const verified = await verifyManagerCapabilityRequest(host, holder, raw, signal);
  const { request } = verified;
  const common = { ...request, owner: holder.owner };
  if (verified.decision === "denied") {
    if (verified.noSavedGrant)
      throw new EpEnvelopeError("permission-denied", "This credential has no saved grant. Ask the space operator for a grant and sign in again, or use a managed agent started by the Manager.", undefined, "not-executed");
    return { ...common, decision: "denied" as const };
  }
  if (verified.decision === "outside-managed-scope") return { ...common, decision: verified.decision, authority: verified.authority };
  try {
    const decision = await host.read({ caller: verified.caller, query: verified.query, signal, deadline });
    let current = decision;
    if (decision.decision === "allowed" || (decision.decision === "denied" && decision.retained !== undefined)) {
      const request = parseEpSubject(verified.query.subject);
      const required = request?.plane === "request" ? requiredManagerRight(request) : undefined;
      if (request?.plane === "request" && required !== undefined) current = await withCurrentGrantRead(host.dir, read => {
        const row = read(verified.caller.owner, verified.caller.actor);
        if (row?.lifecycleUid !== verified.caller.uid) return { decision: "denied" };
        if (decision.decision === "denied" || liveCapabilityRestricted(host.dir, host.space, verified.caller, row, required, read))
          return retainedManagedGrant(request, row);
        return decision;
      }, { signal, deadline });
    }
    signal.throwIfAborted();
    host.assertServing();
    if (current.decision === "unavailable") throw unavailable();
    return parseRemoteManagerCapabilityAuthorizationResult({ ...common, ...current }, request, holder.owner);
  } catch { throw unavailable(); }
}
