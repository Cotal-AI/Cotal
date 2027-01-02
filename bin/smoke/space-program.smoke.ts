/** What a space leaves running doesn't run from an installation that can't be replaced meanwhile. On every system: a part of a space gets the program that
 *  is held for it, and it is let go again. On Windows: the shipped provider answers in a process that runs from a made-up app, and an update reads what
 *  it started as no Manager of the installation. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { acquireLock, mkSecretDir, registry } from "@cotal-ai/core";
import { extensionsManifestPath } from "@cotal-ai/workspace";
import { holdSpaceProgram, withSpaceProgram, type SpaceProgram } from "@cotal-ai/cli/self-exec";
import { leftAlone } from "../../implementations/cli/src/commands/update-continuity.js";
import { serviceEnvironment } from "../../implementations/cli/src/lib/service-process.js";
import { managerRunsFromItsCopy, supervisorInstallScope, supervisorMayServe } from "../../implementations/cli/src/lib/manager-proc.js";
import { packageIn } from "./_runtime-copies.js";

let checks = 0;
const passed = (name: string) => { checks++; console.log(`space-program: ${name} passed`); };

assert.equal(await holdSpaceProgram(true), undefined);
assert.equal(await withSpaceProgram(argv => argv), undefined);
passed("where nothing else is offered, a part of a space starts from the installation");

const asked: boolean[] = [];
let released = 0, refusal: Error | undefined;
registry.provide({
  provides: [{ kind: "space-program", name: "private-copy" }],
  load: async () => {
    const provider: SpaceProgram = {
      kind: "space-program", name: "private-copy",
      hold: async whole => { asked.push(whole); if (refusal) throw refusal; return { argv: ["node", "entry"], file: path => `copy of ${path}`, release: () => { released++; } }; },
    };
    registry.register(provider);
  },
});
assert.deepEqual(await withSpaceProgram(argv => [argv, released]), [["node", "entry"], 0]);
assert.equal(released, 1);
await assert.rejects(withSpaceProgram(() => { throw new Error("start failed"); }), { message: "start failed" });
assert.equal(released, 2);
(await holdSpaceProgram(true))!.release();
assert.deepEqual([asked, released], [[false, false, true], 3]);
passed("a part starts from the program that is held for it, which is let go after a start and after a failed one");

refusal = new Error("no copy");
let started = false;
await assert.rejects(withSpaceProgram(() => { started = true; }), { message: "no copy" });
assert.deepEqual([started, released], [false, 3]);
passed("without a program nothing is started");

// A created space's Manager gets only this environment and must find the same list of agent apps with it as the command that started it. The settings folder
// of this cell is made up: its path is compared and nothing is read or written there.
const workspace = JSON.stringify(new URL("../../packages/workspace/dist/index.js", import.meta.url).href);
const { APPDATA: appData, XDG_CONFIG_HOME: configHome } = process.env, settings = join(homedir(), "settings-of-this-cell");
process.env.APPDATA = settings;
delete process.env.XDG_CONFIG_HOME;
try {
  const found = spawnSync(process.execPath, ["--input-type=module", "-e", `console.log((await import(${workspace})).extensionsManifestPath())`],
    { env: serviceEnvironment({ launch: { type: "process", executable: process.execPath, args: [], cwd: homedir() } }), encoding: "utf8", timeout: 60_000, windowsHide: true });
  assert.equal(found.stdout.trim(), extensionsManifestPath(), found.stderr);
  assert.equal(found.stdout.startsWith(settings), process.platform === "win32");
} finally {
  if (appData === undefined) delete process.env.APPDATA; else process.env.APPDATA = appData;
  if (configHome !== undefined) process.env.XDG_CONFIG_HOME = configHome;
}
passed("a part of a created space finds the same list of agent apps as the person's own command");

const windows = process.platform === "win32";
if (windows) {
  const root = realpathSync.native(mkdtempSync(join(homedir(), "spp-"))), home = join(root, "home"), store = join(home, "daemon", "mr");
  const built = (path: string) => JSON.stringify(new URL(`../../${path}`, import.meta.url).href);
  try {
    mkSecretDir(home);
    // The app's folder: its runtime, with the app's own Node beside it.
    const app = packageIn(root, "app/runtime", true), entry = join(app, "dist", "cotal.js"), own = join(root, "app", "node.exe");
    copyFileSync(process.execPath, own);
    const script = join(root, "hold.mjs");
    writeFileSync(script, `import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
process.argv[1] = process.env.ENTRY;
const { registry } = await import(${built("packages/core/dist/index.js")});
const { holdSpaceProgram } = await import(${built("implementations/cli/dist/lib/self-exec.js")});
registry.provide({ provides: [{ kind: "space-program", name: "private-copy" }], load: () => import(${built("bin/dist/daemon/space-program.js")}) });
const told = {}, lock = join(process.env.COTAL_HOME, "daemon", "service-repair.lock");
try {
  const copy = await holdSpaceProgram(process.argv[2] === "whole");
  if (copy) {
    Object.assign(told, { argv: copy.argv, held: existsSync(lock), file: copy.file(join(dirname(dirname(process.argv[1])), "lib", "later.js")) });
    try { copy.file(process.env.COTAL_HOME); } catch (error) { told.outside = error.message; }
    copy.release();
    told.free = !existsSync(lock);
    rmSync(dirname(copy.argv.at(-1)), { recursive: true });
    const again = await holdSpaceProgram();
    told.again = again.argv;
    again.release();
  }
} catch (error) { Object.assign(told, { code: error.code, message: error.message }); }
console.log(JSON.stringify(told));
`);
    const env: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(?:COTAL_|NODE_OPTIONS$)/i.test(name))), COTAL_HOME: home, ENTRY: entry };
    const hold = (whole: boolean, { node = own, from = entry }: { node?: string; from?: string } = {}) => {
      const child = spawnSync(node, [script, ...(whole ? ["whole"] : [])], { env: { ...env, ENTRY: from }, encoding: "utf8", timeout: 120_000, windowsHide: true });
      assert.equal(child.status, 0, child.stderr);
      return JSON.parse(child.stdout) as { argv?: string[]; held?: boolean; file?: string; outside?: string; free?: boolean; again?: string[]; code?: string; message?: string };
    };

    const bare = packageIn(root, "npm/runtime", false);
    copyFileSync(process.execPath, join(root, "npm", "node.exe"));
    assert.deepEqual(hold(true, { node: join(root, "npm", "node.exe"), from: join(bare, "dist", "cotal.js") }), {});
    assert.deepEqual(hold(true, { node: process.execPath }), {});
    assert.ok(!existsSync(join(home, "daemon")));
    passed("Windows: Cotal from npm, and an app that runs on another Node, start from the installation and make nothing");

    const told = hold(true), argv = told.argv!, launcher = argv.at(-1)!, copy = dirname(launcher);
    assert.equal(dirname(copy), store);
    assert.match(basename(copy), /^[a-f0-9]{24}$/);
    assert.equal(argv[0], join(copy, "node.exe"));
    assert.ok(argv.includes("--max-semi-space-size=1"));
    assert.deepEqual([told.held, told.free, told.file, told.outside], [true, true, join(copy, "runtime", "lib", "later.js"), `${home} is not a part of the installed program`]);
    assert.deepEqual(told.again, argv);
    const ran = spawnSync(argv[0]!, argv.slice(1), { env, encoding: "utf8", timeout: 30_000, windowsHide: true });
    assert.equal(ran.stdout.trim(), "first Manager", ran.stderr);
    passed("Windows: a part of a space starts from the private copy of the app and its Node, which is made again when it is gone");

    const lock = acquireLock(join(home, "daemon", "service-repair.lock"), { label: "fixture" });
    try {
      assert.deepEqual(hold(true), { code: "LIFECYCLE_BLOCKED", message: "Cotal is being installed, updated or repaired on this computer, so the space was not started. Nothing else was changed. Try `cotal up` again when that has finished." });
    } finally { lock.release(); }
    passed("Windows: nothing starts while the service is installed, repaired or updated");

    // The readers of this process look in the same home.
    process.env.COTAL_HOME = home;
    const scope = (words: string | readonly string[], from = entry) => supervisorInstallScope(process.pid, 0, words, from);
    const line = [...argv, "__daemon-manager", "--space", "s"];
    assert.equal(scope(line), "foreign");
    assert.equal(scope(line.map(word => `"${word}"`).join(" ")), "foreign");
    assert.equal(scope(line, join(bare, "dist", "cotal.js")), "foreign");
    assert.equal(scope([argv[0]!, entry, "__daemon-manager"]), "local");
    passed("Windows: a Manager from a private copy belongs to no installation that an update replaces");

    assert.equal(scope([...argv, "__machine-manager"]), "unknown");
    const outside = join(root, basename(launcher)), linked = join(root, "linked");
    copyFileSync(launcher, outside);
    assert.equal(scope([argv[0]!, outside, "__daemon-manager"]), "unknown");
    symlinkSync(copy, linked, "junction");
    assert.equal(scope([argv[0]!, join(linked, basename(launcher)), "__daemon-manager"]), "unknown");
    const access = (...change: string[]) => assert.equal(spawnSync(join(process.env.SystemRoot!, "System32", "icacls.exe"), [copy, ...change], { windowsHide: true }).status, 0);
    access("/grant", "*S-1-1-0:(RX)");
    assert.equal(scope(line), "unknown");
    access("/remove:g", "*S-1-1-0");
    assert.equal(scope(line), "foreign");
    const other = join(root, "other-home");
    mkdirSync(other);
    process.env.COTAL_HOME = other;
    assert.equal(scope(line), "unknown");
    process.env.COTAL_HOME = home;
    passed("Windows: a file outside, a link, a folder that others can use, another home and the service's own Manager stay unknown");

    const space = `space-program-${process.pid}`, reason = "no manager";
    assert.deepEqual([supervisorMayServe(space), managerRunsFromItsCopy(space), leftAlone(space, reason)], [false, false, `  ${space}: ${reason}`]);
    const manager = spawn(argv[0]!, ["-e", "console.log('there'); setInterval(() => {}, 1e9)", launcher, "__daemon-manager", "--space", space], { env, stdio: ["ignore", "pipe", "inherit"], windowsHide: true });
    try {
      await once(manager.stdout, "data");
      assert.deepEqual([supervisorMayServe(space), managerRunsFromItsCopy(space), managerRunsFromItsCopy(`${space}-2`)], [false, true, false]);
      const says = `  ${space}: a Manager for it runs on this computer from its own copy of Cotal, which this update doesn't touch.`;
      assert.equal(leftAlone(space, reason), `${says} It stays on its version until you stop the space and run \`cotal up\` again.`);
      assert.equal(leftAlone(space, reason, false), says);
    } finally { manager.kill(); await once(manager, "exit"); }
    passed("Windows: an update leaves such a Manager alone and says so");

    appendFileSync(launcher, "\n");
    assert.equal(scope(line), "unknown");
    rmSync(linked);
    rmSync(store, { recursive: true });
    writeFileSync(store, "");
    const [whole, part] = [hold(true), hold(false)];
    assert.deepEqual([whole.code, part.code], ["DEPENDENCY_UNAVAILABLE", "DEPENDENCY_UNAVAILABLE"]);
    assert.match(whole.message!, /^Cotal couldn't get its own copy of the program ready, so the space was not started: .+[^.]\. Nothing else was changed\. Try `cotal up` again when that is fixed\.$/s);
    assert.match(part.message!, /^Cotal couldn't get its own copy of the program ready, so this part of the space was not started: .+[^.]\. Try again when that is fixed\.$/s);
    passed("Windows: a changed start file is unknown, and a copy that can't be made starts nothing and says why");
  } finally { rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); }
}

const expected = windows ? 11 : 4;
assert.equal(checks, expected);
console.log(`space-program: ${expected} checks passed (${process.platform})`);
