import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eventChannel, mintAgentUid, mintLifecycleUid } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { narrowManagedActor } from "@cotal-ai/auth";
import { actorLedgerDir, findManagedActor, grantActor, grantManagedActor, ledgerRowFilename, managedActorLedgerDir,
  revokeActor, revokeManagedActor, StoredGrantChanged, withManagedGrantTransaction } from "../src/ledger.js";
import { captureGrantOccurrence, recordGrantOccurrence } from "../src/managed-parent-admission.js";

const owner = `u_${"a".repeat(26)}`;
const space = "cut_fixture";
const scope = ["spawn"];
const base = { scope: [], allowSubscribe: ["review"], allowPublish: [] };
const suite = createSuite();

function cell(name: string, run: (dir: string) => void): void {
  const dir = mkdtempSync(join(tmpdir(), "managed-cut-"));
  try { run(dir); suite.check(name, true); }
  catch (error) { suite.check(name, false, error); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}

function fixture(dir: string, linked: boolean, childScope: string[] = []) {
  const grand = grantActor(dir, { owner, actor: "grand", scope: [...new Set([...scope, ...childScope])], allowSubscribe: ["review", "other"], allowPublish: [] });
  const parent = grantManagedActor(dir, { ...grand, actor: "parent", parent: `${owner}.grand`, lifecycleUid: mintLifecycleUid(),
    tokenHash: "b".repeat(64), custody: { kind: "foreground" } });
  const parentCaller = { owner, actor: parent.actor, uid: parent.lifecycleUid! };
  const parentPin = captureGrantOccurrence(dir, parentCaller)!;
  const parentFile = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, parent.actor));
  const agentUid = mintAgentUid();
  writeFileSync(parentFile, JSON.stringify({ ...parent, ver: 2, agentUid, linkOperationId: "f".repeat(32) }));
  recordGrantOccurrence(dir, parentPin, parentFile);
  const target = { owner, actor: "child", lifecycleUid: mintLifecycleUid() };
  const input = { ...base, ...target, scope: childScope, parent: `${owner}.parent`, tokenHash: "a".repeat(64),
    custody: { kind: "remote-manager" as const, instanceId: mintLifecycleUid() } };
  if (!linked) grantManagedActor(dir, input);
  else {
    const occurrence = captureGrantOccurrence(dir, { owner, actor: parent.actor, uid: parent.lifecycleUid! })!;
    withManagedGrantTransaction(dir, tx => tx.grantManaged(input, false, {
      v: 1, space, child: target, grantOccurrence: "c".repeat(32), parent: { ...occurrence, generation: "d".repeat(32) },
      occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling: { ...base, scope: childScope },
    }));
  }
  const file = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, target.actor));
  const caller = { ...target, uid: target.lifecycleUid };
  const pin = captureGrantOccurrence(dir, caller)!;
  if (linked) {
    const row = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...row, ver: 2, agentUid: mintAgentUid(), linkOperationId: "e".repeat(32) }));
    recordGrantOccurrence(dir, pin, file);
  }
  const held = findManagedActor(dir, owner, target.actor)!;
  assert.deepEqual(held.startChain, [{ kind: "agent", id: agentUid }, { kind: "person", id: owner }]);
  return { target, input, held, file, caller, pin };
}

function cutsWithoutStarter(dir: string, broken: boolean, linked: boolean): void {
  const { target, input, held, file, caller, pin } = fixture(dir, linked);
  if (broken) writeFileSync(join(actorLedgerDir(dir), ledgerRowFilename(owner, "grand")), "{");
  else revokeActor(dir, owner, "grand");
  const before = readFileSync(file);
  const error = broken ? /unreadable actor grant/ : /has no grant in this space/;
  assert.throws(() => grantManagedActor(dir, { ...input, allowSubscribe: ["review", "other"] }, false, held), error);
  assert.throws(() => grantManagedActor(dir, { ...input, allowSubscribe: ["other"] }, false, held), error);
  assert.deepEqual(readFileSync(file), before);
  const cut = linked && broken ? narrowManagedActor(dir, target, held, { allowSubscribe: [] })
    : grantManagedActor(dir, { ...input, allowSubscribe: [] }, false, held);
  assert.deepEqual(cut, { ...held, restrictionRevision: 1, allowSubscribe: [] });
  assert.deepEqual(findManagedActor(dir, owner, target.actor), cut);
  assert.deepEqual(captureGrantOccurrence(dir, caller), pin);
  const bytes = readFileSync(file, "utf8");
  assert.throws(() => grantManagedActor(dir, { ...input, allowSubscribe: [] }, false, held), StoredGrantChanged);
  assert.throws(() => narrowManagedActor(dir, target, cut, { allowSubscribe: ["other"] }), { code: "permission-denied" });
  assert.deepEqual(narrowManagedActor(dir, target, cut, {}), cut);
  assert.equal(readFileSync(file, "utf8"), bytes);
  if (linked) assert.throws(() => grantManagedActor(dir, input, false, cut), error);
}

for (const broken of [false, true]) for (const linked of [false, true]) {
  cell(`${linked ? "linked" : "ordinary"} cut with ${broken ? "unreadable" : "missing"} starter`, dir => cutsWithoutStarter(dir, broken, linked));
}

cell("a mixed pinned edit preserves identity, advances the revision and starts a new occurrence", dir => {
  const { target, held, input, caller } = fixture(dir, false, ["run", "spawn"]);
  const cut = narrowManagedActor(dir, target, held, { scope: ["run"] });
  const before = captureGrantOccurrence(dir, caller);
  assert.ok(before);
  const mixed = { ...input, ...cut, scope: [], allowSubscribe: ["review", "other"] };
  assert.throws(() => narrowManagedActor(dir, target, cut, { scope: mixed.scope, allowSubscribe: mixed.allowSubscribe }), { code: "permission-denied" });
  const saved = grantManagedActor(dir, mixed, false, cut);
  const { grantedAt: _updated, ...row } = saved;
  const { grantedAt: _previous, ...previous } = cut;
  assert.deepEqual(row, { ...previous, restrictionRevision: 2, scope: [], allowSubscribe: mixed.allowSubscribe });
  assert.deepEqual(findManagedActor(dir, owner, target.actor), saved);
  const after = captureGrantOccurrence(dir, caller);
  assert.ok(after);
  assert.notEqual(after.grantOccurrence, before.grantOccurrence);
});

for (const [kind, allowSubscribe] of [["removal", []], ["addition", ["review", "other"]], ["mixed edit", ["other"]]] as const) {
  cell(`a pinned ${kind} retains an omitted event payload restriction`, dir => {
    const { target, held, input, caller, pin } = fixture(dir, false);
    const cut = narrowManagedActor(dir, target, held, { eventPayloads: false });
    assert.equal(cut.eventPayloads, false);
    const saved = grantManagedActor(dir, { ...input, allowSubscribe: [...allowSubscribe] }, false, cut);
    assert.equal(saved.eventPayloads, false);
    assert.equal(saved.restrictionRevision, 2);
    assert.deepEqual(saved.allowSubscribe, allowSubscribe);
    assert.deepEqual(findManagedActor(dir, owner, target.actor), saved);
    if (kind === "removal") assert.deepEqual(captureGrantOccurrence(dir, caller), pin);
  });
}

cell("a pinned removal retains an omitted event payload restriction without a starter", dir => {
  const { target, held, input, caller, pin } = fixture(dir, false);
  const cut = narrowManagedActor(dir, target, held, { eventPayloads: false });
  assert.equal(cut.eventPayloads, false);
  revokeActor(dir, owner, "grand");
  const saved = grantManagedActor(dir, { ...input, allowSubscribe: [] }, false, cut);
  assert.deepEqual(saved, { ...cut, allowSubscribe: [], restrictionRevision: 2 });
  assert.deepEqual(findManagedActor(dir, owner, target.actor), saved);
  assert.deepEqual(captureGrantOccurrence(dir, caller), pin);
});

cell("an unpinned full write still removes an omitted event payload restriction", dir => {
  const { target, held, input } = fixture(dir, false);
  assert.equal(narrowManagedActor(dir, target, held, { eventPayloads: false }).eventPayloads, false);
  const saved = grantManagedActor(dir, input);
  assert.equal(saved.eventPayloads, undefined);
  assert.deepEqual(findManagedActor(dir, owner, target.actor), saved);
});

cell("a mixed edit beyond the starter leaves the whole row untouched and permits a later cut", dir => {
  const { target, held, input, file } = fixture(dir, false);
  const before = readFileSync(file);
  assert.throws(() => grantManagedActor(dir, { ...input, allowSubscribe: ["ungranted"] }, false, held), /read \[ungranted\] beyond \[review, other\]/);
  assert.deepEqual(readFileSync(file), before);
  const cut = grantManagedActor(dir, { ...input, allowSubscribe: [] }, false, held);
  assert.deepEqual(cut, { ...held, restrictionRevision: 1, allowSubscribe: [] });
  assert.deepEqual(findManagedActor(dir, owner, target.actor), cut);
});

cell("a mixed edit cannot overwrite a newer row of the same lifecycle", dir => {
  const { target, held, input, file } = fixture(dir, false, ["run", "spawn"]);
  const current = narrowManagedActor(dir, target, held, { scope: ["run"] });
  const before = readFileSync(file);
  assert.throws(() => grantManagedActor(dir, { ...input, allowSubscribe: ["other"] }, false, held), StoredGrantChanged);
  assert.deepEqual(readFileSync(file), before);
  assert.deepEqual(findManagedActor(dir, owner, target.actor), current);
});

cell("a mixed edit does not replace a linked grant", dir => {
  const { held, input, file } = fixture(dir, true);
  const before = readFileSync(file);
  assert.throws(() => grantManagedActor(dir, { ...input, allowSubscribe: ["other"] }, false, held), /cannot replace a managed grant with immutable delegation/);
  assert.deepEqual(readFileSync(file), before);
});

cell("cuts against a successor are refused", dir => {
  const { target, held, input, file } = fixture(dir, false);
  const widened = grantManagedActor(dir, { ...input, allowSubscribe: ["review", "other"] }, false, held);
  assert.deepEqual(widened.allowSubscribe, ["review", "other"]);
  revokeManagedActor(dir, owner, target.actor);
  const successor = grantManagedActor(dir, { ...input, lifecycleUid: mintLifecycleUid() });
  const bytes = readFileSync(file, "utf8");
  assert.throws(() => narrowManagedActor(dir, target, widened, { allowSubscribe: [] }), /not the held managed agent lifecycle/);
  assert.equal(readFileSync(file, "utf8"), bytes);
  assert.deepEqual(findManagedActor(dir, owner, target.actor), successor);
});

cell("legacy wildcard edits use starter admission when split-mode reach differs", legacyDir => {
  const starter = { owner, actor: "starter", scope: ["spawn"], allowSubscribe: [">", "ext.foo.>"], allowPublish: [] };
  grantActor(legacyDir, starter);
  const input = { ...base, owner, actor: "child", parent: `${owner}.starter`, lifecycleUid: mintLifecycleUid(),
    tokenHash: "a".repeat(64), custody: { kind: "foreground" as const }, allowSubscribe: ["ext.foo.bar"] };
  const held = grantManagedActor(legacyDir, input);
  const wider = { ...input, allowSubscribe: [">"] };
  const control = { ...input, actor: "control", lifecycleUid: mintLifecycleUid() };
  const controlHeld = grantManagedActor(legacyDir, control);
  const both = grantManagedActor(legacyDir, { ...control, allowSubscribe: [...control.allowSubscribe, ">"] }, true, controlHeld);
  const wideOnly = grantManagedActor(legacyDir, { ...control, allowSubscribe: [">"] }, true, both);
  const widened = grantManagedActor(legacyDir, wider, true, held);
  assert.deepEqual(widened.allowSubscribe, wideOnly.allowSubscribe);
  const reverseBoth = grantManagedActor(legacyDir, { ...control, allowSubscribe: [...control.allowSubscribe, ">"] }, true, wideOnly);
  const pluginOnly = grantManagedActor(legacyDir, control, true, reverseBoth);
  assert.deepEqual(grantManagedActor(legacyDir, input, true, widened).allowSubscribe, pluginOnly.allowSubscribe);
  const legacyWidened = grantManagedActor(legacyDir, { ...wider, actor: "legacy", lifecycleUid: mintLifecycleUid() });
  const legacyInput = { ...input, actor: legacyWidened.actor, lifecycleUid: legacyWidened.lifecycleUid! };
  const reduced = grantManagedActor(legacyDir, legacyInput, false, legacyWidened);
  assert.deepEqual(reduced.allowSubscribe, input.allowSubscribe);
  const second = { ...input, actor: "second", lifecycleUid: mintLifecycleUid() };
  const before = grantManagedActor(legacyDir, second);
  const third = { ...input, actor: "third", lifecycleUid: mintLifecycleUid(), allowSubscribe: [">"] };
  const legacyWide = grantManagedActor(legacyDir, third);
  revokeActor(legacyDir, owner, starter.actor);
  assert.throws(() => grantManagedActor(legacyDir, { ...legacyInput, allowSubscribe: [">"] }, false, reduced), /has no grant in this space/);
  assert.throws(() => grantManagedActor(legacyDir, { ...second, allowSubscribe: [">"] }, false, before), /has no grant in this space/);
  assert.throws(() => grantManagedActor(legacyDir, { ...third, allowSubscribe: input.allowSubscribe }, false, legacyWide), /has no grant in this space/);
  assert.deepEqual(findManagedActor(legacyDir, owner, second.actor), before);
});

for (const withStarter of [true, false]) {
  cell(`a foreign event edit needs full admission ${withStarter ? "with a starter" : "from an operator"}`, dir => {
    const channel = eventChannel({ owner: `u_${"b".repeat(26)}`, actor: "fixture" });
    if (withStarter) grantActor(dir, { owner, actor: "starter", scope, allowSubscribe: [">", channel], allowPublish: [] });
    const target = { owner, actor: "child", lifecycleUid: mintLifecycleUid() };
    const input = { ...base, ...target, ...(withStarter ? { parent: `${owner}.starter` } : {}),
      allowSubscribe: [">"], tokenHash: "a".repeat(64), custody: { kind: "foreground" as const } };
    const held = grantManagedActor(dir, input);
    for (const allowSubscribe of [[">", channel], [channel]])
      assert.throws(() => narrowManagedActor(dir, target, held, { allowSubscribe }), { code: "permission-denied" });
    const control = { ...input, actor: "control", lifecycleUid: mintLifecycleUid() };
    const controlHeld = grantManagedActor(dir, control);
    const explicit = grantManagedActor(dir, { ...control, allowSubscribe: [">", channel] }, false, controlHeld);
    const reduced = narrowManagedActor(dir, control, explicit, { allowSubscribe: [channel] });
    const saved = grantManagedActor(dir, { ...input, allowSubscribe: [channel] }, false, held);
    assert.deepEqual(saved.allowSubscribe, reduced.allowSubscribe);
    assert.deepEqual(findManagedActor(dir, owner, target.actor), saved);
  });
}

cell("artifacts can become artifacts-read without a starter", dir => {
  grantActor(dir, { owner, actor: "starter", scope: ["admin"], allowSubscribe: [], allowPublish: [] });
  const target = { owner, actor: "child", lifecycleUid: mintLifecycleUid() };
  const input = { ...target, parent: `${owner}.starter`, scope: ["artifacts", "run"], allowSubscribe: [], allowPublish: [],
    tokenHash: "a".repeat(64), custody: { kind: "foreground" as const } };
  const held = grantManagedActor(dir, input);
  revokeActor(dir, owner, "starter");
  const cut = grantManagedActor(dir, { ...input, scope: ["artifacts-read", "run"] }, false, held);
  assert.deepEqual(cut.scope, ["artifacts-read", "run"]);
  assert.deepEqual(findManagedActor(dir, owner, target.actor), cut);
});

for (const proposed of [["run", "spawn"], ["spawn"]]) {
  cell(`ordinary cut refuses [run] -> [${proposed.join(", ")}]`, dir => {
    grantActor(dir, { owner, actor: "starter", scope: ["admin"], allowSubscribe: [], allowPublish: [] });
    const target = { owner, actor: "child", lifecycleUid: mintLifecycleUid() };
    const input = { ...target, parent: `${owner}.starter`, scope: ["run"], allowSubscribe: [], allowPublish: [],
      tokenHash: "a".repeat(64), custody: { kind: "foreground" as const } };
    const held = grantManagedActor(dir, input);
    const file = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, target.actor));
    revokeActor(dir, owner, "starter");
    const before = readFileSync(file, "utf8");
    assert.throws(() => narrowManagedActor(dir, target, held, { scope: proposed }), { code: "permission-denied" });
    assert.throws(() => grantManagedActor(dir, { ...input, scope: proposed }, false, held), /has no grant in this space/);
    assert.equal(readFileSync(file, "utf8"), before);
    grantActor(dir, { owner, actor: "starter", scope: ["run"], allowSubscribe: [], allowPublish: [] });
    assert.deepEqual(grantManagedActor(dir, { ...input, scope: proposed }, false, held).scope, proposed);
  });
}

for (const linked of [false, true]) {
  cell(`${linked ? "linked" : "ordinary"} cut removes the stored spawn word without a starter`, dir => {
    const { target, input, held, caller, pin } = fixture(dir, linked, ["run", "spawn"]);
    revokeActor(dir, owner, "grand");
    const cut = linked ? narrowManagedActor(dir, target, held, { scope: ["run"] })
      : grantManagedActor(dir, { ...input, scope: ["run"] }, false, held);
    assert.deepEqual(cut, { ...held, restrictionRevision: 1, scope: ["run"] });
    assert.deepEqual(findManagedActor(dir, owner, target.actor), cut);
    assert.deepEqual(captureGrantOccurrence(dir, caller), pin);
  });
}

cell("admin to spawn requires admission for the new owner-mode grants", dir => {
  const starter = { owner, actor: "starter", scope: ["admin"], allowSubscribe: [], allowPublish: [] };
  grantActor(dir, starter);
  const target = { owner, actor: "child", lifecycleUid: mintLifecycleUid() };
  const input = { ...target, parent: `${owner}.starter`, scope: ["admin"], allowSubscribe: [], allowPublish: [],
    tokenHash: "a".repeat(64), custody: { kind: "foreground" as const } };
  const held = grantManagedActor(dir, input);
  const spawn = { ...input, scope: ["spawn"] };
  assert.throws(() => narrowManagedActor(dir, target, held, { scope: spawn.scope }), { code: "permission-denied" });
  revokeActor(dir, owner, starter.actor);
  assert.throws(() => grantManagedActor(dir, spawn, false, held), /has no grant in this space/);
  grantActor(dir, starter);
  assert.deepEqual(grantManagedActor(dir, spawn, false, held).scope, ["spawn"]);
});

cell("pinned full ordinary row upserts advance the stored revision", dir => {
  const { target, input, held } = fixture(dir, false);
  const cut = narrowManagedActor(dir, target, held, { allowSubscribe: [] });
  const updated = grantManagedActor(dir, { ...input, ...cut, allowSubscribe: [] }, false, cut);
  assert.equal(updated.restrictionRevision, 2);
  const replacement = { ...input, ...updated, label: "new label", allowSubscribe: ["review"] };
  const wrongRevision = { ...replacement, restrictionRevision: 7 };
  assert.throws(() => grantManagedActor(dir, wrongRevision, false, updated), /restriction revision is authority-written/);
  assert.throws(() => grantManagedActor(dir, replacement, false, cut), StoredGrantChanged);
  const widened = grantManagedActor(dir, replacement, false, updated);
  assert.equal(widened.restrictionRevision, 3);
  assert.deepEqual(findManagedActor(dir, owner, target.actor), widened);
});

suite.finish();
