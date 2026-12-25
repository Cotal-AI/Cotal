import { unansweredDial } from "@cotal-ai/core";

/** The words for a broker connection that ended before the broker answered its sign-in, or undefined
 *  for any other failure. Pass only the error of a connect. */
export function dialEnded(error: unknown): string | undefined {
  const how = unansweredDial(error);
  return how && (how === "timeout" ? "timed out" : "closed before it was admitted");
}
