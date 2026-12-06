/** Stopped display label backups and restores on a REAL broker with the REAL Manager. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { displayLabelStreamConfig, eventPayloadStream, spaceBackupInventory } from "@cotal-ai/core";
import { readMaintenanceJournal } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { jetstream, jetstreamManager, PubHeaders } from "@nats-io/jetstream";
import { connect, headers } from "@nats-io/transport-node";
import type { BackupManifest } from "../../implementations/cli/src/lib/backup-artifact.js";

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
const server = `nats://127.0.0.1:${await freePort()}`;
const bodies = [
  '{"version":1,"labels":["before"],"audit":{"owner":"original","actor":"person","uid":"old-uid"}}',
  '{ "version": 2, "labels": ["edited"], "generation": 0 }',
  '{"version":3,"generation":3,"labels":[],"audit":{"operation":"purge"}}',
];
const staleCas = headers();
staleCas.set(PubHeaders.ExpectedLastSubjectSequenceHdr, String(bodies.length));
let cells = 0;
const pass = (label: string) => { cells++; console.log(`  ✓ ${label}`); };

function invoke(args: string[], fault?: string) {
  const options = { cwd: root, env: fault ? { ...env, COTAL_SMOKE_FAIL_RESTORE_STREAM: fault } : env, encoding: "utf8" as const, timeout: 90_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  return spawnSync(process.execPath, [join(worktree, "bin/dist/cotal.js"), ...args], options);
}

const run = (...args: string[]) => invoke(args);

function must(...args: string[]): string {
  const result = run(...args);
  assert.equal(result.status, 0, `${args.slice(0, 2).join(" ")}\n${result.stdout}${result.stderr}`);
  return result.stdout;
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
  assert.equal(output.result.displayLabels, manifestAt(path).displayLabels);
  if (registry) assert.equal(output.result.displayLabelNote, "This registry backup contains channel settings only; it contains no display label history.");
  return path;
}

async function broker<T>(fn: (nc: Awaited<ReturnType<typeof connect>>, manager: Awaited<ReturnType<typeof jetstreamManager>>) => Promise<T>): Promise<T> {
  const nc = await connect({ servers: server, reconnect: false });
  try { return await fn(nc, await jetstreamManager(nc)); }
  finally { await nc.close(); }
}

async function assertSealed(expected: readonly string[], cut: string): Promise<void> {
  await broker(async (nc, manager) => {
    const { config, state } = await manager.streams.info(name);
    assert.equal(config.sealed, true);
    assert.equal(config.description, `Cotal restored display labels; read-only; cut ${cut}`);
    assert.equal(state.messages, expected.length);
    const write = jetstream(nc);
    for (const [key, revision] of [[subject, expected.length], [absentKey, 0]] as const) {
      await assert.rejects(() => write.publish(key, new Uint8Array([0])), /sealed/i);
      const cas = headers();
      cas.set(PubHeaders.ExpectedLastSubjectSequenceHdr, String(revision));
      await assert.rejects(() => write.publish(key, new Uint8Array([0]), { headers: cas }), /sealed/i);
    }
    if (expected.length) await assert.rejects(() => write.publish(subject, Buffer.from("queued before the cut"), { headers: staleCas }), /sealed/i);
    await assert.rejects(() => manager.streams.add(displayLabelStreamConfig(space)), /already|sealed|match/i);
    await assert.rejects(() => manager.streams.purge(name), /sealed|purge/i);
    assert.deepEqual((await manager.streams.info(name)).state, state);
    for (const [index, bytes] of expected.entries()) {
      const stored = await manager.streams.getMessage(name, { seq: index + 1 });
      assert.equal(stored?.subject, subject);
      assert.equal(Buffer.from(stored!.data).toString(), bytes);
    }
  });
}

function restore(path: string, empty: boolean, ...flags: string[]): string {
  const row = JSON.parse(must("backup", "restore", path, "--json", ...flags)).result;
  const manifest = manifestAt(path);
  const cut = new Date((empty ? undefined : manifest.displayLabelCutAt) ?? manifest.sourceCutAt ?? manifest.createdAt).toISOString();
  assert.deepEqual(row.displayLabels, { restored: true, readOnly: true, cut, notes: [
    ...(empty ? ["Display label history starts empty."] : []), `Restored display labels are read-only (cut: ${cut}).`,
  ] });
  assert.equal(row.recreatedEmpty.includes(name), empty);
  assert.equal(row.restored.includes(name), !empty);
  return cut;
}

function refuseCreate(label: string, expected: RegExp): void {
  for (const selection of ["full", "registry"]) {
    const path = join(root, `${label}-${selection}`);
    const result = run("backup", "create", path, "--only", selection, "--json");
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, expected);
    assert.equal(existsSync(path), false);
    assert.equal(readMaintenanceJournal(root)?.state, "ready");
    pass(`${selection} backup refuses ${label} by name`);
  }
}

function corruptions(full: string): void {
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
}

/** Use real snapshot bytes but pin each old format's original stream/file inventory. */
function legacyArtifact(absent: string, version: 1 | 2 | 3): string {
  const copy = join(root, `legacy-v${version}`);
  cpSync(absent, copy, { recursive: true });
  const manifest = manifestAt(copy);
  delete manifest.displayLabels;
  delete manifest.sourceCutAt;
  manifest.format = `cotal-space-backup/v${version}`;
  const removed = new Set(version < 3 ? [eventPayloadStream(space)] : []);
  if (version === 1) for (const stream of spaceBackupInventory(space).backedUp)
    if (stream.class === "workflow") removed.add(stream.name);
  for (const file of manifest.files) if (file.stream && removed.has(file.stream)) rmSync(join(copy, file.path));
  manifest.streams = manifest.streams.filter((entry) => !removed.has(entry.stream));
  manifest.files = manifest.files.filter((entry) => !entry.stream || !removed.has(entry.stream));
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

try {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  must("channel", "set", "team.ops", "--desc", "settings survive", "--space", space);
  stop();
  const absent = backup("absent");
  assert.equal(manifestAt(absent).displayLabels, "absent");
  pass("the never-created bucket is absent in a full artifact");
  must("up", "--detach");
  await seed("empty");
  stop();
  const empty = backup("empty");
  assert.equal(manifestAt(empty).displayLabels, "snapshot");
  assert.equal(manifestAt(empty).streams.find((entry) => entry.stream === name)?.state.messages, 0);
  pass("a present empty bucket has a native zero-row snapshot");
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
  const registry = backup("registry", true);
  assert.equal(manifestAt(registry).displayLabels, "omitted");
  assert.deepEqual(manifestAt(registry).streams.map((row) => row.stream), [`KV_cotal_channels_${space}`]);
  pass("registry create contains only channel settings and says it omits label history");
  corruptions(full);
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

  let cut = restore(full, false);
  await assertSealed(bodies, cut);
  pass("full restore keeps each retained edit and purge byte-for-byte; native write, CAS, create and purge fail");
  retireRestore();
  stop();
  const legacyWithoutLabels = legacyArtifact(absent, 3);
  const legacyCut = restore(legacyWithoutLabels, true);
  await assertSealed([], legacyCut);
  const old = readMaintenanceJournal(root);
  assert.ok(old?.state === "active");
  const discard = run("backup", "cleanup-fallback", old.restore.attemptId, "--yes", "--plain");
  assert.notEqual(discard.status, 0);
  assert.match(discard.stdout + discard.stderr, /possible display label history/);
  assert.ok(old.restore.previousSource && existsSync(old.restore.previousSource.identity.path));
  pass("legacy full restore requires consent to delete a fallback with omitted labels");
  retireRestore();
  stop();
  cut = restore(full, false);
  await assertSealed(bodies, cut);
  retireRestore();
  stop();
  const rebackup = backup("sealed-source");
  assert.equal(manifestAt(rebackup).streams.find((entry) => entry.stream === name)?.config.sealed, false);
  assert.equal(manifestAt(rebackup).displayLabelCutAt, cut);
  must("up", "--detach");
  await assertSealed(bodies, cut);
  pass("sealed state and cut survive a broker restart, and sealed sources can be backed up");
  stop();
  cut = restore(rebackup, false);
  await assertSealed(bodies, cut);
  pass("repeat full restore stays unwritable and preserves the same rows");
  retireRestore();
  const legacy = ([1, 2] as const).map((version) => [legacyArtifact(absent, version), []] as const);
  for (const [path, flags] of [[registry, []], [full, ["--only", "registry"]], [empty, []], [absent, []], ...legacy] as const) {
    stop();
    cut = restore(path, path !== empty, ...flags);
    await assertSealed([], cut);
    assert.match(must("channel", "--space", space), /#team\.ops/);
    pass(`${path.split("/").at(-1)} ${flags.length ? "registry narrowing" : "restore"} is empty, sealed and preserves registry settings`);
    retireRestore();
  }
  await broker(async (_, manager) => { assert.equal(await manager.streams.delete(name), true); });
  pass("the broker permits deleting the whole sealed stream");
  await seed("wrong");
  stop();
  refuseCreate("wrong label shape", /KV_cotal_display_labels_.*max_msg_size/);
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=0`);
} finally {
  run("down", "--yes");
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
