import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { writeSecretFile, writeSecretFileCreateOnly } from "@cotal-ai/core";
import { bootIdentity, managerMachineId, seatRecordPath, spaceSegment, win32ProcessBinding, windowsCommandLine, windowsEnvironmentBlock } from "@cotal-ai/workspace";
import { recordObservedManagerEnd } from "@cotal-ai/seat";
import { daemonPaths, daemonPathsFor } from "./endpoint.js";
import { readManagerFrame, readWindowsManagerRecord, windowsManagerHost, windowsManagerLaunch } from "./manager-host-win32.js";
import { managerTask } from "./manager-host-win32-task.js";
import { listenManagerPipe } from "./manager-host-win32-pipe.js";
import type { ManagerTicket } from "./manager-host.js";

async function run(): Promise<void> {
  const [file, unit] = process.argv.slice(2);
  if (process.platform !== "win32" || !file || !unit) throw new Error("Manager custody requires its Windows launch receipt");
  const ticket = readWindowsManagerRecord(file) as ManagerTicket;
  console.error("Windows Manager receipt read");
  const launch = windowsManagerLaunch({ file, unit, socket: "", identity: "" }, ticket);
  const space = launch.args[launch.args.indexOf("--space") + 1];
  const home = launch.args[launch.args.indexOf("--session-directory") + 1];
  if (!space || !home || resolve(process.execPath).toLowerCase() !== resolve(launch.task.argv[0]!).toLowerCase() ||
      JSON.stringify(process.argv.slice(1)) !== JSON.stringify(launch.task.argv.slice(1))) throw new Error("The Manager custodian does not match the recorded task action");
  const env = { ...process.env, ...launch.env, COTAL_HOME: home };
  const paths = launch.args.includes("--explicit-daemon-home") ? daemonPathsFor(home) : daemonPaths(env, home);
  const where = windowsManagerHost.location(home, space, paths, ticket);
  if (where.file !== file || where.unit !== unit) throw new Error("Invalid Manager task coordinates");
  const instances = await managerTask(launch.task, "inspect");
  const instance = instances?.[0];
  if (instances?.length !== 1 || instance?.pid !== process.pid || instance.session <= 0) throw new Error("Task Scheduler did not identify this custodian as an interactive action");
  console.error("Windows Manager task identity confirmed");
  const native = win32ProcessBinding();
  const birth = native.creationToken(process.pid);
  if (!birth) throw new Error("The Manager custodian's creation time is unavailable");
  const custodian = { pid: process.pid, birth, session: instance.session };
  const log = join(launch.root, `manager-${ticket.nonce.slice(0, 12)}.log`);
  writeSecretFileCreateOnly(log, "");
  const args = [...launch.args, "--supervised-windows-manager", where.unit];
  const childEnv = { ...env, COTAL_MANAGER_INVOCATION: instance.invocation, COTAL_MANAGER_CUSTODIAN: JSON.stringify(custodian) };
  let child: ReturnType<typeof native.launch>;
  let drained = false;
  const close = listenManagerPipe(`${where.socket}-job`, socket => {
    void readManagerFrame(socket, 1000).then(request => {
      if (request?.nonce !== ticket.nonce || request.pid !== child.pid || request.birth !== child.token) { socket.destroy(); return; }
      if (request.kind === "drain") {
        drained = native.drain(20_000) === "drained";
        socket.end(`${JSON.stringify({ ok: drained })}\n`);
      } else if (request.kind === "verify") {
        const ok = !drained && native.rootExit() === undefined && native.inJob(child.pid) === true;
        socket.end(`${JSON.stringify({ ok, members: ok ? native.jobProcesses() : [] })}\n`);
      }
      else socket.destroy();
    }).catch(() => socket.destroy());
  });
  try {
    console.error("Windows Manager job pipe opened; starting Manager");
    child = native.launch({ application: launch.node, commandLine: windowsCommandLine(launch.node, args), cwd: launch.root,
      environment: windowsEnvironmentBlock(childEnv), log });
    console.error(`Windows Manager job started PID ${child.pid}`);
    let exit;
    while (!drained && (exit = native.rootExit()) === undefined) await delay(250);
    if (!drained) {
      try {
        const boot = bootIdentity();
        if (boot) recordObservedManagerEnd({
          recordsDir: dirname(seatRecordPath(launch.root, space, "agent")), endingsDir: join(launch.root, ".cotal", "seat-endings", spaceSegment(space)),
          boot, host: managerMachineId(), manager: { pid: child.pid, start: child.token },
        }, "unexplained", "windows-manager-root-exit", Date.now());
      } catch { /* The job remains owned and must drain. */ }
      if (native.drain(20_000) !== "drained") throw new Error("The Manager job did not drain");
    }
    if (exit) throw new Error(`The hosted Manager exited with Windows code ${exit}; read ${log}`);
  } finally { close(); }
}

try { await run(); }
catch (error) {
  const file = process.argv[2];
  if (file) {
    try { writeSecretFile(`${file}.failure`, error instanceof Error ? error.message : String(error)); }
    catch { /* The original startup error still determines the task result. */ }
  }
  throw error;
}
