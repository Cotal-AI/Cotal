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
 * Run: pnpm smoke:manager-refused-prepare
 */
import assertBase from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { countedAssert, emitSentinel } from "@cotal-ai/smoke-kit";
import { hostedManagerChildren } from "../daemon/manager-children.js";
import { ManagerUnit } from "../daemon/manager-unit.js";
import type { Live } from "../daemon/manager.js";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert;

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

emitSentinel({ passed: counted.cells(), failed: 0 });
