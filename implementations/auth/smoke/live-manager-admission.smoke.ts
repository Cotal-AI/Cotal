import nodeAssert from "node:assert/strict";
import { headers } from "@nats-io/transport-node";
import type { KV } from "@nats-io/kv";
import { contractDigest, epRequestSubject, mintLifecycleUid, principalKey, REQUEST_INFO_HEADER } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { makeLiveManagerAdmission } from "../src/live-manager-admission.js";
import type { ServiceLiveRights } from "../src/service-live-rights.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const space = "live_manager_fixture";
const owner = `u_${"a".repeat(26)}`;
const actor = "recipient", uid = mintLifecycleUid();
const generation = "a".repeat(32);
const caller = { owner, actor, uid, generation }, nonce = mintLifecycleUid();
const account = `A${"A".repeat(55)}`;
const serverId = `N${"A".repeat(55)}`;
const command = "live-run-start";
const subject = epRequestSubject(space, { route: { mode: "one" }, endpoint: "manager", command, caller, nonce });
const publisher = headers();
publisher.set(REQUEST_INFO_HEADER, JSON.stringify({ kind: "Client", acc: account, user: principalKey(owner, actor).name, server: "fixture", id: 7 }));
const digest = contractDigest(null);
const message = { subject, headers: publisher, admittedAtMonotonicMs: performance.now(),
  data: new TextEncoder().encode(JSON.stringify({ v: 1, id: nonce, class: "ephemeral", replyExpected: true,
    deadlineMs: 2_000, from: { id: principalKey(owner, actor).key, name: actor },
    op: { endpoint: "manager", command, inputDigest: digest, outputDigest: digest } })) };

let allowed = true, readCount = 0;
const rights: Pick<ServiceLiveRights, "resolveLiveRightsCaller" | "readLiveCapability"> = {
  resolveLiveRightsCaller: async (target: Parameters<ServiceLiveRights["resolveLiveRightsCaller"]>[0]) => {
    assert.deepEqual(target, { owner, actor, serverId, cid: 7, generation, mediatedManagerIngress: true });
    return { space, owner, actor, lifecycleUid: uid };
  },
  readLiveCapability: async () => { readCount++; return { decision: allowed ? "allowed" : "denied" }; },
};
const claimed = new Set<string>();
const claims: Pick<KV, "create"> = { async create(key: string) {
  if (claimed.has(key)) throw Object.assign(new Error("exists"), { code: 10071 });
  claimed.add(key);
  return 1;
} };
const source = { read: async (name: string) => name === subject ? message : undefined, serverIdFor: async () => serverId };
const admission = makeLiveManagerAdmission(space, account, source, rights, claims);
const refusal = (code: string) => (error: unknown) => (error as { code?: string })?.code === code;

const first = await admission(command, subject, owner);
await first.claim();
const replay = await makeLiveManagerAdmission(space, account, source, rights, claims)(command, subject, owner);
await assert.rejects(replay.claim(), refusal("conflict"));
allowed = false;
await assert.rejects(first.recheck(), refusal("permission-denied"));
assert.equal(readCount, 3);
await assert.rejects(admission("live-spawn", subject, owner), refusal("permission-denied"));
await assert.rejects(admission(command, subject, `u_${"b".repeat(26)}`), refusal("permission-denied"));
await assert.rejects(makeLiveManagerAdmission(space, `A${"B".repeat(55)}`, source, rights, claims)(command, subject, owner), refusal("permission-denied"));
console.log("PASS: dedicated Manager admission pins attribution and generation, shares the replay claim, and rechecks at mutation");
emitSentinel({ passed: counted.cells(), failed: 0 });
