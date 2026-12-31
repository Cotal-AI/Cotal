/**
 * A Codex agent keeps what its running turn carries. Two shipped turn loops on real MeshAgents hold one
 * role on a real JetStream broker, over a stand-in for the app-server. A turn outlasts three ack waits:
 * the broker delivers neither its role request nor the direct message steered into it a second time, and
 * the other holder of the role is never handed the request. A steer that Codex refuses, a failed turn and
 * a crash of the app-server each end the hold. A message that waits behind a turn the person started comes
 * after it, unless the agent read it with a peek and answered it by its id. One that a peek had shown says so when
 * it comes, and says nothing of a failed handoff. A read in a person's turn that still waits when the turn ends,
 * or whose caller cancels it, clears nothing.
 *
 * Run: pnpm smoke:codex-role-hold   (needs `nats-server` on PATH)
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshAgent, cotalToolSpecs, type AgentConfig, type InboxItem } from "@cotal-ai/connector-core";
import { connect } from "@nats-io/transport-node";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { CotalEndpoint, dmDurable, dmStream, isReachable, parsePrincipalKey } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { CodexSupervisorSurface } from "../src/host-surface.js";
import { CodexTurnLoop } from "../src/host-turn-loop.js";
import { buildCodexMcpDelegate, startDelegatedCotalMcp } from "../src/mcp.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean | Promise<boolean>, ms = 10_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (await read()) return true;
  return read();
};
const ROLE = "builder", space = "codexrolehold";
/** Short, so that three of them fit in seconds. A held delivery is renewed at half of it. */
const ACK_WAIT_MS = 3_000;
const servers = `nats://127.0.0.1:${await freePort()}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const broker = spawn("nats-server", ["-js", "-p", servers.split(":").pop()!, "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

/** One Codex agent: the shipped turn loop over a real MeshAgent, wired as host-worker.ts wires it. */
function seat(name: string, role = ROLE) {
  const config = {
    space, name, id: name.toLowerCase(), kind: "agent", role, servers,
    subscribe: [], allowSubscribe: [], allowPublish: [], tls: false, ackWaitMs: ACK_WAIT_MS,
  } as AgentConfig;
  const agent = new MeshAgent(config);
  agent.on("error", () => {});
  const received: string[] = [];
  /** The words Codex keeps in the thread: every turn's, and every steer it took. */
  const thread: string[] = [];
  /** What Codex is being asked to steer in, with whether its message was held at that moment. */
  const steered: [text: string, held: boolean][] = [];
  /** `presence` is what the turn loop waits for before it starts the turn that follows a person's. */
  const state = { busy: false, takesSteer: true, presence: Promise.resolve() };
  const driver = {
    get busy() { return state.busy; },
    get currentTurnId() { return state.busy ? "turn" : undefined; },
    thread: "thread",
    nativeRequest: async () => ({ data: [{ items: thread.map((text) => ({ type: "userMessage", content: [{ type: "text", text }] })) }], nextCursor: null }),
    startTurn: async (text: string) => { received.push(text); thread.push(text); state.busy = true; return "turn"; },
    steer: async (text: string) => { received.push(text); if (state.takesSteer) thread.push(text); steered.push([text, agent.inboxPreview().some((item) => text.includes(item.text) && agent.isInFlight(item.recvKey))]); return state.takesSteer; },
  };
  const surface = { driver, isStopping: () => false, isReady: () => true, log: () => {}, onLatchCleared: () => {} } as unknown as CodexSupervisorSurface;
  const loop = new CodexTurnLoop({ agent, surface, safeStatus: () => state.presence, safeCondition: async () => {} });
  agent.on("incoming", (item: InboxItem) => loop.onIncoming(item));
  agent.on("wake", () => { if (!state.busy) void loop.drive(); });
  const row = (text: string) => agent.inboxPreview().find((item) => item.text.includes(text));
  return {
    agent, config, loop, received, steered, state,
    got: (text: string) => received.filter((input) => input.includes(text)).length,
    row,
    held: (text: string) => { const item = row(text); return item !== undefined && agent.isInFlight(item.recvKey); },
    end(status: string, owned = true) { state.busy = false; loop.completeTurn(status, owned); },
    /** Call a Cotal tool as mcp.ts does for Codex. */
    async tool(name: string, args: Record<string, unknown>): Promise<string> {
      const spec = cotalToolSpecs(config, "codex").find((tool) => tool.name === name)!;
      return (await spec.run(agent, config, (name === "cotal_inbox" ? { ...args, scope: "pull-only" } : args) as never)).text;
    },
  };
}

/** A promise with its release. */
function hold() {
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  return { held, release };
}

const ann = seat("Ann"), ben = seat("Ben"), cat = seat("Cat", "reader");
const op = new CotalEndpoint({ space, servers, card: { name: "Op", kind: "agent", id: "op" }, channels: [] });
op.on("error", () => {});
/** What the sender got back: the id each DM answers. */
const answers: (string | undefined)[] = [];
op.on("message", (message, delivery) => { answers.push(message.replyTo); delivery.ack(); });
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await op.start();
  ann.agent.start(); ben.agent.start();
  await until(() => ["Ann", "Ben"].every((n) => op.getRoster().some((p) => p.card.name === n)));
  // The first holder to start binds the role's consumer. Both have to be bound before the send.
  await sleep(1_000);

  await op.anycast(ROLE, "ROLE-TASK");
  await until(() => ann.got("ROLE-TASK") + ben.got("ROLE-TASK") > 0);
  const first = ann.got("ROLE-TASK") ? ann : ben, other = first === ann ? ben : ann;
  check("a role request in the running turn has no stalled-queue clock",
    first.held("ROLE-TASK") && first.agent.automaticQueueStalledForMs() === undefined);
  await op.unicast(first.agent.id, "STEERED-DM");
  check("instrument: the turn carries the role request and the direct message", await until(() => first.got("STEERED-DM") === 1) && first.got("ROLE-TASK") === 1, first.received);
  check("a direct message still counts even when in flight", first.agent.automaticQueueStalledForMs() !== undefined);
  await sleep(ACK_WAIT_MS * 3);
  check("the other holder of the role is not handed the request while the turn runs", other.got("ROLE-TASK") === 0, other.received);
  check("the broker delivers the role request once during three ack waits", first.row("ROLE-TASK")?.deliveryCount === 1, first.row("ROLE-TASK")?.deliveryCount);
  check("and the direct message steered into the turn once", first.row("STEERED-DM")?.deliveryCount === 1, first.row("STEERED-DM")?.deliveryCount);
  first.end("completed");
  check("the completed turn takes both off the inbox", await until(() => first.agent.inboxPreview().length === 0), first.agent.inboxPreview().map((item) => item.text));
  await sleep(ACK_WAIT_MS * 2);
  check("and acknowledges both, so nobody gets either again",
    first.received.length === 2 && other.got("ROLE-TASK") === 0 && first.agent.inboxPreview().length === 0, { first: first.received, other: other.received });

  await op.unicast(first.agent.id, "SECOND-TURN");
  await until(() => first.got("SECOND-TURN") === 1);
  const heldInTurn = first.held("SECOND-TURN");
  first.state.takesSteer = false;
  await op.unicast(first.agent.id, "REFUSED-STEER");
  await until(() => first.got("REFUSED-STEER") === 1);
  const [offered, heldInSteer] = first.steered.at(-1)!;
  check("a message is held while Codex is asked to take it into the turn", offered.includes("REFUSED-STEER") && heldInSteer, first.steered);
  check("a steer that Codex refuses ends the hold on its message alone",
    await until(() => first.row("REFUSED-STEER") !== undefined && !first.held("REFUSED-STEER")) && heldInTurn && first.held("SECOND-TURN"), first.received);
  first.end("failed");
  check("a failed turn ends the hold and keeps the message", await until(() => first.row("SECOND-TURN") !== undefined && !first.held("SECOND-TURN")), first.received);
  check("the next turn goes on with the message, without its words again, and holds it",
    await until(() => first.got("Go on where it stopped") === 1 && first.held("SECOND-TURN")) && first.got("SECOND-TURN") === 1, first.received);
  check("and carries the message whose steer Codex refused", first.got("REFUSED-STEER") === 2 && first.received.at(-1)!.includes("REFUSED-STEER"), first.received);
  first.state.busy = false;
  first.loop.resetForCrash();
  check("a crash of the app-server ends the hold and keeps the message", first.row("SECOND-TURN") !== undefined && !first.held("SECOND-TURN"));

  // Five messages wait behind a turn the person started in Codex. The agent peeks at them during that turn.
  const nc = await connect({ servers });
  const { owner, actor } = parsePrincipalKey(other.agent.id)!;
  const lifecycle = op.getRoster().find((p) => p.card.id === other.agent.id)!.lifecycleUid!;
  /** The broker's own count of the direct messages this agent has not acknowledged. */
  const unacknowledged = async () => (await nc.request(`$JS.API.CONSUMER.INFO.${dmStream(space)}.${dmDurable(owner, actor, lifecycle)}`, "")).json<{ num_ack_pending: number }>().num_ack_pending;
  const LONG = `LONG-DM ${"x".repeat(60_000)} THE-END`;
  other.state.busy = true;
  for (const text of ["ANSWERED-BY-ID", "ANSWERED-WITHOUT-ID", "ONLY-PEEKED", LONG]) await op.unicast(other.agent.id, text);
  await until(() => other.agent.inboxPreview().length === 4);
  const idOf = (text: string) => other.row(text)!.id;
  const peek = await other.tool("cotal_inbox", { peek: true });
  await op.unicast(other.agent.id, "NOT-PEEKED");
  await until(() => other.row("NOT-PEEKED") !== undefined);
  const before = await unacknowledged();
  check("instrument: the peek shows three of them in full and the long one not at all",
    ["ANSWERED-BY-ID", "ONLY-PEEKED", "ANSWERED-WITHOUT-ID"].every((text) => peek.includes(text)) && !peek.includes("LONG-DM") && !peek.includes("THE-END"), peek.slice(0, 600));
  const named = ["ANSWERED-BY-ID", "LONG-DM", "NOT-PEEKED"].map(idOf), oldest = idOf("ANSWERED-WITHOUT-ID");
  for (const replyTo of named) await other.tool("cotal_dm", { to: "Op", text: "done", replyTo });
  const loose = await other.tool("cotal_dm", { to: "Op", text: "done" });
  check("instrument: the sender gets the three answers that name a message and the one that names none",
    await until(() => answers.length === 4) && answers.join() === [...named, oldest].join(), { answers, named, oldest, loose });
  check("the broker has one acknowledgement for them, of the message that was peeked at and answered by its id",
    before === 5 && await until(async () => await unacknowledged() === 4), { before, now: await unacknowledged() });
  check("the message that was peeked at and answered by its id leaves the inbox, and no other does",
    other.agent.inboxPreview().map((item) => item.text.slice(0, 19)).sort().join() === "ANSWERED-WITHOUT-ID,LONG-DM xxxxxxxxxxx,NOT-PEEKED,ONLY-PEEKED", other.agent.inboxPreview().map((item) => item.text.slice(0, 30)));
  other.received.length = 0;
  other.end("completed", false);
  await until(() => other.received.length > 0);
  check("it does not come after the turn", other.received.length === 1 && other.got("ANSWERED-BY-ID") === 0, other.received.map((text) => text.slice(0, 900)));
  check("one that was only peeked at comes", other.got("ONLY-PEEKED") === 1);
  check("so does one whose answer did not name it", other.got("ANSWERED-WITHOUT-ID") === 1);
  check("and one that was answered before the agent saw it, or saw all of it", other.got("NOT-PEEKED") === 1 && other.got("THE-END") === 1);
  await sleep(ACK_WAIT_MS * 2);
  check("nor two ack waits later", other.row("ANSWERED-BY-ID") === undefined && other.got("ANSWERED-BY-ID") === 0);

  // The turn that carries the rest fails. The agent had peeked at one of them and answered it in that turn.
  const again = await other.tool("cotal_inbox", { peek: true }), carried = idOf("ONLY-PEEKED");
  await other.tool("cotal_dm", { to: "Op", text: "on it", replyTo: carried });
  const reached = await until(() => answers.length === 5) && answers[4] === carried;
  other.end("failed");
  check("an answer in a turn that then failed does not settle the message: the next turn goes on with it",
    again.includes("ONLY-PEEKED") && reached && await until(() => other.got("Go on where it stopped") === 1 && other.held("ONLY-PEEKED")) && other.got("ONLY-PEEKED") === 1,
    { again: again.slice(0, 300), answers, last: other.received.at(-1)?.slice(0, 300) });
  other.state.busy = false;
  other.end("completed");
  await until(() => other.agent.inboxPreview().length === 0);

  // The person starts another turn, and it outlasts three ack waits.
  other.state.busy = true;
  await op.unicast(other.agent.id, "SEEN-WHILE-WAITING");
  await until(() => other.row("SEEN-WHILE-WAITING") !== undefined);
  const firstPeek = await other.tool("cotal_inbox", { peek: true });
  await op.unicast(other.agent.id, "NEVER-SEEN");
  await until(() => other.row("NEVER-SEEN") !== undefined);
  await sleep(ACK_WAIT_MS * 3);
  check("the broker repeats what waits behind the person's turn",
    firstPeek.includes("SEEN-WHILE-WAITING") && (other.row("SEEN-WHILE-WAITING")?.deliveryCount ?? 0) > 1 && (other.row("NEVER-SEEN")?.deliveryCount ?? 0) > 1,
    [other.row("SEEN-WHILE-WAITING")?.deliveryCount, other.row("NEVER-SEEN")?.deliveryCount]);
  other.received.length = 0;
  other.end("completed", false);
  await until(() => other.received.length > 0);
  const prompt = other.received[0] ?? "";
  check("after that turn they come in one prompt, the oldest first", other.received.length === 1 && prompt.indexOf("SEEN-WHILE-WAITING") > 0 && prompt.indexOf("NEVER-SEEN") > prompt.indexOf("SEEN-WHILE-WAITING"), other.received);
  check("the one a peek had shown says so, and neither speaks of a delivery that failed",
    prompt.includes("(cotal_inbox has shown you this one already) SEEN-WHILE-WAITING") && !prompt.includes("already) NEVER-SEEN") && !prompt.includes("broker redelivery"), prompt);
  other.end("completed");
  check("and that prompt's clean end settles both", await until(() => other.agent.inboxPreview().length === 0) && await until(async () => await unacknowledged() === 0), await unacknowledged());

  // Codex calls the shipped endpoint during a person's turn. The read has chosen a role request and a direct message,
  // and the answer to the take of the request is held back.
  cat.agent.start();
  await until(() => op.getRoster().some((p) => p.card.name === "Cat"));
  await sleep(1_000);
  const mcp = await startDelegatedCotalMcp(buildCodexMcpDelegate(cat.agent, cat.config, () => cat.loop.personsTurn), () => {}, () => "thread");
  const client = new Client({ name: "codex", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(mcp.url), { requestInit: { headers: { authorization: `Bearer ${mcp.token}` } } }));
  const takeChosen = cat.agent.takeChosen.bind(cat.agent);
  /** Read in a person's turn, up to the point where the take has been asked for. */
  const waitingRead = async (n: number) => {
    const words = [`READ-ROLE-${n}`, `READ-DM-${n}`];
    cat.received.length = 0;
    cat.state.busy = true;
    await op.anycast("reader", words[0]!);
    await op.unicast(cat.agent.id, words[1]!);
    const waited = await until(() => words.every((text) => cat.row(text) !== undefined));
    const take = hold(), asked = hold(), cancel = new AbortController();
    cat.agent.takeChosen = async (...args) => {
      cat.agent.takeChosen = takeChosen;
      const taken = await takeChosen(...args);
      asked.release();
      await take.held;
      return taken;
    };
    const reply = client.callTool({ name: "cotal_inbox", arguments: {}, _meta: { threadId: "thread" } }, undefined, { signal: cancel.signal })
      .then((result) => JSON.stringify(result.content), () => "cancelled");
    await asked.held;
    return {
      words, take, cancel, reply, waited,
      left: () => words.filter((text) => cat.row(text) !== undefined),
      /** How often a turn of the connector brought each of them. */
      brought: () => words.map((text) => cat.got(text)).join(),
    };
  };
  const read = async (r: { take: { release(): void } }) => { r.take.release(); await until(() => mcp.inFlightCount() === 0); };

  const interrupted = await waitingRead(1), idle = hold();
  cat.state.presence = idle.held;
  cat.end("interrupted", false);
  await read(interrupted);
  check("a read that still waits when the person's turn ends clears nothing", interrupted.waited && interrupted.left().length === 2, interrupted.left());
  idle.release();
  await until(() => cat.received.length > 0);
  check("the connector's next turn brings each message once", interrupted.brought() === "1,1", cat.received);
  cat.state.presence = Promise.resolve();
  cat.end("completed");
  await until(() => interrupted.left().length === 0);

  const cancelled = await waitingRead(2);
  cancelled.cancel.abort();
  await sleep(500);
  await read(cancelled);
  check("a read that Codex cancels clears nothing", cancelled.waited && await cancelled.reply === "cancelled" && cancelled.left().length === 2, cancelled.left());
  cat.end("completed", false);
  await until(() => cat.received.length > 0);
  check("and the next turn brings each message once", cancelled.brought() === "1,1", cat.received);
  cat.end("completed");
  await until(() => cancelled.left().length === 0);

  const kept = await waitingRead(3);
  await read(kept);
  const shown = await kept.reply;
  check("the same read in a turn that still runs returns both messages and clears them",
    kept.waited && kept.words.every((text) => shown.includes(text)) && await until(() => kept.left().length === 0), { shown, left: kept.left() });
  cat.end("completed", false);
  await sleep(ACK_WAIT_MS * 2);
  check("and neither comes again", kept.brought() === "0,0" && kept.left().length === 0, cat.received);
  await client.close();
  await mcp.close();
  await nc.close();
} finally {
  await cat.agent.stop().catch(() => {});
  await ann.agent.stop().catch(() => {});
  await ben.agent.stop().catch(() => {});
  await op.stop().catch(() => {});
  broker.kill("SIGKILL");
  await sleep(200);
  releaseBroker();
}
finish();
process.exit(process.exitCode ?? 0);
