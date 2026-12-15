import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { killAndAwaitExit, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { observeExecutionVersion } from "../cotal.js";

const exec = promisify(execFile);
const from = "0.151.2", target = "0.151.3";
const attemptMs = 240_000;
// Match the production convergence silence budget, with a separate absolute fixture cap.
const silenceMs = 120_000;
const probeMs = 10_000;
const baselineMs = 60_000;

interface Fixture {
  arm: "A" | "B" | "control" | "stopped" | "already-stopped";
  restartPoint?: "early" | "late";
  cliNode: string;
  cliEntry: string;
  root: string;
  env: NodeJS.ProcessEnv;
  globalPrefix: string;
  registryUrl: string;
  unit: string;
  nativeEnv: NodeJS.ProcessEnv;
  stopService(): Promise<unknown>;
  check(name: string, condition: boolean, detail?: unknown): void;
  endAgent?(): Promise<boolean>;
}

interface Lifetime { pid: number; start: string; exit?: string; }
interface Status {
  version?: string;
  pid?: number;
  state?: string;
  generation?: { waiting?: string };
  managers?: { pid?: number; managerVersion?: string; state?: string; startup?: { progress?: number } }[];
}

interface ProbeCounts { answered: number; refused: number; timedOut: number; unclassified: number; }

function native(fixture: Fixture, args: string[]) {
  return exec("/usr/bin/systemctl", ["--user", "--no-ask-password", ...args, fixture.unit], {
    env: fixture.nativeEnv, encoding: "utf8", timeout: 1_500,
  });
}

async function lifetime(fixture: Fixture): Promise<Lifetime> {
  const { stdout } = await native(fixture, ["show", "-p", "MainPID", "-p", "ExecMainStartTimestampMonotonic", "-p", "ExecMainExitTimestampMonotonic", "-p", "ActiveState"]);
  const pid = Number(/^MainPID=(\d+)$/m.exec(stdout)?.[1] ?? 0);
  const start = /^ExecMainStartTimestampMonotonic=(\d+)$/m.exec(stdout)?.[1] ?? "0";
  const exit = /^ExecMainExitTimestampMonotonic=(\d+)$/m.exec(stdout)?.[1];
  console.log(new Date().toISOString(), "unit", fixture.unit, JSON.stringify(stdout.trim().split("\n")));
  return { pid, start, ...(exit && exit !== "0" ? { exit } : {}) };
}

function sameLifetime(a: Lifetime, b: Lifetime): boolean { return a.pid === b.pid && a.start === b.start; }

async function observedMainPid(fixture: Fixture): Promise<number> {
  try { return (await lifetime(fixture)).pid; }
  catch (error) {
    if (error instanceof Error && /could not be found|not loaded/i.test(error.message)) return 0;
    throw error;
  }
}

async function status(fixture: Fixture, counts: ProbeCounts, timeout = probeMs): Promise<Status | undefined> {
  const started = Date.now();
  const result = await exec(fixture.cliNode, [fixture.cliEntry, "daemon", "status", "--json"], {
    cwd: fixture.root, env: { ...fixture.env, ...smokeTelemetryOff }, timeout, killSignal: "SIGKILL",
  }).then(value => ({ stdout: value.stdout, error: undefined }),
    (error: { stdout?: string; code?: string | number; killed?: boolean; signal?: string }) => ({ stdout: error.stdout, error }));
  const elapsedMs = Date.now() - started;
  if (result.error?.killed && result.error.signal === "SIGKILL") {
    counts.timedOut++;
    console.log(new Date().toISOString(), `probe timed out after ${elapsedMs} ms`);
    return;
  }
  try {
    const doc = JSON.parse(result.stdout ?? "") as { result?: Status; error?: { code?: string } };
    if (!doc.result && !doc.error?.code) throw new Error("unclassified status result");
    if (doc.result) counts.answered++;
    else counts.refused++;
    console.log(new Date().toISOString(), "status", JSON.stringify(doc.result ? {
      pid: doc.result.pid, version: doc.result.version, state: doc.result.state, waiting: doc.result.generation?.waiting, elapsedMs,
    } : { refused: doc.error?.code, elapsedMs }));
    return doc.result;
  } catch {
    counts.unclassified++;
    console.log(new Date().toISOString(), "status probe did not return a classified result", { code: result.error?.code, elapsedMs });
  }
}

async function waitForBaseline(fixture: Fixture, counts: ProbeCounts): Promise<Status | undefined> {
  const deadline = Date.now() + baselineMs;
  while (Date.now() < deadline) {
    const answer = await status(fixture, counts, Math.min(probeMs, Math.max(1, deadline - Date.now())));
    if (answer?.version === from && answer.state === "ready") return answer;
    if (Date.now() < deadline) await sleep(Math.min(1000, deadline - Date.now()));
  }
}

function captureUpdate(fixture: Fixture, env: NodeJS.ProcessEnv, stopAgents: boolean, onLine?: (line: string) => void) {
  const started = Date.now();
  const child = spawn(join(fixture.globalPrefix, "bin", "cotal"), ["update", "--self", ...(stopAgents ? ["--stop-agents"] : []), "--plain"], {
    cwd: fixture.root, env,
    stdio: ["ignore", "pipe", "pipe"], timeout: attemptMs, killSignal: "SIGKILL",
  });
  const lines: string[] = [];
  const lineTimes = new Map<string, number>();
  for (const [label, stream] of [["stdout", child.stdout], ["stderr", child.stderr]] as const) {
    let tail = "";
    const record = (line: string) => {
      console.log(new Date().toISOString(), `update ${child.pid} ${label}`, line);
      lines.push(line);
      lineTimes.set(line, Date.now());
      onLine?.(line);
    };
    stream.setEncoding("utf8");
    stream.on("data", (text: string) => {
      const complete = (tail + text).split(/\r?\n/);
      tail = complete.pop() ?? "";
      for (const line of complete) record(line);
    });
    stream.on("end", () => { if (tail) record(tail); });
  }
  const finished = new Promise<{ code: number | null; signal: NodeJS.Signals | null; actionable: boolean; endedAt: number; lineSeenAt: (fragment: string) => number | undefined }>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code, signal) => {
      console.log(new Date().toISOString(), "update exit", { pid: child.pid, code, signal, elapsedSeconds: (Date.now() - started) / 1000 });
      resolve({ code, signal, endedAt: Date.now(), lineSeenAt: fragment => [...lineTimes].find(([line]) => line.includes(fragment))?.[1], actionable: lines.some(line => /\b(?:run|retry|inspect|restore|wait|check)\b.*(?:cotal|systemctl|journalctl|again|finishes)/i.test(line)) });
    });
  });
  return { child, finished, started };
}

/** Prove npm selects the offered fixture archive before the updater can mutate the install. */
async function assertFixtureTarget(fixture: Fixture): Promise<NodeJS.ProcessEnv> {
  const registry = new URL(fixture.registryUrl);
  assert.equal(registry.protocol, "http:");
  assert.equal(registry.hostname, "127.0.0.1");
  assert.equal(registry.href, `${registry.origin}/`);
  const npmConfig = join(fixture.root, "overlap.npmrc");
  const npmGlobalConfig = join(fixture.root, "overlap-global.npmrc");
  writeFileSync(npmConfig, "", { mode: 0o600 });
  writeFileSync(npmGlobalConfig, "", { mode: 0o600 });
  const env = Object.fromEntries(Object.entries(fixture.env).filter(([key]) => !/^npm_config_|^(?:https?|all|no)_proxy$/i.test(key)));
  Object.assign(env, {
    npm_config_registry: registry.origin, npm_config_prefix: fixture.globalPrefix,
    npm_config_userconfig: npmConfig, npm_config_globalconfig: npmGlobalConfig,
    npm_config_audit: "false", npm_config_update_notifier: "false", NO_COLOR: "1", ...smokeTelemetryOff,
  });
  const options = { cwd: fixture.root, env, encoding: "utf8" as const, timeout: probeMs };
  const configured = await exec("npm", ["config", "get", "registry"], options);
  assert.equal(new URL(configured.stdout.trim()).origin, registry.origin, "npm must use only the fixture registry");
  const release = await exec("npm", ["view", "cotal-ai@latest", "version", "dist.tarball", "--json", "--fetch-retries=0"], options);
  const metadata = JSON.parse(release.stdout) as { version?: string; "dist.tarball"?: string };
  assert.equal(metadata.version, target, "updater must select the synthetic target");
  assert.equal(metadata["dist.tarball"], `${registry.origin}/cotal-ai-${target}.tgz`, "target archive must stay on the fixture registry");
  console.log(new Date().toISOString(), "fixture update target verified", { version: target, registry: registry.origin });
  return env;
}

function alive(child: ChildProcess): boolean { return child.pid !== undefined && child.exitCode === null && child.signalCode === null; }

/** Use the existing fixture's service, registry and optional retained seat. */
export async function checkServiceUpdateOverlap(fixture: Fixture): Promise<void> {
  assert.match(fixture.unit, /^cotal-handoff-smoke-\d+\.service$/);
  const updateEnv = await assertFixtureTarget(fixture);
  const began = Date.now();
  let failed = false;
  const check = (name: string, condition: boolean, detail?: unknown) => {
    failed ||= !condition;
    fixture.check(name, condition, detail);
  };
  const counts: ProbeCounts = { answered: 0, refused: 0, timedOut: 0, unclassified: 0 };
  const initial = await waitForBaseline(fixture, counts);
  if (!initial) {
    console.log("status probe counts", counts);
    console.log("overlap evidence", { milestoneSeen: fixture.arm === "A" ? false : "not applicable", lifetimeChangedDuringUpdate: false, firstUpdateExitCode: null });
    check("fixture service must answer on X within 60 seconds", false);
    check("overlap not reached", false);
    return;
  }
  const baseline = await lifetime(fixture);
  assert.ok(baseline.pid > 0, "fixture service has no native MainPID");
  if (fixture.arm === "already-stopped") {
    await fixture.stopService();
    assert.equal(await observedMainPid(fixture), 0, "fixture must be stopped before the update starts");
    const attempt = captureUpdate(fixture, updateEnv, false);
    const result = await attempt.finished;
    check("already-stopped: update succeeds without starting the transient service", result.code === 0 &&
      result.lineSeenAt("service is transient; not started") !== undefined && await observedMainPid(fixture) === 0,
      { elapsedMs: result.endedAt - attempt.started });
    return;
  }
  const hosted = initial.managers?.filter(manager => manager.pid !== undefined) ?? [];
  assert.equal(hosted.length, fixture.arm === "B" ? 1 : 0, "fixture hosted Manager count");
  if (fixture.arm === "B") assert.equal(hosted[0]?.managerVersion, from, "fixture must host the X Manager");
  const children: ChildProcess[] = [];
  let latestLifetime = baseline, latestStatus: Status = initial, progress = Date.now(), firstAnswerOnTarget: number | undefined;
  let overlapSeconds: number | undefined, first: ReturnType<typeof captureUpdate> | undefined;
  let restart: Promise<unknown> | undefined, restartError: unknown;
  let restartFrom: Lifetime | undefined, restartTo: Lifetime | undefined;
  let observedMilestoneVersion: string | undefined;
  let milestoneSeen = false, firstExit: number | null | undefined;
  let lifetimeChangedDuringUpdate = false;
  let seatEndedAt: number | undefined, restartAfterSeat = false;
  let answerDeadline: number | undefined;
  let highWater = -1;
  let stopSampling = false;
  const observe = async () => {
    while (!stopSampling) {
      const tick = Date.now();
      const observed = await lifetime(fixture).catch(error => {
        console.log(new Date().toISOString(), "unit observation failed", (error as { code?: string }).code);
        return undefined;
      });
      if (observed?.exit && restartFrom && observed.start === restartFrom.start) {
        restartFrom = { ...restartFrom, exit: observed.exit };
      }
      if (observed && observed.pid > 0 && !sameLifetime(observed, latestLifetime)) {
        latestLifetime = observed;
        if (seatEndedAt !== undefined) restartAfterSeat = true;
        if (children.some(alive)) lifetimeChangedDuringUpdate = true;
        if (restartFrom && first && alive(first.child) && observed.pid !== restartFrom.pid && observed.start !== restartFrom.start && !restartTo) {
          restartTo = observed;
          overlapSeconds = (Date.now() - first.started) / 1000;
          progress = Date.now();
          answerDeadline ??= progress + attemptMs;
        } else if (seatEndedAt !== undefined && answerDeadline === undefined) {
          progress = Date.now();
          answerDeadline = progress + attemptMs;
        }
      }
      if (!stopSampling) await sleep(Math.max(0, 1000 - (Date.now() - tick)));
    }
  };
  const observeStatus = async () => {
    while (!stopSampling) {
      const tick = Date.now();
      const answer = await status(fixture, counts);
      if (answer) {
        const stages = ["preparing activation", "preparing the worker runtime", "worker runtime retained", "systemd started the worker process",
          "worker authenticated", "worker initialized", "Daemon worker verified retained Managers"];
        const stage = stages.findIndex(text => answer.generation?.waiting?.includes(text));
        if (stage > highWater && Date.now() <= progress + silenceMs) {
          highWater = stage;
          progress = Date.now();
        }
        if (answer.version === target && answer.state === "ready" && firstAnswerOnTarget === undefined) {
          const now = Date.now();
          if (answerDeadline === undefined || (now <= answerDeadline && now <= progress + silenceMs)) firstAnswerOnTarget = now;
          console.log(new Date().toISOString(), "first answer on Y", { pid: answer.pid, version: answer.version });
        }
        latestStatus = answer;
      }
      if (!stopSampling) await sleep(Math.max(0, 1000 - (Date.now() - tick)));
    }
  };
  const sampling = Promise.all([observe(), observeStatus()]);
  try {
    const start = (stopAgents: boolean, onLine?: (line: string) => void) => {
      const attempt = captureUpdate(fixture, updateEnv, stopAgents, onLine);
      children.push(attempt.child);
      return attempt;
    };
    first = start(fixture.arm === "B", line => {
      const milestone = fixture.restartPoint === "early" ? /installing cotal-ai@.*beside the running version/ : /^Reconciling installed cotal-ai@/;
      if (fixture.arm === "B" || !milestone.test(line)) return;
      milestoneSeen = true;
      if (fixture.arm === "control") return;
      if (restart || !first || !alive(first.child)) return;
      try {
        observedMilestoneVersion = observeExecutionVersion(join(fixture.globalPrefix, "lib/node_modules/cotal-ai"));
      } catch { /* The milestone assertion reports an unreadable install. */ }
      console.log(new Date().toISOString(), fixture.arm === "stopped" ? "stop fixture service during update" : "queue one fixture service restart", { pid: first.child.pid, secondsIn: (Date.now() - first.started) / 1000 });
      restartFrom = latestLifetime;
      restart = (fixture.arm === "stopped" ? fixture.stopService() : native(fixture, ["restart", "--no-block"]))
        .catch(error => { restartError = error; });
    });
    const answer = await first.finished;
    firstExit = answer.code;
    await restart;
    if (fixture.arm === "stopped") {
      const postUpdate = answer.lineSeenAt(" in use and reconciled") ?? answer.lineSeenAt(" installed globally and reconciled");
      const elapsedMs = postUpdate === undefined ? undefined : answer.endedAt - postUpdate;
      check("stopped: the fixture service was stopped inside the update and stays down", milestoneSeen && restart !== undefined && !restartError &&
        await observedMainPid(fixture) === 0);
      check("stopped: update exits 3 with the unchanged sentence within the status deadline", answer.code === 3 &&
        answer.lineSeenAt("the installed daemon did not answer after update") !== undefined &&
        elapsedMs !== undefined && elapsedMs >= silenceMs - 5_000 && elapsedMs <= silenceMs + 20_000,
        { elapsedMs, totalMs: answer.endedAt - first.started, statusBudgetMs: silenceMs, marginMs: 20_000 });
      return;
    }
    check(`${fixture.arm}: first update exits zero`, answer.code === 0, answer);
    if (answer.code !== 0) {
      console.log(new Date().toISOString(), "needed a second run");
      check(`${fixture.arm}: nonzero update names a next step`, answer.actionable);
      const retry = await start(fixture.arm === "B").finished;
      check(`${fixture.arm}: same command retry exits zero without intervention`, retry.code === 0, retry);
    } else if (fixture.arm === "B") {
      const current = await status(fixture, counts);
      if (current?.version === target && current.state === "ready") {
        latestStatus = current;
        firstAnswerOnTarget ??= Date.now();
        console.log(new Date().toISOString(), "first update already finished the upgrade; field restart order did not occur");
      } else {
        assert.ok(fixture.endAgent);
        seatEndedAt = Date.now();
        const ended = await fixture.endAgent();
        console.log(new Date().toISOString(), "explicit fixture agent stop", { ended });
        const followup = await start(false).finished;
        check("B: field-order update exits zero", followup.code === 0, followup);
        if (followup.code !== 0) {
          console.log(new Date().toISOString(), "needed a second run");
          check("B: nonzero field-order update names a next step", followup.actionable);
          const retry = await start(false).finished;
          check("B: same field-order command retry exits zero without intervention", retry.code === 0, retry);
        }
      }
    }
    if (fixture.arm === "A") {
      check("A: native restart landed while the updater was alive", restart !== undefined && !restartError && overlapSeconds !== undefined);
      check("A: the restart was requested at the selected package milestone", observedMilestoneVersion === (fixture.restartPoint === "early" ? from : target), { observedMilestoneVersion });
      console.log(new Date().toISOString(), "observed restart overlap", { restartPoint: fixture.restartPoint, overlapSeconds, before: restartFrom, after: restartTo });
    }
    if (fixture.arm === "control") check("control: no-restart update reached the reconcile milestone", milestoneSeen);
    const waitStarted = Date.now();
    if (answerDeadline === undefined) {
      progress = waitStarted;
      answerDeadline = waitStarted + attemptMs;
    }
    while ((latestStatus.version !== target || latestStatus.state !== "ready") &&
      Date.now() - progress < silenceMs && Date.now() < answerDeadline) await sleep(250);
    check(`${fixture.arm}: native service answers on Y`, firstAnswerOnTarget !== undefined && latestStatus.version === target &&
      latestStatus.state === "ready", {
      firstAnswerSeconds: firstAnswerOnTarget === undefined ? undefined : (firstAnswerOnTarget - first.started) / 1000,
      initialPid: baseline.pid, currentPid: latestLifetime.pid, version: latestStatus.version, restartAfterSeat,
    });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    stopSampling = true;
    await Promise.all(children.filter(alive).map(child => killAndAwaitExit(child, "SIGKILL")));
    await sampling;
    console.log("status probe counts", counts);
    console.log("overlap evidence", {
      milestoneSeen: fixture.arm === "B" ? "not applicable" : milestoneSeen,
      lifetimeChangedDuringUpdate, firstUpdateExitCode: firstExit ?? null,
    });
    if (failed) {
      const journal = await exec("/usr/bin/journalctl", ["--user", "--unit", fixture.unit, "--since", `@${Math.floor(began / 1000)}`,
        "--no-pager", "--output", "short-iso-precise"], { env: fixture.nativeEnv, timeout: 10_000, maxBuffer: 8 * 1024 * 1024 }).catch(() => undefined);
      console.log("fixture unit journal", journal?.stdout ?? "unavailable");
    }
    if (fixture.arm === "A" && !milestoneSeen) fixture.check("overlap not reached", false);
  }
}
