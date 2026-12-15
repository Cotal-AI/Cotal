/**
 * Access-reviewed cells for the ephemeral `boundary-pauser` profile against a real JWT-auth nats-server.
 *
 * Dynamically checks whether `"boundary-pauser"` is defined in `CREDENTIAL_LIFETIMES` so the red-first
 * test commit fails only on `boundary-pauser-profile-exists` and reports `NOT REACHED` (not `FAIL`)
 * for the four broker cells until the product commit lands.
 *
 * Fixed labels only: no private path, token, or raw message body is printed.
 * Run: pnpm smoke:boundary-pauser
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import { emitSentinel, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  CotalEndpoint,
  createSpaceAuth,
  DEV_OWNER,
  dlvDurable,
  dlvStream,
  dmDurable,
  dmStream,
  inspectCredHealth,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  permissionsFor,
  principalKey,
  provisionAgent,
  serverConfig,
  setupSpaceStreams,
  taskDurable,
  taskStream,
  type CotalMessage,
  type Delivery,
} from "../src/index.js";
import { pickFreePort } from "./_free-port.js";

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

const coreModule = (await import("../src/index.js")) as Record<string, unknown>;
const lifetimes = coreModule.CREDENTIAL_LIFETIMES as Record<string, unknown> | undefined;
const profileExists = Boolean(lifetimes && Object.prototype.hasOwnProperty.call(lifetimes, "boundary-pauser"));
check("boundary-pauser-profile-exists", profileExists, `present=${profileExists}`);

if (!profileExists) {
  for (const cell of [
    "pauser-denies-peer-successor-and-role",
    "pauser-denies-delete-and-msg-next",
    "abandon-clears-far-future-pause",
    "unpause-form-proven",
    "pauser-refuses-ttl-over-ten-minutes",
  ]) {
    notReached(cell, "boundary-pauser profile not yet implemented");
  }
  emitSentinel({ passed, failed });
  process.exitCode = 1;
} else {
  const PORT = await pickFreePort();
  const SERVERS = `nats://127.0.0.1:${PORT}`;
  const space = `bpauser-${randomUUID().slice(0, 8)}`;
  const auth = await createSpaceAuth(space);
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
  const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
  const releaseBroker = teardownOnSignal(srv, dir);

  const isAuthDenied = async (fn: () => Promise<unknown>): Promise<boolean> => {
    try {
      await fn();
      return false;
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return /permission|authorization|violation|503|timeout/i.test(text);
    }
  };

  let prov: CotalEndpoint | undefined;
  let peerEp: CotalEndpoint | undefined;
  let targetEp: CotalEndpoint | undefined;
  let pauserNc: NatsConnection | undefined;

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

    const targetId = newIdentity();
    const uidTarget = mintLifecycleUid();
    const uidSuccessor = mintLifecycleUid();
    const peerId = newIdentity();
    const uidPeer = mintLifecycleUid();

    const targetCreds = await provisionAgent(prov, auth, targetId, {
      subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: uidTarget,
    });
    await provisionAgent(prov, auth, targetId, {
      subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: uidSuccessor,
    });
    const peerCreds = await provisionAgent(prov, auth, peerId, {
      subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: uidPeer,
    });

    const dmTarget = dmDurable(DEV_OWNER, targetId.id, uidTarget);
    const dlvTarget = dlvDurable(DEV_OWNER, targetId.id, uidTarget);
    const dmPeer = dmDurable(DEV_OWNER, peerId.id, uidPeer);
    const dlvPeer = dlvDurable(DEV_OWNER, peerId.id, uidPeer);
    const dmSuccessor = dmDurable(DEV_OWNER, targetId.id, uidSuccessor);
    const dlvSuccessor = dlvDurable(DEV_OWNER, targetId.id, uidSuccessor);
    const roleDurable = taskDurable("worker");

    const capSeconds = 60;
    const pauserId = newIdentity();
    const mintProfile = mintCreds as unknown as (
      a: typeof auth,
      id: typeof pauserId,
      profile: string,
      opts: Record<string, unknown>,
    ) => Promise<string>;
    const pauserCreds = await mintProfile(auth, pauserId, "boundary-pauser", {
      boundaryTarget: { principal: targetId.id, lifecycleUid: uidTarget },
      expiresInSeconds: capSeconds,
    });

    const dpvPerms = permissionsFor("deprovisioner", space, { owner: DEV_OWNER, actor: pauserId.id, connId: pauserId.id }, {
      deprovisionTarget: { principal: targetId.id, lifecycleUid: uidTarget },
    }) as { pub?: { allow?: string[] } };
    const deprovisionerHasNoPause = !(dpvPerms.pub?.allow ?? []).some((s) => s.includes("CONSUMER.PAUSE"));

    pauserNc = await connect({
      servers: SERVERS,
      authenticator: credsAuthenticator(new TextEncoder().encode(pauserCreds)),
      inboxPrefix: `_INBOX_${pauserId.id}`,
      maxReconnectAttempts: 0,
    });
    const jsm = await jetstreamManager(pauserNc);

    // Cell 1: target DM/DLV allowed; peer, successor, and shared svc_<role> denied by broker; deprovisioner stays pause-free.
    const capAt = Date.now() + capSeconds * 1000;
    const boundedUntil = new Date(Math.min(Date.now() + 30_000, capAt));
    const dmPaused = await jsm.consumers.pause(DM, dmTarget, boundedUntil);
    console.log("boundary-hold: placed");
    const dlvPaused = await jsm.consumers.pause(DLV, dlvTarget, boundedUntil);
    const dmResumed = await jsm.consumers.resume(DM, dmTarget);
    const dlvResumed = await jsm.consumers.resume(DLV, dlvTarget);
    console.log("boundary-hold: lifted");
    const targetAllowed = dmPaused.paused === true && dlvPaused.paused === true && dmResumed.paused === false && dlvResumed.paused === false;

    const peerDenied =
      (await isAuthDenied(() => jsm.consumers.pause(DM, dmPeer, boundedUntil))) &&
      (await isAuthDenied(() => jsm.consumers.pause(DLV, dlvPeer, boundedUntil)));
    const successorDenied =
      (await isAuthDenied(() => jsm.consumers.pause(DM, dmSuccessor, boundedUntil))) &&
      (await isAuthDenied(() => jsm.consumers.pause(DLV, dlvSuccessor, boundedUntil)));
    const roleDenied = await isAuthDenied(() => jsm.consumers.pause(TASK, roleDurable, boundedUntil));
    check(
      "pauser-denies-peer-successor-and-role",
      targetAllowed && peerDenied && successorDenied && roleDenied && deprovisionerHasNoPause,
      `targetAllowed=${targetAllowed} peerDenied=${peerDenied} successorDenied=${successorDenied} roleDenied=${roleDenied} deprovPauseFree=${deprovisionerHasNoPause}`,
    );

    // Cell 2: broker denies DELETE and MSG.NEXT on target's own durables to boundary-pauser.
    const deleteDenied =
      (await isAuthDenied(() => jsm.consumers.delete(DM, dmTarget))) &&
      (await isAuthDenied(() => jsm.consumers.delete(DLV, dlvTarget)));
    const msgNextDenied =
      (await isAuthDenied(() => pauserNc!.request(`$JS.API.CONSUMER.MSG.NEXT.${DM}.${dmTarget}`, JSON.stringify({ batch: 1, no_wait: true }), { timeout: 1_500 }))) &&
      (await isAuthDenied(() => pauserNc!.request(`$JS.API.CONSUMER.MSG.NEXT.${DLV}.${dlvTarget}`, JSON.stringify({ batch: 1, no_wait: true }), { timeout: 1_500 })));
    const dmInfo = await jsm.consumers.info(DM, dmTarget);
    const dlvInfo = await jsm.consumers.info(DLV, dlvTarget);
    const durablesIntact = dmInfo.name === dmTarget && dlvInfo.name === dlvTarget;
    check(
      "pauser-denies-delete-and-msg-next",
      deleteDenied && msgNextDenied && durablesIntact,
      `deleteDenied=${deleteDenied} msgNextDenied=${msgNextDenied} durablesIntact=${durablesIntact}`,
    );

    // Cell 3: far-future pause is cleared explicitly on abandon, INFO reads paused false, and queued DM delivers once.
    const farFuture = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await jsm.consumers.pause(DM, dmTarget, farFuture);
    const infoPaused = await jsm.consumers.info(DM, dmTarget);
    peerEp = new CotalEndpoint({
      space, servers: SERVERS, creds: peerCreds, lifecycleUid: uidPeer,
      card: { id: peerId.id, name: "peer", kind: "agent" }, channels: ["general"], consume: false,
    });
    peerEp.on("error", () => {});
    await peerEp.start();
    const marker = `held-dm-${randomUUID().slice(0, 8)}`;
    await peerEp.unicast(principalKey(DEV_OWNER, targetId.id).key, marker);

    // Abandon explicitly unpauses despite the 24h pause_until.
    await jsm.consumers.resume(DM, dmTarget);
    console.log("boundary-hold: abandoned");
    const infoCleared = await jsm.consumers.info(DM, dmTarget);

    let delivered = 0;
    targetEp = new CotalEndpoint({
      space, servers: SERVERS, creds: targetCreds, lifecycleUid: uidTarget,
      card: { id: targetId.id, name: "target", kind: "agent" }, channels: ["general"],
    });
    targetEp.on("error", () => {});
    targetEp.on("message", (m: CotalMessage, d: Delivery) => {
      if (m.parts.some((p) => p.kind === "text" && p.text.includes(marker))) {
        delivered++;
        d.ack();
      }
    });
    await targetEp.start();
    for (let i = 0; i < 40 && delivered === 0; i++) await wait(100);
    await wait(250);
    check(
      "abandon-clears-far-future-pause",
      infoPaused.paused === true && infoCleared.paused !== true && delivered === 1,
      `pausedBefore=${infoPaused.paused === true} pausedAfter=${infoCleared.paused === true} delivered=${delivered}`,
    );

    // Cell 4: bounded pause_until = min(now + 30s, capAt) + explicit resume form + bounded JWT TTL.
    const pauseAt = new Date(Math.min(Date.now() + 30_000, Date.now() + capSeconds * 1000));
    const pRes = await jsm.consumers.pause(DM, dmTarget, pauseAt);
    const pInfo = await jsm.consumers.info(DM, dmTarget);
    const rRes = await jsm.consumers.resume(DM, dmTarget);
    const rInfo = await jsm.consumers.info(DM, dmTarget);
    const health = inspectCredHealth(pauserCreds);
    const ttlBounded = health.state === "healthy" && health.iat !== undefined && health.exp !== undefined && (health.exp - health.iat) <= capSeconds;
    check(
      "unpause-form-proven",
      pRes.paused === true && pInfo.paused === true && rRes.paused === false && rInfo.paused !== true && ttlBounded,
      `boundedPause=${pRes.paused === true && pInfo.paused === true} resumeCleared=${rRes.paused === false && rInfo.paused !== true} ttlBounded=${ttlBounded}`,
    );

    // Cell 5: mintCreds enforces a hard 600 s (10-minute) ceiling on boundary-pauser TTL and expiresAt.
    const overSecRejected = await mintProfile(auth, newIdentity(), "boundary-pauser", {
      boundaryTarget: { principal: targetId.id, lifecycleUid: uidTarget },
      expiresInSeconds: 601,
    }).then(() => false, () => true);
    const overAtRejected = await mintProfile(auth, newIdentity(), "boundary-pauser", {
      boundaryTarget: { principal: targetId.id, lifecycleUid: uidTarget },
      expiresAt: Math.floor(Date.now() / 1000) + 601,
    }).then(() => false, () => true);
    const atCapAllowed = await mintProfile(auth, newIdentity(), "boundary-pauser", {
      boundaryTarget: { principal: targetId.id, lifecycleUid: uidTarget },
      expiresInSeconds: 600,
    }).then(() => true, () => false);
    check(
      "pauser-refuses-ttl-over-ten-minutes",
      overSecRejected && overAtRejected && atCapAllowed,
      `overSecRejected=${overSecRejected} overAtRejected=${overAtRejected} atCapAllowed=${atCapAllowed}`,
    );
  } catch (error) {
    check("unexpected-error", false, error instanceof Error ? error.message : String(error));
  } finally {
    await targetEp?.stop().catch(() => {});
    await peerEp?.stop().catch(() => {});
    await prov?.stop().catch(() => {});
    await pauserNc?.drain().catch(() => {});
    await killAndAwaitExit(srv);
    releaseBroker();
    rmSync(dir, { recursive: true, force: true });
  }

  emitSentinel({ passed, failed });
  process.exitCode = failed === 0 ? 0 : 1;
}
