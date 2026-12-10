// Runs a REAL Manager and broker. Needs nats-server and a Unix executable script.
// Run: pnpm smoke:manager-opencode-models
import assert from "node:assert/strict";
import { fork, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { connect } from "@nats-io/transport-node";
import { DEV_OWNER, invokeCommand, isReachable, mintLifecycleUid, newIdentity, resolveService, type ConnectorModelCatalog } from "@cotal-ai/core";
import {
  awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, SMOKE_BROKER_TOKEN,
  teardownOnSignal, withDeadline,
} from "@cotal-ai/smoke-kit";

const space = "opencode-models-smoke";
const probeSleepMs = 15_000;
const statusBoundMs = 2_000;
const { check, finish } = createSuite();
type Call = (command: string, args?: Record<string, unknown>) => ReturnType<typeof invokeCommand>;

async function runManager(servers: string, workspaceRoot: string): Promise<void> {
  const disconnected = once(process, "disconnect");
  await import("@cotal-ai/connector-opencode");
  const { Manager } = await import("../dist/index.js");
  const manager = new Manager({ space, servers, workspaceRoot, runtime: "pty" });
  try {
    await manager.start();
    if (process.connected) {
      const stopRequested = once(process, "message");
      process.send!("ready");
      await Promise.race([stopRequested, disconnected]);
    }
  } finally {
    let stage = "Manager.stop";
    const started = performance.now();
    const report = setTimeout(() => console.error(`Manager fixture still waiting for ${stage} after ${Math.round(performance.now() - started)} ms`), 4_000);
    try {
      await manager.stop({ withAgents: true });
      stage = "the shutdown acknowledgement";
      // Acknowledge Manager.stop() separately from process exit and stdio close.
      if (process.connected) await new Promise<void>((resolve, reject) => {
        process.send!("stopped", (error) => error ? reject(error) : resolve());
      });
    } finally {
      clearTimeout(report);
    }
  }
  process.exit(0);
}

function writeOpenCode(root: string): string {
  const bin = join(root, "opencode");
  // The fixture owns its timer and has no descendants. Removing the mode file also stops a probe
  // during teardown if the caller fails before getting the catalog reply.
  writeFileSync(bin, `#!/usr/bin/env node
void import("node:fs").then(({ existsSync, readFileSync, writeFileSync }) => {
  const mode = ${JSON.stringify(join(root, "mode"))};
  if (!existsSync(mode)) return;
  const command = process.argv[2];
  const answer = () => {
    if (command === "--version") console.log("1.19.5");
    else if (command === "models") console.log("provider/model");
    else process.exitCode = 1;
  };
  if (command !== readFileSync(mode, "utf8")) return answer();
  process.on("SIGTERM", () => {});
  writeFileSync(${JSON.stringify(join(root, "probe-started"))}, String(process.pid));
  const timer = setTimeout(() => { clearInterval(teardown); answer(); }, ${probeSleepMs});
  const teardown = setInterval(() => {
    if (existsSync(mode)) return;
    clearInterval(teardown);
    clearTimeout(timer);
  }, 25);
});
`, { mode: 0o700 });
  return bin;
}

async function checkStatusDuringProbe(root: string, command: string, call: Call): Promise<void> {
  const started = join(root, "probe-started");
  rmSync(started, { force: true });
  writeFileSync(join(root, "mode"), command);
  let modelsAnswered = false;
  const models = call("models", { refresh: true }).then(
    (result) => { modelsAnswered = true; return result; },
    (error: unknown) => ({ error }),
  );
  try {
    const markerDeadline = performance.now() + 8_000;
    while (!existsSync(started) && performance.now() < markerDeadline) await sleep(20);
    if (!existsSync(started)) throw new Error(`opencode ${command} never started: ${JSON.stringify(await models)}`);
    const statusStarted = performance.now();
    const { reply } = await call("status").catch((error: unknown) => {
      const elapsed = Math.round(performance.now() - statusStarted);
      const result = elapsed > statusBoundMs ? "blocked the Manager" : "Manager status failed";
      throw new Error(`opencode ${command}: ${result}, no status after ${elapsed} ms (bound ${statusBoundMs} ms)`, { cause: error });
    });
    const elapsed = performance.now() - statusStarted;
    const timing = `status waited ${Math.round(elapsed)} ms (bound ${statusBoundMs} ms)`;
    assert.equal(reply.ok, true, `Manager status failed: ${timing}: ${JSON.stringify(reply)}`);
    assert.ok(elapsed <= statusBoundMs, `opencode ${command} blocked the Manager: ${timing}`);
    assert.ok(!modelsAnswered, `opencode ${command}: models answered before status`);
    const result = await models;
    if (!("reply" in result)) throw result.error;
    assert.equal(result.reply.ok, true, JSON.stringify(result.reply));
    const row = (result.reply.data as { catalogs: ConnectorModelCatalog[] }).catalogs.find((entry) => entry.agent === "opencode");
    // Version detection hits the connector's 5s limit. For models, the Manager's 9s budget
    // answers before the 1.x command's 10s limit, which still owns the child's cleanup.
    // The caller can spend a few milliseconds of its deadline before sending it to the Manager.
    const timeoutMessage = command === "models"
      ? /^opencode did not list its models within (?:8\.\d+|9)s$/
      : /^opencode --version did not finish within 5s$/;
    assert.ok(row?.supported && row.models.length === 0 && timeoutMessage.test(row.error ?? ""), JSON.stringify(row));
    if (process.platform === "linux") {
      const pid = readFileSync(started, "utf8");
      assert.match(pid, /^[1-9]\d*$/);
      const child = `/proc/${pid}`;
      if (command === "models") {
        const reapDeadline = performance.now() + 4_000;
        while (existsSync(child) && performance.now() < reapDeadline) await sleep(20);
      }
      assert.ok(!existsSync(child), `opencode ${command}: the probe was not reaped within its command limit`);
    }
    check(`opencode ${command}: Manager ${timing} and models returned an error row`, true);
  } catch (error) {
    check(`status during opencode ${command}`, false, error);
  } finally {
    rmSync(join(root, "mode"), { force: true });
    await models;
  }
}

async function runSmoke(): Promise<void> {
  if (process.platform === "win32") skipSuite("the stand-in opencode uses a Unix shebang");
  const port = await freePort();
  const servers = `nats://127.0.0.1:${port}`;
  const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}opencode-models-`));
  const broker = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", join(root, "js")], { stdio: "ignore" });
  let releaseBroker: (() => void) | undefined;
  try {
    releaseBroker = teardownOnSignal(broker, root);
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 60, delayMs: 100 });
    const bin = writeOpenCode(root);
    const workspaceRoot = join(root, "workspace");
    mkdirSync(workspaceRoot);
    const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
    const manager = fork(import.meta.filename, ["manager", servers, workspaceRoot], {
      env: { ...cleanEnv, COTAL_HOME: join(root, "home"), COTAL_OPENCODE_BIN: bin, PATH: `${root}${delimiter}${process.env.PATH ?? ""}` },
      stdio: ["ignore", "inherit", "pipe", "ipc"],
    });
    const managerExit = new Promise<number | null>((resolve) => manager.once("close", resolve));
    let diagnostics = "";
    manager.stderr!.setEncoding("utf8").on("data", (text: string) => { diagnostics += text; });
    manager.stderr!.pipe(process.stderr, { end: false });
    try {
      const started = Promise.race([once(manager, "message"), managerExit.then(() => undefined)]);
      const ready = await withDeadline(started, 15_000, "Manager startup");
      assert.equal(ready?.[0], "ready");
      const nc = await connect({ servers, maxReconnectAttempts: 0 });
      try {
        const caller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
        const service = await resolveService(nc, space, "manager", caller, { commands: ["models", "status"] });
        const call: Call = (command, args) => invokeCommand(nc, space, service, command, args, { deadlineMs: command === "models" ? 10_000 : 25_000 });
        await checkStatusDuringProbe(root, "--version", call);
        await checkStatusDuringProbe(root, "models", call);
      } finally {
        await nc.close();
      }
    } finally {
      let stopped = false;
      manager.on("message", (message) => { if (message === "stopped") stopped = true; });
      if (manager.connected) manager.send("stop", (error) => { if (error) console.error(error.message); });
      const exitCode = await withDeadline(managerExit, 5_000, "Manager fixture teardown");
      if (exitCode === undefined)
        await killAndAwaitExit(manager, "SIGKILL", 2_000);
      check("Manager stopped cleanly after both model replies", stopped && exitCode === 0,
        { stopped, exitCode, childExitCode: manager.exitCode, childSignal: manager.signalCode });
    }
    check("Manager retained its liveness lease and presence watch", !/liveness lease key gone|presence watch silent/.test(diagnostics));
  } finally {
    await killAndAwaitExit(broker);
    rmSync(root, { recursive: true, force: true });
    releaseBroker?.();
  }
  finish();
}

if (process.argv[2] === "manager") await runManager(process.argv[3]!, process.argv[4]!);
else await runSmoke();
