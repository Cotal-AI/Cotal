/**
 * OpenCode's native prompt and a role request held for its take (SPEC §8.1), live: on a JWT-auth
 * broker with a real delivery daemon, each adapter booted in-process against a fake OpenCode server
 * (1.x, then 2.x with a fake plugin context). A role request that arrives while a turn runs is held
 * and driven nowhere. The user's next prompt takes it and carries it, and the end of that turn acks
 * it, so no later turn carries it again. On 2.x, a turn that ends while that prompt is taking the
 * request does not drive it a second time, and a prompt the host refuses after its hook does not keep
 * the next arrival from being driven. While a turn end waits for a session steer's answer, the
 * plugin's own drive takes no role request and posts no owner's turn; both go out once the end is
 * written, and with nothing waiting they go out at once. The native prompt hook takes and carries
 * nothing while the end waits. Once the seat's own session is deleted, nothing is taken or posted,
 * and the owner's turns, queued before the deletion or sent after it, are refused.
 *
 * Run: pnpm smoke:opencode-native-prompt-take:auth   (needs `nats-server` on PATH; local-only)
 * Graded: node scripts/mutation-proof.mjs --config extensions/connector-opencode/smoke/mutations/native-prompt-take-auth.json
 */
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AGENT_ENDPOINT,
  CotalEndpoint,
  EpEnvelopeError,
  createSpaceAuth,
  isReachable,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  processRuntime,
  provisionAgent,
  serverConfig,
  setupSpaceStreams,
  type EndpointReply,
} from "@cotal-ai/core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { bootPlugin, bootPlugin2, deliverPrompt, disposeInProcess, fakeOpenCode2Context, type FakeOpenCode2Context } from "./_boot-plugin.js";

const port = await freePort();
const servers = `nats://127.0.0.1:${port}`;
const space = `oc-take-${randomUUID().slice(0, 8)}`;
const SID = "ses_native_take";
const SID2 = "ses_native_take2";
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 8000): Promise<boolean> => {
  for (const deadline = Date.now() + ms; Date.now() < deadline; await sleep(50)) if (read()) return true;
  return read();
};
const { check, finish } = createSuite();

const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const auth = await createSpaceAuth(space);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port, storeDir: join(dir, "js") }));
const srv = spawn("nats-server", ["-c", join(dir, "server.conf")], { stdio: "ignore" });
const releaseBroker = teardownOnSignal(srv, dir);

// The fake OpenCode server: it creates the one session and records every prompt the plugin drives,
// on 1.x's routes and on 2.x's (`{data:...}`-wrapped, no `prompt_async`).
const basic = `Basic ${Buffer.from("opencode:smoke-secret").toString("base64")}`;
const driven: string[] = [];
const driven2: string[] = [];
let session2 = false;
const steers: { body: { id?: string; text?: string }; res: ServerResponse }[] = [];
const order: string[] = []; // steer answers and prompt posts, in the order seen
const answerSteer = (): void => {
  const s = steers.shift();
  if (!s) return;
  order.push("steer-answered");
  s.res.writeHead(200, { "content-type": "application/json" })
    .end(JSON.stringify({ data: { id: s.body.id, sessionID: SID2, type: "user", delivery: "steer", payload: { text: s.body.text } } }));
};
const oc = createServer((req, res) => {
  if (req.headers.authorization !== basic) return void res.writeHead(401).end();
  let raw = "";
  req.setEncoding("utf8");
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (req.method === "POST" && req.url === "/session") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ id: SID }));
    if (req.method === "POST" && req.url === `/session/${SID}/prompt_async`) {
      const body = raw ? (JSON.parse(raw) as { parts?: { text?: string }[] }) : undefined;
      driven.push((body?.parts ?? []).map((p) => p.text ?? "").join("\n"));
      return void res.writeHead(204).end();
    }
    if (req.method === "POST" && req.url === "/api/session") {
      session2 = true;
      return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: { id: SID2 } }));
    }
    if (req.method === "POST" && req.url === `/api/session/${SID2}/prompt`) {
      const body = raw ? (JSON.parse(raw) as { id?: string; text?: string; delivery?: string }) : {};
      // A session steer is held unanswered, so it stays in flight until the cell answers it.
      if (body.delivery === "steer") return void steers.push({ body, res });
      driven2.push(body.text ?? "");
      order.push(`post:${body.text ?? ""}`);
      res.writeHead(204).end();
      return void deliverPrompt(SID2, raw ? JSON.parse(raw) : undefined);
    }
    res.writeHead(404).end();
  });
});
oc.listen(0, "127.0.0.1");
await once(oc, "listening");

const stops: Array<() => Promise<unknown>> = [];
let hooks: Awaited<ReturnType<typeof bootPlugin>> | undefined;
let ctx2: FakeOpenCode2Context | undefined;
let dispose2: (() => Promise<void>) | void = undefined;
try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  const provCreds = await mintCreds(auth, newIdentity(), "provisioner");
  await setupSpaceStreams({ servers, space, creds: provCreds });
  const mgr = new CotalEndpoint({ space, servers, creds: provCreds, card: { name: "mgr", kind: "endpoint" }, consume: false, registerPresence: false, watchPresence: false });
  mgr.on("error", () => {});
  await mgr.start();
  stops.push(() => mgr.stop());
  const daemon = new CotalEndpoint({ space, servers, creds: await mintCreds(auth, newIdentity(), "delivery"), channels: [], consume: false, watchPresence: false, registerPresence: false, card: { name: "delivery", role: "delivery", kind: "endpoint" } });
  daemon.on("error", () => {});
  daemon.on("warning", () => {});
  await daemon.start();
  await daemon.acquireDeliveryLease(0);
  await daemon.startPlane3((owner, uid) => daemon.aclForOwner(owner, uid));
  stops.push(() => daemon.stop());

  const ident = newIdentity();
  const uid = mintLifecycleUid();
  const credsFile = join(dir, "holder.creds");
  writeFileSync(credsFile, await provisionAgent(mgr, auth, ident, { subscribe: [], allowSubscribe: [], allowPublish: [], role: "reviewer", lifecycleUid: uid }), { mode: 0o600 });
  const sIdent = newIdentity();
  const sUid = mintLifecycleUid();
  const sCreds = await provisionAgent(mgr, auth, sIdent, { subscribe: [], allowSubscribe: [], allowPublish: [], lifecycleUid: sUid });
  const sender = new CotalEndpoint({ space, servers, creds: sCreds, card: { name: "sender", kind: "agent", id: sIdent.id }, channels: [], lifecycleUid: sUid });
  sender.on("error", () => {});
  await sender.start();
  stops.push(() => sender.stop());

  // The plugin scrubs its launch material at boot, so each adapter gets its own copy.
  const launchEnv = (name: string, id: string, lifecycleUid: string, role: string, creds: string): void => {
    for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
    Object.assign(process.env, {
      COTAL_NAME: name, COTAL_ID: id, COTAL_LIFECYCLE_UID: lifecycleUid, COTAL_ROLE: role, COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_CREDS: creds,
      COTAL_OPENCODE_SERVER_URL: `http://127.0.0.1:${(oc.address() as { port: number }).port}`, OPENCODE_SERVER_USERNAME: "opencode", OPENCODE_SERVER_PASSWORD: "smoke-secret",
    });
  };
  launchEnv("oc_reviewer", ident.id, uid, "reviewer", credsFile);
  hooks = await bootPlugin();
  await until(() => sender.getRoster().some((p) => p.card.name === "oc_reviewer"), 10_000);
  const fire = (event: unknown) => hooks!.event!({ event } as never);
  const text = "role request sent while a turn runs";
  const carries = (t: string) => t.includes(text);

  // ── 1. the user's prompt takes and carries a held role request ───────────────────────────
  console.log("[1] a native prompt takes the role requests held while a turn ran, and carries them");
  await fire({ type: "session.status", properties: { sessionID: SID, status: { type: "busy" } } });
  const sent = await sender.anycastAttributed("reviewer", text);
  await sleep(1000);
  const waiting = await sender.anycastStatus(sent.ack.seq);
  check("1a while a turn runs, the role request is held: no prompt is driven and it reads waiting", driven.length === 0 && waiting.state === "waiting", { driven, waiting });
  const native = { parts: [{ type: "text", text: "the user's own prompt" }] };
  await hooks["chat.message"]!({ sessionID: SID } as never, native as never);
  check("1b the user's next prompt carries the role request", carries(native.parts[0]!.text), native.parts[0]!.text.slice(0, 300));
  const taken = await sender.anycastStatus(sent.ack.seq);
  check("1c and its take is recorded for this seat", taken.state === "taken" && taken.taker.name === "oc_reviewer", taken);
  await fire({ type: "session.idle", properties: { sessionID: SID } });
  const again = await until(() => driven.some(carries), 2000);
  check("1d the end of that turn acks it, so no later prompt carries it again", !again, driven);
  await disposeInProcess(hooks);
  hooks = undefined;

  // ── 2. the same on 2.x, whose prompt hook OpenCode 2.x also awaits before it stores the prompt ──
  console.log("[2] on 2.x, a native prompt takes the role requests held while a turn ran, and carries them");
  const ident2 = newIdentity();
  const uid2 = mintLifecycleUid();
  const credsFile2 = join(dir, "holder2.creds");
  writeFileSync(credsFile2, await provisionAgent(mgr, auth, ident2, { subscribe: [], allowSubscribe: [], allowPublish: [], role: "auditor", lifecycleUid: uid2 }), { mode: 0o600 });
  launchEnv("oc2_auditor", ident2.id, uid2, "auditor", credsFile2);
  delete (globalThis as { __cotalOpencodeSetup?: boolean }).__cotalOpencodeSetup;
  ctx2 = fakeOpenCode2Context();
  dispose2 = await bootPlugin2(ctx2);
  await until(() => session2 && sender.getRoster().some((p) => p.card.name === "oc2_auditor"), 10_000);
  await sleep(200);
  const text2 = "role request sent while a 2.x turn runs";
  const carries2 = (t: string) => t.includes(text2);
  ctx2.feed({ type: "session.execution.started", durable: { aggregateID: SID2, seq: 1 }, data: { sessionID: SID2 } });
  const sent2 = await sender.anycastAttributed("auditor", text2);
  await sleep(1000);
  const waiting2 = await sender.anycastStatus(sent2.ack.seq);
  check("2a on 2.x, while a turn runs, the role request is held: no prompt is driven and it reads waiting", driven2.length === 0 && waiting2.state === "waiting", { driven2, waiting2 });
  const prompt2 = ctx2.sessionHooks.get("prompt") as (e: { sessionID: string; messageID: string; prompt: { text: string } }) => void | Promise<void>;
  const native2 = { sessionID: SID2, messageID: "msg_native", prompt: { text: "the user's own prompt" } };
  await prompt2(native2);
  check("2b on 2.x, the user's next prompt carries the role request", carries2(native2.prompt.text), native2.prompt.text.slice(0, 300));
  const taken2 = await sender.anycastStatus(sent2.ack.seq);
  check("2c and its take is recorded for this seat", taken2.state === "taken" && taken2.taker.name === "oc2_auditor", taken2);
  ctx2.feed({ type: "session.execution.succeeded", durable: { aggregateID: SID2, seq: 2 }, data: { sessionID: SID2 } });
  const again2 = await until(() => driven2.some(carries2), 2000);
  check("2d the end of that turn acks it, so no later prompt carries it again", !again2, driven2);

  // A turn that ends while the user's prompt is taking a held request wakes a drive that waits on the
  // same take. The prompt's read resumes first and carries the request, so the drive must stand down.
  console.log("[3] on 2.x, a turn that ends while the user's prompt takes a held request leaves it to that prompt");
  ctx2.feed({ type: "session.execution.started", durable: { aggregateID: SID2, seq: 3 }, data: { sessionID: SID2 } });
  const text3 = "role request sent before a 2.x turn ends";
  const sent3 = await sender.anycastAttributed("auditor", text3);
  await sleep(1000);
  const before3 = driven2.length;
  const native3 = { sessionID: SID2, messageID: "msg_native3", prompt: { text: "the user's prompt as the turn ends" } };
  const hooked3 = prompt2(native3);
  ctx2.feed({ type: "session.execution.succeeded", durable: { aggregateID: SID2, seq: 4 }, data: { sessionID: SID2 } });
  await hooked3;
  await sleep(1500);
  const driven3 = driven2.slice(before3).filter((t) => t.includes(text3));
  check(
    "3a the user's prompt carries the request and no driven prompt carries it again",
    native3.prompt.text.includes(text3) && driven3.length === 0,
    { native: native3.prompt.text.slice(0, 300), driven3, status: await sender.anycastStatus(sent3.ack.seq) },
  );

  // OpenCode 2.x runs the prompt hook before it reads the prompt's attachments and skills, and refuses
  // the prompt when one is missing, so that prompt never runs and nothing ends the batch it carried.
  // The host here never starts the prompt above.
  const text4 = "role request sent after the host refused the user's prompt";
  const sent4 = await sender.anycastAttributed("auditor", text4);
  const drove4 = await until(() => driven2.some((t) => t.includes(text4)), 5000);
  check(
    "3b after the host refuses that prompt, the next role request is driven with the batch the prompt carried",
    drove4 && driven2.some((t) => t.includes(text4) && t.includes(text3)),
    { driven: driven2.slice(before3), status: await sender.anycastStatus(sent4.ack.seq) },
  );
  await dispose2?.();
  dispose2 = undefined;
  ctx2.end();

  // ── 4. a turn end deferred by a session steer holds every prompt, the take and an owner's turn included ──
  // A seat that serves session-steer, through the shipped plugin. Its owner's static caller sends a
  // steer that OpenCode leaves unanswered, so a turn that ends meanwhile is deferred until the answer.
  console.log("[4] on 2.x, a turn end deferred by a session steer holds the take and the owner's turn until it is written");
  const ident3 = newIdentity();
  const uid3 = mintLifecycleUid();
  const credsFile3 = join(dir, "holder3.creds");
  writeFileSync(credsFile3, await provisionAgent(mgr, auth, ident3, { subscribe: [], allowSubscribe: [], allowPublish: [], role: "steerer", lifecycleUid: uid3 }), { mode: 0o600 });
  launchEnv("oc2_steerer", ident3.id, uid3, "steerer", credsFile3);
  process.env.COTAL_OPENCODE_VERSION = "opencode v2.4.3";
  delete (globalThis as { __cotalOpencodeSetup?: boolean }).__cotalOpencodeSetup;
  const ctx3 = fakeOpenCode2Context();
  ctx2 = ctx3;
  dispose2 = await bootPlugin2(ctx3);
  const seatRow = () => sender.getRoster().find((p) => p.card.name === "oc2_steerer");
  check("4 precondition: the seat advertises session-steer", await until(() => seatRow()?.agentEndpoint?.sessionSteer === true, 15_000), seatRow()?.agentEndpoint);
  const ownerUid = mintLifecycleUid();
  const ownerIdent = newIdentity();
  const owner = new CotalEndpoint({ space, servers, lifecycleUid: ownerUid,
    creds: () => mintCreds(auth, ownerIdent, "agent-caller", { lifecycleUid: ownerUid }),
    card: { id: ownerIdent.id, name: "owner-caller", kind: "endpoint" }, channels: [], consume: false, registerPresence: false, watchPresence: false, watchChannels: false });
  owner.on("error", () => {});
  await owner.start();
  stops.push(() => owner.stop());
  const row = seatRow()!;
  const at = { owner: row.card.owner ?? "local", actor: ident3.id, uid: uid3, runtimeId: row.runtime?.id ?? processRuntime(uid3).id };
  const callOwner = (command: string, args: Record<string, unknown>) =>
    owner.callPrincipal({ endpoint: AGENT_ENDPOINT, principal: at, command, authority: "owner", args, deadlineMs: 20_000 }).catch((e: unknown) => e);
  let seq3 = 0;
  const feed3 = (type: string) => ctx3.feed({ type, durable: { aggregateID: SID2, seq: ++seq3 }, data: { sessionID: SID2 } });
  const posts = (t: string) => order.filter((o) => o.startsWith("post:") && o.includes(t)).length;
  const steerKey = () => randomUUID().replace(/-/g, "");
  // Ends the running turn and the one re-prompt a role request's turn earns when it sent no reply.
  const endAll = async (): Promise<void> => {
    for (let i = 0; i < 4; i++) { feed3("session.execution.succeeded"); await sleep(400); }
  };
  // A native turn runs, a steer goes out and stays unanswered, and the turn ends: its end is deferred.
  const deferEnd = async (): Promise<boolean> => {
    const before = steers.length;
    feed3("session.execution.started");
    await sleep(200);
    void callOwner("session-steer", { text: "steer while the turn runs", key: steerKey() });
    const inFlight = await until(() => steers.length > before, 8000);
    feed3("session.execution.succeeded");
    await sleep(300);
    return inFlight;
  };

  // An anycast role request that arrives while the end is deferred is not taken.
  const text5 = "role request sent while a turn end is deferred";
  const deferred5 = await deferEnd();
  const sent5 = await sender.anycastAttributed("steerer", text5);
  await sleep(1500);
  const held5 = await sender.anycastStatus(sent5.ack.seq);
  check("4a while the end is deferred, the role request is not taken and no prompt carries it",
    deferred5 && held5.state === "waiting" && posts(text5) === 0, { deferred5, held5, order });
  answerSteer();
  const drove5 = await until(() => posts(text5) > 0, 8000);
  await sleep(500);
  const taken5 = await sender.anycastStatus(sent5.ack.seq);
  check("4b once the steer is answered and the end written, the request is taken and posted once, after the answer",
    drove5 && taken5.state === "taken" && posts(text5) === 1 && order.indexOf("steer-answered") < order.findIndex((o) => o.includes(text5)), { taken5, order });

  // Control: with nothing deferred, the take and the post happen as before.
  await endAll();
  const text6 = "role request sent with nothing deferred";
  const sent6 = await sender.anycastAttributed("steerer", text6);
  const drove6 = await until(() => posts(text6) > 0, 8000);
  const taken6 = await sender.anycastStatus(sent6.ack.seq);
  check("4c control: with nothing deferred, the role request is taken and posted at once", drove6 && taken6.state === "taken" && posts(text6) === 1, { taken6, order });
  await endAll();

  // An owner's turn queued while the end is deferred waits for the end too.
  const text7 = "the owner's turn while an end is deferred";
  const deferred7 = await deferEnd();
  const turn7 = callOwner("turn", { text: text7 });
  await sleep(1500);
  check("4d while the end is deferred, the owner's queued turn is not posted", deferred7 && posts(text7) === 0, { deferred7, order });
  const answeredAt = order.length;
  answerSteer();
  const drove7 = await until(() => posts(text7) > 0, 8000);
  await sleep(500);
  check("4e once the end is written, the owner's turn is posted once, after the steer's answer",
    drove7 && posts(text7) === 1 && order.findIndex((o) => o.includes(text7)) > answeredAt, { order, turn: await turn7 });

  // Control: with nothing deferred, the owner's turn is dispatched as before.
  feed3("session.execution.started");
  await endAll();
  const text8 = "the owner's turn with nothing deferred";
  void callOwner("turn", { text: text8 });
  check("4f control: with nothing deferred, the owner's turn is posted at once", await until(() => posts(text8) === 1, 8000), order);
  feed3("session.execution.started");
  await endAll();

  // The native prompt hook asks the same gate: OpenCode awaits it before it admits the prompt.
  const prompt3 = ctx3.sessionHooks.get("prompt") as (e: { sessionID: string; messageID: string; prompt: { text: string } }) => void | Promise<void>;
  const text9 = "role request waiting when the owner types while an end is deferred";
  const deferred9 = await deferEnd();
  const sent9 = await sender.anycastAttributed("steerer", text9);
  await sleep(1500);
  const typed9 = "the owner's prompt while an end is deferred";
  const native9 = { sessionID: SID2, messageID: "msg_native9", prompt: { text: typed9 } };
  await prompt3(native9);
  const held9 = await sender.anycastStatus(sent9.ack.seq);
  check("4g while the end is deferred, the native prompt goes in as typed and the role request stays waiting",
    deferred9 && native9.prompt.text === typed9 && held9.state === "waiting" && posts(text9) === 0, { deferred9, text: native9.prompt.text.slice(0, 300), held9, order });
  answerSteer();
  const drove9 = await until(() => posts(text9) > 0, 8000);
  await sleep(500);
  const taken9 = await sender.anycastStatus(sent9.ack.seq);
  check("4h once the steer is answered and the end written, the request is taken and posted once",
    drove9 && taken9.state === "taken" && posts(text9) === 1, { taken9, order });
  await endAll();

  // Control: with nothing deferred, the native prompt takes the held request and carries it.
  feed3("session.execution.started");
  await sleep(200);
  const text10 = "role request held while a turn runs, with nothing deferred";
  const sent10 = await sender.anycastAttributed("steerer", text10);
  await sleep(1500);
  const native10 = { sessionID: SID2, messageID: "msg_native10", prompt: { text: "the owner's prompt with nothing deferred" } };
  await prompt3(native10);
  const taken10 = await sender.anycastStatus(sent10.ack.seq);
  check("4i control: with nothing deferred, the native prompt takes the role request and carries it",
    native10.prompt.text.includes(text10) && taken10.state === "taken" && posts(text10) === 0, { text: native10.prompt.text.slice(0, 300), taken10, order });
  await endAll();

  // Control for the deletion cells: the same steps with no deletion take and post once.
  const text11 = "role request held behind a deferred end, with no deletion";
  const deferred11 = await deferEnd();
  const sent11 = await sender.anycastAttributed("steerer", text11);
  await sleep(1500);
  answerSteer();
  const drove11 = await until(() => posts(text11) > 0, 8000);
  await sleep(500);
  const taken11 = await sender.anycastStatus(sent11.ack.seq);
  check("4j control: with no deletion, the held drive takes the request and posts it once after the answer",
    deferred11 && drove11 && taken11.state === "taken" && posts(text11) === 1, { taken11, order });
  await endAll();

  // The seat's own session is deleted while a drive waits for the deferred end: nothing more is
  // taken for that session or posted into it, whatever wakes the seat later.
  const text12 = "role request held behind a deferred end when the session is deleted";
  const deferred12 = await deferEnd();
  const sent12 = await sender.anycastAttributed("steerer", text12);
  // An owner's turn queued behind the same deferred end, before the deletion.
  const text14 = "the owner's turn queued behind a deferred end when the session is deleted";
  const queued14 = await callOwner("turn", { text: text14 }) as EndpointReply;
  const id14 = queued14.ok ? (queued14.data as { id?: string }).id : undefined;
  await sleep(1500);
  ctx3.feed({ type: "session.deleted", data: { sessionID: SID2 } });
  const offline12 = await until(() => seatRow()?.status === "offline", 8000);
  answerSteer();
  await sleep(1500);
  const held12 = await sender.anycastStatus(sent12.ack.seq);
  check("4k after the deletion, the request sent before it stays waiting and no prompt is posted",
    deferred12 && offline12 && held12.state === "waiting" && posts(text12) === 0, { deferred12, offline12, held12, order });
  const text13 = "role request sent after the session was deleted";
  const postsBefore13 = order.filter((o) => o.startsWith("post:")).length;
  const sent13 = await sender.anycastAttributed("steerer", text13);
  await sleep(1500);
  const native13 = { sessionID: SID2, messageID: "msg_native13", prompt: { text: "a prompt into the deleted session" } };
  await prompt3(native13);
  await sleep(500);
  const held13 = await sender.anycastStatus(sent13.ack.seq);
  check("4l a request sent after the deletion is not taken, the native hook carries nothing, and nothing is posted",
    held13.state === "waiting" && native13.prompt.text === "a prompt into the deleted session" && order.filter((o) => o.startsWith("post:")).length === postsBefore13,
    { held13, text: native13.prompt.text.slice(0, 300), order });

  // The owner's lane after the deletion: the turn queued before it ends refused, and a new one is
  // refused at once, both `unavailable` with the deletion as the reason. 4e and 4f are the control: before
  // the deletion, an owner's turn is accepted and posted.
  const state14 = await callOwner("command-state", { id: id14 }) as EndpointReply;
  const ended14 = state14.ok ? (state14.data as { state?: { kind?: string; code?: string; message?: string } }).state : undefined;
  check("4m an owner's turn queued before the deletion was accepted, ends refused unavailable for the deletion, and is never posted",
    id14 !== undefined && ended14?.kind === "refused" && ended14.code === "unavailable" && ended14.message?.includes("session was deleted") === true && posts(text14) === 0,
    { queued14, ended14, order });
  const text15 = "the owner's turn sent after the session was deleted";
  const refused15 = await callOwner("turn", { text: text15 }) as EndpointReply | EpEnvelopeError;
  const error15 = refused15 instanceof EpEnvelopeError ? refused15 : !refused15.ok ? refused15.error : undefined;
  await sleep(500);
  check("4n a new owner's turn after the deletion is refused unavailable for the deletion, and nothing is posted",
    error15?.code === "unavailable" && error15.message.includes("session was deleted") && posts(text15) === 0, { refused15, order });
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  await disposeInProcess(hooks).catch(() => {});
  await dispose2?.().catch(() => {});
  ctx2?.end();
  for (const stop of stops.reverse()) { try { await stop(); } catch { /* ignore */ } }
  oc.closeAllConnections();
  oc.close();
  srv.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
  releaseBroker();
  finish();
}
process.exit(process.exitCode ?? 0);
