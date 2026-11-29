/**
 * Identity-foundation smoke: `assertValidOwnerToken` + the two-form `principalKey` serializer
 * (per-user-auth cutover prep — see .internal/plans/per-user-auth.md, §Identity model).
 *
 * Guards the two-form contract the owner+actor flip keys everything off:
 *   - the token alphabet is `[A-Za-z0-9_]+` — dots/wildcards are lane breakout, and `-` is
 *     RESERVED as the JetStream-name separator, so it must be rejected *inside* a token;
 *   - `principalKey` emits the subject/KV dot-form `<owner>.<actor>` and the JetStream-name
 *     form `<owner>-<actor>`, and both must be collision-free (bijective with the pair).
 * Broker-free; runs in the smoke:ci gate.
 * Run: pnpm smoke:principal-key
 */
import assert from "node:assert/strict";
import {
  agentIdentityKey, decideAgentLink, formatAgentUid, mintAgentUid, parseAgentIdentityRecord, parseAgentUid,
  type AgentIdentityRecord, type AgentLinkRequest,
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
  assert.equal(formatAgentUid(parseAgentUid(minted)), minted);
  assert.equal(parseAgentUid(agentUid), body);
  assert.equal(formatAgentUid(body), agentUid);
  assert.equal(formatAgentUid("234567".repeat(4) + "ab"), "ag_234567234567234567234567ab");
  for (const invalid of [null, undefined, 123, [body], body.slice(1), body + "a", body.toUpperCase(),
    `1${body.slice(1)}`, `8${body.slice(1)}`, `_${body.slice(1)}`, `${body}\n`, ` ${body}`]) {
    assert.throws(() => formatAgentUid(invalid), TypeError);
    assert.throws(() => parseAgentUid(typeof invalid === "string" ? `ag_${invalid}` : invalid), TypeError);
  }
  for (const invalid of [body, `AG_${body}`, `u_${body}`, `${agentUid}.next`]) {
    assert.throws(() => parseAgentUid(invalid), TypeError);
    assert.throws(() => agentIdentityKey(invalid), TypeError);
  }

  const lifecycleUid = "b".repeat(26);
  const owner = `u_${body}`;
  const actor = "seat";
  const first = Object.freeze({ lifecycleUid, actor, linkedAt: 1, via: "mint" as const });
  const record: AgentIdentityRecord = Object.freeze({
    v: 1, agentUid, owner, state: "active", linkSeq: 1, current: first, createdAt: 1,
  });
  const launched = Object.freeze({ ...record, launcherRegistrationId: "first_launcher-1" });
  const revoked = { ...record, state: "revoked" as const, revokedAt: 3 };
  const key = agentIdentityKey(agentUid);
  assert.equal(key, `agentid.${agentUid}`);
  for (const row of [record, launched, revoked]) {
    assert.deepEqual(parseAgentIdentityRecord(key, JSON.parse(JSON.stringify(row))), row);
  }
  for (const invalid of [null, [], { ...record, v: 2 }, { ...record, extra: true },
    { ...record, current: { ...first, extra: true } }, { ...record, current: { ...first, lifecycleUid: [lifecycleUid] } },
    { ...record, current: { ...first, via: "seat" } }, { ...record, owner: "alias" },
    { ...record, linkSeq: 0 }, { ...record, revokedAt: 2 }, { ...revoked, revokedAt: undefined },
    { ...record, launcherRegistrationId: undefined }, { ...record, launcherRegistrationId: "" },
    { ...record, launcherRegistrationId: "has\n" }, { ...record, launcherRegistrationId: {} }]) {
    assert.throws(() => parseAgentIdentityRecord(key, invalid));
  }
  assert.throws(() => parseAgentIdentityRecord(agentIdentityKey(formatAgentUid("z".repeat(26))), record), TypeError);

  const req: AgentLinkRequest = {
    agentUid, owner, actor: "new_seat", lifecycleUid: "c".repeat(26), authority: "owner",
    predecessor: "settled", now: 2, operationId: "this_op", winner: null,
  };
  const pending = { state: "pending" as const, lifecycleUid: req.lifecycleUid, actor: req.actor, operationId: req.operationId };
  const occupied = { state: "occupied" as const, lifecycleUid, actor, operationId: "prior_op" };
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
    ["live predecessor without a winner does not prove a retry", { ...req, lifecycleUid, actor, predecessor: "live" }, "conflict"],
    ["settled lifecycle cannot be reused", { ...req, lifecycleUid }, "conflict"],
    ["unknown predecessor", { ...req, predecessor: "unknown" }, "refuse"],
    ["occupied winner with unknown settlement", { ...req, predecessor: "unknown", winner: occupied }, "refuse"],
    ["foreign pending operation", { ...req, winner: { ...pending, operationId: "other_op" } }, "refuse"],
    ["pending operation with another actor", { ...req, winner: { ...pending, actor } }, "refuse"],
    ["pending operation with another lifecycle", { ...req, winner: { ...pending, lifecycleUid } }, "refuse"],
    ["inconsistent occupied winner", { ...req, winner: { ...occupied, actor: req.actor } }, "refuse"],
    ["agent credential", { ...req, authority: "agent" }, "refuse"],
    ["no authority", { ...req, authority: "none" }, "refuse"],
    ["another owner", { ...req, owner: `u_${"z".repeat(26)}` }, "refuse"],
    ["another ID", { ...req, agentUid: formatAgentUid("z".repeat(26)) }, "refuse"],
    ["malformed target", { ...req, lifecycleUid: "alias" }, "refuse"],
  ] satisfies [string, AgentLinkRequest, string][]) {
    assert.equal(decideAgentLink(record, request).kind, kind, name);
  }
  assert.equal(decideAgentLink(revoked, req).kind, "refuse");
  assert.equal(decideAgentLink({ ...record, linkSeq: Number.MAX_SAFE_INTEGER }, req).kind, "refuse");
  assert.equal(record.current, first);
  console.log("✓ permanent agent ID grammar, closed records and link decisions");
}

if (failures) {
  console.error(`principal-key smoke: ${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("principal-key smoke: all checks passed");
process.exit(0);
