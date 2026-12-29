import { once } from "node:events";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, openSync, readdirSync as listFds, readFileSync as readProc, readlinkSync as readFdLink } from "node:fs";
import { createServer } from "node:http";
import strictAssert from "node:assert/strict";
import { isReachable } from "@cotal-ai/core";
import { awaitBrokerReady, countedAssert, emitSentinel, freePort, killAndAwaitExit, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { ConnectRefusal, identityRecord, processGroupMembers } from "@cotal-ai/workspace";
import { readUpdateManagerContinuity, reportRunningManagers } from "../src/commands/update.js";
import { SEED_BUILTINS } from "../src/seed/paths.js";

const counted = countedAssert(strictAssert);
const assert: typeof strictAssert = counted.assert as typeof strictAssert;
const bindAliasCount = { passed: 0, skipped: 0 };
const goneReds: string[] = [];
const recoveryNotice = (instance: string) => `Check the connection to Manager ${instance} because update could not read its custody and is keeping its loaded connectors.`;
const seen: Record<string, unknown>[] = [];
const ownProcess = identityRecord(process.pid);
assert.ok("token" in ownProcess);
if (!("token" in ownProcess)) throw new Error("smoke process must have a native identity");
const retained = { retainGraph: true };
const manager = { process: ownProcess, space: 'other "space"', server: "nats://127.0.0.1:4222", root: '/other "home"', instanceId: "localtwo", pid: process.pid };
const missing = new ConnectRefusal("missing", undefined, { code: "AUTH_REQUIRED", native: { code: "CREDENTIALS_MISSING" } });
const signedOut = new ConnectRefusal("signed out", undefined, { code: "AUTH_REQUIRED", cause: { code: "signed-out" } });
const notices: string[] = [];
const log = console.log;
console.log = text => { notices.push(String(text)); };
try {
  for (const error of [missing, signedOut]) {
    const before = notices.length;
    assert.equal(await readUpdateManagerContinuity(manager, {}, async flags => {
      assert.deepEqual(flags, { space: manager.space, server: manager.server, on: manager.instanceId });
      throw error;
    }, retained), "none");
    assert.equal(notices.length, before + 1, "one missing-credentials notice per read");
    assert.ok(notices.at(-1)!.includes(JSON.stringify(manager.space)));
    assert.ok(notices.at(-1)!.includes(JSON.stringify(manager.root)));
    assert.ok(notices.at(-1)!.includes(manager.instanceId));
    assert.ok(notices.at(-1)!.includes("keeps running the version it loaded until it is restarted from its own home"));
  }
  for (const error of [
    new ConnectRefusal("expired", undefined, { code: "AUTH_REQUIRED" }),
    new ConnectRefusal("rejected", undefined, { code: "PERMISSION_DENIED" }),
    new ConnectRefusal("refused", undefined, { code: "PERMISSION_DENIED", cause: { code: "refused" } }),
    Object.assign(new Error("unreadable credentials"), { code: "EACCES" }),
    Object.assign(new Error("untyped missing"), { native: { code: "CREDENTIALS_MISSING" } }),
  ]) await assert.rejects(readUpdateManagerContinuity(manager, {}, async () => { throw error; }, retained), actual => actual === error);
  await assert.rejects(readUpdateManagerContinuity(manager, { creds: "/explicit.creds" }, async () => { throw missing; }, retained), actual => actual === missing);
  await assert.rejects(readUpdateManagerContinuity(manager, {}, async () => { throw missing; }), actual => actual === missing, "nonretained reads still refuse");
  await assert.rejects(readUpdateManagerContinuity({ ...manager, process: undefined }, {}, async () => { throw missing; }, retained), actual => actual === missing, "missing native pin still refuses");
  const unavailable = new Error("fixture Manager did not answer");
  const refuseRead = async () => { throw unavailable; };
  await assert.rejects(readUpdateManagerContinuity(manager, {}, refuseRead, retained), actual => actual === unavailable, "an ordinary Manager's read still refuses");
  await assert.rejects(reportRunningManagers({}, async () => { throw missing; }, () => [manager]), actual => actual === missing, "generic report cannot absorb missing credentials");
  assert.equal(await reportRunningManagers({}, async () => { throw missing; }, () => [manager], retained), "none", "retained report uses known local Manager boundary");
  const foreign = { ownership: "foreign" as const, pid: process.pid, root: "/foreign", space: "foreign", process: ownProcess };
  assert.equal(await readUpdateManagerContinuity(foreign, {}, async () => { throw new Error("foreign must not resolve auth"); }), "none");
  // Another home's Manager never changes the outcome of this home's own selection: every case
  // below must read what an empty census reads, after one notice.
  for (const flags of [{}, { server: "nats://127.0.0.1:4222" }, { space: "foreign", on: "0123456789abcdefghijklmnopqrstuv" }]) {
    const reads: Record<string, unknown>[] = [];
    const before = notices.length;
    assert.equal(await reportRunningManagers(flags, async selected => { reads.push(selected); return "legacy"; }, () => [foreign], retained), "legacy", "the selected mesh is still read beside a foreign Manager");
    assert.deepEqual(reads, [flags], "the read is the one an empty census makes");
    assert.equal(notices.length, before + 1, "one notice names the foreign Manager");
  }
  await assert.rejects(reportRunningManagers({ on: "0123456789abcdefghijklmnopqrstuv" }, async () => "none", () => [foreign, manager]), /does not name a local Manager/, "an own local Manager still makes an unknown --on a refusal");
  await assert.rejects(readUpdateManagerContinuity(foreign, { creds: "/explicit.creds" }, async flags => {
    assert.deepEqual(flags, { creds: "/explicit.creds" });
    throw missing;
  }), actual => actual === missing);
  assert.equal(await readUpdateManagerContinuity(manager, {}, async () => "legacy"), "legacy", "answered legacy is unchanged");
  assert.equal(await readUpdateManagerContinuity(manager, {}, async () => "none"), "none");
  const processRecord = identityRecord(process.pid);
  assert.ok("token" in processRecord);
  if ("token" in processRecord) {
    const pinned = { ...manager, process: { ...processRecord } };
    await assert.rejects(readUpdateManagerContinuity(pinned, {}, async () => {
      pinned.process.token = "changed";
      throw missing;
    }, retained), /changed during its continuity read/);
    await assert.rejects(readUpdateManagerContinuity(pinned, {}, async () => "none"), /changed during its continuity read/);
    pinned.process.token = processRecord.token;
    await assert.rejects(readUpdateManagerContinuity(pinned, {}, async () => {
      pinned.process.token = "changed";
      return "legacy";
    }, retained), /changed during its continuity read/);
  }
} finally { console.log = log; }
// The selected mesh must not decide which local Managers share the installation.
const report = reportRunningManagers as unknown as (
  flags: Record<string, unknown>,
  read: (flags: Record<string, unknown>) => Promise<"none" | "legacy">,
  census: () => { space: string; server: string; root: string; instanceId: string; pid: number }[],
) => Promise<"none" | "legacy">;
await report({}, async flags => { seen.push(flags); return "none"; }, () => [
  { space: "A", server: "nats://127.0.0.1:4222", root: "/a", instanceId: "0123456789abcdefghijklmnopqrstuv", pid: 1 },
  { space: "A", server: "nats://127.0.0.1:4222", root: "/b", instanceId: "localtwo", pid: 2 },
]);
assert.deepEqual(seen.map(flags => [flags.space, flags.on]), [["A", "0123456789abcdefghijklmnopqrstuv"], ["A", "localtwo"]]);
seen.length = 0;
await report({ space: "B" }, async flags => { seen.push(flags); return "none"; }, () => [
  { space: "A", server: "nats://127.0.0.1:4222", root: "/a", instanceId: "0123456789abcdefghijklmnopqrstuv", pid: 1 },
]);
assert.deepEqual([...seen], [{ space: "B" }], "an explicit space still narrows the report");
seen.length = 0;
await report({ creds: "/explicit.creds" }, async flags => { seen.push(flags); return "none"; }, () => { throw Error("raw credentials must not enumerate unrelated Managers"); });
assert.deepEqual(seen, [{ creds: "/explicit.creds" }]);
const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } = await import("node:fs");
const { tmpdir } = await import("node:os");
const { join } = await import("node:path");
const { spaceKey, recordMesh } = await import("@cotal-ai/workspace");
const { readUpdateManagerIdentity } = await import("../src/lib/update-managers.js");
const { isCliEntry, supervisorInstallScope } = await import("../src/lib/manager-proc.js");
const { fileURLToPath } = await import("node:url");
assert.equal(isCliEntry(fileURLToPath(new URL("../../../bin/cotal.ts", import.meta.url))), true, "checkout entry remains attributable across bin/package.json");
const ownEntry = (await import("node:fs")).realpathSync(process.argv[1]!);
const uid = process.getuid!();
assert.equal(supervisorInstallScope(process.pid, uid + 1, "node /unresolvable/foreign/cotal.js supervise", ownEntry), "foreign", "foreign user with no same-install entry is excluded");
assert.equal(supervisorInstallScope(process.pid, uid + 1, `node ${ownEntry} supervise`, ownEntry), "local", "sudo supervisor of this installation still counts");
assert.equal(supervisorInstallScope(process.pid, uid, `node ${ownEntry} supervise`, ownEntry), "local", "same-user supervisor of this installation still counts");
assert.equal(supervisorInstallScope(process.pid, uid, "node cotal.js supervise", ownEntry), "unknown", "relative missing entry does not prove another installation");
assert.equal(supervisorInstallScope(2147483647, uid, "node cotal.js supervise", ownEntry), "unknown", "unreadable namespace does not establish safety");
const root = mkdtempSync(join(tmpdir(), "cotal-update-identity-"));
try {
  mkdirSync(join(root, ".cotal", "auth"), { recursive: true });
  const file = join(root, ".cotal", "auth", `manager-instance.${spaceKey("A")}.json`);
  const bytes = JSON.stringify({ instanceId: "0123456789abcdefghijklmnopqrstuv", serveIdentity: { id: "unused", seed: "unused" } });
  writeFileSync(file, bytes);
  assert.equal(readUpdateManagerIdentity(root, "A"), "0123456789abcdefghijklmnopqrstuv");
  assert.equal(readFileSync(file, "utf8"), bytes, "legacy identity is retained without migration");
  assert.throws(() => readUpdateManagerIdentity(root, "missing"), /missing identity/);
  writeFileSync(file, "{}");
  assert.throws(() => readUpdateManagerIdentity(root, "A"), /invalid identity/);
} finally { rmSync(root, { recursive: true, force: true }); }
// A real argv-bearing process with a missing identity must not poison another explicit space.
if (process.platform === "linux") {
  const { spawn } = await import("node:child_process");
  const fixture = mkdtempSync(join(tmpdir(), "cotal-update-census-process-"));
  const entry = join(fixture, "cotal.ts");
  writeFileSync(entry, "setInterval(() => {}, 1000);\n");
  const foreignHome = process.env.COTAL_HOME;
  const sandboxHome = mkdtempSync(join(tmpdir(), "cotal-update-foreign-home-"));
  process.env.COTAL_HOME = sandboxHome;
  const child = spawn(process.execPath, [entry, "supervise", "--space", "unrelated", "--server", "nats://127.0.0.1:4222"], { cwd: fixture, stdio: "ignore" });
  const priorEntry = process.argv[1];
  try {
    await once(child, "spawn");
    process.argv[1] = entry;
    const { localUpdateManagers } = await import("../src/lib/update-managers.js");
    const scoped = localUpdateManagers as unknown as (flags: { space: string }) => unknown[];
    const foreign = localUpdateManagers({ space: "unrelated" }, entry);
    assert.equal(foreign.length, 1, "native foreign Manager is observed without identity file");
    assert.equal(foreign[0]!.ownership, "foreign");
    assert.equal(foreign[0]!.instanceId, undefined, "foreign instance is explicitly unavailable");
    assert.equal(foreign[0]!.server, undefined, "foreign broker is never inferred");
    const alias = join(sandboxHome, "root-alias");
    (await import("node:fs")).symlinkSync(fixture, alias);
    recordMesh({ space: "alias-owner", root: alias, server: "nats://127.0.0.1:4222", mode: "open", origin: "manual", ts: new Date().toISOString() });
    assert.throws(() => localUpdateManagers({ space: "unrelated" }, entry), /missing identity/, "all registry roots include symlink aliases even under another space name");
    (await import("node:fs")).unlinkSync(alias);
    (await import("node:fs")).mkdirSync(alias);
    recordMesh({ space: "ancestor-owner", root: join(fixture, ".."), server: "nats://127.0.0.1:4222", mode: "open", origin: "manual", ts: new Date().toISOString() });
    assert.throws(() => localUpdateManagers({ space: "unrelated" }, entry), /missing identity/, "nested own-root cwd cannot become foreign");
    assert.deepEqual(scoped({ space: "selected" }), [], "unrelated missing identity is excluded before validation");
    const gone = join(fixture, "gone-root");
    mkdirSync(gone);
    recordMesh({ space: "gone-root", root: gone, server: "nats://127.0.0.1:4222", mode: "open", origin: "manual", ts: new Date().toISOString() });
    const live = spawn(process.execPath, [entry, "supervise", "--space", "gone-root", "--root", gone], { cwd: fixture, stdio: "ignore" });
    await once(live, "spawn");
    try {
      rmSync(gone, { recursive: true });
      let skipped = 0;
      assert.deepEqual(localUpdateManagers({ space: "gone-root" }, entry, () => skipped++), [], "gone-root Manager stays out of continuity");
      assert.equal(skipped, 1, "reclamation is told about the live Manager it cannot query");
    } finally { live.kill(); await once(live, "exit"); }
  } finally {
    process.argv[1] = priorEntry!;
    child.kill();
    await once(child, "exit");
    if (foreignHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = foreignHome;
    rmSync(sandboxHome, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  }
  const relativeRoot = mkdtempSync(join(tmpdir(), "cotal-update-relative-"));
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = join(relativeRoot, "home");
  recordMesh({ space: "relative-proof", root: relativeRoot, server: "nats://127.0.0.1:9", mode: "open", origin: "manual", ts: new Date().toISOString() });
  recordMesh({ space: "permission-proof", root: relativeRoot, server: "nats://127.0.0.1:9", mode: "open", origin: "manual", ts: new Date().toISOString() });
  const relativeEntry = join(relativeRoot, "entry.mjs");
  writeFileSync(relativeEntry, "setInterval(() => {}, 1000);\n");
  const otherRoot = join(relativeRoot, "other");
  mkdirSync(otherRoot);
  writeFileSync(join(otherRoot, "package.json"), JSON.stringify({ name: "cotal-ai", bin: { cotal: "cotal.js" } }));
  const otherEntry = join(otherRoot, "cotal.js");
  writeFileSync(otherEntry, "");
  const relativeChild = spawn(process.execPath, ["entry.mjs", "supervise", "--space", "relative-proof", "--server", "nats://127.0.0.1:9", otherEntry], { cwd: relativeRoot, stdio: "ignore" });
  try {
    await once(relativeChild, "spawn");
    const commandReady = () => { try { return readFileSync(`/proc/${relativeChild.pid}/cmdline`).length > 0; } catch { return false; } };
    const commandDeadline = Date.now() + 5_000;
    while (relativeChild.exitCode === null && Date.now() < commandDeadline && !commandReady()) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(commandReady(), true, "the relative fixture command is readable before the census");
    const { localUpdateManagers } = await import("../src/lib/update-managers.js");
    assert.throws(() => localUpdateManagers({ space: "relative-proof" }, relativeEntry), /missing identity/, "relative same-install entry is resolved before another absolute CLI argument can exclude it");
  } finally {
    relativeChild.kill();
    await once(relativeChild, "exit");
  }
  try {
    const { spawnSync } = await import("node:child_process");
    const binary = join(relativeRoot, "changing-entry");
    const compiled = spawnSync("cc", [fileURLToPath(new URL("./fixtures/supervisor-dumpability.c", import.meta.url)), "-o", binary], { encoding: "utf8" });
    assert.equal(compiled.status, 0, `native dumpability fixture compiles: ${compiled.stderr}`);
    const changing = spawn("./changing-entry", ["supervise", "--space", "permission-proof", "--server", "nats://127.0.0.1:9", otherEntry], { cwd: relativeRoot, stdio: "ignore" });
    try {
      await once(changing, "spawn");
      const { localUpdateManagers } = await import("../src/lib/update-managers.js");
      for (let attempt = 0; attempt < 50; attempt++) {
        assert.throws(() => localUpdateManagers({ space: "permission-proof" }, binary), /local Manager continuity cannot be established/, "changing dumpability must refuse local custody, never silently exclude it");
      }
    } finally {
      changing.kill();
      await once(changing, "exit");
    }
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    rmSync(relativeRoot, { recursive: true, force: true });
  }
  await checkCoordinatesRace();
  await checkUpdateGroupTimeout();
  await checkRenamedManagerInstall();
}

async function checkRenamedManagerInstall(): Promise<void> {
  const { spawn, spawnSync } = await import("node:child_process");
  const { copyFileSync, cpSync, existsSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, symlinkSync } = await import("node:fs");
  const { createRequire } = await import("node:module");
  const { dirname, relative } = await import("node:path");
  const { localUpdateManagers } = await import("../src/lib/update-managers.js");
  const { supervisorMayServe } = await import("../src/lib/manager-proc.js");
  const { recordMesh } = await import("@cotal-ai/workspace");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-update-mapped-install-")));
  const repo = join(import.meta.dirname, "../../..");
  const archPackage = `@lydell/node-pty-linux-${process.arch}`;
  const ptyFile = `prebuilds/linux-${process.arch}/pty.node`;
  const pty = createRequire(join(repo, "implementations/manager/package.json")).resolve("@lydell/node-pty");
  const nativePkg = dirname(dirname(createRequire(pty).resolve(archPackage)));
  const stage = (name: string) => {
    const prefix = join(root, name), installed = join(prefix, "lib/node_modules/cotal-ai");
    cpSync(join(repo, "bin/dist"), join(installed, "dist"), { recursive: true });
    copyFileSync(join(repo, "bin/package.json"), join(installed, "package.json"));
    const modules = join(installed, "node_modules");
    for (const scope of ["@cotal-ai", "@lydell"]) mkdirSync(join(modules, scope), { recursive: true });
    for (const name of readdirSync(join(repo, "bin/node_modules/@cotal-ai"))) {
      if (name !== "manager") symlinkSync(realpathSync(join(repo, "bin/node_modules/@cotal-ai", name)), join(modules, "@cotal-ai", name));
    }
    symlinkSync(realpathSync(join(repo, "bin/node_modules/jose")), join(modules, "jose"));
    const manager = join(modules, "@cotal-ai/manager");
    cpSync(join(repo, "implementations/manager/dist"), join(manager, "dist"), { recursive: true });
    copyFileSync(join(repo, "implementations/manager/package.json"), join(manager, "package.json"));
    mkdirSync(join(manager, "node_modules"));
    const managerModules = join(repo, "implementations/manager/node_modules");
    for (const name of readdirSync(managerModules)) {
      if (name !== "@lydell" && !name.startsWith(".")) symlinkSync(join(managerModules, name), join(manager, "node_modules", name));
    }
    cpSync(dirname(pty), join(modules, "@lydell/node-pty"), { recursive: true, dereference: true });
    cpSync(nativePkg, join(modules, archPackage), { recursive: true, dereference: true });
    return { prefix, entry: join(installed, "dist/cotal.js"), mapping: join(modules, archPackage, ptyFile) };
  };
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "NODE_OPTIONS" && key !== "NODE_PATH"));
  for (const path of ["home", "updater", "state", "config", "runtime", "tmp", "project"]) mkdirSync(join(root, path), { mode: 0o700 });
  Object.assign(env, { HOME: join(root, "home"), COTAL_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config"), XDG_RUNTIME_DIR: join(root, "runtime"), TMPDIR: join(root, "tmp"), DO_NOT_TRACK: "1", COTAL_SKIP_CONNECTOR_SEED: "1" });
  const priorHome = process.env.COTAL_HOME;
  const priorConfig = process.env.XDG_CONFIG_HOME;
  process.env.COTAL_HOME = join(root, "updater");
  process.env.XDG_CONFIG_HOME = env.XDG_CONFIG_HOME;
  try {
    const own = stage("own"), foreign = stage("foreign"), generated = stage("bind-source/generated"), nodeOptions = stage("node-options");
    const generationId = "0123456789abcdef0123456789abcdef";
    const logicalPkg = join(generated.prefix, "lib/node_modules/cotal-ai");
    const retained = join(generated.prefix, "lib/.cotal-generations", generationId, "cotal-ai");
    mkdirSync(dirname(retained), { recursive: true });
    renameSync(logicalPkg, retained);
    symlinkSync(join("..", ".cotal-generations", generationId, "cotal-ai"), logicalPkg);
    const current = join(dirname(dirname(retained)), "fedcba9876543210fedcba9876543210", "cotal-ai");
    mkdirSync(dirname(current), { recursive: true });
    cpSync(retained, current, { recursive: true, verbatimSymlinks: true });
    const generatedMapping = join(retained, "node_modules", archPackage, ptyFile);
    mkdirSync(join(root, "links"), { mode: 0o700 });
    const alias = join(root, "links", "alias"), aliasEntry = join(alias, "lib/node_modules/cotal-ai/dist/cotal.js");
    symlinkSync(own.prefix, alias);
    const sibling = join(root, "sibling"), siblingEntry = join(sibling, "lib/node_modules/cotal-ai/dist/cotal.js");
    symlinkSync(own.prefix, sibling);
    const space = `mapped-manager-install-${process.pid}`, port = await freePort(), server = `nats://127.0.0.1:${port}`;
    const project = join(root, "project");
    mkdirSync(join(project, ".cotal"), { mode: 0o700 });
    process.env.COTAL_HOME = env.COTAL_HOME;
    try { recordMesh({ space, server, root: project, mode: "open", origin: "manual", ts: new Date().toISOString() }); }
    finally { process.env.COTAL_HOME = join(root, "updater"); }
    const store = mkdtempSync(join(root, SMOKE_BROKER_TOKEN));
    const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", store], { env, stdio: "ignore" });
    const releaseBroker = teardownOnSignal(broker, store);
    try {
      await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 50, delayMs: 100 });
      const probe = spawnSync("unshare", ["-Ur", "-m", "true"], { encoding: "utf8", timeout: 5000 });
      if (probe.status === 0) {
        const source = dirname(generated.prefix), target = join(root, "bind-alias");
        mkdirSync(target, { mode: 0o700 });
        await checkBindMountedManager({ source, target, env, project, space, server, prefix: generated.prefix,
          manifestEntry: generated.entry, currentEntry: join(current, "dist/cotal.js"), mapping: generatedMapping });
        bindAliasCount.passed++;
      } else {
        bindAliasCount.skipped++;
        console.log(`update custody: bind alias cell skipped because rootless user and mount namespaces are unavailable (${probe.error?.message ?? (probe.stderr.trim() || probe.status)})`);
      }
      const deletedAlias = join(root, "foreign-alias.js");
      symlinkSync(foreign.entry, deletedAlias);
      for (const [entry, mapping, mode] of [
        [deletedAlias, foreign.mapping, "foreign-alias"],
        [generated.entry, generatedMapping, "generation"], [aliasEntry, own.mapping, "alias"],
        [siblingEntry, own.mapping, "sibling"], [nodeOptions.entry, nodeOptions.mapping, "node-options"], [foreign.entry, foreign.mapping, "plain"],
      ] as const) {
        // The plain cell's unanswered-custody check takes down this broker and owns its replacement.
        // Reuse the live broker for the deleted service before the plain cell starts its Manager.
        if (mode === "plain") {
          await checkDeletedServiceManagerUpdate({ entry: own.entry, launch: stage("deleted-service"), root, env, server });
          await checkDeletedDaemonManagerUpdate({ entry: own.entry, launch: stage("deleted-daemon"), root, env, server });
          await checkGoneDaemonVariants({ own, stage, root, env, server });
          await checkGoneDaemonPcShapes({ own, stage, root, env, server });
          await checkGoneDaemonHandover({ stage, root, env, server });
        }
        const childEnv = mode === "node-options" ? { ...env, NODE_OPTIONS: "--no-warnings" } : env;
        const child = spawn(process.execPath, [entry, "supervise", "--space", space, "--server", server], { cwd: project, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
        const releaseChild = teardownOnSignal(child);
        let output = "";
        child.stdout.on("data", chunk => { output += chunk; });
        child.stderr.on("data", chunk => { output += chunk; });
        try {
          await once(child, "spawn");
          let deadline = Date.now() + 15_000;
          const maps = `/proc/${child.pid}/maps`;
          const mapped = (path = mapping) => existsSync(maps) && readFileSync(maps, "utf8").includes(path);
          const exeReady = () => { try { statSync(`/proc/${child.pid}/exe`); return true; } catch { return false; } };
          // The first map line and a readable exe can both vanish again while the process is still starting.
          const settled = async (path = mapping) => {
            let stable = false;
            while (child.exitCode === null && Date.now() < deadline && !stable) {
              stable = output.includes("manager up") && mapped(path) && exeReady();
              await new Promise(resolve => setTimeout(resolve, 25));
              stable &&= mapped(path) && exeReady();
            }
            return stable;
          };
          assert.ok(await settled(), `real Manager mapped its own PTY dependency: ${output}`);
          if (mode === "foreign-alias") {
            rmSync(deletedAlias);
            await checkUnrelatedManagerUpdate(own.entry, join(root, "isolated-update"), env, space, child.pid!);
          } else if (mode === "plain" || mode === "generation") {
            if (mode === "generation") {
              assert.deepEqual(localUpdateManagers({ space }, own.entry), [], "a self-updated foreign Manager does not block while its launch entry resolves");
              assert.equal(supervisorMayServe(space, generated.entry), true, "the logical entry establishes custody before the move");
              assert.equal(supervisorMayServe(space, own.entry), false, "a resolvable separate install is excluded before the move");
              const badId = join(generated.prefix, "lib/.cotal-generations/not-a-generation-id/cotal-ai");
              mkdirSync(dirname(badId), { recursive: true });
              renameSync(retained, badId);
              assert.throws(() => localUpdateManagers({ space }, own.entry), new RegExp(`local Manager continuity cannot be established: Manager pid ${child.pid}`), "a retained package whose generation id is not 32 hex digits stays unproven");
              const elsewhere = join(root, "elsewhere/.cotal-generations", generationId, "cotal-ai");
              mkdirSync(dirname(elsewhere), { recursive: true });
              renameSync(badId, elsewhere);
              const movedMapping = join(elsewhere, "node_modules", archPackage, ptyFile);
              deadline = Date.now() + 15_000;
              assert.ok(await settled(movedMapping), "maps show the retained package under its different parent");
              assert.throws(() => localUpdateManagers({ space }, own.entry), new RegExp(`local Manager continuity cannot be established: Manager pid ${child.pid}`), "a retained package under a different parent stays unproven");
              renameSync(elsewhere, retained);
              rmdirSync(dirname(badId));
              rmdirSync(dirname(elsewhere));
              rmdirSync(dirname(dirname(elsewhere)));
            }
            const prefix = mode === "plain" ? foreign.prefix : generated.prefix;
            renameSync(prefix, `${prefix}.moved`);
            if (mode === "plain") {
              const movedPrefix = `${prefix}.moved`;
              const installed = join(movedPrefix, "lib/node_modules/cotal-ai");
              const updater = join(movedPrefix, "lib/.cotal-generations", generationId, "cotal-ai");
              mkdirSync(dirname(updater), { recursive: true });
              cpSync(installed, updater, { recursive: true, verbatimSymlinks: true });
              const retainedEntry = join(updater, "dist/cotal.js");
              const update = { entry: retainedEntry, space, project, env, pid: child.pid! };
              await checkRenamedPlainUpdate(update);
              const plainUpdate = { ...update, entry: join(installed, "dist/cotal.js") };
              await checkRenamedPlainUpdate(plainUpdate);
              mkdirSync(join(movedPrefix, "bin"));
              symlinkSync("../lib/node_modules/cotal-ai/dist/cotal.js", join(movedPrefix, "bin/cotal"));
              const selfConfig = join(root, "self-config");
              mkdirSync(selfConfig, { mode: 0o700 });
              const selfUpdate = { ...plainUpdate, env: { ...env, XDG_CONFIG_HOME: selfConfig } };
              const fresh = join(dirname(dirname(updater)), "fedcba9876543210fedcba9876543210", "cotal-ai");
              mkdirSync(dirname(fresh), { recursive: true });
              cpSync(installed, fresh, { recursive: true, verbatimSymlinks: true });
              await checkUnansweredMappedUpdate(update, selfUpdate, { ...update, entry: join(fresh, "dist/cotal.js") }, port, server, root, child, broker);
            } else {
              mkdirSync(prefix);
              assert.throws(() => localUpdateManagers({ space }, own.entry), new RegExp(`local Manager continuity cannot be established: Manager pid ${child.pid}`), "a directory at the old prefix is not inferred as a rename");
              assert.throws(() => supervisorMayServe(space, own.entry), new RegExp(`supervise pid ${child.pid}`), "the target check also leaves an unproved move unresolved");
              rmdirSync(prefix);
            }
            assert.deepEqual(localUpdateManagers({ space }, own.entry), [], "a foreign Manager with a missing launch entry does not block");
            if (mode === "generation") {
              const moved = (path: string) => join(`${prefix}.moved`, relative(prefix, path));
              assert.ok(!existsSync(entry) && mapped(moved(mapping)), "the old launch path is gone and the native mapping points to the renamed prefix");
              await checkRenamedGeneration({ space, pid: child.pid!, otherEntry: own.entry,
                entries: [moved(entry), moved(join(retained, "dist/cotal.js")), moved(join(current, "dist/cotal.js"))] });
            }
          } else if (mode === "alias") {
            assert.ok(localUpdateManagers({ space }, own.entry).some(manager => manager.pid === child.pid), "a resolvable symlink into the installation retains Manager custody");
            renameSync(alias, `${alias}.moved`);
            assert.throws(() => localUpdateManagers({ space }, own.entry), new RegExp(`Manager pid ${child.pid}.*has no proven CLI entry`));
          } else if (mode === "sibling") {
            renameSync(sibling, `${sibling}.moved`);
            await checkRenamedPlainUpdate({ entry: own.entry, space, project, env, pid: child.pid! });
          } else {
            renameSync(nodeOptions.prefix, `${nodeOptions.prefix}.moved`);
            assert.throws(() => supervisorMayServe(space, own.entry), new RegExp(`supervise pid ${child.pid}.*has no proven CLI entry`), "NODE_OPTIONS leaves the mapped supervisor unproven");
          }
          assert.equal(process.kill(child.pid!, 0), true, "the census never stops a Manager");
          if (mode === "generation") await checkMappedManagerLifetime(child.pid!, space, own.entry);
        } finally { await killAndAwaitExit(child); releaseChild(); }
      }
    } finally { await killAndAwaitExit(broker); releaseBroker(); }
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    if (priorConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = priorConfig;
    rmSync(root, { recursive: true, force: true });
  }
}

interface GoneLaunch { entry: string; prefix: string; mapping: string }
interface GoneDaemonOptions {
  name: string; launch: GoneLaunch; root: string; env: NodeJS.ProcessEnv; server: string;
  node?: string; listenPort?: number; addon?: boolean; unit?: boolean; scope?: boolean;
  /** Node arguments between the program and the entry, as a source run through a loader has them. */
  preload?: string[];
  extraEnv?: NodeJS.ProcessEnv;
}
/** What the fixture host is told to hold, read from its control file on every tick. */
interface GoneWant { child?: boolean; listen?: string; connect?: boolean; churn?: boolean }
interface GoneDaemon {
  pid: number; proc: string; space: string; home: string; peerEnv: NodeJS.ProcessEnv; heldReference: string;
  addon?: { dir: string; file: string }; goneLaunch(): void; goneHome(): void; control(want: GoneWant): void;
}

// Function declarations: the top-level await above runs these cells before a later `const` is initialized.
function goneCell(text: string): void { console.log(`update custody: gone-home daemon ${text}`); }
function skipGone(cells: string, why = "needs a plain scope; this runner is inside a service unit"): void { console.log(`SKIP gone-home daemon ${cells}: ${why}`); }
function serviceLeaf(part: string): boolean { return part.endsWith(".service") && !/^user@\d+\.service$/.test(part); }
function inServiceUnit(): boolean {
  return readFileSync("/proc/self/cgroup", "utf8").split("\n").some(line => line.split(":").slice(2).join(":").split("/").some(serviceLeaf));
}
function systemdRun(args: string[]) { return spawnSync("systemd-run", ["--user", "--quiet", ...args], { encoding: "utf8", timeout: 20_000 }); }

/** Assert the shape a cell is about, a `user@<digits>.service` component and a last component with
 *  `suffix`, and return the host's cgroup path with digits masked and its own unit name hidden. */
function cgroupLayout(proc: string, suffix: ".scope" | ".service"): string {
  const lines = readFileSync(`${proc}/cgroup`, "utf8").split("\n").filter(Boolean);
  const line = lines.find(row => /^\d+:(?:name=systemd)?:/.test(row));
  assert.ok(line, `the host has a systemd cgroup path: ${lines.join(" | ")}`);
  const parts = line!.split(":").slice(2).join(":").split("/").filter(Boolean);
  assert.ok(parts.some(part => /^user@\d+\.service$/.test(part)), `the host's cgroup path has a user@<digits>.service component: ${line}`);
  assert.ok(parts.at(-1)!.endsWith(suffix), `the host's cgroup leaf ends in ${suffix}: ${line}`);
  return parts.map((part, index) => index === parts.length - 1 ? part.replace(/^.*(\.[a-z]+)$/, "<unit>$1") : part.replace(/\d+/g, "N")).join("/");
}

/** How a host in a plain scope can be started: directly when this runner is in one, else through
 *  a transient user scope; undefined when neither is available. */
function plainScope(): "direct" | "scope" | undefined {
  if (!inServiceUnit()) return "direct";
  return systemdRun(["--scope", "--", "true"]).status === 0 ? "scope" : undefined;
}

async function waitUntil(cell: string, done: () => boolean | Promise<boolean>, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!await done()) {
    assert.ok(Date.now() < deadline, cell);
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

/** A unit is started without `--pipe`: the systemd-run client would otherwise stay alive with the
 *  host's own argv and the census would meet it first. The unit logs to `log`, and its process is
 *  found through the unit's MainPID. */
function daemonLaunchCommand(command: string[], peerEnv: NodeJS.ProcessEnv, mode: "direct" | "scope" | "unit", prefix: string, unit: string, log: string) {
  if (mode === "direct") return { file: command[0]!, args: command.slice(1), env: peerEnv };
  const pairs = Object.entries(peerEnv).flatMap(([key, value]) => value === undefined ? [] : [`${key}=${value}`]);
  if (mode === "scope") return { file: "systemd-run", args: ["--user", "--scope", "--quiet", "--", "/usr/bin/env", "-i", ...pairs, ...command], env: process.env };
  return { file: "systemd-run", args: ["--user", "--quiet", "--collect", `--unit=${unit}`, `--working-directory=${prefix}`,
    `--property=StandardOutput=append:${log}`, `--property=StandardError=append:${log}`,
    ...pairs.map(pair => `--setenv=${pair}`), "--", ...command], env: process.env };
}

function daemonFixtureSource(o: { held: string; control: string; temp: string; addon?: string; listenPort?: number }): string {
  const q = (value: string) => JSON.stringify(value);
  return `\nimport { existsSync as fixtureExists, openSync as fixtureOpen, closeSync as fixtureClose, unlinkSync as fixtureUnlink, readFileSync as fixtureRead } from "node:fs";
import { createServer as fixtureServer, connect as fixtureConnect } from "node:net";
import { spawn as fixtureSpawn } from "node:child_process";
let fixtureHeld, fixtureChild, fixtureListener, fixtureListenPath, fixtureClient, fixtureChurn = false, fixtureLast, fixtureSerial = 0, fixtureWant = {};
${o.addon ? `process.dlopen({ exports: {} }, ${q(o.addon)});` : ""}
for (const name of ["a", "b"]) { const path = ${q(o.temp)} + "/fixture-" + name + "-" + process.pid; fixtureOpen(path, "w+"); fixtureUnlink(path); }
${o.listenPort ? `fixtureServer().on("error", () => {}).listen(${o.listenPort}, "127.0.0.1");` : ""}
function fixtureSpin() {
  if (!fixtureChurn) { if (fixtureLast !== undefined) fixtureClose(fixtureLast); fixtureLast = undefined; return; }
  const next = ${q(o.temp)} + "/churn-" + process.pid + "-" + fixtureSerial++;
  const fd = fixtureOpen(next, "w+");
  fixtureUnlink(next);
  if (fixtureLast !== undefined) fixtureClose(fixtureLast);
  fixtureLast = fd;
  setImmediate(fixtureSpin);
}
function fixtureListening(path) {
  fixtureClient?.destroy();
  fixtureClient = undefined;
  fixtureListener?.close();
  fixtureListenPath = path;
  fixtureListener = path ? fixtureServer(socket => { socket.on("error", () => {}); }).on("error", () => {}) : undefined;
  fixtureListener?.listen(path);
}
setInterval(() => {
  try { fixtureWant = JSON.parse(fixtureRead(${q(o.control)}, "utf8")); } catch {}
  const want = fixtureWant;
  if (fixtureExists(${q(o.held)})) fixtureHeld ??= fixtureOpen(${q(o.held)}, "r");
  else if (fixtureHeld !== undefined) { fixtureClose(fixtureHeld); fixtureHeld = undefined; }
  if (want.child && !fixtureChild) {
    fixtureChild = fixtureSpawn("sleep", ["60"], { stdio: "ignore" });
    fixtureChild.on("exit", () => { fixtureChild = undefined; });
  } else if (!want.child && fixtureChild) fixtureChild.kill();
  if (want.listen !== fixtureListenPath) fixtureListening(want.listen);
  if (want.connect && want.listen && !fixtureClient) fixtureClient = fixtureConnect(want.listen).on("error", () => {});
  else if (!want.connect && fixtureClient) { fixtureClient.destroy(); fixtureClient = undefined; }
  if (!!want.churn !== fixtureChurn) { fixtureChurn = !!want.churn; fixtureSpin(); }
}, 25).unref();\n`;
}

async function withGoneDaemon(o: GoneDaemonOptions, body: (daemon: GoneDaemon) => Promise<void>): Promise<void> {
  const { appendFileSync, copyFileSync, renameSync } = await import("node:fs");
  const repo = join(import.meta.dirname, "../../..");
  const mode = o.unit ? "unit" : o.scope ? "scope" : plainScope();
  assert.ok(mode, "the caller checks for a plain scope before starting a host");
  const home = join(o.root, `${o.name}-home`), real = home;
  const space = `${o.name}-${process.pid}`, peerEnv = { ...o.env, ...o.extraEnv, COTAL_HOME: home };
  const heldReference = join(o.root, `${o.name}-update`, "state", "held-reference"), control = join(o.root, `${o.name}-control.json`);
  const unit = `cotal-gone-${o.name}-${process.pid}`;
  mkdirSync(real, { mode: 0o700 });
  mkdirSync(join(o.launch.prefix, ".cotal"), { recursive: true, mode: 0o700 });
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = real;
  try { recordMesh({ space, server: o.server, root: o.launch.prefix, mode: "open", origin: "manual", ts: new Date().toISOString() }); }
  finally { if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome; }
  let addon: GoneDaemon["addon"];
  if (o.addon) {
    // A tree that is neither a temp folder nor an install prefix.
    mkdirSync(join(repo, "node_modules/.cache"), { recursive: true });
    const dir = mkdtempSync(join(repo, "node_modules/.cache/cotal-gone-addon-"));
    addon = { dir, file: join(dir, "pty.node") };
    copyFileSync(o.launch.mapping, addon.file);
  }
  appendFileSync(o.launch.entry, daemonFixtureSource({ held: heldReference, control, temp: o.env.TMPDIR!, addon: addon?.file, listenPort: o.listenPort }));
  const run = daemonLaunchCommand([o.node ?? process.execPath, ...(o.preload ?? []), o.launch.entry, "__daemon-manager", "--space", space, "--server", o.server,
    "--runtime", "pty", "--console-port", "0"], peerEnv, mode, o.launch.prefix, unit, join(o.root, `${o.name}-host.log`));
  // A detached host logs to a file, as startManagerDetached arranges. Piped stdio would hand it
  // connected unix sockets, which no leftover host has.
  const logPath = join(o.root, `${o.name}-host.log`), log = openSync(logPath, "a", 0o600);
  const child = spawn(run.file, run.args, { cwd: o.launch.prefix, env: run.env, stdio: ["ignore", log, log] });
  closeSync(log);
  const release = teardownOnSignal(child);
  const stopUnit = () => { if (o.unit) spawnSync("systemctl", ["--user", "stop", `${unit}.service`], { timeout: 20_000 }); };
  if (o.unit) process.once("exit", stopUnit);
  const output = () => readFileSync(logPath, "utf8");
  try {
    await once(child, "spawn");
    const deadline = Date.now() + 30_000;
    // A unit's systemd-run client exits once the unit starts; the host itself keeps running.
    while (!output().includes("manager up") && (o.unit || child.exitCode === null) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(output().includes("manager up"), output());
    const pid = o.unit ? Number(spawnSync("systemctl", ["--user", "show", "--property=MainPID", "--value", `${unit}.service`], { encoding: "utf8" }).stdout.trim()) : child.pid!;
    assert.ok(pid > 0, "the host has a pid");
    if (o.unit) assert.notEqual(pid, child.pid, "the unit reports its own main process, not the systemd-run client");
    const proc = `/proc/${pid}`, cgroup = readFileSync(`${proc}/cgroup`, "utf8");
    assert.ok(readFileSync(`${proc}/cmdline`, "utf8").split("\0").includes("__daemon-manager"));
    assert.equal(readFileSync(`${proc}/task/${pid}/children`, "utf8").trim(), "", "standalone Manager has no children");
    if (o.unit) assert.match(cgroup, new RegExp(`/${unit}\\.service\\n?$`), "the host runs in its own service unit");
    else assert.ok(!cgroup.split("\n").some(line => line.split(":").slice(2).join(":").split("/").some(serviceLeaf)), "the fixture host is not in a service unit");
    await body({ pid, proc, space, home, peerEnv, heldReference, addon,
      goneLaunch: () => rmSync(o.launch.prefix, { recursive: true }),
      goneHome: () => rmSync(real, { recursive: true }),
      // Renamed into place so the host never reads a truncated file and drops what it holds.
      control: want => { writeFileSync(`${control}.next`, JSON.stringify(want)); renameSync(`${control}.next`, control); } });
  } finally {
    stopUnit();
    await killAndAwaitExit(child);
    release();
    rmSync(control, { force: true });
    rmSync(logPath, { force: true });
    if (addon) rmSync(addon.dir, { recursive: true, force: true });
  }
}

async function checkDeletedDaemonManagerUpdate({ entry, launch, root, env, server }: {
  entry: string; launch: GoneLaunch; root: string; env: NodeJS.ProcessEnv; server: string;
}): Promise<void> {
  if (!plainScope()) return skipGone("positive shape, listener, shared node executable and deleted mapped file cells");
  const { existsSync, readdirSync, readlinkSync, realpathSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { canonicalLocalProcessPath, identityPinPath, MANAGER_PIDFILE, spaceSegment, writePidPair } = await import("@cotal-ai/workspace");
  const updateRoot = join(root, "deleted-daemon-update");
  const listenPort = await freePort();
  const previousHome = process.env.COTAL_HOME;
  await withGoneDaemon({ name: "deleted-daemon", launch, root, env, server, listenPort, addon: true }, async daemon => {
    const { pid, proc, space, home, peerEnv, heldReference } = daemon;
    await checkUnrelatedManagerUpdate(entry, join(root, "existing-daemon-update"), peerEnv, space, pid, undefined, true);
    daemon.goneHome();
    daemon.goneLaunch();
    rmSync(daemon.addon!.dir, { recursive: true });
    assert.equal(existsSync(home), false);
    assert.equal(existsSync(launch.entry), false);
    assert.equal(readlinkSync(`${proc}/cwd`), `${launch.prefix} (deleted)`);
    assert.ok(readFileSync(`${proc}/maps`, "utf8").includes(`${daemon.addon!.file} (deleted)`), "a native addon is mapped from a deleted tree");
    await checkUnrelatedManagerUpdate(entry, updateRoot, peerEnv, space, pid, async fixture => {
      const { updater, assertRefused } = fixture;
      // The same-home refusal may have initialized its missing home before admission.
      rmSync(home, { recursive: true, force: true });
      fixture.assertAdmitted("the plain gone-home daemon");
      goneCell("positive shape admits");
      const heldNow = () => readdirSync(`${proc}/fd`).some(fd => {
        try { return readlinkSync(`${proc}/fd/${fd}`) === heldReference; }
        catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
      });
      writeFileSync(heldReference, "");
      try { await waitUntil("fixture Manager did not hold its file reference", heldNow); assertRefused("gone-home daemon holds updated home state"); }
      finally { rmSync(heldReference); await waitUntil("fixture Manager did not release its file reference", () => !heldNow()); }
      const record = (name: string, address: string) => {
        process.env.COTAL_HOME = updater.COTAL_HOME;
        try { recordMesh({ space: name, server: address, root: updateRoot, mode: "open", origin: "manual", ts: new Date().toISOString() }); }
        finally { if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome; }
      };
      const portSpace = `${space}-port`;
      record(portSpace, `nats://127.0.0.1:${listenPort}`);
      try { assertRefused("a listener on a port the updated home records"); }
      finally { rmSync(join(updater.COTAL_HOME!, "meshes", `${spaceSegment(portSpace)}.json`)); }
      goneCell("listener on a port the updated home records refuses");
      record(space, server);
      const pidfile = canonicalLocalProcessPath(MANAGER_PIDFILE, { root: updateRoot, space });
      mkdirSync(dirname(pidfile), { recursive: true, mode: 0o700 });
      writePidPair(pidfile, pid);
      try { assertRefused("updated home records this gone-home daemon lifetime"); }
      finally {
        rmSync(join(updater.COTAL_HOME!, "meshes", `${spaceSegment(space)}.json`));
        rmSync(pidfile);
        rmSync(identityPinPath(pidfile));
      }
      assert.equal(existsSync(home), false, "the positive cell still has no foreign home records");
      await checkGoneDaemonUnixSockets(daemon, root, fixture);
      await checkGoneDaemonKernelVetoes(entry, pid, updater);
    });
    const hex = listenPort.toString(16).toUpperCase().padStart(4, "0");
    assert.ok(readFileSync(`${proc}/net/tcp`, "utf8").split("\n").some(line => {
      const field = line.trim().split(/\s+/);
      return field[3] === "0A" && field[1] === `0100007F:${hex}`;
    }), "the daemon listens on an unrecorded loopback port");
    assert.equal(readlinkSync(`${proc}/exe`), realpathSync(process.execPath), "the daemon shares only the node executable");
    goneCell("loopback TCP listener on an unrecorded port admits");
    goneCell("shares only the node executable admits");
    goneCell("deleted mapped file outside every updated root admits");
  });
}

async function checkGoneDaemonUnixSockets(daemon: GoneDaemon, root: string, fixture: UpdateFixture): Promise<void> {
  const { readdirSync, readlinkSync } = await import("node:fs");
  const bound = (path: string) => readFileSync(`${daemon.proc}/net/unix`, "utf8").includes(path);
  const outside = join(root, "g-out.sock"), inside = join(fixture.updater.COTAL_HOME!, "g-in.sock");
  daemon.control({ listen: outside });
  await waitUntil("fixture host did not bind its socket", () => bound(outside));
  fixture.assertAdmitted("a listening unix socket bound outside every updated root");
  goneCell("unix socket bound outside the updated roots admits");
  daemon.control({ listen: inside });
  await waitUntil("fixture host did not bind its socket under the updated home", () => bound(inside));
  fixture.assertRefused("a unix socket bound under the updated home");
  goneCell("unix socket bound under an updated root refuses");
  daemon.control({ listen: outside, connect: true });
  const connected = () => {
    const held = new Set(readdirSync(`${daemon.proc}/fd`).flatMap(fd => {
      try { return /^socket:\[(\d+)\]$/.exec(readlinkSync(join(daemon.proc, "fd", fd)))?.[1] ?? []; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    }));
    return readFileSync(`${daemon.proc}/net/unix`, "utf8").split("\n").some(line => {
      const field = line.trim().split(/\s+/);
      return field[5] === "03" && held.has(field[6]!);
    });
  };
  await waitUntil("fixture host did not connect its socket", connected);
  fixture.assertRefused("a connected unix socket");
  goneCell("connected unix socket refuses");
  daemon.control({});
  await waitUntil("fixture host did not close its sockets", () => !bound(outside) && !bound(inside));
}

async function checkGoneDaemonKernelVetoes(entry: string, pid: number, env: NodeJS.ProcessEnv): Promise<void> {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { localUpdateManagers } = await import("../src/lib/update-managers.js");
  const pin = identityRecord(pid), proc = `/proc/${pid}`, read = fs.readFileSync, list = fs.readdirSync;
  const refused = new RegExp(`Manager pid ${pid}, user ${process.getuid!()}, verb __daemon-manager has no proven CLI entry`);
  const denied = () => { throw Object.assign(new Error("fixture permission denied"), { code: "EACCES" }); };
  const census = () => localUpdateManagers({}, entry);
  const cwd = process.cwd();
  const keys = ["HOME", "COTAL_HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "COTAL_SEAT_ROOT"] as const;
  const previous = keys.map(key => process.env[key]);
  const patch = (reading: (path: string, real: () => unknown) => unknown, listing?: (path: string) => void) => {
    fs.readFileSync = ((path: Parameters<typeof read>[0], ...args: unknown[]) =>
      typeof path === "string" ? reading(path, () => Reflect.apply(read, fs, [path, ...args])) : Reflect.apply(read, fs, [path, ...args])) as typeof read;
    fs.readdirSync = ((path: Parameters<typeof list>[0], ...args: unknown[]) => {
      if (typeof path === "string") listing?.(path);
      return Reflect.apply(list, fs, [path, ...args]);
    }) as typeof list;
    syncBuiltinESMExports();
  };
  const unpatch = () => { fs.readFileSync = read; fs.readdirSync = list; syncBuiltinESMExports(); };
  const refuse = (cell: string) => {
    try { assert.throws(census, refused, cell); } finally { unpatch(); }
    assert.deepEqual(identityRecord(pid), pin, `${cell} leaves the original Manager lifetime in place`);
    assert.equal(process.kill(pid, 0), true, `${cell} leaves the Manager running`);
  };
  try {
    process.chdir(env.HOME!);
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    assert.ok(!census().some(manager => manager.pid === pid), "the unpatched census admits the gone-home daemon");
    for (const [cell, file] of [["maps", "maps"], ["children", `task/${pid}/children`], ["socket table", "net/tcp"], ["cgroup", "cgroup"]] as const) {
      patch((path, real) => path === `${proc}/${file}` ? denied() : real());
      refuse(`unreadable ${cell}`);
    }
    for (const dir of ["fd", "task"]) {
      patch((_path, real) => real(), path => { if (path === `${proc}/${dir}`) denied(); });
      refuse(`unreadable ${dir} list`);
    }
    goneCell("unreadable evidence refuses");
  } finally {
    unpatch();
    process.chdir(cwd);
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    });
  }
}

async function checkGoneDaemonVariants({ own, stage, root, env, server }: {
  own: { entry: string; prefix: string; mapping: string }; stage: (name: string) => GoneLaunch;
  root: string; env: NodeJS.ProcessEnv; server: string;
}): Promise<void> {
  const { cpSync, existsSync, lstatSync, linkSync, copyFileSync, readdirSync, readlinkSync, symlinkSync, unlinkSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const installed = dirname(dirname(own.entry));
  const run = async (name: string, options: Partial<GoneDaemonOptions>, body: (daemon: GoneDaemon, update: UpdateFixture) => Promise<void>) =>
    withGoneDaemon({ name, launch: options.launch ?? stage(name), root, env, server, ...options }, daemon =>
      body(daemon, updateFixture(own.entry, join(root, `${name}-update`), daemon.peerEnv, daemon.space, daemon.pid)));
  const unitProbe = systemdRun(["--wait", "--collect", "--", "true"]);
  if (unitProbe.status === 0) {
    await run("gone-service-unit", { unit: true }, async (daemon, update) => {
      daemon.goneLaunch();
      daemon.goneHome();
      const leaves = readFileSync(`${daemon.proc}/cgroup`, "utf8").split("\n").flatMap(line => line.split(":").slice(2).join(":").split("/").filter(serviceLeaf));
      assert.ok(leaves.length > 0, `the refused pid ${daemon.pid} runs in a service unit: ${readFileSync(`${daemon.proc}/cgroup`, "utf8").trim()}`);
      // The unit is the only difference from the plain host: same mount namespace, no child, files for stdio.
      assert.equal(readlinkSync(`${daemon.proc}/ns/mnt`), readlinkSync("/proc/self/ns/mnt"), "the unit host shares this mount namespace");
      const layout = cgroupLayout(daemon.proc, ".service");
      update.assertRefused(`a host whose cgroup leaf ends in .service (${leaves.at(-1)})`);
      goneCell(`host inside a service unit refuses (${layout})`);
    });
  } else skipGone("host inside a service unit refuses", `needs a transient user service (systemd-run --user failed: ${unitProbe.error?.message ?? (unitProbe.stderr.trim() || unitProbe.status)})`);
  const scopeProbe = systemdRun(["--scope", "--", "true"]);
  if (scopeProbe.status === 0) {
    await run("gone-user-scope", { scope: true }, async (daemon, update) => {
      daemon.goneLaunch();
      daemon.goneHome();
      const layout = cgroupLayout(daemon.proc, ".scope");
      update.assertAdmitted("a scope under the user manager");
      goneCell(`in a scope under the user manager admits (${layout})`);
    });
  } else skipGone("in a scope under the user manager admits", `systemd-run --user --scope cannot start (${scopeProbe.error?.message ?? (scopeProbe.stderr.trim() || scopeProbe.status)})`);
  if (!plainScope()) return skipGone("variant cells (home exists, dangling home, live child, entry and node under the installation, churn)");

  await run("gone-home-exists", {}, async (daemon, update) => {
    daemon.goneLaunch();
    update.assertRefused("a home that exists");
    goneCell("home exists refuses");
    daemon.goneHome();
    update.assertAdmitted("the same daemon once its home is gone");
  });
  await run("gone-home-dangling", {}, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    // The host started with a physical home; the link takes its place afterwards.
    symlinkSync(join(root, "gone-dangling-target"), daemon.home);
    assert.ok(lstatSync(daemon.home).isSymbolicLink() && !existsSync(daemon.home), "the claimed home is a dangling link");
    update.assertRefused("a dangling link as the claimed home");
    goneCell("dangling-link home refuses");
    unlinkSync(daemon.home);
    update.assertAdmitted("the same daemon once the link is gone");
  });
  await run("gone-live-child", {}, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    const children = () => readFileSync(`${daemon.proc}/task/${daemon.pid}/children`, "utf8").trim();
    daemon.control({ child: true });
    await waitUntil("fixture daemon did not start a child", () => children() !== "");
    update.assertRefused("a live child");
    goneCell("live child refuses");
    daemon.control({});
    await waitUntil("fixture child did not exit", () => children() === "");
    update.assertAdmitted("the same daemon once its child exited");
  });
  await run("gone-churn", {}, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    const references = () => readdirSync(`${daemon.proc}/fd`).flatMap(fd => {
      try { return [readlinkSync(join(daemon.proc, "fd", fd))]; }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
    }).sort().join("\n");
    daemon.control({ churn: true });
    const first = references();
    await waitUntil("the churning host did not change its references", () => references() !== first);
    // The update compares two reads in each of two checks. Where the first check happens to read the same references twice, the second one refuses.
    update.refused("a reference that appears between the two reads", undefined, "(?:installed connector reconciliation admission|running manager continuity check)");
    goneCell("a reference that appears between the two reads refuses");
    daemon.control({});
    let last = "";
    await waitUntil("the host kept changing its references", () => { const now = references(); const same = now === last; last = now; return same; });
    update.assertAdmitted("the same daemon once its references are stable");
  });
  // A copy of the entry inside the updated installation folder, resolving its modules from that folder.
  const inside = join(installed, "gone-copy");
  cpSync(join(installed, "dist"), join(inside, "dist"), { recursive: true, verbatimSymlinks: true });
  copyFileSync(join(installed, "package.json"), join(inside, "package.json"));
  try {
    await run("gone-entry-in-install", { launch: { prefix: inside, entry: join(inside, "dist/cotal.js"), mapping: own.mapping } }, async (daemon, update) => {
      daemon.goneLaunch();
      daemon.goneHome();
      update.assertRefused("a launch entry deleted in place under the updated installation");
      goneCell("entry deleted in place under the updated installation prefix refuses");
    });
  } finally { rmSync(inside, { recursive: true, force: true }); }
  const node = join(installed, "runtime-node");
  try { linkSync(process.execPath, node); } catch { copyFileSync(process.execPath, node); }
  try {
    await run("gone-node-in-install", { node }, async (daemon, update) => {
      daemon.goneLaunch();
      daemon.goneHome();
      assert.equal(readlinkSync(`${daemon.proc}/exe`), node, "the daemon runs the node executable under the updated installation");
      update.assertRefused("a node executable under the updated installation");
      goneCell("node executable under the updated installation refuses");
    });
  } finally { unlinkSync(node); }
}

/** The line of a refusal that names what refused, for a red cell. */
function refusalLine(error: unknown): string {
  const lines = String((error as Error)?.message ?? error).split("\n");
  return (lines.find(line => line.includes("continuity cannot be established")) ?? lines[0] ?? "").slice(0, 300);
}

/** A cell that must admit. A failure is recorded under the cell's own name and the run goes on, so one
 *  run shows every cell that is still red; the suite ends non-zero while any is. */
async function goneRed(cell: string, reason: string, admit: () => void | Promise<void>, detail?: () => string): Promise<void> {
  try { await admit(); goneCell(`${cell} admits`); }
  catch (error) {
    goneReds.push(`${cell}: ${reason}`);
    console.log(`RED gone-home daemon ${cell} (${reason}): ${refusalLine(error)}${detail ? ` | host TCP: ${detail()}` : ""}`);
  }
}

/** The state and ports of each TCP socket a host holds, with no address, for a red line to name the
 *  connection. A state is the kernel's hex code (01 established, 0A listening). */
function describeHostTcp(pid: number): string {
  const rows = new Map<string, string>();
  for (const table of ["tcp", "tcp6"]) {
    let text: string;
    try { text = readProc(`/proc/${pid}/net/${table}`, "utf8"); } catch { continue; }
    for (const line of text.split("\n").slice(1)) {
      const field = line.trim().split(/\s+/);
      if (field.length >= 10) rows.set(field[9]!, `state ${field[3]} local ${parseInt(field[1]!.split(":")[1]!, 16)} peer ${parseInt(field[2]!.split(":")[1]!, 16)}`);
    }
  }
  try {
    const held = listFds(`/proc/${pid}/fd`).flatMap(fd => { try { return /^socket:\[(\d+)\]$/.exec(readFdLink(`/proc/${pid}/fd/${fd}`))?.[1] ?? []; } catch { return []; } });
    const found = held.flatMap(inode => rows.get(inode) ?? []);
    return found.length ? found.join("; ") : "none";
  } catch (error) { return `unreadable (${(error as NodeJS.ErrnoException).code})`; }
}

/** A cell that must refuse with today's sentence. A miss is recorded under the cell's name with the
 *  host's TCP rows and the run goes on. */
function goneRefuses(cell: string, update: UpdateFixture, pid: number): void {
  try { update.refused(cell); goneCell(`${cell} refuses`); }
  catch (error) {
    goneReds.push(`${cell}: it did not keep today's refusal`);
    console.log(`RED gone-home daemon ${cell} (it did not keep today's refusal): ${refusalLine(error)} | host TCP: ${describeHostTcp(pid)}`);
  }
}

/** What the suite does not drive, named so a run shows it. */
function notCovered(): void {
  console.log("NOT COVERED gone-home daemon the in-place route (`update --self` outside a staged layout) and the installed child that sets COTAL_UPDATE_PARENT: no cell drives either");
  console.log("NOT COVERED handover note for update-managers.ts:269 (\"user unavailable\"): it needs a live same-user process whose /proc status cannot be read, which no ordinary process gives and a stand-in would only imitate");
  console.log("NOT COVERED handover note for update-managers.ts:286 (\"verb supervise\"): it needs a live Manager whose command line, working folder or environment cannot be read; the only process the suite has for that is the dumpability stand-in binary, which is not a Manager");
  console.log("NOT COVERED gone-home daemon the \"(process {pid})\" form: it needs a start that cannot be read, and a real host always has a readable start token, so only a hand-built pin could produce it");
}

type GoneCause = "source" | "loader" | "path" | "sourcePath" | "loaderPath";

function causeText(kind: GoneCause): string {
  return {
    source: "it was started from source code",
    loader: "it was started with a custom code loader",
    path: "it was started with its own module search path (NODE_PATH)",
    sourcePath: "it was started from source code and with its own module search path (NODE_PATH)",
    loaderPath: "it was started with a custom code loader and its own module search path (NODE_PATH)",
  }[kind];
}

/** The refusal an otherwise admissible leftover gets for the one thing the update cannot bound. A
 *  function, never a module-level value: the cells run before the module reaches a later `const`. */
function causeRefusal(pid: number, kind: GoneCause): RegExp {
  const cause = causeText(kind).replace(/[()]/g, "\\$&");
  return new RegExp(`An agent host is still running on this computer \\(process ${pid}, started [^)]+ ago\\)\\. ` +
    `The Cotal folder it was started with no longer exists and ${cause}, so this update cannot tell which files it uses\\. ` +
    `If you no longer need that process, stop it with kill -TERM ${pid}, then run the update again\\.`);
}

/** A cell that must refuse with the sentence for its cause. Any other refusal, or the old sentence, is
 *  recorded red under the cell's name; admitting is a hard failure. */
function pinnedCause(cell: string, update: UpdateFixture, pid: number, kind: GoneCause): void {
  const stderr = update.refusedRaw(cell);
  if (causeRefusal(pid, kind).test(stderr) && !stderr.includes("has no proven CLI entry")) return goneCell(`${cell} refuses with its cause sentence`);
  goneReds.push(`${cell}: the refusal is not the ${kind} sentence`);
  console.log(`RED gone-home daemon ${cell} (the refusal is not the ${kind} sentence): ${refusalLine(stderr)}`);
}

/** A cell that must keep today's sentence byte for byte although a loader or NODE_PATH is also present. */
function pinnedUnchanged(cell: string, update: UpdateFixture): void {
  assert.doesNotMatch(update.refused(cell), /An agent host is still running/, `${cell}: another refusal does not print a cause sentence`);
  goneCell(`${cell} keeps today's sentence`);
}

/** Cells arranged like the reported leftover, driven through plain `cotal update`. The staged
 *  `update --self` parent is driven by checkGoneDaemonHandover; the in-place route is not driven. */
async function checkGoneDaemonPcShapes({ own, stage, root, env, server }: {
  own: { entry: string; prefix: string; mapping: string }; stage: (name: string) => GoneLaunch;
  root: string; env: NodeJS.ProcessEnv; server: string;
}): Promise<void> {
  if (!plainScope()) return skipGone("PC-shaped cells (node under the update's home, loader arguments, NODE_PATH)");
  notCovered();
  const { copyFileSync, existsSync, linkSync, readlinkSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const { spaceSegment } = await import("@cotal-ai/workspace");
  const updateRoot = (name: string) => join(root, `${name}-update`);
  const run = (name: string, options: Partial<GoneDaemonOptions>, body: (daemon: GoneDaemon, update: UpdateFixture) => Promise<void>) =>
    withGoneDaemon({ name, launch: options.launch ?? stage(name), root, env, server, ...options }, daemon => {
      // The updater keeps the runner's environment; only the host carries NODE_PATH.
      const { NODE_PATH: _hostOnly, ...updaterEnv } = daemon.peerEnv;
      return body(daemon, updateFixture(own.entry, updateRoot(name), updaterEnv, daemon.space, daemon.pid));
    });
  const argvOf = (daemon: GoneDaemon) => readFileSync(`${daemon.proc}/cmdline`, "utf8").split("\0").filter(Boolean);
  const environOf = (daemon: GoneDaemon) => readFileSync(`${daemon.proc}/environ`, "utf8").split("\0");
  const nodeUnder = (home: string): string => {
    const node = join(home, ".local/share/cotal/runtime/node/bin/node");
    mkdirSync(dirname(node), { recursive: true });
    try { linkSync(process.execPath, node); } catch { copyFileSync(process.execPath, node); }
    return node;
  };
  // The PC's three arguments: the one allowed flag, one loader-family flag with no value attached, its file URL.
  const loaderArgs = (file: string) => ["--max-semi-space-size=1", "--import", pathToFileURL(file).href];
  const sourceLaunch = (prefix: string) => {
    mkdirSync(join(prefix, "bin"), { recursive: true });
    mkdirSync(join(prefix, "loader"), { recursive: true });
    writeFileSync(join(prefix, "package.json"), JSON.stringify({ type: "module" }));
    writeFileSync(join(prefix, "bin/cotal.ts"), `console.log("manager up");\nsetInterval(() => {}, 1_000_000);\n`);
    const loader = join(prefix, "loader/loader.mjs");
    writeFileSync(loader, "export {};\n");
    return { launch: { prefix, entry: join(prefix, "bin/cotal.ts"), mapping: own.mapping } as GoneLaunch, loader, preload: loaderArgs(loader) };
  };
  const installedLoader = (name: string) => {
    const dir = join(root, `${name}-loader`), file = join(dir, "loader.mjs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "export {};\n");
    return { dir, preload: loaderArgs(file) };
  };
  const assertLoader = (daemon: GoneDaemon, entryName: string, files: string[]) => {
    const argv = argvOf(daemon);
    assert.ok(argv[1] === "--max-semi-space-size=1" && argv[2] === "--import" && argv[3]?.startsWith("file://") && argv[4]?.endsWith(entryName) && argv[5] === "__daemon-manager",
      `three arguments sit between the program and the ${entryName} entry: ${argv.slice(0, 6).join(" ")}`);
    assert.ok(files.every(file => !existsSync(file)), "the entry and the loader file no longer exist");
  };
  const assertNodePath = (daemon: GoneDaemon, entries: string[]) => assert.ok(environOf(daemon).includes(`NODE_PATH=${entries.join(":")}`), "the host has NODE_PATH set");
  const typescript = Boolean((process.features as { typescript?: unknown }).typescript);
  const missingUnder = (home: string) => ["node_modules", ".local/lib/node_modules", "lib/node"].map(path => join(home, path));

  // (a) The update is typed in a home that holds .cotal and node is installed under it. A project root counts
  // as written only in its .cotal, so each layout must admit; both are red until it does.
  const homeA = updateRoot("gone-pc-home"), nodeA = nodeUnder(homeA);
  await run("gone-pc-home", { node: nodeA }, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    assert.equal(readlinkSync(`${daemon.proc}/exe`), nodeA, "the host runs the node installed under the update's home");
    await goneRed("update typed in a home with no stack holding .cotal with node installed under it", "the project root counts as written in full", () => update.assertAdmitted("a node under a home with no stack"), () => describeHostTcp(daemon.pid));
  });
  const homeB = updateRoot("gone-pc-stack"), nodeB = nodeUnder(homeB);
  await run("gone-pc-stack", { node: nodeB }, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    // The home is registered as a stack's root with the broker address given. A registered address is a
    // port the updated home records, so one the leftover is connected to refuses, whatever the roots are.
    const stackSpace = `${daemon.space}-stack`;
    const registered = (address: string) => {
      const previous = process.env.COTAL_HOME;
      process.env.COTAL_HOME = update.updater.COTAL_HOME;
      try { recordMesh({ space: stackSpace, server: address, root: homeB, mode: "open", origin: "up", ts: new Date().toISOString() }); }
      finally { if (previous === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previous; }
      return () => rmSync(join(update.updater.COTAL_HOME!, "meshes", `${spaceSegment(stackSpace)}.json`), { force: true });
    };
    const unused = `nats://127.0.0.1:${await freePort()}`;
    const forget = registered(unused);
    try {
      await goneRed("update typed in a home holding a legacy stack with node installed under it", "the project root counts as written in full", () => update.assertAdmitted("a node under a home holding a stack"), () => describeHostTcp(daemon.pid));
    } finally { forget(); }
    const forgetShared = registered(server);
    try { goneRefuses("a registered home whose broker is the one the leftover is connected to", update, daemon.pid); }
    finally { forgetShared(); }
  });

  // (b) A loader flag. From source code only with the source entry; a custom code loader before an installed entry.
  if (!typescript) skipGone("source-entry loader cell", "needs a Node that runs .ts files (process.features.typescript is off)");
  else {
    const source = sourceLaunch(join(root, "gone-loader-src"));
    await run("gone-loader-source", { launch: source.launch, preload: source.preload }, async (daemon, update) => {
      daemon.goneLaunch();
      daemon.goneHome();
      assertLoader(daemon, "/bin/cotal.ts", [source.launch.entry, source.loader]);
      pinnedCause("started from source code through a loader whose file no longer exists", update, daemon.pid, "source");
    });
  }
  const installed = installedLoader("gone-loader-installed");
  await run("gone-loader-installed", { preload: installed.preload }, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    rmSync(installed.dir, { recursive: true });
    assertLoader(daemon, "/dist/cotal.js", [join(installed.dir, "loader.mjs")]);
    pinnedCause("an installed entry behind a loader flag", update, daemon.pid, "loader");
  });

  // (c) NODE_PATH alone, with an installed entry: a missing folder, an existing folder outside every write root,
  // three missing folders under the folder the update is typed in. A folder inside a write root is an overlap.
  const existing = join(root, "gone-node-path-existing"), inside = join(updateRoot("gone-node-path-inside"), "config", "cotal", "node-path");
  mkdirSync(existing, { recursive: true });
  mkdirSync(inside, { recursive: true });
  for (const [name, entries, cell] of [
    ["gone-node-path-missing", [join(root, "gone-node-path-absent")], "NODE_PATH naming a folder that no longer exists"],
    ["gone-node-path-existing", [existing], "NODE_PATH naming a folder outside every write root"],
    ["gone-node-path-home", missingUnder(updateRoot("gone-node-path-home")), "NODE_PATH naming three missing folders under the folder the update is typed in"],
  ] as const) {
    await run(name, { extraEnv: { NODE_PATH: entries.join(":") } }, async (daemon, update) => {
      daemon.goneLaunch();
      daemon.goneHome();
      assertNodePath(daemon, [...entries]);
      pinnedCause(cell, update, daemon.pid, "path");
    });
  }
  await run("gone-node-path-inside", { extraEnv: { NODE_PATH: inside } }, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    assertNodePath(daemon, [inside]);
    pinnedUnchanged("NODE_PATH naming a folder inside a write root", update);
  });

  // (d) Both causes together: the sentence names each that is present.
  const both = installedLoader("gone-both-installed"), bothPath = [join(root, "gone-both-path-absent")];
  await run("gone-both-installed", { preload: both.preload, extraEnv: { NODE_PATH: bothPath.join(":") } }, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    rmSync(both.dir, { recursive: true });
    assertLoader(daemon, "/dist/cotal.js", [join(both.dir, "loader.mjs")]);
    assertNodePath(daemon, bothPath);
    pinnedCause("a custom code loader and NODE_PATH together", update, daemon.pid, "loaderPath");
  });
  if (!typescript) return skipGone("source-entry cells with both causes and the PC-shaped cell", "needs a Node that runs .ts files (process.features.typescript is off)");
  const sourceBoth = sourceLaunch(join(root, "gone-both-src")), sourceBothPath = [join(root, "gone-both-src-path-absent")];
  await run("gone-both-source", { launch: sourceBoth.launch, preload: sourceBoth.preload, extraEnv: { NODE_PATH: sourceBothPath.join(":") } }, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    assertLoader(daemon, "/bin/cotal.ts", [sourceBoth.launch.entry, sourceBoth.loader]);
    assertNodePath(daemon, sourceBothPath);
    pinnedCause("source code and NODE_PATH together", update, daemon.pid, "sourcePath");
  });
  // The PC's shape: node, the bin/cotal.ts entry, the loader file and three missing NODE_PATH folders, all under the home the update is typed in.
  const homeC = updateRoot("gone-pc-combined"), nodeC = nodeUnder(homeC), pc = sourceLaunch(join(homeC, "pc-src")), pcPath = missingUnder(homeC);
  await run("gone-pc-combined", { launch: pc.launch, node: nodeC, preload: pc.preload, extraEnv: { NODE_PATH: pcPath.join(":") } }, async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    assert.equal(readlinkSync(`${daemon.proc}/exe`), nodeC, "the host runs the node installed under the update's home");
    assertLoader(daemon, "/bin/cotal.ts", [pc.launch.entry, pc.loader]);
    assertNodePath(daemon, pcPath);
    assert.ok(pcPath.every(path => !existsSync(path)), "every NODE_PATH folder is missing");
    pinnedCause("the reported leftover's shape: node, entry, loader and NODE_PATH under the home the update is typed in", update, daemon.pid, "sourcePath");
  });

  // (e) Another refusal keeps today's sentence byte for byte although a loader and NODE_PATH are also present.
  const extra = (name: string) => ({ preload: installedLoader(name).preload, extraEnv: { NODE_PATH: join(root, `${name}-path-absent`) } });
  await run("gone-other-home", extra("gone-other-home"), async (daemon, update) => {
    daemon.goneLaunch();
    pinnedUnchanged("a home that exists, with a loader and NODE_PATH also present", update);
  });
  await run("gone-other-child", extra("gone-other-child"), async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    const children = () => readFileSync(`${daemon.proc}/task/${daemon.pid}/children`, "utf8").trim();
    daemon.control({ child: true });
    await waitUntil("fixture daemon did not start a child", () => children() !== "");
    pinnedUnchanged("a live child, with a loader and NODE_PATH also present", update);
  });
  await run("gone-other-overlap", extra("gone-other-overlap"), async (daemon, update) => {
    daemon.goneLaunch();
    daemon.goneHome();
    const held = () => listFds(`${daemon.proc}/fd`).some(fd => { try { return readFdLink(`${daemon.proc}/fd/${fd}`) === daemon.heldReference; } catch { return false; } });
    writeFileSync(daemon.heldReference, "");
    try {
      await waitUntil("fixture host did not hold the updated home's file", held);
      pinnedUnchanged("an open file in the updated home's state, with a loader and NODE_PATH also present", update);
    } finally { rmSync(daemon.heldReference, { force: true }); }
  });
}

type HandoverHost = { kind: "unbounded"; cause: GoneCause } | { kind: "unproven" } | { kind: "record"; path: string };
interface HandoverRun { output: string; code: number | null; signal: NodeJS.Signals | null; requests: string[]; stray: string[] }

/** One named line per check, so a red run says which of them the note fails. */
function handoverCheck(cell: string, check: string, ok: boolean, detail: string): void {
  if (ok) return goneCell(`${cell}: ${check}`);
  goneReds.push(`${cell}: ${check}`);
  console.log(`RED gone-home daemon ${cell} (${check}): ${detail}`);
}

/** What the staged `update --self` run printed around the retained-Manager note, then each check on the note. */
function checkHandoverNote(cell: string, run: HandoverRun, host: HandoverHost, pid: number): void {
  const lines = run.output.split("\n");
  const at = lines.findIndex(line => line.startsWith("Managers outside the machine daemon were not all read ("));
  const note = at >= 0 ? lines[at]! : undefined;
  console.log(`OBSERVED gone-home daemon ${cell}: exit=${run.code ?? `signal ${run.signal}`} note=${note === undefined ? "none printed" : JSON.stringify(note)}`);
  if (note === undefined) console.log(`OBSERVED gone-home daemon ${cell}: whole output=${JSON.stringify(run.output)}`);
  else console.log(`OBSERVED gone-home daemon ${cell}: lines before=${JSON.stringify(lines.slice(Math.max(0, at - 4), at))} lines after=${JSON.stringify(lines.slice(at + 1, at + 5))}`);
  console.log(`OBSERVED gone-home daemon ${cell}: registry requests=${JSON.stringify(run.requests)}`);
  const refusing = lines.find(line => /✗|refused|cannot be established/.test(line));
  handoverCheck(cell, "the note is printed", note !== undefined, `the run printed no note; first refusing line: ${JSON.stringify(refusing)}`);
  handoverCheck(cell, "the update carried on: exit code 0", run.code === 0, `exit=${run.code} signal=${run.signal}`);
  const next = lines.findIndex((line, index) => at >= 0 && index > at && line.includes("new version installed and verified"));
  handoverCheck(cell, "the update carried on: the next step's line follows the note", next > at && at >= 0, "no \"new version installed and verified\" line after the note");
  handoverCheck(cell, "only the fixture registry was used", run.stray.length === 0 && !/npmjs\.org/.test(run.output), `requests the fixture does not serve: ${JSON.stringify(run.stray)}`);
  if (note === undefined) return;
  for (const text of ["kill -TERM", "run the update again", "retry once it exits", "confirm this is still the named process", "No package or connector was installed or replaced",
    "stop it through its original host", "inspect the named local process", "restore its identity record", "before retrying"])
    handoverCheck(cell, `the note does not carry "${text}"`, !note.includes(text), "the note carries it");
  const frame = "Managers outside the machine daemon were not all read (";
  if (host.kind === "record") {
    const wanted = `${frame}local Manager continuity cannot be established: unresolved process record ${host.path}); each keeps running the version it loaded`;
    return handoverCheck(cell, "the note names the cause only", note === wanted, `wanted ${JSON.stringify(wanted)}`);
  }
  if (host.kind === "unproven") {
    const wanted = new RegExp(`^${frame.replace("(", "\\(")}local Manager continuity cannot be established: Manager pid ${pid}, user ${process.getuid!()}, verb __daemon-manager has no proven CLI entry and may hold this installation's state; started [^;]+\\)\\); each keeps running the version it loaded$`);
    return handoverCheck(cell, "the note ends at the start time", wanted.test(note), "the note is not the unproven host's cause cut before the advice");
  }
  const age = /process \d+, started ([^)]+) ago\)/.exec(note)?.[1];
  const wanted = age === undefined ? undefined : `${frame}an agent host is still running (process ${pid}, started ${age} ago); the Cotal folder it was started with no longer exists and ${causeText(host.cause)}, so this update cannot tell which files it uses); each keeps running the version it loaded`;
  handoverCheck(cell, "the note names the cause only", note === wanted, `wanted ${JSON.stringify(wanted)}`);
}

/** A registry on loopback that serves one release above the installed one, whose staged copy declares a
 *  pre-install check that reports no daemon, so the real `update --self` parent reaches its Manager step.
 *  It answers nothing else and lists what it was asked, so a request anywhere else is visible. */
async function startHandoverRegistry(root: string, name: string, version: string) {
  const { createHash } = await import("node:crypto");
  const dir = join(root, `${name}-target`), pkg = join(dir, "package"), archive = join(root, `${name}-target.tgz`);
  mkdirSync(join(pkg, "dist"), { recursive: true });
  const entry = `#!/usr/bin/env node\nconsole.log('cotal-ai ${version}');\n`;
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version, bin: { cotal: "dist/cotal.js" }, cotalPreinstall: { v: 1, entry: "dist/preinstall.js" } }));
  writeFileSync(join(pkg, "dist/cotal.js"), entry, { mode: 0o755 });
  writeFileSync(join(pkg, "dist/cotal-program.js"), entry.replace(/^#!.*\n/, ""));
  writeFileSync(join(pkg, "dist/preinstall.js"), `const { nonce, installedEntry } = JSON.parse(process.argv[2]); console.log('COTAL_PREINSTALL_RESULT ' + JSON.stringify({ v: 1, nonce, installedEntry, hostedSpaces: [], occupied: 0, admission: { disposition: 'restart-empty', occupied: 0, hostedSpaces: [] } }));\n`);
  const packed = spawnSync("tar", ["-czf", archive, "-C", dir, "package"], { encoding: "utf8", timeout: 20_000 });
  assert.equal(packed.status, 0, packed.stderr);
  const bytes = readFileSync(archive), requests: string[] = [], stray: string[] = [];
  let origin = "";
  const server = createServer((request, response) => {
    const path = decodeURIComponent((request.url ?? "").split("?")[0]!);
    requests.push(`${request.method} ${path}`);
    if (path === `/${version}.tgz`) return void response.end(bytes);
    if (path !== "/cotal-ai") { stray.push(`${request.method} ${path}`); return void response.writeHead(404).end("not served by the fixture"); }
    response.setHeader("Content-Type", "application/json");
    response.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: version }, time: { [version]: new Date().toISOString() }, versions: { [version]: {
      name: "cotal-ai", version, bin: { cotal: "dist/cotal.js" }, cotalPreinstall: { v: 1, entry: "dist/preinstall.js" },
      dist: { tarball: `${origin}/${version}.tgz`, integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}` } } } }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
    rmSync(archive, { force: true });
  };
  return { origin, requests, stray, close };
}

/** The staged `update --self` parent is the one process that prints the note about Managers outside the
 *  machine daemon: it reads the census after it has installed the new version beside the running one and
 *  before it switches to it. The cells run it for real, in an installed layout beside a leftover host,
 *  against a loopback registry. */
async function checkGoneDaemonHandover({ stage, root, env, server }: {
  stage: (name: string) => GoneLaunch; root: string; env: NodeJS.ProcessEnv; server: string;
}): Promise<void> {
  if (!plainScope()) return skipGone("handover cells (loader, NODE_PATH, unproven host)");
  const { copyFileSync, cpSync, existsSync, realpathSync, symlinkSync } = await import("node:fs");
  const { dirname } = await import("node:path");
  const { pathToFileURL } = await import("node:url");
  const repo = join(import.meta.dirname, "../../..");
  const installedVersion = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")).version as string;
  const parts = /^(\d+)\.(\d+)\.(\d+)$/.exec(installedVersion);
  assert.ok(parts, `the installed version ${installedVersion} is a plain release number`);
  const target = `${parts[1]}.${parts[2]}.${Number(parts[3]) + 1}`;
  const install = (name: string) => {
    const prefix = join(root, `${name}-installed`), pkg = join(prefix, "lib/node_modules/cotal-ai");
    cpSync(join(repo, "bin/dist"), join(pkg, "dist"), { recursive: true });
    copyFileSync(join(repo, "bin/package.json"), join(pkg, "package.json"));
    symlinkSync(join(repo, "bin/node_modules"), join(pkg, "node_modules"));
    mkdirSync(join(prefix, "bin"));
    symlinkSync("../lib/node_modules/cotal-ai/dist/cotal.js", join(prefix, "bin/cotal"));
    return { prefix, entry: realpathSync(join(pkg, "dist/cotal.js")) };
  };
  const loaderFiles = (name: string) => {
    const dir = join(root, `${name}-loader`), file = join(dir, "loader.mjs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, "export {};\n");
    return { dir, preload: ["--max-semi-space-size=1", "--import", pathToFileURL(file).href] };
  };
  const cell = async (name: string, label: string, host: HandoverHost, options: Partial<GoneDaemonOptions>,
    arrange: (daemon: GoneDaemon) => Promise<void>, plainControl = false) => withGoneDaemon({ name, launch: stage(name), root, env, server, ...options }, async daemon => {
    daemon.goneLaunch();
    daemon.goneHome();
    await arrange(daemon);
    const { NODE_PATH: _hostOnly, ...updaterEnv } = daemon.peerEnv;
    const installed = install(name), updateRoot = join(root, `${name}-update`);
    const fixture = updateFixture(installed.entry, updateRoot, updaterEnv, daemon.space, daemon.pid);
    if (plainControl && host.kind === "unbounded") {
      plainRouteControl(label, fixture, daemon.pid, host.cause);
      installerReconcileControl(label, fixture, installed.entry, daemon.pid, host.cause);
    }
    await handover(name, label, host, daemon.pid, installed, updateRoot, fixture, () => fixture.assertManagerStillRunning(label));
  });
  const handover = async (name: string, label: string, host: HandoverHost, pid: number, installed: { prefix: string; entry: string },
    updateRoot: string, fixture: UpdateFixture, after: () => void) => {
    const registry = await startHandoverRegistry(root, name, target);
    const childEnv: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(fixture.updater).filter(([key]) => !/^npm_config_|^(?:https?_proxy|all_proxy|no_proxy)$/i.test(key))),
      PATH: env.PATH, npm_config_registry: registry.origin, npm_config_cache: join(root, `${name}-npm-cache`), npm_config_prefix: installed.prefix,
      npm_config_userconfig: join(root, `${name}-userconfig`), npm_config_globalconfig: join(root, `${name}-globalconfig`),
      npm_config_update_notifier: "false", npm_config_audit: "false", npm_config_fund: "false",
      HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1" };
    const child = spawn(process.execPath, [installed.entry, "update", "--self", "--plain"], { cwd: updateRoot, env: childEnv, stdio: ["ignore", "pipe", "pipe"], detached: true });
    const cleanup = ownUpdateGroup(child, 240_000);
    let output = "";
    for (const pipe of [child.stdout, child.stderr]) pipe.on("data", chunk => { output += chunk; });
    try {
      const [code, signal] = await once(child, "close") as [number | null, NodeJS.Signals | null];
      checkHandoverNote(label, { output, code, signal, requests: registry.requests, stray: registry.stray }, host, pid);
      after();
    } finally {
      await cleanup();
      await registry.close();
      for (const path of [installed.prefix, join(root, `${name}-npm-cache`)]) rmSync(path, { recursive: true, force: true });
    }
  };
  const loader = loaderFiles("gone-handover-loader");
  await cell("gone-handover-loader", "handover, a custom code loader", { kind: "unbounded", cause: "loader" }, { preload: loader.preload }, async daemon => {
    rmSync(loader.dir, { recursive: true });
    assert.ok(readFileSync(`${daemon.proc}/cmdline`, "utf8").split("\0").includes("--import") && !existsSync(loader.dir), "the host runs behind a loader whose file no longer exists");
  }, true);
  const absent = join(root, "gone-handover-path-absent");
  await cell("gone-handover-path", "handover, NODE_PATH", { kind: "unbounded", cause: "path" }, { extraEnv: { NODE_PATH: absent } }, async daemon => {
    assert.ok(readFileSync(`${daemon.proc}/environ`, "utf8").split("\0").includes(`NODE_PATH=${absent}`), "the host has NODE_PATH set");
  });
  await cell("gone-handover-unproven", "handover, an unproven host", { kind: "unproven" }, {}, async daemon => {
    const children = () => readFileSync(`${daemon.proc}/task/${daemon.pid}/children`, "utf8").trim();
    daemon.control({ child: true });
    await waitUntil("fixture daemon did not start a child", () => children() !== "");
  });
  // A registered space whose Manager record holds no process number: the census cannot resolve it
  // (update-managers.ts blocked()). No host is involved; the record is the whole arrangement.
  const { canonicalLocalProcessPath, MANAGER_PIDFILE } = await import("@cotal-ai/workspace");
  const name = "gone-handover-record", project = join(root, `${name}-project`), space = `${name}-${process.pid}`;
  mkdirSync(join(project, ".cotal"), { recursive: true, mode: 0o700 });
  const pidfile = canonicalLocalProcessPath(MANAGER_PIDFILE, { root: project, space });
  mkdirSync(dirname(pidfile), { recursive: true, mode: 0o700 });
  writeFileSync(pidfile, "not-a-process-number\n", { mode: 0o600 });
  const installed = install(name), updateRoot = join(root, `${name}-update`);
  const fixture = updateFixture(installed.entry, updateRoot, env, space, process.pid);
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = fixture.updater.COTAL_HOME;
  try { recordMesh({ space, server, root: project, mode: "open", origin: "manual", ts: new Date().toISOString() }); }
  finally { if (previousHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = previousHome; }
  await handover(name, "handover, an unresolved Manager record", { kind: "record", path: pidfile }, process.pid, installed, updateRoot, fixture, () => {});
}

/** The refusal for a leftover the update cannot bound: three sentences, none about what was installed. */
function unboundedSentence(pid: number, age: string, cause: GoneCause): string {
  return `An agent host is still running on this computer (process ${pid}, started ${age} ago). The Cotal folder it was started with no longer exists and ${causeText(cause)}, ` +
    `so this update cannot tell which files it uses. If you no longer need that process, stop it with kill -TERM ${pid}, then run the update again.`;
}

/** Prints a refusing route's stderr, then checks it is the three-sentence text exactly and says nothing about what was installed. */
function checkLeftoverRefusal(label: string, stderr: string, pid: number, cause: GoneCause): void {
  console.log(`OBSERVED gone-home daemon ${label}: refusal=${JSON.stringify(stderr)}`);
  const age = new RegExp(`An agent host is still running on this computer \\(process ${pid}, started ([^)]+) ago\\)\\. `).exec(stderr)?.[1];
  const whole = age === undefined ? undefined : unboundedSentence(pid, age, cause);
  handoverCheck(label, "the refusal is the three-sentence text exactly", whole !== undefined && stderr.includes(whole), `wanted ${JSON.stringify(whole)}`);
  handoverCheck(label, "the refusal does not carry \"No package or connector was installed or replaced\"", !stderr.includes("No package or connector was installed or replaced"), "the refusal carries it");
}

/** The same leftover on the plain route still refuses, with the three-sentence text. */
function plainRouteControl(label: string, fixture: UpdateFixture, pid: number, cause: GoneCause): void {
  let stderr: string;
  try { stderr = fixture.refusedRaw(`${label} on the plain route`); }
  catch (error) { return handoverCheck(`${label}, plain route`, "the plain route still refuses", false, refusalLine(error)); }
  checkLeftoverRefusal(`${label}, plain route`, stderr, pid, cause);
}

/** The command install.sh runs after it installs the package (install.sh:1668), run here directly. It is the
 *  installer's reconcile command, not the installer: no package is installed and install.sh is not driven. */
function installerReconcileControl(label: string, fixture: UpdateFixture, entry: string, pid: number, cause: GoneCause): void {
  const result = spawnSync(process.execPath, [entry, "update"], { cwd: fixture.updater.HOME, encoding: "utf8", timeout: 60_000, env: { ...fixture.updater, COTAL_INSTALL_RECONCILE: "1" } });
  const name = `${label}, the installer's reconcile command (COTAL_INSTALL_RECONCILE=1 cotal update), not install.sh`;
  if (result.error || result.status !== 1) return handoverCheck(name, "the command refuses with exit 1", false, `status=${result.status} signal=${result.signal} error=${result.error?.message} output=${JSON.stringify(result.stdout + result.stderr)}`);
  checkLeftoverRefusal(name, result.stderr, pid, cause);
  fixture.assertManagerStillRunning(name);
}

async function checkDeletedServiceManagerUpdate({ entry, launch, root, env, server }: {
  entry: string; launch: { entry: string; prefix: string }; root: string; env: NodeJS.ProcessEnv; server: string;
}): Promise<void> {
  const { appendFileSync, existsSync, readlinkSync } = await import("node:fs");
  const { serviceInstances, serviceInstanceStore } = await import("../src/lib/service-instances.js");
  const project = join(root, "deleted-service-project");
  mkdirSync(project, { mode: 0o700 });
  mkdirSync(join(project, ".cotal"), { mode: 0o700 });
  const space = `deleted-service-${process.pid}`;
  const previousHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = env.COTAL_HOME;
  try { recordMesh({ space, server, root: project, mode: "open", origin: "manual", ts: new Date().toISOString() }); }
  finally { process.env.COTAL_HOME = previousHome; }
  await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 50, delayMs: 100 });
  const moveCwd = join(launch.prefix, "move-cwd");
  const heldReference = join(root, "deleted-service-update", ".cotal", "held-reference");
  // Keep the registered project and its live records intact. Move only the service child's cwd
  // into its disposable launch tree after the controller has established native readiness.
  appendFileSync(launch.entry, `\nimport { existsSync as fixtureExists, openSync as fixtureOpen, closeSync as fixtureClose } from "node:fs";
if (process.argv.includes("__service-manager")) {
  let held;
  let moved = false;
  const waitForFixtureCwd = setInterval(() => {
    if (!moved && fixtureExists(${JSON.stringify(moveCwd)})) {
      process.chdir(${JSON.stringify(launch.prefix)});
      moved = true;
    }
    if (fixtureExists(${JSON.stringify(heldReference)})) held ??= fixtureOpen(${JSON.stringify(heldReference)}, "r");
    else if (held !== undefined) { fixtureClose(held); held = undefined; }
  }, 25);
  waitForFixtureCwd.unref();
}\n`);
  const controller = spawn(process.execPath, [launch.entry, "manager", "start", "--foreground", "--plain", "--space", space,
    "--console-port", "0"], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
  const release = teardownOnSignal(controller);
  let output = "";
  let ownedManager: { pid: number; token: string } | undefined;
  for (const pipe of [controller.stdout, controller.stderr]) pipe.on("data", chunk => { output += chunk; });
  try {
    await once(controller, "spawn");
    const deadline = Date.now() + 60_000;
    const ready = () => /Owned (?:service )?process running/.test(output);
    while (!ready() && controller.exitCode === null && controller.signalCode === null && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 25));
    assert.ok(ready(), output);

    process.env.COTAL_HOME = env.COTAL_HOME;
    let manager;
    let stateDirectory;
    try { manager = serviceInstances(space, "manager")[0]; stateDirectory = serviceInstanceStore(space).directory(); }
    finally { process.env.COTAL_HOME = previousHome; }
    const pin = manager?.record.value.process;
    assert.ok(manager?.record.value.state === "running" && pin && stateDirectory, "controller records the running service child");
    assert.deepEqual(identityRecord(pin.pid), pin);
    const argv = readFileSync(`/proc/${pin.pid}/cmdline`, "utf8").split("\0");
    assert.ok(argv.includes(launch.entry) && argv.includes("__service-manager"), "the service child loaded the copy about to be deleted");
    ownedManager = pin;
    const cwd = `/proc/${pin.pid}/cwd`;
    writeFileSync(moveCwd, "");
    const moveDeadline = Date.now() + 5_000;
    while (readlinkSync(cwd) !== launch.prefix && Date.now() < moveDeadline)
      await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(readlinkSync(cwd), launch.prefix);
    rmSync(launch.prefix, { recursive: true });
    assert.equal(existsSync(launch.entry), false, "the service Manager's entire launch copy was deleted");
    assert.equal(readlinkSync(cwd), `${launch.prefix} (deleted)`);
    const checkVetoes = await deletedServiceVetoes({ project, space, server, pin, peerEnv: env, instancePath: manager.path, heldReference, install: launch.prefix,
      stateDirectory, instanceId: manager.name, launchRequestId: manager.record.value.launchRequestId, entry });
    await checkUnrelatedManagerUpdate(entry, join(root, "deleted-service-update"), env, space, pin.pid, checkVetoes);
  } finally {
    await killAndAwaitExit(controller);
    release();
    // The controller normally reaps its child. A deleted cwd can break its graceful teardown.
    if (ownedManager) {
      const current = identityRecord(ownedManager.pid);
      if ("token" in current && current.token === ownedManager.token) {
        try { process.kill(ownedManager.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
    }
  }
}

async function deletedServiceVetoes({ project, space, server, pin, peerEnv, instancePath, heldReference, install, stateDirectory, instanceId, launchRequestId, entry }: {
  project: string; space: string; server: string; pin: { pid: number; token: string }; peerEnv: NodeJS.ProcessEnv;
  instancePath: string; heldReference: string; install: string; stateDirectory: string; instanceId: string; launchRequestId: string; entry: string;
}): Promise<(fixture: UnrelatedUpdateFixture) => Promise<void>> {
  const { copyFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync } = await import("node:fs");
  const { basename } = await import("node:path");
  const { canonicalLocalProcessPath, identityPinPath, MANAGER_PIDFILE, serviceIdentityPath, serviceStartupPath, spaceSegment } = await import("@cotal-ai/workspace");
  const context = { space, instanceId, launchRequestId, stateDirectory };
  const registry = join(peerEnv.COTAL_HOME!, "meshes", `${spaceSegment(space)}.json`);
  const definition = join(stateDirectory, "../definitions", `${spaceKey("manager")}.json`);
  const pidfile = canonicalLocalProcessPath(MANAGER_PIDFILE, { root: project, space });
  return async ({ updater, assertRefused }) => {
    const configAlias = join(updater.HOME!, "peer-config");
    symlinkSync(peerEnv.XDG_CONFIG_HOME!, configAlias);
    try { assertRefused("aliased connector config", { XDG_CONFIG_HOME: configAlias }); }
    finally { unlinkSync(configAlias); }
    assertRefused("shared runtime", { XDG_RUNTIME_DIR: peerEnv.XDG_RUNTIME_DIR });
    assertRefused("shared seat root", { COTAL_SEAT_ROOT: join(peerEnv.HOME!, ".cotal", "seats") });
    assertRefused("deleted launch install overlaps the updater's seat state", { COTAL_SEAT_ROOT: install });

    const localServiceRoot = join(updater.COTAL_HOME!, "services");
    const localInstances = join(localServiceRoot, spaceKey(space), "instances");
    mkdirSync(localInstances, { recursive: true, mode: 0o700 });
    copyFileSync(instancePath, join(localInstances, basename(instancePath)));
    try { assertRefused("local instance records this lifetime outside the mesh registry"); }
    finally { rmSync(localServiceRoot, { recursive: true }); }

    const oldHome = process.env.COTAL_HOME;
    process.env.COTAL_HOME = updater.COTAL_HOME;
    try { recordMesh({ space, server, root: project, mode: "open", origin: "manual", ts: new Date().toISOString() }); }
    finally { process.env.COTAL_HOME = oldHome; }
    const localRegistry = join(updater.COTAL_HOME!, "meshes", `${spaceSegment(space)}.json`);
    try { assertRefused("the local registry records the project and its live Manager"); }
    finally { unlinkSync(localRegistry); }

    for (const [label, path] of [["registration", registry], ["definition", definition], ["instance", instancePath],
      ["identity", serviceIdentityPath(context)], ["serving receipt", serviceStartupPath(context)], ["project pid pin", identityPinPath(pidfile)]] as const) {
      const aside = `${path}.fixture-aside`;
      renameSync(path, aside);
      try { assertRefused(`missing ${label}`); }
      finally { renameSync(aside, path); }
    }
    const pinPath = identityPinPath(pidfile);
    const priorPin = readFileSync(pinPath);
    writeFileSync(pinPath, `${pin.pid} ${BigInt(pin.token) + 1n}\n`);
    try { assertRefused("mismatched project lifetime"); }
    finally { writeFileSync(pinPath, priorPin); }
    const fds = `/proc/${pin.pid}/fd`;
    const waitForReference = async (expected: boolean) => {
      const deadline = Date.now() + 5_000;
      for (;;) {
        const held = readdirSync(fds).some(fd => {
          try { return [heldReference, `${heldReference} (deleted)`].includes(readlinkSync(join(fds, fd))); }
          catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
        });
        if (held === expected) return;
        assert.ok(Date.now() < deadline, "fixture Manager did not change its held file reference");
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    };
    writeFileSync(heldReference, "");
    try { await waitForReference(true); assertRefused("open file in updated project state"); }
    finally { unlinkSync(heldReference); await waitForReference(false); }
    await checkDeletedServiceKernelVetoes(entry, pin, updater, heldReference, serviceStartupPath(context));
  };
}

async function checkDeletedServiceKernelVetoes(entry: string, pin: { pid: number; token: string }, env: NodeJS.ProcessEnv,
  localPath: string, startupReceipt: string): Promise<void> {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { localUpdateManagers } = await import("../src/lib/update-managers.js");
  const { supervisorMayServe } = await import("../src/lib/manager-proc.js");
  const { randomUUID } = await import("node:crypto");
  const read = fs.readFileSync;
  const proc = `/proc/${pin.pid}`;
  const sockets = fs.readdirSync(`${proc}/fd`).flatMap(fd => {
    try { return /^socket:\[(\d+)\]$/.exec(fs.readlinkSync(join(proc, "fd", fd)))?.[1] ?? []; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  });
  assert.ok(sockets.length, "the broker-connected Manager has an open socket");
  const cwd = process.cwd();
  const keys = ["HOME", "COTAL_HOME", "XDG_CONFIG_HOME", "XDG_RUNTIME_DIR", "COTAL_SEAT_ROOT"] as const;
  const previous = keys.map(key => process.env[key]);
  try {
    process.chdir(env.HOME!);
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    for (const mode of ["unreadable maps", "overlapping mapping", "overlapping socket", "changed start token"] as const) {
      let checkedMaps = false;
      fs.readFileSync = ((path: Parameters<typeof read>[0], ...args: unknown[]) => {
        if (path === `${proc}/maps`) {
          checkedMaps = true;
          if (mode === "unreadable maps") throw Object.assign(new Error("fixture maps permission denied"), { code: "EACCES" });
          if (mode === "overlapping mapping") return `${String(Reflect.apply(read, fs, [path, ...args]))}1-2 rw-p 0 00:00 1 ${localPath}\n`;
        }
        if (path === `${proc}/net/unix` && mode === "overlapping socket") {
          return `${String(Reflect.apply(read, fs, [path, ...args]))}0: 0 0 0 1 01 ${sockets[0]} ${localPath}\n`;
        }
        if (path === `${proc}/stat` && checkedMaps && mode === "changed start token") {
          const stat = String(Reflect.apply(read, fs, [path, ...args])), end = stat.lastIndexOf(")") + 2;
          const fields = stat.slice(end).split(" ");
          fields[19] = String(BigInt(pin.token) + 1n);
          return stat.slice(0, end) + fields.join(" ");
        }
        return Reflect.apply(read, fs, [path, ...args]);
      }) as typeof read;
      syncBuiltinESMExports();
      try {
        assert.throws(() => localUpdateManagers({}, entry), new RegExp(`Manager pid ${pin.pid}.*has no proven CLI entry`), mode);
        checkedMaps = false;
        assert.throws(() => supervisorMayServe(`deleted-service-${process.pid}`, entry), new RegExp(`supervise pid ${pin.pid}.*has no proven CLI entry`), mode);
      } finally { fs.readFileSync = read; syncBuiltinESMExports(); }
      assert.deepEqual(identityRecord(pin.pid), pin, `${mode} leaves the original Manager lifetime in place`);
    }
    // The protected reader opens the file and reads through its descriptor; change only the
    // decoded second receipt, keeping the real file and the child untouched.
    const parse = JSON.parse;
    const receipt = read(startupReceipt, "utf8");
    let reads = 0;
    JSON.parse = ((input: string, ...args: unknown[]) => {
      const value = Reflect.apply(parse, JSON, [input, ...args]);
      if (input === receipt && ++reads === 2) value.launchRequestId = randomUUID();
      return value;
    }) as typeof JSON.parse;
    try {
      assert.throws(() => localUpdateManagers({}, entry), new RegExp(`Manager pid ${pin.pid}.*has no proven CLI entry`));
      assert.equal(reads, 2, "the receipt changed between the two native startup reads");
      reads = 0;
      assert.throws(() => supervisorMayServe(`deleted-service-${process.pid}`, entry), new RegExp(`supervise pid ${pin.pid}.*has no proven CLI entry`));
      assert.equal(reads, 2, "the target guard also rechecks the native startup receipt");
    } finally { JSON.parse = parse; }
    assert.deepEqual(identityRecord(pin.pid), pin, "a changed startup receipt leaves the original Manager lifetime in place");
  } finally {
    process.chdir(cwd);
    keys.forEach((key, index) => {
      const value = previous[index];
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    });
  }
}

interface UnrelatedUpdateFixture {
  updater: NodeJS.ProcessEnv;
  assertRefused(cell: string, extra?: NodeJS.ProcessEnv): void;
}

interface UpdateFixture extends UnrelatedUpdateFixture {
  update(extra?: NodeJS.ProcessEnv): ReturnType<typeof spawnSync>;
  /** assertRefused, returning the refusal's text. `check` is the pattern of the check that may refuse. */
  refused(cell: string, extra?: NodeJS.ProcessEnv, check?: string): string;
  /** A refusal's stderr with only the exit status and the live process asserted, for a sentence the cell checks itself. */
  refusedRaw(cell: string, extra?: NodeJS.ProcessEnv): string;
  assertAdmitted(cell: string): void;
  assertManagerStillRunning(cell: string): void;
}

/** The kind and kernel state of each descriptor a host holds, with no paths, for a failure message. */
function describeHostFds(pid: number): string {
  const rows = (table: string) => { try { return readProc(`/proc/${pid}/net/${table}`, "utf8").split("\n").map(line => line.trim().split(/\s+/)); } catch { return []; } };
  const unix = new Map(rows("unix").map(field => [field[6], `unix state ${field[5]}${field[7]?.startsWith("/") ? " bound" : ""}`] as const));
  const tcp = new Map([...rows("tcp"), ...rows("tcp6")].map(field => [field[9], `tcp state ${field[3]}`] as const));
  try {
    return listFds(`/proc/${pid}/fd`).sort((a, b) => Number(a) - Number(b)).map(fd => {
      let link: string;
      try { link = readFdLink(`/proc/${pid}/fd/${fd}`); } catch { return `${fd}:gone`; }
      const inode = /^socket:\[(\d+)\]$/.exec(link)?.[1];
      if (inode) return `${fd}:${unix.get(inode) ?? tcp.get(inode) ?? "socket of unknown kind"}`;
      return `${fd}:${link.startsWith("/") ? (link.endsWith(" (deleted)") ? "deleted file" : "file") : link.replace(/\[\d+\]/, "")}`;
    }).join(", ");
  } catch (error) { return `unreadable (${(error as NodeJS.ErrnoException).code})`; }
}

function updateFixture(entry: string, root: string, env: NodeJS.ProcessEnv, space: string, pid: number): UpdateFixture {
  const version = JSON.parse(readFileSync(join(entry, "../../package.json"), "utf8")).version as string;
  const seed = join(root, "config/cotal/seed");
  mkdirSync(seed, { recursive: true, mode: 0o700 });
  for (const dir of [".cotal", "state", "runtime", "tools"]) mkdirSync(join(root, dir), { mode: 0o700 });
  // Model an install whose operator removed the built-ins. Only version discovery needs npm.
  for (const file of ["authority.json", "authority.bak.json"])
    writeFileSync(join(seed, file), JSON.stringify({ everSeeded: SEED_BUILTINS }), { mode: 0o600 });
  writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: version }), { mode: 0o600 });
  writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: version }), { mode: 0o600 });
  writeFileSync(join(root, "tools/npm"), `#!/bin/sh
case "$1 $2" in
  'view cotal-ai@latest') printf '"%s"\n' '${version}' ;;
  '--version ') printf '11.0.0\n' ;;
  *) exit 97 ;;
esac
`, { mode: 0o700 });
  const pin = identityRecord(pid);
  assert.ok("token" in pin);
  const assertManagerStillRunning = (cell: string) => {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    assert.doesNotMatch(stat.slice(stat.lastIndexOf(")") + 2), /^[TtZXx] /, `${cell} leaves the Manager running`);
    assert.deepEqual(identityRecord(pid), pin, `${cell} leaves the original Manager lifetime in place`);
  };
  const updater = { ...env, HOME: root, COTAL_HOME: join(root, "state"), XDG_CONFIG_HOME: join(root, "config"),
    XDG_RUNTIME_DIR: join(root, "runtime"), PATH: `${join(root, "tools")}:${env.PATH}` };
  const update = (extra: NodeJS.ProcessEnv = {}) => spawnSync(process.execPath, [entry, "update", "--plain"], {
    cwd: root, encoding: "utf8", timeout: 30_000, env: { ...updater, ...extra },
  });
  const refusedRaw = (cell: string, extra?: NodeJS.ProcessEnv): string => {
    const result = update(extra);
    assertManagerStillRunning(cell);
    assert.ifError(result.error);
    assert.equal(result.status, 1, `${cell}: ${result.stdout}${result.stderr}`);
    return result.stderr;
  };
  const refused = (cell: string, extra?: NodeJS.ProcessEnv, check = "installed connector reconciliation admission"): string => {
    const result = update(extra);
    assertManagerStillRunning(cell);
    assert.ifError(result.error);
    assert.equal(result.status, 1, `${cell}: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, new RegExp(`${check}:.*Manager pid ${pid}, user ${process.getuid!()}, verb \\S+ has no proven CLI entry and may hold this installation's state;`), cell);
    assert.ok(result.stderr.includes(`kill -TERM ${pid}`), result.stderr);
    return result.stderr;
  };
  const assertRefused = (cell: string, extra?: NodeJS.ProcessEnv): void => { refused(cell, extra); };
  const assertAdmitted = (cell: string) => {
    const result = update();
    assertManagerStillRunning(cell);
    assert.ifError(result.error);
    assert.equal(result.status, 0, `${cell}: ${result.stdout}${result.stderr}\nhost descriptors: ${describeHostFds(pid)}`);
    assert.match(result.stdout, /connector integrations refreshed/);
    assert.ok(readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(space));
  };
  return { updater, update, assertRefused, refused, refusedRaw, assertAdmitted, assertManagerStillRunning };
}

async function checkUnrelatedManagerUpdate(entry: string, root: string, env: NodeJS.ProcessEnv, space: string, pid: number,
  vetoes?: (fixture: UpdateFixture) => Promise<void>, observeOnly = false): Promise<void> {
  const fixture = updateFixture(entry, root, env, space, pid);
  if (observeOnly) {
    const result = fixture.update();
    assert.ifError(result.error);
    fixture.assertManagerStillRunning("existing-home standalone Manager observation");
    console.log(`OBSERVED existing-home standalone Manager: exit=${result.status} stdout=${JSON.stringify(result.stdout)} stderr=${JSON.stringify(result.stderr)}`);
    return;
  }
  fixture.assertRefused("the same-home update", { COTAL_HOME: env.COTAL_HOME });
  await vetoes?.(fixture);
  fixture.assertAdmitted("the separate-home update");
  console.log("update custody: unrelated Manager with a deleted launch entry stays live");
}

async function checkBindMountedManager({ source, target, env, project, space, server, prefix, manifestEntry, currentEntry, mapping }: {
  source: string; target: string; env: NodeJS.ProcessEnv; project: string; space: string; server: string;
  prefix: string; manifestEntry: string; currentEntry: string; mapping: string;
}): Promise<void> {
  const { spawn } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const file = fileURLToPath(new URL("./fixtures/update-bind-mount.ts", import.meta.url));
  const child = spawn("unshare", ["-Ur", "-m", "--fork", "--kill-child=TERM", "sh", "-c",
    'mount --bind "$1" "$2" && shift 2 && exec "$@"', "bind-fixture", source, target,
    process.execPath, "--import", "tsx", file, source, target, project, space, server, prefix, manifestEntry, currentEntry, mapping],
  { env, stdio: ["ignore", "pipe", "pipe"] });
  const release = teardownOnSignal(child);
  const timeout = setTimeout(() => child.kill(), 45_000);
  let output = "";
  for (const pipe of [child.stdout, child.stderr]) pipe.on("data", chunk => { output += chunk; });
  try {
    const [code] = await once(child, "close");
    assert.equal(code, 0, output);
    assert.match(output, /bind alias retains Manager custody/);
  } finally { clearTimeout(timeout); await killAndAwaitExit(child); release(); }
}

async function checkRenamedGeneration({ space, pid, otherEntry, entries }: {
  space: string; pid: number; otherEntry: string; entries: readonly [string, ...string[]];
}): Promise<void> {
  const { localUpdateManagers } = await import("../src/lib/update-managers.js");
  const { supervisorMayServe } = await import("../src/lib/manager-proc.js");
  assert.equal(supervisorMayServe(space, otherEntry), false, "the renamed foreign installation adds no custody for this space");
  assert.equal(supervisorMayServe(`${space}-other`, entries[0]), false, "the renamed supervisor does not count for another space");
  for (const entry of entries) {
    assert.equal(supervisorMayServe(space, entry), true, "the renamed installation retains custody through either entry and across generations");
    assert.ok(localUpdateManagers({ space }, entry).some(manager => manager.pid === pid), "install-wide discovery retains the same running Manager");
  }
}

interface MappedUpdateFixture { entry: string; space: string; project: string; env: NodeJS.ProcessEnv; pid: number }

/** Let the updater forward SIGTERM to the detached seed npm group before forcing it to stop. */
function ownUpdateGroup(child: ChildProcess, timeoutMs: number): () => Promise<void> {
  const signalGroup = (signal: NodeJS.Signals): boolean => {
    if (!child.pid) return false;
    try { process.kill(-child.pid, signal); return true; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
      return false;
    }
  };
  let stopping = false;
  const stopGroup = () => {
    if (stopping) return;
    stopping = true;
    if (!signalGroup("SIGTERM")) return;
    // The exit hook cannot await a timer. The updater can forward the signal while we wait.
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
    signalGroup("SIGKILL");
  };
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  for (const signal of signals) process.prependListener(signal, stopGroup);
  process.prependListener("exit", stopGroup);
  const timer = setTimeout(stopGroup, timeoutMs);
  return async () => {
    clearTimeout(timer);
    try { stopGroup(); await killAndAwaitExit(child, "SIGKILL"); }
    finally {
      process.off("exit", stopGroup);
      for (const signal of signals) process.off(signal, stopGroup);
    }
  };
}

async function checkUpdateGroupTimeout(): Promise<void> {
  const child = spawn(process.execPath, ["-e", `const {spawn} = require('node:child_process');
    const npm = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {detached: true, stdio: 'ignore'});
    process.on('SIGTERM', () => process.kill(-npm.pid, 'SIGTERM'));
    npm.on('spawn', () => console.log(npm.pid)); setInterval(() => {}, 1000);`],
    { detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const close = once(child, "close");
  const cleanup = ownUpdateGroup(child, 5000);
  try {
    const descendant = await Promise.race([
      once(child.stdout!, "data").then(([data]) => Number(String(data).trim())),
      close.then(() => 0),
    ]);
    assert.ok(descendant > 0 && descendant !== child.pid, "the updater started a disposable npm-like descendant");
    assert.ok(processGroupMembers(descendant).includes(descendant), "the npm-like descendant leads its own process group");
    assert.deepEqual(await close, [null, "SIGKILL"], "the timeout escalated to SIGKILL for the updater");
    assert.deepEqual(processGroupMembers(child.pid!), [], "the updater group stopped");
    assert.deepEqual(processGroupMembers(descendant), [], "the forwarded SIGTERM stopped the detached npm group");
    console.log("update custody timeout: updater and detached npm-like group stopped");
  } finally { await cleanup(); }
}

async function checkUnansweredMappedUpdate(update: MappedUpdateFixture, selfUpdate: MappedUpdateFixture, installedChild: MappedUpdateFixture, port: number, server: string, root: string,
  manager: import("node:child_process").ChildProcess, broker: import("node:child_process").ChildProcess): Promise<void> {
  const { spawn } = await import("node:child_process");
  manager.kill("SIGSTOP");
  try {
    const deadline = Date.now() + 5000;
    while (!/\) T /.test(readFileSync(`/proc/${update.pid}/stat`, "utf8"))) {
      assert.ok(Date.now() < deadline, "the supervisor is paused before replacing its broker");
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await killAndAwaitExit(broker);
    const store = mkdtempSync(join(root, SMOKE_BROKER_TOKEN));
    const fresh = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", store], { env: update.env, stdio: "ignore" });
    const release = teardownOnSignal(fresh, store);
    try {
      await awaitBrokerReady(() => isReachable(server), { servers: server, attempts: 50, delayMs: 100 });
      await checkRenamedPlainUpdate(update, true);
      await checkUnansweredSelfAndChild(selfUpdate, installedChild, root);
    } finally { await killAndAwaitExit(fresh); release(); }
  } finally { manager.kill("SIGCONT"); }
}

async function checkUnansweredSelfAndChild(fixture: MappedUpdateFixture, installedChild: MappedUpdateFixture, root: string): Promise<void> {
  const version = JSON.parse(readFileSync(join(fixture.entry, "../../package.json"), "utf8")).version as string;
  let reads = 0;
  const registry = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/cotal-ai") {
      reads++;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: version }, versions: { [version]: { name: "cotal-ai", version } } }));
    } else {
      res.statusCode = 302;
      res.setHeader("Location", `https://registry.npmjs.org${req.url ?? "/"}`);
      res.end();
    }
  }).listen(0, "127.0.0.1");
  await once(registry, "listening");
  try {
    const address = registry.address() as { port: number };
    const env = { ...fixture.env, npm_config_registry: `http://127.0.0.1:${address.port}`, npm_config_cache: join(root, "self-npm-cache") };
    const output = await checkRenamedPlainUpdate({ ...fixture, env }, true, ["--self"]);
    assert.ok(reads > 0, "real npm read the same-version tag");
    assert.match(output, /no newer latest tag/);
    assert.match(output, /Built-in connectors/, "the same-version update did not take the current-package fast path");
    console.log("update custody current --self: exit=0 notice=1 Manager unchanged");
  } finally { registry.closeAllConnections(); await new Promise<void>(resolve => registry.close(() => resolve())); }
  const output = await checkRenamedPlainUpdate({ ...installedChild, env: { ...installedChild.env,
    COTAL_UPDATE_PARENT: String(process.pid), COTAL_UPDATE_TARGET_VERSION: version } }, true);
  assert.match(output, /Built-in connectors/, "parent-bound installed child reached reconciliation");
  assert.doesNotMatch(output, /Registry latest/, "the installed child did not take ordinary update dispatch");
  console.log("update custody installed child: exit=0 notice=1 Manager unchanged");
}

async function checkRenamedPlainUpdate({ entry, space, project, env, pid }: MappedUpdateFixture, unanswered = false, extra: string[] = []): Promise<string> {
  const { localUpdateManagers } = await import("../src/lib/update-managers.js");
  const { supervisorMayServe } = await import("../src/lib/manager-proc.js");
  const pin = identityRecord(pid);
  assert.equal(supervisorMayServe(space, entry), true, "the built updater and the plain supervisor share the npm prefix");
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = env.COTAL_HOME;
  try {
    const manager = localUpdateManagers({ space }, entry).find(manager => manager.pid === pid);
    assert.ok(manager && manager.ownership !== "foreign" && manager.instanceId, "install-wide discovery keeps the Manager in custody");
    if (unanswered && !extra.length && !env.COTAL_UPDATE_PARENT) {
      const flags = { space };
      const unavailable = new Error("fixture Manager unavailable");
      let reads = 0;
      const read = async () => { reads++; throw unavailable; };
      await assert.rejects(readUpdateManagerContinuity(manager, { ...flags, on: manager.instanceId }, read), error => error === unavailable);
      assert.equal(await readUpdateManagerContinuity(manager, flags, async () => "legacy"), "none", "mapped-only legacy is not an update refusal");
      assert.equal(await readUpdateManagerContinuity(manager, flags, read), "none");
      assert.equal(await reportRunningManagers(flags, read, () => [manager]), "none");
      assert.equal(reads, 2, "the same unpinned command does not repeat an incomplete read");
    }
    const child = spawn(process.execPath, [entry, "update", "--space", space, ...extra], {
      cwd: project, env: { npm_config_fetch_retries: "0", npm_config_fetch_timeout: "15000", ...env }, stdio: ["ignore", "pipe", "pipe"], detached: true,
    });
    const cleanup = ownUpdateGroup(child, 180_000);
    let output = "";
    for (const pipe of [child.stdout, child.stderr]) pipe.on("data", chunk => { output += chunk; });
    try {
      const [code] = await once(child, "close");
      assert.equal(code, 0, output);
      if (unanswered) {
        assert.equal(output.split(recoveryNotice(manager.instanceId)).length, 2, output);
      } else assert.ok(output.includes(`Manager ${manager.instanceId} keeps its agents on the previous version`), output);
      assert.equal(localUpdateManagers({ space }, entry).find(manager => manager.pid === pid)?.instanceId, manager.instanceId, "update leaves the same Manager in custody");
      assert.deepEqual(identityRecord(pid), pin, "update leaves the same process running");
      return output;
    } finally { await cleanup(); }
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
  }
}

async function checkMappedManagerLifetime(pid: number, space: string, entry: string): Promise<void> {
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { supervisorMayServe } = await import("../src/lib/manager-proc.js");
  const read = fs.readFileSync;
  const proc = `/proc/${pid}`;
  const stat = `${proc}/stat`;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  for (const change of ["reused", "exited"] as const) {
    let mapped = false, checked = false;
    try {
      fs.readFileSync = ((path: Parameters<typeof read>[0], ...args: unknown[]) => {
        const result = Reflect.apply(read, fs, [path, ...args]);
        if (path === `${proc}/maps`) mapped = true;
        if (!mapped || path !== stat || checked) return result;
        checked = true;
        if (change === "reused") {
          // Replace only the second kernel start-time observation, after reading the real mapping.
          const text = String(result), comm = text.lastIndexOf(")");
          const fields = text.slice(comm + 2).trim().split(/\s+/);
          fields[19] = String(BigInt(fields[19]!) + 1n);
          return `${text.slice(0, comm + 2)}${fields.join(" ")}\n`;
        }
        process.kill(pid, "SIGKILL");
        const deadline = Date.now() + 5000;
        for (;;) {
          const latest = read(stat, "utf8");
          if (latest.slice(latest.lastIndexOf(")") + 2).startsWith("Z ")) return latest;
          if (Date.now() >= deadline) throw new Error("fixture did not exit during the final identity read");
          Atomics.wait(pause, 0, 0, 1);
        }
      }) as typeof read;
      syncBuiltinESMExports();
      assert.throws(() => supervisorMayServe(space, entry), new RegExp(`supervise pid ${pid}.*has no proven CLI entry`), `a ${change} pid cannot supply stale mapped custody`);
      assert.ok(checked, `the ${change} case reached the identity check after the mapping read`);
    } finally { fs.readFileSync = read; syncBuiltinESMExports(); }
  }
}

async function checkCoordinatesRace(): Promise<void> {
  const { spawn } = await import("node:child_process");
  const { default: fs } = await import("node:fs");
  const { syncBuiltinESMExports } = await import("node:module");
  const { localUpdateManagers } = await import("../src/lib/update-managers.js");
  const read = fs.readFileSync;
  const root = mkdtempSync(join(tmpdir(), "cotal-update-coordinates-"));
  const entry = join(root, "cotal.cjs");
  const priorHome = process.env.COTAL_HOME;
  process.env.COTAL_HOME = join(root, "update-home");
  writeFileSync(entry, "setInterval(() => {}, 1000);\n");
  const pause = new Int32Array(new SharedArrayBuffer(4));
  const procState = (pid: number) => {
    try {
      const stat = read(`/proc/${pid}/stat`, "utf8");
      return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    } catch (error) { return (error as NodeJS.ErrnoException).code; }
  };
  const waitForState = (pid: number, state: string) => {
    const deadline = Date.now() + 5000;
    while (procState(pid) !== state) {
      if (Date.now() >= deadline) throw new Error(`pid ${pid} did not reach state ${state}`);
      Atomics.wait(pause, 0, 0, 1);
    }
  };
  try {
    // The foreign Manager is a child of this suite; it gets none of the runner's own connection material.
    const foreignEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
    for (const [mode, pinned] of [["gone", false], ["gone", true], ["zombie", false], ["zombie", true], ["unreadable", true]] as const) {
      // The reaper is separate from this synchronous scan and can be stopped to hold a real zombie.
      const parent = spawn("/bin/sh", ["-c", '"$NODE" "$ENTRY" "$VERB" --space coordinates-race >/dev/null & child=$!; echo "$child"; wait "$child"'], {
        cwd: root, stdio: ["ignore", "pipe", "pipe"],
        env: { ...foreignEnv, COTAL_HOME: join(root, "foreign-home"), NODE: process.execPath, ENTRY: entry, VERB: "supervise" },
      });
      const exit = once(parent, "close");
      let reapOutput = "";
      parent.stderr!.on("data", chunk => { reapOutput += chunk; });
      let pid: number | undefined;
      let signaled = false;
      let reached = false;
      try {
        const [output] = await once(parent.stdout!, "data");
        pid = Number(String(output).trim());
        assert.ok(Number.isSafeInteger(pid) && pid > 0, String(output));
        const childPid = pid;
        const proc = `/proc/${childPid}`;
        const deadline = Date.now() + 5000;
        while (!read(`${proc}/cmdline`, "utf8").includes("\0coordinates-race\0")) {
          if (Date.now() >= deadline) throw new Error(`pid ${childPid} did not reach fixture argv`);
          Atomics.wait(pause, 0, 0, 1);
        }
        if (mode === "zombie") {
          parent.kill("SIGSTOP");
          waitForState(parent.pid!, "T");
        }
        let cmdlineReads = 0;
        let statReads = 0;
        const denied = () => Object.assign(new Error("fixture permission denied"), { code: "EACCES" });
        const scan = () => localUpdateManagers({ space: "coordinates-race" }, entry);
        fs.readFileSync = ((path: Parameters<typeof read>[0], ...args: unknown[]) => {
          if (!pinned && path === `${proc}/stat` && ++statReads === 1) throw denied();
          if (mode === "unreadable" && path === `${proc}/environ`) {
            reached = true;
            throw denied();
          }
          if (mode !== "unreadable" && path === `${proc}/cmdline` && ++cmdlineReads === 3) {
            process.kill(childPid, "SIGKILL");
            signaled = true;
            waitForState(childPid, mode === "gone" ? "ENOENT" : "Z");
            reached = true;
          }
          return Reflect.apply(read, fs, [path, ...args]);
        }) as typeof read;
        syncBuiltinESMExports();
        if (mode === "unreadable") {
          assert.throws(scan, new RegExp(`cannot read launch coordinates for Manager pid ${childPid},`));
          assert.equal(process.kill(childPid, 0), true, "a live Manager with unreadable environ still refuses");
        } else {
          assert.deepEqual(scan(), [], `${mode} Manager (${pinned ? "with" : "without"} creation pin) has no custody`);
        }
        assert.ok(reached, `${mode} cell reached the launch coordinate read`);
        if (!pinned) assert.ok(statReads > 1, "the initial creation pin was unreadable and liveness was checked again");
      } finally {
        fs.readFileSync = read;
        syncBuiltinESMExports();
        if (pid && !signaled) process.kill(pid, "SIGKILL");
        if (mode === "zombie") parent.kill("SIGCONT");
        const [status] = await exit;
        assert.equal(status, 137, `intentional ${mode} fixture SIGKILL was reaped: ${reapOutput}`);
        assert.match(reapOutput, /\bKilled\b/, `shell reported the intentional ${mode} SIGKILL`);
      }
    }
    console.log("update custody process controls: five disposable supervisors intentionally stopped with SIGKILL");
  } finally {
    if (priorHome === undefined) delete process.env.COTAL_HOME;
    else process.env.COTAL_HOME = priorHome;
    rmSync(root, { recursive: true, force: true });
  }
}

console.log(`update custody bind alias: passed=${bindAliasCount.passed} skipped=${bindAliasCount.skipped}`);
if (goneReds.length) throw new Error(`gone-home daemon cells still refusing:\n  ${goneReds.join("\n  ")}`);
emitSentinel({ passed: counted.cells(), failed: 0 });
