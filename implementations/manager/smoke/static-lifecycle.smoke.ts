/**
 * STATIC §13.1 LIFECYCLE smoke (control-surface P2 slice 1, Unit B) — proves BY EXECUTION, over a
 * real JWT broker with real provisioning and real key-pinned `lifecycle-executor` credentials
 * (fake runtime: nothing launches), the static executor's durable behavior:
 *
 *  1. ACTIVATION (F3/F4): a static spawn persists the durable outer intent (slot row, phase
 *     `provisioning`) and drives the SHARED activation saga — after spawn the slot is `active`
 *     at the incarnation's uid, the head `lifecycle.local.<nkey>` is active (PRINCIPAL-keyed:
 *     the wire authority coordinate is the nkey, never the alias — F5-bind), the uid is
 *     reserved, the gate is open @gen1, and the credential is LEDGERED (`cred.<uid>.<credId>`,
 *     state active) with a BOUNDED exp (F5(b)) before it was materialized.
 *  2. F5(a) membership gate: a live managed principal passes; a terminalizing, retiring, or
 *     retired incarnation's principal is refused; an unknown principal is not claimed.
 *  3. F5(b) renewal: the manager push-remints the SAME identity with a fresh bounded exp — a
 *     second ledger row appears, the file re-signs for the same nkey — and renewal REFUSES once
 *     the lifecycle is terminalizing. On a clock moved forward, a renewal shortly before the
 *     generation's 30-day horizon is capped at it, and none is minted at it (SPEC 13.15).
 *  4. TERMINAL (F1, the (b2) order): despawn drives freeze -> head retiring -> B1 revoke (ALL
 *     ledger rows, incl. renewals) -> cleanup -> gate retired (op-pinned) -> head retired ->
 *     slot retired -> alias free; the retiring hold gates same-name reuse meanwhile.
 *  5. Same-name respawn after the terminal: a FRESH uid, the slot CASed over the retired row,
 *     the predecessor's gate/head stay terminally retired (never reused).
 *  6. F3 rollback: a spawn that throws AFTER activation (buildLaunch) drives the exact-op static
 *     terminal — no active orphan survives.
 *  7. RECONCILE (boot sweep): an active slot with no live process is terminalized by
 *     reconcileStaticLifecycles (no active orphan across manager restarts). A ledgerless
 *     orphan (never minted) retires without a broker eviction. A ledgered orphan whose
 *     eviction is unverified stays terminalizing so the alias cannot land in two owners.
 *
 * Run: pnpm smoke:static-lifecycle   (needs nats-server + node on PATH; boots its own broker)
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { connect } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { Manager } from "../src/manager.js";
import {
  createSpaceAuth,
  registry,
  mintCreds,
  newIdentity,
  principalKey,
  setupSpaceStreams,
  standaloneConnectOpts,
  DEV_OWNER,
  mintLifecycleUid,
  recordsBucket,
  RECORD_KINDS,
  recordSpecKey,
  epAuthBucket,
  credRowKey,
  parseLedgerRow,
  headCandidate,
  gateObserve,
  inspectCredHealth,
  credsClaims,
  idFromCreds,
  issuedHorizon,
  STANDING_RENEWABLE_TTL_SEC,
  STATIC_GENERATION_HORIZON_SEC,
  type Connector,
  type LaunchSpec,
  type AgentHandle,
  type Presence,
  type CredentialLedgerRow,
  type LifecycleMapping,
  type EpGateRow,
  type StaticManagedSlotRow,
  type EvictionResult,
} from "@cotal-ai/core";
import { workspaceSecretStore } from "@cotal-ai/workspace";
import {
  staticLifecycleTransport,
  readStaticSlot,
  activateStaticLifecycle,
  casStaticSlot,
  recordSlotCredential,
  appendStaticCredentialRow,
  runStaticTerminal,
} from "../src/static-lifecycle.js";
import { bootBroker } from "./_boot-broker.js";
import { requestDeliveryAdminZeroMemberships } from "./_fake-delivery-admin.js";
import { readSeatRecord, removeSeatRecord, seatRecordPath, writeSeatRecord } from "../src/resume.js";

let failures = 0;
let ran = 0;
/**
 * How many assertions this suite intends to run. Declared, and enforced at the bottom.
 *
 * A private failure counter is honest about assertions that RAN and BLIND to assertions that never
 * ran: skip a block, return early, or lose one to a conditional, and the suite prints OK and exits 0
 * with nothing in its output different except the number of ✓ lines — a number it never emitted, so
 * nobody was counting. One assertion here IS conditional (the crashed-spawn head/gate check, under
 * `if (cSlot)`), so a slot that failed to materialize silently removes a proof rather than failing.
 *
 * THIS NUMBER IS INTENT, NOT A MEASUREMENT. Do NOT update it to match a run that came in lower —
 * that reconciles the claim to the symptom and deletes the only evidence a proof went missing. A
 * shortfall means an assertion stopped executing; find out which one and why. The number moves ONLY
 * when a `check` is deliberately added or removed, because completeness is something only this
 * suite knows, so it has to be the thing that says it.
 */
const EXPECTED_CHECKS = 78;
function check(label: string, cond: boolean, extra?: unknown): void {
  console.log(`${cond ? "✓" : "✗"} ${label}${cond ? "" : ` — ${JSON.stringify(extra) ?? ""}`}`);
  ran++;
  if (!cond) failures++;
}
const retireOpId = (uid: string): string => createHash("sha256").update(`retire:${uid}`).digest("hex").slice(0, 26);
async function until(cond: () => Promise<boolean> | boolean, ms: number, what: string): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() > deadline) {
      console.log(`… timed out waiting for ${what}`);
      return false;
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

const space = `static-lifecycle-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const { servers: SERVERS, stop: stopBroker } = await bootBroker(auth);

const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-static-lifecycle-ws-"));
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
for (const alias of ["worker", "crashy", "legacy"])
  writeFileSync(
    join(workspaceRoot, ".cotal", "agents", `${alias}.md`),
    `---\nname: ${alias}\nrole: worker\nsubscribe: [general]\nallowSubscribe: [general]\nallowPublish: [general]\n---\nbody\n`,
  );

const mgr = new Manager({ space, servers: SERVERS, runtime: "pty", workspaceRoot });
(mgr as unknown as { auth: unknown }).auth = auth;
const fakeSession = { cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {}, onExit: () => () => {}, write: () => {}, resize: () => {} };
const fakeHandle = (name: string): AgentHandle => {
  let running = true;
  return { name, kind: "fake", status: () => running ? "running" : "exited", stop: () => { running = false; }, waitForExit: async () => { running = false; }, interrupt: () => {}, attach: () => fakeSession };
};
(mgr as unknown as { runtime: { kind: string; spawn: (n: string, s: LaunchSpec) => AgentHandle; reap: (locator: string) => Promise<void> } }).runtime = { kind: "fake", spawn: (name) => fakeHandle(name), reap: async () => {} };
(mgr as unknown as { ep: Record<string, unknown> }).ep = {
  ref: () => ({ id: "smoke-mgr" }),
  on: () => {},
  off: () => {},
  waitForPresenceSnapshot: () => Promise.resolve(),
  requestDeliveryAdmin: requestDeliveryAdminZeroMemberships,
  getRoster: (): Presence[] =>
    [...(mgr as unknown as { agents: Map<string, { id: string; name: string; lifecycleUid: string }> }).agents.values()].map(
      (a): Presence => ({ card: { id: principalKey(DEV_OWNER, a.id).key, name: a.name, role: "worker", kind: "agent", description: "", tags: [] }, status: "idle", lifecycleUid: a.lifecycleUid, ts: 0 }),
    ),
};

let crashLaunch = false;
let instanceRoutes = true;
const con: Connector = {
  kind: "connector",
  name: "smoke-sl",
  get staticManagerInstanceRoutes(): true | undefined { return instanceRoutes ? true : undefined; },
  requires: ["node"],
  buildLaunch: () => {
    if (crashLaunch) throw new Error("smoke: injected buildLaunch crash");
    return { command: "true", args: [], env: {} };
  },
};
registry.register(con);

const M = mgr as unknown as {
  managerInstanceId: string;
  agents: Map<string, { id: string; name: string; lifecycleUid: string; terminalizing?: boolean; secretPaths?: { creds?: string }; seed?: string; seatHome?: string; launch: { staticManagerInstanceRoutes?: true } }>;
  lifecycleMembershipRefusal: (caller: string) => string | undefined;
  renewManagedStaticCred: (a: unknown) => Promise<void>;
  reconcileStaticLifecycles: (postAdoption?: boolean) => Promise<void>;
  retirement: {
    retiring: Map<string, { target: { lifecycleUid: string } }>;
    retiredPrincipals: Set<string>;
    deprovision: (a: { id: string; name: string; lifecycleUid: string; secretPaths?: { creds?: string } }) => Promise<void>;
  };
  namesCapacity: {
    freeSlot: (a: unknown, floor: boolean, cause: import("../src/manager.js").FreeSlotCause) => void;
  };
};
M.managerInstanceId = "m".repeat(26);

// The real delivery-admin executor is covered by the restart/eviction suites. This lifecycle suite
// grades the terminal's use of the seam and its ordering. Default verified-gone keeps existing cells
// on their intended state-machine subject; the orphan cell below flips it false first.
let evictionVerified = true;
let evictionCalls: string[] = [];
(mgr as unknown as { staticLifecycleEvict?: (principal: string) => Promise<EvictionResult> }).staticLifecycleEvict = async (principal) => {
  evictionCalls.push(principal);
  return { principal, kicked: evictionVerified ? 2 : 0, remaining: evictionVerified ? 0 : 1, scanComplete: true, verifiedGone: evictionVerified };
};

/** Durable-state reader: slot rows ride a provisioner cred (keyed direct-get on `mgrslot.>`);
 *  head/gate/cred rows ride a per-lifecycle `lifecycle-executor` cred (the same key-pinned
 *  profile the manager uses — the reads themselves prove the pin covers the executor's needs). */
async function readState(alias: string, actor: string, uid: string): Promise<{
  slot?: StaticManagedSlotRow;
  head?: LifecycleMapping;
  gate?: EpGateRow;
  credRows: CredentialLedgerRow[];
}> {
  const creds = await mintCreds(auth, newIdentity(), "lifecycle-executor", {
    lifecycleExecutor: { owner: DEV_OWNER, actor, lifecycleUid: uid, alias },
  });
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try {
    const kvm = new Kvm(nc);
    const t = staticLifecycleTransport(await kvm.open(recordsBucket(space)), await kvm.open(epAuthBucket(space)));
    const slot = await readStaticSlot(t, DEV_OWNER, alias);
    const head = await headCandidate(t, DEV_OWNER, actor);
    const gate = await gateObserve(t, uid);
    const credRows: CredentialLedgerRow[] = [];
    for (const id of slot?.row.credentialIds ?? []) {
      const e = await t.getAuth(credRowKey(uid, id));
      if (e !== undefined) credRows.push(parseLedgerRow(e.value, credRowKey(uid, id)));
    }
    return { slot: slot?.row, head: head?.mapping, gate: gate?.row, credRows };
  } finally {
    await nc.drain().catch(() => nc.close());
  }
}

async function readSlotOnly(alias: string): Promise<StaticManagedSlotRow | undefined> {
  const creds = await mintCreds(auth, newIdentity(), "provisioner");
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try {
    const kvm = new Kvm(nc);
    const t = staticLifecycleTransport(await kvm.open(recordsBucket(space)), await kvm.open(recordsBucket(space)));
    return (await readStaticSlot(t, DEV_OWNER, alias))?.row;
  } finally {
    await nc.drain().catch(() => nc.close());
  }
}

async function readLifecycleAudit(actor: string, uid: string): Promise<Record<string, unknown> | undefined> {
  const creds = await mintCreds(auth, newIdentity(), "lifecycle-executor", { lifecycleExecutor: { owner: DEV_OWNER, actor, lifecycleUid: uid, alias: "worker" } });
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try {
    const e = await (await new Kvm(nc).open(recordsBucket(space))).get(recordSpecKey(RECORD_KINDS.lifecycle, [DEV_OWNER, actor, uid]));
    return e ? JSON.parse(new TextDecoder().decode(e.value)) as Record<string, unknown> : undefined;
  } finally { await nc.drain().catch(() => nc.close()); }
}

async function plantActiveOrphan(alias: string, actor: string, uid: string, ledger: boolean): Promise<void> {
  const creds = await mintCreds(auth, newIdentity(), "lifecycle-executor", {
    lifecycleExecutor: { owner: DEV_OWNER, actor, lifecycleUid: uid, alias },
  });
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try {
    const kvm = new Kvm(nc);
    const t = staticLifecycleTransport(await kvm.open(recordsBucket(space)), await kvm.open(epAuthBucket(space)));
    await activateStaticLifecycle(t, { owner: DEV_OWNER, alias, actor, lifecycleUid: uid, managerInstance: "smoke", ownerInstanceId: M.managerInstanceId });
    if (ledger) {
      const credentialId = `cred-${alias}`;
      await recordSlotCredential(t, DEV_OWNER, alias, uid, credentialId);
      await appendStaticCredentialRow(t, {
        lifecycleUid: uid,
        credentialId,
        holderPrincipal: principalKey(DEV_OWNER, actor).key,
        exp: Math.floor(Date.now() / 1000) + 3600,
      });
    }
    const slot = await readStaticSlot(t, DEV_OWNER, alias);
    await casStaticSlot(t, { ...slot!.row, phase: "active" }, slot!.revision);
  } finally {
    await nc.drain().catch(() => nc.close());
  }
}

/** Plant a live static incarnation, latch it to `terminalizing` (optionally with the durable
 *  `cleanupComplete` marker already set, modelling a crash AFTER cleanup finished but BEFORE the
 *  `retired` CAS), then drive `runStaticTerminal` as a resume would — counting how many times the
 *  footprint cleanup hook actually runs. Returns the cleanup-call count and the final slot. */
async function driveTerminalDirect(
  alias: string,
  opts: { preMarkedCleanupComplete: boolean },
): Promise<{ cleanupCalls: number; slot?: StaticManagedSlotRow }> {
  const id = newIdentity();
  const actor = id.id;
  const uid = mintLifecycleUid();
  const opId = retireOpId(uid);
  let cleanupCalls = 0;
  const creds = await mintCreds(auth, newIdentity(), "lifecycle-executor", {
    lifecycleExecutor: { owner: DEV_OWNER, actor, lifecycleUid: uid, alias },
  });
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  try {
    const kvm = new Kvm(nc);
    const t = staticLifecycleTransport(await kvm.open(recordsBucket(space)), await kvm.open(epAuthBucket(space)));
    await activateStaticLifecycle(t, { owner: DEV_OWNER, alias, actor, lifecycleUid: uid, managerInstance: "smoke", ownerInstanceId: M.managerInstanceId });
    const credentialId = `cred-${alias}`;
    await recordSlotCredential(t, DEV_OWNER, alias, uid, credentialId);
    await appendStaticCredentialRow(t, { lifecycleUid: uid, credentialId, holderPrincipal: principalKey(DEV_OWNER, actor).key, exp: Math.floor(Date.now() / 1000) + 3600 });
    // Latch the crashed-terminal shape: `terminalizing`, with the marker pre-set for the world-3 case.
    const planted = await readStaticSlot(t, DEV_OWNER, alias);
    await casStaticSlot(t, { ...planted!.row, phase: "terminalizing", ...(opts.preMarkedCleanupComplete ? { cleanupComplete: true } : {}) }, planted!.revision);
    await runStaticTerminal(
      t,
      { owner: DEV_OWNER, alias, actor, lifecycleUid: uid, opId, managerInstance: "smoke", managerProcessUid: "smoke-proc" },
      { cleanup: async () => { cleanupCalls++; }, evict: async (principal) => ({ principal, kicked: 1, remaining: 0, scanComplete: true, verifiedGone: true }), log: () => {} },
    );
    return { cleanupCalls, slot: (await readStaticSlot(t, DEV_OWNER, alias))?.row };
  } finally {
    await nc.drain().catch(() => nc.close());
  }
}

async function seatRecordCases(): Promise<void> {
  const fileFor = (name: string) => seatRecordPath(workspaceRoot, space, name);
  mkdirSync(join(fileFor("fixture"), ".."), { recursive: true });
  const released = readFileSync(new URL("./fixtures/seat-record-v1-0.185.3.json", import.meta.url), "utf8");
  const releasedRecord = JSON.parse(released);
  const releasedPath = seatRecordPath(workspaceRoot, releasedRecord.agent.space, releasedRecord.agent.name);
  mkdirSync(join(releasedPath, ".."), { recursive: true });
  writeFileSync(releasedPath, released);
  const upgraded = readSeatRecord(workspaceRoot, releasedRecord.agent.space, releasedRecord.agent.name);
  if (upgraded?.version !== "cotal-seat-record/v1") throw new Error("released fixture must read as v1");
  const { state, ...v1Fields } = upgraded;
  writeSeatRecord(workspaceRoot, v1Fields);
  const downgraded = readFileSync(releasedPath, "utf8");
  check("a v1-only store from v0.185.3 reads as live and unlinked and rewrites the released form unchanged",
    state === "live" && upgraded.agentUid === undefined && isDeepStrictEqual(v1Fields, releasedRecord) &&
    isDeepStrictEqual(JSON.parse(downgraded), releasedRecord) && downgraded === released);
  const sleep = { at: 1000, sessionId: "session", reopen: true };
  const cases = [
    { alias: "seat-v1", fields: { version: "cotal-seat-record/v1" }, phase: "retired", remove: true },
    { alias: "seat-v1-damaged", fields: { version: "cotal-seat-record/v1", crashes: ["bad"] }, phase: "retired", invalid: "crashes.0:" },
    { alias: "seat-live", fields: { state: "live" }, phase: "retired", remove: true },
    { alias: "seat-asleep", fields: { state: "asleep", sleep }, phase: "active" },
    { alias: "seat-waking", fields: { state: "waking", sleep }, phase: "active" },
    { alias: "seat-waking-incomplete", fields: { state: "waking" }, phase: "active", invalid: "sleep:" },
    { alias: "seat-ended", fields: { state: "ended" }, phase: "retired" },
    { alias: "seat-version", fields: { version: "cotal-seat-record/v3", state: "asleep", sleep }, phase: "active", invalid: "unsupported version" },
    { alias: "seat-state", fields: { state: "unknown" }, phase: "active", invalid: "state:" },
    { alias: "seat-contradiction", fields: { state: "live", sleep }, phase: "active", invalid: "sleep:" },
    { alias: "seat-nested", fields: { state: "live" }, phase: "active", invalid: "agent.identity:" },
    { alias: "seat-extra", fields: { state: "live", unexpected: true }, phase: "active", invalid: "unexpected" },
    { alias: "seat-paused-digest", fields: { state: "asleep", sleep: { ...sleep, reopen: false, sessionDigest: "a".repeat(64) } }, phase: "active", invalid: "sleep.sessionDigest:" },
    { alias: "seat-linked", fields: { state: "live", agentUid: `ag_${"a".repeat(26)}` }, phase: "active" },
    { alias: "seat-other", fields: { state: "asleep", sleep }, phase: "retired" },
  ] as const;
  const fixtures = [];
  for (const cell of cases) {
    const actor = newIdentity().id;
    const uid = mintLifecycleUid();
    await plantActiveOrphan(cell.alias, actor, uid, false);
    const agentUid = `ag_${"a".repeat(26)}`;
    const agent = {
      space, name: cell.alias,
      identity: { mode: "static" as const, id: actor, lifecycleUid: cell.alias === "seat-other" ? mintLifecycleUid() : uid,
        credential: { kind: "file" as const, path: "/unused", sha256: "a".repeat(64) },
        ...(cell.alias === "seat-nested" ? { agentUid } : {}) },
      launch: { connector: "smoke-sl", runtime: "fake", cwd: workspaceRoot,
        source: { kind: "persona" as const, ref: cell.alias, configPath: "/unused", configSha256: "a".repeat(64) }, allowSubscribe: [], events: false },
      dependencies: [], spawner: "operator", startedAt: "2026-01-01T00:00:00Z",
    };
    const v1 = { version: "cotal-seat-record/v1" as const, instanceId: M.managerInstanceId, crashes: [], agent };
    const bytes = JSON.stringify({ ...v1, version: "cotal-seat-record/v2", ...cell.fields });
    writeFileSync(fileFor(cell.alias), bytes);
    fixtures.push({ cell, uid, bytes, v1 });
  }
  await M.reconcileStaticLifecycles();
  for (const { cell, uid, bytes } of fixtures) {
    const slot = await readSlotOnly(cell.alias);
    let parsed: ReturnType<typeof readSeatRecord>;
    let error = "";
    try { parsed = readSeatRecord(workspaceRoot, space, cell.alias); } catch (e) { error = String(e); }
    const invalid = "invalid" in cell ? cell.invalid : undefined;
    check(`${cell.alias} decodes or holds as specified, never starts a child, and leaves the expected slot phase`,
      slot?.phase === cell.phase && slot.lifecycleUid === uid && !M.agents.has(cell.alias) &&
      (invalid ? error.includes(invalid) && error.includes(fileFor(cell.alias)) : !error && (parsed === undefined ? "remove" in cell : parsed.state === ("state" in cell.fields ? cell.fields.state : "live"))) &&
      ("remove" in cell ? !existsSync(fileFor(cell.alias)) : readFileSync(fileFor(cell.alias), "utf8") === bytes), { slot, error });
  }
  const asleep = fixtures.find(({ cell }) => cell.alias === "seat-asleep")!;
  const foreign = fixtures.find(({ cell }) => cell.alias === "seat-other")!;
  const alias = "seat-post-other";
  const actor = newIdentity().id;
  const uid = mintLifecycleUid();
  await plantActiveOrphan(alias, actor, uid, false);
  const record = JSON.parse(foreign.bytes);
  writeFileSync(fileFor(alias), JSON.stringify({ ...record, agent: { ...record.agent, name: alias, identity: { ...record.agent.identity, id: actor } } }));
  await M.reconcileStaticLifecycles(true);
  check("post-adoption sweep keeps the exact asleep lifecycle active", (await readSlotOnly(asleep.cell.alias))?.phase === "active" && !M.agents.has(asleep.cell.alias));
  check("post-adoption sweep retires a slot despite an asleep record for another lifecycle", (await readSlotOnly(alias))?.phase === "retired" && !M.agents.has(alias));
  const held = fixtures.find(({ cell }) => cell.alias === "seat-contradiction")!;
  try { removeSeatRecord(workspaceRoot, space, held.cell.alias, held.uid); } catch { /* held */ }
  check("cleanup leaves a contradictory seat record byte-for-byte", readFileSync(fileFor(held.cell.alias), "utf8") === held.bytes);
  let heldWrite = "";
  try { writeSeatRecord(workspaceRoot, held.v1); } catch (e) { heldWrite = String(e); }
  check("the v1 writer holds an unlinked v2 live record with a sleep member and keeps its bytes",
    heldWrite.includes(fileFor(held.cell.alias)) && heldWrite.includes("sleep:") && readFileSync(fileFor(held.cell.alias), "utf8") === held.bytes);
  const live = fixtures.find(({ cell }) => cell.alias === "seat-live")!;
  const livePath = fileFor(live.cell.alias);
  writeFileSync(livePath, JSON.stringify({ ...live.v1, version: "cotal-seat-record/v2", state: "live", crashes: [1] }));
  writeSeatRecord(workspaceRoot, { ...live.v1, crashes: [2, 3] });
  const refreshed = readSeatRecord(workspaceRoot, space, live.cell.alias);
  check("a live v2 refresh can change crash history when it keeps every member",
    refreshed?.version === "cotal-seat-record/v1" && isDeepStrictEqual(refreshed.crashes, [2, 3]));
  const liveBytes = JSON.stringify({ ...live.v1, version: "cotal-seat-record/v2", state: "live",
    agent: { ...live.v1.agent, launch: { ...live.v1.agent.launch, eventPayloads: false } } });
  writeFileSync(livePath, liveBytes);
  const current = readSeatRecord(workspaceRoot, space, live.cell.alias);
  let lossyWrite = "";
  try { writeSeatRecord(workspaceRoot, live.v1); } catch (e) { lossyWrite = String(e); }
  check("the v1 writer refuses to drop an explicit retained field from a valid unlinked live v2 record",
    current?.version === "cotal-seat-record/v2" && current.state === "live" && current.agentUid === undefined && current.agent.launch.eventPayloads === false &&
    lossyWrite.includes(livePath) && lossyWrite.includes("would drop a retained field") && readFileSync(livePath, "utf8") === liveBytes);
  check("post-adoption sweep still holds an unsupported version", (await readSlotOnly("seat-version"))?.phase === "active");
  check("post-adoption sweep still holds an unsupported state", (await readSlotOnly("seat-state"))?.phase === "active");
  check("post-adoption sweep still holds a live record with an unverified agent ID", (await readSlotOnly("seat-linked"))?.phase === "active");
  const damaged = fixtures.find(({ cell }) => cell.alias === "seat-v1-damaged")!;
  removeSeatRecord(workspaceRoot, space, damaged.cell.alias, damaged.uid);
  check("cleanup removes a malformed v1 seat record", !existsSync(fileFor(damaged.cell.alias)));
}

try {
  await setupSpaceStreams({ servers: SERVERS, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });

  // ── 1. Activation: durable identity + bounded ledgered credential ─────────
  const spawnA = await mgr.startAgent({ name: "worker", agent: "smoke-sl", events: false });
  check("spawn A succeeds", spawnA.ok === true, spawnA);
  const uidA = spawnA.ok ? (spawnA.data as { lifecycleUid: string }).lifecycleUid : "";
  const managedA = M.agents.get("worker")!;
  const idA = managedA.id;
  const principalA = principalKey(DEV_OWNER, idA).key;
  const s1 = await readState("worker", idA, uidA);
  check("slot is ACTIVE at A's uid with the nkey as actor (F4: authority = incarnation, alias = routing)", s1.slot?.phase === "active" && s1.slot?.lifecycleUid === uidA && s1.slot?.actor === idA && s1.slot?.alias === "worker", s1.slot);
  check("head lifecycle.local.<nkey> is ACTIVE at A's uid, epoch 1 (principal-keyed head)", s1.head?.state === "active" && s1.head?.lifecycleUid === uidA && s1.head?.processEpoch === 1, s1.head);
  check("issuance gate is OPEN @gen1 (activation reopened LAST)", s1.gate?.state === "open" && s1.gate?.generation === 1, s1.gate);
  check("ONE ledger row, ACTIVE, holder = A's wire principal (ledgered before materialization)", s1.credRows.length === 1 && s1.credRows[0].state === "active" && s1.credRows[0].holderPrincipal === principalA, s1.credRows);
  const credsPathA = managedA.secretPaths?.creds;
  const storedA = credsPathA ? await workspaceSecretStore(workspaceRoot).get(`auth/creds/${credsPathA.split("/").slice(-1)[0]}`) : undefined;
  const fileHealth = credsPathA && existsSync(credsPathA) ? inspectCredHealth((await import("node:fs")).readFileSync(credsPathA, "utf8")) : { state: "unreadable" as const };
  void storedA;
  check("A's credential is BOUNDED (exp set, within the managed TTL) — F5(b)", fileHealth.state === "healthy" && (fileHealth.exp ?? 0) <= Math.floor(Date.now() / 1000) + STANDING_RENEWABLE_TTL_SEC + 60, fileHealth);
  check("ledger row exp equals the JWT exp", s1.credRows[0]?.exp === fileHealth.exp, { row: s1.credRows[0]?.exp, jwt: fileHealth.exp });

  // ── 2. F5(a) membership gate ───────────────────────────────────────────────
  check("live managed principal PASSES the membership gate", M.lifecycleMembershipRefusal(principalA) === undefined);
  check("an unknown principal is NOT claimed by the gate (operator instruments keep tier authority)", M.lifecycleMembershipRefusal(principalKey(DEV_OWNER, "UNKNOWNNKEY").key) === undefined);
  managedA.terminalizing = true;
  check("a TERMINALIZING principal is refused (the latch)", typeof M.lifecycleMembershipRefusal(principalA) === "string");
  managedA.terminalizing = false;

  // ── 3. F5(b) renewal ───────────────────────────────────────────────────────
  const beforeRenew = credsPathA ? (await import("node:fs")).readFileSync(credsPathA, "utf8") : "";
  const beforeRenewRows = credsClaims(beforeRenew).nats?.pub?.allow ?? [];
  check("a new known-capable seat is issued instance-only self routes",
    beforeRenewRows.some((row) => row.includes(`.ep.v1.inst.manager.${M.managerInstanceId}.turn-pending.self.`)) &&
    !beforeRenewRows.some((row) => row.includes(".ep.v1.one.manager.turn-pending.self.")), beforeRenewRows);
  // JWT iat/exp are second-granular: a renewal in the SAME second as the mint is byte-identical
  // (same jti) and idempotently no-ops. Step past the second boundary so the renewal is real.
  await new Promise((r) => setTimeout(r, 1100));
  await M.renewManagedStaticCred(managedA);
  const s3 = await readState("worker", idA, uidA);
  check("renewal appended a SECOND active ledger row (same uid family)", s3.credRows.length === 2 && s3.credRows.every((r) => r.state === "active"), s3.credRows.map((r) => r.state));
  const afterRenew = credsPathA ? (await import("node:fs")).readFileSync(credsPathA, "utf8") : "";
  check("renewal re-signed the file for the SAME nkey identity", afterRenew !== beforeRenew && idFromCreds(afterRenew) === idA, { same: afterRenew === beforeRenew });
  const afterRenewRows = credsClaims(afterRenew).nats?.pub?.allow ?? [];
  check("a known-capable seat renewal retains instance-only self routes",
    afterRenewRows.some((row) => row.includes(`.ep.v1.inst.manager.${M.managerInstanceId}.turn-pending.self.`)) &&
    !afterRenewRows.some((row) => row.includes(".ep.v1.one.manager.turn-pending.self.")), afterRenewRows);
  const launcher = M.managerInstanceId;
  M.managerInstanceId = "n".repeat(26);
  let movedRefusal = "";
  await M.renewManagedStaticCred(managedA).catch((e: unknown) => { movedRefusal = (e as Error).message; });
  check("renewal by another Manager instance is refused as a changed ceiling", /different ceiling/.test(movedRefusal), movedRefusal);
  M.managerInstanceId = launcher;
  managedA.launch.staticManagerInstanceRoutes = undefined;
  await new Promise((r) => setTimeout(r, 1100));
  await M.renewManagedStaticCred(managedA);
  const pinnedLegacyRows = credsClaims(credsPathA ? readFileSync(credsPathA, "utf8") : "").nats?.pub?.allow ?? [];
  check("an old record preserves the instance-only shape it was issued with",
    pinnedLegacyRows.some((row) => row.includes(`.ep.v1.inst.manager.${M.managerInstanceId}.turn-pending.self.`)) &&
    !pinnedLegacyRows.some((row) => row.includes(".ep.v1.one.manager.turn-pending.self.")), pinnedLegacyRows);
  managedA.launch.staticManagerInstanceRoutes = true;
  instanceRoutes = false;
  const legacySpawn = await mgr.startAgent({ name: "legacy", agent: "smoke-sl", events: false });
  const legacyManaged = M.agents.get("legacy")!;
  const legacyPath = legacyManaged.secretPaths?.creds;
  const legacyBeforeRows = credsClaims(legacyPath ? readFileSync(legacyPath, "utf8") : "").nats?.pub?.allow ?? [];
  await new Promise((r) => setTimeout(r, 1100));
  await M.renewManagedStaticCred(legacyManaged);
  const legacyAfterRows = credsClaims(legacyPath ? readFileSync(legacyPath, "utf8") : "").nats?.pub?.allow ?? [];
  check("an unknown-support seat keeps its class-only shape on renewal",
    legacySpawn.ok && legacyManaged.launch.staticManagerInstanceRoutes === undefined &&
    legacyBeforeRows.some((row) => row.includes(".ep.v1.one.manager.turn-pending.self.")) &&
    legacyAfterRows.some((row) => row.includes(".ep.v1.one.manager.turn-pending.self.")) &&
    !legacyAfterRows.some((row) => row.includes(`.ep.v1.inst.manager.${M.managerInstanceId}.turn-pending.self.`)), legacyAfterRows);
  legacyManaged.launch.staticManagerInstanceRoutes = true;
  let flaggedClassRefusal = "";
  await M.renewManagedStaticCred(legacyManaged).catch((e: unknown) => { flaggedClassRefusal = (e as Error).message; });
  check("a flagged launch record cannot renew class-only evidence", /different ceiling/.test(flaggedClassRefusal), flaggedClassRefusal);
  legacyManaged.launch.staticManagerInstanceRoutes = undefined;
  instanceRoutes = true;
  M.namesCapacity.freeSlot(legacyManaged, false, "process-exit");
  const legacySettled = await until(async () => !M.retirement.retiring.has("legacy"), 30_000, "the legacy seat terminal");
  if (!legacySettled) throw new Error("the legacy seat terminal did not settle");
  managedA.terminalizing = true;
  let renewRefused = false;
  try {
    await M.renewManagedStaticCred(managedA);
  } catch {
    renewRefused = true;
  }
  check("renewal REFUSES once terminalizing (no mint after the terminal begins)", renewRefused);
  managedA.terminalizing = false;

  // The generation's horizon (SPEC 13.15), on this process's clock moved forward to it.
  const horizonA = issuedHorizon((managedA as unknown as { issued: { generation: string } }).issued.generation);
  const untilHorizon = horizonA - Math.floor(Date.now() / 1000);
  check("A's generation horizon is 30 days after its spawn", untilHorizon <= STATIC_GENERATION_HORIZON_SEC && untilHorizon > STATIC_GENERATION_HORIZON_SEC - 300, untilHorizon);
  const realNow = Date.now;
  let refusal = "";
  try {
    Date.now = () => (horizonA - 600) * 1000;
    await M.renewManagedStaticCred(managedA);
    const capped = credsPathA ? readFileSync(credsPathA, "utf8") : "";
    check("a renewal ten minutes before the horizon is capped at it", inspectCredHealth(capped, horizonA - 600).exp === horizonA, inspectCredHealth(capped, horizonA - 600));
    Date.now = () => horizonA * 1000;
    await M.renewManagedStaticCred(managedA).catch((e: unknown) => { refusal = e instanceof Error ? e.message : String(e); });
  } finally {
    Date.now = realNow;
  }
  check("no renewal is minted at the horizon, and the refusal says to respawn (#4942)", /reached its horizon .* respawn the agent .*#4942/.test(refusal), refusal);

  // ── 4. Terminal (F1) ───────────────────────────────────────────────────────
  // An overlong path produces a filesystem failure without depending on the runner's privileges.
  const seatHomes = join(workspaceRoot, ".cotal", "seat-homes");
  mkdirSync(seatHomes);
  const seatHome = join(seatHomes, "x".repeat(1024));
  managedA.seatHome = seatHome;
  const originalError = console.error;
  const errors: string[] = [];
  try {
    console.error = (...args: unknown[]) => { errors.push(args.join(" ")); };
    M.namesCapacity.freeSlot(managedA, false, "process-exit");
  } finally {
    console.error = originalError;
  }
  const cleanupReport = `could not remove the private seat home ${seatHome}: `;
  check("the manager reports the failed seat-home removal", errors.some((line) => line.startsWith(cleanupReport) && line.length > cleanupReport.length),
    errors.map((line) => line.slice(0, 180)));
  check("the name is HELD pending the static retirement (freeSlot -> retiring hold)", M.retirement.retiring.has("worker"));
  const settled = await until(async () => !M.retirement.retiring.has("worker"), 30_000, "the static terminal to clear the hold");
  check("the terminal completed and FREED the alias (hold cleared)", settled);
  const s4 = await readState("worker", idA, uidA);
  check("gate is terminally RETIRED under the retirement op (op-pinned recovery coordinate)", s4.gate?.state === "retired" && s4.gate?.op?.opId === retireOpId(uidA), s4.gate);
  check("head is RETIRED (terminal tail: gate first, head LAST)", s4.head?.state === "retired" && s4.head?.lifecycleUid === uidA, s4.head);
  check("ALL ledger rows are REVOKED — B1 covers renewals", s4.credRows.length === 4 && s4.credRows.every((r) => r.state === "revoked"), s4.credRows.map((r) => r.state));
  check("slot is RETIRED", s4.slot?.phase === "retired", s4.slot);
  check("A's creds file is gone (cleanup ran inside the barrier)", credsPathA !== undefined && !existsSync(credsPathA));
  check("the RETIRED principal is now refused at the control surface (F5(a))", typeof M.lifecycleMembershipRefusal(principalA) === "string");
  const auditA = await readLifecycleAudit(idA, uidA);
  const brokerA = auditA?.broker as Record<string, unknown> | undefined;
  check("terminal persisted queryable v1 broker eviction evidence before freeing the alias",
    auditA?.v === 1 && auditA.principal === principalA && auditA.alias === "worker" && auditA.lifecycleUid === uidA &&
      typeof auditA.managerInstance === "string" && typeof auditA.managerProcessUid === "string" && typeof auditA.timestamp === "string" &&
      brokerA?.kicked === 2 && brokerA.remaining === 0 && brokerA.scanComplete === true && brokerA.verifiedGone === true, auditA);

  // ── 5. Same-name respawn over the retired slot ─────────────────────────────
  const spawnB = await mgr.startAgent({ name: "worker", agent: "smoke-sl", events: false });
  check("same-name respawn AFTER the terminal succeeds", spawnB.ok === true, spawnB);
  const uidB = spawnB.ok ? (spawnB.data as { lifecycleUid: string }).lifecycleUid : "";
  const idB = M.agents.get("worker")!.id;
  check("successor holds a FRESH uid + FRESH incarnation principal", uidB !== uidA && idB !== idA, { uidA, uidB });
  const s5 = await readState("worker", idB, uidB);
  check("slot CASed over the retired row: ACTIVE at B's uid/actor", s5.slot?.phase === "active" && s5.slot?.lifecycleUid === uidB && s5.slot?.actor === idB, s5.slot);
  const s5a = await readState("worker", idA, uidA);
  check("predecessor's head/gate stay terminally retired (uid never reused)", s5a.head?.state === "retired" && s5a.gate?.state === "retired");

  // ── 6. F3 rollback: a crash AFTER activation drives the exact-op terminal ──
  crashLaunch = true;
  const spawnC = await mgr.startAgent({ name: "crashy", agent: "smoke-sl", events: false });
  crashLaunch = false;
  check("a spawn that throws at buildLaunch fails WITH the injected crash (not an earlier refusal)", spawnC.ok === false && /injected buildLaunch crash/.test(spawnC.error ?? ""), spawnC);
  const cSettled = await until(async () => (await readSlotOnly("crashy"))?.phase === "retired", 30_000, "the crashed spawn's rollback terminal");
  check("the crashed spawn's slot reached RETIRED (no active orphan — F3)", cSettled);
  const cSlot = await readSlotOnly("crashy");
  if (cSlot) {
    const sc = await readState("crashy", cSlot.actor, cSlot.lifecycleUid);
    check("the crashed spawn's head is RETIRED and its gate terminally retired", sc.head?.state === "retired" && sc.gate?.state === "retired", { head: sc.head?.state, gate: sc.gate?.state });
  }

  // ── 7. Reconcile: ledgerless-vacuous vs fail-closed holder ─────────────────
  const orphanId = newIdentity();
  const orphanUid = mintLifecycleUid();
  await plantActiveOrphan("orphan", orphanId.id, orphanUid, false);
  evictionVerified = false;
  evictionCalls = [];
  await M.reconcileStaticLifecycles();
  check("a ledgerless orphan retires without a broker eviction (vacuous SPEC 13.1 set)",
    (await readSlotOnly("orphan"))?.phase === "retired" && evictionCalls.length === 0,
    { slot: await readSlotOnly("orphan"), evictionCalls });

  const heldId = newIdentity();
  const heldUid = mintLifecycleUid();
  await plantActiveOrphan("heldorphan", heldId.id, heldUid, true);
  evictionVerified = false;
  evictionCalls = [];
  await M.reconcileStaticLifecycles();
  check("an unverified orphan eviction keeps the slot terminalizing (never frees the alias into two owners)",
    (await readSlotOnly("heldorphan"))?.phase === "terminalizing" && evictionCalls.includes(principalKey(DEV_OWNER, heldId.id).key),
    { slot: await readSlotOnly("heldorphan"), evictionCalls });
  evictionVerified = true;
  await M.reconcileStaticLifecycles();
  const oSettled = await until(async () => (await readSlotOnly("heldorphan"))?.phase === "retired", 30_000, "the ledgered orphan's reconcile terminal");
  check("reconcile terminalized the dead-but-active slot (no active orphan across restarts)", oSettled);
  check("the orphan's principal is refused at the control surface after reconcile", typeof M.lifecycleMembershipRefusal(principalKey(DEV_OWNER, heldId.id).key) === "string");
  check("the LIVE agent (worker B) survived the reconcile untouched", M.agents.get("worker")?.lifecycleUid === uidB && (await readSlotOnly("worker"))?.phase === "active");

  // ── 7b. F3 RESUME-PATH orphan (distsys/security4 CONDITIONAL @ 9e13648) ─────
  // A durable ACTIVE slot NOT backed by a live managed agent, present while a resume is pending.
  // The BOOT sweep must DEFER it (it might be adopted); the POST-ADOPTION sweep must terminalize
  // it (it was not) and seed retiredPrincipals so F5(a) refuses its copied JWT.
  const resOrphanId = newIdentity();
  const resOrphanUid = mintLifecycleUid();
  {
    const creds = await mintCreds(auth, newIdentity(), "lifecycle-executor", {
      lifecycleExecutor: { owner: DEV_OWNER, actor: resOrphanId.id, lifecycleUid: resOrphanUid, alias: "resorphan" },
    });
    const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
    try {
      const kvm = new Kvm(nc);
      const t = staticLifecycleTransport(await kvm.open(recordsBucket(space)), await kvm.open(epAuthBucket(space)));
      await activateStaticLifecycle(t, { owner: DEV_OWNER, alias: "resorphan", actor: resOrphanId.id, lifecycleUid: resOrphanUid, managerInstance: "smoke", ownerInstanceId: M.managerInstanceId });
      const slot = await readStaticSlot(t, DEV_OWNER, "resorphan");
      await casStaticSlot(t, { ...slot!.row, phase: "active" }, slot!.revision);
    } finally {
      await nc.drain().catch(() => nc.close());
    }
  }
  (mgr as unknown as { resumeRequired: boolean }).resumeRequired = true;
  await M.reconcileStaticLifecycles(); // BOOT sweep (resume pending): must DEFER the active orphan
  check("BOOT sweep DEFERS a resume-pending active orphan (does not terminalize it)", (await readSlotOnly("resorphan"))?.phase === "active");
  check("a deferred orphan's principal is NOT yet in the refusal index (still awaiting adoption)", M.lifecycleMembershipRefusal(principalKey(DEV_OWNER, resOrphanId.id).key) === undefined);
  await (mgr as unknown as { reconcileStaticLifecycles: (p: boolean) => Promise<void> }).reconcileStaticLifecycles(true); // POST-ADOPTION sweep: not in this.agents -> terminalize
  (mgr as unknown as { resumeRequired: boolean }).resumeRequired = false;
  const rSettled = await until(async () => (await readSlotOnly("resorphan"))?.phase === "retired", 30_000, "the resume-path orphan's post-adoption terminal");
  check("POST-ADOPTION sweep terminalized the unadopted active orphan (F3 resume-path fix)", rSettled);
  check("the resume-path orphan's principal now REFUSES at the control surface (F5(a) closed on resume)", typeof M.lifecycleMembershipRefusal(principalKey(DEV_OWNER, resOrphanId.id).key) === "string");
  check("worker B STILL survived both resume-path sweeps (live membership adopted)", M.agents.get("worker")?.lifecycleUid === uidB && (await readSlotOnly("worker"))?.phase === "active");

  await seatRecordCases();

  // ── 7c. #1274 durable cleanup-complete marker (crash between cleanup and the retired CAS) ──
  // A `terminalizing` row whose `cleanupComplete` is already set models world 3: cleanup finished,
  // the process died before the `retired` CAS. A resumed terminal must READ that marker and NOT
  // re-run cleanup, yet still reach `retired`. A `terminalizing` row WITHOUT the marker is worlds
  // 1/2 (cleanup never ran / in flight): the resume MUST re-run the idempotent cleanup, and on
  // success the row it settles must carry the marker (written BEFORE the retired CAS).
  const markedResume = await driveTerminalDirect("resumemarked", { preMarkedCleanupComplete: true });
  check("a resume over a cleanupComplete=true terminalizing slot SKIPS cleanup (world 3: already done)", markedResume.cleanupCalls === 0, markedResume.cleanupCalls);
  check("that resume still reaches RETIRED (the marker recovers, it does not wedge)", markedResume.slot?.phase === "retired" && markedResume.slot?.cleanupComplete === true, markedResume.slot);
  const plainResume = await driveTerminalDirect("resumeplain", { preMarkedCleanupComplete: false });
  check("a resume over an UNMARKED terminalizing slot re-runs cleanup once, then RETIRES marking cleanup complete (write before the retired CAS)",
    plainResume.cleanupCalls === 1 && plainResume.slot?.phase === "retired" && plainResume.slot?.cleanupComplete === true,
    { calls: plainResume.cleanupCalls, slot: plainResume.slot });
} finally {
  await (mgr as unknown as { stop?: () => Promise<void> }).stop?.().catch(() => {});
  await stopBroker();
}

if (failures > 0) {
  console.log(`STATIC-LIFECYCLE SMOKE FAILED (${failures} failures)`);
  process.exit(1);
}
// Completeness is checked AFTER failures, so a suite that failed reports the defect rather than the
// count it never reached. Reaching here with fewer assertions than declared means proofs went
// missing without any of them failing, which is not a pass.
if (ran !== EXPECTED_CHECKS) {
  console.log(`STATIC-LIFECYCLE SMOKE FAILED (ran ${ran} of ${EXPECTED_CHECKS} declared assertions; a green here would have claimed proofs this run never executed)`);
  process.exit(1);
}
console.log(`STATIC-LIFECYCLE SMOKE OK ✅ (${ran}/${EXPECTED_CHECKS} assertions)`);
console.log(`${ran} checks passed`);
