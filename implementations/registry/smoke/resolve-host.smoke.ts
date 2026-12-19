import assert from "node:assert/strict";
import { test } from "node:test";
import { canonicalJson, EpEnvelopeError, epjSubject, epRequestSubject, mintGeneration } from "@cotal-ai/core";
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
