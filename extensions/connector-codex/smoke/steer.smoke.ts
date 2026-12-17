/**
 * Codex `steer` (SPEC 13.22), with no broker: the steer lane from connector-core over the Codex
 * dispatcher, the shipped driver against the scripted fake app-server, and the run map read by the
 * shipped Codex mapper from the rollout the fake writes, as the event plane reads it.
 *
 * Covered: a seat that publishes no activity serves no steer, and the lane answers `unimplemented`.
 * With no run open the lane refuses before Codex is asked. A steer on the open run reaches Codex as
 * `turn/steer` with that run's own turn as `expectedTurnId`, Codex puts the words in that turn, and
 * the lane answers `delivered`. While a later turn runs, a stale view of the earlier run sends that
 * earlier turn id, Codex's guard refuses it, and the lane answers `refused`, not-executed, with
 * nothing in the running turn; with the view caught up, the earlier run is refused before Codex is
 * asked, and the running one takes the words. A child that dies with the steer unanswered leaves it
 * `unknown`. Codex's own answer codes: -32600 and -32602 refuse, -32603 and an answer for another
 * turn are unknown, and a thread that changed under the target sends nothing.
 *
 * Run: pnpm smoke:codex-steer
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
// The built lane: steer.ts imports SteerRefused from the package, and the lane tells a refusal by
// that class.
import { SteerLane, SteerRefused, type SteerAnswer } from "../../connector-core/dist/steer-lane.js";
import { createCodexMapper, type CodexRecord } from "../src/agui-map.js";
import { AppServerDriver, AppServerRpcError } from "../src/app-server.js";
import { codexSteer, type CodexSteerTarget } from "../src/steer.js";

if (process.platform === "win32") skipSuite("managed Codex agents are POSIX-only");

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 10_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (read()) return true;
  return read();
};
const verdict = (a: SteerAnswer): string => (a.ok ? `ok/${a.delivered}` : `${a.code}/${a.outcome}`);

const dir = mkdtempSync(join(tmpdir(), "codex-steer-"));
const BIN = join(dir, "fake-codex");
writeFileSync(BIN, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("./fake-codex.mjs", import.meta.url))}" "$@"\n`);
chmodSync(BIN, 0o755);
const END_MARK = join(dir, "end");

interface Entry { ev: string; method?: string; path?: string; pid?: number; turnId?: string; expected?: string; active?: string; input?: { text?: string }[] }
const entries = (log: string): Entry[] => existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Entry) : [];
const steers = (log: string) => entries(log).filter((e) => e.ev === "recv" && e.method === "turn/steer").length;

/** The run map as the event plane keeps it: the shipped mapper over the rollout lines read so far. */
function runView(driver: AppServerDriver, log: string) {
  let runs = 0;
  const mapper = createCodexMapper({ threadId: driver.thread!, mintRunId: () => `run-${++runs}` });
  let read = 0;
  return {
    /** Read the rollout up to now. */
    catchUp(): void {
      const path = entries(log).find((e) => e.ev === "rollout")?.path;
      const lines = path && existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
      for (const line of lines.slice(read)) mapper.map(JSON.parse(line) as CodexRecord);
      read = lines.length;
    },
    openRun: (): CodexSteerTarget | undefined => {
      const run = mapper.openRun();
      return run ? { threadId: driver.thread!, ...run } : undefined;
    },
  };
}

let seq = 0;
const ask = (lane: ReturnType<SteerLane["attach"]>, text: string, run: { threadId: string; runId: string }) =>
  lane.steer({ text, run, key: `key-${String(++seq).padStart(12, "0")}`, envelopeId: `env-${seq}` }, { deadlineMs: 30_000, receivedAt: performance.now() });

async function withDriver(env: Record<string, string>, body: (driver: AppServerDriver, log: string) => Promise<void>): Promise<void> {
  const log = join(dir, `fake-${++seq}.jsonl`);
  Object.assign(process.env, { FAKE_CODEX_LOG: log, FAKE_CODEX_ROLLOUT: "1", FAKE_CODEX_END_MARK: END_MARK, ...env });
  const driver = new AppServerDriver({ cwd: dir, codexHome: dir, configOverrides: [], bin: BIN, log: () => {} });
  let closed = false;
  driver.once("closed", () => (closed = true));
  try {
    await driver.start();
    await body(driver, log);
  } finally {
    // A child already gone has nothing to stop, and `stop()` would wait for an exit that fired.
    if (!closed) await driver.stop().catch(() => {});
    for (const k of Object.keys(env)) delete process.env[k];
  }
}

console.log("\nCodex answer codes, on a stub driver");
{
  const target: CodexSteerTarget = { threadId: "t1", runId: "r1", turnId: "turn_1" };
  const outcome = async (thread: string, answer: () => Promise<string | undefined>): Promise<string> => {
    let sent = false;
    const d = codexSteer({ armed: true, openRun: () => target, driver: () => ({ activeBuild: undefined, thread, steerTurn: () => ((sent = true), answer()) }) });
    try {
      await d.steer(target, { id: "s", text: "x" });
      return sent ? "delivered" : "delivered-unsent";
    } catch (e) {
      return `${e instanceof SteerRefused ? "refused" : "unknown"}${sent ? "" : "-unsent"}`;
    }
  };
  const rpc = (code: number) => () => Promise.reject(new AppServerRpcError(code, `code ${code}`));
  check("Codex naming the turn it was sent to is delivered", (await outcome("t1", async () => "turn_1")) === "delivered");
  check("-32600 (its guard, no turn, not steerable, empty, draining) is refused", (await outcome("t1", rpc(-32600))) === "refused");
  check("-32602 (input over the limit) is refused", (await outcome("t1", rpc(-32602))) === "refused");
  check("-32603 (internal, which can follow the push) is unknown", (await outcome("t1", rpc(-32603))) === "unknown");
  check("an answer naming another turn is unknown", (await outcome("t1", async () => "turn_2")) === "unknown");
  check("an answer naming no turn is unknown", (await outcome("t1", async () => undefined)) === "unknown");
  check("a transport error is unknown", (await outcome("t1", () => Promise.reject(new Error("app-server gone (turn/steer)")))) === "unknown");
  check("a thread that changed after the target was resolved is refused, and nothing is sent", (await outcome("t2", async () => "turn_1")) === "refused-unsent");
  const settled = codexSteer({ armed: true, openRun: () => target, driver: () => ({ activeBuild: undefined, thread: "t1", steerTurn: async () => "turn_1" }) });
  check("Codex's steer resolves with nothing held back: the words are in the turn when it does, never pending", (await settled.steer(target, { id: "s", text: "x" }) as unknown) === undefined);
  check("a driver with no measured build omits both steer words", settled.reach === undefined && settled.as === undefined);
  const d = codexSteer({ armed: true, openRun: () => target, driver: () => ({ activeBuild: undefined, thread: "t2", steerTurn: async () => "turn_1" }) });
  let refused = false;
  try { d.steerTarget({ threadId: "t1", runId: "r1" }); } catch (e) { refused = e instanceof SteerRefused; }
  check("steerTarget refuses a run on a thread Codex no longer runs", refused);
}

try {
  console.log("\nunarmed and idle seats");
  await withDriver({ FAKE_CODEX_BUILD: "0.173.0" }, async driver => {
    const steer = codexSteer({ armed: true, openRun: () => undefined, driver: () => driver });
    check("an unmeasured build omits both steer words", steer.as === undefined && steer.reach === undefined);
  });
  await withDriver({ FAKE_CODEX_BUILD: "0.172.0" }, async (driver, log) => {
    const view = runView(driver, log);
    const unarmed = new SteerLane({ warn: () => {} }).attach(codexSteer({ armed: false, openRun: view.openRun, driver: () => driver }));
    check("a seat that publishes no activity serves no steer", unarmed.served() === false);
    check("the unarmed 0.172.0 seat omits both steer words", unarmed.as() === undefined && unarmed.reach() === undefined);
    const off = await ask(unarmed, "hello", { threadId: driver.thread!, runId: "run-1" });
    check("and the lane answers unimplemented, not-executed", verdict(off) === "unimplemented/not-executed" && !off.ok && off.message.includes("publishes no activity"), off);
    const lane = new SteerLane({ warn: () => {} }).attach(codexSteer({ armed: true, openRun: view.openRun, driver: () => driver }));
    check("an armed seat serves steer", lane.served() === true);
    check("0.172.0 adds user input on the next request", lane.as() === "user" && lane.reach() === "next-request");
    const idle = await ask(lane, "hello", { threadId: driver.thread!, runId: "run-1" });
    check("with no run open, the lane refuses failed-precondition, not-executed, before Codex is asked", verdict(idle) === "failed-precondition/not-executed" && steers(log) === 0, [idle, steers(log)]);
  });

  console.log("\na steer on the open run, and a stale one while a later turn runs");
  await withDriver({}, async (driver, log) => {
    const stale = runView(driver, log);
    const fresh = runView(driver, log);
    const lane = new SteerLane({ warn: () => {} }).attach(codexSteer({ armed: true, openRun: fresh.openRun, driver: () => driver }));
    const staleLane = new SteerLane({ warn: () => {} }).attach(codexSteer({ armed: true, openRun: stale.openRun, driver: () => driver }));
    await driver.startTurn("SLOW one");
    const opened = await until(() => (fresh.catchUp(), fresh.openRun()?.turnId === "turn_1"));
    stale.catchUp();
    check("the mapper shows run-1 open on Codex's turn_1", opened, fresh.openRun());
    const first = await ask(lane, "WORDS-ONE", { threadId: driver.thread!, runId: "run-1" });
    const sent = entries(log).find((e) => e.ev === "recv" && e.method === "turn/steer") as (Entry & { params?: { expectedTurnId?: string; threadId?: string } }) | undefined;
    check("a steer on the open run is delivered, running-turn", verdict(first) === "ok/running-turn", first);
    check("it went to Codex as turn/steer with that run's turn as expectedTurnId", sent?.params?.expectedTurnId === "turn_1" && sent.params.threadId === driver.thread, sent);
    check("Codex put the words in turn_1", entries(log).some((e) => e.ev === "steered" && e.turnId === "turn_1" && e.input?.[0]?.text === "WORDS-ONE"));
    await until(() => !driver.busy, 5000);
    await driver.startTurn("WAITEND two");
    await until(() => (fresh.catchUp(), fresh.openRun()?.turnId === "turn_2"));
    check("the stale view still shows run-1 on turn_1 while Codex runs turn_2", stale.openRun()?.turnId === "turn_1" && fresh.openRun()?.runId === "run-2", [stale.openRun(), fresh.openRun()]);
    const late = await ask(staleLane, "WORDS-LATE", { threadId: driver.thread!, runId: "run-1" });
    check("the stale steer sends turn_1, Codex's guard refuses it, and the lane answers refused, not-executed",
      verdict(late) === "failed-precondition/not-executed" && entries(log).some((e) => e.ev === "steerRefused" && e.expected === "turn_1" && e.active === "turn_2"), late);
    check("nothing reached turn_2", !entries(log).some((e) => e.ev === "steered" && e.turnId === "turn_2"));
    const before = steers(log);
    const caught = await ask(lane, "WORDS-OLD", { threadId: driver.thread!, runId: "run-1" });
    check("with the view caught up, run-1 is refused before Codex is asked", verdict(caught) === "failed-precondition/not-executed" && steers(log) === before, [caught, steers(log) - before]);
    const now = await ask(lane, "WORDS-TWO", { threadId: driver.thread!, runId: "run-2" });
    check("and the running run-2 takes the words", verdict(now) === "ok/running-turn" && entries(log).some((e) => e.ev === "steered" && e.turnId === "turn_2" && e.input?.[0]?.text === "WORDS-TWO"), now);
    writeFileSync(END_MARK, "");
  });
  rmSync(END_MARK, { force: true });

  console.log("\na child that dies with the steer unanswered");
  await withDriver({ FAKE_CODEX_STEER_SILENT: "1" }, async (driver, log) => {
    const view = runView(driver, log);
    const lane = new SteerLane({ warn: () => {} }).attach(codexSteer({ armed: true, openRun: view.openRun, driver: () => driver }));
    await driver.startTurn("WAITEND held");
    await until(() => (view.catchUp(), view.openRun() !== undefined));
    const pending = ask(lane, "WORDS-LOST", { threadId: driver.thread!, runId: "run-1" });
    await until(() => entries(log).some((e) => e.ev === "steerUnanswered"));
    const pid = entries(log).find((e) => e.ev === "argv")?.pid;
    if (pid) process.kill(pid, "SIGKILL");
    const lost = await pending;
    check("the lane answers internal, unknown: the words may be in the turn", verdict(lost) === "internal/unknown", lost);
  });
} finally {
  rmSync(dir, { recursive: true, force: true });
}

finish();
