/**
 * OpenCode 2.x `session-steer` against a fake HTTP API and fed events, each cell with its control:
 * the stable-release fence, attachment before serving, a fresh message id recorded before the `POST`,
 * `queued` only from the reply or the enqueue event naming that id in the owned session, `changed`
 * compared by native field, pre-hook refusals told apart from everything else (a late session not
 * found is unknown), the seat busy and working until OpenCode answers the POST or reports the session
 * idle, quiesce refusing while one is in flight, a stop waiting at most 1 s, the pass-through held
 * with the busy hold and checked ahead of the sleep latch, and a deleted session switching the
 * command off. No OpenCode.
 *
 * Run: tsx extensions/connector-opencode/smoke/session-steer2.smoke.ts
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { OpenCodeBodyError, OpenCodeHttpError, privateOpenCodeApi, type OpenCodeApi } from "../src/opencode2-http.js";
import { AgentPresence } from "../../connector-core/src/agent-presence.js";
import { createCommandLane } from "../../connector-core/dist/agent-commands.js";
import { opencode2Commands } from "../src/commands2.js";
import { quiesceSeat, reasonWhenInFlight } from "../src/sleep-gate.js";
import { dispatchOpencode2Event } from "../src/plugin2.js";
import type { OpenCode2Event } from "../src/opencode2-types.js";
import { admittedChanged, IdleGate, opencodeSessionSteer, applyRootStatus, ownsPresence, SESSION_STEER_STOP_MS, SubmittedPrompt, UnboundDeletions, type RootStatus, promptHookPassThrough, refusedBeforeHooks, sessionSteerRelease } from "../src/session-steer2.js";
import { SessionSteerRefused, SessionSteerUnserved, type SessionSteerSignal } from "@cotal-ai/connector-core";

const { check, finish } = createSuite();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

// ── the version fence (D5, B4) ──
check("published stable releases inside 2.1.2 to 2.6.5 are served, as --version prints them",
  sessionSteerRelease("opencode v2.6.5") === "2.6.5" && sessionSteerRelease("2.1.2") === "2.1.2" && sessionSteerRelease("opencode-native v2.4.3") === "2.4.3");
check("a prerelease, a build suffix, a missing tag, an unread later tag, 2.1.1 and 1.x are not",
  ["2.6.5-beta.1", "2.4.3+local", "2.6.2", "2.6.6", "2.1.1", "1.19.6", "local", undefined].every((v) => sessionSteerRelease(v) === undefined));

// ── pre-hook refusals (D4, B3) ──
const http = (status: number, tag: string, message: string, field?: string, kind?: string) => new OpenCodeHttpError(status, tag, field, message, kind);
check("a native-shaped session not found is not a refusal: OpenCode can answer it after storing the words",
  !refusedBeforeHooks(http(404, "SessionNotFoundError", "Session not found: ses_1")));
check("control: session closed and body validation are refusals before the hooks",
  refusedBeforeHooks(http(409, "ConflictError", "OpenCode HTTP 409: Session is closed and read-only: ses_1"))
  && refusedBeforeHooks(http(400, "InvalidRequestError", "bad", undefined, "Payload")));
check("control: an id conflict, an attachment or skill error from the hooks, a 5xx and a timeout are not",
  !refusedBeforeHooks(http(409, "ConflictError", "Prompt message ID conflicts with an existing durable record: msg_1"))
  && !refusedBeforeHooks(http(400, "InvalidRequestError", "bad file", "files"))
  && !refusedBeforeHooks(http(502, "SkillLoadError", "skill"))
  && !refusedBeforeHooks(http(500, "UnknownError", "x")) && !refusedBeforeHooks(new Error("The operation was aborted due to timeout")));

// ── changed, by native field ──
const same = { type: "user", delivery: "steer", payload: { text: "hi" } };
check("the same text, steer delivery and no added parts is unchanged", !admittedChanged(same, "hi"));
check("control: another text, queue delivery, or an added file, agent or skill is changed",
  admittedChanged({ ...same, payload: { text: "[prefix]\n\nhi" } }, "hi") && admittedChanged({ ...same, delivery: "queue" }, "hi")
  && admittedChanged({ ...same, payload: { text: "hi", files: [{ uri: "x" }] } }, "hi")
  && admittedChanged({ ...same, payload: { text: "hi", agents: [{}] } }, "hi") && admittedChanged({ ...same, payload: { text: "hi", skills: [{ id: "s" }] } }, "hi"));

// ── the dispatcher ──
interface Post { path: string; body: { id: string; text: string; delivery: string } }
function rig(version = "opencode v2.6.5") {
  const posts: Post[] = [];
  let reply: (p: Post) => Promise<unknown> = () => new Promise(() => {});
  const api = (async (path: string, init?: RequestInit) => {
    const p = { path, body: JSON.parse(String(init?.body)) } as Post;
    posts.push(p);
    return reply(p);
  }) as unknown as OpenCodeApi;
  let session: string | undefined;
  const passThrough = new Set<string>();
  const seat = { asleep: undefined as string | undefined, hooks: 0, idle: false, idleAsks: 0 };
  const s = opencodeSessionSteer({
    api, version, session: () => session, passThrough, asleep: () => seat.asleep,
    hook: () => { seat.hooks++; let held = true; return () => { if (held) { held = false; seat.hooks--; } }; },
    idle: async () => { seat.idleAsks++; return seat.idle; },
  });
  return { s, posts, passThrough, seat, attach: (id: string | undefined) => { session = id; s.changed(); }, setReply: (f: typeof reply) => { reply = f; } };
}
const send = (r: ReturnType<typeof rig>, text = "hi") => {
  const ctrl = new AbortController();
  let handed = false;
  const p = r.s.dispatcher.send({ id: "abcdefghijklmnopqrstuvwxyz", text }, () => { handed = true; }, ctrl.signal);
  return { p, ctrl, handed: () => handed };
};

{
  const r = rig();
  let watched = 0;
  r.s.dispatcher.watch?.(() => watched++);
  check("not served before the owned session is attached", r.s.dispatcher.unsupported()?.includes("not attached") === true);
  r.attach("ses_1");
  check("control: served once attached, and presence is told", r.s.dispatcher.unsupported() === undefined && watched === 1 && r.s.dispatcher.reach?.() === "next-request");
  check("the dispatcher says the words show as the owner's own message", r.s.dispatcher.as?.() === "user");
  check("a prerelease seat is not served even when attached", (() => { const p = rig("opencode v2.6.5-beta.1"); p.attach("ses_1"); return p.s.dispatcher.unsupported()?.includes("2.1.2 to 2.6.5") === true; })());
}

{
  const r = rig();
  r.attach("ses_1");
  const { p, handed } = send(r);
  await flush();
  const post = r.posts[0];
  check("one POST to the owned session, steer delivery, under a fresh msg_ id recorded before it went, passed through Cotal's own hook",
    r.posts.length === 1 && post.path === "/api/session/ses_1/prompt" && post.body.delivery === "steer" && /^msg_[0-9a-f]{12}/.test(post.body.id) && r.passThrough.has(post.body.id));
  // An enqueue for another session or another id answers nothing.
  r.s.event({ type: "session.inbox.enqueued", data: { sessionID: "ses_2", inboxID: post.body.id, item: { type: "user", delivery: "steer", payload: { text: "hi" } } } });
  r.s.event({ type: "session.inbox.enqueued", data: { sessionID: "ses_1", inboxID: "msg_other", item: { type: "user", delivery: "steer", payload: { text: "hi" } } } });
  let early: SessionSteerSignal | undefined;
  void p.then((v) => (early = v));
  await flush();
  check("an enqueue in another session or for another id answers nothing", early === undefined);
  r.s.event({ type: "session.inbox.enqueued", data: { sessionID: "ses_1", inboxID: post.body.id, item: { type: "user", delivery: "steer", payload: { text: "[cotal]\n\nhi" } } } });
  const got = await p;
  check("control: the enqueue naming that id in the owned session answers queued, changed by another hook", got.state === "queued" && got.changed === true && !handed(), got);
  check("after the first signal, the id stays passed through until the POST settles", r.passThrough.has(post.body.id));
}

{
  const r = rig();
  r.attach("ses_1");
  r.setReply(async (p) => ({ data: { id: p.body.id, sessionID: "ses_1", type: "user", delivery: "steer", payload: { text: "hi" } } }));
  const got = await send(r).p;
  check("the POST reply naming the id answers queued, unchanged", got.state === "queued" && got.changed === undefined, got);
  r.setReply(async () => ({ data: { id: "msg_000000000000older", sessionID: "ses_1", type: "user", delivery: "steer", payload: { text: "hi" } } }));
  const ctl = send(r);
  let answered = false;
  void ctl.p.then(() => (answered = true), () => (answered = true));
  await flush();
  check("control: a reply that names an older item answers nothing", !answered);
  ctl.ctrl.abort();
}

{
  const r = rig();
  r.attach("ses_1");
  r.setReply(async () => { throw new OpenCodeHttpError(409, "ConflictError", undefined, "Session is closed and read-only: ses_1"); });
  const closed = await send(r).p.then(() => undefined, (e: unknown) => e);
  check("a closed session is a SessionSteerRefused", closed instanceof SessionSteerRefused);
  r.setReply(async () => { throw new OpenCodeHttpError(500, "UnknownError", undefined, "boom"); });
  const other = await send(r).p.then(() => undefined, (e: unknown) => e);
  check("control: a 5xx is not a refusal", other instanceof Error && !(other instanceof SessionSteerRefused));
}

// ── a late 404: unknown, unless the enqueue already answered queued ──
{
  const r = rig();
  r.attach("ses_1");
  r.setReply(async () => { throw new OpenCodeHttpError(404, "SessionNotFoundError", undefined, "Session not found: ses_1"); });
  const late = await send(r).p.then(() => undefined, (e: unknown) => e);
  check("a 404 with no enqueue is an error the lane reads as unknown, not a SessionSteerRefused", late instanceof OpenCodeHttpError && !(late instanceof SessionSteerRefused));
  let fail!: (e: unknown) => void;
  r.setReply(() => new Promise((_, rej) => (fail = rej)));
  const ctl = send(r);
  await flush();
  const id = r.posts.at(-1)!.body.id;
  r.s.event({ type: "session.inbox.enqueued", data: { sessionID: "ses_1", inboxID: id, item: { type: "user", delivery: "steer", payload: { text: "hi" } } } });
  fail(new OpenCodeHttpError(404, "SessionNotFoundError", undefined, "Session not found: ses_1"));
  const kept = await ctl.p.then((v) => v, (e: unknown) => e);
  check("control: a 404 after a matching enqueue event keeps queued", (kept as SessionSteerSignal).state === "queued", kept);
}

// ── the sleep gate: refused before any POST while asleep; busy while a POST is in flight ──
{
  const r = rig();
  r.attach("ses_1");
  r.seat.asleep = "this agent is about to sleep";
  check("while quiesced the dispatcher names its refusal before dispatch", r.s.dispatcher.refuseNow?.() === "this agent is about to sleep" && r.posts.length === 0);
  r.seat.asleep = undefined;
  check("control: awake, it names none", r.s.dispatcher.refuseNow?.() === undefined);
  let answer!: (v: unknown) => void;
  r.setReply(() => new Promise((res) => (answer = res)));
  const ctl = send(r);
  await flush();
  check("the seat counts a native hook while the steer POST is in flight", r.seat.hooks === 1 && r.posts.length === 1, r.seat.hooks);
  answer({ data: { id: r.posts[0]!.body.id, sessionID: "ses_1", type: "user", delivery: "steer", payload: { text: "hi" } } });
  await ctl.p;
  await flush();
  check("control: once the POST settles the count is back to zero", r.seat.hooks === 0, r.seat.hooks);
  r.setReply(async () => { throw new OpenCodeHttpError(500, "UnknownError", undefined, "boom"); });
  await send(r).p.catch(() => undefined);
  await flush();
  check("a POST OpenCode answers with an HTTP error releases its count too", r.seat.hooks === 0, r.seat.hooks);
}

// ── only an HTTP answer releases the hold (S2) ──
{
  const r = rig();
  r.attach("ses_1");
  r.setReply(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }); });
  await send(r).p.catch(() => undefined);
  await flush();
  check("a socket closed after the body went, with no answer, keeps the hold until the idle report", r.seat.hooks === 1);
  r.seat.idle = true;
  const alive = setTimeout(() => {}, 3_000);
  await new Promise((res) => setTimeout(res, 2_100));
  clearTimeout(alive);
  await flush();
  check("control: the idle report then releases it", r.seat.hooks === 0);
  r.setReply(async () => { throw new OpenCodeHttpError(409, "ConflictError", undefined, "Prompt message ID conflicts"); });
  await send(r).p.catch(() => undefined);
  await flush();
  check("control: an HTTP 409 answer releases it at once", r.seat.hooks === 0);
}

// ── the prompt hook: a registered id passes before the sleep latch (S1) ──
{
  const ids = new Set(["msg_steer"]);
  check("a registered id passes through while the latch is up", promptHookPassThrough(ids, "msg_steer", true));
  const thrown = (() => { try { promptHookPassThrough(ids, "msg_other", true); return false; } catch { return true; } })();
  check("control: another message throws while the latch is up, so OpenCode stores nothing", thrown);
  check("control: awake, the registered id passes and another does not",
    promptHookPassThrough(ids, "msg_steer", false) && !promptHookPassThrough(ids, "msg_other", false));
}

// ── a deleted bound session switches the command off (E3) ──
{
  const r = rig();
  let watched = 0;
  r.s.dispatcher.watch?.(() => watched++);
  r.attach("ses_1");
  r.s.event({ type: "session.deleted", data: { sessionID: "ses_other" } });
  check("the deletion of another session changes nothing", r.s.dispatcher.unsupported() === undefined && watched === 1);
  r.s.event({ type: "session.deleted", data: { info: { id: "ses_1" } } });
  check("control: a shape OpenCode 2.x does not send changes nothing", r.s.dispatcher.unsupported() === undefined && watched === 1);
  r.s.event({ type: "session.deleted", data: { sessionID: "ses_1" } });
  check("the bound session's deletion, as data.sessionID, turns session-steer off and tells presence", r.s.dispatcher.unsupported()?.includes("deleted") === true && watched === 2);
}

// ── the POST outlives the lane's wait, and the seat stays busy until OpenCode answers (E2, R3) ──
{
  const r = rig();
  r.attach("ses_1");
  let answer!: (v: unknown) => void;
  r.setReply(() => new Promise((res) => (answer = res)));
  const ctl = send(r);
  await flush();
  const id = r.posts[0]!.body.id;
  ctl.ctrl.abort();
  await flush();
  check("the lane's timeout detaches the waiter, and the count and the pass-through stay held", r.seat.hooks === 1 && r.passThrough.has(id) && r.s.inFlight() === 1);
  answer({ data: { id, sessionID: "ses_1", type: "user", delivery: "steer", payload: { text: "hi" } } });
  await flush();
  check("control: OpenCode's answer releases the count and the pass-through", r.seat.hooks === 0 && !r.passThrough.has(id) && r.s.inFlight() === 0);
}
{
  const r = rig();
  r.attach("ses_1");
  let answer!: (v: unknown) => void;
  r.setReply(() => new Promise((res) => (answer = res)));
  const ctl = send(r);
  await flush();
  const id = r.posts[0]!.body.id;
  r.s.event({ type: "session.inbox.enqueued", data: { sessionID: "ses_1", inboxID: id, item: { type: "user", delivery: "steer", payload: { text: "hi" } } } });
  const got = await ctl.p;
  check("an enqueue before the reply answers queued and leaves the count held", got.state === "queued" && r.seat.hooks === 1);
  let settled: boolean | undefined;
  void r.s.settled(5_000).then((v) => (settled = v));
  await flush();
  check("settled waits while a POST is in flight", settled === undefined);
  answer({ data: { id } });
  await flush();
  check("control: settled resolves true once OpenCode answers", settled === true && r.seat.hooks === 0);
}
{
  const r = rig();
  r.attach("ses_1");
  r.setReply(async () => { const e = new Error("The operation was aborted due to timeout"); e.name = "TimeoutError"; throw e; });
  const lost = await send(r).p.catch((e: unknown) => e);
  await flush();
  check("a POST whose own time limit passed is unknown, and the count stays held", lost instanceof Error && !(lost instanceof SessionSteerRefused) && r.seat.hooks === 1);
  const id = r.posts.at(-1)!.body.id;
  check("after the POST timed out, Cotal's prompt hook still passes that id through", promptHookPassThrough(r.passThrough, id, false));
  r.seat.idle = true;
  await new Promise((res) => setTimeout(res, 2_100));
  await flush();
  check("control: OpenCode's idle report releases the count, and the id is no longer passed through",
    r.seat.hooks === 0 && r.seat.idleAsks >= 1 && !promptHookPassThrough(r.passThrough, id, false));
}
{
  const r = rig();
  r.attach("ses_1");
  r.setReply(() => new Promise(() => {}));
  send(r);
  await flush();
  // `settled` unrefs its timer, so a referenced one keeps this process alive across the await (S4).
  const alive = setTimeout(() => {}, 1_000);
  const gaveUp = await r.s.settled(50);
  clearTimeout(alive);
  check("settled with a POST that never answers gives up at its bound", gaveUp === false && r.seat.hooks === 1);
}

// ── quiesce refuses at once while a POST is in flight, and raises no latch (S1) ──
{
  const r = rig();
  r.attach("ses_1");
  let answer!: (v: unknown) => void;
  r.setReply(() => new Promise((res) => (answer = res)));
  send(r);
  await flush();
  const id = r.posts.at(-1)!.body.id;
  const agent = { quiesced: false, queuedCommands: 0, prompts: { waiting: 0 }, quiesceTurnRefusalReason: () => undefined, quiesce() { this.quiesced = true; } };
  const quiescing = { value: false };
  let latched = false;
  const seatState = {
    sessionId: () => "ses_1", nativeHook: () => false, confirmIdle: async () => true, background: async () => "none" as const,
    quiescing: { get value() { return quiescing.value; }, set value(v: boolean) { if (v) latched = true; quiescing.value = v; } },
    inFlight: () => reasonWhenInFlight(agent as never, { turnOrBatch: false, submitting: false, bootPending: false, sessionSteer: r.s.inFlight() > 0 }),
  };
  const refused = await quiesceSeat(agent as never, () => false, seatState, undefined);
  check("quiesce with a steer in flight refuses at once, names it, and raises no latch",
    !refused.ok && "reason" in refused && refused.reason.includes("session steer") && !latched && !agent.quiesced, refused);
  check("the registered id's prompt hook passes while that quiesce is refused", promptHookPassThrough(r.passThrough, id, quiescing.value));
  answer({ data: {} });
  await flush();
  const slept = await quiesceSeat(agent as never, () => false, seatState, undefined);
  check("control: with nothing in flight, quiesce goes on and the seat sleeps", slept.ok && agent.quiesced, slept);
}

// ── a stop waits at most 1 s for a POST (Q3) ──
{
  check("a stop waits at most 1 s", SESSION_STEER_STOP_MS === 1_000);
  const r = rig();
  r.attach("ses_1");
  r.setReply(() => new Promise(() => {}));
  send(r);
  await flush();
  const alive = setTimeout(() => {}, 3_000);
  const began = performance.now();
  const stopped = await r.s.settled(SESSION_STEER_STOP_MS);
  clearTimeout(alive);
  const took = performance.now() - began;
  check("a stop with a POST that never answers goes on to its teardown within 1.5 s", stopped === false && took < 1_500, took);
}

// ── writing a steer shows the seat working (S3) ──
{
  const published: string[] = [];
  let inFlight = 0;
  const gate = new IdleGate(() => inFlight, async () => { published.push("idle!"); }, async (st) => { published.push(st); });
  inFlight = 1;
  gate.acquired(undefined);
  await flush();
  check("an idle seat that writes a steer publishes working", JSON.stringify(published) === '["working"]', published);
  // OpenCode answers 409 and no turn starts: the last release shows idle again (Q4).
  inFlight = 0;
  gate.settled(undefined);
  await flush();
  check("an idle seat's steer answered 409, with no turn, publishes working, then idle", JSON.stringify(published) === '["working","idle"]', published);
}
{
  const published: string[] = [];
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, async () => { published.push("idle!"); }, async (st) => { published.push(st); });
  gate.acquired(undefined);
  inFlight = 0;
  gate.settled("running");
  await flush();
  check("control: a steer whose turn starts publishes no idle when it settles", JSON.stringify(published) === '["working"]', published);
  await gate.turnEnded();
  check("control: that turn's end publishes idle as a turn end", JSON.stringify(published) === '["working","idle!"]', published);
}

// ── a steer changes presence only on an idle seat, and always puts it back (T1) ──
{
  // A send while a turn runs, a prompt open, leaves `waiting` in place.
  const published: string[] = ["waiting"];
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, async () => { published.push("idle!"); }, async (st) => { published.push(st); });
  gate.acquired("running");
  await flush();
  check("a send while a prompt is open leaves waiting in place", JSON.stringify(published) === '["waiting"]', published);
  // The prompt's reply publishes working as now (the event loop's own path); the turn's end, after
  // the steer settled, publishes idle.
  published.push("working");
  inFlight = 0;
  gate.settled("running");
  await gate.turnEnded();
  check("control: the prompt's reply publishes working, and the turn end idle, as now", JSON.stringify(published) === '["waiting","working","idle!"]', published);
}
{
  // A transport failure on an idle seat, then a positive idle probe, publishes idle: the real
  // dispatcher wired to the gate as plugin2 wires it.
  const published: string[] = [];
  let gate!: IdleGate;
  const passThrough = new Set<string>();
  let idle = false;
  const s2 = opencodeSessionSteer({
    api: (async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }); }) as unknown as OpenCodeApi,
    version: "opencode v2.6.5", session: () => "ses_1", passThrough, asleep: () => undefined,
    hook: () => { gate.acquired(undefined); let held = true; return () => { if (held) { held = false; queueMicrotask(() => gate.settled(undefined)); } }; },
    idle: async () => idle,
  });
  gate = new IdleGate(() => s2.inFlight(), async () => { published.push("idle!"); }, async (st) => { published.push(st); });
  await s2.dispatcher.send({ id: "abcdefghijklmnopqrstuvwxyz", text: "hi" }, () => {}, new AbortController().signal).catch(() => undefined);
  await flush();
  check("a transport failure on an idle seat publishes working and holds", JSON.stringify(published) === '["working"]' && s2.inFlight() === 1, published);
  idle = true;
  const alive = setTimeout(() => {}, 3_000);
  await new Promise((res) => setTimeout(res, 2_100));
  clearTimeout(alive);
  await flush();
  check("then a positive idle probe releases it and publishes idle", JSON.stringify(published) === '["working","idle"]' && s2.inFlight() === 0, published);
}

// ── a received status is an answer, and a deleted session ends its holds (T2) ──
{
  const r = rig();
  r.attach("ses_1");
  r.setReply(async () => { throw new OpenCodeBodyError(200, "OpenCode HTTP 200 for /api/session/ses_1/prompt: the body could not be read: terminated"); });
  const ctl = send(r);
  await flush();
  const id = r.posts.at(-1)!.body.id;
  check("a 200 whose body is cut short releases the hold at once, and the send still waits", r.seat.hooks === 0 && r.s.inFlight() === 0);
  r.s.event({ type: "session.inbox.enqueued", data: { sessionID: "ses_1", inboxID: id, item: { type: "user", delivery: "steer", payload: { text: "hi" } } } });
  const got = await ctl.p;
  check("a later matching admission event still acknowledges it as queued", got.state === "queued", got);
}
{
  const r = rig();
  r.attach("ses_1");
  r.setReply(async () => { throw Object.assign(new TypeError("fetch failed"), { cause: { code: "UND_ERR_SOCKET" } }); });
  await send(r).p.catch(() => undefined);
  await flush();
  const id = r.posts.at(-1)!.body.id;
  check("control: a transport failure with no deletion holds", r.seat.hooks === 1 && r.passThrough.has(id));
  r.s.event({ type: "session.deleted", data: { sessionID: "ses_1" } });
  const asks = r.seat.idleAsks;
  const alive = setTimeout(() => {}, 3_000);
  await new Promise((res) => setTimeout(res, 2_300));
  clearTimeout(alive);
  check("the session's deletion releases the hold, the pass-through id and the probe", r.seat.hooks === 0 && !r.passThrough.has(id) && r.s.inFlight() === 0 && r.seat.idleAsks === asks, { hooks: r.seat.hooks, asks: r.seat.idleAsks });
}

// ── no idle publish while a POST is in flight (E2) ──
{
  let inFlight = 1;
  const published: string[] = [];
  const gate = new IdleGate(() => inFlight, async () => { published.push("idle!"); }, async () => {});
  await gate.turnEnded();
  check("a turn that ends while a session-steer POST is in flight publishes no idle", published.length === 0);
  inFlight = 0;
  gate.settled(undefined);
  check("the held idle goes out when the POST settles and no turn runs", published.length === 1);
  inFlight = 1;
  await gate.turnEnded();
  inFlight = 0;
  gate.settled("running");
  check("a POST that settled into a running turn publishes no idle", published.length === 1);
  await gate.turnEnded();
  check("control: a turn that ends with nothing in flight publishes idle at once", published.length === 2);
}

// ── a steer's indicator never ends a workflow turn (U1), through the shipped presence code ──
{
  const yielded: string[] = [];
  const turns = new Map([["goal-1", { goalId: "goal-1", surfaced: true }]]);
  let status: string | undefined = "idle";
  const presence = new AgentPresence({
    _status: () => status as never, set_status: (v) => { status = v as string; }, _stopping: () => false, quiesced: () => false,
    activeTurns: () => turns as never, config: () => ({}) as never,
    presence: () => ({ setStatus: async () => {}, setCondition: async () => {} }) as never,
    requireConnected: async () => {},
    keepTurn: () => false,
    endTurn: (goalId, { status: st }) => { yielded.push(`${goalId}:${st}`); },
  });
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, () => presence.setStatus("idle"), (st) => presence.resetStatus(st));
  gate.acquired(undefined);
  await flush();
  inFlight = 0;
  gate.settled(undefined);
  for (let i = 0; i < 5; i++) await flush();
  check("a steer that settles with no turn while a workflow task is surfaced yields nothing", yielded.length === 0 && status === "idle", yielded);
  // Control: a real turn end deferred during a hold yields done when it is published.
  await presence.setStatus("working");
  inFlight = 1;
  await gate.turnEnded();
  check("control: a deferred turn end yields nothing while the steer is in flight", yielded.length === 0);
  inFlight = 0;
  gate.settled(undefined);
  for (let i = 0; i < 5; i++) await flush();
  check("control: that turn end yields done when it is published", JSON.stringify(yielded) === '["goal-1:done"]', yielded);
}

// ── a deleted session: the steer's indicator goes, a deferred turn end stays, offline is last (U2, U5, U7) ──
/** A seat over the shipped presence code and the shipped event dispatch: the steer's handler runs
 *  first, then `dispatchOpencode2Event`, as the plugin's event loop runs them. */
function deletionSeat() {
  const published: string[] = [];
  const yielded: string[] = [];
  const turns = new Map([["goal-1", { goalId: "goal-1", surfaced: true }]]);
  let status: string | undefined = "idle";
  const presence = new AgentPresence({
    _status: () => status as never, set_status: (v) => { status = v as string; }, _stopping: () => false, quiesced: () => false,
    activeTurns: () => turns as never, config: () => ({}) as never,
    presence: () => ({ setStatus: async (st: string) => { published.push(st); }, setCondition: async () => {} }) as never,
    requireConnected: async () => {},
    keepTurn: () => false,
    endTurn: (goalId, { status: st }) => { yielded.push(`${goalId}:${st}`); },
  });
  let inFlight = 0;
  const gate = new IdleGate(() => inFlight, () => presence.setStatus("idle"), (st) => presence.resetStatus(st));
  const steer = opencodeSessionSteer({
    api: (async () => new Promise(() => {})) as unknown as OpenCodeApi, version: "opencode v2.6.5", session: () => "ses_1",
    passThrough: new Set(), asleep: () => undefined, hook: () => () => {}, idle: async () => false, deleted: () => gate.sessionGone(),
  });
  const seat = { agent: {} as never, safeStatus: (st: string) => presence.setStatus(st as never), completeTurn: async () => {}, ack: () => {}, abandon: () => {} };
  const event = async (ev: OpenCode2Event, state: { sessionID?: string }) => {
    steer.event(ev);
    await dispatchOpencode2Event(ev, ev.data as Record<string, unknown>, seat as never, state as never);
    for (let i = 0; i < 5; i++) await flush();
  };
  return { published, yielded, presence, gate, event, setInFlight: (n: number) => { inFlight = n; } };
}
{
  // U5: a real turn ends during a steer POST, then the session is deleted.
  const d = deletionSeat();
  await d.presence.setStatus("working");
  d.setInFlight(1);
  d.gate.acquired("running");
  await d.gate.turnEnded();
  await d.event({ type: "session.deleted", data: { sessionID: "ses_1" } }, { sessionID: "ses_1" });
  check("a turn end deferred during a steer POST yields done once when the session is deleted", JSON.stringify(d.yielded) === '["goal-1:done"]', d.yielded);
  check("and presence ends offline, after that turn end's idle", JSON.stringify(d.published) === '["working","idle","offline"]', d.published);
}
{
  // Control: a deletion with only the steer's indicator leaves offline last and yields nothing.
  const d = deletionSeat();
  d.setInFlight(1);
  d.gate.acquired(undefined);
  for (let i = 0; i < 5; i++) await flush();
  await d.event({ type: "session.deleted", data: { sessionID: "ses_1" } }, { sessionID: "ses_1" });
  d.setInFlight(0);
  d.gate.settled(undefined);
  for (let i = 0; i < 5; i++) await flush();
  check("control: a deletion with only the steer's indicator leaves offline last and yields nothing",
    JSON.stringify(d.published) === '["working","offline"]' && d.yielded.length === 0, { published: d.published, yielded: d.yielded });
}
{
  // U7: a deletion with no session bound is another session's.
  const d = deletionSeat();
  await d.event({ type: "session.deleted", data: { sessionID: "ses_other" } }, {});
  check("a foreign deletion before root adoption publishes nothing", d.published.length === 0, d.published);
  await d.event({ type: "session.deleted", data: { sessionID: "ses_1" } }, { sessionID: "ses_1" });
  check("control: the bound session's deletion publishes offline", JSON.stringify(d.published) === '["offline"]', d.published);
}
{
  // Through the real dispatcher: another session's deletion changes nothing; the bound one tells the gate.
  let gone = 0;
  const s2 = opencodeSessionSteer({
    api: (async () => new Promise(() => {})) as unknown as OpenCodeApi, version: "opencode v2.6.5", session: () => "ses_1",
    passThrough: new Set(), asleep: () => undefined, hook: () => () => {}, idle: async () => false, deleted: async () => { gone++; },
  });
  s2.event({ type: "session.deleted", data: { sessionID: "ses_other" } });
  check("control: another session's deletion changes nothing", gone === 0 && s2.dispatcher.unsupported() === undefined);
  s2.event({ type: "session.deleted", data: { sessionID: "ses_1" } });
  check("the bound session's deletion tells the gate it is gone", gone === 1);
}

// ── one owner rule at acquire and release (U6, U10) ──
check("only a running execution owns presence", ownsPresence("running") && !ownsPresence("submitted") && !ownsPresence(undefined));
{
  // U6: a steer acquired while a prompt is submitted is answered; the submission then fails before it starts.
  const published: string[] = [];
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, async () => { published.push("idle!"); }, async (st) => { published.push(st); });
  gate.acquired("submitted");
  inFlight = 0;
  gate.settled("submitted");
  gate.submissionAbandoned();
  await flush();
  check("control (U6): no deferred end, the submission fails: presence returns to idle", JSON.stringify(published) === '["working","idle"]', published);
  const shown: string[] = [];
  let busy = 1;
  const g2 = new IdleGate(() => busy, async () => { shown.push("idle!"); }, async (st) => { shown.push(st); });
  g2.acquired("submitted");
  busy = 0;
  g2.settled("running");
  await flush();
  check("control: a submission that starts running before the steer settles gets no idle from the gate", JSON.stringify(shown) === '["working"]', shown);
}

// ── an earlier turn's end never closes a newly submitted prompt's goals (U8), through the shipped presence code ──
function boundarySeat() {
  const yielded: string[] = [];
  const turns = new Map<string, { goalId: string; surfaced: boolean }>([["goal-A", { goalId: "goal-A", surfaced: true }]]);
  let status: string | undefined = "working";
  const presence = new AgentPresence({
    _status: () => status as never, set_status: (v) => { status = v as string; }, _stopping: () => false, quiesced: () => false,
    activeTurns: () => turns as never, config: () => ({}) as never,
    presence: () => ({ setStatus: async () => {}, setCondition: async () => {} }) as never,
    requireConnected: async () => {},
    keepTurn: () => false,
    endTurn: (goalId, { status: st, note }) => { yielded.push([goalId, st, note].filter(Boolean).join(":")); turns.delete(goalId); },
  });
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, (failure) => presence.setStatus("idle", undefined, failure), (st) => presence.resetStatus(st));
  return { yielded, turns, presence, gate, hold: () => { inFlight = 1; }, settle: () => { inFlight = 0; } };
}
const settleAll = async () => { for (let i = 0; i < 8; i++) await flush(); };
{
  const b = boundarySeat();
  await b.presence.setStatus("working");
  // Execution A ends during the steer, so its end is deferred.
  await b.gate.turnEnded();
  // B is submitted, and its goals are surfaced by its reply.
  b.turns.set("goal-B", { goalId: "goal-B", surfaced: true });
  b.settle();
  b.gate.settled("submitted");
  await settleAll();
  check("A ends during a steer, B is submitted: the steer answering yields no done yet", b.yielded.length === 0, b.yielded);
  // B starts, which drops A's deferred end, then B ends.
  b.gate.executionStarted();
  await b.presence.setStatus("working");
  await b.gate.turnEnded();
  await settleAll();
  check("B's start then end yields done once for each surfaced goal, at B's end", JSON.stringify(b.yielded.sort()) === '["goal-A:done","goal-B:done"]', b.yielded);
  // C fails during a steer, so its end waits with the reason. D's end has none.
  b.turns.set("goal-C", { goalId: "goal-C", surfaced: true });
  await b.presence.setStatus("working");
  b.hold();
  await b.gate.turnEnded("The turn failed.");
  b.settle();
  b.gate.settled(undefined);
  await settleAll();
  b.turns.set("goal-D", { goalId: "goal-D", surfaced: true });
  await b.presence.setStatus("working");
  await b.gate.turnEnded();
  await settleAll();
  check("a failed end that waited for a steer yields blocked with its reason, and the next end yields done",
    b.yielded.slice(2).join() === "goal-C:blocked:The turn failed.,goal-D:done", b.yielded);
}
{
  const b = boundarySeat();
  await b.presence.setStatus("working");
  await b.gate.turnEnded();
  b.settle();
  b.gate.settled("submitted");
  await settleAll();
  // B's submission fails before it starts: its turns are released, then the deferred end goes out.
  b.gate.submissionAbandoned();
  await settleAll();
  check("the same with B's submission failing before start: A's goal yields done once, B's none", JSON.stringify(b.yielded) === '["goal-A:done"]', b.yielded);
}

// ── a prompt only submitted is abandoned, never yielded done, at deletion or cancellation (U12, U13) ──
/** The deferred-end seat above, with B submitted through the shipped `SubmittedPrompt`, and its
 *  abandonment wired as plugin2 wires it: the turns released and unsurfaced, the execution cleared,
 *  the gate told. Execution A has ended during a steer, and B's POST was answered. */
async function submittedSeat() {
  const b = boundarySeat();
  await b.presence.setStatus("working");
  await b.gate.turnEnded();
  let execution: "submitted" | "running" | undefined = "submitted";
  const released: string[] = [];
  const submitted = new SubmittedPrompt();
  submitted.posted("ses_R", "msg_B", ["goal-B"], () => {}, () => {});
  b.turns.set("goal-B", { goalId: "goal-B", surfaced: true });
  b.settle();
  b.gate.settled("submitted");
  await settleAll();
  const agent = {
    releaseTurns: (ids: readonly string[]) => { released.push(...ids); },
    unsurfaceTurns: (ids: readonly string[]) => { for (const id of ids) { const t = b.turns.get(id); if (t) t.surfaced = false; } },
  };
  let drives = 0;
  const abandon = (match?: { session: unknown; inboxId: unknown }) => execution !== "submitted" ? undefined :
    submitted.abandon(agent, () => { execution = undefined; return b.gate.submissionAbandoned(); }, match);
  const seat = {
    agent: {} as never, safeStatus: async () => {}, completeTurn: async () => {}, ack: () => {}, abandon: () => {},
    inboxCancelled: (session: unknown, inboxId: unknown) => { void abandon({ session, inboxId })?.then(() => { drives++; }); },
  };
  const cancel = (sessionID: string, inboxID: string) =>
    dispatchOpencode2Event({ type: "session.inbox.cancelled", data: { sessionID, inboxID } } as OpenCode2Event, { sessionID, inboxID }, seat as never, { sessionID: "ses_R" } as never);
  return { ...b, released, abandon, cancel, execution: () => execution, drives: () => drives };
}
{
  // U12: the root is deleted while B is only submitted. plugin2's `deleted` abandons B, then the gate's sessionGone.
  const b = await submittedSeat();
  b.abandon();
  await b.gate.sessionGone();
  await settleAll();
  check("A ends during a steer, B is submitted and answered, the root is deleted: A yields done once, B nothing",
    JSON.stringify(b.yielded) === '["goal-A:done"]' && b.released.includes("goal-B") && b.execution() === undefined, { yielded: b.yielded, released: b.released });
}
{
  // U13: OpenCode cancels B's inbox item before any start.
  const b = await submittedSeat();
  await b.cancel("ses_R", "msg_B");
  await settleAll();
  check("session.inbox.cancelled for B's id before any start: A yields done once, B nothing, execution cleared, the seat drives again",
    JSON.stringify(b.yielded) === '["goal-A:done"]' && b.released.includes("goal-B") && b.execution() === undefined && b.drives() === 1, { yielded: b.yielded, drives: b.drives() });
}
{
  const b = await submittedSeat();
  await b.cancel("ses_R", "msg_other");
  await b.cancel("ses_other", "msg_B");
  await settleAll();
  check("control: a cancellation for another inbox id or another session changes nothing",
    b.yielded.length === 0 && b.released.length === 0 && b.execution() === "submitted" && b.drives() === 0, { yielded: b.yielded, drives: b.drives() });
}
{
  // U17: the deletion through the shipped path: the steer's handler, whose `deleted` abandons B and
  // then runs the gate's sessionGone as plugin2's does, then the event dispatch, which publishes
  // offline. `yielded` is read at the moment the presence mock publishes offline.
  const yielded: string[] = [];
  const published: string[] = [];
  let atOffline: string[] | undefined;
  const turns = new Map<string, { goalId: string; surfaced: boolean }>([["goal-A", { goalId: "goal-A", surfaced: true }]]);
  let status: string | undefined = "working";
  const presence = new AgentPresence({
    _status: () => status as never, set_status: (v) => { status = v as string; }, _stopping: () => false, quiesced: () => false,
    activeTurns: () => turns as never, config: () => ({}) as never,
    presence: () => ({ setStatus: async (st: string) => { if (st === "offline") atOffline = [...yielded]; published.push(st); }, setCondition: async () => {} }) as never,
    requireConnected: async () => {},
    keepTurn: () => false,
    endTurn: (goalId, { status: st }) => { yielded.push(`${goalId}:${st}`); turns.delete(goalId); },
  });
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, () => presence.setStatus("idle"), (st) => presence.resetStatus(st));
  await presence.setStatus("working");
  await gate.turnEnded();
  let execution: "submitted" | "running" | undefined = "submitted";
  const submitted = new SubmittedPrompt();
  submitted.posted("ses_R", "msg_B", ["goal-B"], () => {}, () => {});
  turns.set("goal-B", { goalId: "goal-B", surfaced: true });
  inFlight = 0;
  gate.settled("submitted");
  await settleAll();
  const agent = { releaseTurns: () => {}, unsurfaceTurns: (ids: readonly string[]) => { for (const id of ids) { const t = turns.get(id); if (t) t.surfaced = false; } } };
  const steer = opencodeSessionSteer({
    api: (async () => new Promise(() => {})) as unknown as OpenCodeApi, version: "opencode v2.6.5", session: () => "ses_R",
    passThrough: new Set(), asleep: () => undefined, hook: () => () => {}, idle: async () => false,
    deleted: () => {
      if (execution === "submitted") submitted.abandon(agent, () => { execution = undefined; return gate.submissionAbandoned(); });
      return gate.sessionGone();
    },
  });
  const seat = { agent: {} as never, safeStatus: (st: string) => presence.setStatus(st as never), completeTurn: async () => {}, ack: () => {}, abandon: () => {} };
  const ev = { type: "session.deleted", data: { sessionID: "ses_R" } } as OpenCode2Event;
  steer.event(ev);
  await dispatchOpencode2Event(ev, ev.data as Record<string, unknown>, seat as never, { sessionID: "ses_R" } as never);
  await settleAll();
  check("A's done yield is started before offline is published", JSON.stringify(atOffline) === '["goal-A:done"]', atOffline);
  check("and the published sequence ends idle, offline", JSON.stringify(published.slice(-2)) === '["idle","offline"]', published);
}

// ── a prompt is committed when OpenCode delivers it, and a session-wide start does not make it running (U15) ──
/** A posted prompt B carrying a once task, through the shipped `SubmittedPrompt` and event dispatch,
 *  with its abandonment and delivery wired as plugin2 wires them. Its POST has been answered. */
function deliverySeat() {
  const log: string[] = [];
  const state: { sessionID: string; execution?: "submitted" | "running" } = { sessionID: "ses_R", execution: "submitted" };
  const submitted = new SubmittedPrompt();
  let commits = 0;
  submitted.posted("ses_R", "msg_B", ["once-B"], () => {}, () => { commits++; log.push("commit once-B"); });
  const agent = { releaseTurns: (ids: readonly string[]) => log.push(`release ${ids.join(",")}`), unsurfaceTurns: () => {}, noteActivity: () => {} };
  const abandon = (match?: { session: unknown; inboxId: unknown }) => state.execution !== "submitted" ? undefined :
    submitted.abandon(agent, () => { state.execution = undefined; return Promise.resolve(); }, match);
  const statuses: string[] = [];
  const seat = {
    agent, safeStatus: async (st: string) => { statuses.push(st); }, completeTurn: async () => {}, ack: () => {}, abandon: () => {},
    submitted, inboxCancelled: (session: unknown, inboxId: unknown) => { void abandon({ session, inboxId }); },
  };
  let seq = 0;
  const ev = (type: string, data: Record<string, unknown> = {}) =>
    dispatchOpencode2Event({ type, data: { sessionID: "ses_R", ...data }, durable: { aggregateID: "ses_R", seq: ++seq } } as OpenCode2Event, { sessionID: "ses_R", ...data }, seat as never, state as never);
  return { log, state, statuses, abandon, ev, commits: () => commits };
}
{
  const d = deliverySeat();
  await d.ev("session.inbox.cancelled", { inboxID: "msg_B" });
  check("a cancellation after the POST answer but before delivery releases the once task, so it is sealed and reported, and commits nothing",
    JSON.stringify(d.log) === '["release once-B"]' && d.state.execution === undefined, d.log);
}
{
  const d = deliverySeat();
  d.abandon();
  check("the same for a deletion before delivery", JSON.stringify(d.log) === '["release once-B"]' && d.state.execution === undefined, d.log);
}
{
  const d = deliverySeat();
  await d.ev("session.execution.started");
  check("a session-wide start while the prompt waits for delivery does not make it running", d.state.execution === "submitted" && d.statuses.length === 0, d.state);
  await d.ev("session.inbox.cancelled", { inboxID: "msg_B" });
  check("a matching cancellation after that start abandons it, with no commit", JSON.stringify(d.log) === '["release once-B"]' && d.state.execution === undefined, d.log);
}
{
  const d = deliverySeat();
  await d.ev("session.inbox.delivered", { inboxID: "msg_B" });
  await d.ev("session.inbox.delivered", { inboxID: "msg_B" });
  check("a delivery, even before the POST answer, commits the prompt once and makes it running",
    d.commits() === 1 && d.state.execution === "running" && JSON.stringify(d.statuses) === '["working"]', { commits: d.commits(), state: d.state });
  await d.ev("session.inbox.cancelled", { inboxID: "msg_B" });
  check("a cancellation after delivery changes nothing", d.state.execution === "running" && !d.log.some((l) => l.startsWith("release")), d.log);
}
{
  const d = deliverySeat();
  await d.ev("session.inbox.delivered", { inboxID: "msg_other" });
  await d.ev("session.inbox.delivered", { inboxID: "msg_B", sessionID: "ses_other" });
  check("control: another item's or another session's delivery commits nothing", d.commits() === 0 && d.state.execution === "submitted", d.state);
}
{
  // Control: delivery, then the execution's end: the goals yield done once.
  const b = boundarySeat();
  b.settle();
  await b.presence.setStatus("working");
  b.turns.delete("goal-A");
  const submitted = new SubmittedPrompt();
  submitted.posted("ses_R", "msg_B", ["goal-B"], () => {}, () => { b.turns.set("goal-B", { goalId: "goal-B", surfaced: true }); });
  check("control: before delivery the goal is not surfaced", !b.turns.has("goal-B"));
  submitted.delivered("ses_R", "msg_B");
  await b.gate.turnEnded();
  await settleAll();
  check("control: delivery, then the execution's end, yields the goal done once", JSON.stringify(b.yielded) === '["goal-B:done"]', b.yielded);
}

// ── no prompt is posted while a deferred turn end is unwritten (Z1) ──
{
  // A ends while a steer send holds its boundary; B is submitted and abandoned before the steer
  // settles; C's drive starts, and the steer settles during C's take.
  const yielded: string[] = [];
  const turns = new Map<string, { goalId: string; surfaced: boolean }>([["goal-A", { goalId: "goal-A", surfaced: true }]]);
  let status: string | undefined = "working";
  const presence = new AgentPresence({
    _status: () => status as never, set_status: (v) => { status = v as string; }, _stopping: () => false, quiesced: () => false,
    activeTurns: () => turns as never, config: () => ({}) as never,
    presence: () => ({ setStatus: async () => {}, setCondition: async () => {} }) as never,
    requireConnected: async () => {},
    keepTurn: () => false,
    endTurn: (goalId, { status: st }) => { yielded.push(`${goalId}:${st}`); turns.delete(goalId); },
  });
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, () => presence.setStatus("idle"), (st) => presence.resetStatus(st));
  await presence.setStatus("working");
  await gate.turnEnded();
  // B abandoned with the steer still in flight: A's end stays deferred.
  await gate.submissionAbandoned();
  // C's drive, as plugin2's: the gate is asked at the last step before the post.
  const posted: string[] = [];
  let redrives = 0;
  const driveC = () => {
    if (gate.holdsEnd(() => { redrives++; driveC(); })) return;
    posted.push("C");
    turns.set("goal-C", { goalId: "goal-C", surfaced: true });
  };
  driveC();
  check("C's drive meets A's deferred end and posts nothing", posted.length === 0);
  // The steer settles during C's take: A's end is written now.
  inFlight = 0;
  gate.settled(undefined);
  await settleAll();
  check("once A's end is written, C is posted, driven by that write", JSON.stringify(posted) === '["C"]' && redrives === 1, { posted, redrives });
  check("A's boundary yields A's turns only", JSON.stringify(yielded) === '["goal-A:done"]', yielded);
  await presence.setStatus("working");
  await gate.turnEnded();
  await settleAll();
  check("C's turns yield once, at C's own end", JSON.stringify(yielded) === '["goal-A:done","goal-C:done"]', yielded);
}
{
  // Control: with nothing deferred, the gate holds nothing.
  const gate = new IdleGate(() => 0, async () => {}, async () => {});
  check("control: no deferred end, no write: the gate holds no prompt", !gate.holdsEnd(() => {}));
}

// ── a prompt waiting for a deferred end is dropped when that end is not one to post after ──
{
  // A once task waits for A's deferred end, then the session is deleted: A's end is written before
  // offline, and the waiting drive never runs, so nothing is claimed or posted into the deleted session.
  const d = deletionSeat();
  await d.presence.setStatus("working");
  d.setInFlight(1);
  d.gate.acquired("running");
  await d.gate.turnEnded();
  const posted: string[] = [];
  check("the once task's drive meets the deferred end and waits", d.gate.holdsEnd(() => { posted.push("once-B"); }));
  await d.event({ type: "session.deleted", data: { sessionID: "ses_1" } }, { sessionID: "ses_1" });
  check("the session's deletion writes A's end before offline and runs no waiting drive",
    JSON.stringify(d.published) === '["working","idle","offline"]' && JSON.stringify(d.yielded) === '["goal-1:done"]' && posted.length === 0,
    { published: d.published, yielded: d.yielded, posted });
}
{
  // A deferred end dropped by a start: its waiter is dropped too, and a later end does not run it.
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, async () => {}, async () => {});
  await gate.turnEnded();
  let ran = 0;
  gate.holdsEnd(() => { ran++; });
  gate.executionStarted();
  check("a start drops the deferred end, and the gate holds nothing after it", !gate.holdsEnd(() => {}));
  await gate.turnEnded();
  inFlight = 0;
  gate.settled(undefined);
  await settleAll();
  check("the waiter of the dropped end does not run at a later end's write", ran === 0, ran);
}
{
  // Control: an end written normally runs its waiters once.
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, async () => {}, async () => {});
  await gate.turnEnded();
  let ran = 0;
  gate.holdsEnd(() => { ran++; });
  inFlight = 0;
  gate.settled(undefined);
  await settleAll();
  gate.settled(undefined);
  await settleAll();
  check("control: an end written normally runs its waiter once", ran === 1, ran);
}
{
  // An ordinary turn end, with no send in flight, is held while its `idle` write is pending, as a
  // deferred one is: a native prompt or a drive asking meanwhile waits for the write.
  let write!: () => void;
  let writes = 0;
  // The first `idle` write is held until the cell resolves it; later ones resolve at once.
  const gate = new IdleGate(() => 0, () => (writes++ === 0 ? new Promise<void>((resolve) => { write = resolve; }) : Promise.resolve()), async () => {});
  let ended = false;
  void gate.turnEnded().then(() => { ended = true; });
  let releasedNow = false;
  void gate.released().then(() => { releasedNow = true; });
  let ran = 0;
  const held = gate.holdsEnd(() => { ran++; });
  await settleAll();
  check("an ordinary end's pending write holds the gate, and released() waits for it", held && !ended && !releasedNow && ran === 0, { held, ended, releasedNow, ran });
  write();
  await settleAll();
  check("once the write resolves, the waiter runs once, released() resolves, and the gate holds nothing",
    ended && releasedNow && ran === 1 && !gate.holdsEnd(() => {}), { ended, releasedNow, ran });
  await gate.turnEnded();
  await settleAll();
  check("control: a later end's write does not run that waiter again", ran === 1, ran);
}

// ── an end whose meaning is still being asked ──
{
  const written: string[] = [];
  let inFlight = 0, answer!: (turns: "kept" | undefined) => void, asked = 0;
  const gate = new IdleGate(() => inFlight, async (failure, turns) => { written.push(failure ?? turns ?? "ended"); }, async (st) => { written.push(st); },
    () => { asked++; return new Promise((resolve) => { answer = resolve; }); });
  void gate.turnEnded();
  let ran = 0;
  const held = gate.holdsEnd(() => { ran++; });
  await settleAll();
  check("an end whose meaning is asked is held and not written", held && asked === 1 && written.length === 0, { held, asked, written });
  answer("kept");
  await settleAll();
  check("...the answer writes it with what it means, and its waiter runs once", written.join() === "kept" && ran === 1 && !gate.holdsEnd(() => {}), { written, ran });

  void gate.turnEnded();
  inFlight = 1;
  gate.acquired(undefined);
  answer(undefined);
  await settleAll();
  check("an answer that comes while a send is in flight writes nothing yet", written.join() === "kept,working", written);
  inFlight = 0;
  gate.settled(undefined);
  await settleAll();
  answer("kept");
  await settleAll();
  check("...and the end goes out after the send, with what it means then", written.join() === "kept,working,kept" && asked === 3, { written, asked });

  await gate.turnEnded("refused");
  check("a failed end is written without asking", written.at(-1) === "refused" && asked === 3, { written, asked });

  void gate.turnEnded();
  void gate.sessionGone();
  answer("kept");
  await settleAll();
  check("a session that is gone writes the asked end at once, and once", written.join() === "kept,working,kept,refused,ended", written);
}

// ── a delivered prompt is sent, whatever its POST answer (Z3) ──
{
  // As plugin2's commit: the delivery clears the boot text or the mention flag of the prompt it sent.
  const flags = { bootPrompt: "BOOT" as string | undefined, pendingMention: true };
  const s1 = new SubmittedPrompt();
  s1.posted("ses_R", "msg_boot", [], () => {}, () => { flags.bootPrompt = undefined; });
  s1.delivered("ses_R", "msg_boot");
  s1.clear(); // the POST then fails
  check("a delivered boot prompt whose POST then fails has cleared its boot text", flags.bootPrompt === undefined);
  const s2 = new SubmittedPrompt();
  s2.posted("ses_R", "msg_nudge", [], () => {}, () => { flags.pendingMention = false; });
  s2.delivered("ses_R", "msg_nudge");
  check("the same for a mention nudge's flag", flags.pendingMention === false);
  const s3 = new SubmittedPrompt();
  let cleared = 0;
  s3.posted("ses_R", "msg_x", [], () => {}, () => { cleared++; });
  check("control: before delivery nothing is cleared", cleared === 0);
}

// ── the boundary a cancellation lets out is written before the next prompt is posted (U16) ──
{
  const yielded: string[] = [];
  const turns = new Map<string, { goalId: string; surfaced: boolean }>([["goal-A", { goalId: "goal-A", surfaced: true }]]);
  let status: string | undefined = "working";
  let open!: () => void;
  const held = new Promise<void>((r) => { open = r; });
  const presence = new AgentPresence({
    _status: () => status as never, set_status: (v) => { status = v as string; }, _stopping: () => false, quiesced: () => false,
    activeTurns: () => turns as never, config: () => ({}) as never,
    // The idle write is held until `open()`.
    presence: () => ({ setStatus: async (st: string) => { if (st === "idle") await held; }, setCondition: async () => {} }) as never,
    requireConnected: async () => {},
    keepTurn: () => false,
    endTurn: (goalId, { status: st }) => { yielded.push(`${goalId}:${st}`); turns.delete(goalId); },
  });
  let inFlight = 1;
  const gate = new IdleGate(() => inFlight, () => presence.setStatus("idle"), (st) => presence.resetStatus(st));
  await presence.setStatus("working");
  await gate.turnEnded();
  inFlight = 0;
  gate.settled("submitted");
  // B is cancelled: its abandonment lets A's end out, and the replacement C is admitted at once.
  void gate.submissionAbandoned();
  let posted = false;
  // As plugin2's drive: it waits for the boundary the gate let out, then posts C, whose goal is surfaced.
  const drive = (async () => { await gate.released(); posted = true; turns.set("goal-C", { goalId: "goal-C", surfaced: true }); })();
  await settleAll();
  check("while the released idle write is held, the replacement is not posted", !posted);
  open();
  await drive;
  await settleAll();
  check("once it is written the replacement is posted, and its goal never yields at the old boundary",
    posted && JSON.stringify(yielded) === '["goal-A:done"]', yielded);
}
{
  // Control: with no replacement, the old boundary yields A alone.
  const b = boundarySeat();
  await b.presence.setStatus("working");
  await b.gate.turnEnded();
  b.settle();
  b.gate.settled("submitted");
  await b.gate.submissionAbandoned();
  await settleAll();
  check("control: with no replacement, the boundary yields A once and nothing else", JSON.stringify(b.yielded) === '["goal-A:done"]', b.yielded);
}

// ── a deletion of the root before managed adoption counts, whatever is provisionally bound (U9, U11) ──
/** The deletion record over the shipped event dispatch, with the provisional binding `state` as the
 *  event path keeps it. */
function adoptionSeat() {
  const record = new UnboundDeletions();
  const state: { sessionID?: string } = {};
  const seat = { agent: { setContextId: () => {} } as never, safeStatus: async () => {}, completeTurn: async () => {}, ack: () => {}, abandon: () => {}, unboundDeletions: record };
  const ev = (type: string, sessionID: string) => dispatchOpencode2Event({ type, data: { sessionID } } as OpenCode2Event, { sessionID }, seat as never, state as never);
  return { record, state, ev };
}
/** A steer told what adoption learned, through the same `applyRootStatus` plugin2's adopt calls. */
const adoptionLog: string[] = [];
let wentOffline = 0;
function adoptedSteer(root: RootStatus) {
  const s2 = opencodeSessionSteer({
    api: (async () => new Promise(() => {})) as unknown as OpenCodeApi, version: "opencode v2.6.5", session: () => "ses_R",
    passThrough: new Set(), asleep: () => undefined, hook: () => () => {}, idle: async () => false, deleted: async () => {},
  });
  applyRootStatus(root, "ses_R", s2, () => { wentOffline++; }, (m) => adoptionLog.push(m));
  return s2.dispatcher.unsupported();
}
{
  const a = adoptionSeat();
  await a.ev("session.created", "ses_R");
  await a.ev("session.deleted", "ses_R");
  const root = a.record.adopted("ses_R");
  check("session.created(R), session.deleted(R), then adoption of R: known gone", root === "deleted" && a.state.sessionID === "ses_R", root);
  check("and the steer refuses with the deleted reason", adoptedSteer(root) === "the OpenCode session was deleted");
  await a.ev("session.deleted", "ses_R");
  check("after adoption, a later deletion is not recorded", a.record.adopted("ses_R") === "alive");
}
{
  const a = adoptionSeat();
  await a.ev("session.deleted", "ses_R");
  await a.ev("session.created", "ses_S");
  check("session.deleted(R), session.created(S), then adoption of R: still gone", a.record.adopted("ses_R") === "deleted");
}
{
  const a = adoptionSeat();
  await a.ev("session.created", "ses_R");
  await a.ev("session.deleted", "ses_other");
  const root = a.record.adopted("ses_R");
  check("control: session.created(R), a deletion of another root, then adoption of R: not gone", root === "alive" && adoptedSteer(root) === undefined, root);
}
{
  // Amendments 1 and 2: the bound overflows, and adoption fails closed with its own reason.
  const a = adoptionSeat();
  await a.ev("session.deleted", "ses_R");
  for (let i = 0; i < 16; i++) await a.ev("session.deleted", `ses_f${i}`);
  const root = a.record.adopted("ses_R");
  check("the root deleted, then 16 foreign deletions, then adoption: not provably alive", root === "unverified", root);
  const offlineBefore = wentOffline;
  check("the steer refuses with the unverified reason", adoptedSteer(root) === "the OpenCode session's status could not be verified");
  check("the seat still goes offline, and the overflow is logged", wentOffline === offlineBefore + 1 && adoptionLog.some((m) => m.includes("overflowed before adoption")), adoptionLog);
  const b = adoptionSeat();
  for (let i = 0; i < 16; i++) await b.ev("session.deleted", `ses_f${i}`);
  check("control: 16 foreign deletions and no deletion of the root: alive", b.record.adopted("ses_R") === "alive");
}
/** The owner's lane on a seat whose adoption learned `root`, wired as plugin2 wires it: the steer's
 *  `deleted` closes the lane through the commands' `sessionGone`. One owner turn is queued first. */
async function laneAfterAdoption(root: RootStatus) {
  const commands = opencode2Commands({
    api: (async () => undefined) as unknown as OpenCodeApi, ensureSession: async () => "ses_R", session: () => "ses_R",
    compactSession: () => "ses_R", signal: new AbortController().signal,
  });
  const lane = createCommandLane(commands.dispatcher, () => {});
  const owner = { request: { id: "E".repeat(64), deadlineMs: 30_000 }, principal: { owner: "u_a", actor: "ody" }, caller: { owner: "u_a", actor: "web", uid: "u1" } };
  const call = async (command: string, args: Record<string, unknown>): Promise<unknown> =>
    lane.handlers.find((h) => h.command === command)!.handler({ ...owner, request: { ...owner.request, args } } as never);
  const queued = (await call("turn", { text: "queued before adoption" })) as { id: string };
  const s2 = opencodeSessionSteer({
    api: (async () => new Promise(() => {})) as unknown as OpenCodeApi, version: "opencode v2.6.5", session: () => "ses_R",
    passThrough: new Set(), asleep: () => undefined, hook: () => () => {}, idle: async () => false,
    deleted: async (why) => commands.sessionGone(why),
  });
  applyRootStatus(root, "ses_R", s2, () => {}, () => {});
  const state = ((await call("command-state", { id: queued.id })) as { state: { kind: string; code?: string; message?: string } }).state;
  let later: { code?: string; message?: string } | undefined;
  try { await call("turn", { text: "sent after adoption" }); } catch (e) { later = e as { code?: string; message?: string }; }
  return { state, later };
}
{
  const unverified = "this agent's OpenCode session's status could not be verified";
  const u = await laneAfterAdoption("unverified");
  check("an overflowed record before adoption ends the queued owner turn refused unavailable with the unverified reason",
    u.state.kind === "refused" && u.state.code === "unavailable" && u.state.message === unverified, u.state);
  check("and a later owner turn is refused unavailable with the same reason", u.later?.code === "unavailable" && u.later.message === unverified, u.later);
  const deleted = "this agent's OpenCode session was deleted";
  const d = await laneAfterAdoption("deleted");
  check("control: a deletion of the root ends the queued owner turn and refuses a later one with the deletion reason",
    d.state.kind === "refused" && d.state.message === deleted && d.later?.code === "unavailable" && d.later.message === deleted, d);
}

// ── a submitted prompt doesn't hide the steer's working (U3) ──
{
  const published: string[] = [];
  const gate = new IdleGate(() => 1, async () => { published.push("idle!"); }, async (st) => { published.push(st); });
  gate.acquired("submitted");
  await flush();
  check("a steer acquired while a prompt is submitted publishes working", JSON.stringify(published) === '["working"]', published);
  const shown = ["waiting"];
  const busy = new IdleGate(() => 1, async () => { shown.push("idle!"); }, async (st) => { shown.push(st); });
  busy.acquired("running");
  await flush();
  check("control: one acquired while a running turn shows waiting leaves waiting", JSON.stringify(shown) === '["waiting"]', shown);
}

// ── the real HTTP layer: the status ends the hold, and body errors carry the status (U4, R1) ──
{
  const server = createServer((req, res) => {
    const mode = req.url!.split("/").pop();
    if (mode === "stall") { res.writeHead(200, { "content-type": "application/json" }); res.write("{"); return; }
    if (mode === "cut") { res.writeHead(200, { "content-type": "application/json", "content-length": "100" }); res.write("{\"data\""); setTimeout(() => res.socket?.destroy(), 20); return; }
    if (mode === "notjson") { res.writeHead(200, { "content-type": "application/json" }); res.end("not json"); return; }
    if (mode === "big") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: "x".repeat(4096) })); return; }
    if (mode === "conflict") { res.writeHead(409, { "content-type": "application/json" }); res.end(JSON.stringify({ _tag: "ConflictError" })); return; }
    if (mode === "silent") return;
    res.writeHead(404); res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const api = privateOpenCodeApi(url, "Basic x");
  const caught = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);
  try {
    const cut = await caught(api("/r/cut"));
    check("200 headers, then the socket closes mid-body: OpenCodeBodyError with status 200", cut instanceof OpenCodeBodyError && cut.status === 200, String(cut));
    const notJson = await caught(api("/r/notjson"));
    check("200 with a body that isn't JSON: OpenCodeBodyError with status 200", notJson instanceof OpenCodeBodyError && notJson.status === 200, String(notJson));
    const big = await caught(api("/r/big", undefined, 10_000, 64));
    check("with maxJsonBytes, a body over the bound: OpenCodeBodyError with status 200", big instanceof OpenCodeBodyError && big.status === 200, String(big));
    const conflict = await caught(api("/r/conflict"));
    check("control: a 409 is still OpenCodeHttpError with status 409", conflict instanceof OpenCodeHttpError && conflict.status === 409, String(conflict));

    // U4: a 200 whose body stays open ends the hold at once; a later admission still acknowledges.
    let hooks = 0;
    const seen = new Set<string>();
    const s2 = opencodeSessionSteer({
      api: ((_p: string, _init?: RequestInit, t?: number, m?: number, on?: (n: number) => void) => api("/r/stall", { method: "GET" }, t, m, on)) as unknown as OpenCodeApi,
      version: "opencode v2.6.5", session: () => "ses_1", passThrough: seen, asleep: () => undefined,
      hook: () => { hooks++; let held = true; return () => { if (held) { held = false; hooks--; } }; }, idle: async () => false,
    });
    const ctrl = new AbortController();
    const sent = s2.dispatcher.send({ id: "abcdefghijklmnopqrstuvwxyz", text: "hi" }, () => {}, ctrl.signal);
    const id = [...seen][0]!;
    await new Promise((res) => setTimeout(res, 200));
    check("a 200 whose body stays open ends the hold at once", hooks === 0 && s2.inFlight() === 0, hooks);
    s2.event({ type: "session.inbox.enqueued", data: { sessionID: "ses_1", inboxID: id, item: { type: "user", delivery: "steer", payload: { text: "hi" } } } });
    const got = await sent;
    check("a later matching admission event still acknowledges it as queued", got.state === "queued", got);

    // Control: a server that never sends headers keeps the hold.
    hooks = 0;
    const s3 = opencodeSessionSteer({
      api: ((_p: string, init?: RequestInit, t?: number, m?: number, on?: (n: number) => void) => api("/r/silent", { method: "GET", signal: init?.signal }, t, m, on)) as unknown as OpenCodeApi,
      version: "opencode v2.6.5", session: () => "ses_1", passThrough: new Set(), asleep: () => undefined,
      hook: () => { hooks++; let held = true; return () => { if (held) { held = false; hooks--; } }; }, idle: async () => false,
    });
    void s3.dispatcher.send({ id: "bcdefghijklmnopqrstuvwxyza", text: "hi" }, () => {}, new AbortController().signal).catch(() => undefined);
    await new Promise((res) => setTimeout(res, 200));
    check("control: a server that never sends headers keeps the hold", hooks === 1 && s3.inFlight() === 1, hooks);
    ctrl.abort();
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

// ── the adapter's own not-serving refusal (R4) ──
{
  const r = rig();
  const e = await send(r).p.then(() => undefined, (x: unknown) => x);
  check("a send while not attached is SessionSteerUnserved, which the lane answers unimplemented", e instanceof SessionSteerUnserved && r.posts.length === 0);
}

finish();
