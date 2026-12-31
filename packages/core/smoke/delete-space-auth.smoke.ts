/**
 * `deleteSpace` on a real JWT broker (#2658). Before, every delete under auth was refused and
 * swallowed: the console passed its `admin` credential, which holds no `STREAM.DELETE`, and
 * `deleteSpace` dropped each refusal, so a space delete reported success and kept every stream.
 *
 *  1. A credential that cannot delete is refused loudly: `deleteSpace` throws, and every stream the
 *     space had is still there.
 *  2. The space's trust material deletes it: `deleteSpace` mints its own `teardown`, and no stream
 *     of the space is left.
 *  3. A second delete of the gone space resolves, because a stream that is not found is not a
 *     refusal.
 *
 * Run: pnpm smoke:delete-space-auth   (needs nats-server on PATH)
 */
import { spawn } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, PermissionViolationError, RequestError } from "@nats-io/transport-node";
import { JetStreamApiCodes, JetStreamApiError, jetstream, jetstreamManager } from "@nats-io/jetstream";
import {
  canonicalBackupStreamConfig, createSpaceAuth, deleteSpace, displayLabelStream, displayLabelStreamConfig, isReachable, isStreamNotFound, mintCreds, mintLifecycleUid, newIdentity,
  ensureTransferStore, objectStoreStream, pluginFanoutDurableConfig, serverConfig, setupSpaceStreams, transferBucket,
  purgeTransferStreams,
  displayLabelBucket, openDisplayLabelBucket, readDisplayLabels, spaceDeletionStreams, standaloneConnectOpts, writeDisplayLabels,
} from "../src/index.js";
import { PLUGIN_CHANNEL_ROOT, PLUGIN_FANOUT_DURABLE, pluginChannelStream, pluginChannelSubject } from "../src/plugin-channel-route.js";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, emitSentinel, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";
import { openSigned } from "./_snapshot-ack.js";

let passed = 0, failed = 0;
async function check(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); passed++; console.log(`  ✓ ${name}`); }
  catch (error) { failed++; console.error(`  ✗ FAIL: ${name}`, error); }
}
function expect(cond: boolean, detail: unknown): void {
  if (!cond) throw new Error(JSON.stringify(detail));
}

const space = "delspace";
const auth = await createSpaceAuth(space);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

/** The space's deletion targets that exist, read under a `teardown` credential (it holds `STREAM.INFO`). */
async function present(): Promise<string[]> {
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds: await mintCreds(auth, newIdentity(), "teardown", { lifecycleUid: mintLifecycleUid() }), tls: false }) });
  try {
    const jsm = await jetstreamManager(nc, { timeout: 3_000 });
    const found: string[] = [];
    for (const s of spaceDeletionStreams(space)) {
      try {
        await jsm.streams.info(s);
        found.push(s);
      } catch (e) {
        if (!(e instanceof JetStreamApiError && e.code === JetStreamApiCodes.StreamNotFound)) throw e;
      }
    }
    return found;
  } finally {
    await nc.close();
  }
}

async function pluginTeardown(): Promise<number> {
  const other = `${space}_other`;
  const history = pluginChannelStream(space), decoy = pluginChannelStream(other);
  const label = displayLabelStream(space), otherLabel = displayLabelStream(other);
  const instanceId = mintLifecycleUid();
  const transferInstances = [instanceId, mintLifecycleUid()];
  const transferBuckets = transferInstances.map(id => transferBucket(space, id));
  const transfers = transferBuckets.map(objectStoreStream);
  const actor = newIdentity().id;
  const subject = (name: string) => pluginChannelSubject(name, actor, actor, `${PLUGIN_CHANNEL_ROOT}.fixture.post`);
  const labelRow = (name: string) => displayLabelStreamConfig(name).subjects![0]!.replace(">", "channel.fixture");
  const nc = await openSigned(servers, auth, "plugin_teardown_fixture", {
    pub: { allow: ["$JS.API.INFO", subject(space), subject(other), labelRow(space), labelRow(other), ...[history, decoy].flatMap((name) => [
      `$JS.API.STREAM.CREATE.${name}`, `$JS.API.STREAM.INFO.${name}`, `$JS.API.STREAM.MSG.GET.${name}`,
      `$JS.API.CONSUMER.CREATE.${name}.>`, `$JS.API.CONSUMER.INFO.${name}.${PLUGIN_FANOUT_DURABLE}`,
    ]), ...[label, otherLabel].flatMap((name) => [
      `$JS.API.STREAM.CREATE.${name}`, `$JS.API.STREAM.INFO.${name}`, `$JS.API.STREAM.UPDATE.${name}`,
    ]), ...transfers.flatMap(name => [`$JS.API.STREAM.CREATE.${name}`, `$JS.API.STREAM.INFO.${name}`, `$JS.API.STREAM.UPDATE.${name}`]),
    ...transferBuckets.map(bucket => `$O.${bucket}.M.fixture`)] },
    sub: { allow: ["_INBOX_plugin_teardown_fixture.>", "$JS.API.STREAM.DELETE.>", "$JS.API.STREAM.PURGE.>"] },
  });
  let labelProbes = 0;
  const denied = async (operation: () => Promise<unknown>) => {
    await assert.rejects(operation, /permissions violation/i);
    labelProbes++;
  };
  const mint = (transferStreams: string[]) => mintCreds(auth, newIdentity(), "teardown", { lifecycleUid: mintLifecycleUid(), transferStreams });
  try {
    const jsm = await jetstreamManager(nc);
    for (const name of [space, other]) {
      const stream = pluginChannelStream(name);
      await jsm.streams.add(canonicalBackupStreamConfig(name, stream));
      await jsm.consumers.add(stream, pluginFanoutDurableConfig(name));
      assert.equal((await jetstream(nc).publish(subject(name), new Uint8Array([42]))).stream, stream);
    }
    for (const owner of [space, other]) {
      const config = displayLabelStreamConfig(owner);
      await jsm.streams.add(config);
      assert.equal((await jetstream(nc).publish(labelRow(owner), new Uint8Array([7]))).stream, config.name);
      const sealed = { ...config, sealed: true };
      await jsm.streams.update(config.name, sealed);
    }
    const labelsBefore = new Map<string, string>();
    for (const name of [label, otherLabel]) {
      const info = await jsm.streams.info(name);
      assert.equal(info.state.messages, 1);
      labelsBefore.set(name, JSON.stringify({ config: info.config, state: info.state }));
    }
    const unscoped = await connect({ servers, ...standaloneConnectOpts({ creds: await mint([]), tls: false }) });
    try {
      const observer = await jetstreamManager(unscoped, { timeout: 1_000 });
      assert.ok((await observer.streams.names().next()).includes(history));
      await assert.rejects(() => observer.streams.info(history), /permissions violation/i);
      await assert.rejects(() => observer.streams.delete(history), /permissions violation/i);
      for (const name of [label, otherLabel]) {
        await denied(() => observer.streams.info(name));
        await denied(() => observer.streams.delete(name));
      }
    } finally { await unscoped.close(); }
    await assert.rejects(() => mint([decoy]), /teardown transferStreams names/);
    await assert.rejects(() => mint([otherLabel]), /teardown transferStreams names/);
    const exact = await connect({ servers, ...standaloneConnectOpts({ creds: await mint([history, label]), tls: false }) });
    try {
      const observer = await jetstreamManager(exact, { timeout: 1_000 });
      assert.equal((await observer.streams.info(history)).state.messages, 1);
      assert.equal((await observer.streams.info(label)).config.sealed, true);
      await assert.rejects(() => observer.streams.delete(decoy), /permissions violation/i);
      await denied(() => observer.streams.info(otherLabel));
      await denied(() => observer.streams.delete(otherLabel));
      await denied(() => observer.streams.purge(otherLabel));
    } finally { await exact.close(); }
    for (const name of [label, otherLabel]) {
      const info = await jsm.streams.info(name);
      assert.equal(JSON.stringify({ config: info.config, state: info.state }), labelsBefore.get(name), `${name} is untouched by the refused deletions`);
    }
    for (const id of transferInstances) {
      const bucket = await ensureTransferStore(nc, space, id);
      await jetstream(nc).publish(`$O.${bucket}.M.fixture`, new Uint8Array([19]));
    }
    const sealed = { ...(await jsm.streams.info(transfers[0]!)).config, sealed: true };
    await jsm.streams.update(transfers[0]!, sealed);
    const deletes: string[] = [];
    const watch = ["DELETE", "PURGE"].map(verb => nc.subscribe(`$JS.API.STREAM.${verb}.>`, { callback: (error, msg) => {
      if (!error) deletes.push(msg.subject.slice("$JS.API.STREAM.".length));
    } }));
    await nc.flush();
    try { await deleteSpace({ servers, auth, space }); await nc.flush(); }
    finally { watch.forEach(sub => sub.unsubscribe()); }
    assert.ok(deletes.includes(`DELETE.${history}`) && deletes.includes(`DELETE.${label}`));
    assert.deepEqual(deletes.slice(-4, -2).sort(), transfers.map(name => `PURGE.${name}`).sort());
    assert.deepEqual(deletes.slice(-2).sort(), transfers.map(name => `DELETE.${name}`).sort());
    for (const name of transfers) await assert.rejects(() => jsm.streams.info(name), isStreamNotFound);
    await assert.rejects(() => jsm.streams.info(history), isStreamNotFound);
    await assert.rejects(() => jsm.streams.info(label), isStreamNotFound);
    const survivor = await jsm.streams.info(otherLabel);
    assert.equal(survivor.config.sealed, true);
    assert.equal(JSON.stringify({ config: survivor.config, state: survivor.state }), labelsBefore.get(otherLabel), "the other space's label stream and its row survive the teardown");
    await assert.rejects(() => jsm.consumers.info(history, PLUGIN_FANOUT_DURABLE), isStreamNotFound);
    assert.equal((await jsm.streams.getMessage(decoy, { last_by_subj: subject(other) }))?.data[0], 42);
    assert.equal((await jsm.consumers.info(decoy, PLUGIN_FANOUT_DURABLE)).num_pending, 1);
    await deleteSpace({ servers, auth, space });
    return labelProbes;
  } finally { await nc.close(); }
}

async function displayLabelTeardown(): Promise<void> {
  const other = `${space}_label_decoy`;
  const streams = [space, other].map(name => `KV_${displayLabelBucket(name)}`);
  const channel = "same.channel";
  const nc = await openSigned(servers, auth, "label_teardown_fixture", {
    pub: { allow: ["$JS.API.INFO", ...streams.flatMap(name => [
      `$JS.API.STREAM.CREATE.${name}`, `$JS.API.STREAM.INFO.${name}`, `$JS.API.STREAM.MSG.GET.${name}`,
    ]), ...[space, other].map(name => `$KV.${displayLabelBucket(name)}.channel.${channel}`)] },
    sub: { allow: ["_INBOX_label_teardown_fixture.>"] },
  });
  try {
    const principal = { kind: "person" as const, owner: `u_${"a".repeat(26)}`, actor: "cli", uid: mintLifecycleUid() };
    for (const name of [space, other]) {
      const store = await openDisplayLabelBucket(nc, name, true);
      assert.equal(await writeDisplayLabels(store, { kind: "channel-display-labels", v: 1, space: name,
        channel, version: 1, labels: [name], audit: { operation: "add", tag: name, principal } }, 0), "stored");
    }
    await deleteSpace({ servers, auth, space });
    const jsm = await jetstreamManager(nc);
    await assert.rejects(() => jsm.streams.info(streams[0]!), isStreamNotFound);
    assert.equal((await jsm.streams.info(streams[1]!)).state.messages, 1);
    await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    const fresh = await openDisplayLabelBucket(nc, space, true);
    assert.deepEqual(await readDisplayLabels(fresh, space, channel), { revision: 0, version: 0, generation: 0, labels: [] });
  } finally { await nc.close(); }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const before = await present();
  console.log(`space ${space}: ${before.length} of ${spaceDeletionStreams(space).length} deletion targets exist`);

  await check("an admin credential's delete throws and keeps every stream", async () => {
    expect(before.length > 0, { before });
    let refusal: unknown;
    try {
      await deleteSpace({ servers, creds: await mintCreds(auth, newIdentity(), "admin"), space });
    } catch (e) {
      refusal = e;
    }
    const after = await present();
    expect(refusal instanceof Error && after.length === before.length, {
      refusal: (refusal as Error | undefined)?.message?.slice(0, 200), before: before.length, after: after.length,
    });
    console.log(`    refused: ${(refusal as Error).message.slice(0, 120)}`);
  });

  await check("the space's trust material deletes every stream", async () => {
    await deleteSpace({ servers, auth, space });
    const after = await present();
    expect(after.length === 0, { after });
  });

  await check("a second delete of the gone space resolves", async () => {
    await deleteSpace({ servers, auth, space });
  });
  await check("transfer purge stops at an unconfirmed reply and advances after a definite absence", async () => {
    for (const previous of [undefined, "acknowledged", "absent", "publish-denied", "subscription-denied"] as const) {
      const progress: Array<string | null> = [];
      let submitted: string | null = null;
      const jsm = { streams: { purge: async (name: string) => {
        if (name === "first" && previous === "absent") throw new JetStreamApiError({ code: 404, err_code: JetStreamApiCodes.StreamNotFound, description: "stream not found" });
        if (name === "first" && previous === "publish-denied")
          throw new RequestError("denied", { cause: new PermissionViolationError("denied", "publish", "$JS.API.STREAM.PURGE.first") });
        if (name === "first" && previous === "subscription-denied") throw new PermissionViolationError("denied", "subscription", "_INBOX.reply");
        if (name === "first" && previous === "acknowledged") return { success: true };
        if (previous === "acknowledged") throw new Error("fixture timeout");
        return { success: false };
      } } } as unknown as Awaited<ReturnType<typeof jetstreamManager>>;
      await assert.rejects(() => purgeTransferStreams(jsm, previous === undefined ? ["first", "unreached"] : ["first", "second", "unreached"], {
        submitted: name => { submitted = name; progress.push(name); }, acknowledged: name => progress.push(`ack:${name}`),
      }), /purge.*unconfirmed/i);
      const firstUnconfirmed = previous === undefined || previous === "subscription-denied";
      assert.equal(submitted, firstUnconfirmed ? "first" : "second");
      assert.deepEqual(progress, firstUnconfirmed ? ["first"] : previous === "acknowledged" ? ["first", "ack:first", null, "second"] : ["first", null, "second"]);
    }
  });
  let labelProbes = 0;
  await check("authenticated teardown remints for only the observed plugin history and removes it, not another space's history", async () => { labelProbes = await pluginTeardown(); });
  await check("every label deletion outside the exact scope was refused by the broker: 4 with no transfer grant (info and delete of both buckets), 3 for the other space's bucket under the exact grant", async () => {
    expect(labelProbes === 7, { labelProbes });
  });
  await check("authenticated teardown removes the display label bucket; the same space name starts empty", displayLabelTeardown);
} finally {
  await killAndAwaitExit(broker);
  releaseBroker();
}

console.log(`\ndelete-space-auth.smoke: ${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
if (failed > 0 || passed !== 7) process.exitCode = 1;
