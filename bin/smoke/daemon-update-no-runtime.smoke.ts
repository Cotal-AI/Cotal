/** The real update entrypoint must not forget a daemon receipt when runtime discovery fails. */
import assertBase from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { countedAssert, emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { openTelemetryIntake } from "../../implementations/cli/smoke/_telemetry-intake.js";

const counted = countedAssert(assertBase);
const assert: typeof assertBase = counted.assert as typeof assertBase;

if (process.platform !== "linux") skipSuite("daemon receipt without runtime: Linux runtime discovery only");
const repo = join(dirname(fileURLToPath(import.meta.url)), "../..");
const root = realpathSync(mkdtempSync(join(tmpdir(), "dnr-")));
const version = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")).version as string;
const reconciliationHeading = /^Built-in connectors and extensions$/m;
// Serve version discovery only. npm must not receive Cotal metadata for a connector dependency.
const registry = createServer((request, response) => {
  if (request.url !== "/cotal-ai") {
    response.writeHead(404).end();
    return;
  }
  response.end(JSON.stringify({ name: "cotal-ai", "dist-tags": { latest: version }, versions: { [version]: { name: "cotal-ai", version } } }));
});
await new Promise<void>(resolve => registry.listen(0, "127.0.0.1", resolve));
const intake = await openTelemetryIntake();
try {
  for (const kind of ["present", "dangling", "absent", "runtime", "unsafe-runtime"] as const) {
    const directory = join(root, kind);
    for (const part of ["home", "cotal/daemon", "config", "cache", "data", "state", "tmp"]) mkdirSync(join(directory, part), { recursive: true, mode: 0o700 });
    const receipt = join(directory, "cotal/daemon/service-unit.json");
    if (kind === "present") writeFileSync(receipt, "{}", { mode: 0o600 });
    if (kind === "dangling") symlinkSync(join(directory, "missing-receipt"), receipt);
    const managesUnit = kind === "runtime" || kind === "unsafe-runtime";
    const entry = join(repo, "bin/dist/cotal.js");
    const runtime = `/run/user/${process.geteuid!()}`;
    const privateRuntime = join(directory, "runtime");
    const native = join(directory, "native");
    const calls = join(directory, "native.log");
    const preload = join(directory, "runtime.mjs");
    if (managesUnit) {
      mkdirSync(privateRuntime);
      chmodSync(privateRuntime, kind === "runtime" ? 0o700 : 0o755);
      mkdirSync(native, { mode: 0o700 });
      const unitPath = join(directory, "config/systemd/user/cotal-daemon.service");
      mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
      const source = `[Service]\nExecStart="${process.execPath}" "${entry}" daemon serve\n`;
      writeFileSync(unitPath, source, { mode: 0o600 });
      writeFileSync(receipt, JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
      const seed = join(directory, "config/cotal/seed");
      mkdirSync(seed, { recursive: true, mode: 0o700 });
      for (const file of ["authority.json", "authority.bak.json"]) writeFileSync(join(seed, file), JSON.stringify({ everSeeded: ["claude", "opencode", "codex", "hermes", "jcode", "pi", "web"] }), { mode: 0o600 });
      writeFileSync(join(seed, "witness.json"), JSON.stringify({ initialized: true, firstGeneration: version }), { mode: 0o600 });
      // Redirect only runtime stat calls. The user-manager probe must receive the real default path.
      writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
const { lstatSync, readdirSync } = fs;
// Keep the private checkout census independent of unrelated Managers on the test machine.
fs.readdirSync = (file, ...args) => file === '/proc' ? [] : readdirSync(file, ...args);
const runtime = ${JSON.stringify(runtime)}, fixture = ${JSON.stringify(privateRuntime)};
fs.lstatSync = (path, ...args) => lstatSync(typeof path === 'string' && (path === runtime || path.startsWith(runtime + '/')) ? fixture + path.slice(runtime.length) : path, ...args);
syncBuiltinESMExports();\n`);
      writeFileSync(join(native, "systemctl"), `#!${process.execPath}
const runtime = process.env.XDG_RUNTIME_DIR;
require('node:fs').appendFileSync(${JSON.stringify(calls)}, (runtime ?? '<unset>') + '\\n');
if (process.argv.slice(2).join(' ') !== '--user show-environment' || runtime !== ${JSON.stringify(runtime)}) process.exit(1);
console.log(${JSON.stringify(`XDG_CONFIG_HOME=${join(directory, "config")}`)});\n`, { mode: 0o700 });
    }
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, HOME: join(directory, "home"), COTAL_HOME: join(directory, "cotal"),
      XDG_CONFIG_HOME: join(directory, "config"), XDG_CACHE_HOME: join(directory, "cache"),
      XDG_DATA_HOME: join(directory, "data"), XDG_STATE_HOME: join(directory, "state"), TMPDIR: join(directory, "tmp"),
      npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}`,
      COTAL_ALLOW_CHECKOUT_SEED: "1", DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1",
    };
    if (managesUnit) {
      env.PATH = `${native}:${env.PATH}`;
      env.NODE_OPTIONS = `--import=${pathToFileURL(preload).href}`;
      env.COTAL_TELEMETRY = "regular";
      env.COTAL_TELEMETRY_URL = intake.url;
      delete env.DO_NOT_TRACK;
    }
    const before = intake.received.length;
    const child = spawn(process.execPath, managesUnit ? [entry, "update"] : ["--import", join(repo, "node_modules/tsx/dist/loader.mjs"), join(repo, "bin/cotal.ts"), "update", "--self"], { cwd: directory, env, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout.on("data", chunk => output += String(chunk));
    child.stderr.on("data", chunk => output += String(chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let code: number | null;
    try { code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("exit", resolve); }); }
    finally { clearTimeout(timer); }
    await intake.waitForCommand(before);
    const events = intake.received.slice(before).filter(event => event.event === "command");
    if (kind === "runtime") {
      assert.equal(code, 0, output);
      assert.doesNotMatch(output, /installed daemon preflight/);
      assert.match(output, /connector integrations refreshed/);
      // Each step that asks the user's systemd gives it the real folder.
      assert.deepEqual([...new Set(readFileSync(calls, "utf8").trim().split("\n"))], [runtime]);
      assert.equal(events.length, 1);
      assert(events[0]?.command === "update" && events[0].outcome === "ok" && events[0].errorCode === null);
    } else if (kind === "unsafe-runtime") {
      assert.equal(code, 1, output);
      assert.match(output, /running manager continuity check:.*has mode 0755, not 0700/);
      assert.equal(existsSync(calls), false);
      assert.equal(statSync(privateRuntime).mode & 0o777, 0o755);
      assert.doesNotMatch(output, reconciliationHeading);
      assert.equal(events.length, 1);
      const [event] = events;
      assert(event?.command === "update" && event.exitCode === 1);
      assert.equal(event.errorStack, null);
      assert(!JSON.stringify(event).includes(directory) && !JSON.stringify(event).includes("has mode 0755"));
      assert.equal(event.errorCode, "PERMISSION_DENIED", "unsafe daemon runtime continuity classification");
      assert.equal(event.outcome, "refused");
      assert.equal(event.errorMessage, "the Manager continuity check stopped the update");
      console.log("DAEMON CONTINUITY TELEMETRY: classified the refusal without private details");
    } else if (kind !== "absent") {
      assert.equal(code, 2, output);
      assert.match(output, /Request refused\n\s+Cotal couldn't read its background service record\.\n\s*Outcome:\s+refused\n\s*Code:\s+CONFLICT\n\s*Native code:\s+SERVICE_RECORD_UNREADABLE\n\s*Next\n\s+run `cotal daemon repair` to check the background service record/);
      assert.doesNotMatch(output, /XDG_RUNTIME_DIR is not set/);
      assert.doesNotMatch(output, /Built-in connectors|wrote operator-global seed store payload/);
      assert.equal(existsSync(join(directory, "config/cotal/seed")), false, output);
      assert.equal(existsSync(join(directory, "config/cotal/extensions.json")), false, output);
    } else {
      assert.equal(code, 0, output);
      assert.match(output, /Update:\s+no newer latest tag/);
      assert.doesNotMatch(output, reconciliationHeading);
      assert.doesNotMatch(output, /installed daemon preflight|wrote operator-global seed store payload/);
      assert.equal(existsSync(join(directory, "config/cotal/seed")), false, output);
      assert.equal(existsSync(join(directory, "config/cotal/extensions")), false, output);
    }
    console.log(`PASS real update without runtime: ${kind} receipt`);
  }
  await bootstrapGuards();
  emitSentinel({ passed: counted.cells(), failed: 0 });
} finally {
  await new Promise<void>(resolve => intake.server.close(() => resolve()));
  await new Promise<void>((resolve, reject) => registry.close(error => error ? reject(error) : resolve()));
  rmSync(root, { recursive: true, force: true });
}

async function bootstrapGuards(): Promise<void> {
  const cases = [
    ["daemon-lock", "home/daemon/daemon.lock"],
    ["inventory", "config/cotal/extensions/extensions.json"],
    ["seed", "config/cotal/seed"],
    ["extension-lock", "config/cotal/.extensions.lock"],
    ["old-install-key", `config/cotal/installs/${"a".repeat(64)}/sets/${version}/cotal/seed`],
    ["older-harness-registration", "home/codex-plugin/plugins/cotal/dist/cli.json"],
    ["claude-plugin-record", "claude-cache/installed_plugins.json"],
    ["claude-user-mcp", "claude-config/.claude.json"],
    ["claude-desktop-mcp", "home/Library/Application Support/Claude/claude_desktop_config.json"],
    ["codex-plugin-cache", "codex-config/plugins/cache/cotal-mesh/cotal/0.0.1/dist/cli.json"],
    ["automatic-seeding-disabled", ""], ["automatic", ""], ["space", ""], ["on", ""],
    ...["home/daemon/service-unit.json", "home/daemon/daemon.lock", "config/cotal/seed", "config/cotal/extensions",
      "config/cotal/.extensions.lock", "config/cotal/.extensions-promotion.json", "config/cotal/installs",
      "home/claude-plugin", "home/codex-plugin", "claude-cache/installed_plugins.json", "claude-config/.claude.json",
      "codex-config/plugins/cache/cotal-mesh"].map(path => ["read-error", path]),
  ] as const;
  for (const [index, [kind, relative]] of cases.entries()) {
    const directory = join(root, `guard-${index}`);
    for (const name of ["home", "config", "tmp"]) mkdirSync(join(directory, name), { recursive: true, mode: 0o700 });
    const path = join(directory, relative ?? "");
    if (kind === "seed" || kind === "old-install-key") mkdirSync(path, { recursive: true, mode: 0o700 });
    else if (relative && kind !== "read-error") {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      const old = join(directory, "former-prefix");
      const server = { command: process.execPath, args: [join(old, "claude-plugin/cotal/dist/seat.cjs")] };
      const data = kind === "inventory" ? { extensions: [{ pkg: "@cotal-ai/pi", version, provides: [], commands: [], source: "seeded" }] }
        : kind === "older-harness-registration" || kind === "codex-plugin-cache" ? { argv: [process.execPath, join(old, "dist/cotal.js")] }
        : kind === "claude-plugin-record" ? { version: 2, plugins: { "cotal@cotal-mesh": [{ scope: "user", installPath: old, version: "0.0.1" }] } }
        : kind === "claude-user-mcp" ? { mcpServers: { cotal: server } }
        : kind === "claude-desktop-mcp" ? { mcpServers: { cotal: { ...server, args: [...server.args, "--desktop"] } } }
        : undefined;
      writeFileSync(path, data ? JSON.stringify(data) : "", { mode: 0o600 });
    }
    const preload = join(directory, "guard.mjs");
    writeFileSync(preload, `import fs from 'node:fs'; import { syncBuiltinESMExports } from 'node:module';
${kind === "claude-desktop-mcp" ? `// Exercise the macOS config lookup without selecting other macOS runtime paths.
const host = process.platform;
Object.defineProperty(process, 'platform', { get: () => new Error().stack.includes('hasNativeConnectorRegistration') ? 'darwin' : host });` : ""}
const { lstatSync, readdirSync } = fs;
fs.readdirSync = (file, ...args) => file === '/proc' ? [] : readdirSync(file, ...args);
fs.lstatSync = (file, ...args) => {
  if (file === ${JSON.stringify(kind === "read-error" ? path : "")} && new Error().stack.includes('canDeferConnectorBootstrap')) {
    console.error('fixture: deciding path is unreadable');
    throw Object.assign(new Error('fixture EACCES'), { code: 'EACCES' });
  }
  return lstatSync(file, ...args);
};
syncBuiltinESMExports();\n`);
    const target = kind === "space" ? ["--space", "missing-space"] : kind === "on" ? ["--on", "missing-manager"] : [];
    const child = spawn(process.execPath, [join(repo, "bin/dist/cotal.js"), "update", "--self", ...target], {
      cwd: directory, stdio: ["ignore", "pipe", "pipe"], env: {
        PATH: process.env.PATH, HOME: join(directory, "home"), COTAL_HOME: join(directory, "home"),
        XDG_CONFIG_HOME: join(directory, "config"), TMPDIR: join(directory, "tmp"),
        CLAUDE_CONFIG_DIR: join(directory, "claude-config"), CLAUDE_CODE_PLUGIN_CACHE_DIR: join(directory, "claude-cache"),
        CODEX_HOME: join(directory, "codex-config"),
        npm_config_registry: `http://127.0.0.1:${(registry.address() as AddressInfo).port}`,
        COTAL_ALLOW_CHECKOUT_SEED: "1", DO_NOT_TRACK: "1", NO_COLOR: "1", NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
        ...(kind === "automatic" ? { COTAL_AUTO_UPDATE: "1" } : {}),
        ...(kind === "automatic-seeding-disabled" ? { COTAL_SKIP_CONNECTOR_SEED: "1" } : {}),
      },
    });
    let output = "";
    child.stdout.on("data", chunk => output += String(chunk));
    child.stderr.on("data", chunk => output += String(chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 60_000);
    let code: number | null;
    try { code = await new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); }); }
    finally { clearTimeout(timer); }
    assert.notEqual(code, null, `${kind} ${relative}: ${output}`);
    assert.doesNotMatch(output, /Built-in connectors are set up by the first command/);
    if (kind === "read-error") assert.match(output, /fixture: deciding path is unreadable/);
    if (["daemon-lock", "automatic-seeding-disabled", "claude-plugin-record", "claude-user-mcp", "claude-desktop-mcp", "codex-plugin-cache"].includes(kind)) {
      assert.match(output, reconciliationHeading, `${kind}: ${output}`);
    }
    if (kind === "daemon-lock") {
      // The same home without the lock file gets neither folder ("absent" above).
      assert.equal(code, 0, output);
      assert.match(output, /connector integrations refreshed/);
      for (const made of ["seed", "extensions"]) assert(existsSync(join(directory, "config/cotal", made)), `${kind}: no ${made} folder: ${output}`);
    }
    assert.match(output, target.length ? /running manager continuity check|installed connector reconciliation admission/i
      : /^Built-in connectors and extensions$|extensions manifest|extension mutation lock|daemon lifetime/im, `${kind} ${relative}: ${output}`);
    console.log(`PASS real update bootstrap guard: ${kind} ${relative}`);
  }
}
