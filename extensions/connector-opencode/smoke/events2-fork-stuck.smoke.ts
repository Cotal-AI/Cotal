/**
 * A FORKED OPENCODE 2.x SEAT LEFT ON THE FORK NOTICE PUBLISHES AGAIN AFTER AN UPGRADE.
 *
 * Before the fix for issue 12642 a forked seat could save its read position on OpenCode's fork notice,
 * `msg_fork_notice_<fork id>:-1`, which matches no record the source hands over. Such a seat published
 * nothing again. This suite makes that state the way it arose: a forked seat on this code publishes the
 * inherited turn, opens a run for the next one and streams part of its answer, and stops there. While it
 * is down, the turn is finished in the session and the seat's saved position is put back on the fork
 * notice, the position the old source wrote. The seat then starts again on the same session and a
 * further turn is written.
 *
 * Expected: the run and the streamed message left open are closed once, nothing from the copies or the
 * turn finished while the seat was down is published, and the further turn is published once, in a run
 * of its own. Turns a stuck seat never showed stay unpublished; nothing is replayed.
 *
 * Three seats run the same scenario and differ only in how the session recorded the turn left open: it
 * finished, it failed, or it records no end. The run left open closes as the session recorded that
 * turn: RUN_FINISHED, RUN_ERROR, or the RUN_FINISHED that a turn cut off gets, which claims no outcome.
 * A fourth seat restarts while that turn is still running and the turn ends after the restart: its run
 * closes as cut off, and the rest of the turn is published once, in a run of its own. Two more seats
 * restart mid-turn with the running answer already in the list: as an empty text, or as a tool still
 * running. The tool seat's log holds what an unfixed release leaves: no classification for the running
 * tool, whose call it never published. The call and its result are then published once after the restart.
 * A run that closes as cut off carries no `outcome`.
 *
 * Two seats test which turn's end is read. In one, the turn left open records no end and a later turn
 * written while the seat was down fails: the run closes as cut off, not with the later failure. In the
 * other, the list holds two fork notices with a finished turn between them and the position names the
 * second; the turn after it fails, so the run closes with RUN_ERROR only if that turn's end is read.
 *
 * Two seats bound the repair. Their log also names a streamed message the delta journal never recorded,
 * so the close is refused and the plane starts again. In one the name is taken out after two refused
 * starts, and the third publishes the close. In the other it stays: three starts try the repair and no
 * fourth does, and the seat logs its stuck position once. The log gives a repeated refusal once a minute
 * at most, so the starts are counted by their reads of the message list. Nothing else reads it while the
 * plane is down.
 *
 * A fake OpenCode 2.x server answers the fork and message routes as `events2-fork.smoke.ts` does. No
 * OpenCode program runs. The output is closed: labels, booleans and counts.
 *
 * Run: pnpm smoke:opencode2-events-fork-stuck   (needs nats-server on PATH; starts its own broker)
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, isReachable, mintLifecycleUid, seedChannelRegistry } from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, skipSuite, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { opencodeConnector } from "../src/extension.js";
import { setupCotal } from "../src/plugin2.js";
import type { OpenCode2Message } from "../src/agui-source2.js";
import { fakeOpenCode2Context } from "./_boot-plugin.js";

if (process.platform !== "linux") skipSuite("approved OpenCode forks are launched on Linux only");
const { check, finish, passed, failed } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const PORT = await freePort();
const servers = `nats://127.0.0.1:${PORT}`;
const SPACE = "oc2stuck";
type Outcome = "succeeded" | "failed" | "unended" | "midturn";
/** One seat's scenario. `prefix` heads its labels; `inflight` is what the running answer already holds in
 *  the list at the restart; `laterFailed` writes a further turn that fails while the seat is down;
 *  `secondNotice` puts a second fork notice in the list, with a finished turn between the two, and the saved
 *  position on the second. */
type Arm = {
  actor: string;
  outcome: Outcome;
  prefix: string;
  terminal: string;
  inflight?: "text" | "tool";
  laterFailed?: true;
  secondNotice?: true;
  /** How many starts fail to publish the repair: the log also names a streamed message the delta journal
   *  never recorded, so the close is refused, until the cell takes that name out after `failClose` starts. */
  failClose?: 2 | 3;
};
const ARMS: Arm[] = [
  { actor: "stuck", outcome: "succeeded", prefix: "", terminal: "terminal:a turn the session recorded as finished closes its run with RUN_FINISHED" },
  { actor: "stuckfailed", outcome: "failed", prefix: "failed", terminal: "terminal:a turn the session recorded as failed closes its run with RUN_ERROR" },
  { actor: "stuckunended", outcome: "unended", prefix: "unended", terminal: "terminal:a turn the session records no end for closes its run with RUN_FINISHED, claiming no outcome" },
  { actor: "stuckmidturn", outcome: "midturn", prefix: "midturn", terminal: "terminal:a turn still running at the restart closes its run with RUN_FINISHED, claiming no outcome" },
  { actor: "stuckmidtext", outcome: "midturn", prefix: "midturn-text", inflight: "text",
    terminal: "midturn-text:terminal:a turn still running at the restart, its answer in the list as an empty text, closes its run with RUN_FINISHED, claiming no outcome" },
  { actor: "stuckmidtool", outcome: "midturn", prefix: "midturn-tool", inflight: "tool",
    terminal: "midturn-tool:terminal:a turn still running at the restart, a tool of it running, closes its run with RUN_FINISHED, claiming no outcome" },
  { actor: "stucklater", outcome: "unended", prefix: "unended-then-failed", laterFailed: true,
    terminal: "unended-then-failed:terminal:a turn with no end, followed by a turn that failed, closes its run with RUN_FINISHED, claiming no outcome" },
  { actor: "stucknotice2", outcome: "failed", prefix: "second-notice", secondNotice: true,
    terminal: "second-notice:terminal:the turn after the notice the position names failed and closes its run with RUN_ERROR, not as the first notice's finished turn or as cut off" },
  { actor: "stuckfail2", outcome: "succeeded", prefix: "close-fails-twice", failClose: 2,
    terminal: "close-fails-twice:terminal:a turn the session recorded as finished closes its run with RUN_FINISHED at the third attempt" },
  { actor: "stuckfail3", outcome: "succeeded", prefix: "close-fails-thrice", failClose: 3, terminal: "" },
];

/** A streamed message the log names as open and the delta journal never recorded: no END can be made for
 *  it, so the close of the run is refused while the log names it. */
const UNRECORDED = "stream:msg_unrecorded:text:0";

/** What the plugin writes to stderr, line by line, still written through. */
const stderrLines: string[] = [];
const writeStderr = process.stderr.write.bind(process.stderr);
process.stderr.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => {
  stderrLines.push(...String(chunk).split("\n").filter(Boolean));
  return (writeStderr as (c: string | Uint8Array, ...r: unknown[]) => boolean)(chunk, ...rest);
}) as typeof process.stderr.write;
/** The refusals the log gives: the first, and a repeat once a minute at most. */
const refusalLines = (from: number) => stderrLines.slice(from).filter((l) => l.includes("AG-UI emitter stopped") && l.includes("while still open")).length;
const repairLines = (from: number) => stderrLines.slice(from).filter((l) => l.includes("the turn left open is closed as")).length;
const stuckLines = (from: number) => stderrLines.slice(from).filter((l) => l.includes("the resume cursor is on the notice OpenCode wrote")).length;
const cwd = realpathSync(process.cwd());

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const workspaceRoot = join(dir, "ws");
mkdirSync(workspaceRoot, { recursive: true });
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(PORT), "-sd", join(dir, "js")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(broker, dir);
const auth = `Basic ${Buffer.from("opencode:test-secret").toString("base64")}`;

let lastStamp = 0;
let counter = 0;
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** OpenCode's ascending id: 12 hex digits of time and a counter, then 14 random characters. */
function ascending(): string {
  const at = Date.now();
  if (at !== lastStamp) {
    lastStamp = at;
    counter = 0;
  }
  counter += 1;
  const time = ((BigInt(at) * 0x1000n + BigInt(counter)) & 0xffffffffffffn).toString(16).padStart(12, "0");
  return time + Array.from(randomBytes(14), (b) => ALPHABET[b % 62]).join("");
}
const messageId = () => `msg_${ascending()}`;

/** The session lists the fake server holds. */
const lists = new Map<string, OpenCode2Message[]>();
let forks = 0;
const oc = createHttpServer((req, res) => {
  if (req.headers.authorization !== auth) return void res.writeHead(401).end();
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    const url = new URL(req.url ?? "/", "http://x");
    const json = (body: unknown) => void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    const info = (id: string) => ({ data: { id, location: { directory: cwd } } });
    const session = url.pathname.match(/^\/api\/session\/([^/]+)(\/[a-z]+)?$/);
    const id = session ? decodeURIComponent(session[1]!) : undefined;
    if (req.method === "GET" && url.pathname === "/api/session/active") return json({ data: {} });
    if (req.method === "POST" && url.pathname === "/api/experimental/session/import") {
      const body = JSON.parse(raw) as { info: { id: string }; messages: OpenCode2Message[] };
      lists.set(body.info.id, body.messages.map((m, i) => ({ ...m, seq: i + 1 }) as OpenCode2Message));
      return json(info(body.info.id));
    }
    if (req.method === "POST" && session?.[2] === "/fork" && lists.has(id!)) {
      const forkId = `ses_forked${(forks += 1)}`;
      const copyPrefix = `msg_${ascending()}`;
      const notice = { id: `msg_fork_notice_${forkId}`, type: "synthetic", time: { created: Date.now() } } as OpenCode2Message;
      lists.set(forkId, [...lists.get(id!)!.map((m, i) => ({ ...m, id: `${copyPrefix}_${i + 1}` })), notice]);
      return json(info(forkId));
    }
    if (req.method === "DELETE" && id && !session?.[2]) {
      lists.delete(id);
      return void res.writeHead(204).end();
    }
    if (req.method === "GET" && session?.[2] === "/message" && lists.has(id!)) {
      const limit = Number(url.searchParams.get("limit") ?? 50);
      const after = url.searchParams.get("cursor");
      if (after === null) listReads += 1;
      const desc = [...lists.get(id!)!].reverse();
      const start = after === null ? 0 : desc.findIndex((x) => x.id === after) + 1 || desc.length;
      const data = desc.slice(start, start + limit);
      return json({ data, cursor: { previous: null, next: data.at(-1)?.id ?? null } });
    }
    if (req.method === "GET" && id && !session?.[2] && lists.has(id)) return json(info(id));
    res.writeHead(404).end();
  });
});
oc.listen(0, "127.0.0.1");
await once(oc, "listening");

/** Reads of a message list from its newest end. */
let listReads = 0;
const exits: unknown[] = [];
const exit = process.exit;
process.exit = ((code?: number) => {
  exits.push(code);
}) as typeof process.exit;

let seq = 0;
/** One complete turn in the shape OpenCode 2.x records it: a prompt, a step that runs a tool, a step
 *  that answers, and the `idle` that closes it with `outcome`. */
function turn(n: number, outcome: "succeeded" | "failed" = "succeeded"): OpenCode2Message[] {
  const t = Date.now();
  const user = { id: messageId(), type: "user", time: { created: t }, text: `[user ${n}]` } as OpenCode2Message;
  const shell: OpenCode2Message = { id: messageId(), type: "assistant", time: { created: t + 1, streamed: t + 3, completed: t + 4 },
    content: [{ type: "tool", id: `call_${n}`, name: "shell", state: { status: "completed", input: { command: `[input ${n}]` }, content: [{ type: "text", text: `[result ${n}]` }] }, time: { created: t + 2, ran: t + 2, completed: t + 3 } }] };
  const answer: OpenCode2Message = { id: messageId(), type: "assistant", time: { created: t + 5, streamed: t + 7, completed: t + 8 }, content: [{ type: "text", text: `[text ${n}]` }] };
  const idle: OpenCode2Message = { id: messageId(), type: "idle", time: { created: t + 9 }, outcome };
  return [user, shell, answer, idle];
}

type Ctx = ReturnType<typeof fakeOpenCode2Context>;
const feed = (ctx: Ctx, sessionID: string, type: string, data: Record<string, unknown> = {}, durable = true) =>
  ctx.feed({ type, created: Date.now(), ...(durable ? { durable: { aggregateID: sessionID, seq: seq++ } } : {}), data: { sessionID, ...data } });

/** The start of a turn as the live server delivers it, up to part of its answer streamed as a delta and
 *  not yet saved: the run is open and the answer's streamed message is open. */
async function startTurn(ctx: Ctx, sessionID: string, [user, shell, answer]: OpenCode2Message[], inflight?: "text" | "tool"): Promise<void> {
  const before = lists.get(sessionID) ?? [];
  const put = async (...added: OpenCode2Message[]) => {
    lists.set(sessionID, [...before, ...added]);
    await sleep(250);
  };
  feed(ctx, sessionID, "session.execution.started");
  await put(user!);
  feed(ctx, sessionID, "session.step.ended");
  await put(user!, shell!);
  feed(ctx, sessionID, "session.step.ended");
  await put(user!, shell!, inflight ? inflightAnswer(answer!, inflight) : { ...answer!, content: [], time: { created: answer!.time.created } });
  feed(ctx, sessionID, "session.step.started", { assistantMessageID: answer!.id });
  feed(ctx, sessionID, "session.text.started", { assistantMessageID: answer!.id, ordinal: 0 });
  await sleep(100);
  feed(ctx, sessionID, "session.text.delta", { assistantMessageID: answer!.id, ordinal: 0, delta: "[partial " }, false);
  await sleep(1_000);
}

/** A whole live turn, as `events2-fork.smoke.ts` grows one. */
async function grow(ctx: Ctx, sessionID: string, messages: OpenCode2Message[]): Promise<void> {
  const before = lists.get(sessionID) ?? [];
  const [user, shell, answer, idle] = messages as [OpenCode2Message, OpenCode2Message, OpenCode2Message, OpenCode2Message];
  const put = async (...added: OpenCode2Message[]) => {
    lists.set(sessionID, [...before, ...added]);
    await sleep(250);
  };
  feed(ctx, sessionID, "session.execution.started");
  await put(user);
  feed(ctx, sessionID, "session.step.ended");
  await put(user, shell);
  feed(ctx, sessionID, "session.step.ended");
  await put(user, shell, { ...answer, content: [], time: { created: answer.time.created } });
  feed(ctx, sessionID, "session.step.started", { assistantMessageID: answer.id });
  feed(ctx, sessionID, "session.text.started", { assistantMessageID: answer.id, ordinal: 0 });
  await sleep(100);
  feed(ctx, sessionID, "session.text.delta", { assistantMessageID: answer.id, ordinal: 0, delta: (answer.content?.[0] as { text: string }).text }, false);
  await sleep(300);
  await put(user, shell, answer);
  feed(ctx, sessionID, "session.step.ended");
  await put(user, shell, answer, idle);
  feed(ctx, sessionID, "session.execution.succeeded");
  await sleep(1_000);
}

type Ev = Record<string, unknown> & { type: string };
const channelOf = (actor: string) => `events.local.${actor}`;
const seenBy = new Map<string, Ev[]>(ARMS.map((a) => [channelOf(a.actor), []]));
const reader = new CotalEndpoint({ space: SPACE, servers, card: { name: "Reader", kind: "agent", id: "reader" }, channels: [...seenBy.keys()] });
reader.on("error", () => {});
reader.on("message", (m: { channel?: string; parts?: { data?: unknown }[] }) => {
  const out = m?.channel === undefined ? undefined : seenBy.get(m.channel);
  if (!out) return;
  for (const p of m.parts ?? []) for (const e of ((p.data ?? p) as { events?: Ev[] }).events ?? []) out.push(e);
});

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const stops: Array<() => Promise<void>> = [];
const artifacts: string[] = [];

/** Boot the seat as the Manager launches it: a fork of `fork`, or a reopen of `reopen`. */
async function bootSeat(actor: string, target: { fork: { id: string; messages: OpenCode2Message[] } } | { reopen: string }): Promise<{ ctx: Ctx; stop: () => Promise<void> }> {
  const fork = "fork" in target ? target.fork : undefined;
  const bytes = fork && Buffer.from(JSON.stringify({ data: { info: { id: fork.id, location: { directory: cwd } }, messages: fork.messages } }));
  const spec = opencodeConnector.buildLaunch({
    space: SPACE, name: actor, id: actor, workspaceRoot, cwd, lifecycleUid: mintLifecycleUid(), servers,
    ...(fork && bytes && { resume: fork.id, resumeFromHandle: true, resumeSource: { cwd, store: "0".repeat(64), revision: sha(bytes), snapshot: bytes } }),
    ...("reopen" in target && { reopenSession: target.reopen }),
  } as never) as { env: Record<string, string>; artifacts?: string[] };
  artifacts.push(...(spec.artifacts ?? []));
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  Object.assign(process.env, Object.fromEntries(Object.entries(spec.env).filter(([k]) => k.startsWith("COTAL_"))), {
    COTAL_OPENCODE_VERSION: "opencode v2.4.3",
    COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${(oc.address() as { port: number }).port}`,
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: "test-secret",
  });
  delete (globalThis as { __cotalOpencodeSetup?: unknown }).__cotalOpencodeSetup;
  const ctx = fakeOpenCode2Context();
  const stopSetup = await setupCotal(ctx);
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    ctx.end();
    await stopSetup?.();
  };
  stops.push(stop);
  return { ctx, stop };
}

async function until(done: () => boolean, ms = 15_000): Promise<boolean> {
  for (let i = 0; i < ms / 200 && !done(); i++) await sleep(200);
  return done();
}

/** Every event log under the workspace whose thread is `threadId`. */
function walsOf(threadId: string): string[] {
  const found: string[] = [];
  const walk = (at: string) => {
    if (!existsSync(at)) return;
    for (const entry of readdirSync(at, { withFileTypes: true })) {
      const path = join(at, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name === "wal.json" && (JSON.parse(readFileSync(path, "utf8")) as { threadId?: string }).threadId === threadId) found.push(path);
    }
  };
  walk(join(workspaceRoot, ".cotal", "events"));
  return found;
}

const count = (list: Ev[], pick: (e: Ev) => boolean) => list.filter(pick).length;

/** A run's terminal: RUN_FINISHED names its run; RUN_ERROR names none, so every RUN_ERROR counts for the
 *  run left open, which is the only run in these arms that can fail. */
const closesRun = (e: Ev, run: unknown) => (e.type === "RUN_FINISHED" && e.runId === run) || e.type === "RUN_ERROR";

/** The running answer as the list holds it mid-step: an empty text with no end mark, or a tool running. */
function inflightAnswer(answer: OpenCode2Message, kind: "text" | "tool"): OpenCode2Message {
  const t = answer.time.created;
  return kind === "text"
    ? { ...answer, time: { created: t }, content: [{ type: "text", text: "" }] }
    : { ...answer, time: { created: t }, content: [{ type: "tool", id: "call_2b", name: "shell", state: { status: "running", input: { command: "[input 2b]" } }, time: { created: t, ran: t } }] };
}

/** The same answer once its step has ended: the tool completed with its result, then the text. */
function finishedToolAnswer(answer: OpenCode2Message): OpenCode2Message {
  const t = answer.time.created;
  return { ...answer, content: [
    { type: "tool", id: "call_2b", name: "shell", state: { status: "completed", input: { command: "[input 2b]" }, content: [{ type: "text", text: "[result 2b]" }] }, time: { created: t, ran: t, completed: t + 1 } },
    ...(answer.content ?? []),
  ] };
}

/** One arm: a seat left stuck with turn 2's run open, then restarted, then turn 3 written. Grades its own
 *  lines, the first arm under the original labels and the others under their prefix. */
async function arm({ actor, outcome, prefix, terminal: terminalLabel, inflight, laterFailed, secondNotice, failClose }: Arm, inheritedFrom: string): Promise<void> {
  const seen = seenBy.get(channelOf(actor))!;
  const label = (name: string) => (prefix === "" ? name : `${prefix}:${name}`);
  const first = await bootSeat(actor, { fork: { id: inheritedFrom, messages: turn(1) } });
  await until(() => seen.some((e) => e.type === "RUN_FINISHED"));
  const forkId = String(seen.find((e) => e.type === "RUN_STARTED")?.threadId);
  let noticeId = `msg_fork_notice_${forkId}`;
  if (secondNotice) {
    // A turn that finishes, published live, then a second notice: the saved position names the second.
    // The turn after the second fails, so reading the first notice's turn and finding no end both
    // close with RUN_FINISHED, and only reading the named notice's turn closes with RUN_ERROR.
    await grow(first.ctx, forkId, turn(6));
    await until(() => seen.filter((e) => e.type === "RUN_FINISHED").length >= 2);
    noticeId = `msg_fork_notice_${forkId}_2`;
    lists.set(forkId, [...(lists.get(forkId) ?? []), { id: noticeId, type: "synthetic", time: { created: Date.now() } } as OpenCode2Message]);
  }
  const second = turn(2, outcome === "failed" ? "failed" : "succeeded");
  if (inflight === "tool") second[2] = finishedToolAnswer(second[2]!);
  await startTurn(first.ctx, forkId, second, inflight);
  await until(() => seen.filter((e) => e.type === "RUN_STARTED").length >= 2 && seen.some((e) => e.type === "TEXT_MESSAGE_CONTENT" && e.delta === "[partial "));
  const openRun = seen.filter((e) => e.type === "RUN_STARTED").at(-1)?.runId;
  const openMessage = seen.findLast((e) => e.type === "TEXT_MESSAGE_START")?.messageId;
  await first.stop();

  // While the seat is down: the turn is written in the session, whole or, in the unended arm, with no
  // idle, and the saved position is put back on the fork notice, as the old source wrote it. The journal
  // half of the position is kept.
  // In the midturn arms the turn is left as the stopped seat saw it, still running. In the
  // unended-then-failed arm a further turn is written after it and fails.
  if (outcome !== "midturn") {
    const written = outcome === "unended" ? second.slice(0, 3) : second;
    lists.set(forkId, [...(lists.get(forkId) ?? []).filter((m) => !second.some((s) => s.id === m.id)), ...written, ...(laterFailed ? turn(4, "failed") : [])]);
  }
  const wals = walsOf(forkId);
  let rewritten = false;
  if (wals.length === 1) {
    const doc = JSON.parse(readFileSync(wals[0]!, "utf8")) as {
      pending: unknown; brackets: { run?: string; text: string[] } | null; frontier: { sourceCursor?: string }; payloadCalls?: Record<string, boolean>;
    };
    // A seat stuck on an unfixed release never read a record after the notice, so the running tool's
    // call was never published and the log holds no classification for it.
    if (inflight === "tool" && doc.payloadCalls) delete doc.payloadCalls["call_2b"];
    const saved = doc.frontier.sourceCursor;
    const journal = saved?.startsWith("[") ? (JSON.parse(saved) as [string, string])[1] : undefined;
    const notice = `${noticeId}:-1`;
    const brackets = doc.brackets;
    if (doc.pending === null && brackets !== null && brackets.run === openRun && brackets.text.includes(String(openMessage)) && journal !== undefined) {
      doc.frontier.sourceCursor = JSON.stringify([notice, journal]);
      if (failClose) brackets.text = [...brackets.text, UNRECORDED].sort();
      writeFileSync(wals[0]!, JSON.stringify(doc));
      rewritten = true;
    }
  }
  check(label("setup:the seat was left with a run and a streamed message open and its position on the fork notice"),
    rewritten && typeof openRun === "string" && typeof openMessage === "string", { logs: wals.length, rewritten });
  if (!rewritten) return;

  // The seat starts again on the same session, and a further turn is written.
  const restartedAt = seen.length;
  const linesAt = stderrLines.length;
  const readsAt = listReads;
  const again = await bootSeat(actor, { reopen: forkId });
  if (failClose === 3) {
    // The start that reads on as before the repair logs the stuck position. The starts wait 1, 2 and 4 s.
    await until(() => stuckLines(linesAt) > 0, 20_000);
    const starts = listReads - readsAt;
    await sleep(1_000);
    await again.stop();
    const after = seen.slice(restartedAt);
    check(label("bound:three starts fail to publish the repair and no fourth repair is attempted, so nothing closes the run"),
      starts === 4 && refusalLines(linesAt) === 1 && count(after, (e) => closesRun(e, openRun)) === 0,
      { starts, refusals: refusalLines(linesAt), closes: count(after, (e) => closesRun(e, openRun)) });
    check(label("bound:after the third the seat reads on as before the repair: its stuck position is logged once and no line claims a close"),
      stuckLines(linesAt) === 1 && repairLines(linesAt) === 0, { stuck: stuckLines(linesAt), claimed: repairLines(linesAt) });
    return;
  }
  let refused = 0;
  if (failClose === 2) {
    // The third start finds the log without the name the journal never recorded. It follows the second
    // refusal by 2 s.
    await until(() => listReads - readsAt >= 2, 8_000);
    await sleep(500);
    if (count(seen.slice(restartedAt), (e) => closesRun(e, openRun)) === 0) refused = listReads - readsAt;
    const doc = JSON.parse(readFileSync(wals[0]!, "utf8")) as { brackets: { text: string[] } };
    doc.brackets.text = doc.brackets.text.filter((k) => k !== UNRECORDED);
    writeFileSync(wals[0]!, JSON.stringify(doc));
  }
  await sleep(3_000);
  if (outcome === "midturn") {
    // The running turn ends now: its answer is saved whole, then its idle.
    const kept = (lists.get(forkId) ?? []).filter((m) => !second.some((s) => s.id === m.id));
    lists.set(forkId, [...kept, ...second.slice(0, 3)]);
    feed(again.ctx, forkId, "session.step.ended");
    await sleep(300);
    lists.set(forkId, [...kept, ...second]);
    feed(again.ctx, forkId, "session.execution.succeeded");
    await sleep(1_500);
  }
  await grow(again.ctx, forkId, turn(3));
  await until(() => seen.slice(restartedAt).some((e) => e.type === "TEXT_MESSAGE_CONTENT" && e.delta === "[text 3]"), 8_000);
  await sleep(2_000);
  await again.stop();
  const after = seen.slice(restartedAt);

  check(label("close:the streamed message left open is ended once"),
    count(after, (e) => e.type === "TEXT_MESSAGE_END" && e.messageId === openMessage) === 1,
    { ends: count(after, (e) => e.type === "TEXT_MESSAGE_END" && e.messageId === openMessage) });
  check(label("close:the run left open is closed once"), count(after, (e) => closesRun(e, openRun)) === 1, { closes: count(after, (e) => closesRun(e, openRun)) });
  const closing = after.find((e) => closesRun(e, openRun));
  const terminal = closing?.type ?? null;
  const want = outcome === "failed" ? "RUN_ERROR" : "RUN_FINISHED";
  // A RUN_FINISHED here claims no outcome: it carries no `outcome` field.
  const claims = closing !== undefined && "outcome" in closing;
  check(terminalLabel, terminal === want && !claims, { terminal, claims });
  // In the midturn arms the rest of the running turn is published after the restart, so its answer is not a replay.
  const replayedTexts = outcome === "midturn" ? ["[text 1]", "[text 4]"] : ["[text 1]", "[text 2]", "[text 4]"];
  const replayed = count(after, (e) => e.type === "TEXT_MESSAGE_CONTENT" && replayedTexts.includes(String(e.delta)))
    + count(after, (e) => e.type === "TOOL_CALL_START" && ["call_1", "call_2", "call_4"].includes(String(e.toolCallId)));
  check(label("replay:nothing from the copies or the turn finished while the seat was down is published"), replayed === 0, { replayed });
  /** The run a text's content was published in: the last run opened before it. */
  const runOf = (text: string) => {
    const at = after.findIndex((e) => e.type === "TEXT_MESSAGE_CONTENT" && e.delta === text);
    return at < 0 ? undefined : after.slice(0, at).findLast((e) => e.type === "RUN_STARTED")?.runId;
  };
  const newRuns = after.filter((e) => e.type === "RUN_STARTED" && e.runId !== openRun).map((e) => e.runId);
  const thirdRun = runOf("[text 3]");
  if (outcome === "midturn") {
    const restRun = runOf("[text 2]");
    check(`${prefix}:the rest of the running turn is published once, its answer whole, in a run of its own that closes`,
      count(after, (e) => e.type === "TEXT_MESSAGE_CONTENT" && e.delta === "[text 2]") === 1 && restRun !== undefined && restRun !== openRun && restRun !== thirdRun
        && count(after, (e) => e.type === "RUN_FINISHED" && e.runId === restRun) === 1,
      { answers: count(after, (e) => e.type === "TEXT_MESSAGE_CONTENT" && e.delta === "[text 2]"), ownRun: restRun !== undefined && restRun !== openRun });
    if (inflight === "tool") {
      // The stuck seat never published the call, so the call and its result both come after the restart.
      const markerAt = after.findIndex((e) => e.type === "CUSTOM" && e.name === "cotal.toolResult" && (e.value as { toolCallId?: string } | undefined)?.toolCallId === "call_2b");
      const markerRun = markerAt < 0 ? undefined : after.slice(0, markerAt).findLast((e) => e.type === "RUN_STARTED")?.runId;
      const markers = count(after, (e) => e.type === "CUSTOM" && e.name === "cotal.toolResult" && (e.value as { toolCallId?: string } | undefined)?.toolCallId === "call_2b");
      const calls = count(after, (e) => e.type === "TOOL_CALL_START" && e.toolCallId === "call_2b");
      const stops = stderrLines.slice(linesAt).filter((l) => l.includes("AG-UI emitter stopped") && l.includes("has no persisted start classification")).length;
      check(`${prefix}:the running tool's call and result are each published once after the restart, in the rest's run, and the plane never stops on them`,
        markers === 1 && calls === 1 && markerRun !== undefined && markerRun === restRun && stops === 0,
        { markers, calls, inRest: markerRun !== undefined && markerRun === restRun, stops });
    }
  }
  check(label("next:the further turn is published once, in a run of its own that closes"),
    newRuns.length === (outcome === "midturn" ? 2 : 1) && thirdRun !== undefined && thirdRun !== openRun
      && count(after, (e) => e.type === "TEXT_MESSAGE_CONTENT" && e.delta === "[text 3]") === 1
      && count(after, (e) => e.type === "RUN_FINISHED" && e.runId === thirdRun) === 1,
    { newRuns: newRuns.length, answers: count(after, (e) => e.type === "TEXT_MESSAGE_CONTENT" && e.delta === "[text 3]") });
  const closedAt = after.findIndex((e) => closesRun(e, openRun));
  const openedAt = after.findIndex((e) => e.type === "RUN_STARTED" && e.runId !== openRun);
  check(label("order:the run left open closes before any later run opens"), closedAt >= 0 && openedAt > closedAt, { closed: closedAt >= 0, opened: openedAt >= 0 });
  if (failClose === 2) {
    check(label("bound:two starts fail to publish the repair, the third publishes it, and only the published close is logged"),
      refused === 2 && refusalLines(linesAt) === 1 && repairLines(linesAt) === 1, { refused, refusals: refusalLines(linesAt), claimed: repairLines(linesAt) });
  }
}

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await seedChannelRegistry({ servers, space: SPACE, file: { defaults: { replay: false }, channels: Object.fromEntries([...seenBy.keys()].map((c) => [c, { replay: true }])) } });
  await reader.start();
  for (const a of ARMS) await arm(a, `ses_source_${a.actor}`);
  check("arm:no seat exited at any point", exits.length === 0, { exits: exits.length });
} catch {
  check("scenario threw", false);
} finally {
  for (const stop of stops) await stop().catch(() => {});
  await reader.stop().catch(() => {});
  oc.close();
  broker.kill("SIGKILL");
  await sleep(150);
  for (const a of artifacts) rmSync(a, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
  process.exit = exit;
}

const EXPECTED = 72;
check(`meta:every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
finish();
process.exit();
