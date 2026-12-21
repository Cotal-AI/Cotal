import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, isReachable, seedChannelRegistry } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, freePort, teardownOnSignal, teardownPathOnSignal } from "@cotal-ai/smoke-kit";
import { BRIDGE_RECOVERY_WINDOW_MS } from "../src/host.js";

// #781: a provider stream can make Jcode close the Harness API connection while a seat is in an
// inbox-driven turn. That failed turn must not take the mesh seat down with it. This uses the real
// host, SDK, Unix socket, NATS endpoint, and a process-per-bridge Harness fake: the first bridge
// deliberately closes on a delivered message, then the recovered bridge proves it reattached the
// same session and can accept later mesh work.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// A wait on a step of a bridge recovery passes the host's own BRIDGE_RECOVERY_WINDOW_MS. On a loaded
// runner, teardown, relaunch and attach can outlast the 20 s default while the host is still inside
// its window, and a shorter budget reds a recovery the host is entitled to finish (#1219).
async function waitFor<T>(name: string, read: () => T | undefined, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${name}`);
    }
    await sleep(100);
  }
}

// Keep mutation groups independent while the default smoke still executes both.
const startupOnly = process.argv.includes("--startup-only");
const steadyOnly = process.argv.includes("--steady-only");
assert.ok(!(startupOnly && steadyOnly), "choose at most one recovery group");

const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}jcode-provider-disconnect-`));
// Control sockets are AF_UNIX. Keep them under a short root so a deep TMPDIR cannot put the path
// over sun_path (104 bytes on macOS, 108 on Linux) and replace the outcome under test with a
// control-listen error.
const sockRoot = mkdtempSync(join("/tmp", "cjp-"));
// The socket root is not under `root`, so it needs its own removal, and its own signal backstop.
const releaseSockRoot = teardownPathOnSignal(sockRoot);
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const fake = fileURLToPath(new URL("./fake-jcode.mjs", import.meta.url));
const host = fileURLToPath(new URL("../src/host-main.ts", import.meta.url));
const tsx = fileURLToPath(new URL("../node_modules/.bin/tsx", import.meta.url));
const shimDir = join(root, "bin");
const shim = join(shimDir, "jcode");
const log = join(root, "fake.jsonl");
const closeOnce = join(root, "first-bridge-closed");
const failAttachOnce = join(root, "recovery-attach-failed");
const sessionState = join(root, "fake-session.json");
const safetyLog = join(root, "safety.jsonl");
const safetyCloseOnce = join(root, "safety-first-bridge-closed");
const safetyFailAttachOnce = join(root, "safety-recovery-attach-failed");
const safetySessionState = join(root, "safety-session.json");
const safetyLaunchCount = join(root, "safety-launch-count");
const safetyProbeLog = join(root, "safety-version-probes");
const kickoffLog = join(root, "kickoff.jsonl");
const kickoffSessionState = join(root, "kickoff-session.json");
const kickoffNoticeClosed = join(root, "kickoff-notice-closed");
const guardLog = join(root, "guard-kickoff.jsonl");
const guardIdle = join(root, "guard-native-idle");
const guardSteerAck = join(root, "guard-steer-ack");
const guardSteerIdle = join(root, "guard-steer-idle");
const receiptLog = join(root, "receipt-kickoff.jsonl");
const receiptIdle = join(root, "receipt-native-idle");
const receiptAck = join(root, "receipt-steer-ack");
const receiptPickupEnd = join(root, "receipt-pickup-end");
const ambiguousLog = join(root, "ambiguous-kickoff.jsonl");
const ambiguousSessionState = join(root, "ambiguous-session.json");
const ambiguousRequestClosed = join(root, "ambiguous-request-closed");
const ambiguousCloseRelease = join(root, "ambiguous-close-release");
const nats = spawn("nats-server", ["-js", "-p", String(port), "-sd", join(root, "js")], { stdio: "ignore" });
teardownOnSignal(nats);
let child: ChildProcess | undefined;
let safetyChild: ChildProcess | undefined;
let kickoffChild: ChildProcess | undefined;
let ambiguousChild: ChildProcess | undefined;
let guardChild: ChildProcess | undefined;
let receiptChild: ChildProcess | undefined;
let operator: CotalEndpoint | undefined;
let pass = 0;
const check = (name: string, condition: boolean, actual?: unknown): void => {
  assert.ok(condition, `${name}${actual === undefined ? "" : `: ${JSON.stringify(actual)}`}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
// A cell that records its failure and lets the suite go on, so the cells after it keep their results.
let softFailed = 0;
const softCheck = (name: string, condition: boolean, actual?: unknown): void => {
  if (condition) return check(name, true);
  softFailed++;
  console.log(`  FAIL  ${name}${actual === undefined ? "" : `: ${JSON.stringify(actual)}`}`);
};
function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n");
  if (!raw.endsWith("\n")) lines.pop();
  return lines.filter(Boolean).map((line) => JSON.parse(line) as T);
}
const entriesOf = (path: string): Array<{ ev: string; [key: string]: unknown }> =>
  readJsonLines(path);
const entries = (): Array<{ ev: string; [key: string]: unknown }> => entriesOf(log);
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

try {
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  chmodSync(shim, 0o755);
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await sleep(50);
  await seedChannelRegistry({ servers, space: "jcodeclose", file: { defaults: { replay: false }, channels: { team: { replay: false } } } });
  operator = new CotalEndpoint({
    space: "jcodeclose",
    servers,
    card: { name: "operator", kind: "agent", id: "operator" },
    channels: ["team"],
  });
  operator.on("error", () => {});
  let peerId: string | undefined;
  let safetyPeerId: string | undefined;
  let ambiguousPeerId: string | undefined;
  let guardPeerId: string | undefined;
  let receiptPeerId: string | undefined;
  operator.on("presence", (event: { type: string; presence: { card: { id: string; name: string } } }) => {
    if (event.type !== "offline" && event.presence.card.name === "jcodepeer") peerId = event.presence.card.id;
    if (event.type !== "offline" && event.presence.card.name === "jcodesafety") safetyPeerId = event.presence.card.id;
    if (event.type !== "offline" && event.presence.card.name === "jcodeambiguous") ambiguousPeerId = event.presence.card.id;
    if (event.type !== "offline" && event.presence.card.name === "jcodeguard") guardPeerId = event.presence.card.id;
    if (event.type !== "offline" && event.presence.card.name === "jcodereceipt") receiptPeerId = event.presence.card.id;
  });
  await operator.start();

  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
  const inheritedJcodeHome = join(root, "source-jcode");
  mkdirSync(inheritedJcodeHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(inheritedJcodeHome, "auth.json"), "provider-disconnect-smoke-token", { mode: 0o600 });

  if (!steadyOnly) {
    // A close after the refused notice but before drive() dispatches the busy startup kickoff leaves
    // that kickoff provably unsent. Recovery must reattach and drive it without any inbox wake.
    kickoffChild = spawn(tsx, [host], {
      cwd: root,
      env: {
        ...env,
        PATH: `${shimDir}:${env.PATH ?? ""}`,
        FAKE_JCODE_LOG: kickoffLog,
        FAKE_JCODE_BUSY_MODEL: "1",
        FAKE_JCODE_BUSY_AFTER_READINESS: "1",
        FAKE_JCODE_BUSY_AFTER_READINESS_STATUS: "1",
        FAKE_JCODE_BUSY_HOLD_MS: "500",
        FAKE_JCODE_CLOSE_AFTER_BUSY_NOTICE_FILE: kickoffNoticeClosed,
        FAKE_JCODE_SESSION_STATE: kickoffSessionState,
        JCODE_HOME: inheritedJcodeHome,
        COTAL_SPACE: "jcodeclose",
        COTAL_NAME: "jcodekickoff",
        COTAL_ID: "jcodekickoff",
        COTAL_SERVERS: servers,
        COTAL_SUBSCRIBE: "team",
        COTAL_ALLOW_SUBSCRIBE: "team",
        COTAL_ALLOW_PUBLISH: "team",
        COTAL_JCODE_HOME: root,
        COTAL_JCODE_TUI: "0",
        COTAL_JCODE_PROMPT: "KICKOFF-PENDING-ACROSS-RECOVERY",
        COTAL_CONTROL_SOCKET: join(sockRoot, "kickoff-control.sock"),
        COTAL_CONTROL_KEY: "jcode-kickoff-recovery-token", COTAL_CONTROL_VERSION: "1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let kickoffStderr = "";
    kickoffChild.stderr?.on("data", (chunk: Buffer) => (kickoffStderr += chunk.toString()));
    await waitFor("pending-kickoff notice close", () => existsSync(kickoffNoticeClosed) ? true : undefined);
    await waitFor("pending-kickoff recovery reattachment", () => {
      const attaches = entriesOf(kickoffLog).filter((entry) => entry.ev === "session_path" && entry.req === "attach_session");
      return attaches.length ? attaches : undefined;
    }, BRIDGE_RECOVERY_WINDOW_MS);
    const recoveredKickoff = await waitFor("pending kickoff after recovery without inbox wake", () => {
      const turns = entriesOf(kickoffLog).filter(
        (entry) => entry.ev === "request" && (entry.frame as { req?: string; content?: string; no_reply?: boolean }).req === "send_message" &&
          !(entry.frame as { no_reply?: boolean }).no_reply &&
          String((entry.frame as { content?: string }).content).includes("KICKOFF-PENDING-ACROSS-RECOVERY"),
      );
      return turns.length ? turns : undefined;
    }).catch(() => []);
    check("a startup kickoff still pending before send is delivered once after recovery without an inbox wake", recoveredKickoff.length === 1, { recoveredKickoff, stderr: kickoffStderr });
    await waitFor("pending kickoff recovery turn boundary", () => entriesOf(kickoffLog).find((entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes("KICKOFF-PENDING-ACROSS-RECOVERY")));
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    const stableRecoveredKickoffs = entriesOf(kickoffLog).filter(
      (entry) => entry.ev === "request" && (entry.frame as { req?: string; content?: string; no_reply?: boolean }).req === "send_message" &&
        !(entry.frame as { no_reply?: boolean }).no_reply && String((entry.frame as { content?: string }).content).includes("KICKOFF-PENDING-ACROSS-RECOVERY"),
    );
    check("the recovered pre-send kickoff is not duplicated", stableRecoveredKickoffs.length === 1, stableRecoveredKickoffs);
    kickoffChild.kill("SIGTERM");
    await Promise.race([once(kickoffChild, "exit"), sleep(15_000)]);

    // A directed delivery can enter drive while an earlier steer is still awaiting its reply.
    // Hold that reply, observe the host waiting, then make the native session busy before acking.
    guardChild = spawn(tsx, [host], {
      cwd: root,
      env: {
        ...env,
        PATH: `${shimDir}:${env.PATH ?? ""}`,
        FAKE_JCODE_LOG: guardLog,
        FAKE_JCODE_BUSY_MODEL: "1",
        FAKE_JCODE_BUSY_AFTER_READINESS: "1",
        FAKE_JCODE_BUSY_AFTER_READINESS_STATUS: "1",
        FAKE_JCODE_BUSY_RELEASE_FILE: guardIdle,
        FAKE_JCODE_STEER_RELEASE_FILE: guardSteerAck,
        FAKE_JCODE_STEER_IDLE_FILE: guardSteerIdle,
        JCODE_HOME: inheritedJcodeHome,
        COTAL_SPACE: "jcodeclose",
        COTAL_NAME: "jcodeguard",
        COTAL_ID: "jcodeguard",
        COTAL_SERVERS: servers,
        COTAL_SUBSCRIBE: "team",
        COTAL_ALLOW_SUBSCRIBE: "team",
        COTAL_ALLOW_PUBLISH: "team",
        COTAL_JCODE_HOME: root,
        COTAL_JCODE_TUI: "0",
        COTAL_JCODE_PROMPT: "KICKOFF-AFTER-SECOND-GUARD",
        COTAL_CONTROL_SOCKET: join(sockRoot, "guard-control.sock"),
        COTAL_CONTROL_KEY: "guard-control-token", COTAL_CONTROL_VERSION: "1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let guardStderr = "";
    guardChild.stderr?.on("data", (chunk: Buffer) => (guardStderr += chunk.toString()));
    await waitFor("guard peer joins", () => guardPeerId);
    await waitFor("guard peer has an external busy turn", () =>
      entriesOf(guardLog).find((entry) => entry.ev === "busy_after_readiness_status" && entry.status === "working"));
    await operator.unicast(guardPeerId!, "STEER-HELD-BEFORE-KICKOFF");
    await waitFor("first steer reply is held", () => entriesOf(guardLog).find((entry) => entry.ev === "steer_held"));
    writeFileSync(guardIdle, "idle");
    for (let attempt = 0; attempt < 100 && !guardStderr.includes("startup kickoff waiting for in-flight steering"); attempt++) {
      await operator.unicast(guardPeerId!, "WAKE-KICKOFF-WHILE-STEER-PENDING");
      await sleep(100);
    }
    check("the second guard fixture observes startup waiting on an unacknowledged steer", guardStderr.includes("startup kickoff waiting for in-flight steering"), guardStderr);
    writeFileSync(guardSteerAck, "ack");
    await waitFor("the host defers after native state changes during steering", () =>
      guardStderr.includes("deferred turn after steering: native session unavailable") ? true : undefined);
    writeFileSync(guardSteerIdle, "idle");
    const guardKickoffs = await waitFor("kickoff after the observed second pre-send guard", () => {
      const turns = entriesOf(guardLog).filter((entry) => {
        const frame = entry.frame as { req?: string; no_reply?: boolean; content?: string } | undefined;
        return entry.ev === "request" && frame?.req === "send_message" && !frame.no_reply &&
          String(frame.content).includes("KICKOFF-AFTER-SECOND-GUARD");
      });
      return turns.length ? turns : undefined;
    }).catch(() => []);
    check("a startup kickoff survives native state changing while steering settles", guardKickoffs.length === 1, { guardKickoffs, stderr: guardStderr });
    guardChild.kill("SIGTERM");
    await Promise.race([once(guardChild, "exit"), sleep(15_000)]);

    // A steer's ok proves only receipt. Jcode can then start a turn for the words with no status or
    // phase, and the kickoff that ok released is refused as busy. Recorded without throwing, so the
    // cells after it run as before.
    receiptChild = spawn(tsx, [host], {
      cwd: root,
      env: {
        ...env,
        PATH: `${shimDir}:${env.PATH ?? ""}`,
        FAKE_JCODE_LOG: receiptLog,
        FAKE_JCODE_BUSY_MODEL: "1",
        FAKE_JCODE_BUSY_AFTER_READINESS: "1",
        FAKE_JCODE_BUSY_AFTER_READINESS_STATUS: "1",
        FAKE_JCODE_BUSY_RELEASE_FILE: receiptIdle,
        FAKE_JCODE_STEER_RECEIPT_FILE: receiptAck,
        FAKE_JCODE_PICKUP_END_FILE: receiptPickupEnd,
        JCODE_HOME: inheritedJcodeHome,
        COTAL_SPACE: "jcodeclose",
        COTAL_NAME: "jcodereceipt",
        COTAL_ID: "jcodereceipt",
        COTAL_SERVERS: servers,
        COTAL_SUBSCRIBE: "team",
        COTAL_ALLOW_SUBSCRIBE: "team",
        COTAL_ALLOW_PUBLISH: "team",
        COTAL_JCODE_HOME: root,
        COTAL_JCODE_TUI: "0",
        COTAL_JCODE_PROMPT: "KICKOFF-AFTER-STEER-RECEIPT",
        COTAL_CONTROL_SOCKET: join(sockRoot, "receipt-control.sock"),
        COTAL_CONTROL_KEY: "receipt-control-token", COTAL_CONTROL_VERSION: "1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let receiptStderr = "";
    receiptChild.stderr?.on("data", (chunk: Buffer) => (receiptStderr += chunk.toString()));
    const receiptCell = "a startup kickoff refused while a steer's pickup turn runs survives and runs once that turn ends";
    try {
      await waitFor("receipt peer joins", () => receiptPeerId);
      await waitFor("receipt peer has an external busy turn", () =>
        entriesOf(receiptLog).find((entry) => entry.ev === "busy_after_readiness_status" && entry.status === "working"));
      await operator.unicast(receiptPeerId!, "STEER-RECEIPT-BEFORE-KICKOFF");
      await waitFor("the steer's receipt is held", () => entriesOf(receiptLog).find((entry) => entry.ev === "steer_receipt_held"));
      writeFileSync(receiptIdle, "idle");
      for (let attempt = 0; attempt < 100 && !receiptStderr.includes("startup kickoff waiting for in-flight steering"); attempt++) {
        await operator.unicast(receiptPeerId!, "WAKE-KICKOFF-WHILE-RECEIPT-PENDING");
        await sleep(100);
      }
      softCheck("control: startup waits on the steer whose reply is held", receiptStderr.includes("startup kickoff waiting for in-flight steering"), receiptStderr);
      const kickoffRuns = () => entriesOf(receiptLog).filter((entry) => entry.ev === "turn_run" && String(entry.content).includes("KICKOFF-AFTER-STEER-RECEIPT"));
      writeFileSync(receiptAck, "ack");
      await waitFor("the steer's pickup turn starts", () => entriesOf(receiptLog).find((entry) => entry.ev === "steer_injected" && entry.point === "turn_start"));
      await sleep(500);
      writeFileSync(receiptPickupEnd, "done");
      await waitFor("the pickup turn ends", () => entriesOf(receiptLog).find((entry) => entry.ev === "pickup_turn_done"));
      await waitFor("kickoff runs after the steer's pickup turn", () => kickoffRuns().length ? kickoffRuns() : undefined).catch(() => []);
      // The cell proves the refusal it names: Jcode refused the kickoff while the pickup turn ran,
      // no kickoff ran before that turn's end, and exactly one ran after it.
      const order = entriesOf(receiptLog);
      const isKickoff = (entry: { ev: string; [key: string]: unknown }) => String(entry.content).includes("KICKOFF-AFTER-STEER-RECEIPT");
      const pickupEnd = order.findIndex((entry) => entry.ev === "pickup_turn_done");
      const refused = order.filter((entry, index) => entry.ev === "busy_message_refused" && isKickoff(entry) && index < pickupEnd);
      const runsBefore = order.filter((entry, index) => entry.ev === "turn_run" && isKickoff(entry) && index < pickupEnd);
      const runsAfter = order.filter((entry, index) => entry.ev === "turn_run" && isKickoff(entry) && index > pickupEnd);
      softCheck(receiptCell, pickupEnd >= 0 && refused.length >= 1 && runsBefore.length === 0 && runsAfter.length === 1,
        { pickupEnd, refused, runsBefore, runsAfter, stderr: receiptStderr });
    } catch (error) {
      softCheck(receiptCell, false, { error: (error as Error).message, stderr: receiptStderr });
    } finally {
      // Whatever the cell's outcome, nothing it started outlives it: the host, each fake bridge it
      // launched, its control socket and its knob files. Its log stays for the KEEP archive.
      if (receiptChild.exitCode === null) {
        receiptChild.kill("SIGTERM");
        await Promise.race([once(receiptChild, "exit"), sleep(15_000)]);
      }
      if (receiptChild.exitCode === null && receiptChild.signalCode === null) receiptChild.kill("SIGKILL");
      for (const entry of entriesOf(receiptLog)) {
        if (entry.ev !== "listening" || typeof entry.pid !== "number") continue;
        try {
          process.kill(entry.pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      for (const path of [receiptIdle, receiptAck, receiptPickupEnd, join(sockRoot, "receipt-control.sock")]) rmSync(path, { force: true });
    }

    // Once run() has emitted its request, acceptance is unknowable across a close. Recovery may restore
    // the seat, but it must not invent a second kickoff attempt or claim that the first executed.
    ambiguousChild = spawn(tsx, [host], {
      cwd: root,
      env: {
        ...env,
        PATH: `${shimDir}:${env.PATH ?? ""}`,
        FAKE_JCODE_LOG: ambiguousLog,
        FAKE_JCODE_CLOSE_BEFORE_ACCEPT_ON_CONTENT: "KICKOFF-DISPATCHED-OUTCOME-UNKNOWN",
        FAKE_JCODE_ERROR_BEFORE_CLOSE: "1",
        FAKE_JCODE_ERROR_CLOSE_RELEASE_FILE: ambiguousCloseRelease,
        FAKE_JCODE_CLOSE_BEFORE_ACCEPT_ONCE_FILE: ambiguousRequestClosed,
        FAKE_JCODE_SESSION_STATE: ambiguousSessionState,
        JCODE_HOME: inheritedJcodeHome,
        COTAL_SPACE: "jcodeclose",
        COTAL_NAME: "jcodeambiguous",
        COTAL_ID: "jcodeambiguous",
        COTAL_SERVERS: servers,
        COTAL_SUBSCRIBE: "team",
        COTAL_ALLOW_SUBSCRIBE: "team",
        COTAL_ALLOW_PUBLISH: "team",
        COTAL_JCODE_HOME: root,
        COTAL_JCODE_TUI: "0",
        COTAL_JCODE_PROMPT: "KICKOFF-DISPATCHED-OUTCOME-UNKNOWN",
        COTAL_CONTROL_SOCKET: join(sockRoot, "ambiguous-control.sock"),
        COTAL_CONTROL_KEY: "jcode-ambiguous-kickoff-token", COTAL_CONTROL_VERSION: "1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let ambiguousStderr = "";
    ambiguousChild.stderr?.on("data", (chunk: Buffer) => (ambiguousStderr += chunk.toString()));
    await waitFor("ambiguous kickoff request recorded", () => existsSync(ambiguousRequestClosed) ? true : undefined);
    await waitFor("the host observes the post-dispatch error before close", () =>
      ambiguousStderr.includes("turn failed (1 in a row):") && ambiguousStderr.includes("synthetic error after request dispatch") ? true : undefined);
    writeFileSync(ambiguousCloseRelease, "close");
    await waitFor("ambiguous kickoff recovery reattachment", () => {
      const attaches = entriesOf(ambiguousLog).filter((entry) => entry.ev === "session_path" && entry.req === "attach_session");
      return attaches.length ? attaches : undefined;
    }, BRIDGE_RECOVERY_WINDOW_MS);
    await waitFor("ambiguous kickoff seat returns to the roster", () => ambiguousPeerId);
    await sleep(500);
    const ambiguousAttempts = entriesOf(ambiguousLog).filter(
      (entry) => entry.ev === "request" && (entry.frame as { req?: string; content?: string; no_reply?: boolean }).req === "send_message" &&
        !(entry.frame as { no_reply?: boolean }).no_reply && String((entry.frame as { content?: string }).content).includes("KICKOFF-DISPATCHED-OUTCOME-UNKNOWN"),
    );
    check("a kickoff request closed after dispatch is attempted at most once across recovery", ambiguousAttempts.length === 1, { ambiguousAttempts, stderr: ambiguousStderr });
    ambiguousChild.kill("SIGTERM");
    await Promise.race([once(ambiguousChild, "exit"), sleep(15_000)]);
  }
  if (!startupOnly) {
    child = spawn(tsx, [host], {
      cwd: root,
      env: {
        ...env,
        PATH: `${shimDir}:${env.PATH ?? ""}`,
        FAKE_JCODE_LOG: log,
        FAKE_JCODE_CLOSE_ON_CONTENT: "SIMULATE_PROVIDER_STALL",
        FAKE_JCODE_CLOSE_ALWAYS_ON_CONTENT: "SIMULATE_SECOND_PROVIDER_STALL",
        FAKE_JCODE_CLOSE_ONCE_FILE: closeOnce,
        FAKE_JCODE_FAIL_ATTACH_ONCE_FILE: failAttachOnce,
        FAKE_JCODE_SESSION_STATE: sessionState,
        JCODE_HOME: inheritedJcodeHome,
        COTAL_SPACE: "jcodeclose",
        COTAL_NAME: "jcodepeer",
        COTAL_ID: "jcodepeer",
        COTAL_SERVERS: servers,
        COTAL_SUBSCRIBE: "team",
        COTAL_ALLOW_SUBSCRIBE: "team",
        COTAL_ALLOW_PUBLISH: "team",
        COTAL_JCODE_HOME: root,
        COTAL_JCODE_TUI: "0",
        COTAL_CONTROL_SOCKET: join(sockRoot, "control.sock"),
        COTAL_CONTROL_KEY: "jcode-provider-disconnect-control-token", COTAL_CONTROL_VERSION: "1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));

    await waitFor("initial bridge", () => entries().find((entry) => entry.ev === "listening"));
    await waitFor("mesh presence", () => peerId);
    check("Jcode host joins before the provider stall", Boolean(peerId));

    // Presence can precede the post-join kickoff's turn boundary. A DM arriving during that
    // turn takes the soft-interrupt path, which does not exercise this fixture's send-message
    // disconnect trigger. Observe the real boundary before starting the provider-stall case.
    await waitFor("post-join kickoff turn boundary", () => entries().find((entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes("You are now connected to the Cotal mesh as")));
    await operator.unicast(peerId!, "SIMULATE_PROVIDER_STALL");
    await waitFor("simulated provider disconnect", () => existsSync(closeOnce) ? closeOnce : undefined);
    await waitFor("synthetic transient recovery attach failure", () => existsSync(failAttachOnce) ? failAttachOnce : undefined, BRIDGE_RECOVERY_WINDOW_MS).catch(() => undefined);
    check("the recovery attempt deterministically loses its first attach race (#971)", entries().some((entry) => entry.ev === "attach_failed_once"), entries());
    await waitFor("recovery retry or seat exit after the transient attach loss", () =>
      stderr.includes("private Harness replacement not ready yet; retrying inside its one recovery window") || child!.exitCode !== null
        ? true
        : undefined,
      BRIDGE_RECOVERY_WINDOW_MS,
    );
    check("provider disconnect survives a transient replacement loss inside the bounded recovery window (#971)", child.exitCode === null && stderr.includes("private Harness replacement not ready yet; retrying inside its one recovery window"), { code: child.exitCode, stderr });
    await waitFor("recovery Harness connection", () => {
      const hellos = entries().filter(
        (entry) => entry.ev === "request" && (entry.frame as { req?: string }).req === "hello",
      );
      return hellos.length >= 3 ? hellos : undefined;
    }, BRIDGE_RECOVERY_WINDOW_MS);
    const transientBridges = entries().filter(
      (entry): entry is { ev: string; pid: number } => entry.ev === "listening" && typeof entry.pid === "number",
    );
    check(
      "the failed transient replacement is stopped before the successful retry",
      transientBridges.length >= 3 && !alive(transientBridges[1]!.pid) && alive(transientBridges[2]!.pid),
      transientBridges,
    );
    const reattachments = await waitFor("recovery session reattachment after the transient loss", () => {
      const attempts = entries().filter(
        (entry) => entry.ev === "session_path" && entry.req === "attach_session" && entry.session_id === "fake-session",
      );
      return attempts.length >= 2 ? attempts : undefined;
    }, BRIDGE_RECOVERY_WINDOW_MS);
    check("recovered Harness client reattaches the existing private session after the transient loss (#971)", reattachments.length >= 2, reattachments);

    const retriedTurn = await waitFor("unacknowledged stalled turn redelivery", () => {
      const attempts = entries().filter(
        (entry) =>
          entry.ev === "request" &&
          (entry.frame as { req?: string; content?: string; no_reply?: boolean }).req === "send_message" &&
          !(entry.frame as { no_reply?: boolean }).no_reply &&
          String((entry.frame as { content?: string }).content).includes("SIMULATE_PROVIDER_STALL"),
      );
      return attempts.length >= 2 ? attempts : undefined;
    }).catch(() => []);
    check("recovered seat redrives the unacknowledged stalled turn (#781)", retriedTurn.length >= 2, retriedTurn);

    // The redriven turn owns the session until its boundary, so the post-recovery work is only sent
    // once that turn is done. A directed DM arriving while it is still live is delivered through
    // Jcode's soft-interrupt queue instead, which is the documented mid-turn path and commits at the
    // containing turn's boundary — a correct delivery that never opens the new turn this cell reads.
    await waitFor("redriven stalled turn boundary", () =>
      entries().find(
        (entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes("SIMULATE_PROVIDER_STALL"),
      ),
    );
    await operator.unicast(peerId!, "RECOVERED_MESH_WORK");
    const recoveredTurn = await waitFor("post-recovery turn", () =>
      entries().find(
        (entry) =>
          entry.ev === "request" &&
          (entry.frame as { req?: string; content?: string; no_reply?: boolean }).req === "send_message" &&
          !(entry.frame as { no_reply?: boolean }).no_reply &&
          String((entry.frame as { content?: string }).content).includes("RECOVERED_MESH_WORK"),
      ),
    );
    check("recovered seat accepts a later mesh turn (#781)", JSON.stringify(recoveredTurn).includes("RECOVERED_MESH_WORK"), recoveredTurn);
    await waitFor("post-recovery turn boundary", () =>
      entries().find(
        (entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes("RECOVERED_MESH_WORK"),
      ),
    );

    const secondCloseStarted = Date.now();
    await operator.unicast(peerId!, "SIMULATE_SECOND_PROVIDER_STALL");
    await waitFor("second provider disconnect remains terminal", () =>
      stderr.includes("private Harness connection closed after its one recovery attempt") ? stderr : undefined,
    );
    await Promise.race([once(child, "exit"), sleep(10_000)]);
    check("a second provider disconnect stays terminal without opening an unbounded recovery loop", child.exitCode === 1 && Date.now() - secondCloseStarted < 10_000, { code: child.exitCode, elapsedMs: Date.now() - secondCloseStarted, stderr });

    // A failed replacement may be retried only after its exact private tree is proven gone. Strip the
    // launch identity from replacement 2 so stopPrivateTree takes its documented fail-loud path; the
    // host must exit while that identity is still current, rather than launch replacement 3 and lose
    // the only safe handle for the unproven tree.
    // The shim counts launches, so it must not count the host's one-argument `jcode --version` release
    // probe (host.ts launchPrivateJcode, host-support.ts probeJcodeRelease). That call starts no bridge,
    // session or private tree. The probe is logged on its own so a change in how often the host probes is
    // reported instead of shifting which launch loses its identity. Any other invocation is a launch.
    writeFileSync(
      shim,
      `#!/bin/sh\nif [ "$#" -eq 1 ] && [ "$1" = "--version" ]; then echo probe >> "${safetyProbeLog}"; exec "${process.execPath}" "${fake}" "$@"; fi\nn=0\n[ ! -f "${safetyLaunchCount}" ] || n=$(cat "${safetyLaunchCount}")\nn=$((n+1))\nprintf '%s' "$n" > "${safetyLaunchCount}"\nif [ "$n" -eq 2 ]; then exec env -u JCODE_COTAL_LAUNCH_IDENTITY "${process.execPath}" "${fake}" "$@"; fi\nexec "${process.execPath}" "${fake}" "$@"\n`,
    );
    safetyChild = spawn(tsx, [host], {
      cwd: root,
      env: {
        ...env,
        PATH: `${shimDir}:${env.PATH ?? ""}`,
        FAKE_JCODE_LOG: safetyLog,
        FAKE_JCODE_CLOSE_ON_CONTENT: "SIMULATE_UNPROVEN_TEARDOWN",
        FAKE_JCODE_CLOSE_ONCE_FILE: safetyCloseOnce,
        FAKE_JCODE_FAIL_ATTACH_ONCE_FILE: safetyFailAttachOnce,
        FAKE_JCODE_SESSION_STATE: safetySessionState,
        JCODE_HOME: inheritedJcodeHome,
        COTAL_SPACE: "jcodeclose",
        COTAL_NAME: "jcodesafety",
        COTAL_ID: "jcodesafety",
        COTAL_SERVERS: servers,
        COTAL_SUBSCRIBE: "team",
        COTAL_ALLOW_SUBSCRIBE: "team",
        COTAL_ALLOW_PUBLISH: "team",
        COTAL_JCODE_HOME: root,
        COTAL_JCODE_TUI: "0",
        COTAL_CONTROL_SOCKET: join(sockRoot, "safety-control.sock"),
        COTAL_CONTROL_KEY: "jcode-provider-disconnect-safety-token", COTAL_CONTROL_VERSION: "1",
      },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let safetyStderr = "";
    safetyChild.stderr?.on("data", (chunk: Buffer) => (safetyStderr += chunk.toString()));
    await waitFor("safety initial bridge", () => entriesOf(safetyLog).find((entry) => entry.ev === "listening"));
    await waitFor("safety mesh presence", () => safetyPeerId);
    await waitFor("safety post-join kickoff turn boundary", () => entriesOf(safetyLog).find((entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes("You are now connected to the Cotal mesh as")));
    await operator.unicast(safetyPeerId!, "SIMULATE_UNPROVEN_TEARDOWN");
    await waitFor("safety replacement attach failure", () => existsSync(safetyFailAttachOnce) ? true : undefined, BRIDGE_RECOVERY_WINDOW_MS);
    const safetyDeadline = Date.now() + 10_000;
    while (
      safetyChild.exitCode === null &&
      (!existsSync(safetyLaunchCount) || Number(readFileSync(safetyLaunchCount, "utf8")) < 3) &&
      Date.now() < safetyDeadline
    ) await sleep(100);
    const safetyLaunches = Number(readFileSync(safetyLaunchCount, "utf8"));
    const safetyBridges = entriesOf(safetyLog).filter(
      (entry): entry is { ev: string; pid: number } => entry.ev === "listening" && typeof entry.pid === "number",
    );
    check(
      "terminal ownership refusal or unsafe third launch",
      safetyChild.exitCode === 1 &&
        safetyLaunches === 2 &&
        safetyStderr.includes("does not carry its launch-bound identity — refusing unsafe teardown"),
      { code: safetyChild.exitCode, launches: safetyLaunches, bridges: safetyBridges, stderr: safetyStderr },
    );
    const safetyProbes = existsSync(safetyProbeLog) ? readFileSync(safetyProbeLog, "utf8").split("\n").filter(Boolean).length : 0;
    check("the host makes one version probe per launch, so the launch count excludes probes", safetyProbes === safetyLaunches, { probes: safetyProbes, launches: safetyLaunches });
    check(
      "the ownership-refused replacement stays live until exact harness cleanup (instrument control)",
      safetyBridges.length === 2 && alive(safetyBridges[1]!.pid),
      safetyBridges,
    );
  }
  assert.equal(softFailed, 0, `${softFailed} recorded cell(s) failed`);
  console.log(`\nJCODE PROVIDER-DISCONNECT SMOKE: ${pass} checks passed`);
} finally {
  if (child && child.exitCode === null) child.kill("SIGKILL");
  if (safetyChild && safetyChild.exitCode === null) safetyChild.kill("SIGKILL");
  if (kickoffChild && kickoffChild.exitCode === null) kickoffChild.kill("SIGKILL");
  if (ambiguousChild && ambiguousChild.exitCode === null) ambiguousChild.kill("SIGKILL");
  if (guardChild && guardChild.exitCode === null) guardChild.kill("SIGKILL");
  if (receiptChild && receiptChild.exitCode === null) receiptChild.kill("SIGKILL");
  for (const entry of [...entriesOf(log), ...entriesOf(safetyLog), ...entriesOf(kickoffLog), ...entriesOf(ambiguousLog), ...entriesOf(guardLog), ...entriesOf(receiptLog)]) {
    if (entry.ev !== "listening" || typeof entry.pid !== "number") continue;
    try {
      process.kill(entry.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
  await operator?.stop().catch(() => {});
  nats.kill("SIGKILL");
  await sleep(100);
  // EVERY FIXTURE LOG THIS SUITE READS IS UNDER `root`, and a timed-out wait says which wait it was
  // and nothing about what the fake saw. The logs are the only record of that, and they were being
  // removed here on the way out, which is the run a reader most needs them from.
  if (process.env.JCODE_PROVIDER_DISCONNECT_KEEP === "1") console.log(`KEEP ${root}`);
  else rmSync(root, { recursive: true, force: true });
  rmSync(sockRoot, { recursive: true, force: true });
  releaseSockRoot();
}
