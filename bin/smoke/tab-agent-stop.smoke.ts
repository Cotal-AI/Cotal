/**
 * A stop that ends before it could prove that an agent in another program's tab has ended.
 *
 * Live: a JWT-auth broker, the delivery daemon, real Managers in processes of their own, and an agent that is on the mesh
 * and reconnects when it is cut off. It runs on the real Orca runtime. Orca's command line is the stand-in that
 * `team-boot-again-live.smoke.ts` uses, whose tabs are sessions of a private tmux server.
 *
 *   - `cut`: the Manager is killed while the stop waits for the agent.
 *   - `late`: the agent outlives the time the stop waits, and the Manager is killed while it retires the agent.
 *   - `whole`: the agent outlives that time, and the stop goes on to its end.
 *   - `prompt`: the control. The agent ends when it is asked.
 *
 * In the first two the program runs on with no Manager, and its seat record is gone. The next Manager has to end it all the
 * same, before the agent's name can be used again.
 *
 * Run: pnpm smoke:tab-agent-stop   (needs nats-server and tmux on PATH)
 */
import { randomUUID } from "node:crypto";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createSpaceAuth, isReachable, mintCreds, newIdentity, serverConfig, setupSpaceStreams } from "@cotal-ai/core";
import { createSuite, freePort, skipSuite, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, shellPath, workspaceSecretStore } from "@cotal-ai/workspace";
import { bootDeliveryDaemon, type DeliveryDaemon } from "../../implementations/manager/smoke/_boot-delivery.js";
import { readSeatRecord } from "../../implementations/manager/src/resume.js";

if (process.platform === "win32") skipSuite("a tab agent's process is not recorded on Windows");
if (spawnSync("tmux", ["-V"]).status !== 0) skipSuite("tmux is not installed");

const { check, finish, passed, failed } = createSuite();
const CELLS = 14;
const repo = join(import.meta.dirname, "..", "..");
const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
async function until(seen: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) if (seen()) return true;
  return seen();
}
const ended = (child: ChildProcess): boolean => child.exitCode !== null || child.signalCode !== null;
const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

const space = `tabstop-${randomUUID().slice(0, 8)}`, port = await freePort(), servers = `nats://127.0.0.1:${port}`;
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN)), root = join(dir, "ws"), bin = join(dir, "bin"), app = join(dir, "app");
for (const folder of [join(root, ".cotal", "agents"), join(dir, "home"), bin, app]) mkdirSync(folder, { recursive: true, mode: 0o700 });
for (const name of ["cut", "late", "whole", "prompt"]) writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\n---\n`);
// A private tmux server. A socket path must stay short.
const tmuxDir = mkdtempSync("/tmp/ctab-");
const env: NodeJS.ProcessEnv = {};
for (const [key, value] of Object.entries(process.env)) if (!/^(COTAL|ORCA|TMUX)(_|$)/.test(key)) env[key] = value;
Object.assign(env, { COTAL_HOME: join(dir, "home"), TMUX_TMPDIR: tmuxDir, PATH: `${bin}${delimiter}${process.env.PATH ?? ""}` });
for (const name of ["orca", "orca-ide"])
  writeFileSync(join(bin, name), `#!/bin/sh\nexec ${shellPath(process.execPath)} ${shellPath(join(repo, "implementations", "cli", "smoke", "fixtures", "tab-app.mjs"))} orca ${shellPath(app)} "$@"\n`, { mode: 0o755 });

const auth = await createSpaceAuth(space);
saveSpaceAuth(authDir(root), auth);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" }), releaseBroker = teardownOnSignal(broker, dir);

interface Host { child: ChildProcess; pid: number; reference: string; log: () => string; stopped: () => { error?: string } | undefined }
const hosts: { child: ChildProcess; pid?: number }[] = [], groups: number[] = [];
/** Start one Manager. One that starts while the lease of a killed one still stands is refused and exits, so it is started again. */
async function startManager(more: Record<string, string> = {}): Promise<Host> {
  for (const end = Date.now() + 180_000; ; await wait(2_000)) {
    const child = spawn(process.execPath, [join(repo, "node_modules", "tsx", "dist", "cli.mjs"), join(repo, "bin", "smoke", "tab-agent-stop-manager-child.mjs")], {
      cwd: repo, stdio: ["ignore", "pipe", "pipe"],
      env: { ...env, TAS_SPACE: space, TAS_SERVERS: servers, TAS_ROOT: root, TAS_STUB: join(repo, "implementations", "manager", "smoke", "e2e-stub.mjs"), ...more },
    });
    const host: { child: ChildProcess; pid?: number } = { child };
    hosts.push(host);
    let out = "", log = "";
    child.stdout.on("data", (text) => { out += String(text); });
    child.stderr.on("data", (text) => { log += String(text); });
    const said = (word: string) => {
      const line = out.split("\n").slice(0, -1).find((one) => one.startsWith(`${word} `));
      return line === undefined ? undefined : JSON.parse(line.slice(word.length + 1)) as Record<string, string | undefined>;
    };
    await until(() => said("TAS_READY") !== undefined || ended(child), 120_000);
    const ready = said("TAS_READY");
    if (ready) {
      host.pid = Number(ready.managerPid);
      return { child, pid: host.pid, reference: ready.reference ?? "", log: () => log, stopped: () => said("TAS_STOPPED") };
    }
    if (!/already serves space/.test(log) || Date.now() > end) throw new Error(`a manager did not start: ${log.slice(-1500)}`);
  }
}
async function kill(host: Host): Promise<void> {
  process.kill(host.pid, "SIGKILL");
  if (!await until(() => !alive(host.pid) && ended(host.child), 15_000)) throw new Error("a killed manager still runs");
}
/** Stop a Manager with its agents, and return what the stop said. */
async function stop(host: Host): Promise<{ error?: string } | undefined> {
  process.kill(host.pid, "SIGUSR2");
  await until(() => host.stopped() !== undefined || ended(host.child), 120_000);
  await until(() => ended(host.child), 15_000);
  return host.stopped();
}
/** Start an agent, and return its own process. */
async function startAgent(name: string, more: Record<string, string> = {}): Promise<{ host: Host; pid: number }> {
  const host = await startManager({ TAS_START: name, ...more });
  const [pid = 0, group = 0] = host.reference.split(".").slice(-4).map(Number);
  if (group > 1) groups.push(group);
  const recorded = await until(() => readSeatRecord(root, space, name) !== undefined, 60_000);
  if (!recorded || !(pid > 1) || !alive(pid)) throw new Error(`${name} did not start as expected: ${JSON.stringify({ recorded, reference: host.reference })} ${host.log().slice(-1500)}`);
  return { host, pid };
}
/** What the next Manager does with a program that ran on without one. */
async function nextEnds(name: string, pid: number): Promise<void> {
  const next = await startManager();
  const gone = await until(() => !alive(pid), 120_000);
  const retired = await until(() => next.log().includes(`static reconcile recovered alias=${name} `) || next.log().includes("✓ static reconcile completed: 1 attempted, 1 succeeded, 0 failed"), 60_000);
  const log = next.log(), lines = log.split("\n").filter((line) => line.includes("static ") || line.includes(name)).join("\n").slice(-2500);
  const proof = log.indexOf(`static retirement ${name}: orphan seat process process ${pid} ended`);
  const done = Math.max(log.indexOf(`static reconcile recovered alias=${name} `), log.indexOf("✓ static reconcile completed: 1 attempted, 1 succeeded, 0 failed"));
  check(`${name}: the next manager ends the program itself`, gone && proof >= 0, lines);
  check(`${name}: only then is the agent retired, and it is not taken back`, retired && proof >= 0 && done > proof && !log.includes(`${name}: adopted the seat`), lines);
  check(`${name}: that manager then stops with nothing left`, (await stop(next))?.error === undefined && readSeatRecord(root, space, name) === undefined, next.log().slice(-1200));
}

let daemon: DeliveryDaemon | undefined;
try {
  if (!await until(() => broker.pid !== undefined, 5_000)) throw new Error("the broker did not start");
  for (let turn = 0; turn < 100 && !(await isReachable(servers)); turn++) await wait(100);
  await setupSpaceStreams({ servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  daemon = await bootDeliveryDaemon({ space, servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });

  for (const [name, bound] of [["cut", undefined], ["late", "3000"]] as const) {
    const asked = join(dir, `${name}.asked`);
    const { host, pid } = await startAgent(name, { TAS_ASKED: asked, ...(bound ? { TAS_BOUND: bound } : {}) });
    process.kill(host.pid, "SIGUSR2");
    const wasAsked = await until(() => existsSync(asked), 30_000);
    // With the shorter time the stop gives up on the wait and begins to retire the agent, which it writes to its log.
    const waiting = bound === undefined || await until(() => host.log().includes(`static retirement ${name}: verify-evicting`), 20_000);
    await kill(host);
    check(`${name}: the manager is gone, the program runs on after it was asked to end, and its record is gone`,
      wasAsked && waiting && host.stopped() === undefined && alive(pid) && readSeatRecord(root, space, name) === undefined,
      { wasAsked, waiting, stopped: host.stopped(), alive: alive(pid), record: readSeatRecord(root, space, name) !== undefined, log: host.log().slice(-1200) });
    await wait(1_000);
    check(`${name}: nothing else ends it`, alive(pid));
    await nextEnds(name, pid);
  }

  const whole = await startAgent("whole", { TAS_ASKED: join(dir, "whole.asked"), TAS_BOUND: "3000" });
  const refused = await stop(whole.host);
  check("whole: the stop names the agent whose end it did not see in time", /could not prove every seat exited: whole: .*3000ms/.test(refused?.error ?? ""), refused);
  check("whole: the same stop still ends the program before it returns", !alive(whole.pid), whole.host.log().slice(-1500));

  const prompt = await startAgent("prompt");
  const clean = await stop(prompt.host);
  check("prompt: the stop sees the end, and leaves no program and no record",
    clean !== undefined && clean.error === undefined && !alive(prompt.pid) && readSeatRecord(root, space, "prompt") === undefined, { clean, log: prompt.host.log().slice(-1200) });
  const after = await startManager();
  await wait(3_000);
  check("prompt: the next manager has nothing to end", !after.log().includes("orphan seat process") && (await stop(after))?.error === undefined, after.log().slice(-1500));
} catch (error) {
  check("the suite reached its end", false, error);
} finally {
  for (const { child, pid } of hosts) for (const one of [pid, ended(child) ? undefined : child.pid]) if (one) { try { process.kill(one, "SIGKILL"); } catch { /* gone */ } }
  for (const group of groups) { try { process.kill(-group, "SIGKILL"); } catch { /* gone */ } }
  spawnSync("tmux", ["kill-server"], { env, stdio: "ignore" });
  await daemon?.stop().catch(() => {});
  broker.kill("SIGKILL");
  await wait(300);
  for (const folder of [tmuxDir, dir]) rmSync(folder, { recursive: true, force: true });
  releaseBroker();
}
if (passed() + failed() !== CELLS) check(`all ${CELLS} cells ran`, false, passed() + failed());
finish();
process.exit(process.exitCode ?? 0);
