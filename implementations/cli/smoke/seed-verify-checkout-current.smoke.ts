/**
 * Smoke cells for built-checkout `seedInstallationCurrent()` verification and `comparePacked`
 * invariants:
 *  1. `published-install-packed-and-pubdir-realpaths-match`: runs `npm pack --ignore-scripts`
 *     on `bin/`, extracts the real packed tarball, reads its `package.json` `bin` entry, and
 *     checks that `join(cliPackageRoot(), "seeded-connectors", name)` and
 *     `join(dirname(entryScript()), "..", "seeded-connectors", name)` resolve to the same
 *     realpath for direct and symlinked bin entries (printing `same` or `differs`, never paths).
 *  2. `built-checkout-seed-installation-current-after-verified-seed`: drives `bin/dist/cotal.js`
 *     through `ext seed` and `update`, asserting zero reinstalls and `seedInstallationCurrent() === true`.
 *  3. `installed-copy-with-extra-file-still-refused-with-compare-packed`: verifies that an extra
 *     file planted in the installed copy is still refused even with `comparePacked = true`.
 *  4. `stale-packed-folder-differs-from-checkout-source-refused`: verifies that a packed folder
 *     differing from the live checkout source by one byte (matched by a stale install and store)
 *     is refused under `comparePacked = true`.
 *  5. `added-source-file-missing-from-stale-packed-and-install-refused`: verifies that a new file
 *     added to the live checkout source after the packed copy and install were made is refused
 *     under `comparePacked = true` so `cotal update` reinstalls.
 *  6. `offline-update-leaves-healthy-checkout-builtins-unrepaired`: runs `cotal update --self`
 *     in offline mode after a healthy seed, asserting the exact offline-skip line, zero offline
 *     repair output, and unchanged installed inode/mtime.
 *  7. `auto-reconcile-skips-same-generation-reinstall-in-checkout`: moves `stamp.json` to an older
 *     generation while installed entries stay current, runs `cotal ext seed` (`mode = "auto"`),
 *     and asserts zero `refreshed` built-ins, updated stamp, and unchanged installed inode/mtime.
 *
 * Broker-free; requires `bin/dist/cotal.js`, `bin/seeded-connectors/`, `npm`, and `tar`.
 * Run: pnpm smoke:seed-verify-checkout-current
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { extensionPackageDir, loadExtensionsManifest, SEEDED_EXTENSIONS } from "@cotal-ai/workspace";
import { cliPackageRoot, entryScript, seedGeneration, seedStorePath } from "../src/seed/paths.js";
import { seedInstallationCurrent } from "../src/seed/reconcile.js";
import { seededInstallDiffers } from "../src/seed/verify.js";

if (process.platform !== "linux") skipSuite(`linux-only checkout seed verify suite (host is ${process.platform})`);

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const BIN_DIR = join(REPO_ROOT, "bin");
const BIN = join(BIN_DIR, "dist", "cotal.js");
const PACKED_ROOT = join(BIN_DIR, "seeded-connectors");

let passed = 0;
let failed = 0;

function record(name: string, ok: boolean, detail: string): void {
  if (ok) { passed++; console.log(`PASS ${name} (${detail})`); }
  else { failed++; console.log(`FAIL ${name} (${detail})`); }
}

function makeScratchHome(prefix: string): {
  scratch: string;
  homeDir: string;
  cotalHome: string;
  xdgHome: string;
  childEnv: NodeJS.ProcessEnv;
} {
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), prefix));
  const homeDir = join(scratch, "home");
  const cotalHome = join(scratch, "cotal");
  const xdgHome = join(scratch, "xdg");
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(cotalHome, { recursive: true, mode: 0o700 });
  mkdirSync(xdgHome, { recursive: true, mode: 0o700 });
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "npm_config_registry"),
  );
  const childEnv: NodeJS.ProcessEnv = {
    ...inherited,
    HOME: homeDir,
    COTAL_HOME: cotalHome,
    XDG_CONFIG_HOME: xdgHome,
    COTAL_ALLOW_CHECKOUT_SEED: "1",
    COTAL_NO_UPDATE_CHECK: "1",
    COTAL_TELEMETRY: "off",
    DO_NOT_TRACK: "1",
  };
  return { scratch, homeDir, cotalHome, xdgHome, childEnv };
}

function withCliIdentity<T>(entry: string, env: { homeDir: string; cotalHome: string; xdgHome: string }, fn: () => T): T {
  const prevArgv1 = process.argv[1];
  const prevHome = process.env.HOME;
  const prevCotalHome = process.env.COTAL_HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.argv[1] = entry;
  process.env.HOME = env.homeDir;
  process.env.COTAL_HOME = env.cotalHome;
  process.env.XDG_CONFIG_HOME = env.xdgHome;
  try {
    return fn();
  } finally {
    process.argv[1] = prevArgv1;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevCotalHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = prevCotalHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
  }
}

function countRegularFiles(dir: string): number {
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === ".git") continue;
      count += countRegularFiles(join(dir, entry.name));
    } else if (entry.isFile()) {
      count++;
    }
  }
  return count;
}

function flipLastByte(filePath: string): void {
  const buf = Buffer.from(readFileSync(filePath));
  if (buf.length === 0) throw new Error("cannot flip empty file");
  buf[buf.length - 1] = (buf[buf.length - 1]! ^ 0x01) & 0xff;
  writeFileSync(filePath, buf);
}

function runPublishedRealpathCell(): void {
  const cellName = "published-install-packed-and-pubdir-realpaths-match";
  if (!existsSync(BIN) || !existsSync(PACKED_ROOT)) {
    console.log(`NOT REACHED ${cellName} (built-checkout-packed-connectors-absent)`);
    return;
  }
  const scratch = mkdtempSync(join(realpathSync(tmpdir()), "cotal-published-paths-"));
  try {
    const packDir = join(scratch, "pack");
    const pkgRoot = join(scratch, "node_modules", "cotal-ai");
    const binDir = join(scratch, "node_modules", ".bin");
    mkdirSync(packDir, { recursive: true, mode: 0o700 });
    mkdirSync(pkgRoot, { recursive: true, mode: 0o700 });
    mkdirSync(binDir, { recursive: true, mode: 0o700 });

    const packed = spawnSync("npm", ["pack", "--ignore-scripts", "--silent", "--pack-destination", packDir, BIN_DIR], {
      cwd: scratch,
      encoding: "utf8",
      timeout: 120_000,
    });
    const tgz = (packed.stdout ?? "").trim().split("\n").filter(Boolean).pop();
    if (packed.status !== 0 || !tgz) {
      record(cellName, false, `npmPackRc=${String(packed.status)}`);
      return;
    }
    const untar = spawnSync("tar", ["xzf", join(packDir, tgz), "-C", pkgRoot, "--strip-components=1"], {
      cwd: scratch,
      encoding: "utf8",
      timeout: 60_000,
    });
    if (untar.status !== 0) {
      record(cellName, false, `tarRc=${String(untar.status)}`);
      return;
    }

    const meta = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8")) as {
      bin?: string | Record<string, string>;
    };
    const binRel = typeof meta.bin === "string" ? meta.bin : meta.bin?.cotal;
    if (!binRel) {
      record(cellName, false, "package-bin-missing");
      return;
    }
    const directEntry = resolve(pkgRoot, binRel);
    const symlinkBin = join(binDir, "cotal");
    symlinkSync(join("..", "cotal-ai", binRel), symlinkBin);

    const compareFor = (entry: string): "same" | "differs" => {
      const prevArgv1 = process.argv[1];
      process.argv[1] = entry;
      try {
        const packedDir = realpathSync(join(cliPackageRoot(), "seeded-connectors", "codex"));
        const pubDir = realpathSync(join(dirname(entryScript()), "..", "seeded-connectors", "codex"));
        return packedDir === pubDir ? "same" : "differs";
      } finally {
        process.argv[1] = prevArgv1;
      }
    };
    const directVerdict = compareFor(directEntry);
    const symlinkVerdict = compareFor(symlinkBin);
    record(cellName, directVerdict === "same" && symlinkVerdict === "same", `source=npm-pack direct=${directVerdict} symlink=${symlinkVerdict}`);
  } finally {
    rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

function runOfflineAndAutoSkipCells(env: ReturnType<typeof makeScratchHome>): void {
  const offlineCell = "offline-update-leaves-healthy-checkout-builtins-unrepaired";
  const autoSkipCell = "auto-reconcile-skips-same-generation-reinstall-in-checkout";
  const codexPkgJson = withCliIdentity(BIN, env, () => join(extensionPackageDir(SEEDED_EXTENSIONS.codex!.pkg), "package.json"));

  const beforeOffline = statSync(codexPkgJson);
  const unreachableProxy = "http://127.0.0.1:1";
  const offlineEnv: NodeJS.ProcessEnv = {
    ...env.childEnv,
    npm_config_offline: "true",
    HTTP_PROXY: unreachableProxy,
    HTTPS_PROXY: unreachableProxy,
    http_proxy: unreachableProxy,
    https_proxy: unreachableProxy,
  };
  // Mirror the exact command and flags in implementations/cli/src/seed/verify.ts:52-55.
  const npmPackStartedAt = Date.now();
  const npmPackCheck = spawnSync(
    "npm",
    ["pack", "--dry-run", "--json", "--ignore-scripts", "--logs-max=0", "--update-notifier=false"],
    {
      cwd: join(REPO_ROOT, SEEDED_EXTENSIONS.codex!.srcDir),
      env: offlineEnv,
      encoding: "utf8",
      timeout: 30_000,
    },
  );
  const npmPackMs = Date.now() - npmPackStartedAt;
  const npmPackStderrEmpty = (npmPackCheck.stderr ?? "").trim() === "";
  console.log(`NPM_OFFLINE exit=${String(npmPackCheck.status)} ms=${npmPackMs} stderrEmpty=${npmPackStderrEmpty ? "yes" : "no"}`);

  const offlineRun = spawnSync(process.execPath, [BIN, "update", "--self"], {
    cwd: env.scratch,
    env: offlineEnv,
    encoding: "utf8",
    timeout: 180_000,
  });
  const afterOffline = statSync(codexPkgJson);
  const offlineStdout = offlineRun.stdout ?? "";
  const offlineStderr = offlineRun.stderr ?? "";
  const offlineSkipLine = offlineStdout.includes("npm is in offline mode. The latest-version check was skipped.");
  const noRepairErr = !offlineStderr.includes("Offline extension repair") && offlineStderr.trim() === "";
  const offlineUnchanged = afterOffline.ino === beforeOffline.ino && afterOffline.mtimeMs === beforeOffline.mtimeMs;
  record(
    offlineCell,
    npmPackCheck.status === 0 && npmPackStderrEmpty && offlineRun.status === 0 && offlineSkipLine && noRepairErr && offlineUnchanged,
    `npmExit=${String(npmPackCheck.status)} rc=${String(offlineRun.status)} skipLine=${offlineSkipLine} stderrEmpty=${offlineStderr.trim() === ""} unchanged=${offlineUnchanged}`,
  );

  const stampFile = join(env.xdgHome, "cotal", "seed", "stamp.json");
  const stampBefore = JSON.parse(readFileSync(stampFile, "utf8")) as { generation: string; writtenBy?: string; writtenAt?: string };
  writeFileSync(stampFile, `${JSON.stringify({ ...stampBefore, generation: "0.0.1" }, null, 2)}\n`, { mode: 0o600 });
  const beforeAuto = statSync(codexPkgJson);
  const autoRun = spawnSync(process.execPath, [BIN, "ext", "seed"], {
    cwd: env.scratch,
    env: env.childEnv,
    encoding: "utf8",
    timeout: 180_000,
  });
  const afterAuto = statSync(codexPkgJson);
  const autoCombined = `${autoRun.stdout ?? ""}\n${autoRun.stderr ?? ""}`;
  const stampAfter = JSON.parse(readFileSync(stampFile, "utf8")) as { generation: string };
  const noRefreshed = !/\brefreshed\b/.test(autoCombined);
  const reconciledLine = autoCombined.includes("connectors reconciled");
  const stampRestored = stampAfter.generation === stampBefore.generation;
  const autoUnchanged = afterAuto.ino === beforeAuto.ino && afterAuto.mtimeMs === beforeAuto.mtimeMs;
  record(
    autoSkipCell,
    autoRun.status === 0 && reconciledLine && noRefreshed && stampRestored && autoUnchanged,
    `rc=${String(autoRun.status)} reconciled=${reconciledLine} noRefreshed=${noRefreshed} stampRestored=${stampRestored} unchanged=${autoUnchanged}`,
  );
}

function runCheckoutSeedCells(): void {
  const currentCell = "built-checkout-seed-installation-current-after-verified-seed";
  const extraFileCell = "installed-copy-with-extra-file-still-refused-with-compare-packed";
  const addedSourceCell = "added-source-file-missing-from-stale-packed-and-install-refused";
  const stalePackedCell = "stale-packed-folder-differs-from-checkout-source-refused";
  if (!existsSync(BIN) || !existsSync(PACKED_ROOT)) {
    console.log(`NOT REACHED ${currentCell} (built-checkout-packed-connectors-absent)`);
    console.log(`NOT REACHED ${extraFileCell} (built-checkout-packed-connectors-absent)`);
    console.log(`NOT REACHED ${addedSourceCell} (built-checkout-packed-connectors-absent)`);
    console.log(`NOT REACHED ${stalePackedCell} (built-checkout-packed-connectors-absent)`);
    console.log("NOT REACHED offline-update-leaves-healthy-checkout-builtins-unrepaired (built-checkout-packed-connectors-absent)");
    console.log("NOT REACHED auto-reconcile-skips-same-generation-reinstall-in-checkout (built-checkout-packed-connectors-absent)");
    return;
  }

  const addedSourcePath = join(REPO_ROOT, SEEDED_EXTENSIONS.codex!.srcDir, "dist", "__seed-verify-new-file-probe.txt");
  // Remove any leftover probe from an earlier killed run before seeding or probing.
  rmSync(addedSourcePath, { force: true });

  const env = makeScratchHome("cotal-seed-current-");
  try {
    const seeded = spawnSync(process.execPath, [BIN, "ext", "seed"], {
      cwd: env.scratch,
      env: env.childEnv,
      encoding: "utf8",
      timeout: 180_000,
    });
    const stampPresent = existsSync(join(env.xdgHome, "cotal", "seed", "stamp.json"));
    if (seeded.status !== 0 || !stampPresent) {
      const tail = (seeded.stderr || seeded.stdout || "").trim().replace(/\s+/g, " ").slice(-200);
      record(currentCell, false, `seedRc=${String(seeded.status)} stamp=${stampPresent} err=${JSON.stringify(tail)}`);
      record(extraFileCell, false, "seed-setup-failed");
      record(addedSourceCell, false, "seed-setup-failed");
      record(stalePackedCell, false, "seed-setup-failed");
      return;
    }

    const updated = spawnSync(process.execPath, [BIN, "update"], {
      cwd: env.scratch,
      env: env.childEnv,
      encoding: "utf8",
      timeout: 180_000,
    });
    const combined = `${updated.stdout ?? ""}\n${updated.stderr ?? ""}`;
    const reinstalled = /; reinstalling\b/.test(combined);
    const verifiedLine = /\bverified\b/.test(combined);
    const current = withCliIdentity(BIN, env, () => seedInstallationCurrent());

    record(
      currentCell,
      updated.status === 0 && !reinstalled && verifiedLine && current,
      `seedRc=${seeded.status} updateRc=${String(updated.status)} reinstalled=${reinstalled} verified=${verifiedLine} seedCurrent=${current}`,
    );

    const extraResult = withCliIdentity(BIN, env, () => {
      const targetName = "codex";
      const pkg = SEEDED_EXTENSIONS[targetName]!.pkg;
      const entry = loadExtensionsManifest().extensions.find((e) => e.pkg === pkg);
      if (!entry) return { ok: false, detail: "manifest-entry-missing" };
      const installedDir = extensionPackageDir(pkg);
      const baseCount = countRegularFiles(installedDir);
      const extraPath = join(installedDir, "unexpected-extra-file.txt");
      writeFileSync(extraPath, "extra\n", { mode: 0o600 });
      try {
        const differs = seededInstallDiffers(targetName, seedGeneration(), entry);
        const stillCurrent = seedInstallationCurrent();
        const want = `the installed copy holds ${baseCount + 1} files, the shipped payload ${baseCount}`;
        return {
          ok: differs === want && !stillCurrent,
          detail: `refused=${differs === want} seedCurrent=${stillCurrent} reason=${JSON.stringify(differs ?? "none")}`,
        };
      } finally {
        rmSync(extraPath, { force: true });
      }
    });
    record(extraFileCell, extraResult.ok, extraResult.detail);

    const addedSourceResult = withCliIdentity(BIN, env, () => {
      const targetName = "codex";
      const pkg = SEEDED_EXTENSIONS[targetName]!.pkg;
      const entry = loadExtensionsManifest().extensions.find((e) => e.pkg === pkg);
      if (!entry) return { ok: false, detail: "manifest-entry-missing" };
      const baseCount = countRegularFiles(extensionPackageDir(pkg));
      // Clear any leftover probe from a killed run before writing a fresh one.
      rmSync(addedSourcePath, { force: true });
      writeFileSync(addedSourcePath, "new-source-file\n", { mode: 0o600 });
      try {
        const differs = seededInstallDiffers(targetName, seedGeneration(), entry);
        const stillCurrent = seedInstallationCurrent();
        const want = `the seed store copy holds ${baseCount} files, the shipped payload ${baseCount + 1}`;
        return {
          ok: differs === want && !stillCurrent,
          detail: `refused=${differs === want} seedCurrent=${stillCurrent} reason=${JSON.stringify(differs ?? "none")}`,
        };
      } finally {
        rmSync(addedSourcePath, { force: true });
      }
    });
    record(addedSourceCell, addedSourceResult.ok, addedSourceResult.detail);
    runOfflineAndAutoSkipCells(env);

    const staleBin = join(env.scratch, "stale-bin");
    mkdirSync(join(staleBin, "dist"), { recursive: true, mode: 0o700 });
    copyFileSync(join(BIN_DIR, "package.json"), join(staleBin, "package.json"));
    copyFileSync(BIN, join(staleBin, "dist", "cotal.js"));
    cpSync(PACKED_ROOT, join(staleBin, "seeded-connectors"), { recursive: true });
    const staleEntry = join(staleBin, "dist", "cotal.js");

    const staleResult = withCliIdentity(staleEntry, env, () => {
      const targetName = "codex";
      const gen = seedGeneration();
      const pkg = SEEDED_EXTENSIONS[targetName]!.pkg;
      const entry = loadExtensionsManifest().extensions.find((e) => e.pkg === pkg);
      if (!entry) return { ok: false, detail: "manifest-entry-missing" };
      const rel = join("dist", "index.js");
      flipLastByte(join(staleBin, "seeded-connectors", targetName, rel));
      flipLastByte(join(extensionPackageDir(pkg), rel));
      flipLastByte(join(seedStorePath(gen, targetName), rel));
      const differs = seededInstallDiffers(targetName, gen, entry);
      const stillCurrent = seedInstallationCurrent();
      const want = `the seed store copy differs at ${rel}`;
      return {
        ok: differs === want && !stillCurrent,
        detail: `refused=${differs === want} seedCurrent=${stillCurrent} reason=${JSON.stringify(differs ?? "none")}`,
      };
    });
    record(stalePackedCell, staleResult.ok, staleResult.detail);
  } finally {
    rmSync(env.scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

runPublishedRealpathCell();
runCheckoutSeedCells();
emitSentinel({ passed, failed });
process.exitCode = failed === 0 ? 0 : 1;
