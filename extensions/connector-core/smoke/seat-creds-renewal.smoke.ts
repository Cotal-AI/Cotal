/**
 * Managed-seat credential renewal: configFromEnv must preserve the credential FILE as a source,
 * not freeze its contents at boot. A re-signed same-identity file must carry a live MeshAgent past
 * the first JWT's expiry, and the real cotal_reconnect tool must rebuild on the replacement.
 *
 * Run: pnpm smoke:seat-creds-renewal
 */
import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  CotalEndpoint,
  channelBucket,
  type CotalMessage,
  type Delivery,
  createSpaceAuth,
  credsClaims,
  dlvDurable,
  dlvStream,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  provisionAgent,
  serverConfig,
  setupSpaceStreams,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, teardownOnSignal, createSuite } from "@cotal-ai/smoke-kit";
import type { NatsConnection } from "@nats-io/transport-node";
import { configFromEnv } from "../src/config.js";
import { MeshAgent } from "../src/agent.js";
import { cotalToolSpecs } from "../src/tool-specs.js";
import { pickFreePort } from "./_free-port.js";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (condition: () => boolean, timeoutMs = 10_000): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (!condition() && Date.now() < deadline) await wait(50);
  return condition();
};
const awaitExit = (proc: ReturnType<typeof spawn>, timeoutMs = 3_000): Promise<void> =>
  new Promise((resolve) => {
    if (proc.exitCode !== null || proc.signalCode !== null) return resolve();
    proc.once("exit", () => resolve());
    setTimeout(resolve, timeoutMs);
  });

const { check, finish, passed, failed } = createSuite();

const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
const space = `seat-renewal-${process.pid}`;
const dir = mkdtempSync(join("/var/tmp", SMOKE_BROKER_TOKEN));
const auth = await createSpaceAuth(space);
const configPath = join(dir, "server.conf");
writeFileSync(configPath, serverConfig(auth, [auth], {
  transport: { kind: "plaintext" },
  port,
  storeDir: join(dir, "js"),
}));
const server = spawn("nats-server", ["-D", "-c", configPath], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(server, dir);
let manager: CotalEndpoint | undefined;
let agent: MeshAgent | undefined;
let staticAgent: MeshAgent | undefined;
let delivery: CotalEndpoint | undefined;
let publisher: CotalEndpoint | undefined;

try {
  let brokerReady = false;
  for (let i = 0; i < 50 && !brokerReady; i++) {
    brokerReady = await isReachable(servers);
    if (!brokerReady) await wait(100);
  }
  check("isolated auth broker starts on its assigned non-default port", brokerReady && port !== 4222, servers);
  assert.equal(brokerReady, true, `auth broker did not start at ${servers}`);

  const provisionerCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds: provisionerCreds });
  manager = new CotalEndpoint({
    space,
    servers,
    creds: provisionerCreds,
    card: { name: "provisioner", kind: "endpoint" },
    consume: false,
    registerPresence: false,
    watchPresence: false,
    watchChannels: false,
  });
  manager.on("error", () => {});
  await manager.start();

  const identity = newIdentity();
  const lifecycleUid = mintLifecycleUid();
  const channel = "access.allowed";
  const denied = "access.denied";
  const ttlSeconds = 8;
  const initial = await provisionAgent(manager, auth, identity, {
    lifecycleUid,
    expiresInSeconds: ttlSeconds,
    durableMembership: false,
  });
  const initialExp = credsClaims(initial).exp!;
  const credsPath = join(dir, "seat.creds");
  writeFileSync(credsPath, initial, { mode: 0o600 });

  const config = configFromEnv({
    COTAL_NAME: "renewing-seat",
    COTAL_KIND: "agent",
    COTAL_SPACE: space,
    COTAL_SERVERS: servers,
    COTAL_CREDS: credsPath,
    COTAL_LIFECYCLE_UID: lifecycleUid,
    COTAL_MANAGER_INSTANCE: mintLifecycleUid(),
  });
  check("connector config preserves a managed creds file as a source", typeof config.creds === "function", typeof config.creds);
  check("connector config fixes card.id from the first credential read", config.id === identity.id, config.id);
  check("a credential issued before static Manager instance routes stays class-only through configFromEnv",
    config.staticManagerInstancePinned === undefined, config.staticManagerInstancePinned);

  agent = new MeshAgent(config);
  agent.on("error", () => {});
  await agent.start(100);
  check("managed seat connects through configFromEnv", agent.connected, agent.connectionIssue);
  const mesh = agent;
  const ep = (mesh as unknown as { ep: CotalEndpoint }).ep;
  const tools = cotalToolSpecs(config);
  const joinTool = tools.find((spec) => spec.name === "cotal_join")!;
  const sendTool = tools.find((spec) => spec.name === "cotal_send")!;
  const runJoin = (name: string) => joinTool.run(mesh, config, { channel: name });
  const runSend = (name?: string) => sendTool.run(mesh, config, { channel: name, text: "channel access smoke" });
  const dlvKey = `${dlvStream(space)}/${dlvDurable("local", identity.id, lifecycleUid)}`;
  const binding = () => (ep as unknown as { conn: { boundConsumers: Map<string, unknown> } }).conn.boundConsumers.get(dlvKey);
  check("empty accepted ACL refuses join and post without a DLV bind", !binding() && (await runJoin(channel)).isError === true && (await runSend(channel)).isError === true);

  const renewed = await mintCreds(auth, identity, "agent", {
    lifecycleUid,
    expiresInSeconds: 60,
    allowSubscribe: [channel],
    allowPublish: [channel],
  });
  writeFileSync(credsPath, renewed, { mode: 0o600 });
  check("renewal replaces the on-disk file with the same nkey", credsClaims(renewed).sub === identity.id);
  check("file replacement alone does not publish a wider ACL", !mesh.channelAccess().canRead(channel) && !mesh.channelAccess().canPost(channel));

  // The host provisions the first readable channel. The seat only binds the lifecycle's mailbox.
  await manager.provisionDlvInbox("local", identity.id, lifecycleUid);
  await manager.reissueAcl(mesh.id, lifecycleUid, [channel]);
  delivery = new CotalEndpoint({
    space, servers, creds: await mintCreds(auth, newIdentity(), "delivery"), consume: false,
    watchPresence: false, registerPresence: false, card: { name: "delivery", kind: "endpoint" },
  });
  await delivery.start();
  await delivery.startPlane3((owner, uid) => delivery!.aclForOwner(owner, uid));
  const lease = await delivery.acquireDeliveryLease(0);
  await delivery.markDeliveryLeaseReady(0, lease);

  assert.ok(await until(() => mesh.channelAccess().state === "current" && mesh.channelAccess().canRead(channel) && binding() !== undefined));
  check("timed refresh adopts the first read/post grant and binds the DLV consumer", mesh.channelAccess().canPost(channel) && binding() !== undefined);
  const now = Date.now;
  let answeredExpired = false, afterExpiry: Promise<Awaited<ReturnType<typeof runSend>>> | undefined;
  try {
    Date.now = () => credsClaims(renewed).exp! * 1_000;
    const expired = mesh.channelAccess();
    check("the accepted JWT's expiry makes its grant display-only before any socket event",
      expired.state === "last-known" && expired.ended === true && expired.read.includes(channel) && !expired.canRead(channel) && !expired.canPost(channel));
    afterExpiry = Promise.resolve(runSend(channel));
    void afterExpiry.then(() => { answeredExpired = true; }, () => { answeredExpired = true; });
    await wait(300);
  } finally { Date.now = now; }
  const answeredEarly = answeredExpired;
  await (ep as unknown as { conn: { nc: NatsConnection } }).conn.nc.reconnect();
  const sentAfterExpiry = await afterExpiry!;
  check("a post made after that expiry waits for the next bind and is not refused as outside the ACL", !answeredEarly && !sentAfterExpiry.isError, { answeredEarly, text: sentAfterExpiry.text });
  check("a tool registered before refresh now joins and selects the post default", !(await runJoin(channel)).isError && !(await runSend()).isError);

  const sender = newIdentity();
  const senderUid = mintLifecycleUid();
  publisher = new CotalEndpoint({
    space, servers, creds: await mintCreds(auth, sender, "agent", { lifecycleUid: senderUid, allowPublish: [channel] }),
    lifecycleUid: senderUid, consume: false, watchPresence: false, registerPresence: false,
    card: { id: sender.id, name: "publisher", kind: "agent" },
  });
  await publisher.start();
  const seenDlv = new Set<string>();
  ep.on("message", (msg: CotalMessage, copy: Delivery) => { if (copy.durable) seenDlv.add(msg.id); });
  const delivered = await publisher.multicast("stored copy after first channel grant", { channel });
  check("the newly bound pump consumes a real durable copy", await until(() => seenDlv.has(delivered.id)));

  await wait(Math.max(0, initialExp * 1000 + 1_200 - Date.now()));
  check(
    "seat remains mesh-connected after the credential held at boot expires",
    await until(() => agent!.connected, 4_000),
    agent.connectionIssue,
  );

  // The source is live, but its identity is not. Put a broker-valid credential for another nkey in
  // the exact file configFromEnv preserved, then drive the endpoint's explicit adoption operation.
  // It must reject before committing the candidate and keep serving as the boot-pinned identity.
  const otherIdentity = newIdentity();
  const swapped = await mintCreds(auth, otherIdentity, "agent", {
    lifecycleUid,
    expiresInSeconds: 60,
  });
  writeFileSync(credsPath, swapped, { mode: 0o600 });
  let swapError = "";
  try {
    await (agent as unknown as { ep: CotalEndpoint }).ep.reloadCreds();
  } catch (error) {
    swapError = (error as Error).message;
  }
  check(
    "a re-signed file for a different nkey is refused before adoption",
    swapError.includes(`identity ${otherIdentity.id}, expected ${identity.id}`) && swapError.includes("may not swap"),
    swapError,
  );
  check(
    "refused credential swap leaves the seat connected as its boot identity",
    agent.connected && agent.id === `local.${identity.id}` && config.id === identity.id,
    { connected: agent.connected, id: agent.id },
  );
  writeFileSync(credsPath, renewed, { mode: 0o600 });

  const reconnect = cotalToolSpecs(config).find((spec) => spec.name === "cotal_reconnect");
  assert.ok(reconnect, "cotal_reconnect tool is registered");
  const result = await reconnect.run(agent, config, {});
  check(
    "cotal_reconnect adopts the renewed file and reports connected after the old JWT expiry",
    result.isError !== true && result.text.startsWith("Reconnected ✓"),
    result.text,
  );

  const wildcard = await mintCreds(auth, identity, "agent", {
    lifecycleUid, expiresInSeconds: 60, allowSubscribe: ["access.>", "open-room"], allowPublish: ["access.>"],
    denySubscribe: [denied], denyPublish: [denied],
  });
  writeFileSync(credsPath, wildcard, { mode: 0o600 });
  // Preflight can accept the candidate without changing the resident wire's local view.
  await ep.reloadCreds();
  check("accepted candidate preflight is not resident acceptance", !mesh.channelAccess().canPost("access.other"));
  assert.notEqual((await reconnect.run(mesh, config, {})).isError, true);
  check("wildcard with a hole grants allowed concrete channels but not the denied channel or whole family",
    mesh.channelAccess().canRead("access.other") && mesh.channelAccess().canPost("access.other") &&
    (await runJoin("access.>")).isError === true && (await runJoin(denied)).isError === true && (await runSend(denied)).isError === true &&
    !mesh.channelAccess().read.includes("access.>") && !mesh.channelAccess().post.includes("access.>"));

  // A redial is no refusal: a call made while it runs waits for it and is then checked as usual.
  const live = (ep as unknown as { conn: { nc: NatsConnection; nativeBound: boolean } }).conn;
  assert.ok(await until(() => live.nativeBound && mesh.channelAccess().state === "current"));
  const redialing = live.nc;
  const ask = redialing.request.bind(redialing);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  redialing.request = async (subject, payload, options) => {
    if (subject === `$JS.API.STREAM.MSG.GET.KV_${channelBucket(space)}`) await held;
    return ask(subject, payload, options);
  };
  const redialed = redialing.reconnect();
  void redialed.catch(() => {});
  // The request ends the current rights before the socket closes. Microtasks alone never reach the close.
  for (let i = 0; i < 1_000 && mesh.channelAccess().state === "current"; i++) await Promise.resolve();
  const requested = { state: mesh.channelAccess().state, transport: mesh.transportConnected };
  const early = runSend("access.other");
  try {
    assert.ok(await until(() => mesh.channelAccess().state === "last-known" && !mesh.transportConnected));
    let answered = 0;
    const calls = [early, runSend("access.other"), runJoin("open-room"), runSend(denied)].map(async (call) => { try { return await call; } finally { answered++; } });
    await wait(500);
    const settledEarly = answered;
    // The seat's own setting goes by the rights last known, with the excluded channel out. Its copy in presence cannot be written during a redial.
    const deniedMode = mesh.channelMode(denied);
    const quieted = await mesh.setChannelMode("access.other", "quiet").then(() => "", (e: unknown) => (e as Error).message);
    const mutedDenied = await mesh.setChannelMode(denied, "muted").then(() => "", (e: unknown) => (e as Error).message);
    const modes = { readable: mesh.channelMode("access.other"), excluded: mesh.channelMode(denied) };
    release();
    const [first, sent, joined, refused] = await Promise.all(calls);
    check("a post made after a reconnect was requested and before the socket closed waits for it too",
      requested.state === "last-known" && requested.transport && !first!.isError, { requested, text: first!.text });
    check("a post and a join made while the connection redials wait for it and then go through",
      settledEarly === 0 && !sent!.isError && !joined!.isError, { settledEarly, sent: sent!.text, joined: joined!.text });
    check("attention can be set on a channel last known as readable and not on the excluded one of its family",
      modes.readable === "quiet" && !/ACL/.test(quieted) && modes.excluded === deniedMode && deniedMode !== "muted" &&
      /outside your read ACL \(allowSubscribe: .*#access\.> \(partly\)/.test(mutedDenied), { modes, deniedMode, quieted, mutedDenied });
    check("a denied post made while the connection redials is still refused", refused!.isError === true && /outside your post ACL/.test(refused!.text), refused!.text);
  } finally { release(); redialing.request = ask; }
  await redialed.catch(() => {});

  // Hold a real native reconnect's channel-route answer until another connection has bound.
  // Completing the retired answer must not replace the new connection's access or restart its pump.
  const native = (ep as unknown as { conn: { nc: NatsConnection; nativeBound: boolean } }).conn;
  assert.ok(await until(() => native.nativeBound && mesh.channelAccess().state === "current"));
  const before = ep.nativeConnections()[0]?.cid;
  assert.ok(before !== undefined, "the old connection must have a settled inventory");
  const retiring = native.nc;
  const request = retiring.request.bind(retiring);
  let releaseAnswer!: () => void;
  let answerArrived!: () => void;
  const answerHeld = new Promise<void>((resolve) => { releaseAnswer = resolve; });
  const observedAnswer = new Promise<void>((resolve) => { answerArrived = resolve; });
  retiring.request = async (subject, payload, options) => {
    const answer = await request(subject, payload, options);
    if (subject === `$JS.API.STREAM.MSG.GET.KV_${channelBucket(space)}`) {
      answerArrived();
      await answerHeld;
    }
    return answer;
  };
  const nativelyReconnected = retiring.reconnect();
  void nativelyReconnected.catch(() => {});
  const gotOldAnswer = await Promise.race([observedAnswer.then(() => true), wait(5_000).then(() => false)]);
  if (!gotOldAnswer) releaseAnswer();
  assert.ok(gotOldAnswer, "the older native connection must have received the held projection reply");
  check("native rebind downgrades the old projection before its replacement is established",
    mesh.channelAccess().state === "last-known" && !mesh.channelAccess().canRead(channel) && !mesh.channelAccess().canPost(channel));
  const overtaken = runSend("access.other");
  // The rebuild below raises its transport before its bind ends. The rights are given out after the bind.
  const settledBound = mesh.settledChannelAccess().then(() => mesh.connected);
  try {
    const narrowed = await mintCreds(auth, identity, "agent", { lifecycleUid, expiresInSeconds: 60 });
    writeFileSync(credsPath, narrowed, { mode: 0o600 });
    await manager.reissueAcl(mesh.id, lifecycleUid, []);
    assert.notEqual((await reconnect.run(mesh, config, {})).isError, true);
  }
  finally { releaseAnswer(); }
  await nativelyReconnected.catch(() => {});
  // Give the retired status reader a turn to consume the released reply.
  await wait(0);
  assert.ok(await until(() => native.nativeBound && native.nc !== retiring && mesh.channelAccess().state === "current"));
  const after = ep.nativeConnections()[0]?.cid;
  check("manual reconnect reads the source immediately and stops DLV with the last read revoked",
    mesh.channelAccess().state === "current" && !mesh.channelAccess().canRead(channel) &&
    !mesh.channelAccess().canPost(channel) && !binding() && after !== undefined && after !== before &&
    (await runJoin(channel)).isError === true && (await runSend(channel)).isError === true);
  check("rights waited for through a rebuild are given out once the rebuilt connection is bound", await settledBound);
  const late = await overtaken;
  check("a post that waited through the change is checked against the new rights", late.isError === true && /outside your post ACL|no.*post/.test(late.text), late.text);

  // Unbounded operator-managed credentials have no renewal schedule. They keep the static-string
  // endpoint shape: boot succeeds, and replacing the file later does not change the resident identity.
  const staticIdentity = newIdentity();
  const staticLifecycleUid = mintLifecycleUid();
  const unbounded = await provisionAgent(manager, auth, staticIdentity, {
    lifecycleUid: staticLifecycleUid,
    durableMembership: false,
  });
  check("fixture: the unbounded managed credential has no exp", credsClaims(unbounded).exp === undefined);
  const staticCredsPath = join(dir, "static-seat.creds");
  writeFileSync(staticCredsPath, unbounded, { mode: 0o600 });
  const staticConfig = configFromEnv({
    COTAL_NAME: "static-seat",
    COTAL_KIND: "agent",
    COTAL_SPACE: space,
    COTAL_SERVERS: servers,
    COTAL_CREDS: staticCredsPath,
    COTAL_LIFECYCLE_UID: staticLifecycleUid,
  });
  check(
    "an unbounded managed credential stays a static string instead of a renewal source",
    typeof staticConfig.creds === "string",
    typeof staticConfig.creds,
  );
  if (typeof staticConfig.creds === "string") {
    staticAgent = new MeshAgent(staticConfig);
    staticAgent.on("error", () => {});
    await staticAgent.start(100);
    writeFileSync(staticCredsPath, swapped, { mode: 0o600 });
    const staticReconnect = await staticAgent.reconnect();
    check(
      "an unbounded managed seat connects and remains on its boot credential after the file changes",
      staticReconnect.ok && staticAgent.connected && staticAgent.id === `local.${staticIdentity.id}`,
      { reconnect: staticReconnect, connected: staticAgent.connected, id: staticAgent.id },
    );
  } else {
    check("an unbounded managed seat connects and remains on its boot credential after the file changes", false);
  }

  console.log(
    failed() === 0
      ? `\nSEAT CREDS RENEWAL SMOKE OK ✅  (${passed()} passed, ${failed()} failed)`
      : `\nSEAT CREDS RENEWAL SMOKE FAILED ❌  (${passed()} passed, ${failed()} failed)`,
  );
  finish();
} finally {
  await staticAgent?.stop();
  await agent?.stop();
  await publisher?.stop();
  await delivery?.stop();
  await manager?.stop();
  server.kill("SIGKILL");
  await awaitExit(server);
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
}
