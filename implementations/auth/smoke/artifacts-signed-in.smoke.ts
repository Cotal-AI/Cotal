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
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { connect, credsAuthenticator, tokenAuthenticator, type Msg, type NatsConnection } from "@nats-io/transport-node";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { createUser, fromPublic, fromSeed } from "@nats-io/nkeys";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, ARTIFACTS_LIST_COMMAND, ARTIFACTS_PUT_BEGIN_COMMAND, CotalEndpoint, REQUEST_INFO_HEADER, invokeCommand, issuedUserCaller,
  mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, provisionAgentDurables, resolveService, setupSpaceStreams, spacePrefix, statedPublisher,
  type IssuedCaller,
} from "@cotal-ai/core";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey, readRequestAccount,
} from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { deriveOwnerForIdpSubject, grantActor, grantManagedActor, loadOwnerSecret, newActorToken, startAuthService, type AuthServiceHandle } from "../src/index.js";
import { startDeliveryService, type DeliveryServiceHandle } from "../../delivery/src/index.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const EXPECTED_CELLS = 9;
const { check, finish, passed, failed } = createSuite();
const enc = (s: string) => new TextEncoder().encode(s);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refusal = async (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error) => e.message);

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const fx = await startHostedAuthFixture("artsigned", 1, { fullResolver: true });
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

try {
  const channel = "work.files";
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
  interface Member { nc: NatsConnection; caller: IssuedCaller; dropped: () => number }
  const dial = async (actor: string, uid: string, token: string): Promise<Member> => {
    const nonce = mintLifecycleUid();
    const nc = await connect({ servers: fx.servers, name: nonce, inboxPrefix: `_INBOX_${nonce}`, maxReconnectAttempts: 0, timeout: 5000,
      authenticator: [credsAuthenticator(enc(a.sentinelCreds)), tokenAuthenticator(token)] });
    conns.push(nc);
    let drops = 0;
    void (async () => { for await (const s of nc.status()) if (s.type === "disconnect" || s.type === "close") drops++; })().catch(() => {});
    return { nc, caller: await issuedUserCaller(nc, a.space, nonce, { owner, actor, uid }), dropped: () => drops };
  };
  const cli = grantActor(a.stateDir, { owner, actor: "cli", scope: ["spawn", ARTIFACTS_CAPABILITY], allowSubscribe: [channel], allowPublish: [channel] });
  const managed = async (actor: string, scope: string[]): Promise<Member> => {
    const lifecycleUid = mintLifecycleUid(), { actorToken, tokenHash } = newActorToken();
    grantManagedActor(a.stateDir, { owner, actor, lifecycleUid, scope, allowSubscribe: [channel], allowPublish: [channel], tokenHash, parent: `${owner}.cli`, custody: { kind: "foreground" } });
    await provisionAgentDurables(provisioner!, { owner, actor, lifecycleUid }, { subscribe: [], allowSubscribe: [channel] });
    return dial(actor, lifecycleUid, await exchange({ owner, actor, actorToken }));
  };
  const call = async (m: Member, command: string, args: Record<string, unknown>) => {
    const target = await resolveService(m.nc, a.space, ARTIFACTS_ENDPOINT, m.caller, { deadlineMs: 10_000 });
    return (await invokeCommand(m.nc, a.space, target, command, args, { deadlineMs: 10_000 })).reply;
  };

  // ---- the space starts to serve files while the broker runs ----
  const early = await managed("early", [ARTIFACTS_CAPABILITY]);
  const served = await refusal(bootstrapDaemonEndpoint({ auth: a.auth, servers: fx.servers, space: a.space, store: a.store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!()));
  check("a space starts to serve files on a broker that takes new accounts, without a restart", served === "ok", served);
  const first = await call(early, ARTIFACTS_LIST_COMMAND, { channel });
  check("an agent that was connected before is served on the same connection", first.ok && early.dropped() === 0 && !early.nc.isClosed(), { first, dropped: early.dropped() });

  // A trusted client in the request account sees each request as the daemon gets it. Its issue second has to be
  // later than the one the start retired its readers at.
  await wait(1100);
  const requests = (await readRequestAccount(a.store, a.space))!;
  const user = createUser();
  const jwt = await encodeUser("test-client", user, fromPublic(requests.account.pub), { pub: { deny: [">"] }, sub: { allow: [">"] } }, { signer: fromSeed(enc(requests.account.signingSeed)) });
  const inside = await connect({ servers: fx.servers, authenticator: credsAuthenticator(fmtCreds(jwt, user)), reconnect: false });
  conns.push(inside);
  const seen: Msg[] = [];
  inside.subscribe(`${spacePrefix(a.space)}.ep.>`, { callback: (_e, m) => { seen.push(m); } });
  await inside.flush();
  const stated = (command: string) => {
    const m = seen.filter((s) => s.subject.includes(`.${command}.`)).at(-1);
    return { publisher: statedPublisher(m?.headers, a.accountPublicKey), info: m?.headers ? JSON.parse(m.headers.get(REQUEST_INFO_HEADER)) as Record<string, unknown> : undefined, subject: m?.subject };
  };
  const is = (got: ReturnType<typeof stated>, actor: string) => JSON.stringify(got.publisher) === JSON.stringify({ principal: `${owner}.${actor}` });

  // ---- a managed agent ----
  const agent = await managed("worker", [ARTIFACTS_CAPABILITY]);
  const bytes = randomBytes(200);
  const begun = await call(agent, ARTIFACTS_PUT_BEGIN_COMMAND, { name: "a.bin", mediaType: "application/octet-stream", size: bytes.byteLength, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}` });
  check("a managed agent's command runs", begun.ok, begun);
  const byAgent = stated(ARTIFACTS_PUT_BEGIN_COMMAND);
  check("the broker states it by the user name the callout signed, and shows no tag", is(byAgent, "worker") && byAgent.info?.user === `${owner}-worker` && byAgent.info.tags === undefined, byAgent);
  check("it called on the versioned rail, under its issued generation", byAgent.subject?.startsWith(`${spacePrefix(a.space)}.ep.v1.`) === true && byAgent.subject.includes(`.${agent.caller.generation}.`), byAgent.subject);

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
  check("every earlier member is still connected", early.dropped() === 0 && agent.dropped() === 0 && person.dropped() === 0);
} catch (e) {
  check("the cell ran to completion", false, (e as Error).stack ?? String(e));
} finally {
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
