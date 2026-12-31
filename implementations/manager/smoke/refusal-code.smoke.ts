// Refusal codes through the built Manager's public startAgent and described wire commands.
// A registered custody runtime refuses before acceptance. No agent process is launched.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect } from "@nats-io/transport-node";
import "@cotal-ai/connector-opencode";
import { trustProject } from "@cotal-ai/workspace";
import {
  DEV_OWNER, EP_LAUNCH_DEPENDENCY, EpEnvelopeError, invokeCommand, lifecycleBlocked, mintLifecycleUid, newIdentity,
  registry, renderLifecycleBlocked, resolveService, type Connector, type ControlReply, type EpErrorCode, type RuntimeProvider,
  isReachable, type RuntimeReference,
} from "@cotal-ai/core";
import {
  SMOKE_BROKER_TOKEN, awaitBrokerReady, emitSentinel, freePort, killAndAwaitExit, teardownOnSignal,
} from "@cotal-ai/smoke-kit";
import { installUnlaunchableOpenCode } from "./_unlaunchable-opencode.js";

const root = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}refusal-code-`));
process.env.COTAL_HOME = join(root, "home");
process.env.XDG_CONFIG_HOME = join(root, "config");
// Import the built public package after isolating its machine-local state.
const { Manager } = await import("../dist/index.js");
const workspaceRoot = join(root, "workspace");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
writeFileSync(join(workspaceRoot, ".cotal", "agents", "worker.md"), "---\nname: worker\n---\n");

let refusal: unknown;
let reservations = 0;
let launches = 0;
let refuseReservation = true;
registry.register({
  kind: "runtime", name: "refusal-code", available: () => true,
  create: () => ({
    kind: "refusal-code",
    streamsTerminal: false,
    reserve(): RuntimeReference {
      reservations++;
      if (refuseReservation) throw refusal;
      return { kind: "refusal-code", id: mintLifecycleUid() };
    },
    async reap() { throw new Error("a refused reservation has no custody to reap"); },
    spawn() { launches++; throw new Error("a refused reservation must not launch"); },
  }),
} as RuntimeProvider);
registry.register({
  kind: "connector", name: "refusal-code", requires: ["node"],
  buildLaunch() { throw new Error("a refused reservation must not build a launch"); },
} as Connector);

// A harness that needs Full access without a terminal, as Claude Code does on Windows: where its seat
// mode says so, and by default in a managed folder. And a runtime that starts its seats on another computer.
registry.register({
  kind: "connector", name: "refusal-full", requires: ["node"],
  seatModes: () => [{ id: "structured", label: "Structured" }, { id: "interactive", label: "Interactive" }],
  needsFullAccess: (opts) => opts.launchOptions?.["seat-mode"] === "structured" || (opts.launchOptions?.["seat-mode"] === undefined && opts.cwd !== undefined),
  buildLaunch() { throw new Error("a refused start must not build a launch"); },
} as Connector);
// A computer where no command of the agent could run.
const unable = new EpEnvelopeError("unavailable", "this computer can't run the agent's commands", [{ kind: EP_LAUNCH_DEPENDENCY }], "not-executed");
let looks = 0;
registry.register({
  kind: "connector", name: "refusal-preflight", requires: ["node"],
  async preflightLaunch(opts, cwd) { looks++; assert.deepEqual([opts.name, opts.workspaceRoot, cwd], ["worker", workspaceRoot, workspaceRoot]); throw unable; },
  buildLaunch() { throw new Error("a refused start must not build a launch"); },
} as Connector);
const elsewhere = (): never => { launches++; throw new Error("a refused enrollment must not launch"); };
registry.register({
  kind: "runtime", name: "refusal-elsewhere", available: () => true,
  create: () => ({ kind: "refusal-elsewhere", streamsTerminal: false, spawn: elsewhere, spawnDelegated: elsewhere }),
} as RuntimeProvider);

const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = "refusal-code";
const broker = spawn("nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", join(root, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker);
const opencode = installUnlaunchableOpenCode(root);
const manager = new Manager({ space, servers, workspaceRoot, runtime: "refusal-code" });
let nc: Awaited<ReturnType<typeof connect>> | undefined;
let passed = 0;
let failed = 0;
async function cell(name: string, check: () => void | Promise<void>) {
  try { await check(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failed++; console.error(`FAIL ${name}`, error); }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 60, delayMs: 100 });
  await manager.start();
  nc = await connect({ servers, maxReconnectAttempts: 0 });
  const caller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
  const service = await resolveService(nc, space, "manager", caller);
  const wire = async (command: string, args?: Record<string, unknown>) =>
    (await invokeCommand(nc!, space, service, command, args, {})).reply;
  const rows = async () => {
    const reply = await wire("ps");
    assert.ok(reply.ok);
    return reply.data as { name: string }[];
  };
  const persona = join(workspaceRoot, ".cotal", "agents", "opencode-denial.md");
  trustProject(workspaceRoot);
  writeFileSync(persona, '---\nname: opencode-denial\nagent: opencode\nlaunchOptions: {permissions: []}\n---\n');
  const namedRefusal = (reply: Awaited<ReturnType<typeof wire>>, path: string) => {
    assert.equal(reply.ok, false);
    assert.equal(reply.error?.code, "bad-request");
    assert.equal(reply.error?.outcome, "not-executed");
    assert.ok(reply.error?.message.startsWith(`Persona file ${JSON.stringify(path)}: OpenCode does not support \`launchOptions.permissions\`.`), reply.error?.message);
  };
  await cell("opencode-permissions managed: bad-request not-executed; no row or runtime call", async () => {
    const before = [reservations, launches, (await rows()).length];
    namedRefusal(await wire("spawn", { name: "opencode-denial", events: false }), persona);
    namedRefusal(await wire("spawn", { name: "worker", agent: "opencode", events: false, launchOptions: { permissions: null } }),
      join(workspaceRoot, ".cotal", "agents", "worker.md"));
    assert.deepEqual([reservations, launches, (await rows()).length], before);
    if (opencode.launched()) assert.fail(`OpenCode harness was launched during managed refusal; arguments:\n${opencode.recordedArgs()}`);
  });
  await cell("opencode-permissions manifest: bad-request not-executed; no row or runtime call", async () => {
    const before = [reservations, launches, (await rows()).length];
    const reply = await wire("launch", { runId: "opencode-refusal", name: "manifest-denial", spec: {
      apiVersion: "cotal-launch/v1", space, runId: "opencode-refusal",
      agents: [{ name: "manifest-denial", agent: "opencode", events: false, subscribe: [], allowSubscribe: [], allowPublish: [],
        launchOptions: { permissions: false }, hash: "opencoderefusal" }],
    } });
    assert.deepEqual([reply.ok, reply.error?.code, reply.error?.outcome], [false, "bad-request", "not-executed"]);
    assert.ok(reply.error?.message.startsWith('Persona "manifest-denial": OpenCode does not support `launchOptions.permissions`.'), reply.error?.message);
    assert.deepEqual([reservations, launches, (await rows()).length], before);
  });
  await cell("an inline manifest refused for its owner leaves the existing run file byte for byte", async () => {
    const owner = `u_${"a".repeat(26)}`;
    const otherOwner = `u_${"b".repeat(26)}`;
    const runId = "owner-refusal";
    const name = "owner-refusal-seat";
    const runDir = join(workspaceRoot, ".cotal", "run");
    const runFile = join(runDir, `${runId}.json`);
    const spec = { apiVersion: "cotal-launch/v1", space, owner, runId,
      agents: [{ name, agent: "opencode", events: false, subscribe: [], allowSubscribe: [], allowPublish: [], hash: "original" }] };
    const original = Buffer.from(`${JSON.stringify(spec)}\n`);
    mkdirSync(runDir, { recursive: true });
    writeFileSync(runFile, original, { flag: "wx", mode: 0o600 });

    // Exercise the real inline launch door with a subject from another owner in the open-broker fixture.
    const state = manager as unknown as { userMode: boolean };
    const wasUserMode = state.userMode;
    state.userMode = true;
    try {
      const userService = { ...service, caller: { ...caller, owner: otherOwner } };
      const reply = (await invokeCommand(nc!, space, userService, "launch", { runId, name,
        spec: { ...spec, agents: [{ ...spec.agents[0]!, hash: "replacement" }] } }, {})).reply;
      assert.equal(reply.ok, false);
      assert.equal(reply.error?.outcome, "not-executed");
      assert.match(reply.error?.message ?? "", /not authorized: run owner-refusal was applied under another owner/);
      assert.deepEqual(readFileSync(runFile), original);
      assert.equal(existsSync(join(runDir, runId, "agents", `${name}.md`)), false);
    } finally { state.userMode = wasUserMode; }
  });
  const blocked = lifecycleBlocked("permission-denied", "the issuance gate is retired", {
    blockedOp: "activation", gateState: "retired", opId: "refusal-op", remedy: "retry",
  });
  const revokedProxy = Proxy.revocable({}, {});
  revokedProxy.revoke();
  const cases = [
    { name: "permission-denied", error: new EpEnvelopeError("permission-denied", "credential family retired"), code: "permission-denied" },
    { name: "lifecycle-blocked", error: blocked, code: "permission-denied" },
    { name: "extension-code", error: new EpEnvelopeError("org.example.refused" as EpErrorCode, "runtime policy refused"), code: "org.example.refused" },
    { name: "failed-precondition control", error: new EpEnvelopeError("failed-precondition", "capacity reached"), code: "failed-precondition" },
    { name: "plain Error control", error: new Error("runtime unavailable"), code: undefined },
    { name: "unreadable rejection control", error: revokedProxy.proxy, code: undefined },
  ];
  for (const test of cases) {
    refusal = test.error;
    const message = test.error === revokedProxy.proxy ? "an unreadable rejection" : renderLifecycleBlocked((test.error as Error).message, test.error);
    const details = test.error === blocked ? blocked.details : undefined;
    await cell(`startAgent ${test.name} retains code, rendered message and details`, async () => {
      const before = reservations;
      const reply = await manager.startAgent({ name: "worker", agent: "refusal-code", events: false });
      assert.equal(reservations, before + 1, "public startAgent reaches runtime.reserve");
      assert.equal(reply.ok, false);
      assert.equal(reply.error, message);
      assert.deepEqual(reply.details, details);
      assert.equal(reply.code, test.code);
    });
    for (const command of ["spawn", "launch"] as const) {
      await cell(`${command} ${test.name} retains the refusal on the wire`, async () => {
        const before = reservations;
        const args = command === "spawn" ? { name: "worker", agent: "refusal-code", events: false } : {
          runId: "refusal-run", name: "worker", spec: {
            apiVersion: "cotal-launch/v1", space, runId: "refusal-run",
            agents: [{ name: "worker", agent: "refusal-code", events: false, subscribe: [], allowSubscribe: [], allowPublish: [], hash: "refusal" }],
          },
        };
        const reply = await wire(command, args);
        assert.equal(reservations, before + 1, "described command reaches runtime.reserve");
        assert.equal(reply.ok, false);
        assert.equal(reply.error?.message, message);
        assert.deepEqual(reply.error?.details, details);
        assert.equal(reply.error?.code, test.code ?? "failed-precondition");
        assert.equal(reply.error?.outcome, undefined, "reservation refusal does not invent rollback proof");
      });
    }
  }

  await cell("a computer that can't run the agent refuses it before anything is reserved or accepted", async () => {
    const before = [reservations, looks], options = { name: "worker", agent: "refusal-preflight", events: false };
    const reply = await manager.startAgent(options);
    assert.deepEqual([reply.ok, reply.code, reply.error, reply.outcome, reply.details], [false, "unavailable", unable.message, "not-executed", unable.details]);
    const spawned = await wire("spawn", options);
    assert.deepEqual([spawned.ok, spawned.error?.code, spawned.error?.message, spawned.error?.outcome, spawned.error?.details], [false, "unavailable", unable.message, "not-executed", unable.details]);
    assert.deepEqual([reservations, looks], [before[0], before[1]! + 2]);
  });

  // Exercise the actual enrollment/staged-secret cleanup path without rebuilding a hosted
  // authority stack. This fixture switches only the mode and host callbacks on the already
  // started open manager, then restores them before shutdown. It is not hosted-auth admission
  // coverage. A host callback that refuses returns no material and creates no remote grant.
  await import("@cotal-ai/auth"); // register the real provider used by enrollUserAgent
  const hostState = manager as unknown as {
    userMode: boolean;
    config: { remoteAuthority: { owner: string; authorizeAdmin(): Promise<boolean>; enrollManagedAgent(request: { target: { allowSubscribe?: string[]; capabilities?: string[]; tokenHash: string }; requestId?: string }): Promise<never> } | undefined };
    userProvision: { delegatedMeshRecord(): unknown };
  };
  const savedMode = hostState.userMode;
  const savedAuthority = hostState.config.remoteAuthority;
  const owner = "u_aaaaaaaaaaaaaaaaaaaaaaaaaa";
  let enrollments = 0;
  const enrollmentDetails = [{ kind: "org.example.enrollment-refusal", retryable: false }];
  // Unknown enrollment outcomes retain their persona. Give every entry-point cell its own
  // persona so a retained request cannot mask the refusal the next cell is testing.
  let enrollmentPersona = 0;
  const freshEnrollmentPersona = () => {
    const name = `worker_${++enrollmentPersona}`;
    writeFileSync(join(workspaceRoot, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\n---\n`);
    return name;
  };
  try {
    refuseReservation = false;
    hostState.userMode = true;
    // Fakes a hosted manager on a manager built without one, through the config cast.
    hostState.config.remoteAuthority = {
      owner,
      authorizeAdmin: async () => true,
      enrollManagedAgent: async () => { enrollments++; throw refusal; },
    };
    for (const test of [
      { name: "permission-denied", error: new EpEnvelopeError("permission-denied", "enrollment retired", enrollmentDetails, "not-executed"), code: "permission-denied" },
      { name: "conflict", error: new EpEnvelopeError("conflict", "enrollment held", enrollmentDetails, "not-executed"), code: "conflict" },
      { name: "unproven envelope control", error: new EpEnvelopeError("permission-denied", "enrollment outcome unknown"), code: undefined },
      { name: "plain Error control", error: new Error("enrollment unavailable"), code: undefined },
    ]) {
      refusal = test.error;
      const expectedError = (name: string) => `agent auth preflight failed for "${name}": ${test.error.message}`
        + (test.code === undefined
          ? `; the name "${name}" is held by this manager's earlier enrollment. Retry this persona with the same caller to replay it. Once it launches, stop it before changing its authority`
          : "");
      const expectedDetails = test.code === undefined ? undefined : enrollmentDetails;
      await cell(`startAgent enrollment ${test.name} retains classified refusal`, async () => {
        const name = freshEnrollmentPersona();
        const before = enrollments;
        const reply = await manager.startAgent({ name, agent: "refusal-code", events: false });
        assert.equal(enrollments, before + 1, "public startAgent reaches host enrollment");
        assert.equal(reply.ok, false);
        assert.equal(reply.error, expectedError(name));
        assert.equal(reply.code, test.code);
        assert.deepEqual(reply.details, expectedDetails);
      });
      for (const command of ["spawn", "launch"] as const) {
        await cell(`${command} enrollment ${test.name} keeps classification and outcome`, async () => {
          const name = freshEnrollmentPersona();
          const before = enrollments;
          const args = command === "spawn" ? { name, agent: "refusal-code", events: false } : {
            runId: "enrollment-refusal", name, spec: {
              apiVersion: "cotal-launch/v1", space, owner, runId: "enrollment-refusal",
              agents: [{ name, agent: "refusal-code", events: false, subscribe: [], allowSubscribe: [], allowPublish: [], hash: "enrollment" }],
            },
          };
          // launch's owner-equality check must see a user principal, not the open fixture caller.
          const userService = { ...service, caller: { ...caller, owner } };
          const reply = (await invokeCommand(nc!, space, userService, command, args, {})).reply;
          assert.equal(enrollments, before + 1, "described command reaches host enrollment");
          assert.equal(reply.ok, false);
          assert.equal(reply.error?.message, expectedError(name));
          assert.equal(reply.error?.code, test.code ?? "failed-precondition");
          assert.deepEqual(reply.error?.details, expectedDetails);
          assert.equal(reply.error?.outcome, test.code === undefined ? undefined : "not-executed");
        });
      }
    }

    await cell("a file permission lost after an unanswered enrollment: the kept enrollment stays as it was sent, and nothing says that nothing was done", async () => {
      const name = freshEnrollmentPersona(), seen: { capabilities: string[] | undefined; tokenHash: string; requestId?: string }[] = [];
      const host = hostState.config.remoteAuthority, answers = [new Error("no answer"), new EpEnvelopeError("permission-denied", "scope [artifacts] beyond [spawn]", undefined, "not-executed")];
      hostState.config.remoteAuthority = { owner, authorizeAdmin: async () => true, enrollManagedAgent: async (request: { target: { capabilities?: string[]; tokenHash: string }; requestId?: string }) => {
        seen.push({ capabilities: request.target.capabilities, tokenHash: request.target.tokenHash, requestId: request.requestId });
        throw answers[Math.min(seen.length, answers.length) - 1]!;
      } };
      try {
        const asks = (callerCapabilities?: string[]) => manager.startAgent({ name, agent: "refusal-code", events: false, ...(callerCapabilities ? { callerCapabilities } : {}) });
        const unanswered = await asks(["artifacts"]), refused = await asks(["artifacts"]);
        const less = [await asks(["artifacts-read"]), await asks()];
        for (const reply of [unanswered, refused, ...less]) assert.deepEqual([reply.ok, reply.code, reply.outcome], [false, undefined, undefined]);
        assert.match(refused.error ?? "", /is held by this manager's earlier enrollment/);
        for (const reply of less) assert.match(reply.error ?? "", /earlier enrollment with different launch authority/);
        assert.deepEqual(seen.map((s) => s.capabilities), [["artifacts"], ["artifacts"]]);
        assert.equal(new Set(seen.map((s) => `${s.tokenHash} ${s.requestId}`)).size, 1);
      } finally { hostState.config.remoteAuthority = host; }
    });

    await cell("files: false names a list to the host, which would fill in its own defaults for a missing one", async () => {
      const seen: (string[] | undefined)[] = [], host = hostState.config.remoteAuthority;
      hostState.config.remoteAuthority = { owner, authorizeAdmin: async () => true, enrollManagedAgent: async (request: { target: { capabilities?: string[] } }) => {
        seen.push(request.target.capabilities);
        throw new EpEnvelopeError("permission-denied", "refused by the stand-in host", undefined, "not-executed");
      } };
      try {
        for (const files of [undefined, false]) await manager.startAgent({ name: freshEnrollmentPersona(), agent: "refusal-code", events: false, ...(files === false ? { files } : {}) });
        assert.deepEqual(seen, [undefined, []]);
      } finally { hostState.config.remoteAuthority = host; }
    });

    await cell("control: the channels that a helper takes from its starter hold the name in the same way", async () => {
      const name = freshEnrollmentPersona(), seen: string[] = [];
      const host = hostState.config.remoteAuthority, answers = [new Error("no answer"), new EpEnvelopeError("permission-denied", "allowSubscribe [b] beyond [a]", undefined, "not-executed")];
      hostState.config.remoteAuthority = { owner, authorizeAdmin: async () => true, enrollManagedAgent: async (request: { target: { allowSubscribe?: string[] } }) => {
        seen.push((request.target.allowSubscribe ?? []).join());
        throw answers[Math.min(seen.length, answers.length) - 1]!;
      } };
      try {
        const asks = (allowSubscribe: string[]) => manager.startAgent({ name, agent: "refusal-code", events: false, callerAcl: { allowSubscribe, allowPublish: [] } });
        const replies = [await asks(["a", "b"]), await asks(["a", "b"]), await asks(["a"])];
        for (const reply of replies) assert.deepEqual([reply.ok, reply.code, reply.outcome], [false, undefined, undefined]);
        assert.match(replies[1]!.error ?? "", /is held by this manager's earlier enrollment/);
        assert.match(replies[2]!.error ?? "", /earlier enrollment with different launch authority/);
        assert.deepEqual(seen, ["a,b", "a,b"]);
      } finally { hostState.config.remoteAuthority = host; }
    });

    // On another computer the seat starts through `cotal spawn`, which names no managed folder and asks
    // nobody about Full access. So one without a terminal can't start there, and one that opens in a
    // terminal needs nobody's yes. Nobody has decided here.
    refusal = new EpEnvelopeError("permission-denied", "enrollment retired", enrollmentDetails, "not-executed");
    hostState.userProvision.delegatedMeshRecord = () => ({});
    for (const [runtime, mode, what, reaches, says] of [
      ["refusal-elsewhere", "structured", "without a terminal on another computer is refused before enrollment, with the reason", 0, /runtime "refusal-elsewhere" starts agents on another computer, where an agent with Full access needs a terminal/],
      ["refusal-elsewhere", undefined, "that opens in a terminal there goes on to enrollment", 1, /enrollment retired/],
      ["refusal-code", undefined, "here is refused by this computer's choice before enrollment", 0, /Nobody has allowed Full access/],
    ] as const) await cell(`a Full access seat ${what}`, async () => {
      const name = freshEnrollmentPersona(), before = enrollments;
      const reply = await manager.startAgent({ name, agent: "refusal-full", runtime, events: false, ...(mode && { launchOptions: { "seat-mode": mode } }) });
      assert.deepEqual([reply.ok, enrollments - before], [false, reaches], reply.error);
      assert.match(reply.error ?? "", says);
    });
  } finally {
    hostState.userMode = savedMode;
    // Restores the config of the manager built without a hosting authority.
    hostState.config.remoteAuthority = savedAuthority;
    refuseReservation = true;
  }

  // Non-action producers currently return uncoded refusals. Inject their ControlReply at the
  // producer only, then cross the real described models handler and envelope serialization.
  const producer = manager as unknown as { opModels(args: Record<string, unknown>): Promise<ControlReply> };
  const original = producer.opModels;
  try {
    for (const code of ["permission-denied", "org.example.refused", undefined]) {
      producer.opModels = async () => ({ ok: false, error: "catalog refused", ...(code ? { code: code as EpErrorCode } : {}), details: blocked.details });
      await cell(`non-action unwrap retains ${code ?? "uncoded compatibility"} and details`, async () => {
        const reply = await wire("models", { agent: "refusal-code" });
        assert.equal(reply.ok, false);
        assert.equal(reply.error?.message, "catalog refused");
        assert.equal(reply.error?.code, code ?? "failed-precondition");
        assert.deepEqual(reply.error?.details, blocked.details);
      });
    }
  } finally { producer.opModels = original; }
  await cell("refused reservations never launch or hold a managed agent", async () => {
    assert.equal(launches, 0);
    const reply = await wire("status");
    assert.equal(reply.ok, true);
    assert.equal((reply.data as { agentCount: number }).agentCount, 0);
  });
} finally {
  await nc?.drain();
  try { await manager.stop(); }
  finally { opencode.dispose(); await killAndAwaitExit(broker); releaseBroker(); }
}

emitSentinel({ passed, failed });
if (failed) process.exitCode = 1;
