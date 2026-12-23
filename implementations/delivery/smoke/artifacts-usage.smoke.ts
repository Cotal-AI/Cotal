/**
 * A space's storage limits and the read of what each owner keeps, through the real delivery daemon: a real
 * nats-server, real minted credentials, the default store, then the reference direct store on loopback.
 *
 *  - `artifactUsage` counts each owner's distinct files once, whichever of its agents put them, and a file
 *    two owners put for both, and shows the uploads each has begun apart from them. A value the daemon did
 *    not write counts for nobody. It answers when nothing serves too.
 *  - `put-begin` refuses a file that would take its owner, or the space, past the limit, with one sentence
 *    that carries no amount and does not say which limit. A file the owner already keeps needs no room. An upload that
 *    has begun counts until it ends, its commit is not checked against the limit, and two that begin
 *    together cannot both take the last bytes. One whose commit lands during the check is counted.
 *  - A limit removes nothing, and a limits record that does not parse refuses uploads and nothing else.
 *  - A check that gets no answer, or whose scan fails, refuses its own upload without the scan's words and
 *    holds up nothing behind it. A caller a direct store cannot serve is told that, not that there is no room.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_PUT_CHUNK_COMMAND, ARTIFACTS_PUT_COMMIT_COMMAND, artifactPossessBucket, artifactsClusterArtifacts, composeSpaceAuth,
  confirmAttach, CotalEndpoint, createBrokerAuth, createSpaceAccountAuth, fetchArtifact, idFromCreds, isReachable, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid,
  mintMembershipObserverCreds, newIdentity, provisionAgentDurables, putArtifact, scanKvEntries, serverConfig, setupSpaceStreams, type SecretStore,
} from "@cotal-ai/core";
import {
  ARTIFACT_LIMITS_KIND, DAEMON_ENDPOINT_BOOTSTRAPS, askArtifactsEndpoint, bootstrapDaemonEndpoint, connectionEvictorCredsKey, daemonEndpointKey, deliveryCredsKey,
  membershipObserverCredsKey, membershipRwCredsKey, writeArtifactStorageLimits,
} from "@cotal-ai/workspace";
import { referenceServer, stopReferenceServers } from "@cotal-ai/reference-direct-store";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { IndexRows } from "../src/artifact-index-rows.js";
import { StorageAdmission } from "../src/artifact-usage.js";
import { DaemonEndpointBinder } from "../src/endpoint-bind.js";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { withRequestAccount } from "./_request-account.js";
import { bindReference } from "./_reference-bind.js";

const EXPECTED_CELLS = 18;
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
const NO_ROOM = "resource-exhausted not-executed put-begin: that file does not fit in the storage this space allows; nothing was staged";
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error & { code?: string; outcome?: string }) => `${e.code ?? ""} ${e.outcome ?? ""} ${e.message}`);

const rootA = mkdtempSync(join(tmpdir(), "usage-ref-"));
const A = { root: rootA, port: await pickFreePort() };
const objectServer = await referenceServer(A);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-usage");
const space = `artusage-${Date.now()}`;
const account = await createSpaceAccountAuth(broker, space);
const auth = composeSpaceAuth(broker, account);
const requestAccount = await withRequestAccount(broker, account, auth);
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, [account], { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js"), extraAccounts: requestAccount.extraAccounts }));
const nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
const release = teardownOnSignal(nats, brokerDir);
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
  const start = async (): Promise<string> => {
    await handle?.close().catch(() => {});
    handle = await startDeliveryService({
      context: { accountPublicKey: account.account.pub, lifecycleUid: `artusage-${++gen}` },
      space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, `state-${gen}`), endpoints: [ARTIFACTS_ENDPOINT],
    });
    return refusal(bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
  };
  const usage = async () => await askArtifactsEndpoint({ space, servers, auth }, "artifactUsage") as { owners: { owner: string; bytes: number; files: number; pending: number | null }[]; serving: string | null };
  const kept = async (owner: string) => (await usage()).owners.find((o) => o.owner === owner);

  const channel = "work.usage";
  const agentOf = async (owner: string, actor: string) => {
    const uid = mintLifecycleUid();
    const principal = { owner, actor };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    const id = newIdentity();
    const c = await mintCreds(auth, id, "agent", { principal, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers, creds: c, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return ep;
  };
  const put = (ep: CotalEndpoint, bytes: Uint8Array) => putArtifact(ep, bytes, { name: "f.bin", mediaType: "application/octet-stream" });
  const raw = async (ep: CotalEndpoint, command: string, args: Record<string, unknown>) => {
    const r = await ep.invokeService(ARTIFACTS_ENDPOINT, command, args);
    if (!r.reply.ok) throw r.reply.error;
    return r.reply.data as Record<string, unknown>;
  };
  const begin = (ep: CotalEndpoint, bytes: Uint8Array) => raw(ep, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "f.bin", mediaType: "x/y", size: bytes.byteLength, digest: sha(bytes), accept: ["link"] });
  const finishUpload = async (ep: CotalEndpoint, uploadId: unknown, bytes: Uint8Array) => {
    await raw(ep, ARTIFACTS_PUT_CHUNK_COMMAND, { uploadId, seq: 0, data: Buffer.from(bytes).toString("base64") });
    return raw(ep, ARTIFACTS_PUT_COMMIT_COMMAND, { uploadId });
  };
  const limit = (limits: Parameters<typeof writeArtifactStorageLimits>[2]) => writeArtifactStorageLimits(store, space, limits);

  // ---- usage, on the default store ----
  const up1 = await start();
  const ann = `u_ann${"a".repeat(23)}`, ben = `u_ben${"a".repeat(23)}`;
  const ann1 = await agentOf(ann, "one"), ann2 = await agentOf(ann, "two"), ben1 = await agentOf(ben, "one");
  const shared = randomBytes(30_000), second = randomBytes(10_000);
  const first = await put(ann1, shared);
  await confirmAttach(ann1, { digest: first.digest, channel, seq: (await ann1.multicastWithAck("f", { channel, parts: [{ kind: "artifact", name: "f.bin", mediaType: "application/octet-stream", digest: first.digest, size: first.size }] })).seq });
  await put(ann2, shared);
  await put(ann2, second);
  await put(ben1, shared);
  const u1 = await usage();
  check("each owner's files count once, whichever of its agents put them; a file two owners put counts for both, and the answer names the store that serves",
    up1 === "ok" && JSON.stringify(u1) === JSON.stringify({ owners: [{ owner: ann, bytes: 40_000, files: 2, pending: 0 }, { owner: ben, bytes: 30_000, files: 1, pending: 0 }], serving: "jetstream" }), u1);
  {
    const creds = await mintCreds(auth, newIdentity(), "artifact-sweeper");
    const nc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` });
    conns.push(nc);
    const possess = await new Kvm(nc).open(artifactPossessBucket(space));
    const row = (await scanKvEntries(possess)).entries.find((e) => e.key.includes(`.${ben}.`))!;
    const forged = `${"ab".repeat(32)}.${ben}.one.${row.key.split(".")[3]}`;
    await possess.put(forged, row.value);
    const u = await kept(ben);
    await possess.delete(forged);
    check("a row anything else wrote counts for nobody", u?.bytes === 30_000 && u.files === 1, u);
  }

  // ---- a limit for each owner ----
  await limit({ each: 45_000 });
  const tooBig = await refusal(put(ann1, randomBytes(5_001)));
  const fits = randomBytes(5_000);
  const atLimit = await refusal(put(ann1, fits));
  check("a file that would take its owner past the limit is refused before anything is staged, and told no amount; one that just fits is stored",
    tooBig === NO_ROOM && atLimit === "ok" && (await kept(ann))?.bytes === 45_000, { tooBig, atLimit });
  await limit({ each: 100 });
  check("under a limit lowered below what is kept, every file stays and opens, the same bytes can be put again, and a new file is refused",
    (await refusal(put(ann2, shared))) === "ok" && (await fetchArtifact(ben1, first.digest, channel)).bytes.byteLength === 30_000 && (await refusal(put(ann1, randomBytes(1)))) === NO_ROOM && (await kept(ann))?.bytes === 45_000);
  await limit({ each: 100, owners: { [ann]: 60_000 } });
  check("a limit that names the owner takes the place of the one for each", (await refusal(put(ann1, randomBytes(1_000)))) === "ok" && (await refusal(put(ben1, randomBytes(1_000)))) === NO_ROOM);

  // ---- uploads that have begun ----
  {
    await limit({ owners: { [ann]: 56_000 } });
    const open = randomBytes(8_000);
    const b = await begin(ann1, open);
    const past = await refusal(begin(ann2, randomBytes(2_001)));
    const during = await kept(ann);
    const twice = await refusal(begin(ann2, open)), kept30 = await refusal(put(ann2, shared));
    await limit({ owners: { [ann]: 0 } });
    const finished = await refusal(finishUpload(ann1, b.uploadId, open));
    check("an upload that has begun counts against the limit of every agent of its owner, the same bytes begun twice count twice, a file already kept needs no room, the read shows it apart from the files, and its commit goes through even when the limit fell meanwhile",
      during?.bytes === 46_000 && during.pending === 8_000 && (await kept(ann))?.pending === 0 && past === NO_ROOM && twice === NO_ROOM && kept30 === "ok" && finished === "ok" && (await kept(ann))?.bytes === 54_000, { during, past, twice, kept30, finished });
    await limit({ owners: { [ann]: 62_000 } });
    const pair = await Promise.all([refusal(begin(ann1, randomBytes(6_000))), refusal(begin(ann2, randomBytes(6_000)))]);
    check("of two uploads that begin together, one takes the last bytes and the other is refused", pair.filter((r) => r === "ok").length === 1 && pair.filter((r) => r === NO_ROOM).length === 1, pair);
  }

  {
    // The commit writes its possession row behind the scan and its upload stops counting as begun before the
    // scan returns. No limit is checked at a commit, so this is the one place its bytes could be missed.
    const open = new Map([[ann, 10]]);
    const possess = { scan: async () => { open.clear(); return []; } } as unknown as IndexRows;
    const admission = new StorageAdmission({ limits: async () => ({ each: 15 }), possess: () => possess, begun: () => new Map(open), log: () => {} });
    const during = await refusal(admission.admit({ owner: ann, actor: "one", uid: "l" }, sha(randomBytes(6)), 6, async () => "staged"));
    check("an upload whose commit lands while the check reads the files is counted", during === NO_ROOM, during);
  }
  {
    // The limit falls while an upload admitted under the old one has not been charged yet.
    const open = new Map<string, number>();
    let each = 15, scanned = () => {};
    const scan = new Promise<void>((r) => { scanned = r; });
    const possess = { scan: async () => { await scan; return []; } } as unknown as IndexRows;
    const admission = new StorageAdmission({ limits: async () => ({ each }), possess: () => possess, begun: () => new Map(open), log: () => {} });
    const caller = { owner: ann, actor: "one", uid: "l" };
    const first = refusal(admission.admit(caller, sha(randomBytes(6)), 10, async () => { open.set(ann, 10); return "staged"; }));
    // Asked for while the old limit stands, and waiting behind the first.
    const next = refusal(admission.admit(caller, sha(randomBytes(6)), 1, async () => "staged"));
    await wait(20);
    each = 0;
    const read = admission.begun();
    scanned();
    check("a read asked after a limit fell counts the upload the old limit let in, and an upload that was waiting then is judged by the new one",
      (await first) === "ok" && (await read).get(ann) === 10 && (await next) === NO_ROOM, { first: await first, read: [...await read], next: await next });
  }

  {
    let answer: () => Promise<never[]> = () => new Promise(() => {});
    const lines: string[] = [];
    const possess = { scan: () => answer() } as unknown as IndexRows;
    const admission = new StorageAdmission({ limits: async () => ({ each: 15 }), possess: () => possess, begun: () => new Map(), log: (l) => lines.push(l), checkMs: 100 });
    const one = () => refusal(admission.admit({ owner: ann, actor: "one", uid: "l" }, sha(randomBytes(6)), 6, async () => "staged"));
    const [stalled] = [one()];
    await wait(20);
    answer = async () => { throw new Error("the scan of KV_secret_bucket stopped at 3 of 9 rows"); };
    const failed = one();
    const got = [await stalled, await failed];
    answer = async () => [];
    check("a check that gets no answer refuses its upload in bounded time and lets the next one run; a scan that fails is refused without its words, which go to the log",
      /^unavailable not-executed put-begin: .*not be checked in time/.test(got[0]!) && got[1] === "unavailable not-executed put-begin: what this space stores cannot be read; nothing was staged, retry"
        && lines.length === 1 && /3 of 9 rows/.test(lines[0]!) && await one() === "ok", { got, lines });
  }

  {
    // The lease was lost and is held again, and no credential has been adopted since: a set is still installed.
    const binder = new DaemonEndpointBinder({ space, servers, tls: false, log: () => {},
      endpoint: { endpoint: ARTIFACTS_ENDPOINT, cluster: artifactsClusterArtifacts(), defs: () => [], usage: async (serves) => ({ serves }) } });
    binder.leaseRegained();
    check("a daemon whose endpoint is not bound asks for the usage as one that does not serve", (await binder.indexRead("usage") as { serves: boolean }).serves === false);
  }

  // ---- a limit for the space ----
  await limit({ space: 95_000 });
  const spaceOver = await refusal(put(ben1, randomBytes(5_001)));
  const spaceFits = await refusal(put(ben1, randomBytes(5_000)));
  check("a limit for the space counts everybody's files and the uploads that have begun, and its refusal is the same as an owner's",
    spaceOver === NO_ROOM && spaceFits === "ok", { spaceOver, spaceFits });

  // ---- a record that does not parse ----
  {
    const key = daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_LIMITS_KIND);
    const refusedWrites = await Promise.all([refusal(limit({ each: -1 })), refusal(limit({ owners: { [ann]: 1.5 } })), refusal(limit({ every: 5 } as never)), refusal(limit({ owners: { "ann.one": 5 } }))]);
    await store.put(key, "{\"each\":\"lots\"}");
    const broken = await refusal(put(ben1, randomBytes(10)));
    const reads = await refusal(fetchArtifact(ann1, first.digest, channel));
    await limit(undefined);
    check("a limits record that does not parse is never written by the helper; one stored anyway refuses uploads, not reads, and without a record there is no limit",
      refusedWrites.every((r) => /do not parse/.test(r)) && /unavailable not-executed put-begin: this space's storage limit cannot be read/.test(broken) && reads === "ok" && (await refusal(put(ben1, randomBytes(200_000)))) === "ok",
      { refusedWrites, broken, reads });
  }

  // ---- a direct store ----
  const directSpace = await (async () => {
    // Everything of the default store goes first: a store changes only when nothing is live.
    const creds = await mintCreds(auth, newIdentity(), "artifact-sweeper");
    const nc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` });
    conns.push(nc);
    await handle?.close(); handle = undefined;
    const kvm = new Kvm(nc);
    for (const b of ["attach", "possess", "reserve"] as const) {
      const kv = await kvm.open(artifactPossessBucket(space).replace("possess", b));
      for (const e of (await scanKvEntries(kv)).entries) if (e.operation === "PUT") await kv.delete(e.key);
    }
    await bindReference(store, space, A);
    return start();
  })();
  await limit({ each: 20_000 });
  const d1 = randomBytes(12_000), d2 = randomBytes(8_001);
  const db = await begin(ann1, d1);
  const over = await refusal(begin(ann2, d2));
  const { "content-length": _l, ...headers } = (db.upload as { headers: Record<string, string> }).headers;
  const sent = (await fetch((db.upload as { url: string }).url, { method: "PUT", headers, body: d1 })).status;
  const during = await kept(ann);
  const committed = await refusal(raw(ann1, ARTIFACTS_PUT_COMMIT_COMMAND, { uploadId: db.uploadId }));
  check("on a direct store an upload counts from its begin, before any byte is sent, and its file from its commit",
    directSpace === "ok" && over === NO_ROOM && sent === 200 && JSON.stringify(during) === JSON.stringify({ owner: ann, bytes: 0, files: 0, pending: 12_000 }) && committed === "ok" && (await kept(ann))?.bytes === 12_000, { directSpace, over, sent, during, committed });
  check("after the commit the file counts once", (await refusal(put(ann2, d2))) === NO_ROOM && (await refusal(put(ann2, randomBytes(8_000)))) === "ok");
  await limit({ each: 0 });
  const noLink = await refusal(raw(ann1, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "n", mediaType: "x/y", size: 10, digest: sha(randomBytes(10)) }));
  check("on a direct store with no room left, a caller that cannot use a link is told that, not that its file does not fit", /^failed-precondition not-executed put-begin: this space's store needs a client that uploads directly/.test(noLink), noLink);
  await limit({ each: 45_000 });
  await start();
  check("a restart changes nothing", (await refusal(put(ann2, randomBytes(25_001)))) === NO_ROOM && (await refusal(put(ann2, randomBytes(25_000)))) === "ok");
  objectServer.faults.stopped = true;
  await start();
  const down = await usage(), holders = await askArtifactsEndpoint({ space, servers, auth }, "artifactHolders") as { refused?: string };
  objectServer.faults.stopped = false;
  const fields = [down, ...down.owners].map((o) => Object.keys(o).sort().join());
  check("after a bind that was refused, the read still answers, says that nothing serves and that begun uploads are not known, and has no other field; the reason is with artifactHolders",
    typeof holders.refused === "string" && holders.refused.length > 0 && down.serving === null && down.owners[0]?.owner === ann && down.owners[0].bytes === 45_000 && down.owners[0].pending === null
      && fields[0] === "owners,serving" && fields.slice(1).every((f) => f === "bytes,files,owner,pending"), { down, fields, refused: holders.refused });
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
