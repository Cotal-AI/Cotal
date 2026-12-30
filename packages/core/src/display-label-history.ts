import { jetstreamManager, type JetStreamManager, type StoredMsg } from "@nats-io/jetstream";
import type { NatsConnection } from "@nats-io/transport-node";
import type { DisplayLabelRestore } from "./display-label-contract.js";
import { readDisplayLabelStream } from "./display-label-kv.js";
import { decodeDisplayLabelRecord, displayLabelChannel } from "./display-label-record.js";
import { isJetStreamMissing } from "./jetstream-missing.js";
import { token } from "./subject-grammar.js";
import { DISPLAY_LABEL_KEY_PREFIX, displayLabelBucket, displayLabelStream } from "./subjects.js";

const STREAM_MESSAGE_NOT_FOUND = 10037;

/** Where a reader stands in one space's label store. `store` names the store and is only ever compared. */
export type DisplayLabelPosition = { store: string; seq: number };
export type DisplayLabelAuthor = { kind: "person" | "agent" | "endpoint-caller"; owner: string; actor: string; uid: string };
export type DisplayLabelChange = { seq: number; at: string; channel: string; version: number } & (
  { operation: "add" | "remove" | "set"; tag: string; author: DisplayLabelAuthor } |
  { operation: "purge"; author?: DisplayLabelAuthor }
);
export type DisplayLabelGap = { gap: "lost" | "unreadable"; from: number; through: number };

type HistoryRead = {
  state: "read";
  entries: (DisplayLabelChange | DisplayLabelGap)[];
  position: DisplayLabelPosition;
  more: boolean;
  restore?: DisplayLabelRestore;
};

async function openHistory(nc: NatsConnection, space: string) {
  if (typeof space !== "string" || !space.length || token(space) !== space) throw new Error("display labels: invalid-space");
  const jsm = await jetstreamManager(nc);
  return { jsm, head: await historyHead(jsm, space) };
}

async function historyHead(jsm: JetStreamManager, space: string) {
  const info = await readDisplayLabelStream(jsm, space);
  if (!info) return undefined;
  if (typeof info.created !== "string" || !Number.isFinite(Date.parse(info.created)) ||
      !Number.isSafeInteger(info.lastSeq) || info.lastSeq < 0) throw new Error("display labels: invalid history stream INFO");
  // A native restore can keep the copy's creation time. Include the restored description so a
  // position taken on that store before it was put back does not pass on the restored store.
  // A restored store takes no more records, so its end tells two copies of one store apart.
  const store = info.restore ? `${info.created}\n${info.config.description}\n${info.lastSeq}` : info.created;
  return { position: { store, seq: info.lastSeq }, ...(info.restore && { restore: info.restore }) };
}

/** Read the current end without fetching any label records. */
export async function displayLabelHistoryEnd(nc: NatsConnection, space: string): Promise<{
  position: DisplayLabelPosition; restore?: DisplayLabelRestore;
} | undefined> {
  return (await openHistory(nc, space)).head;
}

function changeOf(msg: StoredMsg, space: string, keyPrefix: string): DisplayLabelChange | undefined {
  const operation = msg.header?.get("KV-Operation");
  if (!msg.subject.startsWith(keyPrefix) || (operation && operation !== "PUT")) return undefined;
  const channel = displayLabelChannel({ kind: "channel", channel: msg.subject.slice(keyPrefix.length) });
  if (channel === undefined) return undefined;
  let value: unknown;
  try { value = msg.json(); } catch { return undefined; }
  const record = decodeDisplayLabelRecord(value, space, channel);
  if (typeof record === "string") return undefined;
  const { version, audit } = record;
  const at = msg.time.toISOString();
  const base = { seq: msg.seq, at, channel, version };
  if (audit.principal === undefined) return { ...base, operation: "purge" };
  const { kind, owner, actor, uid } = audit.principal;
  const author = { kind, owner, actor, uid };
  return audit.operation === "purge" ? { ...base, operation: "purge", author }
    : { ...base, operation: audit.operation, tag: audit.tag, author };
}

function appendGap(entries: HistoryRead["entries"], gap: DisplayLabelGap["gap"], from: number, through: number): void {
  if (from > through) return;
  const previous = entries.at(-1);
  if (previous && "gap" in previous && previous.gap === gap && previous.through + 1 === from) previous.through = through;
  else entries.push({ gap, from, through });
}

/** Read at most `limit` messages through the broker's end at the start of this call. */
export async function readDisplayLabelHistory(nc: NatsConnection, space: string, { after, limit }: {
  after?: DisplayLabelPosition; limit: number;
}): Promise<{ state: "absent" } | { state: "position-lost"; restore?: DisplayLabelRestore } | HistoryRead> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 256) throw new Error("display labels: history limit must be an integer from 1 to 256");
  if (after !== undefined && (typeof after?.store !== "string" || !Number.isSafeInteger(after.seq) || after.seq < 0))
    throw new Error("display labels: invalid history position");
  const { jsm, head } = await openHistory(nc, space);
  if (!head) return { state: "absent" };
  const { store, seq: end } = head.position;
  const restore = head.restore && { restore: head.restore };
  let seq = after?.seq ?? 0;
  if (after && (after.store !== store || seq > end)) return { state: "position-lost", ...restore };

  const entries: HistoryRead["entries"] = [];
  const stream = displayLabelStream(space);
  const prefix = `$KV.${displayLabelBucket(space)}.`;
  const keyPrefix = `${prefix}${DISPLAY_LABEL_KEY_PREFIX}`;
  for (let looked = 0; looked < limit && seq < end; looked++) {
    // The broker accepts next_by_subj with seq on STREAM.MSG.GET; MsgRequest omits the filter.
    const request = { seq: seq + 1, next_by_subj: `${prefix}>` };
    const message = await jsm.streams.getMessage(stream, request).catch(error => {
      if (!isJetStreamMissing(error, STREAM_MESSAGE_NOT_FOUND)) throw error;
      return undefined;
    });
    if (message && (!Number.isSafeInteger(message.seq) || message.seq <= seq)) throw new Error("display labels: invalid history message sequence");
    if (!message || message.seq > end) {
      appendGap(entries, "lost", seq + 1, end);
      seq = end;
      break;
    }
    appendGap(entries, "lost", seq + 1, message.seq - 1);
    seq = message.seq;
    const change = changeOf(message, space, keyPrefix);
    if (change) entries.push(change);
    else appendGap(entries, "unreadable", seq, seq);
  }
  // An exact stream name can be reused between INFO and GET. Do not return records from a replacement.
  if (entries.length && (await historyHead(jsm, space))?.position.store !== store)
    throw new Error("display labels: history store changed during the read");
  return { state: "read", entries, position: { store, seq }, more: seq < end, ...restore };
}
