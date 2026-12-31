import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statfsSync, statSync, writeFileSync, writeSync } from "node:fs";
import { connect } from "node:net";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { smokeTelemetryOff } from "../../packages/smoke-kit/src/telemetry-env.mjs";

assert.equal(process.pid, 1, "the fixture must own its disposable PID namespace");
const disk = process.argv[2];
const home = join(disk, "home");
Object.assign(process.env, {
  HOME: home, COTAL_HOME: home, TMPDIR: join(disk, "tmp"),
  XDG_RUNTIME_DIR: join(disk, "run"), XDG_CONFIG_HOME: join(disk, "config"),
  COTAL_SKIP_CONNECTOR_SEED: "1", ...smokeTelemetryOff,
});
for (const key of ["TMPDIR", "XDG_RUNTIME_DIR", "XDG_CONFIG_HOME"]) mkdirSync(process.env[key], { mode: 0o700 });
process.chdir(home);
const { meshFile, spaceSegment } = await import("@cotal-ai/workspace");

const socket = join(disk, "run/cotal/daemon.sock");
const records = join(home, "daemon");
const nameFile = join(records, "computer-name.json");
assert.notEqual(statSync(home).dev, statSync(records).dev, "name and settings must live on separate mounts");
const cli = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const atomicMessage = "The disk is full, so this change wasn't saved. Free up space on this computer, then try again.";
const multiMessage = "The disk is full, so Cotal can't tell whether this change was saved. Free up space on this computer, then try again.";
const cacheFile = join(home, "update-check.json");
const checkedAt = Date.now();
writeFileSync(cacheFile, JSON.stringify({ v: 1, latest: "0.0.1", checkedAt, attemptedAt: checkedAt, firstSeenAt: checkedAt }), { mode: 0o600, flag: "wx" });
writeFileSync(join(home, "update-settings.json"), JSON.stringify({ v: 1, auto: false, notify: false }), { mode: 0o600, flag: "wx" });
const daemon = spawn(process.execPath, [cli, "daemon", "serve"], { stdio: ["ignore", "inherit", "inherit"] });
let exited = false;
daemon.once("exit", () => { exited = true; });

function frame(op, fields = {}, timeout = 8000) {
  return new Promise((resolve, reject) => {
    const client = connect(socket);
    const timer = setTimeout(() => finish(new Error(`timed out waiting for ${op} reply`)), timeout);
    let text = "";
    function finish(error, reply) {
      clearTimeout(timer);
      client.destroy();
      if (error) reject(error);
      else resolve(reply);
    }
    client.setEncoding("utf8");
    client.on("connect", () => client.write(JSON.stringify({ v: 1, id: "probe", op, ...fields }) + "\n"));
    client.on("error", finish);
    client.on("end", () => finish(new Error(`socket ended without a ${op} reply`)));
    client.on("data", chunk => {
      text += chunk;
      if (!text.includes("\n")) return;
      try {
        const reply = JSON.parse(text.split("\n")[0]);
        assert.equal(reply.v, 1);
        assert.equal(reply.id, "probe");
        assert.equal(typeof reply.ok, "boolean");
        finish(null, reply);
      } catch (error) { finish(error); }
    });
  });
}

async function status(timeout) {
  const reply = await frame("status", {}, timeout);
  assert.equal(reply.ok, true, JSON.stringify(reply));
  assert.equal(reply.result.pid, daemon.pid, "same daemon is still answering");
  return reply.result;
}

async function waitReady() {
  const deadline = Date.now() + 30_000;
  let last;
  while (!exited && Date.now() < deadline) {
    try { await status(Math.min(1000, deadline - Date.now())); return; }
    catch (error) { last = error; }
    await delay(150);
  }
  throw new Error("daemon never became ready", { cause: last });
}

function run(args, expected, message) {
  const result = spawnSync(process.execPath, [cli, "daemon", ...args], { encoding: "utf8", timeout: 12_000, killSignal: "SIGKILL" });
  if (result.error) throw result.error;
  const out = result.stdout + result.stderr;
  assert.equal(result.status, expected, out);
  if (typeof message === "string") assert.ok(out.includes(message), out);
  else if (message) assert.match(out, message);
  return result.stdout;
}

function exhaust(mount) {
  const fill = join(mount, "fill");
  const fd = openSync(fill, "wx", 0o600);
  try {
    const { blocks, bsize } = statfsSync(mount);
    const page = Buffer.alloc(bsize);
    assert.throws(() => {
      for (let i = 0; i <= blocks; i++) writeSync(fd, page);
    }, { code: "ENOSPC" });
    assert.equal(statfsSync(mount).bavail, 0);
  } finally { closeSync(fd); }
  return fill;
}

function exhaustInodes() {
  const dir = join(records, "inodes");
  mkdirSync(dir);
  const { files } = statfsSync(records);
  assert.throws(() => {
    for (let i = 0; i <= files; i++) closeSync(openSync(join(dir, String(i)), "wx", 0o600));
  }, { code: "ENOSPC" });
  const space = statfsSync(records);
  assert.equal(space.ffree, 0);
  assert.ok(space.bfree > 0, "inode exhaustion leaves free blocks");
  return dir;
}

function snapshot(file) {
  const files = readdirSync(dirname(file)).filter(name => name.startsWith(basename(file))).sort();
  return { bytes: readFileSync(file), files };
}

async function nameCell() {
  const file = nameFile;
  run(["name", "before-full"], 0);
  const before = snapshot(file);
  const fill = exhaust(records);
  run(["name", "probe-disk-full"], 5, atomicMessage);
  run(["name", "bad\nname"], 1);
  assert.deepEqual(snapshot(file), before);
  assert.equal((await status()).diskFull, true);
  run(["status"], 0, /\bDisk:\s+full\. Free up space on this computer\. Cotal continues by itself once there is room\./);
  assert.equal((await status()).diskFull, true);
  rmSync(fill);
  assert.equal((await status()).diskFull, undefined, "status recheck recovers before any new mutation");
  run(["name", "after-free"], 0);
  assert.match(readFileSync(file, "utf8"), /after-free/);
  console.log("  ✓ name exits, status row and read recovery");
}

async function settingsCell() {
  const file = join(home, "update-settings.json");
  const settings = (value) => ({ v: 1, auto: value, notify: value });
  const update = (value) => frame("update-settings", { auto: value, notify: value });
  assert.equal((await update(false)).ok, true);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), settings(false));
  const before = snapshot(file);
  assert.deepEqual(before.files, ["update-settings.json"]);
  const fill = exhaust(disk);
  assert.deepEqual(await update(true), { v: 1, id: "probe", ok: false, error: { code: "OPERATION_FAILED", message: atomicMessage } });
  assert.deepEqual(snapshot(file), before, "failed dual-field update preserves bytes and record count");
  assert.equal((await status()).diskFull, true);
  const rename = await frame("name", { name: "healthy-mount" });
  assert.equal(rename.ok, true, JSON.stringify(rename));
  assert.match(readFileSync(nameFile, "utf8"), /healthy-mount/);
  assert.equal(rename.result.diskFull, true, "a name write on another mount must not clear the settings failure");
  assert.deepEqual(snapshot(file), before);
  rmSync(fill);
  const retry = await update(true);
  assert.equal(retry.ok, true, JSON.stringify(retry));
  assert.equal(retry.result.diskFull, undefined, "successful write clears disk-full state");
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), settings(true));
  assert.deepEqual(snapshot(file).files, before.files);
  const appFill = exhaust(disk);
  const app = spawnSync(process.execPath, [cli, "daemon", "desktop"], { input: '{"op":"update-settings","auto":false}\n', encoding: "utf8", timeout: 12_000, killSignal: "SIGKILL" });
  rmSync(appFill);
  assert.equal(app.status, 0, app.stdout + app.stderr);
  const shown = JSON.parse(app.stdout.trim());
  assert.equal(shown.ok, false, app.stdout);
  assert.equal(shown.error.message, atomicMessage, "the app shows the disk-full guidance, not the generic failure");
  assert.equal(shown.error.remedy, undefined);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), settings(true));
  assert.equal((await status()).diskFull, undefined);
  console.log("  ✓ dual-field settings refusal survives a healthy name write, preserves bytes and count, recovers, and reaches the app as disk-full guidance");
}

async function cachedUpdateCell() {
  const { acquireLock } = await import("@cotal-ai/core");
  const lock = join(home, "update-check.lock");
  const checkUpdate = async () => {
    const reply = await frame("update-check");
    assert.equal(reply.ok, true, JSON.stringify(reply));
    return reply.result;
  };
  const cached = snapshot(cacheFile);
  const before = await checkUpdate();
  assert.equal(before.diskFull, undefined);
  assert.equal(before.update.latest, "0.0.1");
  assert.equal(before.update.lastCheck, new Date(checkedAt).toISOString());
  const fill = exhaust(disk);
  try {
    assert.throws(() => acquireLock(lock, { label: "update check", waitMs: 0 }), { code: "ENOSPC" });
    const full = await checkUpdate();
    assert.equal(full.pid, daemon.pid);
    assert.equal(full.diskFull, true);
    assert.deepEqual(full.update, before.update);
    assert.deepEqual(snapshot(cacheFile), cached);
    const plain = run(["status", "--plain"], 0);
    assert.equal([...plain.matchAll(/^\s*Disk:\s+full\. Free up space on this computer\. Cotal continues by itself once there is room\.$/gm)].length, 1, plain);
  } finally { rmSync(fill); }
  assert.equal((await status()).diskFull, undefined);
  assert.deepEqual(snapshot(cacheFile), cached);
  console.log("  ✓ daemon update check returns its cached result on real lock ENOSPC and the same daemon shows the Disk row");
}

async function managerCell() {
  const space = "disk-full-smoke";
  const idp = "https://idp.example.invalid";
  const registration = meshFile(space);
  mkdirSync(dirname(registration), { mode: 0o700 });
  writeFileSync(registration, JSON.stringify({ space, root: home, server: "nats://127.0.0.1:1", mode: "user", origin: "manual", ts: new Date().toISOString(), userAuth: {
    provider: "cotal", remote: true, idp: { url: idp, issuer: idp, audience: idp }, endpoints: { url: idp },
  } }), { mode: 0o600, flag: "wx" });
  const start = () => frame("manager-start", { space });
  const file = join(records, spaceSegment(space), "manager-refusal.json");
  const expectSignInRefusal = reply => {
    assert.equal(reply.ok, true, JSON.stringify(reply));
    assert.equal(reply.result.state, "refused");
    assert.equal(reply.result.startupFailure, "sign-in-required");
    assert.match(reply.result.reason, /has no sign-in for this space's provider/);
    const saved = JSON.parse(readFileSync(file, "utf8"));
    assert.equal(saved.reason, reply.result.reason);
    assert.equal(saved.startupFailure, "sign-in-required");
  };
  expectSignInRefusal(await start());
  const before = snapshot(file);
  const inode = statSync(file).ino;
  const inodes = exhaustInodes();
  assert.deepEqual(await start(), { v: 1, id: "probe", ok: false, error: { code: "OPERATION_FAILED", message: multiMessage } });
  const { managerViaDaemon } = await import("../dist/daemon/client.js");
  const { daemonPaths } = await import("../dist/daemon/endpoint.js");
  await assert.rejects(managerViaDaemon({ paths: daemonPaths() }, { op: "manager-start", space }), error => {
    assert.match(error.message, /OPERATION_FAILED The disk is full/);
    assert.equal(error.remedy, undefined);
    assert.doesNotMatch(JSON.stringify(error), /inspect the daemon's hosting records|run the same command/);
    return true;
  });
  assert.deepEqual(snapshot(file), before);
  assert.equal((await status()).diskFull, true, "free blocks do not clear inode exhaustion");
  const json = JSON.parse(run(["status", "--json"], 0)).result;
  assert.equal(json.pid, daemon.pid);
  assert.equal(json.diskFull, true);
  assert.deepEqual(json.managers.map(({ space, state, startupFailure }) => [space, state, startupFailure]), [[space, "refused", "sign-in-required"]]);
  const plain = run(["status", "--plain"], 0);
  assert.equal([...plain.matchAll(/^\s*Disk:\s+full\. Free up space on this computer\. Cotal continues by itself once there is room\.$/gm)].length, 1, plain);
  assert.equal([...plain.matchAll(/^Manager: disk-full-smoke$/gm)].length, 1, plain);
  assert.match(plain, /Last observed state:\s+refused/);
  assert.match(plain, /Last refusal:\s+the daemon has no sign-in for this space's provider/);
  assert.match(plain, /Next:\s+.*daemon login/);
  rmSync(inodes, { recursive: true });
  expectSignInRefusal(await start());
  assert.notEqual(statSync(file).ino, inode, "retry published a new refusal record");
  const recovered = JSON.parse(run(["status", "--json"], 0)).result;
  assert.equal(recovered.pid, daemon.pid);
  assert.equal(recovered.diskFull, undefined);
  assert.equal(recovered.managers[0].startupFailure, "sign-in-required");
  console.log("  ✓ inode ENOSPC keeps the Disk row and typed Manager refusal together, then the same daemon recovers");
}

async function accountCleanupCell() {
  const { createAccountReconciler } = await import("../dist/daemon/account-reconcile.js");
  const { createServiceConnections } = await import("../dist/daemon/service.js");
  const { createHostedManagers } = await import("../dist/daemon/manager.js");
  const { createDiskFullState, diskFullRefusal } = await import("../dist/daemon/disk-state.js");
  const { writeManagerCleanup, managerCleanupFile } = await import("../dist/daemon/manager-cleanup.js");
  const { workspaceSecretStore } = await import("@cotal-ai/workspace");
  const space = "disk-full-cleanup", ownerKey = "private-fixture-owner";
  const issuer = "https://idp.example.invalid";
  const identity = { idpUrl: `${issuer}/api/auth`, issuer, sub: "disk-full-owner" };
  const saved = join(records, "account-spaces.json");
  writeFileSync(saved, JSON.stringify({ v: 1, spaces: { [space]: { owner: ownerKey, id: "fixture-binding", revision: 1 } } }), { mode: 0o600, flag: "wx" });
  writeManagerCleanup(home, { version: 1, space, provider: "fixture", root: home, storeIdentity: workspaceSecretStore(home).identity, instanceId: "cotalfixtureinstance00000000", phase: "hosted" });
  const cleanup = managerCleanupFile(home, space), prior = snapshot(cleanup), custody = snapshot(saved);
  const observed = [];
  const state = createDiskFullState(() => {});
  const services = createServiceConnections(home);
  const managers = createHostedManagers(home, "0.0.0", undefined, undefined, { failed(error, folder) { observed.push({ error, folder }); state.observe(error, folder); } });
  const account = createAccountReconciler(home, services, managers, state.observe);
  const inodes = exhaustInodes();
  try {
    await account.apply({ ...identity, ownerKey }, { v: 1, account: identity, spaces: [] }, 2, {});
    assert.match(account.view().find(row => row.space === space).lastRefusal, /disconnect refused/);
    assert.ok(observed.some(({ error, folder }) => error.code === "ENOSPC" && folder === dirname(cleanup)), "Manager cleanup observes the actual refused write before account code catches it");
    assert.equal(state.full(), true);
    assert.deepEqual(snapshot(cleanup), prior);
    assert.deepEqual(snapshot(saved), custody);
    assert.equal(diskFullRefusal("service-status").message, "Cotal couldn't complete this because the disk is full. Free up space on this computer, then try again.");
  } finally {
    rmSync(inodes, { recursive: true });
    await managers.close();
    await services.close();
  }
  state.recheck();
  assert.equal(state.full(), false);
  console.log("  ✓ account withdrawal keeps the cleanup and custody records, observes native ENOSPC and clears after free space");
}

async function handoffAndMountCell() {
  const { createDiskFullState } = await import("../dist/daemon/disk-state.js");
  const { updateHandoffRefusal } = await import("../dist/daemon/auto-update.js");
  const { writeSecretFileCreateOnly } = await import("@cotal-ai/core");
  const source = join(records, "handoff-source"), mounted = join(disk, "handoff-mount");
  mkdirSync(source, { mode: 0o700 });
  mkdirSync(mounted, { mode: 0o700 });
  const mount = (command, args) => {
    const result = spawnSync(command, args, { encoding: "utf8", timeout: 5000 });
    assert.equal(result.status, 0, result.stderr || String(result.error));
  };
  mount("mount", ["--bind", source, mounted]);
  const inodes = exhaustInodes();
  const state = createDiskFullState(() => {});
  const handoff = join(mounted, "cotal-update-private.xml");
  assert.throws(() => writeSecretFileCreateOnly(handoff, "task source"), error => {
    assert.equal(error.code, "ENOSPC");
    assert.equal(dirname(error.path), mounted);
    assert.match(basename(error.path), /^\.cotal-create\..*\.tmp$/);
    assert.ok(error.message.includes(error.path));
    state.observe(error, mounted);
    for (const platform of ["Windows", "launchd"]) assert.equal(updateHandoffRefusal(platform, error), "The automatic update could not start because the disk is full. Free up space on this computer.");
    return true;
  });
  assert.equal(state.full(), true);
  const device = statSync(mounted).dev;
  mount("umount", [mounted]);
  assert.notEqual(statSync(mounted).dev, device);
  state.recheck();
  assert.equal(state.full(), true, "probe cannot clear on the underlying healthy filesystem");
  writeFileSync(handoff, "healthy replacement");
  state.wrote(mounted);
  assert.equal(state.full(), true, "a successful write to the same path on another device cannot clear");
  rmSync(handoff);
  mount("mount", ["--bind", source, mounted]);
  rmSync(inodes, { recursive: true });
  assert.equal(statSync(mounted).dev, device);
  state.recheck();
  assert.equal(state.full(), false);
  mount("umount", [mounted]);
  console.log("  ✓ real handoff source error carries its path but the Updates copy omits it; only the original device can clear");
}

await waitReady();

/** A private tmpfs for one native log, so filling it fills nothing else. */
function logVolume(name) {
  const mount = join(disk, name);
  mkdirSync(mount, { mode: 0o700 });
  const result = spawnSync("mount", ["-t", "tmpfs", "-o", "size=1m,mode=0700", "tmpfs", mount], { encoding: "utf8", timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  return mount;
}

function nativeLogCell() {
  const state = logVolume("native-log");
  const logger = new URL("../dist/daemon/native-log.js", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { closeSync, openSync, readFileSync, rmSync, statfsSync, writeSync } from "node:fs";
    import { join } from "node:path";
    const { captureNativeDaemonOutput } = await import(${JSON.stringify(logger)});
    const [state] = process.argv.slice(1);
    const log = join(state, "daemon.log"), fill = join(state, "fill");
    captureNativeDaemonOutput(state);
    process.stderr.write("before-full\\n");
    const fd = openSync(fill, "wx", 0o600);
    const page = Buffer.alloc(statfsSync(state).bsize);
    try { for (;;) writeSync(fd, page); } catch (error) { if (error.code !== "ENOSPC") throw error; } finally { closeSync(fd); }
    for (let i = 0; i < 3; i++) process.stderr.write("while-full " + i + " " + "y".repeat(8192) + "\\n");
    writeSync(1, "SAVED " + JSON.stringify(readFileSync(log, "utf8")) + "\\n");
    rmSync(fill);
    process.stderr.write("after-free\\n");
    process.stdout.write("returned\\n");`, state], { encoding: "utf8", timeout: 20_000, killSignal: "SIGKILL" });
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.endsWith("returned\n"), child.stdout.slice(-200));
  assert.equal([...child.stderr.matchAll(/^while-full /gm)].length, 3, "the original stream still receives every write");
  const saved = JSON.parse(child.stdout.split("\n").find((line) => line.startsWith("SAVED ")).slice("SAVED ".length));
  const stamp = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
  assert.match(saved, new RegExp(`^daemon service launch \\S+\\n${stamp} before-full\\n`), "a rewrite that cannot be saved keeps the earlier log readable");
  const log = readFileSync(join(state, "daemon.log"), "utf8");
  const [launch, ...rest] = log.split("\n");
  assert.match(launch, /^daemon service launch \S+$/);
  const expected = ["before-full", ...Array.from({ length: 3 }, (_, i) => `while-full ${i} ${"y".repeat(8192)}`), "after-free", "returned", ""].join("\n");
  assert.equal(rest.join("\n").replace(new RegExp(`^${stamp} `, "gm"), ""), expected, "once there is room the log holds every line in order, and the next line appends to the published file");
  assert.equal(rest.filter(Boolean).every(line => new RegExp(`^${stamp} `).test(line)), true, "every ordinary line carries its time");
  spawnSync("umount", [state]);
  console.log("  ✓ a full disk never throws from a service log write, keeps the saved log until a rewrite fits, then holds every line in order");
}

async function nativeRefusalCell() {
  const state = logVolume("native-daemon");
  const { daemonPathsFor } = await import("../dist/daemon/endpoint.js");
  const nativeSocket = daemonPathsFor(state).socket;
  const native = spawn(process.execPath, [fileURLToPath(new URL("../dist/daemon-native.js", import.meta.url)), "daemon", "serve", "--daemon-home", state], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  native.stderr.setEncoding("utf8");
  native.stderr.on("data", (chunk) => { stderr += chunk; });
  const ask = (lifecycleUid) => new Promise((resolve, reject) => {
    const client = connect(nativeSocket);
    let text = "";
    const timer = setTimeout(() => { client.destroy(); reject(new Error("no refusal frame within 10 s")); }, 10_000);
    client.setEncoding("utf8");
    client.on("connect", () => client.write(JSON.stringify({ v: 1, id: "probe", op: "agent-stop", space: "absent-space", lifecycleUid }) + "\n"));
    client.on("data", (chunk) => { text += chunk; if (text.includes("\n")) { clearTimeout(timer); client.destroy(); resolve(JSON.parse(text.split("\n")[0])); } });
    client.on("error", (error) => { clearTimeout(timer); reject(error); });
  });
  try {
    const deadline = Date.now() + 30_000;
    while (!(await ask("ready").then(() => true, () => false))) {
      assert.ok(Date.now() < deadline, `native daemon never answered: ${stderr.slice(-300)}`);
      await delay(150);
    }
    const fill = join(state, "fill");
    const fd = openSync(fill, "wx", 0o600);
    const page = Buffer.alloc(statfsSync(state).bsize);
    assert.throws(() => { for (;;) writeSync(fd, page); }, { code: "ENOSPC" });
    closeSync(fd);
    const refused = await ask("while-full");
    assert.equal(refused.ok, false, JSON.stringify(refused));
    assert.equal(refused.error.code, "TARGET_UNAVAILABLE", JSON.stringify(refused));
    rmSync(fill);
    assert.equal((await ask("after-free")).ok, false, "the same daemon still answers once there is room");
    const logged = (text) => (text.match(/agent-stop refused: The Manager for this local agent is not answering/g) ?? []).length;
    const settle = Date.now() + 5000;
    while (logged(stderr) < 3 && Date.now() < settle) await delay(50);
    assert.ok(logged(stderr) >= 3, "the original stderr received the refusal written while the log volume was full");
    assert.ok(logged(readFileSync(join(state, "daemon.log"), "utf8")) >= 3, "the published log holds the refusals, including the one written while full");
  } finally {
    if (native.exitCode === null && native.signalCode === null) {
      const exited = new Promise((resolve) => native.once("exit", resolve));
      native.kill("SIGKILL");
      await exited;
    }
    spawnSync("umount", [state]);
  }
  console.log("  ✓ a native daemon whose log volume is full still sends its refusal, keeps running and logs again once there is room");
}

const cells = [nameCell, cachedUpdateCell, settingsCell, managerCell, accountCleanupCell, handoffAndMountCell, nativeLogCell, nativeRefusalCell];
for (const cell of cells) await cell();
console.log(`COTAL_SMOKE_SENTINEL cells=${cells.length} passed=${cells.length} failed=0`);
// Exiting PID 1 reaps the daemon and any descendants, even after a failed assertion.
process.exit(0);
