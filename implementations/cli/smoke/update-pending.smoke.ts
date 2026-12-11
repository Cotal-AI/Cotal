import "./update-isolation.js";
import strictAssert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cachedUpdateSummary, extensionsManifestPath, homeCotalDir } from "@cotal-ai/workspace";
import { countedAssert, emitSentinel } from "../../../bin/smoke/sentinel.mjs";
import { readUpdatePending, type UpdatePending } from "../src/lib/update-pending.js";

const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
const roots = [process.env.HOME!, process.env.COTAL_HOME!, process.env.XDG_CONFIG_HOME!];
const manifest = extensionsManifestPath();
const receipt = join(homeCotalDir(), "update-recovery.json");
mkdirSync(join(process.env.XDG_CONFIG_HOME!, "cotal", "extensions"), { recursive: true, mode: 0o700 });

function hashes(): Record<string, string> {
  const result: Record<string, string> = {};
  function walk(path: string): void {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const file = join(path, entry.name);
      if (entry.isDirectory()) { result[file] = "directory"; walk(file); }
      else result[file] = createHash("sha256").update(readFileSync(file)).digest("hex");
    }
  }
  for (const root of roots) walk(root);
  return result;
}

function read(): UpdatePending {
  const before = hashes();
  const result = readUpdatePending("0.164.0");
  assert.deepEqual(hashes(), before, "diagnostic creates no files and changes no file hashes");
  if (result.kind === "version-mismatch") {
    assert.match(result.instruction, /`cotal update`/);
    assert.doesNotMatch(result.instruction, /--self/);
  } else if (result.kind !== "none") assert.match(result.instruction, /cotal update --self/);
  return result;
}

assert.deepEqual(read(), { kind: "none" }, "fresh metadata does not imply pending seeding");
writeFileSync(manifest, JSON.stringify({ extensions: [{ pkg: "third-party", version: "0.1.0", spec: "third-party@0.1.0", commands: [] }] }));
assert.deepEqual(read(), { kind: "none" }, "third-party skew is not a pending first-party update");
writeFileSync(manifest, JSON.stringify({ extensions: [{ pkg: "@cotal-ai/tmux", version: "0.161.1", spec: "@cotal-ai/tmux@0.161.1", commands: [] }] }));
const skew = read();
assert.equal(skew.kind, "version-mismatch");
if (skew.kind === "version-mismatch") assert.deepEqual(skew.extensions, [{ package: "@cotal-ai/tmux", version: "0.161.1" }]);
const recovery = { v: 1, previous: "0.161.1", target: "0.164.0", installed: "0.164.0", phase: "replacing", reason: "replacement pending", recordedAt: "2026-11-13T12:00:00.000Z" };
writeFileSync(receipt, JSON.stringify(recovery));
const pending = read();
assert.equal(pending.kind, "receipt", "receipt takes precedence over inventory skew");
if (pending.kind === "receipt") assert.deepEqual(pending.recovery, recovery);
writeFileSync(receipt, "{broken");
const unreadable = read();
assert.equal(unreadable.kind, "unreadable", "corrupt receipt is not absent metadata");
if (unreadable.kind === "unreadable") {
  assert.equal(unreadable.source, "receipt");
  assert.ok(unreadable.error.length > 0);
}
// A paused record that carries the retained decision is an installed release whose service runs, with Managers
// verified only locally: both notices say the versions and the update's own line, and none of them says it needs
// repair, is paused, is pending reconciliation, or tells the person to restore or rerun anything.
// A usable record: its snapshot exists in this configuration and its owner process is gone, so the record is
// the paused retained decision and not an unusable one to retire.
const retainedLine = "Cotal 0.164.0 is installed and its service is running. Manager m1 is running locally. Its mesh status could not be verified.";
const retainedSnapshot = mkdtempSync(join(process.env.XDG_CONFIG_HOME!, "cotal", ".update-snapshot-"));
writeFileSync(receipt, JSON.stringify({ ...recovery, previous: "0.161.1", installed: "0.164.0", phase: "paused", reason: "the retained Managers settled on local proof only",
  owner: { pid: 999_999_999, start: "gone-start", nonce: "gone-nonce" }, snapshot: retainedSnapshot,
  retainedPending: { id: "a".repeat(32), transaction: "gone-nonce", installation: "/prefix/lib/node_modules/cotal-ai", target: "0.164.0", cut: {}, pin: {}, line: retainedLine } }));
const retained = readUpdatePending("0.164.0");
const summary = cachedUpdateSummary("0.164.0");
for (const [where, text] of [["cotal status", retained.kind === "receipt" ? retained.instruction : JSON.stringify(retained)], ["the update summary", summary]] as const) {
  assert.ok(text.includes(retainedLine), `${where} prints the update's own line: ${text}`);
  assert.doesNotMatch(text, /needs repair|paused|can resume|Reconciliation pending|restore|cotal update/i, `${where} names no repair, pause, restore or rerun: ${text}`);
}
emitSentinel({ passed: counted.cells(), failed: 0 });
