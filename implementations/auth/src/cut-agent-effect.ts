/**
 * A dormant, values-only cut comparison. It compares evaluator decisions and the rows before
 * credential placement. Credential byte budgets are outside this module. Nothing may be written,
 * revoked or evicted when this comparison refuses or is unsupported. Request rows are supplied
 * after lowering each side's forbids; this module cannot prove that they match that side's rules.
 */
import { channelInAllow, eventChannelPrincipal, patternCovers, patternsOverlap, subjectPatternCovers } from "@cotal-ai/core";
import { isCall } from "./access-call.js";
import { CLOSURE_LIMIT, relevantClosure, sourcesAt } from "./access-grants.js";
import {
  compileChannelRowsFromRecords, decideFromRecords,
  type AccessAction, type AccessBaseGrant, type AccessInput, type AccessObject, type AccessPrincipal,
  type AccessQuery, type AccessRule, type ChannelGap, type ChannelRows, type ChannelRowsResult,
} from "./access-evaluator.js";
import {
  channelNames, forbids, meetPattern, objectKey, ownerOf, principalKey, principalObject,
  readableBy, spawnerOf, type FixpointObserver, type Records,
} from "./access-match.js";
import { atomName } from "./access-rows.js";
import { readInput, readRecords } from "./access-records.js";
import { CUT_DETAIL_KINDS, CUT_REFUSALS, type CutRefusalReply } from "./cut-agent-contract.js";

export type CutRecords = Omit<AccessInput, "queries"> & { readonly observe?: FixpointObserver };

export type CutComparisonFacts = {
  readonly boundEndpoints: readonly (readonly [name: string, owner: string])[];
  readonly ownerActors: ReadonlyMap<string, readonly string[]>;
  readonly suppliedRows: {
    readonly before: ReadonlyMap<string, CutRequestRows>;
    readonly after: ReadonlyMap<string, CutRequestRows>;
  };
  readonly eventReadRows: {
    readonly before: ReadonlyMap<string, CutRequestRows>;
    readonly after: ReadonlyMap<string, CutRequestRows>;
  };
};

export type CutEffectInput = CutRecords & Omit<CutComparisonFacts, "suppliedRows" | "eventReadRows"> & {
  readonly rule: AccessRule;
  readonly suppliedRows: {
    readonly before: ReadonlyMap<string, CutRequestRows>;
    readonly after: ReadonlyMap<string, CutRequestRows>;
  };
  readonly eventReadRows: CutComparisonFacts["eventReadRows"];
};

export type CutFinding = {
  readonly principal: AccessPrincipal | "snapshot";
  readonly check: "snapshot" | "narrowing" | "exactness";
  readonly action?: AccessAction;
  readonly list?: keyof CutLoweredLists;
  readonly item: string;
};

export type CutRowSupplier = "capability" | AccessCall;

export type CutRequestAllow = {
  readonly subject: string;
  readonly suppliers: readonly CutRowSupplier[];
};

export type CutRequestRows = {
  readonly allow: readonly CutRequestAllow[];
  readonly deny: readonly string[];
};

export type CutLoweredLists = {
  readonly read: ChannelRows["read"];
  readonly post: ChannelRows["post"];
  readonly foreignPayloadRows: readonly string[];
  readonly ownEventRows: readonly string[];
  readonly eventActors: readonly string[];
  readonly requestRows: CutRequestRows;
  readonly eventReadRows: CutRequestRows;
};

export type CutChangedPrincipal = {
  readonly principal: AccessPrincipal;
  readonly change: "narrowed" | "decision-only";
  readonly readNarrowed: boolean;
  readonly lists: CutLoweredLists;
  readonly gaps: readonly ChannelGap[];
};

/**
 * `unsupported` means the per-principal pattern comparison was not completed. Nothing may be
 * written, revoked or evicted on that result. Its limit is not a credential's byte budget.
 */
export type CutEffectResult =
  | { readonly kind: "refused"; readonly reply: CutRefusalReply; readonly finding: CutFinding }
  | {
    readonly kind: "unsupported";
    readonly principal: AccessPrincipal;
    readonly action: "read" | "post" | "tags";
    readonly side: "R" | "R'" | "both together";
    readonly limit: number;
    readonly reply: CutRefusalReply;
  }
  | { readonly kind: "effect"; readonly changed: boolean; readonly principals: readonly CutChangedPrincipal[] };

type Prepared = {
  readonly records: Records;
  readonly principals: readonly AccessPrincipal[];
  readonly requestRows: ReadonlyMap<string, CutRequestRows>;
  readonly eventReadRows: ReadonlyMap<string, CutRequestRows>;
};
type Compiled = { readonly lists: CutLoweredLists; readonly gaps: readonly ChannelGap[] };
type DecisionPair = { readonly query: AccessQuery; readonly before: boolean; readonly after: boolean };
type ChannelSamples = { readonly action: "read" | "post" | "tags"; readonly names: readonly string[] };
type PrincipalComparison = {
  readonly principal: AccessPrincipal;
  readonly before: Compiled;
  readonly after: Compiled;
  readonly decisions: readonly DecisionPair[];
};

const sorted = (items: Iterable<string>): string[] => [...new Set(items)].sort();
const stablePrincipal = (principal: AccessPrincipal): string => principalKey(principal);
const stableObject = (object: AccessObject): string => JSON.stringify(object);
const stableAction = (action: AccessAction): string => typeof action === "string" ? action : JSON.stringify(action);
const stableQuery = (query: AccessQuery): string => `${stablePrincipal(query.subject)} ${stableAction(query.action)} ${stableObject(query.object)}`;

function refusal(row: "snapshotUnavailable" | "notNarrowing", message: string): CutRefusalReply {
  const spec = CUT_REFUSALS[row];
  return {
    v: 1,
    ok: false,
    error: {
      code: spec.code,
      message: `Nothing was stored: ${message}`,
      outcome: "not-executed",
      details: spec.clauses.map(clause => ({ kind: CUT_DETAIL_KINDS.refused, clause })),
    },
  };
}

const notNarrowing = (finding: CutFinding): CutEffectResult => ({
  kind: "refused",
  reply: refusal("notNarrowing", "the cut was not proved to remove access only"),
  finding,
});

function livePrincipals(records: Records): AccessPrincipal[] {
  const people = [...records.people.values()].filter(person => person.active)
    .map((person): AccessPrincipal => ({ kind: "person", id: person.key }));
  const agents = [...records.agents.values()].filter(agent => agent.active)
    .map((agent): AccessPrincipal => ({ kind: "agent", agentUid: agent.agentUid }));
  return [...people, ...agents].sort((a, b) => stablePrincipal(a).localeCompare(stablePrincipal(b)));
}

const endpointKey = (endpoint: readonly [string, string]): string => JSON.stringify(endpoint);

const validRequestSubject = (row: string): boolean => !row.split(".").slice(0, -1).includes(">");

function requestForm(subject: string): "one" | "all" | "inst" | "epj" | "epe" | undefined {
  const tokens = subject.split("."), epj = tokens.indexOf("epj");
  if (epj >= 0) return tokens[epj + 1] === undefined || tokens[epj + 2] === undefined ? undefined : "epj";
  if (tokens.includes("epe")) return "epe";
  const ep = tokens.indexOf("ep"), at = ep >= 0 ? (tokens[ep + 1] === "v1" ? ep + 2 : ep + 1) : -1;
  if (at < 0) return undefined;
  const form = tokens[at];
  if (form === "inst") return tokens[at + 1] !== undefined && tokens[at + 2] !== undefined && tokens[at + 3] !== undefined ? form : undefined;
  return (form === "one" || form === "all") && tokens[at + 1] !== undefined && tokens[at + 2] !== undefined ? form : undefined;
}

function checkFacts(records: Records, facts: CutComparisonFacts, requestRows: ReadonlyMap<string, CutRequestRows>, eventReadRows: ReadonlyMap<string, CutRequestRows>): void {
  const seen = new Set<string>();
  for (const endpoint of facts.boundEndpoints) {
    const key = endpointKey(endpoint);
    if (seen.has(key)) throw new Error(`the bound endpoint ${key} is listed twice`);
    if (!records.people.has(endpoint[1])) throw new Error(`the bound endpoint ${key} names an unrecorded owner`);
    seen.add(key);
  }
  for (const [owner, actors] of facts.ownerActors) {
    if (!Array.isArray(actors)) throw new Error("an owner actor entry is not a list");
    if (new Set(actors).size !== actors.length) throw new Error(`the actor list of ${owner} repeats an actor`);
  }
  const live = new Set(livePrincipals(records).map(principalKey));
  checkSuppliedMap("request", requestRows, live);
  checkSuppliedMap("event-read", eventReadRows, live);
}

function checkSuppliedMap(label: string, supplied: ReadonlyMap<string, CutRequestRows>, live: ReadonlySet<string>): void {
  if (!(typeof supplied.get === "function" && typeof supplied.keys === "function")) throw new Error(`the ${label} rows are not a map`);
  for (const key of live) if (!supplied.has(key)) throw new Error(`the ${label} rows of live principal ${key} were not read`);
  for (const key of supplied.keys()) if (!live.has(key)) throw new Error(`${label} rows name non-live principal ${key}`);
  for (const rows of supplied.values()) {
    if (!Array.isArray(rows.allow) || !Array.isArray(rows.deny)) throw new Error("a request row entry is not two lists");
    for (const row of rows.allow) {
      if (typeof row.subject !== "string") throw new Error("a request allow subject is not a string");
      if (!validRequestSubject(row.subject)) throw new Error("a request allow has a non-terminal >");
      if (label === "request" && requestForm(row.subject) === undefined) throw new Error(`the request allow ${row.subject} has no request form`);
      if (label === "event-read" && !row.subject.split(".").includes("epe")) throw new Error("an event-read row is not on epe");
      if (!Array.isArray(row.suppliers) || row.suppliers.length === 0) throw new Error(`a ${label} allow has no supplier`);
      for (const supplier of row.suppliers) {
        if (supplier !== "capability" && supplier.call.length !== 1) throw new Error(`a ${label} row call does not name one command`);
        if (supplier !== "capability" && !supplier.call.every(command => typeof command === "string"))
          throw new Error(`a ${label} row call has a malformed command`);
        if (supplier !== "capability" && label === "request" && requestForm(row.subject) !== "inst")
          throw new Error("a request call supplier is not on an instance row");
        if (supplier !== "capability" && label === "request" && !row.subject.split(".").includes(supplier.instanceId))
          throw new Error("a request call supplier names another instance than its row");
      }
    }
    if (!rows.deny.every(row => typeof row === "string" && validRequestSubject(row))) throw new Error("a request deny is malformed");
  }
}

function sortedSuppliedAllows(rows: readonly CutRequestAllow[]): CutRequestAllow[] {
  return [...rows].sort((a, b) => {
    const subject = a.subject.localeCompare(b.subject);
    return subject !== 0 ? subject : JSON.stringify(a.suppliers).localeCompare(JSON.stringify(b.suppliers));
  });
}

const supplierKey = (supplier: CutRowSupplier): string => supplier === "capability" ? supplier : JSON.stringify(supplier);

function normalizedSuppliers(suppliers: readonly CutRowSupplier[]): CutRowSupplier[] {
  const found = new Map<string, CutRowSupplier>();
  for (const supplier of suppliers) found.set(supplierKey(supplier), supplier);
  return [...found.values()].sort((a, b) => supplierKey(a).localeCompare(supplierKey(b)));
}

function normalizedSuppliedRows(rows: CutRequestRows): CutRequestRows {
  const bySubject = new Map<string, CutRowSupplier[]>();
  for (const row of rows.allow) bySubject.set(row.subject, [...(bySubject.get(row.subject) ?? []), ...row.suppliers]);
  return {
    allow: sortedSuppliedAllows([...bySubject].map(([subject, suppliers]) => ({ subject, suppliers: normalizedSuppliers(suppliers) }))),
    deny: sorted(rows.deny),
  };
}

function prepare(input: CutRecords, facts: CutComparisonFacts, side: "before" | "after"): Prepared {
  if (input.instances === undefined) throw new Error("the registered instance list was not read");
  if (facts.ownerActors === undefined) throw new Error("the owner actor map was not read");
  if (!Array.isArray(facts.boundEndpoints)) throw new Error("the bound endpoint list was not read");
  const requestRows = facts.suppliedRows?.[side];
  const eventReadRows = facts.eventReadRows?.[side];
  if (requestRows === undefined) throw new Error("the request row map was not read");
  if (eventReadRows === undefined) throw new Error("the event-read row map was not read");
  const { observe, ...stored } = input;
  const snapshot = readInput({ ...stored, queries: [] });
  const indexed = readRecords(snapshot);
  const records: Records = { ...indexed, ...(observe === undefined ? {} : { observe }) };
  checkFacts(records, facts, requestRows, eventReadRows);
  const principals = livePrincipals(records);
  for (const principal of principals) {
    const owner = ownerOf(records, principal);
    if (!facts.ownerActors.has(owner)) throw new Error(`the actor list of live principal owner ${owner} was not read`);
  }
  return { records, principals, requestRows, eventReadRows };
}

function snapshotRefusal(side: "R" | "R'", cause: unknown): CutEffectResult {
  const item = `${side}: ${cause instanceof Error ? cause.message : String(cause)}`;
  const finding: CutFinding = { principal: "snapshot", check: "snapshot", item };
  const row = side === "R" ? "snapshotUnavailable" : "notNarrowing";
  const message = side === "R" ? "the committed snapshot could not be read" : "the proposed snapshot could not be read";
  return { kind: "refused", reply: refusal(row, message), finding };
}

function rowsOf(result: ChannelRowsResult): { readonly compiled?: Compiled; readonly over?: number } {
  if (result.kind === "over-limit") return { over: result.limit };
  const rows = result.kind === "complete" ? result.rows : result.narrower;
  return {
    compiled: {
      lists: {
        read: rows.read,
        post: rows.post,
        foreignPayloadRows: [],
        ownEventRows: [],
        eventActors: rows.eventActors,
        requestRows: { allow: [], deny: [] },
        eventReadRows: { allow: [], deny: [] },
      },
      gaps: result.kind === "partial" ? result.unrepresentable : [],
    },
  };
}

function foreignPayload(records: Records, principal: AccessPrincipal, rows: ChannelRows["read"]): string[] {
  const own = ownerOf(records, principal);
  return sorted(rows.exact.filter(name => {
    const event = eventChannelPrincipal(name);
    return event !== null && event.owner !== own;
  }));
}

function ownEvents(records: Records, principal: AccessPrincipal, rows: ChannelRows): string[] {
  const owner = ownerOf(records, principal);
  const wide = `events.${owner}.*`;
  if (!rows.read.deny.some(deny => patternsOverlap(deny, wide, records.pluginChannelsEnabled))) return [wide];
  return rows.eventActors.map(actor => `events.${owner}.${actor}`).sort();
}

function compile(prepared: Prepared, principal: AccessPrincipal, facts: CutComparisonFacts): { readonly compiled?: Compiled; readonly over?: number } {
  const { records } = prepared;
  const actors = facts.ownerActors.get(ownerOf(records, principal));
  if (actors === undefined) throw new Error("the principal owner's actor list was not read");
  const base = rowsOf(compileChannelRowsFromRecords(records, actors, principal));
  if (base.compiled === undefined) return base;
  const rows = base.compiled.lists;
  return {
    compiled: {
      lists: enrichRows(records, principal, rows,
        prepared.requestRows.get(principalKey(principal)), prepared.eventReadRows.get(principalKey(principal))),
      gaps: base.compiled.gaps,
    },
  };
}

/** Foreign payload and own-event rows change with the read compile, so this one compile answers both. */
function enrichRows(records: Records, principal: AccessPrincipal, lists: CutLoweredLists, requestRows: CutRequestRows | undefined,
  eventReadRows: CutRequestRows | undefined): CutLoweredLists {
  if (requestRows === undefined || eventReadRows === undefined) throw new Error("the principal's supplied rows were not read");
  return {
    ...lists,
    foreignPayloadRows: foreignPayload(records, principal, lists.read),
    ownEventRows: ownEvents(records, principal, { read: lists.read, post: lists.post, eventActors: lists.eventActors }),
    requestRows: normalizedSuppliedRows(requestRows),
    eventReadRows: normalizedSuppliedRows(eventReadRows),
  };
}

function sameFacts(before: Records, after: Records): boolean {
  if (before.pluginChannelsEnabled !== after.pluginChannelsEnabled) return false;
  const instance = (records: Records): string[] => records.instances.map(item => JSON.stringify(item)).sort();
  return JSON.stringify(instance(before)) === JSON.stringify(instance(after));
}

function joinedClosure(left: readonly string[], right: readonly string[], plugin: boolean): string[] | undefined {
  const closure = sorted([...left, ...right]);
  for (let i = 0; i < closure.length; i++) for (let j = 0; j < i; j++) {
    const meet = meetPattern(closure[i] ?? "", closure[j] ?? "", plugin);
    if (meet !== undefined && !closure.includes(meet)) closure.push(meet);
    if (closure.length > CLOSURE_LIMIT) return undefined;
  }
  return closure.sort();
}

function freshToken(names: readonly string[], patterns: readonly string[]): string {
  const used = new Set([...names, ...patterns].flatMap(value => value.split(".")));
  for (let serial = 0; ; serial++) if (!used.has(`zcut${serial}`)) return `zcut${serial}`;
}

function sampleNames(names: readonly string[], closure: readonly string[], plugin: boolean): string[] {
  const fresh = freshToken(names, closure);
  const depth = Math.max(0, ...closure.map(pattern => pattern.split(".").length)) + 1;
  const atoms = closure.flatMap(pattern => {
    const name = atomName(pattern, closure, plugin, fresh, depth);
    return name === undefined ? [] : [name];
  });
  return sorted([...names, ...atoms]);
}

function channelSamples(before: Records, after: Records, principal: AccessPrincipal): CutEffectResult | ChannelSamples[] {
  const names = sorted([...channelNames(before), ...channelNames(after)]);
  const out: ChannelSamples[] = [];
  for (const action of ["read", "post", "tags"] as const) {
    const l = relevantClosure(before, principal, action);
    const r = relevantClosure(after, principal, action);
    if (l.kind === "over-limit" || r.kind === "over-limit") {
      const side = l.kind === "over-limit" && r.kind === "over-limit" ? "both together" : l.kind === "over-limit" ? "R" : "R'";
      return unsupported(principal, action, side);
    }
    const joined = joinedClosure(l.patterns, r.patterns, before.pluginChannelsEnabled);
    if (joined === undefined) return unsupported(principal, action, "both together");
    out.push({ action, names: sampleNames(names, joined, before.pluginChannelsEnabled) });
  }
  return out;
}

function unsupported(principal: AccessPrincipal, action: ChannelSamples["action"], side: "R" | "R'" | "both together"): CutEffectResult {
  return {
    kind: "unsupported",
    principal,
    action,
    side,
    limit: CLOSURE_LIMIT,
    reply: refusal("notNarrowing", "the cut comparison could not be completed within its per-principal pattern limit"),
  };
}

function objectQueries(principal: AccessPrincipal, records: Records, endpoints: readonly (readonly [string, string])[]): AccessQuery[] {
  const people = [...records.people.keys()].sort().map((id): AccessObject => ({ kind: "person", id }));
  const agents = [...records.agents.keys()].sort().map((id): AccessObject => ({ kind: "agent", id }));
  const eps = endpoints.filter(id => records.people.has(id[1])).map((id): AccessObject => ({ kind: "endpoint", id }));
  return [
    ...[...people, ...agents, ...eps].map((object): AccessQuery => ({ subject: principal, action: "tags", object })),
    ...[...people, ...agents].map((object): AccessQuery => ({ subject: principal, action: "access", object })),
  ];
}

function callQueries(principal: AccessPrincipal, records: Records): AccessQuery[] {
  return records.instances.flatMap(instance => instance.commands.map((command): AccessQuery => ({
    subject: principal,
    action: { call: [command], endpoint: instance.endpoint, instanceId: instance.instanceId },
    object: { kind: "endpoint", id: instance.endpoint },
  })));
}

function decisions(before: Prepared, after: Prepared, principal: AccessPrincipal, facts: CutComparisonFacts, samples: ChannelSamples[]): DecisionPair[] {
  const channel = samples.flatMap(sample => sample.names.map((name): AccessQuery => ({
    subject: principal, action: sample.action, object: { kind: "channel", id: name },
  })));
  const queries = new Map<string, AccessQuery>();
  for (const query of [
    ...channel,
    ...objectQueries(principal, before.records, facts.boundEndpoints),
    ...objectQueries(principal, after.records, facts.boundEndpoints),
    ...callQueries(principal, before.records),
    ...callQueries(principal, after.records),
  ]) queries.set(stableQuery(query), query);
  return [...queries.values()].sort((a, b) => stableQuery(a).localeCompare(stableQuery(b))).map(query => ({
    query,
    before: decideFromRecords(before.records, query).allowed,
    after: decideFromRecords(after.records, query).allowed,
  }));
}

function rowAllows(rows: ChannelRows["read"], name: string, plugin: boolean): boolean {
  const allowed = rows.exact.includes(name) || rows.literals.includes(name) || channelInAllow(rows.patterns, name, plugin);
  return allowed && !channelInAllow(rows.deny, name, plugin);
}

function closureOfRows(rows: ChannelRows["read"], plugin: boolean): string[] | undefined {
  return joinedClosure(rows.patterns, rows.deny, plugin);
}

function checkRowClosure(principal: AccessPrincipal, action: "read" | "post", side: "R" | "R'", rows: ChannelRows["read"], plugin: boolean): CutEffectResult | undefined {
  const closure = closureOfRows(rows, plugin);
  return closure === undefined ? unsupported(principal, action, side) : undefined;
}

function railNames(before: ChannelRows["read"], after: ChannelRows["read"], plugin: boolean): string[] {
  const names = sorted([...before.exact, ...before.literals, ...after.exact, ...after.literals]);
  const patterns = joinedClosure([...before.patterns, ...before.deny], [...after.patterns, ...after.deny], plugin);
  if (patterns === undefined) throw new Error("row closure passed the comparison limit after its limit check");
  return sampleNames(names, patterns, plugin);
}

const onPluginRail = (name: string): boolean => name.startsWith("ext.");

function railPart(rows: ChannelRows["read"], pluginRail: boolean): ChannelRows["read"] {
  const fits = (value: string): boolean => onPluginRail(value) === pluginRail;
  return {
    exact: rows.exact.filter(fits),
    literals: rows.literals.filter(fits),
    patterns: rows.patterns.filter(fits),
    deny: rows.deny.filter(fits),
  };
}

function routedDelta(before: ChannelRows["read"], after: ChannelRows["read"], plugin: boolean): { lost: boolean; gained: boolean } {
  if (!plugin) return channelDelta(before, after, false);
  const chat = channelDelta(railPart(before, false), railPart(after, false), true);
  const ext = channelDelta(railPart(before, true), railPart(after, true), true);
  return { lost: chat.lost || ext.lost, gained: chat.gained || ext.gained };
}

function channelDelta(before: ChannelRows["read"], after: ChannelRows["read"], plugin: boolean): { lost: boolean; gained: boolean } {
  let lost = false, gained = false;
  for (const name of railNames(before, after, plugin)) {
    const l = rowAllows(before, name, plugin), r = rowAllows(after, name, plugin);
    lost ||= l && !r;
    gained ||= !l && r;
  }
  return { lost, gained };
}

function rawAllows(rows: ChannelRows["read"], name: string, plugin: boolean): boolean {
  return rows.exact.includes(name) || rows.literals.includes(name) || channelInAllow(rows.patterns, name, plugin);
}

function allowNotCovered(before: ChannelRows["read"], after: ChannelRows["read"], plugin: boolean): string | undefined {
  const named = new Set([...before.exact, ...before.literals]);
  const literal = [...after.exact, ...after.literals].find(name => !named.has(name) && !channelInAllow(before.patterns, name, plugin));
  if (literal !== undefined) return literal;
  return after.patterns.find(pattern => !before.patterns.some(cap => patternCovers(cap, pattern, plugin)));
}

function denyCoverageFailure(before: ChannelRows["read"], after: ChannelRows["read"], plugin: boolean): string | undefined {
  const literals = sorted([...before.exact, ...before.literals, ...after.exact, ...after.literals]);
  const closure = joinedClosure([...before.deny, ...after.patterns], after.deny, plugin);
  if (closure === undefined) return "the deny comparison passed its pattern limit";
  for (const name of sampleNames(literals, closure, plugin)) {
    if (channelInAllow(before.deny, name, plugin) && rawAllows(after, name, plugin) && !channelInAllow(after.deny, name, plugin)) return name;
  }
  return undefined;
}

function exactAllowOverlapFailure(before: ChannelRows["read"], after: ChannelRows["read"], plugin: boolean): string | undefined {
  const afterAllows = [...after.exact, ...after.literals, ...after.patterns];
  for (const allow of afterAllows) for (const deny of before.deny) {
    const common = meetPattern(allow, deny, plugin);
    if (common === undefined) continue;
    const closure = joinedClosure([common], after.deny, plugin);
    if (closure === undefined) return common;
    const names = sampleNames([], closure, plugin);
    if (names.some(name => channelInAllow([common], name, plugin) && !channelInAllow(after.deny, name, plugin))) return common;
  }
  return undefined;
}

function setDelta(before: readonly string[], after: readonly string[]): { lost: boolean; gained: boolean } {
  const l = new Set(before), r = new Set(after);
  return { lost: [...l].some(item => !r.has(item)), gained: [...r].some(item => !l.has(item)) };
}

/** A request row covers only rows on its own request form. */
function requestAllowCovers(cap: string, row: string): boolean {
  return requestForm(cap) === requestForm(row) && subjectPatternCovers(cap, row);
}

function suppliedEffective(rows: CutRequestRows, subject: string): boolean {
  return rows.allow.some(allow => requestAllowCovers(allow.subject, subject))
    && !rows.deny.some(deny => subjectPatternCovers(deny, subject));
}

function suppliedClosure(rows: readonly string[]): string[] {
  if (!rows.every(validRequestSubject)) throw new Error("a request row has a non-terminal >");
  const closure = sorted(rows);
  for (let i = 0; i < closure.length; i++) for (let j = 0; j < i; j++) {
    if (requestForm(closure[i] ?? "") !== requestForm(closure[j] ?? "")) continue;
    const meet = meetPattern(closure[i] ?? "", closure[j] ?? "", false);
    if (meet !== undefined && !closure.includes(meet)) closure.push(meet);
  }
  return closure.sort();
}

const suppliedFresh = (patterns: readonly string[]): string => {
  const used = new Set(patterns.flatMap(pattern => pattern.split(".")));
  for (let serial = 0; ; serial++) if (!used.has(`zreq${serial}`)) return `zreq${serial}`;
};

function suppliedAtom(pattern: string, patterns: readonly string[]): string {
  const fresh = suppliedFresh(patterns);
  return pattern.split(".").flatMap(token => token === ">" ? [fresh, fresh] : [token === "*" ? fresh : token]).join(".");
}

function suppliedDepthSamples(pattern: string, patterns: readonly string[]): string[] {
  if (!pattern.endsWith(".>")) return [suppliedAtom(pattern, patterns)];
  const fresh = suppliedFresh(patterns), base = pattern.split(".").slice(0, -1);
  const depth = Math.max(1, ...patterns.map(item => item.split(".").length - base.length)) + 1;
  return Array.from({ length: depth }, (_, i) => [...base, ...Array<string>(i + 1).fill(fresh)].join("."));
}

function suppliedSamples(before: CutRequestRows, after: CutRequestRows): string[] {
  const patterns = suppliedClosure([
    ...before.allow.map(row => row.subject), ...before.deny,
    ...after.allow.map(row => row.subject), ...after.deny,
  ]);
  return sorted(patterns.flatMap(pattern => suppliedDepthSamples(pattern, patterns)));
}

function suppliedDelta(before: CutRequestRows, after: CutRequestRows): { lost: boolean; gained: boolean } {
  const subjects = sorted([
    ...suppliedSamples(before, after),
    ...before.allow.flatMap(row => suppliedDepthSamples(row.subject, before.allow.map(item => item.subject))),
    ...after.allow.flatMap(row => suppliedDepthSamples(row.subject, after.allow.map(item => item.subject))),
  ]);
  let lost = false, gained = false;
  for (const subject of subjects) {
    const left = suppliedEffective(before, subject), right = suppliedEffective(after, subject);
    lost ||= left && !right;
    gained ||= !left && right;
  }
  return { lost, gained };
}

const suppliedAllowsAt = (rows: CutRequestRows, subject: string): CutRequestAllow[] => rows.allow.filter(row => requestAllowCovers(row.subject, subject));

function listDeltas(before: CutLoweredLists, after: CutLoweredLists, plugin: boolean): Record<keyof CutLoweredLists, { lost: boolean; gained: boolean }> {
  return {
    read: routedDelta(before.read, after.read, plugin),
    post: routedDelta(before.post, after.post, plugin),
    foreignPayloadRows: setDelta(before.foreignPayloadRows, after.foreignPayloadRows),
    ownEventRows: channelDelta(
      { exact: [], literals: [], patterns: [...before.ownEventRows], deny: [] },
      { exact: [], literals: [], patterns: [...after.ownEventRows], deny: [] }, plugin),
    eventActors: setDelta(before.eventActors, after.eventActors),
    requestRows: suppliedDelta(before.requestRows, after.requestRows),
    eventReadRows: suppliedDelta(before.eventReadRows, after.eventReadRows),
  };
}

function accessLost(before: Records, after: Records, who: AccessPrincipal, query: AccessQuery): boolean {
  const known = who.kind === "person" ? before.people.has(who.id) && after.people.has(who.id) : before.agents.has(who.agentUid) && after.agents.has(who.agentUid);
  if (!known) return false;
  if ((query.action === "access" || query.action === "tags") && query.object.kind === "agent" && who.kind === "agent" && who.agentUid === query.object.id) return false;
  if (query.object.kind === "person" && !before.people.has(query.object.id)) return false;
  if (query.object.kind === "agent" && !before.agents.has(query.object.id)) return false;
  const q = { ...query, subject: who };
  return decideFromRecords(before, q).allowed && !decideFromRecords(after, q).allowed;
}

function grantCause(before: Records, after: Records, grant: AccessBaseGrant, query: AccessQuery): boolean {
  if (grant.source !== "launch") return false;
  const owner = query.subject.kind === "agent" ? { kind: "person" as const, id: ownerOf(before, query.subject) } : undefined;
  const spawner = spawnerOf(before, query.subject);
  return (owner !== undefined && accessLost(before, after, owner, query))
    || (spawner !== undefined && accessLost(before, after, spawner, query));
}

const sameGrant = (left: AccessBaseGrant, right: AccessBaseGrant): boolean => JSON.stringify(left) === JSON.stringify(right);

function conditionMatches(condition: string, tag: string): boolean {
  return condition.endsWith("*") ? tag.startsWith(condition.slice(0, -1)) : tag === condition;
}

function relevantTag(rule: AccessRule, side: "who" | "which", tag: string): boolean {
  const selector = rule[side];
  return "tags" in selector && selector.tags.some(condition => conditionMatches(condition, tag));
}

function tagWriters(records: Records, rule: AccessRule, query: AccessQuery): AccessPrincipal[] {
  const eligible = readableBy(records, rule);
  const subject = records.assignments.get(principalKey(query.subject)) ?? [];
  const object = records.assignments.get(objectKey(query.object)) ?? [];
  return [
    ...subject.filter(assignment => eligible(assignment)
      && (relevantTag(rule, "who", assignment.tag) || rule.same?.some(name => assignment.tag.startsWith(`${name}:`)) === true)),
    ...object.filter(assignment => eligible(assignment)
      && (relevantTag(rule, "which", assignment.tag) || rule.same?.some(name => assignment.tag.startsWith(`${name}:`)) === true)),
  ].map(assignment => assignment.addedBy);
}

function ruleCause(before: Records, after: Records, rule: AccessRule, query: AccessQuery): boolean {
  if (accessLost(before, after, rule.author, query)) return true;
  if (query.subject.kind === "agent") {
    const owner: AccessPrincipal = { kind: "person", id: ownerOf(before, query.subject) };
    if (accessLost(before, after, owner, query)) return true;
  }
  if (forbids(after, rule.author, "access", principalObject(query.subject))) return true;
  return tagWriters(before, rule, query).some(writer => accessLost(before, after, writer, query));
}

function capLoss(before: Records, after: Records, query: AccessQuery): boolean {
  const sources = sourcesAt(before, query.action, query.subject, query.object);
  if (sources.grants.length + sources.rules.length === 0) return false;
  const remaining = sourcesAt(after, query.action, query.subject, query.object);
  const stopped = sources.grants.every(grant => !remaining.grants.some(item => sameGrant(item, grant)))
    && sources.rules.every(rule => !remaining.rules.some(item => item.id === rule.id));
  const causes = sources.grants.filter(grant => !remaining.grants.some(item => sameGrant(item, grant)))
    .some(grant => grantCause(before, after, grant, query))
    || sources.rules.filter(rule => !remaining.rules.some(item => item.id === rule.id))
      .some(rule => ruleCause(before, after, rule, query));
  return stopped && causes;
}

function exactDecisionLoss(before: Records, after: Records, pair: DecisionPair): boolean {
  if (!pair.before || pair.after) return true;
  const { query } = pair;
  return forbids(after, query.subject, query.action, query.object) || capLoss(before, after, query);
}

function findingForDecision(principal: AccessPrincipal, check: CutFinding["check"], pair: DecisionPair): CutFinding {
  return { principal, check, action: pair.query.action, item: stableObject(pair.query.object) };
}

function compareOne(before: Prepared, after: Prepared, principal: AccessPrincipal, facts: CutComparisonFacts): CutEffectResult | PrincipalComparison {
  const samples = channelSamples(before.records, after.records, principal);
  if (!Array.isArray(samples)) return samples;
  const l = compile(before, principal, facts), r = compile(after, principal, facts);
  if (l.over !== undefined || r.over !== undefined) {
    const side = l.over !== undefined && r.over !== undefined ? "both together" : l.over !== undefined ? "R" : "R'";
    return unsupported(principal, "read", side);
  }
  if (l.compiled === undefined || r.compiled === undefined) throw new Error("a row compile returned neither rows nor a limit");
  for (const action of ["read", "post"] as const) {
    const left = checkRowClosure(principal, action, "R", l.compiled.lists[action], before.records.pluginChannelsEnabled);
    if (left !== undefined) return left;
    const right = checkRowClosure(principal, action, "R'", r.compiled.lists[action], before.records.pluginChannelsEnabled);
    if (right !== undefined) return right;
    const joined = joinedClosure(
      [...l.compiled.lists[action].patterns, ...l.compiled.lists[action].deny],
      [...r.compiled.lists[action].patterns, ...r.compiled.lists[action].deny],
      before.records.pluginChannelsEnabled,
    );
    if (joined === undefined) return unsupported(principal, action, "both together");
  }
  return { principal, before: l.compiled, after: r.compiled, decisions: decisions(before, after, principal, facts, samples) };
}

function narrowingFailure(comparison: PrincipalComparison, plugin: boolean): CutFinding | undefined {
  const gained = comparison.decisions.find(pair => !pair.before && pair.after);
  if (gained !== undefined) return findingForDecision(comparison.principal, "narrowing", gained);
  for (const list of ["read", "post"] as const) {
    const uncovered = allowNotCovered(comparison.before.lists[list], comparison.after.lists[list], plugin);
    if (uncovered !== undefined) return { principal: comparison.principal, check: "narrowing", list, item: uncovered };
    const deny = denyCoverageFailure(comparison.before.lists[list], comparison.after.lists[list], plugin);
    if (deny !== undefined) return { principal: comparison.principal, check: "narrowing", list, item: deny };
    const overlap = exactAllowOverlapFailure(comparison.before.lists[list], comparison.after.lists[list], plugin);
    if (overlap !== undefined) return { principal: comparison.principal, check: "narrowing", list, item: overlap };
  }
  const request = suppliedNarrowingFailure(comparison.before.lists.requestRows, comparison.after.lists.requestRows);
  if (request !== undefined) return { principal: comparison.principal, check: "narrowing", list: "requestRows", item: request };
  const eventRead = suppliedNarrowingFailure(comparison.before.lists.eventReadRows, comparison.after.lists.eventReadRows);
  if (eventRead !== undefined) return { principal: comparison.principal, check: "narrowing", list: "eventReadRows", item: eventRead };
  const deltas = listDeltas(comparison.before.lists, comparison.after.lists, plugin);
  for (const list of Object.keys(deltas) as (keyof CutLoweredLists)[])
    if (deltas[list].gained) return { principal: comparison.principal, check: "narrowing", list, item: "the effective set gained a subject" };
  return undefined;
}

function suppliedNarrowingFailure(before: CutRequestRows, after: CutRequestRows): string | undefined {
  for (const allow of after.allow) {
    const covered = before.allow.some(row => requestAllowCovers(row.subject, allow.subject));
    if (!covered) return allow.subject;
  }
  const uncovered = suppliedSamples(before, after).find(subject =>
    before.deny.some(deny => subjectPatternCovers(deny, subject)) && suppliedEffective(after, subject)
    && !after.deny.some(deny => subjectPatternCovers(deny, subject)));
  if (uncovered !== undefined) return uncovered;
  if (suppliedDelta(before, after).gained) return "the effective set gained a subject";
  return undefined;
}

function exactnessFailure(before: Records, after: Records, comparison: PrincipalComparison): CutFinding | undefined {
  const lost = comparison.decisions.find(pair => pair.before && !pair.after && !exactDecisionLoss(before, after, pair));
  if (lost !== undefined) return findingForDecision(comparison.principal, "exactness", lost);
  const deltas = listDeltas(comparison.before.lists, comparison.after.lists, before.pluginChannelsEnabled);
  const unexplained = (Object.keys(deltas) as (keyof CutLoweredLists)[]).find(list =>
    deltas[list].lost && !listLossExplained(before, after, comparison.principal, list, comparison));
  return unexplained === undefined ? undefined : {
    principal: comparison.principal,
    check: "exactness",
    list: unexplained,
    item: "the effective set lost a subject without a forbid or cap loss",
  };
}

function lossPair(before: Records, after: Records, principal: AccessPrincipal, action: "read" | "post", name: string): DecisionPair {
  const query: AccessQuery = { subject: principal, action, object: { kind: "channel", id: name } };
  return { query, before: decideFromRecords(before, query).allowed, after: decideFromRecords(after, query).allowed };
}

function channelLossExplained(
  before: Records,
  after: Records,
  principal: AccessPrincipal,
  action: "read" | "post",
  left: ChannelRows["read"],
  right: ChannelRows["read"],
): boolean {
  const lost = railNames(left, right, before.pluginChannelsEnabled).filter(name =>
    rowAllows(left, name, before.pluginChannelsEnabled) && !rowAllows(right, name, before.pluginChannelsEnabled));
  return lost.every(name => exactDecisionLoss(before, after, lossPair(before, after, principal, action, name)));
}

function payloadLossExplained(before: Records, after: Records, principal: AccessPrincipal, name: string): boolean {
  const query: AccessQuery = { subject: principal, action: "read", object: { kind: "channel", id: name } };
  if (forbids(after, principal, "read", query.object)) return true;
  const sources = sourcesAt(before, "read", principal, query.object);
  const grants = sources.grants.filter(grant => "id" in grant.which);
  const rules = sources.rules.filter(rule => "id" in rule.which && rule.same === undefined);
  return grants.length + rules.length > 0
    && grants.every(grant => grantCause(before, after, grant, query))
    && rules.every(rule => ruleCause(before, after, rule, query));
}

function suppliedLossExplained(
  before: Records,
  after: Records,
  principal: AccessPrincipal,
  subject: string,
  rows: CutRequestRows,
  afterRows: CutRequestRows,
): boolean {
  if (afterRows.deny.some(deny => subjectPatternCovers(deny, subject))) return true;
  const suppliers = suppliedAllowsAt(rows, subject);
  if (suppliers.length === 0) return false;
  const flattened = normalizedSuppliers(suppliers.flatMap(item => item.suppliers));
  if (flattened.includes("capability")) return false;
  const calls = flattened.filter((supplier): supplier is AccessCall => supplier !== "capability");
  const remaining = normalizedSuppliers(suppliedAllowsAt(afterRows, subject).flatMap(item => item.suppliers));
  const suppliesAfter = (supplier: CutRowSupplier): boolean => {
    if (supplier === "capability") return true;
    const query: AccessQuery = { subject: principal, action: supplier, object: { kind: "endpoint", id: supplier.endpoint } };
    return decideFromRecords(after, query).allowed;
  };
  if (calls.length === 0 || flattened.some(suppliesAfter) || remaining.some(suppliesAfter)) return false;
  return calls.some(call => {
    const query: AccessQuery = { subject: principal, action: call, object: { kind: "endpoint", id: call.endpoint } };
    return !decideFromRecords(after, query).allowed && capLoss(before, after, query);
  });
}

function listLossExplained(before: Records, after: Records, principal: AccessPrincipal, list: keyof CutLoweredLists, comparison: PrincipalComparison): boolean {
  if (list === "read" || list === "post")
    return channelLossExplained(before, after, principal, list, comparison.before.lists[list], comparison.after.lists[list]);
  if (list === "foreignPayloadRows")
    return comparison.before.lists.foreignPayloadRows.filter(name => !comparison.after.lists.foreignPayloadRows.includes(name))
      .every(name => payloadLossExplained(before, after, principal, name));
  if (list === "eventActors") return comparison.before.lists.eventActors.filter(actor => !comparison.after.lists.eventActors.includes(actor))
    .every(actor => exactDecisionLoss(before, after, lossPair(before, after, principal, "read", `events.${ownerOf(before, principal)}.${actor}`)));
  if (list === "ownEventRows") return comparison.before.lists.ownEventRows.filter(row => {
    const afterRows = comparison.after.lists.ownEventRows;
    return !afterRows.some(cap => patternCovers(cap, row, before.pluginChannelsEnabled));
  }).every(row => comparison.after.lists.read.deny.some(deny => patternsOverlap(deny, row, before.pluginChannelsEnabled)));
  if (list !== "requestRows" && list !== "eventReadRows") return false;
  const left = comparison.before.lists[list], right = comparison.after.lists[list];
  return suppliedSamples(left, right).filter(subject => suppliedEffective(left, subject) && !suppliedEffective(right, subject))
    .every(subject => suppliedLossExplained(before, after, principal, subject, left, right));
}

function changedPrincipal(comparison: PrincipalComparison, plugin: boolean): CutChangedPrincipal | undefined {
  const decisionChanged = comparison.decisions.some(pair => pair.before !== pair.after);
  const deltas = listDeltas(comparison.before.lists, comparison.after.lists, plugin);
  const listChanged = Object.values(deltas).some(delta => delta.lost || delta.gained);
  if (!decisionChanged && !listChanged) return undefined;
  const narrowed = Object.values(deltas).some(delta => delta.lost);
  const readDecisionLost = comparison.decisions.some(pair => pair.query.action === "read" && pair.before && !pair.after);
  const readNarrowed = readDecisionLost || deltas.read.lost || deltas.foreignPayloadRows.lost
    || deltas.ownEventRows.lost || deltas.eventActors.lost;
  // Event-read is a subscribe rail but does not trigger the retained channel-read steps.
  // History reader rows follow the same channel allows and denies, so they are not compared again.
  return {
    principal: comparison.principal,
    change: narrowed ? "narrowed" : "decision-only",
    readNarrowed,
    lists: comparison.after.lists,
    gaps: comparison.after.gaps,
  };
}

/** Compare two readable record sets. This function knows nothing about how the second set was made. */
export function compareSnapshots(beforeInput: CutRecords, afterInput: CutRecords, facts: CutComparisonFacts): CutEffectResult {
  let before: Prepared;
  try { before = prepare(beforeInput, facts, "before"); }
  catch (cause) { return snapshotRefusal("R", cause); }
  let after: Prepared;
  try { after = prepare(afterInput, facts, "after"); }
  catch (cause) { return snapshotRefusal("R'", cause); }
  if (!sameFacts(before.records, after.records)) return snapshotRefusal("R'", new Error("the comparison facts differ between snapshots"));
  const sameKeys = (left: ReadonlyMap<string, unknown>, right: ReadonlyMap<string, unknown>): boolean =>
    left.size === right.size && [...left.keys()].every(key => right.has(key));
  if (!sameKeys(before.records.people, after.records.people) || !sameKeys(before.records.agents, after.records.agents))
    return snapshotRefusal("R'", new Error("the principals differ between snapshots"));
  const principals = new Map<string, AccessPrincipal>();
  for (const principal of [...before.principals, ...after.principals]) principals.set(stablePrincipal(principal), principal);
  const comparisons: PrincipalComparison[] = [];
  for (const principal of [...principals.values()].sort((a, b) => stablePrincipal(a).localeCompare(stablePrincipal(b)))) {
    const result = compareOne(before, after, principal, facts);
    if ("kind" in result) return result;
    comparisons.push(result);
  }
  for (const comparison of comparisons) {
    const failure = narrowingFailure(comparison, before.records.pluginChannelsEnabled);
    if (failure !== undefined) return notNarrowing(failure);
  }
  for (const comparison of comparisons) {
    const failure = exactnessFailure(before.records, after.records, comparison);
    if (failure !== undefined) return notNarrowing(failure);
  }
  const changed = comparisons.flatMap(comparison => {
    const item = changedPrincipal(comparison, before.records.pluginChannelsEnabled);
    return item === undefined ? [] : [item];
  });
  return { kind: "effect", changed: changed.length > 0, principals: changed };
}

/** Build R' by appending the cut's forbid, then compare it with the committed R. */
export function cutEffect(input: CutEffectInput): CutEffectResult {
  const { rule, boundEndpoints, ownerActors, suppliedRows, eventReadRows, ...before } = input;
  const after: CutRecords = { ...before, rules: [...before.rules, rule] };
  if (suppliedRows === undefined || eventReadRows === undefined) return snapshotRefusal("R", new Error("the supplied row maps were not read"));
  return compareSnapshots(before, after, { boundEndpoints, ownerActors, suppliedRows, eventReadRows });
}
