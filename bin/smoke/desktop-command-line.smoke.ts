/** The app moves the shell installer's `cotal` launcher onto its own command (one Cotal per computer). */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { adoptInstallerCommand, installerRoot, observeService } from "../daemon/desktop-command-line.js";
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
    assert.deepEqual(adoptInstallerCommand(dir, app, undefined), { state: "app" });
    cases++;
  }
  {
    const copy = join(root, "moved-share", "cotal");
    const dir = home("moved", copy);
    const launcher = join(dir, ".local", "bin", "cotal");
    assert.equal(installerRoot(launcher), copy);
    assert.deepEqual(adoptInstallerCommand(dir, app, { entry: join(root, "elsewhere", "dist", "cotal.js") }), { state: "moved", launcher });
    assert.ok(lstatSync(launcher).isSymbolicLink());
    assert.equal(readlinkSync(launcher), app);
    assert.deepEqual(readdirSync(join(dir, ".local", "bin")), ["cotal"], "no staged file is left behind");
    assert.deepEqual(adoptInstallerCommand(dir, app, undefined), { state: "app" }, "a moved launcher is the app's");
    cases++;
  }
  {
    const copy = join(root, "service-share", "cotal");
    const dir = home("service", copy);
    const launcher = join(dir, ".local", "bin", "cotal");
    const before = readFileSync(launcher, "utf8");
    assert.deepEqual(adoptInstallerCommand(dir, app, { entry: join(copy, "lib", "node_modules", "cotal-ai", "dist", "cotal.js") }), { state: "service-runs-from-copy", launcher });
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
    assert.deepEqual(adoptInstallerCommand(dir, app, undefined), { state: "app" });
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
    assert.deepEqual(adoptInstallerCommand(dir, app, service), { state: "service-busy", launcher });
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
    assert.deepEqual(adoptInstallerCommand(dir, app, { entry: join(copy, "lib", "missing", "cotal.js") }), { state: "service-runs-from-copy", launcher });
    assert.deepEqual(adoptInstallerCommand(dir, app, { entry: join(root, "physical", "cotal", "lib", "missing", "cotal.js") }), { state: "service-runs-from-copy", launcher });
    cases++;
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
assert.equal(cases, 7);
console.log(`desktop-command-line smoke: ${cases} cases passed`);
