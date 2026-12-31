import nodeAssert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { epRequestSubject, mintLifecycleUid, RUN_DRIVER_CURRENT_GRANT_COMMANDS, runDriverCaller, type EpTarget } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { decideCurrentCapabilityGrant } from "../src/current-capability-grant.js";
import { grantActor, revokeActor } from "../src/ledger.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const dir = mkdtempSync(join(tmpdir(), "cotal-run-callers-"));
const records = join(dir, "run-callers");
const owner = `u_${"a".repeat(26)}`;
const space = "test", runId = `run-${"a".repeat(32)}`;
const caller = runDriverCaller(runId, owner), instanceId = mintLifecycleUid();
const exp = Math.floor(Date.now() / 1000) + 60;
const record = { space, runId, ...caller, exp, instanceId };
const path = join(records, `${caller.uid}.${owner}.${caller.actor}.json`);
const ownerTarget = { mode: "owner", tOwner: owner } as const;
const ask = (command: string, from = caller, target?: EpTarget, inSpace = space, pinned = false) => decideCurrentCapabilityGrant(dir, {
  space: inSpace, instanceId, policy: "current-grant", subject: epRequestSubject(inSpace, {
    endpoint: "manager", command, route: pinned ? { mode: "inst", instanceId } : { mode: "one" }, caller: from, target, nonce: mintLifecycleUid(),
  }),
});

try {
  mkdirSync(records);
  assert.deepEqual(RUN_DRIVER_CURRENT_GRANT_COMMANDS, ["turn", "inspect", "despawn", "spawn", "resolve-cwd"]);
  assert.deepEqual(await ask("inspect"), { decision: "denied" });
  grantActor(dir, { owner, actor: caller.actor, lifecycleUid: caller.uid, scope: ["run"], allowPublish: [], allowSubscribe: [] });
  assert.deepEqual(await ask("inspect"), { decision: "allowed" });
  revokeActor(dir, owner, caller.actor);
  assert.deepEqual(await ask("inspect"), { decision: "denied" });

  writeFileSync(path, JSON.stringify(record));
  for (const command of ["inspect", "turn", "despawn"])
    assert.deepEqual(await ask(command, caller, command === "inspect" ? undefined : ownerTarget), { decision: "outside-managed-scope", authority: "run-driver" });
  assert.deepEqual(await ask("spawn"), { decision: "outside-managed-scope", authority: "run-driver" });
  assert.deepEqual(await ask("resolve-cwd", caller, undefined, space, true), { decision: "denied" });
  writeFileSync(path, JSON.stringify({ ...record, placement: instanceId }));
  assert.deepEqual(await ask("resolve-cwd", caller, undefined, space, true), { decision: "outside-managed-scope", authority: "run-driver" });
  writeFileSync(path, JSON.stringify({ ...record, placement: mintLifecycleUid() }));
  assert.deepEqual(await ask("resolve-cwd", caller, undefined, space, true), { decision: "denied" });
  assert.deepEqual(await ask("resolve-cwd"), { decision: "denied" });
  assert.deepEqual(await ask("inspect", { ...caller, uid: mintLifecycleUid() }), { decision: "denied" });
  assert.deepEqual(await ask("inspect", { ...caller, owner: `u_${"b".repeat(26)}` }), { decision: "denied" });
  assert.deepEqual(await ask("inspect", caller, undefined, "another"), { decision: "denied" });
  assert.deepEqual(await ask("despawn", caller, { mode: "any", tOwner: owner }), { decision: "denied" });
  assert.deepEqual(await decideCurrentCapabilityGrant(dir, { artifactCaller: caller }), { decision: "denied" });
  for (const invalid of [{ ...record, exp: exp - 70 }, { ...record, runId: "another" }]) {
    writeFileSync(path, JSON.stringify(invalid));
    assert.deepEqual(await ask("inspect"), { decision: "denied" });
  }
  writeFileSync(path, "not-json");
  await assert.rejects(() => ask("inspect"), { code: "unavailable", outcome: "not-executed" });
  writeFileSync(path, JSON.stringify(record));
  assert.deepEqual(await ask("inspect"), { decision: "outside-managed-scope", authority: "run-driver" });
  console.log("workflow caller record: exact coordinates, profile isolation, command list, expiry and unreadable state passed");
} finally { rmSync(dir, { recursive: true, force: true }); }
emitSentinel({ passed: counted.cells(), failed: 0 });
