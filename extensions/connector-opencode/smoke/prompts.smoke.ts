/**
 * OpenCode's permission asks and questions on the agent's prompt desk (SPEC 13.22), with no broker.
 *
 * Events in the shapes each line emits (2.x as measured on 2.0.24, 1.x as `@opencode-ai/sdk`'s v2
 * types name them) drive the shipped ask handlers against the shipped prompt desk. An answer is a
 * `prompt-answer` call on the desk's own handler, and OpenCode's HTTP API is a recorder that answers
 * as told. Covered: the prompt each ask opens, every reply and its request, an ask OpenCode does not
 * hold, a reply given at OpenCode's own dialog, the turn end, the sessions served, a form the
 * profile cannot carry, an ask that cannot be built, no desk, the gated tool call as a permission's
 * subject, and the connector's `prompts` declaration.
 *
 * Run: pnpm smoke:opencode-prompts
 */
import { isDeepStrictEqual } from "node:util";
import { AGENT_PROMPT_CONTENT_MAX_BYTES, canonicalJson, type AgentPrompt, type CotalEndpoint, type EpPrincipalServeContext, type PromptState, type PromptsOutput } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { createPromptDesk, type ServedPromptDesk } from "../../connector-core/src/prompt-desk.js";
import type { OpenCode2Context, OpenCode2Event } from "../src/opencode2-types.js";
import { runOpencode2Events } from "../src/plugin2.js";
import { opencode1Asks, opencode2Asks, type OpenCodeAsks } from "../src/prompt-asks.js";
import { opencodeConnector } from "../src/extension.js";

const { check, finish } = createSuite();
const flush = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

const SESSION = "ses_main";
interface World { desk: ServedPromptDesk; asks: OpenCodeAsks; sent: { path: string; method: string; body?: unknown }[]; holds: boolean | (() => Promise<boolean>); warnings: string[] }

function world(line: 1 | 2, opts: { served?: boolean } = {}): World {
  let seq = 0;
  const ep = { nextPromptsSeq: () => ++seq, setPromptsPresence: async () => {}, maxPayload: 1 << 20 } as unknown as CotalEndpoint;
  const desk = createPromptDesk(ep, () => {});
  const w = { desk, sent: [], holds: true, warnings: [] } as unknown as World;
  const make = line === 1 ? opencode1Asks : opencode2Asks;
  w.asks = make({
    desk: () => (opts.served === false ? undefined : desk),
    warn: (m) => w.warnings.push(m),
    session: () => SESSION,
    send: async (path, init) => {
      w.sent.push({ path, method: String(init.method), ...(init.body ? { body: JSON.parse(String(init.body)) } : {}) });
      return typeof w.holds === "function" ? w.holds() : w.holds;
    },
  });
  return w;
}

function call(w: World, command: string, args: Record<string, unknown>): unknown {
  const def = w.desk.handlers().find((d) => d.command === command)!;
  return def.handler({
    endpoint: "agent", principal: { owner: "u_alice", actor: "coder", uid: "a".repeat(26), runtimeId: "r".repeat(16) },
    caller: { owner: "u_alice", actor: "web", uid: "w".repeat(26) }, authority: "owner",
    request: { v: 1, id: "req", command, args }, receivedAtMonotonicMs: performance.now(),
    replyFits: () => true, signal: new AbortController().signal,
  } as unknown as EpPrincipalServeContext);
}
const list = (w: World) => call(w, "prompts", {}) as PromptsOutput;
const only = (w: World) => list(w).open[0]!;
const read = (w: World, id: string) => (call(w, "prompt", { id }) as { prompt: AgentPrompt }).prompt;
const stateOf = (w: World, id: string): PromptState | undefined => [...list(w).open, ...list(w).closed].find((s) => s.id === id)?.state;
async function answer(w: World, id: string, option: string, extra: { note?: string; values?: Record<string, unknown> } = {}) {
  const p = read(w, id);
  const out = (await call(w, "prompt-answer", { id, digest: p.digest, option, ...extra })) as { state: PromptState };
  await flush();
  return out.state;
}
const closedAs = (s: PromptState | undefined, outcome: Record<string, unknown>) =>
  s?.kind === "closed" && Object.entries(outcome).every(([k, v]) => isDeepStrictEqual((s.outcome as Record<string, unknown>)[k], v));

// The permission request and the question form as OpenCode 2.0.24 sent them.
const permission2 = (id = "per_1", sessionID = SESSION) => ({
  id, sessionID, action: "shell", resources: ["echo perm-check"], save: ["echo *"],
  source: { type: "tool", messageID: "msg_1", id: "call_1" },
});
const questionForm = (id = "frm_1") => ({
  form: {
    id, sessionID: SESSION, title: "Questions", metadata: { kind: "question", tool: { messageID: "msg_2", id: "call_2" } },
    fields: [{ key: "q0", title: "Color", description: "Which color do you prefer, red or blue?", type: "string", custom: true,
      options: [{ value: "Red", label: "Red", description: "I prefer red" }, { value: "Blue", label: "Blue", description: "I prefer blue" }] }],
  },
});

console.log("\nOpenCode 2.x: a permission ask");
{
  const w = world(2);
  w.asks.event("permission.asked", permission2());
  const p = read(w, only(w).id);
  check("it opens a permission prompt naming what the call would touch, with once, always and reject",
    isDeepStrictEqual(p.content, {
      kind: "permission", title: "Allow shell?", body: { format: "text", text: "echo perm-check" },
      subject: { type: "ai.cotal.opencode.permission", data: { action: "shell", patterns: ["echo perm-check"] } },
      options: [
        { id: "once", label: "Allow once", effect: "proceed" },
        { id: "always", label: "Allow always", effect: "proceed", persists: "Saves an allow rule for this project: shell echo *" },
        { id: "reject", label: "Reject", effect: "refuse", note: "optional" },
      ],
      source: { harness: "opencode", toolCallId: "call_1" },
    }), p.content);
  const state = await answer(w, p.id, "once");
  check("allow once replies once on the session's permission route and closes answered",
    isDeepStrictEqual(w.sent, [{ path: "/api/session/ses_main/permission/per_1/reply", method: "POST", body: { decision: "once" } }]) && closedAs(state, { kind: "answered" }),
    { sent: w.sent, state });
  w.asks.event("permission.replied", { sessionID: SESSION, requestID: "per_1", reply: "once" });
  check("OpenCode's reply event for an answer given here changes nothing", closedAs(stateOf(w, p.id), { kind: "answered" }));
}
{
  const w = world(2);
  w.asks.event("permission.asked", permission2());
  const state = await answer(w, only(w).id, "reject", { note: "use ls instead" });
  check("reject carries its note to OpenCode as the message",
    isDeepStrictEqual(w.sent[0]?.body, { decision: "reject", message: "use ls instead" }) && closedAs(state, { kind: "answered" }), { sent: w.sent, state });
}
{
  const w = world(2);
  w.asks.event("permission.asked", permission2());
  const state = await answer(w, only(w).id, "reject");
  check("reject with no note still sends a message, since OpenCode ends the turn on a reject without one",
    isDeepStrictEqual(w.sent[0]?.body, { decision: "reject", message: "The user declined this tool call" }) && closedAs(state, { kind: "answered" }), { sent: w.sent, state });
}
{
  const w = world(2);
  w.holds = false;
  w.asks.event("permission.asked", permission2());
  const state = await answer(w, only(w).id, "always");
  check("a reply OpenCode does not hold closes undelivered", closedAs(state, { kind: "undelivered" }), state);
}
{
  const w = world(2);
  w.asks.event("permission.asked", permission2());
  const id = only(w).id;
  w.asks.event("permission.replied", { sessionID: SESSION, requestID: "per_1", reply: "reject" });
  await flush();
  check("a reject given at OpenCode's own dialog closes the prompt as answered there, refused",
    closedAs(stateOf(w, id), { kind: "local", seen: { tie: "prompt", effect: "refuse" } }) && w.sent.length === 0, stateOf(w, id));
  w.asks.event("permission.asked", permission2("per_2"));
  const second = only(w).id;
  w.asks.turnEnded();
  await flush();
  check("the turn's end withdraws a prompt nobody answered", closedAs(stateOf(w, second), { kind: "withdrawn" }), stateOf(w, second));
}
{
  const w = world(2);
  w.asks.event("permission.asked", permission2("per_other", "ses_other"));
  check("another session's ask opens nothing", list(w).open.length === 0);
  w.asks.event("session.created", { sessionID: "ses_child", parentID: SESSION });
  w.asks.event("permission.asked", permission2("per_child", "ses_child"));
  const p = read(w, only(w).id);
  check("a subagent session's ask opens a prompt scoped to that session",
    isDeepStrictEqual(p.content.source, { harness: "opencode", scope: "ses_child", toolCallId: "call_1" }), p.content.source);
}

console.log("\nA subagent in the background goes on after the agent's own turn");
/** One line's subagents: their tool calls, their asks and the events of their sessions. 2.x events go
 *  through the plugin's event loop, which is still reading when `emit` returns. */
function subagents(line: 1 | 2, ...sessions: string[]) {
  const w = world(line);
  const queue: OpenCode2Event[] = [];
  let wake = (): void => {};
  const stream = async function* () { for (;;) { const ev = queue.shift(); if (ev) yield ev; else await new Promise<void>((r) => { wake = r; }); } };
  const nothing = { event() {} }, done = async () => {};
  if (line === 2) void runOpencode2Events({ event: { subscribe: stream } } as unknown as OpenCode2Context, new AbortController().signal,
    { agent: { noteActivity() {} } as never, asks: w.asks, commands: nothing, native: nothing, sessionSteer: nothing, safeStatus: done, completeTurn: done, ack() {}, abandon() {}, state: { sessionID: SESSION } },
    { owns: () => true, shutdown() {}, ended() {} });
  const emit = async (type: string, data: Record<string, unknown>, durable?: OpenCode2Event["durable"]): Promise<void> => {
    if (line === 1) w.asks.event(type, data);
    else { queue.push({ type, data, ...(durable ? { durable } : {}) }); wake(); }
    await flush();
  };
  const created = (id: string): void => w.asks.event("session.created", line === 1 ? { info: { id, parentID: SESSION } } : { sessionID: id, parentID: SESSION });
  for (const id of ["ses_child", ...sessions]) created(id);
  return {
    w,
    created,
    ends: line === 1 ? ["session.idle"] : ["session.execution.succeeded", "session.execution.failed", "session.execution.interrupted"],
    emit,
    /** An event of a session's life, at position `seq` of its log when given. 1.x names a deleted session in `info`. */
    event: (type: string, session: string, seq?: number) => emit(type, line === 1 && type === "session.deleted" ? { info: { id: session, parentID: SESSION } } : { sessionID: session },
      seq === undefined ? undefined : { aggregateID: session, seq }),
    started: (id: string, session: string, command: string) => w.asks.toolStarted(id, { name: "bash", input: () => ({ command }) }, session),
    /** Raises an ask that names the call `call`, and answers the id of its prompt. */
    async ask(id: string, session: string, call: string): Promise<string> {
      const before = new Set(list(w).open.map((s) => s.id));
      await emit("permission.asked", line === 1
        ? { id, sessionID: session, permission: "bash", patterns: ["git push"], always: [], tool: { messageID: "msg_1", callID: call } }
        : { ...permission2(id, session), source: { type: "tool", messageID: "msg_1", id: call } });
      return list(w).open.find((s) => !before.has(s.id))?.id ?? "none";
    },
    subject: (id: string) => id === "none" ? undefined : read(w, id).content.subject,
  };
}
const shownInput = (command: string) => ({ type: "tool", name: "bash", input: { kind: "shown", value: { command } } });
const isOpen = (w: World, id: string) => stateOf(w, id)?.kind === "open";
const isWithdrawn = (w: World, id: string) => closedAs(stateOf(w, id), { kind: "withdrawn" });
for (const line of [1, 2] as const) {
  {
    const { ask, created } = subagents(line);
    created("");
    check(`${line}.x: a session without an id is no subagent, and its ask opens no prompt`, (await ask("per_none", "", "call_1")) === "none");
  }
  {
    const { w, ask, started, subject } = subagents(line);
    started("call_c", "ses_child", "git push");
    const own = await ask("per_own", SESSION, "call_o"), child = await ask("per_child", "ses_child", "call_c");
    w.asks.turnEnded();
    await flush();
    check(`${line}.x: \`turnEnded\`, for the agent's own turn, withdraws its own ask and leaves a subagent's open`, isWithdrawn(w, own) && isOpen(w, child), [stateOf(w, own), stateOf(w, child)]);
    await answer(w, child, "once");
    check(`${line}.x: the subagent's ask can still be answered, and the answer goes out for its request`,
      closedAs(stateOf(w, child), { kind: "answered" }) && isDeepStrictEqual(w.sent, [line === 1
        ? { path: "/permission/per_child/reply", method: "POST", body: { reply: "once" } }
        : { path: "/api/session/ses_child/permission/per_child/reply", method: "POST", body: { decision: "once" } }]), [stateOf(w, child), w.sent]);
    check(`${line}.x: a call the subagent started before that is still shown with its input`, isDeepStrictEqual(subject(await ask("per_later", "ses_child", "call_c")), shownInput("git push")));
  }
  for (const type of [...subagents(line).ends, "session.deleted"]) {
    const { w, ask, created, event, started, subject } = subagents(line, "ses_sibling");
    for (const session of [SESSION, "ses_child", "ses_sibling"]) started("call_1", session, `echo ${session}`);
    const own = await ask("per_own", SESSION, "call_1"), mine = await ask("per_child", "ses_child", "call_1"), sibling = await ask("per_sibling", "ses_sibling", "call_1");
    const shown = [own, mine, sibling].map(subject);
    await event(type, "ses_other", 9);
    const before = isOpen(w, mine);
    await event(type, "ses_child", 9);
    check(`${line}.x: \`${type}\` of a subagent's session withdraws its ask and no other`, before && isWithdrawn(w, mine) && isOpen(w, own) && isOpen(w, sibling), [before, stateOf(w, mine), stateOf(w, own), stateOf(w, sibling)]);
    const deleted = type === "session.deleted", patterns = "ai.cotal.opencode.permission";
    let next = subject(await ask("per_child2", "ses_child", "call_1"));
    check(`${line}.x: after \`${type}\` ${deleted ? "no ask of that session opens a prompt" : "the session's next ask opens a prompt"}`, deleted ? next === undefined : next?.type === patterns, next);
    if (deleted) {
      // Only a session created under the same id could still show a call that was kept.
      created("ses_child");
      next = subject(await ask("per_child3", "ses_child", "call_1"));
    }
    const others = [await ask("per_own2", SESSION, "call_1"), await ask("per_sibling2", "ses_sibling", "call_1")].map(subject);
    const inputs = [SESSION, "ses_child", "ses_sibling"].map((session) => shownInput(`echo ${session}`));
    check(`${line}.x: a call id used in three sessions shows each its own input, and \`${type}\` forgets only that session's call`,
      isDeepStrictEqual(shown, inputs) && next?.type === patterns && isDeepStrictEqual(others, [inputs[0], inputs[2]]), [shown, next, others]);
  }
  for (const type of [...subagents(line).ends, "session.deleted"]) for (const arrives of [true, false]) {
    const { w, ask, event } = subagents(line);
    const mine = await ask("per_child", "ses_child", "call_1");
    let settle = (_arrived: boolean): void => {};
    w.holds = () => new Promise<boolean>((resolve, reject) => { settle = (arrived) => arrived ? resolve(true) : reject(new Error("no reply")); });
    const answered = answer(w, mine, "once");
    await event(type, "ses_child", 9);
    const meanwhile = stateOf(w, mine);
    settle(arrives);
    await answered;
    await flush();
    check(`${line}.x: an answer on its way at \`${type}\` closes as ${arrives ? "answered once OpenCode confirms it" : "unconfirmed once its reply fails"}`,
      meanwhile?.kind === "sent" && closedAs(stateOf(w, mine), { kind: arrives ? "answered" : "unconfirmed" }), [meanwhile, stateOf(w, mine)]);
  }
}
{
  const { w, ask, emit } = subagents(1);
  const mine = await ask("per_child", "ses_child", "call_1");
  await emit("session.error", { sessionID: "ses_child" });
  check("1.x: an error in a subagent's session, as for a command OpenCode refused, leaves its ask open", isOpen(w, mine), stateOf(w, mine));
}
for (const type of subagents(2).ends) {
  {
    const { w, ask, event, started, subject } = subagents(2);
    await event("session.execution.started", "ses_child", 1);
    const first = await ask("per_first", "ses_child", "call_0");
    await event("session.execution.started", "ses_child", 3);
    started("call_1", "ses_child", "git push");
    const second = await ask("per_second", "ses_child", "call_1");
    await event(type, "ses_child", 2);
    await event(type, "ses_child", 2);
    check(`2.x: \`${type}\` withdraws what was asked before its position in the session's log, and leaves an ask and a call from after it`,
      isWithdrawn(w, first) && isOpen(w, second) && isDeepStrictEqual(subject(await ask("per_more", "ses_child", "call_1")), shownInput("git push")), [stateOf(w, first), stateOf(w, second), list(w)]);
    await event(type, "ses_child", 4);
    check(`2.x: the next \`${type}\` withdraws those too`, isWithdrawn(w, second) && list(w).open.length === 0, list(w));
  }
  for (const [what, durable] of [["no position", undefined], ["a position in another session's log", { aggregateID: "ses_other", seq: 1 }], ...["12", Infinity, NaN].map((seq) => [`the position ${String(seq)}`, { aggregateID: "ses_child", seq: seq as number }] as const)] as const) {
    const { w, ask, event, emit } = subagents(2);
    await event("session.execution.started", "ses_child", 3);
    const mine = await ask("per_child", "ses_child", "call_1");
    await emit(type, { sessionID: "ses_child" }, durable);
    const next = await ask("per_next", "ses_child", "call_2");
    const open = isOpen(w, next);
    await event(type, "ses_child", 4);
    check(`2.x: \`${type}\` with ${what} withdraws the session's open asks, and its later events still count`, isWithdrawn(w, mine) && open && isWithdrawn(w, next), list(w));
  }
}
{
  const { w, ask, event } = subagents(2);
  const mine = await ask("per_child", "ses_child", "call_1");
  await event("session.deleted", "ses_child");
  check("2.x: a deletion without a position withdraws the session's ask, and no later one opens a prompt", isWithdrawn(w, mine) && await ask("per_next", "ses_child", "call_2") === "none", list(w));
}

console.log("\nThe gated tool call as the subject");
{
  const w = world(2);
  // The hook's event as 2.x hands it over; a later hook may replace its input before the tool runs.
  const started = { tool: "shell", id: "call_1", input: { command: "echo perm-check" } as Record<string, unknown> };
  w.asks.toolStarted(started.id, { name: started.tool, input: () => started.input }, SESSION);
  started.input = { command: "echo perm-check", timeout: 120 };
  w.asks.event("permission.asked", permission2());
  const p = read(w, only(w).id);
  check("a permission ask's subject is its tool call, with the input as the last hook left it, and the patterns as its body",
    isDeepStrictEqual(p.content.subject, { type: "tool", name: "shell", input: { kind: "shown", value: { command: "echo perm-check", timeout: 120 } } })
      && p.content.body?.text === "echo perm-check" && p.content.options.length === 3 && w.warnings.length === 0, { content: p.content, warnings: w.warnings });
}
{
  const w = world(2);
  const input = { path: "big.txt", content: "x".repeat(AGENT_PROMPT_CONTENT_MAX_BYTES) };
  w.asks.toolStarted("call_1", { name: "write", input: () => input }, SESSION);
  w.asks.event("permission.asked", { ...permission2(), action: "edit", resources: ["big.txt"], save: [] });
  const p = read(w, only(w).id);
  check("an input over the content limit is left out with its size, and only Reject is offered, since nobody may approve an input they cannot see",
    isDeepStrictEqual(p.content.subject, { type: "tool", name: "write", input: { kind: "omitted", bytes: Buffer.byteLength(canonicalJson(input)) } })
      && isDeepStrictEqual(p.content.options.map((o) => o.id), ["reject"]) && p.content.body?.text === "big.txt", p.content);
}
{
  // Two bytes a character, so a size in characters is a wrong one.
  const long = `echo ${"é".repeat(AGENT_PROMPT_CONTENT_MAX_BYTES)}`, touches = `What this call would touch is too large to show here (${Buffer.byteLength(long)} bytes).`;
  const omitted = (command: string) => ({ kind: "omitted", bytes: Buffer.byteLength(canonicalJson({ command })) });
  const prompt = (line: 1 | 2, pattern: string, tool?: { name: string; command: string }) => {
    const w = world(line);
    if (tool) w.asks.toolStarted("call_1", { name: tool.name, input: () => ({ command: tool.command }) }, SESSION);
    w.asks.event("permission.asked", line === 2 ? { ...permission2(), resources: [pattern] } : { id: "per_1", sessionID: SESSION, permission: "shell", patterns: [pattern], metadata: {}, always: [], tool: { messageID: "msg_1", callID: "call_1" } });
    const { content } = read(w, only(w).id);
    return { subject: content.subject, body: content.body?.text, options: content.options.map((o) => o.id) };
  };
  for (const line of [1, 2] as const) {
    const p = prompt(line, long, { name: "shell", command: long });
    check(`${line}.x: a command too long to show still names its tool and the size of its input`, isDeepStrictEqual(p, { subject: { type: "tool", name: "shell", input: omitted(long) }, body: touches, options: ["reject"] }), p);
  }
  const short = prompt(2, long, { name: "shell", command: "ls" });
  check("a short input is shown when only what the call would touch is too long",
    isDeepStrictEqual(short, { subject: { type: "tool", name: "shell", input: { kind: "shown", value: { command: "ls" } } }, body: touches, options: ["reject"] }), short);
  const unnamed = { subject: { type: "ai.cotal.opencode.permission", data: { action: "shell", omittedBytes: Buffer.byteLength(canonicalJson([long])) } }, body: undefined, options: ["reject"] };
  const name = prompt(2, long, { name: "x".repeat(AGENT_PROMPT_CONTENT_MAX_BYTES), command: "ls" }), unseen = prompt(2, long);
  check("a tool whose name alone is too long, or a call that was not seen, is asked about by its action", isDeepStrictEqual([name, unseen], [unnamed, unnamed]), [name, unseen]);
}
{
  const w = world(2);
  w.asks.toolStarted("call_1", { name: "shell", input: () => ({ command: "echo perm-check" }) }, SESSION);
  w.asks.turnEnded();
  w.asks.event("permission.asked", permission2());
  const p = read(w, only(w).id);
  check("a call from an ended turn is forgotten, so an ask naming a call not seen shows what the call would touch, and says why",
    p.content.subject?.type === "ai.cotal.opencode.permission" && w.warnings.some((m) => m.includes("call_1")), { subject: p.content.subject, warnings: w.warnings });
}
{
  const w = world(1);
  const output = { args: { command: "git push" } };
  w.asks.toolStarted("call_1", { name: "bash", input: () => output.args }, SESSION);
  w.asks.event("permission.asked", { id: "per_1", sessionID: SESSION, permission: "bash", patterns: ["git push"], metadata: {}, always: [], tool: { messageID: "msg_1", callID: "call_1" } });
  check("on 1.x the subject is the call `tool.execute.before` saw, its arguments shown",
    isDeepStrictEqual(read(w, only(w).id).content.subject, { type: "tool", name: "bash", input: { kind: "shown", value: { command: "git push" } } }), read(w, only(w).id).content);
}

const UNBUILT: [string, () => unknown, string][] = [
  ["holds half an emoji", () => ({ command: "echo 😀".slice(0, -1) }), "surrogate"],
  ["throws a text", () => { throw "no input"; }, "no input"],
  ["throws a value with no text", () => { throw Object.create(null); }, "could not be turned into a prompt"],
  ["throws an error with no message", () => { throw new Error(); }, "could not be turned into a prompt"],
];
const permissionOn = (line: 1 | 2) => line === 2 ? permission2() : { id: "per_1", sessionID: SESSION, permission: "bash", patterns: ["echo"], metadata: {}, always: [], tool: { messageID: "msg_1", callID: "call_1" } };
for (const line of [1, 2] as const) for (const [what, input, reason] of UNBUILT) {
  const w = world(line);
  w.asks.toolStarted("call_1", { name: "shell", input }, SESSION);
  w.asks.event("permission.asked", permissionOn(line));
  await flush();
  check(`on ${line}.x an ask whose input ${what} opens no prompt and sends OpenCode no reply, and the log says why`,
    list(w).open.length === 0 && list(w).closed.length === 0 && w.sent.length === 0 && w.warnings.length === 1 && w.warnings[0]!.includes("no prompt for ask per_1") && w.warnings[0]!.includes(reason), { prompts: list(w), sent: w.sent, warnings: w.warnings });
}
for (const line of [1, 2] as const) {
  const w = world(line);
  let broken = false;
  w.asks.toolStarted("call_1", { name: "shell", input: () => { if (broken) throw new Error("no input"); return { command: "echo" }; } }, SESSION);
  w.asks.event("permission.asked", permissionOn(line));
  const { id } = only(w);
  broken = true;
  w.asks.event("permission.asked", permissionOn(line));
  await answer(w, id, "once");
  check(`on ${line}.x a repeated ask leaves its open prompt as it is, and the answer given there is sent`,
    w.warnings.length === 0 && list(w).open.length === 0 && list(w).closed.length === 1 && w.sent.length === 1, { prompts: list(w), sent: w.sent, warnings: w.warnings });
}

console.log("\nOpenCode 2.x: a question");
{
  const w = world(2);
  w.asks.event("form.created", questionForm());
  const p = read(w, only(w).id);
  check("the question tool's form opens a question prompt whose choices are a single choice, with submit and dismiss",
    isDeepStrictEqual(p.content, {
      kind: "question", title: "Questions",
      options: [{ id: "submit", label: "Submit", effect: "proceed", form: "required" }, { id: "dismiss", label: "Dismiss", effect: "cancel" }],
      form: { schema: { type: "object", properties: { q0: { type: "string", title: "Color", description: "Which color do you prefer, red or blue?",
        oneOf: [{ const: "Red", title: "Red", description: "I prefer red" }, { const: "Blue", title: "Blue", description: "I prefer blue" }] } } } },
      source: { harness: "opencode", toolCallId: "call_2" },
    }), p.content);
  const state = await answer(w, p.id, "submit", { values: { q0: "Blue" } });
  check("submit replies with the answer per field key and closes answered",
    isDeepStrictEqual(w.sent, [{ path: "/api/session/ses_main/form/frm_1/reply", method: "POST", body: { answer: { q0: "Blue" } } }]) && closedAs(state, { kind: "answered" }),
    { sent: w.sent, state });
}
{
  const w = world(2);
  w.asks.event("form.created", questionForm());
  const state = await answer(w, only(w).id, "dismiss");
  check("dismiss cancels the form", isDeepStrictEqual(w.sent, [{ path: "/api/session/ses_main/form/frm_1", method: "DELETE" }]) && closedAs(state, { kind: "answered" }), { sent: w.sent, state });
  w.asks.event("form.created", questionForm("frm_2"));
  const id = only(w).id;
  w.asks.event("form.cancelled", { id: "frm_2", sessionID: SESSION });
  await flush();
  check("a form dismissed at OpenCode's own dialog closes as answered there, cancelled",
    closedAs(stateOf(w, id), { kind: "local", seen: { tie: "prompt", effect: "cancel" } }), stateOf(w, id));
  const form = questionForm("frm_3");
  form.form.fields.push({ key: "link", type: "external", url: "https://example.test" } as never);
  w.asks.event("form.created", form);
  check("a form with a field the profile cannot carry is left to OpenCode's dialog, and says why",
    list(w).open.length === 0 && w.warnings.some((m) => m.includes("frm_3") && m.includes("external")), w.warnings);
}

{
  const w = world(2);
  const emoji = questionForm();
  emoji.form.title = `${"x".repeat(198)}\u{1F600} and more`;
  w.asks.event("form.created", emoji);
  check("a form with an emoji where a title ends opens a prompt, its title cut before the emoji",
    list(w).open.length === 1 && read(w, only(w).id).content.title === `${"x".repeat(198)}…`, { prompts: list(w), warnings: w.warnings });
}

console.log("\nOpenCode 1.x");
{
  const w = world(1);
  w.asks.event("permission.asked", { id: "per_1", sessionID: SESSION, permission: "bash", patterns: ["git push"], metadata: {}, always: ["git push *"], tool: { messageID: "msg_1", callID: "call_1" } });
  const p = read(w, only(w).id);
  check("a permission ask says always lasts for the OpenCode session",
    p.content.title === "Allow bash?" && p.content.options[1]?.persists === "Allows bash git push * for the rest of this OpenCode session", p.content);
  const state = await answer(w, p.id, "always");
  check("allow always replies always on the permission route",
    isDeepStrictEqual(w.sent, [{ path: "/permission/per_1/reply", method: "POST", body: { reply: "always" } }]) && closedAs(state, { kind: "answered" }), { sent: w.sent, state });
}
{
  const w = world(1);
  w.asks.event("permission.asked", { id: "per_1", sessionID: SESSION, permission: "bash", patterns: ["git push"], metadata: {}, always: [], tool: { messageID: "msg_1", callID: "call_1" } });
  const state = await answer(w, only(w).id, "reject");
  check("on 1.x a reject with no note also sends a message",
    isDeepStrictEqual(w.sent, [{ path: "/permission/per_1/reply", method: "POST", body: { reply: "reject", message: "The user declined this tool call" } }]) && closedAs(state, { kind: "answered" }), { sent: w.sent, state });
}
{
  const w = world(1);
  w.asks.event("question.asked", {
    id: "que_1", sessionID: SESSION, tool: { messageID: "msg_1", callID: "call_9" },
    questions: [
      { question: "Which branch?", header: "Branch", options: [{ label: "main", description: "the default" }, { label: "dev", description: "work in progress" }] },
      { question: "Which checks?", header: "Checks", multiple: true, options: [{ label: "lint", description: "" }, { label: "test", description: "" }] },
    ],
  });
  const p = read(w, only(w).id);
  const schema = p.content.form?.schema as { properties: Record<string, { type: string; items?: unknown }> };
  check("a question request opens one question prompt, a field per question, a multiple one as a multiple choice",
    p.content.kind === "question" && p.content.title === "Questions" && schema.properties.q0?.type === "string"
      && isDeepStrictEqual(schema.properties.q1, { type: "array", title: "Checks", description: "Which checks?", items: { anyOf: [{ const: "lint", title: "lint" }, { const: "test", title: "test" }] } }),
    p.content);
  const state = await answer(w, p.id, "submit", { values: { q0: "dev", q1: ["lint", "test"] } });
  check("submit replies with one list of labels per question",
    isDeepStrictEqual(w.sent, [{ path: "/question/que_1/reply", method: "POST", body: { answers: [["dev"], ["lint", "test"]] } }]) && closedAs(state, { kind: "answered" }), { sent: w.sent, state });
  w.asks.event("question.asked", { id: "que_2", sessionID: SESSION, questions: [{ question: "Go on?", header: "Go", options: [] }] });
  await answer(w, only(w).id, "dismiss");
  check("dismiss rejects the question", isDeepStrictEqual(w.sent[1], { path: "/question/que_2/reject", method: "POST", body: {} }), w.sent);
  w.asks.event("question.asked", { id: "que_3", sessionID: SESSION, questions: [{ question: "Go on?", header: "Go", options: [] }] });
  const id = only(w).id;
  w.asks.event("question.replied", { sessionID: SESSION, requestID: "que_3", answers: [["yes"]] });
  await flush();
  check("a question answered at OpenCode's own dialog closes as answered there", closedAs(stateOf(w, id), { kind: "local", seen: { tie: "prompt", effect: "proceed" } }), stateOf(w, id));
}
{
  const w = world(1, { served: false });
  w.asks.event("permission.asked", { id: "per_1", sessionID: SESSION, permission: "bash", patterns: ["ls"], metadata: {}, always: [] });
  check("with no desk served, an ask opens nothing", list(w).open.length === 0);
}

check("the OpenCode connector declares that its sessions serve prompts", opencodeConnector.prompts === true);
finish();
