/**
 * End-to-end cells for moving an active managed Codex connector onto a newly installed
 * generation without restarting `codex app-server`, ending an active turn, starting a new
 * conversation, losing/duplicating messages, or changing access.
 *
 * Launches the Codex seat from a real seeded generation set (`sets/<V1>/cotal/...`) under
 * `CustodialPtyRuntime` so stopping the `V1` Manager releases custody and a `V2` CandidateManager
 * (stamped from its own `package.json`, zero test hooks) adopts the seat, proves its retained
 * `.control` record, and drives the automatic live move (`V1` -> `V2`). Subsequent cells test
 * mid-turn `WAITEND` + `STEERME` swap (`V2` -> `V3`), continuity + zero offline presence samples,
 * automatic supervisor latch while a native command is in flight (`V3` -> `V4`), activation-time
 * integrity/TOCTOU/downgrade/symlink/manifest refusals, and rollback on
 * transient worker startup failure (`V5` -> rolled back to live `V4`) with zero new status fields.
 *
 * Fixed labels only: no private path, token or raw reply is printed.
 * Run: pnpm smoke:codex-live-move
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  AGENT_ENDPOINT,
  controlCall,
  CotalEndpoint,
  createSpaceAuth,
  DEV_OWNER,
  dmDurable,
  dmStream,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  parsePrincipalKey,
  provisionAgent,
  setupSpaceStreams,
  type ControlEndpoint,
  type CommandState,
  type EndpointReply,
  type EpPrincipal,
  type Presence,
  type Runtime,
  type RuntimeReference,
  type SpaceAuth,
} from "@cotal-ai/core";
import { emitSentinel, makeSeatRoot, skipSuite } from "@cotal-ai/smoke-kit";
import { agentLifecycleSecretFilePaths, authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../dist/index.js";
import type { ManagerStatus } from "../src/manager-service-contract.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";
import { readSeatRecord } from "../src/resume.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "linux") skipSuite("Codex live-move cells run on the Linux pty runtime");

const repo = resolve(import.meta.dirname, "../../..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-codex-live-move-")));
const custodyRoot = realpathSync(makeSeatRoot("clm-"));
const home = join(root, "home");
const bin = join(root, "bin");
const seatDir = join(root, "seat");
const setsDir = join(root, "xdg-config", "cotal", "installs", "smoke", "sets");
const log = join(seatDir, "fake.log.jsonl");
const endMark = join(seatDir, "end");
const settingsHold = join(seatDir, "settings-hold");
const settingsApplied = join(seatDir, "settings-applied");
const startupHold = join(seatDir, "startup-hold");
const crashNow = join(seatDir, "crash-now");
const closeSocket = join(seatDir, "close-socket");
const handoffEntered = join(seatDir, "handoff-entered");
const handoffRelease = join(seatDir, "handoff-release");
const socketCloseObserved = join(seatDir, "socket-close-observed");
const socketCloseRelease = join(seatDir, "socket-close-release");
const childFinalizeObserved = join(seatDir, "child-finalize-observed");
const childFinalizeRelease = join(seatDir, "child-finalize-release");
const ENTRY_ID = "smoke-live-move";
const olderHostRoot = process.env.COTAL_SMOKE_CODEX_OLDER_HOST;
const observeOlderHost = process.env.COTAL_OBSERVE_OLDER_HOST === "1";
const observePermissionGap = process.env.COTAL_OBSERVE_CODEX_PERMISSION_GAP;
if (observeOlderHost && !olderHostRoot) throw new Error("COTAL_OBSERVE_OLDER_HOST requires COTAL_SMOKE_CODEX_OLDER_HOST");

for (const dir of [
  home,
  bin,
  seatDir,
  join(home, ".codex"),
  join(root, ".cotal", "agents"),
  join(root, "xdg-config"),
  join(root, "xdg-config", "cotal"),
  join(root, "xdg-config", "cotal", "installs"),
  join(root, "xdg-config", "cotal", "installs", "smoke"),
  setsDir,
]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}
writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: "fake-smoke-token" } }), { mode: 0o600 });

const FAKE = join(repo, "extensions", "connector-codex", "smoke", "fake-codex.mjs");
const WRAPPER = join(repo, "bin", "smoke", "fixtures", "legacy-rig-codex.mjs");
const CANDIDATE_HOST = join(repo, "implementations", "manager", "smoke", "_codex-live-move-candidate.mjs");
writeFileSync(join(seatDir, "fake"), FAKE);
writeFileSync(join(seatDir, "log"), log);
writeFileSync(join(bin, "codex"), `#!/bin/sh\nexport FAKE_CODEX_ROLLOUT=1\nexport FAKE_CODEX_SETTINGS_HOLD="${settingsHold}"\nexport FAKE_CODEX_SETTINGS_APPLIED="${settingsApplied}"\nexport FAKE_CODEX_STARTUP_HOLD="${startupHold}"\nexport FAKE_CODEX_CRASH_NOW="${crashNow}"\nexport FAKE_CODEX_CLOSE_SOCKET="${closeSocket}"\nexec "${process.execPath}" "${WRAPPER}" "${seatDir}" "$@"\n`);
chmodSync(join(bin, "codex"), 0o700);

const CURRENT_VERSION = (JSON.parse(readFileSync(join(repo, "extensions", "connector-codex", "package.json"), "utf8")) as { version: string }).version;
const olderHostVersion = olderHostRoot
  ? (JSON.parse(readFileSync(join(olderHostRoot, "package.json"), "utf8")) as { version: string }).version
  : undefined;
const bumpPatch = (base: string, delta: number): string => {
  const parts = base.split(".").map(Number);
  return `${parts[0]}.${parts[1]}.${(parts[2] ?? 0) + delta}`;
};
const V1 = olderHostVersion ?? CURRENT_VERSION;
const V2 = bumpPatch(V1, 1);
const V3 = bumpPatch(V1, 2);
const V4 = bumpPatch(V1, 3);
const V5 = bumpPatch(V1, 4);
const V6 = bumpPatch(V1, 5);
const V7 = bumpPatch(V1, 6);
const V8 = bumpPatch(V1, 7);
const V9 = bumpPatch(V1, 8);

const codexDistSrc = join(repo, "extensions", "connector-codex", "dist");
const codexRequire = createRequire(join(repo, "extensions", "connector-codex", "package.json"));
const esbuild = codexRequire("esbuild") as {
  build(options: Record<string, unknown>): Promise<unknown>;
};

async function bundleCodexWorkerForVersion(version: string, outfile: string, pauseHandoff: false | "entry" | "endpoint" = false): Promise<void> {
  await esbuild.build({
    entryPoints: [join(repo, "extensions", "connector-codex", "src", "host-worker.ts")],
    bundle: true,
    minifyWhitespace: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile,
    banner: {
      js: "import { createRequire as __cotalCreateRequire } from 'node:module'; const require = __cotalCreateRequire(import.meta.url);",
    },
    plugins: [
      {
        name: "stamp-connector-version",
        setup(build: { onLoad(opts: { filter: RegExp }, cb: () => { contents: string; loader: string }): void }) {
          build.onLoad({ filter: /version\.generated\.(?:js|ts)$/ }, () => ({
            contents: `export const CONNECTOR_VERSION = ${JSON.stringify(version)};\n`,
            loader: "js",
          }));
        },
      },
      ...(pauseHandoff ? [{
        name: "pause-handoff-observation",
        setup(build: { onLoad(opts: { filter: RegExp }, cb: (args: { path: string }) => { contents: string; loader: string }): void }) {
          build.onLoad({ filter: /host-worker\.ts$/ }, (args) => {
            const source = readFileSync(args.path, "utf8");
            const anchor = pauseHandoff === "entry" ? "async startFromHandoff(): Promise<void> {" : "      await agent.waitUntilAgentEndpoint(MESH_READY_TIMEOUT_MS);";
            const matches = source.split(anchor).length - 1;
            if (matches !== 1) throw new Error(`pause-handoff anchor ${JSON.stringify(anchor)} matched ${matches} times for mode ${pauseHandoff}`);
            return {
              contents: source.replace(
                anchor,
                pauseHandoff === "entry" ? `async startFromHandoff(): Promise<void> {
      const entered = ${JSON.stringify(handoffEntered)}, release = ${JSON.stringify(handoffRelease)};
      if (entered && release) { const fs = await import("node:fs"); fs.writeFileSync(entered, ""); while (!fs.existsSync(release)) await new Promise(done => setTimeout(done, 25)); }`
                  : `      await agent.waitUntilAgentEndpoint(MESH_READY_TIMEOUT_MS);
      { const entered = ${JSON.stringify(handoffEntered)}, release = ${JSON.stringify(handoffRelease)}; const fs = await import("node:fs"); fs.writeFileSync(entered, ""); while (!fs.existsSync(release)) await new Promise(done => setTimeout(done, 25)); }`,
              ),
              loader: "ts",
            };
          });
        },
      }] : []),
    ],
  });
  chmodSync(outfile, 0o600);
}

async function bundleSocketPauseHost(outfile: string): Promise<void> {
  await esbuild.build({
    entryPoints: [join(repo, "extensions", "connector-codex", "src", "host-main.ts")],
    bundle: true,
    minifyWhitespace: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile,
    banner: {
      js: "import { createRequire as __cotalCreateRequire } from 'node:module'; const require = __cotalCreateRequire(import.meta.url);",
    },
    plugins: [{
      name: "pause-observed-socket-close",
      setup(build: { onLoad(opts: { filter: RegExp }, cb: (args: { path: string }) => { contents: string; loader: string }): void }) {
        build.onLoad({ filter: /app-server\.ts$/ }, (args) => ({
          contents: readFileSync(args.path, "utf8").replace("      ws.on(\"close\", () => {", `      ws.on("close", async () => {
        { const fs = await import("node:fs"); fs.appendFileSync(${JSON.stringify(socketCloseObserved)}, "1\\n"); while (!fs.existsSync(${JSON.stringify(socketCloseRelease)})) await new Promise(done => setTimeout(done, 25)); }`),
          loader: "ts",
        }));
      },
    }],
  });
  chmodSync(outfile, 0o600);
}

async function bundleFinalizePauseHost(outfile: string): Promise<void> {
  await esbuild.build({
    entryPoints: [join(repo, "extensions", "connector-codex", "src", "host-main.ts")],
    bundle: true,
    minifyWhitespace: true,
    platform: "node",
    format: "esm",
    target: "node20",
    outfile,
    banner: {
      js: "import { createRequire as __cotalCreateRequire } from 'node:module'; const require = __cotalCreateRequire(import.meta.url);",
    },
    plugins: [{
      name: "pause-child-finalization",
      setup(build: { onLoad(opts: { filter: RegExp }, cb: (args: { path: string }) => { contents: string; loader: string }): void }) {
        build.onLoad({ filter: /app-server\.ts$/ }, (args) => ({
          contents: readFileSync(args.path, "utf8")
            .replace("      ws.on(\"close\", () => {", `      ws.on("close", () => {
        require("node:fs").appendFileSync(${JSON.stringify(socketCloseObserved)}, "1\\n");`)
            .replace(
            `    child.on("exit", (code, signal) => this.finalizeChild(code ?? (signal ? 1 : 0), child));
    child.on("close", (code, signal) => this.finalizeChild(code ?? (signal ? 1 : 0), child));`,
            `    let smokeFinalizeGate: Promise<void> | undefined;
    const smokeWaitToFinalize = () => smokeFinalizeGate ??= (async () => { const fs = await import("node:fs"); fs.appendFileSync(${JSON.stringify(childFinalizeObserved)}, "1\\n"); while (!fs.existsSync(${JSON.stringify(childFinalizeRelease)})) await new Promise(done => setTimeout(done, 25)); })();
    child.on("exit", (code, signal) => void smokeWaitToFinalize().then(() => this.finalizeChild(code ?? (signal ? 1 : 0), child)));
    child.on("close", (code, signal) => void smokeWaitToFinalize().then(() => this.finalizeChild(code ?? (signal ? 1 : 0), child)));`,
            ),
          loader: "ts",
        }));
      },
    }],
  });
  chmodSync(outfile, 0o600);
}

interface StagedSet {
  readonly verDir: string;
  readonly setRoot: string;
  readonly pkgDir: string;
  readonly workerPath: string;
  readonly workerSha256: string;
}

async function stageSeededSet(
  version: string,
  opts: {
    workerMode: "bundle" | "failing" | "symlink";
    source?: "seeded" | undefined;
    linkCore?: boolean;
    pauseHandoff?: false | "entry" | "endpoint";
  },
): Promise<StagedSet> {
  const verDir = join(setsDir, version);
  const setRoot = join(verDir, "cotal");
  const extDir = join(setRoot, "extensions");
  const nmDir = join(extDir, "node_modules");
  const scopeDir = join(nmDir, "@cotal-ai");
  const pkgDir = join(scopeDir, "connector-codex");
  const distDir = join(pkgDir, "dist");
  for (const d of [verDir, setRoot, extDir, nmDir, scopeDir, pkgDir, distDir]) {
    mkdirSync(d, { recursive: true, mode: 0o700 });
    chmodSync(d, 0o700);
  }
  for (const asset of ["docs-index.bin", "docs-bundle.bin", "host.js", "index.js"]) {
    const dst = join(distDir, asset);
    copyFileSync(join(codexDistSrc, asset), dst);
    chmodSync(dst, 0o600);
  }
  if (opts.linkCore) {
    symlinkSync(join(repo, "packages", "core"), join(scopeDir, "core"));
  }

  const workerPath = join(distDir, "host-worker.js");
  if (opts.workerMode === "bundle") {
    await bundleCodexWorkerForVersion(version, workerPath, opts.pauseHandoff ?? false);
  } else if (opts.workerMode === "failing") {
    const body = [
      "export const WORKER_API_VERSION = 1;",
      `export const connectorVersion = () => ${JSON.stringify(version)};`,
      "export function createCodexWorker() {",
      "  return {",
      `    version: ${JSON.stringify(version)},`,
      "    agent: { connected: false },",
      "    quiesced: false,",
      "    async startFromHandoff() { throw new Error('simulated transient start failure'); },",
      "    async abortSwap() {},",
      "    detachDriver() {},",
      "  };",
      "}",
      "",
    ].join("\n");
    writeFileSync(workerPath, body, { mode: 0o600 });
  } else {
    const realTarget = join(distDir, "real-worker.js");
    writeFileSync(realTarget, `export const WORKER_API_VERSION = 1;\nexport const connectorVersion = () => ${JSON.stringify(version)};\n`, { mode: 0o600 });
    symlinkSync(realTarget, workerPath);
  }

  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "@cotal-ai/connector-codex", version, type: "module", main: "./dist/index.js" }),
    { mode: 0o600 },
  );
  const manifestSource = "source" in opts ? opts.source : "seeded";
  writeFileSync(
    join(extDir, "extensions.json"),
    JSON.stringify({
      extensions: [
        {
          pkg: "@cotal-ai/connector-codex",
          version,
          ...(manifestSource ? { source: manifestSource } : {}),
          commands: [],
          provides: [{ kind: "connector", name: "codex" }],
        },
      ],
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(verDir, "selection.json"), JSON.stringify({ version, entry: ENTRY_ID }), { mode: 0o600 });
  const workerSha256 = createHash("sha256").update(readFileSync(workerPath)).digest("hex");
  return { verDir, setRoot, pkgDir, workerPath, workerSha256 };
}

/** A published host and first worker, with only its launch descriptor bound to current core; not a fully stock installation. */
function stagePublishedSet(packageRoot: string, version: string): StagedSet {
  const sourceDist = join(packageRoot, "dist");
  for (const required of ["host.js", "host-worker.js", "index.js"]) {
    if (!existsSync(join(sourceDist, required))) throw new Error(`published Codex connector is missing dist/${required}`);
  }
  const verDir = join(setsDir, version);
  const setRoot = join(verDir, "cotal");
  const extDir = join(setRoot, "extensions");
  const scopeDir = join(extDir, "node_modules", "@cotal-ai");
  const pkgDir = join(scopeDir, "connector-codex");
  mkdirSync(pkgDir, { recursive: true, mode: 0o700 });
  cpSync(sourceDist, join(pkgDir, "dist"), { recursive: true });
  copyFileSync(join(packageRoot, "package.json"), join(pkgDir, "package.json"));
  // Only index.js externalizes core; bind its descriptor registration into the Manager's current registry.
  symlinkSync(join(repo, "packages", "core"), join(scopeDir, "core"));
  writeFileSync(join(extDir, "extensions.json"), JSON.stringify({ extensions: [{
    pkg: "@cotal-ai/connector-codex", version, source: "seeded", commands: [],
    provides: [{ kind: "connector", name: "codex" }],
  }] }), { mode: 0o600 });
  writeFileSync(join(verDir, "selection.json"), JSON.stringify({ version, entry: ENTRY_ID }), { mode: 0o600 });
  const workerPath = join(pkgDir, "dist", "host-worker.js");
  const workerSha256 = createHash("sha256").update(readFileSync(workerPath)).digest("hex");
  return { verDir, setRoot, pkgDir, workerPath, workerSha256 };
}

function stageCandidateManager(version: string): string {
  const dir = join(root, "candidate-manager");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  cpSync(join(repo, "implementations", "manager", "dist"), join(dir, "dist"), { recursive: true });
  const pkg = JSON.parse(readFileSync(join(repo, "implementations", "manager", "package.json"), "utf8")) as Record<string, unknown>;
  writeFileSync(join(dir, "package.json"), JSON.stringify({ ...pkg, version }, null, 2), { mode: 0o600 });
  symlinkSync(join(repo, "implementations", "manager", "node_modules"), join(dir, "node_modules"));
  return join(dir, "dist", "index.js");
}

const setV1 = olderHostRoot
  ? stagePublishedSet(olderHostRoot, V1)
  : await stageSeededSet(V1, { workerMode: "bundle", linkCore: true });
if (observePermissionGap === "6") {
  if (olderHostRoot) throw new Error("permission gap 6 needs the current staged host");
  await bundleSocketPauseHost(join(setV1.pkgDir, "dist", "host.js"));
}
if (observePermissionGap === "7") {
  if (olderHostRoot) throw new Error("permission gap 7 needs the current staged host");
  await bundleFinalizePauseHost(join(setV1.pkgDir, "dist", "host.js"));
}
const setV2 = await stageSeededSet(V2, { workerMode: "bundle" });
const setV3 = await stageSeededSet(V3, { workerMode: "bundle" });
const setV4 = await stageSeededSet(V4, { workerMode: "bundle" });
const setV5Fail = await stageSeededSet(V5, { workerMode: "failing" });
const setV6Symlink = await stageSeededSet(V6, { workerMode: "symlink" });
const setV7Unseeded = await stageSeededSet(V7, { workerMode: "bundle", source: undefined });
const setV8 = await stageSeededSet(V8, { workerMode: "bundle" });
const setV9Fail = await stageSeededSet(V9, { workerMode: "failing" });
const V10 = bumpPatch(V1, 9);
const V11 = bumpPatch(V1, 10);
const V12 = bumpPatch(V1, 11);
const V13 = bumpPatch(V1, 12);
const setV10 = await stageSeededSet(V10, { workerMode: "bundle" });
const setV11Paused = await stageSeededSet(V11, { workerMode: "bundle", pauseHandoff: "entry" });
const setV12 = await stageSeededSet(V12, { workerMode: "bundle" });
const setV13EndpointPaused = await stageSeededSet(V13, { workerMode: "bundle", pauseHandoff: "endpoint" });
const candidateManagerEntry = stageCandidateManager(V2);

// Register the Codex connector from the real V1 seeded set so `standin` launches with a real seeded trust anchor.
await import(pathToFileURL(join(setV1.pkgDir, "dist", "index.js")).href);

// Scrub ambient COTAL_* at module scope before any spawn so children never inherit operator state.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
Object.assign(process.env, {
  HOME: home,
  USERPROFILE: home,
  COTAL_HOME: join(root, "cotal-home"),
  COTAL_SEAT_ROOT: custodyRoot,
  XDG_CONFIG_HOME: setV1.verDir,
  COTAL_CODEX_TUI: "0",
  FAKE_CODEX_ROLLOUT: "1",
  FAKE_CODEX_SETTINGS_HOLD: settingsHold,
  FAKE_CODEX_SETTINGS_APPLIED: settingsApplied,
  FAKE_CODEX_STARTUP_HOLD: startupHold,
  FAKE_CODEX_CRASH_NOW: crashNow,
  COTAL_SMOKE_HANDOFF_ENTERED: handoffEntered,
  COTAL_SMOKE_HANDOFF_RELEASE: handoffRelease,
  PATH: [bin, process.env.PATH ?? ""].join(delimiter),
});

let passed = 0;
let failed = 0;
const check = (label: string, ok: boolean, detail?: string): void => {
  console.log(`${ok ? "PASS" : "FAIL"} ${label}${detail ? ` (${detail})` : ""}`);
  if (ok) passed++;
  else failed++;
};
const notReached = (label: string, reason: string): void => {
  console.log(`NOT REACHED ${label} (${reason})`);
};
const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
async function until(probe: () => boolean | Promise<boolean>, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(75)) if (await probe()) return true;
  return probe();
}

interface ManagerInternals {
  runtime: Runtime;
  agents: Map<string, { name: string; id: string; lifecycleUid: string; control?: ControlEndpoint; handle: { reference?: RuntimeReference } }>;
  managerStatusData(ownerFilter?: string): ManagerStatus;
}
const internals = (m: Manager): ManagerInternals => m as unknown as ManagerInternals;

type JournalRow = {
  ev: string;
  pid?: number;
  argv?: string[];
  method?: string;
  thread?: string;
  cotalLeak?: string[];
  params?: { threadId?: string; input?: Array<{ text?: string }> };
  startupHold?: boolean;
  crashNow?: boolean;
};
const journal = (): JournalRow[] =>
  existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as JournalRow) : [];

function appServerInfo(): { pid: number; url: string; threadId: string } | undefined {
  let pid: number | undefined;
  let url: string | undefined;
  let threadId: string | undefined;
  for (const row of journal()) {
    if (row.ev === "argv" && row.pid !== undefined && row.argv?.includes("--listen")) {
      pid = row.pid;
      const idx = row.argv.findIndex((w, i) => w === "-c" && row.argv![i + 1]?.startsWith("mcp_servers.cotal.url="));
      if (idx >= 0) url = row.argv[idx + 1]!.slice("mcp_servers.cotal.url=".length).replace(/^"|"$/g, "");
    }
    if (row.ev === "rollout" && typeof row.thread === "string") threadId = row.thread;
    if (row.ev === "recv" && (row.method === "thread/start" || row.method === "thread/resume") && typeof row.params?.threadId === "string") {
      threadId = row.params.threadId;
    }
  }
  return pid !== undefined && url !== undefined ? { pid, url, threadId: threadId ?? "t_fake" } : undefined;
}

function countDelivered(marker: string): number {
  const rows = journal();
  let count = 0;
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    if (row.ev !== "recv" || (row.method !== "turn/start" && row.method !== "turn/steer")) continue;
    if (!(row.params?.input ?? []).some((part) => part.text?.includes(marker))) continue;
    if (row.method === "turn/steer" && rows[i + 1]?.ev === "steerRefused") continue;
    count++;
  }
  return count;
}

const commandLabel = (state: CommandState): string => "code" in state ? `${state.kind}/${state.code}` : state.kind;
const commandPrincipal = (row: Presence): EpPrincipal | undefined => {
  // Static/dev seats use their bare actor id on presence, under DEV_OWNER on principal routes.
  const principal = parsePrincipalKey(row.card.id) ?? { owner: DEV_OWNER, actor: row.card.id };
  return principal && row.lifecycleUid && row.runtime
    ? { ...principal, uid: row.lifecycleUid, runtimeId: row.runtime.id }
    : undefined;
};

async function queueCommand(mesh: Mesh, row: Presence, name: string, args: string): Promise<{ id?: string; label: string }> {
  const principal = commandPrincipal(row);
  if (!principal) return { label: "unaddressable" };
  let queued: EndpointReply;
  try { queued = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "command", authority: "owner", args: { target: "command", name, args }, deadlineMs: 15_000 }); }
  catch (error) { return { label: `threw:${(error as Error).message}` }; }
  if (!queued.ok) return { label: `${queued.error.code}/${queued.error.outcome ?? "-"}` };
  const id = (queued.data as { id?: unknown }).id;
  return typeof id === "string" ? { id, label: "queued" } : { label: "no-id" };
}

async function commandState(mesh: Mesh, row: Presence, id: string | undefined): Promise<string> {
  const principal = commandPrincipal(row);
  if (!principal || !id) return "unaddressable";
  try {
    const read = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "command-state", authority: "owner", args: { id }, deadlineMs: 15_000 });
    return read.ok ? commandLabel((read.data as { state: CommandState }).state) : `${read.error.code}/${read.error.outcome ?? "-"}`;
  } catch (error) { return `threw:${(error as Error).message}`; }
}

async function finalCommandState(mesh: Mesh, row: Presence, id: string | undefined, ms = 15_000): Promise<string> {
  let state = await commandState(mesh, row, id);
  for (const end = Date.now() + ms; (state === "queued" || state === "taken") && Date.now() < end; state = await commandState(mesh, row, id)) await wait(50);
  return state;
}

async function setOption(mesh: Mesh, row: Presence, id: string, value: string): Promise<string> {
  const principal = commandPrincipal(row);
  if (!principal) return "unaddressable";
  try {
    const reply = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "set-option", authority: "owner",
      args: { id, value }, deadlineMs: 15_000 });
    return reply.ok ? "ok" : `${reply.error.code}/${reply.error.outcome ?? "-"}`;
  } catch (error) { return `threw:${(error as Error).message}`; }
}

async function queueTurn(mesh: Mesh, row: Presence, text: string): Promise<string> {
  const principal = commandPrincipal(row);
  if (!principal) return "unaddressable";
  try {
    const reply = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "turn", authority: "owner",
      args: { text }, deadlineMs: 15_000 });
    return reply.ok ? "queued" : `${reply.error.code}/${reply.error.outcome ?? "-"}`;
  } catch (error) { return `threw:${(error as Error).message}`; }
}

async function setOptionDetail(mesh: Mesh, row: Presence, id: string, value: string): Promise<{ verdict: string; message?: string; elapsedMs: number }> {
  const principal = commandPrincipal(row);
  if (!principal) return { verdict: "unaddressable", elapsedMs: 0 };
  const started = Date.now();
  try {
    const reply = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "set-option", authority: "owner",
      args: { id, value }, deadlineMs: 15_000 });
    return reply.ok ? { verdict: "ok", elapsedMs: Date.now() - started }
      : { verdict: `${reply.error.code}/${reply.error.outcome ?? "-"}`, message: reply.error.message, elapsedMs: Date.now() - started };
  } catch (error) { return { verdict: `threw:${(error as Error).message}`, elapsedMs: Date.now() - started }; }
}

async function readOptionIds(mesh: Mesh, row: Presence): Promise<{ verdict: string; ids: string[] }> {
  const principal = commandPrincipal(row);
  if (!principal) return { verdict: "unaddressable", ids: [] };
  try {
    const reply = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "options", authority: "owner", args: {}, deadlineMs: 15_000 });
    if (!reply.ok) return { verdict: `${reply.error.code}/${reply.error.outcome ?? "-"}`, ids: [] };
    return { verdict: "ok", ids: ((reply.data as { options?: Array<{ id: string }> }).options ?? []).map((entry) => entry.id) };
  } catch (error) { return { verdict: `threw:${(error as Error).message}`, ids: [] }; }
}

async function readOption(mesh: Mesh, row: Presence, id: string): Promise<{ verdict: string; present?: boolean; value?: string | boolean; unsettled?: string | boolean }> {
  const principal = commandPrincipal(row);
  if (!principal) return { verdict: "unaddressable" };
  try {
    const reply = await mesh.caller.callPrincipal({ endpoint: AGENT_ENDPOINT, principal, command: "options", authority: "owner", args: {}, deadlineMs: 15_000 });
    if (!reply.ok) return { verdict: `${reply.error.code}/${reply.error.outcome ?? "-"}` };
    const option = (reply.data as { options?: Array<{ id: string; value: string | boolean; unsettled?: string | boolean }> }).options?.find((entry) => entry.id === id);
    return { verdict: "ok", present: option !== undefined, ...(option ? { value: option.value, ...(option.unsettled !== undefined ? { unsettled: option.unsettled } : {}) } : {}) };
  } catch (error) { return { verdict: `threw:${(error as Error).message}` }; }
}

type ToolAnswer = { tool?: string; http?: number; text?: string };
async function askStandIn(tools: readonly string[]): Promise<ToolAnswer[] | undefined> {
  const answersPath = join(seatDir, "answers.json");
  rmSync(answersPath, { force: true });
  writeFileSync(join(seatDir, "ask"), `${tools.join("\n")}\n`);
  if (!(await until(() => existsSync(answersPath), 15_000))) return undefined;
  try {
    return JSON.parse(readFileSync(answersPath, "utf8")) as ToolAnswer[];
  } catch {
    return undefined;
  }
}

function connectorVersionFrom(answers: readonly ToolAnswer[] | undefined): { value: string; source: "connector-stamp" | "docs-stamp" } | undefined {
  for (const a of answers ?? []) {
    if (a.tool === "cotal_connection_status" && typeof a.text === "string") {
      try {
        const v = (JSON.parse(a.text) as { connectorVersion?: unknown }).connectorVersion;
        if (typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v)) return { value: v, source: "connector-stamp" };
      } catch { /* non-JSON text */ }
    }
  }
  for (const a of answers ?? []) {
    if (a.tool === "cotal_orientation" && typeof a.text === "string") {
      const m = /^Cotal v(\d+\.\d+\.\d+)/m.exec(a.text);
      if (m) return { value: m[1]!, source: "docs-stamp" };
    }
  }
  return undefined;
}

function orientationAccessFrom(answers: readonly ToolAnswer[] | undefined): string | undefined {
  const text = answers?.find((a) => a.tool === "cotal_orientation")?.text;
  if (!text) return undefined;
  const match = /^Access — [^\n]+(?:\n  • [^\n]+)+/m.exec(text);
  return match?.[0];
}

function controlSecretPath(space: string, name: string, lifecycleUid: string): string {
  return agentLifecycleSecretFilePaths(root, space, name, lifecycleUid).control;
}

type Mesh = { space: string; servers: string; auth: SpaceAuth; peer: CotalEndpoint; caller: CotalEndpoint; close: () => Promise<void> };
async function openMesh(): Promise<Mesh> {
  const space = `codex-live-${randomUUID().slice(0, 8)}`;
  const auth = await createSpaceAuth(space);
  const broker = await bootBroker(auth);
  saveSpaceAuth(authDir(root), auth);
  const closers: Array<() => Promise<unknown>> = [() => broker.stop()];
  const close = async (): Promise<void> => { for (const step of closers) await step().catch(() => {}); };
  try {
    await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    const delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
    closers.unshift(() => delivery.stop());
    const provisioner = new CotalEndpoint({
      space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner"),
      card: { name: "prov", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false,
    });
    provisioner.on("error", () => {});
    await provisioner.start();
    closers.unshift(() => provisioner.stop());
    const peerId = newIdentity();
    const peerUid = mintLifecycleUid();
    const creds = await provisionAgent(provisioner, auth, peerId, {
      subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: peerUid,
    });
    const peer = new CotalEndpoint({
      space, servers: broker.servers, creds, lifecycleUid: peerUid,
      card: { id: peerId.id, name: "peer", kind: "agent" }, channels: ["general"], consume: false,
    });
    peer.on("error", () => {});
    await peer.start();
    closers.unshift(() => peer.stop());
    const callerId = newIdentity(), callerUid = mintLifecycleUid();
    const caller = new CotalEndpoint({
      space, servers: broker.servers, creds: await mintCreds(auth, callerId, "agent-caller", { lifecycleUid: callerUid }), lifecycleUid: callerUid,
      card: { id: callerId.id, name: "owner", kind: "endpoint" }, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
    });
    caller.on("error", () => {});
    await caller.start();
    closers.unshift(() => caller.stop());
    return { space, servers: broker.servers, auth, peer, caller, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function pendingDmCount(mesh: Mesh, seat: string): Promise<number> {
  const identity = readSeatRecord(root, mesh.space, seat)?.agent.identity;
  if (!identity) return -1;
  const [owner, actor] = identity.mode === "user" ? [identity.owner, identity.actor] : [DEV_OWNER, identity.id];
  const id = newIdentity();
  const nc = await connect({
    servers: mesh.servers,
    authenticator: credsAuthenticator(new TextEncoder().encode(await mintCreds(mesh.auth, id, "provisioner"))),
    inboxPrefix: `_INBOX_${id.id}`,
    maxReconnectAttempts: 0,
  });
  try {
    const info = await (await jetstreamManager(nc)).consumers.info(dmStream(mesh.space), dmDurable(owner, actor, identity.lifecycleUid));
    return info.num_pending + info.num_ack_pending;
  } finally {
    await nc.drain().catch(() => {});
  }
}

async function sendControl(ep: ControlEndpoint, frame: Record<string, unknown>, timeoutMs = 15_000): Promise<Record<string, unknown> | undefined> {
  try {
    const raw = await controlCall(ep, frame, { timeoutMs, maxReplyBytes: 64 * 1024 });
    return JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function isIntegrityRefusal(reply: Record<string, unknown> | undefined): boolean {
  if (!reply || reply.ok !== false) return false;
  const text = String(reply.error ?? reply.reason ?? "");
  return text.length > 0 && !/hook control is unsupported/i.test(text);
}

type CandidateChild = {
  proc: ChildProcess;
  adopted: boolean;
  adoptedControl?: ControlEndpoint;
  getStatus(): Promise<ManagerStatus>;
  getScreen(): Promise<string>;
  getSeatFacts(): Promise<{ hostPid?: number; lifecycleUid?: string }>;
  stopWithAgents(): Promise<void>;
  forceKill(): void;
};

async function startCandidateManagerProcess(opts: {
  entry: string;
  space: string;
  servers: string;
  workspaceRoot: string;
  seat: string;
  xdgConfigHome: string;
}): Promise<CandidateChild> {
  const proc = spawn(process.execPath, [CANDIDATE_HOST], {
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: {
      ...process.env,
      XDG_CONFIG_HOME: opts.xdgConfigHome,
      CANDIDATE_MANAGER_ENTRY: opts.entry,
      CANDIDATE_SPACE: opts.space,
      CANDIDATE_SERVERS: opts.servers,
      CANDIDATE_WORKSPACE_ROOT: opts.workspaceRoot,
      CANDIDATE_SEAT: opts.seat,
    },
  });
  proc.stdout?.resume();
  proc.stderr?.resume();

  const waitMsg = <T extends Record<string, unknown>>(kind: string, timeoutMs = 45_000): Promise<T> =>
    new Promise((resolveMsg, rejectMsg) => {
      const timer = setTimeout(() => { cleanup(); rejectMsg(new Error(`candidate manager timed out waiting for ${kind}`)); }, timeoutMs);
      const onMsg = (m: unknown) => {
        const msg = m as Record<string, unknown> | undefined;
        if (!msg || typeof msg !== "object") return;
        if (msg.kind === "error") { cleanup(); rejectMsg(new Error(String(msg.message ?? "candidate manager error"))); return; }
        if (msg.kind === kind) { cleanup(); resolveMsg(msg as T); }
      };
      const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
        cleanup();
        rejectMsg(new Error(`candidate manager exited before ${kind} (code=${String(code)} signal=${String(signal)})`));
      };
      const cleanup = () => {
        clearTimeout(timer);
        proc.off("message", onMsg);
        proc.off("exit", onExit);
      };
      proc.on("message", onMsg);
      proc.once("exit", onExit);
    });

  const ready = await waitMsg<{ kind: "ready"; adopted: boolean; adoptedControl?: ControlEndpoint }>("ready");
  return {
    proc,
    adopted: ready.adopted,
    adoptedControl: ready.adoptedControl,
    async getStatus(): Promise<ManagerStatus> {
      const p = waitMsg<{ kind: "status"; status: ManagerStatus }>("status", 15_000);
      proc.send!({ kind: "status" });
      return (await p).status;
    },
    async getScreen(): Promise<string> {
      const p = waitMsg<{ kind: "screen"; text: string }>("screen", 15_000);
      proc.send!({ kind: "screen" });
      return (await p).text;
    },
    async getSeatFacts(): Promise<{ hostPid?: number; lifecycleUid?: string }> {
      const p = waitMsg<{ kind: "seat-facts"; hostPid?: number; lifecycleUid?: string }>("seat-facts", 15_000);
      proc.send!({ kind: "seat-facts" });
      return p;
    },
    async stopWithAgents(): Promise<void> {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      const done = new Promise<void>((res) => proc.once("exit", () => res()));
      proc.send!({ kind: "stop" });
      await Promise.race([done, wait(25_000)]);
      if (proc.exitCode === null && proc.signalCode === null) {
        proc.kill("SIGKILL");
        await done;
      }
    },
    forceKill(): void {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill("SIGKILL"); } catch { /* gone */ }
      }
    },
  };
}

const rosterRow = (mesh: Mesh, seat: string): Presence | undefined => mesh.peer.getRoster().find((p) => p.card.name === seat);

const mesh = await openMesh();
const seat = "standin";
const custody = new CustodialPtyRuntime(custodyRoot);
let custodyRef: RuntimeReference | undefined;
let first: Manager | undefined;
let second: CandidateChild | undefined;

try {
  writeFileSync(
    join(root, ".cotal", "agents", `${seat}.md`),
    `---\nname: ${seat}\nrole: tester\nmodel: fake-model\nvariant: high\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nA stand-in.\n`,
  );

  first = new Manager({ space: mesh.space, servers: mesh.servers, runtime: "pty", workspaceRoot: root });
  await first.start();
  internals(first).runtime = custody;
  const started = await first.startAgent({ name: seat, agent: "codex", events: false, fixedOptions: { "approval-policy": ["never", "on-request"], sandbox: ["workspace-write", "read-only"] } });
  const joined = started.ok && (await until(() => rosterRow(mesh, seat)?.status === "idle", 40_000));
  check("control: seat-joined", joined, `startedOk=${started.ok} status=${rosterRow(mesh, seat)?.status ?? "none"}`);

  const beforeProc = appServerInfo();
  const beforeRow = rosterRow(mesh, seat);
  const liveFirst = internals(first).agents.get(seat);
  custodyRef = liveFirst?.handle.reference;
  const originalControl = liveFirst?.control;

  const beforeAnswers = joined ? await askStandIn(["cotal_connection_status", "cotal_orientation"]) : undefined;
  const beforeVer = connectorVersionFrom(beforeAnswers);
  const beforeAccess = orientationAccessFrom(beforeAnswers);
  const beforeControlVer = originalControl ? await sendControl(originalControl, { op: "version" }) : undefined;
  check(
    "control: connector-before-version",
    beforeVer?.value === V1 && beforeVer.source === "connector-stamp" && beforeProc !== undefined && beforeAccess !== undefined && beforeControlVer?.ok === true,
    `got=${beforeVer?.value ?? "none"} want=${V1} source=${beforeVer?.source ?? "none"} controlOk=${beforeControlVer?.ok === true}`,
  );

  const warmupMarker = `warmup-${randomUUID().slice(0, 8)}`;
  if (joined && beforeRow) {
    await mesh.peer.unicastAttributed(beforeRow.card.id, warmupMarker);
    await until(() => countDelivered(warmupMarker) === 1 && rosterRow(mesh, seat)?.status === "idle", 15_000);
  }
  check("control: initial-message-taken", countDelivered(warmupMarker) === 1, `delivered=${countDelivered(warmupMarker)}`);

  if (olderHostRoot) {
    const beforeVersion = beforeControlVer;
    const sourceHostSha256 = createHash("sha256").update(readFileSync(join(olderHostRoot, "dist", "host.js"))).digest("hex");
    const sourceWorkerSha256 = createHash("sha256").update(readFileSync(join(olderHostRoot, "dist", "host-worker.js"))).digest("hex");
    const launchedHostSha256 = createHash("sha256").update(readFileSync(join(setV1.pkgDir, "dist", "host.js"))).digest("hex");
    const launchedWorkerSha256 = createHash("sha256").update(readFileSync(setV1.workerPath)).digest("hex");
    let afterVersion: Record<string, unknown> | undefined;
    const swap = originalControl
      ? await sendControl(originalControl, { op: "upgrade-connector", targetVersion: V2, workerSha256: setV2.workerSha256 }, 25_000)
      : undefined;
    const marker = `older-host-after-swap-${randomUUID().slice(0, 8)}`;
    const afterSwapRow = rosterRow(mesh, seat);
    if (afterSwapRow) await mesh.peer.unicastAttributed(afterSwapRow.card.id, marker);
    const turnStarted = await until(() => countDelivered(marker) === 1 && rosterRow(mesh, seat)?.status === "idle", 15_000);
    await until(async () => {
      afterVersion = originalControl ? await sendControl(originalControl, { op: "version" }) : undefined;
      return afterVersion?.version === V2 && rosterRow(mesh, seat)?.status === "idle";
    }, 20_000);
    const permissionRow = rosterRow(mesh, seat);
    const beforeFirstSetting = permissionRow ? await readOptionIds(mesh, permissionRow) : { verdict: "unaddressable", ids: [] };
    const settingJournalAt = journal().length;
    const firstSettingAnswer = permissionRow ? await setOptionDetail(mesh, permissionRow, "sandbox", "read-only") : { verdict: "unaddressable", elapsedMs: 0 };
    const afterFirstSetting = permissionRow ? await readOptionIds(mesh, permissionRow) : { verdict: "unaddressable", ids: [] };
    const firstSettingOrder = journal().slice(settingJournalAt).filter((entry) => entry.ev === "settingsReply" || entry.ev === "settingsNotify").map((entry) => entry.ev);
    const firstSetting = firstSettingAnswer.verdict;
    const secondSetting = permissionRow ? await setOption(mesh, permissionRow, "sandbox", "workspace-write") : "unaddressable";
    const settingsRead = permissionRow ? await readOption(mesh, permissionRow, "sandbox") : { verdict: "unaddressable" };
    const firstPermission = permissionRow ? await queueCommand(mesh, permissionRow, "permissions", "approval-policy on-request") : { label: "unaddressable" };
    const firstPermissionState = permissionRow ? await finalCommandState(mesh, permissionRow, firstPermission.id) : "unaddressable";
    const secondPermission = permissionRow ? await queueCommand(mesh, permissionRow, "permissions", "approval-policy never") : { label: "unaddressable" };
    const secondPermissionState = permissionRow ? await finalCommandState(mesh, permissionRow, secondPermission.id) : "unaddressable";
    const permissionRead = permissionRow ? await readOption(mesh, permissionRow, "approval-policy") : { verdict: "unaddressable" };
    writeFileSync(settingsHold, "hold");
    rmSync(settingsApplied, { force: true });
    const ambiguousSettingPromise = permissionRow ? setOption(mesh, permissionRow, "sandbox", "read-only") : Promise.resolve("unaddressable");
    const ambiguousSettingApplied = await until(() => existsSync(settingsApplied), 5_000);
    const ambiguousSetting = await ambiguousSettingPromise;
    const ambiguousSettingRead = permissionRow ? await readOption(mesh, permissionRow, "sandbox") : { verdict: "unaddressable" };
    rmSync(settingsHold, { force: true });
    let ambiguousSettingAfterAnswer = { verdict: "unaddressable" } as Awaited<ReturnType<typeof readOption>>;
    const ambiguousSettingAnswered = permissionRow !== undefined && await until(async () => {
      ambiguousSettingAfterAnswer = await readOption(mesh, permissionRow, "sandbox");
      return ambiguousSettingAfterAnswer.value === "read-only" && ambiguousSettingAfterAnswer.unsettled === "read-only";
    }, 5_000);
    const ambiguousSettingSecond = permissionRow ? await setOption(mesh, permissionRow, "sandbox", "workspace-write") : "unaddressable";
    writeFileSync(settingsHold, "hold");
    rmSync(settingsApplied, { force: true });
    const ambiguousPermission = permissionRow ? await queueCommand(mesh, permissionRow, "permissions", "approval-policy on-request") : { label: "unaddressable" };
    const ambiguousPermissionApplied = await until(() => existsSync(settingsApplied), 5_000);
    const ambiguousPermissionState = permissionRow ? await finalCommandState(mesh, permissionRow, ambiguousPermission.id) : "unaddressable";
    const ambiguousPermissionRead = permissionRow ? await readOption(mesh, permissionRow, "approval-policy") : { verdict: "unaddressable" };
    rmSync(settingsHold, { force: true });
    let ambiguousPermissionAfterAnswer = { verdict: "unaddressable" } as Awaited<ReturnType<typeof readOption>>;
    const ambiguousPermissionAnswered = permissionRow !== undefined && await until(async () => {
      ambiguousPermissionAfterAnswer = await readOption(mesh, permissionRow, "approval-policy");
      return ambiguousPermissionAfterAnswer.value === "on-request" && ambiguousPermissionAfterAnswer.unsettled === "on-request";
    }, 5_000);
    const ambiguousPermissionSecond = permissionRow ? await queueCommand(mesh, permissionRow, "permissions", "approval-policy never") : { label: "unaddressable" };
    const ambiguousPermissionSecondState = permissionRow ? await finalCommandState(mesh, permissionRow, ambiguousPermissionSecond.id) : "unaddressable";
    const afterAmbiguous = rosterRow(mesh, seat);
    const afterMarker = `older-host-after-ambiguous-${randomUUID().slice(0, 8)}`;
    if (afterAmbiguous) await mesh.peer.unicastAttributed(afterAmbiguous.card.id, afterMarker);
    const afterTurnStarted = await until(() => countDelivered(afterMarker) === 1, 15_000);
    const facts = { swap, beforeVersion, afterVersion, status: rosterRow(mesh, seat)?.status ?? "none",
      descriptorCore: "current (not a fully stock installation)", sourceHostSha256, launchedHostSha256, sourceWorkerSha256, launchedWorkerSha256, marker, turnStarted,
      beforeFirstSetting, firstSettingAnswer, afterFirstSetting, firstSettingOrder, firstSetting, secondSetting, settingsRead, firstPermission: firstPermission.label, firstPermissionState,
      secondPermission: secondPermission.label, secondPermissionState, permissionRead,
      ambiguousSettingApplied, ambiguousSetting, ambiguousSettingRead, ambiguousSettingAnswered, ambiguousSettingAfterAnswer, ambiguousSettingSecond,
      ambiguousPermission: ambiguousPermission.label, ambiguousPermissionApplied, ambiguousPermissionState,
      ambiguousPermissionRead, ambiguousPermissionAnswered, ambiguousPermissionAfterAnswer,
      ambiguousPermissionSecond: ambiguousPermissionSecond.label, ambiguousPermissionSecondState,
      noHoldCondition: afterAmbiguous?.condition?.source !== "permission-write-unresolved", afterMarker, afterTurnStarted };
    if (observeOlderHost) console.log(`OBS G1 ${JSON.stringify(facts)}`);
    else check("published-older-host-upgrades-to-current-worker",
      swap?.ok === true && swap.version === V2 && beforeVersion?.version === V1
      && afterVersion?.version === V2 && facts.status === "idle"
      && sourceHostSha256 === launchedHostSha256 && sourceWorkerSha256 === launchedWorkerSha256
      && turnStarted && firstSetting === "ok" && secondSetting === "ok"
      && settingsRead.verdict === "ok" && settingsRead.value === "workspace-write" && settingsRead.unsettled === undefined
      && firstPermission.label === "queued" && firstPermissionState === "started"
      && secondPermission.label === "queued" && secondPermissionState === "started"
      && permissionRead.verdict === "ok" && permissionRead.value === "never" && permissionRead.unsettled === undefined
      && ambiguousSettingApplied && ambiguousSetting === "internal/unknown"
      && ambiguousSettingRead.verdict === "ok" && ambiguousSettingRead.unsettled === "read-only"
      && ambiguousSettingAnswered && ambiguousSettingAfterAnswer.value === "read-only" && ambiguousSettingAfterAnswer.unsettled === "read-only"
      && ambiguousSettingSecond === "failed-precondition/not-executed"
      && ambiguousPermission.label === "queued" && ambiguousPermissionApplied && ambiguousPermissionState === "unknown/internal"
      && ambiguousPermissionRead.verdict === "ok" && ambiguousPermissionRead.unsettled === "on-request"
      && ambiguousPermissionAnswered && ambiguousPermissionAfterAnswer.value === "on-request" && ambiguousPermissionAfterAnswer.unsettled === "on-request"
      && ambiguousPermissionSecond.label === "queued" && ambiguousPermissionSecondState === "refused/failed-precondition"
      && facts.noHoldCondition && afterTurnStarted, JSON.stringify(facts));
    console.log("OLDER HOST MODE: cells 1-8 NOT RUN");
  } else {
    // Release custody from V1 Manager and start the real V2 CandidateManager in its own Node process.
    await first.stop();
    first = undefined;
    second = await startCandidateManagerProcess({
      entry: candidateManagerEntry,
      space: mesh.space,
      servers: mesh.servers,
      workspaceRoot: root,
      seat,
      xdgConfigHome: setV2.verDir,
    });
  const afterAdoptProc = appServerInfo();
  const afterAdoptRow = rosterRow(mesh, seat);
  const samePid = beforeProc !== undefined && afterAdoptProc?.pid === beforeProc.pid;
  const sameThread = beforeProc !== undefined && afterAdoptProc?.threadId === beforeProc.threadId;
  const sameUid = beforeRow?.lifecycleUid !== undefined && afterAdoptRow?.lifecycleUid === beforeRow.lifecycleUid;
  const adoptedAlive = joined && second.adopted && samePid && sameThread && sameUid && afterAdoptRow?.status !== "offline";
  check(
    "control: seat-adopted-same-process",
    adoptedAlive,
    `adopted=${second.adopted} samePid=${samePid} sameThread=${sameThread} sameUid=${sameUid} status=${afterAdoptRow?.status ?? "none"}`,
  );

  if (!adoptedAlive || !beforeProc || !beforeRow?.lifecycleUid) {
    for (const label of [
      "connector-reports-candidate",
      "adopted-control-endpoint-preserved-and-shredded",
      "mid-turn-swap-completes-same-turn-and-acks-once",
      "cutover-gate-and-queued-messages-preserve-continuity",
      "in-flight-native-command-latches-swap-until-settled",
      "integrity-refuses-tampered-toctou-or-redirected-target",
      "rollback-and-event-driven-retry-no-new-status-fields",
      "permission-held-runtime-defers-upgrade-and-keeps-condition-during-sample",
    ]) {
      notReached(label, "setup or adoption control did not hold");
    }
  } else {
    const secretFile = controlSecretPath(mesh.space, seat, beforeRow.lifecycleUid);

    // Cell 1: V2 CandidateManager adopts seat and automatically moves connector V1 -> V2; stand-in reports V2.
    let afterCell1Answers: ToolAnswer[] | undefined;
    let afterCell1Ver: { value: string; source: "connector-stamp" | "docs-stamp" } | undefined;
    await until(async () => {
      afterCell1Answers = await askStandIn(["cotal_connection_status", "cotal_orientation"]);
      afterCell1Ver = connectorVersionFrom(afterCell1Answers);
      return afterCell1Ver?.value === V2;
    }, 20_000);
    const afterCell1Proc = appServerInfo();
    const afterCell1Row = rosterRow(mesh, seat);
    if (!afterCell1Ver) {
      notReached("connector-reports-candidate", "stand-in version read returned none");
    } else {
      check(
        "connector-reports-candidate",
        afterCell1Ver.value === V2 &&
          afterCell1Ver.source === "connector-stamp" &&
          afterCell1Proc?.pid === beforeProc.pid &&
          afterCell1Proc.threadId === beforeProc.threadId &&
          afterCell1Row?.lifecycleUid === beforeRow.lifecycleUid,
        `got=${afterCell1Ver.value} want=${V2} source=${afterCell1Ver.source} samePid=${afterCell1Proc?.pid === beforeProc.pid} sameThread=${afterCell1Proc?.threadId === beforeProc.threadId}`,
      );
    }

    // Cell 2: retained `.control` record beside actorToken (0600, non-symlink, proven at adoption, shredded on retire).
    const secretStat = lstatSync(secretFile, { throwIfNoEntry: false });
    const secretPrivate = !!secretStat && secretStat.isFile() && !secretStat.isSymbolicLink() && (secretStat.mode & 0o077) === 0;
    const adoptedControl = second.adoptedControl;
    const adoptedVersion = adoptedControl ? await sendControl(adoptedControl, { op: "version" }) : undefined;
    const adoptedSession = adoptedControl ? await sendControl(adoptedControl, { op: "session" }) : undefined;
    check(
      "adopted-control-endpoint-preserved-and-shredded",
      secretPrivate &&
        adoptedControl !== undefined &&
        adoptedVersion?.ok === true &&
        adoptedVersion.version === V2 &&
        adoptedSession?.ok === true &&
        adoptedSession.sessionId === beforeProc.threadId,
      `record=${secretPrivate} adoptedControl=${adoptedControl !== undefined} controlVer=${String(adoptedVersion?.version ?? "none")}`,
    );

    const activeControl = adoptedControl ?? originalControl;

    if (observePermissionGap === "2" && activeControl) {
      const row = rosterRow(mesh, seat);
      const beforeSetFacts = await second.getSeatFacts();
      writeFileSync(settingsHold, "hold");
      rmSync(settingsApplied, { force: true });
      const settingsAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
      const setUnknown = row ? setOption(mesh, row, "sandbox", "read-only") : Promise.resolve("unaddressable");
      const setSent = await until(() => existsSync(settingsApplied), 5_000);
      const setFirst = await setUnknown;
      const setUpgrade = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V8, workerSha256: setV8.workerSha256 }, 25_000);
      const setHeldVersion = await sendControl(activeControl, { op: "version" });
      const setHeldRead = row ? await readOption(mesh, row, "sandbox") : { verdict: "unaddressable" };
      const setHeldRetry = row ? await setOption(mesh, row, "sandbox", "workspace-write") : "unaddressable";
      const setHeldWrites = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(settingsAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.sandboxPolicy !== undefined);
      rmSync(settingsHold, { force: true });
      const setAdvanced = await until(async () => (await sendControl(activeControl, { op: "version" }))?.version === V8, 20_000);
      const afterSetUpgrade = rosterRow(mesh, seat);
      const afterSetFacts = await second.getSeatFacts();
      const setWrites = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(settingsAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.sandboxPolicy !== undefined);
      check("permission set-option late settlement automatically completes its latched upgrade without a duplicate write",
        setSent && setFirst === "internal/unknown" && setUpgrade?.latched === true && setHeldVersion?.version === V2
        && setHeldRead.verdict === "ok" && setHeldRead.unsettled === "read-only"
        && setHeldRetry === "failed-precondition/not-executed" && setHeldWrites.length === 1
        && setAdvanced && setWrites.length === 1,
        `sent=${setSent} first=${setFirst} latched=${String(setUpgrade?.latched)} held=${String(setHeldVersion?.version)} read=${JSON.stringify(setHeldRead)} retry=${setHeldRetry} heldWrites=${setHeldWrites.length} advanced=${setAdvanced} writes=${setWrites.length}`);

      const beforeRollback = rosterRow(mesh, seat);
      const beforeRollbackFacts = await second.getSeatFacts();
      const rollback = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V9, workerSha256: setV9Fail.workerSha256 }, 25_000);
      const afterRollback = rosterRow(mesh, seat);
      const afterRollbackFacts = await second.getSeatFacts();
      const rollbackVersion = await sendControl(activeControl, { op: "version" });
      const rollbackRead = afterRollback ? await readOption(mesh, afterRollback, "sandbox") : { verdict: "unaddressable" };
      const rollbackMarker = `permission-rollback-${randomUUID().slice(0, 8)}`;
      if (afterRollback) await mesh.peer.unicastAttributed(afterRollback.card.id, rollbackMarker);
      const rollbackServed = await until(() => countDelivered(rollbackMarker) === 1 && rosterRow(mesh, seat)?.status === "idle", 15_000);
      const rollbackError = typeof rollback?.error === "string" ? rollback.error : "";
      const rolledBack = rollback?.ok === false && rollbackError.includes("live connector swap rolled back:")
        && rollbackError.includes("simulated transient start failure");
      check("the failed candidate rolls back to V8 and freshly serves settings and a turn",
        rolledBack && rollbackVersion?.version === V8 && rollbackRead.verdict === "ok" && rollbackServed,
        `rolledBack=${rolledBack} version=${String(rollbackVersion?.version)} options=${rollbackRead.verdict} turn=${rollbackServed}`);
      console.log(`OBS F2-runtime-continuity ${JSON.stringify({
        commit: {
          beforeIdDefined: row?.runtime?.id !== undefined, afterIdDefined: afterSetUpgrade?.runtime?.id !== undefined,
          idsEqual: row?.runtime?.id === afterSetUpgrade?.runtime?.id,
          beforeStartDefined: row?.runtime?.startedAt !== undefined, afterStartDefined: afterSetUpgrade?.runtime?.startedAt !== undefined,
          startsEqual: row?.runtime?.startedAt !== undefined && afterSetUpgrade?.runtime?.startedAt !== undefined
            && row.runtime.startedAt === afterSetUpgrade.runtime.startedAt,
          beforeHostPidDefined: beforeSetFacts.hostPid !== undefined, afterHostPidDefined: afterSetFacts.hostPid !== undefined,
          hostPidsEqual: beforeSetFacts.hostPid === afterSetFacts.hostPid,
          beforeLifecycleDefined: row?.lifecycleUid !== undefined, afterLifecycleDefined: afterSetUpgrade?.lifecycleUid !== undefined,
          lifecyclesEqual: row?.lifecycleUid !== undefined && afterSetUpgrade?.lifecycleUid !== undefined
            && beforeSetFacts.lifecycleUid !== undefined && afterSetFacts.lifecycleUid !== undefined
            && row.lifecycleUid === afterSetUpgrade.lifecycleUid && beforeSetFacts.lifecycleUid === afterSetFacts.lifecycleUid,
        },
        rollback: {
          rolledBack,
          oldVersionVisible: rollbackVersion?.version === V8,
          freshOptionsServed: rollbackRead.verdict === "ok",
          freshTurnServed: rollbackServed,
          beforeIdDefined: beforeRollback?.runtime?.id !== undefined, afterIdDefined: afterRollback?.runtime?.id !== undefined,
          idsEqual: beforeRollback?.runtime?.id === afterRollback?.runtime?.id,
          beforeStartDefined: beforeRollback?.runtime?.startedAt !== undefined, afterStartDefined: afterRollback?.runtime?.startedAt !== undefined,
          startsEqual: beforeRollback?.runtime?.startedAt !== undefined && afterRollback?.runtime?.startedAt !== undefined
            && beforeRollback.runtime.startedAt === afterRollback.runtime.startedAt,
          beforeHostPidDefined: beforeRollbackFacts.hostPid !== undefined, afterHostPidDefined: afterRollbackFacts.hostPid !== undefined,
          hostPidsEqual: beforeRollbackFacts.hostPid === afterRollbackFacts.hostPid,
          beforeLifecycleDefined: beforeRollback?.lifecycleUid !== undefined, afterLifecycleDefined: afterRollback?.lifecycleUid !== undefined,
          lifecyclesEqual: beforeRollback?.lifecycleUid !== undefined && afterRollback?.lifecycleUid !== undefined
            && beforeRollbackFacts.lifecycleUid !== undefined && afterRollbackFacts.lifecycleUid !== undefined
            && beforeRollback.lifecycleUid === afterRollback.lifecycleUid
            && beforeRollbackFacts.lifecycleUid === afterRollbackFacts.lifecycleUid,
        },
      })}`);

      writeFileSync(settingsHold, "hold");
      rmSync(settingsApplied, { force: true });
      const commandRow = rosterRow(mesh, seat);
      const commandSettingsAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
      const commandUnknown = commandRow ? await queueCommand(mesh, commandRow, "permissions", "approval-policy on-request") : { label: "unaddressable" };
      const commandSent = await until(() => existsSync(settingsApplied), 5_000);
      const commandFirst = commandRow ? await finalCommandState(mesh, commandRow, commandUnknown.id) : "unaddressable";
      const commandUpgrade = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V10, workerSha256: setV10.workerSha256 }, 25_000);
      const commandHeldVersion = await sendControl(activeControl, { op: "version" });
      const commandHeldRead = commandRow ? await readOption(mesh, commandRow, "approval-policy") : { verdict: "unaddressable" };
      const commandHeldRetry = commandRow ? await queueCommand(mesh, commandRow, "permissions", "approval-policy never") : { label: "unaddressable" };
      const commandHeldRetryState = commandRow ? await finalCommandState(mesh, commandRow, commandHeldRetry.id) : "unaddressable";
      const commandHeldWrites = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(commandSettingsAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.approvalPolicy !== undefined);
      rmSync(settingsHold, { force: true });
      const commandAdvanced = await until(async () => (await sendControl(activeControl, { op: "version" }))?.version === V10, 20_000);
      const commandWrites = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(commandSettingsAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.approvalPolicy !== undefined);
      check("permission command late settlement automatically completes its latched upgrade without a duplicate write",
        commandSent && commandUnknown.label === "queued" && commandFirst === "unknown/internal"
        && commandUpgrade?.latched === true && commandHeldVersion?.version === V8
        && commandHeldRead.verdict === "ok" && commandHeldRead.unsettled === "on-request"
        && commandHeldRetry.label === "queued" && commandHeldRetryState === "refused/failed-precondition"
        && commandHeldWrites.length === 1 && commandAdvanced && commandWrites.length === 1,
        `sent=${commandSent} command=${commandUnknown.label} first=${commandFirst} latched=${String(commandUpgrade?.latched)} held=${String(commandHeldVersion?.version)} read=${JSON.stringify(commandHeldRead)} retry=${commandHeldRetry.label}/${commandHeldRetryState} heldWrites=${commandHeldWrites.length} advanced=${commandAdvanced} writes=${commandWrites.length}`);

      writeFileSync(settingsHold, "hold");
      rmSync(settingsApplied, { force: true });
      const neverRow = rosterRow(mesh, seat);
      const neverSettingsAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
      const neverWrite = neverRow ? setOption(mesh, neverRow, "sandbox", "workspace-write") : Promise.resolve("unaddressable");
      const neverSent = await until(() => existsSync(settingsApplied), 5_000);
      const neverFirst = await neverWrite;
      const neverUpgrade = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V12, workerSha256: setV12.workerSha256 }, 25_000);
      await wait(500);
      const neverHeldVersion = await sendControl(activeControl, { op: "version" });
      const neverWrites = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(neverSettingsAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.sandboxPolicy !== undefined);
      check("during a 500 ms sample, a never-answered permission write defers the connector upgrade and is not sent twice",
        neverSent && neverFirst === "internal/unknown" && neverUpgrade?.latched === true
        && neverHeldVersion?.version === V10 && neverWrites.length === 1,
        `sent=${neverSent} first=${neverFirst} latched=${String(neverUpgrade?.latched)} held=${String(neverHeldVersion?.version)} writes=${neverWrites.length}`);
      rmSync(settingsHold, { force: true });
    } else if (observePermissionGap === "1" && activeControl) {
      const switches = journal().findLast((entry) => entry.ev === "observationSwitches");
      const observeClosed = async (route: "set-option" | "permissions") => {
        const beforeCrash = rosterRow(mesh, seat);
        const crashes = journal().filter((entry) => entry.ev === "crashNow").length;
        rmSync(`${startupHold}.entered`, { force: true });
        writeFileSync(startupHold, "");
        writeFileSync(crashNow, "");
        const crashSeen = await until(() => journal().filter((entry) => entry.ev === "crashNow").length === crashes + 1, 5_000);
        const restartBlocked = await until(() => existsSync(`${startupHold}.entered`), 5_000);
        const down = crashSeen && restartBlocked;
        const hostState = await sendControl(activeControl, { op: "session" });
        const row = rosterRow(mesh, seat) ?? beforeCrash;
        let result: Record<string, unknown>;
        if (route === "set-option") {
          const answer = down && row ? await setOption(mesh, row, "sandbox", "read-only") : "not-sent";
          const read = down && row ? await readOption(mesh, row, "sandbox") : { verdict: "not-sent" };
          result = { route, crashSeen, down, restartBlocked, hostState, answer, read };
        } else {
          const command = down && row ? await queueCommand(mesh, row, "permissions", "approval-policy on-request") : { label: "not-sent" };
          const state = down && row ? await finalCommandState(mesh, row, command.id) : "not-sent";
          const read = down && row ? await readOption(mesh, row, "approval-policy") : { verdict: "not-sent" };
          result = { route, crashSeen, down, restartBlocked, hostState, command: command.label, state, read };
        }
        rmSync(startupHold, { force: true });
        return result;
      };
      const setOptionResult = await observeClosed("set-option");
      await until(() => rosterRow(mesh, seat)?.status === "idle", 20_000);
      const permissionsResult = await observeClosed("permissions");
      console.log(`OBS F1-bundled-closed-socket ${JSON.stringify({ consumerSwitches: {
        startupHold: switches?.startupHold === true, crashNow: switches?.crashNow === true,
      }, setOptionResult, permissionsResult })}`);
    } else if (observePermissionGap === "3" && activeControl) {
      const switches = journal().findLast((entry) => entry.ev === "observationSwitches");
      const observedAt = Date.now();
      const step = (ok: boolean) => ({ ok, atMs: Date.now() - observedAt });
      const row = rosterRow(mesh, seat);
      writeFileSync(settingsHold, "hold");
      rmSync(settingsApplied, { force: true });
      const write = row ? setOption(mesh, row, "approval-policy", "on-request") : Promise.resolve("unaddressable");
      const applied = step(await until(() => existsSync(settingsApplied), 5_000));
      const writeResult = await write;
      const unknown = step(writeResult === "internal/unknown");
      rmSync(handoffEntered, { force: true }); rmSync(handoffRelease, { force: true });
      const upgrade = sendControl(activeControl, { op: "upgrade-connector", targetVersion: V11, workerSha256: setV11Paused.workerSha256 }, 25_000);
      const entered = step(await until(() => existsSync(handoffEntered), 10_000));
      const crashes = journal().filter((entry) => entry.ev === "crashNow").length;
      if (entered.ok) writeFileSync(crashNow, "");
      const crashed = step(entered.ok && await until(() => journal().filter((entry) => entry.ev === "crashNow").length === crashes + 1, 5_000));
      const recoveryHeld = step(crashed.ok && await until(() => {
        const held = rosterRow(mesh, seat);
        return held?.status === "waiting" && held.condition?.source === "permission-write-unresolved";
      }, 10_000));
      const hostClose = await second.getScreen();
      const hostRecoveryDecision = hostClose.includes("with an unanswered permission write")
        && hostClose.includes("requires a deliberate stop and relaunch");
      const hostOrdinaryRestart = hostClose.includes("restarting it (");
      if (entered.ok) writeFileSync(handoffRelease, "");
      const released = step(entered.ok);
      const upgradeReply = await upgrade;
      const after = rosterRow(mesh, seat);
      const options = after ? await readOption(mesh, after, "approval-policy") : { verdict: "unaddressable" };
      const optionWrite = after ? await setOption(mesh, after, "sandbox", "read-only") : "unaddressable";
      const command = after ? await queueCommand(mesh, after, "permissions", "sandbox read-only") : { label: "unaddressable" };
      const commandStateAfter = after ? await finalCommandState(mesh, after, command.id) : "unaddressable";
      const turnMarker = `handoff-crash-${randomUUID().slice(0, 8)}`;
      if (after) await mesh.peer.unicastAttributed(after.card.id, turnMarker);
      await wait(500);
      console.log(`OBS F3-crash-during-handoff ${JSON.stringify({ consumerSwitches: {
        startupHold: switches?.startupHold === true, crashNow: switches?.crashNow === true,
      }, applied, unknown, entered, crashed, recoveryHeld, released,
        writeResult, upgradeReply, hostRecoveryDecision, hostOrdinaryRestart,
        status: after?.status, activity: after?.activity, condition: after?.condition,
        endpoint: after?.agentEndpoint, presenceOptions: after?.options !== undefined,
        options, optionWrite, command: command.label, commandState: commandStateAfter,
        turnStarted: countDelivered(turnMarker) > 0 })}`);
    } else if (observePermissionGap === "4" && activeControl) {
      rmSync(handoffEntered, { force: true }); rmSync(handoffRelease, { force: true });
      rmSync(settingsApplied, { force: true });
      const providerAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
      const upgrade = sendControl(activeControl, { op: "upgrade-connector", targetVersion: V13, workerSha256: setV13EndpointPaused.workerSha256 }, 25_000);
      const entered = await until(() => existsSync(handoffEntered), 10_000);
      const candidate = rosterRow(mesh, seat);
      writeFileSync(settingsHold, "hold");
      const admittedWrite = candidate ? setOption(mesh, candidate, "approval-policy", "on-request") : Promise.resolve("unaddressable");
      const providerReceived = await until(() => existsSync(settingsApplied), 5_000);
      const firstAnswer = await admittedWrite;
      const admitted = providerReceived && firstAnswer === "internal/unknown";
      const crashes = journal().filter((entry) => entry.ev === "crashNow").length;
      if (admitted) writeFileSync(crashNow, "");
      const crashed = admitted && await until(() => journal().filter((entry) => entry.ev === "crashNow").length === crashes + 1, 5_000);
      const hostHeld = crashed && await until(async () => (await second!.getScreen()).includes("with an unanswered permission write"), 10_000);
      const fresh = rosterRow(mesh, seat);
      const furtherCommand = fresh ? await queueCommand(mesh, fresh, "model", "fake-model medium") : { label: "unreadable" };
      const turnMarker = `candidate-held-${randomUUID().slice(0, 8)}`;
      const turnAnswer = fresh ? await queueTurn(mesh, fresh, turnMarker) : "unreadable";
      await wait(300);
      const freshPresence = rosterRow(mesh, seat);
      const freshOptions = fresh ? await readOption(mesh, fresh, "approval-policy") : { verdict: "unreadable" };
      const turnProviderStartedBeforeRelease = countDelivered(turnMarker) > 0;
      const providerWrites = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(providerAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.approvalPolicy !== undefined).length;
      const providerWritesBeforeRelease = providerWrites;
      const visibleVersion = await sendControl(activeControl, { op: "version" });
      writeFileSync(handoffRelease, "");
      const upgradeReply = await upgrade;
      const upgradeCompleted = upgradeReply?.version === V13;
      const committed = upgradeCompleted ? rosterRow(mesh, seat) : undefined;
      const readinessAfterCommit = upgradeCompleted && committed ? await readOption(mesh, committed, "approval-policy") : { verdict: "not-committed" };
      const providerWritesAfterRelease = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(providerAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.approvalPolicy !== undefined).length;
      rmSync(settingsHold, { force: true });
      console.log(`OBS F3-candidate-admission ${JSON.stringify({ entered, candidateReadable: candidate !== undefined,
        admitted, firstAnswer, providerReceived, crashed, hostHeld,
        furtherCommandBeforeRelease: furtherCommand.label, turnAnswerBeforeRelease: turnAnswer,
        turnProviderStartedBeforeRelease,
        presenceReadable: freshPresence !== undefined, advertisesReady: freshPresence?.status === "idle",
        statusWaiting: freshPresence?.status === "waiting", conditionFailed: freshPresence?.condition?.code === "failed",
        conditionPermissionUnresolved: freshPresence?.condition?.source === "permission-write-unresolved",
        advertisesOptions: freshPresence?.agentEndpoint?.options === true && freshPresence.options !== undefined,
        optionsReadable: freshOptions.verdict === "ok", optionsUnsettled: freshOptions.unsettled !== undefined,
        oldVersionVisible: visibleVersion?.version === V2, providerWritesBeforeRelease,
        upgradeCompleted,
        presenceReadableAfterCommit: committed !== undefined, advertisesReadyAfterCommit: committed?.status === "idle",
        statusWaitingAfterCommit: committed?.status === "waiting", conditionFailedAfterCommit: committed?.condition?.code === "failed",
        conditionPermissionUnresolvedAfterCommit: committed?.condition?.source === "permission-write-unresolved",
        advertisesOptionsAfterCommit: committed?.agentEndpoint?.options === true && committed.options !== undefined,
        readinessReadableAfterCommit: readinessAfterCommit.verdict === "ok",
        providerWritesAfterRelease })}`);
    } else if (observePermissionGap === "5" && activeControl) {
      const observeNoSend = async (route: "set-option" | "permissions") => {
        const row = rosterRow(mesh, seat);
        const providerAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
        const closes = journal().filter((entry) => entry.ev === "socketClosed").length;
        writeFileSync(startupHold, "");
        writeFileSync(closeSocket, "");
        const socketClosed = await until(() => journal().filter((entry) => entry.ev === "socketClosed").length === closes + 1, 5_000);
        const hostObservedClose = socketClosed && await until(async () => (await second!.getScreen()).includes("app-server websocket closed unexpectedly"), 5_000);
        const threadPresent = (await sendControl(activeControl, { op: "session" }))?.ok === true;
        let answer: string;
        let read: Awaited<ReturnType<typeof readOption>>;
        if (route === "set-option") {
          answer = row ? await setOption(mesh, row, "sandbox", "read-only") : "unreadable";
          read = row ? await readOption(mesh, row, "sandbox") : { verdict: "unreadable" };
        } else {
          const command = row ? await queueCommand(mesh, row, "permissions", "approval-policy on-request") : { label: "unreadable" };
          answer = row ? `${command.label}/${await finalCommandState(mesh, row, command.id)}` : command.label;
          read = row ? await readOption(mesh, row, "approval-policy") : { verdict: "unreadable" };
        }
        const providerWrites = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(providerAt).length;
        rmSync(startupHold, { force: true });
        await until(() => rosterRow(mesh, seat)?.status === "idle", 20_000);
        return { route, socketClosed, hostObservedClose, threadPresent, answer,
          readVerdict: read.verdict, settingPresent: read.present === true, unsettled: read.unsettled !== undefined, providerWrites };
      };
      const setOptionResult = await observeNoSend("set-option");
      const permissionsResult = await observeNoSend("permissions");
      console.log(`OBS F1-bundled-present-thread-no-send ${JSON.stringify({ setOptionResult, permissionsResult })}`);
    } else if (observePermissionGap === "6" && activeControl) {
      const observedCount = (): number => existsSync(socketCloseObserved)
        ? readFileSync(socketCloseObserved, "utf8").split("\n").filter(Boolean).length : 0;
      const observeNoSend = async (route: "set-option" | "permissions") => {
        const row = rosterRow(mesh, seat);
        const providerAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
        const beforeCloseCount = observedCount();
        rmSync(socketCloseRelease, { force: true });
        writeFileSync(closeSocket, "");
        const hostCloseObserved = await until(() => observedCount() === beforeCloseCount + 1, 5_000);
        const hostCloseCount = observedCount() - beforeCloseCount;
        const threadPresent = (await sendControl(activeControl, { op: "session" }))?.ok === true;
        let answer: string;
        let read: Awaited<ReturnType<typeof readOption>>;
        if (route === "set-option") {
          answer = row ? await setOption(mesh, row, "sandbox", "read-only") : "unreadable";
          read = row ? await readOption(mesh, row, "sandbox") : { verdict: "unreadable" };
        } else {
          const command = row ? await queueCommand(mesh, row, "permissions", "approval-policy on-request") : { label: "unreadable" };
          answer = row ? `${command.label}/${await finalCommandState(mesh, row, command.id)}` : command.label;
          read = row ? await readOption(mesh, row, "approval-policy") : { verdict: "unreadable" };
        }
        const providerWritesBefore = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(providerAt).length;
        writeFileSync(socketCloseRelease, "");
        await until(() => rosterRow(mesh, seat)?.status === "idle", 20_000);
        const providerWritesAfter = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(providerAt).length;
        return { route, hostCloseObserved, hostCloseCount, threadPresent, answer,
          readVerdict: read.verdict, settingPresent: read.present === true, unsettled: read.unsettled !== undefined,
          providerWritesBefore, providerWritesAfter };
      };
      const setOptionResult = await observeNoSend("set-option");
      const permissionsResult = await observeNoSend("permissions");
      console.log(`OBS F1-bundled-paused-close-no-send ${JSON.stringify({ setOptionResult, permissionsResult })}`);
    } else if (observePermissionGap === "7" && activeControl) {
      const observedCount = (): number => existsSync(childFinalizeObserved)
        ? readFileSync(childFinalizeObserved, "utf8").split("\n").filter(Boolean).length : 0;
      const socketObservedCount = (): number => existsSync(socketCloseObserved)
        ? readFileSync(socketCloseObserved, "utf8").split("\n").filter(Boolean).length : 0;
      const observeNoSend = async (route: "set-option" | "permissions") => {
        const row = rosterRow(mesh, seat);
        const providerAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
        const beforeCloseCount = observedCount();
        const beforeSocketCount = socketObservedCount();
        rmSync(childFinalizeRelease, { force: true });
        writeFileSync(closeSocket, "");
        const hostSocketClosed = await until(() => socketObservedCount() === beforeSocketCount + 1, 5_000);
        const hostSocketCloseCount = socketObservedCount() - beforeSocketCount;
        const finalizationDeferred = await until(() => observedCount() === beforeCloseCount + 1, 5_000);
        const hostFinalizeCount = observedCount() - beforeCloseCount;
        const threadPresent = (await sendControl(activeControl, { op: "session" }))?.ok === true;
        let answer: string;
        let read: Awaited<ReturnType<typeof readOption>>;
        if (route === "set-option") {
          answer = row ? await setOption(mesh, row, "sandbox", "read-only") : "unreadable";
          read = row ? await readOption(mesh, row, "sandbox") : { verdict: "unreadable" };
        } else {
          const command = row ? await queueCommand(mesh, row, "permissions", "approval-policy on-request") : { label: "unreadable" };
          answer = row ? `${command.label}/${await finalCommandState(mesh, row, command.id)}` : command.label;
          read = row ? await readOption(mesh, row, "approval-policy") : { verdict: "unreadable" };
        }
        const providerWritesBefore = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(providerAt).length;
        const restartAt = journal().length;
        writeFileSync(childFinalizeRelease, "");
        const providerReady = await until(() => {
          const tail = journal().slice(restartAt);
          return rosterRow(mesh, seat)?.status === "idle"
            && tail.some((entry) => entry.ev === "connected")
            && tail.some((entry) => entry.ev === "recv" && (entry.method === "thread/start" || entry.method === "thread/resume"));
        }, 20_000);
        const providerWritesAfter = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(providerAt).length;
        return { route, hostSocketClosed, hostSocketCloseCount, finalizationDeferred, hostFinalizeCount, threadPresent, answer,
          readVerdict: read.verdict, settingPresent: read.present === true, unsettled: read.unsettled !== undefined,
          providerWritesBefore, providerReady, providerWritesAfter };
      };
      const setOptionResult = await observeNoSend("set-option");
      const permissionsResult = setOptionResult.providerReady
        ? await observeNoSend("permissions")
        : { route: "permissions", reached: false };
      console.log(`OBS F1-bundled-deferred-finalization-no-send ${JSON.stringify({ setOptionResult, permissionsResult })}`);
    } else {

    // Cell 3: mid-turn swap (V2 -> V3) during held WAITEND turn completes same turn and acks once.
    if (!activeControl) {
      notReached("mid-turn-swap-completes-same-turn-and-acks-once", "no live control endpoint");
    } else {
      const waitMarker = `WAITEND mid-turn-${randomUUID().slice(0, 8)}`;
      const steerMarker = `STEERME mid-turn-${randomUUID().slice(0, 8)}`;
      rmSync(endMark, { force: true });
      await mesh.peer.unicastAttributed(beforeRow.card.id, waitMarker);
      const turnOpened = await until(() => countDelivered(waitMarker) === 1, 15_000);
      if (!turnOpened) {
        writeFileSync(endMark, "");
        notReached("mid-turn-swap-completes-same-turn-and-acks-once", "WAITEND turn did not open");
      } else {
        const midTurnReply = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V3, workerSha256: setV3.workerSha256 }, 25_000);
        const heldVersion = await sendControl(activeControl, { op: "version" });
        await mesh.peer.unicastAttributed(beforeRow.card.id, steerMarker);
        await wait(300);
        writeFileSync(endMark, "");
        let midTurnVer: { value: string; source: "connector-stamp" | "docs-stamp" } | undefined;
        await until(async () => {
          midTurnVer = connectorVersionFrom(await askStandIn(["cotal_connection_status"]));
          return midTurnVer?.value === V3;
        }, 20_000);
        await until(() => rosterRow(mesh, seat)?.status === "idle", 15_000);
        await until(async () => (await pendingDmCount(mesh, seat)) === 0, 5_000);
        const pendingAfterTurn = await pendingDmCount(mesh, seat);
        const samePid3 = appServerInfo()?.pid === beforeProc.pid;
        check(
          "mid-turn-swap-completes-same-turn-and-acks-once",
          midTurnReply?.ok === true &&
            midTurnReply.latched === true &&
            heldVersion?.version === V2 &&
            midTurnVer?.value === V3 &&
            countDelivered(waitMarker) === 1 &&
            countDelivered(steerMarker) === 1 &&
            pendingAfterTurn === 0 &&
            samePid3,
          `replyOk=${midTurnReply?.ok === true} latched=${midTurnReply?.latched === true} heldVer=${String(heldVersion?.version ?? "none")} midTurnVer=${midTurnVer?.value ?? "none"} wait=${countDelivered(waitMarker)} steer=${countDelivered(steerMarker)} pending=${pendingAfterTurn} samePid=${samePid3}`,
        );
      }
    }

    // Cell 4: cutover gate + queued messages + zero offline presence samples + unchanged orientation access.
    if (!beforeAccess || rosterRow(mesh, seat)?.status !== "idle") {
      notReached("cutover-gate-and-queued-messages-preserve-continuity", "seat not idle or missing baseline access");
    } else {
      let offlineSamples = 0;
      const presenceWatch = setInterval(() => {
        if (rosterRow(mesh, seat)?.status === "offline") offlineSamples++;
      }, 25);
      const queuedA = `queued-a-${randomUUID().slice(0, 8)}`;
      const queuedB = `queued-b-${randomUUID().slice(0, 8)}`;
      await mesh.peer.unicastAttributed(beforeRow.card.id, queuedA);
      await mesh.peer.unicastAttributed(beforeRow.card.id, queuedB);
      const concurrentAnswers = await askStandIn(["cotal_connection_status", "cotal_orientation"]);
      await until(() => countDelivered(queuedA) >= 1 && countDelivered(queuedB) >= 1 && rosterRow(mesh, seat)?.status === "idle", 15_000);
      clearInterval(presenceWatch);
      const afterAccess = orientationAccessFrom(concurrentAnswers);
      const presenceRow = rosterRow(mesh, seat) as Record<string, unknown> | undefined;
      const ver4 = connectorVersionFrom(concurrentAnswers);
      check(
        "cutover-gate-and-queued-messages-preserve-continuity",
        ver4?.value === V3 &&
          countDelivered(queuedA) === 1 &&
          countDelivered(queuedB) === 1 &&
          offlineSamples === 0 &&
          presenceRow !== undefined &&
          !("connectorVersion" in presenceRow) &&
          afterAccess === beforeAccess,
        `ver=${ver4?.value ?? "none"} deliveredA=${countDelivered(queuedA)} deliveredB=${countDelivered(queuedB)} offlineSamples=${offlineSamples} accessMatch=${afterAccess === beforeAccess}`,
      );
    }

    // Cell 5: a native command already taken by the endpoint keeps the worker swap latched until its
    // app-server write settles; the replacement then serves the same command lane.
    if (!activeControl) {
      notReached("in-flight-native-command-latches-swap-until-settled", "no live control endpoint");
    } else {
      const liveRow = rosterRow(mesh, seat);
      if (!liveRow) {
        notReached("in-flight-native-command-latches-swap-until-settled", "seat has no live principal row");
      } else {
        rmSync(settingsApplied, { force: true });
        writeFileSync(settingsHold, "hold");
        const command = await queueCommand(mesh, liveRow, "model", "fake-next low");
        let beforeSwapState = command.label;
        const taken = await until(async () => {
          beforeSwapState = await commandState(mesh, liveRow, command.id);
          return beforeSwapState === "taken" && existsSync(settingsApplied);
        }, 15_000);
        const swapStartedAt = Date.now();
        const swapReply = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V4, workerSha256: setV4.workerSha256 }, 25_000);
        const swapElapsedMs = Date.now() - swapStartedAt;
        const stateBeforeRelease = await commandState(mesh, liveRow, command.id);
        const heldVersion = await sendControl(activeControl, { op: "version" });
        rmSync(settingsHold, { force: true });
        let afterLatchVer: string | undefined;
        await until(async () => {
          const v = await sendControl(activeControl, { op: "version" });
          afterLatchVer = typeof v?.version === "string" ? v.version : undefined;
          return afterLatchVer === V4;
        }, 20_000);
        const current = rosterRow(mesh, seat);
        const unambiguousCutover = swapReply?.ok === true && afterLatchVer === V4
          && ((swapReply.latched === true && heldVersion?.version === V3) || (swapReply.latched !== true && heldVersion?.version === V4));
        const afterCommand = current && unambiguousCutover ? await queueCommand(mesh, current, "model", "fake-model medium") : { label: "not-called" };
        const afterCommandFinished = current !== undefined && afterCommand.id !== undefined
          && await until(async () => await commandState(mesh, current, afterCommand.id) === "started", 15_000);
        const samePid5 = appServerInfo()?.pid === beforeProc.pid;
        const runtimeSelection = `${liveRow.runtime?.id === current?.runtime?.id ? "same" : "changed"}/${current?.prompts !== undefined ? "prompts" : "no-prompts"}`;
        check(
          "in-flight-native-command-latches-swap-until-settled",
          taken && swapReply?.ok === true && swapReply.latched === true && heldVersion?.version === V3 &&
            afterLatchVer === V4 &&
            afterCommandFinished &&
            samePid5,
          `queued=${command.label}/${command.id ? "id" : "no-id"} beforeSwap=${beforeSwapState} taken=${taken} swapMs=${swapElapsedMs} commandBeforeRelease=${stateBeforeRelease} latched=${swapReply?.latched === true} heldVer=${String(heldVersion?.version ?? "none")} swapOk=${swapReply?.ok === true} afterVer=${afterLatchVer ?? "none"} runtime=${runtimeSelection} afterCommand=${afterCommand.label}/${afterCommandFinished} samePid=${samePid5}`,
        );
      }
    }

    // Cell 6: integrity refuses bad sha256, downgrade + path injection, symlinked worker, and non-seeded manifest; app-server sees no COTAL secret env.
    if (!activeControl) {
      notReached("integrity-refuses-tampered-toctou-or-redirected-target", "no live control endpoint");
    } else {
      const badSha = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V5, workerSha256: "0".repeat(64) });
      const downgradeWithPath = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V1, workerSha256: setV1.workerSha256, path: setV1.workerPath });
      const plainDowngrade = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V1, workerSha256: setV1.workerSha256 });
      const symlinkRefused = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V6, workerSha256: setV6Symlink.workerSha256 });
      const unseededRefused = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V7, workerSha256: setV7Unseeded.workerSha256 });
      const envRows = journal().filter((r) => r.ev === "env");
      const envClean = envRows.length > 0 && envRows.every((r) => (r.cotalLeak ?? []).length === 0);
      const samePid6 = appServerInfo()?.pid === beforeProc.pid;
      check(
        "integrity-refuses-tampered-toctou-or-redirected-target",
        isIntegrityRefusal(badSha) &&
          isIntegrityRefusal(downgradeWithPath) &&
          isIntegrityRefusal(plainDowngrade) &&
          isIntegrityRefusal(symlinkRefused) &&
          isIntegrityRefusal(unseededRefused) &&
          envClean &&
          samePid6,
        `badSha=${isIntegrityRefusal(badSha)} path=${isIntegrityRefusal(downgradeWithPath)} downgrade=${isIntegrityRefusal(plainDowngrade)} symlink=${isIntegrityRefusal(symlinkRefused)} unseeded=${isIntegrityRefusal(unseededRefused)} envClean=${envClean} samePid=${samePid6}`,
      );
    }

    // Cell 7: rollback on transient worker startup failure (V5 -> rolled back to V4) + seat stays live + no new status fields.
    if (!activeControl) {
      notReached("rollback-and-event-driven-retry-no-new-status-fields", "no live control endpoint");
    } else {
      const rollbackReply = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V5, workerSha256: setV5Fail.workerSha256 }, 25_000);
      const afterRollbackAnswers = await askStandIn(["cotal_connection_status"]);
      const afterRollbackVer = connectorVersionFrom(afterRollbackAnswers);
      const rollbackRow = rosterRow(mesh, seat);
      const rollbackCommand = rollbackRow ? await queueCommand(mesh, rollbackRow, "model", "fake-model medium") : { label: "unaddressable" };
      const rollbackCommandFinished = rollbackRow !== undefined && rollbackCommand.id !== undefined
        && await until(async () => await commandState(mesh, rollbackRow, rollbackCommand.id) === "started", 15_000);
      const postRollbackMarker = `post-rollback-${randomUUID().slice(0, 8)}`;
      await mesh.peer.unicastAttributed(beforeRow.card.id, postRollbackMarker);
      await until(() => countDelivered(postRollbackMarker) === 1 && rosterRow(mesh, seat)?.status === "idle", 15_000);
      const status = await second.getStatus();
      const statusKeys = Object.keys(status as unknown as Record<string, unknown>);
      const statusJson = JSON.stringify(status);
      const noNewStatusShape =
        status.version === V2 &&
        !statusKeys.includes("connectorUpgrade") &&
        !statusJson.includes("connectorUpgrade");
      const samePid7 = appServerInfo()?.pid === beforeProc.pid;
      check(
        "rollback-and-event-driven-retry-no-new-status-fields",
          rollbackReply?.ok === false &&
            afterRollbackVer?.value === V4 &&
            rollbackCommandFinished &&
            countDelivered(postRollbackMarker) === 1 &&
          noNewStatusShape &&
          samePid7,
        `rolledBack=${rollbackReply?.ok === false} activeVer=${afterRollbackVer?.value ?? "none"} command=${rollbackCommand.label}/${rollbackCommandFinished} delivered=${countDelivered(postRollbackMarker)} managerVer=${status.version ?? "none"} noNewStatusShape=${noNewStatusShape} samePid=${samePid7}`,
      );
    }

    // Cell 8: unresolved permission writes defer cutover; a recovery hold keeps the old worker visible.
    if (activeControl) {
      const setRow = rosterRow(mesh, seat);
      const setAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
      writeFileSync(settingsHold, "hold");
      rmSync(settingsApplied, { force: true });
      const pendingSet = setRow ? setOption(mesh, setRow, "sandbox", "read-only") : Promise.resolve("unaddressable");
      const setSent = await until(() => existsSync(settingsApplied), 5_000);
      const setFirst = await pendingSet;
      const setSwap = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V8, workerSha256: setV8.workerSha256 }, 25_000);
      const setHeldVersion = await sendControl(activeControl, { op: "version" });
      const setRead = setRow ? await readOption(mesh, setRow, "sandbox") : { verdict: "unaddressable" };
      const setRetry = setRow ? await setOption(mesh, setRow, "sandbox", "workspace-write") : "unaddressable";
      const setWritesHeld = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(setAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.sandboxPolicy !== undefined).length;
      rmSync(settingsHold, { force: true });
      const setAdvanced = await until(async () => (await sendControl(activeControl, { op: "version" }))?.version === V8, 20_000);
      check("set-option unsettled write defers upgrade, refuses a duplicate, then late settlement advances it",
        setSent && setFirst === "internal/unknown" && setSwap?.latched === true && setHeldVersion?.version === V4
        && setRead.verdict === "ok" && setRead.unsettled === "read-only"
        && setRetry === "failed-precondition/not-executed" && setWritesHeld === 1 && setAdvanced,
        `sent=${setSent} first=${setFirst} latched=${String(setSwap?.latched)} held=${String(setHeldVersion?.version)} read=${JSON.stringify(setRead)} retry=${setRetry} writes=${setWritesHeld} advanced=${setAdvanced}`);

      const commandRow = rosterRow(mesh, seat);
      const commandAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
      writeFileSync(settingsHold, "hold");
      rmSync(settingsApplied, { force: true });
      const pendingCommand = commandRow ? await queueCommand(mesh, commandRow, "permissions", "approval-policy on-request") : { label: "unaddressable" };
      const commandSent = await until(() => existsSync(settingsApplied), 5_000);
      const commandFirst = commandRow ? await finalCommandState(mesh, commandRow, pendingCommand.id) : "unaddressable";
      const commandSwap = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V10, workerSha256: setV10.workerSha256 }, 25_000);
      const commandHeldVersion = await sendControl(activeControl, { op: "version" });
      const commandRead = commandRow ? await readOption(mesh, commandRow, "approval-policy") : { verdict: "unaddressable" };
      const commandRetry = commandRow ? await queueCommand(mesh, commandRow, "permissions", "approval-policy never") : { label: "unaddressable" };
      const commandRetryState = commandRow ? await finalCommandState(mesh, commandRow, commandRetry.id) : "unaddressable";
      const commandWritesHeld = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(commandAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.approvalPolicy !== undefined).length;
      rmSync(settingsHold, { force: true });
      const commandAdvanced = await until(async () => (await sendControl(activeControl, { op: "version" }))?.version === V10, 20_000);
      check("permissions unsettled write defers upgrade, refuses a duplicate, then late settlement advances it",
        commandSent && pendingCommand.label === "queued" && commandFirst === "unknown/internal"
        && commandSwap?.latched === true && commandHeldVersion?.version === V8
        && commandRead.verdict === "ok" && commandRead.unsettled === "on-request"
        && commandRetry.label === "queued" && commandRetryState === "refused/failed-precondition"
        && commandWritesHeld === 1 && commandAdvanced,
        `sent=${commandSent} first=${pendingCommand.label}/${commandFirst} latched=${String(commandSwap?.latched)} held=${String(commandHeldVersion?.version)} read=${JSON.stringify(commandRead)} retry=${commandRetry.label}/${commandRetryState} writes=${commandWritesHeld} advanced=${commandAdvanced}`);

      const heldWritesAt = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").length;
      writeFileSync(`${log}.die-permission`, "");
      const liveRow = rosterRow(mesh, seat);
      const command = liveRow ? await queueCommand(mesh, liveRow, "permissions", "approval-policy on-request") : { label: "unaddressable" };
      const held = await until(() => rosterRow(mesh, seat)?.condition?.source === "permission-write-unresolved", 20_000);
      const before = rosterRow(mesh, seat);
      const beforeVersionReply = await sendControl(activeControl, { op: "version" });
      const beforeVersion = typeof beforeVersionReply?.version === "string" ? beforeVersionReply.version : undefined;
      const swap = await sendControl(activeControl, { op: "upgrade-connector", targetVersion: V12, workerSha256: setV12.workerSha256 }, 25_000);
      await wait(500);
      const sample500 = rosterRow(mesh, seat);
      const afterVersionReply = await sendControl(activeControl, { op: "version" });
      const afterVersion = typeof afterVersionReply?.version === "string" ? afterVersionReply.version : undefined;
      const heldRetry = sample500 ? await queueCommand(mesh, sample500, "permissions", "approval-policy never") : { label: "unaddressable" };
      const heldWrites = journal().filter((entry) => entry.ev === "recv" && entry.method === "thread/settings/update").slice(heldWritesAt)
        .filter((entry) => (entry.params as Record<string, unknown> | undefined)?.approvalPolicy !== undefined).length;
      const sampleFinal = rosterRow(mesh, seat);
      check("permission-held-runtime-defers-upgrade-and-keeps-condition-during-sample",
        command.label === "queued" && held && swap?.ok === true && swap.latched === true
        && beforeVersion === V10 && swap.version === V10 && afterVersion === V10
        && before?.status === "waiting" && before.activity === "permission recovery required"
        && before.condition?.code === "failed" && before.condition.source === "permission-write-unresolved"
        && sample500?.status === "waiting" && sample500.activity === "permission recovery required"
        && sample500.condition?.code === "failed" && sample500.condition.source === "permission-write-unresolved"
        && heldRetry.label === "unimplemented/not-executed" && heldWrites === 1
        && sampleFinal?.status === "waiting" && sampleFinal.activity === "permission recovery required"
        && sampleFinal.condition?.code === "failed" && sampleFinal.condition.source === "permission-write-unresolved",
        `held=${held} swapOk=${swap?.ok === true} latched=${swap?.latched === true} beforeVer=${beforeVersion ?? "none"} swapVer=${String(swap?.version ?? "none")} afterVer=${afterVersion ?? "none"} before=${before?.status ?? "none"}/${before?.condition?.source ?? "none"} sample500=${sample500?.status ?? "none"}/${sample500?.condition?.source ?? "none"} retry=${heldRetry.label} writes=${heldWrites} final=${sampleFinal?.status ?? "none"}/${sampleFinal?.condition?.source ?? "none"}`);
    }
    }

    await second.stopWithAgents();
    second = undefined;
    custodyRef = undefined;
    if (existsSync(secretFile)) check("retired-control-secret-removed", false);
  }
  }
} catch (error) {
  check("unexpected-error", false, error instanceof Error ? error.message : String(error));
} finally {
  if (second) {
    await second.stopWithAgents().catch(() => {});
    second.forceKill();
  }
  if (first) await first.stop({ withAgents: true }).catch(() => {});
  if (custodyRef) await custody.reap(custodyRef).catch(() => {});
  await mesh.close().catch(() => {});
  rmSync(root, { recursive: true, force: true });
  rmSync(custodyRoot, { recursive: true, force: true });
}

emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
