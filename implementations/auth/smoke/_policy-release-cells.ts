import assert from "node:assert/strict";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { actorLedgerSource, epAuthBucket, epgateKey, epRequestSubject, importNativeSubjectPermissions, mintGeneration, mintLifecycleUid, newIdentity,
  remoteManagerActors, withIssuerSession, type RemoteManagedAgentEnrollmentRequest } from "@cotal-ai/core";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { userAuthStateDir } from "@cotal-ai/workspace";
import { readPolicy } from "../src/policy-head-write.js";
import { changeKey, closeKey, dropAttempt, endKey, extendEnd, extendEndDocuments, installIntent, installIntentDocuments, policyOf, reserveChange } from "../src/channel-tag-policy-head.js";
import { logTime } from "../src/channel-tag-log-broker.js";
import { policyDocumentName } from "../src/policy-change-document.js";
import { chatHolderHash } from "../src/chat-session-authority.js";
import { openChatAuthorityStore } from "../src/chat-session-store.js";
import { credRowKey, parseLedgerRow } from "../src/credential-ledger.js";
import { ConnectLimiter } from "../src/connect-limit.js";
import { startAuthCallout } from "../src/callout.js";
import { openCalloutLaneInternal } from "../src/callout-lane.js";
import { AttestedWriteRefusal } from "../src/managed-attested-write.js";
import { recordedParentProof } from "../src/managed-hosted-admission.js";
import { captureGrantOccurrence, generationKey, readParentAdmission, recordParentAdmission } from "../src/managed-parent-admission.js";
import { findManagedActor, grantActor, ledgerAuthorizeConnect, narrowManagedActor, newActorToken, revokeManagedActor } from "../src/ledger.js";
import { createUserTokenIssuer, generateSigningKey } from "../src/issuer.js";
import { readLifecycleHeadForOperation, registryStores } from "../src/lifecycle-registry.js";
import { IssuanceFenced, NotAMember, StartersUnknown } from "../src/release-policy.js";
import { remoteManagerCurrentRegistrationProof } from "../src/retained-manager-validation.js";
import { readRenewalAudit } from "../src/root-renewal-audit.js";
import { loadCalloutAuth, loadIssuer } from "../src/store.js";
import { checkServiceCustody } from "./_policy-release-service.js";
import { USER_TOKEN_VIEWS, type UserTokenView, type ValidatedUserToken } from "../src/token.js";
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
  const commit = await preparePolicyCut(world, 621, { obligations: [{ principal: unresolved, lifecycle: child.lifecycleUid, superseded: [`sha256-${hex(1, 64)}`], replace: false, readSteps: true }] });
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

const brokerCallout = withWorld(async world => {
  const account = world.account, grant = human(world, "connect"), other = human(world, "control");
  await begin(world, [grant.owner, other.owner]);
  const issuer = createUserTokenIssuer({ issuer: "policy-release-callout", key: await generateSigningKey() });
  const credentialId = await world.plane.mintConnectCredential(grant);
  const bearer = await issuer.issue({ ...grant, space: account.space, credentialId });
  const material = await loadCalloutAuth(account.store, account.space);
  assert(material);
  const nc = await connect({ servers: world.broker.servers, authenticator: credsAuthenticator(new TextEncoder().encode(material.calloutCreds)) });
  const limiter = new ConnectLimiter({ actorPerMinute: 2, ownerPerMinute: 2 }), logs: string[] = [];
  const callout = startAuthCallout(nc as never, { space: account.space, xkeySeed: material.xkey.seed,
    authAccount: { pub: material.account.pub, signingSeed: material.account.signingSeed },
    dataAccount: { pub: account.accountPublicKey, signingSeed: account.auth.account.signingSeed! }, token: { issuer: issuer.issuer, key: issuer.localKeySet() },
    authorizeActor: world.plane.authorizeConnect, recordIssuance: world.plane.recordIssuance, connectLimiter: limiter,
    permissionsFor: (_token, nonce) => ({ pub: { allow: [`_INBOX_${nonce}.>`] }, sub: { allow: [`_INBOX_${nonce}.>`] } }), log: line => logs.push(line),
  });
  try {
    await nc.flush();
    const { standaloneConnectOpts } = await import("@cotal-ai/core");
    const dial = () => connect({ servers: world.broker.servers, ...standaloneConnectOpts({ bearer, sentinelCreds: account.sentinelCreds, tls: false }), reconnect: false });
    const end = await openEnd(world, grant.owner, 920);
    for (let i = 0; i < 2; i++) await assert.rejects(dial(), /authorization/i);
    assert.equal(logs.filter(line => line.includes("FENCED retry-after 2s:")).length, 2);
    await end.drop();
    const passed = await dial(); await passed.close();
    assert.equal((await root(world, grant.owner, grant.actor)).state, "active");

    const helper = managed(world, other.owner, "stoptest");
    const id = await world.plane.mintConnectCredential(helper);
    const oldBearer = await issuer.issue({ owner: helper.owner, actor: helper.actor, space: account.space, lifecycleUid: helper.lifecycleUid, credentialId: id });
    const old: ValidatedUserToken = { owner: helper.owner, space: account.space, exp: Math.floor(Date.now() / 1000) + 60, ver: 1,
      scope: [], credentialId: id, act: { owner: helper.owner, actor: helper.actor, scope: [], lifecycleUid: helper.lifecycleUid, credentialId: id } };
    const legacy = ledgerAuthorizeConnect(account.stateDir, world.plane.links);
    const ordinary = async (re: RegExp) => {
      let expected: string | undefined;
      await assert.rejects(legacy(old), error => error instanceof Error && (expected = error.message, re.test(error.message)));
      await assert.rejects(world.plane.authorizeConnect(old), error => error instanceof Error && error.message === expected);
    };
    const removal = await openEnd(world, other.owner, 921);
    await assert.rejects(world.plane.authorizeConnect(old), IssuanceFenced);
    narrowManagedActor(account.stateDir, helper, helper.stored, { allowSubscribe: [] });
    assert.deepEqual(findManagedActor(account.stateDir, helper.owner, helper.actor)?.allowSubscribe, []);
    assert(revokeManagedActor(account.stateDir, helper.owner, helper.actor));
    assert.equal(findManagedActor(account.stateDir, helper.owner, helper.actor), undefined);
    await ordinary(/not.*granted/);
    assert.equal((await world.plane.retireManagedLifecycle(helper)).retired, true);
    assert.equal((await readLifecycleHeadForOperation(world.registry, helper.owner, helper.actor))?.mapping.state, "retired");
    managed(world, helper.owner, helper.actor);
    await ordinary(/not the actor's current incarnation/);
    const dialOld = () => connect({ servers: world.broker.servers, ...standaloneConnectOpts({ bearer: oldBearer, sentinelCreds: account.sentinelCreds, tls: false }), reconnect: false });
    for (let i = 0; i < 3; i++) await assert.rejects(dialOld(), /authorization/i);
    assert(logs.some(line => line.includes("RATE_LIMITED") && line.includes("stoptest")));
    assert.equal(logs.filter(line => line.includes("stoptest") && line.includes("current incarnation")).length, 2);
    await removal.drop();
  } finally { await callout.drain(); await nc.close(); }
}, { retires: true });

const managedAdmission = withWorld(async world => {
  const member = human(world, "manager-owner"), ended = human(world, "manager-ended");
  await begin(world, [member.owner, ended.owner]);
  const space = world.account.space, { stateDir, auth } = world.account;
  const kv = await new Kvm(world.tagged.writer.nc).open(epAuthBucket(space));
  const enroll = async (grant: Human, child: string) => {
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
  };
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
    const again = await dial(blockedToken);
    await again.close();
  } finally { await lane.close(); }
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
  ["11: a late refusal finds a committed renewal audit and revokes the replacement", renewal],
  ["12: chat rolls back a refusal and a fenced holder resumes the same session", chat],
  ["12: chat on a virgin parent checks both roots and rolls back only the reservation", chatWithNewParent],
  ["13: both HTTP faces give retry metadata without spending the refusal budget", http],
  ["14: concurrent exchanges cannot release a root across an end", concurrent],
  ["15: request and byte cost at one and one hundred members", cost],
  ["callout: all ordinary views reach the admission check; late refusal keeps the prior root", callout],
  ["callout: a signed fence returns both connects and allows a retry", brokerCallout],
  ["replica: the same policy seam fences one owner and leaves another connecting", replica],
  ["17: native service custody skips the ordinary policy even when it refuses everyone", withWorld(checkServiceCustody)],
  ["18: managed-admission refusals add nothing to the observed note; a stale note grants no access", managedAdmission],
];
