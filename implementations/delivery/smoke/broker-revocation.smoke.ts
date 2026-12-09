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
 *  - a space with no seed record of its own revokes with the seed another space of the same root retained for the
 *    shared system account; a retained record naming another system account refuses; a root that retained none
 *    refuses the step and says why a rotation is or is not open to it, and a daemon endpoint there composes no step
 *    and warns once; with an unanswered earlier publication, no trust record or a stripped signer the step is
 *    composed and refuses on that cause; a trust record's own seed that does not derive its account refuses
 *    before any note is written;
 *  - `auth revoke-credential`'s writer and the step write only the account record; the broker record is untouched;
 *  - another space's account is untouched;
 *  - a real unanswered push (the broker paused with SIGSTOP mid-publication) leaves the note, written before
 *    the send, naming that run; the next revocation refuses; after a restart it publishes (8a);
 *  - an injected store's note is durable in the store: a fresh process on the same broker run still refuses;
 *  - recovery on a root needs its records to pin a live replacement of the owned broker process the push went to:
 *    records still naming the old process, pinning a dead one, pinning a live process that is not what listens at
 *    the broker address, a registry entry naming another root, and a note with no process pin each refuse; an injected composition recovers only with its own replacement proof;
 *  - an account with no live connection still has its single server proven;
 *  - the applied-claim record: written only on "jwt updated" (with the claim, the server and the push key), never on
 *    a refused or unanswered push; missing or unreadable reads as not confirmed; a note it answers is cleared, and
 *    a note with another push key still refuses;
 *  - pruning: a key recorded single-use whose one JWT is past its expiry by the broker's clock is neither added
 *    nor kept, and a later step prunes its entry; unrecorded and raised entries are kept; an unreadable record
 *    refuses.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  accountRevocations, addAccountRevocations, createBrokerAuth, createSpaceAccountAuth, composeSpaceAuth, credsClaims, isReachable, mintCreds,
  mintLifecycleUid, mintMembershipObserverCreds, newIdentity, revokeAccountUser, serverConfig, standaloneConnectOpts, stripSpaceAuth, type SecretStore, type SpaceAuth,
} from "@cotal-ai/core";
import {
  BROKER_AUTH_KEY, NATS_PIDFILE, brokerRevocationForManager, createManagerInstanceIdentity, REVOCATION_PRUNE_MARGIN_SEC, authDir, brokerRevocationForDaemonEndpoint, getSpaceAuth, identityRecord, mintAdmissible, putSpaceAuth, readAppliedClaim, membershipObserverCredsKey, recordMesh,
  recordSingleUseKey, replaceSpaceAccountAuth, retainSystemSigningSeed, revokeUserKeysAtBroker, singleUseKeyKey, spaceSegment, systemSigningSeedKey, workspaceSecretStore, writePidPair,
} from "@cotal-ai/workspace";
import { createSuite, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "./_free-port.js";

const EXPECTED_CELLS = 67;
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
  let release: (() => void) | undefined;
  const start = async () => {
    await render();
    proc = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
    release = teardownOnSignal(proc, root);
    // The broker pidfile and its identity pin, published as `cotal up` publishes them.
    writePidPair(join(root, ".cotal", NATS_PIDFILE), proc.pid!);
    for (let i = 0; i < 50 && !(await isReachable(servers)); i++) await wait(100);
  };
  const stop = async () => { release?.(); release = undefined; await new Promise((r) => setTimeout(r, 400)); };
  await start();
  // This root started this broker, as `cotal up` records it: what recovery after an unanswered push proves.
  const own = () => recordMesh({ space, server: servers, root, mode: "auth", origin: "up", ts: new Date().toISOString() });
  own();
  const target = { space, servers, store, observerCreds, log: () => {} };
  return { root, servers, broker, auth, otherAuth, space, other, store, target, start, stop, own, proc: () => proc, cleanup: async () => { await stop(); rmSync(root, { recursive: true, force: true }); } };
}

// The machine registry this suite writes is its own, never the operator's.
process.env.COTAL_HOME = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "brhome-"));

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
    writeFileSync(notePath, JSON.stringify({ v: 1, serverId, servers: s.servers, pushKey: newIdentity().id, at: new Date().toISOString(), broker: identityRecord(s.proc()!.pid!) }));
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

// 8a, driven for real: the broker is paused mid-publication, so the push is never answered.
{
  const s = await stack("memory", "p");
  const conns: NatsConnection[] = [];
  try {
    const bystander = await mintCreds(s.auth, newIdentity(), "delivery");
    const hold = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: bystander, tls: false }), maxReconnectAttempts: -1, reconnectTimeWait: 200 });
    conns.push(hold);
    const runId = hold.info!.server_id;
    const victim = await mintCreds(s.auth, newIdentity(), "delivery");
    const notePath = join(authDir(s.root), `${spaceSegment(s.space)}.claims-unconfirmed.json`);
    // Pause the broker once the claim is saved and the note written, i.e. while the push is in flight. The note
    // file appearing is the signal; the push then waits on a server that reads nothing.
    let paused = false;
    const watcher = (async () => {
      for (let i = 0; i < 400 && !paused; i++) {
        if (existsSync(notePath) && JSON.parse(readFileSync(notePath, "utf8")) !== null) { s.proc()!.kill("SIGSTOP"); paused = true; }
        else await wait(5);
      }
    })();
    const unanswered = await refusal(revokeUserKeysAtBroker(s.target, [{ key: credsClaims(victim).sub!, at: Math.floor(Date.now() / 1000) }]));
    await watcher;
    const note = existsSync(notePath) ? JSON.parse(readFileSync(notePath, "utf8")) as { serverId?: string } | null : null;
    s.proc()!.kill("SIGCONT");
    check("a real unanswered push refuses, and the note written before the send names this broker run",
      paused && unanswered !== "ok" && note?.serverId === runId, { paused, unanswered, note });
    check("an unanswered push writes no applied record", (await readAppliedClaim(s.store, s.space)) === undefined);
    await wait(500);
    const again = await refusal(revokeUserKeysAtBroker(s.target, [{ key: credsClaims(await mintCreds(s.auth, newIdentity(), "delivery")).sub!, at: Math.floor(Date.now() / 1000) }]));
    check("while that run lasts, the next revocation refuses, naming cotal down / cotal up", /never answered/.test(again) && /cotal up/.test(again), again);
    for (const c of conns.splice(0)) await c.close().catch(() => {});
    await s.stop(); await s.start();
    const back = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: bystander, tls: false }), maxReconnectAttempts: -1 });
    conns.push(back);
    const recovered = await refusal(revokeUserKeysAtBroker(s.target, [{ key: credsClaims(victim).sub!, at: Math.floor(Date.now() / 1000) }]));
    await wait(300);
    check("after the owned broker restarts, the next revocation publishes, the paused one's key is refused, and the note clears",
      recovered === "ok" && (await tryConnect(s.servers, victim)) === "refused" && JSON.parse(readFileSync(notePath, "utf8")) === null, recovered);
  } catch (e) {
    check("8a: the cells ran to completion", false, (e as Error).stack ?? String(e));
  } finally {
    try { s.proc()?.kill("SIGCONT"); } catch { /* gone */ }
    for (const c of conns) await c.close().catch(() => {});
    await s.cleanup();
  }
}

// The note is durable for an injected store too, and recovery needs the owned broker, not any broker.
{
  const s = await stack("memory", "i");
  const conns: NatsConnection[] = [];
  try {
    const values = new Map<string, string>();
    const injectedStore = (): SecretStore => ({
      identity: { kind: "injected", coordinate: `memory:${s.space}` },
      get: async (k) => values.get(k), put: async (k, v) => { values.set(k, v); },
      create: async (k, v) => { if (values.has(k)) return false; values.set(k, v); return true; }, delete: async (k) => { values.delete(k); },
    });
    // No connection is held: an account with nothing connected still has its single server proven.
    const k = await mintCreds(s.auth, newIdentity(), "delivery");
    const idle = await refusal(revokeUserKeysAtBroker({ ...s.target, store: injectedStore(), auth: structuredClone(s.auth) }, [{ key: credsClaims(k).sub!, at: Math.floor(Date.now() / 1000) }]));
    check("an account with no live connection still proves its single server and publishes (FULL-style push applies on MEMORY once loaded)",
      !/not proven|named no server/.test(idle), idle);
    const hold = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: await mintCreds(s.auth, newIdentity(), "delivery"), tls: false }), maxReconnectAttempts: -1 });
    conns.push(hold);
    values.set(`${spaceSegment(s.space)}/claims-unconfirmed.json`, JSON.stringify({ v: 1, serverId: hold.info!.server_id, servers: s.servers, pushKey: newIdentity().id, at: new Date().toISOString() }));
    // A new process: a new store handle over the same backing values, nothing carried in memory.
    const fresh = await refusal(revokeUserKeysAtBroker({ ...s.target, store: injectedStore(), auth: structuredClone(s.auth) }, [{ key: credsClaims(await mintCreds(s.auth, newIdentity(), "delivery")).sub!, at: Math.floor(Date.now() / 1000) }]));
    check("an injected store's note survives a new process on the same broker run: the revocation refuses", /never answered/.test(fresh), fresh);
    // The injected composition proves replacement itself: after the broker restarts, a composition with no proof
    // still refuses; one whose proof answers true for exactly that pair publishes.
    const heldRun = hold.info!.server_id;
    for (const c of conns.splice(0)) await c.close().catch(() => {});
    await s.stop(); await s.start();
    const later = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: await mintCreds(s.auth, newIdentity(), "delivery"), tls: false }), maxReconnectAttempts: -1 });
    conns.push(later);
    const newRun = later.info!.server_id;
    const unproven = await refusal(revokeUserKeysAtBroker({ ...s.target, store: injectedStore(), auth: structuredClone(s.auth) }, [{ key: credsClaims(k).sub!, at: Math.floor(Date.now() / 1000) }]));
    let asked: unknown;
    const proven = await refusal(revokeUserKeysAtBroker({ ...s.target, store: injectedStore(), auth: structuredClone(s.auth),
      provesBrokerReplacement: async (pending, serverId) => { asked = { pending, serverId }; return pending.serverId === heldRun && serverId === newRun; } }, [{ key: credsClaims(k).sub!, at: Math.floor(Date.now() / 1000) }]));
    check("an injected composition recovers only with its own replacement proof: none refuses, one that proves exactly that pair publishes",
      /has not proven/.test(unproven) && proven === "ok" && values.get(`${spaceSegment(s.space)}/claims-unconfirmed.json`) === "null", { unproven, proven, asked });
    const injectedRecord = await readAppliedClaim(injectedStore(), s.space);
    check("an injected store's applied record is kept in the store and names the run that applied the push",
      injectedRecord?.serverId === newRun && values.has(`${spaceSegment(s.space)}/claims-applied.json`), injectedRecord);
  } catch (e) {
    check("injected/ownership: the cells ran to completion", false, (e as Error).stack ?? String(e));
  } finally {
    for (const c of conns) await c.close().catch(() => {});
    await s.cleanup();
  }
}

// A root's recovery needs its own records to prove the broker was replaced. Stale records refuse.
{
  const s = await stack("memory", "o");
  const conns: NatsConnection[] = [];
  try {
    const notePath = join(authDir(s.root), `${spaceSegment(s.space)}.claims-unconfirmed.json`);
    const pidfile = join(s.root, ".cotal", NATS_PIDFILE);
    const key = async () => [{ key: credsClaims(await mintCreds(s.auth, newIdentity(), "delivery")).sub!, at: Math.floor(Date.now() / 1000) }];
    const firstRun = (await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: await mintCreds(s.auth, newIdentity(), "delivery"), tls: false }) }).then(async (c) => { const id = c.info!.server_id; await c.close(); return id; }));
    const firstProc = identityRecord(s.proc()!.pid!) as { pid: number; token: string };
    const note = (extra: Record<string, unknown> = {}) => writeFileSync(notePath, JSON.stringify({ v: 1, serverId: firstRun, servers: s.servers, pushKey: newIdentity().id, at: new Date().toISOString(), broker: firstProc, ...extra }));
    // A different process now serves the address, but the records still pin the old one: stale, refused.
    await s.stop();
    const savedPin = readFileSync(`${pidfile}.identity`, "utf8"), savedPid = readFileSync(pidfile, "utf8");
    await s.start();
    writeFileSync(pidfile, savedPid); writeFileSync(`${pidfile}.identity`, savedPin);
    note();
    const stale = await refusal(revokeUserKeysAtBroker(s.target, await key()));
    check("records that still name the old broker process refuse, though a new server answers at the address",
      /still name the broker process the push went to|is not running|name no owned broker/.test(stale), stale);
    // The registry names this root, but the pin is of a process that is not alive: refused.
    writeFileSync(`${pidfile}.identity`, `${process.pid + 1_000_000} 1\n`); writeFileSync(pidfile, `${process.pid + 1_000_000}\n`);
    const dead = await refusal(revokeUserKeysAtBroker(s.target, await key()));
    check("records that pin a process that is not running refuse", /not running|name no owned broker/.test(dead), dead);
    // The registry entry for this space names another root: refused, whatever process answers.
    writePidPair(pidfile, s.proc()!.pid!);
    recordMesh({ space: s.space, server: s.servers, root: mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "brother-")), mode: "auth", origin: "up", ts: new Date().toISOString() });
    const foreign = await refusal(revokeUserKeysAtBroker(s.target, await key()));
    check("a registry entry naming another root refuses: this root did not start the broker at that address", /name no owned broker/.test(foreign), foreign);
    // A live process that is not the broker: the records pin it, it runs, but it is not what listens at the
    // address that answered. Refused.
    const unrelated = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
    try {
      await wait(200);
      writePidPair(pidfile, unrelated.pid!);
      s.own(); note();
      const notBroker = await refusal(revokeUserKeysAtBroker(s.target, await key()));
      check("records pinning a live process that is not the one listening at the broker address refuse",
        /is not the process listening at/.test(notBroker), notBroker);
    } finally { unrelated.kill(); }
    writePidPair(pidfile, s.proc()!.pid!);
    // A note from before process pins were recorded refuses too: nothing proves which process the push went to.
    s.own(); note({ broker: undefined });
    const unpinned = await refusal(revokeUserKeysAtBroker(s.target, await key()));
    check("a note that names no owned broker process refuses", /named no owned broker process/.test(unpinned), unpinned);
    // The real thing: the old process is gone and the records pin the live replacement. Publishes.
    note();
    const ok = await refusal(revokeUserKeysAtBroker(s.target, await key()));
    check("with the old broker process gone and the records pinning the live replacement, the revocation publishes", ok === "ok", ok);
  } catch (e) {
    check("ownership records: the cells ran to completion", false, (e as Error).stack ?? String(e));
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
    check("a refused step writes no applied record", (await readAppliedClaim(s.store, s.space)) === undefined);
    // A space created before seeds were retained has no record of its own; the root's other space retained the
    // broker's system account seed, which every space on the root shares.
    const ko = await mintCreds(s.otherAuth, newIdentity(), "delivery");
    const otherTarget = { ...s.target, space: s.other, observerCreds: await mintMembershipObserverCreds(s.otherAuth, newIdentity()) };
    const sibling = await refusal(revokeUserKeysAtBroker(otherTarget, [{ key: credsClaims(ko).sub!, at: Math.floor(Date.now() / 1000) }]));
    check("a space with no seed record of its own revokes with the seed another space of the root retained", sibling === "ok" && (await tryConnect(s.servers, ko)) === "refused", sibling);
    // A retained record naming another system account is refused, never skipped, whichever space holds it.
    const foreign = await createBrokerAuth("br-foreign");
    await s.store.put(systemSigningSeedKey(s.other), JSON.stringify({ v: 1, kind: "system-signing-seed", sysPub: foreign.sys.pub, signingSeed: foreign.sys.signingSeed }));
    const km = await mintCreds(s.auth, newIdentity(), "delivery");
    const mismatched = await refusal(revokeUserKeysAtBroker(s.target, [{ key: credsClaims(km).sub!, at: Math.floor(Date.now() / 1000) }]));
    check("a retained seed record naming another system account refuses and revokes nothing", /not the broker's system account/.test(mismatched) && (await tryConnect(s.servers, km)) === "accepted", mismatched);
    await s.store.delete(systemSigningSeedKey(s.other));
    await s.store.delete(systemSigningSeedKey(s.space));
    const kn = await mintCreds(s.otherAuth, newIdentity(), "delivery");
    const none = await refusal(revokeUserKeysAtBroker(otherTarget, [{ key: credsClaims(kn).sub!, at: Math.floor(Date.now() / 1000) }]));
    // This root hosts two spaces, so the rotation that would retain a seed refuses there, and the reason says that.
    check("a root that retained no seed refuses the step, says why the rotation is not open to it, and revokes nothing",
      /no space of this root retained/.test(none) && /broker-wide, and this broker hosts 2 spaces/.test(none) && (await tryConnect(s.servers, kn)) === "accepted", none);
    // A daemon endpoint on that root composes no step: its takeovers complete as before, and say so once.
    const lines: string[] = [];
    const composed = await brokerRevocationForDaemonEndpoint({ space: s.other, servers: s.servers, tls: false, auth: s.otherAuth, log: (l: string) => lines.push(l) }, s.store, "artifacts");
    await brokerRevocationForDaemonEndpoint({ space: s.other, servers: s.servers, tls: false, auth: s.otherAuth, log: (l: string) => lines.push(l) }, s.store, "artifacts");
    check("a daemon endpoint on a root with no retained seed composes no broker step and warns once with the reason",
      !("revokeAtBroker" in composed) && lines.length === 1 && /do not revoke superseded serve credentials at the broker: no space of this root retained/.test(lines[0]!), { composed: Object.keys(composed), lines });
    // What this root cannot decide or cannot trust is left to the step: the composition does not refuse a takeover
    // with nothing superseded, and the step refuses with the cause once it has keys to revoke.
    const deferred = async (space: string, auth: SpaceAuth, store: SecretStore) => {
      const warned: string[] = [];
      const hooks = await brokerRevocationForDaemonEndpoint({ space, servers: s.servers, tls: false, auth, log: (l: string) => warned.push(l) }, store, "artifacts");
      const step = hooks.revokeAtBroker ? await refusal(hooks.revokeAtBroker([{ key: newIdentity().id, at: Math.floor(Date.now() / 1000) }])) : "no step";
      return { step, warned: warned.length };
    };
    // An unanswered publication an earlier step left is that step's to settle.
    const notePath = join(authDir(s.root), `${spaceSegment(s.other)}.claims-unconfirmed.json`);
    writeFileSync(notePath, JSON.stringify({ v: 1, serverId: "NEARLIER", servers: s.servers, pushKey: newIdentity().id, at: new Date().toISOString() }));
    const noted = await deferred(s.other, s.otherAuth, s.store);
    rmSync(notePath);
    check("with an unanswered earlier publication the step is composed, and refuses on that publication without a warning",
      /never answered/.test(noted.step) && /no space of this root retained/.test(noted.step) && noted.warned === 0, noted);
    // A space with no trust record on the root is not a root without a seed.
    const untrusted = await deferred("nosuchspace", s.auth, s.store);
    check("a space with no trust record composes the step, which refuses naming the missing record", /no trust record for space "nosuchspace"/.test(untrusted.step) && untrusted.warned === 0, untrusted);
    // A stripped signer never hosts the broker: the broker's own root revokes, so this one refuses rather than skip.
    const container = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "brsigner-"));
    mkdirSync(authDir(container), { recursive: true });
    writeFileSync(join(authDir(container), "auth.json"), JSON.stringify(stripSpaceAuth(s.otherAuth)));
    const signer = await deferred(s.other, stripSpaceAuth(s.otherAuth), workspaceSecretStore(container));
    rmSync(container, { recursive: true, force: true });
    check("a stripped-signer root composes the step, which refuses on the stripped signer", /stripped signer/.test(signer.step) && signer.warned === 0, signer);
    // A trust record's own seed is checked like a retained one before any note is written.
    const writes: string[] = [];
    const recording = { identity: { kind: "injected" as const, coordinate: `memory:${s.space}` }, get: async () => undefined, put: async (k: string) => { writes.push(k); }, create: async () => true, delete: async () => {} };
    const kw = await mintCreds(s.auth, newIdentity(), "delivery");
    const wrongOwn = await refusal(revokeUserKeysAtBroker({ ...s.target, store: recording, auth: { ...s.auth, sys: { ...s.auth.sys, signingSeed: foreign.sys.signingSeed } } }, [{ key: credsClaims(kw).sub!, at: Math.floor(Date.now() / 1000) }]));
    check("a trust record whose own system seed does not derive its account refuses, writes no note and revokes nothing",
      /does not derive/.test(wrongOwn) && writes.length === 0 && (await tryConnect(s.servers, kw)) === "accepted", { wrongOwn, writes });
  } catch (e) {
    check("the refusal cells ran to completion", false, (e as Error).stack ?? String(e));
  } finally {
    for (const c of conns) await c.close().catch(() => {});
    await s.cleanup();
  }
}

// The applied-claim record: written on "jwt updated" only, read as not confirmed when missing or unreadable, and a
// note it answers (the same push key on the same run) is cleared instead of refusing.
{
  const s = await stack("memory", "a");
  const conns: NatsConnection[] = [];
  try {
    const recordPath = join(authDir(s.root), `${spaceSegment(s.space)}.claims-applied.json`);
    const notePath = join(authDir(s.root), `${spaceSegment(s.space)}.claims-unconfirmed.json`);
    const noteNow = () => (existsSync(notePath) ? JSON.parse(readFileSync(notePath, "utf8")) as { pushKey?: string } | null : null);
    check("a root with no push has no applied record, and it reads as not confirmed",
      !existsSync(recordPath) && (await readAppliedClaim(s.store, s.space)) === undefined);
    const hold = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: await mintCreds(s.auth, newIdentity(), "delivery"), tls: false }), maxReconnectAttempts: -1 });
    conns.push(hold);
    const runId = hold.info!.server_id;
    const key = async () => [{ key: credsClaims(await mintCreds(s.auth, newIdentity(), "delivery")).sub!, at: Math.floor(Date.now() / 1000) }];
    const first = await refusal(revokeUserKeysAtBroker(s.target, await key()));
    const rec = await readAppliedClaim(s.store, s.space);
    const stored = existsSync(recordPath) ? JSON.parse(readFileSync(recordPath, "utf8")) as Record<string, unknown> : {};
    check("a confirmed push records the claim it applied, the proven server and its push key, with nothing secret, mode 0600, and clears the note",
      first === "ok" && rec?.serverId === runId && rec.accountJwt === (await getSpaceAuth(s.store, s.space))!.account.jwt && /^U/.test(rec.pushKey)
        && JSON.stringify(Object.keys(stored).sort()) === JSON.stringify(["accountJwt", "pushKey", "serverId", "v"])
        && (statSync(recordPath).mode & 0o777) === 0o600 && noteNow() === null, { first, rec, stored });
    // A crash after the record and before the note's clear: the note names this run and carries the record's push key.
    writeFileSync(notePath, JSON.stringify({ v: 1, serverId: runId, servers: s.servers, pushKey: rec!.pushKey, at: new Date().toISOString(), broker: identityRecord(s.proc()!.pid!) }));
    const lines: string[] = [];
    const healedKey = await key();
    const healed = await refusal(revokeUserKeysAtBroker({ ...s.target, log: (l: string) => lines.push(l) }, healedKey));
    await wait(300);
    check("a note the applied record answers (same push key, same run) is cleared and the step publishes without a broker restart",
      healed === "ok" && lines.some((l) => /note cleared/.test(l)) && noteNow() === null && (await readAppliedClaim(s.store, s.space))?.pushKey !== rec!.pushKey, { healed, lines });
    // An answered push A, then an identical unanswered push B: B's note carries its own key, which no record does.
    const recordA = (await readAppliedClaim(s.store, s.space))!;
    const pushB = newIdentity().id;
    writeFileSync(notePath, JSON.stringify({ v: 1, serverId: runId, servers: s.servers, pushKey: pushB, at: new Date().toISOString(), broker: identityRecord(s.proc()!.pid!) }));
    const unmatched = await refusal(revokeUserKeysAtBroker(s.target, await key()));
    check("a note whose push key no record carries refuses as before, keeps the note and leaves the record",
      /never answered/.test(unmatched) && noteNow()?.pushKey === pushB && (await readAppliedClaim(s.store, s.space))?.pushKey === recordA.pushKey, unmatched);
    // A composition's skip, decided under the lock: nothing is re-signed, published or recorded.
    rmSync(notePath);
    const claimBefore = (await getSpaceAuth(s.store, s.space))!.account.jwt;
    const recordBefore = readFileSync(recordPath, "utf8");
    const skipKey = await key();
    let asked: { savedClaimJwt: string; serverId: string } | undefined;
    const skippedOutcome = await revokeUserKeysAtBroker({ ...s.target, skipReason: async (ctx) => { asked = ctx; return "not in the last applied claim"; } }, skipKey);
    check("a skip reason publishes nothing: the outcome names it, the saved claim and the applied record are unchanged, the key still connects",
      "skipped" in skippedOutcome && skippedOutcome.skipped === "not in the last applied claim" && asked?.serverId === runId && asked.savedClaimJwt === claimBefore
        && (await getSpaceAuth(s.store, s.space))!.account.jwt === claimBefore && readFileSync(recordPath, "utf8") === recordBefore && noteNow() === null,
      { skippedOutcome, asked: asked?.serverId });
    writeFileSync(recordPath, "{not json");
    check("an unreadable applied record reads as not confirmed", (await readAppliedClaim(s.store, s.space)) === undefined);
  } catch (e) {
    check("applied record: the cells ran to completion", false, (e as Error).stack ?? String(e));
  } finally {
    for (const c of conns) await c.close().catch(() => {});
    await s.cleanup();
  }
}

// A Manager's admissible mint and its push-or-skip step against a real broker (design cells 2b, 2c, 2o, 2s, 2h).
{
  const s = await stack("memory", "m");
  const conns: NatsConnection[] = [];
  try {
    const now = () => Math.floor(Date.now() / 1000);
    const serve = newIdentity();
    const mintServe = () => mintCreds(s.auth, serve, "delivery");
    const claimSrc = { space: s.space, servers: s.servers, store: s.store };
    // As `cotal up` stores it: the observer the applied-record read and the Manager step prove the server with.
    await s.store.put(membershipObserverCredsKey(s.space, { injected: false, root: s.root }), s.target.observerCreds);
    const lines: string[] = [];
    const admit = () => mintAdmissible({ ...claimSrc, log: (l) => lines.push(l) }, serve.id, mintServe);
    const hold = await connect({ servers: s.servers, ...standaloneConnectOpts({ creds: await mintCreds(s.auth, newIdentity(), "delivery"), tls: false }), maxReconnectAttempts: -1 });
    conns.push(hold);

    // 2c(a): an operator's saved entry with no push since: the applied record lacks it, so a renewal is neither held nor refused.
    await revokeUserKeysAtBroker(s.target, [{ key: newIdentity().id, at: now() }]);
    const saved = (await getSpaceAuth(s.store, s.space))!;
    await replaceSpaceAccountAuth(s.store, { space: s.space, account: (await revokeAccountUser(saved, serve.id, now())).account });
    const t0 = Date.now();
    const unpushed = await admit();
    check("2c(a): an unpushed operator entry is not waited on and the credential connects, as before",
      Date.now() - t0 < 1500 && (await tryConnect(s.servers, unpushed)) === "accepted", { ms: Date.now() - t0 });

    // 2o: another writer's push of that entry: the next mint reads the applied record and waits past it.
    await revokeUserKeysAtBroker(s.target, [{ key: serve.id, at: now(), raise: true }]);
    const applied = accountRevocations((await readAppliedClaim(s.store, s.space))!.accountJwt)[serve.id]!;
    const after = await admit();
    check("2o: after another writer's push, the mint is past that push's cutoff and connects",
      credsClaims(after).iat! > applied && (await tryConnect(s.servers, after)) === "accepted", { iat: credsClaims(after).iat, applied });

    // 2b: a renewal raced against a push held under the claim lock waits for it and mints past its cutoff.
    const slowStore = { ...s.store, identity: s.store.identity, get: s.store.get.bind(s.store), create: s.store.create.bind(s.store), delete: s.store.delete.bind(s.store),
      put: async (k: string, v: string) => { await wait(1_500); return s.store.put(k, v); } } as typeof s.store;
    const pushing = revokeUserKeysAtBroker({ ...s.target, store: slowStore }, [{ key: serve.id, at: now() + 1, raise: true }]);
    await wait(300);
    const raced = await admit();
    await pushing;
    const e2 = accountRevocations((await getSpaceAuth(s.store, s.space))!.account.jwt)[serve.id]!;
    check("2b: a mint during a held push waits for it and is minted past the new cutoff",
      credsClaims(raced).iat! > e2 && (await tryConnect(s.servers, raced)) === "accepted", { iat: credsClaims(raced).iat, e2 });

    // 2s (same root): a second process's push through this root's lock is seen by the next mint.
    const sameRoot = revokeUserKeysAtBroker({ ...s.target, store: workspaceSecretStore(s.root) }, [{ key: serve.id, at: now() + 2, raise: true }]);
    await wait(100);
    const shared = await admit();
    await sameRoot;
    const e3 = accountRevocations((await getSpaceAuth(s.store, s.space))!.account.jwt)[serve.id]!;
    check("2s: a push by another process on this root is waited past, and the mint connects",
      credsClaims(shared).iat! > e3 && (await tryConnect(s.servers, shared)) === "accepted", { iat: credsClaims(shared).iat, e3 });

    // 2h (current record lacks a saved entry 10 minutes ahead): the Manager step skips, and the broker's claim is unchanged.
    const ahead = now() + 600;
    const savedNow = (await getSpaceAuth(s.store, s.space))!;
    const other = newIdentity();
    await replaceSpaceAccountAuth(s.store, { space: s.space, account: (await revokeAccountUser(savedNow, other.id, ahead)).account });
    const before = (await readAppliedClaim(s.store, s.space))!.accountJwt;
    const root = s.root, space = s.space;
    const iid = createManagerInstanceIdentity(root, space, () => ({ instanceId: mintLifecycleUid(), serveIdentity: other })).instanceId;
    const step = await brokerRevocationForManager({ space, servers: s.servers, root, instanceId: iid, log: (l) => lines.push(l) }, s.store);
    await step.brokerPlan!([]);
    const answer = await step.revokeAtBroker!([{ key: other.id, at: now(), raise: true }]);
    check("2h: a saved entry beyond the budget that the broker has not applied is skipped, logged, and nothing is published",
      "skipped" in answer && answer.skipped === "not in the last applied claim" && (await readAppliedClaim(s.store, s.space))!.accountJwt === before
        && lines.some((l) => /may not have applied/.test(l)), { answer, lines: lines.slice(-2) });

    // A saved claim re-signed by a host whose clock ran 10 minutes ahead: a skipping step answers at once, without
    // waiting for that claim's issue time to pass under the claim lock.
    const farAuth = (await getSpaceAuth(s.store, s.space))!;
    const realNow = Date.now;
    let futureJwt: string;
    Date.now = () => realNow() + 600_000;
    try { futureJwt = await addAccountRevocations(farAuth.operator.seed, farAuth.account.jwt, [{ key: newIdentity().id, at: now() }]); }
    finally { Date.now = realNow; }
    await replaceSpaceAccountAuth(s.store, { space: s.space, account: { ...farAuth.account, jwt: futureJwt } });
    const tSkip = Date.now();
    const quick = await revokeUserKeysAtBroker({ ...s.target, skipReason: async () => "cell: skip" }, [{ key: newIdentity().id, at: now() }]);
    check("a skipping step over a saved claim issued 10 minutes ahead answers at once, without waiting for that claim's issue time",
      "skipped" in quick && Date.now() - tSkip < 5_000, { quick, ms: Date.now() - tSkip });
    // The publishing path keeps its wait: a saved claim issued 2 s ahead is published only once its issue time has
    // passed, so the new claim's issue time is later than the saved one's.
    const nearFuture = (await getSpaceAuth(s.store, s.space))!;
    Date.now = () => realNow() + 2_000;
    let nearJwt: string;
    try { nearJwt = await addAccountRevocations(nearFuture.operator.seed, nearFuture.account.jwt, [{ key: newIdentity().id, at: now() }]); }
    finally { Date.now = realNow; }
    await replaceSpaceAccountAuth(s.store, { space: s.space, account: { ...nearFuture.account, jwt: nearJwt } });
    const iatOfClaim = (jwt: string) => JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")).iat as number;
    const t1 = Date.now();
    const published = await revokeUserKeysAtBroker(s.target, [{ key: newIdentity().id, at: now() }]);
    check("a publishing step still waits out a saved claim issued ahead, and its claim is issued after it",
      "applied" in published && Date.now() - t1 >= 1_000 && iatOfClaim(published.accountJwt) > iatOfClaim(nearJwt), { ms: Date.now() - t1 });
  } catch (e) {
    check("manager mint cells: the cells ran to completion", false, (e as Error).stack ?? String(e));
  } finally {
    for (const c of conns) await c.close().catch(() => {});
    await s.cleanup();
  }
}

// Pruning: a key recorded single-use is spent once its one JWT is past its expiry by the broker's clock. A
// spent key is neither added nor kept; every other entry is kept.
{
  const s = await stack("memory", "n");
  try {
    const now = () => Math.floor(Date.now() / 1000);
    const past = now() - REVOCATION_PRUNE_MARGIN_SEC - 60, later = now() + 3600;
    const [kSpent, kLive, kPlain, kRaise, kOld, kNew] = Array.from({ length: 6 }, () => newIdentity().id);
    const revoked = async () => accountRevocations((await getSpaceAuth(s.store, s.space))!.account.jwt);
    await recordSingleUseKey(s.store, s.space, kSpent, past);
    await recordSingleUseKey(s.store, s.space, kLive, later);
    await recordSingleUseKey(s.store, s.space, kOld, later);
    const first = await refusal(revokeUserKeysAtBroker(s.target, [
      { key: kSpent, at: now() }, { key: kLive, at: later }, { key: kPlain, at: past }, { key: kRaise, at: past, raise: true }, { key: kOld, at: now() },
    ]));
    const one = await revoked();
    check("a spent single-use key is not added; a live one, an unrecorded one and a raised one are",
      first === "ok" && one[kSpent] === undefined && one[kLive] === later && one[kPlain] === past && one[kRaise] === past && one[kOld] !== undefined, { first, one });
    // Time passes for kOld's one JWT; the next step, as a takeover replanning every historical key, names it again.
    await recordSingleUseKey(s.store, s.space, kOld, past);
    const lines: string[] = [];
    const second = await refusal(revokeUserKeysAtBroker({ ...s.target, log: (l: string) => lines.push(l) }, [{ key: kOld, at: now() }, { key: kNew, at: now() }]));
    const two = await revoked();
    check("a later step prunes the spent entry, does not add it back, and keeps every other entry",
      second === "ok" && two[kOld] === undefined && two[kNew] !== undefined && two[kLive] === later && two[kPlain] === past && two[kRaise] === past
        && lines.some((l) => /1 spent entry pruned/.test(l)), { second, two, lines });
    // Keys are checked before any is set aside as spent: a spent key named twice still refuses.
    const twice = await refusal(revokeUserKeysAtBroker(s.target, [{ key: kSpent, at: now() }, { key: kSpent, at: now() }]));
    check("a key named twice refuses before anything is set aside as spent", /distinct user key/.test(twice), twice);
    // A record that does not read refuses, and the claim is not touched.
    const before = (await getSpaceAuth(s.store, s.space))!.account.jwt;
    await s.store.put(singleUseKeyKey(s.space, kLive), "{not json");
    const corrupt = await refusal(revokeUserKeysAtBroker(s.target, [{ key: newIdentity().id, at: now() }]));
    check("an unreadable single-use record refuses and leaves the claim as it was",
      /not well formed/.test(corrupt) && (await getSpaceAuth(s.store, s.space))!.account.jwt === before, corrupt);
  } catch (e) {
    check("the pruning cells ran to completion", false, (e as Error).stack ?? String(e));
  } finally {
    await s.cleanup();
  }
}

finish();
if (passed() + failed() !== EXPECTED_CELLS) {
  console.error(`expected ${EXPECTED_CELLS} cells, ran ${passed() + failed()}`);
  process.exitCode = 1;
}
