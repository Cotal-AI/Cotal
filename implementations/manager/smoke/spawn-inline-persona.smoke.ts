/**
 * An inline persona on `spawn` (SPEC 13.7): the helper's definition carried on the spawn instead of
 * read from the catalog. The record is validated like a file, bounded like a file, written to a
 * private snapshot only after the grant, launched from that snapshot, and removed with the seat.
 * `save: true` also writes a create-only catalog copy of the grant that was checked.
 *
 * Broker-backed on a STATIC mesh, as `spawn-grant-bound` is: the spawners are real managed seats
 * whose issued evidence the real issuer recorded, and each cell passes the spawner's issued caller
 * to `startAgent` the way the served door does. The runtime and the endpoint are fakes, so no seat
 * process starts; a fake seat's exit is fired by hand, which drives the real exit watcher. An open
 * mesh manager covers the paths a static mesh does not take, the public preservation cut and resume
 * included, and a user-auth manager runs the real auth provider and ledger, whose refusal comes
 * before any broker work. Run with: pnpm smoke:spawn-inline-persona
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Manager, type FreeSlotCause, type ManagerResumeAgent, type ManagerResumeInventory } from "../src/manager.js";
import { inlinePersonaDir, inlineSnapshotPath, launchAgentToStartOpts, materializePersona } from "../src/launch.js";
import { readSeatRecord } from "../src/resume.js";
import type { SeatLaunch } from "../src/seat-launch.js";
import {
  createSpaceAuth,
  credsClaims,
  eventChannel,
  loadAgentFile,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  principalKey,
  refusesFilePermission,
  registry,
  runDriverCaller,
  setupSpaceStreams,
  DEV_OWNER,
  epRequestSubject,
  standaloneConnectOpts,
  type AgentDef,
  type AgentHandle,
  type Connector,
  type LaunchOpts,
  type ControlReply,
  type EpCaller,
  type RunAdmission,
  type IssuedCaller,
  type LaunchSpec,
} from "@cotal-ai/core";
import {
  acquireMaintenanceLock, agentLifecycleSecretFilePaths, beginMaintenanceCut, DEFAULT_AGENT, LEGACY_DEFAULT_AGENT, LEGACY_STARTER_DEFAULT_AGENT, LEGACY_WILDCARD_DEFAULT_AGENT, migrateDefaultPersonaFile,
  recordPreservationManagerCommit, releaseMaintenanceLock, seatCheckpointDir, stackJournalPath, userAuthStateDir, workspaceSecretStore, writeMaintenanceResumeDocument,
} from "@cotal-ai/workspace";
import { captureSeatCheckpoints } from "../../cli/src/commands/down-preserve.js";
import { admitAndRestoreSeatCheckpoints } from "../../cli/src/lib/seat-resume.js";
import { configFromEnv, MeshAgent } from "@cotal-ai/connector-core";
import { connect } from "@nats-io/transport-node";
import { bootBroker } from "./_boot-broker.js";
import { credAcl } from "./_cred-acl.js";
import { requestDeliveryAdminZeroMemberships } from "./_fake-delivery-admin.js";

let pass = 0;
let fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}${extra !== undefined ? ` — ${JSON.stringify(extra)}` : ""}`); }
};
const until = async (cond: () => boolean, ms = 30_000) => {
  for (let i = 0; i < ms / 50 && !cond(); i++) await new Promise((r) => setTimeout(r, 50));
  return cond();
};

const space = `inline-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const { servers: SERVERS, stop: stopBroker } = await bootBroker(auth);

const scratch = mkdtempSync(join(tmpdir(), "cotal-inline-persona-"));
const workspaceRoot = join(scratch, "static");
const agentsDir = join(workspaceRoot, ".cotal", "agents");
mkdirSync(agentsDir, { recursive: true });
const persona = (file: string, body: string) => writeFileSync(join(agentsDir, `${file}.md`), `---\nname: ${file}\n${body}---\nbody\n`);
// The spawner: reads review and ops, posts review, may spawn, and hands on the scribe role. A
// narrower one reads and posts review.
persona("lead", "allowSubscribe: [review, ops]\nallowPublish: [review]\ncapabilities: [spawn, \"role:scribe\"]\n");
persona("narrow", "allowSubscribe: [review]\nallowPublish: [review]\ncapabilities: [spawn]\n");
// An operator's first endpoint grant: the composition root spawns it, so the bound does not apply.
// It holds two of com.example.orders' commands and may hand them on.
const ORDERS = "endpoints:\n  - endpoint: com.example.orders\n    commands: [list, create]\n";
persona("ep_lead", `allowSubscribe: [review]\nallowPublish: [review]\ncapabilities: [spawn]\n${ORDERS}`);
persona("ep_ok", "subscribe: []\nendpoints:\n  - endpoint: com.example.orders\n    commands: [list]\n");
persona("ep_wide", "subscribe: []\nendpoints:\n  - endpoint: com.example.orders\n    commands: [refund]\n");
persona("ep_ref", "subscribe: []\nendpoints:\n  - endpoint: manager\n    commands: [spawn]\n");

/** A fake seat whose exit the cell fires: the real exit watcher subscribes through `attach`. */
type FakeSeat = AgentHandle & { exit: () => void };
const fakeSeat = (name: string, kind: string): FakeSeat => {
  let exited = false;
  const listeners: Array<() => void> = [];
  const session = { cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: (cb: () => void) => { listeners.push(cb); return () => {}; }, write: () => {}, resize: () => {} };
  return {
    name, kind, status: () => (exited ? "exited" : "running"), stop: () => { exited = true; }, interrupt: () => {}, attach: () => session, waitForExit: async () => {}, waitForWorkExit: async () => {},
    exit: () => { exited = true; for (const l of listeners.splice(0)) l(); },
  } as unknown as FakeSeat;
};

type Seat = { id: string; name: string; lifecycleUid: string; issued?: { generation: string }; launch: { source: { kind: string; ref: string; configPath: string; configSha256: string } }; suppressCleanup?: boolean };
type Internals = {
  managerInstanceId: string;
  agents: Map<string, Seat>;
  driveStaticRetirement: (a: unknown, surfaceFailure?: boolean) => Promise<void>;
  inventoryReferenceError: (entry: ManagerResumeAgent) => string | undefined;
  resumeEntryOf: (a: Seat) => ManagerResumeAgent;
  spawnPersona: (opts: Record<string, unknown>, spawner: string | undefined, caller: EpCaller | undefined) => Promise<{ error?: string }>;
  opDefinePersona: (args: Record<string, unknown>, caller: string, admin: boolean, authenticated?: EpCaller) => Promise<ControlReply>;
  opRemovePersona: (args: Record<string, unknown>, caller: string, admin: boolean) => ControlReply;
  retirement: {
    retiring: Map<string, { lastError?: string }>;
    deprovision: (a: unknown) => Promise<void>;
    deprovisioningFlight: Map<string, Promise<void>>;
  };
  namesCapacity: {
    freeSlot: (a: unknown, floor: boolean, cause: FreeSlotCause) => void;
  };
};

/** A manager over a fake endpoint and runtime. `spawned` counts launches per seat name; a name in
 *  `failLaunch` throws at launch, after the grant and the snapshot, and `beforeLaunch` runs first. */
function managerAt(root: string, opts: { auth?: boolean }) {
  const mgr = new Manager({ space, servers: SERVERS, runtime: "pty", workspaceRoot: root, preserveStopTimeoutMs: 2_000 });
  if (opts.auth) (mgr as unknown as { auth: unknown }).auth = auth;
  const M = mgr as unknown as Internals;
  M.managerInstanceId = mintLifecycleUid();
  const seats = new Map<string, FakeSeat>();
  const spawned = new Map<string, number>();
  const failLaunch = new Set<string>();
  const beforeLaunch = new Map<string, () => void>();
  (mgr as unknown as { runtime: unknown }).runtime = {
    kind: "pty",
    supportsWorkClosure: true, // Inert unit runtime; it launches no process or tool.
    spawn: (name: string, _spec: LaunchSpec) => {
      spawned.set(name, (spawned.get(name) ?? 0) + 1);
      beforeLaunch.get(name)?.();
      if (failLaunch.has(name)) throw new Error(`smoke: launch of ${name} refused`);
      const seat = fakeSeat(name, "pty");
      seats.set(name, seat);
      return seat;
    },
  };
  (mgr as unknown as { staticLifecycleEvict?: (principal: string) => Promise<unknown> }).staticLifecycleEvict = async (principal) =>
    ({ principal, kicked: 1, remaining: 0, scanComplete: true, verifiedGone: true });
  (mgr as unknown as { ep: Record<string, unknown> }).ep = {
    ref: () => ({ id: "smoke-mgr" }),
    on: () => {},
    off: () => {},
    waitForPresenceSnapshot: async () => {},
    chatFrontier: async () => 0,
    requestDeliveryAdmin: requestDeliveryAdminZeroMemberships,
    // A user-mode seat's id is already its principal; a static one is the nkey under the dev owner.
    getRoster: () => [...M.agents.values()].map((a) => ({ card: { id: a.id.includes(".") ? a.id : principalKey(DEV_OWNER, a.id).key, name: a.name }, status: "idle", lifecycleUid: a.lifecycleUid, ts: 1 })),
  };
  return { mgr, M, seats, spawned, failLaunch, beforeLaunch };
}

/** The launch options each seat was built with, by seat name: what the connector forwards to the session. */
const launched = new Map<string, LaunchOpts>();
const con: Connector = { kind: "connector", name: "smoke-inline", requires: ["node"], eventChannel, readinessTimeoutMs: 2_000, buildLaunch: (o: LaunchOpts) => { launched.set(o.name, o); return { command: "true", args: [], env: {} }; } };
registry.register(con);

const S = managerAt(workspaceRoot, { auth: true });
const spawnAs = (caller: EpCaller | undefined, name: string, extra: Record<string, unknown> = {}, hooks?: Record<string, unknown>): Promise<ControlReply> =>
  S.mgr.startAgent({ name, agent: "smoke-inline", events: false, ...extra }, caller ? principalKey(caller.owner, caller.actor).key : undefined, hooks, caller);
const okData = (r: ControlReply) => (r.ok ? (r.data as { name: string; lifecycleUid: string }) : undefined);
const minted = (r: ControlReply) => {
  const d = okData(r);
  return d ? credAcl(agentLifecycleSecretFilePaths(workspaceRoot, space, d.name, d.lifecycleUid).creds) : undefined;
};
const reads = (acl: { sub: string[] } | undefined, ch: string) => acl !== undefined && acl.sub.some((s) => s.endsWith(`.${ch}`));
const posts = (acl: { pub: string[] } | undefined, ch: string) => acl !== undefined && acl.pub.some((s) => s.endsWith(`.${ch}`));
const refused = (r: ControlReply, part: RegExp) => r.ok === false && part.test(r.error ?? "");
const seatOf = (M: Internals, name: string) => [...M.agents.values()].find((x) => x.name === name);
const issuedCallerOf = (name: string): IssuedCaller => {
  const a = seatOf(S.M, name)!;
  return { owner: DEV_OWNER, actor: a.id, uid: a.lifecycleUid, generation: a.issued!.generation } as IssuedCaller;
};
const snapshots = (root: string) => (existsSync(inlinePersonaDir(root)) ? readdirSync(inlinePersonaDir(root)).sort() : []);
const catalog = (name: string) => join(agentsDir, `${name}.md`);
const retire = async (M: Internals, seats: Map<string, FakeSeat>, name: string) => {
  seats.get(name)!.exit();
  await until(() => seatOf(M, name) === undefined && !M.retirement.retiring.has(name));
};
/** Exit a seat and wait for its teardown to settle, however it ends. */
const exitAndSettle = async (M: Internals, seats: Map<string, FakeSeat>, name: string) => {
  seats.get(name)!.exit();
  await until(() => seatOf(M, name) === undefined);
  await Promise.allSettled([...M.retirement.deprovisioningFlight.values()]);
};
/** What `console.error` printed while `run` ran: a teardown reports there. */
const errorsDuring = async <T>(run: () => Promise<T>): Promise<{ value: T; lines: string[] }> => {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); original(...args); };
  try {
    return { value: await run(), lines };
  } finally {
    console.error = original;
  }
};
/** Give a fake-endpoint manager what a public stop calls. */
const stoppable = (mgr: Manager) => {
  Object.assign((mgr as unknown as { ep: Record<string, unknown> }).ep, { releaseManagerLease: async () => {}, releaseDaemonRenewalLease: async () => {}, stop: async () => {} });
  (mgr as unknown as { attach: unknown }).attach = { stop: async () => {} };
};
/** Swap the inline directory for a link to `target`. The returned function puts the real one back. */
const linkedInlineDir = (root: string, target: string) => {
  const dir = inlinePersonaDir(root);
  renameSync(dir, `${dir}.real`);
  symlinkSync(target, dir);
  return () => { rmSync(dir); renameSync(`${dir}.real`, dir); };
};

async function checkInlineTags(lead: EpCaller) {
  const before = snapshots(workspaceRoot);
  const maximum = ["area:billing", "area:reviews", ...Array.from({ length: 30 }, (_, index) => `tag${index}`)];
  const name = "tagged_helper";
  const launch = (tags: string[]) => spawnAs(lead, name, {
    persona: { prompt: "Check the change.", subscribe: [], allowPublish: [], tags, save: true },
  });
  const refusedTags = [];
  for (const tags of [[...maximum, "over"], ["Capital"], [""], ["a:b:c"], ["code", "code"]]) {
    const reply = await launch(tags);
    refusedTags.push({ tags, reply, unchanged: !seatOf(S.M, name) && !existsSync(catalog(name)) &&
      JSON.stringify(snapshots(workspaceRoot)) === JSON.stringify(before) && !S.spawned.has(name) });
  }
  const accepted = await launch(maximum);
  check("invalid inline tags refuse before any launch or file write; the same spawn accepts 32 distinct tags",
    accepted.ok && refusedTags.every(({ reply, unchanged }) => !reply.ok && reply.code === "bad-request" && /tags/.test(reply.error ?? "") && unchanged),
    { accepted, refusedTags });
  const options = launched.get(name);
  const seat = seatOf(S.M, name);
  const snapshot = seat === undefined ? undefined : inlineSnapshotPath(workspaceRoot, seat.lifecycleUid);
  const onCard = options?.configPath === undefined ? undefined :
    new MeshAgent(configFromEnv({ COTAL_AGENT_FILE: options.configPath, COTAL_SPACE: space })).ep.card.tags;
  const expected = JSON.stringify(maximum);
  check("inline tags reach the private snapshot, the saved persona and the connector card built from the launch file",
    accepted.ok && !!snapshot && options?.configPath === snapshot && JSON.stringify(loadAgentFile(snapshot).tags) === expected &&
    JSON.stringify(loadAgentFile(catalog(name)).tags) === expected && JSON.stringify(onCard) === expected, { snapshot, onCard });
  if (seat) await retire(S.M, S.seats, name);
}

async function checkTagsDoNotGrant(lead: EpCaller) {
  const name = "tags_are_content";
  const permissions = async (tags?: string[], capabilities?: string[]) => {
    const reply = await spawnAs(lead, name, { persona: { prompt: "Same helper.", subscribe: [], allowPublish: [], tags, capabilities } });
    const seat = okData(reply);
    if (!seat) throw new Error(reply.error ?? "fixture: helper did not start");
    const path = agentLifecycleSecretFilePaths(workspaceRoot, space, seat.name, seat.lifecycleUid).creds;
    const nats = credsClaims(readFileSync(path, "utf8")).nats;
    if (!nats) throw new Error("fixture: helper has no JWT claims");
    const held = seatOf(S.M, name);
    const natsPrincipal = held?.id;
    const generation = held?.issued?.generation;
    const acceptedToken = launched.get(name)?.acceptedToken;
    if (!natsPrincipal || !generation || !acceptedToken) throw new Error("fixture: missing issued identity");
    // Repeated starts pin their own actor and lifecycle in their permissions.
    const normalize = (rows: string[] | undefined) => rows?.map(row => row.replaceAll(natsPrincipal, "<actor>")
      .replaceAll(seat.lifecycleUid, "<lifecycle>").replaceAll(generation, "<generation>").replaceAll(acceptedToken, "<accepted>")).sort();
    const result = { pub: normalize(nats.pub?.allow), sub: normalize(nats.sub?.allow),
      deniedPub: normalize(nats.pub?.deny), deniedSub: normalize(nats.sub?.deny) };
    await retire(S.M, S.seats, name);
    return result;
  };
  const plain = await permissions();
  const labelled = await permissions(["spawn", "admin", "role:manager"]);
  const spawn = await permissions(undefined, ["spawn"]);
  check("persona tags give no permission; the actual spawn capability adds a spawn request grant",
    JSON.stringify(labelled) === JSON.stringify(plain) && !plain.pub?.some(row => row.includes(".manager.spawn.")) &&
    !!spawn.pub?.some(row => row.includes(".manager.spawn.")), { plain, labelled, spawn });
}

try {
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  check("control: the composition root spawns the spawners", (await spawnAs(undefined, "lead")).ok && (await spawnAs(undefined, "narrow")).ok);
  const lead = issuedCallerOf("lead");
  const narrow = issuedCallerOf("narrow");
  await checkInlineTags(lead);
  await checkTagsDoNotGrant(lead);

  console.log("the record");
  {
    const before = snapshots(workspaceRoot);
    const shape = async (p: unknown, extra: Record<string, unknown> = {}) => spawnAs(undefined, "shape", { persona: p, ...extra });
    check("a persona that is not an object is refused", refused(await shape("be helpful"), /persona: expected an object/));
    check("an unknown key in the persona is refused by name", refused(await shape({ prompt: "x", owner: "someone" }), /persona: unknown key owner/));
    for (const value of [123, "artifacts"]) {
      const r = await shape({ prompt: "x", callerCapabilities: value });
      check(`so is the spawner's report in a persona, also as ${JSON.stringify(value)}`, refused(r, /persona: unknown key callerCapabilities/) && r.code === "bad-request", r);
      for (const list of ["subscribe", "allowSubscribe", "allowPublish", "capabilities"]) check(`a persona's ${list} that is ${JSON.stringify(value)} is refused by name`, refused(await shape({ prompt: "x", [list]: value }), new RegExp(list)));
    }
    check("a persona without a prompt is refused", refused(await shape({ role: "r" }), /persona\.prompt: required/));
    check("a blank prompt is refused", refused(await shape({ prompt: "   " }), /persona\.prompt: expected a non-blank string/));
    check("a channel list item that is not a string is refused", refused(await shape({ prompt: "x", allowSubscribe: ["review", 7] }), /persona\.allowSubscribe: expected an array of strings/));
    check("a save that is not a boolean is refused", refused(await shape({ prompt: "x", save: "yes" }), /persona\.save: expected a boolean/));
    check("a read set outside the persona's read ACL is refused as a file load refuses it", refused(await shape({ prompt: "x", subscribe: ["ops"], allowSubscribe: ["review"] }), /persona: .*ops/));
    check("a persona with config is refused", refused(await shape({ prompt: "x" }, { config: join(agentsDir, "lead.md") }), /takes no config, identity or manifest launch/));
    check("a persona with identity is refused", refused(await shape({ prompt: "x" }, { identity: "other" }), /takes no config, identity or manifest launch/));
    check("and none of them wrote a snapshot or allocated a seat", JSON.stringify(snapshots(workspaceRoot)) === JSON.stringify(before) && seatOf(S.M, "shape") === undefined, snapshots(workspaceRoot));
  }

  console.log("the snapshot");
  let helperUid = "";
  {
    const r = await spawnAs(undefined, "helper", { persona: { prompt: "You review diffs.", role: "reviewer", model: "m1", description: "a reviewer", allowSubscribe: ["review"] } });
    const d = okData(r);
    check("an inline persona spawns", d?.name === "helper", r);
    helperUid = d?.lifecycleUid ?? "";
    const path = inlineSnapshotPath(workspaceRoot, helperUid);
    const seat = seatOf(S.M, "helper");
    check("its seat launches from its lifecycle's snapshot", seat?.launch.source.kind === "inline" && seat.launch.source.configPath === path && seat.launch.source.ref === "helper", seat?.launch.source);
    check("the snapshot is a private file in a private directory", existsSync(path) && (statSync(path).mode & 0o777) === 0o600 && (statSync(inlinePersonaDir(workspaceRoot)).mode & 0o777) === 0o700);
    const def = loadAgentFile(path);
    check("it reads back as the record's persona", def.name === "helper" && def.role === "reviewer" && def.model === "m1" && def.description === "a reviewer" && (def.persona ?? "").includes("You review diffs."), def);
    check("and carries no access field", def.allowSubscribe === undefined && def.allowPublish === undefined && def.subscribe === undefined && def.capabilities === undefined, def);
    check("the grant comes from the record", reads(minted(r), "review") && !posts(minted(r), "review"), minted(r));
  }
  {
    const r = await spawnAs(undefined, "helper", { persona: { prompt: "a second one" } });
    const d = okData(r);
    check("a live name takes a number, as a persona identity does", d?.name === "helper_2", r);
    check("and its snapshot names the seat it was written for", d !== undefined && loadAgentFile(inlineSnapshotPath(workspaceRoot, d.lifecycleUid)).name === "helper_2");
  }
  {
    const r = await spawnAs(undefined, "smuggler", { persona: { prompt: "---\ncapabilities: [admin]\nallowSubscribe: [general]\n---\nreal body", allowSubscribe: ["review"] } });
    const d = okData(r);
    const def = d ? loadAgentFile(inlineSnapshotPath(workspaceRoot, d.lifecycleUid)) : undefined;
    check("a body that starts with --- stays body in the snapshot", def !== undefined && def.capabilities === undefined && def.allowSubscribe === undefined && (def.persona ?? "").includes("capabilities: [admin]"), def);
    check("and grants nothing it names", reads(minted(r), "review") && !reads(minted(r), "general") && !(minted(r)?.pub ?? []).some((s) => s.includes("admin")), minted(r));
  }
  {
    // Strings a frontmatter reader takes for an alias, a null or a number, or that a one-line
    // writer folds: each must read back from the snapshot as the record gave it.
    const strings = [
      { description: "*missing", model: "null" },
      { description: "line one\nline two: \"quoted\"", model: "1.20" },
    ];
    for (const [i, fields] of strings.entries()) {
      const d = okData(await spawnAs(undefined, `literal${i}`, { persona: { prompt: "x", ...fields } }));
      let def: AgentDef | undefined;
      let error = "";
      try {
        def = d ? loadAgentFile(inlineSnapshotPath(workspaceRoot, d.lifecycleUid)) : undefined;
      } catch (e) {
        error = String(e);
      }
      check(`the snapshot reads back ${JSON.stringify(fields)} as the record gave it`, def?.description === fields.description && def?.model === fields.model, error || def);
    }
  }
  {
    const r = await spawnAs(undefined, "overridden", { role: "launched", model: "m-launched", persona: { prompt: "x", role: "authored", model: "m-authored" } });
    const d = okData(r);
    const def = d ? loadAgentFile(inlineSnapshotPath(workspaceRoot, d.lifecycleUid)) : undefined;
    check("control: the spawn's role wins over the record's", (r.ok ? (r.data as { role?: string }).role : undefined) === "launched", r);
    check("the snapshot carries the role and model the seat launched with", def?.role === "launched" && def.model === "m-launched", def);
  }

  console.log("omission and [] (bounded spawner)");
  const callerAcl = { allowSubscribe: ["review", "ops"], allowPublish: ["review"] };
  {
    const r = await spawnAs(lead, "defaulted", { persona: { prompt: "x" }, callerAcl });
    check("a record that names no channel takes the spawner's clamped default", reads(minted(r), "review") && reads(minted(r), "ops") && posts(minted(r), "review"), minted(r));
  }
  {
    const r = await spawnAs(lead, "declined", { persona: { prompt: "x", allowSubscribe: [] }, callerAcl });
    const acl = minted(r);
    check("a record that names [] takes no default", acl !== undefined && acl.sub.length === 0 && acl.pub.length === 0, acl);
  }

  console.log("the bound reads the record");
  {
    const before = snapshots(workspaceRoot);
    check("an inline channel the spawner cannot read is refused by name", refused(await spawnAs(lead, "wide", { persona: { prompt: "x", allowSubscribe: ["general"] } }), /more than the spawner holds: allowSubscribe general/));
    check("an inline capability the spawner does not hold is refused by name", refused(await spawnAs(lead, "boss", { persona: { prompt: "x", capabilities: ["admin"] } }), /capabilities admin/));
    const unissued = { owner: DEV_OWNER, actor: newIdentity().id, uid: "u-unissued" } as EpCaller;
    check("a spawner with no evidence hands the record nothing", refused(await spawnAs(unissued, "orphaned", { persona: { prompt: "x", allowSubscribe: ["review"] } }), /holds no issued evidence/));
    check("and a refused record writes no snapshot", JSON.stringify(snapshots(workspaceRoot)) === JSON.stringify(before), snapshots(workspaceRoot));
    const define = S.M.opDefinePersona({ name: "orphan_def", persona: "x", capabilities: ["spawn"] }, principalKey(DEV_OWNER, unissued.actor).key, false, unissued);
    check("a definer with no evidence puts no capability into a persona", refused(await define, /definer holds no issued evidence.*capabilities spawn/) && !existsSync(catalog("orphan_def")));
    // The record is admitted as the caller passed it. startAgent reaches its ownership seam before
    // its first await, so a write to the caller's record after the call returns, while the spawn is
    // still in flight, must change nothing: not the bound, not the mint.
    const held = { prompt: "x", allowSubscribe: ["review"], allowPublish: ["review"] };
    const pending = spawnAs(lead, "held_input", { persona: held });
    held.allowPublish[0] = "ops";
    held.allowSubscribe.push("general");
    const heldReply = await pending;
    const heldAcl = minted(heldReply);
    check("a caller's write to its inline record after the call changes neither the bound nor the mint",
      heldReply.ok && posts(heldAcl, "review") && !posts(heldAcl, "ops") && !reads(heldAcl, "general"), heldReply.ok ? heldAcl : heldReply.error);
  }

  console.log("endpoints (SPEC 13.15)");
  {
    // Every publish row a seat's credential carries (credAcl keeps only the chat rows).
    const mintedPub = (r: ControlReply): string[] | undefined => {
      const d = okData(r);
      if (!d) return undefined;
      const jwt = readFileSync(agentLifecycleSecretFilePaths(workspaceRoot, space, d.name, d.lifecycleUid).creds, "utf8").split("\n").find((l) => l && !l.startsWith("-") && l.split(".").length === 3)!;
      return (JSON.parse(Buffer.from(jwt.split(".")[1], "base64url").toString("utf8")).nats?.pub?.allow ?? []) as string[];
    };
    // A minted row for `command` on com.example.orders' class rail, under the seat's own caller.
    const hasCommand = (pub: string[] | undefined, command: string) => pub !== undefined && pub.some((r) => r.includes(`.one.com_example_orders.${command}.`));
    const root = await spawnAs(undefined, "ep_lead");
    const rootAcl = mintedPub(root);
    check("an operator persona's endpoints are minted for the seat it starts",
      root.ok && hasCommand(rootAcl, "list") && hasCommand(rootAcl, "create") && !hasCommand(rootAcl, "refund"), root.ok ? rootAcl?.filter((r) => r.includes("orders")) : root.error);
    const epLead = issuedCallerOf("ep_lead");
    // The caller's own endpoints input, changed while the spawn is in flight: the entry's commands
    // (to one the spawner holds and one it does not), a second entry, and the list on the record.
    // Every consumer reads the list as it was passed: the bound, the mint, the managed launch, the
    // saved copy and the session's launch options.
    const heldEp = { prompt: "x", subscribe: [] as string[], endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }], save: true };
    const heldEntry = heldEp.endpoints[0]!;
    const pendingEp = spawnAs(epLead, "ep_held", { persona: heldEp });
    heldEntry.commands[0] = "create";
    heldEntry.commands.push("refund");
    heldEp.endpoints.push({ endpoint: "com.example.billing", commands: ["quote"] });
    (heldEp as { endpoints: unknown }).endpoints = [{ endpoint: "com.example.orders", commands: ["refund"] }];
    const heldEpReply = await pendingEp;
    const heldEpAcl = mintedPub(heldEpReply);
    const passed = JSON.stringify([{ endpoint: "com.example.orders", commands: ["list"] }]);
    check("a caller's change to its endpoints input in flight changes neither the bound nor the mint",
      heldEpReply.ok && hasCommand(heldEpAcl, "list") && !hasCommand(heldEpAcl, "create") && !hasCommand(heldEpAcl, "refund") && !(heldEpAcl ?? []).some((r) => r.includes("com_example_billing")),
      heldEpReply.ok ? heldEpAcl?.filter((r) => r.includes("com_example")) : heldEpReply.error);
    const heldSeat = seatOf(S.M, "ep_held") as unknown as { launch: { endpoints?: unknown } } | undefined;
    check("nor the managed launch record", JSON.stringify(heldSeat?.launch.endpoints) === passed, heldSeat?.launch.endpoints);
    check("nor the saved copy", JSON.stringify(loadAgentFile(join(workspaceRoot, ".cotal", "agents", "ep_held.md")).endpoints) === passed);
    check("nor the session's launch options", JSON.stringify(launched.get("ep_held")?.endpoints) === passed, launched.get("ep_held")?.endpoints);
    const inlineOne = await spawnAs(epLead, "ep_inline", { persona: { prompt: "x", subscribe: [], endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] } });
    const inlineAcl = mintedPub(inlineOne);
    check("a seat hands one held command on through an inline persona, and only that one",
      inlineOne.ok && hasCommand(inlineAcl, "list") && !hasCommand(inlineAcl, "create"), inlineOne.ok ? inlineAcl?.filter((r) => r.includes("orders")) : inlineOne.error);
    check("and the session is handed the same list it was minted",
      JSON.stringify(launched.get("ep_inline")?.endpoints) === JSON.stringify([{ endpoint: "com.example.orders", commands: ["list"] }]), launched.get("ep_inline")?.endpoints);
    const noEp = await spawnAs(epLead, "ep_none_named", { persona: { prompt: "x", subscribe: [] } });
    check("a persona that names no endpoint commands hands the session an empty list, so it never reads the file for them",
      noEp.ok && JSON.stringify(launched.get("ep_none_named")?.endpoints) === "[]", noEp.ok ? launched.get("ep_none_named")?.endpoints : noEp.error);
    // The broker enforces what the mint granted. On the helper's own credential a request on
    // com.example.orders' `create`, which it was not handed, draws a permission violation, and one on
    // `list` does not. The broker answers publishes in order, so once the later `create` violation has
    // arrived, a `list` violation would already be there.
    {
      const seat = seatOf(S.M, "ep_inline")!;
      const helper = { owner: DEV_OWNER, actor: seat.id, uid: seat.lifecycleUid, generation: seat.issued!.generation };
      const helperCreds = readFileSync(agentLifecycleSecretFilePaths(workspaceRoot, space, seat.name, seat.lifecycleUid).creds, "utf8");
      const hnc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds: helperCreds, tls: false }), maxReconnectAttempts: 0 });
      const errors: string[] = [];
      void (async () => { for await (const st of hnc.status()) if (st.type === "error") errors.push(String((st as { error?: unknown }).error)); })();
      const rail = (command: string) => epRequestSubject(space, { route: { mode: "one" }, endpoint: "com.example.orders", command, caller: helper, nonce: `n${randomUUID().replace(/-/g, "").slice(0, 23)}` });
      const list = rail("list"), create = rail("create");
      hnc.publish(list, new TextEncoder().encode("{}"));
      hnc.publish(create, new TextEncoder().encode("{}"));
      await hnc.flush().catch(() => undefined);
      await until(() => errors.some((e) => e.includes(create)), 5_000);
      check("the broker refuses the helper's request on a command it was not handed", errors.some((e) => /permission/i.test(e) && e.includes(create)), errors);
      check("and lets its request on the command it was handed through", errors.some((e) => e.includes(create)) && !errors.some((e) => e.includes(list)), errors);
      await hnc.close();
    }
    check("a command the spawner does not hold is refused by name",
      refused(await spawnAs(epLead, "ep_refund", { persona: { prompt: "x", subscribe: [], endpoints: [{ endpoint: "com.example.orders", commands: ["list", "refund"] }] } }), /more than the spawner holds: endpoints com\.example\.orders refund\./));
    const byName = await spawnAs(epLead, "ep_ok");
    check("a catalog persona naming a held command spawns with it", byName.ok && hasCommand(mintedPub(byName), "list"), byName.ok ? undefined : byName.error);
    check("a catalog persona naming a command the spawner lacks is refused by name", refused(await spawnAs(epLead, "ep_wide"), /endpoints com\.example\.orders refund/));
    check("a spawner holding no endpoint rows hands on none", refused(await spawnAs(lead, "ep_none", { persona: { prompt: "x", subscribe: [], endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] } }), /endpoints com\.example\.orders list/));
    const refSpawn = await spawnAs(undefined, "ep_ref");
    // File and inline persona refusals preserve the validation rule without launching a seat.
    check("a persona file naming a reference endpoint is refused even for an operator instrument, and starts no seat",
      refused(refSpawn, /a single-label endpoint/) && seatOf(S.M, "ep_ref") === undefined, refSpawn);
    check("so is a reserved command on an inline record", refused(await spawnAs(epLead, "ep_desc", { persona: { prompt: "x", subscribe: [], endpoints: [{ endpoint: "com.example.orders", commands: ["describe"] }] } }), /reserved command "describe"/));
    // The record, the resume entry and a renewal keep the same commands, so the renewed ceiling still
    // equals the evidence the spawn recorded.
    const seat = seatOf(S.M, "ep_inline") as unknown as { launch: { endpoints?: unknown } } | undefined;
    const want = JSON.stringify([{ endpoint: "com.example.orders", commands: ["list"] }]);
    check("the managed row records the minted endpoints", JSON.stringify(seat?.launch.endpoints) === want, seat?.launch.endpoints);
    const entry = S.M.resumeEntryOf(seatOf(S.M, "ep_inline")!) as unknown as { launch: { endpoints?: unknown } };
    check("the resume entry carries them", JSON.stringify(entry.launch.endpoints) === want, entry.launch.endpoints);
    let renewed = "";
    try { await (S.M as unknown as { renewManagedStaticCred: (a: unknown) => Promise<void> }).renewManagedStaticCred(seatOf(S.M, "ep_inline")); renewed = "ok"; } catch (e) { renewed = (e as Error).message; }
    check("a renewal re-mints the same rows, which the evidence store confirms", renewed === "ok" && hasCommand(mintedPub(inlineOne), "list"), renewed);
    const savedEp = await spawnAs(epLead, "ep_saved", { persona: { prompt: "x", subscribe: [], endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }], save: true } });
    check("a saved copy keeps the endpoints that were checked", savedEp.ok && JSON.stringify(loadAgentFile(catalog("ep_saved")).endpoints) === want, savedEp.ok ? loadAgentFile(catalog("ep_saved")).endpoints : savedEp.error);
    // define-persona bounds the field against the definer, and the spawn bounds it again.
    const definer = principalKey(DEV_OWNER, epLead.actor).key;
    const defOk = await S.M.opDefinePersona({ name: "ep_def", persona: "x", subscribe: [], endpoints: [{ endpoint: "com.example.orders", commands: ["create"] }] }, definer, false, epLead);
    check("a definer puts a command it holds into a persona", defOk.ok && JSON.stringify(loadAgentFile(catalog("ep_def")).endpoints) === JSON.stringify([{ endpoint: "com.example.orders", commands: ["create"] }]), defOk.ok ? undefined : defOk.error);
    const defWide = await S.M.opDefinePersona({ name: "ep_def_wide", persona: "x", subscribe: [], endpoints: [{ endpoint: "com.example.orders", commands: ["refund"] }] }, definer, false, epLead);
    check("a definer cannot put in a command it lacks, and nothing is written", refused(defWide, /define-persona: this persona grants more than the definer holds: endpoints com\.example\.orders refund/) && !existsSync(catalog("ep_def_wide")), defWide.ok ? undefined : defWide.error);
    check("a spawner without the command is refused when it spawns that persona", refused(await spawnAs(lead, "ep_def"), /endpoints com\.example\.orders create/));
  }

  console.log("save");
  {
    const r = await spawnAs(lead, "scribe", { persona: { prompt: "You take notes.", role: "scribe", save: true }, callerAcl });
    check("a saved inline persona spawns", r.ok, r);
    const seat = seatOf(S.M, "scribe");
    check("and its seat still runs from its snapshot", seat?.launch.source.kind === "inline", seat?.launch.source);
    const path = catalog("scribe");
    const def = existsSync(path) ? loadAgentFile(path) : undefined;
    check("the catalog copy is private and named as requested", def?.name === "scribe" && (statSync(path).mode & 0o777) === 0o600, def);
    check("it keeps the grant that was checked, every channel field named", JSON.stringify(def?.subscribe) === "[]" && JSON.stringify(def?.allowSubscribe) === JSON.stringify(["review", "ops"]) && JSON.stringify(def?.allowPublish) === JSON.stringify(["review"]), def);
    check("it records the spawner as its owner", def?.owner === principalKey(DEV_OWNER, lead.actor).key, def?.owner);
    check("and the body and role", def?.role === "scribe" && (def?.persona ?? "").includes("You take notes."), def);
  }
  {
    const r = await spawnAs(narrow, "scribe", { callerAcl: { allowSubscribe: ["review"], allowPublish: ["review"] } });
    check("a later narrower spawner is refused the channels the saved copy names", refused(r, /more than the spawner holds: allowSubscribe ops/), r);
    const again = await spawnAs(lead, "scribe");
    check("and the saved copy spawns by name for a spawner that holds it", reads(minted(again), "review") && reads(minted(again), "ops"), minted(again));
  }
  {
    const r = await spawnAs(lead, "hush", { persona: { prompt: "x", allowSubscribe: [], allowPublish: [], save: true }, callerAcl });
    const def = r.ok ? loadAgentFile(catalog("hush")) : undefined;
    check("a saved [] stays [] in the catalog copy", JSON.stringify(def?.allowSubscribe) === "[]" && JSON.stringify(def?.allowPublish) === "[]" && JSON.stringify(def?.subscribe) === "[]", def);
    const later = minted(await spawnAs(lead, "hush", { callerAcl }));
    check("and a later spawn of it takes no default", later !== undefined && later.sub.length === 0 && later.pub.length === 0, later);
  }
  {
    // The root may name anything, so these two are about what the copy keeps.
    const said = await spawnAs(undefined, "shut", { persona: { prompt: "x", allowSubscribe: ["review"], capabilities: [], save: true } });
    const unsaid = await spawnAs(undefined, "unsaid", { persona: { prompt: "x", allowSubscribe: ["review"], save: true } });
    const copies = { shut: said.ok ? loadAgentFile(catalog("shut")) : undefined, unsaid: unsaid.ok ? loadAgentFile(catalog("unsaid")) : undefined };
    check("a saved capabilities: [] stays [], and a persona that names none is saved without the field",
      JSON.stringify(copies.shut?.capabilities) === "[]" && copies.unsaid !== undefined && copies.unsaid.capabilities === undefined, { said, unsaid, copies });
  }
  {
    const r = await spawnAs(undefined, "herald", { persona: { prompt: "x", allowPublish: ["review"], save: true }, events: true });
    const seat = seatOf(S.M, "herald");
    const own = seat ? eventChannel({ owner: DEV_OWNER, actor: seat.id }) : "";
    const def = r.ok ? loadAgentFile(catalog("herald")) : undefined;
    check("control: the herald's own event row is minted", seat !== undefined && (minted(r)?.pub ?? []).some((s) => s.endsWith(own)), minted(r));
    check("but the catalog copy leaves the helper's own event row out", def !== undefined && JSON.stringify(def.allowPublish) === JSON.stringify(["review"]), def?.allowPublish);
  }
  {
    const bytes = readFileSync(catalog("scribe"), "utf8");
    const before = snapshots(workspaceRoot);
    let effect = false;
    const r = await spawnAs(lead, "scribe", { persona: { prompt: "another", save: true }, callerAcl }, { onEffect: () => { effect = true; } });
    check("a save under a name the catalog holds is refused, naming both exits", refused(r, /already holds a persona named "scribe".*Spawn that persona by name, or pick another name/), r);
    check("before anything starts", !effect && JSON.stringify(snapshots(workspaceRoot)) === JSON.stringify(before));
    check("and the catalog file keeps its bytes", readFileSync(catalog("scribe"), "utf8") === bytes);
  }
  {
    const before = snapshots(workspaceRoot);
    const r = await spawnAs(lead, "overreach", { persona: { prompt: "x", allowSubscribe: ["general"], save: true } });
    check("a save the bound refuses writes no catalog copy and no snapshot", !r.ok && !existsSync(catalog("overreach")) && JSON.stringify(snapshots(workspaceRoot)) === JSON.stringify(before), r);
  }
  {
    // The clash check passed; a copy appears before the create-only write, so the write loses.
    const planted = "---\nname: racer\nsubscribe: []\n---\nplanted\n";
    const before = snapshots(workspaceRoot);
    const r = await spawnAs(lead, "racer", { persona: { prompt: "x", save: true }, callerAcl }, { onAccepted: () => writeFileSync(catalog("racer"), planted) });
    check("a copy that loses the create race fails the spawn", !r.ok && /EEXIST/.test(r.error ?? ""), r);
    check("and leaves the file that won as it was", readFileSync(catalog("racer"), "utf8") === planted);
    check("and removes its snapshot and its seat", JSON.stringify(snapshots(workspaceRoot)) === JSON.stringify(before) && seatOf(S.M, "racer") === undefined, snapshots(workspaceRoot));
  }

  console.log("custody");
  {
    const path = inlineSnapshotPath(workspaceRoot, helperUid);
    const twin = okData(await spawnAs(undefined, "helper", { persona: { prompt: "a third" } }));
    await retire(S.M, S.seats, "helper");
    check("a retired inline seat's snapshot is removed", !existsSync(path));
    check("and another seat's snapshot survives it", twin !== undefined && existsSync(inlineSnapshotPath(workspaceRoot, twin.lifecycleUid)));
    const next = okData(await spawnAs(undefined, "helper", { persona: { prompt: "the successor" } }));
    check("a successor under the retired name writes its own snapshot", next?.name === "helper" && existsSync(inlineSnapshotPath(workspaceRoot, next.lifecycleUid)) && next.lifecycleUid !== helperUid, next);
  }
  {
    // A seat the manager lost track of, retired the way the boot sweep retires a slot: by its row.
    const d = okData(await spawnAs(undefined, "lost", { persona: { prompt: "x" } }));
    const seat = seatOf(S.M, "lost")!;
    S.M.agents.delete("lost");
    await S.M.driveStaticRetirement({ id: seat.id, name: "lost", lifecycleUid: d!.lifecycleUid }, true);
    check("the static retirement terminal removes a snapshot by its lifecycle uid", !existsSync(inlineSnapshotPath(workspaceRoot, d!.lifecycleUid)));
  }
  {
    const d = okData(await spawnAs(undefined, "kept", { persona: { prompt: "x" } }));
    const seat = seatOf(S.M, "kept")!;
    seat.suppressCleanup = true;
    S.M.namesCapacity.freeSlot(seat, false, "process-exit");
    check("a preservation cut keeps the snapshot", existsSync(inlineSnapshotPath(workspaceRoot, d!.lifecycleUid)));
  }
  {
    // A file already at the accepted uid's path is not this spawn's snapshot. The write refuses it,
    // and neither the rollback nor the retirement terminal it drives may delete it.
    const planted = "planted at this path before the spawn wrote\n";
    let path = "";
    let uid = "";
    const r = await spawnAs(undefined, "squatter", { persona: { prompt: "x" } }, {
      onAccepted: (a: { lifecycleUid: string }) => { uid = a.lifecycleUid; path = inlineSnapshotPath(workspaceRoot, uid); writeFileSync(path, planted); },
    });
    check("a snapshot write that finds a file at its path fails the spawn", !r.ok && /EEXIST/.test(r.error ?? ""), r);
    await Promise.allSettled([...S.M.retirement.deprovisioningFlight.values()]);
    check("control: the rollback's retirement ran", uid !== "" && !existsSync(agentLifecycleSecretFilePaths(workspaceRoot, space, "squatter", uid).creds));
    check("and it leaves the file the write refused", existsSync(path) && readFileSync(path, "utf8") === planted);
  }
  {
    // A crash between the refused write and its rollback, observed. The slot row alone then retires
    // the lifecycle, and that retirement cannot tell the planted file from a snapshot its spawn wrote.
    const planted = "planted at this path before the spawn wrote\n";
    let accepted = { uid: "", actor: "" };
    const internals = S.M as unknown as { trackDeprovision: (...args: unknown[]) => void };
    const track = internals.trackDeprovision;
    internals.trackDeprovision = () => {}; // the process died before its rollback's teardown ran
    await spawnAs(undefined, "crashed", { persona: { prompt: "x" } }, {
      onAccepted: (a: { lifecycleUid: string; identity: { id: string } }) => {
        accepted = { uid: a.lifecycleUid, actor: a.identity.id };
        writeFileSync(inlineSnapshotPath(workspaceRoot, a.lifecycleUid), planted);
      },
    });
    internals.trackDeprovision = track;
    const path = inlineSnapshotPath(workspaceRoot, accepted.uid);
    check("control: the refused write left the planted file", existsSync(path) && readFileSync(path, "utf8") === planted);
    await S.M.driveStaticRetirement({ id: accepted.actor, name: "crashed", lifecycleUid: accepted.uid }, true);
    check("a retirement known only by the slot row removes a file planted at the uid's path, a stated limit", !existsSync(path));
  }
  {
    const before = snapshots(workspaceRoot);
    S.failLaunch.add("doomed");
    const r = await spawnAs(undefined, "doomed", { persona: { prompt: "x" } });
    check("a launch that fails after the snapshot removes it", !r.ok && JSON.stringify(snapshots(workspaceRoot)) === JSON.stringify(before) && (S.spawned.get("doomed") ?? 0) === 1, r);
  }
  {
    // A snapshot the rollback cannot remove. The grant's teardown must still run, and the terminal
    // it drives retries the file and reports it.
    const dir = inlinePersonaDir(workspaceRoot);
    let accepted = { uid: "", actor: "" };
    S.failLaunch.add("stuck");
    S.beforeLaunch.set("stuck", () => chmodSync(dir, 0o500));
    const { value: r, lines } = await errorsDuring(async () => {
      const reply = await spawnAs(undefined, "stuck", { persona: { prompt: "x" } }, {
        onAccepted: (a: { lifecycleUid: string; identity: { id: string } }) => { accepted = { uid: a.lifecycleUid, actor: a.identity.id }; },
      }).catch((e: unknown): ControlReply => ({ ok: false, error: `the spawn threw: ${String(e)}` }));
      await Promise.allSettled([...S.M.retirement.deprovisioningFlight.values()]);
      return reply;
    });
    chmodSync(dir, 0o700);
    const path = inlineSnapshotPath(workspaceRoot, accepted.uid);
    check("a spawn whose snapshot cannot be removed still returns its launch failure", refused(r, /launch of stuck refused/), r);
    check("and still tears its grant down", accepted.uid !== "" && !existsSync(agentLifecycleSecretFilePaths(workspaceRoot, space, "stuck", accepted.uid).creds));
    check("and its terminal reports the snapshot it could not remove", existsSync(path) && lines.some((l) => /cleanup failed/.test(l) && l.includes(path)), lines.filter((l) => l.includes("stuck")));
    await S.M.driveStaticRetirement({ id: accepted.actor, name: "stuck", lifecycleUid: accepted.uid }, true);
    check("and a later terminal by the slot row removes it", !existsSync(path));
  }
  {
    // A seat whose snapshot cannot be removed when it retires.
    const dir = inlinePersonaDir(workspaceRoot);
    const d = okData(await spawnAs(undefined, "pinned", { persona: { prompt: "x" } }));
    const seat = seatOf(S.M, "pinned")!;
    const path = inlineSnapshotPath(workspaceRoot, d!.lifecycleUid);
    chmodSync(dir, 0o500);
    await exitAndSettle(S.M, S.seats, "pinned");
    chmodSync(dir, 0o700);
    const held = S.M.retirement.retiring.get("pinned");
    check("a retirement that cannot remove the snapshot keeps the name held and says why", existsSync(path) && (held?.lastError ?? "").includes(path), held);
    await S.M.driveStaticRetirement({ id: seat.id, name: "pinned", lifecycleUid: d!.lifecycleUid }, true);
    check("and the retried terminal removes it and frees the name", !existsSync(path) && !S.M.retirement.retiring.has("pinned"));
  }
  {
    // The inline directory replaced by a link to another directory that holds a file of the same name.
    const d = okData(await spawnAs(undefined, "linked", { persona: { prompt: "x" } }));
    const seat = seatOf(S.M, "linked")!;
    const outside = join(scratch, "outside-free");
    mkdirSync(outside);
    const bait = join(outside, `${d!.lifecycleUid}.md`);
    writeFileSync(bait, "not a snapshot\n");
    const restore = linkedInlineDir(workspaceRoot, outside);
    await exitAndSettle(S.M, S.seats, "linked");
    restore();
    check("a seat's retirement never removes through a linked inline directory", existsSync(bait), d);
    check("and it keeps the name held, saying why", /symlink/.test(S.M.retirement.retiring.get("linked")?.lastError ?? ""), S.M.retirement.retiring.get("linked"));
    await S.M.driveStaticRetirement({ id: seat.id, name: "linked", lifecycleUid: d!.lifecycleUid }, true);
    check("control: once the directory is real again, the terminal removes the snapshot", !existsSync(inlineSnapshotPath(workspaceRoot, d!.lifecycleUid)));
  }
  {
    let accepted = { uid: "", actor: "" };
    let restore = () => {};
    const outside = join(scratch, "outside-rollback");
    mkdirSync(outside);
    S.failLaunch.add("linkfail");
    S.beforeLaunch.set("linkfail", () => {
      writeFileSync(join(outside, `${accepted.uid}.md`), "not a snapshot\n");
      restore = linkedInlineDir(workspaceRoot, outside);
    });
    await spawnAs(undefined, "linkfail", { persona: { prompt: "x" } }, {
      onAccepted: (a: { lifecycleUid: string; identity: { id: string } }) => { accepted = { uid: a.lifecycleUid, actor: a.identity.id }; },
    }).catch(() => undefined);
    await Promise.allSettled([...S.M.retirement.deprovisioningFlight.values()]);
    restore();
    check("a failed spawn's rollback never removes through a linked inline directory", accepted.uid !== "" && existsSync(join(outside, `${accepted.uid}.md`)));
    await S.M.driveStaticRetirement({ id: accepted.actor, name: "linkfail", lifecycleUid: accepted.uid }, true);
    check("control: once the directory is real again, the terminal removes the snapshot the spawn wrote", !existsSync(inlineSnapshotPath(workspaceRoot, accepted.uid)));
  }

  console.log("stop with agents");
  {
    // The public stop: each inline seat's snapshot goes, and a snapshot it cannot remove is reported
    // from the terminal while that seat's grant still goes.
    const root = join(scratch, "stop");
    mkdirSync(join(root, ".cotal"), { recursive: true });
    const T = managerAt(root, { auth: true });
    stoppable(T.mgr);
    const start = (name: string) => T.mgr.startAgent({ name, agent: "smoke-inline", events: false, persona: { prompt: "x" } });
    const owned = okData(await start("stop_owned"));
    const blocked = okData(await start("stop_blocked"));
    check("control: two inline seats run before the stop", owned !== undefined && blocked !== undefined);
    // The blocked seat's snapshot path holds a directory, which a removal refuses.
    const blockedPath = inlineSnapshotPath(root, blocked!.lifecycleUid);
    rmSync(blockedPath);
    mkdirSync(blockedPath);
    writeFileSync(join(blockedPath, "inside"), "x");
    const { value: stopped, lines } = await errorsDuring(() => T.mgr.stop({ withAgents: true }).then(() => "stopped", (e: unknown) => String(e)));
    check("control: the stop with agents completes", stopped === "stopped", stopped);
    check("a stop with agents removes an inline seat's snapshot", !existsSync(inlineSnapshotPath(root, owned!.lifecycleUid)));
    check("and tears down the grant of a seat whose snapshot it cannot remove", !existsSync(agentLifecycleSecretFilePaths(root, space, "stop_blocked", blocked!.lifecycleUid).creds));
    check("and reports that snapshot from its terminal", lines.some((l) => l.includes("static retirement stop_blocked") && l.includes(blockedPath)), lines.filter((l) => l.includes("stop_blocked")));
    rmSync(blockedPath, { recursive: true });
  }

  console.log("the door guard");
  {
    const d = okData(await spawnAs(undefined, "guarded", { persona: { prompt: "x" } }));
    const path = inlineSnapshotPath(workspaceRoot, d!.lifecycleUid);
    check("a config path at a live snapshot is refused", refused(await spawnAs(undefined, "thief", { config: path }), /is an inline persona's snapshot/));
    symlinkSync(path, catalog("alias"));
    check("so is a catalog entry that links to one", refused(await spawnAs(undefined, "alias"), /is an inline persona's snapshot/));
    const resolveAgent = await S.M.spawnPersona({ name: "thief", config: path }, undefined, undefined);
    check("and the resolve-agent door refuses it the same way", /is an inline persona's snapshot/.test(resolveAgent.error ?? ""), resolveAgent);
    check("control: a catalog persona still spawns", (await spawnAs(undefined, "lead", { identity: "lead-again" })).ok);
  }

  console.log("restart and resume");
  {
    const supervise = { restarts: 3, windowMs: 60_000 };
    const keeper = okData(await spawnAs(undefined, "keeper", { persona: { prompt: "x" }, supervise }));
    const steady = okData(await spawnAs(undefined, "steady", { persona: { prompt: "x" }, supervise }));
    check("control: supervised inline seats spawn", keeper !== undefined && steady !== undefined);
    const record = readSeatRecord(workspaceRoot, space, "keeper");
    check("a supervised inline seat's record reads back through the resume schema", record?.agent.launch.source.kind === "inline", record?.agent.launch.source);
    const path = inlineSnapshotPath(workspaceRoot, keeper!.lifecycleUid);
    writeFileSync(path, readFileSync(path, "utf8") + "\nedited\n");
    S.seats.get("keeper")!.exit();
    await until(() => seatOf(S.M, "keeper") === undefined);
    check("a changed snapshot retires a supervised inline seat instead of restarting it", seatOf(S.M, "keeper") === undefined && S.spawned.get("keeper") === 1, S.spawned.get("keeper"));
    check("and its snapshot goes with it", !existsSync(path));
    S.seats.get("steady")!.exit();
    await until(() => (S.spawned.get("steady") ?? 0) > 1);
    check("control: an unchanged snapshot restarts", (S.spawned.get("steady") ?? 0) > 1, S.spawned.get("steady"));
    // A seat's endpoint commands survive its record and an in-place restart: the record reads back
    // through the resume schema with them, and the relaunch hands the session the same list.
    const epList = [{ endpoint: "com.example.orders", commands: ["list"] }];
    const steadyEp = okData(await spawnAs(undefined, "steady_ep", { persona: { prompt: "x", endpoints: epList }, supervise }));
    const epRecord = readSeatRecord(workspaceRoot, space, "steady_ep") as unknown as { agent: { launch: { endpoints?: unknown } } } | undefined;
    check("a seat's record reads back through the resume schema with its endpoints",
      steadyEp !== undefined && JSON.stringify(epRecord?.agent.launch.endpoints) === JSON.stringify(epList), epRecord?.agent.launch.endpoints);
    launched.delete("steady_ep");
    S.seats.get("steady_ep")!.exit();
    await until(() => (S.spawned.get("steady_ep") ?? 0) > 1);
    check("and an in-place restart hands the session the same endpoints",
      (S.spawned.get("steady_ep") ?? 0) > 1 && JSON.stringify(launched.get("steady_ep")?.endpoints) === JSON.stringify(epList), launched.get("steady_ep")?.endpoints);
    // A seat whose recorded path, or whose relaunch path, names another file. Each is refused alone.
    // The recorded path moves and keeps the digest of the file the relaunch reads.
    const foreign = join(scratch, "foreign.md");
    writeFileSync(foreign, "---\nname: swapped\n---\nnot the persona this spawn accepted\n", { mode: 0o600 });
    const pair = ["recorded", "relaunched"];
    for (const name of pair) await spawnAs(undefined, name, { persona: { prompt: "x" }, supervise });
    type Supervised = Seat & { restart?: { opts: { configPath?: string } } };
    const recorded = seatOf(S.M, "recorded") as Supervised | undefined;
    const relaunched = seatOf(S.M, "relaunched") as Supervised | undefined;
    check("control: both supervised seats spawned", recorded?.restart !== undefined && relaunched?.restart !== undefined);
    if (recorded) recorded.launch.source.configPath = foreign;
    if (relaunched?.restart) relaunched.restart.opts.configPath = foreign;
    for (const name of pair) S.seats.get(name)!.exit();
    await until(() => pair.every((n) => seatOf(S.M, n) === undefined || (S.spawned.get(n) ?? 0) > 1));
    check("a restart refuses a recorded snapshot path that is not the lifecycle's own", seatOf(S.M, "recorded") === undefined && S.spawned.get("recorded") === 1, S.spawned.get("recorded"));
    check("and a relaunch path that is not the lifecycle's own", seatOf(S.M, "relaunched") === undefined && S.spawned.get("relaunched") === 1, S.spawned.get("relaunched"));
  }
  {
    const d = okData(await spawnAs(undefined, "cut", { persona: { prompt: "x" } }));
    const entry = S.M.resumeEntryOf(seatOf(S.M, "cut")!);
    check("an inline seat's resume entry passes the resume cut", S.M.inventoryReferenceError(entry) === undefined, S.M.inventoryReferenceError(entry));
    const elsewhere = join(scratch, "elsewhere.md");
    writeFileSync(elsewhere, readFileSync(entry.launch.source.configPath));
    const moved = { ...entry, dependencies: [elsewhere], launch: { ...entry.launch, source: { ...entry.launch.source, configPath: elsewhere } } };
    check("a resume entry whose inline snapshot is not its lifecycle's path is refused", /is not this lifecycle's snapshot path/.test(S.M.inventoryReferenceError(moved) ?? ""), S.M.inventoryReferenceError(moved));
    writeFileSync(entry.launch.source.configPath, "---\nname: cut\n---\nchanged\n");
    check("a changed snapshot fails the resume cut", /launch config changed since it became effective/.test(S.M.inventoryReferenceError(entry) ?? ""), d);
  }

  console.log("open mesh");
  {
    const root = join(scratch, "open");
    mkdirSync(join(root, ".cotal"), { recursive: true });
    const O = managerAt(root, {});
    const d = okData(await O.mgr.startAgent({ name: "free", agent: "smoke-inline", events: false, persona: { prompt: "x" } }));
    const path = d ? inlineSnapshotPath(root, d.lifecycleUid) : "";
    check("control: an open-mesh inline seat has a snapshot", d !== undefined && existsSync(path), d);
    O.seats.get("free")!.exit();
    await until(() => !existsSync(path));
    check("an open-mesh inline seat's snapshot goes when its seat exits", !existsSync(path));
    O.failLaunch.add("fragile");
    const r = await O.mgr.startAgent({ name: "fragile", agent: "smoke-inline", events: false, persona: { prompt: "x" } });
    check("an open-mesh spawn that fails after its snapshot removes it", !r.ok && snapshots(root).length === 0, snapshots(root));
    // An open mesh runs no teardown that could retry: the failure is logged with the path, and the
    // operator removes the file.
    const stuck = okData(await O.mgr.startAgent({ name: "unremovable", agent: "smoke-inline", events: false, persona: { prompt: "x" } }));
    const stuckPath = stuck ? inlineSnapshotPath(root, stuck.lifecycleUid) : "";
    chmodSync(inlinePersonaDir(root), 0o500);
    const { lines } = await errorsDuring(async () => {
      O.seats.get("unremovable")!.exit();
      await until(() => seatOf(O.M, "unremovable") === undefined);
    });
    chmodSync(inlinePersonaDir(root), 0o700);
    check("an open-mesh retirement that cannot remove the snapshot logs its path and leaves the file", existsSync(stuckPath) && lines.some((l) => l.includes("could not be removed") && l.includes(stuckPath)), lines);
    rmSync(stuckPath);
    // An open mesh mints no credential, so a defined persona's capabilities are not checked there.
    const openDefine = await O.M.opDefinePersona({ name: "anything", persona: "x", capabilities: ["admin"] }, "local.peer", false);
    check("an open mesh writes a defined persona's capabilities without a check", openDefine.ok && JSON.stringify(loadAgentFile(join(root, ".cotal", "agents", "anything.md")).capabilities) === JSON.stringify(["admin"]), openDefine);
    // An open mesh mints nothing and grants every endpoint, so the list is recorded and forwarded to
    // the session as launch metadata, unchecked.
    const freeEp = [{ endpoint: "com.example.orders", commands: ["refund"] }];
    const openEp = okData(await O.mgr.startAgent({ name: "free_ep", agent: "smoke-inline", events: false, persona: { prompt: "x", endpoints: freeEp } }));
    check("an open mesh records a persona's endpoints and hands them to the session",
      openEp !== undefined && JSON.stringify((seatOf(O.M, "free_ep") as unknown as { launch: { endpoints?: unknown } } | undefined)?.launch.endpoints) === JSON.stringify(freeEp) && JSON.stringify(launched.get("free_ep")?.endpoints) === JSON.stringify(freeEp),
      { seat: (seatOf(O.M, "free_ep") as unknown as { launch: { endpoints?: unknown } } | undefined)?.launch.endpoints, launched: launched.get("free_ep")?.endpoints });
    O.seats.get("free_ep")?.exit();
    const last = okData(await O.mgr.startAgent({ name: "last", agent: "smoke-inline", events: false, persona: { prompt: "x" } }));
    stoppable(O.mgr);
    const stopped = await O.mgr.stop({ withAgents: true }).then(() => "stopped", (e: unknown) => String(e));
    check("an open-mesh stop with agents removes an inline seat's snapshot", stopped === "stopped" && last !== undefined && !existsSync(inlineSnapshotPath(root, last.lifecycleUid)), stopped);
  }

  console.log("preserve, resume, retire");
  {
    // The public cut, stop and resume on an open mesh: the snapshot survives the cut and its stop,
    // the replacement launches from it, and the resumed seat's retirement removes it.
    const root = join(scratch, "preserve");
    mkdirSync(join(root, ".cotal"), { recursive: true });
    const A = managerAt(root, {});
    stoppable(A.mgr);
    const d = okData(await A.mgr.startAgent({ name: "carried", agent: "smoke-inline", events: false, persona: { prompt: "carried across" } }));
    const path = d ? inlineSnapshotPath(root, d.lifecycleUid) : "";
    let inventory: ManagerResumeInventory | undefined;
    const cut = await A.mgr.preserveState({ attemptId: "inline-cut", persistInventory: async (inv) => { inventory = inv; } });
    // After a cut the manager keeps its seats whatever the stop asks, so the snapshot stays.
    const stopped = await A.mgr.stop({ withAgents: true }).then(() => "stopped", (e: unknown) => String(e));
    check("control: the preservation cut and its stop complete", cut.ok && stopped === "stopped" && inventory !== undefined, { cut, stopped });
    check("a preservation cut and its stop keep the inline snapshot", existsSync(path));
    const B = managerAt(root, {});
    const resumed = await B.mgr.resumePreserved(inventory!);
    const seat = seatOf(B.M, "carried");
    check("a replacement manager resumes the inline seat from its snapshot", resumed.ok && seat?.launch.source.kind === "inline" && seat.launch.source.configPath === path && B.spawned.get("carried") === 1, resumed);
    await exitAndSettle(B.M, B.seats, "carried");
    check("and the resumed seat's retirement removes the snapshot", !existsSync(path));
  }

  console.log("the shipped persona is updated under an agent");
  {
    // `cotal up` and `cotal setup` replace an untouched older copy of the shipped persona. An agent that started from
    // that copy resumes with the rights it had. A file that is not byte for byte a shipped one stays refused. The way is
    // that of `cotal down --preserve-state` and `cotal up`: the Manager's cut, the seat checkpoints, their admission, the resume.
    const configHome = process.env.XDG_CONFIG_HOME, attemptId = "shipped-cut", refused = /launch config changed since it became effective/;
    process.env.XDG_CONFIG_HOME = join(scratch, "no-config");
    const checkpoints = async (root: string, inventory: ManagerResumeInventory) => {
      const storeDir = join(root, ".cotal", "nats"), launch = { server: SERVERS, storeDir };
      mkdirSync(storeDir, { recursive: true });
      const lock = acquireMaintenanceLock(root);
      try {
        const resume = writeMaintenanceResumeDocument(lock, { version: 1, inventory: JSON.parse(JSON.stringify(inventory)), launch: { attemptId, space, ...launch } });
        beginMaintenanceCut(lock, { attemptId, space, mode: "open", sourcePath: storeDir, resume, launch });
        recordPreservationManagerCommit(lock, { operation: "commitPreservation", attemptId, state: "preserved" });
        return resume;
      } finally { releaseMaintenanceLock(lock); }
    };
    const spaced = LEGACY_DEFAULT_AGENT.replace("tags: []", "tags:  []"), edited = `${DEFAULT_AGENT}Edited by hand.\n`;
    for (const [what, started, now] of [
      ["the oldest shipped persona", LEGACY_DEFAULT_AGENT, undefined],
      ["the later shipped persona", LEGACY_WILDCARD_DEFAULT_AGENT, undefined],
      ["the last shipped persona without `fileAccess`", LEGACY_STARTER_DEFAULT_AGENT, undefined],
      ["a shipped persona that a person then edited", LEGACY_DEFAULT_AGENT, edited],
      ["a copy with one more space", spaced, DEFAULT_AGENT],
    ] as const) for (const when of ["while it runs", "after the stop"] as const) {
      // A checkpoint is never restored over a workspace root, so the agent works in a folder below it.
      const root = mkdtempSync(join(scratch, "shipped-")), path = join(root, ".cotal", "agents", "default.md"), cwd = join(root, "work");
      mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
      mkdirSync(cwd);
      writeFileSync(path, started);
      const update = () => { const replaced = migrateDefaultPersonaFile(path); if (now) writeFileSync(path, now); return replaced; };
      const A = managerAt(root, {});
      stoppable(A.mgr);
      const d = okData(await A.mgr.startAgent({ name: "default_agent", config: path, cwd, agent: "smoke-inline", model: "m-kept", events: false }));
      const name = d?.name ?? "";
      const given = () => { const o = launched.get(name); return o && { role: o.role, model: o.model, subscribe: o.subscribe, allowSubscribe: o.allowSubscribe, allowPublish: o.allowPublish, capabilities: o.capabilities }; };
      const rights = given();
      let replaced = when === "while it runs" ? update() : undefined, inventory: ManagerResumeInventory | undefined;
      const cut = await A.mgr.preserveState({ attemptId, persistInventory: async (inv) => { inventory = inv; } });
      if (now && when === "while it runs") {
        check(`the stop is refused while an agent runs from ${what}, and the agent goes on`, !cut.ok && refused.test(JSON.stringify(cut)) && A.M.agents.has(name), cut);
        await A.mgr.stop({ withAgents: true });
        continue;
      }
      await A.mgr.stop({ withAgents: true });
      const sealed = cut.ok && inventory ? await captureSeatCheckpoints(root, space, attemptId, await checkpoints(root, inventory), seatCheckpointDir(root, attemptId), []) : [];
      replaced ??= update();
      check(`control: an agent from ${what} was kept, and an update ${when} replaces an untouched file only`, sealed.length === 1 && rights?.role === "default" && rights.model === "m-kept" && JSON.stringify(rights.allowSubscribe) === '[">"]' && replaced === (started !== spaced), { cut, rights, replaced });
      let admission = "admitted";
      try { admitAndRestoreSeatCheckpoints(root, space, attemptId, {}, inventory, () => undefined); } catch (e) { admission = (e as Error).message; }
      launched.delete(name);
      const B = managerAt(root, {}), resumed = await B.mgr.resumePreserved(inventory!);
      if (now) check(`an agent from ${what} is refused, by its checkpoint and by the Manager`,
        /this destination's profile revision is/.test(admission) && !resumed.ok && refused.test(JSON.stringify(resumed)) && !B.spawned.has(name), { admission, resumed });
      else check(`an agent from ${what} resumes after an update ${when} with the role, model, channels and capabilities it had`,
        admission === "admitted" && resumed.ok && B.spawned.get(name) === 1 && readFileSync(path, "utf8") === DEFAULT_AGENT && JSON.stringify(given()) === JSON.stringify(rights), { admission, resumed, rights, now: given() });
    }
    if (configHome === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = configHome;
  }

  console.log("user-auth mesh");
  {
    // The ledger is the bound on a user-auth mesh, and it runs inside the grant: the real provider,
    // with the spawner's row reading review only and the record asking for general.
    const { actorLedgerDir, ensureCalloutAuth, findActorUnified, grantActor, grantManagedActor, ledgerRowFilename, newActorToken, revokeActor, saveServiceKeys } = await import("@cotal-ai/auth");
    const root = join(scratch, "user");
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
    const U = managerAt(root, { auth: true });
    (U.mgr as unknown as { userMode: boolean }).userMode = true;
    const secrets = workspaceSecretStore(root);
    await ensureCalloutAuth(secrets, { space, operatorSeed: auth.operator.seed, accountPub: auth.account.pub });
    await saveServiceKeys(secrets, space, { dataAccount: { pub: auth.account.pub, signingSeed: auth.account.signingSeed } });
    const owner = "u_smokeownersmokeownersmokeo";
    const ledger = userAuthStateDir(root, space);
    grantActor(ledger, { owner, actor: "parent", scope: ["spawn"], allowSubscribe: ["review"], allowPublish: [], label: "smoke spawner" });
    const spawner = principalKey(owner, "parent").key;
    const r = await U.mgr.startAgent({ name: "wide", agent: "smoke-inline", events: false, persona: { prompt: "x", allowSubscribe: ["general"], save: true } }, spawner);
    check("the ledger refuses an inline record wider than its spawner's row", refused(r, /would exceed its spawner's grant.*read \[general\] beyond \[review\]/), r);
    check("control: and writes no row for it", findActorUnified(ledger, owner, "wide") === undefined);
    check("a refused user-auth grant leaves no catalog file", !existsSync(join(root, ".cotal", "agents", "wide.md")));
    check("and no snapshot", snapshots(root).length === 0, snapshots(root));
    // A user-auth mesh grants endpoint access through the service owner's records, so a persona that
    // names the field is refused at both doors, an empty list included, before anything is written.
    const userEp = /per-user auth, where endpoint access comes from the service owner's grants/;
    const epSpawn = await U.mgr.startAgent({ name: "ep_user", agent: "smoke-inline", events: false, persona: { prompt: "x", subscribe: [], endpoints: [] } }, spawner);
    check("a user-auth spawn naming endpoints, [] included, is refused by name", refused(epSpawn, userEp) && findActorUnified(ledger, owner, "ep_user") === undefined, epSpawn);
    const epSpawnHeld = await U.mgr.startAgent({ name: "ep_user_held", agent: "smoke-inline", events: false, persona: { prompt: "x", subscribe: [], endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] } }, spawner);
    check("so is one naming a command, with the same refusal and no ledger row", refused(epSpawnHeld, userEp) && findActorUnified(ledger, owner, "ep_user_held") === undefined, epSpawnHeld);
    const epDefine = await U.M.opDefinePersona({ name: "ep_user_def", persona: "x", subscribe: [], endpoints: [{ endpoint: "com.example.orders", commands: ["list"] }] }, spawner, false);
    check("a user-auth definition naming endpoints is refused and writes nothing", refused(epDefine, userEp) && !existsSync(join(root, ".cotal", "agents", "ep_user_def.md")), epDefine);
    const epDefineEmpty = await U.M.opDefinePersona({ name: "ep_user_empty", persona: "x", subscribe: [], endpoints: [] }, spawner, false);
    check("so is one naming an empty list", refused(epDefineEmpty, userEp) && !existsSync(join(root, ".cotal", "agents", "ep_user_empty.md")), epDefineEmpty);
    // Fakes a hosted manager on a manager built without one, through the config cast.
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = {};
    const epHosted = await U.M.opDefinePersona({ name: "ep_hosted", persona: "x", subscribe: [], endpoints: [] }, spawner, false);
    // Restores the config of the manager built without a hosting authority.
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = undefined;
    check("and so is a hosted manager's", refused(epHosted, userEp), epHosted);
    // define-persona reads the same row: the definer puts only capabilities its scope carries.
    const defineAs = (who: string, name: string, capabilities: string[]) => U.M.opDefinePersona({ name, persona: "x", capabilities }, who, false);
    const definedPath = (name: string) => join(root, ".cotal", "agents", `${name}.md`);
    const kept = await defineAs(spawner, "scoped", ["spawn"]);
    check("a user-auth definer may put a capability its row holds into a persona", kept.ok && JSON.stringify(loadAgentFile(definedPath("scoped")).capabilities) === JSON.stringify(["spawn"]), kept);
    const over = await defineAs(spawner, "runner", ["run"]);
    check("and is refused one its row does not hold, by name, writing nothing", refused(over, /grants more than the definer holds: capabilities run beyond \[spawn\]/) && !existsSync(definedPath("runner")), over);
    const stranger = await defineAs(principalKey(owner, "stranger").key, "foreign", ["spawn"]);
    check("a user-auth definer with no row puts no capability into a persona", refused(stranger, /has no grant in this space/) && !existsSync(definedPath("foreign")), stranger);
    grantActor(ledger, { owner, actor: "boss", scope: ["admin"], allowSubscribe: [], allowPublish: [], label: "smoke operator" });
    const exempt = await defineAs(principalKey(owner, "boss").key, "trusted", ["run"]);
    check("a user-auth definer whose row holds admin is exempt", exempt.ok && JSON.stringify(loadAgentFile(definedPath("trusted")).capabilities) === JSON.stringify(["run"]), exempt);
    // Fakes a hosted manager on a manager built without one, through the config cast.
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = {};
    const hostedDefine = await defineAs(spawner, "hosted_def", ["spawn"]);
    // Restores the config of the manager built without a hosting authority.
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = undefined;
    check("a hosted manager reads no ledger, so its definer puts no capability into a persona", refused(hostedDefine, /user authority is hosted/) && !existsSync(definedPath("hosted_def")), hostedDefine);
    // The bound reads the persona as it will be written. A redefine that omits `capabilities` keeps
    // the saved list, so the saved list is checked against the definer as it holds now.
    grantActor(ledger, { owner, actor: "demoted", scope: ["run"], allowSubscribe: [], allowPublish: [], label: "smoke definer" });
    const demoted = principalKey(owner, "demoted").key;
    const granted = await defineAs(demoted, "keeper", ["run"]);
    grantActor(ledger, { owner, actor: "demoted", scope: ["spawn"], allowSubscribe: [], allowPublish: [], label: "smoke definer" });
    const resaved = await U.M.opDefinePersona({ name: "keeper", persona: "new body" }, demoted, false);
    const keeper = loadAgentFile(definedPath("keeper"));
    check("control: the definer saved run while its row held it", granted.ok, granted);
    check("a redefine that omits capabilities is refused the saved ones its definer no longer holds, writing nothing",
      refused(resaved, /capabilities run beyond \[spawn\].*saved persona/) && keeper.persona?.trim() === "x" && JSON.stringify(keeper.capabilities) === JSON.stringify(["run"]), { resaved, keeper });
    const cleared = await defineAs(demoted, "keeper", []);
    check("an explicit [] clears the saved capabilities and stays as []", cleared.ok && JSON.stringify(loadAgentFile(definedPath("keeper")).capabilities) === "[]", cleared);
    const held = await U.M.opDefinePersona({ name: "scoped", persona: "new body" }, spawner, false);
    check("a redefine that omits capabilities keeps the saved ones its definer still holds",
      held.ok && JSON.stringify(loadAgentFile(definedPath("scoped")).capabilities) === JSON.stringify(["spawn"]) && loadAgentFile(definedPath("scoped")).persona?.trim() === "new body", held);
    // A definition with a capability yields while the definer's grant resolves. Another definition of
    // the same name, started in that gap, must not be overwritten by a def composed before it.
    grantActor(ledger, { owner, actor: "rival", scope: [], allowSubscribe: [], allowPublish: [], label: "smoke rival" });
    const rival = principalKey(owner, "rival").key;
    const slow = defineAs(spawner, "contested", ["spawn"]);
    const fast = await U.M.opDefinePersona({ name: "contested", persona: "rival's" }, rival, false);
    const slowReply = await slow;
    const contested = loadAgentFile(definedPath("contested"));
    check("control: the rival's definition lands while the first one waits on the grant", fast.ok, fast);
    check("a definition that waited on its grant does not overwrite a persona another principal defined meanwhile",
      contested.owner === rival && contested.persona?.trim() === "rival's" && refused(slowReply, /not authorized to redefine contested: owned by/), { slowReply, contested });
    // A removal in the same gap: the waiting definition composes against the catalog it writes to,
    // so the removed file's fields do not come back with it.
    const fields = await U.M.opDefinePersona({ name: "removed", persona: "x", role: "auditor" }, spawner, false);
    const redefining = defineAs(spawner, "removed", ["spawn"]);
    const removal = U.M.opRemovePersona({ name: "removed" }, spawner, false);
    const redefined = await redefining;
    check("control: the persona is defined, then removed while a redefine waits", fields.ok && removal.ok, { fields, removal });
    check("a definition that waited on its grant is composed against the catalog it writes to, not a removed file",
      redefined.ok && loadAgentFile(definedPath("removed")).role === undefined && JSON.stringify(loadAgentFile(definedPath("removed")).capabilities) === JSON.stringify(["spawn"]), { redefined, file: loadAgentFile(definedPath("removed")) });
    // A definition that carries no capability, and whose file carries none, never yields: the write
    // lands before its promise is awaited.
    const plain = U.M.opDefinePersona({ name: "plain_def", persona: "x" }, spawner, false);
    const writtenAtOnce = existsSync(definedPath("plain_def"));
    check("a definition with no capability writes without yielding", writtenAtOnce && (await plain).ok);
    // A grant can settle on another uid than the one the spawn allocated: a hosted enrollment picks
    // its own. The spawn rebinds to the returned uid on both user-auth arms, so a grant that returns
    // a different one stands in for the host.
    const hostUid = mintLifecycleUid();
    (U.mgr as unknown as { provisionUserAgent: (name: string) => Promise<unknown> }).provisionUserAgent = async (name: string) => ({
      owner,
      lifecycleUid: hostUid,
      files: agentLifecycleSecretFilePaths(root, space, name, hostUid),
      launch: { owner, actor: name, sentinelCredsPath: join(root, "sentinel.creds"), bearerCmd: ["true"] },
    });
    const hosted = await U.mgr.startAgent({ name: "hosted", agent: "smoke-inline", events: false, persona: { prompt: "x" } }, spawner);
    check("control: the user-auth spawn settles on the grant's uid", okData(hosted)?.lifecycleUid === hostUid, hosted);
    check("a user-auth snapshot is keyed by the uid the grant settled on", JSON.stringify(snapshots(root)) === JSON.stringify([`${hostUid}.md`]) && seatOf(U.M, "hosted")?.launch.source.configPath === inlineSnapshotPath(root, hostUid), snapshots(root));
    // The user-auth teardown does not remove snapshots, so a failed removal at the free is logged with
    // the path and the operator removes the file.
    const hostedPath = inlineSnapshotPath(root, hostUid);
    chmodSync(inlinePersonaDir(root), 0o500);
    const { lines } = await errorsDuring(async () => {
      U.seats.get("hosted")!.exit();
      await until(() => seatOf(U.M, "hosted") === undefined);
    });
    chmodSync(inlinePersonaDir(root), 0o700);
    check("a user-auth retirement that cannot remove the snapshot logs its path and leaves the file", existsSync(hostedPath) && lines.some((l) => l.includes("could not be removed") && l.includes(hostedPath)), lines);
    const launch = (U.mgr as unknown as { parts: { seatLaunch: SeatLaunch } }).parts.seatLaunch;
    // A saved persona starts only for the identity that saved it. One person has several: the terminal and each agent.
    const terminal = principalKey(owner, "cli").key;
    const fromTerminal = await U.M.opDefinePersona({ name: "from_terminal", persona: "x" }, terminal, false);
    const startOf = async (name: string, who: string) => {
      const got = await launch.spawnPersona({ name }, who, undefined);
      return "error" in got ? got.error : `starts ${got.ref}`;
    };
    const own = { agent: await startOf("contested", rival), terminal: await startOf("from_terminal", terminal) };
    check("control: each identity starts the persona it saved", fromTerminal.ok && own.agent === "starts contested" && own.terminal === "starts from_terminal", own);
    const byAgent = await startOf("contested", terminal), byTerminal = await startOf("from_terminal", rival);
    check("the terminal learns which agent of the same person saved the persona, and that it has to be started there",
      byAgent === 'persona "contested" was saved under your sign-in by "rival", and only "rival" or an admin may start it. Start it from there, or save it again under another name', byAgent);
    check("an agent learns that the persona was saved from the terminal of the same person",
      byTerminal === 'persona "from_terminal" was saved under your sign-in by your terminal, and only your terminal or an admin may start it. Start it from there, or save it again under another name', byTerminal);
    const elsewhere = principalKey(owner.replace("smoke", "other"), "cli").key;
    const outside = { agent: await startOf("contested", elsewhere), terminal: await startOf("from_terminal", elsewhere), nobody: await startOf("from_terminal", "") };
    check("another person, and a start without an identity, still learn only that there is no such persona",
      elsewhere !== terminal && outside.agent === 'no persona "contested"' && outside.terminal === 'no persona "from_terminal"' && outside.nobody === 'no persona "from_terminal"', outside);
    // Files by default: the local ledger is read first, a hosted one cannot be.
    const asks = (actor: string, reported: string[] | undefined) =>
      launch.defaultCapabilities(reported, { kind: "exempt" }, principalKey(owner, actor).key, { enabled: false }).then((c) => JSON.stringify(c), (e: Error) => `threw ${e.message}`);
    for (const [actor, scope] of [["files_all", ["spawn", "artifacts"]], ["files_open", ["spawn", "artifacts-read"]], ["files_none", ["spawn"]], ["files_admin", ["admin"]]] as const)
      grantActor(ledger, { owner, actor, scope: [...scope], allowSubscribe: ["review"], allowPublish: [], label: "smoke files" });
    const report = ["spawn", "artifacts"], open = ["spawn", "artifacts-read"], all = JSON.stringify(["artifacts"]), read = JSON.stringify(["artifacts-read"]);
    const local = { all: await asks("files_all", report), open: await asks("files_open", report), none: await asks("files_none", report), admin: await asks("files_admin", report), stranger: await asks("files_unknown", report), silent: await asks("files_all", undefined), narrower: await asks("files_all", open) };
    check("on a signed-in mesh the spawner's ledger row decides: it hands on what it reports and holds, only opening where it holds only that, and without the right or without a row nothing",
      local.all === all && local.admin === all && local.open === read && local.narrower === read && [local.none, local.stranger, local.silent].every((r) => r === undefined), local);
    // A host answers with the ledger's own words, and the connector asks for less only when they name the file permission.
    const ledgerSays = (actor: string, scope: string[], allowSubscribe: string[]) => {
      try { grantManagedActor(ledger, { owner, actor: "files_child", parent: principalKey(owner, actor).key, scope, allowSubscribe, allowPublish: [], lifecycleUid: mintLifecycleUid(), tokenHash: newActorToken().tokenHash, custody: { kind: "foreground" } }); return "granted"; }
      catch (e) { return (e as Error).message; }
    };
    const words = { sending: ledgerSays("files_open", ["spawn", "artifacts"], ["review"]), opening: ledgerSays("files_none", ["artifacts-read"], ["review"]), channel: ledgerSays("files_open", ["artifacts-read"], ["other"]), other: ledgerSays("files_all", ["admin"], ["review"]), role: ledgerSays("files_all", ["role:artifacts"], ["review"]) };
    check("the ledger's refusal of a file permission is told apart from every other one", refusesFilePermission(words.sending) && refusesFilePermission(words.opening) &&
      [words.channel, words.other, words.role].every((w) => /delegation only narrows/.test(w) && !refusesFilePermission(w)), words);
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = {};
    const remote = { reported: await asks("files_unknown", report), silent: await asks("files_unknown", ["spawn"]) };
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = undefined;
    check("under a hosted authority the spawner's report is asked for, and its host decides", remote.reported === all && remote.silent === undefined, remote);
    // A person reports nothing. The Manager reads their own current grant.
    const starts = (who: { owner: string; actor: string } | undefined, spawnedBy = principalKey(owner, "cli").key) =>
      launch.defaultCapabilities(undefined, { kind: "exempt" }, spawnedBy, { enabled: false }, who as EpCaller | undefined).then((c) => JSON.stringify(c), (e: Error) => `threw ${e.message}`);
    const person = { owner, actor: "cli" }, holds = (scope: string[]) => grantActor(ledger, { owner, actor: "cli", scope, allowSubscribe: ["review"], allowPublish: [], label: "smoke person" });
    holds(["spawn", "run"]); const without = await starts(person);
    holds(["spawn", "artifacts-read"]); const opening = await starts(person);
    holds(["spawn", "artifacts"]); const sending = await starts(person);
    check("an agent that a person starts gets what the person's ledger row holds, and nothing where it holds no files", without === undefined && opening === read && sending === all, { without, opening, sending });
    const others = { agent: await starts({ owner, actor: "files_all" }, principalKey(owner, "files_all").key), foreign: await starts({ owner: owner.replace("smoke", "other"), actor: "cli" }), unauthenticated: await starts(undefined) };
    check("an agent that reports nothing, a caller of another owner and a start without a caller get nothing that way (control: the person did)", Object.values(others).every((r) => r === undefined), others);
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = { owner, agentBearerExchangeUrl: "https://nowhere.example.test" };
    const unread = await starts(person);
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = undefined;
    check("where a hosted Manager cannot read the person's grant, the agent starts without files", unread === undefined, unread);
    // A team's agent, each time a Manager starts it from the launch file: the lesser of what the file says and what the
    // grant that the permission came from holds now.
    const teamed = async (filesFromStarter: string | undefined, capabilities: string[], of = owner) => {
      const got = await launch.teamCapabilities({ name: "teamed", agent: "smoke-inline", subscribe: [], allowSubscribe: [], allowPublish: [], hash: "h", capabilities, ...(filesFromStarter ? { filesFromStarter } : {}) }, of, { enabled: false });
      return [(got.capabilities ?? []).join(), got.lost ?? ""] as const;
    };
    const began = holds(["spawn", "artifacts"]).lifecycleUid!, readOnly = ["spawn", "artifacts-read"];
    const same = { sends: await teamed(began, report), opens: await teamed(began, readOnly) };
    check("a team's agent keeps its file permission while the person's grant is the same one, and gets no more than the file says",
      same.sends.join() === "spawn,artifacts," && same.opens.join() === "spawn,artifacts-read,", same);
    // The same through the start that a launch file takes. What the agent is enrolled with is what it gets.
    const enrolledWith = new Map<string, string | undefined>(), enrols = U.mgr as unknown as { provisionUserAgent: (name: string, opts: { capabilities?: string[]; lifecycleUid: string }) => Promise<unknown> }, before = enrols.provisionUserAgent;
    enrols.provisionUserAgent = async (name, opts) => {
      enrolledWith.set(name, opts.capabilities?.join());
      return { owner, lifecycleUid: opts.lifecycleUid, files: agentLifecycleSecretFilePaths(root, space, name, opts.lifecycleUid), launch: { owner, actor: name, sentinelCredsPath: join(root, "sentinel.creds"), bearerCmd: ["true"] } };
    };
    const fromFile = async (name: string, filesFromStarter: string) => {
      const agent: Parameters<typeof materializePersona>[2] = { name, agent: "smoke-inline", body: "x", events: false, subscribe: [], allowSubscribe: ["review"], allowPublish: [], hash: "h", capabilities: report, filesFromStarter };
      const r = await U.mgr.startAgent(launchAgentToStartOpts(agent, materializePersona(root, "teamrun", agent), owner));
      if (!r.ok) return `refused: ${r.error}`;
      U.seats.get(name)!.exit();
      await until(() => seatOf(U.M, name) === undefined);
      return enrolledWith.get(name);
    };
    const started = { same: await fromFile("team_same", began), another: await fromFile("team_another", mintLifecycleUid()) };
    enrols.provisionUserAgent = before;
    check("a Manager that starts a team's agent from its launch file enrols it with the file permission while the person's grant is the same one, and without it when the file names another grant",
      started.same === "spawn,artifacts" && started.another === "spawn", started);
    // The grant as another writer of the ledger would leave it: the same lifecycle with less in it.
    const rowPath = join(actorLedgerDir(ledger), ledgerRowFilename(owner, "cli")), savedRow = readFileSync(rowPath, "utf8"), narrowed = (scope: string[]) => writeFileSync(rowPath, JSON.stringify({ ...JSON.parse(savedRow), scope }), { mode: 0o600 });
    narrowed(["spawn", "artifacts-read"]); const opensNow = await teamed(began, report);
    narrowed(["spawn", "admin"]); const adminOnly = await teamed(began, report), listsReading = await teamed(began, ["artifacts-read", "artifacts"]), listed = await teamed(undefined, report);
    check("it only opens files when the person can only open them now, and has none when they hold none, `admin` alone included",
      opensNow[0] === "spawn,artifacts-read" && /not send any/.test(opensNow[1]) && adminOnly[0] === "spawn" && /they hold none now/.test(adminOnly[1]), { opensNow, adminOnly });
    check("what the manifest or the persona lists stays, beside a permission that is taken back and without one", listsReading[0] === "artifacts-read" && listed.join() === "spawn,artifacts,", { listsReading, listed });
    writeFileSync(rowPath, "{ not a row", { mode: 0o600 }); const unreadable = await teamed(began, report);
    writeFileSync(rowPath, savedRow, { mode: 0o600 });
    check("a grant that cannot be read gives none and says that a later restart helps (control: the same grant, readable again)",
      unreadable[0] === "spawn" && /could not be read/.test(unreadable[1]) && /later restart/.test(unreadable[1]) && !/they hold none now/.test(unreadable[1]) && (await teamed(began, report))[0] === "spawn,artifacts", unreadable);
    revokeActor(ledger, owner, "cli"); const left = await teamed(began, report);
    holds(["spawn", "artifacts"]); const rejoined = await teamed(began, report), foreign = await teamed(began, report, owner.replace("smoke", "other"));
    check("a person who left hands on nothing any more, also after they came back with the same permission, and nobody else's grant counts",
      [left, rejoined, foreign].every(([capabilities, lost]) => capabilities === "spawn" && /has ended or was replaced/.test(lost)), { left, rejoined, foreign });
    // `cotal up -f` refuses in a folder that holds a controller stack, so the advice there names another way.
    writeFileSync(stackJournalPath(root), "{}", { mode: 0o600 }); const inStack = await teamed(began, report); rmSync(stackJournalPath(root));
    check("the Manager's log names a way to go on that this folder allows",
      /`cotal up -f`/.test(rejoined[1]) && !/team boot/.test(rejoined[1]) && /`cotal down` and `cotal team boot`/.test(inStack[1]) && !/up -f/.test(inStack[1]) && inStack[0] === "spawn", { rejoined, inStack });
    // A live removal names an agent, never a person. One on the person's own grant is written here as its record would look.
    const { writeLiveRightsLedger } = await import("../../auth/src/live-rights-records.js"), { captureGrantOccurrence } = await import("../../auth/src/managed-parent-admission.js");
    const cutFrom = holds(["spawn", "artifacts"]).lifecycleUid!, baseOccurrence = captureGrantOccurrence(ledger, { owner, actor: "cli", uid: cutFrom })!.grantOccurrence;
    const removals = (...capabilities: "artifacts"[]) => writeLiveRightsLedger(ledger, { v: 1, space, owner, actor: "cli", lifecycleUid: cutFrom, baseOccurrence, revision: 1, asks: [], receipts: [],
      grants: capabilities.map((capability) => ({ id: "a".repeat(32), approver: owner, approverActor: "cli", approverLifecycleUid: cutFrom, rights: [{ kind: "capability", capability }], revision: 1, grantedAt: Date.now(), effect: "restriction" })) });
    removals("artifacts"); const cut = await teamed(cutFrom, report);
    removals(); const uncut = await teamed(cutFrom, report);
    check("a live removal of the person's files takes them from the team's agent at its next start (control: the same grant without the removal)",
      cut[0] === "spawn" && /they hold none now/.test(cut[1]) && uncut.join() === "spawn,artifacts,", { cut, uncut });
    // A workflow's helper: the lesser of what the run's admission records and what the starter holds now.
    const inRun = (actor: string, scope?: string[], asked?: string[]) => launch.runFileCapability({ caller: { owner, actor, uid: mintLifecycleUid() }, ...(scope ? { delegation: { scope, allowSubscribe: [], allowPublish: [] } } : {}) } as RunAdmission, { kind: "exempt" }, { enabled: false }, asked);
    const run = { both: await inRun("files_all", report), admittedLess: await inRun("files_all", open), holdsLess: await inRun("files_open", report), lost: await inRun("files_none", report), never: await inRun("files_all", ["spawn"]), unrecorded: await inRun("files_all"), person: await inRun("cli", report) };
    check("a workflow's helper on a signed-in mesh gets what its run's starter held at the start and still holds",
      run.both === "artifacts" && run.person === "artifacts" && run.admittedLess === "artifacts-read" && run.holdsLess === "artifacts-read" && [run.lost, run.never, run.unrecorded].every((r) => r === undefined), run);
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = { owner, agentBearerExchangeUrl: "https://nowhere.example.test" };
    const hostedRun = { agent: await inRun("files_unknown", open), person: await inRun("cli", report) };
    const less = { opening: await inRun("files_unknown", report, open), none: await inRun("files_unknown", report, []), more: await inRun("files_unknown", open, report), never: await inRun("files_unknown", ["spawn"], report) };
    (U.mgr as unknown as { config: { remoteAuthority?: unknown } }).config.remoteAuthority = undefined;
    check("on a hosted one it asks for what the admission records of an agent, and gives a person's helper none where their grant cannot be read", hostedRun.agent === "artifacts-read" && hostedRun.person === undefined, hostedRun);
    check("and the run may ask for less than the admission, never for more", less.opening === "artifacts-read" && less.none === undefined && less.more === "artifacts-read" && less.never === undefined, less);
    // A run spawns under its own derived driver, and saves for the caller it was admitted for, so the
    // copy belongs to the run's starter, whose catalog reads then find it. The host stands in for a
    // run this manager drives: it maps the driver to the starter and holds no admission, which a
    // user-auth spawn does not read.
    const driver = runDriverCaller("smokerun", owner);
    const runUid = mintLifecycleUid();
    (U.mgr as unknown as { provisionUserAgent: (name: string) => Promise<unknown> }).provisionUserAgent = async (name: string) => ({
      owner,
      lifecycleUid: runUid,
      files: agentLifecycleSecretFilePaths(root, space, name, runUid),
      launch: { owner, actor: name, sentinelCredsPath: join(root, "sentinel.creds"), bearerCmd: ["true"] },
    });
    const hosting = U.mgr as unknown as { runHosting?: unknown };
    hosting.runHosting = {
      admittedCaller: (c: EpCaller) => c.owner === driver.owner && c.actor === driver.actor && c.uid === driver.uid ? { owner, actor: "parent", uid: mintLifecycleUid() } : undefined,
      runAdmission: () => undefined,
    };
    const runSaved = await U.mgr.startAgent({ name: "run_saved", agent: "smoke-inline", events: false, persona: { prompt: "x", save: true } }, principalKey(driver.owner, driver.actor).key, undefined, driver);
    hosting.runHosting = undefined;
    check("control: the run's spawn starts and saves its persona", okData(runSaved)?.lifecycleUid === runUid && existsSync(definedPath("run_saved")), runSaved);
    const runCopy = existsSync(definedPath("run_saved")) ? loadAgentFile(definedPath("run_saved")) : undefined;
    check("a run's saved persona is owned by the run's starter, not by the run's driver", runCopy?.owner === spawner, runCopy?.owner);
    U.seats.get("run_saved")?.exit();
    await until(() => seatOf(U.M, "run_saved") === undefined);
  }
} finally {
  await stopBroker();
  rmSync(scratch, { recursive: true, force: true });
}

console.log(`\nSPAWN-INLINE-PERSONA SMOKE ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
