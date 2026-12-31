/**
 * Red-first broker cells for the legacy boundary-hold loop against a real JWT-auth nats-server
 * with a stand-in seat.
 *
 * Dynamically checks whether `createBoundaryHoldLoop` exists in `@cotal-ai/core`. Before the hold
 * loop lands, Cell 0 fails red and Cells 1–7 print `NOT REACHED` (never `FAIL`).
 *
 * Fixed labels only: no private path, token, or raw message body is printed.
 * Run: pnpm smoke:boundary-hold-loop
 */
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { emitSentinel, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  CotalEndpoint,
  createSpaceAuth,
  deprovisionAgent,
  DEV_OWNER,
  dlvDurable,
  dlvStream,
  dmDurable,
  dmStream,
  evictDeniedPrincipalWithCreds,
  fenceLifecycleAcl,
  isReachable,
  mintConnectionEvictorCreds,
  mintCreds,
  mintLifecycleUid,
  mintMembershipObserverCreds,
  newIdentity,
  principalKey,
  provisionAgent,
  serverConfig,
  setupSpaceStreams,
  taskDurable,
  taskStream,
  type CotalMessage,
  type Delivery,
  type SpaceAuth,
} from "@cotal-ai/core";

async function pickFreePort(): Promise<number> {
  return await new Promise<number>((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const addr = s.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

interface BoundaryHoldSeat {
  readonly name: string;
  readonly principal: string;
  readonly lifecycleUid: string;
  readonly role?: string;
}

interface BoundaryHoldResumeFailure {
  readonly stream: string;
  readonly durable: string;
  readonly reason: string;
}

interface BoundaryHoldReleaseResult {
  readonly ok: boolean;
  readonly failed: readonly BoundaryHoldResumeFailure[];
}

interface BoundaryHoldHandle {
  holdSeat(seat: BoundaryHoldSeat): Promise<{ paused: boolean; pauseUntilMs: number }>;
  liftAll(): Promise<BoundaryHoldReleaseResult>;
  abandon(): Promise<BoundaryHoldReleaseResult>;
  readonly capAtMs: number;
  readonly capReached: boolean;
  readonly heldSeats: ReadonlySet<string>;
  close(): Promise<void>;
}

type CreateBoundaryHoldLoop = (opts: {
  space: string;
  servers: string;
  auth: SpaceAuth;
  capMs: number;
  pauseSliceMs?: number;
  log?: (line: string) => void;
}) => BoundaryHoldHandle;

const FIXED_LOGS = [
  "boundary-hold: placed",
  "boundary-hold: lifted",
  "boundary-hold: cap-reached",
  "boundary-hold: abandoned",
] as const;

const ALL_ALLOWED_LOGS = [
  ...FIXED_LOGS,
  "boundary-hold: lift-failed",
  "boundary-hold: abandon-failed",
] as const;

const workspaceModule = (await import("../src/index.js")) as Record<string, unknown>;
const createBoundaryHoldLoop =
  typeof workspaceModule.createBoundaryHoldLoop === "function"
    ? (workspaceModule.createBoundaryHoldLoop as CreateBoundaryHoldLoop)
    : undefined;

if (process.argv.includes("--child-hold")) {
  const raw = process.env.COTAL_HOLD_CHILD_SPEC;
  if (!raw || !createBoundaryHoldLoop) process.exit(2);
  const spec = JSON.parse(raw) as {
    space: string;
    servers: string;
    auth: SpaceAuth;
    capMs: number;
    pauseSliceMs: number;
    seat: BoundaryHoldSeat;
  };
  const childLoop = createBoundaryHoldLoop({
    space: spec.space,
    servers: spec.servers,
    auth: spec.auth,
    capMs: spec.capMs,
    pauseSliceMs: spec.pauseSliceMs,
  });
  const res = await childLoop.holdSeat(spec.seat);
  if (!res.paused) process.exit(3);
  process.stdout.write("HELD\n");
  await new Promise<void>(() => {});
}

let passed = 0;
let failed = 0;
const check = (label: string, ok: boolean, detail?: string): void => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (ok) passed++;
  else failed++;
};
const notReached = (label: string, reason: string): void => {
  console.log(`NOT REACHED ${label} (${reason})`);
};
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));

check("boundary-hold-loop-exists", createBoundaryHoldLoop !== undefined, `present=${createBoundaryHoldLoop !== undefined}`);

if (!createBoundaryHoldLoop) {
  for (const cell of [
    "held-seat-dm-delivered-once-after-lift",
    "pause-until-bounded-and-never-role",
    "cap-lifts-all-holds-and-moves-nothing",
    "abandon-lifts-holds-immediately",
    "dead-coordinator-expiry-lifts-hold",
    "revoke-evict-despawn-and-stop-work-on-held-seat",
    "fixed-word-log-lines-only",
    "resume-failure-reports-durables-and-never-logs-lifted",
  ]) {
    notReached(cell, "boundary-hold loop not yet implemented");
  }
  emitSentinel({ passed, failed });
  process.exitCode = 1;
} else {
  const PORT = await pickFreePort();
  const SERVERS = `nats://127.0.0.1:${PORT}`;
  const space = `bhold-${randomUUID().slice(0, 8)}`;
  const auth = await createSpaceAuth(space);
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
  const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  const releaseBroker = teardownOnSignal(srv, dir);

  const logs: string[] = [];
  const log = (line: string): void => { logs.push(line); };

  let prov: CotalEndpoint | undefined;
  let provNc: NatsConnection | undefined;
  let peerEp: CotalEndpoint | undefined;
  let seatEp: CotalEndpoint | undefined;
  let seat2Ep: CotalEndpoint | undefined;
  let crashChild: ChildProcess | undefined;
  const openLoops: BoundaryHoldHandle[] = [];

  try {
    let up = false;
    for (let i = 0; i < 50; i++) {
      if (await isReachable(SERVERS)) { up = true; break; }
      await wait(200);
    }
    if (!up) throw new Error("auth nats-server did not come up");

    const DM = dmStream(space);
    const DLV = dlvStream(space);
    const TASK = taskStream(space);

    const provId = newIdentity();
    const provCreds = await mintCreds(auth, provId, "provisioner");
    await setupSpaceStreams({ servers: SERVERS, space, creds: provCreds });
    prov = new CotalEndpoint({
      space, servers: SERVERS, creds: provCreds,
      card: { id: provId.id, name: "prov", kind: "endpoint" },
      channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
    });
    prov.on("error", () => {});
    await prov.start();

    provNc = await connect({
      servers: SERVERS,
      authenticator: credsAuthenticator(new TextEncoder().encode(provCreds)),
      inboxPrefix: `_INBOX_${provId.id}`,
      maxReconnectAttempts: 0,
    });
    const jsm = await jetstreamManager(provNc);

    const peerId = newIdentity();
    const uidPeer = mintLifecycleUid();
    const peerCreds = await provisionAgent(prov, auth, peerId, {
      subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: uidPeer,
    });
    peerEp = new CotalEndpoint({
      space, servers: SERVERS, creds: peerCreds, lifecycleUid: uidPeer,
      card: { id: peerId.id, name: "peer", kind: "agent" }, channels: ["general"], consume: false,
    });
    peerEp.on("error", () => {});
    await peerEp.start();

    const seatId = newIdentity();
    const uidSeat = mintLifecycleUid();
    const seatCreds = await provisionAgent(prov, auth, seatId, {
      subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: uidSeat,
    });
    const seatSpec: BoundaryHoldSeat = { name: "standin", principal: seatId.id, lifecycleUid: uidSeat, role: "worker" };
    const dmSeat = dmDurable(DEV_OWNER, seatId.id, uidSeat);
    const dlvSeat = dlvDurable(DEV_OWNER, seatId.id, uidSeat);
    const roleDurable = taskDurable("worker");

    const received: Array<{ text: string; redelivery: boolean }> = [];
    const openSeat = async (creds: string, id: string, uid: string, name: string): Promise<CotalEndpoint> => {
      const ep = new CotalEndpoint({
        space, servers: SERVERS, creds, lifecycleUid: uid,
        card: { id, name, kind: "agent" }, channels: ["general"],
      });
      ep.on("error", () => {});
      ep.on("message", (m: CotalMessage, d: Delivery) => {
        const redelivery = (d.redelivery?.deliveryCount ?? 1) > 1;
        for (const p of m.parts) if (p.kind === "text") received.push({ text: p.text, redelivery });
        d.ack();
      });
      await ep.start();
      return ep;
    };
    const countMarker = (marker: string): number => received.filter((r) => r.text.includes(marker)).length;
    const countRedeliveries = (marker: string): number => received.filter((r) => r.text.includes(marker) && r.redelivery).length;
    seatEp = await openSeat(seatCreds, seatId.id, uidSeat, "standin");

    const brokerVersion = provNc.info?.version ?? "unknown";
    const seatPrincipal = principalKey(DEV_OWNER, seatId.id).key;
    // Cell 1: held seat's queued DM is delivered once after the lift with zero redeliveries.
    const loop1 = createBoundaryHoldLoop({ space, servers: SERVERS, auth, capMs: 60_000, log });
    openLoops.push(loop1);
    await loop1.holdSeat(seatSpec);
    const dm1 = `dm-lift-${randomUUID().slice(0, 8)}`;
    await peerEp.unicast(seatPrincipal, dm1);
    await wait(400);
    const deliveredWhileHeld = countMarker(dm1);
    const liftStartedAt = Date.now();
    await loop1.liftAll();
    const liftMs = Date.now() - liftStartedAt;
    await loop1.close();
    for (let i = 0; i < 40 && countMarker(dm1) === 0; i++) await wait(100);
    await wait(250);
    const afterLift = countMarker(dm1);
    const dm1Redeliveries = countRedeliveries(dm1);
    check(
      "held-seat-dm-delivered-once-after-lift",
      deliveredWhileHeld === 0 && afterLift === 1 && dm1Redeliveries === 0,
      `brokerVersion=${brokerVersion} whileHeld=${deliveredWhileHeld} afterLift=${afterLift} redeliveries=${dm1Redeliveries} liftMs=${liftMs}`,
    );

    // Cell 2: pause_until is min(now + 30s, capAt) and never later; svc_<role> is never paused.
    const loop2a = createBoundaryHoldLoop({ space, servers: SERVERS, auth, capMs: 90_000, log });
    openLoops.push(loop2a);
    const before2a = Date.now();
    const res2a = await loop2a.holdSeat(seatSpec);
    const bounded30s = res2a.paused && res2a.pauseUntilMs <= before2a + 30_500 && res2a.pauseUntilMs <= loop2a.capAtMs;
    const roleInfo = await jsm.consumers.info(TASK, roleDurable);
    await loop2a.liftAll();
    await loop2a.close();

    const loop2b = createBoundaryHoldLoop({ space, servers: SERVERS, auth, capMs: 5_000, log });
    openLoops.push(loop2b);
    const res2b = await loop2b.holdSeat(seatSpec);
    const boundedCap = res2b.paused && res2b.pauseUntilMs <= loop2b.capAtMs + 50;
    await loop2b.liftAll();
    await loop2b.close();
    check(
      "pause-until-bounded-and-never-role",
      bounded30s && boundedCap && roleInfo.paused !== true,
      `bounded30s=${bounded30s} boundedCap=${boundedCap} rolePaused=${roleInfo.paused === true}`,
    );

    // Cell 3: at the cap every hold lifts and nothing moves.
    const loop3 = createBoundaryHoldLoop({ space, servers: SERVERS, auth, capMs: 800, log });
    openLoops.push(loop3);
    await loop3.holdSeat(seatSpec);
    const dm3 = `dm-cap-${randomUUID().slice(0, 8)}`;
    await peerEp.unicast(seatPrincipal, dm3);
    await wait(1_400);
    const dmInfo3 = await jsm.consumers.info(DM, dmSeat);
    const dlvInfo3 = await jsm.consumers.info(DLV, dlvSeat);
    for (let i = 0; i < 40 && countMarker(dm3) === 0; i++) await wait(100);
    await loop3.close();
    check(
      "cap-lifts-all-holds-and-moves-nothing",
      loop3.capReached && dmInfo3.paused !== true && dlvInfo3.paused !== true && countMarker(dm3) === 1,
      `capReached=${loop3.capReached} dmPaused=${dmInfo3.paused === true} dlvPaused=${dlvInfo3.paused === true} delivered=${countMarker(dm3)}`,
    );

    // Cell 4: abandon lifts holds immediately.
    const loop4 = createBoundaryHoldLoop({ space, servers: SERVERS, auth, capMs: 60_000, log });
    openLoops.push(loop4);
    await loop4.holdSeat(seatSpec);
    await loop4.abandon();
    const dmInfo4 = await jsm.consumers.info(DM, dmSeat);
    const dlvInfo4 = await jsm.consumers.info(DLV, dlvSeat);
    await loop4.close();
    check(
      "abandon-lifts-holds-immediately",
      dmInfo4.paused !== true && dlvInfo4.paused !== true,
      `dmPaused=${dmInfo4.paused === true} dlvPaused=${dlvInfo4.paused === true}`,
    );

    // Cell 5: a coordinator process that dies leaves a pause the broker lifts by expiry.
    const selfPath = fileURLToPath(import.meta.url);
    const childEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const k of Object.keys(childEnv)) if (k.startsWith("COTAL_")) delete childEnv[k];
    childEnv.COTAL_HOLD_CHILD_SPEC = JSON.stringify({
      space,
      servers: SERVERS,
      auth,
      capMs: 1_500,
      pauseSliceMs: 1_500,
      seat: seatSpec,
    });
    crashChild = spawn(process.execPath, [...process.execArgv, selfPath, "--child-hold"], {
      env: childEnv,
      stdio: ["ignore", "pipe", "ignore"],
    });
    await new Promise<void>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("crash child did not emit HELD")), 15_000);
      crashChild!.stdout!.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("HELD")) { clearTimeout(timer); resolve(); }
      });
      crashChild!.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`crash child exited early with code ${code ?? "null"}`));
      });
    });
    const dm5 = `dm-crash-${randomUUID().slice(0, 8)}`;
    await peerEp.unicast(seatPrincipal, dm5);
    const infoDuringCrash = await jsm.consumers.info(DM, dmSeat);
    await killAndAwaitExit(crashChild);
    crashChild = undefined;
    await wait(2_200);
    const infoAfterExpiry = await jsm.consumers.info(DM, dmSeat);
    for (let i = 0; i < 40 && countMarker(dm5) === 0; i++) await wait(100);
    check(
      "dead-coordinator-expiry-lifts-hold",
      infoDuringCrash.paused === true && infoAfterExpiry.paused !== true && countMarker(dm5) === 1,
      `pausedAtCrash=${infoDuringCrash.paused === true} pausedAfterExpiry=${infoAfterExpiry.paused === true} delivered=${countMarker(dm5)}`,
    );

    // Cell 6: revoke, evict, despawn, and owner's stop each work on a held seat; missing consumer on lift is benign.
    const seat2Id = newIdentity();
    const uidSeat2 = mintLifecycleUid();
    const seat2Creds = await provisionAgent(prov, auth, seat2Id, {
      subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: uidSeat2,
    });
    const dmSeat2 = dmDurable(DEV_OWNER, seat2Id.id, uidSeat2);
    const dlvSeat2 = dlvDurable(DEV_OWNER, seat2Id.id, uidSeat2);
    seat2Ep = await openSeat(seat2Creds, seat2Id.id, uidSeat2, "standin2");
    const loop6 = createBoundaryHoldLoop({ space, servers: SERVERS, auth, capMs: 60_000, log });
    openLoops.push(loop6);
    await loop6.holdSeat({ name: "standin2", principal: seat2Id.id, lifecycleUid: uidSeat2, role: "worker" });

    const dpvCreds = await mintCreds(auth, newIdentity(), "deprovisioner", {
      deprovisionTarget: { principal: seat2Id.id, lifecycleUid: uidSeat2, memberChannels: ["general"] },
    });
    let revokeOk = false;
    try {
      await fenceLifecycleAcl({ servers: SERVERS, space, targetId: seat2Id.id, lifecycleUid: uidSeat2, creds: dpvCreds });
      revokeOk = true;
    } catch { revokeOk = false; }

    let evictOk = false;
    try {
      const evictRes = await evictDeniedPrincipalWithCreds({
        servers: SERVERS,
        tls: false,
        observerCreds: await mintMembershipObserverCreds(auth, newIdentity()),
        evictorCreds: await mintConnectionEvictorCreds(auth, newIdentity()),
        accountId: auth.account.pub,
        principal: principalKey(DEV_OWNER, seat2Id.id).key,
      });
      evictOk = evictRes.kicked >= 1;
    } catch { evictOk = false; }

    let ownerStopOk = false;
    try {
      await seat2Ep.stop();
      seat2Ep = undefined;
      ownerStopOk = true;
    } catch { ownerStopOk = false; }

    let despawnOk = false;
    try {
      await deprovisionAgent({ servers: SERVERS, space, targetId: seat2Id.id, lifecycleUid: uidSeat2, memberChannels: ["general"], creds: dpvCreds });
      const dmGone = await jsm.consumers.info(DM, dmSeat2).then(() => false, () => true);
      const dlvGone = await jsm.consumers.info(DLV, dlvSeat2).then(() => false, () => true);
      despawnOk = dmGone && dlvGone;
    } catch { despawnOk = false; }
    const missingLiftRes = await loop6.liftAll();
    await loop6.close();

    check(
      "revoke-evict-despawn-and-stop-work-on-held-seat",
      revokeOk && evictOk && ownerStopOk && despawnOk && missingLiftRes.ok && missingLiftRes.failed.length === 0,
      `revoke=${revokeOk} evict=${evictOk} ownerStop=${ownerStopOk} despawn=${despawnOk} missingLiftOk=${missingLiftRes.ok}`,
    );

    // Cell 7: all four fixed-word log lines emitted with zero leaked values.
    const allFixedPresent = FIXED_LOGS.every((line) => logs.includes(line));
    const fixedOnly = logs.every((line) => (ALL_ALLOWED_LOGS as readonly string[]).includes(line));
    check(
      "fixed-word-log-lines-only",
      allFixedPresent && fixedOnly,
      `allPresent=${allFixedPresent} fixedOnly=${fixedOnly} count=${logs.length}`,
    );

    // Cell 8: non-ConsumerNotFound resume failure reports failing durables and never logs lifted.
    const port8 = await pickFreePort();
    const servers8 = `nats://127.0.0.1:${port8}`;
    const space8 = `bholdfail-${randomUUID().slice(0, 8)}`;
    const auth8 = await createSpaceAuth(space8);
    const dir8 = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
    writeFileSync(join(dir8, "server.conf"), serverConfig(auth8, [auth8], { transport: { kind: "plaintext" }, port: port8, storeDir: join(dir8, "js") }));
    const srv8 = spawn("nats-server", ["-c", join(dir8, "server.conf")], { stdio: "ignore" });
    const releaseBroker8 = teardownOnSignal(srv8, dir8);
    let prov8: CotalEndpoint | undefined;
    let provNc8: NatsConnection | undefined;
    try {
      let up8 = false;
      for (let i = 0; i < 50; i++) {
        if (await isReachable(servers8)) { up8 = true; break; }
        await wait(200);
      }
      if (!up8) throw new Error("cell-8 nats-server did not come up");
      const provId8 = newIdentity();
      const provCreds8 = await mintCreds(auth8, provId8, "provisioner");
      await setupSpaceStreams({ servers: servers8, space: space8, creds: provCreds8 });
      provNc8 = await connect({
        servers: servers8,
        authenticator: credsAuthenticator(new TextEncoder().encode(provCreds8)),
        inboxPrefix: `_INBOX_${provId8.id}`,
        maxReconnectAttempts: 0,
      });
      prov8 = new CotalEndpoint({
        space: space8, servers: servers8, creds: provCreds8,
        card: { id: provId8.id, name: "prov8", kind: "endpoint" },
        channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
      });
      prov8.on("error", () => {});
      await prov8.start();
      const seat8Id = newIdentity();
      const uid8 = mintLifecycleUid();
      await provisionAgent(prov8, auth8, seat8Id, {
        subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: uid8,
      });
      const dm8 = dmDurable(DEV_OWNER, seat8Id.id, uid8);
      const dlv8 = dlvDurable(DEV_OWNER, seat8Id.id, uid8);
      const logs8: string[] = [];
      const loop8 = createBoundaryHoldLoop({ space: space8, servers: servers8, auth: auth8, capMs: 60_000, log: (l) => logs8.push(l) });
      const hold8 = await loop8.holdSeat({ name: "standin8", principal: seat8Id.id, lifecycleUid: uid8, role: "worker" });
      await prov8.stop();
      prov8 = undefined;
      await provNc8.drain();
      provNc8 = undefined;
      await killAndAwaitExit(srv8);
      const failRes = await loop8.liftAll();
      await loop8.close();
      const namesDm = failRes.failed.some((f) => f.durable === dm8);
      const namesDlv = failRes.failed.some((f) => f.durable === dlv8);
      const loggedLifted = logs8.includes("boundary-hold: lifted");
      const loggedFailed = logs8.includes("boundary-hold: lift-failed");
      check(
        "resume-failure-reports-durables-and-never-logs-lifted",
        hold8.paused && !failRes.ok && namesDm && namesDlv && !loggedLifted && loggedFailed,
        `held=${hold8.paused} ok=${failRes.ok} namesDm=${namesDm} namesDlv=${namesDlv} loggedLifted=${loggedLifted} loggedFailed=${loggedFailed}`,
      );
    } finally {
      await prov8?.stop().catch(() => {});
      await provNc8?.drain().catch(() => {});
      await killAndAwaitExit(srv8);
      releaseBroker8();
      rmSync(dir8, { recursive: true, force: true });
    }
  } catch (error) {
    check("unexpected-error", false, error instanceof Error ? error.message : String(error));
  } finally {
    if (crashChild) await killAndAwaitExit(crashChild).catch(() => {});
    for (const loop of openLoops) await loop.close().catch(() => {});
    await seat2Ep?.stop().catch(() => {});
    await seatEp?.stop().catch(() => {});
    await peerEp?.stop().catch(() => {});
    await prov?.stop().catch(() => {});
    await provNc?.drain().catch(() => {});
    await killAndAwaitExit(srv);
    releaseBroker();
    rmSync(dir, { recursive: true, force: true });
  }

  emitSentinel({ passed, failed });
  process.exitCode = failed === 0 ? 0 : 1;
}
