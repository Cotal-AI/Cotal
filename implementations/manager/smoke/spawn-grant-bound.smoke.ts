/**
 * The delegation bound at the mint on a STATIC mesh (SPEC 13.15). A spawner hands its helper any
 * part of what its issued credential carries and never more, whichever door the grant arrives by:
 * the persona file, the raw overrides, or the `callerAcl` default. A spawner whose evidence does not
 * resolve hands on no grant. The composition root, an operator instrument and an admin spawner are
 * exempt.
 *
 * Broker-backed: the spawner is a real managed seat, issued by the real spawn path, so its evidence
 * is the one the issuer recorded. The manager resolves it from the real issuer store. Each cell
 * passes the spawner's issued caller to `startAgent` the way the served `spawn` door passes the
 * subject's caller (manager.ts, the `spawn` handler). The runtime and the endpoint are fakes, so no
 * seat process starts. Run with: pnpm smoke:spawn-grant-bound
 */
import { randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Manager } from "../src/manager.js";
import {
  channelCeiling,
  createSpaceAuth,
  eventChannel,
  issuedSpawnerStanding,
  mintAcceptedToken,
  mintCreds,
  mintGeneration,
  mintLifecycleUid,
  newIdentity,
  principalKey,
  registry,
  runDriverCaller,
  setupSpaceStreams,
  withIssuerSession,
  DEV_OWNER,
  STANDING_RENEWABLE_TTL_SEC,
  STATIC_GENERATION_HORIZON_SEC,
  type AgentHandle,
  type Connector,
  type ControlReply,
  type EpCaller,
  type IssuedCaller,
  type LaunchSpec,
} from "@cotal-ai/core";
import { MeshAgent } from "@cotal-ai/connector-core";
import { agentLifecycleSecretFilePaths, mintControlInstrument } from "@cotal-ai/workspace";
import { bootBroker } from "./_boot-broker.js";
import { credAcl } from "./_cred-acl.js";
import { requestDeliveryAdminZeroMemberships } from "./_fake-delivery-admin.js";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`); }
};

const space = `grant-bound-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const { servers: SERVERS, stop: stopBroker } = await bootBroker(auth);

const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-grant-bound-ws-"));
const agentsDir = join(workspaceRoot, ".cotal", "agents");
mkdirSync(agentsDir, { recursive: true });
const persona = (file: string, body: string) => writeFileSync(join(agentsDir, `${file}.md`), `---\nname: ${file}\n${body}---\nbody\n`);
// The spawner: reads review and ops, posts review, may spawn.
persona("lead", "allowSubscribe: [review, ops]\nallowPublish: [review]\ncapabilities: [spawn]\n");
// The same spawner, started with its own event plane armed, and one to retire.
persona("herald", "allowSubscribe: [review, ops]\nallowPublish: [review]\ncapabilities: [spawn]\n");
// Reads one family with an excluded channel, and one channel in full.
persona("keeper", "allowSubscribe: [access.>, general]\nallowPublish: [general]\ncapabilities: [spawn]\n");
persona("retiree", "allowSubscribe: [review]\nallowPublish: [review]\ncapabilities: [spawn]\n");
persona("boss", "capabilities: [admin]\n");
persona("chief", "capabilities: [admin]\n");
persona("chiefopener", "capabilities: [admin, artifacts-read]\n");
persona("inside", "subscribe: [review]\nallowPublish: [review]\n");
persona("reader", "allowSubscribe: [general]\n");
persona("poster", "allowSubscribe: [ops]\nallowPublish: [ops]\n");
persona("spawner", "capabilities: [spawn]\n");
persona("runner", "capabilities: [run]\n");
persona("vitals", "capabilities: [machine-vitals]\n");
persona("helper", "");
persona("worker", "role: worker\n");
persona("deputy", "capabilities: [role:worker]\n");
persona("dispatcher", "capabilities: [spawn, role:worker]\n");
persona("silent", "allowSubscribe: []\n");
persona("sender", "allowSubscribe: [review]\nallowPublish: [review]\ncapabilities: [spawn, artifacts]\n");
persona("opener", "allowSubscribe: [review]\nallowPublish: [review]\ncapabilities: [spawn, artifacts-read]\n");
persona("closed", "allowSubscribe: [review]\ncapabilities: []\n");
persona("closedasks", "capabilities: []\nfileAccess: starter\n");
persona("listedasks", "capabilities: [spawn]\nfileAccess: starter\n");
persona("listed", "allowSubscribe: [review]\ncapabilities: [spawn]\n");

const mgr = new Manager({ space, servers: SERVERS, runtime: "pty", workspaceRoot, maxAgents: 100 });
(mgr as unknown as { auth: unknown }).auth = auth;
const fakeSession = { cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {} };
const fakeHandle = (name: string): AgentHandle => ({ name, kind: "fake", status: () => "running", stop: () => {}, interrupt: () => {}, attach: () => fakeSession });
(mgr as unknown as { runtime: { kind: string; spawn: (n: string, s: LaunchSpec) => AgentHandle } }).runtime = { kind: "fake", spawn: (name) => fakeHandle(name) };
type Seat = { id: string; seed: string; name: string; lifecycleUid: string; issued?: { generation: string }; secretPaths?: { creds?: string }; launch: { allowSubscribe?: string[]; allowPublish?: string[]; capabilities?: string[] } };
const M = mgr as unknown as {
  managerInstanceId: string;
  agents: Map<string, Seat>;
  withIssuer: <T>(run: (issuer: unknown) => Promise<T>) => Promise<T>;
  brokerTransportComponent: { issuanceSeam: (issuer: unknown, kind: "issue", seat: Seat, exp: number) => never };
  retirement: {
    retiring: Map<string, unknown>;
    deprovision: (a: Seat) => Promise<void>;
  };
  namesCapacity: {
    freeSlot: (a: unknown, floor: boolean, cause: import("../src/manager.js").FreeSlotCause) => void;
  };
};
M.managerInstanceId = mintLifecycleUid();
(mgr as unknown as { staticLifecycleEvict?: (principal: string) => Promise<unknown> }).staticLifecycleEvict = async (principal) =>
  ({ principal, kicked: 1, remaining: 0, scanComplete: true, verifiedGone: true });
(mgr as unknown as { ep: Record<string, unknown> }).ep = {
  ref: () => ({ id: "smoke-mgr" }),
  on: () => {},
  off: () => {},
  waitForPresenceSnapshot: async () => {},
  requestDeliveryAdmin: requestDeliveryAdminZeroMemberships,
  getRoster: () => [...M.agents.values()].map((a) => ({ card: { id: principalKey(DEV_OWNER, a.id).key, name: a.name }, status: "idle", lifecycleUid: a.lifecycleUid })),
};
const con: Connector = { kind: "connector", name: "smoke-gb", requires: ["node"], eventChannel, buildLaunch: () => ({ command: "true", args: [], env: {} }) };
registry.register(con);

const spawnAs = (caller: EpCaller | undefined, name: string, extra: Record<string, unknown> = {}): Promise<ControlReply> =>
  mgr.startAgent({ name, agent: "smoke-gb", events: false, ...extra }, caller ? principalKey(caller.owner, caller.actor).key : undefined, undefined, caller);
/** The minted chat ACL of a spawn that succeeded, or `undefined`, so no credential cell can pass on
 *  a refused spawn. */
const minted = (reply: ControlReply) => {
  const d = reply.data as { name?: string; lifecycleUid?: string } | undefined;
  return reply.ok && d?.name && d.lifecycleUid
    ? credAcl(agentLifecycleSecretFilePaths(workspaceRoot, space, d.name, d.lifecycleUid).creds)
    : undefined;
};
const reads = (acl: { sub: string[] } | undefined, ch: string) => acl !== undefined && acl.sub.some((s) => s.endsWith(`.${ch}`));
const posts = (acl: { pub: string[] } | undefined, ch: string) => acl !== undefined && acl.pub.some((s) => s.endsWith(`.${ch}`));
const empty = (acl: { sub: string[]; pub: string[] } | undefined) => acl !== undefined && acl.sub.length === 0 && acl.pub.length === 0;
const refused = (reply: ControlReply, part: RegExp) => reply.ok === false && part.test(reply.error ?? "");
const seatOf = (name: string) => [...M.agents.values()].find((x) => x.name === name)!;
const issuedCallerOf = (name: string): IssuedCaller => {
  const a = seatOf(name);
  return { owner: DEV_OWNER, actor: a.id, uid: a.lifecycleUid, generation: a.issued!.generation } as IssuedCaller;
};

try {
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  const lead = await spawnAs(undefined, "lead");
  check("control: the composition root spawns the spawner", lead.ok === true, lead);
  const caller = issuedCallerOf("lead");

  console.log("bounded spawner");
  {
    const r = await spawnAs(caller, "inside");
    check("a persona inside the spawner's channels spawns", r.ok === true, r);
    const acl = minted(r);
    check("and is minted what the persona names", reads(acl, "review") && posts(acl, "review"), acl);
  }
  {
    const r = await spawnAs(caller, "reader");
    check("reading a channel the spawner cannot read is refused by name", refused(r, /more than the spawner holds: allowSubscribe general/), r);
  }
  {
    const r = await spawnAs(caller, "poster");
    check("posting where the spawner may only read is refused by name", refused(r, /allowPublish ops/) && !/allowSubscribe ops/.test(r.error ?? ""), r);
  }
  {
    const r = await spawnAs(caller, "inside", { allowSubscribe: ["review", "general"] });
    check("a raw override is bounded like the persona", refused(r, /allowSubscribe general/), r);
    const j = await spawnAs(caller, "inside", { join: ["general"] });
    check("a join the spawner cannot read is bounded too", refused(j, /allowSubscribe general/), j);
  }
  {
    const r = await spawnAs(caller, "spawner");
    check("the spawner hands on spawn, which it holds", r.ok === true, r);
    const run = await spawnAs(caller, "runner");
    check("run, which it does not hold, is refused", refused(run, /capabilities run/), run);
    const v = await spawnAs(caller, "vitals");
    check("a token no agent mint maps is refused", refused(v, /capabilities machine-vitals/), v);
  }
  {
    const r = await spawnAs(caller, "helper", { callerAcl: { allowSubscribe: ["review", "general"], allowPublish: ["review", "general"] } });
    check("a channel-less persona takes the callerAcl default", r.ok === true, r);
    const acl = minted(r);
    check("clamped to what the spawner's evidence holds", reads(acl, "review") && posts(acl, "review") && !reads(acl, "general") && !posts(acl, "general"), acl);
    const quiet = await spawnAs(caller, "silent", { callerAcl: { allowSubscribe: ["review"], allowPublish: ["review"] } });
    check("an explicit [] persona spawns", quiet.ok === true, quiet);
    check("and takes no callerAcl default", empty(minted(quiet)), minted(quiet));
  }
  {
    const r = await spawnAs(caller, "helper", { events: true });
    check("a spawner without its own event plane cannot arm a helper's", refused(r, /events \(the helper's own event plane/), r);
    const herald = await spawnAs(undefined, "herald", { events: true });
    check("control: the composition root spawns a spawner with its event plane", herald.ok === true, herald);
    const h = await spawnAs(issuedCallerOf("herald"), "helper", { events: true });
    check("a spawner with its own event plane arms its helper's", h.ok === true, h);
    const acl = minted(h);
    const child = seatOf(String((h.data as { name?: string } | undefined)?.name));
    check("and the helper posts its own event channel", acl !== undefined && child !== undefined && posts(acl, eventChannel({ owner: DEV_OWNER, actor: child.id })), acl);
  }

  console.log("role");
  {
    const r = await spawnAs(caller, "worker");
    check("a role the spawner holds no queue for is refused, naming the token that hands it on", refused(r, /role worker \(a spawner hands on a role it was given as its own or as the `role:worker` capability\)/), r);
    const t = await spawnAs(caller, "deputy");
    check("and so is the role:<r> token for it", refused(t, /capabilities role:worker/), t);
    const d = await spawnAs(undefined, "dispatcher");
    check("control: the composition root spawns a spawner holding role:worker", d.ok === true, d);
    const seat = seatOf("dispatcher");
    const raw = (() => {
      const path = agentLifecycleSecretFilePaths(workspaceRoot, space, seat.name, seat.lifecycleUid).creds;
      const jwt = readFileSync(path, "utf8").split("\n").find((l) => l && !l.startsWith("-") && l.split(".").length === 3)!;
      return (JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")).nats?.pub?.allow ?? []) as string[];
    })();
    check("its credential binds the worker task queue", raw.some((s) => s.startsWith("$JS.API.CONSUMER.MSG.NEXT.") && s.endsWith(".svc_worker")), raw.filter((s) => s.includes("svc_")));
    const w = await spawnAs(issuedCallerOf("dispatcher"), "worker");
    check("it hands the role on", w.ok === true, w);
    const dt = await spawnAs(issuedCallerOf("dispatcher"), "deputy");
    check("and the role:worker token", dt.ok === true, dt);
  }

  console.log("a family read only partly");
  {
    const up = await spawnAs(undefined, "keeper");
    check("control: the composition root spawns the spawner", up.ok === true, up);
    const seat = seatOf("keeper"), now = Math.floor(Date.now() / 1000), expiresAt = now + STANDING_RENEWABLE_TTL_SEC;
    const issued = { generation: mintGeneration(now + STATIC_GENERATION_HORIZON_SEC), acceptedToken: mintAcceptedToken(), listing: true as const };
    const creds = await M.withIssuer((issuer) => mintCreds(auth, { id: seat.id, seed: seat.seed }, "agent", {
      allowSubscribe: seat.launch.allowSubscribe, allowPublish: seat.launch.allowPublish, capabilities: seat.launch.capabilities, denySubscribe: ["access.denied"],
      lifecycleUid: seat.lifecycleUid, expiresAt, issued, issuance: M.brokerTransportComponent.issuanceSeam(issuer, "issue", seat, expiresAt),
    }));
    seat.issued = issued;
    // The spawner's own connector over the broker, so the request is the one its accepted credential leads to.
    const agent = new MeshAgent({ space, name: "keeper", servers: SERVERS, kind: "agent", tls: false, id: seat.id, creds, lifecycleUid: seat.lifecycleUid, subscribe: [], allowSubscribe: ["access.>", "general"], allowPublish: ["general"] });
    agent.on("error", () => {});
    try {
      await agent.start(100);
      const access = agent.channelAccess();
      check("control: it reads the family except one channel", access.state === "current" && access.canRead("access.other") && !access.canRead("access.denied") && access.canRead("general"), access);
      let sent = 0;
      (agent as unknown as { invokeEndpointRaw: (endpoint: string, command: string, args: Record<string, unknown>) => Promise<unknown> }).invokeEndpointRaw = async (_endpoint, _command, args) => {
        sent++;
        const { ok, data, error } = await spawnAs(issuedCallerOf("keeper"), String(args.name), { join: args.join, callerAcl: args.callerAcl });
        return { reply: ok ? { ok, data } : { ok, error: { code: "failed-precondition", message: error } }, responder: { endpoint: "manager", instanceId: M.managerInstanceId, epoch: 0 } };
      };
      const r = await agent.spawn("helper");
      check("a helper of its spawner starts", r.ok === true, r);
      const acl = minted(r);
      check("it holds the spawner's full reads and nothing of the family", reads(acl, "general") && !reads(acl, "access.>") && !reads(acl, "access.other") && !reads(acl, "access.denied"), acl);
      // The spawner names its full reads as the helper's ceiling, and the partly allowed family is not one of them.
      const seats = M.agents.size, one = await agent.spawn("helper", undefined, { join: ["access.other"] });
      check("the manager refuses one channel of the family, and nothing starts", one.ok === false && /"access\.other" is not within allowSubscribe \[general\]/.test(one.error ?? "") && M.agents.size === seats, one);
      const before = sent, d = await agent.spawn("helper", undefined, { join: ["access.denied"] });
      check("the excluded channel is refused before a request", d.ok === false && /outside your read ACL \(allowSubscribe: #general, #access\.> \(partly\)\)/.test(d.error ?? "") && sent === before, d);
    } finally {
      await agent.stop();
    }
  }

  console.log("no evidence");
  {
    const bare: EpCaller = { owner: caller.owner, actor: caller.actor, uid: caller.uid };
    const r = await spawnAs(bare, "inside");
    check("a caller with no issued generation hands on no grant", refused(r, /holds no issued evidence.*no issued generation.*allowSubscribe review/), r);
    const h = await spawnAs(bare, "helper", { callerAcl: { allowSubscribe: ["review"], allowPublish: ["review"] } });
    check("a channel-less persona still spawns for it", h.ok === true, h);
    check("with no callerAcl default", empty(minted(h)), minted(h));
    const ev = await spawnAs(bare, "helper", { events: true });
    check("nor an event plane", refused(ev, /holds no issued evidence.*events \(the helper's own event plane/), ev);
    const stale = { ...caller, generation: mintGeneration(Math.floor(Date.now() / 1000) + 3600) } as IssuedCaller;
    const s = await spawnAs(stale, "inside");
    check("evidence that does not resolve hands on no grant", refused(s, /holds no issued evidence.*does not resolve/), s);
    const retiree = await spawnAs(undefined, "retiree");
    check("control: the composition root spawns a spawner to retire", retiree.ok === true, retiree);
    const gone = issuedCallerOf("retiree");
    const before = await spawnAs(gone, "inside");
    check("control: before retirement its evidence resolves", before.ok === true, before);
    const seat = seatOf("retiree");
    M.namesCapacity.freeSlot(seat, false, "process-exit");
    await M.retirement.deprovision(seat);
    for (let i = 0; i < 300 && M.retirement.retiring.has("retiree"); i++) await new Promise((r) => setTimeout(r, 100));
    check("control: the retirement completed", !M.retirement.retiring.has("retiree"));
    const after = await spawnAs(gone, "inside");
    check("a retired spawner's evidence does not resolve, so it hands on no grant", refused(after, /holds no issued evidence.*does not resolve/), after);
  }

  console.log("files, when the persona says nothing about capabilities");
  {
    const holds = (reply: ControlReply) => {
      const d = reply.data as { name?: string; lifecycleUid?: string } | undefined;
      if (!reply.ok || !d?.name || !d.lifecycleUid) return undefined;
      const jwt = readFileSync(agentLifecycleSecretFilePaths(workspaceRoot, space, d.name, d.lifecycleUid).creds, "utf8").split("\n").find((l) => l && !l.startsWith("-") && l.split(".").length === 3)!;
      const rows = (JSON.parse(Buffer.from(jwt.split(".")[1]!, "base64url").toString("utf8")).nats?.pub?.allow ?? []) as string[];
      return { seat: seatOf(d.name).launch.capabilities, commands: ["fetch-begin", "fetch-chunk", "put-begin", "confirm-attach"].filter((c) => rows.some((r) => r.includes(`.artifacts.${c}.`))) };
    };
    const opensOnly = (h: ReturnType<typeof holds>) => JSON.stringify(h) === JSON.stringify({ seat: ["artifacts-read"], commands: ["fetch-begin", "fetch-chunk"] });
    const sendsToo = (h: ReturnType<typeof holds>) => JSON.stringify(h) === JSON.stringify({ seat: ["artifacts"], commands: ["fetch-begin", "fetch-chunk", "put-begin", "confirm-attach"] });
    const nothing = (h: ReturnType<typeof holds>) => h !== undefined && h.seat === undefined && h.commands.length === 0;
    for (const [who, own, gets, does] of [["sender", ["spawn", "artifacts"], sendsToo, "sends and opens files"], ["opener", ["spawn", "artifacts-read"], opensOnly, "opens files and does nothing else with them"]] as const) {
      const up = await spawnAs(undefined, who);
      check(`control: the composition root spawns the ${who}`, up.ok === true, up);
      const h = holds(await spawnAs(issuedCallerOf(who), "inside", { callerCapabilities: own }));
      check(`a helper of the ${who} ${does}, in its credential and its seat`, gets(h), h);
    }
    const sender = issuedCallerOf("sender"), own = { callerCapabilities: ["spawn", "artifacts"] };
    const sent = { seat: ["artifacts"], commands: ["fetch-begin", "fetch-chunk", "put-begin", "confirm-attach"] };
    const unreported = holds(await spawnAs(sender, "inside"));
    check("a spawner that reports nothing hands on nothing", nothing(unreported), unreported);
    const beyond = holds(await spawnAs(issuedCallerOf("opener"), "inside", own));
    check("one that can only open files and reports more hands on just that", opensOnly(beyond), beyond);
    const claimed = holds(await spawnAs(caller, "inside", own));
    check("a spawner that reports more than its evidence holds hands on nothing, and its helper starts", nothing(claimed), claimed);
    const bareCaller: EpCaller = { owner: sender.owner, actor: sender.actor, uid: sender.uid };
    const unproven = holds(await spawnAs(bareCaller, "helper", { ...own, callerAcl: { allowSubscribe: ["review"], allowPublish: [] } }));
    check("nor does one without issued evidence", nothing(unproven), unproven);
    const passed = ["spawn", "artifacts"], admitted = spawnAs(sender, "helper", { callerCapabilities: passed });
    passed.length = 0;
    const kept = holds(await admitted);
    check("the report counts as it was passed, whatever its caller writes into the array afterwards", sendsToo(kept), kept);
    for (const callerCapabilities of [123, "artifacts"]) {
      const malformed = await spawnAs(sender, "helper", { callerCapabilities });
      check(`a report that is no list, ${JSON.stringify(callerCapabilities)}, starts nothing`, !malformed.ok && malformed.code === "unavailable" && malformed.outcome === "not-executed", malformed);
    }
    const channelless = holds(await spawnAs(sender, "helper", own));
    check("so does a helper without a channel", sendsToo(channelless), channelless);
    const scoped = holds(await spawnAs(sender, "helper", { ...own, callerAcl: { allowSubscribe: ["review"], allowPublish: [] } }));
    check("and one that takes its channels from its spawner", sendsToo(scoped), scoped);
    const closed = holds(await spawnAs(sender, "closed", own));
    const closedAsks = holds(await spawnAs(sender, "closedasks", own));
    check("capabilities: [] stays empty, also beside fileAccess: starter", [closed, closedAsks].every((h) => JSON.stringify(h) === JSON.stringify({ seat: [], commands: [] })), { closed, closedAsks });
    const listedAsks = holds(await spawnAs(sender, "listedasks", own));
    check("fileAccess: starter beside another list adds the spawner's own permission to it", JSON.stringify(listedAsks) === JSON.stringify({ ...sent, seat: ["spawn", "artifacts"] }), listedAsks);
    const listed = holds(await spawnAs(sender, "listed", own));
    check("a list that names something else is not added to", listed !== undefined && JSON.stringify(listed) === JSON.stringify({ seat: ["spawn"], commands: [] }), listed);
    const off = holds(await spawnAs(sender, "inside", { ...own, files: false })), offListed = holds(await spawnAs(sender, "sender", { ...own, files: false }));
    check("files: false starts a helper without a file permission, also where its persona lists one (controls: both had it above)", JSON.stringify(off) === JSON.stringify({ seat: [], commands: [] })
      && JSON.stringify(offListed) === JSON.stringify({ seat: ["spawn"], commands: [] }), { off, offListed });
    // The helper of a workflow run. The host stands in for a run this Manager drives, admitted with the evidence
    // of `starter`.
    const hosting = mgr as unknown as { runHosting?: unknown };
    const runHelper = async (starter: EpCaller, admitted: { ceiling?: unknown; spawnExempt?: true }, name: string, extra: Record<string, unknown> = {}) => {
      const admission = { runId: "filesrun", caller: starter, ...admitted };
      hosting.runHosting = { admittedCaller: () => starter, runAdmission: () => admission, admission: async () => ({ admission, revoked: undefined }) };
      try { return holds(await spawnAs(runDriverCaller("filesrun", starter.owner), name, extra)); }
      finally { hosting.runHosting = undefined; }
    };
    // The admission records the starter's rows, also for one that is exempt from the bound.
    const inRun = async (starter: IssuedCaller, name: string, extra?: Record<string, unknown>) => {
      const { evidence } = await withIssuerSession({ servers: SERVERS, space, auth, tls: false }, (s) =>
        s.store.resolve({ space, owner: starter.owner, actor: starter.actor, uid: starter.uid, generation: starter.generation }, s.sourceIsLive));
      return runHelper(starter, { ceiling: evidence.permissions, ...(issuedSpawnerStanding(evidence) !== "bounded" ? { spawnExempt: true as const } : {}) }, name, extra);
    };
    const run = { sends: await inRun(sender, "inside"), opens: await inRun(issuedCallerOf("opener"), "inside"), without: await inRun(caller, "inside") };
    check("a workflow's helper takes the file permission of the run's starter: sending, only opening, or none", sendsToo(run.sends) && opensOnly(run.opens) && nothing(run.without), run);
    const standing = { closed: await inRun(sender, "closed"), listed: await inRun(sender, "listed"), off: await inRun(sender, "inside", { files: false }) };
    check("and none beside a list of its own or with files: false", JSON.stringify(standing.closed) === JSON.stringify({ seat: [], commands: [] }) && JSON.stringify(standing.listed) === JSON.stringify({ seat: ["spawn"], commands: [] }) && JSON.stringify(standing.off) === JSON.stringify({ seat: [], commands: [] }), standing);
    // `cotal run start --local` admits its run with nothing but the channels it names.
    const local: EpCaller = { owner: sender.owner, actor: newIdentity().id, uid: mintLifecycleUid() };
    const locally = await runHelper(local, { ceiling: channelCeiling(space, local, [">"], [">"]) }, "inside");
    check("a helper of a local run takes none, however wide the channels of that run", nothing(locally), locally);
    const { epCaller: operator } = await mintControlInstrument({ server: SERVERS, space, tlsRequired: false, auth }, "privileged");
    const seated = await spawnAs(undefined, "chief");
    const [byOperator, byAdmin] = [holds(await spawnAs(operator, "inside")), holds(await spawnAs(issuedCallerOf("chief"), "inside"))];
    check("the operator hands on sending and opening without a report, an agent with `admin` alone nothing", seated.ok === true && sendsToo(byOperator) && nothing(byAdmin), { byOperator, byAdmin });
    const adminOpens = await spawnAs(undefined, "chiefopener");
    const byRun = { operator: await inRun(operator as IssuedCaller, "inside"), admin: await inRun(issuedCallerOf("chief"), "inside"), adminOpens: await inRun(issuedCallerOf("chiefopener"), "inside") };
    check("in a run too: the operator's helper sends and opens, `admin` alone gives nothing, `admin` with `artifacts-read` opening", adminOpens.ok === true && sendsToo(byRun.operator) && nothing(byRun.admin) && opensOnly(byRun.adminOpens), byRun);
    const root = holds(await spawnAs(undefined, "inside"));
    check("the composition root reports nothing, so its seats get nothing", nothing(root), root);
  }

  console.log("exempt");
  {
    const r = await spawnAs(undefined, "reader");
    check("the composition root is exempt", r.ok === true, r);
    const { epCaller } = await mintControlInstrument({ server: SERVERS, space, tlsRequired: false, auth }, "privileged");
    const i = await spawnAs(epCaller, "reader");
    check("an operator instrument is exempt", i.ok === true, i);
    const boss = await spawnAs(undefined, "boss");
    check("control: the composition root spawns an admin seat", boss.ok === true, boss);
    const b = await spawnAs(issuedCallerOf("boss"), "reader");
    check("a spawner holding the admin set is exempt", b.ok === true, b);
    const sub = await spawnAs(issuedCallerOf("boss"), "spawner");
    check("control: the admin spawner seats a spawn holder without admin", sub.ok === true, sub);
    // A refused control carries its refusal forward, so the suite still reaches its marker.
    const subName = (sub.data as { name?: string } | undefined)?.name;
    const w = sub.ok && subName ? await spawnAs(issuedCallerOf(subName), "reader") : sub;
    check("that helper is bounded: the admin exemption is not inherited", refused(w, /allowSubscribe general/), w);
  }
} finally {
  await stopBroker();
  rmSync(workspaceRoot, { recursive: true, force: true });
}

console.log(`\nSPAWN-GRANT-BOUND SMOKE ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
