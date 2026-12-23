/**
 * Settings reads the background service, then Restart and Remove, through
 * `cotal daemon desktop`. On Linux the checks drive the built CLI through the
 * recording systemd stand-in. That stand-in never calls the host service manager.
 * macOS and Windows were not run.
 *
 * Run: pnpm smoke:daemon-service-manage
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, closeSync, constants, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { acquireLock } from "@cotal-ai/core";
import { lockExclusiveNb } from "@cotal-ai/seat";
import { spaceSegment } from "@cotal-ai/workspace";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { processBirth } from "../daemon/lifetime.js";
import { verifyLinuxServiceNode } from "../daemon/service-node.js";

const { check, finish } = createSuite();

if (process.platform !== "linux") {
  console.log(`  \u25cb Linux restart/remove fixture not run on ${process.platform}`);
  finish();
} else {
  const root = mkdtempSync(join(tmpdir(), "daemon-service-manage-"));
  const runtime = mkdtempSync(join("/tmp", "cotal-rt-"));
  chmodSync(runtime, 0o700);
  let server: ReturnType<typeof createServer> | undefined;
  try {
    const daemon = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
    const fixture = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
    const cotal = join(root, "cotal");
    const home = join(cotal, "daemon");
    const config = join(root, "config");
    const unitDir = join(config, "systemd", "user");
    const calls = join(root, "calls.jsonl");
    const contextFile = join(root, "context.json");
    for (const leaf of [join(root, "home"), cotal, config, join(root, "native"), home, unitDir]) {
      mkdtempReady(leaf);
    }
    const resolvedHome = realpathSync(home);
    const resolvedConfig = realpathSync(config);
    const unitName = `cotal-daemon-${createHash("sha256").update(resolvedHome).digest("hex").slice(0, 16)}.service`;
    const unitPath = join(resolvedConfig, "systemd", "user", unitName);
    const context = {
      home: realpathSync(join(root, "home")),
      config: resolvedConfig,
      calls,
      units: [unitName],
      unitFileState: "enabled",
      environmentOutput: `HOME=${realpathSync(join(root, "home"))}\nXDG_CONFIG_HOME=${resolvedConfig}`,
    };
    writeFileSync(contextFile, `${JSON.stringify(context)}\n`, { mode: 0o600 });
    for (const tool of ["systemctl", "loginctl"]) writeFileSync(join(root, "native", tool), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key)));
    Object.assign(env, {
      HOME: context.home, USER: "smoke", LOGNAME: "smoke", COTAL_HOME: cotal,
      XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: join(root, "state"),
      PATH: `${join(root, "native")}:/usr/bin:/bin`, DAEMON_UNIT_FIXTURE: contextFile, NO_COLOR: "1", ...smokeTelemetryOff,
    });
    mkdtempReady(join(root, "state"));
    const operations = (): string[] => existsSync(calls)
      ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { operation: string }).operation)
      : [];
    const run = (verb: string, extra: string[] = []) => {
      const result = spawnSync(process.execPath, [daemon, "daemon", verb, "--daemon-home", home, "--json", ...extra], {
        cwd: root, env, encoding: "utf8", timeout: 30_000,
      });
      let doc: { result?: { state?: string; unit?: string }; error?: { message?: string; code?: string } } | undefined;
      try { doc = result.stdout ? JSON.parse(result.stdout) as typeof doc : undefined; } catch { doc = undefined; }
      return { status: result.status, doc, stdout: result.stdout, stderr: result.stderr, error: result.error?.message };
    };
    const desktop = (body: Record<string, unknown>, timeout = 30_000) => {
      const result = spawnSync(process.execPath, [daemon, "daemon", "desktop", "--daemon-home", home], {
        cwd: root, env, encoding: "utf8", timeout, input: `${JSON.stringify(body)}\n`,
      });
      const frames = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as {
        event?: string; ok?: boolean;
        result?: { state?: string; unit?: string; agents?: string[]; lines?: { id: string; label: string; kind: string }[]; availability?: string; version?: string | null; kind?: string | null; own?: boolean; identityKnown?: boolean; busy?: boolean; location?: string };
        error?: { code?: string; message?: string; native?: { code?: string } };
      });
      return { status: result.status, frame: frames.at(-1), stdout: result.stdout, stderr: result.stderr };
    };
    const desktopLive = (body: Record<string, unknown>) => new Promise<ReturnType<typeof desktop>>((resolve) => {
      const child = spawn(process.execPath, [daemon, "daemon", "desktop", "--daemon-home", home], { cwd: root, env });
      let stdout = "", stderr = "";
      child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
      child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
      child.stdin.end(`${JSON.stringify(body)}\n`);
      const timer = setTimeout(() => child.kill(), 30_000);
      child.on("close", (status) => {
        clearTimeout(timer);
        const frames = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as NonNullable<ReturnType<typeof desktop>["frame"]>);
        resolve({ status, frame: frames.at(-1), stdout, stderr });
      });
    });

    const installed = run("install");
    const unitBytes = existsSync(unitPath) ? readFileSync(unitPath, "utf8") : "";
    const receiptPath = join(home, "service-unit.json");
    const receipt = existsSync(receiptPath) ? JSON.parse(readFileSync(receiptPath, "utf8")) as { mechanism?: string; unit?: string; unitPath?: string; unitSha256?: string; daemonHome?: string } : undefined;
    const execLines = [...unitBytes.matchAll(/^ExecStart=(.*)$/gm)];
    const argv = execLines.length === 1 ? systemdArgv(execLines[0]![1]!) : [];
    const daemonAt = argv.indexOf("daemon");
    const entry = daemonAt >= 2 ? argv[daemonAt - 1] : undefined;
    const runningNode = readFileSync("/proc/self/exe");
    const privateNode = join(resolvedHome, "service-node", `${createHash("sha256").update(runningNode).digest("hex")}-node`);
    check("install records one unit this CLI can identify", installed.status === 0 && installed.doc?.result?.state === "installed"
      && execLines.length === 1 && execLines[0]![0] === `ExecStart=${argv.map((part) => unitValue(part, true)).join(" ")}`
      && argv.includes("--max-semi-space-size=1") && argv[daemonAt + 1] === "serve" && argv[daemonAt + 2] === "--daemon-home" && argv[daemonAt + 3] === resolvedHome
      && entry !== undefined && realpathSync(entry) === realpathSync(daemon) && argv[0] === privateNode
      && unitBytes.includes("Environment=COTAL_DAEMON_NATIVE_SERVICE=1")
      && receipt?.mechanism === "systemd-user" && receipt.unit === unitName && receipt.unitPath === unitPath && receipt.daemonHome === resolvedHome
      && receipt.unitSha256 === createHash("sha256").update(unitBytes).digest("hex"), { status: installed.status, error: installed.doc?.error ?? installed.stderr, stdout: installed.stdout });
    verifyLinuxServiceNode(resolvedHome, privateNode);
    check("the verified private Node contains the running Node's exact bytes", readFileSync(privateNode).equals(runningNode));

    const foreignNode = join(root, "foreign-node");
    copyFileSync("/proc/self/exe", foreignNode);
    const foreignSource = unitBytes.replace(execLines[0]![0], () => `ExecStart=${[foreignNode, ...argv.slice(1)].map(part => unitValue(part, true)).join(" ")}`);
    const receiptBytes = readFileSync(receiptPath);
    const foreignReceipt = `${JSON.stringify({ ...receipt, unitSha256: createHash("sha256").update(foreignSource).digest("hex") })}\n`;
    try {
      writeFileSync(unitPath, foreignSource);
      writeFileSync(receiptPath, foreignReceipt);
      const refused = run("install", ["--dry-run"]);
      check("install refuses a byte-identical Node outside the recorded private store", refused.status === 2
        && refused.doc?.error?.code === "CONFLICT" && refused.doc.error.message?.includes("pins a different Node runtime") === true, refused.doc ?? refused.stderr);
    } finally {
      writeFileSync(unitPath, unitBytes);
      writeFileSync(receiptPath, receiptBytes);
    }

    const packageVersion = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version as string;
    const portrait = desktop({ op: "service" });
    check("a stopped service names this command-line install and no agents", portrait.frame?.ok === true
      && portrait.frame.result?.availability === "stopped" && portrait.frame.result.version === packageVersion
      && portrait.frame.result.kind === "cli" && portrait.frame.result.own === true && portrait.frame.result.identityKnown === true
      && JSON.stringify(portrait.frame.result.agents) === "[]", portrait.frame ?? portrait.stderr);
    check("the portrait names the runtime entry recorded by the native registration", entry !== undefined
      && portrait.frame?.result?.location === entry, portrait.frame ?? portrait.stderr);

    const repairLock = join(resolvedHome, "service-repair.lock");
    const repairHeld = acquireLock(repairLock, { waitMs: 0, label: "service-repair" });
    try {
      const busy = desktop({ op: "service" });
      check("a repair lock held by another process reads as busy", busy.frame?.ok === true
        && busy.frame.result?.busy === true && busy.frame.result.identityKnown === false
        && busy.frame.result.availability === "unknown", busy.frame ?? busy.stderr);
      const busyRestart = desktop({ op: "restart" });
      check("a repair lock held by another process refuses restart as busy", busyRestart.frame?.ok === false
        && busyRestart.frame?.error?.code === "LIFECYCLE_BLOCKED"
        && busyRestart.frame.error.native?.code === "LIFECYCLE_BLOCKED"
        && busyRestart.frame.error.message === "The background service is busy.", busyRestart.frame ?? busyRestart.stderr);
    } finally { repairHeld.release(); }

    type Plan = { digest: string; steps: { step: string; outcome: string; found: string }[] };
    const planOf = (reply: ReturnType<typeof desktop>) => (reply.frame?.ok === true ? reply.frame.result as unknown as Plan : undefined);
    const settled = planOf(desktop({ op: "repair-plan" }));
    check("with no change running, Repair reads the service and plans its start", settled?.steps[0]?.step === "service-owner" && settled.steps[0].outcome === "ok"
      && settled.steps[1]?.step === "service-running" && settled.steps[1].outcome === "fix", settled);
    const changeWords = "Another change to the background service is still running. Repair leaves the service alone until it finishes.";
    const beforeChange = operations().length;
    const changing = acquireLock(repairLock, { waitMs: 0, label: "service-repair" });
    let heldMs: number;
    try {
      const began = performance.now();
      const held = planOf(desktop({ op: "repair-plan" }));
      heldMs = performance.now() - began;
      check("a change that outlasts the wait is one line that says so, with nothing to fix or reinstall", heldMs >= 10_000
        && JSON.stringify(held?.steps) === JSON.stringify([{ step: "service-running", outcome: "unchecked", found: changeWords }]), { heldMs, held });
      const refused = desktop({ op: "repair-apply", digest: settled?.digest ?? "a".repeat(64), consent: ["start-stopped"] }, 60_000);
      check("an approved Repair refuses while that change runs, with its own code", refused.frame?.ok === false && refused.frame.error?.code === "LIFECYCLE_BLOCKED"
        && refused.frame.error.native?.code === "SERVICE_CHANGE_RUNNING" && refused.frame.error.message === `${changeWords} Nothing was changed.`, refused.frame ?? refused.stderr);
    } finally { changing.release(); }
    const finishing = acquireLock(repairLock, { waitMs: 0, label: "service-repair" });
    const during = desktopLive({ op: "repair-plan" });
    // The held read above took this long: its start-up plus the whole wait. Release two seconds into the wait.
    await new Promise<void>(resolve => setTimeout(resolve, heldMs - 8_000));
    finishing.release();
    const finished = planOf(await during);
    check("a change that finishes during the wait leaves the same plan as before it", settled !== undefined && JSON.stringify(finished) === JSON.stringify(settled), { finished, settled });
    check("none of those reads changed the service", operations().slice(beforeChange).every(op => !["start", "stop", "restart", "enable", "disable"].includes(op)), operations().slice(beforeChange));

    const marker = join(home, "service-stopped-by-you");
    const confirmedRestart = { op: "restart", confirm: true, agents: [] };
    for (const op of ["stop", "restart"]) {
      const before = operations().length;
      const preview = desktop({ op });
      const steps = operations().slice(before);
      check(`bare ${op} with no agents asks for confirmation without changing the registered service`, preview.frame?.ok === true
        && preview.frame.result?.state === "needs-confirm" && JSON.stringify(preview.frame.result.lines) === "[]"
        && !steps.some(step => ["enable", "disable", "start", "stop", "restart"].includes(step)), { frame: preview.frame, steps });
    }
    const patchContext = (patch: Record<string, unknown>) => {
      const current = JSON.parse(readFileSync(contextFile, "utf8")) as Record<string, unknown>;
      writeFileSync(contextFile, `${JSON.stringify({ ...current, ...patch })}\n`);
    };
    writeFileSync(marker, "stopped\n", { mode: 0o600 });
    const beforeRestart = operations().length;
    const restarted = desktop(confirmedRestart);
    const restartOps = operations().slice(beforeRestart);
    check("restart with no agents is one restart, and the unit stays", restarted.frame?.ok === true && restarted.frame.result?.state === "restarted"
      && restartOps.includes("restart") && !restartOps.some((op) => op === "disable" || op === "stop" || op === "start")
      && readFileSync(unitPath, "utf8") === unitBytes && existsSync(receiptPath), { frame: restarted.frame, restartOps, stderr: restarted.stderr });
    const unitState = JSON.parse(readFileSync(contextFile, "utf8")) as { unitFileState?: string };
    check("restart leaves automatic start on and clears the stopped marker", !existsSync(marker) && unitState.unitFileState === "enabled", unitState);
    writeFileSync(marker, "stopped\n", { mode: 0o600 });
    patchContext({ restartDelayMs: 35_000, unitFileState: "enabled" });
    const beforeDelay = operations().length;
    const delayed = desktop(confirmedRestart, 90_000);
    const delayOps = operations().slice(beforeDelay);
    patchContext({ restartDelayMs: 0 });
    check("a restart that outlasts the old thirty second wait still restarts and clears the stopped marker", delayed.frame?.ok === true
      && delayed.frame.result?.state === "restarted"
      && delayOps.includes("restart") && !delayOps.some((op) => op === "disable" || op === "stop" || op === "start")
      && !existsSync(marker) && readFileSync(unitPath, "utf8") === unitBytes, { frame: delayed.frame, delayOps, stderr: delayed.stderr });
    writeFileSync(marker, "stopped\n", { mode: 0o600 });
    patchContext({ slowRestart: true, unitFileState: "enabled" });
    const beforeBound = operations().length;
    const still = desktop(confirmedRestart, 200_000);
    const boundOps = operations().slice(beforeBound);
    const stillState = JSON.parse(readFileSync(contextFile, "utf8")) as { unitFileState?: string; activatingUntil?: number };
    let lockHeld = false;
    try {
      const owner = JSON.parse(readFileSync(repairLock, "utf8")) as { pid?: number; label?: string };
      if (owner.label === "service-restart" && typeof owner.pid === "number") {
        process.kill(owner.pid, 0);
        lockHeld = true;
      }
    } catch { lockHeld = false; }
    const busyWhileSettling = lockHeld ? desktop({ op: "service" }) : undefined;
    patchContext({ slowRestart: false, activatingUntil: 0 });
    const settleDeadline = Date.now() + 20_000;
    while (existsSync(repairLock) && Date.now() < settleDeadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    check("a restart still running after the unit stop and start bounds says it is still restarting and keeps the stopped marker", still.frame?.ok === false
      && still.frame?.error?.native?.code === "LIFECYCLE_BLOCKED"
      && still.frame.error.message === "The background service is still restarting."
      && lockHeld && busyWhileSettling?.frame?.ok === true && busyWhileSettling.frame.result?.busy === true
      && !existsSync(repairLock)
      && existsSync(marker) && stillState.unitFileState === "enabled"
      && typeof stillState.activatingUntil === "number" && stillState.activatingUntil > 0
      && boundOps.includes("restart") && !boundOps.some((op) => op === "disable" || op === "stop" || op === "start")
      && readFileSync(unitPath, "utf8") === unitBytes, { frame: still.frame, boundOps, lockHeld, busy: busyWhileSettling?.frame, stderr: still.stderr });
    rmSync(marker, { force: true });
    patchContext({ killOnRestart: true, unitFileState: "enabled" });
    const beforeKill = operations().length;
    const killed = spawnSync(process.execPath, [daemon, "daemon", "desktop", "--daemon-home", home], {
      cwd: root, env, encoding: "utf8", timeout: 30_000, input: `${JSON.stringify(confirmedRestart)}\n`,
    });
    const killOps = operations().slice(beforeKill);
    const killedState = JSON.parse(readFileSync(contextFile, "utf8")) as { unitFileState?: string };
    patchContext({ killOnRestart: false });
    check("killing the app during the one restart still restarts, leaves automatic start on, and writes no stopped marker",
      killed.signal === "SIGKILL" && killOps.includes("restart") && !killOps.some((op) => op === "disable" || op === "stop" || op === "start")
      && !existsSync(marker) && killedState.unitFileState === "enabled", { signal: killed.signal, status: killed.status, killOps, stderr: killed.stderr });
    writeFileSync(marker, "stopped\n", { mode: 0o600 });
    patchContext({ failRestart: true });
    const failedRestart = desktop(confirmedRestart);
    patchContext({ failRestart: false });
    check("a failed restart says automatic start is still on, keeps the stopped marker, and does not offer a stopped service",
      failedRestart.frame?.ok === false && failedRestart.frame?.error?.native?.code === "RESTART_FAILED"
      && failedRestart.frame.error.message === "The background service could not be restarted. Automatic start is still on."
      && existsSync(marker), failedRestart.frame ?? failedRestart.stderr);
    rmSync(marker, { force: true });
    patchContext({ failStart: true, failStop: true });
    const beforeIgnored = operations().length;
    const ignored = desktop(confirmedRestart);
    const ignoredOps = operations().slice(beforeIgnored);
    patchContext({ failStart: false, failStop: false });
    check("restart does not call stop or start, so those failures do not apply",
      ignored.frame?.ok === true && ignored.frame.result?.state === "restarted"
      && ignoredOps.includes("restart") && !ignoredOps.includes("start") && !ignoredOps.includes("stop"), { frame: ignored.frame, ignoredOps, stderr: ignored.stderr });
    writeFileSync(marker, "stopped\n", { mode: 0o600 });
    patchContext({ failEnable: true, unitFileState: "disabled" });
    const beforeOff = operations().length;
    const off = desktop(confirmedRestart);
    const offOps = operations().slice(beforeOff);
    const offState = JSON.parse(readFileSync(contextFile, "utf8")) as { unitFileState?: string };
    patchContext({ failEnable: false, unitFileState: "enabled" });
    check("a restart that cannot turn automatic start back on says so and does not restart",
      off.frame?.ok === false && off.frame?.error?.native?.code === "RESTART_STOPPED"
      && off.frame.error.message?.includes("Automatic start is off.") === true
      && existsSync(marker) && offOps.includes("enable") && !offOps.includes("restart") && offState.unitFileState === "disabled", { frame: off.frame, offOps, stderr: off.stderr });
    rmSync(marker, { force: true });

    const gate = openSync(join(home, "agent-app.lock"), constants.O_RDWR | constants.O_CREAT, 0o600);
    const beforeBlocked = operations().length;
    let blocked: ReturnType<typeof desktop> | undefined;
    try {
      check("the smoke can hold the agent-app gate", lockExclusiveNb(gate) === true);
      blocked = desktop(confirmedRestart);
    } finally { closeSync(gate); }
    const blockedOps = operations().slice(beforeBlocked);
    check("restart during an agent-app change stops nothing", blocked?.frame?.ok === false && blocked.frame.error?.code === "LIFECYCLE_BLOCKED"
      && blockedOps.every((op) => op !== "disable" && op !== "stop" && op !== "start" && op !== "enable" && op !== "restart"), { frame: blocked?.frame, blockedOps, stderr: blocked?.stderr });

    const livePaths = daemonPathsFor(resolvedHome, env);
    mkdtempReady(livePaths.parent!);
    mkdtempReady(livePaths.dir!);
    writeFileSync(livePaths.lock, `${JSON.stringify({ v: 1, pid: process.pid, start: processBirth(process.pid), startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    let inventoryState = "read";
    let liveGone = false;
    let addAgentAfter = 0;
    let lateAgent = false;
    let admissionHeld = false;
    let admissionError: { code: string; message: string } | undefined;
    let reportedVersion: string | undefined = "0.185.3";
    server = createServer((socket: Socket) => {
      let buffer = "";
      socket.on("data", (chunk) => {
        buffer += chunk.toString("utf8");
        const end = buffer.indexOf("\n");
        if (end < 0) return;
        const request = JSON.parse(buffer.slice(0, end)) as { id?: string; op?: string };
        buffer = buffer.slice(end + 1);
        if (request.op === "service-hold-admission") {
          if (admissionError) {
            socket.write(`${JSON.stringify({ v: 1, id: request.id, ok: false, error: admissionError })}\n`);
            return;
          }
          admissionHeld = true;
          socket.once("close", () => { admissionHeld = false; });
        }
        const result = {
          state: "ready", protocol: 1, version: reportedVersion, pid: process.pid, startedAt: "t", uptimeMs: 1,
          managers: liveGone ? [] : [{ space: "s", state: "starting" }, { space: "twin", state: "starting" }, { space: "ghost", state: "starting" }],
          agents: [{ space: "s", state: inventoryState, observedAt: "t", agents: liveGone ? [] : [
            { name: "ada", lifecycleUid: "ada-1", application: "app", cwd: "/", startedAt: "t", state: "running" },
            ...(lateAgent ? [{ name: "late", lifecycleUid: "late-1", application: "app", cwd: "/", startedAt: "t", state: "running" }] : []),
          ] }],
        };
        socket.write(`${JSON.stringify({ v: 1, id: request.id ?? null, ok: true, result })}\n`);
        if (addAgentAfter > 0 && --addAgentAfter === 0 && !admissionHeld) lateAgent = true;
      });
    });
    await new Promise<void>((resolve) => server!.listen(livePaths.socket, resolve));
    chmodSync(livePaths.socket, 0o600);
    const meshDir = join(cotal, "meshes");
    mkdtempReady(meshDir);
    mkdtempReady(join(root, "space-root"));
    writeFileSync(join(meshDir, `${spaceSegment("s")}.json`), `${JSON.stringify({ space: "s", server: "nats://127.0.0.1:4222", root: join(root, "space-root"), mode: "open", ts: "2020-01-01T00:00:00.000Z", catalogName: "Acme" })}\n`, { mode: 0o600 });
    writeFileSync(join(meshDir, `${spaceSegment("twin")}.json`), `${JSON.stringify({ space: "twin", server: "nats://127.0.0.1:4222", root: join(root, "space-root"), mode: "open", ts: "2020-01-01T00:00:00.000Z", catalogName: "Acme" })}\n`, { mode: 0o600 });
    const shown = ["Acme's agent host", "Acme's agent host", "ghost's agent host", "ada in Acme"];
    const ids = ["host:s", "host:twin", "host:ghost", "agent:s:ada-1"];
    const running = await desktopLive({ op: "service" });
    const runningLines = running.frame?.result?.lines ?? [];
    check("a running agent is named with its space, and two hosts that share a name keep different ids", running.frame?.ok === true && running.frame.result?.availability === "running"
      && running.frame.result.own === true && JSON.stringify(running.frame.result.agents) === JSON.stringify(shown)
      && JSON.stringify(runningLines.map((line) => line.id)) === JSON.stringify(ids)
      && new Set(runningLines.map((line) => line.id)).size === ids.length, running.frame ?? running.stderr);
    const lifetimeRecord = readFileSync(livePaths.lock, "utf8");
    rmSync(livePaths.lock);
    const unrecorded = await desktopLive({ op: "service" });
    writeFileSync(livePaths.lock, lifetimeRecord, { mode: 0o600 });
    check("a service that answers without its lifetime record could not be read, and is not called stopped", unrecorded.frame?.ok === true
      && unrecorded.frame.result?.availability === "unknown" && unrecorded.frame.result.identityKnown === true && unrecorded.frame.result.own === true
      && unrecorded.frame.result.agents === null, unrecorded.frame ?? unrecorded.stderr);
    const recordedAgain = await desktopLive({ op: "service" });
    check("the same service with its record back reads as running", recordedAgain.frame?.ok === true && recordedAgain.frame.result?.availability === "running", recordedAgain.frame ?? recordedAgain.stderr);
    const asked = operations().length;
    const held = await desktopLive({ op: "restart" });
    check("restart without that agent list does not restart", held.frame?.ok === true && held.frame.result?.state === "needs-confirm"
      && JSON.stringify(held.frame.result.agents) === JSON.stringify(shown)
      && JSON.stringify(held.frame.result.lines?.map((line) => line.id)) === JSON.stringify(ids)
      && !operations().slice(asked).some((op) => op === "disable" || op === "stop" || op === "start" || op === "restart"), held.frame ?? held.stderr);
    const unknownOp = 'unknown op "service-hold-admission"';
    for (const [version, code, native, message] of [
      ["0.189.0", "UNKNOWN_OP", "RESTART_ADMISSION_UNSUPPORTED", "The background service is on an older version (0.189.0) that this app can't restart without stopping its agents. Nothing was changed, and its agents keep running."],
      [undefined, "UNKNOWN_OP", "RESTART_ADMISSION_UNSUPPORTED", "The background service is on an older version that this app can't restart without stopping its agents. Nothing was changed, and its agents keep running."],
      ["0.189.0", "DEPENDENCY_UNAVAILABLE", "AGENTS_UNREADABLE", "Cotal couldn't check which agents would stop, so the background service wasn't changed."],
    ] as const) {
      reportedVersion = version;
      admissionError = { code, message: unknownOp };
      const before = operations().length;
      const refused = await desktopLive({ op: "restart", confirm: true, agents: ids });
      const steps = operations().slice(before);
      check(`restart refuses a ${code} hold reply with status version ${version ?? "unknown"} before any service change`,
        refused.frame?.ok === false && refused.frame.error?.code === "LIFECYCLE_BLOCKED"
        && refused.frame.error.native?.code === native && refused.frame.error.message === message
        && !steps.some(op => ["enable", "disable", "start", "stop", "restart"].includes(op)), { frame: refused.frame, steps, stderr: refused.stderr });
    }
    for (const [version, code, native, message] of [
      ["0.189.0", "UNKNOWN_OP", "RESTART_ADMISSION_UNSUPPORTED", "The background service is on an older version (0.189.0) that this app can't remove without stopping its agents. Nothing was changed, and its agents keep running."],
      [undefined, "UNKNOWN_OP", "RESTART_ADMISSION_UNSUPPORTED", "The background service is on an older version that this app can't remove without stopping its agents. Nothing was changed, and its agents keep running."],
      ["0.189.0", "DEPENDENCY_UNAVAILABLE", "AGENTS_UNREADABLE", "Cotal couldn't check which agents would stop, so the background service wasn't changed."],
    ] as const) {
      reportedVersion = version;
      admissionError = { code, message: unknownOp };
      const before = operations().length;
      const refused = await desktopLive({ op: "remove-service", confirm: true, agents: ids });
      const steps = operations().slice(before);
      check(`remove refuses a ${code} hold reply with status version ${version ?? "unknown"} before any service change`,
        refused.frame?.ok === false && refused.frame.error?.code === "LIFECYCLE_BLOCKED"
        && refused.frame.error.native?.code === native && refused.frame.error.message === message
        && !steps.some(op => ["enable", "disable", "start", "stop", "restart"].includes(op))
        && readFileSync(unitPath, "utf8") === unitBytes && readFileSync(receiptPath).equals(receiptBytes), { frame: refused.frame, steps, stderr: refused.stderr });
    }
    for (const [version, sentence] of [
      ["0.189.0", "The background service is on an older version (0.189.0) that this app can't stop. Nothing was changed, and its agents keep running."],
      [undefined, "The background service is on an older version that this app can't stop. Nothing was changed, and its agents keep running."],
    ] as const) {
      reportedVersion = version;
      admissionError = { code: "UNKNOWN_OP", message: unknownOp };
      const before = operations().length;
      const refused = await desktopLive({ op: "stop", confirm: true, agents: ids });
      const steps = operations().slice(before);
      check(`stop refuses an UNKNOWN_OP hold reply with status version ${version ?? "unknown"} before any service change`,
        refused.frame?.ok === false && refused.frame.error?.code === "LIFECYCLE_BLOCKED"
        && refused.frame.error.native?.code === "RESTART_ADMISSION_UNSUPPORTED" && refused.frame.error.message === sentence
        && !steps.some(op => ["enable", "disable", "start", "stop", "restart"].includes(op))
        && !existsSync(marker), { frame: refused.frame, steps, stderr: refused.stderr });
    }
    reportedVersion = "0.185.3";
    admissionError = undefined;
    const beforeSwap = operations().length;
    const swapped = await desktopLive({ op: "restart", confirm: true, agents: ["host:twin", "host:s", "host:ghost", "agent:s:ada-1"] });
    check("confirming two same-named hosts in the other order does not restart", swapped.frame?.ok === true && swapped.frame.result?.state === "needs-confirm"
      && JSON.stringify(swapped.frame.result.lines?.map((line) => line.id)) === JSON.stringify(ids)
      && !operations().slice(beforeSwap).includes("restart"), swapped.frame ?? swapped.stderr);
    inventoryState = "unread";
    const agentsUnread = await desktopLive({ op: "service" });
    const beforeUnread = operations().length;
    const unreadRestart = await desktopLive({ op: "restart" });
    inventoryState = "read";
    check("unreadable agents are their own refusal and restart nothing", agentsUnread.frame?.ok === true && agentsUnread.frame.result?.agents === null
      && unreadRestart.frame?.ok === false && unreadRestart.frame.error?.native?.code === "AGENTS_UNREADABLE"
      && !operations().slice(beforeUnread).includes("restart"), { service: agentsUnread.frame, restart: unreadRestart.frame });
    liveGone = true;
    const beforeGone = operations().length;
    const gone = await desktopLive({ op: "restart", confirm: true, agents: ids });
    liveGone = false;
    check("a confirm whose agents have already gone asks again with an empty list and does not restart", gone.frame?.ok === true && gone.frame.result?.state === "needs-confirm"
      && JSON.stringify(gone.frame.result.agents) === "[]" && JSON.stringify(gone.frame.result.lines) === "[]"
      && !operations().slice(beforeGone).includes("restart"), gone.frame ?? gone.stderr);
    const beforeStop = operations().length;
    const askedStop = await desktopLive({ op: "stop" });
    check("stop names the agent host and does not stop", askedStop.frame?.ok === true && askedStop.frame.result?.state === "needs-confirm"
      && JSON.stringify(askedStop.frame.result.agents) === JSON.stringify(shown)
      && !operations().slice(beforeStop).some((op) => op === "disable" || op === "stop" || op === "start"), askedStop.frame ?? askedStop.stderr);
    for (const [op, reads] of [["stop", 3], ["restart", 2]] as const) {
      addAgentAfter = reads;
      lateAgent = false;
      const before = operations().length;
      const confirmed = await desktopLive({ op, confirm: true, agents: ids });
      const steps = operations().slice(before);
      check(`${op} never submits a native action that can stop an agent admitted after the final census`,
        confirmed.frame?.ok === true && !lateAgent && steps.includes(op), { frame: confirmed.frame, steps, lateAgent });
    }
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = undefined;
    rmSync(livePaths.socket, { force: true });
    rmSync(livePaths.lock, { force: true });

    const kept = desktop({ op: "remove-service", confirm: true, agents: ["someone-else"] });
    check("a different agent list does not remove the service", kept.frame?.ok === true && kept.frame.result?.state === "needs-confirm"
      && existsSync(unitPath) && existsSync(receiptPath), kept.frame ?? kept.stderr);
    writeFileSync(unitPath, `${unitBytes}\n# tampered\n`);
    const identity = desktop({ op: "service" });
    const identityRestart = desktop({ op: "restart" });
    writeFileSync(unitPath, unitBytes);
    check("an unreadable installation is not reported as another copy", identity.frame?.ok === true && identity.frame.result?.identityKnown === false
      && identity.frame.result.own === false && identityRestart.frame?.ok === false
      && identityRestart.frame.error?.message === "We couldn't tell what set it up."
      && identityRestart.frame.error.native?.code === "IDENTITY_UNREADABLE" && existsSync(unitPath) && existsSync(receiptPath), { service: identity.frame, restart: identityRestart.frame });
    patchContext({ failStop: true });
    const failedRemove = desktop({ op: "remove-service", confirm: true, agents: [] });
    patchContext({ failStop: false });
    check("a failed remove keeps the unit and the receipt", failedRemove.frame?.ok === false && failedRemove.frame?.error?.native?.code === "REMOVE_FAILED"
      && failedRemove.frame.error.message === "The background service could not be removed."
      && existsSync(unitPath) && existsSync(receiptPath), failedRemove.frame ?? failedRemove.stderr);
    const recordDir = join(home, "daemon", spaceSegment("team"));
    const store = join(recordDir, "service-store");
    mkdtempReady(recordDir);
    mkdtempReady(store);
    for (const name of ["service-connect.json", "register-request.json", "service-identity.json"]) writeFileSync(join(recordDir, name), "private fixture record", { mode: 0o600 });
    writeFileSync(join(store, "store.id"), "private fixture store", { mode: 0o600 });
    const keptLog = join(recordDir, "manager.log");
    writeFileSync(keptLog, "preserve Manager log", { mode: 0o600 });
    const removed = desktop({ op: "remove-service", confirm: true, agents: [] });
    const after = desktop({ op: "service" });
    check("remove deletes the unit, the receipt, and the local service records", removed.frame?.ok === true && removed.frame.result?.state === "removed"
      && !("deregistered" in (removed.frame.result ?? {}))
      && !existsSync(unitPath) && !existsSync(receiptPath)
      && ["service-connect.json", "service-store", "register-request.json", "service-identity.json"].every((name) => !existsSync(join(recordDir, name)))
      && readFileSync(keptLog, "utf8") === "preserve Manager log"
      && after.frame?.ok === true && after.frame.result?.availability === "absent", { removed: removed.frame, after: after.frame, stderr: removed.stderr || after.stderr });

    check("the service can be installed again for the interrupted removal case", run("install").status === 0);
    patchContext({ failDaemonReload: true });
    const interrupted = desktop({ op: "remove-service", confirm: true, agents: [] });
    const removalIntent = join(home, "service-removal.json");
    check("an interrupted removal retains the receipt and does not report success", interrupted.frame?.ok === false && !existsSync(unitPath) && existsSync(receiptPath) && existsSync(removalIntent), interrupted.frame);
    patchContext({ failDaemonReload: false, observeMissingUnit: true });
    const recovery = desktop({ op: "repair-plan" });
    check("Repair offers to recover the interrupted removal", recovery.frame?.ok === true && recovery.stdout.includes("Removal of the background service did not finish.") && !recovery.stdout.includes("reinstall"), recovery.frame);
    const resumed = run("install");
    check("the next install finishes removal and publishes a matching fresh source and receipt", resumed.status === 0 && existsSync(unitPath) && existsSync(receiptPath) && !existsSync(removalIntent)
      && JSON.parse(readFileSync(receiptPath, "utf8")).unitSha256 === createHash("sha256").update(readFileSync(unitPath)).digest("hex"), resumed);
  } finally {
    server?.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(runtime, { recursive: true, force: true });
  }
  finish();
  if (process.exitCode) process.exit(process.exitCode);
}

function mkdtempReady(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

/** systemd unquotes one item, then undoes the installer's specifier and variable escapes. */
function systemdArgv(source: string): string[] {
  return [...source.matchAll(/"((?:\\.|[^"\\])*)"|([^\s"]+)/g)].map((match) => (match[1] ?? match[2]!).replace(/\\([\\"])/g, "$1").replaceAll("%%", "%").replaceAll("$$", "$"));
}

function unitValue(value: string, exec = false): string {
  const escaped = value.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%");
  return `"${exec ? escaped.replaceAll("$", "$$") : escaped}"`;
}
