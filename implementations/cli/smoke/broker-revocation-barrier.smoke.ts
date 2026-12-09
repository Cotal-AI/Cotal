/**
 * Broker revocation through the registration barrier's own planning and the stock step (SPEC 13.1), against
 * real nats-server processes with real signed JWTs. The cells the delivery suites cannot express because they
 * need a JWT signed with a chosen `iat` or a pre-upgrade credential shape:
 *  - skew: a JWT whose `iat` runs ahead of the revoker's clock is still refused, because `at` is the later of
 *    now and the row's expiry (cell 5);
 *  - ordering: two barriers on two endpoints of one space, one held inside its publication, and two
 *    revocations inside one second: every revocation is applied at the end, on both resolvers (cell 4);
 *  - upgrade (a): one pre-upgrade row, bound by the retained credential, recovered; its JWT is refused (cell 7a);
 *  - upgrade (a, operator stamp): `auth revoke-credential` revoked the key, the stack ran again and minted on
 *    the same key, then the upgrade: the earlier stamp is raised, never lowered, and the last pre-upgrade JWT
 *    is refused (R1);
 *  - upgrade (b): more than one unexpired pre-upgrade row refuses naming `exp + 60 s`; once they have expired
 *    the next plan proceeds (cell 7b);
 *  - a user-auth space: the data account carries no callout, so a data-account serve JWT is refused the same
 *    way (cell 11).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import {
  accountRevocations, brokerRevocationKeys, composeSpaceAuth, createBrokerAuth, createSpaceAccountAuth, credentialIdOf, credsClaims, DEV_OWNER,
  isReachable, mintMembershipObserverCreds, nativeNkeySigner, newIdentity, principalKey, revokeAccountUser, serverConfig, standaloneConnectOpts,
  type EpServeLedgerRow, type Identity, type SpaceAuth,
} from "@cotal-ai/core";
import { getSpaceAuth, putSpaceAuth, replaceSpaceAccountAuth, retainSystemSigningSeed, revokeUserKeysAtBroker, workspaceSecretStore } from "@cotal-ai/workspace";
import { createSuite, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";

const EXPECTED_CELLS = 13;
const { check, finish, passed, failed } = createSuite();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const now = () => Math.floor(Date.now() / 1000);
const refusal = (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error) => e.message);
/** Whether `nc` ends within `ms`: a connection the broker closed retries, is refused, and the client closes. */
const closesWithin = async (nc: NatsConnection, ms = 5_000): Promise<boolean> => {
  for (let t = 0; t < ms && !nc.isClosed(); t += 100) await wait(100);
  return nc.isClosed();
};
const tryConnect = (servers: string, creds: string): Promise<"accepted" | "refused"> =>
  connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), reconnect: false, maxReconnectAttempts: 0 })
    .then(async (c) => { await c.close(); return "accepted" as const; }, () => "refused" as const);

/** A data-account user JWT on `identity`, signed by the account signing key, with a chosen `iat` and `exp`.
 *  `encodeUser` stamps `iat` from the clock, so the clock is moved for the one call. */
async function signedUser(auth: SpaceAuth, identity: Identity, opts: { iatOffset?: number; exp: number; actor: string }): Promise<string> {
  const realNow = Date.now;
  if (opts.iatOffset) Date.now = () => realNow() + opts.iatOffset! * 1000;
  try {
    const jwt = await encodeUser(opts.actor, fromPublic(identity.id), fromPublic(auth.account.pub), {
      pub: { allow: ["_INBOX.>"] }, sub: { allow: ["_INBOX.>"] }, tags: [`principal:${principalKey(DEV_OWNER, opts.actor).key}`],
    } as never, { signer: nativeNkeySigner(new TextEncoder().encode(auth.account.signingSeed)), exp: opts.exp });
    return new TextDecoder().decode(fmtCreds(jwt, fromSeed(new TextEncoder().encode(identity.seed))));
  } finally { Date.now = realNow; }
}

/** A ledger row as the barrier enumerates it: keyed when `key` is given, pre-upgrade (unkeyed) otherwise. */
function rowOf(creds: string, holder: string, key?: string): EpServeLedgerRow {
  const c = credsClaims(creds);
  return {
    credentialId: credentialIdOf(creds), credentialKey: key ?? "", ...(key ? { iat: c.iat } : {}), holderPrincipal: holder, endpoint: "artifacts",
    lifecycleUid: "i", sourceChain: ["root"], state: "revoked", ...(c.exp !== undefined ? { exp: c.exp } : {}),
    generation: 0, processEpoch: 0, registrationRevision: 0, nameAuthorityRevision: 0,
  } as EpServeLedgerRow;
}

/** One root on disk with its broker, as the step finds it. */
async function stack(kind: "memory" | "full", label: string, extraAccounts: { pub: string; jwt: string }[] = []) {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${SMOKE_BROKER_TOKEN}brb-`));
  mkdirSync(join(root, ".cotal"), { recursive: true, mode: 0o700 });
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const broker = await createBrokerAuth(`brb-${label}`);
  const space = `brb${label}`;
  const auth = composeSpaceAuth(broker, await createSpaceAccountAuth(broker, space));
  const store = workspaceSecretStore(root);
  await putSpaceAuth(store, auth);
  await retainSystemSigningSeed(store, auth);
  const observerCreds = await mintMembershipObserverCreds(auth, newIdentity());
  const conf = join(root, "server.conf"), jwts = join(root, "jwts");
  mkdirSync(jwts, { recursive: true });
  let proc: ChildProcess | undefined;
  let release: (() => void) | undefined;
  const start = async () => {
    const saved = (await getSpaceAuth(store, space))!;
    writeFileSync(conf, serverConfig(broker, [{ space, account: saved.account }], {
      transport: { kind: "plaintext" }, port, storeDir: join(root, "js"), extraAccounts,
      ...(kind === "full" ? { accountResolver: { kind: "full" as const, directory: jwts, limit: 1000, intervalMs: 60_000 } } : {}),
    }));
    proc = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
    release = teardownOnSignal(proc, root);
    for (let i = 0; i < 50 && !(await isReachable(servers)); i++) await wait(100);
  };
  const stop = async () => { release?.(); release = undefined; await wait(400); };
  await start();
  const target = { space, servers, store, observerCreds, log: () => {} };
  const loader = await connect({ servers, ...standaloneConnectOpts({ creds: await signedUser(auth, newIdentity(), { exp: now() + 3600, actor: "loader" }), tls: false }), maxReconnectAttempts: -1, reconnectTimeWait: 200 });
  return { root, servers, broker, auth, space, store, target, start, stop, loader, cleanup: async () => { await loader.close().catch(() => {}); await stop(); rmSync(root, { recursive: true, force: true }); } };
}

for (const kind of ["memory", "full"] as const) {
  const s = await stack(kind, kind.slice(0, 1));
  try {
    // ---- cell 5: skew ----
    const skewedId = newIdentity();
    const skewed = await signedUser(s.auth, skewedId, { iatOffset: 30, exp: now() + 600, actor: "skew" });
    const skewKeys = await brokerRevocationKeys([rowOf(skewed, "local.skew", skewedId.id)]);
    const skewRes = await refusal(revokeUserKeysAtBroker(s.target, skewKeys));
    check(`${kind}: a JWT whose iat runs 30 s ahead of the revoker's clock is refused once its key is revoked`,
      skewRes === "ok" && credsClaims(skewed).iat! > now() && (await tryConnect(s.servers, skewed)) === "refused", { skewRes });

    // ---- cell 4: two barriers on two endpoints, one held inside its publication, two revocations in one second ----
    const ids = [newIdentity(), newIdentity(), newIdentity()];
    const creds = await Promise.all(ids.map((id, i) => signedUser(s.auth, id, { exp: now() + 600, actor: `ep${i}` })));
    // The first revocation is made slow inside its publication: its store write (between re-signing and the
    // push) is held 1.5 s, with the claim lock held. The other two, on another endpoint, must queue behind it
    // and re-read the newest claim, never re-sign from the one it read.
    const slowNc: NatsConnection = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: creds[2]!, tls: false }), reconnectTimeWait: 200 });
    const slowStore = {
      identity: s.store.identity,
      get: (k: string) => s.store.get(k),
      put: async (k: string, v: string) => { await wait(1_500); return s.store.put(k, v); },
      create: (k: string, v: string) => s.store.create(k, v),
      delete: (k: string) => s.store.delete(k),
    } as typeof s.store;
    const first = revokeUserKeysAtBroker({ ...s.target, store: slowStore }, await brokerRevocationKeys([rowOf(creds[0]!, "local.ep0", ids[0]!.id)]));
    await wait(200);
    const second = revokeUserKeysAtBroker(s.target, await brokerRevocationKeys([rowOf(creds[1]!, "local.ep1", ids[1]!.id)]));
    const third = revokeUserKeysAtBroker(s.target, await brokerRevocationKeys([rowOf(creds[2]!, "local.ep2", ids[2]!.id)]));
    const results = await Promise.allSettled([first, second, third]);
    await wait(500);
    const slowClosed = await closesWithin(slowNc);
    const refusedAll = (await Promise.all(creds.map((c) => tryConnect(s.servers, c)))).every((r) => r === "refused");
    const saved = accountRevocations((await getSpaceAuth(s.store, s.space))!.account.jwt);
    check(`${kind}: three racing revocations on two endpoints inside one second all land: every key refused, the held one closed, every key saved`,
      results.every((r) => r.status === "fulfilled") && refusedAll && slowClosed && ids.every((id) => saved[id.id] !== undefined && saved[skewedId.id] !== undefined),
      { results: results.map((r) => (r.status === "rejected" ? (r.reason as Error).message : "ok")), refusedAll, each: await Promise.all(creds.map((c) => tryConnect(s.servers, c))), slowClosed, saved: ids.map((id) => saved[id.id]), skew: saved[skewedId.id] });
    await slowNc.close().catch(() => {});

    // ---- cell 7a: one pre-upgrade row, bound by the retained credential ----
    const legacyId = newIdentity();
    const legacy = await signedUser(s.auth, legacyId, { exp: now() + 3600, actor: legacyId.id });
    const holder = principalKey(DEV_OWNER, legacyId.id).key;
    const recover = (row: EpServeLedgerRow) => (credentialIdOf(legacy) === row.credentialId ? legacyId.id : undefined);
    const legacyKeys = await brokerRevocationKeys([rowOf(legacy, holder)], recover);
    const legacyRes = await refusal(revokeUserKeysAtBroker(s.target, legacyKeys));
    check(`${kind}: one pre-upgrade row is recovered from the retained credential and its JWT is refused`,
      legacyRes === "ok" && legacyKeys.length === 1 && legacyKeys[0]!.key === legacyId.id && legacyKeys[0]!.raise === true && (await tryConnect(s.servers, legacy)) === "refused", { legacyRes, legacyKeys });

    // ---- R1: revoke-credential, then up, then the upgrade ----
    // The operator revoked the daemon's serve key on a stopped stack; the stack came up again and the
    // pre-upgrade daemon minted on that same key; the upgrade then binds that last row.
    const serveId = newIdentity();
    const stampedAt = now() - 120;
    const before = (await getSpaceAuth(s.store, s.space))!;
    await replaceSpaceAccountAuth(s.store, { space: s.space, account: (await revokeAccountUser(before, serveId.id, stampedAt)).account });
    await s.loader.close(); await s.stop(); await s.start();
    const reloaded = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: await signedUser(s.auth, newIdentity(), { exp: now() + 3600, actor: "loader2" }), tls: false }), maxReconnectAttempts: -1 });
    const lastPreUpgrade = await signedUser(s.auth, serveId, { exp: now() + 3600, actor: serveId.id });
    const admittedBefore = await tryConnect(s.servers, lastPreUpgrade);
    const r1Keys = await brokerRevocationKeys([rowOf(lastPreUpgrade, principalKey(DEV_OWNER, serveId.id).key)],
      (row) => (credentialIdOf(lastPreUpgrade) === row.credentialId ? serveId.id : undefined));
    const r1Res = await refusal(revokeUserKeysAtBroker(s.target, r1Keys));
    const raisedTo = accountRevocations((await getSpaceAuth(s.store, s.space))!.account.jwt)[serveId.id];
    check(`${kind}: after revoke-credential then up, the last pre-upgrade JWT on that key connects (the stamp predates its iat)`,
      admittedBefore === "accepted", admittedBefore);
    check(`${kind}: the upgrade raises that one stamp to the row's expiry, never lowering it, and the last pre-upgrade JWT is refused`,
      r1Res === "ok" && raisedTo !== undefined && raisedTo >= credsClaims(lastPreUpgrade).exp! && raisedTo > stampedAt && (await tryConnect(s.servers, lastPreUpgrade)) === "refused",
      { r1Res, raisedTo, stampedAt });
    await reloaded.close();

    if (kind === "memory") {
      // ---- cell 7b: more than one unexpired pre-upgrade row, then after they expire ----
      const shortA = newIdentity(), shortB = newIdentity();
      const expA = now() + 3, expB = now() + 4;
      const a = await signedUser(s.auth, shortA, { exp: expA, actor: "a" }), b = await signedUser(s.auth, shortB, { exp: expB, actor: "b" });
      const unbound = await refusal(brokerRevocationKeys([rowOf(a, "local.a"), rowOf(b, "local.b")]));
      const when = new Date((expB + 60) * 1000).toISOString();
      check("more than one unexpired pre-upgrade row with no bound evidence refuses, naming each row and exp + 60 s",
        unbound.includes(credentialIdOf(a)) && unbound.includes(credentialIdOf(b)) && unbound.includes(when), unbound);
      // The plan is pure over the clock: move it past exp + 60 s rather than wait a minute.
      const realNow = Date.now;
      Date.now = () => (expB + 61) * 1000;
      let cleared: string;
      try { cleared = JSON.stringify(await brokerRevocationKeys([rowOf(a, "local.a"), rowOf(b, "local.b")])); } finally { Date.now = realNow; }
      await wait(Math.max(0, (expB + 1) * 1000 - Date.now()));
      check("once they have expired past the margin the plan proceeds with nothing to revoke, and the broker refuses each pre-upgrade JWT by expiry",
        cleared === "[]" && (await tryConnect(s.servers, a)) === "refused" && (await tryConnect(s.servers, b)) === "refused", cleared);
    }
  } catch (e) {
    check(`${kind}: the cells ran to completion`, false, (e as Error).stack ?? String(e));
  } finally {
    await s.cleanup();
  }
}

// ---- cell 11: a user-auth space ----
// The space's participants enter through a callout account; the data account itself has no callout, and the
// artifacts serve, data and sweeper connections hold static JWTs of the data account. The step applies there
// exactly as on a static space.
{
  const { createCalloutAuth } = await import("@cotal-ai/auth");
  const s0 = await stack("memory", "u");
  try {
    const callout = await createCalloutAuth({ space: s0.space, operatorSeed: s0.auth.operator.seed, accountPub: s0.auth.account.pub });
    await s0.loader.close(); await s0.stop();
    const s = { ...s0 };
    // Re-render with the callout account beside the data account, as a user-auth `up` does.
    const conf = join(s.root, "server.conf");
    const saved = (await getSpaceAuth(s.store, s.space))!;
    writeFileSync(conf, serverConfig(s.broker, [{ space: s.space, account: saved.account }], {
      transport: { kind: "plaintext" }, port: Number(new URL(s.servers).port), storeDir: join(s.root, "js"), extraAccounts: [{ pub: callout.account.pub, jwt: callout.account.jwt }],
    }));
    const proc = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
    const releaseUser = teardownOnSignal(proc, s.root);
    try {
      for (let i = 0; i < 50 && !(await isReachable(s.servers)); i++) await wait(100);
      const serveId = newIdentity();
      const serve = await signedUser(s.auth, serveId, { exp: now() + 600, actor: "serve" });
      const held = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: serve, tls: false }), reconnectTimeWait: 200 });
      const keys = await brokerRevocationKeys([rowOf(serve, "local.serve", serveId.id)]);
      const res = await refusal(revokeUserKeysAtBroker(s.target, keys));
      const heldClosed = await closesWithin(held);
      check("user-auth space: the data-account serve JWT's live connection is closed and a fresh connect is refused after the takeover's step",
        res === "ok" && heldClosed && (await tryConnect(s.servers, serve)) === "refused", { res, heldClosed, fresh: await tryConnect(s.servers, serve) });
      await held.close().catch(() => {});
    } finally { releaseUser(); await wait(400); }
  } catch (e) {
    check("user-auth: the cell ran to completion", false, (e as Error).stack ?? String(e));
  } finally {
    rmSync(s0.root, { recursive: true, force: true });
  }
}

finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
