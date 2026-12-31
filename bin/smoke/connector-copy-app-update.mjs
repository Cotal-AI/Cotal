// The desktop app's bundled runtime, updated in place while its Manager runs, on real processes.
// Usage: node bin/smoke/connector-copy-app-update.mjs <fixture-dir>   (from build-daemon-upgrade-fixture.mjs)
// The fixture's two builds stand in for the app before and after an update. Each gets the app's own runtime marker
// (`desktop-runtime.json`) and is installed at the same path, as the app's updater replaces its runtime in place.
// With a Manager from the older build still running, the newer build's connector setup and Repair must run, never
// be refused because a Manager runs, and must leave the copy the running Manager loaded unchanged.
import "../../packages/smoke-kit/src/telemetry-env.mjs";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const fixture = process.argv[2];
const builds = fixture && existsSync(fixture) ? readdirSync(fixture).filter(name => /^hoisted-fix2-\d/.test(name)).sort() : [];
if (builds.length !== 2) throw new Error("usage: connector-copy-app-update.mjs <fixture-dir with two hoisted builds>");
if (!["linux", "darwin"].includes(process.platform)) { console.log("SKIP app runtime update cells: POSIX only"); process.exit(0); }
const [before, after] = builds.map(name => join(fixture, name));
const versionOf = dir => JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).version;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((ok, no) => { const s = createServer(); s.once("error", no); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); });
let passed = 0; const failed = [];
const check = (name, ok, detail = "") => { if (ok) { passed++; console.log(`PASS ${name}`); } else { failed.push(name); console.log(`FAIL ${name}${detail ? ` (${detail})` : ""}`); } };

/** Every file under a directory, as inode plus content hash, so an in-place rewrite shows. */
function tree(dir) {
  const out = {};
  const walk = p => {
    const s = lstatSync(p);
    const rel = relative(dir, p) || ".";
    if (s.isSymbolicLink()) out[rel] = "link";
    else if (s.isDirectory()) for (const n of readdirSync(p).sort()) walk(join(p, n));
    else out[rel] = `${s.ino}:${createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 12)}`;
  };
  walk(dir);
  return out;
}

const sb = mkdtempSync(join(tmpdir(), "app-runtime-update-"));
const app = join(sb, "app", "runtime"), root = join(sb, "project"), home = join(sb, "home"), xdg = join(sb, "config");
for (const d of [root, home, xdg]) mkdirSync(d, { recursive: true, mode: 0o700 });
const install = build => {
  if (existsSync(app)) renameSync(app, `${app}.replaced-${randomUUID().slice(0, 8)}`);
  mkdirSync(join(sb, "app"), { recursive: true });
  cpSync(build, app, { recursive: true, verbatimSymlinks: true });
  writeFileSync(join(app, "desktop-runtime.json"), JSON.stringify({ schema: 1, version: versionOf(build) }));
};
const env = { PATH: `${process.execPath.replace(/\/[^/]+$/, "")}:/usr/bin:/bin:${process.env.HOME}/.local/bin`, HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: join(sb, "state"), XDG_CACHE_HOME: join(sb, "cache"), npm_config_cache: join(sb, "npm"), DO_NOT_TRACK: "1", NO_COLOR: "1" };
const run = (...args) => {
  const r = spawnSync(process.execPath, [join(app, "dist/cotal.js"), ...args], { cwd: root, env, encoding: "utf8", timeout: 600_000 });
  let doc; try { doc = JSON.parse(r.stdout); } catch { doc = undefined; }
  return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, doc };
};
const last = out => out.split("\n").map(line => line.trim()).filter(Boolean).slice(-1)[0] ?? "";

try {
  install(before);
  const seeded = run("ext", "seed");
  check(`the app at ${versionOf(before)} sets up its connectors`, seeded.code === 0, last(seeded.out));
  const space = `app-${randomUUID().slice(0, 8)}`;
  run("space", "create", space, "--root", root, "--json");
  const up = run("up", "--server", `nats://127.0.0.1:${await freePort()}`, "--detach", "--json");
  check("its Manager starts", up.code === 0, last(up.out));
  let manager;
  for (let i = 0; i < 120 && !manager; i++) {
    manager = run("ps", "--space", space, "--json").doc?.result?.managers?.find(m => m.state === "answered");
    if (!manager) await sleep(250);
  }
  check("the Manager answers", !!manager);
  const pidOf = () => run("status", "--space", space, "--json").doc?.result?.stackManager?.pid;
  const managerPid = pidOf();
  // The copy the running Manager reads: the retained selection when there is one, else the shared folder.
  const installs = join(xdg, "cotal/installs");
  const loadedCopy = () => {
    if (!existsSync(installs)) return join(xdg, "cotal");
    const sets = join(installs, readdirSync(installs)[0], "sets", versionOf(before));
    return JSON.parse(readFileSync(join(sets, "selection.json"), "utf8")).root;
  };
  const copy = loadedCopy();
  const copyBefore = tree(join(copy, "extensions"));
  console.log(`  Manager pid ${managerPid}, connectors at ${relative(sb, copy)}`);

  // The app updates in place: the same path now holds the newer build, and the older Manager keeps running.
  install(after);
  const setup = run("ext", "seed");
  console.log(`  connector setup after the update: exit ${setup.code}: ${last(setup.out)}`);
  check(`connector setup for ${versionOf(after)} is not refused while the ${versionOf(before)} Manager runs`, setup.code === 0 && !/still runs Cotal/.test(setup.out), last(setup.out));
  const repair = run("ext", "seed", "--repair");
  console.log(`  Repair after the update: exit ${repair.code}: ${last(repair.out)}`);
  check("Repair is not refused while that Manager runs", repair.code === 0 && !/still runs Cotal/.test(repair.out), last(repair.out));
  const copyAfter = existsSync(copy) ? tree(join(copy, "extensions")) : undefined;
  const diff = copyAfter ? Object.keys({ ...copyBefore, ...copyAfter }).filter(k => copyBefore[k] !== copyAfter[k]) : ["(copy removed)"];
  check("the copy the running Manager loaded is byte-for-byte unchanged", diff.length === 0, `${diff.length} changed, e.g. ${diff.slice(0, 2).join(", ")}`);
  check("the older Manager is still running", pidOf() === managerPid, `${managerPid} -> ${pidOf()}`);
} finally {
  run("down", "--yes", "--json");
  rmSync(sb, { recursive: true, force: true });
}
console.log(`${passed} of ${passed + failed.length} app runtime update cells passed${failed.length ? `; failed: ${failed.join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
