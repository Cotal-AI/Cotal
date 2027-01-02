import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { acquireLockAsync, mkSecretDir, writeSecretFile } from "@cotal-ai/core";
import { connectPipe, listenPipe, windowsUserSid } from "@cotal-ai/seat";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { exitCode, isCommandFailure, win32ProcessBinding } from "@cotal-ai/workspace";
import { queryDaemon } from "../daemon/client.js";
import { adoptPipe, daemonPaths, daemonPathsFor, DAEMON_PROTOCOL_VERSION, type DaemonPaths } from "../daemon/endpoint.js";
import { watchDaemonGeneration } from "../daemon/generation.js";
import { applyMove, applyUninstall, daemonServeArgv, restartInstalled } from "../daemon/install.js";
import { renderScheduledTask, scheduledTaskName } from "../daemon/install-win32.js";
import { holdLifetime, observeLifetimeRecord, processBirth } from "../daemon/lifetime.js";
import { manageDesktopService, restartDesktopService } from "../daemon/service-manage.js";
import { startInstalled, stopInstalled } from "../daemon/service-stop.js";
import { nextWindowsGeneration, windowsGenerationLifecycle } from "../daemon/update-generation-win32.js";
import { automaticUpdateOutsideDaemon } from "../daemon/update-scope.js";
import { cleanWindowsUpdate, renderWindowsUpdateTask } from "../daemon/update-windows.js";
import { WINDOWS_TASK_NO_LIMIT } from "../daemon/update-handoff-limit.js";
import { captureWindowsAutomaticActivation } from "../daemon/update-windows-activation.js";
import { withTaskScheduler } from "./fixtures/windows-service-scheduler.js";

if (process.platform !== "win32") skipSuite("Windows native named pipes and locks are required");
if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted")
  skipSuite("requires a disposable GitHub-hosted runner for the default Windows pipe");

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cotal-service-lock-")));
const { check, finish } = createSuite();
const sid = windowsUserSid();
const sourceVersion = "0.0.1";
const targetVersion = "0.0.2";
const activationRecord = (home: string) => join(home, "update-windows-activation.json");
const readActivation = (home: string) => JSON.parse(readFileSync(activationRecord(home), "utf8")) as { target: string; activation: string };

function serviceFixture(paths: DaemonPaths, home?: string) {
  mkSecretDir(paths.state);
  const workingDirectory = homedir();
  const rendered = renderScheduledTask({ sid, argv: daemonServeArgv(home), workingDirectory });
  const unit = scheduledTaskName(home, sid);
  const unitPath = join(paths.state, "service-task.xml");
  writeSecretFile(unitPath, rendered.bytes);
  writeSecretFile(join(paths.state, "service-unit.json"), JSON.stringify({
    v: 1, mechanism: "scheduled-task", unit, unitPath, unitSha256: rendered.sha256,
    installedAt: new Date().toISOString(), ...(home ? { daemonHome: home } : {}),
  }));
  return { unit, sid, workingDirectory, execute: rendered.command, arguments: rendered.arguments };
}

async function pipeFailure() {
  const home = join(root, "start");
  const paths = daemonPathsFor(home);
  const task = serviceFixture(paths, home);
  const holder = holdLifetime(paths.lock);
  const listener = listenPipe(paths.socket);
  try {
    // Occupy the waiting pipe instance without accepting it. No status request is made.
    const busy = await connectPipe(paths.socket, 1000);
    try {
      await assert.rejects(connectPipe(paths.socket, 100), { code: "ETIMEDOUT" });
      return await withTaskScheduler(task, async scheduler => {
        const error: unknown = await startInstalled(paths, home, undefined, undefined, true).catch(error => error);
        assert.ok(error instanceof Error && error.message.includes("timed out connecting"), "Start must reach native pipe-open timeout");
        return { enabled: scheduler.enabled, instances: scheduler.instances, mutations: [...scheduler.mutations] };
      });
    } finally { closeSync(busy.fd); }
  } finally { listener.close(); holder.release(); }
}

async function uninstallWaitsForTheEnd() {
  const home = join(root, "ending");
  const paths = daemonPathsFor(home);
  const task = serviceFixture(paths, home);
  const daemon = spawn(process.execPath, [...oldExec, fileURLToPath(new URL("./fixtures/windows-ending-daemon.ts", import.meta.url)), home], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const ended = once(daemon, "exit");
  let said = "";
  daemon.stdout.setEncoding("utf8").on("data", (text: string) => { said += text; });
  try {
    await Promise.race([once(daemon.stdout, "data"), ended.then(() => { throw new Error("the ending service did not start"); })]);
    return await withTaskScheduler(task, async scheduler => {
      // The stand-in ends by itself, so Task Scheduler has nothing to end.
      scheduler.instances = 0;
      const outcome: unknown = await applyUninstall(paths, home).catch(error => error);
      return { state: outcome instanceof Error ? outcome.message : (outcome as { state?: string }).state, busy: said.includes("busy"), exited: daemon.exitCode, present: scheduler.present,
        receipt: existsSync(join(paths.state, "service-unit.json")) };
    });
  } finally { daemon.kill(); await ended; }
}

async function serializeWithStop() {
  const home = join(root, "stop-lock");
  mkSecretDir(home);
  const paths = daemonPathsFor(home);
  // The lock every service change takes, a Stop included.
  const lock = await acquireLockAsync(join(paths.state, "service-repair.lock"));
  const early: string[] = [];
  let released = false;
  const mark = (verb: string) => { if (!released) early.push(verb); };
  const attempts = [
    ["start", startInstalled(paths, home, undefined, undefined, true)],
    ["restart", restartInstalled(paths, home)],
    ["uninstall", applyUninstall(paths, home)],
    ["move", applyMove(paths, home, { from: "previous fixture", version: targetVersion })],
  ] as const;
  const settled = Promise.all(attempts.map(([verb, attempt]) => assert.rejects(attempt.finally(() => mark(verb)), { code: "TARGET_NOT_FOUND" })));
  // Main reaches the missing receipt immediately; a contender must wait beyond one lock poll.
  await delay(350);
  released = true;
  lock.release();
  await settled;
  return early;
}

/** A real process that holds the service's lifetime lock and pipe and never ends by itself. */
async function startStubborn(home: string, answers: string, leaves = "") {
  const service = spawn(process.execPath, [...oldExec, fileURLToPath(new URL("./fixtures/windows-stubborn-daemon.ts", import.meta.url)), home, answers, leaves], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
  const ended = once(service, "exit");
  await Promise.race([once(service.stdout, "data"), ended.then(() => { throw new Error("the stubborn service did not start"); })]);
  return { pid: service.pid!, lives: () => processBirth(service.pid!) !== undefined, end: async () => { service.kill(); await ended; } };
}

async function stubbornService(answers: boolean) {
  const home = join(root, answers ? "lives-on" : "never-answers");
  const paths = daemonPathsFor(home);
  const task = serviceFixture(paths, home);
  const service = await startStubborn(home, String(answers));
  try {
    return await withTaskScheduler(task, async scheduler => {
      // Task Scheduler says the task ended, and its process is still there.
      scheduler.end = () => { scheduler.instances = 0; };
      const stopped = await stopInstalled(paths, home);
      return { gone: !service.lives(), enabled: scheduler.enabled, mutations: [...scheduler.mutations], autostart: stopped.autostart, marker: existsSync(join(paths.state, "service-stopped-by-you")) };
    });
  } finally { await service.end(); }
}

const refusal = (outcome: unknown) => isCommandFailure(outcome) ? outcome.native?.code : undefined;

/** A Restart that the person confirmed while the service gave no answer. Reading how the service is takes 20 s of silence, a look at
 *  whether it hangs at least 5 s, and the wait for the service lock at most 10 s. */
async function restartOfHungService(what: "the same" | "another change runs" | "another process" | "answers again" | "its task is gone" | "it ends by itself" | "its record becomes unreadable") {
  const name = what.replaceAll(" ", "-"), home = join(root, name), paths = daemonPathsFor(home), speaks = join(root, `${name}.speaks`), leaves = join(root, `${name}.leaves`);
  const task = serviceFixture(paths, home), service = await startStubborn(home, speaks, leaves);
  let close: (() => Promise<void>) | undefined;
  try {
    return await withTaskScheduler(task, async scheduler => {
      scheduler.end = () => { scheduler.instances = 0; };
      scheduler.onRun = () => { close = fixtureDaemon(paths, []); };
      if (what === "its task is gone") { scheduler.present = false; scheduler.instances = 0; }
      const run = what === "answers again" ? "none" as const : { version: sourceVersion, pid: what === "another process" ? process.pid : service.pid, startedAt: new Date().toISOString() };
      const began = performance.now(), restart: Promise<unknown> = restartDesktopService({ confirm: true, agents: [], run }, paths, home, {}).catch(error => error);
      let waited = 0;
      if (what === "another change runs" || what === "answers again" || what === "it ends by itself" || what === "its record becomes unreadable") {
        await delay(2_000);
        const lock = await acquireLockAsync(join(paths.state, "service-repair.lock"));
        // One that decided before it had the lock has decided by now that the service hangs.
        if (what === "another change runs") { await restart; waited = performance.now() - began; }
        else { await delay(25_000); writeFileSync(what === "answers again" ? speaks : leaves, what === "its record becomes unreadable" ? "unreadable" : ""); }
        lock.release();
      }
      const outcome = await restart;
      return { state: (outcome as { state?: string }).state, refused: refusal(outcome), said: outcome instanceof Error ? outcome.message : undefined, lives: service.lives(), waited, record: observeLifetimeRecord(paths.lock), present: scheduler.present, enabled: scheduler.enabled, mutations: [...scheduler.mutations] };
    });
  } finally { await close?.(); await service.end(); }
}

/** Remove, confirmed for a service that no record describes any more. While it waits for its turn, a run may start that answers, or one
 *  that says nothing. */
async function removeLeftover(starts?: "one that answers" | "a silent one") {
  const home = join(root, starts ? `leftover-${starts.replaceAll(" ", "-")}` : "leftover"), paths = daemonPathsFor(home), task = serviceFixture(paths, home);
  rmSync(join(paths.state, "service-unit.json"));
  let service: Awaited<ReturnType<typeof startStubborn>> | undefined;
  try {
    return await withTaskScheduler(task, async scheduler => {
      scheduler.instances = 0;
      const lock = await acquireLockAsync(join(paths.state, "service-repair.lock"));
      // This process is not the service, so a service that runs now is not the one that was asked about. Nothing ran when the silent one
      // was asked about.
      const run = starts === "one that answers" ? { version: sourceVersion, pid: process.pid, startedAt: new Date().toISOString() } : "none" as const;
      const removal: Promise<unknown> = manageDesktopService({ op: "remove-service", confirm: true, agents: [], run }, paths, home, {}).catch(error => error);
      await delay(1_000);
      if (starts) service = await startStubborn(home, String(starts === "one that answers"));
      lock.release();
      const outcome = await removal;
      return { state: (outcome as { state?: string }).state, refused: refusal(outcome), said: outcome instanceof Error ? outcome.message : undefined, lives: service?.lives(), present: scheduler.present,
        definition: existsSync(join(paths.state, "service-task.xml")), mutations: [...scheduler.mutations] };
    });
  } finally { await service?.end(); }
}

function fixtureDaemon(paths: DaemonPaths, requests: string[]) {
  const holder = holdLifetime(paths.lock);
  const listener = listenPipe(paths.socket);
  const peers = new Set<Socket>();
  let closed = false;
  const serve = async () => {
    while (!closed) {
      const peer = await listener.accept();
      if ("refused" in peer) throw new Error("fixture rejected its own client");
      const socket = adoptPipe(peer.fd);
      peers.add(socket);
      socket.on("error", () => {});
      socket.once("close", () => peers.delete(socket));
      let input = "";
      socket.setEncoding("utf8").on("data", (text: string) => {
        input += text;
        for (let nl; (nl = input.indexOf("\n")) !== -1;) {
          const { id, op } = JSON.parse(input.slice(0, nl)) as { id: string; op: string };
          input = input.slice(nl + 1);
          requests.push(op);
          socket.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id, ok: true, result: {
            state: "ready", protocol: DAEMON_PROTOCOL_VERSION, version: sourceVersion, pid: process.pid,
            startedAt: "fixture", uptimeMs: 1, managers: [], agents: [],
          } })}\n`);
        }
      });
    }
  };
  const running = serve().catch(error => {
    if (!closed || (error as NodeJS.ErrnoException).code !== "ECANCELED") return { error };
    return {};
  });
  return async () => {
    closed = true;
    listener.close();
    for (const socket of peers) socket.destroy();
    holder.release();
    const result = await running;
    if (result && "error" in result) throw result.error;
  };
}

async function automaticActivation(home: string) {
  const paths = daemonPaths();
  const task = serviceFixture(paths);
  const requests: string[] = [];
  const close = fixtureDaemon(paths, requests);
  try {
    return await withTaskScheduler(task, async scheduler => {
      const activation = await captureWindowsAutomaticActivation(randomBytes(16).toString("hex"));
      const error: unknown = await activation.activate().catch(error => error);
      const current = await queryDaemon({ paths });
      assert.ok(current.ok && current.result.pid === process.pid, "the fixture old daemon must still answer");
      const record = readActivation(home);
      assert.equal(record.target, targetVersion, "activation must observe the newly installed release");
      return { failed: error instanceof Error, activation: record.activation, stopRequests: requests.filter(op => op === "daemon-stop").length,
        enabled: scheduler.enabled, instances: scheduler.instances, mutations: [...scheduler.mutations] };
    });
  } finally { await close(); }
}

async function stoppedServiceStaysStopped() {
  const home = join(root, "stopped");
  const paths = daemonPathsFor(home);
  return withTaskScheduler(serviceFixture(paths, home), async scheduler => {
    scheduler.instances = 0;
    await stopInstalled(paths, home);
    assert.ok(existsSync(join(paths.state, "service-stopped-by-you")));
    scheduler.mutations.length = 0;
    await assert.rejects(restartInstalled(paths, home), { native: { code: "RESTART_STOPPED" } });
    const deadline = performance.now() + 5000;
    const lifecycle = await windowsGenerationLifecycle(paths, () => deadline - performance.now());
    const lines: string[] = [], log = console.log;
    try {
      console.log = (line: string) => { lines.push(line); };
      assert.equal(await lifecycle.poll(5000), false, "update startup must preserve Stop");
    } finally { console.log = log; lifecycle.close(); }
    return { enabled: scheduler.enabled, mutations: [...scheduler.mutations], lines };
  });
}

type Ending = "the old service ends" | "a person stopped it meanwhile" | "the timer was faster" | "the old service lives on";

/** After an automatic update the helper waits for the old service and starts the next one. */
async function helperStartsTheNext(what: Ending) {
  const home = join(root, `next-${what.replaceAll(" ", "-")}`), paths = daemonPathsFor(home), task = serviceFixture(paths, home);
  const service = await startStubborn(home, "true");
  try {
    return await withTaskScheduler(task, async scheduler => {
      const next = await nextWindowsGeneration(paths);
      const began = performance.now(), started = next.start(what === "the old service lives on" ? 4_000 : 60_000);
      await delay(2_000);
      const early = scheduler.mutations.length;
      if (what === "a person stopped it meanwhile") writeSecretFile(join(paths.state, "service-stopped-by-you"), "stopped\n");
      if (what !== "the timer was faster" && what !== "the old service lives on") scheduler.instances = 0;
      if (what !== "the old service lives on") await service.end();
      await started;
      return { early, mutations: [...scheduler.mutations], lives: service.lives(), took: performance.now() - began };
    });
  } finally { await service.end(); }
}

async function desktopRestartsStoppedService() {
  const home = join(root, "desktop-restart-stopped");
  const paths = daemonPathsFor(home);
  const marker = join(paths.state, "service-stopped-by-you");
  return withTaskScheduler(serviceFixture(paths, home), async scheduler => {
    scheduler.enabled = false;
    scheduler.instances = 0;
    writeSecretFile(marker, "stopped\n");
    const peers: string[] = [];
    let close: (() => Promise<void>) | undefined;
    scheduler.onRun = () => { close = fixtureDaemon(paths, peers); };
    try {
      const errorOrResult: unknown = await restartDesktopService({ confirm: true, agents: [] }, paths, home, {}).catch(error => error);
      return {
        state: errorOrResult && typeof errorOrResult === "object" && "state" in errorOrResult ? errorOrResult.state : undefined,
        error: errorOrResult instanceof Error ? errorOrResult.message : undefined,
        enabled: scheduler.enabled, instances: scheduler.instances, mutations: [...scheduler.mutations],
        marker: existsSync(marker), ready: peers.includes("status"),
      };
    } finally { await close?.(); }
  });
}

type Meanwhile = "a Stop while it waits" | "a Stop before its own look" | "a Stop that couldn't turn it off" | "turned off by hand" | "no answer afterwards";

/** A person's start that fails. A stop waits ten seconds for it and then goes ahead, so other things can happen while it runs. */
async function failedPersonStart(mode: "disabled" | "enabled" | "unreadable", stopped = true, meanwhile?: Meanwhile) {
  const home = join(root, `start-${mode}${stopped ? "" : "-not-stopped"}${meanwhile ? `-${meanwhile.replaceAll(/[^a-z]+/gi, "-")}` : ""}`);
  const paths = daemonPathsFor(home);
  const task = serviceFixture(paths, home);
  const marker = join(paths.state, "service-stopped-by-you");
  if (stopped) writeSecretFile(marker, "stopped\n");
  return withTaskScheduler(task, async scheduler => {
    scheduler.enabled = mode === "enabled";
    scheduler.instances = 0;
    let stop: Promise<unknown> | undefined;
    scheduler.end = () => { scheduler.instances = 0; };
    if (mode === "unreadable") scheduler.failReadAfter = "/ENABLE";
    else if (meanwhile === "no answer afterwards") scheduler.failReadAfter = "/Run";
    // The task starts, and no service ever answers. The start waits a minute for one.
    if (meanwhile === "a Stop while it waits") scheduler.onRun = () => { stop = stopInstalled(paths, home).catch(error => error); };
    else if (mode !== "unreadable") scheduler.failRun = () => {
      if (meanwhile === "turned off by hand") scheduler.enabled = false;
      if (meanwhile === "a Stop that couldn't turn it off") writeSecretFile(marker, "stopped\n");
    };
    // It says this after its first look at the task and before the one that decides whether to turn automatic start on.
    const between = (detail: string) => {
      if (meanwhile === "a Stop before its own look" && detail === "starting the verified owned scheduled task") scheduler.enabled = false;
    };
    const error: unknown = await startInstalled(paths, home, undefined, between, true).catch(error => error);
    const ended = await stop as { autostart?: string } | undefined;
    const message = error instanceof Error ? error.message : String(error);
    return { code: isCommandFailure(error) ? error.code : undefined,
      exit: isCommandFailure(error) ? exitCode(error.outcome, error.code) : undefined, message,
      enabled: scheduler.enabled, instances: scheduler.instances, failedReads: scheduler.failedReads, stop: ended?.autostart ?? String(ended),
      mutations: [...scheduler.mutations], marker: existsSync(marker) };
  });
}

function preservedFailedStart(result: Awaited<ReturnType<typeof failedPersonStart>>, mutations: readonly string[], failedReads = 0) {
  return result.code === "OPERATION_UNKNOWN" && result.exit === 3 && result.marker && !result.enabled && result.instances === 0
    && result.message.includes("Nothing was started") && result.message.includes("Automatic start is off")
    && result.message.includes("cotal daemon start") && result.failedReads === failedReads
    && result.mutations.length === mutations.length && result.mutations.every((action, index) => action === mutations[index]);
}

async function watcherLeavesOldServiceRunning() {
  const events: string[] = [];
  let restarts = 0;
  const stop = watchDaemonGeneration(sourceVersion, async () => { restarts++; }, () => {},
    (version, reason) => { if (version === targetVersion && reason) events.push(reason); });
  try {
    await delay(2500);
    return { waiting: events.some(reason => reason.includes("next time the background service starts")), restarts };
  } finally { stop(); }
}

async function interruptedActivation(home: string) {
  const nonce = randomBytes(16).toString("hex"), name = `cotal-update-${nonce}`;
  const source = join(home, `${name}.xml`);
  const argv = [process.execPath, join(home, "unused-helper.js"), nonce, home];
  // A receipt with no limit fields stands for a task registered before limits existed.
  const bytes = renderWindowsUpdateTask(sid, argv, home, WINDOWS_TASK_NO_LIMIT);
  const bootId = win32ProcessBinding().bootId();
  const now = Date.now();
  // The staged install finished and drained; the captured owner lifetime is no longer live.
  writeSecretFile(source, bytes);
  const receipt = join(home, "update-windows.json");
  writeSecretFile(receipt, JSON.stringify({ v: 1, nonce, name, source, argv, bootId, failures: 0,
    sha256: createHash("sha256").update(bytes).digest("hex"), revoked: true, env: {},
    owner: { pid: process.pid, start: "0", bootId }, drained: true, done: true }));
  const finished = automaticUpdateOutsideDaemon();
  writeSecretFile(receipt, readFileSync(receipt, "utf8").replace('"done":true', '"done":false'));
  const unfinished = automaticUpdateOutsideDaemon();
  writeSecretFile(receipt, readFileSync(receipt, "utf8").replace('"done":false', '"done":true'));
  writeSecretFile(join(home, "update-attempt.json"), JSON.stringify({ version: targetVersion, failures: 0, result: "updated", next: now }));
  const activation = activationRecord(home);
  writeSecretFile(activation, JSON.stringify({ v: 1, nonce, install: "verified", source: sourceVersion, target: sourceVersion,
    old: { pid: process.pid, start: "0" }, startedAt: now, deadline: now + 240_000, timeoutMs: 240_000,
    activation: "pending", observedAt: now }));
  const task = serviceFixture(daemonPaths());
  return await withTaskScheduler(task, scheduler => {
    scheduler.enabled = false;
    scheduler.instances = 0;
    const custody = cleanWindowsUpdate();
    assert.ok(!existsSync(receipt) && !existsSync(source), "cleanup must retire its own updater task files");
    return { custody, activation: readActivation(home).activation, mutations: [...scheduler.mutations], finished, unfinished, gone: automaticUpdateOutsideDaemon() };
  }, name);
}

async function cell<T>(name: string, run: () => Promise<T>, verify: (result: T) => boolean) {
  try { const result = await run(); check(name, verify(result), result); }
  catch (error) { check(`${name} (fixture/setup error)`, false, error instanceof Error ? error.message : String(error)); }
}

const oldHome = process.env.COTAL_HOME;
const oldEntry = process.argv[1];
const oldExec = process.execArgv;
try {
  const home = join(root, "user-state");
  mkSecretDir(home);
  process.env.COTAL_HOME = home;
  const installed = join(root, "node_modules", "cotal-ai");
  mkdirSync(join(installed, "dist"), { recursive: true });
  writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "cotal-ai", version: targetVersion, bin: { cotal: "./dist/cotal.js" } }));
  process.argv[1] = join(installed, "dist", "cotal.js");
  process.execArgv = [];
  writeFileSync(process.argv[1], "");
  writeFileSync(join(installed, "dist", "daemon-native.js"), "");
  Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), {
    configurable: true, value: Object.freeze({ logicalEntry: process.argv[1], loadedEntry: process.argv[1] }),
  });

  await cell("s4-2: a native pipe-open timeout leaves the live task enabled", pipeFailure,
    result => result.enabled && result.instances === 1 && result.mutations.length === 0);
  await cell("a failed native Run of a disabled task rolls back autostart and preserves Stop", () => failedPersonStart("disabled"),
    result => preservedFailedStart(result, ["/ENABLE", "/Run", "/DISABLE"]) && result.message.includes("fixture refused the native Run"));
  await cell("a failed native Run of an enabled task rolls back autostart and preserves Stop", () => failedPersonStart("enabled"),
    result => preservedFailedStart(result, ["/Run", "/DISABLE"]) && result.message.includes("fixture refused the native Run"));
  await cell("a failed native Run of an enabled task that nobody had stopped leaves automatic start on", () => failedPersonStart("enabled", false),
    result => result.enabled && !result.marker && result.mutations.join() === "/Run" && result.code === "OPERATION_UNKNOWN" && result.exit === 3
      && result.message.includes("fixture refused the native Run") && result.message.includes("Automatic start is still on"));
  await cell("a failed native Run of a task that was off without a Stop from Cotal turns it off again", () => failedPersonStart("disabled", false),
    result => !result.enabled && !result.marker && result.mutations.join() === "/ENABLE,/Run,/DISABLE" && result.message.includes("Automatic start is off"));
  await cell("an unreadable enablement confirmation rolls back autostart before Run and preserves Stop", () => failedPersonStart("unreadable"),
    result => preservedFailedStart(result, ["/ENABLE", "/DISABLE"], 1) && result.message.includes("fixture could not read the task"));
  await cell("a confirmed Stop while a start waits for its service wins, and the start says that automatic start is off", () => failedPersonStart("enabled", false, "a Stop while it waits"),
    result => preservedFailedStart(result, ["/Run", "/DISABLE", "/End"]) && result.stop === "off" && !result.message.includes("still on"));
  await cell("a Stop between a start's two looks isn't automatic start found on", () => failedPersonStart("enabled", false, "a Stop before its own look"),
    result => !result.enabled && result.mutations.join() === "/ENABLE,/Run,/DISABLE" && result.message.includes("Automatic start is off") && !result.message.includes("still on"));
  await cell("a failed start turns automatic start off for a Stop that landed meanwhile and couldn't", () => failedPersonStart("enabled", false, "a Stop that couldn't turn it off"),
    result => preservedFailedStart(result, ["/Run", "/DISABLE"]) && !result.message.includes("still on"));
  await cell("a failed start says that automatic start is off when somebody turned it off meanwhile", () => failedPersonStart("enabled", false, "turned off by hand"),
    result => !result.enabled && !result.marker && result.mutations.join() === "/Run" && result.message.includes("Automatic start is off") && !result.message.includes("still on"));
  await cell("a failed start that can't read automatic start afterwards changes nothing and says so", () => failedPersonStart("enabled", false, "no answer afterwards"),
    result => result.enabled && !result.marker && result.mutations.join() === "/Run" && result.failedReads === 1 && result.code === "OPERATION_UNKNOWN" && result.exit === 3
      && result.message.includes("couldn't check whether automatic start is still on") && !result.message.includes("Automatic start is still on"));
  await cell("an uninstall waits while the ending service keeps its pipe busy, then removes its files", uninstallWaitsForTheEnd,
    result => result.state === "removed" && result.busy && result.exited === 0 && !result.present && !result.receipt);
  await cell("s4-3/s5-7: Start, Restart, Uninstall and Move wait for the lock a Stop holds", serializeWithStop, early => early.length === 0);
  for (const answers of [true, false]) await cell(`a Stop ends a service that ${answers ? "confirms its end and lives on" : "never answers"}, and turns automatic start off`, () => stubbornService(answers),
    result => result.gone && !result.enabled && result.marker && result.autostart === "off" && result.mutations[0] === "/DISABLE" && result.mutations.includes("/End"));
  await cell("a confirmed Restart ends a service that gives no answer and starts it again", () => restartOfHungService("the same"),
    result => result.state === "restarted" && !result.lives && result.enabled && result.mutations[0] === "/DISABLE" && result.mutations.includes("/End") && result.mutations.at(-1) === "/Run");
  await cell("it starts that service again also where its task was deleted, as the person's Start does", () => restartOfHungService("its task is gone"),
    result => result.state === "restarted" && !result.lives && result.present && result.enabled && result.mutations.slice(-2).join() === "/Create,/Run");
  await cell("a service that ended by itself in the meantime is started again, and not taken for another run", () => restartOfHungService("it ends by itself"),
    result => result.state === "restarted" && !result.lives && result.enabled && result.mutations.at(-1) === "/Run");
  await cell("a service whose record nobody can read any more is neither taken for ended nor for another run, and nothing is changed", () => restartOfHungService("its record becomes unreadable"),
    result => result.refused === "SERVICE_RUN_UNREAD" && result.lives && !result.record.empty && !result.record.record && result.enabled && result.mutations.length === 0);
  await cell("while another change to the service runs, that Restart waits, is refused as busy and changes nothing", () => restartOfHungService("another change runs"),
    result => result.refused === "LIFECYCLE_BLOCKED" && result.waited > 25_000 && result.lives && result.enabled && result.mutations.length === 0);
  await cell("where another process holds the service's place than the person was asked about, it is not ended", () => restartOfHungService("another process"),
    result => result.refused === "SERVICE_CHANGED" && result.lives && result.enabled && result.mutations.length === 0);
  await cell("a service that answers by the time Restart has its turn is not ended for having been silent before", () => restartOfHungService("answers again"),
    result => result.refused === "SERVICE_CHANGED" && result.lives && result.enabled && result.mutations.length === 0);
  await cell("Remove takes away a service that lost its record", () => removeLeftover(),
    result => result.state === "removed" && !result.present && !result.definition && result.mutations.includes("/Delete"));
  for (const starts of ["one that answers", "a silent one"] as const) await cell(`Remove leaves a service alone that started while Remove waited: ${starts}`, () => removeLeftover(starts),
    result => result.refused === "SERVICE_CHANGED" && result.lives === true && result.present && result.definition && result.mutations.length === 0);
  await cell("s5-4: automatic activation does not ask a live daemon to stop or change its task", () => automaticActivation(home),
    result => !result.failed && result.activation !== "pending" && result.activation !== "ready" && result.stopRequests === 0
      && result.enabled && result.instances === 1 && result.mutations.length === 0);
  await cell("the Windows generation watcher honors the deferred activation", watcherLeavesOldServiceRunning,
    result => result.waiting && result.restarts === 0);
  await cell("s5-9: cleanup resolves a dead helper's activation without enabling an ambiguous disabled task", () => interruptedActivation(home),
    result => result.custody === "completed" && result.activation === "interrupted" && result.mutations.length === 0
      && result.finished && !result.unfinished && !result.gone);
  for (const what of ["the old service ends", "a person stopped it meanwhile", "the timer was faster", "the old service lives on"] as const) await cell(`after an automatic update: ${what}`, () => helperStartsTheNext(what),
    result => result.early === 0 && result.mutations.join() === (what === "the old service ends" ? "/Run" : "") && result.lives === (what === "the old service lives on") && result.took < 50_000);
  await cell("a completed Stop refuses CLI Restart and automatic activation without changing the disabled task", stoppedServiceStaysStopped,
    result => !result.enabled && result.mutations.length === 0 && result.lines.some(line => line.includes("you stopped the background service; it was not started")));
  await cell("confirmed Settings Restart starts a stopped service and clears the stop marker", desktopRestartsStoppedService,
    result => result.state === "restarted" && result.enabled && result.instances === 1 && result.ready && !result.marker
      && result.mutations.join(" ") === "/ENABLE /Run");
} finally {
  Reflect.deleteProperty(globalThis, Symbol.for("cotal.execution.identity"));
  if (oldHome === undefined) delete process.env.COTAL_HOME;
  else process.env.COTAL_HOME = oldHome;
  process.argv[1] = oldEntry!;
  process.execArgv = oldExec;
  rmSync(root, { recursive: true, force: true });
}
finish();
