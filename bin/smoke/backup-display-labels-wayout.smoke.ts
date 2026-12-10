/** A way out of a refused display label recovery: the two states in which `cotal up` refuses over the label
 *  storage of a restore and no other command used to get an operator out. REAL broker, REAL CLI. */
import assert from "node:assert/strict";
import { spawn, spawnSync, type SpawnSyncReturns } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { hostname, tmpdir } from "node:os";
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
async function earlierReleaseFixture(rows = 0, drift: Partial<StreamConfig> = { max_msg_size: 200 }): Promise<Fixture> {
  const artifact = absentArtifact();
  const drifted = join(root, "label-stream-drifted.saved");
  await unsealedStream(drifted, drift, rows);
  const intent = interruptAtCommitIntent(artifact);
  const dir = labelDirOf(intent);
  rmSync(dir, { recursive: true, force: true });
  cpSync(drifted, dir, { recursive: true });
  const journal = asEarlierRelease();
  assert.ok(journal.state === "commit-intent");
  return { attemptId: journal.restore.attemptId, artifact, journal };
}

/** (iv) An earlier release's drifted label state whose journal also binds a listener: the proof is the one the
 *  restore wrote, with its owner rewritten as `owner` says. The listener itself is stopped by the pid its own proof names. */
async function boundOwnerFixture(owner: (proofOwner: Record<string, unknown>) => Record<string, unknown>, sealedEmpty = false): Promise<Fixture> {
  const artifact = absentArtifact();
  const drifted = join(root, "label-stream-drifted.saved");
  if (!sealedEmpty) await unsealedStream(drifted, { max_msg_size: 200 });
  const bound = invoke(["up", "--restore", artifact, "--detach"], { COTAL_SMOKE_EXIT_AFTER_RESTORE_LISTENER_BIND: "1" });
  assert.equal(bound.status, 86, output(bound));
  const intent = readMaintenanceJournal(root);
  assert.ok(intent?.state === "commit-intent" && intent.listenerProof, "the interrupted restore bound its listener");
  const listener = intent.listenerProof.processOwner.pid;
  process.kill(listener, "SIGTERM");
  for (let waited = 0; ; waited += 100) {
    try { process.kill(listener, 0); } catch { break; }
    assert.ok(waited < 10_000, "the bound listener stopped");
    await new Promise((done) => setTimeout(done, 100));
  }
  const dir = labelDirOf(intent);
  if (!sealedEmpty) {
    rmSync(dir, { recursive: true, force: true });
    cpSync(drifted, dir, { recursive: true });
  }
  asEarlierRelease();
  const edited = JSON.parse(readFileSync(journalPath, "utf8")) as { listenerProof: { processOwner: Record<string, unknown> } };
  edited.listenerProof.processOwner = owner(edited.listenerProof.processOwner);
  writeFileSync(journalPath, JSON.stringify(edited));
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "commit-intent" && journal.listenerProof && journal.launch.displayLabelCut === undefined);
  return { attemptId: journal.restore.attemptId, artifact, journal };
}

/** `backup recover --yes` on that state opens no store: it answers as `cotal up` does, and removes nothing. */
async function ownerRefusal(kind: "alive" | "unknown"): Promise<void> {
  const holder = kind === "alive" ? spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" }) : undefined;
  try {
    assert.ok(kind === "unknown" || holder?.pid, "the owner process runs");
    const fixture = await boundOwnerFixture((proofOwner) => kind === "alive" ? { ...proofOwner, pid: holder!.pid } : { ...proofOwner, host: `${hostname()}-elsewhere` });
    assert.equal(await broker(async () => true).catch(() => false), false, "nothing listens at the recorded address");
    const label = labelDirOf(fixture.journal);
    const before = storage(fixture.journal);
    const { preload, trace } = spawnTrace();
    const result = invoke(["backup", "recover", fixture.attemptId, "--yes"], {}, preload);
    console.log(`$ cotal backup recover <attempt> --yes\n  exit ${result.status}\n${output(result).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
    assert.notEqual(result.status, 0, output(result));
    const text = output(result).replace(/\s+/g, " ");
    if (kind === "alive") assert.match(text, new RegExp(`restore attempt ${fixture.attemptId}: its listener is running; \`(?:pnpm )?cotal up\` adopts it; nothing was removed`));
    else assert.ok(text.includes(`restore attempt ${fixture.attemptId} listener ownership is ambiguous; refusing replacement`), text);
    const json = invoke(["backup", "recover", fixture.attemptId, "--yes", "--json"], {}, preload);
    assert.notEqual(json.status, 0, output(json));
    assert.match(output(json), /LIFECYCLE_BLOCKED/);
    console.log(`$ cotal backup recover <attempt> --yes --json\n  exit ${json.status}\n${output(json).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
    const general = "check the stopped target and the root's processes, then run the command again";
    if (kind === "alive") {
      assert.match(text, /Next run `(?:pnpm )?cotal up`(?: |$)/, "the remedy of the adopt refusal is cotal up");
      assert.match(output(json), /"remedy": ?"run `(?:pnpm )?cotal up`"/, "and so is the remedy in the JSON");
      assert.equal(`${text} ${output(json)}`.includes(general), false, "the general remedy contradicts the sentence before it");
    } else {
      assert.ok(text.includes(general), "an ownership that cannot be told keeps the general remedy");
      assert.ok(output(json).includes(general), "also in the JSON");
    }
    assert.equal(existsSync(label), true, "the stream's folder is still there");
    assert.equal(spawns(trace), 0, "no broker was started");
    assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal bytes, target and previous store are identical by hash");
    pass(`recover --yes with ${kind === "alive" ? "a live" : "an ambiguous"} listener owner refuses as up does, starts no broker and removes nothing`);
  } finally { holder?.kill(); }
}

/** An earlier release's commit intent whose stopped target holds the sealed empty canonical label stream, with a bound
 *  listener proof whose owner process is alive: `backup recover --yes` refuses as `up` does and starts no broker. */
async function ownerAliveSealedEmpty(): Promise<void> {
  const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 600000)"], { stdio: "ignore" });
  try {
    assert.ok(holder.pid, "the owner process runs");
    const fixture = await boundOwnerFixture((proofOwner) => ({ ...proofOwner, pid: holder.pid }), true);
    assert.equal(await broker(async () => true).catch(() => false), false, "nothing listens at the recorded address");
    const label = labelDirOf(fixture.journal);
    const meta = readFileSync(join(label, "meta.inf"), "utf8");
    assert.match(meta, /"sealed":\s*true/, "the target's label stream is sealed");
    assert.equal(readdirSync(join(label, "obs")).length, 0, "and holds no consumer");
    const streamBefore = treeHash(label);
    const before = storage(fixture.journal);
    const { preload, trace } = spawnTrace();
    const result = invoke(["backup", "recover", fixture.attemptId, "--yes"], {}, preload);
    console.log(`$ cotal backup recover <attempt> --yes\n  exit ${result.status}\n${output(result).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
    assert.equal(result.status, 2, output(result));
    const text = output(result).replace(/\s+/g, " ");
    assert.match(text, new RegExp(`restore attempt ${fixture.attemptId}: its listener is running; \`(?:pnpm )?cotal up\` adopts it; nothing was removed`));
    assert.equal(existsSync(label), true, "the stream's folder is still there");
    assert.equal(treeHash(label), streamBefore, "the stream's folder is identical by hash");
    assert.equal(spawns(trace), 0, "no broker was started");
    assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal bytes, target and previous store are identical by hash");
    pass("recover --yes over the sealed empty label stream with a live listener owner refuses as up does, starts no broker and removes nothing");
  } finally { holder.kill(); }
}

/** A preload that makes the `nth` reply carrying the label stream's config and state unreadable on the CLI's own
 *  broker connection, or with `answer` as its body: the first is the listing of the stream, the second is the
 *  persisted-seal read. */
function unreadableSealReply(nth = 2, answer?: string): string {
  const path = join(root, `seal-reply-fault-${nth}${answer ? "-answer" : ""}.cjs`);
  writeFileSync(path, `
    const net = require('node:net');
    const emit = net.Socket.prototype.emit;
    let seen = 0;
    net.Socket.prototype.emit = function (event, chunk, ...rest) {
      if (event === 'data' && Buffer.isBuffer(chunk) && chunk.includes(${JSON.stringify(`"name":"${name}"`)}) && chunk.includes('"state"')) {
        const frame = /^MSG (\\S+) (\\S+) (?:(\\S+) )?(\\d+)\\r\\n/.exec(chunk.toString('latin1'));
        if (frame && frame[0].length + Number(frame[4]) + 2 === chunk.length && ++seen === ${nth}) {
          process.stderr.write('label reply rewritten: ${answer ? "answer" : "malformed"}\\n');
          const payload = ${JSON.stringify(answer ?? '{"config":')};
          const head = frame[0].replace(/\\d+\\r\\n$/, String(payload.length) + '\\r\\n');
          return emit.call(this, event, Buffer.from(head + payload + '\\r\\n', 'latin1'), ...rest);
        }
      }
      return emit.call(this, event, chunk, ...rest);
    };
  `);
  return path;
}

/** The sealed empty stream whose persisted-seal read fails is not drift: the step refuses and removes nothing. */
async function unreadableSealIsNotDrift(): Promise<void> {
  const fixture = await stateFixture("earlier-sealed-empty");
  const label = labelDirOf(fixture.journal);
  const before = storage(fixture.journal);
  const result = invoke(["backup", "recover", fixture.attemptId, "--yes"], {}, unreadableSealReply());
  console.log(`$ cotal backup recover <attempt> --yes\n  exit ${result.status}\n${output(result).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
  assert.match(output(result), /label reply rewritten: malformed/, "the fault reached the persisted-seal read");
  assert.notEqual(result.status, 0, output(result));
  assert.doesNotMatch(output(result), /Removing |Display label stream removed/, "nothing was announced or removed");
  assert.equal(existsSync(label), true, "the stream's folder is still there");
  assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal bytes, target and previous store are identical by hash");
  const text = output(result).replace(/\s+/g, " ");
  assert.ok(text.includes("the label stream could not be read: Unexpected end of JSON input; nothing was removed"), `the removal step ends its sentence with what it did not do\n${text}`);
  assert.doesNotMatch(text, /nothing was started/, "a command that starts nothing does not say so");
  pass("a persisted-seal read that fails is refused and removes nothing");
}

const BROKER_ERROR = { code: 503, err_code: 10008, description: "JetStream system temporarily unavailable" };
const DEAD_END = "this release has no command that clears it";

/** The broker answers the persisted-seal read of the label stream with a JSON error (the reply is rewritten; what
 *  nats-server answers for a damaged stream was not traced): `cotal up` and the removal step each print the broker's
 *  code and description, end with what they did not do and the dead end, send nobody to check processes, and leave
 *  the sealed empty stream and every file as they were. */
async function errorAnswer(): Promise<void> {
  await answeredWithAnError(await stateFixture("earlier-sealed-empty"), 2);
  pass("a broker that answers the label stream read with an error is named with its code and description by up and by the removal step, with the dead end, and nothing changes");
}

/** The same JSON error answer on the FIRST read of the label stream, the one that lists it before anything is decided. */
async function errorAnswerOnFirstRead(): Promise<void> {
  await answeredWithAnError(await earlierReleaseFixture(), 1);
  pass("a broker that answers the first read of the label stream with an error is named with its code and description by up and by the removal step, with the dead end, and nothing changes");
}

async function answeredWithAnError(fixture: Fixture, nth: 1 | 2): Promise<void> {
  const label = labelDirOf(fixture.journal);
  const before = storage(fixture.journal);
  const labelBefore = treeHash(label);
  const answer = JSON.stringify({ type: "io.nats.jetstream.api.v1.stream_info_response", error: BROKER_ERROR });
  const cases = [[["up", "--detach"], "started"], [["backup", "recover", fixture.attemptId, "--yes"], "removed"]] as const;
  for (const [args, ending] of cases) {
    for (const form of args[0] === "up" ? [[]] as const : [[], ["--json"]] as const) {
      const result = invoke([...args, ...form], {}, unreadableSealReply(nth, answer));
      console.log(`$ cotal ${args[0] === "up" ? "up --detach" : "backup recover <attempt> --yes"} ${form.join(" ")}\n  exit ${result.status}\n${output(result).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
      assert.match(output(result), /label reply rewritten: answer/, `the fault reached read ${nth} of the label stream`);
      assert.notEqual(result.status, 0, output(result));
      const text = output(result).replace(/\s+/g, " ");
      assert.ok(text.includes(`${name}: the broker answered the read of the label stream with an error: ${BROKER_ERROR.description} (code ${BROKER_ERROR.code}, error code ${BROKER_ERROR.err_code})`), `the reason carries the broker's code and description\n${text}`);
      assert.ok(text.includes(`; nothing was ${ending}; ${DEAD_END}`), `the sentence ends with nothing was ${ending} and the dead end\n${text}`);
      assert.doesNotMatch(text, /check the stopped target|root's processes/, "no remedy sends a person to check processes");
      assert.equal(existsSync(label), true, "the stream's folder is still there");
      assert.equal(treeHash(label), labelBefore, "the stream's folder is byte-identical");
      assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal bytes, target and previous store are identical by hash");
    }
  }
}

/** The first read of the label stream fails on the private broker: `cotal up` and the removal step each name the
 *  stream and end with what that command did not do, and neither leaves a trace in the folder or the journal. */
async function firstReadFails(): Promise<void> {
  const fixture = await earlierReleaseFixture();
  const label = labelDirOf(fixture.journal);
  const before = storage(fixture.journal);
  const labelBefore = treeHash(label);
  const preload = unreadableSealReply(1);
  const sentence = (what: string) => `${name}: could not establish read-only restore storage: the label stream could not be read: Unexpected end of JSON input; nothing was ${what}`;
  for (const [args, ending] of [[["up", "--detach"], "started"], [["backup", "recover", fixture.attemptId, "--yes"], "removed"]] as const) {
    const result = invoke([...args], {}, preload);
    console.log(`$ cotal ${args[0] === "up" ? "up --detach" : "backup recover <attempt> --yes"}\n  exit ${result.status}\n${output(result).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
    assert.match(output(result), /label reply rewritten: malformed/, "the fault reached the first read");
    assert.notEqual(result.status, 0, output(result));
    const text = output(result).replace(/\s+/g, " ");
    assert.ok(text.includes(sentence(ending)), `${args[0]} ends its sentence with nothing was ${ending}\n${text}`);
    assert.equal(text.includes(sentence(ending === "started" ? "removed" : "started")), false, `${args[0]} says the other ending`);
    assert.equal(existsSync(label), true, "the stream's folder is still there");
    assert.equal(treeHash(label), labelBefore, "the stream's folder is byte-identical");
    assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal bytes, target and previous store are identical by hash");
  }
  pass("a first read of the label stream that fails is named by up as nothing started and by the removal step as nothing removed");
}

/** An earlier release's commit intent whose target holds the label stream's folder with damaged metadata, which the broker
 *  does not list: the removal step refuses by name as nothing removed, and the folder, the journal and the target stay as they were. */
async function unlistedFolder(): Promise<void> {
  const fixture = await earlierReleaseFixture(0, {});
  const label = labelDirOf(fixture.journal);
  const metadata = join(label, "meta.sum");
  const damaged = Buffer.from(readFileSync(metadata));
  damaged[0] = damaged[0] === 48 ? 49 : 48;
  writeFileSync(metadata, damaged);
  const before = storage(fixture.journal);
  const labelBefore = treeHash(label);
  const result = transcript(["backup", "recover", fixture.attemptId, "--yes"]);
  assert.equal(result.status, 2, output(result));
  const text = output(result).replace(/\s+/g, " ");
  assert.ok(text.includes(`${name}: the target holds label stream files that the broker does not list, so the stream cannot be taken as absent; nothing was removed`), `the whole sentence ends with nothing was removed\n${text}`);
  assert.doesNotMatch(text, /nothing was started/, "a command that starts nothing does not say so");
  assert.match(text, /Code:\s+LIFECYCLE_BLOCKED/);
  assert.equal(existsSync(label), true, "the stream's folder is still there");
  assert.equal(treeHash(label), labelBefore, "the stream's folder is byte-identical");
  assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal bytes, target and previous store are identical by hash");
  pass("a label stream folder the broker does not list is refused by the removal step as nothing removed, and nothing changes");
}

/** An earlier release's commit intent with no label stream, and the seal step failing after it created the stream (the
 *  smoke hook): `cotal up` refuses and ends the sentence with what it did not do, starts no listener, and the next `up`
 *  accepts the unsealed empty stream the failure left. */
async function sealFailsInUp(): Promise<void> {
  const fixture = await stateFixture("earlier-absent");
  const result = invoke(["up", "--detach"], { COTAL_SMOKE_FAIL_RESTORE_STREAM: `seal-update:${name}` });
  console.log(`$ cotal up --detach\n  exit ${result.status}\n${output(result).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
  assert.notEqual(result.status, 0, output(result));
  const text = output(result).replace(/\s+/g, " ");
  assert.ok(text.includes(`${name}: could not establish read-only restore storage: smoke-injected failure between creating and sealing ${name}; nothing was started`), `the whole sentence ends with nothing was started\n${text}`);
  assert.equal(text.split(`${name}:`).length - 1, 1, "the stream is named once");
  assert.equal(await broker(async () => true).catch(() => false), false, "no listener was started");
  assert.equal(readMaintenanceJournal(root)?.state, "commit-intent", "the journal is still the commit intent");
  must("up", "--detach");
  await broker(async (manager) => {
    const { config, state } = await manager.streams.info(name);
    assert.equal(config.sealed, true);
    assert.equal(state.messages, 0);
  });
  const journal = readMaintenanceJournal(root);
  assert.ok(journal?.state === "active" && journal.restore.attemptId === fixture.attemptId, "the next up continued the attempt");
  pass("a failed seal in up ends with nothing was started, starts no listener, and the next up accepts the unsealed empty stream and goes on");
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

function treeHash(path: string, skip?: string, seen?: { entries: number }): string {
  const hash = createHash("sha256");
  const walk = (dir: string, rel: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const full = join(dir, entry), here = `${rel}/${entry}`;
      if (full === skip) continue;
      const stat = lstatSync(full);
      if (seen) seen.entries++;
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

/** Everything a preview could write: the whole root (journal, lock files, the attempts folder, the store and the restore
 *  target) and the home, with the restore target and the previous store each on its own, and how many entries were walked. */
function everything(journal: Restoring): { hashes: Record<string, string>; entries: number } {
  const previous = journal.restore.previousSource?.identity.path;
  assert.ok(previous, "the attempt records its previous store");
  const seen = { entries: 0 };
  const hashes = { root: treeHash(root, undefined, seen), home: treeHash(home, undefined, seen), target: treeHash(journal.restore.targetPath, undefined, seen), previous: treeHash(previous, undefined, seen) };
  return { hashes, entries: seen.entries };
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
  assert.deepEqual([...commands].sort(), [RECOVER_STEP(attemptId), "cotal up"].sort(), "the commands the refusals name");
  for (const refusal of others.filter((other) => /Next/.test(output(other)))) assert.match(output(refusal).replace(/\s+/g, " "), /remove the target's display label stream, unless it is an empty one that `(?:pnpm )?cotal up` accepts, with `(?:pnpm )?cotal backup recover \S+ --yes`; preview it first with --dry-run\. Bare (?:pnpm )?cotal up then continues attempt/, "the next step names what the removal leaves alone");
  const ran = [RECOVER_STEP(attemptId)].map((command) => transcript(command.split(" ").slice(1)));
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

const LEAVES_ALONE = "an empty display label stream that `cotal up` accepts (sealed, or left unsealed and empty by a crash)";

/** What a dry run must not touch, with the answer it gave. */
async function dryRunOpensNothing(sealed: boolean): Promise<void> {
  const { preload, trace } = spawnTrace();
  const fixture = sealed ? await stateFixture("earlier-sealed-empty") : await earlierReleaseFixture();
  const before = storage(fixture.journal);
  const maintenance = join(root, ".cotal", "maintenance");
  const untouched = everything(fixture.journal);
  const control = join(maintenance, "attempts", "hash-control.tmp");
  assert.equal(existsSync(join(maintenance, "attempts")), true, "the attempts folder exists before the preview");
  writeFileSync(control, "x");
  const touched = everything(fixture.journal);
  rmSync(control);
  assert.notEqual(touched.hashes.root, untouched.hashes.root, "a file written in the attempts folder changes the root hash");
  assert.deepEqual(everything(fixture.journal), untouched, "and removing it restores the hash");
  const held = acquireMaintenanceLock(root);
  const lockedBefore = everything(fixture.journal);
  assert.notEqual(lockedBefore.hashes.root, untouched.hashes.root, "the lock file the test holds is inside the root hash");
  let result: Run;
  let lockedAfter: ReturnType<typeof everything>;
  try { result = invoke(["backup", "recover", fixture.attemptId, "--dry-run"], {}, preload); lockedAfter = everything(fixture.journal); }
  finally { releaseMaintenanceLock(held); }
  assert.equal(result.status, 0, `a dry run answers while another process holds the maintenance lock\n${output(result)}`);
  assert.ok(output(result).replace(/\s+/g, " ").includes(`If the target is stopped, apply opens it privately and removes ${name} only if it is not ${LEAVES_ALONE}. For such a stream it refuses, removes nothing, and the next step is \`cotal up\`. Nothing was changed: preview took no maintenance lock, started no broker and made no filesystem change.`), output(result));
  assert.doesNotMatch(output(result), /\brows?\b/i, "a dry run prints no row count");
  assert.equal(spawns(trace), 0, "the dry run started no broker");
  assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal, target and previous store are unchanged by hash");
  assert.deepEqual(lockedAfter, lockedBefore, "while the lock was held, the root, the home, the target and the previous store are identical by hash");
  assert.deepEqual(everything(fixture.journal), untouched, "once the lock is released, nothing but the lock file differs from before the preview");
  assert.ok(untouched.entries > 50, `the hashes walked ${untouched.entries} entries`);
  console.log(`dry run: ${untouched.entries} entries hashed in root, home, target and previous store, identical before and after`);
  console.log(`dry run (${sealed ? "sealed empty" : "drifted"}): exit 0 while this process held the lock, ${spawns(trace)} private broker starts`);
  pass(`--dry-run in the ${sealed ? "sealed empty" : "drifted"} earlier-release state takes no lock, starts no broker and changes no storage`);
}

/** Counts what the CLI process really starts: the private broker is launched by a watchdog process spawned with
 *  the broker's config under the maintenance attempts folder as an argument; that child spawns nats-server. */
function spawnTrace(): { preload: string; trace: string } {
  const preload = join(root, "spawn-trace.cjs"), trace = join(root, "spawn-trace.log");
  writeFileSync(preload, `
    const fs = require('node:fs');
    const cp = require('node:child_process');
    const spawn = cp.spawn;
    cp.spawn = function(file, args, ...rest) {
      if (Array.isArray(args) && args.some((arg) => /maintenance[\\\\/]attempts[\\\\/].*[.]conf$/.test(String(arg)))) fs.appendFileSync(${JSON.stringify(trace)}, 'private broker started\\n');
      return spawn.call(this, file, args, ...rest);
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
  const { preload, trace } = spawnTrace();
  const done = invoke(["backup", "recover", fixture.attemptId, "--yes"], {}, preload);
  console.log(`$ cotal backup recover <attempt> --yes\n  exit ${done.status}\n${output(done).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
  assert.equal(done.status, 0, output(done));
  const text = output(done);
  assert.ok(text.includes(`Removing ${name}: ${rows} ${rows === 1 ? "row" : "rows"}`), "the count is printed before the removal");
  assert.match(text, new RegExp(`Rows it held:\\s+${rows}\\b`));
  assert.match(text, /Removed stream:\s+KV_cotal_display_labels_label_wayout/);
  assert.equal(existsSync(label), false, "the stream's folder is gone");
  assert.notEqual(treeHash(label), labelBefore);
  console.log(`removing step: ${spawns(trace)} broker starts counted`);
  assert.equal(spawns(trace), 1, "the step that opens the target and removes the stream starts exactly one private broker");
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

/** An earlier release's commit intent whose target holds the unsealed empty canonical stream a crash left: the step
 *  previews, refuses with the answer the sealed empty stream gets, removes nothing, and `up` seals and continues. */
async function unsealedEmptyIsLeftAlone(): Promise<void> {
  const fixture = await earlierReleaseFixture(0, {});
  const label = labelDirOf(fixture.journal);
  const before = storage(fixture.journal);
  const base = BASE_RECOVER["earlier-sealed-empty"]!;
  const dry = invoke(["backup", "recover", fixture.attemptId, "--dry-run"]);
  assert.equal(dry.status, 0, output(dry));
  assert.ok(output(dry).replace(/\s+/g, " ").includes(`removes ${name} only if it is not ${LEAVES_ALONE}. For such a stream it refuses`), output(dry));
  for (const form of [["--yes"], ["--yes", "--json"]]) {
    const result = invoke(["backup", "recover", fixture.attemptId, ...form]);
    assert.deepEqual({ status: result.status, stdout: scrub(result.stdout, fixture), stderr: scrub(result.stderr, fixture) }, base[form.join(" ")], `unsealed empty ${form.join(" ")} answers as the sealed empty stream does`);
  }
  assert.equal(existsSync(label), true, "the stream's folder is still there");
  assert.deepEqual(storage(readMaintenanceJournal(root) as Restoring), before, "journal, target and previous store are identical by hash");
  must("up", "--detach");
  await broker(async (manager) => {
    const { config, state } = await manager.streams.info(name);
    assert.equal(config.sealed, true);
    assert.equal(state.messages, 0);
  });
  assert.equal(readMaintenanceJournal(root)?.state, "active");
  pass("an unsealed empty label stream is previewed, left alone with the usual refusal, and sealed by plain up");
}

/** A refusal's next step is text: with the target's `jetstream` folder unreadable it is the forward-only sentence, and
 *  the refusal still prints. The folder is unreadable by mode, or replaced by a regular file when this process may read anything. */
async function unreadableListingKeepsRefusal(): Promise<void> {
  const fixture = await earlierReleaseFixture();
  const folder = join(fixture.journal.restore.targetPath, "jetstream");
  const aside = `${folder}.aside`;
  const asRoot = process.getuid?.() === 0;
  if (asRoot) { renameSync(folder, aside); writeFileSync(folder, ""); } else chmodSync(folder, 0o000);
  let result: Run;
  try { result = invoke(["backup", "restore", fixture.artifact]); }
  finally { if (asRoot) { rmSync(folder); renameSync(aside, folder); } else chmodSync(folder, 0o755); }
  console.log(`$ cotal backup restore <artifact>\n  exit ${result.status}\n${output(result).trimEnd().split("\n").map((line) => `  | ${line}`).join("\n")}`);
  assert.notEqual(result.status, 0, output(result));
  assert.doesNotMatch(output(result), /EACCES|ENOTDIR|permission denied|not a directory/i, "no raw filesystem error replaces the refusal");
  assert.match(output(result), /Request refused/);
  assert.ok(output(result).replace(/\s+/g, " ").includes("recover forward with bare `cotal up`") || output(result).replace(/\s+/g, " ").includes("recover forward with bare `pnpm cotal up`"), output(result));
  pass("a refusal whose target folder cannot be listed still prints, with the forward-only next step");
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

/** An earlier release's commit intent whose target holds a file where the account's `streams` folder belongs: the strict
 *  read inside the account folder fails, and the refusal names the stream once, with the cause of that read. */
async function unlistableAccountFolder(): Promise<void> {
  const fixture = await earlierReleaseFixture();
  const { attemptId } = fixture;
  const target = fixture.journal.restore.targetPath;
  const streams = join(target, "jetstream", "$G", "streams");
  rmSync(streams, { recursive: true });
  writeFileSync(streams, "not a folder\n");
  const before = treeHash(root);
  let checked = 0;
  for (const form of [["--dry-run"], ["--dry-run", "--json"], ["--yes"], ["--yes", "--json"]] as const) {
    const result = transcript(["backup", "recover", attemptId, ...form]);
    assert.equal(result.status, 2, `${form.join(" ")}: a refusal\n${output(result)}`);
    const message = (form as readonly string[]).includes("--json") ? (JSON.parse(result.stdout) as { error: { message: string } }).error.message : output(result);
    const found = new RegExp(`${name}: the display label files of the stopped target .*? could not be listed: .*?; nothing was removed`).exec(message.replace(/\s+/g, " "));
    assert.ok(found, `${form.join(" ")}: the sentence was found\n${message}`);
    assert.equal(found[0].split(`${name}:`).length - 1, 1, `${form.join(" ")}: the stream is named once\n${found[0]}`);
    assert.ok(found[0].includes("display label store could not be read"), `${form.join(" ")}: the inner cause is the one that is shown\n${found[0]}`);
    assert.equal(treeHash(root), before, `${form.join(" ")}: the root's tree is identical`);
    checked++;
  }
  assert.equal(checked, 4, "four forms were checked");
  pass("backup recover over a target whose streams folder is a file names the stream once, with the cause from inside the account folder, ends with 'nothing was removed' in all four forms, and changes nothing");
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
  "--unreadable-listing-only": [unreadableListingKeepsRefusal, 1],
  "--unsealed-only": [unsealedEmptyIsLeftAlone, 1],
  "--seal-read-only": [unreadableSealIsNotDrift, 1],
  "--first-read-only": [firstReadFails, 1],
  "--error-answer-only": [errorAnswer, 1],
  "--first-answer-only": [errorAnswerOnFirstRead, 1],
  "--seal-fails-only": [sealFailsInUp, 1],
  "--owner-alive-only": [() => ownerRefusal("alive"), 1],
  "--owner-unknown-only": [() => ownerRefusal("unknown"), 1],
  "--owner-alive-sealed-only": [ownerAliveSealedEmpty, 1],
  "--unlistable-only": [unlistableStore, 1],
  "--unlisted-only": [unlistedFolder, 1],
  "--unlistable-account-only": [unlistableAccountFolder, 1],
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
