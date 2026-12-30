/**
 * A Claude Code seat whose session start comes late, or never, stays up and attachable, and is only
 * refused sleep until its session is proved. So does a seat that opens at Claude's session picker,
 * through `--opt resume=` or `--opt continue=`, while the person takes their time to pick. The suite
 * tells each held seat when to start (a `go-<name>` file the scripted claude waits for), so the order
 * of the checks never depends on the clock.
 *
 * Claude can sit at a screen between starting the seat's MCP server, which joins the mesh, and firing
 * SessionStart: a question about the folder, a login screen. The person attaches and answers it. The
 * Manager must not stop such a seat for not proving its session in time.
 *
 * Live: a JWT-auth scratch broker, the delivery daemon, the real Manager on its pty runtime and the
 * real Claude Code connector, whose launch runs a scripted `claude`
 * (claude-session-proof-seat.mjs) under a private HOME. That script answers the channels gate,
 * starts the real `cotal` MCP server from the launch's --mcp-config and fires SessionStart through
 * the plugin's real hook relay after 60 s, or never.
 *
 * Run: pnpm smoke:manager-claude-session-proof
 */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEV_OWNER, createSpaceAuth, invokeCommand, mintCreds, newIdentity, registry, resolveService, setupSpaceStreams, standaloneConnectOpts, type Connector, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { controlEndpoint } from "@cotal-ai/connector-core";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { authDir, saveSpaceAuth, workspaceSecretStore } from "@cotal-ai/workspace";
import { mintControlInstrument } from "../../../packages/workspace/src/connect.js";
import { connect } from "@nats-io/transport-node";
import { Manager } from "../dist/index.js";
import { checkSeatRecordLaunch, readReleasedSeatReference, readSeatRecord, seatRecordPath, writeSeatRecord } from "../src/resume.js";
import { processHost } from "../src/runtime/stopped-processes.js";
import "../../../extensions/connector-claude-code/dist/index.js";
import { bootBroker } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

if (process.platform !== "linux") skipSuite("the scripted claude seat runs on the Linux pty runtime");

const here = dirname(fileURLToPath(import.meta.url));
const exportStoppedRecord = process.env.COTAL_SMOKE_STOPPED_RECORD;
const root = mkdtempSync(join(tmpdir(), "cotal-claude-proof-"));
const home = join(root, "home"), profile = join(root, "profile"), bin = join(root, "bin");
for (const dir of [home, profile, bin, join(root, ".cotal", "agents")]) mkdirSync(dir, { recursive: true, mode: 0o700 });
const claude = join(bin, "claude");
writeFileSync(claude, `#!/bin/sh\nexec "${process.execPath}" "${join(here, "claude-session-proof-seat.mjs")}" "$@"\n`);
chmodSync(claude, 0o700);
writeFileSync(join(root, ".mcp.json"), JSON.stringify({ mcpServers: { cotal: { command: "node", args: ["seat.cjs"] } } }));
// Its first setup is finished, so each seat gets a terminal.
writeFileSync(join(profile, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true }), { mode: 0o600 });
for (const name of ["late-start", "never-start", "picker-resume", "picker-continue", "armed-seat"]) writeFileSync(join(root, ".cotal", "agents", `${name}.md`), `---\nname: ${name}\nrole: worker\n---\n`);
Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: profile, COTAL_HOME: join(root, "cotal-home"), PATH: [bin, process.env.PATH ?? ""].join(delimiter) });
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && key !== "COTAL_HOME") delete process.env[key];

// A connector that declares session continuation and names a state file, as Pi, Codex and OpenCode
// do, but whose seat never writes it. The Manager still arms it and stops it when it cannot prove a
// session, as on main: the stay-up rule above applies only to a launch that names no state file.
const armedDirs: string[] = [];
const armed: Connector = {
  kind: "connector",
  name: "armed-stand-in",
  requires: ["node"],
  supportsSessionContinuation: true,
  buildLaunch(opts: LaunchOpts): LaunchSpec {
    if (opts.validateOnly) return { command: "", args: [] };
    return {
      command: process.execPath,
      args: [join(here, "e2e-stub.mjs")],
      env: {
        COTAL_SPACE: opts.space, COTAL_SERVERS: String(opts.servers), COTAL_CREDS: String(opts.creds), COTAL_ID: String(opts.id),
        COTAL_NAME: opts.name, COTAL_LIFECYCLE_UID: String(opts.lifecycleUid), PATH: process.env.PATH ?? "",
      },
      control: controlEndpoint(opts.space, opts.name, armedDirs),
      sessionStatePath: join(root, "armed-state.json"),
    };
  },
};
registry.register(armed);

let passed = 0, failed = 0;
const check = (label: string, condition: boolean, detail?: unknown): void => {
  console.log(`${condition ? "PASS" : "FAIL"} ${label}${detail === undefined ? "" : ` ${JSON.stringify(detail)}`}`);
  if (condition) passed++; else failed++;
};
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const screenOf = async (name: string): Promise<string> => {
  const row = rows.get(name);
  return row ? String(await row.handle.attach().backlog()) : "";
};
/** Wait, bounded, for the Manager to release a seat's name after its recorded processes end. */
const untilNameReleased = async (name: string): Promise<boolean> => {
  for (const end = Date.now() + 60_000; Date.now() < end; await wait(250)) if (!rows.has(name)) return true;
  return false;
};
/** Let a held seat start its session, and wait until its screen says it did. */
const release = async (name: string): Promise<string> => {
  writeFileSync(join(root, `go-${name}`), "");
  for (const end = Date.now() + 30_000; Date.now() < end; await wait(100)) {
    const screen = await screenOf(name);
    if (screen.includes("session started")) return screen;
  }
  return screenOf(name);
};

const space = `proof-${randomUUID().slice(0, 8)}`;
const auth = await createSpaceAuth(space);
const broker = await bootBroker(auth);
saveSpaceAuth(authDir(root), auth);
const manager = new Manager({ space, servers: broker.servers, runtime: "pty", workspaceRoot: root });
type Row = { id: string; lifecycleUid: string; restart?: { armed: boolean; sessionStatePath?: string }; adoptedSessionStatePath?: string; handle: { status(): string; attach(): { backlog(): Buffer | Promise<Buffer> } } };
const rows = (manager as unknown as { agents: Map<string, Row> }).agents;
let delivery: Awaited<ReturnType<typeof bootDeliveryDaemon>> | undefined;
try {
  await setupSpaceStreams({ servers: broker.servers, space, creds: await mintCreds(auth, newIdentity(), "provisioner") });
  delivery = await bootDeliveryDaemon({ space, servers: broker.servers, auth, reloadStoreIdentity: workspaceSecretStore(root).identity });
  await manager.start();

  const late = await manager.startAgent({ name: "late-start", agent: "claude", events: false });
  const never = await manager.startAgent({ name: "never-start", agent: "claude", events: false });
  const resumePicker = await manager.startAgent({ name: "picker-resume", agent: "claude", events: false, launchOptions: { resume: "" } });
  const continuePicker = await manager.startAgent({ name: "picker-continue", agent: "claude", events: false, launchOptions: { continue: "" } });
  const armedSpawn = await manager.startAgent({ name: "armed-seat", agent: armed.name, events: false });
  check("a continuation seat with a state file it never writes is refused and stopped when it cannot prove its session",
    armedSpawn.ok === false && /could not be bound for supervised recovery/.test(armedSpawn.error ?? ""), armedSpawn);
  check("a seat whose SessionStart comes late spawns", late.ok === true, late);
  check("a seat whose SessionStart never comes spawns", never.ok === true, never);
  check("a seat opened at the session picker spawns", resumePicker.ok === true, resumePicker);
  check("a seat opened with a bare continue spawns", continuePicker.ok === true, continuePicker);

  // Past every proof window the Manager holds (15 s for the state file, 15 s for the session reply).
  await wait(40_000);
  for (const name of ["late-start", "never-start"]) {
    const row = rows.get(name);
    const screen = await screenOf(name);
    check(`${name} is still running 40 s after it joined`, row?.handle.status() === "running", { status: row?.handle.status() });
    check(`${name} can be attached and shows its screen`, screen.includes("? for shortcuts"), screen.slice(-200));
    const asleep = await manager.sleep(name);
    check(`${name} is refused sleep while its session is unproved, and keeps running`,
      asleep.ok === false && rows.get(name)?.handle.status() === "running", asleep);
  }

  // A Linux terminal seat keeps its name until the processes its stop recorded have ended, so the
  // refused seat above is reaped when its exit is authoritative, not at the refusal. The four seats
  // checked above are still in the table, so losing this one name is not an emptied table.
  check("the refused continuation seat's name is released once its recorded processes have ended",
    await untilNameReleased("armed-seat"), { stillHeld: rows.has("armed-seat"), others: rows.size });

  // The picker seats are still at the picker; the person picks now.
  for (const name of ["picker-resume", "picker-continue"]) {
    const waiting = await screenOf(name);
    const screen = await release(name);
    check(`${name} is still running after the person picked`, rows.get(name)?.handle.status() === "running", { status: rows.get(name)?.handle.status() });
    check(`${name} shows the picker and then its session`, waiting.includes("Resume Session") && !waiting.includes("session started") && screen.includes("session started"), screen.slice(-200));
  }

  const lateScreen = await release("late-start");
  check("late-start is still running after its SessionStart arrived", rows.get("late-start")?.handle.status() === "running", { status: rows.get("late-start")?.handle.status() });
  check("late-start shows its session started", lateScreen.includes("session started"), lateScreen.slice(-200));

  const picked = rows.get("picker-resume")!;
  const session: { sessionId: string; status: string } = JSON.parse(readFileSync(join(root, ".cotal", "claude-sessions", `picker-resume-${picked.lifecycleUid}.json`), "utf8"));
  const transcript = join(profile, "projects", root.replace(/[^A-Za-z0-9]/g, "-"), `${session.sessionId}.jsonl`);
  const saved = readFileSync(transcript, "utf8");
  check("picker seat has a running record and transcript but no proved reopen", session.status === "running" &&
    saved.includes("The picked conversation must survive Stop.") &&
    !((picked.restart?.armed && picked.restart.sessionStatePath) || picked.adoptedSessionStatePath));
  const instanceId = manager["managerInstanceId"]!;
  const { creds, epCaller } = await mintControlInstrument({ server: broker.servers, space, auth, tlsRequired: false }, "admin", instanceId);
  const nc = await connect({ servers: broker.servers, ...standaloneConnectOpts({ creds, tls: false }) });
  try {
    const service = await resolveService(nc, space, "manager", epCaller, { instanceId, commands: ["sleep"] });
    const target = { mode: "any", owner: DEV_OWNER, actor: picked.id, lifecycleUid: picked.lifecycleUid } as const;
    const legacy = (await invokeCommand(nc, space, service, "sleep", { now: true }, { target, deadlineMs: 30_000 })).reply;
    check("sleep still requires a proved reopen and leaves the seat running", !legacy.ok && legacy.error?.code === "unimplemented" && picked.handle.status() === "running", legacy);
    const explicit = await resolveService(nc, space, "manager", epCaller, { instanceId, commands: ["stop-keep-chat"] });
    const sleeping = rows.get("late-start")!;
    const sleepComponent = manager["sleepComponent"];
    const liveSleep = manager["agents"].get("late-start")!;
    const entry = manager["resumeEntryOf"](liveSleep, undefined, "fixture-session");
    sleepComponent.asleep.set("late-start", { name: "late-start", record: { version: "cotal-seat-record/v2", state: "asleep", instanceId,
      crashes: [], agent: entry, sleep: { at: Date.now(), sessionId: "fixture-session", reopen: true } } });
    manager["agents"].delete("late-start");
    try {
      const { reply: asleepStop } = await invokeCommand(nc, space, explicit, "stop-keep-chat", {}, {
        target: { ...target, actor: sleeping.id, lifecycleUid: sleeping.lifecycleUid }, deadlineMs: 30_000,
      });
      check("explicit Stop of a sleeping lifecycle reports its precondition rather than expired identity", !asleepStop.ok &&
        asleepStop.error?.code === "failed-precondition" && asleepStop.error.outcome === "not-executed", asleepStop);
    } finally { sleepComponent.asleep.delete("late-start"); manager["agents"].set("late-start", liveSleep); }
    const recordPath = seatRecordPath(root, space, "picker-resume");
    const liveRecord = readSeatRecord(root, space, "picker-resume");
    const launchHost = processHost();
    writeSeatRecord(root, { version: "cotal-seat-record/v1", instanceId, crashes: liveRecord?.crashes ?? [],
      agent: manager["resumeEntryOf"](manager["agents"].get("picker-resume")!), launchHost });
    const hadHostWithoutRelease = launchHost !== undefined && readSeatRecord(root, space, "picker-resume")?.launchHost === launchHost &&
      readReleasedSeatReference(root, space, "picker-resume") === undefined;
    const { reply } = await invokeCommand(nc, space, explicit, "stop-keep-chat", {}, { target, deadlineMs: 30_000 });
    const ended = readSeatRecord(root, space, "picker-resume");
    const endedKeys = ended && Object.keys(JSON.parse(readFileSync(recordPath, "utf8"))).sort().join(",");
    let reusable = true;
    try { checkSeatRecordLaunch(root, space, "picker-resume"); }
    catch { reusable = false; }
    check("ordinary keep-chat Stop writes a rollback-compatible ended record and the name can be reused", hadHostWithoutRelease &&
      reply.ok && ended?.state === "ended" && endedKeys === "agent,crashes,instanceId,state,version" && reusable,
      { hadHostWithoutRelease, endedKeys, reusable });
    const offer = reply.ok ? (reply.data as { savedChat?: { handle: string; title: string } }).savedChat : undefined;
    if (ended?.state === "ended" && exportStoppedRecord) {
      writeFileSync(exportStoppedRecord, JSON.stringify(ended), { mode: 0o600 });
    }
    check("requested Stop ends an unproved Claude seat and keeps its picked chat", reply.ok &&
      picked.handle.status() === "exited" && readFileSync(transcript, "utf8") === saved && ended?.state === "ended" &&
      !JSON.stringify(ended).includes(session.sessionId) && offer?.title === "Saved conversation" && offer.handle.startsWith("ncs1_") &&
      !JSON.stringify(reply).includes(session.sessionId), { reply, record: ended?.state });
    const sessions = manager["seatLaunch"].harnessSessions;
    const connector = registry.resolve<Connector>("connector", "claude");
    const stored = { sessionId: session.sessionId, store: (await import("../../../extensions/connector-claude-code/src/saved-session-record.js")).claudeLocalStore(root, process.env)!.identity };
    const host = (sessions as unknown as { host: { userMode: () => boolean } }).host;
    const priorUserMode = host.userMode;
    host.userMode = () => true;
    try {
      const localShared = await sessions.offerStopped({ ...epCaller, owner: "u_fixture_owner" }, "claude", root, stored);
      check("a multi-owner user-auth Manager does not offer a stopped chat from its shared store", !localShared);
    } finally { host.userMode = priorUserMode; }
    if (offer) {
      const resume = { connector, cwd: root, requestId: "picked-chat" };
      const foreign = await sessions.resolve(offer.handle, { ...resume, caller: { ...epCaller, uid: picked.lifecycleUid } });
      const exact = await sessions.resolve(offer.handle, { ...resume, caller: epCaller });
      const replay = await sessions.resolve(offer.handle, { ...resume, caller: epCaller, requestId: "another-start" });
      check("the saved-chat handle belongs only to its caller and resolves the exact source once", "refusal" in foreign &&
        "sessionId" in exact && exact.sessionId === session.sessionId && "refusal" in replay);
    } else check("the saved-chat handle belongs only to its caller and resolves the exact source once", false);
    if (reply.ok) {
      for (let i = 0; i < 100 && manager["retirement"].held("picker-resume"); i++) await wait(100);
      const again = await manager.startAgent({ name: "picker-resume", agent: "claude", events: false, launchOptions: { resume: "" } });
      const successor = rows.get("picker-resume");
      const old = (await invokeCommand(nc, space, explicit, "stop-keep-chat", {}, { target, deadlineMs: 30_000 })).reply;
      check("a second Stop of the ended lifecycle does not stop its same-name successor", again.ok &&
        !!successor && successor.lifecycleUid !== picked.lifecycleUid && !old.ok && successor.handle.status() === "running", { again, old });
      if (successor) {
        await release("picker-resume");
        const nextTarget = { ...target, actor: successor.id, lifecycleUid: successor.lifecycleUid };
        const next = (await invokeCommand(nc, space, explicit, "stop-keep-chat", {}, { target: nextTarget, deadlineMs: 30_000 })).reply;
        const current = readSeatRecord(root, space, "picker-resume");
        check("Stop of the same-name successor replaces the ended record and offers its chat", next.ok &&
          !!(next.data as { savedChat?: unknown }).savedChat && current?.state === "ended" && current.agent.identity.lifecycleUid === successor.lifecycleUid,
          { reply: next, recordedLifecycle: current?.agent.identity.lifecycleUid });
      } else check("Stop of the same-name successor replaces the ended record and offers its chat", false);
    } else {
      check("a second Stop of the ended lifecycle does not stop its same-name successor", false);
      check("Stop of the same-name successor replaces the ended record and offers its chat", false);
    }

    const unconfirmed = rows.get("picker-continue")!;
    const stops = manager as unknown as { awaitHandleExit: (handle: unknown) => Promise<void> };
    const proveExit = stops.awaitHandleExit;
    stops.awaitHandleExit = async () => { throw new Error("fixture withheld exit proof"); };
    try {
      const request = { ...target, actor: unconfirmed.id, lifecycleUid: unconfirmed.lifecycleUid };
      const unknown = (await invokeCommand(nc, space, explicit, "stop-keep-chat", {}, { target: request, deadlineMs: 30_000 })).reply;
      check("Stop without an exit proof has unknown outcome and gives no resume offer", !unknown.ok &&
        unknown.error?.outcome === "unknown" && !JSON.stringify(unknown).includes("ncs1_"), unknown);
    } finally { stops.awaitHandleExit = proveExit; }
  } finally { await nc.close(); }
} catch (error) {
  check(`scenario threw: ${(error as Error).stack ?? String(error)}`, false);
} finally {
  try { await manager.stop({ withAgents: true }); } catch { /* not started */ }
  try { await delivery?.stop(); } catch { /* not started */ }
  await broker.stop();
  for (const dir of armedDirs) rmSync(dir, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}

const EXPECTED_CHECKS = 28;
if (passed + failed !== EXPECTED_CHECKS) {
  console.log(`SUITE INCOMPLETE: ran ${passed + failed} of ${EXPECTED_CHECKS} checks`);
  failed++;
}
console.log(`claude-session-proof.smoke: ${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
