/** The status-watch feed never carries the internal fields: the owner-issued worker occurrence and the hosted
 *  Manager row fields the update reads. A real daemon server with a status-only worker whose snapshot carries all
 *  four; a real status-watch subscriber reads the first frame and the next pushed one.
 *
 *  Run: pnpm smoke:daemon-status-watch-internal */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { openVerified, readLine } from "../daemon/client.js";
import { daemonPaths } from "../daemon/endpoint.js";
import type { DaemonStatus } from "../daemon/protocol.js";
import { serveDaemon, type DaemonRequestWorker } from "../daemon/server.js";

if (process.platform !== "linux") skipSuite("uses the Linux daemon endpoint fixture");
const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "watch-internal-"));
process.env.COTAL_HOME = root;
process.env.XDG_RUNTIME_DIR = root;
const paths = daemonPaths();
const INTERNAL = ["workerOccurrence", "unitBirth", "localProof", "probeClass"];
let restarts = 0;
const status = (): DaemonStatus => ({ state: "ready", protocol: 1, pid: process.pid, version: "2.0.0", startedAt: new Date().toISOString(), uptimeMs: 1,
  workerOccurrence: "occ-1",
  managers: [{ space: "watched", state: "starting", restarts, pid: process.pid, instanceId: "a".repeat(26), unitBirth: "birth-1", localProof: true, probeClass: "unavailable" }],
} as DaemonStatus);
const unexpected = () => { throw new Error("unexpected call to the status-only worker"); };
let notify: () => void = () => {};
const fixture: DaemonRequestWorker = { status, snapshotStatus: async () => status(), start() {}, close: async () => {}, settled: async () => {},
  cancelLogin: unexpected, holdServiceAdmission: unexpected, generationSeats: unexpected, prepareHostedHandoff: unexpected,
  abortHostedHandoff: unexpected, generationPending: unexpected, prepareGenerationRestart: unexpected, abortGenerationRestart: unexpected,
  handle(request, connection) { connection.replyTask(connection.write({ v: 1, id: request.id, ok: true, result: status() })); },
};
const daemon = await serveDaemon({ paths, sessionDir: root, version: "2.0.0", worker: async (_opts, _home, _services, n) => { notify = n; return fixture; } });
try {
  const sock = await openVerified({ paths });
  const frames: string[] = [];
  try {
    sock.write(`${JSON.stringify({ v: 1, id: "watch", op: "status-watch" })}\n`);
    frames.push(await readLine(sock, 5000));
    restarts = 1;
    notify();
    frames.push(await readLine(sock, 5000));
  } finally { sock.destroy(); }
  const results = frames.map(line => (JSON.parse(line) as { result?: DaemonStatus }).result);
  const rows = results.flatMap(result => result?.managers ?? []);
  check(`the feed carried the status and its Manager rows (frames ${results.length}, rows ${rows.length})`, results.length === 2 && rows.length === 2);
  check(`no feed frame carries an internal field (rows checked: ${rows.length})`,
    frames.every(line => INTERNAL.every(key => !line.includes(`"${key}"`))), frames.map(line => line.slice(0, 600)));
  check("the rest of each row is kept", rows.every(row => row.instanceId === "a".repeat(26) && row.state === "starting"));
} finally {
  await daemon.close();
  rmSync(root, { recursive: true, force: true });
}
finish();
