/**
 * `cotal daemon`: the lifetime lock, stale-socket recovery, and the user-service install surface.
 *
 * Every cell drives the shipped code: `serveDaemon` in this process or a real child of the
 * composition root (`bin/cotal.ts`), over real unix sockets, with real SIGKILLs. Nothing restates
 * the rule under test; each cell counts what happened on disk, on the wire, or in the daemon's own
 * counters.
 *
 * Contract:
 * - Both daemon forms hold one lifetime lock. The default daemon's is `$COTAL_HOME/daemon/daemon.lock`.
 * - The lock is a kernel-held `flock(2)`: the kernel releases it when the holder dies, SIGKILL
 *   included, so the next start learns its predecessor is gone without judging a recorded pid.
 * - A second serve for the same daemon refuses CONFLICT / LOCK_HELD naming the live holder.
 * - An endpoint lock serializes starts across homes. A start reclaims only an unchanged socket
 *   that this user owns and that refuses a connect. Answering listeners stay in place.
 * - `install` writes one systemd user unit with `Restart=always` and `WantedBy=default.target`,
 *   and refuses a second install. `uninstall` refuses with no recorded unit.
 * - `serve` prints one ready line, `daemon ready at <socket>`, on stdout and none on stderr.
 * - A refusal that names a command after other words writes it in backticks, and its plain text
 *   and its `--json` text are the same.
 *
 * Cells (each asserts counts or exact codes, never just "no error"):
 *  L1 control: `serve` binds the fixed socket and prints one ready line, on stdout; `status` answers
 *     that pid, the lock file exists, and a second serve refuses CONFLICT / LOCK_HELD naming the live
 *     pid with the socket's inode unchanged, its Next naming `cotal daemon status` in plain and --json;
 *  L2 the lock is kernel-held, not a pid record: an independent `flock` on the lock file is refused
 *     while the daemon serves and granted after SIGKILL, with the record still naming the dead pid.
 *     This is the cell that fails if the lock ever becomes an inferred-liveness record again;
 *  L3 recovery: after SIGKILL the socket survives with inode I, which the suite pins under a second
 *     name; the next serve succeeds, reports `socketsRecovered === 1`, leaves the pin as I's only
 *     link, binds another inode at the path, and `status` answers the new pid;
 *  L3b a refused runtime-directory preflight preserves the predecessor's record across retries;
 *     after the mode is corrected, the same dead socket is recovered and clean close clears it.
 *  L3c a logging failure after the old socket is removed never restores that consumed record.
 *  L4 a live listener the record does not name is refused: after SIGKILL the operator replaces the stale
 *     socket with a different same-uid listener's, bound while the dead inode is pinned so its number
 *     differs. The next serve refuses CONFLICT / ALREADY_RUNNING, removes 0 files, the listener's
 *     inode is unchanged and it received 0 bytes. Its Next names the socket in plain and --json;
 *  L4b a live socket with the recorded numbers is refused: after SIGKILL a same-uid listener replaces
 *     the stale socket and the record names its device and inode numbers, as a filesystem that reuses
 *     a freed inode number leaves it. The next serve refuses CONFLICT / ALREADY_RUNNING because a
 *     connect to it was answered, removes 0 files, and the listener received 0 bytes. It says another
 *     process is listening at that path and serve does not start until that process releases it, and
 *     its Next names `ss -xlp` and `fuser <path>`, in plain and --json.
 *     `status` refuses PEER_NOT_LOCK_OWNER, and with the socket at 0700 SOCKET_WRONG_MODE, each with a
 *     Next naming the portable ownership or protection check, in plain and --json;
 *  L5 a clean stop leaves no generation to recover: after `close()` the record names no socket and
 *     `status` refuses NOT_RUNNING with guidance for the available supervisor, so a foreign socket placed at the path
 *     is refused ALREADY_RUNNING and kept;
 *  L6 `install --dry-run` through the CLI: it names the unit, path and digest, writes nothing, and
 *     the rendered unit carries `Restart=always`, `WantedBy=default.target`, an absolute pinned
 *     PATH and a `daemon serve` ExecStart under this entry. With a recorded unit it refuses CONFLICT
 *     naming `cotal daemon uninstall`;
 *  L7 refusals with no effect: `uninstall` with no recorded unit refuses TARGET_NOT_FOUND naming
 *     `cotal daemon install`, and `uninstall` outside a terminal without `--yes` refuses USAGE_INVALID;
 *  L8 `setup` validates before it touches anything: account setup without a provider or installed
 *     daemon, a missing `--space` with `--no-manager` or `--wait`, a non-loopback HTTP
 *     `--idp` and an out-of-range `--wait` each refuse USAGE_INVALID with no unit written; and with
 *     a daemon already answering while no unit is recorded it refuses CONFLICT /
 *     RUNNING_WITHOUT_UNIT rather than installing a second one its lifetime lock would refuse.
 *     `setup` reaching connected is proven against a real space in
 *     `bin/smoke/daemon-service-connect.smoke.ts`.
 *  L9 `install --dry-run` outside a logged-in session: with USER and LOGNAME unset it refuses
 *     TARGET_UNAVAILABLE naming both, and with them set and a private runtime directory it refuses
 *     DEPENDENCY_UNAVAILABLE naming `systemctl --user show-environment`. Each has a Next, in plain
 *     and --json, and writes no receipt.
 *
 * L6 uses a read-only systemd environment fixture. The CLI still checks the real directory chain
 * and refuses native actions outside the fixture. L8 refuses before any unit is rendered.
 *
 * Applying an install writes a unit into the operator's own `~/.config/systemd/user` and enables it
 * with their user manager, which this suite will not do. So `install` and `uninstall` are covered
 * here up to their refusals and their preview, and the apply path, the restart systemd performs
 * after `systemctl --user kill -s KILL`, logout survival through linger, and removal are proven
 * against a real user manager in a disposable container.
 *
 * Run: tsx bin/smoke/daemon-lifetime.smoke.ts   (Linux only)
 */
import { chmodSync, closeSync, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { constants } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { flockExclusiveNb, peerCredentials } from "@cotal-ai/seat";
import { openTelemetryIntake } from "../../implementations/cli/smoke/_telemetry-intake.js";
import { daemonPaths, daemonPathsFor } from "../daemon/endpoint.js";
import { serveDaemon } from "../daemon/server.js";

if (process.platform !== "linux") skipSuite(`daemon-lifetime smoke: Linux only; skipped on ${process.platform}`);
const scratchParent = process.env.COTAL_DAEMON_SMOKE_TMP ?? tmpdir();
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..", "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0, skipped = 0;

function check(what: string, ok: boolean, detail?: unknown): void {
  if (ok) { pass++; console.log(`  ✓ ${what}`); return; }
  fail++;
  console.error(`  ✗ ${what}${detail === undefined ? "" : `\n      ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}
function skip(what: string, why: string): void {
  skipped++;
  console.log(`  - SKIPPED ${what}: ${why}`);
}
async function cell(title: string, body: () => Promise<void>): Promise<void> {
  console.log(`\n${title}`);
  const before = children.length;
  try { await body(); } catch (e) { fail++; console.error(`  ✗ ${title} threw:`, e instanceof Error ? (e.stack ?? e.message) : e); }
  finally {
    // A cell that threw must not leave a child holding the lifetime lock for the next one.
    for (const c of children.slice(before)) await kill(c);
    children.length = before;
  }
}

/** An owned scratch root standing in for the operator's home: its own COTAL_HOME and runtime dir. */
const root = mkdtempSync(join(scratchParent, "cdl-"));
const home = join(root, "h");
const rtDir = join(root, "r");
mkdirSync(home, { mode: 0o700, recursive: true });
mkdirSync(rtDir, { mode: 0o700, recursive: true });
// Linux paths always carry the socket directory; only a Windows pipe has none.
const linuxPaths = daemonPaths({ XDG_RUNTIME_DIR: rtDir }, home);
const paths = { ...linuxPaths, dir: linuxPaths.dir! };
// `sun_path` is 108 bytes including its terminator, and the daemon binds a private name beside its
// socket before publishing it. A root too deep to hold that name would fail as an opaque EINVAL
// from listen(2), so it is refused here by name instead.
const longestBind = join(paths.dir, ".bind-1234567-0123456789ab");
if (Buffer.byteLength(longestBind) > 107) {
  rmSync(root, { recursive: true, force: true });
  skipSuite(`daemon-lifetime smoke: ${scratchParent} is too deep for a unix socket path (${longestBind} is ${Buffer.byteLength(longestBind)} bytes, the limit is 107). Set COTAL_DAEMON_SMOKE_TMP to a shorter directory.`);
}
const peerUid = (s: Parameters<typeof peerCredentials>[0]) => peerCredentials(s).uid;
const serve = () => serveDaemon({ paths, version: "0.0.0-smoke", peerUid, sessionDir: home } as Parameters<typeof serveDaemon>[0]);

const children: ChildProcess[] = [];
/** The daemon as a real child whose own pid is the daemon's, so a SIGKILL kills the holder. */
function child(args: string[], opts: { env?: NodeJS.ProcessEnv; directory?: string } = {}): ChildProcess {
  const entry = opts.directory === undefined
    ? ["--import", import.meta.resolve("tsx"), join(repo, "bin", "cotal.ts")]
    : [join(repo, "bin", "dist", "daemon-cwd.js"), opts.directory];
  const c = spawn(process.execPath, [...entry, "daemon", ...args], {
    cwd: root, env: { ...process.env, XDG_RUNTIME_DIR: rtDir, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", ...opts.env }, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(c);
  return c;
}
async function cli(...args: string[]): Promise<{ status: number | null; doc: Record<string, any>; out: string; err: string }> {
  return cliEnv({}, ...args);
}
/** Like {@link cli}, with `env` laid over the child's environment; an `undefined` value unsets it. */
async function cliEnv(env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ status: number | null; doc: Record<string, any>; out: string; err: string }> {
  const c = child(args, { env });
  let out = "", err = "";
  c.stdout!.on("data", (b) => { out += String(b); });
  c.stderr!.on("data", (b) => { err += String(b); });
  const status = await Promise.race([new Promise<number | null>((r) => c.once("exit", (x) => r(x))), sleep(120_000).then(() => { c.kill("SIGKILL"); return -1; })]);
  let doc: Record<string, any> = {};
  try { doc = JSON.parse(out) as Record<string, any>; } catch { /* reported by the cell */ }
  return { status, doc, out, err };
}
/** The built CLI entry. A systemd unit must pin a durable executable, so the install cells drive
 *  this rather than the tsx loader the other cells use. */
const shipped = join(repo, "bin", "dist", "cotal.js");
/** Run the shipped entry with L6's private unit directory. */
async function shippedCli(env: NodeJS.ProcessEnv, ...args: string[]): Promise<{ status: number | null; doc: Record<string, any>; out: string; err: string }> {
  const c = spawn(process.execPath, [shipped, "daemon", ...args], {
    cwd: root, env: { ...process.env, XDG_RUNTIME_DIR: rtDir, COTAL_HOME: home, COTAL_SKIP_CONNECTOR_SEED: "1", NO_COLOR: "1", ...env }, stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(c);
  let out = "", err = "";
  c.stdout!.on("data", (b) => { out += String(b); });
  c.stderr!.on("data", (b) => { err += String(b); });
  const status = await Promise.race([new Promise<number | null>((r) => c.once("exit", (x) => r(x))), sleep(120_000).then(() => { c.kill("SIGKILL"); return -1; })]);
  let doc: Record<string, any> = {};
  try { doc = JSON.parse(out) as Record<string, any>; } catch { /* reported by the cell */ }
  return { status, doc, out, err };
}

/** Start a serving child and wait for its ready line, returning its pid and what it printed so far. */
async function serveChild(directory?: string, env?: NodeJS.ProcessEnv, args: string[] = []): Promise<{ proc: ChildProcess; pid: number; out: () => string; err: () => string }> {
  const c = child(["serve", ...args], { directory, env });
  let out = "", err = "";
  c.stdout!.on("data", (b) => { out += String(b); });
  c.stderr!.on("data", (b) => { err += String(b); });
  // The child loads the whole composition root through tsx, which is slow on a loaded host.
  for (let i = 0; i < 1200 && !out.includes("daemon ready at") && c.exitCode === null; i++) await sleep(50);
  if (!out.includes("daemon ready at")) {
    await kill(c);
    throw new Error(`the serving child never reported ready (exit ${c.exitCode}); stdout=${JSON.stringify(out)} stderr=${JSON.stringify(err.slice(-600))}`);
  }
  return { proc: c, pid: c.pid!, out: () => out, err: () => err };
}
/** A refusal's message and Next, read from its --json document and found as the same text in its
 *  plain output, so the two presentations cannot drift. */
function sameText(json: { doc: Record<string, any> }, plain: { out: string; err: string }): boolean {
  const text = `${plain.out}${plain.err}`;
  return typeof json.doc.error?.message === "string" && typeof json.doc.error?.remedy === "string"
    && text.includes(json.doc.error.message) && text.includes(`Next\n  ${json.doc.error.remedy}`);
}
async function kill(c: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
  if (c.exitCode !== null || c.signalCode !== null) return;
  const exit = new Promise<void>((r) => c.once("exit", () => r()));
  c.kill(signal);
  await Promise.race([exit, sleep(10_000)]);
}
const ino = (p: string) => lstatSync(p).ino;
const lockRecord = (): Record<string, any> | undefined => {
  try { const t = readFileSync(paths.lock, "utf8"); return t.trim() ? JSON.parse(t) as Record<string, any> : undefined; } catch { return undefined; }
};
/** True when an independent descriptor can take the lock, i.e. the kernel holds it for nobody. */
function lockIsFree(): boolean {
  const fd = openSync(paths.lock, constants.O_RDWR | constants.O_CREAT, 0o600);
  try { return flockExclusiveNb(fd); } finally { closeSync(fd); }
}
/** A different same-uid process listening at `path`, reporting any byte it receives. */
async function impostor(path: string): Promise<{ proc: ChildProcess; gotBytes: () => boolean }> {
  const c = spawn(process.execPath, ["-e", `const s=require("net").createServer(x=>x.on("data",()=>process.stdout.write("GOT-BYTES\\n")));s.listen(${JSON.stringify(path)},()=>{require("fs").chmodSync(${JSON.stringify(path)},0o600);process.stdout.write("LISTENING\\n")});`], { stdio: ["ignore", "pipe", "ignore"] });
  children.push(c);
  let out = "";
  c.stdout!.on("data", (b) => { out += String(b); });
  for (let i = 0; i < 200 && !out.includes("LISTENING"); i++) await sleep(50);
  if (!out.includes("LISTENING")) throw new Error("the impostor listener never bound");
  return { proc: c, gotBytes: () => out.includes("GOT-BYTES") };
}

console.log(`daemon lifetime smoke in ${root}`);

try {
  await cell("L0 the shipped bootstrap sets cwd before the daemon starts", async () => {
    if (!existsSync(join(repo, "bin", "dist", "daemon-cwd.js"))) throw new Error("build the shipped daemon cwd entry before running this cell");
    const directory = join(root, "service-home");
    mkdirSync(directory, { mode: 0o700 });
    const linked = join(root, "linked-home");
    symlinkSync(directory, linked);
    for (const [invalid, reason] of [["relative", "needs an absolute directory"], [linked, "must be a real directory owned by this user"]] as const) {
      const c = child(["serve"], { directory: invalid });
      let err = "";
      c.stderr!.on("data", b => { err += String(b); });
      const status = await Promise.race([new Promise<number | null>(r => c.once("exit", r)), sleep(10_000).then(() => -1)]);
      check("L0 relative or symlink cwd refuses before serving", status === 1 && err.includes(reason) && !existsSync(paths.lock));
    }
    const d = await serveChild(directory);
    check("L0 kernel cwd is the requested directory, not the launching cwd", realpathSync(`/proc/${d.pid}/cwd`) === realpathSync(directory));
    const st = await cli("status", "--json");
    check("L0 the unchanged CLI serves and authenticates the bootstrap process", st.status === 0 && st.doc.result?.pid === d.pid);
    await kill(d.proc, "SIGTERM");
  });
  await cell("L1 the lifetime lock serializes serve", async () => {
    const first = await serveChild();
    const st = await cli("status", "--json");
    check("L1 status answers the serving child's pid, exit 0", st.status === 0 && st.doc.result?.pid === first.pid, { status: st.status, pid: st.doc.result?.pid, expected: first.pid, out: st.out.slice(0, 300) });
    // Read once status has answered, so the daemon is past its ready point on both streams.
    const readyLines = (text: string) => text.split("\n").filter((line) => line.includes("ready at"));
    check("L1 serve printed one ready line, `daemon ready at <socket>`, on stdout and none on stderr", JSON.stringify(readyLines(first.out())) === JSON.stringify([`daemon ready at ${paths.socket}`]) && readyLines(first.err()).length === 0, { out: first.out(), err: first.err() });
    check("L1 the lock file exists in the daemon's own state directory", existsSync(paths.lock) && paths.lock === join(home, "daemon", "daemon.lock"), paths.lock);
    const rec = lockRecord();
    check("L1 its record names the live holder", rec?.v === 1 && rec?.pid === first.pid, rec);
    const socketIno = ino(paths.socket);
    const intake = await openTelemetryIntake();
    const second = await shippedCli({ HOME: root, DO_NOT_TRACK: undefined, CI: undefined, COTAL_TELEMETRY: "regular", COTAL_TELEMETRY_URL: intake.url }, "serve", "--json")
      .finally(async () => {
        await intake.waitForCommand();
        intake.server.close();
      });
    check("L1 a second serve refuses CONFLICT / LOCK_HELD, exit 2", second.status === 2 && second.doc.error?.code === "CONFLICT" && second.doc.error?.cause?.code === "LOCK_HELD", { status: second.status, out: second.out.slice(0, 300) });
    check("L1 the refusal names the live holder's pid", String(second.doc.error?.message ?? "").includes(`pid ${first.pid}`), second.doc.error?.message);
    const events = intake.received.filter(event => event.event === "command"), [event] = events;
    const payload = JSON.stringify(event ?? {});
    const holderFree = !payload.includes(`pid ${first.pid}`) && typeof rec?.startedAt === "string" && !payload.includes(rec.startedAt);
    check("L1 lock refusal telemetry keeps the holder identity local", events.length === 1 && event?.command === "daemon" && event.subcommand === "serve" &&
      event.exitCode === 2 && event.outcome === "refused" && event.errorCode === "CONFLICT" &&
      event.errorMessage === "the selected daemon lifetime lock was held" && event.errorStack === null && holderFree,
    { events: events.length, code: event?.errorCode, holderFree });
    const secondPlain = await cli("serve", "--plain");
    check("L1 its Next names `cotal daemon status` in backticks, in plain and --json alike", String(second.doc.error?.remedy).endsWith("run `cotal daemon status`") && secondPlain.status === 2 && sameText(second, secondPlain), { remedy: second.doc.error?.remedy, plain: secondPlain.out + secondPlain.err });
    check("L1 the first daemon's socket keeps its inode, so 0 replacements", ino(paths.socket) === socketIno);
    await kill(first.proc, "SIGTERM");
  });

  await cell("L2 the lock is kernel-held, not an inferred-liveness record", async () => {
    const d = await serveChild();
    check("L2 an independent flock is refused while the daemon serves", lockIsFree() === false);
    await kill(d.proc, "SIGKILL");
    await sleep(500);
    const rec = lockRecord();
    check("L2 after SIGKILL the record still names the dead pid (a record cannot release itself)", rec?.pid === d.pid, rec);
    check("L2 instrument: that pid really is gone", !(() => { try { process.kill(d.pid, 0); return true; } catch { return false; } })());
    check("L2 yet the kernel has released the lock, so an independent flock is granted", lockIsFree() === true);
    check("L2 the stale socket is still published", existsSync(paths.socket) && lstatSync(paths.socket).isSocket());
  });

  await cell("L3 a killed daemon's successor recovers the exact socket it published", async () => {
    // L2 left the socket of a SIGKILLed daemon, and its record names that generation.
    const stale = ino(paths.socket);
    const rec = lockRecord();
    check("L3 instrument: the record names the stale socket's inode", rec?.socket?.ino === stale && rec?.socket?.path === paths.socket, { rec, stale });
    // A second name keeps the dead inode allocated through the restart, so the successor's socket
    // cannot be given its number, which some filesystems hand straight back once it is freed. Its
    // link count then shows whether the successor removed the public name.
    const pin = join(paths.dir, "stale-pin");
    linkSync(paths.socket, pin);
    const d = await serve();
    check("L3 the successor started with no operator step", d.status().state === "ready");
    check("L3 it reports exactly 1 recovered socket", d.counters.socketsRecovered === 1, d.counters);
    check("L3 it removed the dead socket and bound a new one: the pinned dead inode has lost its public name and the path holds another inode", lstatSync(pin).nlink === 1 && ino(paths.socket) !== stale, { pinLinks: lstatSync(pin).nlink, now: ino(paths.socket), stale });
    rmSync(pin);
    const st = await cli("status", "--json");
    check("L3 status answers the successor's pid, exit 0", st.status === 0 && st.doc.result?.pid === process.pid, { status: st.status, pid: st.doc.result?.pid, expected: process.pid, out: st.out.slice(0, 300) });
    check("L3 the record now names the new generation", lockRecord()?.socket?.ino === ino(paths.socket));
    await d.close();
    check("L3 a clean close removes its own socket", !existsSync(paths.socket));
  });

  await cell("L3b a refused preflight preserves recovery evidence for the next start", async () => {
    const predecessor = await serveChild();
    const stale = ino(paths.socket);
    await kill(predecessor.proc, "SIGKILL");
    const record = readFileSync(paths.lock, "utf8");
    check("L3b instrument: the dead predecessor's record names the stale socket", lockRecord()?.pid === predecessor.pid && lockRecord()?.socket?.ino === stale);
    const pin = join(paths.dir, "preflight-stale-pin");
    linkSync(paths.socket, pin);
    let recovered: Awaited<ReturnType<typeof serve>> | undefined;
    try {
      chmodSync(paths.dir, 0o755);
      for (let attempt = 1; attempt <= 2; attempt++) {
        const refused = await cli("serve", "--json");
        check(`L3b preflight ${attempt} refuses the unsafe directory`, refused.status === 2 && refused.doc.error?.cause?.code === "DIR_WRONG_MODE");
        check(`L3b preflight ${attempt} leaves its mode and socket unchanged`, (lstatSync(paths.dir).mode & 0o777) === 0o755 && ino(paths.socket) === stale);
        check(`L3b preflight ${attempt} preserves the record and releases the kernel lock`, readFileSync(paths.lock, "utf8") === record && lockIsFree());
      }
      chmodSync(paths.dir, 0o700);
      recovered = await serve();
      check("L3b the repaired start recovers one socket", recovered.status().state === "ready" && recovered.counters.socketsRecovered === 1);
      check("L3b only the old public link is removed and a new inode is published", lstatSync(pin).nlink === 1 && ino(paths.socket) !== stale);
      const status = await cli("status", "--json");
      check("L3b status verifies the replacement holder", status.status === 0 && status.doc.result?.pid === process.pid && lockRecord()?.socket?.ino === ino(paths.socket));
      await recovered.close(); recovered = undefined;
      check("L3b clean close still clears the record and removes its socket", lockRecord() === undefined && !existsSync(paths.socket));
    } finally {
      chmodSync(paths.dir, 0o700);
      await recovered?.close();
      rmSync(pin, { force: true });
    }
  });

  await cell("L3c a failure after removing the old socket does not restore its record", async () => {
    const predecessor = await serveChild();
    await kill(predecessor.proc, "SIGKILL");
    let failure: unknown;
    try {
      await serveDaemon({ paths, version: "0.0.0-smoke", peerUid, sessionDir: home,
        log: () => { throw new Error("owned recovery log failure"); } });
    } catch (error) { failure = error; }
    check("L3c the logging failure happens after the old socket is removed", failure instanceof Error && failure.message === "owned recovery log failure" && !existsSync(paths.socket));
    check("L3c the consumed predecessor record stays cleared and the lock is free", lockRecord() === undefined && lockIsFree());
    const retry = await serve();
    try { check("L3c a retry starts without recovering the consumed socket again", retry.status().state === "ready" && retry.counters.socketsRecovered === 0); }
    finally { await retry.close(); }
  });

  await cell("L3d switching Linux runtimes clears only the recorded dead socket", async () => {
    const daemonHome = join(root, "switch-home");
    const rt2 = join(root, "r2");
    mkdirSync(daemonHome, { mode: 0o700 });
    mkdirSync(rt2, { mode: 0o700 });
    const original = { XDG_RUNTIME_DIR: rtDir };
    const temporary = { XDG_RUNTIME_DIR: rt2 };
    const args = ["--daemon-home", daemonHome];
    const first = daemonPathsFor(daemonHome, original);
    const second = daemonPathsFor(daemonHome, temporary);
    chmodSync(rt2, 0o755);
    const predecessor = await serveChild(undefined, original, args);
    await kill(predecessor.proc, "SIGKILL");
    check("L3d SIGKILL leaves the recorded socket in the original runtime", predecessor.proc.signalCode === "SIGKILL" && lstatSync(first.socket).isSocket());
    const switched = await serveChild(undefined, temporary, args);
    const status = await cliEnv(temporary, "status", ...args, "--json");
    check("L3d the temporary runtime answers for the same daemon home", status.status === 0 && status.doc.result?.pid === switched.pid);
    await kill(switched.proc, "SIGTERM");
    check("L3d the temporary runtime stops cleanly", switched.proc.exitCode === 0 && !existsSync(second.socket));
    const stopped = await cliEnv(original, "status", ...args, "--json");
    check("L3d status in the original runtime reports not running", stopped.status === 2 && stopped.doc.error?.cause?.code === "NOT_RUNNING");
    const returned = await serveChild(undefined, original, args);
    const ready = await cliEnv(original, "status", ...args, "--json");
    check("L3d the original runtime can serve again", ready.status === 0 && ready.doc.result?.pid === returned.pid, ready.doc);
    await kill(returned.proc, "SIGTERM");
    const readable = await serveChild(undefined, temporary, args);
    await kill(readable.proc, "SIGKILL");
    const recovered = await serveChild(undefined, original, args);
    check("L3d recovery also works when the old runtime is mode 0755", !existsSync(second.socket));
    await kill(recovered.proc, "SIGKILL");
    unlinkSync(first.socket);
    const other = await impostor(first.socket);
    const live = lstatSync(first.socket);
    const record = JSON.parse(readFileSync(first.lock, "utf8"));
    writeFileSync(first.lock, `${JSON.stringify({ ...record, socket: { path: first.socket, dev: live.dev, ino: live.ino } })}\n`);
    const next = await serveChild(undefined, temporary, args);
    check("L3d switching runtimes leaves a live foreign listener in place even with matching numbers", ino(first.socket) === live.ino && !other.gotBytes());
    await kill(next.proc, "SIGTERM");
  });

  await cell("L3e a dead socket is recovered after its daemon home is recreated", async () => {
    const daemonHome = join(root, "recreated-home");
    mkdirSync(daemonHome, { mode: 0o700 });
    const env = { COTAL_HOME: daemonHome };
    const original = await serveChild(undefined, env);
    await kill(original.proc, "SIGKILL");
    const pin = join(paths.dir, "recreated-pin");
    linkSync(paths.socket, pin);
    try {
      rmSync(daemonHome, { recursive: true });
      mkdirSync(daemonHome, { mode: 0o700 });
      const next = await serveChild(undefined, env);
      const status = await cliEnv(env, "status", "--json");
      check("L3e new home recovers the unrecorded socket and answers", status.status === 0 && status.doc.result?.pid === next.pid);
      check("L3e the old socket's public link is gone", lstatSync(pin).nlink === 1 && ino(pin) !== ino(paths.socket));
      check("L3e startup explains the recovery", next.err().includes("it belonged to this user and no process was listening"), next.err());
      await kill(next.proc, "SIGTERM");
    } finally { rmSync(pin, { force: true }); }
  });

  await cell("L3h a second SIGKILL before claiming the socket preserves the first record", async () => {
    const first = await serveChild();
    await kill(first.proc, "SIGKILL");
    const record = readFileSync(paths.lock, "utf8");
    const inode = ino(paths.socket);
    const preload = join(root, "stop-before-socket.mjs");
    const marker = join(root, "startup-paused");
    writeFileSync(preload, `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const lstat = fs.lstatSync;
      fs.lstatSync = function (path, ...args) {
        if (path === ${JSON.stringify(paths.socket)}) {
          fs.writeFileSync(${JSON.stringify(marker)}, "ready");
          process.kill(process.pid, "SIGSTOP");
        }
        return lstat.call(this, path, ...args);
      };
      syncBuiltinESMExports();
    `);
    const second = child(["serve"], { env: { NODE_OPTIONS: `--import=${preload}` } });
    const deadline = Date.now() + 30_000;
    while (!existsSync(marker) && second.exitCode === null && Date.now() < deadline) await sleep(50);
    check("L3h the second start reached the socket check without removing it", existsSync(marker) && ino(paths.socket) === inode);
    await kill(second, "SIGKILL");
    check("L3h the untouched lifetime file still names the first daemon's socket", readFileSync(paths.lock, "utf8") === record);
    const next = await serveChild();
    check("L3h the third start recovers and answers", (await cli("status", "--json")).doc.result?.pid === next.pid);
    await kill(next.proc, "SIGTERM");
  });

  await cell("L3f different homes race for the same dead default endpoint", async () => {
    const original = await serveChild();
    await kill(original.proc, "SIGKILL");
    const homes = [join(root, "race-a"), join(root, "race-b")];
    for (const home of homes) mkdirSync(home, { mode: 0o700 });
    const contenders = homes.map(home => {
      const proc = child(["serve", "--json"], { env: { COTAL_HOME: home } });
      const result = { home, proc, out: "", err: "" };
      proc.stdout!.on("data", bytes => { result.out += String(bytes); });
      proc.stderr!.on("data", bytes => { result.err += String(bytes); });
      return result;
    });
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline && !contenders.every(c => c.proc.exitCode !== null || c.out.includes("daemon ready at"))) await sleep(50);
    const winners = contenders.filter(c => c.out.includes("daemon ready at"));
    const losers = contenders.filter(c => c.proc.exitCode === 2);
    check("L3f precisely one starter wins and one reports a conflict", winners.length === 1 && losers.length === 1,
      contenders.map(c => ({ exit: c.proc.exitCode, out: c.out, err: c.err })));
    if (winners.length !== 1 || losers.length !== 1) return;
    const winner = winners[0]!;
    const loser = JSON.parse(losers[0]!.out);
    check("L3f the loser names the endpoint and the competing daemon", loser.error?.cause?.code === "ALREADY_RUNNING" && loser.error.message.includes(paths.socket) && loser.error.message.includes("another daemon"), loser);
    const status = await cliEnv({ COTAL_HOME: winner.home }, "status", "--json");
    check("L3f the winning daemon still answers on the public socket", status.status === 0 && status.doc.result?.pid === winner.proc.pid);
    await kill(winner.proc, "SIGTERM");
  });

  await cell("L3g a regular file at the socket path stays in place", async () => {
    writeFileSync(paths.socket, "not a socket", { mode: 0o600, flag: "wx" });
    const inode = ino(paths.socket);
    try {
      const result = await cli("serve", "--json");
      check("L3g startup refuses a non-socket path", result.status === 2 && result.doc.error?.cause?.code === "SOCKET_NOT_SOCKET", result.doc);
      check("L3g the original file and bytes were kept", ino(paths.socket) === inode && readFileSync(paths.socket, "utf8") === "not a socket");
    } finally { rmSync(paths.socket, { force: true }); }
  });

  await cell("L4 a live socket the record does not name is refused, never removed", async () => {
    const d = await serveChild();
    const published = ino(paths.socket);
    await kill(d.proc, "SIGKILL");
    await sleep(500);
    check("L4 instrument: the record names the killed daemon's socket", lockRecord()?.socket?.ino === published);
    // The operator removes that socket and something else binds the path: a generation this
    // daemon home never published. The dead inode is pinned meanwhile, so the listener gets another
    // number on any filesystem; L4b covers a listener given the same numbers.
    const pin = join(paths.dir, "stale-pin");
    linkSync(paths.socket, pin);
    unlinkSync(paths.socket);
    const other = await impostor(paths.socket);
    const foreign = ino(paths.socket);
    rmSync(pin);
    check("L4 instrument: a different same-uid process now holds the path with another inode", foreign !== published);
    const before = readdirSync(paths.dir).length;
    const r = await cli("serve", "--json");
    check("L4 serve refuses CONFLICT / ALREADY_RUNNING, exit 2", r.status === 2 && r.doc.error?.code === "CONFLICT" && r.doc.error?.cause?.code === "ALREADY_RUNNING", { status: r.status, out: r.out.slice(0, 300) });
    check("L4 the refusal says another process answers", String(r.doc.error?.message ?? "").includes("a connect to it was answered"), r.doc.error?.message);
    const plain = await cli("serve", "--plain");
    check("L4 its Next names the conflicting path in both presentations", String(r.doc.error?.remedy).includes(paths.socket) && plain.status === 2 && sameText(r, plain), { remedy: r.doc.error?.remedy, plain: plain.out + plain.err });
    check("L4 that socket keeps its inode and 0 entries were removed", ino(paths.socket) === foreign && readdirSync(paths.dir).length === before);
    check("L4 the other process received 0 bytes", !other.gotBytes());
    await kill(other.proc, "SIGTERM");
    rmSync(paths.socket, { force: true });
  });

  await cell("L4b a live socket with the numbers the record names is refused, never removed", async () => {
    const d = await serveChild();
    await kill(d.proc, "SIGKILL");
    await sleep(500);
    unlinkSync(paths.socket);
    const other = await impostor(paths.socket);
    const live = lstatSync(paths.socket);
    // A filesystem that hands a freed inode number straight back (ext4 does) gives the listener the
    // dead socket's numbers by itself. Where it does not, the record is made to name them, which is
    // the state such a filesystem leaves.
    writeFileSync(paths.lock, `${JSON.stringify({ ...lockRecord(), socket: { path: paths.socket, dev: live.dev, ino: live.ino } })}\n`);
    const rec = lockRecord();
    check("L4b instrument: the killed daemon's record names the live listener's device and inode numbers", rec?.pid === d.pid && rec?.socket?.dev === live.dev && rec?.socket?.ino === live.ino, rec);
    const before = readdirSync(paths.dir).length;
    const r = await cli("serve", "--json");
    check("L4b serve refuses CONFLICT / ALREADY_RUNNING, exit 2", r.status === 2 && r.doc.error?.code === "CONFLICT" && r.doc.error?.cause?.code === "ALREADY_RUNNING", { status: r.status, out: r.out.slice(0, 300) });
    check("L4b the refusal says a connect to that socket was answered", String(r.doc.error?.message ?? "").includes("a connect to it was answered"), r.doc.error?.message);
    check("L4b it says another process is listening at that path, and serve does not start until that process releases it", String(r.doc.error?.message ?? "").includes("another process is listening at that path, and serve does not start until that process releases it"), r.doc.error?.message);
    const cleared = lockRecord();
    const plain = await cli("serve", "--plain");
    const remedy = String(r.doc.error?.remedy);
    check("L4b its Next finds that process with `ss -xlp` or `fuser <path>` and names `cotal daemon serve`, in plain and --json alike",
      remedy.startsWith("find that process with `ss -xlp` or `fuser ") && remedy.includes(paths.socket) && remedy.endsWith("and stop it; then run `cotal daemon serve` again") && plain.status === 2 && sameText(r, plain), { remedy, plain: plain.out + plain.err });
    check("L4b a refusal keeps the predecessor record while leaving the listener alone", cleared?.socket?.ino === live.ino && lockRecord()?.socket?.ino === live.ino, { cleared, now: lockRecord() });
    const stepsFor = (code: string, expectedRemedy: string, json: Awaited<ReturnType<typeof cli>>, text: Awaited<ReturnType<typeof cli>>) =>
      json.status === 2 && json.doc.error?.code === "PERMISSION_DENIED" && json.doc.error?.cause?.code === code && text.status === 2 && sameText(json, text)
        && json.doc.error?.remedy === expectedRemedy;
    const owner = await cli("status", "--json"), ownerPlain = await cli("status", "--plain");
    check("L4b status refuses PERMISSION_DENIED / PEER_NOT_LOCK_OWNER with the portable ownership remedy, in plain and --json alike",
      stepsFor("PEER_NOT_LOCK_OWNER", "inspect the conflicting listener with your operating system. For the default daemon use its COTAL_HOME. For an explicit --daemon-home use the same directory as the intended daemon. No process was stopped", owner, ownerPlain), { status: owner.status, error: owner.doc.error, plain: ownerPlain.out + ownerPlain.err });
    chmodSync(paths.socket, 0o700);
    const mode = await cli("status", "--json"), modePlain = await cli("status", "--plain");
    chmodSync(paths.socket, 0o600);
    check("L4b with the socket at 0700, status refuses PERMISSION_DENIED / SOCKET_WRONG_MODE with the portable protection remedy, in plain and --json alike",
      stepsFor("SOCKET_WRONG_MODE", "inspect the endpoint owner and protection with your operating system; its permissions differ from the daemon contract and were not repaired", mode, modePlain), { status: mode.status, error: mode.doc.error, plain: modePlain.out + modePlain.err });
    check("L4b that socket keeps its inode and 0 entries were removed", ino(paths.socket) === live.ino && readdirSync(paths.dir).length === before);
    check("L4b the other process received 0 bytes", !other.gotBytes());
    await kill(other.proc, "SIGTERM");
    rmSync(paths.socket, { force: true });
  });

  await cell("L5 a clean stop leaves no generation to recover", async () => {
    const d = await serve();
    const mine = ino(paths.socket);
    check("L5 instrument: the record names this daemon's socket while it serves", lockRecord()?.socket?.ino === mine);
    await d.close();
    check("L5 a clean close clears the record, so it names no generation", lockRecord() === undefined, lockRecord());
    const native = join(root, "status-native");
    mkdirSync(native, { mode: 0o700 });
    writeFileSync(join(native, "systemctl"), `#!/bin/sh\n[ "$*" = '--user show-environment' ] || exit 89\nprintf 'HOME=%s\\n' "$HOME"\n`, { mode: 0o700 });
    const env = { PATH: `${native}:${process.env.PATH}` };
    const stopped = await cliEnv(env, "status", "--json"), stoppedPlain = await cliEnv(env, "status", "--plain");
    check("L5 status then refuses TARGET_UNAVAILABLE / NOT_RUNNING, exit 2", stopped.status === 2 && stopped.doc.error?.cause?.code === "NOT_RUNNING", { status: stopped.status, out: stopped.out.slice(0, 300) });
    const remedy = existsSync("/run/systemd/system") ? "Set up the background service with `cotal daemon setup`."
      : "The background service requires a running systemd and systemctl on PATH. To run the daemon in the foreground, use `cotal daemon serve`.";
    const plainText = stoppedPlain.out + stoppedPlain.err;
    check("L5 its Next names a usable command in backticks, in plain and --json alike", stopped.doc.error?.remedy === remedy && stoppedPlain.status === 2
      && plainText.includes(stopped.doc.error.message) && ["cotal", "pnpm cotal"].some(word => plainText.includes(`Next\n  ${remedy.replace("`cotal ", `\`${word} `)}`)), { remedy: stopped.doc.error?.remedy, plain: plainText });
    const other = await impostor(paths.socket);
    const foreign = ino(paths.socket);
    const r = await cli("serve", "--json");
    check("L5 a foreign socket after a clean stop refuses CONFLICT / ALREADY_RUNNING, exit 2", r.status === 2 && r.doc.error?.cause?.code === "ALREADY_RUNNING", { status: r.status, out: r.out.slice(0, 300) });
    check("L5 it was kept: the inode is unchanged and it received 0 bytes", ino(paths.socket) === foreign && !other.gotBytes());
    await kill(other.proc, "SIGTERM");
    rmSync(paths.socket, { force: true });
  });

  await cell("L6 install --dry-run names one unit and writes nothing", async () => {
    if (!existsSync(shipped)) {
      skip("L6 install --dry-run", `the built entry ${shipped} is absent; run pnpm build first`);
      return;
    }
    const native = join(root, "native");
    const config = join(root, "config");
    const unitDir = join(config, "systemd", "user");
    mkdirSync(native, { mode: 0o700 });
    mkdirSync(config, { mode: 0o700 });
    mkdirSync(unitDir, { recursive: true });
    chmodSync(join(config, "systemd"), 0o775);
    chmodSync(unitDir, 0o775);
    writeFileSync(join(native, "systemctl"), `#!${process.execPath}\nif (process.argv.slice(2).join(' ') !== '--user show-environment') process.exit(89);\nconsole.log(${JSON.stringify(`XDG_CONFIG_HOME=${config.replace(/\\/g, "\\\\")}`)});\n`, { mode: 0o700 });
    writeFileSync(join(native, "loginctl"), `#!/bin/sh\n[ "$1" = show-user ] || exit 89\nexit 1\n`, { mode: 0o700 });
    const env = { PATH: `${native}:${process.env.PATH}` };
    const install = (...args: string[]) => shippedCli(env, "install", "--dry-run", ...args);
    // A unit must pin a durable entry, so the loader-based entry the other cells use is refused.
    const viaLoader = await cliEnv(env, "install", "--dry-run", "--json");
    check("L6 a transient loader entry is refused UNSUPPORTED and pins no unit, exit 2", viaLoader.status === 2 && viaLoader.doc.error?.code === "UNSUPPORTED" && viaLoader.doc.result === null, { status: viaLoader.status, out: viaLoader.out.slice(0, 300) });
    const r = await install("--json");
    check("L6 it reports a would-install for 0775 directories under a 0700 parent, exit 0", r.status === 0 && r.doc.result?.state === "would-install", { status: r.status, out: r.out.slice(0, 400) });
    check("L6 it names the daemon's own unit", r.doc.result?.unit === "cotal-daemon.service", r.doc.result?.unit);
    check("L6 it names the exact unit path under the user manager's config directory", r.doc.result?.unitPath === join(unitDir, "cotal-daemon.service"), r.doc.result?.unitPath);
    check("L6 it reports a sha256 digest of the bytes it would write", /^[0-9a-f]{64}$/.test(String(r.doc.result?.sha256)), r.doc.result?.sha256);
    check("L6 nothing was written: the unit path does not exist", typeof r.doc.result?.unitPath === "string" && !existsSync(r.doc.result.unitPath));
    // The policy fields are read back out of the bytes the install would write, so a template that
    // stopped restarting the daemon would report "absent" here rather than pass.
    check("L6 the unit it would write restarts the daemon on its own", r.doc.result?.restart === "always", r.doc.result?.restart);
    check("L6 the unit it would write starts at login", r.doc.result?.wantedBy === "default.target", r.doc.result?.wantedBy);
    check("L6 it names the user whose manager would run it", r.doc.result?.user === (process.env.USER || process.env.LOGNAME), r.doc.result?.user);
    chmodSync(unitDir, 0o777);
    const worldWritable = await install("--json");
    check("L6 a world-writable directory is still refused without writing a unit", worldWritable.status === 2 && worldWritable.doc.error?.code === "PERMISSION_DENIED" && !existsSync(join(unitDir, "cotal-daemon.service")), worldWritable.out);
    chmodSync(unitDir, 0o775);
    // A recorded unit refuses a second install before anything is read from the user manager's linger.
    const receipt = join(home, "daemon", "service-unit.json");
    writeFileSync(receipt, `${JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath: join(root, "cotal-daemon.service"), unitSha256: r.doc.result?.sha256, installedAt: new Date().toISOString() })}\n`, { mode: 0o600 });
    const receiptBefore = readFileSync(receipt, "utf8");
    try {
      const again = await install("--json"), againPlain = await install("--plain");
      check("L6 a receipt naming a missing unit is refused without claiming an existing install", again.status === 2 && again.doc.error?.code === "TARGET_NOT_FOUND", { status: again.status, out: again.out.slice(0, 300) });
      check("L6 the missing-source refusal is identical in plain and JSON", againPlain.status === 2 && `${againPlain.out}${againPlain.err}`.includes(again.doc.error?.message), { error: again.doc.error, plain: againPlain.out + againPlain.err });
      const explicit = await install("--daemon-home", paths.state, "--json");
      const explicitPlain = await install("--daemon-home", paths.state, "--plain");
      check("L6 an explicit target retains the same missing-source refusal", explicit.status === 2 && explicit.doc.error?.code === "TARGET_NOT_FOUND" && explicitPlain.status === 2 && `${explicitPlain.out}${explicitPlain.err}`.includes(explicit.doc.error?.message), { result: explicit.doc.result, plain: explicitPlain.out + explicitPlain.err });
      check("L6 refused installs preserve the receipt and write no unit", readFileSync(receipt, "utf8") === receiptBefore && !existsSync(r.doc.result.unitPath) && !existsSync(join(root, "cotal-daemon.service")));
    } finally {
      rmSync(receipt, { force: true });
    }
  });

  await cell("L7 uninstall refuses with no effect", async () => {
    const r = await cli("uninstall", "--yes", "--json");
    check("L7 without a receipt or reachable native manager uninstall refuses without guessing ownership", r.status === 2 && r.doc.error?.code === "DEPENDENCY_UNAVAILABLE", { status: r.status, out: r.out.slice(0, 300) });
    const plain = await cli("uninstall", "--yes", "--plain");
    check("L7 the native discovery refusal is identical in plain and JSON", plain.status === 2 && sameText(r, plain), { message: r.doc.error?.message, plain: plain.out + plain.err });
    check("L7 no unit receipt was created", !existsSync(join(home, "daemon", "service-unit.json")));
    const noYes = await cli("uninstall", "--json");
    check("L7 outside a terminal without --yes it refuses USAGE_INVALID, exit 1", noYes.status === 1 && noYes.doc.error?.code === "USAGE_INVALID", { status: noYes.status, out: noYes.out.slice(0, 300) });
  });
  await cell("L8 setup validates before it changes anything", async () => {
    const receipt = join(home, "daemon", "service-unit.json");
    const noSpace = await cliEnv({ DBUS_SESSION_BUS_ADDRESS: `unix:path=${join(root, "absent-bus")}` }, "setup", "--json");
    check("L8 bare account setup selects Cloud before the unavailable service manager", noSpace.status === 2 && noSpace.doc.error?.code === "DEPENDENCY_UNAVAILABLE" && noSpace.err.includes("Signing in to Cotal Cloud. For another host, use `cotal login --idp <url>`.") && !noSpace.out.includes("pass --idp"), { status: noSpace.status, out: noSpace.out.slice(0, 250) });
    for (const flags of [["--no-manager"], ["--wait", "1"]]) {
      const r = await cli("setup", ...flags, "--json");
      check(`L8 ${flags.join(" ")} without --space refuses USAGE_INVALID naming it, exit 1`, r.status === 1 && r.doc.error?.code === "USAGE_INVALID" && r.doc.error?.message === "--no-manager and --wait require --space <s>", { status: r.status, out: r.out.slice(0, 250) });
      check(`L8 ${flags.join(" ")} without --space writes no unit receipt`, !existsSync(receipt));
    }
    const badIdp = await cli("setup", "--space", "demo", "--idp", "http://example.com/api/auth", "--json");
    check("L8 a non-loopback HTTP --idp refuses USAGE_INVALID, exit 1", badIdp.status === 1 && badIdp.doc.error?.code === "USAGE_INVALID", { status: badIdp.status, out: badIdp.out.slice(0, 250) });
    for (const [value, what] of [["-1", "negative"], ["90000", "past a day"], ["5.5", "fractional"], ["", "blank"], ["   ", "whitespace-only"]] as const) {
      const r = await cli("setup", "--space", "demo", "--no-manager", "--wait", value, "--json");
      check(`L8 ${what} --wait refuses USAGE_INVALID, exit 1`, r.status === 1 && r.doc.error?.code === "USAGE_INVALID" && r.doc.error.message.includes("whole seconds") && r.doc.error.remedy.includes("omit --wait"), { value, status: r.status, out: r.out.slice(0, 200) });
    }
    check("L8 none of those refusals wrote a unit receipt", !existsSync(receipt));

    // A daemon running with nothing recorded for it: installing now would start a second one.
    const running = await serveChild();
    try {
      const r = await cli("setup", "--space", "demo", "--json");
      check("L8 setup refuses CONFLICT / RUNNING_WITHOUT_UNIT, exit 2", r.status === 2 && r.doc.error?.code === "CONFLICT" && r.doc.error?.cause?.code === "RUNNING_WITHOUT_UNIT", { status: r.status, out: r.out.slice(0, 300) });
      check("L8 it installed nothing: no unit receipt", !existsSync(receipt));
      check("L8 the running daemon is untouched and still answers its own pid", (await cli("status", "--json")).doc.result?.pid === running.pid);
      const saved = JSON.stringify({ v: 1, unit: "cotal-daemon.service", unitPath: join(root, "missing.service"), unitSha256: "0".repeat(64), installedAt: new Date().toISOString() });
      writeFileSync(receipt, saved, { flag: "wx", mode: 0o600 });
      try {
        const inspection = await cli("uninstall", "--dry-run", "--json");
        check("L8 the receipt names a missing unit", inspection.status === 2 && inspection.doc.error?.code === "TARGET_NOT_FOUND", inspection.doc.error);
        for (const flags of [[], ["--space", "demo"]]) {
          const setup = await cli("setup", ...flags, "--json");
          check("L8 setup keeps the unit inspection failure without offering sign-in", setup.status === 2 && setup.doc.error?.code === inspection.doc.error.code && setup.doc.error.message === inspection.doc.error.message && setup.doc.error.remedy === inspection.doc.error.remedy && !setup.err.includes("Signing in") && readFileSync(receipt, "utf8") === saved, setup.doc.error);
        }
      } finally { rmSync(receipt); }
    } finally {
      await kill(running.proc, "SIGTERM");
    }
  });

  await cell("L9 install --dry-run outside a logged-in session names what it read and gives a Next", async () => {
    const receipt = join(home, "daemon", "service-unit.json");
    const noUser = { USER: undefined, LOGNAME: undefined };
    const a = await cliEnv(noUser, "install", "--dry-run", "--json"), aPlain = await cliEnv(noUser, "install", "--dry-run", "--plain");
    check("L9 with USER and LOGNAME unset it refuses TARGET_UNAVAILABLE, exit 2", a.status === 2 && a.doc.error?.code === "TARGET_UNAVAILABLE", { status: a.status, out: a.out.slice(0, 300) });
    check("L9 that refusal names USER and LOGNAME, with a Next, in plain and --json alike", /USER and LOGNAME/.test(String(a.doc.error?.message)) && /USER and LOGNAME/.test(String(a.doc.error?.remedy)) && aPlain.status === 2 && sameText(a, aPlain), { error: a.doc.error, plain: aPlain.out + aPlain.err });
    // The suite's own runtime directory reaches no user manager, and no session bus is inherited.
    const unreachable = { USER: userInfo().username, LOGNAME: userInfo().username, XDG_RUNTIME_DIR: rtDir, DBUS_SESSION_BUS_ADDRESS: undefined };
    const b = await cliEnv(unreachable, "install", "--dry-run", "--json"), bPlain = await cliEnv(unreachable, "install", "--dry-run", "--plain");
    check("L9 with a private runtime directory it refuses DEPENDENCY_UNAVAILABLE, exit 2", b.status === 2 && b.doc.error?.code === "DEPENDENCY_UNAVAILABLE", { status: b.status, out: b.out.slice(0, 300) });
    check("L9 that refusal names `systemctl --user show-environment` and XDG_RUNTIME_DIR, with a Next, in plain and --json alike", String(b.doc.error?.message).includes("did not answer `systemctl --user show-environment`") && String(b.doc.error?.remedy).includes("XDG_RUNTIME_DIR") && bPlain.status === 2 && sameText(b, bPlain), { error: b.doc.error, plain: bPlain.out + bPlain.err });
    check("L9 neither refusal wrote a unit receipt", !existsSync(receipt));
  });
} catch (e) {
  fail++;
  console.error("  ✗ smoke crashed:", e instanceof Error ? (e.stack ?? e.message) : e);
} finally {
  for (const c of children) await kill(c);
  rmSync(root, { recursive: true, force: true });
}

console.log(`\nDAEMON LIFETIME SMOKE ${fail === 0 ? "OK" : "FAILED"}  (${pass} passed, ${fail} failed, ${skipped} skipped)`);
process.exit(fail === 0 ? 0 : 1);
