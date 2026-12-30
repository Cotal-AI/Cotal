/** Who asked a local Manager for an agent's start, kept beside the agent's grant. It stands for the start that the Auth
 *  service records in a hosted agent's grant, for display labels only: no other right reads it. */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isIssuedCaller, mkSecretDir, principalKey, writeSecretFileAtomic, type EpCaller } from "@cotal-ai/core";
import type { ActorRow, ManagedGrantTransaction } from "./ledger.js";
import { captureGrantOccurrence, dropLocalStart, generationKey, parentEvidencePath, readGrantOccurrence, readParentAdmission, unlessMissing } from "./managed-parent-admission.js";
import { assertManagedParentEdge, ceilingOf, isIndependentDelegationRoot, type ManagedParentEdge } from "./managed-parent-edge.js";

type LocalStart = Omit<ManagedParentEdge, "grantOccurrence" | "ceiling">;

function readLocalStart(dir: string, owner: string, actor: string): LocalStart | undefined {
  const text = unlessMissing(() => readFileSync(parentEvidencePath(dir, "start", [owner, actor]), "utf8"));
  if (text === undefined) return undefined;
  let start: LocalStart | null | undefined;
  try { start = JSON.parse(text) as LocalStart | null; } catch { /* Refused below, without the text. */ }
  if (!start || typeof start !== "object" || Object.keys(start).sort().join(",") !== "child,occurrence,parent,space,v" ||
      typeof start.child?.lifecycleUid !== "string" || typeof start.parent?.owner !== "string" || typeof start.parent.actor !== "string")
    throw new Error("an agent's start record is malformed");
  return start;
}

/** The start that a managed grant's display labels rest on: the one the Auth service recorded in the grant, or for a grant
 *  that a local Manager holds the record beside it. A record of another space, lifecycle or starter is none. One that can't
 *  be read, or names no valid start, throws. */
export function recordedStart(dir: string, space: string, row: ActorRow): ManagedParentEdge | undefined {
  if (Object.hasOwn(row, "originalDelegation")) return row.originalDelegation;
  if (row.custody?.kind !== "local-manager" || row.lifecycleUid === undefined) return undefined;
  const start = readLocalStart(dir, row.owner, row.actor);
  if (!start) return undefined;
  const occurrence = readGrantOccurrence(dir, { owner: row.owner, actor: row.actor, uid: row.lifecycleUid });
  if (!occurrence || start.space !== space || start.child.lifecycleUid !== row.lifecycleUid || `${start.parent.owner}.${start.parent.actor}` !== row.parent) return undefined;
  const edge = { ...start, grantOccurrence: occurrence.grantOccurrence, ceiling: ceilingOf(row) };
  assertManagedParentEdge(edge, row);
  return edge;
}

/** A starter is a signed-in person or an agent with a recorded start. One whose record can't be read proves nothing here,
 *  and must not hold up the start. */
function canStart(dir: string, space: string, starter: NonNullable<ReturnType<ManagedGrantTransaction["read"]>>): boolean {
  try { return isIndependentDelegationRoot(starter) || recordedStart(dir, space, starter) !== undefined; }
  catch { return false; }
}

/** Record the start of the grant that a local Manager has just written, under the same lock. There is a record only when the
 *  message server checked the caller, the caller signed in under its grant as it is now, and it is the grant's own starter.
 *  A start is recorded once: a later write of the same lifecycle leaves it as it is. */
export function recordLocalStart(dir: string, space: string, read: ManagedGrantTransaction["read"], row: ActorRow, start: { caller: EpCaller; subject: string } | undefined): void {
  let held: LocalStart | undefined;
  try { held = readLocalStart(dir, row.owner, row.actor); } catch { /* Replaced below by a start that is proved now, or removed. */ }
  if (held?.child.lifecycleUid === row.lifecycleUid) return;
  dropLocalStart(dir, row.owner, row.actor);
  if (!start || row.custody?.kind !== "local-manager" || row.lifecycleUid === undefined || !isIssuedCaller(start.caller)) return;
  const { owner, actor, uid, generation } = start.caller;
  if (owner !== row.owner || principalKey(owner, actor).key !== row.parent) return;
  const starter = read(owner, actor), grantOccurrence = captureGrantOccurrence(dir, start.caller)?.grantOccurrence;
  if (starter?.lifecycleUid !== uid || grantOccurrence === undefined || !canStart(dir, space, starter) ||
      readParentAdmission(dir, space, "generation", generationKey(start.caller))?.grantOccurrence !== grantOccurrence) return;
  const record: LocalStart = { v: 1, space, child: { owner: row.owner, actor: row.actor, lifecycleUid: row.lifecycleUid },
    parent: { owner, actor, lifecycleUid: uid, generation, grantOccurrence }, occurrence: { kind: "issued-spawn", subject: start.subject } };
  try {
    mkSecretDir(join(dir, "parent-evidence"));
    writeSecretFileAtomic(parentEvidencePath(dir, "start", [row.owner, row.actor]), JSON.stringify(record));
  } catch { /* The grant is already written, so the agent starts. Without its record it is refused display labels. */ }
}
