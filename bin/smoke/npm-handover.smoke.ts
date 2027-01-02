/** The npm copy hands a person's `cotal` over to the Cotal app on Linux: when, and what comes through. The decisions run on folders this suite builds; the hand-over itself
 *  runs the built bootstrap in a child process, with a stand-in for the app's command that reports what it received. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { emitSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { executionDescriptorPath, handOverToApp, npmCommandLink, npmHandover, selectExecutionProgram, type HandoverIo } from "../cotal.js";
import { journalExecutionTransaction, publishExecutionTransaction, retainExecutionGeneration } from "../execution-transaction.js";
import { answeringCopy } from "../../implementations/cli/src/lib/version.js";

if (process.platform !== "linux") skipSuite("npm-handover smoke: the hand-over is Linux only");

const root = mkdtempSync(join(tmpdir(), "nho-"));
const uid = process.getuid!();
let cells = 0;
const cell = (name: string, run: () => void): void => { run(); cells++; console.log(`PASS ${name}`); };
process.umask(0o022);
const write = (path: string, text: string, mode = 0o644): void => { mkdirSync(dirname(path), { recursive: true, mode: 0o755 }); writeFileSync(path, text, { mode }); chmodSync(path, mode); };

/** A computer with the app at `app` (its version) and an npm copy of `npm` under its own prefix. */
function machine(name: string, app: string | undefined, npm: string) {
  const base = join(root, name), appRoot = join(base, "usr/lib/Cotal"), prefix = join(base, "prefix"), pkg = join(prefix, "lib/node_modules/cotal-ai"), home = join(base, "home");
  if (app !== undefined) {
    write(join(appRoot, "runtime/desktop-runtime.json"), "{}");
    write(join(appRoot, "runtime/package.json"), JSON.stringify({ name: "cotal-ai", version: app }));
    write(join(appRoot, "bin/cotal"), "#!/bin/sh\nexit 0\n", 0o755);
  }
  write(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: npm }));
  mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
  const notes: string[] = [];
  let handed: { file: string; args: string[]; env: NodeJS.ProcessEnv } | undefined;
  const io: HandoverIo = { platform: "linux", env: {}, args: ["status", "--space", "a b"], packageRoot: pkg, selectedRoot: pkg, appRoot,
    appParents: [base, join(base, "usr"), join(base, "usr/lib")], nodeVersion: "22.15.0", home, units: ["shell-config", "config"].map(dir => join(base, dir, "systemd/user/cotal-daemon.service")), locks: "/proc/locks", owner: uid, uid, tty: true,
    execve: (file, args, env) => { handed = { file, args, env }; }, write: line => notes.push(line) };
  return { base, appRoot, pkg, home, io, notes, handed: () => handed };
}
const unit = (home: string, entry: string): void => {
  const source = `[Service]\nExecStart="/usr/bin/node" "${entry}" daemon serve\n`;
  const path = join(home, "unit.service");
  write(path, source, 0o600);
  write(join(home, "daemon/service-unit.json"), JSON.stringify({ v: 1, unit: "cotal.service", unitPath: path, unitSha256: createHash("sha256").update(source).digest("hex"), installedAt: "now" }), 0o600);
};

cell("an app of the same version, and a newer one, take the command", () => {
  for (const [name, app] of [["equal", "0.241.0"], ["newer", "0.242.0"], ["newer major", "1.0.0"]] as const) {
    const m = machine(name, app, "0.241.0");
    assert.deepEqual(npmHandover(m.io, true), { command: join(m.appRoot, "bin/cotal") }, name);
  }
});

cell("the app's runtime marker is large in a real package, and size does not matter for it", () => {
  const m = machine("bigmarker", "0.241.0", "0.241.0");
  write(join(m.appRoot, "runtime/desktop-runtime.json"), JSON.stringify({ files: "x".repeat(1_100_000) }));
  assert.deepEqual(npmHandover(m.io, true), { command: join(m.appRoot, "bin/cotal") });
});

cell("an older app does not take it, and the line says which copy is newer", () => {
  const m = machine("older", "0.240.0", "0.241.0");
  const said = npmHandover(m.io, true) as { note: string };
  assert.match(said.note, /app \(0\.240\.0\) is older than this npm copy \(0\.241\.0\), so the npm copy runs/);
  assert.match((npmHandover(machine("older-major", "0.999.9", "1.0.0").io, true) as { note: string }).note, /app \(0\.999\.9\) is older than this npm copy \(1\.0\.0\)/);
});

cell("every app ancestor must be protected", () => {
  const m = machine("parents", "0.241.0", "0.241.0");
  const command = { command: join(m.appRoot, "bin/cotal") };
  for (const dir of m.io.appParents) {
    chmodSync(dir, 0o775);
    assert.equal(npmHandover(m.io, true), undefined, dir);
    chmodSync(dir, 0o755);
    assert.deepEqual(npmHandover(m.io, true), command, dir);
  }
});

cell("service path overrides must be absolute", () => {
  const m = machine("absolute", "0.241.0", "0.241.0");
  for (const key of ["COTAL_HOME", "XDG_CONFIG_HOME"]) {
    m.io.env = { [key]: "relative" };
    assert.equal(npmHandover(m.io, true), undefined, key);
    m.io.env = { [key]: m.base };
    assert.deepEqual(npmHandover(m.io, true), { command: join(m.appRoot, "bin/cotal") }, key);
  }
});

cell("the published generation version wins over the installed npm manifest", () => {
  const m = machine("selected-generation", "0.241.0", "0.240.0");
  const target = machine("staged-generation", undefined, "0.242.0");
  for (const dir of [m.pkg, target.pkg]) {
    write(join(dir, "dist/cotal.js"), "// fixture bootstrap\n");
    write(join(dir, "dist/cotal-program.js"), "// fixture program\n");
  }
  assert.deepEqual(npmHandover(m.io, true), { command: join(m.appRoot, "bin/cotal") });
  const generation = retainExecutionGeneration(m.pkg, target.pkg);
  publishExecutionTransaction(m.pkg, journalExecutionTransaction(m.pkg, generation));
  m.io.selectedRoot = selectExecutionProgram(m.pkg).root;
  assert.equal(JSON.parse(readFileSync(join(m.pkg, "package.json"), "utf8")).version, "0.240.0");
  assert.match((npmHandover(m.io, true) as { note: string }).note, /app \(0\.241\.0\) is older than this npm copy \(0\.242\.0\)/);
});

cell("Node 22.15 is the hand-over floor even if execve exists", () => {
  const m = machine("node-floor", "0.241.0", "0.241.0");
  m.io.nodeVersion = "22.14.0";
  assert.equal(npmHandover(m.io, true), undefined);
  m.io.nodeVersion = "22.15.0";
  assert.deepEqual(npmHandover(m.io, true), { command: join(m.appRoot, "bin/cotal") });
});

cell("each reason for no hand-over", () => {
  const none = (why: string, m: ReturnType<typeof machine>, marked = true): void => assert.equal(npmHandover(m.io, marked), undefined, why);
  none("no marker: the service, a Manager, an agent or the updater started it", machine("nomark", "0.241.0", "0.241.0"), false);
  none("no app", machine("noapp", undefined, "0.241.0"));
  const other = machine("os", "0.241.0", "0.241.0"); other.io.platform = "darwin"; none("not Linux", other);
  const old = machine("noexecve", "0.241.0", "0.241.0"); old.io.execve = undefined; none("this Node has no process.execve", old);
  const own = machine("isapp", "0.241.0", "0.241.0"); write(join(own.pkg, "desktop-runtime.json"), "{}"); none("this package is the app's own runtime", own);
  const home = machine("daemonhome", "0.241.0", "0.241.0"); home.io.args = ["--daemon-home", "/x", "status"]; none("an explicit daemon home", home);
  const homeEq = machine("daemonhome2", "0.241.0", "0.241.0"); homeEq.io.args = ["--daemon-home=/x"]; none("an explicit daemon home, = form", homeEq);
  const envHome = machine("daemonenv", "0.241.0", "0.241.0"); envHome.io.env = { COTAL_DAEMON_HOME: "/x" }; none("an explicit daemon home in the environment", envHome);
  const wrongOwner = machine("owner", "0.241.0", "0.241.0"); wrongOwner.io.owner = uid + 1; none("the app's files are not owned by the expected owner", wrongOwner);
  const writable = machine("writable", "0.241.0", "0.241.0"); chmodSync(join(writable.appRoot, "bin/cotal"), 0o775); none("the app's command is group writable", writable);
  const folder = machine("folder", "0.241.0", "0.241.0"); chmodSync(join(folder.appRoot, "bin"), 0o777); none("the app's bin folder is world writable", folder);
  const linked = machine("linked", "0.241.0", "0.241.0"); rmSync(join(linked.appRoot, "bin/cotal")); symlinkSync("/bin/true", join(linked.appRoot, "bin/cotal")); none("the app's command is a link", linked);
  const missing = machine("nomarker", "0.241.0", "0.241.0"); rmSync(join(missing.appRoot, "runtime/desktop-runtime.json")); none("the app's runtime marker is gone", missing);
  const odd = machine("oddapp", "0.241", "0.241.0"); none("an odd app version", odd);
  const pre = machine("pre", "0.241.0-beta.1", "0.241.0"); none("a prerelease app version", pre);
  const oddNpm = machine("oddnpm", "0.241.0", "latest"); none("an odd npm version", oddNpm);
  const foreignName = machine("name", "0.241.0", "0.241.0"); write(join(foreignName.pkg, "package.json"), JSON.stringify({ name: "other", version: "0.241.0" })); none("the package is not cotal-ai", foreignName);
  const elsewhere = machine("elsewhere", "0.241.0", "0.241.0"); elsewhere.io.packageRoot = join(elsewhere.base, "somewhere/cotal-ai"); write(join(elsewhere.io.packageRoot, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.241.0" })); none("not npm's layout (lib/node_modules/cotal-ai)", elsewhere);
});

cell("a service that runs from this npm copy keeps it, one that runs from the app or none does not", () => {
  const fromNpm = machine("svc-npm", "0.241.0", "0.241.0"); unit(fromNpm.home, join(fromNpm.pkg, "dist/cotal.js"));
  assert.equal(npmHandover(fromNpm.io, true), undefined, "the unit names this copy");
  const generation = machine("svc-gen", "0.241.0", "0.241.0"); unit(generation.home, join(generation.base, "prefix/lib/.cotal-generations/0123456789abcdef0123456789abcdef/cotal-ai/dist/cotal.js"));
  assert.equal(npmHandover(generation.io, true), undefined, "the unit names a retained generation of this prefix");
  const fromApp = machine("svc-app", "0.241.0", "0.241.0"); unit(fromApp.home, join(fromApp.appRoot, "runtime/dist/cotal.js"));
  assert.ok(npmHandover(fromApp.io, true) && "command" in npmHandover(fromApp.io, true)!, "the unit names the app");
  const noService = machine("svc-none", "0.241.0", "0.241.0");
  assert.ok(npmHandover(noService.io, true) && "command" in npmHandover(noService.io, true)!, "no service at all");
});

cell("a record that cannot be read, or that is changing, keeps the npm copy", () => {
  for (const [name, change] of [
    ["unreadable receipt", (m: ReturnType<typeof machine>) => write(join(m.home, "daemon/service-unit.json"), "{")],
    ["digest differs", (m: ReturnType<typeof machine>) => { unit(m.home, join(m.appRoot, "runtime/dist/cotal.js")); writeFileSync(join(m.home, "unit.service"), "[Service]\nExecStart=\"/x\" \"/y\" daemon\n"); }],
    ["a repair is under way", (m: ReturnType<typeof machine>) => write(join(m.home, "daemon/service-repair.json"), "{}")],
    ["a startup recovery is parked", (m: ReturnType<typeof machine>) => write(join(m.home, "daemon/service-startup-recovery.json"), "{}")],
    ["the unit file is gone", (m: ReturnType<typeof machine>) => { unit(m.home, join(m.appRoot, "runtime/dist/cotal.js")); rmSync(join(m.home, "unit.service")); }],
    ["a unit whose receipt is gone", (m: ReturnType<typeof machine>) => write(m.io.units[0]!, "[Service]\n")],
    ["a unit where systemd looks and this shell does not", (m: ReturnType<typeof machine>) => write(m.io.units[1]!, "[Service]\n")],
    ["a unit without any record", (m: ReturnType<typeof machine>) => { rmSync(join(m.home, "daemon"), { recursive: true }); write(m.io.units[1]!, "[Service]\n"); }],
    ["a unit folder that cannot be read", (m: ReturnType<typeof machine>) => { write(m.io.units[1]!, "[Service]\n"); chmodSync(join(m.base, "config/systemd"), 0o000); }],
    ["the state folder is not a folder", (m: ReturnType<typeof machine>) => { rmSync(join(m.home, "daemon"), { recursive: true }); write(join(m.home, "daemon"), "x"); }],
  ] as const) {
    const m = machine(`rec-${name.replace(/ /g, "-")}`, "0.241.0", "0.241.0"); change(m);
    assert.equal(npmHandover(m.io, true), undefined, name);
    if (existsSync(join(m.base, "config/systemd"))) chmodSync(join(m.base, "config/systemd"), 0o700);
  }
});

cell("the service receipt and unit must both be private", () => {
  const m = machine("private-service", "0.241.0", "0.241.0");
  unit(m.home, join(m.appRoot, "runtime/dist/cotal.js"));
  for (const file of ["daemon/service-unit.json", "unit.service"]) {
    const path = join(m.home, file);
    chmodSync(path, 0o660);
    assert.equal(npmHandover(m.io, true), undefined, file);
    chmodSync(path, 0o600);
    assert.deepEqual(npmHandover(m.io, true), { command: join(m.appRoot, "bin/cotal") }, file);
  }
});

cell("a foreground daemon lock without a unit or receipt keeps the npm copy", () => {
  const m = machine("foreground-daemon", "0.241.0", "0.241.0");
  const lock = join(m.home, "daemon/daemon.lock");
  write(lock, "{}", 0o600);
  assert.equal(npmHandover(m.io, true), undefined);
  write(lock, "", 0o600);
  assert.deepEqual(npmHandover(m.io, true), { command: join(m.appRoot, "bin/cotal") }, "an ended daemon leaves its lock file empty");
  write(m.io.units[0]!, "[Service]\n");
  assert.equal(npmHandover(m.io, true), undefined, "a unit beside an empty lock file still counts");
  rmSync(m.io.units[0]!);
  rmSync(lock);
  assert.deepEqual(npmHandover(m.io, true), { command: join(m.appRoot, "bin/cotal") });
});

cell("the marker is removed whatever is decided, so nothing started later is handed over", () => {
  for (const [name, app] of [["gone-older", "0.240.0"], ["gone-equal", "0.241.0"], ["gone-noapp", undefined]] as const) {
    const m = machine(name, app, "0.241.0"); m.io.env = { COTAL_NPM_COMMAND: "1", KEEP: "yes" };
    handOverToApp(m.io);
    assert.equal(m.io.env.COTAL_NPM_COMMAND, undefined, name);
    assert.equal(m.io.env.KEEP, "yes", "other variables stay");
  }
  const handed = machine("gone-handed", "0.241.0", "0.241.0"); handed.io.env = { COTAL_NPM_COMMAND: "1" };
  handOverToApp(handed.io);
  assert.deepEqual(handed.handed()?.args, [join(handed.appRoot, "bin/cotal"), "status", "--space", "a b"], "the app's command gets the same arguments, spaces kept whole");
  assert.equal(handed.handed()?.env.COTAL_NPM_COMMAND, undefined, "the app does not receive the marker");
});

cell("a marker set by hand does not loop: the app's own program never hands over, and a copy with nothing to hand over to runs", () => {
  const ownRuntime = machine("loop-own", "0.241.0", "0.241.0"); write(join(ownRuntime.pkg, "desktop-runtime.json"), "{}"); ownRuntime.io.env = { COTAL_NPM_COMMAND: "1" };
  handOverToApp(ownRuntime.io);
  assert.equal(ownRuntime.handed(), undefined);
  const noApp = machine("loop-none", undefined, "0.241.0"); noApp.io.env = { COTAL_NPM_COMMAND: "1" };
  handOverToApp(noApp.io);
  assert.equal(noApp.handed(), undefined);
  const twice = machine("loop-twice", "0.241.0", "0.241.0"); twice.io.env = { COTAL_NPM_COMMAND: "1" };
  handOverToApp(twice.io); const first = twice.handed(); handOverToApp(twice.io);
  assert.equal(twice.handed(), first, "the second look finds no marker and hands over nothing more");
});

cell("the line for an older app goes to a terminal only, once, and never with --json", () => {
  const say = (tty: boolean, args: string[]): string[] => { const m = machine(`line-${tty}-${args.join("")}`, "0.240.0", "0.241.0"); m.io.tty = tty; m.io.args = args; m.io.env = { COTAL_NPM_COMMAND: "1" }; handOverToApp(m.io); return m.notes; };
  assert.equal(say(true, ["status"]).length, 1, "a terminal on stderr");
  assert.equal(say(false, ["status"]).length, 0, "no terminal on stderr");
  assert.equal(say(true, ["status", "--json"]).length, 0, "--json");
  assert.equal(say(true, ["status", "-j"]).length, 0, "-j");
  assert.equal(say(true, ["list", "--json=true"]).length, 0, "--json=value");
});

cell("--version says which copy answered, and only the second place says it", () => {
  const app = machine("ver-app", "0.241.0", "0.241.0"); write(join(app.pkg, "desktop-runtime.json"), "{}");
  assert.equal(answeringCopy(app.pkg, app.appRoot, "linux"), "Runs from the Cotal app.");
  const beside = machine("ver-npm", "0.241.0", "0.241.0");
  for (const copy of [beside.pkg, join(beside.base, "shell/cotal-ai"), join(beside.base, "_npx/checkout")])
    assert.equal(answeringCopy(copy, beside.appRoot, "linux"), "Runs from another copy of Cotal, not the Cotal app.");
  const alone = machine("ver-alone", undefined, "0.241.0");
  assert.equal(answeringCopy(alone.pkg, alone.appRoot, "linux"), undefined, "no app on the computer: nothing to tell");
  assert.equal(answeringCopy(app.pkg, app.appRoot, "darwin"), undefined, "not Linux");
});

// The hand-over itself, in a process of its own: the driver calls the real handOverToApp with the real process.execve and a stand-in for the app's command.
const driver = join(import.meta.dirname, "npm-handover-driver.ts");
const installed = (dir: string): void => {
  write(join(dir, "dist/cotal.js"), "// fixture bootstrap\n");
  write(join(dir, "dist/cotal-program.js"), "// fixture program\n");
};
function child(name: string, args: string[], extra: Record<string, string> = {}) {
  const m = machine(name, "0.241.0", "0.241.0"), record = join(m.base, "received.txt"), pidFile = join(m.base, "pid.txt");
  write(join(m.appRoot, "bin/cotal"), [`#!/bin/sh`, `echo "$$" > '${pidFile}'`, `{ echo "args: $#"; for a in "$@"; do echo "arg: $a"; done; echo "marker: ${"$"}{COTAL_NPM_COMMAND-unset}"; echo "stdin: $(cat)"; } > '${record}'`, `exit ${"$"}{APP_EXIT:-0}`, ``].join("\n"), 0o755);
  installed(m.pkg);
  const env = { PATH: process.env.PATH!, COTAL_HOME: m.home, DRIVER_APP_ROOT: m.appRoot, DRIVER_PACKAGE_ROOT: m.pkg, COTAL_NPM_COMMAND: "1", ...extra };
  return { m, record, pidFile, env, args, run: (input = "") => spawnSync(process.execPath, ["--import", "tsx", driver, ...args], { env, input, encoding: "utf8", timeout: 60_000 }) };
}

cell("arguments, stdin and the exit code come through, and the marker does not", () => {
  const c = child("exec-through", ["status", "--space", "a b", "it's", "-j"], { APP_EXIT: "7" });
  const done = c.run("typed input\n");
  assert.equal(done.status, 7, `the app's exit code is the command's: ${done.stderr}`);
  assert.equal(done.stdout, "", "the npm program did not run");
  assert.deepEqual(readFileSync(c.record, "utf8").split("\n").filter(Boolean),
    ["args: 5", "arg: status", "arg: --space", "arg: a b", "arg: it's", "arg: -j", "marker: unset", "stdin: typed input"]);
});

/** npm's own command for a copy: a link in the prefix's bin folder. npm 12 lets it lead straight to the program, an older npm to the start file that sets the marker. */
const npmLink = (pkg: string, name = "cotal", target = "dist/cotal.js"): string => {
  const link = join(pkg, "../../../bin", name);
  mkdirSync(dirname(link), { recursive: true, mode: 0o755 });
  symlinkSync(join(pkg, target), link);
  return link;
};

cell("npm's command is known by its link, and the program's own path, another command and another copy are not", () => {
  const { pkg, base } = machine("link", "0.241.0", "0.241.0"), other = machine("link-other", "0.241.0", "0.241.0");
  installed(pkg); installed(other.pkg);
  const link = npmLink(pkg);
  assert.equal(npmCommandLink(pkg, link), true);
  const own = join(base, "own-cotal"); symlinkSync(link, own);
  assert.equal(npmCommandLink(pkg, own), true, "a person's own link to npm's command");
  assert.equal(npmCommandLink(pkg, join(pkg, "dist/cotal.js")), false, "the background service, managers and agents start this path");
  assert.equal(npmCommandLink(pkg, npmLink(pkg, "cotal-next")), false);
  assert.equal(npmCommandLink(pkg, npmLink(other.pkg)), false);
  assert.equal(npmCommandLink(pkg, join(base, "missing")), false);
});

cell("without the marker, npm's link is enough for the hand-over, and the program's own path is not", () => {
  const c = child("exec-linked", ["status"], { APP_EXIT: "7" });
  delete (c.env as Record<string, string | undefined>).COTAL_NPM_COMMAND;
  const own = c.run();
  assert.match(own.stdout, /npm program ran: status/);
  assert.equal(existsSync(c.record), false);
  Object.assign(c.env, { DRIVER_ENTRY: npmLink(c.m.pkg) });
  const taken = c.run();
  assert.equal(taken.status, 7, taken.stderr);
  assert.equal(taken.stdout, "", "the npm program did not run");
  assert.deepEqual(readFileSync(c.record, "utf8").split("\n").slice(0, 3), ["args: 1", "arg: status", "marker: unset"]);
});

cell("the shell installer's copy is not npm's: its launcher starts the same kind of link, and that copy runs", () => {
  const installer = readFileSync(join(import.meta.dirname, "../../install.sh"), "utf8");
  for (const line of ['ln -sf "../lib/node_modules/$COTAL_PKG/dist/cotal.js" "$INSTALL_DIR/bin/cotal"', 'if [ ! -x "\\$COTAL_ROOT/nodebin/node" ]; then', 'exec "\\$COTAL_ROOT/bin/cotal" "\\$@"'])
    assert.ok(installer.includes(line), `the installer still writes: ${line}`);
  const c = child("exec-shell", ["update", "--self"]), prefix = join(c.m.base, "prefix"), link = npmLink(c.m.pkg);
  delete (c.env as Record<string, string | undefined>).COTAL_NPM_COMMAND;
  Object.assign(c.env, { DRIVER_ENTRY: link });
  assert.equal(npmCommandLink(c.m.pkg, link), true, "without the launcher's Node it is npm's");
  mkdirSync(join(prefix, "nodebin"), { mode: 0o755 }); symlinkSync(process.execPath, join(prefix, "nodebin/node"));
  assert.equal(npmCommandLink(c.m.pkg, link), false);
  const own = c.run();
  assert.equal(own.status, 0, own.stderr);
  assert.match(own.stdout, /npm program ran: update\|--self/);
  assert.equal(existsSync(c.record), false, "the app's command did not run");
});

cell("the built command started through npm's link gives what it starts its own path, so that is not handed over", () => {
  const { pkg, home, base } = machine("exec-built", undefined, "0.241.0"), built = join(import.meta.dirname, "../dist/cotal.js");
  assert.ok(existsSync(built), "the command is built before this suite runs");
  write(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.241.0", type: "module" }));
  mkdirSync(join(pkg, "dist"), { recursive: true, mode: 0o755 }); copyFileSync(built, join(pkg, "dist/cotal.js"));
  write(join(pkg, "dist/cotal-program.js"), "console.log(process.argv[1]);\n");
  // Another home and settings folder: whatever this computer has is not looked at.
  const done = spawnSync(process.execPath, [npmLink(pkg), "status"], { env: { PATH: process.env.PATH!, COTAL_HOME: home, COTAL_DAEMON_HOME: home, XDG_CONFIG_HOME: base }, encoding: "utf8", timeout: 60_000 });
  assert.equal(done.stdout, `${realpathSync(join(pkg, "dist/cotal.js"))}\n`, done.stderr);
});

cell("with nothing to hand over to, the npm program runs and its exit code stands", () => {
  const c = child("exec-none", ["status"]); rmSync(join(c.m.appRoot, "runtime/desktop-runtime.json"));
  const done = c.run();
  assert.equal(done.status, 0);
  assert.match(done.stdout, /npm program ran: status/);
  assert.equal(existsSync(c.record), false, "the app's command did not run");
});

cell("a selection of an older npm install is neither used nor mentioned when the app takes the command", () => {
  const c = child("exec-superseded", ["status"]), target = machine("superseded-target", undefined, "0.241.0");
  installed(target.pkg);
  publishExecutionTransaction(c.m.pkg, journalExecutionTransaction(c.m.pkg, retainExecutionGeneration(c.m.pkg, target.pkg)));
  // npm put another version over the one that the selection was made for, with a bootstrap of its own.
  installed(c.m.pkg); write(join(c.m.pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.240.0" }));
  const taken = c.run();
  assert.equal(taken.status, 0);
  assert.equal(taken.stderr, "", "nothing is said about a program that does not run");
  assert.ok(existsSync(c.record), "the app's command ran");
  rmSync(join(c.m.appRoot, "runtime/desktop-runtime.json"));
  const own = c.run();
  assert.match(own.stderr, /^Ignoring the retained Cotal selection because .*Running the package manager's installed program\.\n$/, "it is said once when this copy runs");
  assert.match(own.stdout, /npm program ran: status/);
});

cell("a damaged selection doesn't keep the command from the app, and is an error when nothing else can run", () => {
  const c = child("exec-damaged", ["status"]);
  write(executionDescriptorPath(c.m.pkg), "{", 0o600);
  const taken = c.run();
  assert.equal(taken.status, 0, taken.stderr);
  assert.equal(taken.stderr, "");
  assert.ok(existsSync(c.record), "the app's command ran");
  rmSync(join(c.m.appRoot, "runtime/desktop-runtime.json"));
  const own = c.run();
  assert.equal(own.status, 1);
  assert.match(own.stderr, /; reinstall with npm install -g cotal-ai@latest\n$/);
  assert.equal(own.stdout, "", "the npm program did not run");
});

cell("an account without a home folder starts the command, with the marker and without", () => {
  const { pkg, home, base } = machine("no-home", "0.241.0", "0.241.0");
  installed(pkg);
  write(join(pkg, "package.json"), JSON.stringify({ name: "cotal-ai", version: "0.241.0", type: "module" }));
  // The bootstrap itself, beside a program that says that it ran.
  copyFileSync(join(import.meta.dirname, "../cotal.ts"), join(pkg, "cotal.ts"));
  write(join(pkg, "cotal-program.ts"), 'console.log(`program ran, marker ${process.env.COTAL_NPM_COMMAND ?? "unset"}`);\n');
  const unmapped = 'import os from "node:os"; import { syncBuiltinESMExports } from "node:module"; os.homedir = () => { throw new Error("no home folder"); }; syncBuiltinESMExports();';
  for (const marker of [{}, { COTAL_NPM_COMMAND: "1" }]) {
    const done = spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), "--import", `data:text/javascript,${encodeURIComponent(unmapped)}`, join(pkg, "cotal.ts"), "status"],
      { env: { PATH: process.env.PATH!, COTAL_HOME: home, XDG_CONFIG_HOME: base, ...marker }, encoding: "utf8", timeout: 60_000 });
    assert.equal(done.stdout, "program ran, marker unset\n", done.stderr);
    assert.equal(done.status, 0);
  }
});

await cell2("the same process takes the signals: the app's command has this process's id, and SIGTERM ends it", async () => {
  const c = child("exec-signal", ["wait"]);
  write(join(c.m.appRoot, "bin/cotal"), `#!/bin/sh\necho "$$" > '${c.pidFile}'\nexec sleep 30\n`, 0o755);
  const proc = spawn(process.execPath, ["--import", "tsx", driver, ...c.args], { env: c.env, stdio: "ignore" });
  const ended = new Promise<[number | null, NodeJS.Signals | null]>(done => proc.on("exit", (code, signal) => done([code, signal])));
  for (let waited = 0; !existsSync(c.pidFile) && waited < 60_000; waited += 100) await new Promise(r => setTimeout(r, 100));
  assert.ok(existsSync(c.pidFile), "the app's command started");
  assert.equal(Number(readFileSync(c.pidFile, "utf8")), proc.pid, "no second process: the pid the app's command sees is the one that was started");
  proc.kill("SIGTERM");
  assert.deepEqual(await ended, [null, "SIGTERM"], "the signal reached the app's command");
});

await cell2("an empty lock file that a starting daemon holds keeps the npm copy, and goes to the app once that process has ended", async () => {
  const m = machine("starting-daemon", "0.241.0", "0.241.0"), lock = join(m.home, "daemon/daemon.lock"), hold = join(m.base, "hold.mjs");
  write(hold, `import { excludeLifetime } from ${JSON.stringify(new URL("../daemon/lifetime.ts", import.meta.url).href)};\nglobalThis.held = excludeLifetime(${JSON.stringify(lock)});\nconsole.log("held");\nsetInterval(() => {}, 1000);\n`);
  const holder = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), hold], { stdio: ["ignore", "pipe", "inherit"] });
  const ended = new Promise<string>(done => holder.on("exit", () => done("ended")));
  try {
    const said = await Promise.race([new Promise<string>(done => holder.stdout.on("data", bytes => done(String(bytes)))), ended,
      new Promise<string>(done => { setTimeout(done, 60_000, "no answer").unref(); })]);
    assert.equal(said, "held\n");
    assert.equal(statSync(lock).size, 0, "the lock is taken and no record is written yet");
    assert.equal(npmHandover(m.io, true), undefined, "the npm copy's service is starting");
  } finally { holder.kill("SIGKILL"); await ended; }
  assert.equal(statSync(lock).size, 0);
  assert.deepEqual(npmHandover(m.io, true), { command: join(m.appRoot, "bin/cotal") }, "nobody holds the same file now");
  assert.equal(npmHandover({ ...m.io, locks: join(m.base, "no-list") }, true), undefined, "without the kernel's list this can't be told");
});

async function cell2(name: string, run: () => Promise<void>): Promise<void> { await run(); cells++; console.log(`PASS ${name}`); }

rmSync(root, { recursive: true, force: true });
emitSentinel({ passed: cells, failed: 0 });
