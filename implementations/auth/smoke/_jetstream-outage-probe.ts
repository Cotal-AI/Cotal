import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager, JetStreamApiError, type MsgRequest } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { connect, credsAuthenticator, tokenAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { fromPublic, fromSeed } from "@nats-io/nkeys";
import {
  MEMBERSHIP_INBOX_PREFIX, connzRequestSubject, createEndpointStreams, createSpaceAuth, credRowKey, epAuthBucket,
  isReachable, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, recordsBucket,
  serverConfig, setupSpaceStreams, userInboxConnId, type SecretStore, type SecretStoreIdentity,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { cotalAuthProvider, establishIdpSession, grantActor, ledgerRowFilename, managedActorLedgerDir, type DeviceLoginPrompt } from "@cotal-ai/auth";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { bootDeliveryDaemon } from "../../manager/smoke/_boot-delivery.js";

type BrokerSeat = { cid: number; name: string; authorized_user: string; start: string; stop?: string; reason?: string };

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(timeoutMs: number, fn: () => Promise<T | undefined>, stepMs = 200): Promise<T | undefined> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v !== undefined) return v;
    await wait(stepMs);
  }
  return fn();
}

interface ClusterHarness {
  ports: number[];
  confs: string[];
  procs: Array<ChildProcess | undefined>;
  releases: Array<(() => void) | undefined>;
  stopPeers(): Promise<void>;
  startPeers(): Promise<void>;
  closeAll(): Promise<void>;
}

async function startThreeNodeCluster(
  clusterDir: string,
  port0: number,
  auth: Awaited<ReturnType<typeof createSpaceAuth>>,
  extraAccounts: Array<{ pub: string; jwt: string }>,
): Promise<ClusterHarness> {
  const ports = [port0, await pickFreePort(), await pickFreePort()];
  const cports = [await pickFreePort(), await pickFreePort(), await pickFreePort()];
  const routes = cports.map((p) => `"nats://127.0.0.1:${p}"`).join(", ");
  const confs = ports.map((p, i) => {
    const file = join(clusterDir, `n${i}.conf`);
    const storeDir = join(clusterDir, `js-${i}`);
    mkdirSync(storeDir, { recursive: true });
    const cfg = serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: p, storeDir, extraAccounts })
      + `\nserver_name: "n${i}"\ncluster {\n  name: "fsb-js-outage"\n  host: 127.0.0.1\n  port: ${cports[i]}\n  routes: [${routes}]\n}\n`;
    writeFileSync(file, cfg);
    return file;
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_")));
  const procs: Array<ChildProcess | undefined> = [undefined, undefined, undefined];
  const releases: Array<(() => void) | undefined> = [undefined, undefined, undefined];
  const launch = (i: number) => {
    const proc = spawn("nats-server", ["-c", confs[i]!], { env, stdio: "ignore" });
    procs[i] = proc;
    releases[i] = teardownOnSignal(proc);
  };
  for (let i = 0; i < 3; i++) launch(i);
  for (const p of ports) {
    assert(await until(15_000, async () => (await isReachable(`nats://127.0.0.1:${p}`)) ? true : undefined, 100), `broker on ${p} did not start`);
  }
  return {
    ports, confs, procs, releases,
    async stopPeers() {
      for (const i of [1, 2]) {
        if (procs[i]) await killAndAwaitExit(procs[i]!, "SIGKILL");
        releases[i]?.();
        procs[i] = undefined;
        releases[i] = undefined;
      }
    },
    async startPeers() {
      for (const i of [1, 2]) if (!procs[i]) launch(i);
      for (const i of [1, 2])
        assert(await until(15_000, async () => (await isReachable(`nats://127.0.0.1:${ports[i]}`)) ? true : undefined, 100), `peer n${i} did not restart`);
    },
    async closeAll() {
      for (const i of [0, 1, 2]) {
        if (procs[i]) await killAndAwaitExit(procs[i]!, "SIGKILL");
        releases[i]?.();
        procs[i] = undefined;
        releases[i] = undefined;
      }
    },
  };
}

function describeJsError(e: unknown): string {
  if (e instanceof JetStreamApiError) return `JetStreamApiError(status=${e.status},apiCode=${e.apiError().code},errCode=${e.code})`;
  return `${(e as Error)?.name ?? "Error"}:${(e as Error)?.message ?? String(e)}`;
}

async function scaleStreamToR3(jsm: Awaited<ReturnType<typeof jetstreamManager>>, streamName: string): Promise<void> {
  const updated = await until(30_000, async () => {
    try {
      const cur = await jsm.streams.info(streamName);
      if (cur.config.num_replicas !== 3) await jsm.streams.update(streamName, { ...cur.config, num_replicas: 3 });
      const recheck = await jsm.streams.info(streamName);
      return recheck.config.num_replicas === 3 ? true : undefined;
    } catch { return undefined; }
  }, 400);
  assert(updated, `stream ${streamName} could not be updated to num_replicas=3`);
  const settled = await until(30_000, async () => {
    const info = await jsm.streams.info(streamName).catch(() => undefined);
    const replicas = (info?.cluster?.replicas ?? []).filter((r) => r.current).length;
    return info?.config.num_replicas === 3 && info?.cluster?.leader && replicas === 2 ? true : undefined;
  }, 250);
  assert(settled, `stream ${streamName} did not settle at num_replicas=3 with leader + 2 current replicas`);
}

async function ensureLeaderOnPeer(
  nc: NatsConnection,
  jsm: Awaited<ReturnType<typeof jetstreamManager>>,
  streamName: string,
): Promise<string> {
  const moved = await until(20_000, async () => {
    const info = await jsm.streams.info(streamName).catch(() => undefined);
    if (info?.cluster?.leader && info.cluster.leader !== "n0") return info.cluster.leader;
    await nc.request(`$JS.API.STREAM.LEADER.STEPDOWN.${streamName}`, new Uint8Array(0), { timeout: 2_000 }).catch(() => {});
    await wait(250);
    const after = await jsm.streams.info(streamName).catch(() => undefined);
    return after?.cluster?.leader && after.cluster.leader !== "n0" ? after.cluster.leader : undefined;
  }, 250);
  assert(moved, `stream ${streamName} leader did not move off n0 onto n1/n2`);
  return moved;
}

async function waitForLeaderlessGetError(
  jsm: Awaited<ReturnType<typeof jetstreamManager>>,
  streamName: string,
  req: MsgRequest,
): Promise<string> {
  const err = await until(15_000, async () => {
    try {
      await jsm.streams.getMessage(streamName, req);
      return undefined;
    } catch (e) {
      return describeJsError(e);
    }
  }, 200);
  assert(err, `${streamName} MSG.GET did not fail on follower n0 after n1+n2 were killed`);
  return err;
}

export async function runJetStreamOutageProbe(opts: {
  port0: number;
  server: string;
  space: string;
  dir: string;
  home: string;
  store: SecretStore & { identity: SecretStoreIdentity };
  idpBase: string;
  clientId: string;
  approve: (code: string) => Promise<void>;
  spawnAuthService: () => ChildProcess;
  waitAuthReady: () => Promise<void>;
  agentExchange: (actor: string, actorToken: string, owner: string) => Promise<{ status: number; body: { token?: string; error?: string } }>;
}): Promise<void> {
  const clusterDir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}js-c3-`));
  const auth = await createSpaceAuth(opts.space);
  const prepared = await cotalAuthProvider.prepareServer({
    store: opts.store, space: opts.space, operatorSeed: auth.operator.seed,
    account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed }, dir: opts.dir, idpUrl: opts.idpBase,
  });
  const cluster = await startThreeNodeCluster(clusterDir, opts.port0, auth, prepared.extraAccounts);
  let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
  let authChild: ChildProcess | undefined;
  let adminNc: NatsConnection | undefined;
  let observerNc: NatsConnection | undefined;
  const seatConns: NatsConnection[] = [];
  try {
    const godId = newIdentity();
    const godCreds = fmtCreds(
      await encodeUser("js-probe-admin", fromPublic(godId.id), fromPublic(auth.account.pub), { pub: { allow: [">"] }, sub: { allow: [">"] } },
        { signer: fromSeed(new TextEncoder().encode(auth.account.signingSeed)) }),
      fromSeed(new TextEncoder().encode(godId.seed)),
    );
    adminNc = await connect({ servers: opts.server, ignoreClusterUpdates: true, authenticator: credsAuthenticator(godCreds), reconnect: true, maxReconnectAttempts: -1 });
    const jsm = await until(45_000, async () => jetstreamManager(adminNc!).catch(() => undefined), 400);
    assert(jsm, "3-node JetStream cluster did not form");
    assert(await until(45_000, async () => {
      try { await jsm.streams.add({ name: "READY", subjects: ["ready.>"], num_replicas: 3 }); return true; }
      catch { return undefined; }
    }, 400), "3-node cluster could not host a 3-replica stream");
    await jsm.streams.delete("READY");

    await setupSpaceStreams({ servers: opts.server, space: opts.space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    await createEndpointStreams(jsm, new Kvm(adminNc), opts.space);
    delivery = await bootDeliveryDaemon({ space: opts.space, servers: opts.server, auth, reloadStoreIdentity: opts.store.identity });
    authChild = opts.spawnAuthService();
    await opts.waitAuthReady();
    await establishIdpSession({ dir: opts.home, idpUrl: opts.idpBase, clientId: opts.clientId, onPrompt: (p: DeviceLoginPrompt) => opts.approve(p.userCode) });
    const owner = await cotalAuthProvider.ownerForLogin({ store: opts.store, dir: opts.dir, space: opts.space });
    grantActor(opts.dir, { owner, actor: "cli", scope: ["spawn", "role:worker"], allowSubscribe: ["general"], allowPublish: ["general"], label: "js-outage operator" });

    observerNc = await connect({ servers: opts.server, ignoreClusterUpdates: true, maxReconnectAttempts: 0, inboxPrefix: MEMBERSHIP_INBOX_PREFIX,
      authenticator: credsAuthenticator(new TextEncoder().encode(await mintMembershipObserverCreds(auth, newIdentity()))) });
    let connzSeq = 0;
    const readSeats = async (closed: boolean): Promise<BrokerSeat[]> => {
      const inbox = `${MEMBERSHIP_INBOX_PREFIX}.jsprobe.${process.pid}.${++connzSeq}`;
      const seats: BrokerSeat[] = [];
      await new Promise<void>((resolve) => {
        const sub = observerNc!.subscribe(inbox, {
          callback: (_err, msg) => {
            try {
              const conns = msg.json<{ data?: { connections?: BrokerSeat[] } }>().data?.connections ?? [];
              seats.push(...conns);
            } catch { /* ignore malformed */ }
          },
        });
        observerNc!.publish(connzRequestSubject(auth.account.pub), JSON.stringify({ auth: true, limit: 1024, state: closed ? 1 : 0 }), { reply: inbox });
        setTimeout(() => { try { sub.unsubscribe(); } catch { /* ignore */ } resolve(); }, 120);
      });
      return seats;
    };

    const provisionAndDial = async (actor: string, shortRootExpMs?: number) => {
      const uid = mintLifecycleUid();
      const files = await cotalAuthProvider.grantAgent({
        store: opts.store, dir: opts.dir, space: opts.space, owner, actor, lifecycleUid: uid,
        scope: [], allowSubscribe: ["general"], allowPublish: ["general"], parent: `${owner}.cli`,
        custody: { kind: "local-manager", instanceId: mintLifecycleUid() },
      });
      const ex = await opts.agentExchange(actor, files.actorToken, owner);
      assert.equal(ex.status, 200);
      const token = ex.body.token!;
      if (shortRootExpMs !== undefined) {
        const { act } = JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString()) as { act: { credentialId: string } };
        const kv = await new Kvm(adminNc!).open(epAuthBucket(opts.space));
        const key = credRowKey(uid, act.credentialId);
        const cur = await kv.get(key);
        assert(cur);
        await kv.update(key, JSON.stringify({ ...cur.json<Record<string, unknown>>(), exp: shortRootExpMs }), cur.revision);
      }
      const name = userInboxConnId(owner, actor);
      const nc = await connect({ servers: opts.server, name, inboxPrefix: `_INBOX_${name}`, reconnect: false, ignoreClusterUpdates: true,
        authenticator: [credsAuthenticator(new TextEncoder().encode(files.sentinelCreds)), tokenAuthenticator(token)] });
      seatConns.push(nc);
      const seat = await until(5_000, async () => (await readSeats(false)).find((s) => s.name === name));
      assert(seat, `seat ${actor} did not appear in CONNZ`);
      return { seat, uid, rowFile: join(managedActorLedgerDir(opts.dir), ledgerRowFilename(owner, actor)) };
    };

    const healthy = await provisionAndDial("js_healthy");
    const revokedKick = await provisionAndDial("js_revoked_kick");

    // Phase 1: scale KV_records and KV_auth to R3 while all 3 peers are healthy, ensure both Raft
    // stream leaders sit on n1/n2, dial the 7s short-deadline seat, then SIGKILL n1+n2 so n0 is an
    // isolated follower with no quorum and every MSG.GET fails while auth-service sweeps n0.
    const recordsStream = `KV_${recordsBucket(opts.space)}`;
    const authStream = `KV_${epAuthBucket(opts.space)}`;
    await scaleStreamToR3(jsm, recordsStream);
    await scaleStreamToR3(jsm, authStream);
    await ensureLeaderOnPeer(adminNc, jsm, recordsStream);
    const revokedExp = await provisionAndDial("js_revoked_exp", Date.now() + 7_000);
    await ensureLeaderOnPeer(adminNc, jsm, authStream);
    await cluster.stopPeers();
    const recordsLeaderlessErr = await waitForLeaderlessGetError(jsm, recordsStream, { last_by_subj: `$KV.${recordsBucket(opts.space)}.lifecycle.${owner}.js_healthy` });
    const authLeaderlessErr = await waitForLeaderlessGetError(jsm, authStream, { seq: 1 });
    console.log(`real-broker leaderless MSG.GET errors on n0: records=${recordsLeaderlessErr} auth=${authLeaderlessErr}`);

    rmSync(revokedExp.rowFile);
    rmSync(revokedKick.rowFile);
    const expClosed = await until(12_000, async () => (await readSeats(true)).find((s) => s.cid === revokedExp.seat.cid), 250);
    assert(expClosed?.stop, "revoked seat must still close at its broker deadline during a JetStream outage");
    assert.equal(expClosed.reason, "Authentication Expired");
    assert((await readSeats(false)).some((s) => s.cid === healthy.seat.cid),
      "healthy seat must retain its original socket across the entire leaderless JetStream outage");

    // Phase 2: also test a real broker started WITHOUT JetStream enabled (`nats-server` with no
    // `jetstream {}` block) to verify the exact `$JS.API` error on a non-JetStream broker (`503` /
    // `NoRespondersError`) and confirm `connectReaderDefinitiveRefusal` classifies it as retryable.
    {
      const noJsPort = await pickFreePort();
      const noJsConf = join(clusterDir, "no-js.conf");
      const baseCfg = serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: noJsPort, storeDir: join(clusterDir, "unused-js"), extraAccounts: prepared.extraAccounts })
        .replace(/^jetstream \{[^\n]*\}\n?/m, "");
      writeFileSync(noJsConf, baseCfg);
      const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_")));
      const noJsProc = spawn("nats-server", ["-c", noJsConf], { env, stdio: "ignore" });
      const releaseNoJs = teardownOnSignal(noJsProc);
      try {
        assert(await until(10_000, async () => (await isReachable(`nats://127.0.0.1:${noJsPort}`)) ? true : undefined, 100), "no-JetStream broker did not start");
        const noJsNc = await connect({ servers: `nats://127.0.0.1:${noJsPort}`, authenticator: credsAuthenticator(godCreds), maxReconnectAttempts: 0 });
        try {
          const { connectReaderDefinitiveRefusal } = await import("../src/connect-reader.js");
          let caught: unknown;
          try {
            const noJsJsm = await jetstreamManager(noJsNc, { checkAPI: false });
            await noJsJsm.streams.getMessage(authStream, { seq: 1 });
          } catch (e) { caught = e; }
          assert(caught, "MSG.GET against a non-JetStream broker must fail");
          assert.equal(connectReaderDefinitiveRefusal(caught), false, `non-JetStream broker error ${describeJsError(caught)} must NOT be treated as a definitive refusal`);
          console.log(`real non-JetStream broker MSG.GET error: ${describeJsError(caught)} (definitiveRefusal=false)`);
        } finally { await noJsNc.close().catch(() => {}); }
      } finally {
        await killAndAwaitExit(noJsProc, "SIGKILL").catch(() => {});
        releaseNoJs();
      }
    }

    const recoveryErrors = new Set<string>();
    let sawTransient10059 = false;
    let probing = true;
    const probeLoop = (async () => {
      while (probing) {
        for (const op of [
          () => jsm.streams.info(authStream),
          () => jsm.streams.getMessage(authStream, { seq: 1 }),
        ]) {
          try { await op(); }
          catch (e) {
            recoveryErrors.add(describeJsError(e));
            if (e instanceof JetStreamApiError && (e.status === 404 || e.code === 10059)) sawTransient10059 = true;
          }
        }
        await wait(10);
      }
    })();
    await cluster.startPeers();
    const kicked = await until(25_000, async () => (await readSeats(true)).find((s) => s.cid === revokedKick.seat.cid), 250);
    probing = false;
    await probeLoop;
    assert(kicked?.stop && kicked.reason === "Kicked",
      `revoked longer-lived seat must be Kicked once JetStream recovers quorum (got ${JSON.stringify(kicked)})`);
    assert((await readSeats(false)).some((s) => s.cid === healthy.seat.cid),
      "healthy seat must retain its original socket through JetStream cluster recovery and sibling eviction");
    console.log(`JetStream cluster recovery probe observed errors=${JSON.stringify([...recoveryErrors])} transient404or10059=${sawTransient10059}`);
  } finally {
    for (const nc of seatConns) await nc.close().catch(() => {});
    await observerNc?.close().catch(() => {});
    await adminNc?.close().catch(() => {});
    await delivery?.stop().catch(() => {});
    if (authChild?.pid) await killAndAwaitExit(authChild, "SIGKILL").catch(() => {});
    await cluster.closeAll();
    rmSync(clusterDir, { recursive: true, force: true });
  }
}
