/**
 * What a connected agent's calls answer once it cannot sign in any more, against a real broker, the
 * stock auth service with its callout, and the delivery service that ends a removed agent's connection.
 *
 *   A  an auth service that is down: the refused sign-in, with that as a possible reason, and back.
 *   B  the agent is removed and its connection ended: the refused sign-in.
 *   C  the agent is removed and its bearer runs out: what the auth service answered to the renewal.
 *   D  the bearer runs out while the exchange does not answer: "try again shortly".
 *   E  a broker that is away: "try again shortly".
 *   F  a host that tells a removed agent so: the removal and its time, once the bearer runs out.
 *
 * Run: pnpm smoke:removed-agent-answer:auth  (needs nats-server on PATH)
 */
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportJWK, generateKeyPair } from "jose";
import { CotalEndpoint, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, setupSpaceStreams } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey, membershipRwCredsKey } from "@cotal-ai/workspace";
import { startDeliveryService, type DeliveryServiceHandle } from "../../delivery/src/index.js";
import { deriveOwnerForIdpSubject, grantActor, grantManagedActor, loadOwnerSecret, newActorToken, revokeManagedActor, startAuthService, type AuthServiceHandle } from "../src/index.js";
import { MANAGED_RETIRE_PATH } from "../src/service.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const { check, finish } = createSuite();
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const AWAY = "reconnecting - try again shortly";
const REFUSED = "the broker refused this sign-in - the agent or its access may have been removed, or the space's auth service is busy or not answering; still retrying";
/** Longer than any cell runs, so that agent's bearer never runs out. */
const LASTING = 290;

const fx = await startHostedAuthFixture("removed", 1);
const a = fx.accounts[0]!;
let service: AuthServiceHandle | undefined;
let delivery: DeliveryServiceHandle | undefined;
const agents: CotalEndpoint[] = [];
const { publicKey } = await generateKeyPair("EdDSA");
const jwk = { ...await exportJWK(publicKey), kid: "removed-idp", alg: "EdDSA" };
const idp = createServer((_req, res) => { res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ keys: [jwk] })); });
try {
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds: await mintCreds(a.auth, newIdentity(), "provisioner") });
  await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
  const issuer = `http://127.0.0.1:${(idp.address() as AddressInfo).port}`;
  writeFileSync(join(a.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${issuer}/api/auth`, issuer, audience: issuer, jwksUri: `${issuer}/jwks` }), { mode: 0o600 });
  const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(a.store, a.space))!, issuer, "person");
  const channels = { allowSubscribe: ["general"], allowPublish: ["general"] };
  grantActor(a.stateDir, { owner, actor: "cli", scope: [], ...channels });

  const injected = { injected: true as const };
  await a.store.put(deliveryCredsKey(a.space, injected), await mintCreds(a.auth, newIdentity(), "delivery"));
  await a.store.put(membershipRwCredsKey(a.space, injected), await mintCreds(a.auth, newIdentity(), "membership-rw"));
  await a.store.put(membershipObserverCredsKey(a.space, injected), await mintMembershipObserverCreds(a.auth, newIdentity()));
  await a.store.put(connectionEvictorCredsKey(a.space, injected), await mintConnectionEvictorCreds(a.auth, newIdentity()));
  const host = () => ({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: mintLifecycleUid() }, space: a.space, servers: fx.servers, stateDir: a.stateDir, store: a.store, storeIdentity: a.store.identity });
  delivery = await startDeliveryService(host());
  for (let i = 0; i < 100 && (await delivery.readiness()).state !== "ready"; i++) await pause(200);
  const startService = (removedAgentAnswers?: boolean) => startAuthService({ ...host(), log: () => {}, removedAgentAnswers });
  service = await startService();
  const post = async (path: string, body: unknown) => {
    const res = await fetch(`${service!.url}${path}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service!.cap}` }, body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() as Record<string, unknown> };
  };

  /** A managed agent with its own grant, connected on a bearer of `ttlSec` that it renews at the exchange as the `agent-bearer` command does. */
  const connected = async (actor: string, ttlSec: number, renew: { answers: boolean } = { answers: true }) => {
    const secret = newActorToken(), lifecycleUid = mintLifecycleUid();
    grantManagedActor(a.stateDir, { custody: { kind: "foreground" }, owner, actor, scope: [], ...channels, parent: `${owner}.cli`, tokenHash: secret.tokenHash, lifecycleUid });
    const ep = new CotalEndpoint({
      space: a.space, servers: fx.servers, sentinelCreds: a.sentinelCreds, card: { owner, actor, name: actor, kind: "agent" }, channels: ["general"], lifecycleUid,
      registerPresence: false, watchPresence: false, watchChannels: false, consume: false,
      bearer: async () => {
        if (!renew.answers) throw Object.assign(new Error("agent-bearer: the pinned exchange did not answer at https://auth.example.test/exchange (fetch failed)"), { exchangeUnanswered: true });
        const reply = await post("/exchange", { owner, actor, actorToken: secret.actorToken, ttlSec });
        if (reply.status !== 200) throw new Error(`agent-bearer: exchange refused: ${String(reply.body.error)}`);
        return String(reply.body.token);
      },
    });
    ep.on("warning", () => {});
    ep.on("error", () => {});
    agents.push(ep);
    await ep.start();
    return { ep, lifecycleUid };
  };
  /** What a call to a service and a channel post say now. The service does not exist, so a connected agent's call is answered by nobody. */
  const said = async (ep: CotalEndpoint) => {
    const failure = (e: unknown) => ({ code: (e as { code?: string }).code, outcome: (e as { outcome?: string }).outcome, message: (e as Error).message });
    const call = await ep.invokeService("com.example.nothing", "read", {}, { deadlineMs: 2_000 }).then(() => undefined, failure);
    const message = await ep.multicast("hello").then(() => "posted", (e: unknown) => failure(e).message);
    return { call, message };
  };
  type Said = Awaited<ReturnType<typeof said>>;
  const works = (s: Said) => s.message === "posted" && s.call?.message === "no describe responder for com.example.nothing";
  const says = (text: string) => (s: Said) => s.message === text && s.call?.message === text && s.call.code === "unavailable" && s.call.outcome === "not-executed";
  /** Ask until the answer is the wanted one, and give the last answer. */
  const until = async (ep: CotalEndpoint, wanted: (s: Said) => boolean, ms = 30_000): Promise<Said> => {
    for (const end = Date.now() + ms; ;) {
      const s = await said(ep);
      if (wanted(s) || Date.now() > end) return s;
      await pause(200);
    }
  };

  const seat = await connected("seat", LASTING);
  let now = await said(seat.ep);
  check("a connected agent posts, and its call finds nobody behind that name", works(now), now);

  await service.close();
  await seat.ep.reconnect().catch(() => {});
  now = await until(seat.ep, says(REFUSED));
  check("A: with the auth service down a call names the refused sign-in and that possible reason", says(REFUSED)(now), now);
  service = await startService();
  now = await until(seat.ep, works, 60_000);
  check("A: the agent comes back with the auth service, and the refusal is forgotten", works(now), now);

  check("B: the agent's grant is removed", revokeManagedActor(a.stateDir, owner, "seat"));
  const retired = await post(MANAGED_RETIRE_PATH, { owner, actor: "seat", lifecycleUid: seat.lifecycleUid });
  check("B: its lifecycle is retired, which ends its connection", retired.status === 200 && retired.body.retired === true, retired);
  now = await until(seat.ep, says(REFUSED));
  check("B: a call of the removed agent names the refused sign-in", says(REFUSED)(now), now);
  await pause(4_000); // At least one more refused attempt.
  now = await said(seat.ep);
  check("B: it says so on every later call, never to try again shortly", says(REFUSED)(now), now);

  const short = await connected("short", 12), renew = { answers: true }, unanswered = await connected("unanswered", 12, renew);
  revokeManagedActor(a.stateDir, owner, "short");
  renew.answers = false;
  const answered = /^this sign-in expired and the auth service did not renew it: agent exchange refused: unknown agent or wrong secret/;
  const saysAnswered = (s: Said) => answered.test(s.message) && s.call?.message === s.message && s.call.code === "unavailable" && s.call.outcome === "not-executed";
  now = await until(short.ep, saysAnswered);
  check("C: once its bearer has run out, a call of the removed agent says what the auth service answered", saysAnswered(now), now);
  now = await until(unanswered.ep, says(AWAY));
  check("D: a bearer that ran out while the exchange did not answer still says to try again shortly", says(AWAY)(now), now);

  await service.close();
  service = await startService(true);
  const told = await connected("told", 12);
  now = await said(told.ep);
  check("F: with the removal answers on, an agent signs in and posts as before", works(now), now);
  revokeManagedActor(a.stateDir, owner, "told");
  const toldSo = /^this sign-in expired and the auth service did not renew it: agent exchange refused: this agent was removed at \d{4}-\d\d-\d\dT[\d:.]+Z - start it again if it should still run$/;
  const saysRemoved = (s: Said) => toldSo.test(s.message) && s.call?.message === s.message && s.call.code === "unavailable" && s.call.outcome === "not-executed";
  now = await until(told.ep, saysRemoved);
  check("F: once its bearer has run out, a call of the removed agent says that it was removed, and when", saysRemoved(now), now);

  const away = await connected("away", LASTING);
  // Closed first: the services end their work at the broker.
  await service.close();
  await delivery.close();
  service = delivery = undefined;
  await fx.stopBroker();
  await away.ep.reconnect().catch(() => {});
  now = await until(away.ep, says(AWAY), 10_000);
  check("E: with the broker away a call says to try again shortly", says(AWAY)(now), now);
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? String(e)}`, false);
} finally {
  for (const ep of agents) await ep.stop().catch(() => {});
  await service?.close().catch(() => {});
  await delivery?.close().catch(() => {});
  idp.close();
  await fx.close();
}
finish();
