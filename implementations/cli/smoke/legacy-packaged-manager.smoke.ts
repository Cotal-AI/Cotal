import nodeAssert from "node:assert/strict";
import { countedAssert, emitSentinel, freePort, openTelemetryIntake } from "@cotal-ai/smoke-kit";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
const counted = countedAssert(nodeAssert);
const assert: typeof nodeAssert = counted.assert;
const cells = counted.cells;

const originalHome = process.env.HOME ?? homedir();
const originalXdg = process.env.XDG_CONFIG_HOME ?? join(originalHome, ".config");
const operatorStamp = join(originalXdg, "cotal", "seed", "stamp.json");
const stampBefore = existsSync(operatorStamp) ? readFileSync(operatorStamp) : undefined;
const ambient: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(ambient)) if (key.startsWith("COTAL_")) delete ambient[key];

const base = mkdtempSync(join(tmpdir(), "cotal-legacy-packaged-manager-"));
const home = join(base, "home");
const xdg = join(base, "xdg");
const tmp = join(base, "tmp");
const root = join(base, "workspace");
mkdirSync(home); mkdirSync(xdg); mkdirSync(tmp); mkdirSync(join(root, ".cotal"), { recursive: true });
process.env.HOME = home;
process.env.USERPROFILE = home;
process.env.XDG_CONFIG_HOME = xdg;
process.env.TMPDIR = tmp;
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

const repo = join(import.meta.dirname, "..", "..", "..");
const packs = join(base, "packs");
const current = join(base, "current");
const old = join(base, "old");
mkdirSync(packs); mkdirSync(current); mkdirSync(old);
const locate = (name: string): string => {
  const found = spawnSync("which", [name], { encoding: "utf8" }).stdout.trim();
  if (!found.startsWith("/")) throw new Error(`required fixture executable ${name} is not on PATH`);
  return found;
};
const npm = locate("npm");
const systemPnpm = locate("pnpm");
const natsServer = locate("nats-server");
// pnpm/action-setup installs a launcher that resolves its payload relative to $0. Reproduce that
// shape on every host so this fixture does not depend on the local pnpm installation method.
const pnpmRoot = join(base, "pnpm-launcher");
const pnpmBin = join(pnpmRoot, "bin");
const pnpmGlobal = join(pnpmRoot, "global");
mkdirSync(pnpmBin, { recursive: true });
mkdirSync(pnpmGlobal, { recursive: true });
const pnpmPayload = join(pnpmGlobal, "pnpm-real");
writeFileSync(pnpmPayload, `#!/bin/sh\nexec ${JSON.stringify(systemPnpm)} "$@"\n`);
chmodSync(pnpmPayload, 0o755);
const pnpm = join(pnpmBin, "pnpm");
writeFileSync(pnpm, '#!/bin/sh\nbasedir=$(dirname "$0")\nexec "$basedir/../global/pnpm-real" "$@"\n');
chmodSync(pnpm, 0o755);
const fixtureBin = join(base, "bin");
mkdirSync(fixtureBin);
for (const name of ["node", "npm", "nats-server", "sh", "tar", "gzip", "which"])
  symlinkSync(locate(name), join(fixtureBin, name));
const fixtureCotal = join(fixtureBin, "cotal");
writeFileSync(fixtureCotal, "#!/bin/sh\necho fixture cotal must not run >&2\nexit 97\n");
chmodSync(fixtureCotal, 0o755);
const cleanEnv = { ...ambient, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, TMPDIR: tmp, PATH: `${fixtureBin}:${dirname(pnpm)}:/usr/bin:/bin`, NO_COLOR: "1" };
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (predicate: () => boolean, timeout = 30_000) => { const end = Date.now() + timeout; while (!predicate() && Date.now() < end) await wait(50); return predicate(); };
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const run = (file: string, args: string[], cwd: string) => spawnSync(file, args, { cwd, env: cleanEnv, encoding: "utf8", timeout: 180_000 });
let broker: ChildProcess | undefined;
let legacy: ChildProcess | undefined;
try {
  assert.equal(Object.keys(cleanEnv).filter((key) => key.startsWith("COTAL_")).length, 0, "child env carries no COTAL_*");
  assert.equal(spawnSync("sh", ["-c", "command -v cotal"], { env: cleanEnv, encoding: "utf8" }).stdout.trim(), fixtureCotal, "the fixture PATH masks the operator cotal binary");
  assert.equal(spawnSync("sh", ["-c", "command -v pnpm"], { env: cleanEnv, encoding: "utf8" }).stdout.trim(), pnpm, "the fixture PATH preserves the original pnpm launcher path");
  const brokenPnpm = join(fixtureBin, "pnpm-canary");
  symlinkSync(pnpm, brokenPnpm);
  assert.notEqual(spawnSync(brokenPnpm, ["--version"], { env: cleanEnv, encoding: "utf8" }).status, 0, "CONTROL: the $0-relative pnpm launcher fails through a symlink");
  assert.equal(spawnSync(pnpm, ["--version"], { env: cleanEnv, encoding: "utf8" }).status, 0, "the $0-relative pnpm launcher works at its original path");
  assert.equal(run(npm, ["root"], current).stdout.trim(), join(realpathSync(current), "node_modules"), "current package install resolves into the isolated prefix before installation");
  assert.equal(run(npm, ["root"], old).stdout.trim(), join(realpathSync(old), "node_modules"), "old package install resolves into the isolated prefix before installation");
  // The packed set is DERIVED, never hand-listed. A hand-listed set silently omits the next
  // workspace package anyone adds to a dependency here, and the omission is invisible while the
  // missing package happens to be published at the current version: npm fetches the registry copy
  // and the install succeeds, so a cell named "installed current packaged closure" passes while one
  // member came from npm rather than from this build. That is how `@cotal-ai/runtime` sat outside
  // the set unnoticed, and it only surfaced on a release PR, where the version being packed is by
  // definition not yet published.
  const workspacePackages = new Map<string, string>();
  for (const dir of readdirSync(repo, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) =>
    ["bin"].includes(e.name) ? [e.name] : readdirSync(join(repo, e.name), { withFileTypes: true })
      .filter((c) => c.isDirectory()).map((c) => join(e.name, c.name)))) {
    try {
      const meta = JSON.parse(readFileSync(join(repo, dir, "package.json"), "utf8")) as { name?: string; private?: boolean };
      if (meta.name && !meta.private) workspacePackages.set(meta.name, dir);
    } catch { /* not a package */ }
  }
  // Start from the entry point and take the transitive closure of its workspace: deps.
  const needed = new Set<string>();
  const queue = ["cotal-ai"];
  while (queue.length) {
    const name = queue.shift()!;
    const dir = workspacePackages.get(name);
    if (dir === undefined || needed.has(name)) continue;
    needed.add(name);
    const meta = JSON.parse(readFileSync(join(repo, dir, "package.json"), "utf8")) as { dependencies?: Record<string, string> };
    for (const [dep, range] of Object.entries(meta.dependencies ?? {})) if (range.startsWith("workspace:")) queue.push(dep);
  }
  const linuxArches = ["x64", "arm64"] as const;
  type LinuxArch = (typeof linuxArches)[number];
  const hostArch: LinuxArch | undefined =
    process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64") ? process.arch : undefined;
  assert.ok(
    hostArch,
    `unsupported fixture host ${process.platform}/${process.arch}: neither linux-x64 nor linux-arm64`,
  );
  const nonHostArch: LinuxArch = hostArch === "x64" ? "arm64" : "x64";
  const elfMachine: Record<LinuxArch, number> = { x64: 62, arm64: 183 };
  const realHelper = (arch: LinuxArch) =>
    join(repo, "packages", "seat", "build", "Release", `linux-${arch}`, "peercred.node");
  const helperSnapshot = () => {
    const snapshot: Record<LinuxArch, { present: boolean; sha256: string | null }> = {
      x64: { present: false, sha256: null },
      arm64: { present: false, sha256: null },
    };
    for (const arch of linuxArches) {
      const path = realHelper(arch);
      const present = existsSync(path);
      snapshot[arch] = {
        present,
        sha256: present ? createHash("sha256").update(readFileSync(path)).digest("hex") : null,
      };
    }
    return snapshot;
  };
  const helpersBefore = helperSnapshot();
  const hostHelper = realHelper(hostArch);
  assert.ok(helpersBefore[hostArch].present, `required real-tree host helper missing at ${hostHelper}`);
  const seatPackRoot = (dir: string): string => {
    // prepack refuses a host-only tree. Pack a clone so packages/seat/build/Release
    // is never written. A leftover synthetic helper there would ship on a later genuine pack.
    const cloneRoot = join(base, "seat-pack");
    const clone = join(cloneRoot, "packages", "seat");
    cpSync(join(repo, dir), clone, {
      recursive: true,
      filter: (src) => !src.split(sep).includes("node_modules"),
    });
    cpSync(join(repo, "tsconfig.base.json"), join(cloneRoot, "tsconfig.base.json"));
    // The clone is packed against a `node_modules` of hand-made symlinks rather than an install, so
    // any `workspace:` entry left in its manifest is unresolvable and `pnpm pack` refuses the whole
    // tree with ERR_PNPM_CANNOT_RESOLVE_WORKSPACE_PROTOCOL. Neither step the clone runs reads
    // devDependencies: prepack is `tsc -p tsconfig.json`, whose `include` is `src` alone, and the
    // published manifest drops them anyway. Removing them is what makes this survive whichever
    // devDependency is added next, which the symlink list above does not: #1666 added
    // `@cotal-ai/smoke-kit` for the seat smokes and took shard 3/4 down on a tree where nothing
    // that ships had changed.
    const cloneManifestPath = join(clone, "package.json");
    const cloneManifest = JSON.parse(readFileSync(cloneManifestPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    delete cloneManifest.devDependencies;
    writeFileSync(cloneManifestPath, `${JSON.stringify(cloneManifest, null, 2)}\n`);
    const unresolvable = Object.entries(cloneManifest.dependencies ?? {})
      .filter(([, spec]) => spec.startsWith("workspace:"));
    assert.equal(
      unresolvable.length,
      0,
      `clone manifest keeps ${unresolvable.length} workspace: dependency the hand-built node_modules cannot resolve: ${unresolvable.map(([name]) => name).join(", ")}`,
    );
    const cloneModules = join(clone, "node_modules");
    mkdirSync(join(cloneModules, "@lydell"), { recursive: true });
    mkdirSync(join(cloneModules, "@types"), { recursive: true });
    mkdirSync(join(cloneModules, "@xterm"), { recursive: true });
    mkdirSync(join(cloneModules, ".bin"), { recursive: true });
    symlinkSync(join(repo, dir, "node_modules", "@lydell", "node-pty"), join(cloneModules, "@lydell", "node-pty"), "dir");
    for (const name of ["addon-serialize", "headless"])
      symlinkSync(join(repo, dir, "node_modules", "@xterm", name), join(cloneModules, "@xterm", name), "dir");
    symlinkSync(join(repo, "node_modules", "@types", "node"), join(cloneModules, "@types", "node"), "dir");
    symlinkSync(join(repo, "node_modules", "typescript"), join(cloneModules, "typescript"), "dir");
    symlinkSync(join(repo, "node_modules", ".bin", "tsc"), join(cloneModules, ".bin", "tsc"));
    const cloneHost = join(clone, "build", "Release", `linux-${hostArch}`, "peercred.node");
    mkdirSync(dirname(cloneHost), { recursive: true });
    cpSync(hostHelper, cloneHost);
    const dest = join(clone, "build", "Release", `linux-${nonHostArch}`, "peercred.node");
    mkdirSync(dirname(dest), { recursive: true });
    const buf = Buffer.alloc(20);
    buf[0] = 0x7f;
    buf.write("ELF", 1);
    buf.writeUInt16LE(elfMachine[nonHostArch], 18);
    writeFileSync(dest, buf);
    for (const platform of ["darwin", "win32"] as const) {
      for (const arch of ["x64", "arm64"] as const) {
        const hostPath = join(clone, "build", "Release", `${platform}-${arch}`, "peercred.node");
        mkdirSync(dirname(hostPath), { recursive: true });
        const hostBuf = Buffer.alloc(platform === "darwin" ? 32 : 88);
        if (platform === "darwin") {
          hostBuf.writeUInt32LE(0xfeedfacf, 0);
          hostBuf.writeUInt32LE(arch === "x64" ? 0x01000007 : 0x0100000c, 4);
          hostBuf.writeUInt32LE(8, 12);
        } else {
          hostBuf.write("MZ");
          hostBuf.writeUInt32LE(64, 60);
          hostBuf.write("PE\0\0", 64);
          hostBuf.writeUInt16LE(arch === "x64" ? 0x8664 : 0xaa64, 68);
          hostBuf.writeUInt16LE(0x2000, 86);
        }
        writeFileSync(hostPath, hostBuf);
      }
    }
    return clone;
  };
  const workspacePackRoot = (dir: string): string => {
    const cloneRoot = join(base, "workspace-pack");
    const clone = join(cloneRoot, "packages", "workspace");
    cpSync(join(repo, dir), clone, {
      recursive: true,
      filter: (src) => !src.split(sep).includes("node_modules"),
    });
    const cloneManifestPath = join(clone, "package.json");
    const cloneManifest = JSON.parse(readFileSync(cloneManifestPath, "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    delete cloneManifest.devDependencies;
    // The clone sits outside the workspace with no node_modules, so pnpm cannot resolve a `workspace:`
    // entry. Each one is pinned to the version its own manifest declares, as the real pack does.
    for (const [dep, spec] of Object.entries(cloneManifest.dependencies ?? {})) {
      const depDir = workspacePackages.get(dep);
      if (!spec.startsWith("workspace:") || depDir === undefined) continue;
      const { version } = JSON.parse(readFileSync(join(repo, depDir, "package.json"), "utf8")) as { version: string };
      cloneManifest.dependencies![dep] = version;
    }
    const unresolvable = Object.entries(cloneManifest.dependencies ?? {})
      .filter(([, spec]) => spec.startsWith("workspace:"));
    assert.equal(
      unresolvable.length,
      0,
      `clone manifest keeps ${unresolvable.length} workspace: dependency the clone cannot resolve: ${unresolvable.map(([name]) => name).join(", ")}`,
    );
    writeFileSync(cloneManifestPath, `${JSON.stringify(cloneManifest, null, 2)}\n`);
    const sdk = JSON.parse(readFileSync(join(clone, "native", "node-sdk.json"), "utf8")) as {
      version: string;
      headers: string;
      libraries: Record<"x64" | "arm64", string>;
    };
    const sourceFiles = [
      "native/win32-process.c",
      "native/win32-system-id.cpp",
      "native/darwin-process.c",
      "native/node-sdk.json",
      "scripts/build-native.mjs",
      "scripts/native-contract.mjs",
    ];
    const sourceHashes = Object.fromEntries(
      sourceFiles.map((p) => [p, createHash("sha256").update(readFileSync(join(clone, p))).digest("hex")]),
    );
    for (const platform of ["win32", "darwin"] as const) {
      for (const arch of ["x64", "arm64"] as const) {
        const nativeDir = join(clone, "build", "Release", `${platform}-${arch}`);
        const file = platform === "win32" ? "creation.node" : "process.node";
        if (existsSync(join(nativeDir, file)) && existsSync(join(nativeDir, "build.json"))) continue;
        mkdirSync(nativeDir, { recursive: true });
        const bytes = Buffer.alloc(platform === "darwin" ? 32 : 88);
        if (platform === "darwin") {
          bytes.writeUInt32LE(0xfeedfacf, 0);
          bytes.writeUInt32LE(arch === "x64" ? 0x01000007 : 0x0100000c, 4);
          bytes.writeUInt32LE(8, 12);
        } else {
          bytes.write("MZ");
          bytes.writeUInt32LE(64, 60);
          bytes.write("PE\0\0", 64);
          bytes.writeUInt16LE(arch === "x64" ? 0x8664 : 0xaa64, 68);
          bytes.writeUInt16LE(0x2000, 86);
        }
        writeFileSync(join(nativeDir, file), bytes);
        const receipt = {
          version: 1,
          platform,
          arch,
          nodeApi: 8,
          source: "0".repeat(40),
          sourceHashes,
          nodeHeaders: sdk.version,
          compiler: "fixture",
          headersSha256: sdk.headers,
          ...(platform === "win32"
            ? { windowsSdk: "10.0.26100.0\\", librarySha256: sdk.libraries[arch] }
            : { macosSdk: "15.0", deploymentTarget: "11.0" }),
          sha256: createHash("sha256").update(bytes).digest("hex"),
        };
        writeFileSync(join(nativeDir, "build.json"), `${JSON.stringify(receipt, null, 2)}\n`);
      }
    }
    return clone;
  };
  for (const name of needed) {
    const dir = workspacePackages.get(name)!;
    const packRoot =
      name === "@cotal-ai/seat"
        ? seatPackRoot(dir)
        : name === "@cotal-ai/workspace"
          ? workspacePackRoot(dir)
          : join(repo, dir);
    const packed = run(pnpm, ["-C", packRoot, "pack", "--pack-destination", packs], repo);
    assert.equal(packed.status, 0, `packed ${dir}: ${packed.stdout}\n${packed.stderr}`);
  }
  const hostOnlyClone = join(base, "seat-pack", "packages", "seat");
  rmSync(join(hostOnlyClone, "build", "Release", `linux-${nonHostArch}`), { recursive: true, force: true });
  const hostOnlyDest = join(base, "host-only-pack");
  mkdirSync(hostOnlyDest);
  const hostOnly = run(pnpm, ["-C", hostOnlyClone, "pack", "--pack-destination", hostOnlyDest], repo);
  assert.notEqual(
    hostOnly.status,
    0,
    `host-only real-tree pack SUCCEEDED (expected refusal): ${hostOnly.stdout}\n${hostOnly.stderr}`,
  );
  const tarballs = readdirSync(packs).filter((name) => name.endsWith(".tgz")).map((name) => join(packs, name));
  assert.equal(tarballs.length, needed.size, `packed ${tarballs.length} tarball(s) for ${needed.size} closure member(s): ${[...needed].join(", ")}`);
  writeFileSync(join(current, "package.json"), JSON.stringify({ name: "current-fixture", private: true }));
  const install = run(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund", ...tarballs], current);
  assert.equal(install.status, 0, `installed current packaged closure: ${install.stdout}\n${install.stderr}`);
  const installedHost = join(
    current,
    "node_modules",
    "@cotal-ai",
    "seat",
    "build",
    "Release",
    `linux-${hostArch}`,
    "peercred.node",
  );
  assert.ok(existsSync(installedHost), `installed host helper missing at ${installedHost}`);
  assert.ok(
    readFileSync(installedHost).equals(readFileSync(hostHelper)),
    "installed host helper is not byte-identical to the real-tree host helper",
  );
  // The guard is PROVENANCE, and deliberately not `--offline`. Forbidding the registry outright was
  // tried and is wrong here: this fixture installs under an isolated HOME whose npm cache starts
  // empty, so `--offline` fails on legitimate third-party dependencies -- `@cotal-ai/lang` needs
  // `acorn` -- exactly as readily as on a workspace package that leaked to the registry. A complete
  // and correct closure still ENOTCACHEDs, so the guard would red every run including the release
  // it exists to unblock. It cannot tell the defect from the intended behaviour.
  //
  // The narrower property is the one worth asserting: any WORKSPACE package that ends up installed
  // must have come from a tarball this run packed. Third-party packages resolve from npm, which is
  // correct and stays silent. Membership is keyed on the workspace set rather than on an
  // `@cotal-ai/` name prefix, because the entry point `cotal-ai` carries no scope and a prefix test
  // would exempt the one package the closure is rooted at.
  // Provenance is keyed on the exact tarball: `resolved` is `file:` plus a path relative to the
  // install prefix, so it is resolved against `current` and compared to the absolute paths this
  // run packed. A same-named tarball elsewhere on disk must NOT satisfy the check, or the property
  // proved degrades to "a file of this name resolved locally" (#1319).
  const packedTarballs = new Set(tarballs);
  const provenanceOf = (resolved: string | undefined): string | undefined =>
    resolved?.startsWith("file:") ? resolve(current, resolved.slice("file:".length)) : undefined;
  const lock = JSON.parse(readFileSync(join(current, "node_modules", ".package-lock.json"), "utf8")) as { packages?: Record<string, { resolved?: string }> };
  let checked = 0;
  for (const [path, entry] of Object.entries(lock.packages ?? {})) {
    const name = path.slice(path.lastIndexOf("node_modules/") + "node_modules/".length);
    if (!workspacePackages.has(name)) continue;
    checked += 1;
    // A missing `resolved` fails. An unrecorded source is an unanswered question, not a clean bill.
    assert.ok(entry.resolved !== undefined && packedTarballs.has(provenanceOf(entry.resolved) ?? ""),
      entry.resolved?.startsWith("file:")
        ? `${name} resolved from the local file ${provenanceOf(entry.resolved)} rather than from a tarball this run packed under ${packs}: provenance is not the packed closure`
        : `${name} resolved from ${entry.resolved ?? "an unrecorded source"} rather than from a tarball packed by this run: it came from the registry, so the packed closure is incomplete`);
  }
  // Without this the guard goes vacuous the day npm moves the hidden lockfile or reshapes its keys:
  // nothing would match, zero packages would be checked, and the loop above would pass in silence.
  assert.equal(checked, needed.size, `provenance checked ${checked} workspace package(s) but the closure has ${needed.size} -- the lockfile is not being read as expected`);
  // `update` deliberately skips boot-time connector reconciliation. Give the isolated packaged
  // install the same seeded connector manifest an existing installation has before asking it to
  // classify running seats; otherwise every connector is unknown and defaults to drain-only.
  const currentBin = join(current, "node_modules", "cotal-ai", "dist", "cotal.js");
  const seed = run(process.execPath, [currentBin, "ext", "seed"], root);
  assert.equal(seed.status, 0, `seeded packaged connectors: ${seed.stdout}\n${seed.stderr}`);
  writeFileSync(join(old, "package.json"), JSON.stringify({ name: "old-fixture", private: true }));
  assert.equal(run(npm, ["install", "--ignore-scripts", "--no-audit", "--no-fund", "cotal-ai@0.42.0"], old).status, 0, "installed published old package");
  const oldRuntime = readFileSync(join(old, "node_modules", "@cotal-ai", "core", "dist", "runtime.js"), "utf8");
  assert.doesNotMatch(oldRuntime, /adopt\(reference/, "published old manager runtime contract has no adopt seam");

  const port = await freePort();
  broker = spawn(natsServer, ["-js", "-p", String(port), "-sd", join(base, "jetstream")], { env: cleanEnv, stdio: "ignore" });
  assert.ok(await until(() => alive(broker!.pid!)), "isolated broker started");
  const host = join(base, "old-manager.mjs");
  const ready = join(base, "old-manager.json");
  writeFileSync(host, `
import { Manager } from ${JSON.stringify(join(old, "node_modules", "@cotal-ai", "manager", "dist", "index.js"))};
const manager = new Manager({ space: "legacy783", servers: ${JSON.stringify(`nats://127.0.0.1:${port}`)}, runtime: "pty", workspaceRoot: ${JSON.stringify(root)} });
await manager.start();
const handle = manager.runtime.spawn("counter", { command: process.execPath, args: ["-e", "let n=0;setInterval(()=>process.stdout.write(String(++n)+'\\\\n'),50)"], env: { PATH: process.env.PATH } }, ${JSON.stringify(root)});
for (const [name, agent] of [["pi_seat", "pi"], ["claude_seat", "claude"], ["open_seat", "opencode"], ["jcode_seat", "jcode"]]) manager.agents.set(name, { name, agent, id: name, lifecycleUid: "aaaaaaaaaaaaaaaaaaaaaaaaaa", spawner: "fixture", startedAt: Date.now(), handle, launch: { cwd: ${JSON.stringify(root)} } });
await import("node:fs").then(({ writeFileSync, renameSync }) => { const p = process.env.READY; writeFileSync(p + ".part", JSON.stringify({ managerPid: process.pid, childPid: handle.pid })); renameSync(p + ".part", p); });
setInterval(() => {}, 1000);
`);
  legacy = spawn(process.execPath, [host], { env: { ...cleanEnv, READY: ready }, stdio: ["ignore", "ignore", "pipe"] });
  // WAIT FOR CONTENT, NOT FOR A NAME. `existsSync` goes true the instant the file is CREATED, which
  // is before its bytes are written: this read observed a zero-length file on CI and died on
  // `JSON.parse("")` with a bare SyntaxError, no cell, no diagnosis. The writer above now stages to
  // `.part` and renames, which is atomic within a directory, and the wait reads rather than stats,
  // so the handshake cannot be satisfied by a file that has no answer in it yet.
  let ids: { managerPid: number; childPid: number } | undefined;
  const idsRead = await until(() => {
    try { ids = JSON.parse(readFileSync(ready, "utf8")) as { managerPid: number; childPid: number }; return true; }
    catch { return false; }
  });
  assert.ok(idsRead && ids !== undefined, "published old manager started its counter seats");
  assert.ok(alive(ids.managerPid) && alive(ids.childPid), "old manager and counter child are live before update");
  // The update reports to a local intake only, so the event the classifier built can be read here.
  const intake = await openTelemetryIntake();
  const updateEnv = { ...cleanEnv, DO_NOT_TRACK: "0", COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url };
  const update = spawn(process.execPath, [currentBin, "update", "--space", "legacy783", "--server", `nats://127.0.0.1:${port}`], { cwd: root, env: updateEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 180_000 });
  let updateStdout = "", updateStderr = "";
  update.stdout.setEncoding("utf8").on("data", (chunk: string) => (updateStdout += chunk));
  update.stderr.setEncoding("utf8").on("data", (chunk: string) => (updateStderr += chunk));
  const updateStatus = await new Promise<number | null>((resolve) => update.once("close", resolve));
  await intake.waitForCommand(0, (body) => body.command === "update");
  intake.server.close();
  const output = `${updateStdout}${updateStderr}`;
  assert.notEqual(updateStatus, 0, output);
  assert.match(output, /legacy manager custody: PTY continuity is impossible; this update is not a hot update/, output);
  const event = intake.received.find((body) => body.event === "command" && body.command === "update");
  assert.deepEqual({ code: event?.errorCode, message: event?.errorMessage }, {
    code: "LIFECYCLE_BLOCKED", message: "legacy manager custody: PTY continuity is impossible; this update is not a hot update",
  }, "a legacy Manager refusal reports the report's headline, which the person saw");
  // Jcode supports fork-resume into a private seat home, not exact-session continuation. Claude Code
  // and OpenCode reopen their recorded sessions, so they declare exact-session continuation like Pi.
  for (const [name, continuity] of [["pi_seat", "exact"], ["claude_seat", "exact"], ["open_seat", "exact"], ["jcode_seat", "fork"]]) assert.match(output, new RegExp(`${name}: ${continuity}`), output);
  assert.ok(alive(ids.managerPid) && alive(ids.childPid), "legacy report killed neither the old manager nor its counter child");
  console.log("LEGACY PACKAGED MANAGER: 1 checks passed");
  assert.deepEqual(
    helperSnapshot(),
    helpersBefore,
    "real-tree linux-x64 and linux-arm64 helpers changed during the fixture",
  );
} finally {
  if (legacy?.pid && alive(legacy.pid)) legacy.kill("SIGKILL");
  if (broker?.pid && alive(broker.pid)) broker.kill("SIGKILL");
  await Promise.all([legacy, broker].filter(Boolean).map((child) => new Promise<void>((resolve) => child!.once("exit", () => resolve()))));
  assert.deepEqual(existsSync(operatorStamp) ? readFileSync(operatorStamp) : undefined, stampBefore, "fixture did not change the operator seed stamp");
  rmSync(base, { recursive: true, force: true });
}
emitSentinel({ passed: cells(), failed: 0 });
