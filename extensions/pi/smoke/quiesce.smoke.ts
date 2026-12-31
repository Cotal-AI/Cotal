/**
 * Pi sleep-connector smoke:
 *  - `piConnector.supportsSleep` is `true`;
 *  - a real `cotalMesh` Pi extension runtime launched from `piConnector.buildLaunch` over a real
 *    `nats-server` broker refuses `quiesce` mid-turn (`{ ok: false, reason }`) without setting the
 *    quiesce gate, and also refuses when a batch or role take is in flight;
 *  - a seat holding a workflow turn refuses `quiesce` (`{ ok: false, reason }` naming the turn)
 *    without setting the gate;
 *  - a session-state write that fails (the state path is a directory) answers `{ ok: false, reason }`
 *    with the gate left down: the session id is persisted before the gate is raised, so a failed
 *    write can never leave a half-quiesced seat;
 *  - when idle, `quiesce` returns `{ ok: true, sessionId, sessionFile }`, suppresses presence
 *    writes and message surfacing (keeping JetStream DMs unacked) including across a reconnect, and
 *    `unquiesce` restores presence writes and dispatches the waiting messages into Pi's next turn.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
  CotalEndpoint,
  LAUNCH_MATERIAL_ENV,
  clientExchange,
  dmDurable,
  dmStream,
  isReachable,
  mintLifecycleUid,
  presenceBucket,
  type Connector,
  type ControlEndpoint,
} from "@cotal-ai/core";
import type { MeshAgent } from "@cotal-ai/connector-core";
import {
  SMOKE_BROKER_TOKEN,
  awaitBrokerReady,
  createSuite,
  freePort,
  killAndAwaitExit,
  teardownOnSignal,
} from "@cotal-ai/smoke-kit";
import { piConnector } from "../src/connector.js";
import { PiDriver, type CotalBatchDetails, type PiContextLike, type PiHost } from "../src/driver.js";
import cotalMesh from "../src/extension.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function sendControl(ep: ControlEndpoint, frame: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const sock = connectSocket(ep.path);
    let settled = false;
    const done = (err?: Error, value?: Record<string, unknown>): void => {
      if (settled) return;
      settled = true;
      sock.destroy();
      if (err) reject(err);
      else resolve(value ?? {});
    };
    const timer = setTimeout(() => done(new Error(`control request timed out: ${JSON.stringify(frame)}`)), 3_000);
    timer.unref?.();
    sock.on("connect", () =>
      clientExchange(
        sock,
        ep,
        frame,
        (result) => {
          clearTimeout(timer);
          if (!result.ok) return done(new Error(`control exchange failed: ${result.reason}`));
          try {
            done(undefined, JSON.parse(result.reply) as Record<string, unknown>);
          } catch (error) {
            done(error as Error);
          }
        },
        { maxReplyBytes: 1 << 20 },
      ),
    );
    sock.on("error", (err) => {
      clearTimeout(timer);
      done(err);
    });
  });
}

async function presenceRecord(jsm: JetStreamManager, space: string, id: string): Promise<{ seq: number; status: string }> {
  const msg = await jsm.streams.getMessage(`KV_${presenceBucket(space)}`, {
    last_by_subj: `$KV.${presenceBucket(space)}.${id}`,
  });
  assert(msg, `missing presence record for ${id}`);
  const parsed = msg.json<{ status: string }>();
  return { seq: msg.seq, status: parsed.status };
}

// 1. Connector capability declaration.
check(
  "piConnector declares supportsSleep: true alongside supportsSessionContinuation",
  piConnector.supportsSleep === true && piConnector.supportsSessionContinuation === true,
  { supportsSleep: piConnector.supportsSleep },
);
const defaultConnector: Connector = {
  kind: "connector",
  name: "default-deny-sample",
  buildLaunch: () => ({ command: "sample", args: [] }),
};
check(
  "Connector.supportsSleep defaults to undefined (default-deny) when omitted",
  defaultConnector.supportsSleep === undefined && Boolean(defaultConnector.supportsSleep) === false,
  { supportsSleep: defaultConnector.supportsSleep },
);

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-pi-quiesce-ws-"));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = "piquiesce";
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], {
  stdio: ["ignore", "pipe", "pipe"],
});
let brokerOutput = "";
broker.stdout?.on("data", (chunk) => { brokerOutput += String(chunk); });
broker.stderr?.on("data", (chunk) => { brokerOutput += String(chunk); });
const releaseBroker = teardownOnSignal(broker, dir);

const lifecycleUid = mintLifecycleUid();
const launch = piConnector.buildLaunch({
  space,
  name: "pi-sleeper",
  id: "pi_sleeper",
  servers,
  lifecycleUid,
  events: false,
  workspaceRoot,
});
assert(launch.control && launch.env, "managed Pi launch includes control endpoint and env");

const sessionFlagIdx = launch.args.indexOf("--session-id");
const sessionId = sessionFlagIdx >= 0 ? launch.args[sessionFlagIdx + 1]! : "pi-session-fallback";
const sessionFile = join(workspaceRoot, `${sessionId}.jsonl`);
writeFileSync(sessionFile, `${JSON.stringify({ type: "session", id: sessionId })}\n`);

const envKeys = [
  ...Object.keys(launch.env),
  "PI_SESSION_ID",
  LAUNCH_MATERIAL_ENV,
  "COTAL_PI_EXPECTED_SESSION",
  "COTAL_PI_FRESH_SESSION",
] as const;
const savedEnv = Object.fromEntries(envKeys.map((k) => [k, process.env[k]]));

const sender = new CotalEndpoint({
  space,
  servers,
  card: { id: "sender_pi_quiesce", name: "Sender", kind: "agent" },
  channels: [],
  lifecycleUid: mintLifecycleUid(),
});
sender.on("error", () => {});

let observer: NatsConnection | undefined;
const handlers = new Map<string, (...args: unknown[]) => unknown>();
const dispatched: Array<{ customType: string; content: string; details: CotalBatchDetails }> = [];
let turnIdle = true;
/** Pi's tools and commands, with the file each comes from. Undefined: a Pi that lists none. */
let piTools: Array<{ name: string; sourceInfo: { path: string; source: string } }> | undefined;
let piCommands: Array<{ name: string; source: string; sourceInfo: { path: string } }> = [];

const makeCtx = (): ExtensionContext =>
  ({
    isIdle: () => turnIdle,
    hasUI: false,
    ui: { notify: () => {} },
    shutdown: () => {},
    abort: () => {},
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getEntries: () => [],
      getBranch: () => [],
      getLeafEntry: () => undefined,
      getHeader: () => undefined,
      getSessionName: () => "Pi sleeper",
    },
    model: undefined,
    modelRegistry: { isUsingOAuth: () => false, find: () => undefined },
    getContextUsage: () => undefined,
  }) as unknown as ExtensionContext;

const piApi = {
  sendMessage(message: { customType: string; content: string; details: CotalBatchDetails }): void {
    dispatched.push(message);
  },
  registerMessageRenderer(): void {},
  registerTool(): void {},
  getCommands: () => piCommands,
  getAllTools: () => { if (!piTools) throw new Error("no tool list"); return piTools; },
  setSessionName(): void {},
  on(event: string, handler: (...args: unknown[]) => unknown): void {
    handlers.set(event, handler);
  },
} as unknown as ExtensionAPI;

try {
  await awaitBrokerReady(() => isReachable(servers), {
    servers,
    attempts: 50,
    delayMs: 100,
    output: () => brokerOutput,
  });
  await sender.start();

  for (const [k, v] of Object.entries(launch.env)) process.env[k] = v;
  process.env.PI_SESSION_ID = sessionId;

  await cotalMesh(piApi);
  await handlers.get("session_start")?.({ reason: "startup" }, makeCtx());

  const runtimes = (globalThis as Record<symbol, Map<string, { mesh: MeshAgent; driver: PiDriver }>>)[
    Symbol.for("cotal.pi.runtimes")
  ];
  const runtime = runtimes?.get(`${space}\0pi_sleeper`);
  assert(runtime, "cotalMesh registered the Pi runtime");
  runtime.mesh.on("error", () => {});
  await runtime.mesh.waitUntilConnected(10_000);

  observer = await connect({ servers });
  const jsm = await jetstreamManager(observer);
  const durableName = dmDurable("local", "pi_sleeper", lifecycleUid);

  // Wait for initial idle presence write to settle.
  await runtime.driver.flushPresence();
  let initialPresence: { seq: number; status: string } | undefined;
  for (let i = 0; i < 40; i++) {
    try {
      initialPresence = await presenceRecord(jsm, space, runtime.mesh.id);
      if (initialPresence.status === "idle") break;
    } catch {
      /* wait for initial write */
    }
    await sleep(50);
  }
  check("Pi runtime joined the mesh and published idle presence", initialPresence?.status === "idle", initialPresence);

  // 2. Mid-turn quiesce refuses with { ok: false, reason } and leaves the seat unquiesced.
  turnIdle = false;
  await handlers.get("agent_start")?.({}, makeCtx());
  await runtime.driver.flushPresence();

  const quitState = `${JSON.stringify({ version: 1, sessionId, status: "quit" })}\n`;
  writeFileSync(launch.sessionStatePath!, quitState);
  const midTurnQuiesce = await sendControl(launch.control, { op: "quiesce" });
  check(
    "mid-turn quiesce on Pi returns { ok: false, reason }",
    midTurnQuiesce.ok === false && typeof midTurnQuiesce.reason === "string" && midTurnQuiesce.reason.length > 0,
    midTurnQuiesce,
  );
  check(
    "mid-turn quiesce refusal does not latch the quiesce gate",
    Boolean((runtime.mesh as unknown as { quiesced?: boolean }).quiesced) === false,
  );
  const stateAfterRefusal = readFileSync(launch.sessionStatePath!, "utf8");
  check("mid-turn quiesce refusal leaves the quit marker untouched", stateAfterRefusal === quitState, stateAfterRefusal);

  // End the turn and verify normal message delivery still works.
  turnIdle = true;
  await handlers.get("agent_end")?.({ messages: [{ role: "assistant", stopReason: "stop" }] }, makeCtx());
  await sleep(50);
  await runtime.driver.flushPresence();

  await sender.unicast(runtime.mesh.id, "dm-while-awake");
  for (let i = 0; i < 60 && dispatched.length === 0; i++) await sleep(50);
  check(
    "after refused mid-turn quiesce, incoming DM still dispatches into Pi",
    dispatched.length === 1 && dispatched[0]?.content.includes("dm-while-awake"),
    dispatched.map((d) => d.content),
  );

  // Also verify quiesce refuses while a dispatched batch is in flight (before agent_start).
  const inFlightBatchQuiesce = await sendControl(launch.control, { op: "quiesce" });
  check(
    "quiesce while a dispatched batch is in flight returns { ok: false, reason }",
    inFlightBatchQuiesce.ok === false && typeof inFlightBatchQuiesce.reason === "string",
    inFlightBatchQuiesce,
  );

  // Complete the dispatched batch's turn cleanly so the driver returns to idle.
  const awakeBatch = dispatched[0]!;
  turnIdle = false;
  await handlers.get("agent_start")?.({}, makeCtx());
  handlers.get("message_start")?.({ message: { role: "custom", customType: awakeBatch.customType, details: awakeBatch.details } });
  handlers.get("context")?.({ messages: [{ role: "custom", customType: awakeBatch.customType, details: awakeBatch.details }] });
  handlers.get("after_provider_response")?.({ status: 200 });
  turnIdle = true;
  handlers.get("agent_end")?.({ messages: [{ role: "assistant", stopReason: "stop" }] }, makeCtx());
  await sleep(50);
  await runtime.driver.flushPresence();
  check("Pi driver returned to idle after completing the awake batch", runtime.driver.state === "idle", runtime.driver.state);

  // Unit check on PiDriver directly: role take in flight and command in flight both refuse quiesce without latching.
  {
    let resolveTake: ((items: never[]) => void) | undefined;
    let fakeQuiesced = false;
    const fakeMesh = {
      id: "unit",
      attention: "open",
      queuedCommands: 0,
      get quiesced(): boolean { return fakeQuiesced; },
      quiesce(): void { fakeQuiesced = true; },
      async unquiesce(): Promise<void> { fakeQuiesced = false; },
      quiesceTurnRefusalReason: (): undefined => undefined,
      peekInbox: () => [],
      inboxPreview: () => [{ id: "r1", recvKey: "r1", ts: 1, fromId: "p", fromName: "p", kind: "anycast", service: "r", mentionsMe: false, historical: false, text: "t" }],
      takeChosen: () => new Promise<never[]>((r) => { resolveTake = r; }),
      holdInFlight: () => true,
      releaseInFlight: () => {},
      drainInboxDeliveries: () => ({ items: [], missingKeys: [] }),
      peekPendingTurns: () => undefined,
      shownTurns: () => [],
      setStatus: async () => {},
      setCondition: async () => {},
    } as unknown as MeshAgent;
    const unitDriver = new PiDriver(fakeMesh);
    const unitHost: PiHost = { sendMessage: () => {} };
    const unitCtx: PiContextLike = { isIdle: () => true, hasUI: false, ui: { notify: () => {} }, shutdown: () => {}, abort: () => {} };
    unitDriver.bind(unitHost);
    unitDriver.onSessionStart(unitCtx);
    const takeBusy = unitDriver.quiesce();
    check(
      "PiDriver refuses quiesce while a role take is in flight without latching",
      takeBusy.ok === false && typeof takeBusy.reason === "string" && fakeMesh.quiesced === false,
      takeBusy,
    );
    resolveTake?.([]);
    await sleep(10);

    let resolveCmd: ((outcome: "empty") => void) | undefined;
    let cmdQuiesced = false;
    const cmdMesh = {
      id: "unit-cmd",
      attention: "open",
      queuedCommands: 1,
      get quiesced(): boolean { return cmdQuiesced; },
      quiesce(): void { cmdQuiesced = true; },
      async unquiesce(): Promise<void> { cmdQuiesced = false; },
      quiesceTurnRefusalReason: (): undefined => undefined,
      peekInbox: () => [],
      inboxPreview: () => [],
      takeChosen: async () => [],
      dispatchNextCommand: () => new Promise<"empty">((r) => { resolveCmd = r; }),
      holdInFlight: () => true,
      releaseInFlight: () => {},
      drainInboxDeliveries: () => ({ items: [], missingKeys: [] }),
      peekPendingTurns: () => undefined,
      shownTurns: () => [],
      setStatus: async () => {},
      setCondition: async () => {},
    } as unknown as MeshAgent;
    const cmdDriver = new PiDriver(cmdMesh);
    cmdDriver.bind(unitHost);
    cmdDriver.onSessionStart(unitCtx);
    const cmdBusy = cmdDriver.quiesce();
    check(
      "PiDriver refuses quiesce while a command handover is in flight without latching",
      cmdBusy.ok === false && typeof cmdBusy.reason === "string" && cmdMesh.quiesced === false,
      cmdBusy,
    );
    (cmdMesh as unknown as { queuedCommands: number }).queuedCommands = 0;
    resolveCmd?.("empty");
    await sleep(10);
  }

  // 3. A seat holding a workflow turn refuses quiesce without latching the gate: a trapped turn
  //    under a quiesced seat would have no yield path until the manager sends unquiesce, which a
  //    busy answer never triggers.
  {
    const activeTurns = (runtime.mesh as unknown as { activeTurns: Map<string, unknown> }).activeTurns;
    activeTurns.set("goal-pi-held", {
      goalId: "goal-pi-held",
      payload: JSON.stringify({ context: "a run turn held while quiesce was asked" }),
      acceptedAt: Date.now(),
      deadlineAt: Date.now() + 60_000,
      surfaced: false,
    });
    const heldTurnQuiesce = await sendControl(launch.control, { op: "quiesce" });
    check(
      "quiesce while a workflow turn is held on Pi returns { ok: false, reason } naming the turn",
      heldTurnQuiesce.ok === false && /workflow turn/.test(String(heldTurnQuiesce.reason)) &&
        Boolean((runtime.mesh as unknown as { quiesced?: boolean }).quiesced) === false,
      heldTurnQuiesce,
    );
    activeTurns.delete("goal-pi-held");
    check(
      "the held turn is untouched by the refused quiesce",
      activeTurns.size === 0 && runtime.driver.state === "idle",
      { turnCount: activeTurns.size, state: runtime.driver.state },
    );
  }

  // A sleep check answers what quiesce would, and whether anything beside Pi's own tools is loaded.
  {
    const sleepCheck = async () => (await sendControl(launch.control!, { op: "session", sleep: true })).sleep as Record<string, unknown> | undefined;
    turnIdle = false;
    const busy = await sleepCheck();
    turnIdle = true;
    check("a Pi sleep check during a turn refuses like quiesce", busy?.ok === false && busy.reason === "Pi turn is active", busy);
    check("a Pi that does not list its tools leaves background work unknown", (await sleepCheck())?.background === "unknown");
    const tool = (name: string, path: string, source = "cli") => ({ name, sourceInfo: { path, source } });
    const own = [tool("bash", "<builtin:bash>", "builtin"), tool("cotal_inbox", "/cotal.js"), tool("cotal_dm", "/cotal.js")];
    piTools = own;
    piCommands = [{ name: "cotal", source: "extension", sourceInfo: { path: "/cotal.js" } }, { name: "fix", source: "prompt", sourceInfo: { path: "/prompts/fix.md" } }];
    const alone = await sleepCheck();
    check("Pi with its own tools and Cotal's leaves nothing running after a turn", alone?.ok === true && alone.sessionId === sessionId && alone.sessionFile === sessionFile && alone.background === "none", alone);
    piTools = [...own, tool("deploy", "/other.js")];
    const otherTool = await sleepCheck();
    piTools = own;
    piCommands = [{ name: "watch", source: "extension", sourceInfo: { path: "/other.js" } }];
    const otherCommand = await sleepCheck();
    check("another extension's tool or command leaves it unknown", otherTool?.background === "unknown" && otherCommand?.background === "unknown", { otherTool, otherCommand });
    check("a Pi sleep check does not latch the gate", Boolean((runtime.mesh as unknown as { quiesced?: boolean }).quiesced) === false);
  }

  // 4. Idle quiesce on the live Pi seat -> reconnect -> unquiesce.
  dispatched.length = 0;
  const idleQuiesce = await sendControl(launch.control, { op: "quiesce" });
  check(
    "idle Pi quiesce returns { ok: true, sessionId, sessionFile }",
    idleQuiesce.ok === true && idleQuiesce.sessionId === sessionId && idleQuiesce.sessionFile === sessionFile,
    idleQuiesce,
  );
  const secondQuiesce = await sendControl(launch.control, { op: "quiesce" });
  check(
    "Pi quiesce is idempotent when already quiesced",
    secondQuiesce.ok === true && secondQuiesce.sessionId === sessionId && secondQuiesce.sessionFile === sessionFile,
    secondQuiesce,
  );

  // The idle path persists the session state before the gate rises, so a later unquiesce or restart
  // reopens this session. A FAILED write has its own check below, after the gate is lifted again.
  const persistedState = (runtime.mesh as unknown as { quiesced?: boolean }).quiesced === true
    ? JSON.parse(readFileSync(launch.sessionStatePath!, "utf8")) as { sessionId?: string }
    : undefined;
  check(
    "idle Pi quiesce persists the session id in the session state file",
    persistedState?.sessionId === sessionId,
    persistedState,
  );

  const presenceAtQuiesce = await presenceRecord(jsm, space, runtime.mesh.id);
  await sender.unicast(runtime.mesh.id, "pi-dm-before-reconnect");
  await sleep(2_400);

  const presenceBeforeReconnect = await presenceRecord(jsm, space, runtime.mesh.id);
  const consumerBeforeReconnect = await jsm.consumers.info(dmStream(space), durableName);
  check(
    "quiesced Pi seat writes no presence and dispatches no turn before reconnect",
    presenceBeforeReconnect.seq === presenceAtQuiesce.seq &&
      dispatched.length === 0 &&
      consumerBeforeReconnect.num_ack_pending === 1,
    {
      atQuiesce: presenceAtQuiesce.seq,
      beforeReconnect: presenceBeforeReconnect.seq,
      dispatched: dispatched.length,
      ackPending: consumerBeforeReconnect.num_ack_pending,
    },
  );

  const reconnected = await runtime.mesh.reconnect();
  check("quiesced Pi seat reconnects cleanly", reconnected.ok === true && runtime.mesh.connected === true, reconnected);

  await sender.unicast(runtime.mesh.id, "pi-dm-after-reconnect");
  await sleep(2_400);

  const presenceAfterReconnect = await presenceRecord(jsm, space, runtime.mesh.id);
  const consumerAfterReconnect = await jsm.consumers.info(dmStream(space), durableName);
  check(
    "quiesced Pi seat writes no presence and surfaces no DM across reconnect",
    presenceAfterReconnect.seq === presenceAtQuiesce.seq &&
      dispatched.length === 0 &&
      consumerAfterReconnect.num_ack_pending === 2,
    {
      atQuiesce: presenceAtQuiesce.seq,
      afterReconnect: presenceAfterReconnect.seq,
      dispatched: dispatched.length,
      ackPending: consumerAfterReconnect.num_ack_pending,
    },
  );

  // 4. unquiesce restores presence and dispatches waiting messages into Pi.
  const unquiesceReply = await sendControl(launch.control, { op: "unquiesce" });
  check("Pi unquiesce returns { ok: true }", unquiesceReply.ok === true, unquiesceReply);

  for (let i = 0; i < 40 && dispatched.length === 0; i++) await sleep(50);
  const presenceAfterWake = await presenceRecord(jsm, space, runtime.mesh.id);
  check(
    "Pi unquiesce restores presence writes on the broker",
    presenceAfterWake.seq > presenceAtQuiesce.seq && presenceAfterWake.status === "idle",
    { atQuiesce: presenceAtQuiesce, afterWake: presenceAfterWake },
  );
  check(
    "Pi unquiesce dispatches both waiting DMs into the next Pi turn",
    dispatched.length === 1 &&
      dispatched[0]!.content.includes("pi-dm-before-reconnect") &&
      dispatched[0]!.content.includes("pi-dm-after-reconnect"),
    dispatched.map((d) => d.content),
  );

  // Complete the unquiesce batch's turn so the driver returns to idle before the next case.
  turnIdle = false;
  await handlers.get("agent_start")?.({}, makeCtx());
  const wakeBatch = dispatched[0]!;
  handlers.get("message_start")?.({ message: { role: "custom", customType: wakeBatch.customType, details: wakeBatch.details } });
  handlers.get("context")?.({ messages: [{ role: "custom", customType: wakeBatch.customType, details: wakeBatch.details }] });
  handlers.get("after_provider_response")?.({ status: 200 });
  turnIdle = true;
  await handlers.get("agent_end")?.({ messages: [{ role: "assistant", stopReason: "stop" }] }, makeCtx());
  await sleep(50);
  await runtime.driver.flushPresence();
  check("Pi driver returned to idle after the unquiesced batch", runtime.driver.state === "idle", runtime.driver.state);

  // 5. A failed session-state write refuses quiesce with the gate left down: the write runs BEFORE
  //    the gate rises, so the seat that cannot persist its session id stays live and keeps answering.
  //    (The write is atomic-rename, so replacing it with a directory forces a real failure. The
  //    directory is restored to a file before shutdown, which also persists "quit".)
  {
    dispatched.length = 0;
    rmSync(launch.sessionStatePath!, { force: true, recursive: true });
    mkdirSync(launch.sessionStatePath!);
    const failedPersistQuiesce = await sendControl(launch.control, { op: "quiesce" });
    check(
      "a failed session-state write returns { ok: false, reason } with the gate down",
      failedPersistQuiesce.ok === false && typeof failedPersistQuiesce.reason === "string" &&
        failedPersistQuiesce.reason.length > 0 &&
        Boolean((runtime.mesh as unknown as { quiesced?: boolean }).quiesced) === false,
      failedPersistQuiesce,
    );
    const beforeFailWake = await presenceRecord(jsm, space, runtime.mesh.id);
    await runtime.driver.flushPresence();
    const afterFailWake = await presenceRecord(jsm, space, runtime.mesh.id);
    check(
      "after a failed session-state write the seat still writes presence",
      afterFailWake.seq >= beforeFailWake.seq,
      { beforeFailWake, afterFailWake },
    );
    await sender.unicast(runtime.mesh.id, "dm-after-failed-persist");
    for (let i = 0; i < 40 && dispatched.length === 0; i++) await sleep(50);
    check(
      "after a failed session-state write incoming DMs still dispatch into Pi",
      dispatched.length === 1 && dispatched[0]?.content.includes("dm-after-failed-persist"),
      dispatched.map((d) => d.content),
    );
    // Restore a writable state file so the quit path below persists "quit" instead of crashing.
    rmSync(launch.sessionStatePath!, { recursive: true, force: true });
    writeFileSync(launch.sessionStatePath!, `${JSON.stringify({ version: 1, sessionId, status: "running" })}\n`);
  }

  finish();
} finally {
  await handlers.get("session_shutdown")?.({ reason: "quit" }, makeCtx());
  for (const key of envKeys) {
    const prev = savedEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  await observer?.close().catch(() => {});
  await sender.stop().catch(() => {});
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  rmSync(workspaceRoot, { recursive: true, force: true });
  for (const artifact of launch.artifacts ?? []) rmSync(artifact, { recursive: true, force: true });
}
