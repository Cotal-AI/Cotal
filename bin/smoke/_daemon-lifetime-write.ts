import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { mock } from "node:test";
import { holdLifetime, observeLifetimeRecord } from "../daemon/lifetime.js";

/** A child exiting would hide a leaked lock. Retry in this process, on the same inode. */
export function checkLifetimeWrite(root: string): void {
  const old = { v: 1, pid: 123, startedAt: "old", socket: { path: join(root, "é".repeat(80)), dev: 1, ino: 2 } };
  const before = JSON.stringify(old) + "\n";
  for (const [mode, code] of [["none", "ENOSPC"], ["prefix", "EDQUOT"], ["short", ""]] as const) {
    const path = join(root, `record-${mode}`);
    fs.writeFileSync(path, before);
    const ino = fs.statSync(path).ino;
    const original = fs.writeSync;
    let writes = 0;
    const fault = mock.method(fs, "writeSync", (fd: number, ...args: unknown[]) => {
      if (fs.readlinkSync(`/proc/self/fd/${fd}`) === path) {
        writes++;
        if (mode !== "none" && writes === 1 && Buffer.isBuffer(args[0])) return original(fd, args[0], 0, 3, 0);
        if (code) throw Object.assign(new Error(code), { code });
      }
      return Reflect.apply(original, fs, [fd, ...args]);
    });
    syncBuiltinESMExports();
    try {
      if (code) {
        assert.throws(() => holdLifetime(path), { code: "OPERATION_FAILED" });
        if (mode === "none") assert.equal(fs.readFileSync(path, "utf8"), before);
        else assert.deepEqual(observeLifetimeRecord(path), { empty: false, record: undefined });
      } else {
        const held = holdLifetime(path);
        try {
          assert.deepEqual(held.previous, old);
          assert.equal(observeLifetimeRecord(path).record?.pid, process.pid);
          assert.equal(observeLifetimeRecord(path).record?.socket, undefined);
        } finally { held.release(); }
      }
    } finally { fault.mock.restore(); syncBuiltinESMExports(); }
    assert.ok(writes > 0);
    assert.equal(fs.statSync(path).ino, ino);
    const retry = holdLifetime(path);
    try { assert.deepEqual(retry.previous, mode === "none" ? old : undefined); }
    finally { retry.release(); }
  }
}
