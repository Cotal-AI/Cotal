/**
 * The live stack the frozen-registration heal suite runs on: one nats-server rendered from a root on disk
 * (so a registration composes the broker step and attributes its freeze), the delivery daemon serving
 * `artifacts`, two agents sharing one channel with a posted artifact, an admin on the delivery-admin rail,
 * and a store whose reads and writes can be held per caller (the S6 race).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, CotalEndpoint, DEV_OWNER, composeSpaceAuth, confirmAttach, createBrokerAuth, createSpaceAccountAuth,
  epAuthBucket, epgateKey, fetchArtifact, idFromCreds, isReachable, mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds,
  newIdentity, parseEndpointGate, provisionAgentDurables, putArtifact, recordsBucket, serverConfig, setupSpaceStreams, type EndpointGateRow, type SecretStore, type SpaceAuth, type SpecStream,
} from "@cotal-ai/core";
import {
  ARTIFACT_DATA_CREDS_KIND, DAEMON_ENDPOINT_BOOTSTRAPS, NATS_PIDFILE, bootstrapDaemonEndpoint, connectionEvictorCredsKey, renewDaemonEndpoint, deliveryCredsKey, getSpaceAuth, membershipObserverCredsKey,
  membershipRwCredsKey, putSpaceAuth, readDaemonEndpointInstanceId, recordMesh, retainSystemSigningSeed, workspaceSecretStore, writePidPair,
} from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { startDeliveryService } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";

export const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const refusal = (p: Promise<unknown>): Promise<string> => p.then(() => "ok", (e: Error) => e.message);
export const spec = () => DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!();

/** A one-shot hold on one caller's read or write of one endpoint material kind. */
export class Hold {
  readonly reached: Promise<void>;
  private arrive!: () => void;
  private release!: () => void;
  private readonly gate: Promise<void>;
  used = false;
  constructor(readonly match: (who: string, op: "get" | "put", kind: string, key: string) => boolean) {
    this.reached = new Promise((r) => { this.arrive = r; });
    this.gate = new Promise((r) => { this.release = r; });
  }
  async pass(who: string, op: "get" | "put", kind: string, key: string): Promise<void> {
    if (this.used || !this.match(who, op, kind, key)) return;
    this.used = true;
    this.arrive();
    await this.gate;
  }
  open(): void { this.release(); }
}

/** The root's own store, seen by one named caller; every hold in `holds` applies to it. Writes that a
 *  `failPut` names throw once. The view keeps the root's identity unless `identity` names another, so
 *  the signer side stays a root on disk. */
export function heldView(store: SecretStore, who: string, holds: Hold[], failPut: Set<string>, identity?: SecretStore["identity"]): SecretStore {
  const kindOf = (k: string) => k.includes(`/endpoints/${ARTIFACTS_ENDPOINT}/`) ? k.split("/").pop()! : "";
  return new Proxy(store, {
    get(target, prop, recv) {
      if (prop === "get") return async (k: string) => { for (const h of holds) await h.pass(who, "get", kindOf(k), k); return target.get(k); };
      if (prop === "put") return async (k: string, v: string) => {
        for (const h of holds) await h.pass(who, "put", kindOf(k), k);
        const tag = `${who}:${kindOf(k)}`;
        if (failPut.delete(tag)) throw new Error(`the store refused ${kindOf(k)} for ${who} (test fault)`);
        return target.put(k, v);
      };
      if (prop === "identity" && identity !== undefined) return identity;
      const v = Reflect.get(target, prop, recv);
      return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
  });
}

export interface Stack {
  root: string;
  space: string;
  servers: string;
  auth: SpaceAuth;
  store: SecretStore;
  holds: Hold[];
  failPut: Set<string>;
  target: (who: string, ttl?: number) => { auth: SpaceAuth; servers: string; space: string; store: SecretStore; log: (l: string) => void; registrationExecutorTtlSec?: number };
  logs: string[];
  /** When each logged line arrived (Unix ms), in the order of `logs`. */
  logTimes: number[];
  admin: CotalEndpoint;
  fetch: () => Promise<string>;
  serveState: (timeoutMs?: number) => Promise<Record<string, unknown> | string>;
  gate: () => Promise<{ row: EndpointGateRow; revision: number } | undefined>;
  authKv: () => Promise<KV>;
  recordsKv: () => Promise<KV>;
  recordsStream: () => Promise<SpecStream>;
  observerCreds: () => Promise<string>;
  instanceId: () => Promise<string>;
  restartDaemon: () => Promise<void>;
  restartBroker: () => Promise<void>;
  savedAuth: () => Promise<SpaceAuth>;
  close: () => Promise<void>;
}

/** Bring up one root with its broker, the daemon and a posted artifact. `ttl` is the registration
 *  executors' test lifetime in seconds. */
export async function stack(label: string, ttl: number): Promise<Stack> {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `${SMOKE_BROKER_TOKEN}frh-`));
  mkdirSync(join(root, ".cotal"), { recursive: true, mode: 0o700 });
  // The machine registry this stack writes is its own, under its root, so it is removed with the root.
  process.env.COTAL_HOME = join(root, "home");
  mkdirSync(process.env.COTAL_HOME, { recursive: true, mode: 0o700 });
  const port = await pickFreePort();
  const servers = `nats://127.0.0.1:${port}`;
  const broker = await createBrokerAuth(`frh-${label}`);
  const space = `frh${label}${Date.now()}`;
  const auth = composeSpaceAuth(broker, await createSpaceAccountAuth(broker, space));
  const rootStore = workspaceSecretStore(root);
  await putSpaceAuth(rootStore, auth);
  await retainSystemSigningSeed(rootStore, auth);
  const composition = { injected: false as const, root };
  const conf = join(root, "server.conf");
  let proc: ChildProcess | undefined;
  let releaseBroker: (() => void) | undefined;
  const startBroker = async () => {
    const saved = (await getSpaceAuth(rootStore, space))!;
    writeFileSync(conf, serverConfig(broker, [{ space, account: saved.account }], { transport: { kind: "plaintext" }, port, storeDir: join(root, "js") }));
    proc = spawn("nats-server", ["-c", conf], { stdio: "ignore" });
    releaseBroker = teardownOnSignal(proc, root);
    writePidPair(join(root, ".cotal", NATS_PIDFILE), proc.pid!);
    for (let i = 0; i < 50 && !(await isReachable(servers)); i++) await wait(100);
  };
  await startBroker();
  recordMesh({ space, server: servers, root, mode: "auth", origin: "up", ts: new Date().toISOString() });
  await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  await rootStore.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await rootStore.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await rootStore.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await rootStore.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  const holds: Hold[] = [];
  const failPut = new Set<string>();
  const logs: string[] = [];
  const logTimes: number[] = [];
  let restarts = 0;
  // A hosted daemon takes an injected store. It reads the root's own entries (the material keys are the
  // same in both compositions), while the signer side below keeps the root identity, so a registration
  // composes the broker step and attributes its freeze.
  const daemonIdentity = { kind: "injected" as const, coordinate: `frh:${space}` };
  const startDaemon = () => startDeliveryService({
    context: { accountPublicKey: auth.account.pub, lifecycleUid: `frh-${restarts++}` },
    space, servers, store: heldView(rootStore, "daemon", holds, failPut, daemonIdentity), storeIdentity: daemonIdentity, stateDir: join(root, `state-${restarts}`), endpoints: [ARTIFACTS_ENDPOINT],
  });
  let daemon = await startDaemon();
  const target = (who: string, t = ttl) => ({ auth, servers, space, store: heldView(rootStore, who, holds, failPut), log: (l: string) => { logs.push(`${who}: ${l}`); logTimes.push(Date.now()); }, registrationExecutorTtlSec: t });
  await bootstrapDaemonEndpoint(target("setup"), spec());

  const eps: CotalEndpoint[] = [];
  const channel = `work.${label}`;
  const agent = async (actor: string) => {
    const uid = mintLifecycleUid();
    const provId = newIdentity();
    const prov = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, provId, "provisioner"), channels: [], consume: false, watchPresence: false, registerPresence: false, watchChannels: false,
      card: { id: provId.id, name: "prov", kind: "agent" } });
    prov.on("error", () => {}); await prov.start();
    await provisionAgentDurables(prov, { owner: DEV_OWNER, actor, lifecycleUid: uid }, { subscribe: [], allowSubscribe: [channel] });
    await prov.stop();
    const id = newIdentity();
    const creds = await mintCreds(auth, id, "agent", { principal: { owner: DEV_OWNER, actor }, lifecycleUid: uid, allowSubscribe: [channel], allowPublish: [channel], capabilities: [ARTIFACTS_CAPABILITY] });
    const ep = new CotalEndpoint({ space, servers, creds, lifecycleUid: uid, channels: [], allowSubscribe: [channel], watchChannels: false, watchPresence: false, registerPresence: false,
      card: { id: id.id, owner: DEV_OWNER, actor, name: actor, kind: "agent" } });
    ep.on("error", () => {}); await ep.start(); eps.push(ep);
    return ep;
  };
  const alice = await agent("alice"), bob = await agent("bob");
  const bytes = new TextEncoder().encode(`frh ${label} `.repeat(200));
  const put = await putArtifact(alice, bytes, { name: "x.bin", mediaType: "application/octet-stream" });
  const post = await alice.multicastWithAck("x", { channel, parts: [{ kind: "artifact", name: "x.bin", mediaType: "application/octet-stream", digest: put.digest, size: put.size }] });
  await confirmAttach(alice, { digest: put.digest, channel, seq: post.seq });
  const adminId = newIdentity();
  const admin = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, adminId, "endpoint-evictor", { expiresInSeconds: 3600 }),
    card: { id: adminId.id, name: "admin", kind: "endpoint" }, channels: [], consume: false, watchChannels: false, watchPresence: false, registerPresence: false });
  admin.on("error", () => {}); await admin.start(); eps.push(admin);

  const instanceId = async () => (await readDaemonEndpointInstanceId(rootStore, space, ARTIFACTS_ENDPOINT))!;
  let execNc: NatsConnection | undefined;
  let execFor: string | undefined;
  const executorNc = async () => {
    const iid = await instanceId();
    if (!execNc || execNc.isClosed() || execFor !== iid) {
      await execNc?.close().catch(() => {});
      execFor = iid;
      const creds = await mintCreds(auth, newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: ARTIFACTS_ENDPOINT, instanceId: iid }, expiresInSeconds: 3600 });
      execNc = await connect({ servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` });
    }
    return execNc;
  };
  const authKv = async () => new Kvm(await executorNc()).open(epAuthBucket(space));
  const recordsKv = async () => new Kvm(await executorNc()).open(recordsBucket(space));
  const recordsStream = async (): Promise<SpecStream> => ({ jsm: await jetstreamManager(await executorNc()), bucket: recordsBucket(space) });
  return {
    root, space, servers, auth, store: rootStore, holds, failPut, target, logs, logTimes, admin,
    fetch: () => fetchArtifact(bob, put.digest, channel).then((r) => (Buffer.from(r.bytes).equals(Buffer.from(bytes)) ? "ok" : "wrong bytes"), (e: Error) => `FAILED: ${e.message}`),
    serveState: async (timeoutMs = 2_000) => {
      try {
        const r = await admin.requestDeliveryAdmin("serveState", { endpoint: ARTIFACTS_ENDPOINT }, timeoutMs);
        return r.ok ? r.data as Record<string, unknown> : `refused: ${r.error}`;
      } catch (e) { return `unanswered: ${(e as Error).message}`; }
    },
    gate: async () => {
      const kv = await authKv();
      const key = epgateKey(ARTIFACTS_ENDPOINT, await instanceId());
      const e = await kv.get(key);
      return e ? { row: parseEndpointGate(e.value, key), revision: e.revision } : undefined;
    },
    authKv, recordsKv, recordsStream, instanceId,
    observerCreds: async () => (await rootStore.get(membershipObserverCredsKey(space, composition)))!,
    restartDaemon: async () => { await daemon.close().catch(() => {}); daemon = await startDaemon(); },
    restartBroker: async () => { releaseBroker?.(); await wait(400); await startBroker(); },
    savedAuth: async () => (await getSpaceAuth(rootStore, space))!,
    close: async () => {
      for (const e of eps) await e.stop().catch(() => {});
      await execNc?.close().catch(() => {});
      await daemon.close().catch(() => {});
      releaseBroker?.();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** Run S6 on `s`: a registration and a concurrent renewal, with the registration's data-credential put
 *  and the daemon's data-credential read held, released 500 ms apart. Resolves once both returned and
 *  the gate is frozen. With `keepRailHeld`, a later adoption is held on the daemon's data read before
 *  return and the returned function releases it. */
export async function freezeByS6(s: Stack, opts: { keepRailHeld?: boolean } = {}): Promise<{ reg: string; ren: string; releaseRail?: () => void }> {
  const g = new Hold((w, op, k) => w === "reg" && op === "put" && k === ARTIFACT_DATA_CREDS_KIND);
  const gd = new Hold((w, op, k) => w === "daemon" && op === "get" && k === ARTIFACT_DATA_CREDS_KIND);
  s.holds.splice(0, s.holds.length, g, gd);
  const reg = refusal(bootstrapDaemonEndpoint(s.target("reg"), spec()));
  const ren = refusal(renewDaemonEndpoint(s.target("ren"), spec()));
  await Promise.race([Promise.all([g.reached, gd.reached]), wait(60_000)]);
  g.open(); await wait(500); gd.open();
  const out = { reg: await reg, ren: await ren };
  s.holds.splice(0);
  if (!opts.keepRailHeld) return out;
  return { ...out, releaseRail: holdNextAdoption(s) };
}

/** Hold the daemon's next adoption on its data-credential read, which keeps the delivery-admin rail's
 *  serial chain behind it. Returns the release. */
export function holdNextAdoption(s: Stack): () => void {
  const railHold = new Hold((w, op, k) => w === "daemon" && op === "get" && k === ARTIFACT_DATA_CREDS_KIND);
  s.holds.push(railHold);
  return () => railHold.open();
}
