import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { daemonPaths } from "../daemon/endpoint.js";
import { daemonManagerIntentFile } from "../daemon/manager.js";
import type { DaemonStatus, HostedManager } from "../daemon/protocol.js";
import { serveDaemon, type DaemonRequestWorker } from "../daemon/server.js";
import { waitForHostedGeneration, waitForInstalledDaemonGeneration } from "../daemon/update-generation.js";
import { emitSentinel } from "./sentinel.mjs";

if (process.platform !== "linux") skipSuite("uses the Linux daemon endpoint fixture");

const root = mkdtempSync(join(tmpdir(), "converge-"));
process.env.COTAL_HOME = root;
process.env.XDG_RUNTIME_DIR = root;
const paths = daemonPaths();
const version = "2.0.0", space = "convergence";
const intent = daemonManagerIntentFile(space, root);
mkdirSync(dirname(intent), { recursive: true, mode: 0o700 });
writeFileSync(intent, JSON.stringify({ v: 1, space }), { mode: 0o600 });
let scenario: "progress" | "manager refusal" | "worker refusal" = "progress";
const startedAt = new Date().toISOString();
let started = performance.now();
const status = (): DaemonStatus => {
  const elapsed = Math.floor((performance.now() - started) / 1000);
  if (scenario === "worker refusal") return { state: "ready", protocol: 1, pid: process.pid, version: "1.0.0", startedAt, uptimeMs: elapsed * 1000,
    generation: { installed: version, running: "1.0.0", waiting: "activation failed: worker did not authenticate" } };
  const view: HostedManager = scenario === "manager refusal" ? { state: "refused", space, hostingIntent: true, restarts: 0, lastRefusal: "The space owner refused supervision" }
    : { state: elapsed >= 126 ? "answering" : "starting", space, pid: process.pid, hostingIntent: true, restarts: 0,
      startup: { progress: Math.floor(elapsed / 15), elapsedSeconds: elapsed, lastLine: `completed ${Math.floor(elapsed / 15)} startup steps` } };
  return { state: "ready", protocol: 1, pid: process.pid, version, startedAt, uptimeMs: elapsed * 1000, managers: [view] };
};
const unexpected = () => { throw new Error("unexpected call to the status-only worker"); };
const fixture: DaemonRequestWorker = { status, snapshotStatus: async () => status(), start() {}, close: async () => {}, settled: async () => {},
  cancelLogin: unexpected, holdServiceAdmission: unexpected, generationSeats: unexpected, prepareHostedHandoff: unexpected,
  abortHostedHandoff: unexpected, generationPending: unexpected, prepareGenerationRestart: unexpected, abortGenerationRestart: unexpected,
  handle(request, connection) {
    assert.equal(request.op, "status");
    connection.replyTask(connection.write({ v: 1, id: request.id, ok: true, result: status() }));
  },
};
const daemon = await serveDaemon({ paths, sessionDir: root, version, worker: async () => fixture });
try {
  started = performance.now();
  const installed = () => waitForInstalledDaemonGeneration(version, { installed: () => true, quiet: true });
  const hosted = () => waitForHostedGeneration(paths, version, [space], false, false);
  const waits = [installed, hosted];
  const results = await Promise.allSettled(waits.map(async (wait, index) => {
    try { await wait(); }
    finally { console.log(`${index === 0 ? "installed" : "hosted"} convergence returned after ${Math.round(performance.now() - started)} ms`); }
  }));
  for (const result of results) if (result.status === "rejected") console.log(String(result.reason));
  assert.ok(results.every(result => result.status === "fulfilled"), "both observers must survive the old wall deadline while the Manager advances");
  assert.ok(performance.now() - started >= 125_000);

  for (const [kind, reason] of [["manager refusal", /The space owner refused supervision/], ["worker refusal", /worker did not authenticate/]] as const) {
    scenario = kind;
    started = performance.now();
    await Promise.all(waits.map(wait => assert.rejects(wait(), reason)));
    const elapsed = Math.round(performance.now() - started);
    assert.ok(elapsed < 5000, `both observers return a definitive ${kind} promptly`);
    console.log(`both observers preserved the ${kind} within ${elapsed} ms`);
  }
} finally {
  await daemon.close();
  rmSync(root, { force: true, recursive: true });
}
emitSentinel({ passed: 6, failed: 0 });
