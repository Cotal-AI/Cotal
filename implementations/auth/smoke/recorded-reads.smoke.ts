import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  aclBucket, aclKey, BROKER_USER_INFO_SUBJECT, commitAcl, CotalEndpoint, epAuthBucket, mintCreds, mintLifecycleUid,
  newIdentity, openAclRegistry, pluginChannelSpaceStateSubject, presenceBucket, principalKey, recordsBucket, reissueAcl, setupSpaceStreams,
} from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { checkRecordedReads, deriveOwnerToken, grantActor, grantManagedActor, ledgerRowFilename, managedActorLedgerDir,
  newActorToken, openAuthAuthorityPlane, revokeActor, type CheckRecordedReadsOptions, type RecordedReadResult, type RecordedReadsPage } from "../src/index.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { chatHolderHash, chatSweepOpId, openChatSessionAuthority } from "../src/chat-session-authority.js";
import { CHAT_PARENT_ACTOR } from "../src/chat-parent-pin.js";
import { advanceChatSessionRow, compactChatSessionRow, readChatSessionRow } from "../src/chat-session-row.js";
import { openChatAuthorityStore } from "../src/chat-session-store.js";
import { observeGate, openLifecycleRegistry, readLifecycleHeadForOperation, registryStores } from "../src/lifecycle-registry.js";
import { ensureRootCredential } from "../src/root-credential.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const fixture = await startHostedAuthFixture("recorded-reads", 2);
const { space, stateDir: dir, auth, accountPublicKey } = fixture.accounts[0];
const owner = deriveOwnerToken("s".repeat(32), "test|owner");
const read = ["general", "review.>"];
const dataAccount = { pub: accountPublicKey, signingSeed: auth.account.signingSeed };
const checks: string[] = [];

function cell(name: string, assertion: () => void): void {
  assertion();
  checks.push(name);
  console.log(`  ✓ ${name}`);
}

async function openObserver() {
  let userPublicKey = "";
  const streams = [aclBucket(space), recordsBucket(space), epAuthBucket(space), presenceBucket(space)].map(bucket => `KV_${bucket}`);
  const publish = [BROKER_USER_INFO_SUBJECT, "$JS.API.INFO", ...streams.flatMap(stream => [
    `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${stream}`,
  ])];
  const observer = await openAuthorityClient({ server: fixture.servers, space, dataAccount, label: "recorded-read-observer",
    grants: id => { userPublicKey = id; return { publish, subscribe: [`_INBOX_${id}.>`] }; }, log: () => {} });
  return { observer, options: { nc: observer.nc, space, dir, accountPublicKey, userPublicKey, limit: 30 } };
}

type CheckPage = (args?: Partial<CheckRecordedReadsOptions>) => Promise<RecordedReadsPage>;

async function checkRolledBackAdmission(
  registry: Awaited<ReturnType<typeof openLifecycleRegistry>>, nc: CheckRecordedReadsOptions["nc"],
  one: (uid: string) => Promise<RecordedReadResult>, putParent: (reads: string[]) => unknown,
) {
  const { authKv, jsm } = registryStores(registry);
  const store = openChatAuthorityStore(authKv, jsm, space);
  const holderHash = chatHolderHash(randomUUID());
  const unreachable = async () => { throw new Error("a never-activated session cannot reach this step"); };
  const authority = openChatSessionAuthority({ space, dir, registry, managerInstance: "fixture",
    retireLifecycle: unreachable, provisionFootprint: unreachable, deprovisionFootprint: async () => {}, now: Date.now, log: () => {} });
  const request = nc.request.bind(nc);
  let routingReads = 0;
  nc.request = async (...args) => {
    const reply = await request(...args);
    if (args[0] === `$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}` && args[1] instanceof Uint8Array &&
        JSON.parse(new TextDecoder().decode(args[1])).last_by_subj === pluginChannelSpaceStateSubject(space) && ++routingReads === 2) {
      // The first read builds the parent pin; the second is a5 after the pending row was written.
      putParent(["general"]);
    }
    return reply;
  };
  try {
    await assert.rejects(authority.admit({ owner, holderHash, read, post: [], ttlSec: 600 }), /parent moved/);
  } finally { nc.request = request; putParent(read); }

  const holder = await store.readHolder(owner, holderHash);
  assert(holder?.value.state === "retired" && holder.value.retiredBy === "rollback" && holder.value.lifecycleUid);
  const { actor, lifecycleUid, expiresAt } = holder.value;
  const row = readChatSessionRow(dir, owner, actor);
  assert(row?.form === "row" && row.row.state === "retired" && row.row.retireOutcome === "notStarted");
  assert.equal(row.row.expiresAt, expiresAt);
  assert.equal(await observeGate(registry, lifecycleUid), undefined);
  const pending = await one(lifecycleUid);
  assert.deepEqual([pending.status, pending.reason], ["unknown", "chat-retirement-unverified"]);

  await authority.sweepPass();
  for (let attempt = 0; attempt < 100; attempt++) {
    if (!(await store.readQuota(owner))?.value.live.some(entry => entry.holderHash === holderHash)) break;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert(!(await store.readQuota(owner))?.value.live.some(entry => entry.holderHash === holderHash), "sweep must settle the holder before releasing its slot");
  assert.equal(await readLifecycleHeadForOperation(registry, owner, actor), undefined);
  assert.deepEqual((await observeGate(registry, lifecycleUid))?.row, {
    lifecycleUid, state: "retired", generation: 0, op: { kind: "activation", opId: chatSweepOpId(owner, holderHash) },
  });
  const settled = await one(lifecycleUid);
  cell("a rolled-back admission is retired once the sweep permanently fences its unactivated UID", () => {
    assert.deepEqual([settled.status, settled.reason], ["retired", "retirement-recorded"]);
    assert(!Object.hasOwn(settled, "outsideGrant"));
  });
  compactChatSessionRow(dir, { owner, actor, lifecycleUid });
  assert.deepEqual(await one(lifecycleUid), settled);
}

async function checkTruncatedListing(check: CheckPage, nc: CheckRecordedReadsOptions["nc"], workerKey: string) {
  const request = nc.request.bind(nc);
  let intercepted = 0;
  let nativeCount = 0;
  let listedCount = 0;
  nc.request = async (...args) => {
    const reply = await request(...args);
    if (args[0] !== `$JS.API.STREAM.INFO.KV_${aclBucket(space)}` || !args[1]) return reply;
    const body = typeof args[1] === "string" ? args[1] : new TextDecoder().decode(args[1]);
    if (!body || !JSON.parse(body).subjects_filter) return reply;
    const info = JSON.parse(reply.string());
    if (!info.state?.subjects) return reply;
    const subject = `$KV.${aclBucket(space)}.${workerKey}`;
    assert(Object.hasOwn(info.state.subjects, subject));
    delete info.state.subjects[subject];
    // Simulate a reply that looks like the last page to the SDK but omits a stored subject.
    info.total = Object.keys(info.state.subjects).length;
    nativeCount = info.state.messages;
    listedCount = info.total;
    intercepted++;
    const data = new TextEncoder().encode(JSON.stringify(info));
    return new Proxy(reply, { get(target, prop) {
      if (prop === "data") return data;
      if (prop === "string") return () => JSON.stringify(info);
      if (prop === "json") return () => JSON.parse(JSON.stringify(info));
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    } });
  };
  try {
    const page = await check();
    cell("a stable but incomplete ACL subject listing is unknown", () => {
      assert(intercepted > 0);
      assert.equal(listedCount, nativeCount - 1);
      assert.deepEqual(page, { status: "unknown", reason: "page-unreadable", rows: [] });
    });
  } finally { nc.request = request; }
}

async function assertChangingPage(check: CheckPage, nc: CheckRecordedReadsOptions["nc"], workerUid: string, workerKey: string, change: () => Promise<unknown>) {
  const nativeRequest = nc.request.bind(nc);
  let hit = false;
  nc.request = async (...args) => {
    const reply = await nativeRequest(...args);
    const payload = args[1];
    if (!hit && args[0].endsWith(`STREAM.MSG.GET.KV_${aclBucket(space)}`) && payload instanceof Uint8Array &&
        JSON.parse(new TextDecoder().decode(payload)).last_by_subj?.endsWith(`.${workerKey}`)) {
      hit = true;
      await change();
    }
    return reply;
  };
  try {
    const changed = await check({ lifecycleUid: workerUid });
    cell("a revision changed between observations makes the entire page unknown", () => {
      assert(hit);
      assert.equal(changed.status, "unknown");
      assert.equal(changed.reason, "page-changed");
      assert(changed.rows.every(row => row.status === "unknown" && !Object.hasOwn(row, "outsideGrant")));
    });
  } finally { nc.request = nativeRequest; }
}

async function run(): Promise<void> {
  await setupSpaceStreams({ space, servers: fixture.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const writer = await openAuthorityClient({ server: fixture.servers, space, dataAccount, label: "recorded-read-fixture-writer",
    grants: id => ({ publish: [">"], subscribe: [`_INBOX_${id}.>`] }), log: () => {} });
  const { observer, options } = await openObserver();
  const plane = await openAuthAuthorityPlane({ server: fixture.servers, space, dir, identityRoot: dir, dataAccount, log: () => {},
    chatSweepMs: 120_000, probeEvictor: async principal => ({ principal, kicked: 0, remaining: 0, verifiedGone: true, scanComplete: true }) });
  const managerUid = mintLifecycleUid();
  const manager = new CotalEndpoint({ servers: fixture.servers, space, creds: await mintCreds(auth, newIdentity(), "supervisor"),
    lifecycleUid: managerUid, channels: [], consume: false, watchChannels: false, card: { name: "manager", role: "manager", kind: "endpoint" } });
  manager.on("error", () => {});
  try {
    const registry = await openLifecycleRegistry(writer.nc, space);
    const acl = await openAclRegistry(writer.nc, space);
    const parentUid = mintLifecycleUid(), workerUid = mintLifecycleUid();
    const putParent = (allowSubscribe: string[]) => grantActor(dir, { owner, actor: CHAT_PARENT_ACTOR, lifecycleUid: parentUid,
      scope: ["spawn"], allowSubscribe, allowPublish: [] });
    const putWorker = (allowSubscribe: string[]) => grantManagedActor(dir, { owner, actor: "worker", lifecycleUid: workerUid,
      tokenHash: workerToken, custody: { kind: "foreground" }, scope: [], allowSubscribe, allowPublish: [] });
    const workerToken = newActorToken().tokenHash;
    putParent(read);
    putWorker(read);
    for (const [actor, lifecycleUid] of [[CHAT_PARENT_ACTOR, parentUid], ["worker", workerUid]]) {
      await ensureRootCredential(registry, { owner, actor, lifecycleUid, managerInstance: "fixture" });
      await reissueAcl(acl, principalKey(owner, actor).key, lifecycleUid, read);
    }
    const holderProof = randomUUID();
    const chat = await plane.openChatSession({ owner, holderHash: chatHolderHash(holderProof), read, post: [], ttlSec: 600 });
    await manager.start();
    const check: CheckPage = (args = {}) => checkRecordedReads({ ...options, ...args });
    const one = async (lifecycleUid: string): Promise<RecordedReadResult> => {
      const page = await check({ lifecycleUid });
      assert.equal(page.status, "observed", JSON.stringify(page));
      assert.equal(page.rows.length, 1);
      return page.rows[0];
    };

    const page = await check();
    assert.equal(page.status, "observed", JSON.stringify(page));
    cell("issued managed, interactive, and chat lists are covered without disclosing their entries", () => {
      for (const [lifecycleUid, kind] of [[parentUid, "interactive"], [workerUid, "managed-agent"], [chat.lifecycleUid, "chat-session"]]) {
        const row = page.rows.find(value => value.lifecycleUid === lifecycleUid);
        assert(row);
        assert.deepEqual([row.account, row.owner, row.kind, row.status], [accountPublicKey, owner, kind, "covered"]);
        assert(!Object.hasOwn(row, "outsideGrant"));
      }
      assert(!JSON.stringify(page).includes("review"));
    });
    const managerRow = await one(managerUid);
    cell("a live Manager has no lifecycle-bound first read list", () => {
      assert.deepEqual([managerRow.kind, managerRow.status, managerRow.reason], ["manager", "unknown", "manager-first-read-record-unverified"]);
    });
    const first = await check({ limit: 1 });
    const second = await check({ limit: 1, after: first.after! });
    cell("a second page resumes after the exact identity key", () => {
      assert(first.after);
      assert.equal(second.status, "observed");
      assert.deepEqual([first.rows[0].lifecycleUid, second.rows[0].lifecycleUid], page.rows.slice(0, 2).map(row => row.lifecycleUid));
    });

    const workerPrincipal = principalKey(owner, "worker").key;
    const workerKey = aclKey(workerPrincipal, workerUid);
    await checkTruncatedListing(check, observer.nc, workerKey);
    {
      const actor = "audited", lifecycleUid = mintLifecycleUid();
      const grant = (allowSubscribe: string[]) => grantActor(dir, {
        owner, actor, lifecycleUid, parent: principalKey(owner, "missing").key, scope: [], allowSubscribe, allowPublish: [],
      });
      grant(read);
      await ensureRootCredential(registry, { owner, actor, lifecycleUid, managerInstance: "fixture" });
      await reissueAcl(acl, principalKey(owner, actor).key, lifecycleUid, read);
      const audited = await one(lifecycleUid);
      cell("a stock interactive grant may carry an audit link to a missing parent", () => {
        assert.deepEqual([audited.kind, audited.status], ["interactive", "covered"], JSON.stringify(audited));
      });
      grant(["general"]);
      assert.deepEqual((await acl.get(aclKey(principalKey(owner, actor).key, lifecycleUid)))?.json<{ allowSubscribe: string[] }>().allowSubscribe, read);
      const narrowed = await one(lifecycleUid);
      cell("the audit link does not hide a narrowing of the interactive grant", () => {
        assert.equal(narrowed.status, "not-covered");
        assert.deepEqual(narrowed.outsideGrant, ["review.>"]);
      });
    }
    await commitAcl(acl, workerPrincipal, workerUid, ["general", "review.*"]);
    const narrowedDelivery = await one(workerUid);
    cell("a narrower live ACL leaves the original recorded pattern visible as an excess", () => {
      assert.equal(narrowedDelivery.status, "not-covered");
      assert.deepEqual(narrowedDelivery.outsideGrant, ["review.>"]);
    });
    await reissueAcl(acl, workerPrincipal, workerUid, read);

    putWorker(["general", "review.*"]);
    putParent(["general", "review.*"]);
    for (const [uid, kind] of [[workerUid, "managed-agent"], [parentUid, "interactive"], [chat.lifecycleUid, "chat-session"]]) {
      const row = await one(uid);
      cell(`${kind}: a withdrawn family is the only reported entry`, () => {
        assert.equal(row.status, "not-covered", JSON.stringify(row));
        assert.deepEqual(row.outsideGrant, ["review.>"]);
      });
    }

    // Break the local row and restore it so the other cells still exercise the real ledger.
    const workerFile = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, "worker"));
    const original = readFileSync(workerFile);
    writeFileSync(workerFile, "{");
    const damaged = await one(workerUid);
    cell("a damaged grant is unknown without leaking an error or lists", () => {
      assert.equal(damaged.status, "unknown");
      assert.equal(damaged.reason, "authority-unreadable");
      assert(!Object.hasOwn(damaged, "outsideGrant"));
      for (const secret of [dir, ...read]) assert(!JSON.stringify(damaged).includes(secret));
    });
    writeFileSync(workerFile, original);

    await acl.put(workerKey, new TextEncoder().encode(JSON.stringify({ allowSubscribe: ["general"], revision: 1, updatedAt: Date.now() })));
    const legacy = await one(workerUid);
    cell("a legacy ACL without an issued list cannot prove the original ceiling", () => assert.equal(legacy.reason, "issued-read-list-missing"));
    await reissueAcl(acl, workerPrincipal, workerUid, read);

    await assertChangingPage(check, observer.nc, workerUid, workerKey, () => commitAcl(acl, workerPrincipal, workerUid, ["general"]));

    putParent(read);
    const expired = await plane.openChatSession({ owner, holderHash: chatHolderHash(randomUUID()), read, post: [], ttlSec: 2 });
    await new Promise(resolve => setTimeout(resolve, 2100));
    const expiredAnswer = await one(expired.lifecycleUid);
    cell("expiry without retirement is unknown", () => assert.equal(expiredAnswer.reason, "chat-session-expired"));
    {
      const split = await plane.openChatSession({ owner, holderHash: chatHolderHash(randomUUID()), read, post: [], ttlSec: 600 });
      advanceChatSessionRow(dir, { owner, actor: split.actor, lifecycleUid: split.lifecycleUid },
        { state: "retired", retiredAt: Date.now(), retireOutcome: "retired" });
      assert.equal((await observeGate(registry, split.lifecycleUid))?.row.state, "open");
      const localOnly = await one(split.lifecycleUid);
      cell("a local chat retirement with an open broker gate is unknown", () => {
        assert.deepEqual([localOnly.status, localOnly.reason], ["unknown", "chat-retirement-unverified"]);
        assert(!Object.hasOwn(localOnly, "outsideGrant"));
      });
    }
    assert.equal((await plane.retireChatSession({ owner, actor: chat.actor, lifecycleUid: chat.lifecycleUid, holderProof })).outcome, "retired");
    const { authKv, jsm } = registryStores(registry);
    const [chatAcl, head, gate, holder] = await Promise.all([
      acl.get(aclKey(principalKey(owner, chat.actor).key, chat.lifecycleUid)),
      readLifecycleHeadForOperation(registry, owner, chat.actor), observeGate(registry, chat.lifecycleUid),
      openChatAuthorityStore(authKv, jsm, space).readHolder(owner, chatHolderHash(holderProof)),
    ]);
    const retired = await one(chat.lifecycleUid);
    cell("the terminal chat row reports retired after broker retirement and ACL removal", () => {
      assert(chatAcl === null || chatAcl.operation === "PURGE", "the retired chat still has a live broker read ACL");
      assert.deepEqual([head?.mapping.state, gate?.row.state, holder?.value.state], ["retired", "retired", "retired"]);
      assert.equal(retired.status, "retired");
      assert(!Object.hasOwn(retired, "outsideGrant"));
    });
    compactChatSessionRow(dir, { owner, actor: chat.actor, lifecycleUid: chat.lifecycleUid });
    const tombstone = await one(chat.lifecycleUid);
    cell("a compacted chat tombstone still resolves to the same broker retirement", () => assert.deepEqual(tombstone, retired));

    const noParent = await plane.openChatSession({ owner, holderHash: chatHolderHash(randomUUID()), read, post: [], ttlSec: 600 });
    revokeActor(dir, owner, CHAT_PARENT_ACTOR);
    const orphan = await one(noParent.lifecycleUid);
    cell("a missing chat parent is unknown and leaks no list", () => {
      assert.equal(orphan.reason, "chat-parent-unverified");
      assert(!Object.hasOwn(orphan, "outsideGrant"));
    });

    const otherAccount = await check({ accountPublicKey: fixture.accounts[1].accountPublicKey });
    cell("an unverified account reveals no rows", () => assert.deepEqual(otherAccount, { status: "unknown", reason: "account-unverified", rows: [] }));
    putParent(read);
    await checkRolledBackAdmission(registry, writer.nc, one, putParent);
  } finally { await manager.stop(); await plane.close(); await observer.close(); await writer.close(); }
}

try { await run(); emitSentinel({ passed: checks.length, failed: 0 }); }
finally { await fixture.close(); }
