import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chatSubject, channelBucket, epReplySubject, epRequestSubject, invokeCommand, isJetStreamMissing, parseEndpointReply, recordsBucket,
  type EndpointReply, type EpCaller, type IssuedCaller, type ResolvedService } from "@cotal-ai/core";
import { JetStreamApiCodes, jetstreamManager } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import { openAuthorityClient } from "../src/authority-client.js";

type Caller = { nc: NatsConnection; issued: IssuedCaller; resolved: ResolvedService };
type Fixture = {
  check(name: string, cond: boolean, detail?: unknown): void;
  channel: string;
  space: string;
  writer: NatsConnection;
  server: string;
  dataAccount: { pub: string; signingSeed: string };
  narrow: Caller;
  broad: Caller;
  noTags: Caller;
  hold(): { paused: Promise<void>; release(): void; wait(): Promise<void> };
  setNarrow(tags: boolean, read: boolean): void;
  setBroadRead(names: string[]): void;
};

const batch = "label-list-many";
const id = "display-label-batch-smoke";
const hidden = Array.from({ length: 8 }, (_, index) => `batch.hidden-${index}`);
const brokenName = "batch.hidden-broken";
const phantom = "batch.phantom";
const denied = "You are not authorized to use display labels on that channel.";
const timingNames = Array.from({ length: 48 }, (_, index) => `batch.timing-${index}`);
const correlation = { traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01" };

function ask(f: Fixture, c: Caller, command: string, args: Record<string, unknown>, useIssued = true): Promise<EndpointReply> {
  return invokeCommand(c.nc, f.space, c.resolved, command, args, { id, deadlineMs: 8000, noInstanceRepair: true,
    ...(useIssued ? { caller: c.issued } : {}) }).then(result => result.reply).catch((error: unknown) => ({
      v: 1, id, ok: false, error: { code: (error as NonNullable<EndpointReply["error"]>).code ?? "internal", message: (error as Error).message },
    }));
}

/** Use the advertised digests but send the input directly, so the service's own validator is graded. */
async function askBatchWire(f: Fixture, c: Caller, channels: string[], useIssued = true): Promise<EndpointReply> {
  const caller = useIssued ? c.issued : c.resolved.caller;
  const nonce = randomBytes(18).toString("base64url");
  const { endpoint, responder } = c.resolved;
  const op = { endpoint, command: batch };
  const request = epRequestSubject(f.space, { ...op, caller, nonce, route: { mode: "one" } });
  const response = epReplySubject(f.space, { endpoint, ...responder, caller, nonce });
  const contract = c.resolved.commands.get(batch)?.contract;
  if (!contract) throw new Error("batch command missing from the auth service as described to this caller");
  const body = new TextEncoder().encode(JSON.stringify({ v: 1, id, correlation,
    op: { ...op, inputDigest: contract.input.closureDigest, outputDigest: contract.output.closureDigest },
    class: "ephemeral", replyExpected: true, deadlineMs: 8000, bind: responder, args: { channels },
    from: { id: `${caller.owner}.${caller.actor}`, name: caller.actor },
  }));
  const sub = c.nc.subscribe(response, { max: 1, timeout: 8000 });
  try {
    c.nc.publish(request, body);
    for await (const msg of sub) return parseEndpointReply(msg.json());
    throw new Error("batch command did not return a reply");
  } finally { sub.unsubscribe(); }
}

async function seed(f: Fixture, caller: EpCaller) {
  const { space } = f;
  const registryKey = (name: string) => `$KV.${channelBucket(space)}.${name}`;
  const labelKey = (name: string) => `$KV.cotal_display_labels_${space}.channel.${name}`;
  const phantomSubject = `cotal.${space}.chat.${"A".repeat(56)}.old.${phantom}`;
  const visibleHistory = chatSubject(space, caller.owner, caller.actor, "batch.history");
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error,
    label: "smoke:label-batch-fixture", grants: inbox => ({ publish: [phantomSubject, visibleHistory,
      ...[...hidden, brokenName].flatMap(name => [registryKey(name), labelKey(name)]), registryKey("batch.bad-registry"),
      ...timingNames.map(registryKey)],
    subscribe: [`_INBOX_${inbox}.>`] }) });
  const labels = Array.from({ length: 64 }, (_, index) => `${String(index).padStart(2, "0")}${"a".repeat(62)}:${"b".repeat(64)}`);
  assert.ok(Buffer.byteLength(JSON.stringify(labels)) * hidden.length > client.nc.info!.max_payload,
    "hidden label values alone must exceed the actual broker ceiling");
  const put = async (subject: string, data: unknown) => client.nc.request(subject, new TextEncoder().encode(JSON.stringify(data)), { timeout: 3000 });
  try {
    for (const channel of [...hidden, brokenName]) {
      await put(registryKey(channel), {});
      if (channel === brokenName) {
        await client.nc.request(labelKey(channel), new TextEncoder().encode("{"), { timeout: 3000 });
      } else {
        await put(labelKey(channel), { kind: "channel-display-labels", v: 1, space, channel, version: 1, labels,
          audit: { operation: "add", tag: labels.at(-1), principal: { kind: "person", ...caller } } });
      }
    }
    await put(phantomSubject, {});
    await put(visibleHistory, {});
    await client.nc.request(registryKey("batch.bad-registry"), new TextEncoder().encode("{"), { timeout: 3000 });
    for (const name of timingNames) await put(registryKey(name), {});
  } finally { await client.close(); }
}

function observe(f: Fixture) {
  const original = f.writer.request;
  const labelSubject = `$JS.API.STREAM.MSG.GET.KV_cotal_display_labels_${f.space}`;
  const registrySubject = `$JS.API.STREAM.MSG.GET.KV_${channelBucket(f.space)}`;
  const routeSubject = `$JS.API.STREAM.MSG.GET.KV_${recordsBucket(f.space)}`;
  const seen: Array<{ subject: string; body: string }> = [];
  let gate: ReturnType<Fixture["hold"]> | undefined;
  let routeUnavailable = false;
  f.writer.request = async (subject, data, opts) => {
    const body = typeof data === "string" ? data : new TextDecoder().decode(data ?? new Uint8Array());
    if (subject === labelSubject || subject === registrySubject || subject.includes(".STREAM.INFO.CHAT_")) seen.push({ subject, body });
    if (routeUnavailable && subject === routeSubject) throw new Error("fixture withheld authority evidence");
    const answer = await original.call(f.writer, subject, data, opts);
    if (subject === labelSubject && body.includes(`.channel.${hidden[0]}`)) await gate?.wait();
    return answer;
  };
  return { seen, close: () => { gate?.release(); f.writer.request = original; },
    hold: () => (gate = f.hold()), failAuthority: () => { routeUnavailable = true; } };
}

async function checkAbsentEdits(f: Fixture, observer: ReturnType<typeof observe>) {
  const jsm = await jetstreamManager(f.writer);
  const bucket = `cotal_display_labels_${f.space}`;
  for (const [caller, channel, readable] of [[f.broad, "batch.invented", true], [f.narrow, "batch.unreadable", false]] as const) {
    observer.seen.length = 0;
    const listed = await ask(f, caller, "label-list", { channel });
    const edited = await ask(f, caller, "label-add", { channel, tag: "triage" });
    const reads = observer.seen.slice();
    const row = await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.channel.${channel}` })
      .catch(error => { if (!isJetStreamMissing(error, JetStreamApiCodes.NoMessageFound)) throw error; });
    f.check(`an absent ${readable ? "readable" : "unreadable"} name refuses edits and stores no label row`,
      !edited.ok && edited.error.outcome === "not-executed" &&
      edited.error.code === (readable ? "not-found" : "permission-denied") &&
      edited.error.message === (readable ? "That channel does not exist." : denied) &&
      JSON.stringify(edited.error) === JSON.stringify(listed.error) && !row && (readable || reads.length === 0), { listed, edited, reads, stored: !!row });
  }
}

async function checkRevokedBatch(f: Fixture, observer: ReturnType<typeof observe>) {
  const gate = observer.hold();
  const pending = ask(f, f.broad, batch, { channels: [f.channel, hidden[0]] });
  let held = false;
  await Promise.race([gate.paused.then(() => { held = true; }), pending]);
  try { if (held) f.setBroadRead([hidden[0]]); }
  finally { gate.release(); }
  const reply = await pending;
  f.check("read revocation discards a batch with a previously buffered row on the same connection", held &&
    reply.error?.code === "permission-denied" && reply.error.outcome === "not-executed" && reply.error.message === denied &&
    reply.data === undefined && !f.broad.nc.isClosed(), reply);
  f.setBroadRead([">"]);
}

/** Use the same names, caller, correlation and byte ceiling before and after the hidden rows exist. */
export async function checkDisplayLabelBatch(f: Fixture) {
  const { check, channel, narrow, broad } = f;
  const observer = observe(f);
  try {
    await checkAbsentEdits(f, observer);
    const names = [hidden[0]!, channel, ...hidden.slice(1), brokenName];
    const single = await ask(f, narrow, "label-list", { channel });
    observer.seen.length = 0;
    const absent = await askBatchWire(f, narrow, names);
    await seed(f, { owner: broad.issued.owner, actor: broad.issued.actor, uid: broad.issued.uid });
    const invisible = await askBatchWire(f, narrow, names);
    check("same correlation and visible bytes with absent vs oversized and unreadable hidden rows", absent.ok && invisible.ok &&
      JSON.stringify(absent) === JSON.stringify(invisible) && JSON.stringify(invisible.data) === JSON.stringify({ channels: [single.data] }), { absent, invisible });
    check("unreadable names make zero registry, history or display label reads", absent.ok &&
      observer.seen.filter(mark => [...hidden, brokenName].some(name => mark.body.includes(name))).length === 0 &&
      observer.seen.filter(mark => mark.subject.includes(".MSG.GET.KV_cotal_display_labels_")).length === 2, observer.seen);
    const visible = await ask(f, broad, batch, { channels: [hidden[0], "batch.history", channel, "batch.absent"] });
    const data = visible.data as { channels?: Array<{ channel: string; labelVersion: number; labels: string[] }> } | undefined;
    check("authorized control sees the same labeled row and retained-only channel in request order", visible.ok &&
      data?.channels?.map(row => row.channel).join() === [hidden[0], "batch.history", channel].join() &&
      data.channels[0]?.labels.length === 64 && data.channels[1]?.labelVersion === 0, visible);
    const oversize = await ask(f, broad, batch, { channels: [channel, ...hidden] });
    check("visible-only overflow refuses the whole batch with its own detail", oversize.error?.code === "resource-exhausted" &&
      oversize.error.details?.some(detail => detail.kind === "ai.cotal.tags.channel-label-batch-limit") === true && oversize.data === undefined, oversize);
    const broken = await ask(f, broad, batch, { channels: [channel, brokenName] });
    check("unavailable visible label evidence fails the entire call without a named channel", broken.error?.code === "unavailable" &&
      !broken.error.message.includes(brokenName) && broken.data === undefined, broken);
    const brokenEdit = await ask(f, broad, "label-add", { channel: brokenName, tag: "triage" });
    check("an undecodable label record refuses edits to the named channel", brokenEdit.error?.code === "failed-precondition" &&
      brokenEdit.error.outcome === "not-executed" &&
      brokenEdit.error.message === `The display label record for #${brokenName} could not be read.`, brokenEdit);
    const healthy = await ask(f, broad, batch, { channels: [channel] });
    check("a different batch can still read a healthy channel after a corrupt row refuses",
      healthy.ok && JSON.stringify(healthy.data) === JSON.stringify({ channels: [single.data] }), healthy);
    const phantomSingle = await ask(f, broad, "label-list", { channel: phantom });
    const phantomBatch = await ask(f, broad, batch, { channels: [phantom] });
    check("stock principal-owner validation rejects phantom retained channel in single and batch", phantomSingle.error?.code === "not-found" &&
      phantomBatch.ok && JSON.stringify(phantomBatch.data) === '{"channels":[]}', { phantomSingle, phantomBatch });
    const invalidRegistry = await ask(f, broad, "label-list", { channel: "batch.bad-registry" });
    const invalidRegistryBatch = await ask(f, broad, batch, { channels: ["batch.bad-registry", channel] });
    check("an undecodable channel card is absent from both single and batch discovery",
      invalidRegistry.error?.code === "not-found" && invalidRegistry.error.outcome === "not-executed" &&
      invalidRegistryBatch.ok && JSON.stringify(invalidRegistryBatch.data) === JSON.stringify({ channels: [single.data] }),
      { invalidRegistry, invalidRegistryBatch });
    const empty = await ask(f, narrow, batch, { channels: [hidden[0]] });
    check("a valid batch with only unreadable names returns an empty result", empty.ok &&
      JSON.stringify(empty.data) === '{"channels":[]}', empty);
    await checkRevokedBatch(f, observer);
    const request = [channel, "batch.history", ...timingNames];
    for (let attempt = 1; attempt <= 3; attempt++) {
      const start = performance.now();
      const measured = await askBatchWire(f, broad, request);
      const elapsedMs = Math.round(performance.now() - start);
      console.log(`  50 readable names, batch ${attempt}/3: ${elapsedMs} ms`);
      check(`50 readable-name batch ${attempt}/3 completes within the deadline`, measured.ok && elapsedMs < 8_000 &&
        JSON.stringify((measured.data as { channels: Array<{ channel: string }> }).channels.map(row => row.channel)) === JSON.stringify(request), measured);
    }
    await checkBatchRefusals(f, observer);
  } finally { observer.close(); }
}

async function checkBatchRefusals(f: Fixture, observer: ReturnType<typeof observe>) {
  const { channel, narrow, check } = f;
  observer.seen.length = 0;
  const boundary = Array.from({ length: 49 }, (_, index) => `batch.absent-${index}`);
  for (const [label, channels] of [["duplicates", [channel, channel]], ["pattern", [channel, "batch.*"]],
    ["empty segment", [channel, "batch..invalid"]], ["empty array", []], ["51 names", [channel, "extra", ...boundary]]] as const) {
    const reply = await askBatchWire(f, narrow, [...channels]);
    check(`batch rejects ${label} as public bad input before discovery`, reply.error?.code === "bad-request" && observer.seen.length === 0, reply);
  }
  const full = await askBatchWire(f, narrow, [channel, ...boundary]);
  check("batch accepts 50 uniquely named channels and omits the unreadable ones", full.ok &&
    (full.data as { channels: unknown[] }).channels.length === 1, full);
  observer.seen.length = 0;
  const legacy = await ask(f, narrow, batch, { channels: [channel] }, false);
  const neverGranted = await ask(f, f.noTags, batch, { channels: [channel] });
  f.setNarrow(false, true);
  const noTags = await ask(f, narrow, batch, { channels: [channel, hidden[0]] });
  check("broker refuses the legacy and never-granted batch; auth refuses withdrawn tags, without discovery",
    legacy.error?.code === "permission-denied" && legacy.error.message.includes("REFUSED BY THE BROKER") &&
    neverGranted.error?.code === "permission-denied" && neverGranted.error.message.includes("REFUSED BY THE BROKER") &&
    noTags.error?.code === "permission-denied" && noTags.error.outcome === "not-executed" && noTags.error.message === denied && observer.seen.length === 0,
    { legacy, neverGranted, noTags });
  f.setNarrow(true, true);
  observer.failAuthority();
  const unknown = await ask(f, narrow, batch, { channels: [hidden[0], channel] });
  check("unknown authority is a non-oracular failure with no discovery, not an empty reply", unknown.error?.code === "unavailable" &&
    !unknown.error.message.includes(hidden[0]!) && observer.seen.length === 0, unknown);
}

/** Count the same broker reads as the hidden-channel controls. */
export async function checkManagedLabelReads(writer: NatsConnection, space: string, channel: string, managed: Caller, check: Fixture["check"], path: string) {
  const original = writer.request;
  const seen: string[] = [];
  writer.request = async (subject, data, opts) => {
    if (subject === `$JS.API.STREAM.MSG.GET.KV_cotal_display_labels_${space}` ||
        subject === `$JS.API.STREAM.MSG.GET.KV_${channelBucket(space)}` || subject.includes(".STREAM.INFO.CHAT_")) seen.push(subject);
    return original.call(writer, subject, data, opts);
  };
  try {
    for (const command of ["label-list", batch]) {
      const args = command === batch ? { channels: [channel, "batch.absent"] } : { channel };
      const reply = await invokeCommand(managed.nc, space, managed.resolved, command, args, { caller: managed.issued, noInstanceRepair: true, deadlineMs: 8000 });
      check(`managed ${command} (${path}) refuses before any store or channel read`, !reply.reply.ok &&
        reply.reply.error?.code === "permission-denied" && reply.reply.error.outcome === "not-executed" &&
        reply.reply.error.message === denied && seen.length === 0, { reply: reply.reply, reads: seen.slice() });
    }
  } finally { writer.request = original; }
}
