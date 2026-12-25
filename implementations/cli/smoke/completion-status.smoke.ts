/**
 * `cotal completion`: the status of each shell's stub, `completion script <shell>` as raw shell code,
 * and the refusal of the form it replaced (`completion <shell>`), driven through the built binary in
 * a fresh sandbox per case. HOME, XDG_CONFIG_HOME and COTAL_HOME are sandboxed, so the status reads
 * and `completion install` writes only there. Install refuses a symlinked startup file by name with
 * the line to add where it points, and a group-writable one with the chmod that fixes it. An edited owned
 * stub or block is refused with `--force` as its way out, which keeps startup content outside the
 * markers. A completer that fails writes its reason to stderr only under COTAL_COMPLETE_DEBUG, which
 * an empty value, `0`, `false` or `off`, in any case, leaves off, and so does the warning for a
 * prepared space record a completion skips.
 *
 * Run: pnpm smoke:completion-status
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { platform, tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { assertSmokeSandboxDown, createSuite } from "@cotal-ai/smoke-kit";
import { privateGroupGap } from "@cotal-ai/workspace";

const BIN = join(import.meta.dirname, "..", "..", "..", "bin", "dist", "cotal.js");
if (!existsSync(BIN)) {
  console.error(`✗ ${BIN} missing - build first: pnpm --filter cotal-ai... build`);
  process.exit(1);
}
const { check, finish } = createSuite();
const HOST_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && k !== "ZDOTDIR" && k !== "FORCE_COLOR" && k !== "NO_COLOR"));
HOST_ENV.DO_NOT_TRACK = "1";
// A fixture that tests a group-writable path sets that mode itself. Everything else is created at
// 0755, including on a host whose umask would otherwise make a new directory 0775.
process.umask(0o022);
const roots: string[] = [];
process.on("exit", () => {
  for (const dir of roots) rmSync(dir, { recursive: true, force: true });
});

/** A sandboxed home: `run` invokes the binary there. */
function sandbox(shell = "/bin/bash") {
  const home = mkdtempSync(join(tmpdir(), "cotal-completion-status-"));
  roots.push(home);
  const xdg = join(home, ".config");
  const run = (args: string[], extraEnv: Record<string, string> = {}) => {
    // No down runs here, and this sandbox records no anchor, so the guard refuses one.
    assertSmokeSandboxDown(undefined, args, { cwd: home });
    const r = spawnSync(process.execPath, [BIN, ...args], {
      cwd: home,
      env: { ...HOST_ENV, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: xdg, COTAL_HOME: join(home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", SHELL: shell, ...extraEnv },
      encoding: "utf8",
      timeout: 120_000,
    });
    return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
  const json = (extraEnv: Record<string, string> = {}) => {
    const r = run(["completion", "--json"], extraEnv);
    return { ...r, env: r.status === 0 && r.stdout.startsWith("{") ? JSON.parse(r.stdout) : undefined };
  };
  const shellOf = (env: { result: { shells: { shell: string }[] } | null } | undefined, name: string) => env?.result?.shells.find((s) => s.shell === name) as Record<string, unknown> | undefined;
  return { home, xdg, run, json, shellOf };
}
const shown = (r: { status: number | null; stdout: string; stderr: string }) => ({ status: r.status, stdout: r.stdout.slice(0, 400), stderr: r.stderr.slice(0, 400) });
/** The error code of the envelope on stdout, or undefined when stdout is not one. */
const codeOf = (stdout: string): unknown => {
  try {
    return JSON.parse(stdout).error?.code;
  } catch {
    return undefined;
  }
};
/** The outcome of the envelope on stdout, or undefined when stdout is not one. */
const outcomeOf = (stdout: string): unknown => {
  try {
    return JSON.parse(stdout).outcome;
  } catch {
    return undefined;
  }
};

/** A supplementary group id, when this account has one. */
function supplementaryGroup(): string | undefined {
  const gid = process.getgid?.();
  return spawnSync("id", ["-G"], { encoding: "utf8" }).stdout.trim().split(/\s+/).find((value) => /^\d+$/.test(value) && value !== String(gid ?? ""));
}

/** Whether `chgrp` put every path in `gid`, as stat reports it afterwards. */
function assignedGroup(gid: string, paths: string[]): boolean {
  if (spawnSync("chgrp", [gid, ...paths], { encoding: "utf8" }).status !== 0) return false;
  return paths.every((path) => spawnSync("stat", ["-c", "%g", path], { encoding: "utf8" }).stdout.trim() === gid);
}

/** Use the production account proof, including whether NSS can enumerate every account. */
function groupGap(gid: number): string | undefined {
  const uid = process.getuid?.();
  if (uid === undefined) return "the caller has no POSIX uid";
  const getent = (...args: string[]) => {
    const result = spawnSync("getent", args, { encoding: "utf8", timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
    if (result.error || result.status !== 0) throw new Error("getent failed");
    return result.stdout;
  };
  return privateGroupGap({
    nameServices: () => readFileSync("/etc/nsswitch.conf", "utf8"),
    user: (id) => getent("passwd", String(id)),
    group: (id) => getent("group", String(id)),
    users: () => getent("passwd"),
  }, uid, gid);
}
const primaryGap = groupGap(process.getgid?.() ?? -1);

/** A PATH with getent but neither ACL reader, to exercise the missing-tool refusal. */
function pathWithoutAclReaders(): string | undefined {
  const bin = mkdtempSync(join(tmpdir(), "cotal-completion-path-"));
  roots.push(bin);
  const getent = spawnSync("sh", ["-c", "command -v getent"], { encoding: "utf8" }).stdout.trim();
  if (!getent) return undefined;
  symlinkSync(getent, join(bin, "getent"));
  return bin;
}
const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "");

if (platform() === "win32") {
  const s = sandbox();
  const fresh = s.run(["completion", "-j"]);
  const report = fresh.stdout ? JSON.parse(fresh.stdout) : undefined;
  check("Windows completion -j succeeds without warnings in a fresh home", fresh.status === 0 && report?.outcome === "ok" && report.warnings.length === 0 && fresh.stderr === "", shown(fresh));
  for (const shell of ["bash", "zsh", "fish"]) {
    const row = s.shellOf(report, shell);
    check(`Windows reports missing ${shell} files without claiming ownership`, row?.state === "missing" && row.ownership === "unrecorded" && row.wiredIn === null, row);
  }
  const human = s.run(["completion"]);
  check("Windows completion succeeds and offers the script instead of managed changes", human.status === 0 && human.stderr === "" && human.stdout.includes("completion script") && !/completion (?:install|uninstall)/.test(human.stdout) && !existsSync(s.xdg), shown(human));

  const folder = join(s.xdg, "cotal");
  const stub = join(folder, "completion.bash");
  mkdirSync(folder, { recursive: true });
  writeFileSync(stub, "# custom stub\n");
  const existing = s.run(["completion", "-j"]);
  const partial = existing.stdout ? JSON.parse(existing.stdout) : undefined;
  check("An existing Windows completion file stays unreadable, with exit 4", existing.status === 4 && partial?.outcome === "partial" && s.shellOf(partial, "bash")?.state === "unreadable", shown(existing));
  for (const operation of ["install", "uninstall"]) {
    const r = s.run(["completion", operation, "bash", "-j"]);
    check(`Windows completion ${operation} still refuses without changing the stub`, r.status === 2 && codeOf(r.stdout) === "UNSUPPORTED" && readFileSync(stub, "utf8") === "# custom stub\n", shown(r));
  }
  finish();
  process.exit(process.exitCode ?? 0);
}

// ── Status on a fresh machine ─────────────────────────────────────────────────────────────────────
{
  const s = sandbox();
  const fresh = s.json();
  check("completion --json on a fresh machine is one ok envelope with no target", fresh.status === 0 && fresh.env?.outcome === "ok" && fresh.env.target === null && fresh.env.command === "completion", shown(fresh));
  check("it names the shell $SHELL is", fresh.env?.result.shell === "bash", fresh.env?.result);
  for (const shell of ["bash", "zsh", "fish"])
    check(`${shell} is not installed and wired in nowhere`, s.shellOf(fresh.env, shell)?.state === "missing" && s.shellOf(fresh.env, shell)?.wiredIn === null, s.shellOf(fresh.env, shell));
  check("PowerShell is not installed by cotal and has no stub file", s.shellOf(fresh.env, "powershell")?.state === "not-installed-by-cotal" && s.shellOf(fresh.env, "powershell")?.stub === null, s.shellOf(fresh.env, "powershell"));
  const files = () => (readdirSync(s.home, { recursive: true }) as string[]).sort();
  const before = files();
  s.run(["completion"]);
  s.run(["completion", "--plain"]);
  check("the status writes nothing", JSON.stringify(files()) === JSON.stringify(before), { before, after: files() });
  for (const shell of ["fish", "bash", "zsh"]) {
    const removed = s.run(["completion", "uninstall", shell, "--json"]);
    const report = JSON.parse(removed.stdout);
    check(`uninstall ${shell} on a clean home is a no-op without creating folders`, removed.status === 0 && report.outcome === "no-op" && report.result.changed.length === 0 && JSON.stringify(files()) === JSON.stringify(before), { report, before, after: files() });
  }
  const tcsh = sandbox("/usr/bin/tcsh");
  check("an unknown $SHELL names no shell", tcsh.json().env?.result.shell === null);
  const tcshPlain = tcsh.run(["completion", "--plain"]);
  check("with an unknown $SHELL the report offers no line for this shell", tcshPlain.status === 0 && !/this shell only/.test(tcshPlain.stdout) && /cotal completion install/.test(tcshPlain.stdout), shown(tcshPlain));
}

// ── Status after install, after an edit, after the rc line goes ─────────────────────────────────────
{
  const s = sandbox();
  const installed = s.run(["completion", "install", "bash"]);
  check("control: completion install bash succeeds", installed.status === 0, shown(installed));
  const after = s.json();
  check("an installed bash stub is current", s.shellOf(after.env, "bash")?.state === "current", s.shellOf(after.env, "bash"));
  check("an installed bash stub is wired in by ~/.bashrc", s.shellOf(after.env, "bash")?.wiredIn === join(s.home, ".bashrc"), s.shellOf(after.env, "bash"));
  const stub = join(s.xdg, "cotal", "completion.bash");
  check("the installed stub is what completion script bash prints", readFileSync(stub, "utf8") === s.run(["completion", "script", "bash"]).stdout);
  writeFileSync(stub, `${readFileSync(stub, "utf8")}# edited\n`);
  check("an edited stub differs from this version", s.shellOf(s.json().env, "bash")?.state === "differs", s.shellOf(s.json().env, "bash"));
  writeFileSync(join(s.home, ".bashrc"), "# nothing\n");
  check("a stub whose rc lost the install line is wired in nowhere", s.shellOf(s.json().env, "bash")?.wiredIn === null, s.shellOf(s.json().env, "bash"));
  s.run(["completion", "install", "fish"]);
  check("fish's stub is wired in by its completions directory", s.shellOf(s.json().env, "fish")?.wiredIn === join(s.xdg, "fish", "completions"), s.shellOf(s.json().env, "fish"));
  const zdot = join(s.home, "zdot");
  mkdirSync(zdot);
  s.run(["completion", "install", "zsh"], { ZDOTDIR: zdot });
  check("zsh's rc is read from $ZDOTDIR", s.shellOf(s.json({ ZDOTDIR: zdot }).env, "zsh")?.wiredIn === join(zdot, ".zshrc"), s.shellOf(s.json({ ZDOTDIR: zdot }).env, "zsh"));

  // The zsh record names $ZDOTDIR's rc, so the report reads it with the same ZDOTDIR. The edited
  // bash stub no longer matches its ownership record, which the report puts before its version.
  const rich = s.run(["completion"], { FORCE_COLOR: "1", ZDOTDIR: zdot });
  const plain = s.run(["completion", "--plain"], { FORCE_COLOR: "1", ZDOTDIR: zdot });
  const richText = strip(rich.stdout);
  check(
    "the status report names each shell and its state",
    rich.status === 0 && /^ {2}Shell: +bash$/m.test(richText) && /^ {2}bash +● modified owned integration$/m.test(richText) && ["zsh", "fish"].every((shell) => new RegExp(`^ {2}${shell} +● installed · startup reference found$`, "m").test(richText)) && /^ {2}powershell +○ not installed by cotal$/m.test(richText),
    shown(rich),
  );
  check("--plain writes the report with no ANSI", plain.status === 0 && !/\x1b\[/.test(plain.stdout) && plain.stdout.includes("modified owned integration"), shown(plain));
  const both = s.run(["completion", "--json", "--plain"]);
  check("--json with --plain is a USAGE_INVALID refusal", both.status === 1 && codeOf(both.stdout) === "USAGE_INVALID", shown(both));
  check("completion reads and refusals do not create a telemetry identity for the fixture", !existsSync(join(s.home, ".cotal", "telemetry.json")));
}

// ── A machine with no completion installed: every cell says something ──────────────────────────────
{
  const fresh = sandbox().run(["completion", "--plain"]);
  check(
    "a shell with nothing installed says not installed, and PowerShell says not installed by cotal",
    fresh.status === 0 && ["bash", "zsh", "fish"].every((shell) => new RegExp(`^ {2}${shell} +not installed$`, "m").test(fresh.stdout)) && /^ {2}powershell +not installed by cotal$/m.test(fresh.stdout),
    { status: fresh.status, stdout: fresh.stdout },
  );
}

// ── What counts as the install line ─────────────────────────────────────────────────────────────────
{
  const s = sandbox();
  s.run(["completion", "install", "bash"]);
  const rc = join(s.home, ".bashrc");
  const stub = join(s.xdg, "cotal", "completion.bash");
  writeFileSync(rc, `# source "${stub}"\n`);
  check("a commented-out install line wires nothing in", s.shellOf(s.json().env, "bash")?.wiredIn === null, s.shellOf(s.json().env, "bash"));
  // The rc still names the stub outside the recorded block, so install refuses to rewrite it.
  const reinstall = s.run(["completion", "install", "bash"]);
  check("install refuses an rc that only has the line commented out, exit 2, and leaves it unchanged", reinstall.status === 2 && /recorded startup block is modified or ambiguous/.test(reinstall.stderr) && readFileSync(rc, "utf8") === `# source "${stub}"\n`, { ...shown(reinstall), rc: readFileSync(rc, "utf8") });
  writeFileSync(rc, `d="${s.xdg}"\nsource "$d/cotal/completion.bash"\n`);
  const viaVariable = s.json();
  check("a line that sources the stub some other way is not taken for the install line", s.shellOf(viaVariable.env, "bash")?.wiredIn === null, s.shellOf(viaVariable.env, "bash"));
  const report = s.run(["completion", "--plain"]);
  check("the report says no managed startup reference, not that nothing loads the stub", report.status === 0 && /no managed startup reference/.test(report.stdout) && !/\bnothing\b/.test(report.stdout), shown(report));
  writeFileSync(rc, `source "${stub}"\r\n`);
  check("an install line that ends in a carriage return wires nothing in", s.shellOf(s.json().env, "bash")?.wiredIn === null, s.shellOf(s.json().env, "bash"));
  const afterCrlf = s.run(["completion", "install", "bash"]);
  check("install refuses an rc with a CRLF copy of the line, exit 2, and leaves it unchanged", afterCrlf.status === 2 && /recorded startup block is modified or ambiguous/.test(afterCrlf.stderr) && readFileSync(rc, "utf8") === `source "${stub}"\r\n`, { ...shown(afterCrlf), rc: JSON.stringify(readFileSync(rc, "utf8")) });
  writeFileSync(rc, ` \tsource "${stub}"\t \n`);
  check("spaces and tabs around the install line still count", s.shellOf(s.json().env, "bash")?.wiredIn === rc, s.shellOf(s.json().env, "bash"));
  writeFileSync(rc, `source "${stub}"\n`);
  rmSync(stub);
  const dangling = s.json();
  check("an install line left after the stub is gone is reported with the stub missing", s.shellOf(dangling.env, "bash")?.state === "missing" && s.shellOf(dangling.env, "bash")?.wiredIn === rc, s.shellOf(dangling.env, "bash"));
  const danglingReport = s.run(["completion", "--plain"]);
  check("the report says that rc sources a missing stub", danglingReport.status === 0 && danglingReport.stdout.includes(`${rc} sources ${stub}, which is missing`), shown(danglingReport));
}

// ── Uninstall ignores a comment that only names the stub ─────────────────────────────────────────────
// A comment cannot load the stub, so removing the stub cannot break it.
{
  const s = sandbox();
  s.run(["completion", "install", "bash"]);
  const rc = join(s.home, ".bashrc");
  const stub = join(s.xdg, "cotal", "completion.bash");
  appendFileSync(rc, `# Completion script: ${stub}\n`);
  const removed = s.run(["completion", "uninstall", "bash", "--json"]);
  const report = removed.stdout.startsWith("{") ? JSON.parse(removed.stdout) : undefined;
  check("uninstall removes the managed block and stub but keeps a comment naming the stub",
    removed.status === 0 && report?.result?.changed?.includes(stub) === true && !existsSync(stub) && readFileSync(rc, "utf8") === `# Completion script: ${stub}\n`,
    { ...shown(removed), rc: readFileSync(rc, "utf8") });
}

// ── A file the status cannot read ───────────────────────────────────────────────────────────────────
{
  const s = sandbox();
  s.run(["completion", "install", "zsh"]);
  mkdirSync(join(s.xdg, "cotal", "completion.bash"), { recursive: true });
  const r = s.run(["completion", "--json"]);
  const env = r.stdout.startsWith("{") ? JSON.parse(r.stdout) : undefined;
  const bash = s.shellOf(env, "bash");
  check("a stub it cannot read makes the status partial, exit 4", r.status === 4 && env?.outcome === "partial" && env.completeness === "partial", shown(r));
  check("that stub is reported unreadable with a COMPLETION_UNREADABLE warning for its shell", bash?.state === "unreadable" && env?.warnings.some((w: { code: string; target: { shell?: string } }) => w.code === "COMPLETION_UNREADABLE" && w.target.shell === "bash") === true, env);
  check("the other shells are still reported", s.shellOf(env, "zsh")?.state === "current" && s.shellOf(env, "fish")?.state === "missing", env?.result);
  const human = s.run(["completion", "--plain"]);
  check("the report still prints, exit 4, with the warning on stderr naming the stub and why", human.status === 4 && /^ {2}bash +unreadable$/m.test(human.stdout) && human.stderr.includes(`${join(s.xdg, "cotal", "completion.bash")} is not a regular file`), shown(human));
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const rc = join(s.home, ".zshrc");
    chmodSync(rc, 0o000);
    const locked = s.run(["completion", "--json"]);
    chmodSync(rc, 0o600);
    const lockedEnv = locked.stdout.startsWith("{") ? JSON.parse(locked.stdout) : undefined;
    check("an rc file it cannot read is a warning too, not an unknown outcome", locked.status === 4 && lockedEnv?.warnings.some((w: { code: string; message: string }) => w.code === "COMPLETION_UNREADABLE" && w.message.includes(rc)) === true, shown(locked));
  }
}

// ── a symlinked startup file, as stow links one, is named and never written through ─────────────────
// It used to get "could not be opened safely" with no path, no mention of the link and no next step.
if (process.platform !== "win32") {
  const s = sandbox("/bin/bash");
  const rc = join(s.home, ".bashrc");
  const linked = join(s.home, "dotfiles-bashrc");
  writeFileSync(linked, "# mine\n");
  symlinkSync(linked, rc);
  const refused = s.run(["completion", "install", "bash"]);
  check("install refuses a symlinked rc, exit 2, naming it and the link, with nothing written", refused.status === 2 && refused.stderr.includes(`${rc} is a symlink`) && !existsSync(join(s.xdg, "cotal")) && readFileSync(linked, "utf8") === "# mine\n", shown(refused));
  check("the refusal gives the line to add to the file the link points to", refused.stderr.includes("add this line to the file it points to yourself: source <(cotal completion script bash)"), shown(refused));
  const report = s.run(["completion", "--json"]);
  const reportEnv = report.stdout.startsWith("{") ? JSON.parse(report.stdout) : undefined;
  check("the report warns that the rc is a symlink", report.status === 4 && reportEnv?.warnings.some((w: { code: string; message: string }) => w.code === "COMPLETION_UNREADABLE" && w.message === `${rc} is a symlink, which completion does not follow; its contents were not printed`) === true, shown(report));
  const folder = join(s.xdg, "cotal"), stub = join(folder, "completion.bash"), record = `${stub}.ownership.json`;
  const absent = s.run(["completion", "uninstall", "bash", "--plain"]);
  check("uninstall with no stub or record leaves a symlinked rc untouched and reports zero changes",
    absent.status === 0 && absent.stdout.includes("Shell completion unchanged") && absent.stdout.includes("Changed files: 0") &&
      !existsSync(folder) && realpathSync(rc) === realpathSync(linked) && readFileSync(linked, "utf8") === "# mine\n", shown(absent));
  rmSync(rc);
  const installed = s.run(["completion", "install", "bash"]);
  rmSync(rc, { force: true });
  symlinkSync(linked, rc);
  const kept = s.run(["completion", "uninstall", "bash", "--json"]);
  check("uninstall with an installed stub and record still refuses a symlinked rc and keeps both files",
    installed.status === 0 && kept.status === 2 && codeOf(kept.stdout) === "PERMISSION_DENIED" && existsSync(stub) && existsSync(record) &&
      realpathSync(rc) === realpathSync(linked) && readFileSync(linked, "utf8") === "# mine\n", { install: shown(installed), uninstall: shown(kept) });
  rmSync(stub, { force: true });
  const recordOnly = s.run(["completion", "uninstall", "bash", "--json"]);
  check("a record alone still requires the real startup file",
    recordOnly.status === 2 && codeOf(recordOnly.stdout) === "PERMISSION_DENIED" && existsSync(record), shown(recordOnly));
  rmSync(record, { force: true });
  const empty = s.run(["completion", "uninstall", "bash", "--json"]);
  check("an existing stub directory does not make uninstall open the symlinked rc",
    empty.status === 0 && outcomeOf(empty.stdout) === "no-op" && readdirSync(folder).length === 0 &&
      realpathSync(rc) === realpathSync(linked) && readFileSync(linked, "utf8") === "# mine\n", shown(empty));
}

// ── a startup file another local account could write, and a stub folder it could write, share one refusal ─
// The file used to get "shell integration needs an owned, bounded regular file" with no path or chmod.
// Group write is accepted only for the caller's proven user private group, so this case uses a shared group.
if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const s = sandbox("/bin/bash");
  const rc = join(s.home, ".bashrc");
  const folder = join(s.xdg, "cotal");
  const shared = supplementaryGroup();
  writeFileSync(rc, "# mine\n");
  chmodSync(rc, 0o664);
  mkdirSync(folder, { recursive: true });
  chmodSync(folder, 0o775);
  const assigned = shared !== undefined && assignedGroup(shared, [rc, folder]);
  check("a shared-group file refusal runs only after chgrp puts it in a supplementary group", shared === undefined || assigned, { shared, assigned });
  if (assigned) {
    const refused = s.run(["completion", "install", "bash", "--json"]);
    const error = refused.stdout.startsWith("{") ? JSON.parse(refused.stdout).error : undefined;
    check("install refuses a group-writable rc and stub folder at once, exit 2, naming each with its mode and writing nothing", refused.status === 2 && error?.code === "PERMISSION_DENIED" && error.message.includes(`${rc} is group-writable and ${groupGap(Number(shared))} (mode 0664)`) && error.message.includes(`${folder} is group-writable and ${groupGap(Number(shared))} (mode 0775)`) && readdirSync(folder).length === 0 && readFileSync(rc, "utf8") === "# mine\n", shown(refused));
    const report = s.run(["completion", "--json"]);
    const reportEnv = report.stdout.startsWith("{") ? JSON.parse(report.stdout) : undefined;
    check("the report names the rc and its mode", report.status === 4 && reportEnv?.warnings.some((w: { code: string; message: string }) => w.code === "COMPLETION_UNREADABLE" && w.message.startsWith(`${rc} is group-writable and ${groupGap(Number(shared))} (mode 0664)`)) === true, shown(report));
    const text = s.run(["completion"]);
    const next = text.stdout.slice(text.stdout.indexOf("Next"));
    check("Next offers the file chmod before install", text.status === 4 && next.indexOf(`chmod g-w ${rc}`) >= 0 && next.indexOf(`chmod g-w ${rc}`) < next.indexOf("cotal completion install bash"), shown(text));
    const chmod = /^(chmod g-w [^;]+) and run the command again/.exec(error?.remedy ?? "")?.[1];
    const fixed = chmod ? spawnSync("sh", ["-c", chmod], { encoding: "utf8" }) : undefined;
    const installed = s.run(["completion", "install", "bash"]);
    check("running its one chmod lets install wire the rc", chmod === `chmod g-w ${rc} ${folder}` && fixed?.status === 0 && installed.status === 0 && readFileSync(rc, "utf8").includes(join(folder, "completion.bash")), { chmod, install: shown(installed) });
  }
}

// The words that follow a chmod in a refusal can also occur inside a shell-quoted path. Next has to
// offer the whole command, not stop at the first copy of those words.
if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const parent = sandbox("/bin/bash");
  const home = join(parent.home, "home and run the command again suffix");
  const rc = join(home, ".bashrc");
  mkdirSync(home);
  writeFileSync(rc, "# mine\n");
  chmodSync(rc, 0o664);
  const shared = supplementaryGroup();
  const assigned = shared !== undefined && assignedGroup(shared, [rc]);
  check("a quoted path whose name contains the remedy wording is grouped before its chmod is checked", shared === undefined || assigned, { shared, assigned });
  if (assigned) {
    const text = parent.run(["completion"], { HOME: home, USERPROFILE: home });
    const command = text.stdout.split("\n").map((line) => line.trim()).find((line) => line.startsWith("chmod "))?.split("  ")[0];
    const syntax = command ? spawnSync("/bin/sh", ["-n", "-c", command], { encoding: "utf8" }) : undefined;
    const install = parent.run(["completion", "install", "bash", "--json"], { HOME: home, USERPROFILE: home });
    const remedy = install.stdout.startsWith("{") ? JSON.parse(install.stdout).error?.remedy : undefined;
    check("Next offers the whole quoted chmod, and install's remedy is that command plus its trailing sentence", text.status === 4 && command === `chmod g-w '${rc}'` && syntax?.status === 0 && typeof remedy === "string" && remedy.startsWith(`${command} and run the command again`), { command, syntax: syntax?.stderr, remedy });
  }
}

// A startup file left group-writable by umask 002 is accepted when its group is the caller's proven
// user private group and either getfacl or the Python fallback proves it has no extended ACL.
// Otherwise assert the account-proof or ACL-read refusal.
if (process.platform === "linux" && process.getuid?.() !== 0) {
  const s = sandbox("/bin/bash");
  const rc = join(s.home, ".bashrc");
  writeFileSync(rc, "# mine\n");
  chmodSync(rc, 0o664);
  const status = s.run(["completion"]);
  const installed = s.run(["completion", "install", "bash"]);
  const acl = spawnSync("getfacl", ["--skip-base", "--absolute-names", "--", rc], { encoding: "utf8", timeout: 2000, maxBuffer: 4 * 1024 * 1024 });
  const proof = (acl.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
    ? spawnSync("python3", ["-I", "-c", "import os,sys; attrs=os.listxattr(sys.argv[1], follow_symlinks=False); sys.stdout.write('extended ACL' if any(a in attrs for a in ('system.posix_acl_access', 'system.posix_acl_default')) else '')", rc], { encoding: "utf8", timeout: 2000, maxBuffer: 4 * 1024 * 1024 })
    : acl;
  const aclClean = !proof.error && proof.status === 0 && proof.stdout === "";
  if (primaryGap === undefined && aclClean) {
    check("install accepts a group-writable rc in the caller's proven private group", status.status === 0 && !status.stderr.includes("group-writable") && installed.status === 0 && readFileSync(rc, "utf8").includes("completion.bash"), { status: shown(status), install: shown(installed) });
  } else {
    check("an unproven primary group refuses install without changing the rc or writing a stub", status.status === 4 && status.stderr.includes(primaryGap ?? (proof.status === 0 && !proof.error ? "extended ACL" : "private-group proof is unavailable")) && installed.status === 2 && installed.stderr.includes(primaryGap ?? (proof.status === 0 && !proof.error ? "extended ACL" : "private-group proof is unavailable")) && readFileSync(rc, "utf8") === "# mine\n" && !existsSync(join(s.xdg, "cotal")), { status: shown(status), install: shown(installed) });
  }
  const group = supplementaryGroup();
  if (group) {
    const inherited = sandbox("/bin/bash");
    const startup = join(inherited.home, ".bashrc");
    const original = "# private-group startup\n";
    writeFileSync(startup, original);
    // Keep the replacement/group/mode regression live even when group write cannot be proven safe.
    const mode = primaryGap === undefined && aclClean ? 0o664 : 0o644;
    chmodSync(startup, mode);
    const gid = statSync(startup).gid;
    check("the setgid regression has a supplementary-group parent", assignedGroup(group, [inherited.home]));
    chmodSync(inherited.home, 0o2750);
    const install = inherited.run(["completion", "install", "bash", "--json"]);
    check("install preserves the startup file's group and safe mode under a setgid parent",
      install.status === 0 && statSync(startup).gid === gid && (statSync(startup).mode & 0o777) === mode, shown(install));
    const after = inherited.run(["completion", "--json"]);
    check("the replacement remains safe on the next status read", after.status === 0, shown(after));
    const uninstall = inherited.run(["completion", "uninstall", "bash", "--json"]);
    check("uninstall also preserves the group, mode and original text",
      uninstall.status === 0 && statSync(startup).gid === gid && (statSync(startup).mode & 0o777) === mode && readFileSync(startup, "utf8") === original, shown(uninstall));
  }
  const barePath = pathWithoutAclReaders();
  if (barePath) {
    const bare = sandbox("/bin/bash");
    const bareRc = join(bare.home, ".bashrc");
    writeFileSync(bareRc, "# mine\n");
    chmodSync(bareRc, 0o664);
    const bareStatus = bare.run(["completion"], { PATH: barePath });
    const bareNext = bareStatus.stdout.slice(bareStatus.stdout.indexOf("Next"));
    check("without either ACL reader, Next offers chmod before install", bareStatus.status === 4 && bareStatus.stderr.includes(primaryGap ?? "python3 is not installed") && bareNext.indexOf(`chmod g-w ${bareRc}`) >= 0 && bareNext.indexOf(`chmod g-w ${bareRc}`) < bareNext.indexOf("cotal completion install bash"), shown(bareStatus));
    const bareInstall = bare.run(["completion", "install", "bash"], { PATH: barePath });
    check("without either ACL reader, install refuses and writes nothing", bareInstall.status === 2 && !existsSync(join(bare.xdg, "cotal")), shown(bareInstall));
  }
  if (acl.status === 0 && spawnSync("setfacl", ["--version"], { encoding: "utf8" }).status === 0) {
    const acl = sandbox("/bin/bash");
    const aclRc = join(acl.home, ".bashrc");
    writeFileSync(aclRc, "# mine\n");
    chmodSync(aclRc, 0o664);
    const granted = spawnSync("setfacl", ["-m", "u:nobody:rw", aclRc], { encoding: "utf8" });
    check("an extended ACL can be granted on the private-group file", granted.status === 0, { stderr: granted.stderr.slice(0, 200) });
    if (granted.status === 0) {
      const aclBefore = spawnSync("getfacl", ["--skip-base", "--absolute-names", "--", aclRc], { encoding: "utf8" });
      check("the fixture has a named extended ACL", aclBefore.status === 0 && aclBefore.stdout.includes("user:nobody:rw-"), aclBefore.stdout);
      const aclStatus = acl.run(["completion"]);
      const aclNext = aclStatus.stdout.slice(aclStatus.stdout.indexOf("Next"));
      const aclInstall = acl.run(["completion", "install", "bash"]);
      check("an extended ACL offers chmod before install and install writes nothing", aclStatus.status === 4 && aclStatus.stderr.includes(primaryGap ?? "extended ACL") && aclNext.indexOf(`chmod g-w ${aclRc}`) >= 0 && aclNext.indexOf(`chmod g-w ${aclRc}`) < aclNext.indexOf("cotal completion install bash") && aclInstall.status === 2 && !existsSync(join(acl.xdg, "cotal")) && readFileSync(aclRc, "utf8") === "# mine\n" && spawnSync("getfacl", ["--skip-base", "--absolute-names", "--", aclRc], { encoding: "utf8" }).stdout === aclBefore.stdout, { status: shown(aclStatus), install: shown(aclInstall) });
    }
  }
}

// ── a config folder a shared group can write, with nothing installed, is one named warning and a complete report ─
// It used to be exit 4 for absent files, with an unnamed ownership line per shell and a Next that refused.
// The caller's user private group is accepted, so the folder is given a group that is not primary.
if (process.platform !== "win32" && process.getuid?.() !== 0) {
  const s = sandbox("/bin/bash");
  const shared = supplementaryGroup();
  mkdirSync(s.xdg);
  chmodSync(s.xdg, 0o775);
  const assigned = shared !== undefined && assignedGroup(shared, [s.xdg]);
  check("a shared-group folder warning runs only after chgrp puts it in a supplementary group", shared === undefined || assigned, { shared, assigned });
  if (assigned) {
    const report = s.run(["completion", "--json"]);
    const env = report.stdout.startsWith("{") ? JSON.parse(report.stdout) as { outcome: string; warnings: { code: string; message: string }[]; result: { shells: { shell: string; state: string; ownership: string }[] } } : undefined;
    const fix = `chmod g-w ${s.xdg}`;
    check("absent files under a group-writable config folder are missing and the report is complete, exit 0",
      report.status === 0 && env?.outcome === "ok" && ["bash", "zsh", "fish"].every((shell) => env.result.shells.some((row) => row.shell === shell && row.state === "missing" && row.ownership === "unrecorded")), shown(report));
    check("the folder is one warning naming it, its mode and the chmod that fixes it",
      env?.warnings.length === 1 && env.warnings[0]!.code === "COMPLETION_FOLDER_UNSAFE" && env.warnings[0]!.message === `${s.xdg} is group-writable and ${groupGap(Number(shared))} (mode 0775); completion does not open the bash, zsh and fish completion files under it, and install and uninstall refuse there; chmod g-w ${s.xdg} fixes it`, env?.warnings);
    const text = s.run(["completion"]);
    const next = text.stdout.slice(text.stdout.indexOf("Next"));
    check("Next offers the chmod first, then install, and no uninstall with nothing installed",
      text.status === 0 && next.trimStart().startsWith(`Next\n  ${fix} `) && /cotal completion install bash/.test(next) && !/cotal completion uninstall/.test(next) && text.stderr.split("\n").filter((line) => line.startsWith("!")).length === 1, shown(text));
  }
  chmodSync(s.xdg, 0o700);
  check("the install Next offers then works", s.run(["completion", "install", "bash"]).status === 0);
  if (assigned && assignedGroup(shared!, [s.xdg])) {
    chmodSync(s.xdg, 0o770);
    const installed = s.run(["completion"]);
    const installedNext = installed.stdout.slice(installed.stdout.indexOf("Next"));
    const fix = `chmod g-w ${s.xdg}`;
    check("with files under the folder the report is partial, and Next offers the chmod and no install or uninstall that would refuse",
      installed.status === 4 && installedNext.includes(fix) && !/cotal completion (?:un)?install/.test(installedNext) && /fix the folder the warning names/.test(installed.stderr), shown(installed));
  }
  chmodSync(s.xdg, 0o700);
}

// Zsh startup folder creation and install refusals.
{
  const s = sandbox("/bin/zsh");
  const stub = join(s.xdg, "cotal", "completion.zsh");
  const parent = join(s.home, "zsh missing dir's");
  const spaced = join(parent, "nested");
  const previousUmask = process.umask(0o000);
  const spacedInstall = s.run(["completion", "install", "zsh"], { ZDOTDIR: spaced });
  process.umask(previousUmask);
  check("install creates a missing absolute ZDOTDIR privately even under umask 000",
    spacedInstall.status === 0 && [parent, spaced].every((path) => (statSync(path).mode & 0o777) === 0o700) &&
      readFileSync(join(spaced, ".zshrc"), "utf8").includes(stub), shown(spacedInstall));
  const conflict = s.run(["completion", "uninstall", "zsh", "--json"]);
  const remedy = JSON.parse(conflict.stdout).error.remedy as string;
  const assignment = remedy.match(/`(ZDOTDIR=.+) cotal completion`/)?.[1];
  const assigned = spawnSync("/bin/sh", ["-c", `${assignment ?? "exit 99"} /bin/sh -c 'printf %s "$ZDOTDIR"'`], { cwd: s.home, encoding: "utf8" });
  check("the printed ZDOTDIR remedy preserves spaces and an apostrophe as one assignment", spacedInstall.status === 0 && conflict.status === 2 && assigned.status === 0 && assigned.stdout === spaced, { remedy, output: assigned.stdout, stderr: assigned.stderr });
  const spacedStatus = s.run(["completion", "--plain"]);
  check("completion status carries the same safely quoted ZDOTDIR remedy", spacedStatus.status === 4 && spacedStatus.stderr.includes(remedy), shown(spacedStatus));
  s.run(["completion", "uninstall", "zsh"], { ZDOTDIR: spaced });
  const relative = s.run(["completion", "install", "zsh"], { ZDOTDIR: "zdot" });
  check("install refuses a relative ZDOTDIR, exit 1, with nothing written", relative.status === 1 && /relative ZDOTDIR/.test(relative.stderr) && !existsSync(stub) && !existsSync(join(s.home, "zdot")), shown(relative));
  chmodSync(parent, 0o777);
  const unsafeDir = join(parent, "not-created");
  const unsafe = s.run(["completion", "install", "zsh"], { ZDOTDIR: unsafeDir });
  chmodSync(parent, 0o700);
  check("install does not create a missing ZDOTDIR below an unsafe ancestor", unsafe.status === 2 && /PERMISSION_DENIED/.test(unsafe.stderr) && !existsSync(unsafeDir) && !existsSync(stub), shown(unsafe));
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const rc = join(s.home, ".zshrc");
    writeFileSync(rc, "# mine\n");
    chmodSync(rc, 0o000);
    const unreadable = s.run(["completion", "install", "zsh"]);
    check("install refuses an rc it cannot read, exit 2, with nothing written", unreadable.status === 2 && /could not be opened safely/.test(unreadable.stderr) && !existsSync(stub), shown(unreadable));
    chmodSync(rc, 0o400);
    const readOnly = s.run(["completion", "install", "zsh"]);
    const chmod = `chmod u+w ${rc}`;
    const cliWords = ["cotal", "pnpm cotal"];
    check("read-only startup reports partial installation and tells the user to restore permission and retry", readOnly.status === 4 && /OPERATION_PARTIAL/.test(readOnly.stderr) && cliWords.some((cli) => readOnly.stderr.includes(`restore owner write permission with \`${chmod}\`, then run \`${cli} completion install zsh\` again without editing the startup file`)) && (statSync(rc).mode & 0o777) === 0o400 && readFileSync(rc, "utf8") === "# mine\n", shown(readOnly));
    chmodSync(rc, 0o600);
    const record = `${stub}.ownership.json`;
    check("the partial report lists both files written and does not list the startup file", existsSync(stub) && existsSync(record) && readOnly.stderr.includes(`Confirmed changes\n  ${stub}\n  ${record}\n\n`), shown(readOnly));
    const installed = s.run(["completion", "install", "zsh"]);
    const wired = readFileSync(rc, "utf8");
    check("retry after restoring write permission adds the managed startup block", installed.status === 0 && wired.startsWith("# mine\n") && wired.includes(`# >>> cotal completion >>>\nsource '${stub}'\n# <<< cotal completion <<<`), shown(installed));
    chmodSync(rc, 0o400);
    const lockedOut = s.run(["completion", "uninstall", "zsh", "--plain"]);
    check("uninstall refuses a read-only rc and keeps its mode, startup block, stub and record",
      installed.status === 0 && lockedOut.status === 2 && lockedOut.stderr.includes(`${rc} is read-only, so its completion block was not removed`) &&
        lockedOut.stderr.includes("PERMISSION_DENIED") && (statSync(rc).mode & 0o777) === 0o400 && readFileSync(rc, "utf8") === wired &&
        existsSync(stub) && existsSync(record), { install: shown(installed), uninstall: shown(lockedOut) });
    check("uninstall tells the user to restore write permission and retry without editing the block",
      cliWords.some((cli) => lockedOut.stderr.includes(`restore owner write permission with \`${chmod}\`, then run \`${cli} completion uninstall zsh\` again without editing the startup block`)), shown(lockedOut));
    chmodSync(rc, 0o600);
    const retried = s.run(["completion", "uninstall", "zsh", "--plain"]);
    check("uninstall succeeds after restoring owner write permission without editing the block",
      retried.status === 0 && !existsSync(stub) && !existsSync(record) && readFileSync(rc, "utf8") === "# mine\n", shown(retried));
    chmodSync(rc, 0o400);
    s.run(["completion", "install", "zsh"]);
    chmodSync(rc, 0o600);
    appendFileSync(rc, `source '${stub}'\n`);
    const customStatus = s.run(["completion", "--plain"]);
    check("status shows a custom startup reference without offering a managed refresh", customStatus.status === 0 && customStatus.stdout.includes("startup reference found") && cliWords.some((cli) => customStatus.stdout.includes(`${cli} completion script zsh`)) && !cliWords.some((cli) => customStatus.stdout.includes(`${cli} completion install zsh`)), shown(customStatus));
  }
}

// ── Uninstall needs no startup folder ───────────────────────────────────────────────────────────────
{
  const s = sandbox("/bin/zsh");
  const nowhere = join(s.home, "not-yet-created"), stub = join(s.xdg, "cotal", "completion.zsh");
  const clean = s.run(["completion", "uninstall", "zsh", "--json"], { ZDOTDIR: nowhere });
  check("uninstall under a ZDOTDIR that does not exist, with nothing installed, is a no-op, exit 0, and creates no folder",
    clean.status === 0 && outcomeOf(clean.stdout) === "no-op" && !existsSync(nowhere) && !existsSync(join(s.xdg, "cotal")), shown(clean));
  s.run(["completion", "install", "bash"]);
  const beside = s.run(["completion", "uninstall", "zsh", "--json"], { ZDOTDIR: nowhere });
  check("so is one beside another shell's installed stub", beside.status === 0 && outcomeOf(beside.stdout) === "no-op" && !existsSync(nowhere) && existsSync(join(s.xdg, "cotal", "completion.bash")), shown(beside));
  const zd = join(s.home, "zd");
  mkdirSync(zd, { mode: 0o700 });
  const installed = s.run(["completion", "install", "zsh"], { ZDOTDIR: zd });
  const elsewhere = s.run(["completion", "uninstall", "zsh"], { ZDOTDIR: nowhere });
  check("a missing ZDOTDIR does not hide an integration installed under another one: uninstall names that one, exit 2, and keeps the stub",
    installed.status === 0 && elsewhere.status === 2 && elsewhere.stderr.includes(`wired into ${join(zd, ".zshrc")}`) && existsSync(stub) && !existsSync(nowhere), { install: shown(installed), uninstall: shown(elsewhere) });
  rmSync(zd, { recursive: true });
  const gone = s.run(["completion", "uninstall", "zsh", "--json"], { ZDOTDIR: zd });
  check("with its ZDOTDIR removed, uninstall still removes the recorded stub and record, and does not recreate the folder",
    gone.status === 0 && outcomeOf(gone.stdout) === "ok" && !existsSync(stub) && !existsSync(`${stub}.ownership.json`) && !existsSync(zd), shown(gone));
}

// ── A stub with no ownership record is left to its owner ───────────────────────────────────────────
{
  const s = sandbox();
  const stub = join(s.xdg, "cotal", "completion.bash"), rc = join(s.home, ".bashrc");
  mkdirSync(join(s.xdg, "cotal"), { recursive: true });
  writeFileSync(stub, s.run(["completion", "script", "bash"]).stdout);
  const removed = s.run(["completion", "uninstall", "bash", "--json"]);
  const env = JSON.parse(removed.stdout) as { target: { path?: string }; error: { code: string; message: string; remedy?: string } };
  check("uninstall refuses an unrecorded stub, exit 2, naming it and keeping it",
    removed.status === 2 && env.error.code === "LIFECYCLE_BLOCKED" && env.error.message.startsWith(`${stub} has no recorded ownership`) && env.target.path === stub && existsSync(stub), shown(removed));
  check("its remedy says to remove the startup lines and the stub by hand, and offers no install, which refuses that stub too",
    env.error.remedy?.startsWith(`to remove it, delete the lines that source it from ${rc} and any other startup file, then delete or move `) === true && !/cotal completion install/.test(env.error.remedy) && s.run(["completion", "install", "bash"]).status === 2, env.error);
  const status = s.run(["completion", "--plain"]);
  const next = status.stdout.slice(status.stdout.indexOf("Next"));
  check("bare completion offers neither install nor uninstall for it, and still offers the script",
    status.status === 0 && !/cotal completion (?:un)?install/.test(next) && /cotal completion script bash/.test(next), shown(status));
  const fish = join(s.xdg, "fish", "completions", "cotal.fish");
  mkdirSync(join(s.xdg, "fish", "completions"), { recursive: true });
  writeFileSync(fish, s.run(["completion", "script", "fish"]).stdout);
  const fishRemoved = s.run(["completion", "uninstall", "fish", "--json"]);
  check("for fish, which has no startup line, the remedy names only the stub",
    fishRemoved.status === 2 && JSON.parse(fishRemoved.stdout).error.remedy === `to remove it, delete or move ${fish} yourself` && existsSync(fish), shown(fishRemoved));
}

// ── A relative XDG_CONFIG_HOME ──────────────────────────────────────────────────────────────────────
{
  const s = sandbox();
  s.run(["completion", "install", "bash"], { XDG_CONFIG_HOME: "rel" });
  const stub = join(s.home, ".config", "cotal", "completion.bash");
  check("install ignores a relative XDG_CONFIG_HOME", existsSync(stub) && !existsSync(join(s.home, "rel")), { stub });
  const elsewhere = spawnSync(process.execPath, [BIN, "completion", "--json"], {
    cwd: tmpdir(),
    env: { ...HOST_ENV, HOME: s.home, USERPROFILE: s.home, XDG_CONFIG_HOME: "rel", COTAL_HOME: join(s.home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", SHELL: "/bin/bash" },
    encoding: "utf8",
  });
  const row = (JSON.parse(elsewhere.stdout) as { result: { shells: { shell: string; state: string; stub: string }[] } }).result.shells.find((x) => x.shell === "bash");
  check("so does the status, from any directory", row?.state === "current" && row.stub === stub, row);
}

// ── A relative ZDOTDIR in the status ────────────────────────────────────────────────────────────────
{
  const s = sandbox("/bin/zsh");
  const zdot = join(s.home, "zdot");
  mkdirSync(zdot);
  const relative = { ZDOTDIR: "zdot" };
  const offersZshWrite = (output: string) => /cotal completion (?:install|uninstall) zsh/.test(output);
  const fresh = s.run(["completion", "--plain"], relative);
  const next = fresh.stdout.split("\nNext\n")[1] ?? "";
  check("relative ZDOTDIR keeps zsh status available and points to an absolute path or the script",
    fresh.status === 0 && next.includes("relative ZDOTDIR makes the startup target depend on the shell's working directory") &&
      next.includes("use an absolute ZDOTDIR") && next.includes("cotal completion script zsh") && !offersZshWrite(next), shown(fresh));
  s.run(["completion", "install", "zsh"], { ZDOTDIR: zdot });
  const zsh = s.shellOf(s.json({ ZDOTDIR: "zdot" }).env, "zsh");
  // Compared by realpath: the working directory a child reports can be the resolved form of tmpdir().
  const wiredIn = typeof zsh?.wiredIn === "string" ? zsh.wiredIn : "";
  check("the status reads a relative ZDOTDIR from its working directory and names the absolute file", isAbsolute(wiredIn) && existsSync(wiredIn) && realpathSync(wiredIn) === join(realpathSync(zdot), ".zshrc"), zsh);
  const installed = s.run(["completion", "--plain"], relative);
  check("relative ZDOTDIR also suppresses managed removal of an installed integration", installed.status === 0 && !offersZshWrite(installed.stdout), shown(installed));
  const stub = join(s.xdg, "cotal", "completion.zsh");
  const original = readFileSync(stub);
  appendFileSync(stub, "\n# local edit\n");
  const modified = s.run(["completion", "--plain"], { ...relative, SHELL: "/bin/bash" });
  check("a modified zsh integration offers manual setup instead of a forced install, even when bash is selected",
    modified.status === 0 && !offersZshWrite(modified.stdout) && modified.stdout.includes("cotal completion script zsh") &&
      modified.stdout.includes("cotal completion install bash"), shown(modified));
  writeFileSync(stub, original);

  // Without that ZDOTDIR, the record names the startup file it was wired into and the ZDOTDIR to use.
  const record = join(s.xdg, "cotal", "completion.zsh.ownership.json");
  const without = s.run(["completion", "--json"]);
  const warning = (JSON.parse(without.stdout) as { warnings: { code: string; message: string }[] }).warnings.find((w) => w.code === "COMPLETION_OWNERSHIP_UNREADABLE");
  check(
    "without the ZDOTDIR it was installed under, the warning names the record, its startup file and that ZDOTDIR",
    without.status === 4 && warning?.message === `${record} records zsh completion wired into ${join(zdot, ".zshrc")}, and this environment's startup file is ${join(s.home, ".zshrc")}; read or change it with the ZDOTDIR it was installed under: \`ZDOTDIR=${zdot} cotal completion\``,
    { status: without.status, warning },
  );
  const text = s.run(["completion"]);
  check("the text report gives the same warning", text.status === 4 && text.stderr.includes(`${record} records zsh completion wired into ${join(zdot, ".zshrc")}`), shown(text));
}

// ── script, and the form it replaced ───────────────────────────────────────────────────────────────
{
  const s = sandbox();
  for (const shell of ["bash", "zsh", "fish", "powershell"]) {
    const script = s.run(["completion", "script", shell]);
    check(`completion script ${shell} prints a stub that calls cotal __complete`, script.status === 0 && script.stdout.includes("__complete") && script.stderr === "", shown(script));
    const old = s.run(["completion", shell]);
    check(`completion ${shell} exits 1 and writes nothing on stdout`, old.status === 1 && old.stdout === "", shown(old));
    check(`completion ${shell} names completion script ${shell}`, old.stderr.includes(`cotal completion script ${shell}`), shown(old));
  }
  const oldJson = s.run(["completion", "bash", "--json"]);
  // A mode that declares no structured output refuses --json without an envelope, so stdout stays empty.
  check("completion bash --json is refused with nothing on stdout", oldJson.status === 1 && oldJson.stdout === "" && oldJson.stderr.includes("cotal completion script bash"), shown(oldJson));
  const missing = s.run(["completion", "script"]);
  check("completion script without a shell is refused", missing.status === 1 && missing.stdout === "" && /choose a supported shell/.test(missing.stderr), shown(missing));
  const unknownFlag = s.run(["completion", "script", "bash", "--not-a-flag"], { LC_ALL: "C.UTF-8" });
  check("completion script asks to drop an unknown option instead of passing it as another shell", unknownFlag.status === 1 && unknownFlag.stdout === ""
    && /Unknown option '--not-a-flag'\n  drop the unknown option\n/.test(unknownFlag.stderr) && !unknownFlag.stderr.includes("put -- before it"), shown(unknownFlag));
  for (const word of ["tcsh", "bsah"]) {
    const other = s.run(["completion", word]);
    check(`completion ${word} exits 1, writes nothing on stdout, and puts the help on stderr`, other.status === 1 && other.stdout === "" && new RegExp(`no subcommand "${word}"`).test(other.stderr) && /^Usage$/m.test(other.stderr), shown(other));
  }
  const extra = s.run(["completion", "script", "bash", "extra"]);
  check("completion script with a second word is refused", extra.status === 1 && extra.stdout === "" && /takes one operation and one shell/.test(extra.stderr), shown(extra));
  const unknown = s.run(["completion", "script", "tcsh"]);
  check("completion script for an unknown shell is refused", unknown.status === 1 && unknown.stdout === "" && /choose a supported shell/.test(unknown.stderr), shown(unknown));
  const scriptJson = s.run(["completion", "script", "bash", "--json"]);
  check("completion script takes no --json and writes nothing on stdout", scriptJson.status === 1 && scriptJson.stdout === "" && /without --json or --plain/.test(scriptJson.stderr), shown(scriptJson));
  const installJson = s.run(["completion", "install", "bash", "--json"]);
  const bashrc = join(s.home, ".bashrc");
  check("completion install --json is one ok envelope and writes the managed block", installJson.status === 0 && outcomeOf(installJson.stdout) === "ok" && existsSync(bashrc) && readFileSync(bashrc, "utf8").includes(`# >>> cotal completion >>>\nsource '${join(s.xdg, "cotal", "completion.bash")}'\n# <<< cotal completion <<<\n`), shown(installJson));
  // PowerShell takes several seconds to start on a busy computer, and only it knows where its profile is.
  if (process.platform !== "win32") {
    const slow = join(s.home, "slow"), profile = join(s.home, "profile.ps1"), waitedOut = join(s.home, "waited-out");
    mkdirSync(slow);
    // It answers only the question cotal asks, and leaves a file once it has slept to the end.
    writeFileSync(join(slow, "pwsh"), `#!/bin/sh
[ "$*" = '-NoLogo -NoProfile -NonInteractive -Command [Console]::Out.Write($PROFILE.CurrentUserAllHosts)' ] || exit 9
sleep 4 || exit 8
: > '${waitedOut}'
printf %s '${profile}'
`, { mode: 0o755 });
    const waited = s.json({ PATH: `${slow}:${process.env.PATH ?? ""}` });
    check("a PowerShell that takes four seconds to start is waited for", waited.status === 0 && existsSync(waitedOut) && s.shellOf(waited.env, "powershell")?.state === "missing", { waitedOut: existsSync(waitedOut), ...shown(waited) });
  }
  // With no pwsh on PATH there is no profile to wire, so install refuses without guessing one.
  const pwsh = s.run(["completion", "install", "powershell"]);
  check("completion install powershell is refused, naming the supported loading command", pwsh.status === 2 && pwsh.stdout === "" && pwsh.stderr.includes("the supported loading command is: `cotal completion script powershell | Out-String | Invoke-Expression`"), shown(pwsh));
  const fromShell = s.run(["completion", "install"], { SHELL: "/bin/tcsh" });
  check("a SHELL that names an unsupported shell is refused UNSUPPORTED, exit 2, naming it without the whole help",
    fromShell.status === 2 && /completion does not support tcsh, the shell SHELL names/.test(fromShell.stderr) && /UNSUPPORTED/.test(fromShell.stderr) && !/^Usage$/m.test(fromShell.stderr), shown(fromShell));
  const installTcsh = s.run(["completion", "install", "tcsh"]);
  check("completion install for an unknown shell is refused", installTcsh.status === 1 && installTcsh.stdout === "" && /choose a supported shell/.test(installTcsh.stderr) && /pass one of: bash, zsh, fish, powershell/.test(installTcsh.stderr), shown(installTcsh));

  const help = s.run(["help", "completion"]);
  check("help lists script and install", /^\s+script\s/m.test(help.stdout) && /^\s+install\s/m.test(help.stdout), shown(help));
  check("help does not list the replaced shell forms", !/^\s+(bash|zsh|fish|powershell)\s/m.test(help.stdout), shown(help));
  const offered = s.run(["__complete", "completion", ""]);
  check("completion offers script and install, not the replaced forms", /^script\t/m.test(offered.stdout) && /^install\t/m.test(offered.stdout) && !/^bash/m.test(offered.stdout), shown(offered));
  const shells = s.run(["__complete", "completion", "script", ""]);
  check("completion script offers the shells", ["bash", "zsh", "fish", "powershell"].every((shell) => new RegExp(`^${shell}$`, "m").test(shells.stdout)), shown(shells));
}

// A file value completes from the shell's file names on a command with no completer of its own, a
// value that is not a file offers none, and spawn offers a prepared space's personas as persona show
// does. `send -c` and `history` offer the channels those personas declare, and `space delete` offers
// the prepared space, as `space show` does.
{
  const s = sandbox();
  for (const words of [["run", "start", "--file", ""], ["run", "simulate", "p.cotal.js", "--handler", ""], ["auth", "mint", "x", "--out", ""], ["watch", "--creds", ""], ["daemon", "serve", "--daemon-home", ""], ["daemon", "status", "--daemon-home", ""], ["daemon", "setup", "--daemon-home", ""]]) {
    const r = s.run(["__complete", ...words]);
    check(`${words.join(" ")} completes from the shell's file names`, r.status === 0 && r.stdout.trimEnd() === ":default", shown(r));
  }
  const on = s.run(["__complete", "run", "show", "x", "--on", ""]);
  check("run show --on offers no file names", on.status === 0 && on.stdout.trimEnd() === ":nofiles", shown(on));
  const root = join(s.home, "proj");
  mkdirSync(root, { mode: 0o755 });
  const created = s.run(["space", "create", "prep", "--root", root, "--plain"]);
  const persona = s.run(["persona", "create", "alpha", "--prompt", "A", "--subscribe", "general", "--space", "prep", "--plain"]);
  const shown2 = s.run(["__complete", "persona", "show", "--space", "prep", ""]);
  const personas = s.run(["__complete", "spawn", "--space", "prep", ""]);
  check("spawn offers a prepared space's personas, as persona show does", created.status === 0 && persona.status === 0 && /^alpha$/m.test(shown2.stdout) && /^alpha$/m.test(personas.stdout),
    { created: shown(created), persona: shown(persona), show: shown(shown2), spawn: shown(personas) });
  const channels = s.run(["__complete", "send", "--space", "prep", "-c", ""]);
  const history = s.run(["__complete", "history", "--space", "prep", ""]);
  check("send -c and history offer the channels a prepared space's personas declare", /^general$/m.test(channels.stdout) && /^general$/m.test(history.stdout), { send: shown(channels), history: shown(history) });
  const deletable = s.run(["__complete", "space", "delete", ""]);
  check("space delete offers a prepared space, as space show does", /^prep$/m.test(deletable.stdout), shown(deletable));
}

// A completer that fails prints nothing on stdout and exits 1. COTAL_COMPLETE_DEBUG prints why on
// stderr, and an empty value, 0, false or off, in any case, leaves it off.
{
  const s = sandbox();
  const meshes = join(s.home, ".cotal", "meshes");
  mkdirSync(meshes, { recursive: true, mode: 0o700 });
  writeFileSync(join(meshes, "broken.json"), "not json", { mode: 0o600 });
  const complete = (value?: string) => s.run(["__complete", "status", "--space", ""], value === undefined ? {} : { COTAL_COMPLETE_DEBUG: value });
  const unset = complete();
  check("rig: a space completion over a malformed mesh record fails silently with COTAL_COMPLETE_DEBUG unset", unset.status === 1 && unset.stdout === "" && unset.stderr === "", shown(unset));
  for (const value of ["", "0", "false", "off", "FALSE", "Off"]) {
    const r = complete(value);
    check(`COTAL_COMPLETE_DEBUG=${value} prints nothing`, r.status === 1 && r.stdout === "" && r.stderr === "", shown(r));
  }
  for (const value of ["1", "yes"]) {
    const r = complete(value);
    check(`COTAL_COMPLETE_DEBUG=${value} names the malformed record on stderr`, r.status === 1 && r.stdout === "" && r.stderr.startsWith("cotal __complete: ") && r.stderr.includes("broken.json does not parse as a mesh record"), shown(r));
  }
}

// A prepared space record that does not parse is skipped, and the space completion still offers the
// others. Its warning goes to stderr only under COTAL_COMPLETE_DEBUG, as a completer's error does.
{
  const s = sandbox();
  const project = join(s.home, "proj");
  mkdirSync(project);
  const created = spawnSync(process.execPath, [BIN, "space", "create", "kept"], { cwd: project, env: { ...HOST_ENV, HOME: s.home, XDG_CONFIG_HOME: s.xdg, COTAL_HOME: join(s.home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1" }, encoding: "utf8" });
  writeFileSync(join(s.home, ".cotal", "prepared", "space.ffff.json"), "{ not json", { mode: 0o600 });
  const complete = (value?: string) => s.run(["__complete", "use", ""], value === undefined ? {} : { COTAL_COMPLETE_DEBUG: value });
  const unset = complete();
  check("rig: a space completion over a prepared record that does not parse offers the space it can read", created.status === 0 && unset.status === 0 && unset.stdout === "kept\n:nofiles\n", { created: created.stderr.slice(0, 400), unset: shown(unset) });
  check("COTAL_COMPLETE_DEBUG unset writes no warning for the skipped record", unset.stderr === "", shown(unset));
  for (const value of ["", "0", "off", "FALSE"]) {
    const r = complete(value);
    check(`COTAL_COMPLETE_DEBUG=${value} writes no warning for the skipped record`, r.status === 0 && r.stderr === "", shown(r));
  }
  const debug = complete("1");
  check("COTAL_COMPLETE_DEBUG=1 names the skipped record on stderr and still offers the space", debug.status === 0 && debug.stdout === "kept\n:nofiles\n" && debug.stderr.includes("space.ffff.json does not parse as a prepared space record") && debug.stderr.includes("so it is skipped"), shown(debug));
}

// ── A modified owned integration names its way out ──────────────────────────────────────────────────
{
  const s = sandbox();
  const rc = join(s.home, ".bashrc"), stub = join(s.xdg, "cotal", "completion.bash");
  writeFileSync(rc, "export EDITOR=vi\n");
  s.run(["completion", "install", "bash"]);
  writeFileSync(rc, readFileSync(rc, "utf8") + "alias ll='ls -l'\n");
  const installed = { rc: readFileSync(rc, "utf8"), stub: readFileSync(stub, "utf8") };
  writeFileSync(stub, installed.stub + "# my edit\n");
  for (const operation of ["install", "uninstall"]) {
    const r = s.run(["completion", operation, "bash"]);
    check(`${operation} of an edited stub refuses, exit 2, naming --force, and changes nothing`, r.status === 2 && r.stderr.includes(`cotal completion ${operation} bash --force`) && readFileSync(stub, "utf8") === installed.stub + "# my edit\n", shown(r));
  }
  const status = s.run(["completion", "--plain"]);
  check("bare completion offers install and uninstall for the modified integration only with --force",
    /^ {2}cotal completion install bash --force /m.test(status.stdout) && /^ {2}cotal completion uninstall bash --force /m.test(status.stdout) && !/^ {2}cotal completion (?:un)?install bash +[A-Z]/m.test(status.stdout), shown(status));
  const named = s.run(["completion", "install", "bash", "--json"]);
  check("the refusal names the stub, and its JSON carries the way out", named.status === 2 && codeOf(named.stdout) === "CONFLICT" && JSON.parse(named.stdout).error.message.includes(stub) && /--force/.test(JSON.parse(named.stdout).error.remedy ?? ""), shown(named));
  const forced = s.run(["completion", "install", "bash", "--force"]);
  check("install --force rewrites the edited stub and leaves the startup file as it was", forced.status === 0 && readFileSync(stub, "utf8") === installed.stub && readFileSync(rc, "utf8") === installed.rc, shown(forced));
  writeFileSync(rc, installed.rc.replace(/^(source .*)$/m, "$1 && echo edited"));
  const block = s.run(["completion", "install", "bash"]);
  check("install of an edited block refuses, naming the file, the markers and --force",
    block.status === 2 && block.stderr.includes(rc) && block.stderr.includes('"# >>> cotal completion >>>" to "# <<< cotal completion <<<"') && block.stderr.includes("cotal completion install bash --force"), shown(block));
  const rewritten = s.run(["completion", "install", "bash", "--force"]);
  check("install --force rewrites the block and keeps the lines around it", rewritten.status === 0 && readFileSync(rc, "utf8") === installed.rc, shown(rewritten));
  writeFileSync(rc, installed.rc + installed.rc);
  const removed = s.run(["completion", "uninstall", "bash", "--force", "--json"]);
  check("uninstall --force removes both copies of a duplicated block and the stub, and keeps the rest",
    removed.status === 0 && outcomeOf(removed.stdout) === "ok" && JSON.parse(removed.stdout).result.forced === true && readFileSync(rc, "utf8") === "export EDITOR=vi\nalias ll='ls -l'\n".repeat(2) && !existsSync(stub), shown(removed));
  s.run(["completion", "install", "bash"]);
  writeFileSync(rc, readFileSync(rc, "utf8").replace("# <<< cotal completion <<<\n", ""));
  const unclosed = s.run(["completion", "uninstall", "bash", "--force"]);
  check("a block with no end marker is refused even with --force, naming the file to edit", unclosed.status === 2 && unclosed.stderr.includes(`${rc} has no complete block`) && existsSync(stub), shown(unclosed));
  const misplaced = s.run(["completion", "--force"]);
  check("--force is refused where it does not apply", misplaced.status === 1 && /--force applies to completion install and uninstall/.test(misplaced.stderr), shown(misplaced));
}

// ── Receipts say what happened ───────────────────────────────────────────────────────────────────────
{
  const s = sandbox();
  const rc = join(s.home, ".bashrc"), stub = join(s.xdg, "cotal", "completion.bash");
  s.run(["completion", "install", "bash"]);
  const again = s.run(["completion", "install", "bash", "--plain"]);
  check("a repeated install says nothing needed changing, not that material was changed", again.status === 0 && /Nothing needed changing/.test(again.stdout) && !/material was changed/.test(again.stdout), shown(again));
  writeFileSync(rc, readFileSync(rc, "utf8") + `source '${stub}'\n`);
  const blocked = s.run(["completion", "uninstall", "bash"]);
  check("uninstall refuses a hand-added line that sources the stub, naming the file, the line and what to do",
    blocked.status === 2 && blocked.stderr.includes(`${rc} still names this stub outside the cotal block, in "source '${stub}'"`) && blocked.stderr.includes(`remove that line from ${rc} yourself`) && existsSync(stub), shown(blocked));
}

// ── A startup file install created goes with the integration ───────────────────────────────────────
{
  const s = sandbox();
  const rc = join(s.home, ".bashrc");
  const first = s.run(["completion", "install", "bash"]);
  check("install creates a missing .bashrc", first.status === 0 && existsSync(rc), shown(first));
  const gone = s.run(["completion", "uninstall", "bash"]);
  check("uninstall removes the .bashrc install created instead of leaving it empty", gone.status === 0 && !existsSync(rc), shown(gone));
  s.run(["completion", "install", "bash"]);
  writeFileSync(rc, readFileSync(rc, "utf8") + "alias ll='ls -l'\n");
  const kept = s.run(["completion", "uninstall", "bash"]);
  check("it keeps that .bashrc once you added your own lines", kept.status === 0 && readFileSync(rc, "utf8") === "alias ll='ls -l'\n", shown(kept));
  writeFileSync(rc, "");
  s.run(["completion", "install", "bash"]);
  const empty = s.run(["completion", "uninstall", "bash"]);
  check("a .bashrc that was there before install stays, even empty", empty.status === 0 && existsSync(rc) && readFileSync(rc, "utf8") === "", shown(empty));
  const zd = join(s.home, "zd"), zrc = join(zd, ".zshrc");
  mkdirSync(zd, { mode: 0o700 });
  const zInstall = s.run(["completion", "install", "zsh"], { ZDOTDIR: zd });
  const zUninstall = s.run(["completion", "uninstall", "zsh"], { ZDOTDIR: zd });
  check("the same holds for a .zshrc in ZDOTDIR", zInstall.status === 0 && zUninstall.status === 0 && !existsSync(zrc), { install: shown(zInstall), uninstall: shown(zUninstall) });
}

// ── The stubs leave a path value to the shell's file names ─────────────────────────────────────────
{
  const s = sandbox();
  const bin = join(s.home, "bin"), work = join(s.home, "work");
  mkdirSync(bin, { mode: 0o700 });
  mkdirSync(work, { mode: 0o700 });
  writeFileSync(join(bin, "cotal"), `#!/bin/sh\nexec "${process.execPath}" "${BIN}" "$@"\n`, { mode: 0o700 });
  for (const name of ["plain.yaml", "my team.yaml"]) writeFileSync(join(work, name), "");
  const env = { ...HOST_ENV, HOME: s.home, XDG_CONFIG_HOME: s.xdg, COTAL_HOME: join(s.home, ".cotal"), COTAL_SKIP_CONNECTOR_SEED: "1", PATH: `${bin}:${process.env.PATH ?? ""}` };
  const drive = (shell: string, script: string) => spawnSync(shell, shell === "bash" ? ["--norc", "--noprofile", "-c", script] : ["-f", "-c", script], { cwd: work, env, encoding: "utf8", timeout: 60_000 });
  const bash = (words: string, fnArgs = "", line = "") => drive("bash", `source <(cotal completion script bash); COMP_WORDS=(${words}); COMP_CWORD=$(( \${#COMP_WORDS[@]} - 1 )); COMP_LINE=${JSON.stringify(line)}; COMP_POINT=\${#COMP_LINE}; _cotal_complete ${fnArgs}; printf '%s\\n' "\${COMPREPLY[@]}"`);
  const files = bash(`cotal team check ""`);
  check("bash completes file names where the value takes a path, one per file", files.status === 0 && files.stdout.split("\n").filter(Boolean).sort().join("|") === "my team.yaml|plain.yaml", { status: files.status, stdout: files.stdout, stderr: files.stderr.slice(0, 300) });
  const prefix = bash("cotal team check pl");
  check("bash narrows them to the typed prefix", prefix.status === 0 && prefix.stdout === "plain.yaml\n", { status: prefix.status, stdout: prefix.stdout });
  const keys = bash(`cotal config set ""`);
  check("bash offers no file names where the value takes none", keys.status === 0 && keys.stdout.includes("color\n") && !keys.stdout.includes("plain.yaml"), { status: keys.status, stdout: keys.stdout });
  const daemonHome = join(work, "daemon home");
  mkdirSync(daemonHome, { mode: 0o700 });
  const homes = bash(`cotal daemon serve --daemon-home "${join(work, "daemon")}"`);
  check("bash completes an absolute daemon-home directory containing spaces", homes.status === 0 && homes.stdout === `${daemonHome}\n`, { status: homes.status, stdout: homes.stdout });
  const idp = bash(`cotal daemon login --idp ""`);
  check("bash does not offer paths for the daemon's provider URL", idp.status === 0 && idp.stdout.trim() === "", { status: idp.status, stdout: idp.stdout });
  const prepared = s.run(["space", "create", "completion-check", "--root", work]);
  check("fixture: prepare a space for bash persona completion", prepared.status === 0, shown(prepared));
  const leadingSpace = bash("cotal --json watch --space completion-ch");
  check("bash offers the target space after a leading JSON flag", leadingSpace.status === 0 && leadingSpace.stdout === "completion-check\n", shown(leadingSpace));
  const leadingView = bash("cotal --no-color -j -- w --view ro");
  check("bash finds the watch alias after leading flags and their separator", leadingView.status === 0 && leadingView.stdout === "roster\n", shown(leadingView));
  const role = "cotal send --space completion-check --role";
  for (const suffix of ["", "d"]) {
    const attached = bash(`${role} = ${suffix}`, "", `${role}=${suffix}`);
    check(`bash returns only the role suffix for an attached value '${suffix}'`, attached.status === 0 && attached.stdout === "default\n", shown(attached));
  }
  const spaced = bash(`${role} = d`, "", `${role} = d`);
  check("bash does not join a separate equals sign to a role", spaced.status === 0 && !spaced.stdout.includes("default"), shown(spaced));
  writeFileSync(join(work, ".cotal", "agents", "two words.md"), "---\nname: release-check\n---\nReview the release.\n");
  const persona = bash("cotal persona show --space completion-check tw");
  check("bash completes a persona selector with spaces as one candidate", persona.status === 0 && persona.stdout === "two words\n", shown(persona));
  const escaped = bash(`cotal persona show --space completion-check 'two\\ w'`, `cotal 'two\\ w'`);
  check("bash matches a persona selector after a backslash-escaped space", escaped.status === 0 && escaped.stdout === "two words\n", shown(escaped));
  mkdirSync(join(work, ".cotal", "agents", "directory.md"));
  const directory = bash("cotal persona show --space completion-check dir");
  check("bash does not offer a directory as a persona to show", directory.status === 0 && directory.stdout.trim() === "", shown(directory));
  const listed = s.run(["persona", "--space", "completion-check", "--plain"]);
  check("the catalog still reports the directory as unreadable", listed.status === 4 && /directory\s+not set\s+user default\s+unreadable/.test(listed.stdout), shown(listed));
  const zshStub = s.run(["completion", "script", "zsh"]).stdout;
  check("the zsh stub calls _files for a path value", /\[\[ "\$directive" == default \]\] && _files/.test(zshStub), zshStub);
  if (spawnSync("zsh", ["-fc", "true"]).status === 0) {
    const zsh = drive("zsh", `compdef() {}; _describe() { print -r -- "describe"; }; _files() { print -r -- "files"; }; source <(cotal completion script zsh); words=(cotal team check ""); CURRENT=4; _cotal; words=(cotal config set ""); CURRENT=4; _cotal`);
    check("zsh lists files for a path value and only cotal's own candidates otherwise", zsh.status === 0 && zsh.stdout === "files\ndescribe\n", { status: zsh.status, stdout: zsh.stdout, stderr: zsh.stderr.slice(0, 300) });
  } else console.log("  zsh is not installed here, so the stub's _files call was checked only in its text");
}

// ── Values the CLI knows locally ──────────────────────────────────────────────────────────────────
{
  const s = sandbox();
  const prepared = join(s.home, "cc"), registered = join(s.home, "rr");
  mkdirSync(prepared, { mode: 0o700 });
  mkdirSync(registered, { mode: 0o700 });
  // A prepared space, and a space registered by hand with no broker check, holding a persona that declares `review`.
  const setup = [
    s.run(["space", "create", "cc", "--root", prepared]),
    s.run(["space", "add", "rr", "--server", "nats://127.0.0.1:9", "--mode", "open", "--root", registered, "--force", "--yes"]),
    s.run(["persona", "create", "beta", "--prompt", "x", "--subscribe", "review", "--space", "rr"]),
  ];
  check("fixture: a prepared space, a registered one and its persona", setup.every((r) => r.status === 0), setup.map(shown));
  const offered = (words: string[], cursor = "") => {
    const r = s.run(["__complete", ...words, cursor]);
    const lines = r.stdout.split("\n").filter(Boolean);
    return { ...r, values: lines.filter((line) => !line.startsWith(":")).map((line) => line.split("\t")[0]!), directive: lines.at(-1) };
  };
  const exactly = (r: ReturnType<typeof offered>, values: string[]) => r.status === 0 && r.directive === ":nofiles" && [...r.values].sort().join(" ") === [...values].sort().join(" ");
  for (const words of [["config"], ["config", "get"], ["config", "set"], ["status"], ["up"], ["down"], ["watch"], ["history"], ["send"], ["team", "boot"]]) {
    const r = offered([...words, "--space"]);
    check(`${words.join(" ")} --space offers the spaces registered or prepared here`, exactly(r, ["cc", "rr"]), shown(r));
  }
  for (const cmd of ["watch", "status"]) {
    const attached = offered([cmd], "--space=c");
    check(`${cmd} completes an attached space as one word`, exactly(attached, ["--space=cc", "--space=rr"]), shown(attached));
  }
  for (const words of [["watch", "--"], ["version"]]) {
    const other = offered(words, "--space=c");
    check("a positional or undeclared option does not offer attached space names", other.status === 0 && !other.values.includes("--space=cc"), shown(other));
  }
  const short = offered(["status", "-s"]);
  check("-s offers them too", exactly(short, ["cc", "rr"]), shown(short));
  const subs = offered(["config"]);
  check("config offers get, set and unset", exactly(subs, ["get", "set", "unset"]), shown(subs));
  // The legacy `actor` is hidden, so completion offers nothing for it; `auth` carries its verbs.
  const actor = offered(["actor"]);
  check("the hidden legacy actor command completes nothing", !/^(grant|revoke|label|list)$/m.test(actor.stdout), shown(actor));
  for (const sub of ["get", "set", "unset"]) {
    const keys = offered(["config", sub]);
    check(`config ${sub} offers the keys`, exactly(keys, ["harness", "persona", "detach-key", "color", "editor", "name"]), shown(keys));
  }
  const colors = offered(["config", "set", "color"]);
  check("config set color offers the values it accepts", exactly(colors, ["auto", "always", "never"]), shown(colors));
  const harnesses = offered(["config", "set", "harness"]);
  check("config set harness offers the known harnesses", harnesses.status === 0 && ["claude", "opencode"].every((name) => harnesses.values.includes(name)), shown(harnesses));
  const pages = offered(["docs"]);
  check("docs offers the pages, the spec among them", pages.status === 0 && pages.directive === ":nofiles" && ["architecture", "cli", "spec", "lang", "schema"].every((page) => pages.values.includes(page)), shown(pages));
  const afterPage = offered(["docs", "architecture"]);
  check("docs offers nothing after a page", exactly(afterPage, []), shown(afterPage));
  const publicViews = ["feed", "events", "messages", "roster", "channels", "waiting", "dms", "topology"];
  const views = offered(["watch", "--view"]);
  check("watch --view offers its views", exactly(views, publicViews), shown(views));
  const attachedView = offered(["watch"], "--view=ro");
  check("attached watch views keep their option prefix", exactly(attachedView, publicViews.map(view => `--view=${view}`)), shown(attachedView));
  const endedWatch = offered(["watch", "--"], "--view=ro");
  check("watch takes no positional completions after the option separator", exactly(endedWatch, []), shown(endedWatch));
  const modes = offered(["space", "add", "x", "--mode"]);
  check("space add --mode offers its modes", exactly(modes, ["auth", "open", "user"]), shown(modes));
  const history = offered(["history", "--space", "rr"]);
  check("history offers clear, limit and the channels the space's personas declare", exactly(history, ["clear", "limit", "review"]), shown(history));
  const channel = offered(["channel", "remove", "--space", "rr"]);
  check("channel remove offers those channels", exactly(channel, ["review"]), shown(channel));
  for (const [words, values] of [[["send", "--space", "rr", "--channel"], ["review"]], [["chat", "--space", "rr"], ["review"]], [["spawn", "--space", "rr", "--subscribe"], ["review"]],
    [["send", "--space", "cc", "--role"], ["default"]], [["spawn", "--space", "cc", "--role"], ["default"]], [["send", "--space", "nosuch", "--channel"], []]] as const) {
    const r = offered([...words]);
    check(`${words.join(" ")} offers ${values.length ? values.join(" ") : "nothing for a space that does not resolve"}`, exactly(r, [...values]), shown(r));
  }
  for (const [space, flag, value] of [["rr", "channel", "review"], ["cc", "role", "default"]] as const) {
    const words = ["send", "--space", space], cursor = `--${flag}=${value[0]}`;
    const attached = offered(words, cursor), positional = offered([...words, "--"], cursor);
    check(`send completes an attached ${flag} as one word`, exactly(attached, [`--${flag}=${value}`]), shown(attached));
    check(`send does not complete ${flag} in a positional body`, exactly(positional, []), shown(positional));
  }
  // A catalog file name holding a control character is not offered: the shell would write it to the
  // terminal, and a newline or tab would forge another candidate or the directive line.
  const agents = join(prepared, ".cotal", "agents");
  const definition = readFileSync(join(agents, "default.md"), "utf8");
  for (const name of ["\u001b[2Jx", "nl\n:default\nforged", "bidi‮z", "tab\tx"]) writeFileSync(join(agents, `${name}.md`), definition, { mode: 0o600 });
  for (const words of [["persona", "show"], ["persona", "edit"], ["persona", "remove"]]) {
    const r = offered([...words, "--space", "cc"]);
    const directives = r.stdout.split("\n").filter((line) => line.startsWith(":"));
    check(`${words.join(" ")} leaves out a catalog file name with a control character`, exactly(r, ["default"]) && directives.length === 1 && !/[\u0000-\u0009\u000b-\u001f\u007f‮]/u.test(r.stdout), shown(r));
  }
  // The completions of a channel or role the target space's personas declare.
  const declared = [["send", "--space", "cc", "--channel"], ["send", "--space", "cc", "--role"], ["chat", "--space", "cc"], ["history", "--space", "cc"],
    ["channel", "show", "--space", "cc"], ["spawn", "--space", "cc", "--role"], ["spawn", "--space", "cc", "--subscribe"]];
  // A catalog folder that cannot be read is not an empty catalog: the completion fails, so the shell
  // offers nothing, and COTAL_COMPLETE_DEBUG names the folder. Root reads through the mode, so the
  // cell runs only for an ordinary POSIX user.
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const folder = realpathSync(agents);
    chmodSync(agents, 0o000);
    for (const words of [["persona", "show", "--space", "cc"], ["persona", "edit", "--space", "cc"], ["spawn", "--space", "cc"], ...declared]) {
      const r = s.run(["__complete", ...words, ""], { COTAL_COMPLETE_DEBUG: "1" });
      check(`${words.join(" ")} fails its completion on an unreadable catalog folder and names it`,
        r.status === 1 && r.stdout === "" && r.stderr.includes(`cannot read the persona catalog ${folder}: permission denied`), shown(r));
    }
    const quiet = s.run(["__complete", "send", "--space", "cc", "--channel", ""]);
    check("send --channel fails silently on an unreadable catalog folder with COTAL_COMPLETE_DEBUG unset", quiet.status === 1 && quiet.stdout === "" && quiet.stderr === "", shown(quiet));
    chmodSync(agents, 0o700);
  }
  // A persona file that does not parse leaves the declared set incomplete, so those completions fail
  // and name it rather than offer part of it.
  writeFileSync(join(agents, "broken.md"), "no frontmatter\n", { mode: 0o600 });
  for (const words of declared) {
    const r = s.run(["__complete", ...words, ""], { COTAL_COMPLETE_DEBUG: "1" });
    check(`${words.join(" ")} fails its completion on a persona file that does not parse and names it`,
      r.status === 1 && r.stdout === "" && r.stderr.includes(`persona "broken" is unparseable`), shown(r));
  }
  if (process.platform !== "win32") symlinkSync("default.md", join(agents, "linked.md"));
  const names = offered(["persona", "show", "--space", "cc"]);
  check("persona show offers readable regular personas, not malformed files or links", exactly(names, ["default"]), shown(names));
  const remove = offered(["persona", "remove", "--space", "cc"]);
  check("persona remove can still complete a malformed file by name", remove.status === 0 && remove.values.includes("broken"), shown(remove));
  if (process.platform !== "win32") rmSync(join(agents, "linked.md"));
  rmSync(join(agents, "broken.md"));
  // A catalog folder that does not exist is an empty catalog.
  renameSync(agents, `${agents}.away`);
  for (const words of declared) {
    const r = offered(words);
    check(`${words.join(" ")} offers no declared value when the catalog folder does not exist`, exactly(r, words[0] === "history" ? ["clear", "limit"] : []), shown(r));
  }
  renameSync(`${agents}.away`, agents);
  // A path lets the shell complete file names; any other value does not.
  for (const [words, directive] of [[["space", "add", "x", "--root"], ":default"], [["space", "add", "x", "--file"], ":default"], [["channel", "set", "ops", "--creds"], ":default"],
    [["status", "--creds"], ":default"], [["history", "--creds"], ":default"], [["watch", "--creds"], ":default"], [["who", "--creds"], ":default"],
    [["channel", "set", "ops", "--window"], ":nofiles"], [["channel", "set", "ops", "--desc"], ":nofiles"], [["channel", "set", "ops", "--instructions"], ":nofiles"]] as const) {
    const r = offered([...words]);
    check(`${words.join(" ")} ${directive === ":default" ? "offers file names" : "offers no file names"}`, r.status === 0 && r.values.length === 0 && r.directive === directive, shown(r));
  }
}

finish();
