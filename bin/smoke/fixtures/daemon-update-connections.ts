import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { endpointToken, spacePrefix } from "@cotal-ai/core";
import { smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { openVerified, queryDaemon } from "../../daemon/client.js";
import type { DaemonPaths } from "../../daemon/endpoint.js";
import { encode, type DaemonResponse } from "../../daemon/protocol.js";

const watchId = "retained-watch";
const splitId = "split-at-activation";
const frameTail = 'atus"}\n';

export function updateRequestGate() {
  let release!: () => void;
  let arrived!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entered = new Promise<void>(resolve => { arrived = resolve; });
  return { entered, release, wait() { arrived(); return held; } };
}

export async function watchUpdateConnections(paths: DaemonPaths) {
  const socket = await openVerified({ paths, timeoutMs: 1000 });
  const { dev, ino } = statSync(paths.socket);
  const frames: DaemonResponse[] = [];
  const errors: string[] = [];
  let closed = false;
  socket.once("close", () => { closed = true; });
  socket.once("error", error => { closed = true; errors.push(error.message); });
  createInterface({ input: socket }).on("line", line => {
    try { frames.push(JSON.parse(line) as DaemonResponse); }
    catch { errors.push("invalid JSON from daemon socket"); }
  });
  socket.write(encode({ v: 1, id: watchId, op: "status-watch" }));
  socket.write(`{"v":1,"id":"${splitId}","op":"st`);

  const receive = async (version: string, id: string, watch: boolean, timeout: number) => {
    const deadline = performance.now() + timeout;
    do {
      assert.equal(closed, false, "the authenticated status watch must stay open across activation with an established machine service");
      assert.deepEqual(errors, []);
      const match = frames.find(frame => frame.ok && frame.id === id && ("event" in frame) === watch
        && "result" in frame && "version" in frame.result && frame.result.version === version);
      if (match) return;
      await sleep(20);
    } while (performance.now() < deadline);
    assert.fail(`${id} did not receive daemon ${version} in ${timeout} ms`);
  };

  return {
    async checkA() { await receive("0.151.2", watchId, true, 5000); },
    checkWorkerRestart() {
      assert.equal(closed, false, "worker death ended the authenticated status watch");
      assert.deepEqual(errors, []);
      assert.ok(frames.some(frame => frame.ok && "event" in frame && frame.event === "status" && frame.result.generation?.waiting.includes("worker exited")), "worker death did not publish the unavailable state on the original watch");
    },
    async checkB() {
      await receive("0.151.3", watchId, true, 1000);
      const current = statSync(paths.socket);
      assert.deepEqual({ dev: current.dev, ino: current.ino }, { dev, ino }, "activation replaced the public listener inode");
      socket.write(frameTail);
      await receive("0.151.3", splitId, false, 1000);
      assert.equal(frames.filter(frame => frame.id === splitId).length, 1, "split request must answer once");
    },
    close() { socket.destroy(); },
  };
}

interface BrokerConnection {
  cid: number;
  subscriptions_list_detail?: { subject: string; qgroup?: string }[];
}

export async function readMachineBindings(monitorPort: number, space: string, instanceId: string) {
  const response = await fetch(`http://127.0.0.1:${monitorPort}/connz?subs=detail&limit=8192`, { signal: AbortSignal.timeout(3000) });
  assert.ok(response.ok, "fixture broker did not report connections");
  const { connections } = await response.json() as { connections: BrokerConnection[] };
  const subjects = ["ep", "ep.v1"].flatMap(rail => ["describe", "machine-status"].flatMap(command =>
    ["one", "all", "inst"].map(mode => `${spacePrefix(space)}.${rail}.${mode}.${endpointToken("ai.cotal.machine")}.${mode === "inst" ? `${instanceId}.` : ""}${command}.>`)));
  const expected = new Set(subjects);
  const bindings = connections.flatMap(connection => (connection.subscriptions_list_detail ?? [])
    .filter(row => expected.has(row.subject)).map(({ subject, qgroup }) => ({ cid: connection.cid, subject, qgroup })));
  assert.deepEqual([...new Set(bindings.map(row => row.subject))].sort(), subjects.sort(), "machine-service broker bindings disappeared");
  return bindings.sort((left, right) => left.cid - right.cid || left.subject.localeCompare(right.subject));
}

export async function observeAcrossActivation(signal: AbortSignal, observe: () => Promise<void>) {
  const failures = new Set<string>();
  let successes = 0;
  let failedSamples = 0;
  let firstFailureAt: number | undefined;
  let maxElapsedMs = 0;
  do {
    const start = performance.now();
    try { await observe(); successes++; maxElapsedMs = Math.max(maxElapsedMs, performance.now() - start); }
    catch (error) {
      failedSamples++;
      firstFailureAt ??= Date.now();
      if (failures.size < 10) failures.add(error instanceof Error ? error.message : String(error));
    }
    if (!signal.aborted) await sleep(100);
  } while (!signal.aborted);
  return { successes, failedSamples, failures: [...failures], maxElapsedMs: Math.ceil(maxElapsedMs), ...(firstFailureAt === undefined ? {} : { firstFailureAt }) };
}

export async function probeVerifiedClient(paths: DaemonPaths) {
  const reply = await queryDaemon({ paths, timeoutMs: 3000 });
  assert.ok(reply.ok, "fresh authenticated client could not query daemon status");
  return reply.result;
}

export function watchDesktopUpdate(node: string, entry: string, cwd: string, env: NodeJS.ProcessEnv) {
  const bridge = spawn(node, [entry, "daemon", "desktop"], { cwd, env: smokeTelemetryEnv(env), stdio: ["pipe", "pipe", "pipe"] });
  let terminated = false;
  let stderr = "";
  let terminalFrame = "";
  const versions = new Set<string>();
  bridge.on("error", error => { terminalFrame = error.message; terminated = true; });
  bridge.once("close", (code, signal) => { terminalFrame ||= `bridge exited (${code ?? signal})`; terminated = true; });
  bridge.stderr.on("data", bytes => { stderr = (stderr + String(bytes)).slice(-1024); });
  createInterface({ input: bridge.stdout }).on("line", line => {
    try {
      const frame = JSON.parse(line);
      if (frame.ok && frame.event === "status" && frame.watchMode === "push") versions.add(frame.result.version);
      else if (frame.event === "result") {
        terminalFrame = frame.ok ? "bridge reported end of stream" : `${frame.error?.code}: ${frame.error?.message}`;
        terminated = true;
      }
    } catch { terminalFrame = "invalid desktop bridge frame"; terminated = true; }
  });
  bridge.stdin.on("error", error => { terminalFrame = error.message; terminated = true; });
  bridge.stdin.end('{"op":"status-watch"}\n');
  return {
    async check(version: string, timeout: number) {
      const deadline = performance.now() + timeout;
      while (!terminated && !versions.has(version) && performance.now() < deadline) await sleep(20);
      assert.equal(terminated, false, `desktop push watch must remain open: ${terminalFrame} ${stderr}`.trimEnd());
      assert.ok(versions.has(version), `desktop push watch did not receive ${version}`);
    },
    close() {
      bridge.stdin.destroy();
      if (bridge.exitCode === null && bridge.signalCode === null) bridge.kill();
    },
  };
}

export async function holdUpdateRequests(paths: DaemonPaths, idp: string, space: string) {
  const socket = await openVerified({ paths, timeoutMs: 1000 });
  const frames: DaemonResponse[] = [];
  let invalid = false;
  let closed = false;
  socket.once("close", () => { closed = true; });
  socket.once("error", () => { closed = true; });
  createInterface({ input: socket }).on("line", line => {
    try { frames.push(JSON.parse(line) as DaemonResponse); }
    catch { invalid = true; }
  });
  socket.write(encode({ v: 1, id: "held-login", op: "login-start", idp }));
  socket.write(encode({ v: 1, id: "held-check", op: "connect-check", space }));
  const receive = async (label: string, matches: (frame: DaemonResponse) => boolean, timeout: number) => {
    const deadline = performance.now() + timeout;
    while (!closed && !frames.some(matches) && performance.now() < deadline) await sleep(20);
    assert.equal(invalid, false, "invalid JSON from daemon socket");
    assert.equal(closed, false, `daemon closed the accepted socket for ${label}`);
    assert.equal(frames.filter(matches).length, 1, `${label} must arrive once`);
  };
  return {
    prompt: () => receive("login prompt", f => f.id === "held-login" && f.ok && "event" in f && f.event === "login-prompt", 10000),
    interrupted: () => receive("interrupted connect-check", f => f.id === "held-check" && !f.ok && f.error.code === "OPERATION_UNKNOWN", 5000),
    results: () => Promise.all([
      receive("login result", f => f.id === "held-login" && f.ok && "event" in f && f.event === "login-result" && f.result.outcome === "signed-in", 10000),
      receive("connect-check reply", f => f.id === "held-check" && f.ok && "result" in f && "outcome" in f.result && f.result.outcome === "ready-to-register", 10000),
    ]),
    close() { socket.destroy(); },
  };
}
