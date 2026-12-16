/**
 * Red-first broker cells for live Claude Code interactive connector moves (V1 -> V2 -> V3 -> V4).
 *
 * Drives the real built `dist/seat.cjs` over real MCP stdio JSON-RPC (`claude/channel` active),
 * real `dist/hook.cjs` processes over the authenticated `.control` socket, and a real JWT-auth
 * `nats-server`, using staged seeded generation sets under an isolated `XDG_CONFIG_HOME`.
 *
 * Fixed labels only: no secrets, tokens, or raw private paths are printed.
 * Run: pnpm smoke:claude-live-move
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { connect, credsAuthenticator, type NatsConnection } from "@nats-io/transport-node";
import {
  controlCall,
  CotalEndpoint,
  createSpaceAuth,
  DEV_OWNER,
  dmDurable,
  dmStream,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  principalKey,
  provisionAgent,
  serverConfig,
  setupSpaceStreams,
  type ControlEndpoint,
  type Presence,
} from "@cotal-ai/core";
import { emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const pkgRoot = resolve(import.meta.dirname, "..");
const CURRENT_VERSION = (JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as { version: string }).version;
const bumpPatch = (base: string, delta: number): string => {
  const parts = base.split(".").map(Number);
  return `${parts[0]}.${parts[1]}.${(parts[2] ?? 0) + delta}`;
};

const V1 = CURRENT_VERSION;
const V2 = bumpPatch(V1, 1);
const V3 = bumpPatch(V1, 2);
const V4 = bumpPatch(V1, 3);
const V5 = bumpPatch(V1, 4);
const V6 = bumpPatch(V1, 5);
const V7 = bumpPatch(V1, 6);
const V8 = bumpPatch(V1, 7);
const ENTRY_ID = "claude-live-move";

const root = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const sockDir = mkdtempSync(join(tmpdir(), "clm-"));
chmodSync(sockDir, 0o700);
const home = join(root, "home");
const setsDir = join(root, "xdg-config", "cotal", "installs", "smoke", "sets");
for (const dir of [home, join(root, "xdg-config"), join(root, "xdg-config", "cotal"), join(root, "xdg-config", "cotal", "installs"), join(root, "xdg-config", "cotal", "installs", "smoke"), setsDir]) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
}

const claudeRequire = createRequire(join(pkgRoot, "package.json"));
const esbuild = claudeRequire("esbuild") as { build(options: Record<string, unknown>): Promise<unknown> };
const workerSrc = join(pkgRoot, "src", "mcp-worker.ts");

async function bundleWorkerForVersion(version: string, outfile: string): Promise<void> {
  if (!existsSync(workerSrc)) {
    writeFileSync(outfile, `module.exports = { WORKER_API_VERSION: 1, connectorVersion: () => ${JSON.stringify(version)} };\n`, { mode: 0o600 });
    return;
  }
  await esbuild.build({
    entryPoints: [workerSrc],
    bundle: true,
    minifyWhitespace: true,
    platform: "node",
    format: "cjs",
    target: "node20",
    outfile,
    define: { "import.meta.dirname": "__dirname" },
    plugins: [
      {
        name: "stamp-claude-connector-version",
        setup(build: { onLoad(opts: { filter: RegExp }, cb: () => { contents: string; loader: string }): void }) {
          build.onLoad({ filter: /connector-version\.[jt]s$/ }, () => ({
            contents: `export function connectorVersion() { return ${JSON.stringify(version)}; }\n`,
            loader: "js",
          }));
        },
      },
    ],
  });
  chmodSync(outfile, 0o600);
}

type StagedSet = { verDir: string; pkgDir: string; workerPath: string; workerSha256: string };
async function stageSet(version: string, mode: "checkout" | "bundle" | "failing" | "symlink" | "widened-cap", source: "seeded" | null = "seeded"): Promise<StagedSet> {
  const verDir = join(setsDir, version);
  const extDir = join(verDir, "cotal", "extensions");
  const pkgDir = join(extDir, "node_modules", "@cotal-ai", "connector-claude-code");
  const distDir = join(pkgDir, "dist");
  mkdirSync(distDir, { recursive: true, mode: 0o700 });
  chmodSync(verDir, 0o700);
  chmodSync(join(verDir, "cotal"), 0o700);
  chmodSync(extDir, 0o700);
  const workerPath = join(distDir, "mcp-worker.cjs");

  if (mode === "checkout") {
    cpSync(join(pkgRoot, "dist"), distDir, { recursive: true });
    if (!existsSync(workerPath)) await bundleWorkerForVersion(version, workerPath);
  } else if (mode === "bundle") {
    await bundleWorkerForVersion(version, workerPath);
    for (const asset of ["docs-index.bin", "docs-bundle.bin"]) {
      const src = join(pkgRoot, "dist", asset);
      if (existsSync(src)) cpSync(src, join(distDir, asset));
    }
  } else if (mode === "failing") {
    writeFileSync(
      workerPath,
      `module.exports = { WORKER_API_VERSION: 1, connectorVersion: () => ${JSON.stringify(version)}, createClaudeWorker() { throw new Error("forced candidate failure"); } };\n`,
      { mode: 0o600 },
    );
  } else if (mode === "widened-cap") {
    writeFileSync(
      workerPath,
      `module.exports = { WORKER_API_VERSION: 1, connectorVersion: () => ${JSON.stringify(version)}, createClaudeWorker() { return { capabilities: { claudeChannel: false, extraCap: true }, version: ${JSON.stringify(version)} }; } };\n`,
      { mode: 0o600 },
    );
  } else {
    const target = join(distDir, "real-worker.cjs");
    writeFileSync(target, `module.exports = { WORKER_API_VERSION: 1, connectorVersion: () => ${JSON.stringify(version)} };\n`, { mode: 0o600 });
    symlinkSync(target, workerPath);
  }

  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name: "@cotal-ai/connector-claude-code", version, type: "module", main: "./dist/index.js" }), { mode: 0o600 });
  writeFileSync(
    join(extDir, "extensions.json"),
    JSON.stringify({
      extensions: [
        {
          pkg: "@cotal-ai/connector-claude-code",
          version,
          ...(source ? { source } : {}),
          commands: [],
          provides: [{ kind: "connector", name: "claude" }],
        },
      ],
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(verDir, "selection.json"), JSON.stringify({ version, entry: ENTRY_ID }), { mode: 0o600 });
  const workerSha256 = createHash("sha256").update(readFileSync(workerPath)).digest("hex");
  return { verDir, pkgDir, workerPath, workerSha256 };
}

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

type RpcMsg = { jsonrpc?: string; id?: number; method?: string; params?: Record<string, unknown>; result?: Record<string, unknown>; error?: { message?: string } };
class StdioMcpClient {
  private nextId = 1;
  private buf = "";
  private readonly pending = new Map<number, { resolve: (m: RpcMsg) => void; reject: (e: Error) => void }>();
  readonly channelNotifications: Array<Record<string, unknown>> = [];

  constructor(private readonly proc: ChildProcess) {
    proc.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      this.buf += chunk;
      for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
        const line = this.buf.slice(0, nl).trim();
        this.buf = this.buf.slice(nl + 1);
        if (!line) continue;
        let msg: RpcMsg;
        try { msg = JSON.parse(line) as RpcMsg; } catch { continue; }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          p.resolve(msg);
        } else if (msg.method === "notifications/claude/channel" && msg.params) {
          this.channelNotifications.push(msg.params);
        }
      }
    });
    proc.once("close", () => {
      for (const p of this.pending.values()) p.reject(new Error("mcp stdio closed"));
      this.pending.clear();
    });
  }

  request(method: string, params: Record<string, unknown>, timeoutMs = 15_000): Promise<RpcMsg> {
    const id = this.nextId++;
    return new Promise<RpcMsg>((resolveReq, rejectReq) => {
      const timer = setTimeout(() => { this.pending.delete(id); rejectReq(new Error(`mcp request ${method} timed out`)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (m) => { clearTimeout(timer); resolveReq(m); },
        reject: (e) => { clearTimeout(timer); rejectReq(e); },
      });
      this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  notify(method: string, params: Record<string, unknown> = {}): void {
    this.proc.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  async callToolText(name: string, args: Record<string, unknown> = {}): Promise<string | undefined> {
    const reply = await this.request("tools/call", { name, arguments: args });
    const content = (reply.result?.content as Array<{ type?: string; text?: string }> | undefined) ?? [];
    return content.find((c) => c.type === "text")?.text;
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

function cleanEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !k.startsWith("COTAL_")) out[k] = v;
  }
  return out;
}

const PORT = await freePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const space = `claudelm-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
writeFileSync(join(root, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(root, "js") }));
const srv = spawn("nats-server", ["-c", join(root, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, root);

let prov: CotalEndpoint | undefined;
let provNc: NatsConnection | undefined;
let peer: CotalEndpoint | undefined;
let seatProc: ChildProcess | undefined;
let seatOffProc: ChildProcess | undefined;
let permHookProc: ChildProcess | undefined;

try {
  const setV1 = await stageSet(V1, "checkout");
  const setV2 = await stageSet(V2, "bundle");
  const setV3 = await stageSet(V3, "bundle");
  const setV4 = await stageSet(V4, "bundle");
  const setV5Fail = await stageSet(V5, "failing");
  const setV6Symlink = await stageSet(V6, "symlink");
  const setV7Unseeded = await stageSet(V7, "bundle", null);
  const setV8WideCap = await stageSet(V8, "widened-cap");

  let up = false;
  for (let i = 0; i < 50; i++) {
    if (await isReachable(SERVERS)) { up = true; break; }
    await wait(200);
  }
  if (!up) throw new Error("auth nats-server did not come up");

  const provId = newIdentity();
  const provCreds = await mintCreds(auth, provId, "provisioner");
  await setupSpaceStreams({ servers: SERVERS, space, creds: provCreds });
  prov = new CotalEndpoint({
    space, servers: SERVERS, creds: provCreds,
    card: { id: provId.id, name: "prov", kind: "endpoint" },
    channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
  });
  prov.on("error", () => {});
  await prov.start();

  provNc = await connect({
    servers: SERVERS,
    authenticator: credsAuthenticator(new TextEncoder().encode(provCreds)),
    inboxPrefix: `_INBOX_${provId.id}`,
    maxReconnectAttempts: 0,
  });

  const peerId = newIdentity();
  const peerUid = mintLifecycleUid();
  const peerCreds = await provisionAgent(prov, auth, peerId, {
    subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: peerUid,
  });
  peer = new CotalEndpoint({
    space, servers: SERVERS, creds: peerCreds, lifecycleUid: peerUid,
    card: { id: peerId.id, name: "peer", kind: "agent" }, channels: ["general"], consume: false,
  });
  peer.on("error", () => {});
  await peer.start();

  const seatId = newIdentity();
  const seatUid = mintLifecycleUid();
  const seatCreds = await provisionAgent(prov, auth, seatId, {
    subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: seatUid,
  });
  const seatPrincipal = principalKey(DEV_OWNER, seatId.id).key;
  const credsFile = join(root, "seat.creds");
  writeFileSync(credsFile, seatCreds, { mode: 0o600 });

  const control: ControlEndpoint = { path: join(sockDir, "c.sock"), token: randomBytes(32).toString("hex"), version: 1 };
  const seatName = "claudeseat";
  const sessionId = randomUUID();
  const transcriptPath = join(root, `${sessionId}.jsonl`);
  writeFileSync(transcriptPath, "", { mode: 0o600 });

  const pendingDmCount = async (): Promise<number> => {
    const subj = `$JS.API.CONSUMER.INFO.${dmStream(space)}.${dmDurable(DEV_OWNER, seatId.id, seatUid)}`;
    const reply = await provNc!.request(subj, new Uint8Array(0), { timeout: 3_000 });
    const parsed = JSON.parse(new TextDecoder().decode(reply.data)) as { num_pending?: number; num_ack_pending?: number };
    return (parsed.num_pending ?? 0) + (parsed.num_ack_pending ?? 0);
  };
  const rosterRow = (): Presence | undefined => peer!.getRoster().find((p) => p.card.name === seatName);

  const hookEnv = {
    ...cleanEnv(),
    HOME: home,
    COTAL_NAME: seatName,
    COTAL_CONTROL_SOCKET: control.path,
    COTAL_CONTROL_KEY: control.token,
    COTAL_CONTROL_VERSION: String(control.version),
  };
  const runHook = (event: Record<string, unknown>): Promise<{ stdout: string; code: number | null }> =>
    new Promise((resolveHook) => {
      const child = spawn(process.execPath, [join(setV1.pkgDir, "dist", "hook.cjs")], { env: hookEnv, stdio: ["pipe", "pipe", "ignore"] });
      let out = "";
      child.stdout.setEncoding("utf8").on("data", (d: string) => { out += d; });
      child.once("close", (code) => resolveHook({ stdout: out.trim(), code }));
      child.stdin.end(JSON.stringify(event));
    });

  seatProc = spawn(process.execPath, [join(setV1.pkgDir, "dist", "seat.cjs")], {
    env: {
      ...cleanEnv(),
      HOME: home,
      XDG_CONFIG_HOME: setV1.verDir,
      COTAL_NAME: seatName,
      COTAL_SPACE: space,
      COTAL_SERVERS: SERVERS,
      COTAL_CREDS: credsFile,
      COTAL_ID: seatId.id,
      COTAL_LIFECYCLE_UID: seatUid,
      COTAL_WORKSPACE_ROOT: root,
      COTAL_CHANNELS: "general",
      COTAL_EVENTS: "0",
      COTAL_CONTROL_SOCKET: control.path,
      COTAL_CONTROL_KEY: control.token,
      COTAL_CONTROL_VERSION: String(control.version),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  seatProc.stderr?.resume();
  const seatPid = seatProc.pid;
  const mcp = new StdioMcpClient(seatProc);

  const initReply = await mcp.request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: { experimental: { "claude/channel": {} } },
    clientInfo: { name: "claude-live-move-smoke", version: "0.0.0" },
  });
  mcp.notify("notifications/initialized");
  const joined = await until(() => rosterRow() !== undefined, 15_000);
  await runHook({ hook_event_name: "SessionStart", session_id: sessionId, transcript_path: transcriptPath });
  const status1Raw = await mcp.callToolText("cotal_connection_status");
  const status1Ver = status1Raw ? (JSON.parse(status1Raw) as { connectorVersion?: string }).connectorVersion : undefined;
  const sess1 = await sendControl(control, { op: "session" });
  check(
    "control: seat-started-and-joined",
    !initReply.error && joined && status1Ver === V1 && sess1?.ok === true && sess1.sessionId === sessionId,
    `joined=${joined} ver=${status1Ver ?? "none"} want=${V1} sess=${String(sess1?.sessionId ?? "none")}`,
  );

  // Control 2: hook relay + claude/channel baseline on V1.
  const dm0 = `baseline-${randomUUID().slice(0, 8)}`;
  const nudgesBefore0 = mcp.channelNotifications.length;
  await peer.unicast(seatPrincipal, dm0);
  const gotChannel0 = await until(() => mcp.channelNotifications.length > nudgesBefore0, 10_000);
  const hook0 = await runHook({ hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "read" });
  await runHook({ hook_event_name: "Stop", session_id: sessionId });
  const drained0 = await until(async () => (await pendingDmCount()) === 0, 10_000);
  check(
    "control: hook-and-channel-baseline",
    gotChannel0 && hook0.stdout.includes(dm0) && drained0,
    `channel=${gotChannel0} injected=${hook0.stdout.includes(dm0)} drained=${drained0}`,
  );

  // Cell 1: live upgrade V1 -> V2 over .control keeping same seat.cjs PID, open MCP stdio, zero offline samples.
  const sockStatBefore = lstatSync(control.path);
  let offlineSamples = 0;
  const presenceWatch = setInterval(() => {
    if (rosterRow()?.status === "offline") offlineSamples++;
  }, 25);
  const reply1 = await sendControl(control, { op: "upgrade-connector", targetVersion: V2, workerSha256: setV2.workerSha256 }, 25_000);
  clearInterval(presenceWatch);
  const ver1Raw = await mcp.callToolText("cotal_connection_status").catch(() => undefined);
  const ver1 = ver1Raw ? (JSON.parse(ver1Raw) as { connectorVersion?: string }).connectorVersion : undefined;
  const ctlVer1 = await sendControl(control, { op: "version" });
  const ctlSess1 = await sendControl(control, { op: "session" });
  const sockModeOk = process.platform === "win32" || (lstatSync(control.path).mode & 0o777) === 0o600;
  const cell1Ok =
    reply1?.ok === true &&
    ver1 === V2 &&
    ctlVer1?.version === V2 &&
    ctlSess1?.sessionId === sessionId &&
    seatProc.exitCode === null &&
    seatProc.pid === seatPid &&
    offlineSamples === 0 &&
    sockModeOk;
  check(
    "claude-live-move-reports-candidate-same-mcp-pipe",
    cell1Ok,
    `replyOk=${reply1?.ok === true} ver=${ver1 ?? "none"} want=${V2} ctlVer=${String(ctlVer1?.version ?? "none")} offlineSamples=${offlineSamples} samePid=${seatProc.pid === seatPid} sock0600=${sockModeOk}`,
  );

  if (!cell1Ok) {
    notReached("claude-live-move-preserves-mid-turn-batch-and-hooks", "Cell 1 did not advance V1 -> V2");
    notReached("claude-live-move-latches-and-rejects-tampered-or-rollback", "Cell 1 did not advance V1 -> V2");
    notReached("claude-live-move-permission-bound-and-fail-closed", "Cell 1 did not advance V1 -> V2");
    notReached("claude-live-move-permission-open-other-worker-refused", "Cell 1 did not advance V1 -> V2");
    notReached("claude-live-move-retired-worker-hook-reply-discarded", "Cell 1 did not advance V1 -> V2");
    notReached("claude-live-move-channel-capability-strict-equality", "Cell 1 did not advance V1 -> V2");
    notReached("claude-live-move-unauthenticated-hook-gets-no-frame", "Cell 1 did not advance V1 -> V2");
    notReached("claude-live-move-same-socket-and-key-after-swap", "Cell 1 did not advance V1 -> V2");
  } else {
    // Cell 2: mid-turn swap V2 -> V3 preserves surfaced DM ack, hooks, and claude/channel active flag.
    const dmA = `midturn-a-${randomUUID().slice(0, 8)}`;
    const dmB = `midturn-b-${randomUUID().slice(0, 8)}`;
    await peer.unicast(seatPrincipal, dmA);
    await until(async () => (await pendingDmCount()) >= 1, 10_000);
    const openTurn = await runHook({ hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "work" });
    const reply2 = await sendControl(control, { op: "upgrade-connector", targetVersion: V3, workerSha256: setV3.workerSha256 }, 25_000);
    const nudgesBeforeB = mcp.channelNotifications.length;
    await peer.unicast(seatPrincipal, dmB);
    await runHook({ hook_event_name: "Stop", session_id: sessionId });
    const gotChannelB = await until(() => mcp.channelNotifications.length > nudgesBeforeB, 10_000);
    const nextTurn = await runHook({ hook_event_name: "UserPromptSubmit", session_id: sessionId, prompt: "next" });
    await runHook({ hook_event_name: "Stop", session_id: sessionId });
    const drained2 = await until(async () => (await pendingDmCount()) === 0, 10_000);
    const ver2Raw = await mcp.callToolText("cotal_connection_status").catch(() => undefined);
    const ver2 = ver2Raw ? (JSON.parse(ver2Raw) as { connectorVersion?: string }).connectorVersion : undefined;
    check(
      "claude-live-move-preserves-mid-turn-batch-and-hooks",
      reply2?.ok === true && ver2 === V3 && openTurn.stdout.includes(dmA) && gotChannelB && nextTurn.stdout.includes(dmB) && drained2,
      `replyOk=${reply2?.ok === true} ver=${ver2 ?? "none"} dmA=${openTurn.stdout.includes(dmA)} channelB=${gotChannelB} dmB=${nextTurn.stdout.includes(dmB)} drained=${drained2}`,
    );

    // Cell 3: latch across open PermissionRequest, integrity refusals, and rollback on failing V5.
    await until(() => rosterRow()?.agentEndpoint !== undefined, 10_000);
    permHookProc = spawn(process.execPath, [join(setV1.pkgDir, "dist", "hook.cjs")], { env: hookEnv, stdio: ["pipe", "pipe", "ignore"] });
    permHookProc.stdout?.resume();
    permHookProc.stdin!.end(JSON.stringify({ hook_event_name: "PermissionRequest", session_id: sessionId, tool_name: "Bash", tool_input: { command: "echo latch" } }));
    await wait(400);
    const latchedReply = await sendControl(control, { op: "upgrade-connector", targetVersion: V4, workerSha256: setV4.workerSha256 }, 15_000);
    const latchedNotBusy = latchedReply?.ok === true && latchedReply.latched === true && latchedReply.error !== "busy";
    await killAndAwaitExit(permHookProc);
    permHookProc = undefined;
    const advancedToV4 = await until(async () => (await sendControl(control, { op: "version" }))?.version === V4, 15_000);

    const badSha = (await sendControl(control, { op: "upgrade-connector", targetVersion: V5, workerSha256: "0".repeat(64) }))?.ok === false;
    const badPath = (await sendControl(control, { op: "upgrade-connector", targetVersion: V5, workerSha256: setV5Fail.workerSha256, workerPath: setV5Fail.workerPath }))?.ok === false;
    const downgrade = (await sendControl(control, { op: "upgrade-connector", targetVersion: V2, workerSha256: setV2.workerSha256 }))?.ok === false;
    const symlinkRefused = (await sendControl(control, { op: "upgrade-connector", targetVersion: V6, workerSha256: setV6Symlink.workerSha256 }))?.ok === false;
    const unseededRefused = (await sendControl(control, { op: "upgrade-connector", targetVersion: V7, workerSha256: setV7Unseeded.workerSha256 }))?.ok === false;

    const failSwap = await sendControl(control, { op: "upgrade-connector", targetVersion: V5, workerSha256: setV5Fail.workerSha256 }, 25_000);
    const afterRollbackRaw = await mcp.callToolText("cotal_connection_status").catch(() => undefined);
    const afterRollbackVer = afterRollbackRaw ? (JSON.parse(afterRollbackRaw) as { connectorVersion?: string }).connectorVersion : undefined;
    check(
      "claude-live-move-latches-and-rejects-tampered-or-rollback",
      latchedNotBusy && advancedToV4 && badSha && badPath && downgrade && symlinkRefused && unseededRefused && failSwap?.ok === false && afterRollbackVer === V4 && seatProc.pid === seatPid,
      `latched=${latchedNotBusy} v4=${advancedToV4} badSha=${badSha} badPath=${badPath} downgrade=${downgrade} symlink=${symlinkRefused} unseeded=${unseededRefused} rolledBack=${failSwap?.ok === false && afterRollbackVer === V4}`,
    );

    // Cell 4 (reviewer): PermissionRequest bound by (requestId, workerId), fail-closed on worker loss, and late/unknown requestId answer dropped.
    const guardSpec = "../src/seat-guards.js";
    const supervisorMod = await import(guardSpec).catch(() => ({})) as Record<string, unknown>;
    const hasPermGuard = typeof supervisorMod.createClaudeSupervisorGuards === "function";
    if (!hasPermGuard) {
      check("claude-live-move-permission-bound-and-fail-closed", false, "supervisor permission guard not yet implemented");
      check("claude-live-move-permission-open-other-worker-refused", false, "supervisor permission guard not yet implemented");
      check("claude-live-move-retired-worker-hook-reply-discarded", false, "supervisor retired-worker reply fence not yet implemented");
    } else {
      type Guards = {
        bindPermission(workerId: number, requestId: string): { write(out: Record<string, unknown>): boolean; output(): Record<string, unknown> | undefined };
        retireWorker(workerId: number): void;
        activateWorker(workerId: number): void;
        answerPermission(workerId: number, requestId: string, out: Record<string, unknown>): boolean;
        deliverHookReply(workerId: number, reply: Record<string, unknown>): Record<string, unknown> | undefined;
      };
      const guards = (supervisorMod.createClaudeSupervisorGuards as () => Guards)();
      guards.activateWorker(1);
      const hold1 = guards.bindPermission(1, "perm-1");
      const wrongWorkerDenied = !guards.answerPermission(2, "perm-1", { hookSpecificOutput: { decision: { behavior: "allow" } } });
      guards.retireWorker(1);
      const failClosedOut = hold1.output();
      const neverAutoAllowed = JSON.stringify(failClosedOut ?? {}).includes("allow") === false;
      guards.activateWorker(2);
      const lateUnknownDropped = !guards.answerPermission(2, "perm-1", { hookSpecificOutput: { decision: { behavior: "allow" } } });
      check(
        "claude-live-move-permission-bound-and-fail-closed",
        wrongWorkerDenied && neverAutoAllowed && lateUnknownDropped,
        `wrongWorkerDenied=${wrongWorkerDenied} neverAutoAllowed=${neverAutoAllowed} lateUnknownDropped=${lateUnknownDropped}`,
      );

      // Cell 4b (reviewer condition a): requestId IS open in openPermissions, owned by worker 1;
      // equality check openPermissions.get(id)?.workerId === writerId === activeWorkerId refuses
      // both active worker 2 answering worker 1's open hold AND worker 1 writing while worker 2 is active.
      const guardsA = (supervisorMod.createClaudeSupervisorGuards as () => Guards)();
      guardsA.activateWorker(1);
      const openHold = guardsA.bindPermission(1, "perm-open");
      guardsA.activateWorker(2);
      const activeWrongOwnerRefused = !guardsA.answerPermission(2, "perm-open", { hookSpecificOutput: { decision: { behavior: "allow" } } });
      const nonActiveOwnerRefused = !openHold.write({ hookSpecificOutput: { decision: { behavior: "allow" } } });
      const stillUnapproved = openHold.output() === undefined;
      check(
        "claude-live-move-permission-open-other-worker-refused",
        activeWrongOwnerRefused && nonActiveOwnerRefused && stillUnapproved,
        `activeWrongOwnerRefused=${activeWrongOwnerRefused} nonActiveOwnerRefused=${nonActiveOwnerRefused} stillUnapproved=${stillUnapproved}`,
      );

      // Cell 5 (reviewer): hook reply produced by a retired worker is discarded rather than delivered.
      const retiredDiscarded = guards.deliverHookReply(1, { hookSpecificOutput: { additionalContext: "stale" } }) === undefined;
      const activeDelivered = guards.deliverHookReply(2, { hookSpecificOutput: { additionalContext: "live" } }) !== undefined;
      check(
        "claude-live-move-retired-worker-hook-reply-discarded",
        retiredDiscarded && activeDelivered,
        `retiredDiscarded=${retiredDiscarded} activeDelivered=${activeDelivered}`,
      );
    }

    // Cell 6 (reviewer): claude/channel strict-equality refuses capability-widening candidate and preserves channelActive=false without renegotiation.
    const wideCapRefused = (await sendControl(control, { op: "upgrade-connector", targetVersion: V8, workerSha256: setV8WideCap.workerSha256 }, 15_000))?.ok === false;
    const seatOffId = newIdentity();
    const seatOffUid = mintLifecycleUid();
    const seatOffCreds = await provisionAgent(prov, auth, seatOffId, {
      subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"], role: "worker", lifecycleUid: seatOffUid,
    });
    const seatOffCredsFile = join(root, "seat-off.creds");
    writeFileSync(seatOffCredsFile, seatOffCreds, { mode: 0o600 });
    const controlOff: ControlEndpoint = { path: join(sockDir, "c-off.sock"), token: randomBytes(32).toString("hex"), version: 1 };
    seatOffProc = spawn(process.execPath, [join(setV1.pkgDir, "dist", "seat.cjs")], {
      env: {
        ...cleanEnv(),
        HOME: home,
        XDG_CONFIG_HOME: setV1.verDir,
        COTAL_NAME: "claudeseatoff",
        COTAL_SPACE: space,
        COTAL_SERVERS: SERVERS,
        COTAL_CREDS: seatOffCredsFile,
        COTAL_ID: seatOffId.id,
        COTAL_LIFECYCLE_UID: seatOffUid,
        COTAL_WORKSPACE_ROOT: root,
        COTAL_CHANNELS: "general",
        COTAL_EVENTS: "0",
        COTAL_CONTROL_SOCKET: controlOff.path,
        COTAL_CONTROL_KEY: controlOff.token,
        COTAL_CONTROL_VERSION: String(controlOff.version),
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    seatOffProc.stderr?.resume();
    const mcpOff = new StdioMcpClient(seatOffProc);
    await mcpOff.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-live-move-off", version: "0.0.0" } });
    mcpOff.notify("notifications/initialized");
    await until(() => peer!.getRoster().some((p) => p.card.name === "claudeseatoff"), 15_000);
    const offSwap = await sendControl(controlOff, { op: "upgrade-connector", targetVersion: V2, workerSha256: setV2.workerSha256 }, 25_000);
    await peer.unicast(principalKey(DEV_OWNER, seatOffId.id).key, `chan-off-${randomUUID().slice(0, 8)}`);
    await wait(500);
    const offStayedOff = offSwap?.ok === true && mcpOff.channelNotifications.length === 0;
    check(
      "claude-live-move-channel-capability-strict-equality",
      wideCapRefused && offStayedOff,
      `wideCapRefused=${wideCapRefused} offStayedOff=${offStayedOff} offNudges=${mcpOff.channelNotifications.length}`,
    );

    // Cell 7 (reviewer condition b): raw connection skipping clientExchange gets no frame read or accepted.
    const unauthReply = await new Promise<string>((resolveRaw) => {
      const sock = createConnection(control.path);
      let data = "";
      sock.setEncoding("utf8").on("data", (chunk: string) => { data += chunk; });
      sock.once("connect", () => {
        sock.write(`${JSON.stringify({ event: { hook_event_name: "Stop", session_id: sessionId } })}\n`);
      });
      sock.once("close", () => resolveRaw(data));
      sock.once("error", () => resolveRaw(data));
      setTimeout(() => { sock.destroy(); resolveRaw(data); }, 2_000).unref?.();
    });
    const unauthDropped = unauthReply.trim() === "";
    check("claude-live-move-unauthenticated-hook-gets-no-frame", unauthDropped, `rawBytes=${unauthReply.length}`);

    // Cell 8 (reviewer condition b): same socket path, inode, mode, and control key after swaps; no second socket created.
    const sockStatAfter = lstatSync(control.path);
    const sameInode = sockStatAfter.dev === sockStatBefore.dev && sockStatAfter.ino === sockStatBefore.ino;
    const sameMode = process.platform === "win32" || (sockStatAfter.mode & 0o777) === 0o600;
    const socketsInDir = readdirSync(sockDir).filter((f) => f.endsWith(".sock") && f !== "c-off.sock");
    const sameKeyAnswers = (await sendControl(control, { op: "version" }))?.version === V4;
    check(
      "claude-live-move-same-socket-and-key-after-swap",
      sameInode && sameMode && socketsInDir.length === 1 && sameKeyAnswers,
      `sameInode=${sameInode} sock0600=${sameMode} sockets=${socketsInDir.length} sameKeyAnswers=${sameKeyAnswers}`,
    );
  }
} catch (error) {
  check("unexpected-error", false, error instanceof Error ? error.message : String(error));
} finally {
  if (permHookProc) await killAndAwaitExit(permHookProc).catch(() => {});
  for (const proc of [seatOffProc, seatProc]) {
    if (proc && proc.exitCode === null) {
      proc.stdin?.end();
      await killAndAwaitExit(proc).catch(() => {});
    }
  }
  await peer?.stop().catch(() => {});
  await prov?.stop().catch(() => {});
  await provNc?.drain().catch(() => {});
  await killAndAwaitExit(srv);
  releaseBroker();
  rmSync(sockDir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}

emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
