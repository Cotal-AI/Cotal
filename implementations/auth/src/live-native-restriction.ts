import {
  ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND, ARTIFACTS_READ_CAPABILITY, ARTIFACTS_CAPABILITY,
  BASELINE_LIFECYCLE_ENDPOINT, RUN_ANSWER_COMMAND, RUN_READ_COMMANDS, RUN_WRITE_COMMANDS,
  patternInAllow, SPAWN_VIEW_READS, spawnCallerCapabilities, type EpCaller, type ParsedEpRequest,
} from "@cotal-ai/core";
import type { ActorKind, ActorRow } from "./ledger.js";
import { grantCovers, hasLiveRightsLedger, readLiveRightsLedger, type LiveCapability, type LiveRight } from "./live-rights-records.js";
import { captureGrantOccurrence } from "./managed-parent-admission.js";

export function requiredFileRight(command: string | undefined): LiveCapability {
  return command === ARTIFACTS_FETCH_BEGIN_COMMAND || command === ARTIFACTS_FETCH_CHUNK_COMMAND ? ARTIFACTS_READ_CAPABILITY : ARTIFACTS_CAPABILITY;
}

export function requiredManagerRight(request: ParsedEpRequest): LiveCapability | undefined {
  if (request.endpoint !== BASELINE_LIFECYCLE_ENDPOINT) return undefined;
  const command: string = request.command;
  if (command === RUN_ANSWER_COMMAND || [...RUN_READ_COMMANDS, ...RUN_WRITE_COMMANDS].some(name => name === command)) return "run";
  if (request.target === null && SPAWN_VIEW_READS.some(name => name === command)) return "spawn";
  if (spawnCallerCapabilities(request.caller.owner).some(capability => capability.command === command &&
      (capability.target === undefined ? request.target === null : request.target?.mode === capability.target.mode))) return "spawn";
}

/** Called under the actor-ledger lock and after checking native ingress. This only withholds rights. */
export function liveCapabilityRestricted(dir: string, space: string | undefined, caller: EpCaller,
  row: ActorRow & { kind: ActorKind }, capability: LiveCapability,
  read: (owner: string, actor: string) => (ActorRow & { kind: ActorKind }) | undefined): boolean {
  if (row.kind !== "managed-agent" || row.lifecycleUid !== caller.uid) return false;
  return grantCovers({ rights: inheritedRestrictions(dir, space, row, read) }, { kind: "capability", capability });
}

/** The rights withheld from `row`: its own, and those of every starter above it. A restriction recorded for the lifecycle that started
 *  the child holds after that lifecycle ended, together with those of the lifecycle that has the name now. The starter check stops at an
 *  admin starter, so a chain that cannot be followed above an admin ends here too; any other missing starter refuses. */
export function inheritedRestrictions(dir: string, space: string | undefined, row: ActorRow,
  read: (owner: string, actor: string) => (ActorRow & { kind: ActorKind }) | undefined): LiveRight[] {
  const rights = recordedRestrictions(dir, space, row);
  const seen = new Set([`${row.owner}.${row.actor}`]);
  let child = row, admin = false;
  while (child.parent) {
    admin ||= child.scope.includes("admin");
    if (seen.has(child.parent)) {
      if (admin) break;
      throw new Error("The starter chain contains a cycle.");
    }
    seen.add(child.parent);
    const [owner, actor] = child.parent.split(".");
    if (!owner || !actor) throw new Error("The starter chain names an invalid principal.");
    const parent = read(owner, actor), started = child.originalDelegation?.parent;
    if (started && started.lifecycleUid !== parent?.lifecycleUid)
      rights.push(...recordedRestrictions(dir, space, started, started.grantOccurrence));
    if (!parent) {
      if (admin) break;
      throw new Error("A starter's current grant could not be verified.");
    }
    rights.push(...recordedRestrictions(dir, space, parent));
    child = parent;
  }
  return rights;
}

export function recordedRestrictions(dir: string, space: string | undefined, row: { owner: string; actor: string; lifecycleUid?: string },
  endedOccurrence?: string): LiveRight[] {
  const { owner, actor, lifecycleUid } = row;
  if (!lifecycleUid) return [];
  const target = { space, owner, actor, lifecycleUid };
  if (!hasLiveRightsLedger(dir, target)) return [];
  const occurrence = endedOccurrence ?? captureGrantOccurrence(dir, { owner, actor, uid: lifecycleUid })?.grantOccurrence;
  if (!occurrence) throw new Error("The live rights base occurrence could not be verified.");
  const ledger = readLiveRightsLedger(dir, target, occurrence);
  if (!ledger) throw new Error("The live rights ledger disappeared while the grant lock was held.");
  return ledger.grants.flatMap(grant => grant.effect === "restriction" ? grant.rights : []);
}

type GrantLists = Pick<ActorRow, "scope" | "allowSubscribe" | "allowPublish">;

/** A wildcard covering a restricted channel cannot survive on a native login as an allow. */
export function narrowedStandingGrant(grant: GrantLists, restrictions: LiveRight[], enabled: boolean): GrantLists {
  const capabilityCut = (capability: string) => {
    const implied = capability === "run" ? "spawn" : capability === "artifacts" ? "artifacts-read" : undefined;
    return grantCovers({ rights: restrictions }, { kind: "capability", capability: capability as LiveCapability }) ||
      restrictions.some(right => right.kind === "capability" && right.capability === implied);
  };
  const narrow = (patterns: string[], action: "read" | "post") => patterns.filter(pattern => !restrictions.some(right =>
    right.kind === "channel" && right.action === action && patternInAllow([pattern], right.channel, enabled)));
  return { scope: grant.scope.filter(capability => !capabilityCut(capability)),
    allowSubscribe: narrow(grant.allowSubscribe, "read"), allowPublish: narrow(grant.allowPublish, "post") };
}
