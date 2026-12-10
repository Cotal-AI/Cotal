import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { HarnessError } from "@1jehuang/jcode-sdk";
import { CotalEndpoint, isReachable, seedChannelRegistry } from "@cotal-ai/core";
import { BRIDGE_RECOVERY_WINDOW_MS, PERMANENT_BRIDGE_RECOVERY_CODES, permanentBridgeRecoveryFailure } from "../src/host.js";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const STALL_MARKER = "SIMULATE_PROVIDER_STALL";
const AUTH_TOKEN = "provider-refusal-smoke-token";
const CONTROL_KEY = "jcode-provider-refusal-control-token";
let explainTimeout = (): string => "";
async function waitFor<T>(name: string, read: () => T | undefined, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${name}${explainTimeout()}`);
    await sleep(100);
  }
}

const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}jcode-permanent-refusal-`));
// Control sockets are AF_UNIX: a long path under the tokened root can exceed sun_path.
const sockRoot = mkdtempSync(join("/tmp", "jpr-"));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const fake = fileURLToPath(new URL("./fake-jcode.mjs", import.meta.url));
const host = fileURLToPath(new URL("../src/host-main.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const shimDir = join(root, "bin");
const shim = join(shimDir, "jcode");
const log = join(root, "fake.jsonl");
const closeOnce = join(root, "first-bridge-closed");
const sessionState = join(root, "fake-session.json");
const nats = spawn("nats-server", ["-js", "-p", String(port), "-sd", join(root, "js")], { stdio: "ignore" });
teardownOnSignal(nats);
let child: ChildProcess | undefined;
let operator: CotalEndpoint | undefined;
let passed = 0;
const check = (name: string, condition: boolean, actual?: unknown): void => {
  assert.ok(condition, `${name}${actual === undefined ? "" : `: ${JSON.stringify(actual)}`}`);
  passed++;
  console.log(`  ✓ ${name}`);
};
function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n");
  if (!raw.endsWith("\n")) lines.pop();
  return lines.filter(Boolean).map((line) => JSON.parse(line) as T);
}
const entries = (): Array<{ ev: string; [key: string]: unknown }> =>
  readJsonLines(log);

try {
  const directCodes = [
    "handshake_failed",
    "invalid_instance_home",
    "invalid_request",
    "jcode_not_found",
    "unknown_request",
    "unknown_session",
    "unsupported_version",
  ];
  check(
    "the direct permanent classifier has exactly seven named SDK codes",
    PERMANENT_BRIDGE_RECOVERY_CODES.size === 7 &&
      directCodes.every((code) => PERMANENT_BRIDGE_RECOVERY_CODES.has(code)),
    [...PERMANENT_BRIDGE_RECOVERY_CODES],
  );
  check(
    "all seven direct SDK refusal categories classify as permanent",
    directCodes.filter((code) => permanentBridgeRecoveryFailure(new HarnessError(code, "synthetic refusal"))).length === 7,
  );
  const denied = new HarnessError("connect_failed", "permission denied");
  denied.cause = Object.assign(new Error("permission denied"), { code: "EACCES" });
  check("connect_failed with EACCES classifies as permanent", permanentBridgeRecoveryFailure(denied));
  const unknown = new HarnessError("future_sdk_code", "future refusal");
  check("an unknown HarnessError code remains transient by default", !permanentBridgeRecoveryFailure(unknown));

  mkdirSync(shimDir, { recursive: true });
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  chmodSync(shim, 0o755);
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await sleep(50);
  await seedChannelRegistry({ servers, space: "jcoderefuse", file: { defaults: { replay: false }, channels: { team: { replay: false } } } });
  operator = new CotalEndpoint({
    space: "jcoderefuse",
    servers,
    card: { name: "operator", kind: "agent", id: "operator" },
    channels: ["team"],
  });
  operator.on("error", () => {});
  let peerId: string | undefined;
  operator.on("presence", (event: { type: string; presence: { card: { id: string; name: string } } }) => {
    if (event.type !== "offline" && event.presence.card.name === "jcoderefuse") peerId = event.presence.card.id;
  });
  await operator.start();

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
  const inheritedJcodeHome = join(root, "source-jcode");
  mkdirSync(inheritedJcodeHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(inheritedJcodeHome, "auth.json"), AUTH_TOKEN, { mode: 0o600 });
  child = spawn(tsx, [host], {
    cwd: root,
    env: {
      ...env,
      PATH: `${shimDir}:${env.PATH ?? ""}`,
      FAKE_JCODE_LOG: log,
      FAKE_JCODE_CLOSE_ON_CONTENT: STALL_MARKER,
      FAKE_JCODE_CLOSE_ONCE_FILE: closeOnce,
      FAKE_JCODE_REFUSE_ATTACH_CODE: "invalid_request",
      FAKE_JCODE_REFUSE_ATTACH_AFTER_FILE: closeOnce,
      FAKE_JCODE_REFUSE_ATTACH_MESSAGE: "synthetic permanent attach refusal",
      FAKE_JCODE_SESSION_STATE: sessionState,
      JCODE_HOME: inheritedJcodeHome,
      COTAL_SPACE: "jcoderefuse",
      COTAL_NAME: "jcoderefuse",
      COTAL_ID: "jcoderefuse",
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_ALLOW_SUBSCRIBE: "team",
      COTAL_ALLOW_PUBLISH: "team",
      COTAL_JCODE_HOME: root,
      COTAL_JCODE_TUI: "0",
      COTAL_CONTROL_SOCKET: join(sockRoot, "control.sock"),
      COTAL_CONTROL_KEY: CONTROL_KEY, COTAL_CONTROL_VERSION: "1",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  const startedAt = Date.now();
  let markerAt: number | undefined;
  // What a timed-out wait adds to its error: the host's state and stderr tail, and the fake's events in
  // order. Only event names, codes and a request's type are listed, never a logged frame's body or the
  // fake's env record.
  const eventLabel = (entry: { ev: string; [key: string]: unknown }): string => {
    if (entry.ev === "request") {
      const req = (entry.frame as { req?: unknown } | undefined)?.req;
      return typeof req === "string" ? `request(${req})` : "request";
    }
    return typeof entry.code === "string" ? `${entry.ev}(${entry.code})` : entry.ev;
  };
  explainTimeout = (): string => {
    const state = child!.exitCode === null && child!.signalCode === null
      ? `still running (pid ${child!.pid})`
      : `exited code=${child!.exitCode} signal=${child!.signalCode}`;
    const events: Array<[string, number]> = [];
    try {
      for (const entry of entries()) {
        const label = eventLabel(entry);
        const last = events[events.length - 1];
        if (last?.[0] === label) last[1]++;
        else events.push([label, 1]);
      }
    } catch (error) {
      events.push([`log unreadable: ${(error as Error).message}`, 1]);
    }
    const tail = stderr.split("\n").filter(Boolean).slice(-20).join("\n    ")
      .split(AUTH_TOKEN).join("<fixture token>").split(CONTROL_KEY).join("<fixture key>");
    const elapsed = markerAt === undefined
      ? `${Date.now() - startedAt} ms since the host started; the stall marker was not sent yet`
      : `${Date.now() - markerAt} ms since the stall marker was sent`;
    return [
      "",
      `  elapsed: ${elapsed}`,
      `  host child: ${state}`,
      `  fake log events (${events.length} runs): ${events.map(([label, n]) => n > 1 ? `${label} x${n}` : label).join(", ") || "none"}`,
      `  host stderr, last 20 lines:${tail ? `\n    ${tail}` : " (empty)"}`,
    ].join("\n");
  };

  await waitFor("initial bridge", () => entries().find((entry) => entry.ev === "listening"));
  await waitFor("mesh presence", () => peerId);
  check("the shipped Jcode host joins before the provider stall (instrument control)", Boolean(peerId));
  // `listening` is the fake's socket being up and presence is the host announcing itself on the
  // mesh. Neither says the host has a jcode SESSION, and the stall marker is delivered as a turn, so
  // a marker that arrives before the session exists has nothing to run on. The host creates or
  // attaches its session in its boot sequence rather than on the first turn (`host.ts`, beside the
  // SIGINT handlers), so this wait resolves during startup and cannot deadlock on the turn it is
  // gating. `fake-jcode.mjs` logs `session_path` for exactly this use: "Recorded so a test can
  // assert WHICH path the host took, not merely that it started."
  await waitFor("the host's jcode session", () => entries().find((entry) => entry.ev === "session_path"));
  // The host's first turn after it joins carries its join notice. A message that reaches the seat while
  // that turn runs is steered into it and acknowledged, so it never becomes the turn that stalls. The
  // fake logs `turn_done_emitted` with the turn's content, which marks the end of that turn.
  await waitFor("the host's join-notice turn to finish", () =>
    entries().find((entry) =>
      entry.ev === "turn_done_emitted" && String(entry.content ?? "").includes("captured before this join"),
    ),
  );
  // Delivery and behaviour are separate waits on purpose. The fake logs every inbound frame, so the
  // marker ARRIVING at the bridge is directly observable, and the refusal below is downstream of
  // that arrival. Shard 3 reddened twice on 2026-10-01 (01c8af371 and 8e57aa9fc), both at `timed out
  // waiting for persistent permanent replacement refusal` and both green on a re-run with no code
  // change, and the single combined wait could not say whether the marker had even reached the
  // bridge. A timeout on the first wait now names the delivery; a timeout on the second names the
  // host's recovery, which is the defect this suite exists to catch.
  //
  // A marker that reaches the host while its join-notice turn is ending is steered into that turn
  // (`soft_interrupt`) and acknowledged, so it never becomes the turn that stalls. The fake logs a
  // `turn_run` for every turn it runs, so a marker that arrived as a steer and was followed by no such
  // turn is sent again as a fresh directed message, at most `MARKER_ATTEMPTS` times in all.
  const markerRequests = () => entries().filter((entry) =>
    entry.ev === "request" && String((entry.frame as { content?: unknown } | undefined)?.content ?? "").includes(STALL_MARKER));
  const markerTurnRan = () => entries().some((entry) => entry.ev === "turn_run" && String(entry.content ?? "").includes(STALL_MARKER));
  const MARKER_ATTEMPTS = 3;
  const STEER_SETTLE_MS = 3_000;
  const steered: string[] = [];
  for (let attempt = 1; ; attempt++) {
    const already = markerRequests().length;
    markerAt = Date.now();
    await operator.unicast(peerId!, STALL_MARKER);
    // An earlier attempt that the host redrove as a turn after all ends this wait too: that turn closes
    // the bridge, and the host would not deliver this attempt while it recovers.
    const arrived = await waitFor(`the stall marker to reach the bridge (attempt ${attempt} of ${MARKER_ATTEMPTS})`, () =>
      markerRequests()[already] ?? (markerTurnRan() ? markerRequests().at(-1) : undefined));
    const label = eventLabel(arrived);
    if (label !== "request(soft_interrupt)") break;
    const turnEnd = Date.now() + STEER_SETTLE_MS;
    while (!markerTurnRan() && Date.now() < turnEnd) await sleep(100);
    if (markerTurnRan()) break;
    steered.push(label);
    console.log(`  stall marker attempt ${attempt} of ${MARKER_ATTEMPTS} was steered into a turn that was ending (${label}) and no turn followed; sending it again`);
    if (attempt === MARKER_ATTEMPTS)
      throw new Error(`the stall marker was steered into an ending turn on all ${MARKER_ATTEMPTS} attempts (${steered.join(", ")}), so it never became a turn${explainTimeout()}`);
  }
  // The refusal answers the replacement's attach, so it arrives inside the host's recovery window,
  // after the broken tree's teardown and the relaunch (#1219).
  await waitFor("persistent permanent replacement refusal", () =>
    entries().find((entry) => entry.ev === "attach_refused" && entry.code === "invalid_request"),
    BRIDGE_RECOVERY_WINDOW_MS,
  );
  const terminalDeadline = Date.now() + 10_000;
  while (
    child.exitCode === null &&
    entries().filter((entry) => entry.ev === "listening").length < 3 &&
    Date.now() < terminalDeadline
  ) await sleep(100);
  const launches = entries().filter((entry) => entry.ev === "listening");
  const refusals = entries().filter((entry) => entry.ev === "attach_refused");
  check(
    "a persistent invalid_request replacement refusal is terminal before another launch",
    child.exitCode === 1 &&
      launches.length === 2 &&
      refusals.length === 1 &&
      stderr.includes("recovery failed: invalid_request: synthetic permanent attach refusal") &&
      !stderr.includes("replacement not ready yet; retrying"),
    { code: child.exitCode, launches: launches.length, refusals: refusals.length, stderr },
  );
  console.log(`\nJCODE PROVIDER PERMANENT-REFUSAL SMOKE: ${passed} checks passed`);
} finally {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  for (const entry of entries()) {
    if (entry.ev !== "listening" || typeof entry.pid !== "number") continue;
    try { process.kill(entry.pid, "SIGKILL"); } catch { /* already gone */ }
  }
  await operator?.stop().catch(() => {});
  nats.kill("SIGKILL");
  await sleep(100);
  rmSync(sockRoot, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
