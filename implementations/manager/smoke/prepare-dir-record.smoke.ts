// The shapes `prepare-dir` builds on: the job record and its parser, the job bucket keys, the
// arguments digest, and folder source registration. Pure, with no broker. Every cell runs and is
// counted.
import { FolderSourceRefusal, PREPARE_DIR_REASONS, registry, type FolderSource } from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { canonicalArgsDigest, parsePrepareDirJobRecord, prepareDirJobKey, prepareDirLeftKey } from "../src/prepare-dir-record.js";

const EXPECTED_CELLS = 38;
let passed = 0, failed = 0;
const cell = (name: string, ok: boolean, seen?: unknown) => {
  if (ok) { passed++; console.log("PASS " + name); return; }
  failed++; console.log("FAIL " + name + (seen === undefined ? "" : " - " + JSON.stringify(seen)));
};
const parses = (record: unknown) => {
  const stored = JSON.stringify(record);
  try { return JSON.stringify(parsePrepareDirJobRecord(JSON.parse(stored))) === stored; } catch { return false; }
};
const refused = (raw: unknown) => {
  try { parsePrepareDirJobRecord(raw); return false; } catch (error) { return error instanceof TypeError; }
};
const throws = (run: () => unknown) => {
  try { run(); return false; } catch { return true; }
};

const instanceId = "a".repeat(26), callerKey = "c".repeat(64), path = "/home/person/projects/app";
const running = {
  v: 1, state: "running", jobId: "job_1", instanceId, callerKey, requestKey: "req-1", source: "clone",
  argsDigest: canonicalArgsDigest({ url: "https://example.com/app.git" }), parent: "/home/person/projects", target: "app",
  preExisting: false, createdAt: 1_000, deadlineAt: 1_000 + 30 * 60_000,
};
const done = { ...running, state: "done", path, reused: false };
const failedWith = (cleanup: unknown, preExisting = false) => ({ ...running, state: "failed", preExisting, reason: "unreachable", cleanup });
const without = (raw: Record<string, unknown>, field: string) => Object.fromEntries(Object.entries(raw).filter(([key]) => key !== field));

cell("round trip: running", parses(running));
cell("round trip: done", parses(done));
cell("round trip: failed, not-needed", parses(failedWith({ outcome: "not-needed" })));
cell("round trip: failed, removed", parses(failedWith({ outcome: "removed" })));
cell("round trip: failed, left", parses(failedWith({ outcome: "left", path })));
cell("round trip: failed on a folder that existed, not-needed", parses(failedWith({ outcome: "not-needed" }, true)));

cell("refused: an unknown version", refused({ ...running, v: 2 }));
cell("refused: an unknown state", refused({ ...running, state: "queued" }));
cell("refused: an unknown field", refused({ ...running, note: "x" }));
cell("refused: a record carrying the arguments", refused({ ...done, args: { url: "https://token@example.com/app.git" } }));
cell("refused: a missing common field", refused(without(running, "argsDigest")));
cell("refused: a done record without its path", refused(without(done, "path")));
cell("refused: a failed record without cleanup", refused(without(failedWith({ outcome: "removed" }), "cleanup")));
cell("refused: a done record with a reason", refused({ ...done, reason: "timed-out" }));
cell("refused: a running record with a cleanup", refused({ ...running, cleanup: { outcome: "removed" } }));
cell("refused: a reason outside the list", refused({ ...failedWith({ outcome: "removed" }), reason: "crashed" }));
cell("refused: a left cleanup without its path", refused(failedWith({ outcome: "left" })));
cell("refused: a cleanup with an unknown field", refused(failedWith({ outcome: "removed", path })));
cell("refused: a folder that existed, recorded as removed", refused(failedWith({ outcome: "removed" }, true)));
cell("refused: a folder that existed, recorded as left", refused(failedWith({ outcome: "left", path }, true)));
cell("refused: a target that is not one folder name", ["..", ".", "a/b", ""].every((target) => refused({ ...running, target })));
cell("refused: a relative parent", refused({ ...running, parent: "projects" }));
cell("refused: a deadline that is not after creation", refused({ ...running, deadlineAt: running.createdAt }));
cell("refused: a non-object", [null, [], "running", 1].every((raw) => refused(raw)));

cell("key: a job key is instance, caller, request", prepareDirJobKey(instanceId, callerKey, "req-1") === `${instanceId}.${callerKey}.req-1`);
const leftKey = prepareDirLeftKey(instanceId, path);
cell("key: a left key is instance, left, path digest, and stable",
  /^a{26}\.left\.[0-9a-f]{64}$/.test(leftKey) && leftKey === prepareDirLeftKey(instanceId, path) && leftKey !== prepareDirLeftKey(instanceId, path + "2"), leftKey);
const unsafeRequestKeys = ["a.b", "a*", ">", "a b", "", "x".repeat(65), "ä"];
cell("key: an unsafe request key is refused", unsafeRequestKeys.every((requestKey) => throws(() => prepareDirJobKey(instanceId, callerKey, requestKey))),
  unsafeRequestKeys.filter((requestKey) => !throws(() => prepareDirJobKey(instanceId, callerKey, requestKey))));
cell("key: a 64-character request key is accepted", !throws(() => prepareDirJobKey(instanceId, callerKey, "x".repeat(64))));
cell("key: a caller key that is not a sha256 hex digest is refused",
  ["left", "C".repeat(64), "c".repeat(63), `${"c".repeat(32)}.${"c".repeat(31)}`].every((key) => throws(() => prepareDirJobKey(instanceId, key, "req-1"))));
cell("key: an unsafe instance id is refused by both keys",
  ["a.b", "A".repeat(26), "*", "a".repeat(25)].every((id) => throws(() => prepareDirJobKey(id, callerKey, "req-1")) && throws(() => prepareDirLeftKey(id, path))));

const digest = canonicalArgsDigest({ url: "https://example.com/app.git", branch: "main", name: "app" });
cell("digest: argument order does not change it", digest === canonicalArgsDigest({ name: "app", branch: "main", url: "https://example.com/app.git" }));
cell("digest: a changed value changes it", digest !== canonicalArgsDigest({ url: "https://example.com/app.git", branch: "dev", name: "app" }));

cell("reasons: the list is the nine agreed reasons", JSON.stringify(PREPARE_DIR_REASONS) === JSON.stringify(
  ["tool-missing", "access-refused", "ref-not-found", "unreachable", "folder-not-empty", "source-failed", "unavailable", "path-not-allowed", "timed-out"]));
const refusal = new FolderSourceRefusal("ref-not-found", "no such branch");
cell("refusal: a source refusal carries its reason and detail", refusal instanceof Error && refusal.reason === "ref-not-found" && refusal.detail === "no such branch");
cell("refusal: a reason only the Manager decides is refused", throws(() => new FolderSourceRefusal("timed-out" as never, "x")));

const source: FolderSource = {
  kind: "folder-source", name: "probe-source", args: [{ name: "url", required: true, label: "Repository URL" }],
  availability: async () => ({ available: true }), target: () => "app",
  prepare: async ({ parent, target }) => ({ path: parent + "/" + target, reused: false }), abandon: async () => {},
};
registry.register(source);
cell("registry: a source registers and resolves", registry.resolve<FolderSource>("folder-source", "probe-source") === source);
cell("registry: a duplicate name throws and the first stays",
  throws(() => registry.register({ ...source })) && registry.resolve<FolderSource>("folder-source", "probe-source") === source);

cell("every cell ran", passed + failed + 1 === EXPECTED_CELLS, passed + failed + 1);
console.log("prepare-dir record: " + passed + " passed, " + failed + " failed");
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
