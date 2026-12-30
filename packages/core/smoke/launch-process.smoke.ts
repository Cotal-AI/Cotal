/**
 * The process one launch started, pinned by pid, group, start time and boot, and what a runtime makes of that pin: a reference
 * that a later manager takes the agent back by, and ends it by, with the programs that the agent started.
 *
 * Run: pnpm smoke:launch-process
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import {
  adoptTabAgent, endPinnedProcess, LaunchPidFile, launcherSource, pinnedProcessState, pinProcess, reapTabAgent, reclaimWithChild, TabAgent, writeLaunchArtifact, type PinnedProcess, type RuntimeReference,
} from "../src/index.js";

if (process.platform === "win32") skipSuite("a process cannot be pinned on Windows, so no launch writes a pid there");

const { check, finish } = createSuite();
const base = mkdtempSync(join(tmpdir(), "cotal-launch-process-"));
const started: number[] = [];
// An ended program stays listed until its parent collects it, and signal 0 still reaches it then. So its state is read.
const alive = (pid: number) => /^[^ZX]/.test(spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
const message = async (work: () => unknown): Promise<string | undefined> => { try { await work(); return undefined; } catch (error) { return (error as Error).message; } };
/** A running program in a process group of its own, as in a tab, once it has said something. */
const program = async (code = "setInterval(() => {}, 1000)", ready = 'console.log("ready")', detached = true) => {
  const child = spawn(process.execPath, ["-e", `${code}; ${ready}`], { stdio: ["ignore", "pipe", "inherit"], detached });
  started.push(child.pid!);
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  const said = await new Promise<string>((done) => child.stdout.once("data", (chunk) => done(String(chunk).trim())));
  return { pid: child.pid!, exited, said };
};
const STUBBORN = 'process.on("SIGTERM", () => {}); process.on("SIGHUP", () => {}); setInterval(() => {}, 1000)';

try {
  console.log("A. a pin");
  const one = await program(), pin = pinProcess(one.pid)!;
  check("a running process is pinned by its pid, start and boot, and reads as running",
    pin.pid === one.pid && /^\d+$/.test(pin.start) && /^[0-9a-f-]{36}$/.test(pin.boot) && pinnedProcessState(pin) === "running", pin);
  check("the same process pinned again has the same pin", JSON.stringify(pinProcess(one.pid)) === JSON.stringify(pin));
  const otherStart = { ...pin, start: String(Number(pin.start) - 1) }, otherBoot = { ...pin, boot: "00000000-0000-4000-8000-000000000000" };
  check("the pin of an earlier process with the same pid, or of another boot, reads as ended", pinnedProcessState(otherStart) === "ended" && pinnedProcessState(otherBoot) === "ended");
  await endPinnedProcess(otherStart);
  await endPinnedProcess(otherBoot);
  check("ending such a pin does not touch the process that has the pid now", alive(one.pid) && pinnedProcessState(pin) === "running");
  await endPinnedProcess(pin);
  await one.exited;
  check("ending the pinned process ends it, and its pid can't be pinned any more", pinnedProcessState(pin) === "ended" && pinProcess(one.pid) === undefined);
  const stubborn = await program(STUBBORN), held = pinProcess(stubborn.pid)!, asked = Date.now();
  await endPinnedProcess(held, 500);
  check("a program that ignores SIGTERM is killed after its grace", pinnedProcessState(held) === "ended" && Date.now() - asked >= 500);
  const inside = await program(undefined, undefined, false);
  check("a process in this process's own group is refused, because its group can never be empty for us",
    (await message(() => pinProcess(inside.pid)))?.endsWith("does not run in a process group of its launch's own") === true);

  console.log("\nB. the pid a launch writes down");
  const launcher = (file: string, code: string) => {
    const script = join(mkdtempSync(join(base, "launch-")), "launch.mjs");
    writeFileSync(script, launcherSource("[launch-process-smoke]", { cwd: base, command: process.execPath, args: ["-e", code], env: { MARK: "kept" }, pidFile: file }), { mode: 0o600 });
    return script;
  };
  const file = new LaunchPidFile();
  check("the file is in a folder only its owner can open", (statSync(dirname(file.path)).mode & 0o777) === 0o700 && !existsSync(file.path));
  const shell = spawn(process.execPath, [launcher(file.path, "setInterval(() => {}, 1000)")], { stdio: "ignore", detached: true });
  started.push(shell.pid!);
  const agent = (await file.pin(() => true))!;
  started.push(agent.pid);
  const parent = spawnSync("ps", ["-o", "ppid=", "-p", String(agent.pid)], { encoding: "utf8" }).stdout.trim();
  check("a launch is pinned to the agent itself, which the launcher started, and the file is gone", parent === String(shell.pid) && pinnedProcessState(agent) === "running" && !existsSync(dirname(file.path)), { parent, launcher: shell.pid });
  check("and to the group of its launcher, which leads it", agent.group === shell.pid, { agent, launcher: shell.pid });
  await endPinnedProcess(agent);

  const taken = join(base, "taken"), ran = join(base, "ran");
  writeFileSync(taken, "1\n");
  const refused = spawnSync(process.execPath, [launcher(taken, `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(ran)}, ""), 1500)`)], { encoding: "utf8", timeout: 20_000 });
  await new Promise((done) => setTimeout(done, 2_000));
  check("a launcher that can't write the pid down ends the agent and fails", refused.status !== 0 && readFileSync(taken, "utf8") === "1\n" && !existsSync(ran), { status: refused.status, stderr: refused.stderr.slice(-300) });

  const early = new LaunchPidFile();
  check("a tab that closed before the agent started gives no pin, and no file stays", await early.pin(() => false) === undefined && !existsSync(dirname(early.path)));
  const late = new LaunchPidFile();
  check("an agent that doesn't start in time is an error, and no file stays", await message(() => late.pin(() => true, 300)) === "the agent did not start within 0.3s" && !existsSync(dirname(late.path)));

  console.log("\nC. an agent in another program's tab");
  const pinnedAgent = async (code?: string, ready?: string) => {
    const run = await program(code, ready), source = new LaunchPidFile();
    writeFileSync(source.path, `${run.pid}\n`, { mode: 0o600 });
    const tab = new TabAgent("kind", "tab_1", source), before = tab.reference;
    await tab.ready(() => true, () => { throw new Error("closed"); });
    return { run, tab, before, reference: tab.reference! };
  };
  const first = await pinnedAgent();
  check("it has a reference once it is ready, with its tab and its process", first.before === undefined && first.reference.kind === "kind" && first.reference.id.startsWith(`tab_1.${first.run.pid}.`), first.reference);
  const taker = adoptTabAgent("kind", first.reference);
  check("it is taken back by that reference with the same reference, whatever its tab says",
    taker.tab === "tab_1" && taker.agent.reference?.id === first.reference.id && taker.agent.status(() => "exited") === "running");
  await taker.agent.end();
  check("ending it ends its process, which both sides then see",
    taker.agent.status(() => "running") === "exited" && first.tab.status(() => "running") === "exited" && await message(() => first.tab.waitForExit(async () => { throw new Error("asked the tab"); })) === undefined);
  check("one that has ended is not taken back", (await message(() => adoptTabAgent("kind", first.reference)))?.endsWith("has ended") === true);

  const second = await pinnedAgent(STUBBORN), closed: string[] = [];
  const reaped = await reapTabAgent("kind", second.reference, (tab) => { closed.push(tab); throw new Error("the app is closed"); });
  check("it is ended by its reference also when its tab can't be closed, and the answer says so",
    !alive(second.run.pid) && closed.join() === "tab_1" && reaped.outcome === "reaped" && reaped.detail.endsWith("its tab could not be closed: the app is closed"), reaped);
  const again = await reapTabAgent("kind", second.reference, () => { closed.push("asked"); });
  check("one that has ended needs nothing from the tab's program", again.outcome === "reaped" && closed.join() === "tab_1", again);

  const bad = await Promise.all([{ kind: "kind", id: "tab_1" }, { kind: "kind", id: "tab_1.0.5.5.00000000-0000-4000-8000-000000000000" },
    { kind: "kind", id: "tab_1.5.1.5.00000000-0000-4000-8000-000000000000" }, { kind: "other", id: second.reference.id }]
    .map((reference) => message(() => reapTabAgent("kind", reference, () => { closed.push("asked"); }))));
  check("a reference that names no process, the group of every process, or another runtime's, is refused and closes no tab", bad.every((text) => text !== undefined) && closed.join() === "tab_1", bad);

  const lost = new TabAgent("kind", "tab_2", undefined);
  await lost.ready(() => true, () => {});
  check("without a pid file it has no reference, and its tab decides", lost.reference === undefined && lost.status(() => "exited") === "exited" && lost.status(() => "running") === "running");
  const never = new LaunchPidFile(), silent = new TabAgent("kind", "tab_3", never), shut: string[] = [];
  (never as { pin: LaunchPidFile["pin"] }).pin = (open) => LaunchPidFile.prototype.pin.call(never, open, 200) as Promise<PinnedProcess | undefined>;
  check("a launch that can't be pinned has its tab closed and fails", (await message(() => silent.ready(() => true, () => { shut.push("tab_3"); })))?.startsWith("the agent did not start") === true && shut.join() === "tab_3");

  // The OpenCode, Codex, Jcode and Hermes connectors run as such a host, with a server and a terminal page under it.
  console.log("\nD. an agent whose program started another one, which ignores SIGTERM and SIGHUP");
  const hostAgent = async (rest: string) => {
    const child = `require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(`${STUBBORN}; console.log("ready")`)}], { stdio: ["ignore", "pipe", "ignore"] })`;
    const host = await pinnedAgent(`const child = ${child}; ${rest}`, 'child.stdout.once("data", () => console.log(child.pid))');
    started.push(Number(host.run.said));
    return { ...host, child: Number(host.run.said) };
  };
  const reap = (reference: RuntimeReference) => reapTabAgent("kind", reference, () => {});
  const UNPROVED = /^the agent's process \d+ has ended, but its process group \d+ still runs [\d, ]+; group ownership is unproved for absent process \d+; custody retained$/;

  const slow = join(base, "slow"), finishing = await hostAgent(`process.on("SIGTERM", () => setTimeout(() => {
    child.kill("SIGKILL"); child.once("exit", () => { require("node:fs").writeFileSync(${JSON.stringify(slow)}, ""); process.exit(0); });
  }, 5_000))`);
  const finished = await message(() => reap(finishing.reference));
  check("a host that takes 5s to end it, the longest that ours allow themselves, gets that time",
    finished === undefined && existsSync(slow) && !alive(finishing.run.pid) && !alive(finishing.child), { finished, marked: existsSync(slow), child: alive(finishing.child) });

  const stuck = await hostAgent(STUBBORN), killed = await message(() => reap(stuck.reference));
  check("a host that does not end is killed together with it", killed === undefined && !alive(stuck.run.pid) && !alive(stuck.child), { killed, host: alive(stuck.run.pid), child: alive(stuck.child) });

  const leaving = await hostAgent(""), left = await message(() => reap(leaving.reference));
  check("a host that ends and leaves it running is not reported as ended, and what it left is not signalled",
    UNPROVED.test(left ?? "") && !alive(leaving.run.pid) && alive(leaving.child), { left, host: alive(leaving.run.pid), child: alive(leaving.child) });

  const dying = await hostAgent("");
  process.kill(dying.run.pid, "SIGKILL");
  await dying.run.exited;
  let ended = false;
  const waited = dying.tab.waitForExit(async () => { throw new Error("asked the tab"); }).then(() => { ended = true; });
  await new Promise((done) => setTimeout(done, 1_000));
  check("one that died by itself and left it running still counts as running, and is not taken back",
    !ended && dying.tab.status(() => "exited") === "running" && UNPROVED.test((await message(() => adoptTabAgent("kind", dying.reference)))?.replace("kind runtime: ", "") ?? ""),
    { ended, status: dying.tab.status(() => "exited") });
  process.kill(dying.child, "SIGKILL");
  await waited;
  const proved = await reap(dying.reference);
  check("once that has ended too, the agent has", ended && dying.tab.status(() => "running") === "exited" && proved.outcome === "reaped", proved);

  // tmux 3.4 sometimes collects an ended program only when another one of its programs ends. This parent never does.
  if (process.platform === "linux") {
    console.log("\nE. the files of a launch, whose program ended and is not collected by its parent");
    const uncollectedLaunch = async (command: string, args: string[]) => {
      const dirs: string[] = [], note = writeLaunchArtifact(dirs, "cotal-launch-process-", "note", "private");
      const spec = reclaimWithChild({ command, args, env: {}, artifacts: dirs });
      const careless = spawn("/bin/sh", ["-c", 'setsid "$@" & echo $!; exec sleep 600', "careless", spec.command, ...spec.args], { stdio: ["ignore", "pipe", "ignore"], detached: true });
      started.push(careless.pid!);
      const pid = Number(await new Promise<string>((done) => careless.stdout.once("data", (chunk) => done(String(chunk).trim()))));
      started.push(pid);
      await new Promise((done) => setTimeout(done, 1_500));
      return { pid, pinned: pinProcess(pid)!, files: () => existsSync(note), listed: () => readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "")[0] };
    };
    const one = await uncollectedLaunch("/bin/sleep", ["600"]), during = one.files();
    process.kill(one.pid, "SIGKILL");
    await new Promise((done) => setTimeout(done, 5_000));
    check("control: the files stay while the program runs, and after its end it stays listed", one.pinned.group === one.pid && during && one.listed() === "Z", { group: one.pinned.group, pid: one.pid, during, listed: one.listed() });
    check("its files are removed once it has ended, also while its parent doesn't collect it", !one.files());
    check("and nothing of the launch goes on in its group, so the agent is proved to have ended", pinnedProcessState(one.pinned) === "ended", pinnedProcessState(one.pinned));

    // Linux lists a program like an ended one as soon as its main thread has ended, also while another thread goes on.
    const threads = await uncollectedLaunch("python3", ["-I", "-c", "import ctypes, threading, time; threading.Thread(target=time.sleep, args=(600,)).start(); time.sleep(3); ctypes.CDLL(None).pthread_exit(None)"]);
    for (let i = 0; i < 100 && threads.listed() !== "Z"; i++) await new Promise((done) => setTimeout(done, 100));
    await new Promise((done) => setTimeout(done, 4_000));
    const half = { listed: threads.listed(), files: threads.files(), state: pinnedProcessState(threads.pinned) };
    check("while only its main thread has ended, its files stay and it is not proved to have ended", half.listed === "Z" && half.files && half.state !== "ended", half);
    process.kill(threads.pid, "SIGKILL");
    await new Promise((done) => setTimeout(done, 5_000));
    check("and once the rest has ended too, both change", !threads.files() && pinnedProcessState(threads.pinned) === "ended", { files: threads.files(), state: pinnedProcessState(threads.pinned) });

    // Without private files nothing else of the launch runs beside the program, so only its own entry can tell.
    const bare = spawn("python3", ["-I", "-c", "import ctypes, threading, time; threading.Thread(target=time.sleep, args=(600,)).start(); time.sleep(1); ctypes.CDLL(None).pthread_exit(None)"], { stdio: "ignore", detached: true });
    started.push(bare.pid!);
    await new Promise((done) => setTimeout(done, 500));
    const alone = pinProcess(bare.pid!)!, stat = () => { try { return readFileSync(`/proc/${bare.pid}/stat`, "utf8").replace(/^.*\) /s, "")[0]; } catch { return undefined; } };
    for (let i = 0; i < 100 && stat() !== "Z"; i++) await new Promise((done) => setTimeout(done, 100));
    const goesOn = { listed: stat(), state: pinnedProcessState(alone) };
    check("a program launched without private files counts as running, too, while another of its threads goes on", goesOn.listed === "Z" && goesOn.state === "running", goesOn);
    await endPinnedProcess(alone);
    check("and a stop ends it before it says so", stat() === undefined && pinnedProcessState(alone) === "ended", { listed: stat(), state: pinnedProcessState(alone) });
  }
} finally {
  for (const pid of started) try { process.kill(pid, "SIGKILL"); } catch { /* It has ended. */ }
  rmSync(base, { recursive: true, force: true });
}
finish();
