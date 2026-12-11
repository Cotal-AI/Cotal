/**
 * A Manager restart must not cost more because of rows that are already retired.
 *
 * Three cells on a static-auth local stack (owned JWT broker and the shipped delivery-admin eviction
 * rail), each restarting the Manager in the same workspace root the way the other restart smokes do
 * (stop, then a new Manager on the same persisted instance id). T is the time from the restart to
 * the first `chat-session-open` that is SERVED, asked the way `cotal chat` asks it, with its 10 s
 * budget. T0 is the same restart with nothing seeded; T_N follows seeding N rows that are already
 * retired. Each cell asserts that the restart serves and that no interval between two startup progress
 * lines (as the background service counts them, `ManagerStartProgress`) reaches the service's own
 * no-progress window `managerStartupSilenceMs`: a start that does would be stopped and started again
 * under the service. Cell 2 also asserts T_N - T0 <= 2 s, because retired chat slots are walked in
 * the background. Cells 1 and 3 print T_N - T0 and the cost per holder instead: every attempt
 * verifies every holder of the credential family (SPEC 13.1), so that walk is linear in the retired
 * rows the family keeps, and bounding it is a question of retention.
 *
 *  1. N superseded rows in the Manager's own credential family `epcred.manager.<instanceId>`, each
 *     with its own holder, as per-session serving credentials leave them: staged through the
 *     family's own mint fence (`serveIssuanceGateKv(...).stage`) and marked revoked through
 *     `markLedgerRowRevoked`, on a connection holding the scoped `endpoint-serve-executor` profile,
 *     with an expiry long past.
 *  2. N retired chat Manager-slot rows `mgrslot.local.chat_*` owned by this instance, written through
 *     the slot writers the chat open and its terminal use (`writeStaticSlotIntent`,
 *     `recordSlotCredential`, `casStaticSlot`). No issued credential can write many slot keys (the
 *     lifecycle executor is pinned to one alias), so these writes ride a connection signed with the
 *     space account's signing key and full permissions. The rows themselves are the writers' own.
 *  3. The holder count at which the registration's repair cursor (`eprepair.manager.<instanceId>`:
 *     every holder, then every verified holder, 65 bytes each as JSON with its comma) outgrows the
 *     broker's max_payload. One stack, seeded upward in steps of 500 from 6,500 to 10,000 with a
 *     restart at each step, prints the computed cursor size, the sweeps and the outcome per step. It
 *     asserts every step serves, and makes the timing assertions on the largest step that served. After
 *     a step that fails, two more starts with nothing changed must recover: one serves and the gate
 *     is open.
 *
 * Each cell also proves the seeded rows were present and walked: a read-back count before the
 * restart, then the holders the restart asked the delivery daemon to evict (cells 1 and 3) or the slots
 * the startup reconciliation examined (cell 2). The progress lines are read in process, through the
 * service's own line filter and progress tracker; the two milestones the service adds from its child's
 * IPC frames (identity, ready) fall outside the registration walk.
 *
 * Run: pnpm smoke:manager-restart-retired-rows   (needs nats-server and node on PATH; boots its own brokers)
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { createSuite } from "@cotal-ai/smoke-kit";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
process.env.COTAL_HOME = mkdtempSync(join(tmpdir(), "cotal-retired-rows-home-"));
process.env.COTAL_SKIP_CONNECTOR_SEED = "1";

const core = await import("@cotal-ai/core");
const ws = await import("@cotal-ai/workspace");
const { askManager } = await import("../../../packages/workspace/src/control/manager.js");
const { Manager } = await import("../src/manager.js");
const { MANAGER_ENDPOINT } = await import("../src/manager-service-contract.js");
const { ManagerStartProgress, managerStartupSilenceMs } = await import("../../../bin/daemon/manager-start-progress.js");
const { managerStartupLine } = await import("../../../bin/daemon/manager-unit-log.js");
const { drawChatAlias } = await import("../src/chat-session.js");
const lifecycle = await import("../src/static-lifecycle.js");
const { bootBroker } = await import("./_boot-broker.js");
const { bootDeliveryDaemon } = await import("./_boot-delivery.js");

const FAMILY_ROWS = 4_000;
/** 1 MiB (nats-server's default max_payload) / (65 bytes per holder x two lists) = about 8,066 holders,
 *  so the scan brackets it. */
const CURSOR_SCAN_FROM = 6_500;
const CURSOR_SCAN_TO = 10_000;
const CURSOR_SCAN_STEP = 500;
const CHAT_SLOTS = 6_000;
const ALLOWED_EXTRA_MS = 2_000;
/** A restart that has not served its first open by then is reported as not served. */
const RESTART_BUDGET_MS = 120_000;
const SEED_WIDTH = 64;

const { check, finish } = createSuite();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Stack = Awaited<ReturnType<typeof bootStack>>;
type Restarted = { manager: InstanceType<typeof Manager>; ms: number; error?: string; startSettled: boolean; progressLines: number; longestSilenceMs: number; walkLines: string[] };

/** The startup lines the background service would read from this process, as it reads them. */
let progressSink: ((line: string) => void) | undefined;
const originalError = console.error;
console.error = (...args: unknown[]) => {
  if (progressSink) for (const arg of args) if (typeof arg === "string") for (const raw of arg.split("\n")) progressSink(raw);
  originalError(...args);
};

async function bootStack(tag: string) {
  const space = `${tag}-${randomUUID().slice(0, 8)}`;
  const auth = await core.createSpaceAuth(space);
  const root = mkdtempSync(join(tmpdir(), "cotal-retired-rows-"));
  mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
  ws.saveSpaceAuth(ws.authDir(root), auth);
  const broker = await bootBroker(auth);
  await core.setupSpaceStreams({ servers: broker.servers, space, creds: await core.mintCreds(auth, core.newIdentity(), "provisioner") });
  ws.recordMesh({ space, server: broker.servers, root, mode: "auth", ts: new Date().toISOString() });
  const asked = { principals: 0, sweeps: 0 };
  const delivery = await bootDeliveryDaemon({
    space, servers: broker.servers, auth, reloadStoreIdentity: ws.workspaceSecretStore(root).identity,
    onEvict: (principals) => { asked.principals += principals.length; asked.sweeps++; },
  });
  return { space, auth, root, broker, delivery, asked };
}

/** `chat-session-open` as `cotal chat` sends it: a fresh privileged instrument, a 10 s budget. */
async function openChat(s: Stack) {
  const { creds, epCaller } = await ws.mintControlInstrument({ server: s.broker.servers, space: s.space, auth: s.auth, tlsRequired: false }, "privileged");
  return askManager({ versionSkew: (detail) => detail, roster: async () => [] }, s.space, s.broker.servers, "chatSessionOpen",
    { label: "restart-probe", ttl: 900, sealTo: new core.SealRecipient().publicKey }, { creds, epCaller, tls: false }, "owner", 10_000);
}

/** Start a Manager on the stack's workspace root and time it to its first served open. */
async function restart(s: Stack): Promise<Restarted> {
  const manager = new Manager({ space: s.space, servers: s.broker.servers, runtime: "pty", workspaceRoot: s.root });
  const began = performance.now();
  const progress = new ManagerStartProgress();
  let last = began, longest = 0, lines = 0;
  const walkLines: string[] = [];
  progressSink = (raw) => {
    const clean = managerStartupLine(raw);
    if (clean !== undefined && /^manager registration: (?:revoked \d+ of \d+ superseded|verified eviction for \d+ superseded)/.test(clean)) walkLines.push(clean);
    if (clean === undefined || !progress.line(clean)) return;
    const now = performance.now();
    longest = Math.max(longest, now - last);
    last = now;
    lines++;
  };
  const measured = (ms: number) => { progressSink = undefined; return { ms, progressLines: lines, longestSilenceMs: Math.max(longest, began + ms - last), walkLines }; };
  const state = { settled: false };
  const starting = manager.start().finally(() => { state.settled = true; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`start did not finish within ${RESTART_BUDGET_MS} ms`)), RESTART_BUDGET_MS); });
  try {
    await Promise.race([starting, budget]);
    const reply = await openChat(s);
    const m = measured(performance.now() - began);
    return reply.ok ? { manager, ...m, startSettled: state.settled } : { manager, ...m, error: `chat-session-open: ${reply.error}`, startSettled: state.settled };
  } catch (e) {
    starting.catch(() => {});
    return { manager, ...measured(performance.now() - began), error: core.rejectionText(e), startSettled: state.settled };
  } finally {
    clearTimeout(timer);
  }
}

/** Stop a restarted Manager, unless its start never settled: a stop waits for the start. */
async function halt(r: Restarted): Promise<void> {
  if (!r.startSettled) return;
  await Promise.race([r.manager.stop({ withAgents: true }).catch(() => {}), wait(30_000)]);
}

async function inParallel(n: number, one: () => Promise<void>): Promise<void> {
  let issued = 0;
  await Promise.all(Array.from({ length: SEED_WIDTH }, async () => {
    while (issued < n) {
      issued++;
      await one();
    }
  }));
}

async function dial(s: Stack, creds: string): Promise<NatsConnection> {
  return connect({ servers: s.broker.servers, ...core.standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
}

/** Full permissions in the space account, for writes no issued profile spans. */
async function accountCreds(s: Stack): Promise<string> {
  const req = createRequire(new URL("../../../packages/core/package.json", import.meta.url));
  const { encodeUser, fmtCreds } = req("@nats-io/jwt");
  const { fromPublic, fromSeed } = req("@nats-io/nkeys");
  const id = core.newIdentity();
  const enc = (text: string) => new TextEncoder().encode(text);
  const jwt = await encodeUser("retired-rows-seed", fromPublic(id.id), fromPublic(s.auth.account.pub),
    { pub: { allow: [">"] }, sub: { allow: [">"] } }, { signer: fromSeed(enc(s.auth.account.signingSeed!)) });
  return new TextDecoder().decode(fmtCreds(jwt, fromSeed(enc(id.seed))));
}

const instanceOf = (manager: InstanceType<typeof Manager>): string => (manager as unknown as { managerInstanceId: string }).managerInstanceId;
const silence = (r: Restarted) => r.progressLines === 0 ? "none printed" : `${Math.round(r.longestSilenceMs)} ms`;
const line = (cell: string, n: number, t0: Restarted, tn: Restarted) =>
  console.log(`${cell}: N=${n} T0=${Math.round(t0.ms)} ms T_N=${Math.round(tn.ms)} ms T_N-T0=${Math.round(tn.ms - t0.ms)} ms`
    + ` longest silence T0=${silence(t0)} T_N=${silence(tn)} (service window ${managerStartupSilenceMs} ms)`
    + `${tn.error ? ` T_N error: ${tn.error}` : ""}${t0.error ? ` T0 error: ${t0.error}` : ""}`);
/** The two timing assertions every cell makes. */
function timing(t0: Restarted, tn: Restarted, bound: "bounded" | "measured", holders = 0): void {
  check(`no startup interval without progress reaches the service's ${managerStartupSilenceMs} ms window (T0 ${silence(t0)}, T_N ${silence(tn)})`,
    t0.progressLines > 0 && tn.progressLines > 0 && t0.longestSilenceMs < managerStartupSilenceMs && tn.longestSilenceMs < managerStartupSilenceMs,
    { t0: silence(t0), tn: silence(tn) });
  if (bound === "bounded") {
    check(`the restart served chat-session-open within ${ALLOWED_EXTRA_MS} ms of the empty restart`,
      t0.error === undefined && tn.error === undefined && tn.ms - t0.ms <= ALLOWED_EXTRA_MS, { t0: Math.round(t0.ms), tn: Math.round(tn.ms), error: tn.error });
    return;
  }
  // Every attempt verifies every holder of the family, so the walk is linear in retained rows by
  // design; its cost is measured and printed, and what bounds it is how many retired rows are kept.
  check("the restart served chat-session-open", t0.error === undefined && tn.error === undefined, { t0: t0.error, tn: tn.error });
  console.log(`  measured walk cost: T_N-T0=${Math.round(tn.ms - t0.ms)} ms over ${holders} holders, ${holders > 0 ? ((tn.ms - t0.ms) / holders).toFixed(2) : "-"} ms per holder`);
}

/** Seed `n` revoked rows with distinct holders into the Manager's family through its own fence and
 *  revocation writer, and read back how many revoked rows the family holds. */
async function seedFamily(s: Stack, iid: string, n: number): Promise<{ seeded: number; revoked: number }> {
  const nc = await dial(s, await core.mintCreds(s.auth, core.newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: MANAGER_ENDPOINT, instanceId: iid } }));
  let seeded = 0, revoked = 0;
  try {
    const authKv = await new Kvm(nc).open(core.epAuthBucket(s.space));
    const gate = core.serveIssuanceGateKv(authKv, s.space, { endpoint: MANAGER_ENDPOINT, instanceId: iid });
    const observed = await gate.observe();
    if (observed === null) throw new Error("the Manager's issuance gate is absent after two registrations");
    const exp = Math.floor(Date.now() / 1000) - 3_600;
    const seedStarted = performance.now();
    await inParallel(n, async () => {
      const holder = core.newIdentity();
      const credentialId = core.credentialIdOf(randomUUID());
      await gate.stage({
        credentialId, credentialKey: holder.id, holderPrincipal: core.principalKey(core.DEV_OWNER, holder.id).key,
        endpoint: MANAGER_ENDPOINT, lifecycleUid: iid, sourceChain: [`session.${randomUUID().replaceAll("-", "")}`], state: "active", exp,
        generation: observed.generation, processEpoch: observed.processEpoch,
        registrationRevision: observed.registrationRevision, nameAuthorityRevision: observed.nameAuthorityRevision,
      });
      await core.markLedgerRowRevoked(authKv, core.epcredRowKey(MANAGER_ENDPOINT, iid, credentialId));
    });
    console.log(`  seeded ${n} rows in ${Math.round(performance.now() - seedStarted)} ms`);
    for (const entry of await core.liveKvEntries(authKv, `${core.epcredFamilyPrefix(MANAGER_ENDPOINT, iid)}.>`)) {
      seeded++;
      if ((JSON.parse(new TextDecoder().decode(entry.value)) as { state?: string }).state === "revoked") revoked++;
    }
  } finally {
    await nc.close();
  }
  return { seeded, revoked };
}

/** The distinct holders of the Manager's family, sorted as the barrier's cursor binds them. */
async function familyHolders(s: Stack, iid: string): Promise<string[]> {
  const nc = await dial(s, await core.mintCreds(s.auth, core.newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: MANAGER_ENDPOINT, instanceId: iid } }));
  try {
    const authKv = await new Kvm(nc).open(core.epAuthBucket(s.space));
    const holders = new Set<string>();
    for (const entry of await core.liveKvEntries(authKv, `${core.epcredFamilyPrefix(MANAGER_ENDPOINT, iid)}.>`))
      holders.add((JSON.parse(new TextDecoder().decode(entry.value)) as { holderPrincipal: string }).holderPrincipal);
    return [...holders].sort();
  } finally {
    await nc.close();
  }
}

/** The repair cursor's size once every holder is verified, in the cursor's own shape (SPEC 13.1
 *  `EndpointRepairCursor`), computed from the rows: the product does not expose the size of a cursor
 *  it could not write. */
function fullCursorBytes(holders: string[], iid: string): number {
  return new TextEncoder().encode(JSON.stringify({ v: 1, opId: iid, freezeToken: 1_000_000, holders, verified: holders })).length;
}

/** The gate state and the stored repair cursor, read back after the failed starts. */
async function storedCursor(s: Stack, iid: string): Promise<{ gate: string; bytes?: number; holders?: number; verified?: number }> {
  const nc = await dial(s, await core.mintCreds(s.auth, core.newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: MANAGER_ENDPOINT, instanceId: iid } }));
  try {
    const authKv = await new Kvm(nc).open(core.epAuthBucket(s.space));
    const gateEntry = await authKv.get(core.epgateKey(MANAGER_ENDPOINT, iid));
    const gate = gateEntry && gateEntry.operation === "PUT" ? core.parseEndpointGate(gateEntry.value, core.epgateKey(MANAGER_ENDPOINT, iid)).state : "absent";
    const entry = await authKv.get(core.eprepairKey(MANAGER_ENDPOINT, iid));
    if (!entry || entry.operation !== "PUT") return { gate };
    // Read raw, so a record of either shape reports its size: an earlier one listed its holders.
    const raw = JSON.parse(new TextDecoder().decode(entry.value)) as { holders?: unknown; verified?: unknown };
    const count = (v: unknown) => Array.isArray(v) ? v.length : typeof (v as { count?: unknown })?.count === "number" ? (v as { count: number }).count : undefined;
    return { gate, bytes: entry.value.length, holders: count(raw.holders), verified: count(raw.verified) };
  } finally {
    await nc.close();
  }
}

/** Boot, stop, and the empty restart that gives T0. Returns the stack and the persisted instance. */
async function baseline(tag: string): Promise<{ s: Stack; iid: string; t0: Restarted }> {
  const s = await bootStack(tag);
  const initial = await restart(s);
  if (initial.error) throw new Error(`${tag}: the first start did not serve chat-session-open: ${initial.error}`);
  const iid = instanceOf(initial.manager);
  await halt(initial);
  const t0 = await restart(s);
  if (instanceOf(t0.manager) !== iid) throw new Error(`${tag}: the restart did not keep the persisted instance id`);
  await halt(t0);
  return { s, iid, t0 };
}

async function teardown(s: Stack | undefined): Promise<void> {
  await s?.delivery.stop().catch(() => {});
  await s?.broker.stop().catch(() => {});
}

console.log(`1. ${FAMILY_ROWS} revoked rows in the Manager's credential family, each with its own holder`);
{
  let s: Stack | undefined;
  try {
    const base = await baseline("retired-family");
    s = base.s;
    const { iid, t0 } = base;
    const { seeded, revoked } = await seedFamily(s, iid, FAMILY_ROWS);
    check(`the family holds at least ${FAMILY_ROWS} revoked rows before the restart (read back: ${revoked} revoked of ${seeded})`, revoked >= FAMILY_ROWS, { seeded, revoked });
    s.asked.principals = 0;
    const tn = await restart(s);
    line("cell 1 (credential family)", FAMILY_ROWS, t0, tn);
    console.log(`  holders the restart asked the delivery daemon to evict: ${s.asked.principals}`);
    console.log(`  family walk lines: ${tn.walkLines.length}; last: ${tn.walkLines.at(-1) ?? "none"}`);
    // The service counts these lines as startup progress, so a walk longer than its window is not stopped.
    const counted = (re: RegExp) => tn.walkLines.map((l) => re.exec(l)).filter((m): m is RegExpExecArray => m !== null).map((m) => Number(m[1]));
    const revokedCounts = counted(/^manager registration: revoked (\d+) of \d+ superseded credential rows$/);
    const evictedCounts = counted(/^manager registration: verified eviction for (\d+) superseded holders$/);
    check(`the walk prints its revocation count and its verified-eviction count up to all ${FAMILY_ROWS} holders`,
      revokedCounts.length > 0 && evictedCounts.length > 0 && Math.max(...evictedCounts) >= FAMILY_ROWS
        && evictedCounts.every((n, i) => i === 0 || n > evictedCounts[i - 1]!),
      { revokedCounts, evictedCounts });
    check(`the restart walked the seeded rows: it asked to evict at least ${FAMILY_ROWS} holders`, s.asked.principals >= FAMILY_ROWS, { asked: s.asked.principals, error: tn.error });
    timing(t0, tn, "measured", FAMILY_ROWS);
    await halt(tn);
  } catch (e) {
    check("cell 1 ran to its measurement", false, core.rejectionText(e));
  } finally {
    await teardown(s);
  }
}

console.log(`2. ${CHAT_SLOTS} retired chat Manager-slot rows owned by this instance`);
{
  let s: Stack | undefined;
  try {
    const base = await baseline("retired-chat");
    s = base.s;
    const { iid, t0 } = base;
    const nc = await dial(s, await accountCreds(s));
    let present = 0;
    try {
      const kvm = new Kvm(nc);
      const recordsKv = await kvm.open(core.recordsBucket(s.space));
      const t = lifecycle.staticLifecycleTransport(recordsKv, await kvm.open(core.epAuthBucket(s.space)));
      const seedStarted = performance.now();
      await inParallel(CHAT_SLOTS, async () => {
        const alias = drawChatAlias();
        const lifecycleUid = core.mintLifecycleUid();
        await lifecycle.writeStaticSlotIntent(t, {
          owner: core.DEV_OWNER, alias, actor: core.newIdentity().id, lifecycleUid, managerInstance: core.mintLifecycleUid(), ownerInstanceId: iid,
        });
        await lifecycle.recordSlotCredential(t, core.DEV_OWNER, alias, lifecycleUid, core.credentialIdOf(randomUUID()));
        const slot = await lifecycle.readStaticSlot(t, core.DEV_OWNER, alias);
        if (slot === undefined) throw new Error(`the slot for ${alias} vanished while it was seeded`);
        await lifecycle.casStaticSlot(t, { ...slot.row, phase: "retired", cleanupComplete: true }, slot.revision);
      });
      console.log(`  seeded ${CHAT_SLOTS} slots in ${Math.round(performance.now() - seedStarted)} ms`);
      present = (await lifecycle.walkStaticSlots(recordsKv, core.DEV_OWNER))
        .filter(({ row }) => row.alias.startsWith("chat_") && row.phase === "retired" && row.ownerInstanceId === iid).length;
    } finally {
      await nc.close();
    }
    check(`at least ${CHAT_SLOTS} retired chat slots of this instance exist before the restart (read back: ${present})`, present >= CHAT_SLOTS, present);
    const tn = await restart(s);
    line("cell 2 (retired chat slots)", CHAT_SLOTS, t0, tn);
    let examined = 0;
    for (let i = 0; i < 60 && examined < CHAT_SLOTS; i++) {
      examined = tn.manager.staticReconcileLastSweepResources?.slots.examined ?? 0;
      if (examined < CHAT_SLOTS) await wait(500);
    }
    console.log(`  slots the startup reconciliation examined: ${examined}`);
    check(`the restart walked the seeded slots: the startup reconciliation examined at least ${CHAT_SLOTS}`, examined >= CHAT_SLOTS, examined);
    timing(t0, tn, "bounded");
    await halt(tn);
  } catch (e) {
    check("cell 2 ran to its measurement", false, core.rejectionText(e));
  } finally {
    await teardown(s);
  }
}

console.log(`3. the holder count at which the registration's repair cursor outgrows the broker's max_payload`);
{
  let s: Stack | undefined;
  try {
    const base = await baseline("cursor-size");
    s = base.s;
    const { iid, t0 } = base;
    const info = await dial(s, await core.mintCreds(s.auth, core.newIdentity(), "endpoint-serve-executor", { endpointServeExecutor: { endpoint: MANAGER_ENDPOINT, instanceId: iid } }));
    const maxPayload = info.info?.max_payload ?? 0;
    await info.close();
    console.log(`  broker max_payload: ${maxPayload} bytes`);
    // One stack, ascending: a restart that serves leaves every seeded row revoked and the gate open, so
    // the next step adds rows on top of the same family. The first step that does not serve ends it.
    let seededTotal = 0;
    let lastServed: { n: number; holders: number; tn: Restarted; sweeps: number; cursorBytes: number } | undefined;
    let firstFailed: { n: number; holders: number; tn: Restarted; sweeps: number; cursorBytes: number } | undefined;
    for (let n = CURSOR_SCAN_FROM; n <= CURSOR_SCAN_TO; n += CURSOR_SCAN_STEP) {
      await seedFamily(s, iid, n - seededTotal);
      seededTotal = n;
      const holders = await familyHolders(s, iid);
      const cursorBytes = fullCursorBytes(holders, iid);
      s.asked.principals = 0;
      s.asked.sweeps = 0;
      const tn = await restart(s);
      const step = { n, holders: holders.length, tn, sweeps: s.asked.sweeps, cursorBytes };
      console.log(`  N=${n} holders=${holders.length} cursor with every holder verified=${cursorBytes} bytes (computed from the family's rows)`
        + ` sweeps=${step.sweeps} ${tn.error === undefined ? `served T_N=${Math.round(tn.ms)} ms` : `NOT served: ${tn.error}`}`);
      if (tn.error !== undefined) { firstFailed = step; break; }
      lastServed = step;
      await halt(tn);
    }
    console.log(`cell 3 threshold: largest N served=${lastServed?.n ?? "none"} smallest N not served=${firstFailed?.n ?? `none up to ${CURSOR_SCAN_TO}`} (step ${CURSOR_SCAN_STEP}, max_payload ${maxPayload})`);
    check(`a registration over every N up to ${CURSOR_SCAN_TO} retired distinct holders completes and serves`, firstFailed === undefined,
      firstFailed && { n: firstFailed.n, cursorBytes: firstFailed.cursorBytes, maxPayload, error: firstFailed.tn.error });
    if (lastServed) {
      console.log(`cell 3 (largest served N=${lastServed.n}): T0=${Math.round(t0.ms)} ms T_N=${Math.round(lastServed.tn.ms)} ms T_N-T0=${Math.round(lastServed.tn.ms - t0.ms)} ms`
        + ` sweeps=${lastServed.sweeps} longest silence=${silence(lastServed.tn)} (service window ${managerStartupSilenceMs} ms)`);
      timing(t0, lastServed.tn, "measured", lastServed.holders);
    }
    if (!firstFailed) console.log("  recovery after a failed start: not exercised, no step failed");
    if (firstFailed) {
      // (c) What a later start does after the failed one, with nothing changed in between.
      await halt(firstFailed.tn);
      const later: Restarted[] = [];
      for (let i = 0; i < 2; i++) {
        const again = await restart(s);
        console.log(`  start ${i + 2} after the failure: ${again.error === undefined ? `served in ${Math.round(again.ms)} ms` : `not served: ${again.error}`}`);
        later.push(again);
        await halt(again);
      }
      const stored = await storedCursor(s, iid);
      console.log(`  after them: gate ${stored.gate}, stored repair cursor ${stored.bytes ?? "absent"} bytes (holders ${stored.holders ?? "-"}, verified ${stored.verified ?? "-"})`);
      check("a later start with nothing changed recovers: it serves and the gate is open",
        later.some((r) => r.error === undefined) && stored.gate === "open",
        { errors: later.map((r) => r.error), gate: stored.gate, cursorBytes: stored.bytes });
    }
  } catch (e) {
    check("cell 3 ran to its measurement", false, core.rejectionText(e));
  } finally {
    await teardown(s);
  }
}

finish();
console.error = originalError;
process.exit(process.exitCode ?? 0);
