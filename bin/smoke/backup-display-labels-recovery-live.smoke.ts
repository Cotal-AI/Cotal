/** Finishing an interrupted restore: the display label seal and its cold check run only after the
 *  startup's own liveness checks, and cover degraded, active and adopted attempts. REAL broker, REAL CLI. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { displayLabelStreamConfig, isReachable, isStreamNotFound } from "@cotal-ai/core";
import { acquireMaintenanceLock, markRestoreDegraded, readMaintenanceJournal, releaseMaintenanceLock } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { jetstream, jetstreamManager, type StreamConfig } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { startIsolatedBroker } from "../../implementations/cli/src/lib/isolated-broker.js";

const worktree = resolve(import.meta.dirname, "../..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-label-recovery-root-")));
const home = realpathSync(mkdtempSync(join(tmpdir(), "cotal-label-recovery-home-")));
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: join(home, "xdg") });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));
Object.assign(env, { COTAL_HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" });
const space = "label_recovery";
const name = `KV_cotal_display_labels_${space}`;
const server = `nats://127.0.0.1:${await freePort()}`;
const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
let cells = 0;
const pass = (label: string) => { cells++; console.log(`  ✓ ${label}`); };
let skipped = 0;
const skip = (label: string, reason: string) => { skipped++; console.log(`  - SKIPPED ${label}: ${reason}`); };

type Journal = NonNullable<ReturnType<typeof readMaintenanceJournal>>;

function invoke(args: string[], extra: Record<string, string> = {}, preload?: string) {
  const options = { cwd: root, env: { ...env, ...extra }, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  return spawnSync(process.execPath, [...(preload ? ["--require", preload] : []), join(worktree, "bin/dist/cotal.js"), ...args], options);
}
const output = (result: ReturnType<typeof invoke>) => `${result.stdout}${result.stderr}`;
function must(...args: string[]): string {
  const result = invoke(args);
  assert.equal(result.status, 0, `${args.slice(0, 2).join(" ")}\n${output(result)}`);
  return result.stdout;
}
const stop = () => must("down", "--preserve-state");
function finish(): void {
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "active");
  must("backup", "cleanup-fallback", journal.restore.attemptId, "--yes", "--discard-history");
  stop();
}

async function broker<T>(fn: (manager: Awaited<ReturnType<typeof jetstreamManager>>) => Promise<T>): Promise<T> {
  const nc = await connect({ servers: server, reconnect: false });
  try { return await fn(await jetstreamManager(nc)); } finally { await nc.close(); }
}

/** The label stream of the listener that is up: sealed, empty, and recorded in the journal. */
async function assertSealedEmptyAndRecorded(): Promise<void> {
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "active");
  assert.equal(journal.launch.displayLabelCut, null, "the journal records the label seal");
  const { config, state } = await broker((manager) => manager.streams.info(name));
  assert.equal(config.sealed, true);
  assert.equal(state.messages, 0);
}

function absentArtifact(): string {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  stop();
  const path = join(root, "absent");
  must("backup", "create", path);
  return path;
}

/** The label stream directory as an unsealed empty source store holds it, with `drift` set on its config. */
async function unsealedStream(saved: string, drift: Partial<StreamConfig> = {}, rows = 0): Promise<void> {
  must("up", "--detach");
  const nc = await connect({ servers: server, reconnect: false });
  try {
    const manager = await jetstreamManager(nc);
    await manager.streams.add({ ...displayLabelStreamConfig(space), ...drift } as StreamConfig);
    for (let row = 0; row < rows; row++) await jetstream(nc).publish(`$KV.cotal_display_labels_${space}.channel.team.ops`, Buffer.from(`{"version":1,"labels":["row${row}"]}`));
    const { config, state } = await manager.streams.info(name);
    assert.equal(config.sealed, false, "the fixture stream is not sealed");
    assert.deepEqual([state.messages, state.last_seq, state.consumer_count], [rows, rows, 0], "the fixture stream holds the rows it was given and no consumers");
  } finally { await nc.close(); }
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  cpSync(join(ready.source.path, "jetstream", "$G", "streams", name), saved, { recursive: true });
}

const labelDirOf = (journal: Journal): string => {
  assert.ok(journal.state === "commit-intent" || journal.state === "active");
  return join(journal.restore.target.path, "jetstream", "$G", "streams", name);
};

/** Stop `up --restore` at the moment its commit intent is journaled. */
function interruptAtCommitIntent(artifact: string): Journal {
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
  const interrupted = invoke(["up", "--restore", artifact, "--detach"], {}, preload);
  assert.equal(interrupted.status, 143, output(interrupted));
  return commitIntent();
}

function commitIntent(): Journal {
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "commit-intent" && !journal.listenerProof);
  return journal;
}

/** Make the journal read as an earlier release wrote it: no label cut, state or previous-store mark. */
function asEarlierRelease(...also: string[]): Journal {
  const journal = readMaintenanceJournal(root);
  assert.ok(journal && "launch" in journal);
  const launch: Record<string, unknown> = { ...journal.launch };
  for (const key of ["displayLabelCut", "displayLabelState", "previousLabelsEmpty", ...also]) delete launch[key];
  writeFileSync(journalPath, JSON.stringify({ ...journal, launch }));
  const older = readMaintenanceJournal(root);
  assert.ok(older && "launch" in older && older.launch.displayLabelCut === undefined);
  return older;
}

function degrade(): Journal {
  const lock = acquireMaintenanceLock(root);
  try {
    const journal = readMaintenanceJournal(root);
    assert.ok(journal?.state === "commit-intent");
    markRestoreDegraded(lock, "recovery smoke", [{ action: "repair", description: "recover forward", paths: [journal.restore.target.path] }]);
  } finally { releaseMaintenanceLock(lock); }
  const degraded = readMaintenanceJournal(root);
  assert.ok(degraded?.state === "degraded");
  return degraded;
}

const launchOf = (journal: Journal | undefined) => (journal && "launch" in journal ? journal.launch : undefined);

function namedPids(serverName: string): number[] {
  const listed = spawnSync("ps", ["-axww", "-o", "pid=", "-o", "args="], { encoding: "utf8" });
  return String(listed.stdout ?? "").split("\n")
    .filter((line) => line.includes("nats-server") && line.includes(`--name ${serverName}`))
    .map((line) => Number(line.trim().split(/\s+/)[0]));
}

/** An earlier release's journal has no spawn mark, and the listener its restore spawned still runs. */
async function orderNoSpawnMark(): Promise<void> {
  const artifact = absentArtifact();
  const first = invoke(["up", "--restore", artifact, "--detach"], { COTAL_SMOKE_EXIT_BEFORE_RESTORE_LISTENER_PID: "1" });
  assert.equal(first.status, 87, output(first));
  const spawned = commitIntent();
  const serverName = String(launchOf(spawned)!.serverName);
  const frozen = namedPids(serverName);
  assert.equal(frozen.length, 1, "one frozen listener holds the store");
  try {
    const labelDir = labelDirOf(spawned);
    rmSync(labelDir, { recursive: true });
    const older = asEarlierRelease("listenerSpawn");
    const refused = invoke(["up"]);
    assert.notEqual(refused.status, 0, output(refused));
    assert.match(output(refused), /started for it still runs/, "main's own refusal is the one reported");
    assert.equal(existsSync(labelDir), false, "no broker of its own was opened on the store beside the listener");
    assert.deepEqual(launchOf(readMaintenanceJournal(root)), launchOf(older), "no seal was recorded");
    assert.deepEqual(namedPids(serverName), frozen);
    pass("an earlier release's journal with no spawn mark and a running listener opens no second broker on the store");
  } finally { for (const pid of frozen) process.kill(pid, "SIGKILL"); }
}

/** A recovery that died during its seal left its watchdog's broker child alive on the store. */
async function orderWatchdogAlive(): Promise<void> {
  const intent = interruptAtCommitIntent(absentArtifact());
  const labelDir = labelDirOf(intent);
  rmSync(labelDir, { recursive: true });
  const older = asEarlierRelease();
  assert.ok(older.state === "commit-intent");
  const held = await startIsolatedBroker({
    root, storeDir: older.restore.target.path, space, mode: "open",
    deadline: new Date(Date.now() + 600_000), label: "restore", attemptId: older.restore.attemptId,
    initialScope: { profile: "restore", scope: { operation: "validate", stream: name } },
  });
  try {
    const refused = invoke(["up"]);
    assert.notEqual(refused.status, 0, output(refused));
    assert.equal(existsSync(labelDir), false, "no second broker sealed the store beside the first");
    assert.deepEqual(launchOf(readMaintenanceJournal(root)), launchOf(older), "no seal was recorded");
    assert.match(output(refused), /started for it still runs/, "main's own refusal is the one reported");
    const unreadable = invoke(["up"], { COTAL_SMOKE_UNREADABLE_PROCESSES: "1" });
    assert.notEqual(unreadable.status, 0, output(unreadable));
    assert.match(output(unreadable), new RegExp(`${name}: a maintenance broker this root started may still hold`), "where processes cannot be read, the recorded broker pids refuse");
    assert.equal(existsSync(labelDir), false, "still no second broker");
    assert.deepEqual(launchOf(readMaintenanceJournal(root)), launchOf(older), "still no seal was recorded");
    pass("a recovery whose watchdog broker is still alive on the store is not followed by a second broker");
  } finally { await held.stop(); }
}

async function degradedRestores(): Promise<void> {
  const artifact = absentArtifact();
  const earlier = interruptAtCommitIntent(artifact);
  rmSync(labelDirOf(earlier), { recursive: true });
  asEarlierRelease();
  degrade();
  must("up");
  await assertSealedEmptyAndRecorded();
  pass("a degraded restore of an earlier release is sealed empty and recorded before its replacement listener starts");
  finish();

  const current = interruptAtCommitIntent(artifact);
  const labelDir = labelDirOf(current);
  const saved = join(root, "label-stream.saved");
  cpSync(labelDir, saved, { recursive: true });
  rmSync(labelDir, { recursive: true });
  const degraded = degrade();
  const refused = invoke(["up"]);
  assert.notEqual(refused.status, 0, output(refused));
  assert.match(output(refused), new RegExp(`${name}: could not establish read-only restore storage: cold reopen failed`));
  const sentence = /could not establish read-only restore storage[^\n]*/.exec(output(refused))?.[0];
  assert.ok(sentence, "the cold-reopen sentence was found");
  console.log(`cold-reopen sentence: ${name}: ${sentence}`);
  assert.equal(sentence.split(`${name}:`).length - 1, 0, `the sentence names the stream once, at its start: ${sentence}`);
  assert.equal(await isReachable(server), false, "no listener opened");
  assert.deepEqual(launchOf(readMaintenanceJournal(root)), launchOf(degraded));
  cpSync(saved, labelDir, { recursive: true });
  must("up");
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  pass("a degraded restore of this release is held to its recorded seal before a replacement listener starts");
}

async function activeRestarts(): Promise<void> {
  const absent = absentArtifact();
  const unsealed = join(root, "label-stream-unsealed.saved");
  await unsealedStream(unsealed);
  must("backup", "restore", absent);
  must("down", "--yes");
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active");
  const labelDir = labelDirOf(active);
  const good = join(root, "label-stream-good.saved");
  cpSync(labelDir, good, { recursive: true });
  const refuseWith = (label: string, damage: () => void) => {
    damage();
    const refused = invoke(["up", "--detach"]);
    assert.notEqual(refused.status, 0, `${label}: ${output(refused)}`);
    assert.match(output(refused), new RegExp(`${name}: could not establish read-only restore storage: cold reopen failed`), label);
    assert.equal(readMaintenanceJournal(root)?.state, "active");
    return refused;
  };
  rmSync(labelDir, { recursive: true });
  refuseWith("missing", () => {});
  assert.equal(await isReachable(server), false, "missing: no listener opened");
  cpSync(good, labelDir, { recursive: true });
  rmSync(labelDir, { recursive: true });
  cpSync(unsealed, labelDir, { recursive: true });
  refuseWith("not sealed", () => {});
  assert.equal(await isReachable(server), false, "not sealed: no listener opened");
  rmSync(labelDir, { recursive: true });
  cpSync(good, labelDir, { recursive: true });
  must("up", "--detach");
  await assertSealedEmptyAndRecorded();
  pass("a retained active restore whose label storage is missing or unsealed refuses by name and opens no listener");
  must("down", "--yes");
  const older = asEarlierRelease();
  rmSync(labelDir, { recursive: true });
  const started = invoke(["up", "--detach"]);
  assert.equal(started.status, 0, output(started));
  assert.equal(await isReachable(server), true);
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  assert.equal(launchOf(readMaintenanceJournal(root))!.displayLabelCut, launchOf(older)!.displayLabelCut);
  pass("a retained active restore of an earlier release starts as it does on main");
}

/** An earlier release's attempt left a live, bound listener. Plain up adopts it as main does; the seal
 *  its store owes is made at the next cold start. */
async function adoptedOwesSeal(): Promise<void> {
  const artifact = absentArtifact();
  const drifted = join(root, "label-stream-drifted.saved");
  await unsealedStream(drifted, { max_msg_size: 200 });
  const first = invoke(["up", "--restore", artifact, "--detach"], { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" });
  assert.equal(first.status, 86, output(first));
  asEarlierRelease();
  const adopted = invoke(["up"]);
  assert.equal(adopted.status, 0, output(adopted));
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active");
  assert.equal(launchOf(active)!.displayLabelSealOwed, true, "the journal records that the store still owes its seal");
  assert.equal(launchOf(active)!.displayLabelCut, undefined);
  assert.equal(await isReachable(server), true, "the adopted listener keeps serving");
  pass("an earlier release's live bound listener is adopted as on main and the journal records the seal its store owes");

  must("down", "--yes");
  const labelDir = labelDirOf(active);
  const good = join(root, "label-stream-good.saved");
  cpSync(labelDir, good, { recursive: true });
  rmSync(labelDir, { recursive: true });
  cpSync(drifted, labelDir, { recursive: true });
  const refused = invoke(["up", "--detach"]);
  assert.notEqual(refused.status, 0, output(refused));
  assert.match(output(refused), new RegExp(`${name}: the target holds a stream that is not exactly the sealed empty display label stream.*max_msg_size`));
  assert.equal(await isReachable(server), false, "no listener opened");
  assert.deepEqual(readMaintenanceJournal(root), active, "the journal is unchanged");
  rmSync(labelDir, { recursive: true });
  rmSync(labelDir, { recursive: true, force: true });
  must("up", "--detach");
  const sealed = readMaintenanceJournal(root);
  assert.ok(sealed?.state === "active");
  assert.equal(launchOf(sealed)!.displayLabelSealOwed, undefined);
  await assertSealedEmptyAndRecorded();
  pass("the next cold start of that store seals it empty, proves it, records it, and refuses a store that is not exactly absent or sealed empty");
}

const NO_COMMAND = "this release has no command that clears it";

/** An earlier release's live listener was adopted and the seal is owed; its stopped store then holds one row in
 *  the label stream. A cold `cotal up` refuses by the stream's name and says that no command clears it, once, after
 *  "nothing was started"; the journal and the target are as they were. */
async function owedOverRows(): Promise<void> {
  const artifact = absentArtifact();
  const rows = join(root, "label-stream-rows.saved");
  await unsealedStream(rows, {}, 1);
  const first = invoke(["up", "--restore", artifact, "--detach"], { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" });
  assert.equal(first.status, 86, output(first));
  asEarlierRelease();
  const adopted = invoke(["up"]);
  assert.equal(adopted.status, 0, output(adopted));
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active" && launchOf(active)!.displayLabelSealOwed === true, "the seal is owed");
  must("down", "--yes");
  const labelDir = labelDirOf(active);
  rmSync(labelDir, { recursive: true });
  cpSync(rows, labelDir, { recursive: true });
  const journalBefore = createHash("sha256").update(readFileSync(journalPath)).digest("hex");
  const targetBefore = treeHash(active.restore.target.path);
  const refused = invoke(["up", "--detach"]);
  console.log(`$ cotal up --detach\n  exit ${refused.status}\n${output(refused).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
  const text = flat(output(refused));
  assert.equal(refused.status, 3, output(refused));
  const sentence = new RegExp(`${name}: the target holds a stream that is not exactly the sealed empty display label stream \\(([^;]+)\\); nothing was started; ${NO_COMMAND}(?!\\S)`);
  const found = sentence.exec(text);
  assert.ok(found, `the sentence ends with nothing was started and the dead end\n${text}`);
  console.log(`reason: ${found[1]}`);
  assert.equal(text.split("nothing was started").length - 1, 1, "nothing was started is said once");
  assert.equal(text.split(NO_COMMAND).length - 1, 1, "the dead end is said once");
  assert.equal(await isReachable(server), false, "no listener opened");
  assert.equal(createHash("sha256").update(readFileSync(journalPath)).digest("hex"), journalBefore, "the journal bytes are identical");
  assert.equal(treeHash(active.restore.target.path), targetBefore, "the target is identical by hash");
  pass("an adopted listener's owed seal over a stream that holds a row: cold up refuses by name, says no command clears it, and changes nothing");
}

/** An earlier release's attempt left a live bound listener whose store holds the canonical unsealed empty
 *  label stream, as a crash between creating and sealing it leaves it. The next cold start seals it. */
async function adoptedUnsealedEmpty(): Promise<void> {
  const artifact = absentArtifact();
  const unsealed = join(root, "label-stream-unsealed.saved");
  await unsealedStream(unsealed);
  const first = invoke(["up", "--restore", artifact, "--detach"], { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" });
  assert.equal(first.status, 86, output(first));
  asEarlierRelease();
  const adopted = invoke(["up"]);
  assert.equal(adopted.status, 0, output(adopted));
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active");
  assert.equal(launchOf(active)!.displayLabelSealOwed, true, "the journal records that the store still owes its seal");
  assert.equal(await isReachable(server), true, "the adopted listener keeps serving");
  pass("an earlier release's live bound listener is adopted and the journal records the seal its store owes");

  must("down", "--yes");
  const labelDir = labelDirOf(active);
  rmSync(labelDir, { recursive: true });
  cpSync(unsealed, labelDir, { recursive: true });
  const started = invoke(["up", "--detach"]);
  assert.equal(started.status, 0, output(started));
  assert.equal(await isReachable(server), true, "the listener is reachable");
  const sealed = readMaintenanceJournal(root);
  assert.ok(sealed?.state === "active");
  assert.equal(launchOf(sealed)!.displayLabelSealOwed, undefined, "the mark is gone");
  await assertSealedEmptyAndRecorded();
  pass("the next cold start seals the unsealed empty canonical label stream, proves it, records it and clears the mark");
}

/** Cleanup of the previous store after an earlier release's restore was recovered asks for no
 *  --discard-history, as on main: an earlier release left no label history to keep. */
function assertCleanupAsOnMain(): void {
  const attempt = readMaintenanceJournal(root);
  assert.ok(attempt?.state === "active");
  const previous = attempt.restore.previousSource!.identity.path;
  const preview = JSON.parse(must("backup", "cleanup-fallback", attempt.restore.attemptId, "--dry-run", "--json")) as { warnings?: { code: string }[] };
  assert.deepEqual((preview.warnings ?? []).map(({ code }) => code), [], "cleanup asks for consent main does not ask for");
  must("backup", "cleanup-fallback", attempt.restore.attemptId, "--yes", "--json");
  assert.equal(existsSync(previous), false);
}

function degradedEarlierRelease(): void {
  const earlier = interruptAtCommitIntent(absentArtifact());
  rmSync(labelDirOf(earlier), { recursive: true });
  asEarlierRelease();
  degrade();
}

/** An earlier release's live bound listener is adopted; the journal then owes its seal until a cold start. */
function adoptedOwingSeal(): Journal {
  const first = invoke(["up", "--restore", absentArtifact(), "--detach"], { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" });
  assert.equal(first.status, 86, output(first));
  asEarlierRelease();
  must("up");
  const owing = readMaintenanceJournal(root);
  assert.ok(owing?.state === "active" && owing.launch.displayLabelSealOwed === true);
  must("down", "--yes");
  rmSync(labelDirOf(owing), { recursive: true, force: true });
  return owing;
}

async function degradedCleanup(): Promise<void> {
  degradedEarlierRelease();
  must("up");
  await assertSealedEmptyAndRecorded();
  assertCleanupAsOnMain();
  pass("cleanup-fallback after a recovered degraded restore of an earlier release needs no --discard-history, as on main");
}

const OWED_REFUSAL = "the display label store of this restore is not sealed yet. Start this space once with `cotal up`; if it is running, stop it first with `cotal down`. Then run this cleanup again. Nothing was deleted.";
const OWED_LINE = "The display label store is not sealed yet. It is sealed the next time this space starts.";
const flat = (text: string) => text.replace(/\s+/g, " ");

function treeHash(dir: string): string {
  const hash = createHash("sha256");
  const files = readdirSync(dir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)).sort();
  for (const file of files) hash.update(file.slice(dir.length)).update(readFileSync(file));
  return hash.digest("hex");
}

/** How the label stream of the listener that is up reads: through the broker, by its stream info. */
async function labelStreamNow(): Promise<"absent" | "unsealed" | "sealed"> {
  return broker(async (manager) => {
    try { return (await manager.streams.info(name)).config.sealed ? "sealed" : "unsealed"; }
    catch (error) {
      if (/stream not found/i.test((error as Error).message)) return "absent";
      throw error;
    }
  });
}

async function assertServes(): Promise<void> {
  const nc = await connect({ servers: server, reconnect: false });
  try {
    const subscription = nc.subscribe("owed.cleanup.probe", { max: 1, timeout: 10_000 });
    nc.publish("owed.cleanup.probe", "ping");
    for await (const message of subscription) assert.equal(message.string(), "ping");
  } finally { await nc.close(); }
}

/** An earlier release's interrupted restore is adopted by plain `up`; the space then runs or is stopped, and
 *  the cleanup is tried while the journal still owes the label seal. Every check is made before the first fails. */
async function owedCleanupEarly(artifact: string, unsealed: string, running: boolean, command: "backup" | "clean"): Promise<void> {
  const first = invoke(["up", "--restore", artifact, "--detach"], { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" });
  assert.equal(first.status, 86, output(first));
  asEarlierRelease();
  const adopted = invoke(["up"]);
  assert.equal(adopted.status, 0, output(adopted));
  const owing = readMaintenanceJournal(root);
  assert.ok(owing?.state === "active" && owing.launch.displayLabelSealOwed === true);
  const attempt = owing.restore.attemptId, previous = owing.restore.previousSource!.identity.path;
  if (!running) must("down", "--yes");
  const failures: string[] = [];
  const check = (label: string, fn: () => void) => { try { fn(); } catch (error) { failures.push(`${label}: ${(error as Error).message}`); } };
  const journalBefore = readFileSync(journalPath, "utf8"), storeBefore = treeHash(previous);
  console.log(`  · ${running ? "running" : "stopped"} space, ${command}; adoption output holds the receipt line: ${flat(adopted.stdout).includes(OWED_LINE)}`);
  check("the adoption receipt says the seal is owed", () => assert.ok(flat(adopted.stdout).includes(OWED_LINE), flat(adopted.stdout)));
  const second = command === "backup" ? { label: "backup cleanup-fallback --yes --json", args: ["backup", "cleanup-fallback", attempt, "--yes", "--json"] } : { label: "clean restore-fallback --force", args: ["clean", "restore-fallback", "--attempt", attempt, "--force"] };
  const attempts: [string, ReturnType<typeof invoke>][] = [
    ["backup cleanup-fallback --dry-run --json", invoke(["backup", "cleanup-fallback", attempt, "--dry-run", "--json"])],
    [second.label, invoke(second.args)],
  ];
  for (const [label, result] of attempts) {
    console.log(`  · ${label}: exit ${result.status}: ${flat(output(result)).slice(0, 700)}`);
    check(label, () => { assert.notEqual(result.status, 0, "it did not refuse"); assert.ok(flat(output(result)).includes(OWED_REFUSAL), "it did not refuse with the sentence"); });
  }
  const kept = existsSync(journalPath) && readFileSync(journalPath, "utf8") === journalBefore;
  console.log(`  · journal file exists: ${existsSync(journalPath)}, unchanged: ${kept}; previous store exists: ${existsSync(previous)}`);
  check("the journal is unchanged", () => assert.ok(kept, "the journal changed or is gone"));
  check("the previous store is unchanged", () => assert.equal(existsSync(previous) && treeHash(previous), storeBefore));
  if (running) await assertServes(); else assert.equal(await isReachable(server), false, "the space was stopped");
  invoke(["down", "--yes"]);
  rmSync(labelDirOf(owing), { recursive: true, force: true });
  cpSync(unsealed, labelDirOf(owing), { recursive: true });
  const up = invoke(["up", "--detach"]);
  const label = up.status === 0 ? await labelStreamNow() : `no listener (up exit ${up.status}: ${flat(output(up)).slice(0, 300)})`;
  const after = readMaintenanceJournal(root);
  console.log(`  · after down and plain up: label stream ${label} (read through the broker's stream info); journal ${after ? `${after.state}, seal owed: ${launchOf(after)?.displayLabelSealOwed}, cut: ${String(launchOf(after)?.displayLabelCut)}` : "gone"}`);
  check("the next cold start sealed the label stream", () => assert.equal(label, "sealed"));
  check("the seal is recorded and the mark is gone", () => {
    assert.ok(after?.state === "active", "no active journal");
    assert.equal(launchOf(after)!.displayLabelSealOwed, undefined);
    assert.equal(launchOf(after)!.displayLabelCut, null);
  });
  if (failures.length) throw new Error(`${running ? "running" : "stopped"} space, ${command}:\n  ${failures.join("\n  ")}`);
  assertCleanupAsOnMain();
}

/** One state and one command per process: `--stopped` stops the space before the cleanup is tried, `--clean` tries `clean restore-fallback`. */
async function owedCleanupEarlyAll(): Promise<void> {
  const running = !process.argv.includes("--stopped"), command = process.argv.includes("--clean") ? "clean" : "backup";
  const artifact = absentArtifact();
  const unsealed = join(root, "label-stream-unsealed.saved");
  await unsealedStream(unsealed);
  await owedCleanupEarly(artifact, unsealed, running, command);
  pass(`cleanup of a restore that owes its seal (${command}) is refused while the space ${running ? "runs" : "is stopped"}, and the named commands then let it pass`);
  stop();
}

async function owedCleanup(): Promise<void> {
  adoptedOwingSeal();
  must("up", "--detach");
  await assertSealedEmptyAndRecorded();
  assertCleanupAsOnMain();
  pass("cleanup-fallback after the owed label seal was made at a cold start needs no --discard-history, as on main");
}

/** The journal is replaced by a valid other one after the label stream was sealed and before the seal is recorded. */
function replacingBeforeRecord(writer: string, change: "attempt" | "revision") {
  const replaced = join(root, "replaced-journal.json");
  const edit = change === "attempt" ? "state.restore.attemptId = 'restore-another-attempt';" : "state.revision += 1;";
  const preload = join(root, "replace-before-seal-record.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const read = fs.readFileSync;
    let done = false;
    fs.readFileSync = function (path, ...rest) {
      if (!done && path === ${JSON.stringify(journalPath)} && new Error().stack.includes(${JSON.stringify(writer)})) {
        done = true;
        const state = JSON.parse(read(path, 'utf8'));
        ${edit}
        fs.writeFileSync(${JSON.stringify(replaced)}, JSON.stringify(state));
        fs.writeFileSync(path, JSON.stringify(state));
      }
      return read.call(this, path, ...rest);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  return (args: string[]) => {
    const result = invoke(args, {}, preload);
    assert.ok(existsSync(replaced), `the seal was never about to be recorded\n${output(result)}`);
    assert.equal(readFileSync(journalPath, "utf8"), readFileSync(replaced, "utf8"), `the journal that replaced the attempt was rewritten\n${output(result)}`);
    assert.equal(launchOf(readMaintenanceJournal(root))!.displayLabelCut, undefined);
    assert.notEqual(result.status, 0, output(result));
    assert.match(output(result), /no longer holds the restore attempt, revision and target that the display label seal was made for/);
  };
}

async function degradedReplaced(): Promise<void> {
  degradedEarlierRelease();
  replacingBeforeRecord("recordEarlierReleaseDegradedLabelSeal", "revision")(["up"]);
  pass("the label seal of a degraded restore is not recorded over a journal whose revision changed after the seal was made");
}

async function owedReplaced(): Promise<void> {
  adoptedOwingSeal();
  replacingBeforeRecord("recordOwedLabelSealDone", "revision")(["up", "--detach"]);
  pass("the owed label seal is not recorded over a journal whose revision changed after the seal was made");
}

async function namedFailures(): Promise<void> {
  const artifact = absentArtifact();
  const current = interruptAtCommitIntent(artifact);
  const attempts = join(root, ".cotal", "maintenance", "attempts");
  const aside = join(root, "attempts.aside");
  cpSync(attempts, aside, { recursive: true });
  rmSync(attempts, { recursive: true });
  mkdirSync(join(root, "attempts.elsewhere"));
  symlinkSync(join(root, "attempts.elsewhere"), attempts);
  const noBroker = invoke(["up"]);
  assert.notEqual(noBroker.status, 0, output(noBroker));
  assert.match(output(noBroker), new RegExp(`${name}: could not establish read-only restore storage: the maintenance broker did not start: maintenance path is not a real directory`));
  unlinkSync(attempts);
  cpSync(aside, attempts, { recursive: true });
  pass("a recovery whose private broker cannot start names the label stream and the cause");

  const labelDir = labelDirOf(current);
  const saved = join(root, "label-stream.saved");
  cpSync(labelDir, saved, { recursive: true });
  rmSync(labelDir, { recursive: true });
  writeFileSync(labelDir, "not a directory");
  const unreadable = invoke(["up"]);
  const reason = `${name}: could not establish read-only restore storage: the stopped label store could not be read: display label store could not be read: expected a directory at ${labelDir}; nothing was started`;
  assert.ok(unreadable.status !== 0 && output(unreadable).includes(reason), output(unreadable));
  unlinkSync(labelDir);
  pass("the refusal to read the stopped label store names the stream and gives the cause");
  const preload = join(root, "fail-stop.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rm = fs.rmSync;
    fs.rmSync = (path, options) => { if (String(path).endsWith('.pids')) throw new Error('injected stop failure'); return rm(path, options); };
    require('node:module').syncBuiltinESMExports();
  `);
  const failed = invoke(["up"], {}, preload);
  assert.notEqual(failed.status, 0, output(failed));
  assert.match(output(failed), /cold reopen failed/, "the first error is the one reported");
  assert.doesNotMatch(output(failed), /injected stop failure/);
  pass("a broker that fails to stop does not replace the seal error that came first");
}

async function adoptionReceipt(): Promise<void> {
  const first = invoke(["up", "--restore", absentArtifact(), "--detach"], { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" });
  assert.equal(first.status, 86, output(first));
  const bound = readMaintenanceJournal(root);
  assert.ok(bound?.state === "commit-intent" && bound.listenerProof);
  const adopted = invoke(["up"]);
  assert.equal(adopted.status, 0, output(adopted));
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  assert.match(adopted.stdout, /restored the backup in full as restore attempt/);
  assert.match(adopted.stdout, /The display label store is read-only\./);
  assert.match(adopted.stdout, /Display label history starts empty\./);
  pass("adopting a live listener of an interrupted restore prints the label receipt");
}

const spawnLog = join(root, "private-broker-spawns.log");

/** Records each start of a private maintenance broker: a spawn whose arguments name a broker config under
 *  the maintenance attempts directory. Only the fact is written, never the arguments. */
function privateBrokerWatcher(): string {
  const preload = join(root, "watch-private-broker.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    cp.spawn = function (command, args, ...rest) {
      if (Array.isArray(args) && args.some((arg) => /maintenance[\\\\/]attempts[\\\\/].*[.]conf$/.test(String(arg)))) fs.appendFileSync(${JSON.stringify(spawnLog)}, 'private broker started\\n');
      return spawn.call(this, command, args, ...rest);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  return preload;
}

function filesDigest(dir: string): string[] {
  const out: string[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = join(path, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(`${relative(dir, full)} ${createHash("sha1").update(readFileSync(full)).digest("hex").slice(0, 12)}`);
    }
  };
  if (existsSync(dir)) walk(dir); else out.push("absent");
  return out;
}

const streamNow = () => broker(async (manager) => {
  try {
    const { config, state } = await manager.streams.info(name);
    return { sealed: config.sealed === true, description: config.description, messages: state.messages };
  } catch (error) {
    if (!isStreamNotFound(error)) throw error;
    return "absent";
  }
});

async function assertMeshDelivers(): Promise<void> {
  const nc = await connect({ servers: server, reconnect: false });
  try {
    const sub = nc.subscribe("recovery.probe", { max: 1 });
    nc.publish("recovery.probe", "ping");
    await nc.flush();
    const read = (async () => { for await (const message of sub) return message.string(); return undefined; })();
    const got = await Promise.race([read, new Promise<string>((_, reject) => setTimeout(() => reject(new Error("the running mesh did not deliver a message")), 10_000))]);
    assert.equal(got, "ping");
  } finally { await nc.close(); }
}

const problems: string[] = [];

/** Plain `up` once more while the ordinary broker runs on the restored store: what it starts, prints and writes. */
async function secondUpWhileRunning(labelDir: string, what: string): Promise<void> {
  const before = { stream: await streamNow(), files: filesDigest(labelDir), launch: launchOf(readMaintenanceJournal(root)) };
  rmSync(spawnLog, { force: true });
  const result = invoke(["up"], {}, privateBrokerWatcher());
  const starts = existsSync(spawnLog) ? readFileSync(spawnLog, "utf8").trim().split("\n").length : 0;
  const after = { stream: await streamNow(), files: filesDigest(labelDir), launch: launchOf(readMaintenanceJournal(root)) };
  console.log(`  · ${what}: second up exit ${result.status}, private brokers started ${starts}`);
  console.log(`  · ${what}: output: ${output(result).trim().split("\n").slice(-6).join(" | ")}`);
  console.log(`  · ${what}: stream before ${JSON.stringify(before.stream)} after ${JSON.stringify(after.stream)}`);
  console.log(`  · ${what}: label files before ${JSON.stringify(before.files)} after ${JSON.stringify(after.files)}`);
  console.log(`  · ${what}: journal launch before ${JSON.stringify(before.launch)} after ${JSON.stringify(after.launch)}`);
  if (starts !== 0) problems.push(`${what}: ${starts} private broker(s) opened on the store the running broker holds`);
  if (JSON.stringify(after.files) !== JSON.stringify(before.files)) problems.push(`${what}: the running store's label files were written`);
  if (JSON.stringify(after.stream) !== JSON.stringify(before.stream)) problems.push(`${what}: the label stream changed while the mesh ran`);
  if (JSON.stringify(after.launch) !== JSON.stringify(before.launch)) problems.push(`${what}: the journal was written`);
  if (result.status !== 0) problems.push(`${what}: up exited ${result.status}`);
  if (!/already running at /.test(output(result))) problems.push(`${what}: up did not answer as it does for a running mesh`);
  await assertMeshDelivers();
}

async function activeRunning(): Promise<void> {
  const absent = absentArtifact();
  must("backup", "restore", absent);
  must("down", "--yes");
  const restored = readMaintenanceJournal(root);
  assert.ok(restored?.state === "active");
  const labelDir = labelDirOf(restored);
  must("up", "--detach");
  assert.equal(await isReachable(server), true, "the ordinary broker runs on the restored store");
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  await secondUpWhileRunning(labelDir, "restore of this release");
  must("down", "--yes");
  must("up", "--detach");
  await assertSealedEmptyAndRecorded();
  finish();

  must("backup", "restore", absent);
  must("down", "--yes");
  const older = asEarlierRelease();
  assert.ok(older.state === "active");
  const oldLabelDir = labelDirOf(older);
  rmSync(oldLabelDir, { recursive: true, force: true });
  must("up", "--detach");
  assert.equal(await isReachable(server), true, "the ordinary broker runs on the store of an earlier release's restore");
  const running = readMaintenanceJournal(root);
  assert.ok(running?.state === "active");
  writeFileSync(journalPath, JSON.stringify({ ...running, launch: { ...running.launch, displayLabelSealOwed: true } }));
  assert.equal(launchOf(readMaintenanceJournal(root))!.displayLabelSealOwed, true);
  await secondUpWhileRunning(oldLabelDir, "earlier release that owes its seal (the owed mark was written by hand)");
  must("down", "--yes");
  must("up", "--detach");
  await assertSealedEmptyAndRecorded();
  assert.equal(launchOf(readMaintenanceJournal(root))!.displayLabelSealOwed, undefined);
  assert.deepEqual(problems, []);
  pass("a second up while the restored mesh runs opens no second broker and writes nothing, and the next cold start checks the recorded seal");
  pass("an earlier release's owed seal is made at the next cold start, not by a second up while its mesh runs");
}

const members = (journal: Journal | undefined) => {
  const launch = launchOf(journal);
  return `${journal?.state}: ${JSON.stringify({ displayLabelCut: launch?.displayLabelCut, displayLabelState: launch?.displayLabelState, displayLabelSealOwed: launch?.displayLabelSealOwed, beganInEarlierRelease: launch?.beganInEarlierRelease })}`;
};

/** An earlier release's attempt whose adopted listener dies before the attempt reaches active. */
async function owedThenRecovered(): Promise<void> {
  const first = invoke(["up", "--restore", absentArtifact(), "--detach"], { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" });
  assert.equal(first.status, 86, output(first));
  asEarlierRelease();
  console.log(`  · bound listener, earlier release: ${members(readMaintenanceJournal(root))}`);
  const preload = join(root, "stop-after-owed.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(journalPath)} && JSON.parse(fs.readFileSync(to, 'utf8')).launch.displayLabelSealOwed === true) process.kill(process.pid, 'SIGTERM');
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const adopting = invoke(["up"], {}, preload);
  assert.ok(adopting.status === 143 || adopting.signal === "SIGTERM", `status ${adopting.status} signal ${adopting.signal}\n${output(adopting)}`);
  const owing = readMaintenanceJournal(root);
  assert.ok(owing?.state === "commit-intent" && owing.listenerProof && owing.launch.displayLabelSealOwed === true);
  console.log(`  · adopted, then the attempt was stopped before active: ${members(owing)}`);
  process.kill(owing.listenerProof.processOwner.pid, "SIGKILL");
  for (let waited = 0; (await isReachable(server)) && waited < 100; waited++) await new Promise((done) => setTimeout(done, 100));
  assert.equal(await isReachable(server), false, "the adopted listener is gone");
  const replaced = invoke(["up", "--detach"]);
  assert.equal(replaced.status, 0, output(replaced));
  console.log(`  · up replaced the dead listener: ${members(readMaintenanceJournal(root))}`);
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  must("down", "--yes");
  const results = [1, 2].map((time) => {
    const result = invoke(["up", "--detach"]);
    console.log(`  · restart ${time}: exit ${result.status}: ${output(result).trim().split("\n").slice(-2).join(" | ")}`);
    console.log(`  · journal after restart ${time}: ${members(readMaintenanceJournal(root))}`);
    return result;
  });
  for (const result of results) assert.equal(result.status, 0, output(result));
  await assertSealedEmptyAndRecorded();
  const done = readMaintenanceJournal(root);
  assert.equal(launchOf(done)!.displayLabelSealOwed, undefined, "no owed mark beside a recorded cut");
  must("down", "--yes");
  must("up", "--detach");
  await assertSealedEmptyAndRecorded();
  assert.equal(launchOf(readMaintenanceJournal(root))!.displayLabelSealOwed, undefined);
  pass("an owed mark does not outlive the earlier-release seal recorded beside it, and later starts succeed");
}

const attemptsDir = join(root, ".cotal", "maintenance", "attempts");

/** A handshake file that no process wrote to, or that cannot be read, is not proof that nothing runs. */
async function orphanHandshake(): Promise<void> {
  const intent = interruptAtCommitIntent(absentArtifact());
  assert.ok(intent.state === "commit-intent");
  const labelDir = labelDirOf(intent);
  const orphan = join(attemptsDir, "restore-orphan.pids");
  const store = intent.restore.target.path.replaceAll(".", "\\.");
  const sentences = {
    empty: new RegExp(`${name}: the record of a maintenance broker at ${orphan.replaceAll(".", "\\.")} is empty; it was written less than 30 seconds ago, so a start may still be under way; run \`.*up\` again in half a minute; nothing was started(?!;)`),
    unparsable: new RegExp(`${name}: the record of a maintenance broker at ${orphan.replaceAll(".", "\\.")} is empty, unreadable or names no process, so it cannot be shown that none holds ${store}; nothing was started; remove that file once no broker of this root runs`),
  };
  for (const [what, content] of [["empty", ""], ["unparsable", "{\"broker\":"]] as const) {
    writeFileSync(orphan, content);
    for (let time = 1; time <= 3; time++) {
      const refused = invoke(["up"]);
      assert.notEqual(refused.status, 0, `${what} ${time}: ${output(refused)}`);
      assert.match(output(refused), sentences[what], `${what} ${time}: the sentence says what is true for this record`);
      assert.doesNotMatch(output(refused), /its watchdog stops it within seconds/, `${what} ${time}`);
      assert.deepEqual(launchOf(readMaintenanceJournal(root)), launchOf(intent));
    }
  }
  assert.equal(existsSync(labelDir), true, "the label stream of the store was never opened by a second broker");
  pass("an empty or unparsable handshake record is refused in the words that are true for it, every time");

  rmSync(orphan);
  const held = await startIsolatedBroker({
    root, storeDir: intent.restore.target.path, space, mode: "open",
    deadline: new Date(Date.now() + 600_000), label: "restore", attemptId: intent.restore.attemptId,
    initialScope: { profile: "restore", scope: { operation: "validate", stream: name } },
  });
  try {
    const refused = invoke(["up"], { COTAL_SMOKE_UNREADABLE_PROCESSES: "1" });
    assert.notEqual(refused.status, 0, output(refused));
    assert.match(output(refused), new RegExp(`${name}: a maintenance broker this root started may still hold .*; its watchdog stops it within seconds, then run .*up.* again; nothing was started`));
    pass("a record that names a live broker keeps the sentence that its watchdog stops it within seconds");
  } finally { await held.stop(); }
}

const AGED = () => new Date(Date.now() - 120_000);
const targetOf = (journal: Journal | undefined): string => {
  assert.ok(journal && (journal.state === "commit-intent" || journal.state === "active" || journal.state === "degraded"));
  return journal.restore.target.path;
};
const leave = (file: string, content: string, aged: boolean): string => {
  mkdirSync(attemptsDir, { recursive: true, mode: 0o700 });
  const path = join(attemptsDir, file);
  writeFileSync(path, content);
  if (aged) utimesSync(path, AGED(), AGED());
  return path;
};
const escaped = (text: string) => text.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
const brokerRecordSentence = (record: string, ending: string) =>
  new RegExp(`${name}: the record of a maintenance broker at ${escaped(record)} is empty, unreadable or names no process, so it cannot be shown that none holds ${escaped(targetOf(readMaintenanceJournal(root)))}; nothing was started; ${ending}`);
const youngSentence = (record: string) =>
  new RegExp(`${name}: the record of a maintenance broker at ${escaped(record)} is empty; it was written less than 30 seconds ago, so a start may still be under way; run \`.*up\` again in half a minute; nothing was started(?!;)`);
const HAND_STEP = "remove that file once no broker of this root runs";
const notice = (text: string) => text.split("\n").filter((entry) => entry.includes("the leftover record of an interrupted start"));

/** `up` over an old empty record with a `.conf` and an empty `.log` of the same start beside it, for the
 *  journal state the root is in. Returns what differs from a start that cleared the record. */
async function clearedStart(what: string, logBeside = true): Promise<string[]> {
  const found: string[] = [];
  const record = leave("restore-orphan.pids", "", true);
  const conf = leave("restore-orphan.conf", "{}\n", false);
  const log = logBeside ? leave("restore-orphan.log", "", false) : join(attemptsDir, "restore-orphan.log");
  let result = invoke(["up", "--detach"]);
  for (let time = 1; time <= 3; time++) {
    console.log(`  · ${what}: up ${time}: exit ${result.status}: ${output(result).trim().split("\n").join(" | ")}`);
    if (result.status === 0 || time === 3) break;
    result = invoke(["up", "--detach"]);
  }
  if (result.status !== 0) found.push(`${what}: up exited ${result.status}`);
  const line = notice(result.stderr);
  if (line.length !== 1 || !line[0]!.includes(`removed the leftover record of an interrupted start: ${record}`)) found.push(`${what}: the line on stderr is ${JSON.stringify(line)}`);
  if (notice(result.stdout).length) found.push(`${what}: the line is on stdout`);
  if (existsSync(record)) found.push(`${what}: the record is still there`);
  if (readFileSync(conf, "utf8") !== "{}\n" || (logBeside ? !existsSync(log) || statSync(log).size !== 0 : existsSync(log))) found.push(`${what}: the files beside the record were changed`);
  if (readMaintenanceJournal(root)?.state !== "active") found.push(`${what}: the journal is ${readMaintenanceJournal(root)?.state}`);
  if (!(await isReachable(server))) found.push(`${what}: no listener is reachable`);
  for (const path of [record, conf, log]) rmSync(path, { force: true });
  return found;
}

/** `up` with the record named by `file` there: it refuses with `sentence`, writes nothing and leaves the record as it was. */
function refusedKeeping(what: string, file: string, sentence: (record: string) => RegExp): number | null {
  const record = join(attemptsDir, file);
  const before = { launch: launchOf(readMaintenanceJournal(root)), stat: lstatSync(record), content: lstatSync(record).isFile() ? readFileSync(record, "utf8") : undefined };
  const refused = invoke(["up", "--detach"]);
  assert.notEqual(refused.status, 0, `${what}: ${output(refused)}`);
  assert.match(output(refused), sentence(record), what);
  assert.doesNotMatch(output(refused), /the leftover record of an interrupted start/, what);
  const after = lstatSync(record);
  assert.equal(after.ino, before.stat.ino, `${what}: the record is the same file`);
  assert.equal(after.isSymbolicLink(), before.stat.isSymbolicLink(), what);
  if (before.content !== undefined) assert.equal(readFileSync(record, "utf8"), before.content, what);
  assert.deepEqual(launchOf(readMaintenanceJournal(root)), before.launch, what);
  return refused.status;
}

/** `up` with the attempts folder itself unreadable: the refusal names the folder as unreadable, never tells
 *  anyone to remove it, and the folder is as it was once its mode is back. */
async function refusedUnreadableFolder(exitOfARecordRefusal: number | null): Promise<boolean> {
  if (process.getuid?.() === 0) {
    skip("an attempts folder that cannot be read", "this process runs as root, and mode 000 does not block a reader that is root");
    return false;
  }
  const kept = leave("restore-kept.conf", "{}\n", false);
  // An interrupted restore leaves the files of the private broker it ran; the next backup or restore removes them.
  const listing = readdirSync(attemptsDir);
  assert.ok(listing.includes("restore-kept.conf"));
  const launch = launchOf(readMaintenanceJournal(root));
  chmodSync(attemptsDir, 0o000);
  let refused: ReturnType<typeof invoke>;
  try { refused = invoke(["up", "--detach"]); } finally { chmodSync(attemptsDir, 0o700); }
  console.log(`  · unreadable attempts folder: exit ${refused.status}: ${output(refused).trim().split("\n").join(" | ")}`);
  assert.equal(refused.status, exitOfARecordRefusal);
  assert.ok(output(refused).includes(`${name}: the folder ${attemptsDir} could not be read, so it cannot be shown that no maintenance broker holds ${targetOf(readMaintenanceJournal(root))}; nothing was started; this release has no command that clears it`), output(refused));
  assert.doesNotMatch(output(refused), /remove that file/);
  assert.deepEqual(readdirSync(attemptsDir), listing);
  assert.equal(readFileSync(kept, "utf8"), "{}\n");
  assert.deepEqual(launchOf(readMaintenanceJournal(root)), launch);
  assert.equal(await isReachable(server), false, "no listener was started");
  rmSync(kept);
  return true;
}

/** A record the crash of a start can leave, empty and old, clears at the next `up`; every other shape refuses and stays. */
async function orphanRecordCleared(): Promise<void> {
  const absent = absentArtifact();
  must("backup", "restore", absent);
  must("down", "--yes");
  const activeStopped = await clearedStart("active restore, stopped");
  must("up", "--detach");
  finish();
  interruptAtCommitIntent(absent);
  const interrupted = await clearedStart("interrupted restore at commit intent");
  assert.deepEqual(activeStopped, []);
  pass("an old empty record is removed by the next up of an active restore, with one line on stderr naming it, and the restore starts");
  assert.deepEqual(interrupted, []);
  pass("an old empty record is removed by the next up of an interrupted restore, with one line on stderr naming it, and the restore starts");

  must("down", "--yes");
  const young = leave("restore-young.pids", "", false);
  const exitOfARecordRefusal = refusedKeeping("young empty", "restore-young.pids", youngSentence);
  rmSync(young);
  pass("a young empty record is refused with the true next step, not the claim that nothing clears it, and stays");

  if (await refusedUnreadableFolder(exitOfARecordRefusal)) pass("an attempts folder that cannot be read is named as such, never offered for removal, and nothing is started");

  const live = leave("restore-live.pids", JSON.stringify({ broker: process.pid, watchdog: process.pid }), true);
  refusedKeeping("names a live process", "restore-live.pids", () => new RegExp(`${name}: a maintenance broker this root started may still hold .*; its watchdog stops it within seconds, then run .*up.* again; nothing was started`));
  rmSync(live);
  pass("a record that names a live process keeps the old sentence and stays, however old it is");

  const unparsable = leave("restore-unparsable.pids", "{\"broker\":", true);
  refusedKeeping("unparsable", "restore-unparsable.pids", (record) => brokerRecordSentence(record, HAND_STEP));
  rmSync(unparsable);
  pass("a record that is not empty and cannot be read is refused with the hand step and stays");

  const notRegular = (record: string) => new RegExp(`${name}: the entry at ${escaped(record)} is not a regular file, so it cannot be shown that no maintenance broker holds ${escaped(targetOf(readMaintenanceJournal(root)))}; nothing was started; this release has no command that clears it`);
  const aim = leave("restore-link-target", "", true);
  const link = join(attemptsDir, "restore-link.pids");
  symlinkSync(aim, link);
  refusedKeeping("symbolic link", "restore-link.pids", notRegular);
  assert.equal(lstatSync(aim).size, 0);
  rmSync(link);
  rmSync(aim);
  const folder = join(attemptsDir, "restore-folder.pids");
  mkdirSync(folder);
  refusedKeeping("folder", "restore-folder.pids", notRegular);
  rmSync(folder, { recursive: true });
  pass("a symbolic link or a folder named like a record is never removed and is refused without a remove instruction");

  const evidenced = leave("restore-evidenced.pids", "", true);
  const evidence = leave("restore-evidenced.log", "[1] Starting nats-server\n", false);
  refusedKeeping("old empty with a started broker's log", "restore-evidenced.pids", (record) => brokerRecordSentence(record, HAND_STEP));
  assert.equal(readFileSync(evidence, "utf8"), "[1] Starting nats-server\n");
  rmSync(evidenced);
  rmSync(evidence);
  pass("an old empty record with a non-empty log of the same start is refused with the hand step and stays");

  const held = await startIsolatedBroker({
    root, storeDir: targetOf(readMaintenanceJournal(root)), space, mode: "open",
    deadline: new Date(Date.now() + 600_000), label: "restore", attemptId: "restore-evidence",
    initialScope: { profile: "restore", scope: { operation: "validate", stream: name } },
  });
  try {
    const started = readdirSync(attemptsDir).filter((entry) => entry.startsWith("restore-evidence-") && entry.endsWith(".log"));
    assert.equal(started.length, 1);
    assert.ok(statSync(join(attemptsDir, started[0]!)).size > 0, "a started broker's log is not empty");
  } finally { await held.stop(); }
  pass("a private broker that started has written its log, so an empty log is what a start that died before any broker leaves");
}

/** The two shapes of the broker record check that the other cells do not reach: an old empty record with no log file at all
 *  is cleared like one with an empty log, and one such record beside a record that names a live process is not cleared
 *  (the check clears only when every blocking record is a leftover) and is refused with the hand step until the live one is gone. */
async function orphanRecordEdges(): Promise<void> {
  must("backup", "restore", absentArtifact());
  must("down", "--yes");
  const absentLog = await clearedStart("active restore, stopped, no log file", false);
  assert.deepEqual(absentLog, []);
  pass("an old empty record with no log file beside it is removed by the next up, with one line on stderr naming it, the files beside it untouched, and the restore starts");

  must("down", "--yes");
  const leftover = leave("restore-leftover.pids", "", true);
  leave("restore-leftover.conf", "{}\n", false);
  leave("restore-leftover.log", "", false);
  const live = leave("restore-live.pids", JSON.stringify({ broker: process.pid, watchdog: process.pid }), true);
  const exit = refusedKeeping("leftover beside a live record", "restore-leftover.pids", (record) => brokerRecordSentence(record, HAND_STEP));
  console.log(`  · leftover beside a live record: exit ${exit}`);
  assert.equal(readFileSync(live, "utf8"), JSON.stringify({ broker: process.pid, watchdog: process.pid }), "the live record is as it was");
  assert.deepEqual(readdirSync(attemptsDir).sort(), ["restore-leftover.conf", "restore-leftover.log", "restore-leftover.pids", "restore-live.pids"], "nothing was removed or added");
  assert.equal(await isReachable(server), false, "no listener was started");
  rmSync(live);
  const cleared = invoke(["up", "--detach"]);
  assert.equal(cleared.status, 0, output(cleared));
  assert.equal(existsSync(leftover), false, "with the live record gone the same leftover is cleared");
  assert.equal(notice(cleared.stderr).length, 1);
  pass("an old empty record beside a record that names a live process is refused with the hand step and kept, and is cleared once the live one is gone");

  must("down", "--yes");
  const vanished = leave("restore-vanished.pids", "", false);
  const preload = join(root, "vanish-before-stat.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const stat = fs.lstatSync;
    let removed = false;
    fs.lstatSync = (path, ...args) => {
      if (!removed && path === ${JSON.stringify(vanished)}) { removed = true; fs.unlinkSync(path); }
      return stat(path, ...args);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const restarted = invoke(["up", "--detach"], {}, preload);
  assert.deepEqual([restarted.status, existsSync(vanished), notice(restarted.stderr).length], [0, false, 0], output(restarted));
  pass("a maintenance broker record that vanishes before stat does not block the restore from starting");
}

/** An active journal that records a label state and no cut is a half-written or edited record, not an earlier release's. */
async function stateWithoutCut(): Promise<void> {
  must("backup", "restore", absentArtifact());
  must("down", "--yes");
  const active = readMaintenanceJournal(root);
  assert.ok(active?.state === "active" && active.launch.displayLabelCut === null && active.launch.displayLabelState !== undefined);
  const launch: Record<string, unknown> = { ...active.launch };
  delete launch.displayLabelCut;
  writeFileSync(journalPath, JSON.stringify({ ...active, launch }));
  const edited = readFileSync(journalPath, "utf8");
  const half = readMaintenanceJournal(root);
  assert.ok(half?.state === "active" && half.launch.displayLabelCut === undefined && half.launch.displayLabelState !== undefined);
  const refused = invoke(["up", "--detach"]);
  assert.notEqual(refused.status, 0, output(refused));
  assert.match(output(refused), new RegExp(`${name}: restore attempt ${active.restore.attemptId} recorded a display label state without its label cut, so its seal cannot be checked; nothing was started`));
  assert.equal(await isReachable(server), false, "no listener opened");
  assert.equal(readFileSync(journalPath, "utf8"), edited, "the journal bytes are unchanged");
  pass("an active journal that records a label state without its cut is refused by name before any listener starts");
  asEarlierRelease();
  const started = invoke(["up", "--detach"]);
  assert.equal(started.status, 0, output(started));
  assert.equal(await isReachable(server), true);
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  pass("an active journal with neither a label cut nor a state still starts as it does on main");
}

/** `backup recover --yes --json` over an old empty record of an interrupted start: the notice goes to stderr
 *  once, stdout stays one JSON document, and the exit status and document are those of a run with no record.
 *  `up` has no `--json` form that reaches the check: `up.ts` refuses `--json` before it. */
async function orphanRecordJson(): Promise<void> {
  const artifact = absentArtifact();
  const drifted = join(root, "label-stream-drifted.saved");
  await unsealedStream(drifted, { max_msg_size: 200 });
  const intent = interruptAtCommitIntent(artifact);
  assert.ok(intent.state === "commit-intent");
  const labelDir = labelDirOf(intent);
  const putStreamBack = () => { rmSync(labelDir, { recursive: true, force: true }); cpSync(drifted, labelDir, { recursive: true }); };
  putStreamBack();
  const before = asEarlierRelease();
  const recover = () => invoke(["backup", "recover", intent.restore.attemptId, "--yes", "--json"]);

  const without = recover();
  assert.equal(without.status, 0, output(without));
  const document = JSON.parse(without.stdout);
  assert.equal(notice(without.stderr).length, 0, "no record, no notice");
  assert.equal(existsSync(labelDir), false, "the run without a record removed the stream");
  assert.deepEqual(launchOf(readMaintenanceJournal(root)), launchOf(before));

  putStreamBack();
  const record = leave("restore-orphan.pids", "", true);
  leave("restore-orphan.conf", "{}\n", false);
  leave("restore-orphan.log", "", false);
  const withRecord = recover();
  console.log(`  · with an old empty record: exit ${withRecord.status}\n    stdout ${withRecord.stdout.trim()}\n    stderr ${withRecord.stderr.trim().split("\n").join(" | ")}`);
  assert.equal(withRecord.status, without.status, output(withRecord));
  assert.deepEqual(JSON.parse(withRecord.stdout), document, "stdout is the one document the run without a record printed");
  const line = notice(withRecord.stderr);
  assert.equal(line.length, 1, `stderr holds the line once: ${JSON.stringify(line)}`);
  assert.ok(line[0]!.includes(`removed the leftover record of an interrupted start: ${record}`));
  assert.equal(notice(withRecord.stdout).length, 0, "the line is not on stdout");
  assert.equal(withRecord.stderr.split("\n").filter((entry) => !entry.includes("the leftover record of an interrupted start")).join("\n"), without.stderr, "stderr holds nothing else that differs");
  assert.equal(existsSync(record), false, "the record is gone");
  assert.equal(existsSync(labelDir), false, "the stream was removed");
  assert.deepEqual(launchOf(readMaintenanceJournal(root)), launchOf(before));
  pass("backup recover --yes --json over an old empty record prints one JSON document on stdout, the notice once on stderr, removes the record, and ends as it does with no record");
}

const FUTURE = () => new Date(Date.now() + 3_600_000);
const futureSentence = (record: string, ending = "started") =>
  new RegExp(`${name}: the record of a maintenance broker at ${escaped(record)} is empty and its time lies in the future, so its age cannot be told; nothing was ${ending}; remove that file once no broker of this root runs, or wait: this ends by itself once this computer's clock passes the record's time`);

/** `args` over the broker record at `record`: it refuses with `sentence`, prints nothing of `forbidden`, and the
 *  attempts folder, the record (or the link and what it points at), the journal bytes and the listener are as they were. */
async function refusedAsFound(record: string, args: string[], sentence: RegExp, forbidden: RegExp): Promise<number> {
  const isLink = lstatSync(record).isSymbolicLink();
  const before = { listing: readdirSync(attemptsDir).sort(), stat: lstatSync(record), aim: isLink ? readlinkSync(record) : undefined, pointed: isLink ? statSync(record) : undefined, journal: readFileSync(journalPath, "utf8") };
  const refused = invoke(args);
  const printed = output(refused).replace(/\s+/g, " ");
  assert.notEqual(refused.status, 0, printed);
  assert.match(printed, sentence, args.join(" "));
  assert.doesNotMatch(printed, forbidden, args.join(" "));
  const after = lstatSync(record);
  assert.deepEqual([after.ino, after.mtimeMs, after.size, after.isSymbolicLink()], [before.stat.ino, before.stat.mtimeMs, before.stat.size, isLink], `${args.join(" ")}: the record is as it was`);
  if (isLink) {
    assert.equal(readlinkSync(record), before.aim);
    assert.deepEqual([statSync(record).ino, statSync(record).mtimeMs, statSync(record).size], [before.pointed!.ino, before.pointed!.mtimeMs, before.pointed!.size], `${args.join(" ")}: what the link points at is as it was`);
  }
  assert.deepEqual(readdirSync(attemptsDir).sort(), before.listing, `${args.join(" ")}: no record, log or file was added or removed`);
  assert.equal(readFileSync(journalPath, "utf8"), before.journal, `${args.join(" ")}: the journal bytes are unchanged`);
  assert.equal(await isReachable(server), false, `${args.join(" ")}: no listener was started`);
  return 1;
}

/** An empty record whose time lies ahead of this computer's clock cannot be told young from old: `up` and the
 *  recover step refuse in words that are true for it, and the code never removes it. */
async function orphanRecordFuture(): Promise<void> {
  const intent = interruptAtCommitIntent(absentArtifact());
  assert.ok(intent.state === "commit-intent");
  asEarlierRelease();
  const record = leave("restore-future.pids", "", false);
  utimesSync(record, FUTURE(), FUTURE());
  assert.ok(lstatSync(record).isFile() && lstatSync(record).size === 0 && lstatSync(record).mtimeMs > Date.now() + 3_000_000, "the record is empty and an hour ahead");
  let checked = 0;
  for (const [args, ending] of [[["up", "--detach"], "started"], [["backup", "recover", intent.restore.attemptId, "--yes"], "removed"]] as const)
    checked += await refusedAsFound(record, [...args], futureSentence(record, ending), ending === "started" ? /half a minute|less than 30 seconds|the leftover record of an interrupted start/ : /half a minute|less than 30 seconds|the leftover record of an interrupted start|nothing was started/);
  assert.equal(checked, 2, "up and backup recover --yes were both checked");
  pass("an empty record whose time lies in the future is refused by up and by backup recover --yes with the sentence that says so, and nothing is removed or started");
}

/** A symbolic link at a record's path, pointing at an empty regular file with a future time, is not a regular file. */
async function orphanRecordFutureLink(): Promise<void> {
  const intent = interruptAtCommitIntent(absentArtifact());
  assert.ok(intent.state === "commit-intent");
  asEarlierRelease();
  const aim = leave("restore-link-target", "", false);
  utimesSync(aim, FUTURE(), FUTURE());
  const link = join(attemptsDir, "restore-link.pids");
  symlinkSync(aim, link);
  assert.ok(lstatSync(link).isSymbolicLink() && statSync(link).size === 0 && statSync(link).mtimeMs > Date.now() + 3_000_000, "the link points at an empty file an hour ahead");
  const notRegular = (ending: string) => new RegExp(`${name}: the entry at ${escaped(link)} is not a regular file, so it cannot be shown that no maintenance broker holds ${escaped(targetOf(readMaintenanceJournal(root)))}; nothing was ${ending}; this release has no command that clears it`);
  let checked = 0;
  for (const [args, ending] of [[["up", "--detach"], "started"], [["backup", "recover", intent.restore.attemptId, "--yes"], "removed"]] as const)
    checked += await refusedAsFound(link, [...args], notRegular(ending), ending === "started" ? /remove that file|half a minute|in the future|the leftover record of an interrupted start/ : /remove that file|half a minute|in the future|the leftover record of an interrupted start|nothing was started/);
  assert.equal(checked, 2, "up and backup recover --yes were both checked");
  pass("a symbolic link at a record's path is refused as not a regular file, with no instruction to remove it, and nothing is removed");
}

/** An empty record written now, and a record that names a live process, met by the removal step: it refuses with the
 *  sentence of `up` ended as the removal step ends one and naming itself where `up` names `up`, and removes nothing. */
async function orphanRecordYoungRecover(): Promise<void> {
  const intent = interruptAtCommitIntent(absentArtifact());
  assert.ok(intent.state === "commit-intent");
  asEarlierRelease();
  const young = leave("restore-young.pids", "", false);
  const recover = ["backup", "recover", intent.restore.attemptId, "--yes"];
  const forbidden = /up` again|nothing was started|the leftover record of an interrupted start/;
  const youngRemoval = new RegExp(`${name}: the record of a maintenance broker at ${escaped(young)} is empty; it was written less than 30 seconds ago, so a start may still be under way; run this command again in half a minute; nothing was removed(?!;)`);
  let checked = await refusedAsFound(young, recover, youngRemoval, forbidden);
  rmSync(young);
  const live = leave("restore-live.pids", JSON.stringify({ broker: process.pid, watchdog: process.pid }), true);
  checked += await refusedAsFound(live, recover, new RegExp(`${name}: a maintenance broker this root started may still hold ${escaped(targetOf(readMaintenanceJournal(root)))}; its watchdog stops it within seconds, then run this command again; nothing was removed(?!;)`), forbidden);
  assert.equal(checked, 2, "the young record and the live record were both checked");
  pass("backup recover --yes over a young empty record and over a record that names a live process refuses with run this command again and nothing was removed, and removes nothing");
}

const MODES: Record<string, [() => Promise<void>, number]> = {
  "--order-no-mark-only": [orderNoSpawnMark, 1],
  "--order-watchdog-only": [orderWatchdogAlive, 1],
  "--degraded-only": [degradedRestores, 2],
  "--active-restart-only": [activeRestarts, 2],
  "--named-failures-only": [namedFailures, 3],
  "--adoption-receipt-only": [adoptionReceipt, 1],
  "--adopted-owes-seal-only": [adoptedOwesSeal, 2],
  "--adopted-unsealed-empty-only": [adoptedUnsealedEmpty, 2],
  "--owed-rows-only": [owedOverRows, 1],
  "--degraded-cleanup-only": [degradedCleanup, 1],
  "--owed-cleanup-only": [owedCleanup, 1],
  "--degraded-replaced-only": [degradedReplaced, 1],
  "--owed-replaced-only": [owedReplaced, 1],
  "--active-running-only": [activeRunning, 2],
  "--owed-then-recovered-only": [owedThenRecovered, 1],
  "--orphan-handshake-only": [orphanHandshake, 2],
  "--orphan-record-cleared-only": [orphanRecordCleared, 9],
  "--state-without-cut-only": [stateWithoutCut, 2],
  "--orphan-record-json-only": [orphanRecordJson, 1],
  "--orphan-record-edges-only": [orphanRecordEdges, 3],
  "--orphan-future-only": [orphanRecordFuture, 1],
  "--orphan-future-link-only": [orphanRecordFutureLink, 1],
  "--orphan-young-recover-only": [orphanRecordYoungRecover, 1],
  "--owed-cleanup-early-only": [owedCleanupEarlyAll, 1],
};

try {
  const flag = process.argv.slice(2).find((arg) => arg in MODES);
  assert.ok(flag, `one of ${Object.keys(MODES).join(", ")}`);
  const [run, expected] = MODES[flag]!;
  await run();
  assert.equal(cells + skipped, expected);
  if (skipped) console.log(`${skipped} of ${expected} cells skipped by name above`);
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=0`);
} finally {
  invoke(["down", "--yes"]);
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
