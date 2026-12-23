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
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import nodeAssert from "node:assert/strict";
import { authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

const observe = process.argv.includes("--observe");
if (process.platform !== "linux") throw new Error("the scripted Claude observation needs the Linux pty runtime");

type LogEntry = { seat?: string; hook?: string; reply?: string; channel?: unknown; commandWake?: boolean };
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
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
  const names = observe ? ["idle-no-channel-seat"] : ["idle-command-no-channel", "idle-command-channel", "idle-command-delayed", "idle-command-busy", "idle-command-old-no-channel", "idle-command-mismatch-no-channel", "idle-no-channel-mods-off"];
  for (const name of names) writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\n---\nClaude seat.\n`);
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

  const row = (name: string) => peer!.getRoster().find((item) => item.card.name === name);
  const sent = async (name: string, text: string): Promise<void> => {
    const target = row(name);
    assert.ok(target, `${name} is in the roster`);
    await peer!.unicastAttributed(target.card.id, text);
  };
  if (observe) {
    const name = names[0]!;
    const started = await manager.startAgent({ name, agent: "claude", events: false });
    const online = await until(() => row(name)?.status === "idle", 30_000);
    const before = entries().filter((entry) => entry.hook === "UserPromptSubmit").length;
    if (row(name)) await peer.unicastAttributed(row(name)!.card.id, "observation-message");
    await wait(2_000);
    const after = entries();
    console.log(JSON.stringify({ mode: "observation", spawnAccepted: started.ok === true,
      startupMarked: started.ok === true && typeof (started.data as { startupNotice?: unknown } | undefined)?.startupNotice === "string",
      online, channelNotifications: after.filter((entry) => entry.channel !== undefined).length,
      idleWakePrompts: after.filter((entry) => entry.hook === "UserPromptSubmit").length - before }));
  } else {
    const started = new Map<string, Awaited<ReturnType<Manager["startAgent"]>>>();
    for (const name of names) started.set(name, await manager.startAgent({ name, agent: "claude", events: false }));
    for (const name of names.slice(0, 4)) assert.equal(started.get(name)?.ok, true, `${name} starts with a proven idle wake`);
    assert.equal(started.get("idle-command-old-no-channel")?.ok, false);
    assert.match(started.get("idle-command-old-no-channel")?.error ?? "", /older than 2\.1\.330.*Upgrade Claude Code/s);
    assert.equal(started.get("idle-command-mismatch-no-channel")?.ok, false);
    assert.match(started.get("idle-command-mismatch-no-channel")?.error ?? "", /mod is 0\.0\.0-mismatch and the server is .*reload the plugin or restart the session/s);
    assert.equal(started.get("idle-no-channel-mods-off")?.ok, false);
    assert.match(started.get("idle-no-channel-mods-off")?.error ?? "", /command reader did not attach.*Enable Claude Code modules/s);

    for (const name of names.slice(0, 4)) assert.ok(await until(() => row(name)?.status === "idle", 10_000), `${name} is idle`);
    await sent("idle-command-no-channel", "one idle message");
    assert.ok(await until(() => entries().some((entry) => entry.seat === "idle-command-no-channel" && entry.hook === "UserPromptSubmit" && entry.reply?.includes("one idle message")), 10_000));
    const first = entries().filter((entry) => entry.seat === "idle-command-no-channel");
    assert.equal(first.filter((entry) => entry.commandWake).length, 1, "one idle message produces one command wake");
    assert.equal(first.filter((entry) => entry.channel !== undefined).length, 0, "the channel is not a second wake route");

    await sent("idle-command-channel", "reader and channel");
    assert.ok(await until(() => entries().some((entry) => entry.seat === "idle-command-channel" && entry.hook === "UserPromptSubmit" && entry.reply?.includes("reader and channel")), 10_000));
    const both = entries().filter((entry) => entry.seat === "idle-command-channel");
    assert.equal(both.filter((entry) => entry.commandWake).length, 1, "an admitted channel plus a reader still wakes once");
    assert.equal(both.filter((entry) => entry.channel !== undefined).length, 0);

    await sent("idle-command-delayed", "first while wake pending");
    await wait(100);
    await sent("idle-command-delayed", "second while wake pending");
    assert.ok(await until(() => entries().some((entry) => entry.seat === "idle-command-delayed" && entry.hook === "UserPromptSubmit" && entry.reply?.includes("second while wake pending")), 10_000));
    assert.equal(entries().filter((entry) => entry.seat === "idle-command-delayed" && entry.commandWake).length, 1, "a second message joins the in-flight wake");

    await sent("idle-command-busy", "begin busy turn");
    assert.ok(await until(() => entries().some((entry) => entry.seat === "idle-command-busy" && entry.hook === "UserPromptSubmit"), 10_000));
    await sent("idle-command-busy", "arrived while busy");
    assert.ok(await until(() => entries().some((entry) => entry.seat === "idle-command-busy" && entry.hook === "UserPromptSubmit" && entry.reply?.includes("arrived while busy")), 10_000));
    const busy = entries().filter((entry) => entry.seat === "idle-command-busy");
    assert.equal(busy.filter((entry) => entry.commandWake).length, 2, "busy delivery waits for the next turn instead of interrupting");

    type StatusRow = { name: string; startupDiagnostics?: { startupOutcome?: string; promptMatched?: boolean; commandReaderAttached: boolean; harnessVersion?: string; connectorVersion: string } };
    const noChannelRows = (manager as unknown as { list(): StatusRow[] }).list().filter((item) => item.name === "idle-command-no-channel");
    assert.equal(noChannelRows[0]?.startupDiagnostics?.startupOutcome, "ready");
    assert.equal(noChannelRows[0]?.startupDiagnostics?.promptMatched, false);
    assert.equal(noChannelRows[0]?.startupDiagnostics?.commandReaderAttached, true);
    assert.equal(noChannelRows[0]?.startupDiagnostics?.harnessVersion, "2.1.330");
    assert.ok(noChannelRows[0]?.startupDiagnostics?.connectorVersion);
    emitSentinel({ passed: counted.cells(), failed: 0 });
  }
} finally {
  await peer?.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  try { await manager?.stop({ withAgents: true }); } catch { /* not started */ }
  try { await delivery?.stop(); } catch { /* not started */ }
  try { await broker?.stop(); } catch { /* not started */ }
  rmSync(root, { recursive: true, force: true });
}
