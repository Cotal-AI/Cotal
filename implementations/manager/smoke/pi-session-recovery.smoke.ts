import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  DEV_OWNER,
  EpEnvelopeError,
  principalKey,
  registry,
  type AgentHandle,
  type AttachSession,
  type Connector,
  type LaunchOpts,
  type LaunchSpec,
} from "@cotal-ai/core";
import { controlEndpoint, startControlServer, type MeshAgent } from "@cotal-ai/connector-core";
import { changeSeatSkills, prepareSeatSkills } from "@cotal-ai/workspace";
import { Manager, type ManagedAgent } from "../src/manager.js";

/** The control sockets' per-launch directories, removed at the end. */
const controlDirs: string[] = [];

let checks = 0;
const check = (condition: unknown, message: string, detail?: unknown): void => {
  assert.ok(condition, `${message}${detail === undefined ? "" : `: ${JSON.stringify(detail)}`}`);
  checks++;
};

interface CrashHandle extends AgentHandle {
  crash(): void;
}

const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-pi-recovery-"));
process.env.COTAL_HOME = join(workspaceRoot, "home");
mkdirSync(join(workspaceRoot, ".cotal"), { mode: 0o700 });
const stateDir = join(workspaceRoot, ".cotal", "pi-sessions");
mkdirSync(stateDir, { recursive: true });
const sessionId = "01999999-9999-7999-8999-000000000123";
const statePath = join(stateDir, "pi-seat-life.json");
writeFileSync(statePath, JSON.stringify({ version: 1, sessionId, status: "running" }) + "\n");

const spawnedOpts: LaunchOpts[] = [];
const connector: Connector = {
  kind: "connector",
  name: "smoke-pi-recovery",
  supportsSessionContinuation: true,
  buildLaunch(opts): LaunchSpec {
    spawnedOpts.push(opts);
    const control = controlEndpoint("smoke", opts.name, controlDirs);
    return { command: "true", args: [], env: {}, control, sessionStatePath: statePath };
  },
};
registry.register(connector);

const handles: CrashHandle[] = [];
const servers: Array<ReturnType<typeof startControlServer>> = [];
const makeHandle = (name: string, spec: LaunchSpec): CrashHandle => {
  let running = true;
  const exits = new Set<() => void>();
  let ownedServer: ReturnType<typeof startControlServer> | undefined;
  if (spec.control) {
    const server = startControlServer(
      {} as unknown as MeshAgent,
      spec.control,
      async () => ({}),
      { onSession: () => sessionId },
    );
    servers.push(server);
    ownedServer = server;
  }
  const session: AttachSession = {
    cols: 80,
    rows: 24,
    backlog: () => Buffer.alloc(0),
    onData: () => () => {},
    onExit: (fn) => {
      if (!running) { queueMicrotask(fn); return () => {}; }
      exits.add(fn);
      return () => exits.delete(fn);
    },
    write: () => {},
    resize: () => {},
  };
  const handle: CrashHandle = {
    name,
    kind: "fake",
    status: () => (running ? "running" : "exited"),
    stop: () => {
      if (!running) return;
      running = false;
      for (const fn of [...exits]) fn();
    },
    waitForExit: async () => {},
    // This unit runtime creates only the control server, which crash closes synchronously.
    waitForWorkExit: async () => { assert.equal(running, false); },
    interrupt: () => {},
    attach: () => session,
    crash: () => {
      if (!running) return;
      running = false;
      ownedServer?.close();
      for (const fn of [...exits]) fn();
    },
  };
  handles.push(handle);
  return handle;
};

const manager = new Manager({ space: "smoke", workspaceRoot, runtime: "pty" });
(manager as unknown as { runtime: { kind: string; spawn(name: string, spec: LaunchSpec): AgentHandle } }).runtime = {
  kind: "fake",
  spawn: makeHandle,
};
(manager as unknown as { ep: unknown }).ep = {
  ref: () => ({ id: "manager" }),
  getRoster: () => [],
  on: () => {},
  off: () => {},
};

// A connector that reaches its native project-trust prompt but never starts a session names that
// prompt and directory. It must not degrade to the generic missing-session-state failure.
{
  const promptCwd = join(workspaceRoot, "project-with-resources");
  writeFileSync(statePath, JSON.stringify({
    version: 2,
    connector: "pi",
    status: "prompt",
    prompt: "Trust project folder?",
    cwd: promptCwd,
  }) + "\n");
  const stopped = makeHandle("pi-prompt", { command: "true", args: [], env: {} });
  stopped.stop();
  const promptAgent = {
    handle: stopped,
    restart: { sessionStatePath: statePath },
  };
  await assert.rejects(
    () => (manager as unknown as { sessionRecovery: { awaitManagedSessionState(agent: typeof promptAgent): Promise<unknown> } }).sessionRecovery.awaitManagedSessionState(promptAgent),
    (error: unknown) => error instanceof Error && error.message.includes("Trust project folder?") && error.message.includes(promptCwd) &&
      !error.message.includes("connector did not write session state"),
    "a failed Pi startup names the native prompt and directory",
  );
  checks++;
  writeFileSync(statePath, JSON.stringify({ version: 1, sessionId, status: "running" }) + "\n");
}

const initialOpts = {
  space: "smoke",
  name: "pi-seat",
  id: "seatid",
  lifecycleUid: "12345678901234567890123456",
  prompt: "must not replay",
  resume: "source-fork",
  workspaceRoot,
} satisfies LaunchOpts;
const skills = prepareSeatSkills({ workspaceRoot, lifecycleUid: initialOpts.lifecycleUid, agent: initialOpts.name, space: initialOpts.space, choice: { skills: ["general-skills", "coding-skills"] } });
const expectedSkills = skills.view.skills.filter((skill) => skill.package === "coding-skills");
const initial = makeHandle("pi-seat", { command: "true", args: [], env: {}, sessionStatePath: statePath });
const managed = {
  name: "pi-seat",
  agent: connector.name,
  id: "seatid",
  lifecycleUid: initialOpts.lifecycleUid,
  spawner: "manager",
  startedAt: Date.now(),
  handle: initial,
  launch: {
    source: { kind: "persona", ref: "default", configPath: join(workspaceRoot, "agent.md"), configSha256: "x" },
    cwd: workspaceRoot,
    allowSubscribe: ["general"],
    events: false,
  },
  restart: {
    opts: { ...initialOpts, skills },
    sessionStatePath: statePath,
    crashes: [],
    recovering: false,
    armed: true,
  },
};
writeFileSync(managed.launch.source.configPath, "---\nname: pi-seat\n---\n");
const agents = (manager as unknown as { agents: Map<string, typeof managed> }).agents;
agents.set(managed.name, managed);
(manager as unknown as { watchExit(agent: typeof managed): void }).watchExit(managed);

const waitFor = async (predicate: () => boolean, label: string, ms = 5_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};

// Three unexpected exits recover in place.
check(skills.view.skills.some((skill) => skill.package === "general-skills"), "the original session has general skills");
check(changeSeatSkills(skills.dir!, skills.view.revision, { remove: [{ package: "general-skills" }] }).ok, "the running seat's selection can switch general skills off");
for (let attempt = 1; attempt <= 3; attempt++) {
  handles.at(-1)!.crash();
  await waitFor(() => spawnedOpts.length === attempt && managed.restart.recovering === false, `recovery ${attempt}`);
  check(agents.get(managed.name) === managed, `crash ${attempt} keeps the same managed row`);
  check(managed.id === "seatid" && managed.lifecycleUid === initialOpts.lifecycleUid, `crash ${attempt} keeps identity and lifecycle`);
  const opts = spawnedOpts.at(-1)!;
  check(opts.continueSession === sessionId, `crash ${attempt} reopens the exact Pi session`);
  assert.equal(opts.skills?.dir, skills.dir);
  assert.deepEqual(opts.skills?.view.skills, expectedSkills, `crash ${attempt} keeps general skills off in the recovered session`);
  checks++;
  check(opts.resume === undefined && opts.prompt === undefined, `crash ${attempt} never replays fork source or initial prompt`);
}

{
  const owner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  const user: ManagedAgent = Object.assign(managed as ManagedAgent, {
    userOwner: owner, id: principalKey(owner, "seat").key,
    secretPaths: { actorToken: "fixture-token", sentinelCreds: "fixture-sentinel", health: "fixture-health" },
  });
  user.restart!.crashes = [];
  const before = spawnedOpts.length;
  const validate = manager["validateRetainedAuthority"];
  let expired = false;
  let answer = { capabilities: ["artifacts"], subscribe: ["general"], allowSubscribe: ["general"], allowPublish: ["general"] };
  manager["validateRetainedAuthority"] = async (entry, purpose) => {
    assert.equal(purpose, "restart-in-process");
    assert.equal(entry.identity.lifecycleUid, user.lifecycleUid);
    if (expired) throw new EpEnvelopeError("expired", "the retained agent grant expired", undefined, "not-executed");
    return { access: answer };
  };
  try {
    for (const access of [answer, { capabilities: [], subscribe: [], allowSubscribe: [], allowPublish: [] }]) {
      answer = access;
      const count = spawnedOpts.length;
      handles.at(-1)!.crash();
      await waitFor(() => spawnedOpts.length === count + 1 && !user.restart!.recovering, "user-auth restart");
      const opts = spawnedOpts.at(-1)!;
      assert.deepEqual([opts.capabilities, opts.subscribe, opts.allowSubscribe, opts.allowPublish],
        [access.capabilities, access.subscribe, access.allowSubscribe, access.allowPublish]);
      check(agents.get(managed.name) === managed, "a user-auth crash restarts with the current authority");
    }
    const launchesBeforeExpiry = spawnedOpts.length;
    expired = true;
    const retire = manager["parts"].seatStop.retireAfterExit;
    let refused = false;
    manager["parts"].seatStop.retireAfterExit = () => { refused = true; };
    try {
      handles.at(-1)!.crash();
      await waitFor(() => refused, "an expired restart is refused");
      check(spawnedOpts.length === launchesBeforeExpiry, "an expired root cannot start a replacement");
    } finally { manager["parts"].seatStop.retireAfterExit = retire; }
  } finally {
    manager["validateRetainedAuthority"] = validate;
    delete user.userOwner;
    delete user.secretPaths;
    user.id = "seatid";
    user.restart!.crashes = [Date.now(), Date.now(), Date.now()];
    user.handle = makeHandle(user.name, { command: "true", args: [], env: {} });
    manager["watchExit"](user);
    spawnedOpts.length = before;
  }
}

const inventory = (manager as unknown as { resumeEntry(agent: typeof managed): { launch: { sessionId?: string }; identity: { lifecycleUid: string }; name: string } }).resumeEntry(managed);
check(inventory.launch.sessionId === sessionId, "manager preservation records the exact current Pi session");
const legacyInventory = { ...inventory, launch: { ...inventory.launch, sessionId: undefined, sessionStatePath: undefined } };
const legacyPath = join(workspaceRoot, ".cotal", "pi-sessions", `${legacyInventory.name}-${legacyInventory.identity.lifecycleUid}.json`);
writeFileSync(legacyPath, JSON.stringify({ version: 1, sessionId, status: "running" }) + "\n");
type RetainedOutcome = { kind: "bound"; sessionId: string } | { kind: "not-applicable" } | { kind: "no-binding"; cause: string; disposition?: "held" };
type RetainedFn = { retainedSessionId(entry: typeof legacyInventory, connector: Connector, context: { exitProved: boolean }): Promise<RetainedOutcome> };
const NO_EXIT_PROOF = { exitProved: false } as const;
const bridged = await (manager as unknown as RetainedFn).retainedSessionId(legacyInventory, connector, NO_EXIT_PROOF);
check(bridged.kind === "bound" && bridged.sessionId === sessionId, "an older inventory recovers the exact session from lifecycle-keyed upgrade state");
rmSync(legacyPath, { force: true });
await assert.rejects(
  () => (manager as unknown as RetainedFn).retainedSessionId(legacyInventory, connector, NO_EXIT_PROOF),
  /refusing to resume fresh/,
  "an older inventory without upgrade state must fail loud instead of losing context",
);
checks++;
writeFileSync(statePath, JSON.stringify({ version: 1, sessionId, status: "running" }) + "\n");

// #11983: a non-Pi continuation connector's older inventory (written before that connector declared
// continuation) carries neither sessionId nor sessionStatePath. It must not probe Pi's upgrade
// bridge (a file there names a Pi session, never this connector's) and must refuse naming the
// connector, while the batch keeps the entry (the caller refuses the resume, not silently drops it).
{
  const foreign: Connector = {
    kind: "connector",
    name: "codex",
    supportsSessionContinuation: true,
    buildLaunch(opts): LaunchSpec { throw new Error(`codex buildLaunch must not run in this check (${opts.name})`); },
  };
  // A Pi bridge file exists for this seat: on pre-fix main it was read and its session adopted.
  const trap = join(workspaceRoot, ".cotal", "pi-sessions", `codex-seat-${initialOpts.lifecycleUid}.json`);
  writeFileSync(trap, JSON.stringify({ version: 1, sessionId: "01234567-89ab-7def-8abc-def012345678", status: "running" }) + "\n");
  const older = { ...inventory, name: "codex-seat", launch: { ...inventory.launch, sessionId: undefined, sessionStatePath: undefined } };
  const codexOlder = await (manager as unknown as { retainedSessionId(entry: typeof older, connector: Connector, context: { exitProved: boolean }): Promise<RetainedOutcome> }).retainedSessionId(older, foreign, NO_EXIT_PROOF);
  check(
    codexOlder.kind === "no-binding" && codexOlder.cause === "none-found",
    "a codex entry with neither sessionId, pointer, nor rollout ignores Pi's bridge and reports no-binding",
  );
  // With a recorded pointer, the connector's own state file is the proof (a v2 pointer names the
  // native prompt that must be answered, and a missing file is a broken record, not a Pi probe).
  const pointer = join(workspaceRoot, "codex-state", "codex-seat.json");
  mkdirSync(dirname(pointer), { recursive: true });
  writeFileSync(pointer, JSON.stringify({ version: 1, sessionId, status: "running" }) + "\n");
  const pointerEntry = { ...older, launch: { ...older.launch, sessionStatePath: pointer } };
  const pointed = await (manager as unknown as { retainedSessionId(entry: typeof pointerEntry, connector: Connector, context: { exitProved: boolean }): Promise<RetainedOutcome> }).retainedSessionId(pointerEntry, foreign, NO_EXIT_PROOF);
  check(pointed.kind === "bound" && pointed.sessionId === sessionId, "a codex entry with a recorded pointer recovers its session from that pointer");
  writeFileSync(pointer, JSON.stringify({ version: 2, connector: "codex", status: "prompt", prompt: "Trust project folder?", cwd: workspaceRoot }) + "\n");
  await assert.rejects(
    () => (manager as unknown as { retainedSessionId(entry: typeof pointerEntry, connector: Connector, context: { exitProved: boolean }): Promise<RetainedOutcome> }).retainedSessionId(pointerEntry, foreign, NO_EXIT_PROOF),
    /recorded session state .*Trust project folder\?|Trust project folder\? .*refusing to resume fresh/,
    "a codex pointer at a prompt is a specific refusal, not a generic one",
  );
  checks++;
  rmSync(pointer, { force: true });
  await assert.rejects(
    () => (manager as unknown as { retainedSessionId(entry: typeof pointerEntry, connector: Connector, context: { exitProved: boolean }): Promise<RetainedOutcome> }).retainedSessionId(pointerEntry, foreign, NO_EXIT_PROOF),
    (error: unknown) => error instanceof Error && error.message.includes("recorded session state") && error.message.includes("refusing to resume fresh") &&
      !error.message.includes("pi-sessions") && !error.message.includes("Reload the live Pi seat"),
    "a codex pointer that cannot be read refuses without Pi's remedy",
  );
  checks++;
  // Same shape for opencode: one connector name apart, no special case either way.
  const openConnector: Connector = { ...foreign, name: "opencode" };
  const openEntry = { ...inventory, name: "open-seat", launch: { ...inventory.launch, sessionId: undefined, sessionStatePath: undefined } };
  const openOlder = await (manager as unknown as { retainedSessionId(entry: typeof openEntry, connector: Connector, context: { exitProved: boolean }): Promise<RetainedOutcome> }).retainedSessionId(openEntry, openConnector, NO_EXIT_PROOF);
  check(
    openOlder.kind === "no-binding" && openOlder.cause === "check-failed",
    "an opencode entry with neither sessionId, pointer, nor exit proof ignores Pi's bridge and reports check-failed",
  );
  // Claude Code declared continuation after its seats were already being preserved without a session
  // pointer. On main such a seat resumed in a new conversation; with no events WAL match it still
  // resumes, as before, rather than refusing. When a single Cotal events WAL matches, it resumes
  // that conversation.
  const claudeConnector: Connector = { ...foreign, name: "claude" };
  const claudeEntry = { ...inventory, name: "claude-seat", launch: { ...inventory.launch, sessionId: undefined, sessionStatePath: undefined } };
  const claudeRetained = await (manager as unknown as { retainedSessionId(entry: typeof claudeEntry, connector: Connector, context: { exitProved: boolean }): Promise<RetainedOutcome> }).retainedSessionId(claudeEntry, claudeConnector, NO_EXIT_PROOF);
  check(claudeRetained.kind === "not-applicable", "a claude entry preserved before its connector recorded sessions resumes in a new conversation, as before, and is not refused");
  const claudeWalId = "01999999-9999-7999-8999-000000000456";
  const walHash = (v: string): string => createHash("sha256").update(v).digest("hex").slice(0, 16);
  const claudePrincipal = principalKey(DEV_OWNER, "seatid").key;
  const claudeWalDir = join(workspaceRoot, ".cotal", "events", walHash("smoke"), walHash(claudePrincipal), walHash(claudeWalId));
  mkdirSync(claudeWalDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(claudeWalDir, "wal.json"), JSON.stringify({ space: "smoke", principal: claudePrincipal, threadId: claudeWalId }) + "\n", { mode: 0o600 });
  try {
    const claudeBound = await (manager as unknown as { retainedSessionId(entry: typeof claudeEntry, connector: Connector, context: { exitProved: boolean }): Promise<RetainedOutcome> }).retainedSessionId(claudeEntry, claudeConnector, NO_EXIT_PROOF);
    check(claudeBound.kind === "bound" && claudeBound.sessionId === claudeWalId, "a claude entry with a matching Cotal events WAL resumes that conversation");
  } finally {
    rmSync(join(workspaceRoot, ".cotal", "events"), { recursive: true, force: true });
  }
  rmSync(trap, { force: true });
}

// Fourth crash in the rolling window is a loop: no fourth spawn and normal terminal cleanup runs.
const errors: string[] = [], print = console.error;
console.error = (...args: unknown[]) => { errors.push(args.join(" ")); print(...args); };
handles.at(-1)!.crash();
await waitFor(() => !agents.has(managed.name), "crash-loop retirement");
check(errors.some((line) => line.startsWith("! pi-seat: crash loop (4 crashes in ")), "the log names the crash loop and no agent program");
check(spawnedOpts.length === 3, "the fourth crash starts no replacement process");
check(!agents.has(managed.name), "crash-loop exhaustion retires the seat");
check(!existsSync(statePath), "terminal cleanup removes the managed session-state carrier");

// Deliberate terminal never restarts.
const deliberateHandle = makeHandle("pi-stop", { command: "true", args: [], env: {} });
const deliberate = {
  ...managed,
  name: "pi-stop",
  id: "stopid",
  handle: deliberateHandle,
  terminalizing: false,
  restart: { ...managed.restart, crashes: [], recovering: false, armed: true },
};
writeFileSync(statePath, JSON.stringify({ version: 1, sessionId, status: "quit" }) + "\n");
agents.set(deliberate.name, deliberate);
const before = spawnedOpts.length;
(manager as unknown as { onAgentExit(agent: typeof deliberate): void }).onAgentExit(deliberate);
check(spawnedOpts.length === before, "a deliberate terminal starts no replacement");
check(!agents.has(deliberate.name), "a deliberate terminal follows normal cleanup");

// A seat whose session state cannot be read is retired, and the log blames no agent program.
rmSync(statePath, { force: true });
const unread = {
  ...managed, name: "unread-state", id: "unreadid", handle: makeHandle("unread-state", { command: "true", args: [], env: {} }), terminalizing: false,
  restart: { ...managed.restart, crashes: [], recovering: false, armed: true },
};
agents.set(unread.name, unread);
(manager as unknown as { onAgentExit(agent: typeof unread): void }).onAgentExit(unread);
check(!agents.has(unread.name) && errors.some((line) => line.startsWith("! unread-state: cannot tell from its session state whether to recover it: ")), "an unreadable session state is named without an agent program");
check(errors.every((line) => !/\bPi\b/.test(line)), "no line of the Manager's log about a lost seat names Pi");
console.error = print;

// The same recovery entry refuses missing/failed proof without declaring outstanding work done.
for (const mode of ["absent", "rejected", "pending", "retired", "timeout"] as const) {
  const handle = makeHandle(`closure-${mode}`, { command: "true", args: [], env: {} });
  let closeWork!: () => void;
  if (mode === "absent") delete handle.waitForWorkExit;
  else if (mode === "rejected") handle.waitForWorkExit = async () => { throw new Error("ownership unknown"); };
  else handle.waitForWorkExit = () => new Promise<void>((resolve) => { closeWork = resolve; });
  const row = {
    ...managed, name: handle.name, id: `closure_${mode}`, handle, terminalizing: false,
    restart: { ...managed.restart, crashes: [], recovering: false, armed: true },
  };
  writeFileSync(statePath, JSON.stringify({ version: 1, sessionId, status: "running" }) + "\n");
  agents.set(row.name, row);
  handle.crash();
  const before = spawnedOpts.length;
  (manager as unknown as { onAgentExit(agent: typeof row): void }).onAgentExit(row);
  if (mode === "pending" || mode === "retired") {
    await waitFor(() => closeWork !== undefined, `${mode} closure requested`);
    await new Promise((resolve) => setTimeout(resolve, 30));
    check(spawnedOpts.length === before, `${mode}: no replacement before work closure`);
    if (mode === "retired") { row.terminalizing = true; agents.delete(row.name); }
    closeWork();
  }
  if (mode === "pending") {
    await waitFor(() => spawnedOpts.length === before + 1 && !row.restart.recovering, "closed work restart");
    check(agents.get(row.name) === row, "proved closure permits recovery under the existing lifecycle");
    row.terminalizing = true;
    row.handle.stop();
    agents.delete(row.name);
  } else {
    await waitFor(() => !agents.has(row.name), `${mode} refusal`, 12_000);
    if (mode === "timeout") closeWork(); // A late proof must never revive the timed-out retry.
    await new Promise((resolve) => setTimeout(resolve, 30));
    check(spawnedOpts.length === before, `${mode}: no replacement after unknown work or concurrent retirement`);
  }
}

// A successor cannot turn a missing reference or an ordinary process reap into work closure.
const recover = manager as unknown as {
  restartSupervisedSeat(row: { alias: string; runtime?: { kind: string; id: string } }, record: { supervise: { restarts: number; windowMs: number }; crashes: number[] }): Promise<string | undefined>;
};
const storedPolicy = { supervise: { restarts: 1, windowMs: 60_000 }, crashes: [] };
check((await recover.restartSupervisedSeat({ alias: "orphan" }, storedPolicy))?.includes("no durable custody reference"), "successor refuses missing durable work custody");
check((await recover.restartSupervisedSeat({ alias: "orphan", runtime: { kind: "fake", id: "owned" } }, storedPolicy))?.includes("cannot prove prior local work ended"), "successor refuses a runtime without durable work closure");

for (const server of servers) try { server.close(); } catch { /* already closed */ }
for (const dir of controlDirs) rmSync(dir, { recursive: true, force: true });
rmSync(workspaceRoot, { recursive: true, force: true });
console.log(`pi session recovery smoke: ${checks} checks passed`);
