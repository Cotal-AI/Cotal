import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { jetstream, JetStreamApiError, jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { DISPLAY_LABEL_KEY_PREFIX, DISPLAY_LABEL_RESTORE_EMPTY, DISPLAY_LABEL_RESTORE_PREFIX, DISPLAY_LABEL_RESTORE_UNKNOWN_CUT,
  displayLabelBucket, displayLabelStream, displayLabelStreamConfig, invokeCommand, isPublishPermissionDenied, isStreamNotFound,
  type IssuedCaller, type ResolvedService } from "@cotal-ai/core";
import { openAuthorityClient } from "../src/authority-client.js";

type Caller = { nc: NatsConnection; issued: IssuedCaller; resolved: ResolvedService };
type Check = (name: string, cond: boolean, detail?: unknown) => void;
type Options = Pick<Parameters<typeof openAuthorityClient>[0], "server" | "space" | "dataAccount"> & {
  first: Caller; second: Caller; writer: NatsConnection; check: Check; channel: string;
  setFirst: (tags: boolean, read: boolean) => void;
  edits: boolean;
};

const cut = "2026-10-12T10:20:30.456Z";
const unavailable = { code: "unavailable", message: "The display label state could not be read.",
  details: [{ kind: "ai.cotal.tags.channel-label-read-failed" }], outcome: "not-executed" };
const denied = { code: "permission-denied", message: "You are not authorized to use display labels on that channel.", outcome: "not-executed" };
const readOnly = { code: "failed-precondition", message: "Display labels are read-only in this restored space.",
  details: [{ kind: "ai.cotal.tags.channel-label-restored-read-only" }], outcome: "not-executed" };

async function labelState(jsm: JetStreamManager, stream: string, subject: string) {
  const { config, state: { messages, bytes, last_seq } } = await jsm.streams.info(stream);
  const row = messages ? await jsm.streams.getMessage(stream, { last_by_subj: subject }) : null;
  return { config, messages, bytes, last_seq, row: row && { seq: row.seq, data: Buffer.from(row.data) } };
}

export async function checkRestoredLabelReads(opts: Options) {
  const { space, first, second, check, channel, writer } = opts;
  const stream = displayLabelStream(space);
  const subject = `$KV.${displayLabelBucket(space)}.${DISPLAY_LABEL_KEY_PREFIX}${channel}`;
  const info = `$JS.API.STREAM.INFO.${stream}`;
  const admin = await openAuthorityClient({ ...opts, log: console.error, label: "smoke:label-restore-fixture",
    grants: id => ({ publish: ["$JS.API.INFO", subject, ...["INFO", "CREATE", "UPDATE", "DELETE", "MSG.GET"].map(verb => `$JS.API.STREAM.${verb}.${stream}`)],
      subscribe: [`_INBOX_${id}.>`] }) });
  const call = async (caller: Caller, names?: string[]) => (await invokeCommand(caller.nc, space, caller.resolved,
    names ? "label-list-many" : "label-list", names ? { channels: names } : { channel },
    { caller: caller.issued, noInstanceRepair: true, deadlineMs: 8000 })).reply;
  try {
    const jsm = await jetstreamManager(admin.nc);
    const original = await labelState(jsm, stream, subject);
    const row = original.row;
    assert.ok(row);
    const record = JSON.parse(row.data.toString()) as { version: number; labels: string[] };
    const expected = { channel, labelVersion: record.version, labels: record.labels };
    const configure = async (sealed: boolean, description: string, empty = false, foreign = false) => {
      assert.equal(await jsm.streams.delete(stream), true);
      const config = displayLabelStreamConfig(space);
      await jsm.streams.add(foreign ? { ...config, max_msgs: 100 } : config);
      if (!empty) await jetstream(admin.nc).publish(subject, row.data);
      const next = { ...config, sealed, description };
      if (sealed || description) await jsm.streams.update(stream, next);
    };
    const configureFull = async (labels: string[]) => {
      assert.equal(await jsm.streams.delete(stream), true);
      const config = displayLabelStreamConfig(space);
      await jsm.streams.add(config);
      const { owner, actor, uid } = first.issued;
      await jetstream(admin.nc).publish(subject, JSON.stringify({ kind: "channel-display-labels", v: 1, space, channel, version: 70, labels,
        audit: { operation: "add", tag: labels.at(-1), principal: { kind: "person", owner, actor, uid } } }));
      const next = { ...config, sealed: true, description: `${DISPLAY_LABEL_RESTORE_PREFIX}${cut}` };
      await jsm.streams.update(stream, next);
    };
    const ordinary = await call(first);
    check("a never-restored label reply omits restore", ordinary.ok && isDeepStrictEqual(ordinary.data, expected), ordinary);
    const ordinaryBatch = await call(first, [channel]);
    check("a never-restored batch omits restore", ordinaryBatch.ok && isDeepStrictEqual(ordinaryBatch.data, { channels: [expected] }), ordinaryBatch);
    assert.equal(await jsm.streams.delete(stream), true);
    const absent = await call(first);
    const absentStill = await jsm.streams.info(stream).then(() => false, isStreamNotFound);
    check("a never-restored list with no bucket omits restore and does not create one", absentStill && absent.ok &&
      isDeepStrictEqual(absent.data, { channel, labelVersion: 0, labels: [] }), absent);
    await jsm.streams.add(displayLabelStreamConfig(space));
    for (const [description, history, recorded] of [[`${DISPLAY_LABEL_RESTORE_PREFIX}${cut}`, "snapshot", cut],
      [DISPLAY_LABEL_RESTORE_UNKNOWN_CUT, "snapshot", null], [DISPLAY_LABEL_RESTORE_EMPTY, "empty", null]] as const) {
      await configure(true, description, history === "empty");
      const before = await labelState(jsm, stream, subject);
      const restore = { restored: true, readOnly: true, history, cut: recorded };
      const value = history === "empty" ? { channel, labels: [], labelVersion: 0 } : expected;
      const single = await call(first);
      const batch = await call(first, [channel]);
      const unchanged = isDeepStrictEqual(await labelState(jsm, stream, subject), before);
      check(`sealed ${description}: list and batch report restore and leave the stream unchanged`,
        single.ok && isDeepStrictEqual(single.data, { ...value, restore }) && batch.ok &&
        isDeepStrictEqual(batch.data, { channels: [value], restore }) && unchanged,
        { single, batch });
      if (single.ok && batch.ok) console.log("Restored label replies:", JSON.stringify({ single: single.data, batch: batch.data }));
    }
    opts.setFirst(false, true);
    const noTags = await call(first);
    opts.setFirst(true, false);
    const noRead = await call(first);
    const emptyBatch = await call(first, [channel, "missing.label.channel"]);
    check("tags withdrawal and read withdrawal preserve the exact single-list refusal on restore", [noTags, noRead].every(reply =>
      !reply.ok && reply.data === undefined && isDeepStrictEqual(reply.error, denied)), { noTags, noRead });
    check("a batch with no visible channel has restore only at the top level", emptyBatch.ok && isDeepStrictEqual(emptyBatch.data,
      { channels: [], restore: { restored: true, readOnly: true, history: "empty", cut: null } }), emptyBatch);
    for (const [sealed, description, foreign] of [[true, "unrecognized seal", false], [false, DISPLAY_LABEL_RESTORE_EMPTY, false],
      [false, "", true], [false, "", false]] as const) {
      await configure(sealed, description, false, foreign);
      const before = await labelState(jsm, stream, subject);
      const request = writer.request;
      let failedInfo = 0;
      const unreadable = !sealed && !description && !foreign;
      if (unreadable) writer.request = async (subject, data, options) => {
        if (subject !== info) return request.call(writer, subject, data, options);
        failedInfo++;
        throw new Error("fixture withheld exact stream INFO");
      };
      try {
        const single = await call(second);
        const batch = await call(second, [channel]);
        const afterReads = await labelState(jsm, stream, subject);
        check(`invalid label stream: ${description || (foreign ? "foreign config" : "unreadable INFO")}`,
          [single, batch].every(reply => !reply.ok && reply.data === undefined && isDeepStrictEqual(reply.error, unavailable)) &&
          (!unreadable || failedInfo === 2) && isDeepStrictEqual(afterReads, before), { single, batch, failedInfo });
        if (opts.edits) {
          const edit = (await invokeCommand(second.nc, space, second.resolved, "label-add", { channel, tag: "new" },
            { caller: second.issued, noInstanceRepair: true, deadlineMs: 8000 })).reply;
          check(`invalid label stream refuses edits before any effect: ${description || (foreign ? "foreign config" : "unreadable INFO")}`,
            !edit.ok && edit.data === undefined && isDeepStrictEqual(edit.error, unavailable) &&
            (!unreadable || failedInfo === 3) && isDeepStrictEqual(await labelState(jsm, stream, subject), before), edit);
        }
      } finally { writer.request = request; }
    }
    if (opts.edits) await checkRestoredFullSet(opts, { jsm, stream, subject, configure: configureFull });
    await configure(true, `${DISPLAY_LABEL_RESTORE_PREFIX}${cut}`);
    const complete = await labelState(jsm, stream, subject);
    await checkIncompleteLabelInfo(opts, info, jsm, subject, () => call(second), complete);
    if (opts.edits) {
      opts.setFirst(true, true);
      await checkRestoredEdits(opts, jsm, subject, record.labels[0]!);
    }
  } finally { opts.setFirst(true, true); await admin.close(); }
}

async function checkIncompleteLabelInfo({ writer, check, space }: Options, info: string, jsm: JetStreamManager, subject: string,
  list: () => Promise<import("@cotal-ai/core").EndpointReply>, before: Awaited<ReturnType<typeof labelState>>) {
  const original = writer.request;
  let shortened = 0;
  writer.request = async (target, data, options) => {
    const msg = await original.call(writer, target, data, options);
    if (target !== info) return msg;
    const reply = msg.json<{ config: Record<string, unknown> }>();
    assert.ok(Array.isArray(reply.config.subjects));
    delete reply.config.subjects;
    shortened++;
    return { ...msg, data: Buffer.from(JSON.stringify(reply)), json: <T>() => reply as T };
  };
  try {
    const reply = await list();
    const after = await labelState(jsm, displayLabelStream(space), subject);
    check("a truncated leader INFO cannot supply missing canonical config or expose restore history", shortened === 1 &&
      !reply.ok && isDeepStrictEqual(reply.error, unavailable) && isDeepStrictEqual(after, before), reply);
  } finally { writer.request = original; }
}

async function checkRestoredEdits({ check, space, first, channel, writer, setFirst }: Options, jsm: JetStreamManager, subject: string, present: string) {
  const stream = displayLabelStream(space);
  const before = await labelState(jsm, stream, subject);
  assert.ok(before.row);
  const edit = async (command: string, tag: string) => (await invokeCommand(first.nc, space, first.resolved,
    command, { channel, tag }, { caller: first.issued, noInstanceRepair: true, deadlineMs: 8000 })).reply;
  const original = writer.request;
  let writeRequests = 0;
  writer.request = async (name, data, options) => {
    if (name.startsWith(`$KV.${displayLabelBucket(space)}.`)) writeRequests++;
    return original.call(writer, name, data, options);
  };
  try {
    for (const [command, tag] of [["label-add", "fresh"], ["label-add", present], ["label-remove", present],
      ["label-remove", "absent"], ["label-set", "state:changed"], ["label-claim", "state:changed"]] as const) {
      const reply = await edit(command, tag);
      const after = await labelState(jsm, stream, subject);
      check(`restored ${command} ${tag} refuses before any write and leaves the exact row`, !reply.ok &&
        isDeepStrictEqual(reply.error, readOnly) && writeRequests === 0 && isDeepStrictEqual(after, before), reply);
    }
    setFirst(true, false);
    const reply = await edit("label-add", "fresh");
    check("a restored edit without channel read preserves the ordinary denial", !reply.ok && isDeepStrictEqual(reply.error, denied) &&
      writeRequests === 0 && isDeepStrictEqual(await labelState(jsm, stream, subject), before), reply);
  } finally { writer.request = original; setFirst(true, true); }

  const absent = `$KV.${displayLabelBucket(space)}.${DISPLAY_LABEL_KEY_PREFIX}absent.row`;
  const js = jetstream(writer);
  const body = Buffer.from("fresh write that must not reach sealed storage");
  for (const [name, attempt] of [["key publish", () => js.publish(subject, body)],
    ["expected-revision write", () => js.publish(subject, body, { expect: { lastSubjectSequence: before.row!.seq } })],
    ["absent-key create", () => js.publish(absent, body, { expect: { lastSubjectSequence: 0 } })]] as const) {
    const refusal = await attempt().then(() => null, (error: unknown) => error);
    check(`the broker seal refuses the service credential's ${name}`, refusal instanceof JetStreamApiError &&
      /sealed/i.test(refusal.message) && isDeepStrictEqual(await labelState(jsm, stream, subject), before), refusal);
  }
  for (const verb of ["DELETE", "UPDATE", "PURGE"]) {
    const refusal = await writer.request(`$JS.API.STREAM.${verb}.${stream}`, undefined, { timeout: 2000 })
      .then(() => null, (error: unknown) => error);
    check(`the broker denies the service credential's STREAM.${verb} permission`, isPublishPermissionDenied(refusal) &&
      isDeepStrictEqual(await labelState(jsm, stream, subject), before), refusal);
  }
  const create = await (await jetstreamManager(writer)).streams.add(displayLabelStreamConfig(space))
    .then(() => null, (error: unknown) => error);
  check("the broker cannot replace the existing sealed stream through the service's create grant",
    create instanceof JetStreamApiError && /sealed|already|match/i.test(create.message) &&
    isDeepStrictEqual(await labelState(jsm, stream, subject), before), create);
}

/** A restored set already at the 64-label limit answers the read-only refusal, never the limit. */
async function checkRestoredFullSet({ check, space, first, channel, writer, setFirst }: Options, f: { jsm: JetStreamManager; stream: string; subject: string;
  configure(labels: string[]): Promise<void> }) {
  const labels = Array.from({ length: 64 }, (_, index) => `${String(index).padStart(2, "0")}a:b`);
  await f.configure(labels);
  setFirst(true, true);
  const before = await labelState(f.jsm, f.stream, f.subject);
  const original = writer.request;
  let writes = 0;
  writer.request = async (name, data, options) => {
    if (name.startsWith(`$KV.${displayLabelBucket(space)}.`)) writes++;
    return original.call(writer, name, data, options);
  };
  try {
    const reply = (await invokeCommand(first.nc, space, first.resolved, "label-add", { channel, tag: "99z:new" },
      { caller: first.issued, noInstanceRepair: true, deadlineMs: 8000 })).reply;
    check("a restored channel already holding 64 labels answers read-only for a new label, not the limit", !reply.ok && reply.data === undefined &&
      isDeepStrictEqual(reply.error, readOnly) && writes === 0 && isDeepStrictEqual(await labelState(f.jsm, f.stream, f.subject), before), reply);
  } finally { writer.request = original; }
}
