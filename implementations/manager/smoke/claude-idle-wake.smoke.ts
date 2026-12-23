/**
 * Observation for a managed Claude Code seat that reaches its input screen without the development-
 * channels prompt. The scripted Claude starts the real connector and hook relay but ignores channel
 * notifications, as a session whose channel was not admitted does. This mode records counts only and
 * makes no assertion about them.
 *
 * Run: pnpm tsx implementations/manager/smoke/claude-idle-wake.smoke.ts --observe
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, createSpaceAuth, mintCreds, mintLifecycleUid, newIdentity, provisionAgent, setupSpaceStreams } from "@cotal-ai/core";
import { authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (!process.argv.includes("--observe")) throw new Error("this observation runs only with --observe");
if (process.platform !== "linux") throw new Error("the scripted Claude observation needs the Linux pty runtime");

type LogEntry = { hook?: string; channel?: unknown };
const here = dirname(fileURLToPath(import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-claude-idle-wake-")));
const space = `claude-idle-${randomUUID().slice(0, 8)}`;
let broker: Awaited<ReturnType<typeof bootBroker>> | undefined;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let manager: Manager | undefined;
let provisioner: CotalEndpoint | undefined;
let peer: CotalEndpoint | undefined;

const entries = (): LogEntry[] => {
  const path = join(root, "claude-log.jsonl");
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry);
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(probe: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (probe()) return true;
  return false;
}

try {
  const home = join(root, "home"), profile = join(root, "profile"), bin = join(root, "bin");
  for (const dir of [home, profile, bin, join(root, ".cotal", "agents")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const claude = join(bin, "claude");
  writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${join(here, "claude-session-proof-seat.mjs")}" "$@"\n`);
  chmodSync(claude, 0o700);
  writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
  const name = "idle-no-channel-seat";
  writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\n---\nClaude seat.\n`);
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal-home"), PATH: [bin, process.env.PATH ?? ""].join(delimiter) });
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];

  const auth = await createSpaceAuth(space);
  broker = await bootBroker(auth);
  saveSpaceAuth(authDir(root), auth);
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
  await manager.start();
  provisioner = new CotalEndpoint({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), card: { name: "prov", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  await provisioner.start();
  const identity = newIdentity(), lifecycleUid = mintLifecycleUid();
  const creds = await provisionAgent(provisioner, auth, identity, { subscribe: [], allowSubscribe: [], allowPublish: [], role: "worker", lifecycleUid });
  peer = new CotalEndpoint({ space, servers: broker.servers, creds, lifecycleUid, card: { id: identity.id, name: "peer", kind: "agent" }, consume: false });
  peer.on("error", () => {});
  await peer.start();

  const started = await manager.startAgent({ name, agent: "claude", events: false });
  const target = () => peer!.getRoster().find((row) => row.card.name === name);
  const online = await until(() => target()?.status === "idle", 30_000);
  const before = entries().filter((entry) => entry.hook === "UserPromptSubmit").length;
  if (target()) await peer.unicastAttributed(target()!.card.id, "observation-message");
  await wait(2_000);
  const after = entries();
  console.log(JSON.stringify({
    mode: "observation",
    spawnAccepted: started.ok === true,
    startupMarked: started.ok === true && typeof (started.data as { startupNotice?: unknown } | undefined)?.startupNotice === "string",
    online,
    channelNotifications: after.filter((entry) => entry.channel !== undefined).length,
    idleWakePrompts: after.filter((entry) => entry.hook === "UserPromptSubmit").length - before,
  }));
} finally {
  await peer?.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  try { await manager?.stop({ withAgents: true }); } catch { /* not started */ }
  try { await delivery?.stop(); } catch { /* not started */ }
  try { await broker?.stop(); } catch { /* not started */ }
  rmSync(root, { recursive: true, force: true });
}
