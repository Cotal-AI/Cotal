/** Run on the isolated Linux test machine after a build. No system service or host reboot is used. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { identityVerdict, processStartToken } from "@cotal-ai/seat";
import { assertSmokeSandboxDown, createSuite, freePort, recordSmokeSandbox, skipSuite } from "@cotal-ai/smoke-kit";
import { bootIdentity, canonicalLocalProcessPath, loadManagerInstanceIdentity, MANAGER_PIDFILE, parsePid, readMaintenanceJournal, readMaintenanceResumeDocument } from "@cotal-ai/workspace";
import { assertScratchHeld, makeScratch } from "../../../bin/smoke/_scratch.js";
import { endingState, printEndingEvidence, type EndingEvidence } from "../../manager/smoke/_restart-ending-evidence.js";
import { nodePty, repoRoot } from "./_console-pty.js";
import { readStackJournal } from "../src/lib/stack-journal.js";

if (process.platform !== "linux") skipSuite("ending writer CLI cells require the Linux test machine");
const binary = join(repoRoot, "bin", "dist", "cotal.js");
assert.ok(existsSync(binary), "build the unchanged product before running this smoke");
const suite = createSuite();
const fixture = "ending-cli-fixture";
const name = "worker";
const entryUrl = (path: string) => pathToFileURL(join(repoRoot, path)).href;

async function until<T>(read: () => T | undefined, label: string): Promise<T> {
  for (const end = Date.now() + 30_000; Date.now() < end; await delay(50)) {
    const result = read();
    if (result !== undefined) return result;
  }
  throw new Error(`expected ${label} did not appear`);
}

function writeFixture(scratch: string, root: string, space: string, managerPidFile: string, action: Action) {
  const preload = join(scratch, "observe-ending.mjs");
  const extension = join(scratch, "connector");
  const terminal = join(scratch, "worker.mjs");
  writeFileSync(terminal, `
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { CotalEndpoint } from ${JSON.stringify(entryUrl("packages/core/dist/index.js"))};
import { startControlServer } from ${JSON.stringify(entryUrl("extensions/connector-core/dist/index.js"))};
const o = JSON.parse(process.env.ENDING_SEAT);
const identity = { pid: process.pid, uid: o.lifecycleUid, session: o.session };
const ep = new CotalEndpoint({space:o.space, servers:o.servers, creds:readFileSync(o.creds,'utf8'), lifecycleUid:o.lifecycleUid,
  acceptedToken:o.acceptedToken, channels:[], consume:false, card:{id:o.id, name:o.name, kind:'agent',
  meta:{'ai.cotal.manager.instance':process.env.COTAL_MANAGER_INSTANCE}}});
ep.on('error', () => {});
writeFileSync(o.state, JSON.stringify({version:1, sessionId:o.session, status:'running'}), {mode:0o600});
appendFileSync(o.trace, JSON.stringify(identity) + '\\n', {mode:0o600});
const control = startControlServer({}, o.control, async () => ({}), {onSession:() => o.session});
process.on('SIGTERM', () => {
  writeFileSync(o.signal, JSON.stringify({...identity, signal:'SIGTERM'}), {mode:0o600});
  control.close();
  void ep.stop().finally(() => process.exit(0));
});
await ep.start();
`);
  writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import ${JSON.stringify(import.meta.resolve("tsx"))};
import { canonicalLocalProcessPath, MANAGER_SHUTDOWN_INTENT, parsePid } from ${JSON.stringify(entryUrl("packages/workspace/dist/index.js"))};
const { endingState } = await import(${JSON.stringify(pathToFileURL(join(repoRoot, "implementations/manager/smoke/_restart-ending-evidence.ts")).href)});
const root = ${JSON.stringify(root)}, scratch = ${JSON.stringify(scratch)}, space = ${JSON.stringify(space)};
const action = ${JSON.stringify(action)};
const read = fs.readFileSync;
if (process.env.ENDING_MODEL_BOOT && process.argv.includes('__daemon-manager')) {
  fs.readFileSync = (file, ...args) => file === '/proc/sys/kernel/random/boot_id' ? process.env.ENDING_MODEL_BOOT + '\\n' : read(file, ...args);
  syncBuiltinESMExports();
}
const trace = join(scratch, 'launches.jsonl');
if ((action === 'forced-down' || action === 'forced-down-with-agents') && process.argv.includes('__daemon-manager')) {
  const emit = process.emit.bind(process);
  process.emit = (event, ...args) => {
    if (event === 'SIGTERM' && fs.existsSync(trace)) {
      fs.writeFileSync(join(scratch, 'manager-unresponsive'), 'SIGTERM');
      return true;
    }
    return emit(event, ...args);
  };
}
function object(file) {
  try { return JSON.parse(read(file, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}
let sawManager = false, sawSeat = false;
const kill = process.kill;
process.kill = (pid, signal) => {
  if ((signal === 'SIGTERM' || signal === 'SIGKILL') && fs.existsSync(trace)) {
    const launches = read(trace, 'utf8').trim().split('\\n');
    const seat = JSON.parse(launches.at(-1));
    if (!sawSeat && pid === seat.pid) {
      sawSeat = true;
      fs.writeFileSync(join(scratch, 'seat-send.json'), JSON.stringify({signal, disk:endingState(root, space, ${JSON.stringify(name)}, seat.uid)}));
    }
    const pidfile = ${JSON.stringify(managerPidFile)};
    if (!sawManager && process.argv.includes('down') && fs.existsSync(pidfile) && pid === parsePid(read(pidfile, 'utf8'))) {
      sawManager = true;
      const request = object(canonicalLocalProcessPath(MANAGER_SHUTDOWN_INTENT, {root, space}));
      fs.writeFileSync(join(scratch, 'manager-send.json'), JSON.stringify({signal, requestVersion: request?.version ?? null, disk:endingState(root, space, ${JSON.stringify(name)}, seat.uid)}));
    }
    if (signal === 'SIGKILL' && process.argv.includes('down') && fs.existsSync(pidfile) && pid === parsePid(read(pidfile, 'utf8'))) {
      fs.writeFileSync(join(scratch, 'forced-manager-send.json'), JSON.stringify({signal, disk:endingState(root, space, ${JSON.stringify(name)}, seat.uid)}));
    }
  }
  return kill(pid, signal);
};
`);
  mkdirSync(extension, { mode: 0o700 });
  writeFileSync(join(extension, "package.json"), JSON.stringify({
    name: `cotal-${fixture}`, version: "1.0.0", type: "module", main: "index.js",
    peerDependencies: { "@cotal-ai/core": "*" },
  }));
  writeFileSync(join(extension, "index.js"), `
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { registry } from '@cotal-ai/core';
import { controlEndpoint } from ${JSON.stringify(entryUrl("extensions/connector-core/dist/index.js"))};
const root = ${JSON.stringify(root)}, scratch = ${JSON.stringify(scratch)};
const trace = join(scratch, 'launches.jsonl');
registry.register({kind:'connector', name:${JSON.stringify(fixture)}, supportsSleep:true, supportsSessionContinuation:true,
  supportsSessionReopen:true, supportsFreshStart:true, requires:['node'], buildLaunch(o) {
    if (o.validateOnly) return {command:process.execPath,args:[]};
    const artifacts = [];
    const control = controlEndpoint(o.space, o.name, artifacts);
    const state = join(root, o.lifecycleUid + '.json');
    const session = o.reopenSession ?? o.continueSession ?? randomUUID();
    return {command:process.execPath,args:[${JSON.stringify(terminal)}], control, artifacts, sessionStatePath:state,
      env:{PATH:process.env.PATH, COTAL_LIFECYCLE_UID:o.lifecycleUid, ENDING_SEAT:JSON.stringify({
        space:o.space,servers:o.servers,creds:o.creds,lifecycleUid:o.lifecycleUid,acceptedToken:o.acceptedToken,id:o.id,name:o.name,
        state,control,session,trace,signal:join(scratch,'signal.json'),
      })}};
  }});
`);
  return { extension, preload };
}

type Launch = { pid: number; uid: string; session: string };
class ReopenedConfirmedStop extends Error {}

function readLaunches(root: string): Launch[] {
  return readFileSync(join(root, "launches.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Launch);
}

function readObservation<T>(scratch: string, file: string): T | undefined {
  const path = join(scratch, file);
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as T : undefined;
}

async function ctrlC(root: string, env: Record<string, string>, args: string[], launch: () => Launch) {
  const pty = nodePty([binary, ...args], { cwd: root, env });
  let code: number | undefined;
  let output = "";
  pty.onExit((event) => { code = event.exitCode; });
  pty.onData((data) => { output += data; });
  try {
    await until(() => {
      assert.equal(code, undefined, "the foreground Manager exited before reaching ready");
      return output.includes("manager up") ? true : undefined;
    }, "foreground Manager ready");
    const seat = launch();
    pty.write("\x03");
    assert.equal(await until(() => code, "foreground Manager exit"), 0);
    return seat;
  } finally {
    if (code === undefined) {
      pty.kill();
      await until(() => code, "fixture terminal cleanup");
    }
  }
}

type Action = "preserved-down" | "terminal-ctrl-c" | "legacy-down" | "gone-folder-down" | "forced-down" | "forced-down-with-agents";

async function cliCell(action: Action): Promise<boolean> {
  const scratch = makeScratch(`ending-${action}-`);
  const space = `ending-${action}`;
  const root = join(scratch, space), home = join(scratch, "home");
  const cotalHome = join(home, ".cotal"), xdg = join(home, "config"), outside = join(scratch, "outside");
  for (const dir of [join(root, ".cotal", "agents"), join(outside, ".cotal"), cotalHome, xdg]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertScratchHeld(root, "restart-ending CLI fixture");
  const sandbox = recordSmokeSandbox({ root, cotalHome, xdgConfigHome: xdg });
  const outsideSandbox = recordSmokeSandbox({ root: outside, cotalHome, xdgConfigHome: xdg });
  const pidfile = canonicalLocalProcessPath(MANAGER_PIDFILE, { root, space });
  const { extension, preload } = writeFixture(scratch, root, space, pidfile, action);
  const env: Record<string, string> = {
    HOME: home, USERPROFILE: home, PATH: process.env.PATH ?? "", COTAL_HOME: cotalHome,
    XDG_CONFIG_HOME: xdg, XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"), XDG_DATA_HOME: join(home, "data"),
    npm_config_cache: join(home, "npm-cache"), npm_config_offline: "true",
    COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", DO_NOT_TRACK: "1", NO_COLOR: "1",
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(scratch, "no-user-bus")}`,
    NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
  };
  const server = `nats://127.0.0.1:${await freePort()}`;
  const execAt = (cwd: string, args: string[]) => {
    const options = { cwd, env, encoding: "utf8" as const, timeout: 180_000 };
    assertSmokeSandboxDown(cwd === root ? sandbox : outsideSandbox, args, options);
    return spawnSync(process.execPath, [binary, ...args], options);
  };
  const runAt = (cwd: string, args: string[]) => {
    const result = execAt(cwd, args);
    assert.equal(result.status, 0, `${args.join(" ")}\n${result.stdout}${result.stderr}`);
    return result.stdout;
  };
  const run = (...args: string[]) => runAt(root, args);
  let started = false, finished = false;
  let replacementCleanupFailed = false;
  let before: EndingEvidence | undefined;
  let token: string | undefined, managerToken: string | undefined, managerPid: number | undefined;
  const launch = () => {
    assert.ok(existsSync(pidfile), "the retained Manager did not write its PID record");
    managerPid = parsePid(readFileSync(pidfile, "utf8"));
    assert.ok(managerPid);
    managerToken = processStartToken(managerPid);
    assert.ok(managerToken);
    const instance = loadManagerInstanceIdentity(root, space)?.instanceId;
    assert.ok(instance, "the fixture Manager did not write its instance record");
    run("spawn", name, "--name", name, "--agent", fixture, "--detach", "--no-events", "--space", space, "--server", server, "--on", instance);
    const [seat, ...others] = readLaunches(scratch);
    assert.ok(seat && others.length === 0, "first start must run exactly one program");
    token = processStartToken(seat.pid);
    assert.ok(token);
    before = endingState(root, space, name, seat.uid);
    assert.equal(before.seat?.lifecycle, seat.uid, "the fixture launch needs a product-written seat record");
    return seat;
  };
  try {
    run("ext", "add", extension);
    writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\n---\nWork.\n`);
    started = true;
    run("up", "--detach", "--space", space, "--server", server, ...(action === "terminal-ctrl-c" ? ["--no-manager"] : []));
    assert.equal(readStackJournal(root), undefined, "use the pidfile launcher, not the controller stack");
    const seat = action === "terminal-ctrl-c"
      ? await ctrlC(root, env, ["supervise", "--space", space, "--server", server, "--runtime", "pty"], launch)
      : launch();
    if (action === "forced-down" || action === "forced-down-with-agents") {
      const withAgents = action === "forced-down-with-agents";
      const result = execAt(root, ["down", "--yes", ...(withAgents ? ["--with-agents"] : [])]);
      assert.equal(identityVerdict(managerPid!, managerToken!), "gone", "the pinned Manager must be gone after forced down");
      await until(() => identityVerdict(seat.pid, token!) === "gone" ? true : undefined, "the process-bound fixture seat to end with its Manager");
      const initial = readObservation<{ signal: string; requestVersion: number | null }>(scratch, "manager-send.json");
      const forced = readObservation<{ signal: string; disk: EndingEvidence }>(scratch, "forced-manager-send.json");
      assert.equal(readFileSync(join(scratch, "manager-unresponsive"), "utf8"), "SIGTERM");
      assert.equal(initial?.signal, "SIGTERM");
      assert.equal(forced?.signal, "SIGKILL");
      if (withAgents) assert.equal(initial?.requestVersion, 1, "the existing pinned with-agents request must be armed");
      finished = result.status === 0;
      assert.equal(readLaunches(scratch).length, 1, "no new program was expected during this down");
      printEndingEvidence(action, { before, initial, forced, after: endingState(root, space, name, seat.uid), status: result.status });
      assert.equal(result.status, 0, "the forced stop did not complete as a whole-stack down");
      return forced?.disk.endings.some(({ state }) => state === "requested") === true;
    }
    if (action === "gone-folder-down") {
      renameSync(root, join(scratch, "moved"));
      assert.equal(endingState(root, space, name, seat.uid).seat, null, "the registered root is missing its seat record");
      assert.equal(endingState(join(scratch, "moved"), space, name, seat.uid).seat?.lifecycle, seat.uid);
      const stopped = JSON.parse(runAt(outside, ["down", "--space", space, "--yes", "--json"]));
      assert.equal(stopped.result.kind, "gone-root-stack-stop");
      assert.ok(stopped.result.members.some((member: { role: string; pid: number; result: string }) =>
        member.role === "manager" && member.pid === managerPid && member.result === "stopped"));
      assert.equal(identityVerdict(managerPid!, managerToken!), "gone");
      finished = true;
    } else if (action !== "terminal-ctrl-c") {
      run("down", "--yes", ...(action === "preserved-down" ? ["--preserve-state"] : []));
      finished = action === "legacy-down";
    }
    await until(() => identityVerdict(seat.pid, token!) === "gone" ? true : undefined, "the original fixture process to end");
    const after = endingState(root, space, name, seat.uid);
    const first = readObservation<{ signal: string; disk: EndingEvidence }>(scratch, "seat-send.json");
    const request = readObservation<{ signal: string; requestVersion: number | null }>(scratch, "manager-send.json");
    assert.equal(first?.signal, action === "preserved-down" ? "SIGKILL" : "SIGTERM", "the expected first seat signal must reach the fixture");
    if (action === "gone-folder-down") {
      if (existsSync(root)) renameSync(root, join(scratch, "recreated"));
      mkdirSync(join(root, ".cotal"), { recursive: true, mode: 0o700 });
      // The former tree stays moved. Start a private empty stack at its registered path and check
      // that the missing record cannot cause a second execution.
      const empty = recordSmokeSandbox({ root, cotalHome, xdgConfigHome: xdg });
      const restart = spawnSync(process.execPath, [binary, "up", "--detach", "--space", space, "--server", server], { cwd: root, env, encoding: "utf8", timeout: 180_000 });
      try {
        assert.equal(restart.status, 0, "the registered root must actually be started again");
        const afterStart = endingState(root, space, name, seat.uid);
        const launchCount = readLaunches(scratch).length;
        printEndingEvidence(action, { before, first, after, afterStart, launchCount });
        if (launchCount !== 1) throw new ReopenedConfirmedStop("a new Manager ran a seat from the stopped missing root; stop the build");
        return first?.disk.seat === null && after.seat === null && afterStart.seat === null && afterStart.endings.length === 0 && launchCount === 1;
      } finally {
        const args = ["down", "--yes"];
        const options = { cwd: root, env, encoding: "utf8" as const, timeout: 180_000 };
        assertSmokeSandboxDown(empty, args, options);
        const cleanup = spawnSync(process.execPath, [binary, ...args], options);
        if (cleanup.status !== 0) {
          replacementCleanupFailed = true;
          throw new Error("could not confirm stop of the replacement fixture stack");
        }
      }
    }
    if (action === "legacy-down") assert.equal(request?.signal, "SIGTERM", "the retained CLI must signal the pinned Manager");
    const signal = readObservation(scratch, "signal.json");
    printEndingEvidence(action, { before, first, request: request ?? null, signal: signal ?? null, after, launchCount: readLaunches(scratch).length });
    if (action === "legacy-down") {
      finished = false;
      env.ENDING_MODEL_BOOT = randomUUID();
      try { run("up", "--detach"); }
      finally { delete env.ENDING_MODEL_BOOT; }
      const launchCount = readLaunches(scratch).length;
      printEndingEvidence("legacy-down-successor", { after: endingState(root, space, name, seat.uid), modeledBoot: true, launchCount });
      if (launchCount !== 1) throw new ReopenedConfirmedStop("confirmed stop ran again; stop the build");
    }
    if (action === "preserved-down") printEndingEvidence("preserved-down-resume", preservedResume(root, scratch, space, seat, env, run));
    return first?.disk.endings.some((ending) => ending.state === "requested") === true &&
      (action !== "legacy-down" || request?.requestVersion != null);
  } finally {
    if (started && !finished) {
      if (action === "gone-folder-down" && existsSync(join(scratch, "moved"))) {
        if (existsSync(root)) renameSync(root, join(scratch, "recreated"));
        renameSync(join(scratch, "moved"), root);
      }
      run("down", "--yes");
    }
    if (!replacementCleanupFailed) rmSync(scratch, { recursive: true, force: true });
  }
}

function preservedResume(root: string, scratch: string, space: string, seat: Launch, env: Record<string, string>, run: (...args: string[]) => string) {
  const cut = readMaintenanceJournal(root);
  assert.ok(cut?.state === "ready", "preservation must actually commit");
  const { inventory } = readMaintenanceResumeDocument(root, cut.resume);
  const agents = (inventory as { agents: { name: string; identity: { lifecycleUid: string } }[] }).agents;
  assert.deepEqual(agents.map(({ name, identity }) => [name, identity.lifecycleUid]), [[name, seat.uid]]);
  assert.equal(readLaunches(scratch).length, 1, "the cut must leave the fixture down");
  const modeledBoot = randomUUID();
  env.ENDING_MODEL_BOOT = modeledBoot;
  try { run("up", "--detach"); }
  finally { delete env.ENDING_MODEL_BOOT; }
  const [, resumed, ...extras] = readLaunches(scratch);
  assert.ok(resumed && extras.length === 0);
  assert.notEqual(resumed.pid, seat.pid);
  assert.equal(resumed.uid, seat.uid);
  assert.equal(resumed.session, seat.session);
  assert.equal(readMaintenanceJournal(root), undefined, "normal up must consume the preservation cut");
  const resumedDisk = endingState(root, space, name, seat.uid);
  assert.notEqual(bootIdentity(), modeledBoot);
  assert.equal(resumedDisk.seat?.boot, modeledBoot, "the successor must observe the changed boot supplied by the fixture");
  return { cut: cut.state, modeledBoot: true, resumedDisk, sameLifecycle: true, sameSession: true, launchCount: 2 };
}

const selected = process.argv.find((arg) => arg.startsWith("--cell="))?.slice("--cell=".length);
const actions = ["preserved-down", "terminal-ctrl-c", "legacy-down", "gone-folder-down", "forced-down", "forced-down-with-agents"] as const;
assert.ok(selected === undefined || actions.some((action) => action === selected), `unknown CLI ending cell: ${selected}`);
for (const action of actions) {
  if (selected !== undefined && action !== selected) continue;
  const label = action === "gone-folder-down" ? "gone-folder down leaves no recoverable record at the registered root" : `${action} records a requested end`;
  try { suite.check(label, await cliCell(action)); }
  catch (error) {
    if (error instanceof ReopenedConfirmedStop) throw error;
    suite.check(`${label} (fixture or action failed)`, false, error);
  }
}
suite.finish();
