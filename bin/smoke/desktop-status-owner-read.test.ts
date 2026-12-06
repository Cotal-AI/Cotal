import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ownershipRecovery } from "../daemon/desktop.js";
import { unitReceiptFile } from "../daemon/install.js";

test("desktop status reads native service identity once and preserves refusal behavior", () => {
  const state = mkdtempSync(join(tmpdir(), "cotal-owner-read-"));
  const paths = { state };
  let reads = 0;
  let same = false;
  const identity = () => {
    reads++;
    return { same, installed: state, installedEntry: join(state, "dist", "cotal.js"), current: state, receiptKey: "fixture" };
  };
  try {
    assert.deepEqual(ownershipRecovery(paths, undefined, identity), {});
    assert.equal(reads, 0, "absent receipt needs no native read");
    writeFileSync(unitReceiptFile(paths), "fixture");
    assert.deepEqual(ownershipRecovery(paths, undefined, identity), { recovery: { reason: "another-installation", owner: { kind: "cli" } } });
    assert.equal(reads, 1, "one native identity read per status");
    same = true;
    assert.deepEqual(ownershipRecovery(paths, undefined, identity), {});
    assert.equal(reads, 2, "each status still reads current identity");
    assert.deepEqual(ownershipRecovery(paths, undefined, () => { reads++; throw new Error("native refusal"); }), {});
    assert.equal(reads, 3, "refusal does not cause another native read");
  } finally { rmSync(state, { recursive: true, force: true }); }
});
