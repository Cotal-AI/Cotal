/** Run with pnpm smoke:jcode-artifact-files. The file tools as a Jcode seat reaches them: the launch the
 *  connector builds, the real host with a fake Jcode, the MCP bridge that host configures and its relay. The
 *  seat starts in a folder that is not its workspace root. Uses a throwaway broker and the delivery daemon. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MeshAgent, cotalToolSpecs, type AgentConfig } from "@cotal-ai/connector-core";
import {
  ARTIFACTS_CAPABILITY, ARTIFACTS_ENDPOINT, CotalEndpoint, createRequestAccount, createSpaceAuth, importRequestAccount, isReachable,
  mintConnectionEvictorCreds, mintCreds, mintLifecycleUid, mintMembershipObserverCreds, newIdentity, provisionAgent, serverConfig,
  setupSpaceStreams, type SecretStore,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import {
  DAEMON_ENDPOINT_BOOTSTRAPS, bootstrapDaemonEndpoint, connectionEvictorCredsKey, deliveryCredsKey, membershipObserverCredsKey,
  membershipRwCredsKey, saveRequestAccount,
} from "../../../packages/workspace/dist/index.js";
import { startDeliveryService, type DeliveryServiceHandle } from "../../../implementations/delivery/dist/index.js";
import { jcodeConnector } from "../src/extension.js";
import { SEAT_ATTRIBUTION_ENV } from "../src/host-support.js";
import { jcodeSeatHome } from "../src/session-fork.js";

const { check, finish } = createSuite();
const space = "jcode-files", channel = "work.files", seatName = "jcodeseat";
const port = await freePort(), servers = `nats://127.0.0.1:${port}`;
const auth = await createSpaceAuth(space);
const requests = await createRequestAccount(auth, space, [ARTIFACTS_ENDPOINT]);
auth.account.jwt = await importRequestAccount(auth, auth.account.jwt, requests);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const configPath = join(dir, "server.conf");
writeFileSync(configPath, serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js"), extraAccounts: [requests.account] }));
const broker = spawn("nats-server", ["-c", configPath], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
const workspace = join(dir, "root"), folder = join(dir, "checkout"), readerRoot = join(dir, "reader"), log = join(dir, "fake.jsonl");
let provisioner: CotalEndpoint | undefined, daemon: DeliveryServiceHandle | undefined, reader: MeshAgent | undefined, host: ChildProcess | undefined;
let hostErrors = "";

const put = (root: string, path: string, bytes: number[]): string => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), Buffer.from(bytes));
  return join(root, path);
};
const waitFor = async (what: string, ready: () => boolean): Promise<void> => {
  for (let i = 0; i < 300 && !ready(); i++) {
    if (host?.exitCode != null) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  if (!ready()) throw new Error(`no ${what}; host exit ${host?.exitCode ?? "none"}: ${hostErrors.slice(-1500)}`);
};
const logged = (): Array<{ ev: string; env?: Record<string, string> }> =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line)) : [];

async function serveArtifacts(): Promise<DeliveryServiceHandle> {
  const identity = { kind: "injected" as const, coordinate: `memory:${space}` }, rows = new Map<string, string>();
  const store: SecretStore = {
    identity,
    async get(key) { return rows.get(key); },
    async put(key, value) { rows.set(key, value); },
    async create(key, value) { if (rows.has(key)) return false; rows.set(key, value); return true; },
    async delete(key) { rows.delete(key); },
  };
  const composition = { injected: true as const };
  await saveRequestAccount(store, requests);
  await store.put(deliveryCredsKey(space, composition), await mintCreds(auth, newIdentity(), "delivery"));
  await store.put(membershipObserverCredsKey(space, composition), await mintMembershipObserverCreds(auth, newIdentity()));
  await store.put(membershipRwCredsKey(space, composition), await mintCreds(auth, newIdentity(), "membership-rw"));
  await store.put(connectionEvictorCredsKey(space, composition), await mintConnectionEvictorCreds(auth, newIdentity()));
  const handle = await startDeliveryService({
    context: { accountPublicKey: auth.account.pub, lifecycleUid: "jcode-files" },
    space, servers, store, storeIdentity: identity, stateDir: join(dir, "state"), endpoints: [ARTIFACTS_ENDPOINT],
  });
  try {
    await bootstrapDaemonEndpoint({ auth, servers, space, store, log: () => {} }, DAEMON_ENDPOINT_BOOTSTRAPS[ARTIFACTS_ENDPOINT]!());
    return handle;
  } catch (error) {
    await handle.close();
    throw error;
  }
}

const grantFor = (allowPublish: string[]) => ({
  lifecycleUid: mintLifecycleUid(), subscribe: [] as string[], allowSubscribe: [channel], allowPublish, capabilities: [ARTIFACTS_CAPABILITY],
});

async function startReader(prov: CotalEndpoint): Promise<MeshAgent> {
  const identity = newIdentity(), grant = grantFor([]);
  const creds = await provisionAgent(prov, auth, identity, grant);
  const config: AgentConfig = { ...grant, space, servers, name: "reader", creds, id: identity.id, tls: false, kind: "agent" };
  const agent = new MeshAgent(config, { COTAL_WORKSPACE_ROOT: readerRoot });
  agent.on("error", () => {});
  void agent.start().catch(() => {});
  await agent.waitUntilConnected();
  return agent;
}

/** Starts the seat the way a manager does: the connector's own launch, run in the seat's folder. */
async function startSeat(prov: CotalEndpoint): Promise<void> {
  const fake = fileURLToPath(new URL("./fake-jcode.mjs", import.meta.url)), shim = join(dir, "jcode");
  writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o755 });
  const jcodeHome = join(dir, "person-jcode");
  mkdirSync(jcodeHome, { mode: 0o700 });
  writeFileSync(join(jcodeHome, "auth.json"), "synthetic", { mode: 0o600 });
  const identity = newIdentity(), grant = grantFor([channel]), creds = join(dir, "seat.creds");
  writeFileSync(creds, await provisionAgent(prov, auth, identity, grant), { mode: 0o600 });
  const launch = jcodeConnector.buildLaunch({
    ...grant, space, name: seatName, id: identity.id, creds, servers, workspaceRoot: workspace, cwd: folder, events: false, resolvedBinaries: { jcode: shim },
  });
  host = spawn(launch.command, launch.args, {
    cwd: folder, detached: true, stdio: ["ignore", "ignore", "pipe"],
    env: { ...launch.env, COTAL_JCODE_TUI: "0", JCODE_HOME: jcodeHome, FAKE_JCODE_LOG: log, FAKE_JCODE_JOURNAL: join(dir, "session.jsonl") },
  });
  host.stderr?.on("data", (chunk: Buffer) => { hostErrors += chunk.toString(); });
}

async function stopSeat(): Promise<void> {
  const seat = host;
  if (!seat?.pid) return;
  const gone = (): boolean => seat.exitCode !== null || seat.signalCode !== null;
  if (!gone()) seat.kill("SIGTERM");
  for (let i = 0; i < 300 && !gone(); i++) await new Promise((r) => setTimeout(r, 50));
  try { process.kill(-seat.pid, "SIGKILL"); } catch { /* the whole group is gone */ }
}

type Entry = { command: string; args: string[]; env: Record<string, string> };
type Reply = { text: string; isError: boolean };

async function seatFiles(mesh: MeshAgent): Promise<void> {
  const mcp = join(jcodeSeatHome(workspace, space, seatName), "mcp.json");
  await waitFor("tool bridge configuration", () => existsSync(mcp));
  await waitFor("Jcode start", () => logged().some((entry) => entry.ev === "listening"));
  const entry = (JSON.parse(readFileSync(mcp, "utf8")) as { servers: { cotal: Entry } }).servers.cotal;
  const client = new Client({ name: "jcode-files-smoke", version: "0.0.0" });
  // As Jcode starts it: the configured command with the configured environment, in the seat's folder.
  await client.connect(new StdioClientTransport({ command: entry.command, args: entry.args, cwd: folder, env: entry.env, stderr: "ignore" }));
  const call = async (name: string, args: Record<string, unknown>): Promise<Reply> => {
    const reply = await client.callTool({ name, arguments: args }) as { content: { text?: string }[]; isError?: boolean };
    return { text: reply.content.map((part) => part.text ?? "").join("\n"), isError: reply.isError === true };
  };
  const send = (path: string): Promise<Reply> => call("cotal_artifact_send", { channel, path });
  const digestIn = (reply: Reply): string => /sha256:[0-9a-f]{64}/.exec(reply.text)?.[0] ?? "";
  const fetchTool = cotalToolSpecs(mesh.config, "smoke", { COTAL_WORKSPACE_ROOT: readerRoot }).find((spec) => spec.name === "cotal_artifact_fetch");
  assert.ok(fetchTool, "the reader is offered the fetch tool");
  const arrives = async (sent: Reply, bytes: number[]): Promise<boolean> => {
    if (sent.isError) return false;
    const got = await fetchTool.run(mesh, mesh.config, { channel, digest: digestIn(sent) });
    return !got.isError && readFileSync((got.structured as { path: string }).path).equals(Buffer.from(bytes));
  };
  const posts = async (): Promise<number> => {
    const read = await mesh.ep.recallChannel(channel, 0);
    assert.ok(!read.unanswered, "the channel answered");
    return read.messages.length;
  };
  try {
    put(folder, join("out", "chart.bin"), [1, 0, 255, 13]);
    const byPath = put(folder, "second.bin", [2, 0, 254]), inRoot = put(workspace, "root-only.bin", [5, 0, 6]);
    const signIn = put(workspace, join(".cotal", "auth", "session.json"), [9, 9]);

    const chart = await send(join("out", "chart.bin"));
    check("a Jcode seat sends a file by its path in the folder it was started in", await arrives(chart, [1, 0, 255, 13]), chart);
    const absolute = await send(byPath);
    check("and by its absolute path", await arrives(absolute, [2, 0, 254]), absolute);
    const root = await send(inRoot);
    check("it sends a file of its workspace by its absolute path", await arrives(root, [5, 0, 6]), root);
    const before = await posts();
    const relative = await send("root-only.bin");
    check("a relative path means the start folder, not the workspace root", relative.isError && /no such file/.test(relative.text), relative);
    const secret = await send(signIn);
    check("nothing goes from the workspace's .cotal folder", secret.isError && /in a \.cotal folder/.test(secret.text), secret);
    check("a refused file leaves no post", before === 3 && await posts() === before, { before });

    const digest = digestIn(root) || `sha256:${"0".repeat(64)}`;
    const fetched = await call("cotal_artifact_fetch", { channel, digest });
    const saved = join(workspace, ".cotal", "attachments", digest.slice("sha256:".length), "root-only.bin");
    check("it saves a fetched attachment in its workspace", !fetched.isError && existsSync(saved) && readFileSync(saved).equals(Buffer.from([5, 0, 6])), fetched);

    const seen = logged().flatMap((line) => Object.keys(line.env ?? {})).filter((key) => key.startsWith("COTAL_"));
    check("Jcode is still started with nothing of Cotal but the seat's name tags", logged().some((line) => line.env) && seen.every((key) => SEAT_ATTRIBUTION_ENV.has(key)), seen);
    check("and its tool bridge is not told either folder", !JSON.stringify(entry.env).includes(workspace) && !JSON.stringify(entry.env).includes(folder), Object.keys(entry.env));
  } finally {
    await client.close().catch(() => {});
  }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  for (const path of [workspace, folder, readerRoot]) mkdirSync(path);
  const identity = newIdentity(), creds = await mintCreds(auth, identity, "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  provisioner = new CotalEndpoint({ space, servers, creds, channels: [], consume: false, registerPresence: false, watchPresence: false,
    card: { id: identity.id, name: "provisioner", kind: "endpoint" } });
  provisioner.on("error", () => {});
  await provisioner.start();
  daemon = await serveArtifacts();
  reader = await startReader(provisioner);
  await startSeat(provisioner);
  await seatFiles(reader);
} catch (error) {
  check("the seat's file route ran to completion", false, (error as Error).stack ?? String(error));
} finally {
  await stopSeat();
  await reader?.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  await daemon?.close().catch(() => {});
  await release();
}
finish();
