/**
 * A lost rollback is retried on its own schedule, and only an update's transition keeps other spaces
 * from starting.
 *
 * The real `createHostedManagers` starts a real Manager child for a loopback participant space with
 * the stock auth service (the installed-service fixture). The Manager's own generation handler runs,
 * so an accepted prepare really fences it. Per-space switches in the child can drop the next
 * rollback it receives (no answer, as a lost reply), withhold the answer to the next prepare it carries
 * out, fail the parent `inspect` read, and send a stray rollback answer for an attempt that is not
 * current. No product code is replaced.
 *
 * (a) An update owner that is alive prepares, and the Manager accepts. The first rollback is lost.
 *     A start of another space is refused as a pending transition while that stands; the retried
 *     rollback reaches the Manager; once the owner's transition ends, the same start is no longer
 *     refused as pending.
 * (b) The paired local case: three failed health probes make the health check prepare. The Manager
 *     carries the prepare out, so it is fenced, but its answer is withheld, so the health check rolls
 *     back, and that rollback is lost. (A confirmed prepare makes the health check stop the Manager
 *     instead of rolling back.) While that rollback is kept, a background service hold is asked for
 *     and refused, because another operation is in progress. Afterwards a start of another space is
 *     not refused as pending, and the retried rollback reaches the Manager. Two cells before the hold
 *     are pins of behaviour the service already has: the health check's own attempt alone does not
 *     refuse other spaces, and the next health check retries its rollback.
 * (c) A guard for the retry: a rollback answer for an attempt that is not current leaves the current
 *     attempt in place, so the start of another space is still refused as pending. The answer is
 *     already matched by attempt id; the cell needs a kept update rollback, which only the retry
 *     clears afterwards, so it depends on (a).
 *
 * (d) The same hold while a start refreshes the space's applications. With no agent program installed, a
 *     start of a running Manager restarts it, through a prepare of its own; the answer to that prepare is
 *     withheld, so the refresh gives up after its ten second limit. The hold asked for meanwhile is
 *     refused, and once the refresh has ended a start of another space is not refused as pending.
 * (e) An update begins while an application refresh is waiting for its Manager's inspect reply.
 *     The update must own both fences and the refresh must decline to prepare.
 * (f) After the update releases admission, retrying the refresh replaces just its Manager.
 * (g) The update also takes precedence while a refresh waits for health, prepare, or retirement.
 * (h) A start that was asked for before the running Manager was launched doesn't restart it: that Manager has
 *     looked for the space's applications since. In (d) and (f) the same Manager is restarted by a later start.
 * (i) A refresh says when its new start is under way, and the space can be turned off from then on.
 * (j) A space that is turned off while its refresh waits for the prepare or for the Manager's end stays off.
 * (k) A Manager that ends during a refresh, before the refresh stops it, is started again.
 * (l) A refresh that gives way to an update says so, also when its own rollback is lost.
 *
 * "Another space" is a second loopback participant space on the same broker. A cell that expects its
 * start to work asserts that its Manager starts and answers a status read; a cell that expects a
 * refusal asserts the pending-transition refusal.
 *
 * Run: pnpm smoke:daemon-manager-abort-retry   (build first)
 */
import assert from "node:assert/strict";
import { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setImmediate as nextTurn, setTimeout as pause } from "node:timers/promises";
import { withIdpSessionDir } from "@cotal-ai/auth";
import { globalConfigDir } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { resolveControlTarget } from "@cotal-ai/workspace";
import { askManager } from "@cotal-ai/workspace/control";
import { createHostedManagers } from "../daemon/manager.js";
import { processBirth } from "../daemon/lifetime.js";
import { withInstalledServiceSpaces } from "./fixtures/installed-service-manager.js";
import { refusedAsPending, startsAndAnswers, startsAndAnswersWithin } from "./fixtures/manager-start-check.js";
import { managerSwitches } from "./fixtures/manager-switches.js";

if (process.platform === "win32") skipSuite("daemon-manager-abort-retry: the loopback participant fixture runs on Linux and macOS");
const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "manager-abort-retry-")));
const home = join(root, "home"), project = join(root, "project"), switchDir = join(root, "switches");
for (const dir of [home, project, switchDir]) mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = join(home, "config");
process.argv[1] = resolve("bin/cotal.ts");
const stamp = join(globalConfigDir(), "seed", "stamp.json");
mkdirSync(join(stamp, ".."), { recursive: true, mode: 0o700 });
writeFileSync(stamp, JSON.stringify({ generation: JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version }), { mode: 0o600 });

const switches = managerSwitches(switchDir);
switches.install();
const owner = (tag: string) => JSON.stringify(["peer", process.getuid?.() ?? 0, process.pid, `${processBirth(process.pid)}`, tag]);
const waitFor = async (ok: () => boolean, ms: number) => { const end = performance.now() + ms; while (!ok() && performance.now() < end) await pause(200); return ok(); };

/** Park selected replies at the parent IPC boundary. The stock child still carries out each request. */
function holdGenerationReplies() {
  type Reply = { kind: string; op: string; attemptId: string; ok: boolean };
  const emit = ChildProcess.prototype.emit;
  const gates = new Map<string, (reply: Reply, deliver: () => void) => void>();
  const replies: { pid: number; reply: Reply }[] = [];
  ChildProcess.prototype.emit = function (this: ChildProcess, event: string | symbol, ...args: unknown[]) {
    const reply = args[0] as Reply | undefined;
    if (event === "message" && this.pid && reply?.kind === "machine-generation-result") {
      replies.push({ pid: this.pid, reply });
      const key = `${this.pid}:${reply.op}`, gate = gates.get(key);
      if (gate) {
        gates.delete(key);
        gate(reply, () => { Reflect.apply(emit, this, [event, ...args]); });
        return true;
      }
    }
    return Reflect.apply(emit, this, [event, ...args]);
  };
  return {
    replies,
    hold(pid: number, op: string) {
      let release!: () => void, delivered!: () => void;
      const released = new Promise<void>(resolve => { release = resolve; });
      const finished = new Promise<void>(resolve => { delivered = resolve; });
      const arrived = new Promise<Reply>(resolve => gates.set(`${pid}:${op}`, (reply, deliver) => {
        void released.then(() => { deliver(); delivered(); });
        resolve(reply);
      }));
      return { arrived, release, finished };
    },
    restore() { ChildProcess.prototype.emit = emit; },
  };
}

async function checkRefreshDuringUpdate(managers: ReturnType<typeof createHostedManagers>, space: string, other: string) {
  const { pid, instanceId } = managers.status(space);
  const otherPid = managers.status(other).pid;
  assert(pid && instanceId && otherPid, "both fixture Managers must be running");
  const target = await withIdpSessionDir(home, () => resolveControlTarget({ space }, "control-caller-privileged", instanceId, { onRefusal: "throw", readOnly: true }));
  const ipc = holdGenerationReplies();
  const refreshInspect = ipc.hold(pid, "inspect");
  const updateInspect = ipc.hold(otherPid, "inspect");
  const refreshPrepare = ipc.hold(pid, "prepare");
  const update = owner("update-during-refresh");
  try {
    const refresh = managers.start(space).then(view => ({ state: view.state }), (error: { code?: string }) => ({ code: error.code }));
    assert.equal(await Promise.race([refreshInspect.arrived.then(() => "inspected"), refresh]), "inspected");
    const preparing = managers.prepareGenerationRestart(update).then(() => "prepared", (error: Error) => error.message);
    assert.equal(await Promise.race([updateInspect.arrived.then(() => "inspected"), preparing]), "inspected");
    refreshInspect.release();
    // If the refresh sent a prepare, let the update take over its attempt before delivering its reply.
    const refreshPrepared = await Promise.race([refreshPrepare.arrived.then(() => true), refresh.then(() => false)]);
    if (!refreshPrepared) refreshPrepare.release();
    updateInspect.release();
    const prepared = await preparing;
    refreshPrepare.release();
    const result = await refresh;
    const evidence = await managers.preparedGenerationEvidence();
    const status = await askManager({ versionSkew: text => text, roster: async () => [] }, space, target.server, "managerStatus", undefined, target.auth, "owner", 5000, { instanceId });
    const frames = ipc.replies.filter(row => row.pid === pid && row.reply.op !== "inspect").map(row => row.reply);
    const alreadyPending = await refusedAsPending(managers, space);
    check("(e) the update owns the fence on both Managers, without a prepare or rollback from the refresh",
      prepared === "prepared" && evidence.prepared && evidence.managers.length === 2 && evidence.managers.every(row => row.fenced)
      && !status.ok && status.code === "unavailable" && status.error?.includes("manager is in preserving mode; new lifecycle/control work is fenced") === true
      && frames.length === 1 && frames[0]?.op === "prepare" && frames[0].ok
      && alreadyPending && "code" in result && result.code === "GENERATION_PENDING",
      { prepared, managers: evidence.managers, status, frames, result, alreadyPending });
  } finally {
    refreshInspect.release();
    updateInspect.release();
    refreshPrepare.release();
    ipc.restore();
    await managers.abortGenerationRestart(update);
  }
  const after = await startsAndAnswers(managers, space);
  check("(f) the refresh can replace its Manager after the update releases both spaces",
    after.ok && managers.status(space).pid !== pid && managers.status(other).pid === otherPid, after.detail);
}

async function checkUpdateDuringRefresh(managers: ReturnType<typeof createHostedManagers>, space: string, other: string, phase: "health" | "prepare" | "stop") {
  const { pid } = managers.status(space);
  const otherPid = managers.status(other).pid;
  assert(pid && otherPid);
  const ipc = holdGenerationReplies();
  const health = phase === "health" ? ipc.hold(pid, "inspect") : undefined;
  const update = owner(`update-during-${phase}`);
  const gates = [health];
  try {
    await health?.arrived;
    const parked = ipc.hold(pid, phase === "health" ? "inspect" : "prepare");
    gates.push(parked);
    const refresh = managers.start(space).then(view => ({ state: view.state }), (error: { code?: string }) => ({ code: error.code }));
    assert.equal(await Promise.race([parked.arrived.then(() => "held"), refresh]), "held");
    if (phase === "stop") {
      const retirement = ipc.hold(pid, "inspect");
      gates.push(retirement);
      parked.release();
      assert.equal(await Promise.race([retirement.arrived.then(() => "held"), refresh]), "held");
    }
    if (phase === "health") {
      parked.release();
      await parked.finished;
    }
    const preparing = managers.prepareGenerationRestart(update).then(() => "prepared", (error: Error) => error.message);
    // Let the update enter its queued operation while the Manager's reply is still parked.
    await nextTurn();
    for (const gate of gates) gate?.release();
    const [prepared, result] = await Promise.all([preparing, refresh]);
    const evidence = await managers.preparedGenerationEvidence();
    const frames = ipc.replies.filter(row => row.pid === pid && row.reply.op !== "inspect").map(row => row.reply);
    const expected = phase === "prepare" ? ["prepare", "abort", "prepare"] : ["prepare"];
    const yielded = phase === "stop" ? "state" in result && result.state === "restarting" : "code" in result && result.code === "GENERATION_PENDING";
    check(`an update beginning during the refresh's ${phase} wait prepares the Managers it will keep`,
      prepared === "prepared" && evidence.prepared && evidence.managers.every(row => row.fenced)
      && evidence.managers.length === (phase === "stop" ? 1 : 2) && evidence.managers.some(row => row.space === other)
      && yielded && frames.every(frame => frame.ok) && frames.map(frame => frame.op).join() === expected.join(),
      { prepared, result, managers: evidence.managers, frames });
  } finally {
    for (const gate of gates) gate?.release();
    ipc.restore();
    await managers.abortGenerationRestart(update);
  }
  if (!managers.hasLiveChild(space)) await (managers.startWaiting(space) ?? managers.start(space));
}

/** Begin a refresh and hold it at its Manager's prepare reply. */
async function refreshHeldAtPrepare(managers: ReturnType<typeof createHostedManagers>, space: string) {
  const running = await startsAndAnswersWithin(managers, space, 60_000), { pid } = managers.status(space);
  assert(running.ok && pid, `the space's Manager did not answer: ${JSON.stringify(running.detail)}`);
  const ipc = holdGenerationReplies(), prepare = ipc.hold(pid, "prepare");
  const refresh = managers.start(space).then(view => ({ state: view.state, reason: view.reason }), (error: { code?: string; message: string }) => ({ code: error.code, message: error.message }));
  assert.equal(await Promise.race([prepare.arrived.then(() => "held"), refresh]), "held");
  return { pid, ipc, prepare, refresh };
}

async function checkRemovalDuringRefresh(managers: ReturnType<typeof createHostedManagers>, space: string, phase: "prepare" | "stop") {
  const { pid, ipc, prepare, refresh } = await refreshHeldAtPrepare(managers, space);
  const gates = [prepare];
  try {
    if (phase === "stop") {
      const retirement = ipc.hold(pid, "inspect");
      gates.push(retirement);
      prepare.release();
      assert.equal(await Promise.race([retirement.arrived.then(() => "held"), refresh]), "held");
    }
    const removal = managers.disconnect(space).then(() => "off", (error: Error) => error.message);
    const withdrawn = await waitFor(() => !managers.status(space).hostingIntent, 5_000);
    for (const gate of gates) gate.release();
    const [removed, refreshed] = await Promise.all([removal, refresh]);
    const { state, hostingIntent, pid: left } = managers.status(space);
    check(`(j) a space that is turned off during the refresh's ${phase} wait stays off`,
      withdrawn && removed === "off" && state === "stopped" && !hostingIntent && !managers.hasLiveChild(space), { withdrawn, removed, refreshed, state, hostingIntent, left, live: managers.hasLiveChild(space) });
  } finally {
    for (const gate of gates) gate.release();
    ipc.restore();
  }
}

async function checkExitDuringRefresh(managers: ReturnType<typeof createHostedManagers>, space: string) {
  const { pid, ipc, refresh } = await refreshHeldAtPrepare(managers, space);
  try {
    switches.set("exit", space);
    const ended = await waitFor(() => !managers.hasLiveChild(space), 10_000), refreshed = await refresh;
    const back = await waitFor(() => managers.status(space).state === "answering" && managers.hasLiveChild(space), 60_000), after = managers.status(space);
    check("(k) a Manager that ends during a refresh is started again", ended && back && after.pid !== pid, { ended, refreshed, after });
  } finally { ipc.restore(); }
}

async function checkRefusalWithLostRollback(managers: ReturnType<typeof createHostedManagers>, space: string) {
  const { ipc, prepare, refresh } = await refreshHeldAtPrepare(managers, space);
  const update = owner("update-lost-rollback");
  try {
    const preparing = managers.prepareGenerationRestart(update).then(() => "prepared", (error: Error) => error.message);
    await nextTurn();
    switches.set("drop-abort", space);
    prepare.release();
    const [prepared, result] = await Promise.all([preparing, refresh]);
    check("(l) a refresh that gives way to an update says so, also when its rollback is lost",
      prepared === "prepared" && !switches.pending("drop-abort", space) && "code" in result && result.code === "GENERATION_PENDING", { prepared, result });
  } finally {
    prepare.release();
    ipc.restore();
    await managers.abortGenerationRestart(update);
  }
}

try {
  await withInstalledServiceSpaces("abort-retry", home, project, ["supervise", "spawn"], 2, async ([space, other]) => {
    // Only the system's own programs, so no agent program of this computer is found.
    process.env.PATH = ["/usr/bin", "/bin"].join(delimiter);
    const managers = createHostedManagers(home);
    const aborts = () => switches.aborts(space!);
    try {
      const wanted = performance.now(), started = await managers.start(space!);
      if (started.state !== "answering") throw new Error(`the fixture Manager did not answer: ${started.state} ${started.reason ?? ""}`);

      // (h) A start that waited its turn, asked for before this Manager was launched.
      const first = managers.status(space!), late = await managers.start(space!, undefined, wanted);
      check("(h) a start asked for before the Manager was launched leaves it running", late.state === "answering" && late.pid === first.pid && late.restarts === first.restarts
        && !late.connectors?.some(connector => connector.state === "available"), { first, late });

      // (a) An update owner's transition.
      const update = owner("update");
      switches.set("drop-abort", space!);
      const prepared = await managers.prepareGenerationRestart(update).then(() => true, () => false);
      const before = aborts();
      const lost = await managers.abortGenerationRestart(update).then(() => false, () => true);
      check("(a) the update owner's prepare was accepted and its first rollback was lost", prepared && lost && aborts() === before + 1, { prepared, lost, aborts: aborts() });
      check("(a) while that transition stands, another space is refused as a pending transition", await refusedAsPending(managers, other!));
      check("(a) the retried rollback reaches the Manager while the owner is alive", await waitFor(() => aborts() > before + 1, 30_000), { aborts: aborts() });
      const reopened = await startsAndAnswersWithin(managers, other!, 60_000);
      check("(a) once the transition ends, another space's Manager starts and answers", reopened.ok, reopened.detail);

      // (c) A stray rollback answer for an attempt that is not current.
      switches.set("drop-abort", space!);
      await managers.prepareGenerationRestart(owner("update-2")).catch(() => {});
      await managers.abortGenerationRestart(owner("update-2")).catch(() => {});
      switches.set("stray", space!);
      await waitFor(() => !switches.pending("stray", space!), 5_000);
      check("(c) guard: a rollback answer for another attempt leaves the current one: another space is still refused as pending", await refusedAsPending(managers, other!));
      // Let the retry end the second transition before the local case.
      for (let i = 0; i < 150 && await refusedAsPending(managers, other!); i++) await pause(200);

      // (b) The health check's own transition.
      switches.set("drop-abort", space!);
      switches.set("quiet-prepare", space!);
      switches.set("fail-inspect", space!);
      const local = aborts();
      const misses: unknown[] = [];
      // Three probes about six seconds apart, then the ten second limit on the unanswered prepare. Each
      // sample dials the other space, so samples are two seconds apart to stay under the connect limit.
      for (let end = performance.now() + 60_000; aborts() === local && performance.now() < end;) {
        await pause(2000);
        const read = await startsAndAnswers(managers, other!);
        if (!read.ok) misses.push(read.detail);
      }
      switches.clear("fail-inspect", space!);
      check("(b) three failed health probes led to a prepare the Manager carried out without answering, and a rollback that was lost", aborts() > local && !switches.pending("quiet-prepare", space!), { aborts: aborts() });
      check("(b) pin: another space's Manager starts and answers throughout the health check's own attempt", misses.length === 0, misses.slice(0, 3));
      // Another operation while the health check's rollback is kept: the hold is refused and gives up.
      const held = await managers.holdServiceAdmission(owner("service-hold")).then(() => "held", (error: Error) => error.message);
      check("(b) a background service hold asked for while that rollback is kept is refused", held !== "held", { held });
      if (held === "held") await managers.abortGenerationRestart(owner("service-hold")).catch(() => {});
      const after = await startsAndAnswers(managers, other!);
      check("(b) after that refused hold, another space's Manager starts and answers", after.ok, after.detail);
      // The lost rollback fails after its ten second limit; the retry follows.
      for (let end = performance.now() + 60_000; aborts() < local + 2 && performance.now() < end;) await pause(200);
      check("(b) the health check's retried rollback reaches the Manager", aborts() >= local + 2, { aborts: aborts() });

      // (d) A refresh of the space's applications.
      const idle = await startsAndAnswersWithin(managers, space!, 60_000);
      switches.set("quiet-prepare", space!);
      const refresh = managers.start(space!).then(view => view.reason, (error: Error) => error.message);
      const asked = await waitFor(() => !switches.pending("quiet-prepare", space!), 9_000);
      const meanwhile = await managers.holdServiceAdmission(owner("service-hold-2")).then(() => "held", (error: Error) => error.message);
      if (meanwhile === "held") await managers.abortGenerationRestart(owner("service-hold-2")).catch(() => {});
      check("(d) a start refreshed the space's applications, and a background service hold asked for meanwhile is refused", idle.ok && asked && meanwhile !== "held", { idle, asked, meanwhile });
      const refreshed = await refresh;
      const freed = await startsAndAnswers(managers, other!);
      check("(d) once that refresh has ended, another space's Manager starts and answers", freed.ok, { refreshed, freed: freed.detail });

      await checkRefreshDuringUpdate(managers, space!, other!);
      for (const phase of ["health", "prepare", "stop"] as const) await checkUpdateDuringRefresh(managers, space!, other!, phase);
      await checkRefusalWithLostRollback(managers, space!);
      await checkExitDuringRefresh(managers, space!);
      for (const phase of ["prepare", "stop"] as const) await checkRemovalDuringRefresh(managers, space!, phase);

      // (i) The refresh starts the Manager again, and the space is turned off as soon as that start is under way.
      const running = await startsAndAnswersWithin(managers, space!, 60_000), old = managers.status(space!).pid;
      let off: Promise<string> | undefined, at: string | undefined;
      const again = await managers.start(space!, () => { at = managers.status(space!).state; off = managers.disconnect(space!).then(() => "off", (error: Error) => error.message); }).then(view => view.state, (error: Error) => error.message);
      const removed = await off;
      check("(i) a refresh says when its new start is under way, and a removal ends that start", running.ok && old !== undefined && at === "starting" && again !== "answering"
        && removed === "off" && managers.status(space!).state === "stopped" && !managers.hasLiveChild(space!), { running, at, again, removed, status: managers.status(space!) });
    } finally { await managers.close(); }
  }, home);
} catch (error) {
  check("the suite ran to its checks", false, (error as Error).stack ?? String(error));
} finally { rmSync(root, { recursive: true, force: true }); }
finish();
