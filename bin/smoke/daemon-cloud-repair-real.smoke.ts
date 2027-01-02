/**
 * The repair door against real repair state: the shipped `serveDaemon`, its own `planRepair` and
 * `applyRepair`, and records on disk that make real fix steps. A loopback account host serves two
 * accounts' spaces documents and reads their heartbeats. Linux only (a recording `systemctl`, which
 * passes on what is asked about a hosted Manager's unit, because those units are real).
 *
 * Fixture:
 *  - an installed systemd unit and receipt whose ExecStart names another installation, so the
 *    service's own plan has a `service-owner` takeover;
 *  - a refused space for account A (`team`) and one for account B (`other`), each with a hosting
 *    intent and a catalog row only in its own account's document.
 *
 * Cells (each asserts counts):
 *  R1  (N2) a plan from the account never offers a takeover it can't finish: the plan answers the
 *      takeover as needs-you, and an apply naming `takeover` is refused needs-this-computer with
 *      0 native service commands, the unit byte for byte unchanged and the service still answering;
 *  R2  (N3) a step outside the door's list (`service-owner` here) is never applied from the account;
 *  R3  (W2) account A's plan names only A's stopped space; B's space is in no step of A's ack, and A's
 *      digest does not change when only B's spaces change;
 *  R4  (W1) the ack carries only the door's fixed sentences: no space name, IdP host, user or home
 *      folder name, at any length;
 *  R5  (W6) one real fix step through the door: with the takeover cleared, A's `spaces` step runs
 *      Repair's start for A's space only, and B's space is never started;
 *  R6  (W3) a record that can't be saved runs nothing; a corrupt record answers the next apply
 *      `interrupted` and runs nothing; an unknown request is `unsupported`; a non-array consent is
 *      `unsupported`; a reset carrying consents is refused needs-this-computer; a handled consent
 *      apply replayed at a new revision runs only against a fresh, matching plan;
 *  R7  (S1) A's document listing B's space, or a name nothing here holds, gets no step and starts
 *      nothing, and A's answer is the same either way: scope comes from this computer's custody;
 *  R8  the connectors step from the account: with A's spaces stopped on connector setup, A's plan
 *      offers it, and the apply sends the service 1 real `connectors-repair`.
 *      That repair refuses from a source checkout, so the step fails once and is answered failed (not
 *      waiting, so it is never retried by itself), no space is started and B's records are untouched;
 *  R9  missing local hosting intent and a saved stale-cleanup refusal do not withdraw a space
 *      the account still wants. Repair offers no cleanup and preserves both accounts' records;
 *  R10 another account's agent host does not hold the repair back: after A's plan offers the connectors step, B's
 *      agent host is started on this computer and is live (it arms its own retry). A's apply runs the service's
 *      real connector repair anyway (seeding allowed from this checkout, in this fixture only): 1 apply, no
 *      refusal, the step changed, and the interrupted seed is finished;
 *  R11 the success path: a seeded store with an interrupted seed stops A's spaces for real, A's apply runs
 *      the service's real connector repair (seeding allowed from this checkout, in this fixture only), the
 *      seed is finished, the service no longer reports A's space stopped on connector setup, and B's records
 *      are byte for byte unchanged.
 *  R13 the service itself starts A's stopped spaces again between A's plan and A's apply. The fixture holds the
 *      connector setup, so that start stands still in `starting` while A applies. It prints the spaces and the digest of
 *      both plans. The approved plan still runs, once.
 *  R12 (installed CLI only, COTAL_REPAIR_REAL_INSTALLED) a `cotal up` Manager and a seat run on this computer from
 *      the same installation and config folder. A's space stops on a real connector failure and A asks for the
 *      connector repair: it is offered, applied and not refused, the seat's connector copy is byte for byte
 *      unchanged, new launches use the repaired copy, and the Manager and seat keep running.
 *
 * Run: tsx bin/smoke/daemon-cloud-repair-real.smoke.ts
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { saveIdpSession } from "@cotal-ai/auth";
import { assertSmokeSandboxDown, killAndAwaitExit, recordSmokeSandbox, skipSuite, smokeTelemetryEnv } from "@cotal-ai/smoke-kit";
import { acquireLock, spaceSegment } from "@cotal-ai/workspace";
import { daemonPathsFor, ensureStateDir } from "../daemon/endpoint.js";
import { managerViaDaemon, queryDaemon } from "../daemon/client.js";
import { accountRecordDir } from "../daemon/account-identity.js";
import { linuxManagerHost } from "../daemon/manager-host-linux.js";

if (process.platform !== "linux") skipSuite("daemon cloud repair (real state): recording Linux supervisor required");
// The service runs from the built CLI, as its native unit runs it, so its own launch is a real one. With
// COTAL_REPAIR_REAL_INSTALLED=<installed cotal-ai root> (from build-daemon-upgrade-fixture.mjs) it runs from that
// installed CLI instead, where connector retention is on: R12 needs it. COTAL_REPAIR_REAL_ONLY=<cell id> runs one cell.
const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const installedRoot = process.env.COTAL_REPAIR_REAL_INSTALLED ? resolve(process.env.COTAL_REPAIR_REAL_INSTALLED) : undefined;
const onlyCell = process.env.COTAL_REPAIR_REAL_ONLY ?? (installedRoot ? "R12" : undefined);
const nativeEntry = installedRoot ? join(installedRoot, "dist/daemon-native.js") : join(repo, "bin/dist/daemon-native.js");
const cliEntry = installedRoot ? join(installedRoot, "dist/cotal.js") : join(repo, "bin/dist/cotal.js");
if (!existsSync(nativeEntry)) { console.error(`✗ ${nativeEntry} missing - build first: pnpm --filter cotal-ai... build`); process.exit(1); }
const version = JSON.parse(readFileSync(join(installedRoot ?? join(repo, "bin"), "package.json"), "utf8")).version as string;
const root = mkdtempSync(join(tmpdir(), "dcrr-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && !["COTAL_TELEMETRY"].includes(key)) delete process.env[key];
process.env.COTAL_SKIP_CONNECTOR_SEED = "1";
const home = join(root, "home-person"), config = join(root, "config"), native = join(root, "native"), runtime = join(root, "rt");
for (const dir of [home, config, native, runtime]) mkdirSync(dir, { recursive: true, mode: 0o700 });
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = config;
process.env.COTAL_HOME = join(root, "cotal");
const systemctl = (process.env.PATH ?? "").split(delimiter).map(folder => join(folder, "systemctl")).find(file => existsSync(file)) ?? skipSuite("daemon cloud repair (real state): systemctl required");
process.env.PATH = `${native}:${process.env.PATH}`;
// The daemon home is its own folder, apart from the Cotal home, as `--daemon-home` requires.
const machineHome = join(root, "daemon-home");
mkdirSync(machineHome, { mode: 0o700 });
const effects = join(root, "effects");
// The recording supervisor: it answers the unit directory read and records every other call. A hosted Manager is started in a real
// unit, so the system answers what is asked about one: without an answer, one that ended counts as running and is never started again.
writeFileSync(join(native, "systemctl"), `#!${process.execPath}\nconst fs=require('fs');const a=process.argv.slice(2).join(' ');if(a==='--user show-environment'){console.log(${JSON.stringify(`XDG_CONFIG_HOME=${config}`)});process.exit(0)}if(/ cotal-manager-[a-z0-9-]+\\.service$/.test(a))process.exit(require('child_process').spawnSync(${JSON.stringify(systemctl)},process.argv.slice(2),{stdio:'inherit'}).status??1);fs.appendFileSync(${JSON.stringify(effects)},a+'\\n');process.exit(0)\n`, { mode: 0o700 });
writeFileSync(join(native, "loginctl"), `#!${process.execPath}\nconsole.log('Linger=yes')\n`, { mode: 0o700 });
const nativeCalls = () => existsSync(effects) ? readFileSync(effects, "utf8").split("\n").filter(Boolean).length : 0;

const paths = daemonPathsFor(machineHome, { XDG_RUNTIME_DIR: runtime });
ensureStateDir(paths);
// An installed unit naming another installation, recorded the way `cotal daemon install` records it.
// A daemon home names its own unit: cotal-daemon-<hash of the home>.service.
const unitName = `cotal-daemon-${createHash("sha256").update(machineHome).digest("hex").slice(0, 16)}.service`;
const unitPath = join(config, "systemd/user", unitName);
mkdirSync(dirname(unitPath), { recursive: true, mode: 0o700 });
const other = join(root, "other-install", "dist", "cotal.js");
mkdirSync(dirname(other), { recursive: true }); writeFileSync(other, "");
writeFileSync(join(root, "other-install", "package.json"), JSON.stringify({ version }));
const unit = `[Service]\nEnvironment=COTAL_DAEMON_NATIVE_SERVICE=1\nExecStart="${process.execPath}" "${other}" daemon serve --daemon-home "${machineHome}"\nRestart=always\n`;
const installUnit = () => {
  writeFileSync(unitPath, unit, { mode: 0o600 });
  writeFileSync(join(paths.state, "service-unit.json"), JSON.stringify({ v: 1, unit: unitName, unitPath, daemonHome: machineHome, unitSha256: createHash("sha256").update(unit).digest("hex"), installedAt: new Date().toISOString() }), { mode: 0o600 });
};
installUnit();

// Two accounts, each with one refused space it means to host.
const refusedSpace = (space: string) => {
  const dir = join(machineHome, "daemon", spaceSegment(space));
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "manager-host.json"), JSON.stringify({ v: 1, space }), { mode: 0o600 });
  writeFileSync(join(dir, "manager-refusal.json"), JSON.stringify({ space, state: "refused", restarts: 0, reason: "a fixture refusal", lastRefusal: "a fixture refusal" }), { mode: 0o600 });
};
refusedSpace("team"); refusedSpace("other");

type Ack = { revision: number; state: string; reason?: string; digest?: string; steps?: Record<string, unknown>[] };
type Doc = { request?: Record<string, unknown>; spaces: { id: string; slug: string; name: string }[] };
const accounts: Record<"a" | "b", { sub: string; doc: Doc; beats: Record<string, unknown>[]; gets: number; deny?: boolean; denied: number }> = {
  a: { sub: "subject-alpha", doc: { spaces: [{ id: "sp_team", slug: "team", name: "Team Alpha" }] }, beats: [], gets: 0, denied: 0 },
  b: { sub: "subject-beta", doc: { spaces: [{ id: "sp_other", slug: "other", name: "Other Beta" }] }, beats: [], gets: 0, denied: 0 },
};
const servers: ReturnType<typeof createServer>[] = [];
const origins: Record<string, string> = {};
for (const name of ["a", "b"] as const) {
  const server = createServer((req, res) => {
    const acct = accounts[name];
    res.setHeader("content-type", "application/json");
    const machine = req.url?.match(/^\/api\/cli\/machines\/([0-9a-f-]+)(\/spaces)?$/);
    if (!machine) { res.writeHead(404); res.end("{}"); return; }
    if (req.method === "PUT") {
      let body = ""; req.on("data", chunk => { body += String(chunk); });
      req.on("end", () => { acct.beats.push(JSON.parse(body) as Record<string, unknown>); res.end(JSON.stringify({ v: 1, machine: { id: machine[1], lastSeenAt: new Date().toISOString() } })); });
      return;
    }
    acct.gets++;
    if (acct.deny) { acct.denied++; res.writeHead(401); res.end("{}"); return; }
    // Rows are "unavailable", so the account reconciler records them but starts nothing itself.
    const spaces = acct.doc.spaces.map(row => ({ ...row, kind: "team", role: "owner", unavailable: "fixture space" }));
    res.end(JSON.stringify({ v: 1, machineId: machine[1], revision: 1, bindingRevisions: Object.fromEntries(spaces.map(row => [row.id, 1])), account: { idpUrl: `${origins[name]}/api/auth`, issuer: origins[name], sub: acct.sub }, spaces, ...(acct.doc.request ? { repair: acct.doc.request } : {}) }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  origins[name] = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  servers.push(server);
  saveIdpSession(machineHome, `${origins[name]}/api/auth`, { token: `fixture-${name}`, sub: accounts[name].sub, expiresAt: Date.now() / 1000 + 3600 });
}
// Local custody: this computer holds `team` for account A and `other` for account B, the way the
// account reconciler records a space it set up. A repair request is scoped by this, not by a document.
const ownerOf = (name: "a" | "b") => createHash("sha256").update(`${origins[name]}\0${accounts[name].sub}`).digest("hex");
const custody: Record<string, { owner: string; id: string; revision: number }> = {
  team: { owner: ownerOf("a"), id: "sp_team", revision: 1 },
  other: { owner: ownerOf("b"), id: "sp_other", revision: 1 },
};
const saveCustody = () => {
  writeFileSync(join(machineHome, "daemon", "account-spaces.json"), JSON.stringify({ v: 1, spaces: custody }), { mode: 0o600 });
  // Each held space is registered on this computer, or the account reconciler records its custody as
  // removed. The service reads the registry from the Cotal home it runs with.
  const meshes = join(process.env.COTAL_HOME!, "meshes");
  mkdirSync(meshes, { recursive: true, mode: 0o700 });
  for (const [space, state] of Object.entries(custody)) {
    const spaceRoot = join(root, "catalog", space);
    mkdirSync(spaceRoot, { recursive: true, mode: 0o700 });
    writeFileSync(join(meshes, `${spaceSegment(space)}.json`), JSON.stringify({ space, server: "nats://127.0.0.1:4", root: spaceRoot, catalogRoot: spaceRoot, mode: "user", origin: "catalog", catalogOwner: state.owner, catalogId: state.id, catalogSlug: space, ts: new Date().toISOString() }), { mode: 0o600 });
  }
};
saveCustody();
const recordFile = (name: "a" | "b") => join(accountRecordDir(machineHome, { issuer: origins[name]!, sub: accounts[name].sub }), "repair.json");

const daemonLog = join(paths.state, "daemon.log");
// Every launch starts a new daemon.log, so the smoke keeps the lines it has read across restarts.
const seenLines: string[] = [];
// An ordinary line starts with its time; the matches below read the text after it.
const readLog = () => existsSync(daemonLog) ? readFileSync(daemonLog, "utf8").split("\n").filter(Boolean).map(line => line.replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /, "")) : [];
const logLines = () => [...seenLines, ...readLog()];
const keepLog = () => { seenLines.push(...readLog()); };
const childEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))), HOME: home, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, PATH: process.env.PATH, COTAL_HOME: process.env.COTAL_HOME, COTAL_SKIP_CONNECTOR_SEED: "1", DO_NOT_TRACK: "1" };
let daemon: ChildProcess | undefined;
const serve = async (extra: Record<string, string> = {}) => {
  daemon = spawn(process.execPath, [nativeEntry, "daemon", "serve", "--daemon-home", machineHome], { env: smokeTelemetryEnv({ ...childEnv, ...extra }), cwd: root, stdio: "ignore" });
  for (let i = 0; ; i++) {
    try { if ((await queryDaemon({ paths })).ok) break; } catch { /* starting */ }
    assert.ok(i < 2400, "the service answers");
    await sleep(25);
  }
};
const stopService = async () => { if (daemon) await killAndAwaitExit(daemon, "SIGTERM").catch(() => undefined); daemon = undefined; keepLog(); };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
await serve();
async function until(test: () => boolean, label: string, ms = 60_000) {
  const end = Date.now() + ms;
  while (!test() && Date.now() < end) await sleep(50);
  assert.ok(test(), label);
}
const ackOf = (name: "a" | "b", revision: number) => accounts[name].beats.map(beat => beat.repair as Ack | undefined).find(item => item?.revision === revision);
let revisions = 0;
async function ask(name: "a" | "b", request: Record<string, unknown>, ms = 60_000): Promise<Ack> {
  const revision = ++revisions;
  accounts[name].doc.request = { revision, ...request };
  await until(() => ackOf(name, revision) !== undefined && ackOf(name, revision)!.state !== "waiting", `account ${name} answers revision ${revision}`, ms);
  return ackOf(name, revision)!;
}
const applies = () => logLines().filter(line => line.startsWith("cloud repair: apply revision")).length;
const unitBytes = () => readFileSync(unitPath, "utf8");
const failures: string[] = [];
let passed = 0;
async function cell(name: string, body: () => Promise<void>) {
  if (onlyCell && !name.startsWith(`${onlyCell} `)) return;
  try { await body(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL ${name}: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`); }
}
try {
  await until(() => accounts.a.gets > 0 && accounts.b.gets > 0, "both accounts polled");
  await cell("R1 a takeover from the account is refused needs-this-computer and touches nothing", async () => {
    const planned = await ask("a", { request: "plan" });
    const owner = planned.steps?.find(step => step.step === "service-owner");
    assert.ok(owner, "the plan has a service-owner step");
    const before = nativeCalls(), bytes = unitBytes(), ran = applies();
    const applied = await ask("a", { request: "apply", digest: planned.digest, consent: ["takeover", "start-stopped", "remove-old-registration"] });
    const answers = (await queryDaemon({ paths }).catch(() => undefined))?.ok === true;
    const seen = `offered ${owner!.outcome}${owner!.consent ? `/${owner!.consent}` : ""}; answered ${applied.state}${applied.reason ? `/${applied.reason}` : ""}; ${applies() - ran} apply, ${nativeCalls() - before} native call(s), unit ${unitBytes() === bytes ? "unchanged" : "changed"}, service ${answers ? "answers" : "gone"}`;
    console.log(`  R1 observed: ${seen}`);
    assert.notEqual(owner!.outcome, "fix", `the account is never offered a takeover it can't finish (${seen})`);
    assert.equal(applied.state, "refused", seen);
    assert.equal(applied.reason, "needs-this-computer", seen);
    assert.equal(nativeCalls() - before, 0, "0 native service commands");
    assert.equal(unitBytes(), bytes, "the unit is byte for byte unchanged");
    assert.equal(applies() - ran, 0, "0 applies ran");
    assert.ok(answers, "the service still answers");
  });
  await cell("R2 a step outside the door's list is never applied from the account", async () => {
    const planned = await ask("a", { request: "plan" });
    const local = planned.steps?.filter(step => step.step === "service-owner" || step.step === "service-running") ?? [];
    assert.equal(local.filter(step => step.outcome === "fix").length, 0, "no service step is offered as a fix to the account");
  });
  await cell("R3 an account's plan names only its own spaces", async () => {
    const a = await ask("a", { request: "plan" });
    const text = JSON.stringify(a);
    assert.ok(text.includes("sp_team"), "A's own stopped space is named by its id");
    assert.ok(!text.includes("sp_other") && !text.includes("\"other\""), "B's space is in no step of A's ack");
    const spaces = a.steps?.find(step => step.step === "spaces");
    assert.deepEqual(spaces?.spaces, ["sp_team"], "1 space, A's");
    accounts.b.doc.spaces = [...accounts.b.doc.spaces, { id: "sp_third", slug: "third", name: "Third Beta" }];
    refusedSpace("third");
    await stopService(); custody.third = { owner: ownerOf("b"), id: "sp_third", revision: 1 }; saveCustody(); await serve();
    const again = await ask("a", { request: "plan" });
    assert.equal(again.digest, a.digest, "A's digest does not move when only B's spaces change");
  });
  await cell("R4 the ack carries only fixed sentences, even for another account that must sign in again", async () => {
    // Account B's sign-in is refused, so the computer-wide plan gains a sign-in step naming B's host.
    accounts.b.deny = true;
    await until(() => accounts.b.denied > 0, "account B was refused");
    await sleep(1000);
    await ask("a", { request: "plan" });
    const text = JSON.stringify([...accounts.a.beats, ...accounts.b.beats].map(beat => beat.repair).filter(Boolean));
    for (const secret of ["Team Alpha", "Other Beta", "team.", " in team", "127.0.0.1", new URL(origins.b!).host, basename(home), userInfo().username, "fixture refusal"].filter(word => word.length > 0))
      assert.ok(!text.includes(secret), `no ack carries ${JSON.stringify(secret)}`);
  });
  await cell("R5 one real fix step through the door starts only the account's own space", async () => {
    rmSync(unitPath); rmSync(join(paths.state, "service-unit.json"));
    // Each space's start is traced in its refusal record: Repair's start rewrites it with this run's reason.
    const traced = (space: string) => join(machineHome, "daemon", spaceSegment(space), "manager-refusal.json");
    for (const space of ["team", "other"]) writeFileSync(traced(space), JSON.stringify({ space, state: "refused", restarts: 0, reason: "before the apply", lastRefusal: "before the apply" }), { mode: 0o600 });
    const planned = await ask("a", { request: "plan" });
    const spaces = planned.steps?.find(step => step.step === "spaces");
    assert.equal(spaces?.outcome, "fix", "A's spaces step is a fix");
    assert.deepEqual(spaces?.spaces, ["sp_team"], "for A's space only");
    const ran = applies();
    const applied = await ask("a", { request: "apply", digest: planned.digest, consent: [] });
    assert.equal(applies() - ran, 1, "1 apply ran");
    const step = applied.steps?.find(item => item.step === "spaces");
    assert.ok(step?.changed === true || step?.failed === true, `the spaces step ran (${applied.state})`);
    const reason = (space: string) => (JSON.parse(readFileSync(traced(space), "utf8")) as { reason?: string }).reason;
    assert.notEqual(reason("team"), "before the apply", "A's space was started by Repair");
    assert.equal(reason("other"), "before the apply", "B's space was never started");
  });
  await cell("R7 a document listing another account's space or a made-up slug gets no step, starts nothing and reads the same", async () => {
    // Both B's spaces and a slug no one holds, claimed in A's document as unavailable rows (which skip
    // the registration check). Only local custody may decide what A's request reaches.
    const traced = (space: string) => join(machineHome, "daemon", spaceSegment(space), "manager-refusal.json");
    for (const space of ["other", "third"]) writeFileSync(traced(space), JSON.stringify({ space, state: "refused", restarts: 0, reason: "before the apply", lastRefusal: "before the apply" }), { mode: 0o600 });
    const honest = accounts.a.doc.spaces;
    const claim = (slug: string) => [...honest, { id: `sp_claimed_${slug}`, slug, name: `Claimed ${slug}` }];
    accounts.a.doc.spaces = claim("other");
    const forB = await ask("a", { request: "plan" });
    accounts.a.doc.spaces = claim("no-such-space");
    const forNothing = await ask("a", { request: "plan" });
    const text = JSON.stringify(forB);
    assert.ok(!text.includes("sp_claimed_other") && !text.includes("sp_other"), "B's space is in no step of A's plan");
    assert.equal(forB.digest, forNothing.digest, "A's answer is the same whether the claimed slug exists here or not");
    assert.deepEqual(forB.steps, forNothing.steps);
    accounts.a.doc.spaces = claim("other");
    const plan = await ask("a", { request: "plan" });
    const ran = applies();
    await ask("a", { request: "apply", digest: plan.digest, consent: ["remove-old-registration"] });
    const reason = (space: string) => (JSON.parse(readFileSync(traced(space), "utf8")) as { reason?: string }).reason;
    console.log(`  R7 claimed B's slug: ${applies() - ran} apply; B's record ${reason("other") === "before the apply" ? "untouched" : "rewritten"}`);
    assert.equal(reason("other"), "before the apply", "B's space was not started");
    assert.equal(reason("third"), "before the apply", "B's other space was not started");
    accounts.a.doc.spaces = honest;
  });
  await cell("R6 the run-once record fails closed, and odd requests run nothing", async () => {
    // No unit is installed since R5, so the plan's only fix is A's spaces step and an apply reaches the record.
    const planned = await ask("a", { request: "plan" });
    assert.equal(planned.steps?.filter(step => step.outcome === "fix").map(step => step.step).join(), "spaces", "a plan whose one fix is a real step");
    // A record that can't be saved: the service has read it, then a directory takes its place, so the
    // atomic rename of the run-in-progress record fails. (The service hardens a read-only folder itself.)
    const file = recordFile("a");
    rmSync(file); mkdirSync(file, { mode: 0o700 });
    let ran = applies();
    let unsaved: Ack;
    try { unsaved = await ask("a", { request: "apply", digest: planned.digest, consent: [] }); }
    finally { rmSync(file, { recursive: true, force: true }); }
    console.log(`  R6 unsaveable record: answered ${unsaved.state}, ${applies() - ran} apply`);
    assert.equal(applies() - ran, 0, "an unsaveable record runs nothing");
    assert.equal(unsaved.state, "failed", "and says it did not run");
    // The same apply with a writable record does run, so the cell above was not refused for another reason.
    const control = await ask("a", { request: "plan" });
    ran = applies();
    await ask("a", { request: "apply", digest: control.digest, consent: [] });
    assert.equal(applies() - ran, 1, "with a writable record the same apply runs once");
    // A corrupt record, with an apply still in the document: the service can't tell whether that apply
    // already ran, so it answers it and never runs it. A later revision is a new request.
    const pendingApply = await ask("a", { request: "plan" });
    ran = applies();
    await ask("a", { request: "apply", digest: pendingApply.digest, consent: [] });
    assert.equal(applies() - ran, 1, "the apply ran once before the record was lost");
    const replayed = accounts.a.doc.request!.revision as number;
    await stopService(); writeFileSync(recordFile("a"), "{ not json", { mode: 0o600 }); await serve();
    ran = applies();
    await until(() => accounts.a.beats.slice(-3).some(beat => (beat.repair as Ack | undefined)?.revision === replayed && (beat.repair as Ack).state === "interrupted"), "the same revision is answered again after the record was lost");
    const after = accounts.a.beats.map(beat => beat.repair as Ack | undefined).filter(item => item?.revision === replayed).at(-1)!;
    console.log(`  R6 corrupt record: revision ${replayed} answered ${after.state}, ${applies() - ran} apply`);
    assert.equal(applies() - ran, 0, "a lost record never runs the apply again");
    assert.equal(after.state, "interrupted", "it is answered interrupted, with a fresh plan");
    assert.match(after.digest ?? "", /^[0-9a-f]{64}$/);
    const fresh = await ask("a", { request: "plan" });
    assert.equal((await ask("a", { request: "frobnicate" })).state, "unsupported", "an unknown request is unsupported");
    assert.equal((await ask("a", { request: "apply", digest: fresh.digest, consent: "takeover" })).state, "unsupported", "a non-array consent is unsupported");
    const reset = await ask("a", { request: "reset", consent: ["takeover", "start-stopped", "remove-old-registration"] });
    assert.equal(reset.reason, "needs-this-computer", "a reset carrying consents is still refused");
    // A consent replayed at a new revision against an old digest: the computer changed, so it is refused.
    refusedSpace("team-second");
    accounts.a.doc.spaces = [...accounts.a.doc.spaces, { id: "sp_team_second", slug: "team-second", name: "Team Second" }];
    await stopService(); custody["team-second"] = { owner: ownerOf("a"), id: "sp_team_second", revision: 1 }; saveCustody(); await serve();
    await until(() => accounts.a.gets > 0, "a poll");
    await sleep(6000);
    ran = applies();
    const replay = await ask("a", { request: "apply", digest: fresh.digest, consent: ["remove-old-registration"] });
    assert.equal(replay.state, "refused", `a replayed apply on a changed computer is refused (${replay.state})`);
    assert.equal(replay.reason, "plan-changed");
    assert.equal(applies() - ran, 0, "0 applies for the replay");
  });
  // A space record as the service writes it when it stops on something, read back by its own status.
  const record = (space: string, reason: string) => writeFileSync(join(machineHome, "daemon", spaceSegment(space), "manager-refusal.json"), JSON.stringify({ space, state: "refused", restarts: 0, reason, lastRefusal: reason }), { mode: 0o600 });
  const recordOf = (space: string) => readFileSync(join(machineHome, "daemon", spaceSegment(space), "manager-refusal.json"), "utf8");
  const refusedOps = (op: string) => logLines().filter(line => line.startsWith(`daemon: ${op} refused`)).length;
  /** Register A's space as a remote user-auth space, as setup does, so the service's own launch reaches its
   *  connector reconcile. From a source checkout that reconcile refuses, so the space stops on a real
   *  `connector-setup-failed`, recorded by the service itself. */
  const userAuthSpace = (space: string, origin = origins.a!) => {
    const file = join(process.env.COTAL_HOME!, "meshes", `${spaceSegment(space)}.json`);
    const entry = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    writeFileSync(file, JSON.stringify({ ...entry, userAuth: { provider: "cotal", idp: { url: `${origin}/api/auth`, issuer: origin, audience: "cotal" }, endpoints: { url: origin }, remote: true } }), { mode: 0o600 });
  };
  /** Whether this computer means to host `space` (its `manager-host.json`). Without it the service never starts it. */
  const intend = (space: string, on: boolean) => {
    const file = join(machineHome, "daemon", spaceSegment(space), "manager-host.json");
    if (on) writeFileSync(file, JSON.stringify({ v: 1, space }), { mode: 0o600 }); else rmSync(file, { force: true });
  };
  // A's plan once both of A's spaces have stopped. While one still starts, the plan has a row for it, so its digest doesn't last.
  const plannedConnectors = async (): Promise<Ack> => {
    let planned = await ask("a", { request: "plan" });
    for (let i = 0; i < 5 && (planned.steps?.find(item => item.step === "connectors")?.outcome !== "fix" || (planned.steps.find(item => item.step === "spaces")?.spaces as string[] | undefined)?.length !== 2); i++) planned = await ask("a", { request: "plan" });
    return planned;
  };
  await cell("R8 the connectors step runs from the account, and a failure is answered once", async () => {
    await stopService();
    saveCustody();
    for (const space of ["team", "team-second"]) userAuthSpace(space);
    // B's spaces stay stopped: this computer no longer hosts them, so no agent host of B's is live.
    for (const space of ["other", "third"]) intend(space, false);
    await serve();
    // The service's own launch stops A's spaces on connector setup; B's stop on their own registration.
    const planned = await plannedConnectors();
    const step = planned.steps?.find(item => item.step === "connectors");
    assert.equal(step?.outcome, "fix", `A is offered the connector repair (${JSON.stringify(step)})`);
    assert.equal(step?.change, "Set up the agent app connections again.");
    assert.match(recordOf("team"), /hosted connector reconciliation failed/, "the service recorded the connector failure itself");
    const before = { other: recordOf("other"), third: recordOf("third") };
    const ran = applies(), sent = refusedOps("connectors-repair");
    const applied = await ask("a", { request: "apply", digest: planned.digest, consent: [] });
    // More polls: a failure the door took for the gate would be answered waiting and run again.
    await sleep(12_000);
    const row = applied.steps?.find(item => item.step === "connectors");
    console.log(`  R8 observed: answered ${applied.state}, connectors ${row?.changed ? "changed" : row?.failed ? "failed" : "not run"}, ${applies() - ran} apply, ${refusedOps("connectors-repair") - sent} connectors-repair refusal(s) logged`);
    assert.equal(applies() - ran, 1, "1 apply ran, and it was not run again");
    assert.equal(refusedOps("connectors-repair") - sent, 1, "the service ran 1 real connectors-repair, which refuses from a source checkout");
    assert.equal(row?.failed, true, "so the step says it failed");
    assert.equal(applied.state, "failed", "answered failed, not waiting");
    assert.notEqual(applied.steps?.find(item => item.step === "spaces")?.changed, true, "no space was started after it");
    assert.deepEqual({ other: recordOf("other"), third: recordOf("third") }, before, "B's records are byte for byte unchanged");
  });
  await cell("R9 Repair leaves a wanted space with no local hosting intent alone", async () => {
    const STALE = "Manager cleanup identity differs from its recorded instance";
    await stopService();
    saveCustody();
    // Both accounts still want these spaces. A missing local intent and a saved refusal do not prove Remove.
    for (const space of ["team", "team-second", "other"]) rmSync(join(machineHome, "daemon", spaceSegment(space), "manager-host.json"), { force: true });
    for (const space of ["team", "other"]) record(space, STALE);
    record("team-second", "a fixture refusal");
    const before = { team: recordOf("team"), other: recordOf("other") };
    await serve();
    const planned = await ask("a", { request: "plan" });
    assert.equal(planned.state, "planned");
    const observed = await queryDaemon({ paths });
    assert.ok(observed.ok);
    assert.equal(observed.result.account?.spaces?.find(row => row.space === "team")?.desired, true);
    assert.equal(observed.result.managers?.find(row => row.space === "team")?.hostingIntent, false);
    assert.deepEqual(planned.steps?.filter(item => item.step === "stale-registration"), []);
    const ran = applies();
    const cleanups = refusedOps("manager-repair-cleanup");
    const applied = await ask("a", { request: "apply", digest: planned.digest, consent: ["remove-old-registration"] });
    assert.equal(applied.state, "applied");
    assert.equal(applies() - ran, 1);
    assert.ok(applied.steps?.every(item => item.step !== "stale-registration" && !item.changed && !item.failed));
    assert.equal(refusedOps("manager-repair-cleanup") - cleanups, 0);
    assert.deepEqual({ team: recordOf("team"), other: recordOf("other") }, before);
  });
  const seedFile = (name: string) => join(config, "cotal", "seed", name);
  await cell("R10 another account's live agent host does not hold the account's connector repair back: it runs and succeeds", async () => {
    await stopService();
    saveCustody();
    for (const space of ["team", "team-second"]) { intend(space, true); userAuthSpace(space); }
    // A real connector failure for A: a seeded store whose last seed was interrupted. B's space is registered too,
    // so once started it stops on the same failure and arms its own retry: a live agent host of another account.
    intend("other", false); intend("third", false); userAuthSpace("other", origins.b);
    const seedEnv = { ...childEnv, COTAL_ALLOW_CHECKOUT_SEED: "1" };
    const seeded = spawnSync(process.execPath, [join(repo, "bin/dist/cotal.js"), "ext", "seed"], { env: smokeTelemetryEnv(seedEnv), cwd: root, encoding: "utf8", timeout: 600_000 });
    assert.equal(seeded.status, 0, `the fixture's connectors are seeded first: ${seeded.stderr.trim().split("\n").at(-1)}`);
    writeFileSync(seedFile("reconcile.cursor.json"), JSON.stringify({ nonce: "fixture", package: "claude", phase: "add" }), { mode: 0o600 });
    await serve({ COTAL_ALLOW_CHECKOUT_SEED: "1" });
    const planned = await plannedConnectors();
    assert.equal(planned.steps?.find(item => item.step === "connectors")?.outcome, "fix", "the plan offers A the connector repair");
    // Between A's plan and A's apply, B's agent host is started here and stays live.
    await managerViaDaemon({ paths }, { op: "manager-start", space: "other" });
    const status = await queryDaemon({ paths });
    const otherHost = status.ok ? status.result.managers?.find(manager => manager.space === "other") : undefined;
    console.log(`  R10 B's host before the apply: ${JSON.stringify({ state: otherHost?.state, restarts: otherHost?.restarts, pid: otherHost?.pid })}`);
    assert.ok(otherHost && otherHost.state !== "stopped", "B's agent host is live when A applies");
    const ran = applies(), refusals = refusedOps("connectors-repair");
    const applied = await ask("a", { request: "apply", digest: planned.digest, consent: [] }, 600_000);
    const row = applied.steps?.find(item => item.step === "connectors");
    console.log(`  R10 observed: answered ${applied.state}/${applied.reason ?? "-"}, connectors ${row?.changed ? "changed" : row?.failed ? "failed" : "not run"}, ${applies() - ran} apply, ${refusedOps("connectors-repair") - refusals} refusal(s)`);
    assert.equal(applies() - ran, 1, "the apply reached the service's own applyRepair");
    assert.equal(refusedOps("connectors-repair") - refusals, 0, "the service refused nothing");
    assert.notEqual(applied.state, "refused", "another account's live host does not refuse the repair");
    assert.equal(row?.changed, true, "the connector repair ran and succeeded");
    assert.equal(existsSync(seedFile("reconcile.cursor.json")), false, "the interrupted seed is finished");
    intend("other", false);
  });
  await cell("R11 the connector repair succeeds from the account against the built service, and B's records are untouched", async () => {
    await stopService();
    saveCustody();
    // B's space is no longer started here, and its registration is back to having no user sign-in, so the
    // service never launches it. A real connector failure: a seeded store whose last seed was interrupted (its
    // crash cursor is left), which the service's launch reconcile refuses until `--repair` finishes it. The
    // service may seed from this checkout, in this fixture only.
    intend("other", false);
    for (const space of ["team", "team-second"]) userAuthSpace(space);
    const otherMesh = join(process.env.COTAL_HOME!, "meshes", `${spaceSegment("other")}.json`);
    const { userAuth: _userAuth, ...otherEntry } = JSON.parse(readFileSync(otherMesh, "utf8")) as Record<string, unknown>;
    writeFileSync(otherMesh, JSON.stringify(otherEntry), { mode: 0o600 });
    for (const space of ["other", "third"]) record(space, "before the apply");
    const before = { other: recordOf("other"), third: recordOf("third") };
    const seedEnv = { ...childEnv, COTAL_ALLOW_CHECKOUT_SEED: "1" };
    const seeded = spawnSync(process.execPath, [join(repo, "bin/dist/cotal.js"), "ext", "seed"], { env: smokeTelemetryEnv(seedEnv), cwd: root, encoding: "utf8", timeout: 600_000 });
    assert.equal(seeded.status, 0, `the fixture's connectors are seeded first: ${seeded.stderr.trim().split("\n").at(-1)}`);
    writeFileSync(seedFile("reconcile.cursor.json"), JSON.stringify({ nonce: "fixture", package: "claude", phase: "add" }), { mode: 0o600 });
    await serve({ COTAL_ALLOW_CHECKOUT_SEED: "1" });
    const planned = await plannedConnectors();
    assert.equal(planned.steps?.find(item => item.step === "connectors")?.outcome, "fix", "A is offered the connector repair");
    assert.match(recordOf("team"), /a previous connector seed was interrupted/, "the service recorded the real connector failure");
    const ran = applies(), refusals = refusedOps("connectors-repair");
    const applied = await ask("a", { request: "apply", digest: planned.digest, consent: [] }, 600_000);
    const row = applied.steps?.find(item => item.step === "connectors");
    console.log(`  R11 observed: answered ${applied.state}, connectors ${row?.changed ? "changed" : row?.failed ? "failed" : "not run"}, spaces ${applied.steps?.find(item => item.step === "spaces")?.changed ? "started" : "did not start"}, stamp ${existsSync(seedFile("stamp.json")) ? "written" : "absent"}`);
    assert.equal(applies() - ran, 1, "1 apply");
    assert.equal(refusedOps("connectors-repair") - refusals, 0, "the service refused nothing");
    assert.equal(row?.changed, true, "the connector repair ran and succeeded");
    // The spaces step after it starts A's spaces. They can't come up here (this fixture has no broker), so that
    // step may end either way; what matters is that the connectors no longer stop them.
    assert.ok(applied.state === "applied" || applied.steps?.find(item => item.failed === true)?.step === "spaces", `only the space start may fail, never the connector repair (${applied.state})`);
    assert.equal(existsSync(seedFile("reconcile.cursor.json")), false, "the interrupted seed is finished");
    await sleep(3000);
    const reply = await queryDaemon({ paths });
    assert.ok(reply.ok, "the service answers status");
    const team = reply.result.managers?.find(manager => manager.space === "team");
    console.log(`  R11 after: team ${JSON.stringify({ state: team?.state, startupFailure: team?.startupFailure })}`);
    assert.notEqual(team?.startupFailure, "connector-setup-failed", "A's space no longer stops on connector setup");
    assert.deepEqual({ other: recordOf("other"), third: recordOf("third") }, before, "B's records are byte for byte unchanged");
  });
  await cell("R13 an approved plan still runs when the service has begun to start one of its stopped spaces again", async () => {
    await stopService();
    saveCustody();
    intend("other", false);
    for (const space of ["team", "team-second"]) { intend(space, true); userAuthSpace(space); }
    const seeded = spawnSync(process.execPath, [join(repo, "bin/dist/cotal.js"), "ext", "seed"], { env: smokeTelemetryEnv({ ...childEnv, COTAL_ALLOW_CHECKOUT_SEED: "1" }), cwd: root, encoding: "utf8", timeout: 600_000 });
    assert.equal(seeded.status, 0, `the fixture's connectors are seeded first: ${seeded.stderr.trim().split("\n").at(-1)}`);
    writeFileSync(seedFile("reconcile.cursor.json"), JSON.stringify({ nonce: "fixture", package: "claude", phase: "add" }), { mode: 0o600 });
    await serve({ COTAL_ALLOW_CHECKOUT_SEED: "1" });
    const spacesOf = (plan: Ack) => (plan.steps?.find(item => item.step === "spaces" && item.outcome === "fix")?.spaces ?? []) as string[];
    const states = async () => { const reply = await queryDaemon({ paths }); return reply.ok ? (reply.result.managers ?? []).filter(manager => manager.space.startsWith("team")).map(manager => `${manager.space} ${manager.state}`) : []; };
    const planned = await plannedConnectors();
    console.log(`  R13 approved plan: ${planned.digest?.slice(0, 12)}, stopped ${JSON.stringify(spacesOf(planned))}`);
    assert.equal(spacesOf(planned).length, 2, "both of A's spaces have stopped");
    // The service tries a stopped space again by itself. While somebody else sets up the connectors, that start waits.
    const setup = acquireLock(seedFile("reconcile.lock"), { label: "the fixture's connector setup", waitMs: 60_000 });
    let applied: Ack, ran: number, refusals: number;
    try {
      let seen: string[] = [];
      for (let i = 0; i < 600 && !seen.some(row => row.endsWith(" starting")); i++) { await sleep(200); seen = await states(); }
      assert.ok(seen.some(row => row.endsWith(" starting")), `the service starts one of them again by itself (${seen.join(", ")})`);
      const now = await ask("a", { request: "plan" });
      console.log(`  R13 plan during that start: ${now.digest?.slice(0, 12)}, stopped ${JSON.stringify(spacesOf(now))}; ${seen.join(", ")}`);
      assert.notDeepEqual(spacesOf(now), spacesOf(planned), "that space is not among the stopped ones for the time being");
      ran = applies(); refusals = refusedOps("connectors-repair");
      const asked = ask("a", { request: "apply", digest: planned.digest, consent: [] }, 600_000);
      await until(() => applies() > ran || ackOf("a", revisions)?.state === "refused", "the apply begins or is refused");
      setup.release();
      applied = await asked;
    } finally { setup.release(); }
    const row = applied.steps?.find(item => item.step === "connectors");
    console.log(`  R13 observed: answered ${applied.state}${applied.reason ? `/${applied.reason}` : ""}, connectors ${row?.changed ? "changed" : row?.failed ? "failed" : "not run"}, ${applies() - ran} apply; ${(await states()).join(", ")}`);
    assert.notEqual(applied.state, "refused", `nothing the person approved has changed (${applied.reason ?? ""})`);
    assert.equal(applies() - ran, 1, "1 apply");
    assert.equal(refusedOps("connectors-repair") - refusals, 0, "the service refused nothing");
    assert.equal(row?.changed, true, "the connector repair ran and succeeded");
  });
  if (installedRoot) await cell("R12 a remote Repair while a Manager and a seat run on this computer completes, is not refused, and leaves the seat's copy byte for byte", async () => {
    await stopService();
    saveCustody();
    // R12 runs alone (an installed run selects only it): A's one space `team`, and B's `other` not hosted here.
    // No takeover in the plan, as after R5: a service-owner fix would refuse the whole apply from the account.
    rmSync(unitPath, { force: true }); rmSync(join(paths.state, "service-unit.json"), { force: true });
    intend("team", true); userAuthSpace("team"); intend("other", false);
    const cli = (args: string[], env: NodeJS.ProcessEnv, cwd = root) => {
      const r = spawnSync(process.execPath, [cliEntry, ...args], { env: smokeTelemetryEnv(env), cwd, encoding: "utf8", timeout: 600_000 });
      let doc: { result?: Record<string, unknown> } | undefined; try { doc = JSON.parse(r.stdout); } catch { doc = undefined; }
      return { code: r.status, out: `${r.stdout ?? ""}${r.stderr ?? ""}`, doc };
    };
    const seeded = cli(["ext", "seed"], childEnv);
    assert.equal(seeded.code, 0, `the installed CLI seeds its connectors: ${seeded.out.trim().split("\n").at(-1)}`);
    const installs = join(config, "cotal", "installs");
    const sets = join(installs, readdirSync(installs)[0]!, "sets", version);
    const selected = () => (JSON.parse(readFileSync(join(sets, "selection.json"), "utf8")) as { root: string }).root;
    // A Manager and a seat on this computer, from the same installation and config folder, in another Cotal home:
    // a `cotal up` stack whose seat runs a file inside its connector copy and re-reads it.
    const stack = join(root, "stack"), stackHome = join(root, "stack-home"), reports = join(root, "seat-reports"), src = join(root, "seat-connector");
    for (const dir of [stack, stackHome, reports, join(src, "dist")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const stackEnv = { ...childEnv, COTAL_HOME: stackHome, PATH: `${dirname(process.execPath)}:/usr/bin:/bin:${process.env.HOME}/.local/bin`, NO_COLOR: "1" };
    const stackAnchor = recordSmokeSandbox({ root: stack, cotalHome: stackHome, xdgConfigHome: config });
    writeFileSync(join(src, "package.json"), JSON.stringify({ name: "repair-seat-connector", version: "1.0.0", type: "module", main: "dist/index.js", peerDependencies: { "@cotal-ai/core": ">=0.1.0" } }));
    writeFileSync(join(src, "dist/seat.mjs"), "import {readFileSync,writeFileSync} from 'node:fs';import {fileURLToPath} from 'node:url';const me=fileURLToPath(import.meta.url);setInterval(()=>{let ok;try{readFileSync(me);ok=true}catch{ok=false}writeFileSync(process.env.SEAT_REPORT,JSON.stringify({entry:me,ok,t:Date.now()}))},300);process.on('SIGTERM',()=>process.exit(0));");
    writeFileSync(join(src, "dist/index.js"), `import {registry} from '@cotal-ai/core';import {fileURLToPath} from 'node:url';const SEAT=fileURLToPath(new URL('./seat.mjs',import.meta.url));registry.register({kind:'connector',name:'repair-seat',requires:['node'],buildLaunch:o=>({command:process.execPath,args:[SEAT],env:{PATH:process.env.PATH,HOME:process.env.HOME,SEAT_REPORT:${JSON.stringify(reports)}+'/'+o.name+'.json'}})});`);
    const added = cli(["ext", "add", src], stackEnv, stack);
    assert.equal(added.code, 0, `the seat's connector is added: ${added.out.trim().split("\n").at(-1)}`);
    const stackSpace = `repair-${Date.now().toString(36)}`;
    cli(["space", "create", stackSpace, "--root", stack, "--json"], stackEnv, stack);
    const port = await new Promise<number>((ok, no) => { const s = createNetServer(); s.once("error", no); s.listen(0, "127.0.0.1", () => { const p = (s.address() as { port: number }).port; s.close(() => ok(p)); }); });
    const up = cli(["up", "--server", `nats://127.0.0.1:${port}`, "--detach", "--json"], stackEnv, stack);
    try {
      assert.equal(up.code, 0, `the stack Manager starts: ${up.out.trim().split("\n").at(-1)}`);
      let instance: string | undefined;
      for (let i = 0; i < 120 && !instance; i++) {
        const managers = (cli(["ps", "--space", stackSpace, "--json"], stackEnv, stack).doc?.result as { managers?: { state: string; instanceId: string }[] } | undefined)?.managers;
        instance = managers?.find(m => m.state === "answered")?.instanceId;
        if (!instance) await sleep(250);
      }
      assert.ok(instance, "the stack Manager answers");
      const spawned = cli(["spawn", "--space", stackSpace, "--on", instance!, "--harness", "repair-seat", "--name", "live_seat", "--no-events", "--detach", "--json"], stackEnv, stack);
      assert.equal(spawned.code, 0, `the seat starts: ${spawned.out.trim().split("\n").at(-1)}`);
      const report = () => { try { return JSON.parse(readFileSync(join(reports, "live_seat.json"), "utf8")) as { entry: string; ok: boolean; t: number }; } catch { return undefined; } };
      for (let i = 0; i < 60 && !report(); i++) await sleep(150);
      const seatCopy = report()!.entry.split("/extensions/")[0]!;
      assert.equal(seatCopy, selected(), "the seat runs from the selected copy");
      const managerPid = (cli(["status", "--space", stackSpace, "--json"], stackEnv, stack).doc?.result as { stackManager?: { pid?: number } } | undefined)?.stackManager?.pid;
      const tree = (dir: string) => {
        const out: Record<string, string> = {};
        const walk = (p: string) => {
          const s = lstatSync(p);
          if (s.isSymbolicLink()) out[relative(dir, p)] = "link";
          else if (s.isDirectory()) for (const n of readdirSync(p).sort()) walk(join(p, n));
          else out[relative(dir, p)] = `${s.ino}:${createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 12)}`;
        };
        walk(dir);
        return out;
      };
      const seatBefore = tree(join(seatCopy, "extensions"));
      // A real connector failure for A: the selected copy's last seed was interrupted (its crash cursor is left), so
      // the service's launch of A's space stops on connector setup.
      writeFileSync(join(seatCopy, "seed", "reconcile.cursor.json"), JSON.stringify({ nonce: "fixture", package: "claude", phase: "add" }), { mode: 0o600 });
      await serve();
      let planned: Ack | undefined;
      for (let i = 0; i < 6 && planned?.steps?.find(item => item.step === "connectors")?.outcome !== "fix"; i++) planned = await ask("a", { request: "plan" });
      const offered = planned!.steps?.find(item => item.step === "connectors");
      const ran = applies(), refusals = refusedOps("connectors-repair");
      const applied = await ask("a", { request: "apply", digest: planned!.digest, consent: [] }, 600_000);
      const row = applied.steps?.find(item => item.step === "connectors");
      await sleep(800);
      const after = existsSync(seatCopy) ? tree(join(seatCopy, "extensions")) : undefined;
      const changed = after ? Object.keys({ ...seatBefore, ...after }).filter(k => seatBefore[k] !== after[k]) : ["(copy removed)"];
      const managerAfter = (cli(["status", "--space", stackSpace, "--json"], stackEnv, stack).doc?.result as { stackManager?: { pid?: number } } | undefined)?.stackManager?.pid;
      const fixes = (planned!.steps ?? []).filter(item => item.outcome === "fix" || item.outcome === "needs-you").map(item => `${item.step}:${item.outcome}`).join(",");
      console.log(`  R12 observed: offered ${offered?.outcome ?? "no step"} (plan ${fixes}); answered ${applied.state}${applied.reason ? `/${applied.reason}` : ""}, connectors ${row?.changed ? "changed" : row?.failed ? "failed" : "not run"}, ${applies() - ran} apply, ${refusedOps("connectors-repair") - refusals} refusal(s); seat copy ${changed.length} file(s) changed, selection ${selected() === seatCopy ? "unchanged" : "moved to a new copy"}, seat reads itself ${report()?.ok}, Manager pid ${managerPid} -> ${managerAfter}`);
      assert.equal(offered?.outcome, "fix", "A is offered the connector repair while a Manager and a seat run here");
      assert.notEqual(applied.state, "refused", `the repair is not refused (${applied.reason ?? ""})`);
      assert.equal(applies() - ran, 1, "1 apply");
      assert.equal(refusedOps("connectors-repair") - refusals, 0, "the service refused nothing");
      assert.equal(row?.changed, true, "the connector repair ran and succeeded");
      assert.equal(changed.length, 0, `the running seat's copy is byte for byte unchanged (${changed.slice(0, 2).join(", ")})`);
      assert.notEqual(selected(), seatCopy, "new launches use the repaired copy");
      assert.equal(existsSync(join(selected(), "seed", "reconcile.cursor.json")), false, "the interrupted seed is finished in the repaired copy");
      assert.equal(report()?.ok, true, "the seat still reads its own files");
      assert.ok(managerPid && managerAfter === managerPid, "the Manager kept running");
    } finally {
      const down = ["down", "--yes", "--json"];
      assertSmokeSandboxDown(stackAnchor, down, { cwd: stack, env: stackEnv });
      cli(down, stackEnv, stack);
    }
  });
  else console.log("SKIP R12: set COTAL_REPAIR_REAL_INSTALLED to an installed cotal-ai root (a source checkout keeps one connector copy)");
} finally {
  await stopService();
  // A stopped service leaves its hosted Managers running.
  for (const space of Object.keys(custody)) {
    const { file } = linuxManagerHost.location(machineHome, space, paths);
    if (existsSync(file)) spawnSync(systemctl, ["--user", "stop", linuxManagerHost.location(machineHome, space, paths, linuxManagerHost.readRecord(file) as { v: 1; nonce: string; version: string }).unit]);
  }
  for (const server of servers) { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}
console.log(`${passed} of ${passed + failures.length} cells passed${failures.length ? `; failed: ${failures.join(", ")}` : ""}. Fixture kept at ${root}`);
if (failures.length) process.exit(1);
