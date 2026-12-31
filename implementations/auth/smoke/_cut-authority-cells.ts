import { createHash } from "node:crypto";
import { canonicalJson } from "@cotal-ai/core";
import { evaluateAccess, type AccessAction, type AccessAgent, type AccessBaseGrant, type AccessObject, type AccessRule, type AccessSelector } from "../src/access-evaluator.js";
import { authorizeCutAgent, type CutAgentAuthorityInput, type CutAgentAuthorityResult, type CutCaller, type CutEntity } from "../src/cut-agent-authority.js";
import { changeKey, commitCut, intentKey, ownerKey, receiptKey, reservationKey, type PolicyHeadState } from "../src/channel-tag-policy-head.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import { parseRule } from "../src/access-records.js";
import { encodePolicyRecord, type CutAudit } from "../src/policy-records.js";
import { emptyRecords, fixtureRecords, INCARNATION, policyChangeFixture, type TestRequest } from "./_policy-change-fixture.js";

export type CutAuthorityCheck = { eq(label: string, actual: unknown, expected: unknown): void; ok(label: string, condition: boolean): void };

const SPACE = "cutauthorityspace", CREATED = 1_700_000_000_000;
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";
function token(prefix: string, n: number): string {
  let body = "", rest = n + 1000;
  do { body = ALPHABET[rest % 32] + body; rest = Math.floor(rest / 32); } while (rest > 0);
  return prefix + body.padStart(26, "a");
}
const person = (n: number): string => token("u_", n);
const agent = (n: number): string => token("ag_", n);
const hex = (n: number, width = 32): string => n.toString(16).padStart(width, "0");
const OWNER = person(1), OTHER = person(2), SPACE_OWNER = person(3), CHAIN_PERSON = person(4), DEPARTED = person(5);
const T = agent(1), CHAIN_AGENT = agent(2), OUTSIDE = agent(3), CHILD = agent(4), REF_AGENT = agent(5);
const caller = (entity: CutEntity, currentLink = true): CutCaller => ({ entity, currentLink });
const personEntity = (id: string): { readonly kind: "person"; readonly id: string } => ({ kind: "person", id });
const personCaller = (id: string): CutCaller => caller({ kind: "person", id });
const agentCaller = (id: string, currentLink = true): CutCaller => caller({ kind: "agent", id }, currentLink);
const body = (extra: Record<string, unknown> = {}) => ({ requestId: "req-1", agent: T, action: "read", which: { kind: "channel", id: "work.pay" }, ...extra });
const emptyCut = (): PolicyHeadState => ({ start: { changeId: "f".repeat(32), done: true }, forbidWrite: true, reservations: {}, intents: {}, changes: {} });
const { documents, nextToken, keep, reservationRow, intentRow, reserve, install } = policyChangeFixture(SPACE);
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

type World = {
  head: RegistrationHead;
  agents: AccessAgent[];
  grants: AccessBaseGrant[];
  caller?: CutCaller;
  raw: unknown;
  plugin: boolean;
  bound: (readonly [string, string])[];
};

function headOf(extra: Record<string, unknown> = {}): RegistrationHead {
  const members = Object.fromEntries([OWNER, OTHER, SPACE_OWNER, CHAIN_PERSON, DEPARTED].map((id, i) => [ownerKey(id), id === DEPARTED ? null : `interval-${i}`]));
  const raw = { v: 1, space: SPACE, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 5, members,
    agents: {}, registrations: {}, fence: 0, incarnation: INCARNATION, policy: { v: 1, revision: "5", assignments: [] }, owners: { [ownerKey(SPACE_OWNER)]: true }, cut: emptyCut(), ...extra };
  const decoded = decodeRegistrationHead(bytes(raw), SPACE, 1);
  if (decoded === undefined) throw new Error("the authority fixture head does not decode");
  return decoded.head;
}

function world(): World {
  return {
    head: headOf(), raw: body(), caller: personCaller(SPACE_OWNER), plugin: false, bound: [["billing", OWNER]], grants: [],
    agents: [
      { agentUid: T, owner: OWNER, active: true, startChain: [{ kind: "agent", id: CHAIN_AGENT }, { kind: "person", id: CHAIN_PERSON }] },
      { agentUid: CHAIN_AGENT, owner: OTHER, active: true, startChain: [{ kind: "person", id: CHAIN_PERSON }] },
      { agentUid: OUTSIDE, owner: OWNER, active: true, startChain: [] },
      { agentUid: CHILD, owner: OTHER, active: true, startChain: [{ kind: "agent", id: T }, { kind: "agent", id: CHAIN_AGENT }, { kind: "person", id: CHAIN_PERSON }] },
      { agentUid: REF_AGENT, owner: OTHER, active: true, startChain: [] },
    ],
  };
}

function input(w: World, extra: Partial<CutAgentAuthorityInput> = {}): CutAgentAuthorityInput {
  return { raw: w.raw, head: w.head, records: fixtureRecords(w.head, documents), assignments: [], agents: w.agents, grants: w.grants, pluginChannelsEnabled: w.plugin,
    boundEndpoints: w.bound, ruleId: hex(9), now: CREATED, ...extra,
    ...(Object.hasOwn(extra, "caller") ? { caller: extra.caller } : { caller: w.caller }) };
}

const result = (w: World, extra: Partial<CutAgentAuthorityInput> = {}): CutAgentAuthorityResult => authorizeCutAgent(input(w, extra));
function answer(value: CutAgentAuthorityResult): string {
  return value.status === "refused" ? `${value.reply.error.code} ${value.reply.error.details.map(detail => String(detail.clause)).filter(v => v !== "undefined").join("+")}` : value.status;
}
const refusalError = (value: CutAgentAuthorityResult): unknown => value.status === "refused" ? value.reply.error : undefined;
const conflictError = () => ({ code: "conflict", message: "Nothing was stored: the same caller and requestId name another input", outcome: "not-executed",
  details: [{ kind: "ai.cotal.access.refused", clause: "15.2" }, { kind: "ai.cotal.access.request-conflict" }] });
const admitted = (value: CutAgentAuthorityResult): Extract<CutAgentAuthorityResult, { status: "admitted" }> => {
  if (value.status !== "admitted") throw new Error(`expected admitted, got ${value.status}`);
  return value;
};
const serial = (value: CutAgentAuthorityResult): string => value.status === "refused" ? JSON.stringify(value.reply) : value.status;
const message = (value: CutAgentAuthorityResult): string => value.status === "refused" ? value.reply.error.message : value.status;
const addAccess = (w: World, id: string): void => { w.grants.push({ source: "standing", principal: { kind: "person", id }, action: "access", which: { kind: "agent", id: T } }); };
const addAgentAccess = (w: World, id: string): void => { w.grants.push({ source: "standing", principal: { kind: "agent", agentUid: id }, action: "access", which: { kind: "agent", id: T } }); };
const withoutTarget = (agents: AccessAgent[]): AccessAgent[] => agents.filter(value => value.agentUid !== T && value.agentUid !== CHILD);
function setTargetChain(w: World, startChain: Extract<AccessAgent, { active: true }>["startChain"]): void {
  w.agents = w.agents.map(value => value.agentUid === T ? { ...value, startChain } : value.agentUid === CHILD ? { ...value, startChain: [{ kind: "agent", id: T }, ...startChain] } : value);
}
const unreadableGrant = (): AccessBaseGrant => ({ source: "standing", principal: { kind: "person", id: person(99) }, action: "access", which: { kind: "agent", id: T } });
function retiredAgent(record: AccessAgent): AccessAgent {
  return { agentUid: record.agentUid, owner: record.owner, active: false, ...(record.startChain === undefined ? {} : { startChain: record.startChain }) };
}

function orderCell(ck: CutAuthorityCheck): void {
  const w = world();
  const first = result(w, { raw: body({ agent: "alias", which: { kind: "channel", id: "ext" } }), pluginChannelsEnabled: true });
  const second = result(w, { raw: body({ which: { kind: "channel", id: "ext" } }), pluginChannelsEnabled: true });
  ck.ok("A1 body before plugin: malformed and dead gives the malformed-body reason", first.status === "refused" && first.reply.error.message.includes("Expected an agent ID with ag_ and 26 lowercase base32 characters"));
  ck.ok("A1 body/plugin control: fixing the body gives the dead-channel reason", second.status === "refused" && second.reply.error.message.includes("covers nothing"));
  ck.eq("A1 plugin before snapshot: dead and unreadable is bad-request", answer(result(w, { raw: body({ which: { kind: "channel", id: "ext" } }), pluginChannelsEnabled: true, grants: [unreadableGrant()] })), "bad-request 15.1");
  ck.eq("A1 plugin/snapshot control: fixing only the channel reaches unavailable with the plugin route still on", answer(result(w, { pluginChannelsEnabled: true, grants: [unreadableGrant()] })), "unavailable 15.3");
  ck.eq("A1 unimplemented action precedes an unreadable snapshot", answer(result(w, { raw: body({ action: "see", which: { kind: "endpoint", id: ["billing", OWNER] } }), grants: [unreadableGrant()] })), "unimplemented 15.1");
  ck.eq("A1 unimplemented/snapshot control: read reaches unavailable", answer(result(w, { grants: [unreadableGrant()] })), "unavailable 15.3");
  const disabled = withoutCut();
  ck.eq("A1 disabled space precedes a dead plugin channel", answer(result(w, { head: disabled, raw: body({ which: { kind: "channel", id: "ext" } }), pluginChannelsEnabled: true })), "failed-precondition 15");
  ck.eq("A1 space/dead-channel control: enabling the space reaches bad-request", answer(result(w, { raw: body({ which: { kind: "channel", id: "ext" } }), pluginChannelsEnabled: true })), "bad-request 15.1");
  ck.eq("A1 snapshot before caller: unreadable with no caller is unavailable", answer(result(w, { grants: [unreadableGrant()], caller: undefined })), "unavailable 15.3");
  ck.eq("A1 snapshot/caller control: fixing the snapshot reaches no acting entity", answer(result(w, { caller: undefined })), "permission-denied 15.1");
  const retired = result(w, { caller: personCaller(DEPARTED) }), noRoute = result(w, { caller: personCaller(OTHER) });
  ck.ok("A1 caller before route: departed caller and no route gives the retired-caller reason", answer(retired) === "permission-denied 15.2" && message(retired).includes("no active membership"));
  ck.ok("A1 caller/route control: an active member without a route reaches the distinct no-route reason", answer(noRoute) === "permission-denied 15.2" && message(noRoute).includes("no route that may cut the target"));
  const replay = stored(w, personCaller(SPACE_OWNER));
  const lostRoute = { ...replay, head: { ...replay.head, owners: {} } };
  ck.eq("A1 route before receipt: the same caller after losing space ownership gets the no-route answer, not a replay", serial(result(lostRoute)), serial(noRoute));
  ck.eq("A1 route before receipt: the same caller and changed body after losing space ownership gets the no-route answer, not a conflict", serial(result(lostRoute, { raw: body({ which: { kind: "channel", id: "other" } }) })), serial(noRoute));
  const key = receiptKey({ kind: "person", id: SPACE_OWNER }, "req-1"), savedReceipt = fixtureRecords(replay.head, documents).receipts.get(key);
  ck.eq("A1 route/receipt control: restoring the same caller's space ownership replays the stored receipt", result(replay), { status: "replay", receipt: savedReceipt });
  ck.eq("A1 route/receipt control: restoring the same caller's space ownership exposes the whole conflict error",
    refusalError(result(replay, { raw: body({ which: { kind: "channel", id: "other" } }) })), conflictError());
  const pendingBase = world(), pending = opened(pendingBase, personCaller(SPACE_OWNER)); pending.agents = withoutTarget(pending.agents);
  ck.eq("A1 receipt before target: open intent for absent T returns its receipt key", result(pending), { status: "in-progress", receiptKey: key });
  const absent = world(); absent.agents = withoutTarget(absent.agents);
  ck.eq("A1 receipt/target control: removing intent reaches not-found", answer(result(absent)), "not-found 15.1");
  const reference = world(); reference.raw = body({ which: { kind: "agent", id: agent(99) }, action: "access" });
  ck.eq("A1 target before reference: revoked T masks the missing reference", answer(result(reference, { agents: reference.agents.map(a => a.agentUid === T ? retiredAgent(a) : a) })), "failed-precondition 15.1");
  ck.eq("A1 target/reference control: live T reaches missing reference", answer(result(reference)), "not-found 15.1");
}

function routesCell(ck: CutAuthorityCheck): void {
  const cases: readonly (readonly [string, CutCaller, (w: World) => void])[] = [
    ["space-owner route", personCaller(SPACE_OWNER), () => undefined],
    ["person chain route", personCaller(CHAIN_PERSON), () => undefined],
    ["agent chain route", agentCaller(CHAIN_AGENT), () => undefined],
    ["owner access route", personCaller(OWNER), w => addAccess(w, OWNER)],
  ];
  for (const [label, who, prepare] of cases) { const w = world(); w.caller = who; prepare(w); ck.eq(`A2 ${label} admits`, answer(result(w)), "admitted"); }
  const noRoute = world(); noRoute.caller = personCaller(OTHER);
  const refusal = serial(result(noRoute));
  ck.eq("A2 no-route person is refused", answer(result(noRoute)), "permission-denied 15.2");
  setTargetChain(noRoute, [{ kind: "person", id: OTHER }]);
  ck.eq("A2 no-route person control admits after being recorded in T's chain", answer(result(noRoute)), "admitted");
  // Another route for T or for what T started would need an invalid start chain today. These two show the refusal, not the check that gives it.
  const self = world(); self.caller = agentCaller(T);
  ck.eq("A2 T itself gets the whole no-route refusal", serial(result(self)), refusal);
  self.caller = agentCaller(CHAIN_AGENT);
  ck.eq("A2 T itself control uses an agent already in T's chain", answer(result(self)), "admitted");
  const descendant = world(); descendant.caller = agentCaller(CHILD);
  ck.eq("A2 T's descendant gets the whole no-route refusal", serial(result(descendant)), refusal);
  descendant.caller = agentCaller(CHAIN_AGENT);
  ck.eq("A2 T's descendant control uses an agent already in T's chain", answer(result(descendant)), "admitted");
  const outside = world(); outside.caller = agentCaller(OUTSIDE); addAgentAccess(outside, OUTSIDE);
  ck.eq("A2 owner agent outside T's chain is refused even with access over T", answer(result(outside)), "permission-denied 15.2");
  outside.caller = agentCaller(CHAIN_AGENT);
  ck.eq("A2 outside owner agent control uses an agent already in T's chain", answer(result(outside)), "admitted");
  const owner = world(); owner.caller = personCaller(OWNER);
  // A stored rule names one agent as who, so no head can hold an access forbid on a person; these cases test the ordinary owner and independent chain routes instead.
  ck.eq("A2 T's owner without access over T is refused", answer(result(owner)), "permission-denied 15.2");
  addAccess(owner, OWNER);
  ck.eq("A2 T's owner with access over T is admitted", answer(result(owner)), "admitted");
  const ownerInChain = world(); ownerInChain.caller = personCaller(OWNER); setTargetChain(ownerInChain, [{ kind: "person", id: OWNER }]);
  ck.eq("A2 T's owner without access over T is admitted independently by the chain route", answer(result(ownerInChain)), "admitted");
  const left = world(); left.caller = personCaller(DEPARTED); setTargetChain(left, [{ kind: "person", id: DEPARTED }]);
  const departed = result(left);
  ck.ok("A2 departed chain member is retired", answer(departed) === "permission-denied 15.2" && message(departed).includes("no active membership"));
  left.head = headOf({ members: Object.fromEntries([OWNER, OTHER, SPACE_OWNER, CHAIN_PERSON, DEPARTED].map((id, i) => [ownerKey(id), `interval-${i}`])) });
  ck.eq("A2 readmitted chain member uses the chain route", answer(result(left)), "admitted");
  const stale = world(); stale.caller = agentCaller(CHAIN_AGENT, false);
  const old = result(stale);
  ck.ok("A2 chain agent at an old lifecycle is retired", answer(old) === "permission-denied 15.2" && message(old).includes("no live identity at its current link"));
  stale.caller = agentCaller(CHAIN_AGENT, true);
  ck.eq("A2 chain agent at its current lifecycle uses the chain route", answer(result(stale)), "admitted");
  const retired = (withChain: boolean, who: CutCaller): string => {
    const w = world();
    // An agent T started needs T's recorded chain to be readable, so T has none here.
    w.agents = w.agents.filter(value => value.agentUid !== CHILD)
      .map(value => value.agentUid !== T ? value : withChain ? retiredAgent(value) : { agentUid: T, owner: OWNER, active: false });
    return answer(result(w, { caller: who }));
  };
  ck.eq("A2 a retired target recorded without its chain gives a chain caller no route", retired(false, personCaller(CHAIN_PERSON)), "permission-denied 15.2");
  ck.eq("A2 the space owner still sees that target as revoked", retired(false, personCaller(SPACE_OWNER)), "failed-precondition 15.1");
  ck.eq("A2 retired target control: the recorded chain gives the chain caller its route", retired(true, personCaller(CHAIN_PERSON)), "failed-precondition 15.1");
}

function oneRefusalCell(ck: CutAuthorityCheck): void {
  const values: string[] = [];
  for (const state of ["live", "revoked", "absent", "self", "descendant"] as const) {
    const w = world(); w.caller = personCaller(OTHER);
    if (state === "revoked") w.agents = w.agents.map(a => a.agentUid === T ? retiredAgent(a) : a);
    if (state === "absent") w.agents = withoutTarget(w.agents);
    if (state === "self") w.caller = agentCaller(T);
    if (state === "descendant") w.caller = agentCaller(CHILD);
    values.push(serial(result(w)));
  }
  ck.eq("A3 all hidden target states have one byte-identical route refusal", new Set(values).size, 1);
  ck.eq("A3 the shared route refusal is permission-denied 15.2", answer(result({ ...world(), caller: personCaller(OTHER) })), "permission-denied 15.2");
  const controls = [world(), world(), world()];
  controls[1].agents = controls[1].agents.map(a => a.agentUid === T ? retiredAgent(a) : a);
  controls[2].agents = withoutTarget(controls[2].agents);
  ck.eq("A3 space-owner control sees live, revoked and absent as distinct answers", controls.map(w => answer(result(w))), ["admitted", "failed-precondition 15.1", "not-found 15.1"]);
}

function digest(raw: unknown): string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("body fixture");
  return createHash("sha256").update(canonicalJson(Object.fromEntries(Object.entries(raw).filter(([key]) => key !== "requestId")))).digest("hex");
}
const entityOf = (who: CutCaller): CutEntity => who.entity;
function admittedRule(base: World, who: CutCaller, request: unknown): AccessRule {
  const w = { ...base, raw: request, caller: who, grants: [...base.grants] };
  if (who.entity.kind === "person" && who.entity.id === OWNER) addAccess(w, OWNER);
  return admitted(result(w, { ruleId: hex(40) })).rule;
}
function audit(value: AccessRule, writer: CutEntity): CutAudit {
  return { v: 1, seq: 1, op: "write", writer, at: CREATED + 1, before: null, after: value };
}
function requestFor(value: AccessRule, who: CutCaller, requestId = "req-1"): TestRequest {
  const altered = [{ kind: "agent", id: T }] as const;
  return { changeId: value.id, attempt: "attempt-1", receiptKey: receiptKey(entityOf(who), requestId), base: "5", change: { kind: "cut", rule: value }, altered, reach: altered, unresolved: [] };
}
function reserved(base: World, who: CutCaller): World { return { ...base, caller: who, head: keep(reserve(base.head, requestFor(admittedRule(base, who, base.raw), who))) }; }
function open(base: World, request: TestRequest): RegistrationHead { return keep(install(keep(reserve(base.head, request)), request)); }
function opened(base: World, who: CutCaller): World { return { ...base, caller: who, head: open(base, requestFor(admittedRule(base, who, base.raw), who)) }; }
function stored(base: World, who: CutCaller, raw = base.raw): World {
  const value = admittedRule(base, who, raw), requestId = typeof raw === "object" && raw !== null && "requestId" in raw ? String(raw.requestId) : "req-1";
  const request = requestFor(value, who, requestId);
  const receipt = { v: 1, caller: entityOf(who), requestId, inputDigest: digest(raw), target: T, ruleId: value.id, revision: "6", changed: true, affected: 1, at: CREATED + 2 };
  return { ...base, raw, caller: who, head: keep(commitCut(open(base, request), documents, { attempt: request.attempt, changeId: value.id, rule: value,
    audit: audit(value, entityOf(who)), receipt, altered: request.altered, obligations: [], decisions: [], token: nextToken() }, emptyRecords())) };
}

/** An attempt that has reserved its change and stored no intent yet is already in progress for its caller, and for nobody else. */
function reservationCell(ck: CutAuthorityCheck): void {
  const key = receiptKey({ kind: "person", id: SPACE_OWNER }, "req-1"), held = reserved(world(), personCaller(SPACE_OWNER));
  ck.eq("A4 the reservation fixture holds one reservation and no intent", [Object.keys(held.head.cut?.reservations ?? {}).length, Object.keys(held.head.cut?.intents ?? {}).length], [1, 0]);
  ck.eq("A4 a reservation at the caller's receipt key returns that key", result(held), { status: "in-progress", receiptKey: key });
  ck.eq("A4 the same caller under another requestId is new", answer(result(held, { raw: body({ requestId: "req-2" }) })), "admitted");
  const foreign = reserved(world(), personCaller(SPACE_OWNER)); foreign.caller = personCaller(CHAIN_PERSON);
  ck.eq("A4 another caller's reservation does not match", answer(result(foreign)), "admitted");
}

function receiptsCell(ck: CutAuthorityCheck): void {
  const plain = world(), saved = stored(plain, personCaller(SPACE_OWNER));
  const lost = { ...saved, head: { ...saved.head, owners: {} } };
  const ordinaryNoRoute = result({ ...world(), caller: personCaller(OTHER) });
  ck.eq("A4 same caller and matching receipt after losing its route gets the route refusal", serial(result(lost)), serial(ordinaryNoRoute));
  ck.eq("A4 same caller and changed body after losing its route gets the same route refusal", serial(result(lost, { raw: body({ which: { kind: "channel", id: "other" } }) })), serial(result(lost)));
  const key = receiptKey({ kind: "person", id: SPACE_OWNER }, "req-1"), receipt = fixtureRecords(saved.head, documents).receipts.get(key);
  ck.eq("A4 restoring space ownership for the same caller replays the stored receipt", result(saved), { status: "replay", receipt });
  ck.eq("A4 restoring space ownership for the same caller exposes the whole conflict error",
    refusalError(result(saved, { raw: body({ which: { kind: "channel", id: "other" } }) })), conflictError());
  ck.eq("A4 open shipped intent returns its receipt key", result(opened(world(), personCaller(SPACE_OWNER))), { status: "in-progress", receiptKey: key });
  ck.eq("A4 no receipt or intent is new", answer(result(world())), "admitted");
  const foreign = stored(world(), personCaller(SPACE_OWNER)); foreign.caller = personCaller(CHAIN_PERSON);
  ck.eq("A4 another caller's receipt does not match", answer(result(foreign)), "admitted");
  const a = body({ same: ["a", "b"] }), b = { same: ["a", "b"], which: { id: "work.pay", kind: "channel" }, action: "read", agent: T, requestId: "req-1" };
  const keyed = stored(world(), personCaller(SPACE_OWNER), a);
  const keyedReceipt = fixtureRecords(keyed.head, documents).receipts.get(key);
  ck.eq("A4 object key order does not change the digest and replays the stored receipt", result(keyed, { raw: b }), { status: "replay", receipt: keyedReceipt });
  ck.eq("A4 same array order changes the digest and returns the whole conflict error", refusalError(result(keyed, { raw: body({ same: ["b", "a"] }) })), conflictError());
}

function referencesCell(ck: CutAuthorityCheck): void {
  const rows: readonly (readonly [string, unknown, string, (w: World) => void])[] = [
    ["person absent", { kind: "person", id: person(99) }, "not-found 15.1", w => { w.raw = body({ action: "access", which: { kind: "person", id: OWNER } }); }],
    ["agent absent", { kind: "agent", id: agent(99) }, "not-found 15.1", w => { w.raw = body({ action: "access", which: { kind: "agent", id: REF_AGENT } }); }],
    ["agent revoked", { kind: "agent", id: REF_AGENT }, "failed-precondition 15.1", w => { const original = world().agents.find(a => a.agentUid === REF_AGENT); if (original === undefined) throw new Error("no reference agent fixture"); w.agents = w.agents.map(a => a.agentUid === REF_AGENT ? original : a); }],
    ["endpoint unbound", { kind: "endpoint", id: ["missing", OWNER] }, "not-found 15.1", w => { w.bound.push(["missing", OWNER]); }],
  ];
  for (const [label, which, expected, fix] of rows) {
    const w = world(); w.raw = body({ action: label.startsWith("endpoint") ? "tags" : "access", which });
    if (label === "agent revoked") w.agents = w.agents.map(a => a.agentUid === REF_AGENT ? retiredAgent(a) : a);
    ck.eq(`A5 ${label}`, answer(result(w)), expected); fix(w); ck.eq(`A5 ${label} control passes`, answer(result(w)), "admitted");
  }
  ck.eq("A5 a person whose membership ended is still an exact reference",
    answer(result({ ...world(), raw: body({ action: "access", which: { kind: "person", id: DEPARTED } }) })), "admitted");
  ck.eq("A5 an exact channel needs no channel record", answer(result(world())), "admitted");
}

function pluginCell(ck: CutAuthorityCheck): void {
  for (const name of ["ext", "ext.>", "ext.*.x"]) {
    const w = world(); w.raw = body({ which: { kind: "channel", ...(name.includes("*") || name.includes(">") ? { pattern: name } : { id: name }) } });
    ck.eq(`A6 ${name} is dead with plugin routing`, answer(result(w, { pluginChannelsEnabled: true })), "bad-request 15.1");
    ck.eq(`A6 ${name} is admitted without plugin routing`, answer(result(w)), "admitted");
  }
  const live = world(); live.raw = body({ which: { kind: "channel", id: "ext.slack.x" } });
  ck.eq("A6 ext.slack.x is admitted with plugin routing", answer(result(live, { pluginChannelsEnabled: true })), "admitted");
  ck.eq("A6 ext.slack.x is admitted without plugin routing", answer(result(live)), "admitted");
}

function withoutPolicy(): RegistrationHead {
  const head = headOf();
  const copy: RegistrationHead & { policy?: unknown } = { ...head };
  Reflect.deleteProperty(copy, "policy");
  return copy;
}

function withoutCut(): RegistrationHead {
  const head = headOf();
  const copy = { ...head };
  Reflect.deleteProperty(copy, "cut");
  return copy;
}

function changedHead(change: (head: RegistrationHead) => void): RegistrationHead {
  const head = structuredClone(headOf());
  change(head);
  return head;
}

function decodedRaw(extra: Record<string, unknown>): RegistrationHead {
  const decoded = decodeRegistrationHead(bytes({ ...headOf(), ...extra }), SPACE, 1);
  if (decoded === undefined) throw new Error("the edited fixture head does not decode");
  return decoded.head;
}

function decodedPolicy(revision: string): RegistrationHead {
  return decodedRaw({ policy: { v: 1, revision, assignments: [] } });
}

function decodedMember(value: unknown): RegistrationHead {
  const base = headOf();
  return decodedRaw({ members: { ...base.members, [ownerKey(OWNER)]: value } });
}

const malformedCutTable = (name: "receipts" | "reservations" | "intents" | "changes" | "rules", value: unknown): RegistrationHead => changedHead(head => {
  if (head.cut === undefined) throw new Error("the fixture head has no cut state");
  Reflect.set(head.cut, name, value);
});

function fixtureRule(id: string): AccessRule {
  return { v: 1, id, who: { kind: "agent", id: T }, action: "read", which: { kind: "channel", id: "other" }, effect: "may-not",
    author: { kind: "person", id: SPACE_OWNER }, authorOwner: SPACE_OWNER, reach: "space", spaceOwnerTags: true, createdAt: CREATED };
}

/** A head with every table filled as the authority reads it. It holds locators only: this reader opens no document. */
function populatedHead(): RegistrationHead {
  const rule = fixtureRule(hex(70)), other = "held-request", holder = personEntity(SPACE_OWNER), document = { token: hex(1), sha256: hex(1, 64) };
  const receipt = { v: 1 as const, caller: holder, requestId: other, inputDigest: hex(1, 64), target: T, ruleId: rule.id, revision: "5", changed: false, affected: 0, at: CREATED };
  const intended = requestFor(fixtureRule(hex(75)), personCaller(SPACE_OWNER), "intent-request"), waiting = requestFor(fixtureRule(hex(76)), personCaller(SPACE_OWNER), "reserved-request");
  const end = { kind: "end-membership", revision: "5", document, person: DEPARTED };
  const record = encodePolicyRecord(headOf(), rule.id, nextToken(), { cut: { audit: audit(rule, holder), receipt } });
  documents[record.name] = record.bytes;
  return headOf({ auditSeq: 1, cut: { ...emptyCut(), records: record.tip, reservations: Object.fromEntries([reservationRow(waiting)]), intents: Object.fromEntries([intentRow(intended)]),
    changes: { [changeKey(rule.id)]: { kind: "cut", revision: "5", document, open: true }, [changeKey(hex(71))]: { ...end, open: true }, [changeKey(hex(77))]: { ...end, open: false, later: true } } } });
}

function unreadableCell(ck: CutAuthorityCheck): void {
  const badOwner = changedHead(head => { if (head.owners === undefined) throw new Error("the fixture head has no owners"); Reflect.set(head.owners, ownerKey(SPACE_OWNER), false); });
  const missing = (name: "reservations" | "intents" | "changes") => changedHead(head => { if (head.cut === undefined) throw new Error("the fixture head has no cut state"); Reflect.deleteProperty(head.cut, name); });
  const cases: readonly (readonly [string, Partial<CutAgentAuthorityInput>])[] = [
    ["record reader throws", { grants: [unreadableGrant()] }],
    ["member key is not a person", { head: { ...headOf(), members: { bad: "interval" } } }],
    ["membership is empty", { head: decodedMember("") }],
    ["membership is false", { head: decodedMember(false) }],
    ["membership is an object", { head: decodedMember({}) }],
    ["owner entry is not true", { head: badOwner }],
    ["endpoint is bound twice", { boundEndpoints: [["billing", OWNER], ["billing", OWNER]] }],
    ["the head still has a receipts table", { head: malformedCutTable("receipts", {}) }],
    ["record reading is for another head", { head: populatedHead(), records: emptyRecords() }],
    ["intents table is absent", { head: missing("intents") }],
    ["intent is null", { head: malformedCutTable("intents", { [intentKey(hex(73))]: null }) }],
    ["reservations table is absent", { head: missing("reservations") }],
    ["reservation is malformed", { head: malformedCutTable("reservations", { [reservationKey(hex(73))]: {} }) }],
    ["changes table is absent", { head: missing("changes") }],
    ["change entry is malformed", { head: malformedCutTable("changes", { [changeKey(hex(74))]: {} }) }],
    ["end's change entry names no person", { head: malformedCutTable("changes", { [changeKey(hex(74))]: { kind: "end-membership", revision: "5", document: { token: hex(1), sha256: hex(1, 64) }, open: true } }) }],
    ["the head still has a rules table", { head: malformedCutTable("rules", {}) }],
    ["policy revision is absent", { head: withoutPolicy() }],
    ["policy revision is unreadable", { head: decodedPolicy("bad") }],
    ["policy revision has 21 digits", { head: decodedPolicy("9".repeat(21)) }],
  ];
  ck.eq("A7 readable control: the unedited world admits", answer(result(world())), "admitted");
  ck.eq("A7 populated control: a readable receipt, reservation, intent, open cut entry, open end entry and finished end entry admit a new request", answer(result({ ...world(), head: populatedHead() })), "admitted");
  for (const [label, edit] of cases) {
    const routed = world(), unrouted = world(); unrouted.caller = personCaller(OTHER);
    const one = result(routed, edit), two = result(unrouted, edit);
    ck.eq(`A7 ${label}: a routed caller gets unavailable`, answer(one), "unavailable 15.3");
    ck.eq(`A7 ${label}: a caller without a route gets the same bytes`, serial(two), serial(one));
  }
}

function expectedAuthor(who: CutCaller): { readonly author: { readonly kind: "person"; readonly id: string } | { readonly kind: "agent"; readonly agentUid: string }; readonly owner: string } {
  if (who.entity.kind === "person") return { author: { kind: "person", id: who.entity.id }, owner: who.entity.id };
  return { author: { kind: "agent", agentUid: who.entity.id }, owner: OTHER };
}

const targetPrincipal = (): { readonly kind: "agent"; readonly agentUid: string } => ({ kind: "agent", agentUid: T });

function ruleCell(ck: CutAuthorityCheck): void {
  const actions: readonly (readonly [AccessAction, AccessObject])[] = [["read", { kind: "channel", id: "work.pay" }], ["post", { kind: "channel", id: "work.pay" }],
    ["tags", { kind: "endpoint", id: ["billing", OWNER] }], ["access", { kind: "agent", id: REF_AGENT }]];
  const routes: readonly (readonly [string, CutCaller, (w: World) => void, "space" | "owner", boolean])[] = [
    ["space-owner", personCaller(SPACE_OWNER), () => undefined, "space", true],
    ["agent-chain", agentCaller(CHAIN_AGENT), () => undefined, "owner", false],
    ["person-chain", personCaller(CHAIN_PERSON), () => undefined, "owner", false],
    ["owner-access", personCaller(OWNER), w => addAccess(w, OWNER), "owner", false],
  ];
  let n = 0;
  for (const [route, who, prepare, reach, spaceOwnerTags] of routes) for (const [action, which] of actions) {
    const w = world(); w.caller = who; prepare(w); w.raw = body({ action, which });
    const ruleId = hex(100 + n++), value = admitted(result(w, { ruleId }));
    const author = expectedAuthor(who);
    const expected = { v: 1, id: ruleId, who: { kind: "agent", id: T }, action, which, effect: "may-not",
      author: author.author, authorOwner: author.owner,
      reach, spaceOwnerTags, createdAt: CREATED };
    ck.eq(`A8 ${route} ${action}: built rule equals every expected field`, value.rule, expected);
    ck.eq(`A8 ${route} ${action}: parseRule accepts the exact rule`, parseRule(value.rule), value.rule);
    const accessInput = { assignments: [], people: [OWNER, OTHER, SPACE_OWNER, CHAIN_PERSON, DEPARTED].map(id => ({ key: id, active: id !== DEPARTED, spaceOwner: id === SPACE_OWNER })),
      agents: w.agents, grants: [], queries: [{ subject: targetPrincipal(), action, object: which }], pluginChannelsEnabled: false };
    ck.ok(`A8 ${route} ${action} control: without the rule T is not forbidden`, evaluateAccess({ ...accessInput, rules: [] })[0]?.reason !== "forbidden");
    const decision = evaluateAccess({ ...accessInput, rules: [value.rule] })[0];
    ck.eq(`A8 ${route} ${action}: evaluator applies the forbid to T`, decision?.reason, "forbidden");
  }
  const w = world(), ruleId = hex(150), which: AccessSelector = { kind: "channel", pattern: "work.>" };
  w.raw = body({ which, same: ["team"] });
  const value = admitted(result(w, { ruleId }));
  ck.eq("A8 space-owner read with same and a pattern: built rule keeps both request fields", value.rule,
    { v: 1, id: ruleId, who: { kind: "agent", id: T }, action: "read", which, same: ["team"], effect: "may-not",
      author: { kind: "person", id: SPACE_OWNER }, authorOwner: SPACE_OWNER, reach: "space", spaceOwnerTags: true, createdAt: CREATED });
  ck.eq("A8 space-owner read with same and a pattern: parseRule accepts the exact rule", parseRule(value.rule), value.rule);
  const invalidBuilt: readonly (readonly [string, Partial<CutAgentAuthorityInput>, string])[] = [
    ["malformed rule id", { ruleId: "bad" }, "id: expected 32 lowercase hexadecimal characters"],
    ["non-positive created time", { now: 0 }, "createdAt: expected a positive safe integer"],
  ];
  for (const [label, extra, expected] of invalidBuilt) {
    let thrown: unknown;
    try { result(world(), extra); } catch (error) { thrown = error; }
    ck.eq(`A8 ${label}: authority throws before returning an unreadable stored rule`, thrown instanceof Error ? thrown.message : thrown, expected);
  }
}

function admittedAnswerCell(ck: CutAuthorityCheck): void {
  const value = admitted(result(world()));
  ck.eq("admitted answer: the plain receipt key", value.receiptKey, "cutreq.person.u_aaaaaaaaaaaaaaaaaaaaaaaa7l.req-1");
  ck.eq("admitted answer: the plain input digest", value.inputDigest, "f4d5b357f9e60dd72f2c856a4d9327fafdb4f925ecd45023262d86bb160db86c");
  ck.eq("admitted answer: the plain revisions", { base: value.baseRevision, next: value.nextRevision }, { base: "5", next: "6" });
  const raised = decodedPolicy("9");
  const atNine = admitted(result({ ...world(), head: raised }));
  ck.eq("admitted answer: revision nine advances to ten", { base: atNine.baseRevision, next: atNine.nextRevision }, { base: "9", next: "10" });
}

export const cutAuthorityCells: readonly (readonly [string, (ck: CutAuthorityCheck) => void])[] = [
  ["authority order: every neighbouring pair gives the earlier answer, then the later answer", orderCell],
  ["authority routes: each route this version can represent and each refused caller beside its control; no manage rule can be stored yet", routesCell],
  ["authority route refusal: hidden target states share one permission-denied answer", oneRefusalCell],
  ["authority receipts: stored replay, whole conflict, receipt-key in-progress and new", receiptsCell],
  ["authority reservation: an attempt that has only reserved its change is in progress for its caller and for nobody else", reservationCell],
  ["authority exact references: absent, ended, revoked and bound controls", referencesCell],
  ["authority plugin routing: dead channel forms are refused only when the plugin route is on", pluginCell],
  ["authority unreadable snapshot: every malformed head fact is unavailable to every caller", unreadableCell],
  ["authority built rules: every representable route and action, plus same and pattern, is parsed and forbids T", ruleCell],
  ["authority admitted answer: the key, the digest and the revisions", admittedAnswerCell],
];
