import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { linuxServiceNodePath, retainLinuxServiceNode, verifyLinuxServiceNode } from "../daemon/service-node.js";
import { countedAssert, emitSentinel } from "./sentinel.mjs";

if (process.platform !== "linux") skipSuite("private Linux service Node: Linux only");
const counted = countedAssert(assert);
const check: typeof assert = counted.assert as typeof assert;
const state = realpathSync(mkdtempSync(join(tmpdir(), "cotal-service-node-")));
try {
  const node = linuxServiceNodePath(state);
  check.ok(!existsSync(dirname(node)), "planning does not create the Node store");
  retainLinuxServiceNode(state, node);
  check.equal(lstatSync(node).mode & 0o777, 0o700);
  check.equal(lstatSync(node).nlink, 1);
  check.deepEqual(readFileSync(node), readFileSync("/proc/self/exe"));
  const original = lstatSync(node);
  retainLinuxServiceNode(state, node);
  check.equal(lstatSync(node).ino, original.ino, "idempotent capture keeps the published inode");
  chmodSync(node, 0o755);
  check.throws(() => verifyLinuxServiceNode(state, node), /owned private executable/);
  rmSync(node);
  symlinkSync(process.execPath, node);
  check.throws(() => retainLinuxServiceNode(state, node), /owned private executable/);
  check.ok(lstatSync(node).isSymbolicLink(), "a foreign existing path is left alone");
  rmSync(node);
  writeFileSync(node, "wrong executable", { mode: 0o700 });
  check.throws(() => retainLinuxServiceNode(state, node), /digest changed/);
  check.equal(readFileSync(node, "utf8"), "wrong executable");
} finally { rmSync(state, { recursive: true, force: true }); }
emitSentinel({ passed: counted.cells(), failed: 0 });
