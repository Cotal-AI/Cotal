/**
 * Broker revocation of a superseded serve family's keys on a self-hosted space (SPEC 13.1), against real
 * nats-server processes with real minted credentials, on both account resolvers.
 *
 * Cells (the stock step, `revokeUserKeysAtBroker`, on a root on disk):
 *  - a revoked key's live connection is closed and a fresh connect with it is refused; another key stays;
 *  - the saved account record carries the revocation, so a broker restarted from a config rendered from the
 *    saved claim still refuses the key (MEMORY and FULL);
 *  - two revocations racing on one space both survive: neither drops the other's key;
 *  - an unanswered push freezes publication on that broker run: the next revocation refuses naming
 *    `cotal down` / `cotal up`; after the broker restarts (a new server id), the next revocation publishes
 *    the newest claim and every key is refused;
 *  - a stripped signer, a missing system seed and a clustered (unproven) topology each refuse and revoke nothing;
 *  - `auth revoke-credential`'s writer and the step write only the account record; the broker record is untouched;
 *  - another space's account is untouched.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  accountRevocations, createBrokerAuth, createSpaceAccountAuth, composeSpaceAuth, credsClaims, isReachable, mintCreds,
  mintMembershipObserverCreds, newIdentity, serverConfig, standaloneConnectOpts, type SpaceAuth,
} from "@cotal-ai/core";
import {
  BROKER_AUTH_KEY, authDir, getSpaceAuth, putSpaceAuth, retainSystemSigningSeed, revokeUserKeysAtBroker, spaceSegment, workspaceSecretStore,
} from "@cotal-ai/workspace";
import { createSuite, SMOKE_BROKER_TOKEN } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";

const EXPECTED_CELLS = 27;
const { check, finish, passed, failed } = createSuite();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refusal = (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error) => e.message);
const tryConnect = (servers: string, creds: string): Promise<"accepted" | "refused"> =>
  connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false, maxReconnectAttempts: 0 })
    .then(async (c) => { await c.close(); return "accepted" as const; }, () => "refused" as const);

/** One self-hosted root with its broker: the saved trust and seed in a workspace store, the rendered config. */
async function stack(kind: "memory" | "full", label: string) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${SMOKE_BROKER_TOKEN}br-`));
  mkdirSync(join(root, ".cotal"), { recursive: true, mode: 0o700 });
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const broker = await createBrokerAuth(`br-${label}`);
  const space = `br${label}`, other = `br${label}x`;
  const auth: SpaceAuth = composeSpaceAuth(broker, await createSpaceAccountAuth(broker, space));
  const otherAuth: SpaceAuth = composeSpaceAuth(broker, await createSpaceAccountAuth(broker, other));
  const store = workspaceSecretStore(root);
  await putSpaceAuth(store, auth);
  await putSpaceAuth(store, otherAuth);
  await retainSystemSigningSeed(store, auth);
  const observerCreds = await mintMembershipObserverCreds(auth, newIdentity());
  const conf = join(root, "server.conf");
  const jwts = join(root, "jwts");
  mkdirSync(jwts, { recursive: true });
  /** Render from the SAVED claims, as `up` does. */
  const render = async () => {
    const a = (await getSpaceAuth(store, space))!, b = (await getSpaceAuth(store, other))!;
    writeFileSync(conf, serverConfig(broker, [{ space, account: a.account }, { space: other, account: b.account }], {
      transport: { kind: "plaintext" }, port, storeDir: join(root, "js"),
      ...(kind === "full" ? { accountResolver: { kind: "full" as const, directory: jwts, limit: 1000, intervalMs: 60_000 } } : {}),
    }));
  };
  let proc: ChildProcess | undefined;
  const start = async () => {
    await render();
    proc = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
    for (let i = 0; i < 50 && !(await isReachable(servers)); i++) await wait(100);
  };
  const stop = async () => { proc?.kill(); await new Promise((r) => setTimeout(r, 400)); };
  await start();
  const target = { space, servers, store, observerCreds, log: () => {} };
  return { root, servers, broker, auth, otherAuth, space, other, store, target, start, stop, cleanup: async () => { await stop(); rmSync(root, { recursive: true, force: true }); } };
}

for (const kind of ["memory", "full"] as const) {
  const s = await stack(kind, kind.slice(0, 1));
  const conns: NatsConnection[] = [];
  try {
    const victim = await mintCreds(s.auth, newIdentity(), "delivery");
    const bystander = await mintCreds(s.auth, newIdentity(), "delivery");
    const otherSpace = await mintCreds(s.otherAuth, newIdentity(), "delivery");
    // The account is loaded on MEMORY by a held connection, as the registration executor's is.
    const live = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: victim, tls: false }), maxReconnectAttempts: -1, reconnectTimeWait: 200 });
    const keep = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: bystander, tls: false }), maxReconnectAttempts: -1, reconnectTimeWait: 200 });
    conns.push(live, keep);
    const brokerBefore = await s.store.get(BROKER_AUTH_KEY);
    const victimKey = credsClaims(victim).sub!;
    const r1 = await refusal(revokeUserKeysAtBroker(s.target, [{ key: victimKey, at: Math.floor(Date.now() / 1000) }]));
    await wait(800);
    check(`${kind}: the step returns once the broker applied the claim`, r1 === "ok", r1);
    check(`${kind}: the revoked key's live connection is closed and does not come back`, live.isClosed() || (await wait(1500), live.isClosed()), live.isClosed());
    check(`${kind}: a fresh connect with the revoked key is refused`, (await tryConnect(s.servers, victim)) === "refused");
    check(`${kind}: another key of the same account stays connected and can connect`, !keep.isClosed() && (await tryConnect(s.servers, bystander)) === "accepted");
    check(`${kind}: another space's account is untouched`, (await tryConnect(s.servers, otherSpace)) === "accepted");
    const saved = (await getSpaceAuth(s.store, s.space))!;
    check(`${kind}: the saved account record carries the revocation; the broker record is untouched`,
      accountRevocations(saved.account.jwt)[victimKey] !== undefined && (await s.store.get(BROKER_AUTH_KEY)) === brokerBefore);
    // A broker restarted from the config rendered from the saved claims still refuses the key.
    for (const c of conns.splice(0)) await c.close().catch(() => {});
    await s.stop(); await s.start();
    check(`${kind}: after a broker restart from the saved claim, the revoked key is still refused`, (await tryConnect(s.servers, victim)) === "refused" && (await tryConnect(s.servers, bystander)) === "accepted");

    // Two revocations racing on one space: neither drops the other's key.
    const a = await mintCreds(s.auth, newIdentity(), "delivery"), b = await mintCreds(s.auth, newIdentity(), "delivery");
    const holdA = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: bystander, tls: false }), maxReconnectAttempts: -1 });
    conns.push(holdA);
    const now = Math.floor(Date.now() / 1000);
    const [ra, rb] = await Promise.all([
      refusal(revokeUserKeysAtBroker(s.target, [{ key: credsClaims(a).sub!, at: now }])),
      refusal(revokeUserKeysAtBroker(s.target, [{ key: credsClaims(b).sub!, at: now }])),
    ]);
    await wait(500);
    check(`${kind}: two concurrent revocations both complete, and both keys are refused`,
      ra === "ok" && rb === "ok" && (await tryConnect(s.servers, a)) === "refused" && (await tryConnect(s.servers, b)) === "refused" && (await tryConnect(s.servers, victim)) === "refused", { ra, rb });

    // An unanswered push: simulate it the way a crash leaves it, by the note naming this broker run.
    const notePath = join(authDir(s.root), `${spaceSegment(s.space)}.claims-unconfirmed.json`);
    const serverId = holdA.info!.server_id;
    writeFileSync(notePath, JSON.stringify({ v: 1, serverId, servers: s.servers, pushKey: newIdentity().id, at: new Date().toISOString() }));
    const c = await mintCreds(s.auth, newIdentity(), "delivery");
    const frozen = await refusal(revokeUserKeysAtBroker(s.target, [{ key: credsClaims(c).sub!, at: Math.floor(Date.now() / 1000) }]));
    check(`${kind}: an unanswered push on this broker run freezes publication, naming cotal down / cotal up`, /never answered/.test(frozen) && /cotal up/.test(frozen), frozen);
    check(`${kind}: nothing was published while frozen`, (await tryConnect(s.servers, c)) === "accepted");
    for (const x of conns.splice(0)) await x.close().catch(() => {});
    await s.stop(); await s.start();
    const keepAgain = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: bystander, tls: false }), maxReconnectAttempts: -1 });
    conns.push(keepAgain);
    const recovered = await refusal(revokeUserKeysAtBroker(s.target, [{ key: credsClaims(c).sub!, at: Math.floor(Date.now() / 1000) }]));
    await wait(500);
    check(`${kind}: after a broker restart (a new server id) the next revocation publishes, and every key is refused`,
      recovered === "ok" && keepAgain.info!.server_id !== serverId && (await tryConnect(s.servers, c)) === "refused" && (await tryConnect(s.servers, a)) === "refused" && (await tryConnect(s.servers, victim)) === "refused", { recovered });
    check(`${kind}: a confirmed publication clears the note`, existsSync(notePath) && JSON.parse(readFileSync(notePath, "utf8")) === null);
  } catch (e) {
    check(`${kind}: the cells ran to completion`, false, (e as Error).stack ?? String(e));
  } finally {
    for (const c of conns) await c.close().catch(() => {});
    await s.cleanup();
  }
}

// Refusals: a stripped signer, a missing system seed, an unproven (non-standalone) topology. None revokes anything.
{
  const s = await stack("memory", "r");
  const conns: NatsConnection[] = [];
  try {
    const k = await mintCreds(s.auth, newIdentity(), "delivery");
    const hold = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: k, tls: false }), maxReconnectAttempts: -1 });
    conns.push(hold);
    const key = credsClaims(k).sub!;
    const injected = { identity: { kind: "injected" as const, coordinate: `memory:${s.space}` }, get: async () => undefined, put: async () => {}, create: async () => true, delete: async () => {} };
    const stripped = await refusal(revokeUserKeysAtBroker({ ...s.target, store: injected, auth: { ...s.auth, operator: { seed: "", jwt: "" } } }, [{ key, at: Math.floor(Date.now() / 1000) }]));
    check("a stripped signer refuses and revokes nothing", /stripped signer/.test(stripped) && (await tryConnect(s.servers, k)) === "accepted", stripped);
    const noSeed = await refusal(revokeUserKeysAtBroker({ ...s.target, store: injected, auth: { ...s.auth, sys: { pub: s.auth.sys.pub, jwt: s.auth.sys.jwt } } }, [{ key, at: Math.floor(Date.now() / 1000) }]));
    check("no retained system seed refuses and revokes nothing", /system-account signing seed/.test(noSeed) && (await tryConnect(s.servers, k)) === "accepted", noSeed);
    const unproven = await refusal(revokeUserKeysAtBroker({ ...s.target, observerCreds: await mintCreds(s.auth, newIdentity(), "delivery") }, [{ key, at: Math.floor(Date.now() / 1000) }]));
    check("a topology that cannot be proven single-server refuses and revokes nothing", /not proven/.test(unproven) && (await tryConnect(s.servers, k)) === "accepted", unproven);
  } catch (e) {
    check("the refusal cells ran to completion", false, (e as Error).stack ?? String(e));
  } finally {
    for (const c of conns) await c.close().catch(() => {});
    await s.cleanup();
  }
}

finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
