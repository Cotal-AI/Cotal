// The shape guard for a Plane-3 delivery frame, moved verbatim from endpoint-delivery-plane.ts.
// Internal: not re-exported by the index.
import { ARTIFACT_PART_KIND, isArtifactPart } from "./artifact.js";
import { isRecord } from "./endpoint-inbound.js";
import { isConcreteChannel } from "./subjects.js";
import type { CotalMessage } from "./types.js";

export interface Plane3DeliveryFrame {
  version: 1;
  channel: string;
  msg: CotalMessage;
}

export function isPlane3DeliveryFrame(value: unknown): value is Plane3DeliveryFrame {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (keys.length !== 3 || !keys.includes("version") || !keys.includes("channel") || !keys.includes("msg")) return false;
  if (value.version !== 1 || typeof value.channel !== "string" || !isConcreteChannel(value.channel)) return false;
  return isCotalMessage(value.msg) && value.msg.channel === value.channel;
}

export function isCotalMessage(value: unknown): value is CotalMessage {
  if (!isRecord(value)) return false;
  const routes = ["channel", "to", "toService"].filter((key) => key in value);
  if (routes.length !== 1 || typeof value[routes[0]!] !== "string") return false;
  if (typeof value.id !== "string" || typeof value.ts !== "number" || !Number.isFinite(value.ts) ||
      typeof value.space !== "string" || !isEndpointRef(value.from) || !Array.isArray(value.parts) ||
      !value.parts.every(isMessagePart)) return false;
  if (value.mentions !== undefined && (!Array.isArray(value.mentions) || !value.mentions.every((name) => typeof name === "string"))) return false;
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
