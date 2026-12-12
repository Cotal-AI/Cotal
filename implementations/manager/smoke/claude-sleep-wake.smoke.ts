/**
 * A Claude Code seat sleeps and wakes in the same conversation, and a message sent while it slept
 * reaches it after the wake.
 *
 * Live: a JWT-auth scratch broker, the delivery daemon, the real Manager on its pty runtime and the
 * real Claude Code connector, whose launch runs a scripted `claude`
 * (claude-session-proof-seat.mjs) under a private HOME. That script answers the channels gate,
 * starts the launch's real `cotal` MCP server, drives the plugin's real hook relay, and logs its
 * argv and every hook reply to `claude-log.jsonl` in the workspace.
 *
 * Run: pnpm smoke:manager-claude-sleep-wake
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, createSpaceAuth, mintCreds, mintLifecycleUid, newIdentity, provisionAgent, setupSpaceStreams } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "linux") skipSuite("the scripted claude seat runs on the Linux pty runtime");

const here = dirname(fileURLToPath(import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-claude-sleep-")));
const home = join(root, "home"), profile = join(root, "profile"), bin = join(root, "bin");
for (const dir of [home, profile, bin, join(root, ".cotal", "agents")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const claude = join(bin, "claude");
writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${join(here, "claude-session-proof-seat.mjs")}" "$@"\n`);
chmodSync(claude, 0o700);
writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
writeFileSync(join(root, ".cotal", "agents", "dozer.md"), "---\nname: dozer\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nClaude seat.\n");
Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal-home"), PATH: [bin, process.env.PATH ?? ""].join(delimiter) });
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];

let passed = 0, failed = 0;
const check = (label: string, condition: boolean, detail?: unknown): void => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
  if (condition) passed++; else failed++;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until<T>(probe: () => T | undefined | false, ms: number): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) {
    const value = probe();
    if (value) return value;
  }
  return undefined;
}
type LogEntry = { seat?: string; pid?: number; argv?: string[]; hook?: string; reply?: string; channel?: unknown };
/** What one log line is, with no content: its kind, its size and whether it carries `marker`. */
const shape = (e: LogEntry, marker: string): string => {
  const kind = e.argv ? "argv" : e.hook ?? (e.channel !== undefined ? "channel" : "unknown");
  const body = e.reply ?? (e.channel !== undefined ? JSON.stringify(e.channel) : "");
  return `${e.pid}:${kind}:${body.length}${body.includes(marker) ? ":marker" : ""}`;
};
const logEntries = (): LogEntry[] => {
  const path = join(root, "claude-log.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry) : [];
};
const flagOf = (argv: readonly string[] | undefined, name: string): string | undefined => {
  const at = argv?.indexOf(name) ?? -1;
  return at < 0 ? undefined : argv?.[at + 1];
};

const space = `claude-sleep-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const broker = await bootBroker(auth);
saveSpaceAuth(authDir(root), auth);
const manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let peer: CotalEndpoint | undefined;
let provisioner: CotalEndpoint | undefined;
try {
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  await manager.start();
  provisioner = new CotalEndpoint({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner"), card: { name: "prov", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  provisioner.on("error", () => {});
  await provisioner.start();
  const peerId = newIdentity(), peerUid = mintLifecycleUid();
  const peerCreds = await provisionAgent(provisioner, auth, peerId, { subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: peerUid });
  peer = new CotalEndpoint({ space, servers: broker.servers, creds: peerCreds, lifecycleUid: peerUid, card: { id: peerId.id, name: "peer", kind: "agent" }, channels: ["general"], consume: false });
  peer.on("error", () => {});
  await peer.start();

  const spawned = await manager.startAgent({ name: "dozer", agent: "claude", events: false });
  check("the Claude Code seat spawns", spawned.ok === true, spawned);
  const seatRow = () => peer!.getRoster().find((p) => p.card.name === "dozer");
  await until(() => seatRow()?.status === "idle", 30_000);
  const firstArgv = logEntries().find((e) => e.seat === "dozer" && e.argv)?.argv;
  const pinned = flagOf(firstArgv, "--session-id");

  await peer.unicastAttributed(seatRow()!.card.id, "WARMUP_BEFORE_SLEEP");
  await until(() => logEntries().some((e) => e.hook === "UserPromptSubmit" && e.reply?.includes("WARMUP_BEFORE_SLEEP")), 20_000);
  await until(() => seatRow()?.status === "idle", 15_000);

  const slept = await manager.sleep("dozer");
  const sleptData = slept.data as { sessionId?: string; lifecycleUid?: string } | undefined;
  check("sleep succeeds with the session the launch pinned", slept.ok === true && pinned !== undefined && sleptData?.sessionId === pinned, { slept, pinned });
  await until(() => seatRow()?.status === "asleep", 10_000);
  check("peers read the seat as asleep", seatRow()?.status === "asleep", seatRow());

  await peer.unicastAttributed(seatRow()!.card.id, "DM_WHILE_CLAUDE_SLEPT");
  const before = logEntries().length;
  const woke = await manager.wake("dozer");
  const wokeData = woke.data as { sessionId?: string; lifecycleUid?: string; conversation?: string } | undefined;
  check("wake succeeds in the same conversation, session and lifecycle",
    woke.ok === true && wokeData?.conversation === "same" && wokeData.sessionId === pinned && wokeData.lifecycleUid === sleptData?.lifecycleUid, woke);

  const woken = logEntries().slice(before).find((e) => e.seat === "dozer" && e.argv?.includes("--resume"));
  const wokenArgv = woken?.argv;
  const transcript = join(profile, "projects", root.replace(/[^A-Za-z0-9]/g, "-"), `${pinned}.jsonl`);
  check("the woken launch resumes the same transcript by path and does not fork",
    flagOf(wokenArgv, "--resume") === transcript && !(wokenArgv ?? []).includes("--fork-session") && !(wokenArgv ?? []).includes("--session-id"), { wokenArgv, transcript });
  // Only the relaunched program counts: a seat that never slept would take the same message itself. A
  // message waiting when the session starts rides the SessionStart reply, one that arrives later the
  // next UserPromptSubmit; either hands it to the relaunched program.
  const relayed = woken === undefined ? undefined : await until(() => logEntries().find((e) =>
    e.pid === woken.pid && (e.hook === "SessionStart" || e.hook === "UserPromptSubmit") && e.reply?.includes("DM_WHILE_CLAUDE_SLEPT")), 30_000);
  check("the message sent while the seat slept reaches the relaunched program", relayed !== undefined,
    { wokenPid: woken?.pid, carriedBy: relayed?.hook, entries: logEntries().map((e) => shape(e, "DM_WHILE_CLAUDE_SLEPT")) });
  // The Manager appends the notice to the woken seat's persona, which Claude Code receives as the
  // system-prompt file its argv names; the seat is running, so the launch's file is still there.
  const promptFile = flagOf(wokenArgv, "--append-system-prompt-file");
  const prompt = promptFile !== undefined && existsSync(promptFile) ? readFileSync(promptFile, "utf8") : "";
  check("the woken seat's system prompt carries the asleep notice", /You were asleep from \S+ to \S+\./.test(prompt), { promptFile, prompt: prompt.slice(-300) });

  type Stop = (args: Record<string, unknown>, caller: string, admin: boolean) => Promise<{ ok: boolean; error?: string }>;
  const stopped = await (manager as unknown as { opStop: Stop }).opStop({ name: "dozer", graceful: true }, "operator", true);
  check("the woken seat stops cleanly", stopped.ok === true, stopped);
} catch (error) {
  check(`scenario threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  await peer?.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  try { await manager.stop({ withAgents: true }); } catch { /* not started */ }
  try { await delivery?.stop(); } catch { /* not started */ }
  await broker.stop();
  rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 8;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`claude-sleep-wake.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
