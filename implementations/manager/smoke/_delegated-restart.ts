import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { managedRuntimeKey, mintLifecycleUid, registry, type AgentHandle, type Connector, type RuntimeProvider } from "@cotal-ai/core";
import { processStatFields } from "@cotal-ai/seat";
import { killAndAwaitExit, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { recordMesh } from "@cotal-ai/workspace";
import { runAgentBearerEntry } from "../../auth/src/agent-bearer.js";
import "../../auth/dist/index.js";
import { Manager } from "../dist/index.js";
import { nativeRemoteManager } from "./_native-remote-manager.js";
import { composeRestartHost, hashExecution, hostRow, observeCreate } from "./_delegated-restart-host.js";

const runtime = "restart-delegated-fixture";
const names = ["restart_running", "restart_paused"] as const;
type Parameters = { space: string; servers: string; root: string; exchangeUrl: string; origin: string; token: string; intents: Record<string, string>; refuseRebind?: string };
type ProviderProcess = { pid: number; birth: string; uid?: string; key?: string };

function observe(child: ProviderProcess): string | undefined {
  const stat = processStatFields(child.pid);
  return stat && stat[0] !== "Z" && stat[19] === child.birth ? stat[0] : undefined;
}

function provider(root: string, refuseRebind?: string): RuntimeProvider {
  const path = (name: string) => join(root, `${name}.provider.json`);
  const read = (name: string): ProviderProcess => JSON.parse(readFileSync(path(name), "utf8"));
  const digest = (child: ProviderProcess) => hashExecution(child.pid, child.birth);
  const handle = (name: string, child: ProviderProcess): AgentHandle & { reference?: never; release?: never } => ({
    name, kind: runtime, status: () => observe(child) ? "running" : "exited",
    stop: () => { if (observe(child)) process.kill(child.pid, "SIGKILL"); },
    interrupt: () => { throw new Error("fixture has no terminal"); },
    attach: () => { throw new Error("fixture has no terminal"); },
  });
  return { kind: "runtime", name: runtime, available: () => true, create: () => ({
    kind: runtime, streamsTerminal: false,
    spawn: () => { throw new Error("not a local runtime"); },
    spawnDelegated: (_launch, handoff) => {
      const child = read(handoff.actor);
      assert(!child.uid && observe(child), "first launch must bind a live fixture process once");
      child.uid = handoff.lifecycleUid;
      child.key = managedRuntimeKey(handoff);
      writeFileSync(path(handoff.actor), JSON.stringify(child), { mode: 0o600 });
      observeCreate(root, handoff.actor, digest(child));
      return handle(handoff.actor, child);
    },
    async rebindDelegated(request) {
      const child = read(request.target.actor);
      const retained = hostRow(root, request.target.actor);
      assert.equal(retained.claim?.id, request.claimId);
      assert.equal(retained.intentId, request.intentId);
      if (request.target.actor === refuseRebind) return { state: "held", reason: "identity-unverified" };
      if (!observe(child) || child.key !== request.runtimeKey || child.uid !== request.target.lifecycleUid
          || digest(child) !== request.expectedExecutionIdentityDigest) return { state: "held", reason: "identity-unverified" };
      return { state: "bound", handle: handle(request.target.actor, child), executionIdentityDigest: digest(child) };
    },
  }) };
}

class ObservedManager extends Manager {
  observeManagedRows() {
    return [...this.agents.values()].map(({ name, lifecycleUid, handedOff, delegated, startedAt }) => ({ name, lifecycleUid, handedOff, delegated, startedAt }));
  }
  observeHold(name?: string) {
    return name ? this.retirement.held(name)?.lastError : undefined;
  }
}

async function managerProcess(input: Parameters, startAgents: boolean) {
  recordMesh({ space: input.space, server: input.servers, root: input.root, mode: "user", ts: new Date().toISOString(),
    userAuth: { provider: "cotal", idp: { url: `${input.origin}/api/auth`, issuer: input.origin, audience: input.origin }, endpoints: { url: input.exchangeUrl } } });
  const connector: Connector = { kind: "connector", name: runtime, requires: ["node"], readinessTimeoutMs: 500,
    buildLaunch: () => { throw new Error("delegated launch must not build a local spec"); } };
  registry.register(connector, provider(input.root, input.refuseRebind));
  const { manager, owner, state } = await nativeRemoteManager({ ...input, runtime, execution: "runtime", ManagerClass: ObservedManager,
    configureRemote(remote, { registrationProof }) {
      composeRestartHost(input.root, input.space, input.intents, remote, registrationProof);
    }, call: async (request) => {
    const response = await fetch(`${input.exchangeUrl}/manager-service-authority`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ idpToken: input.token, request }) });
    const body = await response.json() as { error?: string };
    if (!response.ok) throw new Error(`authority refused ${request.kind}: ${body.error}`);
    return body;
  } });
  process.once("SIGTERM", () => { void manager.stop({ withAgents: false }).then(() => process.exit(0), error => { console.error(error); process.exit(1); }); });
  if (startAgents) for (const name of names) {
    const result = await manager.startAgent({ name, owner, events: false, delegatedIntent: { intentId: input.intents[name]!, owner, parent: `${owner}.cli` } });
    // These provider-owned processes have no connector presence. The start still retains them.
    assert(!result.ok && /launch status uncertain/.test(result.error ?? ""), JSON.stringify(result));
  }
  const observed = manager as ObservedManager;
  const refused = input.refuseRebind ? await manager.startAgent({ name: input.refuseRebind, owner, events: false }) : undefined;
  const report = () => process.send!({ instance: state.instanceId, rows: observed.observeManagedRows(), inventory: observed.hostedAgents(), hold: observed.observeHold(input.refuseRebind), refused });
  report();
  process.on("message", report);
}

type Snapshot = { instance: string; rows: ReturnType<ObservedManager["observeManagedRows"]>; inventory: ReturnType<ObservedManager["hostedAgents"]>; hold?: string; refused?: { ok: boolean; code?: string } };
function launchManager(input: Parameters, startAgents: boolean) {
  const child = spawn(process.execPath, [...process.execArgv, import.meta.filename, "manager", startAgents ? "start" : "resume"], {
    env: { ...process.env, COTAL_HOME: join(input.root, "home"), DELEGATED_RESTART_FIXTURE: JSON.stringify(input) },
    stdio: ["ignore", "inherit", "inherit", "ipc"],
  });
  teardownOnSignal(child);
  return { child, ready: snapshot(child) };
}

function snapshot(child: ChildProcess): Promise<Snapshot> {
  return new Promise((resolve, reject) => {
    const fail = (code: number | null, signal: string | null) => { cleanup(); reject(new Error(`manager exited before the fixture read: ${code ?? signal}`)); };
    const receive = (message: unknown) => { cleanup(); resolve(message as Snapshot); };
    const cleanup = () => { clearTimeout(timer); child.off("exit", fail); child.off("message", receive); };
    const timer = setTimeout(() => { cleanup(); reject(new Error("timed out waiting for the Manager fixture")); }, 45_000);
    child.once("exit", fail);
    child.once("message", receive);
  });
}

export async function delegatedRestartSmoke(base: Omit<Parameters, "intents">) {
  const input = { ...base, intents: Object.fromEntries(names.map(name => [name, mintLifecycleUid()])) };
  assert.equal(process.platform, "linux", "fixture observes Linux process identity and pause state");
  mkdirSync(join(input.root, ".cotal", "agents"), { recursive: true });
  const children: ChildProcess[] = [];
  const managers: ChildProcess[] = [];
  try {
    for (const name of names) {
      writeFileSync(join(input.root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nagent: ${runtime}\n---\n`);
      const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      teardownOnSignal(child);
      children.push(child);
      const birth = processStatFields(child.pid!)?.[19];
      assert(birth);
      writeFileSync(join(input.root, `${name}.provider.json`), JSON.stringify({ pid: child.pid, birth }), { mode: 0o600 });
    }
    const first = launchManager(input, true);
    managers.push(first.child);
    const before = await first.ready;
    assert.deepEqual(before.rows.map(row => row.name).sort(), [...names].sort());
    const records = names.map(name => JSON.parse(readFileSync(join(input.root, `${name}.provider.json`), "utf8")) as ProviderProcess);
    for (const [i, name] of names.entries()) assert.equal(before.rows.find(row => row.name === name)?.lifecycleUid, records[i]!.uid);
    children[1]!.kill("SIGSTOP");
    for (let i = 0; i < 100 && observe(records[1]!) !== "T"; i++) await delay(10);
    assert.equal(observe(records[1]!), "T", "provider paused the original child");
    console.log("delegated before SIGTERM:", JSON.stringify(before.rows));
    await killAndAwaitExit(first.child, "SIGTERM");
    assert.equal(first.child.exitCode, 0, "sparing Manager stop completed");
    assert(observe(records[0]!), "the running child survived the old Manager");
    assert.equal(observe(records[1]!), "T", "the paused child survived the old Manager and stayed paused");
    const second = launchManager(input, false);
    managers.push(second.child);
    let after = await second.ready;
    for (let i = 0; i < 20 && after.rows.length !== before.rows.length; i++) {
      await delay(100);
      const next = snapshot(second.child);
      second.child.send("snapshot");
      after = await next;
    }
    assert.equal(after.instance, before.instance, "the same logical Manager instance restarted");
    console.log("delegated after SIGTERM and restart:", JSON.stringify(after.rows), "provider states:", records.map(observe).join(","));
    const expected = before.rows.map(row => ({ ...row, startedAt: Date.parse(hostRow(input.root, row.name).startedAt!) }));
    assert.deepEqual(after.rows.sort((a, b) => a.name.localeCompare(b.name)), expected.sort((a, b) => a.name.localeCompare(b.name)), "the new Manager takes back both original lifecycles with the provider's original birth times");
    assert.deepEqual(after.inventory.map(row => row.lifecycleUid).sort(), expected.map(row => row.lifecycleUid).sort());
    assert(after.inventory.every(row => !Object.hasOwn(row, "cwd")), "the public inventory records no invented local directory");
    assert.equal(observe(records[1]!), "T", "recovery never resumes the paused child");
    await killAndAwaitExit(second.child, "SIGTERM");
    assert.equal(second.child.exitCode, 0);
    const third = launchManager({ ...input, refuseRebind: names[1] }, false);
    managers.push(third.child);
    const held = await third.ready;
    assert.deepEqual(held.rows, expected.filter(row => row.name === names[0]));
    assert.match(held.hold ?? "", /identity-unverified/);
    assert.equal(held.refused?.ok, false);
    assert.equal(held.refused?.code, "unavailable");
    assert.equal(observe(records[1]!), "T", "unverified recovery must not retire or wake the paused child");
  } finally {
    await Promise.all(managers.map(child => killAndAwaitExit(child)));
    await Promise.all(children.map(child => killAndAwaitExit(child, "SIGKILL")));
  }
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] === "agent-bearer") {
    assert(await runAgentBearerEntry(process.argv.slice(3)));
  } else {
    assert.equal(process.argv[2], "manager");
    await managerProcess(JSON.parse(process.env.DELEGATED_RESTART_FIXTURE!), process.argv[3] === "start");
  }
}
