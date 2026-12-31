import nodeAssert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { epRequestSubject, mintLifecycleUid, refusesFilePermission, SPAWN_VIEW_READS } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { decideCurrentCapabilityGrant } from "../src/current-capability-grant.js";
import { grantActor, grantManagedActor, ledgerAuthorizeAgentExchange, ledgerRowFilename, loadActorLedger, managedActorLedgerDir, newActorToken, revokeActor, revokeManagedActor, withManagedGrantTransaction } from "../src/ledger.js";
import { captureGrantOccurrence, recordGrantOccurrence } from "../src/managed-parent-admission.js";
import { advanceChatSessionRow, createPendingChatSessionRow } from "../src/chat-session-row.js";
import { assertLiveChannelAdmissionPolicy, assertMediatedProfilesServed, chooseServiceCheckedEnrollment, liveChannelProfileIsMediated,
  recordServiceCheckedEnrollment, requireServiceCheckedEnrollment, type LiveChannelAdmissionPolicy } from "../src/live-channel-admission.js";
import type { LiveRightsAuthority, LiveRightsPerson } from "../src/live-rights-policy.js";
import type { LiveRight } from "../src/live-rights-records.js";
import { askLiveRights, editLiveRights, readLiveCapability, readLiveChannel, readLiveRights, readLiveRightsAsk, readLiveRightsRestrictions, reviewLiveRights, type LiveRightsEdit } from "../src/live-rights.js";

const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const space = "live_rights_fixture";
const owner = `u_${"a".repeat(26)}`;
const other = `u_${"b".repeat(26)}`;
const actor = "recipient";
const read = { kind: "channel", action: "read", channel: "review" } as const satisfies LiveRight;
const post = { ...read, action: "post" } as const satisfies LiveRight;
const beyond = { ...read, channel: "beyond" } as const satisfies LiveRight;
const foreign = { ...read, channel: "foreign" } as const satisfies LiveRight;
const expiry = () => Date.now() + 60_000;
const hasCode = (code: string) => (error: unknown) => (error as { code?: string })?.code === code;
let lastOperation = 0;
const op = (expectedRevision: number) => ({ operationId: (++lastOperation).toString(16).padStart(32, "0"), expectedRevision });

function fixture(dir: string) {
  const person = (key: string, alias: string, allow: string[], post: string[], scope: string[] = []): LiveRightsPerson => {
    const lifecycleUid = mintLifecycleUid();
    grantActor(dir, { owner: key, actor: alias, lifecycleUid, scope, allowSubscribe: allow, allowPublish: post });
    return { kind: "person", owner: key, actor: alias, lifecycleUid };
  };
  const starter = person(owner, "cli", ["base", "review", "foreign"], ["review"], ["spawn", "artifacts"]);
  const approver = person(owner, "web", ["base", "review", "beyond", "foreign"], ["review"], ["artifacts", "spawn"]);
  const limited = person(owner, "limited", [], []);
  const outsider = person(other, "web", ["review"], ["review"]);
  const spaceAdmin = person(other, "cli", ["review", "beyond"], ["review"], ["admin"]);
  const enroll = (lifecycleUid = mintLifecycleUid()) => {
    const parent = captureGrantOccurrence(dir, { owner, actor: starter.actor, uid: starter.lifecycleUid })!;
    const ceiling = { scope: [], allowSubscribe: ["base"], allowPublish: [] };
    const child = { owner, actor, lifecycleUid };
    withManagedGrantTransaction(dir, tx => tx.grantManaged({ ...child, ...ceiling, parent: `${owner}.cli`,
      tokenHash: "a".repeat(64), custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }, false,
    { v: 1, space, child, grantOccurrence: "a".repeat(32), parent: { ...parent, generation: "a".repeat(32) },
      occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling }));
    return { space, ...child };
  };
  const target = enroll();
  const ended = new Set<string>();
  let forbidden = false;
  const authority: LiveRightsAuthority = { dir, space, observe: async run => ended.has(run.lifecycleUid) ? "ended" : {
    pluginChannelsEnabled: false,
    mediatedChannels: true,
    isCurrent: target => !ended.has(target.lifecycleUid),
    governs: (person, target) => person.owner === target.owner || person.lifecycleUid === spaceAdmin.lifecycleUid,
    permits: (_target, chain, right, subject) => !forbidden || subject === "person" || right.kind !== "channel" || right.channel !== "review" ||
      !chain.some(entry => entry.kind === "person" && entry.id === starter.owner),
  } };
  return { authority, target, starter, approver, limited, outsider, spaceAdmin, enroll, ended, forbid: () => { forbidden = true; },
    basePath: join(managedActorLedgerDir(dir), ledgerRowFilename(owner, actor)) };
}

async function exerciseDecisions(dir: string) {
  const { authority, target, approver, limited, outsider, spaceAdmin, basePath } = fixture(dir);
  const base = readFileSync(basePath, "utf8");
  assert.equal((await readLiveChannel(authority, target, "read", "base")).decision, "allowed");
  const ask = await askLiveRights(authority, target, [post, read]);
  assert.deepEqual(await askLiveRights(authority, target, [read, post]), ask, "identical pending asks deduplicate");
  assert.deepEqual((await readLiveRights(authority, target)).grants, [], "pending asks confer no rights");
  assert.deepEqual((await readLiveRights(authority, target)).ownAsks, [ask]);
  assert.throws(() => askLiveRights(authority, target, [{ ...read, channel: "events.fixture" }]), hasCode("bad-request"));
  assert.equal((await reviewLiveRights(authority, target, approver)).pending[0]?.id, ask.id);
  assert.deepEqual((await reviewLiveRights(authority, target, limited)).pending, [{ ...ask, requested: [post, read], approvable: [] }], "the owner sees both requested channel rights and can approve neither");
  const decide: LiveRightsEdit = { ...op(ask.revision), kind: "decide", askId: ask.id, decision: "approve", rights: [read], expiresAt: expiry() };
  for (const blocked of [limited, outsider, { ...target, kind: "person" as const }])
    await assert.rejects(editLiveRights(authority, target, blocked, decide), hasCode("permission-denied"));
  await assert.rejects(editLiveRights(authority, target, approver, { ...decide, rights: [foreign] }), hasCode("permission-denied"));
  await assert.rejects(editLiveRights(authority, target, approver, { ...op(ask.revision), kind: "add", rights: [beyond], expiresAt: expiry() }), hasCode("permission-denied"));
  await assert.rejects(editLiveRights(authority, target, spaceAdmin, { ...op(ask.revision), kind: "add", rights: [beyond], expiresAt: expiry() }), hasCode("permission-denied"));
  const competing = { ...decide, ...op(ask.revision), rights: [post] };
  const concurrent = await Promise.allSettled([editLiveRights(authority, target, approver, decide), editLiveRights(authority, target, approver, competing)]);
  const [winner, loser] = concurrent;
  assert.equal(winner.status, "fulfilled");
  assert.equal(loser.status, "rejected");
  if (winner.status !== "fulfilled" || loser.status !== "rejected") throw new Error("Expected one committed decision");
  assert(hasCode("conflict")(loser.reason));
  assert.deepEqual(await editLiveRights(authority, target, approver, decide), winner.value, "same operation replays without another write");
  await assert.rejects(editLiveRights(authority, target, approver, { ...competing, expectedRevision: winner.value.revision }), hasCode("conflict"));
  assert.equal((await readLiveChannel(authority, target, "read", "review")).decision, "allowed");
  assert.equal((await readLiveChannel(authority, target, "post", "review")).decision, "denied");
  const ownStatus = await readLiveRightsAsk(authority, target, ask.id);
  assert.equal(ownStatus.state, "approved");
  assert(!JSON.stringify(ownStatus).includes(approver.owner));
  assert(!JSON.stringify(await readLiveRights(authority, target)).includes(approver.owner));
  const removed = await editLiveRights(authority, target, approver, { ...op(winner.value.revision), kind: "remove", grantId: winner.value.grantId! });
  assert.equal(removed.revision, winner.value.revision + 1);
  assert.equal((await readLiveChannel(authority, target, "read", "review")).decision, "denied");
  assert.equal((await readLiveChannel(authority, target, "read", "base")).decision, "allowed");
  assert.deepEqual(await readLiveChannel(authority, target, "read", "review"), { decision: "denied", revision: removed.revision, cutRevision: removed.revision });
  const restored = await editLiveRights(authority, target, approver, { ...op(removed.revision), kind: "add", rights: [read], expiresAt: expiry() });
  assert.deepEqual(await readLiveChannel(authority, target, "read", "review"), { decision: "allowed", revision: restored.revision, cutRevision: removed.revision });
  assert.equal(readFileSync(basePath, "utf8"), base, "the base grant is unchanged");
}

async function exerciseExpiryAndFences(dir: string) {
  const { authority, target, approver, enroll, ended, forbid } = fixture(dir);
  const add = await editLiveRights(authority, target, approver, { ...op(0), kind: "add", rights: [read, post], expiresAt: expiry() });
  const narrowed = await editLiveRights(authority, target, approver, { ...op(add.revision), kind: "narrow", grantId: add.grantId!, rights: [post] });
  assert.equal((await readLiveChannel(authority, target, "read", "review")).decision, "denied");
  assert.equal((await readLiveChannel(authority, target, "post", "review")).decision, "allowed");
  await assert.rejects(editLiveRights(authority, target, approver, { ...op(narrowed.revision), kind: "narrow", grantId: add.grantId!, rights: [read] }), hasCode("permission-denied"));
  await editLiveRights(authority, target, approver, { ...op(narrowed.revision), kind: "add", rights: [read], expiresAt: Date.now() + 250 });
  assert.equal((await readLiveChannel(authority, target, "read", "review")).decision, "allowed");
  await delay(275);
  assert.equal((await readLiveChannel(authority, target, "read", "review")).decision, "denied");
  const revision = (await readLiveRights(authority, target)).revision;
  const base = { ...read, channel: "base" };
  const restricted = await editLiveRights(authority, target, approver, { ...op(revision), kind: "restrict", rights: [base] });
  assert.equal((await readLiveChannel(authority, target, "read", base.channel)).decision, "denied");
  assert.equal((await readLiveChannel(authority, target, "post", "review")).decision, "allowed");
  await editLiveRights(authority, target, approver, { ...op(restricted.revision), kind: "remove", grantId: restricted.grantId! });
  assert.equal((await readLiveChannel(authority, target, "read", base.channel)).decision, "allowed");
  forbid();
  assert.equal((await readLiveChannel(authority, target, "post", "review")).decision, "denied", "starter forbid reaches the active grant");
  const ask = await askLiveRights(authority, target, [post]);
  ended.add(target.lifecycleUid);
  await assert.rejects(editLiveRights(authority, target, approver, { ...op(ask.revision), kind: "decide", askId: ask.id, decision: "deny" }), hasCode("permission-denied"));
  assert.equal((await readLiveChannel(authority, target, "post", "review")).decision, "denied");
  revokeManagedActor(dir, owner, actor);
  const successor = enroll();
  assert.equal((await readLiveChannel(authority, successor, "post", "review")).decision, "denied");
  await assert.rejects(readLiveRightsAsk(authority, successor, ask.id), hasCode("permission-denied"));
  await askLiveRights(authority, successor, [read]);
  writeFileSync(join(dir, "live-rights", `${successor.lifecycleUid}.${ledgerRowFilename(owner, actor)}`), "incomplete");
  assert.deepEqual(await readLiveChannel(authority, successor, "read", "base"), { decision: "unavailable" });
}

async function exercisePending(dir: string) {
  const { authority, target, approver } = fixture(dir);
  const ask = await askLiveRights(authority, target, [read]);
  const denied = await editLiveRights(authority, target, approver, { ...op(ask.revision), kind: "decide", askId: ask.id, decision: "deny" });
  assert.equal(denied.revision, ask.revision + 1);
  assert.equal((await readLiveRightsAsk(authority, target, ask.id)).state, "denied");
  const pending = await askLiveRights(authority, target, [read]);
  for (let n = 0; n < 7; ++n) await askLiveRights(authority, target, [{ ...read, channel: `cell${n}` }]);
  await assert.rejects(askLiveRights(authority, target, [post]), hasCode("resource-exhausted"));
  const realNow = Date.now;
  Date.now = () => pending.expiresAt;
  try {
    assert.equal((await readLiveRightsAsk(authority, target, pending.id)).state, "expired");
    assert.equal((await readLiveRights(authority, target)).grants.length, 0);
    assert.equal((await askLiveRights(authority, target, [post])).state, "pending", "expired asks free pending capacity");
  } finally { Date.now = realNow; }
}

async function exerciseCapabilities(dir: string) {
  const { authority, target, approver } = fixture(dir);
  const onlyLegacy: LiveRightsAuthority = { ...authority, async observe(run) {
    const policy = await authority.observe(run);
    return policy === "ended" ? policy : { ...policy, mediatedChannels: false };
  } };
  const artifacts: LiveRight = { kind: "capability", capability: "artifacts" };
  await assert.rejects(askLiveRights(onlyLegacy, target, [read]), hasCode("failed-precondition"));
  await assert.rejects(editLiveRights(onlyLegacy, target, approver, { ...op(0), kind: "add", rights: [read], expiresAt: expiry() }), hasCode("failed-precondition"));
  const ask = await askLiveRights(onlyLegacy, target, [artifacts]);
  const approved = await editLiveRights(onlyLegacy, target, approver, { ...op(ask.revision), kind: "decide", askId: ask.id, decision: "approve", rights: [artifacts], expiresAt: expiry() });
  assert.equal((await readLiveCapability(onlyLegacy, target, "artifacts")).decision, "allowed");
  assert.deepEqual((await readLiveRights(onlyLegacy, target)).scope, ["artifacts"]);
  await editLiveRights(onlyLegacy, target, approver, { ...op(approved.revision), kind: "remove", grantId: approved.grantId! });
  assert.equal((await readLiveCapability(onlyLegacy, target, "artifacts")).decision, "denied");
  await assert.rejects(editLiveRights(onlyLegacy, target, approver, { ...op(approved.revision + 1), kind: "restrict", rights: [{ ...read, channel: "base" }] }), hasCode("failed-precondition"));
  assert.equal((await readLiveRights(onlyLegacy, target)).mediatedChannels, false);
  assert((await readLiveRights(onlyLegacy, target)).allowSubscribe.includes("base"), "legacy current view still reports its admitted base right");
  assert.deepEqual((await readLiveRightsRestrictions(onlyLegacy, target)).restrictions, []);
  assert.equal((await readLiveChannel(onlyLegacy, target, "read", "base")).decision, "unavailable");
  const unpinned = { ...target, actor: "unpinned", lifecycleUid: mintLifecycleUid() };
  grantManagedActor(dir, { ...unpinned, parent: `${owner}.cli`, custody: { kind: "foreground" },
    tokenHash: "a".repeat(64), scope: [], allowSubscribe: [], allowPublish: [] });
  await assert.rejects(editLiveRights(onlyLegacy, unpinned, approver, { ...op(0), kind: "add", rights: [artifacts], expiresAt: expiry() }), /no immutable parent edge/);
  const direct = { ...target, actor: "direct", lifecycleUid: mintLifecycleUid() };
  grantManagedActor(dir, { ...direct, custody: { kind: "foreground" }, tokenHash: "b".repeat(64),
    scope: [], allowSubscribe: [], allowPublish: [] });
  assert.throws(() => editLiveRights(onlyLegacy, direct, approver,
    { ...op(0), kind: "add", rights: [artifacts] } as LiveRightsEdit), hasCode("bad-request"));
  await assert.rejects(editLiveRights(onlyLegacy, direct, approver,
    { ...op(0), kind: "add", rights: [artifacts], expiresAt: Date.now() + 9 * 60 * 60_000 }), hasCode("bad-request"));
  await editLiveRights(onlyLegacy, direct, approver, { ...op(0), kind: "add", rights: [artifacts], expiresAt: expiry() });
  assert.equal((await readLiveCapability(onlyLegacy, direct, "artifacts")).decision, "allowed");
}

async function exerciseStarterIncrement(dir: string) {
  const { authority, target: parent, approver, basePath } = fixture(dir);
  const linked = { ...JSON.parse(readFileSync(basePath, "utf8")), ver: 2, agentUid: `ag_${"a".repeat(26)}`, linkOperationId: "b".repeat(32) };
  const occurrence = captureGrantOccurrence(dir, { ...parent, uid: parent.lifecycleUid })!;
  writeFileSync(basePath, JSON.stringify(linked));
  recordGrantOccurrence(dir, occurrence, basePath);
  const child = { owner, actor: "child", lifecycleUid: mintLifecycleUid() };
  const ceiling = { scope: [], allowSubscribe: [], allowPublish: [] };
  withManagedGrantTransaction(dir, tx => tx.grantManaged({ ...child, ...ceiling, parent: `${owner}.${parent.actor}`,
    tokenHash: "b".repeat(64), custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }, false,
  { v: 1, space, child, grantOccurrence: "c".repeat(32), parent: { ...occurrence, generation: "d".repeat(32) },
    occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling }));
  const parentGrant = await editLiveRights(authority, parent, approver, { ...op(0), kind: "add", rights: [read], expiresAt: expiry() });
  assert.equal((await readLiveChannel(authority, { ...child, space }, "read", "review")).decision, "denied", "no inherited increment");
  await editLiveRights(authority, { ...child, space }, approver, { ...op(0), kind: "add", rights: [read], expiresAt: expiry() });
  assert.equal((await readLiveChannel(authority, { ...child, space }, "read", "review")).decision, "allowed");
  await editLiveRights(authority, parent, approver, { ...op(parentGrant.revision), kind: "remove", grantId: parentGrant.grantId! });
  assert.equal((await readLiveChannel(authority, { ...child, space }, "read", "review")).decision, "denied", "starter increment removal reaches existing child immediately");
}

async function exerciseStarterRestriction(dir: string) {
  const { authority, approver, starter } = fixture(dir);
  const parent = { space, owner, actor: "starter", lifecycleUid: mintLifecycleUid() };
  const custody = { kind: "foreground" as const };
  grantManagedActor(dir, { ...parent, parent: `${owner}.${starter.actor}`, tokenHash: "a".repeat(64), custody,
    scope: ["artifacts"], allowSubscribe: ["base", "review"], allowPublish: ["review"] });
  const parentPath = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, parent.actor));
  const occurrence = captureGrantOccurrence(dir, { ...parent, uid: parent.lifecycleUid })!;
  writeFileSync(parentPath, JSON.stringify({ ...JSON.parse(readFileSync(parentPath, "utf8")), ver: 2,
    agentUid: `ag_${"f".repeat(26)}`, linkOperationId: "c".repeat(32) }));
  recordGrantOccurrence(dir, occurrence, parentPath);
  const child = { space, owner, actor: "helper", lifecycleUid: mintLifecycleUid() };
  const { actorToken, tokenHash } = newActorToken();
  const childGrant = { ...child, parent: `${owner}.${parent.actor}`, tokenHash, custody,
    scope: ["artifacts"], allowSubscribe: ["base", "review"], allowPublish: [] };
  withManagedGrantTransaction(dir, tx => {
    tx.grantManaged(childGrant, false, undefined, "service-checked");
    recordServiceCheckedEnrollment(dir, child);
  });
  assert.equal((await readLiveChannel(authority, child, "read", "review")).decision, "allowed");
  assert.deepEqual(ledgerAuthorizeAgentExchange(dir, owner, child.actor, actorToken).allowSubscribe, ["base", "review"]);
  const artifacts = { kind: "capability", capability: "artifacts" } as const;
  const channelCut = await editLiveRights(authority, parent, approver, { ...op(0), kind: "restrict", rights: [read] });
  await editLiveRights(authority, parent, approver, { ...op(channelCut.revision), kind: "restrict", rights: [artifacts] });
  assert.equal((await readLiveChannel(authority, child, "read", "review")).decision, "denied");
  assert.equal((await readLiveChannel(authority, child, "read", "base")).decision, "allowed");
  assert.equal((await readLiveCapability(authority, child, "artifacts")).decision, "denied");
  const attested = { owner, actor: "checked_attested_helper", lifecycleUid: mintLifecycleUid() };
  const ceiling = { scope: [], allowSubscribe: ["base"], allowPublish: [] };
  const enrollHelper = (helper: typeof attested, spawner: typeof parent) => {
    const edge = captureGrantOccurrence(dir, { owner, actor: spawner.actor, uid: spawner.lifecycleUid })!;
    withManagedGrantTransaction(dir, tx => {
      tx.grantManaged({ ...helper, ...ceiling, parent: `${owner}.${spawner.actor}`, tokenHash: "0".repeat(64),
        custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }, false,
        { v: 1, space, child: helper, grantOccurrence: "a".repeat(32), parent: { ...edge, generation: "a".repeat(32) },
          occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling }, "service-checked");
      recordServiceCheckedEnrollment(dir, { space, ...helper });
    });
    return { space, ...helper };
  };
  const unattestedTarget = enrollHelper(attested, parent);
  const unattestedBefore = await readLiveRights(authority, unattestedTarget);
  await assert.rejects(editLiveRights(authority, unattestedTarget, approver, { ...op(0), kind: "add", rights: [post], expiresAt: expiry() }),
    { code: "permission-denied", outcome: "not-executed" });
  const unattestedAfter = await readLiveRights(authority, unattestedTarget);
  assert.deepEqual({ revision: unattestedAfter.revision, grants: unattestedAfter.grants },
    { revision: unattestedBefore.revision, grants: [] });

  const postStarter = { ...parent, actor: "post_starter", lifecycleUid: mintLifecycleUid() };
  const starterChild = { owner: postStarter.owner, actor: postStarter.actor, lifecycleUid: postStarter.lifecycleUid };
  const starterCeiling = { scope: [], allowSubscribe: ["base"], allowPublish: ["review"] };
  const starterEdge = captureGrantOccurrence(dir, { owner, actor: starter.actor, uid: starter.lifecycleUid })!;
  withManagedGrantTransaction(dir, tx => {
    tx.grantManaged({ ...postStarter, ...starterCeiling, parent: `${owner}.${starter.actor}`, tokenHash: "1".repeat(64),
      custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }, false,
      { v: 1, space, child: starterChild, grantOccurrence: "b".repeat(32), parent: { ...starterEdge, generation: "b".repeat(32) },
        occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling: starterCeiling });
  });
  const postStarterPath = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, postStarter.actor));
  const postStarterOccurrence = captureGrantOccurrence(dir, { ...postStarter, uid: postStarter.lifecycleUid })!;
  // The helper's start chain names its managed starter by permanent agent ID; an interactive starter needs no link.
  writeFileSync(postStarterPath, JSON.stringify({ ...JSON.parse(readFileSync(postStarterPath, "utf8")), ver: 2,
    agentUid: `ag_${"e".repeat(26)}`, linkOperationId: "d".repeat(32) }));
  recordGrantOccurrence(dir, postStarterOccurrence, postStarterPath);
  const attestedTarget = enrollHelper({ ...attested, actor: "checked_post_helper", lifecycleUid: mintLifecycleUid() }, postStarter);
  const grant = await editLiveRights(authority, attestedTarget, approver, { ...op(0), kind: "add", rights: [post], expiresAt: expiry() });
  assert.ok(grant.grantId);
  assert.equal((await readLiveChannel(authority, attestedTarget, "post", "review")).decision, "allowed");
  const parentView = await readLiveRights(authority, postStarter);
  await editLiveRights(authority, postStarter, approver, { ...op(parentView.revision), kind: "restrict", rights: [post] });
  assert.equal((await readLiveChannel(authority, attestedTarget, "post", "review")).decision, "denied");
  const relaunched = ledgerAuthorizeAgentExchange(dir, owner, child.actor, actorToken);
  assert.equal(relaunched.lifecycleUid, child.lifecycleUid);
  assert.deepEqual(relaunched.allowSubscribe, ["base"], "retained validation and new bearer exchange inherit the starter's channel restriction");
  assert.deepEqual((await readLiveRights(authority, child)).allowSubscribe, ["base"], "the starter cut is absent from the hosted caller's live view");
  const next = { ...childGrant, actor: "next_helper", lifecycleUid: mintLifecycleUid() };
  assert.throws(() => grantManagedActor(dir, next), /withheld from its starter/);
  for (const token of ["artifacts", "artifacts-read"]) {
    assert.throws(() => grantManagedActor(dir, { ...next, scope: [token], allowSubscribe: ["base"] }),
      (error: unknown) => error instanceof Error && refusesFilePermission(error.message));
  }
  assert.doesNotThrow(() => grantManagedActor(dir, { ...next, scope: [], allowSubscribe: ["base"] }));
}

async function exerciseStarterPostRestriction(dir: string) {
  const { authority, approver, starter: root } = fixture(dir);
  const rootPin = captureGrantOccurrence(dir, { owner, actor: root.actor, uid: root.lifecycleUid })!;
  const enroll = (actor: string, withEdge: boolean) => {
    const starter = { owner, actor: `${actor}_starter`, lifecycleUid: mintLifecycleUid() };
    const ceiling = { scope: [], allowSubscribe: ["base"], allowPublish: ["review"] };
    const custody = { kind: "remote-manager" as const, instanceId: mintLifecycleUid() };
    const occurrence = { kind: "issued-spawn" as const, subject: "fixture" };
    withManagedGrantTransaction(dir, tx => tx.grantManaged({ ...starter, ...ceiling, parent: `${owner}.${root.actor}`, tokenHash: "a".repeat(64), custody }, false,
      withEdge ? { v: 1, space, child: starter, grantOccurrence: "b".repeat(32), parent: { ...rootPin, generation: "a".repeat(32) }, occurrence, ceiling } : undefined));
    const starterPin = captureGrantOccurrence(dir, { ...starter, uid: starter.lifecycleUid })!;
    // The fixture supplies the link identity. The ledger writer above constructs the delegation edge.
    const path = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, starter.actor));
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ver: 2,
      agentUid: `ag_${(withEdge ? "f" : "g").repeat(26)}`, linkOperationId: "c".repeat(32) }));
    recordGrantOccurrence(dir, starterPin, path);
    const child = { owner, actor, lifecycleUid: mintLifecycleUid() };
    const childCeiling = { ...ceiling, allowPublish: [] };
    withManagedGrantTransaction(dir, tx => {
      tx.grantManaged({ ...child, ...childCeiling, parent: `${owner}.${starter.actor}`, tokenHash: "0".repeat(64), custody }, false,
        { v: 1, space, child, grantOccurrence: "a".repeat(32), parent: { ...starterPin, generation: "a".repeat(32) }, occurrence, ceiling: childCeiling }, "service-checked");
      recordServiceCheckedEnrollment(dir, { space, ...child });
    });
    return { target: { space, ...child }, starter: { space, ...starter } };
  };
  const give = (target: ReturnType<typeof enroll>["target"]) => editLiveRights(authority, target, approver,
    { ...op(0), kind: "add", rights: [post], expiresAt: expiry() });
  const unpinned = enroll("checked_unpinned_helper", false);
  await assert.rejects(give(unpinned.target), /The live right exceeds the target's current delegation or policy ceiling/);
  const { target, starter } = enroll("checked_attested_helper", true);
  assert.ok((await give(target)).grantId);
  assert.equal((await readLiveChannel(authority, target, "post", "review")).decision, "allowed");
  await editLiveRights(authority, starter, approver, { ...op(0), kind: "restrict", rights: [post] });
  assert.equal((await readLiveChannel(authority, target, "post", "review")).decision, "denied");
}

async function exerciseChat(dir: string) {
  const { authority, starter, approver, target: otherTarget } = fixture(dir);
  const identity = { owner, actor: `chat_${"a".repeat(26)}`, lifecycleUid: mintLifecycleUid() };
  const target = { space, ...identity };
  const now = Date.now();
  createPendingChatSessionRow(dir, { ...identity, scope: [], allowSubscribe: ["base"], allowPublish: [], holderHash: "a".repeat(64),
    admittedAt: now, expiresAt: now + 30_000, state: "pending", parentPin: { actor: "cli", lifecycleUid: starter.lifecycleUid, headRevision: 1, rowDigest: "a".repeat(64) } });
  advanceChatSessionRow(dir, target, { state: "active" });
  const ask = await askLiveRights(authority, target, [read]);
  await assert.rejects(readLiveRightsAsk(authority, otherTarget, ask.id), hasCode("permission-denied"));
  await editLiveRights(authority, target, approver, { ...op(ask.revision), kind: "decide", decision: "approve", askId: ask.id, rights: [read], expiresAt: expiry() });
  assert.equal((await readLiveChannel(authority, target, "read", "review")).decision, "allowed");
  advanceChatSessionRow(dir, target, { state: "retired", retiredAt: Date.now(), retireOutcome: "retired" });
  assert.equal((await readLiveChannel(authority, target, "read", "review")).decision, "denied");
}

async function exerciseNativeRestriction(dir: string) {
  const { authority, approver, target } = fixture(dir);
  const native = { ...target, actor: "native", lifecycleUid: mintLifecycleUid() };
  grantManagedActor(dir, { ...native, scope: ["artifacts", "spawn"], allowSubscribe: [], allowPublish: [], custody: { kind: "foreground" }, tokenHash: "a".repeat(64) });
  const caller = { owner, actor: native.actor, uid: native.lifecycleUid };
  const file = (command: string) => decideCurrentCapabilityGrant(dir, { artifactCaller: caller, space, command });
  const query = { space, instanceId: mintLifecycleUid(), policy: "current-grant" as const,
    subject: epRequestSubject(space, { route: { mode: "one" }, endpoint: "manager", command: "spawn", caller, nonce: mintLifecycleUid() }) };
  const spawn = () => decideCurrentCapabilityGrant(dir, query);
  const views = () => Promise.all(SPAWN_VIEW_READS.map(command => decideCurrentCapabilityGrant(dir, { ...query,
    subject: epRequestSubject(space, { route: { mode: "inst", instanceId: query.instanceId }, endpoint: "manager", command, caller, nonce: mintLifecycleUid() }),
  })));
  assert.equal((await file("fetch-begin")).decision, "allowed");
  assert.equal((await spawn()).decision, "allowed");
  assert((await views()).every(view => view.decision === "allowed"));
  const fileCut = await editLiveRights(authority, native, approver, { ...op(0), kind: "restrict",
    rights: [{ kind: "capability", capability: "artifacts-read" }] });
  assert.equal((await file("fetch-begin")).decision, "denied");
  assert.equal((await file("list")).decision, "allowed");
  const spawnCut = await editLiveRights(authority, native, approver, { ...op(fileCut.revision), kind: "restrict",
    rights: [{ kind: "capability", capability: "spawn" }] });
  assert.equal((await spawn()).decision, "denied");
  assert((await views()).every(view => view.decision === "denied"));
  await editLiveRights(authority, native, approver, { ...op(spawnCut.revision), kind: "remove", grantId: spawnCut.grantId! });
  assert.equal((await spawn()).decision, "allowed");
}

async function exerciseChannelAdmission(dir: string) {
  const { authority, target } = fixture(dir);
  let ready = true;
  const policy = { issuerTopology: "single" as const, mayStartMediated: async () => true, ready: async () => ready };
  assert.throws(() => assertLiveChannelAdmissionPolicy({ ...policy, issuerTopology: "multiple" } as unknown as LiveChannelAdmissionPolicy), /several issuers cannot enforce/);
  assert.equal(await liveChannelProfileIsMediated(dir, target, policy), false, "CONNECT never upgrades a native lifecycle");
  const hosted = { ...target, actor: "hosted", lifecycleUid: mintLifecycleUid() };
  const profile = await chooseServiceCheckedEnrollment(policy, hosted);
  assert.equal(profile, "service-checked");
  const input = { ...hosted, tokenHash: "a".repeat(64), custody: { kind: "foreground" as const }, scope: [], allowSubscribe: [], allowPublish: [] };
  withManagedGrantTransaction(dir, tx => tx.grantManaged(input, false, undefined, profile));
  assert.throws(() => requireServiceCheckedEnrollment(dir, hosted), /enrollment is missing/);
  withManagedGrantTransaction(dir, () => recordServiceCheckedEnrollment(dir, hosted));
  assert.equal(await liveChannelProfileIsMediated(dir, hosted, policy, profile), true);
  const channelPolicy = async () => ({ ...await authority.observe(target) as Exclude<Awaited<ReturnType<typeof authority.observe>>, "ended">, mediatedChannels: true });
  await assertMediatedProfilesServed(dir, space, () => loadActorLedger(dir), policy, channelPolicy);
  await assert.rejects(assertMediatedProfilesServed(dir, space, () => loadActorLedger(dir), undefined, channelPolicy), /cannot serve an existing mediated channel lifecycle/);
  await assert.rejects(liveChannelProfileIsMediated(dir, hosted, undefined, profile), /profile is unavailable/);
  ready = false;
  await assert.rejects(chooseServiceCheckedEnrollment(policy, { ...hosted, lifecycleUid: mintLifecycleUid() }), /Update or restore/);
  await assert.rejects(liveChannelProfileIsMediated(dir, hosted, policy, profile), /profile is unavailable/);
  writeFileSync(join(dir, "channel-admissions", `${hosted.lifecycleUid}.${ledgerRowFilename(owner, hosted.actor)}`), "{");
  assert.equal(revokeManagedActor(dir, owner, hosted.actor), true);
  assert(!loadActorLedger(dir).some(row => row.channelProfile === "service-checked"));
}

async function exerciseUnattestedOwnerRestriction(dir: string) {
  const { authority, starter, approver, target } = fixture(dir);
  const plain = { ...target, actor: "plain_child", lifecycleUid: mintLifecycleUid() };
  const row = { owner, actor: plain.actor, parent: `${owner}.${starter.actor}`, tokenHash: "b".repeat(64),
    scope: [], allowSubscribe: ["base", "review"], allowPublish: [], custody: { kind: "foreground" as const } };
  grantManagedActor(dir, { ...row, lifecycleUid: plain.lifecycleUid });
  revokeActor(dir, owner, starter.actor);
  const baseFile = join(managedActorLedgerDir(dir), ledgerRowFilename(owner, plain.actor));
  const baseBytes = readFileSync(baseFile);
  const restrict: LiveRightsEdit = { ...op(0), kind: "restrict", rights: [read] };
  const cut = await editLiveRights(authority, plain, approver, restrict);
  assert.equal((await readLiveChannel(authority, plain, "read", "review")).decision, "denied");
  assert.equal((await readLiveChannel(authority, plain, "read", "base")).decision, "denied", "a missing starter withholds even an unrestricted base right");
  await assert.rejects(editLiveRights(authority, plain, approver, { ...restrict, ...op(0) }), hasCode("conflict"));
  await assert.rejects(editLiveRights(authority, plain, approver, { ...restrict, ...op(cut.revision), rights: [read, post] }), hasCode("permission-denied"));
  assert.throws(() => editLiveRights(authority, plain, approver, { ...restrict, ...op(cut.revision), add: [post] } as LiveRightsEdit), hasCode("bad-request"));
  assert.deepEqual(readFileSync(baseFile), baseBytes);
  assert.deepEqual((await readLiveRightsRestrictions(authority, plain)).restrictions.map(r => r.rights), [[read]]);
  assert.equal((await readLiveRights(authority, plain)).revision, cut.revision);
  const realNow = Date.now;
  const afterExpiry = realNow() + 24 * 60 * 60_000;
  Date.now = () => afterExpiry;
  try {
    assert.equal((await readLiveRights({ ...authority }, plain)).allowSubscribe.includes("review"), false,
      "a new session on the same lifecycle after the sign-in horizon remains narrowed");
  } finally { Date.now = realNow; }
  grantActor(dir, { owner, actor: starter.actor, scope: ["spawn"], allowSubscribe: ["base", "review"], allowPublish: [] });
  revokeManagedActor(dir, owner, plain.actor);
  const successor = { ...plain, lifecycleUid: mintLifecycleUid() };
  grantManagedActor(dir, { ...row, lifecycleUid: successor.lifecycleUid });
  await assert.rejects(editLiveRights(authority, plain, approver, { ...restrict, ...op(cut.revision) }), hasCode("permission-denied"));
  assert.equal((await readLiveChannel(authority, successor, "read", "review")).decision, "allowed");
}

async function exerciseRestrictedFamilyReview(dir: string) {
  const { authority, target } = fixture(dir);
  const approver = { kind: "person" as const, owner, actor: "family_reviewer", lifecycleUid: mintLifecycleUid() };
  grantActor(dir, { ...approver, scope: [], allowSubscribe: ["team.>"], allowPublish: [] });
  const family = { ...target, actor: "family_reader", lifecycleUid: mintLifecycleUid() };
  grantManagedActor(dir, { ...family, scope: [], allowSubscribe: ["team.>"], allowPublish: [], tokenHash: "a".repeat(64), custody: { kind: "foreground" } });
  const right = { ...read, channel: "team.x" };
  const cut = await editLiveRights(authority, family, approver, { ...op(0), kind: "restrict", rights: [right] });
  const review = await reviewLiveRights(authority, family, approver);
  assert.deepEqual(review.allowSubscribe, ["team.>"], "the human review shows the remaining family");
  assert.deepEqual(review.restrictions, [{ id: cut.grantId, rights: [right] }]);
  assert.deepEqual((await readLiveRights(authority, family)).allowSubscribe, [], "the agent cannot hand on the whole family");
  assert.equal((await readLiveChannel(authority, family, "read", "team.x")).decision, "denied");
  assert.equal((await readLiveChannel(authority, family, "read", "team.y")).decision, "allowed");

  const starter = grantActor(dir, { owner, actor: "family_starter", scope: ["spawn"], allowSubscribe: ["team.>"], allowPublish: [] });
  const child = { ...family, actor: "family_child", lifecycleUid: mintLifecycleUid() };
  grantManagedActor(dir, { ...child, parent: `${owner}.${starter.actor}`, scope: [], allowSubscribe: ["team.>"], allowPublish: [], tokenHash: "b".repeat(64), custody: { kind: "foreground" } });
  revokeActor(dir, owner, starter.actor);
  assert.deepEqual((await reviewLiveRights(authority, child, approver)).allowSubscribe, ["team.>"], "the human review still shows the recorded family when the starter cannot be read");
  assert.deepEqual((await readLiveRights(authority, child)).allowSubscribe, [], "the agent view cannot establish a family it can hand on");
}

async function exerciseTakeAwayAuthority(dir: string) {
  const { authority, target } = fixture(dir);
  const ownerGrant = grantActor(dir, { owner, actor: "file_admin", scope: ["admin"], allowSubscribe: [], allowPublish: [] });
  const admin = { kind: "person" as const, owner, actor: ownerGrant.actor, lifecycleUid: ownerGrant.lifecycleUid! };
  const delegateGrant = grantActor(dir, { owner: other, actor: "delegate", scope: [], allowSubscribe: [], allowPublish: [] });
  const delegate = { kind: "person" as const, owner: other, actor: delegateGrant.actor, lifecycleUid: delegateGrant.lifecycleUid! };
  const governed: LiveRightsAuthority = { ...authority, async observe(run) {
    const policy = await authority.observe(run);
    return policy === "ended" ? policy : { ...policy, governs: (person, agent) =>
      person.lifecycleUid === delegate.lifecycleUid || policy.governs(person, agent) };
  } };
  const child = { ...target, actor: "admin_files", lifecycleUid: mintLifecycleUid() };
  const artifacts = { kind: "capability", capability: "artifacts" } as const;
  const artifactRead = { kind: "capability", capability: "artifacts-read" } as const;
  grantManagedActor(dir, { ...child, parent: `${owner}.${admin.actor}`, scope: ["artifacts"], allowSubscribe: [], allowPublish: [],
    custody: { kind: "foreground" }, tokenHash: "a".repeat(64) });
  const ask = await askLiveRights(governed, child, [artifacts]);
  const review = await reviewLiveRights(governed, child, admin);
  assert.deepEqual(review.scope, ["artifacts"]);
  assert.deepEqual(review.pending, [{ ...ask, requested: [artifacts], approvable: [] }], "the governing admin sees the file request without authority to approve it");
  const denial = { code: "permission-denied", message: "A signed-in person who governs the target and holds the affected rights is required." };
  for (const right of [artifacts, { kind: "capability", capability: "run" } as const])
    await assert.rejects(editLiveRights(governed, child, delegate, { ...op(ask.revision), kind: "restrict", rights: [right] }), denial);
  assert.deepEqual((await reviewLiveRights(governed, child, delegate)).scope, []);
  assert.deepEqual((await reviewLiveRights(governed, child, delegate)).pending, []);
  const cut = await editLiveRights(governed, child, admin, { ...op(ask.revision), kind: "restrict", rights: [artifacts] });
  assert.equal((await readLiveCapability(governed, child, "artifacts-read")).decision, "denied");
  assert.deepEqual((await reviewLiveRights(governed, child, admin)).restrictions, [{ id: cut.grantId, rights: [artifacts] }]);
  assert.deepEqual((await reviewLiveRights(governed, child, delegate)).restrictions, []);
  for (const grantId of [cut.grantId!, "0".repeat(32)])
    await assert.rejects(editLiveRights(governed, child, delegate, { ...op(cut.revision), kind: "remove", grantId }), denial);
  await assert.rejects(editLiveRights(governed, child, admin, { ...op(cut.revision), kind: "remove", grantId: cut.grantId! }), denial);
  await assert.rejects(editLiveRights(governed, child, admin, { ...op(cut.revision), kind: "narrow", grantId: cut.grantId!, rights: [artifactRead] }), denial);
  await assert.rejects(editLiveRights(governed, child, admin, { ...op(cut.revision), kind: "add", rights: [artifacts], expiresAt: expiry() }), denial);
  await assert.rejects(editLiveRights(governed, child, admin, { ...op(cut.revision), kind: "decide", askId: ask.id, decision: "approve", rights: [artifacts], expiresAt: expiry() }), denial);
}

async function exerciseTakeAwayAfterOwnerNarrowing(dir: string) {
  const { authority, target, approver, starter } = fixture(dir);
  const addition = await editLiveRights(authority, target, approver, { ...op(0), kind: "add", rights: [read, post], expiresAt: expiry() });
  grantActor(dir, { ...starter, scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
  grantActor(dir, { ...approver, scope: [], allowSubscribe: [], allowPublish: [] });
  const review = await reviewLiveRights(authority, target, starter);
  assert.deepEqual(review.grants.map(({ id, rights }) => ({ id, rights })), [{ id: addition.grantId, rights: [post, read] }]);
  assert.deepEqual(review.allowSubscribe, [], "the inactive addition is reviewable but is not current access");
  const narrow = await editLiveRights(authority, target, starter, { ...op(addition.revision), kind: "narrow", grantId: addition.grantId!, rights: [post] });
  const removed = await editLiveRights(authority, target, starter, { ...op(narrow.revision), kind: "remove", grantId: addition.grantId! });
  const base = { ...read, channel: "base" };
  const cut = await editLiveRights(authority, target, starter, { ...op(removed.revision), kind: "restrict", rights: [base] });
  assert.deepEqual((await reviewLiveRights(authority, target, starter)).restrictions, [{ id: cut.grantId, rights: [base] }]);
  assert.equal((await readLiveChannel(authority, target, "read", "base")).decision, "denied");
  await assert.rejects(editLiveRights(authority, target, starter, { ...op(cut.revision), kind: "remove", grantId: cut.grantId! }), hasCode("permission-denied"));
}

for (const exercise of [exerciseDecisions, exerciseExpiryAndFences, exercisePending, exerciseCapabilities, exerciseStarterIncrement, exerciseStarterRestriction, exerciseStarterPostRestriction,
  exerciseChat, exerciseNativeRestriction, exerciseChannelAdmission, exerciseUnattestedOwnerRestriction, exerciseRestrictedFamilyReview,
  exerciseTakeAwayAuthority, exerciseTakeAwayAfterOwnerNarrowing]) {
  const dir = mkdtempSync(join(tmpdir(), "live-rights-"));
  try { await exercise(dir); }
  finally { rmSync(dir, { recursive: true, force: true }); }
}
console.log("PASS: live rights decisions, replay, policy, expiry and lifecycle fences on real ledger files");
emitSentinel({ passed: counted.cells(), failed: 0 });
