import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { CotalEndpoint, dialerFor, mintCreds, newIdentity, readPluginChannelRouteProjection, rejectionText, seedChannelRegistry, serverConfig, setupSpaceStreams, standaloneConnectOpts, type ChannelConfig, type SpaceAuth } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function listenerUp(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = tcpConnect(port, "127.0.0.1");
    socket.once("connect", () => { socket.destroy(); resolve(true); });
    socket.once("error", () => resolve(false));
  });
}

/** A disposable static-auth broker that advertises required TLS and trusts this process's test CA. */
export async function startTlsStaticBroker(auth: SpaceAuth, channels: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  const certFile = join(dir, "server.pem"), keyFile = join(dir, "server.key");
  const minted = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1", "-keyout", keyFile, "-out", certFile], { encoding: "utf8" });
  if (minted.status !== 0) throw new Error(`openssl could not mint the TLS fixture certificate: ${minted.stderr}`);
  const port = await freePort();
  const config = join(dir, "server.conf"), storeDir = join(dir, "js");
  mkdirSync(join(dir, "js"), { recursive: true });
  writeFileSync(config, serverConfig(auth, [auth], { port, storeDir, transport: { kind: "plaintext" } }));
  let child = spawn("nats-server", ["-c", config], { stdio: "ignore" });
  let release = teardownOnSignal(child, dir);
  const defaults = getCACertificates("default");
  try {
    for (let i = 0; i < 50 && child.exitCode === null && !(await listenerUp(port)); i++) await wait(100);
    if (child.exitCode !== null || !(await listenerUp(port))) throw new Error("the TLS fixture broker did not start for provisioning");
    const provisioner = await mintCreds(auth, newIdentity(), "provisioner", { pluginChannelsEnabled: true });
    await setupSpaceStreams({ servers: `nats://127.0.0.1:${port}`, space: auth.space, creds: provisioner, pluginChannels: true });
    await seedChannelRegistry({ servers: `nats://127.0.0.1:${port}`, space: auth.space, tls: false, creds: provisioner,
      file: { channels: Object.fromEntries(channels.map((channel) => [channel, {}])) as Record<string, ChannelConfig> } });
    await killAndAwaitExit(child);
    release();
    writeFileSync(config, serverConfig(auth, [auth], { port, storeDir, transport: { kind: "tls-required", certFile, keyFile } }));
    child = spawn("nats-server", ["-c", config], { stdio: "ignore" });
    release = teardownOnSignal(child, dir);
    setDefaultCACertificates([...defaults, readFileSync(certFile, "utf8")]);
    for (let i = 0; i < 50 && child.exitCode === null && !(await listenerUp(port)); i++) await wait(100);
    if (child.exitCode !== null || !(await listenerUp(port))) throw new Error("the TLS fixture broker did not restart with TLS");
    const server = `nats://127.0.0.1:${port}`;
    await setupSpaceStreams({ servers: `tls://127.0.0.1:${port}`, space: auth.space, creds: provisioner, pluginChannels: true });
    const operator = await mintCreds(auth, newIdentity(), "operator");
    let readinessError = "no authenticated TLS probe completed";
    await awaitBrokerReady(async () => {
      let stage = "projection-read";
      const ep = new CotalEndpoint({ space: auth.space, servers: server, tls: true, creds: operator, channels: [],
        consume: false, registerPresence: false, watchPresence: true, readOnce: true,
        card: { name: "tls-readiness", kind: "endpoint" } });
      ep.on("error", () => {});
      ep.on("warning", () => {});
      try {
        const nc = await dialerFor(server)({ servers: server, ...standaloneConnectOpts({ creds: provisioner, tls: true }), reconnect: false, maxReconnectAttempts: 0 });
        try { await readPluginChannelRouteProjection(nc, auth.space); }
        finally { await nc.close(); }
        stage = "operator-endpoint-start";
        await ep.start();
        return true;
      } catch (error) { readinessError = `${stage}: ${rejectionText(error)}`; return false; }
      finally { await ep.stop().catch(() => {}); }
    }, { servers: server, attempts: 50, delayMs: 100, output: () => readinessError });
    return {
      server,
      caFile: certFile,
      close: async () => {
        try { await killAndAwaitExit(child); }
        finally { setDefaultCACertificates(defaults); release(); rmSync(dir, { recursive: true, force: true }); }
      },
    };
  } catch (error) {
    await killAndAwaitExit(child, "SIGKILL");
    setDefaultCACertificates(defaults);
    release();
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}
