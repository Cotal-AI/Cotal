/**
 * What the stopped background service says about a seat a custodian still holds (`bin/smoke/stopped-portrait-held-seat.smoke.ts`).
 *
 * Each cell drives the built `cotal daemon desktop` bridge, the entry Settings uses, against a daemon home and a custody store
 * written by hand, with no daemon running, no hosted Manager, no service manager and no signal. The systemd tools are the recording
 * stand-ins `daemon-service-manage.smoke.ts` uses. A held seat names this process as its running child, so its start identity is read
 * from this process's own `/proc/<pid>/stat` and no other process is read. Nothing printed names a seat, a space or an identity:
 * states, counts and closed words only.
 *
 * The held evidence is a display-only member `heldAgents` on the `service` reply, never part of `agents` or `lines`, a closed union that carries no
 * entry, id or label:
 *   absent (a legacy daemon) | { state: "known", count: 0..MAX_HELD_AGENTS } | { state: "unknown" }, with no other key and no count on unknown.
 * MAX_HELD_AGENTS is the aggregate bound across the login's spaces and is MAX_MANAGER_MAX_AGENTS, imported and never copied; the daemon never clamps, and
 * emits unknown over it.
 * The seat root is `<HOME>/.cotal/seats` of the bridge's own environment, the root a hosted Manager always uses, since the daemon's
 * `COTAL_SEAT_ROOT` never reaches it.
 *
 * Predicted at main 13b2d8fbed, per cell (no `heldAgents` member exists there, so every cell that asserts one reads FAIL):
 *  - M1 to M9 and M11 to M13 assert the member: FAIL. M10 reads M6's reply, which carries no member at main, so it FAILs on the member
 *    check; it reads NOT REACHED only when M6's setup did not hold.
 *  - M14 (a blocked hold file makes the member unknown within the bound): FAIL on the member. M15 (a Stop preview answered while
 *    that read runs): PASS, since no portrait read touches custody at main.
 *  - M16 agents and lines are what a home without the seat reads: PASS (control). M17 the seat root is unchanged by the read: PASS (control).
 *  - T4a a bare restart with a held seat asks and restarts nothing: PASS (control, pinned).
 *  - T4b, T4c, T4d one confirmation reaches the action once, with a held seat: each graded only when its no-seat control reached the
 *    action once, otherwise NOT REACHED; where reached, PASS (control: at main a held seat is not read at all).
 *  - T4e each reply equals the no-seat control's reply: PASS where its action was reached.
 *  - M18 a cleanup record and a remote Manager identity that disagree make the member unknown: FAIL at main (no member). The cell writes the identity file with five throwaway key
 *    pairs it generates itself, into its own disposable home only; the receipt says so.
 *  - T4f, T4g a bare remove with no managed agent asks and removes nothing, beside a held seat and beside a held state that could not be read: FAIL at main,
 *    where the bare remove takes the one-step path (read from manageDesktopService, not yet run); each is graded only where T4h reached one step.
 *  - T4h a bare remove with no held seat removes in one step: PASS (control). T4i a bare stop with a held seat asks and stops nothing: PASS (control), or NOT REACHED if refused.
 *  - M19 a Manager holding MAX_HELD_AGENTS seats reads known with that count, and M20 more than that across two spaces reads unknown: FAIL at main (no member).
 *    T4j and T4k a bare stop and a bare restart beside a held state that could not be read ask and act on nothing: PASS (controls).
 *  Expected at main: 12 passed (M15 to M17, T4a to T4e, T4h to T4k), 19 failed (M1 to M14, M18, T4f, T4g, M19, M20), 0 not reached.
 * A cell whose setup did not produce what it says reads NOT REACHED, which is neither passed nor failed.
 *
 * Six of the bridge's answers are also recorded, for replay into a released window: `MEASURED desktop-answer <label> <json>`, and the same line in
 * the file `DESKTOP_ANSWERS_FILE` names when it is set. Each is a closed copy of the result frame. Kept as they are: v, event, ok, error.code, and the
 * result's availability, kind, own, identityKnown, busy, state, version, heldAgents and each line's kind. Replaced by a fixed placeholder: location
 * ("<location>"), unit ("<unit>"), each agent and line label ("<label-N>") and each line id ("<id-N>"). error.message is dropped, since the window
 * chooses its sentence from the code. Any other key is dropped and counted, and R1 fails on a count above 0 or on any string this suite wrote that
 * names a seat, space, lifecycle, instance or path.
 */
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { createHash } from "node:crypto";
import { promises as fsp, appendFileSync, chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { cpus, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { bootToken, processStartToken, seatId } from "@cotal-ai/seat";
import { smokeTelemetryOff } from "@cotal-ai/smoke-kit";
import { newIdentity } from "@cotal-ai/core";
import { MAX_MANAGER_MAX_AGENTS, spaceKey, spaceSegment } from "@cotal-ai/workspace";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { processBirth } from "../daemon/lifetime.js";

if (process.platform !== "linux") {
  console.log("GATED the suite drives the Linux recording systemd stand-in; nothing was started");
  process.exit(0);
}

const LINES = [
  "M1 a held seat of the home's registered Manager is counted once: known, count 1, and no name and no id anywhere in the reply",
  "M2 the same lifecycle recorded twice is counted once",
  "M3 a held seat no registration carries, after a complete read of the home, is not counted: known, count 0",
  "M4 a held seat that matches none, beside a registration with no instance id, is unknown",
  "M5 a held seat beside a refused custody record is unknown",
  "M6 a refused custody record alone is unknown",
  "M7 a held seat whose instance two registrations carry is unknown",
  "M8 an ended seat is not counted: known, count 0",
  "M9 a record whose child is gone is not counted: known, count 0",
  "M10 an unknown member carries only its state: no count, no name and no id anywhere in the reply",
  "M11 a COTAL_SEAT_ROOT in the daemon's environment makes the member unknown",
  "M12 more custody records than MAX_HELD_AGENTS makes the member unknown",
  "M13 a hold file over the size cap makes the member unknown",
  "M14 a hold file that blocks a read makes the member unknown within the bound",
  "M15 a Stop preview is answered while a portrait read is blocked",
  "M16 agents and lines read as they do with no held seat",
  "M17 the seat root is the same before and after the portrait read",
  "M18 a cleanup record and a remote Manager identity that disagree make the member unknown",
  "T4a a bare restart with a held seat and no managed agent asks, and restarts nothing",
  "T4b one confirmation of Restart with a held seat reaches the restart once",
  "T4c one confirmation of Remove with a held seat reaches the removal once",
  "T4d one confirmation of Stop with a held seat reaches the stop once",
  "T4e the reply of Restart, Remove and Stop is the one a home with no held seat gives",
  "T4f a bare remove with a held seat and no managed agent asks and removes nothing",
  "T4g a bare remove beside a held state that could not be read asks and removes nothing",
  "T4h a bare remove with no held seat is unchanged: it removes in one step",
  "T4i a bare stop with a held seat asks and stops nothing",
  "M19 a Manager holding MAX_HELD_AGENTS seats reads known with that count",
  "M20 more than MAX_HELD_AGENTS held across two spaces reads unknown, never a lower count",
  "T4j a bare stop beside a held state that could not be read asks and stops nothing",
  "T4k a bare restart beside a held state that could not be read asks and restarts nothing",
  "R1 every recorded answer carries only the closed keys and no seat name, label, title, space, lifecycle, instance or path",
] as const;
type Line = typeof LINES[number];
const graded = new Map<Line, boolean>();
const reasons = new Map<Line, string>();
const grade = (line: Line, ok: boolean, facts: Record<string, boolean | number | string | null>): void => {
  graded.set(line, ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${line} ${JSON.stringify(facts)}`);
};
const notReached = (line: Line, why: string): void => { reasons.set(line, why); };

const MAX_HELD_AGENTS = MAX_MANAGER_MAX_AGENTS;
const LIFECYCLE = "stoppedportraitlifecycleuid1";
/** A distinct lifecycle token (26 to 32 lowercase letters and digits) per number. */
const lifecycleOf = (n: number): string => `stoppedportraitlifecycle${String(n).padStart(4, "0")}`;
// A Manager instance id is a lifecycle token (26 to 32 lowercase letters and digits). The cleanup record that carries it is refused as invalid otherwise, and
// every cell would then read unknown for that reason and not for the one it names.
const INSTANCE = "stoppedportraitinstancea000";
const OTHER_INSTANCE = "stoppedportraitinstanceb000";
const SEAT = "synthetic-seat";
const TITLE = "Acme";
const LABEL = `${SEAT} in ${TITLE}`;
const boot = bootToken();
const own = processStartToken(process.pid);
const bridge = fileURLToPath(new URL("../dist/cotal.js", import.meta.url));
const fixture = readFileSync(new URL("fixtures/daemon-systemd-tool.mjs", import.meta.url), "utf8");
const scratch = realpathSync(mkdtempSync(join(tmpdir(), "stopped-portrait-")));
const runtime = mkdtempSync(join("/tmp", "cotal-sp-"));
chmodSync(runtime, 0o700);
const ready = (path: string): void => { mkdirSync(path, { recursive: true, mode: 0o700 }); chmodSync(path, 0o700); };

type Registration = { space: string; instanceId?: string; unreadable?: true; title?: string };
type Held = { child: "live" | "gone"; hold?: { state: "held" | "ended"; instanceId?: string; lifecycleUid?: string }; unreadable?: true; padHold?: number; fifoHold?: true };
type Case = { registrations: Registration[]; seats: Held[]; extraEnv?: NodeJS.ProcessEnv; filler?: number };
type Frame = { event?: string; ok?: boolean; result?: Record<string, unknown>; error?: { code?: string } };
type Setup = { env: NodeJS.ProcessEnv; home: string; cotalHome: string; calls: string; seatRoot: string; installed: boolean };

function writeSeat(root: string, seat: Held): void {
  const id = seatId();
  const dir = join(root, id);
  ready(dir);
  if (seat.unreadable) { writeFileSync(join(dir, "record.json"), "{not json", { mode: 0o600 }); return; }
  const record = { version: 1, id, name: SEAT, socket: join(dir, "seat.sock"), token: "synthetic-token", custodianPid: process.pid, childPid: process.pid,
    custodianStart: own, childStart: seat.child === "live" ? own : "1", bootId: boot, space: "synthetic-space", managerInstanceId: seat.hold?.instanceId ?? INSTANCE };
  writeFileSync(join(dir, "record.json"), `${JSON.stringify(record)}\n`, { mode: 0o600 });
  if (seat.fifoHold) { spawnSync("mkfifo", [join(dir, "hold.json")]); return; }
  if (seat.hold) {
    const body = JSON.stringify({ v: 1, [seat.hold.state === "ended" ? "ended" : "held"]: true, instanceId: seat.hold.instanceId ?? INSTANCE,
      lifecycleUid: seat.hold.lifecycleUid ?? LIFECYCLE, releasedAt: "2026-12-14T00:00:00.000Z", gen: 1 });
    writeFileSync(join(dir, "hold.json"), seat.padHold ? `${body}${" ".repeat(seat.padHold)}` : body, { mode: 0o600 });
  }
}

/** One daemon home, one custody store and one mesh registry, all written by hand. The home is installed first with the recording stand-in, as
 *  daemon-service-manage.smoke.ts does, since the portrait reads a stopped service only for a home with an installed unit receipt. */
function place(name: string, testCase: Case): Setup {
  const root = join(scratch, name);
  const homeDir = join(root, "home"), cotal = join(root, "cotal"), config = join(root, "config"), native = join(root, "native"), state = join(root, "state");
  for (const dir of [root, homeDir, cotal, config, native, state, join(cotal, "daemon"), join(cotal, "meshes"), join(config, "systemd", "user")]) ready(dir);
  const seatRoot = join(homeDir, ".cotal", "seats");
  ready(join(homeDir, ".cotal")); ready(seatRoot);
  const daemonHome = join(cotal, "daemon");
  const unitName = `cotal-daemon-${createHash("sha256").update(realpathSync(daemonHome)).digest("hex").slice(0, 16)}.service`;
  const contextFile = join(root, "context.json"), calls = join(root, "calls.jsonl");
  writeFileSync(contextFile, `${JSON.stringify({ home: realpathSync(homeDir), config: realpathSync(config), calls, units: [unitName], unitFileState: "enabled",
    environmentOutput: `HOME=${realpathSync(homeDir)}\nXDG_CONFIG_HOME=${realpathSync(config)}` })}\n`, { mode: 0o600 });
  for (const tool of ["systemctl", "loginctl"]) writeFileSync(join(native, tool), `#!${process.execPath}\n${fixture}`, { mode: 0o700 });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_") && !["NODE_OPTIONS", "NODE_PATH"].includes(key)));
  Object.assign(env, { HOME: realpathSync(homeDir), USER: "smoke", LOGNAME: "smoke", COTAL_HOME: cotal, XDG_CONFIG_HOME: config, XDG_RUNTIME_DIR: runtime, XDG_STATE_HOME: state,
    PATH: `${native}:/usr/bin:/bin`, DAEMON_UNIT_FIXTURE: contextFile, NO_COLOR: "1", ...smokeTelemetryOff });
  const installed = spawnSync(process.execPath, [bridge, "daemon", "install", "--daemon-home", daemonHome, "--json"], { cwd: root, env, encoding: "utf8", timeout: 60_000 }).status === 0;
  // A registered space is a directory under <daemon home>/daemon, the folder the product reads, beside a mesh record that carries its title.
  for (const registration of testCase.registrations) {
    const dir = join(daemonHome, "daemon", spaceSegment(registration.space));
    ready(dir);
    const rootOfSpace = join(root, "space-root"); ready(rootOfSpace);
    if (registration.unreadable) writeFileSync(join(dir, "manager-cleanup.json"), "{not json", { mode: 0o600 });
    else writeFileSync(join(dir, "manager-cleanup.json"), `${JSON.stringify({ version: 1, space: registration.space, provider: "cotal-auth", root: rootOfSpace,
      storeIdentity: { kind: "fs", root: rootOfSpace, id: "00000000-0000-4000-8000-000000000000" }, ...(registration.instanceId !== undefined ? { instanceId: registration.instanceId } : {}), phase: "hosted" })}\n`, { mode: 0o600 });
    writeFileSync(join(cotal, "meshes", `${spaceSegment(registration.space)}.json`), `${JSON.stringify({ space: registration.space, server: "nats://127.0.0.1:4222",
      root: rootOfSpace, mode: "open", ts: "2020-01-01T00:00:00.000Z", ...(registration.title ? { catalogName: registration.title } : {}) })}\n`, { mode: 0o600 });
  }
  for (const seat of testCase.seats) writeSeat(seatRoot, seat);
  for (let n = 0; n < (testCase.filler ?? 0); n++) writeSeat(seatRoot, { child: "gone" });
  Object.assign(env, testCase.extraEnv ?? {});
  return { env, home: daemonHome, cotalHome: cotal, calls, seatRoot, installed };
}

const frameOf = (stdout: string): Frame | undefined => {
  try { return stdout.trim().split("\n").filter(Boolean).map((row) => JSON.parse(row) as Frame).filter((row) => row.event === "result").at(-1); } catch { return undefined; }
};
function ask(setup: Setup, body: Record<string, unknown>): Frame | undefined {
  const run = spawnSync(process.execPath, [bridge, "daemon", "desktop", "--daemon-home", setup.home], { cwd: setup.cotalHome, env: setup.env, encoding: "utf8", timeout: 60_000, input: `${JSON.stringify(body)}\n` });
  return frameOf(run.stdout);
}
/** The same request without blocking this process, answered as soon as its result frame is printed: the frame and the milliseconds it took. The child is ended by its own handle. */
function askAsync(setup: Setup, body: Record<string, unknown>, limitMs: number): Promise<{ frame: Frame | undefined; ms: number | undefined }> {
  return new Promise((done) => {
    const started = Date.now();
    const child = spawn(process.execPath, [bridge, "daemon", "desktop", "--daemon-home", setup.home], { cwd: setup.cotalHome, env: setup.env, stdio: ["pipe", "pipe", "ignore"] });
    let out = "", settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true; clearTimeout(timer);
      const frame = frameOf(out);
      child.kill("SIGKILL");
      done({ frame, ms: frame ? Date.now() - started : undefined });
    };
    const timer = setTimeout(finish, limitMs);
    child.stdout!.on("data", (chunk: Buffer) => { out += chunk.toString(); if (frameOf(out)) finish(); });
    child.once("close", finish);
    child.stdin!.end(`${JSON.stringify(body)}\n`);
  });
}

const operations = (setup: Setup): string[] => {
  try { return readFileSync(setup.calls, "utf8").trim().split("\n").filter(Boolean).map((row) => (JSON.parse(row) as { operation: string }).operation); } catch { return []; }
};
const held = (instanceId = INSTANCE, lifecycleUid = LIFECYCLE): Held => ({ child: "live", hold: { state: "held", instanceId, lifecycleUid } });
const A: Registration = { space: "space-a", instanceId: INSTANCE, title: TITLE };

type Member = { state?: unknown; count?: unknown } | undefined;
const memberOf = (frame: Frame | undefined): Member => (frame?.result?.heldAgents ?? undefined) as Member;
const kind = (member: Member): string => member === undefined ? "absent" : member.state === "known" ? `known-${typeof member.count === "number" ? member.count : "x"}` : member.state === "unknown" ? "unknown" : "other";
const isKnown = (member: Member, count: number): boolean => member?.state === "known" && member.count === count && Object.keys(member).length === 2;
const isUnknown = (member: Member): boolean => member?.state === "unknown" && Object.keys(member).length === 1;

const countOf = (value: unknown): number => (Array.isArray(value) ? value.length : -1);
const facts = (frame: Frame | undefined): Record<string, string | number> => ({ availability: String(frame?.result?.availability ?? "absent"), member: kind(memberOf(frame)),
  agents: countOf(frame?.result?.agents), lines: countOf(frame?.result?.lines) });

/** The portrait of a case, or undefined when the setup did not hold (stand-in not installed, or the portrait is not a stopped one). */
function portrait(name: string, testCase: Case): { setup: Setup; frame: Frame } | undefined {
  const setup = place(name, testCase);
  if (!setup.installed) return undefined;
  const frame = ask(setup, { op: "service" });
  return frame?.ok === true && frame.result?.availability === "stopped" ? { setup, frame } : undefined;
}

function snapshot(root: string): string {
  const rows: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const entry of readdirSync(dir).sort()) {
      const info = lstatSync(join(dir, entry));
      rows.push(`${prefix}${entry}|${info.isDirectory() ? "d" : info.isFIFO() ? "p" : "f"}|${info.size}|${(info.mode & 0o7777).toString(8)}|${Math.floor(info.mtimeMs)}`);
      if (info.isDirectory()) walk(join(dir, entry), `${prefix}${entry}/`);
    }
  };
  walk(root, "");
  return createHash("sha256").update(rows.join("\n")).digest("hex");
}

type Recorded = { label: string; dropped: number; text: string };
const recorded: Recorded[] = [];
const RESULT_KEPT = new Set(["availability", "kind", "own", "identityKnown", "busy", "state", "version", "heldAgents"]);
/** The closed copy of one result frame, and how many keys it dropped. */
function closedCopy(frame: Frame | undefined): { copy: Record<string, unknown>; dropped: number } {
  let dropped = 0;
  const raw = (frame ?? {}) as Record<string, unknown>;
  const copy: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "v" || key === "event" || key === "ok") copy[key] = value;
    else if (key === "error" && value && typeof value === "object") {
      const error = value as Record<string, unknown>;
      copy.error = { code: error.code };
      dropped += Object.keys(error).filter((k) => k !== "code" && k !== "message").length;
    } else if (key !== "result") dropped++;
  }
  const result = raw.result;
  if (result && typeof result === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(result as Record<string, unknown>)) {
      if (RESULT_KEPT.has(key)) out[key] = value;
      else if (key === "location") out.location = "<location>";
      else if (key === "unit") out.unit = "<unit>";
      else if (key === "agents") out.agents = Array.isArray(value) ? value.map((_, n) => `<label-${n}>`) : value;
      else if (key === "lines") out.lines = Array.isArray(value) ? value.map((line, n) => ({ id: `<id-${n}>`, label: `<label-${n}>`, kind: (line as { kind?: unknown })?.kind })) : value;
      else dropped++;
    }
    copy.result = out;
  }
  return { copy, dropped };
}
/** Print one recorded answer, and write it to the answers file when one is named. */
function record(label: string, frame: Frame | undefined): void {
  const { copy, dropped } = closedCopy(frame);
  const text = JSON.stringify(copy);
  recorded.push({ label, dropped, text });
  const line = `MEASURED desktop-answer ${label} ${text}`;
  console.log(line);
  const file = process.env.DESKTOP_ANSWERS_FILE;
  if (file) appendFileSync(file, `${line}\n`, { mode: 0o600 });
}

async function cases(): Promise<void> {
  const control = portrait("control", { registrations: [A], seats: [] });
  const controlFacts = control ? { agents: JSON.stringify(control.frame.result?.agents), lines: JSON.stringify(control.frame.result?.lines) } : undefined;
  if (control) record("service-stopped-known-0", control.frame);

  const m1 = portrait("m1", { registrations: [A], seats: [held()] });
  if (!m1) for (const line of [LINES[0], LINES[15], LINES[16]]) notReached(line, "setup-did-not-hold");
  else {
    record("service-stopped-known-1", m1.frame);
    const member = memberOf(m1.frame);
    const text = JSON.stringify(m1.frame.result);
    grade(LINES[0], isKnown(member, 1) && !text.includes(SEAT) && !text.includes(LABEL) && !text.includes("held:") && !text.includes(LIFECYCLE), { ...facts(m1.frame), named: text.includes(SEAT), heldId: text.includes("held:") });
    const before = snapshot(m1.setup.seatRoot);
    const again = ask(m1.setup, { op: "service" });
    const afterRead = snapshot(m1.setup.seatRoot);
    grade(LINES[16], again?.ok === true && before === afterRead, { sameTree: before === afterRead, availability: String(again?.result?.availability ?? "absent") });
    if (controlFacts === undefined) notReached(LINES[15], "control-did-not-hold");
    else grade(LINES[15], JSON.stringify(m1.frame.result?.agents) === controlFacts.agents && JSON.stringify(m1.frame.result?.lines) === controlFacts.lines, facts(m1.frame));
  }

  const grid: Array<[Line, Case, (member: Member) => boolean]> = [
    [LINES[1], { registrations: [A], seats: [held(), held()] }, (m) => isKnown(m, 1)],
    [LINES[2], { registrations: [A], seats: [held(OTHER_INSTANCE, "stoppedportraitlifecycleuid2")] }, (m) => isKnown(m, 0)],
    [LINES[3], { registrations: [A, { space: "space-b" }], seats: [held(OTHER_INSTANCE, "stoppedportraitlifecycleuid2")] }, (m) => isUnknown(m)],
    [LINES[4], { registrations: [A], seats: [held(), { child: "gone", unreadable: true }] }, (m) => isUnknown(m)],
    [LINES[5], { registrations: [A], seats: [{ child: "gone", unreadable: true }] }, (m) => isUnknown(m)],
    [LINES[6], { registrations: [A, { space: "space-b", instanceId: INSTANCE, title: "Beta" }], seats: [held()] }, (m) => isUnknown(m)],
    [LINES[7], { registrations: [A], seats: [{ child: "gone", hold: { state: "ended", instanceId: INSTANCE } }] }, (m) => isKnown(m, 0)],
    [LINES[8], { registrations: [A], seats: [{ child: "gone", hold: { state: "held", instanceId: INSTANCE } }] }, (m) => isKnown(m, 0)],
    [LINES[10], { registrations: [A], seats: [held()], extraEnv: { COTAL_SEAT_ROOT: "/var/empty/not-the-managers-root" } }, (m) => isUnknown(m)],
    [LINES[11], { registrations: [A], seats: [held()], filler: MAX_HELD_AGENTS }, (m) => isUnknown(m)],
    [LINES[12], { registrations: [A], seats: [{ child: "live", hold: { state: "held", instanceId: INSTANCE }, padHold: 70 * 1024 }] }, (m) => isUnknown(m)],
  ];
  const outcomes = new Map<Line, Frame>();
  for (const [index, [line, testCase, check]] of grid.entries()) {
    const got = portrait(`grid-${index}`, testCase);
    if (!got) { notReached(line, "setup-did-not-hold"); continue; }
    outcomes.set(line, got.frame);
    grade(line, check(memberOf(got.frame)), facts(got.frame));
  }

  // M10: an unknown member is its state and nothing else, and nothing in the whole reply carries the seat's name or a held id.
  const unreadReply = outcomes.get(LINES[5]);
  if (unreadReply) record("service-stopped-unknown", unreadReply);
  if (!unreadReply) notReached(LINES[9], "no-unknown-reply-to-read");
  else {
    const member = memberOf(unreadReply);
    const text = JSON.stringify(unreadReply);
    grade(LINES[9], isUnknown(member) && !text.includes(SEAT) && !text.includes("held:"), { member: kind(member), keys: Object.keys(member ?? {}).length, named: text.includes(SEAT), heldId: text.includes("held:") });
  }

  // M14 and M15: a hold file that blocks a read (a FIFO with no writer). The member is unknown inside the bound, and a Stop preview on the same home is answered meanwhile.
  const slow = place("slow", { registrations: [A], seats: [{ child: "live", fifoHold: true }] });
  if (!slow.installed) { notReached(LINES[13], "setup-did-not-hold"); notReached(LINES[14], "setup-did-not-hold"); }
  else {
    const reading = askAsync(slow, { op: "service" }, 15_000);
    await new Promise((resolve) => setTimeout(resolve, 600));
    const preview = await askAsync(slow, { op: "stop" }, 15_000);
    const slowReply = await reading;
    // The 8 s here is a wall-clock cut with slack: it shows the member is unknown and the reply came back well inside it, and it does not measure the 2 s timer of the read.
    grade(LINES[13], isUnknown(memberOf(slowReply.frame)) && slowReply.ms !== undefined && slowReply.ms < 8_000, { member: kind(memberOf(slowReply.frame)), answeredWithinBound: slowReply.ms !== undefined && slowReply.ms < 8_000 });
    // One request is one process here, so this shows the portrait read holds no lock a Stop needs; it does not show one event loop serving both.
    grade(LINES[14], preview.frame?.ok === true && preview.frame.result?.state === "needs-confirm" && preview.ms !== undefined && preview.ms < 8_000, { state: String(preview.frame?.result?.state ?? "absent"), answeredWithinBound: preview.ms !== undefined && preview.ms < 8_000 });
  }
  // M18: the space's own Manager identity names another instance than its cleanup record, so the registration is stale and the held seat cannot be attributed. The identity file
  // holds five key pairs; the cell generates them itself with the product's own newIdentity, writes them only into this disposable home, and they are discarded with it.
  // No key is read from anywhere, printed, or kept, and no real Manager, seat or account is touched.
  const stale = place("stale-identity", { registrations: [A], seats: [held()] });
  if (!stale.installed) notReached(LINES[17], "setup-did-not-hold");
  else {
    const managerRoot = join(stale.home, "daemon", spaceSegment(A.space), "manager", ".cotal");
    ready(join(stale.home, "daemon", spaceSegment(A.space), "manager")); ready(managerRoot);
    const identities = Object.fromEntries(["supervisor", "executor", "serve", "goalWriter", "sessionLedger"].map((role) => [role, newIdentity()]));
    writeFileSync(join(managerRoot, `remote-manager.${spaceKey(A.space)}.json`), `${JSON.stringify({ v: 1, space: A.space, instanceId: OTHER_INSTANCE, lifecycleUid: lifecycleOf(900), identities })}\n`, { mode: 0o600 });
    const reply = ask(stale, { op: "service" });
    console.log("INFO m18 keys generated by the cell, discarded with the home");
    grade(LINES[17], reply?.result?.availability === "stopped" && isUnknown(memberOf(reply)), facts(reply));
  }

  // T4: every cell is graded only where the same request on a home with no held seat reached its action exactly once.
  const bare = place("bare", { registrations: [A], seats: [held()] });
  if (!bare.installed) notReached(LINES[18], "setup-did-not-hold");
  else {
    const before = operations(bare).length;
    const reply = ask(bare, { op: "restart" });
    record("restart-bare-held", reply);
    const steps = operations(bare).slice(before);
    grade(LINES[18], reply?.ok === true && reply.result?.state === "needs-confirm" && !steps.includes("restart"), { state: String(reply?.result?.state ?? "absent"), restarted: steps.includes("restart") });
  }
  const replies = new Map<string, [Frame | undefined, Frame | undefined]>();
  for (const [op, line, action, outcome] of [["restart", LINES[19], "restart", "restarted"], ["remove-service", LINES[20], "disable", "removed"], ["stop", LINES[21], "stop", "stopped"]] as const) {
    const run = (withSeat: boolean): { frame: Frame | undefined; actions: number; installed: boolean } => {
      const setup = place(`${op}-${withSeat ? "held" : "free"}`, { registrations: [A], seats: withSeat ? [held()] : [] });
      if (!setup.installed) return { frame: undefined, actions: 0, installed: false };
      const before = operations(setup).length;
      const frame = ask(setup, { op, confirm: true, agents: [] });
      return { frame, actions: operations(setup).slice(before).filter((step) => step === action).length, installed: true };
    };
    const free = run(false), withSeat = run(true);
    const controlOnce = free.installed && free.frame?.ok === true && free.frame.result?.state === outcome && free.actions === 1;
    if (!withSeat.installed || !controlOnce) { notReached(line, withSeat.installed ? "the-control-without-a-held-seat-did-not-reach-its-action-once" : "setup-did-not-hold"); continue; }
    grade(line, withSeat.frame?.ok === true && withSeat.frame.result?.state === outcome && withSeat.actions === 1, { state: String(withSeat.frame?.result?.state ?? "absent"), actions: withSeat.actions });
    replies.set(op, [free.frame, withSeat.frame]);
  }
  if (replies.size === 0) notReached(LINES[22], "no-control-reached-its-action");
  else {
    // The unit name is a hash of the daemon home's path (daemonUnitName), and the two setups sit in different folders, so it is left out of the comparison.
    const withoutUnit = (frame: Frame | undefined): string => JSON.stringify({ ...(frame?.result ?? {}), unit: undefined });
    const differing = [...replies].filter(([, [free, withSeat]]) => withoutUnit(free) !== withoutUnit(withSeat)).map(([op]) => op);
    grade(LINES[22], differing.length === 0, { compared: replies.size, differing: differing.join("+") || "none" });
  }

  // The no-held fast path: a bare remove with no managed agent removes in one step (manageDesktopService). A held seat, and a held state that could not be read,
  // take the confirmation path instead; a home with no held seat keeps the one step. Each is graded only where its own control removed in one step.
  const bareRemove = (name: string, testCase: Case): { frame: Frame | undefined; removed: boolean } | undefined => {
    const setup = place(name, testCase);
    if (!setup.installed) return undefined;
    const before = operations(setup).length;
    const frame = ask(setup, { op: "remove-service" });
    return { frame, removed: operations(setup).slice(before).includes("disable") };
  };
  const oneStepRemove = bareRemove("bare-remove-free", { registrations: [A], seats: [] });
  const oneStep = oneStepRemove !== undefined && oneStepRemove.frame?.ok === true && oneStepRemove.frame.result?.state === "removed" && oneStepRemove.removed;
  if (oneStepRemove === undefined) notReached(LINES[25], "setup-did-not-hold");
  else grade(LINES[25], oneStep, { state: String(oneStepRemove.frame?.result?.state ?? "absent"), removed: oneStepRemove.removed });
  for (const [line, name, testCase] of [
    [LINES[23], "bare-remove-held", { registrations: [A], seats: [held()] }],
    [LINES[24], "bare-remove-unread", { registrations: [A], seats: [{ child: "gone", unreadable: true }] }],
  ] as [Line, string, Case][]) {
    if (!oneStep) { notReached(line, "the-control-without-a-held-seat-did-not-remove-in-one-step"); continue; }
    const got = bareRemove(name, testCase);
    if (got === undefined) { notReached(line, "setup-did-not-hold"); continue; }
    if (line === LINES[23]) record("remove-service-bare-held", got.frame);
    grade(line, got.frame?.ok === true && got.frame.result?.state === "needs-confirm" && !got.removed, { state: String(got.frame?.result?.state ?? "absent"), removed: got.removed });
  }
  const bareStop = place("bare-stop", { registrations: [A], seats: [held()] });
  if (!bareStop.installed) notReached(LINES[26], "setup-did-not-hold");
  else {
    const before = operations(bareStop).length;
    const reply = ask(bareStop, { op: "stop" });
    const stopped = operations(bareStop).slice(before).includes("stop");
    if (reply?.ok !== true) notReached(LINES[26], "the-bare-stop-was-refused-and-not-asked");
    else grade(LINES[26], reply.result?.state === "needs-confirm" && !stopped, { state: String(reply.result?.state ?? "absent"), stopped });
  }

  // The bound. M19 and M20 are the two sides of MAX_HELD_AGENTS; the measuring step prints, for the 120-record read, the milliseconds the whole bridge request took
  // (a node start included, so it is a ceiling for the read's own 2 s timer and not a measurement of it) and the bytes of the custody files the read had to open.
  const bytesOf = (root: string): number => readdirSync(root).reduce((total, entry) => total + readdirSync(join(root, entry)).reduce((sum, file) => sum + lstatSync(join(root, entry, file)).size, 0), 0);
  const filesOf = (root: string): number => readdirSync(root).reduce((total, entry) => total + readdirSync(join(root, entry)).length, 0);
  const manySeats = (count: number, first = 0): Held[] => Array.from({ length: count }, (_, n) => held(INSTANCE, lifecycleOf(first + n)));
  const full = place("held-max", { registrations: [A], seats: manySeats(MAX_HELD_AGENTS) });
  if (!full.installed) notReached(LINES[27], "setup-did-not-hold");
  else {
    const loadBefore = loadavg()[0]!;
    const started = Date.now();
    const reply = ask(full, { op: "service" });
    const ms = Date.now() - started;
    record("service-stopped-known-max", reply);
    // The load is the machine's 1-minute load average and its core count, read before and after the request, so a receipt says how loaded the run was; the figures are numbers only.
    console.log(`INFO measure records=${MAX_HELD_AGENTS} ms=${ms} bytes=${bytesOf(full.seatRoot)} files=${filesOf(full.seatRoot)} load1-before=${loadBefore.toFixed(2)} load1-after=${loadavg()[0]!.toFixed(2)} cores=${cpus().length}`);
    grade(LINES[27], reply?.result?.availability === "stopped" && isKnown(memberOf(reply), MAX_HELD_AGENTS), facts(reply));
    // A PROXY for the read's I/O, since the read does not exist at main: the same file work it would do over these 120 records, in this process, with fs.promises: one stat and one bounded read
    // (at most 64 KiB) of each record and of each hold file. It is not the product's read and not its 2 s timer; it shows what the file work costs on this machine at this load. Five passes, the
    // slowest printed, so one cold pass does not hide behind a warm one.
    const passes: number[] = [];
    for (let pass = 0; pass < 5; pass++) {
      const begun = Date.now();
      let read = 0;
      for (const entry of readdirSync(full.seatRoot)) {
        for (const file of ["record.json", "hold.json"]) {
          const handle = await fsp.open(join(full.seatRoot, entry, file), "r");
          try { const info = await handle.stat(); const buffer = Buffer.alloc(Math.min(info.size, 64 * 1024)); read += (await handle.read(buffer, 0, buffer.length, 0)).bytesRead; } finally { await handle.close(); }
        }
      }
      passes.push(Date.now() - begun);
      if (pass === 0) console.log(`INFO proxy-read records=${MAX_HELD_AGENTS} bytes-read=${read}`);
    }
    console.log(`INFO proxy-read passes-ms=${passes.join(",")} slowest-ms=${Math.max(...passes)} limit-ms=2000 load1=${loadavg()[0]!.toFixed(2)} cores=${cpus().length}`);
  }
  // Two spaces, each with its own registration, holding one more seat than the bound in total. The records cap is read first and also reads unknown here: the cell
  // shows that no lower count is ever shown, not which of the two bounds fired.
  const B: Registration = { space: "space-b", instanceId: OTHER_INSTANCE, title: "Beta" };
  const across = portrait("held-across", { registrations: [A, B], seats: [...manySeats(MAX_HELD_AGENTS - 59, 0), ...Array.from({ length: 60 }, (_, n) => held(OTHER_INSTANCE, lifecycleOf(500 + n)))] });
  if (!across) notReached(LINES[28], "setup-did-not-hold");
  else grade(LINES[28], isUnknown(memberOf(across.frame)), facts(across.frame));

  // The other two guards of the bare path, each beside a held state that could not be read: Stop always asks, and Restart asks when it is not confirmed.
  for (const [line, op, action] of [[LINES[29], "stop", "stop"], [LINES[30], "restart", "restart"]] as const) {
    const setup = place(`bare-${op}-unread`, { registrations: [A], seats: [{ child: "gone", unreadable: true }] });
    if (!setup.installed) { notReached(line, "setup-did-not-hold"); continue; }
    const before = operations(setup).length;
    const reply = ask(setup, { op });
    const acted = operations(setup).slice(before).includes(action);
    if (reply?.ok !== true) notReached(line, "the-bare-request-was-refused-and-not-asked");
    else grade(line, reply.result?.state === "needs-confirm" && !acted, { state: String(reply.result?.state ?? "absent"), acted });
  }
}

/** R1: every recorded answer is the closed copy, and no string this suite wrote that names a seat, space, lifecycle, instance or path is in it. */
function recordings(): void {
  const line = LINES[LINES.length - 1];
  if (recorded.length !== 6) { notReached(line, `recorded-${recorded.length}-of-6`); return; }
  const forbidden = [SEAT, LABEL, TITLE, "space-a", "space-b", LIFECYCLE, "stoppedportraitlifecycle", INSTANCE, OTHER_INSTANCE, scratch, runtime, "/home/", "/tmp/"];
  const named = recorded.filter((r) => forbidden.some((value) => r.text.includes(value))).map((r) => r.label);
  const dropped = recorded.reduce((total, r) => total + r.dropped, 0);
  grade(line, named.length === 0 && dropped === 0, { recorded: recorded.length, dropped, named: named.join("+") || "none" });
}

async function runningCommand(setup: Setup, args: string[], input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [bridge, "daemon", ...args, "--daemon-home", setup.home], {
      cwd: setup.cotalHome, env: setup.env, stdio: ["pipe", "pipe", "ignore"], timeout: 15_000,
    });
    let stdout = "";
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.once("error", reject);
    child.once("close", code => code === 0 ? resolve(stdout) : reject(new Error(`fixture command exited ${code}`)));
    child.stdin.end(input);
  });
}

async function runningFixture(setup: Setup, use: () => Promise<void>): Promise<void> {
  assert.equal(setup.installed, true);
  const paths = daemonPathsFor(setup.home, setup.env);
  assert.ok(paths.socket.startsWith(runtime + "/"));
  ready(paths.parent!); ready(paths.dir!);
  writeFileSync(paths.lock, JSON.stringify({ v: 1, pid: process.pid, start: processBirth(process.pid), startedAt: new Date().toISOString() }), { mode: 0o600 });
  const server = createServer(socket => {
    let buffer = "";
    socket.on("data", chunk => {
      buffer += chunk.toString();
      if (!buffer.includes("\n")) return;
      const request = JSON.parse(buffer.split("\n")[0]!);
      socket.end(JSON.stringify({ v: 1, id: request.id, ok: true, result: {
        state: "ready", protocol: 1, version: "0.223.0", pid: process.pid, startedAt: "2026-12-23T00:00:00Z", uptimeMs: 1,
        managers: [{ space: "another-space", state: "running", restarts: 0 }], agents: [A.space, "another-space"].map(space => ({ space, state: "read", observedAt: "2026-12-23T00:00:00Z", agents: [] })),
      } }) + "\n");
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(paths.socket, resolve); });
  chmodSync(paths.socket, 0o600);
  try { await use(); }
  finally { await new Promise<void>(resolve => server.close(() => resolve())); }
}

async function runningCases(): Promise<void> {
  for (const count of [0, 1, 2, null]) {
    const seats = count === null ? [{ child: "live", unreadable: true } as const]
      : Array.from({ length: count }, (_, n) => held(INSTANCE, lifecycleOf(n)));
    const label = count === null ? "unknown" : `known-${count}`;
    const setup = place(`running-${label}`, { registrations: [A], seats });
    await runningFixture(setup, async () => {
      const ask = async (op: string) => frameOf(await runningCommand(setup, ["desktop"], JSON.stringify({ op }) + "\n"));
      const expected = count === null ? { state: "unknown" } : { state: "known", count };
      const frame = await ask("service");
      assert.equal(frame?.result?.availability, "running");
      assert.deepEqual(frame?.result?.heldAgents, expected);
      assert.deepEqual(frame?.result?.agents, []);
      assert.deepEqual(frame?.result?.lines, []);
      assert.equal(JSON.stringify(frame).includes(LIFECYCLE) || JSON.stringify(frame).includes(SEAT) || JSON.stringify(frame).includes(setup.seatRoot), false);
      const json = JSON.parse(await runningCommand(setup, ["status", "--json"]));
      assert.deepEqual(json.result.heldAgents, expected);
      const text = await runningCommand(setup, ["status", "--plain"]);
      assert.equal(text.split("No agents listed.").length - 1, count === 0 ? 0 : 2);
      assert.equal(text.split("No agents running.").length - 1, count === 0 ? 2 : 0);
      const note = count === 1 ? "1 agent is running, but Cotal isn’t managing it right now."
        : "2 agents are running, but Cotal isn’t managing them right now.";
      assert.equal(text.split(note).length - 1, count === 1 || count === 2 ? 1 : 0);
      // The agents are in the first space. Asked for the other one, the count stays and is named as the whole computer's.
      const other = ["status", "--space", "another-space"];
      const otherJson = JSON.parse(await runningCommand(setup, [...other, "--json"]));
      assert.deepEqual(otherJson.result.agents.map((row: { space: string }) => row.space), ["another-space"]);
      assert.deepEqual(otherJson.result.heldAgents, expected);
      const otherText = await runningCommand(setup, [...other, "--plain"]);
      const title = "Agents without a Manager (all spaces on this computer)";
      for (const shown of [text, otherText]) assert.equal(shown.split(title).length - 1, count === 1 || count === 2 ? 1 : 0);
      assert.equal(otherText.split(note).length - 1, count === 1 || count === 2 ? 1 : 0);
      const stop = await ask("stop");
      assert.deepEqual(stop?.result?.heldAgents, expected);
      assert.equal(stop?.result?.state, "needs-confirm");
      if (count !== 0) {
        const before = operations(setup).length;
        assert.equal((await ask("remove-service"))?.result?.state, "needs-confirm");
        assert.ok(!operations(setup).slice(before).some(op => ["stop", "disable"].includes(op)));
      }
    });
    console.log(`PASS running ${label}: service, CLI text/JSON, and confirmation`);
  }
  console.log("running-portrait-held-seat: 4 passed, 0 failed");
}

try { await cases(); recordings(); await runningCases(); }
catch (error) { console.log(`FATAL ${error instanceof Error ? error.name : "error"}`); process.exitCode = 1; }
finally {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(runtime, { recursive: true, force: true });
}

let passed = 0, failed = 0, unreached = 0;
for (const line of LINES) {
  const value = graded.get(line);
  if (value === undefined) { unreached++; console.log(`NOT REACHED ${line} (${reasons.get(line) ?? "no-grade"})`); } else if (value) passed++; else failed++;
}
console.log(`stopped-portrait-held-seat: ${passed} passed, ${failed} failed, ${unreached} not reached`);
if (!process.exitCode) process.exitCode = failed === 0 && unreached === 0 ? 0 : 1;
