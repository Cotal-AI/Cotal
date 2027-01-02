/**
 * `cotal daemon install` on macOS and Windows: the LaunchAgent and scheduled-task adapters, driven
 * through their shipped plan, publish, register, check and remove steps against owned temporary
 * directories and a recording native runner. Lifecycle tools are recorded, not run, and no
 * user or machine configuration is changed; the runner answers as the OS tool would and records the
 * exact argument vector it was handed.
 *
 * Cells (each asserts exact codes, argument vectors or bytes):
 *  N1 the plist: label derivation, escaped arguments with no shell, KeepAlive and RunAtLoad, a
 *     pinned PATH, and refusals for control characters and relative paths;
 *  N2 the LaunchAgent lifecycle: plan reads `print gui/<uid>/<label>` and treats only 113 as
 *     absent, a loaded label or a plist that is not Cotal's refuses CONFLICT with the file unchanged,
 *     a service of Cotal's own with no record is taken over (its record comes back when it is this
 *     install's own, its job is booted out and replaced when it is another copy's), publish
 *     creates a 0600 plist with the planned digest, register runs `enable` then `bootstrap`, a
 *     changed plist refuses removal, and remove boots out only a loaded label;
 *  N3 the task definition: UTF-16 with a byte order mark, the user's SID on the trigger and the
 *     principal, interactive token at least privilege, and arguments that a Microsoft C runtime
 *     split returns unchanged; `%` and `"` refuse;
 *  N4 the scheduled-task lifecycle: the SID and the task are read by a helper process that gets the
 *     name as data, never as script text, an existing task or definition that is not Cotal's refuses CONFLICT,
 *     one of Cotal's own with no record is taken over even when its program is gone, register runs
 *     `/Create /XML` then `/Run`, a task whose command changed refuses removal, and remove disables,
 *     ends only a running task, and deletes it;
 *  N5 the receipt dispatch on this OS: a receipt from before mechanisms reads as systemd, and a
 *     LaunchAgent receipt refuses CONFLICT here with nothing removed;
 *  N6 Linux built-CLI receipt binding against real files and recording native-tool subprocesses:
 *     valid default/managed receipts work; redirected paths, wrong units and copied homes refuse
 *     before any native mutation or file removal. No real systemd or linger change occurs.
 *  N7 Linux dry-run prerequisites: missing loginctl refuses with recovery guidance in plain and
 *     JSON output; an answering loginctl still plans successfully. Neither writes or mutates.
 *  N8 Linux install planning refuses unrecorded unit paths before any linger or service action,
 *     through both preview formats and apply, for default and explicit daemon homes.
 *  N9 Linux directory preflight and linger ordering through the built CLI: unsafe ancestors and
 *     leaves refuse without writes or native changes; protected paths install, and a failed linger
 *     step leaves a recorded unit for uninstall. Publication rechecks a directory changed after plan.
 *     A source or ancestor changed during linger refuses before native registration.
 *  N10 a default install whose shell home differs from the home the service environment resolves:
 *     plain and JSON refuse CONFLICT before any unit, task or receipt, and name both directories.
 *     No override, a service environment that resolves the same home, and `--daemon-home` stay
 *     allowed. A changed `HOME` refuses on Linux and macOS, for install and setup, and another
 *     spelling of the account's own home does not. On macOS a shell `COTAL_HOME` refuses unless
 *     launchd gives it to the service as well. On Windows the decision runs in process against a stand-in account read: a shell
 *     `COTAL_HOME`, a redirected `LOCALAPPDATA`, both together, an expandable account value, and a
 *     path that differs only in case. Each refusal's printed PowerShell line is applied to that
 *     shell and the decision is run again. The built CLI covers a redirected shell home with the
 *     account's own tools, then the same dry run after that printed line. Registry JSON is
 *     parsed on every platform. A Linux reaches-registration cell requires `would-install`.
 *
 * Real supervisor lifecycle acceptance belongs to daemon-install-real.smoke.mjs on disposable hosts.
 *
 * Run: tsx bin/smoke/daemon-install-native.smoke.ts   (POSIX; the Windows adapter runs on its fake)
 */
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { availableParallelism, homedir, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CommandFailure, spaceSegment } from "@cotal-ai/workspace";
import { mkSecretDir } from "@cotal-ai/core";
import type { DaemonPaths } from "../daemon/endpoint.js";
import { assertScheduledEntry, installationOwner, reconcileInstalledSystemdOomPolicy, repairMissingInstalledProgram, renderDaemonUnit, planUninstall, refreshedDaemonPath, type NativeResult, type NativeRun, type UnitReceipt } from "../daemon/install.js";
import { recordedServiceProgram } from "../daemon/install-identity.js";
import { processBirth } from "../daemon/lifetime.js";
import { serviceApplicationPath } from "../daemon/desktop-path.js";
import { upgradedSystemdOomPolicy } from "../daemon/install-linux-repair.js";
import { nativeRun } from "../daemon/install-native-run.js";
import { finishNativeInstall, installNativeSource } from "../daemon/install-native-intent.js";
import { takeOverLeftover } from "../daemon/install-leftover.js";
import { finishSourceEdit, publishSourceEdit, sourceEditFile } from "../daemon/install-source-edit.js";
import { readReceipt, unitReceiptFile, writeReceipt } from "../daemon/install-receipt.js";
import { nativeDaemonLogBytes } from "../daemon/native-log.js";
import { launchAgentLabel, launchAgentService, missingLaunchAgentProgram, renderLaunchAgent, xmlText } from "../daemon/install-darwin.js";
import { parseDarwinMounts, refuseTemporaryRegistration } from "../daemon/temporary-copy.js";
import { assertServiceRepairPair, readServiceRepair, servicePolicyRepairFile, serviceRepairFile, sourceDigest, type ServiceRepairIntent } from "../daemon/service-repair.js";
import { renderScheduledTask, scheduledTaskName, scheduledTaskService, windowsArgument } from "../daemon/install-win32.js";

import { recoverPausedTask } from "../daemon/restart-recovery.js";
import { daemonCommandCopy, macosServiceEnvironment, parseWindowsHome, readWindowsAccount, serviceHomeMismatch, type WindowsAccountValues } from "../daemon/guidance.js";
import { createSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
Object.assign(process.env, smokeTelemetryOff);

const { check, finish, passed, failed } = createSuite();
for (const scenario of ["old", "absent", "ambiguous", "changed", "pending"] as const) {
  let enables = 0;
  let absent = 0;
  let message = "";
  try {
    message = await recoverPausedTask({
      pendingEnd: scenario === "pending",
      unchanged() { if (scenario === "changed") throw new Error("changed receipt"); },
      async oldAnswers() { return scenario === "old"; },
      async absent() { absent++; if (scenario === "ambiguous") throw new Error("listener ownership unresolved"); },
      enable() { enables++; },
    });
  } catch { /* The assertions below require no enable on ambiguity. */ }
  const safe = scenario === "old" || scenario === "absent";
  check(`recovery policy ${scenario}: only verified safe cases enable autostart`, enables === Number(safe) && (!safe || message.includes(scenario === "old" ? "pinned old daemon" : "no daemon runs")) && (scenario !== "old" || absent === 0));
}

const restartSource = readFileSync(new URL("../daemon/install.ts", import.meta.url), "utf8").split("async function restartWindowsInstalled")[1]!.split("/** Restart only")[0]!;
check("source inspection: production restart retains its pinned socket until finally recovery completes", !restartSource.split("} finally { clearInterval(heartbeat)")[0]!.includes("socket.destroy()") && restartSource.includes("socket?.destroy(); exclusion?.release();"));
check("source inspection: the initial status refusal keeps its own sentence before the ordinary Windows restart can pause the task",
  /phase = "read-status";\s*const initial = await request\("status"\);/.test(restartSource)
  && restartSource.indexOf('await request("status");') < restartSource.indexOf('await task.pause(receipt);')
  && /phase === "read-status".*Cotal couldn't read the background service's status, so nothing was restarted\..*RESTART_FAILED/.test(restartSource));
const code = (fn: () => unknown): string => {
  try { fn(); return "none"; } catch (e) { return e instanceof CommandFailure ? e.code : `throw:${(e as Error).message}`; }
};
/** How a failure ended: refused before any change, or unknown. */
const outcomeOf = (fn: () => unknown): string => {
  try { fn(); return "done"; } catch (e) { return e instanceof CommandFailure ? e.outcome : `throw:${(e as Error).message}`; }
};
/** The refusal's native cause, for refusals that name one (TRANSIENT_LOCATION); `code` keeps the envelope code. */
const nativeCode = (fn: () => unknown): string => {
  try { fn(); return "none"; } catch (e) { return e instanceof CommandFailure ? (e.native?.code ?? e.code) : `throw:${(e as Error).message}`; }
};
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

interface Call { file: string; args: readonly string[]; env?: NodeJS.ProcessEnv; timeoutMs?: number }
/** A native runner that records every call and answers from `answer`. */
function recorder(answer: (call: Call) => Partial<NativeResult>): { run: NativeRun; calls: Call[] } {
  const calls: Call[] = [];
  return { calls, run: (file, args, env, timeoutMs) => {
    const call = { file, args: [...args], ...(env ? { env } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}) };
    calls.push(call);
    return { status: 0, stdout: "", detail: "", ...answer(call) };
  } };
}

// The physical path: macOS puts the temp dir under /var, a symlink, which a protected service
// directory refuses as it would for a user, and the fixture home here stands in for a real one.
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dni-")));
const savedHome = process.env.HOME;
try {
  const uid = process.getuid?.();
  {
    const executable = join(root, "program & test");
    const source = `<key>ProgramArguments</key><array><string>${xmlText(executable)}</string></array>`;
    const unitPath = join(root, "repair.plist");
    writeFileSync(unitPath, source);
    const receipt: UnitReceipt = { v: 1, mechanism: "launchd-agent", unit: "ai.cotal.daemon", unitPath, unitSha256: sourceDigest(source), installedAt: "2026-11-17T00:00:00Z" };
    check("repair distinguishes a genuinely missing program", missingLaunchAgentProgram(receipt));
    writeFileSync(executable, "fixture");
    check("repair leaves an existing program alone", !missingLaunchAgentProgram(receipt));
    rmSync(executable); mkdirSync(executable);
    check("repair refuses a non-file program", code(() => missingLaunchAgentProgram(receipt)) === "CONFLICT");
    rmSync(executable, { recursive: true });
    const nextSource = source.replace("program &amp; test", "new-program");
    const intent: ServiceRepairIntent = { v: 1, receipt, previousSource: source, nextSource, enabled: false, argv: [executable, "/cotal.js", "daemon", "serve"], version: "1.2.3", hostedSpaces: [], phase: "prepared" };
    const nextReceipt = { ...receipt, unitSha256: sourceDigest(nextSource) };
    for (const selectedReceipt of [receipt, nextReceipt]) for (const selectedSource of [source, nextSource]) {
      check("repair resumes either recorded source/receipt crash state", code(() => assertServiceRepairPair(intent, selectedReceipt, selectedSource)) === "none");
    }
    check("repair refuses a changed source", code(() => assertServiceRepairPair(intent, receipt, source + "changed")) !== "none");
    check("repair refuses a changed receipt", code(() => assertServiceRepairPair(intent, { ...receipt, installedAt: "changed" }, source)) !== "none");
  }
  const node = "/opt/cotal/1.2.3/bin/node";
  const bootstrap = fileURLToPath(new URL("../daemon-cwd.js", import.meta.url));
  const argv = [node, "--max-semi-space-size=1", "/opt/cotal/1.2.3/lib/cotal.js", "daemon", "serve", "--daemon-home", "/Users/a b/&<home>"];

  console.log("N1 plist");
  if (process.platform === "linux") {
    const entry = process.argv[1];
    const execArgv = process.execArgv;
    const path = process.env.PATH;
    const homeBefore = process.env.HOME;
    const xdgBefore = process.env.XDG_CONFIG_HOME;
    const unitHome = join(root, "unit-home");
    const unitConfig = join(root, "unit-config");
    mkdirSync(unitHome, { mode: 0o700 });
    mkdirSync(unitConfig, { mode: 0o700 });
    process.env.HOME = unitHome;
    process.env.XDG_CONFIG_HOME = unitConfig;
    process.env.PATH = `${join(unitHome, ".opencode/bin")}:/usr/bin:/bin`;
    process.execArgv = [];
    process.argv[1] = join(process.cwd(), "bin", "dist", "cotal.js");
    try {
      const unit = renderDaemonUnit(join(root, "units"), undefined);
      check("systemd bounds startup and accepts the in-unit readiness helper", unit.bytes.includes("Type=notify\nNotifyAccess=all\nTimeoutStartSec=60\n"));
      check("systemd allows retirement and signals only daemon first", unit.bytes.includes("TimeoutStopSec=90\n") && unit.bytes.includes("KillMode=mixed\n"));
      const expected = [join(unitHome, ".opencode/bin"), "/usr/bin", "/bin", join(unitHome, ".local/bin"), join(unitHome, ".pi/agent/bin")].join(":");
      check("systemd unit appends missing connector installer folders after caller PATH without duplicating existing ones", unit.bytes.includes(`Environment=PATH="${expected}"\n`), unit.bytes);
      check("macOS serviceApplicationPath appends missing connector installer folders after caller PATH", serviceApplicationPath(`${join(unitHome, ".local/bin")}:/usr/bin:/bin`, "darwin", unitHome) === [join(unitHome, ".local/bin"), "/usr/bin", "/bin", join(unitHome, ".opencode/bin"), join(unitHome, ".pi/agent/bin")].join(":"));
      check("systemd keeps daemon, Manager and seats running when a child is OOM-killed", unit.bytes.includes("KillMode=mixed\nOOMPolicy=continue\n"));
      const legacy = unit.bytes.replace("OOMPolicy=continue\n", "");
      check("stock pre-fix unit upgrades to exact OOMPolicy=continue bytes", upgradedSystemdOomPolicy(legacy) === unit.bytes);
      check("older Restart=always stock unit upgrades OOMPolicy=continue", upgradedSystemdOomPolicy("[Service]\nExecStart=\"/bin/node\" \"/cotal.js\" daemon serve\nRestart=always\n")?.includes("Restart=always\nOOMPolicy=continue\n") === true);
      check("unit with explicit OOMPolicy is left unchanged", upgradedSystemdOomPolicy(unit.bytes) === undefined && upgradedSystemdOomPolicy(legacy + "OOMPolicy=stop\n") === undefined);
    } finally {
      process.argv[1] = entry!;
      process.execArgv = execArgv;
      process.env.PATH = path;
      if (homeBefore === undefined) delete process.env.HOME; else process.env.HOME = homeBefore;
      if (xdgBefore === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = xdgBefore;
    }
  }
  {
    check("default label", launchAgentLabel(undefined) === "ai.cotal.daemon");
    check("home label is derived from the home", launchAgentLabel("/x") === `ai.cotal.daemon.${sha("/x").slice(0, 16)}`);
    const { text, sha256 } = renderLaunchAgent({ label: "ai.cotal.daemon", argv, searchPath: "/usr/bin:/bin", workingDirectory: "/Users/a", logPath: "/Users/a/.cotal/daemon/daemon.log" });
    check("arguments are escaped, one string each", text.includes("<string>/Users/a b/&amp;&lt;home&gt;</string>") && (text.match(/<string>/g) ?? []).length === argv.length + 6, text);
    check("directory is carried by the bootstrap's arguments", text.includes(`<string>${xmlText(bootstrap)}</string><string>/Users/a</string><string>daemon</string><string>serve</string>`));
    const alias = renderLaunchAgent({ label: "ai.cotal.daemon", argv: [node, "/usr/local/bin/cotal", "daemon", "serve"], searchPath: "/bin", workingDirectory: "/Users/a", logPath: "/log" });
    check("a CLI alias still pins this package's bootstrap", alias.text.includes(`<string>${xmlText(bootstrap)}</string>`) && !alias.text.includes("/usr/local/bin/daemon-cwd.js"));
    const logicalRoot = join(root, "logical/cotal-ai");
    mkdirSync(join(logicalRoot, "dist"), { recursive: true });
    writeFileSync(join(logicalRoot, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "./dist/cotal.js" } }));
    const logicalEntry = join(logicalRoot, "dist/cotal.js");
    writeFileSync(logicalEntry, "");
    Reflect.set(globalThis, Symbol.for("cotal.execution.identity"), Object.freeze({ logicalEntry, loadedEntry: logicalEntry }));
    try {
      const retained = renderLaunchAgent({ label: "ai.cotal.daemon", argv: [node, logicalEntry, "daemon", "serve"], searchPath: "/bin", workingDirectory: "/Users/a", logPath: "/log" });
      check("a retained process pins the validated logical installation wrapper", retained.text.includes(`<string>${xmlText(join(logicalRoot, "dist/daemon-cwd.js"))}</string>`) && !retained.text.includes(`<string>${xmlText(bootstrap)}</string>`));
    } finally { Reflect.deleteProperty(globalThis, Symbol.for("cotal.execution.identity")); }
    check("no unobservable WorkingDirectory property is emitted", !text.includes("<key>WorkingDirectory</key>"));
    check("LaunchAgent allows bounded Manager retirement", text.includes("<key>ExitTimeOut</key><integer>90</integer>"));
    check("KeepAlive and RunAtLoad are true", text.includes("<key>KeepAlive</key><true/>") && text.includes("<key>RunAtLoad</key><true/>"));
    check("PATH is pinned", text.includes("<key>PATH</key><string>/usr/bin:/bin</string>") && text.includes("<key>COTAL_DAEMON_NATIVE_SERVICE</key><string>1</string>"));
    check("digest is of the exact bytes", sha256 === sha(text));
    // Stamping a service's log lines happens inside the daemon, so the entry an installed service
    // already holds, and the receipt that records its digest, must keep matching what is rendered.
    const str = (value: string) => `<string>${xmlText(value)}</string>`;
    const entryText = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      "<key>Label</key><string>ai.cotal.daemon</string>",
      `<key>ProgramArguments</key><array>${[node, "--max-semi-space-size=1", bootstrap, "/Users/a", "daemon", "serve", "--daemon-home", "/Users/a b/&<home>"].map(str).join("")}</array>`,
      "<key>EnvironmentVariables</key><dict><key>PATH</key><string>/usr/bin:/bin</string><key>COTAL_DAEMON_NATIVE_SERVICE</key><string>1</string></dict>",
      "<key>StandardOutPath</key><string>/Users/a/.cotal/daemon/daemon.log</string>",
      "<key>StandardErrorPath</key><string>/Users/a/.cotal/daemon/daemon.log</string>",
      "<key>RunAtLoad</key><true/>",
      "<key>ExitTimeOut</key><integer>90</integer>",
      "<key>KeepAlive</key><true/>",
      "</dict></plist>",
      "",
    ].join("\n");
    check("the rendered launch entry is the exact text an installed service holds, with its output on the one daemon.log", text === entryText && sha256 === sha(entryText), text);
    const refreshed = refreshedDaemonPath("launchd-agent", text, "/new &<bin>:/bin:/bin")!;
    check("N1 PATH refresh prepends terminal entries and retains previous directories", refreshed.includes("<key>PATH</key><string>/new &amp;&lt;bin&gt;:/bin:/usr/bin</string>"));
    check("N1 PATH refresh changes no other plist field", refreshed.replace(/<key>PATH<\/key><string>[^<]*<\/string>/, "PATH") === text.replace(/<key>PATH<\/key><string>[^<]*<\/string>/, "PATH"));
    check("N1 PATH refresh refuses relative terminal entries", code(() => refreshedDaemonPath("launchd-agent", text, "/bin:relative")) === "UNSUPPORTED");
    const unit = '[Service]\nEnvironment=PATH="/old %%bin:/bin"\nExecStart="/fixed"\n';
    const linux = refreshedDaemonPath("systemd-user", unit, '/new "bin:/bin:/bin')!;
    check("N1 systemd refresh preserves specifiers and escapes terminal quotes", linux === '[Service]\nEnvironment=PATH="/new \\"bin:/bin:/old %%bin"\nExecStart="/fixed"\n');
    check("N1 refresh refuses a missing PATH pin", code(() => refreshedDaemonPath("systemd-user", "[Service]\n", "/bin")) === "CONFLICT");
    check("N1 Windows tasks have no PATH pin to rewrite", refreshedDaemonPath("scheduled-task", "task", "relative") === undefined);
    check("a control character refuses", code(() => renderLaunchAgent({ label: "ai.cotal.daemon", argv: [node, "a\nb"], searchPath: "/bin", workingDirectory: "/", logPath: "/l" })) === "USAGE_INVALID");
    check("a relative executable refuses", code(() => renderLaunchAgent({ label: "ai.cotal.daemon", argv: ["node", "x"], searchPath: "/bin", workingDirectory: "/", logPath: "/l" })) === "USAGE_INVALID");
    // A Mac's mounts: the sealed system root, a read-only disk image and a writable external disk.
    const mounts = parseDarwinMounts([
      "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
      "/dev/disk3s5 on /System/Volumes/Data (apfs, local, journaled, nobrowse)",
      "/dev/disk4s1 on /Volumes/Cotal (hfs, local, nodev, nosuid, read-only, noowners, quarantine, mounted by a)",
      "/dev/disk5s1 on /Volumes/Work (apfs, local, nodev, nosuid, journaled, noowners, mounted by a)",
    ].join("\n"));
    // Rendering a unit never refuses by location, so updating or repairing a recorded service from
    // anywhere completes as on main.
    const render = (entry: string) => renderLaunchAgent({ label: "ai.cotal.daemon", argv: [node, entry, "daemon", "serve"], searchPath: "/bin", workingDirectory: "/Users/a", logPath: "/log" });
    for (const entry of ["/Volumes/Cotal/Cotal.app/Contents/Resources/runtime/dist/cotal.js", "/private/var/folders/xx/AppTranslocation/x/d/Cotal.app/Contents/Resources/runtime/dist/cotal.js", "/Users/a/Downloads/Cotal.app/Contents/Resources/runtime/dist/cotal.js", "/Volumes/Work/lib/node_modules/cotal-ai/dist/cotal.js"]) {
      check(`rendering a unit never refuses by location: ${entry}`, code(() => render(entry)) === "none");
    }
    // A NEW registration is refused only for an app copy that is temporary. A terminal install is left
    // as on main wherever it is. The app copy is told by its packaged runtime marker.
    const fixture = mkdtempSync(join(tmpdir(), "cotal-temp-copy-"));
    const copyAt = (folder: string, app: boolean) => {
      const runtime = join(fixture, folder, app ? "Cotal.app/Contents/Resources/runtime" : "lib/node_modules/cotal-ai");
      mkdirSync(join(runtime, "dist"), { recursive: true });
      if (app) writeFileSync(join(runtime, "desktop-runtime.json"), "{}");
      return join(runtime, "dist", "cotal.js");
    };
    const imageMounts = [...mounts, { at: join(fixture, "image"), readOnly: true }, { at: join(fixture, "work"), readOnly: false }];
    const registration = (entry: string) => nativeCode(() => refuseTemporaryRegistration(entry, imageMounts));
    // The mount table holds Mac (POSIX) mount points, and a Mac path never has a backslash. A Windows
    // fixture path does, so the two cells that need a mount to hold the entry run on POSIX hosts only.
    // Windows reads no mounts at all (`readMounts`), so the rule never applies there.
    if (process.platform !== "win32") {
      check("a new registration from an app on a read-only image refuses TRANSIENT_LOCATION", registration(copyAt("image", true)) === "TRANSIENT_LOCATION");
      check("an app on a writable external disk registers", registration(copyAt("work", true)) === "none");
    }
    check("a new registration from a translocated app refuses TRANSIENT_LOCATION", registration(copyAt("AppTranslocation/C0FFEE/d", true)) === "TRANSIENT_LOCATION");
    check("an app in Downloads registers", registration(copyAt("Downloads", true)) === "none");
    check("a terminal install on a read-only volume is left as on main", registration(copyAt("image", false)) === "none");
    check("a terminal install under AppTranslocation is left as on main", registration(copyAt("AppTranslocation/C0FFEE/e", false)) === "none");
    rmSync(fixture, { recursive: true, force: true });
  }

  console.log("N2 LaunchAgent lifecycle");
  // Windows has no user id for a launchd GUI domain, so the adapter refuses there before it reads
  // anything, and the lifecycle cells, which drive it with injected launchctl answers, do not run.
  if (uid === undefined) {
    const state = join(root, "mac-state");
    mkdirSync(state, { mode: 0o700 });
    const paths: DaemonPaths = { dir: join(root, "run"), socket: join(root, "run", "daemon.sock"), state, lock: join(state, "daemon.lock") };
    const r = recorder(() => ({}));
    check("a platform with no user id refuses a LaunchAgent plan UNSUPPORTED, reading nothing", code(() => launchAgentService(r.run, () => ({ state: "absent" })).plan(paths, undefined, argv, () => "/usr/bin:/bin")) === "UNSUPPORTED" && r.calls.length === 0, r.calls);
    console.log(`  ○ NOT RUN N2 lifecycle cells: no launchd user id on ${process.platform}`);
  } else {
    const home = join(root, "mac-home");
    mkdirSync(join(home, "Library"), { recursive: true, mode: 0o700 });
    process.env.HOME = home;
    const state = join(root, "mac-state");
    mkdirSync(state, { mode: 0o700 });
    const paths: DaemonPaths = { dir: join(root, "run"), socket: join(root, "run", "daemon.sock"), state, lock: join(state, "daemon.lock") };
    const label = "ai.cotal.daemon";
    const plist = join(home, "Library", "LaunchAgents", `${label}.plist`);
    const target = `gui/${uid}/${label}`;

    let printStatus = 113;
    const r = recorder((c) => c.args[0] === "print" ? { status: printStatus, detail: printStatus === 125 ? "Domain does not support specified action" : "" } : {});
    const loadedArgv = [node, "--max-semi-space-size=1", bootstrap, home, ...argv.slice(3)];
    let observedJob: import("@cotal-ai/seat").DarwinLaunchdLookup = { state: "loaded", job: { label, program: node, programArguments: loadedArgv } };
    const service = launchAgentService(r.run, () => observedJob);
    const plan = service.plan(paths, undefined, argv, () => serviceApplicationPath("/usr/bin:/bin", "darwin", home));
    check("plan reads the label in the user's GUI domain", r.calls.length === 1 && r.calls[0]!.file === "/bin/launchctl" && r.calls[0]!.args.join(" ") === `print ${target}`, r.calls);
    check("plan names the plist under ~/Library/LaunchAgents", plan.unitPath === plist && plan.unit === label && plan.mechanism === "launchd-agent");
    check("plan states restart and start from the bytes", plan.restart === "KeepAlive=true" && plan.wantedBy === `login to gui/${uid} (RunAtLoad=true)`, plan);
    check("plan logs into the daemon's state", plan.bytes.toString().includes(`<key>StandardErrorPath</key><string>${join(state, "daemon.log")}</string>`));
    check("LaunchAgent plist appends per-user connector installer folders after caller PATH", plan.bytes.toString().includes(`<key>PATH</key><string>/usr/bin:/bin:${join(home, ".local/bin")}:${join(home, ".opencode/bin")}:${join(home, ".pi/agent/bin")}</string>`), plan.bytes.toString());
    // `argv` names a separate daemon home, and these plans are for the default one.
    const ownArgv = argv.slice(0, -2), ownLoaded = loadedArgv.slice(0, -2), separateJob = observedJob;
    printStatus = 0;
    check("a job of Cotal's own for another daemon home refuses CONFLICT", code(() => service.plan(paths, undefined, argv, () => "/bin")) === "CONFLICT");
    observedJob = { state: "loaded", job: { label, program: node, programArguments: ownLoaded } };
    check("a loaded job of Cotal's own with no record and no plist is one to take over", service.plan(paths, undefined, argv, () => "/bin").leftover?.same === false);
    const cotalJob = observedJob;
    for (const foreign of [
      { state: "loaded" as const, job: { label, program: "/foreign", programArguments: ["/foreign", "daemon", "serve"] } },
      { state: "loaded" as const, job: { label: "ai.cotal.other", program: node, programArguments: ownLoaded } },
      { state: "loaded" as const, job: { label, program: node } },
      { state: "loaded" as const, job: { label, program: "/foreign", programArguments: ownLoaded } },
      { state: "loaded" as const, job: { label, program: node, programArguments: [...ownLoaded, "--daemon-home", "/other"] } },
      { state: "loaded" as const, job: { label, program: node, programArguments: [...ownLoaded, "--verbose"] } },
      { state: "loaded" as const, job: { label, program: node, programArguments: [node, "/foreign/cotal.js", ...ownArgv.slice(3)] } },
      { state: "loaded" as const, job: { label, program: node, programArguments: [node, "script.js", ...ownLoaded.slice(2)] } },
      { state: "unavailable" as const, reason: "fixture" },
    ]) {
      observedJob = foreign;
      check("a loaded label that is not proven to run Cotal's service refuses CONFLICT", code(() => service.plan(paths, undefined, argv, () => "/bin")) === "CONFLICT", foreign);
    }
    observedJob = separateJob;
    printStatus = 125;
    check("a domain that does not answer refuses TARGET_UNAVAILABLE", code(() => service.plan(paths, undefined, argv, () => "/bin")) === "TARGET_UNAVAILABLE");
    printStatus = 113;

    mkdirSync(join(home, "Library", "LaunchAgents"), { mode: 0o755 });
    writeFileSync(plist, "foreign");
    check("a foreign plist at the path refuses CONFLICT", code(() => service.plan(paths, undefined, argv, () => "/bin")) === "CONFLICT");
    check("and it is left unchanged", readFileSync(plist, "utf8") === "foreign");
    rmSync(plist);

    r.calls.length = 0;
    service.publish(plan);
    const stat = lstatSync(plist);
    check("publish creates a 0600 regular plist with the planned digest", stat.isFile() && (stat.mode & 0o777) === 0o600 && sha(readFileSync(plist)) === plan.sha256);
    check("publish calls nothing native", r.calls.length === 0);
    service.register(plan);
    check("register runs enable then bootstrap", r.calls.map((c) => c.args.join(" ")).join(" | ") === `enable ${target} | bootstrap gui/${uid} ${plist}`, r.calls);

    const receipt: UnitReceipt = { v: 1, mechanism: "launchd-agent", unit: label, unitPath: plist, unitSha256: plan.sha256, installedAt: "t" };
    {
      const again = (args = ownArgv) => (left: typeof service) => left.plan(paths, undefined, args, () => serviceApplicationPath("/usr/bin:/bin", "darwin", home));
      check("a plist for another daemon home refuses CONFLICT", code(() => again()(service)) === "CONFLICT" && existsSync(plist));
      rmSync(plist);
      const own = again()(service), ownReceipt = { ...receipt, unitSha256: own.sha256 };
      service.publish(own);
      check("this install's own plist with no record gets its record back", again()(service).leftover?.same === true);
      let up = true, enabled = true;
      const lost = recorder((c) => {
        if (c.args[0] === "bootout") up = false;
        if (c.args[0] === "bootstrap") up = true;
        if (c.args[0] === "enable") enabled = true;
        return c.args[0] === "print" ? { status: up ? 0 : 113 } : c.args[0] === "print-disabled" ? { stdout: `disabled services = {\n\t"${label}" => ${enabled ? "enabled" : "disabled"}\n}\n` } : {};
      });
      const left = launchAgentService(lost.run, () => cotalJob);
      const steps = () => lost.calls.map((c) => c.args[0]).filter((name) => !name!.startsWith("print")).join(" ");
      check("so does the running job of that plist, which is not ended", again()(left).leftover?.same === true && await takeOverLeftover(paths, left, again()(left), ownReceipt) === true
        && readReceipt(paths)?.unitSha256 === own.sha256 && steps() === "kickstart", lost.calls);
      rmSync(unitReceiptFile(paths));
      up = false; enabled = false; lost.calls.length = 0;
      check("a job that was turned off is turned on and loaded", await takeOverLeftover(paths, left, again()(left), ownReceipt) === true && steps().startsWith("enable bootstrap") && up && enabled, lost.calls);
      rmSync(unitReceiptFile(paths));
      const newer = ["/opt/cotal/2/bin/node", "/opt/cotal/2/lib/cotal.js", "daemon", "serve"];
      lost.calls.length = 0;
      const other = again(newer)(left);
      check("another copy's plist is one to replace", other.leftover?.same === false && steps() === "" && existsSync(plist), other);
      const foundPlist = readFileSync(plist, "utf8");
      for (const [what, text] of [
        ["for another daemon home", foundPlist.replace("<string>serve</string>", "<string>serve</string><string>--daemon-home</string><string>/other</string>")],
        ["with a second program", foundPlist.replace("<key>RunAtLoad</key>", "<key>Program</key><string>/foreign</string><key>RunAtLoad</key>")],
        ["with other arguments", foundPlist.replace("daemon-cwd.js", "other.js")],
      ] as const) {
        writeFileSync(plist, text);
        check(`a plist ${what} refuses CONFLICT and stays, although the job is Cotal's`, text !== foundPlist && code(() => again()(left)) === "CONFLICT" && readFileSync(plist, "utf8") === text);
      }
      writeFileSync(plist, foundPlist);
      if (process.platform === "linux") {
        // A stand-in for a service that runs without a record. The checks of who answers are the real ones of this OS.
        mkdirSync(paths.dir!, { mode: 0o700 });
        writeFileSync(paths.lock, `${JSON.stringify({ v: 1, pid: process.pid, start: processBirth(process.pid), startedAt: "t" })}\n`, { mode: 0o600 });
        const says = { agents: [] as unknown[] | undefined, managers: [] as unknown[], holds: true }, during: boolean[] = [];
        let held = false;
        const answering = createServer((socket) => socket.on("error", () => {}).on("data", (chunk) => {
          const { id, op } = JSON.parse(chunk.toString()) as { id: string; op: string };
          if (op === "service-hold-admission" && says.holds) { held = true; socket.once("close", () => { held = false; }); }
          socket.write(`${JSON.stringify(op === "service-hold-admission" && !says.holds ? { v: 1, id, ok: false, error: { code: "UNSUPPORTED", message: "unknown operation" } }
            : { v: 1, id, ok: true, result: { state: "ready", protocol: 1, version: "0.1.0", pid: process.pid, startedAt: "t", uptimeMs: 1, managers: says.managers, agents: says.agents } })}\n`);
        }));
        await new Promise<void>((resolve) => answering.listen(paths.socket, resolve));
        chmodSync(paths.socket, 0o600);
        const watched = launchAgentService((file, args, env, timeoutMs) => { if (args[0] === "bootout") during.push(held); return lost.run(file, args, env, timeoutMs); }, () => cotalJob);
        const ada = { name: "ada", state: "running" }, read = (space: string, ...agents: unknown[]) => ({ space, state: "read", agents });
        for (const [what, now] of [
          ["an agent that runs", { agents: [read("one", ada)] }], ["an agent that runs and a space it can't read", { agents: [read("one", ada), { space: "two", state: "unreadable" }] }],
          ["a space it can't read", { agents: [read("one"), { space: "two", state: "unreadable" }] }], ["an agent host that is starting", { agents: [read("one")], managers: [{ space: "one", state: "starting" }] }],
          ["an agent host whose agents it leaves out", { managers: [{ space: "one", state: "answering" }] }], ["no list of agents", { agents: undefined }],
          ["no way to keep new agents out", { holds: false }],
        ] as const) {
          Object.assign(says, { agents: [], managers: [], holds: true }, now);
          const refused = await takeOverLeftover(paths, watched, other, ownReceipt).then(() => undefined, (error: unknown) => error as CommandFailure);
          check(`a running service with ${what} is not replaced`, refused?.code === "CONFLICT" && refused.native?.code === "LEFTOVER_IN_USE" && steps() === "" && existsSync(plist) && !readReceipt(paths), { refused: refused?.message, steps: steps() });
        }
        Object.assign(says, { agents: [read("one", { name: "bob", state: "exited" })], managers: [{ space: "one", state: "answering" }, { space: "two", state: "stopped" }], holds: true });
        await new Promise((resolve) => setTimeout(resolve, 50));
        const free = !held;
        check("a running service that lists no running agent is ended while it keeps new ones out", await takeOverLeftover(paths, watched, other, ownReceipt) === false && free && JSON.stringify(during) === "[true]" && !up && !existsSync(plist), { during, free, calls: lost.calls });
        await new Promise((resolve) => setTimeout(resolve, 50));
        check("and they may start again afterwards", !held);
        await new Promise<void>((resolve) => answering.close(() => resolve()));
        rmSync(paths.dir!, { recursive: true, force: true }); rmSync(paths.lock, { force: true });
        writeFileSync(plist, foundPlist, { mode: 0o600 }); up = true; lost.calls.length = 0;
      }
      appendFileSync(plist, "\n");
      check("a plist that changed after it was read stays, and so does its job", await takeOverLeftover(paths, left, other, ownReceipt).then(() => "none", (error: CommandFailure) => error.code) === "CONFLICT" && steps() === "" && existsSync(plist), lost.calls);
      writeFileSync(plist, foundPlist);
      writeReceipt(paths, ownReceipt);
      check("a service that was recorded in the meantime stays", await takeOverLeftover(paths, left, other, ownReceipt).then(() => "none", (error: CommandFailure) => error.code) === "CONFLICT" && steps() === "" && existsSync(plist), lost.calls);
      rmSync(unitReceiptFile(paths));
      let answers = true;
      const falling = launchAgentService((file, args, env, timeoutMs) => {
        const out = lost.run(file, args, env, timeoutMs);
        if (args[0] === "bootout") answers = false;
        return args[0] === "print" && !answers ? { ...out, status: 125 } : out;
      }, () => cotalJob);
      check("a launchd that stops answering once the job was ended leaves an unknown outcome and the plist", outcomeOf(() => falling.removeLeftover(other, undefined)) === "unknown" && steps() === "bootout" && existsSync(plist), lost.calls);
      up = true; lost.calls.length = 0;
      check("replacing it boots its job out and removes its plist before the new one is written", await takeOverLeftover(paths, left, other, ownReceipt) === false && steps() === "bootout" && !up && !existsSync(plist) && !readReceipt(paths), lost.calls);
      left.publish(other);
      check("the new plist is then created", sha(readFileSync(plist)) === other.sha256);
      rmSync(plist);
      up = true; lost.calls.length = 0;
      const foreignNow = launchAgentService(lost.run, () => ({ state: "loaded", job: { label, program: "/foreign", programArguments: ["/foreign"] } }));
      check("a job that stopped being Cotal's is not booted out", code(() => foreignNow.removeLeftover(other, undefined)) === "CONFLICT" && steps() === "", lost.calls);
      writeFileSync(plist, plan.bytes, { mode: 0o600 });
      printStatus = 113;
    }
    const interrupted = new Error("interrupted after publishing");
    rmSync(plist);
    const partial = { ...service, publish(next: typeof plan) { service.publish(next); throw interrupted; } };
    check("LaunchAgent interruption leaves a source with no receipt", code(() => installNativeSource(paths, partial, plan, receipt)) === `throw:${interrupted.message}` && existsSync(plist) && !readReceipt(paths));
    finishNativeInstall(paths, undefined, service, candidate => service.check(candidate));
    check("LaunchAgent install resumes from its exact published source", readReceipt(paths)?.unitSha256 === plan.sha256);
    const oldSource = readFileSync(plist, "utf8");
    const interruptedSource = refreshedDaemonPath("launchd-agent", oldSource, "/opt/cotal-proof/bin:/usr/bin:/bin")!;
    publishSourceEdit(paths, receipt, oldSource, interruptedSource, undefined, "darwin");
    // Recreate the durable state after source publication but before the receipt rename.
    writeReceipt(paths, receipt);
    writeFileSync(sourceEditFile(state), JSON.stringify({ v: 1, receipt, previousSource: oldSource, nextSource: interruptedSource }), { mode: 0o600 });
    const nativeBefore = r.calls.length;
    finishSourceEdit(paths, undefined, undefined, candidate => service.check(candidate), () => {}, "darwin");
    check("LaunchAgent PATH recovery restores the matching receipt without changing the native job", readReceipt(paths)?.unitSha256 === sourceDigest(interruptedSource)
      && r.calls.slice(nativeBefore).every(call => call.args[0] === "print") && !existsSync(sourceEditFile(state)));
    writeFileSync(plist, oldSource);
    rmSync(unitReceiptFile(paths));
    r.calls.length = 0;
    service.check(receipt);
    check("check passes the unchanged plist after one domain read", r.calls.length === 1 && r.calls[0]!.args[0] === "print");
    check("a different recorded digest refuses CONFLICT", code(() => service.check({ ...receipt, unitSha256: "0".repeat(64) })) === "CONFLICT");
    printStatus = 0;
    check("new loaded job proves its directory through arguments without a WorkingDirectory field", code(() => service.check(receipt)) === "none");
    const originalJob = observedJob;
    for (const badJob of [
      { state: "absent" as const },
      { state: "unavailable" as const, reason: "fixture" },
      { state: "loaded" as const, job: { label, program: "/foreign", programArguments: loadedArgv } },
      { state: "loaded" as const, job: { label, program: node, programArguments: ["foreign"] } },
      { state: "loaded" as const, job: { label, program: node, programArguments: argv } },
      { state: "loaded" as const, job: { label, programArguments: loadedArgv } },
      { state: "loaded" as const, job: { label, program: node } },
    ]) {
      observedJob = badJob;
      r.calls.length = 0;
      check("unverified or changed loaded job refuses teardown", ["TARGET_UNAVAILABLE", "CONFLICT"].includes(code(() => service.remove(receipt))));
      check("refused teardown sends no bootout", !r.calls.some((call) => call.args[0] === "bootout") && lstatSync(plist).isFile());
    }
    observedJob = originalJob;
    r.calls.length = 0;
    service.restart(receipt);
    check("restarting a loaded owned job force-kickstarts only its exact target", JSON.stringify(r.calls.map(c => [c.file, ...c.args])) === JSON.stringify([
      ["/bin/launchctl", "print", target], ["/bin/launchctl", "kickstart", "-k", target],
    ]), r.calls);
    for (const [labelText, stdout, expected] of [
      ["absent entry is enabled", "disabled services = {\n}\n", true],
      ["false entry is enabled", `disabled services = {\n\t"${label}" => false\n}\n`, true],
      ["enabled entry is enabled", `disabled services = {\n\t"${label}" => enabled\n}\n`, true],
      ["true entry is disabled", `disabled services = {\n\t"${label}" => true\n}\n`, false],
      ["disabled entry is disabled", `disabled services = {\n\t"${label}" => disabled\n}\n`, false],
    ] as const) {
      const probe = recorder(call => call.args[0] === "print-disabled" ? { status: 0, stdout } : { status: 113 });
      check(`launchd isEnabled: ${labelText}`, launchAgentService(probe.run, () => originalJob).isEnabled?.(receipt) === expected, probe.calls);
    }
    for (const [labelText, reply, expectedCode] of [
      ["non-zero exit refuses TARGET_UNAVAILABLE", { status: 1, stdout: "", detail: "domain unavailable" }, "TARGET_UNAVAILABLE"],
      ["missing block header refuses TARGET_UNAVAILABLE", { status: 0, stdout: `"${label}" => false\n` }, "TARGET_UNAVAILABLE"],
      ["unparsed entry line refuses TARGET_UNAVAILABLE", { status: 0, stdout: `disabled services = {\n\tmalformed line\n\t"${label}" => false\n}\n` }, "TARGET_UNAVAILABLE"],
      ["unrecognized token refuses TARGET_UNAVAILABLE", { status: 0, stdout: `disabled services = {\n\t"${label}" => maybe\n}\n` }, "TARGET_UNAVAILABLE"],
      ["duplicate label refuses CONFLICT", { status: 0, stdout: `disabled services = {\n\t"${label}" => false\n\t"${label}" => true\n}\n` }, "CONFLICT"],
    ] as const) {
      const probe = recorder(call => call.args[0] === "print-disabled" ? reply : { status: 113 });
      check(`launchd isEnabled refusal: ${labelText}`, code(() => launchAgentService(probe.run, () => originalJob).isEnabled?.(receipt)) === expectedCode, probe.calls);
    }
    r.calls.length = 0;
    const refreshed = refreshedDaemonPath("launchd-agent", readFileSync(plist, "utf8"), "/new-bin:/bin")!;
    writeFileSync(plist, refreshed, { mode: 0o600 });
    const refreshedReceipt = { ...receipt, unitSha256: sha(refreshed) };
    let unloading = false, unloadReads = 0;
    const delayed = recorder(call => {
      if (call.args[0] === "bootout") unloading = true;
      if (call.args[0] === "print" && unloading) return { status: ++unloadReads <= 2 ? 0 : 113 };
      return {};
    });
    launchAgentService(delayed.run, () => originalJob).restart(refreshedReceipt, true);
    check("N2 reload waits for two loaded reads then absence before bootstrap", unloadReads === 3 && JSON.stringify(delayed.calls.map(c => [c.file, ...c.args])) === JSON.stringify([
      ["/bin/launchctl", "print", target], ["/bin/launchctl", "bootout", target],
      ["/bin/launchctl", "print", target], ["/bin/launchctl", "print", target], ["/bin/launchctl", "print", target],
      ["/bin/launchctl", "bootstrap", `gui/${uid}`, plist],
    ]), delayed.calls);
    const stuck = recorder(() => ({}));
    let timeout: unknown;
    const started = Date.now();
    try { launchAgentService(stuck.run, () => originalJob).restart(refreshedReceipt, true); }
    catch (error) { timeout = error; }
    const elapsed = Date.now() - started;
    check("N2 never-unloaded job refuses within bound without bootstrap and names setup recovery", timeout instanceof CommandFailure && timeout.code === "OPERATION_UNKNOWN" && timeout.outcome === "unknown" && timeout.message.includes("did not unload") && timeout.remedy?.includes("same setup command again") === true && timeout.remedy.includes("recorded service") && elapsed >= 10_000 && elapsed < 15_000 && !stuck.calls.some(call => call.args[0] === "bootstrap"), { elapsed, timeout: timeout instanceof Error ? timeout.message : timeout, calls: stuck.calls.length });
    check("N2 refreshed receipt remains accepted for uninstall", code(() => service.check(refreshedReceipt)) === "none");
    writeFileSync(plist, plan.bytes, { mode: 0o600 });
    printStatus = 113;
    r.calls.length = 0;
    service.restart(receipt);
    check("restarting an unloaded owned job bootstraps only its recorded plist", JSON.stringify(r.calls.map(c => [c.file, ...c.args])) === JSON.stringify([
      ["/bin/launchctl", "print", target], ["/bin/launchctl", "bootstrap", `gui/${uid}`, plist],
    ]), r.calls);
    printStatus = 0;
    observedJob = { state: "loaded", job: { label, program: "/foreign", programArguments: loadedArgv } };
    r.calls.length = 0;
    check("restarting a job with changed ownership refuses CONFLICT", code(() => service.restart(receipt)) === "CONFLICT");
    check("refused restart sends no native mutation and preserves the plist", r.calls.every(c => c.file === "/bin/launchctl" && c.args[0] === "print") && sha(readFileSync(plist)) === receipt.unitSha256, r.calls);
    observedJob = originalJob;
    r.calls.length = 0;
    service.start(receipt);
    check("starting a loaded job never force-restarts it", r.calls.some((call) => call.args[0] === "kickstart") && !r.calls.some((call) => call.args.includes("-k")));
    const newSource = readFileSync(plist, "utf8");
    const legacyDirectory = `<key>WorkingDirectory</key><string>${xmlText(home)}</string>`;
    const legacySource = newSource
      .replace(/<key>ProgramArguments<\/key><array>[\s\S]*?<\/array>/, `<key>ProgramArguments</key><array>${argv.map(a => `<string>${xmlText(a)}</string>`).join("")}</array>`)
      .replace("<key>EnvironmentVariables</key>", `${legacyDirectory}\n<key>EnvironmentVariables</key>`);
    writeFileSync(plist, legacySource, { mode: 0o600 });
    const legacyReceipt = { ...receipt, unitSha256: sha(legacySource) };
    observedJob = { state: "loaded", job: { label, program: node, programArguments: argv } };
    r.calls.length = 0;
    check("legacy missing WorkingDirectory still refuses start", code(() => service.start(legacyReceipt)) === "CONFLICT");
    check("legacy missing WorkingDirectory still refuses removal", code(() => service.remove(legacyReceipt)) === "CONFLICT");
    check("legacy refusal changes no native job or source", r.calls.every(c => c.args[0] === "print") && readFileSync(plist, "utf8") === legacySource);
    observedJob = { state: "loaded", job: { label, program: node, programArguments: argv, workingDirectory: home } };
    check("legacy matching native directory remains accepted", code(() => service.check(legacyReceipt)) === "none");
    observedJob = { state: "loaded", job: { label, program: node, programArguments: argv, workingDirectory: "/foreign" } };
    check("legacy changed native directory still refuses", code(() => service.check(legacyReceipt)) === "CONFLICT");
    const unknownSource = legacySource.replace(legacyDirectory, "");
    writeFileSync(plist, unknownSource, { mode: 0o600 });
    observedJob = { state: "loaded", job: { label, program: node, programArguments: argv } };
    check("directory-free source without the bootstrap refuses", code(() => service.check({ ...receipt, unitSha256: sha(unknownSource) })) === "CONFLICT");
    writeFileSync(plist, newSource, { mode: 0o600 });
    observedJob = originalJob;
    printStatus = 0;
    r.calls.length = 0;
    check("a receipt naming another label refuses CONFLICT", code(() => service.remove({ ...receipt, unit: "com.example.other" })) === "CONFLICT");
    check("a receipt naming another plist refuses CONFLICT", code(() => service.remove({ ...receipt, unitPath: join(home, "other.plist") })) === "CONFLICT");
    check("and neither reached launchd nor removed the plist", r.calls.length === 0 && lstatSync(plist).isFile());
    let disabled = false;
    const power = recorder((call) => {
      if (call.args[0] === "print") return { status: 0 };
      if (call.args[0] === "disable") disabled = true;
      if (call.args[0] === "enable") disabled = false;
      if (call.args[0] === "print-disabled") return { status: 0, stdout: `disabled services = {\n\t"${label}" => ${disabled ? "disabled" : "false"}\n}\n` };
      return { status: 0 };
    });
    const powerService = launchAgentService(power.run, () => originalJob);
    await powerService.stop(receipt);
    check("macOS stop disables the job and then boots it out", power.calls.map((call) => call.args[0]).join(" ") === "print disable print print-disabled print bootout", power.calls);
    power.calls.length = 0;
    powerService.start(receipt, true);
    check("macOS start enables the stopped job and then kickstarts it", power.calls.map((call) => call.args[0]).join(" ") === "print print-disabled enable print kickstart", power.calls);
    const agents = dirname(plist), agentsMode = lstatSync(agents).mode & 0o777;
    chmodSync(agents, 0o777);
    power.calls.length = 0;
    check("macOS start is refused while others can change the LaunchAgents folder, and not as a changed plist", code(() => powerService.start(receipt, true)) === "PERMISSION_DENIED" && power.calls.length === 0, power.calls);
    check("only a stop passes the check of the recorded job then", code(() => powerService.check(receipt)) !== "none" && code(() => powerService.check(receipt, true)) === "none");
    power.calls.length = 0;
    await powerService.stop(receipt);
    check("macOS stop goes ahead while others can change the LaunchAgents folder", power.calls.map((call) => call.args[0]).join(" ") === "print disable print print-disabled print bootout", power.calls);
    const recordedPlist = readFileSync(plist);
    writeFileSync(plist, `${recordedPlist.toString("utf8")}<!-- changed -->`);
    power.calls.length = 0;
    let changedPlist = "none";
    try { await powerService.stop(receipt); } catch (error) { changedPlist = (error as CommandFailure).code; }
    check("a changed plist still refuses the macOS stop before any step", changedPlist === "CONFLICT" && power.calls.length === 0, { changedPlist, calls: power.calls });
    writeFileSync(plist, recordedPlist);
    chmodSync(agents, agentsMode);
    power.calls.length = 0;
    disabled = true;
    let failEnable = true;
    const failedEnable = recorder((call) => {
      if (call.args[0] === "print") return { status: 0 };
      if (call.args[0] === "enable" && failEnable) return { status: 1, detail: "enable failed" };
      if (call.args[0] === "enable") disabled = false;
      if (call.args[0] === "print-disabled") return { status: 0, stdout: `disabled services = {\n\t"${label}" => ${disabled ? "disabled" : "false"}\n}\n` };
      return { status: 0 };
    });
    const failedService = launchAgentService(failedEnable.run, () => originalJob);
    let enableFailure = "";
    try { failedService.start(receipt, true); } catch (error) { enableFailure = error instanceof CommandFailure ? error.message : String(error); }
    check("a macOS enable that fails does not start the job and leaves it disabled", enableFailure.includes("enable failed") && !failedEnable.calls.some((call) => call.args[0] === "kickstart" || call.args[0] === "bootstrap") && failedService.isEnabled?.(receipt) === false, { enableFailure, calls: failedEnable.calls.map((call) => call.args[0]) });
    const toolOutput = "tool-output-marker";
    for (const [when, step, state, cause, autostart, steps] of [
      ["the disable request", "disable", "enabled", "STOP_DISABLE_FAILED", "unknown", "print disable"],
      ["the read after it", "print-disabled", "disabled", "STOP_DISABLE_UNCONFIRMED", "unknown", "print disable print print-disabled"],
      ["the unload", "bootout", "disabled", "STOP_END_UNCONFIRMED", "off", "print disable print print-disabled print bootout"],
      ["a disable without effect", "", "enabled", "STOP_DISABLE_UNCONFIRMED", "on", "print disable print print-disabled"],
      ["a read with an unknown state", "", toolOutput, "STOP_DISABLE_UNCONFIRMED", "unknown", "print disable print print-disabled"],
    ] as const) for (const reply of step ? ["fails", "times out"] : ["is answered"]) {
      const native = recorder((call) => {
        if (call.args[0] === step && reply === "times out") throw new CommandFailure("refused", "DEPENDENCY_UNAVAILABLE", `launchctl timed out after 30 s; ${toolOutput}`);
        if (call.args[0] === step) return { status: 5, detail: toolOutput };
        return call.args[0] === "print-disabled" ? { stdout: `disabled services = {\n\t"${label}" => ${state}\n}\n` } : {};
      });
      let failure: unknown;
      try { await launchAgentService(native.run, () => originalJob).stop(receipt); } catch (error) { failure = error; }
      const sent = native.calls.map((call) => call.args[0]).join(" ");
      check(`macOS stop: ${when} ${reply}: ${cause}, automatic start ${autostart}, nothing more sent, no command or tool output`, failure instanceof CommandFailure && failure.outcome === "unknown" && failure.code === "OPERATION_UNKNOWN"
        && failure.native?.code === cause && JSON.stringify(failure.native.detail) === JSON.stringify({ autostart }) && !failure.message.includes("launchctl") && !failure.message.includes(toolOutput) && sent === steps, { failure, sent });
    }
    const foreign = recorder(() => ({}));
    let foreignStop: unknown;
    try { await launchAgentService(foreign.run, () => ({ state: "loaded", job: { label, program: "/foreign", programArguments: loadedArgv } })).stop(receipt); } catch (error) { foreignStop = error; }
    check("a macOS stop refuses a foreign job before any step, without a step name", foreignStop instanceof CommandFailure && foreignStop.outcome === "refused" && foreignStop.code === "CONFLICT" && foreignStop.native === undefined
      && foreign.calls.map((call) => call.args[0]).join(" ") === "print", { foreignStop, calls: foreign.calls });
    printStatus = 113;

    const failing = recorder((c) => c.args[0] === "bootstrap" ? { status: 5, detail: "Bootstrap failed: 5: Input/output error" } : { status: c.args[0] === "print" ? 113 : 0 });
    check("a refused bootstrap is OPERATION_UNKNOWN", code(() => launchAgentService(failing.run).register(plan)) === "OPERATION_UNKNOWN");

    printStatus = 113;
    r.calls.length = 0;
    const copy = readFileSync(plist);
    service.remove(receipt);
    check("remove of an unloaded label boots nothing out", r.calls.every((c) => c.args[0] === "print") && r.calls.length > 0, r.calls);
    check("and removes the plist", (() => { try { lstatSync(plist); return false; } catch { return true; } })());
    writeFileSync(plist, copy, { mode: 0o600 });
    printStatus = 0;
    r.calls.length = 0;
    service.remove(receipt);
    check("remove of a loaded label boots out that exact label once", r.calls.at(-1)!.args.join(" ") === `bootout ${target}` && r.calls.filter((c) => c.args[0] === "bootout").length === 1, r.calls);
  }

  console.log("N3 task definition");
  {
    const nativeEntry = fileURLToPath(new URL("../dist/daemon-native.js", import.meta.url));
    check("the stock build ships the task's native entry", existsSync(nativeEntry));
    const nativeHome = join(root, "native-entry");
    mkSecretDir(nativeHome);
    check("missing task entry refuses before registration", code(() => assertScheduledEntry(join(nativeHome, "missing.js"))) === "DEPENDENCY_UNAVAILABLE");
    check("directory task entry refuses before registration", code(() => assertScheduledEntry(nativeHome)) === "DEPENDENCY_UNAVAILABLE");
    check("built task entry passes preflight", code(() => assertScheduledEntry(nativeEntry)) === "none");
    const nativeEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), XDG_RUNTIME_DIR: root, COTAL_HOME: join(root, "cotal-home"), COTAL_IDP_TIMEOUT_MS: "0", COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff };
    const launchNative = () => spawnSync(process.execPath, [nativeEntry, "daemon", "serve", "--daemon-home", nativeHome, "--json"], {
      cwd: root, encoding: "utf8", timeout: 20_000, env: nativeEnv,
    });
    const refused = launchNative();
    const log = join(nativeHome, "daemon.log");
    const previousLog = join(nativeHome, "daemon.previous.log");
    const refusalLog = existsSync(log) ? readFileSync(log, "utf8") : "";
    check("built native entry reaches startup and retains its refusal", refused.status === 1
      && refusalLog.includes("COTAL_IDP_TIMEOUT_MS") && !refusalLog.includes("daemon ready"), refused.error ?? refused.stderr);
    const logging = spawnSync(process.execPath, ["--input-type=module", "-e",
      `import { captureNativeDaemonOutput } from ${JSON.stringify(new URL("../dist/daemon/native-log.js", import.meta.url).href)};
       captureNativeDaemonOutput(process.argv[1]);
       process.stdout.write("x".repeat(100000) + "\\n");
       process.stderr.write("eyJhbGciOiJIUzI1NiJ9.payload.signature\\n");`, nativeHome], {
      cwd: root, encoding: "utf8", timeout: 10_000, env: nativeEnv,
    });
    const bounded = readFileSync(log, "utf8");
    check("native launch output is replaced, bounded to its latest lines and credential-redacted", logging.status === 0
      && bounded.includes("<redacted>") && !bounded.includes("eyJ") && !bounded.includes("COTAL_IDP_TIMEOUT_MS")
      && bounded.startsWith("daemon service launch ") && /x\n\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z <redacted>\n$/.test(bounded)
      && Buffer.byteLength(bounded) <= 64 * 1024 + 128, bounded.slice(0, 200));
    check("the journal, or a terminal, gets the same text as the log, credentials replaced too", logging.stdout.length === 100_026
      && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z x{100000}\n$/.test(logging.stdout) && logging.stderr.endsWith(" <redacted>\n") && bounded.endsWith(logging.stderr),
    { out: logging.stdout.slice(0, 60), error: logging.stderr });
    check("native launch log is private", process.platform === "win32" || (lstatSync(log).mode & 0o777) === 0o600);
    check("previous native log retains the refusal", existsSync(previousLog) && readFileSync(previousLog, "utf8") === refusalLog);
    const restarted = launchNative();
    check("the next launch keeps only the latest bounded, redacted log as history", restarted.status === 1
      && readFileSync(previousLog, "utf8") === bounded && !readFileSync(log, "utf8").includes("x".repeat(1000)));
    check("previous native log is private", process.platform === "win32" || (lstatSync(previousLog).mode & 0o777) === 0o600);
    const logModule = new URL("../dist/daemon/native-log.js", import.meta.url).href;
    // A replacement publishes once its hardening settles, so these scripts await `settle()` after a write
    // whose replacement must land before the next one, through the module's own hardening seam.
    const capture = (script: string, env: NodeJS.ProcessEnv = nativeEnv) => spawnSync(process.execPath, ["--input-type=module", "-e",
      `const nativeLog = await import(${JSON.stringify(logModule)});
       const [state, log] = process.argv.slice(1);
       let last = Promise.resolve();
       nativeLog.setNativeLogHardeningForTest((real) => (path) => { const running = real(path); last = running.catch(() => {}); return running; });
       const settle = async () => { await last; await new Promise((resolve) => setImmediate(resolve)); };
       nativeLog.captureNativeDaemonOutput(state);
       ${script}`, nativeHome, log], { cwd: root, encoding: "utf8", timeout: 60_000, env });
    const body = (text: string) => text.slice(text.indexOf("\n") + 1);
    // A stamp is 24 characters and a space, so a model of the retention rule uses a slot of that width in its place.
    const stampPattern = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
    const slot = "@".repeat(25);
    const unstamp = (text: string) => text.replace(new RegExp(`^${stampPattern} `, "gm"), slot);
    const stamped = (writes: string[]) => writes.map((write) => slot + write);
    // The retention rule restated: append while the log stays within 64 KiB, else keep the newest 32 KiB.
    const newestOutput = (output: string, limit: number) => {
      if (output.length <= limit) return output;
      let start = output.length - limit;
      const newline = output[start - 1] === "\n" ? -1 : output.indexOf("\n", start);
      if (newline >= 0 && output.length - newline - 1 >= limit / 2) start = newline + 1;
      return output.slice(start);
    };
    const retained = (writes: string[]) => {
      let saved = "", kept = "", replacements = 0;
      for (const write of writes) {
        kept = newestOutput(kept + write, 64 * 1024);
        if (saved.length + write.length <= 64 * 1024) saved += write;
        else { saved = newestOutput(kept, 32 * 1024); replacements++; }
      }
      return { saved, replacements };
    };
    const expectLog = (writes: string[]) => retained(writes).saved;
    const lines = (prefix: string, count: number) => Array.from({ length: count }, (_, i) => `${prefix} ${String(i).padStart(4, "0")} ${"n".repeat(40)}\n`);
    const writeLines = (prefix: string) => `for (let i = 0; i < 3000; i++) { process.stderr.write(${JSON.stringify(prefix)} + " " + String(i).padStart(4, "0") + " " + "n".repeat(40) + "\\n"); await settle(); }`;
    const beforeStamp = Date.now();
    const stampRun = capture(`process.stderr.write("ordinary line\\n");
       process.stderr.write("daemon startup refused: a reason\\n");
       process.stderr.write("daemon startup refusal code: SOCKET_IN_USE\\n");
       process.stdout.write("split ");
       process.stdout.write("line\\n");
       process.stderr.write("first\\nsecond\\n");
       process.stdout.write("no newline at the end");`);
    const afterStamp = Date.now();
    const stampText = readFileSync(log, "utf8");
    const stampLines = stampText.slice(0, -1).split("\n");
    const stampOf = (line: string | undefined) => new RegExp(`^(${stampPattern}) (.*)$`).exec(line ?? "");
    const stampedAt = (line: string | undefined) => Date.parse(stampOf(line)?.[1] ?? "");
    check("the launch header and the two startup refusal lines stay unstamped, byte for byte", stampRun.status === 0
      && /^daemon service launch \S+$/.test(stampLines[0]!) && stampLines[2] === "daemon startup refused: a reason" && stampLines[3] === "daemon startup refusal code: SOCKET_IN_USE", stampLines.slice(0, 4));
    check("an ordinary line starts with its UTC time in ISO form, and the text after the time is unchanged", stampOf(stampLines[1])?.[2] === "ordinary line"
      && stampedAt(stampLines[1]) >= beforeStamp - 1000 && stampedAt(stampLines[1]) <= afterStamp + 1000, stampLines[1]);
    check("a line written in two chunks is one stamped line", stampOf(stampLines[4])?.[2] === "split line" && !stampLines.some((line) => line === "split " || line === "line"), stampLines.slice(0, 8));
    check("each line of one chunk is stamped, and a trailing partial line is stamped when the process ends",
      stampOf(stampLines[5])?.[2] === "first" && stampOf(stampLines[6])?.[2] === "second" && stampOf(stampLines[7])?.[2] === "no newline at the end" && stampLines.length === 8 && stampText.endsWith("\n"), stampLines.slice(4));
    if (process.platform !== "win32") {
      check("each stream gets its own lines as the log has them, a trailing partial line at the end of the process included",
        stampRun.stderr === [1, 2, 3, 5, 6].map(at => `${stampLines[at]}\n`).join("") && stampRun.stdout === [4, 7].map(at => `${stampLines[at]}\n`).join(""),
        { out: stampRun.stdout, error: stampRun.stderr });
      // The macOS service: launchd opens daemon.log, append only, and hands it to the daemon as stdout and stderr.
      // The daemon stamps in place, through those streams. It starts no launch line, no rotation and no second file.
      const macState = join(root, "launchd-state");
      mkSecretDir(macState);
      const macLog = join(macState, "daemon.log");
      const macSide = join(root, "launchd-result.json");
      const before = "daemon startup refused: from before the stamp\nan older line with no time\n";
      writeFileSync(macLog, before, { mode: 0o644 });
      chmodSync(macLog, 0o644);
      const inode = statSync(macLog).ino;
      const macFd = openSync(macLog, "a");
      const macStart = Date.now();
      const macRun = spawnSync(process.execPath, ["--input-type=module", "-e",
        `const { privateLaunchdLog } = await import(${JSON.stringify(logModule)});
         const { writeFileSync } = await import("node:fs");
         const [state, side] = process.argv.slice(1);
         privateLaunchdLog(state);
         const returned = [], called = [];
         returned.push(process.stderr.write("ordinary err\\n"));
         returned.push(process.stdout.write("ordinary out\\n"));
         process.stderr.write("daemon startup refused: a reason\\n");
         process.stderr.write("daemon startup refusal code: SOCKET_IN_USE\\n");
         process.stdout.write("split ");
         process.stdout.write("line\\n");
         process.stderr.write("first\\nsecond\\n");
         returned.push(process.stdout.write("held", () => called.push("partial")));
         returned.push(process.stdout.write(" together\\n", () => called.push("complete")));
         for (let i = 0; i < 3000; i++) process.stderr.write("bulk " + String(i).padStart(4, "0") + " " + "n".repeat(40) + "\\n");
         process.stdout.write("no newline at the end");
         await new Promise((resolve) => setImmediate(resolve));
         writeFileSync(side, JSON.stringify({ returned, called: called.sort() }));`, macState, macSide],
        { cwd: root, encoding: "utf8", timeout: 30_000, env: nativeEnv, stdio: ["ignore", macFd, macFd] });
      closeSync(macFd);
      const macDone = Date.now();
      const macText = readFileSync(macLog, "utf8");
      const macRest = macText.slice(before.length).slice(0, -1).split("\n");
      const macOf = (line: string | undefined) => new RegExp(`^(${stampPattern}) (.*)$`).exec(line ?? "");
      const macSaw = existsSync(macSide) ? JSON.parse(readFileSync(macSide, "utf8")) as { returned: boolean[]; called: string[] } : undefined;
      check("macOS: the daemon runs with its output on a launchd-style append-only log", macRun.status === 0 && macSaw !== undefined, { status: macRun.status, stderr: macRun.stderr });
      check("macOS: lines written before the stamp existed stay in the log byte for byte, unstamped", macText.startsWith(before), macText.slice(0, 160));
      check("macOS: an ordinary line on stderr and one on stdout each start with their UTC time in ISO form, written once, text unchanged",
        macOf(macRest[0])?.[2] === "ordinary err" && macOf(macRest[1])?.[2] === "ordinary out"
        && Date.parse(macOf(macRest[0])![1]!) >= macStart - 1000 && Date.parse(macOf(macRest[1])![1]!) <= macDone + 1000
        && macText.split("ordinary err").length === 2 && macText.split("ordinary out").length === 2, macRest.slice(0, 3));
      check("macOS: the two startup refusal lines stay unstamped, byte for byte", macRest[2] === "daemon startup refused: a reason" && macRest[3] === "daemon startup refusal code: SOCKET_IN_USE", macRest.slice(2, 5));
      check("macOS: a line written in two chunks is one stamped line, and the lines of one chunk are each stamped",
        macOf(macRest[4])?.[2] === "split line" && macOf(macRest[5])?.[2] === "first" && macOf(macRest[6])?.[2] === "second" && !macRest.some((line) => line === "split " || line === "line"), macRest.slice(4, 8));
      check("macOS: a write callback runs for a partial chunk too, and every write still reports success", macOf(macRest[7])?.[2] === "held together"
        && JSON.stringify(macSaw?.called) === JSON.stringify(["complete", "partial"]) && macSaw?.returned.every((value) => value === true) === true, { rest: macRest[7], saw: macSaw });
      const bulk = macRest.slice(8, 3008);
      check("macOS: the log is not bounded or archived: every one of 3000 stamped lines stays, in order, in the same file",
        bulk.length === 3000 && bulk.every((line, i) => macOf(line)?.[2] === `bulk ${String(i).padStart(4, "0")} ${"n".repeat(40)}`)
        && statSync(macLog).ino === inode && statSync(macLog).size > 96 * 1024, { lines: bulk.length, size: statSync(macLog).size });
      check("macOS: a trailing partial line is stamped when the process ends", macOf(macRest[3008])?.[2] === "no newline at the end" && macRest.length === 3009 && macText.endsWith("\n"), macRest.slice(3007));
      check("macOS: no launch line, no previous log and no replacement file are made, and the log is private", !macText.includes("daemon service launch")
        && JSON.stringify(readdirSync(macState)) === JSON.stringify(["daemon.log"]) && (statSync(macLog).mode & 0o777) === 0o600, readdirSync(macState));
      // Every line passes through the daemon, so the file holds the same text on every platform: a
      // JWT-shaped string is replaced before it is written, even when it arrives in two chunks.
      const fakeToken = "eyJfakeheader.fakepayload.fakesignature";
      const secretState = join(root, "launchd-secret-state");
      mkSecretDir(secretState);
      const secretLog = join(secretState, "daemon.log");
      const secretFd = openSync(secretLog, "a");
      const secretRun = spawnSync(process.execPath, ["--input-type=module", "-e",
        `const { privateLaunchdLog } = await import(${JSON.stringify(logModule)});
         const [state, token] = process.argv.slice(1);
         privateLaunchdLog(state);
         process.stdout.write("out token " + token + " end\\n");
         process.stderr.write("err auth " + token + "\\n");
         process.stderr.write("split " + token.slice(0, 16));
         process.stderr.write(token.slice(16) + " done\\n");
         process.stdout.write("mid " + token.slice(0, 2));
         process.stdout.write(token.slice(2) + " end\\n");
         process.stderr.write("daemon startup refused: bad " + token + "\\n");
         process.stdout.write("ordinary line, no token\\n");
         process.stdout.write("tail " + token);`, secretState, fakeToken],
        { cwd: root, encoding: "utf8", timeout: 30_000, env: nativeEnv, stdio: ["ignore", secretFd, secretFd] });
      closeSync(secretFd);
      const secretText = readFileSync(secretLog, "utf8");
      const secretLines = secretText.slice(0, -1).split("\n");
      check("macOS: the secret cells run with their output on a launchd-style append-only log", secretRun.status === 0 && secretText.endsWith("\n"), { status: secretRun.status, stderr: secretRun.stderr });
      check("macOS: a JWT-shaped string on stdout and on stderr is written as the placeholder, on a stamped line, and never as the string",
        macOf(secretLines[0])?.[2] === "out token <redacted> end" && macOf(secretLines[1])?.[2] === "err auth <redacted>", secretLines.slice(0, 2));
      check("macOS: a string split over two chunks, even inside its first three characters, does not reach the file in part or whole",
        macOf(secretLines[2])?.[2] === "split <redacted> done" && macOf(secretLines[3])?.[2] === "mid <redacted> end"
        && !/eyJ|fakeheader|fakepayload|fakesignature/.test(secretText), secretLines.slice(2, 4));
      check("macOS: a startup refusal line keeps no time and loses its string, and a trailing partial line is redacted when the process ends",
        secretLines[4] === "daemon startup refused: bad <redacted>" && macOf(secretLines[6])?.[2] === "tail <redacted>" && secretLines.length === 7, secretLines.slice(4));
      check("macOS: a line with no such string is stamped and otherwise untouched", macOf(secretLines[5])?.[2] === "ordinary line, no token", secretLines[5]);
    }
    // The sink replaces a JWT-shaped string before it writes. The string can arrive in two writes, and neither half
    // of it may reach the file.
    const sinkToken = "eyJfakeheader.fakepayload.fakesignature";
    const sinkRun = capture(`const token = ${JSON.stringify(sinkToken)};
       process.stdout.write("out token " + token + " end\\n");
       process.stderr.write("err auth " + token + "\\n");
       process.stderr.write("split " + token.slice(0, 16));
       process.stderr.write(token.slice(16) + " done\\n");
       process.stdout.write("mid " + token.slice(0, 2));
       process.stdout.write(token.slice(2) + " end\\n");
       process.stderr.write("daemon startup refused: bad " + token + "\\n");
       process.stdout.write("ordinary line, no token\\n");
       process.stdout.write("tail " + token);`);
    const sinkText = readFileSync(log, "utf8");
    const sinkLines = sinkText.slice(0, -1).split("\n");
    check("a JWT-shaped string on stdout and on stderr is written as the placeholder, on a stamped line, and never as the string",
      sinkRun.status === 0 && stampOf(sinkLines[1])?.[2] === "out token <redacted> end" && stampOf(sinkLines[2])?.[2] === "err auth <redacted>", sinkLines.slice(0, 3));
    check("a string split over two chunks, once after 16 characters and once inside its first three, reaches the file neither in part nor whole",
      stampOf(sinkLines[3])?.[2] === "split <redacted> done" && stampOf(sinkLines[4])?.[2] === "mid <redacted> end"
      && !/eyJ|fakeheader|fakepayload|fakesignature|kepayload/.test(sinkText), sinkLines.slice(3, 5));
    check("a startup refusal line keeps no time and loses the string, and a trailing partial line is redacted when the process ends",
      sinkLines[5] === "daemon startup refused: bad <redacted>" && stampOf(sinkLines[7])?.[2] === "tail <redacted>" && sinkLines.length === 8 && sinkText.endsWith("\n"), sinkLines.slice(5));
    check("a line with no such string is stamped and otherwise untouched", stampOf(sinkLines[6])?.[2] === "ordinary line, no token", sinkLines[6]);
    const ordered = capture(writeLines("line"));
    const orderedLog = readFileSync(log, "utf8");
    check("across the cap the log holds exactly the newest output the retention rule keeps, in order", ordered.status === 0
      && orderedLog.startsWith("daemon service launch ") && unstamp(body(orderedLog)) === expectLog(stamped(lines("line", 3000)))
      && Buffer.byteLength(body(orderedLog)) <= 64 * 1024, body(orderedLog).slice(0, 120));
    const longLine = `${"x".repeat(100_000)}\n`;
    const long = capture(`process.stdout.write("x".repeat(100000) + "\\n" + "fatal\\n");
       await settle();
       (await import("node:fs")).rmSync(log);
       process.stderr.write("after-unlink\\n");
       await settle();`);
    const longLog = readFileSync(log, "utf8");
    check("a long line keeps its newest bytes with the lines after it, and a write after the log is removed publishes a new log",
      long.status === 0 && unstamp(body(longLog)) === newestOutput(`${slot}${longLine}${slot}fatal\n${slot}after-unlink\n`, 32 * 1024), body(longLog).slice(-80));
    const counted = join(root, "hardening-calls.mjs");
    const calls = join(root, "hardening-calls.txt");
    writeFileSync(counted, `import { appendFileSync } from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import childProcess from "node:child_process";
      const run = childProcess.execFileSync;
      const runAsync = childProcess.execFile;
      const record = (file, args) => { if (/icacls/i.test(String(file)) && /daemon\\.log\\.\\d+\\.tmp$/.test(String(args?.[0]))) appendFileSync(${JSON.stringify(calls)}, "icacls\\n"); };
      childProcess.execFileSync = (file, args, ...rest) => { record(file, args); return run(file, args, ...rest); };
      childProcess.execFile = (file, args, ...rest) => { record(file, args); return runAsync(file, args, ...rest); };
      syncBuiltinESMExports();
      const fs = (await import("node:fs")).default;
      const temporary = /daemon\\.log\\.\\d+\\.tmp$/;
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => { if (temporary.test(String(from))) appendFileSync(${JSON.stringify(calls)}, "replace\\n"); return rename(from, to); };
      syncBuiltinESMExports();
`);
    rmSync(calls, { force: true });
    const countedRun = capture(writeLines("count"), { ...nativeEnv, NODE_OPTIONS: `--import=${pathToFileURL(counted).href}` });
    const countedCalls = existsSync(calls) ? readFileSync(calls, "utf8").split("\n").filter(Boolean) : [];
    const replacements = countedCalls.filter((call) => call === "replace").length;
    const hardening = countedCalls.filter((call) => call === "icacls").length;
    const expected = retained(stamped(lines("count", 3000)));
    // The first replacement needs more than 64 KiB written, each later one more than 32 KiB, since a replacement keeps at most 32 KiB.
    const countedBytes = stamped(lines("count", 3000)).join("").length;
    const countedLog = readFileSync(log, "utf8");
    check("3000 log lines replace the log only once per 32 KiB, each replacement hardened once on Windows and never elsewhere",
      countedRun.status === 0 && expected.replacements <= Math.ceil((countedBytes - 64 * 1024) / (32 * 1024)) && replacements === expected.replacements && hardening === (process.platform === "win32" ? replacements : 0)
      && unstamp(body(countedLog)) === expected.saved, { replacements, hardening, expected: expected.replacements, status: countedRun.status, stderr: countedRun.stderr.slice(-200) });
    check("the next launch archives the ordered tail of the launch before it", launchNative().status === 1 && readFileSync(previousLog, "utf8") === countedLog);
    if (process.platform !== "win32") console.log("  · N3 win32 log ACL, held-reader, slow-hardening and hardening-deadline cells skipped: they need NTFS ACLs, icacls and a reader without delete sharing");
    else {
      const acl = (path: string) => execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "icacls.exe"), [path], { encoding: "utf8" })
        .split(/\r?\n/).map((line, i) => (i === 0 ? line.slice(path.length) : line).trim()).filter((line) => line && !/^Successfully processed/.test(line)).sort();
      const launchOnly = capture("");
      const launchAcl = acl(log);
      check("win32: a launch-only log has the private launch ACL", launchOnly.status === 0 && body(readFileSync(log, "utf8")) === ""
        && launchAcl.some((line) => /\\SYSTEM:/i.test(line)) && launchAcl.some((line) => /\\Administrators:/i.test(line))
        && !launchAcl.some((line) => /\(I\)|Everyone|Authenticated Users|\\Users:/i.test(line)), launchAcl);
      const rotation = capture(writeLines("acl"));
      const rotatedAcl = acl(log);
      check("win32: after a rotation that published the expected output, the log keeps that launch ACL",
        rotation.status === 0 && unstamp(body(readFileSync(log, "utf8"))) === expectLog(stamped(lines("acl", 3000))) && JSON.stringify(rotatedAcl) === JSON.stringify(launchAcl),
        { launchAcl, rotatedAcl, stderr: rotation.stderr.slice(-200) });
      const fits = stamped(lines("held", 3000));
      let appendOnly = 0;
      while (fits.slice(0, appendOnly + 1).join("").length <= 96 * 1024) appendOnly++;
      const held = capture(`const { spawn } = await import("node:child_process");
        const { readFileSync, writeSync } = await import("node:fs");
        const reader = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
          "$ErrorActionPreference = 'Stop'; try { $f = [System.IO.File]::Open($env:HELD_LOG, 'Open', 'Read', 'ReadWrite') } catch { [Console]::Error.WriteLine($_); exit 3 }; [Console]::Out.WriteLine('HELD-READY'); [Console]::In.ReadLine() | Out-Null; $f.Close()"],
          { env: { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HELD_LOG: log }, stdio: ["pipe", "pipe", "inherit"] });
        const marker = await new Promise((resolve) => { let out = ""; reader.stdout.setEncoding("utf8"); reader.stdout.on("data", (c) => { out += c; if (out.includes("\\n")) resolve(out.trim()); }); reader.once("exit", (code) => resolve("exit " + code)); });
        if (marker !== "HELD-READY") { writeSync(1, JSON.stringify({ marker }) + "\\n"); process.exit(2); }
        let returned = 0;
        for (let i = 0; i < 3000; i++) { process.stderr.write("held " + String(i).padStart(4, "0") + " " + "n".repeat(40) + "\\n"); returned++; await settle(); }
        const whileHeld = readFileSync(log, "utf8");
        reader.stdin.end("\\n");
        await new Promise((resolve) => reader.once("exit", resolve));
        for (let i = 0; i < 1000; i++) { process.stderr.write("after " + String(i).padStart(4, "0") + " " + "n".repeat(40) + "\\n"); await settle(); }
        writeSync(1, JSON.stringify({ marker, returned, whileHeld }) + "\\n");`);
      const report = JSON.parse(held.stdout.trim().split("\n").at(-1) ?? "{}") as { marker?: string; returned?: number; whileHeld?: string };
      const heldLog = readFileSync(log, "utf8");
      check("win32: a reader that denies delete held daemon.log and every write returned", held.status === 0 && report.marker === "HELD-READY" && report.returned === 3000, { report: { ...report, whileHeld: undefined }, stderr: held.stderr.slice(-300) });
      check("win32: while held, daemon.log is the launch line plus exactly the append-only prefix, since every replacement failed",
        typeof report.whileHeld === "string" && /^daemon service launch \S+\n/.test(report.whileHeld) && unstamp(body(report.whileHeld)) === fits.slice(0, appendOnly).join("")
        && Buffer.byteLength(report.whileHeld) <= nativeDaemonLogBytes, typeof report.whileHeld === "string" ? body(report.whileHeld).slice(-120) : report);
      const everything = fits.concat(stamped(lines("after", 1000))).join("");
      const heldBody = unstamp(body(heldLog));
      check("win32: after the reader releases it, a later write publishes an ordered tail of the output ending with the newest line",
        heldBody.length > 0 && Buffer.byteLength(body(heldLog)) <= 64 * 1024 && everything.endsWith(heldBody) && heldBody.endsWith(stamped(lines("after", 1000)).at(-1)!), body(heldLog).slice(-120));
      const slowRoot = join(root, "slow-hardening");
      const slowState = join(slowRoot, "state");
      const slowMarkers = join(slowRoot, "markers");
      mkSecretDir(slowRoot);
      mkSecretDir(slowState);
      const slowFixture = fileURLToPath(new URL("./_fixture-native-log-slow.mjs", import.meta.url));
      const slowPipe = `\\\\.\\pipe\\cotal-daemon-smoke-slow-${sha(slowState).slice(0, 8)}`;
      const serveEnv = Object.fromEntries(Object.entries(nativeEnv).filter(([key]) => key !== "COTAL_IDP_TIMEOUT_MS"));
      const slow = spawnSync(process.execPath, [`--import=${pathToFileURL(slowFixture).href}?markers=${encodeURIComponent(slowMarkers)}`, slowFixture, join(dirname(fileURLToPath(import.meta.url)), "..", ".."), slowState, slowPipe, slowMarkers],
        { cwd: root, encoding: "utf8", timeout: 60_000, env: serveEnv });
      const slowReport = JSON.parse(slow.stdout.trim().split("\n").at(-1) ?? "{}") as { answered?: boolean; answeredMs?: number; atRequest?: string; atReply?: string; events?: string; published?: string };
      check("win32: while a genuinely slow icacls child for the rotation is running, the same daemon answers the 1 s status read",
        slow.status === 0 && slowReport.answered === true && (slowReport.answeredMs ?? 9999) < 1000
        && slowReport.atRequest === "entry async\nstart async\n" && slowReport.atReply === "entry async\nstart async\n"
        && slowReport.events === "entry async\nstart async\nend async\n", { slowReport: { ...slowReport, published: undefined }, stderr: slow.stderr.slice(-300) });
      const slowKept = newestOutput(stamped(lines("slow", 1400)).join(""), 64 * 1024);
      const slowPublished = body(slowReport.published ?? "");
      check("win32: after the slow hardening the log is the newest 32 KiB kept when it settled, then the line after it, in order",
        unstamp(slowPublished) === `${newestOutput(slowKept, 32 * 1024)}${slot}slow-done\n`, slowPublished.slice(-160));
      const deadlineDir = join(slowRoot, "deadline");
      mkSecretDir(deadlineDir);
      const deadlineMarkers = join(slowRoot, "deadline-markers");
      const deadlineTarget = join(deadlineDir, `daemon.log.${process.pid}.tmp`);
      writeFileSync(deadlineTarget, "unchanged\n", { mode: 0o600 });
      const coreModule = pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "packages", "core", "dist", "secret-fs.js")).href;
      const deadline = spawnSync(process.execPath, [`--import=${pathToFileURL(slowFixture).href}?markers=${encodeURIComponent(deadlineMarkers)}`, "--input-type=module", "-e", `
        const { hardenPrivateAsync } = await import(${JSON.stringify(coreModule)});
        const { writeSync } = await import("node:fs");
        const started = Date.now();
        let outcome;
        try { await hardenPrivateAsync(process.argv[1], "file", 500); outcome = "resolved"; } catch (error) { outcome = "rejected: " + String(error.message).slice(0, 160); }
        writeSync(1, JSON.stringify({ outcome, ms: Date.now() - started }) + "\\n");`, deadlineTarget],
        { cwd: root, encoding: "utf8", timeout: 30_000, env: serveEnv });
      const deadlineReport = JSON.parse(deadline.stdout.trim().split("\n").at(-1) ?? "{}") as { outcome?: string; ms?: number };
      await new Promise((resolve) => setTimeout(resolve, 2500));
      const deadlineEvents = existsSync(join(deadlineMarkers, "events")) ? readFileSync(join(deadlineMarkers, "events"), "utf8") : "";
      check("win32: hardenPrivateAsync past its deadline rejects in time, kills the slow child, and leaves the file as it was",
        deadline.status === 0 && /^rejected: failed to harden file /.test(deadlineReport.outcome ?? "") && (deadlineReport.ms ?? 9999) < 1500
        && deadlineEvents === "entry async\nstart async\n" && readFileSync(deadlineTarget, "utf8") === "unchanged\n",
        { deadlineReport, deadlineEvents, stderr: deadline.stderr.slice(-300) });
    }
    const sid = "S-1-5-21-1004336348-1177238915-682003330-1001";
    check("default task name carries the SID", scheduledTaskName(undefined, sid) === `cotal-daemon-${sid}`);
    check("home task name is derived from the home", scheduledTaskName("C:\\h", sid) === `cotal-daemon-${sha("C:\\h").slice(0, 16)}-${sid}`);
    check("a malformed SID refuses", code(() => scheduledTaskName(undefined, "S-1-x")) === "TARGET_UNAVAILABLE");
    const winArgv = ["C:\\Program Files\\nodejs\\node.exe", "--max-semi-space-size=1", "C:\\Program Files\\cotal\\cotal.js", "daemon", "serve", "--daemon-home", "C:\\Users\\a b\\home\\"];
    const t = renderScheduledTask({ sid, argv: winArgv, workingDirectory: "C:\\Users\\a b" });
    check("UTF-16LE with a byte order mark", t.bytes[0] === 0xff && t.bytes[1] === 0xfe && t.bytes.subarray(2).toString("utf16le") === t.text && t.sha256 === sha(t.bytes));
    check("the trigger and principal name the SID", t.text.includes(`<UserId>${sid}</UserId></LogonTrigger>`) && t.text.includes(`<Principal id="Author"><UserId>${sid}</UserId><LogonType>InteractiveToken</LogonType><RunLevel>LeastPrivilege</RunLevel></Principal>`));
    // A logon trigger's repetition starts only at the next logon, so a task registered mid-session would never restart.
    check("restarts by a one-minute repetition on a time trigger that ignores a running instance", /<TimeTrigger><Enabled>true<\/Enabled><StartBoundary>[^<]+<\/StartBoundary><Repetition><Interval>PT1M<\/Interval><StopAtDurationEnd>false<\/StopAtDurationEnd><\/Repetition><\/TimeTrigger>/.test(t.text) && t.text.split("<Repetition>").length === 2 && t.text.includes("<MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>") && !t.text.includes("<Duration>"));
    check("no run-time or battery limit", t.text.includes("<ExecutionTimeLimit>PT0S</ExecutionTimeLimit>") && t.text.includes("<DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>") && t.text.includes("<StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>"));
    check("the command is the executable, unquoted", t.command === winArgv[0] && t.text.includes(`<Command>${winArgv[0]}</Command>`));
    check("a C runtime split of the arguments returns them unchanged", JSON.stringify(splitWindows(t.arguments)) === JSON.stringify([winArgv[1], "C:\\Program Files\\cotal\\daemon-native.js", ...winArgv.slice(3)]), [t.arguments, splitWindows(t.arguments)]);
    check("% refuses", code(() => windowsArgument("%APPDATA%")) === "UNSUPPORTED");
    check("a double quote refuses", code(() => windowsArgument('a"b')) === "UNSUPPORTED");
    check("a relative executable refuses", code(() => renderScheduledTask({ sid, argv: ["node.exe"], workingDirectory: "C:\\" })) === "UNSUPPORTED");
    const app = join(root, "win-app"), launcher = join(app, "cotal-desktop.exe");
    mkdirSync(join(app, "runtime"), { recursive: true });
    writeFileSync(join(app, "runtime", "desktop-runtime.json"), "{}");
    const started = recordedServiceProgram(renderScheduledTask({ sid, argv: [launcher, "--daemon"], workingDirectory: "C:\\" }).bytes, "scheduled-task").entry;
    check("a task that starts the app's launcher belongs to the app", started === launcher && installationOwner(started).kind === "app", { started });
    check("so does the entry inside its runtime", installationOwner(join(app, "runtime", "dist", "cotal.js")).kind === "app");
    check("guard: a command-line copy stays one", installationOwner(join(root, "win-cli", "dist", "cotal.js")).kind === "cli");
  }

  console.log("N4 scheduled-task lifecycle");
  {
    const sid = "S-1-5-21-1-2-3-1001";
    const name = `cotal-daemon-${sid}`;
    const state = join(root, "win-state");
    mkdirSync(state, { mode: 0o700 });
    const paths: DaemonPaths = { dir: join(root, "wrun"), socket: process.platform === "win32" ? `\\\\.\\pipe\\cotal-smoke-absent-${process.pid}` : join(root, "wrun", "s"), state, lock: join(state, "daemon.lock") };
    const posixArgv = ["/opt/node", "/opt/cotal.js", "daemon", "serve"];
    let task: Record<string, unknown> = { present: false };
    // The helper's last argument is the name of the task, or null when it asks for this account.
    const asksTask = (c: Pick<Call, "file" | "args">) => c.file === process.execPath && JSON.parse(c.args.at(-1)!) !== null;
    // The working directory the adapter writes is the home it reads, which Windows takes from USERPROFILE.
    const security = { userId: sid, logonType: 3, runLevel: 0, workingDirectory: homedir(), enabled: true, instances: 0 };
    const r = recorder((c) => {
      if (c.file === process.execPath) return { stdout: JSON.stringify(asksTask(c) ? task : { sid }) };
      return {};
    });
    const service = scheduledTaskService(r.run);
    const plan = service.plan(paths, undefined, posixArgv, () => { throw new Error("a task pins no PATH"); });
    const asked = r.calls.find(asksTask)!;
    const planWith = (run: NativeRun) => scheduledTaskService(run).plan(paths, undefined, posixArgv, () => "");
    const stalled = recorder((c) => asksTask(c)
      // Exercise the real native runner with a safe child and a shorter time scale.
      ? nativeRun(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], undefined, 1_000) : { stdout: JSON.stringify({ sid }) });
    check("a task read that never answers refuses without publishing", code(() => planWith(stalled.run)) === "DEPENDENCY_UNAVAILABLE"
      && stalled.calls.length === 2 && !existsSync(plan.unitPath));
    for (const [what, answer] of [["says why it failed", { stdout: '{"failure":"Task Scheduler: Connect failed (HRESULT 0x80070005)"}' }], ["ends without an answer", { status: 1, detail: "no answer" }], ["answers something else", { stdout: "[]" }]] as const)
      check(`a task read that ${what} is not an absent task`, code(() => planWith(recorder((c) => asksTask(c) ? answer : { stdout: JSON.stringify({ sid }) }).run)) === "TARGET_UNAVAILABLE");
    const unnamed = recorder(() => ({ stdout: '{"sid":"host\\\\user"}' }));
    check("an account that isn't named refuses before any task is read", code(() => planWith(unnamed.run)) === "TARGET_UNAVAILABLE" && unnamed.calls.length === 1 && !asksTask(unnamed.calls[0]!), unnamed.calls);
    const options = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = "--max-old-space-size=64";
    try {
      const looked = recorder((c) => ({ stdout: JSON.stringify(asksTask(c) ? { present: false } : { sid }) }));
      planWith(looked.run);
      check("both reads get this process's environment without its options for Node", looked.calls.length === 2 && looked.calls.every((c) => c.env !== undefined && !("NODE_OPTIONS" in c.env) && Object.keys(c.env).length === Object.keys(process.env).length - 1), looked.calls.map((c) => Object.keys(c.env ?? {}).length));
    } finally { if (options === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = options; }
    check("this account is asked first, once", r.calls.filter((c) => c.file === process.execPath && !asksTask(c)).length === 1 && !asksTask(r.calls[0]!) && r.calls[0]!.timeoutMs === undefined);
    check("the task read takes the name as data, not as script text", asked.args[0] === "-e" && !asked.args[1]!.includes(name) && asked.args.at(-1) === JSON.stringify(name) && asked.args.length === 4 && asked.timeoutMs === undefined);
    check("plan names the task and its definition file", plan.unit === name && plan.unitPath === join(state, "service-task.xml") && plan.mechanism === "scheduled-task");
    check("plan states restart and start from the bytes", plan.restart === "every PT1M unless running (IgnoreNew)" && plan.wantedBy === `logon of ${sid}`, plan);
    task = { present: true, ...security, state: "Ready", actions: 1, execute: "x", arguments: "" };
    check("an existing task that is not Cotal's refuses CONFLICT", code(() => service.plan(paths, undefined, posixArgv, () => "")) === "CONFLICT");
    // As found on a real computer: the task is still registered, and the folder it points into was deleted.
    const gone = { present: true, ...security, state: "Ready", actions: 1, execute: "C:\\Users\\a b\\AppData\\Local\\Cotal\\cotal-desktop.exe", arguments: "--daemon" };
    const npmCopy = { ...gone, execute: "C:\\Program Files\\nodejs\\node.exe", arguments: '--max-semi-space-size=1 "C:\\Program Files\\npm\\cotal-ai\\dist\\daemon-native.js" daemon serve' };
    const elsewhere = "C:\\a b\\", separate = { ...npmCopy, arguments: `${npmCopy.arguments} --daemon-home "C:\\a b\\\\"` };
    for (const [found, left, daemonHome] of [["the app's", gone, undefined], ["a command-line copy's", npmCopy, undefined], ["a separate daemon home's", separate, elsewhere]] as const) {
      task = left;
      check(`${found} task with no record is one to take over`, service.plan(paths, daemonHome, posixArgv, () => "").leftover?.same === false, left);
      check("and never for another daemon home", code(() => service.plan(paths, daemonHome === undefined ? elsewhere : undefined, posixArgv, () => "")) === "CONFLICT", left);
    }
    for (const changed of [{ userId: "S-1-5-18" }, { logonType: 5 }, { runLevel: 1 }, { actions: 2 }, { arguments: "--uninstall" }, { arguments: "--daemonize" }, { arguments: "--daemon --verbose" }, { arguments: "--daemon  " }, { arguments: '"--daemon' }, { execute: "C:\\other.exe" }, { execute: "cotal-desktop.exe" }, { workingDirectory: "" },
      { ...npmCopy, arguments: `${npmCopy.arguments} --verbose` }, { ...npmCopy, arguments: npmCopy.arguments.replace("daemon-native.js", "other.js") }, { ...npmCopy, arguments: `script.js ${npmCopy.arguments}` }, { ...npmCopy, arguments: npmCopy.arguments.replace("C:\\Program Files\\npm\\cotal-ai\\dist\\", "") }]) {
      task = { ...gone, ...changed };
      check("a task of this name that does not run Cotal's service as this user refuses CONFLICT", code(() => service.plan(paths, undefined, posixArgv, () => "")) === "CONFLICT", changed);
    }
    writeFileSync(plan.unitPath, "foreign", { mode: 0o600 });
    task = gone;
    check("a definition that is not Cotal's refuses CONFLICT and is left unchanged", code(() => service.plan(paths, undefined, posixArgv, () => "")) === "CONFLICT" && readFileSync(plan.unitPath, "utf8") === "foreign");
    const rendered = plan.bytes.subarray(2).toString("utf16le");
    for (const [what, text] of [
      ["for another user", rendered.replaceAll(sid, "S-1-5-18")], ["for two users", rendered.replace(sid, "S-1-5-18")], ["with a second action", rendered.replace("</Exec>", "</Exec><Exec><Command>C:\\other.exe</Command></Exec>")],
      ["for another daemon home", rendered.replace("daemon serve", "daemon serve --daemon-home C:\\other")], ["with more rights", rendered.replace("LeastPrivilege", "HighestAvailable")], ["with another program", rendered.replace("daemon-native.js", "other.js")],
    ] as const) {
      const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
      writeFileSync(plan.unitPath, bytes);
      check(`a definition ${what} refuses CONFLICT and stays, although the task is Cotal's`, text !== rendered && code(() => service.plan(paths, undefined, posixArgv, () => "")) === "CONFLICT" && readFileSync(plan.unitPath).equals(bytes), text);
    }
    rmSync(plan.unitPath);
    task = { present: false };

    r.calls.length = 0;
    service.publish(plan);
    // Windows protects the file by ACL, not by mode bits, so only POSIX reads 0600 back.
    check("publish creates the definition with the planned digest", sha(readFileSync(plan.unitPath)) === plan.sha256 && (process.platform === "win32" || (lstatSync(plan.unitPath).mode & 0o777) === 0o600));
    check("this install's own definition with no record gets its record back", service.plan(paths, undefined, posixArgv, () => "").leftover?.same === true);
    check("another copy's definition is one to replace", service.plan(paths, undefined, ["/opt/2/node", "/opt/2/cotal.js", "daemon", "serve"], () => "").leftover?.same === false);
    service.register(plan);
    const schtasks = (calls: Call[]) => calls.filter((c) => c.file.endsWith("schtasks.exe")).map((c) => c.args.join(" ")).join(" | ");
    check("register runs /Create /XML then /Run", schtasks(r.calls) === `/Create /TN ${name} /XML ${plan.unitPath} | /Run /TN ${name}`, r.calls);

    const receipt: UnitReceipt = { v: 1, mechanism: "scheduled-task", unit: name, unitPath: plan.unitPath, unitSha256: plan.sha256, installedAt: "t" };
    {
      const text = plan.bytes.subarray(2).toString("utf16le");
      const own = { ...gone, execute: /<Command>([^<]*)</.exec(text)![1], arguments: /<Arguments>([^<]*)</.exec(text)![1] };
      let now: Record<string, unknown> = { ...gone, state: "Running", instances: 1 };
      const live = recorder((c) => {
        if (c.file === process.execPath) return { stdout: JSON.stringify(asksTask(c) ? now : { sid }) };
        if (c.args[0] === "/Delete") now = { present: false };
        if (c.args[0] === "/Create") now = { ...own };
        if (c.args[0] === "/Run") now = { ...now, state: "Running", instances: 1 };
        if (c.args[0] === "/Change") now = { ...now, enabled: c.args.includes("/ENABLE") };
        return {};
      });
      const left = scheduledTaskService(live.run);
      const ran = () => schtasks(live.calls).replaceAll(` /TN ${name}`, "");
      const planned = () => left.plan(paths, undefined, posixArgv, () => "");
      const other = planned();
      check("a task that runs something else than this install's definition is one to replace", other.leftover?.same === false && ran() === "", other);
      now = { ...now, ...npmCopy };
      check("a task that another copy registered anew after it was read stays", await takeOverLeftover(paths, left, other, receipt).then(() => "none", (error: CommandFailure) => error.code) === "CONFLICT" && ran() === "" && existsSync(plan.unitPath), live.calls);
      now = { ...gone, state: "Running", instances: 1 }; live.calls.length = 0;
      let answers = true;
      const falling = scheduledTaskService((file, args, env, timeoutMs) => {
        const out = live.run(file, args, env, timeoutMs);
        if (args[0] === "/Delete") answers = false;
        return answers || file !== process.execPath ? out : { ...out, stdout: "" };
      });
      check("a Task Scheduler that stops answering once the task was deleted leaves an unknown outcome and the definition", outcomeOf(() => falling.removeLeftover(other, undefined)) === "unknown" && ran().endsWith("/Delete /F") && existsSync(plan.unitPath), live.calls);
      now = { ...gone, state: "Running", instances: 1 }; live.calls.length = 0;
      check("replacing it disables, ends and deletes it, and removes its definition", await takeOverLeftover(paths, left, other, receipt) === false
        && ran() === "/Change /DISABLE | /End | /Delete /F" && !existsSync(plan.unitPath) && !readReceipt(paths), live.calls);
      check("then nothing is left", planned().leftover === undefined);
      left.publish(plan);
      live.calls.length = 0;
      check("this install's own definition gets its record back and is registered and started", await takeOverLeftover(paths, left, planned(), receipt) === true
        && ran() === `/Create /XML ${plan.unitPath} | /Run` && readReceipt(paths)?.unitSha256 === plan.sha256, live.calls);
      rmSync(unitReceiptFile(paths));
      live.calls.length = 0;
      check("its running task is not ended", planned().leftover?.same === true && await takeOverLeftover(paths, left, planned(), receipt) === true && ran() === "", live.calls);
      rmSync(unitReceiptFile(paths));
      now = { ...own, state: "Disabled", enabled: false }; live.calls.length = 0;
      check("one that was turned off is turned on and started", await takeOverLeftover(paths, left, planned(), receipt) === true && ran() === "/Change /ENABLE | /Run", live.calls);
      rmSync(unitReceiptFile(paths));
      now = { ...gone, execute: "C:\\other.exe" }; live.calls.length = 0;
      check("a task that stopped being Cotal's is not deleted", code(() => left.removeLeftover(other, undefined)) === "CONFLICT" && ran() === "" && existsSync(plan.unitPath), live.calls);
    }
    rmSync(plan.unitPath);
    const partial = { ...service, publish(next: typeof plan) { service.publish(next); throw new Error("interrupted after task publication"); } };
    check("task install interruption leaves a source with no receipt", code(() => installNativeSource(paths, partial, plan, receipt)) === "throw:interrupted after task publication" && !readReceipt(paths));
    r.calls.length = 0;
    finishNativeInstall(paths, undefined, service, candidate => service.check(candidate));
    check("task install recovers its receipt and registers the existing source", readReceipt(paths)?.unitSha256 === plan.sha256 && schtasks(r.calls) === `/Create /TN ${name} /XML ${plan.unitPath} | /Run /TN ${name}`);
    rmSync(unitReceiptFile(paths));
    const text = readFileSync(plan.unitPath).subarray(2).toString("utf16le");
    const recorded = { execute: /<Command>([^<]*)</.exec(text)![1], arguments: /<Arguments>([^<]*)</.exec(text)![1] };
    task = { present: true, ...security, state: "Running", actions: 1, ...recorded };
    check("check passes the task that runs the recorded command", code(() => service.check(receipt)) === "none");
    r.calls.length = 0;
    check("a receipt naming another task refuses CONFLICT", code(() => service.remove({ ...receipt, unit: "OneDrive Standalone Update Task" })) === "CONFLICT");
    check("a receipt naming another user's task refuses CONFLICT", code(() => service.remove({ ...receipt, unit: "cotal-daemon-S-1-5-21-9-9-9-1002" })) === "CONFLICT");
    check("and neither reached schtasks nor removed the definition", schtasks(r.calls) === "" && lstatSync(plan.unitPath).isFile());
    task = { present: true, ...security, state: "Running", actions: 1, execute: "C:\\other.exe", arguments: recorded.arguments };
    check("a task whose command changed refuses CONFLICT", code(() => service.check(receipt)) === "CONFLICT");
    task = { present: true, ...security, state: "Running", actions: 2, ...recorded };
    check("a task with a second action refuses CONFLICT", code(() => service.check(receipt)) === "CONFLICT");
    for (const changed of [{ userId: "S-1-5-18" }, { logonType: 5 }, { runLevel: 1 }, { workingDirectory: "C:\\foreign" }]) {
      task = { present: true, ...security, state: "Running", actions: 1, ...recorded, ...changed };
      check("changed task principal or working context refuses CONFLICT", code(() => service.check(receipt)) === "CONFLICT");
    }
    task = { present: true, ...security, state: "Running", actions: 1, ...recorded, instances: 1 };
    r.calls.length = 0;
    service.start(receipt);
    check("starting a running task does not restart it", schtasks(r.calls) === "");
    r.calls.length = 0;
    service.restart(receipt);
    check("restarting a running owned task ends then runs only that task", schtasks(r.calls) === `/End /TN ${name} | /Run /TN ${name}`, r.calls);
    task = { present: true, ...security, state: "Ready", actions: 1, ...recorded };
    r.calls.length = 0;
    service.restart(receipt);
    check("restarting an inactive owned task runs without ending it", schtasks(r.calls) === `/Run /TN ${name}`, r.calls);
    task = { present: true, ...security, state: "Running", actions: 1, ...recorded, userId: "S-1-5-18" };
    r.calls.length = 0;
    check("restarting a task with changed ownership refuses CONFLICT", code(() => service.restart(receipt)) === "CONFLICT");
    check("refused restart sends no schtasks mutation and preserves the definition", schtasks(r.calls) === "" && sha(readFileSync(plan.unitPath)) === receipt.unitSha256, r.calls);
    task = { present: false };
    r.calls.length = 0;
    check("restarting an absent task refuses TARGET_NOT_FOUND", code(() => service.restart(receipt)) === "TARGET_NOT_FOUND");
    check("absent restart neither creates nor runs a task", schtasks(r.calls) === "" && sha(readFileSync(plan.unitPath)) === receipt.unitSha256, r.calls);
    task = { present: true, ...security, state: "Ready", actions: 1, ...recorded };
    r.calls.length = 0;
    service.start(receipt);
    check("starting an inactive owned task submits one Run", schtasks(r.calls) === `/Run /TN ${name}`);
    r.calls.length = 0;
    service.startEnabled(receipt);
    check("update starts only the enabled owned idle task", schtasks(r.calls) === `/Run /TN ${name}`);
    task = { ...task, instances: 1 };
    r.calls.length = 0;
    service.startEnabled(receipt);
    check("update observes a native running instance without restarting it", schtasks(r.calls) === "");
    for (const changed of [{ enabled: false, instances: 0 }, { execute: "foreign", instances: 0 }, { userId: "S-1-5-18", instances: 0 }, { instances: undefined }]) {
      task = { present: true, ...security, state: "Ready", actions: 1, ...recorded, ...changed };
      r.calls.length = 0;
      check("update refuses disabled changed or unknown task without native mutation", code(() => service.startEnabled(receipt)) !== "none" && schtasks(r.calls) === "");
    }
    task = { present: true, ...security, state: "Ready", actions: 1, ...recorded };

    check("a different recorded digest refuses CONFLICT", code(() => service.check({ ...receipt, unitSha256: "0".repeat(64) })) === "CONFLICT");

    let nativeFailure = false;
    let keepRunning = false;
    let ignoreDisable = false;
    let reenableOnEnd = false;
    const refreshRunner = recorder(c => {
      if (c.file === process.execPath) return { stdout: JSON.stringify(asksTask(c) ? task : { sid }) };
      if (nativeFailure) return { status: 1, detail: "ambiguous native result" };
      if (c.args.includes("/DISABLE") && !ignoreDisable) task.enabled = false;
      if (c.args.includes("/ENABLE")) task.enabled = true;
      if (c.args[0] === "/End" && !keepRunning) task.instances = 0;
      if (c.args[0] === "/End" && reenableOnEnd) task.enabled = true;
      if (c.args[0] === "/Run") task.instances = 1;
      return {};
    });
    const asyncCode = async (fn: () => Promise<void>) => {
      try { await fn(); return "none"; } catch (error) { return error instanceof CommandFailure ? error.code : "unexpected"; }
    };
    const stopCause = async (action: () => void | Promise<void>, code: string, autostart: string, message: string) => {
      try { await action(); } catch (error) {
        return error instanceof CommandFailure && error.outcome === "unknown" && error.code === "OPERATION_UNKNOWN"
          && error.native?.code === code && JSON.stringify(error.native.detail) === JSON.stringify({ autostart }) && error.message === message;
      }
      return false;
    };
    const refreshService = scheduledTaskService(refreshRunner.run);
    const runningTask = { present: true, ...security, state: "Running", actions: 1, ...recorded, enabled: true, instances: 1 };
    task = { ...runningTask, state: "Disabled", enabled: false, instances: 0 };
    check("a plain start leaves a disabled idle task disabled", code(() => refreshService.start(receipt, false)) === "CONFLICT" && schtasks(refreshRunner.calls) === "" && task.enabled === false);
    refreshRunner.calls.length = 0;
    task = { ...runningTask, state: "Disabled", enabled: false, instances: 1 };
    check("an explicit resume with an instance running refuses", code(() => refreshService.start(receipt, true)) === "CONFLICT" && schtasks(refreshRunner.calls) === "" && task.enabled === false);
    refreshRunner.calls.length = 0;
    task = { ...runningTask, state: "Disabled", enabled: false, instances: 0 };
    refreshService.start(receipt, true);
    check("the person's start enables the disabled idle task and runs it", schtasks(refreshRunner.calls) === `/Change /TN ${name} /ENABLE | /Run /TN ${name}` && task.enabled === true && task.instances === 1);
    refreshRunner.calls.length = 0;
    task = { ...runningTask, enabled: true, instances: 1 };
    refreshService.prepareStop(receipt);
    const prepared = refreshRunner.calls;
    const disableAt = prepared.findIndex((call) => call.file.endsWith("schtasks.exe") && call.args[0] === "/Change" && call.args.includes("/DISABLE"));
    const confirmed = prepared.slice(disableAt + 1).some(asksTask);
    check("the person's stop disables and confirms before it ends", disableAt >= 0 && confirmed && !prepared.some((call) => call.args[0] === "/End") && task.enabled === false && task.instances === 1, prepared);
    refreshRunner.calls.length = 0;
    await refreshService.finishStop(receipt);
    const finished = refreshRunner.calls;
    const endAt = finished.findIndex((call) => call.file.endsWith("schtasks.exe") && call.args[0] === "/End");
    const disabledBeforeEnd = finished.slice(0, endAt).some(asksTask);
    check("the person's stop ends the task only after it is disabled", endAt > 0 && disabledBeforeEnd && !finished.some((call) => call.args.includes("/DISABLE")) && task.enabled === false && task.instances === 0, finished);
    refreshRunner.calls.length = 0;
    task = { ...runningTask, enabled: true, instances: 1 };
    nativeFailure = true;
    check("a failed Disable records unknown automatic start without ending the task",
      await stopCause(() => refreshService.prepareStop(receipt), "STOP_DISABLE_FAILED", "unknown", "automatic start could not be turned off, so the service was not stopped")
      && schtasks(refreshRunner.calls) === `/Change /TN ${name} /DISABLE`);
    nativeFailure = false;
    refreshRunner.calls.length = 0;
    ignoreDisable = true;
    check("a disable that does not confirm records that the task is still enabled",
      await stopCause(() => refreshService.prepareStop(receipt), "STOP_DISABLE_UNCONFIRMED", "on", "the owned task did not confirm disabled state; it was not ended")
      && schtasks(refreshRunner.calls) === `/Change /TN ${name} /DISABLE` && task.enabled === true);
    ignoreDisable = false;
    refreshRunner.calls.length = 0;
    check("an enabled task is not ended and records that automatic start is on",
      await stopCause(() => refreshService.finishStop(receipt), "STOP_TASK_NOT_DISABLED", "on", "the owned task is not disabled, so it was not ended")
      && schtasks(refreshRunner.calls) === "");
    task = { present: false };
    check("a task absent at End leaves automatic start unknown",
      await stopCause(() => refreshService.finishStop(receipt), "STOP_TASK_NOT_DISABLED", "unknown", "the owned task is not disabled, so it was not ended")
      && schtasks(refreshRunner.calls) === "");
    refreshRunner.calls.length = 0;
    task = { ...runningTask, enabled: true, instances: 1 };
    await refreshService.stop(receipt);
    check("Windows stop disables the task and then ends it", schtasks(refreshRunner.calls) === `/Change /TN ${name} /DISABLE | /End /TN ${name}` && task.enabled === false && task.instances === 0, refreshRunner.calls);
    refreshRunner.calls.length = 0;
    await refreshService.start(receipt, true);
    check("Windows start enables the stopped task and then runs it", schtasks(refreshRunner.calls) === `/Change /TN ${name} /ENABLE | /Run /TN ${name}` && task.enabled === true && task.instances === 1, refreshRunner.calls);
    refreshRunner.calls.length = 0;
    task = { ...runningTask };
    await refreshService.pause(receipt);
    check("refresh disables then ends without Run or deletion", schtasks(refreshRunner.calls) === `/Change /TN ${name} /DISABLE | /End /TN ${name}` && task.enabled === false && task.instances === 0 && existsSync(plan.unitPath));
    refreshRunner.calls.length = 0;
    refreshService.resume(receipt);
    check("refresh resumes only after pause with Enable then Run", schtasks(refreshRunner.calls) === `/Change /TN ${name} /ENABLE | /Run /TN ${name}`);
    refreshRunner.calls.length = 0;
    task = { ...runningTask, execute: "foreign" };
    check("refresh refuses foreign action without native mutation", await asyncCode(() => refreshService.pause(receipt)) === "CONFLICT" && schtasks(refreshRunner.calls) === "");
    task = { ...runningTask, instances: undefined };
    check("refresh refuses missing instance evidence", await asyncCode(() => refreshService.pause(receipt)) === "TARGET_UNAVAILABLE" && schtasks(refreshRunner.calls) === "");
    task = { ...runningTask };
    keepRunning = true;
    task = { ...runningTask, enabled: false, instances: 1 };
    refreshRunner.calls.length = 0;
    check("an end that leaves an instance records that automatic start is already off",
      await stopCause(() => refreshService.finishStop(receipt), "STOP_TASK_END_UNCONFIRMED", "off", "automatic start is already off, and the task still has a running instance. Run `cotal daemon stop` again.")
      && schtasks(refreshRunner.calls) === `/End /TN ${name}` && task.enabled === false);
    reenableOnEnd = true;
    check("the final task read records automatic start coming back on during End",
      await stopCause(() => refreshService.finishStop(receipt), "STOP_TASK_END_UNCONFIRMED", "on", "automatic start is already off, and the task still has a running instance. Run `cotal daemon stop` again."));
    reenableOnEnd = false;
    task = { ...runningTask };
    check("Disabled state alone cannot prove End completed", await asyncCode(() => refreshService.pause(receipt)) === "OPERATION_UNKNOWN");
    refreshRunner.calls.length = 0;
    check("resume refuses a still-running disabled task", code(() => refreshService.resume(receipt)) === "CONFLICT" && schtasks(refreshRunner.calls) === "");
    check("unresolved End forbids even enable-only recovery", refreshService.pendingEnd && code(() => refreshService.enable(receipt)) === "OPERATION_UNKNOWN" && schtasks(refreshRunner.calls) === "");
    task.instances = 0;
    refreshService.inspect(receipt);
    refreshService.enable(receipt);
    check("fresh zero-instance proof resolves End and enables without Run", !refreshService.pendingEnd && schtasks(refreshRunner.calls) === `/Change /TN ${name} /ENABLE`);
    refreshRunner.calls.length = 0;
    task = { ...runningTask, execute: "foreign", enabled: false };
    check("foreign task recovery sends no native action", code(() => refreshService.enable(receipt)) === "CONFLICT" && schtasks(refreshRunner.calls) === "");
    keepRunning = false;
    nativeFailure = true;
    task = { ...runningTask };
    refreshRunner.calls.length = 0;
    check("ambiguous Disable is not retried or followed by End", await asyncCode(() => refreshService.pause(receipt)) === "OPERATION_UNKNOWN" && schtasks(refreshRunner.calls) === `/Change /TN ${name} /DISABLE`);

    const copy = readFileSync(plan.unitPath);
    task = { present: true, ...security, state: "Running", actions: 1, ...recorded };
    r.calls.length = 0;
    service.remove(receipt);
    check("remove disables, ends the running task, then deletes it", schtasks(r.calls) === `/Change /TN ${name} /DISABLE | /End /TN ${name} | /Delete /TN ${name} /F`, r.calls);
    check("and removes the definition", (() => { try { lstatSync(plan.unitPath); return false; } catch { return true; } })());
    writeFileSync(plan.unitPath, copy, { mode: 0o600 });
    task = { present: true, ...security, state: "Ready", actions: 1, ...recorded };
    r.calls.length = 0;
    service.remove(receipt);
    check("a task that is not running is not ended", schtasks(r.calls) === `/Change /TN ${name} /DISABLE | /Delete /TN ${name} /F`, r.calls);
    writeFileSync(plan.unitPath, copy, { mode: 0o600 });
    task = { present: false };
    r.calls.length = 0;
    service.remove(receipt);
    check("an absent task needs no schtasks call", schtasks(r.calls) === "");
  }

  console.log("N5 receipt dispatch on this OS");
  if (process.platform === "linux") {
    const state = join(root, "linux-state");
    mkdirSync(state, { mode: 0o700 });
    const paths: DaemonPaths = { dir: join(root, "lrun"), socket: join(root, "lrun", "s"), state, lock: join(state, "daemon.lock") };
    const receiptFile = join(state, "service-unit.json");
    writeFileSync(receiptFile, JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath: join(state, "gone.service"), unitSha256: "0".repeat(64), installedAt: "t" }));
    check("a receipt without a mechanism is a systemd unit", code(() => planUninstall(paths, undefined)) === "TARGET_NOT_FOUND");
    writeFileSync(receiptFile, JSON.stringify({ v: 1, mechanism: "launchd-agent", unit: "ai.cotal.daemon", unitPath: receiptFile, unitSha256: "0".repeat(64), installedAt: "t" }));
    check("a LaunchAgent receipt refuses CONFLICT on Linux", code(() => planUninstall(paths, undefined)) === "CONFLICT");
    check("and the receipt is kept", lstatSync(receiptFile).isFile());
  } else console.log(`  ○ UNTESTED N5: the dispatch cells read a Linux receipt; this is ${process.platform}`);

  console.log("N6/N7 Linux receipt binding and install conflicts through the built CLI and real files");
  if (process.platform === "linux") {
    const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
    const tool = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
    // Drive the actual CLI under a stable symlink, then replace only its versioned Node target.
    // Native commands are recording stand-ins, never the host's service manager.
    for (const spelling of ["absolute", "relative", "path", "custom", "different-runtime", "fnm-file", "fnm-directory"] as const) {
      const dir = join(root, `node-${spelling}`);
      for (const name of ["", "home", "config", "rt", "native", "nodebin", "daemon", "cotal"])
        mkdirSync(join(dir, name), { mode: 0o700 });
      const node22 = join(dir, "nodebin", "node-22"), node24 = join(dir, "nodebin", "node-24");
      const stable = join(dir, "nodebin", "node");
      copyFileSync(process.execPath, node22);
      symlinkSync("node-22", stable);
      const transient = spelling === "fnm-file" || spelling === "fnm-directory";
      const session = join(dir, "rt", "fnm_multishells", "123_456_789");
      let invoked = stable;
      if (transient) {
        mkdirSync(join(dir, "rt", "fnm_multishells"));
        if (spelling === "fnm-directory") symlinkSync(dir, session, "dir");
        else { mkdirSync(session); mkdirSync(join(session, "nodebin")); symlinkSync(node22, join(session, "nodebin", "node")); }
        invoked = join(session, "nodebin", "node");
      }
      const home = join(dir, "daemon");
      const unit = `cotal-daemon-${sha(home).slice(0, 16)}.service`;
      const context = { home: join(dir, "home"), config: join(dir, "config"), calls: join(dir, "calls.jsonl"), units: [unit] };
      const configFile = join(dir, "context.json");
      writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
      for (const name of ["systemctl", "loginctl"]) writeFileSync(join(dir, "native", name), `#!${process.execPath}\n${tool}`, { mode: 0o700 });
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key)));
      Object.assign(env, { HOME: context.home, USER: "smoke", LOGNAME: "smoke", COTAL_HOME: join(dir, "cotal"), XDG_CONFIG_HOME: context.config, XDG_RUNTIME_DIR: root, XDG_CACHE_HOME: join(dir, "cache"), XDG_DATA_HOME: join(dir, "data"), XDG_STATE_HOME: join(dir, "state"), PATH: `${join(dir, "native")}:${join(dir, "nodebin")}:/usr/bin:/bin`, DAEMON_UNIT_FIXTURE: configFile, ...smokeTelemetryOff, NO_COLOR: "1" });
      const call = (verb: string, flags: string[] = []) => {
        const args = [cli, "daemon", verb, "--daemon-home", home, "--json", ...flags];
        const result = spelling === "path"
          ? spawnSync("/bin/sh", ["-c", 'exec node "$@"', "node-case", ...args], { cwd: dir, env, encoding: "utf8", timeout: 30_000 })
          : spawnSync(spelling === "relative" ? "./nodebin/node" : invoked, args, { cwd: dir, env, encoding: "utf8", timeout: 30_000, ...(spelling === "custom" ? { argv0: "not-a-node-command" } : spelling === "different-runtime" ? { argv0: process.execPath } : {}) });
        if (result.error || result.signal) throw new Error(`Node ${spelling} ${verb} did not exit normally: ${result.error ?? result.signal}`);
        const doc = JSON.parse(result.stdout) as { result?: { alreadyInstalled?: boolean }; error?: { code?: string; remedy?: string } };
        return { status: result.status, doc };
      };
      check(`Node ${spelling} installs through the shipped entry`, call("install").status === 0);
      const unitPath = join(context.config, "systemd", "user", unit), receiptFile = join(home, "service-unit.json");
      const source = readFileSync(unitPath, "utf8"), receipt = readFileSync(receiptFile, "utf8");
      const retainedNode = join(home, "service-node", `${sha(readFileSync(node22))}-node`);
      check(`Node ${spelling} keeps an exact private copy of the invoked runtime`, source.includes(`ExecStart="${retainedNode}" `)
        && sha(readFileSync(retainedNode)) === sha(readFileSync(node22)) && (statSync(retainedNode).mode & 0o777) === 0o700);
      check(`Node ${spelling} positive control verifies its unchanged installation`, call("install").doc.result?.alreadyInstalled === true && call("start").status === 0);
      if (transient) {
        if (spelling === "fnm-directory") rmSync(session);
        else rmSync(join(session, "nodebin", "node"));
        invoked = node22;
        check(`Node ${spelling} survives removal of its shell link`, existsSync(node22) && call("install").doc.result?.alreadyInstalled === true && call("start").status === 0 && readFileSync(unitPath, "utf8") === source && readFileSync(receiptFile, "utf8") === receipt);
        continue;
      }
      if (spelling === "custom" || spelling === "different-runtime") continue;
      copyFileSync(process.execPath, node24);
      rmSync(stable); symlinkSync("node-24", stable); rmSync(node22);
      const preview = call("install", ["--dry-run"]), installed = call("install");
      check(`Node ${spelling} stream switch keeps preview and install idempotent`, preview.status === 0 && preview.doc.result?.alreadyInstalled === true && installed.status === 0 && installed.doc.result?.alreadyInstalled === true);
      check(`Node ${spelling} stream switch preserves unit and receipt bytes`, readFileSync(unitPath, "utf8") === source && readFileSync(receiptFile, "utf8") === receipt);
      const status = call("status");
      check(`Node ${spelling} absent endpoint recommends starting the recorded service for the selected home`, status.status === 2 && status.doc.error?.code === "TARGET_UNAVAILABLE" && status.doc.error.remedy?.startsWith(`Start the recorded service with \`${daemonCommandCopy("start", home)}\`.`) === true && status.doc.error.remedy.includes(`systemctl --user status ${unit}`), status);
      check(`Node ${spelling} start still reaches the native adapter`, call("start").status === 0);
      if (spelling === "absolute") {
        for (const [field, value] of [["daemonHome", join(dir, "other-daemon")], ["mechanism", "launchd-agent"]] as const) {
          const foreign = JSON.stringify({ ...JSON.parse(receipt), [field]: value });
          writeFileSync(receiptFile, foreign, { mode: 0o600 });
          const callsBefore = readFileSync(context.calls, "utf8");
          const stopped = call("status");
          check(`Status names the mismatched ${field} receipt without issuing a native request`, stopped.status === 2 && stopped.doc.error?.code === "TARGET_UNAVAILABLE"
            && stopped.doc.error.remedy?.includes("The service receipt does not match") === true && stopped.doc.error.remedy.includes(receiptFile)
            && !/daemon (setup|start)/.test(stopped.doc.error.remedy) && readFileSync(context.calls, "utf8") === callsBefore
            && readFileSync(receiptFile, "utf8") === foreign, stopped);
        }
        writeFileSync(receiptFile, receipt, { mode: 0o600 });
        for (const missing of ["unit", "manager"] as const) {
          if (missing === "unit") rmSync(unitPath);
          else writeFileSync(join(dir, "native", "systemctl"), `#!${process.execPath}\nprocess.exit(1);`, { mode: 0o700 });
          const callsBefore = readFileSync(context.calls, "utf8");
          const refused = call("status");
          const expected = missing === "unit" ? `systemctl --user status ${unit}` : "The systemd user manager is not reachable: run from a logged-in session";
          const callsAfter = readFileSync(context.calls, "utf8");
          check(`Absent ${missing} preserves the endpoint refusal and limits native lookup to a read`, refused.status === 2 && refused.doc.error?.code === "TARGET_UNAVAILABLE"
            && refused.doc.error.remedy?.includes(expected) === true && (missing === "unit" || !/daemon (setup|start|serve)/.test(refused.doc.error.remedy))
            && callsAfter === callsBefore + (missing === "unit" ? '{"operation":"directory-read"}\n' : ""), refused);
          const plain = spawnSync(stable, [cli, "daemon", "status", "--daemon-home", home, "--plain"], { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
          check(`Absent ${missing} plain status still names the missing endpoint`, plain.status === 2 && plain.stderr.includes("no daemon endpoint") && plain.stderr.includes("NOT_RUNNING") && !plain.stderr.includes("nothing was removed"), { stdout: plain.stdout, stderr: plain.stderr });
          if (missing === "unit") writeFileSync(unitPath, source, { mode: 0o600 });
          else writeFileSync(join(dir, "native", "systemctl"), `#!${process.execPath}\n${tool}`, { mode: 0o700 });
        }
      }
      // Old releases wrote a resolved target. Keep ownership strict and offer explicit replacement.
      const legacy = source.replace(`ExecStart="${retainedNode}"`, `ExecStart="${node22}"`);
      writeFileSync(unitPath, legacy, { mode: 0o600 });
      writeFileSync(receiptFile, JSON.stringify({ ...JSON.parse(receipt), unitSha256: sha(legacy) }), { mode: 0o600 });
      const refusal = call("install");
      const repair = `${daemonCommandCopy("uninstall", home, ["--yes"])} && ${daemonCommandCopy("install", home)}`;
      check(`Node ${spelling} missing runtime refuses without native authority and names repair`, refusal.status === 2 && refusal.doc.error?.code === "TARGET_UNAVAILABLE" && refusal.doc.error.remedy?.includes(repair) === true && readFileSync(unitPath, "utf8") === legacy, refusal);
      // A changed source still refuses before replacement guidance can grant any native effect.
      writeFileSync(unitPath, `${legacy}\n# edited\n`);
      const callsBefore = readFileSync(context.calls, "utf8");
      const changed = call("install");
      check(`Node ${spelling} changed source refuses without native mutation`, changed.status === 2 && changed.doc.error?.code === "CONFLICT" && readFileSync(context.calls, "utf8").slice(callsBefore.length).trim().split("\n").every(line => JSON.parse(line).operation === "directory-read"), changed);
      writeFileSync(unitPath, legacy, { mode: 0o600 });
      const repaired = spawnSync("/bin/sh", ["-c", `cotal() { "${stable}" "${cli}" "$@"; }\n${repair}`], { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
      check(`Node ${spelling} copied legacy repair installs the private runtime`, repaired.status === 0 && readFileSync(unitPath, "utf8").includes(`ExecStart="${retainedNode}" `) && call("install").doc.result?.alreadyInstalled === true, { status: repaired.status, stdout: repaired.stdout, stderr: repaired.stderr });
    }
    const quotedRoot = join(root, "quoted"); mkdirSync(quotedRoot, { mode: 0o700 });
    const quotedNative = join(quotedRoot, "native"); mkdirSync(quotedNative, { mode: 0o700 });
    const quotedHome = join(quotedRoot, "home with space"); mkdirSync(quotedHome, { mode: 0o700 });
    const quotedRuntime = join(quotedRoot, "runtime"); mkdirSync(quotedRuntime, { mode: 0o700 });
    mkdirSync(join(quotedRoot, "daemon"), { mode: 0o700 });
    const quotedContext = join(quotedRoot, "context.json"), quotedCalls = join(quotedRoot, "calls.jsonl");
    for (const name of ["systemctl", "loginctl"]) writeFileSync(join(quotedNative, name), `#!${process.execPath}\n${tool}`, { mode: 0o700 });
    const quote = (value: string) => `$'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
    const special = join(quotedHome, "config 'quote' \\ café $(touch NEVER)");
    const quotedCases: Array<{ name: string; environment: string; expected?: string; refusal?: string }> = [
      { name: "quoted HOME", environment: `HOME=${quote(quotedHome)}`, expected: join(quotedHome, ".config") },
      { name: "quoted XDG takes precedence", environment: `HOME=/wrong\nXDG_CONFIG_HOME=${quote(special)}`, expected: special },
      { name: "octal UTF-8", environment: `HOME=$'${quotedHome}/caf\\303\\251'`, expected: join(quotedHome, "café", ".config") },
      { name: "empty quoted XDG uses manager HOME", environment: `HOME=${quote(quotedHome)}\nXDG_CONFIG_HOME=$''`, expected: join(quotedHome, ".config") },
      { name: "unterminated quote", environment: "HOME=$'/broken", refusal: "SCHEMA_INVALID" },
      { name: "trailing shell content", environment: "HOME=$'/home';touch NEVER", refusal: "SCHEMA_INVALID" },
      { name: "unknown escape", environment: "HOME=$'/home/\\q'", refusal: "SCHEMA_INVALID" },
      { name: "invalid UTF-8", environment: "HOME=$'/home/\\377'", refusal: "SCHEMA_INVALID" },
      { name: "escaped newline", environment: "HOME=$'/home/\\nname'", refusal: "TARGET_UNAVAILABLE" },
      { name: "escaped NUL", environment: "HOME=$'/home/\\000name'", refusal: "TARGET_UNAVAILABLE" },
      { name: "relative quoted path", environment: "HOME=$'relative home'", refusal: "TARGET_UNAVAILABLE" },
      { name: "duplicate directory", environment: `HOME=${quote(quotedHome)}\nHOME=/other`, refusal: "SCHEMA_INVALID" },
    ];
    for (const cell of quotedCases) {
      writeFileSync(quotedContext, JSON.stringify({ home: quotedHome, calls: quotedCalls, environmentOutput: cell.environment }), { mode: 0o600 });
      const env = { ...process.env, HOME: quotedHome, USER: "smoke", LOGNAME: "smoke", COTAL_HOME: join(quotedRoot, "cotal"), XDG_CONFIG_HOME: "/wrong-shell-config", XDG_RUNTIME_DIR: quotedRuntime, PATH: `${quotedNative}:/usr/bin:/bin`, DAEMON_UNIT_FIXTURE: quotedContext, ...smokeTelemetryOff, NO_COLOR: "1" };
      for (const format of ["--plain", "--json"]) {
        const child = spawnSync(process.execPath, [cli, "daemon", "install", "--daemon-home", join(quotedRoot, "daemon"), "--dry-run", format], { cwd: quotedRoot, env, encoding: "utf8", timeout: 30_000 });
        const output = `${child.stdout}${child.stderr}`;
        const doc = format === "--json" ? JSON.parse(child.stdout) as { result?: { unitPath?: string }; error?: { code?: string } } : undefined;
        check(`N6 ${cell.name} ${format}`, !child.error && !child.signal && (cell.refusal
          ? child.status === (cell.refusal === "SCHEMA_INVALID" ? 1 : 2) && (doc ? doc.error?.code === cell.refusal : output.includes(cell.refusal))
          : child.status === 0 && (doc ? doc.result?.unitPath === join(cell.expected!, "systemd", "user", `cotal-daemon-${sha(join(quotedRoot, "daemon")).slice(0, 16)}.service`) : output.includes(cell.expected!))), { status: child.status, output });
      }
    }
    check("N6 quoted directories never execute shell text or publish a unit", !existsSync(join(quotedRoot, "NEVER")) && !existsSync(join(quotedRoot, "daemon", "service-unit.json")));
    check("N6 quoted directory previews use only directory and linger reads", readFileSync(quotedCalls, "utf8").trim().split("\n").every(line => ["directory-read", "linger-read"].includes(JSON.parse(line).operation)));
    const runtime = join(root, "rt"); mkdirSync(runtime, { mode: 0o700 });
    for (const kind of ["default", "managed", "lost-source-read", "outside-path", "wrong-unit", "copied-home", "unrecorded-default", "unrecorded-managed", "unrecorded-directory", "unrecorded-symlink", "unrecorded-uninspectable"]) {
      const dir = join(root, `${kind}\u2014unicode`); mkdirSync(dir, { mode: 0o700 });
      for (const name of ["home", "cotal", "a", "b", "config", "native"]) mkdirSync(join(dir, name), { mode: 0o700 });
      const a = join(dir, "a"), b = join(dir, "b");
      const context = { home: join(dir, "home"), config: join(dir, "config"), calls: join(dir, "calls.jsonl"), units: ["cotal-daemon.service", `cotal-daemon-${sha(a).slice(0, 16)}.service`, `cotal-daemon-${sha(b).slice(0, 16)}.service`] };
      const configFile = join(dir, "context.json"); writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
      for (const name of ["systemctl", "loginctl"]) writeFileSync(join(dir, "native", name), `#!${process.execPath}\n${tool}`, { mode: 0o700 });
      const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key)));
      const defaultInstall = kind === "default" || kind === "unrecorded-default";
      Object.assign(env, { USER: "smoke", LOGNAME: "smoke", HOME: context.home, ...(defaultInstall ? {} : { COTAL_HOME: join(dir, "cotal") }), XDG_CONFIG_HOME: context.config, XDG_RUNTIME_DIR: runtime, XDG_CACHE_HOME: join(dir, "cache"), XDG_STATE_HOME: join(dir, "state"), XDG_DATA_HOME: join(dir, "data"), PATH: `${join(dir, "native")}:/usr/local/bin:/usr/bin:/bin:${(process.env.PATH ?? "").split(":").filter(path => path.startsWith("/")).join(":")}`, DAEMON_UNIT_FIXTURE: configFile, ...smokeTelemetryOff, NO_COLOR: "1" });
      const invoke = (verb: string, home: string | undefined, flags: string[] = []) => {
        const child = spawnSync(process.execPath, [cli, "daemon", verb, ...(home ? ["--daemon-home", home] : []), ...flags], { cwd: dir, env, encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 });
        if (child.error || child.signal) throw new Error(`N6 ${verb} did not exit normally`);
        return child;
      };
      const call = (verb: string, home: string | undefined, flags: string[] = [], plain = false) => {
        const child = invoke(verb, home, [...flags, plain ? "--plain" : "--json"]);
        const doc = (plain ? {} : JSON.parse(child.stdout)) as { outcome?: string; result?: { state: string; unitPath: string; unit?: string; alreadyInstalled?: boolean }; error?: { code: string; remedy?: string } };
        return { status: child.status, doc, out: child.stdout, err: child.stderr };
      };
      const effects = (): number => existsSync(context.calls) ? readFileSync(context.calls, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { operation: string }).filter((c) => !["directory-read", "linger-read", "autostart-read"].includes(c.operation)).length : 0;
      const home = defaultInstall ? undefined : a;
      const receiptFile = join(home ?? join(defaultInstall ? join(context.home, ".cotal") : join(dir, "cotal"), "daemon"), "service-unit.json");
      if (kind.startsWith("unrecorded-")) {
        const unitPath = join(context.config, "systemd", "user", home ? context.units[1]! : context.units[0]!);
        const preview = call("install", home, ["--dry-run"]);
        check(`N7 ${kind} absent-path control previews without writing`, preview.status === 0 && preview.doc.outcome === "ok" && preview.doc.result?.state === "would-install" && preview.doc.result.unitPath === unitPath && !existsSync(unitPath) && !existsSync(receiptFile), preview);
        const foreign = "[Unit]\nDescription=Foreign unit\n";
        const missing = join(dir, "missing.service");
        if (kind === "unrecorded-uninspectable") writeFileSync(join(context.config, "systemd"), foreign, { mode: 0o600 });
        else {
          mkdirSync(join(context.config, "systemd", "user"), { recursive: true, mode: 0o700 });
          if (kind === "unrecorded-directory") mkdirSync(unitPath, { mode: 0o700 });
          else if (kind === "unrecorded-symlink") symlinkSync(missing, unitPath);
          else writeFileSync(unitPath, foreign, { mode: 0o600 });
        }
        const expected = kind === "unrecorded-uninspectable" ? "TARGET_UNAVAILABLE" : "CONFLICT";
        const before = readFileSync(context.calls, "utf8");
        const plain = invoke("install", home, ["--dry-run", "--plain"]);
        const results = [call("install", home, ["--dry-run"]), call("install", home)];
        check(`N7 ${kind} plain preview refuses ${expected}`, plain.status === 2 && `${plain.stdout}${plain.stderr}`.includes(expected), { status: plain.status, stdout: plain.stdout, stderr: plain.stderr });
        check(`N7 ${kind} JSON preview and apply refuse ${expected}`, results.every((r) => r.status === 2 && r.doc.outcome === "refused" && r.doc.error?.code === expected), results);
        const calls = readFileSync(context.calls, "utf8").slice(before.length).trim().split("\n").map((line) => JSON.parse(line) as { operation: string });
        // When the daemon home already exists, the real install reads the manager directory once more before its lock (install-service-node.ts decideBeforeLock). The default kind's home does not exist, so its plan refuses before that read. Each of its three runs also asks the manager for the home folder that the service starts with.
        check(`N7 ${kind} reads only the manager directory before refusing`, calls.length === (kind === "unrecorded-uninspectable" ? 4 : kind === "unrecorded-default" ? 9 : 7) && calls.every((c) => c.operation === "directory-read"), calls);
        const unchanged = kind === "unrecorded-uninspectable" ? readFileSync(join(context.config, "systemd"), "utf8") === foreign
          : kind === "unrecorded-directory" ? lstatSync(unitPath).isDirectory()
          : kind === "unrecorded-symlink" ? lstatSync(unitPath).isSymbolicLink() && readlinkSync(unitPath) === missing && !existsSync(missing)
          : readFileSync(unitPath, "utf8") === foreign;
        check(`N7 ${kind} keeps the foreign path and writes no receipt`, unchanged && !existsSync(receiptFile));
        continue;
      }
      const installed = call("install", home, [], true);
      if (installed.status !== 0) throw new Error(`N6 ${kind} install fixture refused: exit=${installed.status} stdout=${installed.out} stderr=${installed.err}`);
      const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as UnitReceipt;
      if (kind === "lost-source-read") {
        rmSync(receiptFile);
        const sourceBefore = readFileSync(receipt.unitPath, "utf8");
        writeFileSync(configFile, JSON.stringify({ ...context, changeSourceDuringUnitRead: receipt.unitPath }), { mode: 0o600 });
        const before = readFileSync(context.calls, "utf8");
        const recovery = call("install", home);
        const native = readFileSync(context.calls, "utf8").slice(before.length).trim().split("\n").map(line => JSON.parse(line) as { operation: string });
        check("N7 lost receipt recovery refuses a source changed after planning verification", recovery.status === 2 && recovery.doc.error?.code === "CONFLICT"
          && JSON.parse(readFileSync(configFile, "utf8")).recoveryUnitReads === 2, recovery);
        check("N7 changed source gains no receipt or native mutation", !existsSync(receiptFile) && native.filter(row => row.operation === "unit-read").length === 2
          && !native.some(row => ["start", "stop", "restart", "daemon-reload", "enable", "disable", "enable-linger"].includes(row.operation)) && readFileSync(receipt.unitPath, "utf8") !== sourceBefore, native);
        continue;
      }
      if (kind === "default" || kind === "managed") {
        const before = effects();
        const receiptBefore = readFileSync(receiptFile, "utf8"), sourceBefore = readFileSync(receipt.unitPath, "utf8");
        if (kind === "default") {
          const unitDir = dirname(receipt.unitPath), saved = join(dir, "saved-unit-directory");
          const inspect = (code: string) => ["install", "uninstall"].every((verb) => {
            const r = call(verb, home, ["--dry-run"]);
            return r.status === 2 && r.doc.error?.code === code && r.out.includes("keep the install receipt") && !r.out.includes("is gone");
          });
          if (uid !== 0) {
            chmodSync(unitDir, 0);
            try { check("a directory the daemon cannot enter does not make its unit absent", inspect("PERMISSION_DENIED")); }
            finally { chmodSync(unitDir, 0o700); }
          }
          renameSync(unitDir, saved);
          writeFileSync(unitDir, "fixture", { flag: "wx", mode: 0o600 });
          try { check("a non-directory in the recorded unit path does not prove absence", inspect("TARGET_UNAVAILABLE")); }
          finally { rmSync(unitDir); renameSync(saved, unitDir); }
        }
        const repeats = [call("install", home, ["--dry-run"]), call("install", home)];
        check(`N7 recorded ${kind} install succeeds without native effects or rewrites`, repeats.every((r) => r.status === 0 && r.doc.result?.alreadyInstalled === true) && effects() === before && readFileSync(receiptFile, "utf8") === receiptBefore && readFileSync(receipt.unitPath, "utf8") === sourceBefore, repeats);
        const again = call("install", home);
        const suffix = home ? ` --daemon-home '${home}'` : "";
        check(`N6 ${kind} install hints retain the selected daemon`, installed.out.includes(`Read it with \`cotal daemon status${suffix}\`, and remove it with \`cotal daemon uninstall${suffix}\`.`), installed.out);
        const printed = /remove it with `([^`]+)`/.exec(installed.out)?.[1];
        if (printed !== `cotal daemon uninstall${suffix}`) throw new Error("unexpected install removal hint");
        const copied = spawnSync("/bin/sh", ["-c", `cotal() { exec "$COPY_NODE" "$COPY_CLI" "$@"; }\n${printed} --dry-run --json`], { cwd: dir, env: { ...env, COPY_NODE: process.execPath, COPY_CLI: cli }, encoding: "utf8", timeout: 30_000 });
        const copiedDoc = JSON.parse(copied.stdout) as { result?: { unit?: string; state?: string } };
        check(`N6 copied ${kind} install hint reaches its recorded Unicode-home unit`, copied.status === 0 && copiedDoc.result?.unit === receipt.unit && copiedDoc.result.state === "would-remove", copiedDoc);
        check(`N6 repeat ${kind} install reports the same verified unit`, again.status === 0 && again.doc.result?.alreadyInstalled === true && again.doc.result?.unit === receipt.unit, again.doc);
        const retry = spawnSync(process.execPath, [cli, "daemon", "install", ...(home ? ["--daemon-home", home] : []), "--plain"], { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
        check(`N6 repeat ${kind} install acknowledges the existing service in plain output`, retry.status === 0 && retry.stdout.includes("Already installed") && !retry.stderr.includes("before installing again"), { stdout: retry.stdout, stderr: retry.stderr });

        check(`N6 valid ${kind} receipt plans and starts`, call("uninstall", home, ["--dry-run"]).status === 0 && call("start", home).status === 0);
        if (home) {
          const savedHome = join(dir, "saved-daemon-home");
          const beforeRecovery = readFileSync(context.calls, "utf8").length;
          renameSync(home, savedHome);
          try {
            const install = call("install", home, ["--dry-run"]);
            const uninstall = call("uninstall", home, ["--dry-run"]);
            check("N6 install and uninstall still find the surviving unit after the daemon home is deleted",
              install.status === 0 && install.doc.result?.state === "would-install" && install.doc.result.unit === receipt.unit
              && uninstall.status === 0 && uninstall.doc.result?.state === "would-remove" && uninstall.doc.result.unit === receipt.unit,
              { install, uninstall });
            const recoveryCalls = readFileSync(context.calls, "utf8").slice(beforeRecovery).trim().split("\n").map(line => JSON.parse(line) as { operation: string });
            check("N6 surviving unit previews only read native state and leave the home absent",
              recoveryCalls.some(row => row.operation === "unit-read")
              && recoveryCalls.every(row => ["directory-read", "linger-read", "unit-read"].includes(row.operation))
              && !existsSync(home) && readFileSync(receipt.unitPath, "utf8") === sourceBefore, recoveryCalls);
          } finally { renameSync(savedHome, home); }
        }
        const machineHome = home ?? join(context.home, ".cotal");
        const recordDir = join(machineHome, "daemon", spaceSegment("retirement"));
        const store = join(recordDir, "service-store");
        mkdirSync(store, { recursive: true, mode: 0o700 });
        for (const name of ["service-connect.json", "register-request.json", "service-identity.json"])
          writeFileSync(join(recordDir, name), "private fixture record", { mode: 0o600 });
        writeFileSync(join(store, "store.id"), "private fixture store", { mode: 0o600 });
        const unrelated = join(recordDir, "manager.log");
        writeFileSync(unrelated, "preserve Manager log", { mode: 0o600 });
        check(`N6 ${kind} uninstall preview retains service records`, call("uninstall", home, ["--dry-run"]).status === 0 && existsSync(store));
        const removed = call("uninstall", home, ["--yes"]);
        check(`N6 valid ${kind} receipt removes its source and receipt`, removed.status === 0 && !existsSync(receipt.unitPath) && !existsSync(receiptFile));
        check(`N6 ${kind} uninstall removes service records in the selected machine home`, !existsSync(store)
          && ["service-connect.json", "register-request.json", "service-identity.json"].every(name => !existsSync(join(recordDir, name)))
          && readFileSync(unrelated, "utf8") === "preserve Manager log");
        continue;
      }
      let selected = home, changed = { ...receipt };
      let unrelated: string | undefined;
      if (kind === "outside-path") {
        unrelated = join(context.home, "unrelated.txt");
        writeFileSync(unrelated, readFileSync(receipt.unitPath), { mode: 0o600 });
        changed = { ...receipt, unitPath: unrelated };
      } else if (kind === "wrong-unit") changed = { ...receipt, unit: context.units[2]! };
      else selected = b;
      const selectedReceipt = join(selected!, "service-unit.json");
      writeFileSync(selectedReceipt, JSON.stringify(changed), { mode: 0o600 });
      const before = effects();
      const results = [call("uninstall", selected, ["--dry-run"]), call("start", selected), call("uninstall", selected, ["--yes"])];
      check(`N6 ${kind} refuses plan, start and uninstall`, results.every((r) => r.status === 2 && r.doc.error?.code === "CONFLICT"));
      check(`N6 ${kind} submits no service action`, effects() === before);
      check(`N6 ${kind} keeps source, receipt and unrelated file`, existsSync(receipt.unitPath) && existsSync(selectedReceipt) && (unrelated === undefined || existsSync(unrelated)));
    }
  } else console.log(`  ○ UNTESTED N6: Linux CLI receipt binding; this is ${process.platform}`);

  console.log("N7 Linux dry-run loginctl prerequisite through the built CLI");
  if (process.platform === "linux") {
    const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
    const tool = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
    for (const available of [false, true]) {
      const dir = join(root, available ? "preview-ready" : "preview-no-loginctl");
      mkdirSync(dir, { mode: 0o700 });
      for (const name of ["home", "cotal", "daemon", "config", "runtime", "native"]) mkdirSync(join(dir, name), { mode: 0o700 });
      const daemonHome = join(dir, "daemon");
      const unit = `cotal-daemon-${sha(daemonHome).slice(0, 16)}.service`;
      const context = { home: join(dir, "home"), config: join(dir, "config"), calls: join(dir, "calls.jsonl"), units: [unit] };
      const configFile = join(dir, "context.json");
      writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
      for (const name of available ? ["systemctl", "loginctl"] : ["systemctl"]) writeFileSync(join(dir, "native", name), `#!${process.execPath}\n${tool}`, { mode: 0o700 });
      // No host PATH entries: the missing-tool cell must not find the machine's loginctl.
      const env = { USER: "smoke", LOGNAME: "smoke", HOME: context.home, COTAL_HOME: join(dir, "cotal"), XDG_CONFIG_HOME: context.config, XDG_RUNTIME_DIR: root, XDG_CACHE_HOME: join(dir, "cache"), XDG_STATE_HOME: join(dir, "state"), XDG_DATA_HOME: join(dir, "data"), PATH: join(dir, "native"), DAEMON_UNIT_FIXTURE: configFile, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      for (const format of ["plain", "json"]) {
        const child = spawnSync(process.execPath, [cli, "daemon", "install", "--daemon-home", daemonHome, "--dry-run", `--${format}`], { cwd: dir, env, encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 });
        if (child.error || child.signal) throw new Error(`N7 ${format} did not exit normally`);
        if (format === "json") {
          const doc = JSON.parse(child.stdout) as { outcome: string; error?: { code: string; message: string; remedy?: string }; result?: { state: string; lingerAlready: boolean } };
          check(`N7 ${available ? "ready" : "missing loginctl"} JSON outcome`, child.status === (available ? 0 : 2) && doc.outcome === (available ? "ok" : "refused"), doc);
          check(`N7 ${available ? "ready" : "missing loginctl"} JSON guidance`, available
            ? doc.result?.state === "would-install" && doc.result.lingerAlready === true
            : doc.error?.code === "DEPENDENCY_UNAVAILABLE" && /loginctl/.test(doc.error.message) && !/no unit was written/.test(doc.error.message) && /loginctl.*PATH/.test(doc.error.remedy ?? "") && /logged-in session/.test(doc.error.remedy ?? ""), doc);
        } else {
          const output = child.stdout + child.stderr;
          check(`N7 ${available ? "ready" : "missing loginctl"} plain outcome and guidance`, available
            ? child.status === 0 && /Would install/.test(output) && /Linger:\s+already enabled/.test(output) && /Nothing was written, enabled or started\./.test(output)
            : child.status === 2 && /DEPENDENCY_UNAVAILABLE/.test(output) && !/no unit was written/.test(output) && /Next\s+make loginctl available on PATH/.test(output) && /logged-in session/.test(output), output);
        }
        check(`N7 ${available ? "ready" : "missing loginctl"} ${format} writes no unit or receipt`, !existsSync(join(context.config, "systemd", "user", unit)) && !existsSync(join(daemonHome, "service-unit.json")));
      }
      const operations = readFileSync(context.calls, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { operation: string }).operation);
      check(`N7 ${available ? "ready" : "missing loginctl"} performs only prerequisite reads`, JSON.stringify(operations) === JSON.stringify(available ? ["directory-read", "linger-read", "directory-read", "linger-read"] : ["directory-read", "directory-read"]), operations);
      if (available) {
        const beforeFlags = readFileSync(context.calls, "utf8");
        const preview = (nodeOptions: string[]) => {
          const child = spawnSync(process.execPath, [...nodeOptions, cli, "daemon", "install", "--daemon-home", daemonHome, "--dry-run", "--json"],
            { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
          const doc = JSON.parse(child.stdout) as { error?: { code?: string; message?: string; remedy?: string }; result?: { state?: string } };
          return { status: child.status, doc, containsValue: child.stdout.includes("cotal-smoke-condition") };
        };
        const split = preview(["--conditions", "cotal-smoke-condition"]);
        check("N7 split Node option refusal explains how to run the same daemon install", split.status === 2 && split.doc.error?.code === "UNSUPPORTED"
          && split.doc.error.message?.includes("--name=value") === true && /original command.*installed.*--name=value/.test(split.doc.error.remedy ?? "")
          && !split.containsValue, split);
        const joined = preview(["--conditions=cotal-smoke-condition"]);
        check("N7 supported Node option spelling reaches the same dry-run plan", joined.status === 0 && joined.doc.result?.state === "would-install", joined);
        const readsAfterFlags = readFileSync(context.calls, "utf8").slice(beforeFlags.length).trim().split("\n");
        check("N7 Node option previews only read native state and leave no unit or receipt", readsAfterFlags.length > 0
          && readsAfterFlags.every(line => ["directory-read", "linger-read"].includes(JSON.parse(line).operation))
          && !existsSync(join(context.config, "systemd")) && !existsSync(join(daemonHome, "service-unit.json")), readsAfterFlags);
        renameSync(daemonHome, join(dir, "saved-daemon-home"));
        const before = readFileSync(context.calls, "utf8");
        for (const [verb, flags, message] of [
          ["install", [], "the --daemon-home directory does not exist; create it with mode 0700 first"],
          ["uninstall", ["--dry-run"], "this daemon has no installed unit recorded by `cotal daemon install`; nothing was removed"],
        ] as const) {
          const child = spawnSync(process.execPath, [cli, "daemon", verb, "--daemon-home", daemonHome, ...flags, "--json"], { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
          const doc = JSON.parse(child.stdout) as { outcome: string; error?: { code: string; message: string } };
          check(`N7 ${verb} names the right refusal for an absent home with no unit`, !child.error && child.status === 2
            && doc.outcome === "refused" && doc.error?.code === "TARGET_NOT_FOUND" && doc.error.message === message, doc);
        }
        const reads = readFileSync(context.calls, "utf8").slice(before.length).trim().split("\n");
        check("N7 absent home refusals only read the user manager directory and create nothing",
          reads.length === 2 && reads.every(line => JSON.parse(line).operation === "directory-read")
          && !existsSync(daemonHome) && !existsSync(join(context.config, "systemd")), reads);
      }
    }
  } else console.log(`  ○ UNTESTED N7: Linux CLI prerequisites; this is ${process.platform}`);
  console.log("N8 Linux unit-directory preflight and linger ordering through the built CLI");
  if (process.platform === "linux") {
    const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
    const tool = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
    // A group-writable directory is refused only where another account can reach it. An ancestor that
    // denies group and other accounts search permission protects it, so the refusal cells open the
    // chain above them and the -private cells keep it closed.
    const reachable = (path: string): boolean => {
      for (let parent = dirname(path); ; parent = dirname(parent)) {
        if ((lstatSync(parent).mode & 0o011) === 0) return false;
        if (dirname(parent) === parent) return true;
      }
    };
    chmodSync(root, 0o755);
    for (const kind of ["group-ancestor", "group-ancestor-private", "world-ancestor", "group-leaf", "group-leaf-private", "symlink", "file-ancestor", "changed-after-plan", "protected-missing", "protected-existing", "linger-denied", "existing-unit", "source-on-enable", "directory-on-enable", "source-on-read", "directory-on-read"]) {
      const dir = join(root, `preflight-${kind}`);
      mkdirSync(dir, { mode: 0o700 });
      for (const name of ["home", "cotal", "config", "runtime", "native"]) mkdirSync(join(dir, name), { mode: 0o700 });
      const config = join(dir, "config");
      const unitDir = join(config, "systemd", "user");
      const unitPath = join(unitDir, "cotal-daemon.service");
      const lingerFile = join(dir, "linger");
      const receiptFile = join(dir, "home", ".cotal", "daemon", "service-unit.json");
      writeFileSync(lingerFile, "Linger=no\n", { mode: 0o600 });
      if (["group-leaf", "group-leaf-private", "protected-existing", "existing-unit"].includes(kind)) mkdirSync(unitDir, { recursive: true, mode: 0o700 });
      if (kind === "group-ancestor" || kind === "group-leaf") chmodSync(dir, 0o755);
      if (kind === "group-ancestor" || kind === "group-ancestor-private") chmodSync(config, 0o775);
      if (kind === "world-ancestor") chmodSync(config, 0o777);
      if (kind === "group-leaf") for (const open of [config, join(config, "systemd")]) chmodSync(open, 0o755);
      if (kind === "group-leaf" || kind === "group-leaf-private") chmodSync(unitDir, 0o775);
      if (kind === "symlink") symlinkSync(join(dir, "home"), join(config, "systemd"));
      if (kind === "file-ancestor") writeFileSync(join(config, "systemd"), "not a directory");
      if (kind === "existing-unit") writeFileSync(unitPath, "foreign unit", { mode: 0o600 });
      const changedSource = kind.startsWith("source-on-");
      const changedDirectory = kind.startsWith("directory-on-");
      const changedDuringLinger = changedSource || changedDirectory;
      const phase = kind.endsWith("-enable") ? "enable" : "read";
      const context = { home: join(dir, "home"), config, calls: join(dir, "calls.jsonl"), units: ["cotal-daemon.service"], lingerFile, publication: [unitPath, receiptFile], denyLinger: kind === "linger-denied", ...(kind === "changed-after-plan" ? { changeDirectoryOnLingerRead: config } : {}), ...(changedSource ? { changeSourceDuringLinger: phase } : {}), ...(changedDirectory ? { changeDirectoryDuringLinger: phase } : {}) };
      const configFile = join(dir, "context.json");
      writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
      for (const name of ["systemctl", "loginctl"]) writeFileSync(join(dir, "native", name), `#!${process.execPath}\n${tool}`, { mode: 0o700 });
      // Only recording stand-ins can run, including during the private-group proof.
      const env = { USER: "smoke", LOGNAME: "smoke", HOME: context.home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: root, XDG_CACHE_HOME: join(dir, "cache"), XDG_STATE_HOME: join(dir, "state"), XDG_DATA_HOME: join(dir, "data"), PATH: join(dir, "native"), DAEMON_UNIT_FIXTURE: configFile, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", ...smokeTelemetryOff, NO_COLOR: "1" };
      const call = (verb: string, flags: string[]) => {
        const child = spawnSync(process.execPath, [cli, "daemon", verb, ...flags], { cwd: dir, env, encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 });
        if (child.error || child.signal) throw new Error(`N8 ${kind} ${verb} did not exit normally`);
        return { status: child.status, output: child.stdout + child.stderr };
      };
      const operations = (): string[] => existsSync(context.calls) ? readFileSync(context.calls, "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { operation: string }).operation) : [];
      const effects = () => operations().filter((operation) => !["directory-read", "linger-read", "autostart-read"].includes(operation));
      const unsafe = ["world-ancestor", "symlink", "file-ancestor"].includes(kind) || kind === "group-ancestor" && reachable(config) || kind === "group-leaf" && reachable(unitDir);
      const directoryExisted = existsSync(unitDir);
      const previewRefusal = kind === "existing-unit" ? "CONFLICT" : kind === "file-ancestor" ? "TARGET_UNAVAILABLE" : unsafe ? "PERMISSION_DENIED" : undefined;
      for (const format of ["plain", "json"]) {
        const preview = call("install", ["--dry-run", `--${format}`]);
        check(`N8 ${kind} ${format} preview`, preview.status === (previewRefusal ? 2 : 0) && (previewRefusal ? preview.output.includes(previewRefusal) : /Would install|would-install/.test(preview.output)), preview);
        check(`N8 ${kind} ${format} preview writes nothing`, existsSync(unitDir) === directoryExisted && !existsSync(receiptFile) && (kind === "existing-unit" ? readFileSync(unitPath, "utf8") === "foreign unit" : !existsSync(unitPath)) && effects().length === 0 && readFileSync(lingerFile, "utf8") === "Linger=no\n");
        if (kind === "changed-after-plan") chmodSync(config, 0o700);
      }
      const installed = call("install", ["--json"]);
      const refused = unsafe || changedDuringLinger || ["changed-after-plan", "existing-unit", "linger-denied"].includes(kind);
      check(`N8 ${kind} apply outcome`, installed.status === (changedSource ? 3 : refused ? 2 : 0) && (previewRefusal === undefined || installed.output.includes(previewRefusal)), installed);
      if (unsafe || kind === "changed-after-plan" || kind === "existing-unit") {
        check(`N8 ${kind} refusal changes no linger or native state`, effects().length === 0 && readFileSync(lingerFile, "utf8") === "Linger=no\n", operations());
        check(`N8 ${kind} refusal publishes no source or receipt`, !existsSync(receiptFile) && (kind === "existing-unit" ? readFileSync(unitPath, "utf8") === "foreign unit" : !existsSync(unitPath)));
      } else if (changedDuringLinger) {
        const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as UnitReceipt;
        check(`N8 ${kind} detects changed source or protection`, installed.output.includes(changedSource ? "OPERATION_UNKNOWN" : "PERMISSION_DENIED"), installed);
        check(`N8 ${kind} submits no registration after linger`, effects().join(",") === "enable-linger" && readFileSync(lingerFile, "utf8") === "Linger=yes\n", operations());
        check(`N8 ${kind} retains source and receipt for inspection`, receipt.unitPath === unitPath && existsSync(unitPath) && (changedSource ? receipt.unitSha256 !== sha(readFileSync(unitPath)) : receipt.unitSha256 === sha(readFileSync(unitPath)) && (lstatSync(config).mode & 0o777) === 0o777));
        const removal = call("uninstall", ["--dry-run", "--json"]);
        const refusal = changedDirectory ? removal.output.includes("PERMISSION_DENIED") && removal.output.includes(`chmod go-w ${config}`) : /CONFLICT/.test(removal.output);
        check(`N8 ${kind} refuses unsafe uninstall without further native effects`, removal.status === 2 && refusal && effects().join(",") === "enable-linger" && existsSync(unitPath) && existsSync(receiptFile), removal);
      } else {
        const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as UnitReceipt;
        check(`N8 ${kind} publication matches its receipt`, receipt.unitPath === unitPath && receipt.unitSha256 === sha(readFileSync(unitPath)) && (lstatSync(unitPath).mode & 0o777) === 0o600);
        check(`N8 ${kind} native ordering`, effects().join(",") === (kind === "linger-denied" ? "enable-linger" : "enable-linger,daemon-reload,enable,start"), operations());
        if (kind === "linger-denied") {
          const repair = "Ask an administrator to run `sudo loginctl enable-linger smoke`, then run `systemctl --user enable --now cotal-daemon.service` yourself.";
          const beforeReceipt = readFileSync(receiptFile, "utf8");
          check("N8 linger refusal names administrator recovery without discarding the receipt", installed.output.includes("recorded unit was not enabled or started") && installed.output.includes(repair) && JSON.parse(beforeReceipt).unitSha256 === sha(readFileSync(unitPath)), installed);
          const effectCount = effects().length;
          const plain = call("install", ["--plain"]);
          const repeated = call("install", ["--json"]);
          const status = call("status", ["--json"]);
          check("N8 retry completes without claiming linger was enabled", plain.status === 0 && plain.output.includes("Service recorded") && /^\s*Linger:\s+not enabled$/m.test(plain.output) && plain.output.includes(repair) && !plain.output.includes("enabled by this install") && !plain.output.includes("Already installed"), plain);
          check("N8 retry carries the warning in the existing JSON result envelope", repeated.status === 0 && JSON.parse(repeated.output).result.lingerEnabled === false && JSON.parse(repeated.output).warnings.some((warning: { message: string }) => warning.message.includes(repair)), repeated);
          check("N8 stopped status retains NOT_RUNNING and diagnoses autostart", status.status === 2 && JSON.parse(status.output).error.cause.code === "NOT_RUNNING" && JSON.parse(status.output).error.remedy.includes(repair), status);
          const retryEffects = effects().slice(effectCount);
          check("N8 retry and status leave linger off without native mutations", retryEffects.length === 0 && readFileSync(lingerFile, "utf8") === "Linger=no\n", retryEffects);
          for (const [unitFileState, linger, note, command] of [
            ["enabled", "no", "will not keep running after logout", "sudo loginctl enable-linger smoke`"],
            ["enabled-runtime", "yes", "will not start automatically after a restart", "`systemctl --user enable --now cotal-daemon.service`"],
            ["masked", "yes", "autostart could not be verified", ""],
            ["enabled", "unknown", "autostart could not be verified", "`loginctl show-user smoke --property=Linger` and `systemctl --user is-enabled cotal-daemon.service`"],
          ] as const) {
            writeFileSync(configFile, JSON.stringify({ ...context, unitFileState }));
            writeFileSync(lingerFile, `Linger=${linger}\n`);
            const retry = call("install", ["--plain"]);
            check(`N8 ${unitFileState} with linger ${linger} does not claim autostart`, retry.status === 0 && retry.output.includes(note) && retry.output.includes(command) && !retry.output.includes("keeps running after you log out"), retry);
            if (linger === "unknown") check("N8 unreadable linger is not reported as off", /^\s*Linger:\s+could not be verified$/m.test(retry.output), retry);
          }
          check("N8 retry and status leave the recorded service unchanged", effects().join(",") === "enable-linger" && readFileSync(receiptFile, "utf8") === beforeReceipt && sha(readFileSync(unitPath)) === receipt.unitSha256, operations());
        }
        const removed = call("uninstall", ["--yes", "--json"]);
        check(`N8 ${kind} uninstall recovers recorded installation`, removed.status === 0 && !existsSync(unitPath) && !existsSync(receiptFile), removed);
      }
    }
    chmodSync(root, 0o700);
    {
      const dir = join(root, "oom-policy-reconcile");
      for (const name of ["", "home", "cotal", "daemon", "config", "native", "foreign"]) mkdirSync(join(dir, name), { mode: 0o700 });
      const daemonHome = join(dir, "daemon");
      const unit = `cotal-daemon-${sha(daemonHome).slice(0, 16)}.service`;
      const unitPath = join(dir, "config", "systemd", "user", unit);
      const receiptPath = join(daemonHome, "service-unit.json");
      const context = { home: join(dir, "home"), config: join(dir, "config"), calls: join(dir, "calls.jsonl"), units: [unit], dropInPaths: "" };
      const configFile = join(dir, "context.json");
      writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
      for (const name of ["systemctl", "loginctl"]) writeFileSync(join(dir, "native", name), `#!${process.execPath}\n${tool}`, { mode: 0o700 });
      const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key)));
      Object.assign(cleanEnv, { USER: "smoke", LOGNAME: "smoke", HOME: context.home, COTAL_HOME: join(dir, "cotal"), XDG_CONFIG_HOME: context.config, XDG_RUNTIME_DIR: root, XDG_CACHE_HOME: join(dir, "cache"), XDG_STATE_HOME: join(dir, "state"), XDG_DATA_HOME: join(dir, "data"), PATH: `${join(dir, "native")}:/usr/bin:/bin`, DAEMON_UNIT_FIXTURE: configFile, COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", ...smokeTelemetryOff, NO_COLOR: "1" });
      const savedEnv = { PATH: process.env.PATH, DAEMON_UNIT_FIXTURE: process.env.DAEMON_UNIT_FIXTURE, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, XDG_DATA_HOME: process.env.XDG_DATA_HOME };
      const savedEntry = process.argv[1], savedExecArgv = process.execArgv;
      const installed = spawnSync(process.execPath, [cli, "daemon", "install", "--daemon-home", daemonHome, "--json"], {
        cwd: dir,
        env: cleanEnv,
        encoding: "utf8",
        timeout: 30_000,
      });
      check("N8 OOMPolicy reconcile fixture installs cleanly", installed.status === 0, { status: installed.status, stdout: installed.stdout, stderr: installed.stderr });
      const modernSource = readFileSync(unitPath, "utf8");
      const legacySource = modernSource.replace("OOMPolicy=continue\n", "");
      const receipt = JSON.parse(readFileSync(receiptPath, "utf8")) as UnitReceipt;
      const writeLegacy = (text = legacySource) => {
        writeFileSync(unitPath, text, { mode: 0o600 });
        writeFileSync(receiptPath, `${JSON.stringify({ ...receipt, unitSha256: sha(text) })}\n`, { mode: 0o600 });
      };
      const operationsSince = (offset: number): string[] => readFileSync(context.calls, "utf8").slice(offset).trim().split("\n").filter(Boolean).map(line => (JSON.parse(line) as { operation: string }).operation);
      try {
        process.env.PATH = `${join(dir, "native")}:/usr/bin:/bin`;
        process.env.DAEMON_UNIT_FIXTURE = configFile;
        process.env.XDG_RUNTIME_DIR = root;
        process.env.XDG_CONFIG_HOME = context.config;
        process.env.XDG_DATA_HOME = join(dir, "data");
        process.execArgv = [];
        process.argv[1] = cli;
        const isPolicySkipLine = (lines: string[], reason: string) =>
          lines.length === 1 && lines[0] === `machine daemon: ${unit} left unchanged (${reason}); Cotal did not update or reload OOMPolicy`;
        // 1. Operator drop-in present: leave untouched without daemon-reload or restart, printing one skip line.
        writeLegacy();
        writeFileSync(configFile, JSON.stringify({ ...context, dropInPaths: `${unitPath}.d/operator.conf` }), { mode: 0o600 });
        let before = readFileSync(context.calls, "utf8").length;
        let skipLines: string[] = [];
        check("N8 drop-in skips in-place OOMPolicy rewrite with one skip line",
          reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => skipLines.push(line)) === false
          && readFileSync(unitPath, "utf8") === legacySource
          && !operationsSince(before).includes("daemon-reload") && !operationsSince(before).includes("stop")
          && isPolicySkipLine(skipLines, "drop-ins are present"), skipLines);
        // 1b. Prefix (`cotal-.service.d`) and type (`service.d`) drop-in directories with .conf files skip rewrite and print one skip line.
        writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
        for (const dropInFolder of ["cotal-.service.d", "service.d"] as const) {
          writeLegacy();
          const dropInDir = join(context.config, "systemd", "user", dropInFolder);
          mkdirSync(dropInDir, { recursive: true, mode: 0o700 });
          writeFileSync(join(dropInDir, "override.conf"), "[Service]\nEnvironment=PREFIX_DROPIN=1\n", { mode: 0o600 });
          before = readFileSync(context.calls, "utf8").length;
          skipLines = [];
          check(`N8 ${dropInFolder} drop-in directory skips in-place OOMPolicy rewrite with one skip line`,
            reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => skipLines.push(line)) === false
            && readFileSync(unitPath, "utf8") === legacySource
            && !operationsSince(before).includes("daemon-reload")
            && isPolicySkipLine(skipLines, "drop-ins are present"), skipLines);
          rmSync(dropInDir, { recursive: true, force: true });
        }
        // 2. NeedDaemonReload=yes on a legacy unit skips the rewrite without sweeping un-reloaded edits into daemon-reload.
        writeLegacy();
        writeFileSync(configFile, JSON.stringify({ ...context, needDaemonReload: "yes" }), { mode: 0o600 });
        before = readFileSync(context.calls, "utf8").length;
        skipLines = [];
        check("N8 NeedDaemonReload=yes skips in-place OOMPolicy rewrite with one skip line",
          reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => skipLines.push(line)) === false
          && readFileSync(unitPath, "utf8") === legacySource
          && !operationsSince(before).includes("daemon-reload")
          && isPolicySkipLine(skipLines, "the unit already has a pending reload"), skipLines);
        // 2b. Another loaded user unit with NeedDaemonReload=yes (or unparseable/failing `show '*'`) skips before rewriting and prints one skip line.
        for (const [label, extra, expectedReason] of [
          ["another unit pending reload", { otherUnitNeedDaemonReload: "yes" }, "another user unit has a pending reload"],
          ["failed show *", { failAllUnitsShow: true }, "loaded user units could not be verified"],
          ["unparseable show *", { allUnitsOutput: `Id=${unit}\nUnexpected=1\n` }, "loaded user units could not be verified"],
        ] as const) {
          writeLegacy();
          writeFileSync(configFile, JSON.stringify({ ...context, ...extra }), { mode: 0o600 });
          before = readFileSync(context.calls, "utf8").length;
          skipLines = [];
          check(`N8 ${label} skips OOMPolicy rewrite and daemon-reload with one skip line`,
            reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => skipLines.push(line)) === false
            && readFileSync(unitPath, "utf8") === legacySource
            && operationsSince(before).includes("all-units-read")
            && !operationsSince(before).includes("daemon-reload")
            && isPolicySkipLine(skipLines, expectedReason), skipLines);
        }
        // 3. Hand-edited unit (digest mismatch): leave untouched without native unit-read or reload, printing one skip line.
        writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
        writeFileSync(unitPath, `${legacySource}# operator edit\n`, { mode: 0o600 });
        before = readFileSync(context.calls, "utf8").length;
        skipLines = [];
        check("N8 hand-edited unit skips in-place OOMPolicy rewrite without native calls and prints one skip line",
          reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => skipLines.push(line)) === false
          && readFileSync(unitPath, "utf8").endsWith("# operator edit\n")
          && operationsSince(before).length === 0
          && isPolicySkipLine(skipLines, "the unit file was modified"), skipLines);
        // 4. Foreign installation unit: leave untouched without daemon-reload, printing one skip line.
        for (const name of ["node", "cotal.js"]) writeFileSync(join(dir, "foreign", name), "", { mode: 0o700 });
        const foreignSource = `[Service]\nExecStart="${join(dir, "foreign", "node")}" "${join(dir, "foreign", "cotal.js")}" daemon serve --daemon-home "${daemonHome}"\nRestart=always\n`;
        writeLegacy(foreignSource);
        before = readFileSync(context.calls, "utf8").length;
        skipLines = [];
        check("N8 foreign installation unit is not rewritten and prints one skip line",
          reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => skipLines.push(line)) === false
          && readFileSync(unitPath, "utf8") === foreignSource
          && !operationsSince(before).includes("daemon-reload")
          && isPolicySkipLine(skipLines, "the service belongs to another Cotal installation"), skipLines);
        // 4b. Missing `systemctl` and silent user manager each skip without failing and print one skip line.
        writeLegacy();
        const emptyPathDir = join(dir, "empty-bin");
        mkdirSync(emptyPathDir, { mode: 0o700 });
        process.env.PATH = emptyPathDir;
        skipLines = [];
        check("N8 missing systemctl skips OOMPolicy rewrite with one skip line",
          reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => skipLines.push(line)) === false
          && readFileSync(unitPath, "utf8") === legacySource
          && isPolicySkipLine(skipLines, "systemctl was not found"), skipLines);
        process.env.PATH = `${join(dir, "native")}:/usr/bin:/bin`;
        writeFileSync(configFile, JSON.stringify({ ...context, failShowEnvironment: true }), { mode: 0o600 });
        skipLines = [];
        check("N8 silent systemd user manager skips OOMPolicy rewrite with one skip line",
          reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => skipLines.push(line)) === false
          && readFileSync(unitPath, "utf8") === legacySource
          && isPolicySkipLine(skipLines, "the systemd user manager did not answer"), skipLines);
        writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
        // 5. Held service-repair.lock from another live process skips immediately (<1s) instead of waiting 30s and prints one skip line.
        writeLegacy();
        const lockFile = join(daemonHome, "service-repair.lock");
        const holder = spawn(process.execPath, ["-e", `
          const fs = require("node:fs");
          const stat = fs.readFileSync("/proc/" + process.pid + "/stat", "utf8");
          const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
          fs.writeFileSync(${JSON.stringify(lockFile)}, JSON.stringify({ pid: process.pid, start, nonce: "a".repeat(24), ts: Date.now(), label: "service-repair" }) + "\\n", { mode: 0o600 });
          process.stdout.write("held\\n");
          setInterval(() => {}, 60_000);
        `], { stdio: ["ignore", "pipe", "ignore"] });
        await new Promise<void>((resolve, reject) => {
          holder.once("error", reject);
          holder.stdout!.once("data", () => resolve());
        });
        try {
          before = readFileSync(context.calls, "utf8").length;
          skipLines = [];
          const startedAt = Date.now();
          const skipped = reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => skipLines.push(line));
          const elapsedMs = Date.now() - startedAt;
          check("N8 held service-repair.lock skips immediately without blocking and prints one skip line",
            skipped === false && elapsedMs < 2000 && readFileSync(unitPath, "utf8") === legacySource && operationsSince(before).length === 0
            && isPolicySkipLine(skipLines, "another service repair is in progress"),
            { skipped, elapsedMs, skipLines });
        } finally {
          holder.kill("SIGKILL");
          await new Promise<void>(resolve => holder.once("close", () => resolve()));
          rmSync(lockFile, { force: true });
        }
        // 6. Real SIGKILL between writing unitPath and updating service-unit.json leaves service-policy-repair.json (not service-repair.json) and recovers cleanly on the next run (and via repairMissingInstalledProgram).
        const crashLoader = join(dir, "kill-after-unit-write.mjs");
        writeFileSync(crashLoader, `
          import fs from "node:fs";
          import { syncBuiltinESMExports } from "node:module";
          const origRenameSync = fs.renameSync;
          fs.renameSync = (oldPath, newPath) => {
            origRenameSync(oldPath, newPath);
            if (String(newPath) === ${JSON.stringify(unitPath)}) process.kill(process.pid, "SIGKILL");
          };
          syncBuiltinESMExports();
        `, { mode: 0o600 });
        const compiledInstallUrl = new URL("../dist/daemon/install.js", import.meta.url).href;
        for (const recoverVia of ["reconcile", "repair", "intent-with-dropin"] as const) {
          writeLegacy();
          const killed = spawnSync(process.execPath, [
            "--import", crashLoader, "--input-type=module", "-e",
            `process.execArgv = []; process.argv = [process.execPath, ${JSON.stringify(cli)}]; const { reconcileInstalledSystemdOomPolicy } = await import(${JSON.stringify(compiledInstallUrl)}); reconcileInstalledSystemdOomPolicy({ state: ${JSON.stringify(daemonHome)} }, ${JSON.stringify(daemonHome)});`,
          ], { cwd: dir, env: cleanEnv, encoding: "utf8", timeout: 15_000 });
          const journalAfterCrash = readServiceRepair(daemonHome, servicePolicyRepairFile(daemonHome));
          check(`N8 SIGKILL between unit and receipt writes (${recoverVia}) records service-policy-repair.json without writing service-repair.json`,
            killed.signal === "SIGKILL" && journalAfterCrash !== undefined && !existsSync(serviceRepairFile(daemonHome))
            && readFileSync(unitPath, "utf8") === modernSource
            && (JSON.parse(readFileSync(receiptPath, "utf8")) as UnitReceipt).unitSha256 === sha(legacySource),
            { status: killed.status, signal: killed.signal, stderr: killed.stderr });
          before = readFileSync(context.calls, "utf8").length;
          if (recoverVia === "reconcile") {
            const recovered = reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome);
            check("N8 next OOMPolicy reconcile reclaims stale lock, completes interrupted journal, and reloads",
              recovered === true && readServiceRepair(daemonHome, servicePolicyRepairFile(daemonHome)) === undefined && !existsSync(lockFile)
              && (JSON.parse(readFileSync(receiptPath, "utf8")) as UnitReceipt).unitSha256 === sha(modernSource)
              && operationsSince(before).includes("daemon-reload"));
          } else if (recoverVia === "repair") {
            const repaired = await repairMissingInstalledProgram({ state: daemonHome, socket: join(daemonHome, "d.sock"), lock: join(daemonHome, "daemon.lock") }, daemonHome);
            check("N8 repairMissingInstalledProgram finishes interrupted OOMPolicy journal without reporting missing program",
              repaired === false && readServiceRepair(daemonHome, servicePolicyRepairFile(daemonHome)) === undefined && !existsSync(lockFile)
              && (JSON.parse(readFileSync(receiptPath, "utf8")) as UnitReceipt).unitSha256 === sha(modernSource)
              && operationsSince(before).includes("daemon-reload"));
          } else {
            const dropInDir = `${unitPath}.d`;
            mkdirSync(dropInDir, { recursive: true, mode: 0o700 });
            writeFileSync(join(dropInDir, "pending.conf"), "[Service]\nEnvironment=P=1\n", { mode: 0o600 });
            writeFileSync(configFile, JSON.stringify({ ...context, needDaemonReload: "yes", oomPolicy: "stop" }), { mode: 0o600 });
            const intentLines: string[] = [];
            const recoveredNoReload = reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => intentLines.push(line));
            check("N8 intent completion with unloaded drop-in finishes receipt without reloading and prints one skip line",
              recoveredNoReload === false && readServiceRepair(daemonHome, servicePolicyRepairFile(daemonHome)) === undefined
              && (JSON.parse(readFileSync(receiptPath, "utf8")) as UnitReceipt).unitSha256 === sha(modernSource)
              && !operationsSince(before).includes("daemon-reload")
              && intentLines.length === 1 && intentLines[0]!.includes("needs a reload") && intentLines[0]!.includes("Cotal did not reload it"),
              intentLines);
            rmSync(dropInDir, { recursive: true, force: true });
            writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
          }
        }
        // 6b. Conflicting service-policy-repair.json throws policy-specific refusal text and remedy, never missing-program wording.
        {
          writeLegacy();
          const killed = spawnSync(process.execPath, [
            "--import", crashLoader, "--input-type=module", "-e",
            `process.execArgv = []; process.argv = [process.execPath, ${JSON.stringify(cli)}]; const { reconcileInstalledSystemdOomPolicy } = await import(${JSON.stringify(compiledInstallUrl)}); reconcileInstalledSystemdOomPolicy({ state: ${JSON.stringify(daemonHome)} }, ${JSON.stringify(daemonHome)});`,
          ], { cwd: dir, env: cleanEnv, encoding: "utf8", timeout: 15_000 });
          check("N8 conflict setup produced SIGKILL intent", killed.signal === "SIGKILL");
          writeFileSync(unitPath, `${modernSource}# outside edit\n`, { mode: 0o600 });
          let caught: unknown;
          try {
            await repairMissingInstalledProgram({ state: daemonHome, socket: join(daemonHome, "d.sock"), lock: join(daemonHome, "daemon.lock") }, daemonHome);
          } catch (error) { caught = error; }
          check("N8 conflicting policy intent refuses with policy-specific sentence and remedy",
            caught instanceof CommandFailure && caught.code === "CONFLICT"
            && caught.message.startsWith("could not finish the interrupted daemon unit OOMPolicy update:")
            && !caught.message.includes("program is missing")
            && Boolean(caught.remedy?.includes("service-policy-repair.json")),
            caught);
          rmSync(servicePolicyRepairFile(daemonHome), { force: true });
        }
        // 7. Failed daemon-reload emits one concise warning line, keeps upgraded unit+receipt, and retries daemon-reload on a later run ONLY when loaded OOMPolicy is not continue and no drop-in directory exists on disk.
        writeLegacy();
        writeFileSync(configFile, JSON.stringify({ ...context, failDaemonReload: true, oomPolicy: "stop" }), { mode: 0o600 });
        const reportedLines: string[] = [];
        before = readFileSync(context.calls, "utf8").length;
        const reloadFailed = reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => reportedLines.push(line));
        check("N8 failed daemon-reload reports one concise line while preserving upgraded unit and receipt",
          reloadFailed === false && reportedLines.length === 1 && !reportedLines[0]!.includes("\n")
          && reportedLines[0]!.includes(unit) && reportedLines[0]!.includes("daemon-reload failed")
          && readFileSync(unitPath, "utf8") === modernSource
          && (JSON.parse(readFileSync(receiptPath, "utf8")) as UnitReceipt).unitSha256 === sha(modernSource)
          && operationsSince(before).includes("daemon-reload"),
          reportedLines);
        // 7a. Upgraded unit + NeedDaemonReload=yes when loaded OOMPolicy is already continue -> no reload, one skip line.
        writeFileSync(configFile, JSON.stringify({ ...context, needDaemonReload: "yes", oomPolicy: "continue" }), { mode: 0o600 });
        before = readFileSync(context.calls, "utf8").length;
        const loadedContinueLines: string[] = [];
        const skippedAlreadyContinue = reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => loadedContinueLines.push(line));
        check("N8 upgraded unit whose loaded OOMPolicy is already continue does not reload pending changes",
          skippedAlreadyContinue === false && !operationsSince(before).includes("daemon-reload")
          && loadedContinueLines.length === 1 && loadedContinueLines[0]!.includes("needs a reload") && loadedContinueLines[0]!.includes("Cotal did not reload it"),
          loadedContinueLines);
        // 7b. Upgraded unit + unloaded drop-in directory (`${unit}.d`, `cotal-.service.d`, `service.d`) in XDG_CONFIG_HOME or XDG_DATA_HOME user unit path -> no reload, one skip line.
        for (const [dropInParent, dropInFolder] of [
          [join(context.config, "systemd", "user"), `${unit}.d`],
          [join(dir, "data", "systemd", "user"), `${unit}.d`],
          [join(context.config, "systemd", "user"), "cotal-.service.d"],
          [join(context.config, "systemd", "user"), "service.d"],
        ] as const) {
          const dropInDir = join(dropInParent, dropInFolder);
          mkdirSync(dropInDir, { recursive: true, mode: 0o700 });
          writeFileSync(join(dropInDir, "operator.conf"), "[Service]\nEnvironment=X=1\n", { mode: 0o600 });
          writeFileSync(configFile, JSON.stringify({ ...context, needDaemonReload: "yes", oomPolicy: "stop" }), { mode: 0o600 });
          before = readFileSync(context.calls, "utf8").length;
          const dropInSkipLines: string[] = [];
          const skippedDropIn = reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => dropInSkipLines.push(line));
          check(`N8 unloaded ${dropInFolder} in ${dropInParent} blocks reload retry with one skip line`,
            skippedDropIn === false && !operationsSince(before).includes("daemon-reload")
            && dropInSkipLines.length === 1 && dropInSkipLines[0]!.includes("needs a reload") && dropInSkipLines[0]!.includes("(drop-ins are present)") && dropInSkipLines[0]!.includes("Cotal did not reload it"),
            dropInSkipLines);
          rmSync(dropInDir, { recursive: true, force: true });
        }
        // 7b2. Retry when another loaded user unit has NeedDaemonReload=yes -> no reload, one skip line.
        writeFileSync(configFile, JSON.stringify({ ...context, needDaemonReload: "yes", oomPolicy: "stop", otherUnitNeedDaemonReload: "yes" }), { mode: 0o600 });
        before = readFileSync(context.calls, "utf8").length;
        const otherRetryLines: string[] = [];
        const skippedOtherRetry = reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => otherRetryLines.push(line));
        check("N8 another loaded user unit pending reload blocks reload retry with one skip line",
          skippedOtherRetry === false && !operationsSince(before).includes("daemon-reload")
          && otherRetryLines.length === 1 && otherRetryLines[0]!.includes("needs a reload") && otherRetryLines[0]!.includes("(another user unit has a pending reload)") && otherRetryLines[0]!.includes("Cotal did not reload it"),
          otherRetryLines);
        // 7c. Failed first reload with nothing else pending (loaded OOMPolicy=stop, no .conf drop-in on disk, digest matches receipt) -> next update reloads.
        writeFileSync(configFile, JSON.stringify({ ...context, needDaemonReload: "yes", oomPolicy: "stop" }), { mode: 0o600 });
        before = readFileSync(context.calls, "utf8").length;
        const retriedLines: string[] = [];
        const reloadRetried = reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => retriedLines.push(line));
        check("N8 subsequent update retries daemon-reload when loaded OOMPolicy is stop and nothing else is pending",
          reloadRetried === true && retriedLines.length === 0 && operationsSince(before).includes("daemon-reload"));
        writeFileSync(configFile, JSON.stringify(context), { mode: 0o600 });
        // 8. Empty `${unit}.d` folder on disk does NOT block initial OOMPolicy upgrade and does NOT cause steady-state updates to print "needs a reload".
        const emptyDropInDir = `${unitPath}.d`;
        mkdirSync(emptyDropInDir, { recursive: true, mode: 0o700 });
        writeLegacy();
        before = readFileSync(context.calls, "utf8").length;
        const upgradeWithEmptyDirLines: string[] = [];
        check("N8 unmodified stock unit upgrades OOMPolicy=continue in place even with an empty .d directory on disk",
          reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => upgradeWithEmptyDirLines.push(line)) === true
          && upgradeWithEmptyDirLines.length === 0
          && readFileSync(unitPath, "utf8") === modernSource
          && (JSON.parse(readFileSync(receiptPath, "utf8")) as UnitReceipt).unitSha256 === sha(modernSource)
          && operationsSince(before).includes("daemon-reload")
          && !operationsSince(before).some(op => op === "stop" || op === "start"), upgradeWithEmptyDirLines);
        // 9. Idempotent second run (even with empty .d directory still on disk and oomPolicy=continue) does not rewrite, reload, restart, or print "needs a reload".
        writeFileSync(configFile, JSON.stringify({ ...context, oomPolicy: "continue" }), { mode: 0o600 });
        before = readFileSync(context.calls, "utf8").length;
        const steadyEmptyDirLines: string[] = [];
        check("N8 upgraded unit with empty .d directory stays silent and needs no second rewrite or reload",
          reconcileInstalledSystemdOomPolicy({ state: daemonHome }, daemonHome, line => steadyEmptyDirLines.push(line)) === false
          && steadyEmptyDirLines.length === 0
          && !operationsSince(before).some(op => op === "daemon-reload" || op === "stop" || op === "start"), steadyEmptyDirLines);
        rmSync(emptyDropInDir, { recursive: true, force: true });
      } finally {
        process.argv[1] = savedEntry!;
        process.execArgv = savedExecArgv;
        for (const [key, value] of Object.entries(savedEnv)) {
          if (value === undefined) delete process.env[key]; else process.env[key] = value;
        }
      }
    }
  } else console.log(`  ○ UNTESTED N8: Linux unit-directory preflight; this is ${process.platform}`);

  console.log("N10 default install refuses a shell home the service cannot resolve");
  windowsHomeTextCells();
  if (process.platform === "darwin") macosHomeCells(join(root, "home-mismatch"));
  else if (process.platform === "linux" || process.platform === "win32") {
    const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
    const base = join(root, "home-mismatch");
    mkdirSync(base, { recursive: true, mode: 0o700 });
    const shellHome = join(base, "shell-home");
    const fixtureHome = join(base, "account-home");
    const profile = join(base, "profile");
    const serviceHome = join(fixtureHome, ".cotal");
    const explicitHome = join(base, "explicit");
    // Windows refuses an existing home that still grants Authenticated Users. mode 0700 does not
    // remove that inherited ACE, so the directory is hardened the way a real home is.
    mkSecretDir(explicitHome);
    const inside = (dir: string): string => {
      const rootPath = realpathSync(base);
      const target = realpathSync(dir);
      if (target !== rootPath && !target.startsWith(`${rootPath}${process.platform === "win32" ? "\\" : "/"}`)) throw new Error(`N10 cleanup left its scratch folder: ${target}`);
      return target;
    };
    const receipts = (): string[] => {
      const roots = [base, serviceHome];
      return roots.flatMap((dir) => existsSync(dir) ? readdirSync(dir, { recursive: true }).map((name) => join(dir, String(name))) : [])
        .filter((name) => name.endsWith("service-unit.json") || name.endsWith("service-task.xml") || name.endsWith(".service") || name.endsWith(".plist"));
    };
    const shared = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH", "LOCALAPPDATA", "APPDATA", "USERPROFILE"].includes(key)));
    const fixtureConfig = join(base, "config");
    const fixtureCalls = join(base, "calls.jsonl");
    const fixtureNative = join(base, "native");
    for (const dir of [fixtureHome, fixtureConfig, fixtureNative]) mkdirSync(dir, { mode: 0o700 });
    const fixtureContext = join(base, "context.json");
    writeFileSync(fixtureContext, JSON.stringify({ home: fixtureHome, config: fixtureConfig, calls: fixtureCalls, units: ["cotal-daemon.service", `cotal-daemon-${sha(explicitHome).slice(0, 16)}.service`] }), { mode: 0o600 });
    writeFileSync(join(base, "equal-context.json"), JSON.stringify({ home: fixtureHome, config: fixtureConfig, calls: fixtureCalls, cotalHome: join(fixtureHome, ".cotal"), units: ["cotal-daemon.service"] }), { mode: 0o600 });
    const tool = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
    for (const name of ["systemctl", "loginctl"]) writeFileSync(join(fixtureNative, name), `#!${process.execPath}\n${tool}`, { mode: 0o700 });
    if (process.platform === "win32") {
      windowsHomeDecisions(base, shellHome);
      windowsBusyAccountRead(shellHome);
      windowsRedirectedCli(cli, base, shellHome);
      windowsPrintedRemedyCli(cli, base, shellHome);
    } else {
    Object.assign(shared, { HOME: fixtureHome, USER: "smoke", LOGNAME: "smoke", USERPROFILE: fixtureHome, APPDATA: join(profile, "AppData", "Roaming"), XDG_CONFIG_HOME: fixtureConfig, XDG_RUNTIME_DIR: base, PATH: `${fixtureNative}:/usr/bin:/bin`, DAEMON_UNIT_FIXTURE: fixtureContext, ...smokeTelemetryOff, NO_COLOR: "1" });
    const invoke = (name: string, args: string[], env: NodeJS.ProcessEnv): { status: number | null; output: string; doc?: { outcome?: string; error?: { code?: string; message?: string; remedy?: string }; result?: { state?: string } } } => {
      const before = receipts();
      const child = spawnSync(process.execPath, [cli, "daemon", "install", ...args], { cwd: base, env, encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 });
      if (child.error || child.signal) throw new Error(`N10 ${name} did not exit normally: ${child.error ?? child.signal}`);
      const output = `${child.stdout ?? ""}${child.stderr ?? ""}`;
      const json = args.includes("--json");
      let doc: { outcome?: string; error?: { code?: string; message?: string; remedy?: string }; result?: { state?: string } } | undefined;
      if (json) {
        try { doc = JSON.parse(child.stdout || "") as typeof doc; }
        catch { throw new Error(`N10 ${name} returned output that is not JSON (status ${child.status}): ${output.trim() || "empty"}`); }
      }
      check(`N10 ${name} registers nothing`, receipts().length === before.length, receipts().filter((path) => !before.includes(path)));
      return { status: child.status, output, ...(doc ? { doc } : {}) };
    };
    try {
      for (const cell of [
        { name: "no override", args: ["--dry-run", "--json"], env: shared },
        { name: "equal home", args: ["--dry-run", "--json"], env: { ...shared, COTAL_HOME: join(fixtureHome, ".cotal"), DAEMON_UNIT_FIXTURE: join(base, "equal-context.json") } },
        { name: "explicit home", args: ["--daemon-home", explicitHome, "--dry-run", "--json"], env: { ...shared, COTAL_HOME: shellHome } },
      ]) {
        const allowed = invoke(cell.name, cell.args, cell.env);
        const registered = allowed.status === 0 && allowed.doc?.outcome === "ok" && allowed.doc.result?.state === "would-install";
        check(`N10 ${cell.name} reaches registration`, registered, allowed);
      }
      const cases: Array<{ name: string; args: string[]; env: NodeJS.ProcessEnv; json: boolean; shell: string; remedy: string }> = [
        { name: "mismatched home", args: ["--json"], env: { ...shared, COTAL_HOME: shellHome }, json: true, shell: shellHome, remedy: "unset COTAL_HOME" },
        { name: "mismatched preview", args: ["--dry-run", "--plain"], env: { ...shared, COTAL_HOME: shellHome }, json: false, shell: shellHome, remedy: "unset COTAL_HOME" },
      ];
      for (const cell of cases) {
        const refused = invoke(cell.name, cell.args, cell.env);
        const expected = cell.json
          ? refused.doc?.outcome === "refused" && refused.doc.error?.code === "CONFLICT" && refused.doc.error.message?.includes(cell.shell) === true && refused.doc.error.message.includes(serviceHome) && refused.doc.error.message.endsWith("Nothing was registered.") && refused.doc.error.remedy === cell.remedy
          : refused.output.includes("CONFLICT") && refused.output.includes(cell.shell) && refused.output.includes(serviceHome) && refused.output.includes("Nothing was registered.") && refused.output.includes(cell.remedy);
        check(`N10 ${cell.name} refuses before registration`, refused.status === 2 && expected, { status: refused.status, output: refused.output });
      }
      const otherHome = join(base, "other-home"), linkedHome = join(base, "linked-home"), managerHome = join(base, "manager-home");
      mkdirSync(otherHome, { mode: 0o700 });
      symlinkSync(fixtureHome, linkedHome);
      writeFileSync(join(base, "manager-context.json"), JSON.stringify({ home: fixtureHome, config: fixtureConfig, calls: fixtureCalls, cotalHome: managerHome, units: ["cotal-daemon.service"] }), { mode: 0o600 });
      const other = { ...shared, HOME: otherHome }, back = `export HOME=${fixtureHome}`;
      for (const cell of [
        { name: "changed HOME", args: ["--json"], env: other, shell: join(otherHome, ".cotal"), service: serviceHome, remedy: back },
        { name: "changed HOME preview", args: ["--dry-run", "--json"], env: other, shell: join(otherHome, ".cotal"), service: serviceHome, remedy: back },
        { name: "changed HOME and COTAL_HOME", args: ["--json"], env: { ...other, COTAL_HOME: shellHome }, shell: shellHome, service: serviceHome, remedy: `unset COTAL_HOME; ${back}` },
        { name: "COTAL_HOME of the user manager alone", args: ["--json"], env: { ...shared, DAEMON_UNIT_FIXTURE: join(base, "manager-context.json") }, shell: serviceHome, service: managerHome, remedy: `export COTAL_HOME=${managerHome}` },
      ]) {
        const { status, doc, output } = invoke(cell.name, cell.args, cell.env);
        check(`N10 ${cell.name} refuses before registration`, status === 2 && doc?.outcome === "refused" && doc.error?.code === "CONFLICT" && doc.error.message?.includes(`to ${cell.shell},`) === true
          && doc.error.message.includes(`to ${cell.service}. Nothing was registered.`) && doc.error.remedy === cell.remedy, { status, output });
      }
      const setup = spawnSync(process.execPath, [cli, "daemon", "setup", "--no-browser", "--json"], { cwd: base, env: other, encoding: "utf8", timeout: 30_000 });
      check("N10 changed HOME refuses setup before it signs anybody in", setup.status === 2 && setup.stdout.includes(back), { status: setup.status, output: `${setup.stdout}${setup.stderr}` });
      check("N10 changed HOME leaves nothing in either home", !existsSync(join(otherHome, ".cotal")) && !existsSync(join(serviceHome, "daemon", "service-unit.json")), readdirSync(otherHome));
      const earlier = join(otherHome, ".cotal", "daemon", "service-unit.json");
      mkdirSync(dirname(earlier), { recursive: true, mode: 0o700 });
      const removeFirst = (said: ReturnType<typeof invoke>): boolean => said.status === 2 && said.doc?.error?.remedy === `cotal daemon stop && cotal daemon uninstall; ${back}`
        && said.doc.error.message?.endsWith("Nothing was registered. An earlier service was set up from this shell, and it can be removed only from here. Remove it first.") === true;
      const without = invoke("changed HOME with a daemon folder and no record", ["--json"], other);
      check("N10 a daemon folder without a record of a service names the shell's line alone", without.status === 2 && without.doc?.error?.remedy === back, without);
      writeFileSync(earlier, "{}", { mode: 0o600 });
      const again = invoke("changed HOME with an earlier service", ["--json"], other);
      check("N10 changed HOME with a service set up from it says how to remove that one first", removeFirst(again) && readFileSync(earlier, "utf8") === "{}", again);
      chmodSync(dirname(earlier), 0);
      const closed = spawnSync(process.execPath, [cli, "daemon", "install", "--json"], { cwd: base, env: other, encoding: "utf8", timeout: 30_000 });
      chmodSync(dirname(earlier), 0o700);
      check("N10 a record that can't be looked at counts as there", process.getuid?.() === 0 || closed.status === 2 && closed.stdout.includes(`cotal daemon stop && cotal daemon uninstall; ${back}`), { status: closed.status, output: `${closed.stdout}${closed.stderr}` });
      rmSync(join(otherHome, ".cotal"), { recursive: true });
      const linked = invoke("another spelling of the account's home", ["--dry-run", "--json"], { ...shared, HOME: linkedHome });
      check("N10 another spelling of the account's home reaches registration", linked.status === 0 && linked.doc?.result?.state === "would-install", linked);
    } finally {
      if (existsSync(serviceHome)) rmSync(join(inside(serviceHome), "daemon"), { recursive: true, force: true });
    }
    }
  } else console.log(`  ○ UNTESTED N10: service home check; this is ${process.platform}`);
} finally {
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (process.argv.includes("--keep-fixture")) console.log(`Retained native daemon fixture: ${root}`);
  else rmSync(root, { recursive: true, force: true });
}

/** Statements of one PowerShell line. A single quote toggles, and `''` inside quotes is one quote. */
function powershellStatements(line: string): string[] {
  const out: string[] = [];
  let current = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "'") {
      current += ch;
      if (quoted && line[i + 1] === "'") { current += "'"; i++; continue; }
      quoted = !quoted;
      continue;
    }
    if (ch === ";" && !quoted) {
      if (current.trim()) out.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim()) out.push(current.trim());
  return out;
}

/** Assignments and removals taken from the printed line. The result is undefined when the line
 *  does not parse, including a line that names a flag. */
function applyPrintedPowershell(shell: NodeJS.ProcessEnv, line: string): NodeJS.ProcessEnv | undefined {
  const match = /^Run (`+)(.+)\1 in PowerShell, then run the same command again\.$/.exec(line);
  const command = match?.[2]?.trim();
  if (!command) return undefined;
  const statements = powershellStatements(command);
  if (statements.length === 0) return undefined;
  const next: NodeJS.ProcessEnv = { ...shell };
  for (const statement of statements) {
    const assign = /^\$env:(LOCALAPPDATA|COTAL_HOME) = '((?:[^']|'')*)'$/.exec(statement);
    if (assign) {
      next[assign[1]!] = assign[2]!.replaceAll("''", "'");
      continue;
    }
    const removed = /^Remove-Item Env:(LOCALAPPDATA|COTAL_HOME)$/.exec(statement);
    if (removed) {
      delete next[removed[1]!];
      continue;
    }
    return undefined;
  }
  return next;
}

/** The home decision for one shell, restored afterwards. The stand-in supplies the account. */
function decideHome(shell: NodeJS.ProcessEnv, account: WindowsAccountValues | undefined, ofTheApp = false): CommandFailure | undefined {
  const keys = ["COTAL_HOME", "LOCALAPPDATA"] as const;
  const saved = keys.map((key) => [key, process.env[key]] as const);
  try {
    for (const key of keys) {
      const value = shell[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    return serviceHomeMismatch(process.env, () => account, ofTheApp);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

/** The printed line, applied as parsed, leaves this shell with no home refusal. */
function remedyAccepted(shell: NodeJS.ProcessEnv, account: WindowsAccountValues | undefined, failure: CommandFailure | undefined): boolean {
  if (!failure?.remedy) return false;
  const next = applyPrintedPowershell(shell, failure.remedy);
  return next !== undefined && decideHome(next, account) === undefined;
}

function absentWindowsHomeValues(): { COTAL_HOME: string | null; hasLocalAppData: boolean } {
  return { COTAL_HOME: null, hasLocalAppData: false };
}

function windowsHomeJson(profile: string | null, machine = absentWindowsHomeValues(), user = absentWindowsHomeValues()): string {
  return JSON.stringify({ profile, systemDrive: "D:", machine, user });
}

/** macOS: the account's own home comes from its account record, so this needs no stand-in. launchd is only asked for `COTAL_HOME`. */
function macosHomeCells(base: string): void {
  const own = userInfo().homedir, other = join(base, "other-home"), linked = join(base, "linked-home"), before = process.env.HOME, cotalHome = process.env.COTAL_HOME;
  mkdirSync(other, { recursive: true, mode: 0o700 });
  symlinkSync(own, linked);
  const decide = (home: string): CommandFailure | undefined => { process.env.HOME = home; return serviceHomeMismatch(); };
  try {
    delete process.env.COTAL_HOME;
    const refused = decide(other);
    check("N10 a changed HOME refuses and names both homes", refused?.code === "CONFLICT" && refused.message.includes(`to ${join(other, ".cotal")},`) && refused.message.includes(`to ${join(own, ".cotal")}. Nothing was registered.`)
      && refused.remedy === `export HOME=${own}`, refused);
    const earlier = join(other, ".cotal", "daemon", "service-unit.json");
    mkdirSync(dirname(earlier), { recursive: true, mode: 0o700 });
    writeFileSync(earlier, "{}", { mode: 0o600 });
    check("N10 a changed HOME with a service set up from it says how to remove that one first", decide(other)?.remedy === `cotal daemon stop && cotal daemon uninstall; export HOME=${own}`, decide(other));
    rmSync(join(other, ".cotal"), { recursive: true });
    check("N10 the account's own home is allowed, also by another spelling", decide(own) === undefined && decide(linked) === undefined);
    const chosen = join(base, "chosen-home");
    process.env.COTAL_HOME = chosen;
    const alone = decide(own), both = decide(other);
    check("N10 a COTAL_HOME of this shell refuses, names both homes and takes it off", alone?.code === "CONFLICT" && alone.message.includes(`to ${chosen},`) && alone.message.includes(`to ${join(own, ".cotal")}. Nothing was registered.`)
      && alone.remedy === "unset COTAL_HOME" && both?.remedy === `unset COTAL_HOME; export HOME=${own}`, { alone, both });
    process.env.COTAL_HOME = join(own, ".cotal");
    check("N10 a COTAL_HOME that names the service's own folder is allowed", decide(own) === undefined);
    delete process.env.COTAL_HOME;
    const { COTAL_HOME: _none, ...env } = process.env;
    const child = spawnSync(process.execPath, [fileURLToPath(new URL("../dist/cotal.js", import.meta.url)), "daemon", "install", "--json"], { cwd: base, env: { ...env, HOME: other, ...smokeTelemetryOff }, encoding: "utf8", timeout: 30_000 });
    const shell = spawnSync(process.execPath, [fileURLToPath(new URL("../dist/cotal.js", import.meta.url)), "daemon", "install", "--json"], { cwd: base, env: { ...env, HOME: own, COTAL_HOME: chosen, ...smokeTelemetryOff }, encoding: "utf8", timeout: 30_000 });
    check("N10 the command refuses a COTAL_HOME of this shell and doesn't make that folder", shell.status === 2 && shell.stdout.includes("unset COTAL_HOME") && !existsSync(chosen), { status: shell.status, output: `${shell.stdout}${shell.stderr}` });
    check("N10 the command refuses a changed HOME and leaves nothing in it", child.status === 2 && child.stdout.includes(`export HOME=${own}`) && !existsSync(join(other, ".cotal")) && !existsSync(join(other, "Library")), { status: child.status, output: `${child.stdout}${child.stderr}` });
  } finally {
    if (before === undefined) delete process.env.HOME; else process.env.HOME = before;
    if (cotalHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = cotalHome;
  }
}

/** Registry output decoding and PowerShell quoting, independent of the host OS. */
function windowsHomeTextCells(): void {
  const asked: string[] = [], macos = (answer: { status: number | null; stdout: string } | undefined, account = () => ({ homedir: "/Users/ana" })) =>
    macosServiceEnvironment({}, account, (file, args) => { asked.push([file, ...args].join(" ")); return answer && { ...answer, detail: "" }; });
  check("N10 a macOS account that can't be looked up is unknown and breaks nothing", macos({ status: 0, stdout: "" }, () => { throw new Error("no such account"); }) === undefined);
  const none = macos({ status: 0, stdout: "" }), forAll = macos({ status: 0, stdout: "/Users/ana/my cotal\n" });
  check("N10 the macOS service has the account's home and the COTAL_HOME that launchd gives every program", none?.get("HOME") === "/Users/ana" && !none.has("COTAL_HOME") && forAll?.get("COTAL_HOME") === "/Users/ana/my cotal"
    && asked.length === 2 && asked.every(line => line === "/bin/launchctl getenv COTAL_HOME"), { asked });
  check("N10 a launchd that doesn't answer leaves the macOS service unknown", macos(undefined) === undefined && macos({ status: 1, stdout: "" }) === undefined);
  const profile = "D:\\Users\\José";
  const json = windowsHomeJson(profile);
  check("N10 UTF-8 registry output preserves a non-ASCII profile", parseWindowsHome(Buffer.from(json, "utf8").toString("utf8"))?.profile === profile);
  // CP850 encodes é as 0x82, which cannot be decoded as a standalone UTF-8 byte.
  const oem = Buffer.concat([Buffer.from(json.slice(0, json.indexOf("é"))), Buffer.from([0x82]), Buffer.from(json.slice(json.indexOf("é") + 1))]);
  check("N10 a lossy registry decode never yields a path", parseWindowsHome(oem.toString("utf8")) === undefined);
  check("N10 an incomplete registry read is unknown", parseWindowsHome('{"profile":"C:\\\\Users\\\\account"}') === undefined);
  check("N10 a missing profile is unknown", parseWindowsHome(windowsHomeJson(null)) === undefined);
  check("N10 registry read expands a system drive profile", parseWindowsHome(windowsHomeJson("%SystemDrive%\\Users\\account"))?.profile === "D:\\Users\\account");
  check("N10 registry read leaves another profile variable unknown", parseWindowsHome(windowsHomeJson("%USERPROFILE%\\account")) === undefined);
  const quoted = "Run `$env:LOCALAPPDATA = 'C:\\Users\\O''Brien\\AppData\\Local'; Remove-Item Env:COTAL_HOME` in PowerShell, then run the same command again.";
  const parsed = applyPrintedPowershell({ COTAL_HOME: "shell", LOCALAPPDATA: "redirected" }, quoted);
  check("N10 powershell line keeps a quoted account path", parsed?.LOCALAPPDATA === "C:\\Users\\O'Brien\\AppData\\Local" && parsed.COTAL_HOME === undefined);
}

/** Windows home shapes the stand-in account can produce. The profile folder is not created, so a
 *  case-only difference uses the comparison that runs before the directory exists. */
function windowsHomeDecisions(base: string, shellHome: string): void {
  const profile = join(base, "AbsentProfile");
  const profileLocal = join(profile, "AppData", "Local");
  const serviceHome = join(profileLocal, "Cotal");
  const account: WindowsAccountValues = { profile };
  const refused = (failure: CommandFailure | undefined, shell: string): boolean => failure !== undefined && failure.code === "CONFLICT"
    && failure.message.includes(shell) && failure.message.includes(serviceHome) && failure.message.endsWith("Nothing was registered.");
  check("N10 no override is allowed", decideHome({ LOCALAPPDATA: profileLocal }, account) === undefined);
  check("N10 equal home is allowed", decideHome({ COTAL_HOME: serviceHome, LOCALAPPDATA: profileLocal }, account) === undefined);
  check("N10 unknown profile adds no refusal", decideHome({ COTAL_HOME: shellHome, LOCALAPPDATA: profileLocal }, parseWindowsHome(windowsHomeJson(null))) === undefined);
  check("N10 expandable account home is allowed", decideHome({ COTAL_HOME: shellHome, LOCALAPPDATA: profileLocal }, { profile, cotalHome: "%USERPROFILE%\\.cotal" }) === undefined);
  const folded = profileLocal.toLowerCase();
  check("N10 case-only local app data is allowed", folded !== profileLocal && !existsSync(profile) && decideHome({ LOCALAPPDATA: folded }, account) === undefined);
  const mismatchedShell = { COTAL_HOME: shellHome, LOCALAPPDATA: profileLocal };
  const mismatched = decideHome(mismatchedShell, account);
  check("N10 mismatched home refuses before registration", refused(mismatched, shellHome) && mismatched?.remedy === "Run `Remove-Item Env:COTAL_HOME` in PowerShell, then run the same command again." && remedyAccepted(mismatchedShell, account, mismatched));
  const localShell = { LOCALAPPDATA: base };
  const localOnly = decideHome(localShell, account);
  const localNext = applyPrintedPowershell(localShell, localOnly?.remedy ?? "");
  check("N10 local app data only refuses before registration", refused(localOnly, join(base, "Cotal")) && localNext?.LOCALAPPDATA === profileLocal && localNext.COTAL_HOME === undefined && localOnly?.remedy?.includes("Remove-Item") !== true);
  check("N10 local app data remedy is allowed", remedyAccepted(localShell, account, localOnly));
  const bothShell = { COTAL_HOME: shellHome, LOCALAPPDATA: base };
  const both = decideHome(bothShell, account);
  const bothNext = applyPrintedPowershell(bothShell, both?.remedy ?? "");
  check("N10 both redirected refuses before registration", refused(both, shellHome) && bothNext?.LOCALAPPDATA === profileLocal && bothNext.COTAL_HOME === undefined && both?.remedy?.includes("Remove-Item Env:COTAL_HOME") === true && both.remedy.includes("--daemon-home") !== true);
  check("N10 clearing only the shell home still refuses", refused(decideHome({ LOCALAPPDATA: base }, account), join(base, "Cotal")));
  check("N10 both redirected remedy is allowed", remedyAccepted(bothShell, account, both));
  windowsRegistryLayers(base, profile, bothShell);
  windowsLocalAppDataAlias(base, shellHome);
}

function windowsRegistryLayers(base: string, profile: string, redirected: NodeJS.ProcessEnv): void {
  const machine = { ...absentWindowsHomeValues(), COTAL_HOME: join(base, "machine-home") };
  const user = { ...absentWindowsHomeValues(), COTAL_HOME: join(base, "user-home") };
  const machineShell = { COTAL_HOME: machine.COTAL_HOME };
  const userShell = { COTAL_HOME: user.COTAL_HOME };
  const machineAccount = parseWindowsHome(windowsHomeJson(profile, machine));
  check("N10 matching machine home is allowed", machineAccount?.cotalHome === machine.COTAL_HOME && decideHome(machineShell, machineAccount) === undefined);
  const machineRefusal = decideHome(redirected, machineAccount);
  check("N10 mismatched machine home prints a working assignment", machineRefusal?.code === "CONFLICT" && machineRefusal.message.includes(machine.COTAL_HOME)
    && applyPrintedPowershell(redirected, machineRefusal.remedy ?? "")?.COTAL_HOME === machine.COTAL_HOME && remedyAccepted(redirected, machineAccount, machineRefusal));
  const machineLocal = parseWindowsHome(windowsHomeJson(profile, { ...absentWindowsHomeValues(), hasLocalAppData: true }));
  check("N10 registry machine local app data is unknown and adds no refusal", machineLocal === undefined
    && decideHome(redirected, machineLocal) === undefined);
  const userLocal = parseWindowsHome(windowsHomeJson(profile, absentWindowsHomeValues(), { ...absentWindowsHomeValues(), hasLocalAppData: true }));
  check("N10 registry user local app data is unknown for a plain shell", userLocal === undefined
    && decideHome({ LOCALAPPDATA: join(profile, "AppData", "Local") }, userLocal) === undefined);
  const mixed = parseWindowsHome(windowsHomeJson(profile, machine, { ...user, hasLocalAppData: true }));
  check("N10 registry local app data stays unknown even with both home overrides", mixed === undefined && decideHome(redirected, mixed) === undefined);
  const userAccount = parseWindowsHome(windowsHomeJson(profile, machine, user));
  check("N10 user home overrides the machine home", userAccount?.cotalHome === user.COTAL_HOME
    && decideHome(userShell, userAccount) === undefined && decideHome(machineShell, userAccount)?.message.includes(user.COTAL_HOME) === true);
  const local = join(profile, "AppData", "Local"), terminal = { ...userShell, LOCALAPPDATA: local }, fromTheApp = decideHome(terminal, userAccount, true);
  check("N10 the app's service never gets the account's home, so its command refuses there", decideHome(terminal, userAccount) === undefined
    && fromTheApp?.code === "CONFLICT" && fromTheApp.message.includes(user.COTAL_HOME) && fromTheApp.message.includes(join(local, "Cotal")));
  check("N10 the step it prints is the shell's own", fromTheApp?.remedy === "Run `Remove-Item Env:COTAL_HOME` in PowerShell, then run the same command again."
    && decideHome({ LOCALAPPDATA: local }, userAccount, true) === undefined);
}

/** Both parents exist, but neither spelling has a Cotal child to resolve. */
function windowsLocalAppDataAlias(base: string, shellHome: string): void {
  const profile = join(base, "JunctionProfile");
  const local = join(profile, "AppData", "Local");
  const alias = join(base, "LocalAlias");
  mkdirSync(local, { recursive: true });
  symlinkSync(local, alias, "junction");
  const shell = { LOCALAPPDATA: alias };
  check("N10 two spellings of local app data agree before the Cotal directory exists", !existsSync(join(alias, "Cotal"))
    && realpathSync.native(alias) === realpathSync.native(local) && decideHome(shell, { profile }) === undefined);
  const redirected = { ...shell, COTAL_HOME: shellHome };
  const refusal = decideHome(redirected, { profile });
  check("N10 equivalent local app data only needs the explicit shell override removed", refusal?.code === "CONFLICT"
    && refusal.remedy === "Run `Remove-Item Env:COTAL_HOME` in PowerShell, then run the same command again."
    && remedyAccepted(redirected, { profile }, refusal));
}

/** The real account read while every processor runs one busy loop, which is past the two seconds the read
 *  was first given. The read must answer, and its answer must refuse the redirected home. An empty read and a
 *  read that does not refuse are separate failures. An unavailable read adds no refusal. Two loops per
 *  processor is more than the read's 15 seconds cover on a hosted four-processor Windows runner: it took
 *  16.0 to 16.7 seconds there on three runs and the read came back empty. */
function windowsBusyAccountRead(shellHome: string): void {
  const spinners = Array.from({ length: availableParallelism() }, () =>
    spawn(process.execPath, ["-e", "for (;;) {}"], { stdio: "ignore", windowsHide: true }));
  let account: WindowsAccountValues | undefined;
  let elapsed = 0;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    const started = Date.now();
    account = readWindowsAccount({ ...process.env, COTAL_HOME: shellHome });
    elapsed = Date.now() - started;
  } finally {
    for (const spinner of spinners) spinner.kill();
  }
  check("N10 a busy computer still reads the account", account !== undefined, { elapsed, spinners: spinners.length });
  const decision = account === undefined ? undefined : decideHome({ COTAL_HOME: shellHome, LOCALAPPDATA: process.env.LOCALAPPDATA }, account);
  check("N10 the busy account read refuses the redirected home", account !== undefined && decision?.code === "CONFLICT"
    && decision.message.includes(shellHome) && decision.message.endsWith("Nothing was registered."), { account, decision: decision?.message });
  check("N10 an unavailable account read adds no refusal", decideHome({ COTAL_HOME: shellHome, LOCALAPPDATA: process.env.LOCALAPPDATA }, undefined) === undefined);
}

/** Ask the built CLI about a redirected home without registering a task even if the read fails.
 *  The account is read once on its own, so an empty read and a read that does not refuse are named apart. */
function windowsRedirectedCli(cli: string, base: string, shellHome: string): void {
  const account = readWindowsAccount({ ...process.env, COTAL_HOME: shellHome });
  if (!account) {
    check("N10 redirected shell home refuses before registration", false, "the account read gave no answer, so the check made no decision and the CLI was not started");
    return;
  }
  const decision = decideHome({ COTAL_HOME: shellHome, LOCALAPPDATA: process.env.LOCALAPPDATA }, account);
  if (!decision) {
    check("N10 redirected shell home refuses before registration", false, { reason: "the account was read and the check did not refuse, so the CLI was not started", account });
    return;
  }
  const marked = (dir: string): string[] => existsSync(dir)
    ? readdirSync(dir, { recursive: true }).map((name) => join(dir, String(name))).filter((name) => name.endsWith("service-task.xml") || name.endsWith("service-unit.json"))
    : [];
  const before = marked(base);
  const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "NODE_OPTIONS" && key !== "NODE_PATH")), COTAL_HOME: shellHome, ...smokeTelemetryOff, NO_COLOR: "1" };
  const child = spawnSync(process.execPath, [cli, "daemon", "install", "--dry-run", "--json"], { cwd: base, env, encoding: "utf8", timeout: 30_000, maxBuffer: 256 * 1024 });
  const output = `${child.stdout ?? ""}${child.stderr ?? ""}`;
  let doc: { outcome?: string; error?: { code?: string; message?: string; remedy?: string } } | undefined;
  try { doc = JSON.parse(child.stdout || "") as typeof doc; } catch { /* The assertion reports the output. */ }
  check("N10 redirected shell home refuses before registration", child.status === 2 && !child.error && !child.signal && marked(base).length === before.length
    && doc?.outcome === "refused" && doc.error?.code === "CONFLICT" && doc.error?.message?.includes(shellHome) === true
    && doc.error?.message?.endsWith("Nothing was registered.") === true && doc.error?.remedy === decision.remedy, { status: child.status, output, remedy: decision.remedy });
}

function namesUnder(dir: string): string[] | undefined {
  if (!existsSync(dir)) return undefined;
  return readdirSync(dir, { recursive: true }).map((name) => String(name)).sort();
}

/** The built CLI again, after the printed line is applied to the shell. `--dry-run` does not register a task.
 *  Observe the account's daemon directory without changing it. */
function windowsPrintedRemedyCli(cli: string, base: string, shellHome: string): void {
  const account = readWindowsAccount({ ...process.env, COTAL_HOME: shellHome });
  if (!account) {
    check("N10 printed shell line is not refused", false, "the account read gave no answer, so no line was printed to apply");
    return;
  }
  const decision = decideHome({ COTAL_HOME: shellHome, LOCALAPPDATA: process.env.LOCALAPPDATA }, account);
  const shell: NodeJS.ProcessEnv = { ...process.env, COTAL_HOME: shellHome, ...smokeTelemetryOff, NO_COLOR: "1" };
  const applied = decision?.remedy ? applyPrintedPowershell(shell, decision.remedy) : undefined;
  if (!applied) {
    check("N10 printed shell line is not refused", false, decision?.remedy ?? "the account was read and the check did not refuse");
    return;
  }
  const home = applied.COTAL_HOME ?? (applied.LOCALAPPDATA ? join(applied.LOCALAPPDATA, "Cotal") : "");
  const state = home ? join(home, "daemon") : undefined;
  const beforeTree = state ? namesUnder(state) : undefined;
  const receipts = existsSync(base) ? readdirSync(base, { recursive: true }).map((name) => String(name)).filter((name) => name.endsWith("service-task.xml") || name.endsWith("service-unit.json")) : [];
  const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(applied).filter(([key]) => key !== "NODE_OPTIONS" && key !== "NODE_PATH")) };
  const child = spawnSync(process.execPath, [cli, "daemon", "install", "--dry-run", "--json"], { cwd: base, env, encoding: "utf8", timeout: 120_000, maxBuffer: 256 * 1024 });
  const afterTree = state ? namesUnder(state) : undefined;
  const output = `${child?.stdout ?? ""}${child?.stderr ?? ""}`;
  let doc: { outcome?: string; result?: { state?: string } } | undefined;
  try { doc = JSON.parse(String(child?.stdout ?? "")) as typeof doc; } catch { /* The assertion reports the output. */ }
  const unchanged = JSON.stringify(beforeTree) === JSON.stringify(afterTree);
  const afterReceipts = existsSync(base) ? readdirSync(base, { recursive: true }).map((name) => String(name)).filter((name) => name.endsWith("service-task.xml") || name.endsWith("service-unit.json")) : [];
  check("N10 printed shell line is not refused", child?.status === 0 && !child?.error && !child?.signal && afterReceipts.length === receipts.length
    && doc?.outcome === "ok" && doc.result?.state === "would-install" && unchanged, { status: child?.status, output, remedy: decision?.remedy, home });
}

/** CommandLineToArgvW's rules for the argument tail: whitespace splits, a quote toggles, and 2n
 *  backslashes before a quote are n backslashes, 2n+1 are n and a literal quote. */
function splitWindows(line: string): string[] {
  const out: string[] = [];
  let current = "", quoted = false, started = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (ch === "\\") {
      let n = 0;
      while (line[i] === "\\") { n++; i++; }
      if (line[i] === '"') { current += "\\".repeat(Math.floor(n / 2)); if (n % 2) current += '"'; else quoted = !quoted; }
      else { current += "\\".repeat(n); i--; }
      started = true;
    } else if (ch === '"') { quoted = !quoted; started = true; }
    else if ((ch === " " || ch === "\t") && !quoted) { if (started) out.push(current); current = ""; started = false; }
    else { current += ch; started = true; }
  }
  if (started) out.push(current);
  return out;
}

console.log(`\ndaemon-install-native smoke: ${passed()} passed, ${failed()} failed`);
finish();
process.exit(failed() ? 1 : 0);
