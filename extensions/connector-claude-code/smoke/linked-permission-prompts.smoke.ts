/**
 * A linked conversation's tool permissions on its owner's prompt desk, with no broker and no
 * Claude Code.
 *
 * The shipped host (`serveLinkedPrompts`) serves one session's control endpoint over a scratch
 * TMPDIR, and the real hook entry runs in its own process against it, as Claude Code would start
 * it. Covered: a permission held and opened on the desk, an authorized allow and an authorized deny
 * each coming back as exactly that decision, an answer the desk does not authorize, a session with
 * no binding, a connection stopped or re-bound or serving no agent endpoint between the prompt and
 * its answer, a reply whose receipt does not verify, the turn-image read allowed at once and every
 * input, reference, connection id and tool name that is not it, and that no tool input text, no
 * reference and no connection id reaches a log or a reply.
 *
 * Run: pnpm smoke:claude-linked-permission-prompts
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { clientExchange, type AgentPrompt, type CotalEndpoint, type EpPrincipalServeContext, type PromptState, type PromptsOutput, type TurnImage } from "@cotal-ai/core";
import { TURN_IMAGES_TOOL, TurnImageStore } from "@cotal-ai/connector-core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createPromptDesk, type ServedPromptDesk } from "../../connector-core/src/prompt-desk.js";
import { serveLinkedPrompts, type LinkedPromptServer, type LiveConnection } from "../src/linked-prompts.js";
import { observePersonalHook, readPromptMaterial } from "../src/native-binding.js";
import { callFacts } from "../src/permission-wire.js";

const { check, finish } = createSuite();
if (process.platform === "win32") skipSuite("a linked conversation's prompts use Unix sockets");

const scratch = mkdtempSync(join(tmpdir(), "linked-prompts-"));
const priorTmp = process.env.TMPDIR;
process.env.TMPDIR = scratch;

const SESSION = "11111111-2222-3333-4444-555555555555";
const SECOND = "22222222-3333-4444-5555-666666666666";
const UNBOUND = "33333333-4444-5555-6666-777777777777";
/** The `GatewayConnection.id` each session's conversation holds, which the gateway puts on every
 *  one of its tool calls. */
const CONNECTION = "7f1b2c3d-4e5f-4a6b-8c9d-0e1f2a3b4c5d";
const SECOND_CONNECTION = "6a0c1d2e-3f40-4b51-9c62-7d83e94fa05b";
const FOREIGN_CONNECTION = "0babface-1111-4222-8333-444455556666";
const transcriptOf = (session: string): string => join(scratch, `${session}.jsonl`);
/** A string that must never appear in anything either side logs. */
const SECRET = "nuclear-launch-code-8831";
/** Everything that must stay out of every log line and every reply: the tool input's own text, the
 *  connection ids, and the turn references the image cells mint. */
const secrets: string[] = [SECRET, CONNECTION, SECOND_CONNECTION];
const PRINCIPAL = { owner: "u_alice", actor: "conversation", uid: "a".repeat(26), runtimeId: "r".repeat(16) };
const OWNER = { owner: "u_alice", actor: "web", uid: "w".repeat(26) };
/** The conversation's own principal, which the desk refuses as an answerer. */
const ITSELF = { owner: PRINCIPAL.owner, actor: PRINCIPAL.actor, uid: PRINCIPAL.uid };

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const picture = (body: string): TurnImage => ({ mimeType: "image/png", data: Buffer.from(body).toString("base64") });

// ---- the desk and the connection the host reads -------------------------------------------------

const deskWarnings: string[] = [];
const hostWarnings: string[] = [];
const hookLogs: string[] = [];
let seq = 0;
const ep = { nextPromptsSeq: () => ++seq, setPromptsPresence: async () => {}, maxPayload: 1 << 20 } as unknown as CotalEndpoint;
const desk: ServedPromptDesk = createPromptDesk(ep, (m) => deskWarnings.push(m));
/** What the host reads when a permission opens and again when its answer arrives: the connection is
 *  live, it is still this session's, and its agent endpoint serves a desk. */
const conn = { id: CONNECTION, stopped: false, session: SESSION, served: true };
const live = (): LiveConnection | undefined =>
  (!conn.stopped && conn.session === SESSION && conn.served ? { id: conn.id, desk } : undefined);
const images = new TurnImageStore();
/** Another connection's live images, held by no server here. */
const elsewhere = new TurnImageStore();
/** A second conversation whose turn's images pass their time bound while the suite waits. */
const expiring = new TurnImageStore({ ttlMs: 40 });

// ---- the desk's own commands --------------------------------------------------------------------

function call(command: string, args: Record<string, unknown>, caller = OWNER): unknown {
  const def = desk.handlers().find((d) => d.command === command)!;
  return def.handler({
    endpoint: "agent", principal: PRINCIPAL, caller, authority: "owner",
    request: { v: 1, id: "req", command, args }, receivedAtMonotonicMs: performance.now(),
    replyFits: () => true, signal: new AbortController().signal,
  } as unknown as EpPrincipalServeContext);
}
const list = (): PromptsOutput => call("prompts", {}) as PromptsOutput;
const openIds = (): string[] => list().open.map((s) => s.id);
const stateOf = (id: string): PromptState | undefined => {
  const l = list();
  return [...l.open, ...l.closed].find((s) => s.id === id)?.state;
};
const readPrompt = (id: string): AgentPrompt => (call("prompt", { id }) as { prompt: AgentPrompt }).prompt;
function answer(id: string, option: string, extra: Record<string, unknown> = {}, caller = OWNER): Promise<unknown> {
  const digest = [...list().open, ...list().closed].find((s) => s.id === id)!.digest;
  const reply = Promise.resolve().then(() => call("prompt-answer", { id, digest, option, ...extra }, caller));
  reply.catch(() => {});
  return reply;
}
const isOpen = (s?: PromptState): boolean => s?.kind === "open";
const isSent = (s: PromptState | undefined, delivery: string, option: string): boolean =>
  s?.kind === "sent" && s.delivery === delivery && s.answer.option === option;

// ---- the real hook, in its own process ------------------------------------------------------------

const here = fileURLToPath(new URL(".", import.meta.url));
const hookEntry = join(here, "..", "src", "hook.ts");
const tsx = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

function runHook(event: Record<string, unknown>) {
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("COTAL_") && !k.startsWith("CLAUDE_")));
  const child = spawn(process.execPath, ["--import", tsx, hookEntry], { env: { ...clean, TMPDIR: scratch }, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (c: string) => (stdout += c));
  child.stderr.setEncoding("utf8").on("data", (c: string) => hookLogs.push(c));
  const done = new Promise<string>((resolve) => child.on("close", () => resolve(stdout.trim())));
  child.stdin.end(JSON.stringify(event));
  return { child, done };
}

const permission = (input: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  hook_event_name: "PermissionRequest", session_id: SESSION, transcript_path: transcriptOf(SESSION),
  cwd: scratch, permission_mode: "default", tool_name: "Bash", tool_input: input, ...extra,
});
/** This plugin's own turn-image read, by the full name Claude Code gives it. */
const IMAGE_TOOL = `mcp__plugin_cotal_cotal__${TURN_IMAGES_TOOL}`;
const imageRead = (input: unknown, server = "plugin_cotal_cotal", tool = IMAGE_TOOL): Record<string, unknown> =>
  permission(input, { tool_name: tool, mcp_server: { name: server, source: "plugin" } });
const allowOut = JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "allow" } } });
const denyOut = (message: string): string =>
  JSON.stringify({ hookSpecificOutput: { hookEventName: "PermissionRequest", decision: { behavior: "deny", message } } });

/** Fire `event` at the hook and wait for the prompt it opens. */
async function held(event: Record<string, unknown>): Promise<{ run: ReturnType<typeof runHook>; id?: string }> {
  const before = new Set(openIds());
  const run = runHook(event);
  let id: string | undefined;
  for (let i = 0; i < 200 && !id; i++) {
    await wait(25);
    id = openIds().find((x) => !before.has(x));
  }
  if (!id) run.child.kill("SIGKILL");
  return { run, id };
}

/** Whether `event` is answered with no prompt and no decision: Claude's own dialog decides. */
async function noDecision(event: Record<string, unknown>): Promise<boolean> {
  const before = new Set(openIds());
  const printed = await runHook(event).done;
  return printed === "" && openIds().every((x) => before.has(x));
}

/** The body the host wrote back for one request, read where the hook would read it. */
async function replyBody(event: Record<string, unknown>, tool: string, input: unknown): Promise<string | undefined> {
  const material = readPromptMaterial(SESSION, transcriptOf(SESSION));
  const endpoint = { path: material.socket, token: material.key, version: material.version };
  const request = {
    event, handoff: false, prompt: "d".repeat(32),
    digest: createHash("sha256").update(JSON.stringify([tool, input])).digest("hex"),
  };
  const sock = connect(endpoint.path);
  sock.on("error", () => sock.destroy());
  const body = await new Promise<string | undefined>((resolve) => {
    sock.once("connect", () => clientExchange(sock, endpoint, request, (r) => resolve(r.ok ? r.reply : undefined), { maxReplyBytes: 1 << 20 }));
  });
  sock.destroy();
  return body;
}

// ---- the suite ------------------------------------------------------------------------------------

let server: LinkedPromptServer | undefined;
let second: LinkedPromptServer | undefined;

async function theDesk(): Promise<void> {
  console.log("\na linked conversation's permission on the desk");
  const allow = await held(permission({ command: `echo ${SECRET}` }));
  check("a linked conversation's permission is held and opens a prompt on the desk", allow.id !== undefined && isOpen(stateOf(allow.id)), stateOf(allow.id ?? ""));
  if (!allow.id) return;
  const content = readPrompt(allow.id).content;
  check("...a permission prompt for that tool, with its input shown and its cwd",
    content.kind === "permission" && isDeepStrictEqual(content.subject, { type: "tool", name: "Bash", input: { kind: "shown", value: { command: `echo ${SECRET}` } }, cwd: scratch }),
    content);
  check("...and the hook prints nothing while it is open", allow.run.child.exitCode === null);
  void answer(allow.id, "allow");
  check("an authorized allow comes back as exactly that decision", (await allow.run.done) === allowOut);
  await wait(100);
  check("...and the hook's receipt makes it sent, delivered", isSent(stateOf(allow.id), "delivered", "allow"), stateOf(allow.id));

  const deny = await held(permission({ command: "rm -rf build" }));
  if (!deny.id) return check("a second permission opens its own prompt", false);
  void answer(deny.id, "deny", { note: "not this one" });
  check("an authorized deny comes back as exactly that decision, with its message", (await deny.run.done) === denyOut("not this one"));

  const unauthorized = await held(permission({ command: "sleep 1" }));
  if (!unauthorized.id) return check("a third permission opens its own prompt", false);
  let refusal: unknown;
  await answer(unauthorized.id, "allow", {}, ITSELF).catch((e) => (refusal = e));
  check("an answer from someone the desk does not authorize changes nothing",
    (refusal as { code?: string })?.code === "permission-denied" && isOpen(stateOf(unauthorized.id)), { refusal, state: stateOf(unauthorized.id) });
  void answer(unauthorized.id, "deny");
  check("...and the authorized deny after it is what reaches Claude", (await unauthorized.run.done) === denyOut("Permission denied."));
}

async function theGate(): Promise<void> {
  console.log("\nwhat the host reads before it answers");
  check("a session with no binding and no material gets no decision, so Claude's dialog answers it",
    await noDecision({ ...permission({ command: "ls" }), session_id: UNBOUND, transcript_path: transcriptOf(UNBOUND) }));

  conn.served = false;
  check("a connection whose agent endpoint serves no prompt desk gets no decision", await noDecision(permission({ command: "ls" })));
  conn.served = true;

  for (const [label, change, restore] of [
    ["a connection that stopped", () => (conn.stopped = true), () => (conn.stopped = false)],
    ["a session re-bound to another connection", () => (conn.session = "re-bound"), () => (conn.session = SESSION)],
  ] as const) {
    const run = await held(permission({ command: `wait for ${label}` }));
    if (!run.id) { check(`${label}: its prompt opened`, false); continue; }
    change();
    void answer(run.id, "allow");
    const printed = await run.run.done;
    restore();
    check(`${label} between the prompt opening and its answer: no decision`, printed === "", printed);
    check(`...and the prompt stays sent, unconfirmed`, isSent(stateOf(run.id), "unconfirmed", "allow"), stateOf(run.id));
  }
}

async function theReceipt(): Promise<void> {
  console.log("\na reply with no verifying receipt");
  const material = readPromptMaterial(SESSION, transcriptOf(SESSION));
  const endpoint = { path: material.socket, token: material.key, version: material.version };
  const input = { command: "receipt" };
  const request = {
    event: permission(input), handoff: true, prompt: "c".repeat(32),
    digest: createHash("sha256").update(JSON.stringify(["Bash", input])).digest("hex"),
  };
  const before = new Set(openIds());
  const sock = connect(endpoint.path);
  sock.on("error", () => sock.destroy());
  const replied = new Promise<string | undefined>((resolve) => {
    sock.once("connect", () => clientExchange(sock, endpoint, request, (r) => resolve(r.ok ? r.reply : undefined), { maxReplyBytes: 1 << 20 }));
  });
  let id: string | undefined;
  for (let i = 0; i < 200 && !id; i++) {
    await wait(25);
    id = openIds().find((x) => !before.has(x));
  }
  if (!id) { sock.destroy(); return check("the crafted client's permission opened a prompt", false); }
  void answer(id, "allow");
  const reply = await replied;
  sock.write(`${"x".repeat(43)}\n`); // a well-formed line that is not this reply's receipt
  await wait(250);
  check("a reply whose receipt does not verify is no delivery: the prompt stays sent, unconfirmed",
    reply !== undefined && isSent(stateOf(id), "unconfirmed", "allow"), { reply: reply !== undefined, state: stateOf(id) });
  sock.destroy();
}

async function theImageRead(): Promise<void> {
  console.log("\nthe turn-image read this host answers itself");
  // The gateway puts `connection_id` on every routed tool call, so the real input has both keys.
  const reference = images.hold([picture("red"), picture("blue")]);
  const held2 = { reference, connection_id: CONNECTION };
  const foreign = elsewhere.hold([picture("green")]);
  const dropped = images.hold([picture("grey")]);
  images.release(dropped);
  secrets.push(reference, foreign, dropped);

  const before = new Set(openIds());
  const closedBefore = list().closed.length;
  check("the reference and this connection's own id are allowed at once", (await runHook(imageRead(held2)).done) === allowOut);
  check("...and nothing reached the prompt desk", openIds().every((x) => before.has(x)) && list().closed.length === closedBefore, list().closed.length);
  const body = await replyBody(imageRead(held2), IMAGE_TOOL, held2);
  check("...and the decision that crossed back carries neither the raw reference nor the connection id",
    body !== undefined && (JSON.parse(body) as { decision?: string }).decision === "allow" &&
      !secrets.some((s) => body.includes(s)), body);

  const cases: Array<readonly [string, Record<string, unknown>]> = [
    ["another conversation's connection id", imageRead({ reference, connection_id: FOREIGN_CONNECTION })],
    ["the second conversation's connection id", imageRead({ reference, connection_id: SECOND_CONNECTION })],
    ["the one-key input a reference alone makes", imageRead({ reference })],
    ["two keys with no connection id among them", imageRead({ reference, conn: CONNECTION })],
    ["a connection id that is not a string", imageRead({ reference, connection_id: 7 })],
    ["an unrelated key beside the two", imageRead({ reference, connection_id: CONNECTION, path: "/etc/passwd" })],
    ["a live reference another connection holds", imageRead({ reference: foreign, connection_id: CONNECTION })],
    ["a reference from a turn this connection no longer holds", imageRead({ reference: dropped, connection_id: CONNECTION })],
    ["an input naming a path instead of a reference", imageRead({ path: "/etc/passwd", connection_id: CONNECTION })],
    ["the same short name on another MCP server", imageRead(held2, "claude_ai_Cotal", `mcp__claude_ai_Cotal__${TURN_IMAGES_TOOL}`)],
    ["this plugin's tool name under another server's name", imageRead(held2, "claude_ai_Cotal")],
  ];
  for (const [label, event] of cases) {
    const run = await held(event);
    check(`${label} is not allowed at once; the owner is asked`, run.id !== undefined);
    if (!run.id) continue;
    void answer(run.id, "deny");
    await run.run.done;
  }

  check("an image read in a session with no binding gets no decision",
    await noDecision({ ...imageRead(held2), session_id: UNBOUND, transcript_path: transcriptOf(UNBOUND) }));

  // The second conversation holds a turn's images for 40 ms, so by now that turn has passed.
  const gone = expiring.hold([picture("amber")]);
  secrets.push(gone);
  await wait(120);
  const run = await held({
    ...imageRead({ reference: gone, connection_id: SECOND_CONNECTION }),
    session_id: SECOND, transcript_path: transcriptOf(SECOND),
  });
  check("a reference whose turn passed its time bound is not allowed at once; the owner is asked", run.id !== undefined);
  if (run.id) {
    void answer(run.id, "deny");
    await run.run.done;
  }
}

/** `event` as the host gets it over the personal pipe. */
const crossed = (event: Record<string, unknown>): Record<string, unknown> =>
  ({ hook_event_name: event.hook_event_name, session_id: SESSION, transcript_path: transcriptOf(SESSION), calls: JSON.parse(JSON.stringify(callFacts(event))) });

async function theCallsEnd(): Promise<void> {
  console.log("\na call answered in the terminal is over");
  const input = { command: `echo ${SECRET} at the terminal` };
  const began = crossed({ ...permission(input), hook_event_name: "PreToolUse", tool_use_id: "toolu_linked" });
  check("a call crosses the personal pipe as its id and a digest, without its name or its input",
    JSON.stringify(began).includes("toolu_linked") && !/Bash|echo/.test(JSON.stringify(began)) && !JSON.stringify(began).includes(SECRET), Object.keys(began));
  server!.observe(began);
  const asked = await held(permission(input));
  if (!asked.id) return check("its permission opens a prompt", false);
  server!.observe(crossed({ hook_event_name: "PostToolBatch", tool_calls: [{ tool_use_id: "toolu_other", tool_name: "Bash", tool_input: input }] }));
  check("the end of another call with its name and input leaves it open", isOpen(stateOf(asked.id)), stateOf(asked.id));
  server!.observe(crossed({ hook_event_name: "PostToolBatch", tool_calls: [{ tool_use_id: "toolu_linked", tool_name: "Bash", tool_input: input, tool_response: SECRET }] }));
  const printed = await asked.run.done, state = stateOf(asked.id);
  check("the end of its own call closes it withdrawn while the turn goes on, and the hook prints no decision",
    printed === "" && state?.kind === "closed" && state.outcome.kind === "withdrawn", { printed, state });
}

function theLogs(): void {
  console.log("\nwhat the logs carry");
  const lines = [...hostWarnings, ...deskWarnings, ...hookLogs];
  check("no tool input text, turn reference or connection id appears in the host's or the hook's log output",
    !lines.some((line) => secrets.some((s) => line.includes(s))), lines);
}

try {
  for (const session of [SESSION, SECOND]) {
    writeFileSync(transcriptOf(session), "");
    await observePersonalHook({ hook_event_name: "SessionStart", session_id: session, transcript_path: transcriptOf(session), cwd: scratch, source: "startup" });
  }
  server = await serveLinkedPrompts({
    session: SESSION, transcript: transcriptOf(SESSION), space: "linked", name: "conversation",
    live, images, warn: (m) => hostWarnings.push(m),
  });
  second = await serveLinkedPrompts({
    session: SECOND, transcript: transcriptOf(SECOND), space: "linked", name: "second",
    live: () => ({ id: SECOND_CONNECTION, desk }), images: expiring, warn: (m) => hostWarnings.push(m),
  });
  await theDesk();
  await theGate();
  await theReceipt();
  await theImageRead();
  await theCallsEnd();
  theLogs();
} catch (e) {
  check("the suite ran to its end", false, (e as Error).stack);
} finally {
  server?.close();
  second?.close();
  desk.close();
  rmSync(scratch, { recursive: true, force: true });
  if (priorTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = priorTmp;
  finish();
}
