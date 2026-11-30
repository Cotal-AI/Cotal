import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beginGlobalUpdateChild, claimGlobalNpmUpdateLock, claimIdleGlobalUpdateRoot, inspectGlobalUpdateChild, updateCustodyPrivateGroup, type UpdateCustodyAccounts } from "../src/extension-mutation.js";
import { acquireLock, processStartToken } from "../src/advisory-lock.js";

const uid = process.getuid!(), gid = process.getgid!();
const accounts: UpdateCustodyAccounts = {
  passwd: `fixture:x:${uid}:${gid}:fixture:/home/fixture:/bin/sh\n`,
  group: `fixture:x:${gid}:\n`,
  nsswitch: "passwd: files systemd\ngroup: files systemd\n",
};
assert.equal(updateCustodyPrivateGroup(accounts, uid, gid), true);
for (const bad of [
  { ...accounts, passwd: accounts.passwd + `other:x:${uid + 1}:${gid}:other:/home/other:/bin/sh\n` },
  { ...accounts, group: `fixture:x:${gid}:other\n` },
  { ...accounts, nsswitch: "passwd: files sss\ngroup: files\n" },
  { ...accounts, nsswitch: "passwd: files\n" },
  { ...accounts, passwd: "malformed" },
  { ...accounts, group: "malformed" },
  { ...accounts, group: accounts.group + accounts.group },
  { ...accounts, passwd: "x".repeat(1024 * 1024 + 1) },
]) assert.equal(updateCustodyPrivateGroup(bad, uid, gid), false);
assert.equal(updateCustodyPrivateGroup(accounts, uid, gid + 1), false);

const scratch = mkdtempSync(join(tmpdir(), "cotal-custody-"));
try {
  const ancestor = join(scratch, "share");
  const root = join(ancestor, "prefix", "lib", "node_modules");
  mkdirSync(root, { recursive: true, mode: 0o755 });
  chmodSync(ancestor, 0o775);
  const lock = acquireLock(join(root, ".cotal-update.lock"), { label: "fixture update" });
  try {
    assert.throws(() => claimIdleGlobalUpdateRoot(root), /held by a live process/);
    const mutation = beginGlobalUpdateChild(root, "reconcile");
    const markerPath = join(root, ".cotal-update-child");
    const pending = inspectGlobalUpdateChild(root, accounts);
    assert.equal(pending.owner.state, "active");
    assert.equal(pending.child?.phase, "pending");
    mutation.markLive(process.pid);
    const original = readFileSync(markerPath, "utf8");
    assert.equal(inspectGlobalUpdateChild(root, accounts).child?.phase, "live");
    assert.equal(readFileSync(markerPath, "utf8"), original, "inspection never clears or rewrites the marker");
    assert.throws(() => inspectGlobalUpdateChild(root, { ...accounts, group: `fixture:x:${gid}:other\n` }), /not protected/);
    chmodSync(ancestor, 0o777);
    assert.throws(() => inspectGlobalUpdateChild(root, accounts), /not protected/);
    chmodSync(ancestor, 0o775);
    writeFileSync(markerPath, "{}");
    assert.throws(() => inspectGlobalUpdateChild(root, accounts), /marker is invalid/);
    writeFileSync(markerPath, original);
    rmSync(markerPath);
    symlinkSync(join(root, "absent"), markerPath);
    assert.throws(() => inspectGlobalUpdateChild(root, accounts), /not protected/);
    rmSync(markerPath);
  } finally { lock.release(); }
  chmodSync(ancestor, 0o755);
  const markerPath = join(root, ".cotal-update-child");
  const marker = { phase: "ambiguous", owner: process.pid, nonce: "a".repeat(24), operation: "global reconcile", reason: "interrupted" };
  writeFileSync(markerPath, JSON.stringify(marker));
  assert.equal(claimIdleGlobalUpdateRoot(root), undefined);
  assert.equal(readFileSync(markerPath, "utf8"), JSON.stringify(marker));
  assert.throws(() => claimGlobalNpmUpdateLock(root, { repairAmbiguous: () => assert.fail("live owner must not enter repair") }), /owner is still running/);
  writeFileSync(markerPath, JSON.stringify({ ...marker, owner: 2147483647 }));
  assert.throws(() => claimGlobalNpmUpdateLock(root), /ended ambiguously/);
  assert.throws(() => claimGlobalNpmUpdateLock(root, { repairAmbiguous: () => { throw new Error("live writer"); } }), /live writer/);
  assert.equal(JSON.parse(readFileSync(markerPath, "utf8")).phase, "ambiguous");
  let checked = false;
  const release = claimGlobalNpmUpdateLock(root, { repairAmbiguous: () => { checked = true; } });
  try {
    assert.equal(checked, true);
    assert.equal(readdirSync(root).filter(name => name.startsWith(".cotal-update-child.retained-")).length, 1);
    assert.throws(() => claimGlobalNpmUpdateLock(root), /another cotal-ai update/);
  } finally { release(); }
  const idle = claimIdleGlobalUpdateRoot(root);
  assert.ok(idle);
  try { assert.throws(() => claimGlobalNpmUpdateLock(root), /another cotal-ai update/); }
  finally { idle(); }
  if (process.platform === "linux") {
    // The recorded leader is gone, but the process-group probe must still block repair.
    const group = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
    const exited = new Promise(resolve => group.once("exit", resolve));
    try {
      assert(group.pid);
      const evidence = JSON.stringify({ ...marker, owner: 2147483647, custody: { ownerStart: "1", pid: group.pid, start: `${processStartToken(group.pid)}-different` } });
      writeFileSync(markerPath, evidence);
      assert.throws(() => claimGlobalNpmUpdateLock(root), /child has surviving processes/);
      assert.equal(readFileSync(markerPath, "utf8"), evidence);
      group.kill("SIGTERM");
      await exited;
      claimGlobalNpmUpdateLock(root)();
      assert.equal(readdirSync(root).includes(".cotal-update-child"), false);
    } finally {
      if (group.exitCode === null && group.signalCode === null) group.kill("SIGKILL");
      await exited;
    }
  }
} finally { rmSync(scratch, { recursive: true, force: true }); }
console.log("update-custody.smoke: local primary-group proof and real-path marker inspection passed");
