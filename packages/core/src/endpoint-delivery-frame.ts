// The shape guard and shared reader for a Plane-3 delivery frame. Internal: not re-exported by
// the index.
import type { JsMsg } from "@nats-io/jetstream";
import { ARTIFACT_PART_KIND, isArtifactPart } from "./artifact.js";
import { DELIVERY_LIMIT_HEADER } from "./backup-config.js";
import { isRoutedPluginChannel } from "./endpoint-channel-route.js";
import { authenticatedChannelMessage, isRecord } from "./endpoint-inbound.js";
import { DELIVERY_REASON_HEADER, type DeliveryReason } from "./endpoint-mentions.js";
import { deliveryLimitOf } from "./endpoint-options.js";
import { hasStoredOrigin } from "./endpoint-provenance.js";
import { isConcreteChannel } from "./subjects.js";
import type { CotalMessage } from "./types.js";

export const PLANE3_FRAME_HEADER = "Cotal-Delivery-Frame";

export interface Plane3DeliveryFrame {
  version: 1;
  channel: string;
  msg: CotalMessage;
}

export type DlvCopyOutcome =
  | { kind: "deliver"; msg: CotalMessage; deliveryReason?: DeliveryReason }
  | { kind: "skip" };

export interface ReadDlvCopyOpts {
  pluginChannelsEnabled: boolean;
  ownCardId: string;
  onError: (err: Error) => void;
  onWarning: (err: Error) => void;
  onStoredCopiesFull?: (limit: number) => void;
}

/** Validate and unpack one DLV stream copy for both full endpoints (`pumpDlv`) and narrow mention
 *  readers (`dmOnly.mentions`), so both enforce the exact same header, provenance, and frame rules. */
export function readDlvCopy(m: JsMsg, opts: ReadDlvCopyOpts): DlvCopyOutcome {
  if (hasStoredOrigin(m.headers)) {
    try { m.term(); } catch { /* draining */ }
    opts.onError(new Error("dropped delivery copy carrying stored-message headers. Send a fresh channel post without those headers."));
    return { kind: "skip" };
  }
  let limit: number | null;
  try { limit = deliveryLimitOf(m.headers?.get(DELIVERY_LIMIT_HEADER)); }
  catch (e) { opts.onError(e as Error); limit = null; }
  if (limit !== null && m.info.pending >= limit - 1) opts.onStoredCopiesFull?.(limit);
  if (m.headers?.get(PLANE3_FRAME_HEADER) !== "1") {
    opts.onError(new Error("plane-3 delivery: unauthenticated or unversioned DLV entry terminated"));
    try { m.term(); } catch { /* draining */ }
    return { kind: "skip" };
  }
  let raw: unknown;
  try { raw = m.json<unknown>(); }
  catch (e) { opts.onError(e as Error); try { m.term(); } catch { /* draining */ } return { kind: "skip" }; }
  if (!isPlane3DeliveryFrame(raw)) {
    opts.onError(new Error("plane-3 delivery: malformed versioned DLV entry terminated"));
    try { m.term(); } catch { /* draining */ }
    return { kind: "skip" };
  }
  if (isRoutedPluginChannel(opts.pluginChannelsEnabled, raw.channel)) { m.ack(); return { kind: "skip" }; }
  const msg = authenticatedChannelMessage(raw.msg, raw.channel);
  if (msg.from?.id === opts.ownCardId) { m.ack(); return { kind: "skip" }; }
  const rawReason = m.headers?.get(DELIVERY_REASON_HEADER) ?? "";
  const deliveryReason: DeliveryReason | undefined =
    rawReason === "mention" || rawReason === "durable-channel" ? rawReason : undefined;
  if (rawReason && !deliveryReason) {
    opts.onWarning(new Error("plane-3 delivery: unknown delivery reason; delivered without one"));
  }
  return { kind: "deliver", msg, ...(deliveryReason ? { deliveryReason } : {}) };
}

export function isPlane3DeliveryFrame(value: unknown): value is Plane3DeliveryFrame {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !keys.includes("version") || !keys.includes("channel") || !keys.includes("msg")) return false;
  if (value.version !== 1 || typeof value.channel !== "string" || !isConcreteChannel(value.channel)) return false;
  return isCotalMessage(value.msg) && value.msg.channel === value.channel;
}

function isCotalMessage(value: unknown): value is CotalMessage {
  if (!isRecord(value)) return false;
  const routes = ["channel", "to", "toService"].filter((key) => key in value);
  if (routes.length !== 1 || typeof value[routes[0]!] !== "string") return false;
  if (typeof value.id !== "string" || typeof value.ts !== "number" || !Number.isFinite(value.ts) ||
      typeof value.space !== "string" || !isEndpointRef(value.from) || !Array.isArray(value.parts) ||
      !value.parts.every(isMessagePart)) return false;
  if (value.mentions !== undefined && (!Array.isArray(value.mentions) || !value.mentions.every((name) => typeof name === "string"))) return false;
  if (value.mentionIds !== undefined && (!Array.isArray(value.mentionIds) || !value.mentionIds.every((id) => typeof id === "string"))) return false;
  if (value.replyTo !== undefined && typeof value.replyTo !== "string") return false;
  if (value.contextId !== undefined && typeof value.contextId !== "string") return false;
  return true;
}

function isEndpointRef(value: unknown): boolean {
  return isRecord(value) && typeof value.id === "string" && typeof value.name === "string" &&
    (value.role === undefined || typeof value.role === "string");
}

/** A conformant message part: the three CORE kinds, or a reverse-DNS extension kind (SPEC §5).
 *
 *  Reached from {@link isCotalMessage}, which gates the Plane-3 delivery frame — so a core kind
 *  missing an arm here is not a schema nicety: the durable backstop DROPS every message carrying
 *  it, silently, and the drop surfaces nowhere near the feature that added the part. `artifact`
 *  was exactly that case before it was added (a bare kind has no dot, so it fell through to the
 *  extension regex and failed). */
function isMessagePart(value: unknown): boolean {
  if (!isRecord(value) || typeof value.kind !== "string") return false;
  if (value.kind === "text") return typeof value.text === "string";
  if (value.kind === "data") return Object.prototype.hasOwnProperty.call(value, "data");
  if (value.kind === ARTIFACT_PART_KIND) return isArtifactPart(value);
  return /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/.test(value.kind);
}
