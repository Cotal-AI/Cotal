/**
 * What `cotal daemon status` tells a person to do on macOS when no background service answers, and on Linux when the
 * service runs without its private copy of the runtime, or did not start and recorded why.
 *
 * The next step is chosen from two files in the daemon's own state folder: the service record and the
 * marker of a stop the person made. Those cells call the shipped choice with real files and run on
 * every platform. On macOS the built CLI is also run for an empty daemon home of its own, which has its
 * own socket, so it never reaches the account's service.
 *
 * Run: pnpm smoke:daemon-status-hint
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { EndpointRefusal } from "../daemon/endpoint.js";
import { daemonCommandCopy } from "../daemon/guidance.js";
import { linkedRuntimeNotice, refusedRuntimeCopy } from "../daemon/runtime-layout.js";
import { stoppedMacDaemonFailure } from "../daemon/stopped-mac-daemon.js";
import { readReceipt } from "../daemon/install-receipt.js";
import { recordServiceStartFailure, recordWorkerStartup, reportedStartFailure, toldStartFailure, WorkerLaunchFailure } from "../daemon/worker-startup-report.js";

const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join(tmpdir(), "status-hint-")));
try {
  const home = join(root, "daemon");
  mkdirSync(home, { mode: 0o700 });
  const paths = { state: home };
  const absent = new EndpointRefusal("NOT_RUNNING", "no daemon endpoint at the test socket");
  const record = (daemonHome: string, mechanism: string) => writeFileSync(join(home, "service-unit.json"),
    `${JSON.stringify({ v: 1, mechanism, unit: "ai.cotal.daemon", unitPath: join(root, "ai.cotal.daemon.plist"), unitSha256: "0".repeat(64), installedAt: "2026-01-01T00:00:00.000Z", daemonHome })}\n`, { mode: 0o600 });
  const read = () => { const f = stoppedMacDaemonFailure(absent, paths, home); return { code: f.code, native: f.native?.code, message: f.message, remedy: f.remedy ?? "" }; };
  const setup = daemonCommandCopy("setup", home), start = daemonCommandCopy("start", home);

  const none = read();
  check("with no service set up, the next step is setup", none.remedy === `set up the background service with \`${setup}\``, none);
  check("the refusal keeps its codes and its message", none.code === "TARGET_UNAVAILABLE" && none.native === "NOT_RUNNING" && none.message === absent.message, none);

  record(home, "launchd-agent");
  const recorded = read();
  check("a recorded service that isn't running points to start and to its log",
    recorded.remedy === `start the recorded service with \`${start}\`. If it doesn't start, read ${join(home, "daemon.log")} for its last launch output` && recorded.message === absent.message, recorded);

  writeFileSync(join(home, "service-stopped-by-you"), "stopped\n", { mode: 0o600 });
  const stopped = read();
  check("a stop the person made says so and points to start", stopped.message === "You stopped the background service. It stays installed." && stopped.remedy === `start it again with \`${start}\``, stopped);
  rmSync(join(home, "service-stopped-by-you"));

  record(join(root, "another"), "launchd-agent");
  check("a record of another daemon home isn't taken for this one", read().remedy === none.remedy, read());
  record(home, "systemd-user");
  check("a record of another service system isn't taken for a LaunchAgent", read().remedy === none.remedy, read());

  for (const shown of [none, recorded, stopped]) check("no hint names the foreground command", !shown.remedy.includes("daemon serve"), shown.remedy);

  if (process.platform !== "win32") {
    const folder = join(root, "it's open", "@scope"), refused = (path: string) => `unprotected execution entry: ${path}`, plain = `${linkedRuntimeNotice} Private runtime copy refused: `;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    for (const mode of [0o777, 0o775]) {
      chmodSync(folder, mode);
      const notice = refusedRuntimeCopy(refused(folder));
      const command = /\. Other accounts can write to it\. Run `([^`]+)`\. The service makes its private copy the next time it starts\.$/.exec(notice)?.[1];
      check(`a refused folder with mode ${mode.toString(8)} comes with a command`, notice.startsWith(plain + refused(folder)) && command !== undefined, notice);
      const ran = spawnSync("/bin/sh", ["-c", command ?? "exit 1"], { encoding: "utf8" });
      check("running that command takes write access from others and changes nothing else", ran.status === 0 && (lstatSync(folder).mode & 0o777) === (mode & 0o755), { status: ran.status, stderr: ran.stderr, mode: lstatSync(folder).mode.toString(8) });
      check("the notice then has no command", refusedRuntimeCopy(refused(folder)) === plain + refused(folder), refusedRuntimeCopy(refused(folder)));
    }
    const log = "inspect the service with `journalctl --user --unit ai.cotal.daemon --no-pager`", report = () => reportedStartFailure(paths, readReceipt(paths));
    chmodSync(folder, 0o777);
    const inside = join(folder, "program"), before = Date.now();
    writeFileSync(inside, "", { mode: 0o600 });
    chmodSync(inside, 0o666);
    recordServiceStartFailure(paths, new Error(refused(folder)), home);
    const told = report(), command = /^Run `(chmod [^`]+)`, then `([^`]+)`\.$/.exec(told?.remedy ?? "");
    check("a service that others can change says so without a path", told?.message === "The background service did not start: other accounts can change Cotal's program files, and it only runs a program that no other account can change.", told);
    check("the next step is one command for the whole folder, then start", command?.[2] === start, told);
    const failed = toldStartFailure(paths, "ai.cotal.daemon", before);
    check("the command that waited for the start fails with the same words", failed?.message === told?.message && failed?.remedy === told?.remedy && failed?.code === "OPERATION_UNKNOWN", failed);
    check("a reason from before this start is left out", toldStartFailure(paths, "ai.cotal.daemon", Date.now() + 60_000) === undefined);
    const closed = spawnSync("/bin/sh", ["-c", command?.[1] ?? "exit 1"], { encoding: "utf8" });
    check("running it closes the folder and what is in it", closed.status === 0 && (lstatSync(folder).mode & 0o022) === 0 && (lstatSync(inside).mode & 0o022) === 0, closed.stderr);
    recordServiceStartFailure(paths, new Error(refused(folder)), home);
    check("a refused path that others can't write gets the log command", report()?.message === `The background service did not start: ${refused(folder)}.` && report()?.remedy === log, report());
    recordServiceStartFailure(paths, absent, home);
    check("another reason is said as it is", report()?.message === `The background service did not start: ${absent.message}.` && report()?.remedy === log, report());
    recordWorkerStartup(paths);
    check("a service that started leaves no reason behind", report() === undefined && !existsSync(join(home, "worker-startup.json")), report());
    recordWorkerStartup(paths, new WorkerLaunchFailure("systemd-run exited with code 42"));
    check("a worker that could not start keeps its words", report()?.message === "The background service could not start its worker: systemd-run exited with code 42." && report()?.remedy === log, report());
    record(join(root, "another"), "launchd-agent");
    recordServiceStartFailure(paths, absent, home);
    check("another service system records nothing here", report() === undefined || !report()!.message.includes("did not start"), report());
    // The notice shows one space for two. Beside the open folder, that shorter name is a link to a third folder.
    const spaced = join(root, "two  spaces"), link = join(root, "two spaces"), file = join(root, "file"), long = join(root, ...Array<string>(5).fill("n".repeat(120)));
    for (const dir of [spaced, long]) { mkdirSync(dir, { recursive: true, mode: 0o700 }); chmodSync(dir, 0o777); }
    symlinkSync(folder, link);
    writeFileSync(file, "");
    for (const [what, error, shown] of [
      ["a path shown with one space for two", refused(spaced), refused(link)],
      ["a path that was cut off", refused(long), refused(long).slice(0, 500)],
      ["a link", refused(link), refused(link)],
      ["a path that does not exist", refused(join(root, "missing")), refused(join(root, "missing"))],
      ["a path that can't be read", refused(join(file, "below")), refused(join(file, "below"))],
      ["another reason", "unrecognized virtual store layout.", "unrecognized virtual store layout."],
      ...(process.getuid!() === 0 ? [] : [["a folder of another account", refused("/tmp"), refused("/tmp")]]),
    ] as [string, string, string][]) check(`${what} is named without a command`, refusedRuntimeCopy(error) === plain + shown, refusedRuntimeCopy(error));
  }

  if (process.platform === "darwin") {
    const cotal = join(root, "cotal"), user = join(root, "user"), empty = join(root, "empty");
    for (const dir of [cotal, user, empty]) mkdirSync(dir, { mode: 0o700 });
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key)));
    Object.assign(env, { HOME: user, COTAL_HOME: cotal, COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", ...smokeTelemetryOff });
    const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
    const run = spawnSync(process.execPath, [cli, "daemon", "status", "--daemon-home", empty, "--json"], { cwd: root, env, encoding: "utf8", timeout: 60_000 });
    const error = run.stdout ? (JSON.parse(run.stdout) as { error?: { code?: string; remedy?: string; cause?: { code?: string } } }).error : undefined;
    check("the built CLI points a Mac with no service to setup", run.status === 2 && error?.code === "TARGET_UNAVAILABLE" && error.cause?.code === "NOT_RUNNING"
      && error.remedy === `set up the background service with \`${daemonCommandCopy("setup", empty)}\``, { status: run.status, error, stderr: run.stderr.slice(0, 500) });
  } else console.log(`  ○ the built CLI on macOS was not run on ${process.platform}`);
} finally { rmSync(root, { recursive: true, force: true }); }

finish();
