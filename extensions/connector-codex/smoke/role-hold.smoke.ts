/**
 * A Codex agent keeps what its running turn carries. Two shipped turn loops on real MeshAgents hold one
 * role on a real JetStream broker, over a stand-in for the app-server. A turn outlasts three ack waits:
 * the broker delivers neither its role request nor the direct message steered into it a second time, and
 * the other holder of the role is never handed the request. A steer that Codex refuses, a failed turn and
 * a crash of the app-server each end the hold.
 *
 * Run: pnpm smoke:codex-role-hold   (needs `nats-server` on PATH)
 */
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MeshAgent, type InboxItem } from "@cotal-ai/connector-core";
import { CotalEndpoint, isReachable } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import type { CodexSupervisorSurface } from "../src/host-surface.js";
import { CodexTurnLoop } from "../src/host-turn-loop.js";

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 10_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) if (read()) return true;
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
function seat(name: string) {
  const agent = new MeshAgent({
    space, name, id: name.toLowerCase(), kind: "agent", role: ROLE, servers,
    subscribe: [], allowSubscribe: [], allowPublish: [], tls: false, ackWaitMs: ACK_WAIT_MS,
  });
  agent.on("error", () => {});
  const received: string[] = [];
  /** The words Codex keeps in the thread: every turn's, and every steer it took. */
  const thread: string[] = [];
  /** What Codex is being asked to steer in, with whether its message was held at that moment. */
  const steered: [text: string, held: boolean][] = [];
  const state = { busy: false, takesSteer: true };
  const driver = {
    get busy() { return state.busy; },
    thread: "thread",
    nativeRequest: async () => ({ data: [{ items: thread.map((text) => ({ type: "userMessage", content: [{ type: "text", text }] })) }], nextCursor: null }),
    startTurn: async (text: string) => { received.push(text); thread.push(text); state.busy = true; return "turn"; },
    steer: async (text: string) => { received.push(text); if (state.takesSteer) thread.push(text); steered.push([text, agent.inboxPreview().some((item) => text.includes(item.text) && agent.isInFlight(item.recvKey))]); return state.takesSteer; },
  };
  const surface = { driver, isStopping: () => false, isReady: () => true, log: () => {}, onLatchCleared: () => {} } as unknown as CodexSupervisorSurface;
  const loop = new CodexTurnLoop({ agent, surface, safeStatus: async () => {}, safeCondition: async () => {} });
  agent.on("incoming", (item: InboxItem) => loop.onIncoming(item));
  agent.on("wake", () => { if (!state.busy) void loop.drive(); });
  const row = (text: string) => agent.inboxPreview().find((item) => item.text.includes(text));
  return {
    agent, loop, received, steered, state,
    got: (text: string) => received.filter((input) => input.includes(text)).length,
    row,
    held: (text: string) => { const item = row(text); return item !== undefined && agent.isInFlight(item.recvKey); },
    end(status: string) { state.busy = false; loop.completeTurn(status, true); },
  };
}

const ann = seat("Ann"), ben = seat("Ben");
const op = new CotalEndpoint({ space, servers, card: { name: "Op", kind: "agent", id: "op" }, channels: [] });
op.on("error", () => {});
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
  await op.unicast(first.agent.id, "STEERED-DM");
  check("instrument: the turn carries the role request and the direct message", await until(() => first.got("STEERED-DM") === 1) && first.got("ROLE-TASK") === 1, first.received);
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
} finally {
  await ann.agent.stop().catch(() => {});
  await ben.agent.stop().catch(() => {});
  await op.stop().catch(() => {});
  broker.kill("SIGKILL");
  await sleep(200);
  releaseBroker();
}
finish();
process.exit(process.exitCode ?? 0);
