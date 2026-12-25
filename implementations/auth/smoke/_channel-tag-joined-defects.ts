import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { firstCreatorProof } from "../src/channel-tag-entry.js";
import { pinnedChannelTagAuthority } from "../src/channel-tag-policy.js";
import { proposeTagSave } from "../src/channel-tag-save-records.js";
import { recoverChannelTagEntries, type RegistrationSnapshot } from "../src/channel-tag-store.js";
import type { StoredTagTerminal } from "../src/channel-tag-terminal.js";
import { decide, fixture, fixtureAudit, memberKey, operationId, person, pin, policyModule, reply, revision, type Fixture } from "./_channel-tag-decision-fixture.js";
import { effectFixture } from "./channel-tag-decision-effects.js";
import type { HostedAuthAccount, HostedAuthFixture } from "./_hosted-auth-fixture.js";
import { RequestFixtureAuthority } from "./_channel-tag-log-proof.js";
import { neutralSave } from "./_channel-tag-save-process.js";
import { eventHeader, retained } from "./_channel-tag-saved-request.js";

const previousRevision = "9007199254740992";
const nextRevision = "9007199254740994";

async function landedSaveStaysSilent(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const variant of ["visible", "hidden", "left"] as const) {
    const { f } = await effectFixture(broker, account, neutralSave);
    try {
      const original = await f.register(person, "7");
      const before = await f.read(), basis = await pin(f);
      if (variant === "hidden") f.beforeHandoff(() => f.setVisibility("absent"));
      if (variant === "left") f.beforeHandoff(() => f.editHere(head => ({ ...head, members: { ...head.members, [memberKey]: "interval-2" } })));
      const result = await decide(f, original, basis);
      const after = await f.read();
      const terminal = after.head.registrations[original.key]?.terminal;
      assert.equal(terminal?.kind, "stored", `${variant}: the Save landed`);
      assert.equal(after.position, before.position + (variant === "left" ? 3 : 2), `${variant}: marker, Save${variant === "left" ? " and the member edit" : ""}`);
      if (variant === "visible") {
        assert.deepEqual(result, { kind: "stored", terminal, application: { kind: "reply", reply: { v: 1, id: original.transportId, ok: true,
          data: { mutation: "stored", enforcement: "not-required", replacement: "not-required" } } } });
      } else {
        assert.deepEqual(result, { kind: "unresolved", application: { kind: "silent" } }, `${variant}: a silent application discloses no stored result`);
      }
      assert.deepEqual(await f.read(), after);
    } finally { await f.close(); }
  }
}

async function recoveryNeedsHistory(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account, { capacity: 1 });
  try {
    const original = await f.register();
    const before = await f.read();
    f.loseOwner();
    assert.deepEqual(await decide(f, original, await pin(f)), { kind: "unresolved", application: reply(original.transportId, "U") });
    f.withholdHistory();
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
    assert.deepEqual(await f.read(), before, "recovery without proved history appends nothing");
    f.restoreHistory();
    // Changed: recovery no longer initiates a new cleanup append (no supported acceptance-bound proof in this revision); the earlier healthy dispatch remains historical evidence for the pre-dispatch guard.
    assert.equal(await recoverChannelTagEntries(f.authority.store, f.abandoned[0]!), "owed");
    assert.equal((await f.read()).position, before.position + 2);
  } finally { await f.close(); }
}

async function recoveryNeedsOrder(broker: HostedAuthFixture, account: HostedAuthAccount) {
  for (const variant of ["rollback", "policy-version"] as const) {
    const g = await fixture(broker, account);
    try {
      await g.register();
      g.loseOwner();
      if (variant === "rollback") {
        await g.editFixtureHead(head => ({ ...head, policy: { ...head.policy as object, revision: nextRevision } }));
        await g.editFixtureHead(head => ({ ...head, policy: { ...head.policy as object, revision } }));
      } else {
        await g.editFixtureHead(head => ({ ...head, policyVersion: 2 }));
      }
      const edited = await g.read();
      const recovery = recoverChannelTagEntries(g.authority.store, { owner: g.authority.owner });
      if (variant === "rollback") assert.equal(await recovery, "owed");
      else await assert.rejects(() => recovery, /ChannelTagStoreUnsupported/);
      assert.deepEqual(await g.read(), edited, `${variant}: recovery appends nothing`);
    } finally { await g.close(); }
  }
}

async function terminalNeedsProof(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f = await fixture(broker, account);
  try {
    const original = await f.register(person, previousRevision);
    const before = await f.read(), basis = await pin(f);
    const nc = f.writer.nc, request = nc.request;
    let terminalSends = 0;
    nc.request = async function(subject, data, options) {
      const transition = options?.headers?.get(eventHeader)?.split(":", 1)[0];
      if (subject === f.subject && transition === "terminal") terminalSends++;
      const ack = await request.call(this, subject, data, options);
      if (subject === f.subject && transition === "prepare") f.withholdHistory();
      return ack;
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: reply(original.transportId, "U") }); }
    finally { nc.request = request; }
    assert.equal(terminalSends, 0, "history withdrawn after the marker: no terminal is sent");
    assert.deepEqual(await f.read(), { ...before, position: before.position + 1 });
    const [marker] = await retained(f, before.position + 1);
    assert.equal(marker?.header?.get(eventHeader)?.split(":", 1)[0], "prepare");
  } finally { await f.close(); }
}

async function seamNeedsCreator(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    const first = await f.register(person, "7");
    const second = await f.register(person, "7", "team:eng", operationId.replace(/1$/, "2"));
    const basis = await pin(f);
    const binding = pinnedChannelTagAuthority(basis!);
    assert(binding?.commitRegisteredTagMutation && f.pinnedStore);
    const snapshot = await f.pinnedStore.read();
    assert(snapshot);
    const row = snapshot.head.registrations[second.key]!;
    const proposal = proposeTagSave(snapshot.head, row, 1000, undefined)!;
    const terminal: StoredTagTerminal = { kind: "stored", phase: "projected", at: 1000, predecessor: snapshot.revision, revision: "7", ceiling: "cap-2", ...proposal,
      work: { gains: [], losses: [], controls: [], native: [], charges: { member: null, outside: null } } };
    const before = await f.read();
    const checked = { authority: "a1", sources: "s1", effect: "e1" };
    const own = firstCreatorProof(second), foreign = firstCreatorProof(first);
    assert(own && foreign);
    const owner = () => f.authority.owner;
    await assert.rejects(() => binding.commitRegisteredTagMutation!(snapshot, second.key, terminal, foreign, owner, checked), /ChannelTagCreatorUnproved/);
    await assert.rejects(() => binding.commitRegisteredTagMutation!(snapshot, second.key, terminal, own, () => null, checked), /ChannelTagCreatorUnproved/);
    assert.deepEqual(await f.read(), before, "another registration's proof or a lost owner appends nothing");
    assert.equal(await binding.commitRegisteredTagMutation(snapshot, second.key, terminal, own, owner, checked), "landed");
    assert.equal((await f.read()).position, before.position + 2);
  } finally { await f.close(); }
}

async function inspectNeedsProof(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const { f } = await effectFixture(broker, account, neutralSave);
  try {
    assert(policyModule);
    const original = await f.register(person, "7");
    const basis = await pin(f);
    const binding = pinnedChannelTagAuthority(basis!);
    assert(binding?.inspectSaveAttempt);
    const other = await policyModule.openChannelTagPolicyStore({ ...f.openOptions, ...f.inspector });
    const nc = f.writer.nc, request = nc.request;
    let marker: RegistrationSnapshot | undefined;
    f.placementAuthority.beforeAccept = async cut => { if (cut.kind === "save") marker = await other.read(); };
    nc.request = async function(subject, data, options) {
      if (subject === f.subject && options?.headers?.get(eventHeader)?.startsWith("save:")) {
        assert(marker);
        assert.equal(await other.append(marker, { ...marker.head, fence: marker.head.fence + 1 }), "landed");
      }
      return request.call(this, subject, data, options);
    };
    try { assert.deepEqual(await decide(f, original, basis), { kind: "unresolved", application: { kind: "silent" } }); }
    finally { nc.request = request; }
    const ticket = f.abandoned[0]!;
    const after = await f.read();
    assert.equal(await binding.inspectSaveAttempt(ticket), "excluded");
    f.withholdHistory();
    assert.equal(await binding.inspectSaveAttempt(ticket), "unresolved");
    assert.deepEqual(await f.read(), after);
    f.restoreHistory();
    assert.equal(await binding.inspectSaveAttempt(ticket), "excluded");
    assert.equal(await binding.inspectSaveAttempt({ ...ticket, basis: after.position + 5 }), "excluded", "inspection reads the key and the attempt; the basis is not read");
    assert.equal(await binding.inspectSaveAttempt({ ...ticket, attempt: randomUUID() }), "unresolved", "an attempt that is not the registration's proves nothing");
    assert.equal(await binding.inspectSaveAttempt({ ...ticket, key: `${ticket.key}x` }), "unresolved", "a key that is not the registration's proves nothing");
    assert.deepEqual(await f.read(), after);
  } finally { await f.close(); }
}

async function genesisPreflight(broker: HostedAuthFixture, account: HostedAuthAccount) {
  const f: Fixture = await fixture(broker, account);
  try {
    assert(policyModule);
    const before = await f.read();
    const limits = { maxMessages: 64, maxBytes: 48 * 1024 * 1024, maxMessageSize: 512 * 1024 };
    const placement = new RequestFixtureAuthority(limits);
    const incarnation = randomUUID(), space = `${f.openOptions.space}-genesis`;
    const init = { ...f.openOptions, space, incarnation, proofs: { authority: placement, witness: placement.witness }, ...f.writer };
    const { audit: _audit, ...oldHead } = before.head;
    const seed = { ...oldHead, space, incarnation };
    const stream = `KV_cotal_tag_operations_${space}`, subject = `$KV.cotal_tag_operations_${space}.entry.v1`;
    for (const unreadable of [{ ...seed, v: 2 }, { ...seed, members: [] }, { ...seed, agents: [] }]) {
      await assert.rejects(() => policyModule!.provisionChannelTagPolicyStore(init, unreadable as unknown as typeof seed, limits, 48 * 1024 * 1024), /invalid first-use genesis/);
      await assert.rejects(() => f.manager.streams.info(stream), /stream not found/i);
      await assert.rejects(() => f.manager.streams.info(`KV_cotal_tag_audit_${space}`), /stream not found/i);
    }
    await policyModule.provisionChannelTagPolicyStore(init, seed, limits, 48 * 1024 * 1024);
    const genesis = await f.manager.streams.getMessage(stream, { last_by_subj: subject });
    assert(genesis);
    const audit = await fixtureAudit(f.manager, account.accountPublicKey, space, incarnation);
    assert.deepEqual({ position: genesis.seq, head: genesis.json() }, { position: 1, head: { ...seed, audit } });
    await f.manager.streams.delete(stream);
    await f.manager.streams.delete(`KV_cotal_tag_audit_${space}`);
  } finally { await f.close(); }
}

export function joinedDefectCells(broker: HostedAuthFixture, account: HostedAuthAccount) {
  return [
    ["P1 a landed Save is returned as stored only with a replied application", () => landedSaveStaysSilent(broker, account)],
    ["P1 recovery needs proved history", () => recoveryNeedsHistory(broker, account)],
    ["P1 recovery needs the pinned revision order and the policy version", () => recoveryNeedsOrder(broker, account)],
    ["P1 a prepared terminal is not sent once history is no longer proved", () => terminalNeedsProof(broker, account)],
    ["P1 the Save commit seam refuses another registration's creator proof", () => seamNeedsCreator(broker, account)],
    ["P1 inspecting a Save attempt needs proved history", () => inspectNeedsProof(broker, account)],
    ["P1 an unreadable genesis is refused before the first-use claim", () => genesisPreflight(broker, account)],
  ] as const;
}
