/**
 * Control-plane `quiesce` and `unquiesce` gate on `startControlServer` and `MeshAgent`:
 *  - `quiesce` and `unquiesce` are control ops next to `shutdown` and `session`, never passed to the
 *    generic hook handler;
 *  - a busy answer `{ ok: false, reason }` does not set the quiesce gate, leaving presence writes and
 *    message surfacing active;
 *  - a `quiesce` handler that throws, or answers `{ ok: false }` after raising the gate itself, has
 *    the half-latched gate lifted again by the control server (the manager never sends `unquiesce`
 *    for a refused quiesce, so the connector must not be left stranded silent);
 *  - a held workflow turn or an in-flight turn pull refuses `quiesce` without raising the gate;
 *  - an idle answer `{ ok: true, sessionId, sessionFile? }` sets the gate (idempotently), suppressing
 *    presence writes, hook-driven turns, and incoming message surfacing while leaving JetStream
 *    deliveries unacked, including across a broker/endpoint reconnect;
 *  - `unquiesce` lifts the gate, restores presence writes, and surfaces waiting messages;
 *  - an owner's change that has not settled refuses `quiesce`, and once the gate is up a new change,
 *    command or turn from the owner is refused `unavailable`, not executed, before the harness sees it.
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager, type JetStreamManager } from "@nats-io/jetstream";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  AGENT_ENDPOINT,
  CotalEndpoint,
  DEV_OWNER,
  clientExchange,
  dmDurable,
  dmStream,
  isReachable,
  mintLifecycleUid,
  presenceBucket,
  processRuntime,
  type ControlEndpoint,
} from "@cotal-ai/core";
import {
  SMOKE_BROKER_TOKEN,
  awaitBrokerReady,
  createSuite,
  freePort,
  killAndAwaitExit,
  teardownOnSignal,
} from "@cotal-ai/smoke-kit";
import { MeshAgent, type InboxItem } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";
import { startControlServer, type ControlServerOpts } from "../src/control.js";
import { controlEndpoint } from "../src/runtime.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const listening = (server: ReturnType<typeof startControlServer>): Promise<void> =>
  new Promise((resolve) => (server.listening ? resolve() : server.once("listening", () => resolve())));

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

const artifacts: string[] = [];
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = "ctlquiesce";
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], {
  stdio: ["ignore", "pipe", "pipe"],
});
let brokerOutput = "";
broker.stdout?.on("data", (chunk) => { brokerOutput += String(chunk); });
broker.stderr?.on("data", (chunk) => { brokerOutput += String(chunk); });
const releaseBroker = teardownOnSignal(broker, dir);

const lifecycleUid = mintLifecycleUid();
const receiverConfig: AgentConfig = {
  space,
  name: "Receiver",
  id: "receiver_quiesce",
  servers,
  subscribe: [],
  allowSubscribe: [],
  allowPublish: [],
  kind: "agent",
  tls: false,
  lifecycleUid,
};
// What the harness was asked to do for the owner, and a model switch that waits while `switchHeld` is set.
const asked: string[] = [];
let switchHeld: Promise<void> | undefined;
// A setting the harness holds, and a read of it that waits while `readHeld` is set.
let autoCompact: unknown = true;
let readHeld: Promise<void> | undefined;
let reads = 0;
const receiver = new MeshAgent(receiverConfig, undefined, {
  commands: {
    targets: new Set(["command"] as const),
    list: async () => [],
    dispatch: async ({ name }) => { asked.push(`command ${name}`); },
    turn: async ({ text }) => { asked.push(`turn ${text}`); },
    interrupt: async () => "idle",
    setModel: async (model) => {
      asked.push(`model ${model}`);
      await switchHeld;
      return { model: model! };
    },
    options: {
      options: async () => {
        reads++;
        await readHeld;
        return { supported: true, options: [{ id: "auto-compact", name: "Auto compact", type: "boolean", applies: "now", value: autoCompact as boolean }] };
      },
      setOption: async (id, value) => { asked.push(`option ${id} ${value}`); autoCompact = value; },
      watchOptions: () => {},
    },
  },
});
receiver.on("error", () => {});
const incoming: InboxItem[] = [];
let wakes = 0;
receiver.on("incoming", (item) => incoming.push({ ...item }));
receiver.on("wake", () => { wakes++; });

const sender = new CotalEndpoint({
  space,
  servers,
  card: { id: "sender_quiesce", name: "Sender", kind: "agent" },
  channels: [],
  lifecycleUid: mintLifecycleUid(),
});
sender.on("error", () => {});
/** Call the receiver as its owner. */
const callAsOwner = (command: string, args: Record<string, unknown> = {}) => {
  const principal = { owner: DEV_OWNER, actor: receiverConfig.id!, uid: lifecycleUid, runtimeId: processRuntime(lifecycleUid).id };
  return sender.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command, authority: "owner", args, deadlineMs: 15_000 });
};
/** The same call as `ok`, or as the refusal's code and outcome. */
const asOwner = async (command: string, args: Record<string, unknown> = {}): Promise<string> => {
  const reply = await callAsOwner(command, args);
  return reply.ok ? "ok" : `${reply.error.code}/${reply.error.outcome}`;
};
const CHANGES: [string, Record<string, unknown>][] = [
  ["set-model", { model: "late" }], ["set-name", { name: "Late" }], ["set-label", { label: "Late" }],
  ["set-option", { id: "auto-compact", value: false }], ["command", { target: "command", name: "late" }], ["turn", { text: "late" }],
];

let observer: NatsConnection | undefined;
let unconfiguredServer: ReturnType<typeof startControlServer> | undefined;
let controlServer: ReturnType<typeof startControlServer> | undefined;
const extraServers: Array<ReturnType<typeof startControlServer>> = [];

try {
  await awaitBrokerReady(() => isReachable(servers), {
    servers,
    attempts: 50,
    delayMs: 100,
    output: () => brokerOutput,
  });

  // 1. A control server without quiesce handlers still treats quiesce/unquiesce as control ops,
  //    never forwarding them to the generic hook handler.
  const unconfiguredEp = controlEndpoint(space, "unconfigured", artifacts);
  let unconfiguredHookCalls = 0;
  unconfiguredServer = startControlServer(
    { unquiesce: async () => {} } as unknown as MeshAgent,
    unconfiguredEp,
    async () => {
      unconfiguredHookCalls++;
      return { handled: true };
    },
  );
  await listening(unconfiguredServer);
  const unsupportedQuiesce = await sendControl(unconfiguredEp, { op: "quiesce" });
  const unsupportedUnquiesce = await sendControl(unconfiguredEp, { op: "unquiesce" });
  check(
    "unconfigured control server rejects quiesce without calling hook handler",
    unconfiguredHookCalls === 0 && unsupportedQuiesce.ok === false && typeof unsupportedQuiesce.reason === "string" && unsupportedQuiesce.reason.length > 0,
    { unconfiguredHookCalls, unsupportedQuiesce },
  );
  check(
    "unconfigured control server treats unquiesce as a no-op without calling hook handler",
    unconfiguredHookCalls === 0 && unsupportedUnquiesce.ok === true,
    { unconfiguredHookCalls, unsupportedUnquiesce },
  );

  await sender.start();
  await receiver.start();
  check("sender and receiver connected to private broker", receiver.connected === true);

  observer = await connect({ servers });
  const jsm = await jetstreamManager(observer);
  const durableName = dmDurable("local", receiverConfig.id!, lifecycleUid);

  let driverBusy = true;
  let hookCalls = 0;
  const ep = controlEndpoint(space, "receiver", artifacts);
  const opts: ControlServerOpts = {
    onSession: () => "sess-quiesce-1",
    onQuiesce: () => {
      if (driverBusy) return { ok: false, reason: "turn in progress" };
      const turnRefusal = receiver.quiesceTurnRefusalReason();
      if (turnRefusal) return { ok: false, reason: turnRefusal };
      receiver.quiesce();
      return { ok: true, sessionId: "sess-quiesce-1", sessionFile: "/tmp/sess-quiesce-1.jsonl" };
    },
    onUnquiesce: async () => {
      await receiver.unquiesce();
      return { ok: true };
    },
  };
  controlServer = startControlServer(
    receiver,
    ep,
    async () => {
      hookCalls++;
      return { handled: true };
    },
    opts,
  );
  await listening(controlServer);

  // 2. Busy quiesce refuses without setting the gate.
  const busyReply = await sendControl(ep, { op: "quiesce" });
  check(
    "busy quiesce returns { ok: false, reason } without calling hook handler",
    hookCalls === 0 && busyReply.ok === false && busyReply.reason === "turn in progress",
    { hookCalls, busyReply },
  );
  check(
    "busy quiesce leaves MeshAgent unquiesced",
    receiver.quiesced === false,
  );
  const beforeBusyPresence = await presenceRecord(jsm, space, receiver.id);
  await receiver.setStatus("working", "running tool");
  const afterBusyPresence = await presenceRecord(jsm, space, receiver.id);
  check(
    "after refused busy quiesce, presence writes still land on the broker",
    afterBusyPresence.seq > beforeBusyPresence.seq && afterBusyPresence.status === "working",
    { beforeBusyPresence, afterBusyPresence },
  );
  await sender.unicast(receiver.id, "dm-while-live");
  for (let i = 0; i < 50 && !receiver.peekInbox().some((m) => m.text === "dm-while-live"); i++) await sleep(50);
  const drainedLive = receiver.drainInbox();
  await sleep(100);
  const liveConsumerInfo = await jsm.consumers.info(dmStream(space), durableName);
  check(
    "after refused busy quiesce, incoming DMs still surface and ack normally",
    drainedLive.length === 1 && drainedLive[0]?.text === "dm-while-live" && liveConsumerInfo.num_ack_pending === 0,
    { drainedLive: drainedLive.map((m) => m.text), ackPending: liveConsumerInfo.num_ack_pending },
  );

  // 2b. A quiesce handler that raises the gate and then fails must leave the gate down: the manager
  //     never sends unquiesce for a refused quiesce, so the seat would be stranded silent.
  const failingHandlerEp = controlEndpoint(space, "receiver-fail", artifacts);
  const failingHandler = startControlServer(
    receiver,
    failingHandlerEp,
    async () => ({ handled: true }),
    {
      onQuiesce: () => {
        // The exact shape the review found: the gate is raised before the handler's own work fails.
        receiver.quiesce();
        return { ok: false, reason: "session state write failed" };
      },
    },
  );
  await listening(failingHandler);
  extraServers.push(failingHandler);
  const halfLatchedReply = await sendControl(failingHandlerEp, { op: "quiesce" });
  check(
    "a quiesce handler answering { ok: false } after latching has the gate lifted again",
    halfLatchedReply.ok === false && halfLatchedReply.reason === "session state write failed" && receiver.quiesced === false,
    { halfLatchedReply, quiesced: receiver.quiesced },
  );

  const throwingHandlerEp = controlEndpoint(space, "receiver-throw", artifacts);
  const throwingHandler = startControlServer(
    receiver,
    throwingHandlerEp,
    async () => ({ handled: true }),
    {
      onQuiesce: () => {
        receiver.quiesce();
        throw new Error("persist exploded");
      },
    },
  );
  await listening(throwingHandler);
  extraServers.push(throwingHandler);
  const threwReply = await sendControl(throwingHandlerEp, { op: "quiesce" });
  check(
    "a quiesce handler that throws after latching has the gate lifted again",
    threwReply.ok === false && String(threwReply.reason).includes("persist exploded") && receiver.quiesced === false,
    { threwReply, quiesced: receiver.quiesced },
  );

  const beforeFailPresence = await presenceRecord(jsm, space, receiver.id);
  await receiver.setStatus("working", "after failed latch");
  const afterFailPresence = await presenceRecord(jsm, space, receiver.id);
  check(
    "after a failed latch the seat still writes presence",
    afterFailPresence.seq > beforeFailPresence.seq && afterFailPresence.status === "working",
    { beforeFailPresence, afterFailPresence },
  );
  await receiver.setStatus("idle");

  // 2c. A held workflow turn or an in-flight turn pull refuses quiesce without raising the gate.
  driverBusy = false;
  const activeTurns = (receiver as unknown as { activeTurns: Map<string, unknown> }).activeTurns;
  activeTurns.set("goal-quiesce-held", {
    goalId: "goal-quiesce-held",
    payload: JSON.stringify({ context: "a run turn held while quiesce was asked" }),
    acceptedAt: Date.now(),
    deadlineAt: Date.now() + 60_000,
    surfaced: false,
  });
  const heldTurnReply = await sendControl(ep, { op: "quiesce" });
  check(
    "quiesce while a workflow turn is held returns { ok: false } naming the turn",
    heldTurnReply.ok === false && /workflow turn/.test(String(heldTurnReply.reason)) && receiver.quiesced === false,
    { heldTurnReply, quiesced: receiver.quiesced },
  );
  activeTurns.delete("goal-quiesce-held");

  const pullBusyAgent = receiver as unknown as { turnPollBusy: boolean };
  pullBusyAgent.turnPollBusy = true;
  const pullBusyReply = await sendControl(ep, { op: "quiesce" });
  check(
    "quiesce while a turn pull is in flight returns { ok: false } without latching",
    pullBusyReply.ok === false && /turn pull in flight/.test(String(pullBusyReply.reason)) && receiver.quiesced === false,
    { pullBusyReply, quiesced: receiver.quiesced },
  );
  pullBusyAgent.turnPollBusy = false;

  // 2d. An owner's change that the harness still holds refuses quiesce: after it, the change would be
  //     answered with success and lost at the next start.
  driverBusy = false;
  let release!: () => void;
  switchHeld = new Promise<void>((resolve) => { release = resolve; });
  const switching = asOwner("set-model", { model: "held" });
  for (let i = 0; i < 100 && asked.length === 0; i++) await sleep(50);
  const midSwitch = await sendControl(ep, { op: "quiesce" });
  check(
    "quiesce while an owner's model switch is with the harness returns { ok: false } without latching",
    asked.length === 1 && midSwitch.ok === false && /owner's change/.test(String(midSwitch.reason)) && receiver.quiesced === false,
    { asked, midSwitch, quiesced: receiver.quiesced },
  );
  release();
  switchHeld = undefined;
  const switched = await switching;
  check("the switch then answers ok", switched === "ok", switched);

  // 2e. A setting is written and its answer still waits for the read that follows: the owner would not
  //     get that answer from a process that ends now.
  readHeld = new Promise<void>((resolve) => { release = resolve; });
  reads = 0;
  const writing = callAsOwner("set-option", { id: "auto-compact", value: false });
  for (let i = 0; i < 100 && reads === 0; i++) await sleep(50);
  const midRead = await sendControl(ep, { op: "quiesce" });
  release();
  readHeld = undefined;
  const written = await writing;
  const answered = written.ok ? (written.data as { options?: { id: string; value: unknown }[] }).options?.find((o) => o.id === "auto-compact")?.value : written.error;
  check(
    "quiesce while a written setting has not answered returns { ok: false }, and the owner then gets the new value",
    reads > 0 && autoCompact === false && midRead.ok === false && /owner's change/.test(String(midRead.reason)) && receiver.quiesced === false && answered === false,
    { reads, midRead, answered },
  );
  await asOwner("set-option", { id: "auto-compact", value: true });
  asked.length = 0;

  // 3. Idle quiesce succeeds (and is idempotent), suppresses presence writes, hook frames, and
  //    message surfacing while keeping JetStream deliveries unacked, including across reconnect.
  await receiver.setStatus("idle");
  driverBusy = false;
  incoming.length = 0;
  wakes = 0;

  const quiesceReply = await sendControl(ep, { op: "quiesce" });
  check(
    "idle quiesce returns { ok: true, sessionId, sessionFile }",
    hookCalls === 0 &&
      quiesceReply.ok === true &&
      quiesceReply.sessionId === "sess-quiesce-1" &&
      quiesceReply.sessionFile === "/tmp/sess-quiesce-1.jsonl",
    quiesceReply,
  );
  const repeatQuiesce = await sendControl(ep, { op: "quiesce" });
  check(
    "quiesce is idempotent when already quiesced",
    repeatQuiesce.ok === true &&
      repeatQuiesce.sessionId === "sess-quiesce-1" &&
      repeatQuiesce.sessionFile === "/tmp/sess-quiesce-1.jsonl",
    repeatQuiesce,
  );
  check(
    "MeshAgent reports quiesced === true while gate is up",
    receiver.quiesced === true,
  );

  const atQuiesce = await presenceRecord(jsm, space, receiver.id);
  const hookWhileQuiesced = await sendControl(ep, { event: { hook_event_name: "Stop" } });
  check(
    "hook frame arriving while quiesced does not invoke hook handler",
    hookCalls === 0 && Object.keys(hookWhileQuiesced).length === 0,
    { hookCalls, hookWhileQuiesced },
  );

  asked.length = 0;
  const late: string[] = [];
  for (const [command, args] of CHANGES) late.push(`${command} ${await asOwner(command, args)}`);
  check(
    "once the gate is up, a new model, name, label, setting, command and turn from the owner are refused unavailable, not executed, and the harness sees none",
    late.length === CHANGES.length && late.every((l) => l.endsWith(" unavailable/not-executed")) && asked.length === 0 && autoCompact === true && receiver.queuedCommands === 0,
    { late, asked, autoCompact },
  );
  const stopWhileQuiesced = await asOwner("interrupt");
  check("a stop from the owner is still answered while the gate is up", stopWhileQuiesced === "ok", stopWhileQuiesced);

  await receiver.setStatus("working", "hidden-during-quiesce");
  await sender.unicast(receiver.id, "dm-before-reconnect");
  // Wait past a full 2s heartbeat interval while quiesced.
  await sleep(2_400);

  const afterHeartbeat = await presenceRecord(jsm, space, receiver.id);
  const consumerBeforeReconnect = await jsm.consumers.info(dmStream(space), durableName);
  check(
    "quiesced connector writes no presence record across heartbeats or status updates",
    afterHeartbeat.seq === atQuiesce.seq,
    { atQuiesce, afterHeartbeat },
  );
  check(
    "quiesced connector surfaces no message and leaves JetStream DM unacked",
    incoming.length === 0 &&
      wakes === 0 &&
      receiver.peekInbox().length === 0 &&
      receiver.drainInbox().length === 0 &&
      consumerBeforeReconnect.num_ack_pending === 1,
    {
      incoming: incoming.length,
      wakes,
      peek: receiver.peekInbox().length,
      ackPending: consumerBeforeReconnect.num_ack_pending,
    },
  );

  // Reconnect while quiesced: neither connectAndBind nor post-reconnect heartbeats may write
  // presence, and neither the pre-reconnect DM nor a fresh post-reconnect DM may surface or ack.
  const reconnected = await receiver.reconnect();
  check("MeshAgent reconnects cleanly while quiesced", reconnected.ok === true && receiver.connected === true, reconnected);

  await sender.unicast(receiver.id, "dm-after-reconnect");
  await sleep(2_400);

  const afterReconnect = await presenceRecord(jsm, space, receiver.id);
  const consumerAfterReconnect = await jsm.consumers.info(dmStream(space), durableName);
  check(
    "quiesced connector writes no presence record across reconnect and post-reconnect heartbeats",
    afterReconnect.seq === atQuiesce.seq,
    { atQuiesce, afterReconnect },
  );
  check(
    "quiesced connector surfaces no message across reconnect and keeps both JetStream DMs unacked",
    incoming.length === 0 &&
      wakes === 0 &&
      receiver.peekInbox().length === 0 &&
      receiver.drainInbox().length === 0 &&
      consumerAfterReconnect.num_ack_pending === 2,
    {
      incoming: incoming.length,
      wakes,
      peek: receiver.peekInbox().length,
      ackPending: consumerAfterReconnect.num_ack_pending,
    },
  );

  // 4. unquiesce lifts the gate, restores presence writes, and surfaces waiting messages.
  const unquiesceReply = await sendControl(ep, { op: "unquiesce" });
  check("unquiesce returns { ok: true }", unquiesceReply.ok === true, unquiesceReply);
  const repeatUnquiesce = await sendControl(ep, { op: "unquiesce" });
  check("unquiesce is idempotent", repeatUnquiesce.ok === true, repeatUnquiesce);
  check(
    "MeshAgent reports quiesced === false after unquiesce",
    receiver.quiesced === false,
  );

  const afterUnquiesce = await presenceRecord(jsm, space, receiver.id);
  check(
    "unquiesce immediately restores presence writes on the broker",
    afterUnquiesce.seq > atQuiesce.seq && afterUnquiesce.status === "idle",
    { atQuiesce, afterUnquiesce },
  );

  const again: string[] = [];
  for (const [command, args] of CHANGES) again.push(`${command} ${await asOwner(command, args)}`);
  const settings = await callAsOwner("options");
  const shown = settings.ok ? (settings.data as { options?: { id: string; value: unknown }[] }).options?.find((o) => o.id === "auto-compact")?.value : settings.error;
  check(
    "after unquiesce the same six are accepted, and the owner reads the setting back as it was written",
    again.every((l) => l.endsWith(" ok")) && asked.includes("model late") && asked.includes("option auto-compact false") && shown === false && receiver.queuedCommands === 2,
    { again, asked, shown, queued: receiver.queuedCommands },
  );

  const surfacedTexts = receiver.peekInbox().map((m) => m.text);
  check(
    "unquiesce surfaces the messages received before and after reconnect",
    incoming.length === 2 &&
      surfacedTexts.includes("dm-before-reconnect") &&
      surfacedTexts.includes("dm-after-reconnect"),
    { incoming: incoming.map((m) => m.text), surfacedTexts },
  );

  const drainedAfterWake = receiver.drainInbox();
  await sleep(100);
  const consumerAfterDrain = await jsm.consumers.info(dmStream(space), durableName);
  assert(drainedAfterWake.length === 2);
  check(
    "draining after unquiesce acks the live connection's JetStream delivery",
    consumerAfterDrain.num_ack_pending <= 1,
    { ackPending: consumerAfterDrain.num_ack_pending },
  );

  const hookAfterUnquiesce = await sendControl(ep, { event: { hook_event_name: "Stop" } });
  check(
    "hook frames resume reaching the hook handler after unquiesce",
    hookCalls === 1 && hookAfterUnquiesce.handled === true,
    { hookCalls, hookAfterUnquiesce },
  );

  finish();
} finally {
  for (const extra of extraServers) extra.close();
  unconfiguredServer?.close();
  controlServer?.close();
  await observer?.close().catch(() => {});
  await receiver.stop().catch(() => {});
  await sender.stop().catch(() => {});
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
}
