/**
 * A `models` read answered while the Manager is still starting.
 *
 * A Manager serves its `models` operation from the moment its service endpoint is registered, while its
 * start still runs: it recovers sleeping seats, stands up its goal writer and session plane, and
 * reconciles predecessor goals before `start()` resolves. A `models` reply in that window can carry an
 * error row for an application whose catalog was simply not readable yet, which reads as a failure,
 * while a reply after `start()` resolves, with nothing changed, lists the same application's models.
 *
 * The mechanism is chosen by reading, not by a measurement of the row's text: the Manager re-reads its
 * application PATH on every `models` read, and on a hosted Manager that read can fail while the boot
 * competes for the machine. Here the Manager's existing `readApplicationPath` option is that reader:
 * it fails while `start()` is running and succeeds once it has resolved. Nothing in product code is
 * replaced. A fixture connector with a working catalog names its program in `requires`, and that
 * program is only on the account's application PATH, not on the service's own PATH, as an application
 * installed for the signed-in user is on a hosted Manager. A failed read therefore cannot find it.
 *
 * Graded: no `models` reply asked before `start()` resolved carries an error row for the fixture
 * application. Each such read is answered once, within its own deadline, with either the catalog or
 * the `unavailable` refusal the Manager gives a spawn during boot, never left unanswered. The read
 * after `start()` lists the application's models with no error. When no reply lands between the
 * endpoint's registration and `start()` resolving, the first two are NOT REACHED with a fixed reason. The
 * error-row cell is also NOT REACHED when no early reply carried the catalog. A read whose own budget
 * ended well before the start settled must be refused as unavailable; NOT REACHED when the start beat
 * every early read.
 *
 * The refusal path does not wait on load: at registration a ladder of reads is sent at once, with
 * deadlines from 1000 ms (a budget of zero after the 1 s reply margin, so a read that lands while the
 * start runs is refused at once) upwards in 50 ms steps. A second fixture application lists its models
 * only after SLOW_MS, so a read whose budget ends just after the start settles shows whether the Manager
 * gives that application its time or writes an error row against it.
 *
 * A second Manager in its own space is stopped while a models read is held for its start. That start has
 * real work after registration: its goal index holds PREDECESSOR_GOALS goals its own dead predecessor
 * accepted (its instance id, which a restart keeps), written with core's recordGoalIndex, bindGoal and
 * createGoal and past their readiness window, so the start settles each before it ends. Graded: no
 * catalog is read once the stop began. Its stop time is printed. MAIN_PREDECESSOR_GOALS seeds the first
 * Manager the same way; it is 0, and is raised only if the start window is not reached.
 *
 * Reads held for the start and released together must read the slow application's catalog once between
 * them. A third Manager, slowed the same way, has reads held for its start share a probe of an application
 * that never answers; a read sent after that start, which was not held, must start its own probe.
 *
 * Run: pnpm smoke:models-during-boot
 */
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { DEV_OWNER, EpEnvelopeError, actionContext, bindGoal, createGoal, digestIdToken, ensureAuthorityStores, epCall, isReachable, mintLifecycleUid, newIdentity, recordGoalIndex, registry, setupSpaceStreams, type Connector, type GoalRef } from "@cotal-ai/core";
import { jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import { createManagerInstanceIdentity } from "@cotal-ai/workspace";
import { connect } from "@nats-io/transport-node";
import { SMOKE_BROKER_TOKEN, emitSentinel, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { MANAGER_CONTRACTS, MANAGER_ENDPOINT } from "../src/manager-service-contract.js";
import { Manager } from "../src/manager.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
let passed = 0, failed = 0, unreached = 0;
const check = (name: string, ok: boolean, observed?: unknown): void => {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}${observed === undefined ? "" : ` ${JSON.stringify(observed).slice(0, 1500)}`}`); }
};
const notReached = (name: string, reason: string): void => { unreached++; console.log(`  NOT REACHED: ${name} (${reason})`); };

const CELL = "a models read answered while the Manager is still starting carries no error row for an application whose catalog the Manager lists once started";
const BOUNDED = "a models read asked while the Manager is still starting is answered once within its deadline, with the catalog or the boot refusal";
const AFTER = "a models read after start lists the application with no error row";
const REFUSED = "a models read refused while the Manager is still starting is refused as unavailable and not executed";
const NEAR = "a models read whose budget ends just after the start settles writes no error row for an application it gave no time";
const STOPPED = "a models read held for a start that a stop ends reads no catalog once the stop began";
const BURST = "models reads held for the start and released together read the slow application's catalog once";
const HUNG = "after held reads share a probe that never answers and are refused, a read that was not held probes again within its own budget";
// The Manager's own reply margin: a deadline of MARGIN_MS leaves a budget of zero.
const MARGIN_MS = 1000;
const LADDER = Array.from({ length: 61 }, (_, i) => MARGIN_MS + i * 50);
const APP = "boot-models-app", PROGRAM = "boot-models-app-bin", SLOW_APP = "boot-models-slow", SLOW_MS = 800;
// By reading, each settle is about six records round trips (status, spec, the uncertain terminal, the index
// clear), a few ms on a loopback broker: 200 goals keep a start running for about 1 to 3 s after
// registration. The printed start time says whether that held.
const PREDECESSOR_GOALS = 200, MAIN_PREDECESSOR_GOALS = 0;

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const workspaceRoot = join(dir, "ws");
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
process.env.XDG_CONFIG_HOME = join(dir, "xdg");
process.env.DO_NOT_TRACK = "1";
const apps = join(dir, "apps");
mkdirSync(apps);
writeFileSync(process.platform === "win32" ? join(apps, `${PROGRAM}.cmd`) : join(apps, PROGRAM),
  process.platform === "win32" ? "@exit /b 0\r\n" : "#!/bin/sh\nexit 0\n", { mode: 0o700 });
// The service's own PATH does not hold the program; only the account's application PATH does.
const accountPath = [apps, process.env.PATH ?? ""].join(delimiter);

const app: Connector = { kind: "connector", name: APP, requires: [PROGRAM], buildLaunch: () => ({ command: PROGRAM, args: [] }),
  listModels: () => ({ source: "fixture catalog", models: [{ id: "boot-model" }] }) };
// Every catalog read of either fixture is timed, so the stop cell can count reads that began after the stop.
const catalogReads: number[] = [], slowReads: number[] = [];
app.listModels = () => { catalogReads.push(performance.now()); return { source: "fixture catalog", models: [{ id: "boot-model" }] }; };
const slow: Connector = { kind: "connector", name: SLOW_APP, requires: [], buildLaunch: () => ({ command: "true", args: [] }),
  listModels: async () => { const at = performance.now(); catalogReads.push(at); slowReads.push(at); await wait(SLOW_MS); return { source: "fixture catalog", models: [{ id: "slow-model" }] }; } };
// Answers at once until the hang cell arms it; then each probe never settles.
let hangArmed = false, hangReads = 0;
const hang: Connector = { kind: "connector", name: "boot-models-hang", requires: [], buildLaunch: () => ({ command: "true", args: [] }),
  listModels: () => {
    if (!hangArmed) return { source: "fixture catalog", models: [{ id: "hang-model" }] };
    hangReads++;
    return new Promise<never>(() => {});
  } };
registry.register(app, slow, hang);

const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = `boot-models-${process.pid}`;
const broker = spawn("nats-server", ["-js", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);

// The PATH read fails while start() runs, as a hosted Manager's read can while boot competes for the
// machine, and succeeds once start() has resolved.
let starting = true;
const readApplicationPath = async () => starting
  ? { unavailableReason: "Could not refresh the account's application PATH: reading PATH timed out after 1.5 seconds. Check that the login shell returns an absolute PATH promptly, then try again." }
  : { path: accountPath };

// The endpoint goes live when the Manager logs its registration; the asker starts then.
let registered = false, registeredAt = Infinity, registrations = 0;
const oldError = console.error;
console.error = (...args: unknown[]) => {
  const line = args.map(String).join(" ");
  if (/^manager service endpoint registered: /.test(line) || /^remote manager service endpoint activated: /.test(line)) {
    registrations++;
    if (!registered) { registered = true; registeredAt = performance.now(); }
  }
  oldError(...args);
};

type Row = { agent: string; supported?: boolean; models?: unknown[]; error?: string };
type Answer = { during: boolean; ok: boolean; row?: Row; slowRow?: Row; code?: string; outcome?: string; deadlineMs: number; ms: number; asked: number };
let manager2: InstanceType<typeof Manager> | undefined;
let manager3: InstanceType<typeof Manager> | undefined;
let manager: InstanceType<typeof Manager> | undefined;
let nc: Awaited<ReturnType<typeof connect>> | undefined;
try {
  for (let i = 0; i < 100 && !(await isReachable(servers)); i++) await wait(50);
  if (!(await isReachable(servers))) throw new Error("owned broker did not start");
  nc = await connect({ servers });
  const caller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
  const ask = async (deadlineMs = 5000, target = space): Promise<Answer> => {
    const during = starting, asked = Math.round(performance.now());
    const { reply } = await epCall(nc!, target, { mode: "one" },
      { endpoint: "manager", command: "models", contract: MANAGER_CONTRACTS.models, caller, args: {} },
      { deadlineMs, currentEpoch: async () => 0 });
    const ms = Math.round(performance.now() - asked);
    if (!reply.ok) return { during, ok: false, code: reply.error.code, outcome: reply.error.outcome, deadlineMs, ms, asked };
    const catalogs = (reply.data as { catalogs?: Row[] } | undefined)?.catalogs ?? [];
    return { during, ok: true, row: catalogs.find((row) => row.agent === APP), slowRow: catalogs.find((row) => row.agent === SLOW_APP), deadlineMs, ms, asked };
  };
  /** Write `count` goals this workspace's own dead predecessor accepted, past their readiness window. */
  const seedPredecessorGoals = async (root: string, target: string, count: number): Promise<void> => {
    const predecessor = createManagerInstanceIdentity(root, target, () => ({ instanceId: mintLifecycleUid(), serveIdentity: newIdentity() })).instanceId;
    // No Manager has set this space up yet: a goal's bind is published to the endpoint plane's streams,
    // and a publish with no stream fails, so the space is set up as a Manager's first start would.
    await setupSpaceStreams({ servers, space: target });
    await ensureAuthorityStores(await jetstreamManager(nc!), new Kvm(nc!), target);
    const goals = await actionContext(nc!, target);
    for (let i = 0; i < count; i++) {
      const goalId = digestIdToken(`boot-models-predecessor-${target}-${i}`);
      const ref: GoalRef = { endpoint: MANAGER_ENDPOINT, caller, goalId };
      await recordGoalIndex(goals, ref, predecessor);
      await bindGoal(goals, ref, goalId);
      await createGoal(goals, ref, {
        fingerprint: goalId, command: "spawn", caller: { id: `${caller.owner}.${caller.actor}`, lifecycleUid: caller.uid },
        acceptedEpoch: 0, requestId: goalId, sourceSeq: 0, acceptedAt: Date.now() - 60_000, readinessDeadlineMs: 1_000,
      });
    }
  };

  /** A third Manager whose start settles predecessor goals. Reads held for its start share a probe of an
   *  application that never answers and are refused when their budget is spent; a read sent after the
   *  start, which was not held, must start its own probe and answer within its own deadline. */
  async function hungSharedProbe(): Promise<void> {
    const space3 = `${space}-hang`, root3 = join(dir, "ws-hang");
    mkdirSync(join(root3, ".cotal", "agents"), { recursive: true });
    try { await seedPredecessorGoals(root3, space3, PREDECESSOR_GOALS); }
    catch (error) {
      return notReached(HUNG, `the third space's predecessor goals could not be written (error class: ${error instanceof EpEnvelopeError ? error.code : "other"})`);
    }
    hangArmed = true;
    const before = registrations;
    manager3 = new Manager({ space: space3, servers, runtime: "pty", workspaceRoot: root3 });
    let running = true, settled = Infinity;
    const started3 = manager3.start().catch(() => {}).finally(() => { running = false; settled = performance.now(); });
    while (registrations === before && running) await wait(2);
    if (!running) return notReached(HUNG, "the third Manager's start ended before its endpoint registered");
    const heldAnswers = await Promise.all([0, 1, 2].map(() => ask(8000, space3).catch(() => undefined)));
    await started3;
    const woke = heldAnswers.filter((answer) => answer !== undefined && answer.asked + answer.ms > settled);
    const heldRefused = woke.filter((answer) => !answer!.ok && answer!.code === "unavailable").length;
    const heldProbes = hangReads;
    const later = await ask(1500, space3).catch(() => undefined);
    const laterProbes = hangReads - heldProbes;
    console.log(`  hung shared probe: held reads woken=${woke.length}, refused=${heldRefused}, probes by held reads=${heldProbes}, probes by the later read=${laterProbes}, later read ms=${later?.ms ?? "no-reply"}`);
    if (woke.length < 2) return notReached(HUNG, "fewer than two held reads woke when the start settled");
    if (heldProbes !== 1 || heldRefused !== woke.length) return notReached(HUNG, "the held reads did not share one refused probe");
    check(HUNG, later !== undefined && later.ok && laterProbes === 1 && later.ms <= later.deadlineMs,
      { "later-read": later === undefined ? "no-reply" : later.ok ? "answered" : `refused:${later.code}`, "later-read-probes": laterProbes, "later-read-ms": later?.ms ?? "no-reply", "later-read-deadline-ms": 1500 });
  }

  /** A second Manager, stopped while a models read waits for its start. A setup throw here names only this cell. */
  async function stopDuringHeldRead(): Promise<void> {
    const space2 = `${space}-stop`, root2 = join(dir, "ws-stop");
    mkdirSync(join(root2, ".cotal", "agents"), { recursive: true });
    try { await seedPredecessorGoals(root2, space2, PREDECESSOR_GOALS); }
    catch (error) {
      return notReached(STOPPED, `the second space's predecessor goals could not be written (error class: ${error instanceof EpEnvelopeError ? error.code : "other"})`);
    }
    const before = registrations;
    manager2 = new Manager({ space: space2, servers, runtime: "pty", workspaceRoot: root2 });
    let running = true;
    const started2 = manager2.start().catch(() => {}).finally(() => { running = false; });
    while (registrations === before && running) await wait(2);
    if (!running) return notReached(STOPPED, "the second Manager's start ended before its endpoint registered");
    const held = ask(8000, space2).then((answer) => answer.ok ? "catalog" : answer.code === "unavailable" ? "unavailable" : "other", () => "no-reply");
    await wait(300);
    if (!running) return notReached(STOPPED, "the second Manager's start ended before the stop began");
    const stopBegan = performance.now();
    await manager2.stop({ withAgents: true }).catch(() => {});
    const stopMs = Math.round(performance.now() - stopBegan);
    manager2 = undefined;
    await started2;
    const outcome = await held;
    const readsAfterStop = catalogReads.filter((at) => at >= stopBegan).length;
    console.log(`  stop during a held read: predecessor goals=${PREDECESSOR_GOALS}, stop ms=${stopMs}, held read=${outcome}, catalog reads after the stop began=${readsAfterStop}`);
    check(STOPPED, readsAfterStop === 0 && outcome === "unavailable", { "catalog-reads-after-stop": readsAfterStop, "held-read": outcome, "stop-ms": stopMs });
  }

  if (MAIN_PREDECESSOR_GOALS) await seedPredecessorGoals(workspaceRoot, space, MAIN_PREDECESSOR_GOALS);
  manager = new Manager({ space, servers, runtime: "pty", workspaceRoot, readApplicationPath });
  let settledAt = Infinity;
  const started = manager.start().finally(() => { starting = false; settledAt = performance.now(); });
  const early: Answer[] = [];
  // A call that throws during start (not a reply) is counted by its closed class, never its text.
  const callFailures = new Map<string, number>();
  // Ask from the registration until start() resolves; an answer counts as early only if it was asked
  // while start() had not resolved.
  const record = async (deadlineMs: number): Promise<void> => {
    try { const answer = await ask(deadlineMs); if (answer.during) early.push(answer); }
    catch (error) {
      const code = error instanceof EpEnvelopeError ? error.code : "other";
      callFailures.set(code, (callFailures.get(code) ?? 0) + 1);
    }
  };
  // At registration the whole ladder is sent at once; then 5 s reads follow one after another until start settles.
  const asking = (async () => {
    while (!registered && starting) await wait(2);
    if (!starting) return;
    const ladder = Promise.all(LADDER.map(record));
    while (starting) { await record(5000); await wait(5); }
    await ladder;
  })();
  await started;
  await asking;
  const after = await ask();

  const afterClean = after.ok && after.row !== undefined && after.row.error === undefined && (after.row.models?.length ?? 0) > 0;
  console.log(`  early replies=${early.length}, early error rows=${early.filter((a) => a.ok && a.row?.error !== undefined).length}, early refusals=${early.filter((a) => !a.ok).length}, after=${afterClean ? "listed" : "not-listed"}`);
  const failureClasses = [...callFailures.entries()].map(([code, n]) => `${code}=${n}`).join(",") || "none";
  console.log(`  calls that threw during start: ${failureClasses}`);
  console.log(`  predecessor goals=${MAIN_PREDECESSOR_GOALS}, start after registration ms=${Number.isFinite(registeredAt) ? Math.round(settledAt - registeredAt) : "not-registered"}`);
  const withCatalog = early.filter((answer) => answer.ok && answer.row !== undefined && answer.row.error === undefined).length;
  console.log(`  early replies with the application's catalog=${withCatalog}`);
  const budgetEnd = (answer: Answer) => answer.asked + answer.deadlineMs - MARGIN_MS;
  // Near: the read's budget ended after the start settled, but by less than the slow application needs.
  const near = early.filter((answer) => budgetEnd(answer) - settledAt > 50 && budgetEnd(answer) - settledAt < SLOW_MS - 50);
  const nearSlowErrors = near.filter((answer) => answer.ok && answer.slowRow?.error !== undefined).length;
  const nearRefused = near.filter((answer) => !answer.ok).length;
  console.log(`  early reads whose budget ended just after the start=${near.length}, slow application error rows=${nearSlowErrors}, refused=${nearRefused}`);
  check(AFTER, afterClean, { app: APP, after: afterClean ? "listed" : "not-listed" });
  const unanswered = callFailures.get("deadline-exceeded") ?? 0;
  const late = early.filter((answer) => answer.ms > answer.deadlineMs).length;
  const refusals = early.filter((answer) => !answer.ok);
  const otherRefusals = refusals.filter((answer) => answer.code !== "unavailable").length;
  if (early.length === 0) {
    notReached(CELL, "no models reply was answered between the endpoint's registration and start() resolving");
    notReached(BOUNDED, "no models reply was answered between the endpoint's registration and start() resolving");
  } else {
    const errorRows = early.filter((answer) => answer.ok && answer.row?.error !== undefined);
    if (withCatalog === 0) notReached(CELL, "no early reply carried the application's catalog");
    else check(CELL, errorRows.length === 0, { app: APP, "error-row": errorRows.length ? "yes" : "no", "early-error-rows": errorRows.length, "early-replies": early.length });
    check(BOUNDED, unanswered === 0 && late === 0 && otherRefusals === 0, {
      "early-replies": early.length, "unanswered": unanswered, "past-deadline": late, "unavailable-refusals": refusals.length - otherRefusals,
      "other-refusals": otherRefusals, "max-ms": Math.max(...early.map((answer) => answer.ms)),
    });
  }
  if (refusals.length === 0) notReached(REFUSED, "no early read was refused");
  else {
    const proper = refusals.filter((answer) => answer.code === "unavailable" && answer.outcome === "not-executed").length;
    check(REFUSED, proper === refusals.length, { "early-refusals": refusals.length, "unavailable-not-executed": proper });
  }
  // The burst: reads held for the start all wake when it settles. Each asks the slow application within its
  // 800 ms read; one in-flight read is enough for all of them. Control: at least two held reads woke with a catalog.
  const woken = early.filter((answer) => answer.ok && answer.asked < settledAt && answer.asked + answer.ms > settledAt).length;
  const burstReads = slowReads.filter((at) => at >= settledAt && at < settledAt + SLOW_MS).length;
  console.log(`  held reads released by the start with a catalog=${woken}, slow application catalog reads in the burst=${burstReads}`);
  if (woken < 2) notReached(BURST, "fewer than two held reads were released by the start with a catalog");
  else check(BURST, burstReads === 1, { "released-reads": woken, "slow-catalog-reads": burstReads });
  if (near.length === 0) notReached(NEAR, "no early read's budget ended just after the start settled");
  else check(NEAR, nearSlowErrors === 0 && nearRefused === near.length, { app: SLOW_APP, "near-reads": near.length, "error-row": nearSlowErrors ? "yes" : "no", "error-rows": nearSlowErrors, refused: nearRefused });
  await stopDuringHeldRead();
  await hungSharedProbe();
} catch (error) {
  // A throw before the cell is graded is a setup that did not hold: a closed class only, from the
  // envelope's typed code where there is one, never the error's text or stack.
  const code = error instanceof EpEnvelopeError ? error.code : "other";
  for (const name of [CELL, BOUNDED, AFTER, REFUSED, NEAR, STOPPED, BURST, HUNG]) notReached(name, `setup threw before the cell was graded (error class: ${code})`);
} finally {
  console.error = oldError;
  await nc?.close().catch(() => {});
  await manager?.stop({ withAgents: true }).catch(() => {});
  await manager2?.stop({ withAgents: true }).catch(() => {});
  await manager3?.stop({ withAgents: true }).catch(() => {});
  broker.kill("SIGKILL");
  for (let i = 0; i < 100 && broker.exitCode === null && broker.signalCode === null; i++) await wait(20);
  releaseBroker();
  rmSync(dir, { recursive: true, force: true });
}
if (unreached) console.log(`  ${unreached} cell(s) not reached; the run is not complete`);
console.log(`\n${passed} passed, ${failed} failed`);
emitSentinel({ passed, failed });
process.exit(failed || unreached ? 1 : 0);
