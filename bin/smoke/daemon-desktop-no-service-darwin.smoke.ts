/** On a Mac, a refused status read marks installed false only when launchd, the LaunchAgent file, the receipt, the locks and the unfinished changes all show no service. */
import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { darwinLaunchdJob } from "@cotal-ai/seat";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { runDesktopBridge } from "../daemon/desktop.js";
import type { DaemonPaths } from "../daemon/endpoint.js";
import { launchAgentLabel } from "../daemon/install-darwin.js";
import { writeReceipt } from "../daemon/install-receipt.js";

if (process.platform !== "darwin") skipSuite("daemon-desktop-no-service-darwin: macOS launchd only");
const root = realpathSync(mkdtempSync(join(tmpdir(), "cns-")));
const agents = join(root, "Library", "LaunchAgents"), domain = `gui/${process.getuid!()}`;
const savedHome = process.env.HOME;
// os.homedir() reads HOME, so the LaunchAgent file is looked for here and never in the account's own Library.
process.env.HOME = root;
// The shipped lock, loaded in a child that holds it: acquireLock from @cotal-ai/core, as install.ts takes its locks.
const core = import.meta.resolve("@cotal-ai/core");
const loadedLabels = new Set<string>();

interface Target { readonly home: string; readonly paths: DaemonPaths; readonly label: string; readonly plist: string }

/** A daemon home of its own, whose runtime folder does not exist, so no daemon answers and every read is NOT_RUNNING. Its label is
 *  the one install derives for this home, so no real Cotal job or file is read or changed. */
function target(name: string): Target {
  const home = join(root, name), state = join(home, "daemon"), dir = join(home, "rt"), label = launchAgentLabel(home);
  mkdirSync(state, { recursive: true, mode: 0o700 });
  return { home, label, plist: join(agents, `${label}.plist`), paths: { dir, socket: join(dir, "daemon.sock"), state, lock: join(state, "daemon.lock") } };
}

/** One request through the bridge: its refusal's code and detail. */
async function ask(op: "status" | "name", { paths, home }: Target): Promise<{ code?: string; detail?: unknown }> {
  const output = new PassThrough();
  let text = "";
  output.on("data", chunk => { text += String(chunk); });
  await runDesktopBridge({ version: "0.0.0", resolveTarget: () => ({ paths, home }), input: Readable.from([`${JSON.stringify({ op })}\n`]), output });
  const frames = text.trim().split("\n").map(line => JSON.parse(line) as { ok?: boolean; error?: { code?: string; detail?: unknown } });
  assert.equal(frames.length, 1, "one reply");
  assert.equal(frames[0]!.ok, false);
  return { code: frames[0]!.error?.code, detail: frames[0]!.error?.detail };
}
const none = { code: "NOT_RUNNING", detail: { installed: false } }, unmarked = { code: "NOT_RUNNING", detail: undefined };

/** launchd learns the job from a file outside LaunchAgents, so only launchd can show it. The job never starts. */
function load(label: string): void {
  const file = join(root, `${label}.plist`);
  writeFileSync(file, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>Label</key><string>${label}</string><key>ProgramArguments</key><array><string>/usr/bin/true</string></array></dict></plist>
`, { mode: 0o600 });
  execFileSync("/bin/launchctl", ["bootstrap", domain, file]);
  loadedLabels.add(label);
}
async function unload(label: string): Promise<void> {
  execFileSync("/bin/launchctl", ["bootout", `${domain}/${label}`]);
  for (let i = 0; darwinLaunchdJob(label).state !== "absent"; i++) {
    assert.ok(i < 100, "launchd forgets the job within 10 seconds");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  loadedLabels.delete(label);
}

/** A child that takes `path` with the shipped acquireLock and holds it until it is killed. Resolves once the lock is held. */
async function holdLock(path: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--input-type=module", "-e",
    `const { acquireLock } = await import(${JSON.stringify(core)}); acquireLock(${JSON.stringify(path)}, { waitMs: 0 }); console.log("held"); setInterval(() => {}, 1000);`],
  { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>((resolve, reject) => {
    child.stdout!.on("data", chunk => { if (String(chunk).includes("held")) resolve(); });
    child.once("exit", code => reject(new Error(`the lock holder exited ${code}`)));
  });
  return child;
}
async function stop(child: ChildProcess): Promise<void> {
  const exited = new Promise<void>(resolve => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

let passed = 0, failed = 0;
async function cell(name: string, run: () => Promise<void>): Promise<void> {
  try { await run(); passed++; console.log(`ok - ${name}`); }
  catch (error) { failed++; console.log(`not ok - ${name}: ${(error as Error).message}`); }
}

try {
  await cell("a Mac with no LaunchAgents folder and nothing set up is marked, and the read writes nothing", async () => {
    const t = target("none");
    assert.equal(existsSync(agents), false, "premise: no LaunchAgents folder");
    assert.deepEqual(await ask("status", t), none);
    assert.deepEqual(readdirSync(t.home), ["daemon"], "no runtime folder is made");
    assert.deepEqual(readdirSync(t.paths.state), [], "no lock or record is left");
    assert.equal(existsSync(agents), false);
    assert.deepEqual(await ask("name", t), unmarked, "a read that is not a status read carries no mark");
  });
  mkdirSync(agents, { recursive: true, mode: 0o700 });
  await cell("a recorded service is installed, not missing", async () => {
    const t = target("recorded");
    assert.deepEqual(await ask("status", t), none, "control: before the record");
    writeReceipt(t.paths, { v: 1, mechanism: "launchd-agent", unit: t.label, unitPath: t.plist, unitSha256: "0".repeat(64), installedAt: "2026-12-01T00:00:00.000Z" });
    assert.deepEqual(await ask("status", t), { code: "NOT_RUNNING", detail: { installed: true } });
  });
  await cell("a LaunchAgent file with no record gives no mark", async () => {
    const t = target("file");
    writeFileSync(t.plist, "<plist/>\n", { mode: 0o600 });
    assert.equal(darwinLaunchdJob(t.label).state, "absent", "premise: launchd does not know it");
    assert.deepEqual(await ask("status", t), unmarked);
    rmSync(t.plist);
    assert.deepEqual(await ask("status", t), none, "control: without the file");
  });
  await cell("a job only launchd knows gives no mark", async () => {
    const t = target("job");
    load(t.label);
    assert.equal(darwinLaunchdJob(t.label).state, "loaded", "premise: launchd knows it");
    assert.equal(existsSync(t.plist), false, "premise: no file at install's path");
    assert.deepEqual(await ask("status", t), unmarked);
    await unload(t.label);
    assert.deepEqual(await ask("status", t), none, "control: after launchd forgot it");
  });
  await cell("a LaunchAgents folder that cannot be read gives no mark", async () => {
    const t = target("folder");
    chmodSync(agents, 0o000);
    try { assert.deepEqual(await ask("status", t), unmarked); }
    finally { chmodSync(agents, 0o700); }
    assert.deepEqual(await ask("status", t), none, "control: readable again");
  });
  await cell("a service change in progress gives no mark, and a lock its holder left behind does not count", async () => {
    const t = target("lock"), lock = join(t.paths.state, "service-repair.lock");
    const holder = await holdLock(lock);
    try { assert.deepEqual(await ask("status", t), unmarked); }
    finally { await stop(holder); }
    assert.ok(existsSync(lock), "premise: the dead holder's lock file is still there");
    assert.deepEqual(await ask("status", t), none);
  });
  await cell("an unfinished removal gives no mark", async () => {
    const t = target("removal"), journal = join(t.paths.state, "service-removal.json");
    writeFileSync(journal, "{}\n", { mode: 0o600 });
    assert.deepEqual(await ask("status", t), unmarked);
    rmSync(journal);
    assert.deepEqual(await ask("status", t), none, "control: without it");
  });
} finally {
  for (const label of loadedLabels) try { execFileSync("/bin/launchctl", ["bootout", `${domain}/${label}`]); } catch { /* launchd already forgot it */ }
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  rmSync(root, { recursive: true, force: true });
}
emitSentinel({ passed, failed });
assert.deepEqual({ passed, failed }, { passed: 7, failed: 0 });
