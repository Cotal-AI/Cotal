import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createConnection, createServer, type Socket } from "node:net";
import { createRunSpec, credentialIdOf, epAuthBucket, epcredRowKey, lifecycleHeadKey, mintLifecycleUid, nativeNkeySigner,
  newIdentity, openRecordsBucket, recordAtomicKey, recordRunProgram, recordSpecKey, recordsBucket, RECORD_KINDS,
  remoteManagerServePrincipal, standaloneConnectOpts, writeRunStatus, type CredentialLedgerRow, type SpaceAuth } from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import { encodeUser, fmtCreds } from "@nats-io/jwt";
import { Kvm } from "@nats-io/kv";
import { fromPublic } from "@nats-io/nkeys";
import { connect } from "@nats-io/transport-node";

/** A loopback-only transport path. Delay chunks concurrently so this models propagation, not a byte-rate cap. */
export async function brokerLatency(broker: string, rtt: () => number) {
  const upstream = new URL(broker);
  assert.equal(upstream.hostname, "127.0.0.1");
  const sockets = new Set<Socket>();
  let recordsBatchRequests = 0;
  const server = createServer(client => {
    const target = createConnection({ port: Number(upstream.port), host: upstream.hostname });
    const timers = new Set<NodeJS.Timeout>();
    const close = () => {
      for (const timer of timers) clearTimeout(timer);
      for (const socket of [client, target]) { sockets.delete(socket); socket.destroy(); }
    };
    for (const [from, to] of [[client, target], [target, client]] as const) {
      sockets.add(from);
      from.setNoDelay(true);
      from.on("error", close).on("close", close).on("data", chunk => {
        if (from === client) {
          const commands = chunk.toString("latin1").match(/(?:^|\r\n)(?:PUB|HPUB) \$JS\.API\.DIRECT\.GET\.KV_cotal_records_[^ .\r\n]+ /g);
          recordsBatchRequests += commands?.length ?? 0;
        }
        const timer = setTimeout(() => { timers.delete(timer); to.write(chunk); }, rtt() / 2);
        timers.add(timer);
      });
    }
  });
  await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
  const url = `nats://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { url, get recordsBatchRequests() { return recordsBatchRequests; }, async close() {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  } };
}

interface HistorySettings { revisions: number; runs: number; running: number; registrations: number; credentialRows: number; predecessorGoals: number }
type Records = Awaited<ReturnType<typeof openRecordsBucket>>;

async function seedRuns(kv: Records, settings: HistorySettings) {
  const holder = `${newIdentity().id}.${mintLifecycleUid()}`;
  for (let index = 0; index < settings.runs; index++) {
    const run = `run-${index.toString(16).padStart(32, "0")}`;
    const createdAt = Date.now() - (settings.runs - index) * 3_600_000;
    const observedSpecRevision = await createRunSpec(kv, "manager", run, { createdAt,
      pins: { seed: run, startedAt: createdAt, yieldEvery: 1, stepBudget: 1000, effectCeiling: 100, languageVersion: "1" } });
    await recordRunProgram(kv, "manager", { v: 1, run, source: 'await sleep("1h");', at: createdAt });
    // Recorded as interrupted with no admission: takeover inspects them and leaves them parked.
    await writeRunStatus(kv, "manager", run, { observedSpecRevision, state: index >= settings.runs - settings.running ? "running" : "completed",
      holder, epoch: 1, fencingToken: 1, journalHigh: 0, at: createdAt + 1000 });
  }
}

async function seedRetiredHeads(kv: Records, owner: string, count: number) {
  const managerInstance = mintLifecycleUid();
  // Distinct retained records matter: overwriting one key grows last_seq but leaves just one page to read.
  for (let offset = 0; offset < count; offset += 256) {
    await Promise.all(Array.from({ length: Math.min(256, count - offset) }, (_, index) => {
      const actor = `worker_${offset + index}`;
      const lifecycleUid = createHash("sha256").update(actor).digest("hex").slice(0, 20);
      return kv.put(lifecycleHeadKey(owner, actor), JSON.stringify({ owner, actor, lifecycleUid, managerInstance, processEpoch: 1, state: "retired" }));
    }));
  }
}

async function seedPredecessor(kv: Records, authKv: Records, owner: string, instance: string, settings: HistorySettings) {
  const holderPrincipal = remoteManagerServePrincipal(owner, instance);
  const exp = Math.floor(Date.now() / 1000) + 3600;
  for (let index = 0; index < settings.credentialRows; index++) {
    // Historical renewals share a holder; there are no corresponding live credentials to evict.
    const credentialId = credentialIdOf(`fixture-renewal-${index}`);
    const row: CredentialLedgerRow = { credentialId, holderPrincipal, lifecycleUid: instance, endpoint: "manager", sourceChain: ["root"], state: "active", exp };
    await authKv.create(epcredRowKey("manager", instance, credentialId), JSON.stringify(row));
  }
  const actor = "cli", uid = mintLifecycleUid();
  for (let index = 0; index < settings.predecessorGoals; index++) {
    // Index committed before the goal status could be written. The real recovery sweep reads each
    // status serially and leaves these interrupted pointers in place, including after a retry.
    const goalId = `aged-${index}`;
    const key = recordAtomicKey(RECORD_KINDS.goalidx, ["manager", owner, actor, uid, goalId]);
    await kv.create(key, JSON.stringify({ v: 1, endpoint: "manager", owner, actor, uid, goalId, iid: instance }));
  }
}

export async function ageRecords({ server, space, auth, owner }: { server: string; space: string; auth: SpaceAuth; owner: string }, settings: HistorySettings, hostedInstance: string) {
  const identity = newIdentity();
  const bucket = recordsBucket(space);
  const authorityBucket = epAuthBucket(space);
  const jwt = await encodeUser("aged-upgrade-writer", fromPublic(identity.id), fromPublic(auth.account.pub), {
    pub: { allow: [`$KV.${bucket}.>`, `$KV.${authorityBucket}.epcred.manager.${hostedInstance}.>`, "$JS.API.INFO", `$JS.API.STREAM.INFO.KV_${bucket}`, `$JS.API.STREAM.MSG.GET.KV_${bucket}`] },
    sub: { allow: [`_INBOX_${identity.id}.>`] },
  }, { signer: nativeNkeySigner(new TextEncoder().encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + 3600 });
  const creds = new TextDecoder().decode(fmtCreds(jwt, nativeNkeySigner(new TextEncoder().encode(identity.seed))));
  const nc = await connect({ servers: server, ...standaloneConnectOpts({ creds, tls: false }) });
  try {
    const kv = await openRecordsBucket(nc, space);
    const hosted = await kv.get(recordSpecKey(RECORD_KINDS.svc, ["manager", hostedInstance]));
    assert(hosted?.operation === "PUT", "the source Manager published its broker registration");
    await seedPredecessor(kv, await new Kvm(nc).open(authorityBucket), owner, hostedInstance, settings);
    await seedRuns(kv, settings);
    const peerRegistrations = [];
    for (let index = 1; index < settings.registrations; index++) {
      const instance = mintLifecycleUid();
      const key = recordSpecKey(RECORD_KINDS.svc, ["manager", instance]);
      const revision = await kv.create(key, JSON.stringify({ endpoint: "manager", owner, clusterDigests: [], protocol: { v: 1 } }));
      peerRegistrations.push({ instance, revision });
    }
    const manager = await jetstreamManager(nc);
    const state = async () => (await manager.streams.info(`KV_${bucket}`)).state;
    await seedRetiredHeads(kv, owner, settings.revisions - (await state()).last_seq);
    const { last_seq: sequence, messages } = await state();
    assert(sequence >= settings.revisions && messages >= settings.revisions - 100, "aged history must still be retained in the live KV");
    return { bucket, sequence, messages, runs: settings.runs, running: settings.running, credentialRows: settings.credentialRows,
      predecessorGoals: settings.predecessorGoals, hostedRegistration: { instance: hostedInstance, revision: hosted.revision }, peerRegistrations };
  } finally { await nc.close(); }
}

export async function measureBrokerRtt(servers: string, auth: SpaceAuth) {
  const identity = newIdentity();
  const jwt = await encodeUser("aged-upgrade-rtt", fromPublic(identity.id), fromPublic(auth.account.pub), {},
    { signer: nativeNkeySigner(new TextEncoder().encode(auth.account.signingSeed)), exp: Math.floor(Date.now() / 1000) + 60 });
  const creds = new TextDecoder().decode(fmtCreds(jwt, nativeNkeySigner(new TextEncoder().encode(identity.seed))));
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds, tls: false }), timeout: 5000 });
  try {
    const start = performance.now();
    await nc.flush();
    return Math.round(performance.now() - start);
  } finally { await nc.close(); }
}
