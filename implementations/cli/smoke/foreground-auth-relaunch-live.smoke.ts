/**
 * A foreground user-auth `up` and its auth member's own exit. The single-space auth service ends
 * itself after it fences, and the foreground `up` is the one process alive that holds the stack.
 *
 * Each stack is a real controller `up --foreground --no-manager --user-auth` against a stub IdP that
 * serves only JWKS, in a private home and project folder on an allocated loopback port.
 *
 * Lever: the stack starts with `--account-resolver full`, so the broker takes a pushed account claim.
 * The suite reads the auth scanner's user key from the broker's own CONNZ, re-signs the space's data
 * account claim with that key revoked, and pushes it through a `$SYS` user. The scanner connection
 * does not reconnect, so the plane fences and the auth service takes its real fenced exit.
 *
 * Cells:
 *  - lever: the auth member's recorded process ends after the revocation while the `up` still runs.
 *  - R1: a new auth instance runs within 30 s; delivery was running before it started; the
 *    daemon's discovery record names the new pid and its exchange answers /health.
 *  - R4: a stop signal sent while the relaunch waits wins: the `up` exits 143 and no later auth
 *    instance starts.
 *  - R3: a delivery member whose replacement keeps failing stops the relaunches, and `up` exits non-zero.
 *  - R2 (control): an outside `down --yes` releases the hold with exit 0 and its existing line, and
 *    the stopped auth member is not started again.
 *  - R5 (control): a broker crash still ends the hold with exit 5 and the unchanged repair line.
 *  - R6: while another process holds the stack operation lock, nothing is launched for the dead member;
 *    once it is released, the member is started again.
 *  - R16-R20: delivery relaunch, delivery-first ordering, readiness refusals and controls.
 *  - R8: a relaunch removes only the dead auth member's own pid pair, never another component's.
 * A relaunch reuses the instance id and its createdAt and records a fresh launchRequestId
 * (service-process.ts:670-673), so every cell grades launch occurrences: one per launchRequestId,
 * kept by a 100 ms watcher across rows that are later overwritten, with the process it recorded and
 * the adapter readiness bound to that process. A relaunch is the same instance id under a new
 * launchRequestId whose own process was seen running.
 * R1's dependents, R4 and R3 print NOT REACHED, counted apart from failed, until R1 observes a relaunch. A process is ended only through the owned
 * child handle, through the lever, or by a pid whose record's start token still names it; no process
 * group is signalled. A process counts as ended only when its record proves it gone, never when it
 * cannot be read. Output is labels and fixed fields; the scratch folder, which holds synthetic trust
 * material, is removed at the end. The shared auth host is not exercised here.
 *
 * Needs `nats-server` on PATH. Run: pnpm smoke:foreground-auth-relaunch:live
 */
import { lstatSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CotalEndpoint } from "@cotal-ai/core";
import { acquireMaintenanceLock, ARTIFACT_STORE_BINDING_KIND, daemonEndpointKey, maintenancePaths, readMaintenanceLockHolder, releaseMaintenanceLock, spaceKey, userAuthStateDir, type MaintenanceLock } from "@cotal-ai/workspace";
import { assertSmokeSandboxDown, emitSentinel, privateUserHome, skipSuite } from "@cotal-ai/smoke-kit";
import { foregroundCliProbe } from "./_foreground-cli-probe.js";
import { cliEntry, killRecorded, planeClaim, processLive, provenGone, revokeAuthScanner, sleep, stackFixture, tsx, until, type Stack } from "./_auth-member-stack.js";
import { readStackJournal } from "../src/lib/stack-journal.js";
import { serviceInstanceStore, type ServiceInstance, type ServiceInstanceSnapshot } from "../src/lib/service-instances.js";
import { serviceDefinitionStore } from "../src/lib/service-definitions.js";

const { cotalAuthProvider, withIdpSessionDir } = await import("@cotal-ai/auth");

privateUserHome();
process.env.DO_NOT_TRACK = "1";
if (process.platform !== "linux") skipSuite("R9 and R14 hang up the foreground up with SIGHUP and a dead auth member is read from Linux process state");
const CELLS = 28;
const LABELS = {
  relaunched: "R1 a new auth instance runs within 30 s of the auth member's own exit",
  deliveryFirst: "R1 delivery was running before the new auth instance started",
  endpoint: "R1 the relaunched daemon's own discovery record names its pid and its exchange answers /health",
  authGrantRows: "R1 a fresh connect after auth relaunch keeps the same grant rows",
  stopWins: "R4 a stop signal during the relaunch wait wins: exit 143 and no later auth instance",
  boundedPreflight: "R3 an unreadable delivery credential ends the hold before a replacement launch is charged",
  bounded: "R3 a delivery member whose replacement keeps failing reaches 5 attempts, then the foreground up prints the cap line, keeps a capped record and exits 5",
  externalDown: "R2 control: an outside down --yes releases the hold with exit 0 and does not start the auth member again",
  brokerCrash: "R5 control: a broker crash still ends the hold with exit 5 and the unchanged repair line",
  lockHeldWaits: "R6 while another operation holds the stack lock, the foreground up launches nothing for the dead auth member",
  lockHeldResumes: "R6 once that lock is released, the foreground up starts the auth member again under a new launch",
  deliveryRelaunch: "R16 delivery is relaunched while auth keeps its original process",
  deliveryFreshReadiness: "R16 delivery readiness is bound to the relaunched process before auth can start",
  deliveryGrantRows: "R16 a fresh connect after delivery relaunch keeps the same grant rows",
  orderedRecovery: "R17 delivery relaunches first, then auth, under separate launch requests",
  orderedGrantRows: "R17 a fresh connect after ordered recovery keeps the same grant rows",
  deliveryHeldDown: "R18 auth stays down while a live delivery process is suspended without readiness, then relaunches after a fresh delivery launch becomes ready",
  deliveryGoneRecord: "R19 auth stays down while delivery is recorded stopped, then a fresh delivery launch becomes ready before auth after the exited state is restored",
  deliveryOldNotReady: "R20 auth stays down while the old delivery process is live without readiness, then relaunches after a fresh delivery launch becomes ready",
  claimUnchanged: "R18-R20 refusal controls do not reclaim the auth plane claim before admission",
  otherStaleKept: "R8 a relaunch removes only the dead auth member's pid pair and leaves another component's stale pair",
  journalNamesRelaunch: "R13 after a relaunch the stack journal's auth member names the relaunched process",
  hangupInFlight: "R9 after a hangup while a fresh relaunch request is starting, that request's record eventually reads settled, the stack lock is not left with the exited up, and the up exits 129",
  drainAtExit: "R14 at the foreground up's exit after a hangup during a relaunch: exit 129, that same request settled, and the stack lock file absent",
  stopInFlight: "R10 a stop signal while a relaunch is starting waits for that start, then stops the stack and exits 143",
  unreadableRecord: "R11 with the relaunch record unreadable, the foreground up does not relaunch as if no attempt had been made",
  underscoreSpace: "R12 on a space whose name starts with an underscore, a relaunch is recorded so the cap applies",
  agedCap: "R15 a record whose cap was reached longer ago than the 10 minute window does not stop a restarted foreground up from starting the dead auth member again",
} as const;

/** Setup gates: printed only when they do not hold. */
const GATES = {
  lever: "lever: the auth member's recorded process ends after its scanner key is revoked, while the foreground up still runs",
  lockHeldLever: "lever: the auth member ends while another process holds the stack operation lock",
  deliveryDownLever: "lever: delivery is proven gone, then the auth member ends",
} as const;

const stacks = stackFixture("auth-relaunch");
/** A harness failure names its stage and the error's class, never its message or stack. */
const harness = (stage: string, error: unknown): void => check(`harness (${stage}): ${error instanceof Error ? error.name : "non-error"}`, false);
// Three separate counts. A NOT REACHED cell is neither passed nor failed: a cell whose precondition is an
// earlier cell graded FAIL (R1's dependents and R3 after R1-relaunched), and every cell whose own setup
// did not hold. A setup gate (the levers) is not a cell: when it holds nothing is printed for it, and when
// it does not hold it prints its reason and the suite exits 1.
let passed = 0, failed = 0, unreached = 0, setupMissed = 0;
const check = (label: string, ok: boolean, detail?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${label}`); } else { failed++; console.log(`  ✗ FAIL: ${label}`, detail ?? ""); }
};
const notReached = (label: string, why: string): void => { unreached++; console.log(`  - NOT REACHED: ${label} (${why})`); };
/** A cell whose own setup did not hold is NOT REACHED with the setup's reason. */
const setupFailed = (label: string, why: string): void => { setupMissed++; notReached(label, `setup: ${why}`); };
/** A setup gate that did not hold: printed with its reason, counted in no column, and the suite exits 1. */
const gateMissed = (gate: string, why: string): void => { setupMissed++; console.log(`  - SETUP DID NOT HOLD: ${gate} (${why})`); };

/** Launches after `seen` of the original auth instance whose own process was observed running. */
const relaunchesOf = (stack: Stack, instanceId: string, seen: Set<string>) => stack.occurrences().filter((o) => o.definition === "stack-auth" && o.instanceId === instanceId && !seen.has(o.launchRequestId) && o.seenRunning);
const deliveryRelaunchesOf = (stack: Stack, instanceId: string, seen: Set<string>) => stack.occurrences().filter((o) => o.definition === "stack-delivery" && o.instanceId === instanceId && !seen.has(o.launchRequestId) && o.seenRunning);
/** Every launch record after `seen`, of any instance, running or not: a transient or refused launch counts. */
const launchesAfter = (stack: Stack, seen: Set<string>) => stack.occurrences().filter((o) => o.definition === "stack-auth" && !seen.has(o.launchRequestId));

async function freshGrantRows(stack: Stack): Promise<string[] | undefined> {
  try {
    const material = await withIdpSessionDir(stack.home, () => cotalAuthProvider.userCredentials({ store: stack.store, dir: stack.authDir, space: stack.space, actor: "cli" }));
    const endpoint = new CotalEndpoint({ space: stack.space, servers: stack.server, bearer: material.bearer, sentinelCreds: material.sentinelCreds,
      channels: [], allowSubscribe: material.authority?.grant.allowSubscribe, consume: false, registerPresence: false, watchPresence: false, watchChannels: false, card: { name: "relaunch-smoke", kind: "endpoint" } });
    endpoint.on("error", () => {});
    await endpoint.start();
    await endpoint.stop();
    const grant = material.authority?.grant;
    return grant ? [
      ...grant.scope.map((row) => `scope:${row}`),
      ...grant.allowSubscribe.map((row) => `subscribe:${row}`),
      ...grant.allowPublish.map((row) => `publish:${row}`),
      `dm-history:${grant.dmHistory}`,
    ].sort() : undefined;
  } catch { return undefined; }
}

const sameGrantRows = (before: string[] | undefined, after: string[] | undefined): boolean =>
  before !== undefined && after !== undefined && JSON.stringify(before) === JSON.stringify(after);

const processDetail = (process_: { pid: number; token: string } | undefined) => process_ ? { pid: process_.pid, token: process_.token } : null;
const deliveryEvidence = (stack: Stack, instanceId: string, seen: Set<string>) => {
  const record = stack.members("stack-delivery").find((row) => row.instanceId === instanceId);
  const occurrence = record && !seen.has(record.launchRequestId)
    ? stack.occurrences().find((row) => row.definition === "stack-delivery" && row.launchRequestId === record.launchRequestId) : undefined;
  return { record, occurrence, launches: deliveryRelaunchesOf(stack, instanceId, seen).map((row) => ({
    launchRequestId: row.launchRequestId, firstSeenAt: row.firstSeenAt, readySeenAt: row.readySeenAt ?? null,
    process: processDetail(row.process), readyAt: row.readyAt ?? null,
  })) };
};


/** The relaunch record the foreground up keeps under the project's .cotal for this stack's auth instance,
 *  found by its file name pattern so the cell does not depend on how the name encodes the space. */
function relaunchRecordOf(stack: Stack, instanceId?: string, member: "auth" | "delivery" = "auth"): { path: string; attempts: number; capped: boolean } | undefined {
  const dir = join(stack.mesh, ".cotal");
  let names: string[];
  try { names = readdirSync(dir).filter((name) => new RegExp(`^${member}-relaunch\\..+\\.json$`).test(name)); } catch { return undefined; }
  for (const name of names) {
    try {
      const value = JSON.parse(readFileSync(join(dir, name), "utf8")) as { instanceId?: unknown; attempts?: unknown; cappedAt?: unknown };
      if (instanceId !== undefined && value.instanceId !== instanceId) continue;
      return { path: join(dir, name), attempts: Array.isArray(value.attempts) ? value.attempts.length : 0, capped: typeof value.cappedAt === "string" };
    } catch { continue; }
  }
  return undefined;
}

/** End the auth member by the lever, then wait for one read in which all three hold at once: the
 *  instance's record names a launchRequestId other than the ended one, that record is `starting`, and
 *  the stack operation lock's owner is the foreground up's own pid. Returns the dead member and that
 *  fresh request id, or a setup reason. */
async function leverUntilRelaunchInFlight(stack: Stack): Promise<{ first: ServiceInstance; request: string } | { setup: string }> {
  const first = stack.running("stack-auth")[0];
  if (!first?.process || !(await revokeAuthScanner(stack)) || !(await until(() => provenGone(first), 20_000))) return { setup: "the lever did not end the auth member" };
  const end = Date.now() + 30_000;
  while (Date.now() < end && !stack.state.exited) {
    const row = stack.members("stack-auth").find((m) => m.instanceId === first.instanceId);
    if (row && row.launchRequestId !== first.launchRequestId && row.state === "starting" && readMaintenanceLockHolder(stack.mesh)?.owner.pid === stack.holderPid)
      return { first, request: row.launchRequestId };
    await sleep(10);
  }
  return { setup: "no fresh starting launch was seen while the foreground up held the stack lock within 30 s" };
}

/** The settled outcome of one launch request of `instanceId`, read by its id. Settled means the record
 *  still names that request and reads `running` with adapter readiness bound to its own process, or
 *  reads `failed`. Anything else is named: absent, a different request, or still `starting`/`unknown`. */
function settledOutcome(stack: Stack, instanceId: string, request: string): { settled: boolean; outcome: string } {
  const row = stack.members("stack-auth").find((m) => m.instanceId === instanceId);
  if (!row) return { settled: false, outcome: "absent" };
  if (row.launchRequestId !== request) return { settled: false, outcome: "another request" };
  // A failed record settles the request only when no process it recorded still runs.
  if (row.state === "failed") return row.process && processLive(row.process) ? { settled: false, outcome: "failed with a live process" } : { settled: true, outcome: "failed" };
  const ready = row.adapterReadiness;
  if (row.state === "running" && row.process && ready && ready.process.pid === row.process.pid && ready.process.token === row.process.token) return { settled: true, outcome: "running and ready" };
  return { settled: false, outcome: `${row.state}${row.process ? " with a process" : " without a process"}` };
}

/** Lever, R1 and R4 on one stack. Returns whether a relaunch was observed. */
async function relaunchCells(): Promise<boolean> {
  const owned: { close?: () => Promise<void> } = {};
  let relaunchSeen = false;
  try {
    const stack = await stacks.open("lever", owned, "full", [], { login: true });
    const grantRowsBefore = await freshGrantRows(stack);
    const first = stack.running("stack-auth")[0];
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    const revoked = first !== undefined && await revokeAuthScanner(stack);
    const ended = revoked && await until(() => provenGone(first!), 20_000);
    if (!ended || stack.state.exited) {
      gateMissed(GATES.lever, !revoked ? "no scanner connection was found to revoke" : stack.state.exited ? "the foreground up exited" : "the auth member was not proven gone within 20 s");
      for (const label of [LABELS.relaunched, LABELS.deliveryFirst, LABELS.endpoint, LABELS.authGrantRows, LABELS.journalNamesRelaunch, LABELS.stopWins]) setupFailed(label, "the lever did not end the auth member");
      return false;
    }
    await until(() => relaunchesOf(stack, first!.instanceId, seen).length > 0, 30_000);
    const relaunched = relaunchesOf(stack, first!.instanceId, seen)[0];
    check(LABELS.relaunched, relaunched?.process !== undefined && (relaunched.process.pid !== first!.process!.pid || relaunched.process.token !== first!.process!.token),
      { up: stack.state.exited ? `exited ${stack.state.code}` : "running", launchesAfterLever: launchesAfter(stack, seen).length });
    if (!relaunched?.process) {
      for (const label of [LABELS.deliveryFirst, LABELS.endpoint, LABELS.authGrantRows, LABELS.journalNamesRelaunch, LABELS.stopWins]) notReached(label, "no relaunch");
      return false;
    }
    relaunchSeen = true;
    // Fresh readiness: the adapter's receipt bound to the relaunched process, after delivery was running.
    await until(() => relaunched.readyAt !== undefined, 15_000);
    check(LABELS.deliveryFirst, relaunched.deliveryUpAtFirstSeen && relaunched.readyAt !== undefined, { deliveryUpAtLaunch: relaunched.deliveryUpAtFirstSeen, freshReadiness: relaunched.readyAt !== undefined });
    // Every reader on the host takes the exchange from the daemon's discovery file and checks its pid,
    // never from the registry entry, so the cell grades what those readers read.
    const discovery = () => {
      try { return JSON.parse(readFileSync(join(userAuthStateDir(stack.mesh, stack.space, { readOnly: true }), "auth-service.json"), "utf8")) as { url?: unknown; pid?: unknown }; }
      catch { return undefined; }
    };
    const healthy = await until(async () => {
      const info = discovery();
      if (typeof info?.url !== "string" || info.pid !== relaunched.process!.pid) return false;
      return (await fetch(`${info.url.replace(/\/$/, "")}/health`, { signal: AbortSignal.timeout(1_000) }).catch(() => undefined))?.status === 200;
    }, 15_000);
    check(LABELS.endpoint, healthy, { discoveryNamesRelaunchedPid: discovery()?.pid === relaunched.process.pid });
    const authRows = await freshGrantRows(stack);
    check(LABELS.authGrantRows, sameGrantRows(grantRowsBefore, authRows), { before: grantRowsBefore ?? "not minted", after: authRows ?? "not minted" });
    const journalAuth = stack.underHome(() => readStackJournal(stack.mesh)?.journal.members.find((m) => m.role === "auth")?.process);
    check(LABELS.journalNamesRelaunch, journalAuth?.pid === relaunched.process.pid && journalAuth.token === relaunched.process.token,
      { journalNamesRelaunched: journalAuth?.pid === relaunched.process.pid, journalNamesFirst: journalAuth?.pid === first!.process!.pid });
    // R4: end the relaunched process, then stop the up while it waits to relaunch.
    for (const o of stack.occurrences()) seen.add(o.launchRequestId);
    const killed = killRecorded(relaunched.process) && await until(() => !processLive(relaunched.process!), 10_000);
    stack.observe();
    const waiting = killed && !stack.state.exited && launchesAfter(stack, seen).length === 0;
    if (!waiting || !stack.signal("SIGTERM")) { setupFailed(LABELS.stopWins, "the up was not waiting to relaunch when the stop was sent"); return relaunchSeen; }
    await until(() => stack.state.exited, 60_000);
    await sleep(5_000);
    stack.observe();
    // Any launch record at all after the stop, a transient or refused one included, violates it.
    const later = launchesAfter(stack, seen).length;
    check(LABELS.stopWins, stack.state.code === 143 && later === 0, { code: stack.state.code, launchesAfterStop: later });
    return relaunchSeen;
  } catch (error) {
    harness("lever stack", error);
    return relaunchSeen;
  } finally { await owned.close?.(); }
}

/** The relaunches the cap allows before the foreground up gives up. */
const CAP_RELAUNCHES = 5;
/** R3 mechanical control: credential protection fails while the relaunch still has zero attempts. */
async function boundedPreflightCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("bounded-preflight", owned, "full");
    const first = stack.running("stack-delivery")[0];
    const launch = stack.underHome(() => serviceDefinitionStore(stack.space).read("stack-delivery")?.record.value.launch);
    const credential = launch?.type === "adapter" && typeof launch.options.creds === "string" ? launch.options.creds : undefined;
    if (!first?.process || !credential) { setupFailed(LABELS.boundedPreflight, "delivery or its credential was not recorded"); return; }
    writeFileSync(credential, "invalid delivery credential\n", { mode: 0o600 });
    if (!killRecorded(first.process)) { setupFailed(LABELS.boundedPreflight, "the initial delivery process could not be ended"); return; }
    const ended = await until(() => stack.state.exited, 30_000);
    const record = relaunchRecordOf(stack, first.instanceId, "delivery");
    check(LABELS.boundedPreflight, ended && stack.state.code === 5 && (record?.attempts ?? 0) === 0
      && /dead predecessor could not be verified/.test(stack.io.err), { ended, code: stack.state.code, attempts: record?.attempts ?? 0 });
  } catch (error) { harness("bounded preflight stack", error); }
  finally { await owned.close?.(); }
}

/** R3: use an invalid served-endpoint store binding as a post-admission startup failure for the
 *  five-launch cap. The child starts, reads the binding and exits before readiness. */
async function boundedCell(relaunchSeen: boolean): Promise<void> {
  if (!relaunchSeen) { notReached(LABELS.bounded, "R1 observed no relaunch"); return; }
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("bounded", owned, "full", ["--serve", "artifacts"]);
    const first = stack.running("stack-delivery")[0];
    if (!first?.process) { setupFailed(LABELS.bounded, "no delivery member was recorded running"); return; }
    await stack.store.put(daemonEndpointKey(stack.space, "artifacts", ARTIFACT_STORE_BINDING_KIND), "unregistered-cap-fixture");
    stack.observe();
    if (!killRecorded(first.process)) { setupFailed(LABELS.bounded, "the initial delivery process could not be ended"); return; }
    const gaveUp = await until(() => stack.state.exited, 15 * 60_000);
    const brokerUp = stack.running("stack-broker").length === 1;
    const deliveryLive = stack.occurrences().filter((o) => o.definition === "stack-delivery" && o.process !== undefined && processLive(o.process)).length;
    const capLine = /The delivery daemon stopped \d+ times? in \d+ minutes? and was not started again\./.test(stack.io.err);
    const record = relaunchRecordOf(stack, first.instanceId, "delivery");
    check(LABELS.bounded, gaveUp && stack.state.code === 5 && record?.attempts === CAP_RELAUNCHES && capLine && record.capped === true && brokerUp
      && !/nats-server exited unexpectedly/.test(stack.io.err) && deliveryLive === 0,
      { exited: gaveUp, code: stack.state.code, attempts: record?.attempts ?? "absent", capLine, cappedRecord: record?.capped ?? "absent", brokerUp, deliveryLive });
  } catch (error) { harness("bounded stack", error); }
  finally { await owned.close?.(); }
}

/** R2: an outside `down --yes` while the up holds the stack. */
async function externalDownCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("external-down", owned);
    stack.observe();
    const before = new Set(stack.occurrences().map((o) => o.launchRequestId));
    assertSmokeSandboxDown(stack.sandbox, ["down", "--yes"], { cwd: stack.mesh, env: stack.env });
    const down = await foregroundCliProbe(cliEntry, tsx, stack.mesh, stack.env, ["down", "--yes"], 120_000);
    await until(() => stack.state.exited, 30_000);
    await sleep(5_000);
    stack.observe();
    const later = launchesAfter(stack, before).length;
    const authLive = stack.occurrences().filter((o) => o.definition === "stack-auth" && o.process !== undefined && processLive(o.process)).length;
    check(LABELS.externalDown, down.code === 0 && stack.state.code === 0 && /Another command completed a stop of this stack/.test(stack.io.err) && later === 0 && authLive === 0,
      { down: down.code, code: stack.state.code, launchesAfterDown: later, authLive });
  } catch (error) { harness("external-down stack", error); }
  finally { await owned.close?.(); }
}

/** R5: the broker dies under the hold. */
async function brokerCrashCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("broker-crash", owned);
    const broker = stack.running("stack-broker")[0];
    stack.flags.brokerKilled = killRecorded(broker?.process);
    await until(() => stack.state.exited, 15_000);
    check(LABELS.brokerCrash, stack.flags.brokerKilled && stack.state.code === 5 && /nats-server exited unexpectedly \(pid \d+\)\. The stack records were kept\. Run `[^`]+` to repair the stack\./.test(stack.io.err),
      { killed: stack.flags.brokerKilled, code: stack.state.code });
  } catch (error) { harness("broker-crash stack", error); }
  finally { await owned.close?.(); }
}

/** R6: the stack operation lock is held by another process when the auth member dies. */
async function lockHeldCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  let lock: MaintenanceLock | undefined;
  try {
    const stack = await stacks.open("lock-held", owned, "full");
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    const first = stack.running("stack-auth")[0];
    // The suite takes the same exclusive lock another stack operation would; it is released in finally.
    lock = acquireMaintenanceLock(stack.mesh, { operation: "relaunch-suite lock holder" });
    const revoked = first !== undefined && await revokeAuthScanner(stack);
    const ended = revoked && await until(() => provenGone(first!), 20_000);
    if (!ended || stack.state.exited) {
      gateMissed(GATES.lockHeldLever, !revoked ? "no scanner connection was found to revoke" : stack.state.exited ? "the foreground up exited" : "the auth member was not proven gone within 20 s");
      for (const label of [LABELS.lockHeldWaits, LABELS.lockHeldResumes]) setupFailed(label, "the lever did not end the auth member");
      return;
    }
    // Long enough for several of the hold's one-second ticks and a backoff of a few seconds.
    await sleep(10_000);
    stack.observe();
    const whileHeld = stack.occurrences().filter((o) => !seen.has(o.launchRequestId)).length;
    check(LABELS.lockHeldWaits, !stack.state.exited && whileHeld === 0, { upRunning: !stack.state.exited, launchesWhileHeld: whileHeld });
    releaseMaintenanceLock(lock);
    lock = undefined;
    await until(() => relaunchesOf(stack, first!.instanceId, seen).length > 0, 30_000);
    const after = relaunchesOf(stack, first!.instanceId, seen)[0];
    check(LABELS.lockHeldResumes, after?.process !== undefined && processLive(after.process), { relaunched: after !== undefined });
  } catch (error) { harness("lock-held stack", error); }
  finally { if (lock) releaseMaintenanceLock(lock); await owned.close?.(); }
}

/** R16: delivery alone exits. Auth stays on its original process while delivery relaunches. */
async function deliveryDownCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("delivery-down", owned, "full", [], { login: true });
    const grantRowsBefore = await freshGrantRows(stack);
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    const delivery = stack.running("stack-delivery")[0], first = stack.running("stack-auth")[0];
    const deliveryGone = delivery?.process !== undefined && first?.process !== undefined && killRecorded(delivery.process) && await until(() => provenGone(delivery), 10_000);
    if (!deliveryGone) {
      gateMissed(GATES.deliveryDownLever, "delivery was not proven gone");
      for (const label of [LABELS.deliveryRelaunch, LABELS.deliveryFreshReadiness, LABELS.deliveryGrantRows]) setupFailed(label, "the lever did not hold");
      return;
    }
    await until(() => {
      const { record } = deliveryEvidence(stack, delivery.instanceId, seen), ready = record?.adapterReadiness;
      return record?.process !== undefined && record.launchRequestId !== delivery.launchRequestId && !seen.has(record.launchRequestId)
        && processLive(record.process) && (record.process.pid !== delivery.process!.pid || record.process.token !== delivery.process!.token)
        && ready?.process.pid === record.process.pid && ready.process.token === record.process.token;
    }, 60_000);
    stack.observe();
    const evidence = deliveryEvidence(stack, delivery.instanceId, seen), next = evidence.occurrence, ready = evidence.record?.adapterReadiness;
    const authNow = stack.running("stack-auth")[0]?.process;
    const firstAuth = first.process!;
    check(LABELS.deliveryRelaunch, next !== undefined && evidence.record?.process !== undefined && processLive(evidence.record.process)
      && (evidence.record.process.pid !== delivery.process!.pid || evidence.record.process.token !== delivery.process!.token)
      && authNow?.pid === firstAuth.pid && authNow.token === firstAuth.token,
      { deliveryRelaunched: next !== undefined, authRestarted: authNow?.pid !== firstAuth.pid || authNow?.token !== firstAuth.token });
    const processBound = next !== undefined && evidence.record?.process !== undefined && processLive(evidence.record.process)
      && ready?.process.pid === evidence.record.process.pid && ready.process.token === evidence.record.process.token;
    check(LABELS.deliveryFreshReadiness, processBound,
      { deliveryLaunchRequestId: evidence.record?.launchRequestId ?? null, deliveryProcess: processDetail(evidence.record?.process), readinessProcess: processDetail(ready?.process), readinessObservedAt: ready?.observedAt ?? null, occurrenceReadySeenAt: next?.readySeenAt ?? null, launches: evidence.launches, upRunning: !stack.state.exited });
    const afterRows = await freshGrantRows(stack);
    check(LABELS.deliveryGrantRows, sameGrantRows(grantRowsBefore, afterRows), { before: grantRowsBefore ?? "not minted", after: afterRows ?? "not minted" });
  } catch (error) { harness("delivery-down stack", error); }
  finally { await owned.close?.(); }
}

/** End both members. The hold must make delivery ready before it launches auth. */
async function orderedRecoveryCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("ordered-recovery", owned, "full", [], { login: true });
    const grantRowsBefore = await freshGrantRows(stack);
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    const delivery = stack.running("stack-delivery")[0], auth = stack.running("stack-auth")[0];
    const deliveryGone = delivery?.process !== undefined && killRecorded(delivery.process) && await until(() => provenGone(delivery), 10_000);
    const authGone = deliveryGone && auth?.process !== undefined && killRecorded(auth.process) && await until(() => provenGone(auth), 10_000);
    if (!authGone) { setupFailed(LABELS.orderedRecovery, "delivery and auth were not both proven gone"); return; }
    if (!delivery || !auth) { setupFailed(LABELS.orderedRecovery, "delivery or auth record disappeared"); return; }
    await until(() => {
      const deliveryNow = deliveryEvidence(stack, delivery.instanceId, seen), authNow = stack.members("stack-auth").find((row) => row.instanceId === auth.instanceId);
      const ready = deliveryNow.record?.adapterReadiness;
      if (!authNow) return false;
      return deliveryNow.occurrence !== undefined && deliveryNow.record?.process !== undefined && processLive(deliveryNow.record.process)
        && ready?.process.pid === deliveryNow.record.process.pid && ready.process.token === deliveryNow.record.process.token
        && authNow.launchRequestId !== auth.launchRequestId && authNow.adapterReadiness !== undefined;
    }, 90_000);
    stack.observe();
    const deliveryNow = deliveryEvidence(stack, delivery.instanceId, seen), authNow = stack.members("stack-auth").find((row) => row.instanceId === auth.instanceId);
    if (!authNow) {
      check(LABELS.orderedRecovery, false, { cause: "the auth instance record disappeared after the recovery wait" });
      notReached(LABELS.orderedGrantRows, "the auth instance record disappeared after the recovery wait");
      return;
    }
    const nextDelivery = deliveryNow.occurrence, nextAuth = stack.occurrences().find((row) => row.definition === "stack-auth" && row.launchRequestId === authNow.launchRequestId);
    const ready = deliveryNow.record?.adapterReadiness, processBound = nextDelivery !== undefined && deliveryNow.record?.process !== undefined
      && processLive(deliveryNow.record.process) && ready?.process.pid === deliveryNow.record.process.pid && ready.process.token === deliveryNow.record.process.token;
    const ordered = processBound && nextDelivery?.readySeenAt !== undefined && nextAuth?.firstSeenAt !== undefined && nextDelivery.readySeenAt <= nextAuth.firstSeenAt;
    check(LABELS.orderedRecovery, ordered,
      { deliveryLaunchRequestId: deliveryNow.record?.launchRequestId ?? null, deliveryProcess: processDetail(deliveryNow.record?.process), readinessProcess: processDetail(ready?.process), readinessObservedAt: ready?.observedAt ?? null, deliveryReadySeenAt: nextDelivery?.readySeenAt ?? null, authLaunches: relaunchesOf(stack, auth.instanceId, seen).map((row) => ({ launchRequestId: row.launchRequestId, firstSeenAt: row.firstSeenAt, process: processDetail(row.process) })), deliveryLaunches: deliveryNow.launches });
    const orderedRows = await freshGrantRows(stack);
    check(LABELS.orderedGrantRows, sameGrantRows(grantRowsBefore, orderedRows), { before: grantRowsBefore ?? "not minted", after: orderedRows ?? "not minted" });
  } catch (error) { harness("ordered recovery stack", error); }
  finally { await owned.close?.(); }
}

type DeliveryRefusalShape = "held" | "process-gone" | "old-not-ready";

/** The three required delivery states keep auth down. Restoring fresh process-bound readiness admits it. */
async function deliveryRefusalCell(shape: DeliveryRefusalShape, label: string): Promise<boolean> {
  const owned: { close?: () => Promise<void> } = {};
  let heldLock: MaintenanceLock | undefined;
  try {
    const stack = await stacks.open(`delivery-${shape}`, owned, "full", [], { login: true });
    const grantRowsBefore = await freshGrantRows(stack);
    stack.observe();
    const delivery = stack.running("stack-delivery")[0], auth = stack.running("stack-auth")[0];
    if (!delivery?.process || !auth?.process) { setupFailed(label, "delivery or auth was not running"); return false; }
    const claimBefore = await planeClaim(stack);
    if (!claimBefore) { setupFailed(label, "the auth plane claim could not be read"); return false; }
    const deliveryProcess = delivery.process, deliverySeen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    let deliveryControl: ServiceInstanceSnapshot | undefined;
    if (shape !== "old-not-ready") heldLock = acquireMaintenanceLock(stack.mesh, { operation: `hold delivery ${shape} for refusal cell` });
    // The store resolves COTAL_HOME when read or commit runs, so the complete operation belongs
    // inside underHome. Constructing it there and calling it later reads the suite runner's home.
    if (shape === "held") {
      const current = stack.underHome(() => serviceInstanceStore(stack.space).read(delivery.instanceId));
      if (!current || !killRecorded(deliveryProcess, "SIGSTOP")) { setupFailed(label, "delivery could not be held"); return false; }
      deliveryControl = current;
      stack.underHome(() => serviceInstanceStore(stack.space).commit(delivery.instanceId, current, { ...current.record.value, readiness: "not-checked", adapterReadiness: undefined, updatedAt: new Date().toISOString() }));
    } else if (shape === "process-gone") {
      const ended = killRecorded(deliveryProcess) && await until(() => provenGone(delivery), 10_000);
      if (!ended) { setupFailed(label, "delivery was not proven gone"); return false; }
      const current = stack.underHome(() => serviceInstanceStore(stack.space).read(delivery.instanceId));
      if (!current) { setupFailed(label, "delivery record disappeared"); return false; }
      deliveryControl = current;
      stack.underHome(() => serviceInstanceStore(stack.space).commit(delivery.instanceId, current, { ...current.record.value, state: "stopped", updatedAt: new Date().toISOString() }));
    }
    if (shape === "old-not-ready") {
      const current = stack.underHome(() => serviceInstanceStore(stack.space).read(delivery.instanceId));
      if (!current) { setupFailed(label, "delivery record disappeared"); return false; }
      stack.underHome(() => serviceInstanceStore(stack.space).commit(delivery.instanceId, current, { ...current.record.value, readiness: "not-checked", adapterReadiness: undefined, updatedAt: new Date().toISOString() }));
    }
    if (heldLock) { releaseMaintenanceLock(heldLock); heldLock = undefined; }
    const authEnded = killRecorded(auth.process) && await until(() => provenGone(auth), 10_000);
    if (!authEnded) { setupFailed(label, "auth was not proven gone"); return false; }
    const claimAfterAuthExit = await planeClaim(stack);
    const seenAuth = new Set(stack.occurrences().map((o) => o.launchRequestId));
    await sleep(10_000);
    const refused = launchesAfter(stack, seenAuth).length === 0;
    const claimDuring = await planeClaim(stack);
    if (!claimDuring) { setupFailed(label, "the auth plane claim disappeared during refusal"); return false; }
    if (shape === "held" || shape === "process-gone") {
      const current = stack.underHome(() => serviceInstanceStore(stack.space).read(delivery.instanceId));
      if (!current || !deliveryControl || shape === "held" && !killRecorded(deliveryProcess)) { setupFailed(label, "delivery could not be prepared for the control"); return false; }
      if (shape === "held" && !(await until(() => !processLive(deliveryProcess), 10_000))) { setupFailed(label, "held delivery was not proven gone for the control"); return false; }
      stack.underHome(() => serviceInstanceStore(stack.space).commit(delivery.instanceId, current, { ...deliveryControl.record.value, updatedAt: new Date().toISOString() }));
    }
    if (shape === "old-not-ready" && !(killRecorded(deliveryProcess) && await until(() => provenGone(delivery), 10_000))) { setupFailed(label, "old delivery process was not proven gone for the control"); return false; }
    await until(() => {
      const deliveryNow = deliveryEvidence(stack, delivery.instanceId, deliverySeen), authNow = stack.members("stack-auth").find((row) => row.instanceId === auth.instanceId);
      const ready = deliveryNow.record?.adapterReadiness;
      if (!authNow) return false;
      return deliveryNow.occurrence !== undefined && deliveryNow.record?.process !== undefined && processLive(deliveryNow.record.process)
        && ready?.process.pid === deliveryNow.record.process.pid && ready.process.token === deliveryNow.record.process.token
        && authNow.launchRequestId !== auth.launchRequestId && authNow.adapterReadiness !== undefined;
    }, 90_000);
    stack.observe();
    const deliveryNow = deliveryEvidence(stack, delivery.instanceId, deliverySeen), authNow = stack.members("stack-auth").find((row) => row.instanceId === auth.instanceId);
    if (!authNow) {
      check(label, false, { cause: "the auth instance record disappeared after the refusal control wait" });
      return false;
    }
    const newDelivery = deliveryNow.occurrence, control = stack.occurrences().find((row) => row.definition === "stack-auth" && row.launchRequestId === authNow.launchRequestId);
    const ready = deliveryNow.record?.adapterReadiness, processBound = newDelivery !== undefined && deliveryNow.record?.process !== undefined
      && processLive(deliveryNow.record.process) && ready?.process.pid === deliveryNow.record.process.pid && ready.process.token === deliveryNow.record.process.token;
    const rows = await freshGrantRows(stack);
    check(label, refused && processBound && newDelivery?.readySeenAt !== undefined && control?.firstSeenAt !== undefined && newDelivery.readySeenAt <= control.firstSeenAt && sameGrantRows(grantRowsBefore, rows),
      { authLaunchesWhileRefused: launchesAfter(stack, seenAuth).length, deliveryLaunchRequestId: deliveryNow.record?.launchRequestId ?? null, deliveryProcess: processDetail(deliveryNow.record?.process), readinessProcess: processDetail(ready?.process), readinessObservedAt: ready?.observedAt ?? null, deliveryReadySeenAt: newDelivery?.readySeenAt ?? null, authFirstSeenAt: control?.firstSeenAt ?? null, before: grantRowsBefore ?? "not minted", after: rows ?? "not minted" });
    return claimAfterAuthExit !== undefined
      && claimBefore.claimId === claimAfterAuthExit.claimId && claimAfterAuthExit.claimId === claimDuring.claimId
      && claimBefore.generation === claimAfterAuthExit.generation && claimAfterAuthExit.generation === claimDuring.generation;
  } catch (error) { harness(`${shape} delivery refusal stack`, error); return false; }
  finally { if (heldLock) releaseMaintenanceLock(heldLock); await owned.close?.(); }
}

/** R9: a hangup while the relaunch holds the stack lock and its start runs. */
async function hangupInFlightCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("hangup-in-flight", owned, "full");
    const inFlight = await leverUntilRelaunchInFlight(stack);
    if ("setup" in inFlight) { setupFailed(LABELS.hangupInFlight, inFlight.setup); return; }
    if (!stack.signal("SIGHUP")) { setupFailed(LABELS.hangupInFlight, "the foreground up had exited before the hangup"); return; }
    await until(() => stack.state.exited, 90_000);
    await sleep(2_000);
    stack.observe();
    const lockLeft = readMaintenanceLockHolder(stack.mesh)?.owner.pid === stack.holderPid;
    // The request seen starting before the hangup, graded by its own id after it.
    const outcome = settledOutcome(stack, inFlight.first.instanceId, inFlight.request);
    check(LABELS.hangupInFlight, stack.state.code === 129 && !lockLeft && outcome.settled,
      { code: stack.state.code, lockLeftByExitedUp: lockLeft, launchOutcome: outcome.outcome });
  } catch (error) { harness("hangup-in-flight stack", error); }
  finally { await owned.close?.(); }
}

/** The stack operation lock file, read so that absent is told apart from unreadable: a missing file is
 *  `absent`; a present regular bounded file that parses names its owner pid; anything else is `unreadable`. */
function lockFileState(root: string): { kind: "absent" } | { kind: "held"; pid: unknown } | { kind: "unreadable" } {
  const path = maintenancePaths(root).lock;
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 64 * 1024) return { kind: "unreadable" };
    const value = JSON.parse(readFileSync(path, "utf8")) as { owner?: { pid?: unknown } };
    return { kind: "held", pid: value.owner?.pid };
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "absent" } : { kind: "unreadable" };
  }
}

/** R14: inside the owned handle's exit event, in that one synchronous step, read the exit code, the
 *  fresh request's record by its id and the lock file. Nothing later is read. This is an observation at
 *  exit; the ordering before exit (hold and signal protection kept until settlement) is not graded here. */
async function drainAtExitCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("drain-at-exit", owned, "full");
    const inFlight = await leverUntilRelaunchInFlight(stack);
    if ("setup" in inFlight) { setupFailed(LABELS.drainAtExit, inFlight.setup); return; }
    let atExit: { code: number | null; request: { settled: boolean; outcome: string }; lock: ReturnType<typeof lockFileState> } | undefined;
    const armed = stack.onExit((code) => {
      atExit = { code, request: settledOutcome(stack, inFlight.first.instanceId, inFlight.request), lock: lockFileState(stack.mesh) };
    });
    if (!armed || !stack.signal("SIGHUP")) { setupFailed(LABELS.drainAtExit, "the foreground up had exited before the read at its exit was armed"); return; }
    await until(() => stack.state.exited, 90_000);
    if (!atExit) { notReached(LABELS.drainAtExit, "the read at the foreground up's exit was not made in its exit event"); return; }
    const seen: { code: number | null; request: { settled: boolean; outcome: string }; lock: ReturnType<typeof lockFileState> } = atExit;
    const lock = seen.lock.kind === "held" ? `held by ${seen.lock.pid === stack.holderPid ? "the exited up" : "another process"}` : seen.lock.kind;
    // Printed on every graded run, so what a pass was read from is visible.
    console.log(`  R14 at exit: code ${seen.code ?? "none"}, request ${seen.request.outcome}, lock file ${lock}`);
    if (seen.lock.kind === "unreadable") { notReached(LABELS.drainAtExit, "the lock file could not be read at exit, so absent could not be told from present"); return; }
    check(LABELS.drainAtExit, seen.code === 129 && seen.request.settled && seen.lock.kind === "absent", { code: seen.code, request: seen.request.outcome, lockFile: lock });
  } catch (error) { harness("drain-at-exit stack", error); }
  finally { await owned.close?.(); }
}

/** R10: a stop signal while the relaunch holds the stack lock and its start runs. */
async function stopInFlightCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("stop-in-flight", owned, "full");
    const inFlight = await leverUntilRelaunchInFlight(stack);
    if ("setup" in inFlight) { setupFailed(LABELS.stopInFlight, inFlight.setup); return; }
    if (!stack.signal("SIGTERM")) { setupFailed(LABELS.stopInFlight, "the foreground up had exited before the stop"); return; }
    await until(() => stack.state.exited, 120_000);
    await sleep(2_000);
    stack.observe();
    const lockLeft = readMaintenanceLockHolder(stack.mesh)?.owner.pid === stack.holderPid;
    const live = (["stack-broker", "stack-delivery", "stack-auth"] as const).flatMap((d) => stack.members(d)).filter((m) => m.process !== undefined && !provenGone(m)).length;
    const waited = /Stop requested; the whole-stack stop runs once the start settles/.test(stack.io.err);
    check(LABELS.stopInFlight, stack.state.code === 143 && waited && !lockLeft && live === 0, { code: stack.state.code, waitNotice: waited, lockLeftByExitedUp: lockLeft, membersLive: live });
  } catch (error) { harness("stop-in-flight stack", error); }
  finally { await owned.close?.(); }
}

/** R11: the relaunch record is made unreadable after one relaunch, then the member ends again. */
async function unreadableRecordCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("unreadable-record", owned, "full");
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    const first = stack.running("stack-auth")[0];
    if (!first?.process || !(await revokeAuthScanner(stack)) || !(await until(() => provenGone(first), 20_000))) { setupFailed(LABELS.unreadableRecord, "the lever did not end the auth member"); return; }
    await until(() => relaunchesOf(stack, first.instanceId, seen).length > 0 && relaunchesOf(stack, first.instanceId, seen)[0]!.readyAt !== undefined, 60_000);
    const relaunched = relaunchesOf(stack, first.instanceId, seen)[0];
    const record = relaunchRecordOf(stack, first.instanceId);
    if (!relaunched?.process || !record) { setupFailed(LABELS.unreadableRecord, !relaunched?.process ? "no first relaunch was observed" : "no relaunch record was found after the first relaunch"); return; }
    writeFileSync(record.path, "{ this is not a relaunch record\n", { mode: 0o600 });
    for (const o of stack.occurrences()) seen.add(o.launchRequestId);
    if (!killRecorded(relaunched.process) || !(await until(() => !processLive(relaunched.process!), 10_000))) { setupFailed(LABELS.unreadableRecord, "the relaunched member was not proven gone"); return; }
    await sleep(30_000);
    stack.observe();
    const launches = launchesAfter(stack, seen).length;
    const after = relaunchRecordOf(stack, first.instanceId);
    check(LABELS.unreadableRecord, launches === 0, { launchesAfterCorruption: launches, recordRewrittenWithAttempts: after?.attempts ?? "unreadable" });
  } catch (error) { harness("unreadable-record stack", error); }
  finally { await owned.close?.(); }
}

/** R12: a space name that `space create` admits but the record's file name pattern did not. */
async function underscoreSpaceCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    let stack: Stack;
    try { stack = await stacks.open("underscore", owned, "full", [], { space: "_auth-relaunch-underscore" }); }
    catch (error) {
      if (error instanceof Error && error.message === "space create refused") { setupFailed(LABELS.underscoreSpace, "space create refused a name starting with an underscore"); return; }
      throw error;
    }
    stack.observe();
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    const first = stack.running("stack-auth")[0];
    if (!first?.process || !(await revokeAuthScanner(stack)) || !(await until(() => provenGone(first), 20_000))) { setupFailed(LABELS.underscoreSpace, "the lever did not end the auth member"); return; }
    await until(() => relaunchesOf(stack, first.instanceId, seen).length > 0, 30_000);
    if (relaunchesOf(stack, first.instanceId, seen).length === 0) { notReached(LABELS.underscoreSpace, "no relaunch"); return; }
    const record = relaunchRecordOf(stack, first.instanceId);
    check(LABELS.underscoreSpace, record !== undefined && record.attempts >= 1, { record: record ? "present" : "absent", attempts: record?.attempts ?? 0 });
  } catch (error) { harness("underscore stack", error); }
  finally { await owned.close?.(); }
}

/** R15: the record carries a cap set longer ago than the 10 minute window, with an empty attempt list, so the
 *  window holds no attempt. The running foreground up's relauncher meets the member's exit and must count from
 *  the window: it starts the member again. The suite writes the record before the member ends. */
async function agedCapCell(): Promise<void> {
  const owned: { close?: () => Promise<void> } = {};
  try {
    const stack = await stacks.open("aged-cap", owned, "full");
    stack.observe();
    const first = stack.running("stack-auth")[0];
    if (!first?.process) { setupFailed(LABELS.agedCap, "no auth member was recorded running"); return; }
    const seen = new Set(stack.occurrences().map((o) => o.launchRequestId));
    const agedAt = new Date(Date.now() - 11 * 60_000).toISOString();
    // The record's name is built from the space's key, as the product's per-space files are.
    writeFileSync(join(stack.mesh, ".cotal", `auth-relaunch.${spaceKey(stack.space)}.json`), `${JSON.stringify({ v: 1, instanceId: first.instanceId, attempts: [], cappedAt: agedAt })}\n`, { mode: 0o600 });
    if (!(await revokeAuthScanner(stack)) || !(await until(() => provenGone(first), 20_000))) { setupFailed(LABELS.agedCap, "the lever did not end the auth member"); return; }
    await until(() => stack.state.exited || relaunchesOf(stack, first.instanceId, seen).length > 0, 60_000);
    const relaunches = relaunchesOf(stack, first.instanceId, seen).length;
    check(LABELS.agedCap, !stack.state.exited && relaunches > 0, { upExited: stack.state.exited, code: stack.state.code, relaunches });
  } catch (error) { harness("aged-cap stack", error); }
  finally { await owned.close?.(); }
}

/** R8: a relaunch removes only the dead auth member's own pid pair. A --no-manager user stack leaves no other
 *  component's real stale pair beside it, and a planted pair is not graded, so the cell is NOT REACHED. */
function otherStaleCell(): void {
  notReached(LABELS.otherStaleKept, "no other component leaves a real stale pid pair on this stack, and a planted one is not graded");
}

try {
  const relaunchSeen = await relaunchCells();
  await boundedPreflightCell();
  await boundedCell(relaunchSeen);
  await externalDownCell();
  await brokerCrashCell();
  await lockHeldCell();
  await deliveryDownCell();
  await orderedRecoveryCell();
  const claims = [
    await deliveryRefusalCell("held", LABELS.deliveryHeldDown),
    await deliveryRefusalCell("process-gone", LABELS.deliveryGoneRecord),
    await deliveryRefusalCell("old-not-ready", LABELS.deliveryOldNotReady),
  ];
  check(LABELS.claimUnchanged, claims.every(Boolean), { unchanged: claims });
  otherStaleCell();
  await hangupInFlightCell();
  await drainAtExitCell();
  await stopInFlightCell();
  await unreadableRecordCell();
  await underscoreSpaceCell();
  await agedCapCell();
} finally { stacks.finish(); }
const ran = passed + failed + unreached;
if (ran !== CELLS) { failed++; console.log(`  ✗ FAIL: cell count: ran ${ran}, expected ${CELLS}`); }
// The sentinel counts graded cells only; NOT REACHED cells are reported beside it, never as failed.
console.log(`foreground-auth-relaunch: passed=${passed} failed=${failed} not-reached=${unreached}`);
emitSentinel({ cells: passed + failed, passed, failed });
if (setupMissed > 0) console.log(`  setup did not hold for ${setupMissed} cell(s); those requirements were not checked`);
process.exit(failed || setupMissed || stacks.cleanupFailures.length ? 1 : 0);
