/** Real prepare expiry during teardown cannot prevent an independent host refusal from returning. */
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { connect as connectSocket, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  commitSiblingIssuance, createSpaceAuth, credentialIdOf, credsClaims, epAuthBucket,
  credsFromJwt, dialerFor, mintCreds, mintLifecycleUid, mintPublicUserJwt, newIdentity, remoteManagerActors, serverConfig,
  serveIssuanceGateKv, setupSpaceStreams, standaloneConnectOpts, isReachable, rawDigest, epcredRowKey, writeSecretFileAtomic,
} from "@cotal-ai/core";
import { spaceKey } from "@cotal-ai/workspace";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal, withDeadline } from "@cotal-ai/smoke-kit";
import { registerRemoteManagerAuthority } from "../dist/index.js";
import { managerFamilyCopyFile } from "../src/family-copy-file.js";

const suite = createSuite();
const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}registration-close-`));
for (const name of ["home", "config", "runtime", "cotal"]) mkdirSync(join(root, name), { mode: 0o700 });
process.env.HOME = join(root, "home");
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.XDG_RUNTIME_DIR = join(root, "runtime");
process.env.COTAL_HOME = join(root, "cotal");
const space = `regclose${mintLifecycleUid().slice(0, 8)}`;
const port = await freePort();
const wsPort = await freePort();
const leafPort = await freePort();
const server = `nats://127.0.0.1:${port}`;
const wsServer = `ws://127.0.0.1:${wsPort}`;
const auth = await createSpaceAuth(space);
const config = join(root, "server.conf");
writeFileSync(config, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, wsPort, storeDir: join(root, "js") })
  + `\nleafnodes { listen: "127.0.0.1:${leafPort}" }\n`);
const broker = spawn("nats-server", ["-c", config], { stdio: "ignore" });
const release = teardownOnSignal(broker, root);
const sockets = new Set<Socket>();
let holdReplies = false;
let heldPongs = 0;
let relayConnections = 0;
let expirySeen = false;
const relay = createServer(client => {
  relayConnections++;
  const upstream = connectSocket(port, "127.0.0.1");
  for (const socket of [client, upstream]) {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.on("close", () => { sockets.delete(socket); });
  }
  client.pipe(upstream);
  upstream.on("data", (bytes: Buffer) => {
    if (!holdReplies) { client.write(bytes); return; }
    // During teardown no application response remains. Suppress only broker PONG frames so
    // subscription drain overlaps actual JWT expiry, while forwarding the broker expiry error.
    const text = bytes.toString("utf8");
    heldPongs += text.split("PONG\r\n").length - 1;
    expirySeen ||= /authentication expired/i.test(text);
    client.write(text.replaceAll("PONG\r\n", ""));
  });
  upstream.on("end", () => client.end());
  upstream.on("close", () => client.destroy());
  client.on("close", () => upstream.destroy());
});
const owner = `u_${"a".repeat(26)}`;
const instanceId = mintLifecycleUid();
const actors = remoteManagerActors(instanceId);
const executor = newIdentity();
const executorCreds = (ttl: number) => mintCreds(auth, executor, "remote-manager", {
  principal: { owner, actor: actors.executor }, remoteManager: { instanceId, owner, actor: actors.executor }, expiresInSeconds: ttl,
});
async function observeRead<T>(register: () => Promise<T>): Promise<string[]> {
  const lines: string[] = [], original = console.error;
  console.error = (...parts: unknown[]) => {
    const line = parts.map(String).join(" ");
    if (line.startsWith("manager registration: credential history:")) lines.push(line);
    original(...parts);
  };
  try { await register(); } finally { console.error = original; }
  return lines;
}

let observer: Awaited<ReturnType<typeof connect>> | undefined;
try {
  await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 50, delayMs: 100 });
  await setupSpaceStreams({ servers: server, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  observer = await connect({ servers: server, ...standaloneConnectOpts({ creds: await executorCreds(120), tls: false }), maxReconnectAttempts: 0 });
  const authKv = await new Kvm(observer).open(epAuthBucket(space));
  const options = { principal: { owner, actor: actors.executor }, remoteManager: { instanceId, owner, actor: actors.executor },
    lifecycleUid: mintLifecycleUid(), expiresInSeconds: 120 };
  const publicCreds = credsFromJwt((await mintPublicUserJwt(auth, executor.id, "remote-manager", options)).jwt, executor);
  const ws = await dialerFor(wsServer)({ servers: wsServer, ...standaloneConnectOpts({ creds: publicCreds, tls: false }), reconnect: false });
  try {
    const tcpInfo = observer.info, wsInfo = ws.info;
    suite.check("one broker with WebSocket and leaf listeners advertises no cluster or peers on either transport",
      !!tcpInfo && !!wsInfo && tcpInfo.server_id === wsInfo.server_id && !tcpInfo.cluster && !wsInfo.cluster
      && !tcpInfo.connect_urls?.length && !wsInfo.connect_urls?.length);
  } finally { await ws.close(); }
  const gate = serveIssuanceGateKv(authKv, space, { endpoint: "manager", instanceId });
  const base = { space, server, owner, instanceId, serveActor: actors.serve, tlsRequired: false, workspaceRoot: root };
  const initial = await registerRemoteManagerAuthority({ ...base, prepareCreds: await executorCreds(120), evict: async holders => holders.map(() => true) });
  suite.check("positive control: ordinary public registration closes its executor and returns", initial.processEpoch === 0);
  const sibling = newIdentity();
  const creds = await mintCreds(auth, sibling, "goal-writer", { principal: { owner, actor: actors.goalWriter }, goalWriter: { endpoint: "manager" } });
  const observed = (await gate.observe())!;
  const row = {
    credentialId: credentialIdOf(creds), credentialKey: sibling.id,
    holderPrincipal: `${owner}.${actors.goalWriter}`, endpoint: "manager", lifecycleUid: instanceId,
    sourceChain: ["root"], state: "active" as const, exp: credsClaims(creds).exp,
    generation: observed.generation, processEpoch: observed.processEpoch,
    registrationRevision: observed.registrationRevision, nameAuthorityRevision: observed.nameAuthorityRevision,
  };
  await commitSiblingIssuance(gate, observed, row);
  const evictCalls: string[][] = [];
  const restart = () => executorCreds(120).then(prepareCreds => registerRemoteManagerAuthority({ ...base, prepareCreds, evict: async holders => {
    evictCalls.push([...holders]);
    return holders.map(() => true);
  } }));
  await restart();
  const file = join(root, ".cotal", `remote-manager.${spaceKey(space)}.family-copy`);
  const local = managerFamilyCopyFile(root, { space, endpoint: "manager", instanceId }, true);
  const saved = readFileSync(file);
  suite.check("the registration keeps its family copy privately beside the remote identity", (statSync(file).mode & 0o777) === 0o600
    && (await local.load())?.witness.key === epcredRowKey("manager", instanceId, row.credentialId));
  suite.check("a copy is refused for another endpoint or instance", !managerFamilyCopyFile(root, { space, endpoint: "other", instanceId }, true).load()
    && !managerFamilyCopyFile(root, { space, endpoint: "manager", instanceId: mintLifecycleUid() }, true).load());
  writeFileSync(file, Buffer.concat([saved, Buffer.from(" ")]));
  suite.check("a damaged copy is ignored", !local.load());
  const cold = await observeRead(restart);
  writeSecretFileAtomic(file, saved);
  const warm = await observeRead(restart);
  suite.check("the scoped executor reads the full family after a damaged copy, then only the changed row on the warm TCP run",
    cold.join() === "manager registration: credential history: full read, 1 row from the broker"
      && warm.join() === "manager registration: credential history: 0 rows from this computer's verified copy, 1 new from the broker", { cold, warm });
  suite.check("cold and warm public registrations verify the same holders", evictCalls.length === 3
    && evictCalls.every(holders => holders.length === 1 && holders[0] === row.holderPrincipal));
  const registerWith = (server: string, prepareCreds: string) => registerRemoteManagerAuthority({
    ...base, server, prepareCreds, evict: async holders => holders.map(() => true),
  });
  const staticCreds = await mintCreds(auth, newIdentity(), "endpoint-serve-executor", {
    endpointServeExecutor: { endpoint: "manager", instanceId }, expiresInSeconds: 120,
  });
  const active = { ...row, credentialId: mintLifecycleUid(), credentialKey: newIdentity().id };
  await gate.stage(active);
  const scoped = await observeRead(() => registerWith(server, staticCreds));
  const usedTail = "manager registration: credential history: 0 rows from this computer's verified copy, 2 new from the broker";
  suite.check("the static endpoint-serve executor uses the warm copy and reads two tail rows with its own grants", scoped.join() === usedTail, scoped);
  await gate.stage({ ...active, credentialId: mintLifecycleUid(), credentialKey: newIdentity().id });
  const signedIn = await observeRead(() => registerWith(wsServer, publicCreds));
  suite.check("the signed-in Manager's seedless prepare executor uses the warm copy over WebSocket",
    signedIn.join() === "manager registration: credential history: 1 row from this computer's verified copy, 2 new from the broker", signedIn);
  chmodSync(file, 0o644);
  suite.check("a shared copy is ignored", !local.load());
  chmodSync(file, 0o600);
  const body = saved.subarray(saved.indexOf(10) + 1).toString();
  const store = (text: string) => writeFileSync(file, `${rawDigest(text)}\n${text}`);
  store(JSON.stringify({ ...JSON.parse(body), v: 2 }));
  suite.check("a future copy format is ignored", !local.load());
  store(`${body} `);
  const padded = local.load() !== undefined;
  store(body.padEnd(64 * 1024 * 1024));
  suite.check("a copy over the size limit is ignored, though a padded one below it loads", padded && !local.load());
  const unusableRoot = join(root, "file-as-root");
  writeFileSync(unusableRoot, "not a directory");
  // The registration tries to save a copy only when it revokes a row.
  await gate.stage({ ...active, credentialId: mintLifecycleUid(), credentialKey: newIdentity().id });
  const savedFailure = await registerRemoteManagerAuthority({ ...base, workspaceRoot: unusableRoot,
    prepareCreds: await executorCreds(120), evict: async holders => holders.map(() => true) });
  suite.check("an unwritable copy does not fail registration", savedFailure.processEpoch > initial.processEpoch);
  const beforeRefusal = (await gate.observe())!;
  await new Promise<void>(resolve => relay.listen(0, "127.0.0.1", resolve));
  const address = relay.address();
  if (!address || typeof address === "string") throw new Error("relay has no TCP address");
  const short = await executorCreds(5);
  const expiry = credsClaims(short).exp!;
  const refusal = new Error("independent host refusal at prepare expiry");
  let evictions = 0, refreshes = 0;
  const started = Date.now();
  const outcome = await withDeadline(registerRemoteManagerAuthority({ ...base,
    server: `nats://127.0.0.1:${address.port}`, prepareCreds: short,
    refreshPrepareCreds: async () => { refreshes++; return executorCreds(120); },
    evict: async () => {
      evictions++;
      await new Promise(resolve => setTimeout(resolve, Math.max(0, expiry * 1000 - Date.now() - 300)));
      holdReplies = true;
      throw refusal;
    },
  }).then(() => ({ error: undefined as unknown }), error => ({ error })), 10_000, "public registration refusal teardown");
  suite.check("host refusal returns within the bounded window even if teardown cannot flush",
    outcome?.error === refusal, { returned: outcome !== undefined, elapsedMs: Date.now() - started, heldPongs, expirySeen });
  suite.check("no independent maintenance retry or expiry reconnect occurs", evictions === 1 && refreshes === 0 && relayConnections === 1,
    { evictions, refreshes, relayConnections });
  const finalGate = (await gate.observe())!;
  suite.check("refusal preserves the frozen gate and original process epoch", finalGate.state === "frozen" && finalGate.processEpoch === beforeRefusal.processEpoch);
} finally {
  for (const socket of sockets) socket.destroy();
  if (relay.listening) await new Promise<void>(resolve => relay.close(() => resolve()));
  await observer?.close();
  await killAndAwaitExit(broker);
  release();
}
suite.finish();
