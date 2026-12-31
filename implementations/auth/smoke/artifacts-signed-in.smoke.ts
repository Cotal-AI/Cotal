/**
 * Files commands from callers the sign-in service admits (SPEC 13.2, 13.23), on a real nats-server that takes
 * new accounts while it runs, with the shipped auth service, callout and delivery daemon:
 *  - the space starts to serve files without a restart of the broker, and a member that was connected before
 *    stays connected and calls with the credential it has;
 *  - a managed agent and a person's own session are served, and the broker states each by the user name the
 *    callout signed;
 *  - a caller without the `artifacts` capability cannot send a request.
 *
 * `smoke:artifacts-caller` covers minted credentials and every statement the daemon refuses.
 *
 * Run: pnpm smoke:artifacts-signed-in   (needs nats-server on PATH)
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { validator } from "@exodus/schemasafe";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, credsAuthenticator, PermissionViolationError, tokenAuthenticator, type Msg, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { decodeJwt, exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_LIST_COMMAND, ARTIFACTS_PUT_BEGIN_COMMAND, CotalEndpoint, REQUEST_INFO_HEADER, invokeCommand,
  mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, provisionAgentDurables, resolveService, setupSpaceStreams, spacePrefix, statedPublisher, statedPublisherConnection,
  observeAccountLivenessWithCreds, resolvePublisherServer,
  DEV_OWNER, LIVE_CHANNEL_ENDPOINT, LIVE_RIGHTS_ASK_COMMAND, EpEnvelopeError, chatHistDurable, chatStream, chatSubject, mediatedChatSubject, type EpCaller, type LiveChannelAuthority,
  joinLiveChannel, readLiveChannelPage, seedChannelRegistry,
  ARTIFACTS_READ_CAPABILITY, ARTIFACTS_FETCH_BEGIN_COMMAND,
  epRequestObservationFilter, epRequestSubject, isIssuedCaller, parseEpSubject, readOwnLiveRights, type LiveRightsWireAuthority,
  ARTIFACT_CHUNK_MAX, ARTIFACTS_CONTRACTS, confirmAttach, dmDurable, dmStream, epCall, fetchArtifact, issuedUserCaller, putArtifact, registryListingCaller,
  ARTIFACTS_COMMANDS, ARTIFACT_MAX_STAGED_UPLOADS, idFromCreds,
} from "@cotal-ai/core";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, askArtifactsEndpoint, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, liveChannelBootstrap, membershipObserverCredsKey, membershipRwCredsKey, mintRequestReader, readRequestAccount,
} from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { decideCurrentCapabilityGrant, deriveOwnerForIdpSubject, grantActor, grantManagedActor, liveArtifactAuthority, liveChannelAuthority, loadOwnerSecret, newActorToken, startAuthService, validateRetainedManagedAgent, type AuthServiceHandle, type LiveRightsEditResult } from "../src/index.js";
import { findManagedActor, narrowAttestedManagedChild, restoreAttestedManagedChannels, withManagedGrantTransaction } from "../src/ledger.js";
import { recordServiceCheckedEnrollment } from "../src/live-channel-admission.js";
import { captureGrantOccurrence } from "../src/managed-parent-admission.js";
import { startDeliveryService, type DeliveryServiceHandle } from "../../delivery/src/index.js";
import { accountUserCreds } from "../../../packages/core/smoke/_account-user.js";
import { exerciseLiveFileWrites } from "./_live-file-writes.js";
import { exerciseStreamedFileGuards, observeJetStreamGuards } from "./_live-file-guards.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { proveClaudeAskRight } from "../../../extensions/connector-claude-code/smoke/_live-ask-right.js";
import { checkSessionEvents, measureLiveReader, measureNativeReader, rolloutChannels } from "./_service-checked-rollout.js";
import { proveChannelAccessBackoff, proveChannelAccessRecovery, proveNativePostBaseline, proveNativePostRefresh, proveOwnerPostWidening, proveWithdrawnChannelAccess } from "./_owner-post-widening.js";
import { saveAuthServiceInfo } from "../src/store-file.js";

const askProof = process.argv.includes("--claude-ask-proof");
const followProof = process.argv.includes("--service-checked-follow");
const rolloutProof = followProof || process.argv.includes("--service-checked-rollout");
const wideningProof = process.argv.includes("--owner-post-widening");
const nativeBaseline = process.argv.includes("--owner-native-post-red");
const nativeNotice = process.argv.includes("--native-channel-notice");
const EXPECTED_CELLS = (askProof ? 97 : 93) + (rolloutProof ? 3 : 0) + (followProof ? 2 : 0) + (wideningProof ? 2 : 0) + (nativeBaseline ? 3 : 0) + (nativeNotice ? 21 : 0);
const { check, finish, passed, failed } = createSuite();
const enc = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function brokerRefuses(nc: NatsConnection, subjects: string[], operation: "publish" | "subscription" = "publish"): Promise<boolean> {
  const pending = new Set(subjects);
  const status = nc.status()[Symbol.asyncIterator]();
  const timeout = new AbortController();
  try {
    const expire = import("node:timers/promises").then(timers => timers.setTimeout(3_000, undefined, { signal: timeout.signal })).catch(() => undefined);
    for (const subject of pending) {
      if (operation === "publish") nc.publish(subject, new Uint8Array());
      else nc.subscribe(subject, { callback: () => {} });
    }
    await nc.flush();
    while (pending.size) {
      const event = await Promise.race([status.next(), expire]);
      if (!event || event.done) return false;
      if (event.value.type === "error" && event.value.error instanceof PermissionViolationError && event.value.error.operation === operation)
        pending.delete(event.value.error.subject);
    }
    return true;
  } finally { timeout.abort(); void status.return?.(); }
}
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error) => e.message);

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const serverName = "publisher-proof";
const fx = await startHostedAuthFixture("artsigned", 1, { fullResolver: true, serverName });
const a = fx.accounts[0]!;
const { publicKey, privateKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "artsigned-idp", alg: "EdDSA" };
const idp = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const ISS = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${ISS}/api/auth`, issuer: ISS, audience: ISS, jwksUri: `${ISS}/jwks` }), { mode: 0o600 });
const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, ISS, "files-human");
const idpToken = () => new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: "artsigned-idp" }).setSubject("files-human").setIssuer(ISS).setAudience(ISS).setIssuedAt().setExpirationTime("10m").sign(privateKey);

let service: AuthServiceHandle | undefined;
let delivery: DeliveryServiceHandle | undefined;
let provisioner: CotalEndpoint | undefined;
const conns: NatsConnection[] = [];
const streamGuards = observeJetStreamGuards();

try {
  const channel = "work.files";
  const nextChannel = "work.mixed-next";
  const keptChannel = "work.neighbour";
  const setupCreds = await mintCreds(a.auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: setupCreds });
  await seedChannelRegistry({ servers: fx.servers, space: a.space, creds: setupCreds, file: { channels: {
    [channel]: { deliveryClass: "durable" }, [nextChannel]: { deliveryClass: "durable" }, [keptChannel]: { deliveryClass: "durable" },
    ...(rolloutProof ? Object.fromEntries(rolloutChannels.map(name => [name, { deliveryClass: "durable" as const }])) : {}),
  } } });
  let canAdmit = false;
  const stockChannelActor = (actor: string) => actor === "ledger_reader" || actor === "mixed_reader" || actor === "mixed_limited" || (canAdmit && actor === "signedreader") ||
    (rolloutProof && actor === "rollout_reader");
  let serveLiveChannels = true;
  let standingChannelAccess: boolean | "unreadable" = nativeNotice;
  const startFixtureAuth = (enable = nativeNotice) => startAuthService({
    context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers,
    stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false },
    ...(enable ? { standingChannelAccess: async () => {
      if (standingChannelAccess === "unreadable") {
        standingChannelAccess = true;
        throw new Error("test policy read failure");
      }
      return standingChannelAccess;
    } } : {}),
    liveRightsChannelPolicy: async () => ({ mediatedChannels: serveLiveChannels,
      isCurrent: () => true, governs: (person, target) => person.owner === target.owner, permits: () => true }),
    liveChannelAdmission: {
      issuerTopology: "single",
      mayStartMediated: async target => stockChannelActor(target.actor),
      ready: async target => stockChannelActor(target.actor), post: true, managerIngress: true, artifactIngress: true,
      ...(followProof ? { follow: true } : {}),
    },
    liveManagerAdmissionSource: { read: async () => undefined, serverIdFor: async () => undefined },
  });
  const access = (body: object, path = "") => globalThis.fetch(`${service!.publicUrl}/exchange/access${path}`, { method: "POST",
    headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  if (nativeNotice) {
    service = await startFixtureAuth(false);
    const notice = await access({}), admission = await access({}, "/admitted");
    check("a hosted start without a policy leaves both channel routes off", notice.status === 404 && admission.status === 404 &&
      (await notice.json()).error === "Channel access notice is unsupported." &&
      (await admission.json()).error === "Admitted channel access is unsupported.");
    await service.close();
  }
  service = await startFixtureAuth();
  const composition = { injected: true as const };
  await a.store.put(deliveryCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "delivery", { mediatedChannelPost: true }));
  await a.store.put(membershipRwCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "membership-rw"));
  await a.store.put(membershipObserverCredsKey(a.space, composition), await mintMembershipObserverCreds(a.auth, newIdentity()));
  await a.store.put(connectionEvictorCredsKey(a.space, composition), await mintConnectionEvictorCreds(a.auth, newIdentity()));
  const liveReaders = new Map<number, { owner: string; actor: string; lifecycleUid: string }>();
  const liveAccess = new Set<string>();
  const livePosts = new Set<string>();
  const resolvedLifecycles = new Set<string>();
  let revision = 0;
  let readCut = 0;
  let holdReadCheck: (() => Promise<void>) | undefined;
  let endedFixture = false;
  const rightsReaders = new Map<number, { owner: string; actor: string; lifecycleUid: string }>();
  let holdNativeInvoke: (() => Promise<void>) | undefined;
  let nativeInvokeCid: number | undefined;
  let nativeRefreshTarget: { owner: string; actor: string; lifecycleUid: string } | undefined;
  let rightsReads = 0;
  let holdPostCheck: (() => Promise<void>) | undefined;
  let holdSignedRead: (() => Promise<void>) | undefined;
  let unreadablePost = false;
  let beforeClaudeAttach: (() => Promise<void>) | undefined;
  let claudeFileChecks = 0;
  const authority: LiveChannelAuthority = {
    async channelProfile(target) {
      if (stockChannelActor(target.actor) || target.actor === "signedreader") return service!.liveRights!.channelProfile(target);
      return target.actor === "reader" ? "mediated" : "native";
    },
    async resolveLiveRightsCaller({ owner, actor, cid, serverId, generation }) {
      if (stockChannelActor(actor) || actor === "signedreader") return liveChannelAuthority(service!.liveRights!).resolveLiveRightsCaller({ owner, actor, cid, serverId, generation });
      const target = liveReaders.get(cid);
      if (!target || target.owner !== owner || target.actor !== actor || endedFixture) throw new EpEnvelopeError("permission-denied", "no mediated admission");
      resolvedLifecycles.add(target.lifecycleUid);
      return { space: a.space, ...target };
    },
    async readLiveChannel(target, action, requestedChannel) {
      if (askProof && target.actor === "signedreader" && action === "post" && unreadablePost) return { decision: "unavailable" };
      if (target.actor === "signedreader" && action === "read") await holdSignedRead?.();
      if (stockChannelActor(target.actor) || target.actor === "signedreader") return service!.liveRights!.readLiveChannel(target, action, requestedChannel);
      if (action === "read") await holdReadCheck?.();
      if (endedFixture) return { decision: "denied" };
      if (action === "post") {
        await holdPostCheck?.();
        if (unreadablePost) return { decision: "unavailable" };
      }
      return { decision: (action === "read" ? liveAccess : livePosts).has(`${target.lifecycleUid}.${requestedChannel}`) ? "allowed" : "denied",
        ...(action === "read" ? { revision: readCut, cutRevision: readCut } : {}) };
    },
  };
  const rights: LiveRightsWireAuthority = {
    async resolveLiveRightsCaller({ owner, actor, cid, serverId, generation }) {
      if (actor === "ledger_reader" || actor === "signedreader") return service!.liveRights!.resolveLiveRightsCaller({ owner, actor, cid, serverId, generation });
      const target = actor === nativeRefreshTarget?.actor ? nativeRefreshTarget : rightsReaders.get(cid);
      if (!target || target.owner !== owner || target.actor !== actor) throw new EpEnvelopeError("permission-denied", "no rights admission");
      if (actor === "native_post" && cid === nativeInvokeCid) {
        const hold = holdNativeInvoke;
        holdNativeInvoke = undefined;
        await hold?.();
      }
      return { space: a.space, ...target };
    },
    async current(target) {
      if (target.actor === "ledger_reader" || target.actor === "signedreader") return service!.liveRights!.current(target);
      rightsReads++;
      return { revision, scope: target.actor === "reader" ? ["spawn"] : [], allowSubscribe: liveAccess.has(`${target.lifecycleUid}.${channel}`) ? [channel] : [],
        allowPublish: [], ownAsks: target.actor === "reader" ? [{ id: "pending-own", state: "pending", revision, expiresAt: Date.now() + 60_000,
          approver: "internal-only" }] : [] };
    },
    async ask(target, requested, reason) {
      if (askProof && target.actor === "signedreader") return service!.liveRights!.ask(target, requested, reason);
      throw new Error("a stock credential must not reach the ask command");
    },
  };
  const probe = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(await mintCreds(a.auth, newIdentity(), "provisioner"))) });
  const testBrokerId = probe.info!.server_id!;
  await probe.close();
  const fileAuthority = liveArtifactAuthority(service.liveRights!);
  const fileObserver = await mintMembershipObserverCreds(a.auth, newIdentity());
  let fileDown = false;
  let beforeFileAccess: (() => Promise<void>) | undefined;
  delivery = await startDeliveryService({
    context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers,
    stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, endpoints: [ARTIFACTS_ENDPOINT, LIVE_CHANNEL_ENDPOINT],
    liveChannels: { authority, expectedServerIds: [testBrokerId], post: true, rights, ...(askProof ? { ask: true } : {}),
      ...(followProof ? { follow: true } : {}) },
    authorizeArtifacts: async ({ caller, command, deadline, signal }) => caller.actor === "worker"
      ? (await decideCurrentCapabilityGrant(a.stateDir, { artifactCaller: { owner: caller.owner, actor: caller.actor, uid: caller.lifecycleUid },
        command, space: a.space }, { deadline, signal })).decision : "allowed",
    liveArtifacts: { ...fileAuthority, space: a.space, commands: ARTIFACTS_COMMANDS,
      readAccess: async (target, capability, channelRight) => {
        await beforeFileAccess?.();
        if (askProof && target.actor === "signedreader") {
          claudeFileChecks++;
          if (channelRight?.action === "post") await beforeClaudeAttach?.();
        }
        return fileDown ? { decision: "unavailable" } : fileAuthority.readAccess(target, capability, channelRight);
      },
      serverIdFor: async publisher => resolvePublisherServer(await observeAccountLivenessWithCreds({
        servers: fx.servers, accountId: a.accountPublicKey, observerCreds: fileObserver, options: { settleMs: 35, maxWaitMs: 500 },
      }), new Set([testBrokerId]), publisher),
      credential: async () => mintRequestReader((await readRequestAccount(a.store, a.space))!, {
        endpoint: ARTIFACTS_ENDPOINT, instanceId: mintLifecycleUid(), classOnly: true, commands: ARTIFACTS_COMMANDS.map(command => `live-${command}`),
      }),
    },
  });
  const makeProvisioner = async () => new CotalEndpoint({ space: a.space, servers: fx.servers,
    creds: await mintCreds(a.auth, newIdentity(), "provisioner"), channels: [], registerPresence: false,
    watchPresence: false, consume: false, card: { name: "provisioner", kind: "endpoint" } });
  provisioner = await makeProvisioner();
  await provisioner.start();
  const provisionLateInbox = async (target: { owner: string; actor: string; lifecycleUid: string }) => {
    const endpoint = await makeProvisioner();
    try {
      await endpoint.start();
      await provisionAgentDurables(endpoint, target, { subscribe: [], allowSubscribe: [] });
    } finally { await endpoint.stop(); }
  };

  const exchange = async (body: Record<string, unknown>): Promise<string> => {
    const r = await fetch(`${service!.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify(body) });
    const answer = await r.json() as { token?: string; error?: string };
    if (!r.ok || typeof answer.token !== "string") throw new Error(`exchange ${r.status}: ${answer.error ?? "no token"}`);
    return answer.token;
  };
  const signedOwnerRequest = async (operation: "review" | "edit", body: object) =>
    fetch(`${service!.url}/live-rights/${operation}`, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` },
      body: JSON.stringify({ ...body, idpToken: await idpToken() }) });
  const ownerRequest = async <T>(operation: "review" | "edit", body: object): Promise<T> => {
    const r = await signedOwnerRequest(operation, body);
    const result = await r.json();
    if (!r.ok) throw new Error(`live rights ${operation} ${r.status}: ${JSON.stringify(result)}`);
    return result as T;
  };
  const editAsOwner = (target: { owner: string; actor: string; lifecycleUid: string }, edit: Record<string, unknown>) =>
    ownerRequest<LiveRightsEditResult>("edit", { target, edit });
  interface Member { nc: NatsConnection; caller: EpCaller; connectionName: string; dropped: () => number }
  const dial = async (actor: string, uid: string, token: string): Promise<Member> => {
    const nonce = mintLifecycleUid();
    const nc = await connect({ servers: fx.servers, name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0, timeout: 5000,
      authenticator: [credsAuthenticator(enc(a.sentinelCreds)), tokenAuthenticator(token)] });
    conns.push(nc);
    let drops = 0;
    void (async () => { for await (const s of nc.status()) if (s.type === "disconnect" || s.type === "close") drops++; })().catch(() => {});
    return { nc, caller: { owner, actor, uid }, connectionName: nonce, dropped: () => drops };
  };
  const cli = grantActor(a.stateDir, { owner, actor: "cli", scope: ["spawn", ARTIFACTS_CAPABILITY], allowSubscribe: [channel, "retained.base", nextChannel, keptChannel], allowPublish: [channel, nextChannel, keptChannel] });
  const managed = async (actor: string, scope: string[]): Promise<Member> => {
    const lifecycleUid = mintLifecycleUid(), { actorToken, tokenHash } = newActorToken();
    grantManagedActor(a.stateDir, { owner, actor, lifecycleUid, scope, allowSubscribe: [channel], allowPublish: [channel], tokenHash, parent: `${owner}.cli`, custody: { kind: "foreground" } });
    await provisionAgentDurables(provisioner!, { owner, actor, lifecycleUid }, { subscribe: [], allowSubscribe: [channel] });
    return dial(actor, lifecycleUid, await exchange({ owner, actor, actorToken }));
  };
  const call = async (m: Pick<Member, "nc" | "caller">, command: string, args: Record<string, unknown>) => {
    const target = await resolveService(m.nc, a.space, ARTIFACTS_ENDPOINT, m.caller, { deadlineMs: 10_000 });
    return (await invokeCommand(m.nc, a.space, target, command, args, { deadlineMs: 10_000 })).reply;
  };

  // ---- the space starts to serve files while the broker runs ----
  const early = await managed("early", [ARTIFACTS_CAPABILITY]);
  const served = await refusal(bootstrapDaemonEndpoint({ auth: a.auth, servers: fx.servers, space: a.space, store: a.store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
  check("a space starts to serve files on a broker that takes new accounts, without a restart", served === "ok", served);
  const first = await call(early, ARTIFACTS_LIST_COMMAND, { channel });
  check("an agent that was connected before is served on the same connection", first.ok && early.dropped() === 0 && !early.nc.isClosed(), { first, dropped: early.dropped() });
  const nativeTarget = { owner, actor: early.caller.actor, lifecycleUid: early.caller.uid };
  const liveRestriction = await refusal(editAsOwner(nativeTarget, { kind: "restrict", rights: [{ kind: "channel", action: "read", channel }],
    operationId: randomBytes(16).toString("hex"), expectedRevision: 0 }));
  const nativeReview = await ownerRequest<{ revision: number; restrictions: unknown[] }>("review", { target: nativeTarget });
  check("a native channel restriction is refused and does not advance the rights revision", /native channel login/.test(liveRestriction) &&
    nativeReview.revision === 0 && nativeReview.restrictions.length === 0);

  // A trusted client in the request account sees each request as the daemon gets it. Its issue second has to be
  // later than the one the start retired its readers at.
  await wait(1100);
  const requests = (await readRequestAccount(a.store, a.space))!;
  const inside = await connect({ servers: fx.servers, reconnect: false,
    authenticator: credsAuthenticator(enc(await accountUserCreds(requests.account, "test-client", { pub: { deny: [">"] }, sub: { allow: [">"] } }))) });
  conns.push(inside);
  const seen: Msg[] = [];
  for (const command of [ARTIFACTS_PUT_BEGIN_COMMAND, ARTIFACTS_LIST_COMMAND])
    inside.subscribe(`${spacePrefix(a.space)}.ep.one.${ARTIFACTS_ENDPOINT}.${command}.>`, { callback: (_e, m) => { seen.push(m); } });
  await inside.flush();
  const stated = (command: string) => {
    const m = seen.filter((s) => s.subject.includes(`.${command}.`)).at(-1);
    return { publisher: statedPublisher(m?.headers, a.accountPublicKey), connection: statedPublisherConnection(m?.headers, a.accountPublicKey),
      info: m?.headers ? JSON.parse(m.headers.get(REQUEST_INFO_HEADER)) as Record<string, unknown> : undefined };
  };
  const is = (got: ReturnType<typeof stated>, actor: string) => JSON.stringify(got.publisher) === JSON.stringify({ principal: `${owner}.${actor}` });

  // ---- a managed agent ----
  const agent = await managed("worker", [ARTIFACTS_CAPABILITY]);
  const bytes = randomBytes(200);
  const begun = await call(agent, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "a.bin", mediaType: "application/octet-stream", size: bytes.byteLength, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` });
  check("a managed agent's command runs", begun.ok, begun);
  const byAgent = stated(ARTIFACTS_PUT_BEGIN_COMMAND);
  check("the broker states it by the user name the callout signed, and shows no tag", is(byAgent, "worker") && byAgent.info?.user === `${owner}-worker` && byAgent.info.tags === undefined, byAgent);
  check("publisher coordinates carry the broker name and the native client ID", byAgent.connection?.serverName === serverName &&
    byAgent.connection.serverName !== agent.nc.info?.server_id && byAgent.connection.cid === agent.nc.info?.client_id &&
    byAgent.connection.principal === `${owner}.worker`, byAgent.connection);
  const sweep = await observeAccountLivenessWithCreds({ servers: fx.servers, accountId: a.accountPublicKey,
    observerCreds: await mintMembershipObserverCreds(a.auth, newIdentity()) });
  const expectedServers = new Set([agent.nc.info!.server_id!]);
  check("the account census resolves only the matching broker connection", byAgent.connection !== undefined &&
    resolvePublisherServer(sweep, expectedServers, byAgent.connection) === agent.nc.info?.server_id &&
    resolvePublisherServer(sweep, expectedServers, { ...byAgent.connection, principal: `${owner}.other` }) === undefined &&
    resolvePublisherServer(sweep, new Set(), byAgent.connection) === undefined);

  {
    const meta = { name: "legacy.bin", mediaType: "application/octet-stream", size: bytes.length,
      digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` };
    // The attribution cell above already occupied one staging slot.
    const staged = await Promise.all(Array.from({ length: ARTIFACT_MAX_STAGED_UPLOADS - 1 }, () => call(agent, "put-begin", meta)));
    const uploadId = (staged[0]!.data as { uploadId: string }).uploadId;
    const over = await call(agent, "put-begin", meta);
    const pending = async () => {
      const usage = await askArtifactsEndpoint({ space: a.space, servers: fx.servers, auth: a.auth }, "artifactUsage") as { owners: { owner: string; pending: number }[] };
      return usage.owners.find(row => row.owner === owner)?.pending;
    };
    const charged = await pending();
    const worker = { owner, actor: agent.caller.actor, lifecycleUid: agent.caller.uid };
    await editAsOwner(worker, { kind: "restrict", rights: [{ kind: "capability", capability: "artifacts" }],
      operationId: randomBytes(16).toString("hex"), expectedRevision: 0 });
    const chunk = await call(agent, "put-chunk", { uploadId, seq: 0, data: bytes.toString("base64") });
    const denied = await call(agent, "put-commit", { uploadId });
    const gone = await call(agent, "put-chunk", { uploadId, seq: 1, data: "YQ==" });
    check("a native chunk can stage after a cut, but a refused commit discards it and releases its staging slot",
      staged.every(reply => reply.ok) && over.error?.code === "resource-exhausted" && chunk.ok && denied.error?.code === "permission-denied" &&
      gone.error?.code === "not-found" && charged === ARTIFACT_MAX_STAGED_UPLOADS * bytes.length && (await pending()) === charged - bytes.length);
  }

  {
    const reader = await connect({ servers: fx.servers, reconnect: false, authenticator: credsAuthenticator(enc(await mintRequestReader(requests, {
      endpoint: ARTIFACTS_ENDPOINT, instanceId: mintLifecycleUid(), classOnly: true, commands: ARTIFACTS_COMMANDS.map(command => `live-${command}`),
    }))) });
    try {
      const base = `${spacePrefix(a.space)}.ep.one.${ARTIFACTS_ENDPOINT}`;
      check("the dedicated reader cannot publish or subscribe to native or neighboring requests", await brokerRefuses(reader, [`${base}.live-fetch-begin`]) &&
        await brokerRefuses(reader, [`${base}.fetch-begin.>`, `${base}.live-other.>`, `${base}.>`], "subscription"));
    } finally { await reader.close(); }
  }

  // ---- a person's own session ----
  await provisionAgentDurables(provisioner, { owner, actor: "cli", lifecycleUid: cli.lifecycleUid! }, { subscribe: [], allowSubscribe: [channel] });
  const person = await dial("cli", cli.lifecycleUid!, await exchange({ idpToken: await idpToken(), actor: "cli" }));
  const listed = await call(person, ARTIFACTS_LIST_COMMAND, { channel });
  check("a person's own session is served", listed.ok, listed);
  check("and is stated as that person's", is(stated(ARTIFACTS_LIST_COMMAND), "cli"), stated(ARTIFACTS_LIST_COMMAND));

  // ---- without the capability ----
  const plain = await managed("plain", []);
  const before = seen.length;
  const refused = await refusal(call(plain, ARTIFACTS_LIST_COMMAND, { channel }).then((r) => { if (!r.ok) throw new Error(r.error?.message); }));
  check("an agent without the artifacts capability cannot send the request", refused !== "ok" && !seen.slice(before).some((m) => m.subject.includes(`.${ARTIFACTS_LIST_COMMAND}.`)), refused);
  const localIdentity = newIdentity(), localUid = mintLifecycleUid();
  const localPrincipal = { owner: DEV_OWNER, actor: localIdentity.id };
  await provisionAgentDurables(provisioner, { ...localPrincipal, lifecycleUid: localUid }, { subscribe: [], allowSubscribe: [] });
  const localCreds = await mintCreds(a.auth, localIdentity, "agent", { lifecycleUid: localUid, capabilities: [ARTIFACTS_CAPABILITY] });
  const local = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(localCreds)), inboxPrefix: `_INBOX_${localIdentity.id}` });
  try {
    const reply = await call({ nc: local, caller: { ...localPrincipal, uid: localUid } }, ARTIFACTS_PUT_BEGIN_COMMAND,
      { name: "unmarked.bin", mediaType: "application/octet-stream", size: bytes.length, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` });
    check("a local agent with an unmarked ACL cannot begin a file upload in a user-auth space",
      reply.error?.code === "permission-denied" && reply.error?.outcome === "not-executed", reply);
  } finally { await local.close(); }
  check("every earlier member is still connected", early.dropped() === 0 && agent.dropped() === 0 && person.dropped() === 0);
  if (!nativeNotice) await inside.close();

  const readerIdentity = newIdentity(), writerIdentity = newIdentity(), readerUid = mintLifecycleUid();
  await provisionAgentDurables(provisioner, { owner, actor: "reader", lifecycleUid: readerUid }, { subscribe: [channel], allowSubscribe: [channel] });
  const readerCreds = await mintCreds(a.auth, readerIdentity, "agent", {
    principal: { owner, actor: "reader" }, lifecycleUid: readerUid, allowSubscribe: [channel], allowPublish: [channel], mediatedChannels: true, mediatedChannelPost: true,
    capabilities: [ARTIFACTS_READ_CAPABILITY],
  });
  const writerUid = mintLifecycleUid();
  const writerPrincipal = { owner, actor: "writer" };
  const writerTarget = { ...writerPrincipal, lifecycleUid: writerUid };
  const writerRead = wideningProof || nativeNotice ? [channel] : [];
  await provisionAgentDurables(provisioner, writerTarget, { subscribe: [], allowSubscribe: writerRead });
  const writerCreds = await mintCreds(a.auth, writerIdentity, "agent", { principal: writerPrincipal, lifecycleUid: writerUid,
    allowSubscribe: writerRead, allowPublish: [channel, "work.neighbour", ...(rolloutProof ? rolloutChannels : [])], capabilities: [ARTIFACTS_CAPABILITY] });
  const reader = new CotalEndpoint({ space: a.space, servers: fx.servers, creds: readerCreds, lifecycleUid: readerUid,
    mediatedChannels: true, card: { owner, actor: "reader", name: "reader", kind: "agent" }, consume: false, registerPresence: false, watchPresence: false });
  reader.on("warning", (error) => console.error(`live channel fixture: ${String(error)}`));
  reader.on("error", (error) => console.error(`live channel fixture: ${String(error)}`));
  const writer = new CotalEndpoint({ space: a.space, servers: fx.servers, creds: writerCreds, lifecycleUid: writerUid,
    card: { ...writerPrincipal, name: "writer", kind: "agent" }, consume: false, registerPresence: false, watchPresence: false });
  const ledgerUid = mintLifecycleUid(), { actorToken: ledgerToken, tokenHash: ledgerHash } = newActorToken();
  const ledgerActor = "ledger_reader";
  withManagedGrantTransaction(a.stateDir, tx => {
    tx.grantManaged({ owner, actor: ledgerActor, lifecycleUid: ledgerUid, scope: [], allowSubscribe: ["retained.base"], allowPublish: [], tokenHash: ledgerHash, custody: { kind: "foreground" } }, false, undefined, "service-checked");
    recordServiceCheckedEnrollment(a.stateDir, { space: a.space, owner, actor: ledgerActor, lifecycleUid: ledgerUid });
  });
  await provisionAgentDurables(provisioner, { owner, actor: ledgerActor, lifecycleUid: ledgerUid }, { subscribe: [], allowSubscribe: [] });
  const ledgerBearer = await exchange({ owner, actor: ledgerActor, actorToken: ledgerToken, ttlSec: 35 });
  const newLedgerReader = (bearer: string) => new CotalEndpoint({ space: a.space, servers: fx.servers, lifecycleUid: ledgerUid,
    mediatedChannels: true, mediatedArtifacts: true, issuedUserAuthority: true, card: { owner, actor: ledgerActor, name: ledgerActor, kind: "agent" }, consume: false,
    registerPresence: false, watchPresence: false, bearer, sentinelCreds: a.sentinelCreds });
  const ledgerReader = newLedgerReader(ledgerBearer);
  try {
    await reader.start(); await writer.start();
    const binding = reader.nativeConnections()[0]!;
    liveReaders.set(binding.cid, { owner, actor: "reader", lifecycleUid: readerUid });
    rightsReaders.set(binding.cid, { owner, actor: "reader", lifecycleUid: readerUid });
    const beforeDelivery = await readOwnLiveRights(reader);
    check("a legacy deployment with no attributed Delivery endpoint does not expose a live rights view", beforeDelivery === undefined);
    const nativeProbe = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(readerCreds)), inboxPrefix: `_INBOX_${readerIdentity.id}` });
    try {
      const request = epRequestSubject(a.space, { route: { mode: "one" }, endpoint: LIVE_CHANNEL_ENDPOINT, command: "post",
        caller: { owner, actor: "reader", uid: readerUid }, nonce: mintLifecycleUid() });
      const responder = await refusal(nativeProbe.request(request, enc("{}"), { timeout: 1_000 }));
      check("the post request cannot be consumed by the legacy-only Delivery deployment", /no responders/i.test(responder), responder);
    } finally { await nativeProbe.close(); }
    await bootstrapDaemonEndpoint({ auth: a.auth, servers: fx.servers, space: a.space, store: a.store, log: () => {} }, liveChannelBootstrap(true, askProof, followProof));
    {
      const durableProvisioner = provisioner;
      const limited = grantActor(a.stateDir, { owner, actor: "mixed_starter", scope: ["spawn"], allowSubscribe: [channel], allowPublish: [channel] });
      const exercise = async (actor: string, parent: string, admitted: boolean): Promise<boolean> => {
        const lifecycleUid = mintLifecycleUid(), { actorToken, tokenHash } = newActorToken();
        const target = { owner, actor, lifecycleUid };
        const initial = { ...target, parent: `${owner}.${parent}`, scope: [], allowSubscribe: [channel], allowPublish: [channel],
          tokenHash, custody: { kind: "foreground" as const } };
        const before = withManagedGrantTransaction(a.stateDir, tx => {
          const row = tx.grantManaged(initial, false, undefined, "service-checked");
          recordServiceCheckedEnrollment(a.stateDir, { space: a.space, ...target });
          return row;
        });
        await provisionAgentDurables(durableProvisioner, target, { subscribe: [], allowSubscribe: [channel] });
        const bearer = await exchange({ owner, actor, actorToken });
        const ep = new CotalEndpoint({ space: a.space, servers: fx.servers, bearer, sentinelCreds: a.sentinelCreds, lifecycleUid,
          mediatedChannels: true, issuedUserAuthority: true, card: { owner, actor, name: actor, kind: "agent" }, consume: false,
          registerPresence: false, watchPresence: false });
        ep.on("error", () => {});
        const row = () => JSON.stringify(findManagedActor(a.stateDir, owner, actor));
        const read = (name: string) => ep.readHistory(name);
        const send = (name: string) => ep.multicastWithAck(`mixed ${actor}`, { channel: name });
        const denied = async (name: string) => /does not permit/.test(await refusal(read(name))) && /does not permit/.test(await refusal(send(name)));
        try {
          await ep.start();
          const bound = ep.nativeConnections()[0]!;
          const okBefore = (await send(channel)).seq > 0 && (await read(channel)).items.length > 0 && await denied(nextChannel);
          const original = row();
          const swap = () => grantManagedActor(a.stateDir, { ...initial, allowSubscribe: [nextChannel], allowPublish: [nextChannel] }, false, before);
          let okAfter: boolean;
          if (admitted) {
            swap();
            okAfter = await denied(channel) && (await send(nextChannel)).seq > 0 && (await read(nextChannel)).items.length > 0;
          } else {
            let message = "";
            try { swap(); } catch (error) { message = (error as Error).message; }
            const intact = /would exceed its spawner's grant/.test(message) && row() === original &&
              (await send(channel)).seq > 0 && (await read(channel)).items.length > 0;
            grantManagedActor(a.stateDir, { ...initial, allowSubscribe: [], allowPublish: [] }, false, before);
            okAfter = intact && await denied(channel) && await denied(nextChannel);
          }
          const current = ep.nativeConnections()[0];
          return okBefore && okAfter && current?.cid === bound.cid && current.serverId === bound.serverId && ep.serviceRailCaller().uid === lifecycleUid;
        } finally { await ep.stop(); }
      };
      const swapped = await exercise("mixed_reader", "cli", true);
      const rejected = await exercise("mixed_limited", limited.actor, false);
      const nativeUid = mintLifecycleUid(), nativeToken = newActorToken();
      const nativeTarget = { owner, actor: "mixed_native", lifecycleUid: nativeUid };
      const native = { ...nativeTarget, tokenHash: nativeToken.tokenHash, custody: { kind: "foreground" as const }, parent: `${owner}.cli`,
        scope: [], allowSubscribe: [channel], allowPublish: [channel] };
      const original = grantManagedActor(a.stateDir, native);
      await provisionAgentDurables(durableProvisioner, nativeTarget, { subscribe: [], allowSubscribe: [channel] });
      const nativeDial = async () => dial(native.actor, nativeUid, await exchange({ owner, actor: native.actor, actorToken: nativeToken.actorToken }));
      const first = await nativeDial();
      const subject = chatSubject(a.space, "*", "*", channel);
      const couldSubscribe = !await brokerRefuses(first.nc, [subject], "subscription");
      grantManagedActor(a.stateDir, { ...native, allowSubscribe: [nextChannel], allowPublish: [nextChannel] }, false, original);
      const reconnected = await nativeDial();
      const nativeCut = couldSubscribe && await brokerRefuses(reconnected.nc, [subject], "subscription");
      check("one stored mixed grant updates live calls in place and the native ACL on reconnect; a refused widening leaves the row alone",
        swapped && rejected && nativeCut, { swapped, rejected, nativeCut });
    }
    await ledgerReader.start();
    const ledgerConnection = ledgerReader.nativeConnections()[0]!;
    const issuedCaller = ledgerReader.serviceRailCaller();
    check("a managed agent without base capability discovers the dedicated issued generation", isIssuedCaller(issuedCaller));
    if (!isIssuedCaller(issuedCaller)) throw new Error("fixture expected an issued caller");
    const exactCaller = await service!.liveRights!.resolveLiveRightsCaller({ ...ledgerConnection, owner, actor: ledgerActor,
      generation: issuedCaller.generation, mediatedManagerIngress: true });
    check("dedicated Manager admission verifies the generation of the exact callout connection", exactCaller.lifecycleUid === ledgerUid &&
      epRequestSubject(a.space, { route: { mode: "one" }, endpoint: "manager", command: "live-spawn", caller: issuedCaller, nonce: mintLifecycleUid() }).includes(".ep.v1."));
    const governed = { space: a.space, owner, actor: ledgerActor, lifecycleUid: ledgerUid };
    const reviewer = { kind: "person" as const, owner, actor: "cli", lifecycleUid: cli.lifecycleUid! };
    check("auth records the broker-admitted mediated connection", (await service!.liveRights!.current(governed)).mediatedChannels);
    check("the ledger refuses channel read before the grant", /does not permit/.test(await refusal(ledgerReader.readHistory(channel))));
    const granted = await service!.liveRights!.edit(governed, reviewer, { kind: "add", operationId: "a".repeat(32), expectedRevision: 0,
      rights: [{ kind: "channel", action: "read", channel }], expiresAt: Date.now() + 60_000 });
    const ledgerSeed = await writer.multicast("retained for the real ledger", { channel });
    check("the granted channel is readable on the callout-minted connection", (await ledgerReader.readHistory(channel)).items.some(item => item.id === ledgerSeed.id));
    await service!.liveRights!.edit(governed, reviewer, { kind: "remove", operationId: "b".repeat(32), expectedRevision: granted.revision, grantId: granted.grantId! });
    check("the next call is refused after removal on the same connection", /does not permit/.test(await refusal(ledgerReader.readHistory(channel))) &&
      ledgerReader.nativeConnections()[0]?.cid === ledgerConnection.cid);
    const fileSession = await dial(ledgerActor, ledgerUid, await exchange({ owner, actor: ledgerActor, actorToken: ledgerToken }));
    const fileCaller = await issuedUserCaller(fileSession.nc, a.space, fileSession.connectionName, fileSession.caller);
    const fileMeta = { name: "transfer.bin", mediaType: "application/octet-stream" };
    const fileBytes = randomBytes(ARTIFACT_CHUNK_MAX * 2), file = await putArtifact(writer, fileBytes, fileMeta);
    const filePost = await writer.multicastWithAck("file", { channel, parts: [{ kind: "artifact", ...file, ...fileMeta }] });
    await confirmAttach(writer, { digest: file.digest, channel, seq: filePost.seq });
    const active = await resolveService(fileSession.nc, a.space, ARTIFACTS_ENDPOINT, fileCaller, { deadlineMs: 8_000 });
    const fetch = async (command: "fetch-begin" | "fetch-chunk", from = channel, offset = 0) => {
      try {
        return (await epCall(fileSession.nc, a.space, { mode: "one" }, { endpoint: ARTIFACTS_ENDPOINT,
          command: `live-${command}`, contract: ARTIFACTS_CONTRACTS[command]!, caller: fileCaller,
          args: { digest: file.digest, channel: from, ...(command === "fetch-chunk" ? { offset } : {}) } },
          { deadlineMs: 8_000, currentEpoch: iid => iid === active.responder.instanceId ? active.responder.epoch : -1 })).reply;
      } catch (error) { return { ok: false, error: { code: (error as EpEnvelopeError).code } }; }
    };
    const edit = (body: Record<string, unknown>, expectedRevision: number) => editAsOwner({ owner, actor: ledgerActor, lifecycleUid: ledgerUid },
      { operationId: randomBytes(16).toString("hex"), expectedRevision, ...body });
    let fileRevision = granted.revision + 1;
    check("a dedicated file read needs both rights", (await fetch("fetch-begin")).error?.code === "permission-denied");
    const fileGrant = await edit({ kind: "add", rights: [{ kind: "capability", capability: "artifacts-read" }], expiresAt: Date.now() + 60_000 }, fileRevision);
    check("a file right alone cannot open a channel attachment", (await fetch("fetch-begin")).error?.code === "permission-denied");
    const channelGrant = await edit({ kind: "add", rights: [{ kind: "channel", action: "read", channel }], expiresAt: Date.now() + 60_000 }, fileGrant.revision);
    const fileCid = fileSession.nc.info?.client_id;
    const started = await fetch("fetch-begin"), bytesReply = await fetch("fetch-chunk");
    const firstChunk = bytesReply as { data?: { data: string; complete: boolean } };
    const firstBytes = Buffer.from(firstChunk.data?.data ?? "", "base64");
    const nextOffset = firstBytes.length;
    check("the same callout connection opens the file and gets its first chunk", started.ok && bytesReply.ok &&
      firstChunk.data?.complete === false && nextOffset > 0 && firstBytes.equals(fileBytes.subarray(0, nextOffset)));
    const viaClient = await fetchArtifact(ledgerReader, file.digest, channel);
    check("the public file client opens the full file on its existing admitted connection", Buffer.from(viaClient.bytes).equals(fileBytes) &&
      ledgerReader.nativeConnections()[0]?.cid === ledgerConnection.cid);
    const forbiddenSubjects = [
      epRequestSubject(a.space, { endpoint: ARTIFACTS_ENDPOINT, command: "fetch-begin", route: { mode: "one" }, caller: fileCaller, nonce: mintLifecycleUid() }),
      epRequestSubject(a.space, { endpoint: ARTIFACTS_ENDPOINT, command: "live-fetch-begin", route: { mode: "one" }, caller: { ...fileCaller, uid: mintLifecycleUid() }, nonce: mintLifecycleUid() }),
      epRequestSubject(`${a.space}-foreign`, { endpoint: ARTIFACTS_ENDPOINT, command: "live-fetch-begin", route: { mode: "one" }, caller: fileCaller, nonce: mintLifecycleUid() }),
    ];
    check("native, foreign lifecycle, foreign space and neighboring channel stay denied", await brokerRefuses(fileSession.nc, forbiddenSubjects) &&
      (await fetch("fetch-begin", "work.neighbour")).error?.code === "permission-denied");
    fileDown = true;
    check("unreachable file authority releases no chunk", (await fetch("fetch-chunk", channel, nextOffset)).error?.code === "unavailable");
    fileDown = false;
    let readChecks = 0;
    fileRevision = channelGrant.revision;
    beforeFileAccess = async () => {
      if (++readChecks === 2) fileRevision = (await edit({ kind: "remove", grantId: channelGrant.grantId }, fileRevision)).revision;
    };
    const withheld = await fetch("fetch-chunk", channel, nextOffset);
    beforeFileAccess = undefined;
    check("a chunk waiting at the reply check releases no bytes after the channel is removed", readChecks === 2 && withheld.error?.code === "permission-denied");
    const restoredFileChannel = await edit({ kind: "add", rights: [{ kind: "channel", action: "read", channel }], expiresAt: Date.now() + 60_000 }, fileRevision);
    const removed = await edit({ kind: "remove", grantId: fileGrant.grantId }, restoredFileChannel.revision);
    check("revocation stops the next chunk on the original connection", (await fetch("fetch-chunk", channel, nextOffset)).error?.code === "permission-denied" &&
      fileSession.nc.info?.client_id === fileCid && fileCaller.uid === ledgerUid);
    fileRevision = (await edit({ kind: "remove", grantId: restoredFileChannel.grantId }, removed.revision)).revision;
    fileRevision = await exerciseLiveFileWrites({ check, edit, revision: fileRevision, channel, caller: fileCaller,
      hold: hook => { beforeFileAccess = hook; },
      call: async (command, args) => (await epCall(fileSession.nc, a.space, { mode: "one" }, { endpoint: ARTIFACTS_ENDPOINT,
        command: `live-${command}`, contract: ARTIFACTS_CONTRACTS[command]!, caller: fileCaller, args },
        { deadlineMs: 8_000, currentEpoch: iid => iid === active.responder.instanceId ? active.responder.epoch : -1 })).reply,
      publish: async part => {
        const msg = await ledgerReader.multicastWithAck("test file", { channel, parts: [{ kind: "artifact", ...part }] });
        return msg.seq;
      },
      publishForeign: async part => (await writer.multicastWithAck("other sender", { channel, parts: [{ kind: "artifact", ...part }] })).seq,
      peer: writerTarget,
      connectionId: () => fileSession.nc.info?.client_id,
    });
    fileRevision = await exerciseStreamedFileGuards({ check, edit, revision: fileRevision, streamGuards,
      hold: hook => { beforeFileAccess = hook; },
      call: async (command, args) => (await epCall(fileSession.nc, a.space, { mode: "one" }, { endpoint: ARTIFACTS_ENDPOINT,
        command: `live-${command}`, contract: ARTIFACTS_CONTRACTS[command]!, caller: fileCaller, args },
        { deadlineMs: 8_000, currentEpoch: iid => iid === active.responder.instanceId ? active.responder.epoch : -1 })).reply,
      anotherUpload: async () => (await putArtifact(writer, randomBytes(256), { name: "control.bin", mediaType: "application/octet-stream" })).size === 256,
    });
    await fileSession.nc.close();
    const baseReadBeforeCut = (await service!.liveRights!.readLiveChannel(governed, "read", "retained.base")).decision;
    await service!.liveRights!.edit(governed, reviewer, { kind: "restrict", operationId: "c".repeat(32), expectedRevision: fileRevision,
      rights: [{ kind: "channel", action: "read", channel: "retained.base" }] });
    const retained = await validateRetainedManagedAgent({ store: a.store, dir: a.stateDir, ...governed, actorToken: ledgerToken, sentinelCreds: a.sentinelCreds });
    await ledgerReader.stop();
    const exp = decodeJwt(ledgerBearer).exp!;
    await wait(Math.max(0, exp * 1_000 - Date.now() + 100));
    const reconnected = newLedgerReader(await exchange({ owner, actor: ledgerActor, actorToken: ledgerToken }));
    try {
      await reconnected.start();
      check("a new sign-in after the original credential expires still sees the narrowed channel right",
        baseReadBeforeCut === "allowed" && retained.lifecycleUid === ledgerUid && !retained.allowSubscribe.includes("retained.base") &&
        (await service!.liveRights!.current(governed)).restrictions.some(row => row.rights.some(right => right.kind === "channel" && right.channel === "retained.base")) &&
        /does not permit/.test(await refusal(reconnected.readHistory("retained.base"))) &&
        reconnected.nativeConnections()[0]?.cid !== ledgerConnection.cid && reconnected.serviceRailCaller().uid === ledgerUid);
    } finally { await reconnected.stop(); }
    check("registering channel delivery does not disconnect the file service", (await call(early, ARTIFACTS_LIST_COMMAND, { channel })).ok);
    const seeded = await writer.multicast("retained before join", { channel });
    const deniedBefore = await refusal(reader.readHistory(channel));
    check("a mediated reader without a channel right is refused", /does not permit/.test(deniedBefore), deniedBefore);
    liveAccess.add(`${readerUid}.${channel}`);
    const history = await reader.readHistory(channel);
    check("a grant on a connected session opens its retained history", history.items.some(item => item.id === seeded.id), history);
    check("a neighbouring channel stays refused", /does not permit/.test(await refusal(reader.readHistory("work.neighbour"))));
    const fetchMissing = () => reader.invokeService(ARTIFACTS_ENDPOINT, ARTIFACTS_FETCH_BEGIN_COMMAND,
      { channel, digest: `sha256:${"a".repeat(64)}` }).then(({ reply }) => reply.error?.code);
    check("a mediated file read with current channel access reaches the normal file lookup", await fetchMissing() === "not-found");
    check("the old channel history op is not a reading route even with a current right",
      !(await reader.requestControl("delivery", { op: "readHistory", args: { channel } })).ok);
    check("a reader with no native channel grant joins on the delivery rail", (await reader.joinChannel(channel)).joined);
    const oldMembership = await joinLiveChannel(reader, channel);
    let turns = 0;
    let holdTurn!: () => void;
    let resumed!: () => void;
    let enterTurn!: () => void;
    const heldTurn = new Promise<void>(resolve => { resumed = resolve; });
    const turnStarted = new Promise<void>(resolve => { enterTurn = resolve; });
    const turnGate = new Promise<void>(resolve => { holdTurn = resolve; });
    const received: string[] = [];
    reader.on("message", (msg, delivery) => {
      received.push(msg.id);
      if (turns++ === 0) { enterTurn(); void turnGate.then(() => { delivery.ack(); resumed(); }); }
      else delivery.ack();
    });
    const post = await writer.multicast("start a turn", { channel });
    await withTimeout(turnStarted);
    const alreadyQueued = await writer.multicast("queued before removal", { channel });
    liveAccess.delete(`${readerUid}.${channel}`);
    readCut++;
    const queued = await writer.multicast("queued through removal", { channel });
    check("the next history call is refused after removal", /does not permit/.test(await refusal(reader.readHistory(channel))));
    check("removing the channel right stops the old file op before it looks up the file", await fetchMissing() === "permission-denied");
    holdTurn();
    await withTimeout(heldTurn);
    check("the in-flight handler finishes once after the cut", turns === 1 && received[0] === post.id, received);
    await wait(1_100);
    check("the pump sends no queued bytes after removal", !received.includes(queued.id) && !received.includes(alreadyQueued.id), received);
    check("a stopped membership cannot be used through legacy durable join or history", !(await reader.requestControl("delivery", { op: "durableJoin", args: { channel } })).ok &&
      !(await reader.requestControl("delivery", { op: "readHistory", args: { channel } })).ok);
    liveAccess.add(`${readerUid}.${channel}`);
    check("restoration cannot reopen the old membership generation", /join the channel again/.test(await refusal(readLiveChannelPage(reader, channel, {
      after: oldMembership.cursor, generation: oldMembership.generation,
    }))));
    const restoredHistory = await reader.readHistory(channel);
    check("queued and gap posts appear only in authorized history after restoration", [queued.id, alreadyQueued.id].every(id =>
      restoredHistory.items.some(item => item.id === id) && !received.includes(id)), received);
    check("the old join ended and a fresh membership starts after the gap", (await reader.joinChannel(channel)).joined);
    const latest = await writer.multicast("arrives after restoration", { channel });
    for (let attempts = 0; attempts < 120 && !received.includes(latest.id); attempts++) await wait(50);
    check("the fresh membership delivers the new post once and no old copies", received.filter(id => id === latest.id).length === 1 &&
      !received.includes(queued.id) && !received.includes(alreadyQueued.id), received);
    const after = reader.nativeConnections()[0];
    check("grant, removal and restoration preserve the broker connection and lifecycle", after?.cid === binding.cid && after?.serverId === binding.serverId &&
      resolvedLifecycles.size === 1 && resolvedLifecycles.has(readerUid));

    const own = await readOwnLiveRights(reader);
    check("the existing list row returns own rights only and strips approval data", typeof own === "object" && own.scope.join() === "spawn" &&
      own.ownAsks[0]?.id === "pending-own" && !Object.hasOwn(own.ownAsks[0], "approver"), own);
    const old = rightsReads;
    const watching = readOwnLiveRights(reader, { afterRevision: revision, waitMs: 3000 });
    for (let attempts = 0; attempts < 50 && rightsReads === old; attempts++) await wait(20);
    revision++;
    const changed = await watching;
    check("a waiting list call returns the next committed revision on the same connection", typeof changed === "object" && changed.revision === revision &&
      reader.nativeConnections()[0]?.cid === binding.cid, changed);
    const unchanged = await readOwnLiveRights(reader, { afterRevision: revision, waitMs: 100 });
    check("a wait timeout returns the same revision", typeof unchanged === "object" && unchanged.revision === revision, unchanged);
    const readCount = rightsReads;
    const replaced = readOwnLiveRights(reader, { afterRevision: revision, waitMs: 5000 });
    for (let attempts = 0; attempts < 50 && rightsReads === readCount; attempts++) await wait(20);
    const replacement = await readOwnLiveRights(reader);
    check("a second question ends the one open question for its lifecycle", await replaced === "unavailable" && typeof replacement === "object", replacement);
    rightsReaders.delete(binding.cid);
    const vanished = await refusal(readOwnLiveRights(reader));
    check("an unattributed lifecycle cannot read any rights", /does not permit/.test(vanished), vanished);
    rightsReaders.set(binding.cid, { owner, actor: "reader", lifecycleUid: readerUid });
    const legacy = await resolveService(early.nc, a.space, LIVE_CHANNEL_ENDPOINT, early.caller, { deadlineMs: 10_000 });
    if (!askProof) {
      const askRefusal = await refusal(invokeCommand(early.nc, a.space, legacy, LIVE_RIGHTS_ASK_COMMAND, { rights: [{ kind: "capability", capability: "spawn" }] }, {}));
      check("default Delivery describe omits ask-right and a call is refused", !legacy.commands.has(LIVE_RIGHTS_ASK_COMMAND) && /is not in delivery's visible surface/.test(askRefusal), askRefusal);
    }
    rightsReaders.set(early.nc.info!.client_id!, { owner, actor: "early", lifecycleUid: early.caller.uid });
    const legacyReply = (await invokeCommand(early.nc, a.space, legacy, "list", { rights: {} }, { deadlineMs: 10_000 })).reply;
    const legacyView = legacyReply.data as { rights?: { ownAsks?: unknown[]; scope?: string[] } } | undefined;
    check("an already connected legacy caller can ask its own view with the baseline row", legacyReply.ok && legacyView?.rights?.ownAsks?.length === 0 && legacyView.rights.scope?.length === 0, legacyReply);

    const blockedPost = await refusal(reader.multicast("unapproved", { channel }));
    check("the scoped broker post request grants no channel post by itself", /does not permit/.test(blockedPost), blockedPost);
    livePosts.add(`${readerUid}.${channel}`);
    const posted = await reader.multicastWithAck("approved", { channel });
    const receivedPost = (await reader.readHistory(channel)).items.find(item => item.id === posted.msg.id);
    check("delivery persists the exact broker-attributed sender", posted.seq > 0 && receivedPost?.from.id === `${owner}.reader`, receivedPost);
    check("a post right does not reach a neighbour or a reserved channel", /does not permit/.test(await refusal(reader.multicast("neighbour", { channel: "work.neighbour" }))) &&
      /does not support live rights/.test(await refusal(reader.multicast("events", { channel: `events.${owner}.reader` }))));
    const id = mintLifecycleUid(), content = JSON.stringify({ parts: [{ kind: "text", text: "duplicate" }] });
    const callPost = () => reader.invokeService(LIVE_CHANNEL_ENDPOINT, "post", { channel, id, content });
    const firstPost = (await callPost()).reply, duplicatePost = (await callPost()).reply;
    const firstData = firstPost.data as { sequence?: number; duplicate?: boolean } | undefined;
    const duplicateData = duplicatePost.data as typeof firstData;
    check("retrying a post id stores one copy", firstPost.ok && duplicatePost.ok && firstData?.duplicate === false &&
      duplicateData?.duplicate === true && duplicateData.sequence === firstData.sequence && (await reader.readHistory(channel)).items.filter(item => item.id === id).length === 1);

    let arrive!: () => void, release!: () => void;
    const arrived = new Promise<void>(resolve => { arrive = resolve; });
    const released = new Promise<void>(resolve => { release = resolve; });
    holdPostCheck = async () => { arrive(); await released; };
    const raced = refusal(reader.multicast("revoked before publish", { channel }));
    try { await withTimeout(arrived); livePosts.delete(`${readerUid}.${channel}`); }
    finally { holdPostCheck = undefined; release(); }
    check("a post waiting at the check does not publish after removal", /does not permit/.test(await raced) &&
      !(await reader.readHistory(channel)).items.some(item => item.parts.some(part => part.kind === "text" && part.text === "revoked before publish")));
    const revokedPost = await refusal(reader.multicast("revoked", { channel }));
    check("removal stops the next post on the original connection", /does not permit/.test(revokedPost) && reader.nativeConnections()[0]?.cid === binding.cid);
    unreadablePost = true;
    const unclear = await refusal(reader.multicast("unknown right", { channel }));
    unreadablePost = false;
    check("unreadable posting authority does not publish", /could not be verified/.test(unclear) &&
      !(await reader.readHistory(channel)).items.some(item => item.parts.some(part => part.kind === "text" && part.text === "unknown right")));

    const raw = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(readerCreds)) });
    try {
      const subject = chatSubject(a.space, "*", "*", channel);
      const reservedPost = mediatedChatSubject(a.space, owner, "reader", channel);
      const originalPost = chatSubject(a.space, owner, "reader", channel);
      const refusedSubjects = new Set<string>();
      const historyFetch = `$JS.API.CONSUMER.MSG.NEXT.${chatStream(a.space)}.${chatHistDurable(owner, "reader", readerUid)}`;
      const askSubject = `${spacePrefix(a.space)}.ep.one.delivery.ask-right.${owner}.reader.${readerUid}.${mintLifecycleUid()}`;
      const expectedSubjects = [subject, reservedPost, originalPost, historyFetch, ...(!askProof ? [askSubject] : [])];
      const seenRefusal = (async () => {
        for await (const event of raw.status()) {
          if (event.type === "error") for (const candidate of expectedSubjects) if (event.error.message.includes(candidate)) refusedSubjects.add(candidate);
          if (refusedSubjects.size === expectedSubjects.length) break;
        }
      })();
      raw.subscribe(subject);
      raw.publish(reservedPost, enc(JSON.stringify({ ...posted.msg, id: "raw-reserved" })));
      raw.publish(originalPost, enc(JSON.stringify({ ...posted.msg, id: "raw-native" })));
      raw.publish(historyFetch);
      if (!askProof) raw.publish(askSubject, enc("{}"));
      await raw.flush();
      await withTimeout(seenRefusal);
      check("the broker refuses native channel subscriptions even to an originally granted channel", refusedSubjects.has(subject));
      check("the broker refuses a mediated agent's publish to both the native and service-only rails", refusedSubjects.has(reservedPost) && refusedSubjects.has(originalPost));
      check("the broker refuses a raw history pull on the mediated lifecycle's own consumer name", refusedSubjects.has(historyFetch));
      if (!askProof) check("a stock agent cannot ask while its exact ask row is off", refusedSubjects.has(askSubject));
    } finally { await raw.close(); }
    const rawWriter = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(writerCreds)) });
    try {
      const own = writer.card.id;
      const fake = { ...posted.msg, id: "native-marked", from: { id: own, name: "writer" } };
      rawWriter.publish(chatSubject(a.space, writer.card.owner!, writer.card.actor!, channel), enc(JSON.stringify(fake)));
      await rawWriter.flush();
      check("a marked post on the ordinary native rail is not trusted", !(await reader.readHistory(channel)).items.some(item => item.id === fake.id));
    } finally { await rawWriter.close(); }
    await reader.leaveChannel(channel);
    let joinChecks = 0;
    let joinIsWaiting!: () => void;
    let releaseJoin!: () => void;
    const joinWaiting = new Promise<void>(resolve => { joinIsWaiting = resolve; });
    const joinRelease = new Promise<void>(resolve => { releaseJoin = resolve; });
    holdReadCheck = async () => { if (++joinChecks === 2) { joinIsWaiting(); await joinRelease; } };
    const delayedJoin = refusal(reader.joinChannel(channel));
    try { await withTimeout(joinWaiting); endedFixture = true; }
    finally { holdReadCheck = undefined; releaseJoin(); }
    const joinDenied = await delayedJoin;
    check("a join held at its final read check creates no membership after retirement", /does not permit/.test(joinDenied) &&
      !reader.joinedChannels().includes(channel));
    endedFixture = false;

    const signedUid = mintLifecycleUid(), signedActor = "signedreader", signedTarget = { space: a.space, owner, actor: signedActor, lifecycleUid: signedUid };
    const signedToken = newActorToken(), parent = captureGrantOccurrence(a.stateDir, { owner, actor: "cli", uid: cli.lifecycleUid! })!;
    const ceiling = { scope: [], allowSubscribe: [keptChannel], allowPublish: [] };
    withManagedGrantTransaction(a.stateDir, tx => {
      tx.grantManaged({ ...signedTarget, ...ceiling, parent: `${owner}.cli`, tokenHash: signedToken.tokenHash,
      custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }, false, { v: 1, space: a.space,
      child: { owner, actor: signedActor, lifecycleUid: signedUid }, grantOccurrence: "a".repeat(32),
      parent: { ...parent, generation: "a".repeat(32) }, occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling }, "service-checked");
      recordServiceCheckedEnrollment(a.stateDir, signedTarget);
    });
    await provisionAgentDurables(provisioner, signedTarget, { subscribe: [], allowSubscribe: [keptChannel] });
    canAdmit = true;
    const retainedInput = { store: a.store, dir: a.stateDir, ...signedTarget, actorToken: signedToken.actorToken, sentinelCreds: a.sentinelCreds };
    const openSigned = async () => {
      const endpoint = new CotalEndpoint({ space: a.space, servers: fx.servers, sentinelCreds: a.sentinelCreds, issuedUserAuthority: true,
        bearer: await exchange({ owner, actor: signedActor, actorToken: signedToken.actorToken }), lifecycleUid: signedUid,
        mediatedChannels: true, card: { owner, actor: signedActor, name: signedActor, kind: "agent" }, consume: false, registerPresence: false, watchPresence: false });
      endpoint.on("error", error => console.error(`signed reader fixture: ${String(error)}`));
      return endpoint;
    };
    const signed = await openSigned();
    try {
      await signed.start();
      const signedConnection = signed.nativeConnections()[0]!;
      const proof = await service!.liveRights!.resolveLiveRightsCaller({ owner, actor: signedActor, ...signedConnection, mediatedChannels: true });
      check("the stock callout records the exact admitted mediated connection", proof.lifecycleUid === signedUid);
      if (nativeNotice) {
        const notice = await access({ owner, actor: signedActor, actorToken: signedToken.actorToken, lifecycleUid: signedUid,
          allowSubscribe: [keptChannel], allowPublish: [] });
        check("a mediated connection cannot also request standing channel access", notice.status === 404 &&
          (await notice.json()).error === "Channel access notice is unsupported.");
      }
      const denied = await refusal(signed.readHistory(channel));
      check("the stock ledger refuses a right absent at sign-in", /does not permit/.test(denied), denied);
      const person = { kind: "person" as const, owner, actor: "cli", lifecycleUid: cli.lifecycleUid! };
      const receivedKept: string[] = [];
      signed.on("message", (msg, delivery) => { if (msg.channel === keptChannel) receivedKept.push(msg.id); delivery.ack(); });
      await signed.joinChannel(keptChannel);
      const beforeEdit = await writer.multicast("before the channel addition", { channel: keptChannel });
      const edit = await service!.liveRights!.edit(signedTarget, person, { kind: "add", operationId: "2".repeat(32), expectedRevision: 0,
        rights: [{ kind: "channel", action: "read", channel }, { kind: "channel", action: "post", channel }], expiresAt: Date.now() + 60_000 });
      const added = await signed.readHistory(channel);
      check("the hosted authority grant opens history during the same signed-in session", added.items.some(item => item.id === seeded.id));
      const signedPost = await signed.multicastWithAck("signed and granted", { channel });
      check("the hosted authority grant opens a sender-attributed post on the same connection", signedPost.seq > 0 && signedPost.msg.from.id === `${owner}.${signedActor}`);
      const signedMembership = await joinLiveChannel(signed, channel);
      const duringEdit = await writer.multicast("while the added channel is readable", { channel: keptChannel });
      serveLiveChannels = false;
      const cut = await service!.liveRights!.edit(signedTarget, person, { kind: "remove", grantId: edit.grantId!, operationId: "3".repeat(32), expectedRevision: edit.revision });
      serveLiveChannels = true;
      const narrowed = await refusal(signed.readHistory(channel));
      check("the hosted authority removes history at the next call without reconnect", /does not permit/.test(narrowed) &&
        signedConnection.cid === signed.nativeConnections()[0]?.cid);
      const noPost = await refusal(signed.multicast("signed and revoked", { channel }));
      check("the hosted authority removes posting at the next call without reconnect", /does not permit/.test(noPost) && signedConnection.cid === signed.nativeConnections()[0]?.cid);
      const afterEdit = await writer.multicast("after the channel removal", { channel: keptChannel });
      const history = (await signed.readHistory(keptChannel)).items;
      for (let attempt = 0; attempt < 120 && !receivedKept.includes(afterEdit.id); attempt++) await wait(50);
      check("channel edits preserve the retained channel's messages and the signed-in connection",
        [beforeEdit, duringEdit, afterEdit].every(message => history.filter(item => item.id === message.id).length === 1) &&
        [beforeEdit, duringEdit, afterEdit].every(message => receivedKept.filter(id => id === message.id).length === 1) &&
        signedConnection.cid === signed.nativeConnections()[0]?.cid && signed.serviceRailCaller().uid === signedUid);
      const between = await writer.multicast("between explicit rights revisions", { channel });
      const readRight = [{ kind: "channel", action: "read", channel }] as const;
      const shortGrant = await service!.liveRights!.edit(signedTarget, person, { kind: "add", operationId: "4".repeat(32), expectedRevision: cut.revision,
        rights: [...readRight], expiresAt: Date.now() + 2_500 });
      const stale = await refusal(readLiveChannelPage(signed, channel, { after: signedMembership.cursor, generation: signedMembership.generation }));
      check("a cut while mediation is unavailable still ends the original membership on regrant", /join the channel again/.test(stale) &&
         (await signed.readHistory(channel)).items.some(item => item.id === between.id) && signed.nativeConnections()[0]?.cid === signedConnection.cid);
      const beforeExpiry = await joinLiveChannel(signed, channel);
      await new Promise(resolve => setTimeout(resolve, 2_500));
      await writer.multicastWithAck("written while the signed reader had no grant", { channel });
      await service!.liveRights!.edit(signedTarget, person, { kind: "add", operationId: "5".repeat(32), expectedRevision: shortGrant.revision,
        rights: [...readRight], expiresAt: Date.now() + 60_000 });
      const expiredCursor = await refusal(readLiveChannelPage(signed, channel, { after: beforeExpiry.cursor, generation: beforeExpiry.generation }));
      const afterExpiry = await joinLiveChannel(signed, channel);
      check("an unpolled expiry followed by a regrant ends the old membership", /join the channel again/.test(expiredCursor) &&
        afterExpiry.generation !== beforeExpiry.generation && afterExpiry.cursor > beforeExpiry.cursor);
      const stopAt = await service!.liveRights!.current(signedTarget);
      const restartRights = [{ kind: "channel", action: "read", channel }, { kind: "channel", action: "post", channel }] as const;
      const durableGrant = await service!.liveRights!.edit(signedTarget, person, { kind: "add", operationId: "6".repeat(32),
        expectedRevision: stopAt.revision, rights: [...restartRights], expiresAt: Date.now() + 60_000 });
      await signed.stop();
      const standing = await validateRetainedManagedAgent(retainedInput);
      const reopened = await openSigned();
      try {
        await reopened.start();
        check("a fresh mediated sign-in on the retained lifecycle keeps live read and post out of the standing ACL",
          reopened.serviceRailCaller().uid === signedUid && reopened.nativeConnections()[0]?.cid !== signedConnection.cid &&
          !standing.allowSubscribe.includes(channel) && !standing.allowPublish.includes(channel) &&
          (await reopened.readHistory(channel)).items.some(item => item.id === seeded.id) &&
          (await reopened.multicastWithAck("retained live post", { channel })).seq > 0);
      } finally { await reopened.stop(); }
      const withoutPost = await service!.liveRights!.edit(signedTarget, person, { kind: "remove", operationId: "7".repeat(32),
        expectedRevision: durableGrant.revision, grantId: durableGrant.grantId! });
      const expiresAt = Date.now() + 1_000;
      await service!.liveRights!.edit(signedTarget, person, { kind: "add", operationId: "8".repeat(32),
        expectedRevision: withoutPost.revision, rights: [restartRights[1]], expiresAt });
      await wait(Math.max(0, expiresAt - Date.now() + 50));
      const afterStoppedExpiry = await openSigned();
      try {
        await afterStoppedExpiry.start();
        check("a temporary live post right that expires while stopped is gone after sign-in",
          afterStoppedExpiry.serviceRailCaller().uid === signedUid && /does not permit/.test(await refusal(afterStoppedExpiry.multicast("expired retained post", { channel }))));
      } finally { await afterStoppedExpiry.stop(); }
      canAdmit = false;
      check("a mediated profile remains mediated while its current decision is unavailable",
        await liveChannelAuthority(service!.liveRights!).channelProfile(signedTarget) === "mediated" &&
        (await service!.liveRights!.readLiveChannel(signedTarget, "read", channel)).decision === "unavailable");
    } finally { await signed.stop(); }
    if (nativeBaseline || nativeNotice) {
      const target = { owner, actor: "native_post", lifecycleUid: mintLifecycleUid() };
      const { actorToken, tokenHash } = newActorToken();
      const standing = { scope: nativeNotice ? [ARTIFACTS_CAPABILITY] : [], allowSubscribe: [], allowPublish: [channel] };
      withManagedGrantTransaction(a.stateDir, tx => tx.grantManaged({ ...target, ...standing, parent: `${owner}.cli`, tokenHash,
        custody: { kind: "remote-manager", instanceId: mintLifecycleUid() } }, false, { v: 1, space: a.space,
        child: target, grantOccurrence: randomBytes(16).toString("hex"), parent: { ...parent, generation: "a".repeat(32) },
        occurrence: { kind: "issued-spawn", subject: "fixture" }, ceiling: standing }));
      let cut = narrowAttestedManagedChild(a.stateDir, target, findManagedActor(a.stateDir, owner, target.actor)!, { allowPublish: [] });
      await provisionLateInbox(target);
      if (nativeNotice) {
        const proof = { ...target, actorToken, allowSubscribe: [], allowPublish: [] };
        const bearer = await exchange({ owner, actor: target.actor, actorToken });
        const connected = await dial(target.actor, target.lifecycleUid, bearer);
        const binding = { serverId: connected.nc.info!.server_id!, cid: connected.nc.info!.client_id! };
        const listing = await registryListingCaller(connected.nc, a.space, connected.caller, { connId: connected.connectionName, exp: decodeJwt(bearer).exp });
        if (!listing) throw new Error("The native connector has no admission listing");
        const admissionProof = { ...target, actorToken, ...binding, generation: listing.generation };
        const denied = await refusal(service!.liveRights!.resolveLiveRightsCaller({ owner, actor: target.actor, ...binding, mediatedChannels: true }));
        check("a native connection cannot use the mediated channel route", await service!.liveRights!.channelProfile({ ...target, space: a.space }) === "native" &&
          denied === "This connection is not admitted for the current lifecycle.");
        const contract = JSON.parse(readFileSync(new URL("../openapi.json", import.meta.url), "utf8").replaceAll("#/components/schemas/", "#/definitions/"));
        const success = (path: string) => validator({ $schema: "http://json-schema.org/draft-07/schema#",
          ...contract.paths[path].post.responses[200].content["application/json"].schema, definitions: contract.components.schemas }, { allowUnusedKeywords: true });
        const admitted = await access(admissionProof, "/admitted");
        check("the admitted native connection returns the documented permissions", admitted.status === 200 &&
          success("/exchange/access/admitted")(await admitted.json()));
        check("a wrong actor secret gets no notice", (await access({ ...proof, actorToken: "wrong" })).status === 401);
        standingChannelAccess = false;
        check("a host that cannot establish standing policy answers unsupported", (await access(proof)).status === 404);
        standingChannelAccess = true;
        const noChange = await access(proof);
        check("an unchanged native grant produces an empty wait reply", noChange.status === 204 && await noChange.text() === "");
        standingChannelAccess = "unreadable";
        const unavailableAdmission = await access(admissionProof, "/admitted");
        check("a failed policy read on the admission route is retryable", unavailableAdmission.status === 503 &&
          unavailableAdmission.headers.get("retry-after") === "30" && !("publish" in await unavailableAdmission.json()));
        standingChannelAccess = "unreadable";
        const unavailableNotice = await access(proof);
        check("a failed policy read on the notice route is retryable", unavailableNotice.status === 503 &&
          unavailableNotice.headers.get("retry-after") === "30" && !("revision" in await unavailableNotice.json()));
        const restored = restoreAttestedManagedChannels(a.stateDir, target, cut, { allowPublish: [channel] }, false);
        const changed = await access(proof);
        const revision = await changed.json();
        check("the same native connection gets a revision-only addition notice after the policy read recovers", changed.status === 200 && success("/exchange/access")(revision) &&
          JSON.stringify(revision) === JSON.stringify({ revision: restored.restrictionRevision }) && !connected.nc.isClosed() &&
          connected.dropped() === 0 && connected.nc.info?.server_id === binding.serverId && connected.nc.info?.client_id === binding.cid, revision);
        cut = narrowAttestedManagedChild(a.stateDir, target, restored, { allowPublish: [] });
        const withdrawn = await access(proof);
        check("withdrawing that addition before a refresh leaves nothing to adopt", withdrawn.status === 204 && await withdrawn.text() === "");
        await connected.nc.close();
      }
      if (nativeBaseline) await proveNativePostBaseline({ target, space: a.space, servers: fx.servers, channel, check, sentinelCreds: a.sentinelCreds,
        bearer: () => exchange({ owner, actor: target.actor, actorToken }),
        edit: () => signedOwnerRequest("edit", { target, edit: { kind: "add", operationId: randomBytes(16).toString("hex"), expectedRevision: 0,
          rights: [{ kind: "channel", action: "post", channel }], expiresAt: Date.now() + 60_000 } }),
        restore: () => restoreAttestedManagedChannels(a.stateDir, target, cut, { allowPublish: [channel] }, false) });
      if (nativeNotice) {
        if (nativeBaseline) cut = narrowAttestedManagedChild(a.stateDir, target, findManagedActor(a.stateDir, owner, target.actor)!, { allowPublish: [] });
        nativeRefreshTarget = target;
        const inboxCreds = await mintCreds(a.auth, newIdentity(), "provisioner");
        const inboxWire = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(inboxCreds)),
          inboxPrefix: `_INBOX_${idFromCreds(inboxCreds)}`, maxReconnectAttempts: 0 });
        conns.push(inboxWire);
        const inboxBroker = await jetstreamManager(inboxWire, { checkAPI: false });
        const inboxStream = dmStream(a.space);
        const inboxName = dmDurable(owner, target.actor, target.lifecycleUid);
        await inboxBroker.consumers.update(inboxStream, inboxName, { ack_wait: 30_000_000_000 });
        const tokenFile = join(fx.dir, "native-post-proof.token");
        const counter = join(fx.dir, "native-post-bearer-starts");
        writeFileSync(tokenFile, actorToken, { mode: 0o600 });
        const entry = new URL("./_agent-bearer-entry.ts", import.meta.url);
        const nativeInvokeRequests: { cid: number; waitMs?: number }[] = [];
        for (const route of ["one", "inst"] as const) for (const issued of [false, true]) {
          const filter = epRequestObservationFilter(a.space, { route, endpoint: LIVE_CHANNEL_ENDPOINT, command: "list", issued });
          inside.subscribe(filter, { callback: (error, msg) => {
            if (error) return;
            const publisher = statedPublisherConnection(msg.headers, a.accountPublicKey);
            const parsed = parseEpSubject(msg.subject);
            if (publisher?.principal !== `${owner}.${target.actor}` || parsed?.plane !== "request" || parsed.caller.uid !== target.lifecycleUid) return;
            const { args } = msg.json<{ args?: { rights?: { waitMs?: number } } }>();
            nativeInvokeRequests.push({ cid: publisher.cid, waitMs: args?.rights?.waitMs });
          } });
        }
        await inside.flush();
        await proveNativePostRefresh({ target, space: a.space, servers: fx.servers, channel, check, peer: writer,
          sentinelCreds: a.sentinelCreds, bearer: () => exchange({ owner, actor: target.actor, actorToken }),
          bearerStarts: () => readFileSync(counter, "utf8").trim().split("\n").length,
          dmConsumer: () => inboxBroker.consumers.info(inboxStream, inboxName),
          watching: cid => nativeInvokeRequests.some(call => call.cid === cid && (call.waitMs ?? 0) > 0),
          bearerCmd: [process.execPath, "--import", "tsx", entry.pathname, counter, "--exchange-url", service!.publicUrl!,
            "--space", a.space, "--owner", owner, "--actor", target.actor, "--token-file", tokenFile],
          holdInvoke(cid) {
            nativeInvokeCid = cid;
            let enter!: () => void;
            let release!: () => void;
            const entered = new Promise<void>(resolve => { enter = resolve; });
            const held = new Promise<void>(resolve => { release = resolve; });
            holdNativeInvoke = async () => { enter(); await held; };
            return { entered, release, calls: () => nativeInvokeRequests.filter(call => call.waitMs === 0).length };
          },
          restore: () => restoreAttestedManagedChannels(a.stateDir, target, cut, { allowPublish: [channel] }, false) });
        await inboxWire.close();
        nativeRefreshTarget = undefined;
        cut = narrowAttestedManagedChild(a.stateDir, target, findManagedActor(a.stateDir, owner, target.actor)!, { allowPublish: [] });
        const publishAuthInfo = (auth: AuthServiceHandle) => saveAuthServiceInfo(a.stateDir, { url: auth.url, cap: auth.cap, pid: process.pid });
        publishAuthInfo(service!);
        const localBearer = [process.execPath, "--import", "tsx", entry.pathname, counter, "--dir", a.stateDir,
          "--space", a.space, "--owner", owner, "--actor", target.actor, "--token-file", tokenFile];
        await proveChannelAccessRecovery({ target, space: a.space, servers: fx.servers, channel, check,
          sentinelCreds: a.sentinelCreds, bearer: () => exchange({ owner, actor: target.actor, actorToken }), bearerCmd: localBearer,
          bearerStarts: () => readFileSync(counter, "utf8").trim().split("\n").length,
          async restartAuth() {
            const old = service!;
            await old.close();
            service = await startFixtureAuth();
            check("10496: restarting the local auth host rotates its loopback capability", service.cap !== old.cap);
            publishAuthInfo(service);
          },
          restore: () => restoreAttestedManagedChannels(a.stateDir, target, cut, { allowPublish: [channel] }, false) });
        cut = narrowAttestedManagedChild(a.stateDir, target, findManagedActor(a.stateDir, owner, target.actor)!, { allowPublish: [] });
        let refuseAdmission = false;
        let withdrawal: (() => void) | undefined;
        let sentWidening = false;
        const upstream = service!.publicUrl!;
        const proxy = createServer((req, res) => {
          if (req.url === "/exchange/access/admitted" && refuseAdmission) {
            req.resume();
            res.writeHead(503, { "retry-after": "30" }).end();
            return;
          }
          void (async () => {
            const chunks: Buffer[] = [];
            for await (const chunk of req as AsyncIterable<Buffer>) chunks.push(chunk);
            if (req.url === "/exchange/access" && sentWidening && withdrawal) {
              withdrawal();
              withdrawal = undefined;
            }
            const answer = await globalThis.fetch(`${upstream}${req.url}`, { method: "POST", redirect: "error",
              headers: { "content-type": "application/json" }, body: Buffer.concat(chunks) });
            const text = await answer.text();
            if (req.url === "/exchange/access" && answer.status === 200 && withdrawal) sentWidening = true;
            res.writeHead(answer.status, { "content-type": "application/json" }).end(text);
          })().catch(() => { if (!res.headersSent) res.writeHead(502); res.end(); });
        });
        await new Promise<void>(resolve => proxy.listen(0, "127.0.0.1", resolve));
        try {
          const origin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
          const proxyFixture = { target, space: a.space, servers: fx.servers, channel, check,
            sentinelCreds: a.sentinelCreds, bearer: () => exchange({ owner, actor: target.actor, actorToken }),
            bearerCmd: [process.execPath, "--import", "tsx", entry.pathname, counter, "--exchange-url", origin,
              "--space", a.space, "--owner", owner, "--actor", target.actor, "--token-file", tokenFile] };
          let resolveWithdrawal!: () => void;
          const withdrawn = new Promise<void>(resolve => { resolveWithdrawal = resolve; });
          await proveWithdrawnChannelAccess({ ...proxyFixture,
            restore() {
              const restored = restoreAttestedManagedChannels(a.stateDir, target, cut, { allowPublish: [channel] }, false);
              withdrawal = () => {
                cut = narrowAttestedManagedChild(a.stateDir, target, restored, { allowPublish: [] });
                resolveWithdrawal();
              };
              return restored;
            },
            withdrawnDuringRecheck: () => withTimeout(withdrawn, 45_000),
          });
          await proveChannelAccessBackoff({ ...proxyFixture,
            refuseAdmission: () => { refuseAdmission = true; },
            restore: () => restoreAttestedManagedChannels(a.stateDir, target, cut, { allowPublish: [channel] }, false) });
        } finally {
          proxy.closeAllConnections();
          await new Promise<void>(resolve => proxy.close(() => resolve()));
        }
      }
    }
    if (askProof) {
      canAdmit = true;
      const target = { owner, actor: signedActor, lifecycleUid: signedUid };
      await proveClaudeAskRight({ ...target, dir: fx.dir, space: a.space, servers: fx.servers, channel, check,
        sentinelCreds: a.sentinelCreds, bearer: await exchange({ owner, actor: signedActor, actorToken: signedToken.actorToken }),
        review: () => ownerRequest("review", { target }),
        edit: (edit, revision) => editAsOwner(target, { ...edit, expectedRevision: revision, operationId: randomBytes(16).toString("hex") }),
        connections: async () => {
          const sweep = await observeAccountLivenessWithCreds({ servers: fx.servers, accountId: a.accountPublicKey, observerCreds: fileObserver,
            options: { settleMs: 35, maxWaitMs: 500 } });
          if (!sweep.sweepComplete) throw new Error("the broker census was incomplete");
          const rows = sweep.conns.filter(row => row.principal === `${owner}.${signedActor}`);
          for (const row of rows) await service!.liveRights!.resolveLiveRightsCaller({ owner, actor: signedActor, serverId: row.serverId, cid: row.cid, mediatedChannels: true })
            .then(proof => { if (proof.lifecycleUid !== signedUid) throw new Error("the Claude lifecycle changed"); });
          return rows.map(({ serverId, cid }) => ({ serverId, cid }));
        },
        unreadablePost: value => { unreadablePost = value; },
        beforeAttach: hook => { beforeClaudeAttach = hook; },
        fileChecks: () => claudeFileChecks,
        checkWrites: async markers => {
          liveAccess.add(`${readerUid}.${channel}`);
          const history = (await reader.readHistory(channel, { limit: 100 })).items.filter(item => item.from.id === `${owner}.${signedActor}`);
          const posts = (marker: string) => history.filter(item => item.parts.some(part => part.kind === "text" && part.text === marker));
          const filePart = posts(markers.file).flatMap(item => item.parts).find(part => part.kind === "artifact");
          const unconfirmed = posts(markers.unconfirmed).flatMap(item => item.parts).find(part => part.kind === "artifact");
          if (posts(markers.post).length !== 1 || posts(markers.file).length !== 1 || posts(markers.refusedPost).length || posts(markers.refusedFile).length ||
              posts(markers.unconfirmed).length !== 1 || unconfirmed?.kind !== "artifact" ||
              !/unknown digest/.test(await refusal(fetchArtifact(reader, unconfirmed.digest, channel))) ||
              filePart?.kind !== "artifact" || !(await fetchArtifact(reader, filePart.digest, channel)).bytes.length)
            throw new Error("unexpected retained posts or attachment from Claude");
        },
      });
    }
    if (rolloutProof) {
      const actor = "rollout_reader", lifecycleUid = mintLifecycleUid(), { actorToken, tokenHash } = newActorToken();
      const target = { owner, actor, lifecycleUid };
      withManagedGrantTransaction(a.stateDir, tx => {
        tx.grantManaged({ ...target, scope: [], allowSubscribe: rolloutChannels, allowPublish: [], tokenHash,
          custody: { kind: "foreground" } }, false, undefined, "service-checked");
        recordServiceCheckedEnrollment(a.stateDir, { space: a.space, ...target });
      });
      await provisionAgentDurables(provisioner, target, { subscribe: [], allowSubscribe: rolloutChannels });
      const bearer = await exchange({ owner, actor, actorToken });
      const endpoint = new CotalEndpoint({ servers: fx.servers, space: a.space, bearer, sentinelCreds: a.sentinelCreds, lifecycleUid,
        mediatedChannels: true, issuedUserAuthority: true, consume: false, registerPresence: false, watchPresence: false,
        card: { owner, actor, name: actor, kind: "agent" } });
      endpoint.on("error", error => console.error(`rollout reader: ${error.message}`));
      try {
        await endpoint.start();
        const probe = await dial(actor, lifecycleUid, bearer);
        try {
          await checkSessionEvents({ auth: a.auth, servers: fx.servers, endpoint, check,
            denied: (subjects, operation) => brokerRefuses(probe.nc, subjects, operation) });
        } finally { await probe.nc.close(); }
        await measureLiveReader(endpoint, writer, check, followProof);
        if (followProof) {
          const principal = { owner, actor: "rollout_native_reader" }, uid = mintLifecycleUid();
          const channels = [rolloutChannels.at(-1)!];
          await provisionAgentDurables(provisioner, { ...principal, lifecycleUid: uid }, { subscribe: channels, allowSubscribe: channels });
          const creds = await mintCreds(a.auth, newIdentity(), "agent", { principal, lifecycleUid: uid, allowSubscribe: channels });
          const native = new CotalEndpoint({ servers: fx.servers, space: a.space, creds, lifecycleUid: uid, channels, allowSubscribe: channels,
            consume: true, registerPresence: false, watchPresence: false, card: { ...principal, name: principal.actor, kind: "agent" } });
          native.on("error", error => console.error(`native timing reader: ${error.message}`));
          try { await native.start(); await measureNativeReader(native, writer, check); }
          finally { await native.stop(); }
        }
      } finally { await endpoint.stop(); }
    }
    if (wideningProof) {
      canAdmit = true;
      const target = { owner, actor: signedActor, lifecycleUid: signedUid };
      const right = (action: "read" | "post") => ({ kind: "channel", action, channel });
      const grant = async (action: "read" | "post") => {
        const { revision } = await ownerRequest<{ revision: number }>("review", { target });
        return editAsOwner(target, { kind: "add", operationId: randomBytes(16).toString("hex"), expectedRevision: revision,
          rights: [right(action)], expiresAt: Date.now() + 60_000 });
      };
      await grant("read");
      const stream = chatStream(a.space);
      const get = `$JS.API.STREAM.MSG.GET.${stream}`;
      const info = `$JS.API.STREAM.INFO.${stream}`;
      const inbox = "_INBOX_owner_post_proof";
      const auditCreds = await accountUserCreds(a.auth.account, "owner-post-proof", { pub: { allow: [get, info] }, sub: { allow: [`${inbox}.>`] } });
      const audit = await connect({ servers: fx.servers, authenticator: credsAuthenticator(enc(auditCreds)), inboxPrefix: inbox });
      try {
        const broker = await jetstreamManager(audit, { checkAPI: false });
        await proveOwnerPostWidening({ target, space: a.space, servers: fx.servers, channel, check, peer: writer,
          readFrontier: async () => (await broker.streams.info(stream)).state.last_seq,
          readStoredPost: async () => {
            const stored = await broker.streams.getMessage(stream, { last_by_subj: mediatedChatSubject(a.space, owner, signedActor, channel) });
            if (!stored) throw new Error("The broker did not retain the acknowledged owner post.");
            return { sequence: stored.seq, message: stored.json() };
          },
          sentinelCreds: a.sentinelCreds, bearer: () => exchange({ owner, actor: signedActor, actorToken: signedToken.actorToken }),
          grantPost: () => grant("post"), holdRead: hook => { holdSignedRead = hook; } });
      } finally { canAdmit = false; await audit.close(); }
    }
  } finally { await ledgerReader.stop(); await reader.stop(); await writer.stop(); }
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
  streamGuards.restore();
  for (const nc of conns) await nc.close().catch(() => {});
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

async function withTimeout<T>(work: Promise<T>, timeoutMs = 6_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("the expected delivery did not arrive")), timeoutMs);
    })]);
  } finally { clearTimeout(timer); }
}
