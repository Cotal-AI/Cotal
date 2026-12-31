/** What restore, cleanup and `status` tell an operator about display label history, on a REAL broker with
 *  the REAL commands. The default run of backup-display-labels-live.smoke.ts starts each mode here in
 *  a process of its own. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { isReachable } from "@cotal-ai/core";
import { readMaintenanceJournal } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { jetstreamManager } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import type { BackupManifest } from "../../implementations/cli/src/lib/backup-artifact.js";

const worktree = resolve(import.meta.dirname, "../..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-label-wording-root-")));
const home = realpathSync(mkdtempSync(join(tmpdir(), "cotal-label-wording-home-")));
const configDir = join(home, "xdg");
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));
Object.assign(env, { COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" });
const space = "label_backup";
const name = `KV_cotal_display_labels_${space}`;
const subject = `$KV.cotal_display_labels_${space}.channel.team.ops`;
const server = `nats://127.0.0.1:${await freePort()}`;
const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
const bodies = ['{"version":1,"labels":["before"]}', '{"version":2,"labels":["edited"]}', '{"version":3,"labels":[]}'];
const RELEASES = ["0.198.0", "0.199.1"];
let cells = 0;
const pass = (label: string) => { cells++; console.log(`  ✓ ${label}`); };

function invoke(args: string[], preload?: string, binary?: string) {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  const command = binary ?? process.execPath;
  const prefix = binary ? [] : [...(preload ? ["--require", preload] : []), join(worktree, "bin/dist/cotal.js")];
  return spawnSync(command, [...prefix, ...args], options);
}
const text = (result: ReturnType<typeof invoke>) => `${result.stdout}${result.stderr}`;
function must(...args: string[]): string {
  const result = invoke(args);
  assert.equal(result.status, 0, `${args.slice(0, 2).join(" ")}\n${text(result)}`);
  return result.stdout;
}
const stop = () => must("down", "--preserve-state");
const manifestAt = (path: string): BackupManifest => JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"));
const rawJournal = () => JSON.parse(readFileSync(journalPath, "utf8")) as { version: number; launch: Record<string, unknown> };

async function broker<T>(fn: (manager: Awaited<ReturnType<typeof jetstreamManager>>, nc: Awaited<ReturnType<typeof connect>>) => Promise<T>): Promise<T> {
  const nc = await connect({ servers: server, reconnect: false });
  try { return await fn(await jetstreamManager(nc), nc); }
  finally { await nc.close(); }
}

async function seed(rows: boolean): Promise<void> {
  await broker(async (manager, nc) => {
    const { displayLabelStreamConfig } = await import("@cotal-ai/core");
    await manager.streams.add(displayLabelStreamConfig(space));
    if (rows) {
      const { jetstream } = await import("@nats-io/jetstream");
      for (const body of bodies) await jetstream(nc).publish(subject, Buffer.from(body));
    }
  });
}

let artifacts = 0;
function backup(label: string): string {
  const path = join(root, `${label}-${++artifacts}`);
  must("backup", "create", path, "--json");
  return path;
}

/** A stopped open space with channel settings and a backup of it that holds no display labels. */
function absentArtifact(): string {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  must("channel", "set", "team.ops", "--desc", "settings survive", "--space", space);
  stop();
  return backup("absent");
}

/** The next restore is the later copy of that artifact, so it is not a restore over a newer cut. */
function laterThanCut(artifact: string, skew = 1_000): void {
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const manifest = manifestAt(artifact);
  manifest.createdAt = new Date(Date.parse(ready.cut.intentAt) + skew).toISOString();
  writeFileSync(join(artifact, "manifest.json"), JSON.stringify(manifest));
}

function corruptPreviousLabels(): void {
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  const metadata = join(ready.source.path, "jetstream", "$G", "streams", name, "meta.sum");
  const bytes = readFileSync(metadata);
  bytes[0] = bytes[0] === 48 ? 49 : 48;
  writeFileSync(metadata, bytes);
}

function active() {
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "active");
  return journal;
}

function retire(): void {
  must("backup", "cleanup-fallback", active().restore.attemptId, "--yes", "--discard-history");
}

type Warning = { code: string; message: string; target?: { previousStore?: string } };
const warningsOf = (output: string) => (JSON.parse(output) as { warnings?: Warning[] }).warnings ?? [];
const codesOf = (output: string) => warningsOf(output).map(({ code }) => code);

/** A restore whose label stream cannot be read in the store it replaces, or that finds the same rows it brings back. */
type Previous = "uninspectable" | "identical" | "rows";

async function restoreOver(previous: Previous, flags: string[], format: "--json" | "--plain", skew = 1_000): Promise<{ output: string; attempt: string; store: string }> {
  const absent = absentArtifact();
  must("up", "--detach");
  await seed(true);
  stop();
  const artifact = previous === "identical" ? backup("full-labels") : absent;
  laterThanCut(artifact, skew);
  if (previous === "uninspectable") corruptPreviousLabels();
  const result = invoke(["backup", "restore", artifact, ...flags, format]);
  assert.equal(result.status, 0, text(result));
  const journal = active();
  return { output: format === "--json" ? result.stdout : text(result), attempt: journal.restore.attemptId, store: journal.restore.previousSource!.identity.path };
}

function assertOnlyMayHold(place: string, output: string): void {
  assert.doesNotMatch(output, /(?:holds|removes|held) the only copy of (?:the )?(?:possible )?display label history/, `${place} states label history as certain:\n${output}`);
  assert.doesNotMatch(output, /the only copy of the possible display label history/, `${place} still says possible display label history:\n${output}`);
  assert.match(output, /may (?:hold|remove) the only copy of any display label history|any display label history, of which the previous store may hold the only copy/, `${place} lacks the may-hold sentence:\n${output}`);
}

const manifestYaml = `apiVersion: cotal/v1\nkind: Mesh\nspace: ${space}\nbroker:\n  servers: ${server}\n  auth: false\nchannels:\n  general:\n    subscribe: []\n`;

/** Every place that names what the retained store holds, with the labels' part not proved. */
async function wordingPlaces(previous: Previous): Promise<void> {
  const restored = await restoreOver(previous, [], "--json");
  const report = JSON.parse(restored.output) as { result: { previousStore: string } };
  assert.equal(report.result.previousStore, restored.store);
  const receipt = warningsOf(restored.output).find(({ target }) => target?.previousStore === restored.store);
  assert.ok(receipt, restored.output);
  assertOnlyMayHold("receipt", receipt.message);
  const preview = invoke(["backup", "cleanup-fallback", restored.attempt, "--dry-run", "--plain"]);
  assertOnlyMayHold("cleanup preview", text(preview));
  const refused = invoke(["backup", "cleanup-fallback", restored.attempt, "--yes", "--json"]);
  assert.notEqual(refused.status, 0);
  assertOnlyMayHold("cleanup refusal", text(refused));
  const clean = invoke(["clean", "restore-fallback", "--attempt", restored.attempt, "--force"]);
  assert.notEqual(clean.status, 0, text(clean));
  assertOnlyMayHold("clean restore-fallback refusal", text(clean));
  assert.ok(existsSync(restored.store), "the refusals kept the previous store");
  assertOnlyMayHold("status next step", text(invoke(["status", "--space", space])));
  writeFileSync(join(root, "cotal.yaml"), manifestYaml);
  const running = invoke(["up", "-f", "cotal.yaml"]);
  assert.equal(running.status, 2, text(running));
  assertOnlyMayHold("up -f retire hint", text(running).replace(/\s+/g, " "));
  pass(`a previous store whose labels are ${previous === "identical" ? "non-empty and identical to the restored ones" : "uninspectable"} is said to MAY hold label history in the receipt, preview, both refusals, status and the retire hint`);
  retire();
  stop();
}

async function discardWording(known: boolean): Promise<void> {
  if (!known) {
    const labelsOnly = await restoreOver("identical", [], "--json");
    const done = JSON.parse(must("backup", "cleanup-fallback", labelsOnly.attempt, "--yes", "--discard-history", "--json")) as { result: Record<string, unknown>; warnings?: Warning[] };
    assert.equal("historyDiscarded" in done.result, false, `historyDiscarded says ${String(done.result.historyDiscarded)} though no history was proved: ${JSON.stringify(done.result)}`);
    assert.deepEqual((done.warnings ?? []).map(({ code }) => code), ["DISPLAY_LABEL_HISTORY_DISCARDED_UNPROVED"]);
    assert.equal(existsSync(labelsOnly.store), false);
    pass("a cleanup that discards a store whose label history was not proved leaves historyDiscarded out and warns");
    return;
  }
  const mixed = await restoreOver("uninspectable", ["--only", "registry"], "--json");
  const plain = invoke(["backup", "cleanup-fallback", mixed.attempt, "--yes", "--discard-history", "--plain"]);
  assert.equal(plain.status, 0, text(plain));
  const output = text(plain).replace(/\s+/g, " ");
  assert.match(output, /That store held the only copy of the chat and DM history and workflow runs the restore left out, and may have held the only copy of any display label history\. It was deleted\./);
  pass("a cleanup that discards a store with known and unproved history says which part is known");
}

async function warningCodes(newer: boolean, format: "--json" | "--plain"): Promise<void> {
  const [label, flags, skew, first] = newer ? ["newer cut", [], -60_000, "NEWER_HISTORY_NOT_RESTORED"] as const : ["registry", ["--only", "registry"], 1_000, "HISTORY_NOT_RESTORED"] as const;
  const restored = await restoreOver("uninspectable", [...flags], format, skew);
  if (format === "--json") {
    const codes = codesOf(restored.output);
    assert.ok(codes.includes(first), `${label}: ${codes}`);
    assert.ok(codes.includes("DISPLAY_LABEL_HISTORY_NOT_RESTORED"), `${label} restore carries no DISPLAY_LABEL_HISTORY_NOT_RESTORED beside ${first}: ${codes}`);
    const own = warningsOf(restored.output).find(({ code }) => code === "DISPLAY_LABEL_HISTORY_NOT_RESTORED")!;
    assert.equal(own.target?.previousStore, restored.store);
  } else assert.match(restored.output.replace(/\s+/g, " "), /Display label history in the previous store at .* was not restored/, `${label}: the human receipt does not say label history was not restored\n${restored.output}`);
  pass(`a ${label} restore over a previous store with uninspectable labels carries ${first} and DISPLAY_LABEL_HISTORY_NOT_RESTORED in the ${format === "--json" ? "JSON" : "human receipt"}`);
  retire();
  stop();
}

/** The artifact as a release made before full backups held workflow runs: no runs, no records, no labels. */
function noRunsArtifact(absent: string): string {
  const copy = join(root, "no-runs-artifact");
  cpSync(absent, copy, { recursive: true });
  const manifest = manifestAt(copy);
  delete manifest.displayLabels;
  delete manifest.sourceCutAt;
  delete manifest.displayLabelCutAt;
  manifest.format = "cotal-space-backup/v1";
  const expected = new Set([`KV_cotal_channels_${space}`, `CHAT_${space}`, `DM_${space}`, `TASK_${space}`, `INBOX_${space}`, `DLV_${space}`, `KV_cotal_acl_${space}`, `KV_cotal_members_${space}`]);
  for (const file of manifest.files) if (file.stream && !expected.has(file.stream)) rmSync(join(copy, file.path));
  manifest.streams = manifest.streams.filter((entry) => expected.has(entry.stream));
  manifest.files = manifest.files.filter((entry) => !entry.stream || expected.has(entry.stream));
  writeFileSync(join(copy, "manifest.json"), JSON.stringify(manifest));
  return copy;
}

/** What the previous store holds: label rows nobody can read, none at all, or rows that were inspected. */
type Labels = "unreadable" | "empty" | "rows";

/** A restore over a stopped store, and the warning codes `backup restore --json` printed, in order. */
async function restoredCodes(variant: { artifact: "full" | "no-runs"; labels: Labels; accounts?: boolean; flags?: string[]; skew?: number }): Promise<{ codes: string[]; attempt: string; store: string }> {
  const absent = absentArtifact();
  must("up", "--detach");
  await seed(variant.labels === "rows" || variant.labels === "unreadable");
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  if (variant.accounts) mkdirSync(join(ready.source.path, "jetstream", "ACOTHER", "streams", "KV_other"), { recursive: true });
  const artifact = variant.artifact === "no-runs" ? noRunsArtifact(absent) : absent;
  laterThanCut(artifact, variant.skew);
  if (variant.labels === "unreadable") corruptPreviousLabels();
  const result = invoke(["backup", "restore", artifact, ...(variant.flags ?? []), "--json"]);
  assert.equal(result.status, 0, text(result));
  const journal = active();
  return { codes: codesOf(result.stdout), attempt: journal.restore.attemptId, store: journal.restore.previousSource!.identity.path };
}

const MAIN_CODES: Record<string, [Parameters<typeof restoredCodes>[0], string[]]> = {
  "--no-runs": [{ artifact: "no-runs", labels: "unreadable" }, ["AGENT_READINESS_NOT_CHECKED", "RUNS_NOT_RESTORED", "DISPLAY_LABEL_HISTORY_NOT_RESTORED"]],
  "--accounts": [{ artifact: "full", labels: "unreadable", accounts: true }, ["AGENT_READINESS_NOT_CHECKED", "OTHER_ACCOUNTS_NOT_RESTORED", "DISPLAY_LABEL_HISTORY_NOT_RESTORED"]],
  "--registry": [{ artifact: "full", labels: "unreadable", flags: ["--only", "registry"] }, ["HISTORY_NOT_RESTORED", "DISPLAY_LABEL_HISTORY_NOT_RESTORED"]],
  "--newer-cut": [{ artifact: "full", labels: "unreadable", skew: -60_000 }, ["AGENT_READINESS_NOT_CHECKED", "NEWER_HISTORY_NOT_RESTORED", "DISPLAY_LABEL_HISTORY_NOT_RESTORED"]],
  "--labels-only": [{ artifact: "full", labels: "unreadable" }, ["AGENT_READINESS_NOT_CHECKED", "DISPLAY_LABEL_HISTORY_NOT_RESTORED"]],
  "--no-labels": [{ artifact: "no-runs", labels: "empty" }, ["AGENT_READINESS_NOT_CHECKED", "RUNS_NOT_RESTORED"]],
};

/** The codes of one restore, compared as the whole ordered list. Main picks the first code of a restore that
 *  left something out; label history that may be left out is a code beside it. */
async function mainCodes(flag: string): Promise<void> {
  const [variant, expected] = MAIN_CODES[flag]!;
  const { codes } = await restoredCodes(variant);
  console.log(`  · ${flag}: ${JSON.stringify(codes)}`);
  assert.deepEqual(codes, expected, `${flag}: the codes of the restore`);
  pass(`the warning codes of a restore (${flag.slice(2)}) are ${expected.join(", ")}`);
  retire();
  stop();
}

/** A restore that brought no label history back over a store whose label stream was inspected and holds rows:
 *  the journal records that the stream was written to, so every sentence says that and that it may hold the only copy. */
async function knownHolds(registry: boolean): Promise<void> {
  const restored = await restoreOver(registry ? "identical" : "rows", registry ? ["--only", "registry"] : [], "--json");
  const known = /(?:has|removes) a display label stream that was written to and may hold the only copy of its display label history|the previous store's display label stream, which was written to and may hold the only copy of its display label history/;
  const overstated = /(?:holds|removes) the only copy of (?:the )?display label history|display label history, of which the previous store holds the only copy/;
  const failures: string[] = [];
  const say = (place: string, output: string) => {
    console.log(`  · ${place}: ${output.replace(/\s+/g, " ").slice(0, 900)}`);
    const flat = output.replace(/\s+/g, " ");
    if (/may (?:hold|remove|have held) the only copy of any display label history/.test(output) || overstated.test(flat) || !known.test(flat)) failures.push(place);
  };
  const receipt = warningsOf(restored.output).find(({ target }) => target?.previousStore === restored.store);
  assert.ok(receipt, restored.output);
  say("receipt (--json)", receipt.message);
  const preview = invoke(["backup", "cleanup-fallback", restored.attempt, "--dry-run", "--plain"]);
  say("cleanup preview", text(preview));
  const refused = invoke(["backup", "cleanup-fallback", restored.attempt, "--yes", "--json"]);
  assert.notEqual(refused.status, 0);
  say("cleanup refusal", text(refused));
  const clean = invoke(["clean", "restore-fallback", "--attempt", restored.attempt, "--force"]);
  assert.notEqual(clean.status, 0, text(clean));
  say("clean restore-fallback refusal", text(clean));
  if (!registry) for (const [place, result] of [["cleanup refusal", refused], ["clean restore-fallback refusal", clean]] as const)
    assert.ok(text(result).replace(/\s+/g, " ").includes("did not restore display labels and the previous store's display label stream was written to"), `${place} says what was seen, not that it holds rows:\n${text(result)}`);
  say("status next step", text(invoke(["status", "--space", space])));
  const discarded = invoke(["backup", "cleanup-fallback", restored.attempt, "--yes", "--discard-history", "--json"]);
  assert.equal(discarded.status, 0, text(discarded));
  const done = JSON.parse(discarded.stdout) as { result: { historyDiscarded?: boolean }; warnings?: Warning[] };
  console.log(`  · --discard-history --json: historyDiscarded ${JSON.stringify(done.result.historyDiscarded)}, warnings ${JSON.stringify((done.warnings ?? []).map(({ code }) => code))}`);
  if (done.result.historyDiscarded !== true) failures.push("historyDiscarded is not true");
  if ((done.warnings ?? []).length) failures.push(`warnings ${JSON.stringify((done.warnings ?? []).map(({ code }) => code))}`);
  assert.deepEqual(failures, [], "these say may, or leave out what the journal records");
  pass(`a ${registry ? "registry" : "full"} restore that brought no labels back over inspected rows says the label stream was written to and may hold the only copy in every sentence`);
  stop();
}

/** Interrupt a restore at its commit intent as an earlier release would have left it: no label cut recorded. */
async function interruptedEarlierRelease(artifact: string): Promise<void> {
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
  const interrupted = invoke(["up", "--restore", artifact, "--detach"], preload);
  assert.equal(interrupted.status, 143, text(interrupted));
  const intent = readMaintenanceJournal(root);
  assert.ok(intent?.state === "commit-intent");
  const labelDir = join(intent.restore.target.path, "jetstream", "$G", "streams", name);
  rmSync(labelDir, { recursive: true, force: true });
  const launch = { ...intent.launch };
  for (const key of ["displayLabelCut", "displayLabelState", "previousLabelsEmpty"]) delete launch[key];
  writeFileSync(journalPath, JSON.stringify({ ...intent, launch }));
  assert.equal(await isReachable(server), false);
}

async function earlierReleaseCleanup(): Promise<void> {
  const absent = absentArtifact();
  await interruptedEarlierRelease(absent);
  must("up");
  const attempt = active().restore.attemptId;
  const previous = active().restore.previousSource!.identity.path;
  const preview = JSON.parse(must("backup", "cleanup-fallback", attempt, "--dry-run", "--json")) as { warnings?: Warning[] };
  assert.deepEqual((preview.warnings ?? []).map(({ code }) => code), [], "cleanup after a recovered earlier-release restore asks for consent main does not ask for");
  must("backup", "cleanup-fallback", attempt, "--yes", "--json");
  assert.equal(existsSync(previous), false);
  pass("cleanup-fallback after a recovered earlier-release restore needs no --discard-history, as on main");
  stop();
  laterThanCut(absent);
  await interruptedEarlierRelease(absent);
  must("up");
  const second = active();
  must("clean", "restore-fallback", "--attempt", second.restore.attemptId, "--force");
  assert.equal(existsSync(second.restore.previousSource!.identity.path), false);
  pass("clean restore-fallback after a recovered earlier-release restore needs no --discard-history, as on main");
}

/** The journal is replaced by a valid other one after the label stream was sealed and before the seal is recorded. */
async function sealedJournalReplaced(change: "attempt" | "revision"): Promise<void> {
  const absent = absentArtifact();
  await interruptedEarlierRelease(absent);
  const replaced = join(root, "replaced-journal.json");
  const edit = change === "attempt" ? "state.restore.attemptId = 'restore-another-attempt';" : "state.revision += 1;";
  const preload = join(root, "replace-before-seal-record.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const read = fs.readFileSync;
    let done = false;
    fs.readFileSync = function (path, ...rest) {
      if (!done && path === ${JSON.stringify(journalPath)} && new Error().stack.includes('recordEarlierReleaseLabelSeal')) {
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
  const result = invoke(["up"], preload);
  assert.ok(existsSync(replaced), `the seal was never about to be recorded\n${text(result)}`);
  assert.notEqual(result.status, 0, text(result));
  assert.match(text(result), /no longer holds the restore attempt, revision and target that the display label seal was made for/);
  assert.equal(readFileSync(journalPath, "utf8"), readFileSync(replaced, "utf8"), "the journal that replaced the attempt was rewritten");
  assert.equal(rawJournal().launch.displayLabelCut, undefined);
  pass(`the label seal is not recorded over a journal whose ${change} changed after the seal was made`);
}

/** A restore whose active journal is edited the moment it turns active. The real one is put back afterwards. */
function restoreEditingJournal(artifact: string, flags: string[], edit: string, format: "--json" | "--plain" = "--json"): string {
  const copy = join(root, "active-journal.original");
  const preload = join(root, "edit-journal.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to !== ${JSON.stringify(journalPath)}) return;
      const state = JSON.parse(fs.readFileSync(to, 'utf8'));
      if (state.state !== 'active') return;
      fs.copyFileSync(to, ${JSON.stringify(copy)});
      ${edit}
      fs.writeFileSync(to, JSON.stringify(state));
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const result = invoke(["backup", "restore", artifact, ...flags, format], preload);
  assert.ok(existsSync(copy), "the real activation writes its active journal before the edit");
  renameSync(copy, journalPath);
  assert.equal(result.status, 0, text(result));
  return format === "--json" ? result.stdout : text(result);
}

async function labelBackup(): Promise<string> {
  absentArtifact();
  must("up", "--detach");
  await seed(true);
  stop();
  return backup("full-labels");
}

async function receiptReader(variant: "noncanonical" | "dropped-stream" | "state-on-empty"): Promise<void> {
  const edits = {
    noncanonical: ["state.launch.displayLabelCut = '2026-01-01';", true],
    "dropped-stream": [`state.launch.restoredStreams = state.launch.restoredStreams.filter((stream) => stream !== ${JSON.stringify(name)});`, true],
    "state-on-empty": ["state.launch.displayLabelState = { messages: 3 };", false],
  } as const;
  const [edit, withLabels] = edits[variant];
  const artifact = withLabels ? await labelBackup() : absentArtifact();
  const report = JSON.parse(restoreEditingJournal(artifact, [], edit)) as { result: { displayLabels?: unknown }; warnings: Warning[] };
  assert.ok(report.warnings.some(({ code }) => code === "DISPLAY_LABEL_RECEIPT_UNAVAILABLE"), `a ${variant} journal got a determined receipt: ${JSON.stringify(report.result.displayLabels)}`);
  assert.equal(report.result.displayLabels, undefined);
  pass(`a journal with a ${variant} label record makes the receipt unavailable`);
  retire();
  stop();
}

async function wordsAndLists(variant: "invalid-cut" | "earlier-release"): Promise<void> {
  const edit = variant === "invalid-cut" ? "state.launch.displayLabelCut = 'not a recorded cut';" : "delete state.launch.displayLabelCut; delete state.launch.displayLabelState;";
  const artifact = await labelBackup();
  const listed = JSON.parse(restoreEditingJournal(artifact, [], edit)) as { result: { restored: string[]; recreatedEmpty: string[] } };
  assert.ok(listed.result.restored.includes(name), "the JSON lists the label stream as restored");
  retire();
  stop();
  const human = restoreEditingJournal(artifact, [], edit, "--plain");
  const row = human.split("\n").find((line) => /^\s*Restored\b/.test(line)) ?? "";
  assert.match(row, /display labels/, `the Restored row leaves out the label stream the JSON lists: ${row}`);
  pass(`a restore with ${variant === "invalid-cut" ? "an unreadable" : "no"} label receipt names the label stream in the words as the list does`);
  retire();
  stop();
}

async function installRelease(version: string): Promise<string> {
  const prefix = mkdtempSync(join(tmpdir(), "cotal-released-"));
  const install = spawnSync("npm", ["install", "--prefix", prefix, `cotal-ai@${version}`, "--no-audit", "--no-fund"], { encoding: "utf8", timeout: 300_000 });
  assert.equal(install.status, 0, `${install.stdout}${install.stderr}`);
  const binary = join(prefix, "node_modules", ".bin", "cotal");
  assert.ok(existsSync(binary));
  return binary;
}

/** What the earlier release printed, with the parts that differ per run matched by their fixed part: the root
 *  folder is `<root>`, a restore attempt id `<id>` and a journal revision number `<rev>`. */
type Printed = { status: number | null; stdout: string; stderr: string };
const LABEL_CLEANUP_REFUSED: Printed = { status: 2, stdout: "{\"schemaVersion\":1,\"command\":\"backup cleanup-fallback\",\"target\":{\"root\":\"<root>\",\"attemptId\":\"<id>\"},\"outcome\":\"refused\",\"completeness\":\"not-checked\",\"result\":null,\"warnings\":[],\"error\":{\"code\":\"LIFECYCLE_BLOCKED\",\"message\":\"the local root has no safely readable single-space maintenance record; no recovery or cleanup was attempted\"}}\n", stderr: "" };
const LABEL_CLEAN_REFUSED: Printed = { status: 1, stdout: "", stderr: "✗ unsupported maintenance journal version\n" };
const ORDINARY_REFUSED: Printed = { status: 1, stdout: "{\"schemaVersion\":1,\"command\":\"backup cleanup-fallback\",\"target\":{\"root\":\"<root>\",\"space\":\"label_backup\",\"attemptId\":\"<id>\",\"revision\":<rev>},\"outcome\":\"refused\",\"completeness\":\"not-checked\",\"result\":null,\"warnings\":[],\"error\":{\"code\":\"USAGE_INVALID\",\"message\":\"this restore was registry-only, so the previous store at <root>/.cotal/.cotal-restore-fallback-<id> holds the only copy of the chat and DM history and workflow runs it left out, and cleanup deletes it only with --discard-history; nothing was deleted\",\"remedy\":\"keep that store, or delete it and the chat and DM history and workflow runs it holds with `cotal backup cleanup-fallback <id> --yes --discard-history`\"}}\n", stderr: "" };
const V4_INSPECT_REFUSED: Printed = { status: 1, stdout: "{\"schemaVersion\":1,\"command\":\"backup inspect\",\"target\":{\"directory\":\"<root>/absent-1\",\"file\":\"manifest.json\",\"fault\":\"manifest-invalid\"},\"outcome\":\"refused\",\"completeness\":\"not-checked\",\"result\":null,\"warnings\":[],\"error\":{\"code\":\"SCHEMA_INVALID\",\"message\":\"backup artifact manifest.json is not a valid cotal-space-backup manifest: it names an unsupported format; no file content or other manifest value was printed\",\"remedy\":\"this copy cannot be restored as it is: verify another copy of the same artifact, or create a new backup from a stopped preserved cut; this command did not restore, start a broker or write a staging directory\"}}\n", stderr: "" };
const NO_REASON_CLEANED: Printed = { status: 0, stdout: "{\"schemaVersion\":1,\"command\":\"backup cleanup-fallback\",\"target\":{\"root\":\"<root>\",\"space\":\"label_backup\",\"attemptId\":\"<id>\",\"revision\":<rev>},\"outcome\":\"ok\",\"completeness\":\"complete\",\"result\":{\"kind\":\"backup-fallback-cleaned\",\"operation\":\"cleanup-fallback\",\"root\":\"<root>\",\"space\":\"label_backup\",\"attemptId\":\"<id>\",\"state\":\"completed-restore-journal-retired\",\"preservedSource\":\"<root>/.cotal/nats\",\"activeTarget\":\"<root>/.cotal/nats\",\"restoreMethod\":\"same-path\",\"historyDiscarded\":false,\"originalRevision\":<rev>,\"processSignals\":false},\"warnings\":[]}\n", stderr: "" };
function printed(result: ReturnType<typeof invoke>): Printed {
  const fixed = (output: string) => output.replaceAll(root, "<root>").replace(/restore-[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>").replace(/([rR]evision":)\d+/g, "$1<rev>");
  return { status: result.status, stdout: fixed(result.stdout), stderr: fixed(result.stderr) };
}

function asserted(version: string, label: string, result: ReturnType<typeof invoke>, expected: Printed): void {
  const got = printed(result);
  console.log(`  ${version} ${label}: exit ${got.status}\n${JSON.stringify({ stdout: got.stdout, stderr: got.stderr })}`);
  assert.deepEqual(got, expected, `${version} ${label} printed something else`);
}

/** Each earlier release's own commands over journals this release wrote. */
async function downgrade(): Promise<void> {
  const released = new Map<string, string>();
  for (const version of RELEASES) released.set(version, await installRelease(version));
  const absent = absentArtifact();
  must("up", "--detach");
  await seed(true);
  stop();
  laterThanCut(absent);
  corruptPreviousLabels();
  const labels = JSON.parse(must("backup", "restore", absent, "--json")) as { result: { attemptId: string; previousStore: string } };
  const before = readFileSync(journalPath, "utf8");
  assert.equal(rawJournal().version, 2, "a journal that keeps a previous store only for its label history is not version 1");
  const cleanups: [string[], Printed][] = [
    [["backup", "cleanup-fallback", labels.result.attemptId, "--yes", "--json"], LABEL_CLEANUP_REFUSED],
    [["clean", "restore-fallback", "--attempt", labels.result.attemptId, "--force"], LABEL_CLEAN_REFUSED],
  ];
  for (const [version, binary] of released) {
    for (const [args, expected] of cleanups) {
      asserted(version, args.slice(0, 2).join(" "), invoke(args, undefined, binary), expected);
      assert.ok(existsSync(labels.result.previousStore), `${version} removed the previous store`);
      assert.equal(readFileSync(journalPath, "utf8"), before);
    }
    pass(`${version} refuses both cleanup commands on a journal that keeps a store only for its label history, and keeps the store`);
  }
  retire();
  stop();

  const registry = JSON.parse(must("backup", "restore", absent, "--only", "registry", "--json")) as { result: { attemptId: string; previousStore: string } };
  assert.equal(rawJournal().version, 1, "a journal with an ordinary reason keeps version 1");
  for (const [version, binary] of released) {
    asserted(version, "ordinary reason", invoke(["backup", "cleanup-fallback", registry.result.attemptId, "--yes", "--json"], undefined, binary), ORDINARY_REFUSED);
    assert.ok(existsSync(registry.result.previousStore));
    pass(`a journal with an ordinary reason keeps version 1 and ${version} refuses it for that reason`);
  }
  retire();
  stop();

  for (const [version, binary] of released) {
    must("up", "--detach");
    stop();
    laterThanCut(absent);
    const empty = JSON.parse(must("backup", "restore", absent, "--json")) as { result: { attemptId: string; previousStore: string } };
    assert.equal(rawJournal().version, 1);
    asserted(version, "no reason", invoke(["backup", "cleanup-fallback", empty.result.attemptId, "--yes", "--json"], undefined, binary), NO_REASON_CLEANED);
    assert.equal(existsSync(empty.result.previousStore), false);
    pass(`a journal with no reason keeps version 1 and ${version} cleans it as before`);
    stop();
  }

  const manifestPath = join(absent, "manifest.json");
  const manifestBytes = readFileSync(manifestPath, "utf8");
  assert.equal((JSON.parse(manifestBytes) as { format: string }).format, "cotal-space-backup/v4", "this release wrote a format v4 artifact");
  const own = invoke(["backup", "inspect", absent, "--json"]);
  assert.equal(own.status, 0, `this release reads its own artifact: ${text(own)}`);
  for (const [version, binary] of released) {
    asserted(version, "backup inspect of a v4 artifact", invoke(["backup", "inspect", absent, "--json"], undefined, binary), V4_INSPECT_REFUSED);
    assert.equal(readFileSync(manifestPath, "utf8"), manifestBytes, `${version} changed the manifest`);
    pass(`${version} refuses a format v4 backup in the words the upgrade note quotes, and leaves the artifact as it was`);
  }
}

try {
  const mode = (flag: string) => process.argv.includes(flag);
  if (mode("--warning-codes-only")) { await warningCodes(mode("--newer-cut"), mode("--plain") ? "--plain" : "--json"); assert.equal(cells, 1); }
  else if (mode("--only-copy-wording-only")) { await wordingPlaces(mode("--identical") ? "identical" : "uninspectable"); assert.equal(cells, 1); }
  else if (mode("--discard-wording-only")) { await discardWording(mode("--registry")); assert.equal(cells, 1); }
  else if (mode("--earlier-cleanup-only")) { await earlierReleaseCleanup(); assert.equal(cells, 2); }
  else if (mode("--seal-journal-only")) { await sealedJournalReplaced(mode("--revision") ? "revision" : "attempt"); assert.equal(cells, 1); }
  else if (mode("--downgrade-only")) { await downgrade(); assert.equal(cells, 4 * RELEASES.length); }
  else if (mode("--receipt-reader-only")) { await receiptReader(mode("--dropped-stream") ? "dropped-stream" : mode("--state-on-empty") ? "state-on-empty" : "noncanonical"); assert.equal(cells, 1); }
  else if (mode("--words-lists-only")) { await wordsAndLists(mode("--earlier-release") ? "earlier-release" : "invalid-cut"); assert.equal(cells, 1); }
  else if (Object.keys(MAIN_CODES).some(mode) && mode("--main-codes-only")) { await mainCodes(Object.keys(MAIN_CODES).find(mode)!); assert.equal(cells, 1); }
  else if (mode("--known-only")) { await knownHolds(mode("--registry")); assert.equal(cells, 1); }
  else throw new Error("name one focused mode");
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=0`);
} finally {
  invoke(["down", "--yes"]);
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
