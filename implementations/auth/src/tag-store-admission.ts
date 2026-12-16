import { MAX_TAGS_PER_OWNER } from "./tag-store-head.js";
import { prepareTagWrite, proposeTagMutation } from "./tag-store-proposal.js";
import {
  parseTag, parseTagObjectKey, parseTagOwner, sameTagObject, sameTagOwner,
  type TagAssignment, type TagObjectKey, type VerifiedRetiredTagWriter, type VerifiedTagObject, type VerifiedTagOwner, type VerifiedTagWriter,
} from "./tag-store-records.js";
import { blockedRefusal, tagRefusalReply, type TagBlocker, type TagRefusal, type TagRefusalReply } from "./tag-store-refusal.js";
import { tagSettingsRefusal, type TagSettings } from "./tag-store-settings.js";

type TagCaller = { kind: "person"; key: string } | { kind: "agent"; agentUid: string };
type TagStore = { version: number; auditSeq: number; assignments: readonly TagAssignment[] };
type TagRequest = { op: "add" | "remove" | "set"; object: unknown; tag: string; caller: TagCaller; owner?: string; at?: number };
type TagWorld = {
  members: Readonly<Record<string, "active" | "ended">>;
  spaceOwners: readonly string[];
  agents: Readonly<Record<string, { owner: string; state: "active" | "revoked"; linked: boolean }>>;
  endpoints: readonly (readonly [name: string, owner: string])[];
  holdsTags(caller: TagCaller): boolean;
  settings: TagSettings;
  rulesReading(object: TagObjectKey, tag: string, owner: string): readonly (TagBlocker & { delegation: boolean })[];
};
type TagOutcome =
  | { status: "stored"; store: TagStore; entries: { seq: number; op: string }[] }
  | { status: "unchanged" }
  | { status: "refused"; reply: TagRefusalReply };

type Context = { object: TagObjectKey; tag: string; writer: VerifiedTagWriter; callerOwner: string; owner: string };

const refusal = (clause: TagRefusal["clause"], code: string, reason: string): TagRefusal => ({ clause, code, reason });
const malformed = (cause: unknown) => refusal("15.1", "bad-request", cause instanceof Error ? cause.message : String(cause));
const isRefusal = (value: object): value is TagRefusal => "clause" in value;

function deriveWriter(caller: TagCaller, world: TagWorld): { writer: VerifiedTagWriter; owner: string } | TagRefusal {
  if (caller.kind === "person") {
    if (world.members[caller.key] !== "active") return refusal("15.2", "permission-denied", "the caller is not an active member");
    return { writer: { kind: "person", id: caller.key } as TagAssignment["addedBy"] as VerifiedTagWriter, owner: caller.key };
  }
  const identity = world.agents[caller.agentUid];
  if (!identity || identity.state !== "active" || !identity.linked)
    return refusal("15.1", "permission-denied", "the writing agent has no linked active identity record");
  if (world.members[identity.owner] !== "active") return refusal("15.2", "permission-denied", "the writing agent's owner is not an active member");
  return { writer: { kind: "agent", agentUid: caller.agentUid } as TagAssignment["addedBy"] as VerifiedTagWriter, owner: identity.owner };
}

function missingObject(object: TagObjectKey, world: TagWorld): string | undefined {
  switch (object.kind) {
    case "channel": return undefined;
    case "person": return world.members[object.id] === undefined ? "no member holds that person key" : undefined;
    case "agent": return world.agents[object.id]?.state === "active" ? undefined : "no active agent has that permanent ID";
    case "endpoint": {
      const [name, owner] = object.id;
      return world.endpoints.some(([n, o]) => n === name && o === owner) ? undefined : "no endpoint has that name and owner";
    }
  }
}

const isSpaceOwner = (caller: TagCaller, world: TagWorld) => caller.kind === "person" && world.spaceOwners.includes(caller.key);

function unseenObject(object: TagObjectKey, caller: TagCaller, callerOwner: string, world: TagWorld): string | undefined {
  const retired = object.kind === "agent" ? world.agents[object.id]?.state === "revoked"
    : object.kind === "person" && world.members[object.id] === "ended";
  if (!retired) return missingObject(object, world);
  if (isSpaceOwner(caller, world) || controls(object, caller, callerOwner, world)) return undefined;
  return object.kind === "agent" ? "no active agent has that permanent ID" : "no member holds that person key";
}

function resolve(request: TagRequest, world: TagWorld): Context | TagRefusal {
  let object: TagObjectKey, tag: string;
  try { object = parseTagObjectKey(request.object); tag = parseTag(request.tag); }
  catch (cause) { return malformed(cause); }
  const derived = deriveWriter(request.caller, world);
  if (isRefusal(derived)) return derived;
  const callerOwner = derived.owner;
  const owner = request.op === "remove" ? request.owner ?? callerOwner : callerOwner;
  try { parseTagOwner(owner); } catch (cause) { return malformed(cause); }
  const missing = (request.op === "remove" ? undefined : missingObject(object, world)) ?? unseenObject(object, request.caller, callerOwner, world);
  if (missing) return refusal("15.1", "not-found", missing);
  return { object, tag, writer: derived.writer, callerOwner, owner };
}

function controls(object: TagObjectKey, caller: TagCaller, callerOwner: string, world: TagWorld): boolean {
  switch (object.kind) {
    case "channel": return caller.kind === "person" && world.spaceOwners.includes(caller.key);
    case "agent": return world.agents[object.id]?.owner === callerOwner;
    case "person": return caller.kind === "person" && object.id === caller.key;
    case "endpoint": return caller.kind === "person" && object.id[1] === caller.key;
  }
}

function authorize(request: TagRequest, context: Context, world: TagWorld): TagRefusal | undefined {
  const { caller } = request;
  if (!world.holdsTags(caller)) return refusal("15.2", "permission-denied", "the caller does not hold tags");
  if (request.op !== "remove") return undefined;
  const { owner, callerOwner, object } = context;
  if (owner === callerOwner || isSpaceOwner(caller, world) || controls(object, caller, callerOwner, world)) return undefined;
  return refusal("15.2", "permission-denied", "only the assigning owner, the object's controller or a space owner may remove this assignment");
}

function ownedRow(store: TagStore, { object, owner, tag }: Context): TagAssignment | undefined {
  return store.assignments.find(a => sameTagObject(a.object, object) && sameTagOwner(a.writerOwner, owner) && a.tag === tag);
}

function retiredRecordedWriter(row: TagAssignment | undefined, world: TagWorld): VerifiedRetiredTagWriter | undefined {
  const by = row?.addedBy;
  return by?.kind === "agent" && world.agents[by.agentUid]?.state === "revoked" ? by.agentUid as VerifiedRetiredTagWriter : undefined;
}

function propose(store: TagStore, request: TagRequest, context: Context, world: TagWorld) {
  const { object, tag, writer, owner } = context;
  try {
    const prepared = prepareTagWrite({ op: request.op, object: object as VerifiedTagObject, owner: owner as VerifiedTagOwner, writer, tag,
      fixtureTimeMs: request.at ?? Date.now(), operationRef: "", retiredWriter: retiredRecordedWriter(ownedRow(store, context), world) });
    return proposeTagMutation(store.assignments, store.auditSeq, prepared);
  } catch (cause) { return malformed(cause); }
}

function stepRefusals(proposal: Extract<ReturnType<typeof proposeTagMutation>, { status: "stored" }>, context: Context,
  existing: TagAssignment | undefined, world: TagWorld,
): TagRefusal[] {
  const refusals: TagRefusal[] = [];
  const added = proposal.assignment;
  const setting = added && !existing ? tagSettingsRefusal(world.settings, proposal.assignments, added) : undefined;
  if (setting) refusals.push(refusal("15.1", "failed-precondition", setting));
  const steps = proposal.removed.map(a => ({ object: a.object, tag: a.tag, owner: a.writerOwner }));
  if (added && added !== existing) steps.push({ object: context.object, tag: context.tag, owner: context.owner });
  const blockers = steps.flatMap(step => world.rulesReading(step.object, step.tag, step.owner)).filter(b => !b.delegation);
  if (blockers.length) refusals.push(blockedRefusal(blockers));
  return refusals;
}

export function admitTagWrite(store: TagStore, request: TagRequest, world: TagWorld): TagOutcome {
  const refused = (...list: TagRefusal[]): TagOutcome => ({ status: "refused", reply: tagRefusalReply(list) });
  const context = resolve(request, world);
  if (isRefusal(context)) return refused(context);
  const denied = authorize(request, context, world);
  if (denied) return refused(denied);

  const proposal = propose(store, request, context, world);
  if (isRefusal(proposal)) return refused(proposal);
  if (proposal.status === "unchanged") return { status: "unchanged" };
  if (proposal.status === "refused") {
    return refused(refusal("15.1", "resource-exhausted", proposal.reason === "tag-owner-quota"
      ? `the owner already holds ${MAX_TAGS_PER_OWNER} assignments on this object` : "the tag audit sequence is exhausted"));
  }
  const refusals = stepRefusals(proposal, context, ownedRow(store, context), world);
  if (refusals.length) return refused(...refusals);
  return { status: "stored", entries: proposal.change.entries.map(({ seq, op }) => ({ seq, op })),
    store: { version: store.version + 1, auditSeq: proposal.auditSeq, assignments: proposal.assignments } };
}
