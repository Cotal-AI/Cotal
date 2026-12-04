import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { DEV_OWNER, epCall, isReachable, mintLifecycleUid, newIdentity, registry, type Connector } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, emitSentinel, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { extensionsDir, inspectLock, readUpdateRecovery, recordMesh, retainConnectorConfig, saveExtensionsManifest } from "@cotal-ai/workspace";
import { connect } from "@nats-io/transport-node";
import { Manager } from "../src/manager.js";
import { MANAGER_CONTRACTS } from "../src/manager-service-contract.js";

if (process.platform !== "linux") skipSuite("spawn-during-update: Linux only");

const root = realpathSync(mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)));
const space = "spawn-during-update";
const version = "0.1.0";
const holdMs = 6_000;
const holdStarted = join(root, "held");
const seatMarker = (name: string) => join(root, `launched-${name}`);
process.env.HOME = root;
process.env.COTAL_HOME = join(root, "home");
process.env.XDG_CONFIG_HOME = join(root, "config");
const lockPath = join(process.env.COTAL_HOME, ".update-closure.lock");

// Checkout invocations do not reserve retained connector copies. Give the fixture an installed
// identity and publish a real selection so seat custody takes the production lock path.
const entry = join(root, "install", "dist", "cotal.js");
mkdirSync(join(root, "install", "dist"), { recursive: true, mode: 0o700 });
writeFileSync(entry, "");
writeFileSync(join(root, "install", "package.json"), JSON.stringify({ name: "cotal-ai", version, bin: { cotal: "./dist/cotal.js" } }));
Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), {
  value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }),
});
mkdirSync(extensionsDir(), { recursive: true, mode: 0o700 });
saveExtensionsManifest({ extensions: [] });
assert.match(retainConnectorConfig(), /\/installs\/.*\/sets\//);

function holdUpdate() {
  const workspace = import.meta.resolve("@cotal-ai/workspace");
  return spawn(process.execPath, ["--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { existsSync, writeFileSync } from 'node:fs';
    import { setTimeout as delay } from 'node:timers/promises';
    import { claimUpdateClosureAccess, clearUpdateRecovery, updateClosureOwner, writeUpdateRecovery } from ${JSON.stringify(workspace)};
    const release = claimUpdateClosureAccess();
    try {
      writeUpdateRecovery({ previous: ${JSON.stringify(version)}, target: '0.1.1', installed: ${JSON.stringify(version)},
        phase: 'replacing', reason: 'smoke update holder', owner: updateClosureOwner() });
      writeFileSync(${JSON.stringify(holdStarted)}, 'held');
      await delay(${holdMs});
      assert.equal(existsSync(${JSON.stringify(seatMarker("probe"))}), false, 'the seat launched while the installation lock was held');
    } finally { clearUpdateRecovery(); release(); }
  `], { stdio: ["ignore", "ignore", "inherit"], timeout: 15_000, killSignal: "SIGKILL" });
}

const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn(process.env.NATS_SERVER_BIN ?? "nats-server", ["-a", "127.0.0.1", "-p", String(port), "-js", "-sd", join(root, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, root);
const manager = new Manager({ space, servers, workspaceRoot: root, runtime: "pty" });
const connector: Connector = {
  kind: "connector", name: "update-smoke", requires: ["node"],
  waitsForOperator: () => "a fixture prompt",
  buildLaunch: ({ name }) => ({ command: process.execPath, args: ["-e", `require('node:fs').writeFileSync(${JSON.stringify(seatMarker(name))}, 'launched'); setInterval(() => {}, 1000);`] }),
};
registry.register(connector);
mkdirSync(join(root, ".cotal", "agents"), { recursive: true, mode: 0o700 });
writeFileSync(join(root, ".cotal", "agents", "probe.md"), "---\nname: probe\nagent: update-smoke\n---\n");
writeFileSync(join(root, ".cotal", "agents", "baseline.md"), "---\nname: baseline\nagent: update-smoke\n---\n");

async function until(test: () => boolean, message: string): Promise<void> {
  const deadline = performance.now() + 5_000;
  while (!test() && performance.now() < deadline) await delay(25);
  assert.ok(test(), message);
}

async function measureTimerGap(run: () => Promise<void>): Promise<number> {
  let lastTick = performance.now();
  let maxGapMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - lastTick);
    lastTick = now;
  }, 50);
  try { await run(); await delay(50); }
  finally { clearInterval(timer); }
  return Math.round(maxGapMs);
}

async function proveManagerResponds(): Promise<void> {
  const nc = await connect({ servers });
  const caller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
  const route = { mode: "inst" as const, instanceId: manager["managerInstanceId"], epoch: manager["servePlane"].serviceServe?.grant.epoch ?? 0 };
  const launch = async (name: string) => {
    const reply = await epCall(nc, space, route, {
      endpoint: "manager", command: "spawn", contract: MANAGER_CONTRACTS.spawn, caller,
      args: { name, agent: "update-smoke", events: false },
    }, { deadlineMs: 12_000 });
    assert.ok(reply.reply.ok, JSON.stringify(reply.reply));
  };
  try {
    const noLockGapMs = await measureTimerGap(async () => {
      await launch("baseline");
      await until(() => existsSync(seatMarker("baseline")), "the baseline seat did not launch");
    });
    const updateGapMs = await measureTimerGap(() => proveDuringHold(nc, route, caller, () => launch("probe")));
    console.log(`spawn-during-update: Manager's 50 ms timer gap: ${noLockGapMs} ms without lock, ${updateGapMs} ms during ${holdMs} ms update hold`);
    assert.ok(noLockGapMs < 1_500, `uncontended launch exceeded the 1,500 ms timer-gap budget (${noLockGapMs} ms)`);
    assert.ok(updateGapMs < 1_500, `Manager stopped serving for ${updateGapMs} ms during update`);
  } finally { await nc.close(); }
}

async function proveDuringHold(
  nc: Awaited<ReturnType<typeof connect>>, route: { mode: "inst"; instanceId: string; epoch: number },
  caller: { owner: string; actor: string; uid: string }, launch: () => Promise<void>,
): Promise<void> {
  const holder = holdUpdate();
  const exited = once(holder, "exit");
  const originalError = console.error;
  let waiting = false;
  console.error = (...args) => {
    if (args[0] === "waiting for a Cotal update to finish") waiting = true;
    originalError(...args);
  };
  try {
    await until(() => existsSync(holdStarted), "the updater did not acquire the installation lock");
    const lock = inspectLock(lockPath);
    assert.ok(lock.state === "active" && lock.owner.pid === holder.pid);
    assert.equal(readUpdateRecovery()?.phase, "replacing");
    await Promise.all([launch(), (async () => {
      await until(() => waiting, "the spawn did not reach the installation wait");
      const start = performance.now();
      const reply = await epCall(nc, space, route, {
        endpoint: "manager", command: "ps", contract: MANAGER_CONTRACTS.ps, caller,
      }, { deadlineMs: 2_000 });
      const latency = Math.round(performance.now() - start);
      console.log(`spawn-during-update: ps replied in ${latency} ms while spawn waited`);
      assert.ok(reply.reply.ok, JSON.stringify(reply.reply));
      const stillHeld = inspectLock(lockPath);
      assert.ok(stillHeld.state === "active" && stillHeld.owner.pid === holder.pid, "ps must answer before the updater releases the lock");
      assert.equal(existsSync(seatMarker("probe")), false);
    })()]);
    assert.deepEqual(await exited, [0, null]);
    await until(() => existsSync(seatMarker("probe")), "the probe seat did not launch after the update");
  } finally {
    console.error = originalError;
    await killAndAwaitExit(holder);
  }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 100, delayMs: 50 });
  recordMesh({ space, server: servers, root, mode: "open", ts: new Date().toISOString() });
  await manager.start();
  await proveManagerResponds();
  emitSentinel({ passed: 1, failed: 0 });
} finally {
  try { await manager.stop({ withAgents: true }); }
  finally { await releaseBroker(); }
}
