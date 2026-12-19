import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, ContractInvalidError, EpEnvelopeError, epjSubject, epRequestSubject, mintGeneration, mintLifecycleUid, VOID_SCHEMA_DIGEST,
  type EndpointGateRow, type ServiceGateAuthority } from "@cotal-ai/core";
import { absent, caller, endpoint, fixture, i1, i2, i3, owner, publish, row, space, status } from "./resolve-fixture.js";

const fixed = { code: "permission-denied", message: "not visible", details: undefined };
const throughBinding = ["ceiling", "view", "policy", "bindings", `binding:${endpoint}`];
const throughCurrent = [...throughBinding, "see", "current"];
const v2Status = { ...status, effect: "read" as const };
const log = { ...status, name: "log" };

async function refusal(ask: Promise<unknown>) {
  try {
    await ask;
  } catch (error) {
    assert.ok(error instanceof EpEnvelopeError, error instanceof Error ? error.message : String(error));
    return { ...error.toEpError(), details: error.details };
  }
  assert.fail("expected a resolve refusal");
}

function statusFields(instanceId: string, version: 1 | 2 = 1) {
  return { instanceId, state: "ready", artifacts: "verified", protocol: { v: version } };
}

for (const { label, other, expected } of [
  { label: "a matching verified v1 declaration strips effect", other: status, expected: status },
  { label: "an unrelated verified v1 declaration leaves the v2 effect", other: log, expected: v2Status },
]) {
  test(`13.14.2: ${label}, without an instance mapping`, async () => {
    const f = fixture([{ instanceId: i2, version: 1, commands: [other] }, { instanceId: i1, version: 2, commands: [v2Status] }]);
    assert.deepEqual(await f.ask(), { source: "recorded-ceiling-and-see", rows: [{ endpoint, owner,
      instances: [statusFields(i1, 2), statusFields(i2)], commands: [{ name: "status", declarations: [expected] }],
    }] });
  });
}

test("13.14.2: distinct declarations are closed, deduplicated and canonically ordered", async () => {
  const targeted = { ...status, targeted: true, modes: ["self"], capability: "other" };
  const f = fixture([
    { instanceId: i1, version: 1, commands: [{ ...targeted, injected: "discard me" }] },
    { instanceId: i2, version: 2, commands: [v2Status] },
    { instanceId: i3, version: 1, commands: [targeted] },
  ]);
  const declarations = [targeted, v2Status].sort((a, b) => canonicalJson(a) < canonicalJson(b) ? -1 : 1);
  assert.deepEqual((await f.ask()).rows[0].commands, [{ name: "status", declarations }]);
});

test("13.14.1: hidden pin discloses only status; allowed row includes all registrations and digests", async () => {
  const run = { ...status, name: "run" }, admin = { ...status, name: "admin" };
  const full = fixture([
    { instanceId: i1, version: 1, commands: [status, run, admin] },
    { instanceId: i2, version: 1, commands: [status, run, admin] },
    { instanceId: i3, version: 1, commands: [log] },
  ]);
  const stripped = fixture([i1, i2, i3].map((instanceId) => ({ instanceId, version: 1, commands: [status] })));
  full.config.ceiling = full.config.current = stripped.config.ceiling = stripped.config.current = publish(row("status", { instanceId: i1 }));
  const hidden = await full.ask();
  assert.equal(JSON.stringify(hidden), JSON.stringify(await stripped.ask()));
  assert.deepEqual(hidden.rows[0], { endpoint, owner, instances: [i1, i2, i3].map((id) => statusFields(id)),
    commands: [{ name: "status", declarations: [status] }] });

  full.config.see = true;
  const visible = (await full.ask()).rows[0];
  assert.deepEqual(visible.instances, [i1, i2, i3].map((id) => ({ ...statusFields(id), clusterDigests: full.records.get(id)!.clusterDigests })));
  assert.equal(visible.owner, owner);
  assert.deepEqual(visible.commands, [{ name: "status", class: "ephemeral", instances: [i1],
    forms: [{ rail: "ep.v1", route: "inst", literals: { instanceId: [i1], nonce: [] }, covered: [{ instanceId: i1, nonce: "*" }] }],
  }]);
  full.config.current = publish();
  assert.deepEqual((await full.ask()).rows[0].commands, []);
  full.config.see = false;
  assert.deepEqual(await refusal(full.ask()), fixed);
});

test("13.14.3: matching names on different subjects do not intersect", async () => {
  for (const [left, right] of [[row("status", "all"), row("status")],
    [row("status", { instanceId: i1 }), row("status", { instanceId: i2 })]]) {
    const f = fixture();
    f.config.ceiling = publish(left!);
    f.config.current = publish(right!);
    assert.deepEqual(await refusal(f.ask()), fixed);
    assert.deepEqual(f.events, throughCurrent);
  }
});

test("13.20: both sets pin the caller, respect denies and share one witness across wildcards", async () => {
  const f = fixture();
  const concrete = epRequestSubject(space, { route: { mode: "one" }, endpoint, command: "status", caller,
    target: { mode: "exact", tOwner: "u_owner", tActor: "target", tUid: i1 }, nonce: "A".repeat(22) });
  const left = concrete.replace(".target.", ".*."), right = concrete.replace(".u_owner.", ".*.");
  f.config.ceiling = publish(left);
  f.config.current = publish(right);
  assert.deepEqual((await f.ask()).rows[0].commands, [{ name: "status", declarations: [status] }]);
  for (const [a, b] of [[{ ...publish(left), deny: [concrete] }, publish(right)],
    [publish(left), { ...publish(right), deny: [concrete] }],
    [publish(left), publish(right.replace(caller.generation, mintGeneration(Math.floor(Date.now() / 1000) + 3600)))],
    [publish(left), publish(right.replace(`.${caller.actor}.`, ".different_actor."))]] as const) {
    f.config.ceiling = a;
    f.config.current = b;
    assert.deepEqual(await refusal(f.ask()), fixed);
  }
});

test("13.20: legacy and journal service rails can each supply a literal name", async () => {
  const { owner: callerOwner, actor, uid } = caller;
  const legacy = epRequestSubject(space, { route: { mode: "all" }, endpoint, command: "status",
    caller: { owner: callerOwner, actor, uid }, nonce: "A".repeat(22) });
  const journal = epjSubject(space, { endpoint, command: "status", caller });
  const f = fixture();
  for (const pattern of [legacy, journal]) {
    f.config.ceiling = f.config.current = publish(pattern);
    assert.deepEqual((await f.ask()).rows[0].commands, [{ name: "status", declarations: [status] }]);
  }
  f.config.ceiling = publish(legacy);
  assert.deepEqual(await refusal(f.ask()), fixed);
});

test("13.14.4: literal call rights do not require a matching declaration or rail", async () => {
  const run = { ...status, class: "journal", name: "run", admissionCeiling: { maxBytes: 16, maxDepth: 3, maxItems: 2 } };
  for (const reverse of [false, true]) {
    const f = fixture([{ instanceId: i1, version: 1, commands: [run] }]);
    const literal = publish(row("run"), row("status")), wildcard = publish(row("*"));
    [f.config.ceiling, f.config.current] = reverse ? [wildcard, literal] : [literal, wildcard];
    assert.deepEqual((await f.ask()).rows[0].commands, [{ name: "run", declarations: [run] }, { name: "status", declarations: [] }]);
  }
});

test("13.14.4,14: a wildcard shared only on a literal name does not require records in step 3", async () => {
  const f = fixture([{ instanceId: i1, version: 1, commands: [log] }]);
  f.config.ceiling = publish(row("status"), row("*", "all"));
  f.config.current = publish(row("*"));
  f.faults.set(`svc:${i1}`, new Error("read fault"));
  assert.equal((await refusal(f.ask())).code, "unavailable");
  f.faults.clear();
  f.config.ceiling = f.config.current = publish("cotal.regresolve.ep.v1.one.svc_example.>");
  const expected = [{ name: "log", declarations: [log] }];
  assert.deepEqual((await f.ask()).rows[0].commands, expected);
  f.config.current = { ...f.config.current, deny: [row("log")] };
  // The '*' request deny does not cover targeted forms permitted by the trailing wildcard.
  assert.deepEqual((await f.ask()).rows[0].commands, expected);
  f.config.current = { ...f.config.current, deny: ["cotal.regresolve.ep.v1.one.svc_example.log.>"] };
  f.events.length = 0;
  assert.deepEqual(await refusal(f.ask()), fixed);
  assert.ok(!f.events.some((event) => /^(status|gate):/.test(event)));
});

test("13.14.7: principal requests never count and principal declarations are ignored", async () => {
  const f = fixture([{ instanceId: i1, version: 1, commands: [{ ...status, authorities: ["owner"] }] }]);
  f.config.ceiling = f.config.current = publish("cotal.regresolve.ep.prin.>");
  assert.deepEqual(await refusal(f.ask()), fixed);
  assert.deepEqual(f.events, [...throughBinding, "see"]);
  f.config.ceiling = f.config.current = publish(row("*"));
  assert.deepEqual(await refusal(f.ask()), fixed);
  f.config.see = true;
  assert.deepEqual((await f.ask()).rows[0].commands, []);
});

test("13.14.12 / 15.7.3,5: a ceiling without a callable request stops before current rows or service records", async () => {
  for (const label of ["current", `svc:${i1}`, `gate:${i1}`, "see"]) {
    const f = fixture();
    f.config.ceiling = publish(row("describe"));
    f.faults.set(label, new Error("unreadable"));
    assert.deepEqual(await refusal(f.ask()), fixed);
    assert.deepEqual(f.events, [...throughBinding, "see"]);
    assert.deepEqual(await refusal(f.ask(absent)), fixed);
  }
});

test("13.14.13: an unreadable current view gives the same fixed refusal as an unbound name", async () => {
  const f = fixture();
  f.faults.set("current", new Error("private failed read"));
  assert.deepEqual(await refusal(f.ask()), await refusal(f.ask(absent)));
  assert.deepEqual(f.events.slice(0, throughCurrent.length), throughCurrent);
  assert.ok(!f.events.includes("instances"));
  f.config.see = true;
  assert.equal((await refusal(f.ask())).code, "unavailable");
});

for (const literal of [false, true]) {
  test(`13.14.${literal ? 15 : 14}: wildcard-dependent reads must all succeed before status`, async () => {
    const f = fixture([{ instanceId: i1, version: 1, commands: [status] }, { instanceId: i2, version: 1, commands: [log] }]);
    const manifest = f.records.get(i2)!.clusterDigests[0]!.slice(7);
    const root = (f.artifacts.get(manifest) as { root: string }).root.slice(7);
    f.config.ceiling = f.config.current = publish(row("*"), ...(literal ? [row("status")] : []));
    for (const label of [`svc:${i2}`, `artifact:${root}`]) {
      f.faults.set(label, new Error("private failed read"));
      f.events.length = 0;
      assert.deepEqual(await refusal(f.ask()), fixed);
      assert.deepEqual(await refusal(f.ask(absent)), fixed);
      assert.ok(f.events.includes(`svc:${i1}`));
      assert.ok(!f.events.some((event) => /^(status|gate):/.test(event)));
      f.faults.delete(label);
    }
    assert.deepEqual((await f.ask()).rows[0].commands.map((command) => command.name), ["log", "status"]);
  });
}

test("13.14.16: fault after a literal passes step 3 is unavailable", async () => {
  for (const label of [`svc:${i1}`, `gate:${i1}`, "see"]) {
    const f = fixture();
    f.faults.set(label, new Error("private failed read"));
    const bound = await refusal(f.ask());
    assert.equal(bound.code, "unavailable");
    assert.ok(!bound.message.includes("private"));
    assert.deepEqual(await refusal(f.ask(absent)), fixed);
    assert.deepEqual(f.events.slice(0, throughCurrent.length), throughCurrent);
    assert.ok(f.logs.some((entry) => entry.includes("private failed read")));
  }
});

test("13.14.17: failures in the name-independent check are identical for every name", async () => {
  for (const label of ["view", "policy", "bindings"]) {
    const f = fixture();
    f.faults.set(label, new Error("private failed read"));
    const failures = await Promise.all([endpoint, absent, "registry"].map((name) => refusal(f.ask(name))));
    assert.equal(failures[0]!.code, "unavailable");
    assert.deepEqual(failures, Array(3).fill(failures[0]));
    assert.ok(f.events.every((event) => ["ceiling", "view", "policy", "bindings"].includes(event)));
  }
});

test("15.7.6: a failed individual binding lookup is opaque even to a caller with see", async () => {
  const f = fixture();
  f.config.see = true;
  f.faults.set(`binding:${endpoint}`, new Error("private stale binding"));
  assert.deepEqual(await refusal(f.ask()), fixed);
  assert.deepEqual(f.events, throughBinding);
  assert.deepEqual(await refusal(f.ask(absent)), fixed);
  f.faults.clear();
  assert.equal((await f.ask()).rows[0].owner, owner);
});

test("15.7.13: disclosure failure is uniform and stops before the view", async () => {
  for (const [error, code] of [[new EpEnvelopeError("permission-denied", "private generation inactive"), "permission-denied"],
    [new Error("private store failure"), "unavailable"]] as const) {
    const f = fixture();
    f.faults.set("ceiling", error);
    const failure = await refusal(f.ask());
    assert.equal(failure.code, code);
    assert.ok(!failure.message.includes("private"));
    assert.deepEqual(failure, await refusal(f.ask(absent)));
    assert.deepEqual(f.events, ["ceiling", "ceiling"]);
  }
});

test("13.14.6: missing and invalid instances have status but no declarations", async () => {
  const f = fixture([{ instanceId: i1, version: 1, commands: [status] }, { instanceId: i2, version: 1, commands: [log] }]);
  f.artifacts.delete(f.records.get(i1)!.clusterDigests[0]!.slice(7));
  f.faults.set(`artifact:${f.records.get(i2)!.clusterDigests[0]!.slice(7)}`, new ContractInvalidError("invalid fixture"));
  assert.deepEqual((await f.ask()).rows[0], { endpoint, owner, instances: [
    { ...statusFields(i1), artifacts: "missing" }, { ...statusFields(i2), artifacts: "invalid" },
  ], commands: [{ name: "status", declarations: [] }] });
});

test("13.14.9,10: a journal declaration survives passivation; after withdrawal only literal rights survive", async () => {
  const journal = { ...status, class: "journal", admissionCeiling: { maxBytes: 16, maxDepth: 3, maxItems: 2 } };
  const f = fixture([{ instanceId: i1, version: 1, commands: [journal] }]);
  f.reports.set(i1, { state: "exited", epoch: 1, observedSpecRevision: 10 });
  f.config.ceiling = f.config.current = publish(epjSubject(space, { endpoint, command: "status", caller }));
  assert.deepEqual((await f.ask()).rows[0], { endpoint, owner, instances: [{ ...statusFields(i1), state: "exited" }],
    commands: [{ name: "status", declarations: [journal] }] });
  f.gates.set(i1, { row: { ...gateBase, state: "open" }, storedAtCeilSeconds: 101 });
  for (const name of ["status", "*"]) {
    f.config.ceiling = f.config.current = publish(row(name));
    assert.equal(Reflect.get((await f.ask()).rows[0].instances[0]!, "epoch"), 1);
  }
  f.config.ceiling = f.config.current = publish(epjSubject(space, { endpoint, command: "status", caller }));
  f.records.clear();
  assert.deepEqual((await f.ask()).rows[0], { endpoint, owner, instances: [], commands: [{ name: "status", declarations: [] }] });
  f.config.ceiling = f.config.current = publish(row("*"));
  assert.deepEqual(await refusal(f.ask()), fixed);
  assert.deepEqual(await refusal(f.ask(absent)), fixed);
});

const op = { opId: i2 };
const gateBase = { generation: 1, processEpoch: 1, registrationRevision: 0, nameAuthorityRevision: 1, principal: `${owner}.svc` };
const serviceBase: ServiceGateAuthority = {
  v: 1, state: "approved", assignmentDigest: VOID_SCHEMA_DIGEST, lifecycleUid: i1, rootCredentialId: i2,
  rootExpiresAt: 200, approvalDigest: VOID_SCHEMA_DIGEST, approvalExpiresAt: null, callerCeiling: [], activationIssued: false,
};

test("class resolve takes its provisional epochs from the state gate read", async () => {
  const f = fixture([i1, i2, i3].map(instanceId => ({ instanceId, version: 1, commands: [status] })));
  const setGate = (id: string, row: EndpointGateRow) => f.gates.set(id, { row, storedAtCeilSeconds: 101 });
  setGate(i1, { ...gateBase, state: "open", processEpoch: 0 });
  setGate(i2, { ...gateBase, state: "frozen", op: { ...op, kind: "takeover" } });
  const epochs = async (answeredBy?: string) => (await f.ask(endpoint, undefined, answeredBy)).rows[0].instances
    .map(instance => "epoch" in instance ? instance.epoch : undefined);
  for (const see of [false, true]) {
    f.config.see = see;
    for (const command of ["status", "*"]) {
      f.config.ceiling = f.config.current = publish(row(command));
      assert.deepEqual(await epochs(), [0, 1, undefined]);
      assert.deepEqual(await epochs(i1), [0, 1, undefined]);
      assert.deepEqual(await epochs(i2), [0, undefined, undefined]);
      const absentId = mintLifecycleUid();
      assert.deepEqual(await epochs(absentId), [0, 1, undefined]);
      assert.ok(!f.events.includes(`gate:${absentId}`));
    }
    for (const pattern of [row("status", { instanceId: i1 }), row("status", "all"), epjSubject(space, { endpoint, command: "status", caller })]) {
      f.config.ceiling = f.config.current = publish(pattern);
      assert.deepEqual(await epochs(), [undefined, undefined, undefined]);
      assert.deepEqual(await epochs(i1), [undefined, undefined, undefined]);
    }
  }
  f.config.ceiling = f.config.current = publish(row("status"));
  f.reports.set(i1, { state: "exited", epoch: 20, observedSpecRevision: 10 });
  assert.deepEqual(await epochs(), [0, 1, undefined]);
  assert.deepEqual(await epochs(i1), [undefined, 1, undefined]);
  f.reports.set(i1, { state: "escalated", epoch: 20, observedSpecRevision: 10 });
  setGate(i2, { ...gateBase, state: "frozen", op: { ...op, kind: "registration" } });
  assert.deepEqual(await epochs(), [undefined, undefined, undefined]);
  setGate(i2, { ...gateBase, state: "open" });
  f.reports.delete(i2);
  assert.deepEqual(await epochs(), [undefined, undefined, undefined]);
  f.reports.set(i2, { state: "ready", epoch: 20, observedSpecRevision: 10 });
  assert.deepEqual(await epochs(), [undefined, 1, undefined]);
  f.faults.set(`svc:${i1}`, new Error("fixture svc fault"));
  assert.equal((await refusal(f.ask())).code, "unavailable");
  f.config.see = false;
  f.config.current = publish();
  for (const answeredBy of [undefined, i1]) {
    assert.deepEqual(await refusal(f.ask(endpoint, undefined, answeredBy)), fixed);
    assert.deepEqual(await refusal(f.ask(absent, undefined, answeredBy)), fixed);
  }
});

test("13.14.8: registration, status revision, escalation and retirement precedence", async () => {
  const f = fixture();
  const setGate = (row: EndpointGateRow) => f.gates.set(i1, { row, storedAtCeilSeconds: 101 });
  const state = async () => (await f.ask()).rows[0].instances[0]!.state;
  setGate({ ...gateBase, state: "frozen", op: { ...op, kind: "registration" } });
  assert.equal(await state(), "registering");
  setGate({ ...gateBase, state: "open" });
  f.reports.delete(i1);
  assert.equal(await state(), null);
  f.reports.set(i1, { state: "ready", epoch: 0, observedSpecRevision: 9 });
  assert.equal(await state(), null);
  f.reports.set(i1, { state: "escalated", epoch: 0, observedSpecRevision: 9 });
  assert.equal(await state(), "escalated");
  setGate({ ...gateBase, state: "frozen", op: { ...op, kind: "retirement" } });
  assert.equal(await state(), "retired");
  setGate({ ...gateBase, state: "retired", op: { ...op, kind: "retirement" } });
  const result = (await f.ask()).rows[0];
  assert.equal(result.instances[0]!.state, "retired");
  assert.deepEqual(result.commands, [{ name: "status", declarations: [status] }]);
});

test("13.14.8: standalone expiry and revocation include their exact grace windows", async () => {
  const f = fixture();
  f.config.see = true;
  const state = async (nowMs: number) => {
    f.config.nowMs = nowMs;
    return (await f.ask()).rows[0].instances[0]!.state;
  };
  const setGate = (serviceAuthority: ServiceGateAuthority, kind?: "registration" | "retirement") => {
    const coords = { ...gateBase, authorityFamily: "service" as const, serviceAuthority };
    const row: EndpointGateRow = kind ? { ...coords, state: "frozen", op: { ...op, kind } } : { ...coords, state: "open" };
    f.gates.set(i1, { row, storedAtCeilSeconds: 101 });
  };
  setGate(serviceBase);
  assert.equal(await state(210_999), "ready");
  assert.equal(await state(211_000), "expired");
  setGate({ ...serviceBase, approvalExpiresAt: 150 }, "registration");
  assert.equal(await state(160_999), "registering");
  assert.equal(await state(161_000), "expired");
  const revoked = { ...serviceBase, state: "revoked" as const };
  setGate(revoked, "retirement");
  assert.equal(await state(171_999), "ready");
  assert.equal(Reflect.get((await f.ask()).rows[0].instances[0]!, "epoch"), 1);
  assert.equal(Reflect.get((await f.ask(endpoint, undefined, i1)).rows[0].instances[0]!, "epoch"), undefined);
  assert.equal(await state(172_000), "revoked");
  assert.equal(Reflect.get((await f.ask()).rows[0].instances[0]!, "epoch"), undefined);
  setGate({ ...revoked, approvalExpiresAt: 150 }, "registration");
  assert.equal(await state(171_999), "expired");
  assert.equal(await state(172_000), "revoked");
  f.confirmed.add(i1);
  assert.equal(await state(110_000), "revoked");
  setGate(revoked, "registration");
  assert.equal(await state(110_000), "revoked");
});

test("13.14.19: reserved projection counts class and pinned describe and refuses an uncovered name", async () => {
  const name = "manager";
  const f = fixture([{ instanceId: i1, version: 1, commands: [status] }, { instanceId: i2, version: 1, commands: [log] }], name);
  f.artifacts.delete(f.records.get(i2)!.clusterDigests[0]!.slice(7));
  f.reports.set(i1, { state: "ready", epoch: 0, observedSpecRevision: 9 });
  f.reports.delete(i2);
  const scoped = (command: string, route: Parameters<typeof row>[1] = "one") => row(command, route).replace(".svc_example.", ".manager.");
  const expected = { endpoint: name, commands: [], instances: [
    { ...statusFields(i1), clusterDigests: f.records.get(i1)!.clusterDigests },
    { ...statusFields(i2), clusterDigests: f.records.get(i2)!.clusterDigests, state: null, artifacts: "missing" },
  ] };
  const { owner: callerOwner, actor, uid } = caller;
  const legacy = epRequestSubject(space, { route: { mode: "one" }, endpoint: name, command: "describe",
    caller: { owner: callerOwner, actor, uid }, nonce: "A".repeat(22) });
  for (const form of [legacy, scoped("describe")]) {
    f.config.ceiling = publish(form);
    assert.deepEqual((await f.ask()).rows[0], expected);
  }
  f.config.ceiling = publish(scoped("describe", { instanceId: i2 }));
  f.faults.set(`status:${i1}`, new Error("uncovered status must not be read"));
  assert.deepEqual((await f.ask()).rows[0].instances.map(({ instanceId }) => instanceId), [i2]);
  f.faults.delete(`status:${i1}`);
  f.config.ceiling = publish(scoped("status", { instanceId: i1 }));
  const commandOnly = (await f.ask()).rows[0];
  assert.deepEqual(commandOnly.instances.map(({ instanceId }) => instanceId), [i1]);
  assert.deepEqual(commandOnly.commands.map(({ name }) => name), ["status"]);
  f.config.ceiling = publish(scoped("status", { instanceId: i2 }));
  assert.deepEqual(await refusal(f.ask()), fixed);
  f.config.ceiling = publish(scoped("describe"));
  f.records.clear();
  assert.deepEqual(await refusal(f.ask()), fixed);
  assert.ok(f.events.includes("bindings"));
  assert.ok(f.events.every((label) => !/^(binding:|see$|current$|gate:)/.test(label)));
});

function exactForm(route: { mode: "one" } | { mode: "inst"; instanceId: string }, tOwner: string, tActor: string, tUid: string, nonce: string) {
  return epRequestSubject(space, { route, endpoint, command: "target", caller, target: { mode: "exact", tOwner, tActor, tUid }, nonce });
}

function projectionFixture() {
  const target = { ...status, name: "target", targeted: true, modes: ["self", "exact"] };
  const f = fixture([{ instanceId: i1, version: 1, commands: [target, status] }, { instanceId: i2, version: 1, commands: [log] }]);
  f.config.see = true;
  return f;
}

test("13.14.18: 4096 combinations fit; the next literal takes only that form over the limit", async () => {
  const f = projectionFixture();
  const route = { mode: "one" } as const;
  const dimensions = Array.from({ length: 7 }, (_, index) => ({
    owner: `u_target${index}`, actor: `actor${index}`, uid: mintLifecycleUid(), nonce: `${"A".repeat(21)}${index}`,
  }));
  const exact = dimensions.map(({ owner, actor, uid, nonce }) => exactForm(route, owner, actor, uid, nonce));
  const self = epRequestSubject(space, { route, endpoint, command: "target", caller, target: { mode: "self" }, nonce: "A".repeat(22) });
  const wildcard = exact[0]!.replace(".u_target0.actor0.", ".*.*.");
  f.config.ceiling = { ...publish(wildcard, exact[0]!, self, row("status")), deny: exact.slice(1, 4) };
  f.config.current = { ...publish(wildcard, self, row("status")), deny: exact.slice(4, 7) };
  // Seven distinct literals plus the unnamed class at each of four positions: 8^4 = 4096.
  const bounded = (await f.ask()).rows[0];
  assert.equal("unprojected" in bounded, false);
  const projected = bounded.commands.find(({ name }) => name === "target");
  assert.ok(projected && "forms" in projected);
  const exactProjection = projected.forms.find(({ mode }) => mode === "exact");
  const { uid, nonce } = dimensions[0]!;
  assert.deepEqual(exactProjection, { rail: "ep.v1", route: "one", mode: "exact",
    literals: { targetOwner: [], targetActor: [], targetUid: [uid], nonce: [nonce] },
    covered: [{ targetOwner: "*", targetActor: "*", targetUid: uid, nonce }] });
  const extraOwner = exact[0]!.replace(".u_target0.", ".u_target7.");
  f.config.current = { ...f.config.current, deny: [...f.config.current.deny, extraOwner] };
  const over = (await f.ask()).rows[0];
  assert.ok("unprojected" in over);
  assert.deepEqual(over.unprojected, ["target"]);
  assert.deepEqual(over.commands.map(({ name }) => name), ["status"]);
});

test("13.14.18: a kept unnamed class excludes denied literals when decoded", async () => {
  const f = fixture();
  f.config.see = true;
  const nonce = "A".repeat(22);
  const denied = epRequestSubject(space, { route: { mode: "one" }, endpoint, command: "status", caller, nonce });
  f.config.current = { ...f.config.current, deny: [denied] };
  assert.deepEqual((await f.ask()).rows[0].commands, [{ name: "status", class: "ephemeral", forms: [
    { rail: "ep.v1", route: "one", literals: { nonce: [nonce] }, covered: [{ nonce: null }] },
  ] }]);
});

test("13.14.18: an over-limit pin must reach a compatible declaration to suppress bounded forms", async () => {
  const f = projectionFixture();
  const pin = (instanceId: string) => ({ mode: "inst", instanceId } as const);
  const exact = Array.from({ length: 7 }, (_, index) => exactForm(pin(i2), `u_target${index}`, `actor${index}`,
    mintLifecycleUid(), `${"A".repeat(21)}${index}`));
  const self = epRequestSubject(space, { route: { mode: "one" }, endpoint, command: "target", caller,
    target: { mode: "self" }, nonce: "A".repeat(22) });
  for (const [instanceId, currentInstance, denied] of [[i2, i2, false], [i1, i2, false], [i1, i1, true], [i1, i1, false]] as const) {
    const witness = exact[0]!.replace(i2, instanceId);
    f.config.ceiling = { ...publish(witness, self, row("status")), deny: exact.slice(1, 4) };
    const currentWitness = exact[0]!.replace(i2, currentInstance);
    f.config.current = { ...publish(currentWitness, self, row("status")), deny: [...exact.slice(4), ...(denied ? [witness] : [])] };
    const result = (await f.ask()).rows[0];
    const reaches = instanceId === i1 && currentInstance === i1 && !denied;
    assert.deepEqual(result.commands.map(({ name }) => name), reaches ? ["status"] : ["status", "target"]);
    assert.deepEqual("unprojected" in result ? result.unprojected : undefined, reaches ? ["target"] : undefined);
  }
});

test("13.14.11: whole success reply fits at the byte boundary; one byte less yields only a refusal", async () => {
  const f = fixture();
  for (const see of [false, true]) {
    f.config.see = see;
    const encode = (data: unknown) => Buffer.from(JSON.stringify({ v: 1, id: "a".repeat(22), ok: true, data }));
    const expected = await f.ask();
    const bytes = encode(expected).byteLength;
    let checked = 0;
    const fits = (limit: number) => (data: unknown, ceiling: number) => {
      checked++;
      assert.deepEqual(data, expected);
      return encode(data).byteLength <= Math.min(limit, ceiling);
    };
    assert.deepEqual(await f.ask(endpoint, fits(bytes)), expected);
    const error = await refusal(f.ask(endpoint, fits(bytes - 1)));
    assert.deepEqual(error, { code: "resource-exhausted", message: "the registry row does not fit in one reply", details: undefined });
    assert.equal(checked, 2);
  }
});
