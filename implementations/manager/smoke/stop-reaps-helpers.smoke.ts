/**
 * STOPPING AN AGENT STOPS THE AGENTS IT STARTED, AND THEIRS.
 * Run: pnpm smoke:stop-reaps-helpers   (no broker; in-process manager over real pty children)
 *
 * A seat's children are reaped when the seat leaves. For a seat that exits on its own, the exit
 * watcher the launch path arms does it. A named stop or a self-stop frees the seat's slot at once,
 * so when the stopped process then exits the watcher finds no slot and reaps nothing: the helpers
 * keep running and keep their slots until someone stops them by hand.
 *
 * Every seat here is a real `sleep` under the pty runtime, watched by the manager's own `watchExit`.
 * The named stops call `despawnAuthorized` as the manager's `despawn` operation does once it has
 * authorized the caller (`cotal stop`, `cotal_despawn`); the self-stop calls `opStopSelf`, which
 * serves `cotal stop --self`. The control cell lets a parent die outside the manager, so the
 * watcher's reap is shown working before the stop cells show the stop doors skipping it.
 */
import { mkdtempSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentHandle } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import { PtyRuntime } from "../src/runtime/pty.js";

const { check, finish } = createSuite();

interface Row {
  id: string; name: string; lifecycleUid: string; handle: AgentHandle; spawner?: string;
  suppressCleanup: boolean; terminalizing: boolean; startedAt: number;
  launch: { allowSubscribe: string[]; source: { kind: "persona" } };
}

interface Internals {
  agents: Map<string, Row>;
  despawnAuthorized(a: Row, graceful: boolean, trackNonAdmin: boolean, caller: string): { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  opStopSelf(caller: string, args: Record<string, unknown>): { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>;
  watchExit(a: Row): void;
}

const root = mkdtempSync(join(tmpdir(), "cotal-stopreap-"));
mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
const rt = new PtyRuntime();
const handles: AgentHandle[] = [];

/** The wire principal the manager derives for a static row: `local.<nkey>`. */
const wire = (name: string) => `local.${name}nkey`;

/** A manager holding one real pty seat per entry, each watched as the launch path watches it. */
function managerWith(seats: Array<{ name: string; spawner: string }>): { m: Internals; rows: Map<string, Row> } {
  const manager = new Manager({ space: "stopreap-smoke", runtime: "pty", workspaceRoot: root });
  const m = manager as unknown as Internals;
  (manager as unknown as { ep: unknown }).ep = {
    ref: () => ({ id: "local.manager", name: "manager", role: "manager" }),
    getRoster: () => [], on: () => {}, off: () => {},
  };
  for (const { name, spawner } of seats) {
    const handle = rt.spawn(name, { command: "/bin/sh", args: ["-c", "exec sleep 300"], env: { PATH: "/usr/bin:/bin" } }, root);
    handles.push(handle);
    const row: Row = {
      id: `${name}nkey`, name, lifecycleUid: (name + "0".repeat(26)).slice(0, 26), handle, spawner,
      suppressCleanup: false, terminalizing: false, startedAt: Date.now(), launch: { allowSubscribe: [], source: { kind: "persona" } },
    };
    m.agents.set(name, row);
    m.watchExit(row);
  }
  return { m, rows: m.agents };
}

/** Let the exit events the runtime queued reach their watchers. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

/** Stderr while `fn` runs, so each reap line can be read back. */
async function captured(fn: () => Promise<void>): Promise<string[]> {
  const real = console.error;
  const lines: string[] = [];
  console.error = (...args: unknown[]) => { lines.push(args.map(String).join(" ")); };
  try { await fn(); } finally { console.error = real; }
  return lines;
}

const reapLine = (lines: string[], name: string) => lines.find((l) => l.startsWith(`seat reaped: ${name} (`));

/** After `parent` has left by `leave`, its descendants are stopped hard, their processes exit, and
 *  their slots free with a reap line naming the parent. A seat someone else started is untouched. */
async function expectReaped(label: string, leave: (m: Internals) => Promise<unknown>): Promise<void> {
  const { m, rows } = managerWith([
    { name: "parent", spawner: "local.alice" },
    { name: "helper", spawner: wire("parent") },
    { name: "grand", spawner: wire("helper") },
    { name: "other", spawner: "local.someone-else" },
  ]);
  const parent = rows.get("parent")!, helper = rows.get("helper")!, grand = rows.get("grand")!, other = rows.get("other")!;
  const lines = await captured(async () => {
    await leave(m);
    await parent.handle.waitForExit!();
    await settle();
    const asked = helper.terminalizing && grand.terminalizing;
    check(`${label}: once the parent's process has exited, its helper and the helper's own child are being stopped`, asked,
      { helper: helper.handle.status(), grand: grand.handle.status(), helperHeld: rows.has("helper"), grandHeld: rows.has("grand") });
    // Only a stop that was asked for can be awaited; without one the children run for 300 s.
    if (asked) { await helper.handle.waitForExit!(); await grand.handle.waitForExit!(); await settle(); }
  });
  check(`${label}: the helper and its child leave the seat table`, !rows.has("helper") && !rows.has("grand"), { helper: rows.has("helper"), grand: rows.has("grand") });
  check(`${label}: each reap line names the parent that left`,
    /because its parent local\.parentnkey left \(recursive reap\)/.test(reapLine(lines, "helper") ?? "") && /because its parent local\.helpernkey left/.test(reapLine(lines, "grand") ?? ""),
    { helper: reapLine(lines, "helper"), grand: reapLine(lines, "grand") });
  check(`${label}: a seat another principal started keeps running`, rows.has("other") && other.handle.status() === "running" && !other.terminalizing);
}

// CONTROL: the parent dies outside the manager, so its slot is still held when the watcher sees
// the exit, and the watcher reaps. This is the path the stop doors bypass.
await expectReaped("control, parent killed outside the manager", async (m) => {
  process.kill(m.agents.get("parent")!.handle.pid!, "SIGKILL");
});

await expectReaped("named stop", async (m) => {
  const reply = await m.despawnAuthorized(m.agents.get("parent")!, true, true, "local.alice");
  check("named stop: the stop is accepted", reply.ok === true, reply);
});

await expectReaped("forced named stop", async (m) => {
  const reply = await m.despawnAuthorized(m.agents.get("parent")!, false, true, "local.alice");
  check("forced named stop: the stop is accepted", reply.ok === true, reply);
});

await expectReaped("self-stop", async (m) => {
  const reply = await m.opStopSelf(wire("parent"), { graceful: true });
  check("self-stop: the stop is accepted", reply.ok === true, reply);
});

await captured(async () => {
  for (const h of handles) if (h.status() !== "exited") h.stop({ graceful: false });
  await Promise.all(handles.map((h) => h.waitForExit?.()));
  await settle();
});
finish();
process.exit();
