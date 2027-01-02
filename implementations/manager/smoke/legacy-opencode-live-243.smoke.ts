/**
 * Live proof cell for pre-continuation OpenCode session recovery against the real pinned OpenCode 2.4.3 binary.
 *
 * Creates one real session in `.cotal/opencode/oc_live/opencode.db` using the real pinned binary, stops
 * the setup server by recorded positive pid only, drives `SessionRecovery.retainedSessionId` with
 * `{ exitProved: true, resolvedBinary }`, reads `sessions_counted=<n>` from the product's own log line,
 * and asserts exact session binding, exact session count (created=1, counted=1), byte-identical old DB,
 * copied store creation, every started setup pid ended, and zero surviving processes with cwd links
 * inside the scratch root. Emits counts and booleans only; never prints session ids.
 *
 * Usage: pnpm smoke:legacy-opencode-live-243:live
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { mintLifecycleUid, type LaunchSpec, type SecretStore } from "@cotal-ai/core";
import { seatStoreDir } from "@cotal-ai/core/seat-store";
import { DEFAULT_SEAT_CAP } from "@cotal-ai/workspace";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import type { ExecutionConnector } from "../src/execution-connector.js";
import type { ManagerResumeAgent } from "../src/manager.js";
import type { ManagerConfig } from "../src/manager-config.js";
import type { ManagerParts } from "../src/manager-parts.js";
import type { ManagerStartState } from "../src/manager-start-state.js";
import { SessionRecovery, type SessionRecoveryDeps } from "../src/session-recovery.js";

const OPENCODE_BIN = process.env.COTAL_OPENCODE_LIVE_BIN?.trim() || "/var/tmp/core-oc243/bin/opencode";
const LISTENING_RE = /(?:opencode )?server listening on (http:\/\/127\.0\.0\.1:(\d+))/;
const PROBE_COUNT_RE = /\blegacy opencode probe: sessions_counted=(\d+)\b/;
const PROBE_CFG = JSON.stringify({ plugin: [], mcp: {}, provider: {}, autoupdate: false });

let passed = 0;
let failed = 0;

function record(name: string, ok: boolean, detail: string): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} (${detail})`);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

function countCwdUnder(dir: string): number {
  const prefix = resolve(dir);
  let count = 0;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const raw = readlinkSync(`/proc/${name}/cwd`);
      const cleaned = raw.endsWith(" (deleted)") ? raw.slice(0, -" (deleted)".length) : raw;
      const target = resolve(cleaned);
      if (target === prefix || target.startsWith(prefix + sep)) count++;
    } catch { /* exited or unreadable */ }
  }
  return count;
}

async function stopSetupServerByPid(child: ChildProcess, pid: number, endedPids: number[]): Promise<void> {
  if (child.exitCode === null && isPidAlive(pid)) {
    try { process.kill(pid, "SIGTERM"); } catch { /* already exited */ }
    await new Promise<void>((done) => {
      if (child.exitCode !== null) { done(); return; }
      const t = setTimeout(done, 3_000);
      child.once("exit", () => { clearTimeout(t); done(); });
    });
  }
  if (isPidAlive(pid)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* already exited */ }
    const deadline = Date.now() + 2_000;
    while (Date.now() < deadline && isPidAlive(pid)) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  if (!isPidAlive(pid)) endedPids.push(pid);
}

async function seedOneRealSession(
  bin: string,
  dbPath: string,
  seatCwd: string,
  setupDir: string,
  startedPids: number[],
  endedPids: number[],
): Promise<string> {
  const dirs = ["home", "cfg", "data", "state", "cache", "cwd"].map((d) => {
    const p = join(setupDir, d);
    mkdirSync(p, { recursive: true, mode: 0o700 });
    return p;
  }) as [string, string, string, string, string, string];
  const password = randomBytes(24).toString("hex");
  const auth = `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`;
  const child = spawn(bin, ["serve", "--hostname", "127.0.0.1", "--port", "0"], {
    cwd: dirs[5],
    env: {
      ...(process.env.PATH !== undefined ? { PATH: process.env.PATH } : {}),
      HOME: dirs[0],
      TMPDIR: setupDir,
      XDG_CONFIG_HOME: dirs[1],
      XDG_DATA_HOME: dirs[2],
      XDG_STATE_HOME: dirs[3],
      XDG_CACHE_HOME: dirs[4],
      OPENCODE_DB: dbPath,
      OPENCODE_SERVER_USERNAME: "opencode",
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: PROBE_CFG,
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
    },
    stdio: ["ignore", "pipe", "ignore"],
    windowsHide: true,
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("setup-serve-no-pid");
  startedPids.push(pid);
  try {
    const baseUrl = await new Promise<string>((res, rej) => {
      let buf = "";
      const timer = setTimeout(() => rej(new Error("setup-serve-timeout")), 20_000);
      child.once("exit", () => { clearTimeout(timer); rej(new Error("setup-serve-exited")); });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        buf = (buf + chunk).slice(-8192);
        const m = LISTENING_RE.exec(buf);
        if (m) { clearTimeout(timer); res(m[1]!); }
      });
    });
    const created = await fetch(`${baseUrl}/api/session?directory=${encodeURIComponent(seatCwd)}`, {
      method: "POST",
      headers: {
        authorization: auth,
        "content-type": "application/json",
        accept: "application/json",
        "x-opencode-directory": seatCwd,
      },
      body: JSON.stringify({ title: "live-243-cell", location: { directory: seatCwd } }),
    });
    if (!created.ok) throw new Error(`setup-create-http-${created.status}`);
    const body = (await created.json()) as { id?: unknown; data?: { id?: unknown } };
    const id = typeof body.id === "string" ? body.id : typeof body.data?.id === "string" ? body.data.id : "";
    if (!id.startsWith("ses")) throw new Error("setup-create-missing-id");
    return id;
  } finally {
    await stopSetupServerByPid(child, pid, endedPids);
  }
}

function binAvailable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true; } catch { return false; }
}

if (process.platform !== "linux") skipSuite("non-linux-platform");
if (!binAvailable(OPENCODE_BIN)) skipSuite("opencode-243-binary-absent");

const root = mkdtempSync(join(tmpdir(), "cotal-oc243-live-"));
try {
  const ws = join(root, "ws");
  const cwd = join(ws, "work");
  const setupDir = join(root, "setup");
  const oldDir = join(ws, ".cotal", "opencode", "oc_live");
  for (const dir of [cwd, setupDir, oldDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const dbPath = join(oldDir, "opencode.db");
  const startedPids: number[] = [];
  const endedPids: number[] = [];
  const created = 1;
  const expectedId = await seedOneRealSession(OPENCODE_BIN, dbPath, cwd, setupDir, startedPids, endedPids);
  const beforeHashes: Record<string, string> = {};
  for (const name of ["opencode.db", "opencode.db-wal", "opencode.db-shm"]) {
    const p = join(oldDir, name);
    if (!existsSync(p)) continue;
    chmodSync(p, 0o600);
    beforeHashes[name] = sha256(p);
  }

  const uid = mintLifecycleUid();
  const entry: ManagerResumeAgent = {
    space: "live_oc243",
    name: "oc_live",
    identity: { mode: "open", id: "oc_live", lifecycleUid: uid },
    launch: {
      connector: "opencode",
      runtime: "pty",
      cwd,
      source: { kind: "persona", ref: "oc_live", configPath: join(cwd, ".cotal", "agents", "oc_live.md"), configSha256: "0".repeat(64) },
      allowSubscribe: ["general"],
      events: false,
    },
    dependencies: [],
    spawner: "operator",
    startedAt: new Date(Date.now() - 60_000).toISOString(),
  };
  const connector: ExecutionConnector = {
    kind: "connector",
    name: "opencode",
    supportsSessionContinuation: true,
    buildLaunch(): LaunchSpec { throw new Error("buildLaunch must not run"); },
  };
  const config: ManagerConfig = {
    space: "live_oc243",
    servers: undefined,
    name: "mgr",
    workspaceRoot: ws,
    eventsRequired: false,
    eventPayloadsWithheld: false,
    maxAgents: 4,
    maxSessions: 4,
    seatCap: DEFAULT_SEAT_CAP,
    secrets: {} as SecretStore,
    expectedConnectorGeneration: "0.206.0",
    execution: "runtime",
    pooled: false,
    managerLifecycleUid: mintLifecycleUid(),
    startedAtMs: Date.now() - 60_000,
    shutdownReadiness: new AbortController(),
    preserveStopTimeoutMs: 5_000,
    sleepMaxDurationMs: 60_000,
    readinessTimeoutMs: 5_000,
    staticReconcileRetryDelaysMs: [],
    goalAcceptanceRetentionMs: 5_000,
  };
  const recovery = new SessionRecovery(config, {} as SessionRecoveryDeps, { userMode: false, managerInstanceId: "mgr_live" } as ManagerStartState, {} as Pick<ManagerParts, "connectorInventory" | "harnessResolution" | "seatStop">);

  const probeLogs: string[] = [];
  const origError = console.error;
  console.error = (...args: unknown[]) => {
    probeLogs.push(args.map((a) => String(a)).join(" "));
  };
  let result: Awaited<ReturnType<SessionRecovery["retainedSessionId"]>>;
  try {
    result = await recovery.retainedSessionId(entry, connector, { exitProved: true, resolvedBinary: OPENCODE_BIN });
  } finally {
    console.error = origError;
  }
  const countLine = probeLogs.find((line) => PROBE_COUNT_RE.test(line));
  const countMatch = countLine ? PROBE_COUNT_RE.exec(countLine) : null;
  const counted = countMatch ? Number(countMatch[1]) : -1;
  const matched = result.kind === "bound" && result.sessionId === expectedId;
  const countMatched = counted === created;
  const oldIntact = Object.entries(beforeHashes).every(([f, h]) => existsSync(join(oldDir, f)) && sha256(join(oldDir, f)) === h);
  const destDbExists = existsSync(join(seatStoreDir(ws, uid), "opencode.db"));
  const pidsEnded = startedPids.length > 0 && endedPids.length === startedPids.length;
  await new Promise((r) => setTimeout(r, 150));
  const survivors = countCwdUnder(root);
  const ok = matched && countMatched && oldIntact && destDbExists && pidsEnded && survivors === 0;
  record(
    "opencode-pre-0193-live-243-probe",
    ok,
    `kind=${result.kind} cause=${result.kind === "no-binding" ? result.cause : "none"} created=${created} counted=${counted} matched=${matched} oldIntact=${oldIntact} destDbExists=${destDbExists} startedPids=${startedPids.length} endedPids=${endedPids.length} survivors=${survivors}`,
  );
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}

emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
