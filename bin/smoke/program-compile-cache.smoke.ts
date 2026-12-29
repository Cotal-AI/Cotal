/**
 * `cotal` starts from Node's compile cache only in a folder that nobody but this account can have written, and only the background service
 * makes that folder. Every case runs the built command and the built service in a home of its own. Where the folder isn't safe, the answer is
 * the same as without it and nothing in the folder changes.
 *
 * Run: pnpm smoke:program-compile-cache
 */
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { mkSecretDir } from "@cotal-ai/core/secret-fs";
import { createSuite, killAndAwaitExit, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";

const { check, finish } = createSuite();
const windows = process.platform === "win32", mac = process.platform === "darwin";
const bin = realpathSync.native(fileURLToPath(new URL("../", import.meta.url))), cli = join(bin, "dist", "cotal.js");
const { version } = JSON.parse(readFileSync(join(bin, "package.json"), "utf8")) as { version: string };
// On Windows the program has to lie in the profile, so there the profile is the folder that holds this checkout.
const profile = dirname(dirname(bin)), root = realpathSync.native(mkdtempSync(join(windows ? profile : tmpdir(), "pcc-")));
const SYSTEM = /^(path|pathext|systemroot|systemdrive|windir|comspec|username|userdomain|temp|tmp|tmpdir|os|lang)$/i;

interface Home { readonly dir: string; readonly user: string; readonly shared: string; readonly own: string }
function home(name: string): Home {
  const dir = join(root, name), user = windows ? join(dir, "local", "Cotal") : join(dir, ".cotal"), shared = join(user, "compile-cache");
  for (const folder of [dir, join(dir, "run"), user]) mkSecretDir(folder);
  return { dir, user, shared, own: join(shared, `cotal-${version}`) };
}
function environment(at: Home, extra: Record<string, string>): NodeJS.ProcessEnv {
  return smokeTelemetryEnv({
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) => SYSTEM.test(name))),
    HOME: at.dir, USERPROFILE: windows ? profile : at.dir, LOCALAPPDATA: join(at.dir, "local"), APPDATA: join(at.dir, "roaming"),
    XDG_RUNTIME_DIR: join(at.dir, "run"), COTAL_NO_UPDATE_CHECK: "1", COTAL_SKIP_CONNECTOR_SEED: "1", NODE_DEBUG_NATIVE: "COMPILE_CACHE", ...extra,
  });
}
/** One short command. `asked` says whether Node looked for a cache at all, `reused` how many modules it took from its files. Node says so on
 *  the error output, which goes to a file here: through a pipe some of these lines are lost when this side reads slowly. */
function start(at: Home, extra: Record<string, string> = {}) {
  const lines = join(root, "error-output"), out = openSync(lines, "w");
  let ran;
  try { ran = spawnSync(process.execPath, [cli, "--version"], { cwd: at.dir, env: environment(at, extra), encoding: "utf8", timeout: 120_000, stdio: ["pipe", "pipe", out], windowsHide: true }); }
  finally { closeSync(out); }
  const { status, stdout } = ran, stderr = readFileSync(lines, "utf8");
  const count = (what: RegExp): number => stderr.match(what)?.length ?? 0;
  return { status, stdout, asked: /\[compile cache\] (?!Disabled)/.test(stderr), reused: count(/\.\.\. success, size=/g) - count(/ was rejected/g), stderr: stderr.split("\n").filter(line => !line.startsWith("[compile cache]")).join("\n") };
}
/** The background service, until `ready` holds or a minute has passed. */
async function service(at: Home, ready: (said: string) => boolean): Promise<{ held: boolean; said: string }> {
  const child = spawn(process.execPath, [cli, "daemon", "serve"], { cwd: at.dir, env: environment(at, { NODE_DEBUG_NATIVE: "" }), stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  let said = "", held = false;
  child.stdout.on("data", (chunk: Buffer) => { said += chunk; });
  child.stderr.on("data", (chunk: Buffer) => { said += chunk; });
  try {
    for (const until = Date.now() + 60_000; !held && child.exitCode === null && Date.now() < until; await delay(100)) held = said.includes("daemon ready at") && ready(said);
  } finally { await killAndAwaitExit(child); }
  return { held, said };
}
/** Everything below a folder, with each file's size and time. A link is not followed. */
function tree(folder: string): string[] {
  if (!existsSync(folder)) return [];
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).sort().map(name => {
    const info = lstatSync(join(folder, name));
    return `${name} ${info.isFile() ? `${info.size} ${info.mtimeMs}` : info.isDirectory() ? "folder" : "link"}`;
  });
}
/** The files below a folder. One that Node renames meanwhile is gone when it is looked at. */
const files = (folder: string): string[] => existsSync(folder) ? readdirSync(folder, { recursive: true, encoding: "utf8" }).map(name => join(folder, name)).filter(path => lstatSync(path, { throwIfNoEntry: false })?.isFile()) : [];
const same = (left: readonly string[], right: readonly string[]): boolean => JSON.stringify(left) === JSON.stringify(right);
const link = (target: string, path: string): void => symlinkSync(target, path, windows ? "junction" : "dir");

try {
  const main = home("main"), plain = start(main);
  check("a start before the service has run makes no folder", plain.status === 0 && plain.stdout.includes(version) && !plain.asked && !existsSync(main.shared), plain);

  // What can lie there already: caches of other versions, the one of the Claude Code connector, and things that only have such a name.
  const cacheOf = (name: string, day: number): string => {
    const cache = join(main.shared, name), runtime = join(cache, "v24.0.0-x64-0-1000");
    mkdirSync(runtime, { recursive: true, mode: 0o700 });
    writeFileSync(join(runtime, "0a1b2c3d"), "compiled");
    utimesSync(cache, day * 86_400, day * 86_400);
    return cache;
  };
  const [first, second, third, fourth, fifth] = [1, 2, 3, 4, 5].map(day => cacheOf(`cotal-0.${day}.0`, day)) as [string, string, string, string, string];
  const connector = cacheOf("v24.0.0-x64-0-1000", 1), outside = join(root, "outside"), linked = join(main.shared, "cotal-0.0.1"), odd = cacheOf("cotal-0.0.2", 1), alsoOdd = join(main.shared, "cotal-0.0.3");
  mkdirSync(join(outside, "runtime"), { recursive: true });
  writeFileSync(join(outside, "runtime", "kept"), "not a cache");
  link(outside, linked);
  mkdirSync(join(odd, "v24.0.0-x64-0-1000", "deeper"));
  utimesSync(odd, 86_400, 86_400);
  writeFileSync(alsoOdd, "a file");
  chmodSync(main.shared, 0o700);
  const before = tree(main.shared);

  if (mac) {
    const from = Date.now(), ran = await service(main, () => Date.now() - from > 10_000);
    const after = start(main);
    check("on macOS neither the service nor a start has a cache", ran.held && after.status === 0 && after.stdout === plain.stdout && !after.asked && same(tree(main.shared), before), { ran, after });
  } else {
    const made = await service(main, () => existsSync(main.own) && !existsSync(third));
    check("the service makes the folder of this version", made.held && lstatSync(main.own).isDirectory(), made.said.slice(-800));
    if (!windows) check("it is this account's alone", (lstatSync(main.own).mode & 0o777) === 0o700, (lstatSync(main.own).mode & 0o777).toString(8));
    check("the two versions before it stay, and older ones go", [fourth, fifth].every(path => existsSync(path)) && [first, second, third].every(path => !existsSync(path)), readdirSync(main.shared));
    check("nothing that isn't such a cache is touched, and no link is followed", files(connector).length === 1 && lstatSync(linked).isSymbolicLink()
      && files(outside).length === 1 && existsSync(join(odd, "v24.0.0-x64-0-1000", "deeper")) && existsSync(alsoOdd), tree(main.shared));

    const filling = start(main), written = tree(main.own), reusing = start(main);
    check("the first start after that fills it", filling.status === 0 && filling.stdout === plain.stdout && files(main.own).length > 50, { count: files(main.own).length, filling });
    check("the next start takes every module from it, with the same answer", reusing.status === 0 && reusing.stdout === plain.stdout && reusing.reused === files(main.own).length && same(tree(main.own), written),
      { reused: reusing.reused, files: files(main.own).length, status: reusing.status, stderr: reusing.stderr });
    console.log(`    ${files(main.own).length} modules, ${files(main.own).reduce((sum, path) => sum + lstatSync(path).size, 0)} bytes`);

    const copy = (name: string): Home => {
      const at = home(name);
      cpSync(main.own, at.own, { recursive: true, preserveTimestamps: true });
      if (!windows) for (const folder of [at.user, at.shared, at.own]) chmodSync(folder, 0o700);
      return at;
    };
    const control = start(copy("control"));
    check("control: the same files in another home are taken too", control.reused === reusing.reused, control);

    const away = (path: string): void => { renameSync(path, `${path}.away`); link(`${path}.away`, path); };
    const elsewhere = join(root, "elsewhere"), theirs = join(root, "theirs");
    for (const folder of [elsewhere, theirs]) mkdirSync(folder, { mode: 0o700 });
    const preload = fileURLToPath(new URL("./fixtures/other-owner.preload.cjs", import.meta.url));
    const otherOwner = (path: string): Record<string, string> => ({ NODE_OPTIONS: `--require=${JSON.stringify(preload)}`, FIXTURE_OTHER_OWNER: path });
    const unsafe: [string, (at: Home) => Record<string, string> | void][] = [
      ["a link in place of this version's folder", at => away(at.own)],
      ["a link in place of the shared folder", at => away(at.shared)],
      ["another Cotal home", () => ({ COTAL_HOME: elsewhere })],
      ["a person who turned the cache off", () => ({ NODE_DISABLE_COMPILE_CACHE: "1" })],
      ...(windows ? [
        ["a program outside the profile", at => ({ USERPROFILE: at.dir })],
      ] as [string, (at: Home) => Record<string, string>][] : [
        ["others who can write to this version's folder", at => chmodSync(at.own, 0o770)],
        ["others who can write to the shared folder", at => chmodSync(at.shared, 0o777)],
        ["others who can write to the Cotal folder", at => chmodSync(at.user, 0o775)],
        ["a folder of somebody else", at => otherOwner(at.own)],
        ["a shared folder of somebody else", at => otherOwner(at.shared)],
        ["a Cotal folder of somebody else, as with sudo", at => otherOwner(at.user)],
      ] as [string, (at: Home) => Record<string, string> | void][]),
    ];
    for (const [index, [what, change]] of unsafe.entries()) {
      const at = copy(`unsafe-${index}`), extra = change(at) || {}, held = tree(at.dir), run = start(at, extra);
      check(`${what}: it starts as without a cache and changes nothing there`, run.status === 0 && run.stdout === plain.stdout && !run.asked && same(tree(at.dir).filter(line => line.includes("compile-cache")), held.filter(line => line.includes("compile-cache"))) && held.length > 50, run);
    }
    const chosen = copy("chosen"), kept = tree(chosen.own), own = start(chosen, { NODE_COMPILE_CACHE: theirs });
    check("a cache folder that the person chose is used, and this one isn't", own.status === 0 && own.stdout === plain.stdout && files(theirs).length > 50 && same(tree(chosen.own), kept), { files: files(theirs).length, own });

    const damaged = copy("damaged");
    for (const path of files(damaged.own)) writeFileSync(path, randomBytes(lstatSync(path).size));
    const past = start(damaged);
    check("damaged files are passed over", past.status === 0 && past.stdout === plain.stdout && past.asked && past.reused === 0, past);

    // The service runs on, so it doesn't wait for its end to write.
    const running = copy("running");
    for (const path of files(running.own)) rmSync(path);
    const wrote = await service(running, () => files(running.own).length > 50);
    check("a program that runs on writes its cache while it runs", wrote.held, { files: files(running.own).length, said: wrote.said.slice(-800) });

    const open = copy("open");
    if (windows) away(open.own); else chmodSync(open.own, 0o770);
    const untouched = tree(open.own), refused = await service(open, said => said.includes("the compile cache of cotal isn't ready"));
    check("the service leaves a folder that isn't safe as it is, and says so", refused.held && same(tree(open.own), untouched) && (windows ? lstatSync(open.own).isSymbolicLink() : (lstatSync(open.own).mode & 0o777) === 0o770), refused.said.slice(-800));
  }
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}
finish();
