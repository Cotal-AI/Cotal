import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
type Parameters = { space: string; servers: string; root: string; exchangeUrl: string; origin: string; token: string; otherOwner: string; intents: Record<string, string>; refuseRebind?: string; badClaim?: string; observeOnly?: string; slowScan?: boolean };
type ProviderProcess = { pid: number; birth: string; uid?: string; key?: string };

function observe(child: ProviderProcess): string | undefined {
  const stat = processStatFields(child.pid);
  return stat && stat[0] !== "Z" && stat[19] === child.birth ? stat[0] : undefined;
}

function provider({ root, refuseRebind, slowScan }: Parameters): RuntimeProvider {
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
      if (handoff.actor !== "restart_ordinary") observeCreate(root, handoff.actor, digest(child));
      return handle(handoff.actor, child);
    },
    async rebindDelegated(request) {
      const child = read(request.target.actor);
      const retained = hostRow(root, request.target.actor);
      assert.equal(retained.claim?.id, request.claimId);
      assert.equal(retained.intentId, request.intentId);
      if (request.target.actor === names[1] && slowScan) {
        while (!existsSync(join(root, "permit-pending"))) await delay(25);
      }
      if (request.target.actor === refuseRebind && !existsSync(join(root, "permit-rebind"))) {
        if (!existsSync(join(root, "runtime-delayed"))) {
          writeFileSync(join(root, "runtime-delayed"), "yes\n");
          await delay(12_000);
        }
        if (!existsSync(join(root, "permit-runtime"))) throw new Error("fixture runtime rebind failed");
        return { state: "held", reason: "identity-unverified" };
      }
      if (!observe(child)) return { state: "held", reason: "identity-changed" };
      if (child.key !== request.runtimeKey || child.uid !== request.target.lifecycleUid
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
    return name ? this["startState"].delegatedRecoveryHolds?.get(name)?.detail : undefined;
  }
  probeRecovery(owner: string, name: string) {
    const membership = this.lifecycleMembershipRefusal(`${owner}.${name}`);
    return { membership, goalReady: this["goalWriterComponent"].goalReconcileDone, runReady: this.runHosting?.["reconciled"] === true, delegatedReady: this["startState"].delegatedRecoveryReady };
  }
}

async function managerProcess(input: Parameters, startAgents: boolean) {
  recordMesh({ space: input.space, server: input.servers, root: input.root, mode: "user", ts: new Date().toISOString(),
    userAuth: { provider: "cotal", idp: { url: `${input.origin}/api/auth`, issuer: input.origin, audience: input.origin }, endpoints: { url: input.exchangeUrl } } });
  const connector: Connector = { kind: "connector", name: runtime, requires: ["node"], readinessTimeoutMs: 500,
    buildLaunch: () => { throw new Error("delegated launch must not build a local spec"); } };
  registry.register(connector, provider(input));
  const { manager, owner, state } = await nativeRemoteManager({ ...input, runtime, execution: "runtime", ManagerClass: ObservedManager,
    configureRemote(remote, { registrationProof }) {
      composeRestartHost(input.root, input.space, input.intents, remote, registrationProof, input);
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
  const ordinary = input.refuseRebind ? await manager.startAgent({ name: "restart_ordinary", owner, events: false }) : undefined;
  const refused = input.refuseRebind ? await manager.startAgent({ name: input.refuseRebind, owner, events: false }) : undefined;
  const blockedName = input.refuseRebind ?? input.observeOnly;
  const launch = (name: string, owning = owner) => manager.startAgent({ name, owner: owning, events: false,
    delegatedIntent: { intentId: input.intents[name]!, owner: owning, parent: `${owning}.cli` } });
  const report = (prepared?: ProbeReply, newIntent?: ProbeReply) => process.send!({ instance: state.instanceId, rows: observed.observeManagedRows(), inventory: observed.hostedAgents(), hold: observed.observeHold(blockedName), refused, ordinary, newIntent, prepared, probe: blockedName ? observed.probeRecovery(owner, blockedName) : undefined, preparedProbe: observed.probeRecovery(owner, "restart_prepared").membership });
  report(undefined, input.refuseRebind || input.observeOnly === names[0] ? await launch("restart_other_intent", input.otherOwner) : undefined);
  process.on("message", message => {
    if (message === "prepare") void launch("restart_prepared").then(result => report(result));
    else report();
  });
}

type ProbeReply = { ok: boolean; code?: string; error?: string };
type Snapshot = { instance: string; rows: ReturnType<ObservedManager["observeManagedRows"]>; inventory: ReturnType<ObservedManager["hostedAgents"]>; hold?: string; refused?: ProbeReply; ordinary?: ProbeReply; newIntent?: ProbeReply; prepared?: ProbeReply; preparedProbe?: string; probe?: ReturnType<ObservedManager["probeRecovery"]> };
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

async function waitForSnapshot(child: ChildProcess, expected: string, predicate: (snapshot: Snapshot) => boolean) {
  // One probe can span the capped 30 s retry delay plus the fixture's bounded provider call.
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const next = snapshot(child);
    child.send("snapshot");
    const current = await next;
    if (predicate(current)) return current;
    await delay(100);
  }
  assert.fail(`the running Manager did not reach ${expected}`);
}

export async function delegatedRestartSmoke(base: Omit<Parameters, "intents">, passed: (name: string) => void) {
  const input = { ...base, intents: Object.fromEntries([...names, "restart_other_intent", "restart_prepared"].map(name => [name, mintLifecycleUid()])) };
  assert.equal(process.platform, "linux", "fixture observes Linux process identity and pause state");
  mkdirSync(join(input.root, ".cotal", "agents"), { recursive: true });
  const children: ChildProcess[] = [];
  const managers: ChildProcess[] = [];
  const failures: string[] = [];
  const check = (name: string, ok: boolean) => { if (ok) passed(name); else failures.push(name); };
  try {
    for (const name of [...names, "restart_ordinary", "restart_prepared"]) {
      writeFileSync(join(input.root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nagent: ${runtime}\n---\n`);
      if (name === "restart_prepared") continue;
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
    const second = launchManager({ ...input, slowScan: true, observeOnly: names[1] }, false);
    managers.push(second.child);
    const initial = await second.ready;
    assert(initial.probe?.goalReady && initial.probe.runReady && !initial.probe.delegatedReady);
    const pending = await waitForSnapshot(second.child, "pending verification after the slow scan", snap => snap.hold === "verification is pending");
    console.log("recovery while verification is pending:", pending.probe?.membership);
    check("pending verification is not reported as a recovery failure", /is verifying/.test(pending.probe?.membership ?? ""));
    writeFileSync(join(input.root, "permit-pending"), "yes\n");
    const after = await waitForSnapshot(second.child, "open admission after the slow scan", snap => snap.probe?.delegatedReady === true);
    passed("a timed-out host scan does not block unrelated startup and its successor scan recovers");
    assert.equal(after.instance, before.instance, "the same logical Manager instance restarted");
    console.log("delegated after SIGTERM and restart:", JSON.stringify(after.rows), "provider states:", records.map(observe).join(","));
    const expected = before.rows.map(row => ({ ...row, startedAt: Date.parse(hostRow(input.root, row.name).startedAt!) }));
    assert.deepEqual(after.rows.sort((a, b) => a.name.localeCompare(b.name)), expected.sort((a, b) => a.name.localeCompare(b.name)), "the new Manager takes back both original lifecycles with the provider's original birth times");
    assert.deepEqual(after.inventory.map(row => row.lifecycleUid).sort(), expected.map(row => row.lifecycleUid).sort());
    assert(after.inventory.every(row => !Object.hasOwn(row, "cwd")), "the public inventory records no invented local directory");
    assert.equal(observe(records[1]!), "T", "recovery never resumes the paused child");
    await killAndAwaitExit(second.child, "SIGKILL");
    assert.equal(second.child.signalCode, "SIGKILL");
    const third = launchManager({ ...input, refuseRebind: names[1], badClaim: names[1] }, false);
    managers.push(third.child);
    const held = await third.ready;
    console.log("held recovery ordinary launch and caller probe:", JSON.stringify({ ordinary: held.ordinary, probe: held.probe, rows: held.rows.map(row => row.name) }));
    assert(held.rows.some(row => row.name === "restart_ordinary") && held.probe?.goalReady && held.probe.runReady, "a held child must not close ordinary work");
    assert.match(held.ordinary?.error ?? "", /launch status uncertain/);
    assert.deepEqual(held.rows.filter(row => row.delegated), expected.filter(row => row.name === names[0]));
    assert.equal(held.newIntent?.code, "unavailable");
    assert.match(held.newIntent?.error ?? "", /delegated launch admission is held/i);
    passed("a held lifecycle leaves ordinary launches, goal reconciliation and run hosting open");
    assert.match(held.hold ?? "", /invalid delegated recovery claim reply.*serveEpoch/);
    assert.match(held.probe?.membership ?? "", /could not recover.*invalid delegated recovery claim reply/);
    assert.equal(held.refused?.ok, false);
    assert.equal(held.refused?.code, "unavailable");
    assert.match(held.refused?.error ?? "", /could not recover/);
    assert.equal(observe(records[1]!), "T", "unverified recovery must not retire or wake the paused child");
    writeFileSync(join(input.root, "permit-claim"), "yes\n");
    const timeout = await waitForSnapshot(third.child, "a settled runtime timeout", snap => /timed out|provider-unknown/.test(snap.hold ?? ""));
    const timeoutRow = hostRow(input.root, names[1]);
    const timeoutReason = timeoutRow.lastHeld;
    console.log("slow runtime recovery:", timeout.probe?.membership, "host reason:", timeoutReason);
    check("a runtime timeout reports the timeout locally and unverified identity to the host", /runtime rebind timed out/.test(timeout.probe?.membership ?? "") && timeoutReason === "identity-unverified");
    const thrown = await waitForSnapshot(third.child, "a settled runtime failure", snap => /runtime rebind failed|provider-unknown/.test(snap.hold ?? "")
      && hostRow(input.root, names[1]).recoveryRevision >= timeoutRow.recoveryRevision + 2);
    console.log("failed runtime recovery:", thrown.probe?.membership, "host reason:", hostRow(input.root, names[1]).lastHeld);
    check("a thrown rebind reports the failure locally and unverified identity to the host", /runtime rebind failed/.test(thrown.probe?.membership ?? "") && hostRow(input.root, names[1]).lastHeld === "identity-unverified");
    writeFileSync(join(input.root, "permit-runtime"), "yes\n");
    const retriedHold = await waitForSnapshot(third.child, "the provider's identity refusal", snap => snap.hold === "identity-unverified");
    assert.match(retriedHold.probe?.membership ?? "", /could not recover.*identity-unverified/);
    writeFileSync(join(input.root, "permit-rebind"), "yes\n");
    const recovered = await waitForSnapshot(third.child, "open admission after proof returns", snap => snap.probe?.delegatedReady === true);
    assert.deepEqual(recovered.rows.filter(row => row.delegated).sort((a, b) => a.name.localeCompare(b.name)), expected);
    assert.equal(recovered.hold, undefined);
    assert.equal(observe(records[1]!), "T", "automatic recovery after SIGKILL leaves the same child paused");
    console.log("delegated after automatic recovery from SIGKILL:", JSON.stringify(recovered.rows.filter(row => row.delegated)), "provider states:", records.map(observe).join(","));
    passed("SIGTERM and SIGKILL preserve original delegated lifecycles and paused state");
    passed("a held caller sees the parser or identity refusal and automatic retry rebinds it");

    const preparedReply = snapshot(third.child);
    third.child.send("prepare");
    assert.equal((await preparedReply).prepared?.ok, false);
    const prepared = hostRow(input.root, "restart_prepared");
    assert.equal(prepared.phase, "prepared");
    assert.equal(prepared.executionIdentityDigest, null);

    await killAndAwaitExit(children[0]!, "SIGKILL");
    await killAndAwaitExit(third.child, "SIGTERM");
    const fourth = launchManager({ ...input, observeOnly: names[0] }, false);
    managers.push(fourth.child);
    const exited = await fourth.ready;
    assert.deepEqual(exited.rows, expected.filter(row => row.name === names[1]));
    assert.match(exited.hold ?? "", /identity-changed/);
    assert(exited.probe?.goalReady && exited.probe.runReady && !exited.probe.delegatedReady);
    assert.equal(observe(records[0]!), undefined, "the exited provider process was not replaced");
    assert.equal(exited.newIntent?.code, "unavailable");
    assert.notEqual(input.otherOwner, hostRow(input.root, names[0]).target.owner);
    assert(!existsSync(join(input.root, "restart_other_intent.host.json")));
    console.log("delegated after provider exit:", JSON.stringify({ rows: exited.rows, probe: exited.probe, hold: exited.hold, otherOwner: input.otherOwner, newIntent: exited.newIntent, prepared: exited.preparedProbe }));
    passed("an exited child stays held without a replacement or closing unrelated work");
    check("an exited lifecycle directs its owner to retirement, not a recovery retry", /retirement intent/.test(exited.probe?.membership ?? ""));
    check("a prepared record with no execution directs the owner to the host", /descriptor-incomplete.*host/.test(exited.preparedProbe ?? ""));
    check("the cross-owner delegated refusal states what clears the host fence", /every owner.*host.*(?:retire|compensat)/.test(exited.newIntent?.error ?? ""));
    assert.deepEqual(failures, [], "recovery diagnostics that did not pass");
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
