/** Repair moves the background service from another Cotal installation to this one and keeps every
 *  record: sign-in, this computer's identity and each space's service records. A failed start of
 *  this installation's service puts the other one back. Uninstall still erases the same records. */
import assertBase from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { lockExclusiveNb } from "@cotal-ai/seat";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { countedAssert, emitSentinel, killAndAwaitExit, skipSuite } from "@cotal-ai/smoke-kit";
import { daemonPaths } from "../daemon/endpoint.js";
import { queryDaemon } from "../daemon/client.js";
import { platformManagerHost } from "../daemon/manager-host-platform.js";
import { holdLifetime, processBirth } from "../daemon/lifetime.js";
import { offlineManagerInventory } from "../daemon/manager-unit-offline.js";
import { planFrom, type RepairPlan, type RepairProbe } from "../daemon/repair.js";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert;

if (process.platform !== "linux") skipSuite("daemon repair takeover: recording Linux supervisor required");
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const entry = join(repo, "bin/dist/cotal.js");
const version = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")).version as string;
mkdirSync(join(repo, ".repro-tmp"), { recursive: true, mode: 0o700 });

/** Every regular file under `root`, relative path to content digest, so a count and a byte check are one read. */
function files(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const stat = statSync(path);
      if (stat.isDirectory()) walk(path);
      else if (stat.isFile()) found.set(relative(root, path), createHash("sha256").update(readFileSync(path)).digest("hex"));
    }
  };
  if (existsSync(root)) walk(root);
  return found;
}

/** The records a move must keep: sign-in sessions, computer identities and each space's service records. */
const SEEDED = [
  ["daemon/accounts/0123456789abcdef/computer.json", { v: 1, kind: "cotal-account-computer", machineId: "4f1d2c3b-0000-4000-8000-000000000001" }],
  ["daemon/account-spaces.json", { v: 1, spaces: { team: { owner: "owner-1", id: "sp_team", revision: 3 } } }],
  ["daemon/space.7465616d/service-connect.json", { v: 1, space: "team" }],
  ["daemon/space.7465616d/register-request.json", { v: 1, kind: "cotal-daemon-register-request", space: "team", instanceId: "i1", requestId: "0".repeat(32), bodyDigest: "x" }],
  ["daemon/space.7465616d/service-identity.json", { v: 1, space: "team" }],
  ["daemon/space.6f74686572/service-connect.json", { v: 1, space: "other" }],
  ["idp/session.json", { v: 1, sub: "user-1" }],
] as const;
function seedRecords(home: string): void {
  for (const [path, body] of SEEDED) {
    mkdirSync(join(home, dirname(path)), { recursive: true, mode: 0o700 });
    writeFileSync(join(home, path), JSON.stringify(body), { mode: 0o600 });
  }
}

/** A second CLI entry backed by the checkout's dependencies, exercising the linked runtime under
 *  a recording supervisor that cannot launch separate daemon workers. */
function otherInstallation(npm = false): string {
  const other = mkdtempSync(join(repo, ".repro-tmp", "other-install-"));
  const packageDir = npm ? join(other, "lib", "node_modules", "cotal-ai") : other;
  mkdirSync(packageDir, { recursive: true });
  cpSync(join(repo, "bin/dist"), join(packageDir, "dist"), { recursive: true });
  cpSync(join(repo, "bin/package.json"), join(packageDir, "package.json"));
  symlinkSync(realpathSync(join(repo, "bin/node_modules")), join(packageDir, "node_modules"), "dir");
  return join(packageDir, "dist/cotal.js");
}

/** This app, run from App Translocation: the same built CLI as the app's packaged runtime (it carries
 *  desktop-runtime.json), under a randomized AppTranslocation folder as macOS mounts it. */
function translocatedApp(): string {
  const runtime = join(mkdtempSync(join(repo, ".repro-tmp", "translocated-")), "AppTranslocation", "C0FFEE", "d", "runtime");
  mkdirSync(runtime, { recursive: true });
  cpSync(join(repo, "bin/dist"), join(runtime, "dist"), { recursive: true });
  cpSync(join(repo, "bin/package.json"), join(runtime, "package.json"));
  writeFileSync(join(runtime, "desktop-runtime.json"), "{}");
  symlinkSync(realpathSync(join(repo, "bin/node_modules")), join(runtime, "node_modules"), "dir");
  return join(runtime, "dist/cotal.js");
}

/** A module that stops Repair just before it takes its service lock, which is after its last look at the service. */
function holdBeforeMove(root: string, label: string) {
  const reached = join(root, `${label}-reached`), go = join(root, `${label}-go`), file = join(root, `${label}.mjs`);
  writeFileSync(file, `import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const link = fs.linkSync;
fs.linkSync = (from, to) => {
  if (String(to).endsWith("/service-repair.lock")) {
    fs.linkSync = link;
    syncBuiltinESMExports();
    fs.writeFileSync(${JSON.stringify(reached)}, "");
    while (!fs.existsSync(${JSON.stringify(go)})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  return link(from, to);
};
syncBuiltinESMExports();\n`);
  return { node: [`--import=${pathToFileURL(file).href}`], reached: () => existsSync(reached), go: () => writeFileSync(go, "") };
}

/** Use a real transient user unit and its Unix control socket, without starting a broker. */
async function withRealOfflineManager(paths: ReturnType<typeof daemonPaths>, home: string, root: string, tag: string, use: (space: string, inventory: string) => Promise<void>): Promise<void> {
  const space = `fixture-${tag}-${createHash("sha256").update(root).digest("hex").slice(0, 10)}`;
  const ticket = { v: 1 as const, nonce: createHash("sha256").update(space).digest("hex"), version };
  const where = platformManagerHost.location(home, space, paths, ticket);
  mkdirSync(dirname(where.file), { recursive: true, mode: 0o700 });
  writeFileSync(where.file, JSON.stringify(ticket), { mode: 0o600 });
  const program = join(root, `unit-${tag}.mjs`), inventory = join(root, `agents-${tag}.json`);
  writeFileSync(inventory, JSON.stringify([{ name: "Writer", application: "claude", cwd: "/", startedAt: new Date().toISOString(), state: "running" }]));
  const lifetime = new URL("../dist/daemon/lifetime.js", import.meta.url).href;
  writeFileSync(program, `import { createServer } from 'node:net';
import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { processBirth } from ${JSON.stringify(lifetime)};
const server = createServer(socket => {
  let input = '';
  socket.on('error', () => {});
  socket.on('data', chunk => {
    input += chunk;
    if (!input.includes('\\n')) return;
    const { frame, nonce } = JSON.parse(input);
    if (nonce !== ${JSON.stringify(ticket.nonce)} || frame.kind !== 'machine-agents') process.exit(71);
    const agents = JSON.parse(readFileSync(${JSON.stringify(inventory)}, 'utf8'));
    socket.end(JSON.stringify({ kind: 'machine-agents-result', attemptId: frame.attemptId, ok: agents !== null, agents }) + '\\n');
  });
});
server.listen(${JSON.stringify(where.socket)}, () => {
  chmodSync(${JSON.stringify(where.socket)}, 0o600);
  writeFileSync(${JSON.stringify(where.identity)}, JSON.stringify({ pid: process.pid, birth: processBirth(process.pid),
    launch: ${JSON.stringify(createHash("sha256").update(ticket.nonce).digest("hex"))} }), { mode: 0o600 });
});\n`);
  try {
    execFileSync("systemd-run", ["--user", "--quiet", "--collect", "--service-type=exec", `--unit=${where.unit}`, "--", process.execPath, program], { timeout: 10_000 });
    for (let i = 0; !existsSync(where.identity); i++) { assert.ok(i < 200, "the fixture Manager published its unit identity"); await delay(25); }
    const { pid, birth } = JSON.parse(readFileSync(where.identity, "utf8"));
    assert.equal(processBirth(pid), birth);
    await use(space, inventory);
    assert.equal(processBirth(pid), birth, "Repair planning did not stop the fixture Manager");
  } finally {
    execFileSync("systemctl", ["--user", "stop", where.unit], { timeout: 10_000 });
    rmSync(dirname(where.file), { recursive: true, force: true });
    rmSync(where.socket, { force: true });
  }
}

function takeoverStep(plan: RepairPlan) {
  const owner = plan.steps.find(step => step.step === "service-owner");
  assert.ok(owner && owner.consent === "takeover", JSON.stringify(plan));
  return owner;
}

async function offlineTakeoverCells(paths: ReturnType<typeof daemonPaths>, home: string, root: string, run: (args: string[]) => Promise<{ code: number | null; output: string; json: any }>): Promise<void> {
  const plan = async (): Promise<RepairPlan> => {
    const before = files(home);
    const answer = await run(["daemon", "repair", "--json"]);
    assert.equal(answer.code, 0, answer.output);
    assert.deepEqual(files(home), before, "planning leaves records byte-identical");
    return answer.json.result;
  };
  const empty = takeoverStep(await plan());
  assert.deepEqual(empty.agents, []);
  assert.equal(empty.agentsUnknown, undefined);
  assert.equal(empty.change, "Use this app for the background service.");
  const damaged = platformManagerHost.location(home, "unreadable-fixture", paths).file;
  mkdirSync(dirname(damaged), { recursive: true, mode: 0o700 });
  writeFileSync(damaged, "{invalid", { mode: 0o600 });
  assert.equal(takeoverStep(await plan()).agentsUnknown, true, "a failed inventory is not an empty inventory");
  rmSync(dirname(damaged), { recursive: true, force: true });
  await withRealOfflineManager(paths, home, root, "one", async (space, inventory) => {
    const before = performance.now();
    const rows = await offlineManagerInventory(paths, home, true);
    const inventoryMs = Math.round(performance.now() - before);
    assert.ok(rows.some(row => row.space === space && row.agents.state === "read" && row.agents.agents.some(agent => agent.name === "Writer" && agent.state === "running")));
    const shown = await plan();
    const writer = takeoverStep(shown).agents?.[0];
    assert.equal(writer?.space, space, JSON.stringify(takeoverStep(shown)));
    assert.equal(writer?.name, "Writer");
    assert.equal(writer?.application, "Claude Code");
    console.log(`  COUNT offline_takeover_inventory ${JSON.stringify({ inventoryMs, writer })}`);
    await withRealOfflineManager(paths, home, root, "two", async other => {
      assert.deepEqual(takeoverStep(await plan()).agents?.map(agent => agent.space).sort(), [space, other].sort());
      const before = files(home);
      const changed = await run(["daemon", "repair", "--apply", shown.digest, "--yes", "--json"]);
      assert.equal(changed.code, 2, changed.output);
      assert.equal(changed.json.error.cause.code, "PLAN_CHANGED", changed.output);
      assert.deepEqual(files(home), before, "a newly running agent forces a new review before touching any record");
    });
    writeFileSync(inventory, "null");
    const unreadable = takeoverStep(await plan());
    assert.equal(unreadable.agentsUnknown, true);
    assert.equal(unreadable.change, "Use this app for the background service. Any agents it runs stop.");
  });
  console.log("PASS stopped takeover lists one or two spaces, rechecks new agents, warns for unreadable inventory and preserves the empty plan");
}

const online = {
  statusUnknown: false,
  service: { kind: "other", installed: entry, entry, version },
  status: { state: "ready", protocol: 1, version, pid: process.pid, startedAt: new Date().toISOString(), uptimeMs: 1,
    agents: [{ space: "team", state: "read", observedAt: new Date().toISOString(), agents: [{ name: "Writer", application: "claude", cwd: "/", startedAt: new Date().toISOString(), state: "running" }] }],
  },
} satisfies RepairProbe;
assert.deepEqual(takeoverStep(planFrom(online, version)).agents, [{ space: "team", name: "Writer", application: "Claude Code" }]);

function realUnitFixtureAvailable(): boolean {
  try { execFileSync("systemctl", ["--user", "show-environment"], { stdio: "ignore", timeout: 5000 }); return true; }
  catch { return false; }
}

type Mode = "moved" | "rolled-back" | "declined" | "uninstall-erases" | "app-change-running" | "stopped" | "ejected" | "removed-npm" | "temporary-here";
for (const mode of ["uninstall-erases", "declined", "app-change-running", "moved", "rolled-back", "stopped", "ejected", "removed-npm", "temporary-here"] as const satisfies readonly Mode[]) {
  if (process.argv.includes("--observe-offline-takeover") && mode !== "ejected") continue;
  const root = mkdtempSync(join(tmpdir(), "drt-"));
  const home = join(root, "home"), config = join(root, "config"), rt = join(root, "rt"), native = join(root, "native");
  for (const path of [home, config, rt, native]) mkdirSync(path, { mode: 0o700 });
  const effects = join(root, "effects");
  const path = [native, ...(process.env.PATH ?? "").split(delimiter).filter(isAbsolute)].join(delimiter);
  const realSystemctl = process.env.PATH?.split(delimiter).filter(isAbsolute).map(dir => join(dir, "systemctl")).find(existsSync);
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, USER: "smoke", LOGNAME: "smoke", COTAL_HOME: home, XDG_CONFIG_HOME: config, XDG_DATA_HOME: join(root, "data"), XDG_STATE_HOME: join(root, "state"), XDG_CACHE_HOME: join(root, "cache"), XDG_RUNTIME_DIR: rt, PATH: path, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off" };
  Object.assign(env, { COTAL_NO_UPDATE_CHECK: "1" });
  Object.assign(env, { INVOCATION_ID: process.env.INVOCATION_ID || "00000000000000000000000000000001" });
  const paths = daemonPaths(env, home);
  mkdirSync(paths.state, { recursive: true, mode: 0o700 });
  seedRecords(home);
  const otherEntry = mode === "uninstall-erases" ? entry : otherInstallation(mode === "removed-npm");
  const unitPath = join(config, "systemd/user/cotal-daemon.service");
  for (const dir of [join(config, "systemd"), dirname(unitPath)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const source = `[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${process.execPath}" "${otherEntry}" daemon serve\nRestart=always\n`;
  writeFileSync(unitPath, source, { mode: 0o600 });
  const receiptFile = join(paths.state, "service-unit.json");
  writeFileSync(receiptFile, JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
  // The recording supervisor: `start` launches whichever installation the unit file names now, and
  // `stop` ends the process it started. In rolled-back mode this installation's start is refused once.
  const pidFile = join(root, "pid"), refusedOnce = join(root, "refused-once");
  writeFileSync(join(native, "systemctl"), `#!${process.execPath}
import * as fs from 'node:fs'; import * as cp from 'node:child_process';
const args=process.argv.slice(2).join(' ');
if (${JSON.stringify(realSystemctl ?? "")} && / cotal-manager-[a-f0-9-]+[.]service$/.test(args) && args.includes('show ')) {
  const ambient=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('COTAL_')));
  const result=cp.spawnSync(${JSON.stringify(realSystemctl ?? "")}, process.argv.slice(2), {stdio:'inherit', env:{...ambient,
    XDG_RUNTIME_DIR:${JSON.stringify(process.env.XDG_RUNTIME_DIR)}, DBUS_SESSION_BUS_ADDRESS:${JSON.stringify(process.env.DBUS_SESSION_BUS_ADDRESS)}}});
  process.exit(result.status ?? 1);
}
if(args==='--user show-environment'){console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)});process.exit(0)}
fs.appendFileSync(${JSON.stringify(effects)},args+'\\n');
if(args.endsWith(' stop cotal-daemon.service')){try{process.kill(Number(fs.readFileSync(${JSON.stringify(pidFile)},'utf8')),'SIGTERM')}catch{}process.exit(0)}
if(args.endsWith(' start cotal-daemon.service')){
  const unit=fs.readFileSync(${JSON.stringify(unitPath)},'utf8');
  const exec=/^ExecStart=(.*)$/m.exec(unit)[1].match(/"[^"]*"|\\S+/g).map(s=>s.replace(/^"|"$/g,''));
  if(${JSON.stringify(mode === "rolled-back")}&&!exec[exec.indexOf('daemon')-1].includes('other-install')&&!fs.existsSync(${JSON.stringify(refusedOnce)})){fs.writeFileSync(${JSON.stringify(refusedOnce)},'1');process.exit(0)}
  const native=exec[exec.indexOf('daemon')-1].replace(/cotal\\.js$/,'daemon-native.js');
  const child=cp.spawn(exec[0],[native,...exec.slice(exec.indexOf('daemon'))],{env:process.env,detached:true,stdio:'ignore'});
  fs.writeFileSync(${JSON.stringify(pidFile)},String(child.pid));child.unref();
}
process.exit(0)
`, { mode: 0o700 });
  writeFileSync(join(native, "loginctl"), `#!${process.execPath}\nconsole.log('Linger=yes')\n`, { mode: 0o700 });
  const startOther = (): ChildProcess => {
    const child = spawn(process.execPath, [join(dirname(otherEntry), "daemon-native.js"), "daemon", "serve"], { env, cwd: root, stdio: "ignore", detached: true });
    writeFileSync(pidFile, String(child.pid));
    return child;
  };
  const answers = async () => {
    for (let i = 0; ; i++) {
      try { const reply = await queryDaemon({ paths }); if (reply.ok) break; } catch { /* wait for the other installation's daemon */ }
      assert.ok(i < 2400, "the other installation's daemon answers");
      await delay(25);
    }
  };
  const stopOther = async (child: ChildProcess) => {
    try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch { /* already gone */ }
    await killAndAwaitExit(child, "SIGTERM").catch(() => undefined);
    for (let i = 0; ; i++) {
      try { await queryDaemon({ paths }); } catch { break; }
      assert.ok(i < 2400, "the other copy's service is gone");
      await delay(25);
    }
  };
  const daemon = startOther();
  const here = mode === "temporary-here" ? translocatedApp() : entry;
  const run = async (args: string[], node: string[] = []) => {
    const child = spawn(process.execPath, [...node, here, ...args], { env, cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", b => output += b); child.stderr.on("data", b => output += b);
    const code = await new Promise<number | null>(done => child.once("exit", done));
    return { code, output, json: (() => { try { return JSON.parse(output); } catch { return undefined; } })() };
  };
  try {
    await answers();
    // Stop is refused until the daemon has verified its own native launch; on a busy host that
    // observation can take seconds, so wait for its one log line before driving uninstall or a move.
    const log = join(paths.state, "daemon.log");
    for (let i = 0; !(existsSync(log) && /native ownership (owned|not-owned|unknown)/.test(readFileSync(log, "utf8"))); i++) {
      assert.ok(i < 2400, "the daemon finished its native ownership check");
      await delay(25);
    }
    const before = files(home);
    const records = SEEDED.map(([path]) => path as string);
    assert.equal(records.filter(path => before.has(path)).length, 7, `seven seeded records survive the other daemon's startup: ${[...before.keys()].join(", ")}`);
    if (mode === "temporary-here") {
      // Repair from a translocated app refuses up front: the working service and its unit are untouched.
      const plan = await run(["daemon", "repair", "--json"]);
      assert.equal(plan.code, 0, plan.output);
      const owner = plan.json.result.steps.find((step: { step: string }) => step.step === "service-owner");
      assert.equal(owner.outcome, "cannot", "no takeover is offered from a temporary copy");
      assert.equal(owner.action, "move");
      assert.match(owner.found, /^This copy is running from a disk image or a temporary App Translocation folder/);
      const applied = await run(["daemon", "repair", "--apply", plan.json.result.digest, "--yes", "--json"]);
      assert.equal(applied.code, 0, applied.output);
      assert.ok(applied.json.result.steps.every((step: { outcome: string }) => step.outcome !== "fix"), "a temporary copy has no runnable repair step");
      assert.deepEqual(applied.json.result.remaining.find((step: { step: string }) => step.step === "service-owner"), owner);
      assert.ok(!existsSync(effects), `applying ran no native command: ${applied.output}`);
      assert.equal(readFileSync(unitPath, "utf8"), source, "the other installation's unit is unchanged");
      const reply = await queryDaemon({ paths });
      assert.ok(reply.ok, "the working service still answers");
      // A new registration from the same copy is refused before anything is written.
      rmSync(receiptFile); rmSync(unitPath);
      try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch { /* already gone */ }
      await killAndAwaitExit(daemon, "SIGTERM").catch(() => undefined);
      const install = await run(["daemon", "install", "--json"]);
      assert.equal(install.code, 2, install.output);
      assert.equal(install.json.error.cause.code, "TRANSIENT_LOCATION", install.output);
      assert.ok(!existsSync(unitPath) && !existsSync(receiptFile) && !existsSync(effects), "no unit, no receipt, no native command");
      console.log("PASS Repair and install from a translocated app stop nothing, change nothing and register nothing");
      continue;
    }
    if (mode === "stopped") {
      // The other copy is still installed at a known version, but its service isn't running.
      const review = async () => {
        const plan = await run(["daemon", "repair", "--json"]);
        assert.equal(plan.code, 0, plan.output);
        assert.equal(takeoverStep(plan.json.result).keepsAgents, undefined, "a stopped service can't hold its agents");
        return plan.json.result.digest as string;
      };
      const apply = (digest: string) => run(["daemon", "repair", "--apply", digest, "--yes", "--json"]);
      await stopOther(daemon);
      const reviewed = await review();
      const again = startOther();
      await answers();
      const stale = await apply(reviewed);
      assert.equal(stale.code, 2, stale.output);
      assert.equal(stale.json.error.cause.code, "PLAN_CHANGED", stale.output);
      assert.ok(!existsSync(effects), "a service that came back is not stopped on the plan for a stopped one");
      assert.equal((await queryDaemon({ paths })).ok, true, "it still answers");
      await stopOther(again);
      // The same, but it comes back after Repair's last look at it and before the move.
      for (const back of ["answering", "starting"] as const) {
        const digest = await review(), hold = holdBeforeMove(root, back);
        let ended: string | undefined;
        const moving = run(["daemon", "repair", "--apply", digest, "--yes", "--json"], hold.node).then(result => { ended = result.output; return result; });
        let late: ChildProcess | undefined, lifetime: ReturnType<typeof holdLifetime> | undefined;
        try {
          for (let i = 0; !hold.reached(); i++) { assert.ok(i < 2400 && ended === undefined, `Repair reached the move: ${ended}`); await delay(25); }
          if (back === "answering") { late = startOther(); await answers(); } else lifetime = holdLifetime(paths.lock);
        } finally { hold.go(); }
        const refused = await moving;
        assert.equal(refused.code, 2, `${back}: ${refused.output}`);
        assert.equal(refused.json.error.cause.code, "PLAN_CHANGED", `${back}: ${refused.output}`);
        assert.match(refused.json.error.message, /^the background service runs again; nothing was changed/, back);
        assert.ok(!existsSync(effects), `${back}: no native command ran`);
        assert.equal(readFileSync(unitPath, "utf8"), source, `${back}: the other installation's unit is unchanged`);
        if (late) {
          const reply = await queryDaemon({ paths });
          assert.ok(reply.ok && reply.result.pid === late.pid, "the service that came back still runs");
          await stopOther(late);
        }
        lifetime?.release();
      }
      const applied = await apply(await review());
      assert.equal(applied.code, 0, applied.output);
      const reply = await queryDaemon({ paths });
      assert.ok(reply.ok && reply.result.version === version, "this app's service answers at this version");
      assert.ok(readFileSync(unitPath, "utf8").includes(`"${entry}"`), "the unit now names this installation");
      const after = files(home);
      assert.equal(records.filter(path => after.get(path) === before.get(path)).length, 7, "every record kept byte for byte");
      console.log("PASS a stopped service of an installed copy moves to this app, keeps 7/7 records, and is reviewed again if it came back, before or during the approval");
      continue;
    }
    if (mode === "ejected" || mode === "removed-npm") {
      // The disk image that held the other copy was ejected: its program is gone and nothing answers.
      await stopOther(daemon);
      rmSync(dirname(dirname(otherEntry)), { recursive: true, force: true });
      // What the person switched off on this computer account, written before the move and read after it.
      const choices: [string, string][] = [
        [join(paths.state, "mcp-from-cloud.json"), '{"v":1,"allow":false}\n'],
        [join(paths.state, "skills-from-cloud.json"), '{"v":1,"allow":false}\n'],
        [join(home, "update-settings.json"), '{\n  "v": 1,\n  "auto": false,\n  "notify": false\n}\n'],
        [join(paths.state, "agent-apps-from-cloud.json"), '{"v":1,"allow":false}\n'],
      ];
      for (const [file, text] of choices) writeFileSync(file, text, { mode: 0o600 });
      if (mode === "ejected") {
        if (realUnitFixtureAvailable()) await offlineTakeoverCells(paths, home, root, run);
        else console.log("SKIP real offline takeover cells: no user systemd");
      }
      if (process.argv.includes("--observe-offline-takeover")) continue;
      const plan = await run(["daemon", "repair", "--json"]);
      assert.equal(plan.code, 0, plan.output);
      const owner = plan.json.result.steps.find((step: { step: string }) => step.step === "service-owner");
      assert.equal(owner.outcome, "fix", "a copy that can't run is moved, not refused for its unknown version");
      assert.equal(owner.consent, "takeover");
      assert.equal(owner.removed, mode === "removed-npm" ? true : undefined);
      assert.equal(owner.found, "The background service points at a copy of Cotal that can't run from where it is now.");
      const applied = await run(["daemon", "repair", "--apply", plan.json.result.digest, "--yes", "--json"]);
      assert.equal(applied.code, 0, applied.output);
      const reply = await queryDaemon({ paths });
      assert.ok(reply.ok && reply.result.version === version, "this app's service answers at this version");
      assert.ok(readFileSync(unitPath, "utf8").includes(`"${entry}"`), "the unit now names this installation");
      const after = files(home);
      assert.equal(records.filter(path => after.get(path) === before.get(path)).length, 7, "every record kept byte for byte");
      assert.equal(readFileSync(choices[0]![0], "utf8"), choices[0]![1], "a deny for MCP servers from Cloud reads the same after the move");
      assert.equal(readFileSync(choices[1]![0], "utf8"), choices[1]![1], "a deny for skills from Cloud reads the same after the move");
      assert.equal(readFileSync(choices[2]![0], "utf8"), choices[2]![1], "the automatic update choice reads the same after the move");
      assert.equal(readFileSync(choices[3]![0], "utf8"), choices[3]![1], "a deny for agent apps from Cloud reads the same after the move");
      console.log("PASS the choices about MCP servers, skills, agent apps and updates are byte for byte the same after a move");
      console.log("PASS a service whose copy was ejected moves to this app, answers at this version, and keeps 7/7 records");
      continue;
    }
    if (mode === "uninstall-erases") {
      const removed = await run(["daemon", "uninstall", "--yes", "--json"]);
      assert.equal(removed.code, 0, removed.output);
      const after = files(home);
      const kept = records.filter(path => after.get(path) === before.get(path));
      assert.equal(kept.length, 3, `uninstall keeps sign-in, identity and the account list only: ${kept.join(", ")}`);
      console.log("PASS uninstall still erases 4 of 7 space service records (the reason a move must not use it)");
      continue;
    }
    const plan = await run(["daemon", "repair", "--json"]);
    assert.equal(plan.code, 0, plan.output);
    const owner = plan.json.result.steps.find((step: { step: string }) => step.step === "service-owner");
    assert.equal(owner.outcome, "fix"); assert.equal(owner.consent, "takeover"); assert.equal(owner.owner.kind, "cli");
    assert.ok(!existsSync(effects), "planning ran no native command");
    assert.ok(!plan.json.result.steps.some((step: { step: string }) => step.step === "service-registration"), "takeover never replaces a space registration");
    if (mode === "declined") {
      const refused = await run(["daemon", "repair", "--apply", plan.json.result.digest, "--json"]);
      assert.equal(refused.code, 2, refused.output);
      assert.equal(refused.json.error.cause.code, "CONSENT_REQUIRED");
      assert.ok(!existsSync(effects), "a takeover without consent runs no native command");
      assert.equal((await queryDaemon({ paths })).ok, true, "the other installation's service still answers");
      assert.equal(readFileSync(unitPath, "utf8"), source, "its unit is unchanged");
      const status = await run(["daemon", "status", "--json"]);
      assert.equal(status.code, 0, status.output);
      assert.match(status.json.result.runtimeNotice, /dependencies outside the Cotal package.*restarts the service and its hosted Managers/);
      assert.ok(!("hostedHandoff" in status.json.result));
      console.log("PASS takeover without consent changes nothing and stops nothing");
      continue;
    }
    if (mode === "app-change-running") {
      // Another change of the service holds the service-change lock; a move waits for it, never cuts it off, and then goes on.
      const gate = openSync(join(paths.state, "agent-app.lock"), constants.O_RDWR | constants.O_CREAT, 0o600);
      assert.ok(lockExclusiveNb(gate), "the smoke holds the service-change lock");
      const moving = run(["daemon", "repair", "--apply", plan.json.result.digest, "--yes", "--json"]);
      try {
        await delay(8_000);
        assert.ok(!existsSync(effects), "a move during another service change runs no native command");
        assert.equal(readFileSync(unitPath, "utf8"), source, "the other installation's unit is unchanged");
        assert.equal((await queryDaemon({ paths })).ok, true, "its service keeps answering");
      } finally { closeSync(gate); }
      const moved = await moving;
      assert.equal(moved.code, 0, moved.output);
      assert.ok(readFileSync(unitPath, "utf8").includes(`"${entry}"`), "once the other change has ended, the unit names this installation");
      console.log("PASS a move waits for another change of the service, then goes on");
      continue;
    }
    const applied = await run(["daemon", "repair", "--apply", plan.json.result.digest, "--yes", "--json"]);
    const after = files(home);
    const kept = records.filter(path => after.get(path) === before.get(path));
    assert.equal(kept.length, 7, `every record kept byte for byte: ${records.filter(path => after.get(path) !== before.get(path)).join(", ")}`);
    const reply = await queryDaemon({ paths });
    assert.ok(reply.ok);
    if (mode === "moved") {
      assert.equal(applied.code, 0, applied.output);
      assert.equal(reply.result.version, version);
      assert.ok(readFileSync(unitPath, "utf8").includes(`"${entry}"`), "the unit now names this installation");
      assert.ok(!readFileSync(unitPath, "utf8").includes("other-install"), "and not the other one");
      console.log(`PASS takeover moved the service and kept ${kept.length}/7 records with the same computer identity`);
    } else {
      assert.equal(applied.code, 2, applied.output);
      assert.equal(applied.json.error.cause.code, "MOVE_ROLLED_BACK");
      assert.match(applied.json.error.message, /the previous service was restored and started again, and the agents it ran were stopped and do not start again by themselves/, "the rollback says what stopped");
      assert.equal(readFileSync(unitPath, "utf8"), source, "the previous unit was restored byte for byte");
      assert.ok(readFileSync(unitPath, "utf8").includes("other-install"), "the other installation runs the service again");
      console.log(`PASS a failed start restored the other installation's service and kept ${kept.length}/7 records`);
    }
  } finally {
    try { process.kill(Number(readFileSync(pidFile, "utf8")), "SIGTERM"); } catch { /* already gone */ }
    await killAndAwaitExit(daemon, "SIGTERM").catch(() => undefined);
    // The copied installation is this run's own scratch; the fixture home stays for diagnosis.
    if (otherEntry !== entry) {
      const packageDir = dirname(dirname(otherEntry));
      rmSync(mode === "removed-npm" ? dirname(dirname(dirname(packageDir))) : packageDir, { recursive: true, force: true });
    }
    if (here !== entry) rmSync(dirname(dirname(dirname(dirname(dirname(dirname(here)))))), { recursive: true, force: true });
    console.log(`Retained ${mode} takeover fixture: ${root}`);
  }
}
emitSentinel({ passed: counted.cells(), failed: 0 });
