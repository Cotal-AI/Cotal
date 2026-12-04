// Side-by-side connector writes on real processes, from an installed CLI (retention is off in a checkout).
// Live repair and upgrade: node bin/smoke/connector-copy-live.mjs --upgrade-fixture <fixture-directory>
// Build the fixture on the test OS with build-daemon-upgrade-fixture.mjs --workspace-source.
// Requires Node 22.10+ with npm, a protected nats-server 2.12+ on PATH (or in the fixture), and
// registry.npmjs.org access for public third-party dependencies. Use a disposable OS account.
// The POSIX repair-only matrix also accepts one built <installed-cotal-ai-root>.
// Every write must leave the copy a live seat launched from byte-for-byte unchanged, publish a new copy, and free the
// old one only once nothing holds it.
import { execFile, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve, toNamespacedPath } from "node:path";
import { promisify } from "node:util";
import { connectorCopyRegistry, fixtureNpm } from "./connector-copy-registry.mjs";
import { emitSentinel } from "./sentinel.mjs";

const installed = process.argv[2];
const upgrade = installed === "--upgrade-fixture";
const windows = process.platform === "win32";
if (upgrade ? !process.argv[3] : !installed || !existsSync(join(installed, "dist/cotal.js")) || windows)
  throw new Error("usage: node bin/smoke/connector-copy-live.mjs --upgrade-fixture <fixture directory> (POSIX repair-only matrix also accepts <installed cotal-ai root>)");
const exec = promisify(execFile);
const cli = upgrade ? undefined : join(resolve(installed), "dist/cotal.js");
const version = cli ? packageVersion(dirname(dirname(cli))) : undefined;
function packageVersion(path) { return JSON.parse(readFileSync(join(path, "package.json"), "utf8")).version; }
function seatRoot(report) {
  if (!report?.entry) return;
  for (let at = dirname(report.entry); dirname(at) !== at; at = dirname(at)) {
    if (basename(at) === "extensions" && /^cotal(?:-[a-f0-9]{16})?$/.test(basename(dirname(at)))) return dirname(at);
  }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const freePort = () => new Promise((ok, no) => { const s = createServer(); s.once("error", no); s.listen(0, "127.0.0.1", () => { const p = s.address().port; s.close(() => ok(p)); }); });
let passed = 0; const failed = [];
const check = (name, ok, detail = "") => { if (ok) { passed++; console.log(`PASS ${name}`); } else { failed.push(name); console.log(`FAIL ${name}${detail ? ` (${detail})` : ""}`); } };

async function call(entry, cwd, env, args, showProgress = false) {
  try {
    const pending = exec(process.execPath, [entry, ...args], { cwd, env, windowsHide: true, timeout: 600_000, maxBuffer: 8 * 1024 * 1024 });
    pending.child.stdin.end();
    if (showProgress) {
      pending.child.stdout.pipe(process.stdout, { end: false });
      pending.child.stderr.pipe(process.stderr, { end: false });
    }
    const { stdout, stderr } = await pending;
    return { code: 0, out: stdout + stderr };
  } catch (error) {
    return { code: error.code ?? null, out: `${error.stdout ?? ""}${error.stderr ?? ""}\n${error.message}` };
  }
}

function environment(sb) {
  const home = join(sb, "home"), config = join(sb, "config"), run = join(sb, "run"), temp = join(sb, "tmp");
  for (const folder of [home, config, run, ...(windows ? [temp] : [])]) mkdirSync(folder, { recursive: true, mode: 0o700 });
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(?:SystemRoot|WINDIR|COMSPEC|PATHEXT|SYSTEMDRIVE|HOMEDRIVE|HOMEPATH|USERDOMAIN|USERNAME|LOGONSERVER)$/i.test(key)));
  return { ...inherited, PATH: [dirname(process.execPath), process.env.PATH, join(homedir(), ".local", "bin")].filter(Boolean).join(delimiter),
    HOME: home, USERPROFILE: home, APPDATA: join(home, "roaming"), LOCALAPPDATA: join(home, "local"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"), CODEX_HOME: join(home, ".codex"),
    COTAL_HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: run, XDG_STATE_HOME: join(sb, "state"), XDG_CACHE_HOME: join(sb, "cache"),
    ...(windows ? { TMPDIR: temp, TMP: temp, TEMP: temp } : {}),
    npm_config_cache: join(sb, "npm"), npm_config_userconfig: join(sb, "user.npmrc"), npm_config_globalconfig: join(sb, "global.npmrc"),
    npm_config_audit: "false", npm_config_fund: "false", DO_NOT_TRACK: "1", COTAL_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
}

async function seedFixture(run, src, reports) {
  writeFileSync(join(src, "package.json"), JSON.stringify({ name: "copy-fixture-connector", version: "1.0.0", type: "module", main: "dist/index.js", peerDependencies: { "@cotal-ai/core": ">=0.1.0", "@cotal-ai/connector-core": ">=0.1.0" } }));
  // The seat periodically reads the entry from its own connector copy.
  writeFileSync(join(src, "dist/seat.mjs"), `
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
const entry = fileURLToPath(import.meta.url);
setInterval(() => {
  let ok = false;
  try { readFileSync(entry); ok = true; } catch {}
  writeFileSync(process.env.COPY_REPORT, JSON.stringify({ entry, ok, pid: process.pid, t: Date.now() }));
}, 300);
process.on("SIGTERM", () => process.exit(0));
`);
  writeFileSync(join(src, "dist/index.js"), `
import { registry } from "@cotal-ai/core";
import { launchEnv } from "@cotal-ai/connector-core";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
const seat = fileURLToPath(new URL("./seat.mjs", import.meta.url));
registry.register({ kind: "connector", name: "copy-fixture", requires: ["node"], buildLaunch: o => ({
  command: process.execPath, args: [seat], env: {
    ...launchEnv(), COPY_REPORT: join(${JSON.stringify(reports)}, o.name + ".json"),
  },
}) });
`);
  for (const args of [["ext", "seed"], ["ext", "add", src]]) {
    const result = await run(args);
    if (result.code !== 0) throw new Error(`${args.slice(0, 2).join(" ")} failed: ${result.out.slice(-3000)}`);
  }
}

/** A disposable project with a real broker and Manager. */
async function world(label, shared) {
  const sb = realpathSync.native(mkdtempSync(join(shared?.scratch ?? tmpdir(), `copy-${label.replace(/[^a-z0-9]+/gi, "-")}-`)));
  const root = join(sb, "project"), reports = join(sb, "reports"), src = join(sb, "fixture-connector");
  mkdirSync(root, { mode: 0o700 });
  const env = shared?.env ?? environment(sb), xdg = env.XDG_CONFIG_HOME;
  const entry = shared?.entry ?? cli;
  const run = (...args) => {
    const r = spawnSync(process.execPath, [entry, ...args], { cwd: root, env, encoding: "utf8", timeout: 600_000, windowsHide: true });
    let doc; try { doc = JSON.parse(r.stdout); } catch { doc = undefined; }
    return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`, doc };
  };
  if (shared?.initialize !== false) {
    mkdirSync(shared?.reports ?? reports, { recursive: true, mode: 0o700 });
    mkdirSync(join(src, "dist"), { recursive: true, mode: 0o700 });
    await seedFixture(args => call(entry, root, env, args), src, shared?.reports ?? reports);
  }
  const installs = join(xdg, "cotal", "installs");
  const keys = existsSync(installs) ? readdirSync(installs).filter(name => (windows ? /^[a-f0-9]{24}$/ : /^[a-f0-9]{64}$/).test(name)) : [];
  if ((shared || existsSync(installs)) && keys.length !== 1) throw new Error(`${label}: expected exactly one retained installation, found ${keys.length}`);
  const sets = keys.length ? join(installs, keys[0], "sets", shared?.version ?? version) : undefined;
  const space = `copy-${randomUUID().slice(0, 8)}`;
  const created = run("space", "create", space, "--root", root, "--json");
  if (created.code !== 0) throw new Error(`${label}: space create failed: ${created.out.slice(-2000)}`);
  const up = await call(entry, root, env, ["up", "--server", `nats://127.0.0.1:${await freePort()}`, "--detach", "--json"]);
  if (up.code !== 0) {
    const stopped = run("down", "--with-agents", "--yes", "--json");
    if (stopped.code !== 0) throw new Error(`${label}: up and down failed; keeping ${sb}: ${(up.out + stopped.out).slice(-2000)}`);
    throw new Error(`${label}: up failed: ${up.out.slice(-2000)}`);
  }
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
  try { await findManager(); }
  catch (error) {
    const stopped = run("down", "--with-agents", "--yes", "--json");
    if (stopped.code !== 0) throw new Error(`${label}: Manager did not answer and down failed; keeping ${sb}: ${stopped.out.slice(-2000)}`, { cause: error });
    throw error;
  }
  const w = {
    sb, root, run, sets, space,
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
    selected: () => sets ? realpathSync.native(JSON.parse(readFileSync(join(sets, "selection.json"), "utf8")).root) : join(xdg, "cotal"),
    copies: () => sets ? readdirSync(sets).filter(n => /^cotal(?:-[a-f0-9]{16})?$/.test(n)).map(n => join(sets, n)) : [join(xdg, "cotal")],
    report: name => { try { return JSON.parse(readFileSync(join(shared?.reports ?? reports, `${name}.json`), "utf8")); } catch { return undefined; } },
    async seat(name) {
      const r = run("spawn", "--space", space, "--on", instance, "--harness", "copy-fixture", "--name", name, "--no-events", "--detach", "--json");
      if (r.code !== 0) throw new Error(`${label}: spawn ${name} failed (exit ${r.code}): ${r.out.split("\n").filter(line => /error|refus|fail|cannot|not /i.test(line)).slice(-6).join(" | ") || r.out.slice(-600)}`);
      for (let i = 0; i < 40 && !w.report(name); i++) await sleep(150);
      const launched = seatRoot(w.report(name));
      return launched && realpathSync.native(launched);
    },
    stop: name => run("stop", name, "--space", space, "--on", instance, "--json"),
    // Each cell's home holds two ~250 MB connector copies, so its sandbox goes with its stack.
    down: () => {
      const result = run("down", "--with-agents", "--yes", "--json");
      if (result.code !== 0) throw new Error(`${label}: down failed; keeping ${sb}: ${result.out.slice(-2000)}`);
      rmSync(sb, { recursive: true, force: true, maxRetries: 5 });
    },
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
    const beforeWrite = w.report("live_seat");
    const r = write(w);
    const afterWrite = Math.max(Date.now(), w.report("live_seat")?.t ?? 0);
    check(`${label}: the write succeeds`, r.code === 0, r.out.split("\n").filter(Boolean).slice(-1)[0]);
    await sleep(800);
    const diff = existsSync(launch) ? changed(before, tree(join(launch, "extensions"))) : ["(copy removed)"];
    check(`${label}: the live seat's copy is byte-for-byte unchanged`, diff.length === 0, `${diff.length} changed, e.g. ${diff.slice(0, 2).join(", ")}`);
    check(`${label}: new launches use a new copy`, w.selected() !== launch);
    check(`${label}: the live seat still reads its own files`, await aliveOn(w, "live_seat", beforeWrite, launch, afterWrite));
    return w;
  } catch (error) { w.down(); throw error; }
}

const damageClaude = w => rmSync(join(w.selected(), "extensions/node_modules/@cotal-ai/connector-claude-code/dist/index.js"));

async function aliveOn(world, name, before, expected, after) {
  for (let i = 0; i < 40; i++) {
    const report = world.report(name);
    const root = seatRoot(report);
    if (before && report?.pid === before.pid && report.t > Math.max(before.t, after) && report.ok && root &&
        relative(toNamespacedPath(expected), toNamespacedPath(root)) === "") return true;
    await sleep(150);
  }
  return false;
}

const repairChecks = 7;
const updateChecks = 7;
const liveChecks = repairChecks + updateChecks;

/** Record refusal evidence separately from the live version-switch verdict. */
async function reportIncompleteUpdate({ original, update, shown, registry, env, old, repaired, occupied, treeBefore, repairedBefore }) {
  console.log(`update --self exit code: ${update.code ?? "no exit status"}\n${update.out.trimEnd()}`);
  const attemptPath = join(env.COTAL_HOME, "update-attempt.json");
  const attempt = existsSync(attemptPath) ? readFileSync(attemptPath, "utf8") : undefined;
  let recorded;
  try { recorded = attempt && JSON.parse(attempt); } catch { /* Report the raw record below. */ }
  console.log(`Recorded deferral: ${attempt ?? "none (manual update reports its verdict in CLI output)"}`);
  const legacy = /legacy manager custody: PTY continuity is impossible; this update is not a hot update/i.test(update.out);
  const custodyDeferral = update.code === 1 && (legacy || recorded?.version === registry.after && recorded?.deferred === "waiting for agents to stop");
  console.log(`Update classification: ${custodyDeferral ? "custody deferral (waiting for agents to stop)" : "other incomplete update"}`);
  check("update: installed CLI switches to the second fixture release", false, custodyDeferral ? "custody deferral" : "version switch not verified");
  const sets = dirname(original.sets);
  let unchanged = false, details = shown.out.trim();
  try {
    const lineage = JSON.parse(readFileSync(join(sets, "current.json"), "utf8"));
    unchanged = shown.code === 0 && shown.out.split(/\r?\n/, 1)[0] === `cotal-ai ${registry.before}` &&
      lineage.version === registry.before && realpathSync.native(lineage.root) === repaired && original.selected() === repaired &&
      !existsSync(join(sets, registry.after, "selection.json")) && existsSync(old) && existsSync(repaired) &&
      changed(treeBefore, tree(join(old, "extensions"))).length === 0 && changed(repairedBefore, tree(join(repaired, "extensions"))).length === 0;
  } catch (error) { details = error.message; }
  check("after refusal: installed version, selection, and both roots stay unchanged", unchanged, details);
  const intact = await Promise.all(occupied.map(async ({ manager, name, before, root, after }) => {
    const alive = await aliveOn(manager, name, before, root, after);
    const report = manager.report(name);
    console.log(`After refusal: ${name}, PID ${report?.pid}, root ${seatRoot(report)}`);
    check(`after refusal: ${name} still reads its original root with the same PID`, alive, `expected PID ${before?.pid} at ${root}`);
    return alive;
  }));
  if (custodyDeferral && unchanged && intact.every(Boolean))
    return "NOT DONE (legacy custody refused, seats intact, AGTEC-6461)";
  return `FAIL (${!unchanged ? "installation or connector selection changed or could not be verified" : intact.includes(false) ? "a seat lost continuity" : "updater did not switch versions for a reason other than legacy custody"})`;
}

async function upgradeCell(verdict) {
  const scratch = realpathSync.native(mkdtempSync(join(windows ? homedir() : tmpdir(), "cotal-copy-")));
  const env = environment(scratch), prefix = join(scratch, "prefix"), reports = join(scratch, "reports");
  mkdirSync(prefix); mkdirSync(reports);
  const worlds = [];
  let registry, unclaimedWorld = false;
  try {
    registry = await connectorCopyRegistry(resolve(process.argv[3]), scratch, env);
    Object.assign(env, { npm_config_registry: registry.registry, npm_config_prefix: prefix, npm_config_fetch_retries: "0" });
    await fixtureNpm(["install", "-g", "--ignore-scripts", `cotal-ai@${registry.before}`], { cwd: scratch, env });
    env.PATH = `${windows ? prefix : join(prefix, "bin")}${delimiter}${env.PATH}`;
    const packageRoot = join(prefix, ...(windows ? [] : ["lib"]), "node_modules", "cotal-ai");
    const entry = join(packageRoot, "dist", "cotal.js");
    const open = async (label, version, initialize = false) => {
      unclaimedWorld = true;
      const active = await world(label, { scratch, entry, env, reports, version, initialize });
      worlds.push(active);
      unclaimedWorld = false;
      return active;
    };
    const original = await open("original", registry.before, true);
    console.log(`${new Date().toISOString()} START seat spawn`);
    const old = await original.seat("first_seat");
    console.log(`Original seat PID ${original.report("first_seat")?.pid}, root ${old}`);
    check("repair: original seat starts from the original selection", old === original.selected(), old);
    damageClaude(original);
    const treeBefore = tree(join(old, "extensions"));
    const beforeRepair = original.report("first_seat");
    console.log(`${new Date().toISOString()} START Repair`);
    const repairStarted = performance.now();
    const repair = await call(entry, original.root, { ...env, COTAL_CONNECTOR_COPY_TIMING: "1" }, ["ext", "seed", "--repair"]);
    const afterRepair = Math.max(Date.now(), original.report("first_seat")?.t ?? 0);
    console.log(`Repair elapsed (includes Windows connector-tree ACL checks): ${Math.round(performance.now() - repairStarted)} ms`);
    for (const line of repair.out.split(/\r?\n/)) if (line.startsWith("Windows connector ACL check (")) console.log(line);
    check("repair: installed CLI repairs the connector", repair.code === 0, repair.out.slice(-3000));
    if (repair.code !== 0) return;
    const repaired = original.selected();
    console.log(`Repaired selection ${repaired}`);
    check("repair: selection changes to a sibling root", dirname(repaired) === dirname(old) && repaired !== old, repaired);
    check("repair: original root remains unchanged", changed(treeBefore, tree(join(old, "extensions"))).length === 0);
    check("repair: the same Manager launches another seat from the original root", await original.seat("after_repair_same_manager") === old);
    const repairedManager = await open("repaired", registry.before);
    check("repair: a fresh Manager launches a seat from the repaired root", await repairedManager.seat("after_repair_fresh_manager") === repaired);
    check("repair: the first seat still reads its original root", await aliveOn(original, "first_seat", beforeRepair, old, afterRepair), `PID ${beforeRepair?.pid} ${old}`);
    const repairPassed = passed;
    verdict.repair = repairPassed === repairChecks ? `PASS ${repairPassed}/${repairChecks}` : `FAIL ${repairPassed}/${repairChecks}`;

    const seats = [
      { manager: original, name: "first_seat", root: old },
      { manager: original, name: "after_repair_same_manager", root: old },
      { manager: repairedManager, name: "after_repair_fresh_manager", root: repaired },
    ].map(seat => ({ ...seat, before: seat.manager.report(seat.name) }));
    const repairedBefore = tree(join(repaired, "extensions"));
    console.log(`${new Date().toISOString()} START update`);
    const update = await call(entry, original.root, env, ["update", "--self", "--space", original.space], true);
    const occupied = seats.map(seat => ({ ...seat, after: Math.max(Date.now(), seat.manager.report(seat.name)?.t ?? 0) }));
    const shown = await call(entry, original.root, env, ["--version"]);
    const versionChanged = update.code === 0 && shown.code === 0 && shown.out.split(/\r?\n/, 1)[0] === `cotal-ai ${registry.after}`;
    if (!versionChanged) {
      verdict.update = await reportIncompleteUpdate({ original, update, shown, registry, env, old, repaired, occupied, treeBefore, repairedBefore });
      return;
    }
    check("update: installed CLI switches to the second fixture release", true);
    const updated = realpathSync.native(JSON.parse(readFileSync(join(dirname(original.sets), registry.after, "selection.json"), "utf8")).root);
    console.log(`Updated selection ${updated}`);
    check("update: selection moves to a separate version root", updated !== old && updated !== repaired && basename(dirname(updated)) === registry.after, updated);
    check("update: original root remains unchanged", changed(treeBefore, tree(join(old, "extensions"))).length === 0);
    check("update: the original Manager still launches from the original root", await original.seat("after_update_same_manager") === old);
    const updatedManager = await open("updated", registry.after);
    check("update: a fresh Manager launches from the new version root", await updatedManager.seat("after_update_fresh_manager") === updated);
    const intact = await Promise.all(occupied.map(({ manager, name, root, before, after }) => aliveOn(manager, name, before, root, after)));
    check("update: the first seat and same-Manager later seat still read their original root", intact[0] && intact[1]);
    check("update: the repaired Manager's seat still reads its repaired root", intact[2]);
    verdict.update = passed - repairPassed === updateChecks ? `PASS ${updateChecks}/${updateChecks}` : "FAIL (the live version-switch checks did not all pass)";
  } finally {
    const cleanup = [];
    for (const active of worlds.reverse()) {
      try { active.down(); } catch (error) { cleanup.push(error); }
    }
    await registry?.close();
    if (cleanup.length) throw new AggregateError(cleanup, cleanup.map(error => error.message).join("\n"));
    if (unclaimedWorld) console.error(`Keeping unfinished fixture at ${scratch}`);
    else rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
  }
}

if (upgrade) {
  const verdict = { repair: undefined, update: "FAIL (update was not reached)" };
  try { await upgradeCell(verdict); }
  catch (error) {
    check("installed live fixture", false, error.stack ?? String(error));
    if (verdict.repair) verdict.update = `FAIL (${error.message})`;
  }
  console.log(`Repair: ${verdict.repair ?? `FAIL ${passed}/${repairChecks}`}`);
  console.log(`Update with live seats: ${verdict.update}`);
  console.log(`${passed} live repair and update checks passed; ${failed.length} failed`);
  emitSentinel({ passed, failed: failed.length });
  process.exit(failed.length || passed !== liveChecks ? 1 : 0);
}

// 1. Repair through the seed's ext add child (the path a damaged built-in takes).
{
  const w = await writeCell("repair", damageClaude, w => w.run("ext", "seed", "--repair"));
  const old = seatRoot(w.report("live_seat"));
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
  check("repair: the earlier copy is freed once nothing holds it", !existsSync(old), w.copies().map(c => basename(c)).join(","));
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
    check("failed write: no unpublished copy is left", w.copies().length === copies, w.copies().map(c => basename(c)).join(","));
    w.stop("live_seat");
  } finally { w.down(); }
}

// 5. An unreadable holder keeps every earlier copy.
{
  const w = await writeCell("unreadable holder", damageClaude, w => w.run("ext", "seed", "--repair"));
  try {
    const old = seatRoot(w.report("live_seat"));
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
