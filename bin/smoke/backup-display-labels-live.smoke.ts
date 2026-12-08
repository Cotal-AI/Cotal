/** Stopped display label backups and restores on a REAL broker with the REAL Manager. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync, type BigIntStats } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { channelBucket, displayLabelStreamConfig, isReachable, spaceBackupInventory } from "@cotal-ai/core";
import { authDir, loadSoleSpaceAuth, readMaintenanceJournal, rotateSystemCreds } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, awaitBrokerReady, freePort, killAndAwaitExit, recordSmokeSandbox, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { AckPolicy, jetstream, jetstreamManager, JetStreamApiError, PubHeaders } from "@nats-io/jetstream";
import { connect, headers } from "@nats-io/transport-node";
import type { BackupManifest } from "../../implementations/cli/src/lib/backup-artifact.js";
import type { IsolatedMaintenanceScope } from "../../implementations/cli/src/lib/isolated-broker.js";
import { assertPreactivationInventory, assertRestoredInventory } from "../../implementations/cli/src/lib/restore-streams.js";
import { signedConnector } from "../../packages/core/smoke/_snapshot-ack.js";

const worktree = resolve(import.meta.dirname, "../..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-label-backup-root-")));
const home = realpathSync(mkdtempSync(join(tmpdir(), "cotal-label-backup-home-")));
const configDir = join(home, "xdg");
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));
Object.assign(env, { COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" });
const space = "label_backup";
const name = `KV_cotal_display_labels_${space}`;
const subject = `$KV.cotal_display_labels_${space}.channel.team.ops`;
const absentKey = `$KV.cotal_display_labels_${space}.channel.team.other`;
const OPEN_LABEL_WARNING = "This space runs without authentication: any client can replace the display label store.";
const server = `nats://127.0.0.1:${await freePort()}`;
const bodies = [
  '{"version":1,"labels":["before"],"audit":{"owner":"original","actor":"person","uid":"old-uid"}}',
  '{ "version": 2, "labels": ["edited"], "generation": 0 }',
  JSON.stringify({ kind: "channel-display-labels", v: 1, space, channel: "team.ops", version: 3, labels: ["restored"],
    audit: { operation: "add", tag: "restored", principal: { kind: "endpoint-caller", owner: "local", actor: "fixture", uid: "fixture00000000000000000000" } } }),
];
let cells = 0;
const counted = () => cells;
const pass = (label: string) => { cells++; console.log(`  ✓ ${label}`); };

function invoke(args: string[], fault?: string, cwd = root, anchor = sandbox, preload?: string, extra: Record<string, string> = {}) {
  const options = { cwd, env: { ...env, ...(fault ? { COTAL_SMOKE_FAIL_RESTORE_STREAM: fault } : {}), ...extra }, encoding: "utf8" as const, timeout: 90_000 };
  assertSmokeSandboxDown(anchor, args, options);
  return spawnSync(process.execPath, [...(preload ? ["--require", preload] : []), join(worktree, "bin/dist/cotal.js"), ...args], options);
}

const run = (...args: string[]) => invoke(args);

function must(...args: string[]): string {
  const result = run(...args);
  assert.equal(result.status, 0, `${args.slice(0, 2).join(" ")}\n${result.stdout}${result.stderr}`);
  return result.stdout;
}

/** The sentence a previous store gets is chosen by two journal fields, so each place that expects one says which
 *  state it is in: `known` (rows seen or a consumer, and the restore brought no label stream back) or `maybe`. */
const WRITTEN_TO = /has a display label stream that was written to and may hold the only copy of its display label history/;
const OVERSTATED = /holds the only copy of the display label history|(?:holds|removes) the only copy of (?:the )?display label history|may hold the only copy of any display label history/;

function assertPreviousLabels(place: string, launch: { previousLabelsEmpty?: boolean; previousLabelsUnreadable?: boolean }, empty: boolean, unreadable: true | undefined): void {
  console.log(`  · ${place}: previousLabelsEmpty=${String(launch.previousLabelsEmpty)} previousLabelsUnreadable=${String(launch.previousLabelsUnreadable)}`);
  assert.deepEqual([launch.previousLabelsEmpty, launch.previousLabelsUnreadable], [empty, unreadable], `${place}: the journal fields that choose the sentence`);
}

function retireRestore(): void {
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "active");
  must("backup", "cleanup-fallback", journal.restore.attemptId, "--yes", "--discard-history");
}

const stop = () => must("down", "--preserve-state");
const manifestAt = (path: string): BackupManifest => JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"));
function backup(label: string, registry = false): string {
  const path = join(root, label);
  const output = JSON.parse(must("backup", "create", path, "--json", ...(registry ? ["--only", "registry"] : [])));
  const manifest = manifestAt(path);
  assert.equal(output.result.displayLabels, manifest.displayLabels);
  if (registry) {
    assert.equal(output.result.displayLabelNote, "This registry backup contains channel settings only; it contains no display label history.");
    assert.deepEqual(manifest.streams.map(({ stream }) => stream), [`KV_cotal_channels_${space}`]);
    assert.deepEqual(manifest.files.filter(({ kind }) => kind === "snapshot").map(({ stream }) => stream), [`KV_cotal_channels_${space}`]);
  }
  return path;
}

async function broker<T>(fn: (nc: Awaited<ReturnType<typeof connect>>, manager: Awaited<ReturnType<typeof jetstreamManager>>) => Promise<T>): Promise<T> {
  const nc = await connect({ servers: server, reconnect: false });
  try { return await fn(nc, await jetstreamManager(nc)); }
  finally { await nc.close(); }
}

function refusedByBroker(reason: RegExp): (error: unknown) => boolean {
  return (error) => error instanceof JetStreamApiError && reason.test(error.message);
}

async function assertSealed(expected: readonly string[], cut: string | null, history: "snapshot" | "empty" = "snapshot"): Promise<void> {
  await broker(async (nc, manager) => {
    const { config, state } = await manager.streams.info(name);
    assert.equal(config.sealed, true);
    const description = history === "empty"
      ? "Cotal restored display labels; read-only; history started empty at restore"
      : `Cotal restored display labels; read-only; ${cut === null ? "snapshot cut not recorded" : `cut ${cut}`}`;
    assert.equal(config.description, description);
    console.log(`  broker description: ${config.description}`);
    assert.equal(state.messages, expected.length);
    const write = jetstream(nc);
    for (const [key, revision] of [[subject, expected.length], [absentKey, 0]] as const) {
      await assert.rejects(() => write.publish(key, new Uint8Array([0])), refusedByBroker(/sealed/i));
      const cas = headers();
      cas.set(PubHeaders.ExpectedLastSubjectSequenceHdr, String(revision));
      await assert.rejects(() => write.publish(key, new Uint8Array([0]), { headers: cas }), refusedByBroker(/sealed/i));
    }
    await assert.rejects(() => manager.streams.add(displayLabelStreamConfig(space)), refusedByBroker(/stream name already in use with a different configuration|sealed/i));
    await assert.rejects(() => manager.streams.purge(name), refusedByBroker(/sealed|purge.*not permitted/i));
    await assert.rejects(() => manager.streams.deleteMessage(name, 1), refusedByBroker(/sealed|delete.*not permitted/i));
    const unsealed = { ...displayLabelStreamConfig(space), sealed: false };
    await assert.rejects(() => manager.streams.update(name, unsealed), refusedByBroker(/sealed/i));
    const after = await manager.streams.info(name);
    assert.deepEqual(after.config, config);
    assert.deepEqual(after.state, state);
    await assertLabelRows(manager, expected);
  });
}

async function heldPublishAcrossRestore(full: string, cut: string | null): Promise<void> {
  const proxyPort = await freePort();
  const pendingFrames: Buffer[] = [];
  const port = Number(new URL(server).port);
  let upstream: Socket | undefined;
  let writer: Socket | undefined;
  const inbox = "_INBOX.label_held_publish";
  let hold = false;
  let received: (() => void) | undefined;
  const proxy = createServer((client) => {
    writer = client;
    upstream = createConnection({ host: "127.0.0.1", port });
    upstream.pipe(client, { end: false });
    client.on("data", (frame: Buffer) => {
      if (!hold) { upstream!.write(frame); return; }
      pendingFrames.push(frame);
      if (Buffer.concat(pendingFrames).includes("issued before the stop\r\n")) received?.();
    });
    client.once("close", () => upstream?.destroy());
    client.on("error", () => upstream?.destroy());
    upstream.on("error", () => { if (!hold) client.destroy(); });
  });
  await new Promise<void>((listening, reject) => {
    proxy.once("error", reject);
    proxy.listen(proxyPort, "127.0.0.1", listening);
  });
  try {
    const nc = await connect({ servers: `127.0.0.1:${proxyPort}`, reconnect: false });
    try {
      await nc.flush();
      hold = true;
      const receivedPublish = new Promise<void>((ready) => { received = ready; });
      const cas = headers();
      cas.set(PubHeaders.ExpectedLastSubjectSequenceHdr, String(bodies.length));
      let settled = false;
      const pending = nc.request(subject, Buffer.from("issued before the stop"), { headers: cas, noMux: true, reply: inbox, timeout: 60_000 }).then(
        (reply) => { settled = true; return { reply }; }, (error: unknown) => { settled = true; return { error }; },
      );
      await Promise.race([receivedPublish, pending.then(() => assert.fail("the proxy never held the publish"))]);
      assert.equal(settled, false, "the publish must still be pending before the source stops");
      stop();
      upstream!.destroy();
      readReceipt(full, cut, false);
      assert.equal(settled, false, "the transport must hold the pending publish until after restore");
      upstream = createConnection({ host: "127.0.0.1", port });
      upstream.on("error", () => writer?.destroy());
      const restored = upstream;
      let info = Buffer.alloc(0);
      const forwardAfterInfo = (bytes: Buffer) => {
        info = Buffer.concat([info, bytes]);
        const end = info.indexOf("\r\n");
        if (end < 0) return;
        assert.ok(info.subarray(0, end).toString().startsWith("INFO "));
        restored.off("data", forwardAfterInfo);
        restored.pipe(writer!, { end: false });
        hold = false;
        restored.write(Buffer.concat([Buffer.from('CONNECT {"headers":true,"protocol":1}\r\n'), ...pendingFrames]));
      };
      restored.on("data", forwardAfterInfo);
      const result = await pending;
      if ("error" in result) assert.fail(String(result.error));
      const ack = result.reply.json<{ error?: { description?: string } }>();
      assert.match(ack.error?.description ?? "", /sealed/i);
      await assertSealed(bodies, cut);
      pass("a real publish issued before the stop reaches the restored broker and is refused as sealed");
    } finally { await nc.close(); }
  } finally {
    writer?.destroy();
    upstream?.destroy();
    proxy.close();
  }
}

async function assertLabelRows(manager: Awaited<ReturnType<typeof jetstreamManager>>, expected: readonly string[]): Promise<void> {
  for (const [index, bytes] of expected.entries()) {
    const stored = await manager.streams.getMessage(name, { seq: index + 1 });
    assert.ok(stored);
    assert.equal(stored.subject, subject);
    assert.deepEqual(Buffer.from(stored.data), Buffer.from(bytes));
  }
}

async function purgeAfterLabelCut(cut: string | null): Promise<void> {
  must("send", "--channel", "team.ops", "message after the label cut", "--space", space);
  const card = await broker(async (_, manager) => {
    const bucket = channelBucket(space);
    const row = await manager.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.team.ops` });
    assert.ok(row);
    return Buffer.from(row.data);
  });
  const before = await broker(async (_, manager) => {
    assert.equal((await manager.streams.info(`CHAT_${space}`)).state.messages, 1);
    return (await manager.streams.info(name)).state;
  });
  const refused = run("channel", "remove", "team.ops", "--purge", "--yes", "--space", space, "--json");
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  const { outcome, error } = JSON.parse(refused.stdout);
  assert.equal(outcome, "refused");
  assert.equal(error.message, "Display labels are read-only in this restored space. Nothing was removed.");
  await assertSealed(bodies, cut);
  await broker(async (_, manager) => {
    assert.equal((await manager.streams.info(`CHAT_${space}`)).state.messages, 1);
    assert.deepEqual((await manager.streams.info(name)).state, before);
    const bucket = channelBucket(space);
    const row = await manager.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.team.ops` });
    assert.deepEqual(row && Buffer.from(row.data), card);
  });
  pass("production purge refuses a restored label set and leaves the history, card and label rows intact");
}
async function checkOpenPurgeWithoutLabels() {
  const channel = "team.empty";
  const before = await broker(async (_, manager) => (await manager.streams.info(name)).state);
  must("channel", "set", channel, "--desc", "No saved labels", "--space", space);
  must("send", "--channel", channel, "message with no labels", "--space", space);
  const purge = must("channel", "remove", channel, "--purge", "--yes", "--space", space, "--plain");
  assert.match(purge, /Display labels: none \(restored store is read-only\)\./);
  assert.match(purge, /History:\s+1 retained messages purged/);
  assert.match(purge, /Metadata:\s+removed/);
  await broker(async (_, manager) => assert.deepEqual((await manager.streams.info(name)).state, before));
  assert.doesNotMatch(must("channel", "--space", space), /#team\.empty/);
  pass("production purge removes an unlabelled channel without writing to the sealed store");
}

const chatMessages = (manager: Awaited<ReturnType<typeof jetstreamManager>>) => manager.streams.info(`CHAT_${space}`).then(info => info.state.messages);

async function purgeAfterRestart(cut: string | null): Promise<void> {
  stop();
  must("up", "--detach");
  await assertSealed(bodies, cut);
  const channel = "team.restarted";
  must("channel", "set", channel, "--desc", "No saved labels", "--space", space);
  must("send", "--channel", channel, "message with no labels", "--space", space);
  const before = await broker(async (_, manager) => ({ chat: await chatMessages(manager), labels: (await manager.streams.info(name)).state }));
  const refused = run("channel", "remove", "team.ops", "--purge", "--yes", "--space", space, "--json");
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.equal(JSON.parse(refused.stdout).error.message, "Display labels are read-only in this restored space. Nothing was removed.");
  assert.match(must("channel", "--space", space), /#team\.ops/);
  await broker(async (_, manager) => assert.deepEqual({ chat: await chatMessages(manager), labels: (await manager.streams.info(name)).state }, before));
  const purge = must("channel", "remove", channel, "--purge", "--yes", "--space", space, "--plain");
  assert.match(purge, /Display labels: none \(restored store is read-only\)\./);
  assert.match(purge, /History:\s+1 retained messages purged/);
  await broker(async (_, manager) => assert.deepEqual({ chat: await chatMessages(manager), labels: (await manager.streams.info(name)).state }, { chat: before.chat - 1, labels: before.labels }));
  assert.doesNotMatch(must("channel", "--space", space), /#team\.restarted/);
  pass("after a broker restart the sealed populated channel is still refused and the sealed empty one is purged without a label write");
}

async function purgeOnReplacedStore(): Promise<void> {
  const channel = "team.states";
  const row = () => broker(async (_, manager) => {
    const stored = await manager.streams.getMessage(name, { last_by_subj: `$KV.cotal_display_labels_${space}.channel.${channel}` });
    return stored && JSON.parse(Buffer.from(stored.data).toString()) as { version: number; labels: string[] };
  });
  await broker(async (_, manager) => { await manager.streams.delete(name); });
  await seed("wrong");
  must("channel", "set", channel, "--desc", "Label state fixture", "--space", space);
  must("send", "--channel", channel, "retained before the purge", "--space", space);
  const before = await broker(async (_, manager) => chatMessages(manager));
  const refused = run("channel", "remove", channel, "--purge", "--yes", "--space", space, "--json");
  assert.equal(refused.status, 2, refused.stdout + refused.stderr);
  assert.equal(JSON.parse(refused.stdout).error.message, "The display label state could not be read. Nothing was removed.");
  assert.match(must("channel", "--space", space), /#team\.states/);
  assert.equal(await broker(async (_, manager) => chatMessages(manager)), before);
  pass("a broken label stream state refuses the purge by name before history or the registry entry is touched");
  await broker(async (_, manager) => { await manager.streams.delete(name); });
  await seed("empty");
  const versions: number[] = [];
  for (const round of [1, 2]) {
    const purge = must("channel", "remove", channel, "--purge", "--yes", "--space", space, "--plain");
    assert.match(purge, /Display labels: cleared\./);
    assert.match(purge, /History:\s+1 retained messages purged/);
    const stored = await row();
    assert.deepEqual(stored?.labels, []);
    versions.push(stored!.version);
    if (round === 1) {
      must("channel", "set", channel, "--desc", "Label state fixture", "--space", space);
      must("send", "--channel", channel, "retained for the second purge", "--space", space);
    }
  }
  assert.deepEqual(versions, [1, 2]);
  pass("a second purge of the same channel in a writable store succeeds and advances the label fence again");
}

function restore(path: string, empty: boolean, ...flags: string[]): string | null {
  const command = ["backup", "restore", path, ...flags];
  const row = JSON.parse(must(...command, "--json")).result;
  const manifest = manifestAt(path);
  const recorded = manifest.displayLabelCutAt === undefined ? manifest.sourceCutAt : manifest.displayLabelCutAt;
  const cut = empty || recorded == null ? null : new Date(recorded).toISOString();
  const notes = empty
    ? ["Display label history starts empty.", "The display label store is read-only."]
    : [cut === null ? "Restored display labels are read-only. The backup did not record their cut." : `Restored display labels are read-only (cut: ${cut}).`];
  if (flags.includes("--accept-missing-source") && manifest.selection !== "registry" && !flags.includes("--only")) notes.push("No previous store was retained.");
  notes.push(OPEN_LABEL_WARNING);
  console.log(`  ${path.split("/").at(-1)} JSON displayLabels: ${JSON.stringify(row.displayLabels)}`);
  assert.equal(row.displayLabels.cut, cut, "a label cut is never the artifact creation time or an unrelated registry cut");
  assert.deepEqual(row.displayLabels, { restored: true, readOnly: true, history: empty ? "empty" : "snapshot", cut, notes });
  if (flags.includes("--accept-missing-source")) {
    assert.equal(row.previousStore, null);
    const journal = readMaintenanceJournal(root);
    assert.ok(journal?.state === "active");
    assert.equal(journal.restore.previousSource, undefined);
    console.log("  missing-source JSON previousStore: null");
  }
  assert.equal(row.recreatedEmpty.includes(name), empty);
  assert.equal(row.restored.includes(name), !empty);
  if (!flags.includes("--accept-missing-source")) {
    const journal = readMaintenanceJournal(root);
    assert.ok(journal?.state === "active");
    assert.equal(row.previousStore, journal.restore.previousSource?.identity.path);
  }
  if (/^cotal-space-backup\/v[123]$/.test(manifest.format)) {
    assert.deepEqual([...row.restored].sort(), manifest.streams.map(({ stream }) => stream).sort());
    if (manifest.format !== "cotal-space-backup/v3") assert.ok(row.recreatedEmpty.includes(`EVP_${space}`));
    if (manifest.format === "cotal-space-backup/v1") assert.ok(row.recreatedEmpty.includes(`WFJ_${space}`));
  }
  return cut;
}

function readReceipt(path: string, cut: string | null, empty: boolean, ...flags: string[]): void {
  const receipt = must("backup", "restore", path, ...flags, "--plain");
  const lines = receipt.split(/\r?\n/).map((line) => line.trim());
  const expected = empty
    ? ["Display label history starts empty.", "The display label store is read-only."]
    : [cut === null ? "Restored display labels are read-only. The backup did not record their cut." : `Restored display labels are read-only (cut: ${cut}).`];
  if (flags.includes("--accept-missing-source") && manifestAt(path).selection !== "registry" && !flags.includes("--only")) expected.push("No previous store was retained.");
  expected.push(OPEN_LABEL_WARNING);
  const start = lines.indexOf(expected[0]!);
  assert.notEqual(start, -1, receipt);
  assert.deepEqual(lines.slice(start, start + expected.length), expected, receipt);
  for (const line of expected) console.log(`  ${path.split("/").at(-1)} receipt: ${line}`);
}

async function trustDrift(): Promise<void> {
  const project = realpathSync(mkdtempSync(join(root, "trust-project-")));
  const anchor = recordSmokeSandbox({ root: project, cotalHome: home, xdgConfigHome: configDir });
  const address = `nats://127.0.0.1:${await freePort()}`;
  const authSpace = `${space}_auth`;
  const config = displayLabelStreamConfig(authSpace);
  const key = `$KV.cotal_display_labels_${authSpace}.channel.team.ops`;
  const cli = (...args: string[]) => invoke(args, undefined, project, anchor);
  const succeeds = (...args: string[]) => {
    const result = cli(...args);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  try {
    succeeds("up", "--detach", "--server", address, "--space", authSpace);
    succeeds("channel", "set", "team.ops", "--desc", "survives trust drift", "--space", authSpace);
    const auth = loadSoleSpaceAuth(authDir(project));
    assert.ok(auth);
    const fixture = await signedConnector(auth, "label_backup_fixture", {
      pub: { allow: ["$JS.API.INFO", key, `$JS.API.STREAM.CREATE.${config.name}`, `$JS.API.STREAM.INFO.${config.name}`] },
      sub: { allow: ["_INBOX_label_backup_fixture.>"] },
    });
    const writer = await fixture(address);
    try {
      await (await jetstreamManager(writer)).streams.add(config);
      assert.equal((await jetstream(writer).publish(key, Buffer.from(bodies[0]))).stream, config.name);
    } finally { await writer.close(); }
    succeeds("down", "--preserve-state");
    const artifact = join(project, "trust-drift");
    succeeds("backup", "create", artifact);
    const manifest = manifestAt(artifact);
    assert.equal(manifest.displayLabels, "snapshot");
    assert.equal(manifest.streams.find((entry) => entry.stream === config.name)?.state.messages, 1);
    assert.ok(manifest.authority);
    const before = readMaintenanceJournal(project);
    assert.ok(before?.state === "ready");
    const source = lstatSync(before.source.path, { bigint: true });
    const target = join(project, "unwritten-after-drift");
    const { auth: rotated } = await rotateSystemCreds(project, authSpace);
    assert.equal(rotated.account.pub, auth.account.pub);
    const refused = cli("backup", "restore", artifact, "--store-dir", target, "--json");
    assert.equal(refused.status, 2);
    assert.equal(JSON.parse(refused.stdout).error.code, "CONFLICT");
    assert.match(refused.stdout + refused.stderr, /authority fingerprint does not match current trust state/);
    assert.deepEqual(readMaintenanceJournal(project), before);
    const after = lstatSync(before.source.path, { bigint: true });
    assert.deepEqual([after.dev, after.ino], [source.dev, source.ino]);
    assert.equal(existsSync(target), false);
    assert.equal(await isReachable(address), false);
    pass("full label-bearing restore refuses valid drift of the source trust commitment");
    const { result } = JSON.parse(succeeds("backup", "restore", artifact, "--only", "registry", "--json"));
    assert.deepEqual(result.displayLabels, { restored: true, readOnly: true, history: "empty", cut: null, notes: [
      "Display label history starts empty.", "The display label store is read-only.",
    ] });
    assert.deepEqual(result.restored, [`KV_cotal_channels_${authSpace}`]);
    assert.ok(result.recreatedEmpty.includes(config.name));
    const reader = await fixture(address);
    try {
      const { state, config: restored } = await (await jetstreamManager(reader)).streams.info(config.name);
      assert.equal(restored.sealed, true);
      assert.deepEqual([state.messages, state.bytes, state.last_seq], [0, 0, 0]);
    } finally { await reader.close(); }
    const channel = succeeds("channel", "show", "team.ops", "--space", authSpace, "--plain");
    assert.match(channel, /survives trust drift/);
    pass("registry narrowing after trust drift keeps channel settings and starts sealed with no label bytes");
  } finally { cli("down", "--yes"); }
}

function refuseCreate(label: string, expected: RegExp): void {
  const before = cells;
  for (const selection of ["full", "registry"]) {
    const path = join(root, `${label}-${selection}`);
    const result = run("backup", "create", path, "--only", selection, "--json");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, expected);
    assert.equal(existsSync(path), false);
    assert.equal(readMaintenanceJournal(root)?.state, "ready");
    pass(`${selection} backup refuses ${label} by name`);
  }
  assert.equal(cells - before, 2);
}

function corruptions(full: string): void {
  const before = cells;
  const original = manifestAt(full);
  const member = original.files.find((file) => file.stream === name)!;
  for (const fault of ["missing", "size", "hash", "native", "undeclared", "contradiction", "duplicate"] as const) {
    const copy = join(root, `bad-${fault}`);
    cpSync(full, copy, { recursive: true });
    const edited = manifestAt(copy);
    const declaration = edited.files.find((file) => file.stream === name)!;
    const file = join(copy, member.path);
    if (fault === "missing") rmSync(file);
    if (fault === "size") declaration.size += 1;
    if (fault === "hash") declaration.sha256 = "f".repeat(64);
    if (fault === "native") {
      const bytes = Buffer.from("not a native stream snapshot");
      writeFileSync(file, bytes);
      declaration.size = bytes.length;
      declaration.sha256 = createHash("sha256").update(bytes).digest("hex");
    }
    if (fault === "undeclared") {
      edited.streams = edited.streams.filter((entry) => entry.stream !== name);
      edited.files = edited.files.filter((entry) => entry.stream !== name);
      rmSync(file);
    }
    if (fault === "contradiction") edited.displayLabels = "absent";
    if (fault === "duplicate") edited.streams.push(edited.streams.find((entry) => entry.stream === name)!);
    writeFileSync(join(copy, "manifest.json"), JSON.stringify(edited));
    for (const flags of [[], ["--only", "registry"]]) {
      const target = join(root, `unwritten-${fault}-${flags.length}`);
      const result = run("backup", "restore", copy, "--json", "--store-dir", target, ...flags);
      assert.notEqual(result.status, 0);
      assert.ok((result.stdout + result.stderr).includes(fault === "native" ? name : member.path), result.stdout + result.stderr);
      assert.equal(existsSync(target), false);
      assert.equal(readMaintenanceJournal(root)?.state, "ready");
      pass(`${flags.length ? "registry selection" : "full restore"} rejects ${fault} with no target`);
    }
  }
  assert.equal(cells - before, 14);
}

async function nativeInventoryFaults(withLabels: string): Promise<void> {
  const before = cells;
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const source = lstatSync(ready.source.path, { bigint: true });
  for (const phase of ["quarantine", "target"] as const) {
    const target = join(root, `unwritten-native-${phase}`);
    const result = invoke(["backup", "restore", withLabels, "--store-dir", target, "--json"], `inventory-${phase}:${name}`);
    const report = result.stdout + result.stderr;
    assert.notEqual(result.status, 0, report);
    assert.match(report, new RegExp(`smoke-injected ${phase} inventory refusal after reading ${spaceBackupInventory(space, false, true).full.length} streams: missing \\[\\], unexpected \\[\\]`));
    assert.equal(readMaintenanceJournal(root)?.state, "ready");
    assert.equal(existsSync(target), false);
    const after: BigIntStats = lstatSync(ready.source.path, { bigint: true });
    assert.deepEqual([after.dev, after.ino], [source.dev, source.ino]);
    assert.equal(await isReachable(server), false);
    pass(`a refusal at the ${phase} inventory check stops the restore before activation and rolls back`);
  }
  must("up", "--detach");
  await broker(async (_, manager) => {
    const restored = await manager.streams.info(name);
    assert.equal(restored.config.sealed, false);
    assert.equal(restored.state.messages, bodies.length);
    await assertLabelRows(manager, bodies);
  });
  stop();
  pass("the original stopped store reopens with its unchanged fixture rows after both refusals");
  await inventoryChecksOnOwnBroker();
  assert.equal(cells - before, 8);
}

/** The shipped inventory checks against a nats-server this smoke owns, whose streams this smoke
 *  creates and removes over its own connection. */
async function inventoryChecksOnOwnBroker(): Promise<void> {
  const before = cells;
  assert.equal(process.env.COTAL_SMOKE_FAIL_RESTORE_STREAM, undefined);
  const url = `nats://127.0.0.1:${await freePort()}`;
  const store = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const child = spawn("nats-server", ["-js", "-sd", store, "-p", new URL(url).port, "-a", "127.0.0.1"], { stdio: "ignore" });
  const release = teardownOnSignal(child, store);
  const logins: IsolatedMaintenanceScope[] = [];
  const restoreBroker = {
    server: url,
    async addLogin(scope: IsolatedMaintenanceScope | ((connId: string) => IsolatedMaintenanceScope)) {
      const connId = `U${randomBytes(28).toString("hex").toUpperCase()}`;
      const resolved = typeof scope === "function" ? scope(connId) : scope;
      logins.push(resolved);
      return { user: "smoke", pass: "smoke", connId, scope: resolved };
    },
  };
  const inventory = spaceBackupInventory(space, false, true);
  const artifact = [...inventory.full];
  const complete = [...inventory.full, ...inventory.excluded.map(({ name: stream }) => stream)];
  const extra = `OBJ_cotal_xfer_${space}_smokefixture`;
  const mismatch = (phase: string, missing: string, unexpected: string) => ({ message: `${phase} inventory mismatch: missing [${missing}], unexpected [${unexpected}]` });
  let nc: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await awaitBrokerReady(() => isReachable(url), { servers: url, attempts: 50, delayMs: 100 });
    nc = await connect({ servers: url, reconnect: false });
    const manager = await jetstreamManager(nc);
    const add = (stream: string) => manager.streams.add(stream === name ? displayLabelStreamConfig(space) : { name: stream, subjects: [`smoke.${stream}.>`] });
    const quarantine = () => assertRestoredInventory(restoreBroker, artifact, "quarantine");
    const target = () => assertPreactivationInventory(restoreBroker, space, []);
    for (const stream of artifact) await add(stream);
    await quarantine();
    await add(extra);
    await assert.rejects(quarantine, mismatch("quarantine", "", extra));
    assert.equal(await manager.streams.delete(extra), true);
    pass("quarantine inventory check refuses a real extra stream by name and accepts the exact set");
    assert.equal(await manager.streams.delete(name), true);
    await assert.rejects(quarantine, mismatch("quarantine", name, ""));
    pass("quarantine inventory check refuses a removed label stream by name");
    await add(name);
    for (const stream of complete) if (!artifact.includes(stream)) await add(stream);
    await target();
    pass("final inventory check accepts the declared streams with the label stream");
    await add(extra);
    await assert.rejects(target, mismatch("target", "", extra));
    assert.equal(await manager.streams.delete(extra), true);
    pass("final inventory check refuses a real extra stream by name");
    assert.equal(await manager.streams.delete(name), true);
    await assert.rejects(target, mismatch("target", name, ""));
    pass("final inventory check refuses a removed label stream by name");
    assert.deepEqual(logins, Array(6).fill({ profile: "restore", scope: { operation: "inventory" } }));
  } finally {
    await nc?.close();
    await killAndAwaitExit(child);
    release();
    rmSync(store, { recursive: true, force: true });
  }
  assert.equal(cells - before, 5);
}
/** Adapt current native snapshots to the independently pinned open-mode inventory of each old format. */
function legacyArtifact(absent: string, version: 1 | 2 | 3): string {
  const copy = join(root, `adapted-legacy-v${version}`);
  cpSync(absent, copy, { recursive: true });
  const manifest = manifestAt(copy);
  delete manifest.displayLabels;
  delete manifest.sourceCutAt;
  delete manifest.displayLabelCutAt;
  manifest.format = `cotal-space-backup/v${version}`;
  const expected = new Set([
    `KV_cotal_channels_${space}`, `CHAT_${space}`, `DM_${space}`, `TASK_${space}`,
    `INBOX_${space}`, `DLV_${space}`, `KV_cotal_acl_${space}`, `KV_cotal_members_${space}`,
    ...(version < 3 ? [] : [`EVP_${space}`]),
    ...(version === 1 ? [] : [`WFJ_${space}`, `KV_cotal_records_${space}`, `KV_cotal_admission_${space}`]),
  ]);
  for (const file of manifest.files) if (file.stream && !expected.has(file.stream)) rmSync(join(copy, file.path));
  manifest.streams = manifest.streams.filter((entry) => expected.has(entry.stream));
  manifest.files = manifest.files.filter((entry) => !entry.stream || expected.has(entry.stream));
  assert.deepEqual(manifest.streams.map(({ stream }) => stream).sort(), [...expected].sort());
  assert.deepEqual(manifest.files.filter(({ kind }) => kind === "snapshot").map(({ stream }) => stream).sort(), [...expected].sort());
  assert.deepEqual(manifest.files.map(({ path }) => path).sort(), [...manifest.streams.map(({ snapshot }) => snapshot), manifest.checkpoints].sort());
  assert.deepEqual(readdirSync(copy).sort(), ["manifest.json", ...manifest.files.map(({ path }) => path)].sort());
  writeFileSync(join(copy, "manifest.json"), JSON.stringify(manifest));
  return copy;
}

async function seed(variant: "empty" | "full" | "unknown" | "wrong"): Promise<void> {
  await broker(async (nc, manager) => {
    if (variant === "unknown") await manager.streams.add({ name: "KV_extra_backup_labels", subjects: ["$KV.extra_backup_labels.>"] });
    else {
      const config = displayLabelStreamConfig(space);
      await manager.streams.add(variant === "wrong" ? { ...config, max_msg_size: 200 } : config);
      if (variant === "full") for (const bytes of bodies)
        assert.equal((await jetstream(nc).publish(subject, Buffer.from(bytes))).stream, name);
    }
  });
}

async function missingSourceJson(path: string): Promise<void> {
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  renameSync(ready.source.path, join(root, "missing-source-saved"));
  const cut = restore(path, true, "--accept-missing-source");
  await assertSealed([], cut, "empty");
  pass("missing-source registry restore reports no retained store and seals empty label history");
}

/** The default run starts each of these modes in a process of its own, with its own root and broker,
 *  and asserts the cells they print; a flag only selects one of them. */
const RECOVERY_SMOKE = "backup-display-labels-recovery-live.smoke.ts";
const FAULT_SMOKE = "backup-display-labels-faults.smoke.ts";
const WORDING = "backup-display-labels-wording.smoke.ts";
const WAYOUT = "backup-display-labels-wayout.smoke.ts";
const FOCUSED_MODES: readonly (readonly [readonly string[], number, string?])[] = [
  [["--crash-only"], 3, FAULT_SMOKE],
  [["--unlisted-only"], 1, FAULT_SMOKE],
  [["--lost-cold-only"], 1, FAULT_SMOKE],
  [["--unpersisted-seal-only"], 1, FAULT_SMOKE],
  [["--capture-named-only"], 6, FAULT_SMOKE],
  [["--teardown-named-only"], 3, FAULT_SMOKE],
  [["--earlier-release-only"], 3],
  [["--old-active-only"], 1],
  [["--resume-seal-only"], 1],
  [["--empty-history-rows-only"], 2],
  [["--label-consumer-only"], 2],
  [["--noncanonical-cut-only"], 2],
  [["--unreadable-label-only"], 1],
  [["--unreadable-label-only", "--capture"], 2],
  [["--lost-label-only"], 1],
  [["--lost-label-only", "--capture"], 2],
  [["--inspection-failure-only"], 1],
  [["--journal-receipt-only"], 1],
  [["--journal-receipt-only", "--missing"], 1],
  [["--journal-receipt-only", "--other"], 1],
  [["--uninspectable-reasons-only"], 3],
  [["--older-label-cut-only"], 1],
  [["--invalid-label-subject-only"], 2],
  [["--disaster-receipt-only"], 2],
  [["--damaged-receipt-only"], 1],
  [["--damaged-previous-only"], 1],
  [["--damaged-previous-only", "--fail-previous-clone"], 1],
  [["--unknown-previous-only"], 1],
  [["--operator-output-only"], 3],
  [["--open-receipt-only"], 2],
  [["--space-name-only"], 1],
  [["--human-receipt-only"], 1],
  [["--human-receipt-only", "--registry"], 1],
  [["--empty-fallback-only"], 1],
  [["--receipts-only"], 11],
  [["--order-no-mark-only"], 1, RECOVERY_SMOKE],
  [["--order-watchdog-only"], 1, RECOVERY_SMOKE],
  [["--degraded-only"], 2, RECOVERY_SMOKE],
  [["--active-restart-only"], 2, RECOVERY_SMOKE],
  [["--named-failures-only"], 2, RECOVERY_SMOKE],
  [["--adoption-receipt-only"], 1, RECOVERY_SMOKE],
  [["--adopted-owes-seal-only"], 2, RECOVERY_SMOKE],
  [["--degraded-cleanup-only"], 1, RECOVERY_SMOKE],
  [["--owed-cleanup-only"], 1, RECOVERY_SMOKE],
  [["--degraded-replaced-only"], 1, RECOVERY_SMOKE],
  [["--owed-replaced-only"], 1, RECOVERY_SMOKE],
  [["--active-running-only"], 2, RECOVERY_SMOKE],
  [["--owed-then-recovered-only"], 1, RECOVERY_SMOKE],
  [["--orphan-handshake-only"], 2, RECOVERY_SMOKE],
  [["--orphan-record-cleared-only"], 9, RECOVERY_SMOKE],
  [["--state-without-cut-only"], 2, RECOVERY_SMOKE],
  [["--orphan-record-json-only"], 1, RECOVERY_SMOKE],
  [["--orphan-record-edges-only"], 2, RECOVERY_SMOKE],
  [["--orphan-future-only"], 1, RECOVERY_SMOKE],
  [["--orphan-future-link-only"], 1, RECOVERY_SMOKE],
  [["--orphan-young-recover-only"], 1, RECOVERY_SMOKE],
  [["--only-copy-wording-only"], 1, WORDING],
  [["--only-copy-wording-only", "--identical"], 1, WORDING],
  [["--discard-wording-only"], 1, WORDING],
  [["--discard-wording-only", "--registry"], 1, WORDING],
  [["--earlier-cleanup-only"], 2, WORDING],
  [["--seal-journal-only"], 1, WORDING],
  [["--seal-journal-only", "--revision"], 1, WORDING],
  [["--downgrade-only"], 8, WORDING],
  [["--receipt-reader-only"], 1, WORDING],
  [["--receipt-reader-only", "--dropped-stream"], 1, WORDING],
  [["--receipt-reader-only", "--state-on-empty"], 1, WORDING],
  [["--words-lists-only"], 1, WORDING],
  [["--words-lists-only", "--earlier-release"], 1, WORDING],
  [["--warning-codes-only", "--json"], 1, WORDING],
  [["--warning-codes-only", "--plain"], 1, WORDING],
  [["--warning-codes-only", "--newer-cut", "--json"], 1, WORDING],
  [["--warning-codes-only", "--newer-cut", "--plain"], 1, WORDING],
  [["--owed-cleanup-early-only"], 1, RECOVERY_SMOKE],
  [["--owed-cleanup-early-only", "--clean"], 1, RECOVERY_SMOKE],
  [["--owed-cleanup-early-only", "--stopped"], 1, RECOVERY_SMOKE],
  [["--owed-cleanup-early-only", "--stopped", "--clean"], 1, RECOVERY_SMOKE],
  [["--main-codes-only", "--no-runs"], 1, WORDING],
  [["--main-codes-only", "--accounts"], 1, WORDING],
  [["--main-codes-only", "--registry"], 1, WORDING],
  [["--main-codes-only", "--newer-cut"], 1, WORDING],
  [["--main-codes-only", "--labels-only"], 1, WORDING],
  [["--main-codes-only", "--no-labels"], 1, WORDING],
  [["--known-only", "--registry"], 1, WORDING],
  [["--known-only", "--full"], 1, WORDING],
  [["--adopted-unsealed-empty-only"], 2, RECOVERY_SMOKE],
  [["--owed-rows-only"], 1, RECOVERY_SMOKE],
  [["--teardown-late-only"], 5, FAULT_SMOKE],
  [["--earlier-refused-only"], 1, WAYOUT],
  [["--active-dead-end-only"], 2, WAYOUT],
  [["--dry-run-only"], 1, WAYOUT],
  [["--dry-run-only", "--sealed"], 1, WAYOUT],
  [["--removes-only"], 1, WAYOUT],
  [["--removes-only", "--rows"], 1, WAYOUT],
  [["--permissions-only"], 1, WAYOUT],
  [["--unlistable-only"], 1, WAYOUT],
  [["--unlisted-only"], 1, WAYOUT],
  [["--unlistable-account-only"], 1, WAYOUT],
  [["--same-as-base-only", "pre-commit"], 1, WAYOUT],
  [["--same-as-base-only", "earlier-absent"], 1, WAYOUT],
  [["--same-as-base-only", "earlier-sealed-empty"], 1, WAYOUT],
  [["--same-as-base-only", "this-release-drifted"], 1, WAYOUT],
  [["--same-as-base-only", "active"], 1, WAYOUT],
  [["--unreadable-listing-only"], 1, WAYOUT],
  [["--unsealed-only"], 1, WAYOUT],
  [["--seal-read-only"], 1, WAYOUT],
  [["--first-read-only"], 1, WAYOUT],
  [["--error-answer-only"], 1, WAYOUT],
  [["--first-answer-only"], 1, WAYOUT],
  [["--seal-fails-only"], 1, WAYOUT],
  [["--owner-alive-only"], 1, WAYOUT],
  [["--owner-unknown-only"], 1, WAYOUT],
  [["--owner-alive-sealed-only"], 1, WAYOUT],
];

function runFocusedModes(): void {
  for (const [flags, expected, file] of FOCUSED_MODES) {
    const child = spawnSync(process.execPath, [...process.execArgv, file ? join(import.meta.dirname, file) : process.argv[1]!, ...flags], { env: process.env, encoding: "utf8", timeout: 1_500_000, maxBuffer: 1 << 26 });
    const output = `${child.stdout}${child.stderr}`;
    assert.equal(child.status, 0, `${flags.join(" ")}\n${output}`);
    const reported = /^COTAL_SMOKE_SENTINEL cells=(\d+) passed=(\d+) failed=0$/m.exec(child.stdout);
    assert.ok(reported && reported[1] === reported[2], `${flags.join(" ")} printed no sentinel\n${output}`);
    assert.equal(Number(reported[1]), expected, `${flags.join(" ")} ran ${reported[1]} cells`);
    for (const line of output.split("\n")) if (!line.startsWith("COTAL_SMOKE_SENTINEL")) console.log(line);
    cells += expected;
  }
}

try {
  if (process.argv.includes("--noncanonical-cut-only")) {
    await noncanonicalCut();
    assert.equal(cells, 2);
  } else if (process.argv.includes("--label-consumer-only")) {
    await labelStreamConsumer();
    assert.equal(cells, 2);
  } else if (process.argv.includes("--empty-history-rows-only")) {
    await emptyHistoryWithRows();
    assert.equal(cells, 2);
  } else if (process.argv.includes("--resume-seal-only")) {
    await resumeSealCheck(legacySource());
    assert.equal(cells, 1);
  } else if (process.argv.includes("--old-active-only")) {
    await recoverOldActiveRestore(legacySource());
    assert.equal(cells, 1);
  } else if (process.argv.includes("--earlier-release-only")) {
    await recoverEarlierReleaseRestores(legacySource());
    assert.equal(cells, 3);
  } else if (process.argv.includes("--unreadable-label-only")) {
    const captureOnly = process.argv.includes("--capture");
    await unreadableLabelStore(legacySource(), captureOnly);
    assert.equal(cells, captureOnly ? 2 : 1);
  } else if (process.argv.includes("--lost-label-only")) {
    const captureOnly = process.argv.includes("--capture");
    await lostLabelStore(legacySource(), captureOnly);
    assert.equal(cells, captureOnly ? 2 : 1);
  } else if (process.argv.includes("--inspection-failure-only")) {
    await previousInspectionFailure(legacySource());
    assert.equal(cells, 1);
  } else if (process.argv.includes("--journal-receipt-only")) {
    await journalReceipts(process.argv.includes("--missing") ? "missing" : process.argv.includes("--other") ? "other" : "unreadable");
    assert.equal(cells, 1);
  } else if (process.argv.includes("--uninspectable-reasons-only")) {
    await uninspectableReasons();
    assert.equal(cells, 3);
  } else if (process.argv.includes("--older-label-cut-only")) {
    await fallbackWithNewerLabels();
    assert.equal(cells, 1);
  } else if (process.argv.includes("--invalid-label-subject-only")) {
    await invalidLabelSubject();
    assert.equal(cells, 2);
  } else if (process.argv.includes("--disaster-receipt-only")) {
    await disasterReceipts();
    assert.equal(cells, 2);
  } else if (process.argv.includes("--damaged-receipt-only")) {
    await damagedReceipt(legacySource());
    assert.equal(cells, 1);
  } else if (process.argv.includes("--damaged-previous-only")) {
    await damagedPreviousStore(legacySource(), process.argv.includes("--fail-previous-clone"));
    assert.equal(cells, 1);
  } else if (process.argv.includes("--unknown-previous-only")) {
    await damagedReceipt(legacySource(), true);
    assert.equal(cells, 1);
  } else if (process.argv.includes("--operator-output-only")) {
    await labelOperatorOutput(legacySource());
    assert.equal(cells, 3);
  } else if (process.argv.includes("--open-receipt-only")) {
    await openLabelReceipt(legacySource());
    assert.equal(cells, 2);
  } else if (process.argv.includes("--held-publish-only")) {
    const { full } = await openSpaceArtifacts();
    must("up", "--detach");
    await heldPublishAcrossRestore(full, manifestAt(full).sourceCutAt!);
    assert.equal(cells, 9);
  } else if (process.argv.includes("--post-seal-only")) {
    must("up", "--detach", "--open", "--server", server, "--space", space);
    await seed("full");
    await postSealFailure();
    assert.equal(cells, 1);
  } else if (process.argv.includes("--purge-boundary-only")) {
    const { full } = await openSpaceArtifacts();
    const cut = restore(full, false);
    await purgeAfterLabelCut(cut);
    await checkOpenPurgeWithoutLabels();
    retireRestore();
    await purgeAfterRestart(cut);
    await purgeOnReplacedStore();
    assert.equal(cells, 13);
  } else if (process.argv.includes("--space-name-only")) {
    await dottedSpaceScenario();
    assert.equal(cells, 1);
  } else if (process.argv.includes("--human-receipt-only")) {
    await humanRestoreWithDamagedJournal(legacySource(), process.argv.includes("--registry"));
    assert.equal(cells, 1);
  } else if (process.argv.includes("--empty-fallback-only")) {
    await emptyFallbackScenario(legacySource());
    assert.equal(cells, 1);
  } else if (process.argv.includes("--trust-receipt-only")) {
    await trustDrift();
    must("up", "--detach", "--open", "--server", server, "--space", space);
    stop();
    await missingSourceJson(backup("missing-source-registry", true));
    assert.equal(cells, 3);
  } else if (process.argv.includes("--receipts-only")) {
    await receiptScenarios();
    assert.equal(cells, 11);
  } else if (process.argv.includes("--seals-only")) {
    const { full, registry, empty, absent } = await openSpaceArtifacts();
    await populatedRestoreScenarios(full, absent);
    await emptyRestoreScenarios(registry, full, empty, absent);
    assert.equal(cells, 26);
  } else if (process.argv.includes("--consent-only")) {
    const { full, absent } = await openSpaceArtifacts();
    restore(full, false);
    retireRestore();
    stop();
    await assertSealed([], restore(legacyArtifact(absent, 3), true), "empty");
    assertLabelCleanupConsent();
    assert.equal(cells, 9);
  } else if (process.argv.includes("--legacy-only")) {
    await adaptedLegacyScenarios(legacySource(), [1, 2, 3]);
    assert.equal(cells, 3);
  } else if (process.argv.includes("--inventory-only")) {
    await inventoryScenarios();
    assert.equal(cells, 8);
  } else {
    await openSpaceScenarios();
    assert.equal(cells, 61);
    await trustDrift();
    assert.equal(cells, 63);
    runFocusedModes();
    assert.equal(FOCUSED_MODES.length, 113);
    assert.equal(FOCUSED_MODES.reduce((sum, [, expected]) => sum + expected, 0), 176);
    assert.equal(counted(), 63 + 176);
  }
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=0`);
} finally {
  run("down", "--yes");
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}

async function damagedReceipt(path: string, unreadable = false): Promise<void> {
  const journal = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const copy = join(root, "active-journal.original");
  const preload = join(root, "damaged-receipt.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to !== ${JSON.stringify(journal)}) return;
      const state = JSON.parse(fs.readFileSync(to, 'utf8'));
      if (state.state !== 'active') return;
      fs.copyFileSync(to, ${JSON.stringify(copy)});
      if (${unreadable}) fs.writeFileSync(to, '{');
      else {
        state.launch.displayLabelCut = 'not a recorded cut';
        fs.writeFileSync(to, JSON.stringify(state));
      }
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const result = invoke(["backup", "restore", path, "--json"], undefined, root, sandbox, preload);
  assert.ok(existsSync(copy), "the real activation must write its active journal before injecting damage");
  const active = JSON.parse(readFileSync(copy, "utf8"));
  assert.equal(active.state, "active");
  renameSync(copy, journal);
  await assertSealed([], null, "empty");
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.outcome, "ok");
  assert.equal(report.result.journalState, "active");
  assert.equal(report.result.attemptId, active.restore.attemptId);
  assert.equal(report.result.displayLabels, undefined);
  if (unreadable) {
    assert.match(JSON.stringify(report.warnings), /display label history of the previous store is unknown/i);
    pass("a completed restore names the unknown previous label history when the active journal cannot be read");
    return;
  }
  assert.match(report.warnings.find(({ code }: { code: string }) => code === "DISPLAY_LABEL_RECEIPT_UNAVAILABLE")?.message ?? "", /display label receipt.*invalid display label cut/i);
  pass("a damaged post-activation label receipt warns without failing the completed restore");
}

async function humanRestoreWithDamagedJournal(path: string, registry = false): Promise<void> {
  const journal = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const copy = join(root, "active-journal.original");
  const preload = join(root, "damaged-human-receipt.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to !== ${JSON.stringify(journal)}) return;
      if (JSON.parse(fs.readFileSync(to, 'utf8')).state !== 'active') return;
      fs.copyFileSync(to, ${JSON.stringify(copy)});
      fs.writeFileSync(to, '{');
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const result = invoke(["up", "--restore", path, ...(registry ? ["--restore-only", "registry"] : []), "--detach"], undefined, root, sandbox, preload);
  assert.ok(existsSync(copy), "the real activation must write its active journal before injecting damage");
  const active = JSON.parse(readFileSync(copy, "utf8"));
  assert.equal(active.state, "active");
  renameSync(copy, journal);
  await assertSealed([], null, "empty");
  const output = result.stdout + result.stderr;
  assert.equal(result.status, 0, output);
  assert.match(output, new RegExp(`restored the backup .* as restore attempt ${active.restore.attemptId}`));
  assert.match(output, /display label history of the previous store is unknown/i);
  if (registry) {
    assert.match(output, /Display label history starts empty\./);
    pass("a completed registry up --restore with an unreadable active journal keeps its empty label history notice");
    return;
  }
  pass("a completed up --restore with an unreadable active journal prints its receipt and the warning instead of failing");
}

async function dottedSpaceScenario(): Promise<void> {
  const invalid = run("up", "--detach", "--open", "--server", server, "--space", "label.dot");
  const startup = invalid.stdout + invalid.stderr;
  if (invalid.status !== 0) {
    assert.equal(await isReachable(server), false);
    assert.equal(readMaintenanceJournal(root), undefined);
    assert.match(startup, /a space name is 1 to 64 letters, digits, underscores or hyphens.*nothing was started or written/, "the refusal says why: the name is not a valid space");
    console.log(startup);
    pass("an explicit space with a dot is refused before a listener opens");
    return;
  }
  stop();
  const path = backup("dotted-space");
  const result = run("backup", "restore", path, "--store-dir", join(root, "dotted-target"), "--json");
  assert.fail(`a dotted space reached restore: ${result.stdout + result.stderr}`);
}

async function emptyFallbackScenario(path: string): Promise<void> {
  must("up", "--detach");
  await seed("empty");
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const manifest = manifestAt(path);
  manifest.createdAt = new Date(Date.parse(ready.cut.intentAt) + 1_000).toISOString();
  writeFileSync(join(path, "manifest.json"), JSON.stringify(manifest));
  const { result } = JSON.parse(must("backup", "restore", path, "--store-dir", join(root, "empty-fallback-target"), "--json"));
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active");
  assert.equal(active.launch.previousLabelsEmpty, true);
  must("backup", "cleanup-fallback", result.attemptId, "--yes", "--json");
  assert.equal(existsSync(ready.source.path), false);
  await assertSealed([], null, "empty");
  pass("a previous bucket proved initially empty can be cleaned without discarding history");
}

async function damagedPreviousStore(absent: string, failClone: boolean): Promise<void> {
  const path = legacyArtifact(absent, 3);
  must("up", "--detach");
  await seed("full");
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const manifest = manifestAt(path);
  manifest.createdAt = new Date(Date.parse(ready.cut.intentAt) + 1_000).toISOString();
  writeFileSync(join(path, "manifest.json"), JSON.stringify(manifest));
  const relative = join("jetstream", "$G", "streams", name, "meta.sum");
  const metadata = join(ready.source.path, relative);
  const invalid = readFileSync(metadata);
  if (failClone) symlinkSync("meta.sum", join(ready.source.path, "jetstream", "$G", "streams", name, "unreadable-link"));
  else { invalid[0] = invalid[0] === 48 ? 49 : 48; writeFileSync(metadata, invalid); }
  const report = JSON.parse(must("backup", "restore", path, "--store-dir", join(root, "restored"), "--json"));
  assert.equal(report.outcome, "ok");
  assert.equal(report.result.previousStore, ready.source.path);
  await assertSealed([], null, "empty");
  assert.match(must("channel", "show", "team.ops", "--space", space, "--plain"), /settings survive/);
  const attempt = report.result.attemptId;
  const preview = must("backup", "cleanup-fallback", attempt, "--dry-run", "--json");
  const blocked = run("backup", "cleanup-fallback", attempt, "--yes", "--json");
  assert.notEqual(blocked.status, 0);
  const damaged = readMaintenanceJournal(root);
  assert.ok(damaged?.state === "active");
  assertPreviousLabels(`damaged previous store${failClone ? " (uncopyable)" : ""}, maybe`, damaged.launch, false, true);
  assert.doesNotMatch(blocked.stdout + blocked.stderr, WRITTEN_TO);
  assert.match(blocked.stdout + blocked.stderr, /may hold the only copy of any display label history/);
  assert.deepEqual(readFileSync(metadata), invalid);
  assert.match(JSON.stringify(report.warnings), /the previous store.*could not be inspected/i);
  assert.deepEqual(report.warnings.filter(({ message }: { message: string }) => /could not be inspected/.test(message)).map(({ code }: { code: string }) => code), ["DISPLAY_LABEL_HISTORY_NOT_RESTORED"]);
  assert.match(preview, /the previous store.*could not be inspected/i);
  retireRestore();
  assert.equal(existsSync(ready.source.path), false);
  pass(`adapted v3 restore retains a previous store with ${failClone ? "an uncopyable label directory" : "unreadable label metadata"} until explicitly discarded`);
}

async function labelOperatorOutput(absent: string): Promise<void> {
  const missing = must("backup", "create", join(root, "plain-absent"), "--plain");
  must("up", "--detach");
  await seed("full");
  stop();
  const full = join(root, "plain-full");
  const populated = must("backup", "create", full, "--plain");
  const receipt = JSON.parse(must("backup", "restore", absent, "--json"));
  await assertSealed([], null, "empty");
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "active" && journal.restore.previousSource);
  const rows = join(journal.restore.previousSource.identity.path, "jetstream", "$G", "streams", name, "msgs");
  const blocks = readdirSync(rows).filter((file) => file.endsWith(".blk")).map((file) => readFileSync(join(rows, file)));
  assert.equal(bodies.filter((body) => blocks.some((block) => block.includes(body))).length, 3);
  for (const [label, output, pattern] of [
    ["absent bucket in full create output", missing, /Display labels\s*[: ]\s*absent/i],
    ["label snapshot in full create output", populated, /Display labels\s*[: ]\s*snapshot/i],
    ["labels in the newer-cut warning", JSON.stringify(receipt.warnings), /Later changes to [^.]*display labels[^.]* are not restored/i],
  ] as const) {
    assert.match(output, pattern, `${label} missing`);
    pass(label);
  }
}

async function openLabelReceipt(path: string): Promise<void> {
  for (const format of ["--json", "--plain"]) {
    const output = must("backup", "restore", path, format);
    await assertSealed([], null, "empty");
    const notes = format === "--json" ? JSON.parse(output).result.displayLabels.notes.join(" ") : output.replace(/\s+/g, " ");
    assert.ok(notes.includes(OPEN_LABEL_WARNING), `missing open-mode warning in ${format}: ${notes}`);
    pass(`open restore gives the replacement warning in ${format}`);
    retireRestore();
    stop();
  }
}

async function disasterReceipts(): Promise<void> {
  for (const format of ["--plain", "--json"]) {
    if (format === "--plain") must("up", "--detach", "--open", "--server", server, "--space", space);
    stop();
    const path = backup(`registry-disaster${format}`, true);
    const ready = readMaintenanceJournal(root);
    assert.ok(ready?.state === "ready");
    renameSync(ready.source.path, join(root, `preserved-disaster-source${format}`));
    const result = run("backup", "restore", path, "--accept-missing-source", format);
    assert.equal(result.status, 0, result.stderr);
    await assertSealed([], null, "empty");
    if (format === "--json") assert.equal(JSON.parse(result.stdout).result.previousStore, null);
    const output = result.stdout + result.stderr;
    assert.equal(output.match(/No previous store was retained\./g)?.length, 1, output);
    pass(`a registry disaster ${format} receipt reports the missing previous store once`);
    retireRestore();
  }
}

async function invalidLabelSubject(): Promise<void> {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  const outside = `$KV.cotal_display_labels_${space}.unexpected.key`;
  await broker(async (nc, manager) => {
    await manager.streams.add(displayLabelStreamConfig(space));
    assert.equal((await jetstream(nc).publish(outside, Buffer.from(bodies[0]))).stream, name);
  });
  stop();
  refuseCreate("invalid label subject", new RegExp(`${name}: unexpected or duplicate stored label subject`));
  must("up", "--detach");
  await broker(async (_, manager) => {
    assert.equal((await manager.streams.info(name)).state.messages, 1);
    const row = await manager.streams.getMessage(name, { seq: 1 });
    assert.equal(row?.subject, outside);
    assert.deepEqual(Buffer.from(row!.data), Buffer.from(bodies[0]));
  });
}

async function fallbackWithNewerLabels(): Promise<void> {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  await seed("full");
  stop();
  const first = backup("first-cut");
  const cut = manifestAt(first).sourceCutAt!;
  must("up", "--detach");
  const extra = Buffer.from('{"version":4,"labels":["newer"]}');
  await broker(async (nc) => assert.equal((await jetstream(nc).publish(subject, extra)).seq, 4));
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const artifact = manifestAt(first);
  artifact.displayLabelCutAt = cut;
  artifact.createdAt = new Date(Date.parse(ready.cut.intentAt) + 1_000).toISOString();
  writeFileSync(join(first, "manifest.json"), JSON.stringify(artifact));
  assert.equal(restore(first, false), cut);
  await assertSealed(bodies, cut);
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active" && active.restore.previousSource);
  assert.notEqual(active.launch.previousCutNewer, true);
  const previous = active.restore.previousSource.identity.path;
  const blocks = join(previous, "jetstream", "$G", "streams", name, "msgs");
  const contents = () => readdirSync(blocks).filter((file) => file.endsWith(".blk")).map((file) => readFileSync(join(blocks, file)));
  const before = contents();
  assert.ok(before.some((block) => block.includes(extra)));
  const cleanup = run("backup", "cleanup-fallback", active.restore.attemptId, "--yes", "--json");
  assert.notEqual(cleanup.status, 0, `${name}: cleanup removed the only newer label row without --discard-history`);
  assertPreviousLabels("older label cut over newer rows, maybe: the restore brought a label stream back", active.launch, false, undefined);
  assert.match(cleanup.stdout + cleanup.stderr, /may hold the only copy of any display label history/);
  assert.doesNotMatch(cleanup.stdout + cleanup.stderr, WRITTEN_TO);
  assert.match(cleanup.stdout + cleanup.stderr, /--discard-history/);
  assert.deepEqual(contents(), before);
  await assertSealed(bodies, cut);
  pass("a later archive of an older label cut cannot waive consent to remove the newer previous rows");
}

async function openSpaceArtifacts(): Promise<{ full: string; registry: string; empty: string; absent: string }> {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  must("channel", "set", "team.ops", "--desc", "settings survive", "--space", space);
  stop();
  const absent = backup("absent");
  assert.equal(manifestAt(absent).displayLabels, "absent");
  assert.ok(!manifestAt(absent).streams.some(({ stream }) => stream === name));
  pass("the never-created bucket is absent in a full artifact");
  assert.equal(manifestAt(backup("absent-registry", true)).displayLabels, "omitted");
  pass("an absent label bucket does not change registry backup membership");
  must("up", "--detach");
  await seed("empty");
  stop();
  const empty = backup("empty");
  assert.equal(manifestAt(empty).displayLabels, "snapshot");
  assert.equal(manifestAt(empty).streams.find((entry) => entry.stream === name)?.state.messages, 0);
  pass("a present empty bucket has a native zero-row snapshot");
  assert.equal(manifestAt(backup("empty-registry", true)).displayLabels, "omitted");
  pass("an empty label bucket does not add files to a registry backup");
  must("up", "--detach");
  await seed("full");
  pass("a never-restored bucket accepts fixture writes; this says nothing about restored writes");
  await seed("unknown");
  stop();
  refuseCreate("unknown bucket", /KV_extra_backup_labels/);
  must("up", "--detach");
  await broker(async (_, manager) => { await manager.streams.delete("KV_extra_backup_labels"); });
  stop();
  const full = backup("full");
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  assert.equal(manifestAt(full).sourceCutAt, ready.cutCompletion.observedAt);
  const registry = backup("registry", true);
  assert.equal(manifestAt(registry).displayLabels, "omitted");
  assert.deepEqual(manifestAt(registry).streams.map((row) => row.stream), [`KV_cotal_channels_${space}`]);
  pass("registry create contains only channel settings and says it omits label history");
  return { full, registry, empty, absent };
}

async function openSpaceScenarios(): Promise<void> {
  const { full, registry, empty, absent } = await openSpaceArtifacts();
  must("up", "--detach");
  await postSealFailure();
  corruptions(full);
  await nativeInventoryFaults(full);
  const invalidPhase = { quarantine: empty, target: absent } as const;
  for (const [phase, path] of Object.entries(invalidPhase)) {
    const target = join(root, `unwritten-${phase}`);
    const stream = phase === "target" ? `KV_cotal_channels_${space}` : name;
    const result = invoke(["backup", "restore", path, "--store-dir", target, "--json"], `${phase}:${stream}`);
    assert.notEqual(result.status, 0);
    assert.ok((result.stdout + result.stderr).includes(stream), result.stdout + result.stderr);
    assert.equal(existsSync(target), false);
    assert.equal(readMaintenanceJournal(root)?.state, "ready");
    pass(`${phase} failure leaves the cut ready and target absent`);
  }

  await populatedRestoreScenarios(full, absent);
  must("up", "--detach");
  await heldPublishAcrossRestore(full, manifestAt(full).sourceCutAt!);
  retireRestore();
  await emptyRestoreScenarios(registry, full, empty, absent);
  stop();
  await adaptedLegacyScenarios(absent, [1, 2]);
  must("up", "--detach");
  await broker(async (nc, manager) => {
    assert.equal((await manager.streams.info(name)).config.sealed, true);
    assert.equal(await manager.streams.delete(name), true);
    await manager.streams.add(displayLabelStreamConfig(space));
    assert.equal((await jetstream(nc).publish(subject, Buffer.from(bodies[0]))).seq, 1);
    assert.equal((await manager.streams.info(name)).state.messages, 1);
    await assertLabelRows(manager, [bodies[0]!]);
    assert.equal(await manager.streams.delete(name), true);
  });
  pass("an unauthenticated client can delete the sealed store and write to its replacement");
  await seed("wrong");
  stop();
  refuseCreate("wrong label shape", /KV_cotal_display_labels_.*max_msg_size/);
  await missingSourceJson(registry);
  await purgeOnReplacedStore();
}

/** Interrupt `up --restore` right after its commit intent is journaled, then make the journal and the
 *  stopped target look as an earlier release left them: no label cut in the launch record. */
async function interruptEarlierReleaseRestore(artifact: string, label: "pre-label" | "sealed"): Promise<{ older: NonNullable<ReturnType<typeof readMaintenanceJournal>>; labelDir: string }> {
  const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const preload = join(root, "stop-at-commit.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(journalPath)} && JSON.parse(fs.readFileSync(to, 'utf8')).state === 'commit-intent') process.kill(process.pid, 'SIGTERM');
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const interrupted = invoke(["up", "--restore", artifact, "--detach"], undefined, root, sandbox, preload);
  assert.equal(interrupted.status, 143, interrupted.stdout + interrupted.stderr);
  const intent = readMaintenanceJournal(root);
  assert.ok(intent?.state === "commit-intent" && !intent.listenerProof);
  const labelDir = join(intent.restore.target.path, "jetstream", "$G", "streams", name);
  assert.ok(existsSync(labelDir));
  if (label === "pre-label") rmSync(labelDir, { recursive: true });
  const launch = { ...intent.launch };
  delete launch.displayLabelCut;
  delete launch.displayLabelState;
  delete launch.previousLabelsEmpty;
  writeFileSync(journalPath, JSON.stringify({ ...intent, launch }));
  const older = readMaintenanceJournal(root);
  assert.ok(older?.state === "commit-intent");
  assert.equal(await isReachable(server), false);
  return { older, labelDir };
}

/** An earlier-release restore whose migration is killed after it sealed and cold-checked the label stream and
 *  before it wrote its seal into the journal. */
async function interruptMigrationAfterSeal(artifact: string): Promise<{ older: NonNullable<ReturnType<typeof readMaintenanceJournal>>; labelDir: string }> {
  const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const first = await interruptEarlierReleaseRestore(artifact, "pre-label");
  const preload = join(root, "kill-before-seal-record.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      if (to === ${JSON.stringify(journalPath)} && JSON.parse(fs.readFileSync(from, 'utf8')).launch.displayLabelCut === null) process.kill(process.pid, 'SIGKILL');
      return rename(from, to);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const killed = invoke(["up"], undefined, root, sandbox, preload);
  assert.equal(killed.signal, "SIGKILL", killed.stdout + killed.stderr);
  assert.deepEqual(readMaintenanceJournal(root), first.older, "the migration died before journaling its seal");
  assert.equal(JSON.parse(readFileSync(join(first.labelDir, "meta.inf"), "utf8")).sealed, true, "the stopped target holds the sealed stream the migration made");
  assert.equal(await isReachable(server), false);
  return first;
}

/** What the label stream's files hold, by content, for a before and after comparison. */
function labelFiles(dir: string): Record<string, string> {
  const files = ["meta.inf", "meta.sum", ...(existsSync(join(dir, "msgs")) ? readdirSync(join(dir, "msgs")).filter((file) => file.endsWith(".blk")).map((file) => join("msgs", file)) : [])];
  return Object.fromEntries(files.map((file) => [file, createHash("sha256").update(readFileSync(join(dir, file))).digest("hex")]));
}

async function assertRecoveredEarlierRelease(): Promise<void> {
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "active");
  assert.equal(journal.launch.displayLabelCut, null, "the journal records the label seal");
  assert.equal(journal.launch.displayLabelState, null);
  assert.equal(await isReachable(server), true);
  await assertSealed([], null, "empty");
}

/** Keep a copy of the label stream's directory as a source store holds it, for a target to be given. */
async function savedLabelStream(variant: "full" | "sealed-full", saved: string): Promise<void> {
  must("up", "--detach");
  await seed("full");
  if (variant === "sealed-full") await broker(async (_, manager) => {
    await manager.streams.update(name, { ...displayLabelStreamConfig(space), sealed: true, description: "Cotal restored display labels; read-only; history started empty at restore" } as Parameters<typeof manager.streams.update>[1]);
  });
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  cpSync(join(ready.source.path, "jetstream", "$G", "streams", name), saved, { recursive: true });
}

async function recoverEarlierReleaseRestores(absent: string): Promise<void> {
  const artifact = legacyArtifact(absent, 3);
  const withRows = join(root, "label-stream-rows.saved");
  const sealedRows = join(root, "label-stream-sealed-rows.saved");
  await savedLabelStream("full", withRows);
  await savedLabelStream("sealed-full", sealedRows);
  const finish = () => { retireRestore(); stop(); };

  const noStream = await interruptEarlierReleaseRestore(artifact, "pre-label");
  const first = run("up");
  assert.equal(first.status, 0, first.stdout + first.stderr);
  assert.ok(existsSync(noStream.labelDir));
  await assertRecoveredEarlierRelease();
  pass("an interrupted restore of an earlier release recovers with plain up, seals the label stream empty and records the seal");
  finish();

  await interruptMigrationAfterSeal(artifact);
  const second = run("up");
  assert.equal(second.status, 0, second.stdout + second.stderr);
  await assertRecoveredEarlierRelease();
  pass("a crash between the label seal and the journal write recovers on the next plain up and records the seal");
  finish();

  for (const [kind, copy] of [["unsealed with rows", withRows], ["sealed over rows", sealedRows]] as const) {
    const { older, labelDir } = await interruptMigrationAfterSeal(artifact);
    const good = join(root, `label-stream-good-${kind.replace(" ", "-")}.saved`);
    cpSync(labelDir, good, { recursive: true });
    rmSync(labelDir, { recursive: true });
    cpSync(copy, labelDir, { recursive: true });
    const stored = labelFiles(labelDir);
    assert.ok(Object.keys(stored).length >= 2);
    const refused = run("up");
    assert.notEqual(refused.status, 0, `${kind}: ${refused.stdout}${refused.stderr}`);
    assert.match(refused.stdout + refused.stderr, new RegExp(`${name}: the target holds a stream that is not exactly the sealed empty display label stream`), kind);
    assert.equal(await isReachable(server), false, `${kind}: no listener opened`);
    assert.deepEqual(readMaintenanceJournal(root), older, `${kind}: the journal is unchanged`);
    assert.deepEqual(labelFiles(labelDir), stored, `${kind}: the stored label stream is unchanged`);
    assert.equal(JSON.parse(readFileSync(join(labelDir, "meta.inf"), "utf8")).sealed, kind === "sealed over rows", `${kind}: the fixture is ${kind === "sealed over rows" ? "sealed" : "unsealed"}`);
    rmSync(labelDir, { recursive: true });
    cpSync(good, labelDir, { recursive: true });
    must("up");
    await assertRecoveredEarlierRelease();
    finish();
  }
  pass("a target whose label stream holds rows, sealed or not, refuses by name, opens no listener and leaves the journal and the stored stream unchanged");
}

async function recoverOldActiveRestore(absent: string): Promise<void> {
  const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
  await assertSealed([], restore(legacyArtifact(absent, 3), true), "empty");
  must("down", "--yes");
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active");
  const launch = { ...active.launch };
  delete launch.displayLabelCut;
  delete launch.displayLabelState;
  delete launch.previousLabelsEmpty;
  writeFileSync(journalPath, JSON.stringify({ ...active, launch }));
  assert.equal(await isReachable(server), false);
  const started = run("up", "--detach");
  assert.equal(started.status, 0, started.stdout + started.stderr);
  assert.equal(await isReachable(server), true);
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  await assertSealed([], null, "empty");
  must("down", "--yes");
  const target = readMaintenanceJournal(root);
  assert.ok(target?.state === "active");
  rmSync(join(target.restore.target.path, "jetstream", "$G", "streams", name), { recursive: true });
  must("up", "--detach");
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  await broker(async (_, manager) => { await assert.rejects(() => manager.streams.info(name), /stream not found/i); });
  pass("bare up starts a stopped active restore that an earlier release journaled, sealed or with no label stream at all, as it does on main");
}

async function resumeSealCheck(absent: string): Promise<void> {
  const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const preload = join(root, "stop-at-commit.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(journalPath)} && JSON.parse(fs.readFileSync(to, 'utf8')).state === 'commit-intent') process.kill(process.pid, 'SIGTERM');
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const interrupted = invoke(["up", "--restore", legacyArtifact(absent, 3), "--detach"], undefined, root, sandbox, preload);
  assert.equal(interrupted.status, 143, interrupted.stdout + interrupted.stderr);
  const intent = readMaintenanceJournal(root);
  assert.ok(intent?.state === "commit-intent" && intent.launch.displayLabelCut === null);
  const labelDir = join(intent.restore.target.path, "jetstream", "$G", "streams", name);
  const saved = join(root, "label-stream.saved");
  cpSync(labelDir, saved, { recursive: true });
  rmSync(labelDir, { recursive: true });
  const refused = run("up");
  assert.notEqual(refused.status, 0, refused.stdout + refused.stderr);
  assert.match(refused.stdout + refused.stderr, new RegExp(`${name}: could not establish read-only restore storage: cold reopen failed`));
  assert.equal(await isReachable(server), false);
  assert.deepEqual(readMaintenanceJournal(root), intent);
  assert.equal(intent.launch.displayLabelState, null, "the journal records the sealed label stream's state");
  cpSync(saved, labelDir, { recursive: true });
  must("up");
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  await assertSealed([], null, "empty");
  pass("resuming an interrupted restore re-checks the sealed label stream cold, refuses a vanished one and starts nothing");
}

async function emptyHistoryWithRows(): Promise<void> {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  await seed("full");
  await broker(async (_, manager) => {
    const sealed = { ...displayLabelStreamConfig(space), sealed: true, description: "Cotal restored display labels; read-only; history started empty at restore" };
    await manager.streams.update(name, sealed as Parameters<typeof manager.streams.update>[1]);
    const { config, state } = await manager.streams.info(name);
    assert.equal(config.description, sealed.description);
    assert.equal(state.messages, bodies.length);
  });
  stop();
  refuseCreate("sealed label stream that says its history started empty but holds rows", new RegExp(`${name}.*history started empty.*stored label rows`));
}

async function labelStreamConsumer(): Promise<void> {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  await seed("full");
  await broker(async (_, manager) => { await manager.consumers.add(name, { durable_name: "extra_reader", ack_policy: AckPolicy.Explicit }); });
  stop();
  refuseCreate("label stream with a persistent consumer", new RegExp(`unsupported persistent consumer ${name}/extra_reader`));
}

async function noncanonicalCut(): Promise<void> {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  stop();
  const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const observed = ready.cutCompletion.observedAt;
  assert.match(observed, /\.\d{3}Z$/);
  const edited = { ...ready, cutCompletion: { ...ready.cutCompletion, observedAt: observed.replace(/\.\d{3}Z$/, "Z") } };
  writeFileSync(journalPath, JSON.stringify(edited));
  assert.equal(readMaintenanceJournal(root)?.state, "ready");
  for (const selection of ["full", "registry"]) {
    const path = join(root, `noncanonical-${selection}`);
    const result = run("backup", "create", path, "--only", selection, "--json");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /not a canonical UTC timestamp/);
    assert.equal(existsSync(path), false);
    assert.deepEqual(readMaintenanceJournal(root), edited);
    pass(`${selection} backup refuses a preserved cut whose time is not canonical, by name, and writes no archive`);
  }
}

async function unreadableLabelStore(absent: string, captureOnly: boolean): Promise<void> {
  must("up", "--detach");
  await seed("full");
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const relative = join("jetstream", "$G", "streams", name, "meta.sum");
  const metadata = join(ready.source.path, relative);
  const valid = readFileSync(metadata);
  const invalid = Buffer.from(valid);
  invalid[0] = invalid[0] === 48 ? 49 : 48;
  writeFileSync(metadata, invalid);
  if (captureOnly) {
    refuseCreate("unreadable label metadata", new RegExp(`${name}.*could not be read`));
    assert.deepEqual(readFileSync(metadata), invalid);
    return;
  }
  // A later-created copy of an earlier absent cut avoids the unrelated newer-cut warning.
  const manifest = manifestAt(absent);
  manifest.createdAt = new Date(Date.parse(ready.cut.intentAt) + 1_000).toISOString();
  writeFileSync(join(absent, "manifest.json"), JSON.stringify(manifest));
  await assertSealed([], restore(absent, true), "empty");
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active" && active.restore.previousSource);
  assert.notEqual(active.launch.previousCutNewer, true);
  const candidate = active.restore.previousSource.identity.path;
  const cleanup = run("backup", "cleanup-fallback", active.restore.attemptId, "--yes", "--json");
  assert.notEqual(cleanup.status, 0, `${name}: cleanup removed the unreadable previous label store without --discard-history`);
  assertPreviousLabels("unreadable previous label store, maybe", active.launch, false, true);
  assert.match(cleanup.stdout + cleanup.stderr, /may hold the only copy of any display label history/);
  assert.doesNotMatch(cleanup.stdout + cleanup.stderr, WRITTEN_TO);
  assert.deepEqual(readFileSync(join(candidate, relative)), invalid);
  pass("cleanup retains an unreadable label store without explicit consent");
  retireRestore();
}

/** What a broker of this version reports for the label stream of a stopped store copy, read as the CLI
 *  reads it (plain STREAM.INFO) and with the deleted details the broker keeps its loss record beside. */
async function labelStateOnCopy(source: string): Promise<{ plain: Record<string, unknown>; detailed: Record<string, unknown> }> {
  const url = `nats://127.0.0.1:${await freePort()}`;
  const store = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  cpSync(source, store, { recursive: true });
  const child = spawn("nats-server", ["-js", "-sd", store, "-p", new URL(url).port, "-a", "127.0.0.1"], { stdio: "ignore" });
  const release = teardownOnSignal(child, store);
  let nc: Awaited<ReturnType<typeof connect>> | undefined;
  try {
    await awaitBrokerReady(() => isReachable(url), { servers: url, attempts: 50, delayMs: 100 });
    nc = await connect({ servers: url, reconnect: false });
    const info = async (request: object) => (JSON.parse((await nc!.request(`$JS.API.STREAM.INFO.${name}`, JSON.stringify(request), { timeout: 10_000 })).string()) as { state: Record<string, unknown> }).state;
    return { plain: await info({}), detailed: await info({ deleted_details: true }) };
  } finally {
    await nc?.close();
    await killAndAwaitExit(child);
    release();
    rmSync(store, { recursive: true, force: true });
  }
}

/** A label store whose stream has three message blocks and lost its second one while stopped. */
async function labelStoreWithoutBlock(): Promise<void> {
  must("up", "--detach");
  await broker(async (nc, manager) => {
    await manager.streams.add(displayLabelStreamConfig(space));
    const body = Buffer.alloc(15_000, 120);
    for (let row = 0; row < 1_300; row++) await jetstream(nc).publish(subject, body);
  });
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const rows = join(ready.source.path, "jetstream", "$G", "streams", name, "msgs");
  const blocks = readdirSync(rows).filter((file) => file.endsWith(".blk")).sort((a, b) => parseInt(a) - parseInt(b));
  assert.ok(blocks.length >= 3, `the fixture needs several message blocks, found ${blocks.join(",")}`);
  rmSync(join(rows, blocks[1]!));
  console.log(`  stream files before start: ${readdirSync(rows).join(" ")}`);
  const { plain, detailed } = await labelStateOnCopy(ready.source.path);
  const shown = ({ messages, first_seq, last_seq, lost, num_deleted }: Record<string, unknown>) => {
    const loss = lost as { msgs?: number[]; bytes?: number } | undefined;
    return JSON.stringify({ messages, first_seq, last_seq, num_deleted, lost: loss === undefined ? "absent" : { messages: loss.msgs?.length, first: loss.msgs?.[0], bytes: loss.bytes } });
  };
  console.log(`  plain INFO state: ${shown(plain)}`);
  console.log(`  detailed INFO state: ${shown(detailed)}`);
  const lost = detailed.lost as { msgs?: number[] } | undefined;
  assert.ok(lost?.msgs && lost.msgs.length > 0, "the broker reports the lost messages when asked for the deleted details");
  assert.equal(plain.lost, undefined, "a plain STREAM.INFO does not report them");
}

async function lostLabelStore(absent: string, captureOnly: boolean): Promise<void> {
  await labelStoreWithoutBlock();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  if (captureOnly) {
    refuseCreate("label stream with lost messages", new RegExp(`${name}: the broker reports lost messages`));
    return;
  }
  const manifest = manifestAt(absent);
  manifest.createdAt = new Date(Date.parse(ready.cut.intentAt) + 1_000).toISOString();
  writeFileSync(join(absent, "manifest.json"), JSON.stringify(manifest));
  const report = JSON.parse(must("backup", "restore", absent, "--json"));
  assert.equal(report.outcome, "ok");
  assert.match(JSON.stringify(report.warnings), /the previous store.*could not be inspected/i);
  const previous = (readMaintenanceJournal(root) as { restore: { previousSource: { identity: { path: string } } } }).restore.previousSource.identity.path;
  const rows = join(previous, "jetstream", "$G", "streams", name, "msgs");
  const before = readdirSync(rows).sort().map((file) => `${file}:${createHash("sha256").update(readFileSync(join(rows, file))).digest("hex")}`);
  const cleanup = run("backup", "cleanup-fallback", report.result.attemptId, "--yes", "--json");
  assert.notEqual(cleanup.status, 0);
  assert.match(cleanup.stdout + cleanup.stderr, /--discard-history/);
  assert.deepEqual(readdirSync(rows).sort().map((file) => `${file}:${createHash("sha256").update(readFileSync(join(rows, file))).digest("hex")}`), before, "the previous store's label rows are byte for byte what they were");
  pass("a previous label stream that reports lost messages is named as not inspectable and kept");
  retireRestore();
}

/** A real restore whose journal is damaged the moment it turns active: unreadable, deleted, or
 *  holding another attempt. The saved active journal is put back afterwards so the root stays usable. */
async function restoreWithDamagedJournal(path: string, damage: "unreadable" | "missing" | "other", flags: string[], format: "--json" | "--plain") {
  const journal = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const copy = join(root, `active-journal.${damage}`);
  const preload = join(root, `journal-${damage}.cjs`);
  const change = { unreadable: "fs.writeFileSync(to, '{');", missing: "fs.unlinkSync(to);", other: "state.restore.attemptId = 'restore-another-attempt'; fs.writeFileSync(to, JSON.stringify(state));" }[damage];
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to !== ${JSON.stringify(journal)}) return;
      const state = JSON.parse(fs.readFileSync(to, 'utf8'));
      if (state.state !== 'active') return;
      fs.copyFileSync(to, ${JSON.stringify(copy)});
      ${change}
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const result = invoke(["backup", "restore", path, ...flags, format], undefined, root, sandbox, preload);
  assert.ok(existsSync(copy), "the real activation must write its active journal before the damage");
  const active = JSON.parse(readFileSync(copy, "utf8"));
  assert.equal(active.state, "active");
  renameSync(copy, journal);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return { result, active, report: format === "--json" ? JSON.parse(result.stdout) : undefined };
}

async function journalReceipts(damage: "unreadable" | "missing" | "other"): Promise<void> {
  const absent = legacySource();
  const unknown = "PREVIOUS_DISPLAY_LABEL_HISTORY_UNKNOWN";
  if (damage === "unreadable") {
    const first = await restoreWithDamagedJournal(absent, "unreadable", [], "--json");
    await assertSealed([], null, "empty");
    assert.ok(existsSync(first.active.restore.previousSource.identity.path), "the restore retained a previous store");
    assert.ok(first.report.warnings.some(({ code }: { code: string }) => code === unknown));
    assert.equal("previousStore" in first.report.result, false, `previousStore says ${JSON.stringify(first.report.result.previousStore)} beside a warning that the previous store's history is unknown`);
    pass("an unreadable journal after activation does not report previousStore as null");
  } else if (damage === "missing") {
    const gone = await restoreWithDamagedJournal(absent, "missing", ["--only", "registry"], "--json");
    await assertSealed([], null, "empty");
    const codes = gone.report.warnings.map(({ code }: { code: string }) => code);
    assert.ok(codes.includes(unknown), `a vanished journal after activation did not warn that the previous label history is unknown: ${JSON.stringify(codes)}`);
    assert.ok(codes.includes("DISPLAY_LABEL_RECEIPT_UNAVAILABLE"), `a vanished journal after activation did not make the label receipt unavailable: ${JSON.stringify(codes)}`);
    assert.match(JSON.stringify(gone.report.warnings), /Display label history starts empty\./);
    pass("a registry restore whose journal vanished after activation warns and keeps its empty label history notice");
  } else {
    const other = await restoreWithDamagedJournal(absent, "other", ["--only", "registry"], "--plain");
    await assertSealed([], null, "empty");
    const output = other.result.stdout + other.result.stderr;
    assert.match(output, /display label history of the previous store is unknown/i, `a journal of another attempt did not warn that the previous label history is unknown\n${output}`);
    assert.match(output, /display label receipt could not be read/i, `a journal of another attempt did not make the label receipt unavailable\n${output}`);
    assert.match(output, /Display label history starts empty\./);
    pass("a registry restore whose journal belongs to another attempt warns and keeps its empty label history notice");
  }
  retireRestore();
}

/** An uninspectable previous store on a registry-only restore, over a newer cut and beside another
 *  account: the receipt and the cleanup preview each name every reason, the store's path once, and say
 *  the store may hold the only copy. */
async function uninspectableReasons(): Promise<void> {
  const absent = legacySource();
  must("up", "--detach");
  await seed("full");
  stop();
  const variants = [
    { label: "registry-only", flags: ["--only", "registry"], skew: 1_000, receipt: /A registry-only restore brings back channel settings only/, preview: /restore was registry-only/i },
    { label: "newer cut", flags: [], skew: -60_000, receipt: /This backup was made before the state it replaced was preserved/, preview: /was made before the state it replaced was preserved/i },
    { label: "other accounts", flags: [], skew: 1_000, receipt: /also held streams of account ACOTHER/, preview: /held only one of the accounts in the store it replaced/ },
  ] as const;
  for (const variant of variants) {
    const ready = readMaintenanceJournal(root);
    assert.ok(ready?.state === "ready");
    const metadata = join(ready.source.path, "jetstream", "$G", "streams", name, "meta.sum");
    const invalid = readFileSync(metadata);
    invalid[0] = invalid[0] === 48 ? 49 : 48;
    writeFileSync(metadata, invalid);
    if (variant.label === "other accounts") mkdirSync(join(ready.source.path, "jetstream", "ACOTHER", "streams", "KV_other"), { recursive: true });
    const manifest = manifestAt(absent);
    manifest.createdAt = new Date(Date.parse(ready.cut.intentAt) + variant.skew).toISOString();
    writeFileSync(join(absent, "manifest.json"), JSON.stringify(manifest));
    const report = JSON.parse(must("backup", "restore", absent, ...variant.flags, "--json"));
    const previous = report.result.previousStore;
    const active = readMaintenanceJournal(root);
    assert.ok(active?.state === "active");
    assert.equal(previous, active.restore.previousSource?.identity.path);
    assertPreviousLabels(`uninspectable previous store on a ${variant.label} restore, maybe`, active.launch, false, true);
    const receipt = report.warnings.find(({ target }: { target?: { previousStore?: string } }) => target?.previousStore === previous);
    assert.ok(receipt, JSON.stringify(report.warnings));
    const preview = JSON.parse(must("backup", "cleanup-fallback", report.result.attemptId, "--dry-run", "--json")).warnings.find(({ code }: { code: string }) => code === "HISTORY_ONLY_IN_PREVIOUS_STORE");
    assert.ok(preview, "the cleanup preview warns about the retained store");
    for (const [where, text, reason] of [["receipt", receipt.message, variant.receipt], ["cleanup preview", preview.message, variant.preview]] as const) {
      assert.equal(text.split(previous).length - 1, 1, `${variant.label} ${where} names the store ${text.split(previous).length - 1} times: ${text}`);
      assert.match(text, /holds the only copy of /, `${variant.label} ${where} hedges what the journal records: ${text}`);
      assert.match(text, /may hold the only copy of any display label history/, `${variant.label} ${where}: ${text}`);
      assert.doesNotMatch(text, WRITTEN_TO, `${variant.label} ${where} says the stream was written to, which was not seen: ${text}`);
      assert.doesNotMatch(text, /(?:holds|held) the only copy of (?:the )?(?:possible )?display label history/, `${variant.label} ${where} states the labels as certain: ${text}`);
      assert.match(text, /could not be inspected for display label history/, `${variant.label} ${where}: ${text}`);
      assert.match(text, new RegExp(reason.source, "i"), `${variant.label} ${where} lost its other reason: ${text}`);
    }
    pass(`an uninspectable previous store on a ${variant.label} restore keeps every reason, names its path once and says it may hold the only copy`);
    retireRestore();
    stop();
  }
}

/** The label connection of the previous-store inspection will not close: the restore, which can continue,
 *  continues with the answer the stream gave, which does not prove its history absent, and keeps the store. */
async function previousInspectionFailure(absent: string): Promise<void> {
  must("up", "--detach");
  await seed("full");
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const manifest = manifestAt(absent);
  manifest.createdAt = new Date(Date.parse(ready.cut.intentAt) + 1_000).toISOString();
  writeFileSync(join(absent, "manifest.json"), JSON.stringify(manifest));
  const metadata = join(ready.source.path, "jetstream", "$G", "streams", name, "meta.sum");
  const intact = readFileSync(metadata);
  const result = invoke(["backup", "restore", absent, "--store-dir", join(root, "inspection-target"), "--json"], undefined, root, sandbox, undefined, { COTAL_SMOKE_FAIL_PREVIOUS_INSPECTION: "close" });
  assert.equal(result.status, 0, `a failed close of the inspection connection stopped a restore that can continue\n${result.stdout}${result.stderr}`);
  const report = JSON.parse(result.stdout);
  const warned = JSON.stringify(report.warnings);
  const inspected = readMaintenanceJournal(root);
  assert.ok(inspected?.state === "active");
  assertPreviousLabels("failed close of the previous-store inspection, known", inspected.launch, false, undefined);
  assert.match(warned, /previous store at .* has a display label stream that was written to and may hold the only copy of its display label history/, "the answer the label stream gave stands: it was written to, and that does not say what it holds");
  assert.doesNotMatch(warned, OVERSTATED, "the answer says what was seen, not that rows are there");
  assert.doesNotMatch(warned, /could not be inspected/i, "a failed close does not make a store with intact metadata uninspectable");
  assert.deepEqual(readFileSync(metadata), intact, "the previous store's label metadata is the bytes it was");
  assert.ok(existsSync(report.result.previousStore), "the previous store is kept");
  const refused = run("backup", "cleanup-fallback", report.result.attemptId, "--yes", "--json");
  assert.notEqual(refused.status, 0);
  assert.match(refused.stdout + refused.stderr, /--discard-history/);
  assert.ok(existsSync(report.result.previousStore), "cleanup without consent kept the previous store");
  await assertSealed([], null, "empty");
  pass("a failed close of the previous-store inspection connection leaves the restore running, the answer unchanged and the store kept");
  retireRestore();
}

async function postSealFailure(): Promise<void> {
  must("history", "limit", "--max-age", "1h", "--yes", "--space", space);
  stop();
  const full = backup("age-fault");
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const target = join(root, "rolled-back-after-seal");
  const stream = `CHAT_${space}`;
  assert.equal(manifestAt(full).streams.find((entry) => entry.stream === stream)?.config.max_age, 3_600_000_000_000);
  const result = invoke(["backup", "restore", full, "--store-dir", target, "--json"], `age:${stream}`);
  assert.notEqual(result.status, 0);
  assert.match(result.stdout + result.stderr, new RegExp(`smoke-injected failure applying the recorded age of ${stream} \\(label stream sealed\\)`));
  const after = readMaintenanceJournal(root);
  assert.ok(after?.state === "ready");
  assert.deepEqual(after.source, ready.source);
  assert.equal(existsSync(target), false);
  assert.equal(await isReachable(server), false);
  must("up", "--detach");
  await broker(async (_, manager) => {
    const { config, state } = await manager.streams.info(name);
    assert.equal(config.sealed, false);
    assert.equal(state.messages, bodies.length);
    await assertLabelRows(manager, bodies);
  });
  stop();
  pass("a fault applying age after sealing removes the target and leaves the original label stream writable with all three rows");
}

function assertLabelCleanupConsent(): void {
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active");
  const previous = active.restore.previousSource?.identity.path;
  assert.ok(previous);
  const before = lstatSync(previous, { bigint: true });
  assertPreviousLabels("legacy full restore over a written label stream, known", active.launch, false, undefined);
  const cleanup = ["backup", "cleanup-fallback", active.restore.attemptId];
  const preview = must(...cleanup, "--dry-run", "--plain");
  assert.match(preview, WRITTEN_TO);
  assert.doesNotMatch(preview, OVERSTATED);
  const refused = run(...cleanup, "--yes", "--json");
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  const { outcome, error } = JSON.parse(refused.stdout);
  assert.equal(outcome, "refused");
  assert.equal(error.code, "USAGE_INVALID");
  assert.match(error.message, /--discard-history/);
  assert.match(error.message, WRITTEN_TO);
  assert.doesNotMatch(error.message, OVERSTATED);
  assert.deepEqual(readMaintenanceJournal(root), active);
  const after = lstatSync(previous, { bigint: true });
  assert.deepEqual([after.dev, after.ino], [before.dev, before.ino]);
  pass("legacy full restore warns about possible label history and preserves the old store unless cleanup receives --discard-history");
}

async function populatedRestoreScenarios(full: string, absent: string): Promise<void> {
  const cut = restore(full, false);
  await assertSealed(bodies, cut);
  pass("full restore keeps each retained edit and purge byte-for-byte; native write, CAS, create and purge fail");
  retireRestore();
  await purgeAfterLabelCut(cut);
  await checkOpenPurgeWithoutLabels();
  await purgeAfterRestart(cut);
  stop();
  const legacyWithoutLabels = legacyArtifact(absent, 3);
  const legacyCut = restore(legacyWithoutLabels, true);
  await assertSealed([], legacyCut, "empty");
  pass("adapted-legacy-v3 restore matches the v3 inventory and starts with an empty sealed label stream");
  assertLabelCleanupConsent();
  retireRestore();
  stop();
  assert.equal(restore(full, false), cut);
  await assertSealed(bodies, cut);
  assert.match(must("channel", "--space", space), /#team\.ops/);
  pass("the full cut restores the registry and label bytes after a refused purge");
  retireRestore();
  stop();
  const rebackup = backup("sealed-source");
  assert.equal(manifestAt(rebackup).streams.find((entry) => entry.stream === name)?.config.sealed, false);
  assert.equal(manifestAt(rebackup).displayLabelCutAt, cut);
  assert.notEqual(manifestAt(rebackup).sourceCutAt, cut);
  must("up", "--detach");
  await assertSealed(bodies, cut);
  pass("sealed state and cut survive a broker restart, and sealed sources can be backed up");
  stop();
  readReceipt(rebackup, cut, false);
  await assertSealed(bodies, cut);
  pass("repeat full restore stays unwritable and preserves the same rows");
  retireRestore();
}

function withoutLabelCut(empty: string): string {
  const undated = join(root, "undated-label-snapshot");
  cpSync(empty, undated, { recursive: true });
  const manifest = manifestAt(undated);
  delete manifest.sourceCutAt;
  writeFileSync(join(undated, "manifest.json"), JSON.stringify(manifest));
  return undated;
}

async function emptyRestoreScenarios(registry: string, full: string, empty: string, absent: string): Promise<void> {
  const undated = withoutLabelCut(empty);
  for (const [path, flags] of [[registry, []], [full, ["--only", "registry"]], [empty, []], [undated, []], [absent, []]] as const) {
    stop();
    const history = path === empty || path === undated ? "snapshot" : "empty";
    const cut = restore(path, history === "empty", ...flags);
    await assertSealed([], cut, history);
    assert.match(must("channel", "--space", space), /#team\.ops/);
    pass(`${path.split("/").at(-1)} ${flags.length ? "registry narrowing" : "restore"} is empty, sealed and preserves registry settings`);
    retireRestore();
    if (path === registry || path === empty || path === undated || path === absent) {
      stop();
      if (path === undated) {
        const capturedAgain = manifestAt(backup("undated-snapshot-rebackup"));
        assert.ok(capturedAgain.sourceCutAt);
        assert.equal(capturedAgain.displayLabelCutAt, null);
      }
      must("up", "--detach");
      await assertSealed([], cut, history);
      stop();
      readReceipt(path, cut, history === "empty", ...flags);
      await assertSealed([], cut, history);
      pass(`${path.split("/").at(-1)} holds its sealed state across restart and repeat restore`);
      retireRestore();
    }
  }
}

async function inventoryScenarios(): Promise<void> {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  stop();
  must("up", "--detach");
  await seed("full");
  stop();
  const full = backup("full");
  await nativeInventoryFaults(full);
}

async function receiptScenarios(): Promise<void> {
  const { full, empty } = await openSpaceArtifacts();
  const undated = withoutLabelCut(empty);
  for (const [path, expected] of [[full, bodies], [empty, []], [undated, []]] as const) {
    const cut = restore(path, false);
    await assertSealed(expected, cut);
    retireRestore();
    stop();
    readReceipt(path, cut, false);
    await assertSealed(expected, cut);
    pass(`${path.split("/").at(-1)} standalone human receipt matches JSON and native store`);
    retireRestore();
    stop();
  }
}

function legacySource(): string {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  must("channel", "set", "team.ops", "--desc", "settings survive", "--space", space);
  stop();
  return backup("absent");
}

async function adaptedLegacyScenarios(absent: string, versions: readonly (1 | 2 | 3)[]): Promise<void> {
  const before = cells;
  for (const version of versions) {
    const path = legacyArtifact(absent, version);
    await assertSealed([], restore(path, true), "empty");
    await broker(async (_, manager) => {
      if (version < 3) assert.equal((await manager.streams.info(`EVP_${space}`)).state.messages, 0);
      if (version === 1) assert.equal((await manager.streams.info(`WFJ_${space}`)).state.messages, 0);
    });
    assert.match(must("channel", "show", "team.ops", "--space", space, "--plain"), /settings survive/);
    pass(`adapted-legacy-v${version} restores its independently pinned inventory and seals an empty label stream`);
    retireRestore();
    stop();
  }
  assert.equal(cells - before, versions.length);
}
