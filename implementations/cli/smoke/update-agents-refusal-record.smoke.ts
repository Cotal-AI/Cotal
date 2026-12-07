/** A running-agents refusal from the Manager check keeps recording the wait for agents: the record tests its type, never its words. */
import "./update-isolation.js";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withRemoteExchangeRetry } from "@cotal-ai/auth";
import { CommandFailure, homeCotalDir } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { executeUpdate, updateRuntime, type UpdateRuntime } from "../src/commands/update.js";
import { isRunningAgentsRefusal, runningAgentsRefusal } from "../src/commands/update-continuity.js";

const { check, finish } = createSuite();

const AGENTS = "waiting for agents to stop";
const STEP = "running-manager-continuity-check";
const SENTENCE = "running manager continuity check refused; see update-attempt.log for the detail";
const SUMMARY = "scout: 2 seat(s)";
type Attempt = { failures?: number; deferred?: string; result?: string; next?: number; refusal?: { step: string; code?: string } };

const attemptPath = () => join(homeCotalDir(), "update-attempt.json");
const readAttempt = (): Attempt => JSON.parse(readFileSync(attemptPath(), "utf8"));

/** The registry check for the self route holds a new release for an hour, so the cell records that the release was seen two hours ago. */
function releaseSeenLongAgo(): void {
  mkdirSync(homeCotalDir(), { recursive: true, mode: 0o700 });
  const now = Date.now();
  writeFileSync(join(homeCotalDir(), "update-check.json"), `${JSON.stringify({ v: 1, latest: "0.13.2", attemptedAt: now, checkedAt: now, firstSeenAt: now - 2 * 3_600_000 })}\n`);
}

/** One automatic update attempt through the real executeUpdate, with the Manager check throwing `error`. */
async function attempt(route: "self" | "reconcile", error: Error, wrapped = false): Promise<{ code: number; err: string[]; before: number; after: number; record: Attempt }> {
  const err: string[] = [];
  const previous = process.env.COTAL_AUTO_UPDATE;
  process.env.COTAL_AUTO_UPDATE = "1";
  rmSync(attemptPath(), { force: true });
  releaseSeenLongAgo();
  const rt: UpdateRuntime = {
    ...updateRuntime,
    env: { COTAL_AUTO_UPDATE: "1" },
    version: () => "0.13.1",
    checkout: () => false,
    isCurrent: () => false,
    canDeferConnectorBootstrap: () => false,
    preflightReplacement: async () => {},
    // The daemon's own check runs inside this wrapper and awaits before it throws; a cell can ask for the same shape.
    reportRunningManager: async () => { if (!wrapped) throw error; return withRemoteExchangeRetry(async () => { await Promise.resolve(); throw error; }); },
    reconcile: async () => {},
    refreshConnectors: async () => {}, refreshClients: async () => [],
    extensions: () => [],
    claimUpdatePass: () => () => {},
    npm: args => {
      if (args[0] !== "view") throw new Error(`an update that the Manager check refuses never installs: ${args.join(" ")}`);
      return { status: 0, stdout: JSON.stringify("0.13.2"), stderr: "" };
    },
    out: () => {},
    err: text => { err.push(text); },
  };
  const before = Date.now();
  try {
    const code = await executeUpdate(route === "self", rt);
    const record = readAttempt();
    return { code, err, before, after: Date.now(), record };
  } finally {
    if (previous === undefined) delete process.env.COTAL_AUTO_UPDATE;
    else process.env.COTAL_AUTO_UPDATE = previous;
  }
}

/** The retry time lies between sixty seconds after the clock read before the attempt and sixty seconds after the clock read after it. */
const sixtySeconds = (a: Attempt, window: { before: number; after: number }) => typeof a.next === "number" && a.next >= window.before + 60_000 && a.next <= window.after + 60_000;

// The Windows hosted legacy Manager that still has running agents: the daemon's own refusal says agents hold the update. It is a classified failure built by
// one function that the daemon and these cells share, and the record tests that, not the words, so it keeps recording the wait on both routes.
for (const [route, label] of [["self", "the update --self route"], ["reconcile", "the plain update route"]] as const) {
  const agents = await attempt(route, runningAgentsRefusal(SUMMARY));
  check(`${label}: the hosted legacy Manager with running agents exits 1`, agents.code === 1, agents.code);
  check(`${label}: it records the wait for agents`, agents.record.deferred === AGENTS && agents.record.result === AGENTS, agents.record);
  check(`${label}: it records no refusal`, agents.record.refusal === undefined, agents.record);
  check(`${label}: it counts no failure and retries in about a minute`, agents.record.failures === 0 && sixtySeconds(agents.record, agents), agents.record);
  check(`${label}: its terminal line keeps the message and the remedy`, agents.err.some(line => line.includes(`cannot preserve running agents on this computer during update (${SUMMARY}); restarting would end them`) && line.includes("cotal update --self --stop-agents")), agents.err);
  const words = await attempt(route, new CommandFailure("refused", "LIFECYCLE_BLOCKED", `cannot preserve running agents on this computer during update (${SUMMARY}); restarting would end them`));
  check(`${label}: a failure that only says the same words is a refusal, not the wait`, words.record.deferred === SENTENCE && words.record.refusal?.step === STEP && !JSON.stringify(words.record).includes("scout"), words.record);
}

// The marker lives in one process, so the throw and both catches have to run in the same one. On the real path they do: the daemon's check runs inside
// withRemoteExchangeRetry (an async-local scope that rethrows the same object), and the two catches call rt.reportRunningManager on the runtime that
// holds it. These cells drive the real catches through that same wrapper, and pin the source span that has no process, worker or JSON hop in it.
for (const [route, label] of [["self", "the update --self route"], ["reconcile", "the plain update route"]] as const) {
  const through = await attempt(route, runningAgentsRefusal(SUMMARY), true);
  check(`${label}: the refusal thrown inside the daemon's own wrapper after an await still records the wait for agents`, through.record.deferred === AGENTS && through.record.refusal === undefined, through.record);
  const lost = await attempt(route, new Error("the refusal came back from another process", { cause: JSON.parse(JSON.stringify(runningAgentsRefusal(SUMMARY))) }), true);
  check(`${label}: control: a copy that crossed a process boundary as JSON is a refusal, so a hop would turn this wait into a refusal`, lost.record.deferred === SENTENCE && lost.record.refusal?.step === STEP, lost.record);
}
{
  const failure = runningAgentsRefusal(SUMMARY);
  check("the marker survives an async scope and a promise chain", await withRemoteExchangeRetry(async () => { await Promise.resolve(); return Promise.reject(failure).catch(error => error === failure && isRunningAgentsRefusal(error)); }), "lost");
  check("control: the marker does not survive JSON", !isRunningAgentsRefusal(JSON.parse(JSON.stringify(failure))), "kept");
  check("control: the marker does not survive a structured clone", !isRunningAgentsRefusal(structuredClone(failure)), "kept");
}
{
  const entry = readFileSync(new URL("../../../bin/daemon/update-entry.ts", import.meta.url), "utf8");
  const start = entry.indexOf("reportRunningManager: (flags: Record<string, unknown>) => withRemoteExchangeRetry(async () => {");
  const end = entry.indexOf("throw runningAgentsRefusal(summary);");
  const span = start >= 0 && end > start ? entry.slice(start, end) : "";
  check("the daemon's check and its throw are in one span of the update entry", span.length > 0, [start, end]);
  const hops = ["spawn", "fork(", "Worker", "process.send", "execFile", "JSON.", "structuredClone", "postMessage"].filter(token => span.includes(token));
  check("that span has no process, worker or JSON hop between the check and the throw", hops.length === 0, hops);
  check("the only wrapper around the check is the async scope that rethrows the same object", span.startsWith("reportRunningManager: (flags: Record<string, unknown>) => withRemoteExchangeRetry(async () => {"), span.slice(0, 120));
  const runtimeAt = entry.indexOf("const runtime = { ...updateRuntime,");
  const runAt = entry.indexOf("await update(args, runtime);");
  check("the runtime that holds the check is handed to update() in the same function, with the check inside it", runtimeAt >= 0 && start > runtimeAt && runAt > start, [runtimeAt, start, runAt]);
  check("the refusal is thrown only where the hosted-generation watcher is not used, which is Windows", entry.slice(Math.max(0, end - 400), end).includes("if (usesHostedGenerationWatcher()) return deferForWorkflow(waitForLegacySeats"), "no watcher guard before the throw");
  const update = readFileSync(new URL("../src/commands/update.ts", import.meta.url), "utf8");
  const continuity = readFileSync(new URL("../src/commands/update-continuity.ts", import.meta.url), "utf8");
  check("the update's own catch calls the check directly on its runtime and tests the marker in the same catch", /await rt\.reportRunningManager\(target\) === "legacy"[\s\S]{0,260}catch \(e\)[\s\S]{0,420}isRunningAgentsRefusal\(e\)/.test(update), "pattern not found");
  check("the admission catch calls the check directly on its runtime and tests the marker in the same catch", /await rt\.reportRunningManager\(target\) === "legacy"[\s\S]{0,320}catch \(e\)[\s\S]{0,260}isRunningAgentsRefusal\(e\)/.test(continuity), "pattern not found");
}

// The failure keeps everything it had, and the marker is not part of it.
{
  const failure = runningAgentsRefusal(SUMMARY);
  check("the failure keeps its outcome, its code, its message and its remedy", failure.outcome === "refused" && failure.code === "LIFECYCLE_BLOCKED"
    && failure.message === `cannot preserve running agents on this computer during update (${SUMMARY}); restarting would end them` && failure.remedy?.includes("cotal update --self --stop-agents") === true, [failure.outcome, failure.code, failure.message]);
  check("the failure's JSON carries no marker", JSON.stringify(failure) === JSON.stringify(new CommandFailure("refused", "LIFECYCLE_BLOCKED", failure.message, { remedy: failure.remedy })), JSON.stringify(failure));
  check("the failure has no native code, so no JSON envelope gains one", failure.native === undefined, failure.native);
}

// The daemon builds that refusal with the shared function and no longer spells it out, so the daemon and these cells cannot drift apart.
{
  const source = readFileSync(new URL("../../../bin/daemon/update-entry.ts", import.meta.url), "utf8");
  check("the daemon throws the shared running-agents refusal", source.includes("throw runningAgentsRefusal(summary)"), "no call found");
  check("the daemon no longer builds that failure by hand", !source.includes('new CommandFailure("refused", "LIFECYCLE_BLOCKED", `cannot preserve running agents'), "the hand-built failure is still there");
}

finish();
