// Subprocess fixture only: never invokes systemd or changes linger. Records operation names, not argv.
import { spawn, spawnSync } from "node:child_process";
import { readFileSync, appendFileSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { basename } from "node:path";
const context = JSON.parse(readFileSync(process.env.DAEMON_UNIT_FIXTURE, "utf8"));
const args = process.argv.slice(2);
if (context.toolOutput) console.error(context.toolOutput);
/** The tool dies at this step, or answers nothing until its caller ends it. */
function unanswered(operation) {
  if (context.dieAt !== operation && context.hangAt !== operation) return;
  appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
  if (context.dieAt === operation) process.kill(process.pid, "SIGKILL");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
}
function rememberFileState(state) {
  context.unitFileState = state;
  writeFileSync(process.env.DAEMON_UNIT_FIXTURE, `${JSON.stringify(context)}\n`);
}
function changeDuringLinger(phase) {
  if (context.changeSourceDuringLinger === phase) writeFileSync(context.publication[0], "changed unit\n");
  if (context.changeDirectoryDuringLinger === phase) chmodSync(context.config, 0o777);
}
let operation;
if (basename(process.argv[1]) === "loginctl") {
  if (args[0] === "show-user") {
    operation = "linger-read";
    console.log(context.lingerFile ? readFileSync(context.lingerFile, "utf8") : "Linger=yes");
    if (context.changeDirectoryOnLingerRead) chmodSync(context.changeDirectoryOnLingerRead, 0o777);
    if (context.lingerFile && readFileSync(context.lingerFile, "utf8") === "Linger=yes\n") changeDuringLinger("read");
  } else if (args[0] === "enable-linger" && context.lingerFile) {
    operation = "enable-linger";
    // Installation must already be recoverable before this persistent change is submitted.
    if (!context.publication.every((path) => existsSync(path))) process.exit(90);
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    if (context.denyLinger) process.exit(1);
    writeFileSync(context.lingerFile, "Linger=yes\n");
    changeDuringLinger("enable");
    process.exit(0);
  } else process.exit(88);
} else if (basename(process.argv[1]) === "busctl" && context.mainPid && context.execStart) {
  if (args.slice(-3).join(" ") !== "ExecStartEx ExecStopEx ExecStopPostEx") process.exit(89);
  const property = data => JSON.stringify({ type: "a(sasasttttuii)", data });
  console.log(property([[context.execStart[0], context.execStart, [], "0", "0", "0", "0", context.execPid ?? context.mainPid, 0, 0]]));
  console.log(property([]));
  console.log(property([]));
  process.exit(0);
} else if (args.includes("show-environment")) {
  if (context.failShowEnvironment) process.exit(1);
  operation = "directory-read";
  console.log(context.environmentOutput ?? `HOME=${context.home}\nXDG_CONFIG_HOME=${context.config}${context.cotalHome ? `\nCOTAL_HOME=${context.cotalHome}` : ""}`);
} else if (args.includes("show")) {
  // The unit is the first argument after `show` that is neither an option nor the value of a separate `--property` or `-p`, as
  // systemctl reads it: `show --no-pager <unit>`, `show <unit> --no-pager` and `show --property LoadState <unit>` name one unit.
  const afterShow = args.slice(args.indexOf("show") + 1);
  const unit = afterShow.find((arg, index) => !arg.startsWith("-") && afterShow[index - 1] !== "--property" && afterShow[index - 1] !== "-p");
  if (unit === "*") {
    operation = "all-units-read";
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    if (context.failAllUnitsShow) process.exit(1);
    if (typeof context.allUnitsOutput === "string") {
      console.log(context.allUnitsOutput);
      process.exit(0);
    }
    const rows = context.units.map((u) => `Id=${u}\nNeedDaemonReload=${context.needDaemonReload ?? "no"}`);
    rows.push(`Id=other-user.service\nNeedDaemonReload=${context.otherUnitNeedDaemonReload ?? "no"}`);
    console.log(rows.join("\n\n"));
    process.exit(0);
  }
  operation = "unit-read";
  // With `recordLoadState`, a read of LoadState alone records what it answered, `failed` when the unit is unknown here, so a
  // cell can tell a unit reported not found from a read that failed. Without it the calls log is as before.
  const requestedProperties = args.flatMap((arg, index) => arg.startsWith("--property=") ? [arg.slice(11)]
    : (args[index - 1] === "--property" || args[index - 1] === "-p") ? [arg] : []);
  const loadStateOnly = context.recordLoadState === true && args.includes("--value") && requestedProperties.length === 1 && requestedProperties[0] === "LoadState";
  if (!context.units.includes(unit)) {
    if (loadStateOnly) appendFileSync(context.calls, JSON.stringify({ operation, loadState: "failed" }) + "\n");
    process.exit(89);
  }
  if (context.changeSourceDuringUnitRead && args.includes("--property=FragmentPath")) {
    context.recoveryUnitReads = (context.recoveryUnitReads ?? 0) + 1;
    writeFileSync(process.env.DAEMON_UNIT_FIXTURE, `${JSON.stringify(context)}\n`);
    if (context.recoveryUnitReads === 2) appendFileSync(context.changeSourceDuringUnitRead, "\n# changed during recovery verification\n");
  }
  const fields = {
    Id: unit,
    // With `managerKnows` naming a file, the user manager knows the unit while that file exists, with or without a unit file.
    // With `unitFileUnknown`, it reports the unit not found even while its unit file exists.
    LoadState: context.unitFileUnknown === true || context.observeMissingUnit && !existsSync(`${context.config}/systemd/user/${unit}`)
      && !(typeof context.managerKnows === "string" && existsSync(context.managerKnows)) ? "not-found" : "loaded",
    FragmentPath: `${context.config}/systemd/user/${unit}`,
    DropInPaths: context.dropInPaths ?? "",
    NeedDaemonReload: context.needDaemonReload ?? "no",
    OOMPolicy: context.oomPolicy ?? "stop",
    UnitFileState: context.unitFileState ?? (context.denyLinger ? "disabled" : "enabled"),
    ActiveState: context.activeState ?? (context.slowRestart === true || (typeof context.activatingUntil === "number" && Date.now() < context.activatingUntil) ? "activating" : "active"),
    ...(context.mainPid ? { Transient: "no", MainPID: context.mainPid, ControlPID: "0", SubState: "running", InvocationID: "1".repeat(32), WorkingDirectory: context.workingDirectory ?? "", Job: "0" } : {}),
  };
  const requested = requestedProperties;
  if (args.includes("--value") && requested.length === 1 && requested[0] === "UnitFileState") operation = "autostart-read";
  if (operation === "autostart-read" && context.failAutostartRead) {
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    process.exit(1);
  }
  unanswered(operation);
  // With `pauseLoadState` naming a file, LoadState read number `pauseAt` (1 unless set) says it is waiting and waits for the test
  // before it answers, so a cell can change the state between that read and the caller's checks after it.
  const loadStateRead = loadStateOnly ? readFileSync(context.calls, { encoding: "utf8", flag: "a+" }).split("\n").filter((line) => line.includes("\"loadState\"")).length + 1 : 0;
  if (loadStateOnly && typeof context.pauseLoadState === "string" && loadStateRead === (context.pauseAt ?? 1)) {
    writeFileSync(`${context.pauseLoadState}.waiting`, "waiting\n");
    while (!existsSync(`${context.pauseLoadState}.go`)) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (loadStateOnly) { console.log(fields.LoadState); appendFileSync(context.calls, JSON.stringify({ operation, loadState: fields.LoadState }) + "\n"); process.exit(0); }
  else if (args.includes("--value") && requested.length === 1 && requested[0] in fields) console.log(fields[requested[0]]);
  else if (requested.length) { for (const key of requested) if (key in fields) console.log(`${key}=${fields[key]}`); }
  else console.log(`Id=${unit}\nLoadState=loaded\nFragmentPath=${fields.FragmentPath}\nDropInPaths=${fields.DropInPaths}\nNeedDaemonReload=${fields.NeedDaemonReload}`);
} else {
  operation = ["daemon-reload", "enable", "disable", "start", "stop", "restart"].find((op) => args.includes(op));
  if (!operation || (operation !== "daemon-reload" && !context.units.includes(args.at(-1)))) process.exit(89);
  if (operation === "daemon-reload" && context.failDaemonReload) {
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    process.exit(1);
  }
  if (operation === "enable" && context.failEnable) {
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    process.exit(1);
  }
  if (operation === "disable" && context.failDisable) {
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    process.exit(1);
  }
  if (operation === "restart" && (context.failRestart || context.killOnRestart)) {
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    if (context.killOnRestart) { try { process.kill(process.ppid, "SIGKILL"); } catch { /* the caller is already gone */ } }
    process.exit(context.failRestart ? 1 : 0);
  }
  if (operation === "restart" && context.slowRestart) {
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    const settle = Number(context.settleMs) > 0 ? Number(context.settleMs) : 8_000;
    context.activatingUntil = Date.now() + settle;
    writeFileSync(process.env.DAEMON_UNIT_FIXTURE, `${JSON.stringify(context)}\n`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200_000);
    process.exit(1);
  }
  if (operation === "restart" && Number(context.restartDelayMs) > 0) {
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(context.restartDelayMs));
    process.exit(0);
  }
  if (operation === "enable" || (operation === "disable" && !context.ignoreDisable)) rememberFileState(operation === "enable" ? "enabled" : "disabled");
  unanswered(operation);
  if (operation === "stop" && context.failStop) {
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    process.exit(1);
  }
  if (operation === "start" && context.failStart) {
    appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
    process.exit(1);
  }
  if (operation === "start" && context.nativeEntry) {
    const args = [context.nativeEntry, "daemon", "serve"];
    const options = {
      cwd: context.home,
      env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: context.home, COTAL_HOME: context.cotalHome, XDG_CONFIG_HOME: context.config, XDG_RUNTIME_DIR: context.rt, DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off" },
      stdio: "ignore",
    };
    if (context.startedPidFile) {
      const daemon = spawn(process.execPath, args, { ...options, detached: true });
      writeFileSync(context.startedPidFile, String(daemon.pid), { mode: 0o600 });
      daemon.unref();
    } else spawnSync(process.execPath, args, { ...options, timeout: 10_000 });
  }
}
appendFileSync(context.calls, JSON.stringify({ operation }) + "\n");
