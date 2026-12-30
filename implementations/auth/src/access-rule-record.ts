import { EpEnvelopeError } from "@cotal-ai/core";
import { selector } from "./access-records.js";

export type PersonReadForbid = {
  v: 1;
  id: string;
  who: { kind: "person"; id: string };
  action: "read";
  which: { kind: "channel"; id: string };
  effect: "may-not";
  createdAt: number;
};

export function assertLiteralReadTarget(person: string, channel: string): void {
  try { selector({ kind: "person", id: person }, "who"); }
  catch { throw new EpEnvelopeError("bad-request", "a recorded person key is required"); }
  try {
    if (typeof channel !== "string" || /\s/.test(channel)) throw new Error("a channel cannot contain whitespace");
    selector({ kind: "channel", id: channel }, "which");
  } catch { throw new EpEnvelopeError("bad-request", "a valid concrete channel is required"); }
}
