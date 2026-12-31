/**
 * `cotal chat --stdio` waits for the installation's locks before its 10 s budget starts.
 *
 * Every `cotal chat` runs the automatic connector reconcile at dispatch, before the command body:
 * chat is not among the commands that skip it. That reconcile first waits on the installation
 * closure lock (up to 300 s behind another writer, 120 s behind an update) and, when the seed state is
 * not current, on the connector reconcile lock (up to 300 s). Nothing is sent to the Manager while it
 * waits, so a chat started while another cotal command changes the installation spends that time
 * before `chat-session-open` and its 10 s budget even begin.
 *
 * Each cell holds one lock from this process for HOLD_MS, starts `cotal chat general --stdio` against a
 * running static stack, and times it to its first served `send`. It asserts that the chat answered
 * the send no later than WAIT_FLOOR_MS after its start (red today: it waits for the lock), and prints
 * the measured time and the lock wait line the chat printed.
 *
 *  1. The installation closure lock `$COTAL_HOME/.update-closure.lock`, as another writer holds it.
 *  2. The same lock, held once while `send`, a headless `join` and `invoke` start together, each timed
 *     to its result, and `spawn -d` of an absent persona beside them. A spawn loads connectors, so it
 *     must still wait for the lock and say so: that cell is green before and after a fix.
 *  3. The connector reconcile lock `<config>/cotal/seed/reconcile.lock`, as another reconcile holds
 *     it, with the seed stamp moved off this binary's generation so the reconcile is not a no-op (as
 *     right after a self-update).
 *
 * `cotal ext seed` seeds the sandboxed store first, and a control run with no lock held shows the same
 * chat answering at once. Runs the built binary in a sandboxed COTAL_HOME, XDG_CONFIG_HOME and project
 * root, with the seed enabled for the commands under test (COTAL_ALLOW_CHECKOUT_SEED=1) and disabled
 * for the stack. Needs `nats-server` on PATH.
 *
 * Run: pnpm smoke:chat-install-lock-wait
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { assertSmokeSandboxDown, createSuite, freePort, killAndAwaitExit, recordSmokeSandbox } from "@cotal-ai/smoke-kit";

const WT = resolve(import.meta.dirname, "..", "..", "..");
const BIN = join(WT, "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}

/** How long each cell holds its lock. */
const HOLD_MS = 20_000;
/** A chat that answered later than this after its start waited for the lock. */
const WAIT_FLOOR_MS = 15_000;
/** A chat that answers within this, with no lock held, shows the stack itself is not slow. */
const CONTROL_MS = 15_000;

const PORT = await freePort();
const home = mkdtempSync(join(tmpdir(), "cotal-chatlock-home-"));
const root = mkdtempSync(join(tmpdir(), "cotal-chatlock-root-"));
const configDir = join(home, "xdg");
const anchor = recordSmokeSandbox({ root, cotalHome: home, xdgConfigHome: configDir });
const base = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: configDir, COTAL_TELEMETRY: "off", DO_NOT_TRACK: "1" };
/** The stack and fixture commands never seed. */
const stackEnv = { ...base, COTAL_SKIP_CONNECTOR_SEED: "1" };
/** The chat under test seeds as an installed CLI would, sandboxed to this XDG_CONFIG_HOME. */
const chatEnv = { ...base, COTAL_ALLOW_CHECKOUT_SEED: "1" };
const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cli = (env: NodeJS.ProcessEnv, ...args: string[]) => {
  const options = { cwd: root, env, encoding: "utf8" as const, timeout: 300_000 };
  assertSmokeSandboxDown(anchor, args, options);
  return spawnSync(process.execPath, [BIN, ...args], options);
};

process.env.COTAL_HOME = home;
process.env.XDG_CONFIG_HOME = configDir;
const { acquireLock } = await import("@cotal-ai/workspace");

/** Start `cotal chat general --stdio`, send one message, and time it to the send's result. */
async function timedChat(name: string): Promise<{ ms: number; served: boolean; stderr: string; exit: number | null }> {
  const started = performance.now();
  const child = spawn(process.execPath, [BIN, "chat", "general", "--stdio", "--name", name], { cwd: root, env: chatEnv, stdio: ["pipe", "pipe", "pipe"] });
  let out = "", stderr = "";
  child.stdout.on("data", (b: Buffer) => { out += b.toString(); });
  child.stderr.on("data", (b: Buffer) => { stderr += b.toString(); });
  child.stdin.write(`${JSON.stringify({ schemaVersion: 1, type: "send", id: "s1", channel: "general", text: `lock probe ${name}` })}\n`);
  const answered = () => out.split("\n").filter(Boolean).some((line) => {
    try { const r = JSON.parse(line) as { type?: string; id?: string; outcome?: string }; return r.type === "result" && r.id === "s1" && (r.outcome === "ok" || r.outcome === "stored"); }
    catch { return false; }
  });
  for (let i = 0; i < 900 && child.exitCode === null && !answered(); i++) await sleep(100);
  const ms = performance.now() - started;
  const served = answered();
  child.stdin.end();
  await Promise.race([new Promise((r) => child.once("close", r)), sleep(40_000)]);
  if (child.exitCode === null) await killAndAwaitExit(child, "SIGTERM");
  return { ms, served, stderr, exit: child.exitCode };
}

/** Start `cotal <args>` and time it until `done` holds for its output or it exits. A process still
 *  running then, such as a headless join, is stopped. */
async function timedRun(args: string[], done: (out: string) => boolean): Promise<{ ms: number; done: boolean; out: string; stderr: string; exit: number | null }> {
  const started = performance.now();
  const child = spawn(process.execPath, [BIN, ...args], { cwd: root, env: chatEnv, stdio: ["ignore", "pipe", "pipe"] });
  let out = "", stderr = "";
  child.stdout.on("data", (b: Buffer) => { out += b.toString(); });
  child.stderr.on("data", (b: Buffer) => { stderr += b.toString(); });
  for (let i = 0; i < 900 && child.exitCode === null && !done(out); i++) await sleep(100);
  const ms = performance.now() - started;
  const reached = done(out) || child.exitCode === 0;
  if (child.exitCode === null) await killAndAwaitExit(child, "SIGTERM");
  return { ms, done: reached, out, stderr, exit: child.exitCode };
}

const waitLine = (stderr: string) => stderr.split("\n").find((line) => /waiting for|held by a live process/.test(line))?.trim() ?? "none printed";

try {
  const space = "chat-lock";
  check("the fixture space is prepared", cli(stackEnv, "space", "create", space, "--json").status === 0);
  const up = cli(stackEnv, "up", "--space", space, "--detach", "--server", `nats://127.0.0.1:${PORT}`);
  check("up --detach starts the static stack", up.status === 0, `${up.stdout}${up.stderr}`.slice(-800));
  let answered = false;
  for (let i = 0; i < 15 && !answered; i++) {
    answered = cli(stackEnv, "ps").status === 0;
    if (!answered) await sleep(2000);
  }
  check("the detached manager answers", answered);
  check("general is a durable channel", cli(stackEnv, "channel", "set", "general", "--delivery", "durable").status === 0);

  // The explicit reconcile seeds the sandboxed store, which cell 3 moves off this generation; a chat
  // seeds nothing once it skips the reconcile. The control run then shows a chat with no lock held
  // answering promptly, so the cells below measure the lock and not the stack.
  const seeded = cli(chatEnv, "ext", "seed");
  check("ext seed seeds the sandboxed store", seeded.status === 0 && existsSync(join(configDir, "cotal", "seed", "stamp.json")), `${seeded.stdout}${seeded.stderr}`.slice(-800));
  const control = await timedChat("control");
  console.log(`control: chat ${Math.round(control.ms)} ms (served ${control.served})`);
  check(`control: with no lock held a chat answers its first send within ${CONTROL_MS} ms`, control.served && control.ms < CONTROL_MS,
    { ms: Math.round(control.ms), exit: control.exit, stderr: control.stderr.slice(-600) });

  console.log("1. the installation closure lock held by another writer");
  {
    const lock = acquireLock(join(home, ".update-closure.lock"), { label: "fixture closure writer", waitMs: 0 });
    const release = setTimeout(() => lock.release(), HOLD_MS);
    try {
      const r = await timedChat("closure");
      console.log(`cell 1: held ${HOLD_MS} ms, chat answered its first send after ${Math.round(r.ms)} ms (served ${r.served}); its wait line: ${waitLine(r.stderr)}`);
      check(`a chat started while the installation lock is held answers its first send within ${WAIT_FLOOR_MS} ms`, r.served && r.ms < WAIT_FLOOR_MS,
        { ms: Math.round(r.ms), served: r.served, wait: waitLine(r.stderr) });
    } finally {
      clearTimeout(release);
      try { lock.release(); } catch { /* released by the timer */ }
    }
  }

  console.log("2. send, join and invoke, and a spawn that must still wait, while the installation lock is held");
  {
    const lock = acquireLock(join(home, ".update-closure.lock"), { label: "fixture closure writer", waitMs: 0 });
    const release = setTimeout(() => lock.release(), HOLD_MS);
    try {
      const untilExit = () => false;
      const [sent, joined, invoked, spawned] = await Promise.all([
        timedRun(["send", "-c", "general", "lock probe send", "--space", space], untilExit),
        timedRun(["join", "--space", space, "--name", "lock-join", "--channel", "general"], (out) => out.includes("holding presence")),
        timedRun(["invoke", "manager", "status", "--space", space, "--json"], untilExit),
        timedRun(["spawn", "lock-probe-absent", "-d", "--space", space, "--json"], untilExit),
      ]);
      for (const [name, r] of [["send", sent], ["join", joined], ["invoke", invoked]] as const) {
        console.log(`cell 2 ${name}: held ${HOLD_MS} ms, done after ${Math.round(r.ms)} ms (done ${r.done}, exit ${r.exit}); its wait line: ${waitLine(r.stderr)}`);
        check(`${name} started while the installation lock is held completes within ${WAIT_FLOOR_MS} ms`, r.done && r.ms < WAIT_FLOOR_MS,
          { ms: Math.round(r.ms), exit: r.exit, wait: waitLine(r.stderr), stderr: r.stderr.slice(-600) });
      }
      console.log(`cell 2 spawn: held ${HOLD_MS} ms, ended after ${Math.round(spawned.ms)} ms (exit ${spawned.exit}); its wait line: ${waitLine(spawned.stderr)}`);
      check("spawn -d, which loads connectors, still waits for the held installation lock and says so",
        spawned.ms >= WAIT_FLOOR_MS && /waiting for another cotal command \(pid \d+\) to finish changing this installation/.test(spawned.stderr),
        { ms: Math.round(spawned.ms), exit: spawned.exit, stderr: spawned.stderr.slice(-600) });
    } finally {
      clearTimeout(release);
      try { lock.release(); } catch { /* released by the timer */ }
    }
  }

  console.log("3. the connector reconcile lock held by another reconcile, the seed stamp off this generation");
  {
    const stampPath = join(configDir, "cotal", "seed", "stamp.json");
    const stamp = readFileSync(stampPath, "utf8");
    const current = (JSON.parse(stamp) as { generation: string }).generation;
    const [major, minor, patch] = current.split(/[.+-]/).map(Number);
    writeFileSync(stampPath, JSON.stringify({ ...JSON.parse(stamp), generation: `${major}.${minor}.${Math.max(0, patch - 1)}` }));
    mkdirSync(join(configDir, "cotal", "seed"), { recursive: true });
    const lock = acquireLock(join(configDir, "cotal", "seed", "reconcile.lock"), { label: "fixture connector reconcile", waitMs: 0 });
    const release = setTimeout(() => lock.release(), HOLD_MS);
    try {
      const r = await timedChat("reconcile");
      console.log(`cell 3: held ${HOLD_MS} ms, chat answered its first send after ${Math.round(r.ms)} ms (served ${r.served}); its wait line: ${waitLine(r.stderr)}`);
      check(`a chat started while another connector reconcile holds its lock answers its first send within ${WAIT_FLOOR_MS} ms`, r.served && r.ms < WAIT_FLOOR_MS,
        { ms: Math.round(r.ms), served: r.served, wait: waitLine(r.stderr), stderr: r.stderr.slice(-600) });
    } finally {
      clearTimeout(release);
      try { lock.release(); } catch { /* released by the timer */ }
    }
  }
} finally {
  const down = cli(stackEnv, "down", "--yes");
  check("down stops the stack", down.status === 0, `${down.stdout}${down.stderr}`.slice(-600));
  rmSync(home, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
  finish();
}
