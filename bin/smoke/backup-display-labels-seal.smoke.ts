/** The display label seal step and its cold check, driven as shipped on a private maintenance broker over
 *  real stopped stores. Each mode is one process; the label smoke's table of focused modes runs them. */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISPLAY_LABEL_RESTORE_EMPTY, DISPLAY_LABEL_RESTORE_PREFIX, displayLabelStream, displayLabelStreamConfig, isReachable, validateBackupStreamState } from "@cotal-ai/core";
import { awaitBrokerReady, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { jetstream, jetstreamManager, type JetStreamManager, type StreamConfig } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { hasDisplayLabelFiles } from "../../implementations/cli/src/lib/display-label-store.js";
import { connectIsolatedBroker, startIsolatedBroker, type IsolatedBroker } from "../../implementations/cli/src/lib/isolated-broker.js";
import { assertPersistedDisplayLabelSeal, sealOrAcceptEmptyDisplayLabels } from "../../implementations/cli/src/lib/restore-streams.js";

const space = "seal_cells";
const name = displayLabelStream(space);
const subject = `$KV.cotal_display_labels_${space}.channel.team.ops`;
const scratch = realpathSync(mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}seal-`)));
const HOOK = "COTAL_SMOKE_FAIL_RESTORE_STREAM";
let cells = 0;
const pass = (label: string) => { cells++; console.log(`  ✓ ${label}`); };

const newStore = () => mkdtempSync(join(scratch, "store-"));
const labelDir = (store: string) => join(store, "jetstream", "$G", "streams", name);
const metaFiles = ["meta.inf", "meta.sum"] as const;
const digest = (store: string) => metaFiles.map((file) => createHash("sha256").update(readFileSync(join(labelDir(store), file))).digest("hex"));

async function plain<T>(store: string, fn: (nc: NatsConnection, manager: JetStreamManager) => Promise<T>): Promise<T> {
  const url = `nats://127.0.0.1:${await freePort()}`;
  const child = spawn("nats-server", ["-js", "-sd", store, "-p", new URL(url).port, "-a", "127.0.0.1"], { stdio: "ignore" });
  const release = teardownOnSignal(child, store);
  let nc: NatsConnection | undefined;
  try {
    await awaitBrokerReady(() => isReachable(url), { servers: url, attempts: 50, delayMs: 100 });
    nc = await connect({ servers: url, reconnect: false });
    return await fn(nc, await jetstreamManager(nc));
  } finally {
    await nc?.close();
    await killAndAwaitExit(child);
    release();
  }
}

async function isolated<T>(store: string, fn: (broker: IsolatedBroker) => Promise<T>): Promise<T> {
  const broker = await startIsolatedBroker({
    root: scratch, storeDir: store, space, mode: "open", label: "restore", deadline: new Date(Date.now() + 10 * 60_000),
    initialScope: { profile: "restore", scope: { operation: "validate", stream: name } },
  });
  try { return await fn(broker); } finally { await broker.stop(); }
}

const sealStep = (store: string) => isolated(store, (broker) => sealOrAcceptEmptyDisplayLabels(broker, space, hasDisplayLabelFiles(store, "$G", name)));

/** What a stopped store holds for the label stream, read through a broker of its own. */
async function stored(store: string) {
  return plain(store, async (_, manager) => {
    const { config, state } = await manager.streams.info(name);
    return { sealed: config.sealed, description: config.description, messages: state.messages, first_seq: state.first_seq, last_seq: state.last_seq };
  });
}

async function assertSealedEmpty(store: string): Promise<void> {
  await plain(store, async (nc, manager) => {
    const { config, state } = await manager.streams.info(name);
    assert.equal(config.sealed, true);
    assert.equal(config.description, DISPLAY_LABEL_RESTORE_EMPTY);
    assert.deepEqual([state.messages, state.last_seq, state.consumer_count], [0, 0, 0]);
    await assert.rejects(() => jetstream(nc).publish(subject, new Uint8Array([0])), /sealed/i);
  });
}

async function create(store: string, config: Partial<StreamConfig> = {}): Promise<void> {
  await plain(store, async (_, manager) => { await manager.streams.add({ ...displayLabelStreamConfig(space), ...config } as StreamConfig); });
}

async function crashBetweenCreateAndSeal(): Promise<void> {
  const store = newStore();
  process.env[HOOK] = `seal-update:${name}`;
  try { await assert.rejects(() => sealStep(store), new RegExp(`${name}: could not establish read-only restore storage: smoke-injected failure between creating and sealing`)); }
  finally { delete process.env[HOOK]; }
  assert.deepEqual(await stored(store), { sealed: false, description: undefined, messages: 0, first_seq: 0, last_seq: 0 });
  await sealStep(store);
  await isolated(store, (broker) => assertPersistedDisplayLabelSeal(broker, space, null, undefined));
  await assertSealedEmpty(store);
  pass("a crash between creating and sealing the label stream leaves an empty unsealed one that the next seal step seals and the cold check accepts");

  const used = newStore();
  await create(used, { deny_purge: false, deny_delete: false });
  await plain(used, async (nc, manager) => {
    assert.equal((await jetstream(nc).publish(subject, new Uint8Array([1]))).seq, 1);
    await manager.streams.purge(name);
    await manager.streams.update(name, displayLabelStreamConfig(space) as StreamConfig);
  });
  const emptied = { sealed: false, description: undefined, messages: 0, first_seq: 2, last_seq: 1 };
  assert.deepEqual(await stored(used), emptied);
  const before = digest(used);
  await assert.rejects(() => sealStep(used), new RegExp(`${name}: the target holds a stream that is not exactly the sealed empty display label stream.*restored message state does not match`));
  assert.deepEqual(await stored(used), emptied);
  assert.deepEqual(digest(used), before);
  pass("an unsealed label stream with no messages and a last sequence above 0 refuses by name and stays as it was");

  const drifted = newStore();
  await create(drifted, { max_msg_size: 200 });
  const kept = digest(drifted);
  await assert.rejects(() => sealStep(drifted), new RegExp(`${name}: the target holds a stream that is not exactly the sealed empty display label stream.*max_msg_size`));
  assert.deepEqual(await stored(drifted), { sealed: false, description: undefined, messages: 0, first_seq: 0, last_seq: 0 });
  assert.deepEqual(digest(drifted), kept);
  assert.equal(kept.length, 2);
  pass("an unsealed empty label stream whose config differs in one field refuses by name and stays as it was");
  assert.equal(cells, 3);
}

async function streamTheBrokerDoesNotList(): Promise<void> {
  const store = newStore();
  await create(store);
  const metadata = join(labelDir(store), "meta.sum");
  const damaged = Buffer.from(readFileSync(metadata));
  damaged[0] = damaged[0] === 48 ? 49 : 48;
  writeFileSync(metadata, damaged);
  const before = digest(store);
  const files = readdirSync(labelDir(store)).sort();
  await assert.rejects(() => sealStep(store), new RegExp(`${name}: the target holds label stream files that the broker does not list`));
  assert.deepEqual(digest(store), before);
  assert.deepEqual(readdirSync(labelDir(store)).sort(), files);
  assert.deepEqual(readFileSync(metadata), damaged);
  assert.equal(before.length, 2);
  pass("a label stream directory the broker skips for damaged metadata is refused by name, not recreated and sealed over");
  assert.equal(cells, 1);
}

async function reportedLossIsRefusedByColdCheck(): Promise<void> {
  const store = newStore();
  const cut = "2026-01-01T00:00:00.000Z";
  await plain(store, async (nc, manager) => {
    await manager.streams.add(displayLabelStreamConfig(space) as StreamConfig);
    const body = Buffer.alloc(15_000, 120);
    for (let row = 0; row < 1_300; row++) await jetstream(nc).publish(subject, body);
    await manager.streams.update(name, { ...displayLabelStreamConfig(space), sealed: true, description: `${DISPLAY_LABEL_RESTORE_PREFIX}${cut}` } as unknown as StreamConfig);
  });
  const blocks = join(labelDir(store), "msgs");
  const files = readdirSync(blocks).filter((file) => file.endsWith(".blk")).sort((a, b) => parseInt(a) - parseInt(b));
  assert.ok(files.length >= 3, `the fixture needs several message blocks, found ${files.join(",")}`);
  rmSync(join(blocks, files[1]!));
  await isolated(store, async (broker) => {
    const nc = await connectIsolatedBroker(broker, broker.initialLogin);
    let recorded: ReturnType<typeof validateBackupStreamState>;
    try {
      const info = async (request: object) => (JSON.parse((await nc.request(`$JS.API.STREAM.INFO.${name}`, JSON.stringify(request), { timeout: 10_000 })).string()) as { state: Record<string, unknown> }).state;
      const plainState = await info({});
      const detailed = (await info({ deleted_details: true })).lost as { msgs?: number[] } | undefined;
      assert.equal(plainState.lost, undefined, "the plain request carries no loss record");
      assert.ok((detailed?.msgs?.length ?? 0) > 0, "the broker reports lost messages when asked for deleted details");
      recorded = validateBackupStreamState(plainState);
    } finally { await nc.close(); }
    await assert.rejects(
      () => assertPersistedDisplayLabelSeal(broker, space, cut, recorded),
      new RegExp(`${name}: the broker reports lost messages in the label stream`),
    );
  });
  pass("the cold check refuses a sealed label stream whose broker reports lost messages while its counts match the recorded state");
  assert.equal(cells, 1);
}

async function sealThatDidNotPersist(): Promise<void> {
  const donor = newStore();
  await create(donor);
  const unsealed = metaFiles.map((file) => readFileSync(join(labelDir(donor), file)));
  const store = newStore();
  await sealStep(store);
  await isolated(store, (broker) => assertPersistedDisplayLabelSeal(broker, space, null, undefined));
  metaFiles.forEach((file, index) => writeFileSync(join(labelDir(store), file), unsealed[index]!));
  await isolated(store, (broker) => assert.rejects(
    () => assertPersistedDisplayLabelSeal(broker, space, null, undefined),
    (error: Error) => error.message === "broker did not confirm the expected seal and restore description",
  ));
  pass("the cold check refuses a store whose seal did not persist, with the message only the cold check gives");
  assert.equal(cells, 1);
}

try {
  const modes: Record<string, () => Promise<void>> = {
    "--crash-only": crashBetweenCreateAndSeal,
    "--unlisted-only": streamTheBrokerDoesNotList,
    "--lost-cold-only": reportedLossIsRefusedByColdCheck,
    "--unpersisted-seal-only": sealThatDidNotPersist,
  };
  const selected = Object.keys(modes).filter((flag) => process.argv.includes(flag));
  assert.equal(selected.length, 1, `name exactly one of ${Object.keys(modes).join(" ")}`);
  await modes[selected[0]!]!();
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=0`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
