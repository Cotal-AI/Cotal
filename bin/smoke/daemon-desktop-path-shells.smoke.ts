/** The desktop PATH read through real login shells, POSIX and not, each with an isolated home that adds one directory. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os, { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { isAbsolute, join } from "node:path";
import { skipSuite } from "@cotal-ai/smoke-kit";

if (process.platform === "win32") skipSuite("daemon-desktop-path-shells: POSIX login shells only");
// Test startup files, not relative entries injected by the smoke runner.
process.env.PATH = (process.env.PATH ?? "").split(":").filter(isAbsolute).join(":");
const which = (name: string): string | undefined => {
  const found = spawnSync("/bin/sh", ["-c", 'command -v "$1"', "sh", name], { encoding: "utf8" }).stdout.trim();
  return found.startsWith("/") ? found : undefined;
};
const shells = ["bash", "zsh", "dash", "nu"].map((name) => ({ name, path: which(name) }));
// Shells with their own startup rules, checked when installed: tcsh reads ~/.login only as a login shell, pwsh honours -l only first.
const optional = ["tcsh", "pwsh"].map((name) => ({ name, path: which(name) })).filter((shell) => shell.path);
const missing = shells.filter((shell) => !shell.path).map((shell) => shell.name);
if (missing.includes("nu")) skipSuite("daemon-desktop-path-shells: nushell (`nu`) is not on PATH, so the non-POSIX login shell cannot be checked");

const root = mkdtempSync(join(tmpdir(), "desktop-path-shells-"));
const realUserInfo = os.userInfo;
const { discoverDesktopApplicationPath } = await import("../daemon/desktop-path.js");
let checked = 0, hostile = 0;
// A sleep only these startup files start, so a survivor is unmistakable.
const leftover = () => spawnSync("/bin/sh", ["-c", "pgrep -x sleep -a -u \"$(id -u)\" || true"], { encoding: "utf8" }).stdout.split("\n").filter((line) => / 317$/.test(line)).length;
for (const [shell, variant] of [...shells.map((s) => [s, "plain"] as const), ...shells.filter((s) => s.name !== "nu").map((s) => [s, "hostile"] as const), ...optional.map((s) => [s, "plain"] as const)]) {
  if (!shell.path) continue;
  const home = join(root, `${shell.name}-${variant}`);
  const added = join(home, "login-bin");
  mkdirSync(join(home, ".config", "nushell"), { recursive: true, mode: 0o700 });
  mkdirSync(added, { mode: 0o700 });
  // The hostile variant waits for input and leaves a background job, as real startup files do.
  const extra = variant === "hostile" ? "read reply\nsleep 317 &\n" : "";
  for (const profile of [".profile", ".bash_profile", ".zprofile"]) writeFileSync(join(home, profile), `export PATH=${added}:$PATH\n${extra}`, { mode: 0o600 });
  writeFileSync(join(home, ".login"), `setenv PATH ${added}:$PATH\n`, { mode: 0o600 });
  writeFileSync(join(home, ".config", "nushell", "env.nu"), `$env.PATH = ($env.PATH | split row (char esep) | prepend '${added}')\n`, { mode: 0o600 });
  writeFileSync(join(home, ".config", "nushell", "config.nu"), "", { mode: 0o600 });
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  delete process.env.ZDOTDIR;
  os.userInfo = ((options?: { encoding: BufferEncoding }) => ({ ...realUserInfo(options), shell: shell.path })) as typeof os.userInfo;
  syncBuiltinESMExports();
  const started = Date.now();
  const discovered = await discoverDesktopApplicationPath();
  const entries = discovered.path.split(":");
  if (variant === "hostile") {
    assert.ok(Date.now() - started < 10_000, `${shell.name}: a startup file that waits for input and leaves a job did not stall the read (${Date.now() - started} ms)`);
    assert.equal(leftover(), 0, `${shell.name}: the job a startup file left behind was stopped with the read`);
    hostile++;
  }
  assert.ok(entries.includes(added), `${shell.name}: the login profile's directory is in ${discovered.path}`);
  assert.ok(entries.length > 1, `${shell.name}: more than the added directory was read`);
  assert.deepEqual(discovered.omittedRelativeEntries, [], `${shell.name}: no unexpanded or relative entry`);
  checked++;
}
try {
  const bash = which("bash");
  if (process.platform === "linux" && bash) await terminalBashCells(bash);
} finally {
  os.userInfo = realUserInfo;
  syncBuiltinESMExports();
  rmSync(root, { recursive: true, force: true });
}
const present = shells.filter((s) => s.path && s.name !== "nu").length;
assert.equal(hostile, present);
assert.equal(checked, shells.length - missing.length + present + optional.length);

async function terminalBashCells(bash: string) {
  const home = join(root, "terminal-bash");
  const login = join(home, "login-bin"), first = join(home, "terminal-first"), second = join(home, "terminal-second");
  for (const dir of [login, first, second]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  os.userInfo = ((options?: { encoding: BufferEncoding }) => ({ ...realUserInfo(options), shell: bash })) as typeof os.userInfo;
  syncBuiltinESMExports();
  const profile = (text = "") => writeFileSync(join(home, ".bash_profile"), `export PATH="$HOME/login-bin:$PATH"\n${text}\n`);
  const bashrc = (text: string) => writeFileSync(join(home, ".bashrc"), `${text}\n`);
  const fixtureEntries = (path: string) => path.split(":").filter(entry => [login, first, second].includes(entry));
  let count = 0;
  const pass = (line: string) => { count++; console.log(`  ✓ ${line}`); };
  const terminalFolders = 'export PATH="$HOME/terminal-first:$HOME/terminal-second:$PATH"';
  profile();
  bashrc(terminalFolders);
  assert.deepEqual(fixtureEntries((await discoverDesktopApplicationPath()).path), [login, first, second]);
  pass("Linux Bash adds terminal-only folders after the login entries, in order");
  profile('source "$HOME/.bashrc"');
  assert.deepEqual(fixtureEntries((await discoverDesktopApplicationPath()).path), [first, second, login]);
  pass("Linux Bash keeps a folder once when the login profile sources Bashrc");

  profile('touch "$HOME/login-ready"\nwhile [ ! -f "$HOME/terminal-ready" ]; do sleep 0.02; done');
  bashrc(`touch "$HOME/terminal-ready"\nwhile [ ! -f "$HOME/login-ready" ]; do sleep 0.02; done\n${terminalFolders}`);
  assert.deepEqual(fixtureEntries((await discoverDesktopApplicationPath(5_000)).path), [login, first, second]);
  pass("Login and terminal Bash can each wait for the other to start");

  profile('source "$HOME/.bashrc"');
  bashrc("shopt -q login_shell || exit 3");
  const fallback = await discoverDesktopApplicationPath();
  assert.deepEqual(fixtureEntries(fallback.path), [login]);
  assert.equal(fallback.terminalPathNote, "Cotal couldn't read the folders your .bashrc adds, so some apps may not be found. Check that file and try again.");
  pass("A failed terminal read names the fallback and preserves the login PATH");

  const terminalProgram = join(home, "needs-terminal");
  writeFileSync(terminalProgram, '#!/bin/sh\ntest -t 1 || { echo "fixture needs a terminal" >&2; exit 1; }\n', { mode: 0o700 });
  for (const [command, diagnostic] of [["/bin/sh", undefined], ['"$HOME/needs-terminal"', "fixture needs a terminal"]] as const) {
    bashrc(`printf '%s\\n' "$$" >> "$HOME/shell.pids"\nexec ${command}`);
    await assert.rejects(discoverDesktopApplicationPath(), (error: unknown) => {
      assert.ok(error instanceof Error && "remedy" in error);
      if (diagnostic) assert.match(error.message, /the login shell .* exited with status 1; its last error output was ".*fixture needs a terminal"; no service was changed$/);
      else assert.match(error.message, /The bash shell exited without returning its PATH\. A startup file may have started another program instead/);
      assert.equal(error.remedy, "Check that your login shell starts successfully, then choose Check again. If a startup file for bash starts another program, make the shell you want your login shell with chsh, or start the program only in a terminal, for example [ -t 1 ] && exec tmux.");
      return true;
    });
    const pids = readFileSync(join(home, "shell.pids"), "utf8").trim().split("\n");
    assert.equal(pids.length, 2);
    for (const pid of pids) await assertStopped(pid);
    rmSync(join(home, "shell.pids"));
    pass(diagnostic ? "A program that needs a terminal retains its diagnostic and gets startup-file advice" : "A replacement shell without a PATH frame gets startup-file advice");
  }
  bashrc('[ -t 1 ] && exec "$HOME/needs-terminal"');
  assert.deepEqual(fixtureEntries((await discoverDesktopApplicationPath()).path), [login]);
  pass("A terminal-guarded handoff leaves the PATH probes alone");

  profile();
  bashrc(`${terminalFolders}\nread reply\nsleep 317 &\nprintf '%s\\n' "$!" > "$HOME/job.pid"`);
  const started = Date.now();
  assert.deepEqual(fixtureEntries((await discoverDesktopApplicationPath()).path), [login, first, second]);
  assert.ok(Date.now() - started < 10_000, "the terminal read did not stall");
  await assertStopped(readFileSync(join(home, "job.pid"), "utf8").trim());
  pass("The terminal read gets EOF and stops a job left by Bashrc");
  console.log(`Linux terminal Bash: ${count} checks passed`);
}

async function assertStopped(pid: string) {
  assert.match(pid, /^[1-9]\d*$/);
  for (let attempt = 0; attempt < 50; attempt++) {
    try { if (/\) [ZX] /.test(readFileSync(`/proc/${pid}/stat`, "utf8"))) return; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  assert.fail(`the fixture process ${pid} is still running`);
}
console.log(`desktop PATH read through ${checked} real login shell setups (${shells.filter((s) => s.path).map((s) => s.name).join(", ")}; ${hostile} with a startup file that waits for input and leaves a job${optional.length ? `; also ${optional.map((s) => s.name).join(", ")}` : ""})${missing.length ? `; not installed: ${missing.join(", ")}` : ""}`);
