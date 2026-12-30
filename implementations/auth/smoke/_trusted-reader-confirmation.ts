import assert from "node:assert/strict";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { leaseKey, mintCreds, newIdentity, openDeliveryRegistry, ReadRulesWork } from "@cotal-ai/core";
import { deliveryCredsKey } from "@cotal-ai/workspace";
import { confirmReadRules } from "../../delivery/src/confirm-read-rules.js";
import { makeTrustedReader } from "../src/barrier-evict.js";
import { changeKey } from "../src/channel-tag-policy-head.js";
import { finished, until, type EnforcementFixture } from "./_policy-enforcement-fixture.js";
import { planEnd, queued } from "./_policy-read-fixture.js";
import { copiedThrough, deliveryAdmin, inbox, readerCell, rulesFor, startReader, withSeats } from "./_trusted-reader-fixture.js";

const waitsForCopy = readerCell(async f => {
  const live = rulesFor(f), confirm = makeTrustedReader(deliveryAdmin(f));
  let release!: () => void, entered = false, proofs = 0;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const daemon = await startReader(f, { ...live,
    readAt: async position => { proofs++; return live.readAt(position); },
    async decide(reader) {
      if (reader.owner === f.owner.owner && !entered) { entered = true; await hold; }
      return live.decide(reader);
    },
  });
  try {
    await withSeats(f, async (a, b) => {
      const { position } = await f.snapshot();
      await assert.rejects(() => confirm({ ...position, sequence: position.sequence + 1 }), /position was not proved/);
      await inbox(f, a.root, "held");
      await until(() => entered || undefined, "copy entered the stored-rules lookup");
      let answered = false;
      const answer = confirm(position).finally(() => { answered = true; });
      await until(() => proofs === 2 || undefined, "second confirmation read");
      assert.equal(answered, false);
      release();
      assert.equal(await answer, true);
      await copiedThrough(f, (await inbox(f, b.root, "peer")).seq);
      assert.deepEqual(await Promise.all([a.queue.count(), b.queue.count()]), [1, 1]);

      // Use the fixture's leader connection to remove this isolated shard's lease during readAt.
      const kv = await openDeliveryRegistry(f.world.tagged.writer.nc, f.registry.space);
      await f.cut(1410, [a.root]);
      const newer = (await f.snapshot()).position;
      assert(newer.sequence > position.sequence);
      const original = live.readAt;
      live.readAt = async requested => {
        const ok = await original(requested), row = await kv.get(leaseKey(0));
        assert(row?.operation === "PUT");
        await kv.delete(leaseKey(0), { previousSeq: row.revision });
        return ok;
      };
      await assert.rejects(() => confirm(newer), /lease changed|not serving|no responders|inventory is unsettled/i);
    });
  } finally { release(); await daemon.close().catch(() => {}); }
  const { position } = await f.snapshot();
  await assert.rejects(() => confirm(position), /no responders|timeout/i);
  await expiry(f);
});

async function expiry(f: EnforcementFixture) {
  const rules = rulesFor(f), { position } = await f.snapshot();
  const first = { serverId: "fixture", cid: 1, incarnation: "holder", acquiredAt: 1_000 };
  let holder: typeof first | undefined = first;
  let now = 2_000, sweeps = 0;
  const work = new ReadRulesWork();
  const base = { rules, work, holder: async () => holder, now: () => now, async closePredecessors() {
    sweeps++;
    now += 5_000;
    return true;
  } };
  const local = confirmReadRules({ ...base, predecessorLinkLifetimeMs: 0 });
  work.link(new Date(8_000).toISOString());
  await assert.rejects(() => local(position), /until second 8$/);
  work.link(new Date(60_000).toISOString());
  now = 8_000;
  assert.deepEqual(await local(position), { confirmed: position });
  await f.cut(1411, [await f.agent("expiry_next")]);
  const higher = (await f.snapshot()).position;
  assert(higher.sequence > position.sequence);
  await assert.rejects(() => local(higher), /until second 60$/);
  assert.deepEqual(await local(position), { confirmed: position });

  const restarted = confirmReadRules({ ...base, work: new ReadRulesWork(), predecessorLinkLifetimeMs: 3_000 });
  await assert.rejects(() => restarted(position), /until second 16$/);
  holder = { ...first, cid: 2 };
  now = 15_999;
  await assert.rejects(() => restarted(position), /until second 16$/);
  assert.equal(sweeps, 2);
  now = 16_000;
  assert.deepEqual(await restarted(position), { confirmed: position });

  holder = undefined;
  await assert.rejects(() => restarted(position), /lease is not held/);
  holder = { ...first, acquiredAt: 17_000, cid: 3 };
  now = 17_000;
  await assert.rejects(() => restarted(position), /until second 25$/);
  assert.equal(sweeps, 3);
  now = 25_000;
  assert.deepEqual(await restarted(position), { confirmed: position });
}

const predecessor = readerCell(async f => {
  const daemon = await startReader(f, rulesFor(f)), { account, broker } = f.world;
  const creds = await account.store.get(deliveryCredsKey(account.space, { injected: true }));
  assert(creds);
  const dial = (material: string) => connect({ servers: broker.servers, reconnect: false, authenticator: credsAuthenticator(new TextEncoder().encode(material)) });
  const old = await dial(creds), other = await dial(await mintCreds(account.auth, newIdentity(), "delivery"));
  try {
    const own = () => daemon.nativeConnections().filter(row => row.label === "endpoint" || row.label === "timer-writer");
    const bindings = own();
    assert.equal(bindings.length, 2);
    assert(bindings.every(binding => old.info?.client_id !== binding.cid));
    assert.equal(await makeTrustedReader(deliveryAdmin(f))((await f.snapshot()).position), true);
    await until(() => old.isClosed() || undefined, "same service's extra socket closed");
    await other.flush();
    assert.deepEqual(own(), bindings);
  } finally { await Promise.all([old.close(), other.close(), daemon.close()]); }
});

const olderDaemon = readerCell(async f => {
  const daemon = await startReader(f);
  try {
    await withSeats(f, async (a, b) => {
      const [queue, peer] = await Promise.all([queued(f, a.root, "older"), queued(f, b.root, "peer")]);
      const end = await planEnd(f, 1408, [a.root]);
      await end.commit();
      const worker = f.worker({ trustedReader: makeTrustedReader(deliveryAdmin(f)) });
      worker.wake();
      await worker.idle();
      assert.match(worker.held().get(a.root.lifecycleUid) ?? "", /confirmReadRules.*not supported/);
      assert.equal((await f.snapshot()).head.cut?.changes[changeKey(end.changeId)]?.open, true);
      assert.deepEqual(await Promise.all([queue.count(), peer.count()]), [1, 1]);
    });
  } finally { await daemon.close(); }
});

const shippedConfirmation = readerCell(async f => {
  const daemon = await startReader(f, rulesFor(f));
  try {
    await withSeats(f, async (a, b) => {
      await inbox(f, a.root, "before");
      await copiedThrough(f, (await inbox(f, b.root, "peer-before")).seq);
      assert.deepEqual(await Promise.all([a.queue.count(), b.queue.count()]), [1, 1]);
      const end = await planEnd(f, 1409, [a.root]);
      await end.commit();
      const worker = f.worker({ trustedReader: makeTrustedReader(deliveryAdmin(f)) });
      worker.wake();
      await worker.idle();
      assert.deepEqual([...worker.held()], []);
      await finished(f, end.changeId);
      await inbox(f, a.root, "after");
      await copiedThrough(f, (await inbox(f, b.root, "peer-after")).seq);
      assert.deepEqual(await Promise.all([a.queue.count(), b.queue.count()]), [0, 2]);
    });
  } finally { await daemon.close(); }
});

export const confirmationCells = [
  ["confirm waits for a copy, checks position and lease, and refuses live links", waitsForCopy],
  ["first confirmation closes the predecessor but preserves both controls", predecessor],
  ["an older daemon cannot release the worker", olderDaemon],
  ["the shipped confirmation releases the ended queue with no new copies", shippedConfirmation],
] as const;
