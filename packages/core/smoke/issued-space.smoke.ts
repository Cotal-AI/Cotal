import assert from "node:assert/strict";
import {
  issuedEvidenceKey, issuedSourcePrefix, issuedSourceIndexKey, actorLedgerSource,
  openIssuedStore, type IssuedAuthorityRef, type IssuedSourceRef,
} from "../src/issued-authority.js";
import { canonicalJson } from "../src/canonical.js";
import { endpointToken } from "../src/endpoint-subjects.js";
import { admissionSnapshot, type RunAdmission } from "../src/run-admission.js";
import { token } from "../src/subjects.js";
import type { KV } from "@nats-io/kv";
import type { JetStreamManager } from "@nats-io/jetstream";
import { emitSentinel } from "@cotal-ai/smoke-kit";

let passed = 0, failed = 0;
function check(name: string, run: () => void): void {
  try { assert.doesNotThrow(run, name); passed++; console.log(`  ✓ ${name}`); }
  catch (error) {
    failed++;
    console.error(`  ✗ FAIL: ${name}`, error);
    console.error("COTAL_ISSUED_SPACE_FAILURE " + JSON.stringify({ name, errorName: (error as Error).name, message: (error as Error).message }));
  }
}
const space = "u_example-member";
const ref: IssuedAuthorityRef = { space, owner: "local", actor: "caller", uid: "a".repeat(26), generation: "b".repeat(32) };
const source: IssuedSourceRef = { space, bucket: `cotal_auth_${space}`, key: `cred.${ref.uid}` };
// Opening the real store constructs its methods without accessing either handle. Any unexpected
// I/O here throws, so these assertions cannot silently become synthetic store operations.
const untouched = new Proxy({}, { get() { throw new Error("unexpected broker I/O before a store operation"); } });
const open = (name: string) => openIssuedStore(untouched as KV, untouched as JetStreamManager, name);

check("issued reference accepts a canonical underscore space unchanged", () => {
  assert.equal(token(space), space);
  assert.equal(issuedEvidenceKey(ref), `v1.local.caller.${ref.uid}.${ref.generation}`);
});
check("issued source accepts a canonical underscore space unchanged", () => {
  assert.match(issuedSourcePrefix(source), /^bysource\.v1\.[a-f0-9]{64}\.$/);
  assert.equal(issuedSourceIndexKey(source, ref), issuedSourcePrefix(source) + issuedEvidenceKey(ref).slice(3));
  assert.equal(actorLedgerSource(space, ref.owner, ref.actor, ref.uid).space, space);
});
check("issued store accepts a canonical underscore space unchanged", () => {
  assert.equal(typeof open(space).stage, "function");
});
check("issued spaces retain the canonical routing alphabet without DNS length bounds", () => {
  for (const name of ["main", "UPPER_01", "_", "-leading", "trailing-", "a".repeat(65)]) {
    assert.equal(token(name), name);
    assert.doesNotThrow(() => issuedEvidenceKey({ ...ref, space: name }));
    assert.doesNotThrow(() => issuedSourcePrefix({ ...source, space: name }));
    assert.doesNotThrow(() => open(name));
  }
});
check("issued reference rejects wildcard separator whitespace and malformed spaces", () => {
  for (const name of ["", "*", ">", "a.b", "a/b", "a\\b", "a:b", " main", "main ", "a b", "a\n", "a\0", "é", 1, null, ["main"]])
    assert.throws(() => issuedEvidenceKey({ ...ref, space: name as string }));
});
check("issued source rejects wildcard separator whitespace and malformed spaces", () => {
  for (const name of ["", "*", ">", "a.b", "a/b", "a\\b", "a:b", " main", "main ", "a b", "a\n", "a\0", "é", 1, null, ["main"]])
    assert.throws(() => issuedSourcePrefix({ ...source, space: name as string }));
});
check("issued store rejects wildcard separator whitespace and malformed spaces", () => {
  for (const name of ["", "*", ">", "a.b", "a/b", "a\\b", "a:b", " main", "main ", "a b", "a\n", "a\0", "é", 1, null, ["main"]])
    assert.throws(() => open(name as string));
});
check("issued source foreign space and malformed bucket or key still refuse", () => {
  assert.throws(() => issuedSourceIndexKey({ ...source, space: "foreign_space" }, ref), /foreign space/);
  for (const bucket of ["", "*", "a.b", "a/b", "a".repeat(129)])
    assert.throws(() => issuedSourcePrefix({ ...source, bucket }));
  for (const key of ["", "*", ">", "a..b", "a/b", "a ", "a".repeat(1025)])
    assert.throws(() => issuedSourcePrefix({ ...source, key }));
});
check("issued caller principal lifecycle and generation grammars are unchanged", () => {
  assert.throws(() => issuedEvidenceKey({ ...ref, owner: "bad-owner" }));
  assert.throws(() => issuedEvidenceKey({ ...ref, actor: "bad.actor" }));
  assert.throws(() => issuedEvidenceKey({ ...ref, uid: "invalid" }));
  assert.throws(() => issuedEvidenceKey({ ...ref, generation: "B".repeat(32) }));
});
check("endpoint DNS grammar remains distinct from canonical space grammar", () => {
  assert.equal(endpointToken("com.example.endpoint"), "com_example_endpoint");
  for (const name of [space, "UPPER", "_", "-leading", "trailing-", "a".repeat(65), "*", ">", "a/b"])
    assert.throws(() => endpointToken(name));
});
const caller = { owner: ref.owner, actor: ref.actor, uid: ref.uid, generation: ref.generation };
const admission = (name: string, endpoint = "manager"): RunAdmission => ({
  version: 1, space: name, endpoint, runId: `run-${"c".repeat(32)}`, instanceId: "d".repeat(26),
  caller,
  ceiling: { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } },
  provenance: { kind: "issued", ref: { ...ref, space: name }, resolvedRevision: 1 }, admittedAt: 1,
});
check("run admission preserves canonical spaces without endpoint DNS restrictions", () => {
  for (const name of [space, "cotal_cloud", "main", "UPPER_01", "_", "-leading", "trailing-", "a".repeat(65)])
    assert.equal(admissionSnapshot(admission(name)).space, name);
});
check("run admission rejects noncanonical spaces instead of sanitizing them", () => {
  for (const name of ["", "*", ">", "a.b", "a/b", "a\\b", "a:b", " main", "main ", "a b", "a\n", "a\0", "é", 1, null, ["main"]])
    assert.throws(() => admissionSnapshot(admission(name as string)));
});
check("run admission still enforces the distinct endpoint DNS grammar", () => {
  assert.equal(admissionSnapshot(admission("main", "com.example.endpoint")).endpoint, "com.example.endpoint");
  for (const name of [space, "UPPER", "_", "-leading", "trailing-", "a".repeat(65), "*", ">", "a/b"])
    assert.throws(() => admissionSnapshot(admission("main", name)));
});

const goodAgent = `ag_${"a".repeat(26)}`;
const goodPerson = `u_${"b".repeat(26)}`;
const base = admission("main");
const withStarter = (starter: unknown) => ({ ...base, starter });
const refuses = (starter: unknown, message: string) => assert.throws(() => admissionSnapshot(withStarter(starter)), { name: "Error", message });
const readsStarter = (starter: { kind: string; id: string }) => {
  const snap = admissionSnapshot(withStarter(starter));
  assert.equal(canonicalJson(snap.starter), canonicalJson(starter));
};
// Each cell counts what it checked, and fails if a branch was skipped.
function cell(id: string, title: string, expected: number, run: (ok: (fn: () => void) => void) => void): void {
  check(`${id}: ${title}`, () => {
    let n = 0;
    run((fn) => { fn(); n++; });
    assert.equal(n, expected, `${id} ran ${n} checks, expected ${expected}`);
    console.log(`    ${id}: ${n} checks`);
  });
}

cell("S1", "an admission without a starter reads as it always did", 5, (ok) => {
  const snap = admissionSnapshot(base);
  ok(() => assert.equal(snap.space, "main"));
  ok(() => assert.equal(Object.hasOwn(snap, "starter"), false));
  ok(() => assert.equal(canonicalJson(snap), canonicalJson(base)));
  const withAgent = admissionSnapshot(withStarter({ kind: "agent", id: goodAgent }));
  ok(() => assert.equal(canonicalJson(withAgent.starter), canonicalJson({ kind: "agent", id: goodAgent })));
  ok(() => assert.notEqual(canonicalJson(withAgent), canonicalJson(base)));
});

cell("S2", "an agent starter reads as a frozen copy", 9, (ok) => {
  const input = { kind: "agent", id: goodAgent };
  const snap = admissionSnapshot(withStarter(input));
  ok(() => assert.equal(canonicalJson(snap.starter), canonicalJson({ kind: "agent", id: goodAgent })));
  ok(() => assert.equal(Object.isFrozen(snap.starter), true));
  ok(() => assert.notEqual(snap.starter, input));
  ok(() => assert.equal(canonicalJson(snap), canonicalJson(withStarter({ kind: "agent", id: goodAgent }))));
  input.id = `ag_${"c".repeat(26)}`;
  ok(() => assert.equal(snap.starter?.id, goodAgent));
  for (const id of [`ag_${"a".repeat(25)}`, `ag_${"A".repeat(26)}`, `ag_${"a".repeat(27)}`, `ag_${"1".repeat(26)}`])
    ok(() => refuses({ kind: "agent", id }, "admission starter agent id is malformed"));
});

cell("S3", "a person starter reads as a frozen copy", 10, (ok) => {
  const input = { kind: "person", id: goodPerson };
  const snap = admissionSnapshot(withStarter(input));
  ok(() => assert.equal(canonicalJson(snap.starter), canonicalJson({ kind: "person", id: goodPerson })));
  ok(() => assert.equal(Object.isFrozen(snap.starter), true));
  ok(() => assert.notEqual(snap.starter, input));
  ok(() => assert.equal(canonicalJson(snap), canonicalJson(withStarter({ kind: "person", id: goodPerson }))));
  input.id = `u_${"c".repeat(26)}`;
  ok(() => assert.equal(snap.starter?.id, goodPerson));
  for (const id of [`u_${"b".repeat(25)}`, `u_${"B".repeat(26)}`, `u_${"b".repeat(27)}`, `p_${"b".repeat(26)}`, `u_${"1".repeat(26)}`])
    ok(() => refuses({ kind: "person", id }, "admission starter person id is malformed"));
});

cell("S4", "any other starter makes the admission unreadable", 22, (ok) => {
  const notEntity = "admission starter must be a plain record";
  const badKind = "admission starter kind must be agent or person";
  const cases: ReadonlyArray<readonly [string, unknown, string]> = [
    ["endpoint kind", { kind: "endpoint", id: goodAgent }, badKind],
    ["unknown kind", { kind: "robot", id: goodAgent }, badKind],
    ["missing id", { kind: "agent" }, "admission starter agent id is malformed"],
    ["missing kind", { id: goodAgent }, badKind],
    ["extra member", { kind: "agent", id: goodAgent, extra: 1 }, "admission starter carries an unsupported field extra"],
    ["null", null, notEntity],
    ["array", [{ kind: "agent", id: goodAgent }], notEntity],
    ["string", goodAgent, notEntity],
    ["number", 1, notEntity],
    ["agent kind with a person key", { kind: "agent", id: goodPerson }, "admission starter agent id is malformed"],
    ["person kind with an agent ID", { kind: "person", id: goodAgent }, "admission starter person id is malformed"],
  ];
  for (const [, starter, message] of cases) {
    ok(() => readsStarter({ kind: "agent", id: goodAgent }));
    ok(() => refuses(starter, message));
  }
});

console.log(`ISSUED SPACE SMOKE (${passed} passed, ${failed} failed)`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
