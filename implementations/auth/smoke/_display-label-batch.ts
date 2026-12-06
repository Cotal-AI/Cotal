import assert from "node:assert/strict";
import { chatSubject, channelBucket, invokeCommand, recordsBucket, type EndpointReply, type EpCaller, type IssuedCaller, type ResolvedService } from "@cotal-ai/core";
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
  hold(): { paused: Promise<void>; release(): void; wait(): Promise<void> };
  setNarrow(tags: boolean, read: boolean): void;
  setBroadRead(names: string[]): void;
};

const batch = "label-list-many";
const id = "display-label-batch-smoke";
const hidden = Array.from({ length: 8 }, (_, index) => `batch.hidden-${index}`);
const brokenName = "batch.hidden-broken";
const phantom = "batch.phantom";

function ask(f: Fixture, c: Caller, command: string, args: Record<string, unknown>, useIssued = true): Promise<EndpointReply> {
  return invokeCommand(c.nc, f.space, c.resolved, command, args, { id, deadlineMs: 8000, noInstanceRepair: true,
    ...(useIssued ? { caller: c.issued } : {}) }).then(result => result.reply).catch((error: unknown) => ({
      v: 1, id, ok: false, error: { code: (error as NonNullable<EndpointReply["error"]>).code ?? "internal", message: (error as Error).message },
    }));
}

async function seed(f: Fixture, caller: EpCaller) {
  const { space } = f;
  const registryKey = (name: string) => `$KV.${channelBucket(space)}.${name}`;
  const labelKey = (name: string) => `$KV.cotal_display_labels_${space}.channel.${name}`;
  const phantomSubject = `cotal.${space}.chat.${"A".repeat(56)}.old.${phantom}`;
  const visibleHistory = chatSubject(space, caller.owner, caller.actor, "batch.history");
  const client = await openAuthorityClient({ server: f.server, space, dataAccount: f.dataAccount, log: console.error,
    label: "smoke:label-batch-fixture", grants: inbox => ({ publish: [phantomSubject, visibleHistory,
      ...[...hidden, brokenName].flatMap(name => [registryKey(name), labelKey(name)])], subscribe: [`_INBOX_${inbox}.>`] }) });
  const labels = Array.from({ length: 64 }, (_, index) => `${String(index).padStart(2, "0")}${"a".repeat(62)}:${"b".repeat(64)}`);
  assert.ok(Buffer.byteLength(JSON.stringify(labels)) * hidden.length > client.nc.info!.max_payload,
    "hidden label values alone must exceed the actual broker ceiling");
  const put = async (subject: string, data: unknown) => client.nc.request(subject, new TextEncoder().encode(JSON.stringify(data)), { timeout: 3000 });
  try {
    for (const channel of [...hidden, brokenName]) {
      await put(registryKey(channel), {});
      await put(labelKey(channel), channel === brokenName ? {} : { kind: "channel-display-labels", v: 1, space, channel, version: 1, labels,
        audit: { operation: "add", tag: labels.at(-1), principal: { kind: "person", ...caller } } });
    }
    await put(phantomSubject, {});
    await put(visibleHistory, {});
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

async function checkRevokedBatch(f: Fixture, observer: ReturnType<typeof observe>) {
  const gate = observer.hold();
  const pending = ask(f, f.broad, batch, { channels: [f.channel, hidden[0]] });
  let held = false;
  await Promise.race([gate.paused.then(() => { held = true; }), pending]);
  try { if (held) f.setBroadRead([hidden[0]]); }
  finally { gate.release(); }
  const reply = await pending;
  f.check("read revocation discards a batch with a previously buffered row on the same connection", held &&
    reply.error?.code === "permission-denied" && reply.data === undefined && !f.broad.nc.isClosed(), reply);
  f.setBroadRead([">"]);
}

/** Use the same names, caller, correlation and byte ceiling before and after the hidden rows exist. */
export async function checkDisplayLabelBatch(f: Fixture) {
  const { check, channel, narrow, broad } = f;
  const observer = observe(f);
  try {
    const args = { channels: [hidden[0], channel, ...hidden.slice(1), brokenName] };
    const single = await ask(f, narrow, "label-list", { channel });
    observer.seen.length = 0;
    const absent = await ask(f, narrow, batch, args);
    await seed(f, { owner: broad.issued.owner, actor: broad.issued.actor, uid: broad.issued.uid });
    const invisible = await ask(f, narrow, batch, args);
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
    const phantomSingle = await ask(f, broad, "label-list", { channel: phantom });
    const phantomBatch = await ask(f, broad, batch, { channels: [phantom] });
    check("stock principal-owner validation rejects phantom retained channel in single and batch", phantomSingle.error?.code === "not-found" &&
      phantomBatch.ok && JSON.stringify(phantomBatch.data) === '{"channels":[]}', { phantomSingle, phantomBatch });
    await checkRevokedBatch(f, observer);
    await checkBatchRefusals(f, observer);
  } finally { observer.close(); }
}

async function checkBatchRefusals(f: Fixture, observer: ReturnType<typeof observe>) {
  const { channel, narrow, check } = f;
  observer.seen.length = 0;
  for (const channels of [[channel, channel], [channel, "batch.*"], [channel, "batch..invalid"]]) {
    const reply = await ask(f, narrow, batch, { channels });
    check(`batch rejects ${channels[1]} as public bad input before discovery`, reply.error?.code === "bad-request" && observer.seen.length === 0, reply);
  }
  const legacy = await ask(f, narrow, batch, { channels: [channel] }, false);
  f.setNarrow(false, true);
  const noTags = await ask(f, narrow, batch, { channels: [channel, hidden[0]] });
  check("legacy and withdrawn tags refuse the whole batch without discovery", legacy.error?.code === "permission-denied" &&
    noTags.error?.code === "permission-denied" && observer.seen.length === 0, { legacy, noTags });
  f.setNarrow(true, true);
  observer.failAuthority();
  const unknown = await ask(f, narrow, batch, { channels: [hidden[0], channel] });
  check("unknown authority is a non-oracular failure with no discovery, not an empty reply", unknown.error?.code === "unavailable" &&
    !unknown.error.message.includes(hidden[0]!) && observer.seen.length === 0, unknown);
}
