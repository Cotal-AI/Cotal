/** Real npm removal, failed seed cleanup, and managed-prefix lockfile overrides must preserve
 * copied file-based extensions. Exercises the built CLI offline (empty npm cache and local
 * loopback fixture tarballs, never a public registry) in private prefixes. Never starts a
 * connector or broker. Build the workspace first. Run: pnpm smoke:ext-install-copies
 */
import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { emitSentinel } from "@cotal-ai/smoke-kit";
import { BUILT_IN_PACKAGES, resolveOnPath, SEEDED_EXTENSIONS } from "@cotal-ai/workspace";
import { writePluginFixture } from "../../../scripts/plugin-fixture.mjs";

function commandFixture(dir: string, name: string, word: string, options: {
  entry?: string; packageFields?: Record<string, unknown>; run?: string; prelude?: string;
} = {}): void {
  const command = { kind: "command", name: word, summary: "Fixture command" };
  writePluginFixture(dir, {
    name, version: "1.0.0", provides: [command], entry: options.entry, packageFields: options.packageFields,
    factorySource: `${options.prelude ?? ""}\nexport default host => host.register({ ...${JSON.stringify(command)}, run() { ${options.run ?? ""} } });\n`,
  });
}

function legacyFixture(dir: string, name: string, entry: string, body: string, fields: Record<string, unknown> = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({
    name, version: "1.0.0", type: "module", main: entry, peerDependencies: { "@cotal-ai/core": "*" }, ...fields,
  }));
  writeFileSync(join(dir, entry), body);
}

const execFileAsync = promisify(execFile);

interface FixtureTarball {
  readonly version: string;
  readonly bytes: Buffer;
  readonly shasum: string;
  readonly integrity: string;
}

function buildOfflineFixtureTarballs(repo: string, root: string, realNpm: string, baseEnv: NodeJS.ProcessEnv): Map<string, FixtureTarball> {
  const tarDir = join(root, "loopback-tarballs");
  mkdirSync(tarDir, { recursive: true });
  const out = new Map<string, FixtureTarball>();
  for (const { srcDir } of Object.values(SEEDED_EXTENSIONS)) {
    const meta = JSON.parse(readFileSync(join(repo, srcDir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      optionalDependencies?: Record<string, string>;
    };
    for (const [depName, range] of Object.entries({ ...meta.dependencies, ...meta.optionalDependencies })) {
      if (depName.startsWith("@cotal-ai/") || out.has(depName)) continue;
      const depVer = range.match(/\d+\.\d+\.\d+/)?.[0] ?? "1.0.0";
      const src = join(tarDir, "src", depName.replace(/[^a-z0-9.-]/gi, "_"));
      mkdirSync(src, { recursive: true });
      writeFileSync(join(src, "package.json"), JSON.stringify({ name: depName, version: depVer, type: "module", main: "index.js" }));
      writeFileSync(join(src, "index.js"), "export default {};\n");
      const packed = spawnSync(realNpm, ["pack", "--ignore-scripts", "--offline", "--silent", "--pack-destination", tarDir, src], {
        cwd: tarDir,
        env: { ...baseEnv, npm_config_cache: join(tarDir, "pack-cache"), npm_config_update_notifier: "false" },
        encoding: "utf8",
        shell: process.platform === "win32",
      });
      assert.equal(packed.status, 0, packed.stdout + packed.stderr);
      const tgzName = packed.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
      assert.ok(tgzName, `npm pack produced no tarball for ${depName}`);
      const bytes = readFileSync(join(tarDir, tgzName));
      out.set(depName, {
        version: depVer,
        bytes,
        shasum: createHash("sha1").update(bytes).digest("hex"),
        integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      });
    }
  }
  return out;
}

function ensureSeededConnectorsFixture(repo: string, root: string, realNpm: string, baseEnv: NodeJS.ProcessEnv): string {
  const prepacked = join(repo, "bin/seeded-connectors");
  if (existsSync(join(prepacked, "_shared/placements.json"))) return prepacked;
  const outRoot = join(root, "seeded-connectors");
  const packTmp = join(root, "seeded-pack-tmp");
  mkdirSync(join(outRoot, "_shared"), { recursive: true });
  mkdirSync(packTmp, { recursive: true });
  for (const [name, { srcDir }] of Object.entries(SEEDED_EXTENSIONS)) {
    const packed = spawnSync(realNpm, ["pack", "--ignore-scripts", "--offline", "--silent", "--pack-destination", packTmp, join(repo, srcDir)], {
      cwd: packTmp,
      env: { ...baseEnv, npm_config_cache: join(packTmp, "cache"), npm_config_update_notifier: "false" },
      encoding: "utf8",
      shell: process.platform === "win32",
    });
    assert.equal(packed.status, 0, packed.stdout + packed.stderr);
    const tgz = packed.stdout.trim().split(/\r?\n/).filter(Boolean).pop();
    assert.ok(tgz, `npm pack produced no tarball for ${name}`);
    const dest = join(outRoot, name);
    mkdirSync(dest, { recursive: true });
    const untar = spawnSync("tar", ["xzf", join(packTmp, tgz), "-C", dest, "--strip-components=1"], { encoding: "utf8" });
    assert.equal(untar.status, 0, untar.stdout + untar.stderr);
  }
  writeFileSync(join(outRoot, "_shared/placements.json"), JSON.stringify({ v: 1, files: {}, placements: {} }));
  return outRoot;
}

async function checkPackageLockOverride(
  repo: string,
  root: string,
  digest: (path: string) => string,
  check: (name: string, value: boolean) => void,
): Promise<void> {
  const strippedEnv: NodeJS.ProcessEnv = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !key.toLowerCase().startsWith("npm_config_")),
  );
  const realNpm = resolveOnPath("npm", strippedEnv);
  assert.ok(realNpm, "npm must be on PATH");
  const seededSource = ensureSeededConnectorsFixture(repo, root, realNpm, strippedEnv);
  const makeIsolated = (dir: string) => {
    const home = join(dir, "home");
    const xdg = join(dir, "xdg");
    const appData = join(dir, "appdata");
    const cotalHome = join(dir, "cotal-home");
    const tmp = join(dir, "tmp");
    const npmPrefix = join(dir, "npm-global");
    const cache = join(dir, "npm-cache");
    for (const d of [home, xdg, appData, cotalHome, tmp, npmPrefix, cache]) mkdirSync(d, { recursive: true, mode: 0o700 });
    const userNpmrc = join(dir, "user.npmrc");
    const globalNpmrc = join(dir, "global.npmrc");
    writeFileSync(userNpmrc, "");
    writeFileSync(globalNpmrc, "");
    const env: NodeJS.ProcessEnv = {
      ...strippedEnv,
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, APPDATA: appData, LOCALAPPDATA: appData,
      COTAL_HOME: cotalHome,
      TMPDIR: tmp, TMP: tmp, TEMP: tmp, DO_NOT_TRACK: "1",
      npm_config_prefix: npmPrefix, npm_config_cache: cache,
      npm_config_userconfig: userNpmrc, npm_config_globalconfig: globalNpmrc,
      npm_config_update_notifier: "false",
    };
    const pkg = join(
      npmPrefix,
      ...(process.platform === "win32" ? ["node_modules", "cotal-ai"] : ["lib", "node_modules", "cotal-ai"]),
    );
    mkdirSync(pkg, { recursive: true });
    cpSync(join(repo, "bin/package.json"), join(pkg, "package.json"));
    cpSync(join(repo, "bin/dist"), join(pkg, "dist"), { recursive: true });
    cpSync(seededSource, join(pkg, "seeded-connectors"), { recursive: true });
    if (process.platform !== "win32") {
      mkdirSync(join(npmPrefix, "bin"), { recursive: true });
      symlinkSync("../lib/node_modules/cotal-ai/dist/cotal.js", join(npmPrefix, "bin/cotal"));
    }
    const nm = join(pkg, "node_modules");
    mkdirSync(join(nm, "@cotal-ai"), { recursive: true });
    for (const top of readdirSync(join(repo, "bin/node_modules"))) {
      if (top === "@cotal-ai") continue;
      symlinkSync(realpathSync(join(repo, "bin/node_modules", top)), join(nm, top), "junction");
    }
    for (const sub of readdirSync(join(repo, "bin/node_modules/@cotal-ai"))) {
      if (sub === "cli") {
        const cliDst = join(nm, "@cotal-ai/cli");
        mkdirSync(cliDst, { recursive: true });
        cpSync(join(repo, "implementations/cli/package.json"), join(cliDst, "package.json"));
        cpSync(join(repo, "implementations/cli/dist"), join(cliDst, "dist"), { recursive: true });
        if (existsSync(join(repo, "implementations/cli/cotal-skills"))) {
          cpSync(join(repo, "implementations/cli/cotal-skills"), join(cliDst, "cotal-skills"), { recursive: true });
        }
        symlinkSync(join(repo, "implementations/cli/node_modules"), join(cliDst, "node_modules"), "junction");
      } else {
        symlinkSync(realpathSync(join(repo, "bin/node_modules/@cotal-ai", sub)), join(nm, "@cotal-ai", sub), "junction");
      }
    }
    const entry = join(pkg, "dist/cotal.js");
    return { dir, home, xdg, userNpmrc, env, entry };
  };

  const version = JSON.parse(readFileSync(join(repo, "bin/package.json"), "utf8")).version as string;
  const queryExtRoot = async (entryPath: string, dir: string, env: NodeJS.ProcessEnv): Promise<string> => {
    const out = await execFileAsync(process.execPath, [entryPath, "ext", "root"], {
      cwd: dir, env, timeout: 60_000, maxBuffer: 16 * 1024 * 1024,
    });
    return out.stdout.trim();
  };

  const fixtureTarballs = buildOfflineFixtureTarballs(repo, root, realNpm, strippedEnv);
  const unexpectedRequests: string[] = [];
  let registryUrl = "";
  const server = createServer((req, res) => {
    const rawPath = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (rawPath === "/cotal-ai") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        name: "cotal-ai", "dist-tags": { latest: version }, versions: { [version]: { name: "cotal-ai", version } },
      }));
      return;
    }
    if (rawPath === "/cotal-ai/latest") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name: "cotal-ai", version }));
      return;
    }
    if (rawPath.startsWith("/__tar/") && rawPath.endsWith(".tgz")) {
      const pkgName = decodeURIComponent(rawPath.slice("/__tar/".length, -".tgz".length));
      const fix = fixtureTarballs.get(pkgName);
      if (fix) {
        res.writeHead(200, { "content-type": "application/octet-stream" }).end(fix.bytes);
        return;
      }
    }
    const decodedPkg = decodeURIComponent(rawPath.slice(1));
    const fix = fixtureTarballs.get(decodedPkg);
    if (fix) {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
        name: decodedPkg,
        "dist-tags": { latest: fix.version },
        versions: {
          [fix.version]: {
            name: decodedPkg,
            version: fix.version,
            dist: {
              tarball: `${registryUrl}/__tar/${encodeURIComponent(decodedPkg)}.tgz`,
              shasum: fix.shasum,
              integrity: fix.integrity,
            },
          },
        },
      }));
      return;
    }
    unexpectedRequests.push(req.url ?? "/");
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((resolveListen, reject) => server.once("error", reject).listen(0, "127.0.0.1", resolveListen));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    registryUrl = `http://127.0.0.1:${address.port}`;

    const { dir, userNpmrc, env, entry } = makeIsolated(join(root, "lock-override-installed"));
    env.npm_config_registry = registryUrl;
    const extPrefix = await queryExtRoot(entry, dir, env);
    const lockPath = join(extPrefix, "package-lock.json");
    const run = async (args: string[], opts?: { cwd?: string; env?: NodeJS.ProcessEnv }): Promise<{ code: number; stdout: string; stderr: string }> => {
      try {
        const out = await execFileAsync(process.execPath, [entry, ...args], {
          cwd: opts?.cwd ?? dir, env: { ...env, ...opts?.env }, timeout: 180_000, maxBuffer: 16 * 1024 * 1024,
        });
        return { code: 0, stdout: out.stdout, stderr: out.stderr };
      } catch (err) {
        const e = err as { code?: number; stdout?: string; stderr?: string };
        return { code: typeof e.code === "number" ? e.code : 1, stdout: e.stdout ?? "", stderr: e.stderr ?? "" };
      }
    };
    const seededPkgs = Object.values(SEEDED_EXTENSIONS).map(({ pkg }) => pkg);
    const lockCoversBuiltIns = (): boolean => {
      if (!existsSync(lockPath)) return false;
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as { packages?: Record<string, { version?: string }> };
      return seededPkgs.every(name => lock.packages?.[`node_modules/${name}`]?.version === version)
        && Object.hasOwn(BUILT_IN_PACKAGES, "@cotal-ai/web")
        && !lock.packages?.["node_modules/@cotal-ai/web"]
        && !existsSync(join(extPrefix, "node_modules/@cotal-ai/web"));
    };

    const checkWithDiag = (name: string, value: boolean, diag: unknown): void => {
      if (!value) console.error(`DIAG [${name}]:`, diag);
      check(name, value);
    };

    // User .npmrc package-lock=false: seed, damaged built-in repair, and repeat updates keep package-lock.json current and .npmrc byte-identical.
    writeFileSync(userNpmrc, "package-lock=false\n");
    const npmrcBefore = readFileSync(userNpmrc);
    const seeded = await run(["ext", "seed"]);
    assert.equal(seeded.code, 0, seeded.stdout + seeded.stderr);
    const claudeEntry = join(extPrefix, "node_modules/@cotal-ai/connector-claude-code/dist/index.js");
    writeFileSync(claudeEntry, `${readFileSync(claudeEntry, "utf8")}\n`);
    const repaired = await run(["update"]);
    const verified = await run(["update"]);
    const selfCurrent = await run(["update", "--self"]);
    checkWithDiag("user .npmrc package-lock=false: update keeps built-ins current, writes package-lock.json, and leaves .npmrc byte-identical",
      repaired.code === 0 && /refreshed claude\b/.test(repaired.stdout + repaired.stderr)
      && verified.code === 0 && !/reinstalling every built-in|Reconciling built-in/.test(verified.stdout + verified.stderr)
      && selfCurrent.code === 0 && selfCurrent.stdout.includes("installed package closure is current")
      && lockCoversBuiltIns() && readFileSync(userNpmrc).equals(npmrcBefore),
      { repaired, verified, selfCurrent, hasLock: existsSync(lockPath) });

    // Environment npm_config_package_lock=false and managed <extensions>/.npmrc package-lock=false both write package-lock.json and converge.
    writeFileSync(userNpmrc, "");
    rmSync(lockPath);
    const envRepair = await run(["update"], { env: { npm_config_package_lock: "false" } });
    const envVerify = await run(["update"], { env: { npm_config_package_lock: "false" } });
    checkWithDiag("env npm_config_package_lock=false: update writes package-lock.json and next update verifies built-ins",
      envRepair.code === 0 && lockCoversBuiltIns()
      && envVerify.code === 0 && !/reinstalling every built-in|Reconciling built-in/.test(envVerify.stdout + envVerify.stderr),
      { envRepair, envVerify });

    const prefixNpmrc = join(extPrefix, ".npmrc");
    writeFileSync(prefixNpmrc, "package-lock=false\n");
    const prefixNpmrcBefore = readFileSync(prefixNpmrc);
    rmSync(lockPath);
    const pfxRepair = await run(["update"]);
    const pfxVerify = await run(["update"]);
    checkWithDiag("extensions/.npmrc package-lock=false: update writes package-lock.json, next update verifies built-ins, and prefix .npmrc is untouched",
      pfxRepair.code === 0 && lockCoversBuiltIns()
      && pfxVerify.code === 0 && !/reinstalling every built-in|Reconciling built-in/.test(pfxVerify.stdout + pfxVerify.stderr)
      && readFileSync(prefixNpmrc).equals(prefixNpmrcBefore),
      { pfxRepair, pfxVerify });
    rmSync(prefixNpmrc);

    // Stale prefix without package-lock.json: first update reinstalls built-ins once and writes package-lock.json, second update changes nothing.
    writeFileSync(userNpmrc, "package-lock=false\n");
    rmSync(lockPath);
    const staleFirst = await run(["update"]);
    const lockDigestAfterFirst = existsSync(lockPath) ? digest(lockPath) : "";
    const staleSecond = await run(["update"]);
    checkWithDiag("stale prefix without package-lock.json repairs built-ins once and next update changes nothing",
      staleFirst.code === 0 && /reinstalling every built-in: the prefix lock is unreadable/.test(staleFirst.stdout + staleFirst.stderr)
      && lockCoversBuiltIns()
      && staleSecond.code === 0 && !/reinstalling every built-in|Reconciling built-in/.test(staleSecond.stdout + staleSecond.stderr)
      && digest(lockPath) === lockDigestAfterFirst,
      { staleFirst, staleSecond });

    assert.deepEqual(unexpectedRequests, []);
  } finally {
    await new Promise<void>((resolveClose, reject) => server.close(err => err ? reject(err) : resolveClose()));
  }
}

function recordNpmSpawns(dir: string): { record: string; env: NodeJS.ProcessEnv } {
  const record = join(dir, "npm-spawn.jsonl");
  const preload = join(dir, "record-npm-spawn.cjs");
  writeFileSync(preload, `const cp = require("node:child_process");
const { appendFileSync } = require("node:fs");
const { syncBuiltinESMExports } = require("node:module");
const spawn = cp.spawn;
cp.spawn = (file, args, options) => {
  const command = [file, ...(Array.isArray(args) ? args : [])].join(" ");
  if (/npm/i.test(command) && /\\binstall\\b/.test(command) && command.includes("example-extension")) {
    appendFileSync(${JSON.stringify(record)}, JSON.stringify({ windowsHide: options?.windowsHide }) + "\\n");
  }
  return spawn(file, args, options);
};
syncBuiltinESMExports();
`);
  return { record, env: { NODE_OPTIONS: `--require="${preload}"` } };
}

function checkMissingLocalTarball(
  dir: string,
  prefix: string,
  cli: (args: string[], extra?: NodeJS.ProcessEnv) => { status: number | null; stderr: string },
): void {
  const source = join(dir, "bad-dependency");
  commandFixture(source, "cotal-bad-dependency-demo", "demo-bad-dependency", {
    entry: "greeting.mjs", packageFields: { dependencies: { "missing-library": "file:./missing-library.tgz" } },
  });
  const files = ["package.json", "package-lock.json", "extensions.json"].map(name => join(prefix, name));
  const before = files.map(file => readFileSync(file));
  const refused = cli(["ext", "add", "./bad-dependency"], { npm_config_offline: "true" });
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /cotal-bad-dependency-demo: it could not open the tarball for missing-library/);
  assert.match(refused.stderr, /`npm pack --dry-run \.\/bad-dependency`/);
  assert.match(refused.stderr, /absolute path of an existing archive/);
  assert.match(refused.stderr, /`(?:pnpm )?cotal ext add \.\/bad-dependency`/);
  assert.match(refused.stderr, /npm can install from a registry/);
  assert.doesNotMatch(refused.stderr, /\.extensions\.stage-/);
  assert.deepEqual(files.map(file => readFileSync(file)), before);
}

async function main(): Promise<void> {
  const repo = resolve(import.meta.dirname, "../../..");
  const binary = join(repo, "bin", "dist", "cotal.js");
  const source = join(repo, "extensions", "connector-claude-code");
  const keptName = "@cotal-ai/connector-claude-code";
  const digest = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const sourceEntry = join(source, "dist", "index.js");
  const sourceDigest = digest(sourceEntry);
  const hostCore = realpathSync(join(repo, "packages", "core"));
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-ext-copies-")));
  let passed = 0, failed = 0;
  const check = (name: string, value: boolean): void => {
    if (value) passed++; else failed++;
    console.log(`  ${value ? "✓" : "✗"} ${name}`);
  };
  // A private home, config prefix and npm configuration under `dir`, and the built CLI run inside it.
  const sandbox = (dir: string) => {
    const home = join(dir, "home");
    const xdg = join(dir, "xdg");
    mkdirSync(join(dir, ".cotal"), { recursive: true });
    mkdirSync(home, { mode: 0o700 });
    mkdirSync(xdg, { mode: 0o700 });
    for (const file of ["user.npmrc", "global.npmrc"]) writeFileSync(join(dir, file), "");
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
      HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, COTAL_HOME: join(home, ".cotal"),
      TMPDIR: dir, TMP: dir, TEMP: dir, DO_NOT_TRACK: "1", COTAL_SKIP_CONNECTOR_SEED: "1",
      npm_config_cache: join(dir, "npm-cache"), npm_config_userconfig: join(dir, "user.npmrc"),
      npm_config_globalconfig: join(dir, "global.npmrc"), npm_config_update_notifier: "false",
    };
    const child = (args: string[], extra?: NodeJS.ProcessEnv, node = process.execPath) =>
      spawnSync(node, args, { cwd: dir, env: { ...env, ...extra }, encoding: "utf8", timeout: 180_000 });
    const offline = { npm_config_cache: join(dir, "empty-npm-cache"), npm_config_offline: "true" };
    return { prefix: join(xdg, "cotal", "extensions"), env, child, offline, cli: (args: string[], extra?: NodeJS.ProcessEnv) => child([binary, ...args], extra) };
  };
  try {
    if (process.platform === "linux" || process.platform === "darwin") {
      const dir = join(root, "installed-root");
      const { child, env } = sandbox(dir);
      const pkg = join(dir, "prefix/lib/node_modules/cotal-ai");
      mkdirSync(pkg, { recursive: true });
      cpSync(join(repo, "bin/package.json"), join(pkg, "package.json"));
      cpSync(join(repo, "bin/dist"), join(pkg, "dist"), { recursive: true });
      symlinkSync(join(repo, "bin/node_modules"), join(pkg, "node_modules"));
      const entry = join(pkg, "dist/cotal.js");
      const version = JSON.parse(readFileSync(join(pkg, "package.json"), "utf8")).version as string;
      const expected = join(env.XDG_CONFIG_HOME!, "cotal/installs", createHash("sha256").update(entry).digest("hex"), "sets", version, "cotal/extensions");
      const before = child([entry, "ext", "root"]);
      const listed = child([entry, "ext", "--json"]);
      check("installed root is the retained prefix before initial seeding", before.status === 0 && before.stdout.trim() === expected && listed.status === 0 && JSON.parse(listed.stdout).result.root === expected);
      check("reading the fresh installed root creates no prefix", !existsSync(expected));
      const added = child([entry, "ext", "add", join(repo, "extensions", "tmux")]);
      assert.equal(added.status, 0, added.stdout + added.stderr);
      const installedBefore = child([entry, "ext", "list", "--json"]);
      assert.equal(installedBefore.status, 0, installedBefore.stdout + installedBefore.stderr);
      assert.ok(JSON.parse(installedBefore.stdout).result.items.some((item: { pkg: string }) => item.pkg === "@cotal-ai/tmux"));
      const helpBefore = child([entry, "acp", "--help"]);
      assert.equal(helpBefore.status, 0, helpBefore.stdout + helpBefore.stderr);
      const seeded = child([entry, "ext", "seed"]);
      assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
      const after = child([entry, "ext", "root"]);
      check("initial seeding keeps the advertised installed root", after.status === 0 && after.stdout === before.stdout && existsSync(expected));
      check("initial seeding keeps the tmux runtime's installed entry", existsSync(join(expected, "node_modules", "@cotal-ai", "tmux", "dist", "index.js")));
      const helpAfter = child([entry, "acp", "--help"]);
      check("initial seeding keeps the built-in ACP command", helpAfter.status === 0 && helpAfter.stdout === helpBefore.stdout);
      const listAfter = child([entry, "ext", "list", "--json"]);
      const items = listAfter.status === 0 ? JSON.parse(listAfter.stdout).result.items as { pkg: string; seeded: boolean }[] : [];
      check("initial seeding keeps tmux alongside the six seeded connectors, with web outside the extension prefix",
        items.some(item => item.pkg === "@cotal-ai/tmux" && !item.seeded) && items.filter(item => item.seeded).length === 6
        && !items.some(item => item.pkg === "@cotal-ai/web"));
    }
    {
      const dir = join(root, "remove");
      const { prefix, cli, offline } = sandbox(dir);
      const invalidAdd = cli(["ext", "add", source, "unexpected-extra-argument"]);
      check("remove: surplus add operand refuses with usage", invalidAdd.status === 1 && invalidAdd.stderr.includes("ext add <npm-package>"));
      check("remove: invalid add leaves the prefix absent", !existsSync(prefix));
      const added = cli(["ext", "add", source]);
      assert.equal(added.status, 0, `stock connector install failed: ${added.stderr.slice(-800)}`);
      const kept = join(prefix, "node_modules", keptName);
      check("remove: built-in starts as a copy", !lstatSync(kept).isSymbolicLink() && realpathSync(kept) !== realpathSync(source));
      const manifestBefore = readFileSync(join(prefix, "extensions.json"), "utf8");
      const invalidRemove = cli(["ext", "remove", keptName, "unexpected-extra-argument"]);
      check("remove: surplus remove operand refuses with usage", invalidRemove.status === 1 && invalidRemove.stderr.includes("ext remove <name>"));
      check("remove: invalid remove keeps the manifest and installed package", readFileSync(join(prefix, "extensions.json"), "utf8") === manifestBefore && existsSync(join(kept, "dist", "index.js")));
      const before = digest(join(kept, "dist", "index.js"));
      check("remove: installed bytes match built source", before === sourceDigest);
      const siblingName = "@_cotal-test/_copy-remove";
      const sibling = join(dir, "sibling");
      legacyFixture(sibling, siblingName, "index.js", `import { registry } from "@cotal-ai/core";
registry.register({ kind: "command", name: "copy-sibling", summary: "Fixture command", run() {} });
`);
      const installed = cli(["ext", "add", sibling]);
      assert.equal(installed.status, 0, installed.stderr.slice(-800));
      const installedPeer = join(prefix, "node_modules", siblingName, "node_modules", "@cotal-ai", "core");
      check("remove: legacy sibling's installed core peer matches the running CLI", existsSync(installedPeer) && realpathSync(installedPeer) === hostCore);
      check("remove: legacy sibling's source is not rebound", !lstatSync(join(sibling, "node_modules", "@cotal-ai", "core"), { throwIfNoEntry: false }));
      check("remove: adding a sibling preserves the built-in copy", !lstatSync(kept).isSymbolicLink());
      const removed = cli(["ext", "remove", siblingName], offline);
      if (removed.status !== 0) console.error(removed.stderr.trim());
      check("remove: a package with leading underscores in its scope and name is removed offline with an empty npm cache", removed.status === 0);
      const dotted = "@.cotal-test/copy-remove";
      const meta = join(sibling, "package.json");
      writeFileSync(meta, JSON.stringify({ ...JSON.parse(readFileSync(meta, "utf8")), name: dotted }));
      assert.equal(cli(["ext", "add", sibling]).status, 0);
      const listed = JSON.parse(cli(["ext", "list", "--json"]).stdout).result.items as { pkg: string }[];
      const item = listed.find(row => row.pkg === dotted);
      assert.ok(item, "the dotted scope is listed under its installed name");
      assert.equal(cli(["ext", "remove", item.pkg], offline).status, 0);
      assert.ok(!existsSync(join(prefix, "node_modules", dotted)));
      check("remove: unrelated built-in remains a copy", !lstatSync(kept).isSymbolicLink() && realpathSync(kept) !== realpathSync(source));
      check("remove: unrelated built-in bytes are unchanged", digest(join(kept, "dist", "index.js")) === before);
      check("remove: operated package is absent", !existsSync(join(prefix, "node_modules", siblingName)));
      const manifest = JSON.parse(readFileSync(join(prefix, "extensions.json"), "utf8")) as { extensions: { pkg: string }[] };
      check("remove: manifest keeps only the built-in", manifest.extensions.length === 1 && manifest.extensions[0]?.pkg === keptName);
      check("remove: source package remains unchanged", digest(sourceEntry) === sourceDigest);
      check("remove: no core peer was linked into the retained connector", !existsSync(join(kept, "node_modules", "@cotal-ai", "core")));
    }
    // A fresh seed child installs in place. The renamed Claude bundle already owns the same
    // providers, so the real seed refuses after npm installs the candidate and must remove it.
    for (const legacy of [false, true]) {
      const dir = join(root, legacy ? "seed-refusal-legacy" : "seed-refusal");
      const { prefix, cli, offline } = sandbox(dir);
      const alternateName = "cotal-ext-copy-claude";
      const alternate = join(dir, alternateName);
      if (legacy) {
        legacyFixture(alternate, alternateName, "index.js", `import { registry } from "@cotal-ai/core";
registry.register({ kind: "connector", name: "claude", requires: ["claude"], buildLaunch() { throw new Error("fixture must not launch"); } });
`);
      } else {
        mkdirSync(alternate);
        const declaration = JSON.parse(readFileSync(join(source, "package.json"), "utf8")).cotal;
        writeFileSync(join(alternate, "package.json"), JSON.stringify({ name: alternateName, version: "1.0.0", type: "module", main: "index.js", cotal: declaration }));
        cpSync(sourceEntry, join(alternate, "index.js"));
      }
      const alternateDigest = legacy ? digest(join(alternate, "index.js")) : sourceDigest;
      const added = cli(["ext", "add", alternate]);
      assert.equal(added.status, 0, added.stderr);
      const manifestPath = join(prefix, "extensions.json");
      const manifestBefore = readFileSync(manifestPath, "utf8");
      const refused = cli(["ext", "seed", "--force"], { ...offline, COTAL_ALLOW_CHECKOUT_SEED: "1" });
      const collision = refused.status === 1 && refused.stderr.includes('failed to seed connector "claude"')
        && refused.stderr.includes(`already provided by installed extension ${alternateName}@1.0.0`);
      if (!collision) console.error(refused.stdout + refused.stderr);
      check("seed: the offline seed child refuses on the installed provider collision", collision);
      const modules = join(prefix, "node_modules");
      check("seed: the refused candidate is removed from disk", !existsSync(join(modules, keptName)));
      type Dependencies = Record<string, string>;
      const pkg = JSON.parse(readFileSync(join(prefix, "package.json"), "utf8")) as { dependencies: Dependencies };
      const lock = JSON.parse(readFileSync(join(prefix, "package-lock.json"), "utf8")) as { packages: Record<string, { dependencies?: Dependencies }> };
      check("seed: npm metadata records only the survivor as a direct dependency",
        Object.keys(pkg.dependencies).join(",") === alternateName && Object.keys(lock.packages[""]?.dependencies ?? {}).join(",") === alternateName
        && !Object.hasOwn(lock.packages, `node_modules/${keptName}`));
      check("seed: the extension manifest is unchanged", readFileSync(manifestPath, "utf8") === manifestBefore);
      const kept = join(modules, alternateName);
      check("seed: the installed connector stays a copy with unchanged bytes",
        !lstatSync(kept).isSymbolicLink() && digest(join(kept, "index.js")) === alternateDigest);
      const peer = join(kept, "node_modules", "@cotal-ai", "core");
      if (legacy) {
        check("seed: surviving legacy core peer matches the running CLI", existsSync(peer) && realpathSync(peer) === hostCore);
        check("seed: the legacy source remains unchanged and has no injected peer", digest(join(alternate, "index.js")) === alternateDigest
          && !lstatSync(join(alternate, "node_modules", "@cotal-ai", "core"), { throwIfNoEntry: false }));
      } else {
        check("seed: no core peer was linked into the surviving declared connector", !lstatSync(peer, { throwIfNoEntry: false }));
      }
    }
    for (const [form, exports] of [
      ["nested", { ".": { import: "./greet.mjs" } }],
      ["shorthand", { import: "./greet.mjs" }],
      ["node-conditional", { ".": { node: { import: "./greet.mjs" }, default: "./fallback.mjs" } }],
    ] as const) {
      const dir = join(root, `exports-entry-${form}`);
      const { prefix, cli, env: sandboxEnv } = sandbox(dir);
      const source = join(dir, "example-extension");
      const name = "cotal-example-greet";
      commandFixture(source, name, "greet-example", {
        entry: "greet.mjs", packageFields: { exports }, run: 'console.log("Hello from the extension");',
      });
      const meta = JSON.parse(readFileSync(join(source, "package.json"), "utf8"));
      delete meta.main;
      writeFileSync(join(source, "package.json"), JSON.stringify(meta));
      if (form === "node-conditional") {
        writeFileSync(join(source, "fallback.mjs"), 'throw new Error("unexpected default export branch");\n');
      }
      const { record, env } = recordNpmSpawns(dir);
      const added = cli(["ext", "add", "./example-extension"], env);
      assert.equal(added.status, 0, `${form} exports-only ext add failed: ${added.stderr.slice(-800)}`);
      if (form === "node-conditional") {
        check("ext add reports the declared provider without reporting a fallback provider",
          added.stdout.includes("command:greet-example") && !added.stdout.includes("command:greet-fallback"));
      }
      check(`ext add passes windowsHide to the actual npm install for the ${form} root export`, existsSync(record) && readFileSync(record, "utf8").trim().split("\n").every(line => JSON.parse(line).windowsHide === true));
      const greeted = cli(["greet-example"]);
      check(`a fresh CLI loads the installed command through its ${form} root export`, greeted.status === 0 && greeted.stdout.trim() === "Hello from the extension");

      if (form !== "nested") continue;
      checkMissingLocalTarball(dir, prefix, cli);
      const manifestPath = join(prefix, "extensions.json");
      const before = readFileSync(manifestPath, "utf8");
      const noNpm = join(dir, "empty-path");
      mkdirSync(noNpm);
      // A Node that ships npm beside it supplies that npm when PATH has none. The refusal is for a
      // computer with no npm at all, so this run uses the same Node binary from a tree without one.
      const bareNode = join(dir, "bare-node", "bin", process.platform === "win32" ? "node.exe" : "node");
      mkdirSync(join(dir, "bare-node", "bin"), { recursive: true });
      copyFileSync(process.execPath, bareNode);
      const unavailable = spawnSync(bareNode, [binary, "ext", "add", "./example-extension"],
        { cwd: dir, env: { ...sandboxEnv, PATH: noNpm }, encoding: "utf8", timeout: 180_000 });
      assert.equal(unavailable.status, 2, unavailable.stderr);
      assert.match(unavailable.stderr, /DEPENDENCY_UNAVAILABLE/);
      assert.match(unavailable.stderr, /npm --version/);
      assert.equal(readFileSync(manifestPath, "utf8"), before);
      assert.equal(cli(["greet-example"]).stdout.trim(), "Hello from the extension");
      writeFileSync(join(source, "README.md"), "# Greeting extension\n");
      writeFileSync(join(source, "package.json"), JSON.stringify({ ...meta, version: "2.0.0", exports: "./greet.mjs", files: ["README.md"] }));
      const omitted = cli(["ext", "add", "./example-extension"]);
      check("ext add explains when npm omits the local entry", omitted.status === 1 &&
        omitted.stderr.includes(`the installed npm package ${name} is missing its entry \`./greet.mjs\``) &&
        omitted.stderr.includes("`npm pack --dry-run ./example-extension`") &&
        omitted.stderr.includes("include the entry in `files` or generate it") &&
        ["cotal", "pnpm cotal"].some((cmd) => omitted.stderr.includes(`\`${cmd} ext add ./example-extension\``)) &&
        !omitted.stderr.includes(".extensions.stage-") && existsSync(join(source, "greet.mjs")));
      check("a package missing its entry leaves the previous manifest intact", readFileSync(manifestPath, "utf8") === before);

      writeFileSync(join(source, "package.json"), JSON.stringify({ ...meta, version: "2.0.0", main: "./greet.mjs", exports: { ".": "./missing.mjs" } }));
      const refused = cli(["ext", "add", "./example-extension"]);
      check("ext add refuses a missing root export even when main exists", refused.status === 1 && refused.stderr.includes("missing.mjs"));
      check("the refusal leaves the previous installation intact", readFileSync(manifestPath, "utf8") === before && cli(["greet-example"]).stdout.trim() === "Hello from the extension");
    }
    {
      const dir = join(root, "legacy-exports-entry");
      const { cli } = sandbox(dir);
      const source = join(dir, "example-extension");
      legacyFixture(source, "cotal-legacy-example-greet", "greet.mjs", `import { registry } from "@cotal-ai/core";
registry.register({ kind: "command", name: "greet-example", summary: "Print a greeting", run() { console.log("Hello from the extension"); } });
`, { main: undefined, exports: { ".": { node: { import: "./greet.mjs" }, default: "./fallback.mjs" } } });
      writeFileSync(join(source, "fallback.mjs"), `import { registry } from "@cotal-ai/core";
registry.register({ kind: "command", name: "greet-fallback", summary: "Fallback provider", run() {} });
`);
      const added = cli(["ext", "add", "./example-extension"]);
      check("legacy add records Node import providers instead of default providers", added.status === 0
        && added.stdout.includes("command:greet-example") && !added.stdout.includes("command:greet-fallback"));
      const greeted = cli(["greet-example"]);
      check("a fresh CLI loads the legacy command through its Node root export", greeted.status === 0 && greeted.stdout.trim() === "Hello from the extension");
    }
    // Two extensions that depend on one package with a bin. The second add's stage carries the bin
    // link the prefix already holds, so its promotion copies a link onto an existing one (#5669).
    {
      const dir = join(root, "shared-bin");
      const { prefix, cli } = sandbox(dir);
      const lib = join(dir, "shared-bin-lib");
      mkdirSync(join(lib, "bin"), { recursive: true });
      writeFileSync(join(lib, "package.json"), JSON.stringify({ name: "shared-bin-lib", version: "1.0.0", bin: { "shared-bin": "bin/shared-bin.js" } }));
      writeFileSync(join(lib, "bin", "shared-bin.js"), "#!/usr/bin/env node\n");
      const extension = (name: string): string => {
        const pkg = join(dir, name);
        commandFixture(pkg, name, name, { packageFields: { dependencies: { "shared-bin-lib": `file:${lib}` } } });
        return pkg;
      };
      const link = join(prefix, "node_modules", ".bin", "shared-bin");
      const symlinked = (): boolean => process.platform === "win32" || lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() === true;
      const first = cli(["ext", "add", extension("cotal-ext-bin-first")]);
      check("shared bin: the first add leaves the bin link in the prefix", first.status === 0 && symlinked());
      const second = cli(["ext", "add", extension("cotal-ext-bin-second")]);
      if (second.status !== 0) console.log(second.stderr.slice(-800));
      check("shared bin: an add whose stage carries a link the prefix holds commits", second.status === 0);
      const manifest = JSON.parse(readFileSync(join(prefix, "extensions.json"), "utf8")) as { extensions: { pkg: string }[] };
      check("shared bin: both extensions are recorded and installed",
        manifest.extensions.map((e) => e.pkg).sort().join(",") === "cotal-ext-bin-first,cotal-ext-bin-second" &&
          existsSync(join(prefix, "node_modules", "cotal-ext-bin-first")) && existsSync(join(prefix, "node_modules", "cotal-ext-bin-second")));
      check("shared bin: the bin link still reaches the shared package", symlinked() && existsSync(link));
    }
    // Add reads the declaration without evaluating an entry that would mutate the install.
    for (const damage of [false, true]) {
      const dir = join(root, damage ? "metadata-changed" : "metadata-control");
      const { prefix, cli } = sandbox(dir);
      const name = damage ? "cotal-ext-metadata-changed" : "cotal-ext-metadata-control";
      const source = join(dir, name);
      const marker = join(dir, "evaluated");
      commandFixture(source, name, name, {
        prelude: `import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(marker)}, "evaluated");
${damage ? 'writeFileSync(new URL("./package.json", import.meta.url), "{corrupt");' : ''}
throw new Error("fixture import failed");`,
      });
      const added = cli(["ext", "add", source]);
      if (added.status !== 0) console.log(added.stderr.slice(-800));
      check(`${name}: metadata-only add succeeds`, added.status === 0 && !existsSync(marker));
      const installed = join(prefix, "node_modules", name);
      check(`${name}: npm installed a valid declaration without linking host peers`,
        JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).cotal.contract === 1
        && ["core", "workspace"].every(peer => !lstatSync(join(installed, "node_modules", "@cotal-ai", peer), { throwIfNoEntry: false })));
      const invoked = cli([name]);
      check(`${name}: first use evaluates the entry and reports its failure`, invoked.status !== 0 && existsSync(marker) && invoked.stderr.includes("fixture import failed"));
    }
    // Legacy add imports the entry, but must report against the pre-import metadata snapshot.
    for (const damage of [false, true]) {
      const dir = join(root, damage ? "legacy-metadata-changed" : "legacy-metadata-control");
      const { prefix, cli } = sandbox(dir);
      const name = damage ? "cotal-ext-legacy-metadata-changed" : "cotal-ext-legacy-metadata-control";
      const source = join(dir, name);
      legacyFixture(source, name, "index.js", `import { writeFileSync } from "node:fs";
import { registry } from "@cotal-ai/core";
void registry;
${damage ? 'writeFileSync(new URL("./package.json", import.meta.url), "{corrupt");' : ''}
await import("./missing-export.mjs");
`, { peerDependencies: { "@cotal-ai/core": "*", "@cotal-ai/workspace": ">=99.0.0" } });
      writeFileSync(join(source, "missing-export.mjs"), 'import { notAnExportOfWorkspace } from "@cotal-ai/workspace";\nvoid notAnExportOfWorkspace;\n');
      const added = cli(["ext", "add", source]);
      check(`${name}: missing-export add refuses`, added.status === 1 && added.stderr.includes("notAnExportOfWorkspace"));
      check(`${name}: diagnosis keeps the validated peer floor`, added.stderr.includes("The installed @cotal-ai/workspace is BEHIND") && added.stderr.includes(">=99.0.0") && !added.stderr.includes("is corrupt or unreadable"));
      check(`${name}: failed add leaves no installed candidate`, !existsSync(join(prefix, "node_modules", name)));
    }
    // Main permits a legacy package to generate its entry at npm install time. The same
    // extension prefix must not run lifecycle scripts for packages with a declaration.
    {
      const dir = join(root, "install-lifecycle");
      const { prefix, cli, offline } = sandbox(dir);
      const declaredName = "cotal-declared-lifecycle";
      const legacyName = "cotal-legacy-lifecycle";
      const declared = join(dir, declaredName);
      const legacy = join(dir, legacyName);
      const lifecycleMarker = join(dir, "declared-install-ran");
      const generatedEntry = "generated.mjs";
      commandFixture(declared, declaredName, declaredName, {
        packageFields: { scripts: { install: "node install.cjs" } },
      });
      writeFileSync(join(declared, "install.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(lifecycleMarker)}, "ran");\n`);
      mkdirSync(legacy);
      writeFileSync(join(legacy, "package.json"), JSON.stringify({
        name: legacyName, version: "1.0.0", type: "module", main: generatedEntry,
        peerDependencies: { "@cotal-ai/core": "*" },
        peerDependenciesMeta: { "@cotal-ai/core": { optional: true } },
        scripts: { install: "node install.cjs" },
      }));
      const generatedSource = `import { registry } from "@cotal-ai/core";
registry.register({ kind: "command", name: ${JSON.stringify(legacyName)}, summary: "Generated at install", run() { console.log("legacy generated entry ran"); } });
`;
      writeFileSync(join(legacy, "install.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(generatedEntry)}, ${JSON.stringify(generatedSource)});\n`);
      assert.ok(!existsSync(join(legacy, generatedEntry)), "the legacy source ships no entry");

      const declaredAdd = cli(["ext", "add", declared], offline);
      if (declaredAdd.status !== 0) console.error(declaredAdd.stdout + declaredAdd.stderr);
      check("declared sibling adds successfully without its lifecycle script", declaredAdd.status === 0
        && existsSync(join(prefix, "node_modules", declaredName, "index.js")) && !existsSync(lifecycleMarker));
      const legacyAdd = cli(["ext", "add", legacy], offline);
      if (legacyAdd.status !== 0) console.error(legacyAdd.stdout + legacyAdd.stderr);
      check("legacy install script generates the required entry in the managed copy", legacyAdd.status === 0
        && existsSync(join(prefix, "node_modules", legacyName, generatedEntry)) && !existsSync(join(legacy, generatedEntry)));
      const invoked = cli([legacyName]);
      check("a fresh CLI runs the legacy command from its generated entry", invoked.status === 0
        && invoked.stdout.trim() === "legacy generated entry ran");
      check("the declared sibling lifecycle never runs, including during the legacy add", !existsSync(lifecycleMarker));
    }
    await checkPackageLockOverride(repo, root, digest, check);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  assert.equal(passed + failed, process.platform === "linux" || process.platform === "darwin" ? 72 : 66, "all expected copy/rollback checks ran");
  console.log(`ext-install-copies smoke: ${passed} passed, ${failed} failed`);
  emitSentinel({ passed, failed });
  process.exit(failed ? 1 : 0);
}

void main();
