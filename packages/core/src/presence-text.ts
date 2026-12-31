import { oneLine } from "./one-line.js";
import type { Presence, PresenceCondition, PresenceConditionCode, PresenceStatus } from "./types.js";

/** Warn about unconfirmed delivery after storing a direct message for a sleeper. */
export function sleepingDmNotice(status: PresenceStatus | "unrostered" | undefined): string | undefined {
  return status === "asleep" ? "The recipient is asleep. Delivery is not confirmed." : undefined;
}

/** The most characters a presence row shows of one peer-written text. */
const PRESENCE_TEXT_MAX = 200;

/** A condition code or an activity as a presence row shows it: on one line ({@link oneLine}) and at
 *  most {@link PRESENCE_TEXT_MAX} characters. The peer a row describes writes both and ingest checks
 *  only that they are strings, while readers print one peer per line: a line break would start what
 *  reads as a second peer's row, and a 4000-character activity would flood the reader's view. */
export function presenceText(text: string): string {
  // Escaped one character at a time so a cut falls between escapes: a cut inside one would show a
  // bare `\u00` that no longer names the character it replaced.
  const shown = Array.from(text, oneLine);
  const width = (s: string) => [...s].length;
  if (shown.reduce((n, s) => n + width(s), 0) <= PRESENCE_TEXT_MAX) return shown.join("");
  let kept = "";
  let n = 0;
  for (const s of shown) {
    n += width(s);
    if (n > PRESENCE_TEXT_MAX - 1) break;
    kept += s;
  }
  return `${kept}…`;
}

const CONDITION_TEXT: Record<PresenceConditionCode, string> = {
  rate_limit: "The model provider limits the number of requests",
  overloaded: "The model provider is overloaded",
  auth: "The model provider refused the sign-in",
  billing: "The quota is used up or a payment is due",
  budget: "The budget is used up",
  context: "The conversation or the answer is too long for the model",
  model: "The model was not found",
  request: "The model provider refused the request",
  server: "The model provider had an error",
  retrying: "The turn failed and is tried again",
  approval: "The agent waits for an approval",
  input: "The agent waits for an answer",
  failed: "The turn failed",
};

/** The code the HTTP status of a refused model call stands for, or undefined for any other value. */
export function statusCondition(status: unknown): PresenceConditionCode | undefined {
  if (typeof status !== "number" || status < 400 || status > 599) return undefined;
  if (status === 401) return "auth";
  if (status === 402) return "billing";
  if (status === 429) return "rate_limit";
  return status >= 500 ? "server" : "request";
}

/** The condition a connector publishes for what its harness reported, with a sentence chosen by the
 *  code. Everyone in the space reads presence, and a harness's or provider's own words can hold a
 *  key, an address or a piece of the conversation. So this takes no such text: the caller keeps it
 *  in the log or terminal of the computer the agent runs on. A `source` that is no plain name is
 *  left out, and `status` is the HTTP status the harness reported as a number. */
export function reportedCondition(
  code: PresenceConditionCode,
  { source, status, since = Date.now() }: { source?: unknown; status?: unknown; since?: number } = {},
): PresenceCondition & { message: string } {
  const named = typeof source === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(source);
  const http = typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599;
  return { code, ...(named ? { source } : {}), message: `${CONDITION_TEXT[code]}${http ? ` (${status})` : ""}.`, since };
}

/** A sleeping agent remains present and is distinct from a down agent. */
export const AGENT_ASLEEP_CODE = "L4030";
/** Namespaced detail used by native Manager input refusals. */
export const AGENT_ASLEEP_DETAIL = "ai.cotal.manager.agent-asleep";

/** Describe when sleep started only if the record supplies a valid UTC instant. */
export function freshRelaySleepRefusal(
  row: Pick<Presence, "status" | "sleep"> | undefined,
  name: string,
): { code: typeof AGENT_ASLEEP_CODE; message: string } | undefined {
  if (row?.status !== "asleep") return undefined;
  const at = row.sleep?.at;
  const since = validSleepAt(at) ? ` since ${new Date(at).toISOString()}` : "";
  return {
    code: AGENT_ASLEEP_CODE,
    message: `${presenceText(name)} is asleep${since}. Ask the Manager that holds it to wake it.`,
  };
}

/** @internal Epoch milliseconds representable as a UTC timestamp. */
export function validSleepAt(at: unknown): at is number {
  return typeof at === "number" && Number.isSafeInteger(at) && at >= 0 && at <= 8_640_000_000_000_000;
}
