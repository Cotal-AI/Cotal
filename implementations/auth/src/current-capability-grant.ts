import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND, EpEnvelopeError, RUN_WRITE_COMMANDS, assertLifecycleToken, callerTokens, epRequestSubject, isDerivedOwner, isIssuedCaller,
  mayFetchArtifacts, parseEpSubject, permissionsFor, spacePrefix, subjectMatches,
  type CurrentGrantReadOptions, type EpCaller, type ManagerGrantDecision, type ManagerGrantQuery, type MintPrincipal, type ParsedEpRequest, type RunDriverGrantDecision,
} from "@cotal-ai/core";
import { assertGrantRowAsRead, directParentHasRun, withCurrentGrantRead, type ActorKind, type ActorRow } from "./ledger.js";
import { VIEW_REQUIRED_SCOPE } from "./token.js";
import { readRunCallerRecord } from "./run-caller-record.js";
import { liveCapabilityRestricted, requiredFileRight, requiredManagerRight } from "./live-native-restriction.js";

function concreteManagerRequest({ space, instanceId, subject }: ManagerGrantQuery): ParsedEpRequest | undefined {
  const parsed = parseEpSubject(subject);
  if (parsed?.plane !== "request" || parsed.endpoint !== "manager" || !isDerivedOwner(parsed.caller.owner) ||
      !subject.startsWith(`${spacePrefix(space)}.`) || (parsed.route === "inst" && parsed.instanceId !== instanceId)) return;
  try {
    const route = parsed.route === "inst" ? { mode: "inst" as const, instanceId } : { mode: parsed.route };
    if (epRequestSubject(space, { ...parsed, route, target: parsed.target ?? undefined }) === subject) return parsed;
  } catch { /* A parsed shape with a non-concrete token is not a request. */ }
}

const requiresIssued: ReadonlySet<string> = new Set(RUN_WRITE_COMMANDS);
type ArtifactGrantQuery = { artifactCaller: EpCaller; command?: string; space?: string };

/** Project the stock mint from a verified row snapshot supplied by an authority. */
export function projectCurrentManagerGrant(query: ManagerGrantQuery, row: Pick<ActorRow, "scope" | "lifecycleUid"> & { kind: ActorKind }): ManagerGrantDecision {
  const request = concreteManagerRequest(query);
  if (!request || row.lifecycleUid !== request.caller.uid) return { decision: "denied" };
  return projectManagerRequest(query, request, row);
}

function projectManagerRequest(query: ManagerGrantQuery, request: ParsedEpRequest, row: Pick<ActorRow, "scope"> & { kind: ActorKind }): ManagerGrantDecision {
  const { caller } = request;
  const generation = isIssuedCaller(caller) ? caller.generation : undefined;
  if (generation === undefined && requiresIssued.has(request.command)) return { decision: "denied" };
  if (query.issued?.generation !== generation) return { decision: "unavailable" };
  const admin = row.scope.includes("admin");
  const principal: MintPrincipal = {
    owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid, connId: request.nonce, readerId: request.nonce,
  };
  const { space, instanceId, issued, subject, policy } = query;
  const opts = { capabilities: row.scope, ledgerKind: row.kind };
  const held = (permissions: Record<string, unknown>) => {
    const publish = permissions.pub as { allow: string[]; deny?: string[] };
    return publish.allow.some(rule => subjectMatches(rule, subject)) && !publish.deny?.some(rule => subjectMatches(rule, subject));
  };
  const deployer = query.deployerAvailable === true && issued === undefined && row.kind === "interactive" && row.scope.includes(VIEW_REQUIRED_SCOPE.deployer!) &&
    held(permissionsFor("deployer", space, principal, { controlTier: "privileged" }));
  // The baseline self-answer uses the pending-ask handler, not this broad authorization path.
  const broad = policy !== "run-answer" || row.kind === "interactive" || row.scope.includes("run") || admin;
  const standing = issued === undefined && request.route !== "inst" && broad && held(permissionsFor("agent", space, principal, opts));
  const pinned = request.route === "inst" && broad &&
    held(permissionsFor("manager-caller", space, principal, { ...opts, managerInstanceId: instanceId, ...(issued ? { issued } : {}) }));
  if (!deployer && !standing && !pinned) return { decision: "denied" };
  return request.command === "spawn" ? { decision: "allowed", admin } : { decision: "allowed" };
}

/** Evaluate an attributed ledger caller in the assigned space after any Manager owner check. */
export function decideCurrentCapabilityGrant(dir: string, query: ArtifactGrantQuery, options?: CurrentGrantReadOptions): Promise<ManagerGrantDecision>;
export function decideCurrentCapabilityGrant(dir: string, query: ManagerGrantQuery, options?: CurrentGrantReadOptions): Promise<ManagerGrantDecision | RunDriverGrantDecision>;
export async function decideCurrentCapabilityGrant(dir: string, query: ManagerGrantQuery | ArtifactGrantQuery,
  options?: CurrentGrantReadOptions): Promise<ManagerGrantDecision | RunDriverGrantDecision> {
  if ("artifactCaller" in query) {
    if (!isDerivedOwner(query.artifactCaller.owner)) return { decision: "denied" };
    try { callerTokens(query.artifactCaller); } catch { return { decision: "denied" }; }
  }
  try {
    return await withCurrentGrantRead(dir, (readRow) => {
      const read: typeof readRow = (owner, actor) => {
        const row = readRow(owner, actor);
        if (row !== undefined) {
          assertGrantRowAsRead(row);
          if (row.lifecycleUid !== undefined) assertLifecycleToken(row.lifecycleUid);
        }
        return row;
      };
      if ("artifactCaller" in query) {
        const { owner, actor, uid } = query.artifactCaller;
        const row = read(owner, actor);
        const fetch = query.command === ARTIFACTS_FETCH_BEGIN_COMMAND || query.command === ARTIFACTS_FETCH_CHUNK_COMMAND;
        const held = fetch ? mayFetchArtifacts(row?.scope) : row?.scope.includes(ARTIFACTS_CAPABILITY);
        if (row?.lifecycleUid !== uid || !held) return { decision: "denied" };
        const restricted = liveCapabilityRestricted(dir, query.space, query.artifactCaller, row, requiredFileRight(query.command), read);
        return { decision: restricted ? "denied" : "allowed" };
      }

      const request = concreteManagerRequest(query);
      if (request === undefined) return { decision: "denied" };
      const { caller } = request;
      const generation = isIssuedCaller(caller) ? caller.generation : undefined;
      if (generation === undefined && requiresIssued.has(request.command)) return { decision: "denied" };
      const row = read(caller.owner, caller.actor);
      if (row === undefined) return readRunCallerRecord(dir, query.space, query.instanceId, request) ?? { decision: "denied" };
      if (row.lifecycleUid !== caller.uid) return { decision: "denied" };
      if (query.issued?.generation !== generation) return { decision: "unavailable" };
      if ((query.policy === "run-start" || (generation !== undefined && requiresIssued.has(request.command))) && row.kind === "managed-agent" &&
          (!row.scope.includes("run") || !directParentHasRun(row, read))) return { decision: "denied" };

      const decision = projectManagerRequest(query, request, row);
      const required = requiredManagerRight(request);
      if (decision.decision === "denied" || (decision.decision === "allowed" && required !== undefined && liveCapabilityRestricted(dir, query.space, caller, row, required, read)))
        return retainedManagedGrant(request, row);
      return decision;
    }, options);
  } catch {
    throw new EpEnvelopeError("unavailable", "the current grant could not be read or verified", undefined, "not-executed");
  }
}

/** These rows authorize only a local Manager check against an exact seat or helper. */
export function retainedManagedGrant(request: ParsedEpRequest, row: { kind: ActorKind }): ManagerGrantDecision {
  if (row.kind === "managed-agent") {
    if (request.command === "run-answer" && request.target?.mode === "self")
      return { decision: "denied", retained: "addressed-answer" };
    if (request.command === "despawn" && request.target?.mode === "owner" && request.target.tOwner === request.caller.owner)
      return { decision: "denied", retained: "own-helper" };
  }
  return { decision: "denied" };
}
