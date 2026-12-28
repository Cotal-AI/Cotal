import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
  aclBucket, aclKey, BROKER_USER_INFO_SUBJECT, commitAcl, epAuthBucket, mintCreds, mintLifecycleUid, newIdentity, openAclRegistry,
  principalKey, recordsBucket, setupSpaceStreams, type AclRecord,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import * as authApi from "../src/index.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { CHAT_PARENT_ACTOR } from "../src/chat-parent-pin.js";
import { advanceChatSessionRow, compactChatSessionRow } from "../src/chat-session-row.js";
import { chatHolderHash } from "../src/chat-session-authority.js";
import { openLifecycleRegistry } from "../src/lifecycle-registry.js";
import { ensureRootCredential } from "../src/root-credential.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

assert.equal(typeof authApi.readChatRights, "function", "the published auth entry point exports the chat rights read");
const fixture = await startHostedAuthFixture("chat-rights", 2);
const { space, stateDir: dir, auth, accountPublicKey } = fixture.accounts[0];
const owner = authApi.deriveOwnerToken("s".repeat(32), "test|owner");
const dataAccount = { pub: accountPublicKey, signingSeed: auth.account.signingSeed };
const none = { capability: "no", readableChannel: "no", covered: "yes" };
const unknown = { capability: "unknown", readableChannel: "unknown", covered: "unknown" };
let passed = 0;

try {
  await setupSpaceStreams({ space, servers: fixture.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const writer = await openAuthorityClient({ server: fixture.servers, space, dataAccount, label: "chat-rights-fixture-writer",
    grants: id => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
  let userPublicKey = "";
  const publish = [BROKER_USER_INFO_SUBJECT, "$JS.API.INFO", ...[aclBucket(space), recordsBucket(space), epAuthBucket(space)].flatMap(bucket => [
    `$JS.API.STREAM.INFO.KV_${bucket}`, `$JS.API.STREAM.MSG.GET.KV_${bucket}`,
  ])];
  const observer = await openAuthorityClient({ server: fixture.servers, space, dataAccount, label: "chat-rights-fixture-reader",
    grants: id => { userPublicKey = id; return { publish, subscribe: [`_INBOX_${id}.>`] }; }, log: () => {} });
  const plane = await authApi.openAuthAuthorityPlane({ server: fixture.servers, space, dir, identityRoot: dir, dataAccount, log: () => {},
    chatSweepMs: 120_000, probeEvictor: async principal => ({ principal, kicked: 0, remaining: 0, verifiedGone: true, scanComplete: true }) });
  try {
    const registry = await openLifecycleRegistry(writer.nc, space);
    const acl = await openAclRegistry(writer.nc, space);
    const parentUid = mintLifecycleUid();
    const channel = "review.private";
    const outside = "review.other";
    const parentRead = [channel, outside];
    const putParent = (allowSubscribe: string[], allowPublish = [channel]) => authApi.grantActor(dir, { owner, actor: CHAT_PARENT_ACTOR, lifecycleUid: parentUid,
      scope: ["spawn"], allowSubscribe, allowPublish });
    putParent(parentRead);
    await ensureRootCredential(registry, { owner, actor: CHAT_PARENT_ACTOR, lifecycleUid: parentUid, managerInstance: "fixture" });
    const admit = (holderProof: string, read: string[], ttlSec = 600) =>
      plane.openChatSession({ owner, holderHash: chatHolderHash(holderProof), read, post: [channel], ttlSec });
    const observe = (target: { actor: string; lifecycleUid: string }, observedRead = [channel], account = accountPublicKey) =>
      authApi.readChatRights({ ...target, owner, space, dir, nc: observer.nc, accountPublicKey: account, userPublicKey, observedRead });
    const holderProof = randomUUID();
    const active = await admit(holderProof, [channel]);
    const principal = principalKey(owner, active.actor).key;
    const key = aclKey(principal, active.lifecycleUid);
    const allowed = { capability: "no", readableChannel: "yes", covered: "yes" };
    const wider = { ...allowed, covered: "no" };
    const issues: string[] = [];
    assert.deepEqual(await observe(active), allowed, "active chat uses the capability-free callout projection and its ACL is covered"); passed++;
    const check = async (name: string, reads: string[], expected: typeof allowed) => {
      const actual = await observe(active, reads);
      try { assert.deepEqual(actual, expected, name); passed++; }
      catch (error) { issues.push(String(error)); }
    };
    const narrowed = await commitAcl(acl, principal, active.lifecycleUid, []);
    assert.deepEqual(narrowed.issuedAllowSubscribe, [channel]);
    await check("narrowing delivery does not erase the broker-issued readable channel", [], allowed);
    const restored = await commitAcl(acl, principal, active.lifecycleUid, [channel]);
    const writeObserved = (record: AclRecord) => acl.put(key, new TextEncoder().encode(JSON.stringify(record)));
    await writeObserved({ ...restored, revision: restored.revision + 1, allowSubscribe: [channel, outside] });
    await check("a live list wider than issuance is refused with the parent unchanged", [channel, outside], wider);
    putParent(parentRead, []);
    await check("a live list wider than issuance is still refused after a post-only parent change", [channel, outside], wider);
    await writeObserved({ ...restored, revision: restored.revision + 2 });
    assert.deepEqual(issues, []);
    putParent([]);
    assert.deepEqual(await observe(active), { capability: "no", readableChannel: "yes", covered: "no" }, "narrowing the same parent makes the same broker list wider"); passed++;
    putParent([...parentRead, "review.added"]);
    assert.deepEqual(await observe(active), allowed, "a parent that gained a channel still covers the chat it opened"); passed++;
    await commitAcl(acl, principal, active.lifecycleUid, []);
    putParent([outside]);
    assert.deepEqual(await observe(active, []), { ...allowed, covered: "unknown" },
      "a narrowed delivery list is not enough once the parent lost a channel the chat was issued"); passed++;
    await commitAcl(acl, principal, active.lifecycleUid, [channel]);
    putParent(parentRead);
    assert.deepEqual(await observe(active, []), unknown, "a caller-supplied subset does not match the live broker list"); passed++;
    const postOnly = await admit(randomUUID(), []);
    assert.deepEqual(await observe(postOnly, []), none, "posting does not count as a readable channel or capability"); passed++;
    assert.deepEqual(await observe({ ...active, lifecycleUid: mintLifecycleUid() }), unknown, "a different lifecycle is unknown"); passed++;
    assert.deepEqual(await observe(active, [channel], fixture.accounts[1].accountPublicKey), unknown, "a different account is unknown"); passed++;
    assert.deepEqual(await observe({ actor: `chat_${"a".repeat(26)}`, lifecycleUid: mintLifecycleUid() }), unknown, "a missing row is unknown"); passed++;
    const partial = await admit(randomUUID(), [channel]);
    writeFileSync(join(dir, "chat-sessions", `${owner}.${partial.actor}.json`), '{"ver":1,');
    assert.deepEqual(await observe(partial), unknown, "a partial row is unknown"); passed++;
    const expired = await admit(randomUUID(), [channel], 2);
    await wait(Math.max(0, (expired.expiresAt + 1) * 1000 - Date.now()));
    assert.deepEqual(await observe(expired), unknown, "expiry without retirement is unknown"); passed++;
    const split = await admit(randomUUID(), [channel]);
    advanceChatSessionRow(dir, { owner, actor: split.actor, lifecycleUid: split.lifecycleUid },
      { state: "retired", retiredAt: Date.now(), retireOutcome: "retired" });
    assert.deepEqual(await observe(split), unknown, "local retirement with no terminal broker proof is unknown"); passed++;
    assert.equal((await plane.retireChatSession({ owner, actor: active.actor, lifecycleUid: active.lifecycleUid, holderProof })).outcome, "retired");
    assert.deepEqual(await observe(active, []), none, "completed stock retirement is no/no and covers the empty list"); passed++;
    compactChatSessionRow(dir, { owner, actor: active.actor, lifecycleUid: active.lifecycleUid });
    assert.deepEqual(await observe(active, []), none, "the exact lifecycle tombstone keeps the retirement answer"); passed++;
  } finally { await plane.close(); await observer.close(); await writer.close(); }
} finally { await fixture.close(); }
emitSentinel({ passed, failed: 0 });
