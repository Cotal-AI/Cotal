/** Broker-free routing checks for authenticated remote manager maintenance operations. */
import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { EpEnvelopeError, mintLifecycleUid, newIdentity, parseGoalIndexEntry, remoteManagerActors, runDriverCaller } from "@cotal-ai/core";
import { Manager } from "../src/manager.js";
import { remoteManagerAdminAuthorizationRequest, remoteManagerAdminAuthorized, remoteManagerGoalIndexEntries, remoteManagerMaintenanceRequest, remoteManagerMaintenanceResult } from "../src/remote-authority.js";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

const instanceId = mintLifecycleUid();
const identities = {
  supervisor: newIdentity(), executor: newIdentity(), serve: newIdentity(),
  goalWriter: newIdentity(), sessionLedger: newIdentity(),
};
assert.throws(() => new Manager({ space: "demo", pooled: true, runtime: "pty" }), /pooled.*PTY|pooled.*custodial/i);
assert.throws(() => new Manager({ space: "demo", pooled: true }), /pooled.*PTY|pooled.*custodial/i);
let hostScans = 0;
const manager = new Manager({
  space: "demo",
  runtime: "pty",
  remoteAuthority: {
    owner: `u_${"a".repeat(26)}`,
    actors: remoteManagerActors(instanceId),
    instanceId,
    lifecycleUid: mintLifecycleUid(),
    identities,
    supervisorCreds: "", executorCreds: "", renewExecutor: async () => "", serveCreds: "", goalWriterCreds: "", sessionLedgerCreds: "",
    serveGrant: {} as never,
    agentBearerExchangeUrl: "https://auth.example.test",
    mintSessionServing: async () => "",
    mintRetirementRequester: async () => "",
    prepareAgentRetirement: async () => {},
    validateRetainedAgent: async () => { throw new Error("not used"); },
    scanGoalIndex: async () => { hostScans++; return []; },
    authorizeAdmin: async () => false,
  },
}) as unknown as {
  managerInstanceId: string;
  dial(opts: unknown): Promise<never>;
  withEndpointServeExecutor<T>(fn: unknown): Promise<T>;
  withOpenServeConnection<T>(fn: unknown): Promise<T>;
  deregisterServiceOnStop(): Promise<void>;
  reconcileGoalIndex(): Promise<void>;
  goalWriterComponent: { goalWriter: unknown; };
};
manager.managerInstanceId = instanceId;

let scoped = 0;
let bare = 0;
manager.withEndpointServeExecutor = async () => {
  scoped++;
  return { removed: false, reason: "absent" } as never;
};
manager.withOpenServeConnection = async () => {
  bare++;
  throw new Error("remote authority must not use a bare connection");
};
await manager.deregisterServiceOnStop();
assert.deepEqual({ scoped, bare, hostScans }, { scoped: 1, bare: 0, hostScans: 0 });

manager.goalWriterComponent.goalWriter = {};
manager.dial = async () => {
  bare++;
  throw new Error("remote authority must not dial anonymously for the goal-index sweep");
};
manager.withEndpointServeExecutor = async () => {
  scoped++;
  return [] as never;
};
await manager.reconcileGoalIndex();
assert.deepEqual({ scoped, bare, hostScans }, { scoped: 1, bare: 0, hostScans: 1 });

const guarded = new Manager({
  space: "demo", runtime: "pty",
  remoteAuthority: {
    owner: `u_${"a".repeat(26)}`, actors: remoteManagerActors(instanceId), instanceId,
    lifecycleUid: mintLifecycleUid(), identities,
    supervisorCreds: "", executorCreds: "", renewExecutor: async () => "", serveCreds: "", goalWriterCreds: "", sessionLedgerCreds: "",
    serveGrant: {} as never, agentBearerExchangeUrl: "https://auth.example.test",
    mintSessionServing: async () => "", mintRetirementRequester: async () => "",
    prepareAgentRetirement: async () => {}, validateRetainedAgent: async () => { throw new Error("not used"); },
    scanGoalIndex: async () => [],
    authorizeAdmin: async () => false,
  },
}) as unknown as { withOpenServeConnection<T>(fn: unknown): Promise<T> };
await assert.rejects(guarded.withOpenServeConnection(async () => undefined), /authenticated mesh must use the scoped endpoint-serve executor/);

const owner = `u_${"a".repeat(26)}`;
const request = {
  v: 1 as const, kind: "manager-goal-index-scan" as const, space: "demo", actor: "cli", instanceId,
  managerLifecycleUid: mintLifecycleUid(), requestId: `scan${mintLifecycleUid()}`,
  registrationProof: `sha256:${"a".repeat(64)}`, serveEpoch: 7,
  identities: Object.fromEntries(Object.entries(identities).map(([name, identity]) => [name, { id: identity.id }])) as {
    supervisor: { id: string }; executor: { id: string }; serve: { id: string };
    goalWriter: { id: string }; sessionLedger: { id: string };
  },
};
const entry = { v: 1 as const, endpoint: "manager", owner, actor: "cli", uid: mintLifecycleUid(), goalId: `goal${mintLifecycleUid()}`, iid: instanceId };
const result = {
  v: 1 as const, kind: "manager-goal-index-scan" as const, space: request.space, owner, actor: request.actor,
  instanceId: request.instanceId, managerLifecycleUid: request.managerLifecycleUid, requestId: request.requestId,
  registrationProof: request.registrationProof, serveEpoch: request.serveEpoch, entries: [entry],
};
assert.deepEqual(remoteManagerGoalIndexEntries(result, request, owner), [entry]);
assert.throws(() => remoteManagerGoalIndexEntries({ ...result, extra: true } as never, request, owner), /non-closed result/);
assert.throws(() => remoteManagerGoalIndexEntries({ ...result, actor: "other" }, request, owner), /different lifecycle coordinates/);
assert.throws(() => remoteManagerGoalIndexEntries({ ...result, entries: [{ ...entry, owner: `u_${"b".repeat(26)}` }] }, request, owner), /invalid entry 0/);
assert.throws(() => remoteManagerGoalIndexEntries({ ...result, entries: [{ ...entry, extra: true } as never] }, request, owner),
  (e: unknown) => e instanceof EpEnvelopeError && /goal-index entry 0 of the manager goal-index scan carries unknown field "extra"/.test(e.message));
for (const coordinate of ["actor", "uid", "goalId", "iid"] as const) {
  assert.throws(() => parseGoalIndexEntry({ ...entry, [coordinate]: "" }, "k"), /goal-index entry k is malformed/);
  assert.throws(() => remoteManagerGoalIndexEntries({ ...result, entries: [{ ...entry, [coordinate]: "" }] }, request, owner), /goal-index entry 0 of the manager goal-index scan is malformed/);
}

const state = { v: 1 as const, space: "demo", instanceId, lifecycleUid: request.managerLifecycleUid, identities };
const caller = { owner, actor: "operator", lifecycleUid: mintLifecycleUid() };
const adminRequest = remoteManagerAdminAuthorizationRequest(state, "cli", request.registrationProof, 7, caller);
assert.deepEqual(adminRequest.caller, caller);
const adminResult = { ...adminRequest, owner, authorized: true };
assert.equal(remoteManagerAdminAuthorized(adminResult, adminRequest, owner), true);
assert.throws(() => remoteManagerAdminAuthorized({ ...adminResult, extra: true } as never, adminRequest, owner), /non-closed result/);
assert.throws(() => remoteManagerAdminAuthorized({ ...adminResult, caller: { ...caller, lifecycleUid: mintLifecycleUid() } }, adminRequest, owner), /different lifecycle/);
assert.throws(() => remoteManagerAdminAuthorized({ ...adminResult, owner: `u_${"b".repeat(26)}` }, adminRequest, owner), /different lifecycle/);
assert.throws(() => remoteManagerAdminAuthorized({ ...adminResult, authorized: "yes" } as never, adminRequest, owner), /different lifecycle/);

const maintenanceRequest = remoteManagerMaintenanceRequest(state, "cli", "evict-family-principal", instanceId, [`${owner}.manager_goal_${instanceId}`]);
const maintenanceResult = {
  ...maintenanceRequest,
  owner,
  evictions: [{ principal: maintenanceRequest.principals![0], kicked: 1, remaining: 0, verifiedGone: true, scanComplete: true }],
};
assert.deepEqual(remoteManagerMaintenanceResult(maintenanceResult, maintenanceRequest, owner).evictions, maintenanceResult.evictions);
assert.throws(() => remoteManagerMaintenanceResult({ ...maintenanceResult, extra: true } as never, maintenanceRequest, owner), /non-closed result/);
assert.throws(() => remoteManagerMaintenanceResult({ ...maintenanceResult, evictions: [{ ...maintenanceResult.evictions[0], verifiedGone: true, remaining: 1 }] }, maintenanceRequest, owner), /contradictory/);

let remoteChecks = 0;
let adminDecision: boolean | Error = true;
let adminCaller = caller;
const remoteOnly = new Manager({
  space: "demo", runtime: "pty",
  remoteAuthority: {
    owner, actors: remoteManagerActors(instanceId), instanceId, lifecycleUid: request.managerLifecycleUid, identities,
    supervisorCreds: "", executorCreds: "", renewExecutor: async () => "", serveCreds: "", goalWriterCreds: "", sessionLedgerCreds: "",
    serveGrant: {} as never, agentBearerExchangeUrl: "https://auth.example.test",
    mintSessionServing: async () => "", mintRetirementRequester: async () => "", prepareAgentRetirement: async () => {},
    validateRetainedAgent: async () => { throw new Error("not used"); }, scanGoalIndex: async () => [],
    authorizeAdmin: async (seen) => {
      remoteChecks++;
      assert.deepEqual(seen, adminCaller);
      if (adminDecision instanceof Error) throw adminDecision;
      return adminDecision;
    },
  },
}) as unknown as {
  config: { eventsRequired?: boolean };
  userMode: boolean;
  epAdminReach(caller: { owner: string; actor: string; uid: string }): Promise<boolean>;
  authorizeNamed(target: { name: string; spawner: string; userOwner?: string }, principal: string, admin: boolean, caller: { owner: string; actor: string; uid: string }): Promise<string | undefined>;
  managerServiceDefs(): Array<{ command: string; handler(ctx: unknown): Promise<unknown> | unknown }>;
  serveGated<T>(ctx: unknown, fn: () => T | Promise<T>): Promise<T>;
  findManagedByTarget(): unknown;
  serveSpawnGoal(ctx: unknown, run: (hooks: never) => Promise<unknown>): unknown;
  startAgent(opts: unknown): Promise<unknown>;
  despawnAuthorized(): { ok: true; data: unknown };
  attachAuthorized(): Promise<{ ok: true; data: unknown }>;
  inputAuthorized(): unknown;
  terminalInputComponent: { interruptAuthorized(): unknown };
  serveTurnGoal(): unknown;
};
remoteOnly.userMode = true;
assert.equal(await remoteOnly.epAdminReach({ owner: caller.owner, actor: caller.actor, uid: caller.lifecycleUid }), true);
assert.equal(remoteChecks, 1);
const epCaller = { owner: caller.owner, actor: caller.actor, uid: caller.lifecycleUid };
assert.equal(await remoteOnly.authorizeNamed({ name: "foreign", spawner: "other.actor", userOwner: `u_${"b".repeat(26)}` }, `${caller.owner}.${caller.actor}`, false, epCaller), undefined);
assert.equal(remoteChecks, 2);
assert.equal(await remoteOnly.authorizeNamed({ name: "owned", spawner: "other.actor", userOwner: caller.owner }, `${caller.owner}.${caller.actor}`, false, epCaller), undefined);
assert.equal(remoteChecks, 2);

// Drive the real typed handlers, not only their policy helper. Every changed owner-mode handler must
// relay the exact subject caller to the host before its operation effect, and a host-state fault must
// escape without running that effect.
const foreignTarget = { name: "foreign", spawner: "other.actor", userOwner: `u_${"b".repeat(26)}` };
const effects: string[] = [];
remoteOnly.serveGated = async (_ctx, fn) => fn();
remoteOnly.findManagedByTarget = () => foreignTarget;
remoteOnly.despawnAuthorized = () => { effects.push("despawn"); return { ok: true, data: {} }; };
remoteOnly.attachAuthorized = async () => { effects.push("attach"); return { ok: true, data: {} }; };
remoteOnly.inputAuthorized = () => { effects.push("input"); return {}; };
remoteOnly.terminalInputComponent.interruptAuthorized = () => { effects.push("interrupt"); return {}; };
remoteOnly.serveTurnGoal = () => { effects.push("turn"); return {}; };
const handlers = new Map(remoteOnly.managerServiceDefs().map((def) => [def.command, def.handler]));
const handlerContext = {
  subject: { caller: epCaller, target: { mode: "owner" } },
  request: { args: {}, target: { owner: foreignTarget.userOwner, actor: "worker", lifecycleUid: mintLifecycleUid() } },
};
for (const command of ["despawn", "attach", "input", "interrupt", "turn"]) {
  await handlers.get(command)!(handlerContext);
}
assert.deepEqual(effects, ["despawn", "attach", "input", "interrupt", "turn"]);
assert.equal(remoteChecks, 7);
adminDecision = new Error("host authority unavailable");
effects.length = 0;
for (const command of ["despawn", "attach", "input", "interrupt", "turn"]) {
  await assert.rejects(Promise.resolve(handlers.get(command)!(handlerContext)), /host authority unavailable/);
}
assert.deepEqual(effects, []);
assert.equal(remoteChecks, 12);

// #373: arming another person's agent still needs admin BEFORE
// startAgent (which mints credentials — "no credential minted" is asserted as "startAgent was
// never called"). serveSpawnGoal is stubbed the way findManagedByTarget is above (the goal-writer
// machinery is not under test here); startAgent is stubbed to record its opts. adminDecision at
// the top of this file drives the tier through remoteAuthority.authorizeAdmin, the same
// epAdminReach read the despawn/attach family exercises.
remoteOnly.serveSpawnGoal = (_ctx, run) => run({} as never);
const startOpts: unknown[] = [];
const startAgentReply = { ok: true as const, data: { eventsNotice: "the notice startAgent passed on" } };
remoteOnly.startAgent = async (opts) => { startOpts.push(opts); return startAgentReply; };
let spawnCaller = epCaller;
// A whole parsed subject: the spawn handler rebuilds the request subject it served (SPEC 13.6).
const spawnCtx = (events?: boolean) => ({
  subject: {
    plane: "request", route: "inst", endpoint: "manager", instanceId, command: "spawn",
    target: { mode: "owner" as const, tOwner: foreignTarget.userOwner }, caller: spawnCaller, nonce: "ffeeddccbbaa99887766554433221100",
  },
  request: { args: { name: "probe", ...(events !== undefined ? { events } : {}) }, target: { owner: foreignTarget.userOwner, actor: "worker", lifecycleUid: mintLifecycleUid() } },
});
const spawn = (events?: boolean) => Promise.resolve(handlers.get("spawn")!(spawnCtx(events) as never));
spawnCaller = { ...epCaller, owner: `u_${"b".repeat(26)}` };
adminCaller = { ...caller, owner: spawnCaller.owner };
const notTheirs = "this Manager belongs to another person, and an agent started on it would belong to that person";
const ownManager = "Start the agent on a Manager of your own and choose it by its instance ID, which `cotal ps` shows. In a workflow, name the Manager that hosts the run as `placement`";
const notSignedIn = "no signed-in person asked for it, and every agent on this Manager belongs to one";
// (a) non-admin, events: true — refused with the reason and a way that works, nothing provisioned.
adminDecision = false;
let reply = await spawn(true) as { ok: boolean; error?: string };
assert.equal(reply.ok, false, "the non-admin events:true spawn is refused before startAgent");
assert.equal(reply.error, `the agent was not started: ${notTheirs} (SPEC 13.2). ${ownManager}`);
assert.equal(startOpts.length, 0);
// (b) admin, events: true — served, the bit passed through untouched.
adminDecision = true;
reply = await spawn(true) as { ok: boolean };
assert.equal(reply.ok, true);
assert.deepEqual((startOpts[0] as { events?: boolean }).events, true);
// (c) non-admin, events omitted — served DISARMED, with the notice naming why.
adminDecision = false;
reply = await spawn() as { ok: boolean; error?: string; data?: { eventsNotice?: string } };
assert.equal(reply.ok, true);
assert.deepEqual((startOpts[1] as { events?: boolean }).events, false);
assert.equal((startOpts[1] as { eventsNotice?: string }).eventsNotice, `event plane not armed: ${notTheirs}; the spawn was served with events: false`);
assert.equal((reply as { data?: unknown }).data, startAgentReply.data);
// (d) non-admin, events: false — the explicit opt-out is served silently (no notice armed).
reply = await spawn(false) as { ok: boolean };
assert.equal(reply.ok, true);
assert.deepEqual((startOpts[2] as { events?: boolean }).events, false);
assert.equal((startOpts[2] as { eventsNotice?: string }).eventsNotice, undefined);
assert.equal(remoteChecks, 16);
spawnCaller = epCaller;
adminCaller = caller;
reply = await spawn(true) as { ok: boolean };
assert.equal(reply.ok, true, "an owner arms its own child's event plane without admin");
assert.equal((startOpts[3] as { events?: boolean }).events, true);
reply = await spawn() as { ok: boolean };
assert.equal(reply.ok, true, "an owner's omitted event flag stays armed by default");
assert.equal((startOpts[4] as { events?: boolean }).events, undefined);
assert.equal((startOpts[4] as { eventsNotice?: string }).eventsNotice, undefined);
assert.equal(remoteChecks, 18);

// A space that requires events, and no caller with admin. Only the Manager's own person gets an agent, from a session and
// from a workflow. Everybody else reads who they are to this Manager, and nothing about a permission they could ask for.
remoteOnly.config.eventsRequired = true;
const asked = async (from: typeof epCaller, events?: boolean) => {
  spawnCaller = from;
  adminCaller = { ...caller, owner: from.owner, actor: from.actor, lifecycleUid: from.uid };
  const before = startOpts.length, answer = await spawn(events) as { ok: boolean; error?: string };
  return { ...answer, started: startOpts.length - before };
};
const runOf = (person: string) => runDriverCaller(`run-${"0123456789abcdef".repeat(2)}`, person);
const otherPerson = `u_${"b".repeat(26)}`;
for (const [who, from] of [["session", epCaller], ["workflow", runOf(epCaller.owner)]] as const)
  assert.equal((await asked(from)).started, 1, `a ${who} of the Manager's own person starts an agent without admin`);
for (const from of [{ ...epCaller, owner: otherPerson }, runOf(otherPerson)]) for (const events of [undefined, true, false])
  assert.deepEqual(await asked(from, events), { ok: false, error: `the agent was not started: ${notTheirs} (SPEC 13.2). ${ownManager}`, started: 0 });
for (const from of [{ ...epCaller, owner: "local" }, runOf("local")])
  assert.deepEqual(await asked(from), { ok: false, error: `the agent was not started: ${notSignedIn} (SPEC 13.2). Sign in with \`cotal login\` and start it again`, started: 0 });
remoteOnly.config.eventsRequired = false;
assert.equal((await asked({ ...epCaller, owner: "local" })).started, 1);
assert.equal((startOpts.at(-1) as { eventsNotice?: string }).eventsNotice, `event plane not armed: ${notSignedIn}; the spawn was served with events: false`);

// The broker transport's own dials go through Manager.dial, so a test that replaces it (as the
// goal-index sweep above does) intercepts the standing dial and the one-shot connections too.
const dialSeam = new Manager({ space: "demo", runtime: "pty" }) as unknown as {
  config: { servers: string };
  dial(opts: unknown): Promise<never>;
  dialRemoteStanding(opts: unknown, deadline: number): Promise<unknown>;
  withOpenServeConnection<T>(fn: unknown): Promise<T>;
};
dialSeam.config.servers = "nats://127.0.0.1:1";
let seamDials = 0;
dialSeam.dial = async () => { seamDials++; throw new Error("dial seam stub"); };
await assert.rejects(dialSeam.dialRemoteStanding({ maxReconnectAttempts: 0 }, performance.now() + 3000), /dial seam stub/, "a replaced Manager.dial intercepts the remote standing dial");
await assert.rejects(dialSeam.withOpenServeConnection(async () => undefined), /dial seam stub/, "a replaced Manager.dial intercepts the open serve connection");
assert.equal(seamDials, 2);

console.log(`remote authority operations: ${cells()} passed, 0 failed`);
emitSentinel({ passed: cells(), failed: 0 });
