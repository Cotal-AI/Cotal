import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { connect } from "@nats-io/transport-node";
import { DiscardPolicy, RetentionPolicy, StorageType, jetstream, jetstreamManager, type JetStreamClient, type JetStreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { encodeUser } from "@nats-io/jwt";
import { createAccount, fromPublic, fromSeed } from "@nats-io/nkeys";
import { credsFromJwt, newIdentity, standaloneConnectOpts } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture, type HostedAuthAccount, type HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { continueOriginalChannelTagEntry, enterChannelTagWrite, type EntryAuthority, type EntryResult, type Requester } from "../src/channel-tag-entry.js";
import { openChannelTagEntryStore, type RegistrationHead, type RegistrationSnapshot } from "../src/channel-tag-store.js";

const person = { kind: "person", id: ["https://id.example", "alice"] } as const;
const agent = { kind: "agent", lifecycle: "a".repeat(26) } as const;
const memberKey = JSON.stringify(person.id);
const agentLink = { member: person.id, id: `ag_${"a".repeat(26)}`, link: "link-1" };
const operationId = "00000000-03e8-7000-8000-000000000001";
const revision = "9007199254740993";
const existing = { v: 1, object: { kind: "channel", id: "build" }, tag: "team:ops", writerOwner: person.id, addedBy: person, addedAt: 850 };
const policy = {
  v: 1, revision,
  assignments: [{ object: existing.object, tag: existing.tag, owner: person.id, record: JSON.stringify(existing, null, 2) }],
  rules: [{ id: "01", record: '{ "v":1, "action":"read", "target":"build", "tag":"team:eng" }' }],
  directGrants: [], baselineGrants: [], membershipGrants: [], managementGrants: [], modes: ['{"v":1,"userAuthenticated":true,"hiding":false}'],
  schedules: [],
};
const silent = { kind: "silent" } as const;
const errors = {
  D: ["permission-denied", "operation result not available"],
  P: ["permission-denied", "write not authorized; nothing stored"],
  T: ["expired", "policy operation ID expired"],
  U: ["unavailable", "operation result not available"],
  V: ["unavailable", "policy operation service unavailable"],
};
function reply(id: string, reason: keyof typeof errors) {
  const [code, message] = errors[reason];
  return { kind: "reply", reply: { v: 1, id, ok: false, error: { code, message, outcome: "not-executed" } } };
}

// STAND-IN: the fixture is the sole time, policy, admission and owner-order authority.
function orderedFixtureAuthority() {
  let tail = Promise.resolve();
  return <T>(run: () => Promise<T>): Promise<T> => {
    const task = tail.then(run);
    tail = task.then(() => undefined, () => undefined);
    return task;
  };
}

async function openConnection(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const identity = newIdentity();
  const jwt = await encodeUser("tag-decision-fixture", fromPublic(identity.id), fromPublic(account.accountPublicKey), {}, {
    signer: fromSeed(new TextEncoder().encode(account.auth.account.signingSeed)),
  });
  const creds = credsFromJwt(jwt, identity);
  return { nc: await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false }), user: identity.id };
}

type FixtureHead = RegistrationHead & { policyVersion: number; policy: unknown; incarnation: string };
async function seedFixtureHead(manager: JetStreamManager, js: JetStreamClient, space: string, stream: string, subject: string, incarnation: string) {
  const info = await manager.streams.add({ name: stream, subjects: [subject], storage: StorageType.File,
    retention: RetentionPolicy.Limits, discard: DiscardPolicy.New, max_msgs_per_subject: 16,
    max_msg_size: 512 * 1024, deny_delete: true, deny_purge: true,
    metadata: { cotal_tag_incarnation: incarnation },
  });
  const head: FixtureHead = { v: 1, policyVersion: 1, incarnation, space, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity: 8,
    members: { [memberKey]: "interval-1" }, agents: { [agent.lifecycle]: agentLink }, registrations: {}, fence: 0, policy,
  };
  await js.publish(subject, JSON.stringify(head), { msgID: `${incarnation}:${randomUUID()}`, expect: { streamName: stream, lastSubjectSequence: 0 } });
  return info;
}

// Only the red run uses E1 as the baseline. Its observed cut and snapshot, not an import error, are compared.
const pinnedModulePath = "../src/channel-tag-policy.js";
const decisionModulePath = "../src/channel-tag-decision.js";
const [policyModule, decisionModule] = process.env.COTAL_TAG_G1_E1_BASELINE === "1" ? [undefined, undefined] :
  await Promise.all([import(pinnedModulePath) as Promise<typeof import("../src/channel-tag-policy.js")>,
    import(decisionModulePath) as Promise<typeof import("../src/channel-tag-decision.js")>]);

async function fixture(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const writer = await openConnection(broker, account);
  const inspector = await openConnection(broker, account);
  const manager = await jetstreamManager(inspector.nc);
  const bucket = `cotal_tag_operations_${account.space}`;
  const stream = `KV_${bucket}`, subject = `$KV.${bucket}.entry.v1`;
  const incarnation = randomUUID();
  const js = jetstream(writer.nc);
  const kv = await new Kvm(writer.nc).open(bucket);
  const { created } = await seedFixtureHead(manager, js, account.space, stream, subject, incarnation);
  const ordered = orderedFixtureAuthority();
  const owner = "fixture-owner";
  let minimum = 1, history = true, safe: Requester | null = null, releases = 0, selectionOwner: string | null = owner;
  const projections: string[] = [], relinquished: string[] = [];
  // STAND-IN: non-rollback witness belongs to this fixture and is shared by separately opened connections.
  const historyProved = ({ revision }: RegistrationSnapshot) => history && revision >= minimum;
  const openOptions = { account: account.accountPublicKey, space: account.space, created, incarnation, historyProved,
    withExclusiveSelection: <T>(run: (owner: string | null) => Promise<T>) => ordered(() => run(selectionOwner)),
  };
  const pinnedStore = await policyModule?.openChannelTagPolicyStore({ ...openOptions, ...writer });
  const authority: EntryAuthority = {
    store: pinnedStore ?? openChannelTagEntryStore({ manager, kv, bucket, space: account.space, created, historyProved }),
    owner, registrationCeiling: () => "cap-1",
    project: (channel, ceiling, cut) => { projections.push(`${cut}:${channel}:${ceiling}`); return "visible"; },
    relinquish: ({ attempt }) => { relinquished.push(attempt); },
    atHandoff: async (requester, release) => {
      releases++;
      return release(safe === requester);
    },
  };
  const read = async () => {
    const message = await manager.streams.getMessage(stream, { last_by_subj: subject });
    assert(message && !message.header?.get("KV-Operation"), "inspect the real ordered head");
    return { position: message.seq, head: message.json<FixtureHead>() };
  };
  const editFixtureHead = (edit: (head: FixtureHead, position: number) => FixtureHead) => ordered(async () => {
    const { head, position } = await read();
    minimum = (await js.publish(subject, JSON.stringify(edit(head, position)), { msgID: `${incarnation}:${randomUUID()}`,
      expect: { streamName: stream, lastSubjectSequence: position } })).seq;
  });
  const call = (requester: Requester, form: "submit" | "observe", transportId = "first-transport", id = operationId) => ordered(() => enterChannelTagWrite(authority, {
    requester, transportId, raw: new TextEncoder().encode(JSON.stringify({ form, operationId: id, channel: "build", tag: "team:eng", expectedRevision: revision })),
  }));
  const register = async (requester: Requester = person) => {
    safe = requester;
    const result = await call(requester, "submit");
    assert.equal(result.kind, "registered");
    const saved = await read();
    assert.equal(Object.keys(saved.head.registrations).length, 1);
    assert.equal(saved.head.registrations[result.key]?.attempt, result.attempt);
    assert.deepEqual(saved.head.policy, policy);
    return result;
  };
  const close = async () => {
    try { await manager.streams.delete(stream); }
    finally { await Promise.all([writer.nc.close(), inspector.nc.close()]); }
  };
  return { authority, pinnedStore, openOptions, inspector, manager, js, stream, subject, read, register, editFixtureHead, call, ordered, close,
    projections, relinquished, releases: () => releases, withholdHistory: () => { history = false; }, routeTo: (requester: Requester | null) => { safe = requester; },
    loseOwner: () => { selectionOwner = null; },
  };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
type Creator = Extract<EntryResult, { kind: "registered" }>;

async function pin(fixture: Fixture) {
  if (fixture.pinnedStore && policyModule) return policyModule.pinChannelTagSpace(fixture.pinnedStore);
  return undefined;
}

async function decide(fixture: Fixture, original: Creator, basis: Awaited<ReturnType<typeof pin>>) {
  if (!decisionModule || !basis) {
    const application = await fixture.ordered(() => continueOriginalChannelTagEntry(fixture.authority, original));
    return { kind: "entry-only", application };
  }
  return decisionModule.decideChannelTagWrite(original, basis);
}

function assertAfter(before: Awaited<ReturnType<Fixture["read"]>>, after: Awaited<ReturnType<Fixture["read"]>>,
  original: Creator, control: { floor?: number; fenced?: boolean; stop?: "A" | "K" },
) {
  const { head, position } = before;
  const row = head.registrations[original.key];
  assert(row);
  const registrations = control.stop ? { ...head.registrations, [original.key]: {
    ...row, stop: control.stop, decision: { phase: "continuity", at: head.now, predecessor: position },
  } } : head.registrations;
  assert.deepEqual(after, { position: position + (control.stop || control.floor !== undefined ? 1 : 0), head: {
    ...head, registrations, fence: head.fence + (control.fenced ? 1 : 0), floor: control.floor ?? head.floor,
    lastTime: control.stop || control.floor !== undefined ? head.now : head.lastTime,
  } }, "whole head, exact policy bytes, one Reg, terminal count, and no effect records");
}

async function pinnedStore(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register();
    const inspected = await f.read();
    const basis = await pin(f);
    assert.equal(basis?.revision, revision, "E1's valid Reg has no proved exact space revision");
    assert.deepEqual(basis.policy, { ...policy }, "one independently inspected policy snapshot");
    assert.equal(basis.position, inspected.position);
    assert.equal(basis.account, account.accountPublicKey);
    assert.equal(basis.space, account.space);
    assert.equal(basis.incarnation, f.openOptions.incarnation);
    assert(Object.isFrozen(basis) && Object.isFrozen(basis.policy.assignments?.[0]));
    assert(policyModule && f.pinnedStore);
    const reopened = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    assert.deepEqual(await policyModule.pinChannelTagSpace(reopened), basis);
    await assert.rejects(() => policyModule!.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector, account: createAccount().getPublicKey() }), /ChannelTagStoreAccountUnproved/);
    await assert.rejects(() => decide(f, { ...original }, basis), /ChannelTagFirstCreatorUnproved/);
    await assert.rejects(() => decide(f, original, { ...basis }), /ChannelTagBasisUnproved/);
    const reopenedBasis = await policyModule.pinChannelTagSpace(reopened);
    await assert.rejects(() => decide(f, original, reopenedBasis), /ChannelTagBasisUnproved/);
    await assert.rejects(() => decide(f, original, basis), /ChannelTagGate1Unavailable/);
    assertAfter(inspected, await f.read(), original, {});
    await pinnedEvidenceGaps(f, original);
    await f.editFixtureHead((head) => ({ ...head, policyVersion: 0 }));
    await assert.rejects(() => policyModule!.pinChannelTagSpace(f.pinnedStore!), /ChannelTagStoreUnsupported/);
    await f.editFixtureHead((head) => ({ ...head, policyVersion: 1 }));
    await lostOrReplacedStore(f);
  } finally { await f.close(); }
}

async function pinnedEvidenceGaps(f: Fixture, original: Creator) {
  await f.editFixtureHead((head) => ({ ...head, policy: { ...policy, rules: null } }));
  const rulesUnknown = await pin(f), before = await f.read();
  assert.equal(rulesUnknown?.policy.rules, null);
  assert.deepEqual(rulesUnknown?.policy.assignments, policy.assignments);
  await assert.rejects(() => decide(f, original, rulesUnknown), /ChannelTagGate1Unavailable/);
  assertAfter(before, await f.read(), original, {});
  await f.editFixtureHead((head) => ({ ...head, policy: { ...policy, assignments: [policy.assignments[0], policy.assignments[0]] } }));
  assert.equal((await pin(f))?.policy.assignments, null, "duplicate owner/object/tag coordinates are unproved");
  // STAND-IN: an authorized fixture policy writer changes a different target and advances R once.
  const editedPolicy = { ...policy, revision: (BigInt(revision) + 1n).toString(),
    rules: [...policy.rules, { id: "02", record: '{ "v":1, "action":"read", "target":"release", "tag":"team:ops" }' }],
  };
  await f.editFixtureHead((head) => ({ ...head, policy: editedPolicy }));
  const moved = await f.read();
  const movedPin = await pin(f);
  assert.equal(movedPin?.revision, "9007199254740994");
  assert.deepEqual(movedPin?.policy, editedPolicy);
  await assert.rejects(() => decide(f, original, rulesUnknown), /ChannelTagBasisMoved/);
  assertAfter(moved, await f.read(), original, {});
  await f.editFixtureHead((head) => ({ ...head, policy: { ...editedPolicy, revision: "9007199254740992" } }));
  await assert.rejects(() => pin(f), /ChannelTagStoreUnavailable.*rolled back/);
  await f.editFixtureHead((head) => ({ ...head, policy: { ...editedPolicy, revision: "07" } }));
  const revisionUnknown = await pin(f), second = await f.read();
  assert.equal(revisionUnknown?.revision, null);
  assert.deepEqual(revisionUnknown?.policy.rules, editedPolicy.rules);
  await assert.rejects(() => decide(f, original, revisionUnknown), /ChannelTagGate1Unavailable/);
  assertAfter(second, await f.read(), original, {});
  f.withholdHistory();
  assert.deepEqual(await decide(f, original, revisionUnknown), { kind: "unresolved", application: reply(original.transportId, "U") });
  assert.deepEqual(f.relinquished, [original.attempt]);
  await assert.rejects(() => decide(f, original, revisionUnknown), /ChannelTagDecisionRelinquished/);
  assertAfter(second, await f.read(), original, {});
}

async function lostOrReplacedStore(f: Fixture) {
  assert(policyModule && f.pinnedStore);
  const saved = await f.pinnedStore.read();
  assert(saved && Object.isFrozen(saved.head));
  const policyEdit = { ...saved.head, policy: null };
  await assert.rejects(() => f.pinnedStore!.append(saved, policyEdit), /ChannelTagPolicyEditUnavailable/);
  const config = (await f.manager.streams.info(f.stream)).config;
  const previous = await f.manager.streams.getMessage(f.stream, { last_by_subj: f.subject });
  assert(previous);
  await f.manager.streams.delete(f.stream);
  await assert.rejects(() => policyModule!.pinChannelTagSpace(f.pinnedStore!), /ChannelTagStoreUnavailable/);
  await assert.rejects(() => f.manager.streams.info(f.stream), /stream not found/i);
  await f.manager.streams.add({ name: f.stream, subjects: [f.subject], storage: StorageType.File });
  await assert.rejects(() => policyModule!.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector }), /ChannelTagStoreReplaced/);
  assert.equal((await f.manager.streams.info(f.stream)).state.messages, 0, "no new head after replacement");
  await f.manager.streams.delete(f.stream);
  await f.manager.streams.add(config);
  // The replacement deliberately matches the old numeric sequence. Only the native predecessor ID differs.
  for (let i = 0; i < saved.revision; i++) {
    await f.js.publish(f.subject, previous.data, { msgID: `${f.openOptions.incarnation}:${randomUUID()}` });
  }
  const replacement = await f.read();
  assert.equal(replacement.position, saved.revision);
  const lastId = previous.header?.get("Nats-Msg-Id");
  assert(lastId);
  await assert.rejects(() => f.js.publish(f.subject, previous.data, { msgID: `${f.openOptions.incarnation}:${randomUUID()}`,
    expect: { streamName: f.stream, lastSubjectSequence: saved.revision, lastMsgID: lastId } }), { code: 10070 });
  assert.notEqual((await f.manager.streams.info(f.stream)).created, f.openOptions.created);
  await assert.rejects(() => policyModule!.pinChannelTagSpace(f.pinnedStore!), /ChannelTagStoreReplaced/);
  await assert.rejects(() => f.pinnedStore!.append(saved, saved.head), /ChannelTagStoreReplaced/);
  assert.deepEqual(await f.read(), replacement);
}

async function firstCutCase(broker: HostedAuthFixture, account: HostedAuthAccount,
  edit: (head: FixtureHead, position: number, original: Creator) => FixtureHead,
  expected: (original: Creator) => unknown, control: Parameters<typeof assertAfter>[3],
  options: { requester?: Requester; route?: Requester | null; loseOwner?: true; pinBeforeEdit?: true;
    before?: (f: Fixture, original: Creator) => Promise<void>;
    after?: (f: Fixture, original: Creator) => Promise<void> } = {},
) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register(options.requester);
    if (options.route !== undefined) f.routeTo(options.route);
    await options.before?.(f, original);
    const staged = options.pinBeforeEdit ? await pin(f) : undefined;
    await f.editFixtureHead((head, position) => edit(head, position, original));
    if (options.loseOwner) f.loseOwner();
    const before = await f.read();
    assert.deepEqual(await decide(f, original, staged ?? await pin(f)), expected(original));
    assertAfter(before, await f.read(), original, control);
    assert.deepEqual(f.projections, [], "the pre-gate cut never projects a target");
    assert.equal(f.releases(), 1, "one controlled handoff");
    await options.after?.(f, original);
  } finally { await f.close(); }
}

async function lossAndUnknown(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const lost = () => ({ kind: "stopped", reason: "A", application: silent });
  const absentMember = (head: FixtureHead) => ({ ...head, members: { [memberKey]: null } });
  const fenced = { stop: "A", fenced: true } as const;
  await firstCutCase(broker, account, absentMember, lost, fenced, { requester: agent, after: async (f) => {
    await f.editFixtureHead((head) => ({ ...head, members: { [memberKey]: "interval-2" } }));
    const before = await f.read();
    assert.deepEqual(before.head.agents[agent.lifecycle], agentLink);
    for (const verb of ["submit", "observe"] as const) assert.deepEqual(await f.call(agent, verb, verb), reply(verb, "D"));
    assert.deepEqual(await f.read(), before);
    assert.deepEqual(f.projections, []);
  } });
  for (const link of [{ ...agentLink, id: null }, { ...agentLink, link: "link-2" }]) {
    await firstCutCase(broker, account, (head) => ({ ...head, agents: { [agent.lifecycle]: link } }), lost, fenced, { requester: agent });
  }
  await firstCutCase(broker, account, (head) => ({ ...head, agents: { [agent.lifecycle]: { ...agentLink, link: null } } }),
    () => ({ kind: "stopped", reason: "K", application: silent }), { stop: "K", fenced: true }, { requester: agent });
}

async function expiryAndPrior(broker: HostedAuthFixture, account: HostedAuthAccount) {
  // STAND-IN: ordered synthetic time is a head edit, including when horizon and policy do not move.
  for (const lost of [false, true]) {
    await firstCutCase(broker, account, (head) => ({ ...head, now: 1100, lastTime: 1100, members: lost ? { [memberKey]: null } : head.members }),
      (original) => ({ kind: "expired", application: lost ? silent : reply(original.transportId, "T") }), { floor: 1001 }, { pinBeforeEdit: true });
  }
  await firstCutCase(broker, account, (head) => head,
    (original) => ({ kind: "unresolved", application: reply(original.transportId, "U") }), {}, {
      loseOwner: true, after: async (f, original) => {
        assert.deepEqual(f.relinquished, [original.attempt]);
        const basis = await pin(f);
        await assert.rejects(() => decide(f, original, basis), /ChannelTagDecisionRelinquished/);
      },
    });
  for (const safe of [true, false]) {
    await firstCutCase(broker, account, (head) => ({ ...head, now: 999 }),
      (original) => ({ kind: "unresolved", application: safe ? reply(original.transportId, "U") : silent }), {}, {
        route: safe ? person : agent,
        after: async (f, original) => {
          assert.deepEqual(f.relinquished, [original.attempt]);
          f.routeTo(person);
          const before = await f.read();
          assert.deepEqual(await f.call(person, "submit", "fresh-transport", operationId.replace(/1$/, "2")), reply("fresh-transport", "V"));
          assert.deepEqual(await f.read(), before);
        },
      });
  }
  // STAND-IN: seed a pre-target P at a live cut, then expire under a separate broker position.
  await firstCutCase(broker, account, (head) => ({ ...head, now: 1100, lastTime: 1100 }),
    (original) => ({ kind: "prior", reason: "P", application: reply(original.transportId, "P") }), {}, {
      pinBeforeEdit: true,
      before: async (f, original) => {
        await f.editFixtureHead((head, position) => {
          assert.equal(head.now, 1000);
          const row = head.registrations[original.key];
          assert(row);
          return { ...head, registrations: { ...head.registrations, [original.key]: {
            ...row, stop: "P", decision: { phase: "before-target", at: head.now, predecessor: position },
          } } };
        });
        const timely = await f.read();
        assert.equal(timely.head.now, 1000);
        assert.equal(timely.head.registrations[original.key]?.stop, "P");
      },
    });
}

const { check, finish, passed, failed } = createSuite();
const broker = await startHostedAuthFixture("tagdecision", 1);
const account = broker.accounts[0]!;
try {
  for (const [name, run] of [
    ["01 PinnedStore: exact complete ordered snapshot, named refusals, no policy writes", () => pinnedStore(broker, account)],
    ["02 FirstCut: private continuity decisions, expiry, contradiction and earlier winner", async () => {
      await lossAndUnknown(broker, account);
      await expiryAndPrior(broker, account);
    }],
  ] as const) {
    try { await run(); check(name, true); }
    catch (error) { check(name, false, error instanceof Error ? error.stack : String(error)); }
  }
  check("cell count: 2 behavior cells", passed() + failed() === 2, passed() + failed());
} finally {
  await broker.close();
  finish();
}
