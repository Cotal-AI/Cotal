import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { readLine } from "../daemon/client.js";
import { createDiskFullState } from "../daemon/disk-state.js";
import { DAEMON_PROTOCOL_VERSION } from "../daemon/endpoint.js";
import { createHostedManagers } from "../daemon/manager.js";
import { DAEMON_MANAGER_START_READ_TIMEOUT_MS, encode, type DaemonResponse, type HostedManager } from "../daemon/protocol.js";
import { serveDaemon, type ServerCounters } from "../daemon/server.js";
import { createServiceConnections } from "../daemon/service.js";
import { createDaemonWorker } from "../daemon/worker.js";
import { receiveRequestFrame, routeRequests } from "../daemon/worker-owner.js";
import { dispatchRequest, managerStartAdmissions } from "../daemon/worker-process.js";
import { DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS, DAEMON_MANAGER_START_REPLY_MARGIN_MS, DAEMON_OWNER_PROTOCOLS, DAEMON_WORKER_CALL_TIMEOUT_MS, MANAGER_START_ADMISSION_PROTOCOL, type OwnerToWorker, type WorkerConnection, type WorkerToOwner } from "../daemon/worker-protocol.js";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

/** `waiting` is a Manager that ended and waits for its next try. */
async function fixture(home: string, version: number, waiting: boolean) {
  const boot = pending<void>();
  const bootEntered = pending<void>();
  const running = pending<HostedManager>();
  const services = createServiceConnections(home);
  const counters: ServerCounters = {
    accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0,
    loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0,
    serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0,
  };
  const noop = () => {};
  const launchedSpaces: string[] = [];
  let turnedOff = false;
  const worker = await createDaemonWorker(DAEMON_OWNER_PROTOCOLS, {
    opts: { paths: { socket: join(home, "daemon.sock"), lock: join(home, "daemon.lock"), state: home }, sessionDir: home, version: "1.0.0" }, machineHome: home,
    services, counters, diskFull: createDiskFullState(noop), notifyStatusWatchers: noop,
    createManagers: (...args) => ({
      ...createHostedManagers(...args),
      async resume() { bootEntered.resolve(); await boot.promise; },
      async start(space) { launchedSpaces.push(space); return { ...await running.promise, space }; },
      ...(waiting ? {
        status: (space: string): HostedManager => turnedOff ? { space, state: "stopped", restarts: 0 } : { space, state: "restarting", restarts: 1, nextTryAt: new Date(Date.now() + 30_000).toISOString() },
        startWaiting(space: string) { if (turnedOff) return undefined; launchedSpaces.push(space); return running.promise.then(answer => ({ ...answer, space })); },
      } : {}),
    }),
  });
  type Peer = NonNullable<ReturnType<Parameters<typeof routeRequests>[0]["active"]>>;
  let deliverAtHead = (deliver: () => void) => deliver();
  const decisions: boolean[] = [];
  const receive = (message: WorkerToOwner) => {
    assert.ok("id" in message);
    const deliver = () => receiveRequestFrame(peer, message, status => status);
    if (message.kind === "manager-start-at-head") deliverAtHead(deliver);
    else deliver();
    return true;
  };
  const admissions = managerStartAdmissions(receive, version);
  const channel = {
    send(frame: object) {
      const message = frame as OwnerToWorker;
      if (message.kind === "manager-start-admission") {
        decisions.push(message.granted);
        admissions.receive(message);
        return true;
      }
      assert.ok(message.kind === "request");
      const { id, version } = message;
      dispatchRequest(worker, message, receive, () => receive({ kind: "request-settled", version, id }), admissions.request);
      return true;
    },
    close: admissions.close,
  };
  const peer = { version, pending: new Map(), channel } as Peer;
  let now = performance.now();
  const route = routeRequests({ active: () => peer, fenced: () => false, ready: () => true, retiring: new Set(), services, status: worker.status, monotonicNow: () => now });
  const replies: DaemonResponse[] = [];
  worker.start(() => false, async () => {});
  await bootEntered.promise;
  const start = (id = "start", disconnect?: WorkerConnection["disconnect"]) => route({ v: DAEMON_PROTOCOL_VERSION, id, op: "manager-start", space: "alpha" }, {
    async write(frame) { replies.push(frame); }, replyTask: noop, loginStarted: noop, loginFinished: noop, restartOwner: () => "", disconnect,
  });
  const answer: HostedManager = { space: "alpha", state: "answering", restarts: 0 };
  return { start, replies, counters, decisions, launches: () => launchedSpaces.length, launchedSpaces, boot, running, answer, worker, route,
    advanceClock(ms: number) { now += ms; },
    turnOff() { turnedOff = true; },
    atAdmission(deliver: typeof deliverAtHead) { deliverAtHead = deliver; }, async close() {
    boot.resolve(); running.resolve(answer);
    await worker.settled();
    await flush();
    await worker.close(() => false);
    await services.close();
  } };
}

let cellsRun = 0;

async function cell(runCell: (run: Awaited<ReturnType<typeof fixture>>) => Promise<void>, version = MANAGER_START_ADMISSION_PROTOCOL, mockTimeouts = true, waiting = false): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "manager-start-admission-"));
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  if (mockTimeouts) mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const run = await fixture(home, version, waiting);
    try { await runCell(run); cellsRun++; } finally { await run.close(); }
  } finally {
    if (mockTimeouts) mock.timers.reset();
    if (previousHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previousHome;
    rmSync(home, { recursive: true, force: true });
  }
}

await cell(async run => {
  run.start();
  await flush();
  // The monotonic deadline passed while the owner had not yet dispatched its timer.
  run.advanceClock(DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS);
  assert.equal(run.replies.length, 0);
  run.boot.resolve();
  run.running.resolve(run.answer);
  await flush();
  assert.deepEqual(run.decisions, [false], "admission at the elapsed deadline must be denied before the queue timer runs");
  assert.equal(run.launches(), 0);
  assert.equal(run.replies.length, 1);
  const reply = run.replies[0];
  assert.ok(reply && !reply.ok);
  assert.equal(reply.error.code, "MANAGER_START_NOT_ADMITTED");
});

assert.ok(DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS > 0);
assert.ok(DAEMON_MANAGER_START_REPLY_MARGIN_MS >= 10_000, "preserve at least ten seconds for IPC transit and reply");
assert.ok(DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS + DAEMON_WORKER_CALL_TIMEOUT_MS + DAEMON_MANAGER_START_REPLY_MARGIN_MS <= DAEMON_MANAGER_START_READ_TIMEOUT_MS,
  "the owner's queue and operation budgets must leave time for IPC transit and reply");

await cell(async run => {
  run.start();
  await flush();
  mock.timers.tick(100_000);
  assert.equal(run.replies.length, 0);
  assert.equal(run.launches(), 0);
  run.boot.resolve();
  await flush();
  assert.equal(run.launches(), 1);
  mock.timers.tick(DAEMON_WORKER_CALL_TIMEOUT_MS - 1);
  assert.equal(run.replies.length, 0);
  run.running.resolve(run.answer);
  await flush();
  assert.deepEqual(run.replies, [{ v: DAEMON_PROTOCOL_VERSION, id: "start", ok: true, result: run.answer }]);
});

await cell(async run => {
  run.start();
  await flush();
  run.boot.resolve();
  await flush();
  assert.equal(run.launches(), 1);
  mock.timers.tick(DAEMON_WORKER_CALL_TIMEOUT_MS);
  const reply = run.replies[0];
  assert.ok(reply && !reply.ok);
  assert.equal(reply.error.code, "OPERATION_UNKNOWN");
  assert.equal(reply.error.outcome, "unknown");
  run.running.resolve(run.answer);
  await flush();
  assert.equal(run.replies.length, 1);
});

for (const releaseBoot of [false, true]) {
  await cell(async run => {
    run.start();
    await flush();
    mock.timers.tick(DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS - 1);
    assert.equal(run.replies.length, 0);
    mock.timers.tick(1);
    assert.equal(run.launches(), 0);
    const reply = run.replies[0];
    assert.ok(reply && !reply.ok);
    assert.equal(reply.error.code, "MANAGER_START_NOT_ADMITTED");
    assert.equal(reply.error.outcome, "refused");
    assert.match(reply.error.message, /still starting up.*was not started/);
    if (!releaseBoot) {
      mock.timers.tick(DAEMON_WORKER_CALL_TIMEOUT_MS);
      assert.deepEqual(run.replies, [reply]);
      assert.equal(run.launches(), 0);
      return;
    }
    run.boot.resolve();
    await flush();
    assert.equal(run.launches(), 0);
    assert.equal(run.counters.requestsRefused, 1);
    assert.deepEqual(run.replies, [reply]);
    run.start("retry");
    await flush();
    assert.equal(run.launches(), 1);
    run.running.resolve(run.answer);
    await flush();
    assert.deepEqual(run.replies, [reply, { v: DAEMON_PROTOCOL_VERSION, id: "retry", ok: true, result: run.answer }]);
  });
}

for (const expiryFirst of [true, false]) {
  await cell(async run => {
    run.start();
    await flush();
    mock.timers.tick(DAEMON_MANAGER_START_QUEUE_TIMEOUT_MS - 1);
    assert.equal(run.replies.length, 0);
    run.atAdmission(deliver => {
      // Exercise both dispatch orders as the queue timer becomes due.
      if (expiryFirst) mock.timers.tick(1);
      deliver();
      if (!expiryFirst) mock.timers.tick(1);
    });
    run.boot.resolve();
    run.running.resolve(run.answer);
    await flush();

    assert.deepEqual(run.decisions, [!expiryFirst]);
    assert.equal(run.launches(), expiryFirst ? 0 : 1);
    assert.equal(run.replies.length, 1);
    const reply = run.replies[0];
    if (expiryFirst) {
      assert.ok(reply && !reply.ok);
      assert.equal(reply.error.code, "MANAGER_START_NOT_ADMITTED");
      assert.equal(run.counters.requestsRefused, 1);
    } else {
      assert.deepEqual(reply, { v: DAEMON_PROTOCOL_VERSION, id: "start", ok: true, result: run.answer });
      assert.equal(run.counters.requestsRefused, 0);
    }
  });
}

await cell(async run => {
  run.start();
  await flush();
  mock.timers.tick(DAEMON_WORKER_CALL_TIMEOUT_MS);
  const reply = run.replies[0];
  assert.ok(reply && !reply.ok);
  assert.equal(reply.error.code, "OPERATION_UNKNOWN");
  assert.equal(run.launches(), 0);
}, 1);

for (const disconnectFirst of [true, false]) await cell(async run => {
  const disconnected = new AbortController();
  let closed = false;
  run.start("start", { closed: () => closed, watch(callback) {
    disconnected.signal.addEventListener("abort", callback, { once: true });
    return () => disconnected.signal.removeEventListener("abort", callback);
  } });
  await flush();
  run.atAdmission(deliver => {
    // Let grant handling run before the close notification in both orders.
    if (disconnectFirst) closed = true;
    deliver();
    closed = true;
    disconnected.abort();
  });
  run.boot.resolve();
  run.running.resolve(run.answer);
  await flush();
  assert.deepEqual(run.decisions, [!disconnectFirst], "the grant records which side of disconnect won");
  assert.equal(run.launches(), disconnectFirst ? 0 : 1, "only a recorded grant can launch");
  if (disconnectFirst) assert.deepEqual(run.replies, [], "a withdrawn start writes no reply");
});

// The queue is still held by what else starts here, and the person asked for this one.
await cell(async run => {
  run.start();
  await flush();
  assert.deepEqual([run.decisions, run.launches()], [[true], 1], "a Manager that waits for its next try starts without waiting for the queue");
  run.running.resolve(run.answer);
  await flush();
  assert.deepEqual(run.replies, [{ v: DAEMON_PROTOCOL_VERSION, id: "start", ok: true, result: run.answer }]);
}, MANAGER_START_ADMISSION_PROTOCOL, true, true);

// Somebody turned the space off while the owner was asked about this start.
await cell(async run => {
  run.atAdmission(deliver => { run.turnOff(); deliver(); });
  run.start();
  await flush();
  assert.deepEqual([run.decisions, run.launches()], [[true], 0], "a start that was asked for before that starts nothing any more");
  assert.deepEqual(run.replies, [{ v: DAEMON_PROTOCOL_VERSION, id: "start", ok: true, result: { space: "alpha", state: "stopped", restarts: 0 } }]);
}, MANAGER_START_ADMISSION_PROTOCOL, true, true);

async function socketDisconnectCell(run: Awaited<ReturnType<typeof fixture>>, inProcess: boolean): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), "mq-"));
  const dir = join(home, "s");
  const paths = { dir, socket: join(dir, "daemon.sock"), lock: join(home, "daemon.lock"), state: home };
  const queued = { abandoned: pending<void>(), connected: pending<void>() };
  try {
    const daemon = await serveDaemon({ paths, sessionDir: home, version: "1.0.0", peerUid: () => process.getuid!(),
      async worker() {
        return { ...run.worker, start() {}, async close() {}, handle(request, connection) {
          if (inProcess) run.worker.handle(request, connection);
          else run.route(request, connection);
          if (request.op === "manager-start" && (request.id === "abandoned" || request.id === "connected")) queued[request.id].resolve();
        } };
      },
    });
    const abandoned = createConnection(paths.socket);
    const connected = createConnection(paths.socket);
    try {
      await Promise.all([once(abandoned, "connect"), once(connected, "connect")]);
      abandoned.write(encode({ v: DAEMON_PROTOCOL_VERSION, id: "abandoned", op: "manager-start", space: "alpha" }));
      await queued.abandoned.promise;
      const reply = readLine(connected, 5000);
      void reply.catch(() => {});
      connected.write(encode({ v: DAEMON_PROTOCOL_VERSION, id: "connected", op: "manager-start", space: "beta" }));
      await queued.connected.promise;
      assert.deepEqual(run.launchedSpaces, []);
      const closed = once(abandoned, "close");
      abandoned.resume();
      abandoned.end();
      await closed;
      run.boot.resolve();
      run.running.resolve(run.answer);
      assert.deepEqual(JSON.parse(await reply), { v: DAEMON_PROTOCOL_VERSION, id: "connected", ok: true, result: { ...run.answer, space: "beta" } },
        "the second client remains connected and gets its queued start");
      assert.deepEqual(run.launchedSpaces, ["beta"], inProcess
        ? "disconnecting before in-process admission must not launch that client's queued Manager start"
        : "disconnecting before admission must not launch that client's queued Manager start");
    } finally {
      abandoned.destroy();
      connected.destroy();
      run.boot.resolve();
      run.running.resolve(run.answer);
      await daemon.close();
    }
  } finally { rmSync(home, { recursive: true, force: true }); }
}

if (process.platform !== "win32") {
  for (const inProcess of [false, true]) {
    await cell(run => socketDisconnectCell(run, inProcess), MANAGER_START_ADMISSION_PROTOCOL, false);
  }
}

console.log("PASS Manager start admission and operation deadlines");
emitSentinel({ passed: cellsRun, failed: 0 });
