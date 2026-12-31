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

const ownRecord = () => ({ kind: "agent", id: goodAgent });
const notRecord = "admission starter must be a plain record";
const badKindMessage = "admission starter kind must be agent or person";
const badAgentId = "admission starter agent id is malformed";
const notData = (key: string) => `admission starter ${key} must be an own enumerable data property`;
const nullPrototypeRecord = (): Record<string, string> => {
  const record: Record<string, string> = Object.create(null);
  record.kind = "agent";
  record.id = goodAgent;
  return record;
};

// The member is enumerable, so a plain property read and a for-in reader would both see it. The
// define, the refusal and the delete share one synchronous block, so nothing else observes it.
function inheritedFromObjectPrototype(key: "kind" | "id", value: string, run: () => void): void {
  Object.defineProperty(Object.prototype, key, { value, enumerable: true, configurable: true, writable: false });
  try { run(); }
  finally {
    assert.equal(Reflect.deleteProperty(Object.prototype, key), true);
    assert.equal(Object.prototype.hasOwnProperty.call(Object.prototype, key), false);
  }
}

cell("S5", "an inherited kind or id is not a starter field", 5, (ok) => {
  ok(() => readsStarter(ownRecord()));
  ok(() => assert.equal(canonicalJson(admissionSnapshot(withStarter(nullPrototypeRecord())).starter), canonicalJson(ownRecord())));
  ok(() => refuses(Object.create(ownRecord()), notRecord));
  ok(() => inheritedFromObjectPrototype("id", goodAgent, () => {
    const starter: Record<string, unknown> = { kind: "agent" };
    assert.equal(starter.id, goodAgent);
    refuses(starter, badAgentId);
  }));
  ok(() => inheritedFromObjectPrototype("kind", "agent", () => {
    const starter: Record<string, unknown> = { id: goodAgent };
    assert.equal(starter.kind, "agent");
    refuses(starter, badKindMessage);
  }));
});

cell("S6", "a class instance or a record with another prototype is not a starter", 3, (ok) => {
  class Entity { kind = "agent"; id = goodAgent; }
  ok(() => readsStarter(ownRecord()));
  ok(() => refuses(new Entity(), notRecord));
  ok(() => refuses(Object.assign(Object.create({}), ownRecord()), notRecord));
});

cell("S7", "a non-enumerable member is not a starter field", 4, (ok) => {
  const hidden = (key: string): object => Object.defineProperty(ownRecord(), key, { value: 1, enumerable: false });
  const concealed = (key: "kind" | "id"): object => {
    const record = ownRecord();
    return Object.defineProperty(record, key, { value: record[key], enumerable: false });
  };
  ok(() => readsStarter(ownRecord()));
  ok(() => refuses(hidden("hidden"), "admission starter carries an unsupported field hidden"));
  ok(() => refuses(concealed("kind"), notData("kind")));
  ok(() => refuses(concealed("id"), notData("id")));
});

cell("S8", "a symbol member is not a starter field", 3, (ok) => {
  const tag = Symbol("extra");
  const message = "admission starter carries an unsupported field Symbol(extra)";
  ok(() => readsStarter(ownRecord()));
  ok(() => refuses({ ...ownRecord(), [tag]: 1 }, message));
  ok(() => refuses(Object.defineProperty(ownRecord(), tag, { value: 1, enumerable: false }), message));
});

cell("S9", "an accessor is not a starter field and is never called", 4, (ok) => {
  let calls = 0;
  const read = (value: string) => { calls++; return value; };
  ok(() => readsStarter(ownRecord()));
  ok(() => refuses({ kind: "agent", get id() { return read(goodAgent); } }, notData("id")));
  ok(() => refuses({ get kind() { return read("agent"); }, id: goodAgent }, notData("kind")));
  ok(() => assert.equal(calls, 0));
});

cell("S10", "a Proxy is not a starter and no trap runs", 10, (ok) => {
  let trapCalls = 0;
  const counted = <A extends unknown[], R>(trap: (...args: A) => R) => (...args: A): R => { trapCalls++; return trap(...args); };
  const datum = (value: string): PropertyDescriptor => ({ value, enumerable: true, configurable: true, writable: true });
  const reported = (key: string | symbol): string | undefined => (key === "kind" ? "agent" : key === "id" ? goodAgent : undefined);
  const target: object = {};
  const masquerade = new Proxy(target, {
    getPrototypeOf: counted(() => Object.prototype),
    setPrototypeOf: counted(() => false),
    isExtensible: counted(() => true),
    preventExtensions: counted(() => false),
    getOwnPropertyDescriptor: counted((_target: object, key: string | symbol) => { const value = reported(key); return value === undefined ? undefined : datum(value); }),
    defineProperty: counted(() => false),
    has: counted((_target: object, key: string | symbol) => reported(key) !== undefined),
    get: counted((_target: object, key: string | symbol) => reported(key)),
    set: counted(() => false),
    deleteProperty: counted(() => false),
    ownKeys: counted(() => ["kind", "id"]),
  });
  ok(() => readsStarter(ownRecord()));
  ok(() => refuses(masquerade, notRecord));
  ok(() => assert.equal(trapCalls, 0));
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  ok(() => refuses(revoked.proxy, notRecord));
  ok(() => assert.throws(() => Object.getPrototypeOf(revoked.proxy), TypeError));
  ok(() => assert.equal(Object.getPrototypeOf(masquerade), Object.prototype));
  ok(() => assert.deepEqual(Reflect.ownKeys(masquerade), Reflect.ownKeys(ownRecord())));
  ok(() => assert.deepEqual(Object.getOwnPropertyDescriptors(masquerade), Object.getOwnPropertyDescriptors(ownRecord())));
  ok(() => assert.deepEqual(Reflect.ownKeys(target), []));
  ok(() => assert.ok(trapCalls > 0));
});

console.log(`ISSUED SPACE SMOKE (${passed} passed, ${failed} failed)`);
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
