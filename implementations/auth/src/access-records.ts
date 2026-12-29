import { assertLifecycleToken, assertValidChannel, classifyChannel, endpointToken, EpEnvelopeError, isConcreteChannel, isDerivedOwner, parseAgentUid } from "@cotal-ai/core";
import { isCall, sameEndpoint, type AccessCall } from "./access-call.js";
import type {
  AccessAction, AccessAgent, AccessAssignment, AccessBaseGrant, AccessEntry, AccessInstance, AccessObject, AccessPerson, AccessPrincipal, AccessQuery, AccessRule,
  AccessSelector,
} from "./access-evaluator.js";
import { neitherKind, objectKey, type Records } from "./access-match.js";

const ACTIONS = ["read", "post", "tags", "access"] as const;
const KINDS = ["channel", "person", "agent", "endpoint"] as const;
export const COMPONENT = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const TAG = /^[a-z0-9][a-z0-9_-]{0,63}(:[a-z0-9][a-z0-9_-]{0,63})?$/;
const CONDITION = /^[a-z0-9][a-z0-9_-]{0,63}(:([a-z0-9][a-z0-9_-]{0,63}|\*|[a-z0-9][a-z0-9_-]{0,62}\*))?$/;
const RULE_ID = /^[0-9a-f]{32}$/;
const COMMAND = /^[a-z0-9-]{1,32}$/;

function exact(raw: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("expected an object");
  const keys = Object.keys(raw);
  if (!required.every(key => keys.includes(key)) || !keys.every(key => required.includes(key) || optional.includes(key)))
    throw new Error(`expected the fields ${required.join(", ")}${optional.length ? ` and optionally ${optional.join(", ")}` : ""}`);
  return Object.fromEntries(Object.entries(raw));
}

function pick<T extends string>(value: unknown, allowed: readonly T[], what: string): T {
  const found = allowed.find(candidate => candidate === value);
  if (found === undefined) throw new Error(`${what}: expected one of ${allowed.join(", ")}`);
  return found;
}

function positive(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) throw new Error(`${what}: expected a positive safe integer`);
  return value;
}

function personKey(value: unknown, what: string): string {
  if (typeof value !== "string" || !isDerivedOwner(value)) throw new Error(`${what}: expected a u_ person key`);
  return value;
}

export function strings(raw: unknown, min: number, max: number, pattern: RegExp, what: string): readonly string[] {
  if (!Array.isArray(raw) || raw.length < min || raw.length > max) throw new Error(`${what}: expected ${min} to ${max} entries`);
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || !pattern.test(item)) throw new Error(`${what}: malformed entry`);
    out.push(item);
  }
  if (new Set(out).size !== out.length) throw new Error(`${what}: entries must be distinct`);
  return out;
}

function channelName(value: unknown, concrete: boolean): string {
  if (typeof value !== "string") throw new Error("expected a channel name");
  try { assertValidChannel(value); }
  catch (cause) { throw new Error("invalid channel name", { cause }); }
  if (concrete && !isConcreteChannel(value)) throw new Error("expected a concrete channel name");
  return value;
}

function endpointId(id: unknown): readonly [string, string] {
  if (!Array.isArray(id) || id.length !== 2) throw new Error("expected an endpoint ID [name, owner]");
  const [name, owner] = id;
  if (typeof name !== "string") throw new Error("expected an endpoint name");
  try { endpointToken(name); }
  catch (cause) { throw new Error("invalid endpoint name", { cause }); }
  return [name, personKey(owner, "endpoint owner")];
}

function objectOf(kind: unknown, id: unknown): AccessObject {
  switch (pick(kind, KINDS, "object kind")) {
    case "channel": return { kind: "channel", id: channelName(id, true) };
    case "person": return { kind: "person", id: personKey(id, "person ID") };
    case "agent": return { kind: "agent", id: parseAgentUid(id) };
    case "endpoint": return { kind: "endpoint", id: endpointId(id) };
  }
}

function parseObject(raw: unknown): AccessObject {
  const target = exact(raw, ["kind", "id"]);
  return objectOf(target.kind, target.id);
}

function principal(raw: unknown): AccessPrincipal {
  if (typeof raw === "object" && raw !== null && "kind" in raw) {
    if (raw.kind === "person") return { kind: "person", id: personKey(exact(raw, ["kind", "id"]).id, "person ID") };
    if (raw.kind === "agent") return { kind: "agent", agentUid: parseAgentUid(exact(raw, ["kind", "agentUid"]).agentUid) };
  }
  throw new Error("expected a person key or a permanent agent ID");
}

export function selector(raw: unknown, side: "who" | "which"): AccessSelector {
  if (typeof raw !== "object" || raw === null) throw new Error(`${side}: expected a selector`);
  const keys = Object.keys(raw);
  const form = ["id", "tags", "pattern"].filter(key => keys.includes(key));
  if (form.length > 1) throw new Error(`${side}: expected one of id, tags or pattern`);
  const o = exact(raw, ["kind", ...form]);
  const kind = pick(o.kind, KINDS, `${side} kind`);
  if (side === "who" && kind !== "agent" && kind !== "person") throw new Error("who: expected an agent or person selector");
  if (form[0] === "id") return { kind, id: objectOf(kind, o.id).id };
  if (form[0] === "tags") return { kind, tags: strings(o.tags, 1, 16, CONDITION, "tags") };
  if (form[0] === "pattern") {
    if (kind !== "channel" || side !== "which") throw new Error("a pattern is valid only for a channel which");
    return { kind, pattern: channelName(o.pattern, false) };
  }
  if (kind === "channel") throw new Error("a channel selector needs an ID, tags or a pattern");
  return { kind };
}

/** A call action as the records spell it: 1 to 16 distinct command names, an endpoint ID and one exact instance. */
export function parseCall(raw: object): AccessCall {
  const o = exact(raw, ["call", "endpoint", "instanceId"]);
  const call = strings(o.call, 1, 16, COMMAND, "call");
  if (typeof o.instanceId !== "string") throw new Error("instanceId: expected an instance ID");
  try { assertLifecycleToken(o.instanceId, "instanceId"); }
  catch (cause) { throw new Error("invalid instance ID", { cause }); }
  return { call, endpoint: endpointId(o.endpoint), instanceId: o.instanceId };
}

function parseAction(raw: unknown): AccessAction {
  return typeof raw === "object" && raw !== null && !Array.isArray(raw) ? parseCall(raw) : pick(raw, ACTIONS, "action");
}

const actionName = (action: AccessAction): string => (isCall(action) ? "call" : action);

export function targetFits(action: AccessAction, which: { readonly kind: AccessObject["kind"] }): boolean {
  if (isCall(action)) return which.kind === "endpoint";
  if (action === "read" || action === "post") return which.kind === "channel";
  if (action === "access") return which.kind === "person" || which.kind === "agent";
  return true;
}

export function parseRule(raw: unknown): AccessRule {
  const o = exact(raw, ["v", "id", "who", "action", "which", "effect", "author", "authorOwner", "reach", "spaceOwnerTags", "createdAt"], ["same"]);
  if (o.v !== 1) throw new Error("expected v 1");
  if (typeof o.id !== "string" || !RULE_ID.test(o.id)) throw new Error("id: expected 32 lowercase hexadecimal characters");
  if (typeof o.spaceOwnerTags !== "boolean") throw new Error("spaceOwnerTags: expected a boolean");
  const action = parseAction(o.action);
  const effect = pick(o.effect, ["may", "may-not"], "effect");
  const reach = pick(o.reach, ["space", "owner"], "reach");
  const authorOwner = personKey(o.authorOwner, "authorOwner");
  const author = principal(o.author);
  const who = selector(o.who, "who");
  const which = selector(o.which, "which");
  const same = "same" in o ? { same: strings(o.same, 1, 4, COMPONENT, "same") } : {};
  if (author.kind === "person" && author.id !== authorOwner) throw new Error("a person author is its own authorOwner");
  if (!targetFits(action, which)) throw new Error(`which: a ${which.kind} selector does not fit the ${actionName(action)} action`);
  if (effect === "may" && (action === "tags" || action === "access")) throw new Error(`a may rule cannot carry the ${action} action`);
  if (isCall(action) && "id" in which && (typeof which.id === "string" || !sameEndpoint(which.id, action.endpoint))) throw new Error("which: a call rule names the endpoint it calls");
  if (isCall(action) && effect === "may" && o.spaceOwnerTags) throw new Error("a call grant carries no space owner tags");
  if (o.spaceOwnerTags && (reach !== "space" || author.kind === "agent")) throw new Error("spaceOwnerTags needs a space-reach person author");
  if (author.kind === "agent" && reach === "space") throw new Error("an agent author has owner reach only");
  return { v: 1, id: o.id, who, action, which, ...same, effect, author, authorOwner, reach, spaceOwnerTags: o.spaceOwnerTags, createdAt: positive(o.createdAt, "createdAt") };
}

export function parseAssignment(raw: unknown): AccessAssignment {
  const o = exact(raw, ["v", "object", "tag", "writerOwner", "addedBy", "addedAt"]);
  if (o.v !== 1) throw new Error("expected v 1");
  const object = parseObject(o.object);
  if (typeof o.tag !== "string" || !TAG.test(o.tag)) throw new Error("tag: expected name or name:value");
  const writerOwner = personKey(o.writerOwner, "writerOwner");
  const addedBy = principal(o.addedBy);
  if (addedBy.kind === "person" && addedBy.id !== writerOwner) throw new Error("a person writer owns the assignment");
  return { v: 1, object, tag: o.tag, writerOwner, addedBy, addedAt: positive(o.addedAt, "addedAt") };
}

/** A grant is closed, never names tags or a bare channel, and a launch grant belongs to an agent (SPEC 9410). */
function parseGrant(raw: unknown): AccessBaseGrant {
  const o = exact(raw, ["source", "principal", "action", "which"]);
  const source = pick(o.source, ["standing", "launch"], "source");
  const who = principal(o.principal);
  if (source === "launch" && who.kind === "person") throw new Error("a launch grant belongs to an agent");
  const action = parseAction(o.action);
  const which = selector(o.which, "which");
  if ("tags" in which) throw new Error("which: a grant names no tags");
  if (!targetFits(action, which)) throw new Error(`which: a ${which.kind} selector does not fit the ${actionName(action)} action`);
  if (isCall(action) && "id" in which && (typeof which.id === "string" || !sameEndpoint(which.id, action.endpoint))) throw new Error("which: a call grant names the endpoint it calls");
  return { source, principal: who, action, which };
}

function parseInstance(raw: unknown): AccessInstance {
  const o = exact(raw, ["endpoint", "instanceId", "commands"]);
  if (typeof o.instanceId !== "string") throw new Error("instanceId: expected an instance ID");
  try { assertLifecycleToken(o.instanceId, "instanceId"); }
  catch (cause) { throw new Error("invalid instance ID", { cause }); }
  return { endpoint: endpointId(o.endpoint), instanceId: o.instanceId, commands: strings(o.commands, 0, 256, COMMAND, "commands") };
}

/** One registered contract for each `(endpoint, instanceId)`: two rows would be merged into a union of commands that no contract lists. */
function checkInstances(instances: readonly AccessInstance[]): void {
  const seen = new Set<string>();
  for (const item of instances) {
    const key = JSON.stringify([item.endpoint, item.instanceId]);
    if (seen.has(key)) throw new EpEnvelopeError("failed-precondition", `unreadable-instance: the instance ${item.instanceId} of ${item.endpoint[0]} is registered twice`);
    seen.add(key);
  }
}

function parseEntry(raw: unknown): AccessEntry {
  const o = exact(raw, ["kind", "id"]);
  if (o.kind === "person") return { kind: "person", id: personKey(o.id, "person key") };
  if (o.kind === "agent") return { kind: "agent", id: parseAgentUid(o.id) };
  throw new Error("a start chain entry is a person or an agent");
}

function parseChain(raw: unknown): readonly AccessEntry[] {
  if (!Array.isArray(raw)) throw new Error("startChain: expected an array");
  return Array.from(raw, parseEntry);
}

/** A live record carries its startChain. A retired record may have none and then holds nothing. */
function parseAgent(raw: unknown): AccessAgent {
  const o = exact(raw, ["agentUid", "owner", "active"], ["startChain"]);
  const { active } = o;
  if (typeof active !== "boolean") throw new Error("active: expected a boolean");
  const agentUid = parseAgentUid(o.agentUid);
  const owner = personKey(o.owner, "owner");
  const startChain = "startChain" in o ? parseChain(o.startChain) : undefined;
  if (active) {
    if (startChain === undefined) throw new Error("startChain: a live agent record carries one");
    return { agentUid, owner, active: true, startChain };
  }
  return startChain === undefined ? { agentUid, owner, active: false } : { agentUid, owner, active: false, startChain };
}

function parsePerson(raw: unknown): AccessPerson {
  const o = exact(raw, ["key", "active", "spaceOwner"]);
  if (typeof o.active !== "boolean") throw new Error("active: expected a boolean");
  if (typeof o.spaceOwner !== "boolean") throw new Error("spaceOwner: expected a boolean");
  return { key: personKey(o.key, "person key"), active: o.active, spaceOwner: o.spaceOwner };
}

function readAll<T>(kind: string, raws: readonly unknown[], parse: (raw: unknown) => T): T[] {
  return Array.from(raws, (raw, index) => {
    try { return parse(raw); }
    catch (cause) {
      throw new Error(`unreadable-${kind}: record ${index}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }
  });
}

function indexAssignments(assignments: readonly AccessAssignment[]): ReadonlyMap<string, readonly AccessAssignment[]> {
  const byObject = new Map<string, AccessAssignment[]>();
  for (const assignment of assignments) {
    const key = objectKey(assignment.object);
    byObject.set(key, [...(byObject.get(key) ?? []), assignment]);
  }
  return byObject;
}

function principalOf(object: Extract<AccessObject, { readonly kind: "person" | "agent" }>): AccessPrincipal {
  if (object.kind === "person") return { kind: "person", id: object.id };
  if (object.kind === "agent") return { kind: "agent", agentUid: object.id };
  return neitherKind(object);
}

function mustBeRecorded(records: Pick<Records, "people" | "agents">, who: AccessPrincipal, what: string): void {
  let recorded: boolean;
  if (who.kind === "person") recorded = records.people.has(who.id);
  else if (who.kind === "agent") recorded = records.agents.has(who.agentUid);
  else return neitherKind(who);
  if (!recorded) throw new Error(`${what} names a principal with no recorded membership or identity`);
}

/** A departed person and a retired agent stay recorded, so an exact person or agent nobody recorded is a corrupt record. */
function mustRecordRef(records: Pick<Records, "people" | "agents">, target: AccessSelector | AccessObject, what: string): void {
  if (!("id" in target)) return;
  const { id } = target;
  if (typeof id !== "string") return;
  if (target.kind === "person") mustBeRecorded(records, { kind: "person", id }, what);
  if (target.kind === "agent") mustBeRecorded(records, { kind: "agent", agentUid: id }, what);
}

function selectorChannels(selector: AccessSelector): string[] {
  if ("pattern" in selector) return [selector.pattern];
  return "id" in selector && selector.kind === "channel" && typeof selector.id === "string" ? [selector.id] : [];
}

const objectChannels = (object: AccessObject): string[] => (object.kind === "channel" ? [object.id] : []);

/** With the plugin route enabled, a channel ID or pattern that SPEC 7.1 says covers nothing is refused. */
export function deadChannel(records: Pick<Records, "pluginChannelsEnabled">, names: readonly string[]): string | undefined {
  if (!records.pluginChannelsEnabled) return undefined;
  for (const name of names) {
    try { classifyChannel(name); }
    catch { return `the channel ${name} covers nothing in a space with the plugin route enabled`; }
  }
  return undefined;
}

/** Owner reach limits an exact person and an exact agent grant, while an exact agent forbid names its target whatever the reach (SPEC 15.2 and 15.3). */
function whoInReach(records: Pick<Records, "agents">, rule: AccessRule): boolean {
  if (rule.reach !== "owner" || !("id" in rule.who)) return true;
  if (rule.effect === "may-not" && rule.who.kind === "agent" && typeof rule.who.id === "string") return true;
  return rule.who.kind === "agent" && typeof rule.who.id === "string" && records.agents.get(rule.who.id)?.owner === rule.authorOwner;
}

function checkRules(records: Pick<Records, "people" | "agents" | "pluginChannelsEnabled">, rules: readonly AccessRule[]): void {
  const seen = new Set<string>();
  for (const rule of rules) {
    const fail = (message: string): never => { throw new Error(`unreadable-rule: rule ${rule.id}: ${message}`); };
    if (seen.has(rule.id)) fail("the rule ID is stored twice");
    seen.add(rule.id);
    if (!records.people.has(rule.authorOwner)) fail("authorOwner has no recorded membership");
    if (rule.author.kind === "agent" && records.agents.get(rule.author.agentUid)?.owner !== rule.authorOwner) fail("the author agent is owned by someone else than authorOwner");
    const dead = deadChannel(records, selectorChannels(rule.which));
    if (dead !== undefined) fail(dead);
    if (!whoInReach(records, rule)) fail("an exact who lies outside the owner reach of the author owner");
    try {
      mustBeRecorded(records, rule.author, "author");
      mustRecordRef(records, rule.who, "who");
      mustRecordRef(records, rule.which, "which");
    } catch (cause) { fail(cause instanceof Error ? cause.message : String(cause)); }
  }
}

function checkGrants(records: Pick<Records, "people" | "agents" | "pluginChannelsEnabled">, grants: readonly AccessBaseGrant[]): void {
  grants.forEach((grant, index) => {
    const fail = (message: string): never => { throw new Error(`unreadable-grant: record ${index}: ${message}`); };
    try {
      mustBeRecorded(records, grant.principal, "principal");
      mustRecordRef(records, grant.which, "which");
    } catch (cause) { fail(cause instanceof Error ? cause.message : String(cause)); }
    const dead = deadChannel(records, selectorChannels(grant.which));
    if (dead !== undefined) fail(dead);
  });
}

function checkAssignments(records: Pick<Records, "people" | "agents" | "pluginChannelsEnabled">, assignments: readonly AccessAssignment[]): void {
  const seen = new Set<string>();
  for (const assignment of assignments) {
    const key = JSON.stringify([objectKey(assignment.object), assignment.tag, assignment.writerOwner]);
    const fail = (message: string): never => { throw new Error(`unreadable-assignment: ${key}: ${message}`); };
    if (seen.has(key)) fail("the assignment key is stored twice");
    seen.add(key);
    if (!records.people.has(assignment.writerOwner)) fail("writerOwner has no recorded membership");
    if (assignment.addedBy.kind === "agent" && records.agents.get(assignment.addedBy.agentUid)?.owner !== assignment.writerOwner) fail("the writer agent is owned by someone else than writerOwner");
    const dead = deadChannel(records, objectChannels(assignment.object));
    if (dead !== undefined) fail(dead);
    try {
      mustBeRecorded(records, assignment.addedBy, "addedBy");
      mustRecordRef(records, assignment.object, "object");
    } catch (cause) { fail(cause instanceof Error ? cause.message : String(cause)); }
  }
}

const sameEntry = (a: AccessEntry, b: AccessEntry): boolean => a.kind === b.kind && a.id === b.id;

/** A chain is [agent, ...that agent's chain] behind an agent head, exactly [person] behind a person head, and [] without a starter. */
function derivedFrom(chain: readonly AccessEntry[], agents: ReadonlyMap<string, AccessAgent>): boolean {
  const [head, ...tail] = chain;
  if (head === undefined) return true;
  if (head.kind === "person") return tail.length === 0;
  const recorded = agents.get(head.id)?.startChain;
  return recorded !== undefined && recorded.length === tail.length && recorded.every((entry, i) => sameEntry(entry, tail[i]));
}

/** A chain names only recorded entities, each once, a person only last, never the agent itself. */
function checkEntries(self: AccessAgent, chain: readonly AccessEntry[], records: Pick<Records, "people" | "agents">, fail: (message: string) => never): void {
  chain.forEach((entry, i) => {
    if (entry.kind === "person" && i !== chain.length - 1) fail("a person is last in the start chain");
    if (entry.kind === "agent" && entry.id === self.agentUid) fail("the start chain names the agent itself");
    if (chain.findIndex(other => sameEntry(other, entry)) !== i) fail("the start chain repeats an entity");
    if (!(entry.kind === "person" ? records.people : records.agents).has(entry.id)) fail("the start chain names an entity nobody recorded");
  });
}

/** A start chain holds closed entries of recorded entities and is derived from its head's chain, which rules out every cycle. */
function checkAgents(agents: ReadonlyMap<string, AccessAgent>, people: ReadonlyMap<string, AccessPerson>, listed: number): void {
  if (agents.size !== listed) throw new Error("unreadable-agent: an agent identity is stored twice");
  for (const agent of agents.values()) {
    const fail = (message: string): never => { throw new Error(`unreadable-agent: ${agent.agentUid}: ${message}`); };
    if (!people.has(agent.owner)) fail("owner has no recorded membership");
    if (agent.startChain === undefined) continue;
    checkEntries(agent, agent.startChain, { people, agents }, fail);
    if (!derivedFrom(agent.startChain, agents)) fail("the start chain is not its head followed by the head's own chain");
  }
}

const INPUT_LISTS = ["rules", "assignments", "people", "agents", "grants", "queries"] as const;
type InputList = (typeof INPUT_LISTS)[number];

type InputSnapshot = Record<InputList, readonly unknown[]> & { pluginChannelsEnabled: unknown; instances: readonly unknown[] };

/** The input is a closed object whose six lists are arrays, and whose registered instances are an array when present. The flag is optional here only so that a missing one gets its own refusal. */
export function readInput(raw: unknown): InputSnapshot {
  try {
    const o = exact(raw, INPUT_LISTS, ["pluginChannelsEnabled", "instances"]);
    const list = (name: InputList | "instances"): readonly unknown[] => {
      const value = o[name];
      if (!Array.isArray(value)) throw new Error(`${name}: expected an array`);
      return value;
    };
    return { rules: list("rules"), assignments: list("assignments"), people: list("people"), agents: list("agents"), grants: list("grants"), queries: list("queries"), pluginChannelsEnabled: o.pluginChannelsEnabled, instances: o.instances === undefined ? [] : list("instances") };
  } catch (cause) {
    throw new Error(`unreadable-input: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

export function readRecords(input: InputSnapshot): Records {
  if (typeof input.pluginChannelsEnabled !== "boolean") throw new Error("unreadable-input: pluginChannelsEnabled: expected a boolean");
  const listedPeople = readAll("person", input.people, parsePerson);
  const people = new Map(listedPeople.map((person): [string, typeof person] => [person.key, person]));
  if (people.size !== listedPeople.length) throw new Error("unreadable-person: a person key is stored twice");
  const listed = readAll("agent", input.agents, parseAgent);
  const agents = new Map(listed.map((agent): [string, typeof agent] => [agent.agentUid, agent]));
  checkAgents(agents, people, listed.length);
  const grants = readAll("grant", input.grants, parseGrant);
  const { pluginChannelsEnabled } = input;
  const instances = readAll("instance", input.instances, parseInstance);
  checkInstances(instances);
  const rules = readAll("rule", input.rules, parseRule);
  const assignments = readAll("assignment", input.assignments, parseAssignment);
  checkRules({ people, agents, pluginChannelsEnabled }, rules);
  checkAssignments({ people, agents, pluginChannelsEnabled }, assignments);
  checkGrants({ people, agents, pluginChannelsEnabled }, grants);
  return { rules, assignments: indexAssignments(assignments), people, agents, grants, instances, pluginChannelsEnabled };
}

/** The queries of the snapshot readInput took, each read in turn, an empty slot included. */
export function readQueries(records: Records, queries: readonly unknown[]): AccessQuery[] {
  return Array.from(queries, query => readQuery(records, query));
}

/** A query about a principal or object nobody recorded cannot be answered. */
function readQuery(records: Records, raw: unknown): AccessQuery {
  try {
    const q = exact(raw, ["subject", "action", "object"]);
    const subject = principal(q.subject);
    mustBeRecorded(records, subject, "subject");
    const action = parseAction(q.action);
    if (isCall(action) && action.call.length !== 1) throw new Error("a call query names one command");
    const object = parseObject(q.object);
    if (!targetFits(action, { kind: object.kind })) throw new Error(`a ${object.kind} object does not fit the ${actionName(action)} action`);
    if (isCall(action) && !(object.kind === "endpoint" && sameEndpoint(object.id, action.endpoint))) throw new Error("a call query names the endpoint it calls");
    if (object.kind === "person" || object.kind === "agent") mustBeRecorded(records, principalOf(object), "object");
    const dead = deadChannel(records, objectChannels(object));
    if (dead !== undefined) throw new Error(dead);
    return { subject, action, object };
  } catch (cause) {
    throw new Error(`unreadable-query: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}
