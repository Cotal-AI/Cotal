import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join as pathJoin } from "node:path";
import {
  aclRetired, ARTIFACTS_ENDPOINT, beginPut, chatStream, commitMember, confirmAttach, deleteAcl, fetchArtifact, inboxStream, isConsumerNotFound, listArtifacts,
  listLifecycleMemberChannels, mintLifecycleUid, openAclRegistry, openMembersRegistry, putArtifact, shareArtifact, unshareArtifact,
  type ReadRules,
} from "@cotal-ai/core";
import { changeKey, ownerKey } from "../src/channel-tag-policy-head.js";
import { managedActorLedgerDir } from "../src/ledger.js";
import { serviceLiveRights } from "../src/service-live-rights.js";
import { policyDocumentName } from "../src/policy-change-document.js";
import { until, type EnforcementFixture } from "./_policy-enforcement-fixture.js";
import { handoff, openChat, planEnd, PLUGIN, publishHistory } from "./_policy-read-fixture.js";
import { openEnd, ownerFor } from "./_policy-release-world.js";
import { checkReply, control, copiedThrough, historyPage, inbox, join, mention, prepareSeat, readerCell, rulesFor, startReader, withSeats, type Seat } from "./_trusted-reader-fixture.js";

const meta = { name: "trusted.txt", mediaType: "text/plain" };
const bytes = Buffer.from("file on the trusted read rail");
const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const upload = (seat: Seat) => beginPut(seat.ep, { ...meta, digest, size: bytes.length });
const ids = (reply: Awaited<ReturnType<typeof historyPage>>) => (reply.data as { items: { id: string }[] }).items.map(item => item.id);

async function fileFor(seat: Seat) {
  const file = await putArtifact(seat.ep, bytes, meta);
  const sent = await seat.ep.multicastWithAck("attachment", { channel: "general", parts: [{ kind: "artifact", ...meta, ...file }] });
  await confirmAttach(seat.ep, { digest: file.digest, channel: "general", seq: sent.seq });
  return file.digest;
}

async function fileReplyChecks(a: Seat, b: Seat, file: string, hook: boolean, probe: { calls: number; refuseAt: number }) {
  const { ref } = await shareArtifact(b.ep, { digest: file, to: a.root });
  const channel = "general";
  const cases: { command: string; args: Record<string, unknown>; entryReads: number; check: (data: unknown) => void }[] = [
    { command: "list", args: { channel }, entryReads: 1,
      check: data => assert.equal((data as { rows: { digest: string }[] }).rows.filter(row => row.digest === file).length, 1) },
    ...[{ channel }, { ref }, {}].map(from => ({ command: "fetch-begin", args: { digest: file, ...from }, entryReads: "channel" in from ? 2 : 1,
      check: (data: unknown) => assert.deepEqual(data, { ...meta, size: bytes.length, ...(Object.keys(from).length ? {} : { ref }) }) })),
    ...[{ channel }, { ref }].map(from => ({ command: "fetch-chunk", args: { digest: file, offset: 0, ...from }, entryReads: "channel" in from ? 2 : 1,
      check: (data: unknown) => assert.deepEqual(data, { data: bytes.toString("base64"), complete: true }) })),
  ];
  for (const { command, args, entryReads, check } of cases) {
    const request = async (refuseAt: number) => {
      probe.calls = 0;
      probe.refuseAt = refuseAt;
      try { return (await a.ep.invokeService(ARTIFACTS_ENDPOINT, command, args)).reply; }
      finally { probe.refuseAt = Infinity; }
    };
    const allowed = await request(Infinity);
    assert(allowed.ok, JSON.stringify(allowed));
    check(allowed.data);
    assert.equal(probe.calls, hook ? entryReads * 2 : 0, `${command}: unchanged read counts`);

    const atReply = await request(entryReads + 1);
    if (!hook) {
      assert(atReply.ok, JSON.stringify(atReply));
      check(atReply.data);
      assert.equal(probe.calls, 0);
      continue;
    }
    assert.equal(probe.calls, entryReads + 1, `${command}: refused on the first reply-time read`);
    assert(!atReply.ok && atReply.data === undefined, JSON.stringify(atReply));
    assert.equal(atReply.error.code, "unavailable");
    assert.equal(atReply.error.outcome, "not-executed");
    const atEntry = await request(1);
    assert(!atEntry.ok && atEntry.data === undefined, JSON.stringify(atEntry));
    assert.deepEqual(atReply.error, atEntry.error);
    if (entryReads === 2) {
      const channelAtReply = await request(4), channelAtEntry = await request(2);
      assert(!channelAtReply.ok && channelAtReply.data === undefined, JSON.stringify(channelAtReply));
      assert(!channelAtEntry.ok && channelAtEntry.data === undefined, JSON.stringify(channelAtEntry));
      assert.deepEqual(channelAtReply.error, channelAtEntry.error);
    }
  }
  await unshareArtifact(b.ep, { digest: file, ref });
}

async function common(f: EnforcementFixture, hook: boolean) {
  const live = rulesFor(f), probe = { calls: 0, refuseAt: Infinity };
  const rules: ReadRules | undefined = hook ? { ...live, async decide(reader) {
    if (reader.owner === f.owner.owner && reader.actor === "reader" && ++probe.calls === probe.refuseAt)
      return "undecided";
    return live.decide(reader);
  } } : undefined;
  const daemon = await startReader(f, rules, true);
  try {
    await withSeats(f, async (a, b) => {
      const file = await fileFor(b), { seq } = await publishHistory(f, PLUGIN, "plugin");
      await fileReplyChecks(a, b, file, hook, probe);
      await publishHistory(f, "general", "history");
      const chat = { ...await openChat(f), space: f.registry.space };
      const rights = serviceLiveRights({ space: chat.space, registry: f.registry, dir: f.world.account.stateDir,
        reader: () => { throw new Error("connection attribution is outside this check"); }, assertServing: () => {},
        liveRightsChannelPolicy: async () => ({ permits: () => true, isCurrent: () => true, governs: () => true, mediatedChannels: true }),
        channelAdmission: async () => true,
      }, rules);
      assert.equal((await rights.readLiveChannel(chat, "read", "general")).decision, "allowed");
      const end = await planEnd(f, 1400, [a.root, chat]);
      await end.commit();
      assert.equal((await rights.readLiveChannel(chat, "read", "general")).decision, hook ? "denied" : "allowed");
      for (const [seat, allowed] of [[a, !hook], [b, true]] as const) {
        checkReply(await join(seat), allowed);
        const page = await historyPage(seat);
        checkReply(page, allowed);
        if (allowed) assert(ids(page).includes("history"));
        const pointer = await mention(seat, "plugin", seq);
        checkReply(pointer, allowed);
        if (allowed) assert.equal((pointer.data as { item?: { id: string } }).item?.id, "plugin");
        if (allowed) {
          assert.equal((await listArtifacts(seat.ep, { channel: "general" })).rows.length, 1);
          assert.deepEqual(Buffer.from((await fetchArtifact(seat.ep, file, "general")).bytes), bytes);
          assert(await upload(seat));
        } else {
          for (const call of [() => listArtifacts(seat.ep, { channel: "general" }), () => fetchArtifact(seat.ep, file, "general"), () => upload(seat)])
            await assert.rejects(call, /not authorized|not permitted|read ACL|permission.denied/i);
        }
        assert(seat.ep.nativeConnections().length > 0);
      }
      await inbox(f, a.root, "a-copy");
      await copiedThrough(f, (await inbox(f, b.root, "b-copy")).seq);
      assert.deepEqual(await Promise.all([a.queue.count(), b.queue.count()]), [hook ? 0 : 1, 1]);
      if (hook) await retiredEntry(f, a, b);
    });
  } finally { await daemon.close(); }
}

async function retiredEntry(f: EnforcementFixture, a: Seat, b: Seat) {
  const { space } = f.world.account, principal = `${a.root.owner}.${a.root.actor}`;
  const { nc } = f.world.tagged.inspector, manager = f.world.observer.log.manager;
  const [members, acls] = await Promise.all([openMembersRegistry(nc, space), openAclRegistry(nc, space)]);
  await commitMember(members, { channel: "general", owner: principal, lifecycleUid: a.root.lifecycleUid,
    state: "durable-active", joinCursor: 0, generation: 1, activated: true, writerIdentity: a.ep.card.id, updatedAt: Date.now() });
  assert.deepEqual(await listLifecycleMemberChannels(members, principal, a.root.lifecycleUid), ["general"]);
  await deleteAcl(acls, principal, a.root.lifecycleUid);
  assert(await aclRetired(acls, principal, a.root.lifecycleUid));
  const retired = await inbox(f, a.root, "retired-copy", "durable-channel");
  await copiedThrough(f, (await inbox(f, b.root, "after-retirement")).seq);
  assert.equal(await manager.streams.getMessage(inboxStream(space), { seq: retired.seq }), null);
  assert.deepEqual(await listLifecycleMemberChannels(members, principal, a.root.lifecycleUid), []);
  assert.deepEqual(await Promise.all([a.queue.count(), b.queue.count()]), [0, 2]);
}

const historyRace = readerCell(async f => {
  const rules = rulesFor(f);
  let release!: () => void, entered = false, calls = 0;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const daemon = await startReader(f, { ...rules, async decide(reader) {
    if (reader.owner === f.owner.owner && ++calls === 2) { entered = true; await gate; }
    return rules.decide(reader);
  } });
  try {
    await withSeats(f, async (a, b) => {
      await publishHistory(f, "general", "race");
      const end = await planEnd(f, 1401, [a.root]);
      const reply = historyPage(a);
      await until(() => entered || undefined, "history's second ACL read");
      await end.commit();
      release();
      const denied = await reply;
      checkReply(denied, false);
      assert.equal(denied.code, "permission-denied");
      assert.deepEqual(ids(await historyPage(b)), ["race"]);
      assert.equal(calls, 2);
    });
  } finally { release(); await daemon.close(); }
});

const intent = readerCell(async f => {
  const daemon = await startReader(f, rulesFor(f));
  try {
    await withSeats(f, async (a, b) => {
      const end = await planEnd(f, 1402, [a.root]);
      await publishHistory(f, "general", "intent");
      for (const seat of [a, b]) assert.deepEqual(ids(await historyPage(seat)), ["intent"]);
      await copiedThrough(f, (await inbox(f, a.root, "before")).seq);
      const store = f.world.observer;
      let release!: () => void, entered = false;
      const pause = new Promise<void>(resolve => { release = resolve; });
      const overlaps = rulesFor(f, { ...store, policy: { ...store.policy, async readDocuments(names) {
        const read = await store.policy.readDocuments(names);
        if (!entered) { entered = true; await pause; }
        return read;
      } } });
      const older = overlaps.decide(a.root);
      void older.catch(() => {});
      try {
        await until(() => entered || undefined, "older policy reading has fetched its documents");
        await end.commit();
        assert.equal(await overlaps.decide(a.root), "denied");
      } finally { release(); }
      assert.equal(await older, "denied");
      checkReply(await historyPage(a), false);
      assert.deepEqual(ids(await historyPage(b)), ["intent"]);
      await copiedThrough(f, (await inbox(f, a.root, "after")).seq);
      assert.equal(await a.queue.count(), 1);
    });
  } finally { await daemon.close(); }
});

async function brokenChange(f: EnforcementFixture, root: Seat["root"], n: number) {
  const id = await f.cut(n, [root]);
  const { head } = await f.snapshot(), entry = head.cut?.changes[changeKey(id)];
  assert(entry);
  const name = policyDocumentName(id, entry.document), store = f.world.observer;
  let broken = true;
  const rules = rulesFor(f, { ...store, policy: { ...store.policy, async readDocuments(names) {
    const read = await store.policy.readDocuments(names);
    return broken && read.status === "read" && Object.hasOwn(read.documents, name)
      ? { ...read, documents: { ...read.documents, [name]: Buffer.from("{") } } : read;
  } } });
  return { id, rules, repair: () => { broken = false; } };
}

function captureLog() {
  const saved = console.error, lines: string[] = [];
  console.error = (...args) => { lines.push(args.map(String).join(" ")); saved(...args); };
  return { lines, close: () => { console.error = saved; } };
}

const allUnavailable = readerCell(async f => {
  await withSeats(f, async (a, b) => {
    const late = await f.agent("not_yet_provisioned"), queue = handoff(f, late);
    await queue.provision();
    const failure = await brokenChange(f, a.root, 1403), log = captureLog();
    const daemon = await startReader(f, failure.rules);
    try {
      const { seq } = await publishHistory(f, PLUGIN, "unavailable");
      await publishHistory(f, "general", "kept");
      await inbox(f, a.root, "a");
      for (const probe of [() => historyPage(a), () => historyPage(b), () => join(a), () => join(b), () => mention(a, "unavailable", seq)])
        checkReply(await probe(), false, true);
      await until(() => log.lines.some(line => line.includes(`change ${failure.id} unreadable`)) || undefined, "space-wide wait logged");
      await inbox(f, late, "late");
      const last = await inbox(f, b.root, "b");
      assert.equal(log.lines.filter(line => line.includes("delivery waits for the whole space")).length, 1);
      assert.deepEqual(await Promise.all([queue.count(), a.queue.count(), b.queue.count()]), [0, 0, 0]);
      await prepareSeat(f, late);
      failure.repair();
      await copiedThrough(f, last.seq);
      assert.deepEqual(await Promise.all([queue.count(), a.queue.count(), b.queue.count()]), [1, 1, 1]);
      assert.deepEqual(ids(await historyPage(a)), ["kept"]);
      assert.equal(log.lines.filter(line => line.includes("delivery resumed")).length, 1);
    } finally { await daemon.close(); log.close(); }
  });
});

const damagedMember = readerCell(async f => {
  const log = captureLog(), daemon = await startReader(f, rulesFor(f));
  try {
    await withSeats(f, async (a, b) => {
      const member = (await f.snapshot()).head.members[ownerKey(a.root.owner)]!;
      const set = (value: string) => f.world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(a.root.owner)]: value } }));
      await set("");
      let last = 0;
      for (let i = 0; i < 60; i++) {
        await publishHistory(f, "general", `damaged${i}`);
        last = (await inbox(f, a.root, `damaged${i}`)).seq;
        if (i < 50) last = (await inbox(f, b.root, `peer${i}`)).seq;
      }
      await until(async () => await b.queue.count() === 50 || undefined, "50 unaffected copies");
      await copiedThrough(f, last, 75_000);
      assert.equal(await a.queue.count(), 0);
      assert.equal(log.lines.filter(line => line.includes("first entry for undecided reader")).length, 1);
      await set(member);
      await copiedThrough(f, (await inbox(f, a.root, "repaired")).seq);
      assert.equal(await a.queue.count(), 1);
      assert.equal(ids(await historyPage(a)).filter(id => id.startsWith("damaged")).length, 60);
      const summaries = log.lines.filter(line => line.includes("entries while reader"));
      assert.equal(summaries.length, 1);
      assert.match(summaries[0]!, /gave up 60 entries/);
      assert(!summaries[0]!.includes("general"));
    });
  } finally { await daemon.close(); log.close(); }
});

const leaseLoss = readerCell(async f => {
  await withSeats(f, async (a, b) => {
    const failure = await brokenChange(f, a.root, 1404), log = captureLog();
    let daemon = await startReader(f, failure.rules);
    try {
      await inbox(f, a.root, "held");
      const last = await inbox(f, b.root, "next");
      await until(() => log.lines.some(line => line.includes("delivery waits for the whole space")) || undefined, "waiting reader");
      await daemon.close();
      assert.deepEqual(await Promise.all([a.queue.count(), b.queue.count()]), [0, 0]);
      failure.repair();
      daemon = await startReader(f, failure.rules);
      await copiedThrough(f, last.seq, 75_000);
      assert.deepEqual(await Promise.all([a.queue.count(), b.queue.count()]), [1, 1]);
    } finally { await daemon.close(); log.close(); }
  });
});

const platformSeats = readerCell(async f => {
  const rules = rulesFor(f), daemon = await startReader(f, rules);
  try {
    const actor = "web_app", person = await f.agent(actor);
    const exempt = ["local", `p_${"a".repeat(26)}`].map(owner => ({ owner, actor, lifecycleUid: mintLifecycleUid() }));
    const roots = [person, ...exempt];
    await Promise.all(roots.map(root => prepareSeat(f, root)));
    await (await planEnd(f, 1405, [person])).commit();
    let last = 0;
    for (const root of roots) last = (await inbox(f, root, root.owner)).seq;
    await copiedThrough(f, last);
    assert.deepEqual(await Promise.all(roots.map(root => handoff(f, { ...root, credentialId: "", scope: [] }).count())), [0, 1, 1]);
  } finally { await daemon.close(); }
});

const forgetUndecided = readerCell(async f => {
  const third = ownerFor("another-member");
  await f.world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(third)]: "third-interval" } }));
  const daemon = await startReader(f, rulesFor(f));
  try {
    await withSeats(f, async (a, b) => {
      await (await openEnd(f.world, third, 1407, [], [{ kind: "agent", id: `ag_${"a".repeat(26)}` }])).commit(true);
      const before = (await f.snapshot()).position;
      await publishHistory(f, "general", "retry");
      assert.deepEqual(ids(await historyPage(b)), ["retry"]);
      const path = pathJoin(managedActorLedgerDir(f.world.account.stateDir), `${a.root.owner}.${a.root.actor}.json`);
      const good = readFileSync(path);
      try {
        writeFileSync(path, "{");
        checkReply(await historyPage(a), false, true);
      } finally { writeFileSync(path, good); }
      assert.deepEqual(ids(await historyPage(a)), ["retry"]);
      assert.deepEqual((await f.snapshot()).position, before);
    });
  } finally { await daemon.close(); }
});

const relinquish = readerCell(async f => {
  let failure: Awaited<ReturnType<typeof brokenChange>> | undefined;
  const live = rulesFor(f), chat = await openChat(f);
  let chatRuleReads = 0;
  const daemon = await startReader(f, { ...live, decide(reader) {
    if (reader.lifecycleUid === chat.lifecycleUid) chatRuleReads++;
    return (failure?.rules ?? live).decide(reader);
  } }, true);
  try {
    await withSeats(f, async (a, b) => {
      const file = await fileFor(a), share = await shareArtifact(a.ep, { digest: file, to: b.root });
      const membership = await join(a);
      checkReply(membership, true);
      checkReply(await join(b), true);
      const { space } = f.world.account, { nc } = f.world.tagged.inspector;
      const [members, acls] = await Promise.all([openMembersRegistry(nc, space), openAclRegistry(nc, space)]);
      const chatId = `${chat.owner}.${chat.actor}`, peerId = `${b.root.owner}.${b.root.actor}`;
      const chatRows = () => listLifecycleMemberChannels(members, chatId, chat.lifecycleUid);
      const peerRows = () => listLifecycleMemberChannels(members, peerId, b.root.lifecycleUid);
      // Include a row outside the named grant so only a complete broker inventory can find it.
      const { state: { last_seq: joinCursor } } = await f.world.observer.log.manager.streams.info(chatStream(space));
      for (const channel of ["general", "retirement.extra"])
        await commitMember(members, { channel, owner: chatId, lifecycleUid: chat.lifecycleUid,
          state: "durable-active", joinCursor, generation: 1, activated: true, writerIdentity: a.ep.card.id, updatedAt: Date.now() });
      assert.deepEqual((await chatRows()).sort(), ["general", "retirement.extra"]);
      assert.deepEqual(await peerRows(), ["general"]);
      const chatQueue = handoff(f, chat);
      assert.equal((await chatQueue.info()).name, chatQueue.name);
      failure = await brokenChange(f, a.root, 1406);
      checkReply(await historyPage(a), false, true);
      await unshareArtifact(a.ep, { digest: file, ref: share.ref });
      const result = await control(a, "durableLeave", { channel: "general", lifecycleUid: a.root.lifecycleUid, generation: (membership.data as { generation: number }).generation });
      checkReply(result, true);
      const beforeRetire = chatRuleReads;
      const retired = await f.world.plane.retireChatSession({ ...chat, holderProof: "read-removal" });
      assert.equal(retired.outcome, "retired", JSON.stringify(retired));
      assert.equal(chatRuleReads, beforeRetire, "retirement inventory does not consult the read rules");
      assert.deepEqual(await chatRows(), []);
      assert(await aclRetired(acls, chatId, chat.lifecycleUid));
      await assert.rejects(() => chatQueue.info(), isConsumerNotFound);
      assert.deepEqual(await peerRows(), ["general"]);
      assert.equal((await b.queue.info()).name, b.queue.name);
      checkReply(await historyPage(b), false, true);
      failure.repair();
      await assert.rejects(() => fetchArtifact(b.ep, file, { ref: share.ref }));
      assert.deepEqual((await control(a, "listMemberships", { lifecycleUid: a.root.lifecycleUid })).data, { memberships: [] });
    });
  } finally { await daemon.close(); }
});

export const trustedReaderCells = [
  ["no hook preserves the delivery answers", readerCell(f => common(f, false))],
  ["ended member loses delivery while the old connection is open", readerCell(f => common(f, true))],
  ["a commit between the history lookup and reply fences the answer", historyRace],
  ["an open intent leaves reads alone until commit", intent],
  ["unreadable rules wait in place and recover all entries", allUnavailable],
  ["one damaged membership does not block the rest of the space", damagedMember],
  ["a waiting reader leaves its entry for the next holder", leaseLoss],
  ["platform and operator owners remain exempt", platformSeats],
  ["the next request can decide an unavailable reader", forgetUndecided],
  ["leave, unshare and retirement survive unavailable rules", relinquish],
] as const;
