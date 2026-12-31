/**
 * What an agent may open follows its grant, with the shipped auth service, callout and delivery daemon on a
 * real nats-server. The grant of a living agent is edited while its lifecycle stays the same:
 *  - a channel that is taken away: files, durable joins and mediated history refuse it from then on, on the
 *    connection the agent already has and in the middle of a download. The broker follows at the next connect;
 *  - `restoreGrantedReads` gives a channel back within the mint-time ceiling, and files and mediated
 *    history serve it on the same connection. Adding a channel above the ceiling still takes provisioning.
 *
 * Run: pnpm smoke:artifacts-grant-change   (needs nats-server on PATH)
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  ARTIFACT_CHUNK_MAX, ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_READ_CAPABILITY, CotalEndpoint, EpEnvelopeError, beginPut, commitPut, confirmAttach, fetchArtifact, fetchArtifactTo, listArtifacts, pinArtifact,
  mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, principalKey, provisionAgent, provisionAgentDurables, putArtifact, setupSpaceStreams,
} from "@cotal-ai/core";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, authDir, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey,
  recordMesh, retainSystemSigningSeed, saveSpaceAuth, userAuthStateDir, workspaceSecretStore,
} from "@cotal-ai/workspace";
import { createSuite, privateUserHome } from "@cotal-ai/smoke-kit";
import { actorLedgerDir, cotalAuthProvider, deriveOwnerForIdpSubject, ensurePinnedIdp, findManagedActor, grantActor, grantManagedActor, ledgerRowFilename, loadOwnerSecret, newActorToken, startAuthService, type AuthServiceHandle } from "../src/index.js";
import { openDeliveryLane, type DeliveryLane } from "../../delivery/src/index.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const EXPECTED_CELLS = 62;
const { check, finish, passed, failed } = createSuite();
/** "ok" with the right content, or the exact refusal. Anything else, a timeout too, is neither. */
const outcome = async (p: Promise<boolean>): Promise<string> => p.then((right) => right ? "ok" : "wrong content", (e: Error) =>
  e instanceof EpEnvelopeError ? `${e.code}, ${e.outcome}: ${e.message}` : `${e.name}: ${e.message}`);

const measureDownload = process.env.COTAL_MEASURE_FILE_GRANT === "1";
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = join(privateUserHome().dir, ".cotal");
const fx = await startHostedAuthFixture("artgrant", 1, { fullResolver: true });
const a = fx.accounts[0]!;
const root = fx.dir, store = workspaceSecretStore(root), dir = userAuthStateDir(root, a.space);
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "artsigned-idp", alg: "EdDSA" };
const idp = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const ISS = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
const pin = ensurePinnedIdp(dir, `${ISS}/api/auth`);
const ownerSecret = (await loadOwnerSecret(a.store, a.space))!;
const owner = deriveOwnerForIdpSubject(ownerSecret, ISS, "grant-human");

let service: AuthServiceHandle | undefined;
let delivery: DeliveryLane | undefined;
let provisioner: CotalEndpoint | undefined;
const endpoints: CotalEndpoint[] = [];

try {
  const channel = "work.files", other = "work.other", third = "new.room";
  saveSpaceAuth(authDir(root), a.auth);
  await retainSystemSigningSeed(store, a.auth);
  recordMesh({ root, space: a.space, server: fx.servers, mode: "user", userAuth: { provider: cotalAuthProvider.name, idp: pin }, ts: new Date().toISOString() });
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  service = await startAuthService({
    context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers,
    stateDir: dir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false },
  });
  const composition = { injected: false as const, root };
  await store.put(deliveryCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "delivery"));
  await store.put(membershipRwCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "membership-rw"));
  await store.put(membershipObserverCredsKey(a.space, composition), await mintMembershipObserverCreds(a.auth, newIdentity()));
  await store.put(connectionEvictorCredsKey(a.space, composition), await mintConnectionEvictorCreds(a.auth, newIdentity()));
  delivery = await openDeliveryLane({
    root, rootNamed: true, space: a.space, server: fx.servers, tls: false, serve: [ARTIFACTS_ENDPOINT], log: { out: console.log, err: console.error },
  });
  const startProvisioner = async (): Promise<CotalEndpoint> => {
    const ep = new CotalEndpoint({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner"), channels: [], registerPresence: false, watchPresence: false, consume: false, card: { name: "provisioner", kind: "endpoint" } });
    await ep.start();
    return ep;
  };
  provisioner = await startProvisioner();

  const exchange = async (body: Record<string, unknown>): Promise<string> => {
    const r = await fetch(`${service!.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify(body) });
    const answer = await r.json() as { token?: string; error?: string };
    if (!r.ok || typeof answer.token !== "string") throw new Error(`exchange ${r.status}: ${answer.error ?? "no token"}`);
    return answer.token;
  };
  grantActor(dir, { owner, actor: "cli", scope: ["spawn", ARTIFACTS_CAPABILITY], allowSubscribe: [">"], allowPublish: [">"] });
  interface Agent { actor: string; uid: string; actorToken: string; tokenHash: string }
  /** The whole row again, with another read list: the same lifecycle and the same secret, as an access edit writes it. */
  const grant = (g: Agent, read: string[], scope = [ARTIFACTS_CAPABILITY]) => grantManagedActor(dir, { owner, actor: g.actor, lifecycleUid: g.uid, scope,
    allowSubscribe: read, allowPublish: [channel, other], tokenHash: g.tokenHash, parent: `${owner}.cli`, custody: { kind: "foreground" } });
  /** The committed row, read again on every call. */
  const committed = async (g: Agent) => {
    const row = findManagedActor(dir, owner, g.actor);
    if (row?.lifecycleUid !== g.uid) throw new Error(`no current grant for ${g.actor} at ${g.uid}`);
    return { owner, actor: g.actor, lifecycleUid: row.lifecycleUid, allowSubscribe: row.allowSubscribe };
  };
  const target = (g: Agent) => ({ owner, actor: g.actor, lifecycleUid: g.uid });
  const narrow = (g: Agent) => provisioner!.narrowGrantedReads(target(g), () => committed(g));
  const recorded = async (g: Agent) => JSON.stringify(await provisioner!.aclForOwner(principalKey(owner, g.actor).key, g.uid));
  const provision = (g: Agent, read: string[], durableMembership = true): Promise<string[]> =>
    provisionAgentDurables(provisioner!, target(g), { subscribe: [], allowSubscribe: read, durableMembership, currentReads: async () => (await committed(g)).allowSubscribe });
  const enroll = async (actor: string, read: string[], durableMembership = true): Promise<Agent> => {
    const g = { actor, uid: mintLifecycleUid(), ...newActorToken() };
    grant(g, read);
    await provision(g, read, durableMembership);
    return g;
  };
  const open = async (owner: string, actor: string, uid: string, bearer: string, onConnection?: () => void): Promise<CotalEndpoint> => {
    const ep = new CotalEndpoint({ space: a.space, servers: fx.servers, bearer, sentinelCreds: a.sentinelCreds,
      lifecycleUid: uid, card: { owner, actor, name: actor, kind: "agent" }, channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false, onConnection });
    if (onConnection) ep.on("transport", onConnection);
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return ep;
  };
  const connectAs = async (g: Agent, onConnection?: () => void) =>
    open(owner, g.actor, g.uid, await exchange({ owner, actor: g.actor, actorToken: g.actorToken }), onConnection);
  const reconnect = async (g: Agent, old: CotalEndpoint) => { await old.stop(); return connectAs(g); };
  const bytes = randomBytes(2 * ARTIFACT_CHUNK_MAX + 1000), digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const posts = new Map<string, string>();
  const postSeqs = new Map<string, number>();
  const reads = (ep: CotalEndpoint, ch = channel) => outcome(ep.channelHistoryPage(ch, { limit: 5 }).then((page) => page.items.some((m) => m.id === posts.get(ch))));
  const mediated = (ep: CotalEndpoint, ch = channel) => outcome(ep.readHistory(ch, { limit: 5 }).then((page) => page.items.some((m) => m.id === posts.get(ch))));
  const opens = (ep: CotalEndpoint, ch = channel) => outcome(fetchArtifact(ep, digest, ch).then((f) => f.name === "a.bin" && Buffer.compare(f.bytes, bytes) === 0));
  const lists = (ep: CotalEndpoint, ch = channel) => outcome(listArtifacts(ep, { channel: ch }).then((page) => page.rows.some((row) => row.digest === digest)));
  const joins = (ep: CotalEndpoint, ch = channel) => outcome(ep.durableJoinChannel(ch).then((r) => r.durable));
  const refused = (command: string) => `permission-denied, not-executed: ${command}: not authorized for that channel`;
  const notInRecord = (ch: string, record: string[]) => `Error: channel "${ch}" is not within your read ACL [${record.join(", ")}]`;
  const is = (what: string, got: string, want: string) => check(what, got === want, { got, want });
  const brokerRefuses = (what: string, got: string) => check(what, /Permissions Violation/i.test(got), got);

  await bootstrapDaemonEndpoint({ auth: a.auth, servers: fx.servers, space: a.space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
  const sender = await connectAs(await enroll("sender", [channel, other]));
  await putArtifact(sender, bytes, { name: "a.bin", mediaType: "application/octet-stream" });
  for (const ch of [channel, other]) {
    const post = await sender.multicastWithAck("a file", { channel: ch, parts: [{ kind: "artifact", name: "a.bin", mediaType: "application/octet-stream", digest, size: bytes.byteLength }] });
    await confirmAttach(sender, { digest, channel: ch, seq: post.seq });
    posts.set(ch, post.msg.id);
    postSeqs.set(ch, post.seq);
  }

  // Scope alone changes. The broker connection, lifecycle and channel ACL remain in place.
  const transfer = await enroll("transfer", [channel]);
  const standing = await connectAs(transfer);
  const meta = { name: "scope.bin", mediaType: "application/octet-stream", size: 2, digest: `sha256:${createHash("sha256").update("ab").digest("hex")}` };
  const upload = await beginPut(standing, meta);
  const fileDenied = "permission-denied, not-executed: the caller's current grant does not permit file access";
  let downloaded = 0;
  const scopeCut = await outcome(fetchArtifactTo(standing, digest, channel, () => async () => {
    if (++downloaded === 1) grant(transfer, [channel], []);
  }).then(() => true));
  check("the saved scope is cut without changing the claimant or the channel read", findManagedActor(dir, owner, transfer.actor)?.scope.length === 0 && (await committed(transfer)).lifecycleUid === transfer.uid);
  is("scope cut stops the next download chunk on the original connection", `${downloaded} piece, ${scopeCut}`, `1 piece, ${fileDenied}`);
  is("scope cut does not remove channel read", await reads(standing), "ok");
  is("scope cut refuses a new download", await opens(standing), fileDenied);
  is("scope cut refuses list", await lists(standing), fileDenied);
  is("scope cut refuses confirm", await outcome(confirmAttach(standing, { digest, channel, seq: postSeqs.get(channel)! }).then(() => true)), fileDenied);
  is("scope cut refuses pin", await outcome(pinArtifact(standing, { digest, channel }).then(() => true)), fileDenied);
  is("scope cut refuses a new upload", await outcome(beginPut(standing, meta).then(() => true)), fileDenied);
  const append = (sequence: number, byte: string) => standing.invokeService(ARTIFACTS_ENDPOINT, "put-chunk", { uploadId: upload.uploadId, seq: sequence, data: Buffer.from(byte).toString("base64") });
  const piece = await append(0, "a");
  check("the admitted stage can still take a piece", piece.reply.ok, piece.reply);
  is("scope cut refuses commit and discards the upload", await outcome(commitPut(standing, upload.uploadId).then(() => true)), fileDenied);
  grant(transfer, [channel]);
  is("restored scope opens the file on the original connection", await opens(standing), "ok");
  check("the discarded stage cannot take another piece", (await append(1, "b")).reply.error?.code === "not-found");
  check("the restored scope still cannot commit the discarded stage", (await outcome(commitPut(standing, upload.uploadId).then(() => true))).startsWith("not-found"));
  grant(transfer, [channel], [ARTIFACTS_READ_CAPABILITY]);
  is("the read-only scope still opens the file on the original connection", await opens(standing), "ok");
  is("the read-only scope does not retain upload authority on the original connection",
    await outcome(beginPut(standing, meta).then(() => true)), fileDenied);

  const foreignSub = "another-files-owner";
  const foreignOwner = deriveOwnerForIdpSubject(ownerSecret, ISS, foreignSub);
  const foreign = grantActor(dir, { owner: foreignOwner, actor: "web", scope: [ARTIFACTS_CAPABILITY], allowSubscribe: [channel], allowPublish: [] });
  const bearer = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setSubject(foreignSub).setIssuer(ISS).setAudience(ISS).setIssuedAt().setExpirationTime("10m").sign(privateKey);
  await provisionAgentDurables(provisioner, { owner: foreignOwner, actor: foreign.actor, lifecycleUid: foreign.lifecycleUid! }, { subscribe: [], allowSubscribe: [channel] });
  const browser = await open(foreignOwner, foreign.actor, foreign.lifecycleUid!, await exchange({ idpToken: bearer, actor: foreign.actor }));
  is("Delivery admits another owner's signed-in lifecycle", await opens(browser), "ok");
  grantActor(dir, { ...foreign, scope: [] });
  is("another owner's cut applies on the same connection", await opens(browser), fileDenied);
  grantActor(dir, foreign);
  const path = join(actorLedgerDir(dir), ledgerRowFilename(foreignOwner, foreign.actor));
  const saved = readFileSync(path);
  try {
    writeFileSync(path, "not-json");
    is("unreadable file grant refuses before the effect", await opens(browser), "unavailable, not-executed: the current file grant could not be verified");
  } finally { writeFileSync(path, saved); }
  is("repaired grant opens from the same lifecycle", await opens(browser), "ok");

  if (measureDownload) {
    const large = randomBytes(100_000_000);
    const savedFile = await putArtifact(sender, large, { name: "100mb.bin", mediaType: "application/octet-stream" });
    const post = await sender.multicastWithAck("benchmark file", { channel, parts: [{ kind: "artifact", name: "100mb.bin", mediaType: "application/octet-stream", ...savedFile }] });
    await confirmAttach(sender, { digest: savedFile.digest, channel, seq: post.seq });
    const samples: number[] = [];
    const read = cotalAuthProvider.decideCurrentArtifactsGrant!;
    cotalAuthProvider.decideCurrentArtifactsGrant = async (...args) => {
      const start = performance.now();
      try { return await read(...args); }
      finally { samples.push(performance.now() - start); }
    };
    const start = performance.now();
    try {
      const hash = createHash("sha256");
      const file = await fetchArtifactTo(browser, savedFile.digest, channel, () => async (chunk) => { hash.update(chunk); });
      if (file.size !== large.length || `sha256:${hash.digest("hex")}` !== savedFile.digest || samples.length < 2) throw new Error("100 MB measurement did not exercise the reader and transfer the intact file");
    } finally { cotalAuthProvider.decideCurrentArtifactsGrant = read; }
    const elapsed = performance.now() - start;
    samples.sort((a, b) => a - b);
    const total = samples.reduce((sum, sample) => sum + sample, 0);
    console.log(`100 MB inline download: ${samples.length} grant reads, median ${samples[Math.floor(samples.length / 2)]!.toFixed(3)} ms, p95 ${samples[Math.ceil(samples.length * 0.95) - 1]!.toFixed(3)} ms, ${total.toFixed(1)} ms total grant time, ${elapsed.toFixed(1)} ms end-to-end`);
  }

  // ---- a channel is taken away while the agent stays connected ----
  const worker = await enroll("worker", [channel, other]);
  let ep = await connectAs(worker);
  is("with the channel: the broker serves its messages", await reads(ep), "ok");
  is("its file opens with the right bytes", await opens(ep), "ok");
  is("its file is listed", await lists(ep), "ok");
  is("mediated history serves it", await mediated(ep), "ok");
  is("it is joined", await joins(ep), "ok");
  let pieces = 0;
  const cut = await outcome(fetchArtifactTo(ep, digest, channel, () => async () => {
    if (++pieces > 1) return;
    grant(worker, [other]);
    is("taken away: the edit's narrowing is confirmed", await narrow(worker), "narrowed");
  }).then(() => true));
  is("a download that runs gets no further range", `${pieces} piece, ${cut}`, `1 piece, ${refused("fetch-chunk")}`);
  is("on the same connection its file does not open", await opens(ep), refused("fetch-begin"));
  is("its files are not listed", await lists(ep), refused("list"));
  is("it is not joined", await joins(ep), notInRecord(channel, [other]));
  is("mediated history refuses it", await mediated(ep), `Error: readHistory: channel "${channel}" is not within your read ACL [${other}] - refused`);
  is("the broker still serves that connection its messages", await reads(ep), "ok");
  is("the channel that stays opens as before", await opens(ep, other), "ok");
  ep = await reconnect(worker, ep);
  brokerRefuses("after the next connect the broker refuses the channel too", await reads(ep));
  is("and its file still does not open", await opens(ep), refused("fetch-begin"));

  // ---- the channel is given back ----
  grant(worker, [channel, other]);
  await narrow(worker);
  is("given back: narrowing does not open it again", await opens(ep), refused("fetch-begin"));
  await provision(worker, [channel, other]);
  is("provisioning does", await opens(ep), "ok");

  const restoredWorker = await enroll("restored", [channel, other]);
  let connections = 0;
  const staying = await connectAs(restoredWorker, () => { connections++; });
  const atStart = connections;
  is("before the cut the file opens", await opens(staying), "ok");
  is("before the cut mediated history serves the post", await mediated(staying), "ok");
  grant(restoredWorker, [other]);
  is("the cut is confirmed", await narrow(restoredWorker), "narrowed");
  is("after the cut the file is refused", await opens(staying), refused("fetch-begin"));
  is("after the cut mediated history is refused", await mediated(staying), `Error: readHistory: channel "${channel}" is not within your read ACL [${other}] - refused`);
  grant(restoredWorker, [channel, other]);
  is("the restored reads are confirmed", await provisioner.restoreGrantedReads(target(restoredWorker), () => committed(restoredWorker)), "restored");
  is("after restoration the file opens with the original bytes", await opens(staying), "ok");
  is("after restoration mediated history serves the original post", await mediated(staying), "ok");
  check("cut and restoration used the same broker connection without a transport change", atStart > 0 && connections === atStart, { atStart, connections });

  grant(worker, [other]);
  is("provisioning that asks for more than the grant returns what it recorded", `${await provision(worker, [channel, other])}, record ${await recorded(worker)}`, `${other}, record ${JSON.stringify([other])}`);
  is("and the file is closed again", await opens(ep), refused("fetch-begin"));
  const ignoring = { provisionDmInbox: async () => {}, provisionDlvInbox: async () => {}, commitAcl: async () => {}, reissueAcl: async () => {}, provisionTaskQueue: async () => {} };
  const unread = await outcome(provisionAgentDurables(ignoring, target(worker), { allowSubscribe: [other], currentReads: async () => [other] }).then(() => true));
  is("a provisioner that does not say what it recorded is refused", unread, "Error: provisionAgentDurables: this provisioner does not return the read list it recorded, so it takes no currentReads");
  const fixed = { lifecycleUid: mintLifecycleUid(), allowSubscribe: [other], currentReads: async () => [other] };
  is("a static credential takes no grant reader", await outcome(provisionAgent(ignoring, a.auth, newIdentity(), fixed).then(() => true)),
    "Error: provisionAgent: currentReads is for an agent on a bearer; a static credential carries its own read list");

  // ---- one edit that takes, gives and splits a wildcard ----
  const wide = await enroll("wide", ["work.>"]);
  ep = await connectAs(wide);
  is("with a wildcard its files open", await opens(ep), "ok");
  grant(wide, [other, third]);
  await narrow(wide);
  is("a mixed edit keeps only what both lists hold", await recorded(wide), JSON.stringify([other]));
  is("what the wildcard lost does not open", await opens(ep), refused("fetch-begin"));
  is("what it kept opens", await opens(ep, other), "ok");
  is("and the added channel is not joined", await joins(ep, third), notInRecord(third, [other]));

  // ---- the editor stopped between the grant and the record ----
  const left = await enroll("left", [channel, other]);
  ep = await connectAs(left);
  grant(left, [other]);
  await provisioner.stop();
  is("an edit that was not carried over leaves the file open", await opens(ep), "ok");
  provisioner = await startProvisioner();
  is("another provisioner carries it over", await narrow(left), "narrowed");
  is("and the file does not open", await opens(ep), refused("fetch-begin"));

  // ---- an agent without a record ----
  const live = await enroll("live", [channel, other], false);
  grant(live, [other]);
  is("a live-only agent has nothing to narrow", `${await narrow(live)}, record ${await recorded(live)}`, "absent, record undefined");

  // ---- a channel is added: not the work of an edit ----
  const late = await enroll("late", [other]);
  grant(late, [channel, other]);
  await narrow(late);
  ep = await connectAs(late);
  is("added: the broker serves the channel after the next connect", await reads(ep), "ok");
  is("its file stays closed", await opens(ep), refused("fetch-begin"));
  await provision(late, [channel, other]);
  is("until the agent is provisioned again", await opens(ep), "ok");

  // ---- the grant loses every channel before the agent is provisioned ----
  const none = { actor: "none", uid: mintLifecycleUid(), ...newActorToken() };
  grant(none, []);
  is("a grant without channels is provisioned with a closed record", `${JSON.stringify(await provision(none, [channel]))}, record ${await recorded(none)}`, "[], record []");
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  for (const ep of endpoints) await ep.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  await service?.close().catch(() => {});
  await delivery?.close().catch(() => {});
  await new Promise<void>((r) => idp.close(() => r()));
  await fx.close();
}
finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
