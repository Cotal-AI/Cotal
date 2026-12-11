/** The service reattaches a retained Manager unit it already owns, and the update's continuity wait
 *  accepts it, only on local proof, and only while the Manager's mesh status gets no answer.
 *  The live proof that a real update reaches this code is the hosted update-next stalled cells; this
 *  suite drives the branches a hosted run cannot force, with a stub native host and a scripted probe.
 *
 *  Run: pnpm smoke:daemon-manager-adoption */
import assertBase from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { spaceSegment } from "@cotal-ai/workspace";
import { attachHostedManagerUnit, observationFields, observeAdoptedManager, withoutObservation, LOCAL_ONLY_SENTENCE, type ProbeReply } from "../daemon/manager-adoption.js";
import { retainedContinuity, retainedObservations, retainedOccurrence, retainedWriteDecision, type RetainedWriteFacts, type RetainedCut, type RetainedExpectation, type RetainedObservation } from "../daemon/update-retained.js";
import { waitForInstalledDaemonGeneration } from "../daemon/update-generation.js";
import { writeManagerCleanup } from "../daemon/manager-cleanup.js";
import { hostsNothing } from "../daemon/manager-move.js";
import type { ManagerHost } from "../daemon/manager-host.js";
import { INTERNAL_MANAGER_FIELDS, publicDaemonStatus } from "../daemon/protocol.js";
import { stampWorkerOccurrence } from "../daemon/worker-owner.js";
import { activeWorkerUnits, daemonWorkerTag } from "../daemon/manager-host-linux.js";
import type { Live } from "../daemon/manager.js";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert;

const SPACE = "adopt-space";
const INSTANCE = "a".repeat(26), OTHER = "b".repeat(26);
const root = mkdtempSync(join(tmpdir(), "mgr-adopt-"));
const home = join(root, "home");
const paths = { dir: join(root, "run"), socket: join(root, "run", "d.sock"), state: join(home, "daemon"), lock: join(home, "daemon", "daemon.lock") } as never;
mkdirSync(join(root, "run"), { recursive: true, mode: 0o700 });
// The wait resolves the daemon endpoint before it reads the scripted status.
if (process.platform === "linux") process.env.XDG_RUNTIME_DIR = mkdtempSync("/tmp/cotal-adopt-");
const spaceDir = join(home, "daemon", spaceSegment(SPACE));
const intentFile = join(spaceDir, "hosting-intent.json");

type Unit = { pid: number; birth: string; version: string; instance: string; alive: boolean; native: "ok" | "changed" };
/** A native host over files this suite writes: the unit's ticket and identity, its liveness, its native
 *  check, and a local hello that answers with the unit's own version and ready instance. */
function stubHost(unit: Unit): ManagerHost {
  const location = () => ({ file: join(spaceDir, "manager-unit.json"), identity: join(spaceDir, "manager-unit.json.pid"), socket: join(root, "run", "m.sock"), unit: "stub" });
  return {
    location, readRecord: file => JSON.parse(readFileSync(file, "utf8")),
    assertAvailable: async () => {}, prepareLaunch: async () => undefined, launch: async () => {},
    alive: id => unit.alive && id.pid === unit.pid && id.birth === unit.birth,
    inactive: async () => !unit.alive, reap: () => {},
    verify: async () => { if (unit.native !== "ok") throw new Error("native identity changed"); return "invocation"; },
    signal: async () => {}, stop: async () => {},
    connect: async () => { throw new Error("connect is answered through the relay in this suite"); },
    listen: async () => () => {}, ownIdentity: () => ({}),
  } as ManagerHost;
}
function writeUnit(unit: Unit): void {
  mkdirSync(spaceDir, { recursive: true, mode: 0o700 });
  const nonce = createHash("sha256").update(randomUUID()).digest("hex");
  writeFileSync(join(spaceDir, "manager-unit.json"), JSON.stringify({ v: 1, nonce, version: unit.version }), { mode: 0o600 });
  writeFileSync(join(spaceDir, "manager-unit.json.pid"), JSON.stringify({ pid: unit.pid, birth: unit.birth, launch: createHash("sha256").update(nonce).digest("hex"), invocation: "invocation" }), { mode: 0o600 });
  writeFileSync(intentFile, JSON.stringify({ v: 1, space: SPACE }), { mode: 0o600 });
  writeManagerCleanup(home, { version: 1, space: SPACE, provider: "cotal", root: join(root, "participant"), storeIdentity: { kind: "fs", root: join(root, "participant"), id: randomUUID() }, instanceId: unit.instance, phase: "hosted" });
}
const relayFor = (unit: Unit) => async (_space: string, launch: string, frame: object) =>
  (frame as { kind?: string }).kind === "hello"
    ? { v: 1, version: unit.version, launch, observations: [{ kind: "manager-ready", instanceId: unit.instance }] }
    : { ok: true };

async function attach(unit: Unit, probe: () => Promise<ProbeReply>, live = new Map<string, Live>(), existing?: Live) {
  const observed: Live[] = [];
  const adopted = await attachHostedManagerUnit({
    home, version: "2.0.0", paths, live, control: relayFor(unit), host: stubHost(unit),
    intent: () => intentFile, exited: () => {},
    ready: (l, instanceId) => observeAdoptedManager(l, instanceId, async () => probe(), () => false, () => join(spaceDir, "manager-refusal.json"), l => observed.push(l)),
  }, SPACE, existing);
  return { adopted, live, l: live.get(SPACE), observed };
}
const unit = (over: Partial<Unit> = {}): Unit => ({ pid: 4242, birth: "birth-1", version: "1.0.0", instance: INSTANCE, alive: true, native: "ok", ...over });

/** Each group runs on its own, so a red group is reported and the next one still runs. */
let failedGroups = 0;
async function group(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); }
  catch (error) { failedGroups++; console.log(`FAIL ${name}: ${(error as Error).message}`); }
}

try {
  // (a) Unavailable: adopted on local proof, the reviewer's sentence, no answering, seats untouched.
  await group("(a) unavailable", async () => {
    const u = unit(); writeUnit(u);
    const { adopted, l } = await attach(u, async () => ({ ok: false, class: "unavailable", error: "no response" }));
    assert.equal(adopted, true, "a locally proven unit is adopted while its mesh status gets no answer");
    assert.equal(l?.view.state !== "answering", true, "an unavailable probe never reads as answering");
    assert.equal(l?.view.reason, LOCAL_ONLY_SENTENCE(INSTANCE), "the status is the reviewer's sentence");
    assert.equal(l?.view.pid, 4242, "the same Manager process is kept");
    assert.equal(l?.agents, undefined, "no seat inventory is inferred from an unanswered probe");
    console.log("PASS (a) unavailable: adopted by local proof, 'running locally', not answering, no inferred seats");
  });
  // (b) Denial and mismatch stay refused, also on a repeated attach where l.child is already set.
  for (const kind of ["denied", "mismatch", "unclassified"] as const) await group(`(b) ${kind}`, async () => {
    const u = unit(); writeUnit(u);
    const first = await attach(u, async () => ({ ok: false, class: kind, error: kind }));
    assert.notEqual(first.l?.view.state, "answering", `${kind}: not answering`);
    assert.notEqual(first.l?.view.reason, LOCAL_ONLY_SENTENCE(INSTANCE), `${kind}: never the local-only state`);
    const again = await attach(u, async () => ({ ok: false, class: kind, error: kind }), first.live, first.l);
    assert.notEqual(again.l?.view.state, "answering", `${kind} on a repeated attach: the populated child does not turn it into success`);
    assert.notEqual(again.l?.view.reason, LOCAL_ONLY_SENTENCE(INSTANCE), `${kind} on a repeated attach: still not the local-only state`);
    console.log(`PASS (b) ${kind}: refused, and a repeated attach with the child set stays refused`);
  });
  // Native identity changed or the unit's instance differs from the cleanup record: no adoption at all.
  await group("mismatched identity or instance", async () => {
    const u = unit({ native: "changed" }); writeUnit({ ...u, native: "ok" });
    await assert.rejects(attach(u, async () => ({ ok: false, class: "unavailable", error: "x" })), /native identity changed/, "a changed native identity is never adopted");
    const v = unit({ instance: OTHER }); writeUnit(unit());
    await assert.rejects(attach(v, async () => ({ ok: false, class: "unavailable", error: "x" })), /hosting intent and cleanup record/, "a different instance than the cleanup record is never adopted");
    console.log("PASS mismatched native identity or instance: not adopted, whatever the probe says");
  });
  // (c) Recovery for the same instance promotes only on a fresh matching answer.
  // Today the probe session is pinned to the instance (resolveService ... instanceId), which is what stops an
  // answer from another instance; the reply's own instanceId check is the second guard.
  await group("(c) recovery, the session pin stopping another instance today", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: false, class: "unavailable", error: "no response" }));
    await observeAdoptedManager(l!, OTHER, async () => ({ ok: true, data: {} }), () => false, () => join(spaceDir, "r.json"), () => {});
    assert.notEqual(l!.view.state, "answering", "an answer for another instance does not promote");
    await observeAdoptedManager(l!, INSTANCE, async () => ({ ok: true, data: {}, instanceId: INSTANCE }), () => false, () => join(spaceDir, "r.json"), () => {});
    assert.equal(l!.view.state, "answering", "a fresh matching answer promotes");
    console.log("PASS (c) recovery: only a fresh answer from the same instance promotes");
  });
  // (d) A late reply for an old occurrence is ignored after a replacement.
  await group("(d) late reply", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: false, class: "unavailable", error: "no response" }));
    let release!: (reply: ProbeReply) => void;
    const late = observeAdoptedManager(l!, INSTANCE, () => new Promise<ProbeReply>(resolve => { release = resolve; }), () => false, () => join(spaceDir, "r.json"), () => {});
    l!.child = { pid: 5555 } as never;
    release({ ok: true, data: {}, instanceId: INSTANCE });
    await late;
    assert.notEqual(l!.view.state, "answering", "a reply for the replaced child is ignored");
    console.log("PASS (d) a late reply after a replacement is ignored");
  });
  // A failed poll does not start the idle mover.
  await group("failed poll and the idle mover", async () => {
    const moved = await hostsNothing({ status: async () => ({ ok: false }), inspect: async () => ({ seats: 0, workflowsActive: false }), sleepers: () => "none" });
    assert.equal(moved, false, "an unanswered status never proves the Manager hosts nothing");
    console.log("PASS a failed poll does not let the idle mover move the Manager");
  });
  // What the service records for the update's retain-hosted wait, on each observation of an adopted unit:
  // the unit's boot-scoped birth, whether the local proof (native check and local hello) held this time,
  // and the class of the status probe.
  await group("internal fields: unavailable with local proof", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: false, class: "unavailable", error: "no response" }));
    assert.equal(l?.view.unitBirth, "birth-1", "the unit's birth is recorded");
    assert.equal(l?.view.localProof, true, "the local proof held");
    assert.equal(l?.view.probeClass, "unavailable", "the probe class is recorded");
  });
  await group("internal fields: answering", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: true, data: {} }));
    assert.equal(l?.view.probeClass, "answering", "an answer is recorded as answering");
    assert.equal(l?.view.localProof, true, "the local proof held");
  });
  for (const kind of ["denied", "mismatch", "unclassified"] as const) await group(`internal fields: ${kind}`, async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: false, class: kind, error: kind }));
    assert.equal(l?.view.probeClass, kind, `${kind} is recorded as itself`);
  });
  await group("internal fields: a later observation whose native check fails has no local proof", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: false, class: "unavailable", error: "no response" }));
    u.native = "changed";
    await observeAdoptedManager(l!, INSTANCE, async () => ({ ok: false, class: "unavailable", error: "no response" }), () => false, () => join(spaceDir, "r.json"), () => {});
    assert.equal(l!.view.localProof, false, "the failed native check is recorded as no local proof");
    assert.notEqual(l!.view.reason, LOCAL_ONLY_SENTENCE(INSTANCE), "without local proof the Manager is not reported as running locally");
  });
  // The service's regular status refresh records through the same function as the adoption: an answer is
  // "answering", a failure its own class, and the local proof is taken fresh, never carried forward.
  await group("observation fields: a later answer records answering", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: false, class: "unavailable", error: "no response" }));
    const fields = await observationFields(l!.child, { ok: true, data: {} });
    assert.deepEqual(fields, { unitBirth: "birth-1", localProof: true, probeClass: "answering" });
  });
  await group("observation fields: a later failure records its own class", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: true, data: {} }));
    assert.equal((await observationFields(l!.child, { ok: false, class: "denied", error: "denied" })).probeClass, "denied");
  });
  await group("observation fields: the local proof is fresh for each observation", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: true, data: {} }));
    u.native = "changed";
    assert.equal((await observationFields(l!.child, { ok: true, data: {} })).localProof, false, "a failed native check is not carried forward as proven");
  });
  // A recorded observation belongs to one Manager process. A new process, of any kind, starts without one.
  await group("observation fields: a replacement does not inherit the old unit's record", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: true, data: {} }));
    const view = withoutObservation(l!.view);
    for (const key of INTERNAL_MANAGER_FIELDS) assert.equal(key in view, false, `${key} is cleared for the next process`);
    assert.equal(view.instanceId, INSTANCE, "the rest of the view is kept");
  });
  await group("observation fields: an exited unit keeps no record", async () => {
    const u = unit(); writeUnit(u);
    const { l } = await attach(u, async () => ({ ok: true, data: {} }));
    u.alive = false;
    await new Promise(resolve => setTimeout(resolve, 600));
    for (const key of INTERNAL_MANAGER_FIELDS) assert.equal(key in l!.view, false, `${key} is cleared when the unit exits`);
  });
  await group("observation fields: a plain child records nothing", async () => {
    assert.deepEqual(await observationFields({ pid: 5 }, { ok: true, data: {} }), {}, "only an adopted unit has a birth and a local proof");
  });
  // The owner's own id of the worker occurrence that produced a status reply: stamped only while that worker is the
  // active one, never taken from the worker, and stripped from every command output.
  await group("worker occurrence: the active worker's own reply carries the owner's id", async () => {
    const replying = { occurrence: "occ-1" };
    assert.equal(stampWorkerOccurrence({ version: "2.0.0" } as never, replying, replying).workerOccurrence, "occ-1");
  });
  await group("worker occurrence: a worker-supplied value is discarded", async () => {
    const replying = { occurrence: "occ-1" };
    assert.equal(stampWorkerOccurrence({ version: "2.0.0", workerOccurrence: "forged" } as never, replying, replying).workerOccurrence, "occ-1");
    assert.equal("workerOccurrence" in stampWorkerOccurrence({ version: "2.0.0", workerOccurrence: "forged" } as never, undefined, undefined), false, "no replying worker: no id at all");
  });
  await group("worker occurrence: a reply from a worker that is no longer active carries no id", async () => {
    assert.equal("workerOccurrence" in stampWorkerOccurrence({ version: "2.0.0" } as never, { occurrence: "occ-1" }, { occurrence: "occ-2" }), false);
    assert.equal("workerOccurrence" in stampWorkerOccurrence({ version: "2.0.0" } as never, { occurrence: "occ-1" }, undefined), false);
  });
  await group("worker occurrence: never printed", async () => {
    assert.equal("workerOccurrence" in publicDaemonStatus({ version: "2.0.0", workerOccurrence: "occ-1" } as never), false);
  });
  // The internal fields never reach a command's output: `daemon status --json` and the desktop status print
  // publicDaemonStatus, which keeps every other field as it is.
  await group("internal Manager fields stay out of command output", async () => {
    const row = { space: SPACE, state: "starting" as const, restarts: 0, instanceId: INSTANCE, pid: 4242, reason: LOCAL_ONLY_SENTENCE(INSTANCE), unitBirth: "birth-1", localProof: true, probeClass: "unavailable" as const };
    const shown = publicDaemonStatus({ version: "2.0.0", managers: [row] });
    for (const key of INTERNAL_MANAGER_FIELDS) assert.equal(key in (shown.managers?.[0] ?? {}), false, `${key} is not printed`);
    assert.deepEqual(Object.keys(shown.managers?.[0] ?? {}).sort(), ["instanceId", "pid", "reason", "restarts", "space", "state"], "every other field is kept");
    assert.equal(shown.version, "2.0.0", "the rest of the status is kept");
  });
  // The update's retain-hosted wait: the same predicate, fresh for the version it waits on.
  const expect: RetainedExpectation = { version: "2.0.0", attempt: "attempt-1", managers: [{ space: SPACE, instanceId: INSTANCE, pid: 4242, birth: "birth-1" }] };
  const row = (over: Partial<RetainedObservation> = {}): RetainedObservation => ({ space: SPACE, instanceId: INSTANCE, pid: 4242, birth: "birth-1", workerVersion: "2.0.0", attempt: "attempt-1", local: "proven", mesh: "unavailable", ...over });
  await group("retain-hosted: healthy retained", async () => {
    assert.deepEqual(retainedContinuity(expect, [row({ mesh: "answering" })]).state, "settled", "healthy retained");
  });
  await group("retain-hosted: unavailable", async () => {
    const unavailable = retainedContinuity(expect, [row()]);
    assert.equal(unavailable.state, "settled-local", "unavailable with local proof settles the retain step only");
    assert.equal(unavailable.state === "settled-local" ? unavailable.line : undefined, `Cotal 2.0.0 is installed and its service is running. ${LOCAL_ONLY_SENTENCE(INSTANCE)}`);
  });
  await group("retain-hosted: explicit denial", async () => {
    assert.equal(retainedContinuity(expect, [row({ mesh: "denied" })]).state, "refused", "explicit denial");
  });
  await group("retain-hosted: missing expected Manager", async () => {
    assert.equal(retainedContinuity(expect, []).state, "refused", "missing expected Manager");
  });
  await group("retain-hosted: replaced Manager (other instance)", async () => {
    assert.equal(retainedContinuity(expect, [row({ instanceId: OTHER })]).state, "refused", "replaced Manager (other instance)");
  });
  await group("retain-hosted: replaced Manager (same pid, other birth)", async () => {
    assert.equal(retainedContinuity(expect, [row({ birth: "birth-2" })]).state, "refused", "replaced Manager (same pid, other birth)");
  });
  await group("retain-hosted: no local proof", async () => {
    assert.equal(retainedContinuity(expect, [row({ local: "unproven" })]).state, "refused", "no local proof");
  });
  await group("retain-hosted: no local proof is refused even when the mesh answers", async () => {
    assert.equal(retainedContinuity(expect, [row({ local: "unproven", mesh: "answering" })]).state, "refused", "no local proof is refused even when the mesh answers");
  });
  await group("retain-hosted: repair: the restored build answering another version has not passed", async () => {
    assert.equal(retainedContinuity({ ...expect, version: "1.0.0" }, [row({ workerVersion: "2.0.0" })]).state, "refused", "repair: the restored build answering another version has not passed");
  });
  await group("retain-hosted: an attestation from another attempt does not carry over", async () => {
    assert.equal(retainedContinuity(expect, [row({ attempt: "attempt-0" })]).state, "refused", "an attestation from another attempt does not carry over");
  });
  // The CLI side: a status read becomes observations only from a worker started after the cut, bound to
  // that cut's attempt; the wait settles on full local proof and names the unverified mesh status.
  const cutAt = Date.parse("2026-12-11T10:00:00.000Z");
  const cut: RetainedCut = { ...expect, cutAt, occurrence: { owner: { pid: 70, birth: "b70" } } };
  /** The service occurrence after the cut, as the wait reads it: a new process, the same on every read. */
  const fencedOccurrence = () => async () => ({ occurrence: { owner: { pid: 77, birth: "b77" } }, workerMode: false });
  const managerRow = (over: Record<string, unknown> = {}) => ({ space: SPACE, state: "starting", restarts: 0, instanceId: INSTANCE, pid: 4242, unitBirth: "birth-1", localProof: true, probeClass: "unavailable", ...over });
  const daemonStatus = (over: Record<string, unknown> = {}, rows = [managerRow()]) => ({ state: "ready", protocol: 1, version: "2.0.0", pid: 77, startedAt: "2026-12-11T10:00:05.000Z", uptimeMs: 1, managers: rows, ...over }) as never;
  await group("retained reading: a post-cut worker's rows carry the cut's attempt", async () => {
    const [seen] = retainedObservations(daemonStatus(), cut, true);
    assert.deepEqual(seen, { space: SPACE, instanceId: INSTANCE, pid: 4242, birth: "birth-1", workerVersion: "2.0.0", attempt: "attempt-1", local: "proven", mesh: "unavailable" });
  });
  await group("retained reading: a reply from outside the fenced occurrence attests nothing, whatever its start time", async () => {
    const [seen] = retainedObservations(daemonStatus({ startedAt: "2026-12-11T10:00:05.000Z" }), cut, false);
    assert.notEqual(seen?.attempt, "attempt-1", "an unfenced reply is not this attempt's attestation");
    assert.equal(retainedContinuity(cut, retainedObservations(daemonStatus(), cut, false)).state, "refused");
  });
  await group("retained reading: rows without the internal fields are unproven", async () => {
    const [seen] = retainedObservations(daemonStatus({}, [managerRow({ unitBirth: undefined, localProof: undefined, probeClass: undefined })]), cut, true);
    assert.equal(seen?.local, "unproven", "no recorded local proof is no local proof");
  });
  await group("retained wait: settles on local proof and prints the line", async () => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (line: string) => { lines.push(String(line)); };
    try {
      await waitForInstalledDaemonGeneration("2.0.0", { installed: () => true, quiet: true, timeoutMs: 5_000, retained: cut, occurrence: fencedOccurrence(),
        query: (async () => ({ ok: true, result: daemonStatus() })) as never });
    } finally { console.log = log; }
    assert.ok(lines.includes(`Cotal 2.0.0 is installed and its service is running. ${LOCAL_ONLY_SENTENCE(INSTANCE)}`), "the line is printed");
    assert.ok(!lines.some(line => /Working|seat\(s\)|agents? (?:survived|keep running)/.test(line)), "no agent claim");
  });
  await group("retained wait: a denied probe does not settle", async () => {
    await assert.rejects(waitForInstalledDaemonGeneration("2.0.0", { installed: () => true, quiet: true, timeoutMs: 1_500, retained: cut, occurrence: fencedOccurrence(),
      query: (async () => ({ ok: true, result: daemonStatus({}, [managerRow({ probeClass: "denied" })]) })) as never }), /status was denied/);
  });
  await group("retained wait: a service that changes again during the wait is refused", async () => {
    let reads = 0;
    await assert.rejects(waitForInstalledDaemonGeneration("2.0.0", { installed: () => true, quiet: true, timeoutMs: 1_500, retained: cut,
      occurrence: async () => ({ occurrence: { owner: { pid: 77 + (reads++ > 0 ? 1 : 0), birth: "b" } }, workerMode: false }),
      query: (async () => ({ ok: true, result: daemonStatus({}, [managerRow({ probeClass: "denied" })]) })) as never }), /changed again/);
  });
  await group("retained wait: a replaced Manager does not settle", async () => {
    await assert.rejects(waitForInstalledDaemonGeneration("2.0.0", { installed: () => true, quiet: true, timeoutMs: 1_500, retained: cut, occurrence: fencedOccurrence(),
      query: (async () => ({ ok: true, result: daemonStatus({}, [managerRow({ unitBirth: "birth-2" })]) })) as never }), /not the Manager this update retained/);
  });
  await group("retained wait: the repair rerun waits for the restored version", async () => {
    await assert.rejects(waitForInstalledDaemonGeneration("1.0.0", { installed: () => true, quiet: true, timeoutMs: 1_500, retained: { ...cut, version: "1.0.0" }, occurrence: fencedOccurrence(),
      query: (async () => ({ ok: true, result: daemonStatus() })) as never }), /Cotal 1\.0\.0/);
  });
  // A repair wait (target retry, restored version) is main's check, unchanged: the row's own state decides,
  // matched by space. The retained decision and its internal fields do not enter it.
  await group("repair wait: main's check: a row answering by state settles it, whatever the internal fields say", async () => {
    await waitForInstalledDaemonGeneration("1.0.0", { installed: () => true, quiet: true, timeoutMs: 1_500, query: (async () => ({ ok: true,
      result: daemonStatus({ version: "1.0.0" }, [managerRow({ state: "answering", localProof: false, unitBirth: undefined, probeClass: "denied" })]) })) as never });
  });
  await group("repair wait: main's check: a starting row with local proof does not settle it", async () => {
    await assert.rejects(waitForInstalledDaemonGeneration("1.0.0", { installed: () => true, quiet: true, timeoutMs: 1_500, query: (async () => ({ ok: true,
      result: daemonStatus({ version: "1.0.0" }) })) as never }), /no convergence progress/);
  });
  // The occurrence fence: which service occurrence the retain step may read, and that it never re-pins.
  const owner0 = { pid: 10, birth: "b10" }, owner1 = { pid: 11, birth: "b11" };
  await group("fence: single process: a new occurrence is pinned on first sight", async () => {
    const r = retainedOccurrence({ owner: owner0 }, undefined, { owner: owner1 }, false);
    assert.deepEqual(r, { state: "pinned", pin: { owner: owner1 } });
  });
  await group("fence: single process: the occurrence at the cut is not the new service", async () => {
    assert.equal(retainedOccurrence({ owner: owner0 }, undefined, { owner: owner0 }, false).state, "unknown");
  });
  await group("fence: single process: a second change after the pin is refused, not re-pinned", async () => {
    assert.equal(retainedOccurrence({ owner: owner0 }, { owner: owner1 }, { owner: { pid: 12, birth: "b12" } }, false).state, "changed");
  });
  await group("fence: owner/worker: a reply without the owner's worker id is unknown", async () => {
    assert.equal(retainedOccurrence({ owner: owner0, worker: "w0" }, undefined, { owner: owner0 }, true).state, "unknown");
  });
  await group("fence: owner/worker: a new worker under the same owner is pinned", async () => {
    assert.deepEqual(retainedOccurrence({ owner: owner0, worker: "w0" }, undefined, { owner: owner0, worker: "w1" }, true), { state: "pinned", pin: { owner: owner0, worker: "w1" } });
  });
  await group("fence: owner/worker: the same worker as at the cut is not a new one", async () => {
    assert.equal(retainedOccurrence({ owner: owner0, worker: "w0" }, undefined, { owner: owner0, worker: "w0" }, true).state, "unknown");
  });
  await group("fence: owner/worker: another worker or owner after the pin is refused", async () => {
    const pin = { owner: owner0, worker: "w1" };
    assert.equal(retainedOccurrence({ owner: owner0, worker: "w0" }, pin, { owner: owner0, worker: "w2" }, true).state, "changed");
    assert.equal(retainedOccurrence({ owner: owner0, worker: "w0" }, pin, { owner: owner1, worker: "w1" }, true).state, "changed");
  });
  // The mode comes from the service manager, not from what the daemon reports: an active worker unit carrying this
  // daemon's lock tag means owner/worker.
  await group("worker mode: an active worker unit of this daemon is found by its tag", async () => {
    const tag = daemonWorkerTag("/home/u/.cotal/daemon/daemon.lock");
    const listing = [
      `cotal-daemon-worker-${tag}-0123456789abcdef.service loaded active running Cotal`,
      `cotal-daemon-worker-${"f".repeat(12)}-0123456789abcdef.service loaded active running Cotal`,
      `cotal-daemon-worker-${tag}-fedcba9876543210.service loaded failed failed Cotal`,
    ].join("\n");
    assert.deepEqual(activeWorkerUnits(listing, tag), [`cotal-daemon-worker-${tag}-0123456789abcdef.service`]);
  });
  await group("worker mode: no worker unit for this tag is single-process", async () => {
    assert.deepEqual(activeWorkerUnits("cotal-daemon.service loaded active running Cotal", daemonWorkerTag("/x/daemon.lock")), []);
  });
  // The paused retained decision is written only for a single-process service whose cut holder is proved gone
  // and whose current holder is the pinned occurrence running the target. Anything less keeps today's refusal.
  const writeFacts: RetainedWriteFacts = {
    workerMode: false, cut: { owner: { pid: 100, birth: "b100" } }, pin: { owner: { pid: 200, birth: "b200" } },
    cutHolder: { state: "dead" }, holder: { pid: 200, birth: "b200" }, workerVersion: "2.0.0", target: "2.0.0",
  };
  await group("retained write: a single-process service whose cut holder is dead writes", async () => {
    assert.deepEqual(retainedWriteDecision(writeFacts), { write: true });
    assert.deepEqual(retainedWriteDecision({ ...writeFacts, cutHolder: { state: "alive", birth: "reused" } }), { write: true }, "a reused pid with another birth is a different process");
  });
  await group("retained write: owner/worker mode never writes", async () => {
    assert.equal(retainedWriteDecision({ ...writeFacts, workerMode: true }).write, false);
  });
  await group("retained write: an unreadable birth is not proof the cut holder is gone", async () => {
    assert.equal(retainedWriteDecision({ ...writeFacts, cutHolder: { state: "alive", birth: undefined } }).write, false);
    assert.equal(retainedWriteDecision({ ...writeFacts, cutHolder: { state: "alive", birth: "b100" } }).write, false, "the cut holder itself is still alive");
  });
  await group("retained write: the current holder must be the pinned occurrence on the target", async () => {
    assert.equal(retainedWriteDecision({ ...writeFacts, holder: undefined }).write, false);
    assert.equal(retainedWriteDecision({ ...writeFacts, holder: { pid: 300, birth: "b300" } }).write, false);
    assert.equal(retainedWriteDecision({ ...writeFacts, workerVersion: "1.0.0" }).write, false);
    assert.equal(retainedWriteDecision({ ...writeFacts, pin: writeFacts.cut, holder: { pid: 100, birth: "b100" } }).write, false, "the pin is the cut's occurrence");
  });
  console.log(`${failedGroups ? "FAIL" : "PASS"} retain-hosted wait groups done`);
} finally {
  rmSync(root, { recursive: true, force: true });
}
emitSentinel({ passed: counted.cells(), failed: failedGroups });
if (failedGroups) process.exitCode = 1;
