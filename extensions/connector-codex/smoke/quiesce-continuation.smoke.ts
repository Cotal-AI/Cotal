import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { clientExchange, CotalEndpoint, dmDurable, dmDurableConfig, dmStream, isReachable, mintLifecycleUid, presenceBucket, type ControlEndpoint, type LaunchOpts } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { codexConnector } from "../src/extension.js";

if (process.platform === "win32") skipSuite("managed Codex agents are POSIX-only");
const { check, finish } = createSuite();
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const fixtureHost = fileURLToPath(new URL("./fixtures/sleep-host.ts", import.meta.url));
const fake = fileURLToPath(new URL("./fake-codex.mjs", import.meta.url));
const nativeBin = process.env.SMOKE_NATIVE_CODEX_BIN;
const bin = nativeBin ?? join(dir, "fake-codex");
if (!nativeBin) writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
// A saved placeholder API-key login, the only kind Codex's app-server reads. No cell starts a model turn.
const operatorHome = join(dir, "placeholder-login");
mkdirSync(operatorHome, { mode: 0o700 });
writeFileSync(join(operatorHome, "auth.json"), JSON.stringify({ auth_mode: "apikey", OPENAI_API_KEY: "test-placeholder" }), { mode: 0o600 });
const opts = { space: "codexsleep", name: "sleeper", id: "sleeper", lifecycleUid: mintLifecycleUid(), workspaceRoot: dir, servers, events: false } satisfies LaunchOpts;
const artifacts: string[] = [];
const log = join(dir, "codex.jsonl");
const turnEnd = join(dir, "turn-end");
const background = join(dir, "background.json");
const peerId = `local.${opts.id}`;
const sender = new CotalEndpoint({ space: opts.space, servers, card: { name: "sender", id: "sender", kind: "agent" }, channels: [] });
sender.on("error", () => {});
let child: ChildProcess | undefined;
let observer: NatsConnection | undefined;
let output = "";

interface JournalRow { ev: string; pid?: number; threadId?: string; thread?: string; argv?: string[]; method?: string; params?: { input?: { text?: string }[]; threadId?: string } }
function journal(): JournalRow[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as JournalRow);
}
function startedWith(text: string): number {
  return journal().filter((row) => row.method === "turn/start" && row.params?.input?.some((part) => part.text?.includes(text))).length;
}

async function waitFor<T>(description: string, probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  const deadline = Date.now() + 15_000;
  do {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(50);
  } while (Date.now() < deadline);
  throw new Error(`timeout waiting for ${description}\n${output}`);
}

function launch(target: LaunchOpts = opts, extra: NodeJS.ProcessEnv = {}, terminal = false) {
  const spec = codexConnector.buildLaunch(target);
  artifacts.push(...(spec.artifacts ?? []));
  output = "";
  const shellQuote = (part: string) => `'${part.replaceAll("'", "'\\''")}'`;
  const command = terminal ? "script" : spec.command;
  const args = terminal ? ["-eqc", `stty rows 40 cols 120 && exec ${[spec.command, ...spec.args].map(shellQuote).join(" ")}`, "/dev/null"]
    : nativeBin ? spec.args : [fixtureHost];
  child = spawn(command, args, {
    cwd: dir,
    env: {
      ...spec.env, COTAL_CODEX_BIN: bin, COTAL_CODEX_TUI: "0", COTAL_HOME: join(dir, "mesh-home"),
      CODEX_HOME: operatorHome, OPENAI_BASE_URL: "http://127.0.0.1:1/v1",
      FAKE_CODEX_ROLLOUT: "1", FAKE_CODEX_LOG: log, FAKE_CODEX_END_MARK: turnEnd, FAKE_CODEX_SLEEP_TEST: "1", FAKE_CODEX_BACKGROUND: background,
      ...(terminal ? { TERM: "xterm-256color", COTAL_CODEX_TUI: "1" } : {}), ...extra,
    },
    stdio: [terminal ? "pipe" : "ignore", "pipe", "pipe", "ipc"],
  });
  child.stdout?.on("data", (chunk) => { output += String(chunk); });
  child.stderr?.on("data", (chunk) => { output += String(chunk); });
  assert(spec.control && spec.sessionStatePath);
  return { control: spec.control, state: spec.sessionStatePath, child };
}

type Seat = ReturnType<typeof launch>;
function control(ep: ControlEndpoint, op: string, more: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const socket = connectSocket(ep.path);
    const timer = setTimeout(() => socket.destroy(new Error(`control ${op} timed out`)), 4_000);
    socket.on("close", () => clearTimeout(timer));
    socket.on("error", reject);
    socket.on("connect", () => clientExchange(socket, ep, { op, ...more }, (result) => {
      socket.destroy();
      if (!result.ok) reject(new Error(result.reason));
      else resolve(JSON.parse(result.reply) as Record<string, unknown>);
    }, { maxReplyBytes: 16_384 }));
  });
}

async function ipc(seat: Seat, message: string): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => { seat.child.off("message", receive); reject(new Error(`fixture ${message} timed out`)); }, 8_000);
    const receive = (reply: unknown) => { clearTimeout(timeout); resolve(reply as Record<string, unknown>); };
    seat.child.once("message", receive);
    seat.child.send(message);
  });
}

function ready(seat: Seat): Promise<string> {
  return waitFor("Codex host readiness", async () => {
    if (seat.child.exitCode !== null) throw new Error(`host exited ${seat.child.exitCode}\n${output}`);
    const reply = await control(seat.control, "session").catch(() => undefined);
    return typeof reply?.sessionId === "string" ? reply.sessionId : undefined;
  });
}

function state(sessionId: string, status: "running" | "quit") {
  return { version: 1, sessionId, status };
}
function quitMarker(seat: Seat, sessionId: string): string {
  const marker = `${JSON.stringify(state(sessionId, "quit"))}\n`;
  writeFileSync(seat.state, marker);
  return marker;
}

async function stopped(seat: Seat): Promise<number> {
  return waitFor("host process exit", () => seat.child.exitCode ?? undefined);
}

async function cleanStop(seat: Seat, sessionId: string): Promise<void> {
  check("authenticated shutdown accepted", (await control(seat.control, "shutdown")).ok === true);
  check("shutdown exited cleanly and retained the quit checkpoint", await stopped(seat) === 0 && readFileSync(seat.state, "utf8") === `${JSON.stringify(state(sessionId, "quit"))}\n`);
}

async function shortAckWait(): Promise<void> {
  const stream_name = dmStream(opts.space);
  const config = dmDurableConfig(opts.space, "local", opts.id, opts.lifecycleUid, { ackWaitMs: 1_000, inactiveThresholdMs: 600_000 });
  const reply = (await observer!.request(`$JS.API.CONSUMER.DURABLE.CREATE.${stream_name}.${config.durable_name}`, JSON.stringify({ stream_name, config }))).json<{ error?: unknown }>();
  assert.equal(reply.error, undefined, JSON.stringify(reply));
}

async function consumer() {
  const stream = dmStream(opts.space);
  const name = dmDurable("local", opts.id, opts.lifecycleUid);
  const info = (await observer!.request(`$JS.API.CONSUMER.INFO.${stream}.${name}`, "")).json<{ num_ack_pending: number; num_pending: number }>();
  assert.equal(typeof info.num_ack_pending, "number");
  return info;
}

async function presence(): Promise<{ seq: number; status: string }> {
  const bucket = presenceBucket(opts.space);
  const info = (await observer!.request(`$JS.API.STREAM.MSG.GET.KV_${bucket}`, JSON.stringify({ last_by_subj: `$KV.${bucket}.${peerId}` }))).json<{ message: { seq: number; data: string } }>();
  const status = (JSON.parse(Buffer.from(info.message.data, "base64").toString("utf8")) as { status: string }).status;
  return { seq: info.message.seq, status };
}

async function refuse(seat: Seat, reason: RegExp, marker: string): Promise<void> {
  const reply = await control(seat.control, "quiesce");
  check(`quiesce refuses ${reason} without latching or changing the checkpoint`, reply.ok === false && reason.test(String(reply.reason)) && (await ipc(seat, "latch")).quiesced === false && readFileSync(seat.state, "utf8") === marker, reply);
}

/** What a sleep check beside the session answers. */
const sleepCheck = async (seat: Seat) => (await control(seat.control, "session", { sleep: true })).sleep as { ok: boolean; reason?: string; sessionId?: string; background?: string } | undefined;

/** Work that Codex goes on with after its turn refuses a sleep, and the check says what Codex reports. */
async function exerciseBackground(seat: Seat, thread: string, marker: string): Promise<void> {
  const child = (type: string, parentThreadId = thread) => ({ id: "child", parentThreadId, status: { type } });
  check("a caller that did not ask about sleep gets the session alone", !("sleep" in await control(seat.control, "session")));
  check("a Codex that lists no background work leaves it unknown", (await sleepCheck(seat))?.background === "unknown");
  for (const [work, reason] of [
    [{ terminals: [{ processId: "1" }] }, /a background command is running/],
    [{ loaded: ["child"], children: [child("active")] }, /a background task is running/],
    // A finished subagent's command is listed under the subagent's own thread.
    [{ loaded: ["child"], children: [child("idle")], childTerminals: [{ processId: "2" }] }, /a background command is running/],
  ] as const) {
    writeFileSync(background, JSON.stringify(work));
    const asked = await sleepCheck(seat);
    check(`the sleep check answers ${reason}`, asked?.ok === false && reason.test(asked.reason ?? ""), asked);
    await refuse(seat, reason, marker);
  }
  for (const [what, work, said] of [
    ["no work", {}, "none"],
    ["a subagent that has finished", { loaded: ["child"], children: [child("idle")] }, "none"],
    ["a loaded thread it does not name as its child", { loaded: ["stranger"] }, "unknown"],
    ["a child of another thread", { loaded: ["child"], children: [child("active", "stranger")] }, "unknown"],
  ] as const) {
    writeFileSync(background, JSON.stringify(work));
    const asked = await sleepCheck(seat);
    check(`Codex with ${what} could sleep, background ${said}`, asked?.ok === true && asked.sessionId === thread && asked.background === said, asked);
  }
  check("no sleep check latched the gate or changed the checkpoint", (await ipc(seat, "latch")).quiesced === false && readFileSync(seat.state, "utf8") === marker);
  rmSync(background);
}

async function exerciseGate(seat: Seat, thread: string): Promise<void> {
  const marker = quitMarker(seat, thread);
  await assert.rejects(control({ ...seat.control, token: randomBytes(32).toString("base64url") }, "quiesce"), /holds the key/);
  check("wrong control key cannot latch or change the file", (await ipc(seat, "latch")).quiesced === false && readFileSync(seat.state, "utf8") === marker);
  await sender.unicast(peerId, "WAITEND first-live-turn");
  await waitFor("busy Codex turn", async () => (await presence()).status === "working" || undefined);
  await refuse(seat, /turn.*in flight/, marker);
  writeFileSync(turnEnd, "end");
  await waitFor("turn completion", async () => (await consumer()).num_ack_pending === 0 && (await presence()).status === "idle" || undefined);

  await exerciseBackground(seat, thread, marker);

  await ipc(seat, "hold");
  await refuse(seat, /holding workflow turn/, marker);
  await ipc(seat, "release");
  await ipc(seat, "poll");
  await refuse(seat, /turn pull in flight/, marker);
  await ipc(seat, "settle");

  rmSync(seat.state);
  mkdirSync(seat.state);
  const writeFailed = await control(seat.control, "quiesce");
  check("checkpoint write failure leaves the gate down", writeFailed.ok === false && /rename|directory/i.test(String(writeFailed.reason)) && (await ipc(seat, "latch")).quiesced === false && statSync(seat.state).isDirectory(), writeFailed);
  rmSync(seat.state, { recursive: true });
  await sender.unicast(peerId, "live-after-write-refusal");
  await waitFor("delivery after refused write", async () => startedWith("live-after-write-refusal") === 1 && (await consumer()).num_ack_pending === 0 && (await presence()).status === "idle" || undefined);

  const held = await control(seat.control, "quiesce");
  check("idle gate returns the seat's thread and persisted rollout", held.ok === true && held.sessionId === thread && typeof held.sessionFile === "string" && existsSync(held.sessionFile) && (await ipc(seat, "latch")).quiesced === true, held);
  const repeatedMarker = quitMarker(seat, thread);
  check("already-quiesced retry is read-only", (await control(seat.control, "quiesce")).sessionId === thread && readFileSync(seat.state, "utf8") === repeatedMarker);
  const before = await presence();
  await sender.unicast(peerId, "held-before-reconnect");
  await waitFor("first deferred DM pending ack", async () => (await consumer()).num_ack_pending === 1 || undefined);
  check("quiesced MeshAgent rebinds to the same broker", (await ipc(seat, "reconnect")).ok === true);
  await sender.unicast(peerId, "held-after-reconnect");
  await waitFor("two deferred DMs pending ack", async () => (await consumer()).num_ack_pending === 2 || undefined);
  await sleep(2_250);
  check("quiesce holds both DMs unacked and suppresses presence across reconnect and heartbeat", (await consumer()).num_ack_pending === 2 && before.seq === (await presence()).seq && startedWith("held-before-reconnect") === 0 && startedWith("held-after-reconnect") === 0);
  check("unquiesce lifts the authenticated gate", (await control(seat.control, "unquiesce")).ok === true && (await ipc(seat, "latch")).quiesced === false);
  await waitFor("both held DMs delivered and acked", async () => startedWith("held-before-reconnect") === 1 && startedWith("held-after-reconnect") === 1 && (await consumer()).num_ack_pending === 0 || undefined);
  check("unquiesce publishes fresh presence and resumes delivery", (await presence()).seq > before.seq);
}

async function exerciseShutdown(seat: Seat, thread: string): Promise<void> {
  rmSync(turnEnd, { force: true });
  await sender.unicast(peerId, "WAITEND at-shutdown");
  await waitFor("turn active before shutdown", async () => (await presence()).status === "working" || undefined);
  check("authenticated shutdown accepted while active", (await control(seat.control, "shutdown")).ok === true);
  await waitFor("shutdown interrupt in flight", () => journal().some((row) => row.method === "turn/interrupt") || undefined);
  await refuse(seat, /shutting down/, `${JSON.stringify(state(thread, "quit"))}\n`);
  writeFileSync(turnEnd, "end");
  check("shutdown exited without rewriting quit", await stopped(seat) === 0 && readFileSync(seat.state, "utf8") === `${JSON.stringify(state(thread, "quit"))}\n`);
}

async function exactRelaunch(thread: string, mode: "continueSession" | "reopenSession") {
  const first = journal().length;
  const seat = launch({ ...opts, [mode]: thread });
  check(`${mode} opens the recorded thread`, await ready(seat) === thread && JSON.parse(readFileSync(seat.state, "utf8")).sessionId === thread);
  if (!nativeBin) {
    const rpc = journal().slice(first);
    check(`${mode} sends thread/resume without a new thread or primer`, rpc.some((row) => row.method === "thread/resume" && row.params?.threadId === thread) && !rpc.some((row) => row.method === "thread/start" || row.method === "thread/inject_items"));
  }
  await cleanStop(seat, thread);
}

async function refusesTarget(target: LaunchOpts, reason: RegExp, extra: NodeJS.ProcessEnv = {}) {
  const first = journal().length;
  const seat = launch(target, extra);
  check(`invalid exact target fails without joining or writing a checkpoint (${reason})`, await stopped(seat) === 1 && !existsSync(seat.state) && !output.includes("ready — space=") && reason.test(output), output);
  if (!nativeBin) check("refusal never falls back to thread/start", journal().slice(first).some((row) => row.method === "thread/resume") && !journal().slice(first).some((row) => row.method === "thread/start"));
}

async function exerciseAppServerCrash(): Promise<void> {
  const first = journal().length;
  const events = () => journal().slice(first);
  const seat = launch({ ...opts, name: "crash", id: "crash" }, { FAKE_CODEX_DIE_ON_ACCOUNT: join(dir, "startup-crash") });
  const thread = await ready(seat);
  const boot = events();
  const died = boot.findIndex((row) => row.ev === "diedBeforeReady");
  const original = boot[died]?.thread;
  const resumes = (rpc: JournalRow[]) => rpc.some((row) => row.method === "thread/resume" && row.params?.threadId === thread);
  const checkpointMatches = () => readFileSync(seat.state, "utf8") === `${JSON.stringify(state(thread, "running"))}\n`;
  check("startup crash happened after the initial rollout was saved, before recovery",
    died > 0 && !!original && boot.slice(0, died).some((row) => row.ev === "rollout" && row.thread === original));
  check("a crash before readiness resumes the primed thread and checkpoints its ID",
    thread === original && checkpointMatches() && resumes(boot) && boot.filter((row) => row.method === "thread/start").length === 1,
    { original, recovered: thread });

  const app = events().findLast((row) => row.ev === "argv" && row.argv?.[0] === "app-server");
  assert(app?.pid);
  const cursor = journal().length;
  process.kill(app.pid, "SIGKILL");
  await waitFor("live app-server replacement to open a thread", () => journal().slice(cursor).find((row) => row.method === "thread/resume" || row.method === "thread/start"));
  await waitFor("replacement Codex host ready", () => (output.match(/app-server restarted — thread/g)?.length === 2) || undefined);
  const rpc = journal().slice(cursor);
  check("a crash after readiness keeps the checkpoint and resumes without starting or priming again",
    await ready(seat) === thread && checkpointMatches() && resumes(rpc) && !rpc.some((row) => row.method === "thread/start" || row.method === "thread/inject_items"));
  await cleanStop(seat, thread);
}

function pidExited(pid: number): boolean {
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
  return false;
}

async function exercisePrimerCrash(): Promise<void> {
  const first = journal().length;
  const seat = launch({ ...opts, name: "primercrash", id: "primercrash" }, { FAKE_CODEX_DIE_ON_PRIMER: join(dir, "primer-crash") });
  const thread = await ready(seat);
  const rpc = journal().slice(first);
  const died = rpc.findIndex((row) => row.ev === "diedDuringPrimer");
  const original = rpc[died]?.thread;
  check("a crash after the rollout write but before the primer reply resumes that rollout",
    died > 0 && thread === original && rpc.slice(0, died).some((row) => row.ev === "rollout" && row.thread === original) &&
      rpc.slice(died).some((row) => row.method === "thread/resume" && row.params?.threadId === original) &&
      rpc.filter((row) => row.method === "thread/inject_items").length === 1, { original, recovered: thread });
  await cleanStop(seat, thread);
}

async function exerciseTui(): Promise<void> {
  const first = journal().length;
  const lateTurn = join(dir, "late-tui-turn");
  const seat = launch({ ...opts, name: "tui", id: "tui" }, { COTAL_CODEX_TUI: "1", FAKE_CODEX_TUI_ATTACH: "1", FAKE_CODEX_LATE_TURN: lateTurn });
  const thread = await ready(seat);
  const attached = () => journal().slice(first).filter((row) => row.ev === "tuiAttached");
  await waitFor("writable TUI attached", () => attached()[0]);
  const marker = quitMarker(seat, thread);
  writeFileSync(lateTurn, "native turn accepted during detach");
  await refuse(seat, /did not confirm an idle thread/, marker);
  const ui = await waitFor("TUI restored after refusal", () => attached()[1]);
  check("refusal restored the TUI to the same thread", ui.threadId === thread);
  rmSync(lateTurn);
  const reply = await control(seat.control, "quiesce");
  check("idle attached TUI exits before the gate latches", reply.ok === true && pidExited(ui.pid!) && (await ipc(seat, "latch")).quiesced === true && journal().slice(first).some((row) => row.method === "thread/read"));
  check("attached seat unquiesces", (await control(seat.control, "unquiesce")).ok === true);
  const replacement = await waitFor("TUI reattached", () => attached()[2]);
  check("reattached TUI uses the same native thread", replacement.threadId === thread);
  await cleanStop(seat, thread);
}

async function exerciseStubbornTui(label: string, term: string): Promise<void> {
  const first = journal().length;
  const seat = launch({ ...opts, name: label, id: label }, { COTAL_CODEX_TUI: "1", FAKE_CODEX_TUI_ATTACH: "1", FAKE_CODEX_TUI_TERM: term });
  const thread = await ready(seat);
  const events = () => journal().slice(first);
  const attached = () => events().filter((row) => row.ev === "tuiAttached");
  const tui = await waitFor(`${label} TUI attached`, () => attached()[0]);
  assert(tui.pid);
  const reply = await control(seat.control, "quiesce");
  check(`${label} TUI is reaped before quiesce succeeds`,
    events().some((row) => row.ev === "tuiTerm" && row.pid === tui.pid) && reply.ok === true && pidExited(tui.pid) &&
      (await ipc(seat, "latch")).quiesced === true && events().some((row) => row.method === "thread/read"), reply);
  check(`${label} TUI can unquiesce`, (await control(seat.control, "unquiesce")).ok === true && (await ipc(seat, "latch")).quiesced === false);
  if (reply.ok === true) {
    const restored = await waitFor(`${label} TUI reattached`, () => attached()[1]);
    check(`${label} TUI returns to the same thread with a different process`, restored.threadId === thread && restored.pid !== tui.pid && attached().length === 2);
  }
  await cleanStop(seat, thread);
}

async function exerciseNativeTui(): Promise<void> {
  const seat = launch({ ...opts, name: "native_tui", id: "native_tui" }, {}, true);
  const thread = await ready(seat);
  const entries = () => output.split("\x1b[?1049h").length - 1;
  await waitFor("native Codex TUI entering the alternate screen", () => entries() === 1 || undefined);
  const sleeping = await control(seat.control, "quiesce");
  check("native idle attached TUI can quiesce with the exact persisted thread", sleeping.ok === true && sleeping.sessionId === thread && typeof sleeping.sessionFile === "string" && existsSync(sleeping.sessionFile) && seat.child.exitCode === null, sleeping);
  check("native attached seat unquiesces", (await control(seat.control, "unquiesce")).ok === true);
  await waitFor("native Codex TUI re-entering the alternate screen", () => entries() === 2 || undefined);
  check("reattached native TUI keeps the thread", (await control(seat.control, "session")).sessionId === thread);
  await cleanStop(seat, thread);
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await sender.start();
  observer = await connect({ servers });
  if (!nativeBin) await shortAckWait();
  const seat = launch(opts, nativeBin ? {} : { FAKE_CODEX_MCP_SLOW: "700", FAKE_CODEX_INTERRUPT_DELAY: "1000" });
  if (!nativeBin) {
    await waitFor("Codex control socket before readiness", () => existsSync(seat.control.path) || undefined);
    const premature = await control(seat.control, "quiesce");
    check("quiesce refuses before native readiness without checkpointing", premature.ok === false && /not ready/.test(String(premature.reason)) && !existsSync(seat.state), premature);
  }
  const thread = await ready(seat);
  check("ready thread has an owner-private Manager checkpoint", readFileSync(seat.state, "utf8") === `${JSON.stringify(state(thread, "running"))}\n` && (statSync(seat.state).mode & 0o777) === 0o600);
  if (nativeBin) {
    const sleeping = await control(seat.control, "quiesce");
    check("native idle quiesce returns the exact thread and rollout", sleeping.ok === true && sleeping.sessionId === thread && typeof sleeping.sessionFile === "string" && existsSync(sleeping.sessionFile), sleeping);
    await cleanStop(seat, thread);
  } else {
    await exerciseGate(seat, thread);
    await exerciseShutdown(seat, thread);
  }
  await exactRelaunch(thread, "continueSession");
  await exactRelaunch(thread, "reopenSession");
  await refusesTarget({ ...opts, reopenSession: randomUUID() }, /no rollout|not found|not exist/i);
  if (!nativeBin) {
    await refusesTarget({ ...opts, continueSession: thread }, /returned thread.*expected/, { FAKE_CODEX_WRONG_RESUME: "1" });
    await exerciseAppServerCrash();
    await exercisePrimerCrash();
    await exerciseTui();
    await exerciseStubbornTui("slowtui", "1800");
    await exerciseStubbornTui("ignoringtui", "ignore");
  } else if (process.env.SMOKE_NATIVE_CODEX_TUI === "1") await exerciseNativeTui();
} finally {
  if (child) await killAndAwaitExit(child);
  await observer?.close();
  await sender.stop();
  await killAndAwaitExit(broker);
  releaseBroker();
  for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
}
finish();
