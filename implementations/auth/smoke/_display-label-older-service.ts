import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import { channelBucket, chatStream, chatSubject, createSpaceAuth, dialerFor, displayLabelBucket, isReachable, mintCreds, mintLifecycleUid,
  newIdentity, seedChannelRegistry, serverConfig, setupSpaceStreams, standaloneConnectOpts } from "@cotal-ai/core";
import { assertUserAuthInfo, authDir, recordMesh, removeMesh, saveSpaceAuth, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { awaitBrokerReady, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { cotalAuthProvider, deriveOwnerForIdpSubject, grantActor, loadOwnerSecret } from "../src/index.js";
import { readJson } from "./_display-label-json.js";

type Fixture = {
  releasedBin: string;
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  idpUrl: string;
  origin: string;
  sub: string;
  cli(...args: string[]): Promise<{ code: number; out: string; stdout: string; stderr: string }>;
  check(name: string, cond: boolean, detail?: unknown): void;
};

export async function checkOlderDisplayLabelService(f: Fixture) {
  const space = `labels-release-${process.pid}`, channel = "release.labels";
  mkdirSync(authDir(f.root), { recursive: true, mode: 0o700 });
  const store = workspaceSecretStore(f.root), dir = userAuthStateDir(f.root, space);
  const auth = await createSpaceAuth(space);
  saveSpaceAuth(authDir(f.root), auth);
  const prepared = await cotalAuthProvider.prepareServer({ store, space, dir, idpUrl: f.idpUrl,
    operatorSeed: auth.operator.seed!, account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed! } });
  const owner = deriveOwnerForIdpSubject((await loadOwnerSecret(store, space))!, f.origin, f.sub);
  grantActor(dir, { owner, actor: "cli", scope: ["admin", "tags"], allowSubscribe: [channel], allowPublish: [] });
  const port = await freePort(), server = `nats://127.0.0.1:${port}`;
  const config = join(f.root, `${SMOKE_BROKER_TOKEN}.conf`);
  writeFileSync(config, serverConfig(auth, [auth], { port, host: "127.0.0.1", storeDir: join(f.root, SMOKE_BROKER_TOKEN),
    transport: { kind: "plaintext" }, extraAccounts: prepared.extraAccounts }), { mode: 0o600 });
  const broker = spawn("nats-server", ["-c", config], { env: f.env, stdio: "ignore" });
  const releaseBroker = teardownOnSignal(broker);
  try {
    await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 100, delayMs: 100 });
    await setupSpaceStreams({ space, servers: server, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    const creds = await mintCreds(auth, newIdentity(), "channel-writer");
    await seedChannelRegistry({ space, servers: server, creds, file: { channels: { [channel]: { description: "Released service fixture" } } } });
    const poster = await dialerFor(server)({ servers: server, reconnect: false, ...standaloneConnectOpts({ tls: false,
      creds: await mintCreds(auth, newIdentity(), "agent", { principal: { owner, actor: "poster" }, lifecycleUid: mintLifecycleUid(), allowPublish: [channel] }) }) });
    try { await poster.request(chatSubject(space, owner, "poster", channel), new TextEncoder().encode("{}"), { timeout: 3000 }); }
    finally { await poster.close(); }
    await qualifyReleasedDaemon(f, { space, server, dir, channel, prepared, auth });
  } finally { await killAndAwaitExit(broker); releaseBroker(); }
}

async function qualifyReleasedDaemon(f: Fixture, opts: { space: string; server: string; dir: string; channel: string;
  prepared: Awaited<ReturnType<typeof cotalAuthProvider.prepareServer>>; auth: Awaited<ReturnType<typeof createSpaceAuth>> }) {
  const { space, server, dir, channel, prepared, auth } = opts;
  const daemon = spawn(f.releasedBin, [prepared.service.command, "--space", space, "--server", server],
    { cwd: f.root, env: f.env, stdio: ["ignore", "pipe", "pipe"] });
  const releaseDaemon = teardownOnSignal(daemon);
  let diagnostics = "";
  const append = (data: Buffer) => { diagnostics += data.toString(); };
  daemon.stdout?.on("data", append);
  daemon.stderr?.on("data", append);
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = f.home;
  try {
    assert.ok(daemon.pid, "the released auth daemon did not start");
    await prepared.service.ready({ dir, pid: daemon.pid, timeoutMs: 10_000, maxWaitMs: 30_000 });
    recordMesh({ space, server, root: f.root, mode: "user", userAuth: assertUserAuthInfo(prepared.publicAuth), ts: new Date().toISOString() });
    const stream = `KV_${displayLabelBucket(space)}`;
    const reader = await dialerFor(server)({ servers: server, ...standaloneConnectOpts({
      creds: await mintCreds(auth, newIdentity(), "teardown", { lifecycleUid: mintLifecycleUid() }), tls: false,
    }), reconnect: false });
    try {
      const jsm = await jetstreamManager(reader);
      assert.equal((await jsm.streams.names().next()).includes(stream), false, "the released auth service must not create a display label store");
      const result = await f.cli("tags", "list", channel, "--space", space, "--json");
      const reply = readJson(result, "tags list against the released service");
      f.check("new CLI names the absent display label feature on release 0.198.0", result.code === 2 &&
        reply.error?.code === "UNSUPPORTED" && /does not offer display labels/i.test(reply.error.message), result);
      f.check("refusal against release 0.198.0 does not create a display label bucket",
        !(await jsm.streams.names().next()).includes(stream));
      const purge = await f.cli("channel", "remove", channel, "--purge", "--yes", "--space", space, "--json");
      const failure = readJson(purge, "purge against the released service");
      const registry = channelBucket(space);
      const card = await jsm.streams.getMessage(`KV_${registry}`, { last_by_subj: `$KV.${registry}.${channel}` });
      const messages = (await jsm.streams.info(chatStream(space))).state.messages;
      f.check("purge on release 0.198.0 names the missing feature and preserves history and metadata", purge.code === 2 &&
        failure.error?.code === "UNSUPPORTED" && failure.error.message === "The auth service does not offer display labels. Nothing was removed." &&
        failure.error.remedy === "Update the auth service before purging a channel." && (card?.json() as { description?: string })?.description === "Released service fixture" &&
        card?.header?.get("KV-Operation") !== "DEL" && messages === 1, { purge, messages, operation: card?.header?.get("KV-Operation") });
    console.log(`  released 0.198.0 purge: exit ${purge.code}; ${purge.out.trim()}; retained posts ${messages}`);
    } finally { await reader.close(); }
  } catch (error) {
    throw new Error(`Released cotal-ai 0.198.0 fixture: ${String(error)}\n${diagnostics}`, { cause: error });
  } finally {
    removeMesh(space);
    if (priorHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = priorHome;
    await killAndAwaitExit(daemon); releaseDaemon();
  }
}
