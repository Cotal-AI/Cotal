/**
 * The tie between an owner's turn and the run it shows in, for OpenCode (SPEC 13.22 `sent`, plan 5.3
 * O1). Both versions take a caller-chosen id for the user message a prompt is stored as:
 *
 * - 2.x: `POST /api/session/:id/prompt` with `id`. Measured on 2.4.3 (oc2-id-probe.mjs): the id sent
 *   is answered and stored as the user message's id. The 2.x mapper opens a run on a user message.
 * - 1.x: `POST /session/:id/prompt_async` with `messageID`. Measured on 1.19.6 (oc1-id-probe.mjs):
 *   the user message is stored under it, and the assistant message that answers it names it as
 *   `parentID`. The 1.x mapper opens a run on that assistant message.
 *
 * So the connector sends each owner turn under an id it derives from the turn's own store id, and
 * ties the run that opens for that message back to the store id. A user message that is not an
 * owner's turn (a mesh delivery, a TUI prompt) ties nothing. A steered prompt that joins a run already
 * open opens no run, so it stays unplaced, as plan 5.3 asks.
 */
import type { RecordMapper } from "@cotal-ai/connector-core";
import type { OpenCodeMessageInfo } from "./agui-source.js";
import type { OpenCode2Record } from "./agui-source2.js";

/** OpenCode's message id prefix, in both versions. */
const PREFIX = "msg_";

/** A message id for the owner turn `id`. OpenCode orders messages by id, so it begins with the 12 hex
 *  digits of the time, as OpenCode's own ascending ids do (`msg_` + 12 hex + 14 more), and ends with
 *  the turn id's own letters, so no two owner turns share one. */
export function ownerMessageId(id: string, now: number = Date.now()): string {
  const time = (BigInt(now) * 0x1000n).toString(16).padStart(12, "0").slice(-12);
  return `${PREFIX}${time}${id.replace(/[^0-9A-Za-z]/g, "").slice(0, 26)}`;
}

/** `map`, telling `opened` each run a 2.x user record opens, with that user message's id. */
export function withUserRunOpened<R extends object>(map: RecordMapper<R>, opened: (messageId: string, runId: string) => void): RecordMapper<R> {
  return (record) => {
    const out = map(record);
    const harness = (record as { harness?: OpenCode2Record }).harness;
    if (out && "events" in out && harness?.message.type === "user" && out.events.some((e) => e.type === "RUN_STARTED")) opened(harness.message.id, out.runId);
    return out;
  };
}

/** The same for 1.x, whose runs open on the assistant message that answers a prompt: `opened` hears
 *  that message's `parentID`, the user message the prompt was stored as. */
export function withAnswerRunOpened<R extends object>(map: RecordMapper<R>, opened: (messageId: string, runId: string) => void): RecordMapper<R> {
  return (record) => {
    const out = map(record);
    const parent = (record as { harness?: { message?: OpenCodeMessageInfo } }).harness?.message?.parentID;
    if (out && "events" in out && parent !== undefined && out.events.some((e) => e.type === "RUN_STARTED")) opened(parent, out.runId);
    return out;
  };
}

/** The message ids this seat sent owner turns under, waiting for their runs: bounded, oldest out. */
export class OwnerMessages {
  private readonly ids = new Map<string, string>();

  constructor(
    private readonly report: (id: string, run: { threadId: string; runId: string }) => void,
    private readonly max = 64,
  ) {}

  /** The message id to send the owner turn `id` under. */
  send(id: string): string {
    const messageId = ownerMessageId(id);
    this.ids.set(messageId, id);
    while (this.ids.size > this.max) this.ids.delete(this.ids.keys().next().value as string);
    return messageId;
  }

  /** A run opened for the user message `messageId` in session `threadId`. */
  opened(threadId: string, messageId: string, runId: string): void {
    const id = this.ids.get(messageId);
    if (id === undefined) return;
    this.ids.delete(messageId);
    this.report(id, { threadId, runId });
  }
}
