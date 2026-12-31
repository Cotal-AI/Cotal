import nodeAssert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { acquireLock, epRequestSubject, mintLifecycleUid } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { decideCurrentCapabilityGrant } from "../src/current-capability-grant.js";
import { grantActor } from "../src/ledger.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const [mode, dir, uid] = process.argv.slice(2);
const owner = `u_${"a".repeat(26)}`;
const query = (uid: string) => {
  const instanceId = mintLifecycleUid();
  return { space: "demo", instanceId, policy: "current-grant" as const, subject: epRequestSubject("demo", {
    endpoint: "manager", command: "spawn", route: { mode: "inst", instanceId },
    caller: { owner, actor: "person", uid }, nonce: mintLifecycleUid(),
  }) };
};

if (mode === "reader") {
  process.send!("ready");
  await once(process, "message");
  try { process.send!((await decideCurrentCapabilityGrant(dir!, query(uid!))).decision); }
  catch { process.send!("unavailable"); }
  finally { process.disconnect!(); }
} else {
  const root = mkdtempSync(join(tmpdir(), "cotal-current-grant-lock-"));
  const uid = mintLifecycleUid();
  const child = fork(process.argv[1]!, ["reader", root, uid]);
  const ended = once(child, "exit");
  try {
    grantActor(root, { owner, actor: "person", lifecycleUid: uid, scope: ["run", "artifacts"], allowPublish: [], allowSubscribe: [] });
    assert.equal((await once(child, "message"))[0], "ready");
    const lockPath = join(root, "managed-grant.lock");
    const lock = acquireLock(lockPath);
    const reply = once(child, "message").then(([decision]) => decision);
    child.send("read");
    const release = delay(100).then(() => lock.release());
    const results = await Promise.allSettled([
      Promise.resolve().then(() => decideCurrentCapabilityGrant(root, { artifactCaller: { owner, actor: "person", uid } })),
      reply,
      release,
    ]);
    assert.deepEqual(results.slice(0, 2).map(result => result.status === "fulfilled" ? result.value : "unavailable"),
      [{ decision: "allowed" }, "allowed"], "a short held lock must let both processes read");

    const held = acquireLock(lockPath);
    try {
      await assert.rejects(() => decideCurrentCapabilityGrant(root, query(uid), { deadline: performance.now() + 40 }),
        { code: "unavailable", outcome: "not-executed" });
    } finally { held.release(); }
    assert.deepEqual(await decideCurrentCapabilityGrant(root, query(uid)), { decision: "allowed", admin: false });
    if (process.getuid && process.getuid() !== 0) {
      chmodSync(root, 0o500);
      try {
        await assert.rejects(() => decideCurrentCapabilityGrant(root, { artifactCaller: { owner, actor: "person", uid } }),
          { code: "unavailable", outcome: "not-executed" });
        assert.equal(statSync(root).mode & 0o777, 0o500, "a grant read must leave state-directory permissions alone");
      } finally { chmodSync(root, 0o700); }
    }
    console.log("current grant lock: short hold, two processes, elapsed budget and recovery passed");
  } finally {
    if (child.exitCode === null) child.kill();
    await ended;
    rmSync(root, { recursive: true, force: true });
  }
  emitSentinel({ passed: counted.cells(), failed: 0 });
}
