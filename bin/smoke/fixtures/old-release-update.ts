/** Updates from a real published release with two running agents under its hosted Manager, on a
 *  disposable GitHub-hosted runner (the Native cell workflow). Test-only; the four smoke files under
 *  bin/smoke/old-release-update-*.smoke.ts each run one group of these cells.
 *
 *  Launch shapes:
 *  - "checkout": a checkout-shaped CLI, the published bytes laid out the way 0.192.0 recognises a source
 *    checkout (implementations/cli/src/seed/paths.ts at that tag): the package copied to `<dir>/bin` beside
 *    an empty `pnpm-workspace.yaml`, run as `node <dir>/bin/dist/cotal.js`. A stand-in for the CLI that printed
 *    the reported lines on a Mac, until that machine's own `cotal` is known.
 *  - "npm": a plain `npm i -g` install, run through its bin launcher. Staged on Linux and macOS.
 *  - "repo": this repository's own built CLI (`node bin/dist/cotal.js`), a real source checkout. Packing in
 *    the same checkout rebuilds packages under that built CLI, so a "repo" cell needs a checkout nothing
 *    packed in: on the Native cell workflow the pack job packs, so set PACKED_CANDIDATE_DIR for a local run. */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { formatSentinel, skipSuite } from "@cotal-ai/smoke-kit";
import { processBirth } from "../../daemon/lifetime.js";

export const BUDGET_MS = 120_000;
export const exchangeSentence = "did not answer the continuity exchange";
export const promptLine = "Stop these agents and continue the update? [y/N]";
const repo = resolve(import.meta.dirname, "../../..");
const windows = process.platform === "win32";

type Call = { label: string; argv: string[]; exit: number | null; signal: NodeJS.Signals | null; elapsedMs: number; stdout: string; stderr: string };
type Seat = { name: string; pid: number | null; start: string | null };
export type Shape = "checkout" | "npm" | "repo";
export type ExchangeMode = "answering" | "stalled";

let passed = 0, failed = 0, skipped = 0;
const transcript: string[] = [];
export function check(name: string, ok: boolean, observed?: unknown): void {
  if (ok) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ FAIL: ${name}${observed === undefined ? "" : ` ${JSON.stringify(observed).slice(0, 1500)}`}`); }
}
export function skip(name: string, reason: string): void {
  skipped++;
  console.log(`  SKIP ${name}: ${reason}`);
}
/** Stdout to a pipe is asynchronous on Linux and macOS, so exiting straight after a long transcript
 *  drops its tail, the counts and the sentinel included. Exit only once the write has flushed. */
export async function finish(): Promise<never> {
  const text = `${failed ? `\n--- transcript ---\n${transcript.join("\n")}\n` : ""}\n${passed} passed, ${failed} failed, ${skipped} cell(s) skipped on ${process.platform}\n${formatSentinel({ passed, failed })}\n`;
  await new Promise<void>(done => process.stdout.write(text, () => done()));
  process.exit(failed ? 1 : 0);
}

/** These suites install a native user service under the account's own home, so they run only on a
 *  disposable GitHub-hosted runner, and only once per account. */
export function requireDisposableRunner(suite: string): void {
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted") {
    console.log(`${suite}: REFUSED, this suite installs a native user service in the account's own home; run it through the Native cell workflow on a GitHub-hosted runner`);
    process.exit(2);
  }
  const state = windows ? join(process.env.LOCALAPPDATA ?? homedir(), "Cotal") : join(homedir(), ".cotal");
  if (existsSync(state)) skipSuite(`${suite}: this runner account already has Cotal state from an earlier step`);
}

/** The runner needs a broker and, on Linux, a user manager that outlives the step. Set up once. */
export function prepareRunner(): void {
  if (process.platform === "linux") {
    const uid = String(process.getuid!());
    for (const argv of [["loginctl", "enable-linger", process.env.USER!], ["systemctl", "start", `user@${uid}.service`]]) {
      const run = spawnSync("sudo", argv, { encoding: "utf8" });
      assert.equal(run.status, 0, `${argv.join(" ")}: ${run.stderr}`);
    }
    process.env.XDG_RUNTIME_DIR = `/run/user/${uid}`;
    process.env.DBUS_SESSION_BUS_ADDRESS = `unix:path=/run/user/${uid}/bus`;
  }
  if (spawnSync("nats-server", ["--version"]).status === 0) return;
  const version = "v2.14.0";
  const os = windows ? "windows" : process.platform === "darwin" ? "darwin" : "linux";
  const arch = process.arch === "arm64" ? "arm64" : "amd64";
  const work = mkdtempSync(join(tmpdir(), "nats-"));
  const archive = `nats-server-${version}-${os}-${arch}`;
  const ext = windows ? "zip" : "tar.gz";
  const base = `https://github.com/nats-io/nats-server/releases/download/${version}`;
  const fetch = (url: string, to: string) => assert.equal(spawnSync("curl", ["-fsSL", url, "-o", to]).status, 0, `download ${url}`);
  fetch(`${base}/${archive}.${ext}`, join(work, `nats.${ext}`));
  fetch(`${base}/SHA256SUMS`, join(work, "SHA256SUMS"));
  const sums = readFileSync(join(work, "SHA256SUMS"), "utf8").split("\n").find(line => line.endsWith(` ${archive}.${ext}`))?.split(/\s+/)[0];
  const got = spawnSync(process.execPath, ["-e", `process.stdout.write(require('crypto').createHash('sha256').update(require('fs').readFileSync(${JSON.stringify(join(work, `nats.${ext}`))})).digest('hex'))`], { encoding: "utf8" }).stdout;
  assert.equal(got, sums, "nats-server archive checksum");
  // Under Git Bash, `tar` is GNU tar, which reads `C:\…` as a remote host; Windows' own bsdtar unpacks zip.
  const unpack = windows
    ? spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe"), ["-xf", join(work, `nats.${ext}`), "-C", work])
    : spawnSync("tar", ["-xzf", join(work, `nats.${ext}`), "-C", work]);
  assert.equal(unpack.status, 0, `unpack nats-server: ${unpack.stderr}`);
  process.env.PATH = [join(work, archive), process.env.PATH].join(delimiter);
}

/** Pack this tree as the candidate release, or take the one the Native cell pack job packed from it,
 *  and serve it through a registry that proxies the public one. */
export async function candidate(work: string) {
  const baseline = await import(pathToFileURL(join(repo, "scripts/automatic-update-platform-baseline.mjs")).href);
  const packed = process.env.PACKED_CANDIDATE_DIR;
  const directory = packed || join(work, "candidate");
  if (packed) {
    const source = JSON.parse(readFileSync(join(packed, "manifest.json"), "utf8")).source;
    const head = spawnSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).stdout.trim();
    assert.equal(source, head, "the packed candidate comes from this tree");
  } else await baseline.packCandidate(directory, "B");
  const registry = await baseline.candidateRegistry(directory, "B", "https://registry.npmjs.org/");
  return { registry, configure: baseline.configureCandidateRegistry as (home: string, url: string) => () => void, directory };
}

const npmFile = windows ? process.execPath : "npm";
const npmArgs = windows ? [join(dirname(process.execPath), "node_modules/npm/bin/npm-cli.js")] : [];

export interface Rig {
  home: string; root: string; prefix: string; env: NodeJS.ProcessEnv; space: string; manager: string;
  cotal(label: string, argv: string[], opts?: CallOptions): Promise<Call>;
  npm(label: string, argv: string[]): Promise<Call>;
  seats(label: string): Promise<Seat[]>;
  before: Seat[];
  sameAgents(after: Seat[]): boolean;
  /** Each credential exchange from now on answers normally or is held until the caller gives up. */
  exchange(mode: ExchangeMode): { count(): number };
  close(): Promise<void>;
}
interface CallOptions { timeout?: number; answer?: { when: string; with: string; afterMs: number }; env?: NodeJS.ProcessEnv }

export async function startRig(opts: { source: string; shape: Shape; label: string; registry?: string; answers?: boolean }): Promise<Rig> {
  const home = homedir();
  // The native service reads the account's own config and Cotal homes; the CLI must use the same ones.
  const cotalHome = windows ? join(process.env.LOCALAPPDATA!, "Cotal") : join(home, ".cotal");
  const configRoot = windows ? process.env.APPDATA! : join(home, ".config");
  const root = mkdtempSync(join(tmpdir(), "cotal-old-release-"));
  const prefix = join(root, "prefix"), project = join(root, "project");
  for (const dir of [prefix, project, cotalHome, join(root, "tmp")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && key !== "XDG_CONFIG_HOME" && !["npm_config_prefix", "path"].includes(key.toLowerCase()))),
    // No COTAL_HOME or XDG_CONFIG_HOME: the CLI resolves the same default homes as the native service.
    HOME: home, TMPDIR: join(root, "tmp"),
    // A person's shell has only absolute PATH entries; `pnpm exec` adds a relative `node_modules/.bin`,
    // which the release's service setup rightly refuses to record.
    PATH: (process.env.PATH ?? "").split(delimiter).filter(entry => entry !== "" && isAbsolute(entry)).join(delimiter),
    npm_config_prefix: prefix, npm_config_cache: join(root, "npm-cache"), DO_NOT_TRACK: "1", COTAL_TELEMETRY: "off", NO_COLOR: "1",
    // A source that is not on the public registry is installed from the candidate registry.
    ...(opts.registry ? { npm_config_registry: opts.registry } : {}),
  };
  const cleanup: Array<() => Promise<unknown> | unknown> = [];
  const unwind = async () => {
    for (const step of cleanup.reverse()) {
      const started = Date.now();
      try { await step(); } catch (error) { console.log(`  cleanup: ${(error as Error).message}`); }
      if (Date.now() - started > 10_000) console.log(`  cleanup step took ${Math.round((Date.now() - started) / 1000)} s`);
    }
    rmSync(root, { recursive: true, force: true });
  };
  const call = async (label: string, file: string, argv: string[], o: CallOptions = {}): Promise<Call> => {
    if (o.answer) await terminalWorks(project, o.env ?? env);
    return run(label, file, argv, o);
  };
  const run = (label: string, file: string, argv: string[], o: CallOptions) => new Promise<Call>(done => {
    const started = Date.now();
    const child = o.answer ? spawnTerminal(file, argv, project, o.env ?? env) : spawn(file, argv, { cwd: project, env: o.env ?? env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let stdout = "", stderr = "", answered = false;
    const timer = setTimeout(() => child.kill("SIGKILL"), o.timeout ?? 300_000);
    child.stdout!.on("data", bytes => {
      stdout += bytes;
      if (o.answer && !answered && stdout.includes(o.answer.when)) {
        answered = true;
        setTimeout(() => child.stdin!.write(o.answer!.with), o.answer.afterMs);
      }
    });
    child.stderr!.on("data", bytes => { stderr += bytes; });
    child.once("close", (exit, signal) => {
      clearTimeout(timer);
      const row: Call = { label, argv, exit, signal, elapsedMs: Date.now() - started, stdout, stderr };
      transcript.push(`$ ${label}: ${[file, ...argv].join(" ")}\n${stdout}${stderr}[exit ${exit}${signal ? ` ${signal}` : ""}, ${row.elapsedMs} ms]\n`);
      done(row);
    });
  });
  const ok = (row: Call, what: string) => { assert.equal(row.exit, 0, `${what}: ${row.stdout}${row.stderr}`); return row; };
  const npm = (label: string, argv: string[]) => call(label, npmFile, [...npmArgs, ...argv]);

  try {
    let installed = join(repo, "bin");
    if (opts.shape !== "repo") {
      ok(await npm("install published source", ["install", "-g", "--prefix", prefix, `cotal-ai@${opts.source}`, "--no-audit", "--no-fund"]), "source install");
      installed = windows ? join(prefix, "node_modules/cotal-ai") : join(prefix, "lib/node_modules/cotal-ai");
    }
    assert.equal(JSON.parse(readFileSync(join(installed, "package.json"), "utf8")).version, opts.source);
    let cotal: Rig["cotal"];
    if (opts.shape === "repo") {
      const cli = join(repo, "bin/dist/cotal.js");
      cotal = (label, argv, o) => call(label, process.execPath, [cli, ...argv], o);
    } else if (opts.shape === "checkout") {
      const checkout = join(root, "checkout");
      mkdirSync(checkout, { mode: 0o700 });
      cpSync(installed, join(checkout, "bin"), { recursive: true, verbatimSymlinks: true });
      writeFileSync(join(checkout, "pnpm-workspace.yaml"), "packages: []\n");
      const cli = join(checkout, "bin/dist/cotal.js");
      cotal = (label, argv, o) => call(label, process.execPath, [cli, ...argv], o);
    } else {
      env.PATH = [windows ? prefix : join(prefix, "bin"), env.PATH].join(delimiter);
      const launcher = windows ? join(prefix, "cotal.cmd") : join(prefix, "bin/cotal");
      cotal = (label, argv, o) => windows ? call(label, "cmd.exe", ["/d", "/s", "/c", launcher, ...argv], o) : call(label, launcher, argv, o);
    }
    const { DO_NOT_TRACK: _dnt, COTAL_TELEMETRY: _level, ...trackingEnv } = env;
    ok(await cotal("save telemetry opt-out", ["telemetry", "off", "--json"], { env: trackingEnv }), "telemetry");

    let gate: ((request: { actor: unknown; view: unknown }, response: import("node:http").ServerResponse) => Promise<boolean>) | undefined;
    const { prepareUpdateParticipant } = await import("../../../implementations/auth/smoke/update-participant.fixture.js");
    const report: Record<string, unknown> = {};
    // The participant fixture writes the registry and sign-in through this process, so it needs the
    // explicit homes; the CLI it serves reads the same paths by default.
    const fixtureEnv = { ...env, COTAL_HOME: cotalHome, XDG_CONFIG_HOME: configRoot };
    const closeParticipant = await prepareUpdateParticipant({ env: fixtureEnv, project, cotalHome, report, label: opts.label,
      exchangeGate: (request, response) => gate ? gate(request, response) : Promise.resolve(false) });
    cleanup.push(closeParticipant);
    const space = (report.participant as { space: string }).space;

    const fixture = writeSeatFixture(root, join(installed, "node_modules/@cotal-ai/core/dist/index.js"), opts.source, opts.answers === true);
    // Preparation only: a checkout may write the seed store when told it is a sandbox.
    if (opts.shape !== "npm") env.COTAL_ALLOW_CHECKOUT_SEED = "1";
    ok(await cotal("seed published connectors", ["ext", "seed"]), "seed");
    ok(await cotal("register stand-in connector", ["ext", "add", fixture]), "stand-in");
    cleanup.push(() => { rmSync(cotalHome, { recursive: true, force: true }); rmSync(join(configRoot, windows ? "Cotal" : "cotal"), { recursive: true, force: true }); });
    const setup = ok(await cotal("start daemon-hosted Manager", ["daemon", "setup", "--space", space, "--json"]), "daemon setup");
    cleanup.push(() => cotal("uninstall native service", ["daemon", "uninstall", "--yes", "--json"]));
    const manager = JSON.parse(setup.stdout).result.manager;
    assert.equal(manager?.state, "answering", "the hosted Manager answers before the update");
    delete env.COTAL_ALLOW_CHECKOUT_SEED;
    for (const name of ["research", "research_2"]) {
      ok(await cotal(`spawn ${name}`, ["spawn", "--agent", "upgrade-standin", "--on", manager.instanceId, "--name", name, "--detach", "--no-events", "--space", space]), `spawn ${name}`);
    }
    const seats = async (label: string): Promise<Seat[]> => {
      const ps = ok(await cotal(label, ["ps", "--on", manager.instanceId, "--space", space, "--json"]), label);
      // A seat row names its agent and its process at the top level (manager-contract.ts).
      const items = (JSON.parse(ps.stdout).result.items ?? []) as Array<{ name?: string; pid?: number | null }>;
      return items.map(item => {
        const pid = item.pid ?? null;
        return { name: item.name ?? "", pid, start: pid ? processBirth(pid) ?? null : null };
      });
    };
    const before = await seats("agents before the update");
    assert.equal(before.length, 2, "two agents run before the update");
    assert(before.every(seat => seat.pid && seat.start), "both agents have a live process before the update");
    let exchanges = 0;
    return {
      home, root, prefix, env, space, manager: manager.instanceId, cotal, npm, seats, before,
      sameAgents: after => after.length === 2 && before.every(seat => after.some(row => row.name === seat.name && row.pid === seat.pid && row.start === seat.start)
        && processBirth(seat.pid!) === seat.start),
      exchange(mode) {
        exchanges = 0;
        gate = mode === "stalled"
          ? async (_request, response) => { exchanges++; await new Promise(done => response.once("close", done)); return true; }
          : async () => { exchanges++; return false; };
        return { count: () => exchanges };
      },
      close: unwind,
    };
  } catch (error) {
    await unwind();
    throw error;
  }
}

/** A prompt needs a terminal: 0.192.0 asks only when stdin and stdout are TTYs (update-entry.ts:727). */
function spawnTerminal(file: string, argv: string[], cwd: string, env: NodeJS.ProcessEnv) {
  assert(!windows, "a terminal prompt is driven only on Linux and macOS");
  // BSD script on macOS needs a terminal on its own stdin, which a runner step does not have. Python's
  // pty module gives the command one and copies the pipes through it. Linux keeps util-linux script.
  if (process.platform === "darwin") return spawn("python3", ["-c", PTY_RUN, file, ...argv], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  const command = [file, ...argv].map(value => `'${value.replaceAll("'", "'\\''")}'`).join(" ");
  return spawn("script", ["-q", "-e", "-c", command, "/dev/null"], { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
}

const PTY_RUN = "import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))";

let terminalProbe: Promise<void> | undefined;
/** The prompt cells mean nothing without a terminal, so the first one proves the wrapper gives one. */
function terminalWorks(cwd: string, env: NodeJS.ProcessEnv): Promise<void> {
  return terminalProbe ??= new Promise<void>((done, fail) => {
    const probe = spawnTerminal(process.execPath, ["-e", "process.stdout.write(`tty:${process.stdin.isTTY === true && process.stdout.isTTY === true}`)"], cwd, env);
    let text = "";
    probe.stdout!.on("data", bytes => { text += bytes; });
    probe.stderr!.on("data", bytes => { text += bytes; });
    probe.once("error", fail);
    probe.once("close", exit => exit === 0 && text.includes("tty:true") ? done()
      : fail(new Error(`the terminal wrapper gives the command no terminal on ${process.platform} (exit ${exit}): ${text.trim().slice(-400)}`)));
  });
}

/** The lines of `text` that are `expected`, in that order, each after the one before. */
export function linesInOrder(text: string, expected: string[]): { ok: boolean; missing?: string } {
  let at = 0;
  for (const line of expected) {
    const found = text.indexOf(line, at);
    if (found < 0) return { ok: false, missing: line };
    at = found + line.length;
  }
  return { ok: true };
}

/** The service switches by itself once no agent runs; wait for it. */
export async function serviceVersionAfterAgentsEnd(rig: Rig, target: string): Promise<string | undefined> {
  for (const name of ["research", "research_2"]) {
    const stopped = await rig.cotal(`stop ${name}`, ["stop", name, "--on", rig.manager, "--space", rig.space]);
    assert.equal(stopped.exit, 0, `stop ${name}: ${stopped.stdout}${stopped.stderr}`);
  }
  let version: string | undefined;
  for (let i = 0; i < 90; i++) {
    const row = await rig.cotal("service status after the agents end", ["daemon", "status", "--json"]);
    version = row.exit === 0 ? JSON.parse(row.stdout).result?.version : undefined;
    if (version === target) return version;
    await delay(2_000);
  }
  return version;
}

/** The stand-in connector: each seat is a real process that joins the space through the Manager's
 *  bearer command (a user-auth space) or the credential it minted (a static-auth space) and stays until it is
 *  stopped. With `answers`, it also reads its direct messages and answers each one that starts with `turn `
 *  with `<its pid>:<the text>`, as a reply to it, and prints any error it meets as its one last line. */
export function writeSeatFixture(root: string, coreEntry: string, version: string, answers: boolean): string {
  const fixture = join(root, "seat-fixture");
  mkdirSync(fixture, { mode: 0o700 });
  const core = pathToFileURL(coreEntry).href;
  writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "cotal-upgrade-native-fixture", version, type: "module", main: "index.js", peerDependencies: { "@cotal-ai/core": "*" } }));
  const seat = join(fixture, "seat.mjs");
  // A consuming seat binds a task queue for any role it carries, and a spawn provisions none, so it carries no role.
  const seatRole = answers ? "" : "role:'worker',";
  writeFileSync(seat, `import {CotalEndpoint} from ${JSON.stringify(core)};import {readFileSync} from 'node:fs';import {execFile} from 'node:child_process';const e=process.env;const auth=e.COTAL_CREDS?{creds:readFileSync(e.COTAL_CREDS,'utf8'),card:{id:e.COTAL_ID,name:e.COTAL_NAME,${seatRole}kind:'agent'}}:(()=>{const cmd=JSON.parse(e.COTAL_BEARER_CMD);return {bearer:()=>new Promise((resolve,reject)=>execFile(cmd[0],cmd.slice(1),(error,stdout)=>error?reject(error):resolve(stdout.trim()))),sentinelCreds:readFileSync(e.COTAL_SENTINEL_CREDS,'utf8'),card:{owner:e.COTAL_OWNER,actor:e.COTAL_ACTOR,name:e.COTAL_NAME,${seatRole}kind:'agent'}};})();const ep=new CotalEndpoint({space:e.COTAL_SPACE,servers:e.COTAL_SERVERS,...auth,lifecycleUid:e.COTAL_LIFECYCLE_UID,channels:[],consume:${answers},registerPresence:true});ep.on('error',console.error);${answers ? `const fail=e=>{console.error('stand-in seat: '+String(e&&e.stack||e).replace(/\\s+/g,' ').slice(0,1500));process.exit(1);};process.on('uncaughtException',fail);process.on('unhandledRejection',fail);ep.on('message',(m,d)=>{const text=(m.parts??[]).map(p=>p.kind==='text'?p.text:'').join('');if(!text.startsWith('turn ')){d.ack();return;}void ep.unicast(m.from.id,process.pid+':'+text,{replyTo:m.id}).then(()=>d.ack(),()=>{});});` : ""}${answers ? "await ep.start().catch(fail);" : "await ep.start();"}setInterval(()=>{},1000);for(const s of ['SIGINT','SIGTERM'])process.on(s,()=>ep.stop().finally(()=>process.exit(0)));`);
  writeFileSync(join(fixture, "index.js"), `import {registry} from '@cotal-ai/core';import {fileURLToPath} from 'node:url';registry.register({kind:'connector',name:'upgrade-standin',requires:['node'],buildLaunch:o=>({command:process.execPath,args:[fileURLToPath(new URL('./seat.mjs',import.meta.url))],env:{...process.env,COTAL_SPACE:o.space,COTAL_SERVERS:String(o.servers),...(o.userAuth?{COTAL_OWNER:o.userAuth.owner,COTAL_ACTOR:o.userAuth.actor,COTAL_SENTINEL_CREDS:o.userAuth.sentinelCredsPath,COTAL_BEARER_CMD:JSON.stringify(o.userAuth.bearerCmd)}:{COTAL_CREDS:String(o.creds),COTAL_ID:String(o.id)}),COTAL_NAME:o.name,COTAL_LIFECYCLE_UID:String(o.lifecycleUid)}})});`);
  return fixture;
}

export interface Cell {
  name: string;
  /** Why this cell does not apply here, or undefined to run it. */
  skip?: string;
  run(work: string, target: Awaited<ReturnType<typeof candidate>>): Promise<void>;
}

/** One Native cell suite: prepare the runner, pack the candidate once, run each cell in its own home. */
export async function runSuite(suite: string, cells: Cell[], provide: (work: string) => Promise<{ close(): Promise<unknown> | unknown; version: string }> = async work => {
  const target = await candidate(work);
  return Object.assign(target, { close: () => target.registry.close(), version: target.registry.identity.version as string });
}): Promise<never> {
  requireDisposableRunner(suite);
  prepareRunner();
  const work = mkdtempSync(join(tmpdir(), "cotal-old-release-suite-"));
  const runnable = cells.filter(cell => !cell.skip);
  for (const cell of cells) if (cell.skip) skip(cell.name, cell.skip);
  if (!runnable.length) skipSuite(`${suite}: every cell is skipped on ${process.platform}`);
  const packed = Date.now();
  const target = await provide(work);
  console.log(process.env.PACKED_CANDIDATE_DIR
    ? `candidate ${target.version} from the pack job`
    : `candidate ${target.version} packed in ${Math.round((Date.now() - packed) / 1000)} s`);
  try {
    for (const cell of runnable) {
      console.log(`\n${cell.name}`);
      const started = Date.now();
      try { await cell.run(work, target as never); }
      catch (error) { check(`${cell.name}: the cell ran to its checks`, false, (error as Error).stack ?? String(error)); }
      console.log(`  ${cell.name}: ${Math.round((Date.now() - started) / 1000)} s`);
    }
  } finally { await bounded("close the candidate registry", () => target.close()); }
  await bounded("remove the suite's work directory", () => rmSync(work, { recursive: true, force: true }));
  return finish();
}

/** Teardown never holds the job open: a registry whose clients keep connections alive does not finish
 *  closing, so each step gets 30 s and its outcome is printed. finish() then exits the process. */
async function bounded(step: string, run: () => unknown): Promise<void> {
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    Promise.resolve().then(run).then(() => "done", (error: Error) => `failed: ${error.message}`),
    new Promise<string>(done => { timer = setTimeout(() => done("still running after 30 s; left to the process exit"), 30_000); }),
  ]);
  clearTimeout(timer);
  console.log(`teardown: ${step}: ${outcome} (${Math.round((Date.now() - started) / 1000)} s)`);
}

/** Point npm at the candidate registry for this rig's account, for the update under test. */
export function useCandidate(rig: Rig, target: Awaited<ReturnType<typeof candidate>>): string {
  rig.env.npm_config_registry = target.registry.url;
  const restore = target.configure(rig.home, target.registry.url);
  const close = rig.close;
  rig.close = async () => { try { restore(); } finally { await close(); } };
  return target.registry.identity.version as string;
}
