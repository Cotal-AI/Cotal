/**
 * A daemon whose startup ownership check was replaced must still activate a newer installed version.
 *
 * The daemon checks at start whether its recorded native service owns it. A request that needs
 * the answer while that check is unfinished replaces it with a new check. This suite starts the
 * shipped daemon from a private copy of the package, lets that replacement happen, then changes the
 * copy's version and reads the one line the daemon's version watcher prints for the new version.
 *
 * Four cells, each with a daemon of its own. The control sends nothing. The second sends a stop
 * prepare with no commit during the unfinished startup check. The third sends the desktop app's read
 * of its app list, which the daemon answers only after asking who owns it. The fourth's startup check
 * fails, and the daemon has to ask again by itself, a minute later.
 * Each daemon is stopped as soon as the watcher's line is read, before any activation runs.
 *
 * Run: pnpm smoke:daemon-ownership-rearm   (Linux only)
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createSuite, killAndAwaitExit, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { DAEMON_PROTOCOL_VERSION, daemonPaths } from "../daemon/endpoint.js";
import { openVerified, queryDaemon } from "../daemon/client.js";
import { requestInstalledDaemon } from "../daemon/install.js";

if (process.platform !== "linux") skipSuite("daemon ownership re-arm: recording Linux supervisor required");
type Mode = "control" | "early-prepare" | "early-app-read" | "startup-unknown";
const { check, finish, passed, failed } = createSuite();
const notReached = (name: string, why: string) => console.log(`  NOT REACHED ${name}: ${why}`);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const newer = "999.0.0";
const VERIFYING = "verifying the installed entry";
const NO_MARKER = "no verified native launch marker; automatic activation is unavailable; use the installed CLI to restart this daemon";
const OWNERSHIP = ["owned: verified", "unknown: observation-aborted", "unknown: observation-failed", "unknown: observation-timeout", "unknown: worker-failed", "not-owned: marker-absent", "not-owned: identity-differs", "not-owned: source-marker-absent"];
type Reason = "verifying" | "no-marker" | "unexpected" | "missing";

/** One cell with a daemon and a private folder of its own. The folder is removed when the daemon has exited. */
async function cell(mode: Mode): Promise<void> {
  const running: { child?: ChildProcess; root?: string } = {};
  // An error's text can name the cell's private folder, so only the fact is reported. That holds for
  // making the folder and for removing it too, so both sit inside a catch.
  try {
    running.root = mkdtempSync(join(tmpdir(), "dorr-"));
    running.root = realpathSync.native(running.root);
    await drive(mode, running.root, running);
  } catch {
    check(`${mode}: the cell ran without an error`, false);
  }
  try {
    try {
      if (running.child) await killAndAwaitExit(running.child, "SIGKILL");
    } finally {
      if (running.root) rmSync(running.root, { recursive: true, force: true });
    }
  } catch {
    check(`${mode}: the cell's daemon was stopped and its folder removed`, false);
  }
}

async function drive(mode: Mode, root: string, running: { child?: ChildProcess; root?: string }): Promise<void> {
  const home = join(root, "home"), config = join(root, "config"), runtime = join(root, "rt"), native = join(root, "native");
  for (const directory of [home, config, runtime, native]) mkdirSync(directory, { mode: 0o700 });

  // The watcher reads the version of the package the daemon runs from, so the daemon runs from a copy.
  const pkg = join(root, "pkg");
  mkdirSync(pkg, { mode: 0o700 });
  cpSync(join(repo, "bin/dist"), join(pkg, "dist"), { recursive: true });
  cpSync(join(repo, "bin/package.json"), join(pkg, "package.json"));
  symlinkSync(join(repo, "bin/node_modules"), join(pkg, "node_modules"), "dir");
  const manifest = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")) as { version: string };
  const version = manifest.version;

  const env: Record<string, string | undefined> = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: runtime, PATH: `${native}:${process.env.PATH}`, COTAL_DAEMON_NATIVE_SERVICE: "1", COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" };
  Object.assign(env, { INVOCATION_ID: "00000000000000000000000000000001" });
  const paths = daemonPaths(env, home);
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  const entry = join(pkg, "dist/cotal.js");
  const unitPath = join(config, "systemd/user/cotal-daemon.service");
  mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
  const source = `[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${process.execPath}" "${entry}" daemon serve\nRestart=always\n`;
  writeFileSync(unitPath, source, { mode: 0o600 });
  writeFileSync(join(paths.state, "service-unit.json"), JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
  // The stand-in for systemctl answers the one read the ownership check makes, after 1.2 s. In the
  // startup-unknown mode it fails until `answers` exists, so the startup check ends unknown.
  const marker = join(root, "native-started"), count = join(root, "calls"), answers = join(root, "answers");
  const fails = mode === "startup-unknown";
  writeFileSync(join(native, "systemctl"), `#!${process.execPath}\nconst fs=require('node:fs');if(process.argv.slice(2).join(' ')!=='--user show-environment')process.exit(99);fs.appendFileSync(${JSON.stringify(count)},'query\\n');fs.writeFileSync(${JSON.stringify(marker)},'started');setTimeout(()=>{if(${fails}&&!fs.existsSync(${JSON.stringify(answers)}))process.exit(1);console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)});},1200);\n`, { mode: 0o700 });
  const seed = join(config, "cotal/seed");
  mkdirSync(seed, { recursive: true, mode: 0o700 });
  writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: version }), { mode: 0o600 });

  const child = spawn(process.execPath, [entry, "daemon", "serve"], { env: smokeTelemetryEnv(env), cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  running.child = child;
  // A process that cannot start reports it here, later than the spawn call. The error names the
  // program and its arguments, so it is dropped and only the fact is reported.
  let spawnFailed = false;
  child.on("error", () => {
    spawnFailed = true;
    running.child = undefined;
    check(`${mode}: the daemon process could be started`, false);
  });
  let output = "";
  child.stdout.on("data", (bytes) => { output += String(bytes); });
  child.stderr.on("data", (bytes) => { output += String(bytes); });
  const seen = async (text: string, ms: number): Promise<boolean> => {
    const deadline = Date.now() + ms;
    while (!output.includes(text)) {
      if (Date.now() > deadline || child.exitCode !== null || spawnFailed) return false;
      await delay(50);
    }
    return true;
  };
  // Nothing the daemon printed is printed here. Each line read is reported as one of these labels. A service started by systemd puts the time first.
  const lines = () => output.split("\n").map((line) => line.replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, ""));
  const ownership = () => lines().filter((line) => line.startsWith("daemon: native ownership ")).map((line) => OWNERSHIP.find((known) => line === `daemon: native ownership ${known}`) ?? "unexpected");
  const watcherReason = (): Reason => {
    const prefix = `daemon: installed CLI generation changed to ${newer}; `;
    const line = lines().find((text) => text.startsWith(prefix));
    return line === undefined ? "missing" : line === `${prefix}${VERIFYING}` ? "verifying" : line === `${prefix}${NO_MARKER}` ? "no-marker" : "unexpected";
  };

  const started = await seen("daemon ready at ", 30_000) && await (async () => {
    const deadline = Date.now() + 30_000;
    while (!existsSync(marker)) { if (Date.now() > deadline || child.exitCode !== null || spawnFailed) return false; await delay(25); }
    return true;
  })();
  console.log(`  INFO mode ${mode}; the daemon ${started ? "started from the copy and began its ownership check" : "did not start from the copy"}`);
  if (!started) notReached(`${mode}: the watcher's line for the newer version`, "the daemon did not start from the copied package");
  else {
    let setup = true;
    if (mode === "early-prepare") {
      const socket = await openVerified({ paths });
      try { await requestInstalledDaemon(socket, "daemon-stop"); }
      finally { socket?.destroy(); }
      const aborted = await seen("native ownership unknown: observation-aborted", 5_000);
      const owned = await seen("native ownership owned: verified", 10_000);
      check("early prepare setup: the stop prepare replaced the unfinished startup check, and the replacement verified ownership", aborted && owned, { ownership: ownership() });
      setup = aborted && owned;
    } else if (mode === "early-app-read") {
      const status = await queryDaemon({ paths });
      const socket = await openVerified({ paths });
      socket.on("error", () => {});
      if (status.ok) socket.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id: randomUUID().replaceAll("-", ""), appVersion: status.result.version, op: "agent-apps" })}\n`);
      const aborted = await seen("native ownership unknown: observation-aborted", 5_000);
      const owned = await seen("native ownership owned: verified", 10_000);
      socket.destroy();
      check("early app read setup: the app's read replaced the unfinished startup check, and the replacement verified ownership", status.ok && aborted && owned, { ownership: ownership() });
      setup = status.ok && aborted && owned;
    } else if (mode === "control") {
      const owned = await seen("native ownership owned: verified", 10_000);
      check("control setup: the startup check verified ownership with no request in between", owned && ownership().length === 1, { ownership: ownership() });
      setup = owned;
    } else {
      const unknown = await seen("native ownership unknown: ", 10_000);
      const status = await queryDaemon({ paths }), update = status.ok ? status.result.update : undefined;
      check("startup unknown setup: the startup check ended unknown, and the status says that it is being checked", unknown && !output.includes("native ownership owned") && update?.automatic === true && update.lastResult === "verifying native service ownership", { ownership: ownership(), update });
      writeFileSync(answers, "");
      const owned = await seen("native ownership owned: verified", 90_000), later = await queryDaemon({ paths });
      check("startup unknown: the daemon asks again by itself and is the installed one", owned && later.ok && later.result.update?.automatic === true && later.result.update.lastResult !== "verifying native service ownership", { ownership: ownership() });
      setup = unknown && owned;
    }
    if (!setup) notReached(`${mode}: the watcher's line for the newer version`, "the setup above did not hold");
    else {
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ ...manifest, version: newer }, null, 2));
      const announced = await seen(`daemon: installed CLI generation changed to ${newer}; `, 30_000);
      if (!announced) notReached(`${mode}: the watcher's line for the newer version`, "the watcher printed no line for it in 30 s");
      else {
        const reason = watcherReason();
        console.log(`  INFO the watcher's reason: ${reason}`);
        check(`${mode}: the watcher goes on to verify the newer version`, reason === "verifying", { reason });
      }
    }
  }
}

await cell("control");
await cell("early-prepare");
await cell("early-app-read");
await cell("startup-unknown");
// A cell that was not reached prints no result, so the count is what shows it.
check("every cell ran (9 expected)", passed() + failed() === 9, { ran: passed() + failed() });
finish();
