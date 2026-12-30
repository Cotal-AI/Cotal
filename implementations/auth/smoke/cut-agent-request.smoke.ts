// The dormant checks of a cut-agent request: the body, the space state and the action. No broker and no store:
// every cell builds a head and a body directly, and each cell asserts its refusal beside the allowed request.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EP_ERROR_CODES } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { changeKey, ownerKey, type PolicyHeadState } from "../src/channel-tag-policy-head.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import { CUT_DETAIL_KINDS, CUT_REFUSALS, WRITER_OWNED_FIELDS, parseCutAgentRequest } from "../src/cut-agent-contract.js";
import { checkCutAgentRequest } from "../src/cut-agent-request.js";
import { cutReaderCells } from "./_cut-reader-cells.js";
import { cutAuthorityCells } from "./_cut-authority-cells.js";

const suite = createSuite();
const space = "cutrequestspace";
const ALPHABET = "abcdefghijklmnopqrstuvwxyz234567";

function token(prefix: string, n: number): string {
  let body = "", rest = n + 1000;
  do { body = ALPHABET[rest % 32] + body; rest = Math.floor(rest / 32); } while (rest > 0);
  return prefix + body.padStart(26, "a");
}
const personKey = (n: number): string => token("u_", n);
const agentUid = (n: number): string => token("ag_", n);
const hex = (n: number): string => n.toString(16).padStart(32, "0");

const M = personKey(1), N = personKey(2), T = agentUid(1), U = agentUid(2);
const INSTANCE = "lc1".padEnd(26, "x");
const billing = ["billing", M];
const callAction = { call: ["send"], endpoint: billing, instanceId: INSTANCE };

const bare = { v: 1, space, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 5, agents: {}, registrations: {}, fence: 0, policyVersion: 1, incarnation: "incarnation" };
const emptyCut = { rules: {}, receipts: {}, reservations: {}, intents: {}, changes: {} };
const bytes = (value: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(value));

function headOf(cut?: unknown): RegistrationHead {
  const snapshot = decodeRegistrationHead(bytes({ ...bare, members: { [ownerKey(N)]: null }, ...(cut === undefined ? {} : { cut }) }), space, 1);
  if (snapshot === undefined) throw new Error("the fixture head does not decode");
  return snapshot.head;
}

const cutOf = (extra: Record<string, unknown> = {}) => ({ ...emptyCut, ...extra });
const noCut = headOf(), emptyHead = headOf(cutOf());
const start = { changeId: hex(900) }, done = { ...start, done: true };
const startedOnly = headOf(cutOf({ start }));
const markerOnly = headOf(cutOf({ forbidWrite: true }));
const enabled = headOf(cutOf({ start: done, forbidWrite: true }));

function endEntry(n: number, person: string, revision: string, open: boolean) {
  return [changeKey(hex(n)), { kind: "end-membership", revision, document: { token: hex(n), sha256: `${hex(n)}${hex(n)}` }, open, person }] as const;
}
const noChanges: PolicyHeadState["changes"] = {};
const openEnds = (head: RegistrationHead): number => Object.values(head.cut?.changes ?? noChanges).filter(entry => entry.kind === "end-membership" && entry.open).length;
const endsOf = (...records: (readonly [string, unknown])[]) => Object.fromEntries(records);
const oneOpen = endsOf(endEntry(1, N, "6", true));
const twoOpen = endsOf(endEntry(1, N, "6", true), endEntry(2, M, "7", true));
const finishedEnd = endsOf(endEntry(1, N, "6", false));

const base = { requestId: "req-1", agent: T, action: "read", which: { kind: "channel", id: "work.pay" } };
const body = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ ...base, ...extra });
const without = (key: string): Record<string, unknown> => Object.fromEntries(Object.entries(body()).filter(([name]) => name !== key));
const channelWhich = { kind: "channel", id: "work.pay" };
const agentWhich = { kind: "agent", id: U };
const personWhich = { kind: "person", id: N };
const endpointWhich = { kind: "endpoint", id: billing };

/** One string for a result: `passes`, or the refusal's code and its clauses. */
function answer(raw: unknown, head: RegistrationHead): string {
  const result = checkCutAgentRequest(raw, head);
  if (result.ok) return "passes";
  const { code, details } = result.reply.error;
  return `${code} ${details.map(detail => String(detail.clause)).join("+")}`;
}

function messageOf(raw: unknown, head: RegistrationHead): string {
  const result = checkCutAgentRequest(raw, head);
  return result.ok ? "" : result.reply.error.message;
}

type Ck = { eq(label: string, actual: unknown, expected: unknown): void; ok(label: string, condition: boolean): void };
async function cell(name: string, run: (ck: Ck) => void): Promise<void> {
  let checked = 0;
  const ck: Ck = {
    eq(label, actual, expected) { checked++; assert.deepStrictEqual(actual, expected, label); },
    ok(label, condition) { checked++; assert.ok(condition, label); },
  };
  try {
    run(ck);
    suite.check(`${name}: ${checked} assertions`, true);
  } catch (error) {
    suite.check(`${name}: failed after ${checked} assertions: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`, false);
  }
}

const OWNED: readonly (readonly [string, unknown])[] = [["effect", "may"], ["who", { kind: "agent", id: T }], ["author", { kind: "person", id: M }],
  ["authorOwner", M], ["reach", "space"], ["spaceOwnerTags", true], ["id", hex(1)]];

function cell15(ck: Ck) {
  ck.eq("cell 15 control: the seven fields tried here are the contract's writer-owned fields", OWNED.map(([field]) => field), [...WRITER_OWNED_FIELDS]);
  ck.eq("cell 15 control: the same body without any of them passes", answer(body(), enabled), "passes");
  for (const [field, value] of OWNED) {
    ck.eq(`cell 15: ${field} alone is bad-request, so the caller cannot choose it`, answer(body({ [field]: value }), enabled), "bad-request 15.1");
    const parsed = parseCutAgentRequest(body({ [field]: value }));
    ck.ok(`cell 15: the reason names ${field}`, !parsed.ok && parsed.reason.startsWith(`${field} is set by the authority`));
  }
  ck.eq("cell 15: effect may-not is also bad-request, since the authority alone writes it", answer(body({ effect: "may-not" }), enabled), "bad-request 15.1");
  ck.eq("cell 15: two writer-owned fields together are bad-request", answer(body({ effect: "may", reach: "space" }), enabled), "bad-request 15.1");
  ck.eq("cell 15: a writer-owned field is bad-request on a head that is not enabled, so the body is read first", answer(body({ who: { kind: "agent" } }), noCut), "bad-request 15.1");
}

function cell51(ck: Ck) {
  ck.eq("cell 51: the marker unset is failed-precondition 15.3", answer(body(), startedOnly), "failed-precondition 15.3");
  ck.ok("cell 51: its reason names the unset marker", messageOf(body(), startedOnly).includes("forbid-write marker is unset"));
  ck.eq("cell 51: cut writes not enabled, with no cut state, is failed-precondition 15", answer(body(), noCut), "failed-precondition 15");
  ck.eq("cell 51: cut writes not enabled, with an empty cut state, is failed-precondition 15", answer(body(), emptyHead), "failed-precondition 15");
  ck.ok("cell 51: its reason names the disabled writes", messageOf(body(), noCut).includes("cut writes are not enabled"));
  ck.eq("cell 51 control: the same body on a head with both marks passes", answer(body(), enabled), "passes");
  ck.eq("cell 51 control: completion without the forbid marker is failed-precondition 15.3", answer(body(), headOf(cutOf({ start: done }))), "failed-precondition 15.3");
}

function cell53(ck: Ck) {
  const seeMessage = messageOf(body({ action: "see", which: endpointWhich }), enabled);
  ck.eq("cell 53: a see cut is unimplemented", answer(body({ action: "see", which: endpointWhich }), enabled), "unimplemented 15.1");
  ck.ok("cell 53: the see reason names its missing evaluator decision", seeMessage.includes("the evaluator does not decide see cuts yet"));
  ck.ok("cell 53 control: the see reason does not name the issuer gap", !seeMessage.includes("the issuer does not yet omit"));
  const callMessage = messageOf(body({ action: callAction, which: endpointWhich }), enabled);
  ck.eq("cell 53: a call cut is unimplemented", answer(body({ action: callAction, which: endpointWhich }), enabled), "unimplemented 15.1");
  ck.ok("cell 53: the call reason names its missing class-grant omission", callMessage.includes("the issuer does not yet omit every class grant of the endpoint that can reach instanceId"));
  ck.ok("cell 53 control: the call reason does not name the see evaluator gap", !callMessage.includes("the evaluator does not decide see cuts yet"));
  const manageMessage = messageOf(body({ action: "manage", which: agentWhich }), enabled);
  ck.eq("cell 53: a manage cut is unimplemented", answer(body({ action: "manage", which: agentWhich }), enabled), "unimplemented 15.1");
  ck.ok("cell 53: the manage reason names its missing reader support", manageMessage.includes("the access readers do not parse or decide manage rules yet"));
  ck.ok("cell 53 control: the see reason does not name the manage reader gap", !seeMessage.includes("the access readers do not parse or decide manage"));
  ck.ok("cell 53 control: the call reason does not name the manage reader gap", !callMessage.includes("the access readers do not parse or decide manage"));
  ck.ok("cell 53 control: the manage reason does not name the see evaluator gap", !manageMessage.includes("the evaluator does not decide see cuts yet"));
  ck.ok("cell 53 control: the manage reason does not name the call issuer gap", !manageMessage.includes("the issuer does not yet omit every class grant"));
  const allowed: readonly (readonly [string, unknown])[] = [["read", channelWhich], ["post", channelWhich], ["tags", channelWhich], ["access", agentWhich]];
  for (const [action, which] of allowed) ck.eq(`cell 53 control: a ${action} cut passes the same head`, answer(body({ action, which }), enabled), "passes");
}

function orderCell(ck: Ck) {
  const malformed = body({ agent: "alias" });
  const see = body({ action: "see", which: endpointWhich });
  const call = body({ action: callAction, which: endpointWhich });
  const badCall = body({ action: { ...callAction, call: [] }, which: endpointWhich });
  ck.eq("order: a malformed body on a head that is not enabled is bad-request", answer(malformed, noCut), "bad-request 15.1");
  ck.eq("order control: the same body, valid, on that head is failed-precondition 15", answer(body(), noCut), "failed-precondition 15");
  ck.eq("order: a malformed body on an enabled head is bad-request", answer(malformed, enabled), "bad-request 15.1");
  ck.eq("order: a see cut on a head that is not enabled is failed-precondition 15, not unimplemented", answer(see, noCut), "failed-precondition 15");
  ck.eq("order: a see cut with the marker unset is failed-precondition 15.3", answer(see, startedOnly), "failed-precondition 15.3");
  ck.eq("order control: the same see cut on an enabled head is unimplemented", answer(see, enabled), "unimplemented 15.1");
  ck.eq("order: a valid call cut on a head that is not enabled is failed-precondition 15", answer(call, noCut), "failed-precondition 15");
  ck.eq("order: a malformed call body on an enabled head is bad-request, not unimplemented", answer(badCall, enabled), "bad-request 15.1");
  ck.eq("order: a malformed call body on a head that is not enabled is bad-request", answer(badCall, noCut), "bad-request 15.1");
  ck.eq("order control: the same call body, valid, on an enabled head is unimplemented", answer(call, enabled), "unimplemented 15.1");
}

const longest = (length: number): string => "x".repeat(length);

function requestIdCell(ck: Ck) {
  ck.eq("grammar: a requestId of 1 character passes", answer(body({ requestId: "a" }), enabled), "passes");
  ck.eq("grammar: a requestId of 64 characters passes", answer(body({ requestId: longest(64) }), enabled), "passes");
  ck.eq("grammar: an empty requestId is refused", answer(body({ requestId: "" }), enabled), "bad-request 15.1");
  ck.eq("grammar: a requestId of 65 characters is refused", answer(body({ requestId: longest(65) }), enabled), "bad-request 15.1");
  ck.eq("grammar: a requestId outside [A-Za-z0-9_-] is refused", answer(body({ requestId: "a.b" }), enabled), "bad-request 15.1");
  ck.eq("grammar: a requestId that is not a string is refused", answer(body({ requestId: 7 }), enabled), "bad-request 15.1");
}

function agentCell(ck: Ck) {
  ck.eq("grammar control: another well-formed agent ID passes", answer(body({ agent: U }), enabled), "passes");
  ck.eq("grammar: an alias is not an agent ID", answer(body({ agent: "alias" }), enabled), "bad-request 15.1");
  ck.eq("grammar: a person key is not an agent ID", answer(body({ agent: M }), enabled), "bad-request 15.1");
  ck.eq("grammar: an agent ID too short is refused", answer(body({ agent: T.slice(0, 20) }), enabled), "bad-request 15.1");
  ck.eq("grammar: an agent ID with capitals is refused, not normalised", answer(body({ agent: T.toUpperCase() }), enabled), "bad-request 15.1");
}

function sameCell(ck: Ck) {
  const names = ["a", "b", "c", "d", "e"];
  ck.eq("grammar: same with 1 name passes", answer(body({ same: names.slice(0, 1) }), enabled), "passes");
  ck.eq("grammar: same with 4 names passes", answer(body({ same: names.slice(0, 4) }), enabled), "passes");
  ck.eq("grammar: same with 0 names is refused", answer(body({ same: [] }), enabled), "bad-request 15.1");
  ck.eq("grammar: same with 5 names is refused", answer(body({ same: names }), enabled), "bad-request 15.1");
  ck.eq("grammar: same with a repeated name is refused", answer(body({ same: ["a", "a"] }), enabled), "bad-request 15.1");
  ck.eq("grammar: same takes tag names, so a name:value is refused", answer(body({ same: ["a:b"] }), enabled), "bad-request 15.1");
  ck.eq("grammar: same with a capital is refused", answer(body({ same: ["A"] }), enabled), "bad-request 15.1");
  ck.eq("grammar: same that is not a list is refused", answer(body({ same: "a" }), enabled), "bad-request 15.1");
}

function whichCell(ck: Ck) {
  const refused: readonly (readonly [string, string, unknown])[] = [["read", "an agent", agentWhich], ["post", "a person", personWhich], ["access", "a channel", channelWhich],
    ["manage", "a channel", channelWhich], ["see", "an agent", agentWhich], ["call", "a channel", channelWhich]];
  for (const [action, what, which] of refused) {
    const named = action === "call" ? callAction : action;
    ck.eq(`which: a ${action} cut naming ${what} does not fit`, answer(body({ action: named, which }), enabled), "bad-request 15.1");
  }
  ck.eq("which: a channel selector with no id, tags or pattern is refused", answer(body({ which: { kind: "channel" } }), enabled), "bad-request 15.1");
  ck.eq("which control: a read cut naming a channel pattern passes", answer(body({ which: { kind: "channel", pattern: "work.>" } }), enabled), "passes");
  ck.eq("which control: a read cut naming channels by tag passes", answer(body({ which: { kind: "channel", tags: ["tier:secret"] } }), enabled), "passes");
}

function looserActionsCell(ck: Ck) {
  const kinds: readonly (readonly [string, unknown])[] = [["channel", channelWhich], ["person", personWhich], ["agent", agentWhich], ["endpoint", endpointWhich]];
  for (const [kind, which] of kinds) ck.eq(`which control: a tags cut naming ${kind} passes`, answer(body({ action: "tags", which }), enabled), "passes");
  ck.eq("which control: an access cut naming a person passes", answer(body({ action: "access", which: personWhich }), enabled), "passes");
  ck.eq("which control: an access cut naming an agent passes", answer(body({ action: "access", which: agentWhich }), enabled), "passes");
  ck.eq("which control: a see cut naming an endpoint reaches unimplemented, not bad-request", answer(body({ action: "see", which: endpointWhich }), enabled), "unimplemented 15.1");
}

function shapeCell(ck: Ck) {
  ck.eq("shape: a field outside the closed body is refused", answer(body({ extra: 1 }), enabled), "bad-request 15.1");
  ck.eq("shape: a missing requestId is refused", answer(without("requestId"), enabled), "bad-request 15.1");
  ck.eq("shape: a missing which is refused", answer(without("which"), enabled), "bad-request 15.1");
  ck.eq("shape: a null body is refused", answer(null, enabled), "bad-request 15.1");
  ck.eq("shape: a list body is refused", answer([body()], enabled), "bad-request 15.1");
  ck.eq("shape: a string body is refused", answer("read", enabled), "bad-request 15.1");
  ck.eq("shape: an unknown action name is refused", answer(body({ action: "launch" }), enabled), "bad-request 15.1");
  ck.eq("shape: a list action is refused", answer(body({ action: ["read"] }), enabled), "bad-request 15.1");
  ck.eq("shape: a field outside the selector is refused", answer(body({ which: { ...channelWhich, extra: 1 } }), enabled), "bad-request 15.1");
  ck.eq("shape: a call action with no instanceId is refused", answer(body({ action: { call: ["send"], endpoint: billing }, which: endpointWhich }), enabled), "bad-request 15.1");
  ck.eq("shape: a call cut naming another endpoint is refused", answer(body({ action: callAction, which: { kind: "endpoint", id: ["other", M] } }), enabled), "bad-request 15.1");
  ck.eq("shape control: a call cut naming every endpoint reaches unimplemented", answer(body({ action: callAction, which: { kind: "endpoint" } }), enabled), "unimplemented 15.1");
}

function grammarCell(ck: Ck) {
  for (const part of [requestIdCell, agentCell, sameCell, whichCell, looserActionsCell, shapeCell]) part(ck);
}

function headStatesCell(ck: Ck) {
  const withEnds = (ends: unknown, marks: Record<string, unknown>) => headOf(cutOf({ ...marks, changes: ends }));
  const startedWithEnd = withEnds(oneOpen, { start });
  const laterEnd = withEnds(oneOpen, { start: done, forbidWrite: true });
  ck.eq("head state: no cut field is failed-precondition 15", answer(body(), noCut), "failed-precondition 15");
  ck.eq("head state: a cut with neither mark is failed-precondition 15", answer(body(), emptyHead), "failed-precondition 15");
  ck.eq("head state: the started mark alone is failed-precondition 15.3", answer(body(), startedOnly), "failed-precondition 15.3");
  ck.eq("head state: started with an open end is failed-precondition 15.3, because of the marker and not the end", answer(body(), startedWithEnd), "failed-precondition 15.3");
  ck.eq("head state: the marker alone cannot enable cuts", answer(body(), markerOnly), "failed-precondition 15");
  ck.eq("head state: a marker with an unfinished start cannot enable cuts", answer(body(), headOf(cutOf({ start, forbidWrite: true }))), "failed-precondition 15.3");
  ck.eq("head state: both marks pass", answer(body(), enabled), "passes");
  ck.eq("fixture: the later-end head holds one open end", openEnds(laterEnd), 1);
  ck.eq("head state: a later membership end that is still open on an enabled head passes, since one person leaving must not block every cut", answer(body(), laterEnd), "passes");
  ck.eq("head state: a finished end on an enabled head passes", answer(body(), withEnds(finishedEnd, { start: done, forbidWrite: true })), "passes");
  const two = withEnds(twoOpen, { start: done, forbidWrite: true });
  ck.eq("fixture: the two-end head holds two open ends", openEnds(two), 2);
  ck.eq("head state: two open ends on an enabled head pass", answer(body(), two), "passes");
  ck.eq("head state: a malformed body on that head is still bad-request", answer(body({ agent: "alias" }), laterEnd), "bad-request 15.1");
  ck.eq("head state: a see cut on that head reaches unimplemented", answer(body({ action: "see", which: endpointWhich }), laterEnd), "unimplemented 15.1");
}

function replyCell(ck: Ck) {
  const cases: readonly (readonly [string, unknown, RegistrationHead, string, string, string])[] = [
    ["a malformed body", body({ agent: "alias" }), enabled, "bad-request", "15.1", "agent"],
    ["a space not enabled", body(), noCut, "failed-precondition", "15", "not enabled"],
    ["an unset marker", body(), startedOnly, "failed-precondition", "15.3", "marker is unset"],
    ["a see cut", body({ action: "see", which: endpointWhich }), enabled, "unimplemented", "15.1", "does not decide see cuts"],
  ];
  for (const [label, raw, head, code, clause, why] of cases) {
    const result = checkCutAgentRequest(raw, head);
    const error = result.ok ? undefined : result.reply.error;
    ck.eq(`reply: ${label} carries v 1, ok false, code ${code} and outcome not-executed`, result.ok ? undefined : { v: result.reply.v, ok: result.reply.ok, code: error?.code, outcome: error?.outcome }, { v: 1, ok: false, code, outcome: "not-executed" });
    ck.eq(`reply: ${label} carries exactly one refused detail with clause ${clause}`, error?.details, [{ kind: "ai.cotal.access.refused", clause }]);
    ck.ok(`reply: ${label} says nothing was stored, and why`, error !== undefined && error.message.startsWith("Nothing was stored: ") && error.message.includes(why));
  }
  ck.ok("reply control: an allowed request has no reply and carries its parsed request", checkCutAgentRequest(body(), enabled).ok);
}

function parsedCell(ck: Ck) {
  const raw = body({ same: ["a", "b"] });
  const copy = structuredClone(raw);
  const result = checkCutAgentRequest(raw, enabled);
  ck.eq("parsed: a passing request is returned as stated", result.ok ? result.request : undefined, { requestId: "req-1", agent: T, action: "read", which: channelWhich, same: ["a", "b"] });
  ck.eq("parsed: the body is not changed", raw, copy);
  const plain = checkCutAgentRequest(body(), enabled);
  ck.eq("parsed: a request without same carries no same", plain.ok ? "same" in plain.request : undefined, false);
  ck.ok("parsed: no writer-owned field is in the request", plain.ok && WRITER_OWNED_FIELDS.every(field => !(field in plain.request)));
  const call = parseCutAgentRequest(body({ action: callAction, which: endpointWhich }));
  ck.eq("parsed: a call action is read with the shipped call grammar", call.ok ? call.request.action : undefined, callAction);
}

function constantsCell(ck: Ck) {
  ck.eq("contract: the three detail kinds", { ...CUT_DETAIL_KINDS }, { refused: "ai.cotal.access.refused", cutPending: "ai.cotal.access.cut-pending", requestConflict: "ai.cotal.access.request-conflict" });
  ck.eq("contract: the writer-owned fields", [...WRITER_OWNED_FIELDS], ["effect", "who", "author", "authorOwner", "reach", "spaceOwnerTags", "id"]);
  ck.eq("contract: the code and clauses of each refusal row", Object.values(CUT_REFUSALS).map(row => `${row.code} ${row.clauses.join("+")}`), [
    "bad-request 15.1", "unimplemented 15.1", "failed-precondition 15", "failed-precondition 15.3", "unavailable 15.3", "permission-denied 15.1", "permission-denied 15.2",
    "permission-denied 15.2", "not-found 15.1", "failed-precondition 15.1", "resource-exhausted 15.4+15.5", "failed-precondition 15.5", "conflict 15.5", "conflict 15.2", "internal 15.5"]);
  ck.ok("contract: every refusal code is an endpoint error code", Object.values(CUT_REFUSALS).every(row => EP_ERROR_CODES.some(code => code === row.code)));
}

const srcDir = fileURLToPath(new URL("../src/", import.meta.url));
const importOf = (module: string): RegExp => new RegExp(`["']\\.{1,2}/(?:src/)?${module}\\.js["']`);
const specifiers = (text: string): string[] => [...text.matchAll(/from\s+"([^"]+)"/g)].flatMap(found => found[1] === undefined ? [] : [found[1]]).sort();

function dormancyCell(ck: Ck) {
  const files = readdirSync(srcDir).filter(name => name.endsWith(".ts"));
  const sources = new Map(files.map((name): [string, string] => [name, readFileSync(srcDir + name, "utf8")]));
  const text = { get(name: string): string { const found = sources.get(name); if (found === undefined) throw new Error(`no source ${name}`); return found; } };
  const self = readFileSync(fileURLToPath(new URL("./cut-agent-request.smoke.ts", import.meta.url)), "utf8");
  const importers = (module: string) => files.filter(name => importOf(module).test(text.get(name)));
  ck.ok("dormancy control: this smoke imports the request module", importOf("cut-agent-request").test(self));
  ck.ok("dormancy control: this smoke imports the contract module", importOf("cut-agent-contract").test(self));
  ck.eq("dormancy: only the dormant authority imports the request module", importers("cut-agent-request"), ["cut-agent-authority.ts"]);
  ck.eq("dormancy control: the same search finds the three source imports of the contract", importers("cut-agent-contract"), ["cut-agent-authority.ts", "cut-agent-effect.ts", "cut-agent-request.ts"]);
  ck.eq("dormancy: no file under src imports the authority module", importers("cut-agent-authority"), []);
  ck.eq("dormancy: no file under src imports the effect module", importers("cut-agent-effect"), []);
  ck.eq("dormancy: no other file under src names any of the four modules", files.filter(name => !name.startsWith("cut-agent-") && text.get(name).includes("cut-agent-")), []);
  ck.ok("dormancy: the package index names none of the four modules", !text.get("index.ts").includes("cut-agent"));
  ck.ok("dormancy control: the package index names the modules it does export", text.get("index.ts").includes("space-quiescence"));
  const manifest = readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8");
  ck.ok("dormancy: no export path of the package names any of the four modules", !manifest.includes("cut-agent"));
  ck.ok("dormancy control: the export paths name the entries it does export", manifest.includes("./agent-bearer"));
  ck.eq("dormancy: the request module imports only its pure siblings", specifiers(text.get("cut-agent-request.ts")), ["./access-call.js", "./cut-agent-contract.js"]);
  ck.eq("dormancy: the contract imports only pure parsers, types and the core grammar", specifiers(text.get("cut-agent-contract.ts")),
    ["./access-call.js", "./access-evaluator.js", "./access-records.js", "@cotal-ai/core"]);
}

for (const [name, run] of [
  ["cell 15: each writer-owned field is bad-request beside the body that passes", cell15],
  ["cell 51 before authority: the marker unset, writes not enabled and an enabled head", cell51],
  ["cell 53: see, call and manage cuts are unimplemented beside read, post, tags and access", cell53],
  ["order: the body, then the space state, then the action", orderCell],
  ["grammar: requestId, agent, same and which at their bounds, the kinds each action allows, and the closed body, each beside a body that passes", grammarCell],
  ["head states: a later membership end that is still open does not refuse a cut", headStatesCell],
  ["each refusal reply has its code, outcome not-executed and one refused detail", replyCell],
  ["a passing request is returned as stated and the body is untouched", parsedCell],
  ["the contract constants", constantsCell],
  ["dormancy: the four source modules are dormant, and neither the package index nor its export paths name them", dormancyCell],
  ...cutReaderCells,
  ...cutAuthorityCells,
] as const) await cell(name, run);

const total = suite.passed() + suite.failed();
if (total !== 27) suite.check(`cell count: ran ${total}, expected 27`, false);
suite.finish();
