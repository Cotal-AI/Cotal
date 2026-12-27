/** Durable enrollment custody. The CLI timeout cases run against a real host in the live suite. */
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { workspaceSecretStore } from "@cotal-ai/workspace";
import { mintLifecycleUid, type SecretStore } from "@cotal-ai/core";
import { pendingEnrollment, unlabelled } from "../src/pending-enrollment.js";
import { loadOrCreateRemoteManagerIdentity, remoteManagedAgentEnrollmentRequest } from "../src/remote-authority.js";

const root = mkdtempSync(join(tmpdir(), "pending-enrollment-"));
const store = workspaceSecretStore(root);
const space = "pending-enrollment";
const state = loadOrCreateRemoteManagerIdentity(root, space);
const target = { actor: "alpha", label: "alpha", allowSubscribe: ["general"], allowPublish: [] };
const input = { target, spawn: { served: "original-request" } };
const authority = { target, owner: "owner", caller: { owner: "owner", actor: "cli" } };
const args = { store, space, instanceId: state.instanceId, actor: "alpha", input, authority };
const first = await pendingEnrollment(args);
assert.equal(first.created, true);
const hash = (token: string) => createHash("sha256").update(token).digest("hex");
const request = (p: typeof first) => remoteManagedAgentEnrollmentRequest(state, "cli", "proof", 1,
  { ...p.record.input.target, tokenHash: hash(p.record.actorToken) }, p.record.input.spawn, p.record.requestId);

// A later process uses the same persisted token, request and original served request.
const later = await pendingEnrollment({ ...args, store: workspaceSecretStore(root),
  input: { target, spawn: { served: "later-request" } } });
assert.equal(later.created, false);
assert.deepEqual(request(later), request(first));
assert.equal(later.record.lifecycleUid, first.record.lifecycleUid);

// Parallel load-or-create callers all keep the winner, never their discarded candidate token.
const concurrent = await Promise.all(Array.from({ length: 8 }, () => pendingEnrollment(args)));
for (const p of concurrent) assert.deepEqual(p.record, first.record);
for (const changed of [
  { ...authority, owner: "other" },
  { ...authority, caller: { owner: "owner", actor: "other" } },
  { ...authority, target: { ...target, allowSubscribe: ["other"] } },
  { ...authority, runId: "other-run" },
]) await assert.rejects(pendingEnrollment({ ...args, authority: changed }), /earlier enrollment with different launch authority/);
assert.equal(await store.get(first.key), await workspaceSecretStore(root).get(first.key));

// A label grants nothing, and another release may label the same start differently. Such an enrollment is
// replayed as it was sent, because the host holds its request id to the same request.
const relabelled = await pendingEnrollment({ ...args, input: { ...input, target: { ...target, label: "other" } }, authority: { ...authority, target: { ...target, label: "other" } } });
assert.deepEqual(request(relabelled), request(first));

// A file permission that the launch took from its spawner may be less by now. The same launch goes on with the lesser
// one, under the same token and request id, and the record keeps that. Nothing else may differ, and a list that the
// persona names stays exact.
const withFiles = (files: string | undefined, more: string[] = []) => {
  const wanted = { ...target, actor: "files", ...(files || more.length ? { capabilities: [...more, ...(files ? [files] : [])] } : {}) };
  return { ...args, actor: "files", input: { ...input, target: wanted }, authority: { ...authority, target: wanted } };
};
const sends = await pendingEnrollment({ ...withFiles("artifacts"), filesByDefault: true });
await assert.rejects(pendingEnrollment(withFiles("artifacts-read")), /earlier enrollment with different launch authority/);
await assert.rejects(pendingEnrollment({ ...withFiles("artifacts-read", ["spawn"]), filesByDefault: true }), /earlier enrollment with different launch authority/);
const wider = withFiles("artifacts-read");
await assert.rejects(pendingEnrollment({ ...wider, filesByDefault: true, authority: { ...wider.authority, target: { ...wider.authority.target, ...{ allowSubscribe: ["other"] } } } }), /earlier enrollment with different launch authority/);
for (const [asks, kept] of [["artifacts", ["artifacts"]], ["artifacts-read", ["artifacts-read"]], ["artifacts", ["artifacts-read"]], [undefined, undefined], ["artifacts", undefined]] as const) {
  const next = await pendingEnrollment({ ...withFiles(asks), filesByDefault: true }), sent = next.record.input.target as { capabilities?: string[] };
  assert.deepEqual([next.created, sent.capabilities, next.record.requestId, next.record.actorToken], [false, kept, sends.record.requestId, sends.record.actorToken]);
  assert.deepEqual((JSON.parse((await store.get(sends.key))!) as typeof sends.record).input, next.record.input);
}

// Another instance and another space cannot acquire this instance's token.
const otherInstance = await pendingEnrollment({ ...args, instanceId: mintLifecycleUid() });
const otherSpace = await pendingEnrollment({ ...args, space: "other-space" });
assert.notEqual(otherInstance.record.actorToken, first.record.actorToken);
assert.notEqual(otherSpace.record.actorToken, first.record.actorToken);

// An authority that nothing could match is refused before it is stored, so the name stays free.
for (const invalid of [null, { ...authority, target: null }, { ...authority, target: [] }, { ...authority, target: "x" }, { ...authority, target: { ...target, label: "" } }, { ...authority, target: { ...target, label: 123 } }]) {
  await assert.rejects(pendingEnrollment({ ...args, actor: "beta", authority: invalid as never }));
  assert.equal(await store.get(first.key.replace("alpha", "beta")), undefined);
}
// So is a request that is no canonical JSON, here with half of a surrogate pair.
await assert.rejects(pendingEnrollment({ ...args, actor: "beta", input: { target, spawn: { served: "\ud800" } } }));
assert.equal(await store.get(first.key.replace("alpha", "beta")), undefined);
// The checked request is the saved one, also when a value reads differently the second time.
let reads = 0;
const shifting = await pendingEnrollment({ ...args, actor: "gamma", input: { target, spawn: { get served() { return ++reads === 1 ? "first" : "\ud800"; } } } });
assert.equal(shifting.record.input.spawn.served, "first");
assert.equal((await pendingEnrollment({ ...args, actor: "beta" })).created, true);
for (const damaged of [null, undefined, 123, true, "ab", [], ["a"]]) assert.throws(() => unlabelled(damaged as never), /not an object/);

// A damaged or unreadable record fails closed without overwriting it.
const intact = JSON.parse((await store.get(first.key))!) as { authority: string };
for (const damaged of [undefined, null, 123, "", "{broken", "null", JSON.stringify({ ...authority, target: { ...target, label: 123 } })]) {
  const record = JSON.stringify({ ...intact, authority: damaged });
  await store.put(first.key, record);
  await assert.rejects(pendingEnrollment(args), /earlier enrollment with different launch authority/);
  await assert.rejects(pendingEnrollment({ ...args, authority: null as never }));
  assert.equal(await store.get(first.key), record);
}
await store.put(first.key, "null");
await assert.rejects(pendingEnrollment(args), /invalid/);
assert.equal(await store.get(first.key), "null");
await store.put(first.key, '{"actorToken":"private-record');
await assert.rejects(pendingEnrollment(args), (error: unknown) => error instanceof Error
  && /unreadable/.test(error.message) && !error.message.includes("private-record"));
const failedStore: SecretStore = {
  identity: store.identity,
  get: async () => { throw new Error("read unavailable"); },
  create: async () => false,
  put: async () => { throw new Error("must not replace"); },
  delete: async () => { throw new Error("must not delete"); },
};
await assert.rejects(pendingEnrollment({ ...args, store: failedStore }), /read unavailable/);
await store.delete(first.key);
const successor = await pendingEnrollment(args);
assert.notEqual(successor.record.actorToken, first.record.actorToken);
assert.notEqual(successor.record.requestId, first.record.requestId);
console.log("pending enrollment smoke: replay, concurrency, authority isolation, corrupt-store refusal and successor identity passed");
console.log(`Retained fixture: ${root}`);
