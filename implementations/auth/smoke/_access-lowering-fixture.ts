/**
 * Record builders for the access lowering cells. Plain records only: the cells feed them to
 * `evaluateAccess` and to the channel row compile, and compare what each says.
 */
import { DEV_OWNER, mintAcceptedToken, mintGeneration, permissionsFor, sessionTransferActor, type MintOpts, type MintPrincipal, type Profile } from "@cotal-ai/core";
import type {
  AccessAction, AccessAgent, AccessAssignment, AccessBaseGrant, AccessEntry, AccessInput, AccessObject, AccessPerson,
  AccessPrincipal, AccessQuery, AccessRule, AccessSelector, AccessTarget, ChannelRows, ChannelRowsInput,
} from "../src/access-evaluator.js";
import { compileChannelRows } from "../src/access-evaluator.js";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
let serial = 0;
let ruleSerial = 0;

function token(prefix: string): string {
  let n = ++serial;
  let body = "";
  while (n > 0) {
    body = BASE32[n % 32] + body;
    n = Math.floor(n / 32);
  }
  return prefix + body.padStart(26, "a");
}

export type Fixture = {
  readonly rules: AccessRule[];
  readonly assignments: AccessAssignment[];
  readonly people: AccessPerson[];
  readonly agents: AccessAgent[];
  readonly grants: AccessBaseGrant[];
  readonly plugin: boolean;
};

export const emptyFixture = (plugin = false): Fixture => ({ rules: [], assignments: [], people: [], agents: [], grants: [], plugin });

export const person = (id: string): AccessPrincipal => ({ kind: "person", id });
export const agent = (agentUid: string): AccessPrincipal => ({ kind: "agent", agentUid });
export const channelObject = (id: string): AccessObject => ({ kind: "channel", id });
export const agentObject = (id: string): AccessObject => ({ kind: "agent", id });
export const channelPattern = (pattern: string): AccessSelector => ({ kind: "channel", pattern });
export const channelId = (id: string): AccessSelector => ({ kind: "channel", id });
export const channelTags = (...tags: string[]): AccessSelector => ({ kind: "channel", tags });
export const agentId = (id: string): AccessSelector => ({ kind: "agent", id });
export const personId = (id: string): AccessSelector => ({ kind: "person", id });
export const agentTags = (...tags: string[]): AccessSelector => ({ kind: "agent", tags });

export function addPerson(f: Fixture, spaceOwner = false): string {
  const key = token("u_");
  f.people.push({ key, active: true, spaceOwner });
  return key;
}

/** `chain` lists the entities that started this one, nearest first. */
export function addAgentFrom(f: Fixture, owner: string, chain: readonly AccessEntry[]): string {
  const agentUid = token("ag_");
  f.agents.push({ agentUid, owner, active: true, startChain: chain });
  return agentUid;
}

/** `chain` lists the agents that started this one, nearest first. */
export function addAgent(f: Fixture, owner: string, chain: readonly string[] = []): string {
  return addAgentFrom(f, owner, chain.map((id): AccessEntry => ({ kind: "agent", id })));
}

export function standing(f: Fixture, principal: AccessPrincipal, action: AccessAction, which: AccessTarget): void {
  f.grants.push({ source: "standing", principal, action, which });
}

export function launch(f: Fixture, principal: AccessPrincipal, action: AccessAction, which: AccessTarget): void {
  f.grants.push({ source: "launch", principal, action, which });
}

export type RuleSpec = {
  readonly who: AccessSelector;
  readonly action: AccessAction;
  readonly which: AccessSelector;
  readonly effect: "may" | "may-not";
  readonly author: AccessPrincipal;
  readonly authorOwner: string;
  readonly same?: readonly string[];
  readonly reach?: "space" | "owner";
};

export function addRule(f: Fixture, spec: RuleSpec): void {
  f.rules.push({
    v: 1,
    id: (++ruleSerial).toString(16).padStart(32, "0"),
    who: spec.who,
    action: spec.action,
    which: spec.which,
    ...(spec.same ? { same: spec.same } : {}),
    effect: spec.effect,
    author: spec.author,
    authorOwner: spec.authorOwner,
    reach: spec.reach ?? "owner",
    spaceOwnerTags: false,
    createdAt: 1_700_000_000_000,
  });
}

export function addTag(f: Fixture, object: AccessObject, tag: string, writerOwner: string): void {
  f.assignments.push({ v: 1, object, tag, writerOwner, addedBy: person(writerOwner), addedAt: 1_700_000_000_000 });
}

export function accessInput(f: Fixture, queries: readonly AccessQuery[]): AccessInput {
  return {
    rules: f.rules, assignments: f.assignments, people: f.people, agents: f.agents, grants: f.grants, queries,
    pluginChannelsEnabled: f.plugin,
  };
}

export function compileInput(f: Fixture, ownerActors: readonly string[] = [], existingChannels?: readonly string[]): ChannelRowsInput {
  return {
    rules: f.rules, assignments: f.assignments, people: f.people, agents: f.agents, grants: f.grants,
    pluginChannelsEnabled: f.plugin, ownerActors,
    ...(existingChannels === undefined ? {} : { existingChannels }),
  };
}

/** The rows of a compile that is complete. Any other result fails the caller, naming its kind, so partial rows are never read as the whole decision. */
export function completeRows(input: ChannelRowsInput, subject: AccessPrincipal): ChannelRows {
  const result = compileChannelRows(input, subject);
  if (result.kind !== "complete") throw new Error(`the compile is ${result.kind}, not complete`);
  return result.rows;
}

/** One person who holds every chat channel for read and post, and one agent of theirs. */
export type Mini = { readonly f: Fixture; readonly alice: string; readonly self: string };

export function mini(plugin = false): Mini {
  const f = emptyFixture(plugin);
  const alice = addPerson(f, true);
  standing(f, person(alice), "read", { kind: "channel", pattern: ">" });
  standing(f, person(alice), "post", { kind: "channel", pattern: ">" });
  return { f, alice, self: addAgent(f, alice) };
}

/** A rule of alice's about her agent `self`. */
export function aliceRule(m: Mini, action: AccessAction, which: AccessSelector, effect: "may" | "may-not", same?: readonly string[]): void {
  addRule(m.f, { who: agentId(m.self), action, which, effect, author: person(m.alice), authorOwner: m.alice, ...(same ? { same } : {}) });
}

export type Labeled = { readonly label: string; readonly agentUid: string };

export type A0Space = {
  readonly f: Fixture;
  readonly subjects: readonly Labeled[];
  readonly names: readonly string[];
};

/**
 * The agreement fixture. Every rule form the lowering has to tell apart is here: exact IDs, uniform
 * patterns, tags on the channel side, `same`, a who side that one agent meets, an author who holds
 * only part of a pattern, a forbid reached only through a start chain, and names that nothing records.
 */
export function a0Space(): A0Space {
  const f = emptyFixture();
  const alice = addPerson(f, true), carol = addPerson(f), dave = addPerson(f);
  const all: AccessTarget = { kind: "channel", pattern: ">" };
  standing(f, person(alice), "read", all);
  standing(f, person(alice), "post", all);
  standing(f, person(carol), "read", { kind: "channel", pattern: "team.a.>" });
  standing(f, person(carol), "read", { kind: "channel", pattern: "team.b.>" });
  standing(f, person(dave), "read", { kind: "channel", pattern: "proj.a.>" });
  const x1 = addAgent(f, alice), x2 = addAgent(f, alice), x3 = addAgent(f, alice);
  const p1 = addAgent(f, alice), c1 = addAgent(f, alice, [p1]);
  const y1 = addAgent(f, carol), y2 = addAgent(f, dave);
  const byAlice = (who: AccessSelector, action: AccessAction, which: AccessSelector, effect: "may" | "may-not", same?: readonly string[]): void =>
    addRule(f, { who, action, which, effect, author: person(alice), authorOwner: alice, ...(same ? { same } : {}) });
  byAlice(agentId(x1), "read", channelPattern("work.>"), "may");
  byAlice(agentTags("grp:dev"), "read", channelPattern("dev.>"), "may");
  byAlice(agentId(x2), "read", channelPattern(">"), "may");
  byAlice(agentId(x1), "read", channelTags("area:ops"), "may");
  byAlice(agentId(x1), "read", channelPattern("proj2.>"), "may", ["team"]);
  byAlice(agentId(x1), "read", channelPattern("work.>"), "may-not", ["team"]);
  byAlice(agentId(x2), "read", channelPattern("secret.>"), "may-not");
  addRule(f, { who: agentId(y1), action: "read", which: channelPattern("team.>"), effect: "may", author: person(carol), authorOwner: carol });
  addRule(f, { who: agentId(y2), action: "read", which: channelPattern("proj.>"), effect: "may", author: person(dave), authorOwner: dave });
  byAlice(agentId(p1), "read", channelPattern("chain.>"), "may-not");
  byAlice(agentId(c1), "read", channelPattern(">"), "may");
  byAlice(agentId(x1), "read", channelId("exact.held"), "may");
  addRule(f, { who: agentId(x1), action: "read", which: channelId("exact.unheld"), effect: "may", author: agent(x3), authorOwner: alice });
  byAlice(agentId(x2), "read", channelId("exact.denied"), "may-not");
  byAlice(agentId(x1), "post", channelPattern("work.>"), "may");
  byAlice(agentId(x1), "post", channelId("work.locked"), "may-not");
  addTag(f, agentObject(x1), "grp:dev", alice);
  addTag(f, agentObject(x1), "team:red", alice);
  const tagged: readonly (readonly [string, string])[] = [
    ["ops.alpha", "area:ops"], ["ops.beta", "area:ops"], ["misc.gamma", "area:other"],
    ["literals", "area:ops"], ["deny", "area:ops"], ["exact", "area:ops"], ["patterns", "area:ops"], ["read", "area:ops"], ["post", "area:ops"],
    ["proj2.one", "team:red"], ["proj2.two", "team:blue"], ["other.three", "team:red"],
    ["work.secret", "team:red"], ["work.open", "team:blue"],
    ["team.a.lead", "kind:lead"], ["team.b.lead", "kind:lead"], ["team.c.z", "kind:lead"],
  ];
  for (const [name, tag] of tagged) addTag(f, channelObject(name), tag, alice);
  const subjects: readonly Labeled[] = [
    { label: "x1", agentUid: x1 }, { label: "x2", agentUid: x2 }, { label: "x3", agentUid: x3 }, { label: "y1", agentUid: y1 },
    { label: "y2", agentUid: y2 }, { label: "c1", agentUid: c1 }, { label: "p1", agentUid: p1 },
  ];
  const names = [
    "work.open", "work.secret", "work.other", "work.locked", "dev.one", "secret.a", "chain.x", "general",
    "exact.held", "exact.unheld", "exact.denied", "ops.alpha", "ops.beta", "misc.gamma",
    "proj2.one", "proj2.two", "other.three", "literals", "deny", "exact", "patterns", "read", "post",
    "team.a.lead", "team.b.lead", "team.c.z", "team.a.ghost", "proj.a.x", "proj.a.ghost", "proj.b.x", "nowhere.x",
  ];
  return { f, subjects, names };
}

const F2_SPACE = "f2space";
const F2_UID = "u".repeat(26);
const F2_IID = "i".repeat(26);
const F2_SESSION = "s".repeat(26);
const F2_ENV_OWNER = `u_${"a".repeat(26)}`;
const F2_PRINCIPAL: MintPrincipal = { owner: DEV_OWNER, actor: "sweep", connId: "conn0123456789abcdef", lifecycleUid: F2_UID };
const F2_ACTOR_TARGET = { owner: DEV_OWNER, actor: "worker", lifecycleUid: F2_UID };

/** One profile's mint, with `extra` laid over the opts that mint it without policy. */
export type ProfileMint = (extra: MintOpts) => Record<string, unknown>;

const mintOf = (profile: Profile, base: MintOpts = {}, pr: MintPrincipal = F2_PRINCIPAL): ProfileMint =>
  extra => permissionsFor(profile, F2_SPACE, pr, { ...base, ...extra, pluginChannelsEnabled: false });

const environmentOf = (profile: Profile, actor: string): ProfileMint => extra =>
  permissionsFor(profile, F2_SPACE, { ...F2_PRINCIPAL, owner: F2_ENV_OWNER, actor }, {
    environmentManager: {
      owner: F2_ENV_OWNER, instanceId: F2_IID, lifecycleUid: F2_UID, authorityEndpoint: "test.example.environment",
      authorityInstanceId: F2_IID, expiresAt: Math.floor(Date.now() / 1000) + 240,
    },
    ...extra,
    pluginChannelsEnabled: false,
  });

const runCoordinates = { endpoint: "manager", runId: "run-sweep", instanceId: F2_IID, epoch: 7 };

/**
 * One mint of every profile but `agent` that succeeds with no channel policy. The opts repeat the
 * representative mints of packages/core/smoke/_profile-permissions.ts, so a profile that refuses
 * policy is told apart from one that refuses its base opts. `channel-purger` carries the listing
 * generation the auth callout mints it with, which is what gives it its caller rows. `endpoint-serve` never mints through
 * `permissionsFor`, so it is the one entry that throws without policy.
 */
export const NON_AGENT_MINTS: Record<Exclude<Profile, "agent">, ProfileMint> = {
  observer: mintOf("observer"),
  admin: mintOf("admin"),
  supervisor: mintOf("supervisor"),
  "manager-caller": mintOf("manager-caller", { managerInstanceId: F2_IID, capabilities: ["spawn", "run", "admin"] }),
  "remote-manager": mintOf("remote-manager", { remoteManager: { instanceId: F2_IID, owner: DEV_OWNER, actor: `manager_${F2_IID}` } }, { ...F2_PRINCIPAL, actor: `manager_${F2_IID}` }),
  "environment-bootstrap": environmentOf("environment-bootstrap", `manager_bootstrap_${F2_IID}`),
  "environment-manager-supervisor": environmentOf("environment-manager-supervisor", `manager_${F2_IID}`),
  "environment-manager-executor": environmentOf("environment-manager-executor", `manager_exec_${F2_IID}`),
  "environment-manager-goal-writer": environmentOf("environment-manager-goal-writer", `manager_goal_${F2_IID}`),
  provisioner: mintOf("provisioner"),
  deprovisioner: mintOf("deprovisioner", { deprovisionTarget: { principal: `${DEV_OWNER}.worker`, lifecycleUid: F2_UID } }),
  "boundary-pauser": mintOf("boundary-pauser", { boundaryTarget: { principal: `${DEV_OWNER}.worker`, lifecycleUid: F2_UID } }),
  "retirement-requester": mintOf("retirement-requester", { retirementRequester: { owner: DEV_OWNER, actor: "manager", uid: F2_UID, target: F2_ACTOR_TARGET } }),
  "presence-keeper": mintOf("presence-keeper", { presenceKeeper: F2_ACTOR_TARGET }),
  "lifecycle-executor": mintOf("lifecycle-executor", { lifecycleExecutor: { ...F2_ACTOR_TARGET, alias: "worker" } }),
  "endpoint-serve-executor": mintOf("endpoint-serve-executor", { endpointServeExecutor: { endpoint: "manager", instanceId: F2_IID } }),
  operator: mintOf("operator"),
  purger: mintOf("purger"),
  backup: mintOf("backup", { backup: { operation: "inspect", selection: "full" } }),
  restore: mintOf("restore", { restore: { operation: "initiate", stream: `CHAT_${F2_SPACE}` } }),
  delivery: mintOf("delivery"),
  "membership-rw": mintOf("membership-rw"),
  "space-quiescence-reader": mintOf("space-quiescence-reader"),
  probe: mintOf("probe"),
  "channel-writer": mintOf("channel-writer"),
  "channel-purger": mintOf("channel-purger", { listing: { generation: mintGeneration(Math.floor(Date.now() / 1000) + 172_800), acceptedToken: mintAcceptedToken() } }),
  "static-label-purger": mintOf("static-label-purger"),
  "display-label-history-reader": mintOf("display-label-history-reader"),
  teardown: mintOf("teardown"),
  "membership-store-recreate": mintOf("membership-store-recreate"),
  "issued-store-recreate": mintOf("issued-store-recreate"),
  "control-caller-privileged": mintOf("control-caller-privileged"),
  "control-caller-admin": mintOf("control-caller-admin"),
  deployer: mintOf("deployer"),
  "agent-caller": mintOf("agent-caller"),
  "file-sharer": mintOf("file-sharer"),
  "session-transfer": mintOf("session-transfer", {}, { ...F2_PRINCIPAL, actor: sessionTransferActor("0".repeat(32), "out") }),
  "endpoint-serve": mintOf("endpoint-serve"),
  "goal-writer": mintOf("goal-writer", { goalWriter: { endpoint: "manager" } }),
  "session-caller": mintOf("session-caller", { sessionCaller: { endpoint: "manager", sessionId: F2_SESSION, epoch: 7 } }),
  "dm-reader": mintOf("dm-reader"),
  "session-ledger": mintOf("session-ledger", { sessionLedger: { instanceId: F2_IID } }),
  "session-serving": mintOf("session-serving", { sessionServing: { endpoint: "manager", sessionId: F2_SESSION, epoch: 7 } }),
  "run-driver": mintOf("run-driver", { runDriver: { ...runCoordinates, takeoverId: "tk000001" } }),
  "run-mediator": mintOf("run-mediator", { runMediator: { ...runCoordinates, takeoverId: "tk000003" } }),
  "run-operator": mintOf("run-operator", { runOperator: { endpoint: "manager", runId: "run-sweep", takeoverId: "tk000002" } }),
  "endpoint-evictor": mintOf("endpoint-evictor"),
  issuer: mintOf("issuer"),
  "registry-reader": mintOf("registry-reader"),
  "run-admitter": mintOf("run-admitter", { runAdmitter: { endpoint: "manager", runId: "run-sweep" } }),
  "run-channel-reader": mintOf("run-channel-reader", { runChannelReader: { stream: `CHAT_${F2_SPACE}`, consumer: `wfr_${"0".repeat(32)}`, subject: `cotal.${F2_SPACE}.chat.*.*.sweep` } }),
  "transfer-writer": mintOf("transfer-writer", { transferWriter: { instanceId: F2_IID, hex: "0".repeat(64) } }),
  "transfer-reader": mintOf("transfer-reader", { transferReader: { instanceId: F2_IID } }),
  "artifact-data": mintOf("artifact-data"),
  "artifact-sweeper": mintOf("artifact-sweeper"),
};
