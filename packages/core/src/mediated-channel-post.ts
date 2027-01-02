import type { JetStreamClient } from "@nats-io/jetstream";
import { headers } from "@nats-io/transport-node";
import { EpEnvelopeError } from "./endpoint-error.js";
import { isCotalMessage } from "./endpoint-delivery-frame.js";
import { isRecord } from "./endpoint-inbound.js";
import { assertLifecycleToken, chatStream, mediatedChatSubject, normalizeMentions, parsePrincipalKey, principalKey } from "./subjects.js";
import type { LiveRightsTarget } from "./live-channel-authority.js";
import type { CotalMessage } from "./types.js";

export const MEDIATED_POST_LIFECYCLE_HEADER = "Cotal-Post-Lifecycle";

/** Delivery-only append; the broker confines the service credential to the reserved post rail. */
export async function publishMediatedChannelPost(js: JetStreamClient | undefined, space: string,
  message: CotalMessage & { mediatedPost: true }, lifecycleUid: string): Promise<{ sequence: number; duplicate: boolean }> {
  const principal = parsePrincipalKey(message.from.id);
  if (!js || !principal || !message.channel || message.space !== space || message.mediatedPost !== true)
    throw new EpEnvelopeError("unavailable", "the channel post's delivery connection or attribution is unavailable", undefined, "not-executed");
  const subject = mediatedChatSubject(space, principal.owner, principal.actor, message.channel);
  const attribution = headers();
  attribution.set(MEDIATED_POST_LIFECYCLE_HEADER, assertLifecycleToken(lifecycleUid));
  const ack = await js.publish(subject, JSON.stringify(message), {
    headers: attribution, msgID: `via-post:${subject}:${message.id}`, expect: { streamName: chatStream(space) },
  });
  return { sequence: ack.seq, duplicate: ack.duplicate === true };
}

export function assertMediatedPostContent(id: unknown, content: unknown): Pick<CotalMessage, "id" | "parts" | "mentions" | "replyTo" | "contextId"> {
  const invalid = () => new EpEnvelopeError("bad-request", "the channel post has invalid content", undefined, "not-executed");
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || typeof content !== "string") throw invalid();
  let raw: unknown;
  try { raw = JSON.parse(content); } catch { throw invalid(); }
  if (!isRecord(raw) || Object.keys(raw).some(key => key !== "parts" && key !== "mentions" && key !== "replyTo" && key !== "contextId")) throw invalid();
  const check = { id, ts: 0, space: "", from: { id: "", name: "" }, channel: "", ...raw };
  if (!isCotalMessage(check) || check.parts.length === 0) throw invalid();
  return { id, parts: check.parts, mentions: normalizeMentions(check.mentions), replyTo: check.replyTo, contextId: check.contextId };
}

export function mediatedPostMessage(target: LiveRightsTarget, channel: string, content: ReturnType<typeof assertMediatedPostContent>, name: string): CotalMessage & { mediatedPost: true } {
  return { ...content, ts: Date.now(), space: target.space, channel, from: { id: principalKey(target.owner, target.actor).key, name }, mediatedPost: true };
}
