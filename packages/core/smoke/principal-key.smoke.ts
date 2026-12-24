/**
 * Identity-foundation smoke: `assertValidOwnerToken` + the two-form `principalKey` serializer
 * (per-user-auth cutover prep — see .internal/plans/per-user-auth.md, §Identity model).
 *
 * Guards the two-form contract the owner+actor flip keys everything off:
 *   - the token alphabet is `[A-Za-z0-9_]+` — dots/wildcards are lane breakout, and `-` is
 *     RESERVED as the JetStream-name separator, so it must be rejected *inside* a token;
 *   - `principalKey` emits the subject/KV dot-form `<owner>.<actor>` and the JetStream-name
 *     form `<owner>-<actor>`, and both must be collision-free (bijective with the pair).
 * Permanent IDs have their own grammar, closed record and pure link decision cases below.
 * Broker-free; runs in the smoke:ci gate.
 * Run: pnpm smoke:principal-key
 */
import assert from "node:assert/strict";
import {
  agentChainKey, agentIdentityKey, decideAgentLink, isLinkOperationId, mintAgentUid, parseAgentChainRecord, parseAgentIdentityRecord,
  parseAgentStartChain, parseAgentUid, type AgentIdentityRecord, type AgentLinkRequest,
} from "../src/index.js";
import { assertValidOwnerToken, principalKey } from "../src/subjects.js";

let failures = 0;
function check(label: string, ok: boolean) {
  if (!ok) {
    failures++;
    console.error(`✗ ${label}`);
  } else {
    console.log(`✓ ${label}`);
  }
}
function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

// ---- assertValidOwnerToken: accepts exactly [A-Za-z0-9_]+ ----
const valid = ["alice", "A", "user_42", "0", "___", "UDOE2PE4P2EC4MBDNHSUYHIXF3FUWZMHLD6O7IA727W5UWW7RA7HIUB5"];
for (const t of valid) check(`accepts "${t}"`, !throws(() => assertValidOwnerToken(t)) && assertValidOwnerToken(t) === t);
// NOTE the last case: a raw nkey still PASSES the validator — base32 is [A-Z0-9]. Owner-token
// nkey-DISJOINTNESS is a property of the derivation format (plan: flip acceptance criterion 2),
// not of this alphabet check. This case pins that boundary so nobody assumes the validator does it.

const invalid = [
  "", // empty
  "a.b", // dot = token boundary → lane breakout
  "*", ">", "a*", "a>", // wildcards → aliasing
  "a-b", "-", "a-", "-a", // '-' reserved as the principal name-form separator (the alphabet change)
  "a b", " ", "a/b", "a\\b", "a\nb", "a\tb", // whitespace / illegal separators
  ".", "a.", ".a", // degenerate dots
  "caf\u00e9", "cafe\u0301", // non-ASCII: NFC and NFD forms of café
  "_INBOX.x", "$JS", "a=b", // plumbing-ish shapes
];
for (const t of invalid) check(`rejects ${JSON.stringify(t)}`, throws(() => assertValidOwnerToken(t)));

// Non-string input must throw, not coerce: RegExp.test() stringifies, so without the typeof guard
// assertValidOwnerToken(123) would pass and return a NUMBER through a trust boundary.
const nonStrings: unknown[] = [123, null, undefined, ["a"], { a: 1 }, true];
for (const t of nonStrings)
  check(`rejects non-string ${JSON.stringify(t) ?? String(t)}`, throws(() => assertValidOwnerToken(t as string)));

// ---- principalKey: the two forms ----
const p = principalKey("alice", "agent_1");
check(`dot-form is "alice.agent_1"`, p.key === "alice.agent_1");
check(`name-form is "alice-agent_1"`, p.name === "alice-agent_1");
check("throws on invalid owner", throws(() => principalKey("a.b", "actor")));
check("throws on invalid actor", throws(() => principalKey("owner", "a.b")));
// The motivating collision: with '-' legal inside tokens, ("a-b","c") and ("a","b-c") would BOTH
// name "a-b-c". With '-' reserved, both inputs are rejected outright.
check("rejects '-' in owner (would collide name-forms)", throws(() => principalKey("a-b", "c")));
check("rejects '-' in actor (would collide name-forms)", throws(() => principalKey("a", "b-c")));

// ---- collision-freedom: distinct pairs never serialize to the same string, in either form ----
const pairs: Array<[string, string]> = [
  ["a_b", "c"],
  ["a", "b_c"], // the '_'-vs-separator case: names a_b-c vs a-b_c must stay distinct
  ["a", "b"],
  ["ab", "c"],
  ["a", "bc"],
  ["a_", "b"],
  ["a", "_b"],
  ["u1", "a1"],
  ["u1", "a2"],
  ["u2", "a1"],
];
const keys = new Set(pairs.map(([o, a]) => principalKey(o, a).key));
const names = new Set(pairs.map(([o, a]) => principalKey(o, a).name));
check(`dot-forms are pairwise distinct (${pairs.length} pairs)`, keys.size === pairs.length);
check(`name-forms are pairwise distinct (${pairs.length} pairs)`, names.size === pairs.length);

// ---- both forms split back to exactly the input pair (the separator appears exactly once) ----
for (const [o, a] of pairs) {
  const { key, name } = principalKey(o, a);
  const kParts = key.split(".");
  const nParts = name.split("-");
  check(
    `round-trips ("${o}","${a}")`,
    kParts.length === 2 && kParts[0] === o && kParts[1] === a && nParts.length === 2 && nParts[0] === o && nParts[1] === a,
  );
}

// Permanent IDs are references, distinct from routing aliases and lifecycle UIDs.
{
  const body = "abcdefghijklmnopqrstuvwxyz";
  const agentUid = `ag_${body}`;
  const minted = mintAgentUid();
  assert.equal(parseAgentUid(minted), minted);
  assert.equal(parseAgentUid(agentUid), agentUid);
  assert.equal(parseAgentUid("ag_234567234567234567234567ab"), "ag_234567234567234567234567ab");
  for (const invalid of [null, undefined, 123, [agentUid], body, `AG_${body}`, `u_${body}`, `${agentUid}.next`,
    `ag_${body.slice(1)}`, `${agentUid}a`, `ag_${body.toUpperCase()}`, `ag_A${body.slice(1)}`,
    ...["0", "1", "8", "9", "_", " "].map(ch => `ag_${ch}${body.slice(1)}`), `${agentUid}\n`, ` ${agentUid}`]) {
    assert.throws(() => parseAgentUid(invalid), TypeError);
  }
  assert.throws(() => agentIdentityKey(`${agentUid}.next`), TypeError);

  const operationId = "a".repeat(32);
  const winnerOperationId = "b".repeat(32);
  assert.equal(isLinkOperationId("0123456789abcdef".repeat(2)), true);
  for (const invalid of [null, 123, [operationId], operationId.toUpperCase(), operationId.slice(1),
    `${operationId}0`, `${operationId}\n`, `g${operationId.slice(1)}`, "this_op"]) {
    assert.equal(isLinkOperationId(invalid), false);
  }

  const lifecycleUid = "b".repeat(26);
  const owner = `u_${body}`;
  const actor = "seat";
  const first = Object.freeze({ lifecycleUid, actor, linkedAt: 1, via: "mint" as const });
  const record: AgentIdentityRecord = Object.freeze({
    v: 1, agentUid, owner, state: "active", linkSeq: 1, current: first, createdAt: 1,
  });
  const launched = Object.freeze({ ...record, firstLaunchRegistrationId: "first_launcher-1" });
  const revoked = { ...record, state: "revoked" as const, revokedAt: 3 };
  const { createdAt: _createdAt, ...missingRequired } = record;
  const otherUid = `ag_${"z".repeat(26)}`;
  const key = agentIdentityKey(agentUid);
  assert.equal(key, `agentid.${agentUid}`);
  const widest = { ...record, firstLaunchRegistrationId: "a".repeat(64) };
  for (const row of [record, launched, widest, revoked]) {
    assert.deepEqual(parseAgentIdentityRecord(key, JSON.parse(JSON.stringify(row))), row);
  }
  for (const invalid of [null, [], missingRequired, { ...record, v: 2 }, { ...record, v: "1" },
    { ...record, state: "unknown" }, { ...record, extra: true },
    { ...record, current: { ...first, extra: true } }, { ...record, current: { ...first, lifecycleUid: [lifecycleUid] } },
    { ...record, current: { ...first, via: "seat" } }, { ...record, owner: "alias" },
    { ...record, linkSeq: 0 }, { ...record, linkSeq: 1.5 }, { ...record, createdAt: 1.5 },
    { ...record, current: { ...first, linkedAt: 1.5 } }, { ...record, revokedAt: 2 },
    { ...revoked, revokedAt: undefined }, { ...revoked, revokedAt: 2.5 },
    { ...record, firstLaunchRegistrationId: undefined }, { ...record, firstLaunchRegistrationId: "" },
    { ...record, firstLaunchRegistrationId: "has\n" }, { ...record, firstLaunchRegistrationId: {} },
    { ...record, firstLaunchRegistrationId: "a".repeat(65) }, { ...record, launcherRegistrationId: "first_launcher-1" }]) {
    assert.throws(() => parseAgentIdentityRecord(key, invalid), TypeError);
  }
  assert.throws(() => parseAgentIdentityRecord(agentIdentityKey(otherUid), record), TypeError);

  const req: AgentLinkRequest = {
    agentUid, owner, actor: "new_seat", lifecycleUid: "c".repeat(26), authority: "owner",
    predecessor: "settled", now: 2, operationId, winner: null,
  };
  const pending = { state: "pending" as const, lifecycleUid: req.lifecycleUid, actor: req.actor, operationId: req.operationId };
  const occupied = { state: "occupied" as const, lifecycleUid, actor, operationId: winnerOperationId };
  assert.deepEqual(decideAgentLink(launched, { ...req, authority: "launcher", winner: pending }), {
    kind: "link", changed: true, record: {
      ...launched, linkSeq: 2, current: { lifecycleUid: req.lifecycleUid, actor: req.actor, linkedAt: 2, via: "launcher" },
    },
  });
  assert.deepEqual(decideAgentLink(record, { ...req, lifecycleUid, actor, operationId: occupied.operationId, predecessor: "live", winner: occupied }),
    { kind: "link", record, changed: false });
  for (const [name, request, kind] of [
    ["settled predecessor, fresh lifecycle", req, "link"],
    ["occupied winner, another lifecycle", { ...req, predecessor: "live", winner: occupied }, "conflict"],
    ["occupied winner, another operation on the same lifecycle", { ...req, lifecycleUid, actor, predecessor: "live", winner: occupied }, "conflict"],
    ["occupied winner contradicted by settlement", { ...req, winner: occupied }, "refuse"],
    ["live predecessor without a winner does not prove a retry", { ...req, lifecycleUid, actor, predecessor: "live" }, "conflict"],
    ["own pending operation cannot replace a live predecessor", { ...req, predecessor: "live", winner: pending }, "conflict"],
    ["settled lifecycle cannot be reused", { ...req, lifecycleUid }, "conflict"],
    ["unknown predecessor", { ...req, predecessor: "unknown" }, "unavailable"],
    ["occupied winner with unknown settlement", { ...req, predecessor: "unknown", winner: occupied }, "unavailable"],
    ["own pending operation with unknown settlement", { ...req, predecessor: "unknown", winner: pending }, "unavailable"],
    ["foreign pending operation", { ...req, winner: { ...pending, operationId: winnerOperationId } }, "refuse"],
    ["foreign pending operation with unknown settlement", { ...req, predecessor: "unknown", winner: { ...pending, operationId: winnerOperationId } }, "refuse"],
    ["pending operation with malformed ID", { ...req, winner: { ...pending, operationId: "bad" } }, "refuse"],
    ["pending operation with another actor", { ...req, winner: { ...pending, actor } }, "refuse"],
    ["pending operation with another lifecycle", { ...req, winner: { ...pending, lifecycleUid } }, "refuse"],
    ["inconsistent occupied winner", { ...req, winner: { ...occupied, actor: req.actor } }, "refuse"],
    ["agent credential", { ...req, authority: "agent" }, "refuse"],
    ["no authority", { ...req, authority: "none" }, "refuse"],
    ["another owner", { ...req, owner: `u_${"z".repeat(26)}` }, "refuse"],
    ["another ID", { ...req, agentUid: otherUid }, "refuse"],
    ["malformed target", { ...req, lifecycleUid: "alias" }, "refuse"],
    ["malformed now", { ...req, now: 1.5 }, "refuse"],
    ["malformed operation ID", { ...req, operationId: "this_op" }, "refuse"],
    ["missing winner observation", { ...req, winner: undefined as unknown as AgentLinkRequest["winner"] }, "refuse"],
  ] satisfies [string, AgentLinkRequest, string][]) {
    assert.equal(decideAgentLink(record, request).kind, kind, name);
  }
  assert.equal(decideAgentLink(revoked, req).kind, "refuse");
  assert.equal(decideAgentLink({ ...record, owner: "alias" }, req).kind, "refuse");
  assert.equal(decideAgentLink({ ...record, linkSeq: Number.MAX_SAFE_INTEGER }, req).kind, "refuse");
  assert.equal(record.current, first);
  console.log("✓ permanent agent ID grammar, closed records and link decisions");
}

// The chain record: a closed, create-only v1 record keyed by permanent ID. The auth ledger reads a
// managed row's chain through the same parser, and its cells drive it from the stored row. The cases
// only a live object can express (a hole, an accessor, a prototype, an extra property) are tested here.
{
  const uid = `ag_${"a".repeat(26)}`, other = `ag_${"b".repeat(26)}`, third = `ag_${"c".repeat(26)}`;
  const person = `u_${"d".repeat(26)}`, otherPerson = `u_${"e".repeat(26)}`;
  const agent = (id: string) => ({ kind: "agent", id }), human = (id: string) => ({ kind: "person", id });
  const cases: [string, unknown, boolean][] = [
    ["agents then a person last", [agent(other), agent(third), human(person)], true],
    ["the empty chain", [], true],
    ["a person alone", [human(person)], true],
    ["a person before the last entry", [human(person), agent(other)], false],
    ["a repeated agent", [agent(other), agent(other)], false],
    ["two persons, the first not last", [human(person), human(person)], false],
    ["a repeated agent before a last person, which reaches the duplicate check", [agent(other), agent(other), human(person)], false],
    ["the record's own agent", [agent(other), agent(uid)], false],
    ["an entry with an extra field", [{ ...agent(other), note: "x" }], false],
    ["an entry with no id", [{ kind: "agent" }], false],
    ["an unknown entry kind", [{ kind: "service", id: other }], false],
    ["an agent entry with a malformed ID", [agent("ag_short")], false],
    ["a person entry with an alias", [human("alice")], false],
    ["an entry whose id is not a string", [{ kind: "agent", id: 7 }], false],
    ["a chain that is not a list", { 0: agent(other) }, false],
    ["a person entry naming an agent ID", [human(other)], false],
    ["an agent entry naming a person key", [agent(person)], false],
  ];
  for (const [name, chain, accepted] of cases) {
    check(`chain case: ${name} is ${accepted ? "accepted" : "refused"}`, throws(() => parseAgentStartChain(chain, uid)) === !accepted);
  }
  const record = { v: 1, agentUid: uid, startChain: [agent(other), human(otherPerson)] };
  const key = agentChainKey(uid);
  check("chain record: a valid record parses to its input", JSON.stringify(parseAgentChainRecord(key, record)) === JSON.stringify(record));
  check("chain record: another agent's key is refused", throws(() => parseAgentChainRecord(agentChainKey(other), record)));
  check("chain record: an extra field is refused", throws(() => parseAgentChainRecord(key, { ...record, owner: person })));
  check("chain record: a missing chain is refused", throws(() => parseAgentChainRecord(key, { v: 1, agentUid: uid })));
  check("chain record: another version is refused", throws(() => parseAgentChainRecord(key, { ...record, v: 2 })));
  const entry = (proto: object | null) => Object.create(proto, { kind: { value: "agent", enumerable: true }, id: { value: other, enumerable: true } });
  check("chain record: an entry with a plain prototype is accepted", !throws(() => parseAgentChainRecord(key, { ...record, startChain: [entry(Object.prototype)] })));
  check("chain record: an entry that is not a plain object is refused", throws(() => parseAgentChainRecord(key, { ...record, startChain: [entry({})] })));
  check("chain record: the key is agentchain.<uid>, and a malformed ID has none", key === `agentchain.${uid}` && throws(() => agentChainKey(`${uid}.next`)));

  // Strict reading. Each refusal below sits beside the dense plain equivalent, which is accepted.
  const dense = () => [agent(other), human(person)];
  const sparse = (...slots: [number, unknown][]) => { const list: unknown[] = []; for (const [i, v] of slots) list[i] = v; return list; };
  const accessor = (): unknown[] => Object.defineProperty([agent(other)], 0, { get: () => agent(other), enumerable: true });
  const hidden = (): unknown[] => Object.defineProperty([agent(other)], 0, { value: agent(other), enumerable: false });
  class Listed extends Array<unknown> {}
  const subclass = (): unknown[] => Listed.from(dense());
  const reprototyped = (): unknown[] => Object.setPrototypeOf(dense(), null);
  const extra = (): unknown[] => Object.assign(dense(), { note: "x" });
  const marked = (): unknown[] => Object.assign(dense(), { [Symbol("x")]: 1 });
  const longer = (): unknown[] => { const list: unknown[] = [agent(other)]; list.length = 2; return list; };
  const input = dense();
  const read = parseAgentStartChain(input, uid);
  check("strict chain: a dense plain list is accepted unchanged in content", JSON.stringify(read) === JSON.stringify(dense()));
  check("strict chain: the result is a fresh copy of the list and of each entry", read !== input && read.every((entry, i) => entry !== input[i]));
  check("strict chain: a frozen dense plain list is accepted", !throws(() => parseAgentStartChain(Object.freeze(dense()), uid)));
  for (const [name, bad] of [
    ["a list with a hole at its only index", new Array(1)], ["a list with a hole before a later entry", sparse([1, human(person)])],
    ["a list whose length runs past its entries", longer()], ["a list whose entry is an accessor", accessor()],
    ["a list whose entry is not enumerable", hidden()], ["a subclassed list", subclass()],
    ["a list with another prototype", reprototyped()], ["a list with an extra string property", extra()],
    ["a list with a symbol property", marked()],
    ["a list whose entry has a symbol property", [Object.assign(agent(other), { [Symbol("x")]: 1 })]],
    ["a list whose entry has a hidden extra property", [Object.defineProperty(agent(other), "note", { value: "x", enumerable: false })]],
  ] satisfies [string, unknown][]) {
    check(`strict chain: ${name} is refused`, throws(() => parseAgentStartChain(bad, uid)));
    check(`strict chain record: ${name} is refused`, throws(() => parseAgentChainRecord(key, { ...record, startChain: bad })));
  }
  for (const [name, bad] of [["an actor alias", "alice"], ["a person key", person], ["an agent ID with a suffix", `${uid}.next`]]) {
    check(`strict chain: ${name} as the agent ID is refused`, throws(() => parseAgentStartChain(dense(), bad)));
  }
  check("strict chain: the agent ID check keeps a valid ID accepted", !throws(() => parseAgentStartChain(dense(), uid)));
  check("strict chain: with no agent ID the chain names nobody as itself, and with one it does",
    !throws(() => parseAgentStartChain([agent(uid)], undefined)) && throws(() => parseAgentStartChain([agent(uid)], uid)));
  check("strict chain: with no agent ID a repeat is still refused, and the chain without it is accepted",
    throws(() => parseAgentStartChain([agent(other), agent(other)], undefined)) && !throws(() => parseAgentStartChain([agent(other), agent(third)], undefined)));
  check("strict chain record: the dense plain record is accepted as a fresh copy",
    parseAgentChainRecord(key, record).startChain !== record.startChain && JSON.stringify(parseAgentChainRecord(key, record)) === JSON.stringify(record));
  check("strict chain record: a record naming a malformed agent ID is refused", throws(() => parseAgentChainRecord(key, { ...record, agentUid: "alice" })));
}

if (failures) {
  console.error(`principal-key smoke: ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("principal-key smoke: all checks passed");
process.exit(0);
