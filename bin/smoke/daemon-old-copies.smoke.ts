/** Old private copies of Cotal go when nothing uses them, on Linux, macOS and Windows. The built retention worker makes the copies, and the shipped rules look at them. The cells that say so read
 *  the programs that really run on this computer. */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { globalConfigDir, mkSecretDir } from "@cotal-ai/core";
import { connectorSetKey } from "@cotal-ai/workspace";
import { desktopConfigPath } from "../../extensions/connector-claude-code/src/desktop-config.js";
import { zedSettingsPath } from "../../implementations/acp/src/setup/zed.js";
import { executionDescriptorPath } from "../cotal.js";
import { cleanUpLine } from "../daemon/old-runtimes-watch.js";
import { lookAtRuntimes, removeOldRuntimes, setupFiles, type OldRuntimes } from "../daemon/old-runtimes.js";
import { linuxPrograms, listed, macPrograms, windowsPrograms, type Programs } from "../daemon/running-programs.js";
import { files, node, packageIn, prints, retain, start } from "./_runtime-copies.js";

const linux = process.platform === "linux", windows = process.platform === "win32";
const root = realpathSync.native(mkdtempSync(join(windows ? homedir() : tmpdir(), "doc-")));
const DAY = 86_400_000, HOUR = 3_600_000, now = Date.now();
let checks = 0;
const passed = (name: string) => { checks++; console.log(`daemon-old-copies: ${name} passed`); };
const children: ChildProcess[] = [];
const ended = async (child: ChildProcess) => { if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); await once(child, "exit"); } };

/** A home in which the service made a copy of each version at its time. On Linux the service runs from its copy, elsewhere only its Managers do. */
async function homeWith(name: string, app: string, versions: readonly (readonly [string, number])[]) {
  const home = join(root, name), state = join(home, "daemon"), launchers: Record<string, string> = {};
  for (const folder of [home, state]) mkSecretDir(folder);
  for (const [version, at] of versions) launchers[version] = await install(home, app, version, at);
  const copies = dirname(dirname(Object.values(launchers)[0]!)), key = (version: string) => basename(dirname(launchers[version]!));
  return { home, state, launchers, copies, key };
}
const named = (version: string, folder: string) => writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "cotal-ai", version, type: "module", bin: { cotal: "./dist/cotal.js" } }));
async function install(home: string, app: string, version: string, at: number): Promise<string> {
  named(version, app);
  const launcher = await retain(home, app, linux);
  for (const path of [launcher, node(launcher), dirname(launcher)]) utimesSync(path, at / 1000, at / 1000);
  return launcher;
}

try {
  process.env.XDG_CONFIG_HOME = join(root, "config");
  // Five versions of an app, each installed for ten days. The service runs the last one.
  const app = packageIn(root, "updated", true), addon = join(app, "lib", "some.node");
  if (windows) copyFileSync(fileURLToPath(new URL(`../../packages/workspace/build/Release/win32-${process.arch}/creation.node`, import.meta.url)), addon);
  const { home, state, launchers, copies, key } = await homeWith("home", app, ["1.0.0", "2.0.0", "3.0.0", "4.0.0", "5.0.0"].map((version, at) => [version, now - (60 - 10 * at) * DAY] as const));
  // Beside the copies, Windows keeps the Node of the person's chats, which is none of them.
  const beside = windows ? ["chat-node"] : [];
  for (const folder of beside) mkdirSync(join(copies, folder, "a".repeat(24)), { recursive: true });
  const nothing: Programs = { used: new Set(), chats: [] }, using = (...versions: string[]): Programs => ({ ...nothing, used: new Set(versions.map(key)) });
  const place = { home, state, installed: app, node: node(launchers["5.0.0"]!), now, programs: () => nothing, units: () => [] as string[], setups: () => [] as string[] };
  const why = (more: Partial<OldRuntimes> = {}) => Object.fromEntries([...lookAtRuntimes({ ...place, ...more })].map(([copy, reason]) => [copy.version ?? copy.key, reason]));
  const usual = { "1.0.0": undefined, "2.0.0": undefined, "3.0.0": undefined, "4.0.0": "it is the version before", "5.0.0": "the background service runs it" };
  assert.deepEqual(why(), usual);
  passed("a copy without any use can go; the one that runs and the version before stay");

  const note = join(root, "note.json"), record = join(state, "record.json"), set = join(globalConfigDir(), "installs", connectorSetKey(join(app, "dist", "cotal.js")), "sets", "2.0.0");
  const alone = (reason: string, more?: Partial<OldRuntimes>) => assert.deepEqual(why(more), { ...usual, "2.0.0": reason });
  // JSON doubles the separators of Windows, and letters of a path can come in either case.
  writeFileSync(note, JSON.stringify({ command: node(launchers["2.0.0"]!).toUpperCase() }));
  alone("a program uses it", { programs: () => using("2.0.0") });
  alone("a start line or an app's setup names it", { units: () => [note] });
  alone("a start line or an app's setup names it", { setups: () => [note, join(root, "absent.json")] });
  writeFileSync(record, readFileSync(note));
  alone("a start line or an app's setup names it");
  rmSync(record);
  alone("a chat from the time when it was installed is still open", { programs: () => ({ ...nothing, chats: [now - 45 * DAY] }) });
  mkdirSync(set, { recursive: true, mode: 0o700 });
  alone("a Manager or an agent started under it still runs, or its end could not be shown");
  rmSync(join(root, "config"), { recursive: true });
  named("2.0.0", app); // The service still runs 5.0.0, which is the version before now.
  assert.deepEqual(why(), { ...usual, "2.0.0": "it is installed, or an update can go back to it", "4.0.0": undefined });
  named("5.0.0", app);
  assert.equal(why({ now: now - 35 * DAY })["2.0.0"], "it was replaced less than 7 days ago");
  assert.equal(why({ now: now - 35 * DAY })["1.0.0"], undefined);
  passed("each use alone keeps a copy");

  const signedIn = "a sign-in to this computer from before it was replaced is still open", since = (...signIns: number[]) => why({ programs: () => ({ ...nothing, signIns }) });
  assert.deepEqual(since(now - DAY, now - 45 * DAY), { ...usual, "2.0.0": signedIn, "3.0.0": signedIn });
  assert.deepEqual(since(now - 30 * DAY + HOUR / 2), { ...usual, "3.0.0": signedIn });
  assert.deepEqual(since(now - 30 * DAY + 2 * HOUR), usual);
  passed("a sign-in that began before a version was replaced keeps its copy");

  let asked: readonly string[] | undefined;
  why({ now: now - 51 * DAY, programs: keys => { asked = keys; return nothing; } });
  assert.equal(asked, undefined);
  why({ programs: keys => { asked = keys; return nothing; } });
  assert.deepEqual(asked, ["1.0.0", "2.0.0", "3.0.0"].map(key));
  passed("the programs are read only for copies that nothing else keeps");

  const damaged = join(dirname(launchers["2.0.0"]!), "runtime", "package.json"), whole = readFileSync(damaged), unreadable = join(root, "unreadable.json");
  writeFileSync(damaged, "{");
  assert.deepEqual(why(), { "1.0.0": undefined, "3.0.0": undefined, "4.0.0": usual["4.0.0"], "5.0.0": usual["5.0.0"], [key("2.0.0")]: "its version could not be read" });
  writeFileSync(damaged, whole);
  mkdirSync(unreadable);
  assert.throws(() => why({ setups: () => [unreadable] }), { message: `${unreadable} could not be read` });
  assert.deepEqual(removeOldRuntimes({ ...place, setups: () => [unreadable] }), { removed: [], kept: [], stopped: `${unreadable} could not be read` });
  passed("a copy whose version can't be read stays, and an unreadable setup keeps them all");

  // An installation by npm can go back to the version that its own record names.
  const byNpm = packageIn(root, "prefix/lib/node_modules/cotal-ai", false);
  named("5.0.0", byNpm);
  assert.deepEqual(why({ installed: byNpm }), usual);
  mkdirSync(join(root, "prefix/lib/.cotal-generations"), { mode: 0o755 });
  const descriptor = executionDescriptorPath(byNpm);
  writeFileSync(descriptor, JSON.stringify({ v: 1, generation: { id: "a", version: "5.0.0" }, previous: { id: "b", version: "2.0.0" } }), { mode: 0o600 });
  assert.deepEqual(why({ installed: byNpm }), { ...usual, "2.0.0": "it is installed, or an update can go back to it", "4.0.0": undefined });
  named("1.0.0", byNpm); // The package folder keeps the version of the first installation.
  assert.deepEqual(why({ installed: byNpm }), { ...usual, "2.0.0": "it is installed, or an update can go back to it", "4.0.0": undefined });
  writeFileSync(descriptor, JSON.stringify({ v: 1, generation: { id: "a", version: "5.0.0" } }));
  assert.deepEqual(why({ installed: byNpm }), { ...usual, "1.0.0": "it is installed, or an update can go back to it", "4.0.0": undefined });
  writeFileSync(descriptor, "{");
  assert.throws(() => why({ installed: byNpm }), { message: "the installed version, or the one that an update can go back to, could not be read" });
  passed("the version that an update can go back to stays, and an unreadable record keeps them all");

  // The setups are looked for where the setup of each app writes them.
  const setups = setupFiles(home);
  for (const file of [zedSettingsPath(), desktopConfigPath()]) if (file !== undefined) assert.ok(setups.includes(file), file);
  if (!linux) {
    const unit = join(state, "space.61", "manager-unit.json");
    mkdirSync(dirname(unit));
    writeFileSync(unit, readFileSync(note));
    assert.deepEqual(why({ units: undefined }), { ...usual, "2.0.0": "a start line or an app's setup names it" });
    rmSync(dirname(unit), { recursive: true });
  }
  passed("an app's setup and a Manager's start line are read where they are written");

  const keys = ["1.0.0", "2.0.0", "3.0.0"].map(key);
  if (linux) {
    // A made-up /proc. The files of a program that can't be looked at have no mode.
    const proc = join(root, "proc"), me = process.getuid!(), boot = Math.floor((now - 100 * DAY) / 1000);
    const program = (pid: number, comm: string, { uid = me, cmdline = "", exe = "/usr/bin/other", closed = false } = {}) => {
      const folder = join(proc, String(pid));
      mkdirSync(folder, { recursive: true });
      const write = (file: string, text: string) => { writeFileSync(join(folder, file), text); if (closed) chmodSync(join(folder, file), 0); };
      symlinkSync(exe, join(folder, "exe")); symlinkSync("/", join(folder, "cwd"));
      for (const file of ["maps", "environ"]) write(file, "");
      write("cmdline", cmdline);
      writeFileSync(join(folder, "comm"), `${comm}\n`);
      writeFileSync(join(folder, "status"), `Name:\t${comm}\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
      writeFileSync(join(folder, "stat"), `${pid} (${comm}) S ${Array.from({ length: 18 }, () => "0").join(" ")} ${55 * 86_400 * 100} 0`);
    };
    mkdirSync(proc); writeFileSync(join(proc, "stat"), `cpu 0\nbtime ${boot}\n`);
    program(10, "ssh-agent", { closed: true });
    program(11, "bash", { cmdline: `/x/daemon-runtimes/${key("1.0.0")}/cotal-node\0/x` });
    program(12, "node", { exe: `/x/daemon-runtimes/.aside-${key("3.0.0")}/cotal-node` });
    program(13, "claude");
    program(14, "MainThread", { uid: me + 1, closed: true, cmdline: key("2.0.0") });
    assert.deepEqual(linuxPrograms(keys, proc), { used: new Set([key("1.0.0"), key("3.0.0")]), chats: [(boot + 55 * 86_400) * 1000] });
    program(15, "MainThread", { closed: true });
    assert.equal(linuxPrograms(keys, proc).unread, "MainThread");
    assert.deepEqual(removeOldRuntimes({ ...place, programs: asked => linuxPrograms(asked, proc) }), { removed: [], kept: [], stopped: "the program MainThread could not be looked at" });
    assert.equal(readdirSync(copies).length, 5);
    passed("Linux: a program that can't be looked at keeps every copy only when it may be Cotal's");
  }

  // What ps and lsof print on macOS, for made-up programs.
  const own = process.pid, ps = [`${own} S 00:10 node             node suite HOME=/x`, `   11 Ss 55-01:02:03 2.1.358          claude HOME=/x PATH=/y`, `   12 Z       00:11 node             (node)`,
    `   13 S       00:11 sleep            sleep 900 AGENT_NODE=/x/app-manager-runtimes/${key("1.0.0").toUpperCase()}/cotal-node HOME=/x`, `   14 S    02:03:04 ssh-agent        /usr/bin/ssh-agent -l`];
  const lsof = [`p${own}`, "fcwd", "n/", "p11", "n/y", "p13", `n/x/app-manager-runtimes/.aside-${key("3.0.0")}/file`, "p14", "n/"];
  const onMac = (programs: readonly string[], open: readonly string[] = lsof) => macPrograms(keys, program => (program === "/bin/ps" ? programs : open).join("\n"), 501);
  const mac = onMac(ps);
  assert.deepEqual([mac.used, mac.chats.length, mac.unread], [new Set([key("1.0.0"), key("3.0.0")]), 1, undefined]);
  assert.ok(Math.abs(mac.chats[0]! - (Date.now() - 55 * DAY - HOUR - 123_000)) < 5_000);
  assert.equal(onMac([...ps, "   15 S       00:11 node             node server.js"]).unread, "node");
  assert.equal(onMac([...ps, `   ${process.ppid} S       00:11 codex            codex HOME=/x`]).unread, "codex");
  assert.equal(onMac([...ps, "99999999 S       00:11 codex            codex HOME=/x"]).unread, undefined);
  for (const [programs, open] of [[ps.slice(1), lsof], [ps, lsof.slice(3)], [[], []]] as const) assert.throws(() => onMac(programs, open), { message: "macOS did not list all running programs" });
  passed("macOS: a program of Cotal without an environment or without its files keeps every copy");

  // What Windows lists, for made-up programs. The sign-in of another account is session 3.
  const row = (pid: number, name: string, session: number, since: number | null, command: string | null = null, program: string | null = null) => ({ pid, name, session, since, command, program });
  const rows = [row(4, "System", 0, null), row(5, "svchost.exe", 0, 50), row(6, "csrss.exe", 1, 100), row(own, "node.exe", 1, 900, "node suite"), row(7, "csrss.exe", 3, 200), row(8, "explorer.exe", 3, 300),
    row(9, "cmd.exe", 1, 950, `cmd /c "\\\\?\\C:\\home\\mr\\${key("1.0.0").toUpperCase()}\\node.exe"`), row(10, "node.exe", 1, 950, "node", `C:\\home\\mr\\.aside-${key("3.0.0")}\\node.exe`)];
  const onWindows = (programs: readonly object[] | string) => windowsPrograms(keys, () => typeof programs === "string" ? programs : `\uFEFF${JSON.stringify(programs)}\r\n`, 10);
  assert.deepEqual(onWindows(rows), { used: new Set([key("1.0.0"), key("3.0.0")]), chats: [], signIns: [100] });
  assert.deepEqual(onWindows([...rows, row(11, "sshd-session.exe", 0, 990, "sshd")]).signIns, [100, 10]);
  assert.deepEqual(onWindows([...rows, row(12, "Claude.exe", 3, 990)]), { used: new Set([key("1.0.0"), key("3.0.0")]), chats: [], signIns: [100, 200], unread: "Claude.exe" });
  assert.throws(() => onWindows([...rows, row(13, "winlogon.exe", 1, null)]), { message: "Windows did not say since when somebody is signed in" });
  assert.throws(() => onWindows(rows.slice(4)), { message: "Windows did not list all running programs" });
  passed("Windows: each sign-in with a program of this account counts from its oldest program, and session 0 from the start of the computer");

  // A reader that prints something secret and then fails, and one that prints it in place of a list.
  const secret = ["made", "up", "secret"].join("-"), fails = () => listed(process.execPath, ["-e", "process.stdout.write(['made','up','secret'].join('-')); process.stderr.write(['made','up','secret'].join('-')); process.exitCode = 1"]);
  for (const programs of [() => macPrograms(keys, fails, 501), () => windowsPrograms(keys, fails), () => onWindows(`${secret} {`)]) {
    let thrown: unknown;
    try { programs(); } catch (error) { thrown = error; }
    assert.ok(thrown instanceof Error);
    assert.ok(!inspect(thrown, { depth: 9, showHidden: true }).includes(secret), "the secret is in the error");
    const done = removeOldRuntimes({ ...place, programs });
    assert.deepEqual(done.removed, []);
    assert.match(cleanUpLine(done)!, /^daemon: old copies of Cotal were left as they are: (?:node(?:\.exe)? could not list the running programs|Windows did not list all running programs)$/);
  }
  passed("what a failed reader printed is in no error and no line of the log");

  const untouched = files(copies);
  let looks = 0;
  const back = removeOldRuntimes({ ...place, programs: () => ++looks === 1 ? nothing : using("1.0.0", "2.0.0", "3.0.0") });
  assert.deepEqual([looks, back.removed, back.kept.slice(0, 3)], [2, [], ["1.0.0", "2.0.0", "3.0.0"].map(version => ({ version, reason: "a program uses it" }))]);
  assert.deepEqual(files(copies), untouched);
  looks = 0;
  assert.throws(() => removeOldRuntimes({ ...place, programs: () => { if (++looks === 2) throw new Error("fixture"); return nothing; } }), /^Error: fixture$/);
  assert.deepEqual(files(copies), untouched);
  writeFileSync(join(state, "service-repair.json"), "{}");
  assert.equal(removeOldRuntimes(place).stopped, "an update or a repair is not finished");
  rmSync(join(state, "service-repair.json"));
  assert.deepEqual(files(copies), untouched);
  passed("a copy that gets used just then comes back unchanged, and an unfinished repair keeps them all");

  // Something lies where the second copy was: the others come back at once, and it does in the next pass.
  looks = 0;
  const obstacle = join(copies, key("2.0.0"));
  assert.throws(() => removeOldRuntimes({ ...place, programs: () => { if (++looks === 2) mkdirSync(join(obstacle, "x"), { recursive: true }); return looks === 1 ? nothing : using("1.0.0", "2.0.0", "3.0.0"); } }), { syscall: "rename" });
  assert.deepEqual(["1.0.0", "3.0.0"].map(version => existsSync(launchers[version]!)), [true, true]);
  rmSync(obstacle, { recursive: true });
  assert.deepEqual(removeOldRuntimes({ ...place, programs: () => using("1.0.0", "2.0.0", "3.0.0") }).removed, []);
  assert.deepEqual(files(copies), untouched);
  passed("a copy that can't come back doesn't keep the others from it, and comes back in the next pass");

  if (!windows) {
    // Something lies where the last copy of a pass would be set aside: the ones before it come back at once.
    const taken = join(copies, `.aside-${key("3.0.0")}`);
    assert.throws(() => removeOldRuntimes({ ...place, programs: () => { mkdirSync(join(taken, "x"), { recursive: true }); return nothing; } }), { syscall: "rename" });
    rmSync(taken, { recursive: true });
    assert.deepEqual(files(copies), untouched);
    passed("a pass that can't set the last copy aside puts the others back");
  }

  // The programs of this computer are read from here on, and the service is where it is on this system.
  const { programs: _, ...read } = place, real = linux ? read : { ...read, node: process.execPath, version: "5.0.0" };
  if (windows) {
    const open = async (options: object, args: string[] = []) => {
      const child = spawn(process.execPath, ["-e", "if (process.env.ADDON) require(process.env.ADDON); console.log('there'); setInterval(() => {}, 1e9)", ...args], { stdio: ["ignore", "pipe", "inherit"], windowsHide: true, ...options });
      children.push(child);
      await once(child.stdout!, "data");
      return child;
    };
    const held = [await open({ cwd: dirname(launchers["1.0.0"]!) }), await open({ env: { SystemRoot: process.env.SystemRoot, ADDON: join(dirname(launchers["3.0.0"]!), "runtime", "lib", "some.node") } })];
    const done = removeOldRuntimes({ ...real, setups: () => [note] });
    assert.deepEqual([done.removed, done.kept.slice(0, 3)], [[], [{ version: "1.0.0", reason: "a program has a file or a folder of it open" }, { version: "2.0.0", reason: "a start line or an app's setup names it" }, { version: "3.0.0", reason: "a program has a file of it loaded" }]]);
    for (const child of held) await ended(child);
    assert.deepEqual(files(copies), untouched);
    passed("Windows: a program that stands in a copy or has loaded a library of it keeps it");
  }

  // One of the programs runs from the first version: a Manager that no service started and no record of one names, as `cotal up` on Windows leaves it.
  assert.deepEqual(readdirSync(state).filter(name => /^(?:service|space)[-.]/.test(name)), []);
  const busy = await start(launchers["1.0.0"]!);
  children.push(busy.child);
  renameSync(join(copies, key("2.0.0")), join(copies, `.gone-${key("2.0.0")}`)); // Cut off while it was being deleted, and after it was set aside.
  rmSync(join(copies, `.gone-${key("2.0.0")}`, "runtime"), { recursive: true });
  renameSync(join(copies, key("3.0.0")), join(copies, `.aside-${key("3.0.0")}`));
  const done = removeOldRuntimes(real), installed = linux ? usual["5.0.0"] : "it is installed, or an update can go back to it";
  assert.deepEqual(done, { removed: ["3.0.0"], kept: [{ version: "1.0.0", reason: "a program uses it" }, { version: "4.0.0", reason: usual["4.0.0"] }, { version: "5.0.0", reason: installed }] });
  assert.deepEqual(readdirSync(copies).sort(), [...["1.0.0", "4.0.0", "5.0.0"].map(key), ...beside].sort());
  assert.ok(Math.abs(lstatSync(dirname(launchers["5.0.0"]!)).mtimeMs - now) < 5_000, "the running version has no new time");
  assert.deepEqual(await busy.load(), [linux ? "first service" : "first Manager", "first, loaded later"]);
  assert.match(cleanUpLine(done)!, /^daemon: removed the old copies of Cotal 3\.0\.0\. Kept: 1\.0\.0 \(a program uses it\), 4\.0\.0 /);
  passed("one pass removes what nothing uses, finishes one that was cut off, and leaves a running program alone");

  const again = await install(home, app, "2.0.0", now);
  assert.equal(again, launchers["2.0.0"]);
  assert.equal(prints(again), linux ? "first service" : "first Manager");
  passed("a version that comes back makes its copy again");

  // The first version was replaced just now, and eight days go by without a new sign-in. Its Manager starts a program after that and ends.
  const late = await homeWith("late", app, [["1.0.0", now - 2 * HOUR], ["2.0.0", Date.now()], ["3.0.0", Date.now() + 1_000]]);
  const later = { ...real, home: late.home, state: late.state, now: Date.now() + 8 * DAY, ...(linux ? { node: node(late.launchers["3.0.0"]!) } : { version: "3.0.0" }) };
  const first = () => [...lookAtRuntimes(later)].find(([copy]) => copy.version === "1.0.0")![1];
  assert.equal(first(), windows ? signedIn : undefined);
  const agent = Number(prints(late.launchers["1.0.0"]!, "--starts", process.execPath).split("\n")[1]);
  try {
    assert.ok(agent > 0);
    assert.equal(first(), windows ? signedIn : "a program uses it");
    assert.deepEqual(removeOldRuntimes(later).removed, []);
    assert.ok(existsSync(late.launchers["1.0.0"]!));
  } finally { process.kill(agent, "SIGKILL"); }
  passed("a program that an old Manager started after the replacement keeps the copy when the Manager has ended");

  const expected = linux ? 17 : 16;
  assert.equal(checks, expected);
  console.log(`daemon-old-copies: ${expected} checks passed`);
} finally {
  for (const child of children) await ended(child);
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
