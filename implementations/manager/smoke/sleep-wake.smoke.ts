/**
 * Sleep & Wake Step 5b-1 live smoke suite (`implementations/manager/smoke/sleep-wake.smoke.ts`).
 *
 * Exercises the Manager sleep/wake state machine against a real `nats-server`, real delivery daemon,
 * real Pi (`extensions/pi/node_modules/.bin/pi` + local HTTP OpenAI-compatible mock model provider),
 * real `PtyRuntime`, real static-auth broker and real user-auth service:
 *  - Cell 1: Acceptance: spawn Pi, sleep it, peer A (saw it) and peer B (joined later) each DM it,
 *    both see `asleep`, wake it; same lifecycleUid & sessionId, no pid while asleep, both DMs + wake
 *    notice in first turn after wake.
 *  - Cell 2: Sleep mid-turn refuses `LIFECYCLE_BLOCKED` while Pi driver is busy; process stays running.
 *  - Cell 3: Sleep a seat holding a workflow turn refuses before any effect.
 *  - Cell 4: Sleep a Claude Code seat (`claude`) refuses by connector name (`UNSUPPORTED`).
 *  - Cell 5: Sleep, restart the Manager, wake; seat held asleep at boot (neither retired nor adopted),
 *    `asleep` presence restored after restart, wake succeeds.
 *  - Cell 8: User-auth root lifetime shortened: less than five minutes of usable sleep refuses (`LIFECYCLE_BLOCKED`); rootExpiresAt
 *    absent refuses sleep (`DEPENDENCY_UNAVAILABLE` — Addendum 3); past `wakeBy` refuses wake without
 *    starting anything.
 *  - Cell 9: Wake at the seat cap refuses `CONFLICT` without starting a process; queued DM survives
 *    for wake once capacity frees.
 *  - Cell 11: `stop` (`despawn`) a sleeping agent fences/revokes the keeper (Addendum 1), deletes
 *    `asleep` presence, removes the seat record, and frees the alias for respawn.
 *  - Cell 13: Delete the Pi session file while asleep, DM the seat, wake -> `conversation: "fresh"`,
 *    new sessionId, old sessionId not recreated, first turn carries gone-conversation notice + wake
 *    notice + queued DM.
 *  - Cell 18: Sleep a seat that spawned a child refuses `LIFECYCLE_BLOCKED` without ending the child;
 *    stop the child and sleep the parent -> succeeds.
 *  - Cell 19: Sleep a Pi seat on an open mesh refuses `UNSUPPORTED` before any effect.
 *  - Cell 20: Static auth: sleep, expire seat credential while Manager is stopped, start Manager,
 *    wake -> Manager renews seat credential before probe and wakes cleanly.
 *  - Cell 21: User auth: sleep, re-grant the agent while asleep, wake -> refuses `PERMISSION_DENIED`
 *    with grant-changed sentence and starts nothing.
 *  - Addendum 1: Non-expired keeper credential revocation + eviction failure keeps `wake` / `despawn`
 *    incomplete rather than allowing two writers or freeing the alias early.
 *  - Addendum 2: `waitForExit` timeout during `sleep` preserves live custody (`agents` + live seat
 *    record), closes/fences any staged keeper without writing `asleep`, and reports unconfirmed stop
 *    without claiming `"it is still running"`.
 */
import assert from "node:assert/strict";
import { spawn as spawnProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { processStatFields, processStartToken } from "@cotal-ai/seat";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import {
  CotalEndpoint,
  DEV_OWNER,
  controlCall,
  createSpaceAuth,
  credRowKey,
  epAuthBucket,
  issuedUserCaller,
  invokeCommand,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  parseLedgerRow,
  principalKey,
  provisionAgent,
  recordsBucket,
  registry,
  resolveService,
  serverExchange,
  setupSpaceStreams,
  standaloneConnectOpts,
  type AgentHandle,
  type Connector,
  type Presence,
} from "@cotal-ai/core";
import "../../../extensions/pi/dist/index.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import {
  SEAT_CAP_UNLIMITED,
  authDir,
  saveSpaceAuth,
  workspaceSecretStore,
} from "@cotal-ai/workspace";
import { mintControlInstrument } from "../../../packages/workspace/src/connect.js";
import { askManager } from "../../../packages/workspace/src/control/manager.js";
import * as authPkg from "../../auth/dist/index.js";
import { startHostedAuthFixture } from "../../auth/smoke/_hosted-auth-fixture.js";
import { nativeRemoteManager } from "./_native-remote-manager.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { Manager, type ManagerOptions } from "../dist/index.js";
import { readSeatRecord, seatRecordPath } from "../src/resume.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";

const repoRoot = resolve(import.meta.dirname, "../../..");
const piBinDir = process.env.COTAL_SMOKE_PI_BIN_DIR ?? join(repoRoot, "extensions", "pi", "node_modules", ".bin");

// Ensure real Pi is first on PATH and child bearer re-execs target bin/dist/cotal.js.
process.env.PATH = [piBinDir, process.env.PATH ?? ""].join(delimiter);
process.env.DO_NOT_TRACK = "1";
process.env.COTAL_SKIP_ASSIST = "1";
process.env.COTAL_NO_UPDATE_CHECK = "1";
process.argv[1] = join(repoRoot, "bin", "dist", "cotal.js");
process.execArgv = [];

let passed = 0;
let failed = 0;
function check(label: string, cond: unknown, extra?: unknown): void {
  if (cond) {
    passed++;
    console.log(`PASS ${label}`);
  } else {
    failed++;
    console.log(`FAIL ${label}${extra === undefined ? "" : ` — ${typeof extra === "string" ? extra : JSON.stringify(extra)}`}`);
  }
}

const wait = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 25_000, intervalMs = 150): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await fn();
    if (val !== undefined && val !== false) return val;
    await wait(intervalMs);
  }
  return undefined;
}

interface RecordedTurn {
  at: number;
  model: string;
  allText: string;
  lastUserText: string;
}

interface LocalPiProvider {
  url: string;
  turns: RecordedTurn[];
  holdActive: boolean;
  inFlightRequests: number;
  releaseHeld(): void;
  close(): Promise<void>;
}

async function startLocalPiProvider(): Promise<LocalPiProvider> {
  const turns: RecordedTurn[] = [];
  let holdResolvers: Array<() => void> = [];
  const state = {
    url: "",
    turns,
    holdActive: false,
    inFlightRequests: 0,
    releaseHeld(): void {
      state.holdActive = false;
      const pending = holdResolvers;
      holdResolvers = [];
      for (const resolveHold of pending) resolveHold();
    },
    close: async (): Promise<void> => {},
  };

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { raw += chunk; });
    req.on("end", () => {
      void (async () => {
        const path = (req.url ?? "").replace(/\?.*$/, "");
        if (req.method === "GET" && path.endsWith("/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            object: "list",
            data: [{ id: "gpt-6.2-sol", object: "model", owned_by: "mock", created: 0 }],
          }));
          return;
        }
        if (req.method !== "POST" || !path.endsWith("/chat/completions")) {
          res.writeHead(404).end();
          return;
        }
        const shouldHold = state.holdActive;
        const body = JSON.parse(raw || "{}") as Record<string, unknown>;
        const messages = Array.isArray(body.messages) ? body.messages as Array<Record<string, unknown>> : [];
        const extract = (content: unknown): string[] => {
          if (typeof content === "string") return [content];
          if (!Array.isArray(content)) return [];
          return content.flatMap((part) => {
            if (typeof part === "string") return [part];
            if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
              return [(part as { text: string }).text];
            }
            return [];
          });
        };
        const allParts = messages.flatMap((m) => extract(m.content));
        const allJoined = allParts.join("\n");
        const userMessages = messages.filter((m) => m.role === "user").map((m) => extract(m.content).join("\n"));
        const lastUserText = userMessages.at(-1) ?? "";
        turns.push({
          at: Date.now(),
          model: String(body.model ?? ""),
          allText: allJoined,
          lastUserText,
        });

        state.inFlightRequests++;
        try {
          res.writeHead(200, { "content-type": "text/event-stream" });
          const id = `chatcmpl_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const base = { id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: body.model ?? "gpt-6.2-sol" };
          res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ack:" }, finish_reason: null }] })}\n\n`);
          if (shouldHold && lastUserText.includes("HOLD_TURN")) {
            await new Promise<void>((resolveHold) => {
              holdResolvers.push(resolveHold);
              res.once("close", resolveHold);
            });
          }
          if (!res.destroyed) {
            res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "done" }, finish_reason: null }] })}\n\n`);
            res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 32, completion_tokens: 4, total_tokens: 36 } })}\n\n`);
            res.write("data: [DONE]\n\n");
            res.end();
          }
        } finally {
          state.inFlightRequests--;
        }
      })().catch(() => {
        if (!res.headersSent) res.writeHead(500);
        res.end();
      });
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  state.url = `http://127.0.0.1:${port}/v1`;
  state.close = () => new Promise<void>((r) => {
    state.releaseHeld();
    server.closeAllConnections();
    server.close(() => r());
  });
  return state;
}

function configurePiHome(homeDir: string, configDir: string, providerUrl: string): void {
  const piAgentDir = join(homeDir, ".pi", "agent");
  mkdirSync(piAgentDir, { recursive: true, mode: 0o700 });
  mkdirSync(configDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(piAgentDir, "settings.json"), JSON.stringify({
    defaultProjectTrust: "always",
    compaction: { enabled: false },
    retry: { enabled: false },
  }, null, 2));
  writeFileSync(join(piAgentDir, "models.json"), JSON.stringify({
    providers: {
      mock: {
        baseUrl: providerUrl,
        api: "openai-completions",
        apiKey: "mock-key",
        compat: { supportsDeveloperRole: false },
        models: [{ id: "gpt-6.2-sol", reasoning: true, input: ["text"] }],
      },
    },
  }, null, 2));
}

function findPiSessionFile(homeDir: string, sessionId: string): string | undefined {
  const sessionsRoot = join(homeDir, ".pi", "agent", "sessions");
  if (!existsSync(sessionsRoot)) return undefined;
  const walk = (dir: string): string | undefined => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        const found = walk(full);
        if (found) return found;
      } else if (entry.isFile() && entry.name.includes(sessionId) && entry.name.endsWith(".jsonl")) {
        return full;
      }
    }
    return undefined;
  };
  return walk(sessionsRoot);
}

async function sendPeerDm(sender: CotalEndpoint, targetName: string, text: string): Promise<void> {
  const peer = await until(() => sender.getRoster().find((p) => p.card.name === targetName && p.status !== "offline"), 10_000);
  if (!peer) {
    const anyRow = sender.getRoster().find((p) => p.card.name === targetName);
    assert.ok(anyRow, `no roster entry for ${targetName} on ${sender.ref().name}`);
    await sender.unicastAttributed(anyRow.card.id, text);
    return;
  }
  await sender.unicastAttributed(peer.card.id, text);
}

function writePersona(workspaceRoot: string, name: string, extraFrontmatter = ""): void {
  const agentsDir = join(workspaceRoot, ".cotal", "agents");
  mkdirSync(agentsDir, { recursive: true });
  writeFileSync(
    join(agentsDir, `${name}.md`),
    `---\nname: ${name}\nmodel: mock/gpt-6.2-sol\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n${extraFrontmatter}---\nYou are ${name}. Reply concisely.\n`,
  );
}

async function checkPrepareRollback(
  mgr: Manager,
  peer: CotalEndpoint,
  provider: LocalPiProvider,
  workspaceRoot: string,
  space: string,
  socketPath: string,
  setEviction: (allowed: boolean) => void,
): Promise<void> {
  const name = "rollback-seat";
  writePersona(workspaceRoot, name);
  assert.ok((await mgr.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false })).ok);
  const agent = mgr["agents"].get(name)!;
  const control = agent.control;
  assert.ok(control);
  const proxy = { ...control, path: socketPath };
  let refuseUnquiesce = false;
  let unquiesceRefusals = 0;
  const server = createNetServer((socket) => serverExchange(socket, proxy, ({ request, seal }) => {
    const frame = JSON.parse(request) as Record<string, unknown>;
    void (async () => {
      if (frame.op === "unquiesce" && refuseUnquiesce) {
        unquiesceRefusals++;
        socket.end(seal(JSON.stringify({ ok: false, reason: "simulated unquiesce refusal" })).line);
      } else {
        const reply = await controlCall(control, frame, { timeoutMs: 4_000, maxReplyBytes: 16_384 });
        socket.end(seal(reply).line);
      }
    })().catch(() => socket.destroy());
  }));
  await new Promise<void>((ready, reject) => server.once("error", reject).listen(socketPath, ready));
  const dial = mgr["dial"].bind(mgr);
  mgr["dial"] = (opts) => {
    if (opts?.maxReconnectAttempts === -1) throw new Error("simulated presence-keeper dial failure");
    return dial(opts);
  };
  agent.control = proxy;
  try {
    const observe = () => peer.getRoster().find((row) => row.card.name === name);
    assert.ok(await until(() => observe()?.status === "idle", 15_000));
    const clean = await mgr.sleep(name);
    const message = "DM_AFTER_CONFIRMED_SLEEP_ROLLBACK";
    await sendPeerDm(peer, name, message);
    const taken = await until(() => provider.turns.some((turn) => turn.lastUserText.includes(message)), 12_000);
    check("Prepare rollback with confirmed unquiesce refuses cleanly and the agent takes another turn",
      !clean.ok && clean.outcome === "not-executed" && clean.error?.includes("simulated presence-keeper dial failure") && taken, clean);
    assert.ok(await until(() => provider.inFlightRequests === 0 && observe()?.status === "idle", 15_000));

    refuseUnquiesce = true;
    setEviction(false);
    const uncertain = await mgr.sleep(name);
    const before = observe();
    assert.ok(before);
    const stalledMessage = "DM_AFTER_UNCONFIRMED_SLEEP_ROLLBACK";
    await peer.unicastAttributed(before.card.id, stalledMessage);
    await wait(8_000);
    const stalled = !provider.turns.some((turn) => turn.lastUserText.includes(stalledMessage));
    const presence = observe()?.status;
    const heldRecord = readSeatRecord(workspaceRoot, space, name);
    check("Prepare rollback with refused unquiesce reports unknown and retains the unfenced keeper",
      unquiesceRefusals === 1 && stalled && presence === "offline" && agent.handle.status() === "running" &&
        !uncertain.ok && uncertain.code === "OPERATION_UNKNOWN" && uncertain.outcome === "unknown" &&
        uncertain.error?.includes("simulated unquiesce refusal") && uncertain.error.includes("could not fence presence-keeper") &&
        heldRecord?.version === "cotal-seat-record/v2" && heldRecord.state === "waking" && heldRecord.sleep?.keepers?.length === 1,
      { uncertain, unquiesceRefusals, stalled, presence, recordState: heldRecord?.state });

    refuseUnquiesce = false;
    setEviction(true);
    const recovered = await mgr.wake(name);
    const delivered = await until(() => provider.turns.some((turn) => turn.lastUserText.includes(stalledMessage)), 12_000);
    check("Wake retries a held rollback, restores delivery and keeps the original process",
      recovered.ok && delivered && mgr["agents"].get(name) === agent && !mgr["sleepComponent"].hasAsleep(name), recovered);
  } finally {
    setEviction(true);
    mgr["dial"] = dial;
    agent.control = control;
    await new Promise<void>((done) => server.close(() => done()));
  }
}

async function checkKeeperRecordWriteFailure(
  mgr: Manager, peer: CotalEndpoint, provider: LocalPiProvider, workspaceRoot: string, space: string,
  setEviction: (allowed: boolean) => void,
): Promise<void> {
  const name = "keeper-record-seat";
  writePersona(workspaceRoot, name);
  assert.ok((await mgr.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false })).ok);
  const original = mgr["agents"].get(name)!;
  const recordPath = seatRecordPath(workspaceRoot, space, name);
  const ready = await until(() => peer.getRoster().find((row) => row.card.name === name && row.status === "idle"));
  assert.ok(ready);
  const message = "DM_AFTER_FAILED_KEEPER_RECORD_WRITE";
  await sendPeerDm(peer, name, "Warm up the rollback fixture");
  assert.ok(await until(() => provider.turns.some((turn) => turn.lastUserText.includes("Warm up the rollback fixture"))));
  assert.ok(await until(() => provider.inFlightRequests === 0 && peer.getRoster().some((row) => row.card.name === name && row.status === "idle")));

  const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
  const rename = fs.renameSync;
  let writeFailed = false;
  fs.renameSync = (src, dest) => {
    if (dest === recordPath && JSON.parse(readFileSync(src, "utf8")).sleep?.keepers?.length) {
      writeFailed = true;
      throw new Error("simulated keeper record write failure");
    }
    rename(src, dest);
  };
  syncBuiltinESMExports();
  setEviction(false);
  try {
    const result = await mgr.sleep(name);
    await peer.unicastAttributed(ready.card.id, message);
    const delivered = await until(() => provider.turns.some((turn) => turn.lastUserText.includes(message)), 12_000);
    const heldRecord = readSeatRecord(workspaceRoot, space, name);
    check("A keeper-record write and eviction failure retains custody even when the process resumes delivery",
      writeFailed && !result.ok && result.outcome === "unknown" && result.error?.includes("simulated keeper record write failure") &&
        delivered && mgr["agents"].get(name) === original && heldRecord?.state === "waking", { result, delivered: Boolean(delivered) });
    const retry = await mgr.wake(name);
    check("Wake retries fencing an unfenced keeper even when its record write failed",
      !retry.ok && retry.outcome === "unknown" && retry.error?.includes("simulated keeper record write failure"), retry);
  } finally {
    setEviction(true);
    fs.renameSync = rename;
    syncBuiltinESMExports();
  }
  const recovered = await mgr.wake(name);
  check("After keeper-record writes and eviction recover, wake clears the hold on the original process",
    recovered.ok && mgr["agents"].get(name) === original && !mgr["sleepComponent"].hasAsleep(name), recovered);
}

async function wakeCrashHost(): Promise<void> {
  const [workspaceRoot, space, servers, custodyRoot] = process.argv.slice(2);
  const manager = new Manager({ workspaceRoot: workspaceRoot!, space: space!, servers, runtime: "pty" });
  await manager.start();
  // Keep the real Pi writer and its PTY alive when the Manager dies.
  const custodian = new CustodialPtyRuntime(custodyRoot!);
  const spawn = manager["spawnCustodied"].bind(manager);
  manager["spawnCustodied"] = (_runtime, name, spec, cwd, custody) => spawn(custodian, name, spec, cwd, custody);
  const awaitReadiness = manager["awaitReadiness"].bind(manager);
  manager["awaitReadiness"] = async (...args) => {
    const ready = await awaitReadiness(...args);
    if (!ready.ok) return ready;
    const [agent] = args;
    process.send!({ pid: agent.handle.pid, start: agent.handle.pid && processStartToken(agent.handle.pid), reference: agent.handle.reference });
    return new Promise(() => {});
  };
  const result = await manager.wake("crash-seat");
  process.send!({ result });
  await manager.stop();
}

if (process.send && process.env.COTAL_SLEEP_SMOKE_CRASH_HOST === "1") {
  await wakeCrashHost();
  process.exit(0);
}

const scratch = mkdtempSync(join(tmpdir(), "cotal-sleep-wake-"));
const prevHome = process.env.HOME;
const prevUserProfile = process.env.USERPROFILE;
const prevXdgConfig = process.env.XDG_CONFIG_HOME;
const prevCotalHome = process.env.COTAL_HOME;

const sandboxHome = join(scratch, "home");
const sandboxConfig = join(scratch, "config");
const sandboxCotalHome = join(scratch, "cotal-home");
mkdirSync(sandboxHome, { recursive: true, mode: 0o700 });
mkdirSync(sandboxConfig, { recursive: true, mode: 0o700 });
mkdirSync(sandboxCotalHome, { recursive: true, mode: 0o700 });

process.env.HOME = sandboxHome;
process.env.USERPROFILE = sandboxHome;
process.env.XDG_CONFIG_HOME = sandboxConfig;
process.env.COTAL_HOME = sandboxCotalHome;

const provider = await startLocalPiProvider();
configurePiHome(sandboxHome, sandboxConfig, provider.url);

try {
  // ---------------------------------------------------------------------------
  // 0. Runtime contract & LegacyPtyRuntime sleepPolicy check
  // ---------------------------------------------------------------------------
  {
    const { LegacyPtyRuntime } = await import("../src/runtime/pty.js");
    const pty = new LegacyPtyRuntime();
    check("0a: LegacyPtyRuntime declares sleepPolicy = 'stop'", (pty as { sleepPolicy?: unknown }).sleepPolicy === "stop", (pty as { sleepPolicy?: unknown }).sleepPolicy);
  }

  // ---------------------------------------------------------------------------
  // PART A: Static-auth mesh with real NATS, real delivery daemon, real Pi & PtyRuntime
  // Covers Cells 1, 2, 3, 4, 5, 9, 11, 13, 18, 20 + Addenda 1 & 2
  // ---------------------------------------------------------------------------
  const staticSpace = `sleep-st-${randomUUID().slice(0, 8)}`;
  const staticAuth = await createSpaceAuth(staticSpace);
  const staticBroker = await bootBroker(staticAuth);
  const staticWs = realpathSync(mkdtempSync(join(scratch, "ws-static-")));
  saveSpaceAuth(authDir(staticWs), staticAuth);
  for (const alias of ["sleeper-a", "claude-seat", "parent-seat", "child-seat", "stopper-seat", "fresh-seat", "cap-seat", "blocker-seat", "expired-cred-seat", "timeout-seat", "timeout-exit-seat", "timeout-despawn-seat", "crash-seat"]) {
    writePersona(staticWs, alias, alias === "parent-seat" ? "capabilities: [spawn]\n" : "");
  }
  writeFileSync(
    join(staticWs, ".cotal", "agents", "claude-seat.md"),
    "---\nname: claude-seat\nagent: claude\nmodel: claude-opus-5-5\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nClaude seat.\n",
  );

  let staticDelivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
  let mgr: Manager | undefined;
  let provEp: CotalEndpoint | undefined;
  let peerA: CotalEndpoint | undefined;
  let peerB: CotalEndpoint | undefined;
  let allowEviction = true;
  let onEviction: (() => Promise<void>) | undefined;
  const evictedPrincipals: string[] = [];

  try {
    await setupSpaceStreams({ space: staticSpace, servers: staticBroker.servers, creds: await mintCreds(staticAuth, newIdentity(), "provisioner") });
    staticDelivery = await bootDeliveryDaemon({
      space: staticSpace,
      servers: staticBroker.servers,
      auth: staticAuth,
      reloadStoreIdentity: workspaceSecretStore(staticWs).identity,
      onEvict: async (principals) => {
        evictedPrincipals.push(...principals);
        if (!allowEviction) throw new Error("smoke: simulated eviction failure");
        await onEviction?.();
      },
    });

    mgr = new Manager({ space: staticSpace, servers: staticBroker.servers, runtime: "pty", workspaceRoot: staticWs });
    await mgr.start();

    check("0b: Manager exposes sleep and wake methods", typeof (mgr as unknown as { sleep?: unknown }).sleep === "function" && typeof (mgr as unknown as { wake?: unknown }).wake === "function");

    const instrument = await mintControlInstrument(
      { server: staticBroker.servers, space: staticSpace, auth: staticAuth, tlsRequired: false },
      "admin",
      (mgr as unknown as { managerInstanceId: string }).managerInstanceId,
    );
    const ask = (op: string, args?: Record<string, unknown>) =>
      askManager(
        { versionSkew: (d) => d, roster: async () => peerA ? peerA.getRoster() : [] },
        staticSpace,
        staticBroker.servers,
        op,
        args,
        { creds: instrument.creds, epCaller: instrument.epCaller, tls: false },
        "any",
        45_000,
        { instanceId: (mgr as unknown as { managerInstanceId: string }).managerInstanceId },
      );

    // Ephemeral provisioner endpoint to onboard peer-a and peer-b with real DM/DLV durables + ACL rows
    provEp = new CotalEndpoint({
      space: staticSpace,
      servers: staticBroker.servers,
      creds: await mintCreds(staticAuth, newIdentity(), "provisioner"),
      card: { name: "smoke-prov", kind: "endpoint" },
      consume: false,
      registerPresence: false,
      watchPresence: false,
    });
    provEp.on("error", () => {});
    await provEp.start();

    // Peer A joins BEFORE sleeper-a spawns so it sees sleeper-a live first.
    const peerAId = newIdentity();
    const peerAUid = mintLifecycleUid();
    const peerACreds = await provisionAgent(provEp, staticAuth, peerAId, {
      subscribe: ["general"],
      allowSubscribe: ["general"],
      allowPublish: ["general"],
      role: "worker",
      lifecycleUid: peerAUid,
    });
    peerA = new CotalEndpoint({
      space: staticSpace,
      servers: staticBroker.servers,
      creds: peerACreds,
      lifecycleUid: peerAUid,
      card: { id: peerAId.id, name: "peer-a", kind: "agent" },
      channels: ["general"],
      consume: false,
      heartbeatMs: 500,
      ttlMs: 6_000,
    });
    peerA.on("error", () => {});
    await peerA.start();

    // --- Cell 1: Spawn Pi, take one turn so session file is persisted, sleep, peer A & peer B DM, both see asleep, wake ---
    const spawn1 = await mgr.startAgent({ name: "sleeper-a", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Cell 1a: Pi seat spawns cleanly on static mesh", spawn1.ok, spawn1);

    const idleBefore = await until(() => peerA!.getRoster().find((p) => p.card.name === "sleeper-a" && p.status === "idle"), 30_000);
    check("Cell 1b: Peer A observes sleeper-a idle before sleep", Boolean(idleBefore), idleBefore);

    const initialUid = idleBefore?.lifecycleUid ?? "";
    const turnsBeforeWarmup = provider.turns.length;
    await sendPeerDm(peerA, "sleeper-a", "Warmup message before sleep");
    const warmupTurn = await until(() => provider.turns.slice(turnsBeforeWarmup).find((t) => t.allText.includes("Warmup message before sleep")), 25_000);
    check("Cell 1c: Pi seat completes an initial turn and persists its session file", Boolean(warmupTurn));
    await until(() => peerA!.getRoster().find((p) => p.card.name === "sleeper-a" && p.status === "idle"), 20_000);

    const sleep1 = await mgr.sleep("sleeper-a");
    const sleep1Data = sleep1.data as { name?: string; lifecycleUid?: string; sessionId?: string; asleepAt?: number; wakeBy?: number } | undefined;
    check("Cell 1d: sleep('sleeper-a') succeeds and returns { name, lifecycleUid, sessionId, asleepAt } with no wakeBy on static auth",
      sleep1?.ok === true &&
      sleep1Data?.name === "sleeper-a" &&
      sleep1Data?.lifecycleUid === initialUid &&
      typeof sleep1Data?.sessionId === "string" &&
      typeof sleep1Data?.asleepAt === "number" &&
      sleep1Data?.wakeBy === undefined,
      sleep1);
    const initialSessionId = String(sleep1Data?.sessionId ?? "");

    // Wait for keeper's asleep presence to propagate before reading ps so mesh='asleep' is observed
    const peerASeesAsleep = await until(() => peerA!.getRoster().find((p) => p.card.name === "sleeper-a" && p.status === "asleep"), 10_000);
    const psAsleep = await ask("ps");
    const psData = psAsleep.data;
    const psRows = (Array.isArray(psData) ? psData : (psData as { agents?: Array<Record<string, unknown>> } | undefined)?.agents ?? []) as Array<Record<string, unknown>>;
    const asleepRow = psRows.find((r) => r.name === "sleeper-a");
    check("Cell 1e: ps row while asleep reports status='asleep', mesh='asleep', same lifecycleUid, and no pid",
      asleepRow?.status === "asleep" && asleepRow?.mesh === "asleep" && asleepRow?.lifecycleUid === initialUid && asleepRow?.pid === undefined,
      asleepRow ?? psAsleep);
    check("Cell 1f: Peer A (saw agent live) reads status 'asleep'", Boolean(peerASeesAsleep), peerA.getRoster());

    // Peer B joins AFTER sleeper-a is asleep
    const peerBId = newIdentity();
    const peerBUid = mintLifecycleUid();
    const peerBCreds = await provisionAgent(provEp, staticAuth, peerBId, {
      subscribe: ["general"],
      allowSubscribe: ["general"],
      allowPublish: ["general"],
      role: "worker",
      lifecycleUid: peerBUid,
    });
    await provEp.stop().catch(() => {});
    const peerBOptions = {
      space: staticSpace,
      servers: staticBroker.servers,
      creds: peerBCreds,
      lifecycleUid: peerBUid,
      card: { id: peerBId.id, name: "peer-b", kind: "agent" as const },
      channels: ["general"],
      consume: false,
      heartbeatMs: 500,
      ttlMs: 6_000,
    };
    peerB = new CotalEndpoint(peerBOptions);
    peerB.on("error", () => {});
    await peerB.start();
    await peerB.waitForPresenceSnapshot();

    const peerBSeesAsleep = await until(() => peerB!.getRoster().find((p) => p.card.name === "sleeper-a" && p.status === "asleep"), 10_000);
    check("Cell 1g: Peer B (joined after sleep) reads status 'asleep'", Boolean(peerBSeesAsleep), peerB.getRoster());

    // Same-name spawn while asleep is refused with conflict sentence
    const sameNameSpawn = await mgr.startAgent({ name: "sleeper-a", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Cell 1h: Spawn under an asleep name is refused with '<name> is asleep on this Manager; wake it or stop it first'",
      !sameNameSpawn.ok && String(sameNameSpawn.error).includes("sleeper-a is asleep on this Manager; wake it or stop it first"),
      sameNameSpawn);
    if (sameNameSpawn.ok && sameNameSpawn.data && typeof (sameNameSpawn.data as { name?: unknown }).name === "string" && (sameNameSpawn.data as { name: string }).name !== "sleeper-a") {
      await ask("stop", { name: (sameNameSpawn.data as { name: string }).name, graceful: true });
    }

    // Both peers DM sleeper-a while it is asleep
    await sendPeerDm(peerA, "sleeper-a", "DM_FROM_PEER_A_WHILE_ASLEEP");
    await sendPeerDm(peerB, "sleeper-a", "DM_FROM_PEER_B_WHILE_ASLEEP");

    // Addendum 1 check on wake: if eviction fails for non-expired keeper, wake must fail closed and stay asleep!
    allowEviction = false;
    const blockedWake = await mgr.wake("sleeper-a");
    check("Addendum 1a: Wake fails closed and keeps seat asleep when non-expired keeper eviction is not verified",
      blockedWake?.ok === false && readSeatRecord(staticWs, staticSpace, "sleeper-a")?.state === "asleep",
      blockedWake);
    await wait(8_000); // Beyond the presence bucket's six-second TTL.
    await peerB.stop();
    peerB = new CotalEndpoint(peerBOptions);
    peerB.on("error", () => {});
    await peerB.start();
    await peerB.waitForPresenceSnapshot();
    const afterRefusal = [peerA, peerB].map((peer) => peer.getRoster().find((row) => row.card.name === "sleeper-a"));
    check("A refused wake keeps the same sleeper visible past the presence TTL to an existing and a fresh observer",
      afterRefusal.every((row) => row?.status === "asleep" && row.lifecycleUid === initialUid),
      afterRefusal.map((row) => row?.status ?? "absent"));
    allowEviction = true;

    const spawnWoken = mgr["spawnCustodied"].bind(mgr);
    mgr["spawnCustodied"] = (runtime, name, spec, cwd, custody) =>
      spawnWoken(runtime, name, { ...spec, confirm: undefined, confirmBefore: [{ prompt: "must not launch", key: "Enter" }] }, cwd, custody);
    try {
      const refused = await mgr.wake("sleeper-a");
      await wait(8_000);
      const row = peerA.getRoster().find((peer) => peer.card.name === "sleeper-a");
      check("A proved pre-launch refusal restores the sleeper's heartbeat after fencing",
        !refused.ok && refused.error?.includes("startup choices require a final confirmation prompt") &&
          row?.status === "asleep" && row.lifecycleUid === initialUid && !mgr["agents"].has("sleeper-a"), refused);
    } finally {
      mgr["spawnCustodied"] = spawnWoken;
    }

    const turnsBeforeWake = provider.turns.length;
    const wake1 = await mgr.wake("sleeper-a");
    const wake1Data = wake1.data as { name?: string; lifecycleUid?: string; sessionId?: string; conversation?: string; asleepForMs?: number } | undefined;
    check("Cell 1i: wake('sleeper-a') succeeds with same lifecycleUid, same sessionId, and conversation='same'",
      wake1?.ok === true &&
      wake1Data?.name === "sleeper-a" &&
      wake1Data?.lifecycleUid === initialUid &&
      wake1Data?.sessionId === initialSessionId &&
      wake1Data?.conversation === "same" &&
      typeof wake1Data?.asleepForMs === "number",
      wake1);

    const firstTurnAfterWake = await until(() => provider.turns.slice(turnsBeforeWake).find((t) =>
      t.allText.includes("DM_FROM_PEER_A_WHILE_ASLEEP") && t.allText.includes("DM_FROM_PEER_B_WHILE_ASLEEP"),
    ), 25_000);
    check("Cell 1j: First turn after wake carries both queued DMs and 'You were asleep from ... to ...' notice",
      Boolean(firstTurnAfterWake) && /You were asleep from .+ to .+\./.test(firstTurnAfterWake!.allText),
      firstTurnAfterWake?.allText);

    await until(() =>
      provider.inFlightRequests === 0 &&
      (() => {
        const p = peerA!.getRoster().find((r) => r.card.name === "sleeper-a");
        return p?.status === "idle" && (p.activeAt ?? 0) >= firstTurnAfterWake!.at;
      })(),
    20_000);

    // --- Cell 2: Sleep mid-turn ---
    const midTurnBefore = provider.turns.length;
    provider.holdActive = true;
    await sendPeerDm(peerA, "sleeper-a", "HOLD_TURN busy check");
    const heldStarted = await until(() =>
      provider.turns.slice(midTurnBefore).some((t) => t.allText.includes("HOLD_TURN busy check")) &&
      provider.inFlightRequests > 0,
    25_000);
    assert.ok(heldStarted, `sleeper-a did not start held turn: inFlight=${provider.inFlightRequests}`);
    const midTurnPid = (mgr as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get("sleeper-a")?.handle.pid;
    const midTurnSleep = await mgr.sleep("sleeper-a");
    check("Cell 2: Sleep mid-turn refuses LIFECYCLE_BLOCKED ('is in a turn') and leaves the process running",
      midTurnSleep?.ok === false &&
      String(midTurnSleep.error).includes("sleeper-a is in a turn") &&
      (mgr as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get("sleeper-a")?.handle.pid === midTurnPid &&
      (mgr as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get("sleeper-a")?.handle.status() === "running",
      midTurnSleep);
    provider.releaseHeld();
    await until(() => provider.inFlightRequests === 0 && peerA!.getRoster().find((p) => p.card.name === "sleeper-a" && p.status === "idle"), 20_000);

    // --- Cell 3: Sleep a seat holding a workflow turn ---
    const managedSleeper = (mgr as unknown as { agents: Map<string, { id: string; lifecycleUid: string }> }).agents.get("sleeper-a")!;
    const turnRelay = (mgr as unknown as { turnRelay: { pendingForSeat: (c: { owner: string; actor: string; uid: string }) => { goalId: string; payload: string } | undefined } }).turnRelay;
    const origPendingForSeat = turnRelay.pendingForSeat.bind(turnRelay);
    turnRelay.pendingForSeat = (c) =>
      c.actor === managedSleeper.id && c.uid === managedSleeper.lifecycleUid
        ? { goalId: "goal_workflow_hold_1", payload: "{}" }
        : origPendingForSeat(c);
    try {
      const heldTurnSleep = await mgr.sleep("sleeper-a");
      check("Cell 3: Sleep while holding a workflow turn refuses before any effect",
        heldTurnSleep?.ok === false &&
        String(heldTurnSleep.error).includes("sleeper-a holds workflow turn goal_workflow_hold_1; it can sleep after it yields the turn") &&
        (mgr as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get("sleeper-a")?.handle.status() === "running",
        heldTurnSleep);
    } finally {
      turnRelay.pendingForSeat = origPendingForSeat;
    }

    // --- Cell 4: Sleep a Claude Code seat ---
    const claudeCon = registry.resolve<Connector>("connector", "claude");
    const origClaudeBuild = claudeCon.buildLaunch.bind(claudeCon);
    const connectorCorePath = join(repoRoot, "extensions", "connector-core", "dist", "index.js");
    const stubClaudeScript = `
      import { readFileSync } from 'node:fs';
      import { pathToFileURL } from 'node:url';
      const { MeshAgent } = await import(pathToFileURL(${JSON.stringify(connectorCorePath)}).href);
      const o = JSON.parse(process.env.SMOKE_CLAUDE_LAUNCH);
      const agent = new MeshAgent({
        space: o.space, servers: o.servers, creds: readFileSync(o.creds, 'utf8'),
        lifecycleUid: o.lifecycleUid, id: o.id, name: o.name, kind: 'agent', tls: false,
        subscribe: ['general'], allowSubscribe: ['general'], allowPublish: ['general'],
        meta: o.managerInstanceId ? { 'ai.cotal.manager.instance': o.managerInstanceId } : undefined,
      }, process.env);
      agent.on('error', () => {});
      await agent.start();
      setInterval(() => {}, 60_000);
    `;
    (claudeCon as { requires?: string[] }).requires = ["node"];
    claudeCon.buildLaunch = (opts) => {
      if (opts.validateOnly) return { command: "", args: [] };
      const cleanEnv = { ...process.env };
      for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
      return {
        command: process.execPath,
        args: ["--input-type=module", "-e", stubClaudeScript],
        env: { ...cleanEnv, SMOKE_CLAUDE_LAUNCH: JSON.stringify({ space: opts.space, servers: opts.servers, creds: opts.creds, lifecycleUid: opts.lifecycleUid, id: opts.id, name: opts.name, managerInstanceId: (mgr as unknown as { managerInstanceId: string }).managerInstanceId }) } as Record<string, string>,
      };
    };
    try {
      const claudeSpawn = await mgr.startAgent({ name: "claude-seat", agent: "claude", model: "claude-opus-5-5", events: false });
      check("Cell 4a: Claude seat spawns for connector refusal probe", claudeSpawn.ok, claudeSpawn);
      const claudeSleep = await mgr.sleep("claude-seat");
      check("Cell 4b: Sleep a Claude Code seat refuses UNSUPPORTED by connector name",
        claudeSleep?.ok === false &&
        claudeSleep.code === "UNSUPPORTED" &&
        String(claudeSleep.error).includes("claude cannot continue the same conversation after a restart, so claude-seat cannot sleep; stop it instead if it should end"),
        claudeSleep);
      await until(() => peerA!.getRoster().find((p) => p.card.name === "claude-seat" && p.status === "idle"), 15_000);
      const stopClaude = await mgr["opStop"]({ name: "claude-seat", graceful: true }, "operator", true);
      assert.equal(stopClaude.ok, true, `stop claude-seat failed: ${JSON.stringify(stopClaude)}`);
      await until(() => !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("claude-seat"), 15_000);
    } finally {
      claudeCon.buildLaunch = origClaudeBuild;
    }

    // --- Cell 18: Sleep a seat that spawned a child, then stop the child and sleep the parent ---
    const parentSpawn = await mgr.startAgent({ name: "parent-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Cell 18a: Parent Pi seat spawns", parentSpawn.ok, parentSpawn);
    const parentManaged = (mgr as unknown as { agents: Map<string, { id: string }> }).agents.get("parent-seat")!;
    const parentPrincipal = principalKey(DEV_OWNER, parentManaged.id).key;
    const childSpawn = await mgr.startAgent({ name: "child-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false }, parentPrincipal);
    check("Cell 18b: Child Pi seat spawned by parent-seat", childSpawn.ok, childSpawn);
    await until(() => peerA!.getRoster().find((p) => p.card.name === "child-seat" && p.status === "idle"), 20_000);
    const childUid = (mgr as unknown as { agents: Map<string, { lifecycleUid: string }> }).agents.get("child-seat")?.lifecycleUid;

    const parentSleepRefused = await mgr.sleep("parent-seat");
    check("Cell 18c: Sleeping parent with live child refuses LIFECYCLE_BLOCKED and keeps child alive",
      parentSleepRefused?.ok === false &&
      String(parentSleepRefused.error).includes("parent-seat has running agents it started (child-seat); put them to sleep or stop them first") &&
      (mgr as unknown as { agents: Map<string, { lifecycleUid: string; handle: AgentHandle }> }).agents.get("child-seat")?.lifecycleUid === childUid &&
      (mgr as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get("child-seat")?.handle.status() === "running",
      parentSleepRefused);

    const stopChild = await ask("stop", { name: "child-seat", graceful: true });
    check("Cell 18d: Stopping child-seat succeeds", stopChild.ok, stopChild);
    await until(() => !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("child-seat"), 15_000);

    const parentSleepOk = await mgr.sleep("parent-seat");
    check("Cell 18e: After child stops, parent-seat sleeps cleanly", parentSleepOk?.ok === true, parentSleepOk);
    await ask("stop", { name: "parent-seat", graceful: true });

    // --- Cell 11: `stop` (`despawn`) a sleeping agent ---
    const stopperSpawn = await mgr.startAgent({ name: "stopper-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Cell 11a: stopper-seat spawns", stopperSpawn.ok, stopperSpawn);
    await until(() => peerA!.getRoster().find((p) => p.card.name === "stopper-seat" && p.status === "idle"), 20_000);
    const stopperSleep = await mgr.sleep("stopper-seat");
    check("Cell 11b: stopper-seat sleeps", stopperSleep?.ok === true, stopperSleep);
    await until(() => peerA!.getRoster().find((p) => p.card.name === "stopper-seat" && p.status === "asleep"), 10_000);

    // Addendum 1 check on despawn: if keeper eviction fails, alias stays held in retirement!
    allowEviction = false;
    const stopBlocked = await ask("stop", { name: "stopper-seat", graceful: true });
    const prematureRespawn = await mgr.startAgent({ name: "stopper-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Addendum 1b: Despawning a sleeping agent while keeper eviction fails holds the alias against respawn",
      !stopBlocked.ok && !prematureRespawn.ok && readSeatRecord(staticWs, staticSpace, "stopper-seat")?.state === "asleep",
      { stopBlocked, prematureRespawn });
    if (prematureRespawn.ok && prematureRespawn.data && typeof (prematureRespawn.data as { name?: unknown }).name === "string" && (prematureRespawn.data as { name: string }).name !== "stopper-seat") {
      await ask("stop", { name: (prematureRespawn.data as { name: string }).name, graceful: true });
    }
    allowEviction = true;

    // Now drive clean stop/respawn once eviction succeeds (pin Manager instanceId in case presence already cleared)
    const stopRetried = await mgr["opStop"]({ name: "stopper-seat", graceful: true }, "operator", true);
    const retriedRespawn = await until(async () => {
      if (mgr!["retirement"].hasHold("stopper-seat")) return false;
      const retry = await mgr!.startAgent({ name: "stopper-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
      return retry.ok && (retry.data as { name?: string })?.name === "stopper-seat" ? retry : false;
    }, 20_000, 500);
    check("Cell 11c: Once keeper revocation + eviction completes, seat record is cleared and exact alias respawns cleanly",
      stopRetried.ok && Boolean(retriedRespawn) &&
      (mgr as unknown as { agents: Map<string, unknown> }).agents.has("stopper-seat") &&
      readSeatRecord(staticWs, staticSpace, "stopper-seat")?.state !== "asleep");
    await mgr["opStop"]({ name: "stopper-seat", graceful: true }, "operator", true);
    await until(() => !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("stopper-seat") && !(mgr as unknown as { retirement: { retiring: Map<string, unknown> } }).retirement.retiring.has("stopper-seat"), 15_000);

    // --- Cell 13: Delete the Pi session file while asleep, DM the seat, wake ---
    const freshSpawn = await mgr.startAgent({ name: "fresh-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Cell 13a: fresh-seat spawns", freshSpawn.ok, freshSpawn);
    await until(() => peerA!.getRoster().find((p) => p.card.name === "fresh-seat" && p.status === "idle"), 20_000);
    const preFreshTurns = provider.turns.length;
    await sendPeerDm(peerA, "fresh-seat", "Persist fresh-seat session before sleep");
    await until(() => provider.turns.slice(preFreshTurns).find((t) => t.allText.includes("Persist fresh-seat session before sleep")), 25_000);
    await until(() => peerA!.getRoster().find((p) => p.card.name === "fresh-seat" && p.status === "idle"), 20_000);

    const freshSleep = await mgr.sleep("fresh-seat");
    const freshSleepData = freshSleep.data as { sessionId?: string; lifecycleUid?: string } | undefined;
    const freshRec = readSeatRecord(staticWs, staticSpace, "fresh-seat");
    check("Cell 13b: fresh-seat sleeps with persisted sessionDigest",
      freshSleep?.ok === true && freshRec?.version === "cotal-seat-record/v2" && Boolean(freshRec.sleep?.sessionDigest),
      freshSleep);
    const oldSessionId = String(freshSleepData?.sessionId ?? "");
    const freshUid = String(freshSleepData?.lifecycleUid ?? "");
    const sessionFile = oldSessionId ? findPiSessionFile(sandboxHome, oldSessionId) : undefined;
    check("Cell 13c: Located persisted Pi session file on disk", Boolean(sessionFile), sessionFile);
    if (sessionFile) rmSync(sessionFile, { force: true });

    await sendPeerDm(peerA, "fresh-seat", "DM_AFTER_SESSION_DELETED");
    const preFreshWakeTurns = provider.turns.length;
    const freshWake = await mgr.wake("fresh-seat");
    const freshWakeData = freshWake.data as { conversation?: string; lifecycleUid?: string; sessionId?: string } | undefined;
    check("Cell 13d: Waking after session deletion succeeds with conversation='fresh', same lifecycleUid, and a new sessionId",
      freshWake?.ok === true &&
      freshWakeData?.conversation === "fresh" &&
      freshWakeData?.lifecycleUid === freshUid &&
      typeof freshWakeData?.sessionId === "string" &&
      freshWakeData?.sessionId !== oldSessionId &&
      findPiSessionFile(sandboxHome, oldSessionId) === undefined,
      freshWake);

    const freshWakeTurn = await until(() => provider.turns.slice(preFreshWakeTurns).find((t) => t.allText.includes("DM_AFTER_SESSION_DELETED")), 25_000);
    check("Cell 13e: First turn in fresh conversation carries gone-conversation notice, wake notice, and queued DM",
      Boolean(freshWakeTurn) &&
      freshWakeTurn!.allText.includes(`Your earlier conversation ${oldSessionId} was gone when you woke, so this is a new one.`) &&
      /You were asleep from .+ to .+\./.test(freshWakeTurn!.allText),
      freshWakeTurn?.allText);
    await ask("stop", { name: "fresh-seat", graceful: true });
    await until(() => !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("fresh-seat"), 15_000);

    // --- Cell 9: Wake at the seat cap ---
    const capSleep = await mgr.sleep("sleeper-a");
    check("Cell 9a: sleeper-a sleeps before seat-cap test (does not count against cap)", capSleep?.ok === true, capSleep);
    mgr["config"].seatCap = 1;
    const blockerSpawn = await mgr.startAgent({ name: "blocker-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Cell 9b: Another agent spawns into the 1-seat cap because sleeping sleeper-a does not count against occupancy",
      blockerSpawn.ok,
      blockerSpawn);

    await sendPeerDm(peerA, "sleeper-a", "DM_KEPT_ACROSS_CAP_REFUSAL");
    const capWakeRefused = await mgr.wake("sleeper-a");
    check("Cell 9c: Wake at the seat cap refuses CONFLICT with '<name> stays asleep and its messages stay kept'",
      capWakeRefused?.ok === false &&
      capWakeRefused.code === "CONFLICT" &&
      String(capWakeRefused.error).includes("sleeper-a stays asleep and its messages stay kept") &&
      readSeatRecord(staticWs, staticSpace, "sleeper-a")?.state === "asleep",
      capWakeRefused);

    await ask("stop", { name: "blocker-seat", graceful: true });
    await until(() => !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("blocker-seat"), 15_000);
    mgr["config"].seatCap = SEAT_CAP_UNLIMITED;

    const preCapWakeTurns = provider.turns.length;
    const capWakeOk = await mgr.wake("sleeper-a");
    check("Cell 9d: Once capacity frees, sleeper-a wakes and receives the DM queued before the cap refusal",
      capWakeOk?.ok === true,
      capWakeOk);
    const capTurn = await until(() => provider.turns.slice(preCapWakeTurns).find((t) => t.allText.includes("DM_KEPT_ACROSS_CAP_REFUSAL")), 25_000);
    check("Cell 9e: Queued DM arrived in first turn after post-cap wake", Boolean(capTurn));
    await until(() => peerA!.getRoster().find((p) => p.card.name === "sleeper-a" && p.status === "idle"), 20_000);

    // --- Addendum 2: Stop timeout during `sleep` (`waitForExit` timeout) ---
    const timeoutSpawn = await mgr.startAgent({ name: "timeout-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Addendum 2a: timeout-seat spawns", timeoutSpawn.ok, timeoutSpawn);
    await until(() => peerA!.getRoster().find((p) => p.card.name === "timeout-seat" && p.status === "idle"), 20_000);
    const timeoutManaged = (mgr as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get("timeout-seat")!;
    const realStop = timeoutManaged.handle.stop.bind(timeoutManaged.handle);
    const realWaitForExit = timeoutManaged.handle.waitForExit!.bind(timeoutManaged.handle);
    timeoutManaged.handle.stop = () => { /* simulate wedged stop so waitForExit times out */ };
    timeoutManaged.handle.waitForExit = () => new Promise<void>(() => {});
    const stopConfig: { sleepStopTimeoutMs?: number } = mgr["config"];
    const prevStopWaitMs = stopConfig.sleepStopTimeoutMs;
    stopConfig.sleepStopTimeoutMs = 400;
    try {
      const unconfirmedSleep = await mgr.sleep("timeout-seat");
      check("Addendum 2b: waitForExit timeout keeps live custody in agents + v1/live seat record, writes no asleep presence, and reports unconfirmed without 'still running'",
        unconfirmedSleep?.ok === false &&
        String(unconfirmedSleep.error).includes("timeout-seat's stop did not confirm within") &&
        String(unconfirmedSleep.error).includes("custody was kept") &&
        !String(unconfirmedSleep.error).includes("still running") &&
        (mgr as unknown as { agents: Map<string, unknown> }).agents.has("timeout-seat") &&
        readSeatRecord(staticWs, staticSpace, "timeout-seat")?.state === "live",
        unconfirmedSleep);
    } finally {
      stopConfig.sleepStopTimeoutMs = prevStopWaitMs;
      timeoutManaged.handle.stop = realStop;
      timeoutManaged.handle.waitForExit = realWaitForExit;
      await ask("stop", { name: "timeout-seat", graceful: true });
    }

    const exitSpawn = await mgr.startAgent({ name: "timeout-exit-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    assert.ok(exitSpawn.ok, JSON.stringify(exitSpawn));
    const exiting = mgr["agents"].get("timeout-exit-seat")!;
    const provedExit = exiting.handle.waitForExit!.bind(exiting.handle);
    exiting.handle.stop = () => {};
    exiting.handle.waitForExit = () => new Promise<void>(() => {});
    let activeDuringRollback = false;
    onEviction = async () => {
      onEviction = undefined;
      exiting.handle.waitForExit = provedExit;
      process.kill(exiting.handle.pid!, "SIGTERM");
      await provedExit();
      // Let the already-armed exit callback run while rollback owns the exit.
      await wait(100);
      const slot = await mgr!["readStaticReconcileSlot"](exiting.name);
      activeDuringRollback = mgr!["agents"].get(exiting.name) === exiting && slot?.phase === "active" && slot.lifecycleUid === exiting.lifecycleUid;
    };
    stopConfig.sleepStopTimeoutMs = 400;
    const sleepThenExit = await mgr.sleep("timeout-exit-seat");
    stopConfig.sleepStopTimeoutMs = prevStopWaitMs;
    onEviction = undefined;
    const normallyRetired = await until(async () => (await mgr!["readStaticReconcileSlot"]("timeout-exit-seat"))?.phase === "retired", 15_000);
    check("Blocker P1a: stop timeout rollback keeps the lifecycle intact until the natural exit can take its normal retirement path",
      !sleepThenExit.ok && sleepThenExit.outcome === "unknown" && activeDuringRollback && normallyRetired,
      { sleepThenExit, activeDuringRollback, normallyRetired });

    assert.ok((await mgr.startAgent({ name: "timeout-despawn-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false })).ok);
    const despawning = mgr["agents"].get("timeout-despawn-seat")!;
    const despawnStop = despawning.handle.stop.bind(despawning.handle);
    const despawnExit = despawning.handle.waitForExit!.bind(despawning.handle);
    let stopCalls = 0;
    despawning.handle.stop = () => { stopCalls++; };
    despawning.handle.waitForExit = () => stopCalls === 1 ? new Promise<void>(() => {}) : despawnExit();
    let terminal: Promise<Awaited<ReturnType<Manager["wake"]>>> | undefined;
    let terminalSettled = false;
    onEviction = async () => {
      onEviction = undefined;
      const request = mgr!["opStop"]({ name: despawning.name }, "operator", true);
      terminal = request;
      void request.then(() => { terminalSettled = true; });
    };
    stopConfig.sleepStopTimeoutMs = 400;
    const sleepThenDespawn = await mgr.sleep(despawning.name);
    stopConfig.sleepStopTimeoutMs = prevStopWaitMs;
    assert.ok(terminal, "concurrent stop never reached rollback");
    await until(() => stopCalls > 1 || terminalSettled, 5_000);
    const slotBeforeExit = await mgr["readStaticReconcileSlot"](despawning.name);
    const keptUntilExit = mgr["agents"].get(despawning.name) === despawning && !terminalSettled && slotBeforeExit?.phase === "active";
    despawnStop({ graceful: false });
    await despawnExit();
    const terminalReply = await terminal;
    const despawnRetired = await until(async () => (await mgr!["readStaticReconcileSlot"](despawning.name))?.phase === "retired", 15_000);
    check("Blocker P1b: concurrent despawn waits for sleep rollback and proves exit before retiring",
      !sleepThenDespawn.ok && sleepThenDespawn.outcome === "unknown" && keptUntilExit && terminalReply.ok && despawnRetired,
      { sleepThenDespawn, keptUntilExit, terminalReply, despawnRetired, stopCalls });

    await checkPrepareRollback(mgr, peerA, provider, staticWs, staticSpace, join(scratch, "rollback.sock"), (allowed) => { allowEviction = allowed; });
    await checkKeeperRecordWriteFailure(mgr, peerA, provider, staticWs, staticSpace, (allowed) => { allowEviction = allowed; });

    // --- Cell 5 & Cell 20: Sleep, stop Manager (and expire static seat credential for expired-cred-seat), restart Manager, wake both ---
    const expSpawn = await mgr.startAgent({ name: "expired-cred-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Cell 20a: expired-cred-seat spawns on static mesh", expSpawn.ok, expSpawn);
    await until(() => peerA!.getRoster().find((p) => p.card.name === "expired-cred-seat" && p.status === "idle"), 20_000);

    const sleepBeforeRestart = await mgr.sleep("sleeper-a");
    const expSleep = await mgr.sleep("expired-cred-seat");
    check("Cell 5a: Both sleeper-a and expired-cred-seat sleep before Manager restart",
      sleepBeforeRestart?.ok === true && expSleep?.ok === true,
      { sleepBeforeRestart, expSleep });

    // Overwrite expired-cred-seat's materialized static credential with a 1-second TTL JWT for the same seed, then let it expire while Manager is down!
    const expRecord = readSeatRecord(staticWs, staticSpace, "expired-cred-seat");
    if (expRecord?.agent.identity.mode === "static") {
      const credPath = expRecord.agent.identity.credential.path;
      const secrets = workspaceSecretStore(staticWs);
      const { agentSecretKeyForFile, materializeSecretToFile } = await import("@cotal-ai/workspace");
      const { identityFromCreds } = await import("@cotal-ai/core");
      const currentCreds = readFileSync(credPath, "utf8");
      const seatIdentity = identityFromCreds(currentCreds);
      const shortCreds = await mintCreds(staticAuth, seatIdentity, "agent", {
        allowSubscribe: ["general"],
        allowPublish: ["general"],
        lifecycleUid: expRecord.agent.identity.lifecycleUid,
        expiresInSeconds: 1,
      });
      await secrets.put(agentSecretKeyForFile(credPath, staticSpace), shortCreds);
      await materializeSecretToFile(secrets, agentSecretKeyForFile(credPath, staticSpace), credPath);
      const updatedDigest = createHash("sha256").update(readFileSync(credPath)).digest("hex");
      const rawSeatJson = JSON.parse(readFileSync(seatRecordPath(staticWs, staticSpace, "expired-cred-seat"), "utf8"));
      rawSeatJson.agent.identity.credential.sha256 = updatedDigest;
      writeFileSync(seatRecordPath(staticWs, staticSpace, "expired-cred-seat"), `${JSON.stringify(rawSeatJson)}\n`, { mode: 0o600 });
    }

    await mgr.stop();
    mgr = undefined;
    await wait(2_200); // ensure the 1-second static credential is expired before Manager restarts

    mgr = new Manager({ space: staticSpace, servers: staticBroker.servers, runtime: "pty", workspaceRoot: staticWs });
    await mgr.start();

    check("Cell 5b: Restarted Manager neither adopts into live agents nor retires sleeping seats at boot",
      !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("sleeper-a") &&
      !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("expired-cred-seat") &&
      readSeatRecord(staticWs, staticSpace, "sleeper-a")?.state === "asleep" &&
      readSeatRecord(staticWs, staticSpace, "expired-cred-seat")?.state === "asleep");

    const asleepRestored = await until(() =>
      peerA!.getRoster().find((p) => p.card.name === "sleeper-a" && p.status === "asleep") &&
      peerA!.getRoster().find((p) => p.card.name === "expired-cred-seat" && p.status === "asleep"),
    12_000);
    check("Cell 5c: Restarted Manager restores presence-keeper 'asleep' heartbeats for sleeping seats", Boolean(asleepRestored), peerA.getRoster());

    const wakeAfterRestart = await mgr.wake("sleeper-a");
    check("Cell 5d: sleeper-a wakes cleanly after Manager restart",
      wakeAfterRestart?.ok === true && (wakeAfterRestart.data as { lifecycleUid?: string } | undefined)?.lifecycleUid === initialUid,
      wakeAfterRestart);

    const wakeExpiredStatic = await mgr.wake("expired-cred-seat");
    check("Cell 20b: expired-cred-seat renews its expired static credential before broker probe and wakes cleanly",
      wakeExpiredStatic?.ok === true,
      wakeExpiredStatic);

    const crashSpawn = await mgr.startAgent({ name: "crash-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    assert.equal(crashSpawn.ok, true, JSON.stringify(crashSpawn));
    assert.equal((await mgr.sleep("crash-seat")).ok, true);
    await mgr.stop();
    mgr = undefined;
    const crashCustodyRoot = mkdtempSync(join(tmpdir(), "crash-"));
    const crashCustody = new CustodialPtyRuntime(crashCustodyRoot);
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
    const crashHost = spawnProcess(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), staticWs, staticSpace, staticBroker.servers, crashCustodyRoot], {
      env: { ...cleanEnv, COTAL_HOME: sandboxCotalHome, COTAL_SLEEP_SMOKE_CRASH_HOST: "1" }, stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const crashExit = new Promise((resolveExit) => crashHost.once("exit", resolveExit));
    let crashEvent: { pid?: number; start?: string; reference?: NonNullable<AgentHandle["reference"]>; result?: unknown } | undefined;
    crashHost.on("message", (value) => { crashEvent = value as typeof crashEvent; });
    let transitionRecorded = false;
    try {
      assert.ok(await until(() => crashEvent, 45_000), "wake never reached process readiness");
      assert.equal(typeof crashEvent?.pid, "number", JSON.stringify(crashEvent));
      assert.ok(crashEvent?.start);
      assert.ok(crashEvent.reference);
      const record = JSON.parse(readFileSync(seatRecordPath(staticWs, staticSpace, "crash-seat"), "utf8"));
      transitionRecorded = record.state === "waking";
    } finally {
      crashHost.kill("SIGKILL");
      await crashExit;
    }
    mgr = new Manager({ space: staticSpace, servers: staticBroker.servers, runtime: "pty", workspaceRoot: staticWs });
    const wakeProcessLive = () => {
      const fields = crashEvent?.pid === undefined ? undefined : processStatFields(crashEvent.pid);
      return fields !== undefined && fields[19] === crashEvent?.start && fields[0] !== "Z" && fields[0] !== "X";
    };
    try {
      await mgr.start();
      const rebootRecord = readSeatRecord(staticWs, staticSpace, "crash-seat");
      const keeperCount = rebootRecord?.version === "cotal-seat-record/v2" ? rebootRecord.sleep?.keepers?.length ?? 0 : 0;
      const originalProcess = Number(wakeProcessLive());
      const liveSlot = mgr["agents"].has("crash-seat");
      const sameLifecycle = rebootRecord?.agent.identity.lifecycleUid === (crashSpawn.data as { lifecycleUid?: string })?.lifecycleUid;
      const retry = await mgr.wake("crash-seat");
      const despawn = await mgr["opStop"]({ name: "crash-seat" }, "operator", true);
      check("Blocker P0: crash after placement before proof, reboot preserves single-writer custody",
        transitionRecorded && sameLifecycle && !liveSlot && keeperCount === 0 && originalProcess === 1 &&
          !retry.ok && retry.code === "OPERATION_UNKNOWN" && !despawn.ok && despawn.code === "OPERATION_UNKNOWN",
        { transitionRecorded, sameLifecycle, liveSlot, keeperCount, originalProcess, retry, despawn });
    } finally {
      const evidence = await crashCustody.reap(crashEvent!.reference!);
      assert.equal(evidence.outcome, "reaped");
      assert.ok(!wakeProcessLive(), "the crash fixture Pi did not exit");
      rmSync(crashCustodyRoot, { recursive: true, force: true });
    }
    await mgr["opStop"]({ name: "crash-seat" }, "operator", true);

    const ambiguousName = "ambiguous-wake-seat";
    writePersona(staticWs, ambiguousName);
    const spawned = await mgr.startAgent({ name: ambiguousName, agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    assert.ok(spawned.ok, JSON.stringify(spawned));
    const slept = await mgr.sleep(ambiguousName);
    assert.ok(slept.ok, JSON.stringify(slept));
    const spawnWokenAfterCrash = mgr["spawnCustodied"].bind(mgr);
    let unconfirmedHandle: AgentHandle | undefined;
    const awaitReadiness = mgr["awaitReadiness"].bind(mgr);
    mgr["awaitReadiness"] = async (agent, ...args) => {
      if (agent.name !== ambiguousName) return awaitReadiness(agent, ...args);
      throw new Error("simulated unclassified wake launch failure");
    };
    const awaitHandleExit = mgr["awaitHandleExit"].bind(mgr);
    mgr["awaitHandleExit"] = async (handle) => {
      if (handle !== unconfirmedHandle) return awaitHandleExit(handle);
      throw new Error("simulated missing exit proof");
    };
    mgr["spawnCustodied"] = async (...args) => {
      const handle = await spawnWokenAfterCrash(...args);
      if (args[1] === ambiguousName) unconfirmedHandle = handle;
      return handle;
    };
    try {
      const unknown = await mgr.wake(ambiguousName);
      const retry = await mgr.wake(ambiguousName);
      const record = readSeatRecord(staticWs, staticSpace, ambiguousName);
      const entry = mgr["sleepComponent"].asleepEntry(ambiguousName);
      check("A failed wake without exit proof keeps custody without starting a competing presence keeper",
        !unknown.ok && unknown.code === "OPERATION_UNKNOWN" && unknown.outcome === "unknown" &&
          unknown.error?.includes("simulated unclassified wake launch failure") && !retry.ok && retry.code === "OPERATION_UNKNOWN" &&
          record?.state === "waking" && entry !== undefined && entry.keeper === undefined,
        { unknown, retry, state: record?.state });
    } finally {
      mgr["spawnCustodied"] = spawnWokenAfterCrash;
      mgr["awaitReadiness"] = awaitReadiness;
      mgr["awaitHandleExit"] = awaitHandleExit;
      if (unconfirmedHandle) await awaitHandleExit(unconfirmedHandle);
    }
  } finally {
    await provEp?.stop().catch(() => {});
    await peerA?.stop().catch(() => {});
    await peerB?.stop().catch(() => {});
    await mgr?.stop({ withAgents: true }).catch(() => {});
    await staticDelivery?.stop().catch(() => {});
    await staticBroker.stop().catch(() => {});
  }

  // ---------------------------------------------------------------------------
  // PART B: Cell 19 — Open mesh sleep refusal
  // ---------------------------------------------------------------------------
  {
    const { pickFreePort } = await import("./_free-port.js");
    const { spawn } = await import("node:child_process");
    const { SMOKE_BROKER_TOKEN, killAndAwaitExit, teardownOnSignal } = await import("@cotal-ai/smoke-kit");
    const { isReachable } = await import("@cotal-ai/core");
    const openPort = await pickFreePort();
    const openServers = `nats://127.0.0.1:${openPort}`;
    const openDir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
    writeFileSync(join(openDir, "open.conf"), `host: 127.0.0.1\nport: ${openPort}\njetstream { store_dir: "${join(openDir, "js")}" }\n`);
    const openSrv = spawn("nats-server", ["-c", join(openDir, "open.conf")], { stdio: "ignore" });
    const releaseOpen = teardownOnSignal(openSrv, openDir);
    const openWs = realpathSync(mkdtempSync(join(scratch, "ws-open-")));
    const openSpace = `sleep-open-${randomUUID().slice(0, 8)}`;
    writePersona(openWs, "open-pi");
    let openMgr: Manager | undefined;
    try {
      await until(() => isReachable(openServers), 10_000);
      await setupSpaceStreams({ space: openSpace, servers: openServers });
      openMgr = new Manager({ space: openSpace, servers: openServers, runtime: "pty", workspaceRoot: openWs });
      await openMgr.start();
      const openSpawn = await openMgr.startAgent({ name: "open-pi", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
      check("Cell 19a: Pi seat spawns on open mesh", openSpawn.ok, openSpawn);
      const openPid = (openMgr as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get("open-pi")?.handle.pid;
      const openSleep = await openMgr.sleep("open-pi");
      check("Cell 19b: Sleep on open mesh refuses UNSUPPORTED before any effect",
        openSleep?.ok === false &&
        openSleep.code === "UNSUPPORTED" &&
        String(openSleep.error).includes("open-pi cannot sleep on an open mesh: its direct messages would be lost after ten minutes asleep; stop it instead, or run the mesh with authentication") &&
        (openMgr as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get("open-pi")?.handle.pid === openPid,
        openSleep);
    } finally {
      await openMgr?.stop({ withAgents: true }).catch(() => {});
      await killAndAwaitExit(openSrv).catch(() => {});
      rmSync(openDir, { recursive: true, force: true });
      releaseOpen();
    }
  }

  // ---------------------------------------------------------------------------
  // PART C: User-auth mesh (Cells 8 & 21 + Addendum 3 + remote keepPresence / eviction)
  // ---------------------------------------------------------------------------
  {
    const { SignJWT, generateKeyPair, exportJWK, decodeJwt } = createRequire(new URL("../../auth/package.json", import.meta.url))("jose") as any;
    const pair = await generateKeyPair("EdDSA", { extractable: true });
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "sleep-idp", alg: "EdDSA", use: "sig" };
    const idp = createServer((q, s) => {
      if (q.url !== "/api/auth/jwks") { s.writeHead(404).end(); return; }
      s.setHeader("content-type", "application/json");
      s.end(JSON.stringify({ keys: [jwk] }));
    });
    await new Promise<void>((r) => idp.listen(0, "127.0.0.1", r));
    const origin = `http://127.0.0.1:${(idp.address() as { port: number }).port}`;
    const signIdp = (sub: string) =>
      new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: jwk.kid }).setIssuer(origin).setAudience(origin).setSubject(sub).setIssuedAt().setExpirationTime("10m").sign(pair.privateKey);

    const fx = await startHostedAuthFixture("sleep-user", 1);
    const acc = fx.accounts[0]!;
    writeFileSync(join(acc.stateDir, "idp.json"), JSON.stringify({ ver: 1, url: `${origin}/api/auth`, issuer: origin, audience: origin, jwksUri: `${origin}/api/auth/jwks` }), { mode: 0o600 });

    const userRoot = realpathSync(mkdtempSync(join(scratch, "ws-user-")));
    const controlRoot = realpathSync(mkdtempSync(join(scratch, "ws-user-ctl-")));
    for (const alias of ["user_short", "user_unknown_exp", "user_wakeby", "user_regrant"]) {
      writePersona(userRoot, alias);
    }

    const ownerSecret = (await authPkg.loadOwnerSecret(acc.store, acc.space))!;
    const owner = authPkg.deriveOwnerForIdpSubject(ownerSecret, origin, "owner");
    authPkg.grantActor(acc.stateDir, { owner, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise"], allowSubscribe: ["general"], allowPublish: ["general"] });
    authPkg.grantActor(acc.stateDir, { owner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn"], allowSubscribe: ["general"], allowPublish: ["general"] });
    const idpToken = await signIdp("owner");

    const controlState = (await import("../src/remote-authority.js")).loadOrCreateRemoteManagerIdentity(controlRoot, acc.space);
    const assignment = { v: 1 as const, space: acc.space, accountPublicKey: acc.accountPublicKey, instanceId: controlState.instanceId, lifecycleUid: controlState.lifecycleUid, assignmentRevision: 1, state: "assigned" as const };

    let authService: Awaited<ReturnType<typeof authPkg.startAuthService>> | undefined;
    let userDelivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
    let ctlMgr: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
    let userMgr: Awaited<ReturnType<typeof nativeRemoteManager>> | undefined;
    let callerNc: NatsConnection | undefined;

    try {
      await setupSpaceStreams({ space: acc.space, servers: fx.servers, creds: await mintCreds(acc.auth, newIdentity(), "provisioner") });
      userDelivery = await bootDeliveryDaemon({ space: acc.space, servers: fx.servers, auth: acc.auth, reloadStoreIdentity: acc.store.identity });
      authService = await authPkg.startAuthService({
        context: { accountPublicKey: acc.accountPublicKey, lifecycleUid: mintLifecycleUid() },
        space: acc.space,
        servers: fx.servers,
        stateDir: acc.stateDir,
        store: acc.store,
        storeIdentity: acc.store.identity,
        publicFace: { port: 0, trustedProxy: false },
        platformControl: { observeAssignment: async () => assignment },
      });
      authPkg.saveAuthServiceInfo(acc.stateDir, { url: authService.url, cap: authService.cap, pid: process.pid });

      const humanCall = async (request: any) => {
        const res = await fetch(`${authService!.publicUrl}/manager-service-authority`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ idpToken, request }),
        });
        const body = await res.json() as any;
        if (!res.ok) throw new Error(`authority refused ${request.kind}: ${body.error}`);
        return body;
      };
      const controlCall = (request: any) =>
        authService!.platformControlAuthority!({ v: 1, kind: "platform-control-authority", space: acc.space, accountPublicKey: acc.accountPublicKey, assignmentRevision: 1, request });

      const { remotePresenceKeeperAuthority } = await import("../src/remote-authority.js");
      ctlMgr = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: controlRoot, exchangeUrl: authService.publicUrl!, execution: "none", call: controlCall, ManagerClass: Manager });
      const maxDurationMs = 7 * 24 * 60 * 60_000;
      class CappedSleepManager extends Manager {
        constructor(options: ManagerOptions) { super({ ...options, sleepMaxDurationMs: maxDurationMs }); }
      }
      userMgr = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: userRoot, exchangeUrl: authService.publicUrl!, execution: "runtime", call: humanCall, ManagerClass: CappedSleepManager });
      Object.assign(userMgr.remote, remotePresenceKeeperAuthority({
        state: userMgr.state,
        owner: userMgr.owner,
        call: humanCall,
        maintain: humanCall,
      }));

      const exRes = await fetch(`${authService.publicUrl}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idpToken, actor: "launcher", view: "manager-caller", managerInstanceId: userMgr.state.instanceId }),
      });
      const exBody = await exRes.json() as any;
      assert.equal(exRes.status, 200, `launcher exchange failed: ${JSON.stringify(exBody)}`);
      const ncOpts = standaloneConnectOpts({ bearer: exBody.token, sentinelCreds: acc.sentinelCreds, tls: false });
      callerNc = await connect({ servers: fx.servers, ...ncOpts });
      const epCaller = await issuedUserCaller(callerNc, acc.space, String(ncOpts.name), {
        owner,
        actor: "launcher",
        uid: (decodeJwt(exBody.token) as any).act.lifecycleUid,
      });
      const svc = await resolveService(callerNc, acc.space, "manager", epCaller, { instanceId: userMgr.state.instanceId });

      const spawnUserSeat = async (name: string) => {
        const r = await invokeCommand(callerNc!, acc.space, svc, "spawn", { name, agent: "pi", model: "mock/gpt-6.2-sol", events: false }, { deadlineMs: 30_000 });
        assert.equal(r.reply.ok, true, `spawn ${name} failed: ${JSON.stringify(r.reply)}`);
        const joined = await until(() => (userMgr!.manager as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get(name)?.handle.status() === "running" &&
          !userMgr!.manager["agentGoals"].has(name) &&
          userMgr!.manager["ep"].getRoster().some((p: Presence) => p.card.name === name && p.status === "idle"), 30_000);
        assert.ok(joined, `user seat ${name} did not reach idle on the mesh`);
        return (userMgr!.manager as unknown as { agents: Map<string, { lifecycleUid: string }> }).agents.get(name)!.lifecycleUid;
      };

      // Keep the remote v1 assertion and exercise the real local provider's loopback read.
      const baseValidateRetained = userMgr.remote.validateRetainedAgent;
      userMgr.remote.validateRetainedAgent = async (input) => {
        const retained = await baseValidateRetained(input);
        assert.equal(retained.rootExpiresAt, undefined, "v1 request did not opt into an expiry field");
        return authPkg.cotalAuthProvider.validateRetainedAgent({
          ...input,
          store: acc.store,
          dir: acc.stateDir,
          space: acc.space,
          includeRootExpiry: true,
        });
      };

      const setRootCredentialExp = async (actor: string, lifecycleUid: string, newExpMs: number) => {
        const execCreds = await mintCreds(acc.auth, newIdentity(), "lifecycle-executor", {
          lifecycleExecutor: { owner, actor, lifecycleUid, alias: actor },
        });
        const kvNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: execCreds, tls: false }), maxReconnectAttempts: 0 });
        try {
          const kvm = new Kvm(kvNc);
          const recordsKv = await kvm.open(recordsBucket(acc.space));
          const authKv = await kvm.open(epAuthBucket(acc.space));
          const headEntry = await recordsKv.get(`lifecycle.${owner}.${actor}`);
          assert.ok(headEntry, `missing lifecycle head for ${owner}.${actor}`);
          const head = JSON.parse(new TextDecoder().decode(headEntry.value)) as { currentCredentialId: string };
          const key = credRowKey(lifecycleUid, head.currentCredentialId);
          const rowEntry = await authKv.get(key);
          assert.ok(rowEntry, `missing root cred row ${key}`);
          const row = parseLedgerRow(rowEntry.value, key);
          await authKv.put(key, new TextEncoder().encode(JSON.stringify({ ...row, exp: newExpMs })));
        } finally {
          await kvNc.drain().catch(() => kvNc.close());
        }
      };

      // --- Addendum 3: a 0.192.0-shaped loopback service has no retained expiry route ---
      const unknownUid = await spawnUserSeat("user_unknown_exp");
      const unknownManaged = (userMgr.manager as unknown as {
        agents: Map<string, {
          lifecycleUid: string;
          handle: AgentHandle;
          control?: { path: string; token: string; version: number };
        }>;
      }).agents.get("user_unknown_exp")!;
      let quiesceAttempts = 0;
      let pauseAttempts = 0;
      let stopAttempts = 0;
      const origControl = unknownManaged.control;
      assert.ok(origControl, "the user Pi seat must expose its real control endpoint");
      const spySocketPath = join(scratch, `quiesce-spy-${randomUUID().slice(0, 8)}.sock`);
      const spyServer = createNetServer((conn) => {
        quiesceAttempts++;
        conn.destroy();
      });
      await new Promise<void>((r) => spyServer.listen(spySocketPath, r));
      unknownManaged.control = { ...origControl, path: spySocketPath };
      const origHandleStop = unknownManaged.handle.stop.bind(unknownManaged.handle);
      const handleWithPauseProbe: AgentHandle & { pause?: () => Promise<void> } = unknownManaged.handle;
      const origHandlePause = handleWithPauseProbe.pause;
      unknownManaged.handle.stop = (opts) => { stopAttempts++; origHandleStop(opts); };
      handleWithPauseProbe.pause = async () => { pauseAttempts++; };
      let legacyExpiryReads = 0;
      const legacyService = createServer((req, res) => {
        if (req.method === "POST" && req.url === "/managed-lifecycle/retained-expiry") legacyExpiryReads++;
        req.resume();
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "unknown path - /health, /jwks, /exchange, /manager-service-authority, /manager-instances, /manager-service-authority/verify-enrollment, /interactive-lifecycle/retire, /managed-lifecycle/activate, /managed-lifecycle/retire, /chat-session/open, /chat-session/bearer, /chat-session/retire" }));
      });
      await new Promise<void>((r) => legacyService.listen(0, "127.0.0.1", r));
      const legacyUrl = `http://127.0.0.1:${(legacyService.address() as { port: number }).port}`;
      try {
        authPkg.saveAuthServiceInfo(acc.stateDir, { url: legacyUrl, cap: authService.cap, pid: process.pid });
        const unknownSleep = await userMgr.manager.sleep("user_unknown_exp", {
          caller: principalKey(owner, "launcher").key,
          admin: false,
          epCaller: { owner, actor: "launcher", uid: epCaller.uid },
        });
        check("Addendum 3: 0.192.0-shaped auth service refuses sleep with DEPENDENCY_UNAVAILABLE before quiesce/pause/stop",
          legacyExpiryReads === 1 && unknownSleep?.ok === false &&
          unknownSleep.code === "DEPENDENCY_UNAVAILABLE" &&
          String(unknownSleep.error).includes("this Manager cannot tell when user_unknown_exp's credential expires, so it cannot sleep it safely; update the auth service") &&
          quiesceAttempts === 0 &&
          pauseAttempts === 0 &&
          stopAttempts === 0 &&
          unknownManaged.lifecycleUid === unknownUid &&
          unknownManaged.handle.status() === "running",
          { unknownSleep, legacyExpiryReads, quiesceAttempts, pauseAttempts, stopAttempts });
      } finally {
        authPkg.saveAuthServiceInfo(acc.stateDir, { url: authService.url, cap: authService.cap, pid: process.pid });
        await new Promise<void>((r) => legacyService.close(() => r()));
        unknownManaged.handle.stop = origHandleStop;
        handleWithPauseProbe.pause = origHandlePause;
        unknownManaged.control = origControl;
        await new Promise<void>((r) => spyServer.close(() => r()));
        rmSync(spySocketPath, { force: true });
      }

      // --- Cell 8a: Root leaves less than five minutes of usable sleep -> refuses sleep (`LIFECYCLE_BLOCKED`) ---
      const shortUid = await spawnUserSeat("user_short");
      await setRootCredentialExp("user_short", shortUid, Date.now() + 64 * 60_000);
      const shortSleep = await userMgr.manager.sleep("user_short", {
        caller: principalKey(owner, "launcher").key,
        admin: false,
        epCaller: { owner, actor: "launcher", uid: epCaller.uid },
      });
      check("Cell 8a: Root with only four minutes of usable sleep refuses sleep with LIFECYCLE_BLOCKED",
        shortSleep?.ok === false &&
        shortSleep.code === "LIFECYCLE_BLOCKED" &&
        String(shortSleep.error).includes("user_short cannot sleep: its credential expires at") &&
        (userMgr.manager as unknown as { agents: Map<string, { handle: AgentHandle }> }).agents.get("user_short")?.handle.status() === "running",
        shortSleep);

      // --- Cell 8b: A root with time remaining sleeps with wakeBy = rootExpiresAt - 1h; once past wakeBy, wake refuses ---
      const wakeByUid = await spawnUserSeat("user_wakeby");
      const targetRootExp = Date.now() + 48 * 60 * 60 * 1000;
      await setRootCredentialExp("user_wakeby", wakeByUid, targetRootExp);
      const wakeBySleep = await userMgr.manager.sleep("user_wakeby", {
        caller: principalKey(owner, "launcher").key,
        admin: false,
        epCaller: { owner, actor: "launcher", uid: epCaller.uid },
      });
      check("Cell 8b: User-auth sleep records wakeBy = rootExpiresAt - 3_600_000",
        wakeBySleep?.ok === true && (wakeBySleep.data as { wakeBy?: number } | undefined)?.wakeBy === targetRootExp - 3_600_000,
        wakeBySleep);

      // Move persisted wakeBy into the past (simulating sleeping past wakeBy) and attempt wake
      const wakeByRecordPath = seatRecordPath(userRoot, acc.space, "user_wakeby");
      if (existsSync(wakeByRecordPath)) {
        const rawWakeByRecord = JSON.parse(readFileSync(wakeByRecordPath, "utf8"));
        if (rawWakeByRecord.sleep) {
          rawWakeByRecord.sleep.wakeBy = Date.now() - 5_000;
          writeFileSync(wakeByRecordPath, `${JSON.stringify(rawWakeByRecord)}\n`, { mode: 0o600 });
          const asleepMap = userMgr.manager["sleepComponent"].asleep;
          const cachedWakeBy = asleepMap.get("user_wakeby");
          if (cachedWakeBy?.record?.sleep) cachedWakeBy.record.sleep.wakeBy = rawWakeByRecord.sleep.wakeBy;
        }
      }

      const pastWakeBy = await userMgr.manager.wake("user_wakeby", {
        caller: principalKey(owner, "launcher").key,
        admin: false,
        epCaller: { owner, actor: "launcher", uid: epCaller.uid },
      });
      check("Cell 8c: Wake past wakeBy refuses LIFECYCLE_BLOCKED without starting a process and keeps seat asleep",
        pastWakeBy?.ok === false &&
        pastWakeBy.code === "LIFECYCLE_BLOCKED" &&
        String(pastWakeBy.error).includes("user_wakeby slept past its wake deadline at") &&
        !(userMgr.manager as unknown as { agents: Map<string, unknown> }).agents.has("user_wakeby") &&
        readSeatRecord(userRoot, acc.space, "user_wakeby")?.state === "asleep",
        pastWakeBy);

      // --- Cell 21: User auth: sleep, re-grant the agent while asleep, wake -> refuses PERMISSION_DENIED ---
      const regrantUid = await spawnUserSeat("user_regrant");
      await setRootCredentialExp("user_regrant", regrantUid, Date.now() + 2 * maxDurationMs);
      const startSleep = Date.now();
      const regrantSleep = await userMgr.manager.sleep("user_regrant", {
        caller: principalKey(owner, "launcher").key,
        admin: false,
        epCaller: { owner, actor: "launcher", uid: epCaller.uid },
      });
      const cappedWakeBy = (regrantSleep.data as { wakeBy?: number } | undefined)?.wakeBy ?? 0;
      check("Cell 21a: User-auth sleep caps wakeBy at the configured maximum duration",
        regrantSleep.ok && cappedWakeBy >= startSleep + maxDurationMs && cappedWakeBy <= Date.now() + maxDurationMs,
        regrantSleep);

      // Re-grant user_regrant at a fresh lifecycleUid while it sleeps!
      const prevManagedRow = authPkg.findManagedActor(acc.stateDir, owner, "user_regrant")!;
      authPkg.grantManagedActor(acc.stateDir, {
        owner,
        actor: "user_regrant",
        lifecycleUid: mintLifecycleUid(),
        tokenHash: prevManagedRow.tokenHash!,
        custody: prevManagedRow.custody!,
        scope: prevManagedRow.scope,
        allowSubscribe: prevManagedRow.allowSubscribe,
        allowPublish: prevManagedRow.allowPublish,
      });

      const regrantWake = await userMgr.manager.wake("user_regrant", {
        caller: principalKey(owner, "launcher").key,
        admin: false,
        epCaller: { owner, actor: "launcher", uid: epCaller.uid },
      });
      check("Cell 21b: Wake after grant changed while asleep refuses PERMISSION_DENIED with grant-changed sentence and starts nothing",
        regrantWake?.ok === false &&
        regrantWake.code === "PERMISSION_DENIED" &&
        String(regrantWake.error).includes("user_regrant's grant changed while it slept") &&
        !(userMgr.manager as unknown as { agents: Map<string, unknown> }).agents.has("user_regrant") &&
        readSeatRecord(userRoot, acc.space, "user_regrant")?.agent.identity.lifecycleUid === regrantUid,
        regrantWake);
    } finally {
      await callerNc?.drain().catch(() => callerNc?.close());
      await userMgr?.manager.stop({ withAgents: true }).catch(() => {});
      await ctlMgr?.manager.stop({ withAgents: true }).catch(() => {});
      await authService?.close().catch(() => {});
      await userDelivery?.stop().catch(() => {});
      await fx.close().catch(() => {});
      await new Promise<void>((r) => idp.close(() => r()));
    }
  }
} catch (err) {
  failed++;
  console.error("FATAL smoke exception:", err);
} finally {
  await provider.close().catch(() => {});
  rmSync(scratch, { recursive: true, force: true });
  if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
  if (prevUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevUserProfile;
  if (prevXdgConfig === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdgConfig;
  if (prevCotalHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = prevCotalHome;
}

const EXPECTED_CHECKS = 64;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE — ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`sleep-wake.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
