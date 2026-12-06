/** Loopback signed-in participant for the real installed update harness. No Manager is started. */
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type Server } from "node:http";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SignJWT, exportJWK, generateKeyPair } from "jose";
import { CotalEndpoint, SERVICE_AUTHORITY_MAX_BYTES, managerBucket, managerLeaseKey, mintCreds, mintLifecycleUid, nativeNkeySigner, newIdentity, provisionAgentDurables, setupSpaceStreams, standaloneConnectOpts, type AuthProvider, type ManagerLeaseInfo } from "@cotal-ai/core";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { Kvm } from "@nats-io/kv";
import { fromPublic } from "@nats-io/nkeys";
import { connect } from "@nats-io/transport-node";
import { checkDiscoveryDocument, discoveryDocumentUrl, findMesh, getCurrent, recordMesh, refreshRegistrationPolicy, setCurrent, userAuthStateDir } from "@cotal-ai/workspace";
import { cotalAuthProvider, deriveOwnerForIdpSubject, grantActor, loadOwnerSecret, mintServiceCallerPayloadObserverCreds, saveIdpSession, startAuthService } from "../src/index.js";
import type { ServiceEndpointHost } from "../src/service-host-contract.js";
import { bootDeliveryDaemon } from "../../manager/smoke/_boot-delivery.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

/** What a cell needs to register, approve and call the daemon's own machine endpoint against this space. */
export interface MachineServiceFixture {
  host: ServiceEndpointHost;
  /** The space's own view of the daemon's instance, through the one auth provider this process loaded. */
  authorityStatus: NonNullable<AuthProvider["serviceEndpointAuthority"]>;
  owner: string;
  space: string;
  accountPublicKey: string;
  servers: string;
  monitorPort: number;
  sentinelCreds: string;
  probeLifecycleUid: string;
  bearerFor: (actor: string) => Promise<string>;
}

export interface UpdateParticipantContext {
  env: NodeJS.ProcessEnv;
  project: string;
  cotalHome: string;
  report: Record<string, unknown>;
  label?: string;
  sessionHome?: string;
  participantRoute?: (broker: string) => Promise<{ url: string; close: () => Promise<void> }>;
  prepareRecords?: (context: { server: string; space: string; auth: Parameters<typeof mintCreds>[0]; owner: string }) => Promise<void>;
  observeHostedManager?: (reader: CotalEndpoint, peer: CotalEndpoint, watchLease: WatchLease) => void;
  /** Serve the stock service-endpoint host, give the broker a loopback monitor port, and hand the cell what it needs. */
  machineService?: (fixture: MachineServiceFixture) => void;
}

type WatchLease = (instance: string, record: (row: { operation: string; revision: number; lease?: ManagerLeaseInfo }) => void) => Promise<() => Promise<void>>;

/** Dedicated read-only probe for the test broker. The product deployer only point-reads leases. */
async function leaseWatchCreds(auth: Parameters<typeof mintCreds>[0], bucket: string): Promise<string> {
  const identity = newIdentity();
  const stream = `KV_${bucket}`;
  const jwt = await encodeUser("update-lease-watch", fromPublic(identity.id), fromPublic(auth.account.pub), {
    pub: { allow: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, `$JS.API.CONSUMER.CREATE.${stream}.>`, `$JS.API.CONSUMER.INFO.${stream}.>`,
      `$JS.API.CONSUMER.DELETE.${stream}.>`, "$JS.FC.>"] },
    sub: { allow: [`_INBOX_${identity.id}.>`] },
  }, { signer: nativeNkeySigner(new TextEncoder().encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + 3600 });
  return new TextDecoder().decode(fmtCreds(jwt, nativeNkeySigner(new TextEncoder().encode(identity.seed))));
}

/** Uses join-user's broker/auth/IdP composition, selecting the private registry home until close. */
export async function prepareUpdateParticipant(context: UpdateParticipantContext): Promise<() => Promise<void>> {
  const { env, project, cotalHome, report, observeHostedManager } = context;
  assert(env.HOME && env.COTAL_HOME === cotalHome && env.XDG_CONFIG_HOME && env.TMPDIR, "fixture requires private paths");
  const pathKeys = ["HOME", "COTAL_HOME", "XDG_CONFIG_HOME", "TMPDIR"] as const;
  const prior = Object.fromEntries(pathKeys.map(key => [key, process.env[key]]));
  process.env.COTAL_HOME = cotalHome;
  for (const key of ["HOME", "XDG_CONFIG_HOME", "TMPDIR"] as const) process.env[key] = env[key];
  let fixture: Awaited<ReturnType<typeof startHostedAuthFixture>> | undefined;
  let idp: Server | undefined;
  let exchange: Server | undefined;
  let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
  let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
  let reader: CotalEndpoint | undefined;
  let peer: CotalEndpoint | undefined;
  let route: Awaited<ReturnType<NonNullable<UpdateParticipantContext["participantRoute"]>>> | undefined;
  let tokenReads = 0;
  const close = async () => {
    report.participant = { ...report.participant as object, tokenReads, localManagerStarted: false };
    const errors: unknown[] = [];
    const closeServer = async (server: Server | undefined) => {
      if (server?.listening) await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    };
    for (const step of [() => reader?.stop(), () => peer?.stop(), () => service?.close(), () => delivery?.stop(),
      () => closeServer(exchange), () => closeServer(idp), () => route?.close(), () => fixture?.close()]) {
      try { await step(); } catch (error) { errors.push(error); }
    }
    for (const key of pathKeys) {
      if (prior[key] === undefined) delete process.env[key];
      else process.env[key] = prior[key];
    }
    if (errors.length) throw new AggregateError(errors, "update participant cleanup failed");
  };
  try {
    fixture = await startHostedAuthFixture(context.label ?? "update-participant", 1, context.machineService ? { monitor: true, maxPayload: SERVICE_AUTHORITY_MAX_BYTES + 1024 } : {});
    const account = fixture.accounts[0]!;
    const key = await generateKeyPair("EdDSA");
    const jwk = { ...await exportJWK(key.publicKey), kid: "update-participant-idp" };
    const session = "update-participant-private-test-session";
    let origin = "";
    idp = createServer(async (request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/jwks") return void response.end(JSON.stringify({ keys: [jwk] }));
      if (request.url !== "/api/auth/token") { response.writeHead(404); response.end("{}"); return; }
      if (request.headers.authorization !== `Bearer ${session}`) { response.writeHead(401); response.end("{}"); return; }
      try {
        tokenReads++;
        const now = Math.floor(Date.now() / 1000);
        const token = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid })
          .setIssuer(origin).setAudience(origin).setSubject("human").setIssuedAt(now).setExpirationTime(now + 3600).sign(key.privateKey);
        response.end(JSON.stringify({ token }));
      } catch { response.writeHead(500); response.end("{}"); }
    });
    await new Promise<void>((resolve, reject) => { idp!.once("error", reject); idp!.listen(0, "127.0.0.1", resolve); });
    origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;
    writeFileSync(join(account.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/jwks` }), { mode: 0o600 });
    const secret = await loadOwnerSecret(account.store, account.space);
    assert(secret, "fixture owner secret exists");
    const owner = deriveOwnerForIdpSubject(secret, origin, "human");
    const cliLifecycle = mintLifecycleUid();
    grantActor(account.stateDir, { owner, actor: "cli", lifecycleUid: cliLifecycle, scope: ["admin", "spawn", "supervise"], allowSubscribe: [">"], allowPublish: [">"] });
    const provisioner = await mintCreds(account.auth, newIdentity(), "provisioner");
    await setupSpaceStreams({ servers: fixture.servers, space: account.space, creds: provisioner });
    route = await context.participantRoute?.(fixture.servers);
    delivery = await bootDeliveryDaemon({ space: account.space, servers: fixture.servers, auth: account.auth, reloadStoreIdentity: account.store.identity });
    report.deliveryFixture = { kind: "real delivery-admin and Plane-3 endpoint", ready: true };
    // This test broker is plaintext on loopback. Its own discovery must say so, while the
    // production public face deliberately advertises TLS. All auth routes still use that face.
    let upstream: string | undefined;
    let exchangeUrl = "";
    exchange = createServer(async (request, response) => {
      if (!upstream) { response.writeHead(503); response.end(); return; }
      let target: URL;
      try {
        assert(typeof request.url === 'string' && request.url.startsWith('/') && !request.url.startsWith('//'));
        target = new URL(request.url, upstream);
        assert.equal(target.origin, new URL(upstream).origin);
      } catch { response.writeHead(400); response.end(); return; }
      if (request.method === "GET" && request.url === "/.well-known/cotal-mesh") {
        try {
          const fetched = await fetch(target);
          assert(fetched.ok, "fixture discovery upstream must answer");
          const bundle = await fetched.json() as { userAuth: { endpoints: Record<string, unknown> } };
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ ...bundle, ...(route ? { server: route.url } : {}), tlsRequired: false, userAuth: { ...bundle.userAuth, endpoints: { ...bundle.userAuth.endpoints, url: exchangeUrl, managerAuthorityUrl: `${exchangeUrl}/manager-service-authority` } } }));
        } catch { response.writeHead(502); response.end(); }
        return;
      }
      const forwarded = httpRequest(target, { method: request.method, headers: request.headers }, result => {
        response.writeHead(result.statusCode ?? 502, result.headers);
        result.pipe(response);
      });
      forwarded.on("error", () => { if (!response.headersSent) response.writeHead(502); response.end(); });
      request.pipe(forwarded);
    });
    await new Promise<void>((resolve, reject) => { exchange!.once("error", reject); exchange!.listen(0, "127.0.0.1", resolve); });
    exchangeUrl = `http://127.0.0.1:${(exchange.address() as { port: number }).port}`;
    service = await startAuthService({ context: { accountPublicKey: account.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: account.space, servers: fixture.servers, store: account.store, storeIdentity: account.store.identity, stateDir: account.stateDir, publicFace: { port: 0, trustedProxy: false },
      ...(context.machineService ? { serviceEndpoints: { startup: { kind: "normal" as const },
        callerPayload: { observerCreds: () => mintServiceCallerPayloadObserverCreds({ pub: account.auth.sys.pub, signingSeed: account.auth.sys.signingSeed! }) } } } : {}) });
    assert(service.publicUrl, "fixture requires the real public listener");
    upstream = service.publicUrl;
    const checked = await checkDiscoveryDocument(await fetch(discoveryDocumentUrl(new URL(exchangeUrl))));
    assert(checked.ok, "fixture must register its validated discovery");
    const bundle = checked.value;
    const participantState = userAuthStateDir(project, account.space);
    mkdirSync(participantState, { recursive: true, mode: 0o700 });
    const sentinel = join(participantState, "sentinel.creds");
    writeFileSync(sentinel, bundle.sentinelCreds, { mode: 0o600 });
    recordMesh({ space: bundle.space, server: bundle.server, tlsRequired: bundle.tlsRequired, root: project, mode: "user", origin: "manual", ts: new Date().toISOString(), userAuth: { ...bundle.userAuth, remote: true, sentinelCredsPath: sentinel } });
    await refreshRegistrationPolicy({ space: bundle.space });
    saveIdpSession(context.sessionHome ?? cotalHome, `${origin}/api/auth`, { token: session, expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "human" });
    setCurrent(account.space);
    assert.equal((await service.readiness()).state, "ready", "real auth service is ready");
    const selected = findMesh(getCurrent()!);
    assert.equal(selected?.space, account.space, "participant is selected");
    assert.equal(selected?.userAuth?.remote, true, "selected participant uses remote user sign-in");
    report.participant = { space: account.space, server: fixture.servers, owner, idp: `${origin}/api/auth`, remote: true, selected: true, localManagerStarted: false };
    const bearerFor = async (actor: string) => {
      const token = await fetch(`${origin}/api/auth/token`, { headers: { authorization: `Bearer ${session}` } });
      assert(token.ok, "fixture IdP must issue a token to the peer");
      const { token: idpToken } = await token.json() as { token: string };
      const exchanged = await fetch(`${exchangeUrl}/exchange`, {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken, actor }),
      });
      assert(exchanged.ok, `fixture messaging exchange returned ${exchanged.status}`);
      return (await exchanged.json() as { token: string }).token;
    };
    if (context.machineService) {
      assert(service.serviceEndpointHost && fixture.monitorPort !== undefined, "fixture serves the stock service-endpoint host and a monitor port");
      const probeLifecycleUid = grantActor(account.stateDir, { owner, actor: "probe", scope: [], allowSubscribe: [], allowPublish: [] }).lifecycleUid!;
      context.machineService({ host: service.serviceEndpointHost, authorityStatus: input => cotalAuthProvider.serviceEndpointAuthority!(input), owner, space: account.space, accountPublicKey: account.accountPublicKey, servers: fixture.servers,
        monitorPort: fixture.monitorPort, sentinelCreds: bundle.sentinelCreds, probeLifecycleUid, bearerFor });
    }
    await context.prepareRecords?.({ server: fixture.servers, space: account.space, auth: account.auth, owner });
    if (observeHostedManager) {
      const writer = new CotalEndpoint({ space: account.space, servers: fixture.servers, creds: provisioner, channels: [],
        consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "update-provisioner", kind: "endpoint" } });
      try {
        await writer.start();
        await provisionAgentDurables(writer, { owner, actor: "cli", lifecycleUid: cliLifecycle });
      } finally { await writer.stop(); }
      const creds = await mintCreds(account.auth, newIdentity(), "deployer", { lifecycleUid: mintLifecycleUid() });
      reader = new CotalEndpoint({ space: account.space, servers: fixture.servers, creds,
        channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
        card: { name: "update-lease-reader", kind: "endpoint" } });
      await reader.start();
      const bearer = () => bearerFor("cli");
      peer = new CotalEndpoint({ space: account.space, servers: fixture.servers, sentinelCreds: bundle.sentinelCreds, bearer,
        lifecycleUid: cliLifecycle, channels: [], registerPresence: false, watchPresence: false, watchChannels: false,
        card: { name: "update-mesh-peer", kind: "endpoint", owner, actor: "cli" } });
      await peer.start();
      const watchLease: WatchLease = async (instance, record) => {
        const bucket = managerBucket(account.space);
        const watchCreds = await leaseWatchCreds(account.auth, bucket);
        const nc = await connect({ servers: fixture!.servers, ...standaloneConnectOpts({ creds: watchCreds, tls: false }) });
        try {
          const kv = await new Kvm(nc).open(bucket);
          const watch = await kv.watch({ key: managerLeaseKey(instance) });
          const observations = (async () => {
            for await (const row of watch) {
              record({ operation: row.operation, revision: row.revision,
                ...(row.operation === "PUT" ? { lease: JSON.parse(row.string()) as ManagerLeaseInfo } : {}) });
            }
          })();
          void observations.catch(() => {});
          return async () => { watch.stop(); try { await observations; } finally { await nc.close(); } };
        } catch (error) { await nc.close(); throw error; }
      };
      observeHostedManager(reader, peer, watchLease);
    }
    return close;
  } catch (error) {
    await close();
    throw error;
  }
}
