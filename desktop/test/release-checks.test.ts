import assert from "node:assert/strict";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Release checks must refuse when what they claim to check did not happen.
const desktop = fileURLToPath(new URL("..", import.meta.url));
const script = (name: string) => join(desktop, "scripts", name);
const has = (command: string, args: string[]) => spawnSync(command, args, { stdio: "ignore" }).status === 0;
const hosted = process.env.RUNNER_ENVIRONMENT === "github-hosted";

function file(path: string, size = 1) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "");
  truncateSync(path, size);
}

function sizeCheck(archiveBytes: number, runtimeBytes = 1, shellBytes = 1, updaterKey = "") {
  const native = mkdtempSync(join(tmpdir(), "bundle-size-"));
  try {
    const bundle = join(native, "target", "release", "bundle");
    file(join(bundle, "deb", "cotal", "data", "usr/bin/cotal-desktop"), shellBytes);
    file(join(bundle, "deb", "cotal", "data", "usr/bin/cotal-node"));
    file(join(bundle, "deb", "cotal", "data", "usr/lib/Cotal/runtime/cotal.js"), runtimeBytes);
    file(join(bundle, "macos", "Cotal.app", "Contents/MacOS/cotal-desktop"), shellBytes);
    file(join(bundle, "macos", "Cotal.app", "Contents/MacOS/cotal-node"));
    file(join(bundle, "macos", "Cotal.app", "Contents/Resources/runtime/cotal.js"), runtimeBytes);
    file(join(native, "binaries", `node-${process.arch === "arm64" ? "aarch64" : "x86_64"}-pc-windows-msvc.exe`));
    file(join(native, "target", "release", "cotal-desktop.exe"), shellBytes);
    file(join(native, "runtime", "cotal.js"), runtimeBytes);
    file(join(bundle, "deb", "cotal_9.9.9_amd64.deb"));
    file(join(bundle, "macos", "Cotal.app.tar.gz"), archiveBytes);
    return spawnSync(process.execPath, [script("check-bundle-size.mjs")], { env: { ...process.env, COTAL_DESKTOP_NATIVE_DIR: native, COTAL_UPDATER_PUBLIC_KEY: updaterKey }, encoding: "utf8" });
  } finally { rmSync(native, { recursive: true, force: true }); }
}

test("the size check measures the macOS update archive against the download ceiling", () => {
  const over = sizeCheck(80_000_000);
  assert.equal(over.status, 1, over.stdout);
  assert.match(over.stderr, /installer macos\/Cotal\.app\.tar\.gz size 80\.00 MB exceeds ceiling 75 MB/);
  const under = sizeCheck(1_000_000);
  assert.equal(under.status, 0, under.stderr);
  assert.match(under.stdout, /1\.00 MB {2}macos\/Cotal\.app\.tar\.gz \[ceiling: 75 MB\]/);
});

test("a build without the updater has a lower ceiling for the shell, so its growth shows before a tag", () => {
  const cases: [number, string, number, string?][] = [[15_900_000, "", 0], [16_100_000, "", 1, "16.10 MB exceeds ceiling 16 MB"], [19_900_000, "key", 0], [20_100_000, "key", 1, "20.10 MB exceeds ceiling 20 MB"]];
  for (const [bytes, key, status, refusal] of cases) {
    const checked = sizeCheck(1_000_000, 1, bytes, key);
    assert.equal(checked.status, status, checked.stdout + checked.stderr);
    if (refusal) assert.ok(checked.stderr.includes(`Tauri shell size ${refusal}`), checked.stderr);
  }
});

test("the Linux installed size is reported and does not fail the check", () => {
  // 240 MB is over both installed ceilings, 220 MB of files and 235 MB in 4K blocks.
  const over = sizeCheck(1_000_000, 240_000_000);
  if (process.platform === "linux") {
    assert.equal(over.status, 0, over.stderr);
    assert.match(over.stdout, /Installed total: +240\.00 MB \(4K-allocated: +240\.0[01] MB, 3 files\) \[reported, no ceiling\]/);
    assert.match(over.stdout, /PASS desktop bundle size is within all stated budgets/);
  } else {
    assert.equal(over.status, 1, over.stdout);
    assert.match(over.stderr, /installed file size 240\.00 MB exceeds ceiling 220 MB/);
    assert.match(over.stderr, /installed 4K-allocated size 240\.0[01] MB exceeds ceiling 235 MB/);
  }
});

test("the Linux size check still refuses an installer over the download ceiling", { skip: process.platform !== "linux" ? "Linux only" : false }, () => {
  const over = sizeCheck(80_000_000, 240_000_000);
  assert.equal(over.status, 1, over.stdout);
  assert.match(over.stderr, /installer macos\/Cotal\.app\.tar\.gz size 80\.00 MB exceeds ceiling 75 MB/);
  assert.doesNotMatch(over.stderr, /installed/);
});

const debCell = (failAt: string) => spawnSync("docker", [
  "run", "--rm", "--network", "none", "-e", `FAIL_AT=${failAt}`,
  "-v", `${join(desktop, "scripts")}:/scripts:ro`,
  "-v", `${join(desktop, "src-tauri", "installers", "command-line")}:/installers:ro`,
  "-v", `${join(desktop, "test", "deb-reinstall-failure.sh")}:/cell.sh:ro`,
  "ubuntu:24.04", "bash", "/cell.sh",
], { encoding: "utf8" });

test("the deb command-line check stops when the update reinstall fails", {
  skip: process.platform !== "linux" || !has("docker", ["info"]) ? "needs Linux with docker" : false, timeout: 600_000,
}, () => {
  const failed = debCell("2");
  assert.equal(failed.status, 100, failed.stdout + failed.stderr);
  assert.match(failed.stdout, /== update to cotal_9\.9\.9_all\.deb\nE: Could not get lock [^\n]*\ncheck exit 100\n$/);
  assert.doesNotMatch(failed.stdout, /after update/);
  const clean = debCell("none");
  assert.equal(clean.status, 0, clean.stdout + clean.stderr);
  assert.match(clean.stdout, /17\/17 checks passed\ncheck exit 0\n$/);
});

const NATIVE_TESTS: Record<string, string[]> = {
  "updater::disabled_tests": ["no_key_commands_cannot_produce_a_candidate_or_download"],
  "app_activity::tests": ["admission_blocks_new_work_and_drains_existing_requests", "remembered_quit_wins_but_download_has_no_admission", "contained_listing_does_not_hold_explicit_update_admission", "ownership_observation_requires_containment_on_windows", "automatic_update_drains_listing_without_cancelling_it", "unconfirmed_read_exit_blocks_only_until_confirmed"],
  "update_receipt::tests": ["result_is_consumed_once_and_bad_result_moved_aside", "a_current_check_retires_failed_result_but_not_success", "windows_setup_result_reconciles_installed_and_refused_receipts", "active_agents_reason_blocks_automatic_handoff_when_agents_run_or_are_unreadable"],
};
const pwsh = process.platform === "win32" ? "powershell" : "pwsh";

function shim(dir: string, name: string, body: string) {
  writeFileSync(join(dir, `${name}.mjs`), body);
  if (process.platform === "win32") writeFileSync(join(dir, `${name}.cmd`), `@"${process.execPath}" "${join(dir, `${name}.mjs`)}" %*\r\n`);
  else writeFileSync(join(dir, name), `#!/bin/sh\nexec "${process.execPath}" "${join(dir, `${name}.mjs`)}" "$@"\n`, { mode: 0o755 });
}

// Cargo prints one "test <path> ... ok" line per passed test; `reported` is what the stand-in prints per filter.
function nativeProof(reported: Record<string, string[]>) {
  const root = mkdtempSync(join(tmpdir(), "updater-native-"));
  try {
    const bin = join(root, "bin");
    mkdirSync(bin);
    shim(bin, "pnpm", `import { writeFileSync } from "node:fs"; const a = process.argv; const i = a.indexOf("--write-keys"); if (i > 0) { writeFileSync(a[i + 1], "key"); writeFileSync(a[i + 1] + ".pub", "public"); }\n`);
    shim(bin, "cargo", `const lines = ${JSON.stringify(reported)}[process.argv.at(-1)] ?? []; console.log("\\nrunning " + lines.length + " tests"); for (const l of lines) console.log("test " + l + " ... ok"); console.log("\\ntest result: ok. " + lines.length + " passed; 0 failed; 0 ignored; 0 measured; 40 filtered out; finished in 0.00s\\n");\n`);
    const command = `try { & '${script("check-updater-native.ps1").replaceAll("'", "''")}' } catch { [Console]::Out.WriteLine('REFUSED: ' + $_.Exception.Message); exit 1 }`;
    const env = { ...process.env, PATH: bin + delimiter + process.env.PATH, RUNNER_TEMP: root, GITHUB_ACTIONS: "true", RUNNER_ENVIRONMENT: "github-hosted", RUNNER_OS: process.platform === "win32" ? "Windows" : "Linux", GITHUB_SHA: "test" };
    const run = spawnSync(pwsh, ["-NoProfile", "-NonInteractive", "-Command", command], { cwd: root, env, encoding: "utf8" });
    return { ...run, wrote: existsSync(join(root, "desktop-updater-native", "result.json")) };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const named = (filter: string, names: string[]) => names.map((name) => `${filter}::${name}`);
const all = () => Object.fromEntries(Object.entries(NATIVE_TESTS).map(([filter, names]) => [filter, named(filter, names)]));

test("the native updater proof needs every expected test to pass by name", {
  skip: has(pwsh, ["-NoProfile", "-Command", "exit 0"]) ? false : `needs ${pwsh}`, timeout: 120_000,
}, () => {
  const expectRefusal = (reported: Record<string, string[]>, missing: string) => {
    const run = nativeProof(reported);
    assert.equal(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, new RegExp(`REFUSED: Native test ${missing.replaceAll(":", "\\:")} did not pass\\. See `));
    assert.equal(run.wrote, false);
  };
  const updater = "updater::disabled_tests::no_key_commands_cannot_produce_a_candidate_or_download";
  expectRefusal({}, updater);
  expectRefusal({ ...all(), "updater::disabled_tests": ["updater::disabled_tests_legacy::no_key_commands_cannot_produce_a_candidate_or_download"] }, updater);
  expectRefusal({ ...all(), "update_receipt::tests": all()["update_receipt::tests"].slice(0, 3) }, "update_receipt::tests::active_agents_reason_blocks_automatic_handoff_when_agents_run_or_are_unreadable");
  const passed = nativeProof(all());
  assert.equal(passed.status, 0, passed.stdout + passed.stderr);
  assert.equal(passed.wrote, true);
});

// Places real shortcuts in the runner's profile, so it runs only on a disposable hosted Windows runner.
test("the Windows shortcut proof needs one Start menu and one desktop shortcut", {
  skip: process.platform === "win32" && hosted ? false : "needs a disposable hosted Windows runner", timeout: 120_000,
}, () => {
  for (const shortcutCase of ["A", "B", "C", "D", "E", "NsisControl", "MsiControl"]) {
    const run = spawnSync("powershell", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", join(desktop, "test", "shortcut-places.ps1"), "-Script", script("check-presence-windows.ps1"), "-Case", shortcutCase], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, new RegExp(`CASE ${shortcutCase} PASS`));
  }
});
