import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mock } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { opencodeConnector } from "@cotal-ai/connector-opencode";
import { createSpaceAuth, discardLaunchArtifacts, EpEnvelopeError, mintCreds, mintLifecycleUid, newIdentity, registry, setupSpaceStreams, type Connector, type LaunchSpec, type Runtime, type RuntimeProvider } from "@cotal-ai/core";
import { controlEndpoint } from "@cotal-ai/connector-core";
import { GRACE_MS, identityVerdict, probeWorkScopes, processStatFields, readRecord, recordPath as custodyRecordPath } from "@cotal-ai/seat";
import { authDir, bootIdentity, defaultStartToken, isBootIdentity, probeLiveness, processGroupMembers, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { Manager } from "../src/manager.js";
import { CustodialPtyRuntime, observedCustodyExit } from "../src/runtime/custodial-pty.js";
import { preValidateWakeAuthority } from "../src/sleep-relaunch.js";
import { ChangedRetainedAuthority } from "../src/preserved-resume.js";
import { checkSeatRecordLaunch, readReleasedSeatReference, readSeatRecord, removeReleasedSeatReference, seatRecordPath, type AsleepSeatRecord, type SeatRecord, writeAsleepSeatRecord, writeReleasedSeatReference, writeSeatRecord } from "../src/resume.js";
import { spawnHeadless } from "../src/runtime/headless.js";
import type { AsleepSeatEntry } from "../src/sleep.js";
import { createRuntime } from "../src/runtime/index.js";
import { LegacyPtyRuntime } from "../src/runtime/pty.js";
import { processHost } from "../src/runtime/stopped-processes.js";
import { beforeWorkScopeLaunch, PtyWorkScopes, type ScopedLaunchSpec } from "../src/runtime/work-scope.js";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

// A run may start inside a managed agent, whose connection must not reach the fixtures.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const connector = "crash-fixture";
// Some service managers start a job without this. The user's own systemd answers all the same, and two cells need its address.
if (process.platform === "linux") process.env.XDG_RUNTIME_DIR ??= `/run/user/${process.getuid!()}`;
const unscopedRuntime = "unscoped-fixture";
const recordingRuntime = "recording-fixture";
const failedStarts = new Set<string>();
const startRecords = new Map<string, boolean>();
const launches: { name: string; reopen?: string; continue?: string; notice?: string; permission?: unknown; permissionMode?: unknown; renderedPermission?: string; cwd?: string }[] = [];
const controlDirs: string[] = [];
const failedReopens = new Set<string>();
const refusedReopens = new Set<string>();
const escapedHelperUnit = `scope-smoke-${randomUUID()}.service`;
const helperProgram = `
  if (process.argv[1]) {
    const { spawnSync } = require("node:child_process");
    const moved = spawnSync("busctl", ["--user", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1",
      "org.freedesktop.systemd1.Manager", "AttachProcessesToUnit", "ssau", process.argv[1], "", "1", String(process.pid)],
      { encoding: "utf8", env: { PATH: process.env.PATH, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? "/run/user/" + process.getuid() } });
    if (moved.status !== 0) { console.error("helper not moved: " + (moved.error?.message ?? moved.stderr).trim()); process.exit(1); }
  }
  if (process.argv[2]) {
    const { spawn } = require("node:child_process");
    const { existsSync, watchFile, writeFileSync } = require("node:fs");
    watchFile(process.argv[2] + ".go", { interval: 25 }, () => {
      if (!existsSync(process.argv[2] + ".go")) return;
      const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: "ignore" });
      child.once("spawn", () => writeFileSync(process.argv[2], String(child.pid)));
    });
  }
  process.on("SIGHUP", () => {});
  process.on("SIGTERM", () => {});
  process.send("ready");
  process.disconnect();
  setInterval(() => {}, 1000);
`;
const child = `
import { readFileSync, writeFileSync } from "node:fs";
const o = JSON.parse(process.env.FIXTURE_LAUNCH);
const { CotalEndpoint } = await import(o.core);
const { startControlServer } = await import(o.connectorCore);
if (o.helper) {
  const { spawn } = await import("node:child_process");
  const helper = spawn(process.execPath, ["-e", ${JSON.stringify(helperProgram)}, "--", o.escaped ?? "", ...(o.handover ? [o.helper + ".next"] : [])], {
    detached: o.detached, stdio: o.detached ? ["ignore", "ignore", "inherit", "ipc"] : ["ignore", "inherit", "inherit", "ipc"],
  });
  await new Promise((resolve, reject) => {
    helper.once("message", resolve);
    helper.once("error", reject);
    // The helper said why. A thrown error would bury that under its stack, and a failed start reports the last line only.
    helper.once("exit", () => process.exit(1));
  });
  helper.unref();
  writeFileSync(o.helper, String(helper.pid));
}
writeFileSync(o.state + ".pid", String(process.pid));
writeFileSync(o.state, JSON.stringify({ version: 1, sessionId: o.session, status: "running" }));
const control = startControlServer({}, o.control, async () => ({}), {
  onSession: () => o.badSession ?? o.session,
  onQuiesce: () => ({ ok: false, reason: "busy" }),
  onUnquiesce: () => ({ ok: true }),
});
if (o.name === "native-terminal") {
  if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("terminal fixture did not receive a terminal");
  process.stdin.setRawMode(true);
  process.stdin.on("data", () => console.log("native-input:" + process.stdout.columns + "x" + process.stdout.rows));
}
// The terminal closes with the program that held it. This agent outlives that, so its run has something left to end.
if (o.name.startsWith("native-crash") && process.platform === "darwin") process.on("SIGHUP", () => {});
const ep = new CotalEndpoint({space: o.space, servers: o.servers, creds: readFileSync(o.creds, "utf8"),
  lifecycleUid: o.lifecycleUid, acceptedToken: o.acceptedToken, channels: [], consume: false,
  card: {id: o.id, name: o.name, kind: "agent", meta: {"ai.cotal.manager.instance": process.env.COTAL_MANAGER_INSTANCE}}});
ep.on("error", () => {});
process.on("SIGTERM", () => {
  writeFileSync(o.state, JSON.stringify({ version: 1, sessionId: o.session, status: "quit" }));
  control.close();
  void ep.stop().finally(() => process.exit(0));
});
await ep.start();
`;

const fixture: Connector = {
  kind: "connector", name: connector, supportsSleep: true, supportsSessionContinuation: true, supportsSessionReopen: true,
  buildLaunch(opts) {
    if (opts.validateOnly) return { command: process.execPath, args: [] };
    assert.ok(opts.workspaceRoot && opts.lifecycleUid);
    if (opts.reopenSession && refusedReopens.delete(opts.name)) throw new Error("fixture interrupted before the new run");
    const control = controlEndpoint(opts.space, opts.name, controlDirs);
    const state = join(opts.workspaceRoot, `${opts.lifecycleUid}.json`);
    const saved = `${state}.saved`;
    const session = opts.reopenSession ?? opts.continueSession ?? randomUUID();
    if (opts.reopenSession) {
      let existing: string | undefined;
      try { existing = readFileSync(saved, "utf8"); } catch { /* Named refusal below. */ }
      if (existing !== session) throw new Error(`conversation ${session} is missing`);
    } else writeFileSync(saved, session);
    const notice = opts.configPath ? readFileSync(opts.configPath, "utf8") : undefined;
    launches.push({ name: opts.name, reopen: opts.reopenSession, continue: opts.continueSession, notice,
      permission: opts.launchOptions?.permission, permissionMode: opts.launchOptions?.["permission-mode"] });
    const headless = opts.name.startsWith("headless-");
    const detached = opts.name.startsWith("scoped-");
    return { command: process.execPath, args: ["--input-type=module", "-e", child], control, sessionStatePath: state,
      ...(headless ? { headless: true } : {}),
      env: { ...process.env, COTAL_LIFECYCLE_UID: opts.lifecycleUid, FIXTURE_LAUNCH: JSON.stringify({
        core: import.meta.resolve("@cotal-ai/core"), connectorCore: import.meta.resolve("@cotal-ai/connector-core"),
        space: opts.space, servers: opts.servers, creds: opts.creds, lifecycleUid: opts.lifecycleUid,
        acceptedToken: opts.acceptedToken, id: opts.id, name: opts.name, control, state, session,
        ...((headless || opts.name === "group-check") && !opts.reopenSession ? { helper: `${state}.helper`, handover: opts.name.startsWith("headless-handover-") } : {}),
        ...(detached && !opts.reopenSession ? { detached, helper: `${state}.helper`,
          ...(opts.name === "scoped-escaped" ? { escaped: escapedHelperUnit } : {}),
        } : {}),
        ...(opts.reopenSession && failedReopens.delete(opts.name) ? { badSession: randomUUID() } : {}),
      }) } };
  },
};
registry.register(fixture);
registry.unregister("connector", "opencode");
// Render the real OpenCode config, then run only the fixture's session process.
const openCodeFixture: Connector = { ...fixture, name: "opencode", buildLaunch(opts) {
  const fixtureSpec = fixture.buildLaunch(opts);
  if (opts.validateOnly || opts.name !== "boot-inline-permission") return fixtureSpec;
  const nativeSpec = opencodeConnector.buildLaunch(opts);
  try {
    const config = JSON.parse(nativeSpec.env!.OPENCODE_CONFIG_CONTENT!) as { agent: { cotal: { permission: unknown } } };
    Object.assign(launches.at(-1)!, { renderedPermission: JSON.stringify(config.agent.cotal.permission), cwd: opts.cwd });
  } finally { discardLaunchArtifacts(nativeSpec.artifacts); }
  return fixtureSpec;
} };
registry.register(openCodeFixture);
/** Claude Code as the Manager knows it: its launch names the session before the program starts. */
const claudeFixture: Connector = { ...fixture, name: "claude", buildLaunch(opts) {
  const spec = fixture.buildLaunch(opts) as LaunchSpec;
  if (!opts.validateOnly) {
    const { session } = JSON.parse(spec.env!.FIXTURE_LAUNCH!) as { session: string };
    writeFileSync(spec.sessionStatePath!, JSON.stringify({ version: 1, sessionId: session, status: "running", permissionMode: opts.launchOptions?.["permission-mode"] }));
  }
  return spec;
} };
const noReopen: Connector = { ...fixture, name: "no-reopen-fixture", supportsSessionReopen: false };
registry.register(noReopen);
const noScope: RuntimeProvider = { kind: "runtime", name: unscopedRuntime, available: () => true, create: () => {
  const env = { DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(process.env.COTAL_SEAT_ROOT!, "missing-bus")}` };
  const pty = new LegacyPtyRuntime(env, new PtyWorkScopes(env, process.env.COTAL_SEAT_ROOT!, "linux"));
  return {
    kind: unscopedRuntime, streamsTerminal: true, sleepPolicy: "stop",
    workScope: { available: false, reason: "the fixture has no systemd user manager" },
    spawn(name, spec, cwd) { return Object.assign(pty.spawn(name, spec, cwd), { kind: unscopedRuntime }); },
  };
} };
registry.register(noScope);
let recordedRuns = 0;
/** Records each start as a contained run does, on a computer without containers too. */
const recording: RuntimeProvider = { kind: "runtime", name: recordingRuntime, available: () => true, create: () => {
  const env = { DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(process.env.COTAL_SEAT_ROOT!, "missing-bus")}` };
  const pty = new LegacyPtyRuntime(env, new PtyWorkScopes(env, process.env.COTAL_SEAT_ROOT!, "linux"));
  return {
    kind: recordingRuntime, streamsTerminal: true, sleepPolicy: "stop",
    reapWork: async () => {},
    spawn(name, spec: LaunchSpec, cwd) {
      const id = `work-${String(++recordedRuns).padStart(32, "0")}`;
      const record = (pid?: number) => (spec as ScopedLaunchSpec)[beforeWorkScopeLaunch]?.({ kind: recordingRuntime, id }, pid);
      record();
      startRecords.set(name, existsSync(recordPath(name)));
      if (failedStarts.delete(name)) throw new Error("the fixture could not start the process");
      const handle = pty.spawn(name, spec, cwd);
      record(handle.pid);
      return Object.assign(handle, { kind: recordingRuntime });
    },
  };
} };
registry.register(recording);
let recordPath = (_name: string): string => { throw new Error("the fixture has no space yet"); };

class TestManager extends Manager {
  row(name: string) { return this.list().find((row) => row.name === name); }
  agentRunning(name: string) { return this.agents.get(name)?.handle.status() === "running"; }
  despawn(name: string, graceful = true) { return this["opStop"]({ name, graceful }, "owner", true); }
  forget(name: string) { this.agents.delete(name); }
  agent(name: string) { const agent = this.agents.get(name); assert.ok(agent); return agent; }
  fixtureTerminal(name: string) { return this.agents.get(name)?.handle.attach(); }
  watchAsAdopted(name: string, record: NonNullable<ReturnType<typeof readSeatRecord>>) {
    const agent = this.agents.get(name);
    assert.ok(agent);
    // Adoption binds a different handle. The watch for the old handle must not handle this exit.
    agent.handle = { ...agent.handle };
    this["sleepComponent"].watchAdoptedExit(agent, record);
    return agent;
  }
}

const useRuntime = (manager: TestManager, runtime: Runtime): void => { (manager as unknown as { runtime: Runtime }).runtime = runtime; };

async function until<T>(read: () => T | undefined): Promise<T> {
  for (const end = Date.now() + 15_000; Date.now() < end; await delay(50)) {
    const result = read();
    if (result !== undefined) return result;
  }
  throw new Error("expected state did not appear");
}

/** The agent's own process. The row can name the program that starts it in its container instead. */
const agentPid = (statePath: string): number => Number(readFileSync(`${statePath}.pid`, "utf8"));

async function start(manager: TestManager, root: string, name: string, agent = connector, runtime = "pty", channels = "") {
  writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\n${channels}---\nWork.\n`);
  const result = await manager.startAgent({ name, agent, runtime, events: false });
  assert.ok(result.ok, JSON.stringify(result));
  const row = manager.row(name);
  assert.ok(row?.pid);
  const statePath = join(root, `${row.lifecycleUid}.json`);
  const state = JSON.parse(readFileSync(statePath, "utf8")) as { sessionId: string };
  return { pid: row.pid, agentPid: agentPid(statePath), uid: row.lifecycleUid, session: state.sessionId, statePath };
}

async function checkGroup(manager: TestManager, root: string): Promise<void> {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  const name = "group-check";
  const running = await start(manager, root, name, connector, unscopedRuntime);
  const file = `${running.statePath}.helper`;
  assert.ok(existsSync(file));
  const helper = Number(readFileSync(file, "utf8"));
  assert.ok(Number.isInteger(helper) && helper > 1);
  const pinned = defaultStartToken(helper);
  assert.ok(pinned);
  try {
    process.kill(running.pid, "SIGKILL");
    await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
    assert.ok(processGroupMembers(running.pid, true).includes(helper), "the helper remains in the crashed process group");
    const launchCount = launches.length;
    const refused = await manager.wake(name);
    assert.equal(refused.code, "failed-precondition", JSON.stringify(refused));
    assert.match(refused.error ?? "", /group-check.*no work record/);
    assert.match(refused.error ?? "", /process group .* is still running/);
    assert.match(refused.error ?? "", new RegExp(`\\b${helper}\\b`));
    assert.equal(launches.length, launchCount);
  } finally {
    if (defaultStartToken(helper) === pinned && probeLiveness(helper) === "alive") process.kill(helper, "SIGKILL");
  }
  await until(() => processGroupMembers(running.pid, true).length === 0 ? true : undefined);
  assert.equal((await manager.despawn(name)).ok, true);
}

async function checkHeadlessStops(manager: TestManager, root: string): Promise<void> {
  if (process.platform !== "linux") return;
  for (const [name, crashed, graceful] of [
    ["headless-graceful", false, true],
    ["headless-crashed-graceful", true, true],
    ["headless-crashed-forced", true, false],
  ] as const) {
    const running = await start(manager, root, name, connector, unscopedRuntime);
    const helper = Number(readFileSync(`${running.statePath}.helper`, "utf8"));
    const pinned = defaultStartToken(helper);
    assert.ok(pinned && processGroupMembers(running.pid, true).includes(helper));
    try {
      if (crashed) {
        process.kill(running.pid, "SIGKILL");
        await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
        const launchCount = launches.length;
        const refused = await manager.wake(name);
        assert.equal(refused.code, "failed-precondition", JSON.stringify(refused));
        assert.match(refused.error ?? "", /headless-crashed.*process group .* is still running/);
        assert.ok(!refused.error?.includes(running.session));
        assert.equal(launches.length, launchCount);
        assert.ok(processGroupMembers(running.pid, true).includes(helper), "crash retention does not signal the helper");
      }
      const startStop = performance.now();
      const stopped = await manager.despawn(name, graceful);
      assert.ok(stopped.ok, JSON.stringify(stopped));
      await until(() => processGroupMembers(running.pid, true).length === 0 ? true : undefined);
      if (graceful) assert.ok(performance.now() - startStop >= GRACE_MS, "Stop waited for SIGKILL escalation");
    } finally {
      if (defaultStartToken(helper) === pinned && probeLiveness(helper) === "alive") process.kill(helper, "SIGKILL");
    }
  }
}

async function checkHeadlessHandover(manager: TestManager, root: string, tracked: boolean): Promise<void> {
  const name = tracked ? "headless-handover-tracked" : "headless-handover-unverified";
  const running = await start(manager, root, name, connector, unscopedRuntime);
  const helper = Number(readFileSync(`${running.statePath}.helper`, "utf8"));
  const token = defaultStartToken(helper);
  assert.ok(token);
  const nextPath = `${running.statePath}.helper.next`;
  let next: { pid: number; token: string } | undefined;
  try {
    process.kill(running.pid, "SIGKILL");
    await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
    const entry = manager["sleepComponent"].asleepEntry(name);
    assert.ok(entry?.stopTrackingGroup);
    if (!tracked) entry.stopTrackingGroup(); // Model a missed handover by the observer.
    writeFileSync(`${nextPath}.go`, "");
    const pid = await until(() => {
      try { return Number(readFileSync(nextPath, "utf8")) || undefined; }
      catch { return undefined; }
    });
    const nextToken = defaultStartToken(pid);
    assert.ok(nextToken);
    next = { pid, token: nextToken };
    if (tracked) await delay(2_250); // Let the kept-group observer record both members before the handover.
    process.kill(helper, "SIGKILL");
    await until(() => processGroupMembers(running.pid, true).includes(helper) ? undefined : true);
    assert.ok(processGroupMembers(running.pid, true).includes(pid));
    const stopped = await manager.despawn(name, false);
    if (tracked) {
      assert.ok(stopped.ok, JSON.stringify(stopped));
      assert.ok(!processGroupMembers(running.pid, true).includes(pid));
    } else {
      assert.equal(stopped.code, "OPERATION_UNKNOWN", JSON.stringify(stopped));
      assert.match(stopped.error ?? "", new RegExp(`${name}.*is stopped.*could not be confirmed.*\\b${pid}\\b \\(node[^)]*\\)`));
      assert.ok(processGroupMembers(running.pid, true).includes(pid), "the unverified group was not signalled");
      assert.equal(entry.record.stopped?.reason, "requested");
      assert.equal(entry.record.priorProcesses?.unconfirmed, true);
      assert.equal(manager.row(name)?.status, "asleep");
      const refused = await manager.wake(name);
      assert.equal(refused.code, "failed-precondition", JSON.stringify(refused));
      assert.match(refused.error ?? "", /process group .* is still running/);
      assert.ok((await manager.despawn(name)).ok, "Remove can retire the stopped row");
      assert.ok(processGroupMembers(running.pid, true).includes(pid), "Remove did not signal the unverified group");
    }
  } finally {
    if (next && defaultStartToken(next.pid) === next.token && probeLiveness(next.pid) === "alive") process.kill(next.pid, "SIGKILL");
    if (defaultStartToken(helper) === token && probeLiveness(helper) === "alive") process.kill(helper, "SIGKILL");
  }
}

type RestartManager = (whileAway?: () => Promise<unknown>, runtime?: Runtime) => Promise<TestManager>;

async function observeBoot<T>(startManager: () => Promise<T>): Promise<{ result: T; logs: string[] }> {
  const logs: string[] = [];
  const original = console.error;
  const log = mock.method(console, "error", (...args: unknown[]) => {
    logs.push(args.join(" "));
    original(...args);
  });
  try { return { result: await startManager(), logs }; }
  finally { log.mock.restore(); }
}

/** A start leaves a record only for a run that can be started again, and none for a run that never began. */
async function checkStartRecords(manager: TestManager, root: string, space: string): Promise<void> {
  const name = "failed-start";
  failedStarts.add(name);
  writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\n---\nWork.\n`);
  const failed = await manager.startAgent({ name, agent: connector, runtime: recordingRuntime, events: false });
  assert.match(failed.error ?? "", /could not start the process/, JSON.stringify(failed));
  assert.equal(startRecords.get(name), true, "the start was recorded before the process");
  assert.equal(readSeatRecord(root, space, name), undefined, "a failed start keeps no record");
  // The failed start's own retirement frees the name a moment later.
  let retried = await manager.startAgent({ name, agent: connector, runtime: recordingRuntime, events: false });
  for (const end = Date.now() + 15_000; !retried.ok && /terminalizing|retir/.test(retried.error ?? "") && Date.now() < end;) {
    await delay(100);
    retried = await manager.startAgent({ name, agent: connector, runtime: recordingRuntime, events: false });
  }
  assert.ok(retried.ok, JSON.stringify(retried));
  const live = readSeatRecord(root, space, name);
  assert.ok(live?.version === "cotal-seat-record/v2" && live.state === "live" && live.agent.identity.lifecycleUid === manager.row(name)?.lifecycleUid && live.launchProcess);
  assert.ok((await manager.despawn(name)).ok);

  await start(manager, root, "plain-start", "no-reopen-fixture", recordingRuntime);
  assert.equal(startRecords.get("plain-start"), false, "an agent that cannot be started again gets no record");
  assert.equal(readSeatRecord(root, space, "plain-start"), undefined);
  assert.ok((await manager.despawn("plain-start")).ok);

  // The record holds channel names of up to 512 characters. A longer one must still start.
  await start(manager, root, "long-channel", connector, recordingRuntime, `subscribe: [${"c".repeat(600)}]\n`);
  assert.equal(startRecords.get("long-channel"), false);
  assert.equal(readSeatRecord(root, space, "long-channel"), undefined);
  assert.ok((await manager.despawn("long-channel")).ok);
}

/** After a computer restart, a run that nothing can start again must not keep its name. */
async function checkBootRecordsThatCannotStart(manager: TestManager, root: string, space: string, servers: string): Promise<void> {
  if (process.platform === "win32") return;
  await start(manager, root, "record-template", connector, recordingRuntime);
  const template = readSeatRecord(root, space, "record-template");
  assert.ok(template?.version === "cotal-seat-record/v2" && template.agent.identity.mode === "static");
  assert.ok((await manager.despawn("record-template")).ok);
  const successor = new TestManager({ space, servers, runtime: "pty", workspaceRoot: root });
  const instanceId = mintLifecycleUid();
  Object.assign(successor["startState"], { userMode: true, managerInstanceId: instanceId, auth: manager["startState"].auth });
  // The template's credential files went with it; keep the real launch-option check.
  successor["inventoryReferenceError"] = (agent) => successor["preservationComponent"].inventoryRelaunchError(agent);
  const running = { version: 1, sessionId: "saved", status: "running" }, asked: string[] = [];
  const cells: { name: string; state?: object; harness: string; authority?: Error; unresolvedLaunchOptionKeys?: string[]; kept: boolean }[] = [
    { name: "boot-quit", state: { version: 1, sessionId: "saved", status: "quit" }, harness: connector, kept: false },
    { name: "boot-no-state", state: undefined, harness: connector, kept: false },
    { name: "boot-harness-away", state: running, harness: "missing-fixture", kept: true },
    { name: "boot-revoked", state: running, harness: connector, authority: new EpEnvelopeError("expired", "the retained agent grant was revoked", undefined, "not-executed"), kept: false },
    { name: "boot-signed-out", state: running, harness: connector, authority: new EpEnvelopeError("unauthenticated", "the sign-in ended", undefined, "not-executed"), kept: true },
    { name: "boot-permission-map", state: running, harness: connector, unresolvedLaunchOptionKeys: ["permission"], kept: false },
    { name: "boot-other-rights", state: running, harness: connector, kept: true },
    // The adoption of a released seat ends its process and its lifecycle, and it finds both through these records.
    { name: "boot-released", state: { version: 1, sessionId: "saved", status: "quit" }, harness: connector, kept: true },
  ];
  // The answer of the authority service arrives as the cause of an error that names the agent.
  successor["validateRetainedAuthority"] = async (agent) => {
    asked.push(agent.name);
    if (agent.name === "boot-other-rights") return { access: { allowSubscribe: ["general"], allowPublish: [], capabilities: ["artifacts"], subscribe: [] } };
    const cause = cells.find((cell) => cell.name === agent.name)?.authority;
    assert.ok(cause, `${agent.name} was not expected to reach the authority check`);
    throw new Error(`${agent.name}: ${cause.message}`, { cause });
  };
  const credential = template.agent.identity.credential;
  for (const { name, state, harness, unresolvedLaunchOptionKeys } of cells) {
    const lifecycleUid = mintLifecycleUid();
    const sessionStatePath = join(root, `${lifecycleUid}.json`);
    if (state) writeFileSync(sessionStatePath, JSON.stringify(state));
    writeSeatRecord(root, {
      version: "cotal-seat-record/v1", instanceId, crashes: [], launchBoot: differentBoot(bootIdentity()!), launchHost: processHost(),
      agent: { ...template.agent, name, launch: { ...template.agent.launch, connector: harness, sessionId: "saved", sessionStatePath, unresolvedLaunchOptionKeys },
        identity: { mode: "user", owner: "u_fixture", actor: "fixture", lifecycleUid, actorToken: credential, sentinelCredential: credential,
          health: { kind: "file", path: credential.path } } },
    });
    assert.throws(() => checkSeatRecordLaunch(root, space, name), /different live lifecycle/);
    if (name === "boot-released") writeReleasedSeatReference(root, space, name, { version: "cotal-released-seat/v1", lifecycleUid, kind: "pty", id: "0".repeat(32) });
  }
  const launchCount = launches.length;
  const { logs } = await observeBoot(() => successor["sleepComponent"].recoverBootSleepers());
  for (const [name, reason] of [["boot-revoked", "the retained agent grant was revoked"], ["boot-signed-out", "the sign-in ended"]] as const) {
    const reports = logs.filter((line) => line.startsWith(`! ${name}:`) && line.includes(reason));
    assert.equal(reports.length, 1, `${name}: expected one boot report for denied authority`);
    assert.equal(successor.agentRunning(name), false, `${name}: denied authority started an agent`);
  }
  assert.equal(logs.filter((line) => line === "! boot-permission-map: not kept after host restart: imperative launch options have no non-secret durable source (permission)").length,
    1, "boot-permission-map: expected one report for the unreplayable permission map");
  assert.equal(launches.length, launchCount, "a boot refusal launched a connector");
  const released = readSeatRecord(root, space, "boot-released");
  assert.ok(released);
  assert.equal(await successor["sleepComponent"].recoverStoppedLaunch(released), false);
  assert.equal(readReleasedSeatReference(root, space, "boot-released")?.lifecycleUid, released.agent.identity.lifecycleUid);
  removeReleasedSeatReference(root, space, "boot-released", released.agent.identity.lifecycleUid);
  assert.deepEqual(asked.sort(), ["boot-other-rights", "boot-revoked", "boot-signed-out"]);
  assert.deepEqual(readSeatRecord(root, space, "boot-other-rights")?.agent.launch.capabilities, ["artifacts"]);
  // No authority answered when these runs ended, so their records name no deadline. The Manager's own limit still holds.
  successor["validateRetainedAuthority"] = async () => ({ rootExpiresAt: Date.now() + 400 * 86_400_000 }) as never;
  const limit = 3_600_000;
  const limited = { ...successor["config"], sleepMaxDurationMs: limit };
  for (const [age, wakes] of [[limit + 1_000, false], [limit - 60_000, true]] as const) {
    const at = Date.now() - age;
    const answer = await preValidateWakeAuthority(successor, limited, successor["startState"], "boot-late", {
      version: "cotal-seat-record/v2", state: "asleep", instanceId, crashes: [], stopped: { at, reason: "exited" },
      agent: { ...template.agent, name: "boot-late", identity: { mode: "user", owner: "u_fixture", actor: "fixture", lifecycleUid: mintLifecycleUid(),
        actorToken: credential, sentinelCredential: credential, health: { kind: "file", path: credential.path } } },
      sleep: { at, sessionId: "saved", reopen: true, keepers: [] },
    });
    assert.equal(answer.ok, wakes, JSON.stringify(answer));
    if (!answer.ok) assert.match(answer.reply.error ?? "", /boot-late stopped longer ago than this Manager keeps an agent/);
  }
  for (const { name, kept } of cells) {
    assert.equal(readSeatRecord(root, space, name) !== undefined, kept, name);
    if (!kept) checkSeatRecordLaunch(root, space, name);
    else {
      // Every start asks this first, whoever the caller is.
      const asleep = name === "boot-other-rights" || name === "boot-signed-out";
      assert.throws(() => checkSeatRecordLaunch(root, space, name), asleep ? /asleep seat/ : /different live lifecycle/, name);
      rmSync(seatRecordPath(root, space, name));
    }
  }
}

/** A new lifecycle takes a name whose ended record is still there. */
async function checkNameAfterEndedRecord(manager: TestManager, root: string, space: string): Promise<void> {
  await start(manager, root, "ended-template", connector, recordingRuntime);
  const template = readSeatRecord(root, space, "ended-template");
  assert.ok(template?.version === "cotal-seat-record/v2" && template.agent.identity.mode === "static");
  assert.ok((await manager.despawn("ended-template")).ok);
  const name = "ended-before";
  const { state: _state, launchBoot: _boot, launchHost: _host, launchProcess: _process, launchWorkReference: _work, ...record } = template;
  const live = (lifecycleUid: string) => ({ ...record, version: "cotal-seat-record/v1" as const, lastStoppedAt: undefined,
    agent: { ...template.agent, name, identity: { ...template.agent.identity, lifecycleUid } } }) as Parameters<typeof writeSeatRecord>[1];
  writeSeatRecord(root, { ...live(mintLifecycleUid()), lastStoppedAt: Date.now() });
  const path = seatRecordPath(root, space, name);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")) as object, state: "ended" }));
  const next = mintLifecycleUid();
  writeSeatRecord(root, live(next));
  const written = readSeatRecord(root, space, name);
  assert.equal(written?.agent.identity.lifecycleUid, next);
  assert.equal(written?.lastStoppedAt, undefined, "an earlier lifecycle's stop is not the new one's");
  rmSync(path);
}

/** Why this computer's systemd user manager can't move a process of a contained run into another unit, which the escaped cell needs. */
function moveRefusal(): string | undefined {
  const unit = `${escapedHelperUnit.replace(/\.service$/, "")}-probe.service`;
  const mover = `require("node:child_process").execFileSync("busctl", ["--user", "call", "org.freedesktop.systemd1", "/org/freedesktop/systemd1",
    "org.freedesktop.systemd1.Manager", "AttachProcessesToUnit", "ssau", ${JSON.stringify(unit)}, "", "1", String(process.pid)], { stdio: "pipe" });`;
  execFileSync("systemd-run", ["--user", "--quiet", "--collect", `--unit=${unit}`, "--property=Delegate=yes", "--", "/bin/sleep", "infinity"]);
  try { execFileSync("systemd-run", ["--user", "--scope", "--quiet", "--collect", "--", process.execPath, "-e", mover], { stdio: "pipe" }); return undefined; }
  catch (error) { return /Call failed: .*/.exec(String((error as { stderr?: Buffer }).stderr))?.[0] ?? "the call failed"; }
  finally { execFileSync("systemctl", ["--user", "stop", unit], { stdio: "ignore" }); }
}

async function checkScopedCrash(manager: TestManager, root: string, space: string, name: string, restart: RestartManager): Promise<void> {
  let stopOutsideService: (() => void) | undefined;
  let stopHelper: (() => void) | undefined;
  try {
    if (name === "scoped-escaped") {
      const refusal = moveRefusal();
      if (refusal !== undefined) {
        if (process.env.REQUIRE_WORK_SCOPE === "1") throw new Error(refusal);
        console.log(`SKIP ${name}: this systemd user manager moves no process between units: ${refusal}`);
        return;
      }
      execFileSync("systemd-run", ["--user", "--quiet", "--collect", `--unit=${escapedHelperUnit}`,
        "--property=Delegate=yes", "--", "/bin/sleep", "infinity"]);
      stopOutsideService = () => { execFileSync("systemctl", ["--user", "stop", escapedHelperUnit], { stdio: "ignore" }); };
    }
    const first = await start(manager, root, name);
    const helper = Number(readFileSync(`${first.statePath}.helper`, "utf8"));
    assert.ok(helper > 1);
    const token = defaultStartToken(helper);
    assert.ok(token);
    const helperRunning = () => defaultStartToken(helper) === token && !["Z", "X"].includes(processStatFields(helper)?.[0] ?? "X");
    stopHelper = () => { if (helperRunning()) process.kill(helper, "SIGKILL"); };
    const live = readSeatRecord(root, space, name);
    assert.ok(live?.launchWorkReference);
    const scope = readFileSync(`/proc/${helper}/cgroup`, "utf8");
    assert.ok(scope.includes(name === "scoped-escaped" ? escapedHelperUnit : `cotal-${live.launchWorkReference.id}.scope`));
    process.kill(first.pid, "SIGKILL");
    await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
    assert.ok(helperRunning(), "crash retention must not close the work scope");
    if (name === "scoped-restart") manager = await restart();
    const record = readSeatRecord(root, space, name);
    assert.ok(record?.version === "cotal-seat-record/v2" && record.priorProcesses?.workReference);
    assert.deepEqual(record.priorProcesses.workReference, live.launchWorkReference);
    assert.ok(helperRunning());
    if (name === "scoped-failed") {
      await checkFailedScopedWake(manager, root, space, name);
      assert.equal(helperRunning(), false, "the first explicit wake closed the original scope");
    }
    if (name === "scoped-restart") {
      refusedReopens.add(name);
      const count = launches.length;
      const refused = await manager.wake(name);
      assert.equal(refused.outcome, "not-executed", JSON.stringify(refused));
      assert.match(refused.error ?? "", /fixture interrupted before the new run/);
      assert.equal(helperRunning(), false, "closure completed before the new launch was prepared");
      manager = await restart();
      assert.equal(manager.row(name)?.status, "asleep");
      assert.equal(launches.length, count);
      assert.deepEqual(readRecoveryRecord(root, space, name).priorProcesses?.workReference, record.priorProcesses.workReference);
      await checkRecordFromEarlierVersion(manager, root, name);
      await checkScopedJournalRefusal(manager, root, space, name, first.statePath);
      manager = await checkInterruptedWorkPreparation(manager, root, space, name, restart);
    }
    const woke = await manager.wake(name);
    assert.ok(woke.ok, JSON.stringify(woke));
    assert.equal((woke.data as { sessionId: string }).sessionId, first.session);
    assert.equal(manager.row(name)?.lifecycleUid, first.uid);
    assert.equal(launches.at(-1)?.reopen, first.session);
    assert.equal(launches.at(-1)?.continue, undefined);
    assert.match(launches.at(-1)?.notice ?? "", /Work the earlier run handed off can still be running/);
    assert.equal(helperRunning(), name === "scoped-escaped");
    assert.ok((await manager.despawn(name)).ok);
  } finally {
    try { stopHelper?.(); }
    finally { stopOutsideService?.(); }
  }
}

async function checkInterruptedWorkPreparation(manager: TestManager, root: string, space: string, name: string, restart: RestartManager): Promise<TestManager> {
  const runtime = manager["runtimeFor"]("pty");
  assert.ok(runtime instanceof LegacyPtyRuntime);
  const spawn = runtime.spawn;
  let gate: ReturnType<PtyWorkScopes["prepare"]>;
  runtime.spawn = (target, spec, cwd) => {
    assert.equal(target, name);
    gate = runtime.workScopes.prepare(spec, cwd);
    assert.ok(gate);
    throw new Error("fixture interrupted after preparing the run");
  };
  try {
    const reply = await manager.wake(name);
    assert.equal(reply.code, "OPERATION_UNKNOWN", JSON.stringify(reply));
    assert.ok(gate);
    const record = readSeatRecord(root, space, name);
    assert.equal(record?.state, "waking");
    assert.deepEqual(record?.wakeProcess?.workReference, gate.reference);
    assert.equal(record?.wakeProcess?.pid, undefined);
    assert.ok(!existsSync(recordFileForRun(root, gate.reference.id)));
  } finally { runtime.spawn = spawn; }
  const successor = await restart();
  assert.equal(successor.row(name)?.status, "waking");
  assert.ok(gate);
  assert.deepEqual(readRecoveryRecord(root, space, name).wakeProcess?.workReference, gate.reference);
  return successor;
}

function readRecoveryRecord(root: string, space: string, name: string) {
  const record = readSeatRecord(root, space, name);
  assert.ok(record?.version === "cotal-seat-record/v2");
  return record;
}

function recordFileForRun(root: string, id: string): string {
  return join(root, "seats", "work-closure", id, "record.json");
}

async function checkRecordFromEarlierVersion(manager: TestManager, root: string, name: string): Promise<void> {
  const entry = manager["sleepComponent"].asleepEntry(name);
  assert.ok(entry?.record.priorProcesses?.workReference);
  const saved = entry.record;
  const older = { ...saved, priorProcesses: {} };
  writeAsleepSeatRecord(root, older);
  entry.record = older;
  try {
    const count = launches.length;
    const refused = await manager.wake(name);
    assert.equal(refused.code, "failed-precondition", JSON.stringify(refused));
    assert.match(refused.error ?? "", /former execution: no work record, and a later boot of the same computer could not be verified/);
    assert.equal(launches.length, count);
    assert.equal(manager.row(name)?.status, "asleep");
  } finally {
    writeAsleepSeatRecord(root, saved);
    entry.record = saved;
  }
}

async function checkScopedJournalRefusal(manager: TestManager, root: string, space: string, name: string, sessionPath: string): Promise<void> {
  const runtime = manager["runtimeFor"]("pty");
  const spawn = runtime.spawn;
  const path = seatRecordPath(root, space, name);
  const saved = `${path}.saved`;
  const marker = `${sessionPath}.started`;
  const prior = readRecoveryRecord(root, space, name).priorProcesses;
  assert.ok(prior?.workReference);
  runtime.spawn = (target, spec, cwd, reference) => {
    assert.equal(target, name);
    renameSync(path, saved);
    mkdirSync(path);
    try {
      return spawn.call(runtime, target, {
        ...spec, command: process.execPath,
        args: ["-e", "require('node:fs').writeFileSync(process.argv[1], 'started')", marker],
      }, cwd, reference);
    } finally {
      rmSync(path, { recursive: true });
      renameSync(saved, path);
    }
  };
  try {
    const refused = await manager.wake(name);
    assert.equal(refused.outcome, "not-executed", JSON.stringify(refused));
    assert.match(refused.error ?? "", /could not save the run's work record/);
    assert.equal(manager.row(name)?.status, "asleep");
    assert.deepEqual(readRecoveryRecord(root, space, name).priorProcesses, prior);
    assert.equal(existsSync(marker), false);
  } finally { runtime.spawn = spawn; }
}

async function checkFailedScopedWake(manager: TestManager, root: string, space: string, name: string): Promise<void> {
  failedReopens.add(name);
  const first = await manager.wake(name);
  assert.equal(first.ok, false, JSON.stringify(first));
  const failed = readSeatRecord(root, space, name);
  assert.ok(failed?.version === "cotal-seat-record/v2" && failed.priorProcesses?.workReference && failed.replacementProcesses?.length === 1);
  const replacement = failed.replacementProcesses[0]?.workReference;
  assert.ok(replacement && replacement.id !== failed.priorProcesses.workReference.id);
  const ref = recordFileForRun(root, replacement.id);
  renameSync(ref, `${ref}.held`);
  try {
    const count = launches.length;
    const refused = await manager.wake(name);
    assert.equal(refused.code, "failed-precondition", JSON.stringify(refused));
    assert.equal(refused.error, `${name}'s wake did not start: replacement 1: no readable launch record for what this run started. The earlier run was verified ended.`);
    assert.equal(launches.length, count);
    assert.equal(manager.row(name)?.status, "asleep");
    const retained = readRecoveryRecord(root, space, name);
    assert.deepEqual(retained.priorProcesses, failed.priorProcesses);
    assert.deepEqual(retained.replacementProcesses, failed.replacementProcesses);
  } finally { renameSync(`${ref}.held`, ref); }

  const entry = manager["sleepComponent"].asleepEntry(name);
  assert.ok(entry);
  const saved = entry.record;
  const reused = { ...saved, replacementProcesses: [{ ...failed.replacementProcesses[0], workReference: failed.priorProcesses.workReference }] };
  writeAsleepSeatRecord(root, reused);
  entry.record = reused;
  try {
    const count = launches.length;
    const refused = await manager.wake(name);
    assert.equal(refused.code, "failed-precondition", JSON.stringify(refused));
    assert.equal(refused.error, `${name}'s wake did not start: replacement 1: the work record was already used for an earlier run. The earlier run was verified ended.`);
    assert.equal(launches.length, count);
    assert.equal(manager.row(name)?.status, "asleep");
    assert.deepEqual(readRecoveryRecord(root, space, name).replacementProcesses, reused.replacementProcesses);
  } finally {
    writeAsleepSeatRecord(root, saved);
    entry.record = saved;
  }
}

async function checkScopedStop(manager: TestManager, root: string, remove: boolean): Promise<void> {
  const name = remove ? "scoped-remove" : "scoped-force";
  const first = await start(manager, root, name);
  const helper = Number(readFileSync(`${first.statePath}.helper`, "utf8"));
  const token = defaultStartToken(helper);
  assert.ok(token);
  const helperRunning = () => defaultStartToken(helper) === token && !["Z", "X"].includes(processStatFields(helper)?.[0] ?? "X");
  try {
    if (remove) {
      process.kill(first.pid, "SIGKILL");
      await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
      assert.ok(helperRunning());
      const removed = await manager.despawn(name);
      assert.ok(removed.ok, JSON.stringify(removed));
    } else {
      const stopped = await manager.sleep(name, undefined, { now: true });
      assert.ok(stopped.ok, JSON.stringify(stopped));
      assert.equal(manager.row(name)?.status, "asleep");
      assert.equal(helperRunning(), false);
      assert.ok((await manager.despawn(name)).ok);
    }
    assert.equal(helperRunning(), false);
  } finally { if (helperRunning()) process.kill(helper, "SIGKILL"); }
}

async function checkBootWake(manager: TestManager, root: string, space: string, restart: RestartManager): Promise<void> {
  const name = "boot-recovery";
  if (process.platform === "win32") {
    console.log("SKIP boot-recovery: this cell requires a recorded boot and machine identity on the test host");
    return;
  }
  const first = await start(manager, root, name);
  const live = readSeatRecord(root, space, name);
  assert.ok(live?.version === "cotal-seat-record/v2" && live.state === "live" && live.launchBoot && live.launchHost);
  manager.forget(name);
  process.kill(first.agentPid, "SIGKILL");
  await until(() => probeLiveness(first.pid) === "dead" && probeLiveness(first.agentPid) === "dead" ? true : undefined);
  writeSeatRecord(root, {
    version: "cotal-seat-record/v1", instanceId: live.instanceId, agent: live.agent,
    crashes: live.crashes, launchBoot: differentBoot(live.launchBoot), launchHost: live.launchHost,
  });
  const count = launches.length;
  manager = await restart();
  const after = readSeatRecord(root, space, name);
  assert.ok(after?.version === "cotal-seat-record/v2" && after.stopped?.reason === "host-restarted");
  assert.equal(after.stopped.signal, undefined);
  assert.equal(launches.length, count);
  const woke = await manager.wake(name);
  assert.ok(woke.ok, JSON.stringify(woke));
  assert.equal(manager.row(name)?.lifecycleUid, first.uid);
  assert.equal((woke.data as { sessionId: string }).sessionId, first.session);
}

async function checkInlinePermissionAfterHostRestart(manager: TestManager, root: string, space: string, restart: RestartManager): Promise<void> {
  const name = "boot-inline-permission";
  // OpenCode matches the last applicable rule. Use a wildcard followed by a narrower rule.
  const permission = { "*": "deny", bash: { "*": "deny", "git status*": "allow" } };
  const cwd = join(root, "inline-work");
  mkdirSync(cwd);
  const nativeConfig = join(cwd, "opencode.json");
  writeFileSync(nativeConfig, JSON.stringify({ permission: { read: "allow" } }));
  const started = await manager.startAgent({ name, agent: "opencode", runtime: "pty", cwd, events: false,
    persona: { prompt: "Work." }, launchOptions: { permission } });
  assert.ok(started.ok, JSON.stringify(started));
  const live = readSeatRecord(root, space, name);
  assert.ok(live?.state === "live" && live.launchBoot && live.launchHost && live.agent.launch.sessionId && live.agent.launch.sessionStatePath);
  const { agent, instanceId } = live;
  const sessionId = agent.launch.sessionId;
  assert.equal(agent.launch.source.kind, "inline");
  assert.equal(agent.launch.cwd, cwd);
  assert.deepEqual(agent.launch.unresolvedLaunchOptionKeys, ["permission"]);
  const first = launches.at(-1)!;
  assert.equal(first.renderedPermission, JSON.stringify(permission));
  const pid = manager.agent(name).handle.pid;
  assert.ok(pid);
  const child = agentPid(agent.launch.sessionStatePath!);
  manager.forget(name);
  process.kill(child, "SIGKILL");
  await until(() => probeLiveness(pid) === "dead" && probeLiveness(child) === "dead" ? true : undefined);
  writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, agent, crashes: live.crashes,
    launchBoot: differentBoot(live.launchBoot), launchHost: live.launchHost });
  const count = launches.length;
  const successor = await restart();
  await successor["staticLifecycle"].startupRecovery;
  assert.equal(launches.length, count, `${name}: host boot launched a connector without wake`);
  const stopped = readSeatRecord(root, space, name);
  assert.equal(stopped?.state, "asleep", `${name}: inline OpenCode permission map did not survive host restart as an asleep seat`);
  assert.equal(stopped?.agent.identity.lifecycleUid, agent.identity.lifecycleUid);
  assert.equal(stopped?.agent.launch.sessionId, sessionId);
  assert.ok(stopped?.version === "cotal-seat-record/v2" && stopped.state === "asleep" && stopped.sleep);
  await checkInlinePermissionWakeRefusals(successor, stopped.agent);
  const currentConfig = JSON.stringify({ permission: { read: "deny" } });
  writeFileSync(nativeConfig, currentConfig);
  const woke = await successor.wake(name);
  assert.ok(woke.ok, JSON.stringify(woke));
  assert.equal((woke.data as { sessionId: string }).sessionId, sessionId);
  const replacement = launches.at(-1);
  assert.equal(replacement?.reopen, sessionId);
  assert.equal(JSON.stringify(replacement?.permission), JSON.stringify(first.permission), `${name}: wake did not replay the exact permission map`);
  assert.equal(replacement?.renderedPermission, first.renderedPermission, "wake changed how the connector renders the map");
  assert.equal(replacement?.cwd, first.cwd, "wake changed where OpenCode reads the person's current settings");
  assert.equal(readFileSync(nativeConfig, "utf8"), currentConfig);
  assert.deepEqual(readSeatRecord(root, space, name)?.agent.launch.unresolvedLaunchOptionKeys, ["permission"]);
  assert.ok((await successor.despawn(name)).ok);
  const afterStop = await successor.wake(name);
  assert.equal(afterStop.ok, false, "an ended permission-map seat came back");
  assert.equal(launches.length, count + 1);
}

/** A start from a page sends Claude Code's permission mode as a launch option. That agent must be kept like any other, and
 *  start again in that mode: after a crash, after a crash under the Manager that took it over, and after a restart of its
 *  computer. The connector's part, which lowers the mode to the last one, is in claude-permission-kept.smoke.ts. */
async function checkClaudePermissionMode(manager: TestManager, root: string, space: string, restart: RestartManager): Promise<TestManager> {
  const own = manager["runtime"], instanceId = manager["managerInstanceId"];
  registry.register(claudeFixture);
  try {
    const begin = async (name: string, mode: string) => {
      const started = await manager.startAgent({ name, agent: "claude", runtime: "pty", events: false,
        persona: { prompt: "Work." }, launchOptions: { "permission-mode": mode } });
      assert.ok(started.ok, JSON.stringify(started));
      assert.equal(launches.at(-1)?.permissionMode, mode);
      const { lifecycleUid: uid, pid } = manager.row(name)!, statePath = join(root, `${uid}.json`);
      assert.ok(pid);
      return { statePath, uid, pid, session: (JSON.parse(readFileSync(statePath, "utf8")) as { sessionId: string }).sessionId };
    };
    const settled = (name: string) => until(() => {
      const row = manager.row(name);
      return row === undefined ? "gone" : row.status === "asleep" ? "asleep" : undefined;
    });
    /** The mode of its next launch, which must reopen the same conversation. */
    const wakesIn = async (name: string, session: string) => {
      const count = launches.length, woke = await manager.wake(name);
      assert.ok(woke.ok, JSON.stringify(woke));
      assert.equal(launches.length, count + 1);
      assert.equal(launches.at(-1)?.reopen, session);
      assert.ok((await manager.despawn(name)).ok);
      return launches.at(-1)?.permissionMode;
    };
    const crashed = await begin("mode-crashed", "auto");
    process.kill(agentPid(crashed.statePath), "SIGKILL");
    const afterCrash = await settled("mode-crashed");
    const stopped = await begin("mode-stopped", "acceptEdits");
    const stop = await manager.sleep("mode-stopped", undefined, { now: true });
    // Both are read before either is judged, so one run shows the two outcomes.
    assert.deepEqual({ afterCrash, stop: stop.ok ? "kept" : stop.error }, { afterCrash: "asleep", stop: "kept" },
      "a Claude Code agent started with a permission mode is not kept");
    assert.equal(readSeatRecord(root, space, "mode-crashed")?.state, "asleep");
    assert.equal(await wakesIn("mode-crashed", crashed.session), "auto", "after a crash it starts in another mode");
    assert.equal(await wakesIn("mode-stopped", stopped.session), "acceptEdits", "after a stop it starts in another mode");

    const rebooted = await begin("mode-rebooted", "auto");
    const live = readSeatRecord(root, space, "mode-rebooted");
    assert.ok(live?.state === "live" && live.launchBoot && live.launchHost);
    const child = agentPid(rebooted.statePath);
    manager.forget("mode-rebooted");
    process.kill(child, "SIGKILL");
    await until(() => probeLiveness(rebooted.pid) === "dead" && probeLiveness(child) === "dead" ? true : undefined);
    writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId: live.instanceId, agent: live.agent, crashes: live.crashes,
      launchBoot: differentBoot(live.launchBoot), launchHost: live.launchHost });
    manager = await restart();
    await manager["staticLifecycle"].startupRecovery;
    assert.equal(readSeatRecord(root, space, "mode-rebooted")?.state, "asleep", "it is not kept after a restart of its computer");
    assert.equal(await wakesIn("mode-rebooted", rebooted.session), "auto", "after a restart of its computer it starts in another mode");

    // The terminals of a hosted Manager outlive it, so the next Manager takes the running agent over.
    const hosted = createRuntime("pty", "mode-adopted", { space, managerInstanceId: instanceId });
    useRuntime(manager, hosted);
    const adopted = await begin("mode-adopted", "auto");
    manager = await restart(undefined, hosted);
    assert.equal(manager.row("mode-adopted")?.pid, adopted.pid, "the next Manager did not take the running agent over");
    process.kill(agentPid(adopted.statePath), "SIGKILL");
    assert.equal(await settled("mode-adopted"), "asleep", "the next Manager does not keep it after a crash");
    assert.equal(await wakesIn("mode-adopted", adopted.session), "auto", "under the next Manager it starts in another mode");
    return manager;
  } finally {
    for (const name of ["mode-crashed", "mode-stopped", "mode-rebooted", "mode-adopted"]) if (manager.row(name)) await manager.despawn(name);
    useRuntime(manager, own);
    registry.unregister("connector", "claude");
  }
}

async function checkInlinePermissionWakeRefusals(manager: TestManager, { name, launch }: AsleepSeatRecord["agent"]): Promise<void> {
  const count = launches.length;
  const snapshot = readFileSync(launch.source.configPath);
  try {
    const changed = snapshot.toString().replace("git status*", "git *");
    assert.notEqual(changed, snapshot.toString());
    writeFileSync(launch.source.configPath, changed);
    const refused = await manager.wake(name);
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /inline OpenCode snapshot changed since launch/);
  } finally { writeFileSync(launch.source.configPath, snapshot); }

  const entry = manager["sleepComponent"]["asleep"].get(name)!;
  const kept = entry.record;
  const withoutMap = snapshot.toString().replace(/^launchOptions:\n(?: +[^\n]*\n)+/m, "");
  assert.notEqual(withoutMap, snapshot.toString());
  try {
    writeFileSync(launch.source.configPath, withoutMap);
    entry.record = { ...kept, agent: { ...kept.agent, launch: { ...launch, source: { ...launch.source,
      configSha256: createHash("sha256").update(withoutMap).digest("hex"),
    } } } };
    const refused = await manager.wake(name);
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /original OpenCode permission map was not saved/);
  } finally {
    entry.record = kept;
    writeFileSync(launch.source.configPath, snapshot);
  }

  const reference = manager["inventoryReferenceError"];
  // An older Manager has no stopped-seat exception for the unresolved key on this unchanged record shape.
  manager["inventoryReferenceError"] = (agent) => reference.call(manager, agent);
  try {
    const refused = await manager.wake(name);
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /imperative launch options.*permission/);
  } finally { manager["inventoryReferenceError"] = reference; }

  const validate = manager["validateRetainedAuthority"];
  manager["validateRetainedAuthority"] = async () => { throw new EpEnvelopeError("expired", "the retained agent grant was revoked", undefined, "not-executed"); };
  try {
    const refused = await manager.wake(name);
    assert.equal(refused.ok, false);
    assert.match(refused.error ?? "", /retained agent grant was revoked/);
  } finally { manager["validateRetainedAuthority"] = validate; }
  assert.equal(launches.length, count, "a refused wake launched the seat");
}

/** Use real fixture PTYs, then remove both processes without a custody release or exit receipt. */
async function checkCustodiedHostRestart(manager: TestManager, root: string, space: string, restart: RestartManager): Promise<void> {
  const instanceId = manager["managerInstanceId"];
  const seatRoot = join(root, "seats");
  const ownerStopped = "boot-owner-stopped";
  await start(manager, root, ownerStopped);
  assert.ok((await manager.despawn(ownerStopped)).ok);

  useRuntime(manager, new CustodialPtyRuntime(seatRoot, { space, managerInstanceId: instanceId }));
  const seats: { name: string; first: Awaited<ReturnType<typeof start>>; live: SeatRecord; custody: ReturnType<typeof readRecord> }[] = [];
  for (const name of ["boot-host-lost-a", "boot-host-lost-b"]) {
    const first = await start(manager, root, name);
    const reference = manager.agent(name).handle.reference;
    const live = readSeatRecord(root, space, name);
    assert.ok(reference && live?.state === "live" && live.launchBoot && live.launchHost);
    const custody = readRecord(custodyRecordPath(seatRoot, reference.id));
    assert.equal(live.agent.launch.sessionId, first.session);
    seats.push({ name, first, live, custody });
  }
  const count = launches.length;
  for (const { name } of seats) manager.forget(name); // Model loss of the predecessor's in-memory seats.
  const { result: successor, logs } = await observeBoot(async () => {
    const next = await restart(async () => {
      await Promise.all(seats.map(({ custody }) => loseCustodiedProcesses(custody)));
      for (const { live, custody } of seats) {
        assert.equal(readReleasedSeatReference(root, space, live.agent.name), undefined, "host loss left no release marker");
        assert.equal(observedCustodyExit({ kind: "pty", id: custody.id }, { name: live.agent.name, space, instanceId }), undefined,
          "host loss left no observed exit receipt");
        writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, agent: live.agent,
          crashes: live.crashes, launchBoot: differentBoot(live.launchBoot!), launchHost: live.launchHost });
      }
    });
    await next["staticLifecycle"].startupRecovery;
    return next;
  });
  assert.equal(successor["managerInstanceId"], instanceId);
  assert.equal(successor.row(ownerStopped), undefined, "owner-stopped seat appeared after host restart");
  assert.ok(!launches.slice(count).some((launch) => launch.name === ownerStopped), "owner-stopped seat launched after host restart");
  for (const { name, first } of seats) assertHostRestartOutcome(root, space, name, first, logs);
}

async function loseCustodiedProcesses(custody: ReturnType<typeof readRecord>): Promise<void> {
  const { custodianPid, custodianStart, childPid, childStart } = custody;
  assert.ok(custodianStart && childStart);
  if (identityVerdict(custodianPid, custodianStart) === "live") process.kill(custodianPid, "SIGKILL");
  await until(() => fixtureProcessEnded(custodianPid, custodianStart) ? true : undefined);
  if (identityVerdict(childPid, childStart) === "live") process.kill(childPid, "SIGKILL");
  await until(() => fixtureProcessEnded(childPid, childStart) ? true : undefined);
}

function fixtureProcessEnded(pid: number, start: string): boolean {
  return identityVerdict(pid, start) === "gone" || ["Z", "X"].includes(processStatFields(pid)?.[0] ?? "");
}

function assertHostRestartOutcome(
  root: string, space: string, name: string, first: Awaited<ReturnType<typeof start>>, logs: string[],
): void {
  const record = readSeatRecord(root, space, name);
  assert.equal(record?.agent.identity.lifecycleUid, first.uid, `${name}: seat record missing or replaced after host restart`);
  assert.equal(record?.agent.launch.sessionId, first.session, `${name}: saved conversation ID missing or changed after host restart`);
  const reports = logs.filter((line) => line.startsWith(`! ${name}: host restart:`));
  assert.equal(reports.length, 1, `${name}: expected one host restart report`);
  assert.equal(reports[0], `! ${name}: host restart: kept asleep; use cotal wake ${name} to reopen it`);
}

function differentBoot(current: string): string {
  assert.ok(isBootIdentity(current));
  if (process.platform === "win32") return String(Math.max(0, Number(current) - 1));
  let earlier = randomUUID();
  while (earlier === current.toLowerCase()) earlier = randomUUID();
  return earlier;
}

async function checkDamagedBoot(manager: TestManager, root: string, name: string, replacement: boolean): Promise<void> {
  const entry = manager["sleepComponent"].asleepEntry(name);
  assert.ok(entry?.record.priorProcesses?.boot);
  const saved = entry.record;
  const prior = saved.priorProcesses!;
  const damaged = { ...prior, boot: `${prior.boot}x` };
  const record = replacement
    ? { ...saved, priorProcesses: { ...prior, boot: differentBoot(prior.boot!) }, replacementProcesses: [damaged] }
    : { ...saved, priorProcesses: damaged };
  writeAsleepSeatRecord(root, record);
  entry.record = record;
  try {
    const count = launches.length;
    const result = await manager.wake(name);
    assert.equal(result.code, "failed-precondition", JSON.stringify(result));
    assert.match(result.error ?? "", replacement ? /replacement 1.*later boot.*could not be verified/ : /former execution.*later boot.*could not be verified/);
    assert.equal(launches.length, count);
    assert.equal(manager.row(name)?.status, "asleep");
    assert.ok(readSeatRecord(root, saved.agent.space, name));
  } finally {
    writeAsleepSeatRecord(root, saved);
    entry.record = saved;
  }
}

async function checkRecoverable(manager: TestManager, root: string, space: string, restart: RestartManager): Promise<void> {
  const name = "recoverable";
  const first = await start(manager, root, name, connector, unscopedRuntime);
  process.kill(first.pid, "SIGKILL");
  await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
  const kept = readSeatRecord(root, space, name);
  assert.ok(kept?.version === "cotal-seat-record/v2" && kept.stopped);
  if (process.platform !== "win32") {
    assert.equal(kept.stopped.reason, "killed");
    assert.equal(kept.stopped.signal, 9);
  }
  assert.deepEqual((manager.row(name) as { stopped?: unknown }).stopped,
    process.platform === "win32" ? kept.stopped : { ...kept.stopped, signal: "SIGKILL" });
  const launchCount = launches.length;
  manager = await restart();
  const afterBoot = manager.row(name);
  assert.equal(afterBoot?.status, "asleep");
  assert.equal(afterBoot?.lifecycleUid, first.uid);
  assert.equal(launches.length, launchCount);
  const unsafe = await manager.wake(name);
  assert.equal(unsafe.code, "failed-precondition");
  assert.match(unsafe.error ?? "", /recoverable.*no work record.*no systemd user manager/);
  assert.equal(launches.length, launchCount);
  const original = manager["sleepComponent"].asleepEntry(name);
  if (process.platform === "win32" && (!original?.record.priorProcesses?.boot || !original.record.priorProcesses.host)) {
    console.log("SKIP exact wake after a recorded boot: Windows did not report boot and machine identities");
    assert.ok((await manager.despawn(name)).ok);
    return;
  }
  assert.ok(original?.record.priorProcesses?.boot && original.record.priorProcesses.host);
  const earlierBoot = differentBoot(original.record.priorProcesses.boot);
  await checkDamagedBoot(manager, root, name, false);
  await checkDamagedBoot(manager, root, name, true);
  const simulateEarlierBoot = () => {
    const entry = manager["sleepComponent"].asleepEntry(name);
    assert.ok(entry?.record.priorProcesses);
    entry.record = { ...entry.record, priorProcesses: { ...entry.record.priorProcesses, boot: earlierBoot } };
    writeAsleepSeatRecord(root, entry.record);
  };
  simulateEarlierBoot();
  const woke = await manager.wake(name);
  assert.ok(woke.ok, JSON.stringify(woke));
  assert.equal((woke.data as { sessionId: string }).sessionId, first.session);
  assert.equal(manager.row(name)?.lifecycleUid, first.uid);
  assert.equal(launches.at(-1)?.reopen, first.session);
  assert.equal(launches.at(-1)?.continue, undefined);
  assert.match(launches.at(-1)?.notice ?? "", /may have finished, failed, or still be running/);
  assert.match(launches.at(-1)?.notice ?? "", /Work the earlier run handed off can still be running/);
  assert.doesNotMatch(launches.at(-1)?.notice ?? "", /were asleep/);
  assert.equal((await manager.sleep(name)).ok, false);
  const forced = await manager.sleep(name, undefined, { now: true });
  assert.ok(forced.ok, JSON.stringify(forced));
  const requested = readSeatRecord(root, space, name);
  assert.ok(requested?.version === "cotal-seat-record/v2" && requested.stopped?.reason === "requested");
  simulateEarlierBoot();
  rmSync(`${first.statePath}.saved`);
  const missing = await manager.wake(name);
  assert.equal(missing.ok, false);
  assert.match(missing.error ?? "", /conversation .* is missing/);
  assert.ok(!missing.error?.includes(first.session));
  assert.equal(manager.row(name)?.status, "asleep");
  assert.equal((await manager.despawn(name)).ok, true);
  assert.equal(manager.row(name), undefined);
}

/** Rewrites a kept agent's record as one that an ordinary sleep wrote before its wake was interrupted. */
function interruptOrdinaryWake(root: string, entry: AsleepSeatEntry, wakeProcess: AsleepSeatRecord["wakeProcess"]): void {
  const { stopped: _stopped, priorProcesses: _prior, replacementProcesses: _replacements, ...record } = entry.record;
  entry.record = { ...record, state: "waking", sleep: { ...record.sleep, reopen: false }, wakeProcess };
  writeAsleepSeatRecord(root, entry.record);
}

/** Only the computer that recorded the process of an interrupted wake can prove that it is gone. */
async function checkInterruptedOrdinaryWake(manager: TestManager, root: string): Promise<void> {
  const name = "interrupted-ordinary-wake";
  const first = await start(manager, root, name);
  process.kill(first.agentPid, "SIGKILL");
  await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
  const sleep = manager["sleepComponent"];
  const entry = sleep.asleepEntry(name);
  assert.ok(entry);
  const boot = bootIdentity()!, earlier = differentBoot(boot), host = processHost();
  assert.ok(host);
  const starter = { pid: first.pid, start: "1" };
  const unproved = [{ ...starter, boot }, { ...starter, boot, host: "0".repeat(64) }, { ...starter, boot: earlier }, { ...starter, boot: earlier, host: "0".repeat(64) },
    ...(process.platform === "win32" ? [{ ...starter, boot: String(Number(boot) + 1), host }] : [])];
  for (const wakeProcess of unproved) {
    interruptOrdinaryWake(root, entry, wakeProcess);
    assert.equal(sleep["restoreInterruptedWake"](entry), false, JSON.stringify(wakeProcess));
    assert.equal(entry.record.state, "waking");
  }
  interruptOrdinaryWake(root, entry, { ...starter, boot: earlier, host });
  assert.equal(sleep["restoreInterruptedWake"](entry), true);
  assert.equal(entry.record.state, "asleep");
  // An agent that ended after its Manager released it is kept with the reference to its process.
  const { space } = manager["config"];
  writeReleasedSeatReference(root, space, name, { version: "cotal-released-seat/v1", lifecycleUid: first.uid, kind: "pty", id: "0".repeat(32) });
  assert.ok((await manager.despawn(name)).ok);
  assert.equal(readReleasedSeatReference(root, space, name), undefined, "its removal takes the reference too");
}

/** An agent can be kept before the Manager's endpoint is registered. Its presence follows the registration. */
async function checkKeptBeforeRegistration(manager: TestManager, root: string): Promise<void> {
  const name = "kept-before-registration";
  const first = await start(manager, root, name);
  const sleep = manager["sleepComponent"];
  sleep["keepersCanStart"] = false;
  try {
    process.kill(first.agentPid, "SIGKILL");
    await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
    await sleep["seatLocks"].get(name);
    assert.equal(sleep.asleepEntry(name)?.keeper, undefined, "no keeper asks for a credential yet");
    await sleep.recoverBootSleepers();
  } finally { sleep["keepersCanStart"] = true; }
  assert.ok(sleep.asleepEntry(name)?.keeper);
  await until(() => manager["ep"].getRoster().some((peer) => peer.lifecycleUid === first.uid && peer.status === "asleep") ? true : undefined);
  assert.ok((await manager.despawn(name)).ok);
}

/** A restart that failed after it could start a process is one more run that a later start must prove ended. */
async function checkFailedSupervisedRestart(manager: TestManager, root: string, space: string): Promise<void> {
  const name = "failed-restart";
  const first = await start(manager, root, name, connector, recordingRuntime);
  const live = readSeatRecord(root, space, name);
  assert.ok(live?.launchBoot && live.agent.identity.mode === "static");
  manager.forget(name);
  process.kill(first.pid, "SIGKILL");
  await until(() => probeLiveness(first.pid) === "dead" ? true : undefined);
  const launchWorkReference = { kind: recordingRuntime, id: `work-${"f".repeat(32)}` };
  const record = { ...live, supervise: { restarts: 3, windowMs: 60_000 }, launchBoot: differentBoot(live.launchBoot), launchWorkReference };
  const row = { alias: name, actor: live.agent.identity.id, lifecycleUid: first.uid, runtime: { kind: recordingRuntime, id: "seat" } };
  failedStarts.add(name);
  assert.equal(await manager["restartSupervisedSeat"](row as never, record), undefined);
  assert.equal(failedStarts.has(name), false, "the restart reached its launch");
  const entry = manager["sleepComponent"].asleepEntry(name);
  assert.ok(entry?.record.stopped);
  assert.equal(entry.record.priorProcesses?.workReference?.id, launchWorkReference.id);
  const [attempt] = entry.record.replacementProcesses ?? [];
  assert.ok(attempt?.workReference && attempt.workReference.id !== launchWorkReference.id);
  assert.equal(attempt.boot, bootIdentity());
  assert.equal(attempt.unconfirmed, true);
  const refused = await manager.wake(name);
  assert.equal(refused.code, "failed-precondition", JSON.stringify(refused));
  assert.match(refused.error ?? "", /replacement 1: /);
  entry.record = { ...entry.record, replacementProcesses: [{ ...attempt, boot: record.launchBoot }] };
  writeAsleepSeatRecord(root, entry.record);
  const removed = await manager.despawn(name);
  assert.ok(removed.ok, JSON.stringify(removed));
}

/** A second stop must not check a run again that was already verified ended. */
async function checkRepeatedHeadlessStop(root: string): Promise<void> {
  let closes = 0, child: number | undefined;
  const scopes = {
    closesOnStop: true,
    prepare: () => ({ reference: { kind: "pty", id: `work-${"0".repeat(32)}` }, record: (pid: number | undefined) => { child = pid; } }),
    close: async () => {
      if (++closes > 1) throw new Error("the work record is gone");
      process.kill(child!, "SIGKILL");
    },
  } as unknown as PtyWorkScopes;
  const spec: LaunchSpec = { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"], env: { PATH: process.env.PATH ?? "" }, headless: true };
  const handle = spawnHeadless("repeated-stop", spec, root, scopes);
  for (let stop = 0; stop < 2; stop++) {
    handle.stop({ graceful: false });
    await handle.waitForExit?.();
    assert.equal(handle.status(), "exited");
    await delay(20); // The first stop is over, also inside the handle.
  }
  assert.equal(closes, 1);
}

async function checkInterruptedWakeOnBoot(manager: TestManager, root: string, restart: RestartManager): Promise<void> {
  const name = "interrupted-wake";
  const first = await start(manager, root, name, connector, unscopedRuntime);
  process.kill(first.pid, "SIGKILL");
  await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
  const entry = manager["sleepComponent"].asleepEntry(name);
  assert.ok(entry?.record.stopped && entry.record.priorProcesses?.boot && entry.record.priorProcesses.host);
  const kept = entry.record;
  const { boot, host } = entry.record.priorProcesses;
  entry.record = { ...kept, state: "waking", wakeBoot: boot, wakeHost: host };
  writeAsleepSeatRecord(root, entry.record);
  manager = await restart();
  const row = manager.row(name);
  assert.equal(row?.status, "waking");
  assert.ok(row && !Object.hasOwn(row, "stopped"));
  const interrupted = manager["sleepComponent"].asleepEntry(name);
  assert.ok(interrupted?.record.stopped);
  interrupted.record = kept;
  writeAsleepSeatRecord(root, kept);
  assert.ok((await manager.despawn(name)).ok);
}

/** The agent that started this one ends while the Manager still asks about the ended agent's rights. */
async function checkStopDuringKeep(manager: TestManager, root: string, space: string): Promise<void> {
  const name = "reaped-while-kept";
  const first = await start(manager, root, name);
  const agent = manager.agent(name);
  const validate = manager["validateRetainedAuthority"];
  let asked!: () => void;
  let answer!: () => void;
  const atAuthority = new Promise<void>((resolve) => { asked = resolve; });
  const answered = new Promise<void>((resolve) => { answer = resolve; });
  manager["validateRetainedAuthority"] = async (...args) => { asked(); await answered; return validate.apply(manager, args); };
  try {
    process.kill(first.agentPid, "SIGKILL");
    await atAuthority;
    agent.spawner = "fixture-parent";
    manager["reapChildrenOf"]("fixture-parent");
    await until(() => manager.row(name) === undefined ? true : undefined);
    const keeping = manager["sleepComponent"]["seatLocks"].get(name);
    assert.ok(keeping, "the check of its rights is still open");
    answer();
    await keeping;
  } finally {
    answer();
    manager["validateRetainedAuthority"] = validate;
  }
  assert.equal(manager.row(name), undefined, "an agent stopped for good does not come back as asleep");
  assert.equal(readSeatRecord(root, space, name), undefined);
}

/** The keep fails while a stop for good still proves the end of the agent's work. */
async function checkFailedKeepDuringStop(manager: TestManager, root: string): Promise<void> {
  const name = "stopping-while-kept";
  const first = await start(manager, root, name);
  const agent = manager.agent(name);
  const validate = manager["validateRetainedAuthority"];
  let asked!: () => void;
  const atAuthority = new Promise<void>((resolve) => { asked = resolve; });
  manager["validateRetainedAuthority"] = async () => {
    agent.terminalizing = true;
    asked();
    throw new ChangedRetainedAuthority("other channel lists");
  };
  try {
    process.kill(first.agentPid, "SIGKILL");
    await atAuthority;
    await until(() => manager["sleepComponent"].ownsSleepExit(agent) ? undefined : true);
    assert.equal(manager.agent(name), agent, "the stop still holds the agent, so its name is not free");
  } finally {
    manager["validateRetainedAuthority"] = validate;
    agent.terminalizing = false;
  }
  assert.ok((await manager.despawn(name)).ok);
}

/** The agent is killed while no Manager runs. The next Manager learns from the custodian how it ended. */
async function checkEndedWhileAway(manager: TestManager, root: string, space: string, restart: RestartManager): Promise<TestManager> {
  const name = "ended-while-away";
  const own = manager["runtime"];
  const instanceId = manager["managerInstanceId"];
  // A hosted Manager's terminals outlive it. This suite's own runtime keeps them in the Manager's process.
  const hosted = createRuntime("pty", name, { space, managerInstanceId: instanceId });
  useRuntime(manager, hosted);
  const first = await start(manager, root, name);
  const { reference } = manager.agent(name).handle;
  assert.ok(reference);
  manager = await restart(async () => {
    process.kill(first.agentPid, "SIGKILL");
    await until(() => observedCustodyExit(reference, { name, space, instanceId }));
  }, hosted);
  const record = readSeatRecord(root, space, name);
  assert.ok(record?.version === "cotal-seat-record/v2" && record.stopped && record.priorProcesses);
  assert.equal(record.stopped.reason, "killed");
  assert.equal(record.stopped.signal, 9);
  assert.equal(record.priorProcesses.group, first.pid);
  assert.equal(manager.row(name)?.status, "asleep");
  // The agent was kept before the Manager's endpoint was registered. Others still see that it sleeps.
  assert.ok(manager["sleepComponent"].asleepEntry(name)?.keeper);
  await until(() => manager["ep"].getRoster().some((peer) => peer.lifecycleUid === first.uid && peer.status === "asleep") ? true : undefined);
  // A released seat keeps this reference while it is adopted. It names the process that ended.
  writeReleasedSeatReference(root, space, name, { version: "cotal-released-seat/v1", lifecycleUid: first.uid, kind: "pty", id: reference.id });
  const woke = await manager.wake(name);
  assert.ok(woke.ok, JSON.stringify(woke));
  assert.equal(readReleasedSeatReference(root, space, name), undefined, "a later start does not adopt the ended process for the new one");
  assert.ok((await manager.despawn(name)).ok);
  useRuntime(manager, own);
  return manager;
}

async function checkRenewedAdoptedExit(manager: TestManager, root: string, space: string): Promise<void> {
  const name = "renewed-adopted";
  const first = await start(manager, root, name);
  const before = readSeatRecord(root, space, name);
  assert.ok(before?.launchBoot && before.agent.identity.mode === "static");
  const agent = manager.watchAsAdopted(name, before);
  // The issuer timestamps credentials in whole seconds; an immediate renewal can reproduce the same signature.
  await delay(1_000 - (Date.now() % 1_000));
  await manager["renewManagedStaticCred"](agent);
  const after = readSeatRecord(root, space, name);
  assert.ok(after?.agent.identity.mode === "static");
  assert.notEqual(after.agent.identity.credential.sha256, before.agent.identity.credential.sha256);
  agent.displayName = "Renewed";
  agent.launch.model = "after-adoption";
  agent.launch.variant = "updated";
  process.kill(first.agentPid, "SIGKILL");
  await until(() => manager.row(name)?.status === "asleep" ? true : undefined);
  const kept = readSeatRecord(root, space, name);
  assert.ok(kept?.version === "cotal-seat-record/v2" && kept.stopped && kept.agent.identity.mode === "static");
  assert.equal(kept.agent.identity.credential.sha256, after.agent.identity.credential.sha256);
  assert.equal(kept.agent.displayName, agent.displayName);
  assert.equal(kept.agent.launch.model, agent.launch.model);
  assert.equal(kept.agent.launch.variant, agent.launch.variant);
  assert.ok((await manager.despawn(name)).ok);
}

let passed = 0;
async function cell<T>(check: Promise<T>): Promise<T> {
  const value = await check;
  passed++;
  return value;
}

async function main(): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "crash-keep-")));
  const previousSeatRoot = process.env.COTAL_SEAT_ROOT;
  process.env.COTAL_SEAT_ROOT = join(root, "seats");
  const space = `crash-keep-${randomUUID().slice(0, 8)}`;
  const auth = await createSpaceAuth(space);
  const broker = await bootBroker(auth);
  let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
  let manager = new TestManager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
  const restart: RestartManager = async (whileAway, runtime) => {
    await manager.stop();
    await whileAway?.();
    manager = new TestManager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
    if (runtime) useRuntime(manager, runtime);
    await manager.start();
    return manager;
  };
  try {
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
    saveSpaceAuth(authDir(root), auth);
    await setupSpaceStreams({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
    await manager.start();
    recordPath = (name) => seatRecordPath(root, space, name);
    await cell(checkStartRecords(manager, root, space));
    await cell(checkBootRecordsThatCannotStart(manager, root, space, broker.servers));
    await cell(checkNameAfterEndedRecord(manager, root, space));
    await cell(checkRecoverable(manager, root, space, restart));
    const deliberate = await start(manager, root, "deliberate");
    writeFileSync(deliberate.statePath, JSON.stringify({ version: 1, sessionId: deliberate.session, status: "quit" }));
    process.kill(deliberate.agentPid, "SIGKILL");
    await until(() => manager.row("deliberate") === undefined ? true : undefined);
    assert.equal((await manager.wake("deliberate")).ok, false);
    const unsupported = await start(manager, root, "unsupported", "no-reopen-fixture");
    process.kill(unsupported.agentPid, "SIGKILL");
    await until(() => manager.row("unsupported") === undefined ? true : undefined);
    assert.equal((await manager.wake("unsupported")).ok, false);

    await start(manager, root, "stopped");
    assert.equal((await manager.despawn("stopped")).ok, true);
    assert.equal((await manager.wake("stopped")).ok, false);

    await cell(checkGroup(manager, root));
    await cell(checkHeadlessStops(manager, root));
    if (process.platform === "linux") {
      await cell(checkHeadlessHandover(manager, root, true));
      await cell(checkHeadlessHandover(manager, root, false));
    }

    await cell(checkRepeatedHeadlessStop(root));
    await cell(checkKeptBeforeRegistration(manager, root));
    await cell(checkInterruptedOrdinaryWake(manager, root));
    await cell(checkFailedSupervisedRestart(manager, root, space));

    await cell(checkBootWake(manager, root, space, restart));
    if (process.platform === "linux") await cell(checkCustodiedHostRestart(manager, root, space, restart));
    if (process.platform === "linux") await cell(checkInlinePermissionAfterHostRestart(manager, root, space, restart));
    if (process.platform === "linux") await cell(checkClaudePermissionMode(manager, root, space, restart));
    if (process.platform !== "win32") {
      await cell(checkInterruptedWakeOnBoot(manager, root, restart));
      await cell(checkRenewedAdoptedExit(manager, root, space));
      await cell(checkStopDuringKeep(manager, root, space));
      await cell(checkFailedKeepDuringStop(manager, root));
    }
    if (process.platform === "linux") await cell(checkEndedWhileAway(manager, root, space, restart));
    const support = probeWorkScopes();
    if (support.runner) {
      for (const name of ["scoped-direct", "scoped-restart", "scoped-failed", "scoped-escaped"])
        await cell(checkScopedCrash(manager, root, space, name, restart));
      await cell(checkScopedStop(manager, root, false));
      await cell(checkScopedStop(manager, root, true));
      const count = launches.length;
      writeFileSync(join(root, ".cotal", "agents", "scoped-supervise.md"), "---\nname: scoped-supervise\nrole: worker\n---\nWork.\n");
      const refused = await manager.startAgent({ name: "scoped-supervise", agent: connector, supervise: { restarts: 1, windowMs: 60_000 } });
      assert.equal(refused.ok, false, JSON.stringify(refused));
      assert.match(refused.error ?? "", /cannot prove.*local work|does not support.*supervis/);
      assert.equal(launches.length, count);
    } else {
      if (process.env.REQUIRE_WORK_SCOPE === "1") throw new Error(support.reason);
      console.log(`Live scope cells skipped: ${support.reason}`);
    }
    console.log("PASS crash retention, exact wake, requested interruption, and lifetime refusals");
    emitSentinel({ passed, failed: 0 });
  } finally {
    try { await manager.stop({ withAgents: true }); }
    finally {
      try { await delivery?.stop(); }
      finally {
        await broker.stop();
        for (const path of controlDirs) rmSync(path, { recursive: true, force: true });
        if (previousSeatRoot === undefined) delete process.env.COTAL_SEAT_ROOT;
        else process.env.COTAL_SEAT_ROOT = previousSeatRoot;
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
}

async function nativeManager(): Promise<void> {
  if (process.platform !== "darwin" && process.platform !== "win32")
    skipSuite("whole-Manager macOS and Windows proof requires one of those hosts");
  const support = new PtyWorkScopes().support;
  if (!support.available) throw new Error(support.reason);
  const root = realpathSync(mkdtempSync(join(tmpdir(), "native-manager-work-")));
  const oldSeatRoot = process.env.COTAL_SEAT_ROOT;
  process.env.COTAL_SEAT_ROOT = join(root, "seats");
  const space = `native-work-${randomUUID().slice(0, 8)}`;
  const auth = await createSpaceAuth(space);
  const broker = await bootBroker(auth);
  const makeManager = () => new TestManager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
  let manager = makeManager();
  let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
  try {
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true });
    saveSpaceAuth(authDir(root), auth);
    await setupSpaceStreams({ space, servers: broker.servers, creds: await mintCreds(auth, newIdentity(), "provisioner") });
    delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
    await manager.start();
    for (const name of ["native-terminal", "headless-native"]) {
      const first = await start(manager, root, name);
      const live = readSeatRecord(root, space, name);
      assert.ok(live?.launchWorkReference);
      const helperPid = name === "headless-native" ? Number(readFileSync(`${first.statePath}.helper`, "utf8")) : undefined;
      const helperToken = helperPid === undefined ? undefined : defaultStartToken(helperPid);
      if (helperPid !== undefined) assert.ok(helperToken);
      else await checkNativeTerminal(manager, name);
      assert.ok((await manager.sleep(name, undefined, { now: true })).ok);
      if (helperPid !== undefined) await until(() => defaultStartToken(helperPid) !== helperToken ? true : undefined);
      await manager.stop();
      manager = makeManager();
      await manager.start();
      assert.equal(manager.row(name)?.status, "asleep");
      assert.equal(manager.row(name)?.lifecycleUid, first.uid);
      let failedReference: string | undefined;
      if (name === "headless-native") {
        failedReopens.add(name);
        const failed = await manager.wake(name);
        assert.equal(failed.ok, false, JSON.stringify(failed));
        const record = readRecoveryRecord(root, space, name);
        assert.ok(record.replacementProcesses?.length === 1);
        const replacement = record.replacementProcesses[0]?.workReference;
        assert.ok(replacement && replacement.id !== live.launchWorkReference.id);
        failedReference = replacement.id;
        await manager.stop();
        manager = makeManager();
        await manager.start();
        assert.equal(manager.row(name)?.status, "asleep");
        assert.deepEqual(readRecoveryRecord(root, space, name).replacementProcesses, record.replacementProcesses);
      }
      const woke = await manager.wake(name);
      assert.ok(woke.ok, JSON.stringify(woke));
      assert.equal((woke.data as { sessionId: string }).sessionId, first.session);
      const current = readSeatRecord(root, space, name)?.launchWorkReference;
      assert.ok(current);
      assert.notEqual(current.id, live.launchWorkReference.id);
      assert.notEqual(current.id, failedReference);
      assert.ok((await manager.despawn(name)).ok);
    }
    manager = await checkNativeCrash(manager, root, space, async () => {
      await manager.stop();
      manager = makeManager();
      await manager.start();
      return manager;
    });
    for (const action of ["wake", "despawn"] as const) manager = await checkNativeInterruptedWake(manager, root, space, action, async () => {
      await manager.stop();
      manager = makeManager();
      await manager.start();
      return manager;
    });
    if (process.platform === "darwin") await checkUncontainedHeadlessStop(root);
    emitSentinel({ passed: process.platform === "darwin" ? 7 : 6, failed: 0 });
  } finally {
    try { await manager.stop({ withAgents: true }); }
    finally {
      try { await delivery?.stop(); }
      finally {
        await broker.stop();
        for (const path of controlDirs) rmSync(path, { recursive: true, force: true });
        if (oldSeatRoot === undefined) delete process.env.COTAL_SEAT_ROOT;
        else process.env.COTAL_SEAT_ROOT = oldSeatRoot;
        rmSync(root, { recursive: true, force: true });
      }
    }
  }
}

/** A Mac without a graphical sign-in has no work containers. A stop there still ends a controller that ignores it, and its group. */
async function checkUncontainedHeadlessStop(root: string): Promise<void> {
  for (const graceful of [true, false]) {
    const file = join(root, `uncontained-${graceful}`);
    const program = `process.on("SIGTERM", () => {}); const { spawn } = require("node:child_process");
      const child = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000)'], { stdio: "ignore" });
      child.once("spawn", () => require("node:fs").writeFileSync(${JSON.stringify(file)}, String(child.pid))); setInterval(() => {}, 1000);`;
    const handle = spawnHeadless("uncontained", { command: process.execPath, args: ["-e", program], env: { PATH: process.env.PATH ?? "" }, headless: true }, root);
    const helper = await until(() => existsSync(file) ? Number(readFileSync(file, "utf8")) || undefined : undefined);
    const token = defaultStartToken(helper);
    assert.ok(token);
    handle.stop({ graceful });
    await handle.waitForExit?.();
    await until(() => defaultStartToken(helper) !== token ? true : undefined);
  }
}

/** The agent's program ends by itself. Then the program that started it ends and the agent goes on. */
async function checkNativeCrash(manager: TestManager, root: string, space: string, restart: RestartManager): Promise<TestManager> {
  const name = "native-crash";
  const first = await start(manager, root, name);
  const asleep = () => manager.row(name)?.status === "asleep" ? true : undefined;
  const wake = async () => {
    const woke = await manager.wake(name);
    assert.ok(woke.ok, JSON.stringify(woke));
    assert.equal((woke.data as { sessionId: string }).sessionId, first.session);
    assert.equal(manager.row(name)?.lifecycleUid, first.uid);
  };
  process.kill(first.agentPid, "SIGKILL");
  await until(asleep);
  assert.ok((manager.row(name) as { stopped?: unknown }).stopped);
  manager = await restart();
  assert.equal(manager.row(name)?.status, "asleep");
  await wake();

  const survivor = agentPid(first.statePath);
  const token = defaultStartToken(survivor);
  const launcher = manager.row(name)?.pid;
  assert.ok(token && launcher && launcher !== survivor);
  const run = readSeatRecord(root, space, name)?.launchWorkReference?.id;
  process.kill(launcher, "SIGKILL");
  if (process.platform === "darwin") await until(asleep);
  else {
    // The terminal belongs to the agent as well on Windows, so the agent keeps running in it.
    await delay(3_000);
    assert.notEqual(manager.row(name)?.status, "asleep");
    assert.ok((await manager.sleep(name, undefined, { now: true })).ok);
  }
  if (process.platform === "darwin") assert.equal(defaultStartToken(survivor), token, "keeping the agent does not end what is left of its run");
  await wake();
  await until(() => defaultStartToken(survivor) !== token ? true : undefined);
  assert.notEqual(readSeatRecord(root, space, name)?.launchWorkReference?.id, run);
  assert.ok((await manager.despawn(name)).ok);
  return manager;
}

/** The Manager ends during a wake. The program that started the agent is gone, and the agent goes on. */
async function checkNativeInterruptedWake(manager: TestManager, root: string, space: string, action: "wake" | "despawn", restart: RestartManager): Promise<TestManager> {
  const name = `native-crash-${action}`;
  const first = await start(manager, root, name);
  const live = readSeatRecord(root, space, name);
  const startToken = defaultStartToken(first.pid), token = defaultStartToken(first.agentPid);
  assert.ok(live?.version === "cotal-seat-record/v2" && live.launchWorkReference && startToken && token && first.pid !== first.agentPid);
  manager.forget(name);
  process.kill(first.pid, "SIGKILL");
  await until(() => defaultStartToken(first.pid) !== startToken ? true : undefined);
  const { launchBoot, launchHost: host, launchProcess: _process, launchWorkReference: workReference, ...record } = live;
  assert.ok(launchBoot);
  writeAsleepSeatRecord(root, {
    ...record, state: "waking", agent: { ...live.agent, launch: { ...live.agent.launch, sessionId: first.session } },
    sleep: { at: Date.now(), sessionId: first.session, reopen: false, keepers: [] },
    wakeProcess: { pid: first.pid, start: startToken, boot: launchBoot, host, workReference },
  });
  manager = await restart();
  assert.equal(manager.row(name)?.status, "waking", "the end of the starting program does not prove the agent's end");
  assert.equal(defaultStartToken(first.agentPid), token, "the boot ends no agent");
  const reply = await manager[action](name);
  assert.ok(reply.ok, JSON.stringify(reply));
  assert.notEqual(defaultStartToken(first.agentPid), token);
  if (action === "wake") {
    assert.equal((reply.data as { sessionId: string }).sessionId, first.session);
    assert.ok((await manager.despawn(name)).ok);
  }
  assert.equal(manager.row(name), undefined);
  return manager;
}

async function checkNativeTerminal(manager: TestManager, name: string): Promise<void> {
  const terminal = manager.fixtureTerminal(name);
  assert.ok(terminal);
  terminal.resize(101, 34);
  let output = "";
  const detach = terminal.onData((data) => { output += data.toString(); });
  try {
    await until(() => {
      if (output.includes("native-input:101x34")) return true;
      terminal.write("a");
      return undefined;
    });
    assert.match((await terminal.backlog()).toString(), /native-input:101x34/);
  } finally { detach(); }
}

if (process.argv.includes("--native-work")) await nativeManager();
else await main();
// The bundled node-pty backend can keep its output worker referenced on Windows after every agent ended.
if (process.platform === "win32") process.exit(0);
