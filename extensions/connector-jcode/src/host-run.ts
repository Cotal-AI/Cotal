/**
 * A host run, read from the session's own events. The SDK's `run()` ends with an error at any `error`
 * frame in the session's stream, and a request's reply that came after its waiter timed out reaches
 * that stream too, such as a soft interrupt's late refusal. A frame that carries `reply_to` answers a
 * request, so it never ends or fails the run: the run's outcome comes only from its own turn's frames.
 * Everything else is as the SDK's `run()` (jcode-sdk 1.1.0 `client.js:757–800`).
 */
import { HarnessError, type ImageAttachment, type JcodeClient, type TurnResult } from "@1jehuang/jcode-sdk";

/** Send `content` to `sessionId` as a turn, auto-approving its permission prompts, and collect the
 *  turn until its own `turn_done` or `error`. */
export async function runHostTurn(client: JcodeClient, sessionId: string, content: string, images: ImageAttachment[]): Promise<TurnResult> {
  // Subscribed before the send, so no frame of the turn is missed.
  const stream = client.events(sessionId);
  try {
    await client.sendMessage(sessionId, content, images);
    const result: TurnResult = { text: "", reasoning: "", toolCalls: [], usage: undefined };
    for await (const event of stream) {
      if (typeof (event as { reply_to?: unknown }).reply_to === "number") continue;
      switch (event.ev) {
        case "text_delta":
          result.text += event.text;
          break;
        case "reasoning_delta":
          result.reasoning += event.text;
          break;
        case "tool_done":
          result.toolCalls.push({ callId: event.call_id, name: event.name, output: event.output, error: event.error });
          break;
        case "token_usage":
          result.usage = { input: event.input, output: event.output, cacheReadInput: event.cache_read_input };
          break;
        case "permission_request":
          await client.respondToPermission(sessionId, event.request_id, "allow");
          break;
        case "turn_done":
          return result;
        case "error":
          throw new HarnessError(String(event.code ?? "internal"), String(event.message ?? "harness error"));
      }
    }
    // The stream ends without a terminal frame only when the connection closed.
    return result;
  } finally {
    await stream.return?.(undefined);
  }
}
