/**
 * Global-install offer smoke (no real install, no network) — run with: pnpm smoke:install
 *
 * Drives the real `offerGlobalInstall` from setup.ts in isolation with a stand-in npm launcher and
 * a throwaway prefix so an install cannot touch the real global installation. It
 * proves the gate (npx + no global `cotal`) and that a failed install is handled gracefully (the
 * feature is best-effort and must never throw / abort setup).
 */
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { isCommandFailure, retainConnectorConfig } from "@cotal-ai/workspace";
import { daemonArgv, displayCmd, isNpx, isPnpmDlx, cotalOnPath, selfArgv, verifiedCotalExecutables } from "../src/lib/self-exec.js";
import { renderSystemdServiceUnit } from "../src/lib/service-systemd-unit.js";
import { renderLaunchdServiceUnit } from "../src/lib/service-launchd-unit.js";
import { assertPrivateSystemdGeneration } from "../src/lib/service-private-seed.js";
import { offerGlobalInstall } from "../src/commands/setup.js";

let failures = 0;
function check(label: string, cond: boolean): void {
  console.log(`${cond ? "✓" : "✗"} ${label}`);
  if (!cond) failures++;
}

// Belt-and-suspenders: even if the gate let an install through, point npm at a dead registry and a
// throwaway prefix so it fails fast and never writes to the real global location.
const prefix = mkdtempSync(join(tmpdir(), "cotal-install-smoke-"));
process.env.npm_config_prefix = prefix;
process.env.npm_config_registry = "http://127.0.0.1:9"; // unreachable → fast fail
process.env.npm_config_fetch_retries = "0";
process.env.npm_config_fetch_timeout = "2000";
// Make the PATH scan deterministic: a temp dir with no `cotal`, so cotalOnPath() is false.
process.env.PATH = prefix;
// The version probes spawn candidate executables. Never hand those children credentials inherited
// from a managed agent session.
const cleanEnv: NodeJS.ProcessEnv = { ...process.env };
for (const key of Object.keys(cleanEnv)) if (key.startsWith("COTAL_")) delete cleanEnv[key];

const realArgv1 = process.argv[1];
const setArgv = (p: string) => (process.argv[1] = p);

// 1) Gate closed: a normal (non-npx) invocation must no-op (return immediately, no install).
setArgv("/Users/x/repo/bin/cotal.ts");
check("not-npx ⇒ isNpx() false (gate closed)", isNpx() === false);
let threw = false;
try {
  await offerGlobalInstall(false);
} catch {
  threw = true;
}
check("not-npx ⇒ offerGlobalInstall returns without throwing", !threw);

// 2) Gate open: an npx invocation with no global `cotal`, non-TTY (takes the default = install).
//    The npm fixture prints the exact install request then fails. Setup must report it and continue.
const npxPackage = join(prefix, "_npx", "abc123", "node_modules", "cotal-ai");
mkdirSync(npxPackage, { recursive: true });
writeFileSync(join(npxPackage, "package.json"), JSON.stringify({ version: "9.8.7" }));
setArgv(join(npxPackage, "dist", "cotal.js"));
check("npx ⇒ isNpx() true (gate open)", isNpx() === true);
check("cotal not resolvable on (temp) PATH ⇒ gate proceeds", cotalOnPath() === false);
threw = false;
try {
  const windows = process.platform === "win32";
  const npm = windows ? "npm.cmd" : "npm";
  const npmBin = join(prefix, "npm launcher");
  mkdirSync(npmBin);
  writeFileSync(join(npmBin, npm), windows
    ? "@echo off\r\necho npm fixture: %* 1>&2\r\nexit /b 23\r\n"
    : "#!/bin/sh\nprintf 'npm fixture: %s\\n' \"$*\" >&2\nexit 23\n", { mode: 0o755 });
  process.env.PATH = npmBin;
  const write = process.stdout.write;
  let output = "";
  process.stdout.write = ((chunk: string | Uint8Array) => { output += String(chunk); return true; }) as typeof write;
  try {
    await offerGlobalInstall(true);
  } finally {
    process.stdout.write = write;
    process.env.PATH = prefix;
  }
  check("npx setup launches npm with the versioned install and shows the failure and runnable retries",
    output.includes("npm fixture: install -g cotal-ai@9.8.7") && output.includes(`\`${npm} i -g cotal-ai\``) &&
    output.includes(windows ? "`npx.cmd -y cotal-ai`" : "`npx cotal-ai`"));
} catch (e) {
  threw = true;
  console.log(`  unexpected throw: ${(e as Error).message}`);
}
check("npx install path: failed install handled gracefully (no throw)", !threw);
check("nothing actually installed: `cotal` still not on PATH", cotalOnPath() === false);

// 3) Regression: npx prepends its own `<cache>/_npx/<hash>/node_modules/.bin` (holding a throwaway
//    `cotal`, since cotal-ai declares that bin) to PATH. That shim must NOT count as installed —
//    else `npx cotal-ai setup` skips the global-install offer and hands out `cotal …` hints the
//    user can't run once npx exits. This is the exact PATH the earlier `= prefix` reset stripped.
const cotalExe = () => (process.platform === "win32" ? "cotal.cmd" : "cotal");
function seedCotal(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const f = join(dir, cotalExe());
  writeFileSync(f, "#!/bin/sh\n");
  chmodSync(f, 0o755);
  return dir;
}
const npxBin = seedCotal(join(prefix, "_npx", "deadbeef", "node_modules", ".bin"));
const realBin = seedCotal(join(prefix, "realbin"));
const versionedBody = process.platform === "win32"
  ? "@echo off\r\necho cotal-ai 9.8.7\r\n"
  : "#!/bin/sh\nprintf '%s\\n' 'cotal-ai 9.8.7'\n";
const npxCotal = join(npxBin, cotalExe());
const realCotal = join(realBin, cotalExe());
writeFileSync(npxCotal, versionedBody);
writeFileSync(realCotal, versionedBody);
chmodSync(npxCotal, 0o755);
chmodSync(realCotal, 0o755);

process.env.PATH = npxBin; // only the ephemeral npx shim is reachable
check("npx `_npx/.../.bin/cotal` shim on PATH ⇒ cotalOnPath() ignores it (false)", cotalOnPath() === false);
check("npx display keeps its durable invocation when only the ephemeral shim is on PATH", displayCmd() === "npx cotal-ai");

process.env.PATH = [npxBin, realBin].join(delimiter); // ephemeral shim + a durable install
check("a durable `cotal` alongside the npx shim ⇒ cotalOnPath() true", cotalOnPath() === true);
check("a durable PATH executable keeps concise command suggestions", displayCmd() === cotalExe());

const recoveryHome = mkdtempSync(join(tmpdir(), "cotal-install-recovery-home-"));
const ephemeralRecovery = verifiedCotalExecutables({ ...cleanEnv, HOME: recoveryHome, PATH: npxBin });
const durableRecovery = verifiedCotalExecutables({ ...cleanEnv, HOME: recoveryHome, PATH: realBin });
check(
  "recovery probe: ignores an ephemeral npx executable but verifies the same executable at a durable path",
  ephemeralRecovery.length === 0
    && durableRecovery.length === 1
    && durableRecovery[0]?.path === realCotal
    && durableRecovery[0]?.version === "9.8.7",
);

const dlxBin = seedCotal(join(prefix, "pnpm", "dlx", "f366da99", "mwm2iwjx-ygzp", "node_modules", ".bin"));
const dlxCotal = join(dlxBin, cotalExe());
writeFileSync(dlxCotal, versionedBody);
chmodSync(dlxCotal, 0o755);
setArgv(join(prefix, "pnpm", "dlx", "f366da99", "mwm2iwjx-ygzp", "node_modules", ".pnpm", "cotal-ai@0.168.0", "node_modules", "cotal-ai", "dist", "cotal.js"));
check("pnpm dlx ⇒ isPnpmDlx() true and isNpx() false", isPnpmDlx() === true && isNpx() === false);
process.env.PATH = dlxBin;
check("pnpm dlx `pnpm/dlx/.../.bin/cotal` shim on PATH ⇒ cotalOnPath() ignores it (false)", cotalOnPath() === false);
check("pnpm dlx display keeps its durable invocation when only the ephemeral dlx shim is on PATH", displayCmd() === "pnpm dlx cotal-ai");
threw = false;
try {
  await offerGlobalInstall(false);
} catch {
  threw = true;
}
check("pnpm dlx install path: failed install handled gracefully (no throw)", !threw);
process.env.PATH = [dlxBin, realBin].join(delimiter);
check("a durable `cotal` alongside the pnpm dlx shim ⇒ cotalOnPath() true", cotalOnPath() === true);
check("a durable PATH executable alongside pnpm dlx keeps concise command suggestions", displayCmd() === cotalExe());
check("recovery probe: ignores an ephemeral pnpm dlx executable", verifiedCotalExecutables({ ...cleanEnv, HOME: recoveryHome, PATH: dlxBin }).length === 0);

process.env.PATH = prefix; // restore the deterministic no-cotal PATH

// 4) A reduced non-interactive PATH can omit the installer's default ~/.local/bin while a stale
// system cotal remains reachable. The recovery probe must still find the installer candidate, and
// must accept only a clean first-line version proof.
if (process.platform !== "win32") {
  const home = mkdtempSync(join(tmpdir(), "cotal-install-home-"));
  const userBin = seedCotal(join(home, ".local", "bin"));
  const userCotal = join(userBin, cotalExe());
  writeFileSync(userCotal, "#!/bin/sh\nprintf '%s\\n' 'cotal-ai 9.8.7'\n");
  chmodSync(userCotal, 0o755);
  const found = verifiedCotalExecutables({ ...cleanEnv, HOME: home, PATH: prefix });
  check("recovery probe: reduced PATH still finds ~/.local/bin/cotal", found.some((c) => c.path === userCotal && c.version === "9.8.7"));

  writeFileSync(userCotal, "#!/bin/sh\nprintf '%s\\n' 'wrapper noise' 'cotal-ai 9.8.7'\n");
  chmodSync(userCotal, 0o755);
  check("recovery probe: version proof must be the first output line", verifiedCotalExecutables({ ...cleanEnv, HOME: home, PATH: prefix }).length === 0);
}

// 5) #1629: `selfArgv` builds the argv every detached re-exec is spawned with, and it must refuse
//    an entry that is not the CLI's own. A suite under tsx has `process.argv[1]` pointing at itself,
//    so the "manager" it re-execs is the suite: on a persistent host that measured 970 generations
//    in 4.7 hours, each with its own nats-server and holder. The refusal has to be here rather than
//    in a teardown owner, because the child is unref'd on purpose and nothing can adopt it.
//
//    The entry is judged on the file it RESOLVES to, so every shape below is a real file on disk. A
//    rule on the file NAME accepted any `cotal.ts` or `cotal.js`, and such a file that reaches a
//    detached starter on load re-execs itself exactly as #1629 describes.
{
  const argv = (p: string): string[] | Error => {
    setArgv(p);
    try { return selfArgv(); } catch (e) { return e as Error; }
  };
  const builds = (r: string[] | Error, entry: string): boolean =>
    Array.isArray(r) && r[0] === process.execPath && r.at(-1) === entry;
  const fx = mkdtempSync(join(tmpdir(), "cotal-reexec-entry-"));
  const put = (p: string, body = ""): string => {
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, body);
    return p;
  };
  // The manifest `bin/package.json` publishes: the name, and the one bin it declares.
  const manifest = (dir: string, name = "cotal-ai"): void => {
    put(join(dir, "package.json"), JSON.stringify({ name, version: "0.0.0", bin: { cotal: "./dist/cotal.js" } }));
  };
  const checkoutBin = join(fx, "checkout", "bin");
  manifest(checkoutBin);
  const pkg = join(fx, "prefix", "lib", "node_modules", "cotal-ai");
  manifest(pkg);
  const installed = put(join(pkg, "dist", "cotal.js"));
  const impostor = join(fx, "impostor");
  manifest(impostor, "cotal-impostor");

  const repoEntry = resolve(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts");
  check("the repo's own `bin/cotal.ts` builds a re-exec argv ending in that entry", builds(argv(repoEntry), repoEntry));
  const checkoutEntry = put(join(checkoutBin, "cotal.ts"));
  check("a checkout's `bin/cotal.ts` beside the cotal-ai manifest builds one", builds(argv(checkoutEntry), checkoutEntry));
  check("the package's declared bin `dist/cotal.js` builds one too", builds(argv(installed), installed));

  const suite = argv(resolve(import.meta.dirname, "delivery-boot-honesty.smoke.ts"));
  check("a `.smoke.ts` entry is REFUSED, not re-execed as a daemon", suite instanceof Error);
  check("the refusal names the entry it will not re-exec",
    suite instanceof Error && suite.message.includes("delivery-boot-honesty.smoke.ts"));
  check("and says what a child spawned from it would actually run",
    suite instanceof Error && /re-runs it with a cotal subcommand appended/.test(suite.message));
  check("and names the fixture remedy rather than only the failure",
    suite instanceof Error && /points `process\.argv\[1\]` at the cotal entry/.test(suite.message));
  // `ensureAuthService` re-execs through this argv too, so a remedy that leaves it out tells a
  // fixture author that calling it is safe.
  check("and names every daemon starter behind the guard, the auth service included",
    suite instanceof Error && /ensureManager, ensureDelivery, ensureControlPlane or ensureAuthService/.test(suite.message));

  // The false-accept direction, which a filename rule gets wrong.
  const foreignTs = put(join(fx, "fixture", "cotal.ts"));
  const foreign = argv(foreignTs);
  check("a foreign file named `cotal.ts` is REFUSED, not re-execed as a daemon", foreign instanceof Error);
  check("and that refusal names the foreign file", foreign instanceof Error && foreign.message.includes(foreignTs));
  check("a foreign file named `cotal.js` is refused too", argv(put(join(fx, "fixture", "cotal.js"))) instanceof Error);
  check("a foreign file named bare `cotal` is refused too", argv(put(join(fx, "fixture", "cotal"), "#!/bin/sh\n")) instanceof Error);
  check("a `cotal.ts` beside a manifest that is not cotal-ai's is refused",
    argv(put(join(impostor, "cotal.ts"))) instanceof Error);
  check("a `cotal.js` inside the cotal-ai package that is not its declared bin is refused",
    argv(put(join(pkg, "lib", "cotal.js"))) instanceof Error);
  // A file that merely SITS beside the entry is refused too: a `bin/run.ts` re-exec would boot the
  // composition root without the Node-version preflight.
  check("a sibling of the entry is not the entry",
    argv(resolve(import.meta.dirname, "..", "..", "..", "bin", "run.ts")) instanceof Error);
  check("an entry path that does not exist is refused rather than trusted by its name",
    argv("/srv/checkout/bin/cotal.ts") instanceof Error);
  check("a process with no entry file at all is refused rather than spawning `[node, undefined]`",
    (() => { const saved = process.argv[1]; delete (process.argv as (string | undefined)[])[1];
      try { selfArgv(); return false; } catch { return true; } finally { process.argv[1] = saved; } })());

  // The shape `npm i -g cotal-ai` actually runs under: `<prefix>/bin/cotal` is a symlink into the
  // package and Node leaves argv[1] on the LINK. The link is resolved to decide, and the argv keeps
  // the link, which is what the operator ran. Skipped on Windows, where npm writes `.cmd` shims that
  // exec the real path, and unprivileged `symlinkSync` is EPERM.
  if (process.platform !== "win32") {
    const link = join(fx, "prefix", "bin", "cotal");
    mkdirSync(dirname(link), { recursive: true });
    symlinkSync(installed, link);
    check("a bare `cotal` bin symlink (the global-install shape) builds a re-exec argv", builds(argv(link), link));
    const foreignLink = join(fx, "elsewhere", "cotal");
    mkdirSync(dirname(foreignLink), { recursive: true });
    symlinkSync(foreignTs, foreignLink);
    check("a `cotal` symlink that resolves to a foreign file is refused", argv(foreignLink) instanceof Error);
  }
  rmSync(fx, { recursive: true, force: true });
}

// 6) A daemon launcher runs the same verified entry under node --max-semi-space-size=1, and an
//    ordinary re-exec from that daemon does not pass the flag on. The unit `service install` writes
//    and the LaunchAgent preview put it between node and the entry.
{
  const entry = resolve(import.meta.dirname, "..", "..", "..", "bin", "cotal.ts");
  setArgv(entry);
  const daemon = daemonArgv();
  check("a daemon launch runs the verified entry under node --max-semi-space-size=1",
    daemon[0] === process.execPath && daemon[1] === "--max-semi-space-size=1" && daemon.at(-1) === entry);
  const inherited = [...process.execArgv];
  process.execArgv.push("--max-semi-space-size=1");
  try {
    check("a daemon's ordinary re-exec does not pass the daemon flag on", !selfArgv().includes("--max-semi-space-size=1"));
    check("a daemon's daemon launch carries the flag once", daemonArgv().filter((arg) => arg === "--max-semi-space-size=1").length === 1);
  } finally { process.execArgv.splice(0, process.execArgv.length, ...inherited); }
  const cli = ["/usr/bin/node", "/opt/cotal/dist/cotal.js"];
  const unit = { space: "main", definition: "web", instanceId: "0b8c2a4e-1f3d-4c5b-9a6e-7d8f9a0b1c2d", controlHome: "/home/u/.cotal", workingDirectory: "/srv/app", cli };
  const systemd = renderSystemdServiceUnit({ ...unit, environmentFile: "/home/u/.config/systemd/user/cotal-service/x/environment" });
  check("the systemd unit runs its entry under node --max-semi-space-size=1",
    /^ExecStart="\/usr\/bin\/node" "--max-semi-space-size=1" "\/opt\/cotal\/dist\/cotal\.js" "__service-unit" /m.test(systemd.bytes.toString()));
  const spaced = renderSystemdServiceUnit({ ...unit, workingDirectory: "/home/u/work %data ", environmentFile: "/home/u/config %unit/environment", cli: ["/usr/bin/node", "/home/u/My CLI $data%/dist/cotal.js"] });
  const lines = spaced.bytes.split("\n");
  check("systemd path directives keep spaces and escape specifiers without shell quoting",
    lines.includes("WorkingDirectory=/home/u/work %%data /.") && lines.includes("EnvironmentFile=/home/u/config %%unit/environment"));
  check("systemd ExecStart keeps each argument quoted and escapes variables and specifiers",
    lines.some((line) => line.startsWith('ExecStart="/usr/bin/node" "--max-semi-space-size=1" "/home/u/My CLI $$data%%/dist/cotal.js" "__service-unit" ')));
  const trailing = renderSystemdServiceUnit({ ...unit, workingDirectory: "/srv/app\\", environmentFile: "/home/u/environment" });
  check("systemd WorkingDirectory avoids trailing backslash continuation", trailing.bytes.includes("WorkingDirectory=/srv/app\\/.\n"));
  function refusedPath(workingDirectory: string, environmentFile: string): boolean {
    try { renderSystemdServiceUnit({ ...unit, workingDirectory, environmentFile }); }
    catch (error) { return isCommandFailure(error) && error.code === "USAGE_INVALID"; }
    return false;
  }
  for (const [character, rendered] of [["*", "\\*"], ["?", "\\?"], ["[", "\\["], ["]", "\\]"], ["{", "{"], ["}", "}"], ["\\", "\\\\"]]) {
    const literal = renderSystemdServiceUnit({ ...unit, environmentFile: `/home/u/set-${character}%/environment` });
    check(`systemd preserves ${JSON.stringify(character)} in a literal environment-file path`, literal.bytes.split("\n").includes(`EnvironmentFile=/home/u/set-${rendered}%%/environment`));
  }
  const literal = renderSystemdServiceUnit({ ...unit, environmentFile: "/home/u/set-[x]*?\\{literal}%/environment" });
  check("systemd combines glob escaping and specifier escaping", literal.bytes.split("\n").includes("EnvironmentFile=/home/u/set-\\[x\\]\\*\\?\\\\{literal}%%/environment"));
  check("systemd rejects a trailing space or backslash in EnvironmentFile", refusedPath("/srv/app", "/home/u/environment ") && refusedPath("/srv/app", "/home/u/environment\\"));
  check("systemd rejects a control character and a relative unit path", refusedPath("/srv/app", "/home/u/line\nbreak") && refusedPath("srv/app", "/home/u/environment"));
  check("systemd bounds the rewritten WorkingDirectory", refusedPath(`/${"x".repeat(4094)}\\`, "/home/u/environment"));
  const launchd = renderLaunchdServiceUnit({ ...unit, privateHome: "/home/u/.cotal/service-launchd/x", searchPath: "/usr/bin:/bin" });
  check("the LaunchAgent preview runs its entry under node --max-semi-space-size=1",
    launchd.bytes.includes("<array><string>/usr/bin/node</string><string>--max-semi-space-size=1</string><string>/opt/cotal/dist/cotal.js</string><string>__service-unit</string>"));
}

if (process.platform === "linux") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-service-seed-")));
  const privateHome = join(root, "unit");
  const configHome = join(privateHome, "config");
  const installed = join(root, "node_modules", "cotal-ai");
  const entry = join(installed, "dist", "cotal.js");
  const generation = "0.191.0";
  const identity = Symbol.for("cotal.execution.identity");
  const originalConfig = process.env.XDG_CONFIG_HOME;
  const originalIdentity = Object.getOwnPropertyDescriptor(globalThis, identity);
  try {
    mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
    writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "cotal-ai", version: generation, bin: { cotal: "./dist/cotal.js" } }));
    writeFileSync(entry, "");
    Object.defineProperty(globalThis, identity, { configurable: true, value: Object.freeze({ logicalEntry: entry, loadedEntry: entry }) });
    process.env.XDG_CONFIG_HOME = configHome;
    const seed = join(retainConnectorConfig(), "seed");
    mkdirSync(seed, { recursive: true, mode: 0o700 });
    writeFileSync(join(seed, "stamp.json"), JSON.stringify({ generation, writtenBy: entry }), { mode: 0o600 });

    process.env.XDG_CONFIG_HOME = join(root, "caller-config");
    let accepted = false;
    try { assertPrivateSystemdGeneration(privateHome, generation, entry); accepted = true; }
    catch { /* The assertion below reports a refused stamp. */ }
    check("a native unit accepts the seed stamp in its selected install-scoped connector set", accepted);
    check("a native unit seed check preserves the caller's config home", process.env.XDG_CONFIG_HOME === join(root, "caller-config"));
    writeFileSync(join(seed, "reconcile.cursor.json"), "{}", { mode: 0o600 });
    let blocked = false;
    try { assertPrivateSystemdGeneration(privateHome, generation, entry); }
    catch (error) { blocked = isCommandFailure(error) && error.code === "LIFECYCLE_BLOCKED"; }
    check("a marker in the selected connector set blocks a native unit seed", blocked);
    check("a refused native unit seed check also preserves the caller's config home", process.env.XDG_CONFIG_HOME === join(root, "caller-config"));

    const legacyHome = join(root, "legacy-unit"), legacySeed = join(legacyHome, "config", "cotal", "seed");
    mkdirSync(legacySeed, { recursive: true, mode: 0o700 });
    writeFileSync(join(legacySeed, "stamp.json"), JSON.stringify({ generation, writtenBy: entry }), { mode: 0o600 });
    let legacyAccepted = false;
    try { assertPrivateSystemdGeneration(legacyHome, generation, entry); legacyAccepted = true; }
    catch { /* The assertion below reports a refused stamp. */ }
    check("a native unit accepts a legacy seed stamp with no selected connector set", legacyAccepted);
  } finally {
    if (originalIdentity) Object.defineProperty(globalThis, identity, originalIdentity);
    else Reflect.deleteProperty(globalThis, identity);
    if (originalConfig === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = originalConfig;
    rmSync(root, { recursive: true, force: true });
  }
}

process.argv[1] = realArgv1;
console.log(failures ? `\ninstall smoke: ${failures} check(s) failed` : "\ninstall smoke: all checks passed");
process.exit(failures ? 1 : 0);
