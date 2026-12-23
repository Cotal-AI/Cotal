/**
 * Every Manager issuer that mints a channel-holding credential, or writes a read list, does it in the
 * shape the space's plugin channel record asks for. New issuances read the record from the leader and
 * refuse when they cannot; a renewal keeps the shape its generation was issued in.
 *
 * Broker-backed: a real Manager spawns, opens chat sessions, renews and defines personas, and each
 * minted credential is read for the deny rows that separate the two shapes. The runtime and the
 * Manager endpoint are stand-ins, so no seat process starts. A user-mode spawn's bearer preflight
 * re-executes this file, which exits for `agent-bearer`.
 * Run with: pnpm smoke:manager-plugin-mode
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  aclBucket,
  aclKey,
  channelRoute,
  credsClaims,
  eventChannel,
  legacyPluginChannelFilters,
  mintAcceptedToken,
  mintCreds,
  mintGeneration,
  mintLifecycleUid,
  newIdentity,
  PLUGIN_CHANNEL_PROJECTION_KEY,
  principalKey,
  readPluginChannelSpaceState,
  registry,
  SealRecipient,
  STANDING_RENEWABLE_TTL_SEC,
  STATIC_GENERATION_HORIZON_SEC,
  DEV_OWNER,
  type AgentHandle,
  type Connector,
  type ControlReply,
  type EpCaller,
} from "@cotal-ai/core";
import { calloutPermissions, ensureCalloutAuth, findManagedActor, grantActor, ledgerAclResolver, NO_AGENT_LINKS, USER_TOKEN_VER } from "@cotal-ai/auth";
import { agentSecretKeyForFile, materializeSecretToFile, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { createSuite } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import { launchAgentToStartOpts, materializePersona } from "../src/launch.js";
import { RunHosting } from "../src/run-hosting.js";
import { renewSleepingStaticCredIfNeeded } from "../src/sleep-relaunch.js";
import { startEnabledPluginSpace } from "../../../packages/core/smoke/fixtures/enabled-plugin-space.js";
import { requestDeliveryAdminZeroMemberships } from "./_fake-delivery-admin.js";

if (process.argv[2] === "agent-bearer") process.exit(0);

const { check, finish } = createSuite();
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
const scratch = mkdtempSync(join(tmpdir(), "cotal-manager-mode-"));
process.env.COTAL_HOME = join(scratch, "home");
process.env.XDG_CONFIG_HOME = join(scratch, "config");

const fixture = await startEnabledPluginSpace({ switchedOn: false });
const { auth, servers, space } = fixture;

let epoch = 0;
const record = async (enabled: boolean) => {
  await fixture.writeAuthority({ version: 1, enabled, epoch: ++epoch });
  await fixture.registry.put(PLUGIN_CHANNEL_PROJECTION_KEY, JSON.stringify({ enabled, epoch }));
};
const unreadableRecord = async () => fixture.writeAuthority("not-a-record");

const reserved = legacyPluginChannelFilters(space);
const shapeOfRows = (pub: string[] | undefined, sub: string[] | undefined) => {
  const found = [pub, sub].reduce((n, deny) => n + reserved.filter((row) => deny?.includes(row)).length, 0);
  return found === 0 ? "legacy" : found === reserved.length * 2 ? "isolated" : "mixed";
};
type Rows = { pub?: { allow?: string[]; deny?: string[] }; sub?: { allow?: string[]; deny?: string[] } };
const rowsOf = (creds: string) => (credsClaims(creds) as unknown as { nats: Rows }).nats;
const shapeOf = (creds: string) => shapeOfRows(rowsOf(creds).pub?.deny, rowsOf(creds).sub?.deny);

registry.register({
  kind: "connector", name: "smoke-mode", requires: ["node"], eventChannel, readinessTimeoutMs: 5_000,
  buildLaunch: () => ({ command: "true", args: [], env: {} }),
} as Connector);
const fakeSeat = (name: string) => ({
  name, kind: "pty", status: () => "running", stop: () => {}, interrupt: () => {},
  attach: () => ({ cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {} }),
  waitForExit: async () => {}, waitForWorkExit: async () => {},
}) as unknown as AgentHandle;

type Seat = { id: string; seed: string; name: string; role?: string; lifecycleUid: string; issued: { generation: string; acceptedToken: string; listing: true }; secretPaths: { creds: string }; launch: { allowSubscribe: string[]; allowPublish?: string[]; capabilities?: string[]; eventPayloads?: boolean } };

/** A manager over stand-ins. `effects` counts the reservation, provisioning and issuer windows it opens. */
function managerAt(root: string, personas: Record<string, string>) {
  const agents = join(root, ".cotal", "agents");
  mkdirSync(agents, { recursive: true });
  for (const [name, body] of Object.entries(personas)) writeFileSync(join(agents, `${name}.md`), `---\nname: ${name}\n${body}---\nbody\n`);
  const m: any = new Manager({ space, servers, runtime: "pty", workspaceRoot: root, maxAgents: 64 });
  m.auth = auth;
  m.managerInstanceId = mintLifecycleUid();
  m.runtime = { kind: "pty", supportsWorkClosure: true, spawn: (name: string) => fakeSeat(name) };
  m.ep = {
    ref: () => ({ id: "smoke-mgr" }), on: () => {}, off: () => {}, waitForPresenceSnapshot: async () => {}, chatFrontier: async () => 0,
    requestDeliveryAdmin: requestDeliveryAdminZeroMemberships,
    getRoster: () => [...m.agents.values()].map((a: Seat) => ({ card: { id: a.id.includes(".") ? a.id : principalKey(DEV_OWNER, a.id).key, name: a.name }, status: "idle", lifecycleUid: a.lifecycleUid, ts: 1 })),
  };
  const effects = { count: 0 };
  for (const window of ["withLifecycleExecutor", "withProvisioner", "withIssuer"]) {
    const open = m[window].bind(m);
    m[window] = (...args: unknown[]) => { effects.count++; return open(...args); };
  }
  return { m, effects, agents };
}

const staticRoot = join(scratch, "static");
const fixed = "allowSubscribe: [review]\nallowPublish: [review]\n";
const { m: mgr, effects, agents } = managerAt(staticRoot, {
  seat: fixed,
  crossed: "subscribe: [ext.fixture.issue]\nallowSubscribe: [\">\"]\n",
  lead: "allowSubscribe: [\">\"]\ncapabilities: [spawn]\n",
  holder: "allowSubscribe: [\">\", ext.slack.team]\ncapabilities: [spawn]\n",
  wide: "allowSubscribe: [\">\"]\n",
  plugin: "allowSubscribe: [ext.slack.team]\n",
  chat: "allowSubscribe: [review]\n",
  bare: "",
  both: "subscribe: [review, ext.fixture.issue]\nallowSubscribe: [review, ext.fixture.issue]\n",
});

const spawn = async (name: string, caller?: EpCaller, extra: Record<string, unknown> = {}): Promise<{ reply: ControlReply; seat?: Seat }> => {
  const reply: ControlReply = await mgr.startAgent({ name, agent: "smoke-mode", events: false, ...extra }, caller ? principalKey(caller.owner, caller.actor).key : undefined, undefined, caller);
  const spawned = (reply.data as { name?: string } | undefined)?.name;
  return { reply, seat: reply.ok && spawned ? mgr.agents.get(spawned) as Seat : undefined };
};
const need = async (name: string): Promise<Seat> => {
  const { reply, seat } = await spawn(name);
  if (!seat) throw new Error(`setup: ${name} did not spawn: ${reply.error}`);
  return seat;
};
let launches = 0;
/** A manifest launch, which carries its resolved lists and reads no persona file for them. Its name
 *  is pinned, so each launch takes its own. */
const launch = async (lists: { subscribe: string[]; allowSubscribe: string[] }): Promise<{ reply: ControlReply; seat?: Seat }> => {
  const agent: Parameters<typeof materializePersona>[2] = { name: `launched_${++launches}`, agent: "smoke-mode", body: "body", events: false, allowPublish: [], hash: "h", ...lists };
  const reply: ControlReply = await mgr.startAgent(launchAgentToStartOpts(agent, materializePersona(staticRoot, "moderun", agent)));
  const spawned = (reply.data as { name?: string } | undefined)?.name;
  return { reply, seat: reply.ok && spawned ? mgr.agents.get(spawned) as Seat : undefined };
};
const fileCreds = (seat: Seat) => readFileSync(seat.secretPaths.creds, "utf8");
const shapeOfSeat = (seat: Seat | undefined) => seat ? shapeOf(fileCreds(seat)) : "not minted";
const callerOf = (seat: Seat): EpCaller => ({ owner: DEV_OWNER, actor: seat.id, uid: seat.lifecycleUid, generation: seat.issued.generation }) as EpCaller;
/** Whether an isolated-shape credential subscribes the channel on the rail that shape routes it to. */
const reads = (seat: Seat | undefined, channel: string) =>
  seat !== undefined && (rowsOf(fileCreds(seat)).sub?.allow ?? []).includes(channelRoute(space, "*", "*", channel, "isolated").subject);

const openChat = async (lists: Record<string, string[]>): Promise<{ shape?: string; code?: string; outcome?: string; message?: string }> => {
  const recipient = new SealRecipient();
  try {
    const chat = await mgr.openStaticChatSession({ label: "observer", ttl: 600, sealTo: recipient.publicKey, ...lists });
    return { shape: shapeOf((recipient.openJson(chat.sealed, chat.sealer) as { creds: string }).creds) };
  } catch (e) {
    const err = e as { code?: string; outcome?: string; message?: string };
    return { code: err.code, outcome: err.outcome, message: err.message };
  }
};

const userRoot = join(scratch, "user");
const { m: user, effects: userEffects, agents: userAgents } = managerAt(userRoot, {
  plain: fixed,
  crossed: "subscribe: [ext.fixture.issue]\nallowSubscribe: [\">\"]\n",
  named: "subscribe: [ext.fixture.issue]\nallowSubscribe: [\">\", ext.fixture.issue]\n",
});
user.userMode = true;
const owner = "u_smokeownersmokeownersmokeo";
const ledger = userAuthStateDir(userRoot, space);
const spawnUser = (name: string): Promise<ControlReply> => user.startAgent({ name, agent: "smoke-mode", events: false, owner });
/** The read lists the manager's durables persisted for a user-mode spawn. */
const aclRow = async (principal: string, uid: string) => {
  const bucket = aclBucket(space);
  const stored = await fixture.jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${aclKey(principal, uid)}` });
  return JSON.parse(new TextDecoder().decode(stored!.data)) as { allowSubscribe: string[]; issuedAllowSubscribe: string[] };
};
/** What the auth callout projects for the ledger row a user-mode spawn wrote. */
const calloutShape = async (reply: ControlReply) => {
  const { name, lifecycleUid } = reply.data as { name: string; lifecycleUid: string };
  const row = findManagedActor(ledger, owner, name)!;
  const project = calloutPermissions(ledgerAclResolver(ledger, NO_AGENT_LINKS), undefined, undefined, undefined, undefined, undefined,
    async () => (await readPluginChannelSpaceState(fixture.jsm, space)).state);
  const permissions = await project({ owner, space, scope: [], act: { owner, actor: name, lifecycleUid, scope: row.scope }, ver: USER_TOKEN_VER, exp: Math.floor(Date.now() / 1000) + 600 } as Parameters<typeof project>[0], newIdentity().id, newIdentity().id) as Rows;
  return shapeOfRows(permissions.pub?.deny, permissions.sub?.deny);
};
/** A local user-auth definer, bounded by its own ledger row. */
const userDefine = (name: string, lists: { subscribe: string[]; allowSubscribe: string[] }): Promise<ControlReply> =>
  user.opDefinePersona({ name, persona: "You help.", ...lists }, principalKey(owner, "definer").key, false);
const userSaved = (name: string) => existsSync(join(userAgents, `${name}.md`));
/** A definition by the operator, whom no spawn bound measures. */
const operatorDefine = (name: string, lists: { subscribe?: string[]; allowSubscribe?: string[] } = {}): Promise<ControlReply> =>
  mgr.opDefinePersona({ name, persona: "You help.", ...lists }, "operator", true);
const operatorSaved = (name: string) => existsSync(join(agents, `${name}.md`));
/** Refused for lists a use would refuse, which is not a grant refusal, and nothing written. */
const invalidAtUse = (reply: ControlReply, written: boolean) =>
  reply.ok === false && reply.code !== "permission-denied" && /it would not load: .*not within allowSubscribe/.test(reply.error ?? "") && !written;
const crossedLists = { subscribe: ["ext.fixture.issue"], allowSubscribe: [">"] };
const same = (a: string[], b: string[]) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const hosting = new RunHosting({
  space, servers, endpoint: "manager", instanceId: mintLifecycleUid(), holder: { id: "manager", lifecycleUid: mintLifecycleUid() },
  auth, log: () => {},
}) as unknown as {
  claim(runId: string): { runId: string; creds?: string; mediatorCreds?: string };
  free(slot: unknown): void;
  drive(host: unknown, req: unknown, slot: unknown): Promise<void>;
  runs: Map<string, unknown>;
  renew(): Promise<void>;
};
const stopBeforeDrive = "the cell stops the run before its drive";
/** A run's first credentials, taken from the slot after the real launch path minted and connected them. */
const startRun = async (runId: string): Promise<{ shape: string; error: string }> => {
  const slot = hosting.claim(runId);
  let error = "";
  try {
    await hosting.drive({ drive: () => { throw new Error(stopBeforeDrive); } },
      { mode: "new", runId, source: "", epoch: 1, fencingToken: 1, timeout: "1m", admission: { admission: { caller: { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() } } } }, slot);
  } catch (e) {
    error = (e as Error).message;
  } finally {
    hosting.free(slot);
  }
  return { shape: slot.mediatorCreds ? shapeOf(slot.mediatorCreds) : "not minted", error };
};
/** The renewal pass re-signing a run whose mediator credential is no longer healthy. */
const resignRun = async (runId: string): Promise<string> => {
  const slot = { runId, takeoverId: "t1", epoch: 1, fencingToken: 1, placements: [], identity: newIdentity(), mediatorIdentity: newIdentity(), mediatorCreds: "last-good" };
  hosting.runs.set(runId, slot);
  await hosting.renew();
  hosting.runs.delete(runId);
  return slot.mediatorCreds === "last-good" ? "last-good" : shapeOf(slot.mediatorCreds);
};

/** Replace a seat's issuance with a fresh one through the Manager's own issuer and ledger seam, to
 *  record a ceiling that carries only part of the plugin channel deny rows, or none of them. */
const reissue = async (seat: Seat, extra: { denySubscribe?: string[] }) => {
  const now = Math.floor(Date.now() / 1000);
  const exp = now + STANDING_RENEWABLE_TTL_SEC;
  const issued = { generation: mintGeneration(now + STATIC_GENERATION_HORIZON_SEC), acceptedToken: mintAcceptedToken(), listing: true as const };
  const creds: string = await mgr.withIssuer((i: unknown) => mintCreds(auth, { id: seat.id, seed: seat.seed }, "agent", {
    eventPayloads: seat.launch.eventPayloads, allowSubscribe: seat.launch.allowSubscribe, allowPublish: seat.launch.allowPublish, role: seat.role,
    capabilities: seat.launch.capabilities, lifecycleUid: seat.lifecycleUid, expiresAt: exp, issued, ...extra,
    issuance: mgr.brokerTransportComponent.issuanceSeam(i, "issue", seat, exp),
  }));
  const key = agentSecretKeyForFile(seat.secretPaths.creds, space);
  await mgr.config.secrets.put(key, creds);
  await materializeSecretToFile(mgr.config.secrets, key, seat.secretPaths.creds);
  seat.issued = issued;
};
const renewPeriodic = async (seat: Seat): Promise<string> => {
  try {
    await mgr.renewManagedStaticCred(seat);
    return shapeOfSeat(seat);
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
};
const renewSleeping = async (seat: Seat): Promise<string> => {
  const stored: string = await mgr.config.secrets.get(agentSecretKeyForFile(seat.secretPaths.creds, space));
  const asleep = {
    version: "cotal-seat-record/v2", state: "asleep", instanceId: mgr.managerInstanceId, crashes: [],
    sleep: { at: Date.now(), sessionId: "smoke", reopen: false }, agent: mgr.resumeEntryOf(seat),
  } as unknown as Parameters<typeof renewSleepingStaticCredIfNeeded>[4];
  try {
    const updated = await renewSleepingStaticCredIfNeeded(mgr, mgr.config, mgr.startState, seat.name, asleep, credsClaims(stored).exp! + 1);
    return updated === asleep ? "not attempted" : shapeOfSeat(seat);
  } catch (e) {
    return `refused: ${(e as Error).message}`;
  }
};

try {
  await ensureCalloutAuth(workspaceSecretStore(userRoot), { space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
  grantActor(ledger, { owner, actor: "definer", scope: ["spawn"], allowSubscribe: [">", "review", "ext.fixture.issue"], allowPublish: [], label: "smoke definer" });
  const records = await readPluginChannelSpaceState(await jetstreamManager(fixture.recordWriter, { checkAPI: false }), space);
  check("setup: the leader confirms the record absent", records.revision === 0, records);

  console.log("record absent: every new issuance takes the legacy shape");
  const absentSpawn = await spawn("seat");
  check("static spawn, record absent: the legacy shape", shapeOfSeat(absentSpawn.seat) === "legacy", absentSpawn.reply);
  const absentChat = await openChat({ allowSubscribe: ["review"] });
  check("chat session, record absent: the legacy shape", absentChat.shape === "legacy", absentChat);
  const absentLaunch = await launch({ subscribe: ["review"], allowSubscribe: ["review"] });
  check("manifest launch, record absent: the legacy shape", shapeOfSeat(absentLaunch.seat) === "legacy", absentLaunch.reply);
  const absentUser = await spawnUser("plain");
  check("user-mode spawn, record absent: the callout mints the legacy shape for the row it wrote", absentUser.ok === true && await calloutShape(absentUser) === "legacy", absentUser);
  const absentRun = await startRun("run-absent");
  check("run start, record absent: the mediator takes the legacy shape", absentRun.shape === "legacy" && absentRun.error === stopBeforeDrive, absentRun);
  check("run renewal, record absent: the mediator is re-signed in the legacy shape", await resignRun("run-absent-renew") === "legacy");

  console.log("record off");
  await record(false);
  const offSpawn = await spawn("seat");
  check("static spawn, record off: the legacy shape", shapeOfSeat(offSpawn.seat) === "legacy", offSpawn.reply);
  const offCrossed = await spawn("crossed");
  check("static spawn, record off: chat `>` covers a plugin channel, so the read list is accepted", offCrossed.reply.ok === true, offCrossed.reply);
  const offChat = await openChat({ subscribe: ["ext.fixture.issue"], allowSubscribe: [">"] });
  check("chat session, record off: the legacy shape, with chat `>` covering a plugin channel", offChat.shape === "legacy", offChat);
  const offLaunch = await launch({ subscribe: ["review"], allowSubscribe: ["review"] });
  check("manifest launch, record off: the legacy shape", shapeOfSeat(offLaunch.seat) === "legacy", offLaunch.reply);
  const offUser = await spawnUser("crossed");
  check("user-mode spawn, record off: the durables take the read list and the callout mints the legacy shape", offUser.ok === true && await calloutShape(offUser) === "legacy", offUser);
  const offRun = await startRun("run-off");
  check("run start, record off: the mediator takes the legacy shape", offRun.shape === "legacy", offRun);
  const legacyLead = await need("lead");
  const legacyPeriodic = await need("seat");
  const legacySleeping = await need("seat");
  const partialPeriodic = await need("seat");
  const partialSleeping = await need("seat");
  const offSaved = await mgr.opDefinePersona({ name: "saved_crossed", persona: "You help.", ...crossedLists }, principalKey(DEV_OWNER, legacyLead.id).key, false, callerOf(legacyLead));
  const offUserSaved = await userDefine("u_off_crossed", crossedLists);
  const offOperatorSaved = await operatorDefine("op_off_crossed", crossedLists);
  const wholeControl = await need("seat");
  await reissue(partialPeriodic, { denySubscribe: ["ext.>"] });
  await reissue(partialSleeping, { denySubscribe: ["ext.>"] });
  await reissue(wholeControl, {});

  console.log("record on");
  await record(true);
  const onSpawn = await spawn("seat");
  check("static spawn, record on: the isolated shape", shapeOfSeat(onSpawn.seat) === "isolated", onSpawn.reply);
  const crossedBefore = effects.count;
  const onCrossed = await spawn("crossed");
  check("static spawn, record on: chat `>` covers no plugin channel, so the read list is refused before any effect",
    onCrossed.reply.ok === false && /not within allowSubscribe/.test(onCrossed.reply.error ?? "") && effects.count === crossedBefore, onCrossed.reply);
  const onChat = await openChat({ allowSubscribe: ["review"] });
  check("Chat session: enabled and unreadable cases, where unreadable refuses before mint. Enabled: the isolated shape", onChat.shape === "isolated", onChat);
  const chatBefore = effects.count;
  const onCrossedChat = await openChat({ subscribe: ["ext.fixture.issue"], allowSubscribe: [">"] });
  check("chat session, record on: chat `>` covers no plugin channel, so the open is refused before any effect",
    onCrossedChat.code === "bad-request" && effects.count === chatBefore, onCrossedChat);
  const userBefore = userEffects.count;
  const onUserCrossed = await spawnUser("crossed");
  check("user-mode spawn, record on: chat `>` covers no plugin channel, so it is refused before the grant and the durables",
    onUserCrossed.ok === false && /not within allowSubscribe/.test(onUserCrossed.error ?? "") && userEffects.count === userBefore && findManagedActor(ledger, owner, "crossed_2") === undefined, onUserCrossed);
  const onUser = await spawnUser("named");
  const onUserData = onUser.data as { name: string; lifecycleUid: string };
  const onUserRow = onUser.ok ? await aclRow(principalKey(owner, onUserData.name).key, onUserData.lifecycleUid) : undefined;
  check("user-mode spawn, record on: both persisted read lists carry the named plugin channel",
    onUserRow !== undefined && same(onUserRow.allowSubscribe, [">", "ext.fixture.issue"]) && same(onUserRow.issuedAllowSubscribe, [">", "ext.fixture.issue"]), { onUser, onUserRow });
  check("user-mode spawn, record on: the callout mints the isolated shape for that row", onUser.ok === true && await calloutShape(onUser) === "isolated", onUser);
  const onBoth = await need("both");
  const onBothRow = await aclRow(principalKey(DEV_OWNER, onBoth.id).key, onBoth.lifecycleUid);
  console.log(`  row lists: allowSubscribe=${JSON.stringify(onBothRow.allowSubscribe)} issuedAllowSubscribe=${JSON.stringify(onBothRow.issuedAllowSubscribe)}`);
  check("static spawn, record on: both persisted read lists equal what the credential was issued",
    same(onBothRow.allowSubscribe, ["ext.fixture.issue", "review"]) && same(onBothRow.issuedAllowSubscribe, ["ext.fixture.issue", "review"]) && reads(onBoth, "review") && reads(onBoth, "ext.fixture.issue"), { onBothRow, sub: rowsOf(fileCreds(onBoth)).sub });
  const onRun = await startRun("run-on");
  check("run start, record on: the mediator takes the isolated shape", onRun.shape === "isolated", onRun);
  check("run renewal, record on: the mediator is re-signed in the isolated shape", await resignRun("run-on-renew") === "isolated");

  const launched = await launch({ subscribe: ["review"], allowSubscribe: ["review"] });
  check("manifest launch, record on: the isolated shape", shapeOfSeat(launched.seat) === "isolated", launched.reply);
  const launchedPlugin = await launch({ subscribe: ["ext.fixture.issue"], allowSubscribe: ["ext.fixture.issue"] });
  check("manifest launch, record on: a named plugin channel is subscribed on its own rail", reads(launchedPlugin.seat, "ext.fixture.issue"), launchedPlugin.reply);

  console.log("spawn bound");
  const enabledLead = await need("lead");
  const inlineBefore = effects.count;
  const inline = await spawn("inline_crossed", undefined, { persona: { prompt: "x", ...crossedLists } });
  check("an inline persona whose read channel its `>` does not cover is refused at the spawn, before any effect",
    inline.reply.ok === false && /not within allowSubscribe/.test(inline.reply.error ?? "") && effects.count === inlineBefore, inline.reply);
  const savedBefore = effects.count;
  const savedSpawn = await spawn("saved_crossed");
  const savedUntouched = effects.count === savedBefore;
  const unsavedSpawn = await spawn("seat");
  check("a persona saved over the wire with those lists while the record was off is refused at the spawn, before any effect. Control: a valid persona's spawn opens one",
    offSaved.ok === true && savedSpawn.reply.ok === false && /not within allowSubscribe/.test(savedSpawn.reply.error ?? "") && savedUntouched
      && unsavedSpawn.reply.ok === true && effects.count > savedBefore, { offSaved, savedSpawn: savedSpawn.reply, unsavedSpawn: unsavedSpawn.reply });
  const onDefined: ControlReply = await mgr.opDefinePersona({ name: "defined_crossed", persona: "You help.", ...crossedLists }, principalKey(DEV_OWNER, enabledLead.id).key, false, callerOf(enabledLead));
  check("define-persona, record on: lists a spawn would refuse are refused as invalid, writing nothing. Control: the same lists saved while the record was off",
    invalidAtUse(onDefined, operatorSaved("defined_crossed")) && offSaved.ok === true, { onDefined, offSaved });
  const onOperator = await operatorDefine("op_on_crossed", crossedLists);
  check("define-persona by the operator, record on: the same refusal. Control: the operator saved them while the record was off",
    invalidAtUse(onOperator, operatorSaved("op_on_crossed")) && offOperatorSaved.ok === true, { onOperator, offOperatorSaved });
  const onUserDefined = await userDefine("u_on_crossed", crossedLists);
  const onUserValid = await userDefine("u_on_named", { subscribe: ["review", "ext.fixture.issue"], allowSubscribe: ["review", "ext.fixture.issue"] });
  check("local user-auth definer, record on: lists a spawn would refuse are refused as invalid. Controls: lists naming the plugin channel save, and the crossed lists saved while off",
    invalidAtUse(onUserDefined, userSaved("u_on_crossed")) && onUserValid.ok === true && userSaved("u_on_named") && offUserSaved.ok === true, { onUserDefined, onUserValid, offUserSaved });
  const aWide = await spawn("wide", callerOf(enabledLead));
  const aPlugin = await spawn("plugin", callerOf(enabledLead));
  check("A. An enabled-issued spawner hands chat `>` to a helper: accepted. Control: an isolated plugin channel the spawner does not hold is refused.",
    aWide.reply.ok === true && shapeOfSeat(aWide.seat) === "isolated" && aPlugin.reply.ok === false && aPlugin.reply.code === "permission-denied", { aWide: aWide.reply, aPlugin: aPlugin.reply });
  const bBefore = effects.count;
  const bPlugin = await spawn("plugin", callerOf(legacyLead));
  const bUntouched = effects.count === bBefore;
  const bChat = await spawn("chat", callerOf(legacyLead));
  check("B. A legacy-issued spawner from before the switch, on a space now enabled, hands `ext.slack.team` to a helper: refused before mint. Control: an ordinary chat channel is accepted.",
    bPlugin.reply.ok === false && bPlugin.reply.code === "permission-denied" && bUntouched && bChat.reply.ok === true, { bPlugin: bPlugin.reply, bUntouched, bChat: bChat.reply });
  const own = { allowSubscribe: ["review", "ext.slack.team"], allowPublish: [] };
  const holder = await need("holder");
  const defaultedLegacy = await spawn("bare", callerOf(legacyLead), { callerAcl: own });
  const defaultedHolder = await spawn("bare", callerOf(holder), { callerAcl: own });
  check("a caller's default list drops the plugin channel its legacy-issued evidence does not hold, and keeps it for a caller that holds it",
    reads(defaultedLegacy.seat, "review") && !reads(defaultedLegacy.seat, "ext.slack.team") && reads(defaultedHolder.seat, "ext.slack.team"), { legacy: defaultedLegacy.reply, holder: defaultedHolder.reply });

  console.log("define-persona");
  const define = (who: Seat, name: string, channels: string[]): Promise<ControlReply> =>
    mgr.opDefinePersona({ name, persona: "You help.", allowSubscribe: channels }, principalKey(DEV_OWNER, who.id).key, false, callerOf(who));
  const saved = (name: string) => existsSync(join(agents, `${name}.md`));
  const dWide = await define(enabledLead, "d_wide", [">"]);
  const dPlugin = await define(enabledLead, "d_plugin", ["ext.slack.team"]);
  check("The same A and B orderings for define-persona. A: chat `>` is saved, and a plugin channel the definer does not hold is refused, writing nothing",
    dWide.ok === true && saved("d_wide") && dPlugin.ok === false && dPlugin.code === "permission-denied" && !saved("d_plugin"), { dWide, dPlugin });
  const dLegacyPlugin = await define(legacyLead, "d_legacy_plugin", ["ext.slack.team"]);
  const dLegacyChat = await define(legacyLead, "d_legacy_chat", ["review"]);
  check("The same A and B orderings for define-persona. B: a legacy-issued definer is refused `ext.slack.team`, writing nothing, and saves an ordinary chat channel",
    dLegacyPlugin.ok === false && dLegacyPlugin.code === "permission-denied" && !saved("d_legacy_plugin") && dLegacyChat.ok === true && saved("d_legacy_chat"), { dLegacyPlugin, dLegacyChat });

  console.log("renewal");
  const enabledPeriodic = await need("seat");
  const enabledSleeping = await need("seat");
  const rule = "Renewal: an enabled-issued renewal keeps its isolated ceiling, and a legacy-issued renewal after a switch keeps its legacy ceiling (generation mode, never current mode).";
  const periodicLegacy = await renewPeriodic(legacyPeriodic);
  const sleepingLegacy = await renewSleeping(legacySleeping);
  check(`${rule} Legacy-issued, record on, periodic`, periodicLegacy === "legacy", periodicLegacy);
  check(`${rule} Legacy-issued, record on, sleeping`, sleepingLegacy === "legacy", sleepingLegacy);
  await record(false);
  const periodicEnabled = await renewPeriodic(enabledPeriodic);
  const sleepingEnabled = await renewSleeping(enabledSleeping);
  check(`${rule} Enabled-issued, record off, periodic`, periodicEnabled === "isolated", periodicEnabled);
  check(`${rule} Enabled-issued, record off, sleeping`, sleepingEnabled === "isolated", sleepingEnabled);
  const refusal = /carries only part of the plugin channel deny rows/;
  const control = await renewPeriodic(wholeControl);
  const periodicPartial = await renewPeriodic(partialPeriodic);
  const sleepingPartial = await renewSleeping(partialSleeping);
  check("a periodic renewal is refused when the generation's original shape cannot be established; the same reissue without the deny renews",
    refusal.test(periodicPartial) && control === "legacy", { periodicPartial, control });
  check("a sleeping-seat renewal is refused when the generation's original shape cannot be established", refusal.test(sleepingPartial), sleepingPartial);

  console.log("record unreadable: nothing is minted or reserved");
  await unreadableRecord();
  const unreadable = /plugin-channel-state-unavailable/;
  const spawnBefore = effects.count;
  const badSpawn = await spawn("seat");
  check("static spawn, record unreadable: refused before any reservation or mint",
    badSpawn.reply.ok === false && badSpawn.reply.code === "unavailable" && badSpawn.reply.outcome === "not-executed" && unreadable.test(badSpawn.reply.error ?? "") && effects.count === spawnBefore, badSpawn.reply);
  const badChatBefore = effects.count;
  const badChat = await openChat({ allowSubscribe: ["review"] });
  check("Chat session: enabled and unreadable cases, where unreadable refuses before mint. Unreadable: refused, nothing opened",
    badChat.code === "unavailable" && badChat.outcome === "not-executed" && unreadable.test(badChat.message ?? "") && effects.count === badChatBefore, badChat);
  const badUserBefore = userEffects.count;
  const badUser = await spawnUser("plain");
  check("user-mode spawn, record unreadable: refused before the grant and the durables",
    badUser.ok === false && unreadable.test(badUser.error ?? "") && userEffects.count === badUserBefore && findManagedActor(ledger, owner, "plain_2") === undefined, badUser);
  const badUserDefine = await userDefine("u_unreadable", { subscribe: ["review"], allowSubscribe: ["review"] });
  check("local user-auth definer, record unreadable: refused, writing nothing. Control: the same definer saved while the record was readable",
    badUserDefine.ok === false && badUserDefine.code === "unavailable" && unreadable.test(badUserDefine.error ?? "") && !userSaved("u_unreadable") && onUserValid.ok === true, { badUserDefine, onUserValid });
  const badDefine = await define(enabledLead, "d_unreadable", ["review"]);
  check("define-persona, record unreadable: refused, writing nothing",
    badDefine.ok === false && badDefine.code === "unavailable" && unreadable.test(badDefine.error ?? "") && !saved("d_unreadable"), badDefine);
  const emptyDefine = await operatorDefine("d_empty");
  const namedDefine = await operatorDefine("d_named", { subscribe: ["review"] });
  check("an empty definition needs no read, so it saves while the record is unreadable. Control: the same definer naming a channel is refused",
    emptyDefine.ok === true && operatorSaved("d_empty") && namedDefine.ok === false && namedDefine.code === "unavailable" && !operatorSaved("d_named"), { emptyDefine, namedDefine });
  const badRun = await startRun("run-unreadable");
  check("run start, record unreadable: no mediator credential is minted", badRun.shape === "not minted" && unreadable.test(badRun.error), badRun);
  const badResign = await resignRun("run-unreadable-renew");
  check("run renewal, record unreadable: the existing credential is left as it was", badResign === "last-good", badResign);
  const launchBadBefore = effects.count;
  const badLaunch = await launch({ subscribe: ["review"], allowSubscribe: ["review"] });
  check("manifest launch, record unreadable: refused before any reservation or mint",
    badLaunch.reply.ok === false && unreadable.test(badLaunch.reply.error ?? "") && effects.count === launchBadBefore, badLaunch.reply);
  const lateRenewal = await renewPeriodic(enabledPeriodic);
  check("a renewal reads no current mode, so it succeeds while the record is unreadable", lateRenewal === "isolated", lateRenewal);
} finally {
  await fixture.close();
  rmSync(scratch, { recursive: true, force: true });
}
finish();
// Seats and chat expiries are stand-ins that nothing retires, so the run ends here.
process.exit(process.exitCode ?? 0);
