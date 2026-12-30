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
import { createServer, type Server } from "node:net";
import { connect } from "@nats-io/transport-node";
import { assertControlSocketDir, CONTROL_PROTOCOL_VERSION, CotalEndpoint, createSpaceAuth, DEV_OWNER, epCall, mintCreds, mintLifecycleUid, newIdentity, provisionAgent, serverExchange, setupSpaceStreams, standaloneConnectOpts, type ControlEndpoint } from "@cotal-ai/core";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import nodeAssert from "node:assert/strict";
import { authDir, mintControlInstrument, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { controlWakeStatus, reconcileControlWakeChannel } from "../src/control-wake-status.js";
import { MANAGER_CONTRACTS, MANAGER_ENDPOINT } from "../src/manager-service-contract.js";
import { SeatStart } from "../src/seat-start.js";
import type { SpawnHooks, SpawnOutcome } from "../src/seat-types.js";

const observe = process.argv.includes("--observe");
if (process.platform !== "linux") throw new Error("the scripted Claude observation needs the Linux pty runtime");

type LogEntry = { seat?: string; hook?: string; reply?: string; channel?: unknown; commandWake?: boolean; commandReaderDropped?: boolean; readerGatePresent?: boolean };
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
let spawner: Awaited<ReturnType<typeof connect>> | undefined;

const entries = (): LogEntry[] => {
  const path = join(root, "claude-log.jsonl");
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((line) => JSON.parse(line) as LogEntry);
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(probe: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(100)) if (await probe()) return true;
  return false;
}

type WakeStandIn = { endpoint: ControlEndpoint; server: Server; dropReader(): void; beforeStatus?: () => void; breaksStatus?: boolean };

/** `beforeStatus` runs inside the handler of every status request, before its reply is sealed, so a flag it sets is set before the caller can read that reply.
 *  With `breaksStatus` the connection of a status request closes without a reply, as it does when the program behind it ends. */
function wakeControlStandIn(root: string, name: string, mode: "refused" | "lost"): WakeStandIn {
  const endpoint = { path: join(root, `${name}.sock`), token: randomUUID().replaceAll("-", "").repeat(2), version: CONTROL_PROTOCOL_VERSION };
  let active = true;
  let reader = true;
  assertControlSocketDir(endpoint.path);
  const server = createServer((socket) => serverExchange(socket, endpoint, ({ request, seal }) => {
    const frame = JSON.parse(request) as { op?: unknown; active?: unknown };
    if (frame.op === "wake-channel" && frame.active === false) {
      if (mode === "refused") return void socket.end(seal(JSON.stringify({ ok: false, error: "forced refusal" })).line);
      active = false;
      return void socket.destroy();
    }
    if (frame.op === "wake-status") {
      standIn.beforeStatus?.();
      if (standIn.breaksStatus) return void socket.destroy();
      return void socket.end(seal(JSON.stringify({ ok: true, connectorVersion: "stand-in", channelActive: active,
        commandReaderAttached: reader, commandReaderAwaiting: false })).line);
    }
    socket.end(seal(JSON.stringify({ ok: false })).line);
  }));
  const standIn: WakeStandIn = { endpoint, server, dropReader: () => { reader = false; } };
  server.listen(endpoint.path);
  return standIn;
}

type WakeCheck = { recordIdleWake(managed: unknown, startup: "ready", launchedAt: number, readinessTimeoutMs: number, hooks: SpawnHooks): Promise<{ ok: boolean; error?: string } | undefined> };

/** How a start ends whose idle wake is checked against this stand-in after its startup drew the input screen. */
async function wakeOutcome(control: ControlEndpoint): Promise<SpawnOutcome | undefined> {
  let outcome: SpawnOutcome | undefined;
  const seat = Object.assign(Object.create(SeatStart.prototype), { watchExit() {}, stopAndTrack() {}, deps: { leaseStopping: () => false } }) as WakeCheck;
  await seat.recordIdleWake({ name: "stand-in", control }, "ready", 0, 0, { onOutcome: (o) => { outcome = o; } });
  return outcome;
}

/** How a once start ends whose connector keeps the older rule beside the newer one, after its startup drew the input screen. */
async function olderRuleOnce(): Promise<SpawnOutcome | undefined> {
  let outcome: SpawnOutcome | undefined;
  const seat = Object.assign(Object.create(SeatStart.prototype), { watchExit() {}, endOnceBeforeServe() {}, deps: { leaseStopping: () => false, awaitStartupOutcome: async () => "ready" } }) as
    { onceStartupRefusal(connector: unknown, managed: unknown, launchedAt: number, readinessTimeoutMs: number, hooks: SpawnHooks): Promise<unknown> };
  const connector = { onceNeedsConfirmed: "its startup did not show the channel", idleWakeNeedsConfirmed: "no wake while idle", idleWakeProofRequired: "another wake" };
  await seat.onceStartupRefusal(connector, { name: "stand-in", once: {} }, 0, 0, { onOutcome: (o) => { outcome = o; } });
  return outcome;
}

/** The same check, ended by a despawn of the seat, by the manager's own stop or by the end of the seat's program, with
 *  about ten seconds of its bound left. A number ends it that many ms into the check, for a reader that is awaited.
 *  `"reading"` ends it as the first status request is answered, so the end is in place before any read of the seat's state ends.
 *  `"broken"` breaks every status request and ends it 300 ms after the first one. */
async function stoppedWake(standIn: WakeStandIn, by: "despawn" | "manager" | "program", once: boolean, stopAt: number | "reading" | "broken"): Promise<{ reply: unknown; tookMs: number; done: string[] }> {
  const done: string[] = [];
  let leaseStopping = false, status: "running" | "exited" = "running";
  const handle = { status: () => status, waitForExit: async () => {}, exitInfo: () => ({ code: 1, diagnostic: "the program's last words" }) };
  const managed: { name: string; control: ControlEndpoint; handle: object; once?: object; terminalizing?: boolean; startupDiagnostics?: unknown } = { name: "stand-in", control: standIn.endpoint, handle, ...(once ? { once: {} } : {}) };
  const stop = () => { if (by === "despawn") managed.terminalizing = true; else if (by === "manager") leaseStopping = true; else status = "exited"; };
  const seat = Object.assign(Object.create(SeatStart.prototype), { watchExit() { if (by === "program") done.push("exit watched"); }, stopAndTrack() { done.push("stopped again"); },
    endOnceBeforeServe() { done.push("task ended"); }, deps: { leaseStopping: () => leaseStopping } }) as WakeCheck;
  const began = Date.now();
  let timer = typeof stopAt === "number" ? setTimeout(stop, stopAt) : undefined;
  if (stopAt === "reading") standIn.beforeStatus = stop;
  if (stopAt === "broken") { standIn.breaksStatus = true; standIn.beforeStatus = () => { timer ??= setTimeout(stop, 300); }; }
  try {
    const reply = await seat.recordIdleWake(managed, "ready", began - 25_000, 0, { onOutcome: (o) => { done.push(`outcome ${o.kind}${o.kind === "failed" && o.cause ? ` ${o.cause}` : ""}`); }, onTerminalDeferred: () => { done.push("terminal left to the stop"); } });
    if (by !== "program" && managed.startupDiagnostics !== undefined) done.push("startup recorded");
    return { reply, tookMs: Date.now() - began, done };
  } finally { clearTimeout(timer); standIn.beforeStatus = undefined; standIn.breaksStatus = false; }
}

try {
  const home = join(root, "home"), profile = join(root, "profile"), bin = join(root, "bin");
  for (const dir of [home, profile, bin, join(root, ".cotal", "agents")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const claude = join(bin, "claude");
  writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${join(here, "claude-session-proof-seat.mjs")}" "$@"\n`);
  chmodSync(claude, 0o700);
  writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
  // Its first setup is finished, so each seat gets a terminal.
  writeFileSync(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }), { mode: 0o600 });
  const names = observe ? ["idle-no-channel-seat"] : ["idle-command-no-channel", "idle-command-channel", "idle-command-delayed", "idle-command-busy", "idle-command-old-no-channel", "idle-command-mismatch-no-channel", "idle-no-channel-mods-off", "idle-channel-no-reader", "idle-command-drop-no-channel", "idle-command-late-no-channel", "idle-command-pending-no-channel", "idle-command-pending-unproved-no-channel"];
  const onceNames = observe ? [] : ["idle-command-once-no-channel", "idle-no-channel-once", "idle-command-held-once-no-channel", "idle-command-held-no-channel",
    "idle-command-held-self-no-channel", "idle-command-held-self-once-no-channel", "idle-command-held-parent-no-channel", "idle-command-held-parent-once-no-channel", "idle-command-held-unproved-no-channel", "idle-command-held-first-no-channel", "idle-command-held-ended-no-channel", "idle-command-held-ended-once-no-channel", "idle-command-old-child-no-channel"];
  // Each has a role of its own, so a request can wait for it before it exists.
  const firstNames = observe ? [] : ["first-request", "idle-command-first-request-no-channel"];
  for (const name of firstNames) writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: ${name}\n---\nClaude seat.\n`);
  for (const name of [...names, ...onceNames]) writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\n---\nClaude seat.\n`);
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
    for (const mode of ["refused", "lost"] as const) {
      const standIn = wakeControlStandIn(root, `wake-update-${mode}`, mode);
      await new Promise<void>((resolve) => standIn.server.once("listening", resolve));
      try {
        if (mode === "refused") {
          await assert.rejects(reconcileControlWakeChannel(standIn.endpoint, false), /unconfirmed.*forced refusal.*still reports active/i);
          const refusedWake = await wakeOutcome(standIn.endpoint);
          assert.equal(refusedWake?.kind, "failed", "a refused update fails the start");
          assert.equal("cause" in refusedWake!, false, "a start whose reader is attached is not called unproven");
          standIn.dropReader();
          const after = await controlWakeStatus(standIn.endpoint);
          assert.equal(after.channelActive, true);
          assert.equal(after.commandReaderAttached, false, "a refused update leaves the false-healthy state visible after the reader leaves");
          const unattached = await wakeOutcome(standIn.endpoint);
          assert.equal(unattached?.kind === "failed" ? unattached.cause : unattached?.kind, "wake-not-proven", "without a reader, a Channel that startup did not confirm proves nothing");
        } else {
          assert.equal((await reconcileControlWakeChannel(standIn.endpoint, false)).channelActive, false, "a lost update reply is proved by status read-back");
          assert.equal(await wakeOutcome(standIn.endpoint), undefined, "an attached reader proves the wake");
          standIn.dropReader();
          const unproven = await wakeOutcome(standIn.endpoint);
          assert.equal(unproven?.kind === "failed" ? unproven.cause : unproven?.kind, "wake-not-proven", "with the Channel off and no reader nothing proves the wake");
          const after = await controlWakeStatus(standIn.endpoint);
          assert.equal(after.channelActive, false);
          assert.equal(after.commandReaderAttached, false, "an applied update remains proved after the reader leaves");
          for (const [by, isOnce] of [["despawn", true], ["despawn", false], ["manager", true], ["manager", false]] as const) {
            const stop = await stoppedWake(standIn, by, isOnce, 700);
            assert.deepEqual([stop.reply, stop.done], [{ ok: false, error: "stand-in was stopped before its startup ended" }, ["terminal left to the stop"]],
              `a ${isOnce ? "once" : "standing"} seat stopped by a ${by} stop while its reader is awaited says so and nothing else`);
            assert.ok(stop.tookMs < 5_000, `the stop ends the wait: ${stop.tookMs} ms`);
          }
          for (const isOnce of [true, false]) {
            const end = await stoppedWake(standIn, "program", isOnce, 700);
            assert.deepEqual([end.reply, end.done], [{ ok: false, error: "stand-in: the seat exited before startup confirmation completed. Its last output: the program's last words" }, ["exit watched", ...(isOnce ? ["task ended"] : []), "outcome failed startup-not-confirmed"]],
              `a ${isOnce ? "once" : "standing"} seat whose program ends while its reader is awaited says so and what the program said`);
            assert.ok(end.tookMs < 5_000, `the program's end ends the wait: ${end.tookMs} ms`);
            const broken = await stoppedWake(standIn, "program", isOnce, "broken");
            assert.deepEqual([broken.reply, broken.done], [end.reply, end.done], "a program whose end breaks the check before the runtime reports it is named the same way");
            const cut = await stoppedWake(standIn, "despawn", isOnce, "broken");
            assert.deepEqual([cut.reply, cut.done], [{ ok: false, error: "stand-in was stopped before its startup ended" }, ["terminal left to the stop"]], "a despawn that breaks the check is named as a stop");
          }
          standIn.breaksStatus = true;
          const silent = await wakeOutcome(standIn.endpoint);
          assert.equal(silent?.kind === "failed" ? silent.cause : silent?.kind, "wake-not-proven", "a program that runs on without answering the check has no proven wake");
          standIn.breaksStatus = false;
        }
      } finally { await new Promise<void>((resolve) => standIn.server.close(() => resolve())); }
    }
    const older = await olderRuleOnce();
    assert.equal(older?.kind === "failed" ? older.cause : older?.kind, "startup-not-confirmed", "a connector that needs a confirmed startup to be woken is refused its once spawn");
    const attached = wakeControlStandIn(root, "wake-stop-attached", "lost");
    await new Promise<void>((resolve) => attached.server.once("listening", resolve));
    try {
      for (const isOnce of [true, false]) {
        const stop = await stoppedWake(attached, "despawn", isOnce, "reading");
        assert.deepEqual([stop.reply, stop.done], [{ ok: false, error: "stand-in was stopped before its startup ended" }, ["terminal left to the stop"]],
          `a ${isOnce ? "once" : "standing"} seat stopped while its attached reader is read is not a successful start`);
      }
    } finally { await new Promise<void>((resolve) => attached.server.close(() => resolve())); }
    type LiveAgent = { name: string; id: string; lifecycleUid: string; spawner?: string; terminalizing?: boolean; control?: Parameters<typeof controlWakeStatus>[0]; once?: { ref: { goalId: string } } };
    const liveAgents = (manager as unknown as { agents: Map<string, LiveAgent> }).agents;
    const started = new Map<string, Awaited<ReturnType<Manager["startAgent"]>>>();
    for (const name of names.filter((item) => item !== "idle-command-late-no-channel" && !item.startsWith("idle-command-pending-")))
      started.set(name, await manager.startAgent({ name, agent: "claude", events: false }));
    // Narrow stand-in at the Manager's protected outcome seam: the real scripted seat reaches its
    // input screen and keeps its attached reader, while this one read models a runtime whose outcome
    // is still pending at the Manager's deadline. No PTY confirmation timeout is changed or bypassed.
    const outcomeHost = manager as unknown as { awaitStartupOutcome(a: LiveAgent, ...rest: unknown[]): Promise<string> };
    const readOutcome = outcomeHost.awaitStartupOutcome.bind(manager);
    outcomeHost.awaitStartupOutcome = async (agent, ...rest) => {
      if (agent.name === "idle-command-pending-unproved-no-channel") {
        assert.ok(agent.control);
        await reconcileControlWakeChannel(agent.control, false);
        return "pending";
      }
      return agent.name === "idle-command-pending-no-channel" ? "pending" : readOutcome(agent, ...rest);
    };
    try {
      for (const name of ["idle-command-pending-no-channel", "idle-command-pending-unproved-no-channel"])
        started.set(name, await manager.startAgent({ name, agent: "claude", events: false }));
    }
    finally { outcomeHost.awaitStartupOutcome = readOutcome; }
    const lateStart = manager.startAgent({ name: "idle-command-late-no-channel", agent: "claude", events: false });
    let beforeLateAttach: Awaited<ReturnType<typeof controlWakeStatus>> | undefined;
    assert.ok(await until(async () => {
      const control = liveAgents.get("idle-command-late-no-channel")?.control;
      if (!control) return false;
      beforeLateAttach = await controlWakeStatus(control, 250).catch(() => undefined);
      return beforeLateAttach?.channelActive === false && beforeLateAttach.commandReaderAttached === false && beforeLateAttach.commandReaderAwaiting === true;
    }, 10_000), "the late-reader seat proves Channel off while its reader is awaiting and unattached");
    assert.equal(beforeLateAttach?.channelActive, false);
    assert.equal(beforeLateAttach?.commandReaderAttached, false);
    assert.equal(beforeLateAttach?.commandReaderAwaiting, true);
    assert.ok(entries().some((entry) => entry.seat === "idle-command-late-no-channel" && entry.readerGatePresent === false), "the stand-in started before the suite released its reader gate");
    writeFileSync(join(root, "attach-reader-idle-command-late-no-channel"), "");
    started.set("idle-command-late-no-channel", await lateStart);
    for (const name of names.slice(0, 4)) assert.equal(started.get(name)?.ok, true, `${name} starts with an available idle-wake route`);
    assert.equal(started.get("idle-command-old-no-channel")?.ok, false);
    assert.match(started.get("idle-command-old-no-channel")?.error ?? "", /older than 2\.1\.330.*Upgrade Claude Code/s);
    assert.equal(started.get("idle-command-mismatch-no-channel")?.ok, false);
    assert.match(started.get("idle-command-mismatch-no-channel")?.error ?? "", /mod is 0\.0\.0-mismatch and the server is .*reload the plugin or restart the session/s);
    assert.equal(started.get("idle-no-channel-mods-off")?.ok, false);
    assert.match(started.get("idle-no-channel-mods-off")?.error ?? "", /command reader did not attach.*Enable Claude Code modules/s);
    assert.equal(started.get("idle-channel-no-reader")?.ok, true, "a confirmed Channel needs no command reader");
    assert.equal(started.get("idle-command-drop-no-channel")?.ok, true);
    assert.equal(started.get("idle-command-late-no-channel")?.ok, true, "a reader that attaches inside the existing deadline keeps the seat");
    assert.equal(started.get("idle-command-pending-no-channel")?.ok, true, "a pending startup keeps its prior behavior instead of claiming Channels are off");
    assert.equal(started.get("idle-command-pending-unproved-no-channel")?.ok, true, "a pending startup with neither path stays running without being called proved");
    const retainedPending = (started.get("idle-command-pending-unproved-no-channel")?.data as { startupDiagnostics?: { commandReaderReason?: string } } | undefined)?.startupDiagnostics;
    assert.match(retainedPending?.commandReaderReason ?? "", /proof was not taken/, "the start reply retains the stored pending reason before any live projection");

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

    // A request that waited for a role before any agent had it: the first agent answers it in a turn of its own, by either wake.
    for (const name of firstNames) {
      await peer.anycastAttributed(name, `request for ${name}`);
      const first: Awaited<ReturnType<Manager["startAgent"]>> = await manager.startAgent({ name, agent: "claude", events: false });
      assert.equal(first.ok, true, `${name} starts: ${first.error}`);
      const handed = () => entries().filter((entry) => entry.seat === name && entry.reply?.includes(`request for ${name}`));
      assert.ok(await until(() => handed().length > 0, 20_000), `${name} gets the request that waited for its role`);
      await wait(1_000);
      assert.deepEqual(handed().map((entry) => entry.hook), ["UserPromptSubmit"], `${name} gets it once, in a turn, and not from the session's start`);
      assert.equal(entries().filter((entry) => entry.seat === name && (name === "first-request" ? entry.channel : entry.commandWake) !== undefined).length, 1, `one wake starts the turn of ${name}`);
    }

    // A once task wakes its seat the same way, and a seat that cannot be woken is not handed one.
    const instrument = await mintControlInstrument({ server: broker.servers, space, tlsRequired: false, auth }, "admin");
    const connection = spawner = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds: instrument.creds, tls: false }), maxReconnectAttempts: 0 });
    type Reply = { ok?: boolean; error?: unknown; data?: { result?: { state?: string; data?: { error?: string; reason?: string; requester?: string; cancelledBy?: string; once?: { goalId?: string } } } } };
    const call = async (command: string, args: Record<string, unknown>, more: { id?: string; target?: { mode: "any"; owner: string; actor: string; lifecycleUid: string } } = {}): Promise<Reply> => (await epCall(connection, space, { mode: "one" },
      { endpoint: MANAGER_ENDPOINT, command, contract: MANAGER_CONTRACTS[command], caller: instrument.epCaller, args, ...more }, { deadlineMs: 15_000, currentEpoch: async () => 0 })).reply as Reply;
    const resultOf = async (goalId: string): Promise<NonNullable<Reply["data"]>["result"]> => {
      let result: NonNullable<Reply["data"]>["result"];
      await until(async () => (result = (await call("goal-result", { goalId })).data?.result) !== undefined, 60_000);
      return result;
    };
    const begin = async (name: string, task: Record<string, unknown>): Promise<string> => {
      const id = name.padEnd(43, "x"), accepted = await call("spawn", { name, agent: "claude", cwd: root, events: false, ...task }, { id });
      assert.notEqual(accepted.ok, false, `the spawn of ${name} is accepted: ${JSON.stringify(accepted)}`);
      return id;
    };
    const beginOnce = (name: string) => begin(name, { prompt: `the one task of ${name}`, once: { deadlineMs: 120_000 } });
    const once = async (name: string) => resultOf(await beginOnce(name));
    const handed = (name: string) => entries().filter((entry) => entry.seat === name && entry.reply?.includes(`the one task of ${name}`));
    const task = await once("idle-command-once-no-channel");
    assert.equal(task?.state, "succeeded", `a once seat without a channel starts when its command reader is attached: ${JSON.stringify(task)}`);
    assert.equal((await resultOf(task!.data!.once!.goalId!))?.state, "succeeded", "its task ends with the turn that carried it");
    assert.deepEqual(handed("idle-command-once-no-channel").map((entry) => entry.hook), ["UserPromptSubmit"], "the task is handed over once, by the prompt that woke the seat");
    assert.equal(entries().filter((entry) => entry.seat === "idle-command-once-no-channel" && entry.commandWake).length, 1, "one command wake");
    assert.ok(await until(() => !liveAgents.has("idle-command-once-no-channel"), 20_000), "the seat is stopped after its task");
    const unwoken = await once("idle-no-channel-once");
    assert.equal(unwoken?.state, "failed");
    assert.match(unwoken?.data?.error ?? "", /no proven idle wake.*command reader did not attach.*Enable Claude Code modules/s, "a once seat that nothing can wake names the remedy");
    assert.ok(await until(() => !liveAgents.has("idle-no-channel-once"), 20_000), "and does not keep running");
    assert.equal(handed("idle-no-channel-once").length, 0, "its task was not handed over");

    // A despawn while the reader is still awaited is how the start ends, for a once seat and a standing one.
    const whileAwaited = async (name: string): Promise<LiveAgent> => {
      assert.ok(await until(async () => {
        const control = liveAgents.get(name)?.control;
        const wake = control ? await controlWakeStatus(control, 250).catch(() => undefined) : undefined;
        return wake?.channelActive === false && wake.commandReaderAttached === false;
      }, 20_000), `${name} waits for its reader`);
      return liveAgents.get(name)!;
    };
    const despawn = (agent: LiveAgent) => call("despawn", {}, { target: { mode: "any", owner: DEV_OWNER, actor: agent.id, lifecycleUid: agent.lifecycleUid } });
    const stopWhileAwaited = async (name: string): Promise<LiveAgent> => {
      const agent = await whileAwaited(name);
      assert.equal((await despawn(agent)).ok, true, `${name} is despawned`);
      return agent;
    };
    const heldOnce = await beginOnce("idle-command-held-once-no-channel");
    const stopped = await stopWhileAwaited("idle-command-held-once-no-channel");
    assert.equal((await resultOf(heldOnce))?.state, "cancelled", "a once spawn despawned while its reader is awaited is cancelled, not failed");
    const heldTask = await resultOf(stopped.once!.ref.goalId);
    assert.deepEqual([heldTask?.state, heldTask?.data?.reason, typeof heldTask?.data?.requester], ["cancelled", "despawned", "string"], `its task says who stopped it: ${JSON.stringify(heldTask)}`);
    assert.equal(handed("idle-command-held-once-no-channel").length, 0, "its task was not handed over");
    const heldStart = manager.startAgent({ name: "idle-command-held-no-channel", agent: "claude", events: false });
    await stopWhileAwaited("idle-command-held-no-channel");
    const stoppedAt = Date.now(), heldReply = await heldStart;
    assert.deepEqual([heldReply.ok, heldReply.error], [false, "idle-command-held-no-channel was stopped before its startup ended"], "a standing start says that it was stopped");
    assert.ok(Date.now() - stoppedAt < 5_000, `the stop ends the start: ${Date.now() - stoppedAt} ms`);

    // So does the end of its program, which is not reported as a wake that could not be proved.
    for (const name of ["idle-command-held-ended-no-channel", "idle-command-held-ended-once-no-channel"]) {
      const goal = name.includes("once") ? await beginOnce(name) : await begin(name, {});
      const agent = await whileAwaited(name);
      process.kill((agent as unknown as { handle: { pid: number } }).handle.pid, "SIGTERM");
      const endedAt = Date.now(), ended = await resultOf(goal);
      assert.equal(ended?.state, "failed", `the start of an agent whose program ended fails: ${JSON.stringify(ended)}`);
      assert.match(ended?.data?.error ?? "", /: the seat exited before startup confirmation completed\. Its last output: /, "and names the program's end");
      assert.ok(Date.now() - endedAt < 8_000, `soon after it: ${Date.now() - endedAt} ms`);
      assert.ok(await until(() => !liveAgents.has(name), 20_000), `${name} is gone`);
      if (agent.once) assert.equal((await resultOf(agent.once.ref.goalId))?.state, "cancelled", "its task has ended too");
    }

    // Every other stop of the seat ends its start too, and says why.
    const stops = manager as unknown as { managedPrincipal(a: LiveAgent): string; opStopSelf(caller: string, args: Record<string, unknown>): unknown; reapChildrenOf(parent: string): void; awaitHandleExit(handle: unknown): Promise<void>; assertGoalWriterEpochCurrent(epoch: number): Promise<void> };
    for (const [by, reason, stop] of [
      ["self", "stopped-itself", (a: LiveAgent) => stops.opStopSelf(stops.managedPrincipal(a), {})],
      ["parent", "parent-left", (a: LiveAgent) => { assert.ok(a.spawner, `${a.name} has a parent`); stops.reapChildrenOf(a.spawner); }],
    ] as const) {
      const standing = await begin(`idle-command-held-${by}-no-channel`, {});
      await stop(await whileAwaited(`idle-command-held-${by}-no-channel`));
      const ended = await resultOf(standing);
      assert.deepEqual([ended?.state, ended?.data], ["cancelled", { cancelledBy: "manager", reason }], `a standing start says that it ended because its agent's stop was "${reason}": ${JSON.stringify(ended)}`);
      const onceStart = await beginOnce(`idle-command-held-${by}-once-no-channel`), seat = await whileAwaited(`idle-command-held-${by}-once-no-channel`);
      await stop(seat);
      const onceEnded = await resultOf(onceStart), task = await resultOf(seat.once!.ref.goalId);
      assert.deepEqual([onceEnded?.state, onceEnded?.data?.reason, task?.state, task?.data?.reason], ["cancelled", reason, "cancelled", reason], `a once start and its task say the same: ${JSON.stringify([onceEnded, task])}`);
      assert.ok(await until(() => !liveAgents.has(seat.name), 20_000), `${seat.name} is gone`);
    }
    // A despawn that cannot prove the exit keeps the name, and the start has ended all the same.
    const unprovedStart = await begin("idle-command-held-unproved-no-channel", {}), unprovedSeat = await whileAwaited("idle-command-held-unproved-no-channel");
    const proveExit = stops.awaitHandleExit;
    stops.awaitHandleExit = async () => { throw new Error("the exit was not seen"); };
    try { assert.equal((await despawn(unprovedSeat)).ok, false, "the despawn does not say that the agent is gone"); }
    finally { stops.awaitHandleExit = proveExit; }
    assert.ok(liveAgents.has(unprovedSeat.name), "its name is kept");
    assert.equal((await resultOf(unprovedStart))?.state, "cancelled", "a start whose despawn could not prove the exit still gets its result");
    assert.equal((await despawn(unprovedSeat)).ok, true, "a second despawn proves it");

    // A parent that leaves changes nothing for a start that already ends: by a despawn that waits for the exit, or by its own failed check.
    const firstStart = await begin("idle-command-held-first-no-channel", {}), firstSeat = await whileAwaited("idle-command-held-first-no-channel");
    let seen = (): void => {};
    const exitSeen = new Promise<void>((resolve) => { seen = resolve; });
    stops.awaitHandleExit = async (handle) => { await exitSeen; return proveExit.call(manager, handle); };
    try {
      const despawned = despawn(firstSeat);
      assert.ok(await until(() => liveAgents.get(firstSeat.name)?.terminalizing === true, 10_000), "the despawn waits for the exit");
      stops.reapChildrenOf(firstSeat.spawner!);
      await wait(500);
      seen();
      assert.equal((await despawned).ok, true);
    } finally { seen(); stops.awaitHandleExit = proveExit; }
    const firstEnded = await resultOf(firstStart);
    assert.deepEqual([firstEnded?.state, firstEnded?.data], ["cancelled", { cancelledBy: "despawn" }], `a despawned start says so, also when the parent leaves meanwhile: ${JSON.stringify(firstEnded)}`);
    const currentEpoch = stops.assertGoalWriterEpochCurrent;
    let leftDuringWrite: string | undefined;
    stops.assertGoalWriterEpochCurrent = async (epoch) => {
      const child = liveAgents.get("idle-command-old-child-no-channel");
      if (leftDuringWrite === undefined && child?.terminalizing && child.spawner) {
        stops.reapChildrenOf(leftDuringWrite = child.spawner);
        await wait(500);
      }
      return currentEpoch.call(manager, epoch);
    };
    try {
      const failed = await resultOf(await begin("idle-command-old-child-no-channel", {}));
      assert.ok(leftDuringWrite, "the parent left while the failed check wrote its result");
      assert.equal(failed?.state, "failed", `a failed start says so, also when the parent leaves meanwhile: ${JSON.stringify(failed)}`);
      assert.match(failed?.data?.error ?? "", /older than 2\.1\.330/);
    } finally { stops.assertGoalWriterEpochCurrent = currentEpoch; }

    type StatusRow = { name: string; startupNotice?: string; condition?: { source?: string; message?: string }; presenceIdentityVerified?: boolean; startupDiagnostics?: { startupOutcome?: string; promptMatched?: boolean; commandReaderAttached: boolean; harnessVersion?: string; connectorVersion: string; commandReaderReason?: string } };
    type Managed = { control?: Parameters<typeof controlWakeStatus>[0]; lifecycleUid: string };
    const managerView = manager as unknown as { agents: Map<string, Managed>; ep: { getRoster: () => unknown[]; presenceView: () => unknown }; list(): StatusRow[] };
    const readerGone = async (name: string): Promise<boolean> => {
      if (!entries().some((entry) => entry.seat === name && entry.commandReaderDropped)) return false;
      const control = managerView.agents.get(name)?.control;
      const wake = control ? await controlWakeStatus(control, 250).catch(() => undefined) : undefined;
      return wake?.commandReaderAttached === false && wake.commandReaderAwaiting === false;
    };
    const channelOnly = managerView.list().find((item) => item.name === "idle-channel-no-reader")!;
    assert.equal(channelOnly.startupDiagnostics?.startupOutcome, "confirmed");
    assert.equal(channelOnly.startupDiagnostics?.commandReaderAttached, false);
    assert.equal(channelOnly.startupNotice, undefined);
    const noChannelRows = managerView.list().filter((item) => item.name === "idle-command-no-channel");
    assert.equal(noChannelRows[0]?.startupDiagnostics?.startupOutcome, "ready");
    assert.equal(noChannelRows[0]?.startupDiagnostics?.promptMatched, false);
    assert.equal(noChannelRows[0]?.startupDiagnostics?.commandReaderAttached, true);
    assert.equal(noChannelRows[0]?.startupDiagnostics?.harnessVersion, "2.1.330");
    assert.ok(noChannelRows[0]?.startupDiagnostics?.connectorVersion);
    const late = managerView.list().find((item) => item.name === "idle-command-late-no-channel")!;
    assert.equal(late.startupDiagnostics?.startupOutcome, "ready");
    assert.equal(late.startupDiagnostics?.commandReaderAttached, true);
    assert.equal(late.startupNotice, undefined);
    const lateControl = managerView.agents.get("idle-command-late-no-channel")?.control;
    assert.ok(lateControl);
    const lateWake = await controlWakeStatus(lateControl);
    assert.equal(lateWake.channelActive, false, "the final Channel state remains off after the late reader attaches");
    assert.equal(lateWake.commandReaderAttached, true);
    const pending = managerView.list().find((item) => item.name === "idle-command-pending-no-channel")!;
    assert.equal(pending.startupDiagnostics?.startupOutcome, "pending");
    const pendingControl = managerView.agents.get("idle-command-pending-no-channel")?.control;
    assert.ok(pendingControl);
    const pendingWake = await controlWakeStatus(pendingControl);
    assert.equal(pendingWake.channelActive, true, "pending did not establish a final Channel state");
    assert.equal(pendingWake.commandReaderAttached, true);
    const unproved = managerView.list().find((item) => item.name === "idle-command-pending-unproved-no-channel")!;
    assert.equal(unproved.startupDiagnostics?.startupOutcome, "pending");
    assert.equal(unproved.startupDiagnostics?.commandReaderAttached, false);
    assert.ok(await until(() => managerView.list().find((item) => item.name === "idle-command-pending-unproved-no-channel")?.condition?.source === "claude-idle-wake", 20_000),
      "the pending seat publishes its live idle-wake condition");
    const liveUnproved = managerView.list().find((item) => item.name === "idle-command-pending-unproved-no-channel")!;
    assert.equal(liveUnproved.startupDiagnostics?.commandReaderReason, liveUnproved.condition?.message,
      "the status row projects the current live wake reason");
    const unprovedControl = managerView.agents.get("idle-command-pending-unproved-no-channel")?.control;
    assert.ok(unprovedControl);
    const unprovedWake = await controlWakeStatus(unprovedControl);
    assert.equal(unprovedWake.channelActive, false);
    assert.equal(unprovedWake.commandReaderAttached, false);
    writeFileSync(join(root, "drop-reader-idle-command-drop-no-channel"), "");
    assert.ok(await until(() => readerGone("idle-command-drop-no-channel"), 10_000), "the command server observes its reader leave");
    const dropped = managerView.agents.get("idle-command-drop-no-channel")!;
    assert.ok(await until(() => row("idle-command-drop-no-channel")?.condition?.source === "claude-idle-wake", 60_000),
      `the seat publishes its raw idle-wake condition: ${JSON.stringify(row("idle-command-drop-no-channel")?.condition)}`);
    const raw = row("idle-command-drop-no-channel")!;
    assert.equal(raw.lifecycleUid, dropped.lifecycleUid, "the raw idle-wake condition belongs to this lifecycle");
    assert.match(raw.condition?.message ?? "", /command reader.*channel admission is off/i);
    assert.ok(await until(() => {
      const seen = managerView.ep.getRoster() as Array<{ card: { id: string; name: string }; lifecycleUid?: string; condition?: { source?: string } }>;
      return (managerView.ep.presenceView() as { state?: string }).state === "current" && seen.some((item) =>
        item.card.id === raw.card.id && item.lifecycleUid === dropped.lifecycleUid && item.condition?.source === "claude-idle-wake");
    }, 60_000), `the Manager accepts the exact current raw condition: ${JSON.stringify({ view: managerView.ep.presenceView(), roster: managerView.ep.getRoster() })}`);
    const projected = managerView.list().find((item) => item.name === "idle-command-drop-no-channel")!;
    assert.equal(projected.presenceIdentityVerified, true);
    assert.equal(projected.condition?.source, "claude-idle-wake", `the list row projects the condition: ${JSON.stringify(projected.condition)}`);
    assert.match(projected.startupNotice ?? "", /no proven idle wake/, `the list row projects the notice: ${JSON.stringify(projected.startupNotice)}`);
    writeFileSync(join(root, "drop-reader-idle-command-channel"), "");
    assert.ok(await until(() => readerGone("idle-command-channel"), 10_000), "the command server observes the Channel seat's reader leave");
    assert.ok(managerView.list().some((item) => item.name === "idle-command-channel" && item.startupNotice === undefined && item.condition?.source !== "claude-idle-wake"),
    "an active Channel remains a valid idle wake after its command reader leaves");
    await sent("idle-command-channel", "channel-only wake");
    assert.ok(await until(() => entries().some((entry) => entry.seat === "idle-command-channel" && entry.channel !== undefined) &&
      entries().some((entry) => entry.seat === "idle-command-channel" && entry.hook === "UserPromptSubmit" && entry.reply?.includes("channel-only wake")), 10_000));

    const ep = managerView.ep;
    const realRoster = ep.getRoster.bind(ep), realView = ep.presenceView.bind(ep);
    const ownPresence = (realRoster() as Array<{ card: { id: string; name: string } }>).find((item) => item.card.name === "idle-command-no-channel")!;
    ep.getRoster = () => [{ card: { id: ownPresence.card.id, name: "idle-command-no-channel", kind: "agent", meta: { "ai.cotal.claude.idle-wake": { connectorVersion: "foreign", harnessVersion: "foreign", commandReader: "not-attached" } } },
      lifecycleUid: mintLifecycleUid(), status: "idle", condition: { code: "failed", source: "claude-idle-wake", message: "foreign wake failure", since: Date.now() }, ts: Date.now() }];
    const foreign = managerView.list().find((item) => item.name === "idle-command-no-channel")!;
    assert.equal(foreign.presenceIdentityVerified, false);
    assert.equal(foreign.condition, undefined);
    assert.equal(foreign.startupDiagnostics?.connectorVersion, noChannelRows[0]?.startupDiagnostics?.connectorVersion, "same-name foreign metadata cannot replace retained startup evidence");
    assert.equal(foreign.startupNotice, undefined, "same-name foreign condition cannot invent an idle-wake failure");
    const exact = { ...ownPresence, card: { ...ownPresence.card, meta: { "ai.cotal.claude.idle-wake": { connectorVersion: "live-distinct", harnessVersion: "live-distinct", commandReader: "not-attached" } } },
      condition: { code: "failed", source: "claude-idle-wake", message: "distinct live wake failure", since: Date.now() } };
    ep.getRoster = () => [exact];
    const current = managerView.list().find((item) => item.name === "idle-command-no-channel")!;
    assert.equal(current.presenceIdentityVerified, true);
    assert.equal(current.startupDiagnostics?.connectorVersion, "live-distinct");
    assert.equal(current.startupNotice, "no proven idle wake: distinct live wake failure");
    assert.equal(current.condition?.message, "distinct live wake failure");
    ep.presenceView = () => ({ state: "stale", fresh: false, staleSince: Date.now() });
    const stale = managerView.list().find((item) => item.name === "idle-command-no-channel")!;
    assert.equal(stale.startupDiagnostics?.connectorVersion, noChannelRows[0]?.startupDiagnostics?.connectorVersion, "a stale view retains launch evidence instead of live wake metadata");
    assert.equal(stale.startupNotice, undefined);
    assert.equal(stale.condition, undefined);
    ep.getRoster = realRoster;
    ep.presenceView = realView;
    emitSentinel({ passed: counted.cells(), failed: 0 });
  }
} finally {
  await spawner?.close().catch(() => {});
  await peer?.stop().catch(() => {});
  await provisioner?.stop().catch(() => {});
  try { await manager?.stop({ withAgents: true }); } catch { /* not started */ }
  try { await delivery?.stop(); } catch { /* not started */ }
  try { await broker?.stop(); } catch { /* not started */ }
  rmSync(root, { recursive: true, force: true });
}
