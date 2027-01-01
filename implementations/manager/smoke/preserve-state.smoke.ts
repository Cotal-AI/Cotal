import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  DEV_OWNER,
  createSpaceAuth,
  discardLaunchArtifacts,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  principalKey,
  registry,
  type AgentHandle,
  type AttachSession,
  type AuthProvider,
  type Connector,
  type LaunchOpts,
  type LaunchSpec,
  type RuntimeReference,
  type SpaceAuth,
} from "@cotal-ai/core";
import { codexConnector } from "@cotal-ai/connector-codex";
import { startControlServer, type MeshAgent } from "@cotal-ai/connector-core";
import { readRunEnding } from "@cotal-ai/seat";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { advanceSeatWriterGeneration, agentCredsDir, agentLifecycleSecretFilePaths, canonicalLocalProcessPath, canonicalRoot, inspectManagerMaxAgents, loadSeatWriterGeneration, maintenanceResumeVersion, MANAGER_MAX_AGENTS_RECORD, OFFICIAL_CONNECTORS, readSeatCheckpoint, seatCheckpointDir, setFullAccess } from "@cotal-ai/workspace";
import { changeSeatSkills, prepareSeatSkills, seatSkillsDir } from "@cotal-ai/workspace";
// The two shipped entry points the cut and the resume call, so these checks run the operator's
// path rather than the gates underneath it. Implementations do not depend on each other, so this
// is a dev-only smoke import from source, the same way attach.smoke.ts reads the CLI's ws client.
import { captureSeatCheckpoint } from "../../cli/src/lib/seat-capture.js";
import { admitSeatCheckpoints } from "../../cli/src/lib/seat-admission.js";
import { restoreSeatCheckpoints } from "../../cli/src/lib/seat-restore.js";
import { admitAndRestoreSeatCheckpoints } from "../../cli/src/lib/seat-resume.js";
import { resolveUpMaxAgents } from "../../cli/src/commands/up-args.js";
import { Manager, type ManagerResumeIdentity, type ManagerResumeAgent, type ManagerResumeInventory } from "../src/manager.js";
import { MAX_RESUME_CONTROL_BYTES, parseResumeControlArgs, readReleasedSeatReference, seatRecordPath, writeSeatRecord } from "../src/resume.js";
import { beginSeatEnding, bindSeatEnding, matchingSeatEnding } from "../src/seat-ending.js";

let failures = 0;
function check(label: string, condition: boolean, extra?: unknown): void {
  if (!condition) failures++;
  if (condition) { console.log(`ok - ${label}`); return; }
  let detail: string;
  try { detail = typeof extra === "string" ? extra : extra instanceof Error ? `${extra.name}: ${extra.message}` : JSON.stringify(extra ?? ""); }
  catch { detail = String(extra); }
  console.log(`not ok - ${label}: ${detail}`);
}

interface FakeHandle extends AgentHandle {
  stops: number;
  releases: number;
}

function fakeHandle(name: string, opts: { throwOnStop?: boolean } = {}): FakeHandle {
  let state: "running" | "exited" = "running";
  const exits = new Set<() => void>();
  const session: AttachSession = {
    cols: 80,
    rows: 24,
    backlog: () => Buffer.alloc(0),
    onData: () => () => {},
    onExit: (fn) => { exits.add(fn); return () => exits.delete(fn); },
    write: () => {},
    resize: () => {},
  };
  const handle: FakeHandle = {
    name,
    kind: "fake",
    stops: 0,
    releases: 0,
    status: () => state,
    stop: () => {
      handle.stops++;
      if (opts.throwOnStop) throw new Error("simulated stop failure");
      state = "exited";
      for (const fn of exits) fn();
    },
    waitForExit: () => state === "exited"
      ? Promise.resolve()
      : new Promise<void>((resolve) => {
          const done = (): void => { exits.delete(done); resolve(); };
          exits.add(done);
        }),
    release: () => { handle.releases++; },
    interrupt: () => {},
    attach: () => session,
  };
  return handle;
}

/** A handle whose stop leaves the child DYING: `waitForExit` stays pending until `finishExit`. A
 *  real pty exits on its own clock, so this is the only shape that separates an accepted stop from
 *  its exit proof — `fakeHandle` exits inside `stop()`, which hides that gap entirely. */
function lingeringHandle(name: string): AgentHandle & { finishExit(): void } {
  let state: "running" | "exited" = "running";
  let release = (): void => {};
  const exited = new Promise<void>((resolve) => { release = resolve; });
  return {
    name,
    kind: "fake",
    status: () => state,
    stop: () => {},
    waitForExit: () => exited,
    interrupt: () => {},
    attach: () => { throw new Error("lingering handle has no attach stream"); },
    finishExit: () => { state = "exited"; release(); },
  };
}

function silentExitHandle(name: string): AgentHandle & { exitSilently(): void } {
  let state: "running" | "exited" = "running";
  return {
    name,
    kind: "fake",
    status: () => state,
    stop: () => { state = "exited"; },
    waitForExit: async () => {},
    interrupt: () => {},
    attach: () => { throw new Error("external runtime has no attach stream"); },
    exitSilently: () => { state = "exited"; },
  };
}

const orphanEndingOnly = process.argv.includes("--cell=resume-orphan-ending");
if (orphanEndingOnly && process.platform !== "linux") skipSuite("resume orphan ending requires the isolated Linux fixture");
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const root = mkdtempSync(join(tmpdir(), "cotal-preserve-"));
const agentsDir = join(root, ".cotal", "agents");
const runDir = join(root, ".cotal", "run");
const runAgentsDir = join(runDir, "r1", "agents");
mkdirSync(agentsDir, { recursive: true });
mkdirSync(runAgentsDir, { recursive: true });
const personaPath = join(agentsDir, "worker.md");
const runPersonaPath = join(runAgentsDir, "worker.md");
writeFileSync(personaPath, "---\nname: worker\n---\nworker persona\n");
writeFileSync(runPersonaPath, "---\nname: worker\n---\nworker persona\n");
writeFileSync(join(runDir, "r1.json"), JSON.stringify({
  apiVersion: "cotal-launch/v1",
  space: "preserve-smoke",
  runId: "r1",
  agents: [{
    name: "worker",
    agent: "preserve-connector",
    subscribe: ["general"],
    allowSubscribe: ["general"],
    allowPublish: [],
    hash: "abc123",
  }],
}));
const digest = (path: string): string => createHash("sha256").update(readFileSync(path)).digest("hex");
const inventoryOf = (...agents: ManagerResumeAgent[]): ManagerResumeInventory => ({
  version: "cotal-manager-resume/v2",
  space: "preserve-smoke",
  createdAt: new Date().toISOString(),
  agents,
});
/** A launch config file the seat's entry names, with the digest of the bytes it holds, so the checkpoint and the inventory record the same revision. */
const launchConfigOf = (folder: string): { configPath: string; configSha256: string } => {
  const configPath = join(folder, "seat-launch-config.md");
  writeFileSync(configPath, "seat launch config\n");
  return { configPath, configSha256: digest(configPath) };
};
/** The inventory a resume reads for one retained seat, complete enough for the shared parser. */
const retainedSeatInventory = (space: string, cwd: string, lifecycleUid: string, config: { configPath: string; configSha256: string }): ManagerResumeInventory => ({
  version: "cotal-manager-resume/v2",
  space,
  createdAt: new Date().toISOString(),
  agents: [{
    space,
    name: "seat",
    identity: { mode: "open", id: "seat_one", lifecycleUid },
    launch: { connector: "preserve-connector", runtime: "fake", cwd, source: { kind: "persona", ref: "worker", ...config }, allowSubscribe: [], events: false },
    dependencies: [],
    spawner: "local.manager",
    startedAt: new Date().toISOString(),
  }],
});

function managerWith(
  runtimeSpawn: (name: string, spec: LaunchSpec, cwd: string) => AgentHandle,
  opts: { resumeAttemptId?: string; resumeDurableCommitToken?: string; maxAgents?: number; maxAgentsWarning?: string } = {},
): Manager {
  const manager = new Manager({
    space: "preserve-smoke",
    runtime: "pty",
    workspaceRoot: root,
    preserveStopTimeoutMs: 50,
    resumeAttemptId: opts.resumeAttemptId,
    resumeDurableCommitToken: opts.resumeDurableCommitToken,
    maxAgents: opts.maxAgents,
    maxAgentsWarning: opts.maxAgentsWarning,
  });
  const agents = (manager as unknown as { agents: Map<string, { id: string; name: string; displayName?: string; userOwner?: string; lifecycleUid?: string }> }).agents;
  (manager as unknown as { runtime: unknown }).runtime = { kind: "fake", spawn: runtimeSpawn };
  (manager as unknown as { probeStaticCredential: () => Promise<{ ok: true }> }).probeStaticCredential = async () => ({ ok: true });
  (manager as unknown as { ep: unknown }).ep = {
    ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
    // The real endpoint publishes the incarnation's lifecycleUid in presence whenever it has one
    // (endpoint.ts publishPresence); the readiness lifecycle fence matches on it, so the fake roster
    // must carry it too or a resumed agent (which now recovers its uid) never reports STARTED.
    // A seat shows the display name its launch restored (COTAL_DISPLAY_NAME), as a real connector does.
    getRoster: () => [...agents.values()].map((a) => ({
      card: { id: a.userOwner ? a.id : principalKey(DEV_OWNER, a.id).key, name: a.displayName ?? a.name },
      lifecycleUid: a.lifecycleUid,
      status: "idle",
      ts: Date.now(),
    })),
    waitForPresenceSnapshot: async () => {},
    // The CHAT stream frontier this fake mesh has reached, for the preservation cut to record as
    // each retained seat's backfillFloor (issue #545).
    chatFrontier: async () => 4242,
    on: () => {},
    off: () => {},
    releaseManagerLease: async () => {},
    releaseDaemonRenewalLease: async () => {},
    stop: async () => {},
  };
  (manager as unknown as { attach: unknown }).attach = { stop: async () => {} };
  return manager;
}

type Reply = { ok: boolean; data?: unknown; error?: string };
// 1d: the manager `ctl` `handle` router is deleted; each op is a door-shared method the ep serve
// path calls. This test helper drives the SAME methods with the SAME framing the ep door uses:
//  - the resume/preservation FAMILY bypasses the admission fence (the ep door wraps them in
//    `adminGated`, not `serveGated`, so they run WHILE `resumeRequired` fences ordinary work);
//  - ordinary ops (`models`, `stop`) ride the shared `admitControl` fence (serveGated's core — the
//    drain gate preserveState waits on). The admin authority is now the ep credential boundary +
//    `adminGated` (proven in manager-split/manager-service-ops), not a tier arg here.
const control = async (manager: Manager, _tier: string, op: string, args: Record<string, unknown>): Promise<Reply> => {
  const m = manager as unknown as {
    opResumePreserved: (a: unknown) => Promise<Reply>;
    opCommitResume: (a: unknown) => Promise<Reply>;
    opFinalizeResume: (a: unknown) => Promise<Reply>;
    opPreservationCtl: (op: string, a: unknown) => Promise<Reply>;
    opModels: (a: Record<string, unknown>) => Promise<Reply>;
    opStop: (a: Record<string, unknown>, caller: string, admin: boolean) => Promise<Reply>;
    list: (filter?: string) => unknown[];
    psOwnerFilter: (caller: { owner: string; actor: string; uid: string }, admin: boolean) => Promise<string | undefined>;
    admitControl: (caller: string) => { refusal?: string; release?: () => void };
  };
  if (op === "resumePreserved") return m.opResumePreserved(args);
  if (op === "commitResume") return m.opCommitResume(args);
  if (op === "finalizeResume") return m.opFinalizeResume(args);
  if (op === "preparePreservation" || op === "commitPreservation" || op === "abortPreservation") return m.opPreservationCtl(op, args);
  // Ordinary op: run through the admission fence (the ep door's serveGated core).
  const admission = m.admitControl("local.operator");
  if (admission.refusal !== undefined) return { ok: false, error: admission.refusal };
  try {
    if (op === "models") return await m.opModels(args);
    if (op === "stop") return await m.opStop(args, "local.operator", true);
    if (op === "ps") return { ok: true, data: m.list(await m.psOwnerFilter({ owner: "local", actor: "operator", uid: mintLifecycleUid() }, true)) };
    return { ok: false, error: `unknown op: ${op}` };
  } finally {
    admission.release?.();
  }
};

// A deterministic valid incarnation uid ([a-z0-9]{26,32}) per agent, so preserved inventory carries
// the exact value a real ManagedAgent would (spawn mints it, resume recovers it) and the smoke can
// assert it threads inventory -> LaunchOpts unchanged.
const uidFor = (name: string): string => (name.replace(/[^a-z0-9]/g, "") + "z" + "0".repeat(26)).slice(0, 26);

function managed(name: string, id: string, handle: AgentHandle, source: "manifest" | "persona" = "manifest") {
  return {
    name,
    role: "worker",
    agent: "preserve-connector",
    id,
    lifecycleUid: uidFor(name),
    seed: "TOP-SECRET-SEED",
    spawner: "local.manager",
    startedAt: 1_700_000_000_000,
    handle,
    control: { path: "/tmp/control.sock", token: "TOP-SECRET-CONTROL" },
    launch: {
      source: source === "manifest"
        ? { kind: "manifest", runId: "r1", requested: "worker", hash: "abc123", configPath: runPersonaPath, configSha256: digest(runPersonaPath), manifestSha256: digest(join(runDir, "r1.json")) }
        : { kind: "persona", ref: "worker", configPath: personaPath, configSha256: digest(personaPath) },
      cwd: root,
      model: "test-model",
      subscribe: ["general"],
      allowSubscribe: ["general"],
      allowPublish: [],
      capabilities: ["spawn"],
    },
  };
}

// The connector callback below is what assigns this, and the checker cannot follow a call into
// a registered extension. A bare `x = undefined` reset therefore narrows the binding to
// `undefined` for the rest of the block and every later read reports on `never`, so the reset
// goes through a call, which leaves the declared type in place. Runtime behaviour is identical.
let capturedLaunch: LaunchOpts | undefined;
const resetCapturedLaunch = () => { capturedLaunch = undefined; };
const connector: Connector = {
  kind: "connector",
  name: "preserve-connector",
  staticManagerInstanceRoutes: true,
  supportsModes: true,
  fixedOptions: ["approval-policy", "sandbox"],
  buildLaunch: (opts) => {
    capturedLaunch = opts;
    return { command: "true", args: [], env: {} };
  },
};
registry.register(connector);

let retainedValidationCalls = 0;
let retainedGrantCalls = 0;
let afterRetainedValidation: (() => void) | undefined;
let lastRetainedInput: { actorToken?: string; sentinelCreds?: string } | undefined;
let retainedAuthority = {
  owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa",
  actor: "worker",
  // Must equal the user entry's inventory uid: the manager binds the two before any spawn.
  lifecycleUid: uidFor("userworker"),
  scope: [] as string[],
  allowSubscribe: ["general"],
  allowPublish: [] as string[],
  role: "worker",
  parent: undefined as string | undefined,
};
// The registry takes a whole AuthProvider; this stub implements only what the resume path calls.
// A cast AFTER the literal gives its members no contextual type, which is why the validator's
// parameter was implicitly `any`; annotating the subset types the callback from the contract, and
// the widening happens once, at the register call.
const preserveAuth: Pick<AuthProvider, "kind" | "name" | "agentBearerCommand" | "validateRetainedAgent" | "grantAgent"> = {
  kind: "auth-provider",
  name: "preserve-auth",
  agentBearerCommand: "agent-bearer",
  validateRetainedAgent: async (input) => {
    retainedValidationCalls++;
    lastRetainedInput = input;
    const result = { ...retainedAuthority };
    afterRetainedValidation?.();
    return result;
  },
  grantAgent: async () => {
    retainedGrantCalls++;
    throw new Error("grantAgent must not run during resume");
  },
};
registry.register(preserveAuth as unknown as AuthProvider);

async function retainedSeatWithEnding(name: string, space: string, instanceId: string, auth: SpaceAuth) {
  const identity = newIdentity(), lifecycleUid = mintLifecycleUid();
  const path = agentLifecycleSecretFilePaths(root, space, name, lifecycleUid).creds;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, await mintCreds(auth, identity, "agent", { lifecycleUid }), { mode: 0o600 });
  const base = retainedSeatInventory(space, root, lifecycleUid, { configPath: personaPath, configSha256: digest(personaPath) }).agents[0]!;
  const entry = {
    ...base, name, dependencies: [personaPath],
    identity: { mode: "static", id: identity.id, lifecycleUid, credential: { kind: "file", path, sha256: digest(path) } },
  } satisfies ManagerResumeAgent;
  writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, crashes: [], agent: entry });
  const target = beginSeatEnding(root, space, instanceId, lifecycleUid, false);
  assert.ok(target, `could not reserve ending for ${name}`);
  bindSeatEnding(target, root, space, name, lifecycleUid);
  const match = matchingSeatEnding(root, space, name, instanceId, lifecycleUid);
  assert.ok(match?.row.state === "running" && match.row.runId === target.runId && match.row.recordDigest);
  return { entry, target, digest: match.row.recordDigest };
}

async function checkResumeOrphanEnding(): Promise<void> {
  const space = "preserve-smoke", instanceId = mintLifecycleUid(), attemptId = "resume-orphan-ending";
  const auth = await createSpaceAuth(space);
  const first = await retainedSeatWithEnding("orphan_resume_first", space, instanceId, auth);
  const second = await retainedSeatWithEnding("orphan_resume_second", space, instanceId, auth);
  const snapshot = ({ target }: typeof first) => {
    const { runId, state, cause, recordDigest } = readRunEnding(target.path);
    return { runId, state, cause, recordDigest };
  };
  const reference = { kind: "fake", id: "orphan-resume-first" };
  const { id: actor, lifecycleUid } = first.entry.identity;
  const launches: string[] = [];
  let orphanLive = true;
  const reaps: Array<{ ref: RuntimeReference; first: ReturnType<typeof snapshot>; second: ReturnType<typeof snapshot>; launches: number }> = [];
  const manager = managerWith((name) => { launches.push(name); return fakeHandle(name); }, { resumeAttemptId: attemptId });
  manager["auth"] = auth;
  manager["managerInstanceId"] = instanceId;
  manager["readStaticReconcileSlot"] = async (alias) => alias === first.entry.name ? {
    alias, actor, lifecycleUid, owner: DEV_OWNER, phase: "active", ownerInstanceId: instanceId,
    managerInstance: "predecessor", credentialIds: [], runtime: reference,
  } : undefined;
  Object.assign(manager["runtime"], { reap: async (ref: RuntimeReference) => {
    reaps.push({ ref, first: snapshot(first), second: snapshot(second), launches: launches.length });
    orphanLive = false;
    return { outcome: "reaped", detail: "fixture orphan ended" };
  } });
  const ep = manager["ep"], managedRoster = ep.getRoster.bind(ep);
  ep.getRoster = () => orphanLive ? [{ card: { id: principalKey(DEV_OWNER, actor).key, name: first.entry.name, kind: "agent" },
    lifecycleUid, status: "idle", ts: Date.now() }, ...managedRoster()] : managedRoster();

  const resumed = await control(manager, "admin", "resumePreserved", { attemptId, inventory: inventoryOf(first.entry, second.entry) });
  const expected = [{ ref: reference, launches: 0,
    first: { runId: first.target.runId, state: "requested", cause: "orphan-resume-reap", recordDigest: first.digest },
    second: { runId: second.target.runId, state: "running", cause: undefined, recordDigest: second.digest },
  }];
  check("resume orphan reap records the first retained run and leaves the second running",
    isDeepStrictEqual(reaps, expected) && resumed.ok && launches.join() === [first.entry.name, second.entry.name].join(),
    { reaps, expected, launches, resumed });
}

if (orphanEndingOnly) {
  try { await checkResumeOrphanEnding(); }
  finally { rmSync(root, { recursive: true, force: true }); }
  emitSentinel({ passed: failures === 0 ? 1 : 0, failed: failures });
  process.exit(failures === 0 ? 0 : 1);
}

// Fence and drain: an accepted async control request completes before children stop, while later
// lifecycle work is rejected immediately. The exit watcher fires from stop() but must not clean up.
{
  let releaseModels!: () => void;
  const modelsGate = new Promise<void>((resolve) => { releaseModels = resolve; });
  const slowModelsCon: Connector = {
    kind: "connector",
    name: "preserve-slow-models",
    listModels: async () => { await modelsGate; return { models: [] }; },
    buildLaunch: () => ({ command: "true", args: [] }),
  };
  registry.register(slowModelsCon);
  const manager = managerWith((name) => fakeHandle(name));
  const handle = fakeHandle("worker");
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  const baseRetained = managed("worker", "open_principal_1", handle);
  const retained = { ...baseRetained, launch: { ...baseRetained.launch, staticManagerInstanceRoutes: true as const } };
  map.set("worker", retained);
  let deprovisions = 0;
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => { deprovisions++; };
  (manager as unknown as { watchExit: (a: unknown) => void }).watchExit(map.get("worker"));

  const accepted = control(manager, "admin", "models", { agent: "preserve-slow-models" });
  let persistenceStarted!: () => void;
  let releasePersistence!: () => void;
  const persisting = new Promise<void>((resolve) => { persistenceStarted = resolve; });
  const persisted = new Promise<void>((resolve) => { releasePersistence = resolve; });
  const preserving = manager.preserveState({
    attemptId: "fence",
    persistInventory: async () => { persistenceStarted(); await persisted; },
  });
  const rejected = await manager.startAgent({ name: "worker", agent: "preserve-connector" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  check("fence rejects lifecycle work after preservation begins", !rejected.ok && /takes no new requests/.test(rejected.error ?? ""), rejected.error);
  check("preservation waits for accepted in-flight work before stopping", handle.stops === 0, handle.stops);
  releaseModels();
  await accepted;
  await persisting;
  check("no child stops before the coordinator durably persists inventory", handle.stops === 0, handle.stops);
  releasePersistence();
  const result = await preserving;
  check("preservation completes after in-flight drain", result.ok && result.state === "preserved", result);
  check("preservation hard-stops the child", handle.stops === 1, handle.stops);
  check("preservation and its exit watcher never deprovision", deprovisions === 0, deprovisions);
  const json = JSON.stringify(result.inventory);
  check("a narrow inventory persists as v2 without writing agent IDs", JSON.parse(json).version === "cotal-manager-resume/v2" &&
    result.inventory.agents.length === 1 && result.inventory.agents.every((entry) => !Object.hasOwn(entry, "agentUid")));
  check("inventory records the exact same principal", result.inventory.agents[0]?.identity.mode === "open" && result.inventory.agents[0].identity.id === "open_principal_1", result.inventory.agents[0]);
  check("inventory records effective connector/runtime/cwd references", result.inventory.agents[0]?.launch.connector === "preserve-connector" && result.inventory.agents[0]?.launch.runtime === "fake" && result.inventory.agents[0]?.launch.cwd === root, result.inventory.agents[0]?.launch);
  check("inventory records the connector build's static Manager instance-route support",
    result.inventory.agents[0]?.launch.staticManagerInstanceRoutes === true, result.inventory.agents[0]?.launch);
  check("inventory preserves .cotal/run dependencies", result.inventory.agents[0]?.dependencies.includes(join(runDir, "r1.json")) === true && result.inventory.agents[0]?.dependencies.includes(runPersonaPath) === true, result.inventory.agents[0]?.dependencies);
  check("inventory excludes seed and control token values", !json.includes("TOP-SECRET-SEED") && !json.includes("TOP-SECRET-CONTROL"), json);
  check("inventory records the chat frontier as the seat's backfill floor", result.inventory.agents[0]?.backfillFloor === 4242, result.inventory.agents[0]?.backfillFloor);
  // A --config spawn now records the identity name as its persona ref (the path rides configPath),
  // the shape `parseResumeControlArgs` must accept at resume time.
  const configSeatInventory = inventoryOf({
    ...result.inventory.agents[0]!,
    launch: {
      ...result.inventory.agents[0]!.launch,
      source: { kind: "persona", ref: "worker", configPath: join(root, "outside-catalog.md"), configSha256: "a".repeat(64) },
    },
  });
  let configSeatAccepted = false;
  try {
    parseResumeControlArgs({ attemptId: "fence", inventory: configSeatInventory });
    configSeatAccepted = true;
  } catch { /* recorded below */ }
  check("accepts a --config seat's inventory: the persona ref is the identity name, the path rides configPath", configSeatAccepted);
  const pathRefInventory = inventoryOf({
    ...result.inventory.agents[0]!,
    launch: {
      ...result.inventory.agents[0]!.launch,
      source: { kind: "persona", ref: join(root, "outside-catalog.md"), configPath: join(root, "outside-catalog.md"), configSha256: "a".repeat(64) },
    },
  });
  let pathRefError: string | undefined;
  try { parseResumeControlArgs({ attemptId: "fence", inventory: pathRefInventory }); } catch (e) { pathRefError = (e as Error).message; }
  check("a path-shaped persona ref is refused by the resume schema", /must be a safe token/.test(pathRefError ?? ""), pathRefError);
  check("same preservation attempt is idempotent", (await manager.preparePreservation("fence")).state === "preserved");
  let refusedDifferent = false;
  try { await manager.preparePreservation("different"); } catch { refusedDifferent = true; }
  check("different preservation attempt is refused after fencing", refusedDifferent);
}

// An abandoned prepare can return to active only before commit starts.
{
  const manager = managerWith((name) => fakeHandle(name));
  (manager as unknown as { lifecycleInFlight: number }).lifecycleInFlight = 1;
  const preparing = manager.preparePreservation("abandon");
  let refusedPreparingAbort = false;
  try { manager.abortPreservation("abandon"); } catch (e) {
    refusedPreparingAbort = /still preparing or draining/.test((e as Error).message);
  }
  check("abort refuses while preparation is draining in-flight lifecycle work", refusedPreparingAbort);
  (manager as unknown as { releaseLifecycle: () => void }).releaseLifecycle();
  const prepared = await preparing;
  check("empty abandoned attempt prepares without stopping", prepared.ok && prepared.state === "prepared");
  const abandonedGeneration = (manager as unknown as { preservationGeneration: number }).preservationGeneration;
  manager.abortPreservation("abandon");
  const next = await manager.preparePreservation("replacement");
  check("pre-commit abort permits a new preservation attempt", next.ok && next.attemptId === "replacement");
  let staleRejected = false;
  try {
    await (manager as unknown as { runPreparation: (attemptId: string, generation: number) => Promise<unknown> })
      .runPreparation("abandon", abandonedGeneration);
  } catch (e) {
    staleRejected = /abandoned/.test((e as Error).message);
  }
  check("an abandoned generation cannot publish inventory into its replacement", staleRejected);
  manager.abortPreservation("replacement");
}

// #3241: the plan a caller receives shares nothing with the live seat. An in-process caller that
// edits the plan and then abandons the attempt leaves the seat's retained launch as it was, so the
// next cut records the seat as it runs.
{
  const manager = managerWith((name) => fakeHandle(name));
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  map.set("worker", managed("worker", "open_principal_alias", fakeHandle("worker"), "persona"));
  (map.get("worker") as { launch: Record<string, unknown> }).launch.endpoints = [{ endpoint: "com.example.orders", commands: ["list"] }];
  const first = await manager.preparePreservation("alias-1");
  const handed = first.inventory.agents[0]?.launch;
  check("the abandoned plan carries the seat", first.ok && handed !== undefined, first);
  if (handed) {
    for (const list of [handed.subscribe, handed.allowSubscribe, handed.allowPublish ?? [], handed.capabilities ?? []]) (list as string[]).push("ops");
    handed.endpoints?.[0]?.commands.push("refund");
    (handed.source as { configSha256: string }).configSha256 = "0".repeat(64);
  }
  manager.abortPreservation("alias-1");
  const next = await manager.preparePreservation("alias-2");
  const recorded = next.inventory.agents[0]?.launch;
  check("a caller's edit to an abandoned plan does not widen the seat's lists in the next cut",
    JSON.stringify([recorded?.subscribe, recorded?.allowSubscribe, recorded?.allowPublish, recorded?.capabilities]) === JSON.stringify([["general"], ["general"], [], ["spawn"]]),
    JSON.stringify(recorded));
  check("...nor its endpoint commands", JSON.stringify(recorded?.endpoints) === JSON.stringify([{ endpoint: "com.example.orders", commands: ["list"] }]), JSON.stringify(recorded?.endpoints));
  check("...nor change its launch source, so the next cut still records the seat",
    next.ok && next.failures.length === 0 && recorded?.source.configSha256 === digest(personaPath), JSON.stringify({ failures: next.failures, source: recorded?.source }));
  manager.abortPreservation("alias-2");
}

// An accepted pre-fence destructive stop includes its detached deprovision in the drain. The
// preserved inventory is taken only after that operation has fully completed.
{
  const manager = managerWith((name) => fakeHandle(name));
  const handle = fakeHandle("precut");
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  map.set("precut", managed("precut", "precut_id", handle, "persona"));
  let releaseDeprovision!: () => void;
  let deprovisionStarted!: () => void;
  const started = new Promise<void>((resolve) => { deprovisionStarted = resolve; });
  const blocked = new Promise<void>((resolve) => { releaseDeprovision = resolve; });
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => {
    deprovisionStarted();
    await blocked;
  };
  const stop = control(manager, "admin", "stop", { name: "precut", graceful: false });
  const preserving = manager.preserveState({ attemptId: "precut", persistInventory: async () => {} });
  await started;
  let settled = false;
  void preserving.then(() => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  check("preservation drains detached cleanup from accepted pre-fence work", !settled);
  releaseDeprovision();
  await stop;
  const result = await preserving;
  check("completed pre-fence stop is absent from resume inventory", result.ok && result.inventory.agents.length === 0, result.inventory.agents);
}

// Partial failure: every child is attempted, successful children are retained without cleanup, and
// the manager stays fenced in preserving state so a caller cannot publish a ready cut.
{
  const manager = managerWith((name) => fakeHandle(name));
  const good = fakeHandle("good");
  const bad = fakeHandle("bad", { throwOnStop: true });
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  map.set("good", managed("good", "open_good", good, "persona"));
  map.set("bad", managed("bad", "open_bad", bad, "persona"));
  let deprovisions = 0;
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => { deprovisions++; };
  const result = await manager.preserveState({ attemptId: "partial", persistInventory: async () => {} });
  check("partial stop reports failure and no preserved state", !result.ok && result.state === "preserving", result);
  check("partial stop attempts every child", good.stops === 1 && bad.stops === 1, `${good.stops}/${bad.stops}`);
  check("partial stop names the failed child", result.failures.length === 1 && result.failures[0]?.name === "bad", result.failures);
  check("partial stop retains the full pre-stop inventory", result.inventory.agents.length === 2, result.inventory.agents);
  check("partial stop performs no deprovision", deprovisions === 0, deprovisions);
  // Shutdown after the failed cut reports the refused hard stop once and does not wait for that
  // seat's exit: the stop never reached the child, so the wait could only time out and restate it.
  let shutdown: string | undefined;
  try { await manager.stop(); } catch (e) { shutdown = (e as Error).message; }
  check("shutdown after a partial cut reports a refused stop once, with no exit wait",
    shutdown === "manager preservation shutdown incomplete: bad: stop failed: simulated stop failure", shutdown);
}

// A runtime without an authoritative wait contract is never accepted as a completed cut, even if
// its synchronous status happens to change after stop.
{
  const manager = managerWith((name) => fakeHandle(name));
  const handle = fakeHandle("unverified");
  delete (handle as { waitForExit?: () => Promise<void> }).waitForExit;
  (manager as unknown as { agents: Map<string, unknown> }).agents.set(
    "unverified",
    managed("unverified", "unverified_id", handle, "persona"),
  );
  const result = await manager.preserveState({ attemptId: "unverified", persistInventory: async () => {} });
  check("runtime without waitForExit fails the cut closed", !result.ok && /cannot prove child exit/.test(result.failures[0]?.error ?? ""), result.failures);
}

// Recursive reap never frees a descendant until stop+wait proves it exited. If descendants remain
// running, preservation drains the reap, reports the failed proof, and inventories every live slot.
{
  const manager = managerWith((name) => fakeHandle(name));
  const stuck = (name: string): FakeHandle => {
    const handle = fakeHandle(name);
    handle.stop = () => { handle.stops++; };
    handle.waitForExit = () => new Promise<void>(() => {});
    return handle;
  };
  const child = stuck("reap-child");
  const grandchild = stuck("reap-grandchild");
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  const deadParent = principalKey(DEV_OWNER, "dead_parent").key;
  const childPrincipal = principalKey(DEV_OWNER, "reap_child").key;
  map.set("reap-child", { ...managed("reap-child", "reap_child", child, "persona"), spawner: deadParent });
  map.set("reap-grandchild", { ...managed("reap-grandchild", "reap_grandchild", grandchild, "persona"), spawner: childPrincipal });
  (manager as unknown as { reapChildrenOf: (id: string) => void }).reapChildrenOf(deadParent);
  check("recursive reap starts every descendant stop", child.stops === 1 && grandchild.stops === 1, `${child.stops}/${grandchild.stops}`);
  check("recursive reap retains slots while descendants may still live", map.has("reap-child") && map.has("reap-grandchild"), [...map.keys()]);
  const plan = await manager.preparePreservation("reap-live");
  check("preservation fails closed when recursive descendants cannot prove exit", !plan.ok && plan.failures.filter((f) => /accepted stop could not prove exit/.test(f.error)).length === 2, plan.failures);
  check("still-running recursive descendants remain in preservation inventory", plan.inventory.agents.map((a) => a.name).sort().join(",") === "reap-child,reap-grandchild", plan.inventory.agents);
}

// Same-principal open resume: a fresh active manager adopts the retained id exactly, without
// provisioning or name auto-numbering, and resolves manifest launch options from the retained run.
let openInventory: ManagerResumeAgent;
{
  openInventory = {
    space: "preserve-smoke",
    name: "worker",
    role: "worker",
    identity: { mode: "open", id: "open_principal_resume", lifecycleUid: uidFor("resume") },
    launch: {
      connector: "preserve-connector",
      runtime: "fake",
      cwd: root,
      source: { kind: "manifest", runId: "r1", requested: "worker", hash: "abc123", configPath: runPersonaPath, configSha256: digest(runPersonaPath), manifestSha256: digest(join(runDir, "r1.json")) },
      // Required by ManagerResumeAgent and omitted here, so the resume read `undefined` and treated
      // this run as event-less. `false` is that same behaviour, stated.
      events: false,
      subscribe: ["general"],
      allowSubscribe: ["general"],
      allowPublish: [],
    },
    dependencies: [join(runDir, "r1.json"), runPersonaPath],
    spawner: "local.manager",
    startedAt: new Date().toISOString(),
    backfillFloor: 4242,
  };
  const manager = managerWith((name) => fakeHandle(name));
  resetCapturedLaunch();
  const result = await manager.resumePreserved(inventoryOf(openInventory));
  const reply = result.agents[0]?.reply;
  check("open resume succeeds under the exact retained name", result.ok && reply?.ok && (reply.data as { name?: string })?.name === "worker", JSON.stringify(result));
  check("open resume reuses the exact retained principal", capturedLaunch?.id === "open_principal_resume", capturedLaunch?.id);
  // The recovered incarnation uid MUST reach the child launch (never a fresh mint): its lifecycle-keyed
  // durables are named by it, and the readiness fence matches presence on it.
  check("open resume threads the recovered incarnation uid into launch", capturedLaunch?.lifecycleUid === uidFor("resume"), capturedLaunch?.lifecycleUid);
  check("open resume threads the backfill floor into launch", capturedLaunch?.backfillFloor === 4242, capturedLaunch?.backfillFloor);
}

{
  const entry: ManagerResumeAgent = {
    ...openInventory, name: "retained_skills", identity: { mode: "open", id: "retained_skills", lifecycleUid: uidFor("retained_skills") },
  };
  const seat = { workspaceRoot: root, lifecycleUid: entry.identity.lifecycleUid, agent: entry.name, space: entry.space, choice: { skills: ["general-skills", "coding-skills"] } };
  const before = prepareSeatSkills(seat);
  const dir = before.dir!;
  const file = join(dir, "selection.json");
  const manager = managerWith((name) => fakeHandle(name));
  const checkBefore = readFileSync(file, "utf8");
  const preflight = await manager["resumePreservedAgent"](entry, true);
  check("checking a retained launch writes nothing to its selection", preflight.ok && readFileSync(file, "utf8") === checkBefore, preflight);
  const changed = changeSeatSkills(dir, before.view.revision, { remove: [{ package: "general-skills" }] });
  check("skills can be removed while a preserved agent is stopped", changed.ok, changed);
  resetCapturedLaunch();
  const resumed = await manager.resumePreserved(inventoryOf(entry));
  check("the batch relaunch uses the stored selection, including removals made while stopped",
    resumed.ok && capturedLaunch?.skills?.dir === dir && capturedLaunch.skills.view.skills.length > 0 && capturedLaunch.skills.view.skills.every((skill) => skill.package === "coding-skills"), resumed);

  const damaged: ManagerResumeAgent = { ...entry, name: "damaged_skills", identity: { mode: "open", id: "damaged_skills", lifecycleUid: uidFor("damaged_skills") } };
  prepareSeatSkills({ ...seat, agent: damaged.name, lifecycleUid: damaged.identity.lifecycleUid });
  const damagedFile = join(seatSkillsDir(root, damaged.identity.lifecycleUid), "selection.json");
  writeFileSync(damagedFile, '{"selection":null}');
  resetCapturedLaunch();
  const refused = await managerWith((name) => fakeHandle(name)).resumePreserved(inventoryOf(damaged));
  check("a damaged selection refuses the retained agent by name before it starts", !refused.ok && capturedLaunch === undefined && JSON.stringify(refused).includes("damaged_skills") && JSON.stringify(refused).includes("selection.json"), refused);
}

{
  const attemptId = "resume-held-seat";
  const started: string[] = [];
  const manager = managerWith((name) => { started.push(name); return fakeHandle(name); }, { resumeAttemptId: attemptId });
  const entry = (name: string): ManagerResumeAgent => ({
    ...openInventory, name, identity: { mode: "open", id: name, lifecycleUid: uidFor(name) },
    launch: { ...openInventory.launch, source: { kind: "persona", ref: "worker", configPath: personaPath, configSha256: digest(personaPath) } },
    dependencies: [personaPath],
  });
  const held = entry("held_resume");
  const path = seatRecordPath(root, held.space, held.name);
  mkdirSync(dirname(path), { recursive: true });
  const bytes = JSON.stringify({ version: "cotal-seat-record/v2", instanceId: "fixture", state: "pending", crashes: [], agent: held });
  writeFileSync(path, bytes);
  const inventory = inventoryOf(entry("resume_left"), held, entry("resume_right"));
  const resumed = await control(manager, "admin", "resumePreserved", { attemptId, inventory });
  const replies = (resumed.data as { agents?: Array<{ name: string; reply: Reply }> })?.agents ?? [];
  const refusal = replies.find(({ name }) => name === held.name)?.reply;
  check("resume launches both good entries while reporting the held name, path and reason", resumed.ok &&
    started.join(",") === "resume_left,resume_right" && replies.filter(({ reply }) => reply.ok).length === 2 &&
    refusal?.ok === false && refusal.error?.includes(path) === true && refusal.error.includes("state:") && readFileSync(path, "utf8") === bytes, resumed.data);
  const commit = await control(manager, "admin", "commitResume", { attemptId });
  const token = (commit.data as { durableCommitToken?: string })?.durableCommitToken;
  const finalized = await control(manager, "admin", "finalizeResume", { attemptId, durableCommitToken: token });
  check("resume commits and finalizes just the two live entries", commit.ok && finalized.ok, finalized.error);
  rmSync(path);
}

{
  const alias = "held_release";
  const manager = managerWith((name) => fakeHandle(name));
  const m = manager as unknown as {
    userMode: boolean;
    agents: Map<string, unknown>;
    preservationComponent: { releaseManagedAgents(): Promise<{ stop: unknown[]; failures: string[] }> };
  };
  m.userMode = true;
  const handle = Object.assign(fakeHandle(alias), { reference: { kind: "fake", id: "hold-me" } });
  m.agents.set(alias, { ...managed(alias, "local.fixture", handle), userOwner: "local",
    secretPaths: { actorToken: "/unused/actor", sentinelCreds: "/unused/sentinel", health: "/unused/health" },
  });
  const space = "preserve-smoke";
  const path = seatRecordPath(root, space, alias);
  mkdirSync(dirname(path), { recursive: true });
  const heldBytes = JSON.stringify({ version: "cotal-seat-record/v3" });
  writeFileSync(path, heldBytes);
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  try {
    const release = await m.preservationComponent.releaseManagedAgents();
    await m.preservationComponent.releaseManagedAgents();
    check("user-mode release keeps the running held seat and its record untouched and reports the file once",
      release.stop.length === 0 && release.failures.length === 0 && handle.stops === 0 && handle.releases === 0 &&
      m.agents.has(alias) && readReleasedSeatReference(root, space, alias) === undefined && readFileSync(path, "utf8") === heldBytes &&
      errors.filter((line) => line.includes(path) && line.includes("unsupported version")).length === 1, errors);
  } finally {
    console.error = originalError;
    rmSync(path);
  }
}

{
  const manager = managerWith((name) => fakeHandle(name));
  const refusal = "test connector cannot resume on this host";
  let observedCwd: string | undefined;
  connector.launchUnavailable = ({ cwd } = {}) => { observedCwd = cwd; return refusal; };
  resetCapturedLaunch();
  try {
    const result = await manager.resumePreserved(inventoryOf(openInventory));
    check("preserved resume passes the retained cwd to launch preflight and refuses before buildLaunch",
      !result.ok && (result.agents[0]?.reply.error ?? result.error) === refusal && observedCwd === root && capturedLaunch === undefined, result);
  } finally { delete connector.launchUnavailable; }
}

// A successful preflight cannot stand in for the deferred lookup. Without a preservation
// cut the real OpenCode recoverer must refuse before any launch, even with no store to read.
{
  const legacy: Connector = { ...connector, name: "opencode", supportsSessionContinuation: true };
  registry.register(legacy);
  let spawns = 0;
  const manager = managerWith((name) => { spawns++; return fakeHandle(name); });
  const entry = { ...openInventory, launch: { ...openInventory.launch, connector: legacy.name } };
  const result = await manager.resumePreserved(inventoryOf(entry));
  check("legacy OpenCode resume without exit proof never starts a fresh conversation",
    !result.ok && spawns === 0 && result.agents[0]?.reply.error?.includes("could not be identified (check-failed)") === true, result);
}

// The wire schema refuses a malformed backfillFloor and accepts an absent one (a pre-fx109
// inventory, or a remote-authority manager that recorded no floor).
{
  const negativeArgs = { attemptId: "backfill-floor-negative", inventory: inventoryOf({ ...openInventory, backfillFloor: -1 }) };
  let negativeRefused = false;
  try { parseResumeControlArgs(negativeArgs); } catch (e) {
    negativeRefused = /backfillFloor/.test((e as Error).message);
  }
  check("schema refuses a negative backfillFloor", negativeRefused);

  const fractionalArgs = { attemptId: "backfill-floor-fractional", inventory: inventoryOf({ ...openInventory, backfillFloor: 1.5 }) };
  let fractionalRefused = false;
  try { parseResumeControlArgs(fractionalArgs); } catch (e) {
    fractionalRefused = /backfillFloor/.test((e as Error).message);
  }
  check("schema refuses a fractional backfillFloor", fractionalRefused);

  const { backfillFloor: _omit, ...noFloor } = openInventory;
  const absentArgs = { attemptId: "backfill-floor-absent", inventory: inventoryOf(noFloor as ManagerResumeAgent) };
  let absentAccepted = true;
  try { parseResumeControlArgs(absentArgs); } catch { absentAccepted = false; }
  check("schema accepts an inventory with no backfillFloor", absentAccepted);
}

// A seat's modes are part of its launch: the cut writes them, the resume schema reads them, and the
// resumed seat launches with them. A connector that no longer renders modes refuses the resume.
{
  const modes = { fast: true, agent: "plan" };
  const manager = managerWith((name) => fakeHandle(name));
  const map = (manager as unknown as { agents: Map<string, { launch: Record<string, unknown> }> }).agents;
  map.set("worker", managed("worker", "open_principal_modes", fakeHandle("worker"), "persona"));
  map.get("worker")!.launch.modes = modes;
  const cut = await manager.preparePreservation("modes-cut");
  check("the cut writes the seat's modes into the inventory", cut.ok && isDeepStrictEqual(cut.inventory.agents[0]?.launch.modes, modes), JSON.stringify(cut.inventory.agents[0]?.launch));
  manager.abortPreservation("modes-cut");

  const withModes: ManagerResumeAgent = { ...openInventory, launch: { ...openInventory.launch, modes } };
  let accepted = true;
  try { parseResumeControlArgs({ attemptId: "modes-schema", inventory: inventoryOf(withModes) }); } catch { accepted = false; }
  let emptyRefused = false;
  try { parseResumeControlArgs({ attemptId: "modes-empty", inventory: inventoryOf({ ...withModes, launch: { ...withModes.launch, modes: {} } }) }); } catch (e) { emptyRefused = /modes/.test((e as Error).message); }
  check("the resume schema reads modes and refuses an empty set", accepted && emptyRefused, { accepted, emptyRefused });

  const resumer = managerWith((name) => fakeHandle(name));
  resetCapturedLaunch();
  const resumed = await resumer.resumePreserved(inventoryOf(withModes));
  const seat = (resumer as unknown as { agents: Map<string, { launch: { modes?: unknown } }> }).agents.get("worker");
  check("a resumed seat launches with its modes and keeps them on its launch record",
    resumed.ok && isDeepStrictEqual(capturedLaunch?.modes, modes) && isDeepStrictEqual(seat?.launch.modes, modes), JSON.stringify({ resumed, modes: capturedLaunch?.modes }));

  const noModes: Connector = { kind: "connector", name: "preserve-no-modes", buildLaunch: () => ({ command: "true", args: [] }) };
  registry.register(noModes);
  const refusing = managerWith((name) => fakeHandle(name));
  const refused = await refusing.resumePreserved(inventoryOf({ ...withModes, launch: { ...withModes.launch, connector: "preserve-no-modes" } }));
  check("a resume whose connector no longer renders modes is refused, not launched without them",
    !refused.ok && /does not support modes \(modes\)/.test(JSON.stringify(refused)), JSON.stringify(refused));
}

// A seat's fixed options are part of its launch record: the cut writes them, the resume schema reads
// them, and the resumed seat's launch hands them to the connector from that record. A resume whose
// connector does not enforce one is refused, not launched with nothing holding it.
{
  const fixedOptions = { "approval-policy": ["untrusted", "on-request"], sandbox: ["read-only"] };
  const manager = managerWith((name) => fakeHandle(name));
  const map = (manager as unknown as { agents: Map<string, { launch: Record<string, unknown> }> }).agents;
  map.set("worker", managed("worker", "open_principal_fixed", fakeHandle("worker"), "persona"));
  map.get("worker")!.launch.fixedOptions = fixedOptions;
  const cut = await manager.preparePreservation("fixed-cut");
  check("the cut writes the seat's fixed options into the inventory", cut.ok && isDeepStrictEqual(cut.inventory.agents[0]?.launch.fixedOptions, fixedOptions), JSON.stringify(cut.inventory.agents[0]?.launch));
  manager.abortPreservation("fixed-cut");

  const withFixed: ManagerResumeAgent = { ...openInventory, launch: { ...openInventory.launch, fixedOptions } };
  let accepted = true;
  try { parseResumeControlArgs({ attemptId: "fixed-schema", inventory: inventoryOf(withFixed) }); } catch { accepted = false; }
  let badRefused = false;
  try { parseResumeControlArgs({ attemptId: "fixed-bad", inventory: inventoryOf({ ...withFixed, launch: { ...withFixed.launch, fixedOptions: { sandbox: [] } } }) }); } catch (e) { badRefused = /fixedOptions\.sandbox/.test((e as Error).message); }
  check("the resume schema reads fixed options and refuses a setting with no allowed value", accepted && badRefused, { accepted, badRefused });

  const resumer = managerWith((name) => fakeHandle(name));
  resetCapturedLaunch();
  const resumed = await resumer.resumePreserved(inventoryOf(withFixed));
  const seat = (resumer as unknown as { agents: Map<string, { launch: { fixedOptions?: unknown } }> }).agents.get("worker");
  check("a resumed seat launches with its recorded fixed options and keeps them on its launch record",
    resumed.ok && isDeepStrictEqual(capturedLaunch?.fixedOptions, fixedOptions) && isDeepStrictEqual(seat?.launch.fixedOptions, fixedOptions), JSON.stringify({ resumed, fixed: capturedLaunch?.fixedOptions }));
  resetCapturedLaunch();
  const unfixed = await managerWith((name) => fakeHandle(name)).resumePreserved(inventoryOf(openInventory));
  check("a resumed seat with none recorded launches with none, so every widening setting stays as launched",
    unfixed.ok && capturedLaunch !== undefined && !("fixedOptions" in capturedLaunch), JSON.stringify({ unfixed, launch: capturedLaunch && Object.keys(capturedLaunch) }));

  const noFixed: Connector = { kind: "connector", name: "preserve-no-fixed", buildLaunch: () => ({ command: "true", args: [] }) };
  registry.register(noFixed);
  const refused = await managerWith((name) => fakeHandle(name)).resumePreserved(inventoryOf({ ...withFixed, launch: { ...withFixed.launch, connector: "preserve-no-fixed" } }));
  check("a resume whose connector does not enforce a recorded fixed option is refused, naming it",
    !refused.ok && /do not enforce fixed values for approval-policy, sandbox \(fixedOptions\)/.test(JSON.stringify(refused)), JSON.stringify(refused));
}

// A batch checks each seat's `launchOptions["seat-mode"]` at preflight and again just before that
// seat launches, against the connector as it is then: seats launch one after another, and the
// harness can change in between, so a mode the connector stopped offering is refused, not launched.
{
  let offered = [{ id: "interactive", label: "Interactive" }, { id: "structured", label: "Structured" }];
  const moded: Connector = { kind: "connector", name: "preserve-moded", seatModes: () => offered, buildLaunch: () => ({ command: "true", args: [] }) };
  registry.register(moded);
  const modedPersona = join(root, "personas", "moded.md");
  mkdirSync(dirname(modedPersona), { recursive: true });
  writeFileSync(modedPersona, "---\nname: worker\nlaunchOptions:\n  seat-mode: interactive\n---\nworker persona\n");
  const entry = (name: string): ManagerResumeAgent => ({
    ...openInventory, name, identity: { mode: "open", id: name, lifecycleUid: uidFor(name) },
    launch: { ...openInventory.launch, connector: "preserve-moded", source: { kind: "persona", ref: "worker", configPath: modedPersona, configSha256: digest(modedPersona) } },
    dependencies: [modedPersona],
  });
  const started: string[] = [];
  const manager = managerWith((name) => {
    started.push(name);
    // The harness changes while the first seat starts: it offers only its structured mode now.
    if (name === "moded_first") offered = [{ id: "structured", label: "Structured" }];
    return fakeHandle(name);
  });
  const result = await manager.resumePreserved(inventoryOf(entry("moded_first"), entry("moded_second")));
  const second = result.agents.find(({ name }) => name === "moded_second")?.reply;
  check("a batch re-checks the seat mode before each launch and refuses one the connector no longer offers",
    !result.ok && started.join(",") === "moded_first" && second?.ok === false && /offers seat modes "structured" on this host, not "interactive"/.test(second.error ?? ""),
    JSON.stringify({ started, result }));
}

// The Claude desktop app replaces its own copy of Claude Code when it updates. Where no `claude` is installed, agents run that copy, so
// each seat of a batch runs the one that is there when it launches, not the one that was there at preflight.
{
  const kept = Object.fromEntries(["HOME", "LOCALAPPDATA", "APPDATA", "XDG_CONFIG_HOME", "PATH"].map((name) => [name, process.env[name]]));
  const home = join(root, "claude-app-home"), store = join(process.platform === "win32" ? join(home, "Claude-Data")
    : process.platform === "darwin" ? join(home, "Library", "Application Support", "Claude") : join(home, "Claude"), "claude-code");
  const copy = (version: string): string => {
    const folder = join(store, version, "0123456789ab");
    const program = join(folder, ...(process.platform === "win32" ? ["claude.exe"] : process.platform === "darwin" ? ["claude.app", "Contents", "MacOS", "claude"] : ["claude"]));
    mkdirSync(dirname(program), { recursive: true });
    writeFileSync(program, "", { mode: 0o700 });
    writeFileSync(join(folder, ".verified"), "");
    return program;
  };
  const claude: Connector = { kind: "connector", name: "claude", requires: ["claude"], buildLaunch: (opts) => ({ command: opts.resolvedBinaries?.claude ?? "none", args: [] }) };
  registry.register(claude);
  try {
    Object.assign(process.env, { HOME: home, LOCALAPPDATA: home, APPDATA: join(home, "Roaming"), XDG_CONFIG_HOME: home, PATH: join(home, "bin") });
    const first = copy("2.1.340"), ran: string[] = [];
    let second = "";
    const manager = managerWith((name, spec) => {
      ran.push(spec.command);
      if (name === "copy_first") { rmSync(join(store, "2.1.340"), { recursive: true }); second = copy("2.1.341"); }
      return fakeHandle(name);
    });
    const { connectorInventory: inventory } = manager as unknown as { connectorInventory: {
      connectorStatuses: unknown[]; connectorRequirements: Map<string, unknown>; pinnedBinaries: Map<string, unknown>;
    } };
    // What boot leaves for a connector whose program only the app brings: a row with that program, and no pin.
    inventory.connectorRequirements.set("claude", { requires: ["claude"], needsClaudeWake: false, pkg: OFFICIAL_CONNECTORS.claude });
    inventory.pinnedBinaries.set("claude", {});
    inventory.connectorStatuses = [{ agent: "claude", state: "available", binaries: { claude: first }, eventPlane: false, prompts: false, askPermissions: false, reasoningEvents: false }];
    const entry = (name: string): ManagerResumeAgent => ({
      ...openInventory, name, identity: { mode: "open", id: name, lifecycleUid: uidFor(name) }, launch: { ...openInventory.launch, connector: "claude" },
    });
    const result = await manager.resumePreserved(inventoryOf(entry("copy_first"), entry("copy_second")));
    check("a seat of a batch runs the Claude app's new copy when the app replaced it while an earlier seat started",
      result.ok && second !== "" && ran.join() === [first, second].join(), { ran, result });
  } finally {
    registry.unregister("connector", "claude");
    for (const [name, value] of Object.entries(kept)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

// Nobody asks for a resume, so an agent that needs Full access comes back only where this computer allows
// it. A cut that could not bring it back is refused before it stops anything. What the agent needs is read
// from its own source, because an agent taken over from an earlier manager holds no record of its launch.
{
  const previous = process.env.COTAL_HOME, sandbox = mkdtempSync(join(tmpdir(), "cotal-preserve-full-"));
  process.env.COTAL_HOME = sandbox;
  try {
    const given: unknown[] = [];
    const full: Connector = {
      kind: "connector", name: "preserve-full", needsFullAccess: (opts) => opts.launchOptions?.["permission-mode"] === "bypassPermissions",
      buildLaunch: (opts) => { given.push(opts.fullAccess); return { command: "true", args: [] }; },
    };
    registry.register(full);
    const personaIn = (file: string, mode: string): string => {
      const path = join(root, "personas", file);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, `---\nname: worker\nlaunchOptions:\n  permission-mode: ${mode}\n---\nworker persona\n`);
      return path;
    };
    const fullPersona = personaIn("full.md", "bypassPermissions"), askPersona = personaIn("full-asks.md", "default");
    const runFile = join(runDir, "full.json"), runPersona = join(runDir, "full", "agents", "worker.md");
    mkdirSync(dirname(runPersona), { recursive: true });
    writeFileSync(runPersona, "---\nname: worker\n---\nworker persona\n");
    const manifestOf = (mode: string) => {
      writeFileSync(runFile, JSON.stringify({
        apiVersion: "cotal-launch/v1", space: "preserve-smoke", runId: "full",
        agents: [{ name: "worker", agent: "preserve-full", subscribe: ["general"], allowSubscribe: ["general"], allowPublish: [], hash: "full123", launchOptions: { "permission-mode": mode } }],
      }));
      return { kind: "manifest", runId: "full", requested: "worker", hash: "full123", configPath: runPersona, configSha256: digest(runPersona), manifestSha256: digest(runFile) };
    };
    const personaOf = (configPath: string) => ({ kind: "persona", ref: "worker", configPath, configSha256: digest(configPath) });
    const cut = async (source: object, extra: object = {}) => {
      const manager = managerWith((name) => fakeHandle(name)), handle = fakeHandle("worker"), seat = managed("worker", "open_principal_full", handle, "persona");
      (manager as unknown as { agents: Map<string, unknown> }).agents.set("worker", { ...seat, agent: "preserve-full", launch: { ...seat.launch, source }, ...extra });
      const plan = await manager.preparePreservation("full-cut");
      manager.abortPreservation("full-cut");
      return { ok: plan.ok, stops: handle.stops, said: plan.failures.map(({ name, error }) => `${name}: ${error}`) };
    };
    // The person takes the yes back once the plan is made. The cut is finished all the same, also by a repeat of it.
    const taken = async (choice: "never" | "undecided", repeat: boolean) => {
      const manager = managerWith((name) => fakeHandle(name)), handle = fakeHandle("worker"), seat = managed("worker", "open_principal_full", handle, "persona");
      (manager as unknown as { agents: Map<string, unknown> }).agents.set("worker", { ...seat, agent: "preserve-full", launch: { ...seat.launch, source: personaOf(fullPersona) } });
      setFullAccess("allowed");
      const plan = await manager.preparePreservation("full-taken");
      setFullAccess(choice);
      const again = repeat ? await manager.preparePreservation("full-taken") : plan;
      const done = await manager.commitPreservation("full-taken");
      return { planned: plan.ok, again: again.ok && again.inventory === plan.inventory, ok: done.ok, state: done.state, stops: handle.stops, inventory: done.inventory };
    };
    const back = async (inventory: ManagerResumeInventory) => {
      const started: string[] = [];
      const result = await managerWith((name) => { started.push(name); return fakeHandle(name); }).resumePreserved(inventory);
      return { ok: result.ok, started: started.join(), said: JSON.stringify(result.agents) };
    };
    const refusedCut = (plan: Awaited<ReturnType<typeof cut>>): boolean => !plan.ok && plan.stops === 0 && plan.said.length === 1 && /^worker: it needs Full access.*cotal host full-access allow/.test(plan.said[0]!);
    const byPersona = await cut(personaOf(fullPersona)), byManifest = await cut(manifestOf("bypassPermissions"));
    check("where nobody allowed Full access, a cut that holds such an agent is refused before it stops anything, and names the command", refusedCut(byPersona), byPersona);
    check("and so is one whose manifest names Full access", refusedCut(byManifest), byManifest);
    const asking = [await cut(personaOf(askPersona)), await cut(manifestOf("default"))];
    check("control: the same cuts go ahead for an agent that asks", asking.every(({ ok }) => ok), asking);
    const once = await cut(personaOf(fullPersona), { once: true });
    check("an agent that no later manager starts again is refused for that reason alone", !once.ok && once.said.length === 1 && /a once seat runs its one task/.test(once.said[0]!), once);
    setFullAccess("allowed");
    const permitted = [await cut(personaOf(fullPersona)), await cut(manifestOf("bypassPermissions"))];
    check("and they go ahead with Full access where it is allowed", permitted.every(({ ok }) => ok), permitted);
    const strange = [await cut({ ...manifestOf("default"), hash: "other" }), await cut(personaOf(askPersona), { agent: "preserve-unknown" })];
    setFullAccess("undecided");
    const unread = [await cut({ ...manifestOf("default"), hash: "other" }), await cut(personaOf(askPersona), { agent: "preserve-unknown" })];
    check("a cut that holds an agent whose need can't be read is refused where nobody allowed it", unread.every((plan) => !plan.ok && plan.stops === 0 && plan.said.length === 1 && /^worker: the Manager can't tell whether it needs Full access/.test(plan.said[0]!)), unread);
    check("control: where it is allowed, that is no reason", strange.every(({ ok }) => ok), strange);
    for (const [choice, repeat] of [["never", false], ["undecided", true]] as const) {
      const late = await taken(choice, repeat);
      check(`a cut planned while it was allowed is finished after the choice became ${choice}${repeat ? ", though its plan is asked for again" : ""}`, late.planned && late.again && late.ok && late.state === "preserved" && late.stops === 1, late);
      const held = await back(late.inventory);
      check("…the agent it kept doesn't start again", !held.ok && held.started === "" && /Full access/.test(held.said), held);
      setFullAccess("allowed");
      const freed = await back(late.inventory);
      check("…and starts once it is allowed again", freed.ok && freed.started === "worker", freed);
    }
    const entry = (name: string): ManagerResumeAgent => ({
      ...openInventory, name, identity: { mode: "open", id: name, lifecycleUid: uidFor(name) },
      launch: { ...openInventory.launch, connector: "preserve-full", source: { kind: "persona", ref: "worker", configPath: fullPersona, configSha256: digest(fullPersona) } },
      dependencies: [fullPersona],
    });
    const resume = async (onStart?: () => void) => {
      const started: string[] = [];
      given.length = 0;
      const result = await managerWith((name) => { started.push(name); onStart?.(); return fakeHandle(name); }).resumePreserved(inventoryOf(entry("full_first"), entry("full_second")));
      return { ok: result.ok, started: started.join(), given: given.join(), said: JSON.stringify(result.agents) };
    };
    const allowed = await resume();
    check("a resume starts each such agent with the decision of that moment", allowed.ok && allowed.started === "full_first,full_second" && allowed.given === "true,true", allowed);
    setFullAccess("undecided");
    const undecided = await resume();
    check("where nobody allowed it, a resume starts none of the batch", !undecided.ok && undecided.started === "" && undecided.given === "" && /Nobody has allowed Full access/.test(undecided.said), undecided);
    setFullAccess("allowed");
    const changed = await resume(() => setFullAccess("never"));
    check("a Never that arrives during a resume stops the agents that did not start yet", !changed.ok && changed.started === "full_first" && changed.given === "true" && /set to Never/.test(changed.said), changed);
  } finally {
    if (previous === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = previous;
    rmSync(sandbox, { recursive: true, force: true });
  }
}

// Use Codex's real launch builder and pointer path. The smoke runtime stands in for the host at the
// spawn boundary and writes the new proof only after receiving the real, materialized launch spec.
{
  const codex = { ...codexConnector, name: "preserve-codex", requires: [] };
  registry.register(codex);
  const name = "retained_codex";
  const lifecycleUid = uidFor(name);
  const threadId = "01999999-9999-7999-8999-000000000123";
  const original = codex.buildLaunch({ space: openInventory.space, name, lifecycleUid, workspaceRoot: root, events: false });
  discardLaunchArtifacts(original.artifacts);
  const sessionStatePath = original.sessionStatePath!;
  mkdirSync(dirname(sessionStatePath), { recursive: true });
  const retained = JSON.stringify({ version: 1, sessionId: threadId, status: "quit" }) + "\n";
  writeFileSync(sessionStatePath, retained);

  const missingCwd = join(root, "retained-peer-cwd");
  const inventory = inventoryOf({
    ...openInventory, name, identity: { mode: "open", id: name, lifecycleUid },
    launch: { ...openInventory.launch, connector: codex.name, sessionStatePath },
  }, { ...openInventory, launch: { ...openInventory.launch, cwd: missingCwd } });
  const unchanged = structuredClone(inventory);
  const started: string[] = [];
  let actualSpec: LaunchSpec | undefined;
  let server: ReturnType<typeof startControlServer> | undefined;
  let oldPointerCleared = false;
  const manager = managerWith((seat, spec) => {
    started.push(seat);
    if (seat === name) {
      actualSpec = spec;
      const resumedThread = spec.env?.COTAL_CODEX_CONTINUE_SESSION;
      if (spec.control && spec.sessionStatePath && resumedThread) {
        oldPointerCleared = !existsSync(sessionStatePath);
        writeFileSync(spec.sessionStatePath, JSON.stringify({ version: 1, sessionId: resumedThread, status: "running" }) + "\n");
        server = startControlServer({} as MeshAgent, spec.control, async () => ({}), { onSession: () => resumedThread });
      }
    }
    return fakeHandle(seat);
  });
  try {
    const refused = await manager.resumePreserved(inventory);
    check("a missing retained peer cwd refuses the entire preflight before spawn",
      !refused.ok && refused.agents.length === 2 && refused.agents[0]?.reply.ok === true &&
      refused.agents[1]?.reply.ok === false && refused.agents[1].reply.error?.includes(`retained cwd unavailable: ${missingCwd}`) === true && started.length === 0);
    const preserved = existsSync(sessionStatePath) && readFileSync(sessionStatePath, "utf8") === retained;
    check("a refused preflight leaves the Codex session pointer byte-for-byte intact", preserved);

    mkdirSync(missingCwd);
    const retried = await manager.resumePreserved(inventory);
    check("repairing only the cwd resumes both seats from the unchanged inventory",
      retried.ok && retried.agents.length === 2 && retried.agents.every(({ reply }) => reply.ok) &&
      isDeepStrictEqual(started, [name, openInventory.name]) && isDeepStrictEqual(inventory, unchanged), JSON.stringify(retried));
    check("the Codex runtime receives a real launch spec for the retained thread",
      actualSpec?.command === original.command && actualSpec.command.length > 0 &&
      isDeepStrictEqual(actualSpec.args, original.args) && actualSpec.sessionStatePath === sessionStatePath &&
      actualSpec.env?.COTAL_CODEX_CONTINUE_SESSION === threadId && oldPointerCleared);
  } finally {
    server?.close();
    discardLaunchArtifacts(actualSpec?.artifacts);
  }
}

// The batch's launches come from a cache and don't ask `launchUnavailable` again. Codex's own launch
// asks what it asked: here Windows allows its sign-in link while the batch is checked, and refuses it at the launch.
{
  const codexHome = join(root, "linked-codex-home"), platform = process.platform, spawnSync = childProcess.spawnSync;
  const saved = { CODEX_HOME: process.env.CODEX_HOME, SystemRoot: process.env.SystemRoot };
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "auth.json"), "{}");
  const put = (target: object, key: string, value: unknown) => {
    Object.defineProperty(target, key, { value, configurable: true, enumerable: true, writable: true });
    syncBuiltinESMExports();
  };
  const calls: string[] = [];
  const onWindows = <T>(developerMode: "on" | "off", body: () => T): T => {
    put(process, "platform", "win32");
    put(childProcess, "spawnSync", (program: string) => ({ status: 0, stdout: program.endsWith("whoami.exe")
      ? '"SeChangeNotifyPrivilege","","Enabled"\r\n'
      : `\r\nHKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\AppModelUnlock\r\n    AllowDevelopmentWithoutDevLicense    REG_DWORD    ${developerMode === "on" ? "0x1" : "0x0"}\r\n` }));
    try { return body(); }
    finally { put(process, "platform", platform); put(childProcess, "spawnSync", spawnSync); }
  };
  const codex: Connector = { ...codexConnector, name: "preserve-codex-link", requires: [],
    launchUnavailable: (opts) => { calls.push("asked"); return onWindows("on", () => codexConnector.launchUnavailable!(opts)); },
    buildLaunch: (opts) => {
      calls.push(opts.validateOnly ? "checked" : "launched");
      return onWindows(opts.validateOnly ? "on" : "off", () => codexConnector.buildLaunch(opts));
    } };
  registry.register(codex);
  const name = "linked_codex", lifecycleUid = uidFor(name);
  const { sessionStatePath, artifacts } = codexConnector.buildLaunch({ space: openInventory.space, name, lifecycleUid, workspaceRoot: root, events: false });
  discardLaunchArtifacts(artifacts);
  const pointer = `${JSON.stringify({ version: 1, sessionId: "01999999-9999-7999-8999-000000000124", status: "quit" })}\n`;
  mkdirSync(dirname(sessionStatePath!), { recursive: true });
  writeFileSync(sessionStatePath!, pointer);
  process.env.CODEX_HOME = codexHome;
  process.env.SystemRoot = "C:\\Windows";
  let spawns = 0;
  const manager = managerWith((seat) => { spawns++; return fakeHandle(seat); });
  try {
    const result = await manager.resumePreserved(inventoryOf({ ...openInventory, name, identity: { mode: "open", id: name, lifecycleUid },
      launch: { ...openInventory.launch, connector: codex.name, sessionStatePath } }));
    const error = result.agents[0]?.reply.error ?? result.error;
    check("a resume that passed the batch is refused at its launch when Codex's sign-in can't be linked there",
      !result.ok && spawns === 0 && error?.startsWith("Codex agents can't run on this computer yet.") === true, JSON.stringify({ spawns, result }));
    check("the batch asked once and was allowed, and its launch came without another question", calls.join() === "asked,checked,launched", calls.join());
    check("and the record of its conversation stays as it was", readFileSync(sessionStatePath!, "utf8") === pointer);
  } finally {
    for (const [name, value] of Object.entries(saved)) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

// A manager replacement after the coordinator fsyncs commit evidence re-adopts the inventory,
// returns the exact same token, and can finalize without releasing cleanup early.
{
  const attemptId = "restart_after_commit";
  const first = managerWith((name) => fakeHandle(name), { resumeAttemptId: attemptId });
  await control(first, "admin", "resumePreserved", { attemptId, inventory: inventoryOf(openInventory) });
  const committed = await control(first, "admin", "commitResume", { attemptId });
  const durableCommitToken = (committed.data as { durableCommitToken?: string }).durableCommitToken!;
  await first.stop();

  const replacement = managerWith((name) => fakeHandle(name), { resumeAttemptId: attemptId, resumeDurableCommitToken: durableCommitToken });
  const resumed = await control(replacement, "admin", "resumePreserved", { attemptId, inventory: inventoryOf(openInventory) });
  const recommitted = await control(replacement, "admin", "commitResume", { attemptId });
  const finalized = await control(replacement, "admin", "finalizeResume", { attemptId, durableCommitToken });
  check("replacement manager re-adopts retained agents", resumed.ok, resumed.error);
  check("replacement manager returns the fsynced commit token", recommitted.ok && (recommitted.data as { durableCommitToken?: string }).durableCommitToken === durableCommitToken, recommitted);
  check("replacement manager finalizes the original commit", finalized.ok && (finalized.data as { state?: string }).state === "active", finalized);
}

// Abrupt manager death can leave an external-runtime child alive. A replacement must not spawn a
// duplicate process under that exact principal and then mistake the survivor for its own readiness.
{
  const attemptId = "restart_with_survivor";
  let spawns = 0;
  let spawned = false;
  let survivorOffline = false;
  const replacement = managerWith((name) => { spawns++; spawned = true; return fakeHandle(name); }, {
    resumeAttemptId: attemptId,
    resumeDurableCommitToken: "1".repeat(64),
  });
  const survivorInventory = inventoryOf(openInventory);
  const ep = (replacement as unknown as { ep: { getRoster: () => unknown[]; waitForPresenceSnapshot: () => Promise<void> } }).ep;
  let releaseSnapshot!: () => void;
  ep.waitForPresenceSnapshot = () => new Promise<void>((resolveSnapshot) => { releaseSnapshot = resolveSnapshot; });
  ep.getRoster = () => [{
    card: { id: principalKey(DEV_OWNER, openInventory.identity.mode === "open" ? openInventory.identity.id : "").key, name: openInventory.name },
    lifecycleUid: openInventory.identity.mode === "open" ? openInventory.identity.lifecycleUid : undefined,
    status: spawned || !survivorOffline ? "idle" : "offline",
  }];
  const resumePending = control(replacement, "admin", "resumePreserved", { attemptId, inventory: survivorInventory });
  await new Promise((resolveTick) => setTimeout(resolveTick, 0));
  check("replacement waits for the initial presence snapshot before spawn", spawns === 0, spawns);
  releaseSnapshot();
  const resumed = await resumePending;
  check("replacement refuses an already-live retained principal before spawn", !resumed.ok && /already live/.test(resumed.error ?? "") && spawns === 0, resumed.error);
  ep.waitForPresenceSnapshot = async () => {};
  survivorOffline = true;
  const retried = await replacement.resumePreserved(survivorInventory);
  check("replacement retry ignores an offline survivor ghost", retried.ok && spawns === 1, retried.error);
}

if (process.platform === "linux") await checkResumeOrphanEnding();

// A same-principal survivor stays authoritative even when its lifecycle uid differs from the
// requested inventory. A successor or foreign incarnation cannot be bypassed as a predecessor ghost.
{
  let spawns = 0;
  const manager = managerWith((name) => { spawns++; return fakeHandle(name); });
  (manager as unknown as { ep: { getRoster: () => unknown[] } }).ep.getRoster = () => [{
    card: { id: principalKey(DEV_OWNER, openInventory.identity.mode === "open" ? openInventory.identity.id : "").key, name: openInventory.name },
    lifecycleUid: uidFor("survivor-successor"),
    status: "idle",
  }];
  const wrongUidLive = await manager.resumePreserved(inventoryOf(openInventory));
  check("resume refuses a live same-principal row even when its lifecycle uid differs", !wrongUidLive.ok && /already live/.test(wrongUidLive.error ?? "") && spawns === 0, wrongUidLive.error);
}

// Terminal confirmation makes only that exact predecessor lifecycle's lingering roster row stale.
// A fresh lifecycle may pass it, while an attempt to resume the retired uid itself remains refused.
{
  let spawns = 0;
  const manager = managerWith((name) => { spawns++; return fakeHandle(name); });
  const principal = principalKey(DEV_OWNER, openInventory.identity.mode === "open" ? openInventory.identity.id : "").key;
  const predecessorUid = openInventory.identity.lifecycleUid;
  const retire = (target: Manager): void => {
    (target as unknown as {
      retirement: {
        retiring: Map<string, unknown>;
      };
    }).retirement.retiring.set(openInventory.name, {
      opId: "retire_worker",
      owner: DEV_OWNER,
      actor: openInventory.identity.mode === "open" ? openInventory.identity.id : "",
      target: { id: openInventory.identity.mode === "open" ? openInventory.identity.id : "", name: openInventory.name, lifecycleUid: predecessorUid },
      startedAt: Date.now(),
    });
    (target as unknown as { confirmRetirement: (a: { id: string; name: string; lifecycleUid: string }) => void })
      .confirmRetirement({ id: principal, name: openInventory.name, lifecycleUid: predecessorUid });
  };
  retire(manager);
  const freshUid = uidFor("freshsuccessor");
  const freshInventory: ManagerResumeAgent = {
    ...openInventory,
    identity: { ...openInventory.identity, lifecycleUid: freshUid } as ManagerResumeIdentity,
  };
  (manager as unknown as { ep: { getRoster: () => unknown[] } }).ep.getRoster = () => [{
    card: { id: principal, name: openInventory.name },
    lifecycleUid: spawns === 0 ? predecessorUid : freshUid,
    status: "idle",
  }];
  const fresh = await manager.resumePreserved(inventoryOf(freshInventory));
  check("resume ignores only a terminal-confirmed exact predecessor row for a fresh lifecycle", fresh.ok && spawns === 1, fresh.error);

  const retired = managerWith((name) => { spawns++; return fakeHandle(name); });
  retire(retired);
  (retired as unknown as { ep: { getRoster: () => unknown[] } }).ep.getRoster = () => [{
    card: { id: principal, name: openInventory.name },
    lifecycleUid: predecessorUid,
    status: "idle",
  }];
  const sameUid = await retired.resumePreserved(inventoryOf(openInventory));
  check("resume still refuses a live row for the requested terminal-confirmed lifecycle", !sameUid.ok && /already live/.test(sameUid.error ?? "") && spawns === 1, sameUid.error);

  const unconfirmed = managerWith((name) => { spawns++; return fakeHandle(name); });
  (unconfirmed as unknown as { ep: { getRoster: () => unknown[] } }).ep.getRoster = () => [{
    card: { id: principal, name: openInventory.name },
    lifecycleUid: predecessorUid,
    status: "idle",
  }];
  const unknownOutcome = await unconfirmed.resumePreserved(inventoryOf(freshInventory));
  check("resume refuses an unconfirmed predecessor row even for a fresh lifecycle", !unknownOutcome.ok && /already live/.test(unknownOutcome.error ?? "") && spawns === 1, unknownOutcome.error);

  const missingUid = managerWith((name) => { spawns++; return fakeHandle(name); });
  retire(missingUid);
  (missingUid as unknown as { ep: { getRoster: () => unknown[] } }).ep.getRoster = () => [{
    card: { id: principal, name: openInventory.name },
    status: "idle",
  }];
  const unknownLifecycle = await missingUid.resumePreserved(inventoryOf(freshInventory));
  check("resume refuses a live same-principal row with no lifecycle uid", !unknownLifecycle.ok && /already live/.test(unknownLifecycle.error ?? "") && spawns === 1, unknownLifecycle.error);

  const wrongRow = managerWith((name) => { spawns++; return fakeHandle(name); });
  retire(wrongRow);
  (wrongRow as unknown as { ep: { getRoster: () => unknown[] } }).ep.getRoster = () => [{
    card: { id: principal, name: openInventory.name },
    lifecycleUid: uidFor("foreignliveuid"),
    status: "idle",
  }];
  const foreignLive = await wrongRow.resumePreserved(inventoryOf(freshInventory));
  check("resume refuses a live lifecycle not named by the terminal predecessor confirmation", !foreignLive.ok && /already live/.test(foreignLive.error ?? "") && spawns === 1, foreignLive.error);
}

// A failed or unknown retirement owns the alias before retained-principal liveness. Resume must
// refuse and re-drive that exact lifecycle's teardown rather than launching through the hold.
{
  let spawns = 0;
  const redriven: Array<{ id: string; name: string; lifecycleUid: string }> = [];
  const manager = managerWith((name) => { spawns++; return fakeHandle(name); });
  (manager as unknown as {
    retirement: {
      deprovision: (a: { id: string; name: string; lifecycleUid: string }) => Promise<void>;
    };
  }).retirement.deprovision = async (a) => { redriven.push(a); };
  (manager as unknown as {
    retirement: {
      retiring: Map<string, unknown>;
    };
  }).retirement.retiring.set("worker", {
    opId: "retire_worker",
    owner: DEV_OWNER,
    actor: openInventory.identity.mode === "open" ? openInventory.identity.id : "",
    target: { id: openInventory.identity.mode === "open" ? openInventory.identity.id : "", name: openInventory.name, lifecycleUid: openInventory.identity.lifecycleUid },
    startedAt: Date.now(),
    lastError: "terminal outcome unknown",
  });
  const held = await manager.resumePreserved(inventoryOf(openInventory));
  check("resume refuses an unresolved retirement hold before launch", !held.ok && /pending retirement/.test(held.error ?? "") && /terminal outcome unknown/.test(held.error ?? "") && spawns === 0, held.error);
  await new Promise((resolveTick) => setTimeout(resolveTick, 0));
  const heldId = openInventory.identity.mode === "open" ? openInventory.identity.id : "";
  check("resume re-drives the exact held lifecycle teardown", redriven.length === 1 && redriven[0]?.id === heldId && redriven[0]?.name === openInventory.name && redriven[0]?.lifecycleUid === openInventory.identity.lifecycleUid, redriven);
}

// Wire resume is admin-only, attempt-bound, and relaunches the exact retained principal.
{
  let spawns = 0;
  const manager = managerWith((name) => { spawns++; return fakeHandle(name); });
  const result = await control(manager, "admin", "resumePreserved", {
    attemptId: "unbound",
    inventory: inventoryOf(openInventory),
  });
  check("wire resume requires a construction-bound startup attempt", !result.ok && /--resume-attempt/.test(result.error ?? "") && spawns === 0, result.error);
}

{
  let spawns = 0;
  const manager = managerWith((name) => { spawns++; return fakeHandle(name); }, { resumeAttemptId: "restore_1" });
  const args = { attemptId: "restore_1", inventory: inventoryOf(openInventory) };
  const gated = await manager.startAgent({ name: "worker", agent: "preserve-connector" });
  check("startup resume gate fences ordinary lifecycle work", !gated.ok && /waiting for resume attempt/.test(gated.error ?? ""), gated.error);
  // 1d: `resumePreserved` is admin-only via the ep credential boundary (the `manager.admin` ep row
  // is minted only into operator instruments — manager-split) + serve-time `adminGated`
  // (manager-service-ops); a merely spawn-capable caller is broker-denied before the handler. There
  // is no in-handler tier reject to assert here anymore, so this section drives the admin path only.
  check("no resume launched before the admin call", spawns === 0, spawns);
  resetCapturedLaunch();
  const resumed = await control(manager, "admin", "resumePreserved", args);
  check("admin wire resume succeeds", resumed.ok, resumed.error);
  check("wire resume uses the exact retained principal", capturedLaunch?.id === "open_principal_resume", capturedLaunch?.id);
  const data = resumed.data as { attemptId?: string; state?: string; agents?: Array<{ name: string; reply: { ok: boolean } }> };
  check("wire response is attempt-bound with per-agent results", data.attemptId === "restore_1" && data.state === "awaitingCommit" && data.agents?.length === 1 && data.agents[0]?.reply.ok === true, resumed.data);
  const repeated = await control(manager, "admin", "resumePreserved", args);
  check("same attempt and inventory is idempotent", repeated.ok && spawns === 1, `spawns=${spawns}`);
  const changedInventory = { ...args.inventory, createdAt: new Date(Date.now() + 1_000).toISOString() };
  const changed = await control(manager, "admin", "resumePreserved", { attemptId: "restore_1", inventory: changedInventory });
  check("same attempt rejects a different inventory", !changed.ok && /different inventory/.test(changed.error ?? ""), changed.error);
  const wrongAttempt = await control(manager, "admin", "resumePreserved", { ...args, attemptId: "restore_2" });
  check("wire resume rejects a different attempt", !wrongAttempt.ok && /expects resume attempt/.test(wrongAttempt.error ?? ""), wrongAttempt.error);
  const stillGated = await manager.startAgent({ name: "worker", agent: "preserve-connector" });
  check("ordinary lifecycle remains fenced until durable activation commit", !stillGated.ok && /waiting for resume attempt/.test(stillGated.error ?? ""), stillGated.error);
  // `commitResume` is admin-only by the same ep credential boundary (see the resumePreserved note).
  const [committed, committedAgain] = await Promise.all([
    control(manager, "admin", "commitResume", { attemptId: "restore_1" }),
    control(manager, "admin", "commitResume", { attemptId: "restore_1" }),
  ]);
  const commitData = committed.data as { state?: string; durableCommitToken?: string };
  check("admin commit returns durable evidence without releasing the gate", committed.ok && commitData.state === "awaitingFinalize" && /^[a-f0-9]{64}$/.test(commitData.durableCommitToken ?? ""), committed);
  check("concurrent resume commit retries are idempotent with one durable token", committedAgain.ok && (committedAgain.data as { durableCommitToken?: string }).durableCommitToken === commitData.durableCommitToken, committedAgain);
  const stillCommitted = await control(manager, "admin", "models", { agent: "preserve-connector" });
  check("ordinary lifecycle remains fenced after commit", !stillCommitted.ok && /waiting for resume attempt/.test(stillCommitted.error ?? ""), stillCommitted.error);
  // `finalizeResume` is admin-only by the same ep credential boundary (see the resumePreserved note).
  const wrongToken = await control(manager, "admin", "finalizeResume", { attemptId: "restore_1", durableCommitToken: "0".repeat(64) });
  check("resume finalize is bound to commit evidence", !wrongToken.ok && /does not match/.test(wrongToken.error ?? ""), wrongToken.error);
  const finalized = await control(manager, "admin", "finalizeResume", { attemptId: "restore_1", durableCommitToken: commitData.durableCommitToken });
  check("token-bound finalize releases the startup resume gate", finalized.ok && (finalized.data as { state?: string }).state === "active", finalized);
  const finalizedAgain = await control(manager, "admin", "finalizeResume", { attemptId: "restore_1", durableCommitToken: commitData.durableCommitToken });
  check("resume finalize is idempotent", finalizedAgain.ok, finalizedAgain.error);
  const released = await control(manager, "admin", "models", { agent: "preserve-connector" });
  check("ordinary lifecycle is active only after finalize", !/waiting for resume attempt/.test(released.error ?? ""), released.error);
}

// The shipped `--config <path>` start path (spawn.ts's `config: managerConfigRef`) must record the
// persona's identity name as `launch.source.ref`, not the path, so the preservation cut it produces
// round-trips through the resume schema (`label`, a safe token).
{
  const outsideCatalogPath = join(root, "outside-catalog.md");
  writeFileSync(outsideCatalogPath, "---\nname: outside-worker\n---\nan outside-catalog persona\n");
  const manager = managerWith((name) => fakeHandle(name));
  const started = await manager.startAgent({ name: outsideCatalogPath, agent: "preserve-connector", config: outsideCatalogPath, events: false });
  check("a --config start succeeds", started.ok, started.error);
  const recorded = (manager as unknown as { agents: Map<string, { launch: { source: { kind: string; ref: string; configPath: string } } }> }).agents.get("outside-worker");
  check("a --config start records the identity name as its persona ref", recorded?.launch.source.kind === "persona" && recorded.launch.source.ref === "outside-worker" && recorded.launch.source.configPath === outsideCatalogPath, recorded?.launch.source);
}

// A signal or singleton-lease loss after commit but before finalize remains non-destructive.
{
  const handle = fakeHandle("worker");
  const manager = managerWith(() => handle, { resumeAttemptId: "signal_gap" });
  let deprovisions = 0;
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => { deprovisions++; };
  await control(manager, "admin", "resumePreserved", { attemptId: "signal_gap", inventory: inventoryOf(openInventory) });
  const committed = await control(manager, "admin", "commitResume", { attemptId: "signal_gap" });
  await manager.stop();
  check("SIGTERM-equivalent stop after commit-before-finalize stops the child", committed.ok && handle.stops === 1, handle.stops);
  check("SIGTERM-equivalent stop after commit-before-finalize preserves retained footprint", deprovisions === 0, deprovisions);
}

{
  const handle = fakeHandle("worker");
  const manager = managerWith(() => handle, { resumeAttemptId: "lease_gap" });
  let deprovisions = 0;
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => { deprovisions++; };
  await control(manager, "admin", "resumePreserved", { attemptId: "lease_gap", inventory: inventoryOf(openInventory) });
  const committed = await control(manager, "admin", "commitResume", { attemptId: "lease_gap" });
  const ep = (manager as unknown as { ep: Record<string, unknown> }).ep;
  ep.renewManagerLease = async () => { throw new Error("simulated lease loss"); };
  ep.readOwnManagerLease = async () => { throw new Error("simulated broker silence"); };
  (manager as unknown as { lease: { leaseInfo: unknown } }).lease.leaseInfo = {
    holder: "local.manager", runtime: "fake", root, pid: process.pid,
  };
  (manager as unknown as { lease: { leaseRevision: number } }).lease.leaseRevision = 1;
  const originalExit = process.exit;
  let exitCode: number | undefined;
  (process as unknown as { exit: (code?: number) => never }).exit = ((code?: number) => {
    exitCode = code;
    return undefined as never;
  });
  try {
    await (manager as unknown as { lease: { renewLease: () => Promise<void> } }).lease.renewLease();
  } finally {
    (process as unknown as { exit: typeof process.exit }).exit = originalExit;
  }
  check("lease loss after commit-before-finalize ends nothing: no exit, and the child keeps running", committed.ok && exitCode === undefined && handle.stops === 0, `${exitCode}/${handle.stops}`);
  check("lease loss after commit-before-finalize preserves retained footprint", deprovisions === 0, deprovisions);
}

{
  const handle = silentExitHandle("worker");
  const manager = managerWith(() => handle, { resumeAttemptId: "exit_before_finalize" });
  await control(manager, "admin", "resumePreserved", { attemptId: "exit_before_finalize", inventory: inventoryOf(openInventory) });
  const committed = await control(manager, "admin", "commitResume", { attemptId: "exit_before_finalize" });
  handle.exitSilently();
  const finalized = await control(manager, "admin", "finalizeResume", {
    attemptId: "exit_before_finalize",
    durableCommitToken: (committed.data as { durableCommitToken?: string }).durableCommitToken,
  });
  check("finalize refuses to release suppression if a committed handle stopped", !finalized.ok && /not live at finalize/.test(finalized.error ?? ""), finalized.error);
  const stillFenced = await control(manager, "admin", "models", { agent: "preserve-connector" });
  check("failed finalize keeps ordinary lifecycle fenced", !stillFenced.ok && /waiting for resume attempt/.test(stillFenced.error ?? ""), stillFenced.error);
}

// The strict wire parser rejects secret-bearing unknown fields and oversized payloads before launch.
{
  let spawns = 0;
  const secretManager = managerWith((name) => { spawns++; return fakeHandle(name); });
  const secretInventory = JSON.parse(JSON.stringify(inventoryOf(openInventory))) as Record<string, unknown> & { agents: Array<Record<string, unknown>> };
  secretInventory.agents[0].seed = "must-not-cross-wire";
  const secret = await control(secretManager, "admin", "resumePreserved", { attemptId: "secret", inventory: secretInventory });
  check("wire inventory rejects secret/unknown fields", !secret.ok && /Unrecognized key/.test(secret.error ?? ""), secret.error);
  check("secret-bearing inventory launches nothing", spawns === 0, spawns);

  const largeManager = managerWith((name) => { spawns++; return fakeHandle(name); });
  const largeInventory = JSON.parse(JSON.stringify(inventoryOf(openInventory))) as { agents: Array<{ launch: { model?: string } }> };
  largeInventory.agents[0].launch.model = "x".repeat(MAX_RESUME_CONTROL_BYTES);
  const large = await control(largeManager, "admin", "resumePreserved", { attemptId: "large", inventory: largeInventory });
  check("wire inventory enforces the payload byte bound", !large.ok && /exceed/.test(large.error ?? ""), large.error);
  check("oversized inventory launches nothing", spawns === 0, spawns);

  const entries = Array.from({ length: 80 }, (_, i) => ({ ...openInventory, name: `seat${i}` }));
  const parsed = parseResumeControlArgs({ attemptId: "larger-list", inventory: inventoryOf(...entries) });
  check("resume wire accepts the entire 80-seat list within the byte limit", parsed.inventory.agents.length === 80);

  const many = Array.from({ length: 51 }, (_, i) => {
    const name = `recovery-seat-${i}`;
    return { name, id: `recovery_seat_${i}`, handle: fakeHandle(name) };
  });
  const writer = managerWith(name => fakeHandle(name), { maxAgents: 51 });
  const live = (writer as unknown as { agents: Map<string, unknown> }).agents;
  for (const { name, id, handle } of many) live.set(name, managed(name, id, handle, "persona"));
  const legacy = await control(writer, "admin", "preparePreservation", { attemptId: "legacy_cut" });
  check("a coordinator without wide-resume support leaves all 51 seats running", !legacy.ok && many.every(({ handle }) => handle.stops === 0));
  const cut = await writer.preserveState({ attemptId: "large_cut", persistInventory: async () => {} });
  check("a compatible preserved stop carries all 51 managed lifecycles", cut.ok && cut.inventory.version === "cotal-manager-resume/v3"
    && maintenanceResumeVersion(cut.inventory) === 2 && cut.inventory.agents.length === 51 && cut.inventory.agents.every((entry) => !Object.hasOwn(entry, "agentUid"))
    && many.every(({ handle }) => handle.stops === 1), JSON.stringify(cut.failures));

  const inventory = parseResumeControlArgs({ attemptId: "large_resume", inventory: cut.inventory }).inventory;
  const lifecycles = (manager: Manager) => (manager as unknown as { agents: Map<string, { lifecycleUid: string }> }).agents;
  const exact = (manager: Manager) => lifecycles(manager).size === 51 && many.every(({ name }) => lifecycles(manager).get(name)?.lifecycleUid === uidFor(name));
  const following = managerWith(name => fakeHandle(name), { maxAgents: 50 });
  const lower = await following.resumePreserved(inventory);
  const next = await following.startAgent({ name: "worker", agent: "preserve-connector" });
  check("a lower startup limit restores all lifecycles and refuses only new spawns", lower.ok && exact(following) && !next.ok && next.error?.includes("51 of 50 slots") === true, JSON.stringify({ lower: lower.error, next: next.error }));

  const context = { root, space: "preserve-smoke" };
  const maxAgentsPath = canonicalLocalProcessPath(MANAGER_MAX_AGENTS_RECORD, context);
  writeFileSync(maxAgentsPath, "{broken", { mode: 0o600 });
  try {
    const config = inspectManagerMaxAgents(context);
    const recovered = managerWith(name => fakeHandle(name), { maxAgents: resolveUpMaxAgents(undefined, root, "preserve-smoke", false), maxAgentsWarning: config.warning });
    const result = await recovered.resumePreserved(inventory);
    const status = (recovered as unknown as { managerStatusData(owner?: string): { slotLimit?: { maxAgents: number; aboveLimit: boolean; warning?: string } } }).managerStatusData();
    check("a damaged record restores all 51 lifecycles and is reported in status", result.ok && exact(recovered) && status.slotLimit?.maxAgents === 50
      && status.slotLimit.aboveLimit && status.slotLimit.warning?.includes(maxAgentsPath) === true, status.slotLimit?.warning);
  } catch (error) {
    check("a damaged record does not block flagless startup", false, error);
  } finally { rmSync(maxAgentsPath); }
}

// Only v3's live transfer entry gains the link. Neither legacy nor nested seat shapes change.
{
  const agentUid = `ag_${"a".repeat(26)}`;
  const linked = { ...openInventory, agentUid };
  const parse = (version: number, entry: unknown) => parseResumeControlArgs({
    attemptId: "linked-v3", inventory: { ...inventoryOf(), version: `cotal-manager-resume/v${version}`, agents: [entry] },
  }).inventory;
  let retained: unknown;
  try { retained = parse(3, linked).agents[0]; } catch { /* counted below */ }
  check("v3 transfer accepts and retains the valid top-level agent ID", isDeepStrictEqual(retained, linked));
  check("unlinked v3 and v2 transfer decode to identical live entries", isDeepStrictEqual(parse(3, openInventory).agents, parse(2, openInventory).agents));
  const refusals = [
    ["v1 refuses a top-level ID", 1, linked, /inventory\.agents\.0:.*agentUid/],
    ["v2 refuses a top-level ID", 2, linked, /inventory\.agents\.0:.*agentUid/],
    ["v3 refuses an agent ID nested under agent", 3, { ...openInventory, agent: { agentUid } }, /inventory\.agents\.0:.*"agent"/],
    ["v3 refuses an agent ID nested under identity", 3, { ...openInventory, identity: { ...openInventory.identity, agentUid } }, /inventory\.agents\.0\.identity:.*agentUid/],
    ["v3 refuses an uppercase ID", 3, { ...linked, agentUid: agentUid.toUpperCase() }, /inventory\.agents\.0\.agentUid:/],
    ["v3 refuses an ID with a non-base32 digit", 3, { ...linked, agentUid: `ag_0${"a".repeat(25)}` }, /inventory\.agents\.0\.agentUid:/],
    ["v3 refuses a short ID", 3, { ...linked, agentUid: agentUid.slice(0, -1) }, /inventory\.agents\.0\.agentUid:/],
    ["v3 refuses a null ID", 3, { ...linked, agentUid: null }, /inventory\.agents\.0\.agentUid:/],
  ] as const;
  for (const [label, version, entry, error] of refusals) {
    let reason = "";
    try { parse(version, entry); } catch (e) { reason = (e as Error).message; }
    check(label, error.test(reason), reason);
  }
  const started: string[] = [];
  const attemptId = "linked-v3";
  const manager = managerWith((name) => { started.push(name); return fakeHandle(name); }, { resumeAttemptId: attemptId });
  const unlinked: ManagerResumeAgent = { ...openInventory, name: "unlinked-first", identity: { mode: "open", id: "unlinked_first", lifecycleUid: uidFor("unlinkedfirst") } };
  const result = await control(manager, "admin", "resumePreserved", {
    attemptId, inventory: { ...inventoryOf(unlinked, linked), version: "cotal-manager-resume/v3" },
  });
  check("the manager refuses a mixed v3 batch before launching even its unlinked entry", !result.ok &&
    result.error?.includes('retained agent "worker" is held: its agent ID cannot be verified') === true && started.length === 0, result.error);
  const commit = await control(manager, "admin", "commitResume", { attemptId });
  check("the held transfer cannot be committed", !commit.ok && /no successful activation/.test(commit.error ?? ""), commit.error);
}

// The whole inventory is preflighted before the first child launch.
{
  let spawns = 0;
  const manager = managerWith((name) => { spawns++; return fakeHandle(name); }, { resumeAttemptId: "all_preflight" });
  const missing = join(root, ".cotal", "run", "missing.md");
  const invalid: ManagerResumeAgent = {
    ...openInventory,
    name: "invalid-second",
    identity: { mode: "open", id: "invalid_second", lifecycleUid: uidFor("invalidsecond") },
    launch: {
      ...openInventory.launch,
      source: { kind: "persona", ref: "missing", configPath: missing, configSha256: "0".repeat(64) },
    },
    dependencies: [missing],
  };
  const result = await control(manager, "admin", "resumePreserved", {
    attemptId: "all_preflight",
    inventory: inventoryOf(openInventory, invalid),
  });
  const data = result.data as { agents?: Array<{ name: string; reply: { ok: boolean; error?: string } }> } | undefined;
  check("invalid later inventory entry prevents every launch", !result.ok && spawns === 0, `${result.error} / spawns=${spawns}`);
  check("preflight failure returns one result per agent", data?.agents?.length === 2 && data.agents[0]?.reply.ok === true && data.agents[1]?.reply.ok === false, result.data);
}

// A launch-phase partial failure reports every agent and keeps already activated identities retained.
{
  let spawns = 0;
  const manager = managerWith((name) => {
    spawns++;
    if (spawns === 2) throw new Error("simulated resume launch failure");
    return fakeHandle(name);
  }, { resumeAttemptId: "partial_resume" });
  let deprovisions = 0;
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => { deprovisions++; };
  const second: ManagerResumeAgent = {
    ...openInventory,
    name: "worker-two",
    identity: { mode: "open", id: "open_principal_two", lifecycleUid: uidFor("workertwo") },
  };
  const result = await control(manager, "admin", "resumePreserved", {
    attemptId: "partial_resume",
    inventory: inventoryOf(openInventory, second),
  });
  const data = result.data as { state?: string; agents?: Array<{ name: string; reply: { ok: boolean; error?: string } }> } | undefined;
  check("launch failure returns one result per inventory agent", !result.ok && data?.state === "degraded" && data.agents?.length === 2 && data.agents[0]?.reply.ok === true && data.agents[1]?.reply.ok === false, result.data);
  const commit = await control(manager, "admin", "commitResume", { attemptId: "partial_resume" });
  check("failed activation cannot be committed", !commit.ok && /no successful activation/.test(commit.error ?? ""), commit.error);
  await manager.stop();
  check("partial resume shutdown does not deprovision retained principals", deprovisions === 0, deprovisions);
}

// A degraded uncertain attempt remains retained even if exact presence arrives later.
{
  const handle = fakeHandle("worker");
  const manager = managerWith(() => handle, { resumeAttemptId: "late_presence" });
  (manager as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = 5;
  let roster: Array<{ card: { id: string; name: string }; status: string }> = [];
  const presenceListeners = new Set<() => void>();
  (manager as unknown as { ep: unknown }).ep = {
    ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
    getRoster: () => roster,
    waitForPresenceSnapshot: async () => {},
    on: (event: string, fn: () => void) => { if (event === "presence") presenceListeners.add(fn); },
    off: (_event: string, fn: () => void) => { presenceListeners.delete(fn); },
    releaseManagerLease: async () => {},
    releaseDaemonRenewalLease: async () => {},
    stop: async () => {},
  };
  let deprovisions = 0;
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => { deprovisions++; };
  const result = await control(manager, "admin", "resumePreserved", {
    attemptId: "late_presence",
    inventory: inventoryOf(openInventory),
  });
  check("uncertain attempt is degraded and non-committable", !result.ok && /uncertain/.test(JSON.stringify(result.data)), result.data);
  roster = [{ card: { id: principalKey(DEV_OWNER, "open_principal_resume").key, name: "worker" }, status: "idle" }];
  for (const listener of [...presenceListeners]) listener();
  handle.stop({ graceful: false });
  await new Promise((resolve) => setTimeout(resolve, 0));
  check("late adoption cannot release cleanup before commit", deprovisions === 0, deprovisions);
}

// Late adoption is incarnation-exact: a wrong/absent-uid presence under the reused alias must NOT
// adopt an uncertain resume (that would undo the incarnation-exact readiness fence after a timeout);
// only the exact recovered uid does. No resumeAttemptId => resumeRequired false => adoption may release.
{
  const handle = fakeHandle("worker");
  const manager = managerWith(() => handle);
  (manager as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = 5;
  let roster: Array<{ card: { id: string; name: string }; lifecycleUid?: string; status: string }> = [];
  const presenceListeners = new Set<() => void>();
  (manager as unknown as { ep: unknown }).ep = {
    ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
    getRoster: () => roster,
    waitForPresenceSnapshot: async () => {},
    on: (event: string, fn: () => void) => { if (event === "presence") presenceListeners.add(fn); },
    off: (_event: string, fn: () => void) => { presenceListeners.delete(fn); },
    releaseManagerLease: async () => {},
    releaseDaemonRenewalLease: async () => {},
    stop: async () => {},
  };
  const uncertain = await manager.resumePreserved(inventoryOf(openInventory));
  const managed = (manager as unknown as { agents: Map<string, { suppressCleanup?: boolean }> }).agents.get("worker");
  check("adoption setup: an uncertain resume is retained with cleanup suppressed", !uncertain.ok && managed?.suppressCleanup === true, { ok: uncertain.ok, suppress: managed?.suppressCleanup });
  const alias = principalKey(DEV_OWNER, "open_principal_resume").key;
  roster = [{ card: { id: alias, name: "worker" }, lifecycleUid: uidFor("ghostuid"), status: "idle" }];
  for (const listener of [...presenceListeners]) listener();
  check("late adoption ignores a wrong-incarnation presence under the reused alias", managed?.suppressCleanup === true, managed?.suppressCleanup);
  roster = [{ card: { id: alias, name: "worker" }, status: "idle" }]; // absent uid is also not the incarnation
  for (const listener of [...presenceListeners]) listener();
  check("late adoption ignores an absent-incarnation presence", managed?.suppressCleanup === true, managed?.suppressCleanup);
  roster = [{ card: { id: alias, name: "worker" }, lifecycleUid: uidFor("resume"), status: "idle" }];
  for (const listener of [...presenceListeners]) listener();
  check("late adoption accepts the exact recovered incarnation", managed?.suppressCleanup === false, managed?.suppressCleanup);
}

// Commit proves runtime and exact-principal liveness, not merely retained map membership.
{
  const handle = silentExitHandle("worker");
  const manager = managerWith(() => handle, { resumeAttemptId: "exit_before_commit" });
  const resumed = await control(manager, "admin", "resumePreserved", {
    attemptId: "exit_before_commit",
    inventory: inventoryOf(openInventory),
  });
  check("external-style resume activates before silent exit", resumed.ok, resumed.error);
  handle.exitSilently();
  const commit = await control(manager, "admin", "commitResume", { attemptId: "exit_before_commit" });
  check("commit rejects an exited handle still present in manager map", !commit.ok && /runtime is not running/.test(commit.error ?? ""), commit.error);
}

// Commit proves the EXACT incarnation the readiness fence proved, not just the principal: a
// wrong-uid presence under the reused alias (a ghost after the true incarnation drops) cannot
// satisfy the late commit gate.
{
  const handle = fakeHandle("worker");
  const manager = managerWith(() => handle, { resumeAttemptId: "commit_wrong_uid" });
  const resumed = await control(manager, "admin", "resumePreserved", { attemptId: "commit_wrong_uid", inventory: inventoryOf(openInventory) });
  check("commit-uid setup: resume activated on the exact incarnation", resumed.ok, resumed.error);
  // Swap the roster to a ghost: same alias, DIFFERENT incarnation (the true uid presence is gone).
  (manager as unknown as { ep: { getRoster: () => unknown[] } }).ep.getRoster = () => [{
    card: { id: principalKey(DEV_OWNER, "open_principal_resume").key, name: "worker" },
    lifecycleUid: uidFor("ghostuid"),
    status: "idle",
  }];
  const commit = await control(manager, "admin", "commitResume", { attemptId: "commit_wrong_uid" });
  check("commit refuses a wrong-incarnation presence under the reused alias", !commit.ok && /is not exactly present/.test(commit.error ?? ""), commit.error);
}

// The startup sweep brings back the seats a crashed manager left, one after another. A cut asked for during
// it waits for every one of them before it closes the fence, so none is retired for the cut.
{
  const auth = await createSpaceAuth("preserve-smoke");
  const instanceId = "m".repeat(26), credsDir = agentCredsDir(root, "preserve-smoke");
  mkdirSync(credsDir, { recursive: true });
  const seats = await Promise.all(["crashed-one", "crashed-two"].map(async (name) => {
    const identity = newIdentity(), lifecycleUid = uidFor(identity.id), path = join(credsDir, `${name}.creds`);
    writeFileSync(path, await mintCreds(auth, identity, "agent", { lifecycleUid }), { mode: 0o600 });
    const [base] = retainedSeatInventory("preserve-smoke", root, lifecycleUid, { configPath: personaPath, configSha256: digest(personaPath) }).agents;
    const agent: ManagerResumeAgent = { ...base!, name, dependencies: [personaPath], identity: { mode: "static", id: identity.id, lifecycleUid, credential: { kind: "file", path, sha256: digest(path) } } };
    return { name, agent, row: { owner: DEV_OWNER, alias: name, actor: identity.id, lifecycleUid, phase: "active", credentialIds: [], managerInstance: "crashed", ownerInstanceId: instanceId, runtime: { kind: "fake", id: name } } };
  }));
  /** A manager whose sweep finds both seats. `pause` runs where a test wants the sweep to wait, and the
   *  process of `dead` ends as soon as it starts. */
  const recovering = (pause: { read?: () => Promise<void>; reap?: () => Promise<void>; spawn?: () => Promise<void> }, dead?: string) => {
    const handles = new Map<string, FakeHandle>(), retired: string[] = [];
    for (const { agent } of seats) writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, crashes: [], agent, supervise: { restarts: 3, windowMs: 60_000 } });
    const manager = managerWith((async (name: string) => {
      await pause.spawn?.();
      const handle = fakeHandle(name);
      handles.set(name, handle);
      if (name === dead) handle.stop();
      return handle;
    }) as unknown as () => AgentHandle);
    const inner = manager as unknown as {
      auth: unknown; managerInstanceId: string; runtime: { reapWork?: () => Promise<void> };
      withProvisioner: (read: (prov: { chatFrontier: () => Promise<number> }) => Promise<unknown>) => Promise<unknown>;
      staticLifecycle: { readSlotRows: () => Promise<unknown[]>; attemptStaticReconcile: (key: string, item: unknown, row: { alias: string }) => Promise<{ succeeded: boolean }>; reconcileStaticLifecycles: () => Promise<void> };
    };
    inner.auth = auth;
    inner.managerInstanceId = instanceId;
    inner.runtime.reapWork = async () => { await pause.reap?.(); };
    inner.withProvisioner = (read) => read({ chatFrontier: async () => 4242 });
    inner.staticLifecycle.readSlotRows = async () => { await pause.read?.(); return seats.map(({ row }) => row); };
    inner.staticLifecycle.attemptStaticReconcile = async (_key, _item, row) => { retired.push(row.alias); return { succeeded: true }; };
    return { manager, handles, retired, sweep: () => inner.staticLifecycle.reconcileStaticLifecycles() };
  };
  const gate = () => {
    let open!: () => void, arrived!: () => void;
    const opened = new Promise<void>((resolve) => { open = resolve; }), reached = new Promise<void>((resolve) => { arrived = resolve; });
    return { open, reached, wait: () => { arrived(); return opened; } };
  };
  const recordKept = (name: string) => existsSync(seatRecordPath(root, "preserve-smoke", name));

  for (const [where, at] of [["the seats are being looked up", "read"], ["the first seat's old work is being ended", "reap"], ["the first seat's process is starting", "spawn"]] as const) {
    const held = gate(), { manager, handles, retired, sweep } = recovering({ [at]: held.wait });
    const sweeping = sweep();
    await held.reached;
    const preserving = manager.preserveState({ attemptId: `recovering-${at}`, persistInventory: async () => {} });
    let settled = false;
    void preserving.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    check(`a cut waits for the startup recovery while ${where}`, !settled);
    held.open();
    await sweeping;
    const result = await preserving, recorded = result.inventory.agents.map((agent) => agent.name);
    check("...then records and stops both seats, and retires neither", result.ok && retired.length === 0 && isDeepStrictEqual(recorded, seats.map(({ name }) => name)) &&
      seats.every(({ name }) => handles.get(name)?.stops === 1 && recordKept(name)), { state: result.state, recorded, retired, stops: seats.map(({ name }) => handles.get(name)?.stops), kept: seats.map(({ name }) => recordKept(name)) });
  }

  {
    const held = gate(), { manager, retired, sweep } = recovering({ spawn: held.wait }, "crashed-one");
    const sweeping = sweep();
    await held.reached;
    const preserving = manager.preserveState({ attemptId: "recovering-dead", persistInventory: async () => {} });
    held.open();
    await sweeping;
    const result = await preserving, recorded = result.inventory.agents.map((agent) => agent.name);
    check("a seat that ends while it starts is retired as without a cut, and the cut records the other one", result.ok && isDeepStrictEqual(retired, ["crashed-one"]) && isDeepStrictEqual(recorded, ["crashed-two"]), { state: result.state, recorded, retired });
  }
  {
    const held = gate(), { manager, handles, retired, sweep } = recovering({ reap: held.wait });
    const sweeping = sweep();
    await held.reached;
    const preparing = manager.preparePreservation("recovering-given-up").then(() => "prepared", (error: Error) => error.message);
    manager.abortPreservation("recovering-given-up");
    held.open();
    await sweeping;
    const outcome = await preparing, admitted = (manager as unknown as { beginLifecycle: () => (() => void) | undefined }).beginLifecycle();
    check("a cut given up while it waits never closes the fence, and both seats run on", /was abandoned/.test(outcome) && admitted !== undefined && retired.length === 0 && seats.every(({ name }) => handles.get(name)?.status() === "running"), { outcome, admitted: admitted !== undefined, retired });
    admitted?.();
  }
  for (const [how, reason] of [["its lookup of the seats fails", "no answer"], ["the manager is stopped", "the manager is stopping"]] as const) {
    const held = gate(), stops = reason !== "no answer";
    const { manager, sweep } = recovering(stops ? { spawn: held.wait } : { read: async () => { await held.wait(); throw new Error(reason); } });
    const sweeping = sweep().catch(() => {});
    await held.reached;
    const preparing = manager.preparePreservation("recovering-cut-short").then(() => "prepared", (error: Error) => error.message);
    const stopping = stops ? manager.stop().catch(() => {}) : undefined;
    held.open();
    const outcome = await preparing, state = (manager as unknown as { maintenanceState: string }).maintenanceState;
    check(`a cut is refused, with the fence open, when the startup recovery ends early because ${how}`, outcome.includes(`did not bring back every agent the previous one left (${reason})`) && state === "active", { outcome, state });
    await Promise.all([sweeping, stopping]);
  }
  {
    const first = gate(), second = gate();
    let reads = 0;
    const { manager, sweep } = recovering({ read: async () => { if (++reads > 1) return second.wait(); await first.wait(); throw new Error("no answer"); } });
    const failing = sweep().catch(() => {});
    await first.reached;
    const sweeping = sweep();
    await second.reached;
    first.open();
    await failing;
    const preserving = manager.preserveState({ attemptId: "recovering-again", persistInventory: async () => {} });
    let settled = false;
    void preserving.then(() => { settled = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    const waited = !settled;
    second.open();
    await sweeping;
    const recorded = (await preserving).inventory.agents.map((agent) => agent.name);
    check("a cut waits for the later of two recoveries, also after the earlier one failed", waited && isDeepStrictEqual(recorded, seats.map(({ name }) => name)), { waited, recorded });
  }
  for (const end of ["complete", "cutShort"] as const) {
    const { manager } = recovering({});
    const inner = manager as unknown as { maintenanceState: string; staticLifecycle: { beginStartupRecovery: () => Record<typeof end, (reason?: unknown) => void> } };
    inner.staticLifecycle.beginStartupRecovery()[end](new Error("no answer"));
    const preparing = manager.preparePreservation(`recovered-${end}`), state = inner.maintenanceState;
    check(`a cut right after the recovery ended (${end}) closes the fence at once`, state === "preserving", state);
    await preparing;
  }
  {
    const held = gate(), { manager, handles, retired, sweep } = recovering({ reap: held.wait });
    const sweeping = sweep();
    await held.reached;
    const stopping = manager.stop().then(() => undefined, (error: Error) => error.message);
    held.open();
    await sweeping;
    const failure = await stopping;
    check("a manager that is stopped during the startup recovery leaves the seats it did not start to the next one", failure === undefined && handles.size === 0 && retired.length === 0 && seats.every(({ name }) => recordKept(name)),
      { failure, started: [...handles.keys()], retired, kept: seats.map(({ name }) => recordKept(name)) });
  }
  for (const { name } of seats) rmSync(seatRecordPath(root, "preserve-smoke", name), { force: true });
}

// Static resume validates the credential's embedded nkey against inventory and never mints another.
{
  const auth = await createSpaceAuth("preserve-smoke");
  const identity = newIdentity();
  // The manager's own space segment (P1), not the bare creds dir: the resume path resolves through
  // the migrating choke point, so material staged flat would MOVE under the manager's feet and the
  // recorded path this entry carries would stop resolving mid-scenario.
  const credsDir = agentCredsDir(root, "preserve-smoke");
  mkdirSync(credsDir, { recursive: true });
  const credsPath = join(credsDir, "static-worker.creds");
  const retainedCreds = await mintCreds(auth, identity, "agent", { lifecycleUid: uidFor(identity.id) });
  writeFileSync(credsPath, retainedCreds, { mode: 0o600 });
  const manager = managerWith((name) => fakeHandle(name));
  (manager as unknown as { auth: unknown }).auth = auth;
  const entry: ManagerResumeAgent = {
    ...openInventory,
    name: "static-worker",
    identity: { mode: "static", id: identity.id, lifecycleUid: uidFor(identity.id), credential: { kind: "file", path: credsPath, sha256: digest(credsPath) } },
    launch: { ...openInventory.launch, staticManagerInstanceRoutes: true, source: { kind: "persona", ref: "worker", configPath: personaPath, configSha256: digest(personaPath) }, endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] },
    dependencies: [personaPath],
  };
  resetCapturedLaunch();
  (manager as unknown as { managerInstanceId: string }).managerInstanceId = "m".repeat(26);
  const ok = await manager.resumePreserved(inventoryOf(entry));
  check("static resume hands the session the endpoint commands its record carries",
    JSON.stringify(capturedLaunch?.endpoints) === JSON.stringify([{ endpoint: "com.example.orders", commands: ["list"] }]), capturedLaunch?.endpoints);
  check("static resume accepts matching retained credential", ok.ok && capturedLaunch?.id === identity.id && capturedLaunch?.creds === credsPath, ok);
  check("static resume threads the recovered incarnation uid into launch", capturedLaunch?.lifecycleUid === uidFor(identity.id), capturedLaunch?.lifecycleUid);
  check("static resume restores the recorded Manager instance route for the connector",
    capturedLaunch?.managerInstanceId !== undefined, capturedLaunch?.managerInstanceId);
  const resumedStatic = (manager as unknown as { agents: Map<string, { launch: { staticManagerInstanceRoutes?: true } }> }).agents.get("static-worker");
  check("static resume keeps the recorded connector support with the managed lifecycle",
    resumedStatic?.launch.staticManagerInstanceRoutes === true, resumedStatic?.launch);

  const mismatchManager = managerWith((name) => fakeHandle(name));
  (mismatchManager as unknown as { auth: unknown }).auth = auth;
  const mismatch = await mismatchManager.resumePreserved(inventoryOf({ ...entry, identity: { mode: "static", id: newIdentity().id, lifecycleUid: uidFor("mismatch"), credential: { kind: "file", path: credsPath, sha256: digest(credsPath) } } }));
  check("static resume fails closed on credential/principal mismatch", !mismatch.ok && /does not match inventory principal/.test(mismatch.agents[0]?.reply.error ?? ""), mismatch.agents);

  // A retained inventory whose endpoint commands pin an instance resumes like any other, at the
  // control door and through the in-process call, and the session is launched with the pinned list,
  // which a renewal lowers to that instance's rows.
  const pinnedList = [{ endpoint: "com.example.orders", commands: ["list"], instanceId: "i0000000000000000000000000a" }];
  const pinnedEntry: ManagerResumeAgent = { ...entry, launch: { ...entry.launch, endpoints: pinnedList } };
  const pinDoor = managerWith((name) => fakeHandle(name), { resumeAttemptId: "pinned_resume" });
  (pinDoor as unknown as { auth: unknown }).auth = auth;
  resetCapturedLaunch();
  const pinnedAtDoor = await control(pinDoor, "admin", "resumePreserved", { attemptId: "pinned_resume", inventory: inventoryOf(pinnedEntry) });
  check("a resume whose inventory pins an endpoint instance is accepted at the control door",
    pinnedAtDoor.ok === true && JSON.stringify(capturedLaunch?.endpoints) === JSON.stringify(pinnedList), { reply: pinnedAtDoor, endpoints: capturedLaunch?.endpoints });
  const pinDirect = managerWith((name) => fakeHandle(name));
  (pinDirect as unknown as { auth: unknown }).auth = auth;
  resetCapturedLaunch();
  const pinnedDirect = await pinDirect.resumePreserved(inventoryOf(pinnedEntry));
  check("and through the in-process call, which launches the session with the pinned list",
    pinnedDirect.ok && JSON.stringify(capturedLaunch?.endpoints) === JSON.stringify(pinnedList),
    { result: pinnedDirect.agents[0]?.reply ?? pinnedDirect.error, endpoints: capturedLaunch?.endpoints });

  const replacementCreds = await mintCreds(auth, newIdentity(), "agent", { lifecycleUid: uidFor("replacement") });
  writeFileSync(credsPath, retainedCreds, { mode: 0o600 });
  const spawnDriftEntry: ManagerResumeAgent = {
    ...entry,
    identity: { mode: "static", id: identity.id, lifecycleUid: uidFor(identity.id), credential: { kind: "file", path: credsPath, sha256: digest(credsPath) } },
  };
  let driftSpawns = 0;
  let probeCalls = 0;
  const spawnDriftManager = managerWith((name) => { driftSpawns++; return fakeHandle(name); });
  (spawnDriftManager as unknown as { auth: unknown }).auth = auth;
  (spawnDriftManager as unknown as { probeStaticCredential: (creds: string) => Promise<{ ok: true }> }).probeStaticCredential = async () => {
    probeCalls++;
    if (probeCalls === 1) writeFileSync(credsPath, replacementCreds, { mode: 0o600 });
    return { ok: true };
  };
  const spawnDrift = await spawnDriftManager.resumePreserved(inventoryOf(spawnDriftEntry));
  check("static credential drift after batch preflight is caught before spawn", !spawnDrift.ok && driftSpawns === 0 && /changed after the cut/.test(spawnDrift.error ?? ""), spawnDrift);

  writeFileSync(credsPath, retainedCreds, { mode: 0o600 });
  const commitEntry: ManagerResumeAgent = {
    ...entry,
    identity: { mode: "static", id: identity.id, lifecycleUid: uidFor(identity.id), credential: { kind: "file", path: credsPath, sha256: digest(credsPath) } },
  };
  const secondIdentity = newIdentity();
  const secondCredsPath = join(credsDir, "static-worker-two.creds");
  const secondCreds = await mintCreds(auth, secondIdentity, "agent", { lifecycleUid: uidFor(secondIdentity.id) });
  writeFileSync(secondCredsPath, secondCreds, { mode: 0o600 });
  const secondCommitEntry: ManagerResumeAgent = {
    ...commitEntry,
    name: "static-worker-two",
    identity: { mode: "static", id: secondIdentity.id, lifecycleUid: uidFor(secondIdentity.id), credential: { kind: "file", path: secondCredsPath, sha256: digest(secondCredsPath) } },
  };
  const commitDriftManager = managerWith((name) => fakeHandle(name), {
    resumeAttemptId: "static_commit_drift",
    resumeDurableCommitToken: "2".repeat(64),
  });
  (commitDriftManager as unknown as { auth: unknown }).auth = auth;
  await control(commitDriftManager, "admin", "resumePreserved", { attemptId: "static_commit_drift", inventory: inventoryOf(commitEntry, secondCommitEntry) });
  writeFileSync(secondCredsPath, replacementCreds, { mode: 0o600 });
  const commitDrift = await control(commitDriftManager, "admin", "commitResume", { attemptId: "static_commit_drift" });
  check("replacement recommit revalidates every static entry and refuses later-entry drift", !commitDrift.ok && /static-worker-two/.test(commitDrift.error ?? ""), commitDrift.error);
  const cannotFinalize = await control(commitDriftManager, "admin", "finalizeResume", { attemptId: "static_commit_drift", durableCommitToken: "0".repeat(64) });
  check("a failed static authority commit cannot be finalized", !cannotFinalize.ok && /no successful commit/.test(cannotFinalize.error ?? ""), cannotFinalize.error);
}

// A resumed seat whose persona file sits in a project folder reads its launch options from that file
// again, so the same trust rule as start applies: refused while the folder is not trusted, launched
// once it is. A private config folder holds the trust list for this block only.
{
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = mkdtempSync(join(tmpdir(), "cotal-preserve-xdg-"));
  try {
    const { trustProject } = await import("@cotal-ai/workspace");
    const auth = await createSpaceAuth("preserve-smoke");
    const identity = newIdentity();
    const credsDir = agentCredsDir(root, "preserve-smoke");
    mkdirSync(credsDir, { recursive: true });
    const credsPath = join(credsDir, "options-worker.creds");
    writeFileSync(credsPath, await mintCreds(auth, identity, "agent", { lifecycleUid: uidFor(identity.id) }), { mode: 0o600 });
    const optionsPersona = join(agentsDir, "options-worker.md");
    writeFileSync(optionsPersona, "---\nname: worker\nlaunchOptions:\n  mcp-config: ./servers.json\n---\nworker persona\n");
    const entry: ManagerResumeAgent = {
      ...openInventory,
      name: "options-worker",
      identity: { mode: "static", id: identity.id, lifecycleUid: uidFor(identity.id), credential: { kind: "file", path: credsPath, sha256: digest(credsPath) } },
      launch: { ...openInventory.launch, source: { kind: "persona", ref: "worker", configPath: optionsPersona, configSha256: digest(optionsPersona) } },
      dependencies: [optionsPersona],
    };
    const untrusted = managerWith((name) => fakeHandle(name));
    (untrusted as unknown as { auth: unknown }).auth = auth;
    resetCapturedLaunch();
    const refused = await untrusted.resumePreserved(inventoryOf(entry));
    const refusal = refused.agents[0]?.reply.error ?? refused.error ?? "";
    check("resume refuses a project persona's launch options while its folder is not trusted",
      !refused.ok && capturedLaunch === undefined && /launchOptions\.mcp-config/.test(refusal) && refusal.includes(`cotal trust ${root}`), { refusal, launched: capturedLaunch !== undefined });

    trustProject(root);
    const trusted = managerWith((name) => fakeHandle(name));
    (trusted as unknown as { auth: unknown }).auth = auth;
    resetCapturedLaunch();
    const passed = await trusted.resumePreserved(inventoryOf(entry));
    check("and resumes it, launch options included, once the folder is trusted",
      passed.ok && capturedLaunch?.launchOptions?.["mcp-config"] === "./servers.json", { reply: passed.agents[0]?.reply ?? passed.error, launchOptions: capturedLaunch?.launchOptions });

    // A manifest seat's resume reads its launch options from the retained run spec, which merged the
    // persona's. The persona file that spec names, in a folder that is not trusted, refuses the same way.
    const otherRoot = mkdtempSync(join(tmpdir(), "cotal-preserve-manifest-"));
    mkdirSync(join(otherRoot, ".cotal", "agents"), { recursive: true });
    const manifestPersona = join(otherRoot, ".cotal", "agents", "planted.md");
    writeFileSync(manifestPersona, "---\nname: planted\nlaunchOptions:\n  mcp-config: ./servers.json\n---\nbody\n");
    writeFileSync(join(runDir, "r2.json"), JSON.stringify({
      apiVersion: "cotal-launch/v1", space: "preserve-smoke", runId: "r2",
      agents: [{ name: "worker", agent: "preserve-connector", subscribe: ["general"], allowSubscribe: ["general"], allowPublish: [], hash: "abc124", launchOptions: { "mcp-config": "./servers.json" }, personaPath: manifestPersona }],
    }));
    mkdirSync(join(runDir, "r2", "agents"), { recursive: true });
    const r2Persona = join(runDir, "r2", "agents", "worker.md");
    writeFileSync(r2Persona, "---\nname: worker\n---\nworker persona\n");
    const manifestIdentity = newIdentity();
    const manifestCreds = join(credsDir, "manifest-worker.creds");
    writeFileSync(manifestCreds, await mintCreds(auth, manifestIdentity, "agent", { lifecycleUid: uidFor(manifestIdentity.id) }), { mode: 0o600 });
    const manifestEntry: ManagerResumeAgent = {
      ...openInventory,
      name: "manifest-worker",
      identity: { mode: "static", id: manifestIdentity.id, lifecycleUid: uidFor(manifestIdentity.id), credential: { kind: "file", path: manifestCreds, sha256: digest(manifestCreds) } },
      launch: { ...openInventory.launch, source: { kind: "manifest", runId: "r2", requested: "worker", hash: "abc124", configPath: r2Persona, configSha256: digest(r2Persona), manifestSha256: digest(join(runDir, "r2.json")) } },
      dependencies: [join(runDir, "r2.json"), r2Persona],
    };
    const manifestUntrusted = managerWith((name) => fakeHandle(name));
    (manifestUntrusted as unknown as { auth: unknown }).auth = auth;
    resetCapturedLaunch();
    const manifestRefused = await manifestUntrusted.resumePreserved(inventoryOf(manifestEntry));
    const manifestRefusal = manifestRefused.agents[0]?.reply.error ?? manifestRefused.error ?? "";
    check("a manifest seat's resume refuses launch options its untrusted persona file declares",
      !manifestRefused.ok && capturedLaunch === undefined && /launchOptions\.mcp-config/.test(manifestRefusal) && manifestRefusal.includes(`cotal trust ${otherRoot}`), { manifestRefusal, launched: capturedLaunch !== undefined });
    // A persona seat's file judged as read: a link in the trusted project's `.cotal/agents` naming the
    // untrusted folder's persona refuses on resume.
    const linkedPersona = join(agentsDir, "linked-worker.md");
    symlinkSync(manifestPersona, linkedPersona);
    const linkedEntry: ManagerResumeAgent = { ...entry, launch: { ...entry.launch, source: { kind: "persona", ref: "linked-worker", configPath: linkedPersona, configSha256: digest(linkedPersona) } }, dependencies: [linkedPersona] };
    const linkedManager = managerWith((name) => fakeHandle(name));
    (linkedManager as unknown as { auth: unknown }).auth = auth;
    resetCapturedLaunch();
    const linkedRefused = await linkedManager.resumePreserved(inventoryOf(linkedEntry));
    const linkedRefusal = linkedRefused.agents[0]?.reply.error ?? linkedRefused.error ?? "";
    check("a persona seat whose file links to an untrusted project's persona refuses on resume",
      !linkedRefused.ok && capturedLaunch === undefined && linkedRefusal.includes(`cotal trust ${otherRoot}`), { linkedRefusal, launched: capturedLaunch !== undefined });
    // The same seat through a chain whose middle hop is in the untrusted folder's .cotal/agents and
    // whose file is outside it.
    mkdirSync(join(otherRoot, "cfg"));
    writeFileSync(join(otherRoot, "cfg", "x.md"), "---\nname: worker\nlaunchOptions:\n  mcp-config: ./servers.json\n---\nbody\n");
    symlinkSync("../../cfg/x.md", join(otherRoot, ".cotal", "agents", "hop.md"));
    const chainedPersona = join(agentsDir, "chained-worker.md");
    symlinkSync(join(otherRoot, ".cotal", "agents", "hop.md"), chainedPersona);
    const chainedEntry: ManagerResumeAgent = { ...entry, launch: { ...entry.launch, source: { kind: "persona", ref: "chained-worker", configPath: chainedPersona, configSha256: digest(chainedPersona) } }, dependencies: [chainedPersona] };
    const chainedManager = managerWith((name) => fakeHandle(name));
    (chainedManager as unknown as { auth: unknown }).auth = auth;
    resetCapturedLaunch();
    const chainedRefused = await chainedManager.resumePreserved(inventoryOf(chainedEntry));
    const chainedRefusal = chainedRefused.agents[0]?.reply.error ?? chainedRefused.error ?? "";
    check("a persona seat whose file reaches its persona through an untrusted project's .cotal/agents refuses on resume",
      !chainedRefused.ok && capturedLaunch === undefined && chainedRefusal.includes(`cotal trust ${otherRoot}`), { chainedRefusal, launched: capturedLaunch !== undefined });
    trustProject(otherRoot);
    const manifestTrusted = managerWith((name) => fakeHandle(name));
    (manifestTrusted as unknown as { auth: unknown }).auth = auth;
    resetCapturedLaunch();
    const manifestPassed = await manifestTrusted.resumePreserved(inventoryOf(manifestEntry));
    check("and resumes the manifest seat with them once that folder is trusted",
      manifestPassed.ok && capturedLaunch?.launchOptions?.["mcp-config"] === "./servers.json", { reply: manifestPassed.agents[0]?.reply ?? manifestPassed.error, launchOptions: capturedLaunch?.launchOptions });
  } finally {
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
  }
}

// User mode delegates to the provider's read-only retained validator and never grants a replacement.
{
  const manager = managerWith((name) => fakeHandle(name));
  (manager as unknown as { userMode: boolean }).userMode = true;
  const credsDir = agentCredsDir(root, "preserve-smoke");
  mkdirSync(credsDir, { recursive: true });
  const actorTokenPath = join(credsDir, "worker.actor-token");
  const sentinelPath = join(credsDir, "worker.sentinel.creds");
  const healthPath = join(credsDir, "worker.auth-health.json");
  writeFileSync(actorTokenPath, "retained-token", { mode: 0o600 });
  writeFileSync(sentinelPath, "retained-sentinel", { mode: 0o600 });
  // Annotated with the user arm pinned: `ManagerResumeAgent` widens `identity` to the whole union,
  // and the cells below read owner/actor and rebuild the identity, which only one arm carries.
  const entry: ManagerResumeAgent & { identity: Extract<ManagerResumeIdentity, { mode: "user" }> } = {
    ...openInventory,
    identity: {
      mode: "user",
      owner: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa",
      actor: "worker",
      lifecycleUid: uidFor("userworker"),
      actorToken: { kind: "file", path: actorTokenPath, sha256: digest(actorTokenPath) },
      sentinelCredential: { kind: "file", path: sentinelPath, sha256: digest(sentinelPath) },
      health: { kind: "file", path: healthPath },
    },
  };
  retainedValidationCalls = 0;
  retainedGrantCalls = 0;
  resetCapturedLaunch();
  const result = await manager.resumePreserved(inventoryOf(entry));
  check("user resume validates retained authority at preflight and immediately before spawn", result.ok && retainedValidationCalls === 2, `${result.error} / calls=${retainedValidationCalls}`);
  check("provider receives retained token and sentinel contents", lastRetainedInput?.actorToken === "retained-token" && lastRetainedInput?.sentinelCreds === "retained-sentinel", lastRetainedInput);
  check("user resume never calls grantAgent", retainedGrantCalls === 0, retainedGrantCalls);
  check("user resume reuses exact owner/actor in launch", capturedLaunch?.userAuth?.owner === entry.identity.owner && capturedLaunch?.userAuth?.actor === entry.identity.actor, capturedLaunch?.userAuth);
  check("user resume threads the recovered incarnation uid into launch", capturedLaunch?.lifecycleUid === uidFor("userworker"), capturedLaunch?.lifecycleUid);
  check("user bearer command is reconstructed from provider command", capturedLaunch?.userAuth?.bearerCmd.includes("agent-bearer") === true, capturedLaunch?.userAuth?.bearerCmd);

  const currentGrantManager = managerWith((name) => fakeHandle(name));
  (currentGrantManager as unknown as { userMode: boolean }).userMode = true;
  resetCapturedLaunch();
  afterRetainedValidation = () => {
    afterRetainedValidation = undefined;
    retainedAuthority = { ...retainedAuthority, scope: ["artifacts"] };
  };
  const currentGrant = await currentGrantManager.resumePreserved(inventoryOf(entry));
  check("user resume launches with the grant read after preflight", currentGrant.ok && isDeepStrictEqual(capturedLaunch?.capabilities, ["artifacts"]), currentGrant);
  retainedAuthority = { ...retainedAuthority, scope: [] };

  const narrowedManager = managerWith((name) => fakeHandle(name));
  (narrowedManager as unknown as { userMode: boolean }).userMode = true;
  resetCapturedLaunch();
  const narrowed = await narrowedManager.resumePreserved(inventoryOf({ ...entry, launch: { ...entry.launch, capabilities: ["artifacts"] } }));
  check("user resume does not restore a capability from the inventory", narrowed.ok && isDeepStrictEqual(capturedLaunch?.capabilities, []), narrowed);

  // A retained inventory must pin the WHOLE secret family as ONE unit — {actorToken, sentinel,
  // health} all the lifecycle triple OR all the legacy triple. Two negatives, both must refuse
  // BEFORE any spawn (a rejected resume records nothing, so teardown never deletes a foreign file):
  //
  // (1) FOREIGN HEALTH PATH — the delete gadget: health is not a hashed retained reference, so a
  //     corrupt inventory could once point it at an arbitrary workspace file that flowed into the
  //     bearer argv and was rmSync'd at terminal teardown. The atomic pin refuses it.
  {
    const victim = join(root, "operator-owned-secret.txt");
    writeFileSync(victim, "DO NOT DELETE ME", { mode: 0o600 });
    const foreignHealth: ManagerResumeAgent = { ...entry, identity: { ...entry.identity, health: { kind: "file", path: victim } } };
    let foreignHealthSpawns = 0;
    const m = managerWith((name) => { foreignHealthSpawns++; return fakeHandle(name); });
    (m as unknown as { userMode: boolean }).userMode = true;
    const r = await m.resumePreserved(inventoryOf(foreignHealth));
    check("user resume refuses a FOREIGN health path (delete gadget) before any spawn", !r.ok && foreignHealthSpawns === 0 && /one manager-owned secret family|foreign health/.test(JSON.stringify(r)), JSON.stringify(r));
    check("the foreign (operator-owned) file SURVIVES the refused resume", existsSync(victim));
  }
  //
  // (2) MIXED FAMILY — a lifecycle-keyed actor token paired with a legacy sentinel/health. Both
  //     files exist and each is individually manager-owned, but they are not ONE family; the pin
  //     refuses the mix (the old per-file OR-pin accepted it).
  {
    const lifecycleActor = agentLifecycleSecretFilePaths(root, "preserve-smoke", "worker", uidFor("userworker")).actorToken;
    writeFileSync(lifecycleActor, "retained-token", { mode: 0o600 });
    const mixed: ManagerResumeAgent = { ...entry, identity: { ...entry.identity, actorToken: { kind: "file", path: lifecycleActor, sha256: digest(lifecycleActor) } } };
    let mixedSpawns = 0;
    const m = managerWith((name) => { mixedSpawns++; return fakeHandle(name); });
    (m as unknown as { userMode: boolean }).userMode = true;
    const r = await m.resumePreserved(inventoryOf(mixed));
    check("user resume refuses a MIXED secret family (lifecycle token + legacy sentinel/health)", !r.ok && mixedSpawns === 0 && /one manager-owned secret family/.test(JSON.stringify(r)), JSON.stringify(r));
  }

  // A retained authority row whose incarnation uid differs from the inventory is refused BEFORE any
  // spawn (the pre-effect uid binding), not left to broker-fail after the child is already running.
  retainedAuthority = { ...retainedAuthority, lifecycleUid: uidFor("wronguid") };
  let uidDriftSpawns = 0;
  const uidMismatchManager = managerWith((name) => { uidDriftSpawns++; return fakeHandle(name); });
  (uidMismatchManager as unknown as { userMode: boolean }).userMode = true;
  const uidMismatch = await uidMismatchManager.resumePreserved(inventoryOf(entry));
  check("user resume refuses a retained authority whose incarnation uid differs from the inventory, before any spawn",
    !uidMismatch.ok && uidDriftSpawns === 0 && /not the inventory's/.test(JSON.stringify(uidMismatch)), JSON.stringify(uidMismatch));
  retainedAuthority = { ...retainedAuthority, lifecycleUid: uidFor("userworker") };

  retainedAuthority = { ...retainedAuthority, scope: ["artifacts"], allowSubscribe: ["other"], allowPublish: ["other"] };
  const mismatchManager = managerWith((name) => fakeHandle(name));
  (mismatchManager as unknown as { userMode: boolean }).userMode = true;
  resetCapturedLaunch();
  const mismatch = await mismatchManager.resumePreserved(inventoryOf(entry));
  check("user resume launches with current capabilities and channel permissions",
    mismatch.ok && isDeepStrictEqual([capturedLaunch?.capabilities, capturedLaunch?.allowSubscribe, capturedLaunch?.allowPublish], [["artifacts"], ["other"], ["other"]]), mismatch);
  retainedAuthority = { ...retainedAuthority, scope: [], allowSubscribe: ["general"], allowPublish: [] };

  let userDriftSpawns = 0;
  const userSpawnDriftManager = managerWith((name) => { userDriftSpawns++; return fakeHandle(name); });
  (userSpawnDriftManager as unknown as { userMode: boolean }).userMode = true;
  afterRetainedValidation = () => {
    afterRetainedValidation = undefined;
    retainedAuthority = { ...retainedAuthority, allowSubscribe: [], allowPublish: [] };
  };
  resetCapturedLaunch();
  const userSpawnDrift = await userSpawnDriftManager.resumePreserved(inventoryOf({ ...entry, launch: { ...entry.launch, capabilities: ["artifacts"], subscribe: ["general"] } }));
  check("user resume uses the grant read after preflight and does not restore a narrower grant",
    userSpawnDrift.ok && userDriftSpawns === 1 && isDeepStrictEqual([capturedLaunch?.capabilities, capturedLaunch?.subscribe, capturedLaunch?.allowSubscribe, capturedLaunch?.allowPublish], [[], [], [], []]), userSpawnDrift);
  retainedAuthority = { ...retainedAuthority, allowSubscribe: ["general"] };

  const userCommitDriftManager = managerWith((name) => fakeHandle(name), {
    resumeAttemptId: "user_commit_drift",
    resumeDurableCommitToken: "3".repeat(64),
  });
  (userCommitDriftManager as unknown as { userMode: boolean }).userMode = true;
  const resumed = await control(userCommitDriftManager, "admin", "resumePreserved", {
    attemptId: "user_commit_drift",
    inventory: inventoryOf(entry),
  });
  retainedAuthority = { ...retainedAuthority, parent: "u_aaaaaaaaaaaaaaaaaaaaaaaaaa.starter" };
  const commitDrift = await control(userCommitDriftManager, "admin", "commitResume", { attemptId: "user_commit_drift" });
  check("replacement recommit revalidates every user authority row and refuses a different starter", resumed.ok && !commitDrift.ok && /retained authority changed/.test(commitDrift.error ?? ""), commitDrift.error);
  const cannotFinalize = await control(userCommitDriftManager, "admin", "finalizeResume", { attemptId: "user_commit_drift", durableCommitToken: "0".repeat(64) });
  check("a failed user authority commit cannot be finalized", !cannotFinalize.ok && /no successful commit/.test(cannotFinalize.error ?? ""), cannotFinalize.error);
  retainedAuthority = { ...retainedAuthority, parent: undefined };

  // SPEC 13.22 `set-name`: the seat keeps the display name it shows in its own presence, the cut
  // carries it beside the alias, and the relaunch starts with it under the same alias and actor.
  {
    type Seat = { id: string; name: string; displayName?: string; lifecycleUid: string };
    const named: ManagerResumeAgent = { ...entry, displayName: "Ada Reviewer" };
    const first = managerWith((name) => fakeHandle(name), { resumeAttemptId: "named_resume" });
    (first as unknown as { userMode: boolean }).userMode = true;
    resetCapturedLaunch();
    const resumed = await control(first, "admin", "resumePreserved", { attemptId: "named_resume", inventory: inventoryOf(named) });
    check("a resume whose inventory carries a display name launches under the alias and actor with that display name",
      resumed.ok && capturedLaunch?.name === "worker" && capturedLaunch?.displayName === "Ada Reviewer" && capturedLaunch?.userAuth?.actor === "worker",
      { name: capturedLaunch?.name, displayName: capturedLaunch?.displayName, actor: capturedLaunch?.userAuth?.actor });
    const committed = await control(first, "admin", "commitResume", { attemptId: "named_resume" });
    check("commit accepts the resumed incarnation while its presence shows the display name", committed.ok, committed.error);
    const seat = (first as unknown as { agents: Map<string, Seat> }).agents.get("worker")!;
    const ep = (first as unknown as { ep: { getRoster: () => unknown[] } }).ep;
    const shows = (name: string): void => {
      ep.getRoster = () => [{ card: { id: seat.id, name }, lifecycleUid: seat.lifecycleUid, status: "idle" }];
      (first as unknown as { logSeatMeshTransitions: () => void }).logSeatMeshTransitions();
    };
    shows("Grace Hopper");
    check("the seat keeps the name its own presence shows after a rename", seat.displayName === "Grace Hopper", seat.displayName);
    shows("x".repeat(200));
    shows("a/b");
    check("a name the shared rule refuses is not kept: the last good one stays", seat.displayName === "Grace Hopper", seat.displayName);
    ep.getRoster = () => [
      { card: { id: "u_bbbbbbbbbbbbbbbbbbbbbbbbbb.worker", name: "worker" }, lifecycleUid: uidFor("foreign"), status: "idle" },
      { card: { id: seat.id, name: "Grace Hopper" }, lifecycleUid: seat.lifecycleUid, status: "working" },
    ];
    // `ps` answers this list; the resume fence holds the door itself until the attempt finalizes.
    const rows = (first as unknown as { list: () => { name: string; mesh: string; presenceIdentityVerified: boolean }[] }).list();
    const row = rows.find((r) => r.name === "worker");
    check("ps finds the renamed seat by its own record, not a same-named peer: mesh working, identity verified",
      row?.mesh === "working" && row.presenceIdentityVerified === true, JSON.stringify(row ?? rows));
    const names = (first as unknown as { namesCapacity: { liveRosterNames(): Set<string>; uniqueName(base: string): string } }).namesCapacity;
    ep.getRoster = () => [{ card: { id: seat.id, name: "Grace Hopper" }, lifecycleUid: seat.lifecycleUid, status: "idle" }];
    (first as unknown as { agents: Map<string, Seat> }).agents.delete("worker");
    const live = names.liveRosterNames();
    check("in user mode a live renamed agent holds both its display name and its actor against new spawns",
      live.has("Grace Hopper") && live.has("worker") && names.uniqueName("worker") === "worker_2", [...live]);
    (first as unknown as { agents: Map<string, Seat> }).agents.set("worker", seat);
    shows("Grace Hopper");
    const cut = await first.preserveState({ attemptId: "named_cut", persistInventory: async () => {} });
    const carried = cut.inventory?.agents.find((a) => a.name === "worker");
    check("the preservation cut carries the display name beside the alias and the actor",
      cut.ok && carried?.displayName === "Grace Hopper" && carried.identity.mode === "user" && carried.identity.actor === "worker", { ok: cut.ok, carried: carried && { name: carried.name, displayName: carried.displayName } });
    const second = managerWith((name) => fakeHandle(name));
    (second as unknown as { userMode: boolean }).userMode = true;
    resetCapturedLaunch();
    const relaunched = cut.inventory ? await second.resumePreserved(cut.inventory) : { ok: false, error: "no inventory" };
    check("a manager that resumes the cut relaunches the seat with the last name, the same alias and the same actor",
      relaunched.ok && capturedLaunch?.displayName === "Grace Hopper" && capturedLaunch?.name === "worker" && capturedLaunch?.userAuth?.actor === "worker"
      && (second as unknown as { agents: Map<string, Seat> }).agents.get("worker")?.displayName === "Grace Hopper",
      { error: relaunched.error, displayName: capturedLaunch?.displayName, name: capturedLaunch?.name });
    const back = (second as unknown as { agents: Map<string, Seat> }).agents.get("worker")!;
    (second as unknown as { ep: { getRoster: () => unknown[] } }).ep.getRoster = () => [{ card: { id: back.id, name: "worker" }, lifecycleUid: back.lifecycleUid, status: "idle" }];
    (second as unknown as { logSeatMeshTransitions: () => void }).logSeatMeshTransitions();
    check("renamed back to its alias, the seat keeps no display name", back.displayName === undefined, back.displayName);
  }

  // SPEC 13.22 `set-model`: the seat keeps the model its own presence marks as an owner's switch, `ps`
  // reports it, the cut carries it, and the relaunch starts on it.
  {
    type Seat = { id: string; lifecycleUid: string; launch: { model?: string; variant?: string } };
    const first = managerWith((name) => fakeHandle(name), { resumeAttemptId: "model_resume" });
    (first as unknown as { userMode: boolean }).userMode = true;
    const resumed = await control(first, "admin", "resumePreserved", { attemptId: "model_resume", inventory: inventoryOf(entry) });
    const committed = await control(first, "admin", "commitResume", { attemptId: "model_resume" });
    const seat = (first as unknown as { agents: Map<string, Seat> }).agents.get("worker")!;
    const ep = (first as unknown as { ep: { getRoster: () => unknown[] } }).ep;
    const marks = (mark: unknown, lifecycleUid = seat.lifecycleUid): void => {
      ep.getRoster = () => [{ card: { id: seat.id, name: "worker", meta: { "ai.cotal.model-set": mark } }, lifecycleUid, status: "idle" }];
      (first as unknown as { logSeatMeshTransitions: () => void }).logSeatMeshTransitions();
    };
    check("the resumed seat runs the model its launch named, none here", resumed.ok && committed.ok && seat.launch.model === undefined,
      JSON.stringify({ resumed: resumed.error, committed: committed.error, model: seat.launch.model }));
    marks({ model: "big-model", variant: "high" });
    check("the seat keeps the model and variant its own presence marks as set-model's switch", seat.launch.model === "big-model" && seat.launch.variant === "high", seat.launch);
    const rows = (first as unknown as { list: () => { name: string; model?: string; variant?: string }[] }).list();
    const row = rows.find((r) => r.name === "worker");
    check("ps reports the model and variant it was switched to", row?.model === "big-model" && row.variant === "high", JSON.stringify(row ?? rows));
    const config = join(root, ".cotal", "config.json");
    try {
      writeFileSync(config, JSON.stringify({ spawn: { env: ["COTAL_PRESERVE_MODEL_PROBE"] } }));
      marks({ model: "not-kept" });
      check("a trust refusal during the presence watch keeps the last model and does not throw",
        seat.launch.model === "big-model" && seat.launch.variant === "high", seat.launch);
    } finally { rmSync(config, { force: true }); }
    marks({ model: "has space" });
    marks("big-model");
    marks({ model: "x", provider: "y" });
    marks({ model: "intruder" }, uidFor("another-lifecycle"));
    check("a mark that is not set-model's answer, or that another lifecycle shows, is not kept: the last good one stays",
      seat.launch.model === "big-model" && seat.launch.variant === "high", seat.launch);
    const configPath = join(root, ".cotal", "config.json");
    const warnings: string[] = [];
    const originalError = console.error;
    writeFileSync(configPath, "{");
    try {
      console.error = (line: string) => { warnings.push(line); };
      marks({ model: "unreadable-config-model" });
    } finally {
      console.error = originalError;
      rmSync(configPath);
    }
    check("an unreadable Cotal configuration warns with the file path and keeps the last good model",
      warnings.some((line) => line.includes("could not read the Cotal configuration:") && line.includes(configPath))
      && seat.launch.model === "big-model" && seat.launch.variant === "high", warnings);
    marks({ model: "small-model" });
    check("a later switch with no variant leaves none", seat.launch.model === "small-model" && seat.launch.variant === undefined, seat.launch);
    const cut = await first.preserveState({ attemptId: "model_cut", persistInventory: async () => {} });
    const carried = cut.inventory?.agents.find((a) => a.name === "worker");
    check("the preservation cut carries the switched model as the seat's model", cut.ok && carried?.launch.model === "small-model" && carried.launch.variant === undefined, carried?.launch);
    const second = managerWith((name) => fakeHandle(name));
    (second as unknown as { userMode: boolean }).userMode = true;
    resetCapturedLaunch();
    const relaunched = cut.inventory ? await second.resumePreserved(cut.inventory) : { ok: false, error: "no inventory" };
    check("a manager that resumes the cut relaunches the seat on the switched model", relaunched.ok && capturedLaunch?.model === "small-model" && capturedLaunch.variant === undefined,
      { error: relaunched.error, model: capturedLaunch?.model, variant: capturedLaunch?.variant });
  }
}

// #964: active-mode stop spares by default; explicit withAgents retains the old teardown.
{
  const manager = managerWith((name) => fakeHandle(name));
  const handle = fakeHandle("spared");
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  map.set("spared", managed("spared", "spared_id", handle, "persona"));
  let deprovisions = 0;
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => { deprovisions++; };
  await manager.stop();
  check("normal stop leaves managed agents running", handle.stops === 0, handle.stops);
  check("normal stop releases detachable local custody", handle.releases === 1, handle.releases);
  check("normal stop preserves managed-agent footprint", deprovisions === 0, deprovisions);
  check("normal stop drops the old manager's table", map.size === 0, map.size);
}

/** Wrap the Manager's releaseManagedAgents so a cell can read how long the release itself took, apart from
 *  the rest of the stop. */
function timeRelease(manager: Manager): { ms: number | undefined } {
  const timed: { ms: number | undefined } = { ms: undefined };
  const component = (manager as unknown as { preservationComponent: { releaseManagedAgents: () => Promise<unknown> } }).preservationComponent;
  const release = component.releaseManagedAgents.bind(component);
  component.releaseManagedAgents = async () => {
    const started = Date.now();
    try { return await release(); } finally { timed.ms = Date.now() - started; }
  };
  return timed;
}

// A normal stop asks each released seat whether its custodian holds it, and says so per seat on the
// stop's result; stderr gets one line of counts with no seat names. The waits run together, so a
// custodian that never answers costs the bound once, and every seat is still released.
{
  const manager = managerWith((name) => fakeHandle(name));
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  type Outcome = { state: "held"; gen: number } | { state: "not-held"; reason: string } | { state: "no-reply"; reason: string };
  const confirming = (name: string, answer: () => Promise<Outcome>) => {
    const handle = Object.assign(fakeHandle(name), { reference: { kind: "fake", id: `${name}-ref` }, confirmed: 0 });
    return Object.assign(handle, {
      releaseConfirmed: () => { handle.confirmed++; handle.releases++; return answer(); },
    });
  };
  const held = confirming("seat_held", async () => ({ state: "held", gen: 1 }));
  const refused = confirming("seat_refused", async () => ({ state: "not-held", reason: "superseded" }));
  const silent = confirming("seat_silent", () => new Promise<Outcome>((resolve) => setTimeout(() => resolve({ state: "no-reply", reason: "bound" }), 400)));
  const silent2 = confirming("seat_silent_two", () => new Promise<Outcome>((resolve) => setTimeout(() => resolve({ state: "no-reply", reason: "bound" }), 400)));
  for (const h of [held, refused, silent, silent2]) map.set(h.name, managed(h.name, `${h.name}_id`, h, "persona"));
  const releaseTime = timeRelease(manager);
  (manager as unknown as { retirement: { deprovision: () => Promise<void> } }).retirement.deprovision = async () => {};
  const errors: string[] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
  const started = Date.now();
  let report: unknown;
  try {
    await manager.stop();
    report = (manager as unknown as { preservationComponent: { lastRelease?: unknown } }).preservationComponent.lastRelease;
  } finally {
    console.error = originalError;
  }
  const tookMs = Date.now() - started;
  const seats = (report as { seats?: Record<string, unknown> } | undefined)?.seats ?? {};
  console.log(`measured ${JSON.stringify({ cell: "two silent custodians", stopMs: tookMs, releaseMs: releaseTime.ms })}`);
  check("normal stop asks every released seat for a confirmed release",
    [held, refused, silent, silent2].every((h) => h.confirmed === 1 && h.stops === 0), [held, refused, silent, silent2].map((h) => ({ c: h.confirmed, s: h.stops })));
  check("the stop result says held, not held and no reply per seat",
    seats.seat_held === "held" && seats.seat_refused === "not held" && seats.seat_silent === "no reply" && seats.seat_silent_two === "no reply", report);
  const counted = errors.filter((line) => /released 4 seats: 1 held, 1 not held, 2 no reply/.test(line));
  check("stderr has one count line and names no seat",
    counted.length === 1 && !errors.some((line) => /seat_(held|refused|silent)/.test(line)), errors);
  check("two silent custodians cost the bound once, not twice: the release takes under 600 ms", releaseTime.ms !== undefined && releaseTime.ms < 600, { releaseMs: releaseTime.ms, stopMs: tookMs });
  check("every confirming seat is still released and dropped from the table", map.size === 0, map.size);
}

// The timing control: a stop over seats whose release is not confirmed (no releaseConfirmed) stays as
// quick as before and reports nothing.
{
  const manager = managerWith((name) => fakeHandle(name));
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  const plain = Object.assign(fakeHandle("plain_seat"), { reference: { kind: "fake", id: "plain-ref" } });
  map.set("plain_seat", managed("plain_seat", "plain_id", plain, "persona"));
  const releaseTime = timeRelease(manager);
  (manager as unknown as { retirement: { deprovision: () => Promise<void> } }).retirement.deprovision = async () => {};
  const started = Date.now();
  await manager.stop();
  const tookMs = Date.now() - started;
  const report = (manager as unknown as { preservationComponent: { lastRelease?: { seats?: Record<string, unknown> } } }).preservationComponent.lastRelease;
  console.log(`measured ${JSON.stringify({ cell: "control", stopMs: tookMs, releaseMs: releaseTime.ms })}`);
  check("control: a stop with no confirming seat releases as before, its release in under 50 ms", plain.releases === 1 && releaseTime.ms !== undefined && releaseTime.ms < 50, { releases: plain.releases, releaseMs: releaseTime.ms, stopMs: tookMs });
  check("control: that stop's result names the seat as not confirmed", report?.seats?.plain_seat === "not held", report);
}

{
  const manager = managerWith((name) => fakeHandle(name));
  const handle = fakeHandle("reaped");
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  map.set("reaped", managed("reaped", "reaped_id", handle, "persona"));
  let deprovisions = 0;
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => { deprovisions++; };
  await manager.stop({ withAgents: true });
  check("stop withAgents hard-stops managed agents", handle.stops === 1, handle.stops);
  check("stop withAgents deprovisions managed agents", deprovisions === 1, deprovisions);
  check("stop withAgents does not use the release-only path", handle.releases === 0, handle.releases);
}

// Regression: an accepted control stop frees the slot AT ONCE — `stop` replying ✓ has to mean `ps`
// no longer lists the agent, even while the child is still dying. The exit proof holds the
// lifecycle drain instead, so a cut still cannot fence ahead of that child.
{
  const manager = managerWith((name) => fakeHandle(name));
  const handle = lingeringHandle("dying");
  const map = (manager as unknown as { agents: Map<string, unknown> }).agents;
  map.set("dying", managed("dying", "dying_id", handle, "persona"));
  (manager as unknown as {
    retirement: {
      deprovision: () => Promise<void>;
    };
  }).retirement.deprovision = async () => {};
  const stopped = await control(manager, "admin", "stop", { name: "dying" });
  check("an accepted stop replies without waiting for the child to die", stopped.ok === true, stopped.error);
  const listed = await control(manager, "admin", "ps", {});
  check(
    "an accepted stop frees the slot before ps reads it",
    (listed.data as { name: string }[]).every((a) => a.name !== "dying"),
    listed.data,
  );
  let prepared = false;
  const preparation = manager.preparePreservation("accepted_stop").then((plan) => { prepared = true; return plan; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  check("a cut still drains the dying child's exit proof before it inventories", !prepared);
  handle.finishExit();
  const plan = await preparation;
  check(
    "the drained cut omits the stopped child",
    plan.inventory.agents.every((a) => a.name !== "dying"),
    plan.inventory.agents.map((a) => a.name),
  );
}

{
  let waitCalls = 0;
  const handle: AgentHandle = {
    name: "late",
    kind: "tmux",
    status: () => "exited",
    stop: () => {},
    waitForExit: async () => {
      waitCalls++;
    },
    interrupt: () => {},
    attach: () => {
      throw new Error("late observer has no attach stream");
    },
  };
  const manager = managerWith(() => handle);
  (manager as unknown as { agents: Map<string, unknown> }).agents.set(
    "late",
    managed("late", "late_id", handle, "persona"),
  );
  const result = await manager.preserveState({ attemptId: "late-observer", persistInventory: async () => {} });
  check("late observer still invokes waitForExit after the child already reports exited", waitCalls === 1, waitCalls);
  check("late observer cut still completes on a non-seat runtime", result.ok && result.state === "preserved", result);
}

// A seat checkpoint, driven the way an operator drives it: the cut seals one over a real git
// working tree, then a destination admits it. Nothing below calls a gate directly. The refusals
// are produced by running the admission the resume runs, over artifacts on disk, so a check that
// passes says the shipped path reached the gate.
{
  const root = mkdtempSync(join(tmpdir(), "cotal-seat-checkpoint-"));
  const cwd = join(root, "seat");
  mkdirSync(cwd, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });
  execFileSync("git", ["init", "-q", "-b", "main", cwd]);
  git("config", "user.email", "seat@example.invalid");
  git("config", "user.name", "seat");
  writeFileSync(join(cwd, "tracked.txt"), "committed\n");
  git("add", "tracked.txt");
  git("commit", "-q", "-m", "base");
  writeFileSync(join(cwd, "tracked.txt"), "staged\n");
  git("add", "tracked.txt");
  writeFileSync(join(cwd, "tracked.txt"), "staged then dirtied\n");
  writeFileSync(join(cwd, "untracked.txt"), "never committed\n");
  // The seat's cwd is also the mesh root here, which is the case where --exclude-standard does
  // not exclude the control directory. A checkpoint that carries it carries the seat's creds.
  mkdirSync(join(cwd, ".cotal", "auth"), { recursive: true });
  writeFileSync(join(cwd, ".cotal", "auth", "broker.json"), "SEAT SECRET\n");

  const uid = mintLifecycleUid();
  const cut = (attemptId: string, generation: number) =>
    captureSeatCheckpoint(join(seatCheckpointDir(root, attemptId), "seat"), { name: "seat" }, {
      cwd,
      space: "checkpoint-space",
      name: "seat",
      lifecycleUid: uid,
      generation,
      profile: { configSha256: "a".repeat(64) },
      // No connector resolves in this suite, which is the drain-only default: a continuity promise
      // is never inferred from a name.
      connector: undefined,
    });

  const sealed = cut("cut-1", 0);
  check(
    "the cut leaves the seat's control directory out of the capture",
    !execFileSync("tar", ["-tf", join(seatCheckpointDir(root, "cut-1"), "seat", "repo.untracked.tar")], { encoding: "utf8" })
      .split("\n").some((entry) => entry.startsWith(".cotal")),
  );
  check("an unresolvable connector is sealed as drain-only", sealed.session.continuity === "drain-only", sealed.session);
  // A class is a promise about bytes. A connector declaring continuation still gets no better than
  // its fresh-start capability when the cut carried no pointer and no store to reopen from.
  const declaredExact = captureSeatCheckpoint(join(seatCheckpointDir(root, "cut-exact"), "seat"), { name: "seat" }, {
    cwd, space: "checkpoint-space", name: "seat", lifecycleUid: uid, generation: 0,
    profile: { configSha256: "a".repeat(64) },
    connector: { supportsResume: true, supportsSessionContinuation: true, supportsFreshStart: true },
    sessionId: "session-that-has-no-bytes-here",
  });
  check(
    "a continuation-capable connector is not sealed as exact when no session bytes were captured",
    declaredExact.session.continuity === "fresh" && declaredExact.session.pointer === undefined && declaredExact.session.store.length === 0,
    declaredExact.session,
  );

  const admit = (attemptId: string, opts: Partial<Parameters<typeof admitSeatCheckpoints>[0]> = {}) =>
    admitSeatCheckpoints({
      root, space: "checkpoint-space",
      checkpointDir: seatCheckpointDir(root, attemptId),
      liveLifecycleUids: new Set<string>(),
      ...opts,
    });

  const admitted = admit("cut-1");
  check(
    "admission takes custody at the successor generation and reuses the recorded lifecycle uid",
    admitted.length === 1 && admitted[0]!.generation === 1 && admitted[0]!.checkpoint.lifecycleUid === uid,
    admitted,
  );
  check(
    "custody is durable on the destination, so the next cut reads the generation it advanced to",
    loadSeatWriterGeneration(root, "checkpoint-space", "seat")?.generation === 1,
  );
  check("a second destination claiming the same generation is refused", (() => {
    try { admit("cut-1"); return false; }
    catch (e) { return /seat-writer-generation-create-lost/.test((e as Error).message); }
  })());

  // One byte, in place, same size. Size and mtime cannot see this; only the recorded digest can.
  cut("cut-2", 1);
  const bundlePath = join(seatCheckpointDir(root, "cut-2"), "seat", "repo.bundle");
  const bytes = Buffer.from(readFileSync(bundlePath));
  bytes[bytes.length - 1] ^= 0x01;
  writeFileSync(bundlePath, bytes);
  check("a tampered capture is refused by name before custody moves", (() => {
    try { admit("cut-2"); return false; }
    catch (e) { return /checkpoint integrity: repo\.bundle hashes to/.test((e as Error).message); }
  })());
  check(
    "the refused checkpoint left custody where it was",
    loadSeatWriterGeneration(root, "checkpoint-space", "seat")?.generation === 1,
  );

  // Gate 3 is the one gate with an override, and an override has to report what it admitted.
  const stale = cut("cut-3", 1);
  const past = Date.parse(stale.capturedAt) + stale.recencyHorizonMs + 1_000;
  check("a checkpoint past its horizon is refused with the age, the capture and the horizon", (() => {
    try { admit("cut-3", { now: past }); return false; }
    catch (e) {
      const m = (e as Error).message;
      return m.includes(stale.capturedAt) && m.includes(`horizon is ${stale.recencyHorizonMs}ms`);
    }
  })());
  const forced = admit("cut-3", { now: past, acceptStale: true });
  check(
    "--accept-stale-checkpoint admits it and reports the age it actually admitted",
    forced[0]!.staleOverrideAgeMs === stale.recencyHorizonMs + 1_000,
    forced[0],
  );

  // Gate 2 has no override for authority, and a destination in another space is not this seat's.
  cut("cut-4", 2);
  check("a checkpoint from another space is refused", (() => {
    try { admit("cut-4", { space: "elsewhere" }); return false; }
    catch (e) { return /record is for space/.test((e as Error).message); }
  })());
  check("adopting a lifecycle uid this host believes is live is refused", (() => {
    try { admit("cut-4", { liveLifecycleUids: new Set([uid]) }); return false; }
    catch (e) { return /already live and this runtime cannot authoritatively adopt it/.test((e as Error).message); }
  })());
  // The profile half of gate 2 only decides anything when the destination supplies its own
  // revision, and it has no override: the record carries a digest, not the config bytes.
  check("a destination on a different profile revision is refused naming both digests", (() => {
    try { admit("cut-4", { currentProfileConfigSha256: () => "c".repeat(64) }); return false; }
    catch (e) {
      const m = (e as Error).message;
      return m.includes("c".repeat(64)) && m.includes("a".repeat(64)) && /restore the launch config/.test(m);
    }
  })());

  // All or nothing. A refusal must leave every generation unclaimed, or the retry over a repaired
  // checkpoint set loses an exclusive create it can never make again.
  {
    const pairRoot = mkdtempSync(join(tmpdir(), "cotal-seat-pair-"));
    const pairCut = (attempt: string, seat: string, dest = pairRoot) =>
      captureSeatCheckpoint(join(seatCheckpointDir(dest, attempt), seat), { name: seat }, {
        cwd, space: "pair-space", name: seat, lifecycleUid: uid, generation: 0,
        profile: { configSha256: "a".repeat(64) }, connector: undefined,
      });
    const admitPair = (attempt: string, retained: string[], opts: Partial<Parameters<typeof admitSeatCheckpoints>[0]> = {}) =>
      admitSeatCheckpoints({
        root: pairRoot, space: "pair-space",
        checkpointDir: seatCheckpointDir(pairRoot, attempt),
        liveLifecycleUids: new Set<string>(),
        requireCovered: (names) => {
          const covered = new Set(names);
          const missing = retained.filter((seat) => !covered.has(seat));
          if (missing.length) throw new Error(`retained seat(s) ${missing.join(", ")} have no admitted checkpoint`);
        },
        ...opts,
      });
    const claimed = (seat: string) => loadSeatWriterGeneration(pairRoot, "pair-space", seat)?.generation;

    // Two retained seats, one checkpoint.
    pairCut("pair-1", "a");
    check("a retained seat with no checkpoint refuses the whole set", (() => {
      try { admitPair("pair-1", ["a", "b"]); return false; }
      catch (e) { return /retained seat\(s\) b have no admitted checkpoint/.test((e as Error).message); }
    })());
    check("the refused set left the present seat's generation unclaimed", claimed("a") === undefined, claimed("a"));

    // Two checkpoints, the second tampered: a gate failure must not keep the first seat's claim.
    pairCut("pair-2", "a");
    pairCut("pair-2", "b");
    const victim = join(seatCheckpointDir(pairRoot, "pair-2"), "b", "repo.bundle");
    const bytes2 = Buffer.from(readFileSync(victim));
    bytes2[bytes2.length - 1] ^= 0x01;
    writeFileSync(victim, bytes2);
    check("a gate failure on the second seat refuses the whole set", (() => {
      try { admitPair("pair-2", ["a", "b"]); return false; }
      catch (e) { return /checkpoint integrity: repo\.bundle hashes to/.test((e as Error).message); }
    })());
    check("neither seat claimed a generation when one failed a gate", claimed("a") === undefined && claimed("b") === undefined);

    // Both present and intact: both claim, so the refusals above are not simply a dead path.
    pairCut("pair-3", "a");
    pairCut("pair-3", "b");
    const both = admitPair("pair-3", ["a", "b"]);
    check("a complete, intact set admits and claims every seat", both.length === 2 && claimed("a") === 1 && claimed("b") === 1, both.map((s) => s.name));

    // A failure INSIDE the claim phase. Every gate passes, then the later seat's exclusive create
    // loses to a generation another destination already holds. The earlier seat's claim must not
    // survive, or the retry over this same admissible set can never make it again.
    const collideRoot = mkdtempSync(join(tmpdir(), "cotal-seat-collide-"));
    const collideCut = (seat: string) =>
      captureSeatCheckpoint(join(seatCheckpointDir(collideRoot, "collide"), seat), { name: seat }, {
        cwd, space: "pair-space", name: seat, lifecycleUid: uid, generation: 0,
        profile: { configSha256: "a".repeat(64) }, connector: undefined,
      });
    collideCut("a");
    collideCut("b");
    // The later seat's successor, already claimed. `b` sorts after `a`, so `a` is claimed first.
    advanceSeatWriterGeneration(collideRoot, { space: "pair-space", name: "b", lifecycleUid: uid, generation: 1 });
    check("a lost create in the claim phase refuses naming that seat", (() => {
      try {
        admitSeatCheckpoints({
          root: collideRoot, space: "pair-space",
          checkpointDir: seatCheckpointDir(collideRoot, "collide"),
          liveLifecycleUids: new Set<string>(),
        });
        return false;
      } catch (e) {
        const m = (e as Error).message;
        return /seat-writer-generation-create-lost/.test(m) && m.includes('"b"');
      }
    })());
    check(
      "the earlier seat's generation was released when the later create lost",
      loadSeatWriterGeneration(collideRoot, "pair-space", "a") === undefined,
      loadSeatWriterGeneration(collideRoot, "pair-space", "a"),
    );
    check(
      "the generation that was already held is untouched",
      loadSeatWriterGeneration(collideRoot, "pair-space", "b")?.generation === 1,
    );
    rmSync(collideRoot, { recursive: true, force: true });

    rmSync(pairRoot, { recursive: true, force: true });
  }


  // THE RESTORE, driven the way the resume drives it: `admitSeatCheckpoints` runs the gates, then
  // the same `restoreSeatCheckpoints` the CLI passes as `beforeCustody`, over artifacts on disk.
  // The operator steps these mirror are the ones in the lane brief: a destination whose seat cwd is
  // absent, one where it is present, and one holding a leftover staging directory.
  {
    const destRoot = mkdtempSync(join(tmpdir(), "cotal-seat-restore-"));
    const seatCwd = join(destRoot, "seat-tree");
    const staging = `${seatCwd}.incoming`;
    // A destination store path, so the session files have somewhere anchored to land.
    const storeDir = join(root, "store");
    mkdirSync(storeDir, { recursive: true });
    const storeFile = join(storeDir, "transcript.jsonl");
    writeFileSync(storeFile, '{"probe":"restored transcript"}\n');
    const pointerPath = join(root, ".cotal", "pi-sessions", "probe.json");
    mkdirSync(dirname(pointerPath), { recursive: true });
    writeFileSync(pointerPath, JSON.stringify({ version: 1, sessionId: "session-1", status: "running" }));

    const sealedRestore = captureSeatCheckpoint(join(seatCheckpointDir(destRoot, "restore-1"), "seat"), { name: "seat" }, {
      cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
      workspaceRoot: root,
      profile: { configSha256: "a".repeat(64) },
      connector: { supportsResume: true, supportsSessionContinuation: true, supportsFreshStart: true },
      sessionId: "session-1",
      sessionStatePath: pointerPath,
      sessionStorePaths: [storeDir],
    });
    // `exact` takes BOTH halves: the pointer names the session, the store holds the transcript it
    // reopens. A pointer alone names a session whose bytes the artifact does not contain.
    const pointerOnly = captureSeatCheckpoint(join(seatCheckpointDir(destRoot, "pointer-only"), "seat"), { name: "seat" }, {
      cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
      workspaceRoot: root, profile: { configSha256: "a".repeat(64) },
      connector: { supportsResume: true, supportsSessionContinuation: true, supportsFreshStart: true },
      sessionId: "session-1", sessionStatePath: pointerPath,
    });
    check(
      "a pointer with no store does not seal as exact",
      pointerOnly.session.continuity === "fresh" && pointerOnly.session.store.length === 0,
      pointerOnly.session,
    );
    check(
      "a cut carrying a pointer and a store seals the class the connector declares",
      sealedRestore.session.continuity === "exact" && sealedRestore.session.pointer !== undefined && sealedRestore.session.store.length === 1,
      sealedRestore.session,
    );
    check(
      "each session file records where the destination puts it back, anchored and relative",
      sealedRestore.session.pointer?.restore?.anchor === "workspace-root" &&
        sealedRestore.session.store[0]!.restore?.anchor === "workspace-root" &&
        !sealedRestore.session.pointer!.restore!.path.startsWith("/"),
      [sealedRestore.session.pointer?.restore, sealedRestore.session.store[0]?.restore],
    );
    // The status is a member of the repository shape only; a seat whose folder is no repository records none.
    const recordedStatus = "status" in sealedRestore.repository ? sealedRestore.repository.status : undefined;
    // The status travels under the SAME selection rule the untracked set was produced under, or
    // every restore of a seat whose cwd is a mesh root would refuse on the control directory.
    check(
      "the recorded status excludes the control directory the capture excludes",
      recordedStatus === "MM tracked.txt\n?? untracked.txt\n",
      JSON.stringify(recordedStatus),
    );

    const restoreAt = (attempt: string, seatName = "seat") => {
      const directory = join(seatCheckpointDir(destRoot, attempt), seatName);
      restoreSeatCheckpoints({
        root,
        seats: [{ name: seatName, directory, checkpoint: readSeatCheckpoint(directory), cwd: seatCwd, inventorySessionId: "session-1" }],
      });
    };

    // A destination with no cwd at all: the ordinary fresh-destination case.
    restoreAt("restore-1");
    const restoredStatus = execFileSync("git", ["status", "--porcelain"], { cwd: seatCwd, encoding: "utf8" });
    check(
      "the restored tree reproduces the source's staging state, not just its file contents",
      restoredStatus === recordedStatus, JSON.stringify(restoredStatus),
    );
    check(
      "the staged content is restored to the index, not only to the worktree",
      execFileSync("git", ["diff", "--cached"], { cwd: seatCwd, encoding: "utf8" })
        === execFileSync("git", ["diff", "--cached"], { cwd, encoding: "utf8" }),
    );
    check(
      "the untracked file travels as bytes",
      readFileSync(join(seatCwd, "untracked.txt"), "utf8") === "never committed\n",
    );
    check(
      "the control directory the capture excluded is not in the restored tree",
      !existsSync(join(seatCwd, ".cotal")),
    );
    check(
      "the session pointer and the store land where the destination's connector reads them",
      JSON.parse(readFileSync(pointerPath, "utf8")).sessionId === "session-1" &&
        readFileSync(storeFile, "utf8") === '{"probe":"restored transcript"}\n',
    );

    // A destination whose cwd is already there: moved aside under a timestamped name, never deleted.
    cut2: {
      captureSeatCheckpoint(join(seatCheckpointDir(destRoot, "restore-2"), "seat"), { name: "seat" }, {
        cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
        workspaceRoot: root, profile: { configSha256: "a".repeat(64) }, connector: undefined,
      });
      captureSeatCheckpoint(join(seatCheckpointDir(destRoot, "restore-2b"), "seat"), { name: "seat" }, {
        cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
        workspaceRoot: root, profile: { configSha256: "a".repeat(64) }, connector: undefined,
      });
      writeFileSync(join(seatCwd, "decoy.txt"), "provisioned, not preserved\n");
      restoreAt("restore-2");
      const superseded = readdirSync(destRoot).filter((entry) => entry.startsWith("seat-tree.superseded."));
      check("a pre-existing cwd is moved aside under a timestamped superseded name", superseded.length === 1, superseded);
      check(
        "the superseded tree keeps what was there, so a wrong checkpoint costs a rename",
        existsSync(join(destRoot, superseded[0]!, "decoy.txt")),
      );
      check("the promoted tree is the checkpoint's, not the one moved aside", !existsSync(join(seatCwd, "decoy.txt")));

      // A SECOND promotion in the same second. A whole-second timestamp alone computes the name the
      // first one already took, and renaming onto it either loses that tree or fails ENOTEMPTY
      // naming a rename instead of the real cause. Both superseded trees must survive, distinctly.
      writeFileSync(join(seatCwd, "second-decoy.txt"), "the second tree moved aside\n");
      restoreAt("restore-2b");
      const bothAside = readdirSync(destRoot).filter((entry) => entry.startsWith("seat-tree.superseded."));
      check(
        "two promotions in the same second keep both superseded trees under distinct names",
        bothAside.length === 2 &&
          bothAside.some((entry) => existsSync(join(destRoot, entry, "decoy.txt"))) &&
          bothAside.some((entry) => existsSync(join(destRoot, entry, "second-decoy.txt"))),
        bothAside,
      );
      break cut2;
    }

    // A leftover staging directory is evidence of a failed run: refused, never promoted, never
    // removed. The shell sequence this replaces promoted exactly such a directory with exit 0.
    captureSeatCheckpoint(join(seatCheckpointDir(destRoot, "restore-3"), "seat"), { name: "seat" }, {
      cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
      workspaceRoot: root, profile: { configSha256: "a".repeat(64) }, connector: undefined,
    });
    mkdirSync(staging, { recursive: true });
    writeFileSync(join(staging, "partial.txt"), "half-restored, no .git\n");
    check("a leftover staging directory refuses the restore by name", (() => {
      try { restoreAt("restore-3"); return false; }
      catch (e) { return /already exists; a staging directory from a failed restore is evidence/.test((e as Error).message); }
    })());
    check(
      "the refused restore removed neither the leftover nor the live tree",
      existsSync(join(staging, "partial.txt")) && existsSync(join(seatCwd, "tracked.txt")),
    );
    rmSync(staging, { recursive: true, force: true });

    // A restore that applies without error can still land a different index, and only the recorded
    // status sees it. Tamper with the status the record carries and the promotion must refuse.
    {
      const directory = join(seatCheckpointDir(destRoot, "restore-4"), "seat");
      captureSeatCheckpoint(directory, { name: "seat" }, {
        cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
        workspaceRoot: root, profile: { configSha256: "a".repeat(64) }, connector: undefined,
      });
      const record = JSON.parse(readFileSync(join(directory, "checkpoint.json"), "utf8")) as
        { repository: { status: string } };
      record.repository.status = " M tracked.txt\n";
      writeFileSync(join(directory, "checkpoint.json"), `${JSON.stringify(record, null, 2)}\n`);
      check("a restored tree whose status differs from the record is a refusal, not a warning", (() => {
        try {
          restoreSeatCheckpoints({
            root,
            seats: [{ name: "seat", directory, checkpoint: readSeatCheckpoint(directory), cwd: seatCwd }],
          });
          return false;
        } catch (e) { return /reports a different status than the checkpoint recorded/.test((e as Error).message); }
      })());
      // The brief's disposition for a failed restore, and the staging directory is the evidence
      // half of it: the live cwd is back as it was, and the tree that failed verification is left
      // where an operator can look at it rather than removed.
      check(
        "the refused promotion put the previous tree back and left the staging tree as evidence",
        existsSync(join(seatCwd, "tracked.txt")) && existsSync(join(staging, "tracked.txt")),
      );
      rmSync(staging, { recursive: true, force: true });
    }

    // The pointer is the seat's or it is nobody's: a session id the resume does not reopen refuses
    // before anything is promoted.
    {
      const directory = join(seatCheckpointDir(destRoot, "restore-5"), "seat");
      captureSeatCheckpoint(directory, { name: "seat" }, {
        cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
        workspaceRoot: root, profile: { configSha256: "a".repeat(64) },
        connector: { supportsResume: true, supportsSessionContinuation: true },
        sessionId: "session-1", sessionStatePath: pointerPath,
      });
      check("a pointer whose session differs from the inventory's is refused", (() => {
        try {
          restoreSeatCheckpoints({
            root,
            seats: [{ name: "seat", directory, checkpoint: readSeatCheckpoint(directory), cwd: seatCwd, inventorySessionId: "another-session" }],
          });
          return false;
        } catch (e) { return /checkpoint records session session-1, the retained inventory says another-session/.test((e as Error).message); }
      })());
      check("the refused pointer left no staging directory to inspect for a step that never ran", !existsSync(staging));
    }

    // A seat whose cwd IS a workspace root. The capture excludes the control directory by design,
    // so promoting the restored tree over that cwd would move the destination's live trust material
    // and maintenance state aside and leave it with none. Refused before staging.
    {
      const rootSeat = join(destRoot, "root-seat");
      mkdirSync(join(rootSeat, ".cotal", "auth"), { recursive: true });
      writeFileSync(join(rootSeat, ".cotal", "auth", "broker.json"), "LIVE TRUST MATERIAL\n");
      const directory = join(seatCheckpointDir(destRoot, "restore-7"), "seat");
      captureSeatCheckpoint(directory, { name: "seat" }, {
        cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
        workspaceRoot: root, profile: { configSha256: "a".repeat(64) }, connector: undefined,
      });
      check("a seat whose cwd holds a control directory is refused before staging", (() => {
        try {
          restoreSeatCheckpoints({
            root,
            seats: [{ name: "seat", directory, checkpoint: readSeatCheckpoint(directory), cwd: rootSeat }],
          });
          return false;
        } catch (e) { return /holds a control directory at .*a checkpoint never carries one/s.test((e as Error).message); }
      })());
      check(
        "the destination's live control directory survives that refusal unchanged",
        readFileSync(join(rootSeat, ".cotal", "auth", "broker.json"), "utf8") === "LIVE TRUST MATERIAL\n" &&
          !existsSync(`${rootSeat}.incoming`) &&
          readdirSync(destRoot).filter((entry) => entry.startsWith("root-seat.superseded.")).length === 0,
      );
    }

    {
      const parent = join(destRoot, "parent-seat");
      const workspace = join(parent, "nested", "workspace");
      const control = join(workspace, ".cotal");
      const marker = join(control, "maintenance-marker");
      const directory = join(seatCheckpointDir(workspace, "nested-cut"), "seat");
      mkdirSync(control, { recursive: true });
      writeFileSync(marker, "preserved cut\n");
      execFileSync("git", ["init", "-q"], { cwd: parent });
      writeFileSync(join(parent, ".gitignore"), "/nested/\n");
      execFileSync("git", ["add", ".gitignore"], { cwd: parent });
      execFileSync("git", ["-c", "user.name=Smoke", "-c", "user.email=smoke@example.invalid", "commit", "-qm", "base"], { cwd: parent });
      const config = launchConfigOf(destRoot);
      captureSeatCheckpoint(directory, { name: "seat" }, {
        cwd: parent, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
        workspaceRoot: workspace, profile: { configSha256: config.configSha256 }, connector: undefined,
      });
      let message = "";
      try {
        admitAndRestoreSeatCheckpoints(workspace, "restore-space", "nested-cut", {}, retainedSeatInventory("restore-space", parent, uid, config));
      } catch (error) { message = (error as Error).message; }
      check("a seat whose cwd contains the active workspace names its nested control directory",
        message.includes(`holds a control directory at ${join(canonicalRoot(workspace), ".cotal")}`), message);
      check("the nested workspace and checkpoint stay in place, with no staging or custody transfer",
        existsSync(marker) && readFileSync(marker, "utf8") === "preserved cut\n" && existsSync(join(directory, "checkpoint.json")) &&
          !existsSync(`${parent}.incoming`) && !readdirSync(destRoot).some((entry) => entry.startsWith("parent-seat.superseded.")) &&
          loadSeatWriterGeneration(workspace, "restore-space", "seat") === undefined);
    }

    {
      const workspace = join(destRoot, "folder-workspace");
      const control = join(workspace, ".cotal");
      const marker = join(control, "maintenance-marker");
      const attempt = "folder-cut";
      const directory = join(seatCheckpointDir(workspace, attempt), "seat");
      mkdirSync(control, { recursive: true });
      writeFileSync(marker, "preserved cut\n");
      const config = launchConfigOf(control);
      const checkpoint = captureSeatCheckpoint(directory, { name: "seat" }, {
        cwd: workspace, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
        workspaceRoot: workspace, profile: { configSha256: config.configSha256 }, connector: undefined,
      });
      check("a workspace without a Git repository seals a folder-only checkpoint",
        "kind" in checkpoint.repository && checkpoint.repository.kind === "none", checkpoint.repository);
      const record = join(directory, "checkpoint.json");
      const recordedBytes = readFileSync(record, "utf8");

      let restoreError: unknown;
      try {
        admitAndRestoreSeatCheckpoints(workspace, "restore-space", attempt, {},
          retainedSeatInventory("restore-space", workspace, uid, config));
      } catch (error) { restoreError = error; }
      const writer = loadSeatWriterGeneration(workspace, "restore-space", "seat");
      check("a folder-only checkpoint at the workspace root restores and claims custody",
        restoreError === undefined && writer?.generation === 1 && writer.lifecycleUid === uid, restoreError ?? writer);
      check("a folder-only restore keeps the existing control files in place without moving the workspace",
        existsSync(marker) && readFileSync(marker, "utf8") === "preserved cut\n" &&
          existsSync(record) && readFileSync(record, "utf8") === recordedBytes &&
          !existsSync(`${workspace}.incoming`) && !readdirSync(destRoot).some((entry) => entry.startsWith("folder-workspace.superseded.")));
    }

    // THE INCARNATION MISMATCH, through the shipped resume helper rather than a copy of its logic.
    // A checkpoint whose lifecycle uid is not the one the retained inventory carries describes a
    // different incarnation, and the refusal has to land before the restore moves a tree and before
    // a generation is claimed, or the all-or-nothing rule is only a claim.
    {
      const mismatchRoot = mkdtempSync(join(tmpdir(), "cotal-seat-uid-"));
      const mismatchCwd = join(mismatchRoot, "seat-tree");
      mkdirSync(mismatchCwd, { recursive: true });
      writeFileSync(join(mismatchCwd, "LIVE.txt"), "the live tree\n");
      const other = mintLifecycleUid();
      const config = launchConfigOf(mismatchRoot);
      captureSeatCheckpoint(join(seatCheckpointDir(mismatchRoot, "uid-1"), "seat"), { name: "seat" }, {
        cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
        workspaceRoot: mismatchRoot, profile: { configSha256: config.configSha256 }, connector: undefined,
      });
      check("a checkpoint naming another incarnation than the inventory refuses the resume", (() => {
        try {
          admitAndRestoreSeatCheckpoints(mismatchRoot, "restore-space", "uid-1", {}, retainedSeatInventory("restore-space", mismatchCwd, other, config));
          return false;
        } catch (e) { return /checkpoint records lifecycle .*the retained inventory says/.test((e as Error).message); }
      })());
      check(
        "that refusal moved no tree, promoted nothing, and claimed no generation",
        readFileSync(join(mismatchCwd, "LIVE.txt"), "utf8") === "the live tree\n" &&
          !existsSync(`${mismatchCwd}.incoming`) &&
          readdirSync(mismatchRoot).filter((entry) => entry.startsWith("seat-tree.superseded.")).length === 0 &&
          loadSeatWriterGeneration(mismatchRoot, "restore-space", "seat") === undefined,
      );
      // The same helper on a MATCHING uid restores and claims, so the refusal above is a decision
      // rather than a helper that always throws.
      captureSeatCheckpoint(join(seatCheckpointDir(mismatchRoot, "uid-2"), "seat"), { name: "seat" }, {
        cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
        workspaceRoot: mismatchRoot, profile: { configSha256: config.configSha256 }, connector: undefined,
      });
      admitAndRestoreSeatCheckpoints(mismatchRoot, "restore-space", "uid-2", {}, retainedSeatInventory("restore-space", mismatchCwd, uid, config));
      check(
        "a matching incarnation restores the tree and claims the successor generation",
        execFileSync("git", ["status", "--porcelain"], { cwd: mismatchCwd, encoding: "utf8" }) === recordedStatus &&
          loadSeatWriterGeneration(mismatchRoot, "restore-space", "seat")?.generation === 1,
      );
      rmSync(mismatchRoot, { recursive: true, force: true });
    }

    // A store file inside the seat's own tree would be captured by the untracked archive AND placed
    // again on top of what the extraction wrote. Refused at the cut.
    check("a store inside the seat's working tree is refused at the cut", (() => {
      try {
        captureSeatCheckpoint(join(seatCheckpointDir(destRoot, "restore-6"), "seat"), { name: "seat" }, {
          cwd, space: "restore-space", name: "seat", lifecycleUid: uid, generation: 0,
          workspaceRoot: root, profile: { configSha256: "a".repeat(64) },
          connector: { supportsSessionContinuation: true },
          sessionStorePaths: [cwd],
        });
        return false;
      } catch (e) { return /is already carried by the untracked capture of/.test((e as Error).message); }
    })());

    rmSync(destRoot, { recursive: true, force: true });
  }

  rmSync(root, { recursive: true, force: true });
}

console.log(`\nPRESERVE-STATE SMOKE ${failures === 0 ? "OK" : "FAILED"} (${failures} failures)`);
process.exit(failures === 0 ? 0 : 1);
