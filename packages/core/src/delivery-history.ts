import type { Consumer, JsMsg } from "@nats-io/jetstream";
import { fitHistoryPage, type HistoryPage } from "./endpoint-options.js";
import { subjectMatches } from "./subjects.js";
import type { ControlReply, CotalMessage, HistoryMessage } from "./types.js";

export function deliveryHistoryLimit(value: unknown): number | undefined {
  if (value === undefined) return 100;
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? Math.min(value, 200) : undefined;
}

export function deliveryHistoryPage(channel: string, page: CotalMessage[], limit: number, maxPayload: number): ControlReply {
  // The reader asks for one extra item, so reaching the page limit cannot mask retained history.
  const reachedStart = page.length <= limit;
  const wanted = reachedStart ? page : page.slice(-limit);
  const fitted = fitHistoryPage(wanted, maxPayload);
  if (wanted.length > 0 && fitted.length === 0)
    return { ok: false, error: `readHistory: the newest message on "${channel}" alone exceeds the broker payload budget (${maxPayload} bytes) - refused loudly rather than served as an empty page` };
  return { ok: true, data: { items: fitted, complete: reachedStart && fitted.length === wanted.length } satisfies HistoryPage };
}

export async function readDeliveryWindow(consumer: Consumer, subject: string, frontier: number, after: number, limit: number,
  signal: AbortSignal, decode: (message: JsMsg) => HistoryMessage | undefined) {
  const count = Math.min(limit + 1, (await consumer.info(true)).num_pending);
  if (count === 0) return { entries: [], cursor: after, complete: true };
  const iter = await consumer.fetch({ max_messages: count, expires: 2_000 });
  const stop = () => iter.stop(new Error("channel delivery history timed out"));
  signal.addEventListener("abort", stop, { once: true });
  const entries: { sequence: number; message: HistoryMessage }[] = [];
  let seen = 0, cursor = after;
  let beyond = false;
  try {
    signal.throwIfAborted();
    for await (const item of iter) {
      if (item.info.deliverySequence !== ++seen) throw new Error("channel delivery history returned a gap");
      if (!subjectMatches(subject, item.subject)) throw new Error("channel delivery history returned an entry outside its filter");
      if (item.seq > frontier) { beyond = true; break; }
      if (seen > limit) break;
      cursor = item.seq;
      const message = decode(item);
      if (message) entries.push({ sequence: item.seq, message });
    }
  } finally { signal.removeEventListener("abort", stop); iter.stop(); }
  if (!beyond && seen !== count) throw new Error("channel delivery history ended before its page was complete");
  return { entries, cursor, complete: beyond || cursor >= frontier || count <= limit };
}
