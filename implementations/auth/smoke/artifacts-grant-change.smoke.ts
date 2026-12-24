/**
 * What an agent may open follows its grant (SPEC §9 item 6), with the shipped auth service, callout and
 * delivery daemon on a real nats-server. The grant of a living agent is changed, its lifecycle stays:
 *  - a channel that is taken away: after the agent's next connect the broker refuses the channel, and so do
 *    the files commands and the durable join;
 *  - a channel that is added: after the agent's next connect both serve it.
 *
 * Run: pnpm smoke:artifacts-grant-change   (needs nats-server on PATH)
 */
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, CotalEndpoint, confirmAttach, fetchArtifact, listArtifacts, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid,
  mintMembershipObserverCreds, newIdentity, provisionAgentDurables, putArtifact, setupSpaceStreams,
} from "@cotal-ai/core";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey,
} from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { deriveOwnerForIdpSubject, grantActor, grantManagedActor, loadOwnerSecret, newActorToken, startAuthService, type AuthServiceHandle } from "../src/index.js";
import { startDeliveryService, type DeliveryServiceHandle } from "../../delivery/src/index.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const EXPECTED_CELLS = 9;
const { check, finish, passed, failed } = createSuite();
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error) => e.message);

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const fx = await startHostedAuthFixture("artgrant", 1, { fullResolver: true });
const a = fx.accounts[0]!;
const { publicKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "artsigned-idp", alg: "EdDSA" };
const idp = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
const ISS = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${ISS}/api/auth`, issuer: ISS, audience: ISS, jwksUri: `${ISS}/jwks` }), { mode: 0o600 });
const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, ISS, "grant-human");

let service: AuthServiceHandle | undefined;
let delivery: DeliveryServiceHandle | undefined;
let provisioner: CotalEndpoint | undefined;
const endpoints: CotalEndpoint[] = [];

try {
  const channel = "work.files", other = "work.other";
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  service = await startAuthService({
    context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers,
    stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, publicFace: { port: 0, trustedProxy: false },
  });
  const composition = { injected: true as const };
  await a.store.put(deliveryCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "delivery"));
  await a.store.put(membershipRwCredsKey(a.space, composition), await mintCreds(a.auth, newIdentity(), "membership-rw"));
  await a.store.put(membershipObserverCredsKey(a.space, composition), await mintMembershipObserverCreds(a.auth, newIdentity()));
  await a.store.put(connectionEvictorCredsKey(a.space, composition), await mintConnectionEvictorCreds(a.auth, newIdentity()));
  delivery = await startDeliveryService({
    context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers,
    stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity, endpoints: [ARTIFACTS_ENDPOINT],
  });
  provisioner = new CotalEndpoint({ space: a.space, servers: fx.servers, creds: await mintCreds(a.auth, newIdentity(), "provisioner"), channels: [], registerPresence: false, watchPresence: false, consume: false, card: { name: "provisioner", kind: "endpoint" } });
  await provisioner.start();

  const exchange = async (body: Record<string, unknown>): Promise<string> => {
    const r = await fetch(`${service!.url}/exchange`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify(body) });
    const answer = await r.json() as { token?: string; error?: string };
    if (!r.ok || typeof answer.token !== "string") throw new Error(`exchange ${r.status}: ${answer.error ?? "no token"}`);
    return answer.token;
  };
  grantActor(a.stateDir, { owner, actor: "cli", scope: ["spawn", ARTIFACTS_CAPABILITY], allowSubscribe: [">"], allowPublish: [">"] });
  interface Agent { actor: string; uid: string; actorToken: string; tokenHash: string }
  /** The whole row again, with another read list: the same lifecycle and the same secret, as an access edit writes it. */
  const grant = (g: Agent, read: string[]) => grantManagedActor(a.stateDir, { owner, actor: g.actor, lifecycleUid: g.uid, scope: [ARTIFACTS_CAPABILITY],
    allowSubscribe: read, allowPublish: [channel, other], tokenHash: g.tokenHash, parent: `${owner}.cli`, custody: { kind: "foreground" } });
  const enroll = async (actor: string, read: string[]): Promise<Agent> => {
    const g = { actor, uid: mintLifecycleUid(), ...newActorToken() };
    grant(g, read);
    await provisionAgentDurables(provisioner!, { owner, actor, lifecycleUid: g.uid }, { subscribe: [], allowSubscribe: read });
    return g;
  };
  const connectAs = async (g: Agent): Promise<CotalEndpoint> => {
    const ep = new CotalEndpoint({ space: a.space, servers: fx.servers, bearer: await exchange({ owner, actor: g.actor, actorToken: g.actorToken }), sentinelCreds: a.sentinelCreds,
      lifecycleUid: g.uid, card: { owner, actor: g.actor, name: g.actor, kind: "agent" }, channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false });
    ep.on("error", () => {});
    endpoints.push(ep);
    await ep.start();
    return ep;
  };
  const reconnect = async (g: Agent, old: CotalEndpoint) => { await old.stop(); return connectAs(g); };
  const reads = (ep: CotalEndpoint) => refusal(ep.channelHistoryPage(channel, { limit: 1 }));
  const opens = (ep: CotalEndpoint) => refusal(fetchArtifact(ep, digest, channel));
  const lists = (ep: CotalEndpoint) => refusal(listArtifacts(ep, { channel }));
  const joins = (ep: CotalEndpoint) => refusal(ep.durableJoinChannel(channel));

  await bootstrapDaemonEndpoint({ auth: a.auth, servers: fx.servers, space: a.space, store: a.store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
  const sender = await connectAs(await enroll("sender", [channel, other]));
  const bytes = randomBytes(2000), digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  await putArtifact(sender, bytes, { name: "a.bin", mediaType: "application/octet-stream" });
  const post = await sender.multicastWithAck("a file", { channel, parts: [{ kind: "artifact", name: "a.bin", mediaType: "application/octet-stream", digest, size: bytes.byteLength }] });
  await confirmAttach(sender, { digest, channel, seq: post.seq });

  // ---- a channel is taken away ----
  const worker = await enroll("worker", [channel, other]);
  let ep = await connectAs(worker);
  const before = { reads: await reads(ep), opens: await opens(ep), lists: await lists(ep), joins: await joins(ep) };
  check("an agent with the channel reads it, opens and lists its file, and joins it", Object.values(before).every((r) => r === "ok"), before);
  grant(worker, [other]);
  ep = await reconnect(worker, ep);
  const gone = await reads(ep);
  check("taken away: after the next connect the broker refuses the channel", gone !== "ok", gone);
  const open = await opens(ep);
  check("and its file does not open", open !== "ok", open);
  const list = await lists(ep);
  check("and its files are not listed", list !== "ok", list);
  const join = await joins(ep);
  check("and it is not joined", join !== "ok", join);

  // ---- a channel is added ----
  const late = await enroll("late", [other]);
  ep = await connectAs(late);
  const without = { reads: await reads(ep), opens: await opens(ep) };
  check("an agent without the channel neither reads it nor opens its file", Object.values(without).every((r) => r !== "ok"), without);
  grant(late, [channel, other]);
  ep = await reconnect(late, ep);
  const added = await reads(ep);
  check("added: after the next connect the broker serves the channel", added === "ok", added);
  const opened = await opens(ep);
  check("and its file opens", opened === "ok", opened);
  const joined = await joins(ep);
  check("and it is joined", joined === "ok", joined);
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
