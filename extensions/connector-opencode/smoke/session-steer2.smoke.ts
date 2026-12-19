/**
 * OpenCode 2.x `session-steer` against a fake HTTP API and fed events, each cell with its control:
 * the stable-release fence, attachment before serving, a fresh message id recorded before the `POST`,
 * `queued` only from the reply or the enqueue event naming that id in the owned session, `changed`
 * compared by native field, and pre-hook refusals told apart from everything else. No OpenCode.
 *
 * Run: tsx extensions/connector-opencode/smoke/session-steer2.smoke.ts
 */
import { createSuite } from "@cotal-ai/smoke-kit";
import { OpenCodeHttpError, type OpenCodeApi } from "../src/opencode2-http.js";
import { admittedChanged, opencodeSessionSteer, refusedBeforeHooks, sessionSteerRelease } from "../src/session-steer2.js";
import { SessionSteerRefused, type SessionSteerSignal } from "@cotal-ai/connector-core";

const { check, finish } = createSuite();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

// ── the version fence (D5, B4) ──
check("published stable releases inside 2.1.2 to 2.6.5 are served, as --version prints them",
  sessionSteerRelease("opencode v2.6.5") === "2.6.5" && sessionSteerRelease("2.1.2") === "2.1.2" && sessionSteerRelease("opencode-native v2.4.3") === "2.4.3");
check("a prerelease, a build suffix, a missing tag, an unread later tag, 2.1.1 and 1.x are not",
  ["2.6.5-beta.1", "2.4.3+local", "2.6.2", "2.6.6", "2.1.1", "1.19.6", "local", undefined].every((v) => sessionSteerRelease(v) === undefined));

// ── pre-hook refusals (D4, B3) ──
const http = (status: number, tag: string, message: string, field?: string, kind?: string) => new OpenCodeHttpError(status, tag, field, message, kind);
check("session not found, session closed and body validation are refusals before the hooks",
  refusedBeforeHooks(http(404, "SessionNotFoundError", "Session not found: ses_1"))
  && refusedBeforeHooks(http(409, "ConflictError", "OpenCode HTTP 409: Session is closed and read-only: ses_1"))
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
  const s = opencodeSessionSteer({ api, version, session: () => session, passThrough });
  return { s, posts, passThrough, attach: (id: string | undefined) => { session = id; s.changed(); }, setReply: (f: typeof reply) => { reply = f; } };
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
  check("control: the enqueue naming that id in the owned session answers queued, changed by another hook", got.state === "queued" && got.changed === true && !handed() && !r.passThrough.has(post.body.id), got);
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

finish();
