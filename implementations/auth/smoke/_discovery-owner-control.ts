import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readDiscoveryDecision } from "../src/discovery-decision.js";
import { discoveryOwnerControl } from "../src/discovery-owner-control.js";

type Store = Parameters<typeof discoveryOwnerControl>[0];
type Snapshot = Parameters<Parameters<Store["transact"]>[0]>[0];
type Operation = NonNullable<ReturnType<Parameters<Store["transact"]>[0]>["append"]>;
type Receipt = Extract<Operation, { kind: "decision" }>["receipt"];
type ObserveClose = Parameters<typeof discoveryOwnerControl>[1];
type Control = ReturnType<typeof discoveryOwnerControl>;
type Input = Parameters<Control["write"]>[1];
type OwnerRead = Extract<Awaited<ReturnType<Control["read"]>>, { status: "read" }>;

interface Fixture {
  caller: Extract<Parameters<Control["write"]>[0], { kind: "person" }>;
  scope: Store["scope"];
  open(observeClose?: ObserveClose): Control;
  discovery(): ReturnType<typeof readDiscoveryDecision>;
  operations(): Operation[];
  standing: Map<string, string>;
  uncertain: Set<string>;
  lookups(): number;
  accesses(): number;
  loseReply(): void;
  setMixed(): void;
  changePolicy(): void;
  seedLegacy(state?: Input["state"], revision?: number, changed?: boolean): void;
  overrideDecision(decision: Snapshot["decision"]): void;
  close(): void;
}

export const discoveryFixtureBirth = "birth-one";
const birth = discoveryFixtureBirth;
const owner = `u_${"a".repeat(26)}`;
const nextOwner = `u_${"b".repeat(26)}`;
export const discoveryFixtureInput = (requestId: string, state: Input["state"] = "off", expectedRevision = 0): Input =>
  ({ requestId, state, expectedRevision, birth, tenure: "tenure-one" });
const input = discoveryFixtureInput;
const observed: ObserveClose = async position => ({ ...position, closed: true, laterStartsFenced: true });

export function discoveryControlFixture(space: string, account = `account-${space}`): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "cotal-discovery-"));
  const path = join(dir, "operations.json");
  const scope = { account, space };
  const caller = { ...scope, kind: "person", id: owner } as const;
  const standing = new Map([[owner, "tenure-one"]]);
  const uncertain = new Set<string>();
  let legacy: Omit<Receipt, "birth" | "inputDigest" | "effectiveChangeId"> | undefined;
  let override: Snapshot["decision"] | undefined;
  let policyRevision = 0, onReady = true, lookups = 0, accesses = 0, loseReply = false;
  writeFileSync(path, "[]");
  const operations = () => JSON.parse(readFileSync(path, "utf8")) as Operation[];
  const receipts = (rows: Operation[]) => rows.filter(row => row.kind === "decision");
  const discovery = () => readDiscoveryDecision(async () => ({ birth, receipts: [
    ...(legacy ? [{ kind: "legacy" as const, row: legacy, provenBirth: birth }] : []),
    ...receipts(operations()).map(row => ({ kind: "native" as const, row: row.receipt })),
  ] }));
  const open = (observeClose: ObserveClose = observed): Control => discoveryOwnerControl({ scope, async transact(decide) {
    accesses++;
    const log = operations();
    const writes = receipts(log);
    const effective = writes.findLast(row => row.receipt.changed);
    const native = writes.at(-1)?.receipt;
    const latest = native ?? legacy;
    const legacyCloseOperation = log.findLast(row => row.kind === "legacy-close");
    const decision: Snapshot["decision"] = latest ? {
      state: latest.state, revision: latest.revision,
      ...(native ? { effectiveChangeId: native.effectiveChangeId } : {}),
      ...(legacy?.changed && legacy.revision === latest.revision ? { legacyChangeRequestId: legacy.requestId } : {}),
      ...(legacy?.state === "off" && latest.state === "off" && !effective ? { legacyOff: true } : {}),
      ...(effective ? { operation: effective.number } : {}),
    } : { state: "on", revision: 0, effectiveChangeId: null };
    const { result, append } = decide({ birth, lastOperation: log.length, policyRevision, onReady, decision: override ?? decision, legacyCloseOperation,
      now: 1000 + log.length, ownerTenure: key => standing.get(key),
      closeOperation: number => log.filter(row => row.kind !== "registry-ack").find(row => row.number === number),
      closeAcknowledged: (number, revision) => log.some(row => row.kind === "registry-ack" && row.target === number
        && row.policyRevision === revision && row.outcome === "complete"),
      request: (requestedBirth, id) => {
        lookups++;
        if (requestedBirth === "prior-birth" && id === legacy?.requestId && legacy)
          return { status: "committed", receipt: { ...legacy, birth: requestedBirth } };
        if (requestedBirth !== birth) return { status: "absent" };
        const receipt = writes.find(row => row.receipt.requestId === id)?.receipt ?? (legacy?.requestId === id ? legacy : undefined);
        if (receipt) return { status: "committed", receipt };
        return { status: uncertain.has(id) ? "uncertain" : "absent" };
      },
    });
    if (append) {
      assert.equal(append.number, log.length + 1);
      writeFileSync(`${path}.next`, JSON.stringify([...log, append]));
      renameSync(`${path}.next`, path);
      if (loseReply) { loseReply = false; throw new Error("fixture lost commit reply"); }
    }
    return result;
  } }, observeClose);
  return { caller, scope, open, discovery, operations, standing, uncertain,
    lookups: () => lookups, accesses: () => accesses, loseReply: () => { loseReply = true; },
    setMixed: () => { onReady = false; }, changePolicy: () => { policyRevision++; },
    overrideDecision: decision => { override = decision; },
    seedLegacy: (state = "off", revision = 0, changed = revision > 0) => { legacy = { v: 1, revision, state, changed,
      actor: { kind: "person", id: owner }, tenure: "tenure-one", requestId: "old-stop", at: 1 }; },
    close: () => rmSync(dir, { recursive: true }),
  };
}

async function write(f: Fixture, c: Control, request: Input) {
  const result = await c.write(f.caller, request);
  assert.equal(result.status, "accepted");
  return result.receipt;
}

async function read(f: Fixture, c: Control, requestId?: string): Promise<OwnerRead> {
  const result = await c.read(f.caller, requestId ? { birth, requestId } : undefined);
  assert.equal(result.status, "read");
  return result;
}

export function assertOffEnforcement(current: OwnerRead["current"], expected: "pending" | "in-force"): void {
  assert.equal(current.state, "off");
  assert.ok("enforcement" in current, "an Off read must report enforcement");
  assert.equal(current.enforcement, expected);
}

async function checkReplay(f: Fixture) {
  const c = f.open();
  assert.equal((await read(f, c)).current.state, "on");
  assert.deepEqual(f.operations(), []);
  assert.deepEqual((await read(f, c, "first")).request, { status: "absent" });
  f.uncertain.add("first");
  assert.deepEqual((await read(f, c, "first")).request, { status: "uncertain" });
  assert.deepEqual(await c.write(f.caller, input("first")), { status: "unavailable" });
  assert.deepEqual(f.operations(), []);
  f.uncertain.delete("first");
  const stop = input("first", "off", 7);
  f.loseReply();
  await assert.rejects(() => c.write(f.caller, stop), /lost commit reply/);
  const restarted = f.open();
  const pending = await read(f, restarted, "first");
  assert.equal(pending.request?.status, "committed");
  assert.equal(pending.request.receipt.changed, true);
  assertOffEnforcement(pending.current, "pending");

  const repeated = await write(f, restarted, input("repeat"));
  assert.equal(repeated.changed, false);
  assert.equal(repeated.effectiveChangeId, "first");
  assert.equal(f.operations().at(-1)?.number, 2);
  assert.deepEqual((await read(f, restarted)).current, pending.current);
  await write(f, c, input("on", "on", 1));
  assert.deepEqual(await write(f, restarted, stop), pending.request.receipt);
  assert.equal((await read(f, c)).current.state, "on");
  for (const invalid of [{ ...stop, expectedRevision: 1 }, { ...stop, birth: "prior-birth" },
    { ...stop, tenure: "prior-tenure" }, input("stale-on", "on", 1)]) {
    assert.deepEqual(await c.write(f.caller, invalid), { status: "conflict" });
  }
  const before = f.lookups();
  f.standing.delete(owner);
  f.standing.set(nextOwner, "tenure-two");
  const successor = { ...f.caller, id: nextOwner };
  assert.deepEqual(await c.write(f.caller, stop), { status: "refused" });
  assert.deepEqual(await c.read(f.caller, { birth, requestId: "first" }), { status: "refused" });
  assert.equal(f.lookups(), before);
  assert.deepEqual(await c.write(successor, { ...stop, tenure: "tenure-two" }), { status: "conflict" });
  f.standing.set(owner, "tenure-three");
  assert.deepEqual(await c.write(f.caller, stop), { status: "conflict" });
  assert.equal(f.operations().length, 3);
}

async function checkLegacyRepeat(state: Input["state"]) {
  const f = discoveryControlFixture(`legacy-${state}`);
  try {
    f.seedLegacy(state, 1);
    const c = f.open();
    const legacy = { state, revision: 1 };
    assert.deepEqual(await f.discovery(), legacy);
    const receipt = await write(f, c, input("repeat", state, 1));
    assert.equal(receipt.changed, false);
    assert.equal(receipt.effectiveChangeId, "old-stop");
    assert.deepEqual(await f.discovery(), { ...legacy, effectiveChangeId: "old-stop" });
    const original = await read(f, c, "old-stop");
    assert.equal(original.request?.status, "committed");
    assert.equal(Object.hasOwn(original.request.receipt, "effectiveChangeId"), false);
  } finally { f.close(); }
}

async function checkInvalidSnapshot() {
  const f = discoveryControlFixture("invalid");
  try {
    const c = f.open();
    for (const decision of [{ state: "off", revision: -1 }, { state: "off", revision: 1, effectiveChangeId: null },
      { state: "off", revision: 1, effectiveChangeId: "" }] as const) {
      f.overrideDecision(decision);
      assert.deepEqual(await c.write(f.caller, input("stop")), { status: "unavailable" });
      assert.deepEqual(await c.read(f.caller), { status: "unavailable" });
    }
    f.seedLegacy("off", 1, false);
    f.overrideDecision({ state: "off", revision: 1 });
    assert.deepEqual(await c.write(f.caller, input("no-proven-id")), { status: "unavailable" });
    assert.deepEqual(await f.discovery(), { state: "off", revision: 1 });
    f.standing.set(owner, "");
    const before = f.lookups();
    assert.deepEqual(await c.write(f.caller, { ...input("empty-tenure"), tenure: "" }), { status: "refused" });
    assert.equal(f.lookups(), before);
    assert.deepEqual(f.operations(), []);
  } finally { f.close(); }
}

async function checkFence(f: Fixture, foreign: Fixture) {
  const c = f.open();
  await write(f, c, input("first"));
  let release: (() => void) | undefined;
  const held = f.open(position => new Promise(resolve => {
    release = () => { void observed(position).then(resolve); };
  }));
  const late = held.acknowledgeClose({ birth, operation: 1 });
  assert.ok(release);
  await write(f, c, input("on", "on", 1));
  const latest = await write(f, c, input("last"));
  assert.equal(latest.revision, 3);
  release();
  assert.equal(await late, "superseded");
  assertOffEnforcement((await read(f, c)).current, "pending");
  const wrongTenant = f.open(position => observed({ ...position, ...foreign.scope }));
  assert.equal(await wrongTenant.acknowledgeClose({ birth, operation: 3 }), "unconfirmed");
  const wrongNumber = f.open(position => observed({ ...position, operation: 1 }));
  assert.equal(await wrongNumber.acknowledgeClose({ birth, operation: 3 }), "unconfirmed");
  assert.equal(await c.acknowledgeClose({ birth, operation: 3 }), "complete");
  assertOffEnforcement((await read(f, f.open())).current, "in-force");
  assert.equal(await f.open().acknowledgeClose({ birth, operation: 3 }), "complete");
  assert.equal(f.operations().length, 5);
  f.changePolicy();
  assert.equal(await c.acknowledgeClose({ birth, operation: 3 }), "superseded");
  assertOffEnforcement((await read(f, c)).current, "pending");
}

async function checkMixedAndTenants(f: Fixture, foreign: Fixture) {
  f.seedLegacy();
  const c = f.open();
  const legacy = await f.discovery();
  assert.deepEqual(legacy, { state: "off", revision: 0 });
  assert.equal((await read(f, c)).current.state, "off");
  const old = await write(f, c, input("old-stop"));
  assert.equal(Object.hasOwn(old, "inputDigest"), false);
  assert.deepEqual(f.operations(), []);
  f.setMixed();
  assert.deepEqual(await c.write(f.caller, input("on", "on")), { status: "unavailable" });
  assert.deepEqual(f.operations(), []);
  const stop = await write(f, c, input("first"));
  assert.equal(stop.changed, false);
  assert.equal(stop.revision, 0);
  assert.equal(stop.effectiveChangeId, null);
  assertOffEnforcement((await read(f, c)).current, "pending");
  assert.equal(await c.reconcileLegacyClose(birth), "complete");
  assertOffEnforcement((await read(f, f.open())).current, "in-force");
  assert.equal(await f.open().reconcileLegacyClose(birth), "complete");
  assert.deepEqual(f.operations().map(row => row.kind), ["decision", "legacy-close", "registry-ack"]);
  const lookups = f.lookups();
  const prior = await c.read(f.caller, { birth: "prior-birth", requestId: "old-stop" });
  assert.equal(prior.status, "read");
  assert.deepEqual(prior.request, { status: "absent" });
  assert.equal(f.lookups(), lookups);
  const other = foreign.open();
  const count = foreign.accesses();
  assert.deepEqual(await other.write(f.caller, input("first")), { status: "refused" });
  assert.deepEqual(await other.read(f.caller, { birth, requestId: "first" }), { status: "refused" });
  assert.equal(foreign.accesses(), count);
  assert.deepEqual(await other.write({ ...foreign.caller, kind: "other" }, input("first")), { status: "refused" });
  assert.deepEqual(await other.write({ ...foreign.caller, id: nextOwner }, input("first")), { status: "refused" });
  assert.deepEqual((await read(foreign, other, "first")).request, { status: "absent" });
  foreign.setMixed();
  assert.deepEqual(await other.write(foreign.caller, input("on", "on")), { status: "unavailable" });
  assert.equal((await write(foreign, other, input("first"))).changed, true);
}

export async function checkDiscoveryOwnerControl(): Promise<void> {
  const fixtures = [discoveryControlFixture("replay"), discoveryControlFixture("fence"), discoveryControlFixture("mixed"),
    discoveryControlFixture("mixed", "foreign-account")];
  try {
    await checkReplay(fixtures[0]!);
    await checkFence(fixtures[1]!, fixtures[3]!);
    await checkMixedAndTenants(fixtures[2]!, fixtures[3]!);
    await checkLegacyRepeat("off");
    await checkLegacyRepeat("on");
    await checkInvalidSnapshot();
  } finally { for (const fixture of fixtures) fixture.close(); }
}
