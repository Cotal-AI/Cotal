/**
 * A file shared with one agent (SPEC 13.23, `share` and `unshare`), through the real delivery daemon: a real
 * nats-server and real minted credentials, on the default store and on the reference direct store.
 *
 *  - The ref opens the file for the lifecycle it was shared with and for the one that shared it. For everybody
 *    else, and for a ref or a digest that names nothing, the answer is one refusal.
 *  - One operation makes one share: asked again it answers the same, with other input it is a conflict, and an
 *    ended one stays ended. A lost answer makes no second share.
 *  - Nothing is shared too late, for a lifecycle that does not run, or by a caller that does not hold the file.
 *  - Either end can end it. It outlives the lifecycle that made it, and nothing passes to a successor of either.
 *  - It keeps the bytes as long as it stands, and a value the daemon did not write opens nothing.
 *  - A credential minted before `share` existed opens a file shared with it, and can neither share nor end one.
 *  - The handlers themselves, held where a running daemon cannot be: a share that waited is judged when its turn
 *    comes, and one whose daemon stopped before its last step is finished by the next call.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  aclBucket, ARTIFACT_ATTACHMENT_TTL_MS, ARTIFACT_RESERVATION_TTL_MS, ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND, ARTIFACTS_SHARE_COMMAND,
  artifactAttachBucket, composeSpaceAuth, CotalEndpoint, createBrokerAuth, createSpaceAccountAuth, decodeNatsJwt, deleteAcl, EpEnvelopeError, fetchArtifact, idFromCreds, isReachable, listArtifacts,
  mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, nativeNkeySigner, newIdentity, principalKey, provisionAgentDurables, putArtifact, scanKvEntries, serverConfig,
  setupSpaceStreams, shareArtifact, ShareUnconfirmed, unshareArtifact, type ArtifactsCaller, type ArtifactsShareOutput, type ArtifactsShareRecipient, type ArtifactStoreSpace, type EpServeContext, type SecretStore,
} from "@cotal-ai/core";
import {
  ARTIFACT_DATA_CREDS_KIND, ARTIFACT_SWEEPER_CREDS_KIND, DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, daemonEndpointKey, deliveryCredsKey,
  membershipObserverCredsKey, membershipRwCredsKey, readDirectMaterialSnapshot, snapshotMaterialReader,
} from "@cotal-ai/workspace";
import { referenceConfigId, referenceDirectStore, referenceServer, stopReferenceServers } from "@cotal-ai/reference-direct-store";
import { SMOKE_BROKER_TOKEN, createSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { DirectCharges } from "../src/artifact-direct-charges.js";
import { DirectIndex } from "../src/artifact-direct-index.js";
import { DirectObjects } from "../src/artifact-direct-objects.js";
import { directSweep } from "../src/artifact-direct-sweep.js";
import { holdersOf, readIndex } from "../src/artifact-holders.js";
import { isStored } from "../src/artifact-index-rows.js";
import { ArtifactIndex } from "../src/artifact-index.js";
import { attachmentKey, shareFilter, sharePlace } from "../src/artifact-keys.js";
import { sweepOnce } from "../src/artifact-sweep.js";
import { ArtifactVerbs, DigestLocks } from "../src/artifact-verbs.js";
import type { ServeScope } from "../src/endpoint-bind.js";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { ArtifactObjects } from "../src/stores/jetstream-store.js";
import { JETSTREAM_ARTIFACT_STORE } from "../src/stores/jetstream-name.js";
import { servedIndex } from "./_artifact-index.js";
import { pickFreePort } from "./_free-port.js";
import { bindReference } from "./_reference-bind.js";

const EXPECTED_CELLS = 43;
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
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error & { code?: string; outcome?: string }) => `${e.code ?? ""} ${e.outcome ?? ""} ${e.message}`);
const closed = (command: string) => `not-found not-executed ${command}: nothing is shared with you under that ref`;
const HOUR = 60 * 60 * 1000;

const refRoot = mkdtempSync(join(tmpdir(), "share-ref-"));
const settings = { root: refRoot, port: await pickFreePort() };
await referenceServer(settings);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-share");
const spaces = { "the default store": `artshare-a-${Date.now()}`, "a direct store": `artshare-b-${Date.now()}` } as const;
type Kind = keyof typeof spaces;
const accounts = { "the default store": await createSpaceAccountAuth(broker, spaces["the default store"]), "a direct store": await createSpaceAccountAuth(broker, spaces["a direct store"]) };
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, Object.values(accounts), { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js") }));
const nats = spawn("nats-server", ["-c", confPath], { stdio: "ignore" });
const release = teardownOnSignal(nats, brokerDir);
const endpoints: CotalEndpoint[] = [];
const conns: NatsConnection[] = [];
const handles: DeliveryServiceHandle[] = [];

const dial = async (creds: string): Promise<NatsConnection> => {
  const nc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` });
  conns.push(nc);
  return nc;
};

async function run(kind: Kind): Promise<void> {
  const cell = (name: string, ok: boolean, detail?: unknown) => check(`${kind}: ${name}`, ok, detail);
  const space = spaces[kind], account = accounts[kind], auth = composeSpaceAuth(broker, account);
  const provisionerId = newIdentity();
  const provisioner = await mintCreds(auth, provisionerId, "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisioner });
  const provisionerEp = new CotalEndpoint({ space, servers, creds: provisioner, channels: [], consume: false, registerPresence: false, watchPresence: false,
    card: { id: provisionerId.id, name: "provisioner", role: "provisioner", kind: "agent" } });
  provisionerEp.on("error", () => {});
  endpoints.push(provisionerEp);
  await provisionerEp.start();
  const acls = await new Kvm(await dial(provisioner)).open(aclBucket(space));

  const store = new MemoryStore({ kind: "injected", coordinate: `memory:${space}` });
  const composition = { injected: true as const };
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  if (kind === "a direct store") await bindReference(store, space, settings);
  let gen = 0, handle: DeliveryServiceHandle | undefined;
  const start = async () => {
    await handle?.close();
    handle = await startDeliveryService({
      context: { accountPublicKey: account.account.pub, lifecycleUid: `artshare-${++gen}` },
      space, servers, store, storeIdentity: store.identity, stateDir: join(brokerDir, `${space}-${gen}`), endpoints: [ARTIFACTS_ENDPOINT],
    });
    handles.push(handle);
    await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
  };
  await start();

  const channel = "work.shared";
  interface Agent { ep: CotalEndpoint; who: ArtifactsShareRecipient & { lifecycleUid: string } }
  /** These credentials as they were minted before `share` and `unshare` existed: without their request rows. */
  const beforeShare = (creds: string): string => {
    const jwt = /[\w-]+\.[\w-]+\.[\w-]+/.exec(creds)![0], claims = decodeNatsJwt<{ nats: { pub: { allow: string[] } } }>(jwt), bytes = (t: string) => new TextEncoder().encode(t);
    const rows = claims.nats.pub.allow;
    claims.nats.pub.allow = rows.filter((row) => !/\.artifacts\.(un)?share\./.test(row));
    if (claims.nats.pub.allow.length === rows.length) throw new Error("the credentials have no row for share to leave out");
    const body = `${jwt.split(".")[0]}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}`;
    return creds.replace(jwt, `${body}.${Buffer.from(nativeNkeySigner(bytes(auth.account.signingSeed)).sign(bytes(body))).toString("base64url")}`);
  };
  const agentOf = async (owner: string, actor: string, minted = (creds: string) => creds): Promise<Agent> => {
    const lifecycleUid = mintLifecycleUid(), principal = { owner, actor };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid }, { subscribe: [], allowSubscribe: [channel] });
    const id = newIdentity();
    const creds = minted(await mintCreds(auth, id, "agent", { principal, lifecycleUid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] }));
    const ep = new CotalEndpoint({ space, servers, creds, lifecycleUid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, ...principal, name: actor, kind: "agent" } });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return { ep, who: { ...principal, lifecycleUid } };
  };
  /** End this agent's lifecycle as a despawn does, and start the same agent again. */
  const replace = async (a: Agent): Promise<Agent> => {
    await deleteAcl(acls, principalKey(a.who.owner, a.who.actor).key, a.who.lifecycleUid);
    return agentOf(a.who.owner, a.who.actor);
  };
  const put = async (a: Agent, bytes: Uint8Array) => (await putArtifact(a.ep, bytes, { name: "plan.bin", mediaType: "x/plan" })).digest;
  const raw = async <T,>(ep: ArtifactsCaller, command: string, args: Record<string, unknown>): Promise<T> => {
    const r = await ep.invokeService(ARTIFACTS_ENDPOINT, command, args);
    if (!r.reply.ok) throw r.reply.error;
    return r.reply.data as T;
  };
  const share = (a: Agent, args: { operationId: string; digest: string; to: ArtifactsShareRecipient; until: number }) => raw<ArtifactsShareOutput>(a.ep, ARTIFACTS_SHARE_COMMAND, args);
  const opens = async (a: Agent, digest: string, ref: string) => sha((await fetchArtifact(a.ep, digest, { ref })).bytes) === digest;
  const op = (digest: string, to: Agent) => ({ operationId: randomUUID(), digest, to: to.who, until: Date.now() + HOUR });

  let ann = await agentOf("u_ann", "one"), ben = await agentOf("u_ben", "one");
  const eve = await agentOf("u_ann", "two");
  const bytes = randomBytes(150_000), digest = await put(ann, bytes);

  // ---- who a share opens for ----
  const made = await shareArtifact(ann.ep, { digest, to: ben.who });
  const got = await fetchArtifact(ben.ep, digest, { ref: made.ref });
  cell("the ref opens the file, with its name and type, for the agent it was shared with and for the one that shared it, for 14 days",
    sha(got.bytes) === digest && got.name === "plan.bin" && got.mediaType === "x/plan" && await opens(ann, digest, made.ref) && Math.abs(made.expiresAt - Date.now() - ARTIFACT_ATTACHMENT_TTL_MS) < 60_000, made);
  const other = await put(ann, randomBytes(20));
  const refused = {
    stranger: await refusal(fetchArtifact(eve.ep, digest, { ref: made.ref })),
    unknownRef: await refusal(fetchArtifact(ben.ep, digest, { ref: "0".repeat(32) })),
    otherDigest: await refusal(fetchArtifact(ben.ep, other, { ref: made.ref })),
  };
  cell("another agent of the same owner, a ref nobody made and another file under the ref get one and the same refusal", Object.values(refused).every((r) => r === closed("fetch-begin")), refused);
  const byChannel = await refusal(fetchArtifact(ben.ep, digest, channel));
  cell("a share attaches the file in no channel", byChannel === "not-found not-executed fetch-begin: unknown digest" && (await listArtifacts(ben.ep, { channel })).rows.length === 0, byChannel);
  const both = await refusal(raw(ben.ep, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest, ref: made.ref, channel })), neither = await refusal(raw(ben.ep, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest }));
  cell("a fetch names a channel or a ref, never both or neither", both.startsWith("bad-request") && neither.startsWith("bad-request"), { both, neither });

  // ---- one operation, one share ----
  const first = op(digest, ben), one = await share(ann, first), again = await share(ann, first);
  const changed = [await refusal(share(ann, { ...first, to: eve.who })), await refusal(share(ann, { ...first, digest: other })), await refusal(share(ann, { ...first, until: first.until + 1 }))];
  const elsewhere = await share(eve, { ...first, digest: await put(eve, bytes) });
  cell("the same operation answers the same share, with any other input it is a conflict, and another agent's operation under that id is its own",
    JSON.stringify(one) === JSON.stringify(again) && one.ref !== made.ref && changed.every((r) => r.startsWith("conflict not-executed")) && elsewhere.ref !== one.ref, { one, again, changed });
  {
    const rows = async () => (await scanKvEntries(await new Kvm(await dial(await mintCreds(auth, newIdentity(), "artifact-sweeper"))).open(artifactAttachBucket(space)), "=to.*.*")).entries.length;
    const before = await rows(), lost = () => new EpEnvelopeError("deadline-exceeded", "the answer was lost", undefined, "unknown");
    let calls = 0, losses = 1;
    const lossy: ArtifactsCaller = { space, invokeService: async (...a) => {
      const r = await ann.ep.invokeService(...a);
      if (++calls <= losses) throw lost();
      return r;
    } };
    const s = await shareArtifact(lossy, { digest, to: ben.who });
    cell("when the answer is lost the client asks for the same operation again, and there is one share", calls === 2 && await rows() === before + 1 && await opens(ben, digest, s.ref), { calls });
    calls = 0; losses = 2;
    const unknown = await shareArtifact(lossy, { digest, to: ben.who }).then(() => undefined, (e: unknown) => e);
    const settled = unknown instanceof ShareUnconfirmed ? await shareArtifact(ann.ep, unknown.operation) : undefined;
    cell("when both answers are lost the error carries the operation, and asking for it again gives that one share",
      calls === 2 && settled !== undefined && await rows() === before + 2 && await opens(ben, digest, settled.ref), { calls, unknown, settled });
  }
  {
    const { lifecycleUid: _named, ...anyRun } = ben.who, unnamed = { ...op(digest, ben), to: anyRun };
    const s = await share(ann, unnamed), named = await share(ann, { ...unnamed, to: ben.who }), wrong = await refusal(share(ann, { ...unnamed, to: { ...anyRun, lifecycleUid: mintLifecycleUid() } }));
    cell("without a lifecycle in it, a share is for the one that runs when it is accepted", await opens(ben, digest, s.ref) && named.ref === s.ref && wrong.startsWith("conflict not-executed"), { s, named, wrong });
  }
  const gone = { ...ben.who, lifecycleUid: mintLifecycleUid() };
  const never = {
    late: await refusal(share(ann, { ...op(digest, ben), until: Date.now() - 1 })),
    far: await refusal(share(ann, { ...op(digest, ben), until: Date.now() + 25 * HOUR })),
    notRunning: await refusal(share(ann, { ...op(digest, ben), to: gone })),
    nobody: await refusal(share(ann, { ...op(digest, ben), to: { owner: "u_none", actor: "one", lifecycleUid: gone.lifecycleUid } })),
    notHeld: await refusal(share(ben, op(digest, ann))),
    noFile: await refusal(share(ann, op(sha(randomBytes(9)), ben))),
  };
  cell("nothing is shared too late or too far ahead, with a lifecycle that does not run, or by a caller that does not hold the file, although it can open it",
    never.late.startsWith("expired not-executed") && never.far.startsWith("bad-request not-executed") && never.notRunning.startsWith("failed-precondition not-executed") && never.nobody === never.notRunning
      && never.notHeld === "permission-denied not-executed share: not authorized for that file" && never.noFile === never.notHeld, never);

  // ---- ending one ----
  const strangerEnds = await refusal(unshareArtifact(eve.ep, { digest, ref: one.ref }));
  await unshareArtifact(ann.ep, { digest, ref: one.ref });
  const ended = [await refusal(fetchArtifact(ben.ep, digest, { ref: one.ref })), await refusal(fetchArtifact(ann.ep, digest, { ref: one.ref }))];
  const twice = await refusal(unshareArtifact(ann.ep, { digest, ref: one.ref })), revived = await refusal(share(ann, first));
  cell("the agent that shared ends it: nobody opens it afterwards, ending it twice is fine, and its operation does not make it again; the other share of the file stands, and a stranger ends nothing",
    strangerEnds === closed("unshare") && ended.every((r) => r === closed("fetch-begin")) && twice === "ok" && revived.startsWith("failed-precondition not-executed") && await opens(ben, digest, made.ref), { strangerEnds, ended, twice, revived });
  const forBen = await share(ann, op(digest, ben));
  await unshareArtifact(ben.ep, { digest, ref: forBen.ref });
  cell("the agent it was shared with can end it too", (await refusal(fetchArtifact(ann.ep, digest, { ref: forBen.ref }))) === closed("fetch-begin"));

  {
    const s = await share(ann, op(digest, ben)), chunk = (offset: number) => refusal(raw(ben.ep, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest, ref: s.ref, offset, accept: ["link"] }));
    const begun = await chunk(0);
    await unshareArtifact(ann.ep, { digest, ref: s.ref });
    const next = await chunk(1);
    cell("a share that ends while its file is being fetched gives no further chunk", begun === "ok" && next === closed("fetch-chunk"), { begun, next });
  }
  {
    const old = await agentOf("u_old", "one", beforeShare), s = await share(ann, op(digest, old)), file = await put(old, randomBytes(30));
    const tries = { share: await refusal(share(old, op(file, ben))), unshare: await refusal(unshareArtifact(old.ep, { digest, ref: s.ref })) };
    cell("a credential minted before `share` existed opens a file shared with it, and the broker lets it neither share nor end one",
      await opens(old, digest, s.ref) && Object.values(tries).every((t) => /permission/i.test(t)), tries);
  }

  // ---- a restart, and a value the daemon did not write ----
  const kept = op(digest, ben), before = await share(ann, kept);
  await start();
  cell("after a restart of the daemon the operation answers the same share and the ref opens it", JSON.stringify(await share(ann, kept)) === JSON.stringify(before) && await opens(ben, digest, before.ref));
  const sweeper = await dial((await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_SWEEPER_CREDS_KIND)))!), data = await dial((await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_DATA_CREDS_KIND)))!);
  const attach = await new Kvm(await dial(await mintCreds(auth, newIdentity(), "artifact-sweeper"))).open(artifactAttachBucket(space));
  const loneBytes = randomBytes(700), lone = await put(ann, loneBytes), hit = op(lone, ben), over = await share(ann, hit);
  const keyOf = (ref: string, d: string) => `=to.${ref}.${d.slice(7)}`;
  const row = (await scanKvEntries(attach, "=to.*.*")).entries.find((e) => e.key === keyOf(over.ref, lone))!;
  await attach.put(keyOf("ab".repeat(16), lone), row.value);
  const copied = await refusal(fetchArtifact(ben.ep, lone, { ref: "ab".repeat(16) }));
  await attach.put(row.key, row.value);
  const replaced = await refusal(fetchArtifact(ben.ep, lone, { ref: over.ref })), retried = await refusal(share(ann, hit));
  cell("a share's row copied under another ref, or written again in its place, opens nothing, and its operation is refused until a new one is used",
    copied === closed("fetch-begin") && replaced === closed("fetch-begin") && retried.startsWith("failed-precondition not-executed share: what stands under this operation id cannot be read") && await opens(ben, lone, (await share(ann, op(lone, ben))).ref), { copied, replaced, retried });

  // ---- the lifecycles at its two ends ----
  const oldAnn = ann, oldBen = ben;
  ann = await replace(oldAnn);
  const afterSharer = { reads: await opens(ben, digest, before.ref), successorReads: await refusal(fetchArtifact(ann.ep, digest, { ref: before.ref })), successorEnds: await refusal(unshareArtifact(ann.ep, { digest, ref: before.ref })) };
  ben = await replace(oldBen);
  const afterReader = { successorReads: await refusal(fetchArtifact(ben.ep, digest, { ref: before.ref })), old: await refusal(fetchArtifact(oldBen.ep, digest, { ref: before.ref })) };
  cell("a share outlives the lifecycle that made it, and a new start of either agent can neither open nor end it",
    afterSharer.reads && afterSharer.successorReads === closed("fetch-begin") && afterSharer.successorEnds === closed("unshare") && afterReader.successorReads === closed("fetch-begin") && afterReader.old.startsWith("permission-denied"), { afterSharer, afterReader });

  // ---- the stores, opened here as the daemon has them ----
  const direct = kind === "a direct store";
  const sweepKv = await servedIndex(sweeper, space, store, direct ? referenceConfigId(settings) : JETSTREAM_ARTIFACT_STORE);
  let objects: ArtifactStoreSpace, directPass: ((now: number) => ReturnType<typeof directSweep>) | undefined;
  if (direct) {
    const index = new DirectIndex(await servedIndex(data, space, store, referenceConfigId(settings)));
    const o = new DirectObjects(referenceDirectStore.open(space, { material: snapshotMaterialReader(await readDirectMaterialSnapshot(store, space, referenceDirectStore)) }), referenceDirectStore);
    await o.prove();
    o.bindIndex(index);
    objects = o;
    directPass = (now) => directSweep({ objects: o, index, kv: sweepKv, charges: new DirectCharges(), locks: new DigestLocks(), fence: () => {}, now, log: () => {} });
  } else objects = new ArtifactObjects(data, space, sweeper);
  const sweep = (offset: number) => sweepOnce({ space, objects, kv: sweepKv, locks: new DigestLocks(), fence: () => {}, emit: () => {}, now: () => Date.now() + offset, ...(directPass ? { direct: directPass } : {}) });

  // ---- the handlers, held inside the digest's lock ----
  const index = new ArtifactIndex(await servedIndex(data, space, store, direct ? referenceConfigId(settings) : JETSTREAM_ARTIFACT_STORE));
  const at: Partial<Record<string, () => Promise<void>>> = {};
  let running: string | undefined = ben.who.lifecycleUid, clock: number | undefined;
  const verbs = new ArtifactVerbs({
    space, stores: () => ({ index, objects }), locks: new DigestLocks(), now: () => clock ?? Date.now(),
    fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }), mayReadChannel: async () => {}, readChatEntry: async () => undefined,
    liveLifecycle: async () => running, sharesOf: (ref) => sweepKv.attach.scan(shareFilter(ref)),
    hold: async (point) => { const run = at[point]; delete at[point]; await run?.(); },
  });
  const scope = { generation: 0, fence: { check: () => {} } } as unknown as ServeScope;
  const as = (a: Agent) => ({ owner: a.who.owner, actor: a.who.actor, uid: a.who.lifecycleUid });
  const ctx = (a: Agent, args: object) => ({ identity: {}, subject: { caller: as(a) }, request: { args }, replyFits: () => true }) as unknown as EpServeContext;
  const stored = async (operationId: string) => (await sweepKv.attach.scan(shareFilter(index.shareRef(as(ann), operationId)))).filter(isStored).length;
  {
    const waited = await put(ann, randomBytes(40)), tooLate = op(waited, ben), moved = op(waited, ben), unnamed = { ...op(waited, ben), to: { owner: ben.who.owner, actor: ben.who.actor } };
    at["confirm-locked"] = async () => { clock = tooLate.until; };
    const expired = await refusal(verbs.share(scope)(ctx(ann, tooLate)));
    clock = undefined;
    at["confirm-locked"] = async () => { running = "another-lifecycle"; };
    const replacedMeanwhile = await refusal(verbs.share(scope)(ctx(ann, moved)));
    clock = unnamed.until - 1;
    const { ref } = await verbs.share(scope)(ctx(ann, unnamed));
    clock = undefined;
    running = ben.who.lifecycleUid;
    const forTheNewOne = await refusal(fetchArtifact(ben.ep, waited, { ref }));
    cell("a share that waited for its file is judged when its turn comes: at `until`, or for a recipient that was replaced, nothing is shared; without a lifecycle named it is for the one that runs then",
      expired.startsWith("expired not-executed") && replacedMeanwhile.startsWith("failed-precondition not-executed") && await stored(tooLate.operationId) === 0 && await stored(moved.operationId) === 0 && forTheNewOne === closed("fetch-begin"),
      { expired, replacedMeanwhile, forTheNewOne });
  }
  {
    const ended = { generation: 0, fence: { check: (_generation: number, what: string, outcome?: "not-executed" | "unknown") => { throw new EpEnvelopeError("unavailable", `the serving generation moved before ${what}`, undefined, outcome); } } } as unknown as ServeScope;
    const refusals = { share: await refusal(verbs.share(ended)(ctx(ann, op(sha(randomBytes(9)), ben)))), unshare: await refusal(verbs.unshare(ended)(ctx(ann, { digest, ref: "0".repeat(32) }))) };
    cell("a refusal that was worked out while the daemon stopped serving is not given: the answer is to ask again", Object.values(refusals).every((r) => r === "unavailable not-executed the serving generation moved before the refusal reply"), refusals);
  }
  {
    const consume = index.consumeReservation.bind(index), reserved = async (d: string) => (await index.readReservation(d, as(ann)))?.value.reservationId;
    /** Share a new file through a daemon that stops once the share's row is written. */
    const stopped = async () => {
      const file = randomBytes(41), d = await put(ann, file), o = op(d, ben);
      index.consumeReservation = () => Promise.reject(new Error("the daemon stopped"));
      const cut = await refusal(verbs.share(scope)(ctx(ann, o)));
      index.consumeReservation = consume;
      return { file, d, o, left: cut.endsWith("the daemon stopped") && await reserved(d) !== undefined };
    };
    const a = await stopped(), again = await share(ann, a.o), afterAgain = await reserved(a.d);
    const b = await stopped();
    await put(ann, b.file);
    const newer = await reserved(b.d);
    await share(ann, b.o);
    const c = await stopped(), ref = index.shareRef(as(ann), c.o.operationId);
    await unshareArtifact(ann.ep, { digest: c.d, ref });
    cell("a share whose daemon stopped before its last step is finished by the next call: the upload's hold goes when the operation is asked for again or the share is ended, and a later upload's hold stays",
      a.left && b.left && c.left && await opens(ben, a.d, again.ref) && afterAgain === undefined && newer !== undefined && await reserved(b.d) === newer && await reserved(c.d) === undefined, { a, afterAgain, newer });
  }
  {
    const o = op(await put(ann, randomBytes(42)), ben), { ref } = await share(ann, o);
    await unshareArtifact(ann.ep, { digest: o.digest, ref });
    const attachments = (await readIndex(sweepKv)).attachments.filter((r) => r.key === attachmentKey(sharePlace(ref), o.digest));
    const live = (now: number) => holdersOf({ marker: undefined, pointers: [], uploads: [], pending: [], principals: [], attachments, digestIndex: [], refused: 0 }, now).live;
    cell("an ended share keeps the space on its store until its operation can be accepted no more, so a store change does not forget it", attachments.length === 1 && live(Date.now()) === 1 && live(o.until) === 0, { attachments });
  }
  if (!direct) {
    const d = await put(ann, randomBytes(43)), { ref } = await share(ann, op(d, ben));
    at["fetch-read"] = async () => { await objects.removeRecord(d, () => {}); await objects.removeBytes(d, () => {}); };
    const gone = await refusal(verbs.fetchChunk(scope)(ctx(ben, { digest: d, ref, offset: 0 })));
    cell("when the bytes go while a chunk is read, a share gives its one refusal", gone === closed("fetch-chunk"), gone);
  }

  // ---- what keeps the bytes ----
  const held = await put(ann, randomBytes(900)), dropped = await put(ann, randomBytes(901));
  const holds = await share(ann, op(held, ben)), drops = await share(ann, op(dropped, ben));
  await unshareArtifact(ben.ep, { digest: dropped, ref: drops.ref });
  await sweep(ARTIFACT_RESERVATION_TTL_MS + HOUR);
  const day = { held: await opens(ben, held, holds.ref), dropped: await objects.stat(dropped), lone: await objects.stat(lone) };
  await sweep(ARTIFACT_ATTACHMENT_TTL_MS + HOUR);
  const later = { held: await objects.stat(held), ref: await refusal(fetchArtifact(ben.ep, held, { ref: holds.ref })), lone: await objects.stat(lone) };
  cell("a share keeps the bytes past the upload's own day and until it lapses, one that was ended does not, and a value the daemon did not write in a share's place keeps them",
    day.held && day.dropped === undefined && day.lone !== undefined && later.held === undefined && later.ref === closed("fetch-begin") && later.lone !== undefined, { day, later });
}

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  for (const kind of Object.keys(spaces) as Kind[]) await run(kind);
} catch (e) {
  check("the suite ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  for (const c of conns) await c.close().catch(() => {});
  for (const h of handles) await h.close().catch(() => {});
  await release();
  await stopReferenceServers();
  rmSync(refRoot, { recursive: true, force: true });
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) { console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`); process.exitCode = 1; }
