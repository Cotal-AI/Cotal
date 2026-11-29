import { oneLine } from "./one-line.js";
import type { Presence, PresenceStatus } from "./types.js";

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
