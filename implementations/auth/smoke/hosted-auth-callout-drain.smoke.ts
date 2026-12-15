import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { connect, type ConnectionOptions } from "@nats-io/transport-node";
import { epAuthBucket, mintCreds, mintLifecycleUid, newIdentity, setupSpaceStreams, standaloneConnectOpts } from "@cotal-ai/core";
import { emitSentinel, withDeadline } from "@cotal-ai/smoke-kit";
import { deriveOwnerToken, grantManagedActor, newActorToken, startAuthService } from "../src/index.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";

const fx = await startHostedAuthFixture("callout-drain", 1);
const a = fx.accounts[0];
let service: Awaited<ReturnType<typeof startAuthService>> | undefined;
let restore = () => {};
try {
  const creds = await mintCreds(a.auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers: fx.servers, space: a.space, creds });
  const owner = deriveOwnerToken("s".repeat(32), "test|owner");
  const actor = "worker";
  const { actorToken, tokenHash } = newActorToken();
  grantManagedActor(a.stateDir, { owner, actor, tokenHash, lifecycleUid: mintLifecycleUid(), custody: { kind: "foreground" }, scope: [], allowSubscribe: [], allowPublish: [] });
  service = await startAuthService({ context: { accountPublicKey: a.accountPublicKey, lifecycleUid: "fixture-primary" }, space: a.space,
    servers: fx.servers, store: a.store, storeIdentity: a.store.identity, stateDir: a.stateDir });
  const exchange = await fetch(`${service.url}/exchange`, {
    method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${service.cap}` },
    body: JSON.stringify({ owner, actor, actorToken }), signal: AbortSignal.timeout(3_000),
  });
  assert.equal(exchange.status, 200);
  const { token } = await exchange.json() as { token: string };
  assert.ok(token);
  const dial = () => connect({ servers: fx.servers, reconnect: false, timeout: 3500,
    ...(standaloneConnectOpts({ bearer: token, sentinelCreds: a.sentinelCreds, tls: false }) as Partial<ConnectionOptions>) });
  const control = await dial();
  const proto = Object.getPrototypeOf(control) as typeof control;
  await control.close();
  const request = proto.request;
  let signalEntered!: () => void;
  const entered = new Promise<void>(r => { signalEntered = r; });
  let release!: () => void;
  const held = new Promise<void>(r => { release = r; });
  const prefix = `$KV.${epAuthBucket(a.space)}.natkey.`;
  let count = 0;
  restore = () => { proto.request = request; release(); };
  proto.request = function (...args: Parameters<typeof request>) {
    if (!args[0].startsWith(prefix)) return request.apply(this, args);
    count++;
    signalEntered();
    return held.then(() => request.apply(this, args));
  };
  const result = dial().then(async nc => { await nc.close(); return "connected"; }, e => `failed: ${(e as Error).message}`);
  await withDeadline(entered, 1_000, "the real auth request did not reach its issuance write");
  let finished = false;
  const closing = service.close().then(() => { finished = true; });
  try {
    await withDeadline((async () => {
      for (;;) {
        if (!(await fetch(`${service!.url}/health`, { signal: AbortSignal.timeout(100) }).catch(() => undefined))) return;
        await delay(10);
      }
    })(), 400, "the auth HTTP listener did not stop admitting");
    await Promise.race([closing, delay(150)]);
    console.log(`http withdrawn; primary close finished while issuance held: ${finished}`);
  } finally { restore(); }
  assert.equal(await result, "connected", "accepted broker connect must get its original reply during graceful close");
  await closing;
  assert.equal(count, 1, "the held broker connect has one issuance attempt");
  emitSentinel({ passed: 1, failed: 0 });
} finally {
  restore();
  try { await service?.close(); } finally { await fx.close(); }
}
