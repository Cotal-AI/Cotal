/** `cotal tags` against a label service that cannot read what it must check: every command exits 5. An edit and a list without the read-failed detail print the service's message; a list with it keeps its own. */
import type { NatsConnection } from "@nats-io/transport-node";
import { recordsBucket } from "@cotal-ai/core";

type Run = (args: string[]) => Promise<{ code: number; text: string }>;
type Check = (name: string, cond: boolean, detail?: unknown) => void;

export const UNREADABLE_CELLS = 8;

export async function gradeUnreadable(f: { space: string; channel: string; writer: NatsConnection; run: Run; check: Check }) {
  const { space, channel, writer, run, check } = f;
  const original = writer.request;
  const cases = [
    { name: "unreadable label state", subject: `$JS.API.STREAM.MSG.GET.KV_cotal_display_labels_${space}`, message: "The display label state could not be read.", listMessage: "The display label request did not complete." },
    { name: "unchecked authority", subject: `$JS.API.STREAM.MSG.GET.KV_${recordsBucket(space)}`, message: "Display label authority could not be checked.", listMessage: "Display label authority could not be checked." },
  ];
  for (const { name, subject, message, listMessage } of cases) {
    writer.request = async (target, data, opts) => {
      if (target === subject) throw new Error("fixture failed a leader read");
      return original.call(writer, target, data, opts);
    };
    try {
      for (const [action, ...operand] of [["list"], ["add", "unreadable"], ["remove", "unreadable"], ["set", "area:unreadable"]]) {
        const result = await run([action!, channel, ...operand, "--json"]);
        const failure = JSON.parse(result.text);
        check(`${name}: ${action} exits 5 and says it was not executed`, result.code === 5 && failure.outcome === "failed" &&
          failure.error?.code === "OPERATION_FAILED" && failure.error.message === (action === "list" ? listMessage : message) && failure.error.cause?.code === "unavailable" &&
          failure.error.cause.outcome === "not-executed" && failure.result === null, result);
      }
    } finally { writer.request = original; }
  }
}
