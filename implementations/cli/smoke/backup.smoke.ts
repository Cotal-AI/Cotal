/** Hermetic CLI backup artifact and maintenance-grammar smoke. */
import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { ArtifactFileFault, artifactStreams, BACKUP_MANIFEST_FORMAT, BACKUP_MANIFEST_FORMAT_V1, BACKUP_MANIFEST_FORMAT_V2, createArtifactWriter, inspectBackupArtifact, snapshotFileName, stageArtifact, type BackupManifest } from "../src/lib/backup-artifact.js";
import { backupRead } from "../src/commands/backup-read.js";
import { down } from "../src/commands/down.js";
import { clean } from "../src/commands/clean.js";
import { backup, backupComplete, chunkQueue, isStoppedKvWatcher } from "../src/commands/backup.js";
import { upComplete } from "../src/commands/up.js";
import { createAttemptClone, ensurePrivateAttemptsDir } from "../src/lib/isolated-broker.js";
import { isManagerCommitResult, isManagerFinalizeResult, movedFolderRefusal, prepareRestore, preservedSourceState } from "../src/lib/restore.js";
import { authorityFingerprint, revocationsSince, userAuthoritySha256 } from "../src/lib/maintenance-files.js";
import { assertEndpointUnreachable } from "../src/lib/endpoint-cut.js";
import { consumerConfigFromCheckpoint, createSpaceAuth, dmStream, eventPayloadStream, newIdentity, revokeAccountUser, rotateSystemAccount, spaceBackupInventory, taskStream } from "@cotal-ai/core";
import { acquireMaintenanceLock, authDir, beginMaintenanceCut, claimMaintenanceReady, completeMaintenanceCut, ensureStoreIdentity, isCommandFailure, readMaintenanceJournal, recordMaintenanceClaimResources, recordPreparedSpace, recordPreservationManagerCommit, recordSupersededAccount, releaseMaintenanceLock, saveSpaceAuth, spaceAuthRootChainSha256, spaceSegment, writeMaintenanceResumeDocument, type JsonValue } from "@cotal-ai/workspace";
import { DeliverPolicy, type ConsumerInfo } from "@nats-io/jetstream";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

async function labelArtifact(root: string): Promise<string> {
  const path = join(root, "label-artifact");
  const writer = createArtifactWriter(path);
  const name = "KV_cotal_display_labels_demo";
  const snapshot = await writer.writeFile(snapshotFileName(name), "snapshot", Uint8Array.of(42), name);
  const checkpoints = await writer.writeFile("checkpoints.json", "checkpoints", "[]\n");
  writer.publish({
    space: "demo", selection: "full", mode: "open", displayLabels: "snapshot",
    source: { path: join(root, "source"), dev: "1", ino: "2", generation: "00000000-0000-4000-8000-000000000000" },
    sourceCutAt: "2026-03-05T00:00:00.000Z", displayLabelCutAt: "2026-03-03T00:00:00.000Z",
    streams: [{ stream: name, snapshot: snapshot.path, config: {}, state: { messages: 0, bytes: 0, first_seq: 0, last_seq: 0, consumer_count: 0 } }],
    checkpoints: checkpoints.path,
  }, [snapshot, checkpoints]);
  return path;
}

async function checkLabelReadReceipt(root: string): Promise<void> {
  const path = await labelArtifact(root);
  const original = readFileSync(join(path, "manifest.json"));
  const manifest: BackupManifest = JSON.parse(original.toString());
  let observed = 0;
  for (const verb of ["inspect", "verify"]) {
    for (const presentation of ["json", "plain"]) {
      let output = "";
      const write = process.stdout.write;
      process.stdout.write = ((chunk: string) => { output += chunk; return true; }) as typeof write;
      try { backupRead({ positionals: [verb, path], values: { [presentation]: true }, raw: [] }); }
      finally { process.stdout.write = write; }
      if (presentation === "json") {
        const { result } = JSON.parse(output);
        assert.equal(result.displayLabels, "snapshot");
        assert.equal(result.sourceCutAt, manifest.sourceCutAt);
        assert.equal(result.displayLabelCutAt, manifest.displayLabelCutAt);
      } else {
        assert.match(output, /Display labels:\s+snapshot; cut 2026-03-03T00:00:00\.000Z/);
      }
      observed++;
    }
  }
  assert.equal(observed, 4);
  assert.deepEqual(readFileSync(join(path, "manifest.json")), original);
  const read = (directory: string, presentation: "json" | "plain") => {
    let output = "";
    const write = process.stdout.write;
    process.stdout.write = ((chunk: string) => { output += chunk; return true; }) as typeof write;
    try { backupRead({ positionals: ["inspect", directory], values: { [presentation]: true }, raw: [] }); }
    finally { process.stdout.write = write; }
    return presentation === "json" ? JSON.parse(output).result : output;
  };
  const variant = (name: string, change: (m: BackupManifest) => void): string => {
    const copy = join(root, `read-${name}`);
    mkdirSync(copy, { mode: 0o700 });
    const edited: BackupManifest = structuredClone(manifest);
    change(edited);
    for (const file of edited.files) writeFileSync(join(copy, file.path), readFileSync(join(path, file.path)), { mode: 0o600 });
    writeFileSync(join(copy, "manifest.json"), JSON.stringify(edited), { mode: 0o600 });
    return copy;
  };
  const noFile = (m: BackupManifest) => { m.streams = []; m.files = m.files.filter(({ kind }) => kind !== "snapshot"); delete m.displayLabelCutAt; };
  const absent = variant("absent", (m) => { m.displayLabels = "absent"; noFile(m); });
  assert.equal(read(absent, "json").displayLabels, "absent");
  assert.equal(read(absent, "json").displayLabelCutAt, undefined);
  assert.match(read(absent, "plain"), /Display labels:\s+absent/);
  const omitted = variant("omitted", (m) => { m.selection = "registry"; m.displayLabels = "omitted"; noFile(m); });
  assert.equal(read(omitted, "json").displayLabels, "omitted");
  assert.match(read(omitted, "plain"), /Display labels:\s+omitted/);
  const undated = variant("undated", (m) => { delete m.displayLabelCutAt; delete m.sourceCutAt; });
  assert.equal(read(undated, "json").displayLabelCutAt, null);
  assert.match(read(undated, "plain"), /Display labels:\s+snapshot; cut not recorded/);
  const v3 = variant("v3", (m) => { m.format = "cotal-space-backup/v3"; delete m.displayLabels; delete m.displayLabelCutAt; delete m.sourceCutAt; noFile(m); });
  const v3Json = read(v3, "json");
  assert.ok(!("displayLabels" in v3Json) && !("displayLabelCutAt" in v3Json) && !("sourceCutAt" in v3Json));
  assert.doesNotMatch(read(v3, "plain"), /Display labels/);
}

function checkNoncanonicalCuts(root: string): void {
  const path = join(root, "label-artifact");
  const file = join(path, "manifest.json");
  const bytes = readFileSync(file);
  const accepted: string[] = [];
  const refused: Array<[string, unknown]> = [];
  for (const field of ["sourceCutAt", "displayLabelCutAt"] as const)
    for (const cut of ["1", "2026", "March 3", "2026-03-05T00:00:00Z", "2026-03-05T01:00:00.000+01:00", "2026-03-05T00:00:00.000+01:00", "2026-03-05T00:00:00.000+00:00"])
      refused.push([field, cut]);
  refused.push(["sourceCutAt", null]);
  let observed = 0;
  try {
    for (const [field, cut] of refused) {
      const archive = JSON.stringify({ ...JSON.parse(bytes.toString()), [field]: cut });
      writeFileSync(file, archive);
      try { inspectBackupArtifact(path, false); accepted.push(`${field}=${String(cut)}`); }
      catch (error) {
        assert.ok(error instanceof ArtifactFileFault && error.file === "manifest.json" && error.message.includes(`invalid ${field}`), `${field}=${String(cut)} is refused by name`);
      }
      assert.equal(readFileSync(file, "utf8"), archive);
      observed++;
    }
    writeFileSync(file, JSON.stringify({ ...JSON.parse(bytes.toString()), displayLabelCutAt: null }));
    assert.equal(inspectBackupArtifact(path, false).displayLabelCutAt, null, "an explicit null label cut is accepted");
  } finally { writeFileSync(file, bytes); }
  assert.equal(observed, 15);
  assert.deepEqual(accepted, []);
}

function checkLabelManifestNearMisses(root: string): void {
  const valid = JSON.parse(readFileSync(join(root, "label-artifact", "manifest.json"), "utf8")) as BackupManifest;
  const label = valid.streams[0]!;
  const other = "KV_cotal_display_labels_other";
  const dropSnapshotFile = (m: BackupManifest) => { m.files = m.files.filter(({ kind }) => kind !== "snapshot"); };
  const olderFormat = (format: BackupManifest["format"]) => (m: BackupManifest) => { m.format = format; delete m.displayLabels; delete m.displayLabelCutAt; delete m.sourceCutAt; };
  const cases: Array<[string, (manifest: BackupManifest) => void, RegExp]> = [
    ["missing-state", (m) => { delete m.displayLabels; }, /KV_cotal_display_labels_demo.*missing displayLabels/],
    ["registry-snapshot", (m) => { m.selection = "registry"; }, /KV_cotal_display_labels_demo.*displayLabels/],
    ["cut-without-snapshot", (m) => { m.displayLabels = "absent"; m.streams = []; m.files = m.files.filter(({ kind }) => kind !== "snapshot"); }, /invalid displayLabelCutAt/],
    ["bad-cut", (m) => { m.displayLabelCutAt = "not a date"; }, /invalid displayLabelCutAt/],
    ["v3-stream", (m) => { m.format = "cotal-space-backup/v3"; delete m.displayLabels; delete m.displayLabelCutAt; delete m.sourceCutAt; }, /KV_cotal_display_labels_demo.*not declared/],
    ["v3-field", (m) => { m.format = "cotal-space-backup/v3"; m.displayLabels = "absent"; delete m.displayLabelCutAt; delete m.sourceCutAt; m.streams = []; m.files = m.files.filter(({ kind }) => kind !== "snapshot"); }, /unknown fields/],
    ["file-but-absent", (m) => { m.displayLabels = "absent"; delete m.displayLabelCutAt; }, /KV_cotal_display_labels_demo.*not declared/],
    ["registry-absent-with-files", (m) => { m.selection = "registry"; m.displayLabels = "absent"; delete m.displayLabelCutAt; }, /displayLabels/],
    ["full-omitted-with-files", (m) => { m.displayLabels = "omitted"; delete m.displayLabelCutAt; }, /displayLabels/],
    ["other-space-stream", (m) => { m.streams[0]!.stream = "KV_cotal_display_labels_other"; for (const file of m.files) if (file.stream) file.stream = "KV_cotal_display_labels_other"; }, /KV_cotal_display_labels_demo.*matching stream and snapshot/],
    ["wrong-kind", (m) => { m.files.find(({ path }) => path === label.snapshot)!.kind = "checkpoints"; }, /KV_cotal_display_labels_demo.*matching stream and snapshot/],
    ["duplicate-stream", (m) => { m.streams.push({ ...label }); }, /KV_cotal_display_labels_demo.*matching stream and snapshot/],
    ["snapshot-no-file", dropSnapshotFile, /KV_cotal_display_labels_demo.*requires one matching stream and snapshot file declaration/],
    ["snapshot-no-stream", (m) => { m.streams = []; }, /KV_cotal_display_labels_demo.*requires one matching stream and snapshot file declaration/],
    ["absent-with-file", (m) => { m.displayLabels = "absent"; delete m.displayLabelCutAt; m.streams = []; }, /KV_cotal_display_labels_demo.*is not declared for this format and selection/],
    ["absent-with-stream", (m) => { m.displayLabels = "absent"; delete m.displayLabelCutAt; dropSnapshotFile(m); }, /KV_cotal_display_labels_demo.*is not declared for this format and selection/],
    ["two-streams", (m) => { m.streams.push({ ...label, stream: other, snapshot: snapshotFileName(other) }); }, /KV_cotal_display_labels_demo.*requires one matching stream and snapshot file declaration/],
    ["other-stream", (m) => { m.streams[0]!.stream = other; }, /KV_cotal_display_labels_demo.*requires one matching stream and snapshot file declaration/],
    ["v1-stream", olderFormat(BACKUP_MANIFEST_FORMAT_V1), /KV_cotal_display_labels_demo.*is not declared for this format and selection/],
    ["v2-stream", olderFormat(BACKUP_MANIFEST_FORMAT_V2), /KV_cotal_display_labels_demo.*is not declared for this format and selection/],
    ["registry-absent", (m) => { m.selection = "registry"; m.displayLabels = "absent"; delete m.displayLabelCutAt; m.streams = []; dropSnapshotFile(m); }, /invalid or missing displayLabels for this selection/],
    ["full-omitted", (m) => { m.displayLabels = "omitted"; delete m.displayLabelCutAt; m.streams = []; dropSnapshotFile(m); }, /invalid or missing displayLabels for this selection/],
  ];
  for (const [fixture, change, reason] of cases) {
    const path = join(root, `labels-${fixture}`);
    mkdirSync(path, { mode: 0o700 });
    const manifest = structuredClone(valid);
    change(manifest);
    for (const file of manifest.files)
      writeFileSync(join(path, file.path), readFileSync(join(root, "label-artifact", file.path)), { mode: 0o600 });
    const bytes = JSON.stringify(manifest);
    const file = join(path, "manifest.json");
    writeFileSync(file, bytes, { mode: 0o600 });
    assert.throws(() => inspectBackupArtifact(path, false), (error: unknown) =>
      error instanceof ArtifactFileFault && error.file === "manifest.json" && reason.test(error.message), fixture);
    assert.equal(readFileSync(file, "utf8"), bytes);
  }
  assert.equal(cases.length, 22);
}

type ReceiptFixture = {
  displayLabels: "absent" | "snapshot" | "omitted";
  selection?: "full" | "registry";
  cuts?: { sourceCutAt?: string; displayLabelCutAt?: string | null };
  v3?: true;
};

async function receiptArtifact(root: string, name: string, fixture: ReceiptFixture): Promise<string> {
  const path = join(root, `receipt-${name}`);
  const writer = createArtifactWriter(path);
  const label = "KV_cotal_display_labels_demo";
  const files: BackupManifest["files"] = [];
  const streams: BackupManifest["streams"] = [];
  if (fixture.displayLabels === "snapshot") {
    const snapshot = await writer.writeFile(snapshotFileName(label), "snapshot", Uint8Array.of(42), label);
    files.push(snapshot);
    streams.push({ stream: label, snapshot: snapshot.path, config: {}, state: { messages: 0, bytes: 0, first_seq: 0, last_seq: 0, consumer_count: 0 } });
  }
  const checkpoints = await writer.writeFile("checkpoints.json", "checkpoints", "[]\n");
  writer.publish({
    space: "demo", selection: fixture.selection ?? "full", mode: "open", displayLabels: fixture.displayLabels,
    source: { path: join(root, "source"), dev: "1", ino: "2", generation: "00000000-0000-4000-8000-000000000000" },
    ...fixture.cuts, streams, checkpoints: checkpoints.path,
  }, [...files, checkpoints]);
  if (fixture.v3) {
    const manifestPath = join(path, "manifest.json");
    const manifest: BackupManifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.format = "cotal-space-backup/v3";
    delete manifest.displayLabels;
    delete manifest.sourceCutAt;
    writeFileSync(manifestPath, JSON.stringify(manifest));
  }
  return path;
}

async function checkLabelReadReceipts(root: string): Promise<void> {
  const source = "2026-03-05T00:00:00.000Z", cut = "2026-03-03T00:00:00.000Z";
  const cases: Array<[string, ReceiptFixture, string | null, Record<string, unknown>]> = [
    ["absent", { displayLabels: "absent", cuts: { sourceCutAt: source } }, "absent", { displayLabels: "absent", sourceCutAt: source }],
    ["omitted", { displayLabels: "omitted", selection: "registry", cuts: { sourceCutAt: source } }, "omitted", { displayLabels: "omitted", sourceCutAt: source }],
    ["null-cut", { displayLabels: "snapshot", cuts: { sourceCutAt: source, displayLabelCutAt: null } }, "snapshot; cut not recorded", { displayLabels: "snapshot", sourceCutAt: source, displayLabelCutAt: null }],
    ["no-cuts", { displayLabels: "snapshot" }, "snapshot; cut not recorded", { displayLabels: "snapshot", displayLabelCutAt: null }],
    ["source-cut", { displayLabels: "snapshot", cuts: { sourceCutAt: source } }, `snapshot; cut ${source}`, { displayLabels: "snapshot", sourceCutAt: source, displayLabelCutAt: source }],
    ["own-cut", { displayLabels: "snapshot", cuts: { sourceCutAt: source, displayLabelCutAt: cut } }, `snapshot; cut ${cut}`, { displayLabels: "snapshot", sourceCutAt: source, displayLabelCutAt: cut }],
    ["v3", { displayLabels: "absent", v3: true }, null, {}],
  ];
  const names = ["displayLabels", "sourceCutAt", "displayLabelCutAt"];
  let observed = 0;
  for (const [name, fixture, row, json] of cases) {
    const path = await receiptArtifact(root, name, fixture);
    const original = readFileSync(join(path, "manifest.json"));
    for (const verb of ["inspect", "verify"] as const) {
      const { result } = JSON.parse(readReceipt(path, verb, "json"));
      assert.deepEqual(Object.fromEntries(Object.entries(result).filter(([key]) => names.includes(key))), json, `${name} ${verb} JSON`);
      const rows = readReceipt(path, verb, "plain").split("\n").filter((line) => line.includes("Display labels"));
      assert.equal(rows.length, row === null ? 0 : 1, `${name} ${verb} prints ${row === null ? "no" : "one"} display label row`);
      if (row !== null) assert.equal(rows[0]!.replace(/^\s*Display labels:\s+/, "").trim(), row, `${name} ${verb} row text`);
      observed += 2;
    }
    assert.deepEqual(readFileSync(join(path, "manifest.json")), original);
  }
  assert.equal(observed, 28);
}

function readReceipt(path: string, verb: "inspect" | "verify", presentation: "json" | "plain"): string {
  let output = "";
  const write = process.stdout.write;
  process.stdout.write = ((chunk: string) => { output += chunk; return true; }) as typeof write;
  try { backupRead({ positionals: [verb, path], values: { [presentation]: true }, raw: [] }); }
  finally { process.stdout.write = write; }
  return output;
}

function checkUnreadableArtifactFile(directory: string, file: string, stagingParent: string): void {
  const path = join(directory, file);
  const before = readFileSync(path);
  chmodSync(path, 0o200);
  try {
    assert.equal(inspectBackupArtifact(directory, false).integrity, "not-checked");
    assert.throws(() => backupRead({ positionals: ["verify", directory], values: {}, raw: [] }), (error: unknown) => {
      if (!isCommandFailure(error)) return false;
      assert.equal(error.outcome, "refused");
      assert.equal(error.code, "PERMISSION_DENIED");
      assert.equal(error.message, `this account cannot read backup artifact file ${file}`);
      assert.deepEqual(error.target, { directory, file, fault: "unreadable" });
      assert.match(error.native?.code ?? "", /^(EACCES|EPERM)$/);
      assert.match(error.remedy ?? "", /restore read access.*or use a readable copy/);
      return true;
    }, `verify refuses unreadable ${file} as a permission denial`);
    assert.throws(() => stageArtifact(directory, stagingParent), (error: unknown) =>
      error instanceof ArtifactFileFault && error.file === file && error.fault === "unreadable",
    `staging reports the same unreadable file as verify`);
    assert.deepEqual(readdirSync(stagingParent), [], "denied source read leaves no partial stage");
  } finally {
    chmodSync(path, 0o600);
  }
  assert.equal(inspectBackupArtifact(directory, true).integrity, "matched-declared-sizes-and-sha256");
  assert.deepEqual(readFileSync(path), before);
}

async function checkUnreadableRestore(root: string, directory: string, file: string): Promise<void> {
  const path = join(directory, file);
  const journal = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const before = readFileSync(journal);
  chmodSync(path, 0o200);
  try {
    await assert.rejects(prepareRestore(root, { restore: directory }), {
      outcome: "refused", code: "PERMISSION_DENIED", target: { root, directory, file, fault: "unreadable" },
      message: `this account cannot read backup artifact file ${file}; nothing was restored`,
    });
    assert.deepEqual(readFileSync(journal), before, "a denied restore leaves the cut unchanged");
    assert.deepEqual(readdirSync(join(root, ".cotal", "maintenance", "attempts")), [], "a denied restore leaves no partial stage");
  } finally {
    chmodSync(path, 0o600);
  }
}

/** A restore of a cut whose resume document the CLI refuses is refused before it stages, claims or starts anything.
 *  Brokers are counted where the restore itself records them: every isolated broker writes its run files under the
 *  root's attempts directory, and a claim lists its broker owners in the journal. The artifact here would be refused
 *  later on its own manifest, so only the refusal's identity tells this check from that one. */
async function checkRefusedRestore(base: string, directory: string, cut: { name: string; inventory: JsonValue }, message: string): Promise<void> {
  const root = join(base, `${cut.name}-root`), store = join(root, ".cotal", "nats"), attemptId = `preserve-${cut.name}`;
  mkdirSync(store, { recursive: true });
  const lock = acquireMaintenanceLock(root);
  try {
    const resume = writeMaintenanceResumeDocument(lock, { version: 1, inventory: cut.inventory, launch: { runtime: "pty" } });
    beginMaintenanceCut(lock, { attemptId, space: "demo", mode: "open", sourcePath: store, resume, launch: { server: "nats://127.0.0.1:43248" } });
    const managerCommit = { operation: "commitPreservation" as const, attemptId, state: "preserved" as const };
    recordPreservationManagerCommit(lock, managerCommit);
    completeMaintenanceCut(lock, { attemptId, observedAt: new Date().toISOString(), managerCommit, stopped: { manager: true, broker: true, localProcesses: true }, listener: { endpoint: "nats://127.0.0.1:43248", unreachable: true } });
  } finally { releaseMaintenanceLock(lock); }
  const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const attempts = join(root, ".cotal", "maintenance", "attempts");
  const before = readFileSync(journalPath);
  let refusal: unknown;
  try { await prepareRestore(realpathSync(root), { restore: realpathSync(directory) }); } catch (error) { refusal = error; }
  const journal = readMaintenanceJournal(root);
  const claimOwners = journal && "claim" in journal ? (journal.claim as { owners?: readonly unknown[] }).owners?.length ?? 0 : 0;
  const runFiles = existsSync(attempts) ? readdirSync(attempts).length : 0;
  assert.ok(isCommandFailure(refusal) && refusal.code === "LIFECYCLE_BLOCKED" && refusal.message === message
    && refusal.remedy === "Restore the exact resume document before using this maintenance cut.",
    `a restore of the ${cut.name} cut is refused by name: ${isCommandFailure(refusal) ? `${refusal.code} ${refusal.message}` : String(refusal)}`);
  assert.deepEqual(readFileSync(journalPath), before, `the refused ${cut.name} restore leaves the journal unchanged`);
  assert.equal(journal?.state, "ready", `the refused ${cut.name} restore leaves the cut ready`);
  assert.equal(runFiles, 0, `the refused ${cut.name} restore staged nothing and started no isolated broker`);
  assert.equal(claimOwners, 0, `the refused ${cut.name} restore recorded no broker owner`);
  assert.ok(existsSync(store) && statSync(store).isDirectory(), `the refused ${cut.name} restore left the preserved store at its path`);
}

/** A retained agent with no lifecycle uid, in an inventory shaped as the Manager writes it. */
async function checkUnidentifiedRestore(base: string, directory: string): Promise<void> {
  const root = join(base, "unidentified-root");
  const entry = { space: "demo", name: "seat-a", identity: { mode: "open", id: "seat_a" }, launch: { connector: "none", runtime: "pty", cwd: join(root, "seat"), source: { kind: "persona", ref: "seat-ref", configPath: join(root, "seat.json"), configSha256: "a".repeat(64) }, allowSubscribe: [] }, dependencies: [], spawner: "smoke", startedAt: new Date().toISOString() };
  await checkRefusedRestore(base, directory, { name: "unidentified", inventory: { version: "cotal-manager-resume/v2", space: "demo", createdAt: new Date().toISOString(), agents: [entry] } },
    `Retained agent "seat-a" has no recorded identity, so it cannot be resumed. No retained agent was started.`);
}

/** An inventory no Manager writes: it names no version. */
async function checkUnreadableInventoryRestore(base: string, directory: string): Promise<void> {
  await checkRefusedRestore(base, directory, { name: "unversioned", inventory: { agents: [] } },
    "The resume document kept with this maintenance cut does not hold a readable agent inventory, so its retained agents cannot be resumed. No retained agent was started.");
}

async function checkDeniedRestoreFolder(root: string, directory: string): Promise<void> {
  const journal = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const before = readFileSync(journal), originalMode = statSync(directory).mode & 0o777;
  for (const mode of [0o100, 0o400]) {
    chmodSync(directory, mode);
    try {
      await assert.rejects(prepareRestore(root, { restore: directory }), (error: unknown) => {
        if (!isCommandFailure(error)) return false;
        assert.equal(error.outcome, "refused");
        assert.equal(error.code, "PERMISSION_DENIED");
        assert.deepEqual(error.target, { directory, root });
        assert.match(error.native?.code ?? "", /^(EACCES|EPERM)$/);
        return true;
      });
      assert.deepEqual(readFileSync(journal), before);
      assert.deepEqual(readdirSync(join(root, ".cotal", "maintenance", "attempts")), []);
    } finally { chmodSync(directory, originalMode); }
  }
}

async function checkUnreadableManifest(root: string, directory: string): Promise<void> {
  const path = join(directory, "manifest.json");
  const journal = join(root, ".cotal", "maintenance", "v1", "journal.json");
  const before = readFileSync(journal);
  const denied = (error: unknown) => isCommandFailure(error) && error.outcome === "refused"
    && error.code === "PERMISSION_DENIED" && error.message.includes(path)
    && error.remedy?.includes("make it readable by you") === true;
  chmodSync(path, 0o200);
  try {
    for (const verb of ["inspect", "verify"])
      assert.throws(() => backupRead({ positionals: [verb, directory], values: {}, raw: [] }), denied);
    await assert.rejects(prepareRestore(root, { restore: directory }), denied);
    assert.deepEqual(readFileSync(journal), before, "an unreadable manifest leaves the ready cut unchanged");
    assert.deepEqual(readdirSync(join(root, ".cotal", "maintenance", "attempts")), [], "an unreadable manifest leaves no stage");
  } finally {
    chmodSync(path, 0o600);
  }
}

function checkLinkedInterruptedBackup(root: string): void {
  const parent = join(root, "backups"), alias = join(root, "backup-link");
  mkdirSync(parent);
  symlinkSync(realpathSync.native(parent), alias, "junction");
  const named = join(alias, "interrupted");
  const attemptId = "backup-00000000-0000-4000-8000-000000000000";
  const now = new Date().toISOString();
  const lock = acquireMaintenanceLock(root);
  const real = join(realpathSync.native(parent), "interrupted");
  const destination = { label: "destination" as const, path: named };
  const check = (mode: "verify" | "inspect", path: string, recover: boolean) => {
    assert.throws(() => backupRead({ positionals: [mode, path], values: {}, raw: [] }), (error: unknown) => {
      if (!isCommandFailure(error)) return false;
      const target = error.target as { directory?: unknown; fault?: unknown } | null;
      return error.code === "SCHEMA_INVALID" && target?.directory === real && target.fault === "manifest-missing"
        && error.remedy === (recover ? `run \`cotal backup recover ${attemptId} --yes\` from the original project once the attempt has stopped, then create a new backup`
          : "verify another intact copy, or create a new backup from a stopped preserved cut");
    }, `${mode} diagnoses ${path} with ${recover ? "claim recovery" : "the ordinary remedy"}`);
  };
  try {
    claimMaintenanceReady(lock, { attemptId, deadline: now, coordinator: { pid: process.pid, host: hostname(), startedAt: now, id: attemptId }, owners: [], ownedPaths: [destination] });
    const { dev, ino } = createArtifactWriter(named).identity;
    check("verify", named, false);
    recordMaintenanceClaimResources(lock, { ownedPaths: [{ ...destination, dev: dev.toString(), ino: ino.toString() }] });
  } finally { releaseMaintenanceLock(lock); }
  check("verify", named, true);
  check("inspect", real, true);
  writeFileSync(join(real, "checkpoints.json"), "[]\n");
  check("verify", named, true);
  check("inspect", real, true);

  // Keep the old directory allocated so the replacement cannot reuse its inode.
  const moved = join(parent, "moved");
  renameSync(real, moved);
  mkdirSync(real);
  assert.throws(() => backupRead({ positionals: ["verify", named], values: {}, raw: [] }), (error: unknown) =>
    isCommandFailure(error) && error.code === "TARGET_NOT_FOUND", "an empty replacement directory is not the interrupted artifact");
  writeFileSync(join(real, "checkpoints.json"), "[]\n");
  check("verify", named, false);

  renameSync(real, join(parent, "replacement"));
  symlinkSync(moved, real, "junction");
  assert.throws(() => backupRead({ positionals: ["verify", named], values: {}, raw: [] }), (error: unknown) =>
    isCommandFailure(error) && error.code === "SCHEMA_INVALID" && !(error.remedy ?? "").includes("backup recover"),
  "recovery will not remove a symlink occupying the recorded destination");
}

for (const mode of ["open", "auth", "user"] as const) {
  const inventory = spaceBackupInventory("versioned");
  for (const format of [BACKUP_MANIFEST_FORMAT_V1, BACKUP_MANIFEST_FORMAT_V2, "cotal-space-backup/v3", BACKUP_MANIFEST_FORMAT] as const) {
    const expected = ["KV_cotal_channels_versioned", "CHAT_versioned", "DM_versioned", "TASK_versioned", "INBOX_versioned", "DLV_versioned", "KV_cotal_acl_versioned", "KV_cotal_members_versioned"];
    if (format === "cotal-space-backup/v3" || format === BACKUP_MANIFEST_FORMAT) expected.splice(2, 0, eventPayloadStream("versioned"));
    if (format !== BACKUP_MANIFEST_FORMAT_V1 && mode !== "user")
      expected.push(...inventory.backedUp.filter((entry) => entry.class === "workflow").map((entry) => entry.name));
    assert.deepEqual(artifactStreams({ format, space: "versioned", selection: "full", mode }), expected);
    assert.deepEqual(artifactStreams({ format, space: "versioned", selection: "registry", mode }), inventory.registry);
  }
}

const root = mkdtempSync(join(tmpdir(), "cotal-backup-cli-"));
try {
  await checkLabelReadReceipt(root);
  await checkLabelReadReceipts(root);
  checkNoncanonicalCuts(root);
  checkLabelManifestNearMisses(root);
  const destination = join(root, "artifact");
  const writer = createArtifactWriter(destination);
  const snapshot = await writer.writeFile("stream-a.snap", "snapshot", new Uint8Array([1, 2, 3]), "CHAT_demo");
  const checkpoints = await writer.writeFile("checkpoints.json", "checkpoints", "[]\n");
  writer.publish({
    space: "demo",
    displayLabels: "omitted",
    selection: "registry",
    mode: "open",
    source: { path: join(root, "source"), dev: "1", ino: "2", generation: "00000000-0000-4000-8000-000000000000" },
    streams: [{
      stream: "CHAT_demo",
      snapshot: snapshot.path,
      config: {},
      state: { messages: 0, bytes: 0, first_seq: 0, last_seq: 0, consumer_count: 0 },
    }],
    checkpoints: checkpoints.path,
  }, [snapshot, checkpoints]);
  assert.equal(JSON.parse(readFileSync(join(destination, "manifest.json"), "utf8")).format, "cotal-space-backup/v4");
  // POSIX mode bits only: on Windows the create mode is a no-op (Node honors just the read-only
  // bit) and privacy comes from the NTFS ACL `createArtifactWriter` sets via `hardenPrivate`, which
  // fails closed — reaching here at all is the win32 proof. `icacls` output is not asserted.
  if (process.platform !== "win32") {
    assert.equal(statSync(destination).mode & 0o777, 0o700);
    for (const file of ["stream-a.snap", "checkpoints.json", "manifest.json"])
      assert.equal(statSync(join(destination, file)).mode & 0o777, 0o600, `${file} is private`);
  }
  assert.throws(() => createArtifactWriter(destination), /already exists/);
  const originalManifest = readFileSync(join(destination, "manifest.json"), "utf8");
  const stagingParent = join(root, "staging");
  mkdirSync(stagingParent, { mode: 0o700 });
  if (process.geteuid && process.geteuid() !== 0) {
    const directory = realpathSync(destination);
    for (const file of [snapshot.path, checkpoints.path]) checkUnreadableArtifactFile(directory, file, stagingParent);
    const originalMode = statSync(directory).mode & 0o777;
    for (const mode of [0o400, 0o100]) {
      chmodSync(directory, mode);
      try {
        for (const verb of ["inspect", "verify"])
          assert.throws(() => backupRead({ positionals: [verb, directory], values: {}, raw: [] }), (error: unknown) => {
            if (!isCommandFailure(error)) return false;
            assert.deepEqual(error.target, { directory });
            return error.code === "PERMISSION_DENIED" && /^(EACCES|EPERM)$/.test(error.native?.code ?? "") &&
              error.remedy?.includes("read and search access") === true;
          });
      } finally { chmodSync(directory, originalMode); }
    }
    assert.equal(inspectBackupArtifact(directory, true).integrity, "matched-declared-sizes-and-sha256");
  }
  const staged = stageArtifact(destination, stagingParent);
  assert.deepEqual(readFileSync(join(staged.directory, "stream-a.snap")), Buffer.from([1, 2, 3]));
  staged.cleanup();
  // Hashes cannot show a consistent rewrite, so verify and staging refuse an artifact another local
  // account could write, name each such path, and leave no staging directory behind.
  if (process.platform !== "win32") {
    const directory = realpathSync(destination);
    const manifestPath = join(directory, "manifest.json");
    chmodSync(directory, 0o702);
    chmodSync(manifestPath, 0o602);
    const exposed = (error: unknown) => isCommandFailure(error) && error.code === "PERMISSION_DENIED"
      && error.message === `the backup artifact is not protected against other local writers: ${directory} and ${manifestPath} are writable by every local account`
      && error.remedy === `chmod o-w ${directory} ${manifestPath}`;
    assert.throws(() => backupRead({ positionals: ["verify", directory], values: {}, raw: [] }), exposed, "verify refuses an artifact others can write");
    assert.throws(() => stageArtifact(directory, stagingParent), exposed, "staging refuses an artifact others can write");
    assert.deepEqual(readdirSync(stagingParent), [], "a refused staging leaves no staging directory");
    chmodSync(directory, 0o700);
    chmodSync(manifestPath, 0o600);
  }

  writeFileSync(join(destination, "extra"), "x");
  assert.throws(() => stageArtifact(destination, stagingParent), (error: unknown) => error instanceof ArtifactFileFault && error.file === "extra" && error.fault === "undeclared");
  rmSync(join(destination, "extra"));
  writeFileSync(join(destination, "stream-a.snap"), "changed");
  assert.throws(() => stageArtifact(destination, stagingParent), (error: unknown) => error instanceof ArtifactFileFault && error.file === "stream-a.snap" && error.fault === "mismatch");
  // `backup verify` names the failing file and its fault, so an operator knows which copy is damaged.
  const artifactLink = join(root, "artifact-link");
  const realArtifact = realpathSync.native(destination);
  symlinkSync(realArtifact, artifactLink, "junction");
  const verifyFault = (file: string | null, fault: string, text: RegExp) => (error: unknown) => {
    if (!isCommandFailure(error)) return false;
    const target = error.target as { directory?: unknown; file?: unknown; fault?: unknown } | null;
    return error.code === "SCHEMA_INVALID" && text.test(error.message) && target?.directory === realArtifact && target.file === file && target.fault === fault;
  };
  assert.throws(() => backupRead({ positionals: ["verify", artifactLink], values: {}, raw: [] }),
    verifyFault("stream-a.snap", "mismatch", /^backup artifact file stream-a\.snap does not match its declared size and SHA-256/));
  writeFileSync(join(destination, "stream-a.snap"), Buffer.from([1, 9, 3]));
  assert.throws(() => backupRead({ positionals: ["verify", realpathSync(destination)], values: {}, raw: [] }),
    verifyFault("stream-a.snap", "mismatch", /stream-a\.snap does not match/), "a same-size flipped byte is a named mismatch");
  rmSync(join(destination, "stream-a.snap"));
  assert.throws(() => backupRead({ positionals: ["verify", realpathSync(destination)], values: {}, raw: [] }),
    verifyFault("stream-a.snap", "missing", /^backup artifact is missing its declared file stream-a\.snap/));
  // Snapshots with no manifest identify an incomplete artifact, not an attempt to recover.
  const partial = join(root, "partial-artifact");
  mkdirSync(partial);
  writeFileSync(join(partial, "stream-0123456789abcdef01234567.snap"), Buffer.from([1, 2, 3]));
  const linkedPartial = join(root, "partial-link");
  const realPartial = realpathSync.native(partial);
  symlinkSync(realPartial, linkedPartial, "junction");
  for (const [mode, path] of [["verify", realPartial], ["verify", linkedPartial], ["inspect", linkedPartial]] as const)
    assert.throws(() => backupRead({ positionals: [mode, path], values: {}, raw: [] }), (error: unknown) => {
      if (!isCommandFailure(error)) return false;
      const target = error.target as { directory?: unknown; fault?: unknown } | null;
      return error.code === "SCHEMA_INVALID" && error.message === `${realPartial} has no manifest.json, so it is an incomplete artifact; nothing in it was checked`
        && target?.directory === realPartial && target.fault === "manifest-missing"
        && error.remedy === "verify another intact copy, or create a new backup from a stopped preserved cut";
    }, `${mode} names the real incomplete artifact for ${path}`);
  // A folder that holds nothing a create writes, or a file, is not an artifact, not an interrupted one,
  // and the refusal says which it is.
  const plain = join(root, "not-a-backup");
  mkdirSync(plain);
  writeFileSync(join(plain, "notes.txt"), "x");
  const empty = join(root, "empty-folder");
  mkdirSync(empty);
  writeFileSync(join(root, "a-file"), "x");
  for (const [mode, path, text] of [["inspect", plain, "holds no manifest.json and no file a backup create writes"], ["verify", plain, "holds no manifest.json and no file a backup create writes"], ["verify", empty, "is an empty folder"], ["inspect", join(root, "a-file"), "is a file"]] as const)
    assert.throws(() => backupRead({ positionals: [mode, realpathSync(path)], values: {}, raw: [] }), (error: unknown) =>
      isCommandFailure(error) && error.code === "TARGET_NOT_FOUND" && error.message === `${realpathSync(path)} is not a backup artifact: it ${text}; nothing in it was checked` && !(error.remedy ?? "").includes("recover"));
  // A path that names nothing says whether its folder or the artifact is missing, as restore does.
  for (const [mode, path, missing] of [["verify", join(root, "no-such-folder", "artifact"), "folder"], ["inspect", join(root, "no-such-artifact"), "artifact"]] as const)
    assert.throws(() => backupRead({ positionals: [mode, path], values: {}, raw: [] }), (error: unknown) =>
      isCommandFailure(error) && error.code === "TARGET_NOT_FOUND" && error.outcome === "refused" && (error.target as { missing?: unknown }).missing === missing
        && error.message.endsWith("; nothing was checked") && error.message.includes(missing === "folder" ? `there is no folder ${join(root, "no-such-folder")}` : "holds no backup artifact no-such-artifact"), `${mode} names the missing ${missing}`);
  writeFileSync(join(destination, "stream-a.snap"), Buffer.from([1, 2, 3]), { mode: 0o600 });
  // A path through a linked folder names the artifact create published there, and verify reads it at
  // its real path, as restore stages it.
  const linkParent = mkdtempSync(join(tmpdir(), "cotal-backup-cli-link-"));
  const write = process.stdout.write;
  let output = "";
  try {
    const via = join(linkParent, "via");
    symlinkSync(realpathSync.native(root), via, "junction");
    process.stdout.write = ((chunk: string) => (output += chunk, true)) as typeof write;
    backupRead({ positionals: ["verify", join(via, "artifact")], values: { json: true }, raw: [] });
  } finally {
    process.stdout.write = write;
    rmSync(linkParent, { recursive: true, force: true });
  }
  const throughLink = JSON.parse(output);
  assert.equal(throughLink.result.directory, realArtifact, "verify through a linked folder reads the artifact at its real path");
  assert.equal(throughLink.result.integrity, "matched-declared-sizes-and-sha256", "and its files match");
  const traversing = JSON.parse(originalManifest) as { checkpoints: string };
  traversing.checkpoints = "../checkpoints.json";
  writeFileSync(join(destination, "manifest.json"), `${JSON.stringify(traversing)}\n`);
  // Verify and staging name the same fault for each artifact that cannot be restored, and never
  // print a declared name that is not a plain file name.
  const verify = () => backupRead({ positionals: ["verify", realpathSync(destination)], values: {}, raw: [] });
  const stageFault = (file: string | null, fault: string) => (error: unknown) => error instanceof ArtifactFileFault && error.file === file && error.fault === fault;
  assert.throws(() => stageArtifact(destination, stagingParent), stageFault(null, "invalid-name"));
  assert.throws(verify, verifyFault(null, "invalid-name", /^backup manifest declares a file name that is not a plain name in the artifact folder.*; the name was not printed/), "verify names a traversing file name as its fault");
  writeFileSync(join(destination, "manifest.json"), `${"[".repeat(100_000)}${"]".repeat(100_000)}`);
  assert.throws(verify, verifyFault("manifest.json", "manifest-invalid", /^backup artifact manifest\.json is not a valid cotal-space-backup manifest: it is not a JSON object/), "verify names a deeply nested manifest as invalid");
  writeFileSync(join(destination, "manifest.json"), Buffer.from([0x22, 0xff, 0x22]));
  assert.throws(verify, verifyFault("manifest.json", "manifest-invalid", /it is not UTF-8 JSON/));
  assert.throws(() => stageArtifact(destination, stagingParent), {
    file: "manifest.json", fault: "manifest-invalid", message: /it is not UTF-8 JSON/,
  });
  const inventory = (edit: (manifest: { space: string; files: { path: string }[]; streams: { stream: string }[] }) => void) => {
    const manifest = JSON.parse(originalManifest) as { space: string; files: { path: string }[]; streams: { stream: string }[] };
    edit(manifest);
    writeFileSync(join(destination, "manifest.json"), `${JSON.stringify(manifest)}\n`);
  };
  inventory((manifest) => manifest.files.push({ ...manifest.files[0]! }));
  assert.throws(verify, verifyFault("manifest.json", "manifest-invalid", /: it declares a file more than once;/), "verify names a duplicate file record");
  assert.throws(() => stageArtifact(destination, stagingParent), stageFault("manifest.json", "manifest-invalid"));
  inventory((manifest) => { manifest.streams[0]!.stream = "CHAT_other"; });
  assert.throws(verify, verifyFault("manifest.json", "manifest-invalid", /: its stream records do not match its snapshot files;/), "verify names a stream record that matches no snapshot");
  inventory((manifest) => { manifest.space = "s".repeat(300); });
  assert.throws(verify, verifyFault("manifest.json", "manifest-invalid", /: it names an invalid space;/), "verify names an invalid space");
  assert.throws(() => stageArtifact(destination, stagingParent), stageFault("manifest.json", "manifest-invalid"));
  writeFileSync(join(destination, "manifest.json"), " ".repeat(1024 * 1024 + 1));
  assert.throws(verify, verifyFault("manifest.json", "manifest-too-large", /larger than its 1 MiB limit/), "verify names an oversized manifest and its limit");
  writeFileSync(join(destination, "manifest.json"), originalManifest);
  if (process.platform !== "win32") {
    const outsideManifest = join(root, "outside-manifest.json");
    writeFileSync(outsideManifest, originalManifest);
    rmSync(join(destination, "manifest.json"));
    symlinkSync(outsideManifest, join(destination, "manifest.json"));
    assert.throws(verify, verifyFault("manifest.json", "manifest-not-regular", /manifest\.json is not a regular file/), "verify names a linked manifest");
    assert.throws(() => stageArtifact(destination, stagingParent), stageFault("manifest.json", "manifest-not-regular"));
    rmSync(join(destination, "manifest.json"));
    writeFileSync(join(destination, "manifest.json"), originalManifest);
    const external = join(root, "external.snap");
    writeFileSync(external, Buffer.from([1, 2, 3]));
    rmSync(join(destination, "stream-a.snap"));
    symlinkSync(external, join(destination, "stream-a.snap"));
    assert.throws(() => stageArtifact(destination, stagingParent), stageFault("stream-a.snap", "not-regular"));
    assert.throws(verify, verifyFault("stream-a.snap", "not-regular", /^backup artifact file stream-a\.snap is not a regular file/), "verify names a linked snapshot");
    const inspect = () => backupRead({ positionals: ["inspect", realpathSync(destination)], values: {}, raw: [] });
    assert.throws(inspect, verifyFault("stream-a.snap", "not-regular", /^backup artifact file stream-a\.snap is not a regular file/), "inspect names a linked snapshot");
    // A FIFO is refused before it is opened, so verify does not wait for a writer.
    rmSync(join(destination, "stream-a.snap"));
    execFileSync("mkfifo", [join(destination, "stream-a.snap")]);
    assert.throws(verify, verifyFault("stream-a.snap", "not-regular", /stream-a\.snap is not a regular file/), "verify names a FIFO snapshot");
    rmSync(join(destination, "stream-a.snap"));
    writeFileSync(join(destination, "stream-a.snap"), Buffer.from([1, 2, 3]), { mode: 0o600 });

    const redirectedRoot = join(root, "redirected-root");
    const redirected = join(root, "redirected-maintenance");
    mkdirSync(redirectedRoot);
    mkdirSync(redirected);
    symlinkSync(redirected, join(redirectedRoot, ".cotal"));
    assert.throws(() => ensurePrivateAttemptsDir(redirectedRoot), /not a real directory/);
  }

  // The maintenance-attempt tree holds the store clone, quarantine, sanitized snapshots, and the
  // broker `.conf` (plaintext creds) — the crown jewels. Assert privacy the way the boundary is
  // actually enforced per platform: POSIX mode bits, and on win32 the NTFS ACL, since mode bits are
  // a no-op there and privacy comes from hardenPrivate's icacls grant (mirrors secret-fs.smoke.ts).
  const isWin = process.platform === "win32";
  const winUser = isWin ? execFileSync("whoami", { encoding: "utf8" }).trim() : "";
  const assertPrivateDir = (dir: string, label: string): void => {
    if (!isWin) {
      assert.equal(statSync(dir).mode & 0o777, 0o700, `${label} is 0700`);
      return;
    }
    const acl = execFileSync("icacls", [dir], { encoding: "utf8" });
    assert.ok(!/\bEveryone\b/i.test(acl) && !/\bAuthenticated Users\b/i.test(acl) && !/\\Users:/i.test(acl),
      `${label} ACL strips Everyone / Authenticated Users / Users`);
    assert.ok(/\\SYSTEM:/i.test(acl) && /\\Administrators:/i.test(acl) && acl.toLowerCase().includes(winUser.toLowerCase()),
      `${label} ACL grants owner + SYSTEM + Administrators`);
  };

  {
    // realpath-canonical root: ensurePrivateAttemptsDir refuses a non-canonical path, and macOS
    // tmpdir is /var → /private/var symlinked.
    mkdirSync(join(root, "priv-maint"));
    const privRoot = realpathSync.native(join(root, "priv-maint"));
    const attempts = ensurePrivateAttemptsDir(privRoot);
    // Every level of the tree, not just the leaf — a permissive .cotal or maintenance parent would
    // expose the attempts subtree by inheritance on win32.
    assertPrivateDir(join(privRoot, ".cotal"), ".cotal");
    assertPrivateDir(join(privRoot, ".cotal", "maintenance"), "maintenance");
    assertPrivateDir(attempts.path, "attempts");

    // A clone copies the whole store; the clone root and its bytes must be private too.
    const sourceStore = join(root, "priv-source-store");
    mkdirSync(sourceStore);
    writeFileSync(join(sourceStore, "stream.dat"), Buffer.from([7, 8, 9]));
    const clone = createAttemptClone(privRoot, sourceStore, "priv-attempt");
    assertPrivateDir(clone.path, "attempt clone");
    assert.deepEqual(readFileSync(join(clone.path, "stream.dat")), Buffer.from([7, 8, 9]));
    clone.cleanup();
    assert.ok(!existsSync(clone.path), "clone cleanup removes the clone");
  }

  const queue = chunkQueue();
  const iterator = queue.iterable[Symbol.asyncIterator]();
  const waiting = iterator.next();
  let accepted = false;
  const pushed = queue.push(new Uint8Array([9])).then(() => { accepted = true; });
  assert.deepEqual((await waiting).value, new Uint8Array([9]));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(accepted, false, "snapshot chunk is not accepted before the sink asks for the next chunk");
  const finished = iterator.next();
  await pushed;
  queue.close();
  assert.equal((await finished).done, true);

  const watcher = {
    name: "oc_test",
    push_bound: false,
    config: {
      name: "oc_test",
      deliver_policy: "last_per_subject",
      ack_policy: "none",
      max_deliver: 1,
      filter_subject: "$KV.bucket.>",
      replay_policy: "instant",
      flow_control: true,
      deliver_subject: "_INBOX_test",
      idle_heartbeat: 30_000_000_000,
      inactive_threshold: 300_000_000_000,
      num_replicas: 1,
      metadata: { "_nats.req.level": "0" },
    },
  } as unknown as ConsumerInfo;
  assert.equal(isStoppedKvWatcher("KV_bucket", watcher), true);
  assert.equal(isStoppedKvWatcher("KV_bucket", {
    ...watcher,
    config: { ...watcher.config, deliver_policy: "all" },
  }), true);
  assert.equal(isStoppedKvWatcher("KV_bucket", {
    ...watcher,
    config: {
      ...watcher.config,
      max_deliver: -1,
      headers_only: true,
      idle_heartbeat: 5_000_000_000,
      inactive_threshold: undefined,
      num_replicas: 0,
    },
  }), true);
  assert.equal(isStoppedKvWatcher("KV_bucket", { ...watcher, push_bound: true }), false);
  assert.equal(isStoppedKvWatcher("KV_bucket", {
    ...watcher,
    config: { ...watcher.config, inactive_threshold: 1 },
  }), false);

  // A named down is a service stop, which takes no whole-stack flag and drops none.
  await assert.rejects(
    () => down({ positionals: ["nats"], values: { "preserve-state": true }, raw: [] }),
    { code: "USAGE_INVALID", message: /named down accepts only space, instance, confirmation, preview and presentation flags/ },
  );
  await assert.rejects(
    () => down({ positionals: [], values: { "store-dir": root }, raw: [] }),
    /only valid with down --preserve-state/,
  );
  assert.deepEqual(backupComplete(["--only", ""]).items.map((item) => item.value), ["full", "registry"]);
  assert.deepEqual(upComplete(["--restore-only", ""]).items.map((item) => item.value), ["registry"]);
  assert.equal(isManagerCommitResult({
    attemptId: "restore-1",
    state: "awaitingFinalize",
    durableCommitToken: "a".repeat(64),
  }, "restore-1"), true);
  assert.equal(isManagerCommitResult(undefined, "restore-1"), false);
  assert.equal(isManagerCommitResult({}, "restore-1"), false);
  assert.equal(isManagerCommitResult({
    attemptId: "restore-2",
    state: "awaitingFinalize",
    durableCommitToken: "a".repeat(64),
  }, "restore-1"), false);
  assert.equal(isManagerCommitResult({ attemptId: "restore-1", state: "awaitingCommit" }, "restore-1"), false);
  assert.equal(isManagerCommitResult({
    attemptId: "restore-1",
    state: "active",
    durableCommitToken: "a".repeat(64),
  }, "restore-1"), false);
  assert.equal(isManagerCommitResult({
    attemptId: "restore-1",
    state: "awaitingFinalize",
    durableCommitToken: "short",
  }, "restore-1"), false);
  assert.equal(isManagerFinalizeResult({ attemptId: "restore-1", state: "active" }, "restore-1"), true);
  assert.equal(isManagerFinalizeResult({ attemptId: "restore-1", state: "awaitingFinalize" }, "restore-1"), false);

  const trustRoot = join(root, "trust-root");
  mkdirSync(trustRoot);
  const originalAuth = await createSpaceAuth("root_chain_drift");
  saveSpaceAuth(authDir(trustRoot), originalAuth);
  const originalFingerprint = await authorityFingerprint(trustRoot, originalAuth.space, "auth");
  const rotatedSystem = await rotateSystemAccount(originalAuth);
  assert.equal(rotatedSystem.account.pub, originalAuth.account.pub, "system rotation retains the data account");
  saveSpaceAuth(authDir(trustRoot), rotatedSystem);
  const rotatedFingerprint = await authorityFingerprint(trustRoot, originalAuth.space, "auth");
  assert.equal(rotatedFingerprint.account, originalFingerprint.account);
  assert.notEqual(
    rotatedFingerprint.authoritySha256,
    originalFingerprint.authoritySha256,
    "authority commitment changes when the validated operator/system root changes under the same data account",
  );

  // The account history a revocation records: written whole by a rename, bounded, and accepted only for the same
  // account along an unbroken chain to the current fingerprint.
  {
    const HISTORY_LIMIT = 64;
    const historyRoot = join(root, "history-root");
    mkdirSync(historyRoot);
    const auth0 = await createSpaceAuth("history_space");
    saveSpaceAuth(authDir(historyRoot), auth0);
    const before = await authorityFingerprint(historyRoot, auth0.space, "auth");
    const auth1 = await revokeAccountUser(auth0, newIdentity().id, Math.floor(Date.now() / 1000));
    recordSupersededAccount(historyRoot, auth0, auth1);
    saveSpaceAuth(authDir(historyRoot), auth1);
    const after = await authorityFingerprint(historyRoot, auth0.space, "auth");
    assert.equal(before.authoritySha256, spaceAuthRootChainSha256(auth0), "the history hashes the chain as the backup fingerprint does");
    assert.equal(await revocationsSince(historyRoot, auth0.space, before, after), 1, "a backup from before one revocation is accepted, naming one");
    const historyDir = join(authDir(historyRoot), spaceSegment(auth0.space));
    assert.deepEqual(readdirSync(historyDir), ["account-history.json"], "the history is written by a rename, with no temporary file left");
    // Windows reports 0o666 for any writable file; privacy there is the ACL the secret writer sets.
    if (process.platform !== "win32") assert.equal(statSync(join(historyDir, "account-history.json")).mode & 0o777, 0o600, "the history is private");
    assert.equal(await revocationsSince(historyRoot, auth0.space, { ...before, account: newIdentity().id }, { ...after, account: newIdentity().id }), undefined,
      "the same hash under another account is refused");
    const otherSpaceDir = join(authDir(historyRoot), spaceSegment("history_other"));
    mkdirSync(otherSpaceDir, { recursive: true });
    writeFileSync(join(otherSpaceDir, "account-history.json"), readFileSync(join(historyDir, "account-history.json")), { mode: 0o600 });
    assert.equal(await revocationsSince(historyRoot, "history_other", before, after), undefined, "a history file that belongs to another space is ignored");
    rmSync(otherSpaceDir, { recursive: true, force: true });
    // The history is read only as a private regular file: a link, a readable mode or an oversized file reads as none.
    const historyFile = join(historyDir, "account-history.json");
    const goodHistory = readFileSync(historyFile);
    // POSIX only: the read checks no link or mode on Windows, as the private-file helpers there, and a symbolic
    // link needs privileges to create.
    if (process.platform !== "win32") {
      const keptHistory = `${historyFile}.kept`;
      renameSync(historyFile, keptHistory);
      symlinkSync(keptHistory, historyFile);
      assert.equal(await revocationsSince(historyRoot, auth0.space, before, after), undefined, "a history that is a symbolic link is refused");
      rmSync(historyFile);
      renameSync(keptHistory, historyFile);
      chmodSync(historyFile, 0o644);
      assert.equal(await revocationsSince(historyRoot, auth0.space, before, after), undefined, "a history readable by others (0644) is refused");
      chmodSync(historyFile, 0o600);
    }
    writeFileSync(historyFile, Buffer.concat([goodHistory.subarray(0, -1), Buffer.alloc(64 * 1024, 0x20), Buffer.from("}")]), { mode: 0o600 });
    assert.equal(await revocationsSince(historyRoot, auth0.space, before, after), undefined, "a history larger than 64 KiB is refused, even when it parses");
    writeFileSync(historyFile, goodHistory, { mode: 0o600 });
    assert.equal(await revocationsSince(historyRoot, auth0.space, before, after), 1, "the same history written back privately is accepted again");
    // User mode: the same history, with the provider's commitment read once. The provider here is a fixed value,
    // so these cells need no registered auth provider.
    const provider = { scheme: "smoke-provider/v1", value: "provider-trust-a" };
    const userFp = (chain: string, p: typeof provider) => ({ mode: "user" as const, account: auth0.account.pub, scheme: `cotal-user-authority/v2:${p.scheme}`, authoritySha256: userAuthoritySha256(chain, p) });
    const userAfter = userFp(after.authoritySha256, provider);
    assert.equal(await revocationsSince(historyRoot, auth0.space, userFp(before.authoritySha256, provider), userAfter, async () => provider), 1,
      "user mode: a backup from before one revocation is accepted, naming one");
    const otherProvider = { ...provider, value: "provider-trust-b" };
    assert.equal(await revocationsSince(historyRoot, auth0.space, userFp(before.authoritySha256, provider), userFp(after.authoritySha256, otherProvider), async () => otherProvider), undefined,
      "user mode: a backup under another provider trust is refused");
    assert.equal(await revocationsSince(historyRoot, auth0.space, userFp(before.authoritySha256, provider), userAfter, async () => otherProvider), undefined,
      "user mode: a provider commitment that does not reproduce the current fingerprint refuses");
    let prev = auth1;
    for (let i = 0; i < HISTORY_LIMIT; i++) {
      const next = await revokeAccountUser(prev, newIdentity().id, Math.floor(Date.now() / 1000));
      recordSupersededAccount(historyRoot, prev, next);
      prev = next;
    }
    saveSpaceAuth(authDir(historyRoot), prev);
    const latest = await authorityFingerprint(historyRoot, auth0.space, "auth");
    const kept = (JSON.parse(readFileSync(join(historyDir, "account-history.json"), "utf8")) as { superseded: unknown[] }).superseded.length;
    assert.equal(kept, HISTORY_LIMIT, `the history keeps the last ${HISTORY_LIMIT}`);
    assert.equal(await revocationsSince(historyRoot, auth0.space, before, latest), undefined, "a chain older than the kept history refuses");
    assert.equal(await revocationsSince(historyRoot, auth0.space, after, latest), HISTORY_LIMIT, "the oldest kept chain is still accepted");
    saveSpaceAuth(authDir(historyRoot), await rotateSystemAccount(prev));
    const afterRotation = await authorityFingerprint(historyRoot, auth0.space, "auth");
    assert.equal(await revocationsSince(historyRoot, auth0.space, after, afterRotation), undefined, "a system rotation after the revocations breaks the chain, and refuses");
    assert.equal(await revocationsSince(historyRoot, auth0.space, userFp(after.authoritySha256, provider), userFp(afterRotation.authoritySha256, provider), async () => provider), undefined,
      "user mode: a revocation then a system rotation refuses");
  }

  const taskCheckpoint = consumerConfigFromCheckpoint("checkpoint_space", {
    stream: taskStream("checkpoint_space"),
    name: "svc_reviewer",
    ackFloorStreamSequence: 4,
    creationLowerBound: 1,
    streamState: { messages: 5, first_seq: 1, last_seq: 5 },
  });
  assert.equal(taskCheckpoint.deliver_policy, DeliverPolicy.All);
  assert.equal(taskCheckpoint.opt_start_seq, undefined, "TASK restore uses the core-owned WorkQueue policy");
  assert.throws(
    () => consumerConfigFromCheckpoint("checkpoint_space", {
      stream: dmStream("checkpoint_space"),
      name: "dm_owner-actor",
      ackFloorStreamSequence: 6,
      creationLowerBound: 1,
      streamState: { messages: 5, first_seq: 1, last_seq: 5 },
    }),
    /ACK floor exceeds snapshot last sequence/,
    "checkpoint cursors cannot escape their bound snapshot state",
  );

  const listener = createServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    listener.once("error", rejectListen);
    listener.listen(0, "127.0.0.1", resolveListen);
  });
  const endpoint = `nats://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  await assert.rejects(
    assertEndpointUnreachable(endpoint),
    /to have no listener/,
    "a live listener is authoritative even without a pidfile or NATS handshake",
  );
  await new Promise<void>((resolveClose, rejectClose) => listener.close((error) => error ? rejectClose(error) : resolveClose()));
  await assertEndpointUnreachable(endpoint);

  // A restore with no preserved cut to restore into refuses before the maintenance lock, and leaves
  // the folder as it found it, so a later `up` there finds no state to start from.
  const bare = join(root, "bare-folder");
  mkdirSync(bare);
  await assert.rejects(
    prepareRestore(bare, { restore: destination }),
    (error: unknown) => isCommandFailure(error) && error.outcome === "refused" && error.code === "LIFECYCLE_BLOCKED" && error.message.endsWith("found none") && (error.remedy ?? "").includes("start a stopped stack with `cotal up` first, then stop it with `cotal down --preserve-state`"),
    "a restore with no maintenance journal is a refusal that names the start a stopped stack needs before the preserve",
  );
  assert.equal(existsSync(join(bare, ".cotal")), false, "the refused restore created no .cotal state");

  // `backup create` refuses before any claim with a reason and a next step, and the refusal leaves no
  // maintenance state. A destination that already exists is a conflict, not a failed creation.
  const previousCwd = process.cwd(), previousHome = process.env.COTAL_HOME;
  const createRoot = join(root, "create-root");
  mkdirSync(join(createRoot, ".cotal"), { recursive: true });
  process.env.COTAL_HOME = join(root, "create-home");
  process.chdir(createRoot);
  try {
    await assert.rejects(
      backup({ positionals: ["create", join(root, "create-artifact")], values: {}, raw: [] }),
      (error: unknown) => isCommandFailure(error) && error.outcome === "refused" && error.code === "LIFECYCLE_BLOCKED" && error.message.includes("records none") && (error.remedy ?? "").includes("start the stack with `cotal up`, stop it with `cotal down --preserve-state`, then create the backup"),
      "a create with no preserved cut on a stopped stack says so and names the start before the preserve",
    );
    assert.equal(existsSync(join(createRoot, ".cotal", "maintenance")), false, "that refusal created no maintenance state");
    const preparedRoot = join(root, "prepared-restore-root");
    mkdirSync(join(preparedRoot, ".cotal"), { recursive: true });
    recordPreparedSpace({ space: "prepared-restore", root: realpathSync(preparedRoot), ts: new Date().toISOString() });
    process.chdir(preparedRoot);
    await assert.rejects(
      backup({ positionals: ["restore", destination], values: {}, raw: [] }),
      (error: unknown) => isCommandFailure(error) && error.outcome === "refused" && error.code === "LIFECYCLE_BLOCKED" && error.message === "restore requires stable ready maintenance state, found none" && error.remedy === "run `cotal space show` to inspect this prepared space. Its first `cotal up` uses the stack controller, which does not support preservation or restore in this release",
      "backup restore on a prepared controller root points to space show instead of down --preserve-state",
    );
    assert.equal(existsSync(join(preparedRoot, ".cotal", "maintenance")), false, "prepared-root restore refusal created no maintenance state");
    process.chdir(createRoot);
    const createStore = join(createRoot, ".cotal", "nats");
    mkdirSync(createStore, { recursive: true });
    const createLock = acquireMaintenanceLock(createRoot);
    const createResume = writeMaintenanceResumeDocument(createLock, { version: 1, inventory: { agents: [] }, launch: { runtime: "pty" } });
    beginMaintenanceCut(createLock, { attemptId: "cut-create", space: "create", mode: "open", sourcePath: createStore, resume: createResume, launch: { server: "nats://127.0.0.1:4222" } });
    releaseMaintenanceLock(createLock);
    const existingArtifact = join(root, "create-existing");
    mkdirSync(existingArtifact);
    await assert.rejects(
      backup({ positionals: ["create", existingArtifact], values: {}, raw: [] }),
      (error: unknown) => isCommandFailure(error) && error.outcome === "refused" && error.code === "CONFLICT" && error.message.includes("already exists"),
      "a create into an existing directory is a conflict refusal",
    );
    assert.equal(readMaintenanceJournal(createRoot)?.state, "cut-intent", "the conflict claimed nothing");
    // A destination in a folder another local account could write is refused before any claim, as
    // verify and restore would refuse the artifact there.
    if (process.platform !== "win32") {
      const exposedFolder = join(root, "create-exposed");
      mkdirSync(exposedFolder, { mode: 0o700 });
      chmodSync(exposedFolder, 0o707);
      const real = realpathSync(exposedFolder);
      await assert.rejects(
        backup({ positionals: ["create", join(exposedFolder, "artifact")], values: {}, raw: [] }),
        (error: unknown) => isCommandFailure(error) && error.code === "PERMISSION_DENIED"
          && error.message === `the backup destination is not protected against other local writers: ${real} is writable by every local account`
          && error.remedy === `chmod o-w ${real}`,
        "a create into a folder others can write refuses with the remedy verify would give",
      );
      assert.deepEqual(readdirSync(exposedFolder), [], "that refusal wrote nothing there");
      assert.equal(readMaintenanceJournal(createRoot)?.state, "cut-intent", "and claimed nothing");
      chmodSync(exposedFolder, 0o700);
    }
    await assert.rejects(
      backup({ positionals: ["create", join(root, "create-artifact")], values: {}, raw: [] }),
      (error: unknown) => isCommandFailure(error) && error.code === "LIFECYCLE_BLOCKED" && error.message.endsWith("maintenance state is cut-intent") && (error.target as { space?: string }).space === "create",
      "a create on an unfinished cut names its state and space",
    );
    const retryLock = acquireMaintenanceLock(createRoot);
    try {
      for (const [artifact, store, quote] of [
        [join(createRoot, "backup\u2019 destination"), undefined, "\u2019"],
        [join(createRoot, "backup destination"), join(createRoot, "store\u201C path"), "\u201C"],
      ] as const) {
        await assert.rejects(
          backup({ positionals: ["create", artifact], values: { json: true, ...(store ? { "store-dir": store } : {}) }, raw: [] }),
          (error: unknown) => isCommandFailure(error) && error.code === "LIFECYCLE_BLOCKED" &&
            (process.platform === "win32"
              ? error.remedy?.includes("rerun your original backup command from the same folder") === true && !error.remedy.includes(quote) && !error.remedy.includes("backup create")
              : error.remedy?.includes("`cotal backup create ") === true && error.remedy.includes(quote)),
          `a retry with ${quote} offers a command only when the shell preserves that path`,
        );
      }
    } finally { releaseMaintenanceLock(retryLock); }
    // A recover or cleanup refusal shows the id format and why it found nothing to act on.
    await assert.rejects(
      backup({ positionals: ["recover", "00000000-0000-4000-8000-000000000000"], values: {}, raw: [] }),
      (error: unknown) => isCommandFailure(error) && error.code === "USAGE_INVALID" && error.message.includes("restore-<uuid>") && (error.remedy ?? "").includes("cotal status"),
      "a recover given a bare uuid shows the restore-<uuid> form",
    );
    await assert.rejects(
      backup({ positionals: ["recover", "backup-00000000-0000-4000-8000-000000000000"], values: {}, raw: [] }),
      (error: unknown) => isCommandFailure(error) && error.code === "TARGET_NOT_FOUND" && error.message.includes("names that backup attempt"),
      "recover takes an interrupted create's backup-<uuid> and says when the root holds no such claim",
    );
    await assert.rejects(
      backup({ positionals: ["cleanup-fallback", "backup-00000000-0000-4000-8000-000000000000"], values: {}, raw: [] }),
      (error: unknown) => isCommandFailure(error) && error.code === "USAGE_INVALID" && error.message.includes("restore-<uuid>"),
      "cleanup-fallback takes only a restore attempt",
    );
    await assert.rejects(
      backup({ positionals: ["cleanup-fallback", "restore-00000000-0000-4000-8000-000000000000"], values: {}, raw: [] }),
      (error: unknown) => isCommandFailure(error) && error.code === "TARGET_NOT_FOUND" && (error.remedy ?? "").includes("original project folder"),
      "a cleanup-fallback on a root with no restore attempt says to check the project folder",
    );
    for (const [mode, attempt] of [["recover", "restore"], ["recover", "backup"], ["cleanup-fallback", "restore"]] as const) {
      await assert.rejects(
        backup({ positionals: [mode, `${attempt}-00000000-0000-4000-8000-000000000000`], values: { "dry-run": true, yes: true }, raw: [] }),
        (error: unknown) => isCommandFailure(error) && error.outcome === "refused" && error.code === "USAGE_INVALID"
          && error.remedy === "use --dry-run to review or --yes to apply",
        `${mode} refuses conflicting preview and confirmation before looking up a ${attempt} attempt`,
      );
    }
  } finally {
    process.chdir(previousCwd);
    if (previousHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previousHome;
  }

  // `clean store` and `clean all` refuse a root that holds a preserved cut. `backup recover` and
  // `cleanup-fallback` take no preserve- id, so the refusal names the step status shows for the cut.
  {
    const cleanRoot = join(root, "clean-root"), cleanStore = join(cleanRoot, ".cotal", "nats"), server = "nats://127.0.0.1:43247";
    mkdirSync(cleanStore, { recursive: true });
    const lock = acquireMaintenanceLock(cleanRoot);
    try {
      const inventory = { version: "cotal-manager-resume/v2", space: "clean", createdAt: new Date().toISOString(), agents: [] };
      const resume = writeMaintenanceResumeDocument(lock, { version: 1, inventory, launch: { runtime: "pty" } });
      beginMaintenanceCut(lock, { attemptId: "preserve-clean", space: "clean", mode: "open", sourcePath: cleanStore, resume, launch: { server } });
      const managerCommit = { operation: "commitPreservation" as const, attemptId: "preserve-clean", state: "preserved" as const };
      recordPreservationManagerCommit(lock, managerCommit);
      completeMaintenanceCut(lock, { attemptId: "preserve-clean", observedAt: new Date().toISOString(), managerCommit, stopped: { manager: true, broker: true, localProcesses: true }, listener: { endpoint: server, unreachable: true } });
    } finally { releaseMaintenanceLock(lock); }
    process.chdir(cleanRoot);
    try {
      for (const target of ["store", "all"])
        await assert.rejects(clean({ positionals: [target], values: { force: true }, raw: [] }), (error: unknown) =>
          isCommandFailure(error) && error.code === "LIFECYCLE_BLOCKED" && error.message === `clean ${target} is refused while this root holds maintenance attempt preserve-clean (state ready); nothing was removed`
            && / or resume with bare .*up`; once the root holds no maintenance state and its mesh is stopped, run .*clean (store|all) --force` again$/.test(error.remedy ?? ""),
        `clean ${target} on a preserved cut names the step status shows for it`);
      assert.ok(existsSync(cleanStore) && readMaintenanceJournal(cleanRoot)?.state === "ready", "the refused clean removed nothing and kept the cut");
      await checkUnidentifiedRestore(root, destination);
      if (process.geteuid && process.geteuid() !== 0) {
        await checkUnreadableRestore(realpathSync(cleanRoot), realpathSync(destination), snapshot.path);
        await checkUnreadableManifest(realpathSync(cleanRoot), realpathSync(destination));
        await checkDeniedRestoreFolder(realpathSync(cleanRoot), realpathSync(destination));
      }
      await checkUnreadableInventoryRestore(root, destination);
      checkLinkedInterruptedBackup(cleanRoot);
    } finally { process.chdir(previousCwd); }
  }

  // A preserved store is found where its journal recorded it, moved with its folder, or missing.
  {
    const before = join(root, "moved-before"), after = join(root, "moved-after");
    mkdirSync(join(before, ".cotal", "nats"), { recursive: true });
    const source = ensureStoreIdentity(join(before, ".cotal", "nats")), recordedRoot = realpathSync(before);
    assert.deepEqual(preservedSourceState(before, source), { state: "present" }, "a store at its recorded path is present");
    execFileSync("mv", [before, after]);
    const moved = preservedSourceState(after, source);
    assert.ok(moved.state === "moved" && moved.recordedRoot === recordedRoot && moved.store === realpathSync(join(after, ".cotal", "nats")), "a store that moved with its folder names the folder it was recorded in");
    if (moved.state === "moved") {
      const refusal = movedFolderRefusal(after, "demo", source.path, moved, "run `cotal up`");
      assert.ok(refusal.code === "CONFLICT" && refusal.message.includes(`moved from ${recordedRoot}`) && refusal.remedy === `move this folder back to ${recordedRoot}, then run \`cotal up\` there`, "the moved refusal names the old folder and the step that works there");
    }
    rmSync(join(after, ".cotal", "nats"), { recursive: true });
    mkdirSync(join(after, ".cotal", "nats"));
    ensureStoreIdentity(join(after, ".cotal", "nats"));
    assert.deepEqual(preservedSourceState(after, source), { state: "missing" }, "another store in the new folder is not the moved one");
  }

  console.log("backup CLI smoke: ok");
} finally {
  rmSync(root, { recursive: true, force: true });
}
emitSentinel({ passed: cells(), failed: 0 });
