/**
 * The printed applications sentence, driven through the built CLI against a served daemon.
 *
 * The daemon holds a cached hosted-Manager refusal and one sign-in record. No network sign-in
 * happens. The sentence appears on `status` and on a non-local `setup` only while that record is
 * unexpired and the recorded unit pins this CLI. A second sign-in, an expired record, no unit, a
 * unit that pins another entry, no sign-in, a relative PATH entry, an unfinished repair, and a
 * local setup stay quiet, and the application line stays. Those two states name no command,
 * because the command that repairs them is not `daemon setup`. Once the unit gains this shell's
 * folder and the resolver on that PATH reports the application available, the sentence is gone.
 *
 * Run: tsx bin/smoke/daemon-hidden-application-cli.smoke.ts
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, delimiter, dirname, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { fileURLToPath } from "node:url";
import { writeSecretFile } from "@cotal-ai/core";
import { peerCredentials } from "@cotal-ai/seat";
import { skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { spaceSegment } from "@cotal-ai/workspace";
import { recordMesh, removeMesh } from "@cotal-ai/workspace";
import { resolveHarness } from "../../implementations/manager/src/harness-resolution.js";
import { describeExecutionGeneration, retainExecutionGeneration, writeExecutionDescriptor } from "../execution-store.js";
import { daemonPaths } from "../daemon/endpoint.js";
import { refreshedDaemonPath } from "../daemon/install.js";
import { serveDaemon } from "../daemon/server.js";
import { servicePolicyRepairFile, serviceRepairFile } from "../daemon/service-repair.js";

if (process.platform !== "linux") skipSuite("daemon-hidden-application-cli: the built CLI reads the Linux service socket");

const realTmp = mkdtempSync(join("/tmp", "cotal-hidden-cli-root-"));
const root = mkdtempSync(join(realTmp, "home-"));
const runtime = join(root, "run");
mkdirSync(runtime, { mode: 0o700 });
const home = join(root, "home");
const project = join(home, "project");
mkdirSync(project, { recursive: true, mode: 0o700 });
const saved = {
  HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME, COTAL_HOME: process.env.COTAL_HOME, PATH: process.env.PATH,
};
const bin = join(root, "apps");
mkdirSync(bin, { mode: 0o700 });
writeFileSync(join(bin, "aa-bin"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_RUNTIME_DIR = runtime;
process.env.XDG_CONFIG_HOME = join(home, ".config");
process.env.COTAL_HOME = join(home, ".cotal");
process.env.PATH = `${bin}${delimiter}${saved.PATH ?? ""}`;
mkdirSync(process.env.COTAL_HOME, { mode: 0o700 });
const manifest = join(process.env.XDG_CONFIG_HOME, "cotal", "extensions");
mkdirSync(join(manifest, "node_modules", "@fixture", "aa", "node_modules", "@cotal-ai"), { recursive: true, mode: 0o700 });
writeFileSync(join(manifest, "node_modules", "@fixture", "aa", "package.json"), JSON.stringify({ name: "@fixture/aa", version: "0.0.0", type: "module" }));
writeFileSync(join(manifest, "node_modules", "@fixture", "aa", "index.js"), `import { registry } from "@cotal-ai/core";
registry.register({ kind: "connector", name: "aa", requires: ["aa-bin"], buildLaunch: () => ({ command: "aa-bin", args: [] }) });
`);
const core = dirname(fileURLToPath(import.meta.resolve("@cotal-ai/core")));
symlinkSync(core, join(manifest, "node_modules", "@fixture", "aa", "node_modules", "@cotal-ai", "core"));
writeFileSync(join(manifest, "extensions.json"), JSON.stringify({ extensions: [{
  pkg: "@fixture/aa", version: "0.0.0", spec: "@fixture/aa@0.0.0",
  provides: [{ kind: "connector", name: "aa" }], commands: [],
  connectors: [{ name: "aa", requires: ["aa-bin"], eventPlane: false, setup: null }],
}] }));

const cli = join(fileURLToPath(new URL("..", import.meta.url)), "dist", "cotal.js");
const entry = realpathSync(cli);
const node = realpathSync(process.execPath);
const unitPath = join(root, "cotal-daemon.service");
const render = (file: string) => `[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nEnvironment=PATH="/usr/bin:/bin"\nExecStart="${node}" "--max-semi-space-size=1" "${file}" daemon serve\n`;
const own = render(entry);
const foreign = render(join(dirname(entry), "cotal-program.js"));
const receipt = (source: string) => `${JSON.stringify({ v: 1, mechanism: "systemd-user", unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: new Date().toISOString() })}\n`;
const paths = daemonPaths();
const sessionFile = join(process.env.COTAL_HOME, "idp-sessions.json");
const session = (live: boolean, second = false) => JSON.stringify({ ver: 1, sessions: {
  "http://127.0.0.1:9": { token: "opaque-token", expiresAt: Math.floor(Date.now() / 1000) + (live ? 3600 : -60), sub: "user" },
  ...(second ? { "http://127.0.0.2:9": { token: "opaque-token-2", expiresAt: Math.floor(Date.now() / 1000) + 3600, sub: "user" } } : {}),
} }, null, 2);
const refusal = join(process.env.COTAL_HOME, "daemon", spaceSegment("seen"), "manager-refusal.json");
mkdirSync(join(refusal, ".."), { recursive: true, mode: 0o700 });
const reason = "aa harness needs aa-bin on PATH - not found";
writeFileSync(refusal, JSON.stringify({ space: "seen", state: "refused", restarts: 0, connectors: [{ agent: "aa", state: "unavailable", reason }] }), { mode: 0o600 });

const daemon = await serveDaemon({ paths, version: "0.0.0-hidden-cli", sessionDir: process.env.COTAL_HOME, peerUid: (sock) => peerCredentials(sock).uid });
let checks = 0;
const check = (name: string, value: unknown) => { assert.ok(value, name); checks++; writeSync(1, `  ✓ ${name}\n`); };
const lineOf = (text: string, start: string) => text.split("\n").find((row) => row.includes(start)) ?? "";
/** A child environment with the live COTAL_ keys removed, then this fixture's own home put back. */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(copy)) if (key.startsWith("COTAL_")) delete copy[key];
  copy.COTAL_HOME = process.env.COTAL_HOME;
  return smokeTelemetryEnv({ ...copy, NO_COLOR: "1", ...extra });
}

const run = (args: string[], program = cli) => new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
  const child = spawn(node, [program, ...args], {
    cwd: project,
    env: childEnv({ COTAL_SKIP_CONNECTOR_SEED: "1" }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "", err = "";
  child.stdout.on("data", (chunk) => { out += chunk; });
  child.stderr.on("data", (chunk) => { err += chunk; });
  child.on("close", (code) => resolve({ code, out, err }));
});
const sentence = "the background service cannot see aa";
const quiet = (result: { code: number | null; out: string }) => {
  const line = lineOf(result.out, "Agent applications:");
  return result.code === 0 && line.includes("aa") && !result.out.includes(sentence);
};
try {
  writeFileSync(unitPath, own, { mode: 0o600 });
  writeSecretFile(join(paths.state, "service-unit.json"), receipt(own));
  recordMesh({ space: "seen", server: "nats://127.0.0.1:4222", root: project, mode: "open", origin: "manual", ts: new Date().toISOString() });
  writeSecretFile(sessionFile, session(true));
  const status = await run(["status", "--plain"]);
  const statusLine = lineOf(status.out, "Agent applications:");
  const condition = "when no agent is running on this computer";
  check("status names the sentence while this installation holds one unexpired sign-in",
    status.code === 0 && statusLine.includes("aa") && statusLine.includes(sentence) && statusLine.includes("daemon setup") && statusLine.includes(condition));
  const setup = await run(["setup", "--destination", "self-hosted", "--harness", "aa", "--project", project, "--space", "seen", "--no-input", "--plain"]);
  const setupLine = lineOf(setup.out, "application:");
  check("a non-local setup names the same sentence",
    setup.code === 0 && setupLine.includes("aa") && setupLine.includes(sentence) && setup.out.includes("daemon setup"));
  removeMesh("seen");
  const local = await run(["setup", "--destination", "local", "--harness", "aa", "--project", project, "--space", "home", "--no-input", "--plain"]);
  check("a local setup stays quiet", local.code === 0 && !local.out.includes(sentence) && !local.out.includes("daemon setup"));
  recordMesh({ space: "seen", server: "nats://127.0.0.1:4222", root: project, mode: "open", origin: "manual", ts: new Date().toISOString() });
  writeFileSync(unitPath, foreign, { mode: 0o600 });
  writeSecretFile(join(paths.state, "service-unit.json"), receipt(foreign));
  const other = await run(["status", "--plain"]);
  check("a unit recorded by another installation stays quiet", quiet(other));
  rmSync(join(paths.state, "service-unit.json"), { force: true });
  const none = await run(["status", "--plain"]);
  check("no recorded unit stays quiet", quiet(none));
  writeFileSync(unitPath, own, { mode: 0o600 });
  writeSecretFile(join(paths.state, "service-unit.json"), receipt(own));
  writeSecretFile(sessionFile, session(false));
  const expired = await run(["status", "--plain"]);
  check("an expired sign-in stays quiet", quiet(expired));
  writeSecretFile(sessionFile, session(true, true));
  const several = await run(["status", "--plain"]);
  check("several sign-ins stay quiet", quiet(several));
  rmSync(sessionFile, { force: true });
  const unsigned = await run(["status", "--plain"]);
  check("no sign-in stays quiet while the application line remains", quiet(unsigned));
  writeSecretFile(sessionFile, session(true));
  const absolute = process.env.PATH ?? "";
  process.env.PATH = `node_modules/.bin${delimiter}${absolute}`;
  const relativePath = await run(["status", "--plain"]);
  process.env.PATH = absolute;
  const restored = await run(["status", "--plain"]);
  check("a relative PATH entry names no command, and dropping it is the step that prints the sentence",
    quiet(relativePath) && !relativePath.out.includes("daemon setup") && !relativePath.out.includes("daemon status")
    && restored.code === 0 && lineOf(restored.out, "Agent applications:").includes(sentence) && restored.out.includes("daemon setup"));
  const repairFile = serviceRepairFile(paths.state);
  const repairText = `${JSON.stringify({
    v: 1, receipt: JSON.parse(receipt(own)), previousSource: own, nextSource: own, enabled: true,
    argv: [node, entry, "daemon", "serve"], version: "0.0.0-hidden-cli", hostedSpaces: ["seen"], phase: "prepared",
  })}\n`;
  writeSecretFile(repairFile, repairText);
  const unfinished = await run(["status", "--plain"]);
  check("an unfinished repair names no command",
    quiet(unfinished) && !unfinished.out.includes("daemon setup") && !unfinished.out.includes("daemon status"));
  rmSync(repairFile, { force: true });
  const cleared = await run(["status", "--plain"]);
  check("removing the unfinished repair is the step that prints the sentence",
    cleared.code === 0 && lineOf(cleared.out, "Agent applications:").includes(sentence) && cleared.out.includes("daemon setup"));
  const policyFile = servicePolicyRepairFile(paths.state);
  writeSecretFile(policyFile, repairText);
  const policy = await run(["status", "--plain"]);
  check("a policy repair record names no command",
    quiet(policy) && !policy.out.includes("daemon setup") && !policy.out.includes("daemon status"));
  rmSync(policyFile, { force: true });
  const afterPolicy = await run(["status", "--plain"]);
  check("removing the policy repair record is the step that prints the sentence",
    afterPolicy.code === 0 && lineOf(afterPolicy.out, "Agent applications:").includes(sentence) && afterPolicy.out.includes("daemon setup"));
  const advisory = pathToFileURL(join(fileURLToPath(new URL("../..", import.meta.url)), "packages/core/dist/advisory-lock.js")).href;
  const holder = spawn(node, ["--input-type=module", "-e", `
    import { acquireLock } from ${JSON.stringify(advisory)};
    const held = acquireLock(process.argv[1]);
    process.stdin.resume();
    process.stdin.once("end", () => held.release());
  `, join(paths.state, "service-repair.lock")], { stdio: ["pipe", "ignore", "inherit"] });
  try {
    for (let i = 0; !existsSync(join(paths.state, "service-repair.lock")); i++) {
      if (i >= 200 || holder.exitCode !== null) throw new Error("another process did not hold the repair lock");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const locked = await run(["status", "--plain"]);
    holder.stdin!.end();
    await new Promise((resolve) => holder.once("close", resolve));
    const unlocked = await run(["status", "--plain"]);
    check("a repair lock held by another process names no command, and its release is the step that prints the sentence",
      quiet(locked) && !locked.out.includes("daemon setup") && !locked.out.includes("daemon status")
      && unlocked.code === 0 && lineOf(unlocked.out, "Agent applications:").includes(sentence) && unlocked.out.includes("daemon setup"));
  } finally { holder.stdin?.end(); }
  const narrow = readFileSync(unitPath, "utf8");
  const accountPath = `${bin}${delimiter}/usr/bin${delimiter}/bin`;
  const widened = refreshedDaemonPath("systemd-user", narrow, accountPath);
  if (!widened?.includes(bin)) throw new Error("the recorded unit did not gain this shell's application folder");
  const pinned = /Environment=PATH="((?:\\.|[^"\\])*)"/.exec(widened)?.[1]?.replace(/\\([\\"])/g, "$1");
  const savedPath = process.env.PATH;
  process.env.PATH = pinned;
  const seen = resolveHarness("aa", ["aa-bin"]);
  process.env.PATH = savedPath;
  writeFileSync(unitPath, widened, { mode: 0o600 });
  writeSecretFile(join(paths.state, "service-unit.json"), receipt(widened));
  writeFileSync(refusal, JSON.stringify({ space: "seen", state: "refused", restarts: 0, connectors: [{ agent: "aa", state: seen.reason ? "unavailable" : "available", ...(seen.reason ? { reason: seen.reason } : {}) }] }), { mode: 0o600 });
  const served = daemon.status().managers?.flatMap((manager) => manager.connectors ?? []) ?? [];
  const repaired = await run(["status", "--plain"]);
  const repairedLine = lineOf(repaired.out, "Agent applications:");
  check("the sentence is gone once the repaired unit's report says the application is available",
    repaired.code === 0 && repairedLine.includes("aa") && !repaired.out.includes(sentence)
    && readFileSync(unitPath, "utf8").includes(bin)
    && served.some((connector) => connector.agent === "aa" && connector.state === "available"));
  const installedRoot = join(root, "prefix/lib/node_modules/cotal-ai");
  const built = join(fileURLToPath(new URL("..", import.meta.url)));
  const workspace = dirname(built);
  const moduleLog = join(realTmp, "status-modules.txt");
  const observer = join(realTmp, "observe-status.mjs");
  writeFileSync(observer, [
    'import { registerHooks } from "node:module";',
    'import { appendFileSync } from "node:fs";',
    'registerHooks({ load(url, context, next) {',
    '  if (url.startsWith("file://")) appendFileSync(process.env.MODULE_LOG, decodeURIComponent(url.slice(7)) + "\\n");',
    '  return next(url, context);',
    '}});',
    '',
  ].join("\n"));
  const observed = spawn(node, ["--import", observer, cli, "status", "--plain"], {
    cwd: project,
    env: childEnv({ MODULE_LOG: moduleLog, COTAL_SKIP_CONNECTOR_SEED: "1" }),
    stdio: ["ignore", "ignore", "inherit"],
  });
  if (await new Promise<number | null>((resolve) => observed.once("close", resolve)) !== 0) throw new Error("the installed status did not load its module graph");
  const closure = new Set(readFileSync(moduleLog, "utf8").trim().split("\n").filter(Boolean)
    .map((file) => realpathSync(file)).filter((file) => file.startsWith(workspace + sep)));
  // The load hook records imports. service-definition.js reads its schema with readFileSync, so that file is not in the log.
  for (const file of closure) {
    if (!file.endsWith(".js") && !file.endsWith(".mjs") && !file.endsWith(".cjs")) continue;
    const pattern = /new URL\(\s*(["'])(\.[^"']+)\1\s*,\s*import\.meta\.url\s*\)/g;
    const text = readFileSync(file, "utf8");
    for (let match = pattern.exec(text); match; match = pattern.exec(text)) {
      const candidate = join(dirname(file), match[2]);
      if (!existsSync(candidate)) continue;
      let target: string;
      try { target = realpathSync(candidate); } catch { continue; }
      if (target.startsWith(workspace + sep) && lstatSync(target).isFile()) closure.add(target);
    }
  }
  // agent-skills resolves its bundle from import.meta.dirname, so the load hook never records those files.
  const skillsJoin = /join\(\s*import\.meta\.dirname\s*,\s*(?:"\.\."|'\.\.')\s*,\s*(?:"\.\."|'\.\.')\s*,\s*"cotal-skills"\s*,\s*"skills"\s*\)/;
  const addTree = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) continue;
      if (info.isDirectory()) addTree(path);
      else if (info.isFile()) {
        const target = realpathSync(path);
        if (target.startsWith(workspace + sep)) closure.add(target);
      }
    }
  };
  for (const file of closure) {
    if (!file.endsWith(".js") && !file.endsWith(".mjs") && !file.endsWith(".cjs")) continue;
    if (!skillsJoin.test(readFileSync(file, "utf8"))) continue;
    addTree(join(dirname(file), "..", "..", "cotal-skills"));
  }
  // node-pty and the seat helper require a native file by a path they build, so the import hook never records it.
  const packageRoot = (file: string) => {
    let directory = dirname(file);
    while (directory.startsWith(workspace)) {
      if (existsSync(join(directory, "package.json"))) return directory;
      const parent = dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    return undefined;
  };
  const addNative = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      if (lstatSync(path).isDirectory()) addNative(path);
      else if (name.endsWith(".node")) {
        const target = realpathSync(path);
        if (target.startsWith(workspace + sep) && lstatSync(target).isFile()) closure.add(target);
      }
    }
  };
  const nativePackages = new Set<string>();
  for (const file of closure) {
    const root = packageRoot(file);
    if (root) nativePackages.add(root);
  }
  const platformNative = `${process.platform}-${process.arch}`;
  for (const root of nativePackages) {
    addNative(join(root, "prebuilds", platformNative));
    addNative(join(root, "build", "Release", platformNative));
  }
  // The runtime host reads the retained workflow worker from disk instead of importing it, so the load hook
  // never logs it. Any other file a module reads this way needs the same explicit entry.
  for (const root of nativePackages) {
    if ((JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown }).name !== "@cotal-ai/lang") continue;
    const worker = join(root, "dist", "engine", "worker-entry.retained.js");
    if (!existsSync(worker)) throw new Error(`the language package has no retained workflow worker at ${worker}; build it first`);
    closure.add(realpathSync(worker));
  }
  for (const file of [...closure]) {
    let directory = dirname(file);
    while (directory.startsWith(workspace)) {
      const manifest = join(directory, "package.json");
      if (existsSync(manifest)) closure.add(realpathSync(manifest));
      directory = dirname(directory);
    }
  }
  mkdirSync(installedRoot, { recursive: true, mode: 0o700 });
  const manifest = JSON.parse(readFileSync(join(built, "package.json"), "utf8")) as { engines: unknown };
  writeFileSync(join(installedRoot, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.0.0-hidden-cli", type: "module", bin: { cotal: "./dist/cotal.js" }, engines: manifest.engines }));
  const inside = (file: string) => {
    const fromWorkspace = relative(workspace, file);
    return fromWorkspace !== ".." && !fromWorkspace.startsWith(`..${sep}`) && !fromWorkspace.startsWith("/") ? fromWorkspace : undefined;
  };
  const placed = (file: string) => join(installedRoot, "vendor", inside(file)!);
  for (const file of closure) {
    const destination = placed(file);
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    if (!lstatSync(file).isSymbolicLink()) cpSync(file, destination);
  }
  const linked = new Set<string>();
  const linkClosure = (directory: string) => {
    const source = realpathSync(directory);
    if (!inside(source) || linked.has(source)) return;
    linked.add(source);
    const visit = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name), info = lstatSync(path);
        if (info.isSymbolicLink()) {
          let target: string;
          try { target = realpathSync(path); } catch { continue; }
          if (!inside(target) || !existsSync(placed(target))) continue;
          const destination = placed(path);
          mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
          if (!existsSync(destination)) symlinkSync(relative(dirname(destination), placed(target)), destination);
          if (lstatSync(target).isDirectory()) linkClosure(target);
        } else if (info.isDirectory() && (name === "node_modules" || dir.includes(`${sep}node_modules`))) visit(path);
      }
    };
    visit(source);
  };
  // pnpm keeps a package's dependencies beside it, in the node_modules folder that holds the package.
  const linkSibling = (directory: string) => {
    const source = realpathSync(directory);
    if (!inside(source) || linked.has(source)) return;
    linked.add(source);
    const visit = (dir: string) => {
      for (const name of readdirSync(dir)) {
        if (name === ".bin" || name === ".pnpm") continue;
        const path = join(dir, name);
        const info = lstatSync(path);
        if (info.isSymbolicLink()) {
          let target: string;
          try { target = realpathSync(path); } catch { continue; }
          if (!inside(target) || !existsSync(placed(target))) continue;
          const destination = placed(path);
          mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
          if (!existsSync(destination)) symlinkSync(relative(dirname(destination), placed(target)), destination);
        } else if (info.isDirectory() && name.startsWith("@")) visit(path);
      }
    };
    visit(source);
  };
  for (const file of closure) {
    let directory = dirname(file);
    while (inside(directory)) {
      if (basename(directory) === "node_modules") linkSibling(directory);
      if (existsSync(join(directory, "package.json"))) linkClosure(directory);
      directory = dirname(directory);
    }
  }
  cpSync(join(built, "dist/cotal.js"), join(installedRoot, "dist/cotal.js"));
  const program = placed(join(built, "dist/cotal-program.js"));
  if (!existsSync(program)) throw new Error("the retained copy has no program");
  mkdirSync(join(installedRoot, "dist"), { recursive: true, mode: 0o700 });
  writeFileSync(join(installedRoot, "dist/cotal-program.js"), "import \"../vendor/bin/dist/cotal-program.js\";\n", { mode: 0o644 });
  const seal = (path: string) => {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) return;
    const mode = info.mode & 0o7755;
    if (mode !== (info.mode & 0o7777)) chmodSync(path, mode);
    if (info.isDirectory()) for (const name of readdirSync(path)) seal(join(path, name));
  };
  seal(installedRoot);
  const generation = retainExecutionGeneration(installedRoot, installedRoot);
  writeExecutionDescriptor(installedRoot, describeExecutionGeneration(installedRoot, generation));
  const logicalEntry = realpathSync(join(installedRoot, "dist/cotal.js"));
  const retainedUnit = render(logicalEntry);
  writeFileSync(unitPath, retainedUnit, { mode: 0o600 });
  writeSecretFile(join(paths.state, "service-unit.json"), receipt(retainedUnit));
  writeFileSync(refusal, JSON.stringify({ space: "seen", state: "refused", restarts: 0, connectors: [{ agent: "aa", state: "unavailable", reason }] }), { mode: 0o600 });
  const retainedStatus = await run(["status", "--plain"], logicalEntry);
  const retainedLine = lineOf(retainedStatus.out, "Agent applications:");
  if (retainedStatus.code !== 0 || !retainedLine.includes(sentence) || !retainedStatus.out.includes("daemon setup"))
    throw new Error(`retained status stayed quiet (exit ${retainedStatus.code}): ${retainedLine}\n${retainedStatus.err}`);
  check("a retained generation still names the sentence, because the unit pins the installed entry",
    realpathSync(join(generation.root, "dist/cotal.js")) !== logicalEntry
    && retainedLine.includes(sentence) && retainedStatus.out.includes("daemon setup"));
} finally {
  await daemon.close();
  rmSync(unitPath, { force: true });
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(root, { recursive: true, force: true });
}
writeSync(1, `daemon-hidden-application-cli: ${checks} checks\n`);
