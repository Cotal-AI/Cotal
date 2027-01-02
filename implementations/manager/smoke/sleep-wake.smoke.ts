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
 *  - Cell 22: An agent that needs Full access, started by a parent that keeps running: a person's wake
 *    and one nobody asks for refuse until this computer allows it, and the parent's own wake goes ahead.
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
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createRequire } from "node:module";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, watch, writeFileSync, existsSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { processStatFields, processStartToken } from "@cotal-ai/seat";
import { controlEndpoint, startControlServer, type MeshAgent } from "@cotal-ai/connector-core";
import { makeSeatRoot } from "@cotal-ai/smoke-kit";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Kvm, type KV } from "@nats-io/kv";
import {
  CotalEndpoint,
  DEV_OWNER,
  createSpaceAuth,
  credsClaims,
  credRowKey,
  discardLaunchArtifacts,
  epAuthBucket,
  epcredFamilyPrefix,
  epcredRowKey,
  epgateKey,
  issuedUserCaller,
  invokeCommand,
  isWellFormedUnicode,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  parseEndpointGate,
  parseLedgerRow,
  principalKey,
  provisionAgent,
  recordsBucket,
  registry,
  resolveService,
  setupSpaceStreams,
  SpawnRefused,
  standaloneConnectOpts,
  staticSlotKey,
  type AgentHandle,
  type Connector,
  type ControlEndpoint,
  type ControlReply,
  type EpCaller,
  type LaunchSpec,
  type LifecycleStateTransport,
  type Presence,
  type RuntimeProvider,
  type StaticManagedSlotRow,
} from "@cotal-ai/core";
import "../../../extensions/pi/dist/index.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import {
  SEAT_CAP_UNLIMITED,
  STOPPED_WAKE_WORK_WARNING,
  agentSecretKeyForFile,
  authDir,
  changeSeatSkills,
  clearUpdateRecovery,
  makeManagerEndpointHolderEvictor,
  readUpdateRecovery,
  recordMesh,
  retainConnectorConfig,
  saveSpaceAuth,
  seatSkillsDir,
  setFullAccess,
  workspaceSecretStore,
  writeUpdateRecovery,
} from "@cotal-ai/workspace";
import { mintControlInstrument } from "../../../packages/workspace/src/connect.js";
import { askManager } from "../../../packages/workspace/src/control/manager.js";
import * as authPkg from "../../auth/dist/index.js";
import { startHostedAuthFixture } from "../../auth/smoke/_hosted-auth-fixture.js";
import { nativeRemoteManager } from "./_native-remote-manager.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";
import { Manager, type ManagerOptions } from "../dist/index.js";
import { MANAGER_ENDPOINT } from "../src/manager-service-contract.js";
import { readSeatRecord, seatRecordPath } from "../src/resume.js";
import { quiesceRefusedText } from "../src/sleep.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";
import { createRuntime } from "../src/runtime/index.js";
import { LegacyPtyRuntime } from "../src/runtime/pty.js";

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

function runLifecycleCommand(root: string, space: string, command: "sleep" | "wake", name: string, flags: string[] = [], nodeFlags: string[] = []) {
  return new Promise<{ exit: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") || key === "COTAL_HOME"));
    const child = spawnProcess(process.execPath, [...nodeFlags, join(repoRoot, "bin", "dist", "cotal.js"), command, name, "--space", space, ...flags], {
      cwd: root, env: { ...env, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_SKIP_ASSIST: "1", COTAL_NO_UPDATE_CHECK: "1" },
      stdio: ["ignore", "pipe", "pipe"], timeout: 90_000,
    });
    let stdout = "", stderr = "";
    child.stdout.on("data", (value) => { stdout += String(value); });
    child.stderr.on("data", (value) => { stderr += String(value); });
    child.once("error", reject);
    child.once("close", (exit) => resolve({ exit, stdout, stderr }));
  });
}

/** This build with an earlier contract: `edit` takes back what that contract did not have. */
async function olderManager(root: string, space: string, servers: string, revision: number, edit: (dist: string, contract: string) => string) {
  const variant = mkdtempSync(join(root, "older-manager-"));
  const dist = join(variant, "dist");
  cpSync(join(repoRoot, "implementations", "manager", "dist"), dist, { recursive: true });
  writeFileSync(join(variant, "package.json"), '{"type":"module"}');
  symlinkSync(join(repoRoot, "implementations", "manager", "node_modules"), join(variant, "node_modules"), "dir");
  const contractFile = join(dist, "manager-service-contract.js");
  const source = readFileSync(contractFile, "utf8");
  const current = /buildClusterDocument\(MANAGER_CLUSTER_URN, \d+, ROWS\)/;
  assert.match(source, current);
  writeFileSync(contractFile, edit(dist, source).replace(current, `buildClusterDocument(MANAGER_CLUSTER_URN, ${revision}, ROWS)`));
  const { Manager: OlderManager } = await import(pathToFileURL(join(dist, "manager.js")).href) as { Manager: typeof Manager };
  const manager = new OlderManager({ space, servers, workspaceRoot: root, runtime: "pty" });
  await manager.start();
  return manager;
}

async function checkOlderManager(root: string, space: string, servers: string) {
  const manager = await olderManager(root, space, servers, 67, (_dist, source) => {
    const lifecycleRows = /^\s*\{ name: "(?:sleep|wake)",.*\n/gm;
    assert.equal((source.match(lifecycleRows) ?? []).length, 2);
    // The copied implementation requires a local dispatch policy. Use its existing path for
    // the old commands; grantPolicy is local metadata and is not part of the cluster document.
    return source.replace(lifecycleRows, "").replace(/grantPolicy: "(?:current-grant|run-start|run-read|run-answer)"/g, 'grantPolicy: "existing"');
  });
  try {
    for (const command of ["sleep", "wake"] as const) {
      const reply = await runLifecycleCommand(root, space, command, "absent", ["--on", manager["managerInstanceId"], "--json"]);
      check(`${command} refuses before submission when an older Manager lacks it`, reply.exit === 2 && /Update that Manager/.test(reply.stdout), reply);
    }
  } finally {
    await manager.stop({ withAgents: true });
  }
}

const shutdownErrors: unknown[] = [];
let shutdownsChecked = 0;

class FixtureManager extends Manager {
  private readonly tracked = new Set<ReturnType<Manager["runtimeFor"]>>();
  private readonly children = new Set<() => Promise<void>>();

  protected override runtimeFor(kind: string | undefined) {
    const runtime = super.runtimeFor(kind);
    if (this.tracked.has(runtime)) return runtime;
    this.tracked.add(runtime);
    const spawn = runtime.spawn.bind(runtime);
    runtime.spawn = async (...args) => {
      const handle = await spawn(...args);
      // Some cells replace stop/wait or remove the seat from the Manager. Keep the originals.
      const stop = handle.stop.bind(handle);
      const waitForExit = handle.waitForExit?.bind(handle);
      this.children.add(async () => {
        if (handle.status() === "exited") return;
        stop({ graceful: false });
        await this.awaitHandleExit({ ...handle, waitForExit });
      });
      return handle;
    };
    return runtime;
  }

  async shutdown(withAgents: boolean): Promise<void> {
    try {
      await this.stop({ withAgents });
    } catch (error) {
      shutdownErrors.push(error);
    } finally {
      for (const result of await Promise.allSettled([...this.children].map((reap) => reap()))) {
        if (result.status === "rejected") shutdownErrors.push(result.reason);
      }
      this.children.clear();
      shutdownsChecked++;
    }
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

async function checkWakeRefusals(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, home: string) {
  const identity = Symbol.for("cotal.execution.identity");
  const original = Object.getOwnPropertyDescriptor(globalThis, identity);
  const install = realpathSync(mkdtempSync(join(scratch, "installed-")));
  const entry = join(install, "dist", "cotal.js");
  mkdirSync(dirname(entry));
  writeFileSync(entry, "");
  writeFileSync(join(install, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.1.0", bin: { cotal: "./dist/cotal.js" } }));
  // Checkout launches have no retained copy. Publish a selection so the real holder path runs.
  Object.defineProperty(globalThis, identity, {
    value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }), configurable: true,
  });
  try {
    const holders = join(dirname(retainConnectorConfig()), "holders");
    const invalidArtifact = join(workspace, "not-an-artifact");
    writeFileSync(invalidArtifact, "outside the launch directories");
    const cases: WakeRefusalCase[] = [
      { cell: "23", name: "holder-refusal", cause: "an interrupted update needs restoration; run `cotal update --self`" },
      { cell: "24", name: "pty-refusal", cause: "startup confirmation prompt is empty after ANSI and whitespace normalization", confirm: " \t" },
      { cell: "25", name: "artifact-refusal", cause: `refusing to remove launch artifact ${invalidArtifact}: not a cotal-* directory directly under ${resolve(tmpdir())}`, invalidArtifact },
      { cell: "30", name: "holder-artifact-refusal", cause: "an interrupted update needs restoration; run `cotal update --self`", invalidArtifact, interruptUpdate: true },
      { cell: "31", name: "placement-artifact-refusal", invalidArtifact, refusePlacement: true },
    ];
    for (const test of cases) {
      const artifacts: string[] = [];
      try {
        await checkWakeRefusal(manager, peer, workspace, space, holders, test, artifacts);
      } finally {
        discardLaunchArtifacts(artifacts);
      }
    }
    await checkCustodialWakeRefusal(manager, peer, workspace, space, holders);
    await checkCustodialHandleFault(manager, peer, workspace, space, holders);
    await checkCustodialHandleFault(manager, peer, workspace, space, holders, home);
    await checkArtifactWatcherHandleFault(manager, peer, workspace, space, holders);
    await checkHolderWatcherFault(manager, peer, workspace, space, holders);
    for (const action of ["wake", "stop", "before-placement", "phase-changed"] as const) {
      await checkFailedCustodyClear(manager, peer, workspace, space, holders, action);
    }
    return await checkFailedCustodyClear(manager, peer, workspace, space, holders, "boot");
  } finally {
    if (original) Object.defineProperty(globalThis, identity, original);
    else Reflect.deleteProperty(globalThis, identity);
  }
}

async function checkCustodialWakeRefusal(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, holders: string): Promise<void> {
  const root = makeSeatRoot("wake-custody-");
  const runtime = new CustodialPtyRuntime(root);
  const references: NonNullable<AgentHandle["reference"]>[] = [];
  const reserve = runtime.reserve.bind(runtime);
  runtime.reserve = () => {
    const ref = reserve();
    references.push(ref);
    return ref;
  };
  const runtimeFor = manager["runtimeFor"];
  const artifacts: string[] = [];
  try {
    // The built-in pty does not reserve custody. Select the in-tree custodial backend for this cell.
    manager["runtimeFor"] = () => runtime;
    await checkWakeRefusal(manager, peer, workspace, space, holders, {
      cell: "26", name: "custody-refusal", references,
      cause: "an interrupted update needs restoration; run `cotal update --self`",
    }, artifacts);
  } finally {
    manager["runtimeFor"] = runtimeFor;
    // Reap the fixture's custody records even if a check throws before the normal stop.
    const reaped = await Promise.allSettled(references.map((ref) => runtime.reap(ref)));
    const errors = reaped.flatMap((result) => result.status === "rejected" ? [result.reason] : []);
    try {
      discardLaunchArtifacts(artifacts);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    if (errors.length) throw new AggregateError(errors, "custodial wake fixture did not shut down");
  }
}

async function withClearFaultRuntime<T>(manager: Manager, name: string, leaveForBoot: boolean, run: (fixture: {
  root: string;
  references: NonNullable<AgentHandle["reference"]>[];
  starts: () => number;
}) => Promise<T>): Promise<T> {
  const root = makeSeatRoot("wake-clear-");
  const runtime = new CustodialPtyRuntime(root);
  const references: NonNullable<AgentHandle["reference"]>[] = [];
  const reserve = runtime.reserve.bind(runtime);
  const spawn = runtime.spawn.bind(runtime);
  let starts = 0;
  runtime.reserve = () => {
    const ref = reserve();
    references.push(ref);
    return ref;
  };
  runtime.spawn = (...args) => {
    const handle = spawn(...args);
    starts++;
    return handle;
  };
  const runtimeFor = manager["runtimeFor"];
  manager["runtimeFor"] = () => runtime;
  try {
    return await run({ root, references, starts: () => starts });
  } finally {
    try {
      const entry = manager["sleepComponent"].asleep.get(name);
      // The fixture counts every spawn; on the red baseline it can safely clean the stuck record.
      if (!leaveForBoot && entry?.record.state === "waking" && starts <= 1) manager["sleepComponent"]["markAsleep"](entry);
      if (!leaveForBoot) {
        if (entry || manager["agents"].has(name)) await manager["opStop"]({ name }, "operator", true);
        // A live retry retires asynchronously and uses this runtime's pinned exit evidence.
        if (starts > 0) {
          assert.ok(await until(async () => (await manager["readStaticReconcileSlot"](name))?.phase === "retired"),
            `${name}'s fixture retirement did not settle`);
        }
      }
      await Promise.all(references.map((ref) => runtime.reap(ref)));
    } finally {
      manager["runtimeFor"] = runtimeFor;
      rmSync(root, { recursive: true, force: true });
    }
  }
}

async function checkFailedCustodyClear(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, holders: string,
  action: "wake" | "stop" | "boot" | "before-placement" | "phase-changed") {
  const name = `clear-failure-${action}`;
  return withClearFaultRuntime(manager, name, action === "boot", async ({ root, references, starts }) => {
    writePersona(workspace, name);
    const spawned = await manager.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    assert.ok(spawned.ok, JSON.stringify(spawned));
    const slept = await manager.sleep(name);
    assert.ok(slept.ok, JSON.stringify(slept));
    const roster = () => peer.getRoster().find((row) => row.card.name === name && row.status === "asleep");
    assert.ok(await until(roster, 10_000), `${name} never appeared asleep`);
    const path = seatRecordPath(workspace, space, name);
    const before = JSON.parse(readFileSync(path, "utf8"));
    const result = await refuseWithSlotFault(manager, workspace, space, holders, name, action);
    const slot = await manager["readStaticReconcileSlot"](name);
    const keeper = manager["sleepComponent"].asleep.get(name)?.keeper;
    const after = roster()?.ts ?? 0;
    const heartbeat = keeper !== undefined && await until(() => (roster()?.ts ?? 0) > after, 5_000);
    const restored = JSON.parse(readFileSync(path, "utf8"));
    const credential = restored.sleep.keepers?.[0]?.credentialId;
    await keeper?.["renewCredential"]();
    const record = JSON.parse(readFileSync(path, "utf8"));
    const renewed = Boolean(credential && record.sleep.keepers?.length === 1 &&
      record.sleep.keepers[0].credentialId !== credential);
    const unused = references[1]!;
    assert.ok(unused, "the fixture did not reserve custody for wake");
    const lostCas = (revision: number | undefined) => `update of mgrslot.local.${name} at revision ${revision} lost its CAS (re-read and re-decide, SPEC 13.8)`;
    const cause = action === "before-placement"
      ? `could not record the custody reference ${unused.kind}:${unused.id} on the static slot of "${name}": ${lostCas(result.placementRevision)}`
      : "an interrupted update needs restoration; run `cotal update --self`";
    const phaseChanged = action === "phase-changed";
    const clearCause = phaseChanged ? `the static slot for ${name} is terminalizing` : lostCas(result.clearRevision);
    const clearFailed = phaseChanged ? result.changedPhaseReads === 2 && result.clearAttempts === 0 : result.clearAttempts === 2;
    check(`Cell 27(i) (${action}): failed clear reports a proved refusal and restores the ordinary sleeper`,
      !result.reply.ok && result.reply.code === "DEPENDENCY_UNAVAILABLE" && result.reply.outcome === "not-executed" &&
      result.reply.error === `${wakeRefusalSays(name, cause)}; could not clear ${name}'s refused wake reservation (${clearCause})` &&
      clearFailed && (phaseChanged || result.placement === (action === "before-placement" ? "asleep" : "waking")) &&
      result.reachedSource && !result.launched && starts() === 1 && !existsSync(join(root, unused.id)) &&
      !manager["agents"].has(name) && record.state === "asleep" && record.wakeProcess === undefined && heartbeat && renewed &&
      Object.keys(record.sleep).sort().join() === Object.keys(before.sleep).sort().join() && slot?.runtime?.id === unused.id,
      { ...result, starts: starts(), state: record.state, sleepFields: Object.keys(record.sleep), heartbeat, renewed, runtime: slot?.runtime });

    if (action === "wake") {
      const reply = await manager.wake(name);
      const newSlot = await manager["readStaticReconcileSlot"](name);
      check("Cell 27(ii): retry starts one process and replaces the unused reference",
        reply.ok && starts() === 2 && newSlot?.runtime?.id === references[2]?.id && newSlot?.runtime?.id !== unused.id &&
        manager["agents"].get(name)?.handle.status() === "running", { reply, starts: starts(), runtime: newSlot?.runtime });
    } else if (action === "stop") {
      const reply = await manager["opStop"]({ name }, "operator", true);
      const retired = reply.ok && await until(async () => {
        const row = await manager["readStaticReconcileSlot"](name);
        return row?.phase === "retired" && row;
      }, 10_000);
      check("Cell 27(iii): stop retires the sleeper without starting a process",
        reply.ok && starts() === 1 && retired && !manager["agents"].has(name) &&
        !manager["sleepComponent"].asleep.has(name) && !existsSync(path), { reply, starts: starts(), retired });
    }
    return { instanceId: manager["managerInstanceId"], unused };
  });
}

async function refuseWithSlotFault(manager: Manager, workspace: string, space: string, holders: string, name: string,
  action: "wake" | "stop" | "boot" | "before-placement" | "phase-changed") {
  const executor = manager["withLifecycleExecutor"];
  const execute = executor.bind(manager);
  const slotKey = staticSlotKey(DEV_OWNER, name);
  const artifacts: string[] = [];
  let clearAttempts = 0;
  let clearRevision: number | undefined;
  let placementRevision: number | undefined;
  let placement: string | undefined;
  let reservedRow: StaticManagedSlotRow | undefined;
  let changedPhaseReads = 0;
  manager["withLifecycleExecutor"] = <T>(pin: Parameters<typeof executor>[0], fn: (transport: LifecycleStateTransport) => Promise<T>) => execute(pin, async (transport) => {
    if (pin.alias !== name) return fn(transport);
    return fn({ ...transport, getRecord: async (key) => {
      const entry = await transport.getRecord(key);
      if (key !== slotKey || !entry || !reservedRow || action !== "phase-changed") return entry;
      // The clear sees the matching reservation after another operation has begun terminalizing it.
      changedPhaseReads++;
      return { ...entry, value: new TextEncoder().encode(JSON.stringify({ ...reservedRow, phase: "terminalizing" })) };
    }, updateRecord: async (key, value, revision) => {
      if (key !== slotKey) return transport.updateRecord(key, value, revision);
      const row = value as StaticManagedSlotRow;
      if (!row.runtime) {
        clearAttempts++;
        placement = readSeatRecord(workspace, space, name)?.state;
        // A real KV CAS against an obsolete revision must be refused on both clear attempts.
        clearRevision = revision - 1;
        return transport.updateRecord(key, row, clearRevision);
      }
      const written = await transport.updateRecord(key, row, revision);
      reservedRow = row;
      if (action === "before-placement") {
        placementRevision = revision;
        return transport.updateRecord(key, row, revision);
      }
      return written;
    } });
  });
  try {
    const refusal = await refuseWake(manager, workspace, holders, {
      cell: "27", name, cause: "an interrupted update needs restoration; run `cotal update --self`",
    }, artifacts);
    return { ...refusal, clearAttempts, placement, clearRevision, placementRevision, changedPhaseReads };
  } finally {
    manager["withLifecycleExecutor"] = executor;
    discardLaunchArtifacts(artifacts);
  }
}

/** Start a Manager that is slow to restore one sleeper's presence, and wake that sleeper meanwhile. */
async function checkWakeBeforeKeeper(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, name: string): Promise<void> {
  const sleep = manager["sleepComponent"], restore = sleep["restoreBootKeeper"];
  let release!: () => void;
  const released = new Promise<void>((done) => { release = done; });
  let reached = false;
  sleep["restoreBootKeeper"] = async (entry: { name: string }) => {
    if (entry.name === name) { reached = true; await released; }
    return restore.call(sleep, entry);
  };
  const starting = manager.start();
  try {
    assert.ok(await until(() => reached, 60_000));
    const waking = manager.wake(name);
    // Without the wait for the keeper, the wake starts the process here.
    await until(() => manager["agents"].has(name), 6_000);
    release();
    const woke = await waking;
    await starting;
    const wokeAt = Date.now();
    const shown = await until(() => peer.getRoster().find((row) => row.card.name === name && row.status === "asleep" && row.ts > wokeAt + 1_000), 5_000);
    const record = readSeatRecord(workspace, space, name);
    check("a wake that arrives while the Manager restores the sleeper's presence leaves one live agent",
      woke.ok && shown === undefined && record?.state === "live" && !sleep.asleep.has(name) && manager["agents"].get(name)?.handle.status() === "running",
      { woke, shown, state: record?.state });
  } finally {
    release();
    sleep["restoreBootKeeper"] = restore;
    await starting;
    await manager["opStop"]({ name }, "operator", true);
  }
}

async function checkFailedCustodyClearAfterBoot(manager: Manager, workspace: string, space: string, prior: {
  instanceId: string;
  unused: NonNullable<AgentHandle["reference"]>;
}): Promise<void> {
  const name = "clear-failure-boot";
  await withClearFaultRuntime(manager, name, false, async ({ starts, references }) => {
    const sleeper = readSeatRecord(workspace, space, name);
    const keeper = manager["sleepComponent"].asleep.get(name)?.keeper;
    const bootStarted = manager["agents"].has(name);
    const slot = await manager["readStaticReconcileSlot"](name);
    const reply = await manager.wake(name);
    const newSlot = await manager["readStaticReconcileSlot"](name);
    check("Cell 27(iv): same-instance restart keeps the seat asleep and wake starts one process",
      manager["managerInstanceId"] === prior.instanceId && sleeper?.state === "asleep" && keeper !== undefined && !bootStarted &&
      slot?.runtime?.id === prior.unused.id && reply.ok && starts() === 1 && newSlot?.runtime?.id === references[0]?.id &&
      newSlot?.runtime?.id !== prior.unused.id && manager["agents"].get(name)?.handle.status() === "running",
      { state: sleeper?.state, keeper: Boolean(keeper), bootStarted, slot: slot?.runtime, reply, starts: starts(), runtime: newSlot?.runtime });
  });
}

async function checkCustodialHandleFault(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, holders: string, obstructScanInHome?: string): Promise<void> {
  const scanRoot = obstructScanInHome === undefined ? undefined : join(obstructScanInHome, ".pi", "agent", "sessions");
  const name = scanRoot === undefined ? "custody-handle-fault" : "custody-handle-scan-fault";
  const root = makeSeatRoot("wake-handle-");
  const runtime = new CustodialPtyRuntime(root);
  const runtimeFor = manager["runtimeFor"];
  const spawn = runtime.spawn.bind(runtime);
  const children: AgentHandle[] = [];
  let fault = false;
  let reads = 0;
  let restoreScan: (() => void) | undefined;
  runtime.spawn = (...args) => {
    const handle = spawn(...args);
    children.push(handle);
    if (!fault) return handle;
    if (scanRoot !== undefined) {
      // The initial scan has succeeded. A scan after this spawn would throw ENOTDIR.
      const saved = `${scanRoot}.smoke-saved`;
      renameSync(scanRoot, saved);
      restoreScan = () => {
        rmSync(scanRoot, { force: true });
        renameSync(saved, scanRoot);
      };
      writeFileSync(scanRoot, "not a directory");
    }
    return Object.defineProperty({ ...handle }, "reference", {
      get() {
        reads++;
        throw new SpawnRefused("smoke: returned handle cannot report its reference");
      },
    });
  };
  try {
    manager["runtimeFor"] = () => runtime;
    const sessionId = await prepareWakeFaultSleeper(manager, peer, workspace, name, scanRoot !== undefined);
    if (obstructScanInHome !== undefined) {
      const entry = manager["sleepComponent"].asleep.get(name);
      assert.ok(entry?.record.sleep.sessionDigest && findPiSessionFile(obstructScanInHome, sessionId));
      assert.equal(entry.record.sleep.sessionFile, findPiSessionFile(obstructScanInHome, sessionId));
    }
    assert.ok(await until(() => seatHolders(holders, name) === 0));
    fault = true;
    const reply = await manager.wake(name);
    const child = children[1];
    const state = readSeatRecord(workspace, space, name)?.state;
    const slot = await manager["readStaticReconcileSlot"](name);
    const holderCount = seatHolders(holders, name);
    const error = `could not confirm ${name}'s wake process did not start; custody was kept (smoke: returned handle cannot report its reference)`;
    const held = state === "waking" && reads === 1 && children.length === 2 && child?.status() === "running" &&
      slot?.runtime?.id === child.reference?.id && holderCount === 1 && !manager["agents"].has(name);
    const details = { reply, state, reads, children: children.length, childStatus: child?.status(), reference: child?.reference, runtime: slot?.runtime, holderCount };
    if (scanRoot === undefined) {
      check("Cell 28: a typed fault reading a returned handle keeps custody of its running child",
        !reply.ok && reply.code === "OPERATION_UNKNOWN" && reply.error === error && held, details);
    } else {
      check("Cell 28d: an ambiguous start keeps custody without scanning for the saved session",
        restoreScan !== undefined && isDeepStrictEqual(reply, { ok: false, code: "OPERATION_UNKNOWN", error }) && held, details);
    }
  } finally {
    try {
      restoreScan?.();
      for (const child of children) {
        if (child.status() !== "exited") {
          child.stop({ graceful: false });
          await manager["awaitHandleExit"](child);
        }
        if (child.reference) await runtime.reap(child.reference);
      }
      const entry = manager["sleepComponent"].asleep.get(name);
      if (entry?.record.state === "waking") manager["sleepComponent"]["markAsleep"](entry);
      if (entry) await manager["opStop"]({ name }, "operator", true);
    } finally {
      manager["runtimeFor"] = runtimeFor;
      rmSync(root, { recursive: true, force: true });
    }
  }
}

async function checkArtifactWatcherHandleFault(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, holders: string): Promise<void> {
  const name = "wake-artifact-watcher";
  const runtime = new LegacyPtyRuntime();
  const spawn = runtime.spawn.bind(runtime);
  const children: AgentHandle[] = [];
  const runtimeFor = manager["runtimeFor"];
  let reads = 0;
  runtime.spawn = (...args) => {
    const handle = spawn(...args);
    children.push(handle);
    return Object.defineProperty(Object.create(handle), "waitForExit", {
      get() {
        reads++;
        throw new SpawnRefused("smoke: returned handle cannot report its exit waiter");
      },
    });
  };
  const provider: RuntimeProvider = { kind: "runtime", name, available: () => true, create: () => runtime };
  registry.register(provider);
  try {
    await prepareWakeFaultSleeper(manager, peer, workspace, name, false);
    const wrapped = createRuntime(name, "sleep-wake-smoke");
    manager["runtimeFor"] = () => wrapped;
    const reply = await manager.wake(name);
    const state = readSeatRecord(workspace, space, name)?.state;
    const slot = await manager["readStaticReconcileSlot"](name);
    const pid = children[0]?.pid;
    const childStart = pid === undefined ? undefined : processStartToken(pid);
    const holderCount = seatHolders(holders, name);
    check("Cell 28b: a typed fault registering artifact cleanup after spawn stays unknown",
      !reply.ok && reply.code === "OPERATION_UNKNOWN" &&
      reply.error === `could not confirm ${name}'s wake process did not start; custody was kept (smoke: returned handle cannot report its exit waiter)` &&
      state === "waking" && reads === 1 && children.length === 1 && children[0]?.status() === "running" &&
      slot?.phase === "active" && slot.runtime === undefined && childStart !== undefined &&
      holderCount === 1 && !manager["agents"].has(name),
      { reply, state, reads, children: children.length, status: children[0]?.status(), slot, pid, childStart, holderCount });
  } finally {
    manager["runtimeFor"] = runtimeFor;
    registry.unregister("runtime", name);
    for (const child of children) {
      child.stop({ graceful: false });
      await manager["awaitHandleExit"](child);
    }
    const entry = manager["sleepComponent"].asleep.get(name);
    if (entry?.record.state === "waking") manager["sleepComponent"]["markAsleep"](entry);
    if (entry) await manager["opStop"]({ name }, "operator", true);
  }
}

async function checkHolderWatcherFault(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, holders: string): Promise<void> {
  const name = "wake-holder-watcher";
  const cause = "smoke: returned terminal handle failed holder exit subscription";
  await prepareWakeFaultSleeper(manager, peer, workspace, name, false);
  assert.ok(await until(() => seatHolders(holders, name) === 0));
  const runtime = manager["runtimeFor"]("pty");
  const spawn = runtime.spawn;
  const children: AgentHandle[] = [];
  let artifacts: readonly string[] | undefined;
  let faulted = 0;
  let reserved = false;
  runtime.spawn = async function (alias, spec, cwd, ref) {
    const handle = await spawn.call(this, alias, spec, cwd, ref);
    if (alias !== name) return handle;
    children.push(handle);
    artifacts = spec.artifacts;
    reserved = ref !== undefined;
    // The runtime has already registered artifact cleanup. Fault the next exit
    // subscription, retaining the real subscription so the holder clears on exit.
    const attach: AgentHandle["attach"] = () => {
      const session = handle.attach();
      return {
        ...session,
        onExit: (onExit) => {
          session.onExit(onExit);
          faulted++;
          throw new SpawnRefused(cause);
        },
      };
    };
    return Object.assign(Object.create(handle), { attach });
  };
  try {
    const reply = await manager.wake(name);
    const state = readSeatRecord(workspace, space, name)?.state;
    const child = children[0];
    const pid = child?.pid;
    const childStart = pid === undefined ? undefined : processStartToken(pid);
    const holderCount = seatHolders(holders, name);
    const artifactsHeld = Boolean(artifacts?.length && artifacts.every(existsSync));
    check("Cell 28c: a typed fault in the terminal holder watcher keeps the running child",
      !reply.ok && reply.code === "OPERATION_UNKNOWN" && reply.outcome === undefined &&
      reply.error === `could not confirm ${name}'s wake process did not start; custody was kept (${cause})` &&
      state === "waking" && faulted === 1 && !reserved && children.length === 1 &&
      child?.status() === "running" && childStart !== undefined && holderCount === 1 && artifactsHeld && !manager["agents"].has(name),
      { reply, state, faulted, reserved, children: children.length, pid, childStart, holderCount, artifactsHeld });
  } finally {
    runtime.spawn = spawn;
    await retireWakeFaultSeat(manager, name, children);
    assert.ok(await until(() => seatHolders(holders, name) === 0));
    assert.ok(!artifacts?.some(existsSync));
  }
}

async function retireWakeFaultSeat(manager: Manager, name: string, children: AgentHandle[]): Promise<void> {
  for (const handle of children) {
    handle.stop({ graceful: false });
    await manager["awaitHandleExit"](handle);
  }
  const entry = manager["sleepComponent"].asleep.get(name);
  if (entry?.record.state === "waking" && children.length > 0) manager["sleepComponent"]["markAsleep"](entry);
  const retired = await manager["opStop"]({ name }, "operator", true);
  assert.ok(retired.ok, JSON.stringify(retired));
}

type WakeRefusalCase = {
  cell: string; name: string; confirm?: string; invalidArtifact?: string; interruptUpdate?: boolean;
  references?: NonNullable<AgentHandle["reference"]>[];
} & ({ refusePlacement: true; cause?: never } | { refusePlacement?: false; cause: string });

function seatHolders(holders: string, name: string): number {
  return readdirSync(holders).filter((file) => JSON.parse(readFileSync(join(holders, file), "utf8")).agent === name).length;
}

async function checkWakeRefusal(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, holders: string, test: WakeRefusalCase, artifacts: string[]): Promise<void> {
  const { cell, name } = test;
  writePersona(workspace, name);
  const spawned = await manager.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false });
  assert.ok(spawned.ok, JSON.stringify(spawned));
  const roster = () => peer.getRoster().find((p) => p.card.name === name);
  assert.ok(await until(() => roster()?.status === "idle", 20_000), `${name} never became idle`);
  const handle = manager["agents"].get(name)!.handle;
  const readRecord = () => readSeatRecord(workspace, space, name);
  const slept = await manager.sleep(name);
  assert.ok(slept.ok, JSON.stringify(slept));
  assert.ok(await until(() => seatHolders(holders, name) === 0, 10_000), `${name}'s original process holder did not clear`);
  const before = await until(() => {
    const row = roster();
    return row?.status === "asleep" && row;
  }, 10_000);
  assert.ok(before, `${name} never appeared asleep`);
  const failWake = () => refuseWake(manager, workspace, holders, test, artifacts);
  if (test.refusePlacement) {
    const first = await failWake();
    const retry = await manager.wake(name);
    check(`Cell ${cell}: placement refusal removes owned artifacts despite a malformed entry`,
      !first.reply.ok && first.reply.code === "DEPENDENCY_UNAVAILABLE" && first.reply.outcome === "not-executed" &&
      recordRenameError("", seatRecordPath(workspace, space, name), "", name).test(first.reply.error ?? "") &&
      first.reachedSource && !first.launched && first.artifactsClean && retry.ok, { first, retry });
    await manager["opStop"]({ name }, "operator", true);
    return;
  }
  const first = await failWake();
  const record = readRecord();
  const peerAsleep = await until(() => {
    const row = roster();
    return row?.status === "asleep" && row.ts > before.ts;
  }, 10_000);
  const slot = await manager["readStaticReconcileSlot"](name);
  const holdersAfter = seatHolders(holders, name);
  const reservedLaunches = manager["pendingWork"]().reservedLaunches;
  const reservedCustody = test.references?.[1];
  const released = holdersAfter === 0 && reservedLaunches === 0 && slot?.phase === "active" && slot.runtime === undefined &&
    (!test.references || reservedCustody !== undefined);
  const noProcess = handle.status() === "exited" && !manager["agents"].has(name) &&
    record?.version === "cotal-seat-record/v2" && record.wakeProcess === undefined && !first.launched;
  const exactReply = !first.reply.ok && first.reply.code === "DEPENDENCY_UNAVAILABLE" &&
    first.reply.outcome === "not-executed" && first.reply.error === wakeRefusalSays(name, test.cause);
  check(`Cell ${cell}a: ${name} replies with a proved refusal, restores asleep presence and gives back the launch reservation`,
    exactReply && record?.state === "asleep" && peerAsleep && released && noProcess && first.reachedSource && first.artifactsClean,
    { ...first, state: record?.state, renewedPeerAsleep: Boolean(peerAsleep), holdersAfter, reservedLaunches, slotPhase: slot?.phase, slotRuntime: slot?.runtime, reservedCustody, noProcess });

  const retryWake = await manager.wake(name);
  const retryState = readRecord()?.state;
  const retryHandle = manager["agents"].get(name)?.handle;
  check(`Cell ${cell}b: ${name} can wake on the second attempt`,
    retryWake.ok && retryState === "live" && retryHandle?.status() === "running" &&
    (!test.references || (retryHandle.reference?.id !== undefined && retryHandle.reference.id === test.references[2]?.id)),
    { retryWake, state: retryState });

  // Stop directly from the failed start, including when the preceding retry was refused.
  const sleptAgain = retryWake.ok ? await manager.sleep(name) : undefined;
  if (sleptAgain?.ok) await until(() => seatHolders(holders, name) === 0, 10_000);
  const beforeStop = sleptAgain?.ok ? await failWake() : first;
  const stopped = await manager["opStop"]({ name }, "operator", true);
  check(`Cell ${cell}c: ${name} can stop directly after a refused start`,
    sleptAgain?.ok && beforeStop.reachedSource && beforeStop.reply.outcome === "not-executed" &&
    stopped.ok && !manager["agents"].has(name) && readRecord() === undefined && beforeStop.artifactsClean,
    { sleptAgain, beforeStop, stopped, state: readRecord()?.state });
}

async function refuseWake(manager: Manager, workspace: string, holders: string, test: WakeRefusalCase, staged: string[]) {
  const connector = registry.resolve<Connector>("connector", "pi");
  const buildLaunch = connector.buildLaunch;
  const runtime = manager["runtimeFor"]("pty");
  const spawn = runtime.spawn;
  const holderRefusal = test.interruptUpdate || (test.confirm === undefined && test.invalidArtifact === undefined);
  assert.equal(readUpdateRecovery(), undefined);
  const marker = join(workspace, `${test.name}-started`);
  let artifacts: readonly string[] | undefined;
  let holdersAtSpawn: number | undefined;
  let restoreRecord: (() => void) | undefined;
  try {
    connector.buildLaunch = function (opts) {
      const spec = buildLaunch.call(this, opts);
      if (opts.name !== test.name || opts.validateOnly) return spec;
      artifacts = spec.artifacts;
      staged.push(...artifacts ?? []);
      if (test.refusePlacement) {
        restoreRecord = obstructSeatRecordWrite(seatRecordPath(workspace, manager["config"].space, test.name));
      }
      if (holderRefusal) {
        // Stage a real unfinished update after launch planning. The next closure claim is the seat holder's.
        writeUpdateRecovery({ previous: "0.1.0", target: "0.1.1", installed: "0.1.0", phase: "paused", reason: "smoke" });
      }
      return {
        ...spec, confirm: test.confirm,
        artifacts: test.invalidArtifact === undefined ? spec.artifacts : [...spec.artifacts ?? [], test.invalidArtifact],
        command: process.execPath,
        args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'started')`],
      };
    };
    runtime.spawn = function (name, spec, cwd, reference) {
      if (name === test.name) holdersAtSpawn = seatHolders(holders, name);
      return spawn.call(this, name, spec, cwd, reference);
    };
    const reply = await manager.wake(test.name);
    const beforeSpawn = holderRefusal || test.refusePlacement;
    return {
      reply, holdersAtSpawn, launched: existsSync(marker),
      reachedSource: Boolean(artifacts?.length) && (beforeSpawn ? holdersAtSpawn === undefined : holdersAtSpawn === 1),
      artifactsClean: !staged.some(existsSync) &&
        (test.invalidArtifact === undefined || (existsSync(test.invalidArtifact) &&
          readFileSync(test.invalidArtifact, "utf8") === "outside the launch directories")),
    };
  } finally {
    runtime.spawn = spawn;
    connector.buildLaunch = buildLaunch;
    restoreRecord?.();
    if (holderRefusal) clearUpdateRecovery();
  }
}

/** A presence entry lasts six seconds, so one written later than that after `since` is no remnant. */
/** The refusal for an agent whose process may still run: it names the process, or else the restart that proves its end. */
function heldBy(name: string, pid?: number): string {
  return `${name}'s process has not confirmed exit; custody was kept. ${pid === undefined
    ? `It can be woken or stopped once ${hostname()} has been restarted` : `Process ${pid} still runs on ${hostname()}: end it there, then try again`}`;
}

function stillAsleep(peer: CotalEndpoint, name: string, since: number) {
  return until(() => peer.getRoster().find((row) => row.card.name === name && row.status === "asleep" && row.ts > since + 6_500), 12_000);
}

/** Agents of a Manager whose installed connector has another version: one sleeps, wakes and then ends by itself, one is stopped. */
async function checkSleepAfterInstallation(manager: Manager, peer: CotalEndpoint, workspace: string): Promise<void> {
  const name = "sleep-after-installation", stopped = "stopped-after-installation";
  const shows = (agent: string, status: string) => until(() => peer.getRoster().find((row) => row.card.name === agent && row.status === status));
  const kept = (agent: string) => manager["sleepComponent"].asleep.get(agent);
  for (const agent of [name, stopped]) {
    const text = `a message for ${agent}`;
    writePersona(workspace, agent);
    const started = await manager.startAgent({ name: agent, agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    assert.ok(started.ok, JSON.stringify(started));
    assert.ok(await shows(agent, "idle"));
    await sendPeerDm(peer, agent, text);
    assert.ok(await until(() => provider.turns.some((turn) => turn.allText.includes(text))) && await shows(agent, "idle"));
  }
  const loader = manager["resolveConnector"], differs = "smoke: the installed connector has another version";
  const install = () => { manager["resolveConnector"] = async () => { throw new Error(differs); }; };
  try {
    install();
    const slept = await manager.sleep(name);
    check("an agent can sleep after a new version was installed", slept.ok && Boolean(await shows(name, "asleep")), slept);
    const early = await manager.wake(name);
    check("its wake waits for a Manager of the installed version", !early.ok && early.error?.includes(differs) === true && Boolean(kept(name)), early);
    manager["resolveConnector"] = loader;
    const woken = await manager.wake(name);
    check("and then it wakes", woken.ok && Boolean(await shows(name, "idle")), woken);

    install();
    const pid = manager["agents"].get(name)?.handle.pid;
    if (pid) process.kill(pid, "SIGKILL");
    await until(() => kept(name));
    check("an agent that ends by itself after the installation is kept", kept(name)?.record.stopped?.reason === "killed", kept(name)?.record.stopped);
    manager["resolveConnector"] = loader;
    const again = await manager.wake(name);
    check("and wakes in its conversation", again.ok && (again.data as { conversation?: string }).conversation === "same", again);

    install();
    const ended = await manager["opStop"]({ name: stopped }, "operator", true);
    check("an agent that is stopped after the installation is not kept", ended.ok && !manager["agents"].has(stopped) && !kept(stopped) &&
      !readSeatRecord(workspace, manager["config"].space, stopped), ended);
  } finally {
    manager["resolveConnector"] = loader;
    for (const agent of [name, stopped]) await manager["opStop"]({ name: agent }, "operator", true);
  }
}

/** A person edits, deletes or links an agent's persona file while it runs. The conversation is kept each time, and the wake needs the original file. */
async function checkChangedPersona(manager: Manager, peer: CotalEndpoint, workspace: string): Promise<void> {
  const name = "changed-persona", text = `a message for ${name}`, agent = await startIdlePi(manager, peer, workspace, name);
  const file = join(workspace, ".cotal", "agents", `${name}.md`), original = readFileSync(file, "utf8"), aside = `${file}.aside`;
  const idle = () => until(() => peer.getRoster().find((row) => row.card.name === name && row.status === "idle"));
  const kept = () => manager["sleepComponent"].asleep.get(name)?.record;
  const edit = () => writeFileSync(file, `${original}Be brief.\n`);
  const says = wakeRefusalSays(name, `put its original persona file back, or remove the agent and start a new one from the file you want. Changed or missing since its start: ${file}`);
  const staysAsleep = async (label: string) => {
    const reply = await manager.wake(name);
    check(label, !reply.ok && reply.outcome === "not-executed" && reply.error === says && kept()?.state === "asleep", reply);
  };
  const wakes = async (label: string) => {
    rmSync(file, { force: true });
    writeFileSync(file, original);
    const reply = await manager.wake(name), data = reply.data as { sessionId?: string; conversation?: string } | undefined;
    check(label, reply.ok && data?.sessionId === session && data.conversation === "same" && Boolean(await idle()), reply);
  };
  await sendPeerDm(peer, name, text);
  assert.ok(await until(() => provider.turns.some((turn) => turn.allText.includes(text))) && await idle());
  const session = manager["readManagedSession"](agent);
  try {
    edit();
    const asked = await manager.sleep(name, undefined, { check: true });
    check("a check refuses an agent whose edited persona file would stop its wake, and leaves it running",
      !asked.ok && asked.outcome === "not-executed" && asked.error?.includes(file) === true && agent.handle.status() === "running", asked);
    const slept = await manager.sleep(name);
    check("a person can put that agent to sleep with its conversation", slept.ok && kept()?.sleep.sessionId === session, slept);
    await staysAsleep("its wake names the file and both ways on");
    await wakes("with the original file back it wakes in its conversation");

    rmSync(file);
    const forced = await manager.sleep(name, undefined, { now: true });
    check("an agent whose persona file was deleted can be put to sleep at once", forced.ok && kept()?.stopped?.reason === "requested", forced);
    writeFileSync(aside, original);
    symlinkSync(aside, file);
    await staysAsleep("a link in the place of the file does not wake it");
    await wakes("and the file itself does");

    edit();
    const pid = manager["agents"].get(name)?.handle.pid;
    if (pid) process.kill(pid, "SIGKILL");
    await until(kept);
    check("an agent that ends by itself after the edit is kept", kept()?.stopped?.reason === "killed", kept()?.stopped);
    await wakes("and wakes in its conversation with the original file");
  } finally {
    rmSync(aside, { force: true });
    await manager["opStop"]({ name }, "operator", true);
  }
}

/** Refuse a sleep after the agent paused for it, once while the agent can't be told to go on and once while it can. */
async function checkRefusedSleep(manager: Manager, peer: CotalEndpoint, workspace: string): Promise<void> {
  const name = "sleep-refused-late", text = `a message after the refused sleep of ${name}`;
  writePersona(workspace, name);
  const started = await manager.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false });
  assert.ok(started.ok, JSON.stringify(started));
  const idle = () => until(() => peer.getRoster().find((row) => row.card.name === name && row.status === "idle"));
  assert.ok(await idle());
  const agent = manager["agents"].get(name)!, control = agent.control!, executor = manager["withEndpointServeExecutor"];
  const refuse = (reachable: boolean) => {
    manager["withEndpointServeExecutor"] = async () => {
      if (!reachable) agent.control = { ...control, path: `${control.path}.gone` };
      throw new Error("smoke: no keeper credential");
    };
    return manager.sleep(name).finally(() => { manager["withEndpointServeExecutor"] = executor; agent.control = control; });
  };
  try {
    const silent = await refuse(false);
    check("a refused sleep says when the paused agent did not confirm that it takes work again",
      !silent.ok && silent.code === "OPERATION_UNKNOWN" && silent.outcome === "unknown" &&
      /smoke: no keeper credential; sleep-refused-late is still running but did not confirm that it takes work again/.test(silent.error ?? "") &&
      agent.handle.status() === "running" && manager["agents"].get(name) === agent, silent);
    const refused = await refuse(true);
    check("a refused sleep is an ordinary refusal when the agent confirmed it",
      !refused.ok && refused.code === "DEPENDENCY_UNAVAILABLE" && refused.outcome === "not-executed" &&
      refused.error === `could not prepare presence-keeper for ${name}: smoke: no keeper credential`, refused);
    await sendPeerDm(peer, name, text);
    check("and that agent takes the next message", await until(() => provider.turns.some((turn) => turn.allText.includes(text))) && await idle());
  } finally {
    await manager["opStop"]({ name }, "operator", true);
  }
}

async function startIdlePi(manager: Manager, peer: CotalEndpoint, workspace: string, name: string, spawner?: string) {
  writePersona(workspace, name);
  const started = await manager.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false }, spawner);
  assert.ok(started.ok, JSON.stringify(started));
  assert.ok(await until(() => peer.getRoster().find((row) => row.card.name === name && row.status === "idle")));
  return manager["agents"].get(name)!;
}

/** Ask whether an agent could sleep: one with nothing running outside a turn, a parent with a running
 *  child, and one on a Manager whose contract has no `check`. */
async function checkSleepCheck(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, servers: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>, olderRoot: string): Promise<void> {
  const name = "sleep-asked", child = "sleep-asked-child", older = "sleep-asked-older", starter = principalKey(DEV_OWNER, "starter").key;
  const answer = (agent: { name: string; lifecycleUid: string }, more: object = {}) => ({ name: agent.name, lifecycleUid: agent.lifecycleUid, check: { background: "none", terminals: 0, ...more } });
  const stateOf = (holder: Manager, root: string, agent: { name: string; id: string; handle: AgentHandle }) => () => {
    const record = seatRecordPath(root, space, agent.name), row = peer.getRoster().find((p) => p.card.name === agent.name);
    return JSON.stringify([holder["agents"].get(agent.name) === agent, agent.handle.pid, agent.handle.status(), row?.card.id, row?.status, existsSync(record) ? readFileSync(record, "utf8") : null]);
  };
  const agent = await startIdlePi(manager, peer, workspace, name, starter), state = stateOf(manager, workspace, agent);
  const caller = await openTurnCaller(servers, space, auth, manager["managerInstanceId"]!);
  let earlier: Manager | undefined;
  try {
    const before = state();
    const free = await caller.sleep(agent, { check: true });
    check("a check answers for an agent with nothing running outside a turn", free.ok && isDeepStrictEqual(free.data, answer(agent)), free);
    const both = await caller.sleep(agent, { now: true, check: true }, true);
    check("the Manager refuses a check combined with now", !both.ok && both.error?.code === "bad-request" && both.error.outcome === "not-executed", both);
    check("a check leaves the process, the seat record and the presence row as they were", state() === before, { before, after: state() });
    const text = `a message after the check of ${name}`;
    await sendPeerDm(peer, name, text);
    check("and the agent takes the next message", await until(() => provider.turns.some((turn) => turn.allText.includes(text))) &&
      await until(() => peer.getRoster().some((p) => p.card.name === name && p.status === "idle")));

    const started = await startIdlePi(manager, peer, workspace, child, principalKey(DEV_OWNER, agent.id).key);
    const parent = await caller.sleep(agent, { check: true });
    check("a check of a parent names its running child", parent.ok && isDeepStrictEqual(parent.data, answer(agent, { children: [child] })), parent);
    const narrow = await manager.sleep(name, { caller: starter, admin: false }, { check: true });
    check("a caller who may not put the child to sleep reads only that there are others", narrow.ok && isDeepStrictEqual(narrow.data, answer(agent, { moreChildren: true })), narrow);
    const stranger = await manager.sleep(name, { caller: principalKey(DEV_OWNER, "stranger").key, admin: false }, { check: true });
    check("a caller who may not put the agent to sleep may not check it either", !stranger.ok && stranger.code === "PERMISSION_DENIED" && started.handle.status() === "running", stranger);

    earlier = await olderManager(olderRoot, space, servers, 76, (dist, source) => {
      const file = join(dist, "sleep-contract.js"), input = readFileSync(file, "utf8"), added = /\s*maxProperties: 1,|, check: \{ const: true \}/g;
      assert.equal((input.match(added) ?? []).length, 2);
      writeFileSync(file, input.replace(added, ""));
      return source;
    });
    const held = await startIdlePi(earlier, peer, olderRoot, older), heldState = stateOf(earlier, olderRoot, held), was = heldState();
    const asker = await openTurnCaller(servers, space, auth, earlier["managerInstanceId"]!);
    try {
      const refused = await asker.sleep(held, { check: true }, true);
      check("a Manager of contract 76 refuses a check before it acts, and the agent goes on running",
        !refused.ok && refused.error?.code === "bad-request" && refused.error.outcome === "not-executed" && heldState() === was, { refused, was, now: heldState() });
    } finally { await asker.close(); }
  } finally {
    await caller.close();
    await earlier?.stop({ withAgents: true });
    for (const left of [child, name]) await manager["opStop"]({ name: left }, "operator", true);
  }
}

/** A caller that sends workflow turns, sleeps and stops to agents of one Manager. */
async function openTurnCaller(servers: string, space: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>, instanceId: string, payload = "") {
  const instrument = await mintControlInstrument({ server: servers, space, auth, tlsRequired: false }, "admin", instanceId);
  const nc = await connect({ servers, ...standaloneConnectOpts({ creds: instrument.creds, tls: false }) });
  const turn = async (agent: { id: string; lifecycleUid: string }, id = randomUUID().replaceAll("-", "")) => {
    const service = await resolveService(nc, space, MANAGER_ENDPOINT, instrument.epCaller, { instanceId, commands: ["turn"] });
    return (await invokeCommand(nc, space, service, "turn", { payload, deadlineMs: 120_000 }, {
      id, target: { mode: "any" as const, owner: DEV_OWNER, actor: agent.id, lifecycleUid: agent.lifecycleUid }, deadlineMs: 10_000,
    })).reply;
  };
  /** `unchecked` sends arguments that this caller's own check of the contract would hold back. */
  const sleep = async (agent: { id: string; lifecycleUid: string }, args: Record<string, unknown>, unchecked = false) => {
    const service = await resolveService(nc, space, MANAGER_ENDPOINT, instrument.epCaller, { instanceId, commands: ["sleep"] });
    const command = service.commands.get("sleep")!;
    if (unchecked) service.commands.set("sleep", { ...command, contract: { ...command.contract, input: { ...command.contract.input, validate: () => true } } } as unknown as typeof command);
    return (await invokeCommand(nc, space, service, "sleep", args, {
      target: { mode: "any" as const, owner: DEV_OWNER, actor: agent.id, lifecycleUid: agent.lifecycleUid }, deadlineMs: 20_000,
    })).reply;
  };
  /** As `cotal stop` does it: read the agent by its name, then stop that one. */
  const stop = async (name: string) => {
    const service = await resolveService(nc, space, MANAGER_ENDPOINT, instrument.epCaller, { instanceId, commands: ["inspect", "despawn"] });
    const { reply } = await invokeCommand(nc, space, service, "inspect", { name }, { deadlineMs: 10_000 });
    const agent = reply.data as { id: string; lifecycleUid: string } | undefined;
    if (!reply.ok || !agent) return reply;
    return (await invokeCommand(nc, space, service, "despawn", {}, {
      target: { mode: "any" as const, owner: DEV_OWNER, actor: agent.id, lifecycleUid: agent.lifecycleUid }, deadlineMs: 20_000,
    })).reply;
  };
  return { turn, sleep, stop, close: () => nc.close() };
}

/** Send workflow turns to an agent while it falls asleep, once its stop has begun, and while it is asleep. */
async function checkTurnDuringSleep(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, servers: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>): Promise<void> {
  const first = "turn-before-sleep", second = "turn-after-sleep", payload = "a workflow turn that arrives during the sleep";
  const executor = manager["withEndpointServeExecutor"];
  const awake = await startIdlePi(manager, peer, workspace, first), stopped = await startIdlePi(manager, peer, workspace, second);
  const { handle } = stopped, stop = handle.stop;
  const { turn, close } = await openTurnCaller(servers, space, auth, manager["managerInstanceId"], payload);
  try {
    const refused = (reply: Awaited<ReturnType<typeof turn>>, words: RegExp) => !reply.ok && reply.error?.code === "failed-precondition" &&
      reply.error.outcome === "not-executed" && words.test(reply.error.message) &&
      reply.error.details?.some((detail) => detail.kind === "ai.cotal.manager.agent-asleep" && detail.code === "L4030") === true;

    let release!: () => void, reached = false;
    let released = new Promise<void>((done) => { release = done; });
    manager["withEndpointServeExecutor"] = async <T>(work: (stores: ServeStores) => Promise<T>) => {
      manager["withEndpointServeExecutor"] = executor;
      reached = true;
      await released;
      return executor.call(manager, work) as Promise<T>;
    };
    const falling = manager.sleep(first);
    assert.ok(await until(() => reached));
    const accepted = await turn(awake);
    release();
    const slept = await falling;
    check("a workflow turn that arrives while the agent falls asleep keeps it awake", accepted.ok && !slept.ok && slept.code === "LIFECYCLE_BLOCKED" &&
      slept.outcome === "not-executed" && /^turn-before-sleep holds workflow turn .+; it can sleep after it yields the turn$/.test(slept.error ?? "") &&
      manager["agents"].get(first) === awake && awake.handle.status() === "running", { accepted, slept });
    check("and the agent takes that turn", await until(() => provider.turns.some((seen) => seen.allText.includes(payload))));

    released = new Promise<void>((done) => { release = done; });
    reached = false;
    handle.stop = (options) => { reached = true; void released.then(() => stop.call(handle, options)); };
    const stopping = manager.sleep(second);
    assert.ok(await until(() => reached));
    const during = await turn(stopped);
    release();
    const done = await stopping;
    check("a turn is refused once the agent's stop for the sleep has begun", done.ok &&
      refused(during, /^turn-after-sleep is being put to sleep\. Ask the Manager that holds it to wake it\.$/), { during, done });
    const asleep = await turn(stopped);
    check("a turn sent to a sleeping agent is refused by the Manager",
      refused(asleep, /^turn-after-sleep is asleep since \d{4}-\S+Z\. Ask the Manager that holds it to wake it\.$/), asleep);
  } finally {
    manager["withEndpointServeExecutor"] = executor;
    handle.stop = stop;
    await close();
    for (const name of [first, second]) await manager["opStop"]({ name }, "operator", true);
  }
}

/** An agent carries out a workflow turn and falls asleep, and the turn is asked for again after `endManager` and a restart. */
async function checkTurnEndedBeforeSleep(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, servers: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>, endManager: () => Promise<void>): Promise<void> {
  const name = "turn-then-sleep", payload = "a workflow turn that ends before the sleep", goalId = randomUUID().replaceAll("-", "");
  const agent = await startIdlePi(manager, peer, workspace, name);
  const { turn, close } = await openTurnCaller(servers, space, auth, manager["managerInstanceId"], payload);
  const restarted = new FixtureManager({ space, servers, runtime: "pty", workspaceRoot: workspace });
  try {
    const accepted = await turn(agent, goalId);
    assert.ok(accepted.ok, JSON.stringify(accepted));
    assert.ok(await until(() => provider.turns.some((seen) => seen.allText.includes(payload))));
    await manager["turnRelay"].serveTurnYield({ owner: DEV_OWNER, actor: agent.id, uid: agent.lifecycleUid }, { goalId, status: "done" });
    assert.ok(await until(async () => (await manager.sleep(name)).ok, 30_000, 1_000), "the agent could not sleep after its turn had ended");
    await endManager();
    await restarted.start();
    const again = await turn(agent, goalId);
    check("a turn that the agent carried out before it fell asleep is not refused as one that was never sent",
      !again.ok && again.error.message === `goal "${goalId}" already ended succeeded; a bound goal is never accepted again (SPEC 13.6)` &&
      again.error.details?.some((detail) => detail.kind === "ai.cotal.manager.agent-asleep") !== true &&
      restarted["sleepComponent"].asleep.has(name), again);
  } finally {
    await close();
    await restarted.shutdown(true);
  }
}

/** Refuse a wake while the keeper can't sign in, for its first try and the two after it. */
async function checkKeeperSignInAgain(manager: Manager, peer: CotalEndpoint, name: string, keeperRows: () => Promise<number>): Promise<void> {
  const deps = manager["sleepComponent"].asleep.get(name)!.keeper!["deps"], { dial } = deps, rows = await keeperRows();
  let tries = 0;
  Object.assign(deps, { dial: (...args: Parameters<typeof dial>) => ++tries <= 3 ? Promise.reject(new Error("smoke: the broker is away")) : dial(...args) });
  try {
    const refused = await manager.wake(name);
    await until(() => tries > 3, 40_000);
    check("a keeper that can't sign in after a refused wake tries again with the same credential",
      !refused.ok && await stillAsleep(peer, name, Date.now()) && tries === 4 && await keeperRows() === rows,
      { refused, tries, before: rows, after: await keeperRows() });
  } finally {
    Object.assign(deps, { dial });
  }
}

/** Stop a sleeping agent, and end the Manager while that stop waits for the keeper to be shut out. */
async function checkFenceAtShutdown(manager: FixtureManager, peer: CotalEndpoint, workspace: string, setEvictionHook: SetEvictionHook): Promise<void> {
  const name = "stop-at-shutdown";
  await prepareWakeFaultSleeper(manager, peer, workspace, name, false);
  const keeper = manager["sleepComponent"].asleep.get(name)!.keeper!, deps = keeper["deps"], { dial } = deps;
  let dials = 0, reached = false, refuse!: (error: Error) => void;
  Object.assign(deps, { dial: (...args: Parameters<typeof dial>) => { dials++; return dial(...args); } });
  setEvictionHook(() => { reached = true; return new Promise((_, reject) => { refuse = reject; }); });
  try {
    const stopping = manager["opStop"]({ name }, "operator", true);
    assert.ok(await until(() => reached));
    await manager.shutdown(false);
    refuse(new Error("smoke: the eviction was refused"));
    const stopped = await stopping;
    check("a stop that can't shut out the keeper opens no connection again once the Manager is ending",
      !stopped.ok && dials === 0 && keeper["nc"] === undefined, { stopped, dials, connected: keeper["nc"] !== undefined });
  } finally {
    setEvictionHook(undefined);
    await keeper.closeConnection();
  }
}

function obstructSeatRecordWrite(path: string): () => void {
  const saved = `${path}.smoke-saved`;
  renameSync(path, saved);
  mkdirSync(path);
  return () => {
    rmdirSync(path);
    renameSync(saved, path);
  };
}

async function prepareWakeFaultSleeper(manager: Manager, peer: CotalEndpoint, workspace: string, name: string, persist: boolean): Promise<string> {
  writePersona(workspace, name);
  const started = await manager.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false });
  assert.ok(started.ok, JSON.stringify(started));
  assert.ok(await until(() => peer.getRoster().find((row) => row.card.name === name && row.status === "idle")));
  if (persist) {
    const text = `persist ${name} before the wake fault`;
    await sendPeerDm(peer, name, text);
    assert.ok(await until(() => provider.turns.some((turn) => turn.allText.includes(text))));
    assert.ok(await until(() => provider.inFlightRequests === 0 && peer.getRoster().find((row) => row.card.name === name && row.status === "idle")));
  }
  const slept = await manager.sleep(name);
  assert.ok(slept.ok, JSON.stringify(slept));
  return (slept.data as { sessionId: string }).sessionId;
}

async function checkStoppedWakeWarning(manager: FixtureManager, peer: CotalEndpoint, workspace: string, space: string): Promise<void> {
  const name = "stopped-wake-warning";
  writePersona(workspace, name);
  const started = await manager.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false });
  assert.ok(started.ok, JSON.stringify(started));
  assert.ok(await until(() => peer.getRoster().find((row) => row.card.name === name && row.status === "idle")));
  const slept = await manager.sleep(name, undefined, { now: true });
  assert.ok(slept.ok, JSON.stringify(slept));
  const entry = manager["sleepComponent"].asleepEntry(name);
  assert.ok(entry?.record.stopped?.reason === "requested");
  const lifecycleUid = entry.record.agent.identity.lifecycleUid;
  const prior = entry.record.priorProcesses;
  const list = manager["list"];
  const wake = manager.wake;
  const marker = join(workspace, "stopped-wake-warning.stderr");
  const warningPrinted = (text: string) => text.replace(/\s+/g, " ").includes(STOPPED_WAKE_WORK_WARNING);
  const stderrProbe = `import { writeFileSync } from 'node:fs';
    const write = process.stderr.write;
    process.stderr.write = function (chunk, ...args) {
      const written = write.call(this, chunk, ...args);
      if (String(chunk).includes('Work the earlier run handed off')) writeFileSync(${JSON.stringify(marker)}, 'printed');
      return written;
    };`;
  const nodeFlags = ["--import", `data:text/javascript,${encodeURIComponent(stderrProbe)}`];
  try {
    for (const flags of [[], ["--json"], ["--plain"]]) {
      rmSync(marker, { force: true });
      let wakeCalls = 0, rowReads = 0, printedBeforeWake = false;
      // The advance warning also applies when the record has no work reference and wake would
      // depend on later-boot proof. A waking row carries neither proof in its public shape.
      entry.record.priorProcesses = flags.includes("--plain") && prior ? { boot: prior.boot, host: prior.host } : prior;
      manager["list"] = (...args) => { rowReads++; return list.apply(manager, args); };
      // Check the marker at the wire handler before it answers. The crash-keep smoke covers launch.
      manager.wake = async (target, caller) => {
        if (target !== name) return wake.call(manager, target, caller);
        wakeCalls++;
        printedBeforeWake = existsSync(marker);
        return { ok: true, data: { name, lifecycleUid, conversation: "same", asleepForMs: 1 } };
      };
      const reply = await runLifecycleCommand(workspace, space, "wake", name, ["--on", manager["managerInstanceId"], ...flags], nodeFlags);
      const json = flags.includes("--json") && reply.exit === 0;
      const warning = json ? (JSON.parse(reply.stdout) as { warnings: { code: string; message: string }[] }).warnings : [];
      check(`stopped wake warns before the request in ${flags[0] ?? "terminal"} output and reads the Manager row once`,
        printedBeforeWake && warningPrinted(reply.stderr) && reply.exit === 0 && wakeCalls === 1 && rowReads === 1 &&
        (json ? warning.some((item) => item.code === "STOPPED_WAKE_WORK_MAY_REMAIN" && item.message === `${name}: ${STOPPED_WAKE_WORK_WARNING}`)
          : !warningPrinted(reply.stdout) && reply.stdout.includes(`${name} is awake`)),
        { printedBeforeWake, wakeCalls, rowReads, reply });
    }
    let unreadWakeCalls = 0;
    manager["list"] = (...args) => list.apply(manager, args).filter((row) => row.name !== name);
    manager.wake = async (...args) => { unreadWakeCalls++; return wake.apply(manager, args); };
    const unread = await runLifecycleCommand(workspace, space, "wake", name, ["--on", manager["managerInstanceId"], "--json"]);
    const unreadResult = JSON.parse(unread.stdout) as { warnings: { code: string }[] };
    check("wake warns when the Manager row cannot be read and sends no wake request",
      unread.exit === 2 && unreadWakeCalls === 0 && warningPrinted(unread.stderr) &&
      unreadResult.warnings.some(({ code }) => code === "STOPPED_WAKE_WORK_MAY_REMAIN"), unread);
  } finally {
    entry.record.priorProcesses = prior;
    manager["list"] = list;
    manager.wake = wake;
    rmSync(marker, { force: true });
    await manager["opStop"]({ name }, "operator", true);
  }
}

async function checkPostStartWakeFault(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, refuseStop: boolean): Promise<void> {
  const name = refuseStop ? "wake-managed-entry-held" : "wake-managed-entry";
  const cause = "smoke: returned launch spec\ncannot report    its control";
  const stopRefusal = "smoke: could not stop the child";
  await prepareWakeFaultSleeper(manager, peer, workspace, name, false);
  const connector = registry.resolve<Connector>("connector", "pi");
  const buildLaunch = connector.buildLaunch;
  const runtime = manager["runtimeFor"]("pty");
  const spawn = runtime.spawn;
  const children: AgentHandle[] = [];
  let personaDir: string | undefined;
  let faulted = 0;
  let restoreStop: (() => void) | undefined;
  connector.buildLaunch = function (opts) {
    const spec = buildLaunch.call(this, opts);
    if (opts.name !== name || opts.validateOnly) return spec;
    assert.ok(opts.configPath);
    personaDir = dirname(opts.configPath);
    const control = spec.control;
    return Object.defineProperty(spec, "control", {
      get() {
        // The runtime spreads the spec before starting the process.
        if (children.length === 0) return control;
        faulted++;
        throw new Error(cause);
      },
    });
  };
  runtime.spawn = async function (alias, spec, cwd, ref) {
    const handle = await spawn.call(this, alias, spec, cwd, ref);
    if (alias === name) {
      children.push(handle);
      if (refuseStop) {
        const stop = handle.stop;
        restoreStop = () => { handle.stop = stop; };
        handle.stop = () => { throw new Error(stopRefusal); };
      }
    }
    return handle;
  };
  try {
    const reply = await manager.wake(name);
    const record = readSeatRecord(workspace, space, name);
    const state = record?.state;
    const keeper = manager["sleepComponent"].asleep.get(name)?.keeper;
    const childStatus = children[0]?.status();
    const pid = children[0]?.pid;
    const childStart = pid === undefined ? undefined : processStartToken(pid);
    const personaGone = personaDir !== undefined && !existsSync(personaDir);
    const expectedCause = "smoke: returned launch spec cannot report its control";
    const oneChild = faulted === 1 && children.length === 1 && personaGone;
    if (refuseStop && !reply.ok && reply.code === "OPERATION_UNKNOWN") {
      const second = await manager.wake(name);
      const stop = await manager["opStop"]({ name }, "operator", true);
      const held = heldBy(name, pid);
      check("Cell 22j: a post-start fault without exit proof keeps custody and blocks wake and stop",
        reply.outcome === undefined && reply.error === `${expectedCause}; custody was kept because exit was not confirmed (${stopRefusal})` &&
        state === "waking" && keeper === undefined && childStatus === "running" && childStart !== undefined &&
        second.ok === false && second.code === "OPERATION_UNKNOWN" && second.error === held &&
        stop.ok === false && stop.code === "OPERATION_UNKNOWN" && stop.error === held &&
        oneChild && readSeatRecord(workspace, space, name)?.state === "waking",
        { reply, state, keeper: Boolean(keeper), childStatus, pid, childStart, second, stop, faulted, children: children.length });
    } else {
      check("Cell 22j: a post-start fault restores sleep only after the replacement exits",
        !refuseStop && !reply.ok && reply.code === "OPERATION_FAILED" && reply.outcome === undefined &&
        reply.error === `${expectedCause}; its process has exited and it stays asleep` && state === "asleep" &&
        Boolean(keeper) && childStatus === "exited" && childStart === undefined && oneChild,
        { reply, state, keeper: Boolean(keeper), personaGone, childStatus, pid, childStart, faulted, children: children.length });
    }
  } finally {
    restoreStop?.();
    runtime.spawn = spawn;
    connector.buildLaunch = buildLaunch;
    await retireWakeFaultSeat(manager, name, children);
  }
}

async function checkWakeRelaunchFault(
  manager: Manager, name: string, inject: (spec: LaunchSpec) => LaunchSpec, injectRetry?: (spec: LaunchSpec) => LaunchSpec,
) {
  const runtime = manager["runtimeFor"]("pty");
  const spawn = runtime.spawn;
  let attempts = 0;
  let children = 0;
  runtime.spawn = async function (alias, spec, cwd, ref) {
    if (alias !== name) return spawn.call(this, alias, spec, cwd, ref);
    const launch = ++attempts === 1 ? inject(spec) : injectRetry?.(spec) ?? spec;
    const handle = await spawn.call(this, alias, launch, cwd, ref);
    children++;
    return handle;
  };
  try {
    const reply = await manager.wake(name);
    return { reply, attempts, children, state: manager["sleepComponent"].asleep.get(name)?.record.state };
  } finally {
    runtime.spawn = spawn;
  }
}

async function checkRefusedWakeDoesNotRetry(manager: Manager, peer: CotalEndpoint, workspace: string, home: string): Promise<void> {
  const name = "refusal-session-gone";
  const sessionId = await prepareWakeFaultSleeper(manager, peer, workspace, name, true);
  const sessionFile = findPiSessionFile(home, sessionId);
  assert.ok(sessionFile);
  const result = await checkWakeRelaunchFault(manager, name, (spec) => {
    rmSync(sessionFile);
    return { ...spec, confirm: " \t" };
  });
  check("Cell 29a: a proved pre-start refusal does not retry fresh when the saved session disappears",
    !result.reply.ok && result.reply.code === "DEPENDENCY_UNAVAILABLE" && result.reply.outcome === "not-executed" &&
    result.reply.error === wakeRefusalSays(name, "startup confirmation prompt is empty after ANSI and whitespace normalization") &&
    result.attempts === 1 && result.children === 0 && result.state === "asleep", result);
  await manager["opStop"]({ name }, "operator", true);
}

async function checkRefusedFreshWakeRetry(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, home: string): Promise<void> {
  const name = "wake-fresh-retry";
  const sessionId = await prepareWakeFaultSleeper(manager, peer, workspace, name, true);
  const connector = registry.resolve<Connector>("connector", "pi");
  const buildLaunch = connector.buildLaunch;
  let firstPersonaDir: string | undefined;
  let firstPersonaGoneAtRetry = false;
  try {
    const sessionFile = findPiSessionFile(home, sessionId);
    assert.ok(sessionFile);
    connector.buildLaunch = function (opts) {
      if (opts.name === name && !opts.validateOnly) {
        if (firstPersonaDir === undefined) {
          assert.ok(opts.configPath && existsSync(opts.configPath));
          firstPersonaDir = dirname(opts.configPath);
        } else {
          firstPersonaGoneAtRetry = !existsSync(firstPersonaDir);
        }
      }
      return buildLaunch.call(this, opts);
    };
    let firstSession: string | undefined;
    let retrySession: string | undefined;
    const result = await checkWakeRelaunchFault(manager, name, (spec) => {
      firstSession = spec.env?.COTAL_PI_EXPECTED_SESSION;
      return {
        ...spec, command: process.execPath, confirm: undefined,
        args: ["-e", "require('node:fs').unlinkSync(process.argv[1]); process.exit(17)", sessionFile],
      };
    }, (spec) => {
      retrySession = spec.env?.COTAL_PI_EXPECTED_SESSION;
      return { ...spec, confirm: " \t" };
    });
    const { reply, attempts, children } = result;
    const recordedState = readSeatRecord(workspace, space, name)?.state;
    const sessionGone = findPiSessionFile(home, sessionId) === undefined;
    check("Cell 29e: a refused fresh retry reports both failures and leaves the seat asleep",
      !reply.ok && reply.code === "OPERATION_FAILED" && reply.outcome === undefined &&
      reply.error === `${name} exited on launch; its process has exited; ` +
        "a second attempt did not start: " +
        "startup confirmation prompt is empty after ANSI and whitespace normalization; it stays asleep" &&
      firstSession === sessionId && sessionGone && retrySession !== undefined && retrySession !== sessionId &&
      attempts === 2 && children === 1 && result.state === "asleep" && recordedState === "asleep" && firstPersonaGoneAtRetry,
      { ...result, recordedState, sessionId, firstSession, retrySession, sessionGone, firstPersonaGoneAtRetry });
  } finally {
    connector.buildLaunch = buildLaunch;
    const stopped = await manager["opStop"]({ name }, "operator", true);
    assert.ok(stopped.ok, JSON.stringify(stopped));
  }
}

async function checkFailedWakeReplies(manager: Manager, peer: CotalEndpoint, workspace: string): Promise<void> {
  const name = "wake-failed-reply";
  await prepareWakeFaultSleeper(manager, peer, workspace, name, true);
  const budget = manager["config"].readinessTimeoutMs;
  try {
    manager["config"].readinessTimeoutMs = 2_000;
    const silent = await checkWakeRelaunchFault(manager, name, (spec) =>
      ({ ...spec, command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], confirm: undefined }));
    check("Cell 29q: a wake whose process never joined says so, and never says it is running or to leave it alone",
      !silent.reply.ok && silent.reply.code === "OPERATION_FAILED" &&
      silent.reply.error === `${name} did not join the mesh within 2000ms; its process has exited and it stays asleep` &&
      silent.attempts === 1 && silent.children === 1 && silent.state === "asleep", silent);
    manager["config"].readinessTimeoutMs = budget;
    const noisy = await checkWakeRelaunchFault(manager, name, (spec) => {
      const line = `\u001b[31m${"x".repeat(181)}\u001b[0m${"\u{1F600}".repeat(120)}`;
      return { ...spec, command: process.execPath, args: ["-e", "process.stdout.write(process.argv[1]); setTimeout(() => process.exit(17), 300)", line], confirm: undefined, cols: 1000 };
    });
    // The cut falls inside the 35th emoji, so the quote ends one code unit early, before it.
    const quoted = `${name} exited on launch - last output: ${"x".repeat(181)}${"\u{1F600}".repeat(34)}\u2026`;
    check("Cell 29r: a wake whose process exited quotes its last output cleaned and bounded",
      !noisy.reply.ok && noisy.reply.code === "OPERATION_FAILED" &&
      noisy.reply.error === `${quoted}; its process has exited and it stays asleep` &&
      noisy.attempts === 1 && noisy.children === 1 && noisy.state === "asleep", { ...noisy, quoted });
  } finally {
    manager["config"].readinessTimeoutMs = budget;
    await manager["opStop"]({ name }, "operator", true);
  }
}

/** Fail a wake after the woken agent has answered a waiting message: at the proof of its conversation and at its live
 *  record, each with an asleep record that can be written and with one that can't. */
async function checkWakeFaultAfterTurn(manager: Manager, peer: CotalEndpoint, workspace: string, space: string): Promise<void> {
  const name = "wake-fault-after-turn", text = `a message that waited for ${name}`;
  await prepareWakeFaultSleeper(manager, peer, workspace, name, true);
  const joined = "it had joined the mesh, so it may have read waiting messages and acted on them";
  const sleep = manager["sleepComponent"], arm = manager["armSessionRecovery"], restore = sleep["restoreLiveRecordAfterAbortedSleep"];
  const handles: AgentHandle[] = [];
  const answered = () => until(() => provider.inFlightRequests === 0 && provider.turns.some((turn) => turn.allText.includes(text)));
  const state = () => manager["agents"].has(name) ? "live" : sleep.asleep.get(name)?.record.state;
  let unblock: (() => void) | undefined;
  const block = () => { unblock = obstructSeatRecordWrite(seatRecordPath(workspace, space, name)); };
  const free = () => { unblock?.(); unblock = undefined; };
  try {
    await sendPeerDm(peer, name, text);
    let ran: unknown;
    manager["armSessionRecovery"] = async () => {
      ran = await answered();
      throw new Error("smoke: the conversation can't be proved");
    };
    const unproved = await manager.wake(name);
    check("a wake that fails after the agent took a turn says that it may have read messages",
      ran === true && !unproved.ok && unproved.code === "OPERATION_FAILED" && state() === "asleep" &&
      unproved.error === `${name} could not verify the conversation after wake; its process has exited and it stays asleep; ${joined}`, { ran, unproved });
    manager["armSessionRecovery"] = async () => { block(); throw new Error("smoke: the conversation can't be proved"); };
    const unsettled = await manager.wake(name);
    check("it says so too when the agent could not be recorded as asleep again",
      !unsettled.ok && unsettled.code === "OPERATION_UNKNOWN" && state() === "waking" &&
      unsettled.error === `could not record ${name} as asleep after its failed wake; custody was kept; ${joined}`, unsettled);
    free();
    manager["armSessionRecovery"] = arm;
    sleep["restoreLiveRecordAfterAbortedSleep"] = () => { throw new Error("smoke: no live record"); };
    const unrecorded = await manager.wake(name);
    check("and when a later wake's agent could not be recorded as live",
      !unrecorded.ok && unrecorded.code === "OPERATION_FAILED" && state() === "asleep" &&
      unrecorded.error === `could not record ${name} as live: smoke: no live record; its process has exited and it stays asleep; ${joined}`, unrecorded);
    sleep["restoreLiveRecordAfterAbortedSleep"] = (...args: unknown[]) => { block(); return Reflect.apply(restore, sleep, args) as void; };
    const neither = await manager.wake(name);
    const said = neither.ok ? "" : String(neither.error);
    check("a wake that can record the agent neither as live nor as asleep does not say that it stays asleep",
      !neither.ok && neither.code === "OPERATION_UNKNOWN" && state() === "waking" && !said.includes("stays asleep") &&
      said.startsWith(`could not record ${name} as live, nor as asleep after its failed wake: `) && said.endsWith(`; custody was kept; ${joined}`), neither);
    sleep["restoreLiveRecordAfterAbortedSleep"] = restore;
    const refused = await manager.wake(name).then((reply) => reply.ok ? "" : String(reply.error), String);
    const kept = state();
    free();
    const again = await manager.wake(name);
    check("a wake after it says why it can't go on, and wakes the agent once its record can be written",
      refused !== "" && kept === "waking" && again.ok && state() === "live", { refused, kept, again });
    assert.ok(await until(() => provider.inFlightRequests === 0 && peer.getRoster().find((row) => row.card.name === name && row.status === "idle")));
    const slept = await manager.sleep(name);
    assert.ok(slept.ok, JSON.stringify(slept));
    sleep["restoreLiveRecordAfterAbortedSleep"] = ({ handle }: { handle: AgentHandle }) => {
      const { stop } = handle;
      handles.push(handle);
      handle.stop = () => { handle.stop = stop; throw new Error("smoke: no stop"); };
      throw new Error("smoke: no live record");
    };
    const unconfirmed = await manager.wake(name);
    check("a wake whose agent could neither be recorded as live nor be seen to end says it as well",
      !unconfirmed.ok && unconfirmed.code === "OPERATION_UNKNOWN" && handles.length === 1 &&
      unconfirmed.error === `could not record ${name} as live or confirm its exit: smoke: no stop; ${joined}`, unconfirmed);
  } finally {
    free();
    manager["armSessionRecovery"] = arm;
    sleep["restoreLiveRecordAfterAbortedSleep"] = restore;
    await retireWakeFaultSeat(manager, name, handles);
  }
}

async function checkWakeSessionScanFault(manager: Manager, home: string): Promise<void> {
  const name = "wake-session-scan";
  const path = join(home, ".pi", "agent", "sessions");
  const saved = `${path}.smoke-saved`;
  let obstructed = false;
  try {
    const result = await checkWakeRelaunchFault(manager, name, (spec) => {
      renameSync(path, saved);
      obstructed = true;
      writeFileSync(path, "not a directory");
      return { ...spec, command: process.execPath, args: ["-e", "process.exit(17)"], confirm: undefined };
    });
    check("Cell 29b: an unverifiable session path preserves the proved-exit reply",
      !result.reply.ok && result.reply.code === "OPERATION_FAILED" &&
      result.reply.error === `${name} exited on launch; its process has exited and it stays asleep` &&
      result.attempts === 1 && result.children === 1 && result.state === "asleep", result);
  } finally {
    if (obstructed) {
      rmSync(path, { force: true });
      renameSync(saved, path);
    }
    await manager["opStop"]({ name }, "operator", true);
  }
}

async function checkInitialWakeSessionScanFault(manager: Manager, workspace: string, space: string, home: string, sessionId: string): Promise<void> {
  const name = "wake-initial-session-scan";
  const path = join(home, ".pi", "agent", "sessions");
  const saved = `${path}.smoke-saved`;
  assert.ok(findPiSessionFile(home, sessionId));
  renameSync(path, saved);
  let first;
  let thrown: string | undefined;
  try {
    writeFileSync(path, "not a directory");
    try {
      first = await manager.wake(name);
    } catch (error) {
      thrown = String(error);
    }
  } finally {
    rmSync(path, { force: true });
    renameSync(saved, path);
  }
  const state = readSeatRecord(workspace, space, name)?.state;
  const retry = await manager.wake(name);
  check("Cell 29f: an unverifiable session path after restart leaves the seat asleep and lets it wake again",
    first?.ok === false && first.code === "DEPENDENCY_UNAVAILABLE" && first.outcome === "not-executed" &&
    first.error === wakeRefusalSays(name, "could not verify whether its saved conversation is still there") && state === "asleep" &&
    retry.ok && (retry.data as { sessionId?: string } | undefined)?.sessionId === sessionId,
    { first, thrown, state, retry });
  await manager["opStop"]({ name }, "operator", true);
}

async function checkRefusedWakeSkipsSessionScan(manager: Manager, workspace: string, space: string, home: string, name: string, sessionId: string): Promise<void> {
  const path = join(home, ".pi", "agent", "sessions");
  const saved = `${path}.smoke-saved`;
  const entry = manager["sleepComponent"].asleep.get(name);
  const sessionFile = findPiSessionFile(home, sessionId);
  assert.ok(entry?.record.sleep.sessionDigest && sessionFile);
  assert.equal(entry.record.sleep.sessionFile, sessionFile);
  let obstructed = false;
  try {
    const result = await checkWakeRelaunchFault(manager, name, (spec) => {
      // The initial file check succeeded. The path cannot be verified after this refusal.
      renameSync(path, saved);
      obstructed = true;
      writeFileSync(path, "not a directory");
      return { ...spec, confirm: " \t" };
    });
    const { reply, attempts, children } = result;
    const state = readSeatRecord(workspace, space, name)?.state;
    const cause = "startup confirmation prompt is empty after ANSI and whitespace normalization";
    const savedSession = obstructed && existsSync(join(saved, relative(path, sessionFile)));
    check("Cell 29g: a refusal after restart leaves the conversation and sleeper alone",
      !reply.ok && reply.code === "DEPENDENCY_UNAVAILABLE" && reply.outcome === "not-executed" &&
      reply.error === wakeRefusalSays(name, cause) && state === "asleep" && result.state === "asleep" &&
      savedSession && attempts === 1 && children === 0 && !manager["agents"].has(name),
      { ...result, recordedState: state, obstructed, savedSession });
  } finally {
    if (obstructed) {
      rmSync(path, { force: true });
      renameSync(saved, path);
    }
    await manager["opStop"]({ name }, "operator", true);
  }
}

async function checkWakeAsleepRecordFault(manager: Manager, peer: CotalEndpoint, workspace: string, space: string): Promise<void> {
  const name = "wake-record-asleep";
  await prepareWakeFaultSleeper(manager, peer, workspace, name, false);
  let restore: (() => void) | undefined;
  try {
    const result = await checkWakeRelaunchFault(manager, name, (spec) => {
      const path = seatRecordPath(workspace, space, name);
      assert.equal(readSeatRecord(workspace, space, name)?.state, "waking");
      restore = obstructSeatRecordWrite(path);
      return { ...spec, confirm: " \t" };
    });
    check("Cell 29d: wake reports when it could not record the proved refusal as asleep",
      !result.reply.ok && result.reply.code === "OPERATION_UNKNOWN" &&
      result.reply.error === `could not record ${name} as asleep after its failed wake; custody was kept` &&
      result.attempts === 1 && result.children === 0 && result.state === "waking", result);
  } finally {
    restore?.();
    const entry = manager["sleepComponent"].asleep.get(name);
    if (restore && entry?.record.state === "waking") manager["sleepComponent"]["markAsleep"](entry);
    await manager["opStop"]({ name }, "operator", true);
  }
}

function wakeRefusalSays(name: string, cause: string) {
  return `${name}'s wake did not start; ${name} is still asleep: ${cause}`;
}

async function checkCombinedWakeFenceFault(manager: Manager, peer: CotalEndpoint, workspace: string, space: string, setEvictionHook: (hook?: () => Promise<void>) => void): Promise<void> {
  const name = "wake-fence-and-record";
  await prepareWakeFaultSleeper(manager, peer, workspace, name, false);
  const path = seatRecordPath(workspace, space, name);
  const fenceCause = "the delivery daemon refused the family eviction: smoke: keeper fence refused";
  const { keepers } = manager["sleepComponent"].asleep.get(name)!.record.sleep;
  let restore: (() => void) | undefined;
  setEvictionHook(async () => {
    restore ??= obstructSeatRecordWrite(path);
    throw new Error("smoke: keeper fence refused");
  });
  try {
    const reply = await manager.wake(name);
    const stop = await manager["opStop"]({ name }, "operator", true);
    check("Cell 29h: a refused keeper fence needs no record write, so a record that can't be written changes nothing",
      restore !== undefined && !reply.ok && reply.code === "DEPENDENCY_UNAVAILABLE" && reply.outcome === "not-executed" &&
      reply.error === wakeRefusalSays(name, `could not fence the presence keeper (${fenceCause})`) && !manager["agents"].has(name) &&
      !stop.ok && stop.error === `could not verify presence-keeper eviction for "${name}" (${fenceCause}); "${name}" remains held until a retry completes` &&
      isDeepStrictEqual(manager["sleepComponent"].asleep.get(name)?.record.sleep.keepers, keepers), { wake: reply.error, stop: stop.error });
  } finally {
    setEvictionHook();
    restore?.();
    await manager["opStop"]({ name }, "operator", true);
  }
}

type ServeStores = Parameters<Parameters<Manager["withEndpointServeExecutor"]>[0]>[0];

/** Each way a keeper fence fails, staged on one sleeping seat. No registration barrier takes part and no
 *  gate is frozen, so neither reply may name one, and only a silent daemon is one to start. */
async function checkKeeperFenceWords(manager: Manager, peer: CotalEndpoint, workspace: string, evictForBarrier: ReturnType<typeof makeManagerEndpointHolderEvictor>, setEvictionHook: SetEvictionHook): Promise<void> {
  const name = "wake-fence-words";
  await prepareWakeFaultSleeper(manager, peer, workspace, name, false);
  const { instanceId, sleep } = manager["sleepComponent"].asleep.get(name)!.record;
  const row = epcredRowKey(MANAGER_ENDPOINT, instanceId, sleep.keepers![0]!.credentialId);
  const revokeFailed = "could not revoke presence-keeper ledger row(s): revoking the row";
  const withExecutor = manager["withEndpointServeExecutor"];
  const onRevoke = (update: (kv: KV, ...write: Parameters<KV["update"]>) => Promise<number>): void => {
    manager["withEndpointServeExecutor"] = <T>(work: (stores: ServeStores) => Promise<T>) => withExecutor.call(manager, (stores) => work({ ...stores, authKv: new Proxy(stores.authKv, {
      get: (kv, field) => field === "update" ? (...write: Parameters<KV["update"]>) => update(kv, ...write)
        : typeof kv[field as keyof KV] === "function" ? (kv[field as keyof KV] as () => unknown).bind(kv) : kv[field as keyof KV],
    }) })) as Promise<T>;
  };
  const wakeSays = (reply: { ok: boolean; error?: string }, fence: string): boolean => {
    const cause = `could not fence the presence keeper (${fence})`;
    return !reply.ok && reply.error === wakeRefusalSays(name, cause.length > 300 ? `${cause.slice(0, 300)}…` : cause);
  };
  const bothSay = async (label: string, fence: string): Promise<void> => {
    const wake = await manager.wake(name);
    const stop = await manager["opStop"]({ name }, "operator", true);
    check(label, wakeSays(wake, fence) && !stop.ok &&
      stop.error === `could not verify presence-keeper eviction for "${name}" (${fence}); "${name}" remains held until a retry completes`,
      { wake: wake.error, stop: stop.error });
  };
  try {
    onRevoke(async () => { throw new Error("smoke: no answer to the write"); });
    await bothSay("Cell 38a: an unanswered keeper revocation is ambiguous, and no barrier is said to retry it",
      `${revokeFailed} ${row} is ambiguous (SPEC 13.1): smoke: no answer to the write`);
    onRevoke(async (kv, key, value, revision) => { await kv.put(key, (await kv.get(key))!.value); return kv.update(key, value, revision); });
    await bothSay("Cell 38b: a keeper revocation that keeps losing its pin names no barrier to retry",
      `${revokeFailed} ${row} kept losing its pin (SPEC 13.1)`);
    manager["withEndpointServeExecutor"] = withExecutor;
    setEvictionHook(async () => { throw new Error("smoke: the keeper is still connected"); });
    await bothSay("Cell 38c: a running daemon's refusal is quoted without a frozen gate or a daemon to start",
      "the delivery daemon refused the family eviction: smoke: the keeper is still connected");
    const barrier = await evictForBarrier([sleep.keepers![0]!.holderPrincipal]).then(() => "nothing was refused", (error: Error) => error.message);
    check("Cell 38f: the registration barrier still names its frozen gate and the cure for the same refusal",
      barrier === "the delivery daemon could not verify-evict the credential family on the ctl.delivery-admin rail (the delivery daemon refused the family eviction: " +
        "smoke: the keeper is still connected); the gate stays frozen. Start the delivery daemon (`cotal up` runs it) at this version and retry — eviction is never skipped (SPEC 13.1)", barrier);
    // The request gives up after 15 s, so the daemon stays silent for longer than that.
    setEvictionHook(() => new Promise((resolve) => setTimeout(resolve, 17_000)));
    const silent = await manager.wake(name);
    check("Cell 38d: a daemon that does not answer is the one to start",
      wakeSays(silent, "the delivery daemon did not answer the eviction (timeout); start it (`cotal up` runs it) and retry"), silent);
  } finally {
    manager["withEndpointServeExecutor"] = withExecutor;
    setEvictionHook(undefined);
    const stopped = await manager["opStop"]({ name }, "operator", true);
    assert.ok(stopped.ok, JSON.stringify(stopped));
  }
}

function recordRenameError(causePrefix: string, path: string, causeSuffix: string, wakeName?: string): RegExp {
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = `${causePrefix}EISDIR: illegal operation on a directory, rename '${path}.${process.pid}.`;
  const tail = `.tmp' -> '${path}'${causeSuffix}`;
  if (wakeName === undefined) return new RegExp(`^${escape(head)}[0-9]{13}${escape(tail)}$(?![\\s\\S])`);
  // The diagnostic may be clipped even before the temp file's timestamp.
  if (head.length >= 300) return new RegExp(`^${escape(wakeRefusalSays(wakeName, `${head.slice(0, 300)}…`))}$(?![\\s\\S])`);
  const digits = Math.min(13, 300 - head.length);
  const ending = head.length + 13 + tail.length > 300 ? `${tail.slice(0, Math.max(0, 300 - head.length - 13))}…` : tail;
  return new RegExp(`^${escape(wakeRefusalSays(wakeName, head))}[0-9]{${digits}}${escape(ending)}$(?![\\s\\S])`);
}

async function checkWakeRefusalDiagnostics(manager: Manager, workspace: string, space: string, setEvictionHook: SetEvictionHook): Promise<void> {
  const name = "wake-diagnostic";
  writePersona(workspace, name);
  const spawned = await manager.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false });
  assert.ok(spawned.ok, JSON.stringify(spawned));
  const slept = await manager.sleep(name);
  assert.ok(slept.ok, JSON.stringify(slept));
  try {
    await checkWakeCause(manager, name);
    await checkWakeAuthorityUnavailable(manager, name);
    await checkWakePersonaPreparation(manager, workspace, space, name);
    await checkWakePersonaReadFault(manager, workspace, space, name, setEvictionHook);
    await checkWakePersonaRemoval(manager, name);
    await checkWakeAdoptedSeedFault(manager, workspace, space, name);
    await checkReturnedWakeRefusal(manager, workspace, space, name);
  } finally {
    const retired = await manager["opStop"]({ name }, "operator", true);
    assert.ok(retired.ok, JSON.stringify(retired));
  }
}

async function checkWakeCause(manager: Manager, name: string): Promise<void> {
  const connector = registry.resolve<Connector>("connector", "pi");
  const buildLaunch = connector.buildLaunch;
  const prefix = "first second third fourth ";
  try {
    for (const [label, cause, expected, requireWellFormedUnicode] of [
      ["32a", `\x1b[31mfirst\x1b[0m\r\nsecond\x07third\u200bfourth\u2028${"x".repeat(350)}`, `${prefix}${"x".repeat(300 - prefix.length)}…`],
      ["32b", "\t\n\x07", "no cause was reported"],
      ["32d", `${"x".repeat(299)}\u{1F600}${"y".repeat(50)}`, `${"x".repeat(299)}…`, true],
      ["32e", `${"x".repeat(298)}\u{1F600}${"y".repeat(50)}`, `${"x".repeat(298)}\u{1F600}…`, true],
    ] as const) {
      connector.buildLaunch = function (opts) {
        if (opts.name === name && !opts.validateOnly) throw new Error(cause);
        return buildLaunch.call(this, opts);
      };
      const reply = await manager.wake(name);
      check(`Cell ${label}: a proved refusal reports one bounded cause or the empty-cause fallback`,
        !reply.ok && reply.code === "DEPENDENCY_UNAVAILABLE" && reply.outcome === "not-executed" &&
        (!requireWellFormedUnicode || (typeof reply.error === "string" && isWellFormedUnicode(reply.error))) &&
        reply.error === wakeRefusalSays(name, expected), reply);
    }
  } finally {
    connector.buildLaunch = buildLaunch;
  }
}

async function checkWakeAuthorityUnavailable(manager: Manager, name: string): Promise<void> {
  const probe = manager["probeStaticCredential"];
  const cause = "unreachable";
  const entry = manager["sleepComponent"].asleep.get(name);
  assert.ok(entry?.keeper);
  const keeper = entry.keeper;
  manager["probeStaticCredential"] = async () => ({ ok: false, reason: cause });
  try {
    const reply = await manager.wake(name);
    check("Cell 33a: unavailable retained authority refuses before touching the keeper",
      !reply.ok && reply.code === "DEPENDENCY_UNAVAILABLE" && reply.outcome === "not-executed" &&
      reply.error === wakeRefusalSays(name, `retained credential for ${name} is not accepted by the current broker (${cause})`) &&
      entry.keeper === keeper && entry.record.state === "asleep" && !manager["agents"].has(name), reply);
  } finally {
    manager["probeStaticCredential"] = probe;
  }
}

async function checkWakePersonaPreparation(manager: Manager, workspace: string, space: string, name: string): Promise<void> {
  const parent = join(workspace, ".cotal", "run", "sleep-wake");
  const path = join(parent, space);
  const saved = `${path}.smoke-saved`;
  mkdirSync(parent, { recursive: true });
  const existed = existsSync(path);
  if (existed) renameSync(path, saved);
  try {
    writeFileSync(path, "not a directory");
    const reply = await manager.wake(name);
    check("Cell 34: a filesystem refusal preparing the wake persona returns a proved refusal",
      !reply.ok && reply.code === "DEPENDENCY_UNAVAILABLE" && reply.outcome === "not-executed" &&
      reply.error === wakeRefusalSays(name, `refusing to write under "${path}": not a directory`) &&
      readSeatRecord(workspace, space, name)?.state === "asleep" && !manager["agents"].has(name), reply);
  } finally {
    rmSync(path, { force: true });
    if (existed) renameSync(saved, path);
  }
}

type SetEvictionHook = (hook: (() => Promise<void>) | undefined) => void;

async function checkWakePersonaReadFault(manager: Manager, workspace: string, space: string, name: string, setEvictionHook: SetEvictionHook): Promise<void> {
  const record = manager["sleepComponent"].asleep.get(name)!.record;
  const source = record.agent.launch.source.configPath;
  const saved = `${source}.smoke-saved`;
  const root = join(workspace, ".cotal", "run", "sleep-wake", space);
  const prefix = `${record.agent.identity.lifecycleUid}-`;
  const dirs = new Set<string>();
  mkdirSync(root, { recursive: true });
  const watcher = watch(root, (event, file) => {
    if (event === "rename" && file?.startsWith(prefix)) dirs.add(join(root, file));
  });
  let moved = false;
  try {
    setEvictionHook(async () => {
      setEvictionHook(undefined);
      // The retained persona has already passed the authority preflight.
      renameSync(source, saved);
      moved = true;
    });
    const { reply, attempts } = await checkWakeRelaunchFault(manager, name, (spec) => spec);
    const state = readSeatRecord(workspace, space, name)?.state;
    // The wake reads the saved persona before it makes its folder, so the watched parent stays empty for the whole wake.
    // The watcher's events arrive in order and a little late. A probe folder made after the wake shows that the
    // watcher sees a folder here, and once its event is in, every event of a folder made during the wake is in too.
    const probe = join(root, `${prefix}probe`);
    mkdirSync(probe);
    rmSync(probe, { recursive: true });
    const watching = await until(() => dirs.has(probe), 5_000);
    const seen = [...dirs].filter((dir) => dir !== probe);
    const left = readdirSync(root).filter((file) => file.startsWith(prefix));
    check("Cell 34b: a persona that can't be read when the wake starts is refused before a wake folder exists",
      !reply.ok && reply.code === "DEPENDENCY_UNAVAILABLE" && reply.outcome === "not-executed" &&
      reply.error === wakeRefusalSays(name, `put its original persona file back, or remove the agent and start a new one from the file you want. Changed or missing since its start: ${source}`) &&
      moved && watching === true && seen.length === 0 && left.length === 0 && state === "asleep" && attempts === 0 && !manager["agents"].has(name),
      { reply, state, moved, watching, seen, left, attempts });
  } finally {
    setEvictionHook(undefined);
    watcher.close();
    if (moved) renameSync(saved, source);
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  }
}

async function checkWakeAdoptedSeedFault(manager: Manager, workspace: string, space: string, name: string): Promise<void> {
  const identity = manager["sleepComponent"].asleep.get(name)!.record.agent.identity;
  assert.equal(identity.mode, "static");
  const key = agentSecretKeyForFile(resolve(identity.credential.path), space);
  const secrets = manager["config"].secrets;
  const get = secrets.get;
  const connector = registry.resolve<Connector>("connector", "pi");
  const buildLaunch = connector.buildLaunch;
  const artifacts: string[] = [];
  const cause = "smoke: could not read the adopted seed";
  let failedReads = 0;
  let artifactsAtRead = false;
  secrets.get = async function (requested) {
    if (requested === key && artifacts.length > 0 && failedReads === 0) {
      artifactsAtRead = artifacts.every(existsSync);
      failedReads++;
      throw new Error(cause);
    }
    return get.call(this, requested);
  };
  connector.buildLaunch = function (opts) {
    const spec = buildLaunch.call(this, opts);
    if (opts.name === name && !opts.validateOnly) artifacts.push(...(spec.artifacts ?? []));
    return spec;
  };
  try {
    const { reply, attempts } = await checkWakeRelaunchFault(manager, name, (spec) => spec);
    const state = readSeatRecord(workspace, space, name)?.state;
    const artifactsRemoved = artifacts.length > 0 && !artifacts.some(existsSync);
    check("Cell 33c: a failed adopted-seed read removes built launch artifacts and keeps the seat asleep",
      !reply.ok && reply.code === "DEPENDENCY_UNAVAILABLE" && reply.outcome === "not-executed" &&
      reply.error === wakeRefusalSays(name, cause) && state === "asleep" &&
      failedReads === 1 && artifactsAtRead && artifactsRemoved && attempts === 0 && !manager["agents"].has(name),
      { reply, state, failedReads, artifactsAtRead, artifactsRemoved, attempts });
  } finally {
    connector.buildLaunch = buildLaunch;
    secrets.get = get;
    discardLaunchArtifacts(artifacts);
  }
}

async function checkReturnedWakeRefusal(manager: Manager, workspace: string, space: string, name: string): Promise<void> {
  const connector = registry.resolve<Connector>("connector", "pi");
  const launchUnavailable = connector.launchUnavailable;
  const root = join(workspace, ".cotal", "run", "sleep-wake", space);
  const before = readdirSync(root).sort();
  const cause = "smoke: Pi is unavailable for this wake";
  const runtime = manager["runtimeFor"]("pty");
  const spawn = runtime.spawn;
  let starts = 0;
  runtime.spawn = function (alias, spec, cwd, ref) {
    if (alias === name) starts++;
    return spawn.call(this, alias, spec, cwd, ref);
  };
  connector.launchUnavailable = () => cause;
  let first;
  try {
    first = await manager.wake(name);
  } finally {
    if (launchUnavailable === undefined) delete connector.launchUnavailable;
    else connector.launchUnavailable = launchUnavailable;
    runtime.spawn = spawn;
  }
  const state = readSeatRecord(workspace, space, name)?.state;
  const noAgent = !manager["agents"].has(name);
  const personaClean = JSON.stringify(readdirSync(root).sort()) === JSON.stringify(before);
  const retry = await manager.wake(name);
  check("Cell 32c: a returned Pi planning refusal starts nothing and permits a later wake",
    !first.ok && first.code === "DEPENDENCY_UNAVAILABLE" && first.outcome === "not-executed" &&
    first.error === wakeRefusalSays(name, cause) && state === "asleep" && noAgent && personaClean && starts === 0 &&
    retry.ok && manager["agents"].get(name)?.handle.status() === "running",
    { first, state, noAgent, personaClean, starts, retry });
}

async function checkWakePersonaRemoval(manager: Manager, name: string): Promise<void> {
  const connector = registry.resolve<Connector>("connector", "pi");
  const buildLaunch = connector.buildLaunch;
  let dir: string | undefined;
  const cause = "smoke: launch planning refused";
  connector.buildLaunch = function (opts) {
    if (opts.name !== name || opts.validateOnly) return buildLaunch.call(this, opts);
    assert.ok(opts.configPath);
    dir = dirname(opts.configPath);
    chmodSync(dirname(dir), 0o500);
    throw new Error(cause);
  };
  try {
    const reply = await manager.wake(name).catch((error: unknown) => ({ thrown: String(error) }));
    check("Cell 35: a real persona removal failure preserves the proved refusal",
      dir !== undefined && existsSync(dir) && "ok" in reply && !reply.ok &&
      reply.outcome === "not-executed" && reply.error === wakeRefusalSays(name, cause), reply);
  } finally {
    connector.buildLaunch = buildLaunch;
    if (dir !== undefined) {
      chmodSync(dirname(dir), 0o700);
      rmSync(dir, { recursive: true, force: true });
    }
  }
}

function checkWindowsPtyPreparation(): void {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const runtime = new LegacyPtyRuntime();
  let reachedConfirmation = false;
  let refusal: unknown;
  try {
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    runtime.spawn("win32-prepare-refusal", {
      command: "missing-smoke-command.exe", args: [], env: { PATH: "" },
      get confirm() {
        reachedConfirmation = true;
        return " ";
      },
    }, scratch);
  } catch (error) {
    refusal = error;
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
  check("Cell 36: simulated Win32 command preparation refuses before the runtime can start a process",
    refusal instanceof SpawnRefused && refusal.message === "could not resolve or prepare the terminal command" && !reachedConfirmation,
    { refusal: String(refusal), reachedConfirmation });
}

async function checkWindowsPtyWakeRefusal(manager: Manager, peer: CotalEndpoint, workspace: string): Promise<void> {
  const name = "wake-win32-prepare";
  await prepareWakeFaultSleeper(manager, peer, workspace, name, false);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  let artifacts: readonly string[] | undefined;
  try {
    const result = await checkWakeRelaunchFault(manager, name, (spec) => {
      artifacts = spec.artifacts;
      return {
        ...spec, command: "missing-smoke-command.exe", headless: undefined, env: { ...spec.env, PATH: "" }, artifacts: undefined,
        get args() {
          // Change the platform only for the synchronous launch preparation.
          Object.defineProperty(process, "platform", { ...platform, value: "win32" });
          queueMicrotask(() => Object.defineProperty(process, "platform", platform));
          return [];
        },
      };
    });
    check("Cell 36b: wake reports a PTY command preparation refusal in full",
      !result.reply.ok && result.reply.code === "DEPENDENCY_UNAVAILABLE" && result.reply.outcome === "not-executed" &&
      result.reply.error === wakeRefusalSays(name, "could not resolve or prepare the terminal command") &&
      result.attempts === 1 && result.children === 0 && result.state === "asleep", result);
  } finally {
    Object.defineProperty(process, "platform", platform);
    discardLaunchArtifacts(artifacts);
    await manager["opStop"]({ name }, "operator", true);
  }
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

/** Full access is decided at every wake, by who asks for that wake. `parentName` started the agent and
 *  still runs, which says nothing about a wake that somebody else asks for. */
async function checkFullAccessWake(manager: Manager, peer: CotalEndpoint, provider: LocalPiProvider, parentName: string, name: string): Promise<void> {
  const agents = (manager as unknown as { agents: Map<string, { id: string; lifecycleUid: string; issued?: { generation: string }; handle: AgentHandle }> }).agents;
  const parent = agents.get(parentName)!;
  const parentCaller = { owner: DEV_OWNER, actor: parent.id, uid: parent.lifecycleUid, generation: parent.issued!.generation } as EpCaller;
  const person: EpCaller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
  const asks = (epCaller: EpCaller, admin: boolean) => ({ caller: principalKey(epCaller.owner, epCaller.actor).key, admin, epCaller });
  const idle = () => until(() => peer.getRoster().find((p) => p.card.name === name && p.status === "idle"), 25_000);
  const pi = registry.resolve<Connector>("connector", "pi"), buildLaunch = pi.buildLaunch, given: unknown[] = [];
  try {
    pi.needsFullAccess = () => true;
    pi.buildLaunch = (opts) => { if (!opts.validateOnly) given.push(opts.fullAccess); return buildLaunch.call(pi, opts); };
    const started = await manager.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false }, principalKey(DEV_OWNER, parent.id).key, undefined, parentCaller);
    check("Cell 22a: while nobody decided, an agent of this computer starts one with Full access", started.ok && given.join() === "true", { started, given });
    await idle();
    const turns = provider.turns.length;
    await sendPeerDm(peer, name, "Persist this session before sleep");
    await until(() => provider.turns.slice(turns).find((t) => t.allText.includes("Persist this session before sleep")), 25_000);
    await idle();
    const slept = await manager.sleep(name);
    assert.equal(slept.ok, true, JSON.stringify(slept));

    const refused = async (label: string, reason: RegExp, caller?: ReturnType<typeof asks>): Promise<void> => {
      const before = given.length, reply = await manager.wake(name, caller);
      check(`${label}, and starts nothing`, !reply.ok && reason.test(String(reply.error)) && given.length === before && !agents.has(name) && parent.handle.status() === "running", { reply, given });
    };
    await refused("Cell 22b: a person's wake is refused while the parent that started it runs", /Nobody has allowed Full access/, asks(person, true));
    await refused("Cell 22c: so is a wake that nobody asks for", /Nobody has allowed Full access/);
    const byParent = await manager.wake(name, asks(parentCaller, false));
    check("Cell 22d: the parent's own wake goes ahead", byParent.ok && given.join() === "true,true", { byParent, given });
    await idle();
    const again = await manager.sleep(name);
    assert.equal(again.ok, true, JSON.stringify(again));

    setFullAccess("never");
    await refused("Cell 22e: Never also refuses the parent's wake", /set to Never/, asks(parentCaller, false));
    setFullAccess("allowed");
    const byPerson = await manager.wake(name, asks(person, true));
    check("Cell 22f: once this computer allows it, a person's wake goes ahead", byPerson.ok && given.join() === "true,true,true", { byPerson, given });
  } finally {
    setFullAccess("undecided");
    delete pi.needsFullAccess;
    pi.buildLaunch = buildLaunch;
    await manager["opStop"]({ name, graceful: true }, "operator", true);
    await until(() => !agents.has(name), 15_000);
  }
}

interface CrashEvent {
  pid?: number;
  start?: string;
  reference?: NonNullable<AgentHandle["reference"]>;
  lifecycleUid?: string;
  result?: unknown;
}

/** Runs a Manager that the suite kills: with a `name`, during the sleep of that agent or at the start of its wake,
 *  otherwise once a woken agent is ready. */
async function runCrashHost(): Promise<void> {
  const [workspaceRoot, space, servers, custodyRoot, during, name] = process.argv.slice(2);
  const manager = new Manager({ workspaceRoot: workspaceRoot!, space: space!, servers, runtime: "pty" });
  await manager.start();
  // Keep the real Pi writer and its PTY alive when the Manager dies.
  const custodian = new CustodialPtyRuntime(custodyRoot!);
  const spawn = manager["spawnCustodied"].bind(manager);
  manager["spawnCustodied"] = (_runtime, name, spec, cwd, custody) => spawn(custodian, name, spec, cwd, custody);
  if (name) {
    if (during === "sleep") manager["runtimeFor"] = () => custodian;
    const spawned = await manager.startAgent({ name, agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    assert.ok(spawned.ok, JSON.stringify(spawned));
    const { handle, lifecycleUid } = manager["agents"].get(name)!;
    if (during === "sleep") {
      // The Manager is ended here: the sleep is recorded and the process was not stopped yet.
      handle.stop = () => { process.send!({ pid: handle.pid, start: handle.pid && processStartToken(handle.pid), reference: handle.reference, lifecycleUid }); };
      handle.waitForExit = () => new Promise(() => {});
      process.send!({ result: await manager.sleep(name) });
      return;
    }
    const slept = await manager.sleep(name);
    assert.ok(slept.ok, JSON.stringify(slept));
    // The Manager is ended here: the wake is recorded and nothing was started yet.
    manager["spawnCustodied"] = () => { process.send!({ lifecycleUid }); return new Promise(() => {}); };
    process.send!({ result: await manager.wake(name) });
    return;
  }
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
  await manager.stop({ withAgents: true });
}

/** Runs the crash host until it reports, and kills it there. */
async function crashManager(workspace: string, space: string, servers: string, cotalHome: string, custodyRoot: string, during: "sleep" | "wake", name: string): Promise<CrashEvent | undefined> {
  writePersona(workspace, name);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  const host = spawnProcess(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), workspace, space, servers, custodyRoot, during, name], {
    env: { ...env, COTAL_HOME: cotalHome, COTAL_SLEEP_SMOKE_CRASH_HOST: "1" }, stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const hostExit = new Promise((resolveExit) => host.once("exit", resolveExit));
  let event: CrashEvent | undefined;
  host.on("message", (value) => { event ??= value as CrashEvent; });
  try {
    return await until(() => event, 60_000);
  } finally {
    host.kill("SIGKILL");
    await hostExit;
  }
}

/** A Manager that ends after it recorded a wake and before it started or recorded a process. */
async function checkCrashBeforeWakeStart(workspace: string, space: string, servers: string, cotalHome: string): Promise<void> {
  const name = "crash-waker", custodyRoot = makeSeatRoot("crash-wake-");
  const event = await crashManager(workspace, space, servers, cotalHome, custodyRoot, "wake", name);
  rmSync(custodyRoot, { recursive: true, force: true });
  assert.ok(event?.lifecycleUid, `the wake never reached its start: ${JSON.stringify(event)}`);
  const path = seatRecordPath(workspace, space, name);
  const restart = async (run: (manager: FixtureManager) => Promise<void>, withAgents: boolean) => {
    const manager = new FixtureManager({ space, servers, runtime: "pty", workspaceRoot: workspace });
    try {
      await manager.start();
      await run(manager);
    } finally {
      await manager.shutdown(withAgents);
    }
  };
  await restart(async (manager) => {
    const wake = await manager.wake(name);
    const record = JSON.parse(readFileSync(path, "utf8"));
    check("a wake that ended before its process was recorded stays held while that process could run",
      !wake.ok && wake.code === "OPERATION_UNKNOWN" && wake.error === heldBy(name) && !manager["agents"].has(name) && record.state === "waking" && record.wakeProcess === undefined, { wake, record: record.state });
  }, false);
  const record = JSON.parse(readFileSync(path, "utf8"));
  // The record as it reads after a restart of the computer.
  if (record.wakeBoot) writeFileSync(path, `${JSON.stringify({ ...record, wakeBoot: randomUUID() })}\n`, { mode: 0o600 });
  await restart(async (manager) => {
    const wake = await manager.wake(name);
    check("and the agent wakes after the computer has restarted",
      wake.ok && (wake.data as { lifecycleUid?: string }).lifecycleUid === event.lifecycleUid && manager["agents"].get(name)?.handle.status() === "running", wake);
    await manager["opStop"]({ name }, "operator", true);
  }, true);
}

/** A Manager that ends between the sleep record and the exit of the agent's process. */
async function checkCrashDuringSleep(workspace: string, space: string, servers: string, cotalHome: string, auth: Awaited<ReturnType<typeof createSpaceAuth>>): Promise<void> {
  const name = "crash-sleeper";
  const custodyRoot = makeSeatRoot("crash-sleep-");
  const custody = new CustodialPtyRuntime(custodyRoot);
  const event = await crashManager(workspace, space, servers, cotalHome, custodyRoot, "sleep", name);
  assert.ok(event?.pid && event.start && event.reference, `the sleep never reached its stop: ${JSON.stringify(event)}`);
  const running = () => {
    const fields = processStatFields(event.pid!);
    return fields !== undefined && fields[19] === event.start && fields[0] !== "Z" && fields[0] !== "X";
  };
  const manager = new FixtureManager({ space, servers, runtime: "pty", workspaceRoot: workspace });
  let reaped = false;
  const reap = async () => {
    if (reaped) return;
    reaped = true;
    assert.equal((await custody.reap(event.reference!)).outcome, "reaped");
  };
  try {
    await manager.start();
    const before = running();
    const wake = await manager.wake(name);
    const second = manager["agents"].has(name);
    const stop = second ? undefined : await manager["opStop"]({ name }, "operator", true);
    const held = heldBy(name, event.pid);
    check("a Manager that ended during a sleep leaves no second process for the agent, and the refusals name the one that runs",
      before && running() && !second && !wake.ok && wake.code === "OPERATION_UNKNOWN" && stop?.ok === false && stop.code === "OPERATION_UNKNOWN" &&
        wake.error === held && stop.error === held && readSeatRecord(workspace, space, name)?.agent.identity.lifecycleUid === event.lifecycleUid, { before, running: running(), second, wake, stop });
    const caller = await openTurnCaller(servers, space, auth, manager["managerInstanceId"]);
    try {
      const answer = await caller.stop(name).catch((error: unknown) => error);
      const refusal = (answer as { error?: { code?: string; message?: string; outcome?: string } }).error;
      check("a person who stops that agent reads the same refusal",
        refusal?.code === "internal" && refusal.outcome === "unknown" && refusal.message === held && running(), answer instanceof Error ? answer.message : answer);
    } finally {
      await caller.close();
    }
    await reap();
    const again = second ? wake : await manager.wake(name);
    check("and the agent wakes once that process has exited",
      !second && !running() && again.ok && (again.data as { lifecycleUid?: string }).lifecycleUid === event.lifecycleUid &&
        manager["agents"].get(name)?.handle.status() === "running", again);
  } finally {
    await reap().catch((error: unknown) => shutdownErrors.push(error));
    await manager["opStop"]({ name }, "operator", true);
    await manager.shutdown(true);
    rmSync(custodyRoot, { recursive: true, force: true });
  }
}

if (process.send && process.env.COTAL_SLEEP_SMOKE_CRASH_HOST === "1") {
  await runCrashHost();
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

// The Manager's boot inventory finds the registered Claude connector's binary on PATH. It must not
// run a real installation in this suite.
const standInBin = join(scratch, "stand-in-bin");
mkdirSync(standInBin, { recursive: true, mode: 0o700 });
for (const program of ["claude"]) {
  writeFileSync(
    join(standInBin, process.platform === "win32" ? `${program}.cmd` : program),
    process.platform === "win32" ? `@echo sleep-wake stand-in ${program}: not runnable 1>&2\r\n@exit /b 2\r\n` : `#!/bin/sh\necho 'sleep-wake stand-in ${program}: not runnable' >&2\nexit 2\n`,
    { mode: 0o700 },
  );
}
process.env.PATH = [standInBin, process.env.PATH ?? ""].join(delimiter);

const provider = await startLocalPiProvider();
configurePiHome(sandboxHome, sandboxConfig, provider.url);

try {
  // ---------------------------------------------------------------------------
  // 0. Runtime contract & LegacyPtyRuntime sleepPolicy check
  // ---------------------------------------------------------------------------
  {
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
  recordMesh({ space: staticSpace, server: staticBroker.servers, root: staticWs, mode: "auth", ts: new Date().toISOString() });
  for (const alias of ["sleeper-a", "claude-seat", "parent-seat", "child-seat", "full-seat", "stopper-seat", "fresh-seat", "cap-seat", "blocker-seat", "expired-cred-seat", "timeout-seat", "timeout-exit-seat", "timeout-despawn-seat", "crash-seat", "fail-start-seat", "ambiguous-seat"]) {
    writePersona(staticWs, alias, alias === "parent-seat" ? "capabilities: [spawn]\n" : alias === "sleeper-a" ? "skills: [general-skills, coding-skills]\n" : "");
  }
  writeFileSync(
    join(staticWs, ".cotal", "agents", "claude-seat.md"),
    "---\nname: claude-seat\nagent: no-continuation-fixture\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nSleep refusal fixture.\n",
  );

  let staticDelivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
  let mgr: FixtureManager | undefined;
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

    mgr = new FixtureManager({ space: staticSpace, servers: staticBroker.servers, runtime: "pty", workspaceRoot: staticWs });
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
    check("Pi offers the chosen package before sleep", warmupTurn?.allText.includes("find-out-what-happened") === true, warmupTurn?.allText);
    await until(() => peerA!.getRoster().find((p) => p.card.name === "sleeper-a" && p.status === "idle"), 20_000);

    const sleep1 = await runLifecycleCommand(staticWs, staticSpace, "sleep", "sleeper-a", ["--json"]);
    const sleep1Data = sleep1.exit === 0 ? (JSON.parse(sleep1.stdout) as { result: { name?: string; lifecycleUid?: string; asleepAt?: number; wakeBy?: number } }).result : undefined;
    check("Cell 1d: sleep returns the lifecycle and time without exposing the conversation ID",
      sleep1.exit === 0 &&
      sleep1Data?.name === "sleeper-a" &&
      sleep1Data?.lifecycleUid === initialUid &&
      !Object.hasOwn(sleep1Data, "sessionId") &&
      typeof sleep1Data?.asleepAt === "number" &&
      sleep1Data?.wakeBy === undefined,
      sleep1);
    const initialSessionId = mgr["sleepComponent"].asleep.get("sleeper-a")?.record.sleep.sessionId;
    assert.ok(initialSessionId);
    assert.ok(!sleep1.stdout.includes(initialSessionId));
    const skillDir = seatSkillsDir(staticWs, initialUid);
    const edit = changeSeatSkills(skillDir, undefined, { remove: [{ package: "general-skills" }] });
    check("the local skill list can change while the agent sleeps", edit.ok, edit);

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
    peerB = new CotalEndpoint({
      space: staticSpace,
      servers: staticBroker.servers,
      creds: peerBCreds,
      lifecycleUid: peerBUid,
      card: { id: peerBId.id, name: "peer-b", kind: "agent" },
      channels: ["general"],
      consume: false,
      heartbeatMs: 500,
      ttlMs: 6_000,
    });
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

    const sleeperName = "sleeper-a";
    const sleep = mgr["sleepComponent"];
    const sleeper = sleep.asleep.get(sleeperName);
    assert.ok(sleeper?.keeper);
    const keepers = sleeper.record.sleep.keepers;
    assert.ok(keepers?.length && keepers.every((keeper) => keeper.exp > Math.floor(Date.now() / 1000)));
    const keeperRows = () => mgr!["withEndpointServeExecutor"](async ({ authKv }) => {
      let count = 0;
      for await (const _key of await authKv.keys(`${epcredFamilyPrefix(MANAGER_ENDPOINT, sleeper.record.instanceId)}.>`)) count++;
      return count;
    });
    const beforeFence = await keeperRows();
    assert.ok(beforeFence > 0);

    const selectionFile = join(skillDir, "selection.json");
    const validSelection = readFileSync(selectionFile);
    writeFileSync(selectionFile, '{"selection":null}');
    try {
      const before = [selectionFile, join(skillDir, "view.json"), seatRecordPath(staticWs, staticSpace, sleeperName)].map((path) => readFileSync(path, "utf8"));
      const refusal = await mgr.wake(sleeperName);
      const after = [selectionFile, join(skillDir, "view.json"), seatRecordPath(staticWs, staticSpace, sleeperName)].map((path) => readFileSync(path, "utf8"));
      check("wake refuses a damaged skill list by name before it writes anything", !refusal.ok && /sleeper-a.*selection.json/s.test(refusal.error ?? "") && isDeepStrictEqual(before, after), refusal);
    } finally { writeFileSync(selectionFile, validSelection); }

    // Addendum 1 check on wake: if eviction fails for non-expired keeper, wake must fail closed and stay asleep!
    allowEviction = false;
    try {
      const blockedAt = Date.now();
      const blockedWake = await mgr.wake("sleeper-a");
      check("Addendum 1a: Wake fails closed and keeps seat asleep when non-expired keeper eviction is not verified",
        !blockedWake.ok && readSeatRecord(staticWs, staticSpace, "sleeper-a")?.state === "asleep", blockedWake);
      const entry = sleep.asleep.get(sleeperName);
      const record = readSeatRecord(staticWs, staticSpace, sleeperName);
      const afterFence = await keeperRows();
      const cause = "could not fence the presence keeper (the delivery daemon refused the family eviction: smoke: simulated eviction failure)";
      const expected = { ok: false, code: "DEPENDENCY_UNAVAILABLE", outcome: "not-executed", error: wakeRefusalSays(sleeperName, cause) };
      const memoryKeepers = entry?.record.sleep.keepers;
      const diskKeepers = record?.state === "asleep" ? record.sleep?.keepers : undefined;
      check("Cell 37: a keeper-fence refusal leaves the seat asleep and issues no keeper credential",
        isDeepStrictEqual(blockedWake, expected) && entry?.record.state === "asleep" && record?.state === "asleep" &&
        isDeepStrictEqual(memoryKeepers, keepers) && isDeepStrictEqual(diskKeepers, keepers) &&
        afterFence === beforeFence && entry.keeper !== undefined,
        { blockedWake, memoryState: entry?.record.state, diskState: record?.state, beforeFence, afterFence,
          memoryKeepers: memoryKeepers?.length, diskKeepers: diskKeepers?.length, keeper: entry?.keeper !== undefined });
      check("a refused wake leaves the sleeper in the roster", await stillAsleep(peerB, sleeperName, blockedAt), peerB.getRoster());
      check("and still without a new keeper credential", await keeperRows() === beforeFence);
      await checkKeeperSignInAgain(mgr, peerB, sleeperName, keeperRows);
    } finally {
      allowEviction = true;
    }

    const fenceName = "wake-fence-record";
    const fencePath = seatRecordPath(staticWs, staticSpace, fenceName);
    await prepareWakeFaultSleeper(mgr, peerA, staticWs, fenceName, false);
    let restoreFenceRecord: (() => void) | undefined;
    onEviction = async () => {
      onEviction = undefined;
      restoreFenceRecord = obstructSeatRecordWrite(fencePath);
    };
    try {
      const fencedWake = await mgr.wake(fenceName).catch((error: unknown) => ({ thrown: String(error) }));
      const fencedStop = await mgr["opStop"]({ name: fenceName }, "operator", true);
      const cause = "the presence-keeper fence completed but the seat record could not be updated (";
      check("Cell 29c: a seat-record write error during keeper fencing returns a proved refusal",
        !!restoreFenceRecord && "ok" in fencedWake && !fencedWake.ok && fencedWake.code === "DEPENDENCY_UNAVAILABLE" &&
        fencedWake.outcome === "not-executed" &&
        recordRenameError(cause, fencePath, ")", fenceName).test(fencedWake.error ?? "") &&
        !mgr["agents"].has(fenceName) && !fencedStop.ok && recordRenameError(cause, fencePath, ")").test(fencedStop.error ?? ""),
        { fencedWake, fencedStop });
      check("a record that can't be written leaves the sleeper in the roster", await stillAsleep(peerA, fenceName, Date.now()), peerA.getRoster());
    } finally {
      onEviction = undefined;
      restoreFenceRecord?.();
      await mgr["opStop"]({ name: fenceName }, "operator", true);
    }

    await checkCombinedWakeFenceFault(mgr, peerA, staticWs, staticSpace, (hook) => { onEviction = hook; });
    await checkRefusedSleep(mgr, peerA, staticWs);
    await checkSleepAfterInstallation(mgr, peerA, staticWs);
    await checkChangedPersona(mgr, peerA, staticWs);
    await checkTurnDuringSleep(mgr, peerA, staticWs, staticSpace, staticBroker.servers, staticAuth);
    await checkKeeperFenceWords(mgr, peerA, staticWs,
      makeManagerEndpointHolderEvictor({ space: staticSpace, servers: staticBroker.servers, auth: staticAuth, log: () => {} }), (hook) => { onEviction = hook; });

    const turnsBeforeWake = provider.turns.length;
    const wake1 = await runLifecycleCommand(staticWs, staticSpace, "wake", "sleeper-a", ["--json"]);
    const wake1Data = wake1.exit === 0 ? (JSON.parse(wake1.stdout) as { result: { name?: string; lifecycleUid?: string; conversation?: string; asleepForMs?: number } }).result : undefined;
    check("Cell 1i: wake keeps the lifecycle and conversation without exposing the conversation ID",
      wake1.exit === 0 &&
      wake1Data?.name === "sleeper-a" &&
      wake1Data?.lifecycleUid === initialUid &&
      !Object.hasOwn(wake1Data, "sessionId") && !wake1.stdout.includes(initialSessionId) &&
      !wake1.stderr.replace(/\s+/g, " ").includes(STOPPED_WAKE_WORK_WARNING) && !wake1.stdout.includes("STOPPED_WAKE_WORK_MAY_REMAIN") &&
      mgr["agents"].get("sleeper-a")?.launch.sessionId === initialSessionId &&
      wake1Data?.conversation === "same" &&
      typeof wake1Data?.asleepForMs === "number",
      wake1);
    const wakeAgain = await runLifecycleCommand(staticWs, staticSpace, "wake", "sleeper-a", ["--plain"]);
    check("wake prints a plain receipt for an agent already awake", wakeAgain.exit === 0 && wakeAgain.stdout.includes("sleeper-a is awake"), wakeAgain);
    await checkStoppedWakeWarning(mgr, peerA, staticWs, staticSpace);

    const firstTurnAfterWake = await until(() => provider.turns.slice(turnsBeforeWake).find((t) =>
      t.allText.includes("DM_FROM_PEER_A_WHILE_ASLEEP") && t.allText.includes("DM_FROM_PEER_B_WHILE_ASLEEP"),
    ), 25_000);
    check("Cell 1j: First turn after wake carries both queued DMs and 'You were asleep from ... to ...' notice",
      Boolean(firstTurnAfterWake) && /You were asleep from .+ to .+\./.test(firstTurnAfterWake!.allText),
      firstTurnAfterWake?.allText);
    check("Pi's first request after wake does not offer the skill switched off during sleep", !!firstTurnAfterWake && !firstTurnAfterWake.allText.includes("find-out-what-happened"), firstTurnAfterWake?.allText);

    await until(() =>
      provider.inFlightRequests === 0 &&
      (() => {
        const p = peerA!.getRoster().find((r) => r.card.name === "sleeper-a");
        return p?.status === "idle" && (p.activeAt ?? 0) >= firstTurnAfterWake!.at;
      })(),
    20_000);

    check("the sentence for an owner's change does not say the agent is in a turn",
      quiesceRefusedText("sleeper-a", "an owner's change is in flight") === "sleeper-a is taking a change from its owner; it can sleep once that is settled");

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

    // --- Cell 3b: What a caller reads when the agent refuses for a reason that is no turn ---
    {
      const seat = (mgr as unknown as { agents: Map<string, { control?: ControlEndpoint }> }).agents.get("sleeper-a")!;
      const { control } = seat;
      // The agent's side of the control socket, which answers with one reason of its own.
      const refusedWith = async (reason: string | undefined): Promise<ControlReply | undefined> => {
        const dirs: string[] = [];
        const endpoint = controlEndpoint(staticSpace, "sleeper-a", dirs);
        const server = startControlServer({ quiesced: false } as unknown as MeshAgent, endpoint, async () => ({}), reason === undefined ? {} : { onQuiesce: () => ({ ok: false, reason }) });
        try {
          if (!server.listening) await once(server, "listening");
          seat.control = endpoint;
          return await mgr!.sleep("sleeper-a");
        } finally {
          seat.control = control;
          server.close();
          discardLaunchArtifacts(dirs);
        }
      };
      for (const [reason, sentence] of [
        ["holding workflow turn", "sleeper-a holds a workflow turn; it can sleep after it yields the turn"],
        ["turn pull in flight", "sleeper-a is asking whether a workflow turn is waiting for it; try again in a moment"],
        ["the seat is stopping", "sleeper-a cannot sleep now: the seat is stopping"],
        [undefined, "sleeper-a cannot sleep now: sleep quiesce is not supported by this connector"],
        ["a Jcode turn is running", "sleeper-a is in a turn (a Jcode turn is running); it can sleep when the turn ends"],
      ] as const) {
        const reply = await refusedWith(reason);
        check(`Cell 3b: a sleep refused with "${reason ?? "no sleep in this connector"}" says so and changes nothing`,
          reply?.ok === false && reply.code === "LIFECYCLE_BLOCKED" && reply.outcome === "not-executed" && reply.error === sentence, reply);
      }
      check("a command of the owner is named as a change that is being taken, in the words of every connector",
        ["an owner's change is in flight", "owner command is in flight", "an owner command is in flight"]
          .every((reason) => quiesceRefusedText("a", reason) === "a is taking a change from its owner; it can sleep once that is settled"));
      check("a running turn is named as one in the words of every connector, and nothing else is",
        ["Claude turn is active", "Codex turn, approval, command or delivery is in flight", "a Hermes chat has a turn running or a message waiting", "an opencode turn is still in flight", "Pi turn is active", "driver is streaming", "driver is dispatching"]
          .every((reason) => quiesceRefusedText("a", reason) === `a is in a turn (${reason}); it can sleep when the turn ends`) &&
        ["the Jcode terminal view is open", "the Hermes bridge has not reported its turn state", "the Hermes gateway has background work that can start a turn", "driver is held", "opencode session is not ready"]
          .every((reason) => quiesceRefusedText("a", reason) === `a cannot sleep now: ${reason}`));
    }

    // --- Cell 4: Sleep a seat whose connector cannot continue its conversation ---
    const connectorCorePath = join(repoRoot, "extensions", "connector-core", "dist", "index.js");
    const stubSeatScript = `
      import { readFileSync } from 'node:fs';
      import { pathToFileURL } from 'node:url';
      const { MeshAgent } = await import(pathToFileURL(${JSON.stringify(connectorCorePath)}).href);
      const o = JSON.parse(process.env.SMOKE_NO_CONTINUATION_LAUNCH);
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
    const refusalConnector: Connector = { kind: "connector", name: "no-continuation-fixture", buildLaunch(opts) {
      if (opts.validateOnly) return { command: "", args: [] };
      const cleanEnv = { ...process.env };
      for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
      return {
        command: process.execPath,
        args: ["--input-type=module", "-e", stubSeatScript],
        env: { ...cleanEnv, SMOKE_NO_CONTINUATION_LAUNCH: JSON.stringify({ space: opts.space, servers: opts.servers, creds: opts.creds, lifecycleUid: opts.lifecycleUid, id: opts.id, name: opts.name, managerInstanceId: (mgr as unknown as { managerInstanceId: string }).managerInstanceId }) } as Record<string, string>,
      };
    } };
    registry.register(refusalConnector);
    try {
      const claudeSpawn = await mgr.startAgent({ name: "claude-seat", agent: refusalConnector.name, events: false });
      check("Cell 4a: a seat without continuation spawns for the refusal probe", claudeSpawn.ok, claudeSpawn);
      const claudeSleep = await ask("sleep", { name: "claude-seat" });
      check("Cell 4b: Sleep refuses UNSUPPORTED by connector name",
        claudeSleep?.ok === false &&
        claudeSleep.code === "unimplemented" && claudeSleep.nativeOutcome === "not-executed" &&
        String(claudeSleep.error).includes("no-continuation-fixture cannot continue the same conversation after a restart, so claude-seat cannot sleep; stop it instead if it should end"),
        claudeSleep);
      await until(() => peerA!.getRoster().find((p) => p.card.name === "claude-seat" && p.status === "idle"), 15_000);
      const stopClaude = await mgr["opStop"]({ name: "claude-seat", graceful: true }, "operator", true);
      assert.equal(stopClaude.ok, true, `stop claude-seat failed: ${JSON.stringify(stopClaude)}`);
      await until(() => !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("claude-seat"), 15_000);
    } finally {
      registry.unregister("connector", refusalConnector.name);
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

    await checkFullAccessWake(mgr, peerA, provider, "parent-seat", "full-seat");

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
    const blockedAt = Date.now();
    const stopBlocked = await ask("stop", { name: "stopper-seat", graceful: true });
    const prematureRespawn = await mgr.startAgent({ name: "stopper-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    check("Addendum 1b: Despawning a sleeping agent while keeper eviction fails holds the alias against respawn",
      !stopBlocked.ok && !prematureRespawn.ok && readSeatRecord(staticWs, staticSpace, "stopper-seat")?.state === "asleep",
      { stopBlocked, prematureRespawn });
    check("a refused stop leaves the sleeper in the roster", await stillAsleep(peerA, "stopper-seat", blockedAt), peerA.getRoster());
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
    const replacement = mgr["agents"].get("stopper-seat")!;
    const oldUid = (stopperSleep.data as { lifecycleUid: string }).lifecycleUid;
    assert.notEqual(replacement.lifecycleUid, oldUid);
    const currentInstrument = await mintControlInstrument({ server: staticBroker.servers, space: staticSpace, auth: staticAuth, tlsRequired: false }, "admin", mgr["managerInstanceId"]);
    const nc = await connect({ servers: staticBroker.servers, ...standaloneConnectOpts({ creds: currentInstrument.creds, tls: false }) });
    try {
      const service = await resolveService(nc, staticSpace, MANAGER_ENDPOINT, currentInstrument.epCaller, { instanceId: mgr["managerInstanceId"], commands: ["sleep", "wake"] });
      for (const command of ["sleep", "wake"] as const) {
        const target = { mode: "any" as const, owner: DEV_OWNER, actor: replacement.id, lifecycleUid: oldUid };
        const { reply } = await invokeCommand(nc, staticSpace, service, command, {}, { target, deadlineMs: 10_000 });
        check(`${command} refuses a stale lifecycle and leaves the replacement running`, !reply.ok && reply.error?.code === "expired" &&
          reply.error.outcome === "not-executed" && mgr["agents"].get(replacement.name) === replacement && replacement.handle.status() === "running", reply);
      }
    } finally { await nc.close(); }
    await mgr["opStop"]({ name: "stopper-seat", graceful: true }, "operator", true);
    await until(() => !(mgr as unknown as { agents: Map<string, unknown> }).agents.has("stopper-seat") && !(mgr as unknown as { retirement: { retiring: Map<string, unknown> } }).retirement.retiring.has("stopper-seat"), 15_000);
    const olderRoot = mkdtempSync(join(scratch, "ws-older-"));
    saveSpaceAuth(authDir(olderRoot), staticAuth);
    recordMesh({ space: staticSpace, server: staticBroker.servers, root: olderRoot, mode: "auth", ts: new Date().toISOString() });
    await checkOlderManager(olderRoot, staticSpace, staticBroker.servers);
    await checkSleepCheck(mgr, peerA, staticWs, staticSpace, staticBroker.servers, staticAuth, olderRoot);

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

    // Two wakes of the same sleeper. One fails in a step that runs before the runtime's spawn
    // is invoked, so the seat goes back to asleep and can be woken or stopped. The other throws
    // an ordinary error from the start call itself. That does not prove no child exists, so the
    // seat stays waking and a second wake must not start another process.
    {
      const failSpawn = await mgr.startAgent({ name: "fail-start-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
      check("Cell 22a: fail-start-seat spawns on static mesh", failSpawn.ok, failSpawn);
      await until(() => peerA!.getRoster().find((p) => p.card.name === "fail-start-seat" && p.status === "idle"), 20_000);
      const sleepingHandle = mgr["agents"].get("fail-start-seat")!.handle;
      const failSleep = await mgr.sleep("fail-start-seat");
      check("Cell 22b: fail-start-seat sleeps", failSleep?.ok === true, failSleep);
      const previousPresence = await until(() => peerA!.getRoster().find((p) => p.card.name === "fail-start-seat" && p.status === "asleep"), 10_000);
      const realLoad = mgr["loadSeatRuntime"];
      const realSpawn = mgr["spawnCustodied"];
      let wakeStarts = 0;
      let failWakeLoads = true;
      const cause = "smoke: runtime could not be loaded";
      try {
        // A runtime load can fail while building the launch, before calling spawnCustodied.
        mgr["loadSeatRuntime"] = async function (kind) {
          if (failWakeLoads && kind === "pty") throw new Error(`${cause}\nfor this wake`);
          return realLoad.call(this, kind);
        };
        mgr["spawnCustodied"] = function (runtime, name, spec, cwd, custody) {
          if (name === "fail-start-seat") wakeStarts++;
          return realSpawn.call(this, runtime, name, spec, cwd, custody);
        };
        const failedWake = await mgr.wake("fail-start-seat");
        const afterRecord = readSeatRecord(staticWs, staticSpace, "fail-start-seat");
        const peerAsleep = await until(() => previousPresence && peerA!.getRoster().find((p) =>
          p.card.name === "fail-start-seat" && p.status === "asleep" && p.ts > previousPresence.ts), 10_000);
        const expected = "fail-start-seat's wake did not start; fail-start-seat is still asleep: smoke: runtime could not be loaded for this wake";
        check("Cell 22c: a wake that fails before the spawn is invoked says so in one line, leaves the seat asleep, and starts no process",
          failedWake?.ok === false &&
          failedWake.code === "DEPENDENCY_UNAVAILABLE" &&
          failedWake.outcome === "not-executed" &&
          failedWake.error === expected &&
          afterRecord?.state === "asleep" &&
          peerAsleep !== undefined &&
          sleepingHandle.status() === "exited" &&
          !mgr["agents"].has("fail-start-seat") &&
          wakeStarts === 0,
          { failedWake, state: afterRecord?.state, peer: peerAsleep?.status, wakeStarts });
        failWakeLoads = false;
        const retryWake = await mgr.wake("fail-start-seat");
        check("Cell 22d: a second wake succeeds after a failure proved to be before the spawn",
          retryWake?.ok === true &&
          mgr["agents"].get("fail-start-seat")?.handle.status() === "running" &&
          readSeatRecord(staticWs, staticSpace, "fail-start-seat")?.state === "live" &&
          wakeStarts === 1,
          { retryWake, record: readSeatRecord(staticWs, staticSpace, "fail-start-seat") });
        const sleptAgain = await mgr.sleep("fail-start-seat");
        failWakeLoads = true;
        const beforeStop = await mgr.wake("fail-start-seat");
        const stopped = await mgr["opStop"]({ name: "fail-start-seat" }, "operator", true);
        check("Cell 22e: stop succeeds directly after a proved pre-spawn failure",
          sleptAgain?.ok === true && beforeStop?.outcome === "not-executed" && wakeStarts === 1 &&
          stopped?.ok === true && !mgr["agents"].has("fail-start-seat") &&
          readSeatRecord(staticWs, staticSpace, "fail-start-seat") === undefined,
          { sleptAgain, beforeStop, stopped, wakeStarts });
      } finally {
        mgr["loadSeatRuntime"] = realLoad;
        mgr["spawnCustodied"] = realSpawn;
      }
    }

    {
      const spawned = await mgr.startAgent({ name: "ambiguous-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
      check("Cell 22f: ambiguous-seat spawns for the start that may have a child", spawned.ok, spawned);
      await until(() => peerA!.getRoster().find((p) => p.card.name === "ambiguous-seat" && p.status === "idle"), 20_000);
      const slept = await mgr.sleep("ambiguous-seat");
      check("Cell 22g: ambiguous-seat sleeps", slept?.ok === true, slept);
      const realSpawn = mgr["spawnCustodied"];
      let wakeStarts = 0;
      const hidden: AgentHandle[] = [];
      const causePrefix = "smoke: the start call lost the handle ";
      const boundedCause = `${causePrefix}${"x".repeat(300 - causePrefix.length)}…`;
      try {
        mgr["spawnCustodied"] = async function (runtime, name, spec, cwd, custody) {
          if (name === "ambiguous-seat") {
            // Lose the first handle from the Manager's perspective; keep it only for cleanup.
            if (++wakeStarts === 1) hidden.push(await realSpawn.call(this, runtime, name, spec, cwd, custody));
            throw new Error(`smoke: the start call\nlost the handle ${"x".repeat(350)}`);
          }
          return realSpawn.call(this, runtime, name, spec, cwd, custody);
        };
        const ambiguous = await mgr.wake("ambiguous-seat");
        const held = readSeatRecord(staticWs, staticSpace, "ambiguous-seat");
        check("Cell 22h: an ordinary error from the start call stays OPERATION_UNKNOWN and does not move the seat to asleep",
          ambiguous?.ok === false &&
          ambiguous.code === "OPERATION_UNKNOWN" &&
          ambiguous.error === `could not confirm ambiguous-seat's wake process did not start; custody was kept (${boundedCause})` &&
          wakeStarts === 1 &&
          hidden[0]?.status() === "running" &&
          held?.state === "waking" &&
          !mgr["agents"].has("ambiguous-seat"),
          { ambiguous, state: held?.state, wakeStarts, hiddenStatus: hidden[0]?.status() });
        const second = await mgr.wake("ambiguous-seat");
        const stop = await mgr["opStop"]({ name: "ambiguous-seat" }, "operator", true);
        check("Cell 22i: wake and stop refuse after an ambiguous start and do not attempt a second process",
          second?.ok === false &&
          second.code === "OPERATION_UNKNOWN" &&
          second.error === heldBy("ambiguous-seat", hidden[0]?.pid) &&
          stop?.ok === false && stop.code === "OPERATION_UNKNOWN" &&
          wakeStarts === 1 &&
          readSeatRecord(staticWs, staticSpace, "ambiguous-seat")?.state === "waking",
          { second, stop, wakeStarts, state: readSeatRecord(staticWs, staticSpace, "ambiguous-seat")?.state });
      } finally {
        mgr["spawnCustodied"] = realSpawn;
        for (const handle of hidden) {
          handle.stop({ graceful: false });
          await mgr["awaitHandleExit"](handle);
        }
        // The fixture retained the hidden handle, so it can prove exit after both hold checks.
        const entry = mgr["sleepComponent"].asleep.get("ambiguous-seat");
        if (entry?.record.state === "waking" && hidden.length > 0) mgr["sleepComponent"]["markAsleep"](entry);
        const retired = await mgr["opStop"]({ name: "ambiguous-seat" }, "operator", true);
        assert.ok(retired.ok, JSON.stringify(retired));
      }
    }

    await checkPostStartWakeFault(mgr, peerA, staticWs, staticSpace, false);
    await checkPostStartWakeFault(mgr, peerA, staticWs, staticSpace, true);
    const clearFaultBoot = await checkWakeRefusals(mgr, peerA, staticWs, staticSpace, sandboxHome);

    await checkWakeRefusalDiagnostics(mgr, staticWs, staticSpace, (hook) => { onEviction = hook; });
    checkWindowsPtyPreparation();
    await checkWindowsPtyWakeRefusal(mgr, peerA, staticWs);

    // --- Cell 5 & Cell 20: Sleep, stop Manager (and expire static seat credential for expired-cred-seat), restart Manager, wake both ---
    await checkRefusedWakeDoesNotRetry(mgr, peerA, staticWs, sandboxHome);
    await checkRefusedFreshWakeRetry(mgr, peerA, staticWs, staticSpace, sandboxHome);
    await checkFailedWakeReplies(mgr, peerA, staticWs);
    await checkWakeFaultAfterTurn(mgr, peerA, staticWs, staticSpace);
    await checkWakeAsleepRecordFault(mgr, peerA, staticWs, staticSpace);
    const scanSession = await prepareWakeFaultSleeper(mgr, peerA, staticWs, "wake-session-scan", true);
    assert.ok(findPiSessionFile(sandboxHome, scanSession));
    const initialScanSession = await prepareWakeFaultSleeper(mgr, peerA, staticWs, "wake-initial-session-scan", true);
    const refusedScanName = "wake-refusal-session-scan";
    const refusedScanSession = await prepareWakeFaultSleeper(mgr, peerA, staticWs, refusedScanName, true);
    const earlyName = "wake-before-keeper";
    await prepareWakeFaultSleeper(mgr, peerA, staticWs, earlyName, true);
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
    check("Cell 20aa: sleep preserves the static Manager instance-route flag before renewal",
      expRecord?.agent.launch.staticManagerInstanceRoutes === true, expRecord?.agent.launch);
    if (expRecord?.agent.identity.mode === "static") {
      const credPath = expRecord.agent.identity.credential.path;
      const secrets = workspaceSecretStore(staticWs);
      const { materializeSecretToFile } = await import("@cotal-ai/workspace");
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

    await mgr.shutdown(false);
    mgr = undefined;
    await wait(2_200); // ensure the 1-second static credential is expired before Manager restarts

    mgr = new FixtureManager({ space: staticSpace, servers: staticBroker.servers, runtime: "pty", workspaceRoot: staticWs });
    await checkWakeBeforeKeeper(mgr, peerA, staticWs, staticSpace, earlyName);
    await checkFailedCustodyClearAfterBoot(mgr, staticWs, staticSpace, clearFaultBoot);
    await checkWakeSessionScanFault(mgr, sandboxHome);
    await checkInitialWakeSessionScanFault(mgr, staticWs, staticSpace, sandboxHome, initialScanSession);
    await checkRefusedWakeSkipsSessionScan(mgr, staticWs, staticSpace, sandboxHome, refusedScanName, refusedScanSession);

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
    const renewedRecord = readSeatRecord(staticWs, staticSpace, "expired-cred-seat");
    const renewedRows = renewedRecord?.agent.identity.mode === "static"
      ? credsClaims(readFileSync(renewedRecord.agent.identity.credential.path, "utf8")).nats?.pub?.allow ?? []
      : [];
    check("Cell 20b: expired-cred-seat carries the preserved flag through wake into real renewal before broker probe",
      expRecord?.agent.launch.staticManagerInstanceRoutes === true && wakeExpiredStatic?.ok === true && renewedRecord?.agent.launch.staticManagerInstanceRoutes === true &&
        renewedRows.some((row) => row.includes(`.ep.v1.inst.manager.${(mgr as unknown as { managerInstanceId: string }).managerInstanceId}.turn-pending.self.`)),
      { wakeExpiredStatic, launch: renewedRecord?.agent.launch, renewedRows });

    const crashSpawn = await mgr.startAgent({ name: "crash-seat", agent: "pi", model: "mock/gpt-6.2-sol", events: false });
    assert.equal(crashSpawn.ok, true, JSON.stringify(crashSpawn));
    assert.equal((await mgr.sleep("crash-seat")).ok, true);
    await mgr.shutdown(false);
    mgr = undefined;
    const crashCustodyRoot = mkdtempSync(join(tmpdir(), "crash-"));
    const crashCustody = new CustodialPtyRuntime(crashCustodyRoot);
    const cleanEnv = { ...process.env };
    for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];
    const crashHost = spawnProcess(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), staticWs, staticSpace, staticBroker.servers, crashCustodyRoot], {
      env: { ...cleanEnv, COTAL_HOME: sandboxCotalHome, COTAL_SLEEP_SMOKE_CRASH_HOST: "1" }, stdio: ["ignore", "ignore", "inherit", "ipc"],
    });
    const crashExit = new Promise((resolveExit) => crashHost.once("exit", resolveExit));
    let crashEvent: CrashEvent | undefined;
    crashHost.on("message", (value) => { crashEvent = value as CrashEvent; });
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
    mgr = new FixtureManager({ space: staticSpace, servers: staticBroker.servers, runtime: "pty", workspaceRoot: staticWs });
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
    const removed = await mgr["opStop"]({ name: "crash-seat" }, "operator", true);
    check("and stop removes that agent once its process has been ended", removed.ok && !mgr["sleepComponent"].asleep.has("crash-seat"), removed);
    const last = mgr;
    await checkTurnEndedBeforeSleep(last, peerA, staticWs, staticSpace, staticBroker.servers, staticAuth,
      () => checkFenceAtShutdown(last, peerA!, staticWs, (hook) => { onEviction = hook; }));
    mgr = undefined;
    await checkCrashDuringSleep(staticWs, staticSpace, staticBroker.servers, sandboxCotalHome, staticAuth);
    await checkCrashBeforeWakeStart(staticWs, staticSpace, staticBroker.servers, sandboxCotalHome);
  } finally {
    await provEp?.stop().catch(() => {});
    await peerA?.stop().catch(() => {});
    await peerB?.stop().catch(() => {});
    await mgr?.shutdown(true);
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
    let openMgr: FixtureManager | undefined;
    try {
      await until(() => isReachable(openServers), 10_000);
      await setupSpaceStreams({ space: openSpace, servers: openServers });
      openMgr = new FixtureManager({ space: openSpace, servers: openServers, runtime: "pty", workspaceRoot: openWs });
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
      await openMgr?.shutdown(true);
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
    for (const alias of ["user_short", "user_unknown_exp", "user_wakeby", "user_regrant", "user_lifecycle"]) {
      writePersona(userRoot, alias, alias === "user_lifecycle" ? "capabilities: [artifacts]\n" : "");
    }

    const ownerSecret = (await authPkg.loadOwnerSecret(acc.store, acc.space))!;
    const owner = authPkg.deriveOwnerForIdpSubject(ownerSecret, origin, "owner");
    authPkg.grantActor(acc.stateDir, { owner, actor: "cli", lifecycleUid: mintLifecycleUid(), scope: ["supervise"], allowSubscribe: ["general"], allowPublish: ["general"] });
    authPkg.grantActor(acc.stateDir, { owner, actor: "launcher", lifecycleUid: mintLifecycleUid(), scope: ["spawn", "artifacts"], allowSubscribe: ["general"], allowPublish: ["general"] });
    const idpToken = await signIdp("owner");
    const otherOwner = authPkg.deriveOwnerForIdpSubject(ownerSecret, origin, "other");
    const otherUid = mintLifecycleUid();
    authPkg.grantActor(acc.stateDir, { owner: otherOwner, actor: "launcher", lifecycleUid: otherUid, scope: [], allowSubscribe: [], allowPublish: [] });
    const otherToken = await signIdp("other");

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
      ctlMgr = await nativeRemoteManager({ space: acc.space, servers: fx.servers, root: controlRoot, exchangeUrl: authService.publicUrl!, execution: "none", call: controlCall, ManagerClass: FixtureManager });
      const maxDurationMs = 7 * 24 * 60 * 60_000;
      class CappedSleepManager extends FixtureManager {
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

      const baseValidateRetained = userMgr.remote.validateRetainedAgent;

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

      const lifecycleUid = await spawnUserSeat("user_lifecycle");
      await setRootCredentialExp("user_lifecycle", lifecycleUid, Date.now() + 72 * 60 * 60_000);
      const lifecycleTarget = { mode: "owner" as const, owner, actor: "user_lifecycle", lifecycleUid };
      const deniedView = await fetch(`${authService.publicUrl}/exchange`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ idpToken: otherToken, actor: "launcher", view: "manager-caller", managerInstanceId: userMgr.state.instanceId }),
      });
      const deniedBody = await deniedView.json() as { token?: string };
      check("another owner cannot obtain the view for these commands", !deniedView.ok && deniedBody.token === undefined);
      const foreign = { owner: otherOwner, actor: "launcher", uid: otherUid };
      const foreignCreds = await mintCreds(acc.auth, newIdentity(), "manager-caller", {
        principal: { owner: foreign.owner, actor: foreign.actor }, lifecycleUid: foreign.uid,
        managerInstanceId: userMgr.state.instanceId, capabilities: ["admin"],
      });
      const foreignNc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds: foreignCreds, tls: false }) });
      try {
        const foreignService = await resolveService(foreignNc, acc.space, MANAGER_ENDPOINT, foreign, { instanceId: userMgr.state.instanceId, commands: ["sleep", "wake"] });
        for (const command of ["sleep", "wake"] as const) {
          const { reply } = await invokeCommand(foreignNc, acc.space, foreignService, command, {}, {
            target: { ...lifecycleTarget, mode: "any" }, deadlineMs: 15_000,
          });
          check(`${command} checks the other owner's current authority`, !reply.ok && reply.error?.code === "permission-denied", reply);
        }
        assert.equal(userMgr.manager["agents"].get("user_lifecycle")?.handle.status(), "running");
      } finally { await foreignNc.close(); }
      const slept = await invokeCommand(callerNc, acc.space, svc, "sleep", {}, { target: lifecycleTarget, deadlineMs: 45_000 });
      const sleepReceipt = slept.reply.data as { lifecycleUid?: string; wakeBy?: number } | undefined;
      const retainedSession = userMgr.manager["sleepComponent"].asleep.get("user_lifecycle")?.record.sleep.sessionId;
      check("the owner sleeps the exact lifecycle with a deadline", slept.reply.ok && sleepReceipt?.lifecycleUid === lifecycleUid &&
        typeof sleepReceipt.wakeBy === "number" && !Object.hasOwn(sleepReceipt, "sessionId"), slept.reply);
      assert.ok(retainedSession);
      userMgr.remote.validateRetainedAgent = async () => { throw new Error(`cannot reopen ${retainedSession}`); };
      try {
        const { reply } = await invokeCommand(callerNc, acc.space, svc, "wake", {}, { target: lifecycleTarget, deadlineMs: 15_000 });
        check("a wake refusal preserves its outcome and withholds the conversation ID",
          !reply.ok && reply.error?.code === "unavailable" && reply.error.outcome === "not-executed" &&
          reply.error.message.includes("cannot reopen the recorded conversation") && !JSON.stringify(reply).includes(retainedSession), reply);
      } finally { userMgr.remote.validateRetainedAgent = baseValidateRetained; }
      const currentGrant = authPkg.findManagedActor(acc.stateDir, owner, "user_lifecycle");
      assert.ok(currentGrant && currentGrant.scope.includes("artifacts"));
      authPkg.narrowAttestedManagedChild(acc.stateDir, lifecycleTarget, currentGrant, { scope: [] });
      const woke = await invokeCommand(callerNc, acc.space, svc, "wake", {}, { target: lifecycleTarget, deadlineMs: 45_000 });
      const wakeReceipt = woke.reply.data as { lifecycleUid?: string; conversation?: string } | undefined;
      check("the owner wakes the same lifecycle into a fresh conversation when Pi never saved one", woke.reply.ok && wakeReceipt?.lifecycleUid === lifecycleUid &&
        wakeReceipt.conversation === "fresh" && !Object.hasOwn(wakeReceipt, "sessionId") &&
        userMgr.manager["agents"].get("user_lifecycle")?.launch.sessionId !== retainedSession, woke.reply);
      check("wake does not restore a capability removed while the agent slept",
        isDeepStrictEqual(userMgr.manager["agents"].get("user_lifecycle")?.launch.capabilities, []), woke.reply);

      const { createServer: createNetServer } = await import("node:net");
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
      try {
        for (const oldParser of [true, false]) {
          let requests = 0;
          userMgr.remote.validateRetainedAgent = async ({ includeRootExpiresAt, ...input }) => {
            assert.equal(includeRootExpiresAt, true);
            requests++;
            if (oldParser) throw new Error('manager retained-agent validation request carries unknown field "includeRootExpiresAt"');
            return baseValidateRetained(input);
          };
          const { reply } = await invokeCommand(callerNc, acc.space, svc, "sleep", {}, { target: { ...lifecycleTarget, actor: "user_unknown_exp", lifecycleUid: unknownUid }, deadlineMs: 15_000 });
          check("unknown expiry refuses sleep before touching the agent",
            requests === 1 && !reply.ok && reply.error?.code === "unavailable" && reply.error.outcome === "not-executed" &&
            reply.error.message.includes("this Manager cannot tell when user_unknown_exp's credential expires, so it cannot sleep it safely; update the auth service") &&
            quiesceAttempts === 0 && pauseAttempts === 0 && stopAttempts === 0 && unknownManaged.handle.status() === "running", reply);
        }
        const { reply } = await invokeCommand(callerNc, acc.space, svc, "sleep", { now: true }, { target: { ...lifecycleTarget, actor: "user_unknown_exp", lifecycleUid: unknownUid }, deadlineMs: 15_000 });
        check("unknown expiry refuses forced sleep before touching the agent",
          !reply.ok && reply.error?.code === "unavailable" && reply.error.outcome === "not-executed" &&
          /try again, or remove/.test(reply.error.message) && quiesceAttempts === 0 && stopAttempts === 0 && unknownManaged.handle.status() === "running", reply);
      } finally {
        userMgr.remote.validateRetainedAgent = baseValidateRetained;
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
      const shortStop = await invokeCommand(callerNc, acc.space, svc, "sleep", { now: true }, {
        target: { ...lifecycleTarget, actor: "user_short", lifecycleUid: shortUid }, deadlineMs: 15_000,
      });
      check("a near-expiry root refuses forced sleep and keeps the agent running",
        !shortStop.reply.ok && shortStop.reply.error?.code === "failed-precondition" && shortStop.reply.error.outcome === "not-executed" &&
        /try again or remove/.test(shortStop.reply.error.message) && userMgr.manager["agents"].get("user_short")?.handle.status() === "running", shortStop.reply);
      const localRootCheck = authPkg.cotalAuthProvider.validateRetainedAgent;
      const localReplies: ControlReply[] = [];
      let localReads = 0;
      const localAgent = userMgr.manager["agents"].get("user_short")!;
      const { checkUserSleepExpiry } = await import("../src/presence-keeper.js");
      try {
        // The local provider branch uses the same managed seat and lifecycle; vary only expiry evidence.
        const baseValidation = userMgr.remote.validateRetainedAgent;
        const expiryValues = [undefined, Date.now() + 64 * 60_000, Date.now() + 48 * 60 * 60_000];
        for (const rootExpiresAt of expiryValues) {
          authPkg.cotalAuthProvider.validateRetainedAgent = async (input) => {
            assert.equal(input.includeRootExpiry, true);
            assert.equal(input.managerInstanceId, userMgr!.manager["managerInstanceId"]);
            localReads++;
            const validated = await baseValidation({ owner: input.owner, actor: input.actor, lifecycleUid: localAgent.lifecycleUid,
              actorToken: input.actorToken, sentinelCreds: input.sentinelCreds });
            return { ...validated, rootExpiresAt };
          };
          const result = await checkUserSleepExpiry(userMgr.manager as unknown as Parameters<typeof checkUserSleepExpiry>[0], { ...userMgr.manager["config"], remoteAuthority: undefined }, localAgent);
          localReplies.push(result.ok ? { ok: true, data: result.wakeBy } : result.reply);
        }
        check("local authority distinguishes missing, near and usable expiry before a forced stop",
          localReads === 3 && localReplies[0]?.code === "DEPENDENCY_UNAVAILABLE" && localReplies[1]?.code === "LIFECYCLE_BLOCKED" &&
          localReplies[2]?.ok && localReplies[2].data === expiryValues[2]! - 3_600_000 && localAgent.handle.status() === "running", localReplies);
      } finally {
        authPkg.cotalAuthProvider.validateRetainedAgent = localRootCheck;
      }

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

      const retainedAuthority = userMgr.remote.validateRetainedAgent;
      const unavailable = "smoke: retained authority temporarily unavailable";
      userMgr.remote.validateRetainedAgent = async (input) => {
        if (input.actor === "user_wakeby") throw new Error(unavailable);
        return retainedAuthority(input);
      };
      try {
        const reply = await userMgr.manager.wake("user_wakeby", {
          caller: principalKey(owner, "launcher").key,
          admin: false,
          epCaller: { owner, actor: "launcher", uid: epCaller.uid },
        });
        check("Cell 33b: unavailable user authority leaves the seat asleep",
          !reply.ok && reply.code === "DEPENDENCY_UNAVAILABLE" && reply.outcome === "not-executed" &&
          reply.error === wakeRefusalSays("user_wakeby", `retained user principal ${owner}.user_wakeby could not be reused: ${unavailable}`) &&
          readSeatRecord(userRoot, acc.space, "user_wakeby")?.state === "asleep" && !userMgr.manager["agents"].has("user_wakeby"), reply);
      } finally {
        userMgr.remote.validateRetainedAgent = retainedAuthority;
      }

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
        String(pastWakeBy.error).includes("user_wakeby is past its wake deadline at") &&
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

      await setRootCredentialExp("user_short", shortUid, Date.now() + 2 * maxDurationMs);
      const forcedAt = Date.now();
      const forced = await invokeCommand(callerNc, acc.space, svc, "sleep", { now: true }, {
        target: { ...lifecycleTarget, actor: "user_short", lifecycleUid: shortUid }, deadlineMs: 30_000,
      });
      const forcedData = forced.reply.data as { wakeBy?: number } | undefined;
      const stopped = userMgr.manager["sleepComponent"].asleepEntry("user_short");
      check("forced sleep records the capped verified deadline and the requested stop",
        forced.reply.ok && (forcedData?.wakeBy ?? 0) >= forcedAt + maxDurationMs && stopped?.record.stopped?.reason === "requested", forced.reply);
      assert.ok(stopped);
      const checkedAuthority = userMgr.remote.validateRetainedAgent;
      let wakeAuthorityReads = 0;
      userMgr.remote.validateRetainedAgent = async (input) => { wakeAuthorityReads++; return checkedAuthority(input); };
      try {
        stopped.record.sleep.wakeBy = Date.now() - 1;
        const { reply } = await invokeCommand(callerNc, acc.space, svc, "wake", {}, {
          target: { ...lifecycleTarget, actor: "user_short", lifecycleUid: shortUid }, deadlineMs: 15_000,
        });
        check("a stopped agent's elapsed cap refuses wake before reading its still-good authority",
          !reply.ok && reply.error?.code === "failed-precondition" && reply.error.outcome === "not-executed" &&
          /past its wake deadline/.test(reply.error.message) && wakeAuthorityReads === 0 && !userMgr.manager["agents"].has("user_short"), reply);
      } finally { userMgr.remote.validateRetainedAgent = checkedAuthority; }

      // The host evicts for a registered Manager only, so a retired registration refuses the keeper's fence.
      const gateKey = epgateKey(MANAGER_ENDPOINT, userMgr.state.instanceId);
      const withGate = async (work: (authKv: KV) => Promise<unknown>) => {
        const creds = await mintCreds(acc.auth, newIdentity(), "endpoint-serve-executor", {
          endpointServeExecutor: { endpoint: MANAGER_ENDPOINT, instanceId: userMgr!.state.instanceId },
        });
        const nc = await connect({ servers: fx.servers, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
        try { await work(await new Kvm(nc).open(epAuthBucket(acc.space))); } finally { await nc.close(); }
      };
      let liveGate: Uint8Array | undefined;
      try {
        await withGate(async (authKv) => {
          const entry = await authKv.get(gateKey);
          assert.ok(entry);
          liveGate = entry.value;
          await authKv.put(gateKey, new TextEncoder().encode(JSON.stringify({ ...parseEndpointGate(entry.value, gateKey), state: "retired", op: { opId: mintLifecycleUid(), kind: "retirement" } })));
        });
        const unregisteredStop = await userMgr.manager["opStop"]({ name: "user_regrant" }, "operator", true);
        check("Cell 38e: a stop refused because the Manager has no live registration names that, and no gate",
          !unregisteredStop.ok && unregisteredStop.error === 'could not verify presence-keeper eviction for "user_regrant" (authority refused ' +
            `manager-service-maintenance: manager maintenance found no live registration for instance ${userMgr.state.instanceId}); "user_regrant" remains held until a retry completes`,
          unregisteredStop);
      } finally {
        if (liveGate) await withGate((authKv) => authKv.put(gateKey, liveGate!));
      }

      // Re-grant user_regrant at a fresh lifecycleUid while it sleeps. A hosted enrollment carries an
      // immutable delegation that the ledger never overwrites, so the old grant is revoked first and a new
      // one written, as an operator's revoke and grant would.
      const prevManagedRow = authPkg.findManagedActor(acc.stateDir, owner, "user_regrant")!;
      assert.ok(authPkg.revokeManagedActor(acc.stateDir, owner, "user_regrant"), "revoke user_regrant's grant before re-granting it");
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
      await (userMgr?.manager as FixtureManager | undefined)?.shutdown(true);
      await (ctlMgr?.manager as FixtureManager | undefined)?.shutdown(true);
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

const EXPECTED_SHUTDOWNS = 10; // Cell 27 shares the existing static Manager restart.
check("Fixture shutdown: every Manager stopped and all tracked children exited",
  shutdownsChecked === EXPECTED_SHUTDOWNS && shutdownErrors.length === 0,
  { shutdownsChecked, expected: EXPECTED_SHUTDOWNS, errors: shutdownErrors.map(String) });

// 55 baseline + 10 refusals/ambiguity (22) + 12 launch refusals (23–26) + 8 clear-failure checks (27)
// + 4 handle faults (28) + 8 wake faults (29) + 4 mixed artifact checks (30–31)
// + 14 refusal diagnostics, preparation and keeper-fence checks (32–37) + 6 keeper-fence wordings (38) + 1 shutdown.
// The Manager's built-in runtime does not reserve custody on a wake; the custodial runtime, which does, is built only for adopting and reaping legacy custody and for these fixtures; an installed runtime provider that reserves is not covered here.
// Reserve failures and rewrapped cause objects are omitted.
// Connectors emit ordinary string artifact paths; normalization and non-string entries are left out.
const EXPECTED_CHECKS = 216;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE — ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`sleep-wake.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
