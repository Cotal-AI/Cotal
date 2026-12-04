// Side-by-side connector writes on real processes, from an installed CLI (retention is off in a checkout).
// Usage: node bin/smoke/connector-copy-live.mjs <installed-cotal-ai-root>   (from build-daemon-upgrade-fixture.mjs)
// Every write must leave the copy a live seat launched from byte-for-byte unchanged, publish a new copy, and free the
// old one only once nothing holds it.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";

const installed = process.argv[2];
if (!installed || !existsSync(join(installed, "dist/cotal.js"))) throw new Error("usage: connector-copy-live.mjs <installed cotal-ai root>");
if (!["linux", "darwin"].includes(process.platform)) { console.log("SKIP connector copy cells: POSIX retention only"); process.exit(0); }
const cli = join(installed, "dist/cotal.js");
const version = JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((ok, no) => { const s = createServer(); s.once("error", no); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); });
let passed = 0; const failed = [];
const check = (name, ok, detail = "") => { if (ok) { passed++; console.log(`PASS ${name}`); } else { failed.push(name); console.log(`FAIL ${name}${detail ? ` (${detail})` : ""}`); } };

/** One isolated home with a real broker, a real Manager and a fixture connector added with `cotal ext add`. */
async function world(label) {
  const sb = mkdtempSync(join(tmpdir(), `connector-copy-${label.replace(/[^a-z0-9]+/gi, "-")}-`));
  const root = join(sb, "project"), home = join(sb, "home"), xdg = join(sb, "config"), reports = join(sb, "reports"), src = join(sb, "fixture-connector");
  for (const d of [root, home, xdg, reports, join(src, "dist")]) mkdirSync(d, { recursive: true, mode: 0o700 });
  const env = { PATH: `${dirname(process.execPath)}:/usr/bin:/bin:${process.env.HOME}/.local/bin`, HOME: home, COTAL_HOME: home, XDG_CONFIG_HOME: xdg, XDG_STATE_HOME: join(sb, "state"), XDG_CACHE_HOME: join(sb, "cache"), npm_config_cache: join(sb, "npm"), DO_NOT_TRACK: "1", NO_COLOR: "1" };
  const run = (...args) => {
    const r = spawnSync(process.execPath, [cli, ...args], { cwd: root, env, encoding: "utf8", timeout: 600_000 });
    let doc; try { doc = JSON.parse(r.stdout); } catch { doc = undefined; }
    return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, doc };
  };
  writeFileSync(join(src, "package.json"), JSON.stringify({ name: "copy-fixture-connector", version: "1.0.0", type: "module", main: "dist/index.js", peerDependencies: { "@cotal-ai/core": ">=0.1.0" } }));
  // The seat runs a file inside the connector's own copy and re-reads it, as a Claude seat runs dist/seat.cjs.
  writeFileSync(join(src, "dist/seat.mjs"), "import {readFileSync,writeFileSync} from 'node:fs';import {fileURLToPath} from 'node:url';const me=fileURLToPath(import.meta.url);setInterval(()=>{let ok;try{readFileSync(me);ok=true}catch{ok=false}writeFileSync(process.env.COPY_REPORT,JSON.stringify({entry:me,ok,t:Date.now()}))},300);process.on('SIGTERM',()=>process.exit(0));");
  writeFileSync(join(src, "dist/index.js"), `import {registry} from '@cotal-ai/core';import {fileURLToPath} from 'node:url';const SEAT=fileURLToPath(new URL('./seat.mjs',import.meta.url));registry.register({kind:'connector',name:'copy-fixture',requires:['node'],buildLaunch:o=>({command:process.execPath,args:[SEAT],env:{PATH:process.env.PATH,HOME:process.env.HOME,COPY_REPORT:${JSON.stringify(reports)}+'/'+o.name+'.json'}})});`);
  if (run("ext", "seed").code !== 0) throw new Error(`${label}: seed failed`);
  const added = run("ext", "add", src);
  if (added.code !== 0) throw new Error(`${label}: ext add failed: ${added.out.slice(-400)}`);
  // An install with retention keeps its copies under installs/<key>/sets/<version>. The desktop app's runtime has had
  // one copy at <config>/cotal, so a run on unchanged code reads that layout and the cells show what it does.
  const installs = join(xdg, "cotal/installs");
  const sets = existsSync(installs) ? join(installs, readdirSync(installs)[0], "sets", version) : undefined;
  const space = `copy-${randomUUID().slice(0, 8)}`;
  run("space", "create", space, "--root", root, "--json");
  const up = run("up", "--server", `nats://127.0.0.1:${await freePort()}`, "--detach", "--json");
  if (up.code !== 0) throw new Error(`${label}: up failed: ${up.out.slice(-400)}`);
  let instance;
  const findManager = async () => {
    instance = undefined;
    for (let i = 0; i < 120 && !instance; i++) {
      instance = run("ps", "--space", space, "--json").doc?.result?.managers?.find(m => m.state === "answered")?.instanceId;
      if (!instance) await sleep(250);
    }
    if (!instance) throw new Error(`${label}: Manager did not answer`);
    return instance;
  };
  await findManager();
  const w = {
    sb, run, sets, space, reports,
    get instance() { return instance; },
    /** A `cotal up` Manager is part of its space's stack, so it restarts as the product says: stop it, then `up`.
     *  Its instance id names the service definition and survives a restart, so the process id is compared. */
    async restartManager() {
      const pid = () => run("status", "--space", space, "--json").doc?.result?.stackManager?.pid;
      const before = pid();
      const stopped = run("manager", "stop", "--space", space, "--with-agents", "--yes", "--json");
      if (stopped.code !== 0) return { code: stopped.code, out: stopped.out };
      const again = run("up", "--root", root, "--space", space, "--detach", "--json");
      if (again.code !== 0) return { code: again.code, out: again.out };
      await findManager();
      const after = pid();
      return { code: before && after && after !== before ? 0 : 1, out: `stack Manager pid ${before} -> ${after}` };
    },
    selected: () => sets ? JSON.parse(readFileSync(join(sets, "selection.json"), "utf8")).root : join(xdg, "cotal"),
    copies: () => sets ? readdirSync(sets).filter(n => /^cotal(?:-[a-f0-9]{16})?$/.test(n)).map(n => join(sets, n)) : [join(xdg, "cotal")],
    report: name => { try { return JSON.parse(readFileSync(join(reports, `${name}.json`), "utf8")); } catch { return undefined; } },
    async seat(name) {
      const r = run("spawn", "--space", space, "--on", instance, "--harness", "copy-fixture", "--name", name, "--no-events", "--detach", "--json");
      if (r.code !== 0) throw new Error(`${label}: spawn ${name} failed (exit ${r.code}): ${r.out.split("\n").filter(line => /error|refus|fail|cannot|not /i.test(line)).slice(-6).join(" | ") || r.out.slice(-600)}`);
      for (let i = 0; i < 40 && !w.report(name); i++) await sleep(150);
      return w.report(name)?.entry?.split("/extensions/")[0];
    },
    stop: name => run("stop", name, "--space", space, "--on", instance, "--json"),
    // Each cell's home holds two ~250 MB connector copies, so its sandbox goes with its stack.
    down: () => { run("down", "--yes", "--json"); rmSync(sb, { recursive: true, force: true }); },
  };
  return w;
}

/** Every file under a copy's extensions/, as inode plus content hash, so an in-place rewrite shows. */
function tree(dir) {
  const out = {};
  const walk = p => {
    const s = lstatSync(p);
    const rel = relative(dir, p) || ".";
    if (s.isSymbolicLink()) out[rel] = `link:${readlinkSync(p)}`;
    else if (s.isDirectory()) for (const n of readdirSync(p).sort()) walk(join(p, n));
    else out[rel] = `${s.ino}:${createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 12)}`;
  };
  walk(dir);
  return out;
}
const changed = (a, b) => Object.keys({ ...a, ...b }).filter(k => a[k] !== b[k]);

/** A write while a seat runs: the seat's copy is unchanged, a new copy is selected, the seat keeps reading. */
async function writeCell(label, prepare, write) {
  const w = await world(label);
  try {
    const launch = await w.seat("live_seat");
    check(`${label}: the seat runs from the selected copy`, launch === w.selected(), launch);
    prepare?.(w);
    const before = tree(join(launch, "extensions"));
    const r = write(w);
    check(`${label}: the write succeeds`, r.code === 0, r.out.split("\n").filter(Boolean).slice(-1)[0]);
    await sleep(800);
    const diff = existsSync(launch) ? changed(before, tree(join(launch, "extensions"))) : ["(copy removed)"];
    check(`${label}: the live seat's copy is byte-for-byte unchanged`, diff.length === 0, `${diff.length} changed, e.g. ${diff.slice(0, 2).join(", ")}`);
    check(`${label}: new launches use a new copy`, w.selected() !== launch);
    check(`${label}: the live seat still reads its own files`, w.report("live_seat")?.ok === true);
    return w;
  } catch (error) { w.down(); throw error; }
}

const damageClaude = w => rmSync(join(w.selected(), "extensions/node_modules/@cotal-ai/connector-claude-code/dist/index.js"));

// 1. Repair through the seed's ext add child (the path a damaged built-in takes).
{
  const w = await writeCell("repair", damageClaude, w => w.run("ext", "seed", "--repair"));
  const old = w.report("live_seat").entry.split("/extensions/")[0];
  const fresh = w.selected();
  // A Manager already running keeps the copy it loaded until it restarts: its next seat launches from it too.
  const sameManager = await w.seat("same_manager_seat");
  check("repair: a running Manager keeps launching from its own copy", sameManager === old, sameManager);
  check("repair: both copies are kept while they are in use", existsSync(old) && existsSync(fresh));
  w.stop("live_seat"); w.stop("same_manager_seat");
  await sleep(800);
  check("repair: the running Manager still holds its copy after its seats stop", existsSync(old));
  // Restart the Manager: it starts on the new copy, and its start frees the copy nothing holds any more.
  const restarted = await w.restartManager();
  check("repair: the Manager restarts", restarted.code === 0, restarted.out.split("\n").filter(Boolean).slice(-1)[0]);
  const after = await w.seat("after_restart_seat");
  check("repair: after a restart the Manager launches from the new copy", after === fresh, after);
  check("repair: the earlier copy is freed once nothing holds it", !existsSync(old), w.copies().map(c => c.split("/").pop()).join(","));
  w.stop("after_restart_seat"); w.down();
}

// 2. ext add of another extension while a seat runs.
{
  const w = await writeCell("ext add", undefined, w => {
    const extra = join(w.sb, "extra");
    mkdirSync(join(extra, "dist"), { recursive: true });
    writeFileSync(join(extra, "package.json"), JSON.stringify({ name: "copy-extra-extension", version: "1.0.0", type: "module", main: "dist/index.js", peerDependencies: { "@cotal-ai/core": ">=0.1.0" } }));
    writeFileSync(join(extra, "dist/index.js"), "import {registry} from '@cotal-ai/core';registry.register({kind:'command',name:'copy-extra',describe:'fixture',run:()=>{}});");
    return w.run("ext", "add", extra);
  });
  w.stop("live_seat"); w.down();
}

// 3. ext remove of an unrelated extension while a seat runs.
{
  const w = await world("ext remove");
  try {
    const extra = join(w.sb, "extra");
    mkdirSync(join(extra, "dist"), { recursive: true });
    writeFileSync(join(extra, "package.json"), JSON.stringify({ name: "copy-extra-extension", version: "1.0.0", type: "module", main: "dist/index.js", peerDependencies: { "@cotal-ai/core": ">=0.1.0" } }));
    writeFileSync(join(extra, "dist/index.js"), "import {registry} from '@cotal-ai/core';registry.register({kind:'command',name:'copy-extra',describe:'fixture',run:()=>{}});");
    check("ext remove: setup add", w.run("ext", "add", extra).code === 0);
    const launch = await w.seat("live_seat");
    const before = tree(join(launch, "extensions"));
    const r = w.run("ext", "remove", "copy-extra-extension");
    check("ext remove: the remove succeeds", r.code === 0, r.out.slice(-200));
    await sleep(800);
    const diff = changed(before, tree(join(launch, "extensions")));
    check("ext remove: the live seat's copy is byte-for-byte unchanged", diff.length === 0, `${diff.length} changed`);
    check("ext remove: new launches use a new copy without it", w.selected() !== launch && !existsSync(join(w.selected(), "extensions/node_modules/copy-extra-extension")));
    w.stop("live_seat");
  } finally { w.down(); }
}

// 4. A write that fails leaves the selection and the live copy as they were, and no unpublished copy behind.
{
  const w = await world("failed write");
  try {
    const launch = await w.seat("live_seat");
    const before = tree(join(launch, "extensions")), copies = w.copies().length;
    const r = w.run("ext", "add", join(w.sb, "does-not-exist"));
    check("failed write: the add fails", r.code !== 0);
    check("failed write: the selection did not move", w.selected() === launch);
    check("failed write: the live copy is unchanged", changed(before, tree(join(launch, "extensions"))).length === 0);
    check("failed write: no unpublished copy is left", w.copies().length === copies, w.copies().map(c => c.split("/").pop()).join(","));
    w.stop("live_seat");
  } finally { w.down(); }
}

// 5. An unreadable holder keeps every earlier copy.
{
  const w = await writeCell("unreadable holder", damageClaude, w => w.run("ext", "seed", "--repair"));
  try {
    const old = w.report("live_seat").entry.split("/extensions/")[0];
    w.stop("live_seat");
    await sleep(1200);
    const holders = join(w.sets, "holders");
    writeFileSync(join(holders, `${"f".repeat(32)}.json`), "{not json", { mode: 0o600 });
    // The unreadable holder is the only thing pinning the earlier copy once its seat has stopped and the Manager
    // restarted onto the new one.
    const restarted = await w.restartManager();
    check("unreadable holder: the Manager restarts", restarted.code === 0, restarted.out.split("\n").filter(Boolean).slice(-1)[0]);
    await w.seat("probe_seat");
    check("unreadable holder: the earlier copy is kept", existsSync(old));
    rmSync(join(holders, `${"f".repeat(32)}.json`));
    w.stop("probe_seat");
  } finally { w.down(); }
}

// 6. A malformed inventory reaches the seed's own repair: it is quarantined byte for byte and rebuilt, on a new copy.
{
  const w = await world("malformed inventory");
  try {
    const before = w.selected();
    const damaged = Buffer.from("{ broken");
    writeFileSync(join(before, "extensions/extensions.json"), damaged);
    const r = w.run("ext", "seed", "--repair");
    check("malformed inventory: repair succeeds", r.code === 0, r.out.split("\n").filter(Boolean).slice(-1)[0]);
    const after = w.selected();
    check("malformed inventory: new launches use a new copy", after !== before, after);
    const quarantined = readdirSync(join(after, "extensions")).filter(name => name.startsWith("extensions.json.corrupt."));
    check("malformed inventory: the damaged bytes are quarantined unchanged", quarantined.length === 1 && readFileSync(join(after, "extensions", quarantined[0])).equals(damaged), quarantined.join(","));
    let rebuilt;
    try { rebuilt = JSON.parse(readFileSync(join(after, "extensions/extensions.json"), "utf8")); } catch { rebuilt = undefined; }
    check("malformed inventory: the inventory is rebuilt", Array.isArray(rebuilt?.extensions) && rebuilt.extensions.some(entry => entry.pkg === "@cotal-ai/connector-claude-code"));
  } finally { w.down(); }
}

console.log(`${passed} of ${passed + failed.length} connector copy cells passed${failed.length ? `; failed: ${failed.join(", ")}` : ""}`);
process.exit(failed.length ? 1 : 0);
