/** A way out of a refused display label recovery: the two states in which `cotal up` refuses over the label
 *  storage of a restore and no other command used to get an operator out. REAL broker, REAL CLI. */
import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { displayLabelStreamConfig } from "@cotal-ai/core";
import { acquireMaintenanceLock, readMaintenanceJournal, releaseMaintenanceLock } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, freePort, recordSmokeSandbox } from "@cotal-ai/smoke-kit";
import { jetstream, jetstreamManager, type StreamConfig } from "@nats-io/jetstream";
import { connect } from "@nats-io/transport-node";
import { infrastructureMaintenancePermissions } from "../../implementations/cli/src/lib/isolated-broker.js";
import { BASE_RECOVER } from "./backup-display-labels-wayout-base.js";

const worktree = resolve(import.meta.dirname, "../..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-label-wayout-root-")));
const home = realpathSync(mkdtempSync(join(tmpdir(), "cotal-label-wayout-home-")));
const sandbox = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: join(home, "xdg") });
const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("COTAL_")));
Object.assign(env, { COTAL_HOME: home, XDG_CONFIG_HOME: join(home, "xdg"), COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" });
const space = "label_wayout";
const name = `KV_cotal_display_labels_${space}`;
const rowSubject = `$KV.cotal_display_labels_${space}.channel.team.ops`;
const server = `nats://127.0.0.1:${await freePort()}`;
const journalPath = join(root, ".cotal", "maintenance", "v1", "journal.json");
let cells = 0;
const pass = (label: string) => { cells++; console.log(`  ✓ ${label}`); };

type Journal = NonNullable<ReturnType<typeof readMaintenanceJournal>>;
type Run = SpawnSyncReturns<string>;

function invoke(args: string[], extra: Record<string, string> = {}, preload?: string): Run {
  const options = { cwd: root, env: { ...env, ...extra }, encoding: "utf8" as const, timeout: 120_000 };
  assertSmokeSandboxDown(sandbox, args, options);
  return spawnSync(process.execPath, [...(preload ? ["--require", preload] : []), join(worktree, "bin/dist/cotal.js"), ...args], options);
}
const output = (result: Run) => `${result.stdout}${result.stderr}`;
function must(...args: string[]): string {
  const result = invoke(args);
  assert.equal(result.status, 0, `${args.slice(0, 2).join(" ")}\n${output(result)}`);
  return result.stdout;
}
const stop = () => must("down", "--preserve-state");

/** Runs a command, prints what it said and how it ended, and returns it. */
function transcript(args: string[], extra: Record<string, string> = {}): Run {
  const result = invoke(args, extra);
  console.log(`$ cotal ${args.join(" ")}\n  exit ${result.status}\n${output(result).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
  return result;
}

async function broker<T>(fn: (manager: Awaited<ReturnType<typeof jetstreamManager>>, nc: Awaited<ReturnType<typeof connect>>) => Promise<T>): Promise<T> {
  const nc = await connect({ servers: server, reconnect: false });
  try { return await fn(await jetstreamManager(nc), nc); } finally { await nc.close(); }
}

function absentArtifact(): string {
  must("up", "--detach", "--open", "--server", server, "--space", space);
  stop();
  const path = join(root, "absent");
  must("backup", "create", path);
  return path;
}

/** The label stream directory of an unsealed empty source store, with `drift` set on its config. */
async function unsealedStream(saved: string, drift: Partial<StreamConfig> = {}, rows = 0): Promise<void> {
  must("up", "--detach");
  await broker(async (manager, nc) => {
    await manager.streams.add({ ...displayLabelStreamConfig(space), ...drift } as StreamConfig);
    for (let row = 0; row < rows; row++) await jetstream(nc).publish(rowSubject, Buffer.from(`{"version":1,"labels":["row${row}"]}`));
  });
  stop();
  const ready = readMaintenanceJournal(root);
  assert.ok(ready?.state === "ready");
  cpSync(join(ready.source.path, "jetstream", "$G", "streams", name), saved, { recursive: true });
}

const labelDirOf = (journal: Restoring): string => {
  assert.ok(journal.state === "commit-intent" || journal.state === "active");
  return join(journal.restore.targetPath, "jetstream", "$G", "streams", name);
};

/** Stop `up --restore` at the moment its commit intent is journaled. */
function interruptAtCommitIntent(artifact: string): Restoring {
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
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "commit-intent" && !journal.listenerProof);
  return journal;
}

/** Make the journal read as an earlier release wrote it: no label cut, state or previous-store mark. */
function asEarlierRelease(): Restoring {
  const journal = readMaintenanceJournal(root);
  assert.ok(journal && "launch" in journal);
  const launch: Record<string, unknown> = { ...journal.launch };
  for (const key of ["displayLabelCut", "displayLabelState", "previousLabelsEmpty"]) delete launch[key];
  writeFileSync(journalPath, JSON.stringify({ ...journal, launch }));
  const older = readMaintenanceJournal(root);
  assert.ok(older && "launch" in older && older.launch.displayLabelCut === undefined);
  return older;
}

type Restoring = Extract<Journal, { restore: unknown }>;
type Fixture = { attemptId: string; artifact: string; journal: Restoring };

/** (i) An interrupted restore of an earlier release whose target holds an unsealed label stream that drifted. */
async function earlierReleaseFixture(rows = 0): Promise<Fixture> {
  const artifact = absentArtifact();
  const drifted = join(root, "label-stream-drifted.saved");
  await unsealedStream(drifted, { max_msg_size: 200 }, rows);
  const intent = interruptAtCommitIntent(artifact);
  const dir = labelDirOf(intent);
  rmSync(dir, { recursive: true, force: true });
  cpSync(drifted, dir, { recursive: true });
  const journal = asEarlierRelease();
  assert.ok(journal.state === "commit-intent");
  return { attemptId: journal.restore.attemptId, artifact, journal };
}

/** (ii) An active restore of this release whose label stream directory is gone from the target. */
function activeFixture(): Fixture {
  const artifact = absentArtifact();
  must("backup", "restore", artifact);
  must("down", "--yes");
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "active");
  rmSync(labelDirOf(journal), { recursive: true });
  return { attemptId: journal.restore.attemptId, artifact, journal };
}

function treeHash(path: string, skip?: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry), here = `${rel}/${entry}`;
      if (full === skip) continue;
      const stat = lstatSync(full);
      hash.update(`${here}\0${stat.isDirectory() ? "d" : stat.isSymbolicLink() ? "l" : "f"}\0`);
      if (stat.isDirectory()) walk(full, here);
      else if (stat.isFile()) hash.update(readFileSync(full));
    }
  };
  if (existsSync(path)) walk(path, "");
  return hash.digest("hex");
}

/** What a refused command must leave alone: the journal bytes, the restore target and the previous store. */
function storage(journal: Restoring, skip?: string): { journal: string; target: string; previous: string } {
  const previous = journal.restore.previousSource?.identity.path;
  assert.ok(previous, "the attempt records its previous store");
  return { journal: createHash("sha256").update(readFileSync(journalPath)).digest("hex"), target: treeHash(journal.restore.targetPath, skip), previous: treeHash(previous) };
}

/** Every command a refusal names, as the backticked `cotal ...` spans of what it printed. */
const named = (text: string): string[] => [...text.matchAll(/`(?:pnpm )?(cotal [^`]+)`/g)].map((match) => match[1]!);

/** A restore of this release killed as its pre-commit claim is journaled: a dead coordinator and no broker. */
function preCommitFixture(): Fixture {
  const artifact = absentArtifact();
  const preload = join(root, "kill-at-ready.cjs");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === ${JSON.stringify(journalPath)} && JSON.parse(fs.readFileSync(to, 'utf8')).state === 'restore-ready' && JSON.parse(fs.readFileSync(to, 'utf8')).restore) process.kill(process.pid, 'SIGKILL');
    };
    require('node:module').syncBuiltinESMExports();
  `);
  const killed = invoke(["up", "--restore", artifact, "--detach"], {}, preload);
  assert.equal(killed.signal, "SIGKILL", output(killed));
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "restore-ready");
  return { attemptId: journal.restore.attemptId, artifact, journal };
}

const STATES = ["pre-commit", "earlier-absent", "earlier-sealed-empty", "this-release-drifted", "active"] as const;
type State = (typeof STATES)[number];

/** The states `backup recover` answers on main, each with its label stream as named. */
async function stateFixture(state: State): Promise<Fixture> {
  if (state === "pre-commit") return preCommitFixture();
  if (state === "active") {
    const artifact = absentArtifact();
    must("backup", "restore", artifact);
    must("down", "--yes");
    const journal = readMaintenanceJournal(root);
    assert.ok(journal?.state === "active");
    return { attemptId: journal.restore.attemptId, artifact, journal };
  }
  if (state === "this-release-drifted") {
    const artifact = absentArtifact();
    const drifted = join(root, "label-stream-drifted.saved");
    await unsealedStream(drifted, { max_msg_size: 200 });
    const journal = interruptAtCommitIntent(artifact);
    rmSync(labelDirOf(journal), { recursive: true, force: true });
    cpSync(drifted, labelDirOf(journal), { recursive: true });
    return { attemptId: journal.restore.attemptId, artifact, journal };
  }
  const artifact = absentArtifact();
  const intent = interruptAtCommitIntent(artifact);
  if (state === "earlier-absent") rmSync(labelDirOf(intent), { recursive: true });
  const journal = asEarlierRelease();
  assert.ok(journal.state === "commit-intent");
  return { attemptId: journal.restore.attemptId, artifact, journal };
}

/** What a run printed, with what differs between two runs replaced the same way on both sides: the attempt id,
 *  the root and home folders, the artifact folder, times, process ids and the journal revision. */
function scrub(text: string, fixture: Fixture): string {
  return text
    .replaceAll(fixture.attemptId, "<attempt>").replaceAll(fixture.artifact, "<artifact>")
    .replaceAll(root, "<root>").replaceAll(home, "<home>")
    .replace(/restore-[0-9a-f]{8}-[0-9a-f-]{27}/g, "<attempt>")
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/g, "<time>")
    .replace(/(Restore process:?\s+|"claimHolderPid":\s*|process )\d+/g, "$1<pid>")
    .replace(/(Journal revision:?\s+|"revision":\s*)\d+/g, "$1<revision>")
    .replace(/nats:\/\/127\.0\.0\.1:\d+/g, "<server>");
}

const RECOVER_FORMS = [["--dry-run"], ["--yes"], ["--yes", "--json"]] as const;

const RECOVER_STEP = (attemptId: string) => `cotal backup recover ${attemptId} --yes`;

async function refusedEarlierRelease(): Promise<void> {
  const fixture = await earlierReleaseFixture();
  const { attemptId, artifact } = fixture;
  const before = storage(fixture.journal);
  const refusals = [
    transcript(["up", "--detach"]),
    transcript(["backup", "restore", artifact]),
    transcript(["up", "--restore", artifact, "--detach"]),
    transcript(["backup", "cleanup-fallback", attemptId, "--yes"]),
    transcript(["clean", "restore-fallback", "--attempt", attemptId, "--force"]),
    transcript(["clean", "restore-attempt", "--attempt", attemptId, "--force"]),
  ];
  for (const refusal of refusals) assert.notEqual(refusal.status, 0, output(refusal));
  const [up, ...others] = refusals;
  assert.ok(output(up!).includes(name) && output(up!).includes("0 rows") && output(up!).includes(`${RECOVER_STEP(attemptId)}\``), `up names the stream, its rows and the step\n${output(up!)}`);
  for (const refusal of refusals) assert.doesNotMatch(output(refusal), /recover forward with bare/, "no refusal sends a person to the bare up that refuses");
  for (const refusal of others.filter((other) => /Next/.test(output(other)))) assert.ok(output(refusal).includes(RECOVER_STEP(attemptId)), `the step is named\n${output(refusal)}`);
  assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal, target and previous store are unchanged by the refusals");
  const commands = [...new Set(refusals.flatMap((refusal) => named(output(refusal))))];
  console.log(`COLLECTED ${commands.length}: ${commands.map((command) => `\`${command}\``).join(", ")}`);
  assert.deepEqual(commands, [RECOVER_STEP(attemptId)], "the commands the refusals name");
  const ran = commands.map((command) => transcript(command.split(" ").slice(1)));
  assert.deepEqual(ran.filter((result) => result.status !== 0), [], "a command a refusal names refuses too");
  pass("every command a refusal names in the earlier release's drifted label state runs without refusing");
}

async function deadEndActive(): Promise<void> {
  const fixture = activeFixture();
  const { attemptId, artifact } = fixture;
  const previousStore = fixture.journal.restore.previousSource!.identity.path;
  const before = storage(fixture.journal, labelDirOf(fixture.journal));
  const up = transcript(["up", "--detach"]);
  const others = [
    transcript(["backup", "recover", attemptId, "--yes"]),
    transcript(["backup", "restore", artifact]),
    transcript(["up", "--restore", artifact, "--detach"]),
    transcript(["clean", "restore-attempt", "--attempt", attemptId, "--force"]),
  ];
  assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring, labelDirOf(fixture.journal)), before, "journal, other restored data and previous store are unchanged");
  assert.notEqual(up.status, 0, output(up));
  assert.ok(output(up).includes("the restored display label storage is missing from this root's store, and this release has no command that repairs it. The other restored data and the backup archive are untouched"), output(up));
  for (const refusal of [up, ...others]) assert.doesNotMatch(output(refusal), /cleanup-fallback --?\S* ?<?\S*--yes|retire its journal/, "no refusal recommends the fallback cleanup as the answer");
  pass("the refusal of an active restore with no label storage names the dead end and recommends no cleanup");
  const dry = transcript(["backup", "cleanup-fallback", attemptId, "--dry-run"]);
  assert.equal(dry.status, 0, output(dry));
  const done = transcript(["backup", "cleanup-fallback", attemptId, "--yes"]);
  assert.equal(done.status, 0, output(done));
  assert.equal(readMaintenanceJournal(root), undefined, "run on purpose, the cleanup still retires the journal");
  assert.equal(existsSync(previousStore), false, "and still removes the previous store");
  pass("backup cleanup-fallback, run on purpose in that state, behaves as before");
}

/** What a dry run must not touch, with the answer it gave. */
async function dryRunOpensNothing(sealed: boolean): Promise<void> {
  const { preload, trace } = spawnTrace();
  const fixture = sealed ? await stateFixture("earlier-sealed-empty") : await earlierReleaseFixture();
  const before = storage(fixture.journal);
  const held = acquireMaintenanceLock(root);
  let result: Run;
  try { result = invoke(["backup", "recover", fixture.attemptId, "--dry-run"], {}, preload); }
  finally { releaseMaintenanceLock(held); }
  assert.equal(result.status, 0, `a dry run answers while another process holds the maintenance lock\n${output(result)}`);
  assert.match(output(result).replace(/\s+/g, " "), new RegExp(`removes ${name} only if it is not the sealed empty display label stream; if it is that stream, apply refuses, removes nothing and the next step is \`cotal up\`\\. Nothing was changed`));
  assert.doesNotMatch(output(result), /\brows?\b/i, "a dry run prints no row count");
  assert.equal(spawns(trace), 0, "the dry run started no broker");
  assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal, target and previous store are unchanged by hash");
  console.log(`dry run (${sealed ? "sealed empty" : "drifted"}): exit 0 while this process held the lock, ${spawns(trace)} nats-server starts`);
  pass(`--dry-run in the ${sealed ? "sealed empty" : "drifted"} earlier-release state takes no lock, starts no broker and changes no storage`);
}

function spawnTrace(): { preload: string; trace: string } {
  const preload = join(root, "spawn-trace.cjs"), trace = join(root, "spawn-trace.log");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const cp = require('node:child_process');
    const { basename } = require('node:path');
    const spawn = cp.spawn;
    cp.spawn = function(file, ...rest) {
      if (/^nats-server(?:\\.exe)?$/.test(basename(String(file)))) fs.appendFileSync(${JSON.stringify(trace)}, 'nats-server\\n');
      return spawn.call(this, file, ...rest);
    };
    require('node:module').syncBuiltinESMExports();
  `);
  return { preload, trace };
}
const spawns = (trace: string): number => (existsSync(trace) ? readFileSync(trace, "utf8").split("\n").filter(Boolean).length : 0);

async function removesOnlyTheStream(rows: number): Promise<void> {
  const fixture = await earlierReleaseFixture(rows);
  const label = labelDirOf(fixture.journal);
  const before = storage(fixture.journal, label);
  const labelBefore = treeHash(label);
  const done = invoke(["backup", "recover", fixture.attemptId, "--yes"]);
  console.log(`$ cotal backup recover <attempt> --yes\n  exit ${done.status}\n${output(done).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
  assert.equal(done.status, 0, output(done));
  const text = output(done);
  assert.ok(text.includes(`Removing ${name}: ${rows} ${rows === 1 ? "row" : "rows"}`), "the count is printed before the removal");
  assert.match(text, new RegExp(`Rows it held:\\s+${rows}\\b`));
  assert.match(text, /Removed stream:\s+KV_cotal_display_labels_label_wayout/);
  assert.equal(existsSync(label), false, "the stream's folder is gone");
  assert.notEqual(treeHash(label), labelBefore);
  assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring, label), before, "journal bytes, every other part of the target and the previous store are identical by hash");
  const json = invoke(["backup", "recover", fixture.attemptId, "--yes", "--json"]);
  const again = scrub(json.stdout, fixture);
  assert.equal(json.status, BASE_RECOVER["earlier-absent"]!["--yes --json"]!.status, "a second recover answers as the base does for a stream-less commit intent");
  assert.equal(again, BASE_RECOVER["earlier-absent"]!["--yes --json"]!.stdout);
  must("up", "--detach");
  await broker(async (manager) => {
    const { config, state } = await manager.streams.info(name);
    assert.equal(config.sealed, true);
    assert.equal(config.description, "Cotal restored display labels; read-only; history started empty at restore");
    assert.equal(state.messages, 0);
  });
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "active" && journal.launch.displayLabelCut === null && journal.launch.displayLabelState === null, "the journal records the seal as the earlier-release recovery does");
  assert.equal(journal.restore.attemptId, fixture.attemptId, "the attempt identity is the one recorded before");
  pass(`recover --yes removes the drifted stream (${rows} rows) and only it, then plain up seals it empty and records the seal`);
}

async function sameAsBase(state: State): Promise<void> {
  const fixture = await stateFixture(state);
  const before = state === "pre-commit" || state === "active" ? undefined : storage(fixture.journal);
  const base = BASE_RECOVER[state]!;
  let compared = 0;
  for (const form of RECOVER_FORMS) {
    const key = form.join(" ");
    if (state === "earlier-sealed-empty" && key === "--dry-run") continue;
    const result = invoke(["backup", "recover", fixture.attemptId, ...form]);
    const printed = { status: result.status, stdout: scrub(result.stdout, fixture), stderr: scrub(result.stderr, fixture) };
    assert.deepEqual(printed, base[key], `${state} ${key}`);
    compared++;
    if (before && key === "--yes") assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, `${state}: --yes removed nothing`);
  }
  assert.equal(compared, state === "earlier-sealed-empty" ? 2 : 3);
  console.log(`${state}: ${compared} invocations compared byte for byte`);
  pass(`${state}: dry-run, --yes and --yes --json print what the base printed`);
}

function permissionsUnchanged(): void {
  const forms = { one: infrastructureMaintenancePermissions("C1", ["a"]), update: infrastructureMaintenancePermissions("C1", ["a", "b"], ["a"]), dup: infrastructureMaintenancePermissions("C1", ["a", "a"], ["a", "a"]), emptyUpdate: infrastructureMaintenancePermissions("C1", ["x"], []) };
  assert.equal(JSON.stringify(forms), BASE_PERMISSIONS, "every existing call form builds what the base built");
  const removal = infrastructureMaintenancePermissions("C1", [], [], [name]) as { pub: { allow: string[] }; sub: { allow: string[] } };
  assert.deepEqual(removal.pub.allow, [`$JS.API.STREAM.INFO.${name}`, `$JS.API.STREAM.DELETE.${name}`]);
  assert.deepEqual(removal.sub.allow, ["_INBOX_C1.>"]);
  assert.throws(() => infrastructureMaintenancePermissions("C1", ["a"], [], [name]), /one stream and nothing else/);
  assert.throws(() => infrastructureMaintenancePermissions("C1", [], [], [name, "other"]), /one stream and nothing else/);
  console.log(`PERMISSIONS ${Object.keys(forms).length} existing forms identical; removal login holds ${removal.pub.allow.length} rights`);
  pass("the permissions of every existing call form are those of the base, and the removal login holds STREAM.INFO and STREAM.DELETE on one stream");
}

/** An earlier release's commit intent whose target holds a file where the `jetstream` folder belongs: the
 *  strict read of its label files fails, and every form of the command refuses by name and changes nothing. */
async function unlistableStore(): Promise<void> {
  const fixture = await earlierReleaseFixture();
  const { attemptId } = fixture;
  const target = fixture.journal.restore.targetPath;
  rmSync(join(target, "jetstream"), { recursive: true });
  writeFileSync(join(target, "jetstream"), "not a folder\n");
  const before = treeHash(root);
  const forms = [["--dry-run"], ["--dry-run", "--json"], ["--yes"], ["--yes", "--json"]] as const;
  let checked = 0;
  for (const form of forms) {
    const result = transcript(["backup", "recover", attemptId, ...form]);
    const json = (form as readonly string[]).includes("--json");
    assert.equal(result.status, 2, `${form.join(" ")}: a refusal, not a raw error\n${output(result)}`);
    assert.doesNotMatch(output(result), /\n\s+at |ENOTDIR.*\n.*\n.*at /, `${form.join(" ")}: no stack trace`);
    const sentence = new RegExp(`${name}: the display label files of the stopped target ${target.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&")} could not be listed: .+; nothing was removed`);
    if (json) {
      const document = JSON.parse(result.stdout);
      assert.equal(document.outcome, "refused", form.join(" "));
      assert.equal(document.error.code, "LIFECYCLE_BLOCKED", form.join(" "));
      assert.match(document.error.message, sentence, form.join(" "));
    } else {
      assert.match(output(result).replace(/\s+/g, " "), sentence, form.join(" "));
      assert.match(output(result), /Code:\s+LIFECYCLE_BLOCKED/, form.join(" "));
    }
    assert.equal(treeHash(root), before, `${form.join(" ")}: the root's tree is identical`);
    checked++;
  }
  assert.equal(checked, 4, "four forms were checked");
  pass("backup recover over a target whose jetstream folder is a file refuses with LIFECYCLE_BLOCKED, the stream's name and 'nothing was removed', in all four forms, and changes nothing");
}

const BASE_PERMISSIONS = '{"one":{"pub":{"allow":["$JS.API.INFO","$JS.API.STREAM.NAMES","$JS.API.STREAM.CREATE.a","$JS.API.STREAM.INFO.a"]},"sub":{"allow":["_INBOX_C1.>"]}},"update":{"pub":{"allow":["$JS.API.INFO","$JS.API.STREAM.NAMES","$JS.API.STREAM.CREATE.a","$JS.API.STREAM.INFO.a","$JS.API.STREAM.CREATE.b","$JS.API.STREAM.INFO.b","$JS.API.STREAM.UPDATE.a"]},"sub":{"allow":["_INBOX_C1.>"]}},"dup":{"pub":{"allow":["$JS.API.INFO","$JS.API.STREAM.NAMES","$JS.API.STREAM.CREATE.a","$JS.API.STREAM.INFO.a","$JS.API.STREAM.UPDATE.a"]},"sub":{"allow":["_INBOX_C1.>"]}},"emptyUpdate":{"pub":{"allow":["$JS.API.INFO","$JS.API.STREAM.NAMES","$JS.API.STREAM.CREATE.x","$JS.API.STREAM.INFO.x"]},"sub":{"allow":["_INBOX_C1.>"]}}}';

const stateArg = (): State => {
  const state = process.argv.slice(2).find((arg) => (STATES as readonly string[]).includes(arg)) as State | undefined;
  assert.ok(state, `a state of ${STATES.join(", ")}`);
  return state;
};

const MODES: Record<string, [() => Promise<void> | void, number]> = {
  "--earlier-refused-only": [refusedEarlierRelease, 1],
  "--active-dead-end-only": [deadEndActive, 2],
  "--dry-run-only": [() => dryRunOpensNothing(process.argv.includes("--sealed")), 1],
  "--removes-only": [() => removesOnlyTheStream(process.argv.includes("--rows") ? 3 : 0), 1],
  "--same-as-base-only": [() => sameAsBase(stateArg()), 1],
  "--permissions-only": [permissionsUnchanged, 1],
  "--unlistable-only": [unlistableStore, 1],
};

try {
  const flag = process.argv.slice(2).find((arg) => arg in MODES);
  assert.ok(flag, `one of ${Object.keys(MODES).join(", ")}`);
  const [run, expected] = MODES[flag]!;
  await run();
  assert.equal(cells, expected);
  console.log(`COTAL_SMOKE_SENTINEL cells=${cells} passed=${cells} failed=0`);
} finally {
  invoke(["down", "--yes"]);
  rmSync(root, { recursive: true, force: true });
  rmSync(home, { recursive: true, force: true });
}
