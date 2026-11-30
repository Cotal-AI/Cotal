import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { executionDescriptorPath } from "../cotal.js";
import { describeExecutionGeneration, retainExecutionGeneration, writeExecutionDescriptor } from "../execution-store.js";

function testPrunedRelease(repo: string, scratch: string): void {
  const release = (original: string, redirects: Record<string, string> = {}, extra: string[] = []) => {
    const root = join(scratch, "pruned", original), source = join(repo, original);
    mkdirSync(root, { recursive: true });
    for (const item of ["dist", "package.json", ...extra]) cpSync(join(source, item), join(root, item), { recursive: true });
    const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    for (const name of Object.keys(pkg.dependencies ?? {})) {
      const link = join(root, "node_modules", name);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(redirects[name] ?? join(source, "node_modules", name), link, "junction");
    }
    return root;
  };
  const lang = release("packages/lang");
  const runtime = release("implementations/runtime", { "@cotal-ai/lang": lang });
  const seatBuilt = existsSync(join(repo, "packages/seat/build/Release", `${process.platform}-${process.arch}`, "peercred.node"));
  assert.ok(process.platform !== "linux" || seatBuilt, "build the Linux seat helper before running this suite");
  const seat = seatBuilt ? release("packages/seat", {}, ["build/Release"]) : undefined;
  const manager = release("implementations/manager");
  const bin = release("bin", { "@cotal-ai/manager": manager });
  const entry = (root: string, file: string) => JSON.stringify(pathToFileURL(join(root, file)).href);
  writeFileSync(join(bin, "manager-preload.mjs"), 'import "@cotal-ai/manager";');
  const probe = join(scratch, "pruned.mjs");
  writeFileSync(probe, `
    import assert from "node:assert/strict";
    import { closeSync, openSync, rmSync } from "node:fs";
    import { SimHandler, resolvePins, ENGINE_LANGUAGE_VERSION } from ${entry(lang, "dist/index.js")};
    import { runOnHostedEngine } from ${entry(runtime, "dist/engine-host.js")};
    ${seat ? `import { flockExclusiveNb, lockExclusiveNb } from ${entry(seat, "dist/index.js")};` : ""}
    import ${entry(bin, "manager-preload.mjs")};
    import { createHostedManagers } from ${entry(bin, "dist/daemon/manager.js")};

    const managers = createHostedManagers(${JSON.stringify(join(scratch, "pruned", "home"))}, "0.0.0");
    for (const file of [${[entry(lang, "dist"), entry(manager, "dist"), ...(seat ? [entry(seat, "build/Release")] : [])].join(", ")}]) {
      rmSync(new URL(file), { recursive: true });
    }
    try {
      const log = [];
      const runId = "pruned-release";
      await runOnHostedEngine({ source: 'log("worker-ok", 1)', runId, pins: resolvePins({ runId }, 0, ENGINE_LANGUAGE_VERSION),
        handler: new SimHandler(), store: { append: async () => {} }, entries: [],
        shouldStop: () => undefined, onLog: line => log.push(line.values) });
      assert.deepEqual(log, [["worker-ok", 1]]);

      ${seat ? `const fd = openSync(${JSON.stringify(join(scratch, "pruned.lock"))}, "w");
      try { assert.equal((process.platform === "linux" ? flockExclusiveNb : lockExclusiveNb)(fd), true); }
      finally { closeSync(fd); }` : ""}
      await managers.preflightDisconnect("pruned", { local: true });
      await managers.disconnect("pruned", { local: true });
      assert.equal((await managers.repairCleanup("pruned")).repair.state, "kept");
    } finally { await managers.close(); }
  `);
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  const result = spawnSync(process.execPath, [probe], {
    env: { ...cleanEnv, HOME: scratch, COTAL_HOME: join(scratch, "home"), XDG_CONFIG_HOME: join(scratch, "config"), DO_NOT_TRACK: "1" },
    cwd: scratch, encoding: "utf8", timeout: 15_000,
  });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr.slice(-4000));
  console.log(`execution generation CLI: workflow worker${seat ? ", seat lock," : ""} and Manager cleanup survive release pruning`);
}

if (!["linux", "darwin"].includes(process.platform)) {
  console.log("execution generation CLI: retained execution is unsupported on this platform");
} else {
  process.env.DO_NOT_TRACK = "1";
  const repo = join(import.meta.dirname, "../.."), scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "execution-cli-")));
  const installed = join(scratch, "prefix/lib/node_modules/cotal-ai"), source = join(scratch, "source/cotal-ai");
  try {
    for (const root of [installed, source]) {
      cpSync(join(repo, "bin/dist"), join(root, "dist"), { recursive: true });
      cpSync(join(repo, "bin/package.json"), join(root, "package.json"));
    }
    // Workspace links cannot be retained as a closed package. Defaults use the existing binary's
    // graph; a retained package missing its dependencies must fail instead of borrowing that graph.
    const retained = retainExecutionGeneration(installed, source);
    const descriptor = describeExecutionGeneration(installed, retained);
    symlinkSync(join(repo, "bin/node_modules"), join(installed, "node_modules"));
    const version = spawnSync(process.execPath, [join(installed, "dist/cotal.js"), "--version"], { env: process.env, cwd: scratch, encoding: "utf8", timeout: 15_000 });
    assert.equal(version.status, 0, version.stderr);
    assert.match(version.stdout, /^cotal-ai \d+\.\d+\.\d+/);
    const docs = spawnSync(process.execPath, [join(installed, "dist/cotal.js"), "docs", "--search", "upgrade", "--json"], { env: process.env, cwd: scratch, encoding: "utf8", timeout: 15_000 });
    assert.equal(docs.status, 0, docs.stderr);
    assert.equal(JSON.parse(docs.stdout).command, "docs");
    const originalManifest = readFileSync(join(installed, "package.json"), "utf8");
    const originalVersion = JSON.parse(originalManifest).version as string;
    const xdg = join(scratch, "blocked-config"), blocked = join(xdg, "cotal");
    mkdirSync(xdg);
    writeFileSync(blocked, "not a config directory\n");
    const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
    const withBlockedConfig = (...args: string[]) => spawnSync(process.execPath, [join(installed, "dist/cotal.js"), ...args], {
      env: { ...cleanEnv, HOME: scratch, COTAL_HOME: join(scratch, "home"), XDG_CONFIG_HOME: xdg }, cwd: scratch, encoding: "utf8", timeout: 15_000,
    });
    const blockedVersion = withBlockedConfig("version", "--json");
    assert.equal(blockedVersion.status, 4, blockedVersion.stdout + blockedVersion.stderr);
    assert.equal(blockedVersion.stderr, "");
    const receipt = JSON.parse(blockedVersion.stdout);
    assert.equal(receipt.result.version, originalVersion);
    assert.equal(receipt.outcome, "partial");
    assert.equal(receipt.warnings[0].code, "EXTENSIONS_UNREADABLE");
    assert.ok(receipt.warnings[0].message.includes(blocked) && receipt.error.remedy.includes(`move ${blocked} aside`));
    assert.doesNotMatch(blockedVersion.stdout, /ENOTDIR|\.retired-cotal|ext seed --repair/);
    for (const spelling of ["version", "--version", "-V"]) {
      const text = withBlockedConfig(spelling);
      assert.equal(text.status, 4);
      assert.equal(text.stdout.split("\n")[0], `cotal-ai ${originalVersion}`);
      assert.ok(text.stdout.includes(receipt.error.remedy) && text.stderr.includes(blocked));
      assert.doesNotMatch(text.stdout + text.stderr, /ENOTDIR|ext seed --repair/);
    }
    const blockedWatch = withBlockedConfig("watch", "--json");
    assert.equal(blockedWatch.status, 1, blockedWatch.stdout + blockedWatch.stderr);
    assert.equal(blockedWatch.stderr, "");
    const stream = blockedWatch.stdout.trim().split("\n").map((line) => JSON.parse(line));
    assert.deepEqual(stream.map((entry) => [entry.stream, entry.type]), [["watch", "error"], ["watch", "end"]]);
    assert.equal(stream[0].data.code, "SCHEMA_INVALID");
    assert.ok(stream[0].data.message.includes(blocked) && stream[0].data.remedy.includes(`move ${blocked} aside`));
    assert.equal(stream[1].data.reason, "setup-failed");
    assert.equal(readFileSync(blocked, "utf8"), "not a config directory\n");
    writeExecutionDescriptor(installed, descriptor);
    writeFileSync(join(installed, "package.json"), JSON.stringify({ ...JSON.parse(originalManifest), version: "99.0.0" }));
    const publishing = spawnSync(process.execPath, [join(installed, "dist/cotal.js"), "--version"], { env: process.env, cwd: scratch, encoding: "utf8", timeout: 15_000 });
    assert.equal(publishing.status, 0, publishing.stderr);
    assert.equal(publishing.stdout.split("\n")[0], `cotal-ai ${originalVersion}`, "loaded code identity must not come from newly published canonical metadata");
    assert.equal(existsSync(executionDescriptorPath(installed)), false, "--version retires the descriptor superseded by the package-manager install");
    const daemonIdentity = spawnSync(process.execPath, ["--input-type=module", "-e", `const {binVersion}=await import(${JSON.stringify(pathToFileURL(join(installed, "dist/daemon/command.js")).href)}); console.log(binVersion());`], { env: process.env, cwd: scratch, encoding: "utf8", timeout: 15_000 });
    assert.equal(daemonIdentity.status, 0, daemonIdentity.stderr);
    assert.equal(daemonIdentity.stdout.trim(), originalVersion, "daemon identity must name loaded code, not the canonical manifest");
    // A manual update's closing step runs in the release that started it and must restart the daemon
    // into the release now on disk.
    const entry = join(installed, "dist/cotal.js");
    const closing = spawnSync(process.execPath, ["--input-type=module", "-e", `process.argv[1]=${JSON.stringify(entry)};
Object.defineProperty(globalThis, Symbol.for("cotal.execution.identity"), { value: Object.freeze({ loadedEntry: ${JSON.stringify(entry)} }), writable: false, configurable: false });
const {updateRuntime, installedCliVersion}=await import(${JSON.stringify(pathToFileURL(join(installed, "node_modules/@cotal-ai/cli/dist/commands/update.js")).href)});
console.log(updateRuntime.version(), installedCliVersion());`], { env: process.env, cwd: scratch, encoding: "utf8", timeout: 15_000 });
    assert.equal(closing.status, 0, closing.stderr);
    assert.equal(closing.stdout.trim(), `${originalVersion} 99.0.0`, "the update's closing step must name the installed release while the updater keeps its loaded one");
    writeFileSync(join(installed, "package.json"), originalManifest);
    writeExecutionDescriptor(installed, descriptor);
    const stopped = spawnSync(process.execPath, [join(installed, "dist/cotal.js"), "--version"], { env: process.env, cwd: scratch, encoding: "utf8", timeout: 15_000 });
    assert.notEqual(stopped.status, 0, "retained package without runtime dependencies must not silently use the old installed graph");
    assert.match(stopped.stderr, /ERR_MODULE_NOT_FOUND/);
    assert.ok(readFileSync(executionDescriptorPath(installed)).length > 0);
    console.log("execution generation CLI: version retires the superseded descriptor and refuses a retained package missing its closure");
    testPrunedRelease(repo, scratch);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}
