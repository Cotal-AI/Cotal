/**
 * A Claude Code agent keeps a role request for as long as the turn that was shown it runs. Real MeshAgents hold a role
 * on a real JetStream broker with a short ack wait. The shipped hook handler, and the shipped seat without a terminal,
 * run their turns, with this suite as Claude Code.
 *
 * A turn outlasts three ack waits: the broker delivers its request once, and the other holder of the role never gets
 * it. Meanwhile no read, count or wake of the agent sees the request, and a second one that nobody holds still counts.
 * A turn that finished, or that a person stopped, acknowledges it. After a turn that failed, an agent that went away or
 * a Claude Code that ended, the queue hands it out again, and whoever gets it is told that somebody had it before. An
 * agent cut off from the broker goes on working while another one takes the request, and its own end then leaves the
 * other one's copy alone. One whose connection is back within the ack wait keeps the request. A receipt that comes after
 * its turn's end settles the request the way that turn ended, and one that comes a turn later leaves it to the queue.
 *
 * Run: pnpm smoke:claude-role-hold   (needs `nats-server` on PATH; local-only)
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import { MeshAgent, cotalToolSpecs, type AgentConfig, type HookEvent } from "@cotal-ai/connector-core";
import { CotalEndpoint, isReachable, taskDurable, taskStream } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { createClaudeHandle } from "../src/hooks.js";
import type { StructuredPrompts } from "../src/structured-prompts.js";
import { StructuredSeat } from "../src/structured-seat.js";
import type { ClaudeStructuredTransport } from "../src/structured-transport.js";
import { TurnRequests } from "../src/turn-requests.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const until = async (read: () => boolean | Promise<boolean>, ms = 10_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await read()) return true;
  return read();
};
/** Short, so that three of them fit in seconds. A held request is renewed at half of it. */
const ACK_WAIT_MS = 3_000;
const HAD_BEFORE = "This request was handed out before, and part of it may already be done";
const space = "clauderolehold";
const port = await freePort(), servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const agents: MeshAgent[] = [];

function mesh(name: string, role: string, via = servers, ackWaitMs = ACK_WAIT_MS) {
  const config = {
    space, name, id: name.toLowerCase(), kind: "agent", role, servers: via,
    subscribe: [], allowSubscribe: [], allowPublish: [], tls: false, ackWaitMs,
  } as AgentConfig;
  const agent = new MeshAgent(config);
  agent.on("error", () => {});
  agents.push(agent);
  return { agent, config };
}

/** One agent with a terminal: the shipped hook handler over a real MeshAgent. A message that comes while no turn runs
 *  starts one, as the wake does, and the test ends it. */
function seat(name: string, role: string, via?: string, ackWaitMs?: number) {
  const { agent, config } = mesh(name, role, via, ackWaitMs);
  const state = { busy: false, running: true };
  const claude = createClaudeHandle({ running: () => state.running, wakePromptSeen: (spent) => spent });
  /** What each turn was shown at its start. */
  const turns: string[] = [];
  const frame = async (event: string): Promise<{ text: string; receipt: () => void }> => {
    const ev = { hook_event_name: event } as HookEvent;
    const out = (await claude.handle(agent, ev)) as { hookSpecificOutput?: { additionalContext?: string } };
    return { text: out.hookSpecificOutput?.additionalContext ?? "", receipt: () => claude.onReply(ev, true) };
  };
  const hook = async (event: string): Promise<string> => { const { text, receipt } = await frame(event); receipt(); return text; };
  const begin = async (): Promise<void> => {
    if (state.busy) return;
    state.busy = true;
    const text = await hook("UserPromptSubmit");
    if (text) turns.push(text);
    else { await hook("Stop"); state.busy = false; }
  };
  agent.on("incoming", () => void begin());
  agent.on("wake", () => void begin());
  return {
    agent, claude, state, turns, frame, hook, begin,
    got: (text: string) => turns.filter((turn) => turn.includes(text)).length,
    async end(event = "Stop"): Promise<void> { await hook(event); state.busy = false; if (agent.pendingWake() > 0) await begin(); },
    async tool(tool: string, args: Record<string, unknown> = {}): Promise<string> {
      return (await cotalToolSpecs(config, "claude-code").find((spec) => spec.name === tool)!.run(agent, config, args as never)).text;
    },
  };
}

/** The broker as one agent reaches it. `cut` closes its connection and lets none through until `mend`. */
async function line() {
  const open = new Set<Socket>();
  let through = true;
  const server = createServer((near) => {
    if (!through) return void near.destroy();
    const far = createConnection(port, "127.0.0.1");
    for (const [a, b] of [[near, far], [far, near]] as const) {
      open.add(a);
      a.on("error", () => {}).on("close", () => { open.delete(a); b.destroy(); }).pipe(b);
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    servers: `nats://127.0.0.1:${(server.address() as { port: number }).port}`,
    cut() { through = false; for (const socket of open) socket.destroy(); },
    mend() { through = true; },
    close: () => server.close(),
  };
}

const op = new CotalEndpoint({ space, servers, card: { name: "Op", kind: "agent", id: "op" }, channels: [] });
op.on("error", () => {});
const present = (...names: string[]) => until(() => names.every((name) => op.getRoster().some((row) => row.card.name === name)));
let cable: Awaited<ReturnType<typeof line>> | undefined;
let admin: Awaited<ReturnType<typeof connect>> | undefined;

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await op.start();
  admin = await connect({ servers });
  /** The broker's own count for a role: requests handed out and not acknowledged, and how often it handed one out. */
  const queue = async (role: string) => {
    const info = (await admin!.request(`$JS.API.CONSUMER.INFO.${taskStream(space)}.${taskDurable(role)}`, "")).json<{ num_ack_pending: number; delivered: { consumer_seq: number } }>();
    return { unacknowledged: info.num_ack_pending, handedOut: info.delivered.consumer_seq };
  };
  const settled = (role: string) => until(async () => (await queue(role)).unacknowledged === 0, 3_000);

  console.log("[1] a turn that outlasts three ack waits, with two agents of the role");
  const ann = seat("Ann", "builder"), ben = seat("Ben", "builder");
  ann.agent.start(); ben.agent.start();
  await present("Ann", "Ben");
  await sleep(1_000); // Both have to be bound to the role's queue before the send.
  await op.anycast("builder", "LONG-TASK");
  await until(() => ann.got("LONG-TASK") + ben.got("LONG-TASK") > 0);
  let holder = ann.got("LONG-TASK") ? ann : ben, other = holder === ann ? ben : ann;
  await sleep(ACK_WAIT_MS * 3);
  const long = await queue("builder");
  check("1a the broker keeps the request with the turn and hands it out once", long.unacknowledged === 1 && long.handedOut === 1, long);
  check("1b the other agent of the role does not get it", other.turns.length === 0, other.turns);
  check("1c a first copy says nothing of an earlier one", !holder.turns[0]!.includes(HAD_BEFORE), holder.turns[0]);
  await holder.end();
  check("1d the end of the turn acknowledges it", await settled("builder"), await queue("builder"));
  await sleep(ACK_WAIT_MS * 2);
  check("1e and nobody gets it again", ann.turns.length + ben.turns.length === 1, { ann: ann.turns, ben: ben.turns });

  console.log("[2] what the agent sees of its queue while the turn runs");
  const cat = seat("Cat", "reader");
  cat.agent.start();
  await present("Cat");
  await sleep(1_000);
  await op.anycast("reader", "HELD-TASK");
  await until(() => cat.got("HELD-TASK") === 1);
  const wake = await cat.claude.handle(cat.agent, { hook_event_name: "UserPromptSubmit", prompt: "Cotal messages are waiting. The connector will deliver them through the next prompt hook." } as HookEvent);
  check("2h a wake whose messages were read is refused and leaves the request with its turn", wake.decision === "block" && cat.claude.carrying() && (await queue("reader")).unacknowledged === 1, wake);
  check("2a the request it works on counts as read and wakes nothing", cat.agent.inboxCount("automatic") === 0 && cat.agent.pendingWake() === 0,
    { count: cat.agent.inboxCount("automatic"), wake: cat.agent.pendingWake() });
  /** The state of the connection as it would read `minutes` from now. */
  const stateIn = (minutes: number) => {
    const now = Date.now, then = now() + minutes * 60_000;
    Date.now = () => then;
    try { return cat.agent.connectionState; } finally { Date.now = now; }
  };
  check("2b a turn of eleven minutes does not read as stalled", stateIn(11) === "ready", stateIn(11));
  await op.anycast("reader", "WAITING-TASK");
  await until(() => cat.agent.inboxCount("automatic") === 1);
  check("2c a second request that the turn does not hold counts and wakes", cat.agent.inboxCount("automatic") === 1 && cat.agent.pendingWake() === 1,
    { count: cat.agent.inboxCount("automatic"), wake: cat.agent.pendingWake() });
  check("2d and that one does read as stalled after eleven minutes", stateIn(11) === "stalled", stateIn(11));
  const read = await cat.tool("cotal_inbox");
  check("2e cotal_inbox in the middle of the turn shows the second one alone", read.includes("WAITING-TASK") && !read.includes("HELD-TASK"), read);
  check("2f and leaves the first one with the turn", (await queue("reader")).unacknowledged === 1 && cat.claude.carrying(), await queue("reader"));
  await cat.end();
  check("2g the turn's end settles it", await settled("reader") && !cat.claude.carrying(), await queue("reader"));

  console.log("[3] a turn that a person stops");
  await op.anycast("reader", "STOPPED-TASK");
  await until(() => cat.got("STOPPED-TASK") === 1);
  await cat.claude.interrupting(cat.agent)();
  cat.state.busy = false;
  check("3a the stop acknowledges the request", await settled("reader"), await queue("reader"));
  await sleep(ACK_WAIT_MS * 2);
  check("3b and it does not come again", cat.got("STOPPED-TASK") === 1, cat.turns);

  console.log("[4] a turn that fails");
  await op.anycast("reader", "FAILED-TASK");
  await until(() => cat.got("FAILED-TASK") === 1);
  await cat.end("StopFailure");
  check("4a the failure acknowledges nothing", (await queue("reader")).unacknowledged === 1, await queue("reader"));
  check("4b the queue hands the request out again", await until(() => cat.got("FAILED-TASK") === 2, ACK_WAIT_MS * 3), cat.turns);
  check("4c and it says that somebody had it before", cat.turns.at(-1)!.includes(HAD_BEFORE), cat.turns.at(-1));
  await cat.end();
  check("4d the turn that finishes it settles it", await settled("reader"), await queue("reader"));

  console.log("[5] a receipt that comes after its turn has ended");
  const late = async (text: string, ...ends: string[]): Promise<number> => {
    cat.state.busy = true;
    await op.anycast("reader", text);
    await until(() => cat.agent.inboxCount("automatic") === 1);
    const shown = await cat.frame("UserPromptSubmit");
    for (const end of ends) await cat.hook(end);
    shown.receipt();
    await admin!.flush();
    await sleep(200);
    return shown.text.includes(text) ? (await queue("reader")).unacknowledged : -1;
  };
  const afterStop = await late("LATE-FINISHED", "Stop");
  check("5a after a turn that finished it settles the request", afterStop === 0, afterStop);
  const afterFailure = await late("LATE-FAILED", "StopFailure");
  check("5b after a turn that failed it leaves the request to the queue", afterFailure === 1, afterFailure);
  cat.state.busy = false;
  check("5c which hands it out again", await until(() => cat.got("LATE-FAILED") === 1, ACK_WAIT_MS * 3), cat.turns);
  await cat.end();
  await settled("reader");
  const turnLater = await late("LATE-BY-A-TURN", "StopFailure", "Stop");
  check("5d after a failed turn and a finished one it leaves the failed turn's request to the queue", turnLater === 1, turnLater);
  cat.state.busy = false;
  check("5e which hands it out again", await until(() => cat.got("LATE-BY-A-TURN") === 1, ACK_WAIT_MS * 3), cat.turns);
  await cat.end();
  await settled("reader");

  console.log("[6] Claude Code has ended while the connector's process still runs");
  await op.anycast("reader", "ORPHANED-TASK");
  await until(() => cat.got("ORPHANED-TASK") === 1);
  const before = (await queue("reader")).handedOut;
  cat.state.running = false;
  check("6a nothing keeps the request, and the queue hands it out again", await until(async () => (await queue("reader")).handedOut > before, ACK_WAIT_MS * 3), await queue("reader"));
  cat.state.running = true;
  await cat.end();
  if (cat.state.busy) await cat.end();
  await settled("reader");

  console.log("[7] the agent goes away in the middle of its turn");
  await op.anycast("builder", "LEFT-TASK");
  await until(() => ann.got("LEFT-TASK") + ben.got("LEFT-TASK") > 0);
  holder = ann.got("LEFT-TASK") ? ann : ben; other = holder === ann ? ben : ann;
  const left = Date.now();
  await holder.agent.stop();
  const passed = await until(() => other.got("LEFT-TASK") === 1, ACK_WAIT_MS * 3), seconds = (Date.now() - left) / 1_000;
  console.log(`      the other agent's turn began ${seconds.toFixed(1)} s after the first one was gone, with an ack wait of ${ACK_WAIT_MS / 1_000} s`);
  check("7a the other agent of the role gets the request within its ack wait", passed && seconds <= ACK_WAIT_MS / 1_000 + 1.5, { seconds, turns: other.turns });
  check("7b and is told that somebody had it before", other.turns.at(-1)!.includes(HAD_BEFORE), other.turns.at(-1));
  await other.end();
  check("7c its end settles the request", await settled("builder"), await queue("builder"));

  console.log("[8] the first agent is cut off, goes on working, and finishes after another one took the request");
  cable = await line();
  const dan = seat("Dan", "tester", cable.servers), eve = seat("Eve", "tester");
  dan.agent.start();
  await present("Dan");
  await sleep(1_000);
  await op.anycast("tester", "CUT-TASK");
  await until(() => dan.got("CUT-TASK") === 1);
  eve.agent.start();
  await present("Eve");
  cable.cut();
  check("8a the other agent gets the request while the first one still works on it", await until(() => eve.got("CUT-TASK") === 1, ACK_WAIT_MS * 4) && dan.claude.carrying(), eve.turns);
  check("8b and is told that somebody had it before", eve.turns.at(-1)!.includes(HAD_BEFORE), eve.turns.at(-1));
  cable.mend();
  check("8c the first one is back", await until(() => dan.agent.connectionState === "ready", 20_000), dan.agent.connectionState);
  await dan.end();
  await admin.flush();
  await sleep(ACK_WAIT_MS * 2);
  const both = await queue("tester");
  check("8d its end does not settle the copy of the other one, which keeps it", both.unacknowledged === 1 && eve.claude.carrying() && eve.got("CUT-TASK") === 1, both);
  await eve.end();
  check("8e the end of the other one does", await settled("tester"), await queue("tester"));
  await sleep(ACK_WAIT_MS * 2);
  check("8f and nobody gets it again", dan.got("CUT-TASK") + eve.got("CUT-TASK") === 2, { dan: dan.turns, eve: eve.turns });

  console.log("[8] the connection is back within the ack wait");
  const gus = seat("Gus", "mender"), hal = seat("Hal", "mender");
  gus.agent.start(); hal.agent.start();
  await present("Gus", "Hal");
  await sleep(1_000);
  await op.anycast("mender", "REBUILT-TASK");
  await until(() => gus.got("REBUILT-TASK") + hal.got("REBUILT-TASK") > 0);
  holder = gus.got("REBUILT-TASK") ? gus : hal; other = holder === gus ? hal : gus;
  const rebuilt: string[] = [];
  for (let i = 0; i < 3; i++) {
    const from = Date.now(), { ok } = await holder.agent.reconnect();
    rebuilt.push(`${ok ? "back" : "failed"} after ${Date.now() - from} ms`);
    await sleep(ACK_WAIT_MS / 2 - 100);
  }
  await sleep(ACK_WAIT_MS * 2);
  const after = await queue("mender");
  console.log(`      three rebuilt connections: ${rebuilt.join(", ")}; handed out ${after.handedOut}, unacknowledged ${after.unacknowledged}`);
  check("8g three reconnects in the turn leave the request with it", after.handedOut === 1 && after.unacknowledged === 1 && holder.claude.carrying() && other.turns.length === 0, { after, other: other.turns });
  await holder.end();
  check("8h and the turn's end acknowledges it", await settled("mender"), await queue("mender"));

  // Gone at the moment of one renewal and back before the next one, so only a renewal at the return can keep the request.
  const LONG_WAIT_MS = 12_000;
  const ivy = seat("Ivy", "fixer", cable.servers, LONG_WAIT_MS), joe = seat("Joe", "fixer", undefined, LONG_WAIT_MS);
  ivy.agent.start();
  await present("Ivy");
  await sleep(1_000);
  await op.anycast("fixer", "BLINK-TASK");
  await until(() => ivy.got("BLINK-TASK") === 1);
  const began = Date.now();
  joe.agent.start();
  await present("Joe");
  await sleep(began + LONG_WAIT_MS / 2 - 1_000 - Date.now());
  cable.cut();
  const cutAt = Date.now();
  await sleep(2_000);
  const gone = ivy.agent.connectionState;
  cable.mend();
  const returned = await until(() => ivy.agent.connectionState === "ready", 8_000);
  console.log(`      cut ${((cutAt - began) / 1_000).toFixed(1)} s into the turn, back ${((Date.now() - began) / 1_000).toFixed(1)} s into it, with an ack wait of ${LONG_WAIT_MS / 1_000} s`);
  check("8i the connection was gone at the renewal and is back within the ack wait", gone !== "ready" && returned && Date.now() - began < LONG_WAIT_MS, { gone, returned, ms: Date.now() - began });
  await sleep(LONG_WAIT_MS * 1.5);
  const blink = await queue("fixer");
  check("8j the request stays with the turn", blink.handedOut === 1 && blink.unacknowledged === 1 && ivy.claude.carrying() && joe.turns.length === 0, { blink, joe: joe.turns });
  await ivy.end();
  check("8k and its end acknowledges it", await settled("fixer"), await queue("fixer"));

  console.log("[9] an agent without a terminal");
  const { agent: fay } = mesh("Fay", "painter");
  const sent: { uuid: string; text: string }[] = [];
  const transport = {
    send: async (out: { uuid: string; message: { content: { text?: string }[] } }) => { sent.push({ uuid: out.uuid, text: out.message.content[0]?.text ?? "" }); },
    ask: async () => ({}),
  } as unknown as ClaudeStructuredTransport;
  const prompts = { request() {}, cancel() {}, observed() {}, finish() {} } as unknown as StructuredPrompts;
  const bare = new StructuredSeat(fay, transport, prompts, "thread", undefined, () => {}, () => {}, () => {});
  const claims = (text: string) => sent.filter((turn) => turn.text.includes(text));
  const accept = () => bare.frame({ type: "user", uuid: sent.at(-1)!.uuid, isReplay: true, session_id: "thread", parent_tool_use_id: null });
  const result = (more: object) => bare.frame({ type: "result", uuid: `r-${Math.random()}`, session_id: "thread", parent_tool_use_id: null, ...more });
  const shown = async (text: string, times = 1): Promise<boolean> => {
    const came = await until(() => claims(text).length === times, ACK_WAIT_MS * 3);
    accept();
    return came;
  };
  fay.start();
  await present("Fay");
  await sleep(1_000);
  bare.open({ commands: [], models: [] });
  await op.anycast("painter", "BARE-TASK");
  await shown("BARE-TASK");
  await sleep(ACK_WAIT_MS * 2);
  const kept = await queue("painter");
  check("9a its turn keeps the request too", kept.unacknowledged === 1 && kept.handedOut === 1 && fay.inboxCount("automatic") === 0, kept);
  result({ subtype: "success" });
  check("9b and settles it when it finishes", await settled("painter"), await queue("painter"));
  await op.anycast("painter", "BARE-FAILS");
  await shown("BARE-FAILS");
  result({ subtype: "error_during_execution", is_error: true });
  check("9c after a failed turn the request comes again and says so", await shown("BARE-FAILS", 2) && claims("BARE-FAILS")[1]!.text.includes(HAD_BEFORE), claims("BARE-FAILS").map((turn) => turn.text));
  const stopping = bare.interrupt();
  result({ subtype: "error_during_execution", is_error: true });
  check("9d a turn that a person stops settles it", await stopping === "interrupted" && await settled("painter"), await queue("painter"));
  await op.anycast("painter", "BARE-GONE");
  await shown("BARE-GONE");
  bare.close();
  await sleep(300);
  check("9e a Claude Code that ends in its turn settles nothing", (await queue("painter")).unacknowledged === 1, await queue("painter"));

  console.log("[10] a turn whose end nobody reports");
  let asking = false, running = true, holds = (): boolean => false;
  const requests = new TurnRequests(() => asking, () => running);
  const taker = { carryRequests: (_ids: readonly string[], still: () => boolean) => { holds = still; return []; }, drainInboxDeliveries() {}, releaseInFlight() {} } as unknown as MeshAgent;
  requests.heard();
  requests.shown(taker, requests.mark, ["request"]);
  const start = Date.now(), clock = Date.now;
  const holdsAfter = (minutes: number): boolean => { Date.now = () => start + minutes * 60_000; try { return holds(); } finally { Date.now = clock; } };
  check("10a it keeps its request for 59 minutes without a hook, and not for 61", holdsAfter(59) && !holdsAfter(61));
  asking = true;
  check("10b a question that waits for a person keeps it for a day", holdsAfter(24 * 60));
  running = false;
  check("10c but not without a running Claude Code", !holdsAfter(1));
  running = true; asking = false;
  requests.end(taker, true);
  check("10d nor after the turn's end", !holdsAfter(1));
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  for (const agent of agents) await agent.stop().catch(() => {});
  await op.stop().catch(() => {});
  await admin?.close().catch(() => {});
  cable?.close();
  await killAndAwaitExit(broker);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
  finish();
}
process.exit(process.exitCode ?? 0);
