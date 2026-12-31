/**
 * Regression for #1332 and the persisted foreground `up` caller: background `up` that is the main
 * process of a systemd service names that unit and the `--foreground` remedy. It never rejects
 * startup, never changes its mode and never infers a unit without a matching invocation and main PID.
 *
 * Run: pnpm smoke:systemd-supervision
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { registry, type Command } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { isCommandFailure, spaceKey } from "@cotal-ai/workspace";
import { serviceAction } from "../src/commands/service-actions.js";
import { serviceDefinitionStore } from "../src/lib/service-definitions.js";
import { processServiceHost, requireProcessIdentity, serviceInstanceStore, type ServiceInstance } from "../src/lib/service-instances.js";
import { serviceSupervisorStore } from "../src/lib/service-supervision.js";
import { serviceUnitActionFor, serviceUnitActionStore } from "../src/lib/service-unit-action.js";
import { seedGeneration } from "../src/seed/paths.js";
import {
  DETACHED_SUPERVISION_DOC_SECTION,
  detachedSystemdSupervisionWarning,
  upSystemdSupervisionWarning,
  type SystemctlRunner,
} from "../src/lib/systemd-supervision.js";
import { upCommand } from "../src/commands/up.js";
import "../src/index.js"; // self-register the CLI commands for the registration cell

const { check, finish } = createSuite();
const PID = 4242;
const ID = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";
const unit = (fields: Record<string, string>): SystemctlRunner => () => ({
  status: 0,
  stdout: Object.entries(fields).map(([key, value]) => `${key}=${value}`).join("\n"),
});
const counting = (runner: SystemctlRunner) => {
  let calls = 0;
  return { runner: ((args) => { calls++; return runner(args); }) as SystemctlRunner, calls: () => calls };
};

const never: SystemctlRunner = () => { throw new Error("systemctl must not run here"); };
check("a non-systemd launch is silent and probes nothing", detachedSystemdSupervisionWarning({}, never, PID) === undefined);

const simple = unit({ Type: "simple", RemainAfterExit: "no", Id: "cotal-mesh.service", InvocationID: ID, MainPID: String(PID) });
const warning = detachedSystemdSupervisionWarning({ INVOCATION_ID: ID }, simple, PID);
check("a Type=simple unit whose main process is background up warns", warning !== undefined, warning);
check("the warning names the systemd unit", warning?.includes("cotal-mesh.service") === true, warning);
check("the warning names the --foreground remedy", warning?.includes("cotal up --foreground") === true, warning);
check("the warning names the operator guide section", warning?.includes(DETACHED_SUPERVISION_DOC_SECTION) === true, warning);

const oneshot = unit({ Type: "oneshot", RemainAfterExit: "yes", Id: "cotal-mesh.service", InvocationID: ID, MainPID: String(PID) });
check("a oneshot RemainAfterExit unit names its shape",
  detachedSystemdSupervisionWarning({ INVOCATION_ID: ID }, oneshot, PID)?.includes("Type=oneshot with RemainAfterExit=yes") === true);

const reordered = unit({ MainPID: String(PID), InvocationID: ID, Id: "reordered.service", Type: "simple" });
check("property order does not affect detection",
  detachedSystemdSupervisionWarning({ INVOCATION_ID: ID }, reordered, PID)?.includes("reordered.service") === true);

const twoUnits: SystemctlRunner = () => ({ status: 0, stdout: [
  `Type=simple\nId=cotal-mesh.service\nInvocationID=${ID}\nMainPID=${PID}`,
  `Type=simple\nId=unrelated.service\nInvocationID=${OTHER}\nMainPID=1`,
].join("\n\n") });
check("a different invocation does not inherit another unit's warning",
  detachedSystemdSupervisionWarning({ INVOCATION_ID: "0".repeat(32) }, twoUnits, PID) === undefined);

check("an inherited invocation whose main process is another PID is silent",
  detachedSystemdSupervisionWarning({ INVOCATION_ID: ID }, simple, PID + 1) === undefined);

const malformed = counting(simple);
check("a malformed invocation ID is silent and probes nothing",
  detachedSystemdSupervisionWarning({ INVOCATION_ID: "target" }, malformed.runner, PID) === undefined && malformed.calls() === 0, malformed.calls());

check("a scope is not a service unit",
  detachedSystemdSupervisionWarning({ INVOCATION_ID: ID }, unit({ Type: "simple", Id: "session-1.scope", InvocationID: ID, MainPID: String(PID) }), PID) === undefined);

let attempts = 0;
const userFallback: SystemctlRunner = (args) => {
  attempts++;
  return args.includes("--user")
    ? { status: 0, stdout: `Type=simple\nId=cotal-user.service\nInvocationID=${ID}\nMainPID=${PID}\n` }
    : { status: 1, stdout: "" };
};
check("user-service properties are checked after the system manager",
  detachedSystemdSupervisionWarning({ INVOCATION_ID: ID }, userFallback, PID)?.includes("cotal-user.service") === true);
check("system and user scopes are bounded", attempts === 2, attempts);

const unavailable: SystemctlRunner = () => ({ status: null, error: new Error("ENOENT") });
check("an unavailable systemctl is silent", detachedSystemdSupervisionWarning({ INVOCATION_ID: ID }, unavailable, PID) === undefined);

// The public `up` entry: every background run warns; foreground, dry run and manifest boot do not.
const env = { INVOCATION_ID: ID };
check("background up warns", upSystemdSupervisionWarning({}, env, simple, PID)?.includes("cotal-mesh.service") === true);
check("up --detach warns", upSystemdSupervisionWarning({ detach: true }, env, simple, PID) !== undefined);
const foreground = counting(simple);
check("foreground up is silent and probes nothing",
  upSystemdSupervisionWarning({ foreground: true }, env, foreground.runner, PID) === undefined && foreground.calls() === 0, foreground.calls());
check("a dry run is silent", upSystemdSupervisionWarning({ "dry-run": true }, env, simple, PID) === undefined);
check("manifest up, which has no foreground form, is silent", upSystemdSupervisionWarning({ file: "cotal.yaml" }, env, simple, PID) === undefined);
check("the registered up command is the public entry that warns", registry.resolve<Command>("command", "up").run === upCommand);

async function checkNativeServiceControl(): Promise<void> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-service-control-")));
  const old = { COTAL_HOME: process.env.COTAL_HOME, PATH: process.env.PATH };
  const originalArgv = process.argv[1];
  const originalExecArgv = process.execArgv.splice(0);
  const children: ChildProcess[] = [];
  try {
    process.env.COTAL_HOME = root;
    process.env.PATH = root;
    const space = "native-service-control", name = "sleep", id = randomUUID(), invocation = randomUUID().replaceAll("-", "");
    const unit = `cotal-${"a".repeat(64)}.service`, unitPath = join(root, unit);
    const privateHome = join(root, "cotal-service", unit.slice(0, -8));
    const entry = join(root, "node_modules/cotal-ai/dist/cotal.js");
    mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
    writeFileSync(entry, "");
    writeFileSync(join(dirname(dirname(entry)), "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.191.0", bin: { cotal: "./dist/cotal.js" } }));
    process.argv[1] = entry;
    const generation = seedGeneration();
    const seed = join(privateHome, "config/cotal/seed");
    mkdirSync(seed, { recursive: true, mode: 0o700 });
    writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation, writtenBy: entry }), { mode: 0o600 });
    const bytes = "[Service]\nExecStart=/usr/bin/sleep 120\n";
    writeFileSync(unitPath, bytes, { mode: 0o600 });
    const definition = serviceDefinitionStore(space).commit(name, undefined, { schemaVersion: 1, space, root, launch: { type: "process", executable: "/usr/bin/sleep", args: ["120"], cwd: root }, readiness: { type: "process", timeoutMs: 1000 } })!;
    const host = processServiceHost(), now = new Date().toISOString();
    serviceSupervisorStore(space).commit(id, undefined, { schemaVersion: 1, space, instanceId: id, definition: name, definitionRevision: definition.revision, machine: host.machine, uid: host.uid!, mechanism: "systemd-user", unit, unitPath, unitSha256: createHash("sha256").update(bytes).digest("hex"), privateHome, seededGeneration: generation, installedAt: now });
    const instances = serviceInstanceStore(space);
    const observation = join(root, "systemd.json"), journal = join(root, "requests"), bind = join(root, "bind-start");
    const record = (process: ServiceInstance["launcher"], state: ServiceInstance["state"]) => instances.commit(id, instances.read(id), {
      schemaVersion: 1, instanceId: id, definition: name, definitionRevision: definition.revision, space, host, requestId: id, launchRequestId: id, state, launcher: process, process, readiness: state === "running" ? "process-running" : "not-checked", supervisor: "none", supervisorInvocationId: invocation, foreground: false, createdAt: now, updatedAt: now,
    });
    const observe = (active: boolean, pid: number) => writeFileSync(observation, JSON.stringify({ Id: unit, LoadState: "loaded", ActiveState: active ? "active" : "failed", SubState: active ? "running" : "failed", UnitFileState: "enabled", MainPID: active ? pid : 0, InvocationID: invocation, FragmentPath: unitPath, NeedDaemonReload: "no", DropInPaths: "", ExecMainPID: pid, ExecMainCode: active ? 0 : 1, ExecMainStatus: active ? 0 : 3 }));
    const instancePath = join(instances.directory(true)!, `${spaceKey(id)}.json`);
    const actionPath = join(serviceUnitActionStore(space).directory(true)!, `${spaceKey(id)}.json`);
    writeFileSync(join(root, "systemctl"), `#!${process.execPath}
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2), row = JSON.parse(fs.readFileSync(${JSON.stringify(observation)}));
if (args.includes('show')) {
  for (const arg of args.filter(arg => arg.startsWith('--property='))) {
    const name = arg.slice(11);
    console.log(name + '=' + row[name]);
  }
} else if (args.includes('stop')) {
  process.kill(row.MainPID, 'SIGTERM');
  const deadline = Date.now() + 1000;
  const wait = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    let stat;
    try { stat = fs.readFileSync('/proc/' + row.MainPID + '/stat', 'utf8'); }
    catch (error) { if (error.code === 'ENOENT') break; throw error; }
    if (/^[ZXx]/.test(stat.slice(stat.lastIndexOf(')') + 2))) break;
    if (Date.now() >= deadline) process.exit(1);
    Atomics.wait(wait, 0, 0, 10);
  }
  fs.writeFileSync(${JSON.stringify(observation)}, JSON.stringify({...row, ActiveState:'inactive', SubState:'dead', MainPID:0}));
} else if (args.includes('start')) {
  fs.appendFileSync(${JSON.stringify(journal)}, 'start\\n');
  if (fs.existsSync(${JSON.stringify(bind)})) {
    const attempt = JSON.parse(fs.readFileSync(${JSON.stringify(actionPath)}));
    const record = JSON.parse(fs.readFileSync(${JSON.stringify(instancePath)}));
    const invocation = randomUUID().replaceAll('-', '');
    Object.assign(record.value, {launchRequestId:attempt.value.attemptId,requestId:attempt.value.attemptId,supervisorInvocationId:invocation,state:'starting',readiness:'not-checked'});
    delete record.value.exit;
    record.revision = randomUUID();
    fs.writeFileSync(${JSON.stringify(instancePath)}, JSON.stringify(record));
    fs.writeFileSync(${JSON.stringify(observation)}, JSON.stringify({...row,InvocationID:invocation,ExecMainStatus:1}));
  }
} else process.exit(1);
`, { mode: 0o700 });
    const action = (verb: string) => serviceAction({ positionals: [verb, name], values: { yes: true, json: true }, raw: [verb, name] }, space, root);
    const launch = async () => {
      const child = spawn("/usr/bin/sleep", ["120"], { stdio: "ignore" });
      children.push(child);
      await new Promise<void>((done, fail) => { child.once("spawn", done); child.once("error", fail); });
      return child;
    };
    const external = await launch();
    record(requireProcessIdentity(external.pid!), "starting");
    observe(true, external.pid!);
    try { await action("stop"); }
    catch (error) { check("the CLI stops an externally started exact systemd unit", false, error); }
    check("the external systemd invocation settles as stopped", instances.read(id)?.record.value.state === "stopped");

    const ended = await launch();
    const identity = requireProcessIdentity(ended.pid!);
    ended.kill("SIGTERM");
    await new Promise<void>((done) => ended.once("exit", () => done()));
    record(identity, "running");
    observe(false, identity.pid);
    const before = instances.read(id)!.hash;
    const messages: string[] = [], originalWrite = process.stdout.write;
    try {
      process.stdout.write = (chunk) => { messages.push(String(chunk)); return true; };
      await action("status");
    } finally { process.stdout.write = originalWrite; }
    const status = JSON.parse(messages.join(""));
    check("service status reports the attributed exit alongside the stored state", status.result?.exit?.code === 3 && status.result?.recordedState === "running");
    check("service status does not rewrite the instance", instances.read(id)?.hash === before);
    let result: unknown;
    try { await action("start"); }
    catch (error) { result = error; }
    check("a confirmed failed unit admits a new native start", isCommandFailure(result) && result.code === "OPERATION_UNKNOWN" && readFileSync(journal, "utf8") === "start\n", result);
    const retained = serviceUnitActionFor(space, id);
    check("control persists the prior exit without clearing an unconfirmed start", instances.read(id)?.record.value.exit?.code === 3 && retained?.record.value.position === "unknown");
    serviceUnitActionStore(space).commit(id, retained!, undefined);
    writeFileSync(bind, "");
    for (let retry = 1; retry <= 2; retry++) {
      let failure: unknown;
      try { await action("start"); }
      catch (error) { failure = error; }
      check(`native early exit ${retry} is a known failure and leaves no retained action`,
        isCommandFailure(failure) && failure.code === "OPERATION_FAILED" && instances.read(id)?.record.value.exit?.code === 1 && !serviceUnitActionFor(space, id), failure);
    }
  } finally {
    await Promise.all(children.map((child) => child.exitCode !== null || child.signalCode !== null || child.pid === undefined ? undefined : new Promise<void>((done) => {
      child.once("exit", () => done());
      child.kill("SIGTERM");
    })));
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (originalArgv === undefined) delete (process.argv as (string | undefined)[])[1];
    else process.argv[1] = originalArgv;
    process.execArgv.push(...originalExecArgv);
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.platform === "linux") {
  try { await checkNativeServiceControl(); }
  catch (error) { check("native service control fixture ran", false, error); }
}
finish();
