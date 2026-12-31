import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { actorLedgerSource, epAuthBucket, epgateKey, epRequestSubject, importNativeSubjectPermissions, managedRetirementOpId, mintGeneration, mintLifecycleUid, newIdentity,
  remoteManagerActors, withIssuerSession, type RemoteManagedAgentEnrollmentRequest, type RemoteManagerAuthorityRequest } from "@cotal-ai/core";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { SignJWT } from "jose";
import { userAuthStateDir } from "@cotal-ai/workspace";
import { remoteManagerClient } from "../../manager/dist/index.js";
import { readPolicy } from "../src/policy-head-write.js";
import { admitMember, admitMemberDocuments, changeKey, closeKey, dropAttempt, endKey, extendEnd, extendEndDocuments, installIntent, installIntentDocuments, ownerKey, policyOf, reserveChange } from "../src/channel-tag-policy-head.js";
import { logTime } from "../src/channel-tag-log-broker.js";
import { policyDocumentName } from "../src/policy-change-document.js";
import { chatHolderHash } from "../src/chat-session-authority.js";
import { openChatAuthorityStore } from "../src/chat-session-store.js";
import { credRowKey, parseLedgerRow } from "../src/credential-ledger.js";
import { ConnectLimiter } from "../src/connect-limit.js";
import { startAuthCallout, type StartAuthCalloutOpts } from "../src/callout.js";
import { openCalloutLaneInternal } from "../src/callout-lane.js";
import { AttestedWriteRefusal } from "../src/managed-attested-write.js";
import { recordedParentProof } from "../src/managed-hosted-admission.js";
import { captureGrantOccurrence, generationKey, readParentAdmission, recordParentAdmission } from "../src/managed-parent-admission.js";
import { findManagedActor, grantActor, ledgerAuthorizeConnect, narrowManagedActor, newActorToken, revokeActor, revokeManagedActor } from "../src/ledger.js";
import { createUserTokenIssuer, generateSigningKey } from "../src/issuer.js";
import { readLifecycleHeadForOperation, registryStores } from "../src/lifecycle-registry.js";
import { platformControlOwner } from "../src/derive.js";
import { endOwnManagers } from "../src/manager-end.js";
import { IssuanceFenced, NotAMember, StartersUnknown } from "../src/release-policy.js";
import { remoteManagerCurrentRegistrationProof } from "../src/retained-manager-validation.js";
import { readRenewalAudit } from "../src/root-renewal-audit.js";
import { loadCalloutAuth, loadIssuer } from "../src/store.js";
import { checkServiceCustody } from "./_policy-release-service.js";
import { CLOCK_TOLERANCE_SEC, USER_TOKEN_VER, USER_TOKEN_VIEWS, type UserTokenView, type ValidatedUserToken } from "../src/token.js";
import { completeEmptyStart, preparePolicyCut } from "./_policy-store-cells.js";
import { hex, key } from "./_policy-start-fixture.js";
import { authImage, begin, entity, human, managed, openEnd, ownerFor, person, withHttp, withWorld, write, type ReleaseCell, type ReleaseWorld } from "./_policy-release-world.js";

const deniedViews = new Set<UserTokenView>(["manager-service", "service-endpoint"]);
const exchangeViews = USER_TOKEN_VIEWS.filter(view => !deniedViews.has(view));
const calloutViews = USER_TOKEN_VIEWS.filter(view => view !== "service-endpoint");
const stepRuns = new Map<number, string[]>();
const pathNames = ["exchange-person", ...exchangeViews.map(view => `exchange-${view}`), "exchange-agent"];

async function root(world: ReleaseWorld, owner: string, actor: string) {
  const head = await readLifecycleHeadForOperation(world.registry, owner, actor);
  const uid = head?.mapping.lifecycleUid, id = head?.mapping.currentCredentialId;
  assert(uid && id);
  const entry = await registryStores(world.registry).authKv.get(credRowKey(uid, id));
  assert(entry?.operation === "PUT");
  return parseLedgerRow(entry.value, entry.key);
}

async function assertHttp(response: Response, status: number, message?: RegExp) {
  const body = await response.json() as { error?: string; token?: string; code?: string; outcome?: string; retryAfterSeconds?: number };
  assert.equal(response.status, status, JSON.stringify(body));
  if (message) assert.match(body.error ?? "", message);
  if (status === 200) assert.equal(body.error, undefined);
  else assert.equal(body.token, undefined);
  return body;
}

type Routes = Parameters<Parameters<typeof withHttp>[1]>[0];
type Human = ReturnType<typeof human>;
async function exchange(routes: Routes, grant: Human, view?: UserTokenView) {
  const idpToken = await routes.proof(grant.name, view === "dm-reader" ? grant : undefined);
  return routes.post({ actor: grant.actor, idpToken, ...(view ? { view } : {}),
    ...(view === "transfer-writer" ? { transferWriter: { instanceId: routes.instanceId, hex: hex(1, 64) } } : {}),
    ...(view === "session-caller" ? { sessionGrant: { sessionId: "s".repeat(22), endpoint: "smoke", sig: "proof", serving: { epoch: 1, instanceId: routes.instanceId } } } : {}),
  });
}

async function exchangeMatrix(world: ReleaseWorld, stage: 2 | 3 | 4) {
  const older = human(world, "older");
  await world.plane.mintConnectCredential(older);
  const rows = [undefined, ...exchangeViews].map((view, index) => ({ view, grant: human(world, `view-${index}`) }));
  const agent = managed(world, ownerFor("managed"), "worker");
  const control = human(world, "control");
  await begin(world, [older.owner, ...rows.map(({ grant }) => grant.owner), agent.owner, control.owner]);
  const cases = [...rows.map(({ view, grant }, index) => ({ grant, name: pathNames[index]!, run: (routes: Routes) => exchange(routes, grant, view) })),
    { grant: agent, name: "exchange-agent", run: (routes: Routes) => routes.post({ owner: agent.owner, actor: agent.actor, actorToken: agent.actorToken }) }];
  const covered: string[] = [];
  await withHttp(world, async routes => {
    for (const [index, { grant, name, run }] of cases.entries()) {
      const end = async () => { await (await openEnd(world, grant.owner, 500 + index)).commit(); };
      if (stage !== 3) await end();
      const before = await authImage(world), prior = await root(world, older.owner, older.actor), checked = world.checks.length;
      if (stage === 3) world.hold.beforeRelease = async subject => { assert.equal(subject.owner, grant.owner); await end(); };
      try {
        await assertHttp(await run(routes), stage === 2 ? 200 : 401, stage === 2 ? undefined : /isn't a member/);
      } finally { world.hold.beforeRelease = undefined; }
      if (stage === 4) assert.deepEqual(await authImage(world), before);
      else assert.equal((await root(world, grant.owner, grant.actor)).state, stage === 3 ? "revoked" : "active");
      assert.deepEqual(world.checks.slice(checked).map(([phase]) => phase), stage === 2 ? [] : stage === 3 ? ["admit", "release"] : ["admit"]);
      assert.deepEqual(await root(world, older.owner, older.actor), prior);
      covered.push(name);
    }
    await assertHttp(await exchange(routes, control), 200);
    const checked = world.checks.length;
    for (const view of deniedViews) await assertHttp(await exchange(routes, control, view), 401, /authority exchange/);
    assert.equal(world.checks.length, checked);
  });
  stepRuns.set(stage, covered);
  if (stage === 2) {
    assert.deepEqual(world.checks, []);
    assert.equal(world.documentReads(), 0);
  }
}

const list: ReleaseCell = (broker, account) => withWorld(async world => {
  for (const stage of [2, 3, 4]) assert.deepEqual(stepRuns.get(stage), pathNames, `exchange paths in cell ${stage}`);
  assert.equal(exchangeViews.length + deniedViews.size, USER_TOKEN_VIEWS.length);
  assert.equal(calloutViews.length + 1, USER_TOKEN_VIEWS.length);
  assert.equal((await readPolicy(world.observer)).status, "read");
  console.log(`POLICY-RELEASE exchanges=${pathNames.length} callout-views=${calloutViews.length} custody-views=1`);
})(broker, account);

const membership = withWorld(async world => {
  const absent = human(world, "absent"), ended = human(world, "ended"), member = human(world, "member");
  await world.plane.mintConnectCredential(absent);
  await begin(world, [ended.owner, member.owner]);
  await (await openEnd(world, ended.owner, 600)).commit();
  const before = await authImage(world);
  for (const grant of [absent, ended]) await assert.rejects(world.plane.mintConnectCredential(grant), NotAMember);
  assert.deepEqual(await authImage(world), before);
  assert(await world.plane.mintConnectCredential(member));
});

const retry = withWorld(async world => {
  const grant = human(world, "retry");
  await begin(world, [grant.owner]);
  const control = await authImage(world);
  let end: Awaited<ReturnType<typeof openEnd>> | undefined;
  world.hold.beforeRelease = async () => { end = await openEnd(world, grant.owner, 610); };
  await withHttp(world, async routes => {
    const response = await exchange(routes, grant);
    assert.equal(response.headers.get("retry-after"), "2");
    assert.equal((await assertHttp(response, 503, /access change/)).code, "FENCED");
    const staged = await root(world, grant.owner, grant.actor);
    assert.equal(staged.state, "active");
    assert((await authImage(world)).last > control.last);
    assert(end);
    await end.drop();
    world.hold.beforeRelease = undefined;
    await delay(2_000);
    await assertHttp(await exchange(routes, grant), 200);
    assert.deepEqual(await root(world, grant.owner, grant.actor), staged);
  });
  const helper = managed(world, grant.owner, "retryagent");
  world.hold.beforeRelease = async () => { end = await openEnd(world, grant.owner, 611); };
  await assert.rejects(world.plane.mintConnectCredential(helper), IssuanceFenced);
  const staged = await root(world, helper.owner, helper.actor);
  assert.equal(staged.state, "active");
  assert(end);
  await end.drop();
  world.hold.beforeRelease = undefined;
  assert.equal(await world.plane.mintConnectCredential(helper), staged.credentialId);
});

const byKind = withWorld(async world => {
  const starter = human(world, "starter"), control = human(world, "control");
  const child = managed(world, starter.owner, "child", `${starter.owner}.${starter.actor}`);
  await begin(world, [starter.owner, control.owner]);
  const unresolved = { kind: "agent", id: `ag_${"a".repeat(26)}` } as const;
  const end = await openEnd(world, starter.owner, 620, [], [unresolved]);
  await assert.rejects(world.plane.mintConnectCredential(starter), IssuanceFenced);
  await assert.rejects(world.plane.mintConnectCredential(child), IssuanceFenced);
  assert(await world.plane.mintConnectCredential(control));
  await end.drop();
  const commit = await preparePolicyCut(world, 621, { obligations: [{ principal: unresolved, lifecycle: child.lifecycleUid, superseded: [hex(1)], replace: false, readSteps: true }] });
  assert.equal((await commit(world.store)).status, "landed");
  await assert.rejects(world.plane.mintConnectCredential(child), IssuanceFenced);
  assert(await world.plane.mintConnectCredential(control));
  const memberEnd = await openEnd(world, starter.owner, 622);
  await memberEnd.commit(true);
  const snapshot = await readPolicy(world.observer);
  assert(snapshot.status === "read");
  const { issuanceFenceRead } = await import("../src/cut-fence-reads.js");
  const read = issuanceFenceRead(snapshot, snapshot.documents, { kind: "unlinked-agent", owner: child.owner, lifecycle: mintLifecycleUid(), chain: [] });
  assert.equal(read.answer === "fenced" && read.why, "open-key");
  await write(world, (head, docs) => closeKey(head, docs, { changeId: memberEnd.changeId, person: starter.owner, obligations: [], token: world.change.nextToken() },
    new Map(), { lifecycles: new Map(), agents: new Map() }), extendEndDocuments);
  assert(await world.plane.mintConnectCredential(control));
});

const missingChain = withWorld(async world => {
  const parent = human(world, "starter"), owner = parent.owner;
  const starter = managed(world, owner, "starter", `${owner}.${parent.actor}`);
  const unknown = managed(world, owner, "unknown", `${owner}.${starter.actor}`);
  assert.equal(unknown.stored.startChain, undefined);
  assert(await world.plane.mintConnectCredential(unknown));
  await begin(world, [owner]);
  const before = await authImage(world), end = await openEnd(world, owner, 630);
  await withHttp(world, async routes => {
    const request = { owner, actor: unknown.actor, actorToken: unknown.actorToken };
    const fenced = await routes.post(request);
    assert.equal(fenced.headers.get("retry-after"), "2");
    await assertHttp(fenced, 503);
    await end.drop();
    await delay(2_000);
    const refused = await routes.post(request);
    assert.equal(refused.headers.get("retry-after"), null);
    await assertHttp(refused, 401, /starters of this agent aren't recorded.*A person can start it again/);
  });
  assert.deepEqual(await authImage(world), before);
  const restarted = managed(world, owner, "restarted", `${owner}.${parent.actor}`);
  assert.deepEqual(restarted.stored.startChain, [entity(owner)]);
  assert(await world.plane.mintConnectCredential(restarted));
  const independent = managed(world, owner, "independent");
  assert.deepEqual(independent.stored.startChain, []);
  assert(await world.plane.mintConnectCredential(independent));
  const file = join(world.account.stateDir, "managed-actors", `${owner}.${independent.actor}.json`);
  const original = readFileSync(file, "utf8");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(original), ver: 2, agentUid: `ag_${"a".repeat(26)}`, linkOperationId: hex(1) }));
  try {
    assert(findManagedActor(world.account.stateDir, owner, independent.actor)?.agentUid);
    await assert.rejects(world.plane.mintConnectCredential(independent), IssuanceFenced);
  } finally { writeFileSync(file, original); }
});

const outsideReach = withWorld(async world => {
  const a = human(world, "a"), b = human(world, "b"), departing = human(world, "departing");
  const child = managed(world, a.owner, "child", `${a.owner}.${a.actor}`);
  const mark = await begin(world, [a.owner, b.owner, departing.owner], true);
  const first = await readPolicy(world.observer);
  assert(first.status === "read");
  const starter = { changeId: mark, attempt: "release-start", receiptKey: endKey(mark), base: policyOf(first.head).revision,
    change: { kind: "start" } as const, altered: [entity(departing.owner)], reach: [entity(departing.owner)], unresolved: [] };
  await write(world, head => {
    const at = logTime(world.store.log);
    return reserveChange(head, world.change.reservationOf(starter, head, at), at);
  });
  const plan = world.change.planFor(starter), planName = policyDocumentName(mark, plan), planBytes = world.change.documents[planName];
  assert(planBytes && await world.store.policy.putDocument(planName, planBytes) === "stored");
  await write(world, (head, docs) => installIntent(head, docs, { ...starter, plan }), () => installIntentDocuments({ changeId: mark, plan }));
  assert(await world.plane.mintConnectCredential(a));
  await assert.rejects(world.plane.mintConnectCredential(departing), IssuanceFenced);
  await write(world, head => dropAttempt(head, { changeId: mark, attempt: starter.attempt }));
  await completeEmptyStart(world, mark);
  const unaffected = await openEnd(world, departing.owner, 640);
  const id = await world.plane.mintConnectCredential(child);
  assert.equal((await root(world, child.owner, child.actor)).credentialId, id);
  await unaffected.drop();
  const altered = await openEnd(world, departing.owner, 641, [entity(a.owner)]);
  await assert.rejects(world.plane.mintConnectCredential(a), IssuanceFenced);
  await assert.rejects(world.plane.mintConnectCredential(child), IssuanceFenced);
  assert(await world.plane.mintConnectCredential(b));
  await altered.drop();
  const unresolved = await openEnd(world, departing.owner, 643, [], [entity(a.owner)]);
  await assert.rejects(world.plane.mintConnectCredential(child), IssuanceFenced);
  assert(await world.plane.mintConnectCredential(b));
  await unresolved.commit();
  await assert.rejects(world.plane.mintConnectCredential(child), IssuanceFenced);
  await write(world, (head, docs) => extendEnd(head, docs, { changeId: unresolved.changeId, token: world.change.nextToken(),
    results: [{ principal: entity(a.owner), kind: "unchanged" }] }), extendEndDocuments);
  assert.equal(await world.plane.mintConnectCredential(child), id);
  await preparePolicyCut(world, 642);
  assert(await world.plane.mintConnectCredential(a));
});

const unreadable = withWorld(async world => {
  const grant = human(world, "unreadable");
  await begin(world, [grant.owner]);
  const record = await world.plane.mintConnectCredential(grant), before = await authImage(world);
  const end = await openEnd(world, grant.owner, 650);
  const { policyRelease } = await import("../src/channel-tag-release.js");
  const policyFor = (store: Parameters<typeof policyRelease>[0]["store"]) => policyRelease({ store, registry: world.registry, dir: world.account.stateDir });
  const damaged = (name: string) => ({ ...world.observer, policy: { ...world.observer.policy, readDocuments: async (names: readonly string[]) => {
    const observed = await world.observer.policy.readDocuments(names);
    assert(observed.status === "read" && observed.documents[name]);
    return { status: "read" as const, documents: { ...observed.documents, [name]: new Uint8Array([0]) } };
  } } });
  await assert.rejects(policyFor(damaged(end.plan)).release(person(grant.owner)), IssuanceFenced);
  const absent = { ...world.observer, log: { ...world.observer.log, stream: "absent_policy_release_test" } };
  await assert.rejects(policyFor(absent).release(person(grant.owner)), IssuanceFenced);
  await end.drop();
  const { person: initialMember } = await import("./_channel-tag-decision-fixture.js");
  const changed = await openEnd(world, initialMember.id, 651);
  const committed = await changed.commit(), entry = committed.cut?.changes[changeKey(changed.changeId)];
  assert(entry?.open);
  await assert.rejects(policyFor(damaged(policyDocumentName(changed.changeId, entry.document))).release(person(grant.owner)), IssuanceFenced);
  const offline = { ...world.observer, policy: { ...world.observer.policy, readDocuments: async () => ({ status: "unavailable" as const }) } };
  await assert.rejects(policyFor(offline).release(person(grant.owner)), IssuanceFenced);
  assert.deepEqual(await authImage(world), before);
  assert.equal(await world.plane.mintConnectCredential(grant), record);
});

const renewal = withWorld(async world => {
  const grant = human(world, "renewal");
  const from = await world.plane.mintConnectCredential(grant);
  const writer = await import("../src/lifecycle-registry.js").then(module => module.openLifecycleRegistry(world.tagged.writer.nc, world.account.space));
  const kv = registryStores(writer).authKv, name = credRowKey(grant.lifecycleUid, from), prior = await kv.get(name);
  assert(prior?.operation === "PUT");
  const old = parseLedgerRow(prior.value, name);
  await kv.update(name, new TextEncoder().encode(JSON.stringify({ ...old, exp: Date.now() + 60_000 })), prior.revision);
  await begin(world, [grant.owner]);
  world.hold.beforeRelease = async () => { await (await openEnd(world, grant.owner, 661)).commit(); };
  await assert.rejects(world.plane.mintConnectCredential({ ...grant, renewal: true }), NotAMember);
  const replacement = await root(world, grant.owner, grant.actor);
  assert.notEqual(replacement.credentialId, from);
  assert.equal(replacement.state, "revoked");
  const audit = await readRenewalAudit(world.registry, grant);
  assert(audit);
  assert.deepEqual(audit.pending, []);
  assert(audit.list.some(entry => (entry as { outcome?: string }).outcome === "committed"));
  const before = await authImage(world);
  await assert.rejects(world.plane.mintConnectCredential({ ...grant, renewal: true }), NotAMember);
  assert.deepEqual(await authImage(world), before);
});

const chat = withWorld(async world => {
  const ended = human(world, "ended"), held = human(world, "held");
  await begin(world, [ended.owner, held.owner]);
  for (const grant of [ended, held]) await world.plane.mintConnectCredential(grant);
  const args = { holderHash: chatHolderHash("same holder"), read: [], post: [], ttlSec: 60 };
  const { authKv, jsm } = registryStores(world.registry), store = openChatAuthorityStore(authKv, jsm, world.account.space);
  let intent: Awaited<ReturnType<typeof openEnd>> | undefined;
  world.hold.beforeRelease = async subject => {
    assert.equal(subject.kind, "chat-session");
    intent = await openEnd(world, subject.owner, subject.owner === ended.owner ? 670 : 671);
    if (subject.owner === ended.owner) await intent.commit();
  };
  await assert.rejects(world.plane.openChatSession({ ...args, owner: ended.owner }), { outcome: "executed", code: "permission-denied" });
  assert.equal((await store.readHolder(ended.owner, args.holderHash))?.value.state, "retired");
  assert.equal((await store.readQuota(ended.owner))?.value.live.length ?? 0, 0);
  await assert.rejects(world.plane.openChatSession({ ...args, owner: held.owner }), { outcome: "unknown", name: "IssuanceFenced" });
  const staged = await store.readHolder(held.owner, args.holderHash);
  assert.equal(staged?.value.state, "provisioning");
  assert(intent);
  await intent.drop();
  world.hold.beforeRelease = undefined;
  const resumed = await world.plane.openChatSession({ ...args, owner: held.owner });
  assert.equal(resumed.lifecycleUid, staged?.value.lifecycleUid);
  await withHttp(world, async routes => {
    const request = { idpToken: await routes.proof(held.name), actor: resumed.actor, holderProof: "same holder" };
    const response = await routes.post(request, "/chat-session/bearer");
    assert.equal(typeof (await assertHttp(response, 200)).token, "string");
    const before = await authImage(world), intent = await openEnd(world, held.owner, 672);
    const fenced = await routes.post(request, "/chat-session/bearer");
    assert.equal(fenced.headers.get("retry-after"), "2");
    assert.equal((await assertHttp(fenced, 503)).outcome, "not-executed");
    assert.deepEqual(await authImage(world), before);
    await intent.commit();
    assert.equal((await assertHttp(await routes.post(request, "/chat-session/bearer"), 403)).outcome, "not-executed");
    assert.deepEqual(await authImage(world), before);
  });
}, { retires: true });

const chatWithNewParent = withWorld(async world => {
  const grant = human(world, "new-chat-parent");
  await begin(world, [grant.owner]);
  world.hold.beforeRelease = async subject => {
    if (subject.kind === "chat-session") await (await openEnd(world, grant.owner, 675)).commit();
  };
  await assert.rejects(world.plane.openChatSession({ owner: grant.owner, holderHash: chatHolderHash("new chat holder"), read: [], post: [], ttlSec: 60 }),
    { code: "permission-denied", outcome: "executed" });
  assert.deepEqual(world.checks.map(([phase, subject]) => [phase, subject.kind]), [["admit", "person"], ["release", "person"], ["release", "chat-session"]]);
  assert.equal((await root(world, grant.owner, grant.actor)).state, "active");
}, { retires: true });

const damagedMembership = withWorld(async world => {
  const damaged = human(world, "damaged-member"), ended = human(world, "ended-member"), control = human(world, "current-member");
  await begin(world, [damaged.owner, ended.owner, control.owner]);
  await (await openEnd(world, ended.owner, 676)).commit();
  await world.tagged.editFixtureHead(head => ({ ...head, members: { ...head.members, [ownerKey(damaged.owner)]: "" } }));
  const snapshot = await readPolicy(world.observer);
  assert(snapshot.status === "read" && snapshot.head.members[ownerKey(damaged.owner)] === "");
  const before = await authImage(world);
  await withHttp(world, async routes => {
    const reply = await exchange(routes, damaged);
    assert.equal(reply.headers.get("retry-after"), "2");
    assert.equal((await assertHttp(reply, 503)).code, "FENCED");
    await assertHttp(await exchange(routes, ended), 401, /isn't a member/);
    assert.deepEqual(await authImage(world), before);
    await assertHttp(await exchange(routes, control), 200);
  });
});

const chatAfterFootprint = withWorld(async world => {
  const ended = human(world, "footprint-ended"), held = human(world, "footprint-held");
  await begin(world, [ended.owner, held.owner]);
  for (const grant of [ended, held]) assert(await world.plane.mintConnectCredential(grant));
  const args = { holderHash: chatHolderHash("footprint holder"), read: [], post: [], ttlSec: 60 };
  const { authKv, jsm } = registryStores(world.registry), store = openChatAuthorityStore(authKv, jsm, world.account.space);
  let calls = 0, intent: Awaited<ReturnType<typeof openEnd>> | undefined;
  world.hold.beforeRelease = async subject => {
    assert.equal(subject.kind, "chat-session");
    if (++calls % 2 !== 0) return;
    intent = await openEnd(world, subject.owner, subject.owner === ended.owner ? 677 : 678);
    if (subject.owner === ended.owner) await intent.commit();
  };
  await assert.rejects(world.plane.openChatSession({ ...args, owner: ended.owner }), { outcome: "executed", code: "permission-denied" });
  assert.equal((await store.readHolder(ended.owner, args.holderHash))?.value.state, "retired");
  assert.equal((await store.readQuota(ended.owner))?.value.live.length ?? 0, 0);
  await assert.rejects(world.plane.openChatSession({ ...args, owner: held.owner }), { outcome: "unknown", name: "IssuanceFenced" });
  assert.equal(calls, 4);
  const pending = await store.readHolder(held.owner, args.holderHash);
  assert.equal(pending?.value.state, "provisioning");
  assert(intent);
  await intent.drop();
  world.hold.beforeRelease = undefined;
  const resumed = await world.plane.openChatSession({ ...args, owner: held.owner });
  assert.equal(resumed.lifecycleUid, pending?.value.lifecycleUid);
  assert.equal((await store.readHolder(held.owner, args.holderHash))?.value.state, "active");
}, { retires: true });

const http = withWorld(async world => {
  const grant = managed(world, ownerFor("limited"), "limited");
  await begin(world, [grant.owner]);
  const intent = await openEnd(world, grant.owner, 680);
  await withHttp(world, async routes => {
    for (const path of ["/exchange", "/public/exchange"]) {
      const request = { owner: grant.owner, actor: grant.actor, actorToken: grant.actorToken };
      for (let i = 0; i < 30; i++) {
        const reply = await routes.post(request, path);
        assert.equal(reply.headers.get("retry-after"), "2");
        assert.deepEqual(await assertHttp(reply, 503), { code: "FENCED", retryAfterSeconds: 2, error: "An access change is in progress. Try again in 2 seconds." });
      }
      await assertHttp(await routes.post({ ...request, actorToken: "wrong" }, path), 401);
    }
    await intent.commit();
    await delay(2_000);
    for (let i = 0; i < 29; i++) await assertHttp(await routes.post({ owner: grant.owner, actor: grant.actor, actorToken: grant.actorToken }), 401, /isn't a member/);
    await assertHttp(await routes.post({ owner: grant.owner, actor: grant.actor, actorToken: grant.actorToken }), 429);
  });
  const limiter = new ConnectLimiter({ actorPerMinute: 2, ownerPerMinute: 2 });
  for (let i = 0; i < 2; i++) { limiter.take(grant, 1); limiter.giveBack(grant, 1); }
  limiter.take(grant, 1);
  limiter.take(grant, 1);
  assert.throws(() => limiter.take(grant, 1));
});

const concurrent = withWorld(async world => {
  const subject = human(world, "concurrent"), other = human(world, "control");
  await begin(world, [subject.owner, other.owner]);
  let admissions = 0;
  let admitBoth!: () => void;
  const both = new Promise<void>(resolve => { admitBoth = resolve; });
  world.hold.afterAdmit = async () => { if (++admissions === 2) admitBoth(); await both; };
  let end: Promise<unknown> | undefined;
  world.hold.beforeRelease = async () => { await (end ??= openEnd(world, subject.owner, 690).then(intent => intent.commit())); };
  const outcomes = await Promise.allSettled([world.plane.mintConnectCredential(subject), world.plane.mintConnectCredential(subject)]);
  assert(outcomes.every(result => result.status === "rejected"));
  assert.equal((await root(world, subject.owner, subject.actor)).state, "revoked");
  world.hold.beforeRelease = undefined;
  assert(await world.plane.mintConnectCredential(other));
});

const cost = withWorld(async world => {
  const grant = human(world, "cost");
  await begin(world, [grant.owner]);
  const nc = world.tagged.inspector.nc;
  const report = async (count: number) => {
    const snapshot = await readPolicy(world.observer);
    assert(snapshot.status === "read");
    assert.equal(Object.values(snapshot.head.members).filter(interval => interval !== null).length, count);
    const before = nc.stats();
    const calls = world.checks.length;
    assert(await world.plane.mintConnectCredential(grant));
    const after = nc.stats();
    assert.equal(world.checks.length - calls, 2);
    console.log(`POLICY-RELEASE members=${count} requests=${after.outMsgs - before.outMsgs} bytes=${after.inBytes - before.inBytes + after.outBytes - before.outBytes}`);
  };
  const { person: initialMember } = await import("./_channel-tag-decision-fixture.js");
  await (await openEnd(world, initialMember.id, 699)).commit();
  await report(1);
  const { admitMember, admitMemberDocuments } = await import("../src/channel-tag-policy-head.js");
  for (let index = 0; index < 99; index++) {
    await write(world, (head, docs) => admitMember(head, docs, { person: key(index + 30), fresh: hex(700 + index) }, new Map()), admitMemberDocuments);
  }
  await report(100);
});

const callout = withWorld(async world => {
  const humanGrant = human(world, "callout"), other = human(world, "other");
  await begin(world, [humanGrant.owner, other.owner]);
  const credentialId = await world.plane.mintConnectCredential(humanGrant);
  const now = Math.floor(Date.now() / 1000);
  const token = (view?: UserTokenView): ValidatedUserToken => ({ owner: humanGrant.owner, space: world.account.space, exp: now + 60, ver: 1,
    scope: humanGrant.scope, credentialId, act: { owner: humanGrant.owner, actor: humanGrant.actor, scope: humanGrant.scope, view,
      lifecycleUid: humanGrant.lifecycleUid, credentialId, ...(view === "manager-caller" ? { managerInstanceId: mintLifecycleUid() } : {}) } });
  for (const view of [undefined, ...calloutViews]) await world.plane.authorizeConnect(token(view));
  const end = await openEnd(world, humanGrant.owner, 900);
  for (const view of [undefined, ...calloutViews]) await assert.rejects(world.plane.authorizeConnect(token(view)), IssuanceFenced);
  await end.drop();
  await world.plane.authorizeConnect(token());
  world.hold.beforeRelease = async () => { await (await openEnd(world, humanGrant.owner, 901)).commit(); };
  await assert.rejects(world.plane.recordIssuance({ token: token(), userNkey: newIdentity().id, connId: "policyrelease", iat: now, exp: now + 60,
    connection: { serverId: world.tagged.writer.nc.info!.server_id, cid: 91 } }), NotAMember);
  assert.equal((await root(world, humanGrant.owner, humanGrant.actor)).state, "active");
});

export async function withBrokerCallout(world: ReleaseWorld, run: (callout: {
  issue: (grant: Pick<Human, "owner" | "actor" | "lifecycleUid" | "scope">, credentialId: string) => Promise<string>;
  expired: (grant: Pick<Human, "owner" | "actor">) => Promise<string>;
  dial: (bearer: string) => ReturnType<typeof connect>;
  logs: string[];
}) => Promise<void>, { actorPerMinute = 2, ownerPerMinute = 8, responseDeadlineMs, permissionsFor }: {
  actorPerMinute?: number; ownerPerMinute?: number; responseDeadlineMs?: number; permissionsFor?: StartAuthCalloutOpts["permissionsFor"];
} = {}) {
  const { account } = world;
  const key = await generateSigningKey(), issuer = createUserTokenIssuer({ issuer: "policy-release-callout", key });
  const material = await loadCalloutAuth(account.store, account.space);
  assert(material);
  const nc = await connect({ servers: world.broker.servers, authenticator: credsAuthenticator(new TextEncoder().encode(material.calloutCreds)) });
  const limiter = new ConnectLimiter({ actorPerMinute, ownerPerMinute }), logs: string[] = [];
  const clients = new Set<Awaited<ReturnType<typeof connect>>>();
  const callout = startAuthCallout(nc as never, { space: account.space, xkeySeed: material.xkey.seed,
    authAccount: { pub: material.account.pub, signingSeed: material.account.signingSeed },
    dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! }, token: { issuer: issuer.issuer, key: issuer.localKeySet() },
    authorizeActor: world.plane.authorizeConnect, recordIssuance: world.plane.recordIssuance, connectLimiter: limiter, limits: { responseDeadlineMs },
    permissionsFor: permissionsFor ?? ((_token, nonce) => ({ pub: { allow: [`_INBOX_${nonce}.>`] }, sub: { allow: [`_INBOX_${nonce}.>`] } })), log: line => logs.push(line),
  });
  try {
    await nc.flush();
    const { standaloneConnectOpts } = await import("@cotal-ai/core");
    const expired = ({ owner, actor }: Pick<Human, "owner" | "actor">) => {
      const exp = Math.floor(Date.now() / 1000) - CLOCK_TOLERANCE_SEC - 1;
      return new SignJWT({ ver: USER_TOKEN_VER, act: { owner, actor } }).setProtectedHeader({ alg: "EdDSA", kid: key.kid })
        .setSubject(owner).setAudience(account.space).setIssuer(issuer.issuer).setIssuedAt(exp - 60).setNotBefore(exp - 60).setExpirationTime(exp).sign(key.privateKey);
    };
    await run({ logs, expired, issue: (grant, credentialId) => issuer.issue({ ...grant, space: account.space, credentialId }),
      async dial(bearer) {
        const client = await connect({ servers: world.broker.servers,
          ...standaloneConnectOpts({ bearer, sentinelCreds: account.sentinelCreds, tls: false }), reconnect: false });
        clients.add(client);
        void client.closed().then(() => clients.delete(client));
        return client;
      } });
  } finally {
    await Promise.all([...clients].map(client => client.close()));
    await callout.drain();
    await nc.close();
  }
}

const brokerLateCheck = withWorld(async world => {
  const grant = human(world, "released-before-intent"), other = human(world, "late-control");
  await begin(world, [grant.owner, other.owner]);
  await withBrokerCallout(world, async ({ dial, issue, logs }) => {
    const bearer = await issue(grant, await world.plane.mintConnectCredential(grant));
    const control = await issue(other, await world.plane.mintConnectCredential(other));
    world.checks.length = 0;
    world.hold.beforeRelease = async subject => {
      if (subject.owner !== grant.owner) return;
      assert.deepEqual(world.checks, [["admit", person(grant.owner)], ["release", person(grant.owner)]]);
      await openEnd(world, grant.owner, 919);
    };
    const before = await authImage(world);
    await assert.rejects(dial(bearer), /authorization/i);
    assert.equal(logs.filter(line => line.includes("FENCED retry-after 2s:")).length, 1);
    assert((await authImage(world)).last > before.last);
    const passed = await dial(control);
    try { await passed.flush(); } finally { await passed.close(); }
    assert.equal(logs.filter(line => line.includes("outcome=minted")).length, 1);
  });
});

const brokerCooldown = withWorld(async world => {
  const sibling = human(world, "connect", "sibling"), starter = human(world, "connect-starter");
  const grant = managed(world, sibling.owner, "connect", `${starter.owner}.${starter.actor}`);
  await begin(world, [grant.owner, starter.owner]);
  await withBrokerCallout(world, async ({ dial, expired, issue, logs }) => {
    assert.deepEqual(grant.stored.startChain, [entity(starter.owner)]);
    const bearer = await issue({ ...grant, scope: grant.stored.scope }, await world.plane.mintConnectCredential(grant));
    const siblingBearer = await issue(sibling, await world.plane.mintConnectCredential(sibling));
    const control = await dial(bearer); await control.close();
    const stale = await expired(grant);
    const staleReason = async () => {
      await assert.rejects(dial(stale), /authorization/i);
      return logs.at(-1)?.split(" reason=").at(-1);
    };
    const expiredCopy = await staleReason();
    assert.match(expiredCopy ?? "", /exp.*claim timestamp check failed/);
    await withHttp(world, async routes => {
      const request = { owner: grant.owner, actor: grant.actor, actorToken: grant.actorToken };
      const wrong = { ...request, actorToken: "wrong" };
      const wrongCopy = await assertHttp(await routes.post(wrong), 401, /unknown agent or wrong secret/);
      const end = await openEnd(world, starter.owner, 920);
      await assertHttp(await routes.post(request), 503);
      assert.deepEqual(await assertHttp(await routes.post(wrong), 401), wrongCopy);
      const first = world.documentReads(), started = Date.now();
      for (let i = 0; i < 200; i++) {
        await assert.rejects(dial(bearer), /authorization/i);
        if (i === 0) assert.equal(await staleReason(), expiredCopy);
      }
      const reads = world.documentReads() - first;
      assert.equal(logs.filter(line => line.includes("FENCED retry-after 2s:")).length, 200);
      assert(reads >= 1 && reads <= 1 + Math.floor((Date.now() - started) / 2_000), `${reads} policy reads for 200 connects`);
      const siblingConnected = await dial(siblingBearer);
      try { await siblingConnected.flush(); } finally { await siblingConnected.close(); }
      await end.drop();
    });
    await delay(2_000);
    const passed = await dial(bearer); await passed.close();
    assert.equal((await root(world, grant.owner, grant.actor)).state, "active");
  }, { actorPerMinute: 4 });
});

const brokerCallout = withWorld(async world => {
  const other = human(world, "control");
  await begin(world, [other.owner]);
  await withBrokerCallout(world, async ({ dial, issue, logs }) => {
    const helper = managed(world, other.owner, "stoptest");
    const id = await world.plane.mintConnectCredential(helper);
    const oldBearer = await issue({ ...helper, scope: helper.stored.scope }, id);
    const old: ValidatedUserToken = { owner: helper.owner, space: world.account.space, exp: Math.floor(Date.now() / 1000) + 60, ver: 1,
      scope: [], credentialId: id, act: { owner: helper.owner, actor: helper.actor, scope: [], lifecycleUid: helper.lifecycleUid, credentialId: id } };
    const dir = world.account.stateDir, legacy = ledgerAuthorizeConnect(dir, world.plane.links);
    const ordinary = async (re: RegExp) => {
      let expected: string | undefined;
      await assert.rejects(legacy(old), error => error instanceof Error && (expected = error.message, re.test(error.message)));
      await assert.rejects(world.plane.authorizeConnect(old), error => error instanceof Error && error.message === expected);
    };
    const removal = await openEnd(world, other.owner, 921);
    await assert.rejects(world.plane.authorizeConnect(old), IssuanceFenced);
    narrowManagedActor(dir, helper, helper.stored, { allowSubscribe: [] });
    assert.deepEqual(findManagedActor(dir, helper.owner, helper.actor)?.allowSubscribe, []);
    assert(revokeManagedActor(dir, helper.owner, helper.actor));
    assert.equal(findManagedActor(dir, helper.owner, helper.actor), undefined);
    await ordinary(/not.*granted/);
    assert.equal((await world.plane.retireManagedLifecycle(helper)).retired, true);
    assert.equal((await readLifecycleHeadForOperation(world.registry, helper.owner, helper.actor))?.mapping.state, "retired");
    managed(world, helper.owner, helper.actor);
    await ordinary(/not the actor's current incarnation/);
    for (let i = 0; i < 3; i++) await assert.rejects(dial(oldBearer), /authorization/i);
    assert(logs.some(line => line.includes("RATE_LIMITED") && line.includes("stoptest")));
    assert.equal(logs.filter(line => line.includes("stoptest") && line.includes("current incarnation")).length, 2);
    await removal.drop();
  });
}, { retires: true });

/** An enrollment that a registered Manager of `grant` asks for, over a gate written for it. */
async function managerEnrollment(world: ReleaseWorld, grant: Human, child: string) {
  const { space, auth } = world.account, kv = await new Kvm(world.tagged.writer.nc).open(epAuthBucket(space));
  const instanceId = mintLifecycleUid(), managerLifecycleUid = mintLifecycleUid();
  const identities = { supervisor: { id: newIdentity().id }, executor: { id: newIdentity().id }, serve: { id: newIdentity().id },
    goalWriter: { id: newIdentity().id }, sessionLedger: { id: newIdentity().id } };
  const current = { registrationRevision: 9, processEpoch: 4 };
  await kv.put(epgateKey("manager", instanceId), new TextEncoder().encode(JSON.stringify({ ...current, state: "open", generation: 1,
    nameAuthorityRevision: 0, principal: `${grant.owner}.${remoteManagerActors(instanceId).serve}` })));
  const binding = { space, actor: grant.actor, instanceId, managerLifecycleUid, identities };
  const request: RemoteManagedAgentEnrollmentRequest = { v: 1, kind: "manager-managed-agent-enrollment", ...binding,
    requestId: `enroll${mintLifecycleUid()}`, registrationProof: remoteManagerCurrentRegistrationProof(auth.account.signingSeed!, grant.owner, binding, current),
    serveEpoch: current.processEpoch, target: { actor: child, tokenHash: newActorToken().tokenHash, subscribe: [], allowSubscribe: [], allowPublish: [] } };
  return { owner: grant.owner, scope: ["supervise"], request };
}

const managerRoute = withWorld(async world => {
  const member = human(world, "runs-manager"), ended = human(world, "ran-manager"), late = human(world, "ends-meanwhile"), held = human(world, "changes-now");
  await begin(world, [member, ended, late, held].map(({ owner }) => owner));
  const { space, accountPublicKey } = world.account;
  const denied = await managerEnrollment(world, ended, "deniedroute"), allowed = await managerEnrollment(world, member, "allowedroute"), fenced = await managerEnrollment(world, held, "fencedroute");
  const prepare = (actor: string): RemoteManagerAuthorityRequest => remoteManagerClient.remoteManagerAuthorityRequest({ v: 1, space, instanceId: mintLifecycleUid(), lifecycleUid: mintLifecycleUid(),
    identities: { supervisor: newIdentity(), executor: newIdentity(), serve: newIdentity(), goalWriter: newIdentity(), sessionLedger: newIdentity() } }, actor, "prepare");
  const gate = async ({ instanceId }: RemoteManagerAuthorityRequest) => (await registryStores(world.registry).authKv.get(epgateKey("manager", instanceId)))?.operation;
  await (await openEnd(world, ended.owner, 940)).commit();
  const change = await openEnd(world, held.owner, 941);
  await withHttp(world, async routes => {
    /** One request, what it answered and which looks at the policy it made. */
    const answered = async (response: Promise<Response>) => {
      world.checks.length = 0;
      const reply = await response, body = await reply.json() as Record<string, unknown>;
      return { status: reply.status, body, retryAfter: reply.headers.get("retry-after"), looks: world.checks.map(([phase, subject]) => `${phase} ${subject.kind} ${subject.owner}`) };
    };
    const ask = async (grant: Human, request: object) => answered(routes.post({ idpToken: await routes.proof(grant.name), request }, "/manager-service-authority"));
    const verify = (owner: string, request: object, more: object = {}) => answered(routes.post({ owner, request, ...more }, "/verify-enrollment"));
    const admit = ({ owner }: Human) => `admit person ${owner}`, release = ({ owner }: Human) => `release person ${owner}`;
    const fence = { error: "An access change is in progress. Try again in 2 seconds.", code: "unavailable", retryAfterSeconds: 2 };

    // A member's Manager is let through, and both looks name the person.
    const first = prepare(member.actor), through = await ask(member, first);
    assert.deepEqual([through.status, Object.keys(through.body.credentials as object), through.looks], [200, ["supervisor", "executor"], [admit(member), release(member)]]);
    assert.equal(await gate(first), "PUT");
    const checked = await verify(member.owner, allowed.request);
    assert.deepEqual([checked.status, checked.body.authorized, checked.looks[0], checked.looks.at(-1)], [200, true, admit(member), release(member)]);

    // An ended membership stops every request that can hand something out before anything is read for it or written.
    const source = readFileSync(new URL("../src/service-manager-routes.ts", import.meta.url), "utf8");
    const dispatcher = source.slice(source.indexOf("async function dispatchForPerson("), source.indexOf("const INTERACTIVE_RETIRE_KEYS"));
    const kinds = [...new Set([...dispatcher.matchAll(/request\.kind === "([^"]+)"/g)].map(([, kind]) => kind!))];
    assert.equal(kinds.length, 18);
    const ending = ["manager-run-cancel", "manager-run-revoke", "manager-managed-agent-prepare-retirement"], others = kinds.filter(kind => !ending.includes(kind));
    assert.equal(others.length, 15);
    const before = await authImage(world);
    for (const request of [prepare(ended.actor), ...others.map(kind => ({ kind, actor: ended.actor })), { kind: "no-such-kind", actor: ended.actor },
      ...["reconcile-registration", "no-such-operation"].map(operation => ({ kind: "manager-service-maintenance", operation, actor: ended.actor }))])
      assert.deepEqual(await ask(ended, request), { status: 403, body: { error: "This account isn't a member of this space." }, retryAfter: null, looks: [admit(ended)] });
    for (const kind of ["manager-managed-agent-enrollment", "manager-managed-agent-runtime-create", "manager-managed-agent-runtime-status"])
      assert.deepEqual(await verify(ended.owner, { ...denied.request, kind }), { status: 403, body: { error: "This account isn't a member of this space." }, retryAfter: null, looks: [admit(ended)] });
    const commit = await verify(ended.owner, denied.request, { commit: { lifecycleUid: mintLifecycleUid() } });
    assert.deepEqual([commit.status, commit.body.code, (commit.body.state as { rowWritten: boolean }).rowWritten], [403, "permission-denied", false]);
    assert.equal(routes.failures.length, 19);

    // An open change answers "try again" before the work and spends no refusal budget.
    const waiting = await ask(held, prepare(held.actor));
    assert.deepEqual(waiting, { status: 503, body: { ...fence, outcome: "not-executed" }, retryAfter: "2", looks: [admit(held)] });
    assert.deepEqual(await verify(held.owner, fenced.request), { status: 503, body: { error: fence.error }, retryAfter: null, looks: [admit(held)] });
    assert.equal(routes.failures.length, 19);

    // A request that only ends something waits neither for that change nor for a readable policy: each one reaches its own handler.
    const uid = mintLifecycleUid(), { actor, instanceId } = fenced.request;
    const retirement = { ...fenced.request, kind: "manager-managed-agent-prepare-retirement", target: { owner: held.owner, actor: "fencedroute", lifecycleUid: uid }, opId: managedRetirementOpId(uid) };
    const reached: [object, RegExp][] = [
      [{ kind: "manager-run-cancel", actor, instanceId }, /^manager run cancel request must carry/],
      [{ kind: "manager-run-revoke", actor, instanceId }, /^manager run revoke request must carry/],
      [{ kind: "manager-managed-agent-prepare-retirement", actor, instanceId }, /^managed agent prepare-retirement request must carry/],
      [{ kind: "manager-service-maintenance", operation: "evict-family-principal", actor, instanceId }, /^manager-service maintenance request must carry/],
    ];
    for (const unreadable of [false, true]) {
      world.hold.unreadable = unreadable;
      if (unreadable) await change.drop();
      for (const [request, own] of reached) {
        const { status, body, looks } = await ask(held, request);
        assert.deepEqual([status, looks], [403, []]);
        assert.match(String(body.error), own);
      }
      const prepared = await verify(held.owner, retirement);
      assert.deepEqual([prepared.status, prepared.body.authorized, prepared.body.actor, prepared.looks], [200, true, "fencedroute", []]);
      assert.deepEqual(await ask(held, prepare(held.actor)), waiting);
    }
    world.hold.unreadable = undefined;
    assert.equal(routes.failures.length, 27);
    assert.deepEqual(await authImage(world), before);
    assert.equal((await ask(held, prepare(held.actor))).status, 200);

    // What changes while the work runs keeps the answer back.
    const during = prepare(member.actor);
    let open: Awaited<ReturnType<typeof openEnd>> | undefined;
    world.hold.beforeRelease = async () => { open = await openEnd(world, member.owner, 942); };
    assert.deepEqual(await ask(member, during), { status: 503, body: { ...fence, outcome: "unknown" }, retryAfter: "2", looks: [admit(member), release(member)] });
    assert.equal(await gate(during), "PUT");
    world.hold.beforeRelease = undefined;
    assert(open);
    await open.drop();
    assert.equal((await ask(member, during)).status, 200);
    const last = prepare(late.actor);
    world.hold.beforeRelease = async () => { await (await openEnd(world, late.owner, 943)).commit(); };
    assert.deepEqual(await ask(late, last), { status: 403, body: { error: "This account isn't a member of this space." }, retryAfter: null, looks: [admit(late), release(late)] });
    world.hold.beforeRelease = undefined;
    assert.equal(await gate(last), "PUT");
  });

  // The platform's own Manager has no person: it doesn't come through this route, and nothing is asked for it.
  const owner = platformControlOwner("fixture-account-secret".padEnd(32, "s"), space, accountPublicKey), request = prepare("cli");
  world.checks.length = 0;
  const material = await world.plane.issueManagerServiceAuthority({ holder: "platform", owner, request, assignment: { v: 1, space, accountPublicKey, instanceId: request.instanceId,
    lifecycleUid: request.managerLifecycleUid, assignmentRevision: 1, state: "assigned" } });
  assert.deepEqual([material.owner, Object.keys(material.credentials), world.checks], [owner, ["supervisor", "executor"], []]);
});

const crossedByEnd = withWorld(async world => {
  const leaver = human(world, "leaves-meanwhile"), space = world.account.space, { auth } = world.account;
  const dataAccount = { pub: world.account.accountPublicKey, signingSeed: auth.account.signingSeed! };
  const state = { v: 1 as const, space, instanceId: mintLifecycleUid(), lifecycleUid: mintLifecycleUid(),
    identities: { supervisor: newIdentity(), executor: newIdentity(), serve: newIdentity(), goalWriter: newIdentity(), sessionLedger: newIdentity() } };
  const { name: _name, interactive: _interactive, ...row } = leaver;
  const refused: string[] = [];
  const end = () => endOwnManagers({ space, server: world.broker.servers, dataAccount, log: () => {}, owner: leaver.owner,
    revokeAtBroker: async keys => { refused.push(...keys.map(({ key }) => key)); } });
  await withHttp(world, async routes => {
    const ask = async () => {
      const reply = await routes.post({ idpToken: await routes.proof(leaver.name), request: remoteManagerClient.remoteManagerAuthorityRequest(state, leaver.actor, "prepare") }, "/manager-service-authority");
      return { status: reply.status, body: await reply.json() as { error?: string; credentials?: object } };
    };
    // The person loses the grant and the whole end runs after the request was let in and before its first write.
    world.hold.beforeWork = async () => {
      assert(revokeActor(world.account.stateDir, leaver.owner, leaver.actor));
      assert.deepEqual([(await end()).instances, refused], [[], []]);
    };
    const crossed = await ask();
    world.hold.beforeWork = undefined;
    assert.deepEqual([crossed.status, crossed.body.credentials], [403, undefined]);
    assert.match(crossed.body.error ?? "", /not.*granted/);
    // What that request wrote belongs to the person: the repeat retires it and refuses its keys.
    assert.deepEqual((await end()).instances, [state.instanceId]);
    assert.deepEqual([...refused].sort(), [state.identities.supervisor.id, state.identities.executor.id].sort());

    // A grant that was taken away and given again meanwhile isn't the one the request was let in with.
    grantActor(world.account.stateDir, row);
    Object.assign(state, { instanceId: mintLifecycleUid(), lifecycleUid: mintLifecycleUid() });
    world.hold.beforeWork = async () => {
      assert(revokeActor(world.account.stateDir, leaver.owner, leaver.actor));
      grantActor(world.account.stateDir, { ...row, lifecycleUid: mintLifecycleUid() });
    };
    const replaced = await ask();
    world.hold.beforeWork = undefined;
    assert.deepEqual([replaced.status, replaced.body.credentials], [403, undefined]);
    assert.match(replaced.body.error ?? "", /was replaced while this request ran/);
    const through = await ask();
    assert.deepEqual([through.status, Object.keys(through.body.credentials ?? {})], [200, ["supervisor", "executor"]]);
  });
}, { inject: false, retires: true });

const managedAdmission = withWorld(async world => {
  const member = human(world, "manager-owner"), ended = human(world, "manager-ended");
  await begin(world, [member.owner, ended.owner]);
  const space = world.account.space, { stateDir, auth } = world.account;
  const enroll = (grant: Human, child: string) => managerEnrollment(world, grant, child);
  // An end that is committed after the last look and before the write: the row stands, and its agent gets nothing.
  const crossing = human(world, "manager-crossed");
  await write(world, (head, docs) => admitMember(head, docs, { person: crossing.owner, fresh: hex(420) }, new Map()), admitMemberDocuments);
  const crossed = await enroll(crossing, "crossedhelper");
  world.hold.afterAdmit = async subject => {
    if (subject.kind !== "new-agent") return;
    world.hold.afterAdmit = undefined;
    await (await openEnd(world, crossing.owner, 929)).commit();
  };
  const { material } = await world.plane.enrollManagedAgent({ ...crossed, sentinelCreds: world.account.sentinelCreds, agentBearerExchangeUrl: "http://127.0.0.1/exchange" });
  assert.equal(world.hold.afterAdmit, undefined);
  assert.equal(findManagedActor(stateDir, crossing.owner, "crossedhelper")?.lifecycleUid, material.lifecycleUid);
  await assert.rejects(world.plane.mintConnectCredential({ owner: crossing.owner, actor: "crossedhelper", lifecycleUid: material.lifecycleUid }), NotAMember);
  assert(revokeManagedActor(stateDir, crossing.owner, "crossedhelper"));
  const denied = await enroll(ended, "denied"), allowed = await enroll(member, "allowed");
  await (await openEnd(world, ended.owner, 930)).commit();
  const before = await authImage(world);
  await assert.rejects(world.plane.verifyManagedAgentEnrollment(denied), NotAMember);
  await assert.rejects(world.plane.enrollManagedAgent({ ...denied, sentinelCreds: world.account.sentinelCreds, agentBearerExchangeUrl: "http://127.0.0.1/exchange" }), NotAMember);
  await assert.rejects(world.plane.commitManagedAgentEnrollment({ ...denied, proposed: { lifecycleUid: mintLifecycleUid() } }),
    error => error instanceof AttestedWriteRefusal && error.code === "permission-denied" && !error.state.rowWritten && !error.state.uidClaimed);
  assert.equal(findManagedActor(stateDir, ended.owner, "denied"), undefined);
  assert.deepEqual(await authImage(world), before);
  const checked = await world.plane.verifyManagedAgentEnrollment(allowed);
  assert.equal(checked.parent, `${member.owner}.${member.actor}`);
  const starter = managed(world, member.owner, "unlinkedmanager", `${member.owner}.${member.actor}`);
  const throughAgent = await enroll({ ...member, actor: starter.actor }, "unknownstarters");
  const beforeUnknown = await authImage(world);
  await assert.rejects(world.plane.verifyManagedAgentEnrollment(throughAgent), StartersUnknown);
  await assert.rejects(world.plane.enrollManagedAgent({ ...throughAgent, sentinelCreds: world.account.sentinelCreds, agentBearerExchangeUrl: "http://127.0.0.1/exchange" }), StartersUnknown);
  assert.equal(findManagedActor(stateDir, member.owner, throughAgent.request.target.actor), undefined);
  assert.deepEqual(await authImage(world), beforeUnknown);

  for (const [index, changed] of [false, true].entries()) {
    const fencedStart = await enroll(member, `fencedstart${index}`);
    const expiresAt = Math.floor(Date.now() / 1000) + 600;
    const caller = { owner: member.owner, actor: `note${index}`, uid: mintLifecycleUid(), generation: mintGeneration(expiresAt) };
    const grant = { owner: caller.owner, actor: caller.actor, lifecycleUid: caller.uid, scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"] };
    grantActor(stateDir, grant);
    const pinned = captureGrantOccurrence(stateDir, caller);
    assert(pinned);
    recordParentAdmission(stateDir, space, "generation", generationKey(caller), { ...pinned, ceiling: grantCeiling(grant) });
    const served = epRequestSubject(space, { route: { mode: "inst", instanceId: fencedStart.request.instanceId }, endpoint: "manager", command: "spawn",
      caller, nonce: mintLifecycleUid() });
    await withIssuerSession({ servers: world.broker.servers, space, auth, tls: false }, async session => {
      const prepared = await session.store.stage({ version: 1, ref: { space, ...caller }, expiresAt,
        sources: [actorLedgerSource(space, caller.owner, caller.actor, caller.uid)], permissions: importNativeSubjectPermissions({ pub: { allow: [served] } }) });
      await session.store.release(prepared, async () => {});
    });
    const spawner = { parent: `${caller.owner}.${caller.actor}`, proof: { caller, occurrence: { kind: "issued-spawn" as const, subject: served } } };
    const hosted = { ...fencedStart, request: { ...fencedStart.request, spawn: { served }, target: { ...fencedStart.request.target, allowPublish: ["general"] } } };
    world.tagged.writer.nc.publish(served);
    await world.tagged.writer.nc.flush();
    await world.plane.verifyManagedAgentEnrollment(hosted);
    assert.deepEqual(readParentAdmission(stateDir, space, "spawn", served)?.grantOccurrence, pinned.grantOccurrence);
    assert(recordedParentProof(stateDir, space, spawner));
    const notes = () => readdirSync(join(stateDir, "parent-evidence")).sort();
    const beforeFence = await authImage(world), beforeNotes = notes();
    let hold: Awaited<ReturnType<typeof openEnd>> | undefined;
    world.hold.afterAdmit = async subject => { if (subject.kind === "person") hold = await openEnd(world, member.owner, 932 + index); };
    await assert.rejects(world.plane.verifyManagedAgentEnrollment(hosted), { code: "unavailable", message: "An access change is in progress. Start the agent again in a moment." });
    assert(hold);
    await hold.drop();
    world.hold.afterAdmit = undefined;
    assert.equal(findManagedActor(stateDir, member.owner, hosted.request.target.actor), undefined);
    assert.deepEqual(await authImage(world), beforeFence);
    assert.deepEqual(notes(), beforeNotes);
    const run = () => world.plane.enrollManagedAgent({ ...hosted, sentinelCreds: world.account.sentinelCreds, agentBearerExchangeUrl: "http://127.0.0.1/exchange" });
    if (changed) {
      grantActor(stateDir, { ...grant, allowPublish: [] });
      assert.notEqual(captureGrantOccurrence(stateDir, caller)?.grantOccurrence, pinned.grantOccurrence);
      assert.equal(recordedParentProof(stateDir, space, spawner), undefined);
      await assert.rejects(run(), /exceed|delegate|publish/);
      assert.equal(findManagedActor(stateDir, member.owner, hosted.request.target.actor), undefined);
    } else {
      assert(recordedParentProof(stateDir, space, spawner));
      assert.equal((await world.plane.verifyManagedAgentEnrollment(hosted)).parent, spawner.parent);
      const landed = await run();
      const row = findManagedActor(stateDir, member.owner, hosted.request.target.actor);
      assert.equal(row?.lifecycleUid, landed.material.lifecycleUid);
      assert.equal(row?.originalDelegation?.parent.grantOccurrence, pinned.grantOccurrence);
    }
  }
  const enrollAllowed = () => world.plane.enrollManagedAgent({ ...allowed, sentinelCreds: world.account.sentinelCreds, agentBearerExchangeUrl: "http://127.0.0.1/exchange" });
  const live = await enrollAllowed();
  const standing = findManagedActor(stateDir, member.owner, "allowed");
  assert.deepEqual(standing?.startChain, [entity(member.owner)]);
  const checks = world.checks.length;
  assert.deepEqual(await enrollAllowed(), live);
  assert.deepEqual(world.checks.slice(checks), [["admit", person(member.owner)]]);
  await (await openEnd(world, member.owner, 931)).commit();
  const after = await authImage(world);
  await assert.rejects(enrollAllowed(), NotAMember);
  assert.deepEqual(findManagedActor(stateDir, member.owner, "allowed"), standing);
  assert.deepEqual(await authImage(world), after);
});

const grantCeiling = ({ scope, allowSubscribe, allowPublish }: { scope: string[]; allowSubscribe: string[]; allowPublish: string[] }) =>
  ({ scope, allowSubscribe, allowPublish });

const replica = withWorld(async world => {
  const { account, broker } = world, grant = human(world, "replica"), control = human(world, "replica-control");
  await begin(world, [grant.owner, control.owner]);
  const replicaDir = userAuthStateDir(account.stateDir, account.space);
  mkdirSync(dirname(replicaDir), { recursive: true });
  for (const { name: _name, interactive: _interactive, ...row } of [grant, control]) grantActor(replicaDir, row);
  const issuer = await loadIssuer(account.store, account.space);
  assert(issuer);
  const bearer = async (row: Human) => issuer.issue({ ...row, space: account.space, credentialId: await world.plane.mintConnectCredential(row) });
  const [blockedToken, controlToken] = await Promise.all([bearer(grant), bearer(control)]);
  const logs: string[] = [];
  const lane = await openCalloutLaneInternal({ server: broker.servers, space: account.space, root: account.stateDir, secrets: account.store,
    log: line => logs.push(line) }, undefined, world.policy);
  try {
    const { standaloneConnectOpts } = await import("@cotal-ai/core");
    const dial = (bearer: string) => connect({ servers: broker.servers, ...standaloneConnectOpts({ bearer, sentinelCreds: account.sentinelCreds, tls: false }), reconnect: false });
    const end = await openEnd(world, grant.owner, 940);
    await assert.rejects(dial(blockedToken), /authorization/i);
    assert(logs.some(line => line.includes("FENCED retry-after 2s:")));
    const pass = await dial(controlToken);
    await pass.close();
    await end.drop();
    await delay(2_000);
    const again = await dial(blockedToken);
    await again.close();
  } finally { await lane.close(); }
});

const besideWrites = withWorld(async world => {
  const grant = human(world, "reader"), other = human(world, "unrelated");
  await begin(world, [grant.owner, other.owner]);
  const { log } = world.observer, { manager } = log, { streams } = manager, { witness } = world.tagged.placementAuthority;
  // An unrelated change is written inside a read of the log: after its first look and before its first record.
  let looks = 0, writes = 0, first = false, writing = false, n = 700;
  const info: typeof streams.info = name => { if (!writing) first = true; return streams.info(name); };
  const getMessage: typeof streams.getMessage = async (name, query) => {
    if (!writing && first && name === log.stream) {
      first = false; looks++;
      if (writes > 0) {
        writes--; writing = true;
        try { await (await openEnd(world, other.owner, n++)).drop(); } finally { writing = false; }
      }
    }
    return streams.getMessage(name, query);
  };
  log.manager = Object.create(manager, { streams: { value: Object.create(streams, { info: { value: info }, getMessage: { value: getMessage } }) } });
  try {
    writes = 2;
    assert(await world.plane.mintConnectCredential(grant));
    assert.equal(writes, 0);
    assert(looks >= 4, "two reads were repeated");
    // A log that moves under every look is not read for ever.
    looks = 0; writes = 9;
    await assert.rejects(world.live.release(person(grant.owner)), IssuanceFenced);
    assert.deepEqual([looks, writes], [8, 1]);
    // Any other reason is not read again.
    looks = 0; writes = 0; witness.refuseReads = true;
    try { await assert.rejects(world.live.release(person(grant.owner)), IssuanceFenced); } finally { witness.refuseReads = false; }
    assert.equal(looks, 1);
    await world.live.release(person(grant.owner));
    looks = 0; world.tagged.placementAuthority.advanceEpoch();
    await assert.rejects(world.live.release(person(grant.owner)), IssuanceFenced);
    assert.equal(looks, 0);
  } finally { log.manager = manager; }
});

export const policyReleaseCells: readonly [string, ReleaseCell][] = [
  ["2: unattached policy does not run for exchange or view paths", withWorld(world => exchangeMatrix(world, 2), { inject: false })],
  ["3: late end revokes only the root staged for this exchange", withWorld(world => exchangeMatrix(world, 3))],
  ["4: early end leaves the auth stream byte for byte unchanged", withWorld(world => exchangeMatrix(world, 4))],
  ["1: exchange and view census", list],
  ["5: unrecorded and ended refuse alike; before step 1 issuance proceeds", membership],
  ["6: a late intent keeps the staged stamp for a successful retry", retry],
  ["7: reach, a starter and a lifecycle obligation fence only the affected subject", byKind],
  ["8: missing starter chains yield the refusal appropriate to the head", missingChain],
  ["9: outside-reach issuance remains visible unless the plan alters its owner", outsideReach],
  ["10: unreadable documents and an unavailable read release and revoke nothing", unreadable],
  ["a sign-in goes through while an unrelated change is written, and only a moved log is read again", besideWrites],
  ["11: a late refusal finds a committed renewal audit and revokes the replacement", renewal],
  ["12: chat rolls back a refusal and a fenced holder resumes the same session", chat],
  ["12: chat on a virgin parent checks both roots and rolls back only the reservation", chatWithNewParent],
  ["damaged membership fences while an ended one refuses", damagedMembership],
  ["chat checks again after the footprint; an end rolls back and a fence lets the holder resume", chatAfterFootprint],
  ["13: both HTTP faces give retry metadata without spending the refusal budget", http],
  ["14: concurrent exchanges cannot release a root across an end", concurrent],
  ["15: request and byte cost at one and one hundred members", cost],
  ["callout: all ordinary views reach the admission check; late refusal keeps the prior root", callout],
  ["callout: stopped and old bearers keep their ordinary refusals and spend connects", brokerCallout],
  ["callout: an intent between admission and release refuses an already issued bearer", brokerLateCheck],
  ["callout: 200 fenced connects read policy at most once per cooldown without holding a sibling", brokerCooldown],
  ["replica: the same policy seam fences one owner and leaves another connecting", replica],
  ["17: native service custody skips the ordinary policy even when it refuses everyone", withWorld(checkServiceCustody)],
  ["18: managed-admission refusals add nothing to the observed note; a stale note grants no access", managedAdmission],
  ["19: the Manager's route asks about its person before the work and before the answer; a request that only ends something waits for nothing, and the platform's own Manager is outside", managerRoute],
  ["20: a Manager's request that an end of its person overtakes hands nothing out, and the repeat retires what it wrote", crossedByEnd],
];
