/**
 * An update of Cotal with a background service that was already down before it. The new version is kept then, so "down" needs proof: the last start or run failed, and
 * nothing runs. Everything else is judged as in every other update. And what is left to do is said, with the service's own reason.
 *
 * Run: pnpm smoke:daemon-service-node (one of its suites).
 */
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSuite } from "@cotal-ai/smoke-kit";
import type { HostedManager } from "../daemon/protocol.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_TELEMETRY") delete process.env[key];
const root = realpathSync(mkdtempSync(join(tmpdir(), "service-down-"))), config = join(root, "config"), native = join(root, "native"), unitPath = join(config, "systemd", "user", "cotal-daemon.service");
const calls = join(root, "calls"), answers = join(root, "answers.json");
for (const dir of [native, join(root, "run"), join(root, "cotal", "daemon"), dirname(unitPath)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
Object.assign(process.env, { HOME: root, COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(root, "data"), XDG_RUNTIME_DIR: join(root, "run"), PATH: `${native}:${process.env.PATH}` });
// The user's systemd. Each look at the service gets the next answer, and the last one stays. Everything else it is asked is noted.
writeFileSync(join(native, "systemctl"), `#!${process.execPath}
const { appendFileSync, readFileSync, writeFileSync } = require("node:fs"), args = process.argv.slice(2).filter(arg => !arg.startsWith("--")), file = ${JSON.stringify(answers)}, left = JSON.parse(readFileSync(file));
if (args[0] === "show-environment") { console.log(${JSON.stringify(`HOME=${root}\nXDG_CONFIG_HOME=${config}`)}); process.exit(0); }
if (args[0] !== "show") { appendFileSync(${JSON.stringify(calls)}, args.join(" ") + "\\n"); process.exit(0); }
const next = left.length > 1 && process.argv.includes("--property=NRestarts") ? left.shift() : left[0];
writeFileSync(file, JSON.stringify(left));
if (!next) process.exit(1);
console.log(Object.entries(next).map(([name, value]) => name + "=" + value).join("\\n"));
`, { mode: 0o700 });
process.execArgv = [];
const { launchdLook, observeService, seenOnLaunchd, seenOnSystemd } = await import("../daemon/update-service-down.js");
const { serviceDownLeft, spacesLeft, startedAs } = await import("../daemon/update-service-start.js");
const { daemonServeArgv, unitReceiptFile } = await import("../daemon/install.js");
const { serviceRepairFile } = await import("../daemon/service-repair.js");
const { validUpdateAdmission, writeUpdateRecovery } = await import("@cotal-ai/workspace");
const { check, finish } = createSuite();
const sha = (bytes: string | Buffer) => createHash("sha256").update(bytes).digest("hex");

type Look = Exclude<Awaited<ReturnType<Parameters<typeof seenOnSystemd>[0]>>, undefined>;
/** One look after the other. The last one stays. */
const looks = (...all: (Look | undefined)[]) => () => all.length > 1 ? all.shift() : all[0];
const runs = { idle: false, starts: 0 }, clean = { idle: true, starts: 0 }, failed = { idle: true, failed: true, starts: 5 }, waits = (starts: number) => ({ idle: true, waits: true, starts });
for (const [what, wanted, repairing, ...all] of [
  ["it failed and isn't started again", "down", false, failed],
  ["it fails again and again", "down", false, waits(3), runs, waits(4)],
  ["it was stopped cleanly, or never started", "unknown", false, clean],
  ["it failed once and runs since", "process", false, waits(3), runs],
  ["it failed once, and nothing more is seen", "unknown", false, waits(3)],
  ["it runs", "process", false, runs],
  ["it can't be read", "unknown", false, undefined],
  ["it can't be read any more after one failure", "unknown", false, waits(3), undefined],
  ["its repair isn't finished, and nothing runs", "down", true, clean],
  ["its repair isn't finished, and it runs", "process", true, runs],
] as const) check(`systemd, ${what}: ${wanted}`, await seenOnSystemd(looks(...all), repairing, 1_000, 5) === wanted);

const print = (...lines: string[]) => ["gui/501/ai.cotal.daemon = {", "\tactive count = 0", "\ttype = LaunchAgent", ...lines.map(line => `\t${line}`), "\tproperties = keepalive | runatload", "}", ""].join("\n");
const ended = launchdLook(print("state = spawn scheduled", "runs = 5", "last exit code = 127: Unknown"));
const killed = launchdLook(print("state = spawn scheduled", "runs = 6", "last terminating signal = Killed: 9"));
const cleanly = launchdLook(print("state = not running", "runs = 2", "last exit code = 0"));
const never = launchdLook(print("state = not running", "runs = 0", "last exit code = (never exited)"));
const live = launchdLook(print("state = running", "runs = 6", "pid = 4711", "last exit code = 1"));
check("launchd: a failed end, a kill, a clean end, no end yet and a running job are told apart", !!ended?.failed && ended.idle && !!killed?.failed && killed.idle && cleanly?.failed === false && never?.failed === false && live?.idle === false, { ended, killed, cleanly, never, live });
check("launchd: a text that isn't as expected proves nothing", launchdLook("Could not find service") === undefined && launchdLook(print("runs = 5", "last exit code = 1")) === undefined && launchdLook(print("state = not running")) === undefined);
for (const [what, wanted, repairing, ...all] of [
  ["both looks find a failed end", "down", false, ended, killed],
  ["it runs at the second look", "process", false, ended, live],
  ["it ran at the first look", "unknown", false, live, ended],
  ["it ended cleanly", "unknown", false, cleanly],
  ["the second look can't be read", "unknown", false, ended, undefined],
  ["its repair isn't finished, and nothing runs", "down", true, never],
] as const) check(`launchd, ${what}: ${wanted}`, await seenOnLaunchd(looks(...all), repairing, 5) === wanted);

if (process.platform === "linux") {
  const put = (folder: string) => {
    mkdirSync(join(folder, "dist"), { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "cotal-ai", version: "1.0.0", bin: { cotal: "./dist/cotal.js" } }), { mode: 0o600 });
    writeFileSync(join(folder, "dist", "cotal.js"), "", { mode: 0o600 });
    return join(folder, "dist", "cotal.js");
  };
  const entry = put(join(root, "lib", "cotal-ai")), elsewhere = put(join(root, "other", "cotal-ai")), paths = { state: join(root, "cotal", "daemon") };
  process.argv[1] = entry;
  const starting = (node: string) => `[Unit]\nDescription=Cotal\n\n[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${node}" "--max-semi-space-size=1" "${entry}" "daemon" "serve"\nRestart=always\n`;
  const source = starting(process.execPath), receiptOf = (text: string) => ({ v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: sha(text), installedAt: "2030-01-01T00:00:00.000Z" }), receipt = receiptOf(source);
  const unit = (change: Record<string, string> = {}) => ({ LoadState: "loaded", FragmentPath: unitPath, UnitFileState: "enabled", ActiveState: "failed", SubState: "failed", Result: "exit-code", MainPID: "0", ControlPID: "0", NRestarts: "5", ...change });
  const loop = (starts: number, change: Record<string, string> = {}) => unit({ ActiveState: "activating", SubState: "auto-restart", NRestarts: String(starts), ...change });
  async function observed(what: string, wanted: string, all: (Record<string, string> | null)[], change = () => {}, argv?: string[] | (() => string[]), text = source): Promise<void> {
    writeFileSync(unitPath, text, { mode: 0o600 });
    writeFileSync(unitReceiptFile(paths), JSON.stringify(receiptOf(text)), { mode: 0o600 });
    writeFileSync(answers, JSON.stringify(all)); writeFileSync(calls, "");
    change();
    const seen = await observeService(paths, argv ?? daemonServeArgv(undefined));
    check(`${what}: ${wanted}`, seen.seen === wanted && seen.unitSha256 === (wanted === "down" ? sha(text) : undefined) && !readFileSync(calls, "utf8"), { seen, calls: readFileSync(calls, "utf8") });
  }
  await observed("the service failed for good", "down", [unit()]);
  await observed("the service fails at every start", "down", [loop(3), loop(4)]);
  await observed("the service ended cleanly and is started again", "unknown", [loop(3, { Result: "success" }), loop(4, { Result: "success" })]);
  await observed("the person stopped the service", "unknown", [unit({ ActiveState: "inactive", SubState: "dead", Result: "success" })]);
  await observed("the person turned the failed service off", "unknown", [unit({ UnitFileState: "disabled" })]);
  await observed("systemd starts another unit file", "unknown", [unit({ FragmentPath: "/etc/systemd/user/cotal-daemon.service" })]);
  await observed("systemd doesn't answer", "unknown", [null]);
  await observed("the service belongs to another installation", "unknown", [unit()], undefined, [process.execPath, elsewhere, "daemon", "serve"]);
  // The update runs with one Node, and the service was set up with another.
  const node = join(paths.state, "service-node", `${sha("another Node")}-node`), theirs = join(root, "their-node"), another = [theirs, entry, "daemon", "serve"];
  mkdirSync(dirname(node), { recursive: true, mode: 0o700 });
  for (const file of [node, theirs]) writeFileSync(file, "another Node", { mode: 0o700 });
  await observed("it starts with Cotal's own copy of another Node", "down", [unit()], undefined, undefined, starting(node));
  await observed("it starts with a Node that isn't Cotal's own copy and doesn't run this update", "unknown", [unit()], undefined, undefined, starting(theirs));
  await observed("it starts with the Node that runs this update", "down", [unit()], undefined, another, starting(theirs));
  await observed("the content of Cotal's own copy is another one", "unknown", [unit()], () => writeFileSync(node, "changed"), undefined, starting(node));
  await observed("Cotal's own copy is gone", "down", [unit()], () => rmSync(node), undefined, starting(node));
  await observed("its Node is gone", "down", [unit()], undefined, undefined, starting(join(root, "a-node-that-is-gone")));
  await observed("its Node is gone, and it belongs to another installation", "unknown", [unit()], undefined, [process.execPath, elsewhere, "daemon", "serve"], starting(join(root, "a-node-that-is-gone")));
  await observed("this command's own start line can't be told", "unknown", [unit()], undefined, () => { throw new Error("not a start line"); });
  await observed("somebody changed the unit file", "unknown", [unit()], () => writeFileSync(unitPath, `${source}# mine\n`));
  await observed("no service is set up", "unknown", [unit()], () => rmSync(unitReceiptFile(paths)));
  const next = source.replace(process.execPath, theirs), argv = daemonServeArgv(undefined);
  const repair = `${JSON.stringify({ v: 1, receipt, previousSource: source, nextSource: next, enabled: true, argv, version: "1.0.0", hostedSpaces: [], phase: "prepared" })}\n`;
  const stopped = unit({ ActiveState: "inactive", SubState: "dead", Result: "success" });
  await observed("its repair isn't finished, and nothing runs", "down", [stopped], () => writeFileSync(serviceRepairFile(paths.state), repair, { mode: 0o600 }));
  await observed("another installation's repair isn't finished", "unknown", [stopped], undefined, [process.execPath, elsewhere, "daemon", "serve"]);
  check("the record of the repair stays as it is", readFileSync(serviceRepairFile(paths.state), "utf8") === repair);
}

const failure = Object.assign(new Error("the service ended with exit code 1."), { remedy: "run `cotal daemon repair`" });
const row = (space: string, state: HostedManager["state"], more: Partial<HostedManager> = {}): HostedManager => ({ space, state, restarts: 0, hostingIntent: true, ...more });
const good = row("Rocket", "answering", { pid: 1 }), refused = row("Harbor", "refused", { lastRefusal: "the sign-in has ended.", next: "run `cotal login`" });
const ends = (seen: Parameters<typeof startedAs>[3], answer?: Parameters<typeof startedAs>[2], why: unknown = failure): string | undefined => { try { return startedAs("2.0.0", why, answer, seen); } catch (error) { return error === why ? "goes back" : `another error: ${String(error)}`; } };
check("nothing runs after the start: the new version stays, and the sentence has the reason and the next step", ends("down") === "Cotal 2.0.0 is installed, but the background service still doesn't run: the service ended with exit code 1. Run `cotal daemon repair`.", ends("down"));
check("a process runs but doesn't answer in time: goes back", ends("process") === "goes back");
check("another version answers: goes back", ends("process", { version: "1.0.0", managers: [] }) === "goes back");
check("nobody can tell whether it runs: the new version stays, and the sentence says that", ends("unknown") === "Cotal 2.0.0 is installed. This update couldn't confirm whether the background service runs: the service ended with exit code 1. Run `cotal daemon status`.", ends("unknown"));
check("every space runs: nothing is left", ends("process", { version: "2.0.0", managers: [good] }, undefined) === undefined);
check("a service without a space: nothing is left", ends("process", { version: "2.0.0" }, undefined) === undefined);
check("one space refuses, another runs: the new version stays, with the service's own reason", ends("process", { version: "2.0.0", managers: [good, refused] }) === "The background service runs again, now with Cotal 2.0.0. One of its spaces doesn't. Harbor: the sign-in has ended. Run `cotal login`.", ends("process", { version: "2.0.0", managers: [good, refused] }));
const none = spacesLeft("2.0.0", [refused, row("Comet", "restarting")]);
check("no space runs: the sentence starts with that, and a missing reason is named as missing", none === "None of the background service's spaces run. The service itself answers, with Cotal 2.0.0. Harbor: the sign-in has ended. Run `cotal login`. Comet: the reason isn't known.", none);
check("the only space doesn't run: the sentence starts with that", spacesLeft("2.0.0", [refused])?.startsWith("The only space of the background service doesn't run. The service itself answers") === true, spacesLeft("2.0.0", [refused]));
check("a space that the person turned off isn't counted", spacesLeft("2.0.0", [good, row("Saturn", "stopped", { hostingIntent: false })]) === undefined);

const admission = (serviceDown: unknown) => ({ disposition: "deferred", occupied: null, hostedSpaces: [], reason: "down", serviceDown });
check("a record without a digest is refused", validUpdateAdmission(admission({ unitSha256: sha("") })) && validUpdateAdmission(admission(undefined)) && !validUpdateAdmission(admission({})) && !validUpdateAdmission(admission(null)) && !validUpdateAdmission(admission({ unitSha256: "x" })));
const kept = (left?: true) => { writeUpdateRecovery({ previous: "1.0.0", target: "2.0.0", installed: "2.0.0", phase: "verified-ready", reason: "test", admission: admission({ unitSha256: sha(""), parentReports: true, ...(left ? { left } : {}) }) as never }); return serviceDownLeft("2.0.0"); };
check("the updater ends with a line of its own only when something is left", kept() === undefined && kept(true) === "Cotal 2.0.0 is installed, but something is left to do for the background service. Run `cotal daemon status`.");
rmSync(root, { recursive: true, force: true });
finish();
