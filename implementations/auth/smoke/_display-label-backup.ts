import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { jetstream, JetStreamApiError, jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { chatStream, chatSubject, channelBucket, DISPLAY_LABEL_KEY_PREFIX, displayLabelBucket, displayLabelStream,
  isStreamNotFound, validateCanonicalBackupStreamConfig, type EndpointReply, type EpCaller } from "@cotal-ai/core";
import type { BackupManifest } from "../../cli/src/lib/backup-artifact.js";
import { readMaintenanceJournal } from "@cotal-ai/workspace";
import { signedConnector } from "../../../packages/core/smoke/_snapshot-ack.js";
import { openAuthorityClient } from "../src/authority-client.js";
import { dataAccountAuth } from "../src/store.js";
import { readJson } from "./_display-label-json.js";

type Cli = (...args: string[]) => Promise<{ code: number; out: string; stdout: string; stderr: string }>;
type Check = (name: string, cond: boolean, detail?: unknown) => void;

function labelBackupFixture(opts: Pick<Parameters<typeof openAuthorityClient>[0], "server" | "space" | "dataAccount"> & {
  channel: string; cli: Cli; directory: string; check: Check;
}) {
  const { space, channel, cli, check } = opts;
  const stream = displayLabelStream(space);
  const subject = `$KV.${displayLabelBucket(space)}.${DISPLAY_LABEL_KEY_PREFIX}${channel}`;
  const inspect = async <T>(use: (jsm: JetStreamManager) => Promise<T>) => {
    const client = await openAuthorityClient({ ...opts, log: console.error, label: "smoke:label-backup-reader",
      grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.${stream}`],
        subscribe: [`_INBOX_${id}.>`] }) });
    try { return await use(await jetstreamManager(client.nc)); }
    finally { await client.close(); }
  };
  const succeed = async (...args: string[]) => {
    const result = await cli(...args);
    assert.equal(result.code, 0, result.out);
    return result;
  };
  const command = async (...args: string[]) => (await succeed(...args)).out;
  const json = async (place: string, ...args: string[]) => readJson(await succeed(...args), place);
  return {
    inspect, command, json, stream, subject,
    async backup(name: string, ...args: string[]) {
      const path = join(opts.directory, name);
      await command("backup", "create", path, ...args);
      const manifest: BackupManifest = JSON.parse(readFileSync(join(path, "manifest.json"), "utf8"));
      return { path, manifest };
    },
    async checkFirstWrite() {
      const reply = await json("first labelled write", "tags", "add", channel, "before-cut", "--json");
      assert.deepEqual(reply.result, { action: "add", channel, labelVersion: 1, status: "stored" });
      const { state, config } = await inspect(async jsm => {
        const info = await jsm.streams.info(stream);
        const row = await jsm.streams.getMessage(stream, { last_by_subj: subject });
        assert.deepEqual(row?.json<{ labels: string[] }>().labels, ["before-cut"]);
        assert.equal(row?.seq, info.state.last_seq);
        return info;
      });
      const canonical = validateCanonicalBackupStreamConfig(space, stream, { ...config });
      check("a never-restored placement accepts the first authorized edit and creates one canonical row", state.messages === 1 && state.bytes > 0);
      return { state, canonical };
    },
  };
}

export async function checkDisplayLabelBackup(opts: Parameters<typeof labelBackupFixture>[0]) {
  const fixture = labelBackupFixture(opts);
  const { state, canonical } = await fixture.checkFirstWrite();
  await fixture.command("down", "--preserve-state");
  const { manifest } = await fixture.backup("labels-full");
  const snapshots = manifest.streams.filter(record => record.stream === fixture.stream);
  const files = manifest.files.filter(file => file.kind === "snapshot" && file.stream === fixture.stream);
  opts.check("a full v4 archive takes exactly one snapshot of the shipped label bucket", manifest.format === "cotal-space-backup/v4" &&
    manifest.displayLabels === "snapshot" && manifest.selection === "full" && snapshots.length === 1 && files.length === 1 &&
    snapshots[0]?.snapshot === files[0]?.path && files[0]!.size > 0 && snapshots[0]?.state.messages === state.messages &&
    snapshots[0]?.state.bytes === state.bytes && snapshots[0]?.state.last_seq === state.last_seq &&
    isDeepStrictEqual(snapshots[0]?.config, canonical), { snapshots, files });
}

type PairedOptions = Parameters<typeof labelBackupFixture>[0] & {
  root: string;
  refused: () => Promise<EndpointReply>;
  purge: (channel: string) => Promise<{ ok: boolean; data?: unknown }>;
  caller: EpCaller;
  idpUrl: string;
};

export async function checkPairedLabelRestore(opts: PairedOptions) {
  const { space, check } = opts;
  const fixture = labelBackupFixture(opts);
  const { inspect, stream, subject, command, backup } = fixture;
  const cut = () => command("down", "--preserve-state");
  const stop = () => command("down", "--yes");
  const start = () => command("up", "--detach", "--user-auth", "--idp", opts.idpUrl, "--server", opts.server, "--space", space);
  const restore = (path: string) => command("backup", "restore", path, "--json");
  const retire = async () => {
    const journal = readMaintenanceJournal(opts.root);
    assert.ok(journal?.state === "active");
    await command("backup", "cleanup-fallback", journal.restore.attemptId, "--yes", "--discard-history");
  };

  const noBucket = await inspect(jsm => jsm.streams.info(stream).then(() => false, isStreamNotFound));
  check("a launched never-restored space has no label stream before its first edit", noBucket);
  await cut();
  const absent = await backup("labels-absent");
  check("real v4 backup from a space without a bucket records absence", absent.manifest.format === "cotal-space-backup/v4" &&
    absent.manifest.displayLabels === "absent" && !absent.manifest.streams.some(record => record.stream === stream));
  await command("up", "--detach");
  const { state } = await fixture.checkFirstWrite();
  await command("send", "--channel", opts.channel, "retained before label restore", "--space", space);
  const before = await inspect(jsm => readSavedLabels(jsm, stream, subject));
  const oldWrite = await admitOldWrite(opts, fixture, before);
  await cut();
  const full = await backup("labels-paired-full");
  const registry = await backup("labels-paired-registry", "--only", "registry");
  assert.equal(registry.manifest.displayLabels, "omitted");
  assert.ok(full.manifest.sourceCutAt);
  const recorded = new Date(full.manifest.sourceCutAt).toISOString();
  assert.equal(full.manifest.displayLabels, "snapshot");
  assert.equal(full.manifest.streams.find(record => record.stream === stream)?.state.last_seq, state.last_seq);
  await restore(full.path);
  await checkFullRestore(opts, fixture, before, recorded, "full restore");
  await checkRestoredPurge(opts, fixture, "full restore");
  await checkRestoredPurgeEmpty(opts, fixture, "full restore");
  await oldWrite();
  await stop();
  await start();
  await checkFullRestore(opts, fixture, before, recorded, "broker and auth restart");
  await checkRestoredPurge(opts, fixture, "broker and auth restart");
  await checkRestoredPurgeEmpty(opts, fixture, "broker and auth restart");
  await retire();
  await cut();
  await restore(full.path);
  await checkFullRestore(opts, fixture, before, recorded, "second restore of the same archive");
  await checkRestoredPurge(opts, fixture, "second restore");
  await checkRestoredPurgeEmpty(opts, fixture, "second restore");
  await retire();
  for (const [label, { path }] of [["registry-only archive", registry], ["v4 archive without a bucket", absent]] as const) {
    await cut();
    await restore(path);
    const value = (await fixture.json("list after a restore", "tags", "list", opts.channel, "--json")).result;
    const actual = await inspect(jsm => readSavedLabels(jsm, stream, subject));
    check(`${label} reads as empty read-only history`, isDeepStrictEqual(value, { action: "list", channel: opts.channel,
      labelVersion: 0, labels: [], restore: { restored: true, readOnly: true, history: "empty", cut: null } }) &&
      actual.sealed && actual.messages === 0 && actual.bytes === 0 && actual.last_seq === 0 && actual.row === null, { value, actual });
    await retire();
  }
}

async function readSavedLabels(jsm: JetStreamManager, stream: string, subject: string) {
  const { config, state: { messages, bytes, last_seq } } = await jsm.streams.info(stream);
  const message = messages ? await jsm.streams.getMessage(stream, { last_by_subj: subject }) : null;
  return { sealed: config.sealed === true, messages, bytes, last_seq, row: message ? Buffer.from(message.data).toString("base64") : null };
}

async function checkFullRestore(opts: PairedOptions, fixture: ReturnType<typeof labelBackupFixture>,
  before: Awaited<ReturnType<typeof readSavedLabels>>, cut: string, phase: string) {
  const { check, channel } = opts;
  const { inspect, stream, subject } = fixture;
  const result = (await fixture.json("list of a restored space", "tags", "list", channel, "--json")).result;
  check(`${phase}: a signed-in person reads the saved value and archive cut`, isDeepStrictEqual(result, { action: "list", channel,
    labelVersion: 1, labels: ["before-cut"], restore: { restored: true, readOnly: true, history: "snapshot", cut } }), result);
  const refused = await opts.refused();
  check(`${phase}: a person without read sees precisely the ordinary refusal`, !refused.ok && refused.data === undefined &&
    isDeepStrictEqual(refused.error, { code: "permission-denied", outcome: "not-executed",
      message: "You are not authorized to use display labels on that channel." }), refused);
  const edit = await opts.cli("tags", "add", channel, "after-cut", "--json");
  const failure = readJson(edit, "edit of a restored space");
  const actual = await inspect(jsm => readSavedLabels(jsm, stream, subject));
  check(`${phase}: fresh authorized edit is refused and preserves byte-identical history`, edit.code === 2 &&
    failure.error?.message === "Display labels are read-only in this restored space." && failure.error.cause?.code === "failed-precondition" &&
    failure.error.cause.outcome === "not-executed" && isDeepStrictEqual(actual, { ...before, sealed: true }), { failure, actual });
  console.log(`${phase}: ${JSON.stringify(result)}`);
}

async function admitOldWrite(opts: PairedOptions, fixture: ReturnType<typeof labelBackupFixture>, before: Awaited<ReturnType<typeof readSavedLabels>>) {
  const { inspect, stream, subject } = fixture;
  const name = "smoke_held_label_write";
  const dial = await signedConnector(dataAccountAuth(opts.space, opts.dataAccount), name, {
    pub: { allow: [subject] }, sub: { allow: [`_INBOX_${name}.>`] },
  });
  const old = await dial(opts.server);
  try {
    await assert.rejects(() => jetstream(old).publish(subject, new Uint8Array(), { expect: { lastSubjectSequence: 0 } }),
      (error: unknown) => error instanceof JetStreamApiError && /wrong last sequence/i.test(error.message));
  } finally { await old.close(); }
  assert.ok(before.row);
  const payload = Buffer.from(before.row, "base64");
  const expectedRevision = before.last_seq;
  return async () => {
    const nc = await dial(opts.server);
    try {
      const error = await jetstream(nc).publish(subject, payload, { expect: { lastSubjectSequence: expectedRevision } })
        .then(() => null, (err: unknown) => err);
      const actual = await inspect(jsm => readSavedLabels(jsm, stream, subject));
      opts.check("the saved pre-cut CAS released with its old credential cannot change the restored rows",
        error instanceof JetStreamApiError && /sealed/i.test(error.message) && isDeepStrictEqual(actual, { ...before, sealed: true }), error);
    } finally { await nc.close(); }
  };
}

async function checkRestoredPurge(opts: PairedOptions, fixture: ReturnType<typeof labelBackupFixture>, phase: string) {
  const { space, channel } = opts;
  const stream = chatStream(space);
  const bucket = channelBucket(space);
  const subject = chatSubject(space, opts.caller.owner, opts.caller.actor, channel);
  const card = `$KV.${bucket}.${channel}`;
  const reader = await openAuthorityClient({ ...opts, log: console.error, label: "smoke:purge-observation",
    grants: id => ({ publish: ["$JS.API.INFO", `$JS.API.STREAM.INFO.${stream}`, `$JS.API.STREAM.MSG.GET.KV_${bucket}`],
      subscribe: [`_INBOX_${id}.>`] }) });
  try {
    const jsm = await jetstreamManager(reader.nc);
    const observe = async () => {
      const { state } = await jsm.streams.info(stream, { subjects_filter: subject });
      const row = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: card });
      const labels = await fixture.inspect(label => readSavedLabels(label, fixture.stream, fixture.subject));
      return { retained: state.subjects?.[subject], card: row && Buffer.from(row.data).toString("base64"), labels };
    };
    const before = await observe();
    const purge = await opts.cli("channel", "remove", channel, "--purge", "--yes", "--space", space, "--plain");
    const after = await observe();
    opts.check(`${phase}: production purger refuses restored labels before changing history, card or labels`, purge.code === 2 &&
      purge.out.includes("Display labels are read-only in this restored space. Nothing was removed.") && before.retained === 1 && !!before.card &&
      isDeepStrictEqual(after, before), { purge, before, after });
  } finally { await reader.close(); }
}

async function checkRestoredPurgeEmpty(opts: PairedOptions, fixture: ReturnType<typeof labelBackupFixture>, phase: string) {
  const name = "purge.empty";
  const before = await fixture.inspect(jsm => jsm.streams.info(fixture.stream));
  await fixture.command("channel", "set", name, "--desc", "No saved labels", "--space", opts.space);
  await fixture.command("send", "--channel", name, "retained without labels", "--space", opts.space);
  const direct = await opts.purge(name);
  const unwritten = await fixture.inspect(jsm => jsm.streams.info(fixture.stream));
  opts.check(`${phase}: the label-purge reply for an empty restored channel is exactly {channel, result}`, direct.ok &&
    isDeepStrictEqual(direct.data, { channel: name, result: "restored-empty" }) && isDeepStrictEqual(unwritten.state, before.state), direct);
  const purge = await opts.cli("channel", "remove", name, "--purge", "--yes", "--space", opts.space, "--plain");
  const after = await fixture.inspect(jsm => jsm.streams.info(fixture.stream));
  opts.check(`${phase}: production purger deletes history and metadata for an absent label key without writing`, purge.code === 0 &&
    purge.out.includes("Display labels: none (restored store is read-only).") && /History:\s+1 retained messages purged/.test(purge.out) &&
    /Metadata:\s+removed/.test(purge.out) && isDeepStrictEqual(after.state, before.state), { purge, after });
}
