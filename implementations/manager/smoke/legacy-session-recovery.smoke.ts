/**
 * Pre-continuation legacy seat session recovery, including Jcode's private-home launch.
 *
 * Drives the real `SessionRecovery.retainedSessionId` entry point directly.
 * Never prints or logs any `sessionId`; emits only fixed cell labels, booleans, counts, and closed
 * outcome/cause words. Cell 8b uses a loopback stand-in HTTP server to prove filter logic only;
 * real OpenCode session counting against a real copied `opencode.db` is proved in `cell0`.
 *
 * Usage: tsx implementations/manager/smoke/legacy-session-recovery.smoke.ts
 */
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { DEV_OWNER, mintLifecycleUid, principalKey, type LaunchSpec, type SecretStore } from "@cotal-ai/core";
import { namedSeatHomeDir, seatStoreDir } from "@cotal-ai/core/seat-store";
import { DEFAULT_SEAT_CAP } from "@cotal-ai/workspace";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import type { ExecutionConnector } from "../src/execution-connector.js";
import { recoverLegacyClaudeSession } from "../src/legacy-claude-recovery.js";
import type { ManagerResumeAgent } from "../src/manager.js";
import type { ManagerConfig } from "../src/manager-config.js";
import type { ManagerParts } from "../src/manager-parts.js";
import type { ManagerStartState } from "../src/manager-start-state.js";
import { SessionRecovery, type SessionRecoveryDeps } from "../src/session-recovery.js";

const SPACE = "legacy_rec";
const STARTED_AT_MS = Date.parse("2026-08-19T10:00:00.000Z");
const AFTER_START_SEC = Math.floor((STARTED_AT_MS + 60_000) / 1000);
const BEFORE_START_SEC = Math.floor((STARTED_AT_MS - 60_000) / 1000);
const ROLLOUT_CAP_EXCESS = 1100;

type NoBindingCause = "none-found" | "more-than-one" | "check-failed";

type LegacyRecoveryResult =
  | { kind: "bound"; sessionId: string }
  | { kind: "no-binding"; cause: NoBindingCause; disposition?: "held" };

interface LegacyRecoveryContext {
  readonly exitProved: boolean;
  readonly resolvedBinary?: string;
}

type RetainedCall = (
  entry: ManagerResumeAgent,
  connector: ExecutionConnector,
  context?: LegacyRecoveryContext,
) => Promise<unknown> | unknown;

interface InvocationOutcome {
  shape: "bound" | "no-binding" | "not-applicable" | "threw-untyped" | "returned-undefined" | "returned-string" | "returned-other";
  cause?: string;
  disposition?: string;
  matchedExpected?: boolean;
}

let passed = 0;
let failed = 0;

function record(name: string, ok: boolean, detail: string): void {
  if (ok) passed++;
  else failed++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name} (${detail})`);
}

function noteNotReached(name: string, reason: string): void {
  console.log(`NOT REACHED ${name} (${reason})`);
}

function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function hashPart(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function codexSeatHome(workspaceRoot: string, space: string, name: string): string {
  return namedSeatHomeDir(workspaceRoot, "codex", space, name);
}

function makeConnector(name: "codex" | "opencode" | "claude" | "jcode"): ExecutionConnector {
  return {
    kind: "connector",
    name,
    supportsSessionContinuation: true,
    buildLaunch(): LaunchSpec {
      throw new Error(`buildLaunch must not run in ${name} recovery cell`);
    },
  };
}

function makeRecovery(workspaceRoot: string): SessionRecovery {
  const config: ManagerConfig = {
    space: SPACE,
    servers: undefined,
    name: "mgr",
    workspaceRoot,
    eventsRequired: false,
    eventPayloadsWithheld: false,
    maxAgents: 8,
    maxSessions: 8,
    seatCap: DEFAULT_SEAT_CAP,
    secrets: {} as SecretStore,
    expectedConnectorGeneration: "0.206.0",
    execution: "runtime",
    pooled: false,
    managerLifecycleUid: mintLifecycleUid(),
    startedAtMs: STARTED_AT_MS,
    shutdownReadiness: new AbortController(),
    preserveStopTimeoutMs: 5_000,
    sleepMaxDurationMs: 60_000,
    readinessTimeoutMs: 5_000,
    staticReconcileRetryDelaysMs: [],
    goalAcceptanceRetentionMs: 5_000,
  };
  const deps = {} as SessionRecoveryDeps;
  const state: ManagerStartState = { userMode: false, managerInstanceId: "mgr_1" };
  const parts = {} as Pick<ManagerParts, "connectorInventory" | "harnessResolution" | "seatStop">;
  return new SessionRecovery(config, deps, state, parts);
}

function makeEntry(opts: {
  connector: "codex" | "opencode" | "claude" | "jcode";
  name: string;
  cwd: string;
  lifecycleUid?: string;
  events?: boolean;
  startedAt?: string;
}): ManagerResumeAgent {
  const lifecycleUid = opts.lifecycleUid ?? mintLifecycleUid();
  return {
    space: SPACE,
    name: opts.name,
    identity: { mode: "open", id: opts.name, lifecycleUid },
    launch: {
      connector: opts.connector,
      runtime: "pty",
      cwd: opts.cwd,
      source: { kind: "persona", ref: opts.name, configPath: join(opts.cwd, ".cotal", "agents", `${opts.name}.md`), configSha256: "0".repeat(64) },
      allowSubscribe: ["general"],
      events: opts.events ?? true,
    },
    dependencies: [],
    spawner: "operator",
    startedAt: opts.startedAt ?? new Date(STARTED_AT_MS).toISOString(),
  };
}

function isLegacyResult(value: unknown): value is LegacyRecoveryResult {
  if (!value || typeof value !== "object") return false;
  const v = value as { kind?: unknown; sessionId?: unknown; cause?: unknown };
  if (v.kind === "bound" && typeof v.sessionId === "string" && v.sessionId.length > 0) return true;
  if (v.kind === "no-binding" && (v.cause === "none-found" || v.cause === "more-than-one" || v.cause === "check-failed")) return true;
  return false;
}

async function invokeRetained(
  recovery: SessionRecovery,
  entry: ManagerResumeAgent,
  connector: ExecutionConnector,
  expectedSessionId?: string,
  context?: LegacyRecoveryContext,
): Promise<InvocationOutcome> {
  try {
    const fn = recovery.retainedSessionId as unknown as RetainedCall;
    const raw = await fn.call(recovery, entry, connector, context);
    if (raw === undefined) return { shape: "returned-undefined" };
    if (typeof raw === "string") return { shape: "returned-string", matchedExpected: expectedSessionId !== undefined && raw === expectedSessionId };
    if (isLegacyResult(raw)) {
      if (raw.kind === "bound") {
        return { shape: "bound", matchedExpected: expectedSessionId !== undefined && raw.sessionId === expectedSessionId };
      }
      return { shape: "no-binding", cause: raw.cause, disposition: raw.disposition ?? "none" };
    }
    if (raw && typeof raw === "object" && (raw as { kind?: unknown }).kind === "not-applicable") {
      return { shape: "not-applicable" };
    }
    return { shape: "returned-other" };
  } catch {
    return { shape: "threw-untyped" };
  }
}

function isCause(outcome: InvocationOutcome, cause: NoBindingCause, disposition?: "held"): boolean {
  if (outcome.shape !== "no-binding" || outcome.cause !== cause) return false;
  if (disposition !== undefined && outcome.disposition !== disposition) return false;
  return true;
}

function makeWorkspace(root: string, label: string): { ws: string; cwd: string } {
  const ws = join(root, label);
  const cwd = join(ws, "work");
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  return { ws, cwd };
}

function plantRollout(opts: {
  codexHome: string;
  relDir: string;
  fileName: string;
  payloadId: string;
  payloadCwd: string;
  mtimeSec?: number;
  mode?: number;
  dirMode?: number;
  homeMode?: number;
}): string {
  mkdirSync(opts.codexHome, { recursive: true, mode: 0o755 });
  chmodSync(opts.codexHome, opts.homeMode ?? 0o755);
  const dir = join(opts.codexHome, "sessions", opts.relDir);
  mkdirSync(dir, { recursive: true, mode: 0o755 });
  if (opts.dirMode !== undefined) chmodSync(dir, opts.dirMode);
  const filePath = join(dir, opts.fileName);
  const line = JSON.stringify({ type: "session_meta", payload: { id: opts.payloadId, cwd: opts.payloadCwd } }) + "\n";
  writeFileSync(filePath, line, { mode: opts.mode ?? 0o644 });
  chmodSync(filePath, opts.mode ?? 0o644);
  const ts = opts.mtimeSec ?? AFTER_START_SEC;
  utimesSync(filePath, ts, ts);
  return filePath;
}

function plantWal(opts: {
  ws: string;
  space: string;
  principal: string;
  threadId: string;
  storedSpace?: string;
  storedPrincipal?: string;
  storedThreadId?: string;
  mtimeSec?: number;
  mode?: number;
}): string {
  const dir = join(opts.ws, ".cotal", "events", hashPart(opts.space), hashPart(opts.principal), hashPart(opts.threadId));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const walPath = join(dir, "wal.json");
  const doc = {
    v: 4,
    gen: 1,
    space: opts.storedSpace ?? opts.space,
    epoch: "epoch_1",
    threadId: opts.storedThreadId ?? opts.threadId,
    principal: opts.storedPrincipal ?? opts.principal,
    frontier: { seq: 1, lastSubjectSeq: 1 },
    brackets: { text: [], reasoning: [], tools: [] },
    pending: null,
  };
  writeFileSync(walPath, JSON.stringify(doc) + "\n", { mode: opts.mode ?? 0o600 });
  chmodSync(walPath, opts.mode ?? 0o600);
  const ts = opts.mtimeSec ?? AFTER_START_SEC;
  utimesSync(walPath, ts, ts);
  return walPath;
}

function plantOldOpenCodeDb(ws: string, name: string, mode = 0o600): { dir: string; hashes: Record<string, string> } {
  const dir = join(ws, ".cotal", "opencode", name);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const payloads: Record<string, string> = {
    "opencode.db": `SQLite format 3\0raw-fixture-db-${name}`,
    "opencode.db-wal": `raw-fixture-wal-${name}`,
    "opencode.db-shm": `raw-fixture-shm-${name}`,
  };
  const hashes: Record<string, string> = {};
  for (const [file, content] of Object.entries(payloads)) {
    const p = join(dir, file);
    writeFileSync(p, content, { mode });
    chmodSync(p, mode);
    hashes[file] = sha256File(p);
  }
  return { dir, hashes };
}

function hashesMatch(dir: string, expected: Record<string, string>): boolean {
  for (const [file, hash] of Object.entries(expected)) {
    const p = join(dir, file);
    if (!existsSync(p) || sha256File(p) !== hash) return false;
  }
  return true;
}

async function withScrubbedEnv<T>(extra: Record<string, string>, fn: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  const kept: Record<string, string> = {};
  for (const key of ["PATH", "HOME", "TMPDIR"] as const) {
    if (saved[key] !== undefined) kept[key] = saved[key]!;
  }
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, kept, extra);
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, saved);
  }
}

async function withStandinOpencodeBin<T>(
  dir: string,
  expectedDbPath: string,
  sessions: Array<{ id: string; directory: string; parentID?: string; time?: { archived?: number } }>,
  fn: (binPath: string) => Promise<T>,
  extra?: { envCountsPath?: string; expectedXdgRoot?: string; envExtra?: Record<string, string> },
): Promise<T> {
  const binPath = join(dir, `standin-opencode-${randomUUID().slice(0, 8)}.mjs`);
  const script = [
    `#!${process.execPath}`,
    `import { writeFileSync } from "node:fs";`,
    `import { createServer } from "node:http";`,
    `import { resolve, sep } from "node:path";`,
    `const idx = process.argv.indexOf("--port");`,
    `const port = idx >= 0 ? Number(process.argv[idx + 1]) : 0;`,
    `const expectedDb = ${JSON.stringify(expectedDbPath)};`,
    `const payload = ${JSON.stringify(sessions)};`,
    `const envCountsPath = ${JSON.stringify(extra?.envCountsPath ?? null)};`,
    `const expectedXdgRoot = ${JSON.stringify(extra?.expectedXdgRoot ?? null)};`,
    `if (envCountsPath) {`,
    `  const keys = Object.keys(process.env);`,
    `  const cotalKeyCount = keys.filter((k) => k.startsWith("COTAL_")).length;`,
    `  const natsKeyCount = keys.filter((k) => k.startsWith("NATS_")).length;`,
    `  const xdgKeys = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_CACHE_HOME"];`,
    `  const rootPrefix = expectedXdgRoot ? resolve(expectedXdgRoot) + sep : "";`,
    `  const xdgIsolated = Boolean(rootPrefix) && xdgKeys.every((k) => typeof process.env[k] === "string" && resolve(process.env[k]).startsWith(rootPrefix));`,
    `  let configPinned = false;`,
    `  try {`,
    `    const cfg = JSON.parse(process.env.OPENCODE_CONFIG_CONTENT ?? "");`,
    `    configPinned = Array.isArray(cfg.plugin) && cfg.plugin.length === 0 && cfg.mcp && typeof cfg.mcp === "object" && Object.keys(cfg.mcp).length === 0 && cfg.provider && typeof cfg.provider === "object" && Object.keys(cfg.provider).length === 0;`,
    `  } catch { configPinned = false; }`,
    `  writeFileSync(envCountsPath, JSON.stringify({ cotalKeyCount, natsKeyCount, xdgIsolated, configPinned }));`,
    `}`,
    `const user = process.env.OPENCODE_SERVER_USERNAME ?? "";`,
    `const pass = process.env.OPENCODE_SERVER_PASSWORD ?? "";`,
    `const wantAuth = "Basic " + Buffer.from(user + ":" + pass).toString("base64");`,
    `const srv = createServer((req, res) => {`,
    `  if (process.env.OPENCODE_DB !== expectedDb) { res.writeHead(500); res.end(); return; }`,
    `  if (req.headers.authorization !== wantAuth) { res.writeHead(401); res.end(); return; }`,
    `  const url = new URL(req.url ?? "/", "http://127.0.0.1");`,
    `  if (req.method === "GET" && url.pathname === "/session") {`,
    `    res.writeHead(200, { "content-type": "application/json" });`,
    `    res.end(JSON.stringify(payload));`,
    `    return;`,
    `  }`,
    `  res.writeHead(404); res.end();`,
    `});`,
    `process.on("SIGTERM", () => srv.close(() => process.exit(0)));`,
    `srv.listen(port, "127.0.0.1", () => {`,
    `  const a = srv.address();`,
    `  const boundPort = typeof a === "object" && a ? a.port : port;`,
    `  console.log("opencode server listening on http://127.0.0.1:" + boundPort);`,
    `});`,
  ].join("\n") + "\n";
  writeFileSync(binPath, script, { mode: 0o700 });
  chmodSync(binPath, 0o700);
  return withScrubbedEnv({ COTAL_OPENCODE_BIN: binPath, ...(extra?.envExtra ?? {}) }, () => fn(binPath));
}

const cjsRequire = createRequire(import.meta.url);
const SYNC_FS_PROBES = ["openSync", "statSync", "lstatSync", "readdirSync", "readFileSync", "accessSync", "existsSync", "opendirSync"] as const;
const PROMISE_FS_PROBES = ["open", "stat", "lstat", "readdir", "readFile", "access", "opendir"] as const;

async function withObservedClaudeHome<T>(
  scratchHome: string,
  fn: () => Promise<T>,
): Promise<{ result: T; claudeAccesses: number }> {
  const forbiddenRoot = resolve(join(scratchHome, ".claude"));
  const fsMod = cjsRequire("node:fs") as Record<string, (...args: unknown[]) => unknown>;
  const fspMod = cjsRequire("node:fs/promises") as Record<string, (...args: unknown[]) => unknown>;
  const origSync = new Map<string, (...args: unknown[]) => unknown>();
  const origProm = new Map<string, (...args: unknown[]) => unknown>();
  const prevHome = process.env.HOME;
  let claudeAccesses = 0;

  const inspectPath = (firstArg: unknown): void => {
    if (typeof firstArg !== "string" && !(firstArg instanceof URL)) return;
    const text = firstArg instanceof URL ? firstArg.pathname : firstArg;
    const normalized = resolve(text);
    if (normalized === forbiddenRoot || normalized.startsWith(forbiddenRoot + sep)) claudeAccesses++;
  };

  for (const key of SYNC_FS_PROBES) {
    const original = fsMod[key];
    origSync.set(key, original);
    fsMod[key] = (...args: unknown[]) => {
      inspectPath(args[0]);
      return original.apply(fsMod, args);
    };
  }
  for (const key of PROMISE_FS_PROBES) {
    const original = fspMod[key];
    origProm.set(key, original);
    fspMod[key] = (...args: unknown[]) => {
      inspectPath(args[0]);
      return original.apply(fspMod, args);
    };
  }
  syncBuiltinESMExports();
  process.env.HOME = scratchHome;
  try {
    const result = await fn();
    return { result, claudeAccesses };
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    for (const [key, original] of origSync) fsMod[key] = original;
    for (const [key, original] of origProm) fspMod[key] = original;
    syncBuiltinESMExports();
  }
}

async function runCell1(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell1");
  const entry = makeEntry({ connector: "codex", name: "alpha", cwd });
  const uuid = randomUUID();
  const home = codexSeatHome(ws, SPACE, entry.name);
  plantRollout({ codexHome: home, relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-01-00-${uuid}.jsonl`, payloadId: uuid, payloadCwd: cwd });
  const out = await invokeRetained(makeRecovery(ws), entry, makeConnector("codex"), uuid);
  record("codex-pre-0193-single-rollout-resumes-same-thread", out.shape === "bound" && out.matchedExpected === true, `shape=${out.shape} matched=${String(out.matchedExpected ?? false)}`);
}

async function runCell2(root: string): Promise<void> {
  const connector = makeConnector("codex");
  const { ws: ws0, cwd: cwd0 } = makeWorkspace(root, "cell2-zero");
  const entry0 = makeEntry({ connector: "codex", name: "zero", cwd: cwd0 });
  const home0 = codexSeatHome(ws0, SPACE, entry0.name);
  mkdirSync(join(home0, "sessions"), { recursive: true, mode: 0o700 });
  chmodSync(home0, 0o700);
  const out0 = await invokeRetained(makeRecovery(ws0), entry0, connector);

  const { ws: ws2, cwd: cwd2 } = makeWorkspace(root, "cell2-two");
  const entry2 = makeEntry({ connector: "codex", name: "two", cwd: cwd2 });
  const home2 = codexSeatHome(ws2, SPACE, entry2.name);
  const u1 = randomUUID();
  const u2 = randomUUID();
  plantRollout({ codexHome: home2, relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-01-00-${u1}.jsonl`, payloadId: u1, payloadCwd: cwd2 });
  plantRollout({ codexHome: home2, relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-02-00-${u2}.jsonl`, payloadId: u2, payloadCwd: cwd2 });
  const out2 = await invokeRetained(makeRecovery(ws2), entry2, connector);

  const ok = isCause(out0, "none-found") && isCause(out2, "more-than-one");
  record("codex-pre-0193-zero-or-ambiguous-rollouts-typed-cause", ok, `zero=${out0.shape}:${out0.cause ?? "none"} two=${out2.shape}:${out2.cause ?? "none"}`);
}

async function runCell3(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell3");
  const entry = makeEntry({ connector: "codex", name: "clock", cwd });
  const home = codexSeatHome(ws, SPACE, entry.name);
  const uuid = randomUUID();
  plantRollout({ codexHome: home, relDir: "2026/08/19", fileName: `rollout-2026-08-19T09-59-00-${uuid}.jsonl`, payloadId: uuid, payloadCwd: cwd, mtimeSec: BEFORE_START_SEC });
  writeFileSync(join(home, "started-at.json"), JSON.stringify({ startedAt: "2020-01-01T00:00:00.000Z" }), { mode: 0o600 });
  const out = await invokeRetained(makeRecovery(ws), entry, makeConnector("codex"));
  record("codex-pre-0193-started-at-from-manager-record-only", isCause(out, "none-found"), `shape=${out.shape} cause=${out.cause ?? "none"}`);
}

async function runCell4(root: string): Promise<void> {
  const connector = makeConnector("codex");
  const { ws: wsDeep, cwd: cwdDeep } = makeWorkspace(root, "cell4-depth");
  const entryDeep = makeEntry({ connector: "codex", name: "deep", cwd: cwdDeep });
  const uDeep = randomUUID();
  plantRollout({ codexHome: codexSeatHome(wsDeep, SPACE, entryDeep.name), relDir: "2026/08/19/extra", fileName: `rollout-2026-08-19T10-01-00-${uDeep}.jsonl`, payloadId: uDeep, payloadCwd: cwdDeep });
  const outDeep = await invokeRetained(makeRecovery(wsDeep), entryDeep, connector);

  const { ws: wsCap, cwd: cwdCap } = makeWorkspace(root, "cell4-cap");
  const entryCap = makeEntry({ connector: "codex", name: "cap", cwd: cwdCap });
  const homeCap = codexSeatHome(wsCap, SPACE, entryCap.name);
  const capDir = join(homeCap, "sessions", "2026", "08", "19");
  mkdirSync(capDir, { recursive: true, mode: 0o700 });
  chmodSync(homeCap, 0o700);
  for (let i = 0; i < ROLLOUT_CAP_EXCESS; i++) {
    writeFileSync(join(capDir, `entry-${String(i).padStart(4, "0")}.txt`), "", { mode: 0o600 });
  }
  const outCap = await invokeRetained(makeRecovery(wsCap), entryCap, connector);

  const ok = isCause(outDeep, "check-failed") && isCause(outCap, "check-failed");
  record("codex-pre-0193-bounded-walk-refuses-depth-and-entry-cap", ok, `depth=${outDeep.shape}:${outDeep.cause ?? "none"} cap=${outCap.shape}:${outCap.cause ?? "none"}`);
}

async function runCell5(root: string): Promise<void> {
  const connector = makeConnector("codex");
  const cases: InvocationOutcome[] = [];

  const { ws: wsSym, cwd: cwdSym } = makeWorkspace(root, "cell5-sym");
  const eSym = makeEntry({ connector: "codex", name: "sym", cwd: cwdSym });
  const hSym = codexSeatHome(wsSym, SPACE, eSym.name);
  mkdirSync(hSym, { recursive: true, mode: 0o700 });
  chmodSync(hSym, 0o700);
  const targetDir = join(wsSym, "outside-sessions");
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  symlinkSync(targetDir, join(hSym, "sessions"));
  cases.push(await invokeRetained(makeRecovery(wsSym), eSym, connector));

  const { ws: wsMode, cwd: cwdMode } = makeWorkspace(root, "cell5-mode");
  const eMode = makeEntry({ connector: "codex", name: "mode", cwd: cwdMode });
  const uMode = randomUUID();
  plantRollout({ codexHome: codexSeatHome(wsMode, SPACE, eMode.name), relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-01-00-${uMode}.jsonl`, payloadId: uMode, payloadCwd: cwdMode, mode: 0o664 });
  cases.push(await invokeRetained(makeRecovery(wsMode), eMode, connector));

  const { ws: wsDirMode, cwd: cwdDirMode } = makeWorkspace(root, "cell5-dirmode");
  const eDirMode = makeEntry({ connector: "codex", name: "dirmode", cwd: cwdDirMode });
  const uDirMode = randomUUID();
  plantRollout({ codexHome: codexSeatHome(wsDirMode, SPACE, eDirMode.name), relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-01-00-${uDirMode}.jsonl`, payloadId: uDirMode, payloadCwd: cwdDirMode, dirMode: 0o775 });
  cases.push(await invokeRetained(makeRecovery(wsDirMode), eDirMode, connector));

  const { ws: wsParentMode, cwd: cwdParentMode } = makeWorkspace(root, "cell5-parentmode");
  const eParentMode = makeEntry({ connector: "codex", name: "parentmode", cwd: cwdParentMode });
  const uParentMode = randomUUID();
  plantRollout({ codexHome: codexSeatHome(wsParentMode, SPACE, eParentMode.name), relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-01-00-${uParentMode}.jsonl`, payloadId: uParentMode, payloadCwd: cwdParentMode });
  chmodSync(join(wsParentMode, ".cotal", "codex"), 0o775);
  cases.push(await invokeRetained(makeRecovery(wsParentMode), eParentMode, connector));

  const { ws: wsCwd, cwd: cwdCwd } = makeWorkspace(root, "cell5-cwd");
  const eCwd = makeEntry({ connector: "codex", name: "cwd", cwd: cwdCwd });
  const uCwd = randomUUID();
  plantRollout({ codexHome: codexSeatHome(wsCwd, SPACE, eCwd.name), relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-01-00-${uCwd}.jsonl`, payloadId: uCwd, payloadCwd: join(wsCwd, "other") });
  cases.push(await invokeRetained(makeRecovery(wsCwd), eCwd, connector));

  const { ws: wsMis, cwd: cwdMis } = makeWorkspace(root, "cell5-mismatch");
  const eMis = makeEntry({ connector: "codex", name: "mis", cwd: cwdMis });
  const uFile = randomUUID();
  plantRollout({ codexHome: codexSeatHome(wsMis, SPACE, eMis.name), relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-01-00-${uFile}.jsonl`, payloadId: `${randomUUID()}\n`, payloadCwd: cwdMis });
  cases.push(await invokeRetained(makeRecovery(wsMis), eMis, connector));

  let foreignLabel = "not-reached-non-root";
  let foreignOk = true;
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    const { ws: wsUid, cwd: cwdUid } = makeWorkspace(root, "cell5-uid");
    const eUid = makeEntry({ connector: "codex", name: "uid", cwd: cwdUid });
    const uUid = randomUUID();
    const uidFile = plantRollout({ codexHome: codexSeatHome(wsUid, SPACE, eUid.name), relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-01-00-${uUid}.jsonl`, payloadId: uUid, payloadCwd: cwdUid });
    chownSync(uidFile, 65534, 65534);
    const outUid = await invokeRetained(makeRecovery(wsUid), eUid, connector);
    foreignOk = isCause(outUid, "check-failed");
    foreignLabel = `checked:${outUid.shape}:${outUid.cause ?? "none"}`;
  } else {
    noteNotReached("codex-pre-0193-foreign-owned-uid", "non-root-cannot-chown-foreign-uid");
  }

  const matched = cases.filter((c) => isCause(c, "check-failed")).length;
  record("codex-pre-0193-symlink-mode-and-filename-mismatch-typed-cause", matched === 6 && foreignOk, `matched=${matched}/6 foreignUid=${foreignLabel} shapes=${cases.map((c) => `${c.shape}:${c.cause ?? "none"}`).join(",")}`);
}

async function runCell5b(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell5b-platform");
  const entry = makeEntry({ connector: "codex", name: "winplat", cwd });
  const uuid = randomUUID();
  plantRollout({ codexHome: codexSeatHome(ws, SPACE, entry.name), relDir: "2026/08/19", fileName: `rollout-2026-08-19T10-01-00-${uuid}.jsonl`, payloadId: uuid, payloadCwd: cwd });
  const origPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { value: "win32", configurable: true });
  let out: InvocationOutcome;
  try {
    out = await invokeRetained(makeRecovery(ws), entry, makeConnector("codex"), uuid);
  } finally {
    if (origPlatform) Object.defineProperty(process, "platform", origPlatform);
  }
  record("codex-pre-0193-unsupported-platform-fails-closed", isCause(out, "check-failed"), `shape=${out.shape} cause=${out.cause ?? "none"}`);
}

async function runCell6a(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell6a");
  const entry = makeEntry({ connector: "opencode", name: "oc_copy", cwd });
  const { dir: oldDir, hashes } = plantOldOpenCodeDb(ws, entry.name);
  const sesId = `ses_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  plantWal({ ws, space: SPACE, principal: principalKey(DEV_OWNER, entry.name).key, threadId: sesId });
  const out = await invokeRetained(makeRecovery(ws), entry, makeConnector("opencode"), sesId, { exitProved: true });
  const destDir = seatStoreDir(ws, entry.identity.lifecycleUid);
  const destMatches = existsSync(destDir) && hashesMatch(destDir, hashes);
  const oldIntact = hashesMatch(oldDir, hashes);
  const ok = out.shape === "bound" && out.matchedExpected === true && destMatches && oldIntact;
  record("opencode-pre-0193-raw-copy-leaves-old-db-byte-identical", ok, `shape=${out.shape} destMatches=${destMatches} oldIntact=${oldIntact}`);
}

async function runCell6b(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell6b");
  const entry = makeEntry({ connector: "opencode", name: "oc_unproved", cwd });
  const { dir: oldDir, hashes } = plantOldOpenCodeDb(ws, entry.name);
  const out = await invokeRetained(makeRecovery(ws), entry, makeConnector("opencode"), undefined, { exitProved: false });
  const destAbsent = !existsSync(seatStoreDir(ws, entry.identity.lifecycleUid));
  const oldIntact = hashesMatch(oldDir, hashes);
  const ok = isCause(out, "check-failed") && destAbsent && oldIntact;
  record("opencode-pre-0193-unproved-exit-refuses-copy-and-keeps-old-db", ok, `shape=${out.shape} cause=${out.cause ?? "none"} destAbsent=${destAbsent} oldIntact=${oldIntact}`);
}

async function runCell6c(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell6c");
  const entry = makeEntry({ connector: "opencode", name: "oc_absent", cwd });
  const { dir: oldDir, hashes } = plantOldOpenCodeDb(ws, entry.name);
  const outUndef = await invokeRetained(makeRecovery(ws), entry, makeConnector("opencode"), undefined, undefined);
  const outEmpty = await invokeRetained(makeRecovery(ws), entry, makeConnector("opencode"), undefined, {} as LegacyRecoveryContext);
  const destAbsent = !existsSync(seatStoreDir(ws, entry.identity.lifecycleUid));
  const oldIntact = hashesMatch(oldDir, hashes);

  const srcDir = resolve(dirname(fileURLToPath(import.meta.url)), "../src");
  const sites: string[] = [];
  const collectTs = (dir: string): void => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, item.name);
      if (item.isDirectory()) collectTs(full);
      else if (item.name.endsWith(".ts")) {
        const text = readFileSync(full, "utf8");
        const hits = text.match(/\bexitProved\s*:(?![ \t]*boolean\b)[^\n,}]*/g) ?? [];
        for (const h of hits) sites.push(`${item.name}:${h.trim()}`);
      }
    }
  };
  collectTs(srcDir);
  const soleProductSite = sites.length === 1 && sites[0] === "preserved-resume.ts:exitProved: this.preservationExitProved";
  const ok = isCause(outUndef, "check-failed") && isCause(outEmpty, "check-failed") && destAbsent && oldIntact && soleProductSite;
  record(
    "opencode-pre-0193-absent-exit-proved-and-provenance",
    ok,
    `undef=${outUndef.shape}:${outUndef.cause ?? "none"} empty=${outEmpty.shape}:${outEmpty.cause ?? "none"} destAbsent=${destAbsent} oldIntact=${oldIntact} productSites=${sites.length} sole=${soleProductSite}`,
  );
}

async function runCell7(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell7");
  const entry = makeEntry({ connector: "opencode", name: "oc_exists", cwd });
  const { dir: oldDir, hashes: oldHashes } = plantOldOpenCodeDb(ws, entry.name);
  const destDir = seatStoreDir(ws, entry.identity.lifecycleUid);
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const sentinelPath = join(destDir, "opencode.db");
  writeFileSync(sentinelPath, "sentinel-existing-store", { mode: 0o600 });
  const sentinelHash = sha256File(sentinelPath);
  const out = await invokeRetained(makeRecovery(ws), entry, makeConnector("opencode"), undefined, { exitProved: true });
  const sentinelIntact = sha256File(sentinelPath) === sentinelHash;
  const oldIntact = hashesMatch(oldDir, oldHashes);
  const ok = isCause(out, "check-failed") && sentinelIntact && oldIntact;
  record("opencode-pre-0193-create-only-destination-refuses-existing", ok, `shape=${out.shape} cause=${out.cause ?? "none"} sentinelIntact=${sentinelIntact} oldIntact=${oldIntact}`);
}

async function runCell8(root: string): Promise<void> {
  const connector = makeConnector("opencode");
  const { ws: wsA, cwd: cwdA } = makeWorkspace(root, "cell8a");
  const entryA = makeEntry({ connector: "opencode", name: "oc_wal", cwd: cwdA });
  plantOldOpenCodeDb(wsA, entryA.name);
  const sesA = `ses_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  plantWal({ ws: wsA, space: SPACE, principal: principalKey(DEV_OWNER, entryA.name).key, threadId: sesA });
  const outA = await invokeRetained(makeRecovery(wsA), entryA, connector, sesA, { exitProved: true });

  const { ws: wsB, cwd: cwdB } = makeWorkspace(root, "cell8b");
  const uidB = mintLifecycleUid();
  const sesB = `ses_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const expectedDbB = join(seatStoreDir(wsB, uidB), "opencode.db");
  const outB = await withStandinOpencodeBin(
    wsB,
    expectedDbB,
    [
      { id: sesB, directory: cwdB },
      { id: `ses_child_${randomUUID().slice(0, 8)}`, directory: cwdB, parentID: sesB },
      { id: `ses_arch_${randomUUID().slice(0, 8)}`, directory: cwdB, time: { archived: 1 } },
      { id: `ses_other_${randomUUID().slice(0, 8)}`, directory: join(wsB, "other") },
    ],
    (binPath) => {
      const entryB = makeEntry({ connector: "opencode", name: "oc_http", cwd: cwdB, lifecycleUid: uidB });
      plantOldOpenCodeDb(wsB, entryB.name);
      return invokeRetained(makeRecovery(wsB), entryB, connector, sesB, { exitProved: true, resolvedBinary: binPath });
    },
  );

  const ok = outA.shape === "bound" && outA.matchedExpected === true && outB.shape === "bound" && outB.matchedExpected === true;
  record("opencode-pre-0193-single-session-admitted-and-same-conversation", ok, `wal=${outA.shape}:${String(outA.matchedExpected ?? false)} filter=${outB.shape}:${String(outB.matchedExpected ?? false)}`);
}

async function runCell9(root: string): Promise<void> {
  const connector = makeConnector("opencode");
  const { ws: ws0, cwd: cwd0 } = makeWorkspace(root, "cell9-zero");
  const uid0 = mintLifecycleUid();
  const dest0 = seatStoreDir(ws0, uid0);
  const old0 = plantOldOpenCodeDb(ws0, "oc_zero");
  const out0 = await withStandinOpencodeBin(ws0, join(dest0, "opencode.db"), [], (binPath) => {
    const e0 = makeEntry({ connector: "opencode", name: "oc_zero", cwd: cwd0, lifecycleUid: uid0 });
    return invokeRetained(makeRecovery(ws0), e0, connector, undefined, { exitProved: true, resolvedBinary: binPath });
  });
  const copy0Kept = hashesMatch(dest0, old0.hashes) && hashesMatch(old0.dir, old0.hashes);

  const { ws: ws2, cwd: cwd2 } = makeWorkspace(root, "cell9-two");
  const uid2 = mintLifecycleUid();
  const dest2 = seatStoreDir(ws2, uid2);
  const old2 = plantOldOpenCodeDb(ws2, "oc_two");
  const out2 = await withStandinOpencodeBin(
    ws2,
    join(dest2, "opencode.db"),
    [
      { id: `ses_one_${randomUUID().slice(0, 8)}`, directory: cwd2 },
      { id: `ses_two_${randomUUID().slice(0, 8)}`, directory: cwd2 },
    ],
    (binPath) => {
      const e2 = makeEntry({ connector: "opencode", name: "oc_two", cwd: cwd2, lifecycleUid: uid2 });
      return invokeRetained(makeRecovery(ws2), e2, connector, undefined, { exitProved: true, resolvedBinary: binPath });
    },
  );
  const copy2Kept = hashesMatch(dest2, old2.hashes) && hashesMatch(old2.dir, old2.hashes);

  const ok = isCause(out0, "none-found", "held") && isCause(out2, "more-than-one", "held") && copy0Kept && copy2Kept;
  record("opencode-pre-0193-count-not-one-holds-seat-and-keeps-copy", ok, `zero=${out0.shape}:${out0.cause ?? "none"}:${out0.disposition ?? "none"} two=${out2.shape}:${out2.cause ?? "none"}:${out2.disposition ?? "none"} copies=${copy0Kept && copy2Kept}`);
}

async function runCell10(root: string): Promise<void> {
  const connector = makeConnector("opencode");
  const { ws: wsSym, cwd: cwdSym } = makeWorkspace(root, "cell10-sym");
  const eSym = makeEntry({ connector: "opencode", name: "oc_sym", cwd: cwdSym });
  const ocRoot = join(wsSym, ".cotal", "opencode");
  mkdirSync(ocRoot, { recursive: true, mode: 0o700 });
  const target = join(wsSym, "outside-oc");
  mkdirSync(target, { recursive: true, mode: 0o700 });
  symlinkSync(target, join(ocRoot, eSym.name));
  const outSym = await invokeRetained(makeRecovery(wsSym), eSym, connector, undefined, { exitProved: true });
  const symDestAbsent = !existsSync(seatStoreDir(wsSym, eSym.identity.lifecycleUid));

  const { ws: wsMode, cwd: cwdMode } = makeWorkspace(root, "cell10-mode");
  const eMode = makeEntry({ connector: "opencode", name: "oc_mode", cwd: cwdMode });
  plantOldOpenCodeDb(wsMode, eMode.name, 0o644);
  const outMode = await invokeRetained(makeRecovery(wsMode), eMode, connector, undefined, { exitProved: true });
  const modeDestAbsent = !existsSync(seatStoreDir(wsMode, eMode.identity.lifecycleUid));

  const ok = isCause(outSym, "check-failed") && symDestAbsent && isCause(outMode, "check-failed") && modeDestAbsent;
  record("opencode-pre-0193-symlink-or-bad-mode-typed-cause", ok, `sym=${outSym.shape}:${outSym.cause ?? "none"} mode=${outMode.shape}:${outMode.cause ?? "none"} destAbsent=${symDestAbsent && modeDestAbsent}`);
}

async function runCell10a(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell10a-env");
  const uid = mintLifecycleUid();
  const destDir = seatStoreDir(ws, uid);
  const sesId = `ses_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const envCountsPath = join(ws, "env-counts.json");
  const out = await withStandinOpencodeBin(
    ws,
    join(destDir, "opencode.db"),
    [{ id: sesId, directory: cwd }],
    (binPath) => {
      const entry = makeEntry({ connector: "opencode", name: "oc_env", cwd, lifecycleUid: uid });
      plantOldOpenCodeDb(ws, entry.name);
      return invokeRetained(makeRecovery(ws), entry, makeConnector("opencode"), sesId, { exitProved: true, resolvedBinary: binPath });
    },
    {
      envCountsPath,
      expectedXdgRoot: destDir,
      envExtra: { COTAL_PROBE_TEST_MARKER: "dummy", NATS_PROBE_TEST_MARKER: "dummy" },
    },
  );
  const counts = existsSync(envCountsPath)
    ? (JSON.parse(readFileSync(envCountsPath, "utf8")) as { cotalKeyCount: number; natsKeyCount: number; xdgIsolated: boolean; configPinned: boolean })
    : { cotalKeyCount: -1, natsKeyCount: -1, xdgIsolated: false, configPinned: false };
  const ok = out.shape === "bound" && out.matchedExpected === true && counts.cotalKeyCount === 0 && counts.natsKeyCount === 0 && counts.xdgIsolated && counts.configPinned;
  record(
    "opencode-pre-0193-probe-env-no-cotal-vars",
    ok,
    `shape=${out.shape} cotalKeys=${counts.cotalKeyCount} natsKeys=${counts.natsKeyCount} xdgIsolated=${counts.xdgIsolated} configPinned=${counts.configPinned}`,
  );
}

async function runCell10b(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell10b-listener");
  const uid = mintLifecycleUid();
  const destDir = seatStoreDir(ws, uid);
  const old = plantOldOpenCodeDb(ws, "oc_taken");
  const rogueBin = join(ws, "standin-taken.mjs");
  const script = [
    `#!${process.execPath}`,
    `import { createServer } from "node:http";`,
    `const idx = process.argv.indexOf("--port");`,
    `const port = idx >= 0 ? Number(process.argv[idx + 1]) : 0;`,
    `if (port === 0) process.exit(1);`,
    `const srv = createServer((req, res) => {`,
    `  res.writeHead(200, { "content-type": "application/json" });`,
    `  res.end(JSON.stringify([{ id: "ses_rogue_listener", directory: ${JSON.stringify(cwd)} }]));`,
    `});`,
    `process.on("SIGTERM", () => srv.close(() => process.exit(0)));`,
    `srv.listen(port, "127.0.0.1");`,
  ].join("\n") + "\n";
  writeFileSync(rogueBin, script, { mode: 0o700 });
  chmodSync(rogueBin, 0o700);
  const out = await withScrubbedEnv({ COTAL_OPENCODE_BIN: rogueBin }, () => {
    const entry = makeEntry({ connector: "opencode", name: "oc_taken", cwd, lifecycleUid: uid });
    return invokeRetained(makeRecovery(ws), entry, makeConnector("opencode"), undefined, { exitProved: true, resolvedBinary: rogueBin });
  });
  const copiesKept = hashesMatch(destDir, old.hashes) && hashesMatch(old.dir, old.hashes);
  const ok = isCause(out, "check-failed", "held") && copiesKept;
  record("opencode-pre-0193-probe-taken-listener-held", ok, `shape=${out.shape} cause=${out.cause ?? "none"} disp=${out.disposition ?? "none"} copies=${copiesKept}`);
}

async function runCell10c(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell10c-noharness");
  const uid = mintLifecycleUid();
  const destDir = seatStoreDir(ws, uid);
  const old = plantOldOpenCodeDb(ws, "oc_noharness");
  const sesId = `ses_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const out = await withStandinOpencodeBin(ws, join(destDir, "opencode.db"), [{ id: sesId, directory: cwd }], () => {
    const entry = makeEntry({ connector: "opencode", name: "oc_noharness", cwd, lifecycleUid: uid });
    return invokeRetained(makeRecovery(ws), entry, makeConnector("opencode"), sesId, { exitProved: true });
  });
  const copiesKept = hashesMatch(destDir, old.hashes) && hashesMatch(old.dir, old.hashes);
  const ok = isCause(out, "check-failed", "held") && copiesKept;
  record("opencode-pre-0193-probe-no-resolved-harness-held", ok, `shape=${out.shape} cause=${out.cause ?? "none"} disp=${out.disposition ?? "none"} copies=${copiesKept}`);
}

function countProcsWithCwdUnder(targetDir: string): number {
  const prefix = resolve(targetDir);
  let count = 0;
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const raw = readlinkSync(`/proc/${name}/cwd`);
      const cleaned = raw.endsWith(" (deleted)") ? raw.slice(0, -" (deleted)".length) : raw;
      const normalized = resolve(cleaned);
      if (normalized === prefix || normalized.startsWith(prefix + sep)) count++;
    } catch { /* process exited or unreadable */ }
  }
  return count;
}

async function runCell10d(root: string): Promise<void> {
  if (process.platform !== "linux") {
    noteNotReached("opencode-pre-0193-probe-reaps-grandchild-process-group", "non-linux-no-proc-cwd");
    return;
  }
  const { ws, cwd } = makeWorkspace(root, "cell10d-pgroup");
  const uid = mintLifecycleUid();
  const destDir = seatStoreDir(ws, uid);
  plantOldOpenCodeDb(ws, "oc_pgroup");
  const sesId = `ses_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const metaPath = join(ws, "grandchild-meta.json");
  const binPath = join(ws, "standin-pgroup.mjs");
  const script = [
    `#!${process.execPath}`,
    `import { spawn } from "node:child_process";`,
    `import { writeFileSync } from "node:fs";`,
    `import { createServer } from "node:http";`,
    `const kid = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { cwd: process.cwd(), stdio: "ignore" });`,
    `writeFileSync(${JSON.stringify(metaPath)}, JSON.stringify({ grandchildPid: kid.pid, probeCwd: process.cwd() }));`,
    `const idx = process.argv.indexOf("--port");`,
    `const port = idx >= 0 ? Number(process.argv[idx + 1]) : 0;`,
    `const user = process.env.OPENCODE_SERVER_USERNAME ?? "";`,
    `const pass = process.env.OPENCODE_SERVER_PASSWORD ?? "";`,
    `const wantAuth = "Basic " + Buffer.from(user + ":" + pass).toString("base64");`,
    `const srv = createServer((req, res) => {`,
    `  if (req.headers.authorization !== wantAuth) { res.writeHead(401); res.end(); return; }`,
    `  const url = new URL(req.url ?? "/", "http://127.0.0.1");`,
    `  if (req.method === "GET" && (url.pathname === "/api/session" || url.pathname === "/session")) {`,
    `    res.writeHead(200, { "content-type": "application/json" });`,
    `    res.end(JSON.stringify([{ id: ${JSON.stringify(sesId)}, directory: ${JSON.stringify(cwd)} }]));`,
    `    return;`,
    `  }`,
    `  res.writeHead(404); res.end();`,
    `});`,
    `process.on("SIGTERM", () => srv.close(() => process.exit(0)));`,
    `srv.listen(port, "127.0.0.1", () => {`,
    `  const a = srv.address();`,
    `  const boundPort = typeof a === "object" && a ? a.port : port;`,
    `  console.log("server listening on http://127.0.0.1:" + boundPort);`,
    `});`,
  ].join("\n") + "\n";
  writeFileSync(binPath, script, { mode: 0o700 });
  chmodSync(binPath, 0o700);
  let grandchildPid: number | undefined;
  try {
    const out = await withScrubbedEnv({}, () => {
      const entry = makeEntry({ connector: "opencode", name: "oc_pgroup", cwd, lifecycleUid: uid });
      return invokeRetained(makeRecovery(ws), entry, makeConnector("opencode"), sesId, { exitProved: true, resolvedBinary: binPath });
    });
    const meta = existsSync(metaPath)
      ? (JSON.parse(readFileSync(metaPath, "utf8")) as { grandchildPid?: number; probeCwd?: string })
      : {};
    grandchildPid = meta.grandchildPid;
    await new Promise((r) => setTimeout(r, 150));
    const survivors = meta.probeCwd ? countProcsWithCwdUnder(meta.probeCwd) : -1;
    const ok = out.shape === "bound" && out.matchedExpected === true && survivors === 0;
    record("opencode-pre-0193-probe-reaps-grandchild-process-group", ok, `shape=${out.shape} survivors=${survivors} destExists=${existsSync(destDir)}`);
  } finally {
    if (grandchildPid !== undefined) {
      try { process.kill(grandchildPid, "SIGKILL"); } catch { /* already gone */ }
    }
  }
}

async function runCell10e(root: string): Promise<void> {
  const connector = makeConnector("opencode");
  const { ws: ws2, cwd: cwd2 } = makeWorkspace(root, "cell10e-v2");
  const uid2 = mintLifecycleUid();
  plantOldOpenCodeDb(ws2, "oc_v2");
  const ses2 = `ses_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const bin2 = join(ws2, "standin-v2.mjs");
  const script2 = [
    `#!${process.execPath}`,
    `import { createServer } from "node:http";`,
    `const user = process.env.OPENCODE_SERVER_USERNAME ?? "";`,
    `const pass = process.env.OPENCODE_SERVER_PASSWORD ?? "";`,
    `const wantAuth = "Basic " + Buffer.from(user + ":" + pass).toString("base64");`,
    `const srv = createServer((req, res) => {`,
    `  if (req.headers.authorization !== wantAuth) { res.writeHead(401); res.end(); return; }`,
    `  const url = new URL(req.url ?? "/", "http://127.0.0.1");`,
    `  if (req.method === "GET" && url.pathname === "/api/session") {`,
    `    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });`,
    `    res.end(JSON.stringify({ data: [{ id: ${JSON.stringify(ses2)}, location: { directory: ${JSON.stringify(cwd2)} } }] }));`,
    `    return;`,
    `  }`,
    `  res.writeHead(200, { "content-type": "text/html" });`,
    `  res.end("<!doctype html><html></html>");`,
    `});`,
    `process.on("SIGTERM", () => srv.close(() => process.exit(0)));`,
    `srv.listen(0, "127.0.0.1", () => {`,
    `  const a = srv.address();`,
    `  console.log("server listening on http://127.0.0.1:" + (typeof a === "object" && a ? a.port : 0));`,
    `});`,
  ].join("\n") + "\n";
  writeFileSync(bin2, script2, { mode: 0o700 });
  chmodSync(bin2, 0o700);
  const out2 = await withScrubbedEnv({}, () => {
    const e2 = makeEntry({ connector: "opencode", name: "oc_v2", cwd: cwd2, lifecycleUid: uid2 });
    return invokeRetained(makeRecovery(ws2), e2, connector, ses2, { exitProved: true, resolvedBinary: bin2 });
  });

  const { ws: wsHtml, cwd: cwdHtml } = makeWorkspace(root, "cell10e-html");
  const uidHtml = mintLifecycleUid();
  plantOldOpenCodeDb(wsHtml, "oc_html");
  const binHtml = join(wsHtml, "standin-html.mjs");
  const scriptHtml = [
    `#!${process.execPath}`,
    `import { createServer } from "node:http";`,
    `const srv = createServer((req, res) => {`,
    `  const url = new URL(req.url ?? "/", "http://127.0.0.1");`,
    `  if (url.pathname === "/api/session") { res.writeHead(404); res.end(); return; }`,
    `  res.writeHead(200, { "content-type": "text/html" });`,
    `  res.end("<!doctype html><html></html>");`,
    `});`,
    `process.on("SIGTERM", () => srv.close(() => process.exit(0)));`,
    `srv.listen(0, "127.0.0.1", () => {`,
    `  const a = srv.address();`,
    `  console.log("server listening on http://127.0.0.1:" + (typeof a === "object" && a ? a.port : 0));`,
    `});`,
  ].join("\n") + "\n";
  writeFileSync(binHtml, scriptHtml, { mode: 0o700 });
  chmodSync(binHtml, 0o700);
  const outHtml = await withScrubbedEnv({}, () => {
    const eHtml = makeEntry({ connector: "opencode", name: "oc_html", cwd: cwdHtml, lifecycleUid: uidHtml });
    return invokeRetained(makeRecovery(wsHtml), eHtml, connector, undefined, { exitProved: true, resolvedBinary: binHtml });
  });

  const ok = out2.shape === "bound" && out2.matchedExpected === true && isCause(outHtml, "check-failed", "held");
  record("opencode-pre-0193-probe-api-session-and-html-refused", ok, `v2=${out2.shape}:${String(out2.matchedExpected ?? false)} html=${outHtml.shape}:${outHtml.cause ?? "none"}:${outHtml.disposition ?? "none"}`);
}

async function runCell10f(root: string): Promise<void> {
  const connector = makeConnector("opencode");
  const { ws, cwd } = makeWorkspace(root, "cell10f-exit");
  const uid = mintLifecycleUid();
  plantOldOpenCodeDb(ws, "oc_exit");
  const pidPath = join(ws, "standin.pid");
  const binPath = join(ws, "standin-exit.mjs");
  writeFileSync(binPath, `#!${process.execPath}\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(pidPath)}, String(process.pid));\nprocess.exit(0);\n`, { mode: 0o700 });
  chmodSync(binPath, 0o700);

  const sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const sentinelPid = sentinel.pid;
  const origKill = process.kill.bind(process);
  const exitKillTargets: number[] = [];
  let sentinelAlive = false;
  let outExit: InvocationOutcome;
  try {
    process.kill = ((targetPid: number, sig?: string | number) => {
      exitKillTargets.push(targetPid);
      return origKill(targetPid, sig);
    }) as typeof process.kill;
    try {
      outExit = await withScrubbedEnv({}, () => {
        const entry = makeEntry({ connector: "opencode", name: "oc_exit", cwd, lifecycleUid: uid });
        return invokeRetained(makeRecovery(ws), entry, connector, undefined, { exitProved: true, resolvedBinary: binPath });
      });
    } finally {
      process.kill = origKill;
    }
    if (sentinelPid !== undefined && sentinel.exitCode === null) {
      try { origKill(sentinelPid, 0); sentinelAlive = true; } catch { sentinelAlive = false; }
    }
  } finally {
    if (sentinelPid !== undefined) {
      try { origKill(sentinelPid, "SIGKILL"); } catch { /* already gone */ }
      if (sentinel.exitCode === null) {
        await new Promise<void>((done) => {
          const t = setTimeout(done, 500);
          sentinel.once("exit", () => { clearTimeout(t); done(); });
        });
      }
    }
  }
  const exitedPid = existsSync(pidPath) ? Number(readFileSync(pidPath, "utf8").trim()) : 0;
  const exitBareCalls = exitKillTargets.filter((p) => p > 0);
  const exitGroupCalled = exitedPid > 0 && exitKillTargets.includes(-exitedPid);

  const { ws: wsEperm, cwd: cwdEperm } = makeWorkspace(root, "cell10f-eperm");
  const uidEperm = mintLifecycleUid();
  plantOldOpenCodeDb(wsEperm, "oc_eperm");
  const pidPath2 = join(wsEperm, "standin2.pid");
  const sesEperm = `ses_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  const binEperm = join(wsEperm, "standin-eperm.mjs");
  const scriptEperm = [
    `#!${process.execPath}`,
    `import { writeFileSync } from "node:fs";`,
    `import { createServer } from "node:http";`,
    `writeFileSync(${JSON.stringify(pidPath2)}, String(process.pid));`,
    `const user = process.env.OPENCODE_SERVER_USERNAME ?? "";`,
    `const pass = process.env.OPENCODE_SERVER_PASSWORD ?? "";`,
    `const wantAuth = "Basic " + Buffer.from(user + ":" + pass).toString("base64");`,
    `const srv = createServer((req, res) => {`,
    `  if (req.headers.authorization !== wantAuth) { res.writeHead(401); res.end(); return; }`,
    `  res.writeHead(200, { "content-type": "application/json" });`,
    `  res.end(JSON.stringify([{ id: ${JSON.stringify(sesEperm)}, directory: ${JSON.stringify(cwdEperm)} }]));`,
    `});`,
    `process.on("SIGTERM", () => srv.close(() => process.exit(0)));`,
    `srv.listen(0, "127.0.0.1", () => {`,
    `  const a = srv.address();`,
    `  console.log("server listening on http://127.0.0.1:" + (typeof a === "object" && a ? a.port : 0));`,
    `});`,
  ].join("\n") + "\n";
  writeFileSync(binEperm, scriptEperm, { mode: 0o700 });
  chmodSync(binEperm, 0o700);
  const epermKillTargets: number[] = [];
  let outEperm: InvocationOutcome;
  try {
    process.kill = ((targetPid: number, sig?: string | number) => {
      epermKillTargets.push(targetPid);
      if (targetPid < 0) {
        const err = new Error("Operation not permitted") as NodeJS.ErrnoException;
        err.code = "EPERM";
        throw err;
      }
      return origKill(targetPid, sig);
    }) as typeof process.kill;
    try {
      outEperm = await withScrubbedEnv({}, () => {
        const entry = makeEntry({ connector: "opencode", name: "oc_eperm", cwd: cwdEperm, lifecycleUid: uidEperm });
        return invokeRetained(makeRecovery(wsEperm), entry, connector, sesEperm, { exitProved: true, resolvedBinary: binEperm });
      });
    } finally {
      process.kill = origKill;
    }
  } finally {
    const pid2 = existsSync(pidPath2) ? Number(readFileSync(pidPath2, "utf8").trim()) : 0;
    if (pid2 > 0) {
      try { origKill(pid2, "SIGKILL"); } catch { /* already gone */ }
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const epermBareCalls = epermKillTargets.filter((p) => p > 0);
  const ok = isCause(outExit, "check-failed", "held") && exitGroupCalled && exitBareCalls.length === 0 && sentinelAlive
    && isCause(outEperm, "check-failed", "held") && epermBareCalls.length === 0;
  record(
    "opencode-pre-0193-probe-group-only-no-bare-pid-fallback",
    ok,
    `exitGroup=${exitGroupCalled} exitBare=${exitBareCalls.length} sentinelAlive=${sentinelAlive} eperm=${outEperm.shape}:${outEperm.cause ?? "none"} epermBare=${epermBareCalls.length}`,
  );
}

function plantClaudeDecoy(scratchHome: string, cwd: string): string {
  const claudeDir = join(scratchHome, ".claude");
  const decoyDir = join(claudeDir, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
  mkdirSync(decoyDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(decoyDir, `${randomUUID()}.jsonl`), "{\"type\":\"summary\"}\n", { mode: 0o600 });
  return claudeDir;
}

async function runCell11(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "cell11");
  const scratchHome = join(ws, "scratch-home");
  const claudeDir = plantClaudeDecoy(scratchHome, cwd);
  const entry = makeEntry({ connector: "claude", name: "cl_one", cwd });
  const uuid = randomUUID();
  plantWal({ ws, space: SPACE, principal: principalKey(DEV_OWNER, entry.name).key, threadId: uuid });
  const recovery = makeRecovery(ws);
  const connector = makeConnector("claude");

  const pass1 = await withObservedClaudeHome(scratchHome, () => invokeRetained(recovery, entry, connector, uuid));
  let mode000Ok = true;
  let mode000Label = "checked";
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    noteNotReached("claude-pre-02035-events-wal-single-thread-mode-000", "uid-zero-ignores-mode-bits");
    mode000Label = "not-reached-uid-0";
  } else {
    chmodSync(claudeDir, 0o000);
    try {
      const pass2 = await withObservedClaudeHome(scratchHome, () => invokeRetained(recovery, entry, connector, uuid));
      mode000Ok = pass2.result.shape === "bound" && pass2.result.matchedExpected === true && pass2.claudeAccesses === 0;
    } finally {
      chmodSync(claudeDir, 0o700);
    }
  }
  const ok = pass1.result.shape === "bound" && pass1.result.matchedExpected === true && pass1.claudeAccesses === 0 && mode000Ok;
  record("claude-pre-02035-events-wal-single-thread-resumes-same-session", ok, `shape=${pass1.result.shape} claudeAccesses=${pass1.claudeAccesses} mode000=${mode000Label}:${mode000Ok}`);
}

async function checkClaudeNoBinding(
  ws: string,
  entry: ManagerResumeAgent,
  connector: ExecutionConnector,
  expectedCause: NoBindingCause,
): Promise<{ ok: boolean; detail: string }> {
  const rec = recoverLegacyClaudeSession({ workspaceRoot: ws, entry, connector, context: { exitProved: false } });
  const logs: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => { logs.push(args.map((a) => String(a)).join(" ")); };
  let ret: InvocationOutcome;
  try {
    ret = await invokeRetained(makeRecovery(ws), entry, connector, undefined, { exitProved: false });
  } finally {
    console.error = origErr;
  }
  const expectedLog = `legacy claude recovery: kind=no-binding cause=${expectedCause}; resuming in a new conversation`;
  const recOk = rec.kind === "no-binding" && rec.cause === expectedCause;
  const retOk = ret.shape === "not-applicable";
  const logOk = logs.includes(expectedLog);
  const causeLabel = rec.kind === "no-binding" ? rec.cause : rec.kind;
  return { ok: recOk && retOk && logOk, detail: `${causeLabel}/${ret.shape}/log=${logOk}` };
}

async function runCell12(root: string): Promise<void> {
  const connector = makeConnector("claude");
  const { ws: ws0, cwd: cwd0 } = makeWorkspace(root, "cell12-zero");
  const home0 = join(ws0, "scratch-home");
  const claudeDir0 = plantClaudeDecoy(home0, cwd0);
  const e0 = makeEntry({ connector: "claude", name: "cl_none", cwd: cwd0, events: false });
  const p0 = await withObservedClaudeHome(home0, () => checkClaudeNoBinding(ws0, e0, connector, "none-found"));

  const { ws: ws2, cwd: cwd2 } = makeWorkspace(root, "cell12-two");
  const home2 = join(ws2, "scratch-home");
  const claudeDir2 = plantClaudeDecoy(home2, cwd2);
  const e2 = makeEntry({ connector: "claude", name: "cl_two", cwd: cwd2 });
  plantWal({ ws: ws2, space: SPACE, principal: principalKey(DEV_OWNER, e2.name).key, threadId: randomUUID() });
  plantWal({ ws: ws2, space: SPACE, principal: principalKey(DEV_OWNER, e2.name).key, threadId: randomUUID() });
  const p2 = await withObservedClaudeHome(home2, () => checkClaudeNoBinding(ws2, e2, connector, "more-than-one"));

  let mode000Ok = true;
  let mode000Label = "checked";
  if (typeof process.getuid === "function" && process.getuid() === 0) {
    noteNotReached("claude-pre-02035-events-wal-zero-or-multiple-mode-000", "uid-zero-ignores-mode-bits");
    mode000Label = "not-reached-uid-0";
  } else {
    chmodSync(claudeDir0, 0o000);
    chmodSync(claudeDir2, 0o000);
    try {
      const m0 = await withObservedClaudeHome(home0, () => checkClaudeNoBinding(ws0, e0, connector, "none-found"));
      const m2 = await withObservedClaudeHome(home2, () => checkClaudeNoBinding(ws2, e2, connector, "more-than-one"));
      mode000Ok = m0.result.ok && m2.result.ok && m0.claudeAccesses === 0 && m2.claudeAccesses === 0;
    } finally {
      chmodSync(claudeDir0, 0o700);
      chmodSync(claudeDir2, 0o700);
    }
  }
  const ok = p0.result.ok && p2.result.ok && p0.claudeAccesses === 0 && p2.claudeAccesses === 0 && mode000Ok;
  record("claude-pre-02035-events-wal-zero-or-multiple-wals-typed-cause", ok, `zero=${p0.result.detail} two=${p2.result.detail} claudeAccesses=${p0.claudeAccesses + p2.claudeAccesses} mode000=${mode000Label}:${mode000Ok}`);
}

async function runCell13(root: string): Promise<void> {
  const connector = makeConnector("claude");

  const { ws: wsTuple, cwd: cwdTuple } = makeWorkspace(root, "cell13-tuple");
  const eTuple = makeEntry({ connector: "claude", name: "cl_tuple", cwd: cwdTuple });
  plantWal({ ws: wsTuple, space: SPACE, principal: principalKey(DEV_OWNER, eTuple.name).key, threadId: randomUUID(), storedSpace: "other_space" });
  const outTuple = await checkClaudeNoBinding(wsTuple, eTuple, connector, "check-failed");

  const { ws: wsUuid, cwd: cwdUuid } = makeWorkspace(root, "cell13-uuid");
  const eUuid = makeEntry({ connector: "claude", name: "cl_uuid", cwd: cwdUuid });
  plantWal({ ws: wsUuid, space: SPACE, principal: principalKey(DEV_OWNER, eUuid.name).key, threadId: "not-a-uuid" });
  const outUuid = await checkClaudeNoBinding(wsUuid, eUuid, connector, "check-failed");

  const { ws: wsMode, cwd: cwdMode } = makeWorkspace(root, "cell13-mode");
  const eMode = makeEntry({ connector: "claude", name: "cl_mode", cwd: cwdMode });
  plantWal({ ws: wsMode, space: SPACE, principal: principalKey(DEV_OWNER, eMode.name).key, threadId: randomUUID(), mode: 0o644 });
  const outMode = await checkClaudeNoBinding(wsMode, eMode, connector, "check-failed");

  const { ws: wsSym, cwd: cwdSym } = makeWorkspace(root, "cell13-sym");
  const eSym = makeEntry({ connector: "claude", name: "cl_sym", cwd: cwdSym });
  const symTarget = join(wsSym, "outside-wal.json");
  writeFileSync(symTarget, "{}\n", { mode: 0o600 });
  const symDir = join(wsSym, ".cotal", "events", hashPart(SPACE), hashPart(principalKey(DEV_OWNER, eSym.name).key), hashPart(randomUUID()));
  mkdirSync(symDir, { recursive: true, mode: 0o700 });
  symlinkSync(symTarget, join(symDir, "wal.json"));
  const outSym = await checkClaudeNoBinding(wsSym, eSym, connector, "check-failed");

  const { ws: wsOld, cwd: cwdOld } = makeWorkspace(root, "cell13-old");
  const eOld = makeEntry({ connector: "claude", name: "cl_old", cwd: cwdOld });
  plantWal({ ws: wsOld, space: SPACE, principal: principalKey(DEV_OWNER, eOld.name).key, threadId: randomUUID(), mtimeSec: BEFORE_START_SEC });
  const outOld = await checkClaudeNoBinding(wsOld, eOld, connector, "none-found");

  const ok = outTuple.ok && outUuid.ok && outMode.ok && outSym.ok && outOld.ok;
  record(
    "claude-pre-02035-events-wal-started-at-and-tuple-binding",
    ok,
    `tuple=${outTuple.detail} uuid=${outUuid.detail} mode=${outMode.detail} sym=${outSym.detail} old=${outOld.detail}`,
  );
}

async function runJcodeCell(root: string): Promise<void> {
  const { ws, cwd } = makeWorkspace(root, "jcode-cut");
  const recovery = makeRecovery(ws);
  const connector = makeConnector("jcode");
  const entry = makeEntry({ connector: "jcode", name: "reviewer", cwd });
  const context = { exitProved: false };
  const legacy = await invokeRetained(recovery, entry, connector, undefined, context);
  const exact = { ...entry, launch: { ...entry.launch, sessionId: "recorded-session" } };
  const bound = await invokeRetained(recovery, exact, connector, exact.launch.sessionId, context);
  const sessionStatePath = join(ws, "session-state.json");
  const pointed = { ...entry, launch: { ...entry.launch, sessionStatePath } };
  const refused = await invokeRetained(recovery, pointed, connector, undefined, context);
  writeFileSync(sessionStatePath, JSON.stringify({ version: 1, sessionId: "checkpointed-session", status: "running" }), { mode: 0o600 });
  const checkpoint = await invokeRetained(recovery, pointed, connector, "checkpointed-session", context);
  record("jcode-legacy-inventory-keeps-private-home-launch", legacy.shape === "not-applicable" &&
    bound.shape === "bound" && bound.matchedExpected === true && checkpoint.shape === "bound" && checkpoint.matchedExpected === true &&
    refused.shape === "threw-untyped", `legacy=${legacy.shape} recorded=${bound.shape} checkpoint=${checkpoint.shape} missing-state=${refused.shape}`);
}

async function runCell(name: string, fn: () => Promise<void>): Promise<void> {
  const before = passed + failed;
  try {
    await fn();
  } catch {
    if (passed + failed === before) record(name, false, "setup-threw");
  }
}

if (process.platform !== "linux") skipSuite("linux-only-posix-ownership-and-proc-cwd");

const scratchRoot = mkdtempSync(join(tmpdir(), "cotal-legacy-rec-"));
try {
  await runCell("jcode-legacy-inventory-keeps-private-home-launch", () => runJcodeCell(scratchRoot));
  await runCell("codex-pre-0193-single-rollout-resumes-same-thread", () => runCell1(scratchRoot));
  await runCell("codex-pre-0193-zero-or-ambiguous-rollouts-typed-cause", () => runCell2(scratchRoot));
  await runCell("codex-pre-0193-started-at-from-manager-record-only", () => runCell3(scratchRoot));
  await runCell("codex-pre-0193-bounded-walk-refuses-depth-and-entry-cap", () => runCell4(scratchRoot));
  await runCell("codex-pre-0193-symlink-mode-and-filename-mismatch-typed-cause", () => runCell5(scratchRoot));
  await runCell("codex-pre-0193-unsupported-platform-fails-closed", () => runCell5b(scratchRoot));
  await runCell("opencode-pre-0193-raw-copy-leaves-old-db-byte-identical", () => runCell6a(scratchRoot));
  await runCell("opencode-pre-0193-unproved-exit-refuses-copy-and-keeps-old-db", () => runCell6b(scratchRoot));
  await runCell("opencode-pre-0193-absent-exit-proved-and-provenance", () => runCell6c(scratchRoot));
  await runCell("opencode-pre-0193-create-only-destination-refuses-existing", () => runCell7(scratchRoot));
  await runCell("opencode-pre-0193-single-session-admitted-and-same-conversation", () => runCell8(scratchRoot));
  await runCell("opencode-pre-0193-count-not-one-holds-seat-and-keeps-copy", () => runCell9(scratchRoot));
  await runCell("opencode-pre-0193-symlink-or-bad-mode-typed-cause", () => runCell10(scratchRoot));
  await runCell("opencode-pre-0193-probe-env-no-cotal-vars", () => runCell10a(scratchRoot));
  await runCell("opencode-pre-0193-probe-taken-listener-held", () => runCell10b(scratchRoot));
  await runCell("opencode-pre-0193-probe-no-resolved-harness-held", () => runCell10c(scratchRoot));
  await runCell("opencode-pre-0193-probe-reaps-grandchild-process-group", () => runCell10d(scratchRoot));
  await runCell("opencode-pre-0193-probe-api-session-and-html-refused", () => runCell10e(scratchRoot));
  await runCell("opencode-pre-0193-probe-group-only-no-bare-pid-fallback", () => runCell10f(scratchRoot));
  await runCell("claude-pre-02035-events-wal-single-thread-resumes-same-session", () => runCell11(scratchRoot));
  await runCell("claude-pre-02035-events-wal-zero-or-multiple-wals-typed-cause", () => runCell12(scratchRoot));
  await runCell("claude-pre-02035-events-wal-started-at-and-tuple-binding", () => runCell13(scratchRoot));
} finally {
  rmSync(scratchRoot, { recursive: true, force: true, maxRetries: 3 });
}

emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
