import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { controlCall, CotalEndpoint, isReachable, mintLifecycleUid, seedChannelRegistry, type ControlEndpoint, type LaunchOpts } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, killAndAwaitExit, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { jcodeConnector } from "../src/extension.js";
import { jcodeSeatHome } from "../src/session-fork.js";

if (process.platform !== "linux" && process.platform !== "darwin") skipSuite("Jcode continuation host smoke needs Linux or macOS");
const { check, finish } = createSuite();
const root = realpathSync(mkdtempSync(join("/tmp", SMOKE_BROKER_TOKEN)));
const cwd = join(root, "work");
const home = join(root, "home");
const shim = join(root, "jcode");
const persona = join(root, "persona.md");
mkdirSync(cwd);
mkdirSync(home);
writeFileSync(persona, "---\nname: seat\n---\nCONTINUATION_BRIEFING_MARKER\n");
const fake = fileURLToPath(new URL("./fake-jcode.mjs", import.meta.url));
writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${fake}" "$@"\n`, { mode: 0o700 });
const space = "jcodecontinuation";
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(root, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, root);
const artifacts: string[] = [];
const seats: ChildProcess[] = [];
const sender = new CotalEndpoint({ servers, space, card: { name: "sender", id: "sender", kind: "agent" }, channels: ["quiet"] });
sender.on("error", () => {});

const base: LaunchOpts = {
  space, cwd, workspaceRoot: root, name: "seat", id: "seat", lifecycleUid: mintLifecycleUid(), servers,
  events: false, model: "fake-model", variant: "high", configPath: persona,
};
const quietChannel = { subscribe: ["quiet"], allowSubscribe: ["quiet"] };
type Frame = { req: string; session_id?: string; content?: string; no_reply?: boolean };
type Entry = { ev: string; pid?: number; frame?: Frame; content?: string; session_id?: string; model?: string; effort?: string };
type Reply = { ok: boolean; sessionId?: string; reason?: string; background?: string; sleep?: Reply };
/** Jcode's records of the commands it goes on with, below the temporary folder of the seats. */
const records = join(root, "jcode-bg-tasks");
let launches = 0;

function launch(opts: LaunchOpts, extra: NodeJS.ProcessEnv = {}) {
  const spec = jcodeConnector.buildLaunch({ ...opts, resolvedBinaries: { jcode: shim } });
  assert(spec.control && spec.sessionStatePath);
  artifacts.push(...(spec.artifacts ?? []));
  const log = join(root, `native-${++launches}.jsonl`);
  const store = jcodeSeatHome(root, opts.space, opts.name);
  const nativeState = join(store, "fake-native-state.json");
  const child = spawn(spec.command, spec.args, {
    cwd: opts.cwd,
    env: { ...spec.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), JCODE_HOME: join(home, ".jcode"), COTAL_HOME: join(root, "cotal-home"), COTAL_JCODE_TUI: "0", TMPDIR: root,
      FAKE_JCODE_LOG: log, FAKE_JCODE_SESSION_STATE: nativeState, FAKE_JCODE_SESSION_FILES: "1", ...extra },
    stdio: ["ignore", "pipe", "pipe"],
  });
  seats.push(child);
  let output = "";
  child.stdout?.on("data", (data) => { output += String(data); });
  child.stderr?.on("data", (data) => { output += String(data); });
  const rows = (): Entry[] => existsSync(log) ? readFileSync(log, "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as Entry) : [];
  return { child, control: spec.control, state: spec.sessionStatePath, rows, store, output: () => output,
    requests: () => rows().flatMap((row) => row.frame ? [row.frame] : []) };
}
type Seat = ReturnType<typeof launch>;

async function waitFor<T>(what: string, probe: () => T | undefined | Promise<T | undefined>, seat?: Seat): Promise<T> {
  for (const deadline = Date.now() + 15_000; Date.now() < deadline; await sleep(50)) {
    const result = await probe();
    if (result !== undefined) return result;
    if (seat && (seat.child.exitCode !== null || seat.child.signalCode !== null)) break;
  }
  throw new Error(`did not observe ${what}\n${seat?.output() ?? ""}`);
}

async function control(endpoint: ControlEndpoint, op: string, more: object = {}): Promise<Reply> {
  return JSON.parse(await controlCall(endpoint, { op, ...more }, { timeoutMs: 2000, maxReplyBytes: 16_384 })) as Reply;
}

async function ready(seat: Seat): Promise<string> {
  return waitFor("authenticated session proof", async () => (await control(seat.control, "session").catch(() => undefined))?.sessionId, seat);
}

async function idle(seat: Seat): Promise<Reply> {
  return waitFor("idle quiesce", async () => {
    const answer = await control(seat.control, "quiesce");
    return answer.ok ? answer : undefined;
  }, seat);
}

async function stopped(seat: Seat): Promise<number> {
  return waitFor("the host to exit", () => seat.child.exitCode ?? undefined);
}

async function stop(seat: Seat): Promise<void> {
  assert.equal((await control(seat.control, "shutdown")).ok, true);
  assert.equal(await stopped(seat), 0, seat.output());
}

const framesFor = (seat: Seat, text: string) => seat.requests().filter((frame) => frame.content?.includes(text));
const checkpointIs = (seat: Seat, sessionId: string, status: "running" | "quit") =>
  readFileSync(seat.state, "utf8") === `${JSON.stringify({ version: 1, sessionId, status })}\n`;

/** Post on the quiet channel, give the post time to arrive, and ask the seat to sleep. */
async function sleepBesideQuietMessage(seat: Seat, text: string): Promise<Reply> {
  await sender.multicast(text, { channel: "quiet" });
  await sleep(700);
  const answer = await control(seat.control, "quiesce");
  if (answer.ok) assert((await control(seat.control, "unquiesce")).ok);
  return answer;
}

/** A command that Jcode goes on with after the turn refuses a sleep of its own session only. */
async function checkBackgroundCommand(seat: Seat, sessionId: string): Promise<void> {
  const sleepCheck = async () => (await control(seat.control, "session", { sleep: true })).sleep;
  const free = await waitFor("a settled seat", async () => { const answer = await sleepCheck(); return answer?.ok ? answer : undefined; }, seat);
  check("a sleep check says that Jcode does not report all of its background work", free.sessionId === sessionId && free.background === "unknown", free);
  mkdirSync(records, { recursive: true });
  const record = (fields: object) => writeFileSync(join(records, "task.status.json"), JSON.stringify({ session_id: sessionId, status: "running", owner_pid: seat.child.pid, ...fields }));
  record({});
  const asked = await sleepCheck(), slept = await control(seat.control, "quiesce");
  check("a background command refuses the sleep and its check", asked?.ok === false && asked.reason === "a background command is running" && !slept.ok && slept.reason === asked.reason, { asked, slept });
  const free2: (boolean | undefined)[] = [];
  for (const fields of [{ status: "completed" }, { session_id: "another" }, { owner_pid: 2 ** 22 + 1 }]) { record(fields); free2.push((await sleepCheck())?.ok); }
  writeFileSync(join(records, "task.status.json"), "{");
  free2.push((await sleepCheck())?.ok);
  check("a finished command, one of another session, one of a Jcode that is gone and an unreadable record hold nothing", free2.join() === "true,true,true,true", free2);
  rmSync(records, { recursive: true });
}

async function freshAndQuiesce(): Promise<string> {
  const releaseTurn = join(root, "release-turn");
  const seat = launch({ ...base, ...quietChannel, prompt: "hold-first-turn" }, {
    COTAL_QUIET: "quiet", FAKE_JCODE_HOLD_TURN_ON_CONTENT: "hold-first-turn", FAKE_JCODE_HOLD_TURN_RELEASE_FILE: releaseTurn,
  });
  const sessionId = await ready(seat);
  check("the host writes the same session in a private Manager checkpoint", dirname(seat.state) === seat.store &&
    (statSync(seat.state).mode & 0o777) === 0o600 &&
    readFileSync(seat.state, "utf8") === `${JSON.stringify({ version: 1, sessionId, status: "running" })}\n`);
  check("a fresh launch creates and briefs a session", seat.requests().some((frame) => frame.req === "create_session") &&
    seat.requests().some((frame) => frame.no_reply && frame.content?.includes("CONTINUATION_BRIEFING_MARKER")));
  await waitFor("the held turn", () => seat.rows().find((row) => row.ev === "turn_held_open"), seat);
  check("quiesce refuses during a turn", /turn is running/.test((await control(seat.control, "quiesce")).reason ?? ""));
  const peer = await waitFor("the seat's mesh identity", () => sender.getRoster().find((row) => row.card.name === base.name)?.card.id, seat);
  writeFileSync(releaseTurn, "finish");
  const accepted = await idle(seat);
  assert(accepted.ok, accepted.reason);
  check("idle quiesce returns the session", accepted.sessionId === sessionId);
  await sender.unicast(peer, "hold-behind-quiesce");
  await sleep(350);
  check("a later message starts no turn and repeated quiesce returns the same proof",
    framesFor(seat, "hold-behind-quiesce").length === 0 && JSON.stringify(await control(seat.control, "quiesce")) === JSON.stringify(accepted));
  check("unquiesce releases delivery", (await control(seat.control, "unquiesce")).ok);
  await waitFor("the held message to finish", () => seat.rows().find((row) => row.ev === "turn_done_emitted" && row.content?.includes("hold-behind-quiesce")), seat);
  check("the held message was sent once", framesFor(seat, "hold-behind-quiesce").length === 1);
  await checkBackgroundCommand(seat, sessionId);
  const beside = await sleepBesideQuietMessage(seat, "quiet message waits for a pull");
  check("a message that only waits to be read holds no sleep and starts no turn", beside.ok && framesFor(seat, "quiet message waits").length === 0, beside);
  await stop(seat);
  check("an authenticated shutdown request records quit for the same session", checkpointIs(seat, sessionId, "quit"));
  return sessionId;
}

const candidate = (id: string, workingDir = cwd, archived = false, size = 0) =>
  ({ session_id: id, working_dir: workingDir, archived, transcript_bytes: size });

async function exactRelaunch(sessionId: string, mode: "continueSession" | "reopenSession"): Promise<void> {
  const seat = launch({ ...base, ...quietChannel, [mode]: sessionId, prompt: "must not run the old kickoff" }, {
    COTAL_QUIET: "quiet",
    FAKE_JCODE_SESSIONS: JSON.stringify([candidate("larger", cwd, false, 10_000), candidate(sessionId)]),
  });
  check(`${mode} names the requested session over control`, await ready(seat) === sessionId);
  const { requests } = seat;
  check(`${mode} attaches only the requested session and does not replay the briefing or prompt`,
    requests().filter((frame) => frame.req === "attach_session").map((frame) => frame.session_id).join() === sessionId &&
    !requests().some((frame) => frame.req === "create_session" || frame.no_reply || frame.content?.includes("old kickoff") || frame.content?.includes("CONTINUATION_BRIEFING_MARKER")));
  check(`${mode} applies the launch model and variant before readiness`, seat.rows().some((row) =>
    row.ev === "turn_run" && row.content?.includes("Call the cotal_orientation") && row.model === base.model && row.effort === base.variant));
  const quiesced = await idle(seat);
  check(`${mode} can quiesce on the same subscription`, quiesced.ok && quiesced.sessionId === sessionId, quiesced);
  assert((await control(seat.control, "unquiesce")).ok);
  const pending = await sleepBesideQuietMessage(seat, `${mode} new quiet message`);
  check(`${mode} starts no turn for a new message on the quiet subscription`, pending.ok &&
    framesFor(seat, `${mode} new quiet message`).length === 0, pending);
  await stop(seat);
}

async function refuses(opts: LaunchOpts, extra: NodeJS.ProcessEnv, reason: RegExp, proofWritten = false): Promise<void> {
  const seat = launch(opts, extra);
  check(`launch refuses ${reason}`, await stopped(seat) === 1 && reason.test(seat.output()), seat.output());
  check("a refused launch never creates or starts a turn", !seat.requests().some((frame) => frame.req === "create_session" || frame.req === "send_message") &&
    existsSync(seat.state) === proofWritten);
}

async function checkExitCheckpoints(sessionId: string): Promise<void> {
  const target = { ...base, reopenSession: sessionId };
  const stoppedHost = launch(target);
  assert.equal(await ready(stoppedHost), sessionId);
  assert(stoppedHost.child.kill("SIGTERM"));
  check("SIGTERM without quiesce exits cleanly and keeps the session restartable",
    await stopped(stoppedHost) === 0 && checkpointIs(stoppedHost, sessionId, "running"));

  const quitFile = join(root, "quit-tui");
  const quitHost = launch(target, { COTAL_JCODE_TUI: "1", FAKE_JCODE_TUI_QUIT_FILE: quitFile });
  assert.equal(await ready(quitHost), sessionId);
  await waitFor("the terminal to start", () => quitHost.rows().find((row) => row.ev === "tui"), quitHost);
  writeFileSync(quitFile, "quit");
  check("a terminal exit with code zero records quit for the same session",
    await stopped(quitHost) === 0 && checkpointIs(quitHost, sessionId, "quit"));
}

const running = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

const terminalsOf = (seat: Seat): number[] => seat.rows().flatMap((row) => row.ev === "tui" && row.pid ? [row.pid] : []);

/** Sleep and unquiesce a seat whose terminal is open, the first time with a prompt sent as the terminal closes. */
async function sleepWithTerminal(seat: Seat, sessionId: string, lastPrompt: string): Promise<void> {
  const terminals = () => terminalsOf(seat);
  const opened = (count: number) => waitFor(`terminal ${count}`, () => terminals()[count - 1], seat);
  const first = await opened(1);
  const refused = await waitFor("a sleep that meets the last prompt", async () => {
    const answer = await control(seat.control, "quiesce");
    return existsSync(lastPrompt) ? answer : undefined;
  }, seat);
  check("a prompt sent as the terminal closes refuses the sleep", !refused.ok && /turn is running/.test(refused.reason ?? ""), refused);
  const second = await opened(2);
  check("a refused sleep opens the terminal again", !running(first) && running(second) && seat.child.exitCode === null);
  writeFileSync(lastPrompt, "finished");
  const accepted = await idle(seat);
  check("a sleep closes the terminal of an idle seat and names its session", accepted.ok && accepted.sessionId === sessionId && !running(second), accepted);
  await sleep(350);
  check("the terminal stays closed while the seat is quiesced", terminals().length === 2 && seat.child.exitCode === null);
  check("an unquiesce opens the terminal again", (await control(seat.control, "unquiesce")).ok && running(await opened(3)));
}

/** Lose the bridge while a sleep closes the terminal, and sleep at once when the recovery has ended. Returns the last
 *  terminal's process. */
async function sleepRightAfterRecovery(seat: Seat, endsBridge: string): Promise<number> {
  const before = terminalsOf(seat).length;
  writeFileSync(endsBridge, String(seat.rows().findLast((row) => row.ev === "listening")!.pid));
  const refused = await control(seat.control, "quiesce");
  check("a bridge lost as the terminal closes refuses the sleep", !refused.ok && /bridge is recovering|did not answer|not ready/.test(refused.reason ?? ""), refused);
  let accepted = refused;
  for (const deadline = Date.now() + 15_000; !accepted.ok && Date.now() < deadline; ) accepted = await control(seat.control, "quiesce");
  await sleep(700);
  const live = () => terminalsOf(seat).slice(before).filter(running);
  check("a sleep right after the recovery stays without a terminal", accepted.ok && live().length === 0, { accepted, live: live().length });
  assert((await control(seat.control, "unquiesce")).ok);
  const last = await waitFor("the terminal after the unquiesce", () => live()[0], seat);
  await sleep(400);
  check("the unquiesce opens one terminal", live().length === 1 && live()[0] === last, live().length);
  return last;
}

async function recoveryGate(sessionId: string): Promise<void> {
  const releaseAttach = join(root, "release-recovery");
  const seat = launch(base, {
    FAKE_JCODE_SESSIONS: "[]", FAKE_JCODE_CLOSE_BEFORE_ACCEPT_ON_CONTENT: "close-private-bridge",
    FAKE_JCODE_CLOSE_BEFORE_ACCEPT_ONCE_FILE: join(root, "bridge-closed"), FAKE_JCODE_ATTACH_RELEASE_FILE: releaseAttach,
  });
  const id = await ready(seat);
  assert.equal(id, sessionId);
  const peer = await waitFor("the recovery seat's mesh identity", () => sender.getRoster().find((row) => row.card.name === base.name && row.status !== "offline")?.card.id, seat);
  await idle(seat);
  await control(seat.control, "unquiesce");
  await sender.unicast(peer, "close-private-bridge");
  await waitFor("a recovery attach", () => seat.rows().find((row) => row.ev === "session_path" && row.session_id === id), seat);
  check("quiesce refuses while the bridge is recovering", /bridge is recovering/.test((await control(seat.control, "quiesce")).reason ?? ""));
  writeFileSync(releaseAttach, "finish");
  check("the recovered bridge reports the same session", await ready(seat) === id);
  await idle(seat);
  assert(seat.child.kill("SIGTERM"));
  await waitFor("shutdown refusal on the control socket", async () => {
    const reply = await control(seat.control, "quiesce").catch(() => undefined);
    return reply?.reason?.includes("stopping") ? true : undefined;
  }, seat);
  check("a stopping host refuses another quiesce and keeps the sleeping session record", await stopped(seat) === 0 &&
    readFileSync(seat.state, "utf8") === `${JSON.stringify({ version: 1, sessionId, status: "running" })}\n`);
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 100 });
  await seedChannelRegistry({ servers, space, file: { defaults: { replay: false }, channels: { quiet: { replay: false, deliveryClass: "live" } } } });
  await sender.start();
  const session = await freshAndQuiesce();
  await exactRelaunch(session, "reopenSession");
  await exactRelaunch(session, "continueSession");
  await checkExitCheckpoints(session);
  await refuses({ ...base, reopenSession: "session_missing" }, {}, /cannot reopen Jcode session session_missing: it is not stored/);
  const empty = { ...base, name: "empty", id: "empty", lifecycleUid: mintLifecycleUid() };
  mkdirSync(join(jcodeSeatHome(root, space, empty.name), "sessions"), { recursive: true });
  await refuses({ ...empty, continueSession: "session_unwritten" }, {}, /cannot continue Jcode session session_unwritten: it is not stored/);
  await refuses({ ...base, reopenSession: session }, { FAKE_JCODE_SESSIONS: JSON.stringify([candidate(session, root)]) }, /does not belong to this seat/);
  await refuses({ ...base, reopenSession: session }, { FAKE_JCODE_SESSIONS: JSON.stringify([candidate(session, cwd, true)]) }, /it is archived/);
  await refuses({ ...base, reopenSession: "session_without_file" }, { FAKE_JCODE_SESSIONS: JSON.stringify([candidate("session_without_file")]) }, /no regular transcript/);
  const outside = join(root, "outside.json");
  writeFileSync(outside, "not in the seat's home");
  symlinkSync(outside, join(jcodeSeatHome(root, space, base.name), "sessions", "session_link.json"));
  await refuses({ ...base, reopenSession: "session_link" }, { FAKE_JCODE_SESSIONS: JSON.stringify([candidate("session_link")]) }, /no regular transcript/);
  await refuses({ ...base, reopenSession: session }, { FAKE_JCODE_REFUSE_ATTACH_CODE: "unknown_session" }, /refused to attach it/);
  await refuses({ ...base, continueSession: session }, { FAKE_JCODE_ATTACH_AS: "different-session" }, /attached a different session/);
  await refuses({ ...base, reopenSession: session }, { FAKE_JCODE_REFUSE_MODEL: base.model }, /model_refused/, true);
  await refuses({ ...base, continueSession: session }, { FAKE_JCODE_REFUSE_EFFORT: base.variant }, /reasoning effort|effort refused/i, true);

  const lastPrompt = join(root, "last-prompt"), endsBridge = join(root, "ends-bridge");
  const unnamed = launch(base, { COTAL_JCODE_TUI: "1", FAKE_JCODE_TUI_LAST_PROMPT_FILE: lastPrompt, FAKE_JCODE_TUI_ENDS_BRIDGE_FILE: endsBridge, FAKE_JCODE_SESSIONS: JSON.stringify([
    candidate("small", cwd, false, 1), candidate("largest", cwd, false, 50), candidate("foreign", root, false, 100), candidate("retired", cwd, true, 200),
  ]) });
  check("the untargeted launch still chooses the largest eligible transcript", await ready(unnamed) === "largest");
  await sleepWithTerminal(unnamed, "largest", lastPrompt);
  const terminal = await sleepRightAfterRecovery(unnamed, endsBridge);
  process.kill(terminal, "SIGKILL");
  check("a terminal killed by a signal exits nonzero and keeps the session restartable",
    await stopped(unnamed) === 1 && checkpointIs(unnamed, "largest", "running"));
  await recoveryGate(session);
} finally {
  for (const seat of seats) await killAndAwaitExit(seat);
  await sender.stop();
  await killAndAwaitExit(broker);
  releaseBroker();
  for (const artifact of artifacts) rmSync(artifact, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
}
finish();
