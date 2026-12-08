/**
 * A native `daemon serve` that finds another live daemon holding its lifetime lock.
 *
 * macOS, against the real launchd in this user's GUI domain: a foreground `daemon serve` holds an
 * isolated daemon home, and a LaunchAgent with `KeepAlive` runs the native `daemon serve` for the same
 * home.
 *  M1 over 35 s the service is refused once and logs one wait line naming the holder's pid and
 *     version. Before this change launchd restarted it every ten seconds, and each start was refused;
 *  M2 the holder keeps its lock and keeps answering;
 *  M3 `launchctl bootout` ends the waiting service within 10 s, and the holder still serves;
 *  M4 loaded again, the service takes the lock within 20 s of the holder exiting, and says it is ready.
 *
 * Linux: the native serve still refuses at once with exit 2 (L1), because a waiting `Type=notify`
 * unit would hold up every caller of `systemctl --user start`. Windows is not changed and is skipped.
 *
 * Run: pnpm exec tsx bin/smoke/daemon-serve-lock-wait.smoke.ts   (macOS or Linux; builds first)
 */
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { emitSentinel, killAndAwaitExit, skipSuite } from "@cotal-ai/smoke-kit";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { processBirth, readLifetimeRecord } from "../daemon/lifetime.js";

if (process.platform === "win32") skipSuite("daemon-serve-lock-wait smoke: Windows is unchanged by this change");
const cliEntry = resolve("bin/dist/cotal.js");
const version = JSON.parse(readFileSync(resolve("bin/package.json"), "utf8")).version as string;
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const parent = realpathSync(mkdtempSync(join(tmpdir(), "csw-")));
const home = join(parent, "h"), daemonHome = join(parent, "d");
for (const dir of [home, daemonHome]) mkdirSync(dir, { mode: 0o700 });
const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, TMPDIR: parent, COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1", NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1",
  ...(process.platform === "linux" ? { XDG_RUNTIME_DIR: join(parent, "r") } : {}) };
if (env.XDG_RUNTIME_DIR) mkdirSync(env.XDG_RUNTIME_DIR, { mode: 0o700 });
const paths = daemonPathsFor(daemonHome, env);
const serveArgs = [cliEntry, "daemon", "serve", "--daemon-home", daemonHome];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = 0, passed = 0;
function check(name: string, ok: boolean, detail?: unknown): void {
  if (ok) { passed++; console.log(`ok   ${name}`); }
  else { failed++; console.log(`FAIL ${name}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`); }
}
async function until(test: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (test()) return true; await sleep(250); }
  return test();
}
const holderLog = join(parent, "holder.log");
let holderOut = "";
const holder = spawn(process.execPath, serveArgs, { env, stdio: ["ignore", "pipe", "pipe"] });
holder.stdout.on("data", (d) => { holderOut += d; });
holder.stderr.on("data", (d) => { holderOut += d; });
const holderAlive = () => holder.exitCode === null && holder.signalCode === null;
const lockedBy = (pid: number) => { const r = readLifetimeRecord(paths.lock); return r?.pid === pid && r.start !== undefined && processBirth(pid) === r.start; };
const label = `ai.cotal.smoke.lockwait.${randomUUID().slice(0, 8)}`;
const uid = userInfo().uid;
const plist = join(home, `${label}.plist`), serviceLog = join(parent, "service.log");
const launchctl = (...args: string[]) => spawnSync("/bin/launchctl", args, { encoding: "utf8", timeout: 30_000 });
const serviceLines = (text: string) => existsSync(serviceLog) ? readFileSync(serviceLog, "utf8").split("\n").filter((l) => l.includes(text)).length : 0;
const servicePids = () => (spawnSync("pgrep", ["-f", daemonHome], { encoding: "utf8" }).stdout ?? "").split("\n").map(Number).filter((pid) => pid > 0 && pid !== holder.pid && pid !== process.pid);
try {
  check("the foreground holder serves the isolated daemon home", await until(() => holderOut.includes("daemon ready at") && lockedBy(holder.pid!), 30_000), { exit: holder.exitCode });

  if (process.platform === "linux") {
    const started = Date.now();
    const native = spawnSync(process.execPath, serveArgs, { env: { ...env, COTAL_DAEMON_NATIVE_SERVICE: "1" }, encoding: "utf8", timeout: 60_000 });
    check("L1 a native serve on Linux still refuses at once with exit 2", native.status === 2 && Date.now() - started < 30_000 && native.stderr.includes("daemon startup refused"), { status: native.status, ms: Date.now() - started });
    check("L1 the holder keeps its lock", holderAlive() && lockedBy(holder.pid!));
  } else {
    const str = (s: string) => `<string>${s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;")}</string>`;
    const environment = { PATH: env.PATH!, HOME: home, TMPDIR: parent, COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1", NO_COLOR: "1", COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_DAEMON_NATIVE_SERVICE: "1" };
    writeFileSync(plist, [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0"><dict>',
      `<key>Label</key>${str(label)}`,
      `<key>ProgramArguments</key><array>${[process.execPath, ...serveArgs].map(str).join("")}</array>`,
      `<key>EnvironmentVariables</key><dict>${Object.entries(environment).map(([k, v]) => `<key>${k}</key>${str(v)}`).join("")}</dict>`,
      `<key>StandardOutPath</key>${str(serviceLog)}`, `<key>StandardErrorPath</key>${str(serviceLog)}`,
      "<key>RunAtLoad</key><true/>", "<key>KeepAlive</key><true/>", "</dict></plist>", "",
    ].join("\n"), { mode: 0o600 });
    const boot = launchctl("bootstrap", `gui/${uid}`, plist);
    check("the LaunchAgent loads in this user's GUI domain", boot.status === 0, { status: boot.status, stderr: boot.stderr?.slice(0, 300) });
    check("M1 the service logs one wait line", await until(() => serviceLines("this service waits until that process exits") === 1, 30_000), { refusals: serviceLines("daemon startup refused") });
    await sleep(35_000);
    const refusals = serviceLines("daemon startup refused"), waits = serviceLines("this service waits until that process exits");
    check("M1 35 s later the service was refused once and waited once", refusals === 1 && waits === 1, { refusals, waits });
    const waitLine = readFileSync(serviceLog, "utf8").split("\n").find((l) => l.includes("this service waits")) ?? "";
    check("M1 the wait line names the holder's pid and version", waitLine.includes(`pid ${holder.pid}`) && waitLine.includes(`cotal ${version}`), { hasPid: waitLine.includes(`pid ${holder.pid}`), hasVersion: waitLine.includes(`cotal ${version}`) });
    check("M2 the holder keeps its lock and its process", holderAlive() && lockedBy(holder.pid!));
    const waiting = servicePids();
    check("M3 one waiting service process runs", waiting.length === 1, { count: waiting.length });
    const out = launchctl("bootout", `gui/${uid}/${label}`);
    check("M3 bootout of the waiting service succeeds", out.status === 0, { status: out.status });
    check("M3 the waiting service exits within 10 s", await until(() => waiting.every((pid) => { try { process.kill(pid, 0); return false; } catch { return true; } }), 10_000));
    check("M3 the holder still serves", holderAlive() && lockedBy(holder.pid!));

    rmSync(serviceLog, { force: true });
    const again = launchctl("bootstrap", `gui/${uid}`, plist);
    check("M4 the LaunchAgent loads again", again.status === 0, { status: again.status });
    check("M4 the service waits again", await until(() => serviceLines("this service waits until that process exits") === 1, 30_000));
    const released = Date.now();
    await killAndAwaitExit(holder);
    const takeover = await until(() => { const r = readLifetimeRecord(paths.lock); return r !== undefined && r.pid !== holder.pid && r.start !== undefined && processBirth(r.pid) === r.start && serviceLines("daemon ready at") === 1; }, 20_000);
    check("M4 the service takes the lock and is ready within 20 s of the holder exiting", takeover, { ms: Date.now() - released, ready: serviceLines("daemon ready at") });
    check("M4 the takeover needed one more refusal at most", serviceLines("daemon startup refused") <= 1, { refusals: serviceLines("daemon startup refused") });
  }
} finally {
  if (process.platform === "darwin") launchctl("bootout", `gui/${uid}/${label}`);
  if (holderAlive()) await killAndAwaitExit(holder);
  writeFileSync(holderLog, holderOut);
  if (failed === 0) rmSync(parent, { recursive: true, force: true });
}
emitSentinel({ passed, failed, cells: passed + failed });
if (failed) process.exit(1);
