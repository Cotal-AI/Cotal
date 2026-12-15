/**
 * A FORKED OPENCODE 2.x SEAT CLOSES EVERY RUN IT OPENS.
 *
 * The seat is launched the way the Manager launches a fork: `buildLaunch` stages the approved snapshot, the
 * 2.x plugin takes it, imports it into its own store, forks it, deletes the import and adopts the fork as its
 * session (`approved-fork2.ts`). A fake OpenCode 2.x server answers those routes with what OpenCode 2.4.3
 * answered when the same routes were run against it: the fork holds the source's messages under new ids
 * (`msg_<fork event id>_<n>`) and one `synthetic` message with the fixed id `msg_fork_notice_<fork id>` that
 * the server's own fork hook adds, and the list pages in the order records were written, not in id order.
 * The fork then answers two more turns. A second, unforked seat answers the same three turns as the control. A second endpoint
 * reads both subjects back and grades the run boundaries.
 *
 * Run: pnpm smoke:opencode2-events-fork   (needs nats-server on PATH; starts its own broker)
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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
const SPACE = "oc2fork";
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

/** The session lists the fake server holds, and what it was asked to do to them. */
const lists = new Map<string, OpenCode2Message[]>();
const routes: string[] = [];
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
    if (req.method !== "GET" || url.pathname !== "/api/session/active") routes.push(`${req.method} ${url.pathname}`);
    if (req.method === "GET" && url.pathname === "/api/session/active") return json({ data: {} });
    if (req.method === "POST" && url.pathname === "/api/session") {
      lists.set("ses_plain", []);
      return json(info("ses_plain"));
    }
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

const exits: unknown[] = [];
const exit = process.exit;
process.exit = ((code?: number) => {
  exits.push(code);
}) as typeof process.exit;

let seq = 0;
const stamp = () => Date.now();
/** One complete turn in the shape OpenCode 2.x records it: a prompt, a step that runs a tool (unless `tool` is
 *  false), a step that answers, and the `idle` that closes it. */
function turn(n: number, tool = true): OpenCode2Message[] {
  const t = stamp();
  const user = { id: messageId(), type: "user", time: { created: t }, text: `[user ${n}]` };
  const shell: OpenCode2Message = { id: messageId(), type: "assistant", time: { created: t + 1, streamed: t + 3, completed: t + 4 },
    content: [{ type: "tool", id: `call_${n}`, name: "shell", state: { status: "completed", input: { command: `[input ${n}]` }, content: [{ type: "text", text: `[result ${n}]` }] }, time: { created: t + 2, ran: t + 2, completed: t + 3 } }] };
  const answer: OpenCode2Message = { id: messageId(), type: "assistant", time: { created: t + 5, streamed: t + 7, completed: t + 8 }, content: [{ type: "text", text: `[text ${n}]` }] };
  const idle: OpenCode2Message = { id: messageId(), type: "idle", time: { created: t + 9 }, outcome: "succeeded" };
  return tool ? [user as OpenCode2Message, shell, answer, idle] : [user as OpenCode2Message, answer, idle];
}

/** One live turn as the real server delivers it: durable events for each change to the list, and the text of the
 *  answer first as delta events with no log position, then saved whole at the step's end. */
async function grow(ctx: ReturnType<typeof fakeOpenCode2Context>, sessionID: string, turnMessages: OpenCode2Message[]): Promise<void> {
  const event = (type: string, data: Record<string, unknown> = {}, durable = true) =>
    ctx.feed({ type, created: Date.now(), ...(durable ? { durable: { aggregateID: sessionID, seq: seq++ } } : {}), data: { sessionID, ...data } });
  const before = lists.get(sessionID) ?? [];
  const [user, shell, answer, idle] = turnMessages as [OpenCode2Message, OpenCode2Message, OpenCode2Message, OpenCode2Message];
  const put = async (...added: OpenCode2Message[]) => {
    lists.set(sessionID, [...before, ...added]);
    await sleep(250);
  };
  event("session.execution.started");
  await put(user);
  event("session.step.ended");
  await put(user, shell);
  event("session.step.ended");
  await put(user, shell, { ...answer, content: [], time: { created: answer.time.created } });
  event("session.step.started", { assistantMessageID: answer.id });
  event("session.text.started", { assistantMessageID: answer.id, ordinal: 0 });
  await sleep(100);
  event("session.text.delta", { assistantMessageID: answer.id, ordinal: 0, delta: (answer.content?.[0] as { text: string }).text }, false);
  await sleep(300);
  await put(user, shell, answer);
  event("session.step.ended");
  await put(user, shell, answer, idle);
  event("session.execution.succeeded");
  await sleep(1_000);
}

type Ev = Record<string, unknown> & { type: string };
const observer = new CotalEndpoint({ space: SPACE, servers, card: { name: "Watcher", kind: "agent", id: "watcher" }, channels: ["general"] });
observer.on("error", () => {});
const seen = new Map<string, Ev[]>();
const readers: CotalEndpoint[] = [];
async function listen(actor: string): Promise<Ev[]> {
  const channel = `events.local.${actor}`;
  const out: Ev[] = [];
  seen.set(actor, out);
  const reader = new CotalEndpoint({ space: SPACE, servers, card: { name: `Reader ${actor}`, kind: "agent", id: `reader_${actor}` }, channels: [channel] });
  reader.on("error", () => {});
  reader.on("message", (m: { channel?: string; parts?: { data?: unknown }[] }) => {
    if (m?.channel !== channel) return;
    for (const p of m.parts ?? []) for (const e of ((p.data ?? p) as { events?: Ev[] }).events ?? []) out.push(e);
  });
  await reader.start();
  readers.push(reader);
  return out;
}

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const stops: Array<() => Promise<void>> = [];
const artifacts: string[] = [];

/** Boot a seat as the Manager launches it: the launch spec's env, then the plugin's own setup. */
async function bootSeat(actor: string, fork?: { id: string; messages: OpenCode2Message[] }) {
  const bytes = fork && Buffer.from(JSON.stringify({ data: { info: { id: fork.id, location: { directory: cwd } }, messages: fork.messages } }));
  const spec = opencodeConnector.buildLaunch({
    space: SPACE, name: actor, id: actor, workspaceRoot, cwd, lifecycleUid: mintLifecycleUid(), servers,
    ...(fork && bytes && { resume: fork.id, resumeFromHandle: true, resumeSource: { cwd, store: "0".repeat(64), revision: sha(bytes), snapshot: bytes } }),
  } as never) as { env: Record<string, string>; artifacts?: string[] };
  artifacts.push(...(spec.artifacts ?? []));
  for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
  const env = Object.fromEntries(Object.entries(spec.env).filter(([k]) => k.startsWith("COTAL_")));
  Object.assign(process.env, env, {
    COTAL_OPENCODE_VERSION: "opencode v2.4.3",
    COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${(oc.address() as { port: number }).port}`,
    OPENCODE_SERVER_USERNAME: "opencode",
    OPENCODE_SERVER_PASSWORD: "test-secret",
  });
  delete (globalThis as { __cotalOpencodeSetup?: unknown }).__cotalOpencodeSetup;
  const ctx = fakeOpenCode2Context();
  const stop = await setupCotal(ctx);
  if (stop) stops.push(async () => {
    ctx.end();
    await stop();
  });
  return ctx;
}

async function until(done: () => boolean, ms = 15_000): Promise<boolean> {
  for (let i = 0; i < ms / 200 && !done(); i++) await sleep(200);
  return done();
}

const TEXT = ["TEXT_MESSAGE_START", "TEXT_MESSAGE_CONTENT", "TEXT_MESSAGE_END"];
const ONE_TURN = ["RUN_STARTED", "TOOL_CALL_START", "TOOL_CALL_END", "CUSTOM", ...TEXT, "RUN_FINISHED"];
const THREE_TURNS = [...ONE_TURN, ...ONE_TURN, ...ONE_TURN];

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await seedChannelRegistry({ servers, space: SPACE, file: { defaults: { replay: false }, channels: { "events.local.plain": { replay: true }, "events.local.forked": { replay: true }, "events.local.forkedlong": { replay: true } } } });
  await observer.start();
  const plain = await listen("plain");
  const forked = await listen("forked");
  const forkedLong = await listen("forkedlong");

  const plainSeat = await bootSeat("plain");
  await until(() => lists.has("ses_plain"));
  for (let n = 1; n <= 3; n++) await grow(plainSeat, "ses_plain", turn(n));
  await until(() => plain.length >= THREE_TURNS.length, 8_000);

  const inherited = turn(1);
  routes.length = 0;
  const forkedSeat = await bootSeat("forked", { id: "ses_source", messages: inherited });
  await until(() => forked.some((e) => e.type === "RUN_FINISHED"));
  const forkId = String(forked.find((e) => e.type === "RUN_STARTED")?.threadId);
  for (let n = 2; n <= 3; n++) await grow(forkedSeat, forkId, turn(n));
  await sleep(3_000);

  // The shape a real fork of a longer session has: four turns, one of them with a tool step, 13 records, whose
  // copies are named <prefix>_1 .. <prefix>_13 and so sort as strings in the order 1, 10, 11, 12, 13, 2, ...
  const longHistory = [...turn(1, false), ...turn(2), ...turn(3, false), ...turn(4, false)];
  const longSeat = await bootSeat("forkedlong", { id: "ses_source_long", messages: longHistory });
  await until(() => forkedLong.filter((e) => e.type === "RUN_FINISHED").length >= 4, 10_000);
  await sleep(2_000);
  const longId = String(forkedLong.find((e) => e.type === "RUN_STARTED")?.threadId);
  for (let n = 5; n <= 6; n++) await grow(longSeat, longId, turn(n));
  await sleep(3_000);

  const types = (list: Ev[]) => list.map((e) => e.type);
  const runs = (list: Ev[]) => list.filter((e) => e.type === "RUN_STARTED").map((e) => e.runId);
  const closes = (list: Ev[]) => list.filter((e) => e.type === "RUN_FINISHED" || e.type === "RUN_ERROR").map((e) => e.runId);
  check("arm:no seat exited at any point", exits.length === 0, { exits });
  check("fork:the seat took the shipped fork path: import, fork, delete the import, then read the fork",
    JSON.stringify(routes.filter((r) => !r.endsWith("/message")).slice(0, 4)) === JSON.stringify(["GET /api/session/ses_source", "POST /api/experimental/session/import", "POST /api/session/ses_source/fork", "DELETE /api/session/ses_source"])
      && forkId === "ses_forked1", { routes: routes.slice(0, 8), forkId });
  check("control:the unforked seat publishes its three turns, each opened and closed once, in order", JSON.stringify(types(plain)) === JSON.stringify(THREE_TURNS), types(plain));
  check("control:the unforked seat closes each run under its own id",
    JSON.stringify(closes(plain)) === JSON.stringify(runs(plain)) && new Set(runs(plain)).size === 3, { runs: runs(plain), closes: closes(plain) });

  const started = runs(forked);
  const ended = closes(forked);
  check("runs:every RUN_STARTED of the forked seat has exactly one RUN_FINISHED or RUN_ERROR with the same runId",
    started.length > 0 && started.every((r) => ended.filter((x) => x === r).length === 1) && ended.length === started.length, { started, ended });
  check("runs:the inherited turn and each of the two live turns open and close a run of their own",
    started.length === 3 && new Set(started).size === 3 && JSON.stringify(ended) === JSON.stringify(started), { started, ended });
  const open = new Set<unknown>();
  for (const e of forked) {
    if (e.type === "TEXT_MESSAGE_START") open.add(e.messageId);
    if (e.type === "TEXT_MESSAGE_END") open.delete(e.messageId);
  }
  check("text:every TEXT_MESSAGE_START of the forked seat has its TEXT_MESSAGE_END", forked.some((e) => e.type === "TEXT_MESSAGE_START") && open.size === 0, [...open]);
  check("order:the forked seat publishes the same event order as the unforked seat for the same turns",
    JSON.stringify(types(forked)) === JSON.stringify(THREE_TURNS), types(forked));
  const PLAIN_TURN = ["RUN_STARTED", ...TEXT, "RUN_FINISHED"];
  const LONG = [...PLAIN_TURN, ...ONE_TURN, ...PLAIN_TURN, ...PLAIN_TURN, ...ONE_TURN, ...ONE_TURN];
  const textIds = forkedLong.filter((e) => e.type === "TEXT_MESSAGE_START").map((e) => String(e.messageId).replace(/^.*_(\d+)#\d+$/, "$1"));
  check("fork13:the 13 inherited records are mapped in the source's own order, 1 to 13, not in the order their ids sort as strings",
    JSON.stringify(textIds.slice(0, 4)) === JSON.stringify(["2", "6", "9", "12"]), { textIds: forkedLong.filter((e) => e.type === "TEXT_MESSAGE_START").map((e) => String(e.messageId).slice(-6)) });
  const empty = forkedLong.filter((e, i) => e.type === "RUN_STARTED" && forkedLong[i + 1]?.type === "RUN_FINISHED").length;
  check("fork13:no run of the replay opens and closes with nothing in it", forkedLong.some((e) => e.type === "RUN_STARTED") && empty === 0, { empty });
  const longStarted = runs(forkedLong);
  const longOpen = new Set<unknown>();
  for (const e of forkedLong) {
    if (e.type === "TEXT_MESSAGE_START") longOpen.add(e.messageId);
    if (e.type === "TEXT_MESSAGE_END") longOpen.delete(e.messageId);
  }
  check("fork13:the four inherited turns and the two live turns each open and close a run of their own, and every text message ends",
    longStarted.length === 6 && new Set(longStarted).size === 6 && JSON.stringify(closes(forkedLong)) === JSON.stringify(longStarted) && longOpen.size === 0,
    { started: longStarted.length, closed: closes(forkedLong).length, unended: longOpen.size });
  const answers = (list: Ev[]) => list.filter((e) => e.type === "TEXT_MESSAGE_CONTENT").map((e) => e.delta);
  check("text-once:each answer of a fork made on this code is published once, inherited or live, whether it streamed as deltas first or was saved whole: 3 turns and 6 turns",
    JSON.stringify(answers(forked)) === JSON.stringify(["[text 1]", "[text 2]", "[text 3]"])
      && JSON.stringify(answers(forkedLong)) === JSON.stringify(["[text 1]", "[text 2]", "[text 3]", "[text 4]", "[text 5]", "[text 6]"]),
    { forked: answers(forked), long: answers(forkedLong) });
  check("fork13:the long fork publishes the event order of its four inherited turns and then of the two live turns",
    JSON.stringify(types(forkedLong)) === JSON.stringify(LONG), types(forkedLong));
} finally {
  for (const stop of stops) await stop().catch(() => {});
  for (const r of readers) await r.stop().catch(() => {});
  await observer.stop().catch(() => {});
  oc.close();
  broker.kill("SIGKILL");
  await sleep(150);
  for (const a of artifacts) rmSync(a, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
  process.exit = exit;
}

const EXPECTED = 13;
check(`meta:every cell ran - ${EXPECTED} expected`, passed() + failed() === EXPECTED, `${passed() + failed()} cells reported`);
finish();
process.exit();
