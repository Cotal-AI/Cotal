/**
 * The Manager's crash decision for a Claude Code seat, and the connector's launch refusal behind it.
 *
 * No shipped runtime proves a crashed seat's local work ended, so no person gets a crash restart
 * today: the Manager refuses one without that proof. This suite reaches the restart path over a
 * stand-in handle that claims it, with no real program: each launch is built by the real Claude Code
 * connector (its pinned session, its reopen checks) and "runs" as a control socket that answers the
 * session the launch pinned. The checks are the Manager's choice and the connector's refusal, not a
 * running Claude.
 *
 *  0. control: a crash with the seat's transcript present is relaunched once, continuing the pinned
 *     session by its transcript;
 *  1. a crash after the state file was rewritten to another session is not relaunched, and the seat
 *     is retired;
 *  2. a crash whose transcript is gone is not relaunched as a new conversation, and the seat is
 *     retired;
 *  3. a crash before any transcript was recorded is not relaunched as an empty conversation, and the
 *     seat is retired;
 *  4. a crash whose project folder became writable by its group is refused with the reason of the
 *     Manager's own rule for local folders, here that it could not prove whose group that is.
 *
 * Run: pnpm smoke:manager-claude-crash-recovery
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registry, SpawnRefused, type AgentHandle, type AttachSession, type Connector, type CotalConfig, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { startControlServer, type MeshAgent } from "@cotal-ai/connector-core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { Manager } from "../src/manager.js";
import "../../../extensions/connector-claude-code/dist/index.js";

if (process.platform !== "linux") skipSuite("the Claude Code project store this suite reads is pinned on Linux");

let passed = 0, failed = 0;
const check = (label: string, condition: boolean, detail?: unknown): void => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
  if (condition) passed++; else failed++;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// The Manager's crash path runs detached from the suite's awaits; an error there fails a check
// instead of ending the run before its summary.
const stray: string[] = [];
process.on("uncaughtException", (error) => { stray.push(error.stack ?? String(error)); });
process.on("unhandledRejection", (error) => { stray.push(error instanceof Error ? error.stack ?? error.message : String(error)); });

// The folders above the project decide too, so a private TMPDIR of the runner must not be one of them.
const root = realpathSync(mkdtempSync(join(process.platform === "linux" ? "/tmp" : tmpdir(), "cotal-claude-crash-")));
const home = join(root, "home"), profile = join(root, "profile");
for (const dir of [home, profile]) mkdirSync(dir, { recursive: true, mode: 0o700 });
writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal-home"), TMPDIR: join(root, "tmp") });
mkdirSync(join(root, "tmp"), { mode: 0o700 });
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];
const projectDir = join(profile, "projects", root.replace(/[^A-Za-z0-9]/g, "-"));
mkdirSync(projectDir, { recursive: true, mode: 0o700 });

// Every launch the Manager builds goes through the real Claude Code connector; this records them.
const claude = registry.resolve<Connector>("connector", "claude");
const realBuild = (claude.buildManagedLaunch ?? claude.buildLaunch).bind(claude);
const built: Array<{ name: string; opts: LaunchOpts; spec?: LaunchSpec; refused?: string }> = [];
claude.buildManagedLaunch = async (opts: LaunchOpts): Promise<LaunchSpec> => {
  try {
    const spec = await realBuild(opts);
    built.push({ name: opts.name, opts, spec });
    return { ...spec, command: "true", args: [] };
  } catch (error) {
    built.push({ name: opts.name, opts, refused: (error as Error).message });
    throw error;
  }
};
(claude as { requires?: string[] }).requires = [];

interface CrashHandle extends AgentHandle { crash(): void }
const servers: Array<ReturnType<typeof startControlServer>> = [];
/** A stand-in seat: its control socket answers the session its launch pinned, read from the state
 *  file the connector wrote before start. It claims its work ended when it stops; no program runs. */
const makeHandle = (name: string, spec: LaunchSpec): CrashHandle => {
  let running = true;
  const exits = new Set<() => void>();
  let pinned: string | undefined;
  try { pinned = (JSON.parse(readFileSync(spec.sessionStatePath ?? "", "utf8")) as { sessionId?: string }).sessionId; } catch { pinned = undefined; }
  const server = spec.control ? startControlServer({} as unknown as MeshAgent, spec.control, async () => ({}), { onSession: () => pinned }) : undefined;
  if (server) servers.push(server);
  const session: AttachSession = {
    cols: 80, rows: 24, backlog: () => Buffer.alloc(0), onData: () => () => {},
    onExit: (fn) => { if (!running) { queueMicrotask(fn); return () => {}; } exits.add(fn); return () => exits.delete(fn); },
    write: () => {}, resize: () => {},
  };
  const end = (): void => { if (!running) return; running = false; server?.close(); for (const fn of [...exits]) fn(); };
  return {
    name, kind: "fake", status: () => (running ? "running" : "exited"), stop: end,
    waitForExit: async () => {},
    waitForWorkExit: async () => { assert.equal(running, false); },
    interrupt: () => {}, attach: () => session, crash: end,
  };
};

const manager = new Manager({ space: "smoke", workspaceRoot: root, runtime: "pty" });
const handles = new Map<string, CrashHandle>();
(manager as unknown as { runtime: { kind: string; spawn(name: string, spec: LaunchSpec): AgentHandle } }).runtime = {
  kind: "fake",
  spawn: (name, spec) => { const handle = makeHandle(name, spec); handles.set(name, handle); return handle; },
};
(manager as unknown as { ep: unknown }).ep = { ref: () => ({ id: "manager" }), getRoster: () => [], on: () => {}, off: () => {} };
// The fields every launch of this Manager carries, its rule for a folder the connector trusts included.
const hostFields = (manager as unknown as { hostLaunchFields(config: CotalConfig, agent: string, share: undefined, harness: object): Partial<LaunchOpts> }).hostLaunchFields({}, "claude", undefined, {});
type Row = { name: string; restart?: { sessionStatePath?: string; recovering: boolean } };
const agents = (manager as unknown as { agents: Map<string, Row> }).agents;

/** Launch a seat the way the Manager's first spawn does, then arm it as a proved Claude Code seat. */
const seat = async (name: string): Promise<{ pinned: string; statePath: string }> => {
  // The seat's id is its wire token, which allows no '-'; its name is what the Manager files it under.
  const id = name.replace(/[^A-Za-z0-9]/g, "_");
  const opts: LaunchOpts = { ...hostFields, space: "smoke", name, id, lifecycleUid: randomUUID().replace(/-/g, ""), workspaceRoot: root, cwd: root, events: false };
  const spec = await claude.buildManagedLaunch!(opts);
  const handle = await (manager as unknown as { spawnCustodied(r: unknown, n: string, s: LaunchSpec, c: string, x: undefined, connector: string): Promise<CrashHandle> })
    .spawnCustodied((manager as unknown as { runtime: unknown }).runtime, name, spec, root, undefined, "claude");
  const statePath = spec.sessionStatePath ?? "";
  const pinned = (JSON.parse(readFileSync(statePath, "utf8")) as { sessionId: string }).sessionId;
  const row = {
    name, agent: "claude", id, lifecycleUid: opts.lifecycleUid, spawner: "manager", startedAt: Date.now(), handle, control: spec.control,
    launch: { source: { kind: "persona", ref: name, configPath: join(root, `${name}.md`), configSha256: "x" }, cwd: root, allowSubscribe: ["general"], events: false },
    restart: { opts, sessionStatePath: spec.sessionStatePath, crashes: [] as number[], recovering: false, armed: false },
  };
  writeFileSync(row.launch.source.configPath, `---\nname: ${name}\n---\n`);
  agents.set(name, row as unknown as Row);
  await (manager as unknown as { armSessionRecovery(a: unknown): Promise<void> }).armSessionRecovery(row);
  (manager as unknown as { watchExit(a: unknown): void }).watchExit(row);
  return { pinned, statePath };
};
const transcriptOf = (id: string): string => join(projectDir, `${id}.jsonl`);
const writeTranscript = (id: string): void =>
  writeFileSync(transcriptOf(id), `${JSON.stringify({ type: "user", sessionId: id, cwd: root, message: { role: "user", content: "work" } })}\n`, { mode: 0o600 });
const launchesOf = (name: string) => built.filter((b) => b.name === name);
const crash = (name: string): void => {
  const handle = handles.get(name);
  assert.ok(handle, `no stand-in handle for ${name}`);
  handle.crash();
};
/** Wait until the crash is decided: the seat retired, or a relaunch built and recovered. */
const settle = async (name: string): Promise<void> => {
  for (const end = Date.now() + 15_000; Date.now() < end; await wait(20)) {
    const row = agents.get(name);
    const relaunched = launchesOf(name).length > 1 && launchesOf(name).at(-1)?.spec !== undefined;
    if (!row || (relaunched && row.restart?.recovering === false)) return;
  }
};

try {
  // 0. control
  const control = await seat("crash-control");
  writeTranscript(control.pinned);
  crash("crash-control");
  await settle("crash-control");
  const relaunch = launchesOf("crash-control")[1];
  const controlRow = agents.get("crash-control");
  check("0. control: a crash with the transcript present is relaunched once, continuing the pinned session by its transcript, and the seat stays managed (Manager decision and connector launch over a stand-in handle)",
    launchesOf("crash-control").length === 2 && relaunch?.opts.continueSession === control.pinned && relaunch.spec !== undefined &&
      controlRow !== undefined && controlRow.restart?.recovering === false && handles.get("crash-control")?.status() === "running",
    { launches: launchesOf("crash-control").map((b) => ({ continueSession: b.opts.continueSession, refused: b.refused })) });

  // 1. the state file rewritten to another session
  const rewritten = await seat("crash-rewritten");
  writeTranscript(rewritten.pinned);
  writeFileSync(rewritten.statePath, `${JSON.stringify({ version: 1, sessionId: randomUUID(), status: "running" })}\n`, { mode: 0o600 });
  crash("crash-rewritten");
  await settle("crash-rewritten");
  check("1. a crash after the state file names another session is not relaunched, and the seat is retired (Manager decision over a stand-in handle)",
    launchesOf("crash-rewritten").length === 1 && !agents.has("crash-rewritten"), { launches: launchesOf("crash-rewritten").length, kept: agents.has("crash-rewritten") });

  // 2. the transcript gone
  const gone = await seat("crash-gone");
  writeTranscript(gone.pinned);
  rmSync(transcriptOf(gone.pinned), { force: true });
  crash("crash-gone");
  await settle("crash-gone");
  const goneLaunches = launchesOf("crash-gone");
  check("2. a crash whose transcript is gone is not relaunched as a new conversation, and the seat is retired (connector launch refusal over a stand-in handle)",
    goneLaunches.length === 2 && goneLaunches[1]?.spec === undefined && goneLaunches[1]?.refused?.includes(gone.pinned) === true && !agents.has("crash-gone"),
    { launches: goneLaunches.map((b) => ({ continueSession: b.opts.continueSession, args: b.spec?.args, refused: b.refused })) });

  // 3. no transcript ever recorded
  const early = await seat("crash-early");
  crash("crash-early");
  await settle("crash-early");
  const earlyLaunches = launchesOf("crash-early");
  check("3. a crash before any transcript was recorded is not relaunched as an empty conversation, and the seat is retired (connector launch refusal over a stand-in handle)",
    earlyLaunches.length === 2 && earlyLaunches[1]?.spec === undefined && earlyLaunches[1]?.refused?.includes(early.pinned) === true && !agents.has("crash-early"),
    { launches: earlyLaunches.map((b) => ({ continueSession: b.opts.continueSession, args: b.spec?.args, refused: b.refused })) });

  // 4. the project folder open to its group, where others may search the folders above it, on a host whose accounts the Manager cannot read
  const open = await seat("crash-open");
  writeTranscript(open.pinned);
  const tools = join(root, "tools"), path = process.env.PATH;
  mkdirSync(tools, { mode: 0o700 });
  writeFileSync(join(tools, "getent"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  process.env.PATH = `${tools}:${path}`;
  const above = [root, profile, join(profile, "projects")];
  for (const dir of above) chmodSync(dir, 0o755);
  chmodSync(projectDir, 0o775);
  crash("crash-open");
  await settle("crash-open");
  chmodSync(projectDir, 0o700);
  for (const dir of above) chmodSync(dir, 0o700);
  process.env.PATH = path;
  const openLaunches = launchesOf("crash-open");
  check("4. a crash whose project folder its group can write is not relaunched where the Manager's own rule refuses it, and the refusal carries that rule's reason (connector launch refusal over a stand-in handle)",
    openLaunches.length === 2 && /the project folder is group-writable and the private-group proof is unavailable: (getent passwd failed|\/etc\/nsswitch\.conf)/.test(openLaunches[1]?.refused ?? "") && !agents.has("crash-open"),
    { launches: openLaunches.map((b) => ({ continueSession: b.opts.continueSession, args: b.spec?.args, refused: b.refused })) });

  const recoveringDuringCut = await seat("crash-cut");
  writeTranscript(recoveringDuringCut.pinned);
  const spawn = manager["spawnCustodied"];
  const reserve = manager["reserveCustody"], recordCustody = manager["recordSlotCustody"];
  const custody = manager["seatCustody"], restore = custody.restoreRefusedCustody;
  const predecessorRef = { kind: "fake", id: "old-custody" };
  const replacementRef = { kind: "fake", id: "new-custody" };
  Object.assign(handles.get("crash-cut")!, { reference: predecessorRef });
  let slot = predecessorRef;
  manager["reserveCustody"] = () => replacementRef;
  manager["recordSlotCustody"] = async (_seat, ref) => { slot = ref; };
  custody.restoreRefusedCustody = async (_seat, reserved, previous) => {
    assert.equal(slot, reserved);
    assert.equal(previous, predecessorRef);
    slot = predecessorRef;
  };
  manager["spawnCustodied"] = async () => {
    manager["maintenanceState"] = "preserving";
    throw new SpawnRefused("fixture closed placement while retaining the connector");
  };
  try {
    crash("crash-cut");
    await settle("crash-cut");
    check("a preservation fence leaves the predecessor in the preservation inventory",
      launchesOf("crash-cut").length === 2 && agents.has("crash-cut") && existsSync(recoveringDuringCut.statePath) && slot === predecessorRef);
  } finally {
    manager["spawnCustodied"] = spawn;
    manager["reserveCustody"] = reserve;
    manager["recordSlotCustody"] = recordCustody;
    custody.restoreRefusedCustody = restore;
    manager["maintenanceState"] = "active";
  }

  const stopped = await seat("crash-stopping");
  writeTranscript(stopped.pinned);
  const build = claude.buildManagedLaunch!;
  let reservations = 0;
  manager["reserveCustody"] = () => { reservations++; return undefined; };
  claude.buildManagedLaunch = async opts => {
    const spec = await build(opts);
    if (opts.continueSession === stopped.pinned) {
      manager["leaseStopping"] = true;
      manager["config"].shutdownReadiness.abort();
    }
    return spec;
  };
  try {
    crash("crash-stopping");
    await settle("crash-stopping");
    check("stop during continuation preparation keeps the predecessor without reserving or launching a replacement",
      launchesOf("crash-stopping").length === 2 && reservations === 0 && agents.has("crash-stopping") && existsSync(stopped.statePath));
  } finally {
    manager["reserveCustody"] = reserve;
    claude.buildManagedLaunch = build;
  }
} catch (error) {
  check(`scenario threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  if (stray.length > 0) check(`the Manager's crash path threw: ${stray.join("\n")}`, false);
  for (const server of servers) try { server.close(); } catch { /* already closed */ }
  rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 7;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`claude-crash-recovery.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
