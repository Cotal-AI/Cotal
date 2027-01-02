import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { editLiveRights, ensureCalloutAuth, grantActor, grantManagedActor, revokeManagedActor } from "@cotal-ai/auth";
import {
  CotalEndpoint, EP_ENVELOPE_V, EpEnvelopeError, actorLedgerSource, createSpaceAuth, epRequestSubject, instanceOnlyManagerCapabilities,
  mintAcceptedToken, mintCreds, mintGeneration, mintLifecycleUid, newIdentity, parseEpSubject, principalKey, registry,
  setupSpaceStreams, withIssuerSession, type EpCaller, type EpCapability, type EpServeContext, type IssuedCaller,
  type Connector, type Presence, type RuntimeProvider, type SpaceAuth,
} from "@cotal-ai/core";
import { bootIdentity, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { daemonManagerRoot } from "../../../bin/daemon/manager-root.js";
import { nothingLaunched } from "../../../bin/daemon/manager-status.js";
import { localManagerGrantReader } from "../src/current-grant.js";
import { HOST_RESTART_DROP_DETAIL, rememberHostRestartDrop } from "../src/host-restart-drops.js";
import { Manager } from "../src/manager.js";
import { processHost } from "../src/runtime/stopped-processes.js";
import { readSeatRecord, removeSeatRecord, writeSeatRecord } from "../src/resume.js";
import { bootBroker } from "./_boot-broker.js";

// The replacement fixture never exchanges a bearer or starts a model process.
if (process.argv[2] === "agent-bearer") process.exit(0);

const boot = bootIdentity(), host = processHost();
if (boot === undefined || host === undefined) skipSuite("host-restart drops need boot and machine evidence");
const earlierBoot = process.platform === "win32" ? String(Number(boot) - 1) : "00000000-0000-4000-8000-000000000001";
assert.notEqual(boot, earlierBoot);
const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "cotal-restart-drop-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = join(root, "home");
const space = "restart-drop", name = "dropped_child", owner = "u_abcdefghijklmnopqrstuvwxy2";
const instanceId = mintLifecycleUid(), lifecycleUid = mintLifecycleUid();
const starter = { owner, actor: "starter", uid: mintLifecycleUid() };

function recordLive(uid = lifecycleUid, workspaceRoot = root): void {
  const file = { kind: "file" as const, path: join(workspaceRoot, "never-read"), sha256: "1".repeat(64) };
  writeSeatRecord(workspaceRoot, { version: "cotal-seat-record/v1", instanceId, crashes: [], launchBoot: earlierBoot, launchHost: host,
    agent: {
      space, name, startedAt: new Date().toISOString(), spawner: `${starter.owner}.${starter.actor}`, dependencies: [],
      identity: { mode: "user", owner, actor: name, lifecycleUid: uid, actorToken: file, sentinelCredential: file, health: { kind: "file", path: file.path } },
      launch: { connector: "opencode", runtime: "pty", cwd: workspaceRoot, events: false, allowSubscribe: [],
        source: { kind: "persona", ref: name, configPath: file.path, configSha256: file.sha256 } },
    },
  });
}

class TestManager extends Manager {
  constructor(workspaceRoot: string, issuer?: { auth: SpaceAuth; servers: string }, runtime = "pty") {
    super({ space, workspaceRoot, servers: issuer?.servers, runtime });
    this.userMode = true;
    this.managerInstanceId = instanceId;
    this.auth = issuer?.auth;
    this.ep = Object.assign(new CotalEndpoint({ space, card: { kind: "endpoint", name: "drop-fixture" } }), {
      waitForPresenceSnapshot: async () => "snapshot" as const,
      getRoster: (): Presence[] => [...this.agents.values()].map((a) => ({
        card: { id: a.id, name: a.name, kind: "agent" }, lifecycleUid: a.lifecycleUid, status: "idle", ts: Date.now(),
      })),
    });
  }

  useCurrentGrantReader(auth: SpaceAuth) {
    const read = mock.fn(localManagerGrantReader(this.config, auth));
    this["startState"].readCurrentGrant = read;
    return read;
  }

  async inspectMissing(caller: EpCaller, admitted = false, agentName = name): Promise<EpEnvelopeError> {
    const defs = admitted ? this["commandDispatch"]["managerHandlers"](new WeakMap()) : this["managerServiceDefs"]();
    const inspect = defs.find((def) => def.command === "inspect")!;
    const requestSubject = epRequestSubject(space, {
      route: { mode: "inst", instanceId }, endpoint: "manager", command: "inspect", caller, nonce: randomBytes(16).toString("base64url"),
    });
    const subject = parseEpSubject(requestSubject);
    assert.ok(subject?.plane === "request");
    const identity = { endpoint: "manager", instanceId, epoch: 0 };
    const request: EpServeContext["request"] = {
      v: EP_ENVELOPE_V, id: mintLifecycleUid(), op: { endpoint: identity.endpoint, command: "inspect" },
      class: "ephemeral", replyExpected: true, deadlineMs: 2_000, args: { name: agentName }, from: { id: principalKey(caller.owner, caller.actor).key, name: caller.actor },
    };
    try { await inspect.handler({ subject, identity, request, requestSubject }); }
    catch (error) {
      if (error instanceof EpEnvelopeError) return error;
      throw error;
    }
    throw new Error(`expected inspect to refuse ${agentName}`);
  }

  async recoverBoot() { await this.sleepComponent.recoverBootSleepers(); }

  restartDrop() { return this.sleepComponent.confirmedRestartDrop(name); }

  /** The lifecycles that this Manager asked the sign-in service to retire. The fixture starts none, so each is confirmed at once. */
  readonly retired: string[] = [];
  protected override trackDeprovision(target: Parameters<Manager["trackDeprovision"]>[0]): void {
    this.retired.push(target.lifecycleUid);
    this.retirement.confirmRetirement(target);
  }
}

function saveManagedCaller(dir: string, actor: string, scope: string[]) {
  const lifecycleUid = mintLifecycleUid();
  grantManagedActor(dir, { owner, actor, lifecycleUid, scope, allowSubscribe: [], allowPublish: [],
    custody: { kind: "foreground" }, tokenHash: randomBytes(32).toString("hex") });
  return { owner, actor, uid: lifecycleUid };
}

async function issueCaller(issuer: { auth: SpaceAuth; servers: string }, caller: EpCaller, mayWake: boolean): Promise<IssuedCaller> {
  const { owner, actor, uid } = caller;
  const issued = { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() };
  const caps: EpCapability[] = [{ endpoint: "manager", command: "inspect" }];
  if (mayWake) caps.push({ endpoint: "manager", command: "wake", target: { mode: "owner", tOwner: owner } });
  const endpointCapabilities = instanceOnlyManagerCapabilities(caps, instanceId);
  await withIssuerSession({ ...issuer, space, tls: false }, (s) => mintCreds(issuer.auth, newIdentity(), "agent", {
    lifecycleUid: uid, principal: { owner, actor }, endpointCapabilities, expiresInSeconds: 300, issued,
    issuance: { mode: "issue", store: s.store, accepted: s.accepted, sources: [actorLedgerSource(space, owner, actor, uid)] },
  }));
  return { ...caller, generation: issued.generation };
}

async function checkInspectMissReads(label: string, manager: TestManager, caller: EpCaller, readCount: () => number, expectedReads: number): Promise<void> {
  const unusedName = "never_used";
  const before = readCount();
  const unused = (await manager.inspectMissing(caller, false, unusedName)).toEpError();
  const afterUnused = readCount();
  const dropped = (await manager.inspectMissing(caller)).toEpError();
  const unusedReads = afterUnused - before, droppedReads = readCount() - afterUnused;
  assert.equal(unused.code, "not-found", JSON.stringify(unused));
  assert.equal(unused.message, `no agent "${unusedName}"`);
  assert.deepEqual(dropped, { ...unused, message: `no agent "${name}"` });
  check(label, unusedReads === expectedReads && droppedReads === expectedReads, { unusedReads, droppedReads, expectedReads });
}

async function checkLocalIssuer(issuer: { auth: SpaceAuth; servers: string }): Promise<void> {
  const workspace = join(root, "local-issuer");
  mkdirSync(workspace);
  const manager = new TestManager(workspace, issuer);
  const read = manager.useCurrentGrantReader(issuer.auth);
  const readCount = () => read.mock.calls.length;
  const dir = userAuthStateDir(workspace, space);
  const allowedCaller = await issueCaller(issuer, saveManagedCaller(dir, "wake_probe", ["spawn"]), true);
  const reader = await issueCaller(issuer, saveManagedCaller(dir, "read_probe", ["spawn"]), false);
  // Use the same name before it has a record so the miss can be compared byte for byte.
  const absent = (await manager.inspectMissing(reader)).toEpError();
  assert.equal(absent.code, "not-found", JSON.stringify(absent));
  assert.equal(absent.message, `no agent "${name}"`, JSON.stringify(absent));
  const expected = JSON.stringify(absent);
  recordLive(lifecycleUid, workspace);
  rememberHostRestartDrop(workspace, space, instanceId, { name, owner, lifecycleUid, reason: "permission-map-missing" });
  removeSeatRecord(workspace, space, name, lifecycleUid);
  const allowed = await manager.inspectMissing(allowedCaller);
  check("the local issuer caller with current wake authority sees the reason", allowed.code === "failed-precondition" &&
    allowed.outcome === "not-executed" && allowed.details?.some(({ kind }) => kind === HOST_RESTART_DROP_DETAIL) === true &&
    allowed.message.includes("its OpenCode permission map was not saved"), { absent, allowed: allowed.toEpError() });

  const denied = (await manager.inspectMissing(reader)).toEpError();
  check("the local issuer caller without current wake authority sees the same reply as for an unknown name",
    JSON.stringify(denied) === expected, { absent, denied });

  const foreign = { owner: "u_abcdefghijklmnopqrstuvwxy3", actor: "cli", uid: mintLifecycleUid() };
  grantActor(dir, { owner: foreign.owner, actor: foreign.actor, lifecycleUid: foreign.uid, scope: [], allowSubscribe: [], allowPublish: [] });
  const foreignCaller = await issueCaller(issuer, foreign, true);
  const foreignMiss = (await manager.inspectMissing(foreignCaller)).toEpError();
  check("a person signed in under another owner sees the ordinary inspect miss",
    JSON.stringify(foreignMiss) === expected, { absent, foreignMiss });
  await checkInspectMissReads("local helper without wake: equal grant reads for both inspect misses", manager, reader, readCount, 2);
  await checkInspectMissReads("local caller under another owner: equal grant reads for both inspect misses", manager, foreignCaller, readCount, 2);

  const person = { kind: "person", owner, actor: "cli", lifecycleUid: mintLifecycleUid() } as const;
  grantActor(dir, { owner, actor: person.actor, lifecycleUid: person.lifecycleUid, scope: ["spawn"], allowSubscribe: [], allowPublish: [] });
  await editLiveRights({ dir, space, observe: async () => ({
    pluginChannelsEnabled: false, permits: () => true, isCurrent: () => true,
    governs: (approver, target) => approver.owner === target.owner,
  }) }, { space, owner, actor: allowedCaller.actor, lifecycleUid: allowedCaller.uid }, person, {
    kind: "restrict", operationId: randomBytes(16).toString("hex"), expectedRevision: 0, rights: [{ kind: "capability", capability: "spawn" }],
  });
  const deniedAdmission = (await manager.inspectMissing(allowedCaller)).toEpError();
  const narrowed = (await manager.inspectMissing(allowedCaller, true)).toEpError();
  check("taking spawn away live denies inspect and leaves an already admitted inspect with the ordinary miss",
    deniedAdmission.code === "permission-denied" && JSON.stringify(narrowed) === expected, { absent, deniedAdmission, narrowed });

  // The retired caller now fails inspect admission. A miss already admitted before the change
  // still has to recheck the caller's exact lifecycle before disclosing the wake reason.
  assert.ok(revokeManagedActor(dir, owner, allowedCaller.actor));
  const successor = saveManagedCaller(dir, allowedCaller.actor, ["spawn"]);
  assert.notEqual(successor.uid, allowedCaller.uid);
  const retired = (await manager.inspectMissing(allowedCaller, true)).toEpError();
  const reused = (await manager.inspectMissing(await issueCaller(issuer, successor, false))).toEpError();
  check("reusing the caller name after retirement leaves the ordinary inspect miss",
    JSON.stringify(retired) === expected && JSON.stringify(reused) === expected, { absent, retired, reused });
}

const replacementRuntime: RuntimeProvider = {
  kind: "runtime", name: "restart-drop-fixture", available: () => true,
  create: () => ({
    kind: "restart-drop-fixture", streamsTerminal: false, sleepPolicy: "stop",
    spawn(name, spec) {
      const statePath = spec.sessionStatePath;
      assert.ok(statePath, "the replacement fixture supplies its session-state path");
      const writeSession = (status: "running" | "quit") => {
        writeFileSync(statePath, JSON.stringify({ version: 1, sessionId: "replacement-fixture-session", status }), { mode: 0o600 });
      };
      let running = true;
      writeSession("running");
      return {
        name, kind: "restart-drop-fixture", status: () => running ? "running" : "exited",
        stop: () => { writeSession("quit"); running = false; },
        waitForExit: async () => { assert.equal(running, false); },
        interrupt() {}, attach() { throw new Error("fixture has no terminal"); },
      };
    },
  }),
};
const replacementConnector: Connector = {
  kind: "connector", name: replacementRuntime.name, requires: ["node"],
  supportsSleep: true, supportsSessionReopen: true, supportsSessionContinuation: true,
  buildLaunch: ({ workspaceRoot }) => {
    assert.ok(workspaceRoot, "the Manager passes its workspace root");
    return { command: process.execPath, args: [], env: {}, sessionStatePath: join(workspaceRoot, "fixture-session.json") };
  },
};

async function startReplacement(manager: TestManager, workspace: string, auth: SpaceAuth) {
  await ensureCalloutAuth(workspaceSecretStore(workspace), { space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
  const catalog = join(workspace, ".cotal", "agents");
  mkdirSync(catalog, { recursive: true });
  writeFileSync(join(catalog, `${name}.md`), `---\nname: ${name}\n---\nReplacement fixture.\n`, { mode: 0o600 });
  return manager.startAgent({ name, identity: name, agent: replacementRuntime.name, owner, events: false });
}

async function checkFailedWrite(issuer: { auth: SpaceAuth; servers: string }): Promise<void> {
  const workspace = join(root, "failed-write");
  mkdirSync(workspace);
  recordLive(lifecycleUid, workspace);
  const blocked = join(workspace, ".cotal", "host-restart-drops");
  writeFileSync(blocked, "not a directory");
  const manager = new TestManager(workspace, issuer, replacementRuntime.name);

  const messages: string[] = [];
  const errors = mock.method(console, "error", (...args: unknown[]) => { messages.push(args.join(" ")); });
  try { await manager.recoverBoot(); }
  finally { errors.mock.restore(); }
  const diagnostics = messages.filter((line) => line.includes("its wake refusal could not be written"));
  assert.equal(diagnostics.length, 1);
  assert.ok(diagnostics[0]?.includes(blocked) && diagnostics[0].includes("launch-unavailable"), diagnostics[0]);
  const removed = readSeatRecord(workspace, space, name) === undefined;

  try {
    const started = await startReplacement(manager, workspace, issuer.auth);
    const running = manager.hostedAgents().find((row) => row.name === name && row.state === "running");
    check("a failed wake reason write drops the record, retires the lifecycle and frees the same name for a new start",
      removed && manager.retired.includes(lifecycleUid) && started.ok && running !== undefined && running.lifecycleUid !== lifecycleUid, started);
  } finally { await manager.stop({ local: true }); }
}

async function checkReplacement(issuer: { auth: SpaceAuth; servers: string }): Promise<void> {
  const home = join(root, "daemon-home");
  const workspace = daemonManagerRoot(space, home);
  const view = { space, state: "stopped", restarts: 0 } as const;
  mkdirSync(workspace, { recursive: true });
  recordLive(lifecycleUid, workspace);
  const manager = new TestManager(workspace, issuer, replacementRuntime.name);
  try {
    assert.equal(nothingLaunched(view, undefined, home), false);
    await manager.recoverBoot();
    check("a restart-drop note does not keep the daemon space occupied",
      manager.restartDrop()?.lifecycleUid === lifecycleUid && nothingLaunched(view, undefined, home));

    const started = await startReplacement(manager, workspace, issuer.auth);
    assert.ok(started.ok, JSON.stringify(started));
    const successor = readSeatRecord(workspace, space, name);
    assert.ok(successor && successor.agent.identity.lifecycleUid !== lifecycleUid, "the replacement must write its own seat record");

    const stopped = await manager["opStop"]({ name }, `${owner}.cli`, true);
    assert.ok(stopped.ok, JSON.stringify(stopped));
    const woke = await manager.wake(name);
    check("wake gives ordinary absence after a replacement starts and ends normally",
      readSeatRecord(workspace, space, name) === undefined && !woke.ok && woke.code === "TARGET_NOT_FOUND" &&
      woke.error === `no sleeping agent ${name} on this Manager`, woke);
  } finally { await manager.stop({ local: true }); }
}

try {
  recordLive();
  rememberHostRestartDrop(root, space, instanceId, { name, owner, lifecycleUid, reason: "permission-map-missing" });
  const manager = new TestManager(root);
  check("the refusal is hidden while the corresponding seat record still exists", manager.restartDrop() === undefined);
  removeSeatRecord(root, space, name, lifecycleUid);
  check("the persisted reason is readable after the seat record is removed", manager.restartDrop()?.lifecycleUid === lifecycleUid);

  const woke = await manager.wake(name);
  check("explicit wake names the missing map and does not launch", !woke.ok && /its OpenCode permission map was not saved/.test(woke.error ?? ""));

  // The hosted Manager's existing current-admin authority can disclose the reason on inspect.
  // A read-only caller, including a reused starter name, gets ordinary absence.
  const admin = { owner, actor: "cli", uid: mintLifecycleUid() };
  const authorizeAdmin = mock.fn(async (requested: { lifecycleUid: string }) => requested.lifecycleUid === admin.uid);
  Object.assign(manager["config"], { remoteAuthority: { authorizeAdmin } });
  const allowed = await manager.inspectMissing(admin);
  check("the hosted caller with current wake authority sees the reason", allowed instanceof EpEnvelopeError &&
    allowed.outcome === "not-executed" && allowed.details?.some(({ kind }) => kind === HOST_RESTART_DROP_DETAIL) === true &&
    allowed.message.includes("its OpenCode permission map was not saved"));
  const helper = { ...starter, uid: mintLifecycleUid() };
  const reader = await manager.inspectMissing(helper);
  check("the hosted caller with read-only authority sees ordinary absence", reader instanceof EpEnvelopeError &&
    reader.code === "not-found" && reader.message === `no agent "${name}"` && reader.details === undefined);
  const adminReads = () => authorizeAdmin.mock.calls.length;
  await checkInspectMissReads("hosted helper without wake: equal admin reads for both inspect misses", manager, helper, adminReads, 1);
  await checkInspectMissReads("hosted caller under another owner: equal admin reads for both inspect misses", manager,
    { owner: "u_abcdefghijklmnopqrstuvwxy3", actor: "cli", uid: mintLifecycleUid() }, adminReads, 1);

  registry.register(replacementRuntime, replacementConnector);
  const auth = await createSpaceAuth(space);
  const broker = await bootBroker(auth);
  try {
    await setupSpaceStreams({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    const issuer = { auth, servers: broker.servers };
    await checkLocalIssuer(issuer);
    await checkFailedWrite(issuer);
    await checkReplacement(issuer);
  } finally { await broker.stop(); }
} finally {
  rmSync(root, { recursive: true, force: true });
}

finish();
