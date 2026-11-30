import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mintLifecycleUid } from "@cotal-ai/core";
import {
  actorLedgerDir, findActorUnified, findInteractiveActor, findManagedActor, grantActor, grantManagedActor,
  hashActorToken, ledgerAuthorizeAgentExchange, loadActorLedger, managedActorLedgerDir, revokeManagedActorIf, supersedeConversationGrant,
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
  check("a conversation grant switches lifecycle in place and leaves child exchange live", () => {
    const actor = `pa_${"b".repeat(26)}`;
    const { scope, allowSubscribe, allowPublish } = input;
    const foreground = { kind: "foreground" as const };
    const previous = { ...input, actor, custody: foreground, scope: ["spawn"], allowSubscribe: ["team.>"], tokenHash: hashActorToken("previous") };
    grantManagedActor(dir, previous);
    const child = grantManagedActor(dir, { ...input, actor: "child", parent: `${owner}.${actor}`, allowSubscribe: ["team.work"], tokenHash: hashActorToken("child") });
    const renew = () => ledgerAuthorizeAgentExchange(dir, owner, "child", "child");
    assert.equal(renew().lifecycleUid, child.lifecycleUid);
    const next = { scope: ["spawn"], allowSubscribe: ["team.>"], allowPublish, lifecycleUid: mintLifecycleUid(), tokenHash: hashActorToken("next") };
    const request = { owner, actor, previousLifecycleUid: previous.lifecycleUid, next };
    assert.throws(() => supersedeConversationGrant(dir, { ...request, previousLifecycleUid: mintLifecycleUid() }), /preceding lifecycle/);
    assert.equal(renew().lifecycleUid, child.lifecycleUid);
    const current = supersedeConversationGrant(dir, request);
    assert.equal(current.lifecycleUid, next.lifecycleUid);
    assert.equal(supersedeConversationGrant(dir, request).grantedAt, current.grantedAt);
    assert.throws(() => supersedeConversationGrant(dir, { ...request, next: { ...next, scope } }), /retry does not match/);
    assert.throws(() => ledgerAuthorizeAgentExchange(dir, owner, actor, "previous"), /unknown agent or wrong secret/);
    assert.equal(ledgerAuthorizeAgentExchange(dir, owner, actor, "next").lifecycleUid, next.lifecycleUid);
    assert.equal(revokeManagedActorIf(dir, owner, actor, { lifecycleUid: uid, custody: foreground }), "superseded");
    assert.equal(renew().lifecycleUid, child.lifecycleUid);
    const narrowed = { ...next, allowSubscribe, lifecycleUid: mintLifecycleUid(), tokenHash: hashActorToken("narrowed") };
    supersedeConversationGrant(dir, { owner, actor, previousLifecycleUid: next.lifecycleUid, next: narrowed });
    assert.throws(renew, /narrowed since spawn/);
    assert.equal(revokeManagedActorIf(dir, owner, actor, { lifecycleUid: narrowed.lifecycleUid, custody: foreground }), "revoked");
    assert.throws(() => supersedeConversationGrant(dir, request), /existing foreground conversation grant/);
  });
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
  check("a managed upsert cannot downgrade a version 2 grant", () => {
    for (const fields of [{}, { agentUid: undefined }]) {
      putLinked(fields);
      const before = readFileSync(linkedFile, "utf8");
      assert.throws(() => grantManagedActor(versionsDir, { ...input, actor: "linked" }), /cannot replace a version 2 managed-agent grant with a version 1 grant/);
      assert.equal(readFileSync(linkedFile, "utf8"), before);
    }
    putLinked({});
  });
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
  for (const ver of [3, undefined]) {
    check(`version ${ver ?? "absent"} is refused in lookup and listing`, () => {
      putLinked({ ver });
      const reason = new RegExp(`unknown actor-grant version ${ver} \\(expected 1 or 2\\)`);
      assert.throws(() => findManagedActor(versionsDir, owner, "linked"), reason);
      assert.throws(() => loadActorLedger(versionsDir), reason);
    });
  }
  putLinked({});
  check("version 2 is refused in the interactive row space", () => {
    writeFileSync(humanFile, JSON.stringify({ ...interactiveV1, ver: 2, agentUid, linkOperationId }));
    assert.throws(() => loadActorLedger(versionsDir), /human\.json: unreadable actor grant/);
  });
} finally {
  rmSync(versionsDir, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
