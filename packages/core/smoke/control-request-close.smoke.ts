/** Real named-reply requests settle on clean stop and can finish on their original connection before
 *  a voluntary rebuild. Preserve NoResponders and timeout classification and release completed
 *  waiters. Run: pnpm smoke:control-request-close */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { createServer, connect as tcpConnect, type Socket } from "node:net";
import { connect, ClosedConnectionError, NoRespondersError, RequestError, TimeoutError, type Msg, type NatsConnection, type Subscription } from "@nats-io/transport-node";
import { awaitBrokerReady, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { CotalEndpoint, newIdentity, setupSpaceStreams, isReachable, controlServiceSubject, livenessSubject, DEV_OWNER, CONTROL_DELIVERY, CONTROL_DELIVERY_ADMIN } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";

async function within<T>(promise: Promise<T>, ms = 7_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([promise, new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error("request did not settle within the test budget")), ms);
    })]);
  } finally { clearTimeout(timer!); }
}
type Outcome = { kind: "reply"; value: unknown } | { kind: "error"; error: unknown };
const outcome = (p: Promise<unknown>): Promise<Outcome> => p.then(
  (value) => ({ kind: "reply", value }), (error: unknown) => ({ kind: "error", error }),
);
let pass = 0;
const check = (name: string, condition: boolean) => { assert.ok(condition, name); pass++; console.log(`  ✓ ${name}`); };
const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", dir], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
const space = "control-request-close";

async function runRetirementCases(observer: NatsConnection): Promise<void> {
  const sockets = new Set<Socket>();
  let upstream: Socket | undefined;
  const relay = createServer((client) => {
    const peer = tcpConnect(port, "127.0.0.1");
    upstream = peer;
    sockets.add(client).add(peer);
    client.on("error", () => peer.destroy()).on("close", () => { sockets.delete(client); peer.destroy(); });
    peer.on("error", () => client.destroy()).on("close", () => { sockets.delete(peer); client.destroy(); });
    client.pipe(peer);
    peer.pipe(client);
  }).listen(0, "127.0.0.1");
  await once(relay, "listening");
  const address = relay.address();
  assert.ok(address && typeof address !== "string");
  const id = newIdentity().id;
  let native!: NatsConnection;
  const ep = new CotalEndpoint({ space, servers: `nats://127.0.0.1:${address.port}`, card: { id, name: "retirement", kind: "endpoint" },
    channels: ["general"], consume: true, registerPresence: false, watchPresence: false, onConnection: (nc) => { native = nc; } });
  ep.on("error", () => {});
  const sub = observer.subscribe(controlServiceSubject(space, "held", DEV_OWNER, id));
  const requests = sub[Symbol.asyncIterator]();
  const held = async () => {
    const result = outcome(ep.requestControl("held", { op: "held" }, 12_000));
    const next = await within(requests.next());
    assert.equal(next.done, false);
    return { result, message: next.value as Msg };
  };
  try {
    await ep.start();
    await ep.multicast("before retirement", { channel: "general" });
    const original = await held();
    const old = native;
    const rebuilding = ep.reconnect();
    assert.equal(old.isClosed(), false, "the old socket is still awaiting the reply");
    const attempts = [() => old.publish("unused"), () => old.subscribe("unused").unsubscribe()];
    const nativeResults = attempts.map((operation) => {
      try {
        operation();
        return false;
      } catch (error) { return error instanceof ClosedConnectionError; }
    });
    const nativeRequest = outcome(old.request("$JS.API.CONSUMER.INFO.unused.unused", undefined, { timeout: 250 }));
    const fresh = Promise.allSettled([
      ep.multicast("not on the old connection", { channel: "general" }), ep.joinChannel("another"), ep.describeService("absent", { deadlineMs: 400 }),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));
    original.message.respond(JSON.stringify({ ok: true }));
    assert.deepEqual(await within(original.result), { kind: "reply", value: { ok: true } });
    await within(rebuilding);
    const nativeResult = await within(nativeRequest);
    check("retiring native handles cannot publish, subscribe or request", nativeResults.every(Boolean) && nativeResult.kind === "error" && nativeResult.error instanceof ClosedConnectionError);
    const settledFresh = await within(fresh);
    const refused = settledFresh.every((result) => result.status === "rejected" && String(result.reason).includes("reconnecting"));
    console.log(`retiring endpoint refusals: ${settledFresh.map((r) => r.status === "rejected" ? String(r.reason) : r.status).join(" | ")}`);

    const dropped = await held();
    const dropNc = native;
    const dropSocket = upstream!;
    const statuses = dropNc.status();
    let redials = 0;
    const observeStatus = (async () => { for await (const event of statuses) if (event.type === "reconnecting" || event.type === "reconnect") redials++; })();
    const recovering = ep.reconnect();
    dropSocket.destroy();
    const droppedPromptly = await within(dropNc.closed(), 2_000).then(() => true, () => false);
    await within(recovering);
    await observeStatus;
    console.log(`retiring socket drop: promptly closed=${droppedPromptly}, redials=${redials}`);
    check("socket loss settles the pending named request", (await within(dropped.result)).kind === "error");

    const stopping = await held();
    const stoppingNc = native;
    const reconnecting = ep.reconnect();
    await within(Promise.all([reconnecting, ep.stop()]), 2_000);
    check("stop interrupts the reply wait without binding a successor", native === stoppingNc && stoppingNc.isClosed() && (await within(stopping.result)).kind === "error");
    check("a retiring transport closes on socket loss without redialing", droppedPromptly && redials === 0 && dropNc.isClosed());
    check("retiring endpoint refuses a fresh publish, join and describe", refused);
  } finally {
    sub.unsubscribe();
    await ep.stop();
    relay.close();
    for (const socket of sockets) socket.destroy();
  }
}
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await setupSpaceStreams({ servers, space });
  const observer = await connect({ servers });
  try {
    check("fixture reached its own broker", observer.info?.port === port);
    for (const kind of ["control", "delivery", "admin", "liveness"] as const) {
      const identity = newIdentity();
      const ep = new CotalEndpoint({ space, servers, card: { id: identity.id, name: kind, kind: "endpoint" }, channels: [], consume: false, registerPresence: false, watchPresence: false });
      ep.on("error", () => {});
      const pending = () => (ep as unknown as { conn: { requestsAwaitingReply: Map<unknown, ReadonlyMap<unknown, unknown>> } }).conn.requestsAwaitingReply;
      const waiterCount = () => [...pending().values()].reduce((n, set) => n + set.size, 0);
      const subject = kind === "liveness" ? livenessSubject(space, "manager", DEV_OWNER, identity.id)
        : controlServiceSubject(space, kind === "control" ? "probe" : kind === "admin" ? CONTROL_DELIVERY_ADMIN : CONTROL_DELIVERY, DEV_OWNER, identity.id);
      const call = (ms = 5_000): Promise<unknown> => kind === "control" ? ep.requestControl("probe", { op: "probe" }, ms)
        : kind === "delivery" ? ep.readHistory("general")
        : kind === "admin" ? ep.requestDeliveryAdmin("probe", {}, ms)
        : ep.probeLiveness("manager", ms);
      const reply = kind === "liveness" ? { plane: "manager", responder: "bound" }
        : kind === "delivery" ? { ok: true, data: { items: [], complete: true } } : { ok: true };
      const expected = kind === "delivery" ? { items: [], complete: true } : reply;
      let answering = true;
      let received: ((message: Msg) => void) | undefined;
      const replySubjects = new Set<string>();
      let bounded = true;
      let sub: Subscription | undefined;
      const subscribe = () => observer.subscribe(subject, { callback: (error, message) => {
        if (error) throw error;
        assert.ok(message.reply, "native request carries a reply subject");
        bounded &&= message.reply.startsWith(`${subject}.reply.`) && !replySubjects.has(message.reply);
        replySubjects.add(message.reply);
        received?.(message);
        if (answering) message.respond(JSON.stringify(reply));
      } });
      const inFlight = async () => {
        const arrived = new Promise<Msg>((resolve) => { received = resolve; });
        const result = outcome(call(10_000));
        const message = await within(arrived);
        received = undefined;
        return { result, message };
      };
      const closedAsExpected = (result: Outcome) => kind === "liveness"
        ? result.kind === "reply" && JSON.stringify(result.value) === JSON.stringify({ plane: "manager", responder: "unknown" })
        : result.kind === "error" && result.error instanceof ClosedConnectionError;
      try {
        await ep.start();
        sub = subscribe();
        await observer.flush();
        for (let i = 0; i < 8; i++) assert.deepEqual(await within(call()), expected);
        check(`${kind}: eight normal native replies retain their payloads`, replySubjects.size === 8);
        check(`${kind}: named replies stay unique under the caller request subject`, bounded);
        check(`${kind}: completed requests leave no waiters and one connection entry`, waiterCount() === 0 && pending().size === 1);

        sub.unsubscribe();
        await observer.flush();
        const absent = await within(outcome(call()));
        check(`${kind}: no-responder classification survives`, kind === "liveness"
          ? absent.kind === "reply" && JSON.stringify(absent.value) === JSON.stringify({ plane: "manager", responder: "unbound" })
          : absent.kind === "error" && (absent.error instanceof NoRespondersError || absent.error instanceof RequestError && absent.error.cause instanceof NoRespondersError));
        check(`${kind}: no-responder completion releases its waiter`, waiterCount() === 0);

        answering = false;
        sub = subscribe();
        await observer.flush();
        const timeout = await within(outcome(call(150)));
        check(`${kind}: unanswered request keeps native timeout classification`, kind === "liveness"
          ? timeout.kind === "reply" && JSON.stringify(timeout.value) === JSON.stringify({ plane: "manager", responder: "unknown" })
          : timeout.kind === "error" && timeout.error instanceof TimeoutError);
        check(`${kind}: timeout completion releases its waiter`, waiterCount() === 0);

        const replacing = await inFlight();
        check(`${kind}: the request really reached its responder before replacement`, waiterCount() === 1);
        const countBefore = replySubjects.size;
        const rebuilding = ep.reconnect();
        await within(observer.flush());
        replacing.message.respond(JSON.stringify(reply));
        const replacementReply = await within(replacing.result, 4_000);
        await within(rebuilding, 15_000);
        assert.deepEqual(replacementReply, { kind: "reply", value: expected });
        check(`${kind}: original reply arrives once during rebuild`, replySubjects.size === countBefore);
        answering = true;
        assert.deepEqual(await within(call()), expected);
        check(`${kind}: a new request uses the replacement connection successfully`, waiterCount() === 0 && pending().size === 1);

        answering = false;
        const unanswered = await inFlight();
        const started = performance.now();
        const boundedRebuild = ep.reconnect();
        const unsent = await within(outcome(call()), 1_000);
        check(`${kind}: a new request is refused while the old connection retires`, unsent.kind === "error" && String(unsent.error).includes("reconnecting"));
        await within(boundedRebuild, 8_000);
        check(`${kind}: an unanswered request was given a bounded five-second grace`, performance.now() - started >= 4_750);
        const expired = await within(unanswered.result, 1_000);
        check(`${kind}: the unanswered request settles without a reply`, closedAsExpected(expired) ||
          (kind === "delivery" && expired.kind === "error" && expired.error instanceof TimeoutError));
        const stopping = await inFlight();
        const concurrent = await inFlight();
        check(`${kind}: concurrent requests share the connection entry`, waiterCount() === 2 && pending().size === 1);
        await within(ep.stop(), 10_000);
        const stopped = await within(Promise.all([stopping.result, concurrent.result]), 1_000);
        check(`${kind}: clean endpoint stop settles both pending requests`, stopped.every(closedAsExpected));
        check(`${kind}: closed connections retain no waiter entries`, pending().size === 0);
      } finally {
        sub?.unsubscribe();
        await ep.stop();
      }
    }
    await runRetirementCases(observer);
  } finally { await observer.close(); }
} finally {
  await killAndAwaitExit(broker);
  rmSync(dir, { recursive: true, force: true });
  release();
}
console.log(`CONTROL REQUEST CLOSE SMOKE: ${pass} passed`);
