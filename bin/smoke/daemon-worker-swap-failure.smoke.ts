/**
 * A FAILED WORKER SWAP DOES NOT LEAVE THE DAEMON TRUSTING AN OLD WORKER IT HAS NOT PROVED.
 *
 * This suite serves the real daemon owner (`createWorkerOwner`, the real worker protocol, the real
 * `replace()`) against a scripted worker and a stand-in `systemd-run` and `systemctl`, so it needs no
 * service manager. The first worker is serving. The suite then asks the owner to replace it with a
 * second worker that refuses to activate, and grades what the owner reports and does afterwards.
 *
 *   refused-stop   the replacement's unit will not stop. The owner should still report that the replacement
 *                  refused to activate, and send no state-changing request to the old worker before that
 *                  worker has answered a resume, a snapshot or a preflight.
 *   late-resume    the old worker answers the owner's first resume one hundred seconds late, after the
 *                  owner's call has timed out at ninety, and answers every later call at once. The owner
 *                  should report the activation failure, send the old worker nothing state-changing until
 *                  it has answered one of those calls, resume it under a token it did not hold before, and
 *                  route to it again once it has answered.
 *
 *   late-quiesce   the old worker answers the owner's first quiesce one hundred seconds late.
 *   quiesce-exit   the old worker never answers its quiesce, closes its socket after the owner's call has
 *                  timed out, and reconnects as the restarted worker.
 *   silent-resume  the old worker never answers the resume. The suite grades status, login-start, the old
 *                  and new tokens, a second swap, the owner's own close and the updater's sentence.
 *   resume-error   the old worker answers the resume with an error, after a writer call made with its new token.
 *   full-map       the owner's call map to the old worker is full, so its quiesce is refused locally.
 *   coalesced-ok / coalesced-error   the resume's answer and the worker's next call, made with its new token,
 *                  leave in one write, so the owner reads both from one chunk. After the OK the call must be
 *                  accepted, so the writer is granted before the following frame is handled; after the ERROR it
 *                  must be refused. One write usually arrives as one read but a socket does not promise it.
 *
 * Four cells call the call map directly. The scripted worker cannot show how many updaters a real worker
 * builds, so the cells grade that the owner sent one resume, not that one controller exists. Cells that
 * grade a decision the owner records in its own log fail until the owner writes that row.
 *
 * The suite does not say how the owner proves the old worker, or whether it asks again: it grades only
 * what any proof must satisfy. The state-changing request is `service-connect`. The suite reads no
 * sentence: the activation failure is the one phrase the scripted replacement itself sends. Output is
 * closed labels and booleans. An arm that does not reach the swap is NOT REACHED: it counts as neither
 * passed nor failed and the suite exits 1 with that line and a closed reason.
 *
 * What this does not prove: nothing here runs systemd, a real worker or a real Manager, so the stand-ins
 * show what the owner does with the answers it is given, not what a real worker answers; the owner's
 * wait on a call is its real ninety seconds, and each arm copies a runtime, so the suite takes several
 * minutes.
 *
 * Run: pnpm smoke:daemon-worker-swap-failure
 */
import { execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createSuite, killAndAwaitExit, skipSuite, smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import type { Socket } from "node:net";
import { openVerified, queryDaemon, readLine } from "../daemon/client.js";
import { DAEMON_PROTOCOL_VERSION, daemonPaths } from "../daemon/endpoint.js";
import { encode } from "../daemon/protocol.js";
import { workerCalls } from "../daemon/worker-channel.js";
import { workerSocketPath } from "../daemon/worker-protocol.js";

if (process.platform !== "linux" || !/^0::(\/[^\r\n]*)\n?$/.test(readFileSync("/proc/self/cgroup", "utf8")))
  skipSuite("a failed worker swap: Linux with only the unified cgroup hierarchy required");

const { check, finish } = createSuite();
const here = (name: string): string => fileURLToPath(new URL(name, import.meta.url));
const root = mkdtempSync(join(tmpdir(), "swap-"));
const versions = { from: "0.151.2", next: "0.151.3" };
const RESUME_LATE_MS = 100_000;
const PROBE_AT_MS = 95_000;
const EXIT_AFTER_MS = 95_000;
const BUILD_LIMIT_MS = 1_800_000;

type Role = "from" | "next";
type Seen = { role: Role; ev: string; [field: string]: unknown };
type Scenario = "refused-stop" | "late-resume" | "late-quiesce" | "quiesce-exit" | "resume-error" | "silent-resume" | "full-map" | "coalesced-ok" | "coalesced-error" | "retain-stop";
interface Rig {
  readonly events: () => Seen[];
  readonly ask: () => Promise<string>;
  readonly login: () => Promise<string>;
  readonly status: () => Promise<{ readonly generation?: { readonly waiting: string } } | undefined>;
  readonly watch: (connections: number, perConnection: number) => Promise<void>;
  readonly pid: (role: Role) => number | undefined;
  readonly go: () => void;
  readonly probe: () => void;
  readonly hold: () => void;
  readonly fill: () => void;
  readonly ownerLog: () => string;
  readonly stopOwner: (ms: number) => Promise<boolean>;
  readonly where: { readonly home: string; readonly runtime: string };
  readonly close: () => Promise<void>;
}
type Started = Rig | "owner-exited" | "owner-not-ready";
type Reach = { reached: false; reason: string };

/** The start time of a process: null when it is gone, undefined when it cannot be read. */
function startToken(pid: number): string | null | undefined {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\) /s, "").split(" ")[19]; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : undefined; }
}

async function until(read: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (read()) return true; await delay(100); }
  return read();
}

async function start(scenario: Scenario, entry: string): Promise<Started> {
  const dir = mkdtempSync(join(root, `${scenario}-`));
  const home = join(dir, "home"), runtime = join(dir, "rt"), tools = join(dir, "bin");
  for (const path of [join(home, "daemon"), runtime, tools]) mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(runtime, 0o700);
  const paths = daemonPaths({ XDG_RUNTIME_DIR: runtime }, home);
  const config = { scenario, versions, home, runtime, entry, dist: here("../dist/daemon"), worker: here("fixtures/worker-swap-worker.mjs"),
    workerSocket: workerSocketPath(paths.socket), units: join(dir, "units.json"), log: join(dir, "worker.log"), go: join(dir, "go"),
    ownerLog: join(dir, "owner.log"), leftovers: join(dir, "leftovers.log"), ownerUnit: "cotal-swap-owner-smoke.service", lateMs: RESUME_LATE_MS,
    exitAfterMs: EXIT_AFTER_MS, probe: join(dir, "probe"), holdsnap: join(dir, "holdsnap"), fill: join(dir, "fill") };
  const configFile = join(dir, "config.json");
  writeFileSync(configFile, JSON.stringify(config));
  for (const tool of ["systemd-run", "systemctl"])
    writeFileSync(join(tools, tool), `#!/bin/sh\nexec '${process.execPath}' '${here("fixtures/worker-swap-tool.mjs")}' '${configFile}' ${tool} "$@"\n`, { mode: 0o700 });
  const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
    PATH: `${tools}:${process.execPath.replace(/\/[^/]*$/, "")}:/usr/bin:/bin`, HOME: home, COTAL_HOME: home, XDG_RUNTIME_DIR: runtime,
    COTAL_SKIP_CONNECTOR_SEED: "1", COTAL_NO_UPDATE_CHECK: "1", SWAP_CONFIG: configFile, ...smokeTelemetryOff };
  const owner = spawn(process.execPath, [here("fixtures/worker-swap-owner.mjs")], { env, stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  owner.stdout.on("data", (chunk: Buffer) => { out += String(chunk); });
  owner.stderr.on("data", (chunk: Buffer) => { out += String(chunk); });
  const events = (): Seen[] => (existsSync(config.log) ? readFileSync(config.log, "utf8").split("\n").flatMap((line): Seen[] => {
    try { return line ? [JSON.parse(line) as Seen] : []; } catch { return []; }
  }) : []);
  const units = (): Record<string, { pid: number; role: Role; start?: string }> => (existsSync(config.units) ? JSON.parse(readFileSync(config.units, "utf8")) : {});
  // A worker was spawned detached, so no handle survives: its pid is signalled only while it still carries
  // the start time recorded at spawn, and anything else is reported and left alone.
  const close = async (): Promise<void> => {
    const left: string[] = existsSync(config.leftovers) ? readFileSync(config.leftovers, "utf8").split("\n").filter(Boolean) : [];
    for (const unit of Object.values(units())) {
      const now = startToken(unit.pid);
      if (now === null) continue;
      if (now === undefined || unit.start === undefined || now !== unit.start) left.push(`LEFTOVER worker-swap unit=${unit.role} reason=${now === undefined || unit.start === undefined ? "token-unreadable" : "token-changed"}`);
      else { try { process.kill(unit.pid, "SIGKILL"); } catch { /* already gone */ } }
    }
    for (const line of new Set(left)) console.log(line);
    if (left.length) process.exitCode = 1;
    await killAndAwaitExit(owner);
    rmSync(dir, { recursive: true, force: true });
  };
  const ready = await until(() => out.includes("swap owner ready") || owner.exitCode !== null, 240_000);
  if (!ready || !out.includes("swap owner ready")) { const why = owner.exitCode !== null ? "owner-exited" : "owner-not-ready"; await close(); return why; }
  const send = async (request: Record<string, unknown>): Promise<string> => {
    try {
      const sock = await openVerified({ paths });
      try {
        sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id: randomUUID().replaceAll("-", ""), ...request } as unknown as Parameters<typeof encode>[0]));
        const reply = JSON.parse(await readLine(sock, 20_000)) as { ok: boolean; error?: { code?: string } };
        return reply.ok ? "ok" : reply.error?.code ?? "refused";
      } finally { sock.destroy(); }
    } catch { return "unreachable"; }
  };
  const holding: Socket[] = [];
  const close2 = async (): Promise<void> => { for (const sock of holding) sock.destroy(); await close(); };
  return {
    events,
    pid: role => Object.values(units()).find(unit => unit.role === role)?.pid,
    go: () => writeFileSync(config.go, "1"),
    probe: () => writeFileSync(config.probe, "1"),
    hold: () => writeFileSync(config.holdsnap, "1"),
    fill: () => writeFileSync(config.fill, "1"),
    ownerLog: () => (existsSync(config.ownerLog) ? readFileSync(config.ownerLog, "utf8") : ""),
    stopOwner: ms => new Promise<boolean>(resolve => {
      if (owner.exitCode !== null || owner.signalCode !== null) { resolve(true); return; }
      const timer = setTimeout(() => resolve(false), ms);
      owner.once("exit", () => { clearTimeout(timer); resolve(true); });
      owner.kill("SIGTERM");
    }),
    where: { home, runtime },
    close: close2,
    ask: () => send({ op: "service-connect", space: "swap" }),
    login: () => send({ op: "login-start", idp: "https://127.0.0.1:1" }),
    async status() {
      try {
        const reply = await queryDaemon({ paths, timeoutMs: 5000 });
        return reply.ok ? reply.result : undefined;
      } catch { return undefined; }
    },
    async watch(connections, perConnection) {
      for (let c = 0; c < connections; c++) {
        const sock = await openVerified({ paths });
        holding.push(sock);
        sock.on("error", () => {});
        for (let n = 0; n < perConnection; n++) sock.write(encode({ v: DAEMON_PROTOCOL_VERSION, id: randomUUID().replaceAll("-", ""), op: "status-watch" } as unknown as Parameters<typeof encode>[0]));
      }
    },
  };
}

const named = (rig: Rig, role: Role, ev: string): Seen[] => rig.events().filter(row => row.role === role && row.ev === ev);
const PROOFS = ["resume", "snapshot", "preflight"];

/**
 * Whether the old worker was sent a request before it had answered a resume, a snapshot or a preflight
 * that the owner sent after the swap began. A request after such an answer, or none at all, is not it.
 */
function deliveredUnproved(rig: Rig): boolean {
  const rows = rig.events();
  const began = rows.findIndex(row => row.role === "next" && row.ev === "call" && row.method === "activate");
  const request = rows.findIndex((row, at) => at > began && row.role === "from" && row.ev === "request");
  const proof = rows.findIndex((row, at) => at > began && row.role === "from" && row.ev === "answered" && PROOFS.includes(String(row.method)));
  return began >= 0 && request >= 0 && (proof < 0 || proof > request);
}

/** Start the swap. `reachesActivate` is false for an arm whose quiesce is not answered in time, which ends the
 *  swap before the replacement is asked to activate, so that arm waits for its own row instead. */
async function reachSwap(rig: Rig, reachesActivate = true): Promise<string | undefined> {
  if (!await until(() => named(rig, "from", "activate").length > 0, 30_000)) return "worker-not-activated";
  rig.go();
  if (reachesActivate && !await until(() => named(rig, "next", "call").some(row => row.method === "activate"), 150_000)) return "swap-not-attempted";
  return undefined;
}

async function refusedStop(entry: string): Promise<Reach | { reached: true; error: string; unproved: boolean }> {
  const rig = await start("refused-stop", entry);
  if (typeof rig === "string") return { reached: false, reason: rig };
  try {
    const stuck = await reachSwap(rig);
    if (stuck) return { reached: false, reason: stuck };
    if (!await until(() => named(rig, "from", "replace-returned").length > 0, 120_000)) return { reached: false, reason: "replace-not-returned" };
    if (rig.pid("next") === undefined) return { reached: false, reason: "replacement-not-launched" };
    await delay(3000);
    await rig.ask();
    await delay(1000);
    return { reached: true, error: String(named(rig, "from", "replace-returned")[0]?.error ?? ""), unproved: deliveredUnproved(rig) };
  } finally { await rig.close(); }
}

async function lateResume(entry: string): Promise<Reach | { reached: true; error: string; unproved: boolean; servesAfter: boolean; rotated: boolean }> {
  const rig = await start("late-resume", entry);
  if (typeof rig === "string") return { reached: false, reason: rig };
  try {
    const stuck = await reachSwap(rig);
    if (stuck) return { reached: false, reason: stuck };
    if (!await until(() => named(rig, "from", "resume").length > 0, 120_000)) return { reached: false, reason: "resume-not-sent" };
    const sent = Date.now();
    await delay(Math.max(0, sent + PROBE_AT_MS - Date.now()));
    await rig.ask();
    if (!await until(() => named(rig, "from", "replace-returned").length > 0, 120_000)) return { reached: false, reason: "replace-not-returned" };
    await until(() => named(rig, "from", "answered").some(row => row.method === "resume"), 30_000);
    let servesAfter = false;
    for (const end = Date.now() + 60_000; Date.now() < end && !servesAfter;) {
      const seen = named(rig, "from", "request").length;
      await rig.ask();
      servesAfter = named(rig, "from", "request").length > seen;
      if (!servesAfter) await delay(500);
    }
    const held = named(rig, "from", "activate")[0]?.token;
    const resumed = named(rig, "from", "resume").map(row => row.token);
    return { reached: true, error: String(named(rig, "from", "replace-returned")[0]?.error ?? ""), unproved: deliveredUnproved(rig), servesAfter,
      rotated: resumed.length > 0 && typeof held === "string" && resumed.every(token => typeof token === "string" && token !== held) };
  } finally { await rig.close(); }
}

const waitingOf = async (rig: Rig): Promise<string> => (await rig.status())?.generation?.waiting ?? "";
const requests = (rig: Rig): number => named(rig, "from", "request").length;
const indexOfRow = (rig: Rig, match: (row: Seen) => boolean): number => rig.events().findIndex(match);
const ownerSays = (rig: Rig, label: string): boolean => rig.ownerLog().includes(label);

/** The updater's wait, run against the scripted owner's own status, for the sentence it reports under the fence. */
async function updaterText(rig: Rig): Promise<string> {
  const saved = { home: process.env.COTAL_HOME, runtime: process.env.XDG_RUNTIME_DIR };
  process.env.COTAL_HOME = rig.where.home;
  process.env.XDG_RUNTIME_DIR = rig.where.runtime;
  try {
    const { waitForInstalledDaemonGeneration } = await import("../daemon/update-generation.js");
    await waitForInstalledDaemonGeneration(versions.next, { installed: () => true, quiet: true, timeoutMs: 20_000 });
    return "";
  } catch (error) { return error instanceof Error ? error.message : String(error); }
  finally {
    if (saved.home === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = saved.home;
    if (saved.runtime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = saved.runtime;
  }
}

async function lateQuiesce(entry: string): Promise<Reach | { reached: true; resumes: number; afterAnswer: boolean; fenced: boolean; waiting: string; serves: boolean; afterOk: string }> {
  const rig = await start("late-quiesce", entry);
  if (typeof rig === "string") return { reached: false, reason: rig };
  try {
    const stuck = await reachSwap(rig, false);
    if (stuck) return { reached: false, reason: stuck };
    if (!await until(() => named(rig, "from", "call").some(row => row.method === "quiesce"), 120_000)) return { reached: false, reason: "quiesce-not-sent" };
    await delay(PROBE_AT_MS);
    const before = requests(rig);
    const code = await rig.ask();
    const fenced = requests(rig) === before && code !== "SCRIPTED_WORKER_REPLY";
    const waiting = await waitingOf(rig);
    if (!await until(() => named(rig, "from", "resume").length > 0, 60_000)) return { reached: false, reason: "resume-not-sent" };
    await until(() => named(rig, "from", "answered").some(row => row.method === "quiesce"), 60_000);
    const answered = indexOfRow(rig, row => row.role === "from" && row.ev === "answered" && row.method === "quiesce");
    const resumed = indexOfRow(rig, row => row.role === "from" && row.ev === "resume");
    let serves = false;
    for (const end = Date.now() + 60_000; Date.now() < end && !serves;) {
      const seen = requests(rig);
      await rig.ask();
      serves = requests(rig) > seen;
      if (!serves) await delay(500);
    }
    await until(() => named(rig, "from", "afterok").length > 0, 30_000);
    const afterOk = String(named(rig, "from", "afterok")[0]?.error ?? (named(rig, "from", "afterok").length ? "none" : "no-row"));
    return { reached: true, resumes: named(rig, "from", "resume").length, afterAnswer: answered >= 0 && resumed > answered, fenced, waiting, serves, afterOk };
  } finally { await rig.close(); }
}

async function quiesceExit(entry: string): Promise<Reach | { reached: true; resumeAfterClose: number; activations: number; routed: boolean }> {
  const rig = await start("quiesce-exit", entry);
  if (typeof rig === "string") return { reached: false, reason: rig };
  try {
    const stuck = await reachSwap(rig, false);
    if (stuck) return { reached: false, reason: stuck };
    if (!await until(() => named(rig, "from", "closed").length > 0, 150_000)) return { reached: false, reason: "socket-not-closed" };
    if (!await until(() => named(rig, "from", "activate").length > 1, 60_000)) return { reached: false, reason: "restarted-worker-not-activated" };
    const closedAt = indexOfRow(rig, row => row.role === "from" && row.ev === "closed");
    const resumeAfterClose = rig.events().filter((row, at) => at > closedAt && row.role === "from" && row.ev === "resume").length;
    const seen = requests(rig);
    let routed = false;
    for (const end = Date.now() + 30_000; Date.now() < end && !routed;) {
      await rig.ask();
      routed = requests(rig) > seen;
      if (!routed) await delay(500);
    }
    return { reached: true, resumeAfterClose, activations: named(rig, "from", "activate").length, routed };
  } finally { await rig.close(); }
}

type SilentResult = { reached: true; statusMs: number; statusFromCache: boolean; statusWorkerRows: number; loginCode: string; loginWorkerRows: number;
  oldToken: string; newToken: string; replaceText: string; resumes: number; closedMs: number | undefined; updater: string };

async function silentResume(entry: string): Promise<Reach | SilentResult> {
  const rig = await start("silent-resume", entry);
  if (typeof rig === "string") return { reached: false, reason: rig };
  try {
    const stuck = await reachSwap(rig);
    if (stuck) return { reached: false, reason: stuck };
    if (!await until(() => named(rig, "from", "resume").length > 0, 150_000)) return { reached: false, reason: "resume-not-sent" };
    await delay(3000);
    const rows = (): number => rig.events().filter(row => row.role === "from" && row.ev === "request").length;
    const beforeStatus = rows();
    const startedStatus = Date.now();
    const status = await rig.status();
    const statusMs = Date.now() - startedStatus;
    const statusRows = rows() - beforeStatus;
    const beforeLogin = rows();
    const loginCode = await rig.login();
    const loginRows = rows() - beforeLogin;
    rig.probe();
    if (!await until(() => rig.events().some(row => row.ev === "probe" && row.what === "replace-new"), 150_000)) return { reached: false, reason: "probe-not-answered" };
    const probed = (what: string): string => String(rig.events().find(row => row.ev === "probe" && row.what === what)?.error ?? "none");
    const updater = await updaterText(rig);
    const stopped = Date.now();
    const closedFast = await rig.stopOwner(30_000);
    return { reached: true, statusMs, statusFromCache: status?.generation?.waiting?.startsWith("activation failed: ") === true, statusWorkerRows: statusRows,
      loginCode, loginWorkerRows: loginRows, oldToken: probed("disconnect-old"), newToken: probed("disconnect-new"), replaceText: probed("replace-new"),
      resumes: named(rig, "from", "resume").length, closedMs: closedFast ? Date.now() - stopped : undefined, updater };
  } finally { await rig.close(); }
}

type ErrorResult = { reached: true; ownerRow: boolean; resumes: number; open: boolean; refused: string; window: string; after: string; log: string; tokens: boolean };

async function resumeError(entry: string): Promise<Reach | ErrorResult> {
  const rig = await start("resume-error", entry);
  if (typeof rig === "string") return { reached: false, reason: rig };
  try {
    const stuck = await reachSwap(rig);
    if (stuck) return { reached: false, reason: stuck };
    if (!await until(() => named(rig, "from", "window").length > 0, 150_000)) return { reached: false, reason: "resume-not-sent" };
    const ownerRow = await until(() => ownerSays(rig, "recovery=failed-closed"), 20_000);
    const refused = await rig.ask();
    rig.probe();
    await until(() => rig.events().some(row => row.ev === "probe" && row.what === "replace-new"), 30_000);
    const tokens = [...named(rig, "from", "activate"), ...named(rig, "from", "resume")].map(row => String(row.token ?? "")).filter(Boolean);
    const log = rig.ownerLog();
    return { reached: true, ownerRow, resumes: named(rig, "from", "resume").length, open: named(rig, "from", "closed").length === 0, refused,
      window: String(named(rig, "from", "window")[0]?.error ?? "none"),
      after: String(rig.events().find(row => row.ev === "probe" && row.what === "disconnect-new")?.error ?? "none"),
      log: log.length > 0 ? "present" : "empty", tokens: log.length > 0 && tokens.every(token => !log.includes(token)) };
  } finally { await rig.close(); }
}

async function fullMap(entry: string): Promise<Reach | { reached: true; ownerRow: boolean; resumes: number; fenceDown: boolean }> {
  const rig = await start("full-map", entry);
  if (typeof rig === "string") return { reached: false, reason: rig };
  try {
    if (!await until(() => named(rig, "from", "activate").length > 0, 30_000)) return { reached: false, reason: "worker-not-activated" };
    rig.go();
    if (!await until(() => named(rig, "next", "call").some(row => row.method === "preflight"), 120_000)) return { reached: false, reason: "replacement-not-staged" };
    rig.hold();
    await rig.watch(4, 64);
    await delay(2000);
    rig.fill();
    if (!await until(() => named(rig, "from", "replace-returned").length > 0, 150_000)) return { reached: false, reason: "replace-not-returned" };
    const seen = requests(rig);
    let fenceDown = false;
    for (const end = Date.now() + 20_000; Date.now() < end && !fenceDown;) {
      await rig.ask();
      fenceDown = requests(rig) > seen;
      if (!fenceDown) await delay(500);
    }
    return { reached: true, ownerRow: ownerSays(rig, "recovery=none reason=not-sent"), resumes: named(rig, "from", "resume").length, fenceDown };
  } finally { await rig.close(); }
}

/** The resume's answer and the worker's next call, with the new token, arrive in one chunk. */
async function coalesced(entry: string, scenario: "coalesced-ok" | "coalesced-error"): Promise<Reach | { reached: true; answer: string }> {
  const rig = await start(scenario, entry);
  if (typeof rig === "string") return { reached: false, reason: rig };
  try {
    const stuck = await reachSwap(rig);
    if (stuck) return { reached: false, reason: stuck };
    if (!await until(() => named(rig, "from", "coalesced").length > 0, 150_000)) return { reached: false, reason: "following-call-not-answered" };
    const row = named(rig, "from", "coalesced")[0];
    return { reached: true, answer: row?.error === null || row?.error === undefined ? "none" : String(row.error) };
  } finally { await rig.close(); }
}

/** The call map, driven directly with a send that refuses, and with one that sends and then loses its channel. */
async function directCalls(): Promise<{ firstRejected: boolean; sentCalls: number; admitted: number; reusable: boolean; closedAfterSend: boolean; sentOnce: number }> {
  type Call = (method: string, args: readonly unknown[], options?: { untimed?: true; onSent?: () => void }) => Promise<unknown>;
  let sends = 0;
  const gate = workerCalls(() => ++sends > 1, 1);
  const call = gate.call as Call;
  let sentCalls = 0;
  const firstRejected = await call("quiesce", [], { untimed: true, onSent: () => { sentCalls++; } }).then(() => false, () => true);
  // The refused call took id 1. A leaked entry would leave room for only 255 of the next 256.
  const open = Array.from({ length: 256 }, () => call("snapshot", [], { untimed: true }));
  const states = await Promise.all(open.map(one => Promise.race([one.then(() => "answered", () => "rejected"), delay(100).then(() => "pending")])));
  const admitted = states.filter(state => state === "pending").length;
  for (let id = 2; id <= 257; id++) gate.receive({ kind: "return", version: 1, id, result: null }, () => undefined);
  await Promise.all(open);
  const next = call("snapshot", [], { untimed: true });
  const reusable = await Promise.race([next.then(() => "answered", () => "rejected"), delay(100).then(() => "pending")]) === "pending";
  gate.close(new Error("closed"));
  await next.then(() => undefined, () => undefined);
  const sending = workerCalls(() => true, 1);
  let sentOnce = 0;
  const lost = (sending.call as Call)("quiesce", [], { untimed: true, onSent: () => { sentOnce++; } });
  sending.close(new Error("closed"));
  const closedAfterSend = await lost.then(() => false, () => true);
  return { firstRejected, sentCalls, admitted, reusable, closedAfterSend, sentOnce };
}

/** One arm, run so that a throw becomes a fixed reason and no stack. Every wait inside an arm has its own limit. */
async function arm<T>(run: () => Promise<Reach | T>): Promise<Reach | T> {
  try { return await run(); }
  catch (error) { return { reached: false, reason: `arm-threw:${error instanceof Error ? error.name : "non-error"}` } satisfies Reach; }
}

/** Build the two copies of this tree the scripted workers load. The child gets a limit far above its work on
 *  an idle machine, since it compiles the whole daemon, and a failure or a timeout is a reason, not a throw. */
function buildFixture(): string | undefined {
  try {
    execFileSync(process.execPath, [here("build-daemon-upgrade-fixture.mjs"), join(root, "fixture"), "--workspace-source"],
      { stdio: ["ignore", "ignore", "pipe"], timeout: BUILD_LIMIT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024 });
    return undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? "fixture-build-timed-out" : "fixture-build-failed";
  }
}

try {
  const built = buildFixture();
  const entry = join(root, "fixture", `hoisted-fix2-${versions.from}`, "dist", "cotal.js");
  if (built) {
    console.log(`NOT REACHED arm=all reason=${built}`);
    process.exitCode = 1;
  } else {
    await retainedOwnerArms(entry);
    if (!process.argv.includes("--retain-stop-only")) await runArms(entry);
  }
} catch (error) {
  console.log(`NOT REACHED arm=all reason=suite-threw:${error instanceof Error ? error.name : "non-error"}`);
  process.exitCode = 1;
} finally {
  rmSync(root, { recursive: true, force: true });
}
finish();

async function retainedOwnerArms(entry: string): Promise<void> {
  for (const cell of ["busy", "disconnect", "replaced", "commit"] as const) {
    const rig = await start("retain-stop", entry);
    if (typeof rig === "string") { check(`retained owner ${cell} reached`, false, rig); continue; }
    const paths = daemonPaths({ XDG_RUNTIME_DIR: rig.where.runtime }, rig.where.home);
    let socket: Socket | undefined;
    const events = (name: string) => rig.events().filter(row => row.ev === name).length;
    const called = (method: string) => rig.events().some(row => row.ev === "answered" && row.method === method);
    const request = async (on: Socket, op: string, extra = {}) => {
      const id = randomUUID().replaceAll("-", "");
      on.write(`${JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, id, op, ...extra })}\n`);
      const reply = JSON.parse(await readLine(on, 10_000));
      if (reply.id !== id) throw new Error("unexpected retained-owner response");
      return reply;
    };
    try {
      if (cell === "busy") rig.hold();
      socket = await openVerified({ paths });
      const held = await request(socket, "daemon-retain-stop");
      if (cell === "busy") {
        check("rolling owner names worker work and does not hold seats", held.error?.code === "HANDOFF_BUSY" && /registering a space/.test(held.error.message) && !called("retain-hold-seats") && (await request(socket, "status")).ok, held);
        continue;
      }
      if (!held.ok || !called("retain-hold-seats")) { check(`retained owner ${cell} holds worker seats`, false, held); continue; }
      if (cell === "disconnect") {
        const reads = await Promise.all([request(socket, "status"), rig.ask()]);
        socket.destroy();
        const released = await until(() => called("retain-release-changes"), 5000);
        check("rolling owner answers reads, fences writes and releases on disconnect", reads[0].ok && reads[1] === "HANDOFF_BUSY" && released && called("retain-release-seats") && (await rig.ask()) === "SCRIPTED_WORKER_REPLY");
      } else if (cell === "replaced") {
        const before = events("welcome");
        rig.fill();
        const replaced = await until(() => events("welcome") > before && events("activate") > 1, 10_000);
        const commit = await request(socket, "daemon-retain-stop", { commit: true });
        check("a replacement worker cannot commit an earlier worker's hold", replaced && commit.error?.code === "HANDOFF_CHANGED" && events("retain-close") === 0, commit);
      } else {
        const commit = await request(socket, "daemon-retain-stop", { commit: true });
        const stopped = await until(() => called("close"), 5000);
        check("rolling owner commits with a retained worker close and no seat release", commit.ok && stopped && rig.events().some(row => row.ev === "retain-close" && row.retained === true) && !called("retain-release-seats"), commit);
      }
    } catch (error) { check(`retained owner ${cell} completed`, false, String(error)); }
    finally { socket?.destroy(); await rig.close(); }
  }
}

async function runArms(entry: string): Promise<void> {
  const refused = await arm(() => refusedStop(entry));
  if (refused.reached) {
    check("refused-stop: the swap reports that the replacement refused to activate", refused.error.includes("refuses to activate"), { reported: refused.error.length > 0 });
    check("refused-stop: no state-changing request reaches the old worker before it has answered a proof", !refused.unproved, { unproved: refused.unproved });
  } else { console.log(`NOT REACHED arm=refused-stop reason=${refused.reason}`); process.exitCode = 1; }
  const late = await arm(() => lateResume(entry));
  if (late.reached) {
    check("late-resume: the swap reports that the replacement refused to activate", late.error.includes("refuses to activate"), { reported: late.error.length > 0 });
    check("late-resume: no state-changing request reaches the old worker before it has answered a proof", !late.unproved, { unproved: late.unproved });
    check("late-resume: once the old worker has answered, it serves again", late.servesAfter, { serves: late.servesAfter });
    check("late-resume: the old worker is resumed under a token it did not hold before", late.rotated, { rotated: late.rotated });
  } else { console.log(`NOT REACHED arm=late-resume reason=${late.reason}`); process.exitCode = 1; }

  const quiesced = await arm(() => lateQuiesce(entry));
  if (quiesced.reached) {
    check("late-quiesce: exactly one resume is sent", quiesced.resumes === 1, { resumes: quiesced.resumes });
    check("late-quiesce: the resume is sent after the quiesce has been answered", quiesced.afterAnswer, { afterAnswer: quiesced.afterAnswer });
    check("late-quiesce: while the quiesce is unanswered, a state-changing request reaches no worker", quiesced.fenced, { fenced: quiesced.fenced });
    check("late-quiesce: the owner reports the failure that began the swap, not the worker's call", quiesced.waiting.startsWith("activation failed: "), { prefix: quiesced.waiting.slice(0, 19) });
    check("late-quiesce: once the one resume is answered, the old worker serves again", quiesced.serves, { serves: quiesced.serves });
    check("late-quiesce: once the one resume is answered, a call made with its new token is accepted", quiesced.afterOk === "none", { text: quiesced.afterOk.slice(0, 40) });
  } else { console.log(`NOT REACHED arm=late-quiesce reason=${quiesced.reason}`); process.exitCode = 1; }

  const exited = await arm(() => quiesceExit(entry));
  if (exited.reached) {
    check("quiesce-exit: no resume goes to the restarted worker", exited.resumeAfterClose === 0, { resumes: exited.resumeAfterClose });
    check("quiesce-exit: the restarted worker is activated", exited.activations > 1, { activations: exited.activations });
    check("quiesce-exit: a state-changing request is routed to it once the old channel has closed", exited.routed, { routed: exited.routed });
  } else { console.log(`NOT REACHED arm=quiesce-exit reason=${exited.reason}`); process.exitCode = 1; }

  const silent = await arm(() => silentResume(entry));
  if (silent.reached) {
    check("silent-resume: a status request is answered from the owner's cache within five seconds", silent.statusFromCache && silent.statusMs < 5000, { fromCache: silent.statusFromCache, ms: Math.round(silent.statusMs / 1000) });
    check("silent-resume: a status request reaches no worker", silent.statusWorkerRows === 0, { rows: silent.statusWorkerRows });
    check("silent-resume: a login-start is refused as unavailable and reaches no worker", silent.loginCode === "DEPENDENCY_UNAVAILABLE" && silent.loginWorkerRows === 0, { code: silent.loginCode, rows: silent.loginWorkerRows });
    check("silent-resume: a second swap from the worker is refused by the writer token, which the unanswered resume has not granted", silent.replaceText.includes("writer token"), { text: silent.replaceText.slice(0, 40) });
    check("silent-resume: a call made with the old token is refused at the owner", silent.oldToken.includes("writer token"), { text: silent.oldToken.slice(0, 40) });
    check("silent-resume: a call made with the new token is refused until the resume is answered", silent.newToken.includes("writer token"), { text: silent.newToken.slice(0, 40) });
    check("silent-resume: only one resume is sent", silent.resumes === 1, { resumes: silent.resumes });
    check("silent-resume: the owner closes within thirty seconds although the resume is unanswered", silent.closedMs !== undefined, { closedMs: silent.closedMs ?? -1 });
    check("silent-resume: the updater's wait names the last reported version and says recovery is unconfirmed",
      silent.updater.includes("last reported Cotal version") && silent.updater.includes("recovery is unconfirmed") && !silent.updater.includes("still serving") && !/restart/i.test(silent.updater), { reported: silent.updater.length > 0 });
  } else { console.log(`NOT REACHED arm=silent-resume reason=${silent.reason}`); process.exitCode = 1; }

  const errored = await arm(() => resumeError(entry));
  if (errored.reached) {
    check("resume-error: the owner records its decision to fail closed", errored.ownerRow, { ownerRow: errored.ownerRow });
    check("resume-error: only one resume is sent", errored.resumes === 1, { resumes: errored.resumes });
    check("resume-error: the old worker's channel is left open", errored.open, { open: errored.open });
    check("resume-error: before the error reaches the owner, a call with the new token is refused", errored.window.includes("writer token"), { text: errored.window.slice(0, 40) });
    check("resume-error: after the error, a call with the new token is refused at the owner", errored.after.includes("writer token"), { text: errored.after.slice(0, 40) });
    check("resume-error: after the error, a state-changing request is refused", errored.refused === "DEPENDENCY_UNAVAILABLE", { code: errored.refused });
    check("resume-error: the owner's log is not empty and names no token", errored.log === "present" && errored.tokens, { log: errored.log, noToken: errored.tokens });
  } else { console.log(`NOT REACHED arm=resume-error reason=${errored.reason}`); process.exitCode = 1; }

  const full = await arm(() => fullMap(entry));
  if (full.reached) {
    check("full-map: the owner decides no resume is owed when its quiesce was never sent", full.ownerRow, { ownerRow: full.ownerRow });
    check("full-map: no resume reaches the worker", full.resumes === 0, { resumes: full.resumes });
    check("full-map: the fence is down and the old worker serves", full.fenceDown, { fenceDown: full.fenceDown });
  } else { console.log(`NOT REACHED arm=full-map reason=${full.reason}`); process.exitCode = 1; }

  for (const scenario of ["coalesced-ok", "coalesced-error"] as const) {
    const chunk = await arm(() => coalesced(entry, scenario));
    if (chunk.reached && scenario === "coalesced-ok") check("coalesced: a call with the new token that follows the OK in the same chunk is accepted", chunk.answer === "none", { text: chunk.answer.slice(0, 40) });
    else if (chunk.reached) check("coalesced: a call with the new token that follows the ERROR in the same chunk is refused", chunk.answer.includes("writer token"), { text: chunk.answer.slice(0, 40) });
    else { console.log(`NOT REACHED arm=${scenario} reason=${chunk.reason}`); process.exitCode = 1; }
  }

  const direct = await directCalls();
  check("direct: a call whose send refuses it is rejected", direct.firstRejected, { rejected: direct.firstRejected });
  check("direct: onSent is never called for a call that was not sent", direct.sentCalls === 0, { sent: direct.sentCalls });
  check("direct: after a refused call, all 256 slots of the same map admit a call", direct.admitted === 256, { admitted: direct.admitted });
  check("direct: once those are settled, the same map takes one more call", direct.reusable, { reusable: direct.reusable });
  check("direct: a call that was sent calls onSent once and is rejected when the channel closes", direct.sentOnce === 1 && direct.closedAfterSend, { sentOnce: direct.sentOnce, closed: direct.closedAfterSend });
}
