import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { copyConnectorTree, win32ProcessBinding } from "@cotal-ai/workspace";
import { localWriterGapBatchWin32 } from "../../packages/workspace/src/windows-writer-check.js";

if (process.platform !== "win32") {
  console.log("UNRUN long Windows connector ACL paths require Windows");
  process.exit(0);
}

const root = mkdtempSync(join(homedir(), "acl-"));
let passed = 0;
let failed = 0;
function cell(name: string, run: () => void): void {
  try { run(); console.log(`PASS ${name}`); passed++; }
  catch (error) { console.error(`FAIL ${name}`, error); failed++; }
}
try {
  const suffix = join("node_modules", "@cotal-ai", "connector-fixture", "node_modules", "dependency", "x".repeat(75), "y".repeat(90));
  const installed = join(root, "installed"), stage = join(root, "stage");
  const file = (prefix: string) => join(prefix, suffix, "private.json");
  for (const prefix of [installed, stage]) {
    mkdirSync(toNamespacedPath(join(prefix, suffix)), { recursive: true });
    writeFileSync(toNamespacedPath(file(prefix)), "private\n");
    const binding = win32ProcessBinding();
    assert.ok(file(prefix).length > 260);
    assert.equal(binding.securityInfo(toNamespacedPath(file(prefix))).owner, binding.userSid());
    try { binding.securityInfo(file(prefix)); }
    catch (error) { console.log(`Raw native diagnostic (${file(prefix).length} UTF-16 units): ${String(error)}`); }
    cell(`read private ACL in ${prefix === stage ? "stage" : "installed copy"}`, () => {
      assert.equal(localWriterGapBatchWin32([{ path: file(prefix), link: false }]), undefined);
    });
  }
  cell("copy a protected connector tree with a deep file", () => {
    copyConnectorTree(installed, join(root, "cloned"));
  });
  cell("a missing deep entry still refuses", () => {
    const missing = join(stage, suffix, "missing.json");
    assert.deepEqual(localWriterGapBatchWin32([{ path: missing, link: false }]), { path: missing, reason: "could not be read" });
  });
} finally { rmSync(toNamespacedPath(root), { recursive: true, force: true, maxRetries: 5 }); }
console.log(`COTAL_SMOKE_SENTINEL cells=${passed + failed} passed=${passed} failed=${failed}`);
if (failed) process.exitCode = 1;
