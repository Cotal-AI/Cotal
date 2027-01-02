/**
 * The Manager holds a Claude Code seat to the conversation its launch pinned, on every path that
 * claims to continue it, and refuses rather than start an empty conversation in its place.
 *
 *  a. A seat whose first SessionStart names another session than its launch pinned spawns, keeps
 *     running unproved, and refuses sleep. (Before this was held, the Manager stopped such a seat at
 *     spawn because its two proofs disagreed.)
 *  c. A transcript recorded at sleep and gone at wake: the wake refuses by name and the seat stays
 *     asleep.
 *  d. The same after a Manager restart.
 *  g. A launch whose pin the Manager could not read before the program started (the state file was
 *     malformed at that moment; the suite makes it so between the build and the spawn, a real file
 *     state, no product hook) keeps running unarmed and refuses sleep, even once the file is valid and
 *     Claude's own SessionStart names the session; and after a switch inside the seat (`/clear`, with
 *     its ordinary state-file update) sleep is still refused.
 *  f. An ordinary sleep and wake still continues the same conversation, and the same seat after a
 *     switch inside it refuses sleep.
 *  s. `agent-session` names the conversation the hooks last reported: the pinned one while the seat
 *     runs and while it sleeps, and the new one after a switch inside it.
 *
 * A state file rewritten while the seat runs was already refused at sleep before this change, because
 * the seat's quiesce answer and the file disagree, so it has no cell here. A crash is not covered
 * here: no shipped runtime restarts a crashed seat, and claude-crash-recovery.smoke.ts checks the
 * Manager's crash decision over a stand-in handle.
 *
 * Live: a JWT-auth scratch broker, the delivery daemon, the real Manager on its pty runtime and the
 * real Claude Code connector running a scripted `claude` (claude-session-proof-seat.mjs) under a
 * private HOME. The seat's name picks what the scripted program does.
 *
 * Run: pnpm smoke:manager-claude-session-binding
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CotalEndpoint, DEV_OWNER, createSpaceAuth, mintCreds, mintLifecycleUid, newIdentity, provisionAgent, registry, setupSpaceStreams, type Connector, type LaunchOpts } from "@cotal-ai/core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "linux") skipSuite("the scripted claude seat runs on the Linux pty runtime");

const here = dirname(fileURLToPath(import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-claude-binding-")));
const home = join(root, "home"), profile = join(root, "profile"), bin = join(root, "bin");
for (const dir of [home, profile, bin, join(root, ".cotal", "agents")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const claude = join(bin, "claude");
writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${join(here, "claude-session-proof-seat.mjs")}" "$@"\n`);
chmodSync(claude, 0o700);
writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
// Its first setup is finished, so each seat gets a terminal.
writeFileSync(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }), { mode: 0o600 });
const SEATS = ["stray-a", "gone-c", "gone-d", "unpinned-g", "same-f"];
for (const name of SEATS) writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nClaude seat.\n`);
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
type Reply = { ok: boolean; code?: string; error?: string; data?: unknown };
type Row = { handle: { status(): string }; lifecycleUid?: string };
type LogEntry = { seat?: string; pid?: number; argv?: string[]; hook?: string; reply?: string };
const logEntries = (): LogEntry[] => {
  const path = join(root, "claude-log.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry) : [];
};
const launches = (seat: string): LogEntry[] => logEntries().filter((e) => e.seat === seat && e.argv !== undefined);
const flagOf = (argv: readonly string[] | undefined, name: string): string | undefined => {
  const at = argv?.indexOf(name) ?? -1;
  return at < 0 ? undefined : argv?.[at + 1];
};
const projectDir = join(profile, "projects", root.replace(/[^A-Za-z0-9]/g, "-"));

// For seat unpinned-g only: the state file the launch just wrote is made malformed before the Manager
// reads it at spawn, and kept so until the suite restores it. Everything else builds unchanged.
const claudeConnector = registry.resolve<Connector>("connector", "claude");
const realBuild = claudeConnector.buildLaunch.bind(claudeConnector);
const spoiled = new Map<string, string>();
claudeConnector.buildLaunch = (opts: LaunchOpts) => {
  const spec = realBuild(opts);
  if (opts.name === "unpinned-g" && spec.sessionStatePath && !spoiled.has(opts.name)) {
    spoiled.set(opts.name, readFileSync(spec.sessionStatePath, "utf8"));
    writeFileSync(spec.sessionStatePath, "{", { mode: 0o600 });
  }
  return spec;
};
const stateFileOf = (name: string): string | undefined =>
  launches(name)[0]?.argv === undefined ? undefined : join(root, ".cotal", "claude-sessions", `${name}-${rows().get(name)?.lifecycleUid ?? ""}.json`);

const space = `claude-binding-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const broker = await bootBroker(auth);
saveSpaceAuth(authDir(root), auth);
const newManager = () => new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
let manager = newManager();
const rows = () => (manager as unknown as { agents: Map<string, Row> }).agents;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
let peer: CotalEndpoint | undefined;
let provisioner: CotalEndpoint | undefined;

const spawn = async (name: string): Promise<Reply> => manager.startAgent({ name, agent: "claude", events: false });
const seatRow = (name: string) => peer!.getRoster().find((p) => p.card.name === name);
/** A turn through the real hook relay, so the seat writes its transcript. */
const turn = async (name: string, text: string): Promise<void> => {
  await until(() => seatRow(name)?.status === "idle", 30_000);
  await peer!.unicastAttributed(seatRow(name)!.card.id, text);
  await until(() => logEntries().some((e) => e.seat === name && e.hook === "UserPromptSubmit" && e.reply?.includes(text)), 20_000);
  await until(() => seatRow(name)?.status === "idle", 15_000);
};
/** What `agent-session` answers the operator now. */
const sessionNamed = async (name: string): Promise<string | undefined> => {
  const m = manager as unknown as { agents: Map<string, { id: string; lifecycleUid: string }>; commandDispatch: { managerServiceDefs(): { command: string; handler: (ctx: unknown) => Promise<unknown> }[] }; sleepComponent: { asleepEntry(name: string): { record: { agent: { identity: { id: string; lifecycleUid: string } } } } | undefined } };
  const seat = m.agents.get(name) ?? m.sleepComponent.asleepEntry(name)!.record.agent.identity;
  const read = m.commandDispatch.managerServiceDefs().find((def) => def.command === "agent-session")!;
  const answer = await read.handler({ subject: { command: "agent-session", caller: { owner: DEV_OWNER, actor: "operator", uid: mintLifecycleUid() }, target: { mode: "any" } },
    request: { target: { owner: DEV_OWNER, actor: seat.id, lifecycleUid: seat.lifecycleUid } } });
  return (answer as { sessionId?: string }).sessionId;
};
const pinnedOf = (name: string): string | undefined => flagOf(launches(name)[0]?.argv, "--session-id");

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

  // a. The first SessionStart must name the session the launch pinned. Before this was held, the
  // Manager stopped the seat at spawn ("joined, but its exact host session could not be bound"); now
  // the seat spawns, keeps running unproved, and is refused sleep.
  const stray = await spawn("stray-a");
  await until(() => seatRow("stray-a")?.status === "idle", 30_000);
  const strayRunning = rows().get("stray-a")?.handle.status() === "running";
  const straySleep = await manager.sleep("stray-a") as Reply;
  check("a. a seat whose first SessionStart names another session spawns, keeps running unproved, and is refused sleep",
    stray.ok === true && strayRunning && straySleep.ok === false && straySleep.code === "UNSUPPORTED" && rows().get("stray-a")?.handle.status() === "running",
    { stray, strayRunning, straySleep });

  // c. A transcript recorded at sleep is gone at wake.
  await spawn("gone-c");
  await turn("gone-c", "TURN_gone_c");
  const goneSleep = await manager.sleep("gone-c") as Reply;
  rmSync(join(projectDir, `${pinnedOf("gone-c")}.jsonl`), { force: true });
  const beforeGoneWake = launches("gone-c").length;
  const goneWake = await manager.wake("gone-c") as Reply;
  await until(() => seatRow("gone-c")?.status === "asleep", 10_000);
  check("c. a wake whose recorded transcript is gone refuses by name, starts nothing and the seat stays asleep",
    goneSleep.ok === true && goneWake.ok === false && /gone-c/.test(goneWake.error ?? "") && launches("gone-c").length === beforeGoneWake && seatRow("gone-c")?.status === "asleep",
    { goneSleep, goneWake, launches: launches("gone-c").length });

  // d. The same after a Manager restart.
  await spawn("gone-d");
  await turn("gone-d", "TURN_gone_d");
  const goneDSleep = await manager.sleep("gone-d") as Reply;
  await manager.stop({ withAgents: false });
  rmSync(join(projectDir, `${pinnedOf("gone-d")}.jsonl`), { force: true });
  manager = newManager();
  await manager.start();
  const beforeRestartWake = launches("gone-d").length;
  const restartWake = await manager.wake("gone-d") as Reply;
  check("d. after a Manager restart, a wake whose recorded transcript is gone refuses by name and starts nothing",
    goneDSleep.ok === true && restartWake.ok === false && /gone-d/.test(restartWake.error ?? "") && launches("gone-d").length === beforeRestartWake, { goneDSleep, restartWake });

  // g. The pin could not be captured before the program started.
  const unpinned = await spawn("unpinned-g");
  await until(() => seatRow("unpinned-g")?.status === "idle", 30_000);
  const gPath = stateFileOf("unpinned-g");
  const original = spoiled.get("unpinned-g");
  if (gPath && original !== undefined) writeFileSync(gPath, original, { mode: 0o600 });
  await turn("unpinned-g", "TURN_unpinned_g");
  const unpinnedSleep = await manager.sleep("unpinned-g") as Reply;
  check("g1. a seat whose pin was not captured before it started runs, stays unarmed and is refused sleep, though its file and SessionStart agree",
    unpinned.ok === true && rows().get("unpinned-g")?.handle.status() === "running" && unpinnedSleep.ok === false && unpinnedSleep.code === "UNSUPPORTED",
    { unpinned, unpinnedSleep, spoiled: original !== undefined });
  writeFileSync(join(root, "switch-unpinned-g"), "");
  await until(() => logEntries().filter((e) => e.seat === "unpinned-g" && e.hook === "SessionStart").length >= 2, 15_000);
  const switchedSleep = await manager.sleep("unpinned-g") as Reply;
  check("g2. after a switch inside that seat, with its ordinary state-file update, sleep is still refused",
    switchedSleep.ok === false && rows().get("unpinned-g")?.handle.status() === "running", switchedSleep);

  // f. An ordinary sleep and wake still continues the same conversation; a switch inside it then
  // makes sleep refuse.
  await spawn("same-f");
  await turn("same-f", "TURN_same_f");
  const heldRunning = await sessionNamed("same-f");
  const sameSleep = await manager.sleep("same-f") as Reply;
  const heldAsleep = await sessionNamed("same-f");
  const sameWake = await manager.wake("same-f") as Reply;
  const resumed = launches("same-f").at(-1)?.argv;
  check("f1. an ordinary sleep and wake reopens the same conversation by its transcript",
    sameSleep.ok === true && sameWake.ok === true && (sameWake.data as { conversation?: string })?.conversation === "same" &&
      flagOf(resumed, "--resume") === join(projectDir, `${pinnedOf("same-f")}.jsonl`), { sameSleep, sameWake, resumed });
  await until(() => seatRow("same-f")?.status === "idle", 30_000);
  const heldAwake = await sessionNamed("same-f");
  check("s1. the session read names the pinned conversation while the seat runs, sleeps and after its wake",
    heldRunning !== undefined && heldRunning === pinnedOf("same-f") && heldAsleep === heldRunning && heldAwake === heldRunning, { heldRunning, heldAsleep, heldAwake });
  writeFileSync(join(root, "switch-same-f"), "");
  await until(() => logEntries().filter((e) => e.seat === "same-f" && e.hook === "SessionStart").length >= 3, 15_000);
  const heldSwitched = await sessionNamed("same-f");
  check("s2. after a switch inside the seat it names the new conversation", heldSwitched !== undefined && heldSwitched !== heldRunning, { heldRunning, heldSwitched });
  const sameSwitchedSleep = await manager.sleep("same-f") as Reply;
  check("f2. after a switch inside a pinned seat, sleep refuses by name",
    sameSwitchedSleep.ok === false && /same-f/.test(sameSwitchedSleep.error ?? "") && rows().get("same-f")?.handle.status() === "running", sameSwitchedSleep);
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

const EXPECTED_CHECKS = 9;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`claude-session-binding.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
