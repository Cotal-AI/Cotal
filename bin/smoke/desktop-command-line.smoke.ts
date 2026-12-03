/** The app moves the shell installer's `cotal` launcher onto its own command (one Cotal per computer). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { createHash } from "node:crypto";
import { adoptInstallerCommands, adoptLauncher, installerRoot, linuxAppCommand, observeService } from "../daemon/desktop-command-line.js";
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
const root = mkdtempSync(join(tmpdir(), "dcl-"));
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
    assert.ok(lstatSync(launcher).isSymbolicLink());
    assert.equal(readlinkSync(launcher), app);
    const kept = (result as { kept: string }).kept;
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
  {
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
    assert.equal(readlinkSync(join(custom, "cotal")), app);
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
      assert.equal(readlinkSync(join(root, "deep", "bin", "cotal")), app);
      assert.ok(lstatSync(join(root, "bin", "cotal")).isFile(), "neither a lexically tidied folder nor one the kernel refuses is touched");
    } finally { execFileSync("chmod", ["700", locked]); }
    cases++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
assert.equal(cases, 11);
console.log(`desktop-command-line smoke: ${cases} cases passed`);
