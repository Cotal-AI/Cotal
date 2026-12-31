import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { setTimeout as wait } from "node:timers/promises";
import type { NatsConnection } from "@nats-io/transport-node";
import { mintLifecycleUid } from "@cotal-ai/core";
import { logTime } from "../src/channel-tag-log-broker.js";
import { changeKey, closeKey, extendEndDocuments } from "../src/channel-tag-policy-head.js";
import { credRowKey } from "../src/credential-ledger.js";
import { policyDocumentName } from "../src/policy-change-document.js";
import { IssuanceFenced, NotAMember } from "../src/release-policy.js";
import { memberReads } from "./_policy-read-cells.js";
import { entity, managed, openEnd, withHttp, write, type ReleaseCell } from "./_policy-release-world.js";
import { copyStore, finished, fixtureCell, until, wrongReply, type EnforcementFixture, type Root } from "./_policy-enforcement-fixture.js";

const revoked = async (f: EnforcementFixture, root: Root) => assert.equal((await f.row(root))?.state, "revoked");
const runToIdle = async (f: EnforcementFixture) => { const w = f.worker(); w.wake(); await w.idle(); return w; };
const open = async (f: EnforcementFixture, id: string) => assert.equal((await f.snapshot()).head.cut?.changes[changeKey(id)]?.open, true);
const hang = () => new Promise<never>(() => {});
const disconnected = (client: NatsConnection) => until(() => client.isClosed() || undefined, "broker disconnect");

const closes = fixtureCell(async f => {
  const root = await f.agent("target"), sibling = await f.agent("sibling"), owner = await f.root(f.owner);
  const [a, b, sameOwner, person] = await Promise.all([f.dial(root), f.dial(root), f.dial(sibling), f.dial(owner)]);
  assert.equal((await f.row(root))?.state, "active");
  const id = await f.cut(1, [root]);
  const w = await runToIdle(f);
  await Promise.all([disconnected(a), disconnected(b)]);
  await revoked(f, root);
  await finished(f, id);
  assert.equal(w.held().size, 0);
  assert.equal(f.calls[0]?.reply?.kicked, 2);
  await Promise.all([sameOwner.flush(), person.flush()]);
});

const verifies = fixtureCell(async f => {
  const root = await f.agent("verify"), client = await f.dial(root);
  const id = await f.cut(2, [root]);
  const w = f.worker();
  w.wake();
  await until(() => f.calls[0], "initial close");
  await open(f, id);
  await w.idle();
  await disconnected(client);
  assert.equal(f.calls.length, 2);
  const [first, second] = f.calls;
  assert.deepEqual(second!.pairs, first!.pairs);
  assert.equal(second!.reply?.kicked, 0);
  const elapsed = second!.time - first!.time;
  console.log(`POLICY-ENFORCEMENT verification_ms=${Math.round(elapsed)}`);
  assert(elapsed >= 4_000);
  await finished(f, id);
});

const timing = fixtureCell(async f => {
  const root = await f.agent("timing"), control = await f.agent("timing_control"), tolerant = await f.agent("tolerant");
  const base = logTime(f.world.store.log) + 4_000;
  const first = await f.cut(3, [root], { at: base - 4_000 });
  const second = await f.cut(4, [root], { at: base });
  const third = await f.cut(5, [tolerant], { at: base - 2_500 });
  const controlId = await f.cut(6, [control], { at: base - 1_000 });
  f.world.tagged.placementAuthority.setTime(base);
  const w = f.worker({ brokerClockToleranceMs: 1_000 });
  w.wake(); await w.idle();
  const marks = await Promise.all([first, second, third, controlId].map(id => finished(f, id)));
  assert.deepEqual(marks.map(([m]) => m?.state === "closed" && m.targetMissed), [true, false, true, false]);
});

const lateSignIn = fixtureCell(async f => {
  const root = await f.agent("late"), bearer = await f.broker.issue(root, root.credentialId);
  const control = await f.dial(await f.root(f.other));
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let passed = false;
  f.world.hold.afterRelease = async subject => {
    if (subject.kind === "agent" && subject.actor === root.actor) { passed = true; await gate; }
  };
  const connecting = f.broker.dial(bearer);
  void connecting.catch(() => {});
  try {
    await until(() => passed || undefined, "callout's last policy read");
    const id = await f.cut(7, [root]);
    const w = f.worker(); w.wake();
    // Let the first eviction observe the recorded pair before the broker admits it.
    await until(() => f.calls[0]?.reply, "first eviction acknowledgement", 1_500);
    release();
    const client = await connecting;
    await client.flush();
    await w.idle();
    await disconnected(client);
    assert.deepEqual(f.calls.map(c => c.reply?.kicked), [0, 1, 0]);
    await finished(f, id);
    await control.flush();
  } finally { release(); f.world.hold.afterRelease = undefined; }
});

const crashes = fixtureCell(async f => {
  for (const [index, stop] of ["revoke", "evict", "complete"].entries()) {
    const root = await f.agent(`crash${index}`), client = await f.dial(root), id = await f.cut(8 + index, [root]);
    const { policy } = f.world.store;
    let crash: ReturnType<EnforcementFixture["worker"]>;
    crash = f.worker({ store: copyStore(f, { async putRun(run, position, admitted) {
      const result = await policy.putRun(run, position, admitted);
      if (result === "stored" && run.step === stop) void crash.close();
      return result;
    } }) });
    crash.wake(); await crash.idle();
    const stored = await f.world.observer.policy.readRun(root.lifecycleUid);
    assert(stored.status === "read" && stored.run.step === stop);
    await open(f, id);
    const restarted = performance.now();
    const w = await runToIdle(f);
    if (stop === "evict") assert(f.calls.at(-1)!.time - restarted >= 4_000);
    assert.equal(w.held().size, 0);
    await disconnected(client); await revoked(f, root); await finished(f, id);
  }
});

const grows = fixtureCell(async f => {
  const root = await f.agent("growing"), added = await f.siblingRoot(root), client = await f.dial(root);
  const first = await f.cut(11, [root]), w = f.worker();
  w.wake();
  await until(async () => {
    const run = await f.world.observer.policy.readRun(root.lifecycleUid);
    return run.status === "read" && run.run.step === "evict" ? run.run : undefined;
  }, "first run window");
  const second = await f.cut(12, [added]);
  await open(f, second);
  await w.idle();
  await disconnected(client); await revoked(f, root); await revoked(f, added);
  await finished(f, first); await finished(f, second);
  const run = await f.world.observer.policy.readRun(root.lifecycleUid);
  assert(run.status === "read" && run.run.ids.length === 2);
});

const badReplies = fixtureCell(async f => {
  const root = await f.agent("daemon"), client = await f.dial(root);
  const id = await f.cut(13, [root]);
  let requests = 0;
  const w = f.worker({ evict: async (principal, pairs) => {
    requests++;
    if (requests === 1) return { ...wrongReply(principal), principal: `${principal}_other`, verifiedGone: true, scanComplete: true };
    if (requests === 2) return { ...wrongReply(principal), verifiedGone: true };
    if (requests === 3) return { ...wrongReply(principal), scanComplete: true, remaining: 1 };
    return f.evict(principal, pairs);
  } });
  w.wake();
  for (let count = 1; count <= 3; count++) {
    await until(() => requests === count && w.held().has(root.lifecycleUid) || undefined, `daemon refusal ${count}`);
    await open(f, id);
    await assert.rejects(f.world.plane.mintConnectCredential(root), IssuanceFenced);
  }
  await until(async () => (await f.document(id)).obligations[0]?.mark.state === "closed" || undefined, "automatic retry", 20_000);
  assert.equal(requests, 5);
  await disconnected(client);
});

async function proveIndependentRevocation(f: EnforcementFixture, stuckCount: number, sequence: number) {
  const roots = await Promise.all(Array.from({ length: stuckCount + 1 }, (_, index) => f.agent(`hung${sequence}_${index}`)));
  const control = roots.at(-1)!, clients = await Promise.all(roots.map(f.dial));
  const stuck = new Set(roots.slice(0, -1).map(row => `${row.owner}.${row.actor}`));
  const id = await f.cut(sequence, roots);
  const w = f.worker({ evict: (principal, pairs) => stuck.has(principal) ? hang() : f.evict(principal, pairs) });
  const start = performance.now();
  try {
    w.wake();
    await until(async () => (await f.row(control))?.state === "revoked" || undefined, "independent revocation", 5_000);
    assert(performance.now() - start < 5_000);
    if (stuckCount === 1) {
      await until(async () => (await f.document(id)).obligations.some(row => row.lifecycle === control.lifecycleUid && row.mark.state === "closed") || undefined,
        "independent settlement");
      await disconnected(clients.at(-1)!);
      await clients[0]!.flush();
    }
    await open(f, id);
  } finally { await w.close(); }
}
const stuckDaemon = fixtureCell(async f => { await proveIndependentRevocation(f, 1, 14); await proveIndependentRevocation(f, 9, 15); });

const damage = fixtureCell(async f => {
  const missing = await f.agent("missing"), garbled = await f.agent("garbled"), restart = await f.agent("restart");
  const readable = await f.siblingRoot(garbled, ["session.garbled"]);
  const id = await f.cut(16, [{ ...missing, credentialId: mintLifecycleUid() }, missing, garbled, readable, restart]);
  await f.authKv.update(credRowKey(garbled.lifecycleUid, garbled.credentialId), Buffer.from("{"),
    (await f.authKv.get(credRowKey(garbled.lifecycleUid, garbled.credentialId)))!.revision);
  const runs = `$KV.cotal_policy_runs_${f.world.account.space}`;
  await f.world.store.log.manager.jetstream().publish(`${runs}.${restart.lifecycleUid}`, Buffer.from("{"));
  const w = await runToIdle(f);
  assert.match(w.held().get(missing.lifecycleUid) ?? "", /^revoke: missing credential row/);
  assert.match(w.held().get(garbled.lifecycleUid) ?? "", /^revoke:/);
  await Promise.all([missing, readable, restart].map(row => revoked(f, row)));
  const { obligations } = await f.document(id);
  assert.equal(obligations.length, 3);
  assert.deepEqual(obligations.filter(row => row.mark.state === "closed").map(row => row.lifecycle), [restart.lifecycleUid]);
  await open(f, id);
  const next = await f.agent("replacement");
  assert.notEqual(next.lifecycleUid, missing.lifecycleUid);
  await (await f.dial(next)).flush();
  await w.close();
  await damagedDocument(f, true);
  await damagedDocument(f, false);
});

async function damagedDocument(f: EnforcementFixture, inject: boolean) {
  const n = inject ? 28 : 30;
  const bad = await f.agent(`document${n}`), good = await f.agent(`readable${n}`);
  const [delayed, client] = await Promise.all([f.dial(bad), f.dial(good)]);
  const badId = await f.cut(n, [bad]), goodId = await f.cut(n + 1, [good]);
  const snapshot = await f.snapshot(), entry = snapshot.head.cut?.changes[changeKey(badId)];
  assert(entry);
  const name = policyDocumentName(badId, entry.document), { policy } = f.world.store;
  let corruptRead = inject;
  const corrupt = f.worker({ store: copyStore(f, { async readDocuments(names) {
    const read = await policy.readDocuments(names);
    if (corruptRead && read.status === "read" && Object.hasOwn(read.documents, name)) return { ...read, documents: { ...read.documents, [name]: Buffer.from("{") } };
    return read;
  } }) });
  const start = performance.now();
  corrupt.wake();
  await until(async () => (await f.row(good))?.state === "revoked" || undefined, "readable change revocation", 5_000);
  console.log(`POLICY-ENFORCEMENT damaged_document=${inject} independent_revocation_ms=${Math.round(performance.now() - start)}`);
  await disconnected(client); await corrupt.idle();
  if (inject) {
    assert.match(corrupt.held().get(`change ${badId}`) ?? "", /change document unreadable/);
    assert.match(corrupt.held().get(good.lifecycleUid) ?? "", /cannot settle: change .* unreadable/);
    await open(f, badId); await open(f, goodId); await delayed.flush();
    await assert.rejects(f.world.plane.mintConnectCredential(good), IssuanceFenced);
    corruptRead = false;
    // The repaired change starts its own release window, so it settles later than the readable one.
    for (const id of [goodId, badId])
      await until(async () => (await f.document(id)).obligations[0]?.mark.state === "closed" || undefined, "repaired change settlement", 20_000);
  }
  await disconnected(delayed); await finished(f, badId); await finished(f, goodId);
  await corrupt.close();
}

const monotonic = fixtureCell(async f => {
  const root = await f.agent("wallclock"), client = await f.dial(root), id = await f.cut(17, [root]);
  const now = Date.now;
  let moved = false;
  const w = f.worker({ async sleep(ms, signal) {
    moved = true;
    Date.now = () => now() - 3_600_000;
    try { await wait(ms, undefined, { signal }); } finally { Date.now = now; }
  } });
  try { w.wake(); await w.idle(); }
  finally { Date.now = now; }
  assert(moved);
  assert(f.calls[1]!.time - f.calls[0]!.time >= 4_000);
  await disconnected(client); await finished(f, id);
});

const twoWorkers = fixtureCell(async f => {
  const root = await f.agent("shared"), client = await f.dial(root), control = await f.dial(await f.root(f.other));
  const id = await f.cut(18, [root]);
  const before = (await f.snapshot()).position.sequence;
  const a = f.worker(), b = f.worker(); a.wake(); b.wake();
  await Promise.all([a.idle(), b.idle()]);
  assert.equal((await f.snapshot()).position.sequence, before + 1);
  // A worker that lost a write to the other one says why and looks again after a second.
  await until(() => a.held().size + b.held().size === 0 || undefined, `both workers to be done: ${[...a.held().values(), ...b.held().values()].join("; ")}`, 10_000);
  assert.equal((await f.snapshot()).position.sequence, before + 1);
  await disconnected(client); await control.flush(); await finished(f, id);
});

const batch = fixtureCell(async f => {
  const roots = await Promise.all(Array.from({ length: 11 }, (_, i) => f.agent(`batch${i}`)));
  const [stuck, ...rest] = roots;
  const id = await f.cut(19, [{ ...stuck!, credentialId: mintLifecycleUid() }, ...rest]);
  const before = (await f.snapshot()).position.sequence;
  const w = await runToIdle(f);
  assert.equal(w.held().size, 1);
  await open(f, id);
  const doc = await f.document(id);
  const closed = doc.obligations.flatMap(row => row.mark.state === "closed" ? [row.mark.close] : []);
  assert.equal(closed.length, 10);
  const writes = (await f.snapshot()).position.sequence - before;
  assert.equal(new Set(closed).size, writes);
  assert(writes < closed.length, "at least one write settles several runs");
});

const newCut = fixtureCell(async f => {
  const old = await f.agent("old_window"), next = await f.agent("next_window");
  const [a, b] = await Promise.all([f.dial(old), f.dial(next)]);
  const first = await f.cut(20, [old]), w = f.worker(); w.wake(); await disconnected(a);
  const second = await f.cut(21, [next]); w.wake();
  await disconnected(b);
  await open(f, first);
  await w.idle(); await finished(f, first); await finished(f, second);
  assert(f.calls[1]!.time - f.calls[0]!.time < 4_000);
});

const groups = fixtureCell(async f => {
  const root = await f.agent("many"), control = await f.dial(await f.root(f.other)), clients: NatsConnection[] = [];
  for (let start = 0; start < 300; start += 10) clients.push(...await Promise.all(Array.from({ length: 10 }, () => f.dial(root))));
  assert.equal(clients.length, 300);
  const id = await f.cut(22, [root]), start = performance.now();
  await runToIdle(f);
  assert.deepEqual(f.calls.map(call => call.pairs.length), [256, 44, 256, 44]);
  assert.deepEqual(f.calls.map(call => call.reply?.kicked), [256, 44, 0, 0]);
  console.log(`POLICY-ENFORCEMENT connections=300 requests=${f.calls.length} duration_ms=${Math.round(performance.now() - start)}`);
  await Promise.all(clients.map(disconnected));
  await control.flush(); await finished(f, id);
});

const standing = fixtureCell(async f => {
  const root = await f.root(f.owner), client = await f.dial(root), control = await f.dial(await f.root(f.other));
  let held: Awaited<ReturnType<typeof openEnd>> | undefined;
  f.world.hold.beforeRelease = async () => { held = await openEnd(f.world, root.owner, 23); await held.commit(true); };
  try { await assert.rejects(f.world.plane.mintConnectCredential({ ...root, interactive: true }), NotAMember); }
  finally { f.world.hold.beforeRelease = undefined; }
  assert.equal((await f.row(root))?.state, "active");
  await client.flush();
  assert(held);
  const id = held.changeId;
  await write(f.world, (head, docs) => closeKey(head, docs, { changeId: id, person: root.owner, token: f.world.change.nextToken(),
    obligations: [{ principal: entity(root.owner), lifecycle: root.lifecycleUid, superseded: [root.credentialId], readSteps: true, replace: false }] },
  new Map([[root.owner, [{ lifecycle: root.lifecycleUid, credentialId: root.credentialId }]]]), { lifecycles: new Map([[root.lifecycleUid, root.owner]]), agents: new Map() }), extendEndDocuments);
  await runToIdle(f);
  await revoked(f, root); await disconnected(client); await finished(f, id);
  await control.flush();
});

const denyOld = fixtureCell(async f => {
  const grant = managed(f.world, f.owner.owner, "revoked"), root = await f.root(grant), bearer = await f.broker.issue(root, root.credentialId);
  const client = await f.broker.dial(bearer), id = await f.cut(24, [root]);
  await runToIdle(f); await finished(f, id); await disconnected(client);
  await assert.rejects(f.broker.dial(bearer), /authorization/i);
  assert.match(f.broker.logs.at(-1) ?? "", /a revoked credential does not connect/);
  await withHttp(f.world, async routes => {
    const response = await routes.post({ owner: grant.owner, actor: grant.actor, actorToken: grant.actorToken });
    assert.equal(response.status, 401);
    assert.match((await response.json() as { error: string }).error, /rotating a root credential is the family-revoke barrier/);
  });
  await revoked(f, root);
  await (await f.dial(await f.root(f.other))).flush();
});

const dormant: ReleaseCell = async () => {
  const directory = new URL("../src/", import.meta.url);
  const module = /["'][^"']*channel-tag-enforcement\.js["']/;
  const names = readdirSync(directory).filter(name => name.endsWith(".ts"));
  assert(names.includes("channel-tag-enforcement.ts"));
  assert.deepEqual(names.filter(name => module.test(readFileSync(new URL(name, directory), "utf8"))), []);
  assert(module.test(readFileSync(new URL("./_policy-enforcement-fixture.ts", import.meta.url), "utf8")));
};

const cost = fixtureCell(async f => {
  for (const count of [1, 20]) {
    const roots = await Promise.all(Array.from({ length: count }, (_, index) => f.agent(`cost${count}_${index}`)));
    await Promise.all(roots.map(f.dial));
    const id = await f.cut(26 + count, roots);
    const before = f.world.tagged.writer.nc.stats().outMsgs, calls = f.calls.length, start = performance.now();
    await runToIdle(f);
    console.log(`POLICY-ENFORCEMENT records=${count} store_requests=${f.world.tagged.writer.nc.stats().outMsgs - before} daemon_requests=${f.calls.length - calls} duration_ms=${Math.round(performance.now() - start)}`);
    await finished(f, id, count);
  }
});

export const enforcementCells: readonly [string, ReleaseCell][] = [
  ["two old connections close while the owner and sibling stay live", closes],
  ["verification reads the same pairs after the release window", verifies],
  ["the close target uses the time of each change and the broker tolerance", timing],
  ["a response in the old window is caught and verified again", lateSignIn],
  ["a crash after each stored step resumes without another settlement", crashes],
  ["a growing record includes the new root and settles both changes", grows],
  ["incomplete and foreign replies hold, then retry automatically", badReplies],
  ["unanswered eviction does not take a revocation place", stuckDaemon],
  ["damaged rows and documents hold; a damaged run is replaced at its position", damage],
  ["a backward wall clock does not shorten the release window", monotonic],
  ["two workers settle once", twoWorkers],
  ["one stuck lifecycle does not hold ten completed lifecycles", batch],
  ["a new change closes connections while an old window is running", newCut],
  ["300 connections are sent in groups of 256 and 44", groups],
  ["the membership-end sweep can name a root kept by the fast path", standing],
  ["old bearer and exchange keep the ordinary revoked-root refusals", denyOld],
  ["a member's history reader is removed and purge holds without a retry timer", memberReads],
  ["no shipped file starts the worker", dormant],
  ["measure requests and time for one record and twenty", cost],
];
