/**
 * A hosted Manager unit that refuses the daemon's prepare is left alone: the daemon makes no native
 * stop or kill call for it and sends it nothing that could release a seat. Beside that, a separately
 * authorized stop of the same unit (the daemon's stop path, and the stop barrier) does reach the
 * service manager, so the refusal cell cannot pass by a host that never stops anything.
 *
 * Drives the daemon's real child control (`hostedManagerChildren`) and `ManagerUnit` over a host that
 * records each native call and a control relay that refuses every frame, as a unit refuses a peer it
 * cannot attest. No systemd, no process is started.
 *
 * The last part is a person's stop of the service, which ends the retained Managers too. Each step needs the
 * system's confirmation that this is the recorded Manager, one Manager never keeps the others running, and the
 * stop returns only when nothing it started is still at work.
 *
 * Between them, the look at the Manager before its space is removed here: a stop under way may end the Manager meanwhile.
 *
 * Run: pnpm smoke:manager-refused-prepare
 */
import assertBase from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { countedAssert, createSuite, emitSentinel } from "@cotal-ai/smoke-kit";
import { bootIdentity, managerMachineId, seatRecordPath, spaceSegment } from "@cotal-ai/workspace";
import { endingBytes } from "@cotal-ai/seat";
import { endingState, printEndingEvidence, type EndingEvidence } from "../../implementations/manager/smoke/_restart-ending-evidence.js";
import { hostedManagerChildren, hostToWithdraw } from "../daemon/manager-children.js";
import { ManagerUnit } from "../daemon/manager-unit.js";
import { endIndependentManagers } from "../daemon/manager-unit-offline.js";
import { decodeExternalFrame } from "../daemon/manager-supervisor.js";
import type { Live } from "../daemon/manager.js";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert;

/** Use the live service controller with a host that models a proven native signal or an observed
 * root exit. The seat row is seeded because this fixture never starts a native service or job. */
async function endingAtServiceBoundary(kind: "force" | "observer" | "requested-ipc" | "plain-ipc" | "old-ipc"): Promise<boolean> {
  const root = mkdtempSync(join(tmpdir(), "ending-service-"));
  const space = "ending-service", name = "worker", uid = "a".repeat(26), instanceId = "b".repeat(26), runId = "c".repeat(26);
  const file = seatRecordPath(root, space, name);
  mkdirSync(dirname(file), { recursive: true });
  const record = JSON.stringify({ version: "cotal-seat-record/v2", state: "live", instanceId, agent: { name, identity: { lifecycleUid: uid } } });
  writeFileSync(file, record, { mode: 0o600 });
  const boot = bootIdentity();
  assert.ok(boot);
  const dir = join(root, ".cotal", "seat-endings", spaceSegment(space), instanceId, uid);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${runId}.json`), endingBytes({ version: 1, instanceId, lifecycleUid: uid, runId, boot, host: managerMachineId(),
    once: false, state: "running", at: Date.now(), recordDigest: createHash("sha256").update(record).digest("hex"),
    manager: { pid: 4242, start: "fixture", processBound: true },
  }), { mode: 0o600 });
  const disk = () => endingState(root, space, name, uid);
  const before = disk();
  const requestOpen = kind === "force" || kind === "requested-ipc";
  let live = true;
  let atSignal: EndingEvidence | undefined;
  let frame: Record<string, unknown> | undefined;
  const events: string[] = [];
  const host = {
    alive: () => live,
    verify: async () => { events.push("verify"); return "0123456789abcdef0123456789abcdef"; },
    signal: async (_location: unknown, signal: string) => {
      events.push(signal);
      atSignal = disk();
      live = false;
    },
    stop: async () => { events.push("native-stop"); throw new Error("fixture: native cooperative stop refused"); },
    readRecord: () => { throw new Error("fixture has no separate process-exit receipt"); },
  };
  const unit = new ManagerUnit(host as never, { file: "-", identity: "-", socket: "-", unit: "ending-service" },
    { v: 1, nonce: "a".repeat(64), version: "0.0.0" }, { pid: 4242, birth: "fixture", launch: "fixture" },
    async (received) => {
      const decoded = decodeExternalFrame(received as Record<string, unknown>);
      if (decoded?.kind === "machine-generation" && decoded.op === "inspect")
        return { kind: "machine-generation-result", attemptId: decoded.attemptId, op: "inspect", seats: 1, ok: true };
      frame = decoded;
      if (kind === "force") throw new Error("fixture: the Manager did not accept the stop frame");
      live = false;
      return { ok: true };
    }, { root, space });
  try {
    if (kind === "force") {
      await unit.stopOrEnd(5_000);
      assert.equal(live, false);
      assert.deepEqual(events.slice(-3), ["native-stop", "verify", "SIGKILL"]);
      assert.ok(atSignal);
      printEndingEvidence("forced-service-stop", { requestOpen, before, atSignal, after: disk(), events, modeledHost: true });
      return atSignal.endings.some(({ state }) => state === "requested");
    }
    const observed = new Promise<EndingEvidence>((resolve) => unit.once("exit", () => resolve(disk())));
    if (kind === "observer") live = false;
    else if (kind === "old-ipc") assert.equal(await unit.stop(), true);
    else {
      const child: Live = { view: { space, state: "answering", restarts: 0 }, stopping: false, failures: 0, child: unit, exited: observed.then(() => {}) };
      await hostedManagerChildren({ home: root, notify: () => {} }).stopChild(child, undefined, requestOpen);
      assert.equal(frame?.kind, "stop");
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 4_000); });
    const atExit = await Promise.race([observed, deadline]).finally(() => clearTimeout(timer));
    assert.ok(atExit, "the service must see the fixture Manager's end");
    printEndingEvidence(`service-${kind}`, { requestOpen, before, atExit, frame: frame ?? null, modeledHost: true });
    return kind === "observer" ? atExit.endings.some(({ state }) => state === "unexplained")
      : frame?.requested === (kind === "old-ipc" ? undefined : requestOpen);
  } finally {
    unit.release();
    rmSync(root, { recursive: true, force: true });
  }
}

async function endingCells(): Promise<void> {
  const suite = createSuite();
  for (const kind of ["force", "observer", "requested-ipc", "plain-ipc", "old-ipc"] as const) {
    try { suite.check(`service ending boundary: ${kind}`, await endingAtServiceBoundary(kind)); }
    catch (error) { suite.check(`service ending boundary: ${kind} (fixture or action failed)`, false, error); }
  }
  suite.finish();
}

if (process.argv.includes("--ending-writers")) {
  await endingCells();
  process.exit(process.exitCode ?? 0);
}

type Native = "verify" | "signal" | "stop";
function fixture() {
  const native: Native[] = [];
  const frames: string[] = [];
  let alive = true;
  const host = {
    alive: () => alive,
    verify: async () => { native.push("verify"); return "0123456789abcdef0123456789abcdef"; },
    signal: async () => { native.push("signal"); alive = false; },
    stop: async () => { native.push("stop"); alive = false; },
    readRecord: () => { throw new Error("no exit record"); },
  };
  const relay = async (frame: object): Promise<Record<string, unknown>> => {
    const { kind, op } = frame as { kind?: string; op?: string };
    frames.push(op ? `${kind}:${op}` : String(kind));
    throw new Error("Hosted Manager control closed");
  };
  const unit = new ManagerUnit(host as never, { file: "-", identity: "-", socket: "-", unit: "cotal-manager-refused-test.service" },
    { v: 1, nonce: "a".repeat(64), version: "0.0.0" }, { pid: 4242, birth: "b", launch: "l" }, relay);
  const live = { view: { space: "refused", state: "answering", restarts: 0 }, stopping: false, failures: 0, child: unit,
    exited: new Promise<void>((resolve) => unit.once("exit", () => resolve())) } as unknown as Live;
  const home = mkdtempSync(join(tmpdir(), "refused-prepare-"));
  const done = () => { unit.release(); rmSync(home, { recursive: true, force: true }); };
  return { native, frames, unit, live, done, children: hostedManagerChildren({ home, notify: () => {} }) };
}

{
  const f = fixture();
  try {
    await assert.rejects(f.children.generationCall(f.unit, "attempt-1", "prepare"), /parent channel is unavailable/);
    await assert.rejects(f.children.generationCall(f.unit, "attempt-1", "abort"), /parent channel is unavailable/);
    assert.deepEqual(f.native, [], "a refused prepare and its abort make no native stop, kill or verify call");
    assert.deepEqual(f.frames, ["machine-generation:prepare", "machine-generation:abort"], "nothing but the prepare and its rollback was sent: no frame that could release a seat");
    assert.equal(f.unit.connected, true, "the unit is left as it was");
    console.log("PASS a refused prepare leaves the Manager unit alone: zero native stops and zero releases");
  } finally { f.done(); }
}
{
  const f = fixture();
  try {
    await f.children.stopChild(f.live);
    assert.ok(f.native.includes("signal"), "the daemon's stop path reaches the service manager when the unit refuses its socket stop");
    assert.equal(f.live.child, undefined, "the stopped unit is retired");
    console.log("PASS positive control: a separately authorized stop of a refusing unit goes through the service manager");
  } finally { f.done(); }
}
{
  const f = fixture();
  try {
    await f.unit.stopUnit();
    assert.deepEqual(f.native, ["verify", "stop"], "the stop barrier verifies the unit, then stops it through the service manager, with no socket frame");
    assert.deepEqual(f.frames, []);
    console.log("PASS positive control: the stop barrier stops a unit without its socket");
  } finally { f.done(); }
}

/** The Manager of a space that is removed here, which ends after `endsAfter` milliseconds once it is asked to stop. The system confirms it only while it runs. */
function removed(endsAfter: number) {
  const invocation = "0123456789abcdef0123456789abcdef";
  let alive = true;
  const host = {
    alive: () => alive,
    verify: async () => { await delay(20); if (!alive) throw new Error("the system did not confirm this Manager"); return invocation; },
    signal: async () => { throw new Error("the system could not signal it"); },
    readRecord: () => { throw new Error("no exit record"); },
  };
  const unit = new ManagerUnit(host as never, { file: "-", identity: "-", socket: "-", unit: "cotal-manager-removed-test.service" },
    { v: 1, nonce: "a".repeat(64), version: "0.0.0", binding: { owner: "o", id: "i", revision: 1, session: "s" } }, { pid: 4242, birth: "b", launch: "l", invocation },
    async (frame) => { if ((frame as { kind?: string }).kind !== "stop") throw new Error("it has no answer yet"); setTimeout(() => { alive = false; }, endsAfter); return { ok: true }; });
  const live = { view: { space: "removed", state: "starting", restarts: 0 }, stopping: false, failures: 0, child: unit,
    exited: new Promise<void>((resolve) => unit.once("exit", () => resolve())) } as unknown as Live;
  return { unit, live, end: () => { alive = false; }, children: hostedManagerChildren({ home: "-", notify: () => {} }) };
}
{
  const f = removed(0);
  try {
    assert.deepEqual(await hostToWithdraw(f.live), { unit: "cotal-manager-removed-test.service", invocation: "0123456789abcdef0123456789abcdef", launch: "l", binding: { owner: "o", id: "i", revision: 1, session: "s" } });
    assert.equal(hostToWithdraw({ ...f.live, child: undefined }), undefined, "without one there is nothing to wait for");
    console.log("PASS a running Manager is confirmed before its space is removed");
  } finally { f.unit.release(); }
}
{
  const f = removed(0);
  try {
    const stop = f.children.stopChild(f.live);
    await delay(5);
    assert.equal(await hostToWithdraw(f.live), undefined, "the stop that was under way ended it");
    assert.equal(f.live.child, undefined, "and its end is confirmed before the answer");
    await stop;
    console.log("PASS a Manager that ends while the system is asked doesn't keep its space from being removed");
  } finally { f.unit.release(); }
}
{
  const f = removed(0);
  try {
    f.end();
    await assert.rejects(hostToWithdraw(f.live)!, /the system did not confirm this Manager/, "no stop is under way, so nothing says that it has ended");
    f.live.stopTask = delay(40).then(() => { throw new Error("the stop failed"); });
    await assert.rejects(hostToWithdraw(f.live)!, /the system did not confirm this Manager/, "a stop that failed says nothing either");
    console.log("PASS a Manager that the system doesn't confirm keeps its space as long as its end isn't confirmed");
  } finally { f.unit.release(); }
}

/** `confirmed` is how many times the system confirms the Manager before it stops doing so. */
function retained({ confirmed = Infinity, stop, signalEnds = true, unreadable = false }: { confirmed?: number; stop: "ends" | "waits" | "fails" | "fails later"; signalEnds?: boolean; unreadable?: boolean }) {
  const events: string[] = [];
  let alive = true;
  const host = {
    alive: () => { if (unreadable) throw new Error("Could not verify hosted Manager process lifetime"); return alive; },
    verify: async () => { events.push("verify"); if (confirmed-- <= 0) throw new Error("the system did not confirm this Manager"); return "0123456789abcdef0123456789abcdef"; },
    signal: async () => { events.push("signal"); if (signalEnds) alive = false; },
    stop: async () => {
      events.push("stop");
      if (stop === "fails") throw new Error("the system could not stop it");
      if (stop === "fails later") { await delay(80); events.push("stop settled"); throw new Error("the system could not stop it"); }
      if (stop === "waits") { while (alive) await delay(5); await delay(40); }
      alive = false;
      events.push("stop settled");
    },
    readRecord: () => { throw new Error("no exit record"); },
  };
  const unit = new ManagerUnit(host as never, { file: "-", identity: "-", socket: "-", unit: "cotal-manager-stop-test.service" },
    { v: 1, nonce: "a".repeat(64), version: "0.0.0" }, { pid: 4242, birth: "b", launch: "l" }, async () => ({ ok: true }));
  return { events, unit, alive: () => alive };
}
for (const [what, options, ended, expected] of [
  ["a Manager that stops when asked is not ended by force", { stop: "ends" }, true, ["verify", "stop", "stop settled"]],
  ["a Manager that does not stop in time is ended through its system, and the stop still in progress settles first", { stop: "waits" }, true, ["verify", "stop", "verify", "signal", "stop settled"]],
  ["a Manager whose ordinary stop fails is ended through its system", { stop: "fails" }, true, ["verify", "stop", "verify", "signal"]],
  ["a process that the system does not confirm is neither stopped nor ended", { stop: "ends", confirmed: 0 }, false, ["verify", "verify"]],
  ["a Manager that the system no longer confirms by then is not ended by force", { stop: "fails later", confirmed: 1 }, false, ["verify", "stop", "verify", "stop settled", "verify"]],
  ["a process whose lifetime cannot be read is not touched", { stop: "ends", unreadable: true }, false, []],
] as const) {
  const f = retained(options);
  try {
    if (ended) await f.unit.stopOrEnd(30);
    else await assert.rejects(f.unit.stopOrEnd(30));
    assert.deepEqual(f.events, expected, what);
    assert.equal(f.alive(), !ended, what);
    await delay(60);
    assert.deepEqual(f.events, expected, `${what}: nothing happens after it returned`);
    console.log(`PASS ${what}`);
  } finally { f.unit.release(); }
}
{
  const home = mkdtempSync(join(tmpdir(), "end-managers-"));
  try {
    for (const space of ["unreadable", "unconfirmed", "slow", "gone"]) mkdirSync(join(home, "daemon", spaceSegment(space)), { recursive: true, mode: 0o700 });
    const events: string[] = [];
    const left = await endIndependentManagers({} as never, home, 30, async (_home, space) => {
      if (space === "unreadable") throw new Error("Invalid hosted Manager unit record");
      if (space === "gone") return undefined;
      return {
        async stopOrEnd() { if (space === "unconfirmed") throw new Error("the system did not confirm this Manager"); await delay(80); events.push(`${space} ended`); },
        release() { events.push(`${space} released`); },
      };
    });
    assert.deepEqual([...left].sort(), ["unconfirmed", "unreadable"], "only the spaces that are not confirmed are returned");
    assert.deepEqual(events, ["unconfirmed released", "slow ended", "slow released"], "every other Manager has ended before the stop returns");
    console.log("PASS a Manager that cannot be read or confirmed does not keep the others running");
  } finally { rmSync(home, { recursive: true, force: true }); }
}

emitSentinel({ passed: counted.cells(), failed: 0 });
