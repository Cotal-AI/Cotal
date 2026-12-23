/**
 * An artifact index from before its rows were tagged, and values anything else wrote in it, through the real
 * delivery daemon: a real nats-server, real minted credentials, the reference direct store on loopback.
 *
 * An older index is made by taking the tag off every row the daemon wrote and storing the rest again, which
 * is byte for byte what an earlier release stored.
 *
 *  - Default store: the daemon serves, gives no older file, lists none and keeps every value. New files work.
 *    An older file opens again once its sender put the bytes again and confirmed the message it was sent in.
 *  - Direct store: the same, with no operator step. New uploads go under a new generation, and no older
 *    object is removed.
 *  - A generation marker anything else replaced or deleted: the daemon serves nothing from the store until it
 *    has put its own marker back, as it last knew it, or at a start from its own rows. Until then the index is
 *    reported as inconsistent, never as another store's. When its rows name several generations, new files go
 *    under a new one.
 *  - The key: it stays across starts. An index that was deleted and made again takes no row of the one before
 *    it, at the very position it was written at. When the key is lost, no row is used, and an older file
 *    opens again once its sender attached it again. A read of the index for an operator writes no key.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm, type KV } from "@nats-io/kv";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_LIST_COMMAND, artifactAttachBucket, artifactPossessBucket, artifactReserveBucket, composeSpaceAuth, confirmAttach,
  CotalEndpoint, createBrokerAuth, createSpaceAccountAuth, DEV_OWNER, fetchArtifact, idFromCreds, isReachable, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid,
  mintMembershipObserverCreds, newIdentity, pinArtifact, provisionAgentDurables, putArtifact, scanKvEntries, serverConfig, setupSpaceStreams, type ArtifactsListOutput, type SecretStore,
} from "@cotal-ai/core";
import {
  ARTIFACT_INDEX_KEY_KIND, DAEMON_ENDPOINT_BOOTSTRAPS, askArtifactsEndpoint, bootstrapDaemonEndpoint, clearArtifactStoreBinding, connectionEvictorCredsKey, daemonEndpointKey,
  deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey,
} from "@cotal-ai/workspace";
import { referenceConfigId, referenceServer, stopReferenceServers } from "@cotal-ai/reference-direct-store";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { attachmentIndexKey, directGenerationKey } from "../src/artifact-keys.js";
import { servedIndex, unfenced } from "./_artifact-index.js";
import { pickFreePort } from "./_free-port.js";
import { withRequestAccount } from "./_request-account.js";
import { bindReference } from "./_reference-bind.js";

const EXPECTED_CELLS = 15;
const { check, finish, passed, failed } = createSuite();

class MemoryStore implements SecretStore {
  readonly values = new Map<string, string>();
  constructor(readonly identity: { kind: "injected"; coordinate: string }) {}
  async get(k: string) { return this.values.get(k); }
  async put(k: string, v: string) { this.values.set(k, v); }
  async create(k: string, v: string) { if (this.values.has(k)) return false; this.values.set(k, v); return true; }
  async delete(k: string) { this.values.delete(k); }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sha = (b: Uint8Array) => `sha256:${createHash("sha256").update(b).digest("hex")}`;
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error) => `!${e.message}`);

const rootA = mkdtempSync(join(tmpdir(), "upgrade-ref-"));
const A = { root: rootA, port: await pickFreePort() };
const objectServer = await referenceServer(A);

const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-index-upgrade");
const space = `artupgrade-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const requestAccount = await withRequestAccount(broker, account, auth);
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js"), extraAccounts: requestAccount.extraAccounts }));
const nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
const release = teardownOnSignal(nats, brokerDir);
const daemonLog: string[] = [];
for (const k of ["log", "error", "warn"] as const) {
  const orig = console[k].bind(console);
  console[k] = (...a: unknown[]) => { daemonLog.push(a.map(String).join(" ")); orig(...a); };
}
let handle: DeliveryServiceHandle | undefined;
const endpoints: CotalEndpoint[] = [];
const conns: NatsConnection[] = [];

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  const provisionerId = newIdentity();
  const provisioner = await mintCreds(auth, provisionerId, "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisioner });
  const provisionerEp = new CotalEndpoint({ space, servers, creds: provisioner, channels: [], consume: false, registerPresence: false, watchPresence: false,
    card: { id: provisionerId.id, name: "provisioner", role: "provisioner", kind: "agent" } });
  provisionerEp.on("error", () => {});
  endpoints.push(provisionerEp);
  await provisionerEp.start();

  const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
  await requestAccount.save(store);
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  let gen = 0;
  const stop = async () => { await handle?.close().catch(() => {}); handle = undefined; };
  /** Start the daemon and register `artifacts`; returns the registration's outcome, never throws. */
  const start = async (): Promise<string> => {
    await stop();
    daemonLog.length = 0;
    handle = await startDeliveryService({
      context: { accountPublicKey: account.account.pub, lifecycleUid: `artupgrade-${++gen}` },
      space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, `state-${gen}`), endpoints: [ARTIFACTS_ENDPOINT],
    });
    return refusal(bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
  };
  const holders = () => askArtifactsEndpoint({ space, servers, auth }, "artifactHolders") as Promise<Record<string, unknown>>;

  const channel = "work.upgrade";
  const agentOf = async (actor: string) => {
    const uid = mintLifecycleUid();
    const principal = { owner: DEV_OWNER, actor };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const id = newIdentity();
    const c = await mintCreds(auth, id, "agent", { principal, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers, creds: c, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return ep;
  };
  const sent = new Map<string, { ep: CotalEndpoint; bytes: Uint8Array; seq: number }>();
  const share = async (ep: CotalEndpoint, bytes: Uint8Array) => {
    const put = await putArtifact(ep, bytes, { name: "f.bin", mediaType: "application/octet-stream" });
    const posted = await ep.multicastWithAck("f", { channel, parts: [{ kind: "artifact", name: "f.bin", mediaType: "application/octet-stream", digest: put.digest, size: put.size }] });
    await confirmAttach(ep, { digest: put.digest, channel, seq: posted.seq });
    sent.set(put.digest, { ep, bytes, seq: posted.seq });
    return put.digest;
  };
  /** The sender puts the same bytes again and confirms the message the file was first sent in. */
  const attachAgain = async (digest: string) => {
    const { ep, bytes, seq } = sent.get(digest)!;
    await putArtifact(ep, bytes, { name: "f.bin", mediaType: "application/octet-stream" });
    await confirmAttach(ep, { digest, channel, seq });
  };
  const opens = (ep: CotalEndpoint, digest: string) => fetchArtifact(ep, digest, channel).then((r) => (sha(r.bytes) === digest ? "ok" : "other bytes"), (e: Error) => `!${e.message}`);
  const listed = async (ep: CotalEndpoint) => {
    const r = await ep.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_LIST_COMMAND, { channel });
    if (!r.reply.ok) throw r.reply.error;
    return (r.reply.data as ArtifactsListOutput).rows.map((row) => row.digest);
  };

  // The index as anything with a bucket write reaches it.
  type Bucket = "attach" | "possess" | "reserve";
  const open = async (): Promise<Record<Bucket, KV>> => {
    const creds = await mintCreds(auth, newIdentity(), "artifact-sweeper");
    const nc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` });
    conns.push(nc);
    const kvm = new Kvm(nc);
    return { attach: await kvm.open(artifactAttachBucket(space)), possess: await kvm.open(artifactPossessBucket(space)), reserve: await kvm.open(artifactReserveBucket(space)) };
  };
  let kv = await open();
  const entries = async (b: Bucket) => (await scanKvEntries(kv[b])).entries.filter((e) => e.operation === "PUT");
  /** Store every row again as an earlier release wrote it, but the ones `skip` names. */
  const age = async (skip: (b: Bucket, key: string) => boolean = () => false): Promise<number> => {
    let n = 0;
    for (const b of ["possess", "reserve", "attach"] as const)
      for (const e of await entries(b)) {
        if (skip(b, e.key)) continue;
        const { auth: _tag, objectEpoch: _epoch, ...row } = e.json<Record<string, unknown>>();
        await kv[b].put(e.key, JSON.stringify(row));
        n++;
      }
    return n;
  };
  const all = async () => JSON.stringify((await Promise.all((["possess", "reserve", "attach"] as const).map(entries))).map((l) => l.map((e) => [e.key, e.revision]).sort()));
  const keyNow = () => store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_INDEX_KEY_KIND));
  const unusedLines = () => daemonLog.filter((l) => /artifact index (is|are) not used/.test(l)).length;

  // ---- the default store ----
  await start();
  const alice = await agentOf("alice"), bob = await agentOf("bob");
  const first = await share(alice, randomBytes(30_000));
  const keyAtFirst = await keyNow();
  const openedBefore = await opens(bob, first);
  await stop();
  const aged = await age();
  const agedIndex = await all();
  const older = await start();
  const olderOpens = await opens(bob, first), olderList = await listed(bob);
  const olderHolders = await holders();
  check("an index from an earlier release: the daemon serves, opens and lists none of its files, says once how many values it does not use, counts none as live, and leaves every one",
    openedBefore === "ok" && older === "ok" && olderOpens !== "ok" && olderList.length === 0 && olderHolders.live === 0 && olderHolders.consistent === true
      && unusedLines() === 1 && daemonLog.some((l) => l.includes(`${aged} values in space ${space}'s artifact index are not used`)) && (await all()) === agedIndex,
    { openedBefore, older, olderOpens, olderList, olderHolders, aged, lines: daemonLog.filter((l) => /not used/.test(l)) });
  const newer = await share(alice, randomBytes(9_000));
  check("beside them, a file shared now works", await opens(bob, newer) === "ok");
  await attachAgain(first);
  check("an older file opens again, in the message it was sent in, once its sender attached it again", await opens(bob, first) === "ok");
  await start();
  check("both open after a restart, under the same key", (await opens(bob, first)) === "ok" && (await opens(bob, newer)) === "ok" && keyAtFirst !== undefined && (await keyNow()) === keyAtFirst);

  // ---- a direct store ----
  await stop();
  for (const b of ["attach", "reserve", "possess"] as const) for (const e of await entries(b)) await kv[b].delete(e.key);
  await bindReference(store, space, A);
  const direct = await start();
  const kept = await share(alice, randomBytes(40_000));
  const markerOf = async () => (await entries("possess")).find((e) => e.key === directGenerationKey())?.json<{ configId: string; generation: string; auth?: unknown }>();
  const generation = (await markerOf())!.generation;
  await stop();
  await age();
  const objects = () => objectServer.list("objects/").map((o) => o.key).sort();
  const objectsBefore = objects();
  const olderDirect = await start();
  const keptOpens = await opens(bob, kept);
  const directNew = await share(alice, randomBytes(12_000));
  const m1 = await markerOf();
  check("a direct store with an index from an earlier release serves with no operator step: the older file does not open, a new one does, under a new generation, and every older object is still there",
    direct === "ok" && olderDirect === "ok" && keptOpens !== "ok" && (await opens(bob, directNew)) === "ok" && m1?.auth !== undefined && m1.generation !== generation && m1.configId === referenceConfigId(A)
      && objectsBefore.length > 0 && objectsBefore.every((k) => objects().includes(k)), { direct, olderDirect, keptOpens, generation, m1 });
  await attachAgain(kept);
  check("the older file opens again there once its sender attached it again", await opens(bob, kept) === "ok");

  // ---- the generation marker replaced, then deleted ----
  await kv.possess.put(directGenerationKey(), JSON.stringify({ configId: "f".repeat(64), generation: "0".repeat(16) }));
  const whileReplaced = [
    await opens(bob, kept), await opens(bob, directNew), await refusal(listed(bob)),
    await refusal(confirmAttach(alice, { digest: directNew, channel, seq: sent.get(directNew)!.seq })), await refusal(pinArtifact(alice, { digest: directNew, channel })),
  ];
  const ownerReplaced = await holders();
  const afterReplaced = await share(alice, randomBytes(6_000));
  const m2 = await markerOf();
  const files = async () => [await opens(bob, kept), await opens(bob, directNew), await opens(bob, afterReplaced)];
  const same = (m: Awaited<ReturnType<typeof markerOf>>) => m?.auth !== undefined && m.generation === m1?.generation && m.configId === referenceConfigId(A);
  check("with the marker replaced by anything else, fetch, list, confirm and pin answer unavailable, and the index is reported as inconsistent and names no owner",
    whileReplaced.every((r) => /cannot verify right now/.test(r)) && ownerReplaced.marker === null && ownerReplaced.consistent === false, { whileReplaced, ownerReplaced });
  check("the next upload puts the same marker back, and every file opens", same(m2) && (await files()).every((o) => o === "ok") && (await listed(bob)).length === 3, { m1, m2 });
  await stop();
  await kv.possess.delete(directGenerationKey());
  const restarted = await start();
  const m3 = await markerOf(), ownerRestored = await holders(), openDeleted = await files();
  check("with the marker deleted, a restart puts the same one back before it serves, says so, and serves every file",
    restarted === "ok" && same(m3) && (ownerRestored.marker as { generation?: string } | null)?.generation === m1?.generation && ownerRestored.consistent === true
      && daemonLog.filter((l) => /generation marker of space \S+'s artifact index was missing or not written by this service; it is back/.test(l)).length === 1 && openDeleted.every((o) => o === "ok"), { restarted, m3, ownerRestored, openDeleted });
  {
    // A kept pointer of this store under an earlier generation.
    await stop();
    const own = (await servedIndex(conns.at(-1)!, space, store, referenceConfigId(A))).possess;
    const pointer = `=k.${"ab".repeat(32)}`, earlier = "1".repeat(16);
    await own.put(pointer, { uploadId: "0".repeat(32), epoch: "e", size: 1, name: "x", mediaType: "x/y", generation: earlier, state: "kept" }, unfenced);
    await kv.possess.delete(directGenerationKey());
    const several = await start();
    const m4 = await markerOf();
    check("when its rows name several generations, the restart takes none of them for the lost one: the marker names a new one and every file opens",
      several === "ok" && m4?.auth !== undefined && m4.configId === referenceConfigId(A) && ![m1?.generation, earlier].includes(m4.generation) && (await files()).every((o) => o === "ok"), { several, m1, m4 });
    await stop();
    await kv.possess.delete(pointer);
    await kv.possess.put(directGenerationKey(), JSON.stringify({ configId: "f".repeat(64), generation: "0".repeat(16) }));
  }
  await clearArtifactStoreBinding(store, space);
  const leaving = await start();
  const m5 = await markerOf();
  await bindReference(store, space, A);
  const backAgain = await start();
  check("with the marker replaced again, a start bound to another store puts it back too and is refused: the space cannot leave the store while files are live there, and the refusal names it by its configId",
    leaving !== "ok" && /would make them unreachable/.test(leaving) && leaving.includes(referenceConfigId(A).slice(0, 12)) && same(m5) && backAgain === "ok" && (await opens(bob, kept)) === "ok", { leaving, m5, backAgain });

  // ---- the key lost ----
  await stop();
  const indexKey = daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_INDEX_KEY_KIND);
  await store.delete(indexKey);
  const keyless = await start();
  const keylessOpens = await opens(bob, kept);
  await attachAgain(kept);
  check("with the key lost the daemon makes another, uses no row under the old one, and a file opens again once its sender attached it again",
    keyless === "ok" && keylessOpens !== "ok" && (await keyNow()) !== undefined && (await keyNow()) !== keyAtFirst && unusedLines() === 1 && (await opens(bob, kept)) === "ok", { keyless, keylessOpens });
  {
    // Nothing serves, because the store is unreachable at start; the operator's read then opens the index itself.
    await stop();
    objectServer.faults.stopped = true;
    await start();
    await store.delete(indexKey);
    const read = await holders();
    const written = await keyNow();
    objectServer.faults.stopped = false;
    check("an operator's read of the index with no key answers, uses no row, and writes no key", read.serving === null && read.live === 0 && written === undefined, { read, written: written !== undefined });
  }

  // ---- an index deleted and made again ----
  await stop();
  const teardown = await mintCreds(auth, newIdentity(), "teardown", { lifecycleUid: mintLifecycleUid(), transferStreams: [] });
  const tnc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(teardown)), inboxPrefix: `_INBOX_${idFromCreds(teardown)}` });
  conns.push(tnc);
  const jsm = await jetstreamManager(tnc, { checkAPI: false });
  const remake = async () => {
    for (const b of [artifactAttachBucket, artifactPossessBucket, artifactReserveBucket]) await jsm.streams.delete(`KV_${b(space)}`);
    await setupSpaceStreams({ servers, space, creds: provisioner });
    kv = await open();
  };
  await remake();
  const remade = await start();
  // The same first writes in both indexes put the attachment at the same position of its stream.
  const again = await share(alice, randomBytes(5_000));
  const was = (await entries("attach")).map((e) => ({ key: e.key, value: e.value, revision: e.revision })).sort((x, y) => x.revision - y.revision);
  const openedThen = await opens(bob, again);
  await stop();
  await remake();
  await start();
  for (const e of was) await kv.attach.put(e.key, e.value);
  const now = (await entries("attach")).map((e) => ({ key: e.key, revision: e.revision })).sort((x, y) => x.revision - y.revision);
  const samePlace = JSON.stringify(was.map(({ key, revision }) => ({ key, revision }))) === JSON.stringify(now);
  check("a row of the index before it, stored again at the position it had, opens nothing",
    remade === "ok" && openedThen === "ok" && samePlace && was.some((e) => e.key === attachmentIndexKey(again, channel)) && (await opens(bob, again)) !== "ok" && (await listed(bob)).length === 0, { openedThen, samePlace, was: was.length });
  const leaks = [...store.values.entries()].filter(([k]) => k.endsWith(`/${ARTIFACT_INDEX_KEY_KIND}`)).some(([, v]) => daemonLog.some((l) => l.includes(v.trim())));
  check("the key appears in no log line", !leaks);
} catch (e) {
  check("the suite ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const c of conns) await c.close().catch(() => {});
  await handle?.close().catch(() => {});
  await release();
  await stopReferenceServers();
  rmSync(rootA, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) { console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`); process.exitCode = 1; }
