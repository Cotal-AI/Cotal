/** The handoff request and the acknowledgement of a final result, as the daemon's parser reads them. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { openVerified, readLine } from "../daemon/client.js";
import { parseRequest, type DaemonStatus } from "../daemon/protocol.js";
import { serveDaemon, type DaemonRequestWorker } from "../daemon/server.js";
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

const cancelFrame = { id: "k1", op: "agent-app-sign-in-cancel", appVersion: "1.0.0", name: "codex", attempt: "A".repeat(22) };
check("a Codex sign-in cancel sent with ack is refused as a bad field", refusal({ ...cancelFrame, ack: true }) === "BAD_FIELD", refusal({ ...cancelFrame, ack: true }));
check("a Codex sign-in cancel without ack parses and carries none", accepted(cancelFrame)?.op === cancelFrame.op && accepted(cancelFrame)?.ack === undefined, parse(cancelFrame));

for (const [label, frame] of [
  ["status", { id: "r1", op: "status" }],
  ["status-watch", { id: "r2", op: "status-watch" }],
  ["daemon-handoff", { id: "r3", op: "daemon-handoff" }],
  ["ack", { id: "r4", op: "ack", of: "r1" }],
] as const)
  check(`${label} never carries an acknowledgement`, refusal({ ...frame, ack: true }) === "BAD_FIELD");

// A live daemon whose worker records every request it is handed. The two new ops must be answered before
// the worker and change nothing. Before the parser knows them, they are refused as UNKNOWN_OP before the
// worker too, so these two cells pass then; they fail if either op is handed to the worker, or if its
// answer is anything but a typed refusal, or if the status read after it differs from the one before.
if (process.platform === "linux") {
  const root = mkdtempSync(join(tmpdir(), "handoff-protocol-"));
  for (const dir of ["home", "cotal"]) mkdirSync(join(root, dir), { mode: 0o700 });
  const runtime = mkdtempSync("/tmp/handoff-rt-");
  const paths = daemonPathsFor(join(root, "cotal"), { XDG_RUNTIME_DIR: runtime });
  const handed: string[] = [];
  const status = (): DaemonStatus => ({ state: "ready", protocol: 1, pid: process.pid, version: "0.0.0-handoff", startedAt: "2026-12-14T00:00:00.000Z", uptimeMs: 0 });
  const unexpected = () => { throw new Error("unexpected call to the recording worker"); };
  const worker: DaemonRequestWorker = { status, snapshotStatus: async () => status(), start() {}, close: async () => {}, settled: async () => {},
    cancelLogin: unexpected, holdServiceAdmission: unexpected, generationSeats: unexpected, prepareHostedHandoff: unexpected,
    abortHostedHandoff: unexpected, generationPending: unexpected, prepareGenerationRestart: unexpected, abortGenerationRestart: unexpected,
    handle(request, connection) {
      handed.push(request.op);
      connection.replyTask(connection.write({ v: 1, id: request.id, ok: true, result: status() }));
    },
  };
  const daemon = await serveDaemon({ paths, sessionDir: join(root, "cotal"), version: "0.0.0-handoff", worker: async () => worker });
  const ask = async (frame: Record<string, unknown>) => {
    const socket = await openVerified({ paths });
    try {
      socket.write(`${JSON.stringify({ v: 1, ...frame })}\n`);
      return JSON.parse(await readLine(socket, 10_000)) as { ok: boolean; error?: { code: string }; result?: unknown };
    } finally { socket.destroy(); }
  };
  try {
    for (const frame of [{ id: "live-h", op: "daemon-handoff" }, { id: "live-a", op: "ack", of: "earlier" }]) {
      const before = JSON.stringify((await ask({ id: "read-before", op: "status" })).result);
      const answer = await ask(frame);
      const after = JSON.stringify((await ask({ id: "read-after", op: "status" })).result);
      check(`a ${frame.op} request reaches no worker call and changes nothing`,
        answer.ok === false && typeof answer.error?.code === "string" && !handed.includes(frame.op) && before === after);
    }
    // A cancel that asks for an acknowledgement is refused before acceptance: no worker call, nothing recorded as unsettled or unacknowledged.
    const beforeCancel = await ask({ id: "read-cancel-before", op: "status" });
    const cancelled = await ask({ ...cancelFrame, id: "live-cancel", ack: true });
    const afterCancel = await ask({ id: "read-cancel-after", op: "status" });
    const counted = (afterCancel.result as { handoff?: { unsettled?: number; unacknowledged?: number } } | undefined)?.handoff;
    check("a cancel sent with ack is refused before acceptance and changes nothing in the count",
      cancelled.ok === false && cancelled.error?.code === "BAD_FIELD" && !handed.includes(cancelFrame.op)
        && JSON.stringify(beforeCancel.result) === JSON.stringify(afterCancel.result) && (counted?.unsettled ?? 0) + (counted?.unacknowledged ?? 0) === 0,
      { code: cancelled.error?.code, handed, counted });
    // A request asking for an acknowledgement is handed to the worker once and recorded for its acknowledgement.
    const stop = await ask({ id: "live-stop", op: "agent-stop", space: "work", lifecycleUid: "seat-1", ack: true });
    const recorded = (await ask({ id: "read-after", op: "status" })).result as { handoff?: { unsettled?: number; unacknowledged?: number } } | undefined;
    check("an agent-stop request with ack is handed to the worker once",
      stop.ok === true && handed.filter(op => op === "agent-stop").length === 1
        && (recorded?.handoff?.unsettled ?? 0) + (recorded?.handoff?.unacknowledged ?? 0) === 1, recorded?.handoff);
  } finally { await daemon.close(); }
}

finish();
