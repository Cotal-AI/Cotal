/**
 * Red-first cells for closed daemon activation state across the Linux worker owner and
 * the desktop status bridge.
 *
 * Drives the real `runDesktopBridge`, real `serveDaemon`, and real `createWorkerOwner`
 * (via `fixtures/worker-swap-owner.mjs` and `fixtures/worker-swap-tool.mjs`) against
 * lightweight scripted workers. Prints closed key/value measurement lines before any
 * failing assert; zero raw paths or diagnostics in output.
 *
 * Run: build `bin` first, then
 *   tsx bin/smoke/daemon-activation-state.smoke.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { peerCredentials } from "@cotal-ai/seat";
import { killAndAwaitExit, skipSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { queryDaemon } from "../daemon/client.js";
import { runDesktopBridge } from "../daemon/desktop.js";
import { daemonPaths, type DaemonPaths } from "../daemon/endpoint.js";
import { holdLifetime } from "../daemon/lifetime.js";
import type { DaemonGenerationMeta } from "../daemon/protocol.js";
import { serveDaemon, type RunningDaemon } from "../daemon/server.js";
import { workerSocketPath } from "../daemon/worker-protocol.js";

if (process.platform !== "linux" || !/^0::(\/[^\r\n]*)\n?$/.test(readFileSync("/proc/self/cgroup", "utf8")))
  skipSuite("daemon-activation-state: Linux with unified cgroup hierarchy required");

const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));
const root = mkdtempSync(join(tmpdir(), "act-"));
chmodSync(root, 0o700);

const V1 = "0.206.0";
const V2 = "0.206.1";
const ATTEMPT_FAILED_WAITING = "activation failed: Cotal could not switch to the new version.";

let pass = 0;
const check = (name: string, condition: unknown, detail?: string): void => {
  if (!condition) console.log(`FAIL ${name}`);
  assert(condition, detail === undefined ? name : `${name} (${detail})`);
  pass++;
  console.log(`  ✓ ${name}`);
};

async function until(read: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await delay(100)) if (read()) return true;
  return read();
}

function startToken(pid: number): string | null | undefined {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[19]; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined; }
}

/** Query the real desktop bridge over in-memory streams on Linux. */
async function bridgeStatus(paths: DaemonPaths, appVersion: string): Promise<Record<string, any>> {
  const chunks: string[] = [];
  const output = new PassThrough();
  output.on("data", (chunk: Buffer) => { chunks.push(chunk.toString("utf8")); });
  await runDesktopBridge({
    resolveTarget: () => ({ paths }),
    version: appVersion,
    input: Readable.from(['{"op":"status"}\n']),
    output,
  });
  const line = chunks.join("").trim().split("\n").at(-1) ?? "{}";
  return JSON.parse(line) as Record<string, any>;
}

/** Observe desktop bridge status-watch projection under a non-Linux platform tag after native Linux socket verification. */
async function observeNonLinuxWatch(paths: DaemonPaths, daemon: RunningDaemon, appVersion: string): Promise<{ failFrame: Record<string, any>; waitFrame: Record<string, any> }> {
  const frames: Array<Record<string, any>> = [];
  let buf = "";
  const output = new PassThrough();
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (let at; (at = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      if (line) frames.push(JSON.parse(line) as Record<string, any>);
    }
  });
  const watchDone = runDesktopBridge({
    resolveTarget: () => ({ paths }),
    version: appVersion,
    input: Readable.from(['{"op":"status-watch"}\n']),
    output,
  });
  assert(await until(() => frames.length >= 1, 10_000), "non-Linux watch received initial frame");
  const savedPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  try {
    const beforeFail = frames.length;
    daemon.generationPending(appVersion, "activation failed: /private/path EACCES SECRET_DIAG");
    assert(await until(() => frames.length > beforeFail, 10_000), "non-Linux watch received failed frame");
    const failFrame = frames.at(-1)!;
    const beforeWait = frames.length;
    daemon.generationPending(appVersion, "waiting for 1 seat(s) on team");
    assert(await until(() => frames.length > beforeWait, 10_000), "non-Linux watch received agents-wait frame");
    const waitFrame = frames.at(-1)!;
    return { failFrame, waitFrame };
  } finally {
    Object.defineProperty(process, "platform", { value: savedPlatform, configurable: true });
    await daemon.close();
    await watchDone;
  }
}

/** Cells 10 & 11: verify off-Linux bridge handling of (a) a version mismatch with no host generation
 *  (never synthesizes `generation` or `not-confirmed`) and (b) a real host activation carrying raw
 *  `waiting` and raw `reason` (rebuilt with closed `state` + approved sentence only, 0 raw substrings). */
async function probeOffLinuxGenerationRuling(): Promise<{
  mismatchNoGeneration: number;
  hostActRebuiltOnly: number;
  hostActRawLeaked: number;
}> {
  // Drive a real local socket server emitting exact wire status frames after Linux openVerified,
  // then switch platform to "darwin" before pushing (1) raw host activation with waiting+reason and
  // (2) mismatch frame with no host generation.
  const dir = mkdtempSync(join(root, "offlinux-ruling-"));
  chmodSync(dir, 0o700);
  const home = join(dir, "h"), rt = join(dir, "r");
  mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
  mkdirSync(rt, { recursive: true, mode: 0o700 });
  const paths = daemonPaths({ XDG_RUNTIME_DIR: rt }, home);
  if (paths.dir) {
    mkdirSync(paths.dir, { recursive: true, mode: 0o700 });
    chmodSync(paths.dir, 0o700);
  }
  const lock = holdLifetime(paths.lock);
  let pushFrame: ((result: Record<string, unknown>) => void) | undefined;
  let watchId = "";
  const srv = createServer((sock) => {
    sock.setEncoding("utf8");
    let sbuf = "";
    sock.on("data", (chunk: string) => {
      sbuf += chunk;
      const nl = sbuf.indexOf("\n");
      if (nl < 0) return;
      const req = JSON.parse(sbuf.slice(0, nl)) as { id: string; op: string };
      if (req.op === "status-watch") {
        watchId = req.id;
        pushFrame = (result) => {
          sock.write(`${JSON.stringify({ v: 1, id: watchId, ok: true, event: "status", result })}\n`);
        };
        pushFrame({ state: "ready", protocol: 1, version: V2, pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 1 });
      }
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      srv.once("error", reject);
      srv.listen(paths.socket, () => { srv.off("error", reject); resolve(); });
    });
  } catch (error) {
    lock.release();
    throw error;
  }
  chmodSync(paths.socket, 0o600);

  const frames: Array<Record<string, any>> = [];
  let buf = "";
  const output = new PassThrough();
  output.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (let at; (at = buf.indexOf("\n")) >= 0;) {
      const line = buf.slice(0, at);
      buf = buf.slice(at + 1);
      if (line) frames.push(JSON.parse(line) as Record<string, any>);
    }
  });
  const watchDone = runDesktopBridge({
    resolveTarget: () => ({ paths }),
    version: V2,
    input: Readable.from(['{"op":"status-watch"}\n']),
    output,
  });
  assert(await until(() => frames.length >= 1 && pushFrame !== undefined, 10_000), "off-Linux ruling watch connected");
  const savedPlatform = process.platform;
  Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
  let mismatchNoGeneration = 0;
  let hostActRebuiltOnly = 0;
  let hostActRawLeaked = 1;
  try {
    // Cell 11: real host activation on darwin carrying raw waiting + raw reason + extra field.
    const beforeAct = frames.length;
    pushFrame!({
      state: "ready",
      protocol: 1,
      version: V2,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      uptimeMs: 2,
      generation: {
        installed: V2,
        running: V2,
        state: "attempt-failed",
        waiting: "activation failed: /private/path EACCES SECRET_DIAG",
        reason: "SECRET_REASON /var/secret",
        extraField: "SECRET_EXTRA",
      },
    });
    assert(await until(() => frames.length > beforeAct, 10_000), "off-Linux host activation frame received");
    const actFrame = frames.at(-1)!;
    const actText = JSON.stringify(actFrame);
    hostActRawLeaked = actText.includes("SECRET_DIAG") || actText.includes("/private/path")
      || actText.includes("SECRET_REASON") || actText.includes("/var/secret")
      || actText.includes("SECRET_EXTRA") ? 1 : 0;
    const g = actFrame.result?.generation as Record<string, unknown> | undefined;
    const keys = g ? Object.keys(g).sort() : [];
    hostActRebuiltOnly = g !== undefined
      && g.state === "attempt-failed"
      && g.waiting === ATTEMPT_FAILED_WAITING
      && g.installed === V2
      && g.running === V2
      && !("reason" in g)
      && !("extraField" in g)
      && keys.length === 4 ? 1 : 0;

    // Cell 10: off-Linux version mismatch (daemon V1 vs app V2) with NO host generation.
    const beforeMismatch = frames.length;
    pushFrame!({
      state: "ready",
      protocol: 1,
      version: V1,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      uptimeMs: 3,
    });
    assert(await until(() => frames.length > beforeMismatch, 10_000), "off-Linux mismatch frame received");
    const mmFrame = frames.at(-1)!;
    const mmStatus = mmFrame.result?.status as Record<string, unknown> | undefined;
    mismatchNoGeneration = mmFrame.ok === false
      && mmFrame.error?.code === "VERSION_MISMATCH"
      && mmStatus !== undefined
      && mmStatus.generation === undefined
      && !JSON.stringify(mmFrame).includes("not-confirmed") ? 1 : 0;
  } finally {
    Object.defineProperty(process, "platform", { value: savedPlatform, configurable: true });
    await new Promise<void>(resolve => srv.close(() => resolve()));
    rmSync(paths.socket, { force: true });
    lock.release();
    await watchDone;
  }
  return { mismatchNoGeneration, hostActRebuiltOnly, hostActRawLeaked };
}

/** Tiny valid cotal-ai package root for `retainDaemonRuntime` without rebuilding the repo. */
function makeStubEntry(dir: string, version: string): string {
  const pkg = join(dir, "pkg");
  const dist = join(pkg, "dist");
  mkdirSync(dist, { recursive: true, mode: 0o700 });
  chmodSync(pkg, 0o700);
  chmodSync(dist, 0o700);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version }), { mode: 0o600 });
  const entry = join(dist, "cotal.js");
  writeFileSync(entry, "// stub entry\n", { mode: 0o600 });
  writeFileSync(join(dist, "cotal-program.js"), "// stub program\n", { mode: 0o600 });
  return entry;
}

const SCRIPTED_WORKER = `
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { connect } from "node:net";

const config = JSON.parse(readFileSync(process.env.SWAP_CONFIG, "utf8"));
const role = process.env.SWAP_ROLE;
const note = event => appendFileSync(config.log, JSON.stringify({ role, ...event }) + "\\n");
const baseStatus = (extra = {}) => ({
  state: "ready",
  protocol: 1,
  version: config.versions[role],
  pid: process.pid,
  startedAt: new Date().toISOString(),
  uptimeMs: 0,
  agents: [{ space: "team", observedAt: new Date().toISOString(), state: "read", agents: [] }],
  ...extra,
});

let reconnectCount = 0;
function attach() {
  const socket = connect(config.workerSocket);
  let version = 0;
  let token;
  let callId = 0;
  let buffer = "";
  const waiting = new Map();
  const send = frame => { socket.write(JSON.stringify(frame) + "\\n"); };
  const call = (method, args) => new Promise(resolve => {
    const id = ++callId;
    waiting.set(id, resolve);
    send({ kind: "call", version, id, method, args });
  });
  const poll = (file, run) => {
    const timer = setInterval(() => { if (existsSync(file)) { clearInterval(timer); run(); } }, 80);
    socket.once("close", () => clearInterval(timer));
  };

  function answer(frame) {
    const { id, method, args } = frame;
    const done = result => { note({ ev: "answered", method }); send({ kind: "return", version, id, result }); };
    note({ ev: "call", method });
    if (method === "preflight") {
      if (role === "from" && config.scenario === "worker-restarting" && reconnectCount > 0) {
        note({ ev: "hold-restart-preflight" });
        poll(config.release, () => done(baseStatus()));
        return;
      }
      return done(baseStatus());
    }
    if (method === "snapshot") return done(baseStatus());
    if (method === "seats") return done([]);
    if (method === "revoke") { token = undefined; return done(); }
    if (method === "activate") {
      if (role === "next") return send({ kind: "return", version, id, error: "SECRET_OWNER_DIAG /private/key" });
      token = args[0];
      note({ ev: "activate", attempt: reconnectCount });
      done();
      if (reconnectCount === 0) {
        poll(config.go, () => {
          void call("replace", [token, config.versions.next]).then(r => note({ ev: "replace-done", error: r.error ?? null }));
        });
        poll(config.action, () => {
          if (config.scenario === "failed-closed") {
            send({ kind: "status", version, status: baseStatus({ generation: { installed: config.versions.next, running: config.versions.from, state: "retry-pending", waiting: "retrying" } }) });
            void call("replace", [token, config.versions.next]).then(r => note({ ev: "second-replace", error: r.error ?? null }));
          } else if (config.scenario === "revert-clears") {
            send({ kind: "status", version, status: baseStatus() });
            note({ ev: "reverted" });
          } else if (config.scenario === "bare-disconnect") {
            note({ ev: "disconnecting" });
            socket.destroy();
            process.exit(0);
          } else if (config.scenario === "worker-restarting") {
            note({ ev: "restarting-disconnect" });
            reconnectCount++;
            socket.once("close", () => setTimeout(attach, 150));
            socket.destroy();
          }
        });
      }
      return;
    }
    if (method === "resume") {
      token = args[0];
      note({ ev: "resume" });
      if (config.scenario === "failed-closed") return send({ kind: "return", version, id, error: "scripted resume failure" });
      return done();
    }
    return done();
  }

  socket.setEncoding("utf8");
  socket.on("data", chunk => {
    buffer += chunk;
    for (let at; (at = buffer.indexOf("\\n")) >= 0;) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      if (!line) continue;
      const frame = JSON.parse(line);
      if (frame.kind === "offer") {
        send({ kind: "hello", unit: process.env.COTAL_DAEMON_WORKER_UNIT, nonce: process.env.COTAL_DAEMON_WORKER_NONCE,
          version: config.versions[role], invocation: process.env.INVOCATION_ID, protocols: [1, 2] });
      } else if (frame.kind === "welcome") {
        version = frame.version;
        void call("initialized", []);
      } else if (frame.kind === "return") {
        waiting.get(frame.id)?.(frame);
        waiting.delete(frame.id);
      } else if (frame.kind === "call") {
        answer(frame);
      } else if (frame.kind === "request") {
        const reply = frame.request.op === "status"
          ? { v: 1, id: frame.request.id, ok: true, result: baseStatus() }
          : { v: 1, id: frame.request.id, ok: false, error: { code: "SCRIPTED_WORKER_REPLY", message: "scripted" } };
        send({ kind: "reply", version, id: frame.id, frame: reply });
        send({ kind: "request-settled", version, id: frame.id });
      }
    }
  });
}
attach();
`;

type OwnerScenario = "failed-closed" | "revert-clears" | "bare-disconnect" | "worker-restarting";

async function startOwner(scenario: OwnerScenario) {
  const dir = mkdtempSync(join(root, `${scenario}-`));
  chmodSync(dir, 0o700);
  const home = join(dir, "h"), runtime = join(dir, "r"), tools = join(dir, "b");
  for (const p of [join(home, "daemon"), runtime, tools]) { mkdirSync(p, { recursive: true, mode: 0o700 }); chmodSync(p, 0o700); }
  const entry = makeStubEntry(dir, V1);
  const workerScript = join(dir, "worker.mjs");
  writeFileSync(workerScript, SCRIPTED_WORKER, { mode: 0o600 });
  const paths = daemonPaths({ XDG_RUNTIME_DIR: runtime }, home);
  const config = {
    scenario, versions: { from: V1, next: V2 }, home, runtime, entry,
    dist: here("../dist/daemon"), worker: workerScript,
    workerSocket: workerSocketPath(paths.socket),
    units: join(dir, "units.json"), log: join(dir, "worker.log"),
    go: join(dir, "go"), action: join(dir, "action"), release: join(dir, "release"),
    ownerLog: join(dir, "owner.log"), leftovers: join(dir, "leftovers.log"),
    ownerUnit: "cotal-act-owner-smoke.service",
  };
  const configFile = join(dir, "config.json");
  writeFileSync(configFile, JSON.stringify(config), { mode: 0o600 });
  for (const tool of ["systemd-run", "systemctl"]) {
    writeFileSync(join(tools, tool), `#!/bin/sh\nexec '${process.execPath}' '${here("fixtures/worker-swap-tool.mjs")}' '${configFile}' ${tool} "$@"\n`, { mode: 0o700 });
  }
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_"))),
    PATH: `${tools}:${process.execPath.replace(/\/[^/]*$/, "")}:/usr/bin:/bin`,
    HOME: home, COTAL_HOME: home, XDG_RUNTIME_DIR: runtime,
    COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", SWAP_CONFIG: configFile,
    ...smokeTelemetryOff,
  };
  const owner = spawn(process.execPath, [here("fixtures/worker-swap-owner.mjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  owner.stdout.on("data", (chunk: Buffer) => { out += String(chunk); });
  owner.stderr.on("data", (chunk: Buffer) => { out += String(chunk); });
  const events = () => existsSync(config.log)
    ? readFileSync(config.log, "utf8").split("\n").flatMap(line => { try { return line ? [JSON.parse(line) as Record<string, unknown>] : []; } catch { return []; } })
    : [];
  const ownerLog = () => existsSync(config.ownerLog) ? readFileSync(config.ownerLog, "utf8") : "";
  const close = async () => {
    const units = existsSync(config.units) ? JSON.parse(readFileSync(config.units, "utf8")) as Record<string, { pid: number; start?: string }> : {};
    for (const u of Object.values(units)) {
      const now = startToken(u.pid);
      if (now !== null && now !== undefined && u.start === now) { try { process.kill(u.pid, "SIGKILL"); } catch {} }
    }
    await killAndAwaitExit(owner);
  };
  const ready = await until(() => out.includes("swap owner ready") || owner.exitCode !== null, 30_000);
  if (!ready || !out.includes("swap owner ready")) { await close(); throw new Error(`owner failed to start (${scenario}): ${out.slice(-400)}`); }
  await until(() => events().some(e => e.role === "from" && e.ev === "activate"), 15_000);
  return {
    paths, events, ownerLog, close,
    go: () => writeFileSync(config.go, "1"),
    triggerAction: () => writeFileSync(config.action, "1"),
    release: () => writeFileSync(config.release, "1"),
    status: async () => {
      const reply = await queryDaemon({ paths, timeoutMs: 5_000 });
      return reply.ok ? reply.result as Record<string, any> : undefined;
    },
  };
}

/** Cell 8: verify real `watchDaemonGeneration` emits `retry-pending` only with an armed live timer
 *  and clears it immediately on replace start, pause (`stop()`), and target revert. */
async function probeRetryPendingLifecycle(): Promise<{
  retryPendingArmed: number;
  retryClearedOnReplace: number;
  retryClearedOnPause: number;
  retryClearedOnRevert: number;
}> {
  const wDir = mkdtempSync(join(root, "watch-"));
  chmodSync(wDir, 0o700);
  const pkgRoot = join(wDir, "pkg");
  const distDir = join(pkgRoot, "dist");
  const wHome = join(wDir, "home");
  mkdirSync(distDir, { recursive: true, mode: 0o700 });
  mkdirSync(wHome, { recursive: true, mode: 0o700 });
  const repo = here("../..");
  const setPkg = (version: string, programBody: string): void => {
    writeFileSync(join(pkgRoot, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" } }), { mode: 0o600 });
    writeFileSync(join(distDir, "cotal-program.js"), programBody, { mode: 0o600 });
  };
  copyFileSync(join(repo, "bin/dist/cotal.js"), join(distDir, "cotal.js"));
  chmodSync(join(distDir, "cotal.js"), 0o644);
  cpSync(join(repo, "bin/dist/daemon"), join(distDir, "daemon"), { recursive: true });
  symlinkSync(join(repo, "bin/node_modules"), join(pkgRoot, "node_modules"));
  setPkg(V2, "process.exit(1);\n");

  const entry = join(distDir, "cotal.js");
    const prevCotalHome = process.env.COTAL_HOME;
    const prevXdg = process.env.XDG_CONFIG_HOME;
    const idSym = Symbol.for("cotal.execution.identity");
    const prevIdDesc = Object.getOwnPropertyDescriptor(globalThis, idSym);
    process.env.COTAL_HOME = wHome;
    process.env.XDG_CONFIG_HOME = join(wDir, "cfg");
    Object.defineProperty(globalThis, idSym, {
      value: Object.freeze({ logicalEntry: entry, launchEntry: entry, loadedEntry: entry }),
      configurable: true,
    });

    type PendingEv = { version: string | undefined; reason: string | undefined; meta: DaemonGenerationMeta | undefined };
    let stop1: (() => void) | undefined;
    let stop2: (() => void) | undefined;
    try {
      const { watchDaemonGeneration } = await import(pathToFileURL(join(distDir, "daemon/generation.js")).href) as typeof import("../daemon/generation.js");

      // 8a + 8b + 8c: live retry-pending -> cleared on replace start -> second retry-pending -> cleared on pause.
      const events1: PendingEv[] = [];
      let replaceCalls = 0;
      let releaseReplace: (() => void) | undefined;
      let replaceEntered = false;
      stop1 = watchDaemonGeneration(
        V1,
        async () => {
          replaceCalls++;
          replaceEntered = true;
          await new Promise<void>(resolve => { releaseReplace = resolve; });
          throw new Error("scripted replace failure");
        },
        () => {},
        (version, reason, meta) => { events1.push({ version, reason, meta }); },
        true,
      );
      assert(await until(() => events1.some(e => e.meta?.state === "retry-pending"), 10_000), "watcher emitted retry-pending");
      const retryPendingArmed = events1.some(e => e.version === V2 && e.meta?.state === "retry-pending") ? 1 : 0;

      // Make the next scheduled retry succeed entry verification so replace starts and clears retry-pending.
      setPkg(V2, `console.log("cotal-ai ${V2}");\n`);
      assert(await until(() => replaceEntered, 12_000), "watcher automatically retried and entered replace");
      const lastOnReplace = events1.at(-1);
      const retryClearedOnReplace = lastOnReplace?.version === V2 && lastOnReplace?.meta?.state === "preparing" ? 1 : 0;

      // Fail replace so retry-pending re-arms, then pause (stop1) and confirm no further retry fires.
      const countBeforeSecondFail = events1.length;
      releaseReplace?.();
      assert(await until(() => events1.slice(countBeforeSecondFail).some(e => e.meta?.state === "retry-pending"), 10_000), "second retry-pending emitted");
      stop1();
      stop1 = undefined;
      const eventsAtPause = events1.length;
      const callsAtPause = replaceCalls;
      await delay(1_500);
      const retryClearedOnPause = events1.length === eventsAtPause && replaceCalls === callsAtPause ? 1 : 0;

      // 8d: fresh watcher emits retry-pending, then installed version reverts to V1 -> clears pending immediately.
      setPkg(V2, "process.exit(1);\n");
      const events2: PendingEv[] = [];
      stop2 = watchDaemonGeneration(
        V1,
        async () => {},
        () => {},
        (version, reason, meta) => { events2.push({ version, reason, meta }); },
        true,
      );
      assert(await until(() => events2.some(e => e.meta?.state === "retry-pending"), 10_000), "revert watcher emitted retry-pending");
      const countBeforeRevert = events2.length;
      setPkg(V1, `console.log("cotal-ai ${V1}");\n`);
      assert(await until(() => events2.slice(countBeforeRevert).some(e => e.version === undefined), 8_000), "revert cleared pending");
      const retryClearedOnRevert = events2.slice(countBeforeRevert).some(e => e.version === undefined) ? 1 : 0;
      stop2();
      stop2 = undefined;

      return { retryPendingArmed, retryClearedOnReplace, retryClearedOnPause, retryClearedOnRevert };
    } finally {
      stop1?.();
      stop2?.();
      if (prevCotalHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = prevCotalHome;
      if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
      if (prevIdDesc) Object.defineProperty(globalThis, idSym, prevIdDesc);
      else delete (globalThis as Record<PropertyKey, unknown>)[idSym];
    }
}

let complete = false;
let daemon: RunningDaemon | undefined;
let nonLinuxDaemon: RunningDaemon | undefined;
try {
  // Part 1: Desktop bridge cells against real serveDaemon + runDesktopBridge.
  const bHome = join(root, "bh"), bRt = join(root, "br");
  mkdirSync(join(bHome, "daemon"), { recursive: true, mode: 0o700 });
  mkdirSync(bRt, { recursive: true, mode: 0o700 });
  const bPaths = daemonPaths({ XDG_RUNTIME_DIR: bRt }, bHome);
  daemon = await serveDaemon({ paths: bPaths, sessionDir: bHome, version: V1, peerUid: sock => peerCredentials(sock).uid });

  daemon.generationPending(V2, "preparing activation");
  const prepLinux = await bridgeStatus(bPaths, V2);
  daemon.generationPending(V2, "activation failed: /private/path EACCES SECRET_DIAG");
  const failLinux = await bridgeStatus(bPaths, V2);

  const preparingState = typeof prepLinux.result?.generation?.state === "string" ? prepLinux.result.generation.state : "absent";
  const failedState = typeof failLinux.result?.generation?.state === "string" ? failLinux.result.generation.state : "absent";
  const bridgeDistinct = JSON.stringify(prepLinux.result?.generation) !== JSON.stringify(failLinux.result?.generation) ? 1 : 0;
  const linuxRawLeaked = JSON.stringify(failLinux).includes("SECRET_DIAG") || JSON.stringify(failLinux).includes("/private/path") ? 1 : 0;

  // Condition 1 (Linux): serviceActivationPending stays as its own fact.
  daemon.generationPending(V2, "waiting for 1 seat(s) on team");
  const waitLinux = await bridgeStatus(bPaths, V2);
  const linuxPending = waitLinux.result?.serviceActivationPending === true ? 1 : 0;

  // Condition 2: version mismatch with no generation.state shows named "not-confirmed", never blank/success.
  daemon.generationPending(undefined);
  const mismatchLinux = await bridgeStatus(bPaths, V2);
  const mismatchNotConfirmed = mismatchLinux.result?.generation?.state === "not-confirmed" ? 1 : 0;

  // Cell 12 & 13: exact attempt-failed constant and prefix exclusivity across every other closed state.
  const attemptFailedExactLinux = failLinux.result?.generation?.state === "attempt-failed"
    && failLinux.result?.generation?.waiting === ATTEMPT_FAILED_WAITING
    && linuxRawLeaked === 0 ? 1 : 0;
  const nonFailedStates: Array<[string, Record<string, any>]> = [["preparing", prepLinux], ["not-confirmed", mismatchLinux]];
  for (const stName of ["switching", "retry-pending", "worker-restarting"] as const) {
    daemon.generationPending(V2, `internal ${stName}`, { state: stName });
    nonFailedStates.push([stName, await bridgeStatus(bPaths, V2)]);
  }
  const otherStatesNoFailedPrefix = nonFailedStates.every(([expected, frame]) =>
    frame.result?.generation?.state === expected
    && typeof frame.result?.generation?.waiting === "string"
    && !frame.result.generation.waiting.startsWith("activation failed:"),
  ) ? 1 : 0;

  await daemon.close();
  daemon = undefined;

  // Condition 1 + sanitization on non-Linux platform path (same-version daemon over live status-watch).
  const nlHome = join(root, "nlh"), nlRt = join(root, "nlr");
  mkdirSync(join(nlHome, "daemon"), { recursive: true, mode: 0o700 });
  mkdirSync(nlRt, { recursive: true, mode: 0o700 });
  const nlPaths = daemonPaths({ XDG_RUNTIME_DIR: nlRt }, nlHome);
  nonLinuxDaemon = await serveDaemon({ paths: nlPaths, sessionDir: nlHome, version: V2, peerUid: sock => peerCredentials(sock).uid });
  const { failFrame: failNonLinux, waitFrame: waitNonLinux } = await observeNonLinuxWatch(nlPaths, nonLinuxDaemon, V2);
  nonLinuxDaemon = undefined;
  const nonLinuxRawLeaked = JSON.stringify(failNonLinux).includes("SECRET_DIAG") || JSON.stringify(failNonLinux).includes("/private/path") ? 1 : 0;
  const nonLinuxPending = waitNonLinux.result?.serviceActivationPending === true ? 1 : 0;

  // Part 2: Real worker-owner cells.
  // Condition 3: failed-closed recovery is terminal attempt-failed until daemon restart, never retry-pending.
  let failedSwapState = "absent";
  let failedClosedTerminal = 0;
  let failedClosedBecameRetry = 0;
  {
    const rig = await startOwner("failed-closed");
    try {
      rig.go();
      assert(await until(() => rig.ownerLog().includes("recovery=failed-closed"), 20_000), "failed-closed recovery reached");
      const stBefore = await rig.status();
      failedSwapState = typeof stBefore?.generation?.state === "string" ? stBefore.generation.state : "absent";
      const brBefore = await bridgeStatus(rig.paths, V2);
      const rawSafe = !JSON.stringify(brBefore).includes("SECRET_OWNER_DIAG") && !JSON.stringify(brBefore).includes("/private/key");
      rig.triggerAction();
      assert(await until(() => rig.events().some(e => e.ev === "second-replace"), 15_000), "second replace attempted");
      const stAfter = await rig.status();
      const brAfter = await bridgeStatus(rig.paths, V2);
      failedClosedBecameRetry = stAfter?.generation?.state === "retry-pending" || brAfter.result?.generation?.state === "retry-pending" ? 1 : 0;
      failedClosedTerminal = rawSafe && stAfter?.generation?.state === "attempt-failed" && brAfter.result?.generation?.state === "attempt-failed" ? 1 : 0;
    } finally { await rig.close(); }
  }

  // Reverted install clears stale failed owner waiting.
  let clearedOnRevert = 0;
  {
    const rig = await startOwner("revert-clears");
    try {
      rig.go();
      assert(await until(() => rig.events().some(e => e.role === "from" && e.ev === "answered" && e.method === "resume"), 20_000), "recovery resume answered");
      rig.triggerAction();
      assert(await until(() => rig.events().some(e => e.ev === "reverted"), 15_000), "worker published reverted status");
      await delay(250);
      const st = await rig.status();
      clearedOnRevert = st?.generation === undefined ? 1 : 0;
    } finally { await rig.close(); }
  }

  // Bare worker disconnect without restart evidence must not claim worker-restarting.
  let bareCloseNotRestarting = 0;
  {
    const rig = await startOwner("bare-disconnect");
    try {
      rig.triggerAction();
      assert(await until(() => rig.events().some(e => e.ev === "disconnecting"), 15_000), "worker disconnected");
      await delay(300);
      const st = await rig.status();
      const gen = st?.generation as { state?: unknown; waiting?: unknown } | undefined;
      bareCloseNotRestarting = gen?.state !== "worker-restarting" && !(typeof gen?.waiting === "string" && gen.waiting.includes("waiting for systemd to restart it")) ? 1 : 0;
    } finally { await rig.close(); }
  }

  // Cell 8: positive retry-pending live-timer + clear on replace start, pause, and revert.
  const { retryPendingArmed, retryClearedOnReplace, retryClearedOnPause, retryClearedOnRevert } = await probeRetryPendingLifecycle();

  // Cell 9: positive worker-restarting on real restarted-worker reconnect, cleared on re-activation.
  let workerRestartingObserved = 0;
  let workerRestartingCleared = 0;
  {
    const rig = await startOwner("worker-restarting");
    try {
      rig.triggerAction();
      assert(await until(() => rig.events().some(e => e.role === "from" && e.ev === "hold-restart-preflight"), 15_000), "restarted worker held in preflight");
      const stDuring = await rig.status();
      const brDuring = await bridgeStatus(rig.paths, V1);
      workerRestartingObserved = stDuring?.generation?.state === "worker-restarting" && brDuring.result?.generation?.state === "worker-restarting" ? 1 : 0;
      rig.release();
      assert(await until(() => rig.events().some(e => e.role === "from" && e.ev === "activate" && e.attempt === 1), 15_000), "restarted worker re-activated");
      await delay(200);
      const stAfter = await rig.status();
      workerRestartingCleared = stAfter?.generation === undefined ? 1 : 0;
    } finally { await rig.close(); }
  }

  // Cells 10 & 11: off-Linux version mismatch (no generation) and off-Linux real host activation (rebuilt closed state only).
  const { mismatchNoGeneration, hostActRebuiltOnly, hostActRawLeaked } = await probeOffLinuxGenerationRuling();
  const attemptFailedExactOffLinux = hostActRebuiltOnly === 1 && hostActRawLeaked === 0
    && failNonLinux.result?.generation?.state === "attempt-failed"
    && failNonLinux.result?.generation?.waiting === ATTEMPT_FAILED_WAITING
    && nonLinuxRawLeaked === 0 ? 1 : 0;

  console.log(`ACTIVATION_BRIDGE preparingState=${preparingState} failedState=${failedState} bridgeDistinct=${bridgeDistinct} linuxRawLeaked=${linuxRawLeaked} nonLinuxRawLeaked=${nonLinuxRawLeaked}`);
  console.log(`ACTIVATION_CONDITIONS linuxPending=${linuxPending} nonLinuxPending=${nonLinuxPending} mismatchNotConfirmed=${mismatchNotConfirmed}`);
  console.log(`ACTIVATION_OWNER failedSwapState=${failedSwapState} failedClosedTerminal=${failedClosedTerminal} failedClosedBecameRetry=${failedClosedBecameRetry} clearedOnRevert=${clearedOnRevert} bareCloseNotRestarting=${bareCloseNotRestarting}`);
  console.log(`ACTIVATION_POSITIVE retryPendingArmed=${retryPendingArmed} retryClearedOnReplace=${retryClearedOnReplace} retryClearedOnPause=${retryClearedOnPause} retryClearedOnRevert=${retryClearedOnRevert} workerRestartingObserved=${workerRestartingObserved} workerRestartingCleared=${workerRestartingCleared}`);
  console.log(`ACTIVATION_OFF_LINUX mismatchNoGeneration=${mismatchNoGeneration} hostActRebuiltOnly=${hostActRebuiltOnly} hostActRawLeaked=${hostActRawLeaked}`);
  console.log(`ACTIVATION_WAITING attemptFailedExactLinux=${attemptFailedExactLinux} attemptFailedExactOffLinux=${attemptFailedExactOffLinux} otherStatesNoFailedPrefix=${otherStatesNoFailedPrefix}`);

  check("Linux bridge strips raw diagnostics from activation failed text", linuxRawLeaked === 0);
  check("Linux bridge keeps serviceActivationPending on agents-wait frame", linuxPending === 1);
  check("desktop bridge distinguishes preparing from attempt-failed with closed generation.state",
    preparingState === "preparing" && failedState === "attempt-failed" && bridgeDistinct === 1);
  check("non-Linux bridge strips raw diagnostics and preserves serviceActivationPending",
    nonLinuxRawLeaked === 0 && nonLinuxPending === 1);
  check("version mismatch without generation.state reports named not-confirmed state", mismatchNotConfirmed === 1);
  check("failed-closed recovery stays terminal attempt-failed and never becomes retry-pending",
    failedSwapState === "attempt-failed" && failedClosedTerminal === 1 && failedClosedBecameRetry === 0);
  check("reverted install clears stale failed state and bare disconnect does not claim worker-restarting",
    clearedOnRevert === 1 && bareCloseNotRestarting === 1);
  check("watchDaemonGeneration emits retry-pending only with live timer and clears on replace start, pause, and revert",
    retryPendingArmed === 1 && retryClearedOnReplace === 1 && retryClearedOnPause === 1 && retryClearedOnRevert === 1);
  check("restarted authoritative worker reconnect emits worker-restarting and clears on re-activation",
    workerRestartingObserved === 1 && workerRestartingCleared === 1);
  check("off-Linux version mismatch with no host generation emits no generation or not-confirmed",
    mismatchNoGeneration === 1);
  check("off-Linux real host activation rebuilds generation with closed state and approved sentence only",
    hostActRebuiltOnly === 1 && hostActRawLeaked === 0);
  check("attempt-failed emits exact waiting constant with zero raw host substrings on Linux and off Linux",
    attemptFailedExactLinux === 1 && attemptFailedExactOffLinux === 1);
  check("no other closed state waiting text starts with activation failed prefix",
    otherStatesNoFailedPrefix === 1);

  complete = true;
  console.log(`DAEMON ACTIVATION STATE SMOKE PASSED (${pass} checks)`);
} finally {
  await daemon?.close().catch(() => {});
  await nonLinuxDaemon?.close().catch(() => {});
  if (complete) rmSync(root, { recursive: true, force: true });
  else { process.exitCode = 1; console.error(`fixture retained: ${root}`); }
}
