/*
 * The Claude Code seat's agent commands (SPEC 13.22) from the agent endpoint's lane down to the
 * command socket, with this suite as the command mod. The feed is the real one, opened with this
 * process's pid as the Claude pid, and the built `dist/command-reader.cjs` runs as this process's
 * child, so its hello and the one-shot `answer` helper travel the real socket. The lane is the
 * shipped one, so every reply below is what a caller of the agent endpoint gets.
 *
 * Covered: with no feed, no reader, an old Claude or another mod version, `commands` answers
 * `supported: false` and `command` and `interrupt` are `unimplemented` naming the cause. With a
 * reader, the list maps each entry to a `command` with its hint, a failed list is `unavailable`, and
 * each run and interrupt answer the mod can give maps to its state; a run held by a panel ends
 * `unknown` at the start bound, and so does one whose reader leaves. The queue starts commands only
 * while the seat runs no turn, one at a time, and a remote interrupt ends the hooks' turn only when
 * no other turn opened since. A model switch reaches the mod only once claude's list names the model
 * and its effort; it answers what later turns run, keeping the launch effort when it names none, and
 * an unreadable list, an unlisted model or effort, a mod that took another switch and a silent mod
 * each map to their outcome. Presence shows the switch served only while a mod runs. `turn-now` is
 * served only with the plane's open run, which names the turn by its prompt, and its stop asks the
 * mod for that prompt's turn only.
 *
 * Run: pnpm smoke:claude-command-dispatcher
 * Graded: node scripts/mutation-proof.mjs --config extensions/connector-claude-code/smoke/mutations/command-dispatcher.json
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { MeshAgent, SteerRefused, type AgentConfig, type CommandDispatch, type CommandDispatcher, type HookEvent } from "@cotal-ai/connector-core";
import { CONNECTOR_VERSION } from "@cotal-ai/connector-core/version";
import { EpEnvelopeError, type CommandState, type PresenceStatus } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
// The built lane, so its `CommandRefused` is the class the dispatcher throws.
import { createCommandLane, servedCommands } from "../../connector-core/dist/agent-commands.js";
import { createSentStore } from "../../connector-core/dist/sent-store.js";
import { SteerLane } from "../../connector-core/dist/steer-lane.js";
import { createModelLane } from "../../connector-core/dist/agent-model.js";
import { commandSocketPath, openCommandFeed, type CommandFeed } from "../dist/command-feed.js";
import { PLUGIN_RELOAD_SUCCESS } from "../dist/plugin-reload-output.js";
import { steerMessageId } from "../src/agui-map.js";
import { claudeCommands, commandTurns } from "../src/commands.js";
import { createClaudeHandle } from "../src/hooks.js";

const EXPECTED_CELLS = 108;
const READER = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "command-reader.cjs");
const scratch = mkdtempSync(join(tmpdir(), "cmd-disp-"));
process.env.TMPDIR = scratch;
const env = { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch, LANG: "C.UTF-8" };
const { check, finish, passed, failed } = createSuite();
const children = new Set<ChildProcess>();
const warnings: string[] = [];
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const BOUNDS = { runMs: 400, interruptMs: 400, compactMs: 1_200 };
/** The id the mod's suite stand-in says Claude Code stored a steer's row under. */
const STORED = "0f9a3c2e-5b7d-4e1a-9c3b-2d4e6f8a1b3c";

async function until(cond: () => boolean, ms = 5_000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await wait(20)) if (cond()) return true;
  return cond();
}

type Request = Record<string, unknown> & { id: string; op: string; route: string };

/** The real reader as this process's child; `next` is the next request it printed. */
const SESSION = "0f8fad5b-d9cb-469f-a165-70867728950e";

function startReader(claude: string, session: string | null = SESSION) {
  const args = [READER, "read", "--claude", claude, ...(session === null ? [] : ["--session", session])];
  const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "ignore"] });
  children.add(child);
  const lines: Request[] = [];
  createInterface({ input: child.stdout! }).on("line", (l) => lines.push(JSON.parse(l) as Request));
  const next = async (): Promise<Request | undefined> => ((await until(() => lines.length > 0)) ? lines.shift() : undefined);
  return { child, next };
}

/** The mod's answer to `req`, through the one-shot helper. */
function answer(req: Request, frame: Record<string, unknown>): Promise<number | null> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [READER, "answer", req.route], { env, stdio: ["pipe", "ignore", "ignore"] });
    children.add(child);
    child.on("close", (code) => resolve(code));
    child.stdin!.on("error", () => {});
    child.stdin!.end(JSON.stringify({ id: req.id, ...frame }));
  });
}

/** One reload control frame through the shipped helper. */
function reloadControl(req: Request, command: "reload-arm" | "reload-handoff", frame: Record<string, unknown>): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [READER, command, req.route], { env, stdio: ["pipe", "pipe", "ignore"] });
    children.add(child);
    let stdout = "";
    child.stdout!.setEncoding("utf8").on("data", (piece: string) => { stdout += piece; });
    child.on("close", (code) => resolve({ code, stdout }));
    child.stdin!.on("error", () => {});
    child.stdin!.end(JSON.stringify(frame));
  });
}

type Reply = { ok: true; value: unknown } | { ok: false; error: unknown };
const settled = (p: Promise<unknown>): Promise<Reply> => p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
const refusal = (r: Reply): string =>
  !r.ok && r.error instanceof EpEnvelopeError ? `${r.error.code}/${r.error.outcome}: ${r.error.message}` : JSON.stringify(r.ok ? r.value : String(r.error));

/** The shipped lane over `dispatcher`, called as alice's interactive session calls her seat. */
function laneOver(dispatcher: CommandDispatcher) {
  const lane = createCommandLane(dispatcher, () => {});
  const call = (command: string, args: Record<string, unknown> = {}): Promise<Reply> => {
    const def = lane.handlers.find((h) => h.command === command)!;
    const ctx = { request: { args }, principal: { owner: "alice", actor: "seat" }, caller: { owner: "alice", actor: "web" } };
    return settled(Promise.resolve().then(() => def.handler(ctx as never)));
  };
  /** Queue one command and take it, with `mod` answering what the reader printed for it. */
  const run = async (name: string, args: string, mod: (req: Request) => Promise<unknown>): Promise<{ state?: CommandState; seen?: Request }> => {
    const queued = await call("command", { target: "command", name, args });
    if (!queued.ok) return {};
    const taking = lane.dispatchNext();
    const seen = await reader?.next();
    if (seen) await mod(seen);
    // Bounded, so a start that never settles fails its cell as `taken` instead of stalling the suite.
    await Promise.race([taking, wait(3_000)]);
    const read = await call("command-state", { id: (queued.value as { id: string }).id });
    return { state: read.ok ? (read.value as { state: CommandState }).state : undefined, seen };
  };
  return { lane, call, run };
}

let feed: CommandFeed;
let reader: ReturnType<typeof startReader> | undefined;
let interrupted = 0;
const imageDir = mkdtempSync(join(scratch, "images-"));
const dispatcher = claudeCommands({
  feed: () => feed,
  interrupting: () => async () => { interrupted++; },
  warn: (msg) => warnings.push(msg),
  imageDir,
  bounds: BOUNDS,
});

async function unsupported(): Promise<void> {
  const none = laneOver(claudeCommands({ feed: () => undefined, interrupting: () => undefined, warn: () => {} }));
  const noList = await none.call("commands");
  check("with no command socket, commands answers supported: false", noList.ok && JSON.stringify(noList.value) === '{"supported":false}', noList);
  const noPid = await none.call("command", { target: "command", name: "context" });
  check("...and command is unimplemented, naming the host that named no Claude Code process", /^unimplemented\/not-executed: .*named no Claude Code process/.test(refusal(noPid)), refusal(noPid));

  const { call } = laneOver(dispatcher);
  const list = await call("commands");
  check("with no reader, commands answers supported: false", list.ok && JSON.stringify(list.value) === '{"supported":false}', list);
  const run = await call("command", { target: "command", name: "context" });
  check("...command is unimplemented, naming the missing mod, the 2.1.330 floor and what turns mods off",
    /^unimplemented\/not-executed: .*the command mod is not running in this Claude Code session; it needs Claude Code 2\.1\.330 .*--bare, --safe-mode, disableAllHooks/.test(refusal(run)), refusal(run));
  const stop = await call("interrupt");
  check("...and interrupt is unimplemented with the same cause", /^unimplemented\/not-executed: .*the command mod is not running/.test(refusal(stop)), refusal(stop));

  const old = startReader("2.1.329");
  await until(() => feed.unsupported() !== undefined && !/not running/.test(feed.unsupported()!));
  const oldRun = await call("command", { target: "command", name: "context" });
  check("an old Claude: command is unimplemented, naming its version and the floor", /^unimplemented\/not-executed: .*Claude Code 2\.1\.329 is older than 2\.1\.330/.test(refusal(oldRun)), refusal(oldRun));
  old.child.kill("SIGTERM");

  const skew = createConnection(commandSocketPath(process.pid));
  skew.on("error", () => {});
  skew.on("connect", () => skew.write(`${JSON.stringify({ op: "hello", mod: "0.0.1", claude: "2.1.400" })}\n`));
  await until(() => /the mod is 0\.0\.1/.test(feed.unsupported() ?? ""));
  const skewRun = await call("command", { target: "command", name: "context" });
  check("another mod version: command is unimplemented, naming both versions", refusal(skewRun).endsWith(`the mod is 0.0.1 and the server is ${CONNECTOR_VERSION}; reload the plugin or restart the session`), refusal(skewRun));
  skew.destroy();
}

/** Presence follows the mod: the dispatcher's watcher runs as a reader comes and goes, and what the
 *  seat shows it serves is derived again each time. */
async function watching(): Promise<void> {
  let stops: (() => void)[] = [];
  const models = { catalog: async () => ({ models: [] }) };
  const watched = claudeCommands({ feed: () => feed, interrupting: () => undefined, warn: () => {}, imageDir, models, onStop: (stop) => stops.push(stop) });
  const shown: string[] = [];
  watched.watch!(() => shown.push(JSON.stringify(servedCommands(watched))));
  const off = JSON.stringify({ interrupt: false, turn: false, images: false, usage: false, setModel: false });
  const on = JSON.stringify({ interrupt: true, turn: true, images: true, usage: true, setModel: true });
  check("with no mod, the seat shows none of the five served", JSON.stringify(servedCommands(watched)) === off, servedCommands(watched));
  const r = startReader("2.1.330");
  check("a mod saying hello calls the watcher, and the seat shows interrupt, turn, images, usage and set-model", await until(() => shown.at(-1) === on), shown);
  r.child.kill("SIGTERM");
  check("the mod leaving calls it again, and the seat shows none of the five again", await until(() => shown.at(-1) === off), shown);
  for (const stop of stops) stop();
  stops = [];
  const seen = shown.length;
  const again = startReader("2.1.330");
  await until(() => feed.unsupported() === undefined);
  check("once the agent stopped, the feed calls the watcher no more", shown.length === seen, shown);
  again.child.kill("SIGTERM");
  await until(() => feed.unsupported() !== undefined);
}

async function listing(): Promise<void> {
  reader = startReader("2.1.330");
  check("a reader of this version is accepted", await until(() => feed.unsupported() === undefined), feed.unsupported());
  const { call } = laneOver(dispatcher);
  const listed = call("commands");
  const req = await reader.next();
  await answer(req!, { op: "list", commands: [{ name: "deploy", description: "Ship it", argumentHint: "<env>" }, { name: "context", description: "Show context usage" }] });
  const reply = await listed;
  check("the mod is asked for its list", req?.op === "list", req);
  check("the list carries each entry as a command, with its description and its hint as inputHint",
    reply.ok && JSON.stringify(reply.value) === JSON.stringify({ supported: true, commands: [
      { name: "deploy", target: "command", description: "Ship it", inputHint: "<env>" },
      { name: "context", target: "command", description: "Show context usage" },
    ] }), reply);
  const empty = call("commands");
  await answer((await reader.next())!, { op: "list", commands: [] });
  const none = await empty;
  check("a mod that lists nothing answers an empty supported list", none.ok && JSON.stringify(none.value) === '{"supported":true,"commands":[]}', none);
  const broken = call("commands");
  await answer((await reader.next())!, { op: "error", reason: "$.command.list threw" });
  const failedList = await broken;
  check("a failed list is unavailable, never an empty list", /^unavailable\/not-executed: .*\$\.command\.list threw/.test(refusal(failedList)), refusal(failedList));
}

async function running(): Promise<void> {
  const { run } = laneOver(dispatcher);
  const started = await run("deploy", "prod --dry", (r) => answer(r, { op: "run", outcome: "started" }));
  check("the mod is asked to run the command with its args", started.seen?.op === "run" && started.seen.command === "deploy" && started.seen.args === "prod --dry", started.seen);
  check("a started run reads started", JSON.stringify(started.state) === '{"kind":"started"}', started.state);
  // What a command printed is the dispatcher's answer, which the lane stores as the sent item's output.
  const printing = dispatcher.dispatch({ target: "command", name: "context", args: "" });
  await answer((await reader!.next())!, { op: "run", outcome: "started", output: "Context: 24k of 200k tokens" });
  check("a started run hands on what the command printed", JSON.stringify(await printing) === '{"output":"Context: 24k of 200k tokens"}', await printing);
  const silent = dispatcher.dispatch({ target: "command", name: "deploy", args: "" });
  await answer((await reader!.next())!, { op: "run", outcome: "started" });
  check("a started run that printed nothing hands on no output", (await silent) === undefined, await silent);
  // Claude Code draws /context as a panel and hands a mod no text for it, so the connector answers
  // with the session's totals, in the words a structured seat uses.
  const totals = dispatcher.dispatch({ target: "command", name: "context", args: "" });
  await answer((await reader!.next())!, { op: "run", outcome: "started" });
  const asked = (await reader!.next())!;
  await answer(asked, { op: "usage", window: 200000, tokens: 24000, usd: 0.5 });
  check("/context with no text answers the session's totals", asked.op === "usage" &&
    JSON.stringify(await totals) === JSON.stringify({ output: "Context: 24000 of 200000 tokens\nCost: 0.5 USD" }), await totals);
  const unreported = dispatcher.dispatch({ target: "command", name: "context", args: "" });
  await answer((await reader!.next())!, { op: "run", outcome: "started" });
  await answer((await reader!.next())!, { op: "usage", window: 200000 });
  check("/context before Claude reported usage says so", JSON.stringify(await unreported) === JSON.stringify({ output: "Claude Code has not reported usage." }), await unreported);
  const withArgs = dispatcher.dispatch({ target: "command", name: "context", args: "all" });
  await answer((await reader!.next())!, { op: "run", outcome: "started" });
  check("/context with arguments is left as Claude ran it", (await withArgs) === undefined, await withArgs);
  const settings = await run("model", "", (r) => answer(r, { op: "run", outcome: "refused", reason: "/model changes Claude Code settings at the seat" }));
  check("a run the mod's policy refuses reads refused, failed-precondition, with its reason",
    JSON.stringify(settings.state) === JSON.stringify({ kind: "refused", code: "failed-precondition", message: "/model changes Claude Code settings at the seat" }), settings.state);
  const local = await run("context", "", (r) => answer(r, { op: "run", outcome: "refused", reason: "waiting for local input" }));
  check("a run refused after a local Stop reads refused, failed-precondition, waiting for local input",
    local.state?.kind === "refused" && local.state.code === "failed-precondition" && local.state.message === "waiting for local input", local.state);
  const missing = await run("cost", "", (r) => answer(r, { op: "run", outcome: "not-found", reason: "no command named /cost in this session" }));
  check("an unknown command reads refused, not-found", missing.state?.kind === "refused" && missing.state.code === "not-found" && missing.state.message === "no command named /cost in this session", missing.state);
  const broken = await run("init", "", (r) => answer(r, { op: "error", reason: "the run failed oddly" }));
  check("a run the mod could not serve reads unknown, internal: it may have started",
    broken.state?.kind === "unknown" && /may have started: the command mod failed: the run failed oddly/.test(broken.state.message), broken.state);
  let held: Request | undefined;
  const panel = await run("panel", "", async (r) => { held = r; });
  check("a run a panel holds past the start bound reads unknown, naming the bound and the panel",
    panel.state?.kind === "unknown" && /did not start \/panel within 0\.4 s\. A panel or dialog open at the seat holds it/.test(panel.state.message), panel.state);
  const warned = warnings.length;
  check("...and its late answer is still accepted", held !== undefined && (await answer(held, { op: "run", outcome: "started" })) === 0 && warnings.length === warned, warnings);
  // The mod answers /compact once Claude Code says how the compaction ended, which takes longer than a start.
  const compacting = settled(dispatcher.dispatch({ target: "command", name: "compact", args: "" }));
  const compactAsked = (await reader!.next())!;
  await wait(BOUNDS.runMs + 200);
  await answer(compactAsked, { op: "run", outcome: "started", output: "Compacted the conversation." });
  const compacted = await compacting;
  check("/compact has longer than a command's start, and hands on how the compaction ended",
    compacted.ok && JSON.stringify(compacted.value) === '{"output":"Compacted the conversation."}', compacted);
  let waiting: Request | undefined;
  const unanswered = await run("compact", "", async (r) => { waiting = r; });
  check("a /compact with no answer in its own bound reads unknown, naming that bound",
    unanswered.state?.kind === "unknown" && /did not say how \/compact ended within 1\.2 s\. .* a long compaction may still run/.test(unanswered.state.message), unanswered.state);
  if (waiting) await answer(waiting, { op: "run", outcome: "started" });
}

async function reloading(): Promise<void> {
  const { run } = laneOver(dispatcher);
  const before = { digest: "0a1b2c3d", count: 8 };
  reader!.child.kill("SIGTERM");
  await until(() => feed.unsupported() !== undefined);
  reader = startReader("2.1.330", null);
  await until(() => feed.unsupported() === undefined);
  const ordinary = await run("context", "all", (req) => answer(req, { op: "run", outcome: "started" }));
  check("a same-version old hello still serves ordinary commands", ordinary.state?.kind === "started", ordinary.state);
  const legacy = await run("reload-plugins", "", async (req) => {
    const result = await reloadControl(req, "reload-arm", { op: "reload-arm", id: req.id, session: SESSION,
      command: "reload-plugins", args: "", before });
    check("a hello without a session cannot arm reload", result.code === 0 && result.stdout === "refused\n", result);
    await answer(req, { op: "run", outcome: "refused", reason: "Restart this Claude Code session before running /reload-plugins remotely." });
  });
  check("an old hello still serves ordinary commands but reload is refused before its engine run", legacy.state?.kind === "refused" &&
    legacy.state.message === "Restart this Claude Code session before running /reload-plugins remotely.", legacy.state);
  reader.child.kill("SIGTERM");
  await until(() => feed.unsupported() !== undefined);
  reader = startReader("2.1.330");
  await until(() => feed.unsupported() === undefined);
  const changed = dispatcher.dispatch({ target: "command", name: "reload-plugins", args: "" });
  const changedReq = (await reader.next())!;
  {
    const req = changedReq;
    const armed = await reloadControl(req, "reload-arm", { op: "reload-arm", id: req.id, session: SESSION,
      command: "reload-plugins", args: "", before });
    check("a session-bearing reader arms its one pending reload", armed.code === 0 && armed.stdout === "armed\n", armed);
    const handed = await reloadControl(req, "reload-handoff", { op: "reload-handoff", id: req.id, session: SESSION,
      command: "reload-plugins", args: "", before, outcome: "applied", after: { digest: "1a2b3c4d", count: 9 }, changed: true });
    check("a changed post-reload list resolves before the replacement hello", handed.code === 0 && handed.stdout === "taken\n", handed);
  }
  check("attached success equals the structured plugin-reload success output", JSON.stringify(await changed) ===
    JSON.stringify({ output: PLUGIN_RELOAD_SUCCESS }), await changed);

  const same = dispatcher.dispatch({ target: "command", name: "reload-plugins", args: "" });
  const sameReq = (await reader.next())!;
  {
    const req = sameReq;
    await reloadControl(req, "reload-arm", { op: "reload-arm", id: req.id, session: SESSION,
      command: "reload-plugins", args: "", before });
    await reloadControl(req, "reload-handoff", { op: "reload-handoff", id: req.id, session: SESSION,
      command: "reload-plugins", args: "", before, outcome: "applied", after: before, changed: false });
  }
  check("a proven unchanged list uses the same successful reload output", JSON.stringify(await same) ===
    JSON.stringify({ output: PLUGIN_RELOAD_SUCCESS }), await same);
  const duplicate = await reloadControl(sameReq, "reload-handoff", { op: "reload-handoff", id: sameReq.id, session: SESSION,
    command: "reload-plugins", args: "", before, outcome: "applied", after: before, changed: false });
  check("a duplicate reload handoff is unknown and cannot resolve twice", duplicate.code === 0 && duplicate.stdout === "unknown\n", duplicate);

  const otherSession = "1f8fad5b-d9cb-469f-a165-70867728950e";
  const cross = settled(dispatcher.dispatch({ target: "command", name: "reload-plugins", args: "" }));
  const crossReq = (await reader.next())!;
  await reloadControl(crossReq, "reload-arm", { op: "reload-arm", id: crossReq.id, session: SESSION,
    command: "reload-plugins", args: "", before });
  const mismatched = await reloadControl(crossReq, "reload-handoff", { op: "reload-handoff", id: crossReq.id, session: otherSession,
    command: "reload-plugins", args: "", before, outcome: "applied", after: before, changed: false });
  check("a cross-session reload handoff is mismatched and cannot claim success", mismatched.code === 0 && mismatched.stdout === "mismatch\n", mismatched);
  await answer(crossReq, { op: "error", reason: "cross-session handoff refused" });
  await cross;

  const uncertain = settled(dispatcher.dispatch({ target: "command", name: "reload-plugins", args: "" }));
  const uncertainReq = (await reader.next())!;
  await reloadControl(uncertainReq, "reload-arm", { op: "reload-arm", id: uncertainReq.id, session: SESSION,
    command: "reload-plugins", args: "", before });
  await reloadControl(uncertainReq, "reload-handoff", { op: "reload-handoff", id: uncertainReq.id, session: SESSION,
    command: "reload-plugins", args: "", before, outcome: "uncertain" });
  check("an uncertain post-reload read uses the required reason", refusal(await uncertain).includes(
    "Claude Code started reloading its plugins, but Cotal could not confirm the result. Check the session."), await uncertain);
}

/** Queue one turn and take it, with `mod` answering the prompt request the reader printed. */
async function turnRun(args: Record<string, unknown>, mod: (req: Request) => Promise<unknown>): Promise<{ state?: CommandState; seen?: Request }> {
  const { call, lane } = laneOver(dispatcher);
  const queued = await call("turn", args);
  if (!queued.ok) return {};
  const taking = lane.dispatchNext();
  const seen = await reader?.next();
  if (seen) await mod(seen);
  await Promise.race([taking, wait(3_000)]);
  const read = await call("command-state", { id: (queued.value as { id: string }).id });
  return { state: read.ok ? (read.value as { state: CommandState }).state : undefined, seen };
}

async function turning(): Promise<void> {
  const said = await turnRun({ text: "hello there" }, (r) => answer(r, { op: "prompt", outcome: "submitted" }));
  check("a turn asks the mod to submit the owner's words as they are", said.seen?.op === "prompt" && said.seen.text === "hello there", said.seen);
  check("a submitted prompt reads started", JSON.stringify(said.state) === '{"kind":"started"}', said.state);
  const dropped = await turnRun({ text: "hello" }, (r) => answer(r, { op: "prompt", outcome: "refused", reason: "a Stop stands" }));
  check("a prompt Claude drops reads refused, failed-precondition, with Claude's reason",
    JSON.stringify(dropped.state) === JSON.stringify({ kind: "refused", code: "failed-precondition", message: "a Stop stands" }), dropped.state);
  const red = Buffer.from("not really a png").toString("base64");
  const pictured = await turnRun({ text: "what is this?", images: [{ mimeType: "image/png", data: red }, { mimeType: "image/webp", data: red }] },
    (r) => answer(r, { op: "prompt", outcome: "submitted" }));
  const text = String(pictured.seen?.text ?? "");
  const paths = [...text.matchAll(/\[Image (\d): (.+)\]/g)].map((m) => m[2]!);
  check("a turn's images are named after its words, one line each",
    paths.length === 2 && text === `what is this?\n\n[Image 1: ${paths[0]}]\n\n[Image 2: ${paths[1]}]`, text);
  check("each image is a new owner-only file in the seat's folder, with its bytes and its type's extension",
    paths.every((p) => dirname(p) === imageDir && (statSync(p).mode & 0o777) === 0o600 && readFileSync(p).toString() === "not really a png") &&
      paths[0]!.endsWith("-1.png") && paths[1]!.endsWith("-2.webp"), paths);
  const only = await turnRun({ text: "", images: [{ mimeType: "image/gif", data: red }] }, (r) => answer(r, { op: "prompt", outcome: "submitted" }));
  check("a turn of an image alone names just the image", /^\[Image 1: .+-1\.gif\]$/.test(String(only.seen?.text)), only.seen?.text);
  const blind = laneOver(claudeCommands({ feed: () => feed, interrupting: () => undefined, warn: () => {} }));
  const noImages = await blind.call("turn", { text: "look", images: [{ mimeType: "image/png", data: red }] });
  check("with no image folder, a turn with images is unimplemented", /^unimplemented\/not-executed: .*takes no images/.test(refusal(noImages)), refusal(noImages));
}

/** Steer (`steer.ts`): the run the event plane has open names the prompt the mod checks, and the
 *  mod's answer decides whether the words count as handed over. */
async function steering(): Promise<void> {
  let open: { threadId: string; runId: string; promptId: string } | undefined;
  let armed = false;
  const steer = claudeCommands({ feed: () => feed, interrupting: () => undefined, warn: () => {}, steer: { armed: () => armed, openTurn: () => open } }).steer!;
  check("a seat that publishes no activity serves no steer, and says why", /publishes no activity/.test(steer.unsupported?.() ?? ""), steer.unsupported?.());
  check("a dispatcher given no event plane has no steer", claudeCommands({ feed: () => feed, interrupting: () => undefined, warn: () => {} }).steer === undefined);
  armed = true;
  check("with a mod and an event plane, steer is served", steer.unsupported?.() === undefined, steer.unsupported?.());
  const target = (run: { threadId: string; runId: string }): unknown => {
    try {
      return steer.steerTarget(run);
    } catch (e) {
      return e instanceof SteerRefused ? `refused: ${e.message}` : e;
    }
  };
  check("with no run a prompt began open, a steer is refused before the mod is asked", target({ threadId: "s1", runId: "r1" }) === "refused: no run a prompt began is open", target({ threadId: "s1", runId: "r1" }));
  open = { threadId: "s1", runId: "r1", promptId: "p1" };
  check("a steer naming another run or another session is refused",
    target({ threadId: "s1", runId: "r0" }) === "refused: the run open now is another one" && target({ threadId: "s0", runId: "r1" }) === "refused: the run open now is another one");
  // A steer the mod answered `queued` resolves with the words pending, and the seat then asks the mod to
  // settle them. The mod this suite plays reads that request and answers it, so it never stays parked
  // in front of the next request.
  const outcome = async (mod: Record<string, unknown>): Promise<{ seen?: Request; result: unknown }> => {
    const handing = steer.steer(steer.steerTarget({ threadId: "s1", runId: "r1" }), { id: "st1", text: "use tabs" }).then((v) => v as unknown, (e: unknown) => e);
    const seen = await reader?.next();
    if (seen) await answer(seen, mod);
    const result = await handing;
    const held = (result as { pending?: Promise<string> } | undefined)?.pending;
    if (!held) return { seen, result };
    held.catch(() => {});
    const asked = await reader?.next();
    if (asked) await answer(asked, { op: "settle", outcome: "appended", row: STORED });
    await Promise.race([held, wait(3_000)]);
    return { seen, result: "queued" };
  };
  const queued = await outcome({ op: "steer", outcome: "queued" });
  check("the mod is asked to steer with the words and the prompt the open run began with", queued.seen?.op === "steer" && queued.seen.text === "use tabs" && queued.seen.prompt === "p1", queued.seen);
  check("a queued answer hands the words over", queued.result === "queued", queued.result);
  const refusedByMod = await outcome({ op: "steer", outcome: "refused", reason: "the turn running now began with another prompt" });
  check("the mod's refusal is a refusal: nothing was queued",
    refusedByMod.result instanceof SteerRefused && refusedByMod.result.message === "the turn running now began with another prompt", refusedByMod.result);
  const failedMod = await outcome({ op: "error", reason: "$.session.info threw" });
  check("a mod that failed leaves the outcome unknown, never a refusal",
    failedMod.result instanceof Error && !(failedMod.result instanceof SteerRefused) && /\$\.session\.info threw/.test(failedMod.result.message), failedMod.result);
}

/** After the mod answered a steer `queued`, the seat asks it to settle the words (`settle`), and `steer`
 *  resolves with that answer as `pending`: the mod holds the words in its own list until it stores them
 *  in the turn or the turn ends without them. The last two cells are the reproduction of the defect,
 *  through the shipped lane: the words are accepted, the turn is stopped before any tool call, and
 *  neither the first answer nor the repeat may read delivered. */
async function settling(): Promise<void> {
  const OPEN = { threadId: "s1", runId: "r1", promptId: "p1" };
  const RUN = { threadId: "s1", runId: "r1" };
  const dispatch = claudeCommands({ feed: () => feed, interrupting: () => undefined, warn: () => {}, steer: { armed: () => true, openTurn: () => OPEN } }).steer!;
  check("a steer on the plugin seat names how its words reach the turn: at the next tool boundary, as the owner's note",
    (dispatch as unknown as { reach?: string }).reach === "tool-boundary" && (dispatch as unknown as { as?: string }).as === "note", dispatch);
  let n = 0;
  type Pending = { pending?: Promise<unknown> } | undefined;
  const queue = async (text: string): Promise<{ req?: Request; handed: unknown }> => {
    const handing = dispatch.steer(dispatch.steerTarget(RUN), { id: `st${++n}`, text }).then((v) => v as unknown as Pending, (e: unknown) => e);
    const req = await reader?.next();
    if (req) await answer(req, { op: "steer", outcome: "queued" });
    const handed = await handing;
    // A settle the mod answers `unknown` rejects `pending` before the cell reads it, which Node ends the
    // process for unless a handler is already attached; the cell still reads the rejection through it.
    (handed as Pending)?.pending?.catch(() => {});
    return { req, handed };
  };
  const pendingOf = (handed: unknown): Promise<unknown> | undefined => (handed as Pending)?.pending;
  // A settled steer reads as JSON, so a cell compares the whole value.
  const outcomeOf = (p: Promise<unknown> | undefined): Promise<unknown> => (p ? p.then((v) => JSON.stringify(v), (e: unknown) => e) : Promise.resolve("no pending"));
  const APPENDED = JSON.stringify({ outcome: "appended", messageId: `${STORED}#0` });
  const DROPPED = JSON.stringify({ outcome: "dropped" });
  const settle = async (outcome: string, text: string): Promise<{ asked?: Request; req?: Request; result: unknown }> => {
    const a = await queue(text);
    const asked = await reader?.next();
    if (asked) await answer(asked, { op: "settle", outcome, ...(outcome === "appended" ? { row: STORED } : {}) });
    return { asked, req: a.req, result: await Promise.race([outcomeOf(pendingOf(a.handed)), wait(3_000).then(() => "still parked")]) };
  };

  const a = await queue("use tabs");
  const asked = await reader?.next();
  check("once the mod queued the words, the seat asks it to settle them, naming the steer's own request", asked?.op === "settle" && asked.steer === a.req?.id, asked);
  const parked = outcomeOf(pendingOf(a.handed));
  let done = false;
  void parked.then(() => { done = true; });
  await wait(100);
  check("steer resolves at once with its words pending, and nothing has settled", typeof pendingOf(a.handed)?.then === "function" && !done, a.handed);
  if (asked) await answer(asked, { op: "settle", outcome: "appended", row: STORED });
  const appended = await Promise.race([parked, wait(3_000).then(() => "still parked")]);
  check("the mod's appended settles the words as appended, named by the message the event mapper gives the row it stored", appended === APPENDED && appended === JSON.stringify({ outcome: "appended", messageId: steerMessageId(STORED) }), appended);

  const dropped = await settle("dropped", "no semicolons");
  check("the mod's dropped settles the words as dropped", dropped.result === DROPPED, dropped.result);
  const foreign = await settle("unknown", "tabs again");
  check("a mod that does not hold the steer leaves the words unknown, never appended and never a refusal",
    foreign.result instanceof Error && !(foreign.result instanceof SteerRefused), foreign.result);

  const first = await queue("held words");
  const askedFirst = await reader?.next();
  const second = await queue("second words");
  const askedSecond = await reader?.next();
  if (askedSecond) await answer(askedSecond, { op: "settle", outcome: "appended", row: STORED });
  if (askedFirst) await answer(askedFirst, { op: "settle", outcome: "dropped" });
  const both = await Promise.race([Promise.all([outcomeOf(pendingOf(first.handed)), outcomeOf(pendingOf(second.handed))]), wait(3_000).then(() => "still parked")]);
  check("two steers parked at once settle each under its own request, whichever the mod answers first",
    askedFirst?.steer === first.req?.id && askedSecond?.steer === second.req?.id && JSON.stringify(both) === JSON.stringify([DROPPED, APPENDED]), { both, askedFirst, askedSecond });

  const left = await queue("lost with the reader");
  const askedLeft = await reader?.next();
  const leaving = outcomeOf(pendingOf(left.handed));
  reader!.child.kill("SIGTERM");
  await until(() => feed.unsupported() !== undefined);
  const gone = await Promise.race([leaving, wait(3_000).then(() => "still parked")]);
  check("the reader leaving with a settle parked reads unknown, never appended", askedLeft?.op === "settle" && gone instanceof Error && !(gone instanceof SteerRefused) && /reader disconnected/.test(gone.message), gone);
  reader = startReader("2.1.330");
  await until(() => feed.unsupported() === undefined);

  const lane = new SteerLane<unknown>({ warn: () => {} }).attach(dispatch as never);
  const key = "plugin-steer-key-0001";
  const asking = (envelopeId: string) => lane.steer({ key, text: "use tabs", run: RUN, envelopeId }, { deadlineMs: 25_000, receivedAt: performance.now() });
  const accepted = asking("env-1");
  const hand = await reader?.next();
  if (hand) await answer(hand, { op: "steer", outcome: "queued" });
  const firstAnswer = await Promise.race([accepted, wait(3_000).then(() => undefined)]);
  const stopped = await reader?.next();
  if (stopped) await answer(stopped, { op: "settle", outcome: "dropped" });
  await wait(100);
  const repeat = await Promise.race([asking("env-2"), wait(3_000).then(() => undefined)]);
  const verdict = (a: Awaited<typeof accepted> | undefined): string => (a === undefined ? "no answer" : a.ok ? `ok/${a.delivered}` : `${a.code}/${a.outcome}/${(a.detail as { state?: string } | undefined)?.state}`);
  check("reproduction: words accepted by the mod and the turn stopped before any tool call: the first answer is pending, never delivered", verdict(firstAnswer) === "unavailable/unknown/pending", verdict(firstAnswer));
  check("reproduction: ...and the repeat under the key reads refused, failed-precondition, not executed: the words were dropped", verdict(repeat) === "failed-precondition/not-executed/refused", verdict(repeat));
}

async function usageReading(): Promise<void> {
  const { call } = laneOver(dispatcher);
  const ask = async (frame: Record<string, unknown>): Promise<Reply> => {
    const p = call("usage");
    const req = await reader!.next();
    await answer(req!, frame);
    return p;
  };
  const full = await ask({ op: "usage", window: 200000, tokens: 1234, usd: 0.5 });
  check("usage carries Claude's context tokens over its window, and its cost in USD",
    full.ok && JSON.stringify(full.value) === JSON.stringify({ supported: true, context: { used: 1234, size: 200000 }, cost: { amount: 0.5, currency: "USD" } }), full);
  const fresh = await ask({ op: "usage", window: 200000 });
  check("before Claude's first response, usage reports nothing it has not given", fresh.ok && JSON.stringify(fresh.value) === '{"supported":true}', fresh);
  const none = laneOver(claudeCommands({ feed: () => undefined, interrupting: () => undefined, warn: () => {} }));
  const off = await none.call("usage");
  check("with no command mod, usage answers supported: false", off.ok && JSON.stringify(off.value) === '{"supported":false}', off);
  const offTurn = await none.call("turn", { text: "hi" });
  check("with no command mod, turn is unimplemented naming the cause", /^unimplemented\/not-executed: .*named no Claude Code process/.test(refusal(offTurn)), refusal(offTurn));
}

/** An owner's turn the seat's event plane also publishes is marked `published` in the read-back
 *  store, read at admission (SPEC 13.22). Claude Code records the prompt as a human turn and the
 *  plane publishes it as a user message, so the mark follows whether the plane is armed. */
async function published(): Promise<void> {
  let armed = true;
  const d = claudeCommands({ feed: () => feed, interrupting: () => undefined, warn: () => {}, publishes: () => armed });
  const store = createSentStore({ authed: true });
  const lane = createCommandLane(d, () => {}, undefined, store);
  const ctx = (args: Record<string, unknown>) => ({ request: { args }, principal: { owner: "u_a", actor: "coder", uid: "u".repeat(26), runtimeId: "r" }, caller: { owner: "u_a", actor: "web", uid: "w".repeat(26) } }) as never;
  const call = (command: string, args: Record<string, unknown>) => lane.handlers.find((h) => h.command === command)!.handler(ctx(args)) as Promise<unknown>;
  const turnOf = async (text: string): Promise<{ published?: true } | undefined> => {
    const { id } = (await call("turn", { text })) as { id: string };
    const list = (await store.handlers.find((h) => h.command === "sent")!.handler(ctx({}))) as { items: { id: string; published?: true }[] };
    return list.items.find((x) => x.id === id);
  };
  check("with the event plane armed, an owner's turn is kept published", (await turnOf("with the plane"))?.published === true);
  armed = false;
  check("with no plane, it is kept without the mark", (await turnOf("without"))?.published === undefined);
  lane.close();
}

const CATALOG = { models: [{ id: "opus", name: "Opus", variants: [{ name: "low" }, { name: "high" }] }, { id: "haiku", name: "Haiku" }] };

/** The model switch through the shipped model lane, as alice's interactive session calls her seat. */
async function switching(): Promise<void> {
  let reads = 0;
  let listing: () => Promise<typeof CATALOG> = async () => CATALOG;
  const switcher = claudeCommands({
    feed: () => feed, interrupting: () => undefined, warn: () => {}, bounds: BOUNDS,
    models: { catalog: () => { reads++; return listing(); }, launchEffort: "high" },
  });
  const lane = createModelLane(switcher, { show: async () => {}, warn: () => {} });
  const ctx = (args: Record<string, unknown>) => ({ request: { args }, principal: { owner: "alice", actor: "seat" }, caller: { owner: "alice", actor: "web" } });
  /** Ask for a switch; `frame` answers what the reader printed, or nothing is answered. */
  const ask = async (args: Record<string, unknown>, frame?: (req: Request) => Record<string, unknown>): Promise<{ reply: Reply; seen?: Request }> => {
    const p = settled(Promise.resolve().then(() => lane.handler.handler(ctx(args) as never)));
    const seen = frame ? await reader!.next() : undefined;
    if (seen && frame) await answer(seen, frame(seen));
    return { reply: await Promise.race([p, wait(3_000).then((): Reply => ({ ok: false, error: new Error("no reply within 3 s") }))]), seen };
  };
  const took = (req: Request) => ({ op: "model", model: req.model ?? "claude-opus-5-5", ...(req.effort !== undefined ? { effort: req.effort } : {}) });

  const both = await ask({ model: "opus", variant: "low" }, took);
  check("a listed model and effort reach the mod as its model request", both.seen?.op === "model" && both.seen.model === "opus" && both.seen.effort === "low", both.seen);
  check("...and the switch answers what later turns run", both.reply.ok && JSON.stringify(both.reply.value) === '{"model":"opus","variant":"low"}', both.reply);
  const kept = await ask({ model: "opus" }, took);
  check("a switch naming no effort sends none and answers the launch effort, which stays in force",
    kept.seen !== undefined && !("effort" in kept.seen) && kept.reply.ok && JSON.stringify(kept.reply.value) === '{"model":"opus","variant":"high"}', [kept.seen, kept.reply]);
  const plain = await ask({ model: "haiku" }, took);
  check("...and no effort on a model claude lists without one", plain.reply.ok && JSON.stringify(plain.reply.value) === '{"model":"haiku"}', plain.reply);
  const read = reads;
  const effortOnly = await ask({ variant: "low" }, took);
  check("an effort alone reads no list and keeps the model the mod runs",
    reads === read && effortOnly.seen !== undefined && !("model" in effortOnly.seen) && effortOnly.reply.ok && JSON.stringify(effortOnly.reply.value) === '{"model":"claude-opus-5-5","variant":"low"}', [reads, effortOnly]);
  const unknown = await ask({ model: "sonnet-9" });
  check("a model claude does not list is not-found, and the mod is sent nothing", /^not-found\/not-executed: .*claude lists no model "sonnet-9"/.test(refusal(unknown.reply)), refusal(unknown.reply));
  const effortless = await ask({ model: "haiku", variant: "low" });
  check("an effort claude does not list for the model is not-found", /^not-found\/not-executed: .*no effort "low" for haiku/.test(refusal(effortless.reply)), refusal(effortless.reply));
  listing = async () => { throw new Error("claude is not logged in"); };
  const unread = await ask({ model: "opus" });
  check("a list that does not read is failed-precondition, and nothing switched", /^failed-precondition\/not-executed: .*did not read, so nothing switched: claude is not logged in/.test(refusal(unread.reply)), refusal(unread.reply));
  listing = async () => CATALOG;
  const other = await ask({ model: "opus", variant: "low" }, () => ({ op: "model", model: "haiku" }));
  check("a mod that took another switch is internal, outcome unknown", /^internal\/unknown: .*took haiku at effort unset, not the switch it was sent/.test(refusal(other.reply)), refusal(other.reply));
  const silent = await ask({ model: "opus" }, () => ({ op: "error", reason: "unused" }));
  check("a mod that cannot serve the switch is internal, outcome unknown", /^internal\/unknown: .*the command mod failed: unused/.test(refusal(silent.reply)), refusal(silent.reply));
}

/** The model choices /model and /effort offer: the catalog `claude` lists for the login, read once. */
async function choosing(): Promise<void> {
  let reads = 0;
  const chooser = claudeCommands({ feed: () => feed, interrupting: () => undefined, warn: () => {}, bounds: BOUNDS,
    models: { catalog: async () => { reads++; return CATALOG; } } });
  const listed = await chooser.listModelChoices!(AbortSignal.timeout(1_000));
  await chooser.listModelChoices!(AbortSignal.timeout(1_000));
  check("model choices list each model claude lists with its efforts, reading the catalog once",
    JSON.stringify(listed) === JSON.stringify([{ model: "opus", variants: ["low", "high"] }, { model: "haiku", variants: [] }]) && reads === 1, [listed, reads]);
}

async function interrupting(): Promise<void> {
  const { call } = laneOver(dispatcher);
  const ask = async (frame: Record<string, unknown> | undefined): Promise<Reply> => {
    const p = call("interrupt");
    const req = await reader!.next();
    if (frame) await answer(req!, frame);
    return Promise.race([p, wait(3_000).then((): Reply => ({ ok: false, error: new Error("no reply within 3 s") }))]);
  };
  const stopped = await ask({ op: "interrupt", outcome: "interrupted" });
  check("an interrupt the mod made answers interrupted and ends the seat's turn",
    stopped.ok && JSON.stringify(stopped.value) === '{"state":"interrupted"}' && interrupted === 1, [stopped, interrupted]);
  const idle = await ask({ op: "interrupt", outcome: "idle" });
  check("with no turn running it answers idle and ends nothing", idle.ok && JSON.stringify(idle.value) === '{"state":"idle"}' && interrupted === 1, [idle, interrupted]);
  const leftover = await ask({ op: "interrupt", outcome: "interrupted", reason: "a tool is still running" });
  check("a tool left running still answers interrupted, and the seat's log names it",
    leftover.ok && JSON.stringify(leftover.value) === '{"state":"interrupted"}' && warnings.some((w) => w.includes("a tool is still running")), [leftover, warnings]);
  const broken = await ask({ op: "error", reason: "$.turn.abort threw" });
  check("an interrupt the mod could not serve is internal, outcome unknown", /^internal\/unknown: .*\$\.turn\.abort threw/.test(refusal(broken)), refusal(broken));
  const silent = await ask(undefined);
  check("an interrupt with no answer within its bound is internal, outcome unknown", /^internal\/unknown: .*did not answer within 0\.4 s/.test(refusal(silent)), refusal(silent));
}

/** `turn-now` on the plugin seat: the open run's prompt names the turn, and the mod is asked to stop
 *  that prompt's turn only. */
async function turningNow(): Promise<void> {
  let open: { threadId: string; runId: string; promptId: string } | undefined = { threadId: "t", runId: "r1", promptId: "p1" };
  const now = claudeCommands({ feed: () => feed, interrupting: () => async () => {}, warn: () => {}, bounds: BOUNDS, openTurn: () => open });
  check("a seat given its plane's open run serves turn-now", servedCommands(now).turnNow === true, servedCommands(now));
  check("a seat given no open run serves no turn-now", servedCommands(dispatcher).turnNow === undefined, servedCommands(dispatcher));
  check("the running turn is named by the prompt its run began with", now.running?.() === "p1");
  open = undefined;
  check("with no run open, none is named", now.running?.() === undefined);
  const p = settled(now.interrupt!("p1"));
  const req = await reader!.next();
  check("the stop asks the mod for that prompt's turn only", req?.op === "interrupt" && req.prompt === "p1", req);
  if (req) await answer(req, { op: "interrupt", outcome: "idle" });
  const r = await Promise.race([p, wait(3_000).then((): Reply => ({ ok: false, error: new Error("no reply within 3 s") }))]);
  check("a mod that found another turn answers idle", r.ok && r.value === "idle", r);
  const plain = settled(now.interrupt!());
  const bare = await reader!.next();
  check("a plain interrupt names no prompt", bare?.op === "interrupt" && !("prompt" in bare), bare);
  if (bare) await answer(bare, { op: "interrupt", outcome: "idle" });
  await plain;
}

async function readerLeaves(): Promise<void> {
  const { call, lane, run } = laneOver(dispatcher);
  const gone = await run("deploy", "", async () => { reader!.child.kill("SIGTERM"); });
  check("a run whose reader leaves before it answers reads unknown", gone.state?.kind === "unknown" && /reader disconnected/.test(gone.state.message), gone.state);
  reader = startReader("2.1.330");
  await until(() => feed.unsupported() === undefined);
  const queued = await call("command", { target: "command", name: "deploy" });
  const queuedTurn = await call("turn", { text: "hi" });
  reader.child.kill("SIGTERM");
  await until(() => feed.unsupported() !== undefined);
  reader = undefined;
  await lane.dispatchNext();
  await lane.dispatchNext();
  const stateOf = async (r: Reply) => {
    const state = r.ok ? await call("command-state", { id: (r.value as { id: string }).id }) : r;
    return state.ok ? (state.value as { state: CommandState }).state : undefined;
  };
  const s = await stateOf(queued);
  check("a command queued while the mod served and taken after it left reads refused, failed-precondition, naming the cause",
    s?.kind === "refused" && s.code === "failed-precondition" && /the command mod is not running/.test(s.message), s);
  const t = await stateOf(queuedTurn);
  check("...and so does a turn",
    t?.kind === "refused" && t.code === "failed-precondition" && /the command mod is not running/.test(t.message), t);
}

/** A seat the queue drives: its presence status, its queue, and each dispatch the suite settles. */
class FakeSeat extends EventEmitter {
  status: PresenceStatus = "idle";
  readonly queue: string[] = [];
  readonly taken: string[] = [];
  readonly settle: ((d: CommandDispatch) => void)[] = [];
  get queuedCommands(): number { return this.queue.length; }
  dispatchNextCommand(): Promise<CommandDispatch> {
    this.taken.push(this.queue.shift()!);
    return new Promise((resolve) => this.settle.push(resolve));
  }
}

async function queueing(): Promise<void> {
  const seat = new FakeSeat();
  const turns = commandTurns(seat as never);
  seat.queue.push("a");
  seat.emit("command");
  check("an idle seat takes a queued command at once", seat.taken.join() === "a");
  seat.queue.push("b");
  seat.emit("command");
  seat.settle.shift()!("dispatched");
  await wait(200);
  check("the next command waits while the one before it starts its turn", seat.taken.join() === "a");
  seat.status = "working";
  await wait(1_100);
  check("a seat running a turn takes no command", seat.taken.join() === "a");
  seat.status = "idle";
  turns.idle();
  check("the turn's end takes the next command", seat.taken.join() === "a,b");
  seat.settle.shift()!("failed");
  seat.queue.push("reload-plugins");
  seat.status = "waiting";
  seat.emit("command");
  await wait(50);
  check("a seat waiting on a dialog takes no command", seat.taken.join() === "a,b");
  seat.status = "idle";
  seat.emit("command");
  check("a queued reload follows the same idle-only queue and is taken once", seat.taken.join() === "a,b,reload-plugins", seat.taken);
}

const cfg: AgentConfig = {
  space: "smoke", name: "seat", servers: "nats://127.0.0.1:1", kind: "agent", tls: false,
  subscribe: [], allowSubscribe: [], allowPublish: [],
};

async function hookTurns(): Promise<void> {
  const agent = new MeshAgent(cfg);
  (agent as unknown as { ep: unknown }).ep = {
    principal: { owner: "local", actor: "seat" },
    setStatus: async () => {}, setCondition: async () => {}, noteActivity() {}, setActivity: async () => {}, setAttention: async () => {},
    joinedChannels: () => [], getChannelConfig: () => undefined,
    invokeService: async () => ({ reply: { ok: true, data: { turns: [] } } }),
  };
  (agent as unknown as { _connected: boolean })._connected = true;
  let idles = 0;
  const claude = createClaudeHandle({ idle: () => { idles++; } });
  const frame = (name: string): HookEvent => ({ hook_event_name: name, transcript_path: join(scratch, "none.jsonl") });
  await claude.handle(agent, frame("UserPromptSubmit"));
  const end = claude.interrupting(agent);
  await end();
  check("a remote interrupt ends the hooks' open turn: the seat reads idle and the queue is told", agent.status === "idle" && idles === 1, [agent.status, idles]);
  await claude.handle(agent, frame("UserPromptSubmit"));
  const stale = claude.interrupting(agent);
  await claude.handle(agent, frame("Stop"));
  check("a turn's Stop tells the queue", agent.status === "idle" && idles === 2, [agent.status, idles]);
  await claude.handle(agent, frame("UserPromptSubmit"));
  await stale();
  check("an interrupt's end leaves a turn that opened after it working", agent.status === "working" && idles === 2, [agent.status, idles]);
}

try {
  feed = await openCommandFeed(process.pid, { warn: (msg) => warnings.push(msg) });
  await unsupported();
  await watching();
  await listing();
  await running();
  await reloading();
  await turning();
  await steering();
  await settling();
  await published();
  await usageReading();
  await switching();
  await choosing();
  await interrupting();
  await turningNow();
  await readerLeaves();
  await queueing();
  await hookTurns();
  feed.close();
  console.log("command-dispatcher.smoke: done");
} catch (e) {
  check("the suite ran to its end", false, (e as Error).stack);
} finally {
  for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  rmSync(scratch, { recursive: true, force: true });
  check(`the suite ran its ${EXPECTED_CELLS} cells`, passed() + failed() === EXPECTED_CELLS, passed() + failed());
  finish();
  process.exit();
}
