/**
 * A file shared with one agent (SPEC 13.23, `share` and `unshare`), through the real delivery daemon: a real
 * nats-server and real minted credentials, on the default store and on the reference direct store.
 *
 *  - The ref opens the file for the lifecycle it was shared with and for the one that shared it. For everybody
 *    else, and for a ref or a digest that names nothing, the answer is one refusal.
 *  - The caller's ref and the digest name one share: asked again it answers the same, for another recipient or
 *    from another agent that holds the file it is a conflict, and an ended one stays ended. A lost answer makes no
 *    second share, and a caller that does not hold the file learns nothing of a ref.
 *  - The digest alone opens the share that lapses last of those that open for the caller, and names its ref. Whatever
 *    the reason that none does, the answer is one refusal, and a digest with too many records says so.
 *  - Nothing is shared with a lifecycle that does not run, or by a caller that does not hold the file.
 *  - Either end can end it. It outlives the lifecycle that made it, and nothing passes to a successor of either.
 *  - It keeps the bytes as long as it stands, and a value the daemon did not write opens nothing.
 *  - A credential minted before `share` existed opens a file shared with it, and can neither share nor end one.
 *  - The handlers themselves, held where a running daemon cannot be: a share that waited is judged when its turn
 *    comes and not begun once its request's own limit has passed, and an attachment or share whose daemon stopped before its last step is no unconfirmed upload to the
 *    sweep, however late that one runs.
 *  - The two names of a saved session's transfer (SPEC 13.22) hold a file only while their lifecycles run. What they
 *    held goes with the next sweep, and nothing that anybody else holds does.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  aclBucket, aclRetired, confirmAttach, ARTIFACT_ATTACHMENT_TTL_MS, ARTIFACT_RESERVATION_TTL_MS, ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND, ARTIFACTS_FETCH_CHUNK_COMMAND, ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_READ_CAPABILITY, ARTIFACTS_SHARE_COMMAND,
  artifactAttachBucket, artifactPossessBucket, composeSpaceAuth, CotalEndpoint, createBrokerAuth, createSpaceAccountAuth, decodeNatsJwt, deleteAcl, EP_UNANSWERED, EP_UNDECLARED_ARG, EpEnvelopeError, fenceAcl, fetchArtifact, idFromCreds, isReachable, listArtifacts,
  mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, nativeNkeySigner, newIdentity, principalKey, provisionAgentDurables, putArtifact, scanKvEntries, serverConfig,
  setupSpaceStreams, shareArtifact, ShareUnconfirmed, unshareArtifact, type ArtifactsCaller, type ArtifactSource, type ArtifactsFetchBeginOutput, type ArtifactsShareInput, type ArtifactsShareOutput, type ArtifactsShareRecipient, type ArtifactStoreSpace, type EpServeContext, type SecretStore,
  giveArtifact, ReadRulesWork,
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
import { ArtifactIndex, type AttachmentRow } from "../src/artifact-index.js";
import type { IndexRows } from "../src/artifact-index-rows.js";
import type { ChatEntryForConfirm } from "../src/artifact-chat-read.js";
import { attachmentIndexKey, attachmentKey, digestIndexFilter, digestPrincipalFilter, digestSharesFilter, directPointerKey, directUploadKey, isShareHold, principalDigestKey, sharePlace } from "../src/artifact-keys.js";
import { ownerUsage } from "../src/artifact-usage.js";
import { sweepOnce, transferOver, type SweepDeps, UNCONFIRMED_COMMIT_EVENT, UNDECIDED_COMMIT_EVENT } from "../src/artifact-sweep.js";
import { ArtifactVerbs, DigestLocks, type VerbDeps } from "../src/artifact-verbs.js";
import type { ServeScope } from "../src/endpoint-bind.js";
import { startDeliveryService, type DeliveryServiceHandle } from "../src/index.js";
import { ArtifactObjects } from "../src/stores/jetstream-store.js";
import { JETSTREAM_ARTIFACT_STORE } from "../src/stores/jetstream-name.js";
import { afterWriteOf, servedIndex } from "./_artifact-index.js";
import { pickFreePort } from "./_free-port.js";
import { withRequestAccount } from "./_request-account.js";
import { bindReference } from "./_reference-bind.js";

const EXPECTED_CELLS = 162;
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
const CLOSED_ALONE = "not-found not-executed fetch-begin: nothing is shared with you under that digest";
const HOUR = 60 * 60 * 1000;
// The broker states a publisher by its principal, whose owner has to be a well-formed owner token (SPEC 3).
const [ANN, BEN, OLD] = ["ann", "ben", "old"].map((name) => `u_${name.padEnd(26, "a")}`) as [string, string, string];

const refRoot = mkdtempSync(join(tmpdir(), "share-ref-"));
const settings = { root: refRoot, port: await pickFreePort() };
await referenceServer(settings);
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = await createBrokerAuth("artifacts-share");
const spaces = { "the default store": `artshare-a-${Date.now()}`, "a direct store": `artshare-b-${Date.now()}` } as const;
type Kind = keyof typeof spaces;
const accounts = { "the default store": await createSpaceAccountAuth(broker, spaces["the default store"]), "a direct store": await createSpaceAccountAuth(broker, spaces["a direct store"]) };
const requestAccounts = { "the default store": await withRequestAccount(broker, accounts["the default store"]), "a direct store": await withRequestAccount(broker, accounts["a direct store"]) };
const brokerDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const confPath = join(brokerDir, "server.conf");
writeFileSync(confPath, serverConfig(broker, Object.values(accounts), { transport: { kind: "plaintext" }, port, storeDir: join(brokerDir, "js"),
  extraAccounts: Object.values(requestAccounts).flatMap((r) => r.extraAccounts) }));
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

async function run(kind: Kind) {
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
  await requestAccounts[kind].save(store);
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
  const agentOf = async (owner: string, actor: string, minted = (creds: string) => creds, capability = ARTIFACTS_CAPABILITY, lifecycleUid = mintLifecycleUid()): Promise<Agent> => {
    const principal = { owner, actor };
    await provisionAgentDurables(provisionerEp, { ...principal, lifecycleUid }, { subscribe: [], allowSubscribe: [channel] });
    const id = newIdentity();
    const creds = minted(await mintCreds(auth, id, "agent", { principal, lifecycleUid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [capability] }));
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
  const share = async (a: Agent, args: ArtifactsShareInput) => ({ ref: args.ref, ...await raw<ArtifactsShareOutput>(a.ep, ARTIFACTS_SHARE_COMMAND, { ...args }) });
  const opens = async (a: Agent, digest: string, ref: string) => sha((await fetchArtifact(a.ep, digest, { ref })).bytes) === digest;
  /** Fetch the file by its digest alone: "ok", or the refusal. */
  const alone = (a: Agent, digest: string) => refusal(fetchArtifact(a.ep, digest, undefined).then((r) => { if (sha(r.bytes) !== digest || r.name !== "plan.bin") throw new Error("another file"); }));
  const op = (digest: string, to: Agent): ArtifactsShareInput => ({ ref: randomBytes(16).toString("hex"), digest, to: to.who });

  let ann = await agentOf(ANN, "one"), ben = await agentOf(BEN, "one");
  const eve = await agentOf(ANN, "two");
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
  const post = async (ref?: string) => (await ann.ep.multicastWithAck("a file", { channel, parts: [{ kind: "artifact", name: "plan.bin", mediaType: "x/plan", digest: other, size: 20, ...(ref === undefined ? {} : { ref }) }] })).seq;
  const withRef = await refusal(confirmAttach(ann.ep, { digest: other, channel, seq: await post(made.ref) })), plain = await refusal(confirmAttach(ann.ep, { digest: other, channel, seq: await post() }));
  cell("a part with a ref in a channel attaches nothing there, and the same part without one does", withRef.startsWith("permission-denied") && plain === "ok", { withRef, plain });
  const both = await refusal(raw(ben.ep, ARTIFACTS_FETCH_BEGIN_COMMAND, { digest, ref: made.ref, channel })), neither = await refusal(raw(ben.ep, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest, offset: 0 }));
  cell("a fetch never names both a channel and a ref, and a chunk is not asked for with neither", both.startsWith("bad-request") && neither.startsWith("bad-request"), { both, neither });

  {
    const reader = await agentOf(BEN, "reader", undefined, ARTIFACTS_READ_CAPABILITY), given = await shareArtifact(ann.ep, { digest, to: reader.who });
    const opened = await opens(reader, digest, given.ref), notItsOwn = await refusal(fetchArtifact(reader.ep, digest, { ref: made.ref }));
    const denied = { share: await refusal(share(reader, op(digest, eve))), unshare: await refusal(unshareArtifact(reader.ep, { digest, ref: given.ref })) };
    cell("a recipient that holds only artifacts-read opens the file shared with it and no other, and the broker refuses it a share and the end of one",
      opened && notItsOwn === closed("fetch-begin") && Object.values(denied).every((r) => r.startsWith("permission-denied not-executed")) && await opens(reader, digest, given.ref), { opened, notItsOwn, denied });
  }

  // ---- one ref, one share ----
  const shares = await new Kvm(await dial(await mintCreds(auth, newIdentity(), "artifact-sweeper"))).open(artifactAttachBucket(space));
  const rows = async () => (await scanKvEntries(shares, "=to.*.*")).entries.length;
  const first = op(digest, ben), one = await share(ann, first), again = await share(ann, first);
  const notHolder = { taken: await refusal(share(eve, first)), free: await refusal(share(eve, op(digest, ben))) };
  cell("a caller that does not hold the file gets one refusal, whether or not its ref names a share", notHolder.taken === "permission-denied not-executed share: not authorized for that file" && notHolder.free === notHolder.taken, notHolder);
  await put(eve, bytes);
  const otherwise = { recipient: await refusal(share(ann, { ...first, to: eve.who })), sharer: await refusal(share(eve, first)) };
  const otherFile = await share(ann, { ...first, digest: other });
  cell("asked for again under its ref a share answers as before; for another recipient, or from another agent that holds the file, the ref is refused; another file under it is another share",
    JSON.stringify(one) === JSON.stringify(again) && Object.values(otherwise).every((r) => r.startsWith("conflict not-executed")) && await opens(ben, other, otherFile.ref) && await opens(ben, digest, one.ref), { one, again, otherwise });
  {
    const o = op(digest, ben), before = await rows(), all = await Promise.all([o, o, o, o].map((x) => share(ann, x)));
    cell("asked for four times at once, there is one share and one answer", await rows() === before + 1 && new Set(all.map((r) => r.expiresAt)).size === 1, all);
  }
  {
    const lost = () => new EpEnvelopeError("deadline-exceeded", "the answer was lost", undefined, "unknown");
    let calls = 0, answers: ("lost" | "refused" | "given")[] = [];
    /** Loses an answer after the server gave it, or refuses a call before the server sees it. */
    const lossy: ArtifactsCaller = { space, invokeService: async (...a) => {
      const now = answers[calls++] ?? "given";
      if (now === "refused") throw new EpEnvelopeError("permission-denied", "this connection may not send that", undefined, "not-executed");
      const r = await ann.ep.invokeService(...a);
      if (now === "lost") throw lost();
      return r;
    } };
    const ask = (...how: typeof answers) => { calls = 0; answers = how; return shareArtifact(lossy, { digest, to: ben.who }); };
    const before = await rows(), s = await ask("lost");
    cell("when the answer is lost the client asks for the same share again, and there is one", calls === 2 && await rows() === before + 1 && await opens(ben, digest, s.ref), { calls });
    const settle = async (...how: typeof answers) => {
      const had = await rows(), e = await ask(...how).then(() => undefined, (x: unknown) => x);
      if (!(e instanceof ShareUnconfirmed)) return { e };
      const made = await rows() - had, opened = await opens(ben, digest, e.share.ref);
      await unshareArtifact(ann.ep, e.share);
      const { code, outcome, details } = e.toEpError(), named = code === "unavailable" && outcome === "unknown" && details?.[0]?.digest === digest && details[0].ref === e.share.ref;
      return { calls, made, opened, named, ended: await refusal(fetchArtifact(ben.ep, digest, { ref: e.share.ref })) === closed("fetch-begin") };
    };
    const tries = { bothLost: await settle("lost", "lost"), retryRefused: await settle("lost", "refused") };
    cell("when the second answer is lost too, or the second request is refused before the server looks, there is one share, and the error names it, also to the caller of an endpoint that lets it through, so it can be ended",
      Object.values(tries).every((t) => t.calls === 2 && t.made === 1 && t.opened === true && t.named === true && t.ended === true), tries);
    const never = await refusal(ask("refused"));
    cell("a first request that was refused is reported as that refusal", calls === 1 && never === "permission-denied not-executed this connection may not send that", never);
  }
  {
    const { lifecycleUid: _named, ...anyRun } = ben.who, unnamed = { ...op(digest, ben), to: anyRun }, named = op(digest, ben);
    const s = await share(ann, unnamed), n = await share(ann, named);
    const after = { named: await share(ann, { ...unnamed, to: ben.who }), unnamed: await share(ann, { ...named, to: anyRun }) };
    const wrong = await refusal(share(ann, { ...unnamed, to: { ...anyRun, lifecycleUid: mintLifecycleUid() } }));
    cell("without a lifecycle in it, a share is for the one that runs then, and asked for again with or without that lifecycle it is the same share",
      await opens(ben, digest, s.ref) && after.named.expiresAt === s.expiresAt && after.unnamed.expiresAt === n.expiresAt && wrong.startsWith("conflict not-executed"), { s, n, after, wrong });
  }
  const gone = { ...ben.who, lifecycleUid: mintLifecycleUid() };
  const never = {
    notRunning: await refusal(share(ann, { ...op(digest, ben), to: gone })),
    nobody: await refusal(share(ann, { ...op(digest, ben), to: { owner: "u_none", actor: "one", lifecycleUid: gone.lifecycleUid } })),
    notHeld: await refusal(share(ben, op(digest, ann))),
    noFile: await refusal(share(ann, op(sha(randomBytes(9)), ben))),
  };
  cell("nothing is shared with a lifecycle that does not run, or by a caller that does not hold the file, although it can open it",
    never.notRunning.startsWith("failed-precondition not-executed") && never.nobody === never.notRunning
      && never.notHeld === "permission-denied not-executed share: not authorized for that file" && never.noFile === never.notHeld, never);

  // ---- ending one ----
  const strangerEnds = await refusal(unshareArtifact(eve.ep, { digest, ref: one.ref }));
  await unshareArtifact(ann.ep, { digest, ref: one.ref });
  const ended = [await refusal(fetchArtifact(ben.ep, digest, { ref: one.ref })), await refusal(fetchArtifact(ann.ep, digest, { ref: one.ref }))];
  const twice = await refusal(unshareArtifact(ann.ep, { digest, ref: one.ref })), revived = await refusal(share(ann, first));
  cell("the agent that shared ends it: nobody opens it afterwards, ending it twice is fine, and its ref does not make it again; the other share of the file stands, and a stranger ends nothing",
    strangerEnds === closed("unshare") && ended.every((r) => r === closed("fetch-begin")) && twice === "ok" && revived === "failed-precondition not-executed share: the share under that ref has ended; use a new ref" && await opens(ben, digest, made.ref), { strangerEnds, ended, twice, revived });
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
    const old = await agentOf(OLD, "one", beforeShare), s = await share(ann, op(digest, old)), file = await put(old, randomBytes(30));
    const tries = { share: await refusal(share(old, op(file, ben))), unshare: await refusal(unshareArtifact(old.ep, { digest, ref: s.ref })) };
    cell("a credential minted before `share` existed opens a file shared with it, and the broker lets it neither share nor end one",
      await opens(old, digest, s.ref) && Object.values(tries).every((t) => /permission/i.test(t)), tries);
  }

  // ---- a digest alone ----
  {
    const file = await put(ann, randomBytes(140_000)), s = await share(ann, op(file, ben));
    const begin = (args: Record<string, unknown>) => raw<ArtifactsFetchBeginOutput>(ben.ep, ARTIFACTS_FETCH_BEGIN_COMMAND, args).catch((e: Error) => ({ refused: e.message, ref: undefined }));
    const opened = [await alone(ben, file), await alone(ann, file)], found = await begin({ digest: file }), named = await begin({ digest: file, ref: s.ref });
    cell("the digest alone opens the file for the agent it was shared with and for the one that shared it; the answer names the ref, and the answer to a fetch with a ref does not",
      opened.join() === "ok,ok" && found.ref === s.ref && !("ref" in named), { opened, found, named });
    const reader = await agentOf(BEN, "alone", undefined, ARTIFACTS_READ_CAPABILITY);
    await share(ann, op(file, reader));
    const readerOpens = await alone(reader, file);
    cell("an agent that holds only artifacts-read opens a file shared with it by the digest alone", readerOpens === "ok", readerOpens);
    const posted = await put(ann, randomBytes(21));
    await confirmAttach(ann.ep, { digest: posted, channel, seq: (await ann.ep.multicastWithAck("a file", { channel, parts: [{ kind: "artifact", name: "plan.bin", mediaType: "x/plan", digest: posted, size: 21 }] })).seq });
    const inChannel = await refusal(fetchArtifact(ben.ep, posted, channel)), begun = await begin({ digest: file });
    await unshareArtifact(ann.ep, { digest: file, ref: s.ref });
    const chunk = await refusal(raw(ben.ep, ARTIFACTS_FETCH_CHUNK_COMMAND, { digest: file, ref: begun.ref, offset: 0, accept: ["link"] }));
    cell("a share that ends after the digest found it gives no chunk", begun.ref === s.ref && chunk === closed("fetch-chunk"), { begun, chunk });
    const none = { stranger: await alone(eve, file), noFile: await alone(ben, sha(randomBytes(11))), onlyInAChannel: await alone(ben, posted), ended: await alone(ben, file) };
    cell("another agent of the same owner, a file nobody stored, a file that is only attached in a channel the caller reads, and a share that has ended get one and the same refusal",
      inChannel === "ok" && Object.values(none).every((r) => r === CLOSED_ALONE), { inChannel, none });
  }

  // ---- a restart, and a value the daemon did not write ----
  const kept = op(digest, ben), before = await share(ann, kept);
  await start();
  cell("after a restart of the daemon a share answers as before and its ref opens it", JSON.stringify(await share(ann, kept)) === JSON.stringify(before) && await opens(ben, digest, before.ref));
  const sweeper = await dial((await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_SWEEPER_CREDS_KIND)))!), data = await dial((await store.get(daemonEndpointKey(space, ARTIFACTS_ENDPOINT, ARTIFACT_DATA_CREDS_KIND)))!);
  const loneBytes = randomBytes(700), lone = await put(ann, loneBytes), hit = op(lone, ben), over = await share(ann, hit);
  const keyOf = (ref: string, d: string) => `=to.${ref}.${d.slice(7)}`;
  const row = (await scanKvEntries(shares, "=to.*.*")).entries.find((e) => e.key === keyOf(over.ref, lone))!;
  await shares.put(keyOf("ab".repeat(16), lone), row.value);
  const copied = await refusal(fetchArtifact(ben.ep, lone, { ref: "ab".repeat(16) }));
  await shares.put(row.key, row.value);
  const loneAlone = await alone(ben, lone);
  cell("a share's row copied under another ref, or written again in its place, is no share to the digest alone either", loneAlone === CLOSED_ALONE, loneAlone);
  const replaced = await refusal(fetchArtifact(ben.ep, lone, { ref: over.ref })), retried = await refusal(share(ann, hit)), notHeld = await refusal(share(eve, hit));
  cell("a share's row copied under another ref, or written again in its place, opens nothing, and its ref is refused to a caller that holds the file; another caller is told what it always is",
    notHeld === notHolder.free &&
    copied === closed("fetch-begin") && replaced === closed("fetch-begin") && retried === "failed-precondition not-executed share: what is stored under that ref cannot be read; use a new ref" && await opens(ben, lone, (await share(ann, op(lone, ben))).ref), { copied, replaced, retried });

  // ---- the lifecycles at its two ends ----
  const oldAnn = ann, oldBen = ben;
  ann = await replace(oldAnn);
  const afterSharer = { reads: await opens(ben, digest, before.ref), successorReads: await refusal(fetchArtifact(ann.ep, digest, { ref: before.ref })), successorEnds: await refusal(unshareArtifact(ann.ep, { digest, ref: before.ref })) };
  const standsAlone = await alone(ben, digest);
  ben = await replace(oldBen);
  const successors = [await alone(ann, digest), await alone(ben, digest)];
  cell("the digest alone opens the file after the sharer is gone, and opens nothing for a new start of either agent", standsAlone === "ok" && successors.every((r) => r === CLOSED_ALONE), { standsAlone, successors });
  const afterReader = { successorReads: await refusal(fetchArtifact(ben.ep, digest, { ref: before.ref })), successorEnds: await refusal(unshareArtifact(ben.ep, { digest, ref: before.ref })), old: await refusal(fetchArtifact(oldBen.ep, digest, { ref: before.ref })) };
  cell("a share outlives the lifecycle that made it, and a new start of either agent can neither open nor end it",
    afterSharer.reads && afterSharer.successorReads === closed("fetch-begin") && afterSharer.successorEnds === closed("unshare") && afterReader.successorReads === closed("fetch-begin") && afterReader.successorEnds === closed("unshare") && afterReader.old.startsWith("permission-denied"), { afterSharer, afterReader });

  // ---- the stores, opened here as the daemon has them ----
  const direct = kind === "a direct store";
  const sweepKv = await servedIndex(sweeper, space, store, direct ? referenceConfigId(settings) : JETSTREAM_ARTIFACT_STORE);
  let objects: ArtifactStoreSpace, directPass: SweepDeps["direct"];
  if (direct) {
    const index = new DirectIndex(await servedIndex(data, space, store, referenceConfigId(settings)));
    const o = new DirectObjects(referenceDirectStore.open(space, { material: snapshotMaterialReader(await readDirectMaterialSnapshot(store, space, referenceDirectStore)) }), referenceDirectStore);
    await o.prove();
    o.bindIndex(index);
    objects = o;
    directPass = (now, locks, over) => directSweep({ objects: o, index, kv: sweepKv, charges: new DirectCharges(), locks, fence: () => {}, now, log: () => {}, over });
  } else objects = new ArtifactObjects(data, space, sweeper);
  const unconfirmed: string[] = [], events: string[] = [], unread: string[] = [];
  // Whether a lifecycle was retired, read as the daemon reads it, unless a cell lets the read fail.
  let answers = true;
  const holderOver = transferOver({ lifecycleRetired: (p, uid) => answers ? aclRetired(acls, p, uid) : Promise.reject(new Error("no answer")) }, (line) => unread.push(line));
  const sweep = (offset: number, locks: Pick<DigestLocks, "run" | "ifFree"> = new DigestLocks(), hold?: (point: string, digest: string) => Promise<void>) => sweepOnce({ ...(hold ? { hold } : {}), over: holderOver, space, objects, kv: sweepKv, locks: locks as DigestLocks, fence: () => {}, emit: (e) => { events.push(JSON.stringify(e)); if (e.event === UNCONFIRMED_COMMIT_EVENT) unconfirmed.push(e.digest); }, now: () => Date.now() + offset, ...(directPass ? { direct: directPass } : {}) });

  // ---- the handlers, held inside the digest's lock ----
  const dataKv = await servedIndex(data, space, store, direct ? referenceConfigId(settings) : JETSTREAM_ARTIFACT_STORE), index = new ArtifactIndex(dataKv);
  const at: Partial<Record<string, () => Promise<void>>> = {};
  let running: string | undefined = ben.who.lifecycleUid, chat: ChatEntryForConfirm | undefined, ahead = 0;
  const reached = async (point: string) => { const run = at[point]; delete at[point]; await run?.(); };
  const deps: VerbDeps = {
    space, stores: () => ({ index, objects }), scan: () => sweepKv.attach, locks: new DigestLocks(),
    fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }), mayReadChannel: async () => {}, readChatEntry: async () => chat,
    liveLifecycle: async () => { await reached("recipient-read"); return running; }, now: () => Date.now() + ahead,
    hold: reached,
  };
  const verbs = new ArtifactVerbs(deps);
  const scope = { generation: 0, fence: { check: () => {} } } as unknown as ServeScope;
  const as = (a: Agent) => ({ owner: a.who.owner, actor: a.who.actor, uid: a.who.lifecycleUid });
  const ctx = (a: Agent, args: object) => ({ identity: {}, subject: { caller: as(a) }, request: { args }, replyFits: () => true }) as unknown as EpServeContext;
  {
    const file = await put(ann, randomBytes(46)), { ref } = await share(ann, op(file, ben));
    const reply: { prepare?: Parameters<NonNullable<EpServeContext["beforeReply"]>>[0] } = {};
    const read: EpServeContext = { ...ctx(ben, { digest: file, ref }), beforeReply: check => { reply.prepare = check; } };
    const checked = new ArtifactVerbs({ ...deps, readWork: new ReadRulesWork() });
    await verbs.fetchBegin(scope)(read);
    const absent = reply.prepare === undefined;
    const data = await checked.fetchBegin(scope)(read);
    const release = reply.prepare;
    const before = release === undefined ? "missing check" : await refusal(release().then(guard => guard()));
    await unshareArtifact(ann.ep, { digest: file, ref });
    const after = release === undefined ? "missing check" : await refusal(release());
    cell("a native fetch with read rules rechecks the share at reply time", absent && data.size === 46 && before === "ok" && after === closed("fetch-begin"), { absent, before, after });
  }
  {
    const free = () => {}, second = await put(ann, randomBytes(46));
    // What a request says once it has written: the possession that goes while the share is made, and another daemon's
    // share, for another recipient, that lands first.
    const { attachIfAbsent } = index, third = await put(ann, randomBytes(48));
    const during2 = async (o: ArtifactsShareInput, meanwhile: (row: AttachmentRow) => Promise<unknown>, after: boolean) => {
      index.attachIfAbsent = async (place, d, row, guard) => {
        index.attachIfAbsent = attachIfAbsent;
        if (!after) await meanwhile(row);
        const made = await index.attachIfAbsent(place, d, row, guard);
        if (after) await meanwhile(row);
        return made;
      };
      let answer: ArtifactsShareOutput | undefined;
      const said = await refusal(verbs.share(scope)(ctx(ann, o)).then((a) => { answer = a as ArtifactsShareOutput; }));
      return { said, answer, row: await index.readShare(sharePlace(o.ref), o.digest) };
    };
    const beaten = op(third, ben), taken = await during2(beaten, (row) => attachIfAbsent.call(index, sharePlace(beaten.ref), third, { ...row, share: { ...row.share!, to: as(eve) } }, free), false);
    const lost = op(third, ben), gone = await during2(lost, () => sweepKv.possess.delete(principalDigestKey(third, as(ann)), { guard: free }), true);
    cell("a share that finds another one before it writes anything says that nothing ran; one that is refused after it wrote says unknown, and leaves no row",
      taken.said.startsWith("conflict not-executed") && taken.row !== undefined && gone.said === "permission-denied unknown share: not authorized for that file" && gone.row === undefined, { taken, gone });

    // The same share, made by another daemon first and with an earlier end.
    const twice = await put(ann, randomBytes(51)), same = op(twice, ben), earlier = await during2(same, (row) => attachIfAbsent.call(index, sharePlace(same.ref), twice, { ...row, expiresAt: row.expiresAt - HOUR }, free), false);
    cell("when another daemon made the same share first, its share is the answer",
      earlier.said === "ok" && typeof earlier.row === "object" && earlier.answer?.expiresAt === earlier.row.expiresAt, earlier);
    // Taken back after another daemon has ended it: what that daemon wrote stays, so the ref is not free again.
    const fourth = await put(ann, randomBytes(49)), theirs = op(fourth, ben);
    const endedThere = await during2(theirs, async () => { await unshareArtifact(ben.ep, { digest: fourth, ref: theirs.ref }); await sweepKv.possess.delete(principalDigestKey(fourth, as(ann)), { guard: free }); }, true);
    cell("a share that another daemon ended while it was being taken back stays ended",
      endedThere.said === "permission-denied unknown share: not authorized for that file" && typeof endedThere.row === "object" && endedThere.row.state === "expired", endedThere);
    // The kept object is another one than the share was made for.
    const fifth = await put(ann, randomBytes(50)), was = op(fifth, ben), madeOnce = await refusal(verbs.share(scope)(ctx(ann, was))), at5 = attachmentKey(sharePlace(was.ref), fifth);
    await sweepKv.attach.put(at5, { ...(await sweepKv.attach.one(at5))!.json<AttachmentRow>(), objectEpoch: "another-object" }, { guard: free });
    const forAnother = await refusal(verbs.share(scope)(ctx(ann, was)));
    cell("a share that was made for another stored object than the one kept now does not answer for this one",
      madeOnce === "ok" && forAnother === "failed-precondition not-executed share: the share under that ref has ended; use a new ref", { madeOnce, forAnother });

    /** Give a file while the requests named here fail without reaching the daemon: as an answer, or thrown by the call itself. */
    const giveWhile = async (fails: Record<number, () => { reply: unknown }>, who = ann, bytes: Uint8Array | ArtifactSource = randomBytes(47)) => {
      let calls = 0;
      const caller = { space, invokeService: (async (...request: Parameters<typeof who.ep.invokeService>) => {
        const fail = fails[++calls];
        return fail ? fail() : who.ep.invokeService(...request);
      }) as unknown as typeof who.ep.invokeService };
      return refusal(giveArtifact(caller, bytes, { name: "given.bin", mediaType: "application/octet-stream" }, op(second, ben).to));
    };
    const refused = () => ({ reply: { ok: false, error: { code: "permission-denied", message: "refused here", outcome: "not-executed" } } });
    const first = await giveWhile({ 1: refused }), then = await giveWhile({ 2: refused });
    cell("a file that is given says not-executed only when the first request was refused; refused later in the upload, what was done is open",
      first === "permission-denied not-executed refused here" && then === "permission-denied unknown refused here", { first, then });
    const thrown = (outcome: "not-executed" | "unknown") => () => { throw new EpEnvelopeError("permission-denied", "stopped here", undefined, outcome); };
    const older = () => { throw new EpEnvelopeError("bad-request", "accept is not declared", [{ kind: EP_UNDECLARED_ARG, property: "accept" }], "not-executed"); };
    const atOnce = await giveWhile({ 1: thrown("not-executed") }), later = await giveWhile({ 2: thrown("not-executed") }),
      retried = await giveWhile({ 1: older, 2: thrown("not-executed") }), afterRetry = await giveWhile({ 1: older, 3: thrown("not-executed") }), open = await giveWhile({ 1: thrown("unknown") });
    // A direct store refuses the retry itself: that client could not upload to it, and nothing was staged.
    const refusedRetry = "failed-precondition not-executed put-begin: this space's store needs a client that uploads directly; nothing was staged";
    cell("and the same when the call itself fails before it sends anything: at once, after a request that ran, on the retry for an older daemon, and after that retry; one that may have run stays unknown",
      atOnce === "permission-denied not-executed stopped here" && later === "permission-denied unknown stopped here" && retried === atOnce && afterRetry === (direct ? refusedRetry : later) && open === "permission-denied unknown stopped here", { atOnce, later, retried, afterRetry, open });
    // A caller can pass the silence of the daemon on as the lookup of its commands throws it, without an outcome.
    const silence = () => { throw new EpEnvelopeError("deadline-exceeded", "no describe reply", [{ kind: EP_UNANSWERED, endpoint: ARTIFACTS_ENDPOINT, command: "describe" }]); };
    const silentAtOnce = await giveWhile({ 1: silence }), silentLater = await giveWhile({ 2: silence }, eve);
    cell("when no file service answers the lookup of its commands, a file that is given says not-executed at once, and unknown after a request that ran; a direct store's commit is asked for again",
      silentAtOnce.startsWith("deadline-exceeded not-executed no file service answered") && (direct ? silentLater === "ok" : silentLater.startsWith("deadline-exceeded unknown no file service answered")), { silentAtOnce, silentLater });
    /** A file that cannot be read any more once it was read `times` times. */
    const broken = (times: number, why: unknown = new Error("the disk failed")): ArtifactSource => { let reads = 0; return { size: 60, read: async () => { if (reads++ >= times) throw why; return Buffer.alloc(60, 7); } }; };
    const unreadAtFirst = await giveWhile({}, eve, broken(0)), noError = await giveWhile({}, eve, broken(0, null)), unreadLater = await giveWhile({}, eve, broken(1));
    cell("a file that cannot be read says not-executed before the first request, also when what it throws is no error, and unknown after one that ran",
      unreadAtFirst === "unavailable not-executed the disk failed" && noError === "unavailable not-executed null" && unreadLater === "unavailable unknown the disk failed", { unreadAtFirst, noError, unreadLater });
    // What the endpoint itself refuses before it sends anything: no connection, and a daemon that does not serve `share`.
    const give = (caller: ArtifactsCaller) => refusal(giveArtifact(caller, randomBytes(47), { name: "given.bin", mediaType: "application/octet-stream" }, op(second, ben).to));
    const idle = await give(new CotalEndpoint({ space, servers, channels: [], consume: false, registerPresence: false, watchPresence: false, card: { id: newIdentity().id, name: "idle", kind: "agent" } }));
    const unserved = await give({ space, invokeService: ((endpoint, command, ...rest) => ann.ep.invokeService(endpoint, command === ARTIFACTS_SHARE_COMMAND ? "not-served" : command, ...rest)) as typeof ann.ep.invokeService });
    cell("a file that is given over a connection that never started says not-executed, and to a daemon without `share` that it was uploaded and not shared",
      idle === "unavailable not-executed endpoint not started" && unserved.startsWith(`not-found executed the file was uploaded and not shared: command "not-served" is not in `), { idle, unserved });
    // A connection that has not found the daemon's commands yet, with no time to read them: before the upload, and
    // for `share` after it.
    const cold = async (command?: string) => {
      const { ep } = await agentOf(ANN, command === undefined ? "three" : "four");
      return give({ space, invokeService: ((endpoint, name, args, opts) => ep.invokeService(endpoint, name, args, command === undefined || name === command ? { ...opts, deadlineMs: 1 } : opts)) as typeof ep.invokeService });
    };
    const unresolved = await cold(), unresolvedShare = await cold(ARTIFACTS_SHARE_COMMAND);
    cell("a file that is given says not-executed when there was no time to look up the daemon's commands, and that it was uploaded and not shared when there was none for `share`",
      /^\S+ not-executed /.test(unresolved) && /^\S+ executed the file was uploaded and not shared: /.test(unresolvedShare), { unresolved, unresolvedShare });
    // A recipient that is none, once the file is uploaded; and a source whose own error is about a share of another file.
    const meta = { name: "given.bin", mediaType: "application/octet-stream" };
    const noRecipient = await refusal(giveArtifact(ann.ep, randomBytes(47), meta, undefined as never));
    const foreign = await giveArtifact(ann.ep, broken(0, new ShareUnconfirmed(op(second, ben), new Error("of another file"))), meta, op(second, ben).to).then(() => undefined, (e: EpEnvelopeError) => ({ outcome: e.outcome, details: e.details, share: e instanceof ShareUnconfirmed }));
    cell("a file that is given says executed when what fails after the upload never asked for the share; what the file's source says of another share is not passed on as this one's",
      noRecipient.startsWith("unavailable executed the file was uploaded and not shared: ") && foreign?.outcome === "not-executed" && foreign.details === undefined && !foreign.share, { noRecipient, foreign });
  }
  {
    const waited = await put(ann, randomBytes(40)), moved = op(waited, ben), unnamed = { ...op(waited, ben), to: { owner: ben.who.owner, actor: ben.who.actor } };
    at["confirm-locked"] = async () => { running = "another-lifecycle"; };
    const replacedMeanwhile = await refusal(verbs.share(scope)(ctx(ann, moved))), nothing = await index.readShare(sharePlace(moved.ref), waited);
    await verbs.share(scope)(ctx(ann, unnamed));
    const its = await refusal(verbs.fetchBegin(scope)(ctx({ ep: ben.ep, who: { ...ben.who, lifecycleUid: running! } }, { digest: waited, ref: unnamed.ref })));
    running = ben.who.lifecycleUid;
    const forTheNewOne = await refusal(fetchArtifact(ben.ep, waited, { ref: unnamed.ref })), again = await refusal(verbs.share(scope)(ctx(ann, unnamed)));
    cell("a share that waited for its file is judged when its turn comes: for a recipient that was replaced nothing is shared, and without a lifecycle named it is for the one that runs then; asked for again once another one runs, the ref is refused",
      replacedMeanwhile.startsWith("failed-precondition not-executed") && nothing === undefined && its === "ok" && forTheNewOne === closed("fetch-begin") && again.startsWith("conflict not-executed"), { replacedMeanwhile, nothing, its, forTheNewOne, again });
  }
  {
    const LIMIT = 300, late = async () => { await wait(2 * LIMIT); };
    const file = await put(ann, randomBytes(45)), o = op(file, ben);
    const inTime = (request = o) => refusal(verbs.share(scope)({ ...ctx(ann, request), receivedAtMonotonicMs: performance.now(), request: { args: request, deadlineMs: LIMIT } } as unknown as EpServeContext));
    const nothing = async () => await index.readShare(sharePlace(o.ref), file) === undefined;
    const TOO_LATE = "deadline-exceeded not-executed share: the request's time was up before the file could be shared; nothing was shared";
    at["confirm-locked"] = late;
    const waited = [await inTime(), await nothing()];
    at["recipient-read"] = late;
    const lookedUp = [await inTime(), await nothing()];
    cell("a share is not begun once its request's own limit has passed, neither when it waited for its file nor when the recipient took that long to read",
      [waited, lookedUp].every(([answer, none]) => answer === TOO_LATE && none === true), { waited, lookedUp });
    const { consumeReservation } = index;
    index.consumeReservation = async (...args) => { await late(); return consumeReservation.apply(index, args); };
    const begun = await inTime();
    index.consumeReservation = consumeReservation;
    cell("one that was begun in time is finished, also when that takes longer", begun === "ok" && !await nothing(), begun);
  }
  {
    const file = await put(ann, randomBytes(42)), o = op(file, ben), ask = () => refusal(verbs.share(scope)(ctx(ann, o))), first = await ask();
    running = undefined;
    const nobody = await ask();
    running = "another-lifecycle";
    const replaced = await ask();
    running = ben.who.lifecycleUid;
    at["recipient-read"] = async () => { ahead = ARTIFACT_ATTACHMENT_TTL_MS + HOUR; };
    const lapsed = await ask();
    at["recipient-read"] = () => Promise.reject(new EpEnvelopeError("unavailable", "the recipient cannot be read"));
    const over = await ask();
    delete at["recipient-read"];
    ahead = 0;
    const stands = await ask();
    at["recipient-read"] = async () => { await unshareArtifact(ben.ep, { digest: file, ref: o.ref }); };
    const endedMeanwhile = await ask();
    cell("asked for again with the lifecycle it names, a share is refused by name when that recipient was replaced, when none runs, and when the share lapsed, before or while the recipient was read",
      first === "ok" && replaced.startsWith("conflict not-executed") && nobody.startsWith("failed-precondition not-executed share: that agent does not run") && lapsed === "failed-precondition not-executed share: the share under that ref has ended; use a new ref" && over === lapsed && stands === "ok", { first, replaced, nobody, lapsed, over, stands });
    cell("asked for again while another daemon ends the share, it is refused as ended", endedMeanwhile === lapsed, endedMeanwhile);
    const later = op(file, ben), again = () => refusal(verbs.share(scope)(ctx(ann, later))), madeIt = await again();
    at["recipient-read"] = async () => { await sweepKv.possess.delete(principalDigestKey(file, as(ann)), { guard: () => {} }); };
    const goneMeanwhile = await again();
    cell("asked for again while the file stops being the caller's, a share that stands is no answer", madeIt === "ok" && goneMeanwhile === "permission-denied not-executed share: not authorized for that file", { madeIt, goneMeanwhile });
  }
  {
    const ended = { generation: 0, fence: { check: (_generation: number, what: string, outcome?: "not-executed" | "unknown") => { throw new EpEnvelopeError("unavailable", `the serving generation moved before ${what}`, undefined, outcome); } } } as unknown as ServeScope;
    const refusals = { share: await refusal(verbs.share(ended)(ctx(ann, op(sha(randomBytes(9)), ben)))), unshare: await refusal(verbs.unshare(ended)(ctx(ann, { digest, ref: "0".repeat(32) }))) };
    cell("a refusal that was worked out while the daemon stopped serving is not given: the answer is to ask again", Object.values(refusals).every((r) => r === "unavailable not-executed the serving generation moved before the refusal reply"), refusals);
  }
  /** Share a new file, or attach it in the channel, through a daemon that stops once the row is written. */
  const stopped = async (where: "share" | "channel" = "share") => {
    const file = randomBytes(41), d = await put(ann, file), o = op(d, ben), { consumeReservation, deleteReservation } = index;
    index.consumeReservation = index.deleteReservation = () => Promise.reject(new Error("the daemon stopped"));
    chat = { subject: { sender: principalKey(ann.who.owner, ann.who.actor).key, rest: channel }, artifactDigests: [d] } as unknown as ChatEntryForConfirm;
    const cut = await refusal(where === "share" ? verbs.share(scope)(ctx(ann, o)) : verbs.confirmAttach(scope)(ctx(ann, { digest: d, channel, seq: 1 })));
    Object.assign(index, { consumeReservation, deleteReservation });
    return { file, d, o, left: cut.endsWith("the daemon stopped") && await index.readReservation(d, as(ann)) !== undefined };
  };
  const cutHere = async () => {
    const cuts = { alone: await stopped(), channel: await stopped("channel"), ended: await stopped(), putAgain: await stopped(), older: await stopped("channel") };
    // As a daemon wrote it before a row named its upload.
    const key = attachmentKey(channel, cuts.older.d), { reservationId: _upload, ...older } = (await sweepKv.attach.one(key))!.json<AttachmentRow>();
    await sweepKv.attach.put(key, older, { guard: () => {} });
    await unshareArtifact(ann.ep, { digest: cuts.ended.d, ref: cuts.ended.o.ref });
    await put(ann, cuts.putAgain.file);
    return { cuts, unused: await put(ann, randomBytes(44)) };
  };
  /** Whether the sweeps so far reported each of them. */
  const reported = ({ cuts, unused }: Awaited<ReturnType<typeof cutHere>>) =>
    JSON.stringify({ left: Object.values(cuts).every((c) => c.left), ...Object.fromEntries(Object.entries(cuts).map(([how, c]) => [how, unconfirmed.filter((d) => d === c.d).length])), unused: unconfirmed.filter((d) => d === unused).length });
  const ONLY_THE_UNUSED = JSON.stringify({ left: true, alone: 0, channel: 0, ended: 0, putAgain: 1, older: 1, unused: 1 });
  const soon = await cutHere();
  if (!direct) {
    const d = await put(ann, randomBytes(43)), { ref } = await share(ann, op(d, ben));
    at["fetch-read"] = async () => { await objects.removeRecord(d, () => {}); await objects.removeBytes(d, () => {}); };
    const gone = await refusal(verbs.fetchChunk(scope)(ctx(ben, { digest: d, ref, offset: 0 })));
    const file = randomBytes(43), again = await put(ann, file), second = await share(ann, op(again, ben));
    at["fetch-read"] = async () => { await objects.removeRecord(again, () => {}); await objects.removeBytes(again, () => {}); await put(ann, file); };
    const anew = await refusal(verbs.fetchChunk(scope)(ctx(ben, { digest: again, ref: second.ref, offset: 0 })));
    cell("when the bytes go while a chunk is read, a share gives its one refusal, also when the same file is stored again by then", gone === closed("fetch-chunk") && anew === gone, { gone, anew });
  }

  // ---- which share a digest alone opens ----
  {
    const finds = (who: Agent, d: string, by = verbs) => by.fetchBegin(scope)(ctx(who, { digest: d })).then((r) => r.ref, (e: EpEnvelopeError) => `${e.code} ${e.outcome} ${e.message}`);
    const gives = async (d: string, ref = randomBytes(16).toString("hex"), by = verbs) => { await by.share(scope)(ctx(ann, { ...op(d, ben), ref })); return ref; };
    /** The rows as the daemon scans them, with something else done around the scan. */
    const scanned = (around: (rows: () => ReturnType<IndexRows["live"]>) => ReturnType<IndexRows["live"]>) =>
      new ArtifactVerbs({ ...deps, scan: () => ({ live: (...a: Parameters<IndexRows["live"]>) => around(() => sweepKv.attach.live(...a)) }) as unknown as IndexRows });
    const d = await put(ann, randomBytes(60)), sooner = await gives(d);
    ahead = HOUR;
    const later = await gives(d);
    ahead = 0;
    const both = await finds(ben, d), at = attachmentKey(sharePlace(later), d), row = (await sweepKv.attach.one(at))!.json<AttachmentRow>();
    await sweepKv.attach.put(at, { ...row, ...(direct ? { objectEpoch: "another-object" } : { commitId: "another-object" }) }, { guard: () => {} });
    const fits = await finds(ben, d);
    await unshareArtifact(ann.ep, { digest: d, ref: sooner });
    const neither = await finds(ben, d);
    cell("of two shares the digest alone opens the one that lapses last; when that one was made for another stored object it opens the other, and without the other none",
      both === later && fits === sooner && neither === CLOSED_ALONE, { sooner, later, both, fits, neither });

    const old = await put(ann, randomBytes(62)), its = await gives(old), stands = await finds(ben, old);
    ahead = ARTIFACT_ATTACHMENT_TTL_MS + HOUR;
    const lapsed = await finds(ben, old);
    ahead = 0;
    cell("a share that lapsed opens nothing by the digest while its record still stands", stands === its && lapsed === CLOSED_ALONE, { its, stands, lapsed });

    const moment = Date.now(), still = new ArtifactVerbs({ ...deps, now: () => moment }), equal = await put(ann, randomBytes(63));
    for (const c of ["c", "a", "b"]) await gives(equal, c.repeat(32), still);
    const lowest = [await finds(ben, equal, still), await finds(ben, equal, still)];
    cell("of shares that lapse at the same time it is the one with the lowest ref, each time", lowest.every((r) => r === "a".repeat(32)), lowest);

    const moving = await put(ann, randomBytes(64)), next = await gives(moving);
    ahead = HOUR;
    const last = await gives(moving);
    ahead = 0;
    const passed = await finds(ben, moving, scanned(async (rows) => { const all = await rows(); await unshareArtifact(ann.ep, { digest: moving, ref: last }); return all; }));
    cell("a share that ends while the server looks is passed over for the next one", passed === next, { next, last, passed });

    let now = 0, most = 0;
    const counted = scanned(async (rows) => { most = Math.max(most, ++now); await wait(40); try { return await rows(); } finally { now--; } });
    const four = await Promise.all([1, 2, 3, 4].map(() => finds(ben, moving, counted))), forOne = most;
    most = 0;
    await Promise.all([finds(ben, moving, counted), finds(ann, moving, counted)]);
    cell("the server looks for one caller once at a time, and for two callers at once", four.every((r) => r === next) && forOne === 1 && most === 2, { four, forOne, forTwo: most });
  }

  // ---- what keeps the bytes ----
  const held = await put(ann, randomBytes(900)), dropped = await put(ann, randomBytes(901));
  const holds = await share(ann, op(held, ben)), drops = await share(ann, op(dropped, ben));
  await unshareArtifact(ben.ep, { digest: dropped, ref: drops.ref });
  // A value that the daemon did not write: in the place of a share, beside a share that can be read, in the place
  // of a possession, and there beside a share that can be read.
  const noShare = await stopped(), oneOfTwo = await stopped(), noPossession = await put(ann, randomBytes(45)), shareOnly = await stopped();
  for (const [ref, d] of [[noShare.o.ref, noShare.d], ["cd".repeat(16), oneOfTwo.d]] as const) await shares.put(attachmentKey(sharePlace(ref), d), "not a row");
  const possessions = await new Kvm(sweeper).open(artifactPossessBucket(space));
  for (const d of [noPossession, shareOnly.d]) await possessions.put(principalDigestKey(d, as(ann)), "not a row");
  // Attachments whose index row is gone: one that can be read, one beside a possession that cannot, and one that cannot.
  const lone1 = await stopped("channel"), lone2 = await stopped("channel"), loneBad = await stopped("channel");
  for (const { d } of [lone1, lone2, loneBad]) await sweepKv.attach.delete(attachmentIndexKey(d, channel), { guard: () => {} });
  await possessions.put(principalDigestKey(lone2.d, as(ann)), "not a row");
  await shares.put(attachmentKey(channel, loneBad.d), "not a row");
  // An upload that nothing used, and a value in a channel that Ben's own attachment of the file replaces once the
  // sweep has scanned the attachments.
  const file = randomBytes(47), overwritten = await put(ann, file), scanAll = sweepKv.attach.scan.bind(sweepKv.attach);
  await put(ben, file);
  await shares.put(attachmentKey(channel, overwritten), "not a row");
  sweepKv.attach.scan = async (filter, opts) => {
    const entries = await scanAll(filter, opts);
    if (filter === undefined) {
      sweepKv.attach.scan = scanAll;
      chat = { subject: { sender: principalKey(ben.who.owner, ben.who.actor).key, rest: channel }, artifactDigests: [overwritten] } as unknown as ChatEntryForConfirm;
      await verbs.confirmAttach(scope)(ctx(ben, { digest: overwritten, channel, seq: 1 }));
    }
    return entries;
  };
  // Rows that the daemon wrote for another store: a share, and the possession of an upload that nothing used.
  const otherShare = await stopped(), otherPossession = await put(ann, randomBytes(46)), elsewhere = await servedIndex(sweeper, space, store, "another-store");
  for (const [bucket, key] of [["attach", attachmentKey(sharePlace(otherShare.o.ref), otherShare.d)], ["possess", principalDigestKey(otherPossession, as(ann))]] as const)
    await elsewhere[bucket].put(key, (await sweepKv[bucket].one(key))!.json<object>(), { guard: () => {} });
  const judged = { noShare: noShare.d, oneOfTwo: oneOfTwo.d, noPossession, shareOnly: shareOnly.d, lone1: lone1.d, lone2: lone2.d, loneBad: loneBad.d, overwritten, otherShare: otherShare.d, otherPossession };
  for (let i = 0; i < 2; i++) await sweep(ARTIFACT_RESERVATION_TTL_MS + HOUR);
  const told = Object.fromEntries(await Promise.all(Object.entries(judged).map(async ([how, d]) => [how, [...events.filter((e) => e.includes(d)), ...(await index.readReservation(d, as(ann)) === undefined ? [] : ["its reservation is still there"])]])));
  const event = (name: string, d: string) => [JSON.stringify({ event: name, digest: d, principal: principalKey(ann.who.owner, ann.who.actor).key, lifecycleUid: ann.who.lifecycleUid })];
  cell("where no record names the upload and a value the daemon did not write is in the place of one that may, the sweep says once that it is not known; one record that names it is enough, also one that lost its index row; a value that a record replaced meanwhile does not count, and a record written for another store says what it says",
    [noShare, oneOfTwo, shareOnly, lone1, lone2, loneBad, otherShare].every((s) => s.left) && JSON.stringify(told) === JSON.stringify({ noShare: event(UNDECIDED_COMMIT_EVENT, noShare.d), oneOfTwo: [], noPossession: event(UNDECIDED_COMMIT_EVENT, noPossession), shareOnly: [], lone1: [], lone2: [], loneBad: event(UNDECIDED_COMMIT_EVENT, loneBad.d), overwritten: event(UNCONFIRMED_COMMIT_EVENT, overwritten), otherShare: [], otherPossession: event(UNCONFIRMED_COMMIT_EVENT, otherPossession) }), told);
  cell("an attachment or a share whose daemon stopped before its last step is one like any other: a day later the sweep reports no unconfirmed upload for it, ended or not, and reports a later upload of the file, any other that nothing used, and one whose attachment does not name its upload",
    reported(soon) === ONLY_THE_UNUSED && await opens(ben, soon.cuts.alone.d, soon.cuts.alone.o.ref), reported(soon));
  const day = { held: await opens(ben, held, holds.ref), dropped: await objects.stat(dropped), lone: await objects.stat(lone) };
  await sweep(ARTIFACT_ATTACHMENT_TTL_MS + HOUR);
  const later = { held: await objects.stat(held), ref: await refusal(fetchArtifact(ben.ep, held, { ref: holds.ref })), lone: await objects.stat(lone) };
  cell("a share keeps the bytes past the upload's own day and until it lapses, one that was ended does not, and a value the daemon did not write in a share's place keeps them",
    day.held && day.dropped === undefined && day.lone !== undefined && later.held === undefined && later.ref === closed("fetch-begin") && later.lone !== undefined, { day, later });

  // ---- the hold that keeps a shared file from an earlier release, which knows no shares ----
  const holdsOf = async (d: string) => (await sweepKv.reserve.scan(digestPrincipalFilter(d))).filter((e) => e.operation === "PUT" && isShareHold(e.key)).map((e) => e.json<{ deadline: number; pointerEpoch?: string }>());
  const back = await put(ann, randomBytes(52)), backOp = op(back, ben), backMade = await share(ann, backOp);
  await share(ann, backOp);
  const backHolds = await holdsOf(back);
  cell("a share leaves one reservation with time left until it lapses, at the kept object's epoch where the store has one, and asked for again it leaves no second",
    JSON.stringify(backHolds.map((h) => [h.deadline, h.pointerEpoch])) === JSON.stringify([[backMade.expiresAt, (await objects.stat(back))?.epoch]]), backHolds);
  const bare = op(await put(ann, randomBytes(53)), ben), create = dataKv.reserve.create.bind(dataKv.reserve);
  dataKv.reserve.create = () => Promise.reject(new Error("the hold broke off"));
  const unheld = await refusal(verbs.share(scope)(ctx(ann, bare)));
  dataKv.reserve.create = create;
  cell("where that cannot be written, nothing is shared", unheld !== "ok" && await index.readAttachment(sharePlace(bare.ref), bare.digest) === undefined && await refusal(verbs.share(scope)(ctx(ann, bare))) === "ok", unheld);

  // A value that the daemon did not write, where the possession of an upload with the hold's name would be.
  const odd = await put(ann, randomBytes(54)); await share(ann, op(odd, ben));
  const oddHold = (await sweepKv.reserve.scan(digestPrincipalFilter(odd))).find((e) => isShareHold(e.key))!.key;
  await possessions.put(oddHold, "not a row");

  // ---- a first sweep that comes late, and one that cannot read ----
  const late = await cutHere(), scan = sweepKv.attach.scan.bind(sweepKv.attach);
  sweepKv.attach.scan = (filter, opts) => filter === digestSharesFilter(late.unused) ? Promise.reject(new Error("the scan broke off")) : scan(filter, opts);
  const broke = await refusal(sweep(2 * ARTIFACT_ATTACHMENT_TTL_MS + HOUR));
  sweepKv.attach.scan = scan;
  await sweep(2 * ARTIFACT_ATTACHMENT_TTL_MS + HOUR);
  cell("the hold goes with the sweep once the share has lapsed (control: it was there)", backHolds.length === 1 && (await holdsOf(back)).length === 0, await holdsOf(back));
  cell("and is never judged as an upload, also when a value the daemon did not write has its name",
    (await holdsOf(odd)).length === 0 && !events.some((e) => e.includes(oddHold.slice(oddHold.lastIndexOf(".") + 1))), events.filter((e) => e.includes(odd)));
  cell("a first sweep four weeks late, which also removes what the attachments and shares left, reports the same; one that cannot read them reports nothing and leaves it to the next",
    broke.endsWith("the scan broke off") && reported(late) === ONLY_THE_UNUSED, { broke, reported: reported(late) });

  // ---- a file whose upload the sweep could not judge, because a request held it at that moment ----
  {
    const kept = await stopped(), free = new DigestLocks(), keptPlace = sharePlace(kept.o.ref);
    await unshareArtifact(ann.ep, { digest: kept.d, ref: kept.o.ref });
    let busy = true;
    await sweep(ARTIFACT_ATTACHMENT_TTL_MS + HOUR, { run: free.run.bind(free), ifFree: async (d, work) => { if (d === kept.d && busy) { busy = false; return undefined; } return free.ifFree(d, work); } });
    const left = [await index.readReservation(kept.d, as(ann)) !== undefined, await index.readShare(keptPlace, kept.d) !== undefined];
    await sweep(ARTIFACT_ATTACHMENT_TTL_MS + HOUR);
    const judgedLater = [await index.readReservation(kept.d, as(ann)) !== undefined, await index.readShare(keptPlace, kept.d) !== undefined];
    cell("while a request holds a file whose upload lapsed, the sweep keeps the old record of its share, and the next one that can judge the upload finds that it was shared",
      kept.left && !busy && JSON.stringify([left, judgedLater]) === "[[true,true],[false,false]]" && !events.some((e) => e.includes(kept.d)), { left, judgedLater, told: events.filter((e) => e.includes(kept.d)) });
  }

  // ---- a store that names its stored objects by neither an epoch nor a commit id ----
  if (!direct) {
    const nameless = new ArtifactVerbs({
      space, stores: () => ({ index, objects: Object.assign(Object.create(objects) as ArtifactStoreSpace, { stat: async (d: string) => { const { commitId: _id, ...record } = (await objects.stat(d))!; return record; } }) }),
      locks: new DigestLocks(), fenceCaller: async (c) => ({ owner: c.owner, actor: c.actor, uid: c.uid }), mayReadChannel: async () => {}, readChatEntry: async () => chat, liveLifecycle: async () => running,
    });
    const d = await put(ann, randomBytes(55)), here = op(d, ben), known = op(d, ben), knownMade = await refusal(verbs.share(scope)(ctx(ann, known)));
    const said = { share: await refusal(nameless.share(scope)(ctx(ann, here))), notHeld: await refusal(nameless.share(scope)(ctx(eve, here))), replay: await refusal(nameless.share(scope)(ctx(ann, known))), fetch: await refusal(nameless.fetchBegin(scope)(ctx(ben, { digest: d, ref: known.ref }))) };
    const rows = [await index.readShare(sharePlace(here.ref), d), (await sweepKv.attach.one(attachmentIndexKey(d, sharePlace(here.ref))))?.operation];
    chat = { subject: { sender: principalKey(ann.who.owner, ann.who.actor).key, rest: channel }, artifactDigests: [d] } as unknown as ChatEntryForConfirm;
    const posted = [await refusal(nameless.confirmAttach(scope)(ctx(ann, { digest: d, channel, seq: 1 }))), await refusal(nameless.fetchBegin(scope)(ctx(ben, { digest: d, channel })))];
    const cannot = "failed-precondition not-executed share: this space's store cannot tell a stored file from a later one with the same content, so files cannot be shared here; nothing was shared";
    cell("on a store that cannot name its stored objects nothing is shared and no share opens, and a file attached in a channel works as ever",
      knownMade === "ok" && said.share === cannot && said.replay === cannot && said.notHeld === "permission-denied not-executed share: not authorized for that file" && said.fetch === closed("fetch-begin") && rows.every((r) => r === undefined) && posted.join() === "ok,ok", { knownMade, said, rows, posted });
  }

  // ---- the stored object is removed and the same bytes are put again, as an earlier release's sweep and a new upload do.
  // On the direct store only the kept object's epoch is changed in its place. ----
  {
    const again = randomBytes(54), before2 = await put(ann, again), replacedShare = op(before2, ben);
    const made2 = await refusal(verbs.share(scope)(ctx(ann, replacedShare)));
    await put(ben, again);
    const same2 = [await refusal(verbs.share(scope)(ctx(ann, replacedShare))), await opens(ben, before2, replacedShare.ref)];
    if (direct) {
      const key = directPointerKey(before2), pointer = (await sweepKv.possess.one(key))!;
      await sweepKv.possess.put(key, { ...pointer.json<object>(), epoch: "a-later-object" }, { guard: () => {} });
    } else {
      await objects.removeRecord(before2, () => {});
      await objects.removeBytes(before2, () => {});
    }
    if (!direct) await put(ann, again);
    const other2 = [await refusal(verbs.fetchBegin(scope)(ctx(ben, { digest: before2, ref: replacedShare.ref }))), await refusal(verbs.share(scope)(ctx(ann, replacedShare)))];
    cell(`a share opens the stored object it was made for, also after the same bytes were put again; once ${direct ? "the kept object has another epoch" : "that object was removed and the same file is stored anew"}, it opens nothing and its ref answers no share`,
      made2 === "ok" && JSON.stringify(same2) === '["ok",true]' && other2[0] === closed("fetch-begin") && other2[1] === (direct ? "permission-denied not-executed share: not authorized for that file" : "failed-precondition not-executed share: the share under that ref has ended; use a new ref"), { made2, same2, other2 });
  }

  // ---- index rows that a stopped daemon left with nothing behind them ----
  // It stops between the index row and the row itself, for a share and in the channel. Then one whose row was deleted
  // and its index row not, a share that stands, and one with a value in its place that the daemon did not write.
  const stops = { generation: 0, fence: { check: (_generation: number, what: string) => { if (what === "the attachment") throw new Error("the daemon stopped"); } } } as unknown as ServeScope;
  const half = op(await put(ann, randomBytes(52)), ben), halfPosted = await put(ann, randomBytes(53)), rowGone = await stopped(), stands = await stopped(), unreadable = await stopped();
  chat = { subject: { sender: principalKey(ann.who.owner, ann.who.actor).key, rest: channel }, artifactDigests: [halfPosted] } as unknown as ChatEntryForConfirm;
  const cutShort = [await refusal(verbs.share(stops)(ctx(ann, half))), await refusal(verbs.confirmAttach(stops)(ctx(ann, { digest: halfPosted, channel, seq: 1 })))];
  await sweepKv.attach.delete(attachmentKey(sharePlace(rowGone.o.ref), rowGone.d), { guard: () => {} });
  await shares.put(attachmentKey(sharePlace(unreadable.o.ref), unreadable.d), "not a row");
  const places = { half: [half.digest, sharePlace(half.ref)], halfPosted: [halfPosted, channel], rowGone: [rowGone.d, sharePlace(rowGone.o.ref)], stands: [stands.d, sharePlace(stands.o.ref)], unreadable: [unreadable.d, sharePlace(unreadable.o.ref)] } as const;
  const indexed = async () => { const found: string[] = []; for (const [how, [d, place]] of Object.entries(places)) if ((await sweepKv.attach.one(attachmentIndexKey(d, place)))?.operation === "PUT") found.push(how); return found.join(" "); };
  await sweep(0);
  const unswept = await indexed();
  await sweep(2 * HOUR);
  const swept = await indexed(), askedAgain = await refusal(verbs.share(scope)(ctx(ann, half)));
  cell(`an index row that a stopped daemon left with no attachment behind it goes with a sweep an hour later and not before${direct ? ", except a channel's, by which that store finds what holds a file" : ""}; one whose attachment stands or cannot be read stays, and the share can be asked for again under its ref`,
    cutShort.every((c) => c.endsWith("the daemon stopped")) && unswept === "half halfPosted rowGone stands unreadable" && swept === (direct ? "halfPosted stands unreadable" : "stands unreadable") && askedAgain === "ok" && await opens(ben, half.digest, half.ref) && await opens(ben, stands.d, stands.o.ref),
    { cutShort, unswept, swept, askedAgain });

  // ---- an index row that belongs to another write ----
  {
    const free = () => {}, d = await put(ann, randomBytes(57)), place = sharePlace("ef".repeat(16)), rowOf = (where: string) => sweepKv.attach.one(attachmentIndexKey(d, where));
    const written = (await index.attachIfAbsent(place, d, { state: "attached", confirmerLifecycleUid: as(ann).uid, name: "a", mediaType: "x/y", size: 57, createdAt: Date.now(), expiresAt: Date.now() + HOUR, pinned: false, share: { from: as(ann), to: as(ben) } }, free))!;
    const theirs = await sweepKv.attach.put(attachmentIndexKey(d, place), {}, { guard: free });
    await index.rollbackAttach(place, d, written, free);
    const rolledBack = [await index.readShare(place, d) === undefined, (await rowOf(place))?.revision === theirs];
    // A daemon that may write no more once a share has ended, before its index row went.
    const halfEnded = { generation: 0, fence: { check: (_generation: number, what: string) => { if (what === "the ended share's index row") throw new Error("the daemon stopped"); } } } as unknown as ServeScope;
    const left = async () => { const o = op(d, ben); await share(ann, o); const cut = await refusal(verbs.unshare(halfEnded)(ctx(ann, { digest: d, ref: o.ref }))); return { o, left: cut === "ok" && (await rowOf(sharePlace(o.ref)))?.operation === "PUT" }; };
    const one = await left(), two = await left();
    await unshareArtifact(ben.ep, { digest: d, ref: one.o.ref });
    const endedAgain = (await rowOf(sharePlace(one.o.ref)))?.operation;
    await sweep(0);
    const after = [(await rowOf(sharePlace(two.o.ref)))?.operation, ((await index.readShare(sharePlace(two.o.ref), d)) as AttachmentRow).state];
    cell("taking a share back leaves an index row that another daemon wrote since, and an index row that stayed when its share was ended goes when the share is ended again or with the next sweep",
      rolledBack.every(Boolean) && one.left && two.left && endedAgain === "DEL" && after.join() === "DEL,expired", { rolledBack, one, two, endedAgain, after });
    const ending = await put(ann, randomBytes(69)), unread = op(ending, ben), indexKey = attachmentIndexKey(ending, sharePlace(unread.ref)), get = dataKv.attach.get.bind(dataKv.attach);
    await share(ann, unread);
    dataKv.attach.get = (key) => key === indexKey ? Promise.reject(new Error("the read broke off")) : get(key);
    const endedAnyway = await refusal(verbs.unshare(scope)(ctx(ben, { digest: ending, ref: unread.ref })));
    dataKv.attach.get = get;
    const closedNow = await refusal(fetchArtifact(ben.ep, ending, { ref: unread.ref })), rowLeft = (await sweepKv.attach.one(indexKey))?.operation;
    await sweep(0);
    cell("a share can be ended when its index row cannot be read, and the next sweep removes that row",
      endedAnyway === "ok" && closedNow === closed("fetch-begin") && rowLeft === "PUT" && (await sweepKv.attach.one(indexKey))?.operation === "DEL", { endedAnyway, closedNow, rowLeft });
  }

  // ---- another daemon, which does not share the sweep's locks, still answers ----
  {
    const d = await put(ann, randomBytes(56)), o = op(d, ben), rows = sweepKv.reserve, remove = rows.delete.bind(rows), { consumeReservation } = index;
    let cut: string | undefined;
    rows.delete = async (key, opts) => {
      if (key === principalDigestKey(d, as(ann)) && cut === undefined) {
        index.consumeReservation = () => Promise.reject(new Error("the daemon stopped"));
        cut = await refusal(verbs.share(scope)(ctx(ann, o)));
        index.consumeReservation = consumeReservation;
      }
      return remove(key, opts);
    };
    await sweep(ARTIFACT_RESERVATION_TTL_MS + HOUR);
    rows.delete = remove;
    const told = events.filter((e) => e.includes(d));
    cell("a file that another daemon shares while the sweep judges its upload is not reported as unconfirmed",
      cut?.endsWith("the daemon stopped") === true && told.length === 0 && await index.readReservation(d, as(ann)) === undefined && await opens(ben, d, o.ref), { cut, told });
    // The same, and the evidence cannot be read once the reservation is gone.
    const unread = await put(ann, randomBytes(62)), scanRows = sweepKv.attach.scan.bind(sweepKv.attach);
    rows.delete = async (key, opts) => {
      const marker = await remove(key, opts);
      if (key === principalDigestKey(unread, as(ann))) sweepKv.attach.scan = (filter, how) => {
        if (filter !== digestSharesFilter(unread)) return scanRows(filter, how);
        sweepKv.attach.scan = scanRows;
        return Promise.reject(new Error("the scan broke off"));
      };
      return marker;
    };
    await sweep(ARTIFACT_RESERVATION_TTL_MS + HOUR);
    Object.assign(sweepKv.attach, { scan: scanRows });
    rows.delete = remove;
    const toldUnread = events.filter((e) => e.includes(unread));
    cell("when the records cannot be read again after the reservation went, the sweep says that it is not known",
      JSON.stringify(toldUnread) === JSON.stringify(event(UNDECIDED_COMMIT_EVENT, unread)), toldUnread);
  }
  if (!direct) {
    // The share is made once the sweep has decided to remove the file, or the sweep runs once the share has read all it needs.
    const seen = await put(ann, randomBytes(58)), late = await put(ann, randomBytes(59)), inTime = op(seen, ben), tooLate = op(late, ben), lapsed = ARTIFACT_RESERVATION_TTL_MS + HOUR;
    let shared: string | undefined;
    const foreign = await put(ann, randomBytes(61));
    await shares.put(attachmentIndexKey(foreign, channel), "not a row");
    await sweep(lapsed, undefined, async (point, d) => { if (point === "reclaim-decided" && d === seen) shared = await refusal(verbs.share(scope)(ctx(ann, inTime))); });
    const kept = [await opens(ben, seen, inTime.ref), await refusal(share(ann, op(seen, ben)))];
    const lateStored = await put(ann, randomBytes(60)), after = op(lateStored, ben);
    at["recipient-read"] = async () => { await sweep(lapsed); };
    const refused = await refusal(verbs.share(scope)(ctx(ann, after)));
    const nothing = [await index.readShare(sharePlace(after.ref), lateStored), (await sweepKv.attach.one(attachmentIndexKey(lateStored, sharePlace(after.ref))))?.operation, await objects.stat(lateStored)];
    cell("a share that another daemon makes once the sweep has decided to remove the file keeps the file, and its sharer still holds it; one that writes after the file was removed is refused and leaves nothing; a value that the daemon did not write keeps no file in an index row's place",
      shared === "ok" && kept.join() === "true,ok" && refused === "permission-denied unknown share: not authorized for that file" && nothing[0] === undefined && nothing[1] === "DEL" && nothing[2] === undefined && await objects.stat(late) === undefined && await objects.stat(foreign) === undefined && (await refusal(share(ann, tooLate))).startsWith("permission-denied"), { shared, kept, refused, nothing });

    // The sweep has taken the possessions and then cannot read the rows. One file was shared just before.
    const heldFile = await put(ann, randomBytes(64)), unused = await put(ann, randomBytes(65)), byBoth = op(heldFile, ben), scanAll = sweepKv.attach.scan.bind(sweepKv.attach);
    let made: string | undefined, meanwhile: string | undefined;
    const failed = await refusal(sweep(lapsed, undefined, async (point, d) => {
      if (point === "reclaim-decided" && d === heldFile) made = await refusal(verbs.share(scope)(ctx(ann, byBoth)));
      if (point === "possessions-taken" && d === heldFile) meanwhile = await refusal(verbs.share(scope)(ctx(ann, op(heldFile, ben))));
      if (point === "possessions-taken") sweepKv.attach.scan = (filter, how) => filter === undefined ? Promise.reject(new Error("the scan broke off")) : scanAll(filter, how);
    }));
    Object.assign(sweepKv.attach, { scan: scanAll });
    const counted = (await ownerUsage(sweepKv.possess)).get(ANN)!, counts = [counted.get(heldFile), counted.get(unused)];
    const takenRows = [(await sweepKv.possess.one(principalDigestKey(heldFile, as(ann))))?.operation, (await sweepKv.possess.one(principalDigestKey(unused, as(ann))))?.operation, await objects.stat(unused) !== undefined];
    const stillOpens = await opens(ben, heldFile, byBoth.ref);
    await sweep(lapsed);
    const repaired = [await refusal(verbs.share(scope)(ctx(ann, byBoth))), await refusal(share(ann, op(heldFile, ben))), await refusal(share(ann, op(unused, ben)))];
    const leftOver = (await sweepKv.possess.scan()).filter((e) => e.taken !== undefined).length;
    cell("a sweep that cannot read the rows once it has taken the possessions removes nothing, and the next one gives them back for a file that is shared and removes one that nothing uses; until then its holder is asked to wait, and the files count as stored",
      failed.endsWith("the scan broke off") && made === "ok" && meanwhile?.startsWith("unavailable not-executed share: the server is deciding") === true && takenRows.join() === "DEL,DEL,true" && counts.join() === "64,65" && stillOpens
        && repaired.join() === "ok,ok,permission-denied not-executed share: not authorized for that file" && await objects.stat(unused) === undefined && leftOver === 0, { failed, made, meanwhile, takenRows, counts, stillOpens, repaired, leftOver });

    // The file is removed and put again while a first share of it is being made.
    const bytes = randomBytes(67), first = await put(ann, bytes), forTheOld = op(first, ben);
    at["recipient-read"] = async () => { await sweep(lapsed); await put(ann, bytes); };
    const stale = await refusal(verbs.share(scope)(ctx(ann, forTheOld)));
    cell("a first share of a file that was removed and put again meanwhile is refused and leaves nothing, and the new file can be shared",
      stale === "permission-denied unknown share: not authorized for that file" && await index.readShare(sharePlace(forTheOld.ref), first) === undefined && await refusal(share(ann, op(first, ben))) === "ok", { stale });
  }

  // ---- the sweep runs between the two rows that another daemon writes, and removes the first one ----
  // An earlier release writes the second row whatever became of the first, and then reads what it was judged by again.
  for (const where of ["share", "channel", "channel of an earlier release"] as const) {
    const d = await put(ann, randomBytes(63)), o = op(d, ben), key = attachmentIndexKey(d, where === "share" ? sharePlace(o.ref) : channel), lapsed = ARTIFACT_RESERVATION_TTL_MS + HOUR;
    const scanRows = sweepKv.attach.scan.bind(sweepKv.attach), pass = directPass, record = (await objects.stat(d))!, free = { guard: () => {} };
    const claimedAt = async () => direct ? (await sweepKv.possess.one(directPointerKey(d)))!.revision : 0, unclaimed = await claimedAt();
    const asBefore = async () => {
      await dataKv.attach.put(key, {}, free);
      await dataKv.attach.put(attachmentKey(channel, d), { state: "attached", confirmerLifecycleUid: as(ann).uid, name: "a", mediaType: "x/y", size: 63, createdAt: Date.now(), expiresAt: Date.now() + ARTIFACT_ATTACHMENT_TTL_MS, pinned: false, ...(record.epoch === undefined ? {} : { objectEpoch: record.epoch }) }, { ...free, previousSeq: 0 });
      const held = await index.readPossession(d, as(ann));
      if (held === undefined || held === "taken" || await objects.stat(d) === undefined) throw new Error("not held any more");
    };
    let sweeping: Promise<unknown> | undefined, answered: () => void = () => {}, between: string | undefined;
    const answer = new Promise<void>((resolve) => { answered = resolve; });
    afterWriteOf(dataKv.attach, key, async () => {
      await new Promise<void>((decided) => {
        const untilAnswered = async () => { between = (await sweepKv.attach.one(key))?.operation; decided(); await answer; };
        // The direct store's pass reads the attachments first, and the file's index rows right before it removes the file.
        // Once the file is attached, that read breaks off, and the sweep with it.
        if (pass !== undefined) directPass = (now, locks, over) => {
          sweepKv.attach.scan = async (filter, how) => { if (filter === digestIndexFilter(d)) { sweepKv.attach.scan = scanRows; await untilAnswered(); throw new Error("the scan broke off"); } return scanRows(filter, how); };
          return pass(now, locks, over);
        };
        sweeping = sweep(lapsed, undefined, async (point, file) => { if (point === "reclaim-decided" && file === d) await untilAnswered(); }).finally(decided);
      });
    });
    chat = { subject: { sender: principalKey(ann.who.owner, ann.who.actor).key, rest: channel }, artifactDigests: [d] } as unknown as ChatEntryForConfirm;
    const written = await refusal(where === "share" ? verbs.share(scope)(ctx(ann, o)) : where === "channel" ? verbs.confirmAttach(scope)(ctx(ann, { digest: d, channel, seq: 1 })) : asBefore());
    const reads = () => refusal(fetchArtifact(ben.ep, d, where === "share" ? { ref: o.ref } : channel)), opened = [await reads()];
    answered();
    const swept = await refusal(sweeping!);
    opened.push(await reads());
    sweepKv.attach.scan = scanRows;
    directPass = pass;
    await sweep(lapsed);
    const after = { index: (await sweepKv.attach.one(key))?.operation, unclaimed: await claimedAt() === unclaimed, opened: [...opened, await reads()].join(), swept, holds: await refusal(share(ann, op(d, ben))) };
    // The built-in store's sweep removes the index row, which an earlier release does not write again. A direct store's
    // leaves a channel's, so the file is found held and is never claimed.
    cell(`a file that another daemon attaches while the sweep decides about it stays, opens, and its holder still holds it: ${where}`,
      written === "ok" && between === (direct && where !== "share" ? "PUT" : "DEL") && after.index === (!direct && where === "channel of an earlier release" ? "DEL" : "PUT") && after.unclaimed && after.opened === "ok,ok,ok" && after.swept.endsWith(direct ? "the scan broke off" : "ok") && after.holds === "ok", { written, between, after });
  }

  // ---- the record of an old attachment goes while another daemon attaches the file again in its place ----
  {
    const bytes = randomBytes(71), d = await put(ann, bytes), key = attachmentKey(channel, d), indexKey = attachmentIndexKey(d, channel);
    chat = { subject: { sender: principalKey(ann.who.owner, ann.who.actor).key, rest: channel }, artifactDigests: [d] } as unknown as ChatEntryForConfirm;
    const confirm = () => refusal(verbs.confirmAttach(scope)(ctx(ann, { digest: d, channel, seq: 1 }))), stateNow = async () => (await sweepKv.attach.one(key))?.json<AttachmentRow>().state;
    const first = await confirm();
    await sweep(ARTIFACT_ATTACHMENT_TTL_MS + HOUR);
    const old = await stateNow();
    await put(ann, bytes);
    const removeRow = sweepKv.attach.delete.bind(sweepKv.attach);
    let sweeping: Promise<unknown> | undefined, answered: () => void = () => {}, removed = false;
    const answer = new Promise<void>((resolve) => { answered = resolve; });
    // The sweep reads the new index row and the old record, removes that record, and goes on once the file is attached.
    afterWriteOf(dataKv.attach, indexKey, async () => {
      await new Promise<void>((decided) => {
        sweepKv.attach.delete = async (at, how) => { await removeRow(at, how); if (at === key) { removed = true; decided(); await answer; } };
        sweeping = sweep(2 * ARTIFACT_ATTACHMENT_TTL_MS + 2 * HOUR).finally(decided);
      });
    });
    const again = await confirm();
    answered();
    await sweeping;
    sweepKv.attach.delete = removeRow;
    const after = [await stateNow(), (await sweepKv.attach.one(indexKey))?.operation, await objects.stat(d) !== undefined];
    cell("a file that is attached again while the sweep removes the old record of it in that channel keeps its index row, and the file stays",
      first === "ok" && old === "expired" && removed && again === "ok" && after.join() === "attached,PUT,true", { first, old, removed, again, after });
  }

  // ---- the two names of a saved session's transfer, which hold nothing once they have ended ----
  {
    const end = (a: Agent) => deleteAcl(acls, principalKey(a.who.owner, a.who.actor).key, a.who.lifecycleUid);
    const names = async () => {
      const id = randomBytes(16).toString("hex");
      return { out: await agentOf(ANN, `transfer_${id}_out`), in: await agentOf(ANN, `transfer_${id}_in`, undefined, ARTIFACTS_READ_CAPABILITY) };
    };
    const there = async (...digests: string[]) => (await Promise.all(digests.map(async (d) => await objects.stat(d) !== undefined))).join();
    const holds = async (d: string, a: Agent) => await index.readReservation(d, as(a)) !== undefined;

    // Stored and never shared, beside the same bytes of another agent and the file of an agent that has ended too.
    const one = await names(), twin = randomBytes(82), leaver = await agentOf(ANN, "leaver");
    const alone = await put(one.out, randomBytes(81)), both = await put(one.out, twin), left = await put(leaver, randomBytes(83));
    await put(eve, twin);
    await end(leaver);
    await sweep(0);
    const running = await there(alone, both, left);
    answers = false;
    await end(one.out);
    await sweep(0);
    const unanswered = [await there(alone, both, left), await holds(alone, one.out), unread.length > 0];
    answers = true;
    await sweep(0);
    const ended = await there(alone, both, left);
    cell("what a transfer's name stored and never shared goes with the first sweep after that name has ended, and says once that nothing used it; the same bytes that another agent stored stay, and so does the file of an ordinary agent that has ended",
      running === "true,true,true" && ended === "false,true,true" && !(await holds(alone, one.out)) && !(await holds(both, one.out)) && await holds(both, eve) && await holds(left, leaver)
        && events.filter((e) => e.includes(alone)).length === 1 && events.find((e) => e.includes(alone))!.includes(UNCONFIRMED_COMMIT_EVENT), { running, ended, events: events.filter((e) => e.includes(alone)) });
    cell("while it can't be read whether the name has ended, everything stays, and the log says so", JSON.stringify(unanswered) === '["true,true,true",true,true]', { unanswered, unread });

    // A row that says something else, and one that is only fenced: neither lifecycle was retired.
    const odd = await names(), fenced = await names(), oddFile = await put(odd.out, randomBytes(84)), fencedFile = await put(fenced.out, randomBytes(85));
    await acls.put(`${principalKey(odd.out.who.owner, odd.out.who.actor).key}.${odd.out.who.lifecycleUid}`, "not a row");
    await fenceAcl(acls, principalKey(fenced.out.who.owner, fenced.out.who.actor).key, fenced.out.who.lifecycleUid);
    await sweep(0);
    const undecided = await there(oddFile, fencedFile);
    await end(fenced.out);
    await sweep(0);
    cell("a name whose row can't be read, or that is only being retired, keeps what it stored; once it is retired that goes", undecided === "true,true" && await there(oddFile, fencedFile) === "true,false", { undecided, then: await there(oddFile, fencedFile) });

    // The receiver ends first, so the share is refused.
    const two = await names(), late = randomBytes(86);
    await end(two.in);
    const refusedShare = await refusal(giveArtifact(two.out.ep, late, { name: "chat", mediaType: "x/chat" }, two.in.who));
    await sweep(0);
    const stillThere = await there(sha(late));
    await end(two.out);
    await sweep(0);
    cell("the same when the share was refused because the receiver had ended", refusedShare.startsWith("failed-precondition executed") && stillThere === "true" && await there(sha(late)) === "false", { refusedShare, stillThere });

    // Shared, and then nobody is left who could end the share. The daemon starts again in between.
    const three = await names(), given = await put(three.out, randomBytes(87)), gift = await share(three.out, op(given, three.in));
    const goner = await agentOf(BEN, "goner"), ordinary = await put(ann, randomBytes(88)), ordinaryShare = await share(ann, op(ordinary, goner));
    await end(three.out);
    await end(goner);
    await sweep(0);
    const outEnded = [await there(given, ordinary), await opens(three.in, given, gift.ref)];
    await start();
    await end(three.in);
    await sweep(0);
    const row = await index.readShare(sharePlace(gift.ref), given);
    cell("a share made for a transfer's name stands when the sharer has ended and goes, with the bytes, once the receiver has; an ordinary share stays when its recipient has ended",
      JSON.stringify(outEnded) === '["true,true",true]' && await there(given, ordinary) === "false,true" && typeof row === "object" && row.state === "expired" && await opens(ann, ordinary, ordinaryShare.ref)
        && (await refusal(fetchArtifact(three.in.ep, given, { ref: gift.ref }))).startsWith("permission-denied"), { outEnded, row });

    if (direct) {
      // An upload that is never finished.
      const cut = await names(), begin = async (a: Agent) => (await raw<{ uploadId: string }>(a.ep, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "chat", mediaType: "x/chat", size: 90, digest: sha(randomBytes(90)), accept: ["link"] })).uploadId;
      const mine = await begin(cut.out), hers = await begin(eve), state = async (id: string) => (await sweepKv.reserve.one(directUploadKey(id)))?.json<{ state: string }>().state;
      await sweep(0);
      const open = [await state(mine), await state(hers)];
      await end(cut.out);
      await sweep(0);
      cell("an upload that a transfer's name never finished ends with the name, and nobody else's does", open.join() === "open,open" && [await state(mine), await state(hers)].join() === "failed,open", { open, then: [await state(mine), await state(hers)] });
    }
  }

  // ---- what shares leave behind once they are over; last, since it sweeps every row of the space ----
  {
    const d = await put(ann, randomBytes(70)), short = await servedIndex(sweeper, space, store, direct ? referenceConfigId(settings) : JETSTREAM_ARTIFACT_STORE, 1500);
    for (let i = 0; i < 20; i++) await share(ann, op(d, ben));
    const left = async () => [...await short.attach.scan(digestSharesFilter(d)), ...await short.attach.scan(digestIndexFilter(d))].map((e) => e.operation);
    const pass = (offset: number) => sweepOnce({ space, objects, kv: short, locks: new DigestLocks(), fence: () => {}, emit: () => {}, now: () => Date.now() + offset, ...(directPass ? { direct: directPass } : {}) });
    const standing = (await left()).filter((o) => o === "PUT").length;
    await pass(ARTIFACT_ATTACHMENT_TTL_MS + HOUR);
    const ended = (await left()).filter((o) => o === "PUT").length;
    await pass(2 * ARTIFACT_ATTACHMENT_TTL_MS + 2 * HOUR);
    const marked = await left();
    await wait(4000);
    const nothing = await left();
    cell("20 shares of one file leave their ended records for two weeks more, and after that nothing stays in the index bucket",
      standing === 40 && ended === 20 && marked.length === 40 && marked.every((o) => o === "DEL") && nothing.length === 0, { standing, ended, marked: marked.length, nothing });
  }
  // After every sweep of this suite, since these records stay.
  {
    const many = await put(ann, randomBytes(65)), mine = await share(ann, op(many, ben));
    const fill = (n: number) => Promise.all(Array.from({ length: n }, () => shares.put(keyOf(randomBytes(16).toString("hex"), many), "not a share")));
    await fill(999);
    const full = await alone(ben, many);
    await fill(1);
    const over = [await alone(ben, many), await alone(eve, many)];
    cell("a digest with 1,000 records is looked through, and one with more is not: the answer asks for the ref, which opens the file as before",
      full === "ok" && over.every((r) => r === "unavailable not-executed fetch-begin: that file was shared too often to look yours up by its digest; ask again with the file's ref") && await opens(ben, many, mine.ref), { full, over });
  }
  return { agentOf, put, share, op, alone };
}

try {
  let up = false;
  for (let i = 0; i < 50 && !up; i++) { up = await isReachable(servers); if (!up) await wait(200); }
  if (!up) throw new Error(`nats-server did not come up on ${port}`);
  const [one, other] = [await run("the default store"), await run("a direct store")];
  // The same agent with the same lifecycle in both spaces, which both hold the file.
  const uid = mintLifecycleUid(), both = randomBytes(66);
  const there = async (s: typeof one) => ({ ...s, sharer: await s.agentOf(ANN, "spaces"), agent: await s.agentOf(BEN, "spaces", undefined, ARTIFACTS_CAPABILITY, uid) });
  const [a, b] = [await there(one), await there(other)], digest = await a.put(a.sharer, both);
  await b.put(b.sharer, both);
  for (const [kind, here, away] of [["the default store", a, b], ["a direct store", b, a]] as const) {
    const s = await here.share(here.sharer, here.op(digest, here.agent)), found = [await here.alone(here.agent, digest), await away.alone(away.agent, digest)];
    await unshareArtifact(here.sharer.ep, { digest, ref: s.ref });
    check(`${kind}: the digest alone opens a file in the space it is shared in, and opens nothing for the same agent in another space that holds the file too`, found.join() === `ok,${CLOSED_ALONE}`, found);
  }
} catch (e) {
  check("the suite ran to completion", false, (e as Error).stack ?? JSON.stringify(e));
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
