/**
 * `cotal daemon stop` is a real subcommand. It turns off automatic start and then stops
 * the recorded service, leaving the installation in place. `cotal daemon start` turns
 * automatic start back on.
 *
 * The shipped command table is the `subcommands` array in `bin/daemon/command.ts`, the same
 * table dispatch reads. The first five checks count that entry from the source the binary
 * ships, not a copy of the table.
 *
 * On Linux the rest drive the built CLI through the recording systemd stand-in. That stand-in
 * never calls the host service manager. macOS and Windows were not run.
 *
 * Run: pnpm smoke:daemon-stop
 */
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { CommandFailure, exitCode, spaceSegment } from "@cotal-ai/workspace";
import { ptySpawn } from "../../implementations/cli/smoke/_console-pty.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { holdLifetime, processBirth } from "../daemon/lifetime.js";

const { check, finish } = createSuite();
const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "../daemon/command.ts"), "utf8");
const tableStart = source.indexOf("subcommands: [");
const runEnd = source.indexOf("prepareMeshTarget: false,\n  examples:", tableStart);
const table = tableStart >= 0 && runEnd > tableStart ? source.slice(tableStart, runEnd) : "";
const names = [...table.matchAll(/\{ name: "([a-z0-9-]+)"/g)].map((match) => match[1]!);
const stop = /\{ name: "stop", usage: "([^"]+)"[\s\S]*?flagNames: \[([^\]]+)\]/.exec(table);
const flags = stop?.[2]?.match(/"([a-z-]+)"/g)?.map((flag) => flag.slice(1, -1)) ?? [];
const parentUsage = /usage: "([^"]*daemon[^"]*)"/.exec(source)?.[1] ?? "";

check("the shipped command table was read", names.includes("start") && names.includes("install") && names.includes("uninstall"), names);
check("daemon stop is one entry in that table", names.filter((name) => name === "stop").length === 1, names);
check("daemon stop takes --daemon-home, --yes, --dry-run, --json and --plain",
  ["daemon-home", "yes", "dry-run", "json", "plain"].every((flag) => flags.includes(flag)), flags);
check("daemon stop usage names the command", stop?.[1]?.startsWith("cotal daemon stop") === true, stop?.[1]);
check("the parent usage lists stop beside start", parentUsage.includes("<name|") && parentUsage.includes("|stop|") && parentUsage.includes("|start|"), parentUsage);

if (process.platform === "linux") {
  await (async () => {
  const root = mkdtempSync(join(tmpdir(), "daemon-stop-"));
  const daemon = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
  const fixture = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
  const cotal = join(root, "cotal");
  const home = join(cotal, "daemon");
  const config = join(root, "config");
  const unitDir = join(config, "systemd", "user");
  const calls = join(root, "calls.jsonl");
  const contextFile = join(root, "context.json");
  for (const leaf of [join(root, "home"), cotal, config, join(root, "rt"), join(root, "native"), join(root, "state"), home, unitDir]) mkdirSync(leaf, { recursive: true, mode: 0o700 });
  const resolvedHome = realpathSync(home);
  const resolvedConfig = realpathSync(config);
  const unitName = `cotal-daemon-${createHash("sha256").update(resolvedHome).digest("hex").slice(0, 16)}.service`;
  const unitPath = join(resolvedConfig, "systemd", "user", unitName);
  const node = process.execPath;
  const unitBytes = `[Unit]\nDescription=Cotal daemon smoke\n[Service]\nEnvironment=PATH="/usr/bin"\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${node}" "${node}" daemon serve --daemon-home "${resolvedHome}"\n[Install]\nWantedBy=default.target\n`;
  writeFileSync(unitPath, unitBytes, { mode: 0o600 });
  const receipt = {
    v: 1,
    mechanism: "systemd-user",
    unit: unitName,
    unitPath,
    unitSha256: createHash("sha256").update(unitBytes).digest("hex"),
    installedAt: "2026-01-01T00:00:00.000Z",
    daemonHome: resolvedHome,
  };
  writeFileSync(join(home, "service-unit.json"), `${JSON.stringify(receipt)}\n`, { mode: 0o600 });
  const context = { home: realpathSync(join(root, "home")), config: resolvedConfig, calls, units: [unitName], unitFileState: "enabled", environmentOutput: `HOME=${realpathSync(join(root, "home"))}\nXDG_CONFIG_HOME=${resolvedConfig}` };
  writeFileSync(contextFile, `${JSON.stringify(context)}\n`, { mode: 0o600 });
  for (const tool of ["systemctl", "loginctl"]) writeFileSync(join(root, "native", tool), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key)));
  Object.assign(env, {
    HOME: context.home, USER: "smoke", LOGNAME: "smoke", COTAL_HOME: join(root, "cotal"),
    XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: join(root, "rt"), XDG_STATE_HOME: join(root, "state"),
    PATH: `${join(root, "native")}:/usr/bin:/bin`, DAEMON_UNIT_FIXTURE: contextFile, NO_COLOR: "1", ...smokeTelemetryOff,
  });
  const operations = (): string[] => existsSync(calls)
    ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { operation: string }).operation)
    : [];
  const run = (verb: string, extra: string[] = []) => {
    const result = spawnSync(process.execPath, [daemon, "daemon", verb, "--daemon-home", home, "--json", ...extra], {
      cwd: root, env, encoding: "utf8", timeout: 60_000,
    });
    const doc = result.stdout ? JSON.parse(result.stdout) as { result?: { state?: string; autostart?: string }; error?: { message?: string; remedy?: string; cause?: { code?: string; detail?: { autostart?: string } } } } : undefined;
    return { status: result.status, doc, stderr: result.stderr, error: result.error?.message, text: `${result.stdout}${result.stderr}` };
  };
  const before = operations().length;
  const dry = run("stop", ["--dry-run"]);
  const dryOps = operations().slice(before);
  check("dry-run stop changes nothing", dry.status === 0 && dry.doc?.result?.state === "would-stop" && !dryOps.some((op) => op === "disable" || op === "stop" || op === "enable" || op === "start") && existsSync(unitPath) && existsSync(join(home, "service-unit.json")), dry);
  const stopped = run("stop", ["--yes"]);
  const stoppedOps = operations().slice(before);
  check("stop disables automatic start and then stops", stopped.status === 0 && stopped.doc?.result?.state === "stopped"
    && stoppedOps.indexOf("disable") >= 0 && stoppedOps.indexOf("disable") < stoppedOps.lastIndexOf("stop"), stoppedOps);
  check("stop keeps the unit and the receipt", existsSync(unitPath) && readFileSync(unitPath, "utf8") === unitBytes && existsSync(join(home, "service-unit.json")));
  const status = run("status");
  const remedy = status.doc?.error?.remedy ?? "";
  const message = status.doc?.error?.message ?? "";
  check("status says the service was stopped and names cotal daemon start, not systemctl",
    status.status === 2 && message.includes("You stopped the background service") && remedy.includes("cotal daemon start") && !remedy.includes("systemctl") && !message.includes("systemctl"),
    status.doc?.error);
  const resumed = spawnSync(process.execPath, [daemon, "daemon", "start", "--daemon-home", home, "--plain"], { cwd: root, env, encoding: "utf8", timeout: 30_000 });
  const { daemonCommandCopy } = await import("../daemon/guidance.js");
  check("start directs the readiness check to the service it started", resumed.status === 0 && resumed.stdout.includes(`\`${daemonCommandCopy("status", resolvedHome)}\``));
  const resumedOps = operations().slice(stoppedOps.length + before);
  const resumedMarker = join(resolvedHome, "service-stopped-by-you");
  check("start turns automatic start back on and then starts", resumed.status === 0
    && resumedOps.indexOf("enable") >= 0 && resumedOps.indexOf("enable") < resumedOps.lastIndexOf("start") && !existsSync(resumedMarker), resumedOps);
  const desktop = (body: Record<string, unknown>) => {
    const result = spawnSync(process.execPath, [daemon, "daemon", "desktop", "--daemon-home", home], {
      cwd: root, env, encoding: "utf8", timeout: 30_000, input: `${JSON.stringify(body)}\n`,
    });
    const frames = result.stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { event?: string; ok?: boolean; result?: { state?: string; agents?: string[] }; error?: { code?: string; detail?: { installed?: boolean; stopped?: string } } });
    return { status: result.status, frame: frames.at(-1), stderr: result.stderr };
  };
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "enabled" })}\n`);
  const asked = operations().length;
  const plainStop = desktop({ op: "stop", confirm: true, agents: [] });
  const plainOps = operations().slice(asked);
  check("the app stop request disables and then stops when no agent is running", plainStop.status === 0 && plainStop.frame?.ok === true && plainStop.frame.result?.state === "stopped"
    && plainOps.indexOf("disable") >= 0 && plainOps.indexOf("disable") < plainOps.lastIndexOf("stop") && existsSync(unitPath), plainStop.frame);
  const beforeStoppedStatus = operations().length;
  const afterStop = desktop({ op: "status" });
  check("status after an intentional stop says stopped by you", afterStop.frame?.ok === false && afterStop.frame?.error?.code === "NOT_RUNNING" && afterStop.frame.error.detail?.installed === true && afterStop.frame.error.detail.stopped === "by-you", afterStop.frame);
  const marker = join(resolvedHome, "service-stopped-by-you");
  check("an intentional stop writes the person-stop marker", existsSync(marker));
  const watched = desktop({ op: "status-watch" });
  check("status-watch after an intentional stop says stopped by you", watched.frame?.ok === false && watched.frame?.error?.code === "NOT_RUNNING" && watched.frame.error.detail?.installed === true && watched.frame.error.detail.stopped === "by-you", watched.frame);
  const stoppedStatusOps = operations().slice(beforeStoppedStatus);
  check("desktop status and status-watch never call the service manager after an intentional stop", stoppedStatusOps.length === 0, stoppedStatusOps);
  const appStart = desktop({ op: "start" });
  const appStartOps = operations().slice(asked + plainOps.length);
  check("the app start request enables and then starts", appStart.status === 0 && appStart.frame?.ok === true && appStart.frame.result?.state === "start-requested"
    && appStartOps.indexOf("enable") >= 0 && appStartOps.indexOf("enable") < appStartOps.lastIndexOf("start"), appStart.frame);
  const extra = desktop({ op: "stop", confirm: true, extra: true });
  check("the app stop request rejects a field it does not take", extra.frame?.ok === false && extra.frame?.error?.code === "BAD_REQUEST", extra.frame);
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "enabled" })}\n`);
  const unexpected = desktop({ op: "status" });
  check("status of an unexpected stop has no by-you marker", unexpected.frame?.ok === false && unexpected.frame?.error?.code === "NOT_RUNNING" && unexpected.frame.error.detail?.installed === true && unexpected.frame.error.detail.stopped === undefined, unexpected.frame);
  check("an unexpected stop leaves no person-stop marker", !existsSync(marker));
  const askedAgain = operations().length;
  const confirmAlone = desktop({ op: "stop", confirm: true });
  check("confirm without the agent list does not stop", confirmAlone.frame?.error?.code === "BAD_REQUEST" && !operations().slice(askedAgain).some((op) => op === "disable" || op === "stop"), confirmAlone.frame);
  const changed = desktop({ op: "stop", confirm: true, agents: ["someone-else"] });
  check("a confirmed app stop goes ahead when other agents run by then", changed.frame?.result?.state === "stopped" && operations().slice(askedAgain).includes("stop"), changed.frame);
  const beforeNoTerminal = operations().length;
  const noTerminal = run("stop");
  check("no terminal and no --yes stops nothing", noTerminal.status !== 0 && (noTerminal.doc?.error?.message ?? "").includes("There is no terminal") && !operations().slice(beforeNoTerminal).includes("disable"), noTerminal.doc?.error);
  // No service answers here. Whether one runs is what the system and the lifetime lock say.
  const beforeStates = readFileSync(contextFile);
  const unanswered = (activeState: string) => {
    writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(beforeStates.toString()), activeState })}\n`);
    return run("stop").doc?.error?.message;
  };
  const noAgents = "There is no terminal to ask. Confirm with --yes; nothing was stopped";
  const unreadAgents = "There is no terminal to ask. Cotal could not read which agents are running; any that are stop with the background service. Confirm with --yes; nothing was stopped";
  const states = { active: unanswered("active"), activating: unanswered("activating"), unknown: unanswered(""), failed: unanswered("failed"), inactive: unanswered("inactive") };
  check("a service that the system calls running and that doesn't answer is not taken for one without agents", states.active === unreadAgents && states.activating === unreadAgents && states.unknown === unreadAgents, states);
  check("a stopped service has no agents to name", states.failed === noAgents && states.inactive === noAgents, states);
  const lifetime = holdLifetime(daemonPathsFor(resolvedHome).lock);
  let locked: string | undefined;
  try { locked = unanswered("inactive"); } finally { lifetime.release(); }
  check("neither is one whose lifetime lock is held", locked === unreadAgents && unanswered("inactive") === noAgents, locked);
  writeFileSync(contextFile, beforeStates);
  const units = existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n").filter(Boolean).map((line) => (JSON.parse(line) as { unit?: string }).unit).filter((unit): unit is string => !!unit) : [];
  const saved = JSON.parse(readFileSync(contextFile, "utf8")) as { units?: string[]; unitFileState?: string };
  const settled = JSON.parse(readFileSync(contextFile, "utf8")) as Record<string, unknown>;
  const toolOutput = "tool-output-marker";
  // No step that fails keeps the service running. Only automatic start can be left in another state, and the answer says which.
  for (const [when, fault, autostart, left] of [
    ["the disable request fails", { failDisable: true }, "on", "enabled"],
    ["the disable request lands and then times out", { hangAt: "disable" }, "off", "disabled"],
    ["the read after it fails", { failAutostartRead: true }, "unknown", "disabled"],
    ["the read after it dies", { dieAt: "autostart-read" }, "unknown", "disabled"],
    ["the read after it gives an unknown state", { ignoreDisable: true, unitFileState: toolOutput }, "unknown", toolOutput],
    ["automatic start stays on", { ignoreDisable: true }, "on", "enabled"],
    ["the stop request fails", { failStop: true }, "off", "disabled"],
    ["the stop request dies", { dieAt: "stop" }, "off", "disabled"],
  ] as const) {
    rmSync(marker, { force: true });
    writeFileSync(contextFile, `${JSON.stringify({ ...settled, unitFileState: "enabled", toolOutput, ...fault })}\n`);
    const from = operations().length;
    const ended = run("stop", ["--yes"]);
    const steps = operations().slice(from).filter((op) => op !== "directory-read" && op !== "unit-read");
    const state = (JSON.parse(readFileSync(contextFile, "utf8")) as { unitFileState?: string }).unitFileState;
    check(`when ${when}, the service is still stopped, automatic start is reported ${autostart} and no tool output is shown`, ended.status === 0 && ended.doc?.result?.state === "stopped"
      && ended.doc.result.autostart === autostart && !ended.text.includes(toolOutput) && JSON.stringify(steps) === JSON.stringify(["disable", "autostart-read", "stop"]) && state === left && existsSync(marker), { status: ended.status, doc: ended.doc, steps, state });
  }
  writeFileSync(contextFile, `${JSON.stringify({ ...settled, unitFileState: "enabled", ignoreDisable: true })}\n`);
  const warned = spawnSync(process.execPath, [daemon, "daemon", "stop", "--daemon-home", home, "--yes", "--plain"], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
  // A Manager record that cannot be verified: the stop names its space, goes on, and is still remembered as the person's.
  const stray = join(home, "daemon", spaceSegment("alpha"));
  mkdirSync(stray, { recursive: true, mode: 0o700 });
  writeFileSync(join(stray, "manager-unit.json"), "{}\n", { mode: 0o600 });
  writeFileSync(contextFile, `${JSON.stringify({ ...settled, unitFileState: "enabled" })}\n`);
  rmSync(marker, { force: true });
  const unverified = run("stop", ["--yes"]);
  const left = (result: unknown) => (result as { unconfirmed?: string[] } | undefined)?.unconfirmed;
  check("a stop with a Manager that cannot be verified names its space and is recorded", unverified.status === 0 && unverified.doc?.result?.state === "stopped" && JSON.stringify(left(unverified.doc.result)) === '["alpha"]' && existsSync(marker), unverified);
  const unverifiedApp = desktop({ op: "stop", confirm: true, agents: [] });
  check("the app is told which space is not confirmed", unverifiedApp.frame?.result?.state === "stopped" && JSON.stringify(left(unverifiedApp.frame.result)) === '["alpha"]', unverifiedApp.frame);
  rmSync(stray, { recursive: true, force: true });
  check("a stop whose automatic start stays on says that the service may start again", warned.status === 0 && warned.stdout.includes("may start again by itself"), { status: warned.status, stdout: warned.stdout, stderr: warned.stderr });
  rmSync(marker, { force: true });
  writeFileSync(contextFile, `${JSON.stringify({ ...settled, unitFileState: "enabled" })}\n`);
  writeFileSync(unitPath, `${unitBytes}# changed\n`);
  const beforeChanged = operations().length;
  const changedFile = run("stop", ["--yes"]);
  check("a changed service file refuses the stop before any step, without a step name", changedFile.status === 2 && changedFile.doc?.error !== undefined && changedFile.doc.error.cause === undefined && !operations().slice(beforeChanged).some((op) => op === "disable" || op === "stop"), { status: changedFile.status, error: changedFile.doc?.error });
  // Other accounts can change a folder on the way to the service file. That refuses a start, and it never keeps the service running.
  const natives = (from: number) => operations().slice(from).filter((op) => op === "enable" || op === "start" || op === "disable" || op === "stop").join(" ");
  for (const [where, folder] of [["the config folder", config], ["the service file's own folder", unitDir]] as const) {
    chmodSync(folder, 0o777);
    const open = operations().length;
    check(`a changed service file still refuses the stop while others can change ${where}`, run("stop", ["--yes"]).status === 2 && natives(open) === "", natives(open));
    writeFileSync(unitPath, unitBytes);
    const refused = run("start");
    check(`a start is refused while others can change ${where}, and says which one with the command that fixes it`, refused.status === 2 && natives(open) === ""
      && refused.doc?.error?.message?.includes(`${folder} is writable by every local account`) === true && refused.doc.error.remedy === `chmod go-w ${folder}`, { doc: refused.doc, natives: natives(open) });
    rmSync(marker, { force: true });
    const terminal = run("stop", ["--yes"]);
    check(`the terminal's stop goes ahead while others can change ${where}`, terminal.status === 0 && terminal.doc?.result?.state === "stopped" && terminal.doc.result.autostart === "off" && natives(open) === "disable stop" && existsSync(marker), { doc: terminal.doc, natives: natives(open) });
    writeFileSync(contextFile, `${JSON.stringify({ ...settled, unitFileState: "enabled" })}\n`);
    rmSync(marker, { force: true });
    const window = desktop({ op: "stop", confirm: true, agents: [] });
    check(`the app's stop goes ahead while others can change ${where}`, window.frame?.result?.state === "stopped" && natives(open) === "disable stop disable stop" && existsSync(marker), { frame: window.frame, natives: natives(open) });
    chmodSync(folder, 0o700);
    writeFileSync(contextFile, `${JSON.stringify({ ...settled, unitFileState: "enabled" })}\n`);
    writeFileSync(unitPath, `${unitBytes}# changed\n`);
  }
  writeFileSync(unitPath, unitBytes);
  const extensions = join(config, "cotal", "extensions");
  mkdirSync(extensions, { recursive: true, mode: 0o700 });
  writeFileSync(join(extensions, "extensions.json"), "{", { mode: 0o600 });
  const beforeList = operations().length;
  const listRefused = run("start");
  const listStopped = run("stop", ["--yes"]);
  check("an extension list that can't be read refuses a start and not a stop", listRefused.status !== 0 && listStopped.status === 0 && listStopped.doc?.result?.state === "stopped" && natives(beforeList) === "disable stop", { start: listRefused.text, stop: listStopped.doc, natives: natives(beforeList) });
  rmSync(join(extensions, "extensions.json"));
  writeFileSync(contextFile, `${JSON.stringify(settled)}\n`);
  check("the fixture recorded one service", saved.units?.length === 1 && saved.units[0] === unitName && saved.unitFileState === "disabled" && units.every((unit) => unit === unitName), saved);
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "enabled" })}\n`);
  const marked = run("stop", ["--yes"]);
  const markedStatus = run("status");
  check("a stop writes a private marker and status reads it", marked.status === 0 && existsSync(marker) && (lstatSync(marker).mode & 0o777) === 0o600 && (markedStatus.doc?.error?.message ?? "").includes("You stopped the background service"), markedStatus.doc?.error);
  const markedContext = readFileSync(contextFile, "utf8");
  writeFileSync(contextFile, JSON.stringify({ ...JSON.parse(markedContext), failShowEnvironment: true }));
  const managerDown = run("status");
  writeFileSync(contextFile, markedContext);
  const next = managerDown.doc?.error?.remedy ?? "";
  check("intentional stop with no reachable user manager keeps the stop message and points to a login session, not start",
    managerDown.status === 2 && managerDown.doc?.error?.message === "You stopped the background service. It stays installed."
    && next.includes("run from a logged-in session") && !next.includes("cotal daemon start"), managerDown.doc?.error);
  const removed = run("uninstall", ["--yes"]);
  check("uninstall removes the person-stop marker", removed.status === 0 && !existsSync(marker), removed.doc);
  writeFileSync(marker, "\n", { mode: 0o600 });
  const reinstalled = run("install");
  check("install clears a marker left from a service that was removed", reinstalled.status === 0 && !existsSync(marker), reinstalled.doc);
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "disabled" })}\n`);
  writeFileSync(marker, "stopped\n", { mode: 0o600 });
  const alreadyInstalled = run("install");
  check("install on an already-installed service leaves the stop marker", alreadyInstalled.status === 0 && existsSync(marker) && (alreadyInstalled.doc?.error?.message ?? "") === "", { status: alreadyInstalled.status, error: alreadyInstalled.doc?.error, marker: existsSync(marker) });
  writeFileSync(marker, "stopped\n", { mode: 0o600 });
  const beforeSetup = operations().length;
  const setupStart = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { existsSync } from 'node:fs';
    import { runSetup } from './bin/dist/daemon/setup.js';
    import { daemonPathsFor } from './bin/dist/daemon/endpoint.js';
    const [home, marker] = process.argv.slice(1);
    // The recording supervisor logs start before its reply reaches setup. Wait for setup to clear
    // the marker after that reply, then exit without waiting for later requests to the fake daemon.
    const deadline = performance.now() + 20_000;
    const watch = setInterval(() => {
      if (!existsSync(marker)) process.exit(0);
      if (performance.now() >= deadline) {
        console.error('setup did not clear the stop marker within 20 seconds');
        process.exit(1);
      }
    }, 25);
    try {
      await runSetup({ space: 'smoke', version: 'test', waitSeconds: 0, paths: daemonPathsFor(home, process.env), daemonHome: home, report() {} });
    } finally { clearInterval(watch); }
  `, resolvedHome, marker], { cwd: join(here, "../.."), env, encoding: "utf8", timeout: 30_000 });
  const setupOps = operations().slice(beforeSetup);
  const markerRemains = existsSync(marker);
  check("setup after a stop enables before it starts and clears the marker", setupStart.status === 0 && setupOps.indexOf("enable") >= 0 && setupOps.indexOf("enable") < setupOps.lastIndexOf("start") && !markerRemains, { status: setupStart.status, stderr: setupStart.stderr, setupOps, markerRemains });
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "disabled" })}\n`);
  writeFileSync(marker, "stopped\n", { mode: 0o600 });
  const beforeDirectInstall = operations().length;
  const appScript = [
    "import { readFileSync } from 'node:fs';",
    "import { registerHooks } from 'node:module';",
    "import { Readable, Writable } from 'node:stream';",
    "registerHooks({ load(url, context, next) {",
    "  const loaded = next(url, context);",
    "  const source = Buffer.isBuffer(loaded.source) ? loaded.source.toString('utf8') : loaded.source;",
    "  if (String(url).endsWith('/daemon/desktop-path.js') && typeof source === 'string') {",
    // A login shell would rebuild PATH and drop the fixture tools, so the probe runs the shell without -l and -i.
    // The patch must match: an unpatched probe would reach the machine's own systemctl.
    "    const loginArgs = '[\"-l\", ...(interactive ? [\"-i\"] : []), \"-c\", print]';",
    "    if (!source.includes(loginArgs)) { process.stderr.write('the PATH probe arguments changed; update this fixture\\n'); process.exit(3); }",
    "    return { format: loaded.format, shortCircuit: true, source: source.replace(loginArgs, '[\"-c\", print]') };",
    "  }",
    "  return loaded;",
    "}});",
    "const { runDesktopBridge } = await import('./bin/dist/daemon/desktop.js');",
    "const { daemonPathsFor } = await import('./bin/dist/daemon/endpoint.js');",
    "const home = process.argv[1];",
    "const calls = JSON.parse(readFileSync(process.env.DAEMON_UNIT_FIXTURE, 'utf8')).calls;",
    // Earlier cells already recorded a start, so only a start recorded by this install ends the wait.
    "const recorded = readFileSync(calls, 'utf8').length;",
    "const watch = setInterval(() => {",
    "  if (readFileSync(calls, 'utf8').slice(recorded).includes('\"start\"')) { clearInterval(watch); process.exit(0); }",
    "}, 100);",
    "const input = Readable.from(['{\"op\":\"install\"}\\n']);",
    "const output = new Writable({ write(chunk, _e, done) { process.stderr.write(chunk); done(); } });",
    "await runDesktopBridge({ version: 'test', resolveTarget: () => ({ paths: daemonPathsFor(home, process.env), home }), input, output });",
  ].join("\n");
  const direct = spawnSync(process.execPath, ["--input-type=module", "-e", appScript, resolvedHome], { cwd: join(here, "../.."), env, encoding: "utf8", timeout: 30_000 });
  const directOps = operations().slice(beforeDirectInstall);
  check("the app install start after a stop enables before it starts and clears the marker", direct.status === 0 && directOps.indexOf("enable") >= 0 && directOps.indexOf("enable") < directOps.lastIndexOf("start") && !existsSync(marker), { status: direct.status, stderr: direct.stderr, directOps });
  writeFileSync(marker, "\n", { mode: 0o600 });
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "disabled", failStart: true })}\n`);
  const startFailed = run("start");
  check("a start that fails after turning automatic start back on disables it again and keeps the marker",
    startFailed.status !== 0 && (startFailed.doc?.error?.message ?? "").includes("Automatic start is off") && (startFailed.doc?.error?.message ?? "").includes("cotal daemon start") && existsSync(marker), startFailed.doc?.error);
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), failStart: false })}\n`);

  // The service was set up with a Node that needs the files beside it, as conda's does. Its copy answers as the system's loader does.
  const receiptFile = join(resolvedHome, "service-unit.json"), goodReceipt = readFileSync(receiptFile), goodUnit = readFileSync(unitPath, "utf8");
  const digest = (bytes: string) => createHash("sha256").update(bytes).digest("hex");
  const loader = '#!/bin/sh\necho "$0: error while loading shared libraries: libnode.so.137: cannot open shared object file" >&2\nexit 127\n';
  const lonely = join(resolvedHome, "service-node", `${digest(loader)}-node`), lonelyUnit = goodUnit.replace(/^ExecStart="[^"]*"/m, `ExecStart="${lonely}"`);
  mkdirSync(dirname(lonely), { recursive: true, mode: 0o700 });
  writeFileSync(lonely, loader, { mode: 0o700 });
  writeFileSync(unitPath, lonelyUnit);
  writeFileSync(receiptFile, `${JSON.stringify({ ...JSON.parse(goodReceipt.toString("utf8")), unitSha256: digest(lonelyUnit) })}\n`, { mode: 0o600 });
  const beforeLonely = operations().length;
  const lonelyDone = (["start", "install"] as const).map(verb => ({ verb: verb as string, ...run(verb) })), stillStopped = existsSync(marker);
  rmSync(marker, { force: true });
  lonelyDone.push({ verb: "status", ...run("status") });
  writeFileSync(marker, "\n", { mode: 0o600 });
  check("a service whose own Node can't run by itself: start, install and status say so with the way out, nothing is turned on, and it stays stopped",
    lonelyUnit !== goodUnit && lonelyDone.every(({ status, doc }) => status === 2 && doc?.error?.message?.includes("It needs the file libnode.so.137, which wasn't found.") === true && doc.error.remedy?.includes("not one from conda") === true)
      && natives(beforeLonely) === "" && stillStopped, { lonelyDone, natives: natives(beforeLonely) });
  // The same service while it runs, because the person told systemd where its libraries are.
  const lock = join(resolvedHome, "daemon.lock"), noLock = existsSync(lock) ? readFileSync(lock) : undefined;
  writeFileSync(lock, `${JSON.stringify({ v: 1, pid: process.pid, start: processBirth(process.pid), startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  const beforeRunning = operations().length, runningDone = (["install", "start"] as const).map(verb => ({ verb, ...run(verb) }));
  check("the same service while it runs: install and start answer as they do for every other service",
    runningDone.every(({ status }) => status === 0) && natives(beforeRunning).includes("start") && !existsSync(marker), { runningDone, natives: natives(beforeRunning) });
  if (noLock) writeFileSync(lock, noLock, { mode: 0o600 }); else rmSync(lock);
  writeFileSync(marker, "\n", { mode: 0o600 });
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "disabled" })}\n`);
  rmSync(lonely);
  writeFileSync(unitPath, goodUnit);
  writeFileSync(receiptFile, goodReceipt, { mode: 0o600 });

  const runtime = mkdtempSync(join("/tmp", "cotal-rt-"));
  chmodSync(runtime, 0o700);
  const liveEnv = { ...env, XDG_RUNTIME_DIR: runtime };
  const livePaths = daemonPathsFor(resolvedHome, liveEnv);
  mkdirSync(livePaths.dir!, { recursive: true, mode: 0o700 });
  chmodSync(livePaths.parent!, 0o700);
  chmodSync(livePaths.dir!, 0o700);
  const birth = processBirth(process.pid);
  writeFileSync(livePaths.lock, `${JSON.stringify({ v: 1, pid: process.pid, start: birth, startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  let readable = true, changingWorker = false;
  const statusNow = () => ({
    state: "ready", protocol: 1, version: "test", pid: process.pid, startedAt: "t", uptimeMs: 1,
    managers: [{ space: "acme", state: changingWorker ? "answering" : "starting", restarts: 0 }],
    ...(changingWorker ? {} : { agents: readable ? [] : [{ space: "s", state: "unread", observedAt: "t" }] }),
  });
  const server = createServer((socket: Socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const request = JSON.parse(buffer.slice(0, end)) as { id?: string; op?: string };
      buffer = buffer.slice(end + 1);
      const result = request.op === "daemon-stop" ? { version: "test" } : statusNow();
      socket.write(`${JSON.stringify({ v: 1, id: request.id ?? null, ok: true, result })}\n`);
    });
  });
  await new Promise<void>((resolve) => server.listen(livePaths.socket, resolve));
  chmodSync(livePaths.socket, 0o600);
  const live = (verb: string, extra: string[] = []) => new Promise<{ status: number | null; doc?: { result?: { state?: string; agents?: string[] }; error?: { message?: string; native?: { code?: string; detail?: { agents?: string[] } } } }; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [daemon, "daemon", verb, "--daemon-home", home, "--json", ...extra], { cwd: root, env: liveEnv });
    let stdout = "", stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("close", (status) => resolve({ status, doc: stdout ? JSON.parse(stdout) : undefined, stderr }));
  });
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "enabled" })}\n`);
  const disables = () => operations().filter((op) => op === "disable").length;
  const beforeDisables = disables();
  const named = await live("stop", ["--yes"]);
  check("a starting Manager is named and the stop includes it", named.status === 0 && named.doc?.result?.agents?.includes("Manager for acme") === true && named.stderr.includes("Stopping these: Manager for acme.") && disables() === beforeDisables + 1, named);
  const app = (body: Record<string, unknown>) => new Promise<{ result?: { state?: string; unread?: boolean; agents?: string[] }; error?: unknown } | undefined>((resolve) => {
    const child = spawn(process.execPath, [daemon, "daemon", "desktop", "--daemon-home", home], { cwd: root, env: liveEnv });
    let stdout = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stdin.end(`${JSON.stringify(body)}\n`);
    child.on("close", () => { const frames = stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as { result?: { state?: string } }); resolve(frames.at(-1)); });
  });
  const confirmed = await app({ op: "stop", confirm: true, agents: ["agent:s:gone"] });
  check("a confirmed app stop does not compare the agents again", confirmed?.result?.state === "stopped" && disables() === beforeDisables + 2, confirmed);
  readable = false;
  const unreadAsk = await app({ op: "stop" });
  check("agents that cannot be read are asked about as such, and nothing is stopped by the question", unreadAsk?.result?.state === "needs-confirm" && unreadAsk.result.unread === true
    && JSON.stringify(unreadAsk.result.agents) === "[]" && disables() === beforeDisables + 2, unreadAsk);
  const unreadStop = await app({ op: "stop", confirm: true, agents: [] });
  check("agents that cannot be read do not keep a confirmed app stop from stopping the service", unreadStop?.result?.state === "stopped" && disables() === beforeDisables + 3, unreadStop);
  const unreadYes = await live("stop", ["--yes"]);
  check("agents that cannot be read do not keep a terminal stop from stopping the service", unreadYes.status === 0 && unreadYes.doc?.result?.state === "stopped"
    && unreadYes.stderr.includes("could not read which agents are running") && disables() === beforeDisables + 4, unreadYes);
  readable = true;
  const confirmedYes = await new Promise<{ code: number; text: string }>((resolve) => {
    let text = "";
    const pty = ptySpawn(process.execPath, [daemon, "daemon", "stop", "--daemon-home", home, "--yes", "--json"], { name: "xterm-256color", cols: 100, rows: 30, cwd: root, env: liveEnv as Record<string, string> });
    pty.onData((data) => { text += data; });
    pty.onExit((event) => resolve({ code: event.exitCode, text }));
  });
  const yesLine = confirmedYes.text.indexOf("Stopping these: Manager for acme.");
  const yesJson = confirmedYes.text.indexOf('"state":"stopped"');
  check("--yes on a terminal names the agents before the stop", confirmedYes.code === 0 && yesLine >= 0 && yesJson > yesLine, { code: confirmedYes.code, text: confirmedYes.text });
  const declined = await new Promise<{ code: number; text: string }>((resolve) => {
    let text = "";
    const pty = ptySpawn(process.execPath, [daemon, "daemon", "stop", "--daemon-home", home], { name: "xterm-256color", cols: 100, rows: 30, cwd: root, env: liveEnv as Record<string, string> });
    let open = true;
    pty.onData((data) => { text += data; if (open && text.includes("[y/N]")) { open = false; pty.write("n\n"); } });
    pty.onExit((event) => resolve({ code: event.exitCode, text }));
  });
  check("a declined prompt names the Manager, says nothing was stopped, and exits 0", declined.code === 0 && declined.text.includes("Manager for acme") && declined.text.includes("Nothing was stopped.") && !declined.text.includes("90 seconds") && !declined.text.includes("start again with the service"), { code: declined.code, text: declined.text });
  // A service that is changing its worker answers for its Managers and leaves the agents out, while they go on.
  const statusText = () => new Promise<string>((resolve) => {
    const child = spawn(process.execPath, [daemon, "daemon", "status", "--daemon-home", home, "--plain"], { cwd: root, env: liveEnv });
    let text = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => { text += chunk.toString("utf8"); });
    child.on("close", () => resolve(text));
  });
  const notListed = "didn't list the running agents";
  const listedStatus = await statusText(), beforeChanging = disables();
  changingWorker = true;
  const changingStatus = await statusText(), changingAsk = await app({ op: "stop" }), changingRefusal = await live("stop");
  const changingStop = await new Promise<{ code: number; text: string }>((resolve) => {
    let text = "", open = true;
    const pty = ptySpawn(process.execPath, [daemon, "daemon", "stop", "--daemon-home", home], { name: "xterm-256color", cols: 100, rows: 30, cwd: root, env: liveEnv as Record<string, string> });
    pty.onData((data) => { text += data; if (open && text.includes("[y/N]")) { open = false; pty.write("n\n"); } });
    pty.onExit((event) => resolve({ code: event.exitCode, text }));
  });
  changingWorker = false;
  check("a status without the agent list says that the agents weren't listed", changingStatus.includes("Manager: acme") && changingStatus.replace(/\s+/g, " ").includes(notListed) && listedStatus.includes("Manager: acme") && !listedStatus.replace(/\s+/g, " ").includes(notListed), { changingStatus, listedStatus });
  check("the app's stop question says that the agents could not be read when the service leaves them out", changingAsk?.result?.state === "needs-confirm" && changingAsk.result.unread === true, changingAsk);
  check("without a terminal the refusal says so too", changingRefusal.status === 1 && changingRefusal.doc?.error?.message?.includes("could not read which agents are running") === true, changingRefusal);
  check("a terminal stop asks first when the service leaves its agents out, and a no stops nothing", changingStop.code === 0 && changingStop.text.includes("could not read which agents are running") && changingStop.text.includes("Nothing was stopped.") && disables() === beforeChanging, { ...changingStop, disables: disables() - beforeChanging });
  // As in a terminal with another HOME: a service answers, and this home has neither its lock nor one of its spaces.
  const ownLock = readFileSync(livePaths.lock);
  writeFileSync(livePaths.lock, `${JSON.stringify({ v: 1, pid: process.ppid, start: processBirth(process.ppid), startedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
  const beforeUnknown = disables();
  const unknownService = await new Promise<{ code: number; text: string }>((resolve) => {
    let text = "", open = true;
    const pty = ptySpawn(process.execPath, [daemon, "daemon", "stop", "--daemon-home", home], { name: "xterm-256color", cols: 100, rows: 30, cwd: root, env: liveEnv as Record<string, string> });
    pty.onData((data) => { text += data; if (open && text.includes("[y/N]")) { open = false; pty.write("n\n"); } });
    pty.onExit((event) => resolve({ code: event.exitCode, text }));
  });
  const noQuestion = await live("stop");
  writeFileSync(livePaths.lock, ownLock, { mode: 0o600 });
  check("without a terminal it is not stopped either, and the refusal says what --yes ends", noQuestion.status === 1 && disables() === beforeUnknown
    && noQuestion.doc?.error?.message === "There is no terminal to ask. Cotal could not read which agents are running; any that are stop with the background service. Confirm with --yes; nothing was stopped", noQuestion);
  check("a service that this home doesn't know is not stopped without a question", unknownService.code === 0 && unknownService.text.includes("could not read which agents are running") && unknownService.text.includes("Nothing was stopped.") && disables() === beforeUnknown, unknownService);
  let handshake: ((request: { op?: string; commit?: boolean }) => { ok: true; result: { version: string } } | { ok: false; error: { code: string; message: string } } | undefined) | undefined;
  const prior = server.listeners("connection").slice();
  server.removeAllListeners("connection");
  server.on("connection", (socket: Socket) => {
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end < 0) return;
      const request = JSON.parse(buffer.slice(0, end)) as { id?: string; op?: string; commit?: boolean };
      buffer = buffer.slice(end + 1);
      const directed = handshake?.(request);
      if (directed === undefined && handshake) return;
      const result = directed ?? (request.op === "daemon-stop" ? { version: "test" } : statusNow());
      const ok = directed && "ok" in directed ? directed.ok : true;
      const body = ok ? { result: "result" in result ? result.result : result } : { error: "error" in result ? result.error : undefined };
      socket.write(`${JSON.stringify({ v: 1, id: request.id ?? null, ok, ...body })}\n`);
    });
  });
  const probeStop = (mode: string, timeout = 20_000) => new Promise<{ status: number | null; stderr: string; doc?: { failed?: { message: string; code?: string; native?: string; cause?: string }; autostart?: string; calls: string[]; enabled: boolean; started: boolean; marker: boolean } }>((resolve) => {
    const script = [
      "import { existsSync, readFileSync, rmSync } from 'node:fs';",
      "import { stopInstalled, startInstalled } from './bin/dist/daemon/install.js';",
      "import { daemonPathsFor } from './bin/dist/daemon/endpoint.js';",
      "import { CommandFailure } from './packages/workspace/dist/index.js';",
      "const mode = process.argv[1];",
      "const home = process.argv[2];",
      // A module the stop loads compares its own path with this argument, so it has to name a file.
      "process.argv[1] = process.execPath;",
      "const calls = [];",
      "let enabled = true;",
      "let started = false;",
      "const service = {",
      "  mechanism: mode === 'ending' ? 'launchd-agent' : 'scheduled-task',",
      "  prepareStop() { calls.push('prepare'); if (mode === 'foreign') throw new CommandFailure('refused', 'CONFLICT', 'another task'); if (mode === 'prepare-fails') throw new Error('disable refused'); enabled = false; },",
      "  finishStop() { calls.push('finish'); if (mode === 'ending') process.kill(JSON.parse(readFileSync(daemonPathsFor(home, process.env).lock, 'utf8')).pid, 'SIGTERM'); },",
      "  plan() { throw new Error('unused'); }, publish() {}, register() {}, check() {},",
      "  stopped() { return !enabled; },",
      "  start(_receipt, resume) { started = true; if (resume) enabled = true; },",
      "  isEnabled() { throw new Error('print-disabled failed'); },",
      "  stop() {}, restart() {}, remove() {},",
      "};",
      "let stopped;",
      "let failed;",
      "try {",
      "  if (mode === 'unread') await startInstalled({ state: home }, home, undefined, undefined, true, { service });",
      "  else { rmSync(home + '/service-stopped-by-you', { force: true }); stopped = await stopInstalled(daemonPathsFor(home, process.env), home, service, mode === 'not-allowed' ? () => { throw new CommandFailure('refused', 'CONFLICT', 'another copy set it up'); } : undefined); }",
      "} catch (error) {",
      "  failed = { message: error instanceof Error ? error.message : String(error), code: error && error.code, native: error && error.native && error.native.code, cause: error && error.cause && (error.cause.message || String(error.cause)), causeNative: error && error.cause && error.cause.native && error.cause.native.code };",
      "}",
      "console.log(JSON.stringify({ failed, autostart: stopped && stopped.autostart, calls, enabled, started, marker: existsSync(home + '/service-stopped-by-you') }));",
    ].join("\n");
    const child = spawn(process.execPath, ["--input-type=module", "-e", script, mode, resolvedHome], { cwd: join(here, "../.."), env: liveEnv, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "", stderr = "", settled = false;
    const timer = setTimeout(() => child.kill(), timeout);
    child.stdout?.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr?.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("close", (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const doc = stdout.trim() ? JSON.parse(stdout) as { failed?: { message: string; code?: string; native?: string; cause?: string; causeNative?: string }; autostart?: string; calls: string[]; enabled: boolean; started: boolean; marker: boolean } : undefined;
      resolve({ status, stderr, doc });
    });
  });
  handshake = (request) => request.op === "daemon-stop" && !request.commit ? { ok: false, error: { code: "DEPENDENCY_UNAVAILABLE", message: "provenance is unknown" } } : undefined;
  const endedAnyway = (probe: Awaited<ReturnType<typeof probeStop>>, autostart = "off") => probe.doc?.failed === undefined && probe.doc?.autostart === autostart
    && JSON.stringify(probe.doc.calls) === JSON.stringify(["prepare", "finish"]) && probe.doc.marker;
  const refused = await probeStop("refuse", 100_000);
  check("a service that refuses to be asked is ended all the same", endedAnyway(refused), refused);
  handshake = () => undefined;
  const silent = await probeStop("silent", 100_000);
  check("a service that does not answer is ended all the same", endedAnyway(silent), silent);
  handshake = (request) => request.commit ? { ok: false, error: { code: "OPERATION_UNKNOWN", message: "commit failed" } } : { ok: true, result: { version: "test" } };
  const commitFailed = await probeStop("commit", 100_000);
  check("a service that does not confirm its end is ended all the same", endedAnyway(commitFailed), commitFailed);
  const keptOn = await probeStop("prepare-fails", 100_000);
  check("a service whose automatic start cannot be turned off is ended, and that is reported", endedAnyway(keptOn, "unknown"), keptOn);
  const foreign = await probeStop("foreign", 100_000);
  check("a task that is not the recorded one is refused before anything ends", foreign.doc?.failed?.code === "CONFLICT" && JSON.stringify(foreign.doc.calls) === JSON.stringify(["prepare"]) && !foreign.doc.marker, foreign);
  const notAllowed = await probeStop("not-allowed", 100_000);
  check("a stop that its caller doesn't allow refuses before anything changes", notAllowed.doc?.failed?.code === "CONFLICT" && notAllowed.doc.failed.message === "another copy set it up"
    && notAllowed.doc.calls.length === 0 && notAllowed.doc.enabled && !notAllowed.doc.marker, notAllowed);
  // launchd can answer `bootout` while the service is still ending: the job is gone and the lifetime lock is still held.
  const fixtureLifetime = readFileSync(livePaths.lock);
  const ending = spawn(process.execPath, ["--input-type=module", "-e", "import { holdLifetime } from './bin/dist/daemon/lifetime.js'; holdLifetime(process.argv[1]); process.on('SIGTERM', () => setTimeout(() => process.exit(0), 1500)); setInterval(() => {}, 1000); console.log('held');", livePaths.lock], { cwd: join(here, "../.."), stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((resolve) => ending.stdout!.once("data", resolve));
  const awaited = await probeStop("ending", 60_000);
  check("a stop waits for a service that is still ending after the system stopped it", endedAnyway(awaited) && (ending.exitCode === 0 || process.platform === "win32"), awaited);
  ending.kill("SIGKILL");
  writeFileSync(livePaths.lock, fixtureLifetime, { mode: 0o600 });
  handshake = undefined;
  const preStart = new Error("timed out connecting to the fixture pipe");
  writeFileSync(marker, "stopped\n", { mode: 0o600 });
  const { startInstalled, disableFailedPersonStart, personStopped, windowsPersonStartFailure } = await import("../daemon/install.js");
  const taskReceipt = { v: 1 as const, unit: "task", unitPath: "task.xml", unitSha256: "0", installedAt: "t" };
  let preStartRollbacks = 0;
  let failed: unknown;
  try { await startInstalled(livePaths, resolvedHome, undefined, undefined, true, { windowsFailure: windowsPersonStartFailure(preStart, false, () => { preStartRollbacks++; return true; }) }); }
  catch (error) { failed = error; }
  check("a Windows pipe-open failure is returned unchanged without disabling the task and keeps the stop marker", failed === preStart && preStartRollbacks === 0 && existsSync(marker));
  const missingAction = new Error("the replacement does not have one enabled native task instance");
  const attemptedStart = async (initiallyEnabled: boolean, problem: Error, refuseRollback = false) => {
    const state = { on: initiallyEnabled, rollbacks: 0 };
    // The real adapter calls the attempt marker after ownership checks, then may enable and Run.
    state.on = true;
    const failure = windowsPersonStartFailure(problem, true, () => disableFailedPersonStart({ prepareStop() {
      state.rollbacks++;
      if (state.rollbacks !== 1) throw new Error("the outer disable must not repeat rollback");
      if (refuseRollback) throw new Error("disable refused");
      state.on = false;
    } }, taskReceipt));
    try { await startInstalled(livePaths, resolvedHome, undefined, undefined, true, { windowsFailure: failure }); }
    catch (error) {
      return { ...state, code: error instanceof CommandFailure ? error.code : "", exit: error instanceof CommandFailure ? exitCode(error.outcome, error.code) : undefined, message: error instanceof Error ? error.message : String(error), remedy: error instanceof CommandFailure ? error.remedy ?? "" : "" };
    }
    throw new Error("failed-Start fixture unexpectedly returned success");
  };
  const stoppedAfterFailure = (result: Awaited<ReturnType<typeof attemptedStart>>) => result.code === "OPERATION_UNKNOWN" && result.exit === 3
    && result.message.includes("Nothing was started") && result.message.includes("Automatic start is off") && result.message.includes("cotal daemon start")
    && !result.message.includes("the task was not enabled") && !result.message.includes("Automatic start is on again") && existsSync(marker) && !result.on && result.rollbacks === 1;
  const disabledTask = await attemptedStart(false, missingAction);
  check("windowsPersonStartFailure maps a disabled-task attempt to exit 3, preserves the marker, and rolls back once", stoppedAfterFailure(disabledTask), disabledTask);
  const enabledTask = await attemptedStart(true, missingAction);
  check("windowsPersonStartFailure maps an already-enabled task attempt to exit 3, preserves the marker, and rolls back once", stoppedAfterFailure(enabledTask), enabledTask);
  const unreadableStart = await attemptedStart(false, new Error("the started task's readiness could not be read"));
  check("windowsPersonStartFailure maps an injected unreadable-readiness error to exit 3, preserves the marker, and rolls back once", stoppedAfterFailure(unreadableStart), unreadableStart);
  let turnedOff = 0, untouched: unknown;
  try { await startInstalled(livePaths, resolvedHome, undefined, undefined, true, { windowsFailure: windowsPersonStartFailure(missingAction, true, () => { turnedOff++; return true; }, "wait", () => true) }); }
  catch (error) { untouched = error; }
  check("a failed Windows start that found automatic start on, for a service nobody had stopped, leaves it on and says so", untouched instanceof CommandFailure && untouched.code === "OPERATION_UNKNOWN" && turnedOff === 0
    && untouched.message.includes("Automatic start is still on") && !untouched.message.includes("Nothing was started"), { turnedOff, untouched: String(untouched) });
  let unread: unknown;
  try { await startInstalled(livePaths, resolvedHome, undefined, undefined, true, { windowsFailure: windowsPersonStartFailure(missingAction, true, () => { turnedOff++; return true; }, "wait", () => { throw new Error("no answer"); }) }); }
  catch (error) { unread = error; }
  check("a failed Windows start that can't read automatic start afterwards changes nothing and says so", unread instanceof CommandFailure && unread.code === "OPERATION_UNKNOWN" && turnedOff === 0
    && unread.message.includes("couldn't check whether automatic start is still on") && !unread.message.includes("still on, so"), { turnedOff, unread: String(unread) });
  const loop = join(dirname(marker), "loop");
  symlinkSync(loop, loop);
  check("a stop marker that can't be looked at counts as a stop, and one that isn't there doesn't", personStopped({ state: loop }) && !personStopped({ state: join(dirname(marker), "absent") }), {});
  rmSync(loop);
  writeFileSync(marker, "stopped\n", { mode: 0o600 });
  let prepared = false;
  const disabled = disableFailedPersonStart({ prepareStop() { prepared = true; } }, taskReceipt);
  check("the real failed-start disable turns the task off and keeps the marker", disabled === true && prepared && existsSync(marker), { disabled, prepared });
  const blocked: { on: boolean } = { on: true };
  const kept = disableFailedPersonStart({ prepareStop() { blocked.on = false; throw new Error("disable refused"); } }, taskReceipt);
  check("a failed start whose disable fails keeps the marker", kept === false && blocked.on === false && existsSync(marker), { kept, blocked: blocked.on });
  writeFileSync(marker, "stopped\n", { mode: 0o600 });
  const once = (text: string, sentence: string) => text.split(sentence).length - 1 === 1;
  const commonRead = disabledTask.message;
  check("a failed Windows start whose disable worked says automatic start is off exactly once", once(commonRead, "Automatic start is off") && once(commonRead, "cotal daemon start") && !commonRead.includes("cotal daemon stop") && existsSync(marker) && disabledTask.rollbacks === 1, disabledTask);
  const rollbackRefused = await attemptedStart(true, missingAction, true);
  check("a failed Windows start whose disable failed says automatic start is on exactly once and names stop and start", once(rollbackRefused.message, "Automatic start is on") && once(rollbackRefused.message, "cotal daemon stop") && once(rollbackRefused.message, "cotal daemon start") && rollbackRefused.remedy.includes("cotal daemon stop") && rollbackRefused.remedy.includes("cotal daemon start") && existsSync(marker) && rollbackRefused.on && rollbackRefused.rollbacks === 1, rollbackRefused);
  const bare = mkdtempSync(join(tmpdir(), "daemon-stop-absent-"));
  chmodSync(bare, 0o700);
  const barePaths = daemonPathsFor(bare, process.env);
  mkdirSync(barePaths.dir!, { recursive: true, mode: 0o700 });
  let bareCode = "";
  let bareRead = "";
  let bareRemedy = "";
  let bareCalled = false;
  try {
    await startInstalled(barePaths, bare, undefined, undefined, true, { windows: true });
  } catch (error) {
    const failure = windowsPersonStartFailure(error, false, () => { bareCalled = true; throw new Error("a start that was not attempted must not be disabled"); });
    bareRead = failure instanceof Error ? failure.message : String(failure);
    bareCode = failure instanceof CommandFailure ? failure.code : "";
    bareRemedy = failure instanceof CommandFailure ? failure.remedy ?? "" : "";
  }
  check("a start with nothing installed keeps the not-installed refusal", bareCode === "TARGET_NOT_FOUND" && bareRead === "no scheduled task installation is recorded for this daemon" && !bareRead.includes("Automatic start") && bareRemedy.includes("cotal daemon install") && bareRemedy.includes("cotal daemon serve") && !bareRemedy.includes("cotal daemon stop") && !bareCalled, { bareCode, bareRead, bareRemedy, bareCalled });
  const missingUnit = join(bare, process.platform === "win32" ? "service-task.xml" : "missing-unit.service");
  const mechanism = process.platform === "win32" ? "scheduled-task" : process.platform === "darwin" ? "launchd-agent" : "systemd-user";
  writeFileSync(join(bare, "service-unit.json"), `${JSON.stringify({ v: 1, mechanism, daemonHome: bare, unit: "fixture", unitPath: missingUnit, unitSha256: "0".repeat(64), installedAt: "2026-11-25T00:00:00Z" })}\n`);
  let goneCode = "";
  let goneRead = "";
  let goneCalled = false;
  try {
    await startInstalled(barePaths, bare, undefined, undefined, true, { windows: true });
  } catch (error) {
    const failure = windowsPersonStartFailure(error, false, () => { goneCalled = true; throw new Error("a damaged record must not be disabled"); });
    goneRead = failure instanceof Error ? failure.message : String(failure);
    goneCode = failure instanceof CommandFailure ? failure.code : "";
  }
  check("a start whose recorded unit file is gone keeps that refusal", goneCode === "TARGET_NOT_FOUND" && goneRead.includes(`the recorded unit file ${missingUnit} is gone`) && goneRead.includes("nothing was removed") && !goneRead.includes("Automatic start") && !goneCalled, { goneCode, goneRead, goneCalled });
  rmSync(bare, { recursive: true, force: true });
  if (process.platform !== "win32") {
    const posix = mkdtempSync(join(tmpdir(), "daemon-stop-posix-"));
    chmodSync(posix, 0o700);
    const posixPaths = daemonPathsFor(posix, process.env);
    mkdirSync(posixPaths.dir!, { recursive: true, mode: 0o700 });
    let posixCode = "";
    let posixRead = "";
    try { await startInstalled(posixPaths, posix, undefined, undefined, true); }
    catch (error) {
      posixRead = error instanceof Error ? error.message : String(error);
      posixCode = error instanceof CommandFailure ? error.code : "";
    }
    check("a Linux or macOS start with nothing installed keeps its own refusal", posixCode === "TARGET_NOT_FOUND" && posixRead.includes("no installed unit recorded") && !posixRead.includes("Automatic start"), { posixCode, posixRead });
    rmSync(posix, { recursive: true, force: true });
  }
  writeFileSync(marker, "stopped\n", { mode: 0o600 });
  const readFailure = await probeStop("unread");
  check("a macOS start whose automatic start cannot be read says the service started and leaves no stop marker", readFailure.doc?.started === true && readFailure.doc.enabled === true && readFailure.doc.failed?.code === "TARGET_UNAVAILABLE" && readFailure.doc.failed.message === "the service started, but automatic start could not be read" && readFailure.doc.marker === false, readFailure);
  for (const listener of prior) server.on("connection", listener as (socket: Socket) => void);
  server.close();
  writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "enabled" })}\n`);
  const lockPath = join(resolvedHome, "service-repair.lock");
  const holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const { processStartToken } = await import("@cotal-ai/core");
  writeFileSync(lockPath, `${JSON.stringify({ pid: holder.pid, start: processStartToken(holder.pid!), nonce: "held", ts: Date.now() })}\n`, { mode: 0o600 });
  const held = live("stop", ["--yes"]);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const waiting = existsSync(lockPath);
  holder.kill();
  const released = await held;
  const keeper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  writeFileSync(lockPath, `${JSON.stringify({ pid: keeper.pid, start: processStartToken(keeper.pid!), nonce: "kept", ts: Date.now() })}\n`, { mode: 0o600 });
  const past = await live("stop", ["--yes"]);
  check("a stop goes ahead when another change never lets go of the service-repair lock", past.status === 0 && past.doc?.result?.state === "stopped" && existsSync(lockPath) && keeper.exitCode === null, { status: past.status, error: past.doc?.error });
  keeper.kill();
  rmSync(lockPath, { force: true });

  /** A service that holds its lifetime lock, takes connections without ever answering, and ignores the request to end. */
  const stubborn = async (named = true) => {
    rmSync(livePaths.socket, { force: true });
    rmSync(livePaths.lock, { force: true });
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { createServer } from 'node:net';
      import { chmodSync, writeFileSync } from 'node:fs';
      import { holdLifetime } from './bin/dist/daemon/lifetime.js';
      const [socket, lock, named] = process.argv.slice(1);
      process.on('SIGTERM', () => {});
      holdLifetime(lock);
      if (named !== 'true') writeFileSync(lock, JSON.stringify({ v: 1, pid: process.pid, start: '1', startedAt: 't' }) + '\\n');
      createServer(() => {}).listen(socket, () => { chmodSync(socket, 0o600); console.log('ready'); });
    `, livePaths.socket, livePaths.lock, String(named)], { cwd: join(here, "../.."), env: liveEnv, stdio: ["ignore", "pipe", "inherit"] });
    await new Promise<void>((resolve, reject) => { child.stdout!.once("data", () => resolve()); child.once("exit", () => reject(new Error("the stubborn service did not start"))); });
    return child;
  };
  const ended = (child: ReturnType<typeof spawn>) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve(true)
    : new Promise<boolean>((resolve) => { const timer = setTimeout(() => resolve(false), 5000); child.once("exit", () => { clearTimeout(timer); resolve(true); }); });
  const settle = (patch: Record<string, unknown>) => writeFileSync(contextFile, `${JSON.stringify({ ...JSON.parse(readFileSync(contextFile, "utf8")), unitFileState: "enabled", ...patch })}\n`);
  settle({ failStop: true });
  const deaf = await stubborn();
  const beforeDeaf = operations().length;
  const deafStop = await app({ op: "stop", confirm: true, agents: [] });
  const deafSteps = operations().slice(beforeDeaf).filter((op) => op === "disable" || op === "stop");
  check("a service that ignores everything has its process ended, and the system is asked once more", deafStop?.result?.state === "stopped" && await ended(deaf) && deaf.signalCode === "SIGKILL"
    && JSON.stringify(deafSteps) === JSON.stringify(["disable", "stop", "stop"]) && existsSync(marker), { deafStop, deafSteps, signal: deaf.signalCode });
  settle({ failStop: false });
  const outlives = await stubborn();
  const outlivesStop = await live("stop", ["--yes"]);
  check("a service that outlives the system's own stop has its process ended", outlivesStop.status === 0 && outlivesStop.doc?.result?.state === "stopped" && await ended(outlives) && outlives.signalCode === "SIGKILL", outlivesStop);
  const unnamed = await stubborn(false);
  const unnamedStop = await live("stop", ["--yes"]);
  check("a process that is not the recorded one is never ended, and the stop says that the service still runs", unnamedStop.status === 3 && (unnamedStop.doc?.error?.message ?? "").includes("still running") && unnamed.exitCode === null && unnamed.signalCode === null, unnamedStop);
  unnamed.kill("SIGKILL");
  await ended(unnamed);
  check("a stop waits for the service-repair lock and then stops", waiting && released.status === 0 && !existsSync(lockPath), { waiting, status: released.status, error: released.doc?.error });
  })();
} else {
  console.log(`  ○ Linux stop/start fixture not run on ${process.platform}`);
}

finish();
if (process.exitCode) process.exit(process.exitCode);
