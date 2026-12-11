/**
 * Production adopt path through the manager's pty runtime. Isolated. No fleet.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntime, requireRuntimeAdopt } from "../src/index.js";
import { MANAGER_STATUS_CONTRACT } from "../src/manager-service-contract.js";
import { LegacyPtyRuntime } from "../src/runtime/pty.js";
import { CustodialPtyRuntime } from "../src/runtime/custodial-pty.js";
import { ScopedPtyRuntime } from "../src/runtime/scoped-pty.js";
import * as scopedPty from "../src/runtime/scoped-pty.js";
import { launchSeat, readRecord } from "@cotal-ai/seat";
import type { Runtime } from "@cotal-ai/core";

let pass = 0;
let fail = 0;
const check = (name: string, condition: boolean, detail?: unknown): void => {
  if (condition) {
    pass++;
    console.log(`  ✓ ${name}`);
    return;
  }
  fail++;
  console.log(`  ✗ FAIL: ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
};
const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (predicate: () => boolean, timeoutMs: number): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) await wait(25);
  return predicate();
};
const file = (path: string): string => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
};

{
  const unsupported: Runtime = { kind: "fixture", streamsTerminal: false, spawn: () => { throw new Error("unused"); } };
  let threw = "";
  try {
    requireRuntimeAdopt(unsupported, { kind: "fixture", id: "opaque" });
  } catch (e) {
    threw = (e as Error).message;
  }
  check('absent adopt refuses by runtime name', threw === 'runtime "fixture" does not support adopt');
}

{
  const sample = {
    instanceId: "i",
    execution: "runtime",
    runHosting: true,
    terminalSessions: true,
    runtime: "pty",
    custody: "custodied",
    agentCount: 0,
    uptimeMs: 0,
    connectors: [],
    classSpawn: true,
    staticReconciliation: { state: "idle", failures: [] },
  };
  check("status output accepts custodied", MANAGER_STATUS_CONTRACT.output.validate(sample) === true);
  check("status output still accepts legacy", MANAGER_STATUS_CONTRACT.output.validate({ ...sample, custody: "legacy" }) === true);
  check("status output refuses unknown custody", MANAGER_STATUS_CONTRACT.output.validate({ ...sample, custody: "other" }) === false);
  // The refusal above must be caused by the custody value, not by an absent required field.
  // `staticReconciliation` became required, so a fixture predating it would be refused for the
  // missing member and would keep passing even if unknown-custody handling were deleted. The
  // accept cells above carry the field, so the only difference here is the custody value itself.
  check(
    "status output refuses a payload missing staticReconciliation",
    MANAGER_STATUS_CONTRACT.output.validate({
      instanceId: "i",
      execution: "runtime",
      runHosting: true,
      terminalSessions: true,
      runtime: "pty",
      custody: "custodied",
      agentCount: 0,
      uptimeMs: 0,
      connectors: [],
      classSpawn: true,
    }) === false,
  );
}

{
  const legacy = new LegacyPtyRuntime();
  let threw = "";
  try {
    legacy.adopt({ kind: "pty", id: "opaque" });
  } catch (e) {
    threw = (e as Error).message;
  }
  check(
    `in-process pty adopt throws custody transport unsupported on ${process.platform}`,
    threw === `custody transport unsupported on ${process.platform}`,
    threw,
  );
}

{
  // Finding 7: where a new terminal seat goes, from the user-service read and whether this Manager is a
  // supervised hosted unit. Reached by name so the suite compiles before the decision exists.
  type Topology = { state: "inside"; unit: string } | { state: "outside" } | { state: "unknown"; reason: string };
  type Placement = { place: "scoped" } | { place: "in-process" } | { place: "refused"; reason: string };
  const decide = (scopedPty as unknown as { terminalPlacement?: (t: Topology, supervised: boolean) => Placement }).terminalPlacement;
  const at = (t: Topology, supervised: boolean): Placement | undefined => {
    try {
      return decide?.(t, supervised);
    } catch {
      return undefined;
    }
  };
  const inside = { state: "inside", unit: "cotal-manager-x.service" } as const;
  const unknown = { state: "unknown", reason: "the cgroup file could not be read" } as const;
  check("placement: inside a user service, a terminal seat is scoped", at(inside, true)?.place === "scoped" && at(inside, false)?.place === "scoped", [at(inside, true), at(inside, false)]);
  check("placement: proved outside and not supervised, a terminal seat stays in-process as today", at({ state: "outside" }, false)?.place === "in-process", at({ state: "outside" }, false));
  check("placement: cannot tell and not supervised, a terminal seat stays in-process as today", at(unknown, false)?.place === "in-process", at(unknown, false));
  const refused = at(unknown, true);
  check("placement: cannot tell on a supervised hosted unit, that terminal launch is refused with the reason", refused?.place === "refused" && /could not tell|cannot tell/.test(refused.reason), refused);
  check("placement: cannot tell is never treated as scoped", at(unknown, true)?.place !== "scoped" && at(unknown, false)?.place !== "scoped");
}

const drop = (target: unknown): void => {
  (target as { close?: () => void }).close?.();
};

if (process.platform !== "linux") {
  const rt = createRuntime("pty", "cotal-smoke");
  const h = rt.spawn("counter", { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } }, process.cwd());
  check("pty spawn still returns an in-process handle", typeof h.attach === "function" && typeof h.stop === "function");
  let threw = "";
  try {
    requireRuntimeAdopt(rt, h.reference ?? { kind: "pty", id: "missing" });
  } catch (e) {
    threw = (e as Error).message;
  }
  check(
    `pty adopt throws custody transport unsupported on ${process.platform}`,
    threw === `custody transport unsupported on ${process.platform}`,
    threw,
  );
  h.stop({ graceful: false });
  await h.waitForExit?.();
  drop(h);
  console.log(`CUSTODIAL PTY COMPLETE on ${process.platform}: spawn in-process, adopt unsupported (no skip-as-pass)`);
} else {
  const root = mkdtempSync(join(tmpdir(), "cotal-custodial-"));
  process.env.COTAL_SEAT_ROOT = root;
  const rt = new CustodialPtyRuntime();
  const h = rt.spawn("counter", { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } }, process.cwd());
  check("spawned handle exposes a durable reference", h.reference !== undefined && h.reference.kind === "pty", h.reference);
  const adopted = requireRuntimeAdopt(rt, h.reference!);
  check("production adopt returns a live proxy", typeof adopted.attach === "function" && adopted.pid === h.pid);
  check("custodial pty declares release-safe manager custody", rt.supportsRelease === true);
  h.release?.();
  adopted.release?.();
  let survivedRelease = false;
  try {
    process.kill(h.pid!, 0);
    survivedRelease = true;
  } catch { /* failed below */ }
  check("releasing every manager proxy leaves the detached custodian child alive", survivedRelease, { pid: h.pid });
  const cleanup = requireRuntimeAdopt(rt, h.reference!);
  cleanup.stop({ graceful: false });
  await cleanup.waitForExit?.();
  drop(cleanup);
  drop(adopted);
  drop(h);

  {
    // The constructor's assignment is reached through a cast so this file compiles before it exists.
    type Assignment = { space: string; managerInstanceId: string };
    const assignment: Assignment = { space: "space-under-test", managerInstanceId: "manager-instance-under-test" };
    const Assigned = CustodialPtyRuntime as unknown as new (root: string, assigned: Assignment) => CustodialPtyRuntime;
    const assigned = new Assigned(root, assignment);
    const seat = assigned.spawn("assigned", { command: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "" } }, process.cwd());
    const written = JSON.parse(file(join(root, seat.reference!.id, "record.json")) || "{}") as { space?: string; managerInstanceId?: string };
    check("assignment: the custodial launch writes the space and manager instance to the seat record", written.space === assignment.space && written.managerInstanceId === assignment.managerInstanceId, written);
    const custody = await Promise.resolve()
      .then(() => (seat as unknown as { custody(): Promise<{ protocol: number; gen?: number }> }).custody())
      .catch((e: Error) => ({ error: e.message }));
    check("assignment: the spawned handle holds generation 1 of its custodian", "protocol" in custody && custody.protocol === 2 && custody.gen === 1, custody);
    seat.stop({ graceful: false });
    await seat.waitForExit?.();
    drop(seat);
  }

  {
    // Finding 5: a successor adopts only a seat assigned to its own space and instance.
    const sink = join(root, "foreign.sink");
    const rec = launchSeat({
      root,
      name: "foreign-assigned",
      spec: { command: process.execPath, args: ["-e", "process.stdin.setRawMode(true);process.stdin.on('data',d=>require('node:fs').appendFileSync(process.env.SINK,d));setInterval(()=>{},1000)"], env: { PATH: process.env.PATH ?? "", SINK: sink } },
      cwd: process.cwd(),
      space: "space-under-test",
      managerInstanceId: "the-launching-manager",
    });
    const other = new ScopedPtyRuntime(() => ({ space: "space-under-test", managerInstanceId: "another-manager" }), root);
    let refused = "";
    let handle: ReturnType<typeof other.adopt> | undefined;
    try {
      handle = other.adopt({ kind: "pty", id: rec.id });
      await (handle as unknown as { custody(): Promise<unknown> }).custody();
    } catch (e) {
      refused = (e as Error).message;
    }
    await wait(300);
    const custody = readRecord(join(root, rec.id, "record.json"));
    check("assignment: a Manager whose instance differs from the record's assignment refuses to adopt the seat", refused !== "" && /assign/.test(refused), refused || "adopted");
    const probeOwner = new ScopedPtyRuntime(() => ({ space: "space-under-test", managerInstanceId: "the-launching-manager" }), root);
    const probe = probeOwner.adopt({ kind: "pty", id: rec.id });
    const gen = await (probe as unknown as { custody(): Promise<{ gen?: number }> }).custody().then((c) => c.gen, (e: Error) => e.message);
    check("assignment: the refused adoption made no claim: the launching Manager's own adoption takes generation 1", gen === 1, { gen, record: custody.managerInstanceId });
    // Item 9: the Manager's default stop releases any handle that offers release. A scoped seat a
    // successor adopted must be stopped by a plain stop, as a launched one is.
    check("adopt: a scoped seat adopted by the runtime comes back with no release, like a launched one", typeof probe.release !== "function", typeof probe.release);
    // Item 10: the handover half of the runtime, reached by name so this compiles before it exists.
    type Handover = { handoverRefusal(r: { kind: "pty"; id: string }): Promise<string | undefined>; handover(r: { kind: "pty"; id: string }): Promise<{ id: string; gen: number }> };
    const owner = new ScopedPtyRuntime(() => ({ space: "space-under-test", managerInstanceId: "the-launching-manager" }), root) as unknown as Partial<Handover>;
    const unknownRef = { kind: "pty" as const, id: "0".repeat(32) };
    const why = await Promise.resolve().then(() => owner.handoverRefusal?.(unknownRef)).catch((e: Error) => `threw: ${e.message}`);
    check("handover: a reference this runtime did not launch or adopt is refused, read-only", typeof why === "string" && why.length > 0 && !why.startsWith("threw"), why);
    const probeRuntime = probeOwner as unknown as Partial<Handover>;
    const noScope = await Promise.resolve().then(() => probeRuntime.handoverRefusal?.({ kind: "pty", id: rec.id })).catch((e: Error) => `threw: ${e.message}`);
    check("handover: a seat whose record names no scope is refused (it would not survive the Manager's stop)", typeof noScope === "string" && /scope/.test(noScope), noScope);
    const tried = await Promise.resolve().then(() => probeRuntime.handover?.({ kind: "pty", id: rec.id })).then(() => "released", (e: Error) => e.message);
    const stillHeld = await (probe as unknown as { write(d: string): Promise<number> }).write("STILL-HELD").then(() => true, () => false);
    check("handover: a refused handover releases nothing; the holder's handle still writes", typeof tried === "string" && tried !== "released" && stillHeld, { tried, stillHeld });
    probe.stop({ graceful: false });
    await probe.waitForExit?.();
    drop(probe);
    if (handle) drop(handle);
  }

  const fixture = join(root, "confirm-child.mjs");
  writeFileSync(fixture, `
import { appendFileSync } from "node:fs";
const sink = process.env.SINK;
const prompt = "\u001b[1mEnter\u001b[0m     to confirm";
const delay = Number(process.env.PROMPT_DELAY_MS ?? "0");
let gateVisible = false;
process.stdin.setRawMode?.(true);
process.stdin.resume();
setTimeout(() => {
  process.stdout.write(prompt.slice(0, 9));
  setTimeout(() => { gateVisible = true; process.stdout.write(prompt.slice(9)); }, 25);
}, delay);
process.stdin.on("data", (chunk) => {
  appendFileSync(sink, chunk);
  if (gateVisible && chunk.includes(13)) process.stdout.write("\\r\\nNORMAL INPUT\\r\\n");
});
setInterval(() => {}, 1_000);
`);

  const confirmationCell = async (name: string, delayMs: number): Promise<void> => {
    const sink = join(root, `${name}.input`);
    const handle = rt.spawn(name, {
      command: process.execPath,
      args: [fixture],
      env: { PATH: process.env.PATH ?? "", SINK: sink, PROMPT_DELAY_MS: String(delayMs) },
      confirm: "Enter to confirm",
    }, process.cwd());
    const session = handle.attach();
    let output = "";
    const off = session.onData((chunk) => { output += chunk.toString("utf8"); });
    check(`${name}: the declared prompt appears`, await until(() => output.includes("to confirm"), delayMs + 3_000), output);
    check(`${name}: the seat reaches normal input`, await until(() => output.includes("NORMAL INPUT"), 3_000), output);
    check(`${name}: exactly one Enter reaches the child`, file(sink) === "\r", file(sink));
    handle.stop({ graceful: false });
    await handle.waitForExit?.();
    off();
    drop(handle);
  };

  await confirmationCell("early prompt", 50);
  await confirmationCell("late prompt after the old five-second window", 5_500);

  const noPromptSink = join(root, "no-prompt.input");
  const noPrompt = rt.spawn("no prompt", {
    command: process.execPath,
    args: ["-e", "process.stdin.setRawMode?.(true);process.stdin.resume();process.stdin.on('data',c=>require('node:fs').appendFileSync(process.env.SINK,c));setInterval(()=>{},1000)"],
    env: { PATH: process.env.PATH ?? "", SINK: noPromptSink },
    confirm: "Enter to confirm",
  }, process.cwd());
  await wait(5_750);
  check("no prompt: no stray Enter reaches the child after the old confirmation window", file(noPromptSink) === "", file(noPromptSink));
  noPrompt.stop({ graceful: false });
  await noPrompt.waitForExit?.();
  drop(noPrompt);

  const unmatched = rt.spawn("unmatched prompt", {
    command: process.execPath,
    args: ["-e", "process.stdin.setRawMode?.(true);process.stdin.resume();setInterval(()=>{},1000)"],
    env: { PATH: process.env.PATH ?? "" },
    confirm: "Enter to confirm",
  }, process.cwd());
  const unmatchedSession = unmatched.attach();
  let unmatchedOutput = "";
  const unmatchedOff = unmatchedSession.onData((chunk) => { unmatchedOutput += chunk.toString("utf8"); });
  await unmatched.waitForExit?.();
  check(
    "unmatched prompt: the seat fails bounded with the connector-owned prompt named",
    unmatchedOutput.includes('startup confirmation failed: prompt "Enter to confirm" did not appear within 15000ms'),
    unmatchedOutput,
  );
  unmatchedOff();
  drop(unmatched);
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nCUSTODIAL PTY ${fail === 0 ? "OK" : "FAILED"} (${pass} passed, ${fail} failed)`);
process.exit(fail === 0 ? 0 : 1);
