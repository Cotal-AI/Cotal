import assert from "node:assert/strict";
import fs, { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import * as auth from "@cotal-ai/auth";
import {
  actorLedgerDir, findActorUnified, findInteractiveActor, findManagedActor, grantActor, grantManagedActor, ledgerAuthorizeAgentExchange,
  loadActorLedger, managedActorLedgerDir, revokeManagedActorIf, StoredGrantChanged,
  withManagedGrantTransaction, type ManagedGrantTransaction,
} from "../src/ledger.js";

const dir = mkdtempSync(join(tmpdir(), "cotal-managed-grant-tx-"));
const owner = `u_${"a".repeat(26)}`;
const uid = mintLifecycleUid(), manager = mintLifecycleUid();
const custody = { kind: "local-manager" as const, instanceId: manager };
const input = { owner, actor: "worker", scope: [], allowSubscribe: [], allowPublish: [],
  tokenHash: "a".repeat(64), lifecycleUid: uid, custody };
let passed = 0, failed = 0;
function check(name: string, run: () => void): void {
  try { run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ ${name}`, error); }
}

/** A caller reads a row, another writer comes in between, and the caller writes what it decided on the older row. */
function expectedRowCells(): void {
  const actor = "read_earlier";
  const start = () => {
    const { actorToken, tokenHash } = auth.newActorToken();
    const row = { ...input, actor, tokenHash, lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: ["general", "ops"] };
    grantManagedActor(dir, row);
    const read = loadActorLedger(dir).find((stored) => stored.actor === actor);
    assert.ok(read);
    return { row, actorToken, write: (change: Partial<typeof row> = {}) => grantManagedActor(dir, { ...row, ...change }, false, read) };
  };
  const stored = () => findManagedActor(dir, owner, actor);
  const enters = (actorToken: string) => ledgerAuthorizeAgentExchange(dir, owner, actor, actorToken);
  const end = () => assert.equal(auth.revokeManagedActor(dir, owner, actor), true);
  check("a write for the row that is still stored is accepted once", () => {
    const { write } = start();
    write({ allowSubscribe: ["general"] });
    assert.deepEqual(stored()?.allowSubscribe, ["general"]);
    assert.throws(() => write(), StoredGrantChanged);
    end();
  });
  check("after a revoke it is refused and the agent stays out", () => {
    const { actorToken, write } = start();
    end();
    assert.throws(() => write(), StoredGrantChanged);
    assert.equal(stored(), undefined);
    assert.throws(() => enters(actorToken));
  });
  check("over a new start under the same name it is refused and the new start keeps its access", () => {
    const { actorToken, write } = start();
    end();
    const next = start(), row = stored();
    assert.throws(() => write(), StoredGrantChanged);
    assert.deepEqual(stored(), row);
    assert.doesNotThrow(() => enters(next.actorToken));
    assert.throws(() => enters(actorToken));
    end();
  });
  const changes: Array<[string, { allowSubscribe?: string[]; scope?: string[]; role?: string }]> =
    [["a narrower channel list", { allowSubscribe: ["general"] }], ["a withdrawn capability", { scope: [] }], ["another role", { role: "reader" }]];
  for (const [name, change] of changes)
    check(`over ${name} it is refused and that change stays`, () => {
      const { row, write } = start();
      grantManagedActor(dir, { ...row, ...change });
      const changed = stored();
      assert.throws(() => write(), StoredGrantChanged);
      assert.deepEqual(stored(), changed);
      end();
    });
  check("a write that expects no row is refused while one is stored", () => {
    const { row } = start(), before = stored();
    assert.throws(() => grantManagedActor(dir, row, false, null), StoredGrantChanged);
    assert.deepEqual(stored(), before);
    end();
    assert.doesNotThrow(() => grantManagedActor(dir, row, false, null));
    end();
  });
  check("only null stands for no row", () => {
    const { row } = start();
    end();
    for (const nothing of [{}, { kind: "managed-agent" }, false, "", []])
      assert.throws(() => grantManagedActor(dir, row, false, nothing as never), StoredGrantChanged);
    assert.equal(stored(), undefined);
  });
  check("the row that a write returned is accepted, also with a field that is undefined", () => {
    const { row } = start();
    const written = grantManagedActor(dir, { ...row, role: undefined });
    assert.ok(Object.hasOwn(written, "role"));
    assert.doesNotThrow(() => grantManagedActor(dir, row, false, written));
    end();
  });
  check("a row of the other kind is refused, and a kind that was written with a row does not count", () => {
    const { row } = start(), before = stored();
    assert.ok(before);
    assert.throws(() => grantManagedActor(dir, row, false, { ...before, kind: "interactive" } as never), StoredGrantChanged);
    grantManagedActor(dir, { ...row, kind: "managed-agent" } as never);
    const again = loadActorLedger(dir).find((entry) => entry.actor === actor);
    assert.ok(again);
    assert.doesNotThrow(() => grantManagedActor(dir, row, false, again));
    end();
  });
  check("without the earlier row a revoked lifecycle can be granted again, as before", () => {
    const { row, actorToken } = start();
    end();
    grantManagedActor(dir, row);
    assert.doesNotThrow(() => enters(actorToken));
    end();
  });
  check("a person's own row follows the same rule", () => {
    const row = { owner, actor: "cli", scope: ["spawn"], allowSubscribe: ["general", "ops"], allowPublish: [] };
    const read = grantActor(dir, row);
    grantActor(dir, { ...row, lifecycleUid: read.lifecycleUid, allowSubscribe: ["general"] }, findInteractiveActor(dir, owner, "cli"));
    assert.throws(() => grantActor(dir, row, read), StoredGrantChanged);
    assert.deepEqual(findInteractiveActor(dir, owner, "cli")?.allowSubscribe, ["general"]);
    assert.equal(auth.revokeActor(dir, owner, "cli"), true);
    assert.throws(() => grantActor(dir, row, read), StoredGrantChanged);
    assert.equal(findInteractiveActor(dir, owner, "cli"), undefined);
  });
}

function subtreeCells(): void {
  const { commitManagedGrantSubtreeRevoke, snapshotManagedGrantSubtree } = auth;
  const make = (actor: string, parent?: string) => ({
    ...input, ...auth.newActorToken(), actor, lifecycleUid: mintLifecycleUid(), scope: ["spawn"],
    ...(parent === undefined ? {} : { parent }),
  });
  const key = (row: { owner: string; actor: string }) => `${row.owner}.${row.actor}`;
  const put = ({ actorToken: _actorToken, ...row }: ReturnType<typeof make>) => auth.grantManagedActor(dir, row);
  const read = (row: { owner: string; actor: string }) => auth.findManagedActor(dir, row.owner, row.actor);
  const coord = ({ owner, actor, lifecycleUid }: ReturnType<typeof make>) => ({ owner, actor, lifecycleUid });
  const snapshot = (row: ReturnType<typeof make>) => {
    const result = snapshotManagedGrantSubtree(dir, row.owner, row.actor, row.lifecycleUid);
    if (typeof result === "string") assert.fail(`Expected a subtree snapshot, got ${result}`);
    return result;
  };
  check("the grant writers' transaction is not exported from the package root", () => {
    assert.equal("withManagedGrantTransaction" in auth, false);
  });
  check("a child moved to another valid parent makes commit change nothing", () => {
    const root = make("move_root"), other = make("other");
    put(root);
    put(other);
    const child = make("moved", key(root));
    put(child);
    const before = snapshot(root);
    const moved = { ...child, parent: key(other) };
    put(moved);
    assert.equal(auth.ledgerAuthorizeAgentExchange(dir, owner, moved.actor, moved.actorToken).parent, key(other));
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, before), { status: "changed" });
    assert.equal(read(root)?.lifecycleUid, root.lifecycleUid);
    assert.equal(read(moved)?.parent, key(other));
    assert.equal(read(moved)?.lifecycleUid, moved.lifecycleUid);
  });
  check("a child granted after the snapshot makes commit change nothing", () => {
    const root = make("late_root");
    put(root);
    const before = snapshot(root);
    assert.deepEqual(before.descendants, []);
    const late = make("late_child", key(root));
    put(late);
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, before), { status: "changed" });
    assert.equal(read(root)?.lifecycleUid, root.lifecycleUid);
    assert.equal(auth.ledgerAuthorizeAgentExchange(dir, owner, late.actor, late.actorToken).lifecycleUid, late.lifecycleUid);
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, snapshot(root)), { status: "removed", removed: [coord(late), coord(root)] });
    assert.equal(read(late), undefined);
    assert.equal(read(root), undefined);
  });
  check("a native-only subtree includes cross-owner admin launches and revokes leaf first", () => {
    const root = { ...make("admin_root"), scope: ["admin"] };
    put(root);
    const child = { ...make("foreign_child", key(root)), owner: `u_${"b".repeat(26)}` };
    put(child);
    const leaf = { ...make("foreign_leaf", key(child)), owner: child.owner };
    put(leaf);
    const before = snapshot(root);
    assert.deepEqual(before, { root: coord(root), descendants: [
      { ...coord(leaf), parent: key(child) }, { ...coord(child), parent: key(root) },
    ] });
    assert.equal(read(leaf)?.lifecycleUid, leaf.lifecycleUid);
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, before), { status: "removed", removed: [coord(leaf), coord(child), coord(root)] });
    for (const row of [leaf, child, root]) assert.equal(read(row), undefined);
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, before), { status: "changed" });
    assert.equal(snapshotManagedGrantSubtree(dir, root.owner, root.actor), "absent");
  });
  check("parent changes inside the same subtree preserve all rows", () => {
    const root = make("same_root"), parent = make("same_parent", key(root)), leaf = make("same_leaf", key(root));
    for (const row of [root, parent, leaf]) put(row);
    const before = snapshot(root);
    put({ ...leaf, parent: key(parent) });
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, before), { status: "changed" });
    for (const row of [root, parent, leaf]) assert.equal(read(row)?.lifecycleUid, row.lifecycleUid);
  });
  check("root and descendant lifecycle changes preserve all rows", () => {
    const root = make("replace_root"), child = make("replace_child", key(root));
    put(root);
    put(child);
    const before = snapshot(root);
    const newChild = make(child.actor, key(root));
    put(newChild);
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, before), { status: "changed" });
    const newRoot = make(root.actor);
    put(newRoot);
    assert.equal(snapshotManagedGrantSubtree(dir, root.owner, root.actor, root.lifecycleUid), "superseded");
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, before), { status: "changed" });
    assert.equal(read(newRoot)?.lifecycleUid, newRoot.lifecycleUid);
    assert.equal(read(newChild)?.lifecycleUid, newChild.lifecycleUid);
  });
  check("a delegation cycle errors on snapshot and invalidates an earlier commit", () => {
    const root = { ...make("cycle_root"), scope: ["admin"] };
    put(root);
    const child = { ...make("cycle_child", key(root)), scope: ["admin"] };
    put(child);
    const before = snapshot(root);
    const rootFile = join(managedActorLedgerDir(dir), auth.ledgerRowFilename(owner, root.actor));
    const rootBytes = readFileSync(rootFile, "utf8");
    assert.throws(() => put({ ...root, parent: key(child) }), /a write never changes/);
    assert.equal(readFileSync(rootFile, "utf8"), rootBytes);
    writeFileSync(rootFile, JSON.stringify({ ...JSON.parse(rootBytes), parent: key(child) }), { mode: 0o600 });
    assert.throws(() => snapshot(root), /delegation cycle/);
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, before), { status: "changed" });
    assert.equal(read(root)?.parent, key(child));
    assert.equal(read(child)?.parent, key(root));
  });
  check("an interactive descendant invalidates commit and is never deleted", () => {
    const root = make("mixed_root");
    put(root);
    const before = snapshot(root);
    const child = auth.grantActor(dir, { owner, actor: "interactive_link", parent: key(root),
      scope: [], allowSubscribe: [], allowPublish: [] });
    assert.deepEqual(commitManagedGrantSubtreeRevoke(dir, before), { status: "changed" });
    assert.throws(() => snapshot(root), /contains an interactive grant/);
    assert.equal(read(root)?.lifecycleUid, root.lifecycleUid);
    assert.equal(auth.findInteractiveActor(dir, owner, child.actor)?.lifecycleUid, child.lifecycleUid);
  });
  check("a failed delete reports only rows already removed and preserves its ancestors", () => {
    const root = make("failure_root");
    const child = make("failure_child", key(root));
    const leaf = make("failure_leaf", key(child));
    for (const row of [root, child, leaf]) put(row);
    const before = snapshot(root);
    const failAt = join(managedActorLedgerDir(dir), auth.ledgerRowFilename(owner, child.actor));
    const failure = new Error("simulated filesystem delete failure");
    const remove = fs.rmSync;
    fs.rmSync = (path, options) => {
      if (path === failAt) throw failure;
      return remove(path, options);
    };
    syncBuiltinESMExports();
    try {
      assert.throws(() => commitManagedGrantSubtreeRevoke(dir, before), (error: unknown) => {
        assert.ok(error instanceof auth.ManagedGrantSubtreeRevokeError);
        assert.deepEqual(error.removed, [coord(leaf)]);
        assert.equal(error.cause, failure);
        return true;
      });
    } finally {
      fs.rmSync = remove;
      syncBuiltinESMExports();
    }
    assert.equal(read(leaf), undefined);
    assert.equal(read(child)?.lifecycleUid, child.lifecycleUid);
    assert.equal(read(root)?.lifecycleUid, root.lifecycleUid);
  });
}

try {
  check("a synchronous transaction returns its result", () => assert.equal(withManagedGrantTransaction(dir, () => 42), 42));
  check("a returned facade is closed", () => {
    const tx = withManagedGrantTransaction(dir, (tx) => tx);
    assert.throws(() => tx.read(owner, "worker"), /transaction has ended/);
  });
  check("a facade closes after a throwing body", () => {
    let saved: ManagedGrantTransaction | undefined;
    assert.throws(() => withManagedGrantTransaction(dir, (tx) => { saved = tx; throw new Error("body failed"); }), /body failed/);
    assert.throws(() => saved!.read(owner, "worker"), /transaction has ended/);
  });
  check("a promise-returning body is refused and its facade closes", () => {
    let saved: ManagedGrantTransaction | undefined;
    assert.throws(() => withManagedGrantTransaction(dir, (tx) => { saved = tx; return Promise.resolve(); }), /body returned a promise/);
    assert.throws(() => saved!.read(owner, "worker"), /transaction has ended/);
  });
  check("same-process nesting refuses without acquiring again", () => {
    withManagedGrantTransaction(dir, () => assert.throws(() => withManagedGrantTransaction(dir, () => {}), /already holds the grant lock/));
  });
  check("the next transaction works after every refusal", () => assert.equal(withManagedGrantTransaction(dir, () => "released"), "released"));
  check("the transaction facade is frozen", () => withManagedGrantTransaction(dir, (tx) => assert.equal(Object.isFrozen(tx), true)));
  check("a managed grant records its writer's custody", () => {
    grantManagedActor(dir, input);
    assert.deepEqual(findActorUnified(dir, owner, "worker")?.custody, custody);
  });
  check("a successor uid is not revoked", () => assert.equal(revokeManagedActorIf(dir, owner, "worker", { lifecycleUid: mintLifecycleUid(), custody }), "superseded"));
  check("another local manager is not this custodian", () => assert.equal(revokeManagedActorIf(dir, owner, "worker", { lifecycleUid: uid, custody: { kind: "local-manager", instanceId: mintLifecycleUid() } }), "custody-mismatch"));
  check("a remote manager is not a local custodian", () => assert.equal(revokeManagedActorIf(dir, owner, "worker", { lifecycleUid: uid, custody: { kind: "remote-manager", instanceId: manager } }), "custody-mismatch"));
  check("a foreground launch is not a manager custodian", () => assert.equal(revokeManagedActorIf(dir, owner, "worker", { lifecycleUid: uid, custody: { kind: "foreground" } }), "custody-mismatch"));
  check("refused revokes preserve the original row", () => assert.deepEqual(findActorUnified(dir, owner, "worker")?.custody, custody));
  check("the matching uid and custody revoke once", () => assert.equal(revokeManagedActorIf(dir, owner, "worker", { lifecycleUid: uid, custody }), "revoked"));
  check("a repeat reports absence", () => assert.equal(revokeManagedActorIf(dir, owner, "worker", { lifecycleUid: uid, custody }), "absent"));
  expectedRowCells();
  check("a legacy row remains readable but is not adopted", () => {
    grantManagedActor(dir, input);
    const file = join(managedActorLedgerDir(dir), `${owner}.worker.json`);
    const value = JSON.parse(readFileSync(file, "utf8"));
    delete value.custody;
    writeFileSync(file, `${JSON.stringify(value)}\n`, { mode: 0o600 });
    assert.equal(findActorUnified(dir, owner, "worker")?.custody, undefined);
    assert.equal(revokeManagedActorIf(dir, owner, "worker", { lifecycleUid: uid, custody }), "custody-mismatch");
    assert.ok(findActorUnified(dir, owner, "worker"));
  });
  check("a managed grant cannot shadow an interactive row", () => {
    grantActor(dir, { owner, actor: "interactive", scope: [], allowSubscribe: [], allowPublish: [] });
    assert.throws(() => grantManagedActor(dir, { ...input, actor: "interactive" }), /interactive grant/);
  });
  check("a managed row cannot be re-granted interactively", () => assert.throws(() => grantActor(dir, { owner, actor: "worker", scope: [], allowSubscribe: [], allowPublish: [] }), /managed agent/));
  check("foreground custody is a closed shape", () => assert.throws(() => grantManagedActor(dir, { ...input, actor: "bad", custody: { kind: "foreground", instanceId: manager } } as never), /foreground custody carries no other field/));
  check("a rejected custody writes no row", () => assert.equal(findActorUnified(dir, owner, "bad"), undefined));
  subtreeCells();
} finally {
  rmSync(dir, { recursive: true, force: true });
}

const versionsDir = mkdtempSync(join(tmpdir(), "cotal-managed-grant-versions-"));
try {
  grantActor(versionsDir, { ...input, actor: "human", tokenHash: undefined, custody: undefined });
  grantManagedActor(versionsDir, input);
  const workerFile = join(managedActorLedgerDir(versionsDir), `${owner}.worker.json`);
  const humanFile = join(actorLedgerDir(versionsDir), `${owner}.human.json`);
  const managedV1 = JSON.parse(readFileSync(workerFile, "utf8"));
  const interactiveV1 = JSON.parse(readFileSync(humanFile, "utf8"));
  const agentUid = `ag_${"b".repeat(26)}`;
  const linkOperationId = "c".repeat(32);
  const linked = { ...managedV1, actor: "linked", ver: 2, agentUid, linkOperationId };
  const linkedFile = join(managedActorLedgerDir(versionsDir), `${owner}.linked.json`);
  const putLinked = (fields: object) => writeFileSync(linkedFile, JSON.stringify({ ...linked, ...fields }), { mode: 0o600 });

  check("interactive and managed writers still write version 1", () => {
    assert.equal(interactiveV1.ver, 1);
    assert.equal(managedV1.ver, 1);
    assert.equal(findManagedActor(versionsDir, owner, "worker")?.lifecycleUid, uid);
  });
  putLinked({});
  // The exchange reads the grant alone. The root mint and the connect hold the row to its ID.
  check("the agent exchange authorizes a grant that records a permanent agent ID", () => {
    const marker = "linked-grant-smoke-marker";
    putLinked({ tokenHash: auth.hashActorToken(marker) });
    try {
      assert.equal(ledgerAuthorizeAgentExchange(versionsDir, owner, "linked", marker).lifecycleUid, uid);
      assert.throws(() => ledgerAuthorizeAgentExchange(versionsDir, owner, "linked", `${marker}-other`), /unknown agent or wrong secret/);
    } finally { putLinked({}); }
  });
  check("version 2 managed lookup preserves its permanent agent and link operation", () => {
    const row = findManagedActor(versionsDir, owner, "linked");
    assert.equal(row?.agentUid, agentUid);
    assert.equal(row?.linkOperationId, linkOperationId);
    assert.equal(findActorUnified(versionsDir, owner, "linked")?.lifecycleUid, uid);
    assert.equal(readFileSync(linkedFile, "utf8"), JSON.stringify(linked));
  });
  check("full listing reads mixed interactive and managed version 1 and 2 rows", () => {
    assert.deepEqual(loadActorLedger(versionsDir).map(({ actor, kind }) => [actor, kind]), [
      ["human", "interactive"], ["linked", "managed-agent"], ["worker", "managed-agent"],
    ]);
  });
  check("a managed upsert at the same lifecycle keeps the permanent agent ID", () => {
    const row = grantManagedActor(versionsDir, { ...input, actor: "linked" });
    const stored = JSON.parse(readFileSync(linkedFile, "utf8"));
    assert.deepEqual([row.agentUid, row.linkOperationId, stored.ver, stored.agentUid, stored.linkOperationId], [agentUid, linkOperationId, 2, agentUid, linkOperationId]);
  });
  check("another lifecycle under the name is a new agent with no ID yet", () => {
    const next = mintLifecycleUid();
    grantManagedActor(versionsDir, { ...input, actor: "linked", lifecycleUid: next });
    const stored = JSON.parse(readFileSync(linkedFile, "utf8"));
    assert.deepEqual([stored.ver, stored.lifecycleUid, stored.agentUid, stored.linkOperationId], [1, next, undefined, undefined]);
  });
  check("a managed upsert never repairs an unreadable row that records a permanent agent ID", () => {
    putLinked({ agentUid: undefined });
    const before = readFileSync(linkedFile, "utf8");
    assert.throws(() => grantManagedActor(versionsDir, { ...input, actor: "linked" }), /unreadable actor grant/);
    assert.equal(readFileSync(linkedFile, "utf8"), before);
  });
  check("the ledger records a drawn ID once, on the lifecycle it was drawn for", () => {
    const actor = "drawn", drawn = { agentUid: `ag_${"d".repeat(26)}`, linkOperationId: "d".repeat(32) };
    const held = grantManagedActor(versionsDir, { ...input, actor });
    const record = (lifecycleUid: string, link = drawn) => withManagedGrantTransaction(versionsDir, tx => tx.recordAgentId({ owner, actor, lifecycleUid }, link));
    assert.throws(() => record(mintLifecycleUid()), /changed while its permanent agent ID was linked/);
    assert.deepEqual(findManagedActor(versionsDir, owner, actor), held);
    assert.deepEqual(record(uid), { ...held, ...drawn });
    const bytes = readFileSync(join(managedActorLedgerDir(versionsDir), `${owner}.${actor}.json`), "utf8");
    assert.deepEqual(record(uid), { ...held, ...drawn });
    assert.throws(() => record(uid, { ...drawn, agentUid: `ag_${"e".repeat(26)}` }), /changed while its permanent agent ID was linked/);
    assert.equal(readFileSync(join(managedActorLedgerDir(versionsDir), `${owner}.${actor}.json`), "utf8"), bytes);
    assert.equal(auth.revokeManagedActor(versionsDir, owner, actor), true);
  });
  putLinked({});
  for (const [label, bytes] of [
    ["a damaged version 1 row", JSON.stringify({ ...managedV1, tokenHash: "corrupt" })],
    ["a row with unreadable JSON", "{"],
  ]) {
    check(`a managed respawn replaces ${label}`, () => {
      writeFileSync(workerFile, bytes);
      grantManagedActor(versionsDir, input);
      assert.equal(findManagedActor(versionsDir, owner, "worker")?.tokenHash, input.tokenHash);
      assert.equal(JSON.parse(readFileSync(workerFile, "utf8")).ver, 1);
    });
  }
  for (const [field, value] of Object.entries({ agentUid, linkOperationId })) {
    check(`version 1 rows cannot carry ${field} in either row space`, () => {
      writeFileSync(workerFile, JSON.stringify({ ...managedV1, [field]: value }));
      writeFileSync(humanFile, JSON.stringify({ ...interactiveV1, [field]: value }));
      try {
        assert.throws(() => findManagedActor(versionsDir, owner, "worker"), /require a version 2 managed-agent grant/);
        assert.throws(() => findInteractiveActor(versionsDir, owner, "human"), /require a version 2 managed-agent grant/);
      } finally {
        writeFileSync(workerFile, JSON.stringify(managedV1));
        writeFileSync(humanFile, JSON.stringify(interactiveV1));
      }
    });
    check(`both version 1 writers refuse ${field} before writing`, () => {
      const extra = { [field]: value };
      const managed = { ...input, actor: "bad_managed", ...extra };
      const interactive = { ...input, actor: "bad_human", tokenHash: undefined, custody: undefined, ...extra };
      assert.throws(() => grantManagedActor(versionsDir, managed), /require a version 2 managed-agent grant/);
      assert.throws(() => grantActor(versionsDir, interactive), /require a version 2 managed-agent grant/);
      assert.equal(findManagedActor(versionsDir, owner, "bad_managed"), undefined);
      assert.equal(findInteractiveActor(versionsDir, owner, "bad_human"), undefined);
    });
  }
  for (const [field, value] of Object.entries({ agentUid: "ag_bad", linkOperationId: "bad" })) {
    check(`version 2 managed row with invalid ${field} fails both lookup and listing`, () => {
      putLinked({ [field]: value });
      assert.throws(() => findManagedActor(versionsDir, owner, "linked"), /linked\.json: unreadable actor grant/);
      assert.throws(() => loadActorLedger(versionsDir), /linked\.json: unreadable actor grant/);
    });
  }
  for (const field of ["agentUid", "linkOperationId", "lifecycleUid", "custody"]) {
    check(`version 2 managed row without ${field} fails both lookup and listing`, () => {
      putLinked({ [field]: undefined });
      assert.throws(() => findManagedActor(versionsDir, owner, "linked"), /linked\.json: unreadable actor grant/);
      assert.throws(() => loadActorLedger(versionsDir), /linked\.json: unreadable actor grant/);
    });
  }
  check("version 4 without its service-checked profile is refused in lookup and listing", () => {
    putLinked({ ver: 4 });
    const reason = /linked\.json: invalid service-checked managed grant/;
    assert.throws(() => findManagedActor(versionsDir, owner, "linked"), reason);
    assert.throws(() => loadActorLedger(versionsDir), reason);
  });
  for (const ver of [999, undefined]) {
    check(`version ${ver ?? "absent"} is refused in lookup and listing`, () => {
      putLinked({ ver });
      const reason = new RegExp(`unknown actor-grant version ${ver} - refusing to guess`);
      assert.throws(() => findManagedActor(versionsDir, owner, "linked"), reason);
      assert.throws(() => loadActorLedger(versionsDir), reason);
    });
  }
  putLinked({});
  check("version 2 managed rows revoke leaf first as both a descendant and the root", () => {
    const rootUid = mintLifecycleUid(), leafUid = mintLifecycleUid();
    const rootFile = join(managedActorLedgerDir(versionsDir), `${owner}.linked_root.json`);
    const leafFile = join(managedActorLedgerDir(versionsDir), `${owner}.linked_leaf.json`);
    writeFileSync(rootFile, JSON.stringify({ ...linked, actor: "linked_root", lifecycleUid: rootUid }), { mode: 0o600 });
    writeFileSync(leafFile, JSON.stringify({
      ...linked, actor: "linked_leaf", lifecycleUid: leafUid, parent: `${owner}.linked_root`,
    }), { mode: 0o600 });
    const before = auth.snapshotManagedGrantSubtree(versionsDir, owner, "linked_root", rootUid);
    if (typeof before === "string") assert.fail(`Expected a subtree snapshot, got ${before}`);
    const rootCoord = { owner, actor: "linked_root", lifecycleUid: rootUid };
    const leafCoord = { owner, actor: "linked_leaf", lifecycleUid: leafUid };
    assert.deepEqual(before, { root: rootCoord, descendants: [{ ...leafCoord, parent: `${owner}.linked_root` }] });
    assert.deepEqual(auth.commitManagedGrantSubtreeRevoke(versionsDir, before), {
      status: "removed", removed: [leafCoord, rootCoord],
    });
    assert.equal(findManagedActor(versionsDir, owner, "linked_leaf"), undefined);
    assert.equal(findManagedActor(versionsDir, owner, "linked_root"), undefined);
  });
  check("version 2 is refused in the interactive row space", () => {
    writeFileSync(humanFile, JSON.stringify({ ...interactiveV1, ver: 2, agentUid, linkOperationId }));
    assert.throws(() => loadActorLedger(versionsDir), /human\.json: unreadable actor grant/);
  });
} finally {
  rmSync(versionsDir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
