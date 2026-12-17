import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { connect } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { encodeUser } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import { credsFromJwt, isCasLoss, newIdentity, standaloneConnectOpts } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import type { RegistrationHead } from "../src/channel-tag-store.js";
import type { EntryAuthority, EntryResult, Requester } from "../src/channel-tag-entry.js";

const { check, finish, passed, failed } = createSuite();
const broker = await startHostedAuthFixture("tagentry", 1);
const account = broker.accounts[0]!;
const identity = newIdentity();
const credentials = await encodeUser("tag-entry-fixture", fromPublic(identity.id), fromPublic(account.accountPublicKey), {}, {
  signer: fromSeed(new TextEncoder().encode(account.auth.account.signingSeed)),
});
const open = () => connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: credsFromJwt(credentials, identity), tls: false }), reconnect: false });
let inspector = await open();
let writer = await open();
let manager = await jetstreamManager(inspector);
let policy = await new Kvm(inspector).create("tag_entry_policy");
const policyView = {
  revision: "9007199254740993", tags: [], rules: [{ action: "read", tag: "team:eng", target: "build" }],
  audit: [], charges: [], holds: [], reservations: [], work: [], dispatch: [],
};
const policyRevision = await policy.put("state", JSON.stringify(policyView));
const person = { kind: "person", id: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa" } as const;
const other = { kind: "person", id: "u_bbbbbbbbbbbbbbbbbbbbbbbbbb" } as const;
const agent = { kind: "agent", lifecycle: "a".repeat(26) } as const;
const successor = { kind: "agent", lifecycle: "b".repeat(26) } as const;
const agentId = `ag_${"a".repeat(26)}`;
const agentLink = { member: person.id, id: agentId, link: "link-1" };
const key = (p: typeof person | typeof other) => JSON.stringify(p.id);
const uuid = (stamp = 1000, count = 0) => `${stamp.toString(16).padStart(12, "0").replace(/^(........)/, "$1-")}-7000-8000-${count.toString(16).padStart(12, "0")}`;
const args = (overrides: Record<string, unknown> = {}) => ({ form: "submit", operationId: uuid(), channel: "build", tag: "team:eng", expectedRevision: policyView.revision, ...overrides });
const replies = {
  D: ["permission-denied", "operation result not available"], F: ["not-found", "policy target not found"],
  U: ["unavailable", "operation result not available"], I: ["bad-request", "invalid policy operation ID"],
  V: ["unavailable", "policy operation service unavailable"], T: ["expired", "policy operation ID expired"],
  M: ["bad-request", "invalid channel tag request"], P: ["permission-denied", "write not authorized; nothing stored"],
  G: ["bad-request", "invalid channel name or tag; nothing stored"], L: ["permission-denied", "write not authorized; nothing stored"],
  C: ["conflict", "policy operation ID bound to different input"], A: ["failed-precondition", "policy change did not commit"],
} as const;
const refusedClauses: Partial<Record<keyof typeof replies, string>> = { D: "15.2", P: "15.2", G: "15.1", L: "15.1" };
type Expected = keyof typeof replies | "silent" | "registered";
function expectedReply(transportId: string, expected: keyof typeof replies) {
  const [code, message] = replies[expected];
  const clause = refusedClauses[expected];
  return { kind: "reply", reply: { v: 1, id: transportId, ok: false, error: { code, message, outcome: "not-executed",
    ...(clause === undefined ? {} : { details: [{ kind: "ai.cotal.access.refused", clause }] }) } } };
}
const enc = new TextEncoder();
const modules = await Promise.all([import("../src/channel-tag-entry.js"), import("../src/channel-tag-store.js")])
  .catch((error: unknown) => ({ missing: error }));
let fixtures = 0, invocations = 0;

async function fixture(capacity: number | null = 20, maxValueSize?: number) {
  const bucket = `tag_entry_${++fixtures}`;
  const rawKv = await new Kvm(writer).create(bucket, { history: 16, ...maxValueSize && { maxValueSize } });
  const stream = `KV_${bucket}`;
  const created = (await manager.streams.info(stream)).created;
  const initial: RegistrationHead = {
    v: 1, space: account.space, now: 1000, lastTime: 1000, horizon: 100, floor: 0, capacity,
    members: { [key(person)]: "interval-1", [key(other)]: "interval-b" },
    agents: { [agent.lifecycle]: agentLink, [successor.lifecycle]: null }, registrations: {}, fence: 0,
  };
  await rawKv.put("entry.v1", JSON.stringify(initial), { previousSeq: 0 });
  let kv = rawKv;
  const read = async () => {
    const row = await manager.streams.getMessage(stream, { last_by_subj: `$KV.${bucket}.entry.v1` });
    assert(row, "fixture head must exist in the broker");
    return { revision: row.seq, head: row.json<RegistrationHead>() };
  };
  const edit = async (patch: Partial<RegistrationHead>) => {
    const { head, revision } = await read();
    await kv.update("entry.v1", JSON.stringify({ ...head, ...patch }), revision);
  };
  if ("missing" in modules) throw new Error(`no preexisting entry export: ${String(modules.missing)}`);
  const [entry, store] = modules;
  const abandoned: Array<Parameters<EntryAuthority["relinquish"]>[0]> = [];
  let reconciliation: Promise<unknown> | undefined;
  let recoverOnRelinquish = false;
  const projections: string[] = [];
  const visibility = new Map<string, "visible" | "no-channel" | "absent" | "unknown">();
  let beforeWrite: ((issue: () => Promise<number>) => Promise<number>) | undefined;
  let beforeHandoff: (() => Promise<void>) | undefined;
  let safe = true, history = true, cap = "cap-1";
  let routeRequester: Requester | undefined;
  const storage = () => store.openChannelTagEntryStore({ manager, bucket, created, space: account.space,
    historyProved: () => history,
    kv: { update: (name, data, revision) => {
      const issue = () => kv.update(name, data, revision);
      const hook = beforeWrite;
      beforeWrite = undefined;
      return hook ? hook(issue) : issue();
    } },
  });
  const authority: EntryAuthority = {
    store: storage(), owner: "owner-1", registrationCeiling: () => cap,
    project: (channel, ceiling, cut) => {
      projections.push(`${cut}:${channel}:${ceiling}`);
      return visibility.get(`${cut}:${channel}`) ?? "visible";
    },
    relinquish: (attempt) => {
      abandoned.push(attempt);
      if (recoverOnRelinquish) reconciliation = store.recoverChannelTagEntries(authority.store, attempt);
    },
    atHandoff: async (requester, release) => {
      const hook = beforeHandoff;
      beforeHandoff = undefined;
      await hook?.();
      return release(safe && (routeRequester === undefined || isDeepStrictEqual(requester, routeRequester)));
    },
  };
  const call = async (input: Uint8Array | string | object, expected: Expected, n: number, requester: Requester = person, stops = 0, transportId = `request-${++invocations}`) => {
    const raw = input instanceof Uint8Array ? input : enc.encode(typeof input === "string" ? input : JSON.stringify(input));
    const before = await read();
    const result = await entry.enterChannelTagWrite(authority, { raw, transportId, requester });
    if (expected === "registered") {
      assert.equal(result.kind, "registered", "fresh submit must produce one private verified Reg, no reply");
    } else {
      const reply = expected === "silent" ? { kind: "silent" } : expectedReply(transportId, expected);
      assert.deepEqual(result, reply);
    }
    const after = await read();
    const rows = Object.values(after.head.registrations);
    assert.equal(rows.length, n, "registration count");
    assert.equal(rows.filter((r) => r.stop === "A").length, stops, "private abort count");
    if (result.kind === "registered") {
      assert.equal(rows.filter((r) => r.attempt === result.attempt).length, 1, "verified coordinate names the durable attempt");
    }
    if (expected !== "registered" && isDeepStrictEqual(before.head, after.head)) assert.equal(after.revision, before.revision, "read-only invocation must not rewrite the same head");
    await assertPolicy();
    return result;
  };
  const raw = async () => {
    const row = await manager.streams.getMessage(stream, { last_by_subj: `$KV.${bucket}.entry.v1` });
    assert(row, "fixture head must exist in the broker");
    return { revision: row.seq, bytes: Buffer.from(row.data).toString("utf8") };
  };
  return { read, raw, edit, call, authority, entry, store, storage, projections, visibility, abandoned,
    beforeWrite: (fn: typeof beforeWrite) => { beforeWrite = fn; },
    beforeHandoff: (fn: typeof beforeHandoff) => { beforeHandoff = fn; },
    recoverOnRelinquish: () => { recoverOnRelinquish = true; },
    reconciliation: () => reconciliation,
    route: (value: boolean, requester?: Requester) => { safe = value; routeRequester = requester; },
    history: (value: boolean) => { history = value; }, ceiling: (value: string) => { cap = value; },
    restart: async () => {
      await writer.close();
      await inspector.close();
      await broker.stopBroker();
      await broker.restartBroker();
      inspector = await open();
      writer = await open();
      manager = await jetstreamManager(inspector);
      policy = await new Kvm(inspector).open("tag_entry_policy");
      kv = await new Kvm(writer).open(bucket);
      authority.store = storage();
    },
  };
}

type Fx = Awaited<ReturnType<typeof fixture>>;
async function assertPolicy() {
  const row = await policy.get("state");
  assert.equal(row?.revision, policyRevision);
  assert.deepEqual(row?.json(), policyView);
  const { state } = await manager.streams.info("KV_tag_entry_policy");
  assert.equal(state.messages, 1, "no new policy records");
  assert.equal(state.last_seq, policyRevision, "no transient policy writes");
}

async function cell(name: string, run: (f: Fx) => Promise<void>, capacity?: number | null, maxValueSize?: number) {
  try { await run(await fixture(capacity, maxValueSize)); await assertPolicy(); check(name, true); }
  catch (error) { check(name, false, error instanceof Error ? error.stack : String(error)); }
}
const observe = (overrides: Record<string, unknown> = {}) => args({ form: "observe", ...overrides });
const led = (members: RegistrationHead["members"]) => ({ members });

async function rawCells() {
  await cell("Shape: closed fields, concrete channel, exact revision", async ({ call }) => {
    for (const overrides of [{ tag: "Team:eng" }, { tag: "x:y:z" }, { tag: "x".repeat(65) }, { channel: "build!test" }, { channel: "build..test" },
      { channel: "build.>" }, { channel: "build\n" }, { channel: "x".repeat(4097) }]) {
      await call(JSON.stringify(args(overrides)), "G", 0);
    }
    for (const overrides of [{ expectedRevision: 0 }, { expectedRevision: "01" }, { form: "add" }, { extra: "field" }, { tag: undefined },
      { expectedRevision: undefined }]) {
      await call(JSON.stringify(args(overrides)), "M", 0);
    }
    await call(JSON.stringify(args()).replace('"tag":', '"t\\u0061g":"x","tag":'), "M", 0);
    await call(observe({ channel: `${"x".repeat(4094)}.Y`, tag: `${"x".repeat(64)}:${"y".repeat(64)}` }), "D", 0);
    await call(args(), "registered", 1);
  });
  await cell("Scalar: UTF-8 and Unicode scalars precede ID expiry", async ({ call }) => {
    await call(JSON.stringify(args({ operationId: uuid(900), tag: "\ud800" })), "M", 0);
    await call(args({ operationId: uuid(900), tag: "bad\n" }), "T", 0);
    await call(args({ operationId: uuid(900), extra: "\u{1f600}" }), "T", 0);
    await call(args({ expectedRevision: "1\n" }), "M", 0);
    await call(Uint8Array.of(123, 0xff, 125), "M", 0);
    await call(`{"operationId":"${uuid()}"`, "M", 0);
    await call("[]", "M", 0);
    await call(`{"discard":{"x":"\\ud800","x":"real"},"operationId":"${uuid(900)}"}`, "M", 0);
  });
  await cell("IdFirst: unique UUIDv7 before continuity, future before shape", async ({ call, edit }) => {
    await edit({ now: null });
    for (const operationId of [undefined, 7, `${uuid()}\n`, uuid().replace("-7000-", "-4000-"), uuid().replace("-8000-", "-C000-")]) {
      await call(JSON.stringify(args({ operationId })), "I", 0);
    }
    await call(JSON.stringify(args()).replace('"operationId":', `"oper\\u0061tionId":"${uuid()}","operationId":`), "I", 0);
    await call(args({ operationId: uuid(1001), tag: "!" }), "V", 0);
    await edit({ now: 1000 });
    await call(args({ operationId: uuid(1001), tag: "!" }), "I", 0);
    await edit({ now: 1001, lastTime: 1001 });
    await call(args({ operationId: uuid(1001) }), "registered", 1);
  });
  await cell("AdmissionFirst: unadmitted and unreadable proofs before decoding", async ({ call, edit, route }) => {
    await edit(led({ [key(person)]: null }));
    await call("not JSON", "D", 0);
    await edit(led({}));
    await call("not JSON", "D", 0);
    route(false);
    await call("not JSON", "silent", 0);
  });
  await cell("EndedAtHandoff: a requester whose membership ended before the entry handoff is refused D (15.2) and nothing is registered", async ({ call, edit, beforeHandoff }) => {
    beforeHandoff(() => edit(led({ [key(person)]: null })));
    await call("bad", "D", 0);
  });
  await cell("EndedMember: a member whose standing ended submits at entry and is refused D (15.2); nothing is registered", async ({ call, edit }) => {
    await call(args(), "registered", 1);
    await edit(led({ [key(person)]: null }));
    await call(args({ operationId: uuid(1000, 1) }), "D", 1);
  });
  await cell("EndedMemberAgent: an agent whose acting member's standing ended submits at entry and is refused D (15.2)", async ({ call, edit }) => {
    await call(args(), "registered", 1);
    await edit(led({ [key(person)]: null }));
    await call(args({ operationId: uuid(1000, 1) }), "D", 1, agent);
  });
  await cell("LinkProof: absent vs unreadable before decoding", async ({ call, edit }) => {
    await edit({ agents: { [agent.lifecycle]: { ...agentLink, id: null, link: null } } });
    await call("not JSON", "L", 0, agent);
    await edit({ agents: { [agent.lifecycle]: { ...agentLink, id: "unknown", link: null } } });
    await call("not JSON", "V", 0, agent);
  });
  await cell("Clauses: a malformed channel or tag and an unlinked agent name 15.1 and say nothing was stored; transport syntax names none", async ({ authority, entry, edit }) => {
    const refusal = async (raw: string, requester: Requester = person) => {
      const result = await entry.enterChannelTagWrite(authority, { raw: enc.encode(raw), transportId: "clauses", requester });
      assert.equal(result.kind, "reply");
      if (result.kind !== "reply") throw new Error("expected a reply");
      const { error } = result.reply;
      if (!error) throw new Error("expected a refusal");
      return error;
    };
    for (const overrides of [{ tag: "Env:A" }, { tag: "x:y:z" }, { channel: "bad..name" }, { channel: "build.>" }]) {
      const error = await refusal(JSON.stringify(args(overrides)));
      assert.deepEqual(error.details, [{ kind: "ai.cotal.access.refused", clause: "15.1" }], JSON.stringify(overrides));
      assert.match(error.message, /nothing stored/);
    }
    assert.equal((await refusal(`{"operationId":"${uuid()}"`)).details, undefined, "a JSON syntax failure names no subsection");
    await edit({ agents: { [agent.lifecycle]: { ...agentLink, id: null, link: null } } });
    const unlinked = await refusal("not JSON", agent);
    assert.deepEqual(unlinked.details, [{ kind: "ai.cotal.access.refused", clause: "15.1" }]);
    assert.match(unlinked.message, /nothing stored/);
  });
}

async function boundCells() {
  await cell("Unseen: absent operation never projects or binds", async ({ call, projections }) => {
    await call(observe(), "D", 0);
    await call(observe(), "D", 0);
    assert.deepEqual(projections, []);
  });
  await cell("DurableOnce: exact single binding across broker restart", async ({ call, read, restart }) => {
    const original = await call(args(), "registered", 1, person, 0, "first-wire-id");
    assert.equal(original.kind, "registered");
    const first = await read();
    assert.deepEqual(Object.values(first.head.registrations), [{
      v: 1, operationId: uuid(), writer: { kind: "person", id: person.id, interval: "interval-1" },
      input: ["add-channel-tag", "build", "team:eng", policyView.revision], ceiling: "cap-1", selectedAt: 1000,
      attempt: original.attempt, owner: "owner-1", fence: 0,
    }]);
    assert(!JSON.stringify(first).includes("first-wire-id"));
    await call(observe(), "U", 1);
    await call(args(), "U", 1);
    await restart();
    await call(args(), "U", 1);
    assert.deepEqual(await read(), first);
  });
  await cell("Canonical: reversed members, escapes and verb preserve exact tuple", async ({ call }) => {
    await call(args(), "registered", 1);
    await call(`{"expectedRevision":"${policyView.revision}","tag":"team:\\u0065ng","channel":"b\\u0075ild","operationId":"${uuid()}","form":"observe"}`, "U", 1);
    await call(args({ expectedRevision: "9007199254740992" }), "C", 1);
  });
  await cell("Mismatch: either verb, application ID independent of transport ID", async ({ call }) => {
    await call(args(), "registered", 1, person, 0, "same-wire-id");
    await call(args({ tag: "team:ops" }), "C", 1, person, 0, "same-wire-id");
    await call(observe({ channel: "release" }), "C", 1);
    await call(observe({ operationId: uuid(1000, 1) }), "D", 1, person, 0, "same-wire-id");
  });
  await cell("Namespaces: person, another person, agents and permanent links", async ({ call, edit }) => {
    await call(args(), "registered", 1);
    await call(observe(), "D", 1, other);
    await call(observe(), "D", 1, agent);
    await call(args(), "registered", 2, agent);
    await edit({ agents: { [agent.lifecycle]: { ...agentLink, id: `ag_${"b".repeat(26)}` }, [successor.lifecycle]: agentLink } });
    await call(observe(), "D", 2, agent);
    await call(observe(), "D", 2, successor);
    await call(observe(), "U", 2);
  });
  await cell("Readmission WORKING RULE: a new member interval cannot read or reuse an occupied ID", async ({ call, edit }) => {
    await call(args(), "registered", 1);
    await call(observe(), "U", 1);
    await edit(led({ [key(person)]: null }));
    await call(observe(), "D", 1);
    await edit(led({ [key(person)]: "interval-2" }));
    await call(observe(), "D", 1);
    await call(args({ tag: "team:ops" }), "D", 1);
    await edit({ now: 1100, lastTime: 1100 });
    await call(observe(), "T", 1);
  });
  await cell("AgentInterval WORKING RULE: acting member's uninterrupted standing is required", async ({ call, edit, beforeWrite }) => {
    await call(args(), "registered", 1, agent);
    await edit({ agents: { [agent.lifecycle]: agentLink, [successor.lifecycle]: agentLink } });
    await call(args(), "D", 1, successor);
    await call(observe(), "D", 1, successor);
    await edit({ agents: { [agent.lifecycle]: { ...agentLink, link: "link-2" } } });
    await call(observe(), "D", 1, agent);
    beforeWrite(async (issue) => { await edit(led({ [key(person)]: null })); return issue(); });
    await call(args({ operationId: uuid(1000, 1) }), "silent", 1, agent);
    await edit(led({ [key(person)]: "interval-2" }));
    await call(observe(), "D", 1, agent);
  });
  await cell("StoreProof: unproved history, occupied interval and input are distinct", async ({ call, edit, read, projections, history }) => {
    history(false);
    await call(args(), "V", 0);
    history(true);
    await call(args(), "registered", 1);
    const { head } = await read();
    const [coordinate, reg] = Object.entries(head.registrations)[0]!;
    await edit({ registrations: { [coordinate]: { ...reg, writer: null } } });
    await call(observe(), "U", 1);
    await edit({ registrations: { [coordinate]: { ...reg, input: null } } });
    await call(observe(), "U", 1);
    await edit({ registrations: { malformed: reg } });
    await call(observe(), "V", 1);
    assert.deepEqual(projections, []);
  });
  await cell("BrokerLimit: proved broker rejection leaves no registration or recovery", async ({ call, abandoned }) => {
    await call(args({ channel: "x".repeat(4096) }), "V", 0);
    assert.deepEqual(abandoned, []);
  }, 20, 1024);
}

async function projectionCells() {
  await cell("RetainedTarget: policy target exists with no live channel", async ({ call, projections }) => {
    await call(args(), "registered", 1);
    assert.deepEqual(projections, []);
    await call(observe(), "U", 1);
    assert.deepEqual(projections, ["entry:build:cap-1", "handoff:build:cap-1"]);
  });
  await cell("NoChannel: a valid channel name with no channel is taggable, not a missing target", async ({ call, projections, visibility }) => {
    visibility.set("entry:build", "no-channel");
    visibility.set("handoff:build", "no-channel");
    await call(args(), "registered", 1);
    await call(observe(), "U", 1);
    assert.deepEqual(projections, ["entry:build:cap-1", "handoff:build:cap-1"]);
  });
  await cell("ProjectionOrder: stop on incoming failure, then check stored target", async ({ call, projections, visibility }) => {
    await call(args(), "registered", 1);
    visibility.set("entry:release", "absent");
    await call(observe({ channel: "release" }), "F", 1);
    assert.deepEqual(projections.splice(0), ["entry:release:cap-1"]);
    visibility.set("entry:release", "unknown");
    await call(observe({ channel: "release" }), "U", 1);
    assert.deepEqual(projections.splice(0), ["entry:release:cap-1"]);
    visibility.set("entry:release", "visible");
    visibility.set("entry:build", "absent");
    await call(observe({ channel: "release" }), "F", 1);
    assert.deepEqual(projections, ["entry:release:cap-1", "entry:build:cap-1"]);
  });
  await cell("HandoffProjection: current proof, pinned cap, incoming first", async ({ call, projections, visibility, ceiling }) => {
    await call(args(), "registered", 1);
    ceiling("broader");
    visibility.set("handoff:release", "unknown");
    await call(observe({ channel: "release" }), "U", 1);
    assert.deepEqual(projections.splice(0), ["entry:release:cap-1", "entry:build:cap-1", "handoff:release:cap-1"]);
    visibility.set("handoff:release", "visible");
    visibility.set("handoff:build", "absent");
    await call(observe({ channel: "release" }), "F", 1);
    assert.deepEqual(projections, ["entry:release:cap-1", "entry:build:cap-1", "handoff:release:cap-1", "handoff:build:cap-1"]);
  });
  await cell("FixedSelection: skipped cuts stay skipped when evidence improves", async ({ call, projections, visibility, beforeHandoff, history }) => {
    history(false);
    beforeHandoff(async () => { history(true); });
    await call(observe(), "V", 0);
    await call(args(), "registered", 1);
    visibility.set("entry:build", "absent");
    beforeHandoff(async () => { visibility.clear(); });
    await call(observe(), "F", 1);
    assert.deepEqual(projections, ["entry:build:cap-1"]);
  });
  await cell("HandoffRoute: suppress unsafe and distinguish observation from original", async ({ call, route, beforeHandoff, edit }) => {
    await call("bad", "M", 0);
    route(false);
    await call("bad", "silent", 0);
    route(true);
    await call(args(), "registered", 1);
    beforeHandoff(() => edit(led({ [key(person)]: null })));
    await call(args(), "D", 1);
  });
}

async function orderingCells() {
  await cell("CapacityRace: winner consumes the last slot; identical loser only observes", async ({ call, beforeWrite, entry, authority }) => {
    let winner: EntryResult | undefined;
    beforeWrite(async (issue) => {
      winner = await entry.enterChannelTagWrite(authority, { raw: enc.encode(JSON.stringify(args())), requester: person, transportId: "winner" });
      return issue();
    });
    await call(args(), "U", 1);
    assert.equal(winner?.kind, "registered");
    await call(args({ operationId: uuid(1000, 1) }), "V", 1);
    await call(observe({ operationId: uuid(1000, 1) }), "D", 1);
    await call(args({ tag: "team:ops" }), "C", 1);
  }, 1);
  await cell("ExpiryFloor: exact old/new floor with no resurrection", async ({ call, read, edit, store, authority }) => {
    await call(args({ operationId: uuid(901) }), "registered", 1);
    await call(args({ operationId: uuid(900), tag: "?" }), "T", 1);
    await store.changeRegistrationHorizon(authority.store, 500);
    assert.equal((await read()).head.floor, 901);
    await call(args({ operationId: uuid(950) }), "registered", 2);
    await call(args({ operationId: uuid(900) }), "T", 2);
    await edit({ now: 1450, lastTime: 1450 });
    await call(observe({ operationId: uuid(950) }), "T", 2);
  });
  await cell("ExpiryBeforeCreate: tick races the real CAS without a settings change", async ({ call, beforeWrite, edit, projections }) => {
    beforeWrite(async (issue) => { await edit({ now: 1001, lastTime: 1001 }); return issue(); });
    await call(args({ operationId: uuid(901) }), "T", 0);
    beforeWrite(async (issue) => { await edit({ now: null }); return issue(); });
    await call(args(), "V", 0);
    assert.deepEqual(projections, []);
  });
  await cell("LeftBeforeCreate: no original reply or Reg when admission ends first", async ({ call, beforeWrite, edit }) => {
    beforeWrite(async (issue) => { await edit(led({ [key(person)]: null })); return issue(); });
    await call(args(), "silent", 0);
    await edit(led({ [key(person)]: "interval-2" }));
    await call(observe(), "D", 0);
    await call(args(), "registered", 1);
  });
  await cell("LeftAfterCreate WORKING RULE: old interval cannot observe the private abort", async ({ call, entry, edit, store, authority, read }) => {
    const original = await call(args(), "registered", 1);
    assert.equal(original.kind, "registered");
    await edit(led({ [key(person)]: null }));
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original), { kind: "silent" });
    await store.recoverChannelTagEntries(authority.store, { owner: "owner-1" });
    assert.equal(Object.values((await read()).head.registrations)[0]?.stop, "A");
    await call(observe(), "D", 1, person, 1);
    await edit(led({ [key(person)]: "interval-2" }));
    await call(args(), "D", 1, person, 1);
  });
}

const ambiguous = () => new Error("simulated ambiguous append acknowledgment");
async function recoveryCells() {
  await cell("LostAckWon: recovery starts on relinquishment without a client retry", async ({ call, abandoned, beforeWrite, beforeHandoff, read, recoverOnRelinquish, reconciliation }) => {
    recoverOnRelinquish();
    beforeWrite(async (issue) => { await issue(); throw ambiguous(); });
    beforeHandoff(async () => { assert.equal(await reconciliation(), "reconciled"); });
    await call(args(), "U", 1, person, 1);
    assert.equal(await reconciliation(), "reconciled");
    const attempt = abandoned[0]!;
    assert.equal(abandoned.length, 1);
    assert.equal(Object.values((await read()).head.registrations)[0]?.attempt, attempt.attempt);
    await call(observe(), "A", 1, person, 1);
  });
  await cell("LostAckAbsent: broker fence rejects the delayed original; no abort row", async ({ call, store, authority, abandoned, beforeWrite }) => {
    let delayed: (() => Promise<number>) | undefined;
    beforeWrite(async (issue) => { delayed = issue; throw ambiguous(); });
    await call(args(), "U", 0);
    await store.recoverChannelTagEntries(authority.store, abandoned[0]!);
    await assert.rejects(delayed!, isCasLoss);
    await call(observe(), "D", 0);
  });
  await cell("LostAckOther: recovery leaves a proved other winner untouched", async ({ call, entry, store, authority, abandoned, beforeWrite, read }) => {
    beforeWrite(async () => { throw ambiguous(); });
    await call(args(), "U", 0);
    const winner = await entry.enterChannelTagWrite({ ...authority, owner: "another-owner" }, { raw: enc.encode(JSON.stringify(args())), requester: person, transportId: "winner" });
    assert.equal(winner.kind, "registered");
    const won = await read();
    await store.recoverChannelTagEntries(authority.store, abandoned[0]!);
    assert.deepEqual(await read(), won);
    await call(observe(), "U", 1);
  });
  await cell("ObserveDoesNotAbort: pending observations preserve independent owner", async ({ call, read, abandoned }) => {
    await call(args(), "registered", 1);
    const original = await read();
    await call(observe(), "U", 1);
    await call(args(), "U", 1);
    assert.deepEqual(await read(), original);
    assert.deepEqual(abandoned, []);
  });
  await cell("HandoffAbort: current verified abort wins only after bound projections", async ({ call, store, authority, beforeHandoff, visibility }) => {
    await call(args(), "registered", 1);
    await call(observe(), "U", 1);
    beforeHandoff(async () => { await store.recoverChannelTagEntries(authority.store, { owner: "owner-1" }); });
    await call(observe(), "A", 1, person, 1);
    visibility.set("handoff:build", "absent");
    await call(observe(), "F", 1, person, 1);
    await call(observe({ tag: "team:ops" }), "F", 1, person, 1);
  });
  await cell("ExpiryAfterCreate: no late private abort; original gets proved expiry", async ({ call, entry, store, authority, edit, projections }) => {
    const original = await call(args(), "registered", 1);
    assert.equal(original.kind, "registered");
    await edit({ now: 1100, lastTime: 1100 });
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original), { kind: "reply", reply: {
      v: 1, id: original.transportId, ok: false, error: { code: "expired", message: "policy operation ID expired", outcome: "not-executed" },
    } });
    await store.recoverChannelTagEntries(authority.store, { owner: "owner-1" });
    await call(observe(), "T", 1);
    assert.deepEqual(projections, []);
  });
  await cell("RecoveredClock: recovered non-dispatch cut is U, fresh admission cut V", async ({ call, entry, store, authority, read, edit }) => {
    const original = await call(args(), "registered", 1);
    assert.equal(original.kind, "registered");
    await edit({ now: 999 });
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original), { kind: "reply", reply: {
      v: 1, id: original.transportId, ok: false, error: { code: "unavailable", message: "operation result not available", outcome: "not-executed" },
    } });
    const held = await read();
    await store.recoverChannelTagEntries(authority.store, { owner: "owner-1" });
    assert.deepEqual(await read(), held);
    await call(observe(), "V", 1);
    await edit({ now: 1000 });
    await store.recoverChannelTagEntries(authority.store, { owner: "owner-1" });
    await call(observe(), "A", 1, person, 1);
  });
  await cell("OldReaderStop: recovery over a terminal reason it cannot read is owed and writes nothing", async ({ call, edit, read, raw, store, authority, abandoned }) => {
    const original = await call(args(), "registered", 1);
    assert.equal(original.kind, "registered");
    const [coordinate, row] = Object.entries((await read()).head.registrations)[0]!;
    // The older reader lists no "R"; its reading of a stored R is its reading of any reason outside its list.
    const { revision } = await read();
    const terminal = { kind: "stop", phase: "projected", reason: "Y", at: 1000, predecessor: revision, revision: null, ceiling: "cap-1" };
    await edit({ registrations: { [coordinate]: { ...row, terminal: terminal as never } } });
    const before = await raw();
    assert.equal(before.revision, (await read()).revision);
    assert.equal(await store.recoverChannelTagEntries(authority.store, { owner: row.owner }), "owed");
    assert.equal(await store.recoverChannelTagEntries(authority.store, { key: coordinate, attempt: row.attempt, basis: before.revision }), "owed");
    assert.deepEqual(await raw(), before, "recovery over an unreadable terminal leaves the encoded head and its revision as they were");
    await assertPolicy();
    assert.deepEqual(abandoned, []);
  });
}

async function rulingRegistrationCells() {
  await cell("Ruling1: private registration leaves a continuing owner", async ({ call, entry, authority, read, abandoned, beforeHandoff }) => {
    beforeHandoff(async () => { assert.fail("verified registration must not release an application reply"); });
    const original = await call(args(), "registered", 1, person, 0, "private-coordinate");
    assert.equal(original.kind, "registered");
    const saved = await read();
    const [coordinate, row] = Object.entries(saved.head.registrations)[0]!;
    assert.deepEqual(original, { kind: "registered", key: coordinate, attempt: row.attempt, writer: row.writer,
      requester: person, transportId: "private-coordinate" });
    assert.equal(row.owner, authority.owner);
    assert.equal(saved.head.fence, 0);
    // The verified registration already completed; ending the non-dispatch fixture does not release its owner.
    beforeHandoff(undefined);
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original), { kind: "silent" });
    await call(observe(), "U", 1);
    assert.deepEqual(abandoned, []);
    assert.deepEqual(await read(), saved);
  });
  await cell("Ruling1: proved owner loss is a separate recovery cut", async ({ call, store, authority, read, abandoned }) => {
    await call(args(), "registered", 1);
    const saved = await read();
    const [coordinate, row] = Object.entries(saved.head.registrations)[0]!;
    assert.deepEqual(abandoned, []);
    const provedLostOwner = { owner: row.owner };
    assert.equal(await store.recoverChannelTagEntries(authority.store, provedLostOwner), "reconciled");
    const recovered = await read();
    assert.deepEqual(recovered, { revision: saved.revision + 1, head: { ...saved.head, fence: saved.head.fence + 1,
      registrations: { [coordinate]: { ...row, stop: "A" } } } });
    await call(observe(), "A", 1, person, 1);
    assert.equal(await store.recoverChannelTagEntries(authority.store, provedLostOwner), "reconciled");
    assert.deepEqual(await read(), recovered);
  });
  await cell("Ruling2: absent key with unreadable capacity refuses without append", async ({ call, beforeWrite, read, abandoned, projections }) => {
    const before = await read();
    assert.equal(before.head.capacity, null);
    let appends = 0;
    beforeWrite(async () => { appends++; return assert.fail("unproved capacity must not reach append"); });
    await call(args(), "V", 0);
    assert.equal(appends, 0);
    assert.deepEqual(await read(), before);
    assert.deepEqual(abandoned, []);
    assert.deepEqual(projections, []);
  }, null);
}

async function rulingFreshProjectionCells() {
  await cell("Ruling3: verified Stop(F) selects F for the failed original", async ({ call, entry, authority, edit, read, route, projections }) => {
    const original = await call(args(), "registered", 1);
    assert.equal(original.kind, "registered");
    const row = (await read()).head.registrations[original.key]!;
    await edit({ registrations: { [original.key]: { ...row, stop: "F" } } });
    const decided = await read();
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original, "failed-projection"), expectedReply(original.transportId, "F"));
    route(false);
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original, "failed-projection"), { kind: "silent" });
    assert.deepEqual(projections, []);
    assert.deepEqual(await read(), decided);
  });
  await cell("Ruling3: late Stop(F) cannot promote a selected U", async ({ call, entry, authority, store, read, edit, beforeHandoff, history, route, projections }) => {
    const original = await call(args(), "registered", 1);
    assert.equal(original.kind, "registered");
    const row = (await read()).head.registrations[original.key]!;
    await edit({ registrations: { [original.key]: { ...row, stop: "F" } } });
    const decided = await read();
    history(false);
    beforeHandoff(async () => { history(true); });
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original, "failed-projection"), expectedReply(original.transportId, "U"));
    history(false);
    route(false);
    beforeHandoff(async () => { history(true); });
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original, "failed-projection"), { kind: "silent" });
    assert.deepEqual(projections, []);
    route(true);
    await call(observe(), "F", 1);
    assert.deepEqual(projections, ["entry:build:cap-1", "handoff:build:cap-1"]);
    assert.equal(await store.recoverChannelTagEntries(authority.store, { owner: row.owner }), "reconciled");
    assert.deepEqual(await read(), decided);
  });
}

async function rulingAppendCells() {
  for (const safe of [true, false]) {
    await cell(`Ruling4: uncertain loser keeps its ${safe ? "U" : "silence"} across recovery`, async (f) => {
      f.beforeWrite(async () => { throw ambiguous(); });
      const empty = await f.read();
      f.beforeHandoff(async () => {
        assert.equal(f.abandoned.length, 1, "relinquish before handoff");
        const winner = await f.entry.enterChannelTagWrite({ ...f.authority, owner: "another-owner" }, {
          raw: enc.encode(JSON.stringify(args({ tag: "team:ops" }))), requester: person, transportId: "winner",
        });
        assert.equal(winner.kind, "registered");
        const won = await f.read();
        assert.equal(won.revision, empty.revision + 1);
        assert.equal(won.head.registrations[winner.key]?.attempt, winner.attempt);
        assert.notEqual(f.abandoned[0]!.attempt, winner.attempt);
        assert.equal(await f.store.recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "reconciled");
        assert.deepEqual(await f.read(), won);
        f.route(safe);
      });
      await f.call(args(), safe ? "U" : "silent", 1);
      assert.deepEqual(f.projections, []);
      const won = await f.read();
      assert.equal(won.head.fence, empty.head.fence);
      assert.equal(won.revision, empty.revision + 1);
      f.route(true);
      await f.call(observe(), "C", 1);
      assert.deepEqual(await f.read(), won);
    });
  }
  await cell("Ruling4: proved loser can observe before selecting uncertainty", async ({ call, beforeWrite, entry, authority, read, abandoned }) => {
    let won: Awaited<ReturnType<Fx["read"]>> | undefined;
    beforeWrite(async (issue) => {
      const winner = await entry.enterChannelTagWrite({ ...authority, owner: "another-owner" }, {
        raw: enc.encode(JSON.stringify(args({ tag: "team:ops" }))), requester: person, transportId: "winner",
      });
      assert.equal(winner.kind, "registered");
      won = await read();
      return issue();
    });
    await call(args(), "C", 1);
    assert.deepEqual(abandoned, []);
    assert.deepEqual(await read(), won);
  });
}

async function rulingProofCells() {
  await cell("Ruling5: historical exclusion and missing proof beat current sight", async ({ call, authority, read, ceiling, projections }) => {
    await call(args(), "registered", 1);
    const saved = await read();
    ceiling("cap-2");
    type Visibility = ReturnType<EntryAuthority["project"]>;
    const current = new Set(["release", "build"]);
    const historical = new Map<string, Visibility>();
    authority.project = (target, cap, cut) => {
      projections.push(`${cut}:${target}:${cap}`);
      if (!current.has(target)) return "absent";
      if (cap === "cap-2") return "visible";
      return cap === "cap-1" ? historical.get(target) ?? "unknown" : "unknown";
    };
    for (const [result, reply] of [["absent", "F"], ["unknown", "U"]] as const) {
      historical.set("release", result);
      historical.set("build", "visible");
      await call(observe({ channel: "release" }), reply, 1);
      assert.deepEqual(projections.splice(0), ["entry:release:cap-1"]);
      historical.set("release", "visible");
      historical.set("build", result);
      await call(observe({ channel: "release" }), reply, 1);
      assert.deepEqual(projections.splice(0), ["entry:release:cap-1", "entry:build:cap-1"]);
    }
    historical.set("build", "visible");
    await call(observe({ channel: "release" }), "C", 1);
    assert.deepEqual(projections, ["entry:release:cap-1", "entry:build:cap-1", "handoff:release:cap-1", "handoff:build:cap-1"]);
    assert.deepEqual(await read(), saved);
  });
  await cell("Ruling6: an unadmitted entry answers D (15.2) on a newly proved safe route", async ({ call, authority, edit, route, beforeHandoff, read, projections }) => {
    await call(args(), "registered", 1);
    const store = authority.store;
    authority.store = {
      ...store,
      historyProved: () => assert.fail("entry D must not check registration history"),
      read: async () => {
        const snapshot = await store.read();
        assert(snapshot);
        const registrations = new Proxy(snapshot.head.registrations, { get: () => assert.fail("entry D must not look up a key") });
        return { ...snapshot, head: { ...snapshot.head, registrations } };
      },
    };
    for (const safe of [true, false]) {
      await edit(led({ [key(person)]: null }));
      const before = await read();
      beforeHandoff(async () => {
        await edit(led({ [key(person)]: "interval-1" }));
        route(true, safe ? person : other);
      });
      await call(args(), safe ? "D" : "silent", 1);
      assert.deepEqual(await read(), { revision: before.revision + 1, head: { ...before.head, members: { [key(person)]: "interval-1" } } });
    }
    assert.deepEqual(projections, []);
  });
}

async function rulingClockCells() {
  await cell("Ruling7: clock contradiction cannot send recovery U to a different route", async ({ call, entry, store, authority, read, edit, route, projections }) => {
    const original = await call(args(), "registered", 1);
    assert.equal(original.kind, "registered");
    await edit({ now: 999 });
    const contradicted = await read();
    route(true, person);
    const registrationStore = authority.store;
    authority.store = { ...registrationStore, read: async () => {
      const snapshot = await registrationStore.read();
      assert(snapshot);
      const registrations = new Proxy(snapshot.head.registrations, {
        get: () => assert.fail("fresh C5 must refuse before looking up its key"),
      });
      return { ...snapshot, head: { ...snapshot.head, registrations } };
    } };
    await call(args({ operationId: uuid(1000, 1) }), "V", 1);
    authority.store = registrationStore;
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original), expectedReply(original.transportId, "U"));
    route(true, other);
    assert.deepEqual(await entry.continueOriginalChannelTagEntry(authority, original), { kind: "silent" });
    assert.equal(await store.recoverChannelTagEntries(authority.store, { owner: authority.owner }), "owed");
    assert.deepEqual(await read(), contradicted);
    assert.deepEqual(projections, []);
  });
}

try {
  await rawCells();
  await boundCells();
  await projectionCells();
  await orderingCells();
  await recoveryCells();
  await rulingRegistrationCells();
  await rulingFreshProjectionCells();
  await rulingAppendCells();
  await rulingProofCells();
  await rulingClockCells();
  check("cell count: 48 behavior cells", passed() + failed() === 48, passed() + failed());
} finally {
  await writer.close();
  await inspector.close();
  await broker.close();
  finish();
}
