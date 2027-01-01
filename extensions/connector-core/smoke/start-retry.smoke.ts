/** How a session paces the tries of its first join, and what ends the pause between two of them.
 *
 *  R1  a refused sign-in: full pace for 15 seconds, at most 10 seconds apart for five minutes, then up
 *      to a minute. A wait the service names is kept. No answer keeps the full pace.
 *  R2  a bearer that the broker refuses slows down in the same way; a session without a sign-in does not.
 *  R3  on a real broker: a manual reconnect that joins during the pause still completes the start.
 *  R4  a stop ends a long pause.
 *  R5  a step that fails after the join is tried again after the pause, not at once; a manager id that
 *      names no reply rail costs the session its workflow turns and nothing else.
 *
 *  R1 and R2 run on a fake clock. Run: pnpm smoke:start-retry  (needs nats-server on PATH) */
import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { AuthorizationError } from "@nats-io/transport-node";
import { isReachable, mintLifecycleUid } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, privateUserHome, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { pickFreePort } from "../../../packages/core/smoke/_free-port.js";
import { assertEphemeralBroker, scrubAmbientBrokerEnv } from "../../../packages/core/smoke/_ephemeral-only.js";
import { MeshAgent } from "../src/agent.js";
import type { AgentConfig } from "../src/config.js";
import { startRetryPause } from "../src/start-retry.js";

const { check, finish } = createSuite();
scrubAmbientBrokerEnv();
const home = privateUserHome();
const OWNER = `u_${"a".repeat(26)}`;
const FULL_PACE_MS = 3_000;
const refused = (): Error => new Error('agent-bearer: exchange refused: actor "refused_agent" is not granted for this user');
const named = (seconds: number) => (): Error => Object.assign(new Error("agent-bearer: too many connects"), { retryAfterSeconds: seconds });
const unanswered = (): Error => Object.assign(new Error("agent-bearer: the pinned exchange did not answer"), { exchangeUnanswered: true });

const config = (servers: string, bearer?: () => Promise<string>): AgentConfig => ({
  space: "start-retry", name: "refused_agent", servers, kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
  ...(bearer ? { lifecycleUid: mintLifecycleUid(), userAuth: { owner: OWNER, actor: "refused_agent", sentinelCreds: "unused: the sign-in fails first", bearer } } : {}),
});
const session = (cfg: AgentConfig, lines: string[] = []): MeshAgent => {
  // Tries without a pause let no timer run, so the session ends itself after 500 lines.
  const agent: MeshAgent = new MeshAgent(cfg, {}, { writeDiagnostic: (line) => { if (lines.push(line) === 500) void agent.stop(); } });
  agent.on("error", () => {});
  return agent;
};
const until = async (reached: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 25))) if (reached()) return true;
  return reached();
};
const settle = async (): Promise<void> => { for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); };
const gaps = (at: readonly number[]): number[] => at.slice(1).map((t, i) => t - at[i]!);

/** The moments, in milliseconds from the start, at which a session asked for its sign-in. */
async function asked(seconds: number, failure: () => Error): Promise<number[]> {
  const at: number[] = [];
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const agent = session(config("nats://127.0.0.1:1", async () => { at.push(Date.now()); throw failure(); }));
  try {
    void agent.start().catch(() => {});
    for (let ms = 0; ms < seconds * 1_000; ms += 250) { await settle(); mock.timers.tick(250); }
  } finally {
    let over = false;
    const stopped = agent.stop().finally(() => { over = true; });
    while (!over) { await settle(); mock.timers.tick(250); }
    mock.timers.reset();
    await stopped;
  }
  return at.filter((t) => t < seconds * 1_000);
}

const steady = await asked(600, refused);
const early = steady.filter((t) => t < 15_000);
const middle = gaps(steady.filter((t) => t >= 15_000 && t < 300_000));
const late = gaps(steady.filter((t) => t >= 315_000));
console.log(`START RETRY refused for 10 minutes: ${steady.length} tries; first 15 s ${early.length}; then up to ${Math.max(...middle)} ms apart; after five minutes ${late.join(", ")} ms apart`);
check("R1 a refused sign-in is tried at full pace while a host waits for the join", early.length === 5, steady.slice(0, 8));
check("R1 a refused sign-in is tried at most ten seconds apart for five minutes", middle.length > 0 && Math.max(...middle) <= 10_250, middle);
check("R1 a sign-in refused for five minutes is tried twice a minute at most", late.length > 0 && Math.min(...late) >= 29_750, late);
check("R1 ten minutes of refusals take fewer than 80 tries", steady.length < 80, steady.length);

const waits = gaps(await asked(130, named(40)));
check("R1 a wait that the sign-in service names is kept", waits.length === 3 && waits.every((ms) => ms >= 40_000 && ms <= 40_250), waits);

const silent = gaps(await asked(60, unanswered));
check("R1 a sign-in service that does not answer is tried at full pace", silent.length >= 18 && silent.every((ms) => ms <= FULL_PACE_MS + 250), silent);

/** The pauses, in milliseconds, after `count` tries that the broker refused. */
async function brokerRefusals(signedIn: boolean, count: number): Promise<number[]> {
  const said: number[] = [];
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  try {
    const pause = startRetryPause(Object.assign(new EventEmitter(), { connected: false }), FULL_PACE_MS, signedIn,
      (line) => { said.push(Number(/retrying in (\d+)ms$/.exec(line)![1])); });
    for (let i = 0; i < count; i++) {
      const over = pause("mesh unreachable", new AuthorizationError("Authorization Violation"));
      mock.timers.tick(said.at(-1)!);
      await over;
    }
  } finally { mock.timers.reset(); }
  return said;
}
const signed = await brokerRefusals(true, 80);
check("R2 a bearer that the broker refuses slows down in the same way",
  signed.slice(0, 5).every((ms) => ms === FULL_PACE_MS) && signed.slice(-5).every((ms) => ms >= 30_000 && ms <= 60_000), signed);
check("R2 a session without a sign-in keeps the full pace", (await brokerRefusals(false, 80)).every((ms) => ms === FULL_PACE_MS));

const port = await pickFreePort();
const servers = `nats://127.0.0.1:${port}`;
assertEphemeralBroker(servers);
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const configPath = join(dir, "server.conf");
writeFileSync(configPath, `port: ${port}\njetstream { store_dir: "${join(dir, "js")}" }\n`);
const lines: string[] = [];
const agent = session(config(servers), lines);
const started = agent.start(5_000).then(() => true, () => false);
check("R3 setup: the first try finds no broker", await until(() => lines.some((line) => line.includes("; retrying in 5000ms")), 15_000), lines);
const broker = spawn("nats-server", ["-c", configPath], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 100, delayMs: 100 });
  const joined = await agent.reconnect();
  check("R3 a manual reconnect joins during the pause", joined.ok && agent.connected, joined);
  check("R3 the start then completes: it settles and the session serves its agent endpoint",
    await until(() => agent.prompts !== undefined, 10_000) && await started, lines);

  const said: string[] = [];
  let failed = 0;
  const late = session({ ...config(servers), name: "late_step" }, said);
  Object.assign(late, { armTurnRelay: () => { failed++; throw new Error("this step failed"); } });
  void late.start(FULL_PACE_MS).catch(() => {});
  await until(() => failed > 0, 10_000);
  await new Promise((r) => setTimeout(r, 1_000));
  check("R5 a step that fails after the join is not tried again at once", failed === 1 && late.connected, { failed, said: said.slice(0, 6) });
  check("R5 it is tried again after the pause", await until(() => failed === 2, FULL_PACE_MS + 2_000), failed);
  await late.stop();

  const hinted: string[] = [];
  const misnamed = session({ ...config(servers), name: "misnamed", lifecycleUid: mintLifecycleUid(), managerInstanceId: "NOT-A-LIFECYCLE-TOKEN" }, hinted);
  const settled = misnamed.start(FULL_PACE_MS).then(() => true, () => false);
  check("R5 a manager id that names no reply rail is said once, and the start completes",
    await until(() => misnamed.prompts !== undefined, 10_000) && await settled
      && hinted.filter((line) => line.includes("no turn will reach this seat")).length === 1, hinted.slice(0, 8));
  await misnamed.stop();
} finally {
  await agent.stop();
  release();
}

let tries = 0;
const waiting = session(config("nats://127.0.0.1:1", async () => { tries++; throw named(40)(); }));
void waiting.start().catch(() => {});
await until(() => tries === 1, 5_000);
await settle();
const stopAt = Date.now();
await waiting.stop();
check("R4 a stop ends a long pause", Date.now() - stopAt < 1_500, Date.now() - stopAt);

home.restore();
finish();
