/**
 * An artifact index from before its rows were tagged, and values anything else wrote in it, through the real
 * delivery daemon: a real nats-server, real minted credentials, the reference direct store on loopback.
 *
 * An older index is made by taking the tag off every row the daemon wrote and storing the rest again, which
 * is byte for byte what an earlier release stored.
 *
 *  - Default store: the daemon serves, gives no older file, lists none, keeps the bytes, and logs the
 *    command. After the operator's request the next start accepts the rows and the file opens. The request
 *    counts once: a value planted later stays refused at the start after it.
 *  - A tagged value whose tag does not hold is never accepted, and the outcome counts it.
 *  - Direct store: with an older generation marker the daemon refuses the store and deletes nothing; after
 *    the request it serves the same generation, and the file opens. A request cut half way is finished by the
 *    next start. A marker anything else replaced is written again from the daemon's own pointers. With no
 *    pointer of its own to go by, a marker naming an unknown store is refused and nothing is accepted.
 *  - The key: it stays across starts, and an index that was deleted and made again gets a new one, so a row
 *    of the index before it is refused at the very position it was written at.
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
  mintMembershipObserverCreds, newIdentity, provisionAgentDurables, putArtifact, scanKvEntries, serverConfig, setupSpaceStreams, type ArtifactsListOutput, type SecretStore,
} from "@cotal-ai/core";
import {
  ARTIFACT_INDEX_KEY_KIND, DAEMON_ENDPOINT_BOOTSTRAPS, artifactIndexAdoptRequest, askArtifactsEndpoint, bootstrapDaemonEndpoint, connectionEvictorCredsKey, daemonEndpointKey,
  deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey, readArtifactIndexAdopt,
} from "@cotal-ai/workspace";
import { referenceConfigId, referenceServer, stopReferenceServers } from "@cotal-ai/reference-direct-store";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { attachmentIndexKey, attachmentKey, directGenerationKey } from "../src/artifact-keys.js";
import { pickFreePort } from "./_free-port.js";
import { bindReference } from "./_reference-bind.js";

const EXPECTED_CELLS = 14;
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

const rootA = mkdtempSync(join(tmpdir(), "adopt-ref-"));
const A = { root: rootA, port: await pickFreePort() };
const objectServer = await referenceServer(A);

const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-index-adopt");
const space = `artadopt-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js") }));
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
      context: { accountPublicKey: account.account.pub, lifecycleUid: `artadopt-${++gen}` },
      space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, `state-${gen}`), endpoints: [ARTIFACTS_ENDPOINT],
    });
    return refusal(bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
  };
  const holders = () => askArtifactsEndpoint({ space, servers, auth }, "artifactHolders") as Promise<Record<string, unknown>>;

  const channel = "work.adopt";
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
  const share = async (ep: CotalEndpoint, bytes: Uint8Array) => {
    const put = await putArtifact(ep, bytes, { name: "f.bin", mediaType: "application/octet-stream" });
    const posted = await ep.multicastWithAck("f", { channel, parts: [{ kind: "artifact", name: "f.bin", mediaType: "application/octet-stream", digest: put.digest, size: put.size }] });
    await confirmAttach(ep, { digest: put.digest, channel, seq: posted.seq });
    return put.digest;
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
  const adoptLine = () => daemonLog.filter((l) => l.includes(`cotal artifacts store adopt --space ${space}`)).length;

  // ---- the default store ----
  await start();
  const alice = await agentOf("alice"), bob = await agentOf("bob");
  const first = await share(alice, randomBytes(30_000));
  const keyAtFirst = await keyNow();
  const openedBefore = await opens(bob, first);
  await stop();
  await age();
  const older = await start();
  const olderOpens = await opens(bob, first), olderList = await listed(bob);
  const olderHolders = await holders();
  check("an index from an earlier release: the daemon serves, opens and lists none of its files, counts them as live, and logs the command once",
    openedBefore === "ok" && older === "ok" && olderOpens !== "ok" && olderList.length === 0 && (olderHolders.live as number) > 0 && adoptLine() === 1,
    { openedBefore, older, olderOpens, olderList, olderHolders, lines: adoptLine() });
  const newer = await share(alice, randomBytes(9_000));
  check("beside them, a file shared now works", await opens(bob, newer) === "ok");

  // A value with a tag that does not hold, for a file nobody attached here.
  const unattached = await putArtifact(alice, randomBytes(7_000), { name: "secret.bin", mediaType: "application/octet-stream" });
  const lent = (await entries("attach")).find((e) => e.key === attachmentKey(channel, newer))!;
  await kv.attach.put(attachmentKey(channel, unattached.digest), lent.value);
  await artifactIndexAdoptRequest(store, space);
  const adopted = await start();
  const record = await readArtifactIndexAdopt(store, space);
  const adoptedOpens = [await opens(bob, first), await opens(bob, newer)];
  check("after the operator's request, the next start accepts the older rows and the file opens again",
    adopted === "ok" && adoptedOpens.every((o) => o === "ok") && record?.state === "done" && (record.adopted ?? 0) >= 3 && daemonLog.some((l) => /adopted \d+ older index rows/.test(l)), { adopted, adoptedOpens, record });
  check("a value whose tag does not hold is not accepted by it, and the outcome counts it", (await opens(bob, unattached.digest)) !== "ok" && record?.left === 1, record);

  await kv.attach.put(attachmentKey(channel, unattached.digest), JSON.stringify({ state: "attached", confirmerLifecycleUid: "x", name: "f", mediaType: "x/y", size: 7_000, createdAt: Date.now(), expiresAt: Date.now() + 1e9, pinned: true }));
  await start();
  check("a request counts once: an untagged value written after it is refused at the start that follows", (await opens(bob, unattached.digest)) !== "ok" && (await opens(bob, first)) === "ok" && adoptLine() === 1);
  check("the key stays the same across starts", keyAtFirst !== undefined && (await keyNow()) === keyAtFirst);

  // ---- a direct store ----
  await stop();
  for (const b of ["attach", "reserve", "possess"] as const) for (const e of await entries(b)) await kv[b].delete(e.key);
  await bindReference(store, space, A);
  const direct = await start();
  const kept = await share(alice, randomBytes(40_000));
  const markerOf = async () => (await entries("possess")).find((e) => e.key === directGenerationKey())?.json<{ configId: string; generation: string }>();
  const generation = (await markerOf())!.generation;
  await stop();
  await age();
  const objectsBefore = objectServer.list("objects/").length, indexBefore = await all();
  const olderDirect = await start();
  const refusedHolders = await holders();
  check("a direct store whose generation marker is from an earlier release is refused, naming the command; no row and no object goes",
    direct === "ok" && olderDirect !== "ok" && /was not written by this service; nothing was served or removed/.test(olderDirect) && olderDirect.includes(`cotal artifacts store adopt --space ${space}`)
      && refusedHolders.serving === null && (await all()) === indexBefore && objectServer.list("objects/").length === objectsBefore, { direct, olderDirect, refusedHolders });
  await artifactIndexAdoptRequest(store, space);
  const directAdopted = await start();
  check("after the request it serves the generation it had, and the file opens",
    directAdopted === "ok" && (await markerOf())?.generation === generation && (await opens(bob, kept)) === "ok" && (await readArtifactIndexAdopt(store, space))?.left === 0, { directAdopted, record: await readArtifactIndexAdopt(store, space) });

  await stop();
  // As a cut leaves it: the marker and the pointers tagged, the rest not yet, the request still open.
  await age((b, key) => b === "possess" && key.startsWith("="));
  await artifactIndexAdoptRequest(store, space);
  const finished = await start();
  check("a request cut half way is finished by the next start", finished === "ok" && (await opens(bob, kept)) === "ok" && (await readArtifactIndexAdopt(store, space))?.state === "done", finished);

  await kv.possess.put(directGenerationKey(), JSON.stringify({ configId: "f".repeat(64), generation: "0".repeat(16) }));
  const replaced = await start();
  await artifactIndexAdoptRequest(store, space);
  const mended = await start();
  const m = await markerOf();
  check("a marker anything else replaced stops the store, and the request writes it again from the daemon's own pointers",
    replaced !== "ok" && mended === "ok" && m?.generation === generation && m.configId === referenceConfigId(A) && (await opens(bob, kept)) === "ok", { replaced, mended, m });

  await stop();
  await age();
  await kv.possess.put(directGenerationKey(), JSON.stringify({ configId: "f".repeat(64), generation: "0".repeat(16) }));
  await artifactIndexAdoptRequest(store, space);
  const unknown = await start();
  check("with no pointer of the daemon's own, a marker naming a store this space's records do not name is refused, nothing is accepted, and the request stays open",
    unknown !== "ok" && /does not say where its files are stored in a way this space's records confirm; nothing was adopted/.test(unknown)
      && (await entries("possess")).every((e) => !("auth" in e.json<Record<string, unknown>>())) && (await readArtifactIndexAdopt(store, space))?.state === "requested", { unknown });

  // ---- an index deleted and made again ----
  await stop();
  await store.delete(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, "index-adopt.json"));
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
  const keyAfter = await keyNow();
  check("an index that was deleted and made again gets a new key", remade === "ok" && keyAfter !== undefined && keyAfter !== keyAtFirst, { remade });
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
    openedThen === "ok" && samePlace && was.some((e) => e.key === attachmentIndexKey(again, channel)) && (await opens(bob, again)) !== "ok" && (await listed(bob)).length === 0, { openedThen, samePlace, was: was.length });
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
