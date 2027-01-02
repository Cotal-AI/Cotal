/**
 * Jcode inbound-wedge regression (#1075).
 *
 * #910 / PR #1079 already delivers directed traffic into a Cotal-owned Harness `run()`
 * through `soft_interrupt`. Two remaining seats still look alive and cannot be steered:
 *
 * 1. A TUI-owned turn: `session_status` is working while the host is not inside `drive()`.
 *    `drive()` refuses because `turnActive`, and `steerPending()` refuses because `!driving`.
 * 2. An advisory idle pulse during a still-open Cotal-owned `run()`: `session_status` idle
 *    clears `turnActive`, so `steerPending()` returns even though `driving` is true.
 *
 * Both are recipient-side. The sender publish succeeds. This fixture grades only what the
 * recipient Harness session accepted (`soft_interrupt`) before that busy window ends, plus
 * that a growing automatic queue is published on presence activity so the wedged state is
 * visible from outside the seat.
 *
 * Run: pnpm smoke:jcode-inbound-wedge
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, isReachable, mintLifecycleUid, seedChannelRegistry } from "@cotal-ai/core";
import { freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

import { inboundQueueActivity } from "../src/host-support.js";

const queueSince = /^inbound: 1 automatic queued, oldest since (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)$/;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor<T>(name: string, read: () => T | undefined, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${name}`);
    await sleep(50);
  }
}

type Entry = { ev: string; frame?: { req?: string; content?: string; no_reply?: boolean }; status?: string; [key: string]: unknown };

const root = mkdtempSync(join(tmpdir(), `cotal-jcode-inbound-wedge-${SMOKE_BROKER_TOKEN}`));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const fake = fileURLToPath(new URL("./fake-jcode.mjs", import.meta.url));
const host = fileURLToPath(new URL("../src/host-main.ts", import.meta.url));
const hostArgs = ["--import", import.meta.resolve("tsx"), host];
const shimDir = join(root, "bin");
const shim = join(shimDir, "jcode");
const log = join(root, "fake.jsonl");
const sessionState = join(root, "fake-session.json");
// Control sockets are AF_UNIX: a long case-name under the tokened root can exceed sun_path and
// replace the outcome under test with a listen error, so all control sockets live here.
const sockRoot = mkdtempSync(join("/tmp", "jiw-"));
const nats = spawn("nats-server", ["-js", "-p", String(port), "-sd", join(root, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(nats, root);
// The #1868 cell needs its OWN broker so it can kill and restart it without disturbing the
// cells above; it is created inside the cell and torn down there.
let child: ChildProcess | undefined;
let operator: CotalEndpoint | undefined;
let stderr = "";
let pass = 0;
const check = (name: string, condition: boolean, actual?: unknown): void => {
  assert.ok(condition, `${name}${actual === undefined ? "" : `: ${JSON.stringify(actual)}`}`);
  pass++;
  console.log(`  ✓ ${name}`);
};
function readJsonLines<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  const raw = readFileSync(path, "utf8");
  const lines = raw.split("\n");
  if (!raw.endsWith("\n")) lines.pop();
  return lines.filter(Boolean).map((line) => JSON.parse(line) as T);
}
const entries = (): Entry[] => readJsonLines<Entry>(log);
const turnRequests = (): Entry[] => entries().filter((entry) => entry.ev === "request" && entry.frame?.req === "send_message" && !entry.frame.no_reply);
const steerText = (): string =>
  entries()
    .filter((entry) => entry.ev === "request" && entry.frame?.req === "soft_interrupt")
    .map((entry) => String(entry.frame?.content ?? ""))
    .join("\n");
/** The fake's log in the order it was written, one short line per entry: what happened, to what. */
const ledger = (): string[] =>
  entries().map((entry, index) => {
    const what = entry.ev === "request" ? String(entry.frame?.req ?? "")
      : entry.ev === "turn_run" ? JSON.stringify(String(entry.content ?? "").slice(0, 80))
      : entry.status ?? "";
    return `${index} ${entry.ev}${what ? ` ${what}` : ""}`;
  });

function baseEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("COTAL_")) delete env[key];
  return env;
}

async function spawnHost(extra: NodeJS.ProcessEnv, controlSock: string): Promise<ChildProcess> {
  const env = baseEnv();
  rmSync(sessionState, { force: true });
  const inheritedJcodeHome = join(root, "source-jcode");
  mkdirSync(inheritedJcodeHome, { recursive: true, mode: 0o700 });
  writeFileSync(join(inheritedJcodeHome, "auth.json"), "jcode-inbound-wedge-smoke-token", { mode: 0o600 });
  const spawned = spawn(process.execPath, hostArgs, {
    cwd: root,
    detached: true,
    env: {
      ...env,
      PATH: `${shimDir}:${env.PATH ?? ""}`,
      FAKE_JCODE_LOG: log,
      FAKE_JCODE_SESSION_STATE: sessionState,
      JCODE_HOME: inheritedJcodeHome,
      COTAL_SPACE: "jcodewedge",
      COTAL_NAME: "jcodepeer",
      COTAL_ID: "jcodepeer",
      COTAL_LIFECYCLE_UID: mintLifecycleUid(),
      COTAL_SERVERS: servers,
      COTAL_SUBSCRIBE: "team",
      COTAL_ALLOW_SUBSCRIBE: "team",
      COTAL_ALLOW_PUBLISH: "team",
      COTAL_JCODE_HOME: root,
      COTAL_JCODE_TUI: "0",
      COTAL_CONTROL_SOCKET: controlSock,
      COTAL_CONTROL_KEY: "jcode-inbound-wedge-control-token", COTAL_CONTROL_VERSION: "1",
      ...extra,
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  spawned.stderr?.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return spawned;
}

async function stopChild(proc: ChildProcess | undefined): Promise<void> {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
  proc.kill("SIGTERM");
  await Promise.race([once(proc, "exit"), sleep(15_000)]);
  if (proc.pid !== undefined) {
    try {
      process.kill(-proc.pid, "SIGKILL");
    } catch {
      /* already gone */
    }
  }
}

async function portReachable(portNumber: number): Promise<boolean> {
  return isReachable(`nats://127.0.0.1:${portNumber}`);
}

/** The managed seat-home key the host derives: first 12 hex of sha256(`<space>\0<name>`). */
function seatKey(space: string, name: string): string {
  return createHash("sha256").update(`${space}\0${name}`).digest("hex").slice(0, 12);
}

/** First `wal.json` under an events root, or undefined. The layout is
 *  `<root>/.cotal/events/<h(space)>/<h(principal)>/<h(thread)>/wal.json` — three hashed
 *  directory levels, so the walk is exactly that deep and no further. */
function findWal(eventsRoot: string): string | undefined {
  if (!existsSync(eventsRoot)) return undefined;
  for (const space of readdirSync(eventsRoot)) {
    const spaceDir = join(eventsRoot, space);
    if (!statSync(spaceDir).isDirectory()) continue;
    for (const principal of readdirSync(spaceDir)) {
      const principalDir = join(spaceDir, principal);
      if (!statSync(principalDir).isDirectory()) continue;
      for (const thread of readdirSync(principalDir)) {
        const threadDir = join(principalDir, thread);
        if (!statSync(threadDir).isDirectory()) continue;
        const wal = join(threadDir, "wal.json");
        if (existsSync(wal)) return wal;
      }
    }
  }
  return undefined;
}

/** The seat's private connector log text for one space, or "". */
function readSeatLog(root: string, space: string): string {
  const base = join(root, ".cotal", "jcode");
  if (!existsSync(base)) return "";
  for (const seat of readdirSync(base)) {
    if (!seat.startsWith(`${space}-`)) continue;
    const logs = join(base, seat, "logs");
    if (!existsSync(logs)) continue;
    for (const file of readdirSync(logs)) {
      if (/^connector-.*\.log$/.test(file)) return readFileSync(join(logs, file), "utf8");
    }
  }
  return "";
}

try {
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`);
  chmodSync(shim, 0o755);
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await sleep(50);
  await seedChannelRegistry({
    servers,
    space: "jcodewedge",
    file: { defaults: { replay: false }, channels: { team: { replay: false } } },
  });

  operator = new CotalEndpoint({
    space: "jcodewedge",
    servers,
    card: { name: "operator", kind: "agent", id: "operator" },
    channels: ["team"],
  });
  operator.on("error", () => {});
  let peerId: string | undefined;
  let peerStatus = "";
  let peerActivity = "";
  let peerPresenceAt = 0;
  let peerCondition: string | undefined;
  operator.on("presence", (event: { type: string; presence: { card: { id: string; name: string }; status?: string; activity?: string; condition?: { code: string } } }) => {
    if (event.type !== "offline" && event.presence.card.name === "jcodepeer") {
      peerId = event.presence.card.id;
      peerStatus = event.presence.status ?? "";
      peerActivity = event.presence.activity ?? "";
      peerCondition = event.presence.condition?.code;
      peerPresenceAt = Date.now();
    }
  });
  await operator.start();

  const busyMs = 8_000;

  // --- Cell A: the initial automatic batch stays visible while its Cotal-owned run() is open ---
  const initialMarker = "OPEN_LONG_TURN_INITIAL_1075";
  child = await spawnHost({ FAKE_JCODE_TURN_DELAY_MS: String(busyMs), FAKE_JCODE_FAIL_ONCE_ON_CONTENT: initialMarker }, join(sockRoot, "ci.sock"));
  // The post-join notice turn (#2001) must complete before Cell A probes, else presence can interleave (#2055).
  await waitFor("the post-join notice turn completes before the initial-drive cell (#2001, #2055)", () =>
    entries().find(
      (entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes("connected to the Cotal mesh"),
    ) ? true : undefined,
  );
  await waitFor("readiness is definitively idle with no stale activity before the initial-drive cell", () =>
    peerId && peerStatus === "idle" && peerActivity === "" ? peerId : undefined,
  );

  const initialSentAt = Date.now();
  await operator.unicast(peerId!, initialMarker);
  const initialRequests = () => turnRequests().filter((entry) => String(entry.frame?.content).includes(initialMarker));
  await waitFor("the recipient's initial long Harness turn", () =>
    initialRequests()[0],
  );
  const initialActivity = await waitFor(
    "presence activity names the initial automatic inbound batch while its run is open (#1075)",
    () => (peerPresenceAt >= initialSentAt && queueSince.test(peerActivity) ? peerActivity : undefined),
    3_000,
  );
  check(
    "presence activity names the initial automatic inbound batch while its run is open (#1075)",
    Date.now() - initialSentAt < busyMs && queueSince.test(initialActivity),
    { elapsedMs: Date.now() - initialSentAt, peerActivity: initialActivity },
  );
  const sinceMs = Date.parse(queueSince.exec(initialActivity)![1]!);
  check(
    "the queue line names the receive instant of the oldest item, not an age that stays on screen",
    sinceMs >= initialSentAt - 1_000 && sinceMs <= Date.now(),
    { sinceMs, initialSentAt },
  );
  check(
    "the queue line leaves the time out when the receive time is unknown, never a zero age",
    inboundQueueActivity(2, undefined) === "inbound: 2 automatic queued" && inboundQueueActivity(1, 0) === "inbound: 1 automatic queued, oldest since 1970-01-01T00:00:00.000Z",
  );
  await waitFor("the initial turn reports a failure", () => peerCondition === "failed" ? true : undefined);
  await waitFor("the retry reaches the Harness", () =>
    turnRequests().find((entry) => String(entry.frame?.content).includes("an earlier turn stopped on an error")));
  check("the retry does not repeat the message the session already holds", initialRequests().length === 1, initialRequests().length);
  const retryActivity = await waitFor("working retry with prior failure and no current condition", () =>
    peerStatus === "working" && !peerCondition && peerActivity.includes("previous Cotal turn failed") ? peerActivity : undefined);
  check("the retry keeps the original queue timestamp", retryActivity === `${initialActivity}, previous Cotal turn failed`, retryActivity);
  await waitFor("the successful retry clears queue activity and returns to idle", () =>
    peerStatus === "idle" && !peerCondition && !peerActivity ? true : undefined);

  await stopChild(child);
  child = undefined;
  writeFileSync(log, "");
  peerId = undefined;
  peerStatus = "";
  peerActivity = "";
  peerPresenceAt = 0;

  // --- Cell A2: a turn that keeps failing is tried once per planned retry, after 1, 2 and 4 seconds ---
  child = await spawnHost({ FAKE_JCODE_FAIL_ONCE_ON_CONTENT: "REFUSED_FOUR_TIMES", FAKE_JCODE_FAIL_FOLLOWING: "3", FAKE_JCODE_TURN_DELAY_MS: "300" }, join(sockRoot, "retry.sock"));
  await waitFor("the post-join notice turn completes before the failing turn", () => entries().find(
    (entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes("connected to the Cotal mesh")) ? true : undefined);
  await sleep(1_000); // a message that arrives while the host still closes that turn is steered into it
  await waitFor("the seat is idle before the failing turn", () => peerId && peerStatus === "idle" && peerActivity === "" ? true : undefined);
  await operator.unicast(peerId!, "REFUSED_FOUR_TIMES");
  await waitFor("the turn that succeeds after four failures", () => {
    const all = entries();
    const refused = all.filter((entry) => entry.ev === "turn_refused").length;
    return refused === 4 && all.slice(all.findLastIndex((entry) => entry.ev === "turn_refused")).some((entry) => entry.ev === "turn_done_emitted") ? true : undefined;
  });
  const refusedAt = entries().filter((entry) => entry.ev === "turn_refused").map((entry) => Number(entry.at));
  const gaps = refusedAt.slice(1).map((at, i) => at - refusedAt[i]!);
  check("each try of a failing turn waits for its planned time", gaps.every((ms, i) => ms > 900 * 2 ** i), gaps);

  await stopChild(child);
  child = undefined;
  writeFileSync(log, "");
  peerId = undefined;
  peerStatus = "";
  peerActivity = "";
  peerPresenceAt = 0;

  // --- Cell B: advisory idle during a still-open Cotal-owned run() ---
  child = await spawnHost({ FAKE_JCODE_TURN_DELAY_MS: String(busyMs), FAKE_JCODE_IDLE_DURING_TURN: "1" }, join(sockRoot, "control-a.sock"));
  // The post-join notice turn (#2001) must complete before the first DM, else presence can interleave (#2055).
  await waitFor("the post-join notice turn completes before the idle-during-drive cell (#2001, #2055)", () =>
    entries().find(
      (entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes("connected to the Cotal mesh"),
    ) ? true : undefined,
  );
  await waitFor("readiness is definitively idle with no stale activity before the idle-during-drive cell", () =>
    peerId && peerStatus === "idle" && peerActivity === "" ? peerId : undefined,
  );
  await waitFor("mesh presence for the idle-during-drive cell", () => peerId);
  check("Jcode recipient is live before the idle-during-drive probe", Boolean(peerId));

  await operator.unicast(peerId!, "OPEN_LONG_TURN_1075");
  await waitFor("the recipient's long Harness turn", () =>
    turnRequests().find((entry) => String(entry.frame?.content).includes("OPEN_LONG_TURN_1075")),
  );
  // The notice turn also pulses idle_during_turn (#2001), so this must land after OPEN_LONG_TURN_1075's
  // own send_message request or it passes on the notice turn's pulse instead of this cell's (#2055).
  await waitFor("the fake Harness to pulse idle while that run is still open", () => {
    const all = entries();
    const sendIdx = all.findIndex(
      (entry) =>
        entry.ev === "request" &&
        entry.frame?.req === "send_message" &&
        String(entry.frame?.content).includes("OPEN_LONG_TURN_1075"),
    );
    if (sendIdx === -1) return undefined;
    return all.slice(sendIdx + 1).some((entry) => entry.ev === "idle_during_turn") ? true : undefined;
  });

  const idleMarker = "MID_IDLE_PULSE_1075";
  const idleSentAt = Date.now();
  await operator.unicast(peerId!, idleMarker);
  const idleObserved = await waitFor(
    "a DM during advisory idle inside a live Cotal-owned run reaches the recipient session (#1075)",
    () => (steerText().includes(idleMarker) ? steerText() : undefined),
    3_000,
  );
  check(
    "a DM during advisory idle inside a live Cotal-owned run reaches the recipient session (#1075)",
    Date.now() - idleSentAt < busyMs && idleObserved.includes(idleMarker),
    { elapsedMs: Date.now() - idleSentAt },
  );

  await stopChild(child);
  child = undefined;
  writeFileSync(log, "");
  peerId = undefined;
  peerStatus = "";
  peerActivity = "";
  peerPresenceAt = 0;

  // --- Cell C: TUI-owned working session, host not inside drive() ---
  child = await spawnHost({ FAKE_JCODE_TURN_DELAY_MS: "10", FAKE_JCODE_EXTERNAL_TURN_MS: String(busyMs) }, join(sockRoot, "control-b.sock"));
  // Every wait in this cell names what the fake and the seat had done when it ran out.
  const explain = (error: Error): never => {
    throw new Error(`${error.message}\nthe fake's entries in order:\n${ledger().join("\n")}\nthe seat's presence: ${JSON.stringify({ status: peerStatus, activity: peerActivity, condition: peerCondition })}`);
  };
  // The fake opens a TUI-owned window 400 ms after EVERY turn that mentions cotal_orientation: the
  // readiness turn's and the post-join notice's. Each window logs a working entry and, `busyMs` later,
  // an idle entry, so the two can overlap and the i-th idle belongs to the i-th working. Before it sends,
  // the cell needs the notice turn done, an open window that began after it, presence working, and no
  // Cotal-owned run open. Presence is not required to read idle first: it reads idle only in the gap
  // between the notice turn's end and the second window opening, which a poll can miss. The notice turn's
  // completion is what keeps the DM out of a Cotal-owned run.
  const noticeDoneIndex = (): number => entries().findIndex((entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes("connected to the Cotal mesh"));
  const windows = (): { start: number; end: number | undefined }[] => {
    const all = entries();
    const indexes = (status: string): number[] => all.flatMap((entry, index) => (entry.ev === "external_turn" && entry.status === status ? [index] : []));
    const ends = indexes("idle");
    return indexes("working").map((start, order) => ({ start, end: ends[order] }));
  };
  const openWindow = (): number | undefined => {
    const done = noticeDoneIndex();
    if (done === -1) return undefined;
    const first = windows().find((window) => window.start > done);
    return first !== undefined && first.end === undefined ? first.start : undefined;
  };
  await waitFor("the post-join notice turn completes before the TUI-owned cell (#2001, #2055)", () => (noticeDoneIndex() === -1 ? undefined : true)).catch(explain);
  await waitFor("mesh presence for the TUI-owned cell", () => peerId).catch(explain);
  const windowStart = await waitFor("a TUI-owned working window that began after the notice turn ended, which the seat reports as working", () =>
    peerStatus === "working" ? openWindow() : undefined,
  ).catch(explain);
  const hostTurnsSinceNotice = entries().slice(noticeDoneIndex() + 1).filter((entry) => entry.ev === "request" && entry.frame?.req === "send_message" && !entry.frame.no_reply).length;
  check(
    "the recipient session is in a TUI-owned working window that began after the notice turn, which the seat reports as working, with no Cotal-owned drive()",
    openWindow() === windowStart && peerStatus === "working" && hostTurnsSinceNotice === 0,
    { windowStart, peerStatus, hostTurnsSinceNotice, entries: ledger() },
  );

  const tuiMarker = "MID_TUI_OWNED_1075";
  const tuiSentAt = Date.now();
  await operator.unicast(peerId!, tuiMarker);
  const tuiObserved = await waitFor(
    "a DM during a TUI-owned working session reaches the recipient session (#1075)",
    () => (steerText().includes(tuiMarker) ? steerText() : undefined),
    3_000,
  ).catch(explain);
  check(
    "a DM during a TUI-owned working session reaches the recipient session (#1075)",
    Date.now() - tuiSentAt < busyMs && tuiObserved.includes(tuiMarker),
    { elapsedMs: Date.now() - tuiSentAt },
  );

  // Ambient is not steered. It must still be visible from outside the seat while the TUI owns the turn.
  await operator.multicast("AMBIENT_QUEUED_1075", { channel: "team" });
  await waitFor(
    "presence activity names the growing automatic inbound queue (#1075)",
    () => (/\binbound: .*queued\b/.test(peerActivity) ? peerActivity : undefined),
    3_000,
  ).catch(explain);
  check(
    "presence activity names the growing automatic inbound queue (#1075)",
    /\binbound: .*queued\b/.test(peerActivity),
    { peerActivity },
  );

  await waitFor("the TUI-owned turn of that window to finish", () =>
    windows().find((window) => window.start === windowStart)?.end !== undefined ? true : undefined,
    busyMs + 2_000,
  ).catch(explain);
  await sleep(500);
  const repeated = turnRequests().filter((entry) => String(entry.frame?.content).includes(tuiMarker));
  check("the TUI-owned turn commits the steered DM instead of starting a second recipient turn", repeated.length === 0, {
    repeatedTurns: repeated.length,
  });

  await stopChild(child);
  child = undefined;
  writeFileSync(log, "");

  // --- Cell D (#1868): a transient mesh rebuild window during an event flush is not terminal ---
  //
  // The reproduction: an events-armed seat whose kickoff turn is HELD open (its records are
  // durable, nothing has flushed), a broker SIGKILL, and the turn completed while the endpoint
  // is inside its rebuild window. At base the holder's flush read `max_payload` off a connection
  // that was not there and the seat exited 1. The fix holds the queued step on the holder's
  // waitLive seam until the endpoint's own reconnect lands it, so the seat stays up and the
  // frame reaches the restarted broker.
  {
    const em1Port = await freePort();
    const em1Servers = `nats://127.0.0.1:${em1Port}`;
    let em1Nats = spawn("nats-server", ["-js", "-p", String(em1Port), "-sd", join(root, "js-em1")], { stdio: "ignore" });
    const em1Release = teardownOnSignal(em1Nats, root);
    const holdMarker = "HOLD_TURN_EM1_1868";
    const holdRelease = join(root, "em1-release");
    try {
      for (let i = 0; i < 100 && !(await portReachable(em1Port)); i++) await sleep(50);
      await seedChannelRegistry({
        servers: em1Servers,
        space: "jcodeem1",
        file: { defaults: { replay: false }, channels: { team: { replay: false } } },
      });
      const em1Root = join(root, "em1-workspace");
      mkdirSync(em1Root, { recursive: true });
      // The fake appends one `append_messages` record per executed turn to FAKE_JCODE_JOURNAL;
      // the host reads the seat's own `sessions/fake-session.journal.jsonl`. The seat home slug
      // is derivable up front (the same sha256(managedHome) the host uses), so point the fake
      // there from the start and every record lands exactly where the emitter reads it.
      const seatSlugHome = join(root, ".cotal", "jcode", `jcodeem1-jcodepeer-${seatKey("jcodeem1", "jcodepeer")}`);
      mkdirSync(join(seatSlugHome, "sessions"), { recursive: true });
      const seatJournal = join(seatSlugHome, "sessions", "fake-session.journal.jsonl");
      writeFileSync(seatJournal, "");
      child = await spawnHost(
        {
          COTAL_EVENTS: "1",
          COTAL_WORKSPACE_ROOT: em1Root,
          COTAL_JCODE_PROMPT: `${holdMarker} do the work`,
          FAKE_JCODE_HOLD_TURN_ON_CONTENT: holdMarker,
          FAKE_JCODE_HOLD_TURN_RELEASE_FILE: holdRelease,
          FAKE_JCODE_JOURNAL: seatJournal,
          FAKE_JCODE_APPEND_RECORDS: "1",
          COTAL_SPACE: "jcodeem1",
          COTAL_SERVERS: em1Servers,
        },
        join(sockRoot, "control-em1.sock"),
      );
      await waitFor("the #1868 seat's held kickoff turn is open with durable records", () =>
        entries().find((entry) => entry.ev === "turn_held_open" && String(entry.content).includes(holdMarker)) ? true : undefined,
      );
      // The WAL must settle with no pending frame before the outage: the defect is a pump that
      // STARTS clean and then loses the connection, not a publish interrupted mid-flight.
      const settled = await waitFor("the #1868 WAL holds no pending frame", () => {
        const wal = findWal(join(em1Root, ".cotal/events"));
        if (!wal) return undefined;
        const doc = JSON.parse(readFileSync(wal, "utf8")) as { pending: unknown };
        return doc.pending === null || doc.pending === undefined ? wal : undefined;
      }).catch((error: Error) => {
        throw new Error(`${(error as Error).message}; events dir=${existsSync(join(em1Root, ".cotal/events"))}; seatLog=${readSeatLog(root, "jcodeem1").slice(-400)}`);
      });
      check("CONTROL: the #1868 seat armed its event plane and settled it before the outage", Boolean(settled), settled);

      // Kill the broker, let the endpoint enter its rebuild window, then complete the held turn
      // WHILE THE BROKER IS ABSENT. The fake talks to the host over a local socket, so the host
      // sees turn_done without a mesh connection; turn_done drives closeEventRun -> flush +
      // closeRun, which is the step that died at base. Only after the flush is provably queued
      // inside the outage does the broker come back.
      const readFrontier = (): { seq: number; pending: boolean } => {
        const wal = findWal(join(em1Root, ".cotal/events"));
        const doc = JSON.parse(readFileSync(wal!, "utf8")) as { pending: unknown; frontier: { seq: number } };
        return { seq: doc.frontier.seq, pending: doc.pending !== null && doc.pending !== undefined };
      };
      const beforeOutage = readFrontier();
      await killAndAwaitExit(em1Nats, "SIGKILL", 5_000);
      const killedAt = Date.now();
      await sleep(6_000); // nats.js exhausts its own reconnects; the endpoint is mid-rebuild
      const releasedAt = Date.now();
      writeFileSync(holdRelease, "go");
      await waitFor("the held turn completes while the broker is down", () =>
        entries().find((entry) => entry.ev === "turn_done_emitted" && String(entry.content).includes(holdMarker)) ? true : undefined,
      );
      // Give the host the time the base seat needed to die on this flush (base repro: 2 s).
      await sleep(3_000);
      const atRestart = readFrontier();
      const portDownAtRestart = !(await portReachable(em1Port));
      const seatLogAtRestart = readSeatLog(root, "jcodeem1");
      // The kickoff turn journaled its record before it was held, so the source has a record past
      // the WAL frontier: the flush has something to publish and has not published it.
      const unpublishedRecords = readFileSync(seatJournal, "utf8").split("\n").filter((line) => line.includes("append_messages")).length;
      check(
        "the held run's flush was queued inside the outage and still unpublished when the broker came back (#1868)",
        portDownAtRestart &&
          child.exitCode === null &&
          !seatLogAtRestart.includes("AG-UI emitter stopped") &&
          atRestart.seq === beforeOutage.seq &&
          !atRestart.pending &&
          atRestart.seq < 2 &&
          unpublishedRecords >= 1,
        {
          portDownAtRestart,
          exitCode: child.exitCode,
          beforeOutage,
          atRestart,
          unpublishedRecords,
          outageMsBeforeRelease: releasedAt - killedAt,
          msQueuedBeforeRestart: Date.now() - releasedAt,
          seatLog: seatLogAtRestart.slice(-400),
        },
      );
      const restartedAt = Date.now();
      console.log(
        `    #1868 timing: broker killed, release at +${releasedAt - killedAt} ms, restart at +${restartedAt - killedAt} ms; frontier before=${JSON.stringify(beforeOutage)} at-restart=${JSON.stringify(atRestart)}`,
      );
      em1Nats = spawn("nats-server", ["-js", "-p", String(em1Port), "-sd", join(root, "js-em1")], { stdio: "ignore" });
      teardownOnSignal(em1Nats, join(root, "js-em1"));
      for (let i = 0; i < 100 && !(await portReachable(em1Port)); i++) await sleep(50);

      // The seat must SURVIVE the window and land the queued flush once the endpoint is live.
      const frameLanded = await waitFor(
        "the seat survives the rebuild window and publishes its held-run frame after reconnect (#1868)",
        () => {
          const wal = findWal(join(em1Root, ".cotal/events"));
          if (!wal) return undefined;
          const doc = JSON.parse(readFileSync(wal, "utf8")) as { pending: unknown; frontier: { seq: number } };
          return (doc.pending === null || doc.pending === undefined) && doc.frontier.seq >= 2 ? doc.frontier.seq : undefined;
        },
        30_000,
      ).catch(() => undefined);
      const seatLog = readSeatLog(root, "jcodeem1");
      const journalRecords = readFileSync(seatJournal, "utf8").split("\n").filter((line) => line.includes("append_messages")).length;
      const walDoc = findWal(join(em1Root, ".cotal/events"));
      const walState = walDoc ? readFileSync(walDoc, "utf8").slice(0, 300) : "(no wal)";
      const fakeTail = entries().slice(-6);
      console.log(`    #1868 timing: frontier seq ${String(frameLanded)} landed ${Date.now() - restartedAt} ms after the restart (upper bound)`);
      check(
        "the seat survives a transient rebuild window during an event flush (#1868)",
        child.exitCode === null && frameLanded !== undefined && !seatLog.includes("AG-UI emitter stopped"),
        { exitCode: child.exitCode, frameLanded, seatLog, walState, fakeTail },
      );
      check(
        "the queued flush lands after reconnect with no dropped or duplicated run (#1868)",
        frameLanded === 2 && journalRecords >= 2,
        { frameLanded, journalRecords, walState },
      );

      // A stop during a standing outage must not be held by the wait: shutdown flushes and closes
      // the open run, both steps hold for a live endpoint, and the seat must still exit.
      await killAndAwaitExit(em1Nats, "SIGKILL", 5_000);
      await sleep(6_000);
      const stopAt = Date.now();
      child.kill("SIGTERM");
      const exited = await Promise.race([once(child, "exit").then(() => true), sleep(20_000).then(() => false)]);
      check(
        "a seat stopped while its mesh connection is down exits instead of waiting for the broker (#1868)",
        exited && readSeatLog(root, "jcodeem1").includes("AG-UI emitter stopped: seat stopping while the mesh connection is down"),
        { exited, ms: Date.now() - stopAt, seatLog: readSeatLog(root, "jcodeem1").slice(-400) },
      );
    } finally {
      await stopChild(child);
      child = undefined;
      await killAndAwaitExit(em1Nats);
      em1Release();
    }
  }

  console.log(`\nJCODE INBOUND WEDGE PASSED (${pass} checks passed)`);
} catch (error) {
  if (child && (child.exitCode !== null || child.signalCode !== null))
    process.stderr.write(
      `\nJCODE HOST STDERR:\nexit=${String(child.exitCode)} signal=${String(child.signalCode)}\n${stderr.slice(-8_000)}\n`,
    );
  else if (stderr) process.stderr.write(`\nJCODE HOST STDERR:\n${stderr.slice(-8_000)}\n`);
  throw error;
} finally {
  await stopChild(child);
  await operator?.stop().catch(() => {});
  await killAndAwaitExit(nats);
  releaseBroker();
  rmSync(sockRoot, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
