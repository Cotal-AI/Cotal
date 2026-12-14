/** The handoff request and the acknowledgement of a final result, as the daemon's parser reads them. */
import { parseRequest } from "../daemon/protocol.js";
import { createSuite } from "./sentinel.mjs";

const { check, finish } = createSuite();
const parse = (frame: Record<string, unknown>) => parseRequest(JSON.stringify({ v: 1, ...frame }));
const accepted = (frame: Record<string, unknown>) => {
  const parsed = parse(frame);
  return parsed.ok ? parsed.request as unknown as Record<string, unknown> : undefined;
};
const refusal = (frame: Record<string, unknown>) => {
  const parsed = parse(frame);
  return parsed.ok ? undefined : String(parsed.code);
};

const handoff = accepted({ id: "h1", op: "daemon-handoff" });
check("daemon-handoff parses as its own op", handoff?.op === "daemon-handoff");
check("daemon-handoff takes no fields", handoff !== undefined && refusal({ id: "h2", op: "daemon-handoff", force: true }) === "UNKNOWN_FIELD");

const ack = accepted({ id: "a1", op: "ack", of: "r1" });
check("ack parses and names the request it acknowledges", ack?.op === "ack" && ack.of === "r1");
check("ack without of is refused", refusal({ id: "a2", op: "ack" }) === "BAD_FIELD");
for (const value of ["", "has space", "x".repeat(65), 7, null])
  check(`ack with of ${JSON.stringify(value)} is refused`, refusal({ id: "a3", op: "ack", of: value }) === "BAD_FIELD");
check("ack naming itself is refused", refusal({ id: "a4", op: "ack", of: "a4" }) === "BAD_FIELD");

for (const [label, frame] of [
  ["name", { id: "m1", op: "name", name: "Studio Mac" }],
  ["register", { id: "m2", op: "register", space: "work" }],
  ["agent-app-sign-in", { id: "m3", op: "agent-app-sign-in", appVersion: "1.0.0", name: "codex" }],
  ["login-start", { id: "m4", op: "login-start", idp: "https://auth.example.com" }],
] as const) {
  check(`a ${label} request may ask to acknowledge its final result`, accepted({ ...frame, ack: true })?.ack === true);
  check(`a ${label} request without ack carries none`, accepted(frame) !== undefined && accepted(frame)?.ack === undefined);
}
for (const value of [false, "true", 1, null, {}])
  check(`ack ${JSON.stringify(value)} is refused`, refusal({ id: "m5", op: "name", name: "Studio Mac", ack: value }) === "BAD_FIELD");
// `name` without a name only reads the status back (worker.ts:289), so it is a read.
check("a name request that only reads never carries an acknowledgement", refusal({ id: "m6", op: "name", ack: true }) === "BAD_FIELD");

for (const [label, frame] of [
  ["status", { id: "r1", op: "status" }],
  ["status-watch", { id: "r2", op: "status-watch" }],
  ["daemon-handoff", { id: "r3", op: "daemon-handoff" }],
  ["ack", { id: "r4", op: "ack", of: "r1" }],
] as const)
  check(`${label} never carries an acknowledgement`, refusal({ ...frame, ack: true }) === "BAD_FIELD");

finish();
