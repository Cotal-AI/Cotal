/** The app moves the shell installer's `cotal` launcher onto its own command (one Cotal per computer). */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { createHash } from "node:crypto";
import { adoptInstallerCommands, adoptLauncher, adoptNpmLink, installerRoot, linuxAppCommand, npmLinkProgram, observeService } from "../daemon/desktop-command-line.js";
import { unitReceiptFile } from "../daemon/install-receipt.js";
import { startupRecoveryParkedReceiptFile } from "../daemon/startup-recovery.js";

if (process.platform === "win32") skipSuite("desktop-command-line smoke: POSIX launchers only");

const installer = readFileSync(fileURLToPath(new URL("../../install.sh", import.meta.url)), "utf8");
const take = (name: string) => {
  const body = new RegExp(`^${name}\\(\\) \\{\\n[\\s\\S]*?\\n\\}\\n`, "m").exec(installer)?.[0];
  assert.ok(body, `install.sh defines ${name}`);
  return body;
};
// The launcher comes from the shipped installer's own function, not a restated copy.
const writeLauncherScript = `${take("shquote")}${take("write_launcher")}write_launcher\n`;

const adoptDefault = (dir: string, app: string, service: Parameters<typeof adoptLauncher>[2]) => adoptLauncher(join(dir, ".local", "bin", "cotal"), app, service);
const lit = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
const appWrapper = (app: string, kept: string) => `#!/bin/sh\n# Cotal app command\n# Runs the app's command while the app is installed, and the launcher it replaced otherwise.\nif [ -x ${lit(app)} ]; then exec ${lit(app)} "$@"; fi\nexec ${lit(kept)} "$@"\n`;
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "dcl-")));
let cases = 0;
try {
  const app = join(root, "usr-lib-Cotal", "bin", "cotal");
  mkdirSync(join(root, "usr-lib-Cotal", "bin"), { recursive: true });
  writeFileSync(app, "#!/bin/sh\n", { mode: 0o755 });

  const home = (name: string, installDir?: string) => {
    const dir = join(root, name);
    mkdirSync(join(dir, ".local", "bin"), { recursive: true });
    if (installDir !== undefined) {
      execFileSync("/bin/sh", ["-c", writeLauncherScript], { env: { PATH: process.env.PATH, INSTALL_DIR: installDir, BIN_DIR: join(dir, ".local", "bin") } });
    }
    return dir;
  };

  {
    const dir = home("none");
    assert.deepEqual(adoptDefault(dir, app, undefined), { state: "app" });
    cases++;
  }
  {
    const copy = join(root, "moved-share", "cotal");
    const dir = home("moved", copy);
    const launcher = join(dir, ".local", "bin", "cotal");
    assert.equal(installerRoot(launcher), copy);
    // A person's edit to the generated launcher survives in the kept copy.
    writeFileSync(launcher, `${readFileSync(launcher, "utf8")}export ADA_EDIT=1\n`);
    const edited = readFileSync(launcher, "utf8");
    const result = adoptDefault(dir, app, { entry: join(root, "elsewhere", "dist", "cotal.js") });
    assert.equal(result.state, "moved");
    assert.ok(lstatSync(launcher).isFile() && !lstatSync(launcher).isSymbolicLink());
    const kept = (result as { kept: string }).kept;
    assert.equal(readFileSync(launcher, "utf8"), appWrapper(app, kept), "the launcher is the app's command with a fallback to the kept copy");
    assert.equal(readFileSync(kept, "utf8"), edited, "the replaced launcher is kept, edits and all");
    assert.deepEqual(readdirSync(join(dir, ".local", "bin")).sort(), ["cotal", kept.split("/").pop()!].sort(), "only the kept copy is left beside it");
    assert.deepEqual(adoptDefault(dir, app, undefined), { state: "app" }, "a moved launcher is the app's");
    cases++;
  }
  {
    const copy = join(root, "service-share", "cotal");
    const dir = home("service", copy);
    const launcher = join(dir, ".local", "bin", "cotal");
    const before = readFileSync(launcher, "utf8");
    assert.deepEqual(adoptDefault(dir, app, { entry: join(copy, "lib", "node_modules", "cotal-ai", "dist", "cotal.js") }), { state: "service-runs-from-copy", launcher });
    assert.equal(readFileSync(launcher, "utf8"), before, "the launcher stays while the service runs from that copy");
    cases++;
  }
  {
    const copy = join(root, "Ada's share", "cotal");
    const dir = home("quoted", copy);
    assert.equal(installerRoot(join(dir, ".local", "bin", "cotal")), copy);
    cases++;
  }
  {
    const dir = home("npm");
    const npmEntry = join(root, "npm", "lib", "node_modules", "cotal-ai", "dist", "cotal.js");
    mkdirSync(join(root, "npm", "lib", "node_modules", "cotal-ai", "dist"), { recursive: true });
    writeFileSync(npmEntry, "");
    symlinkSync(npmEntry, join(dir, ".local", "bin", "cotal"));
    assert.deepEqual(adoptDefault(dir, app, undefined), { state: "app" });
    assert.equal(readlinkSync(join(dir, ".local", "bin", "cotal")), npmEntry, "a launcher this installer did not write is left alone");
    cases++;
  }
  /** npm's own layout: <prefix>/bin/cotal, a link to ../lib/node_modules/cotal-ai/dist/<program>, with the package's own manifest. */
  const npmPrefix = (name: string, program = "cotal-npm", manifest: Record<string, unknown> = { name: "cotal-ai", bin: { cotal: "./dist/cotal.js" } }) => {
    const prefix = join(root, name), dist = join(prefix, "lib", "node_modules", "cotal-ai", "dist");
    mkdirSync(join(prefix, "bin"), { recursive: true, mode: 0o755 }); mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, program), "#!/bin/sh\necho npm\n", { mode: 0o755 });
    writeFileSync(join(prefix, "lib", "node_modules", "cotal-ai", "package.json"), JSON.stringify(manifest));
    symlinkSync(`../lib/node_modules/cotal-ai/dist/${program}`, join(prefix, "bin", "cotal"));
    return { prefix, launcher: join(prefix, "bin", "cotal"), program: join(dist, program) };
  };
  const forwarder = (appCommand: string, program: string) => `#!/bin/sh\n# Cotal app command\n# Runs the app's command while the app is installed, and npm's copy otherwise.\nif [ -x ${lit(appCommand)} ]; then exec ${lit(appCommand)} "$@"; fi\nexec ${lit(program)} "$@"\n`;
  for (const program of ["cotal-npm", "cotal.js"]) {
    // npm's link leads to the launcher where npm's scripts ran and to the entry where they did not: either is npm's own.
    const { launcher, prefix, program: target } = npmPrefix(`npm-${program}`, program);
    assert.equal(npmLinkProgram(launcher), target);
    const result = adoptNpmLink(launcher, app, undefined);
    assert.deepEqual(result, { state: "moved-npm", launcher, program: target });
    assert.ok(lstatSync(launcher).isFile() && !lstatSync(launcher).isSymbolicLink() && (lstatSync(launcher).mode & 0o777) === 0o755);
    assert.equal(readFileSync(launcher, "utf8"), forwarder(app, target), "the app's command first, npm's program as the fallback");
    assert.deepEqual(readdirSync(join(prefix, "bin")), ["cotal"], "nothing is kept beside it");
    assert.deepEqual(adoptNpmLink(launcher, app, undefined), { state: "app" }, "a forwarder of ours is not npm's link, so a second run changes nothing");
    cases++;
  }
  {
    // The whole walk finds it in a folder on PATH, as the window's start does, and leaves the shell installer's launchers to their own rule.
    const { prefix, launcher, program } = npmPrefix("npm-walk");
    const dir = join(root, "npm-walk-home");
    mkdirSync(join(dir, ".local", "bin"), { recursive: true });
    const done = adoptInstallerCommands(dir, app, undefined, join(prefix, "bin"));
    assert.deepEqual(done.launchers, [{ state: "moved-npm", launcher: realpathSync.native(launcher), program }]);
    assert.equal(adoptInstallerCommands(dir, app, undefined, join(prefix, "bin")).launchers.length, 0, "opened again, nothing more");
    cases++;
  }
  {
    // npm uninstall takes npm's link, and the forwarder with it: the forwarder is a file at the place of that link, and npm removes what stands there.
    const { launcher, prefix } = npmPrefix("npm-gone");
    adoptNpmLink(launcher, app, undefined);
    rmSync(launcher);
    assert.deepEqual(readdirSync(join(prefix, "bin")), [], "nothing of it is left once npm took its place away");
    cases++;
  }
  {
    // After an npm update the link is npm's again, and the next opening puts the forwarder back.
    const { launcher, prefix, program } = npmPrefix("npm-update");
    adoptNpmLink(launcher, app, undefined);
    rmSync(launcher);
    symlinkSync("../lib/node_modules/cotal-ai/dist/cotal-npm", launcher);
    assert.equal(adoptNpmLink(launcher, app, undefined).state, "moved-npm");
    assert.equal(readFileSync(launcher, "utf8"), forwarder(app, program));
    assert.deepEqual(readdirSync(join(prefix, "bin")), ["cotal"]);
    cases++;
  }
  {
    // While the app is gone the same command runs npm's copy, without a step.
    const { launcher, program } = npmPrefix("npm-app-gone");
    adoptNpmLink(launcher, app, undefined);
    const gone = join(root, "app-moved-away");
    renameSync(join(root, "usr-lib-Cotal"), gone);
    try {
      const run = spawnSync("/bin/sh", [launcher], { encoding: "utf8" });
      assert.equal(run.stdout, "npm\n", "npm's program ran");
      assert.equal(readFileSync(launcher, "utf8"), forwarder(app, program));
    } finally { renameSync(gone, join(root, "usr-lib-Cotal")); }
    assert.equal(spawnSync("/bin/sh", [launcher], { encoding: "utf8" }).stdout, "", "with the app there again, the app's command runs (it prints nothing here)");
    cases++;
  }
  {
    // Everything that is not npm's own link for cotal-ai is left, and says nothing.
    const other = join(root, "npm-other");
    mkdirSync(join(other, "bin"), { recursive: true });
    symlinkSync(app, join(other, "bin", "cotal"));
    assert.deepEqual(adoptNpmLink(join(other, "bin", "cotal"), app, undefined), { state: "app" }, "a link to somewhere else");
    const named = npmPrefix("npm-named", "cotal-npm", { name: "not-cotal", bin: { cotal: "./dist/cotal.js" } });
    assert.deepEqual(adoptNpmLink(named.launcher, app, undefined), { state: "app" }, "a package that is not cotal-ai");
    const bin = npmPrefix("npm-bin", "cotal-npm", { name: "cotal-ai", bin: { cotal: "./other.js" } });
    assert.deepEqual(adoptNpmLink(bin.launcher, app, undefined), { state: "app" }, "a package whose cotal is another file");
    const loose = npmPrefix("npm-loose");
    rmSync(loose.program);
    assert.deepEqual(adoptNpmLink(loose.launcher, app, undefined), { state: "app" }, "a link that leads nowhere");
    assert.ok(lstatSync(loose.launcher).isSymbolicLink());
    const odd = npmPrefix("npm-odd");
    chmodSync(join(odd.prefix, "bin"), 0o777);
    assert.deepEqual(adoptNpmLink(odd.launcher, app, undefined), { state: "app" }, "a folder that anybody may write");
    chmodSync(join(odd.prefix, "bin"), 0o755);
    if (process.getuid?.() !== 0) {
      const closed = npmPrefix("npm-closed");
      chmodSync(join(closed.prefix, "bin"), 0o555);
      try { assert.deepEqual(adoptNpmLink(closed.launcher, app, undefined), { state: "app" }, "a folder this account can't write"); } finally { chmodSync(join(closed.prefix, "bin"), 0o755); }
    }
    cases++;
  }
  {
    // The service runs from npm's copy, or its record is mid-change: the link stays.
    const { launcher, prefix } = npmPrefix("npm-service");
    const entry = join(prefix, "lib", "node_modules", "cotal-ai", "dist", "cotal.js");
    assert.deepEqual(adoptNpmLink(launcher, app, { entry }), { state: "service-runs-from-copy", launcher });
    assert.deepEqual(adoptNpmLink(launcher, app, { busy: true }), { state: "service-busy", launcher });
    assert.ok(lstatSync(launcher).isSymbolicLink(), "both leave npm's link alone");
    assert.equal(adoptNpmLink(launcher, app, { entry: join(root, "elsewhere", "dist", "cotal.js") }).state, "moved-npm", "a service from another copy does not keep it");
    cases++;
  }
  {
    // A service record that is mid-change (here a receipt parked by startup recovery) decides nothing.
    const state = join(root, "busy-state");
    mkdirSync(state);
    writeFileSync(startupRecoveryParkedReceiptFile({ state }), "{}");
    const service = observeService({ state });
    assert.deepEqual(service, { busy: true });
    assert.deepEqual(readdirSync(state), ["service-startup-recovery.json"], "observing the service changes nothing");
    const dir = home("busy", join(root, "busy-share", "cotal"));
    const launcher = join(dir, ".local", "bin", "cotal");
    const before = readFileSync(launcher, "utf8");
    assert.deepEqual(adoptDefault(dir, app, service), { state: "service-busy", launcher });
    assert.equal(readFileSync(launcher, "utf8"), before);
    cases++;
  }
  {
    // The installer recorded its folder through a symlink, and the service entry names a path that
    // does not exist yet: both sides resolve the same way, so the service still counts as the copy's.
    mkdirSync(join(root, "physical", "cotal"), { recursive: true });
    symlinkSync(join(root, "physical"), join(root, "alias"));
    const copy = join(root, "alias", "cotal");
    const dir = home("alias", copy);
    const launcher = join(dir, ".local", "bin", "cotal");
    assert.deepEqual(adoptDefault(dir, app, { entry: join(copy, "lib", "missing", "cotal.js") }), { state: "service-runs-from-copy", launcher });
    assert.deepEqual(adoptDefault(dir, app, { entry: join(root, "physical", "cotal", "lib", "missing", "cotal.js") }), { state: "service-runs-from-copy", launcher });
    cases++;
  }
  {
    // The recorded unit is read without systemd and checked against the digest the install recorded:
    // a unit edited on disk (which the running service may not have loaded) decides nothing.
    const state = join(root, "unit-state");
    mkdirSync(state);
    const unitPath = join(root, "cotal-daemon.service");
    const entry = join(root, "shell-share", "cotal", "lib", "node_modules", "cotal-ai", "dist", "cotal.js");
    const source = `[Service]\nExecStart="/usr/bin/node" "${entry}" daemon serve\n`;
    writeFileSync(unitPath, source, { mode: 0o600 }); // installed units are private
    writeFileSync(unitReceiptFile({ state }), JSON.stringify({ v: 1, mechanism: "systemd-user", unit: "cotal-daemon.service", unitPath, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: "2026-12-03T00:00:00.000Z" }));
    assert.deepEqual(observeService({ state }), { entry });
    writeFileSync(unitPath, source.replace(entry, "/usr/lib/Cotal/runtime/dist/cotal.js"));
    assert.deepEqual(observeService({ state }), { busy: true }, "an edited unit is not believed");
    cases++;
  }
  if (process.platform === "linux") {
    // The app's command must be a file that can run before any launcher is touched.
    const runtime = join(root, "pkg", "runtime");
    mkdirSync(runtime, { recursive: true });
    mkdirSync(join(root, "pkg", "bin"));
    writeFileSync(join(runtime, "desktop-runtime.json"), "{}");
    writeFileSync(join(root, "pkg", "bin", "cotal"), "#!/bin/sh\n", { mode: 0o644 });
    assert.throws(() => linuxAppCommand(runtime), /can't run/);
    execFileSync("chmod", ["0755", join(root, "pkg", "bin", "cotal")]);
    assert.equal(linuxAppCommand(runtime), join(root, "pkg", "bin", "cotal"));
    cases++;
  }
  {
    // A launcher the installer wrote to a COTAL_BIN_DIR folder on PATH is moved too; the same folder
    // named twice is handled once, and folders that do not exist are skipped.
    const dir = home("custom");
    const custom = join(root, "custom-bin");
    mkdirSync(custom);
    execFileSync("/bin/sh", ["-c", writeLauncherScript], { env: { PATH: process.env.PATH, INSTALL_DIR: join(root, "custom-share", "cotal"), BIN_DIR: custom } });
    const result = adoptInstallerCommands(dir, app, undefined, `${custom}:relative:${join(root, "missing")}:${custom}/:/usr/bin`);
    assert.equal(result.launchers.length, 1);
    assert.equal(result.launchers[0]!.state, "moved");
    assert.equal(readFileSync(join(custom, "cotal"), "utf8"), appWrapper(app, (result.launchers[0] as { kept: string }).kept));
    assert.deepEqual(adoptInstallerCommands(dir, app, undefined, custom), { launchers: [] }, "nothing left to move");
    cases++;
  }
  {
    // PATH names folders the way the kernel resolves them: `link/../bin` is the parent of where the
    // link leads. A folder this user cannot search is skipped rather than stopping the move.
    const dir = home("kernel");
    mkdirSync(join(root, "deep", "target"), { recursive: true });
    mkdirSync(join(root, "deep", "bin"));
    mkdirSync(join(root, "bin"));
    symlinkSync(join(root, "deep", "target"), join(root, "link"));
    execFileSync("/bin/sh", ["-c", writeLauncherScript], { env: { PATH: process.env.PATH, INSTALL_DIR: join(root, "kernel-share", "cotal"), BIN_DIR: join(root, "deep", "bin") } });
    writeFileSync(join(root, "bin", "cotal"), "#!/bin/sh\n# Cotal launcher, written by https://get.cotal.ai\nCOTAL_ROOT='/decoy'\n");
    const locked = join(root, "locked");
    mkdirSync(join(locked, "bin"), { recursive: true });
    execFileSync("chmod", ["000", locked]);
    try {
      // Root searches a mode-000 folder anyway, so the refused-folder entries only mean something unprivileged.
      const privileged = process.getuid?.() === 0;
      if (privileged) console.log("desktop-command-line smoke: running as root, so the unsearchable-folder entries are left out");
      const result = adoptInstallerCommands(dir, app, undefined, `${privileged ? "" : `${join(locked, "bin")}:${locked}/../bin:`}${root}/link/../bin`);
      assert.deepEqual(result.launchers.map(item => item.state === "app" ? "" : item.launcher), [join(root, "deep", "bin", "cotal")]);
      assert.ok(readFileSync(join(root, "deep", "bin", "cotal"), "utf8").startsWith("#!/bin/sh\n# Cotal app command\n"));
      assert.ok(lstatSync(join(root, "bin", "cotal")).isFile(), "neither a lexically tidied folder nor one the kernel refuses is touched");
    } finally { execFileSync("chmod", ["700", locked]); }
    cases++;
  }
  for (const previous of ["fresh", "old macOS wrapper"] as const) {
    // The wrapper runs the app's command while the app is there and the replaced launcher after it is
    // gone, each through exec, so the command's own exit code and output come through unchanged.
    const installDir = join(root, previous, "run-share", "cotal");
    mkdirSync(join(installDir, "bin"), { recursive: true });
    writeFileSync(join(installDir, "bin", "cotal"), "#!/bin/sh\necho \"shell installation $*\"\nexit 7\n", { mode: 0o755 });
    mkdirSync(join(installDir, "nodebin"), { recursive: true });
    writeFileSync(join(installDir, "nodebin", "node"), "#!/bin/sh\n", { mode: 0o755 });
    const runApp = join(root, previous, "run-app", "bin", "cotal");
    mkdirSync(join(root, previous, "run-app", "bin"), { recursive: true });
    writeFileSync(runApp, "#!/bin/sh\necho \"app $*\"\nexit 3\n", { mode: 0o755 });
    const dir = home(`run-${previous}`, installDir);
    const launcher = join(dir, ".local", "bin", "cotal");
    if (previous === "old macOS wrapper") {
      const kept = join(dir, ".local", "bin", ".cotal-before-app.4242.0123456789ab");
      const old = `#!/bin/sh\n# Cotal app command\nexec ${lit(runApp)} "$@"\n`;
      writeFileSync(kept, readFileSync(launcher), { mode: 0o755 });
      writeFileSync(launcher, `${old}# local edit\n`);
      assert.deepEqual(adoptDefault(dir, runApp, undefined), { state: "app" });
      assert.equal(readFileSync(launcher, "utf8"), `${old}# local edit\n`);
      writeFileSync(launcher, old);
      const other = join(dir, ".local", "bin", ".cotal-before-app.4242.abcdef012345");
      writeFileSync(other, readFileSync(kept), { mode: 0o755 });
      assert.deepEqual(adoptDefault(dir, runApp, undefined), { state: "app" });
      assert.equal(readFileSync(launcher, "utf8"), old);
      rmSync(other);
    }
    assert.equal(adoptDefault(dir, runApp, undefined).state, "moved");
    // The shell installer, run again while the app is installed, knows this launcher as the app's own.
    const installerKnows = () => spawnSync("/bin/sh", ["-c", `${take("shquote")}${take("desktop_launcher_text")}${take("desktop_fallback_text")}${take("is_desktop_launcher")}is_desktop_launcher "$APP"\n`],
      { env: { PATH: process.env.PATH, BIN_DIR: dirname(launcher), OS: process.platform === "darwin" ? "darwin" : "linux", APP: runApp }, encoding: "utf8" });
    const known = installerKnows();
    assert.deepEqual([known.status, known.stderr], [0, ""], "the shell installer finds the app's own launcher");
    const own = readFileSync(launcher);
    writeFileSync(launcher, `${own}# local edit\n`);
    assert.equal(installerKnows().status, 1, "an edited launcher is not the app's own");
    writeFileSync(launcher, own);
    const run = () => spawnSync(launcher, ["--version"], { encoding: "utf8" });
    const present = run();
    assert.deepEqual([present.status, present.stdout], [3, "app --version\n"], "with the app present its command runs, with its own exit code");
    rmSync(join(root, previous, "run-app"), { recursive: true });
    const gone = run();
    assert.deepEqual([gone.status, gone.stdout], [7, "shell installation --version\n"], "with the app gone the shell installation runs again, with its own exit code");
    cases++;
  }
  {
    // The app was the first install: there is no launcher to move, so nothing is written and nothing falls back.
    const dir = home("first");
    assert.deepEqual(adoptDefault(dir, app, undefined), { state: "app" });
    assert.deepEqual(readdirSync(join(dir, ".local", "bin")), [], "nothing is created where there was no launcher");
    cases++;
  }
  {
    // A home an earlier release already moved: a symlink to the app's command with the replaced launcher
    // kept beside it. The next adoption turns the link into the wrapper and leaves the kept copy as it was.
    const copy = join(root, "old-share", "cotal");
    const dir = home("old", copy);
    const launcher = join(dir, ".local", "bin", "cotal");
    const original = readFileSync(launcher, "utf8");
    const keptName = ".cotal-before-app.4242.0123456789ab";
    const kept = join(dir, ".local", "bin", keptName);
    writeFileSync(kept, original, { mode: 0o755 });
    rmSync(launcher);
    symlinkSync(app, launcher);
    const result = adoptDefault(dir, app, undefined);
    assert.deepEqual(result, { state: "moved", launcher, kept });
    assert.ok(!lstatSync(launcher).isSymbolicLink());
    assert.equal(readFileSync(launcher, "utf8"), appWrapper(app, kept), "the old symlink form became the wrapper");
    assert.equal(readFileSync(kept, "utf8"), original, "the kept copy is untouched");
    assert.deepEqual(readdirSync(join(dir, ".local", "bin")).sort(), ["cotal", keptName].sort(), "nothing else was left behind");
    assert.deepEqual(adoptDefault(dir, app, undefined), { state: "app" }, "a converted launcher is the app's");
    cases++;
  }
  {
    // The kept copy of an old symlink is accepted only by its exact shape: two candidates, a kept file that
    // is not an installer launcher, or a link to some other command all leave the launcher exactly as it is.
    const copy = join(root, "amb-share", "cotal");
    const dir = home("ambiguous", copy);
    const bin = join(dir, ".local", "bin");
    const launcher = join(bin, "cotal");
    const original = readFileSync(launcher, "utf8");
    rmSync(launcher);
    symlinkSync(app, launcher);
    writeFileSync(join(bin, ".cotal-before-app.1.aaaaaaaaaaaa"), original);
    writeFileSync(join(bin, ".cotal-before-app.2.bbbbbbbbbbbb"), original);
    assert.deepEqual(adoptDefault(dir, app, undefined), { state: "app" }, "two kept launchers: none is chosen");
    assert.equal(readlinkSync(launcher), app);
    rmSync(join(bin, ".cotal-before-app.2.bbbbbbbbbbbb"));
    writeFileSync(join(bin, ".cotal-before-app.1.aaaaaaaaaaaa"), "#!/bin/sh\necho not the installer\n");
    assert.deepEqual(adoptDefault(dir, app, undefined), { state: "app" }, "a kept file that is not an installer launcher is not used");
    rmSync(join(bin, ".cotal-before-app.1.aaaaaaaaaaaa"));
    writeFileSync(join(bin, ".cotal-before-app.1.aaaaaaaaaaaa"), original);
    rmSync(launcher);
    symlinkSync(join(root, "elsewhere-cotal"), launcher);
    assert.deepEqual(adoptDefault(dir, app, undefined), { state: "app" }, "a link to some other command is left alone");
    assert.equal(readlinkSync(launcher), join(root, "elsewhere-cotal"));
    cases++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
assert.equal(cases, process.platform === "linux" ? 24 : 23);
console.log(`desktop-command-line smoke: ${cases} cases passed`);
