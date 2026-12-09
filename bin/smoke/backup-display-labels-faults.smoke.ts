/** Cells of the display label seal, capture and teardown that need a process or a broker of their own. Each mode is one
 *  process, and the label smoke's table of focused modes runs them. */
import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer, connect as tcpConnect, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { DISPLAY_LABEL_RESTORE_EMPTY, DISPLAY_LABEL_RESTORE_PREFIX, displayLabelStream, displayLabelStreamConfig, isReachable, validateBackupStreamState } from "@cotal-ai/core";
import { findMesh, getSpaceAuth, readMaintenanceJournal, recordMesh, workspaceSecretStore } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, awaitBrokerReady, freePort, killAndAwaitExit, recordSmokeSandbox, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { jetstream, jetstreamManager, type JetStreamManager, type StreamConfig } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { signedConnector } from "../../packages/core/smoke/_snapshot-ack.js";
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

const worktree = resolve(import.meta.dirname, "../..");
const root = realpathSync(mkdtempSync(join(scratch, "root-")));
const home = realpathSync(mkdtempSync(join(scratch, "home-")));
const configDir = join(home, "xdg");
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));
Object.assign(env, { COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" });
Object.assign(process.env, { COTAL_HOME: home, XDG_CONFIG_HOME: configDir });
const server = `nats://127.0.0.1:${await freePort()}`;

const detail = (stdout: string): string => JSON.stringify((JSON.parse(stdout || "{}") as { error?: { cause?: unknown } }).error?.cause);

function cli(args: string[], preload?: string) {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  return spawnSync(process.execPath, [...(preload ? ["--require", preload] : []), join(worktree, "bin/dist/cotal.js"), ...args], options);
}

function must(...args: string[]): string {
  const result = cli(args);
  assert.equal(result.status, 0, `${args.slice(0, 2).join(" ")}\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

/** A stopped store whose label stream holds `rows` rows of `size` bytes under one channel key. */
async function stoppedStoreWithLabels(rows: number, size: number): Promise<string> {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  const nc = await connect({ servers: server, reconnect: false });
  try {
    await (await jetstreamManager(nc)).streams.add(displayLabelStreamConfig(space) as StreamConfig);
    for (let row = 0; row < rows; row++) await jetstream(nc).publish(subject, Buffer.alloc(size, 120));
  } finally { await nc.close(); }
  must("down", "--preserve-state");
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  return ready.source.path;
}

/** Rewrites the first reply that carries the label stream's config and state, on the CLI's own broker
 *  connection, and says so on stderr. `drop` makes the reply never arrive. */
function replyFault(kind: "timeout" | "malformed" | "schema"): string {
  const path = join(scratch, `reply-fault-${kind}.cjs`);
  writeFileSync(path, `
    const net = require('node:net');
    const emit = net.Socket.prototype.emit;
    let done = false;
    net.Socket.prototype.emit = function (event, chunk, ...rest) {
      if (!done && event === 'data' && Buffer.isBuffer(chunk) && chunk.includes(${JSON.stringify(`"name":"${name}"`)}) && chunk.includes('"state"')) {
        const frame = /^MSG (\\S+) (\\S+) (?:(\\S+) )?(\\d+)\\r\\n/.exec(chunk.toString('latin1'));
        if (frame && frame[0].length + Number(frame[4]) + 2 === chunk.length) {
          done = true;
          process.stderr.write('label reply rewritten: ${kind}\\n');
          if (${JSON.stringify(kind)} === 'timeout') return true;
          const payload = ${JSON.stringify(kind)} === 'malformed' ? '{"config":' : chunk.subarray(frame[0].length, frame[0].length + Number(frame[4])).toString('latin1').replace('"messages":', '"messages":-1,"x":');
          const head = frame[0].replace(/\\d+\\r\\n$/, String(payload.length) + '\\r\\n');
          return emit.call(this, event, Buffer.from(head + payload + '\\r\\n', 'latin1'), ...rest);
        }
      }
      return emit.call(this, event, chunk, ...rest);
    };
  `);
  return path;
}

async function capturesNameTheLabelStream(): Promise<void> {
  await stoppedStoreWithLabels(3, 100);
  const unnamed: string[] = [];
  for (const kind of ["timeout", "malformed", "schema"] as const) for (const selection of ["full", "registry"] as const) {
    const path = join(root, `named-${kind}-${selection}`);
    const result = cli(["backup", "create", path, "--only", selection, "--json"], replyFault(kind));
    const report = result.stdout + result.stderr;
    assert.match(report, new RegExp(`label reply rewritten: ${kind}`), "the fault reached the label reply");
    assert.notEqual(result.status, 0, report);
    const cause = detail(result.stdout);
    console.log(`  ${kind}/${selection}: ${cause}`);
    if (!cause.includes(name)) unnamed.push(`${kind}/${selection}`);
    assert.equal(existsSync(path), false);
    assert.equal(readMaintenanceJournal(root)?.state, "ready");
    pass(`a ${selection} backup whose label stream info ${kind === "timeout" ? "times out" : kind === "malformed" ? "is malformed" : "fails the state schema"} fails and leaves the cut ready`);
  }
  assert.deepEqual(unnamed, [], "every failure names the label stream");
  assert.equal(cells, 6);
}

/** An authenticated space whose stack is down but for its broker, registered at the address of a relay
 *  that passes everything through, except what `fault` names: a connection that sends a request for
 *  `kill` is cut, and `beforeNames.run` completes before the `nth` stream listing is forwarded. */
const tearSpace = "tear_label";
const tearLabel = displayLabelStream(tearSpace);

async function tearFixture(name: string, verbs: string[], streams: string[] = [tearLabel], extra: string[] = []): Promise<NatsConnection> {
  const auth = (await getSpaceAuth(workspaceSecretStore(root), tearSpace))!;
  return (await signedConnector(auth, name, {
    pub: { allow: ["$JS.API.INFO", ...extra, ...streams.flatMap((stream) => verbs.map((verb) => `$JS.API.STREAM.${verb}.${stream}`))] },
    sub: { allow: [`_INBOX_${name}.>`] },
  }))(server);
}

async function deleteThroughRelay(fault: { kill?: string; beforeNames?: { nth: number; run: () => Promise<void> }; beforeInfo?: { stream: string; nth: number; run: () => Promise<void> } }, args: string[]) {
  const space = tearSpace;
  const entry = findMesh(space)!;
  const sockets = new Set<Socket>();
  let listings = 0, infos = 0, deletes = 0;
  const relay = createServer((client) => {
    const upstream = tcpConnect(Number(new URL(entry.server).port), "127.0.0.1");
    for (const socket of [client, upstream]) {
      sockets.add(socket);
      socket.once("close", () => { sockets.delete(socket); client.destroy(); upstream.destroy(); });
      socket.on("error", () => { client.destroy(); upstream.destroy(); });
    }
    upstream.pipe(client);
    client.on("data", (chunk: Buffer) => {
      const text = chunk.toString("latin1");
      if (fault.kill && text.includes(fault.kill)) { client.destroy(); upstream.destroy(); return; }
      if (text.includes("$JS.API.STREAM.DELETE.")) deletes++;
      const held = fault.beforeNames && text.includes("$JS.API.STREAM.NAMES ") && ++listings === fault.beforeNames.nth ? fault.beforeNames.run
        : fault.beforeInfo && text.includes(`$JS.API.STREAM.INFO.${fault.beforeInfo.stream} `) && ++infos === fault.beforeInfo.nth ? fault.beforeInfo.run : undefined;
      if (held) {
        client.pause();
        void held().then(() => { upstream.write(chunk); client.resume(); });
        return;
      }
      upstream.write(chunk);
    });
  });
  await new Promise<void>((ready, reject) => { relay.once("error", reject); relay.listen(0, "127.0.0.1", ready); });
  try {
    recordMesh({ ...entry, server: `nats://127.0.0.1:${(relay.address() as { port: number }).port}` });
    const result = await new Promise<{ status: number | null; stdout: string }>((done) => {
      execFile(process.execPath, [join(worktree, "bin/dist/cotal.js"), "space", "delete", space, ...args, "--json"], { cwd: root, env, timeout: 60_000 }, (error, stdout) => {
        done({ status: error ? typeof error.code === "number" ? error.code : null : 0, stdout });
      });
    });
    const fixture = await tearFixture("label_teardown_probe", ["INFO"]);
    const present = await jetstreamManager(fixture).then((probe) => probe.streams.info(tearLabel)).then(() => true, () => false).finally(() => fixture.close());
    return { result, listings, infos, deletes, present, error: (JSON.parse(result.stdout || "{}") as { error?: { code?: string; message?: string; remedy?: string } }).error };
  } finally {
    try { recordMesh(entry); } finally {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((done) => relay.close(() => done()));
    }
  }
}

async function teardownNamesTheLabelStream(): Promise<void> {
  must("space", "create", tearSpace, "--root", root, "--json");
  must("up", "--server", server, "--no-manager", "--json");
  must("service", "stop", "stack-delivery", "--space", tearSpace, "--yes", "--json");
  const admin = await tearFixture("label_teardown_admin", ["CREATE", "INFO", "DELETE"]);
  const manager = await jetstreamManager(admin);
  try {
    await manager.streams.add(displayLabelStreamConfig(tearSpace) as StreamConfig);
    const failed = await deleteThroughRelay({ kill: `$JS.API.STREAM.INFO.${tearLabel} ` }, ["--dry-run"]);
    console.log(`  info failure: ${failed.result.status} ${JSON.stringify(failed.error)}`);
    assert.notEqual(failed.result.status, 0);
    assert.equal(failed.error?.code, "OPERATION_FAILED");
    assert.ok(failed.error?.message?.includes(tearLabel), `the failure names ${tearLabel}: ${failed.error?.message}`);
    pass("a failure reading the label stream's info during a space delete names the label stream");
    for (const change of ["appears", "disappears"] as const) {
      if (change === "appears") await manager.streams.delete(tearLabel);
      const flip = async () => { if (change === "appears") await manager.streams.add(displayLabelStreamConfig(tearSpace) as StreamConfig); else await manager.streams.delete(tearLabel); };
      const run = await deleteThroughRelay({ beforeNames: { nth: 3, run: flip } }, ["--yes"]);
      console.log(`  label ${change}: ${run.result.status} ${JSON.stringify(run.error)}`);
      assert.ok(run.listings >= 3, "the change landed between the listings");
      assert.equal(run.error?.code, "CONFLICT");
      assert.ok(run.error?.message?.includes(tearLabel), `the refusal names ${tearLabel}`);
      assert.match(run.error?.message ?? "", /no delete request was submitted/);
      assert.equal(run.present, change === "appears", "no delete request reached the label stream");
      pass(`a label stream that ${change} between the two listings is refused by its name before any delete`);
    }
  } finally { await admin.close(); }
  assert.equal(cells, 3);
}

const OLD_REFRESH = "the native streams or presence identities changed since the reviewed impact; no delete request was submitted";
const REFRESH_REMEDY = "inspect the new impact with space delete <name> --dry-run before confirming again";
const OLD_INFO = "a stream changed since the fresh impact read; no delete request was submitted";
const LABEL_CHANGED = new RegExp(`^the display label stream .${tearLabel}. (appeared|disappeared) since the impact read; no delete request was submitted$`);
const transferBucketName = `cotal_xfer_${tearSpace}_x1`;
const transferName = `OBJ_${transferBucketName}`;

/** The two refusals of a space delete that compare the reviewed read with a later one, each reached by
 *  changing a stream at a chosen request: the label stream's change names it, another stream's keeps its words. */
async function teardownLateChangesNameTheLabelStream(): Promise<void> {
  must("space", "create", tearSpace, "--root", root, "--json");
  must("up", "--server", server, "--no-manager", "--json");
  must("service", "stop", "stack-delivery", "--space", tearSpace, "--yes", "--json");
  const admin = await tearFixture("label_late_admin", ["CREATE", "INFO", "DELETE"], [tearLabel, transferName], ["$JS.API.STREAM.NAMES"]);
  const manager = await jetstreamManager(admin);
  const names = async () => { const listed: string[] = []; for await (const stream of manager.streams.names()) listed.push(stream); return listed.sort(); };
  const addLabel = async () => { await manager.streams.add(displayLabelStreamConfig(tearSpace) as StreamConfig); };
  const dropLabel = async () => { await manager.streams.delete(tearLabel); };
  const addTransfer = async () => { await manager.streams.add({ name: transferName, subjects: [`$O.${transferBucketName}.C.>`, `$O.${transferBucketName}.M.>`] } as StreamConfig); };
  const dropTransfer = async () => { await manager.streams.delete(transferName); };
  const check = async (title: string, fault: Parameters<typeof deleteThroughRelay>[0], expected: { words: string | null; gained?: string; lost?: string; remedy?: string }) => {
    const before = await names();
    const run = await deleteThroughRelay(fault, ["--yes"]);
    const after = await names();
    const message = run.error?.message ?? "";
    console.log(`  ${title}: ${run.result.status} ${run.error?.code} ${message}; remedy ${JSON.stringify(run.error?.remedy)}; ${after.length} streams`);
    assert.ok(fault.beforeNames ? run.listings >= fault.beforeNames.nth : run.infos >= fault.beforeInfo!.nth, `${title}: the change landed at the chosen request`);
    assert.equal(run.error?.code, "CONFLICT", title);
    assert.equal(run.deletes, 0, `${title}: no delete request was sent`);
    assert.deepEqual(after, [...before.filter((stream) => stream !== expected.lost), ...(expected.gained ? [expected.gained] : [])].sort(), `${title}: every other stream is still present`);
    assert.ok(after.length >= 14, `${title}: the space's streams are present (${after.length})`);
    if (expected.words === null) assert.match(message, LABEL_CHANGED, `${title}: the refusal names the label stream`);
    else assert.equal(message, expected.words, `${title}: another stream's change keeps its words`);
    if (expected.remedy !== undefined) assert.equal(run.error?.remedy, expected.remedy, `${title}: the remedy`);
    pass(title);
  };
  try {
    await check("a label stream that appears between the reviewed read and the refresh is refused by its name", { beforeNames: { nth: 2, run: addLabel } }, { words: null, gained: tearLabel, remedy: REFRESH_REMEDY });
    await check("a label stream that disappears between the reviewed read and the refresh is refused by its name", { beforeNames: { nth: 2, run: dropLabel } }, { words: null, lost: tearLabel, remedy: REFRESH_REMEDY });
    await check("another stream that appears between the reviewed read and the refresh keeps the refresh's words", { beforeNames: { nth: 2, run: addTransfer } }, { words: OLD_REFRESH, gained: transferName, remedy: REFRESH_REMEDY });
    await addLabel();
    await check("a label stream that disappears between the listing and its info is refused by its name", { beforeInfo: { stream: tearLabel, nth: 3, run: dropLabel } }, { words: null, lost: tearLabel });
    await check("another stream that disappears between the listing and its info keeps the info check's words", { beforeInfo: { stream: transferName, nth: 3, run: dropTransfer } }, { words: OLD_INFO, lost: transferName });
  } finally { await admin.close(); }
  assert.equal(cells, 5);
}

try {
  mkdirSync(configDir, { recursive: true });
  const modes: Record<string, () => Promise<void>> = {
    "--crash-only": crashBetweenCreateAndSeal,
    "--unlisted-only": streamTheBrokerDoesNotList,
    "--lost-cold-only": reportedLossIsRefusedByColdCheck,
    "--unpersisted-seal-only": sealThatDidNotPersist,
    "--capture-named-only": capturesNameTheLabelStream,
    "--teardown-named-only": teardownNamesTheLabelStream,
    "--teardown-late-only": teardownLateChangesNameTheLabelStream,
  };
  const selected = Object.keys(modes).filter((flag) => process.argv.includes(flag));
  assert.equal(selected.length, 1, `name exactly one of ${Object.keys(modes).join(" ")}`);
  await modes[selected[0]!]!();
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=0`);
} finally {
  cli(["down", "--yes"]);
  rmSync(scratch, { recursive: true, force: true });
}
