// The prepare-dir job store on a real JWT-auth broker. The provisioner creates the bucket through
// setup, and through the running-space reconcile on a second space that lacks it. Manager A holds the local endpoint-serve executor credential and Manager B the remote
// executor credential, each minted by the shipped grant builders. The broker must keep each one off
// the other's keys. Every expected name and number is written out here, never read back from the
// code under test. Every cell runs and is counted.
import { assertPrepareDirStoreConfig, composeSpaceAuth, createSpaceAccountAuth, createSpaceAuth, mintCreds, reconcilePrepareDirStore, mintLifecycleUid, newIdentity, permissionsFor, setupSpaceStreams, spaceBackupInventory, spaceDeletionStreams } from "@cotal-ai/core";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { headers } from "@nats-io/nats-core";
import { Kvm, type KV } from "@nats-io/kv";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { canonicalArgsDigest, type PrepareDirJobRecord } from "../src/prepare-dir-record.js";
import { PrepareDirStore } from "../src/prepare-dir-store.js";
import { bootBrokerAccounts } from "./_boot-broker.js";

const EXPECTED_CELLS = 31;
let passed = 0, failed = 0;
const cell = (name: string, ok: boolean, seen?: unknown) => {
  if (ok) { passed++; console.log("PASS " + name); return; }
  failed++; console.log("FAIL " + name + (seen === undefined ? "" : " - " + JSON.stringify(seen)));
};
const outcome = async (run: () => Promise<unknown>): Promise<string> => {
  try { await run(); return "ok"; } catch (error) { return error instanceof Error ? `${error.name}: ${error.message}` : String(error); }
};
const isDenied = (text: string) => /permissions violation/i.test(text);

const space = "preparedirstore";
const bucket = `cotal_preparedir_${space}`;
const stream = `KV_${bucket}`;
const SEVEN_DAYS_NS = 7 * 24 * 60 * 60 * 1_000_000_000;
const owner = `u_${"a".repeat(26)}`;
const instanceA = mintLifecycleUid(), instanceB = mintLifecycleUid();
const callerKey = "c".repeat(64);
const record = (instanceId: string, requestKey: string): PrepareDirJobRecord => ({
  v: 1, state: "running", jobId: `job_${requestKey}`, instanceId, callerKey, requestKey, source: "clone",
  argsDigest: canonicalArgsDigest({ url: "https://example.com/app.git" }), parent: "/home/person/projects", target: "app",
  preExisting: false, createdAt: 1_000, deadlineAt: 1_000 + 30 * 60_000,
});
const lateSpace = "preparedirlate";
const auth = await createSpaceAuth(space);
const late = composeSpaceAuth(auth, await createSpaceAccountAuth(auth, lateSpace));
const broker = await bootBrokerAccounts(auth, [auth, late]);
const connections: NatsConnection[] = [];
const open = async (creds: string, id: string) => {
  const nc = await connect({ servers: broker.servers, authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${id}`, reconnect: false });
  connections.push(nc);
  return nc;
};
const rows = (perms: Record<string, unknown>) => (perms as { pub: { allow: string[] } }).pub.allow.filter((row) => row.includes(bucket));

try {
  const provisioner = newIdentity();
  const provisionerCreds = await mintCreds(auth, provisioner, "provisioner");
  cell("setup under the provisioner credential creates the job bucket",
    await outcome(() => setupSpaceStreams({ servers: broker.servers, space, creds: provisionerCreds })) === "ok");
  const config = (await (await jetstreamManager(await open(provisionerCreds, provisioner.id))).streams.info(stream)).config;
  cell("the bucket expires records after 7 days through max_age", config.max_age === SEVEN_DAYS_NS, config.max_age);
  cell("the bucket refuses rollup headers and keeps one value per key",
    config.allow_rollup_hdrs === false && config.max_msgs_per_subject === 1 && config.allow_msg_ttl !== true, config);
  const drift = await outcome(async () => assertPrepareDirStoreConfig({ ...config, allow_rollup_hdrs: true, max_age: 0 }, space));
  cell("a bucket that allows rollups or keeps records forever is refused, naming both",
    drift.includes("allow_rollup_hdrs") && drift.includes("max_age"), drift);
  cell("a second setup verifies the bucket", await outcome(() => setupSpaceStreams({ servers: broker.servers, space, creds: provisionerCreds })) === "ok");
  const lateCreds = await mintCreds(late, newIdentity(), "provisioner");
  const lateCreated = await reconcilePrepareDirStore({ servers: broker.servers, space: lateSpace, creds: lateCreds });
  cell("the running-space reconcile creates the bucket a space lacks and names it", lateCreated === `KV_cotal_preparedir_${lateSpace}`, lateCreated);
  const lateAgain = await reconcilePrepareDirStore({ servers: broker.servers, space: lateSpace, creds: lateCreds });
  cell("a second reconcile creates nothing", lateAgain === undefined, lateAgain);
  cell("the bucket is in the space's deletion set", spaceDeletionStreams(space).includes(stream));
  cell("the bucket is excluded from backup as control state",
    spaceBackupInventory(space).excluded.some((entry) => entry.name === stream && entry.class === "control"));

  const a = newIdentity(), b = newIdentity();
  const execB = `manager_exec_${instanceB}`;
  const ncA = await open(await mintCreds(auth, a, "endpoint-serve-executor", { endpointServeExecutor: { endpoint: "manager", instanceId: instanceA } }), a.id);
  const ncB = await open(await mintCreds(auth, b, "remote-manager", { principal: { owner, actor: execB }, remoteManager: { instanceId: instanceB, owner, actor: execB } }), b.id);
  const storeA = PrepareDirStore.open((fn) => fn(ncA), space, instanceA);
  const storeB = PrepareDirStore.open((fn) => fn(ncB), space, instanceB);

  const first = await storeA.create(record(instanceA, "req-1"));
  cell("create writes a new job", typeof first === "number" && first > 0, first);
  cell("create refuses a second job under the same key", await storeA.create({ ...record(instanceA, "req-1"), jobId: "job_other" }) === null);
  const read = await storeA.read(callerKey, "req-1");
  cell("read returns the first job and its revision", read?.record.jobId === "job_req-1" && read.revision === first, read);
  const done = { ...record(instanceA, "req-1"), state: "done" as const, path: "/home/person/projects/app", reused: false };
  const second = await storeA.update(done, first!);
  cell("update at the read revision writes", typeof second === "number" && second > first!, second);
  cell("update at a stale revision is refused", await storeA.update({ ...done, reused: true }, first!) === null);
  cell("the refused update changed nothing", (await storeA.read(callerKey, "req-1"))?.record.state === "done"
    && (await storeA.read(callerKey, "req-1"))?.revision === second);
  cell("a record naming another instance is refused before any write",
    (await outcome(() => storeA.create(record(instanceB, "req-9")))).includes("another Manager instance"));

  await storeA.markLeft("/home/person/projects/half");
  cell("a left folder is recorded and read back", await storeA.isLeft("/home/person/projects/half") && !await storeA.isLeft("/home/person/projects/other"));
  await storeA.create(record(instanceA, "req-2"));
  const listed = await storeA.list();
  cell("list returns this instance's two jobs and not its left marker",
    JSON.stringify(listed.map((job) => job.record.requestKey).sort()) === JSON.stringify(["req-1", "req-2"]), listed.map((job) => job.record.requestKey));

  const createdB = await storeB.create(record(instanceB, "req-1"));
  cell("Manager B writes its own job", typeof createdB === "number");
  cell("Manager B lists only its own job", JSON.stringify((await storeB.list()).map((job) => job.record.instanceId)) === JSON.stringify([instanceB]));

  const rawA: KV = await new Kvm(ncA).open(bucket, { allow_direct: true });
  const keyB = `${instanceB}.${callerKey}.req-1`;
  const enc = new TextEncoder().encode(JSON.stringify(record(instanceA, "req-1")));
  cell("broker: A cannot put under B's prefix", isDenied(await outcome(() => rawA.put(keyB, enc))));
  cell("broker: A cannot delete under B's prefix", isDenied(await outcome(() => rawA.delete(keyB))));
  cell("broker: A cannot read B's key", isDenied(await outcome(() => rawA.get(keyB))));
  cell("broker: A cannot list B's prefix", isDenied(await outcome(async () => { for await (const key of await rawA.keys(`${instanceB}.>`)) void key; })));
  const rollup = headers();
  rollup.set("Nats-Rollup", "all");
  const rolled = await outcome(() => jetstream(ncA).publish(`$KV.${bucket}.${instanceA}.${callerKey}.req-3`, enc, { headers: rollup }));
  cell("broker: A's rollup of the whole bucket is refused", /rollup/i.test(rolled), rolled);
  const afterB = await storeB.read(callerKey, "req-1");
  cell("B's job is intact after A's attempts", afterB?.revision === createdB && afterB.record.jobId === "job_req-1", afterB);

  await rawA.put(`${instanceA}.${callerKey}.req-bad`, new TextEncoder().encode(JSON.stringify({ v: 1, state: "running" })));
  cell("read throws on a malformed stored record", /closed v1 prepare-dir job record/.test(await outcome(() => storeA.read(callerKey, "req-bad"))));
  cell("list throws on a malformed stored record", /closed v1 prepare-dir job record/.test(await outcome(() => storeA.list())));
  await rawA.put(`${instanceA}.${callerKey}.req-moved`, enc);
  cell("read throws on a record stored under another job's key", /to name that key/.test(await outcome(() => storeA.read(callerKey, "req-moved"))));

  const otherEndpoint = permissionsFor("endpoint-serve-executor", space, { owner, actor: "x", connId: a.id }, { endpointServeExecutor: { endpoint: "other.example", instanceId: instanceA } });
  const supervisor = permissionsFor("remote-manager", space, { owner, actor: `manager_${instanceB}`, connId: b.id },
    { remoteManager: { instanceId: instanceB, owner, actor: `manager_${instanceB}` } });
  cell("grants: neither another endpoint's executor nor the remote supervisor holds a row on the bucket",
    rows(otherEndpoint).length === 0 && rows(supervisor).length === 0, [rows(otherEndpoint), rows(supervisor)]);
} catch (error) {
  failed++;
  console.log("FAIL the run stopped early - " + (error instanceof Error ? error.message : String(error)));
} finally {
  await Promise.all(connections.map((nc) => nc.close()));
  await broker.stop();
}

cell("every cell ran", passed + failed + 1 === EXPECTED_CELLS, passed + failed + 1);
console.log("prepare-dir store: " + passed + " passed, " + failed + " failed");
emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
