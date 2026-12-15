import "@cotal-ai/smoke-kit";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import strictAssert from "node:assert/strict";
import { countedAssert, emitSentinel } from "../../../bin/smoke/sentinel.mjs";
import { SEED_BUILTINS } from "../src/seed/paths.js";

function pendingPromotion(config: string) {
  const root = join(config, "extensions");
  const stage = join(config, ".extensions.stage-offline.ready");
  const old = join(config, ".extensions.rollback-offline");
  const journal = join(config, ".extensions-promotion.json");
  const name = "offline-promotion-fixture";
  const manifest = (prefix: string) => join(prefix, "node_modules", name, "package.json");
  for (const [prefix, version] of [[root, "1.0.0"], [stage, "2.0.0"]] as const) {
    mkdirSync(join(prefix, "node_modules", name), { recursive: true, mode: 0o700 });
    writeFileSync(manifest(prefix), JSON.stringify({ name, version }), { mode: 0o600 });
    writeFileSync(join(prefix, "extensions.json"), JSON.stringify({ extensions: [{ pkg: name, version, spec: name, commands: [] }] }), { mode: 0o600 });
  }
  const identity = (path: string) => {
    const stat = lstatSync(path);
    return { dev: String(stat.dev), ino: String(stat.ino), birth: stat.birthtimeMs };
  };
  writeFileSync(journal, JSON.stringify({ v: 1, root, stage, old, stageIdentity: identity(stage), oldIdentity: identity(root) }), { mode: 0o600 });
  return { journal, version: () => JSON.parse(readFileSync(manifest(root), "utf8")).version as string };
}

/** Exercise the public CLI with npm's own effective config and a reachable registry. */
async function assertOfflineSelfUpdate(assert: typeof strictAssert): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "update-offline-"));
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(401, { "Content-Type": "application/json" }).end('{"error":"authentication required"}');
  });
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:cotal_|npm_config_|(?:https?_proxy|all_proxy|proxy|no_proxy)$)/i.test(key)));
  Object.assign(env, { HOME: root, USERPROFILE: root, COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: join(root, "config"),
    APPDATA: join(root, "config"), LOCALAPPDATA: join(root, "local"), XDG_RUNTIME_DIR: root,
    npm_config_userconfig: join(root, "user.npmrc"), npm_config_globalconfig: join(root, "global.npmrc"),
    npm_config_prefix: join(root, "prefix"), npm_config_cache: join(root, "cache"),
    COTAL_TELEMETRY: "off", COTAL_NO_UPDATE_CHECK: "1" });
  const entry = join(import.meta.dirname, "../../../bin/dist/cotal.js");
  const run = (extra: NodeJS.ProcessEnv = {}) => new Promise<{ code: string | number; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, [entry, "update", "--self"], { cwd: root, env: { ...env, ...extra }, timeout: 30_000 },
      (error, stdout, stderr) => resolve({ code: error?.code ?? (error ? -1 : 0), stdout, stderr }));
  });
  const receipt = join(root, "cotal", "daemon", "service-unit.json");
  try {
    const receiptBytes = JSON.stringify({ v: 1, mechanism: "systemd-user", unit: "cotal-daemon.service",
      unitPath: join(root, "absent.service"), unitSha256: "0".repeat(64), installedAt: "2026-01-01T00:00:00Z" });
    mkdirSync(join(root, ".cotal"), { mode: 0o700 });
    if (process.platform === "linux") {
      // No operating-system unit exists. Reaching activation would refuse this test-only receipt.
      mkdirSync(join(root, "cotal", "daemon"), { recursive: true, mode: 0o700 });
      writeFileSync(receipt, receiptBytes, { mode: 0o600 });
    }
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    env.npm_config_registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    for (const extra of [{ npm_config_offline: "true" }, { npm_config_offline: "true" }, {}]) {
      if (!extra.npm_config_offline) writeFileSync(env.npm_config_userconfig!, "offline=true\n");
      const result = await run(extra);
      assert.equal(result.code, 0, result.stdout + result.stderr);
      assert.equal(result.stdout.trim(), "npm is in offline mode. The latest-version check was skipped.");
      assert.equal(result.stderr, "");
      assert.deepEqual(requests, []);
    }
    const promotion = pendingPromotion(join(env.XDG_CONFIG_HOME!, "cotal"));
    assert.equal(promotion.version(), "1.0.0");
    const recovered = await run();
    assert.equal(recovered.code, 0, recovered.stdout + recovered.stderr);
    assert.equal(recovered.stderr, "");
    assert.deepEqual(requests, []);
    assert.equal(promotion.version(), "2.0.0");
    assert.equal(existsSync(promotion.journal), false);
    assert.equal(recovered.stdout.trim(), "Completed an interrupted extension promotion.\nnpm is in offline mode. The latest-version check was skipped.");
    const online = await run({ npm_config_offline: "false" });
    assert.equal(online.code, 1, online.stdout + online.stderr);
    assert.match(online.stderr, /cotal-ai version check failed: npm (?:error|ERR!) code E401/);
    assert.deepEqual(requests, ["GET /cotal-ai"]);
    if (process.platform === "linux") assert.equal(readFileSync(receipt, "utf8"), receiptBytes);
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}

async function assertOfflineUpdateCheck(assert: typeof strictAssert): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "update-check-offline-"));
  const current = (JSON.parse(readFileSync(join(import.meta.dirname, "../../../bin/package.json"), "utf8")) as { version: string }).version;
  const requests: string[] = [];
  let failRegistry = false;
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    if (failRegistry) {
      res.writeHead(500, { "Content-Type": "application/json" }).end('{"error":"upstream unavailable"}');
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({
      name: "cotal-ai",
      "dist-tags": { latest: current },
      versions: { [current]: { name: "cotal-ai", version: current } },
    }));
  });
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(?:cotal_|npm_config_|(?:https?_proxy|all_proxy|proxy|no_proxy)$)/i.test(key)));
  Object.assign(env, {
    HOME: root, USERPROFILE: root, COTAL_HOME: join(root, "cotal"), XDG_CONFIG_HOME: join(root, "config"),
    APPDATA: join(root, "config"), LOCALAPPDATA: join(root, "local"), XDG_RUNTIME_DIR: root,
    npm_config_userconfig: join(root, "user.npmrc"), npm_config_globalconfig: join(root, "global.npmrc"),
    npm_config_prefix: join(root, "prefix"), npm_config_cache: join(root, "cache"),
    COTAL_TELEMETRY: "off", COTAL_NO_UPDATE_CHECK: "1", NO_COLOR: "1",
  });
  const entry = join(import.meta.dirname, "../../../bin/dist/cotal.js");
  const runCheck = (flags: string[], extra: NodeJS.ProcessEnv = {}) => new Promise<{ code: string | number; stdout: string; stderr: string }>(resolve => {
    execFile(process.execPath, [entry, "update", "--check", ...flags], { cwd: root, env: { ...env, ...extra }, timeout: 30_000 },
      (error, stdout, stderr) => resolve({ code: error?.code ?? (error ? -1 : 0), stdout, stderr }));
  });
  const offlineWarning = "npm is in offline mode. Update availability is unknown.";
  const offlineRemedy = "Disable npm offline mode for this invocation and repeat update --check if you want a live registry check.";
  try {
    await new Promise<void>((resolve, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolve));
    env.npm_config_registry = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const extDir = join(env.XDG_CONFIG_HOME!, "cotal", "extensions");
    const manifest = join(extDir, "extensions.json");
    for (const populated of [false, true]) {
      if (populated) {
        mkdirSync(extDir, { recursive: true, mode: 0o700 });
        writeFileSync(manifest, JSON.stringify({
          extensions: [{ pkg: "offline-check-fixture", version: "1.2.3", spec: "offline-check-fixture@1.2.3", commands: [] }],
        }), { mode: 0o600 });
      }
      for (const extra of [{ npm_config_offline: "true" }, {}]) {
        if (!extra.npm_config_offline) writeFileSync(env.npm_config_userconfig!, "offline=true\n");
        else rmSync(env.npm_config_userconfig!, { force: true });

        for (const flags of [[], ["--plain"]]) {
          const text = await runCheck(flags, extra);
          assert.equal(text.code, 4, text.stdout + text.stderr);
          assert.match(text.stdout, /Registry latest:\s+not established/);
          assert.match(text.stdout, /CLI update:\s+unknown/);
          assert.match(text.stdout, populated ? /offline-check-fixture/ : /No extensions in the recorded inventory\./);
          assert.ok(text.stderr.includes(`! ${offlineWarning}`), text.stderr);
          assert.ok(text.stderr.includes(offlineRemedy), text.stderr);
          assert.doesNotMatch(text.stderr, /The registry did not return a valid latest version|unreadable inventory|Check registry access/);
        }

        const json = await runCheck(["--json"], extra);
        assert.equal(json.code, 4, json.stdout + json.stderr);
        assert.equal(json.stderr, "");
        const report = JSON.parse(json.stdout);
        assert.equal(report.outcome, "partial");
        assert.equal(report.completeness, "partial");
        assert.equal(report.result.current, current);
        assert.equal(report.result.latest, null);
        assert.equal(report.result.updateAvailable, null);
        assert.equal(report.result.installationChanged, false);
        assert.equal(report.result.processesRestarted, false);
        assert.equal(report.result.extensions.length, populated ? 1 : 0);
        assert.deepEqual(report.warnings, [{ code: "LATEST_VERSION_UNAVAILABLE", target: null, message: offlineWarning }]);
        assert.deepEqual(report.error, {
          code: "OPERATION_PARTIAL",
          message: "Some update information could not be established.",
          remedy: offlineRemedy,
        });
        assert.deepEqual(requests, []);
      }
    }

    const onlineJson = await runCheck(["--json"], { npm_config_offline: "false" });
    assert.equal(onlineJson.code, 0, onlineJson.stdout + onlineJson.stderr);
    assert.equal(onlineJson.stderr, "");
    const onlineReport = JSON.parse(onlineJson.stdout);
    assert.equal(onlineReport.outcome, "ok");
    assert.equal(onlineReport.completeness, "complete");
    assert.equal(onlineReport.result.latest, current);
    assert.equal(onlineReport.result.updateAvailable, false);
    assert.deepEqual(onlineReport.warnings, []);
    assert.equal(requests.length > 0, true);

    failRegistry = true;
    const registryError = await runCheck(["--json"], { npm_config_offline: "false" });
    assert.equal(registryError.code, 4, registryError.stdout + registryError.stderr);
    const registryReport = JSON.parse(registryError.stdout);
    assert.deepEqual(registryReport.warnings, [{
      code: "LATEST_VERSION_UNAVAILABLE",
      target: null,
      message: "The registry did not return a valid latest version. Update availability is unknown.",
    }]);
    assert.equal(registryReport.error.remedy, "Check registry access and repeat update --check.");
  } finally {
    if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}

/** Use the built CLI in an installed layout and real npm archives with no external dependencies. */
async function assertOfflineSkew(assert: typeof strictAssert): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "update-offline-skew-"));
  const bin = join(import.meta.dirname, "../../../bin");
  const installed = join(root, "prefix/lib/node_modules/cotal-ai");
  const cli = join(installed, "dist/cotal.js");
  const current = JSON.parse(readFileSync(join(bin, "package.json"), "utf8")).version as string;
  const old = "0.0.1";
  const builtIn = "@cotal-ai/connector-claude-code", operator = "@cotal-ai/tmux";
  const requests: string[] = [];
  let refuse = false, origin: string, archive: Uint8Array, integrity: string | undefined;
  const registry = createServer((req, res) => {
    const path = decodeURIComponent(req.url ?? "");
    requests.push(path);
    if (refuse) return req.socket.destroy();
    if (path === "/tmux.tgz") return res.end(archive);
    res.setHeader("content-type", req.headers.accept?.includes("install-v1") ? "application/vnd.npm.install-v1+json" : "application/json");
    res.setHeader("vary", "Accept");
    if (path === `/${operator}`) res.end(JSON.stringify({ name: operator, "dist-tags": { latest: current }, versions: {
      [current]: { name: operator, version: current, dist: { tarball: `${origin}/tmux.tgz`, integrity } },
    } }));
    else res.writeHead(404).end('{"error":"not found"}');
  });
  const clean = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:cotal_|npm_config_|(?:https?_proxy|all_proxy|proxy|no_proxy)$)/i.test(key)));
  const exec = promisify(execFile);
  const putPackage = (dir: string, name: string, version: string, declaration: string) => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name, version, main: "index.mjs", peerDependencies: { "@cotal-ai/core": "*" } }));
    writeFileSync(join(dir, "index.mjs"), `import { registry } from '@cotal-ai/core'; registry.register(${declaration});`);
  };
  try {
    mkdirSync(installed, { recursive: true });
    cpSync(join(bin, "dist"), join(installed, "dist"), { recursive: true });
    cpSync(join(bin, "package.json"), join(installed, "package.json"));
    const modules = join(bin, "node_modules"), installedModules = join(installed, "node_modules");
    mkdirSync(join(installedModules, "@cotal-ai"), { recursive: true });
    for (const name of readdirSync(modules).filter(name => !name.startsWith(".") && name !== "@cotal-ai"))
      symlinkSync(realpathSync(join(modules, name)), join(installedModules, name), "junction");
    for (const name of readdirSync(join(modules, "@cotal-ai")).filter(name => name !== "cli"))
      symlinkSync(realpathSync(join(modules, "@cotal-ai", name)), join(installedModules, "@cotal-ai", name), "junction");
    const implementation = realpathSync(join(modules, "@cotal-ai", "cli"));
    const installedImplementation = join(installedModules, "@cotal-ai", "cli");
    mkdirSync(installedImplementation);
    cpSync(join(implementation, "dist"), join(installedImplementation, "dist"), { recursive: true });
    cpSync(join(implementation, "package.json"), join(installedImplementation, "package.json"));
    symlinkSync(join(implementation, "node_modules"), join(installedImplementation, "node_modules"), "junction");
    mkdirSync(join(root, "prefix/bin"));
    if (process.platform !== "win32") symlinkSync("../lib/node_modules/cotal-ai/dist/cotal.js", join(root, "prefix/bin/cotal"));
    const bundled = join(installed, "seeded-connectors");
    const connector = "{ kind: 'connector', name: 'claude' }";
    const tmux = "{ kind: 'runtime', name: 'tmux', available: () => true, create() {} }";
    putPackage(join(bundled, "claude"), builtIn, current, connector);
    mkdirSync(join(bundled, "_shared"));
    writeFileSync(join(bundled, "_shared/placements.json"), '{"v":1,"files":{},"placements":{}}');
    putPackage(join(root, "old-claude"), builtIn, old, connector);
    putPackage(join(root, "old-tmux"), operator, old, tmux);
    putPackage(join(root, "new-tmux"), operator, current, tmux);
    await new Promise<void>((resolve, reject) => registry.once("error", reject).listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(registry.address() as AddressInfo).port}`;
    for (const cell of ["bundled-offline", "bundled-refused", "cache-miss", "cache-hit", "cache-missing-integrity",
      "cache-mismatch", "cache-write-failure", "cache-same-version-damage", "cache-install-only", "plain-missing-integrity", "plain-mismatch", "plain-cache-hit", "plain-install-only"] as const) {
      const home = join(root, cell), config = join(home, "config"), tmp = join(home, "tmp");
      for (const dir of [home, config, tmp]) mkdirSync(dir, { mode: 0o700 });
      const env = { ...clean, HOME: home, USERPROFILE: home, TMPDIR: tmp, TEMP: tmp, TMP: tmp,
        COTAL_HOME: join(home, "cotal"), XDG_CONFIG_HOME: config, APPDATA: config, LOCALAPPDATA: config,
        XDG_RUNTIME_DIR: home, DO_NOT_TRACK: "1", NO_COLOR: "1", npm_config_registry: origin,
        npm_config_userconfig: join(home, ".npmrc"), npm_config_globalconfig: join(home, "global.npmrc"),
        npm_config_cache: join(home, "cache"), npm_config_fetch_retries: "0", npm_config_update_notifier: "false" };
      const npm = (...args: string[]) => exec("npm", args, { cwd: home, env, timeout: 30_000, shell: process.platform === "win32" });
      const run = (args: string[], offline?: boolean) => new Promise<{ code: number | string; stdout: string; stderr: string }>(resolve => {
        execFile(process.execPath, [cli, ...args], { cwd: home, env: { ...env, ...(offline === undefined ? {} : { npm_config_offline: String(offline) }) }, timeout: 30_000 },
          (error, stdout, stderr) => resolve({ code: error?.code ?? (error ? -1 : 0), stdout, stderr }));
      });
      const plain = cell.startsWith("plain-"), hasOperator = plain || cell.startsWith("cache-");
      const mismatch = cell.endsWith("-mismatch");
      const installOnly = cell.endsWith("-install-only");
      const fixed = installOnly || cell === "cache-hit" || cell === "cache-same-version-damage" || cell === "plain-cache-hit";
      const initialOperator = cell === "cache-same-version-damage" ? current : old;
      const extensionRoot = join(config, "cotal", "extensions"), seed = join(config, "cotal", "seed");
      mkdirSync(extensionRoot, { recursive: true, mode: 0o700 });
      mkdirSync(seed, { mode: 0o700 });
      writeFileSync(join(extensionRoot, "package.json"), '{"name":"offline-skew-fixture","private":true}');
      const claudePath = join(root, "old-claude");
      await npm("install", "--prefix", extensionRoot, "--offline", "--install-links", "--legacy-peer-deps", "--no-audit", "--no-fund",
        claudePath, ...(hasOperator ? [join(root, initialOperator === old ? "old-tmux" : "new-tmux")] : []));
      writeFileSync(join(extensionRoot, "extensions.json"), JSON.stringify({ extensions: [
        { pkg: builtIn, version: old, spec: claudePath, source: "seeded", commands: [] },
        ...(hasOperator ? [{ pkg: operator, version: initialOperator, spec: `${operator}@${initialOperator}`, commands: [], provides: [{ kind: "runtime", name: "tmux" }] }] : []),
      ] }));
      writeFileSync(join(seed, "authority.json"), JSON.stringify({ everSeeded: SEED_BUILTINS }));
      writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: old }));
      writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation: old }));
      const harness = join(home, ".claude", "plugins", "installed_plugins.json");
      mkdirSync(join(home, ".claude", "plugins"), { recursive: true });
      writeFileSync(harness, JSON.stringify({ plugins: { "cotal@cotal-mesh": [{ version: old, scope: "user" }] } }));
      const operatorDir = join(extensionRoot, "node_modules", operator);
      if (initialOperator === current) writeFileSync(join(operatorDir, "index.mjs"), "");
      const originalOperator = hasOperator ? readFileSync(join(operatorDir, "index.mjs"), "utf8") : "";
      if (hasOperator) {
        const payload = join(root, cell === "cache-write-failure" ? "failing-tmux" : "new-tmux");
        if (cell === "cache-write-failure") {
          putPackage(payload, operator, current, tmux);
          const meta = join(payload, "package.json");
          writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), scripts: { install: "node write-then-fail.cjs" } }));
          writeFileSync(join(payload, "write-then-fail.cjs"), `require('node:fs').writeFileSync('partial-write', 'partial'); console.error('fixture failed after writing'); process.exit(1);`);
        }
        // Local packing can populate npm's content store. Only the explicit warmup should touch the update cache.
        const packed = await npm("pack", "--ignore-scripts", "--json", "--pack-destination", home, "--cache", join(home, "pack-cache"), payload);
        archive = readFileSync(join(home, JSON.parse(packed.stdout)[0].filename));
        const digest = createHash("sha512").update(archive).digest();
        integrity = cell.includes("missing-integrity") ? undefined : `sha512-${digest.toString("base64")}`;
        const warmStart = requests.length;
        if (cell !== "cache-miss") {
          if (installOnly) {
            const warm = join(home, "warm");
            mkdirSync(warm);
            writeFileSync(join(warm, "package.json"), '{"name":"warm","private":true}');
            await npm("install", "--prefix", warm, "--ignore-scripts", "--legacy-peer-deps", "--no-audit", "--no-fund", `${operator}@${current}`);
          } else await npm("cache", "add", `${operator}@${current}`);
          assert.ok(requests.slice(warmStart).includes(`/${operator}`));
          assert.ok(requests.slice(warmStart).includes("/tmux.tgz"));
        }
        if (mismatch || cell === "cache-miss") {
          // A content-store hit is not itself proof of integrity.
          const hex = digest.toString("hex");
          const content = join(env.npm_config_cache, "_cacache", "content-v2", "sha512", hex.slice(0, 2), hex.slice(2, 4), hex.slice(4));
          if (mismatch) {
            assert.deepEqual(readFileSync(content), archive);
            writeFileSync(content, "not these cached bytes");
          } else assert.equal(existsSync(content), false);
        }
        // Keep the packument in the same cache even when only the tarball is cold.
        if (!installOnly) await npm("view", `${operator}@${current}`, "--prefer-online", "--json");
      }
      const before = await run(["runtimes", "--plain"]);
      if (hasOperator && initialOperator === old) {
        assert.equal(before.code, 4, before.stdout + before.stderr);
        assert.match(before.stderr, /tmux: load failed: .*0\.0\.1/);
      }
      if (cell === "bundled-offline") await assertSharedManager(assert, cli, installedImplementation, extensionRoot, home, env, current, old);
      const start = requests.length;
      refuse = cell === "bundled-refused";
      if (plain) writeFileSync(env.npm_config_userconfig, "offline=true\n");
      const repaired = await run(plain ? ["update"] : ["update", "--self"], plain ? undefined : !refuse);
      if (plain) {
        assert.equal(repaired.code, fixed ? 0 : 1, repaired.stdout + repaired.stderr);
        if (!fixed) {
          assert.match(repaired.stderr, mismatch ? /archive for @cotal-ai\/tmux@.* does not match the cached integrity value/ : /metadata for @cotal-ai\/tmux@.* is incomplete or invalid/);
          assert.match(repaired.stderr, /run `[^`]+ update` again/);
        }
        const selected = await run(["ext", "root"]);
        assert.equal(selected.code, 0, selected.stderr);
        assert.equal(JSON.parse(readFileSync(join(selected.stdout.trim(), "node_modules", operator, "package.json"), "utf8")).version, fixed ? current : old);
        if (!fixed) assert.equal(readFileSync(join(selected.stdout.trim(), "node_modules", operator, "index.mjs"), "utf8"), originalOperator);
        assert.deepEqual(requests.slice(start), []);
        continue;
      }
      const selected = await run(["ext", "root"]);
      assert.equal(selected.code, 0, selected.stderr);
      const selectedRoot = selected.stdout.trim();
      const selectedOperator = join(selectedRoot, "node_modules", operator);
      assert.equal(repaired.code, 0, repaired.stdout + repaired.stderr);
      assert.deepEqual(requests.slice(start), refuse ? ["/cotal-ai"] : []);
      assert.match(repaired.stdout, /^.*The latest-version check was skipped\./m);
      assert.match(repaired.stderr, /added @cotal-ai\/connector-claude-code@/, repaired.stdout + repaired.stderr);
      if (hasOperator && !fixed) {
        const detail = cell === "cache-miss" ? /ENOTCACHED/ : cell === "cache-missing-integrity" ? /metadata for .* is incomplete or invalid/
          : cell === "cache-mismatch" ? /does not match the cached integrity value/ : /fixture failed after writing/;
        assert.match(repaired.stderr, /Offline extension repair for @cotal-ai\/tmux.*did not finish:/);
        assert.match(repaired.stderr, detail);
        assert.match(repaired.stdout, /Extension reconciliation remains for @cotal-ai\/tmux\. When npm can reach the configured registry and offline mode is off, run `[^`]+ update --self` again\./);
        assert.equal(readFileSync(join(selectedOperator, "index.mjs"), "utf8"), originalOperator);
        assert.equal(existsSync(join(selectedOperator, "partial-write")), false);
        assert.equal(existsSync(join(dirname(selectedRoot), ".extensions-promotion.json")), false);
      } else assert.doesNotMatch(repaired.stdout, /Extension reconciliation remains/);
      assert.match(repaired.stdout, /Connector integrations in their harnesses and the local seed generation still need reconciliation\. Run `[^`]+ update` with registry access to finish\./);
      assert.equal(JSON.parse(readFileSync(harness, "utf8")).plugins["cotal@cotal-mesh"][0].version, old);
      assert.equal(JSON.parse(readFileSync(join(dirname(selectedRoot), "seed", "stamp.json"), "utf8")).generation, old);
      const version = await run(["--version"]);
      assert.equal(version.code, 0, version.stderr);
      assert.equal(version.stdout.match(/^\s+claude\s+(\S+)/m)?.[1], current);
      if (hasOperator) assert.equal(version.stdout.match(/^\s+tmux\s+(\S+)/m)?.[1], fixed ? current : initialOperator);
      const after = await run(["runtimes", "--plain"]);
      assert.equal(after.code, hasOperator && !fixed ? 4 : 0, after.stdout + after.stderr);
      if (fixed) {
        assert.match(after.stdout, /tmux\s+installed - reachable/);
        const lock = JSON.parse(readFileSync(join(selectedRoot, "package-lock.json"), "utf8"));
        assert.equal(lock.packages[`node_modules/${operator}`].resolved, `${origin}/tmux.tgz`);
        assert.equal(lock.packages[`node_modules/${operator}`].integrity, integrity);
      }
      assert.deepEqual(requests.slice(start), refuse ? ["/cotal-ai"] : []);
      if (!hasOperator || fixed) {
        const retryStart = requests.length;
        const retry = await run(["update", "--self"], !refuse);
        assert.equal(retry.code, 0, retry.stdout + retry.stderr);
        assert.match(retry.stdout, /Connector integrations in their harnesses and the local seed generation still need reconciliation/);
        assert.equal(retry.stderr, "");
        // A completed seed makes the installation genuinely no-skew again.
        writeFileSync(join(dirname(selectedRoot), "seed", "stamp.json"), JSON.stringify({ generation: current }));
        const noSkew = await run(["update", "--self"], !refuse);
        assert.equal(noSkew.code, 0, noSkew.stdout + noSkew.stderr);
        assert.equal(noSkew.stdout, refuse ? "The registry cannot be reached; nothing was changed.\n" : "npm is in offline mode. The latest-version check was skipped.\n");
        assert.equal(noSkew.stderr, "");
        assert.deepEqual(requests.slice(retryStart), refuse ? ["/cotal-ai", "/cotal-ai"] : []);
      }
      refuse = false;
    }
  } finally {
    if (registry.listening) await new Promise<void>(resolve => registry.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
}

/** Use the ordinary custody seam with an older live process and an unretained prefix. */
async function assertSharedManager(assert: typeof strictAssert, cli: string, implementation: string, prefix: string, home: string, env: NodeJS.ProcessEnv, current: string, old: string): Promise<void> {
  const manager = spawn(process.execPath, ["-e", "setInterval(() => {}, 1e4)"], { cwd: home, env, stdio: "ignore" });
  const done = new Promise<void>(resolve => manager.once("close", () => resolve()));
  const paths = ["extensions.json", "package-lock.json", "node_modules/@cotal-ai/connector-claude-code/package.json"];
  const bytes = () => paths.map(path => readFileSync(join(prefix, path), "utf8"));
  const before = bytes();
  try {
    const child = await promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
      process.argv[1] = ${JSON.stringify(cli)};
      const {executeUpdate,updateRuntime} = await import(${JSON.stringify(pathToFileURL(join(implementation, "dist/commands/update.js")).href)});
      let reads = 0;
      const exit = await executeUpdate(true, {...updateRuntime, version: () => ${JSON.stringify(current)},
        npm: () => ({status:1, stdout:'{"error":{"code":"ENOTCACHED"}}', stderr:''}),
        reportRunningManager: async () => {
          reads++; process.kill(${manager.pid}, 0);
          console.log('Manager still runs Cotal ${old} on the shared prefix.');
          return 'legacy';
        }});
      console.log(JSON.stringify({exit, reads}));
    `], { cwd: home, env: { ...env, npm_config_offline: "true" }, timeout: 30_000 });
    assert.deepEqual(JSON.parse(child.stdout.trim().split("\n").at(-1)!), { exit: 0, reads: 1 });
    assert.match(child.stdout, /Manager still runs Cotal .* on the shared prefix/);
    assert.match(child.stdout, /Extension reconciliation remains for @cotal-ai\/connector-claude-code.*update --self/);
    assert.match(child.stderr, /continuity or installation checks did not permit changes/);
    assert.deepEqual(bytes(), before);
    assert.equal(manager.exitCode, null);
  } finally { manager.kill(); await done; }
}

const counted = countedAssert(strictAssert);
await assertOfflineSelfUpdate(counted.assert as typeof strictAssert);
await assertOfflineUpdateCheck(counted.assert as typeof strictAssert);
await assertOfflineSkew(counted.assert as typeof strictAssert);
emitSentinel({ passed: counted.cells(), failed: 0 });
