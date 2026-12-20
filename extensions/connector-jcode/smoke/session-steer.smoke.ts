/**
 * Jcode `session-steer` against a fake Harness client and real child processes, each cell with its
 * control: the release fence, the check of the daemon on the bridge's socket, an id-bearing
 * `soft_interrupt`, the disjoint `turn-started` and `inserted` signals for the bound session,
 * `handed-over` only on the bridge's reply, the bridge's own refusal told apart from everything
 * else, the full window past an SDK timeout, and a stopping seat refused before dispatch. No Jcode.
 *
 * Run: pnpm smoke:jcode-session-steer
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessError, type JcodeClient, type ServerFrame } from "@1jehuang/jcode-sdk";
import { SessionSteerRefused, SessionSteerUnserved, type SessionSteerSignal } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { jcodeDaemonCheck, type DaemonPeerProbe } from "../src/daemon-peer.js";
import { captureProcessIdentity, launchIdentityEnv } from "../src/private-lifecycle.js";
import { injectedState, jcodeSessionSteer, jcodeSteerReach, refusedByBridge, replyState, SESSION_STEER_STOP_MS, type JcodeSessionSteerHost } from "../src/session-steer.js";

const { check, finish } = createSuite();
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
const frame = (f: Record<string, unknown>) => f as unknown as ServerFrame;

// ── the release fence and reach (D5, B4) ──
check("1.0.0 to 1.11.8 are served; 1.9.0 and later reach a tool boundary, earlier the next request",
  jcodeSteerReach("1.0.0") === "next-request" && jcodeSteerReach("1.8.0") === "next-request" && jcodeSteerReach("1.9.0") === "tool-boundary" && jcodeSteerReach("1.11.8") === "tool-boundary");
check("control: 0.99.0, an unread later release, a prerelease and an unknown version are not",
  ["0.99.0", "1.11.9", "1.12.0", "1.0.0-preview.424", undefined].every((v) => jcodeSteerReach(v) === undefined));

// ── disjoint signals (D3, B2) ──
const ev = (point: string, ids: string[] = ["k1"], session = "s1") => frame({ ev: "soft_interrupt_injected", session_id: session, client_ids: ids, point });
check("turn_start naming the id in the bound session is turn-started, and only that", injectedState(ev("turn_start"), "s1", "k1") === "turn-started");
check("B, C and D naming the id are inserted", ["B", "C", "D"].every((p) => injectedState(ev(p), "s1", "k1") === "inserted"));
check("control: another session, another id, no ids, the context and remote points, and another event prove nothing",
  injectedState(ev("D", ["k1"], "s2"), "s1", "k1") === undefined && injectedState(ev("D", ["k2"]), "s1", "k1") === undefined
  && injectedState(ev("D", []), "s1", "k1") === undefined && injectedState(ev("context"), "s1", "k1") === undefined
  && injectedState(ev("remote"), "s1", "k1") === undefined && injectedState(frame({ ev: "ok", session_id: "s1", client_ids: ["k1"], point: "D" }), "s1", "k1") === undefined);

// ── the bridge's own refusal (B2) ──
check("the bridge's unknown_session is a refusal before forwarding", refusedByBridge(new HarnessError("unknown_session", "not attached")));
check("control: invalid_request, internal, a timeout and a transport error are not",
  !refusedByBridge(new HarnessError("invalid_request", "x")) && !refusedByBridge(new HarnessError("internal", "x"))
  && !refusedByBridge(new HarnessError("timeout", "x")) && !refusedByBridge(new Error("EPIPE")));
check("a correlated error reply with unknown_session refuses", (() => { const r = replyState({ ev: "error", code: "unknown_session", message: "m" }); return typeof r === "object" && "refused" in r; })());
check("control: a reply of another kind carrying code unknown_session is unknown, not a refusal",
  ["ok_ish", "soft_interrupt_injected", undefined].every((ev) => { const r = replyState({ ev, code: "unknown_session", message: "m" }); return typeof r === "object" && "unknown" in r; }));

// ── the dispatcher ──
class FakeClient extends EventEmitter {
  readonly requests: Record<string, unknown>[] = [];
  reply: (r: Record<string, unknown>) => Promise<unknown> = () => new Promise(() => {});
  request(r: Record<string, unknown>): Promise<unknown> { this.requests.push(r); return this.reply(r); }
  /** The late-reply observer of the last request, as `withLateReply` holds it after an SDK timeout. */
  late: ((reply: ServerFrame) => void) | undefined;
  disposed = 0;
  /** As a client `registerSteerReplies` never saw: the observer throws before any write. */
  unregistered = false;
}
/** Stands in for `withLateReply`: the fake client has no SDK transport to correlate ids on. */
const fakeLateReply = ((client: FakeClient, write: () => Promise<unknown>, settle: (reply: ServerFrame) => void) => {
  if (client.unregistered) throw new Error("jcode connector: steer client has no request observer");
  let disposed = false;
  const request = write().catch((e: unknown) => {
    if (!disposed && e instanceof HarnessError && e.code === "timeout") client.late = settle;
    throw e;
  });
  return { request, dispose: () => { disposed = true; client.late = undefined; client.disposed++; } };
}) as unknown as Parameters<typeof jcodeSessionSteer>[2];
function rig(own: string | undefined = undefined) {
  const client = new FakeClient();
  const host: JcodeSessionSteerHost = { client: client as unknown as JcodeClient, sessionId: "s1", reconnecting: false, stopping: false, jcodeRelease: "1.11.8" };
  let daemon = own;
  let release: string | undefined = "1.11.8";
  const s = jcodeSessionSteer(host, { reason: () => daemon, release: () => (daemon === undefined ? release : undefined) }, fakeLateReply);
  return { client, host, s, setDaemon: (v: string | undefined) => { daemon = v; }, setRelease: (v: string | undefined) => { release = v; }, timeOut: undefined as (() => void) | undefined };
}
function send(r: ReturnType<typeof rig>, id = "k1") {
  const ctrl = new AbortController();
  let handed = false;
  let answer: SessionSteerSignal | Error | undefined;
  r.s.dispatcher.send({ id, text: "hi" }, () => { handed = true; }, ctrl.signal).then((a) => { answer = a; }, (e: Error) => { answer = e; });
  return { ctrl, handed: () => handed, answer: () => answer };
}

{
  const r = rig();
  check("served on an attached session behind this launch's daemon, reaching a tool boundary", r.s.dispatcher.unsupported() === undefined && r.s.dispatcher.reach?.() === "tool-boundary");
  r.setDaemon("the Jcode daemon 4242 was not started by this launch");
  check("a daemon this launch did not start turns it off and names why", r.s.dispatcher.unsupported()?.includes("not started by this launch") === true);
  r.setDaemon(undefined);
  r.host.reconnecting = true;
  check("a connection being replaced turns it off", r.s.dispatcher.unsupported() === "the Jcode session is not attached");
  r.host.reconnecting = false;
  r.host.jcodeRelease = "0.99.0";
  check("0.99.0 is off even when attached", r.s.dispatcher.unsupported()?.includes("1.0.0 to 1.11.8") === true);
  r.host.jcodeRelease = "1.11.8";
  r.setRelease("1.8.0");
  check("reach follows the daemon's own release, not the launched CLI's", r.s.dispatcher.reach?.() === "next-request");
  r.setRelease("1.11.8");
  let notified = 0;
  r.s.dispatcher.watch?.(() => notified++);
  r.s.changed();
  check("control: back on, and presence is told when the state may have changed", r.s.dispatcher.unsupported() === undefined && notified === 1);
}
{
  const r = rig();
  const a = send(r);
  await flush();
  const req = r.client.requests[0];
  check("one soft_interrupt to the bound session, not urgent, carrying the id as client_id",
    r.client.requests.length === 1 && req?.req === "soft_interrupt" && req.session_id === "s1" && req.content === "hi" && req.urgent === false && req.client_id === "k1", req);
  r.client.emit("event", ev("D", ["k2"]));
  r.client.emit("event", ev("turn_start", ["k1"], "s2"));
  await flush();
  check("an injection for another id or session answers nothing", a.answer() === undefined);
  r.client.emit("event", ev("turn_start"));
  await flush();
  check("control: the idle pickup naming the id answers turn-started, with no changed", (a.answer() as SessionSteerSignal)?.state === "turn-started" && !("changed" in (a.answer() as object)), a.answer());
  check("its listener is gone once answered", r.client.listenerCount("event") === 0);
}
{
  const r = rig();
  let ack!: (v: unknown) => void;
  r.client.reply = () => new Promise((res) => { ack = res; });
  const a = send(r);
  await flush();
  ack({ v: 1, ev: "ok", reply_to: 1 });
  await flush();
  check("the bridge's ok reply marks the hand-over and does not answer", a.handed() && a.answer() === undefined);
  r.client.emit("event", ev("C"));
  await flush();
  check("control: a later injection naming the id answers inserted", (a.answer() as SessionSteerSignal)?.state === "inserted", a.answer());
}
{
  const r = rig();
  r.client.reply = async () => ({ v: 1, ev: "error", code: "unknown_session", message: "this connection is attached to `s0`, not `s1`" });
  const a = send(r);
  await flush();
  check("the bridge's unknown_session reply is a SessionSteerRefused, and nothing is handed over", a.answer() instanceof SessionSteerRefused && !a.handed(), String(a.answer()));
  const o = rig();
  o.client.reply = async () => ({ v: 1, ev: "error", code: "internal", message: "daemon" });
  const b = send(o);
  await flush();
  check("control: any other error reply is not a refusal", b.answer() instanceof Error && !(b.answer() instanceof SessionSteerRefused), String(b.answer()));
}
{
  const r = rig();
  const a = send(r);
  await flush();
  a.ctrl.abort();
  r.client.emit("event", ev("D"));
  await flush();
  check("after the lane stops waiting, a late injection answers nothing and the listener is gone", a.answer() === undefined && r.client.listenerCount("event") === 0);
  r.setDaemon("x");
  const b = send(r);
  await flush();
  check("control: a send while unserved is SessionSteerUnserved before any write", b.answer() instanceof SessionSteerUnserved && r.client.requests.length === 1);
}

// ── the full window past an SDK timeout, and a closed connection (D3) ──
{
  const r = rig();
  r.client.reply = () => Promise.reject(new HarnessError("timeout", "no reply to soft_interrupt within 2000ms"));
  const a = send(r);
  await flush();
  check("an SDK request timeout answers nothing and keeps the listener", a.answer() === undefined && r.client.listenerCount("event") === 1);
  r.client.emit("event", ev("C"));
  await flush();
  check("an injection after the SDK timed out, inside the lane's window, answers inserted", (a.answer() as SessionSteerSignal)?.state === "inserted", a.answer());
  const o = rig();
  o.client.reply = () => Promise.reject(new HarnessError("disconnected", "harness connection closed"));
  const b = send(o);
  await flush();
  check("control: a transport error is an error, not a wait", b.answer() instanceof Error && !(b.answer() instanceof SessionSteerRefused) && o.client.listenerCount("event") === 0, String(b.answer()));
}
{
  const r = rig();
  r.client.reply = async () => ({ v: 1, ev: "accepted", code: "unknown_session", message: "x" });
  const a = send(r);
  await flush();
  check("a non-error reply carrying unknown_session is unknown, not a refusal", a.answer() instanceof Error && !(a.answer() instanceof SessionSteerRefused), String(a.answer()));
}
{
  const r = rig();
  const a = send(r);
  await flush();
  r.client.emit("close");
  await flush();
  check("a connection that closes before any answer is an error, and the listeners go", a.answer() instanceof Error && r.client.listenerCount("event") === 0 && r.client.listenerCount("close") === 0, String(a.answer()));
  const o = rig();
  o.client.reply = async () => ({ v: 1, ev: "ok" });
  const b = send(o);
  await flush();
  o.client.emit("close");
  await flush();
  check("control: after the bridge's ok, a close leaves the hand-over to the lane", b.handed() && b.answer() === undefined && o.client.listenerCount("event") === 0);
}

// ── the request holds the seat busy until the bridge answers it (E2), and steerAs (R2) ──
{
  const r = rig();
  check("the dispatcher says the words show as the owner's own message", r.s.dispatcher.as?.() === "user");
  let ack!: (v: unknown) => void;
  r.client.reply = () => new Promise((res) => { ack = res; });
  const a = send(r);
  await flush();
  a.ctrl.abort();
  await flush();
  check("the lane's abort detaches the listener, and the request still holds the seat", r.client.listenerCount("event") === 0 && r.s.inFlight() === 1);
  let settled: boolean | undefined;
  void r.s.settled(5_000).then((v) => (settled = v));
  await flush();
  check("settled waits while a request is unanswered", settled === undefined);
  ack({ v: 1, ev: "ok" });
  await flush();
  check("control: the bridge's answer releases it", r.s.inFlight() === 0 && settled === true);
}
{
  const r = rig();
  r.client.reply = () => Promise.reject(new HarnessError("timeout", "no reply to soft_interrupt within 2000ms"));
  send(r);
  await flush();
  check("an SDK timeout keeps the request holding the seat", r.s.inFlight() === 1);
  r.s.idle();
  check("control: Jcode reporting the session idle releases it", r.s.inFlight() === 0);
  const o = rig();
  o.client.reply = () => Promise.reject(new HarnessError("timeout", "x"));
  send(o);
  await flush();
  o.client.emit("close");
  check("a closed connection releases it too", o.s.inFlight() === 0);
  const n = rig();
  n.client.reply = () => new Promise(() => {});
  send(n);
  await flush();
  // `settled` unrefs its timer, so a referenced one keeps this process alive across the await.
  const alive = setTimeout(() => {}, 1_000);
  const gaveUp = await n.s.settled(30);
  clearTimeout(alive);
  check("settled gives up at its bound when the bridge never answers", gaveUp === false && n.s.inFlight() === 1);
}

// ── a correlated reply after the SDK's timeout settles the request (J3) ──
{
  const r = rig();
  r.client.reply = () => Promise.reject(new HarnessError("timeout", "no reply to soft_interrupt within 2000ms"));
  const a = send(r);
  await flush();
  check("after an SDK timeout the request still holds the seat, and its late reply is observed", r.s.inFlight() === 1 && r.client.late !== undefined && a.answer() === undefined);
  r.client.late!({ v: 1, ev: "ok", reply_to: 7 } as unknown as ServerFrame);
  await flush();
  check("a late correlated ok hands over and releases the hold", a.handed() && r.s.inFlight() === 0 && a.answer() === undefined);
  r.client.emit("event", ev("D"));
  await flush();
  check("control: a later injection still answers inserted, and the observer ends with the lane", (a.answer() as SessionSteerSignal)?.state === "inserted" && r.client.disposed === 1);
}
{
  const r = rig();
  r.client.reply = () => Promise.reject(new HarnessError("timeout", "x"));
  const a = send(r);
  await flush();
  r.client.late!({ v: 1, ev: "error", code: "unknown_session", message: "not attached", reply_to: 7 } as unknown as ServerFrame);
  await flush();
  check("a late unknown_session releases the hold and refuses", r.s.inFlight() === 0 && a.answer() instanceof SessionSteerRefused);
  const o = rig();
  o.client.reply = () => Promise.reject(new HarnessError("timeout", "x"));
  send(o);
  await flush();
  o.client.emit("event", { v: 1, ev: "ok", reply_to: 99 });
  await flush();
  check("control: a reply frame the observer was not given changes nothing", o.s.inFlight() === 1);
}

// ── an idle report after the write ends the hold, also one before the SDK timeout (V1) ──
{
  const r = rig();
  r.client.reply = () => new Promise((_, rej) => { r.timeOut = () => rej(new HarnessError("timeout", "no reply within 2000ms")); });
  send(r);
  await flush();
  r.s.idle();
  check("idle while the SDK still waits keeps the hold: its reply may still come", r.s.inFlight() === 1);
  let lost: unknown;
  r.host.replyLost = (c) => { lost = c; };
  r.timeOut!();
  await flush();
  check("then the SDK timeout releases it at once, and its connection is marked for replacement (Y2)", r.s.inFlight() === 0 && lost === r.client);
  const o = rig();
  o.client.reply = () => Promise.reject(new HarnessError("timeout", "x"));
  send(o);
  await flush();
  check("control: a timeout with no idle report holds", o.s.inFlight() === 1);
  o.s.idle();
  check("control: the idle report that comes then releases it", o.s.inFlight() === 0);
  const k = rig();
  let kept = true;
  k.host.replyLost = () => { kept = false; };
  k.client.reply = async () => ({ v: 1, ev: "ok" });
  send(k);
  await flush();
  check("control: a request answered normally keeps its connection (Y2)", kept && k.s.inFlight() === 0);
}

// ── the reply observer lives while the lane or the hold needs it (V3, Y1) ──
{
  const r = rig();
  r.client.reply = () => Promise.reject(new HarnessError("timeout", "x"));
  const a = send(r);
  await flush();
  const late = r.client.late;
  r.s.idle();
  check("timeout, then idle: the hold ends and the observer stays while the lane waits", r.s.inFlight() === 0 && r.client.late === late && late !== undefined && r.client.disposed === 0);
  r.client.emit("event", { v: 1, ev: "ok", reply_to: 99 });
  await flush();
  check("control: a reply with another reply_to changes nothing", !a.handed());
  late!({ v: 1, ev: "ok", reply_to: 7 } as unknown as ServerFrame);
  await flush();
  check("a correlated ok inside the deadline then hands over", a.handed());
}
{
  // Y1: the lane expires first, then the SDK times out; the hold still needs the observer.
  const r = rig();
  let timeOut!: () => void;
  r.client.reply = () => new Promise((_, rej) => { timeOut = () => rej(new HarnessError("timeout", "x")); });
  const a = send(r);
  await flush();
  a.ctrl.abort();
  await flush();
  check("the lane expired: the request still holds the seat and no observer was disposed", r.s.inFlight() === 1 && r.client.disposed === 0);
  timeOut();
  await flush();
  check("then the SDK timeout registers the late observer", r.client.late !== undefined);
  r.client.emit("event", { v: 1, ev: "ok", reply_to: 99 });
  check("control: a reply with another reply_to changes nothing", r.s.inFlight() === 1);
  r.client.late!({ v: 1, ev: "ok", reply_to: 7 } as unknown as ServerFrame);
  await flush();
  check("a correlated ok then releases the hold, without handing over to an ended lane", r.s.inFlight() === 0 && !a.handed() && r.client.disposed === 1);
}

// ── a settled steer leaves no listener on its connection (Y7) ──
{
  const r = rig();
  r.client.reply = async () => ({ v: 1, ev: "ok" });
  const before = r.client.listenerCount("close");
  for (let i = 0; i < 12; i++) {
    const a = send(r, `k${i}`);
    await flush();
    a.ctrl.abort();
    await flush();
  }
  check("after 12 sequential steers the client has no extra close listeners", r.client.listenerCount("close") === before && r.s.inFlight() === 0, r.client.listenerCount("close"));
  const t = rig();
  t.client.reply = () => Promise.reject(new HarnessError("timeout", "x"));
  const a = send(t);
  await flush();
  a.ctrl.abort();
  t.s.idle();
  await flush();
  check("a timed-out steer released by idle leaves no close listener either", t.client.listenerCount("close") === 0, t.client.listenerCount("close"));
  const c = rig();
  c.client.reply = () => Promise.reject(new HarnessError("timeout", "x"));
  send(c);
  await flush();
  c.client.emit("close");
  check("control: a close during a held request still releases it", c.s.inFlight() === 0);
}

// ── a steer never keeps a hold it cannot release (V5) ──
{
  const r = rig();
  r.client.unregistered = true;
  const a = send(r);
  await flush();
  check("a client with no request observer is refused unserved, with no write and no hold",
    a.answer() instanceof SessionSteerUnserved && r.client.requests.length === 0 && r.s.inFlight() === 0 && r.client.listenerCount("event") === 0, String(a.answer()));
}

// ── writing a steer shows the seat busy (J2) ──
{
  const r = rig();
  let changes = 0;
  r.s.onChange(() => changes++);
  let ack!: (v: unknown) => void;
  r.client.reply = () => new Promise((res) => { ack = res; });
  send(r);
  await flush();
  check("a steer written tells presence at once", changes === 1 && r.s.inFlight() === 1);
  ack({ v: 1, ev: "ok" });
  await flush();
  check("control: its settlement tells presence again", changes === 2 && r.s.inFlight() === 0);
}

// ── every stop waits at most 1 s (J4) ──
{
  check("every stop waits at most 1 s for in-flight steers", SESSION_STEER_STOP_MS === 1_000);
  const r = rig();
  r.client.reply = () => new Promise(() => {});
  send(r);
  await flush();
  const alive = setTimeout(() => {}, 3_000);
  const began = performance.now();
  const ok = await r.s.settled(SESSION_STEER_STOP_MS);
  clearTimeout(alive);
  const took = performance.now() - began;
  check("a stop with a steer that never answers goes on within 1.5 s", ok === false && took < 1_500, took);
}

// ── a stopping seat (D4) ──
{
  const r = rig();
  check("control: a running seat holds nothing", r.s.dispatcher.refuseNow?.() === undefined);
  r.host.stopping = true;
  check("a stopping seat refuses before dispatch", r.s.dispatcher.refuseNow?.() === "the Jcode seat is stopping");
}

// ── the daemon on the bridge's socket, on real processes (D2) ──
if (process.platform === "linux") {
  const home = mkdtempSync(join(tmpdir(), "jcss-"));
  const spawned: ChildProcess[] = [];
  const child = (env: Record<string, string>, socket?: string, share = false): ChildProcess => {
    const at = JSON.stringify(socket);
    // A killed listener leaves its socket file behind, so a new one removes it first. With `share`,
    // the listener starts a child in its own process group that inherits the listening fd.
    const handOn = share
      ? `.on("listening", function () { require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: ["ignore", "ignore", "ignore", this._handle.fd] }); })`
      : "";
    const code = socket ? `require("node:fs").rmSync(${at}, { force: true }); require("node:net").createServer().listen(${at})${handOn}; setInterval(() => {}, 1000)` : "setInterval(() => {}, 1000)";
    const c = spawn(process.execPath, ["-e", code], { env: { ...process.env, ...env }, stdio: "ignore", detached: share });
    spawned.push(c);
    return c;
  };
  const listening = async (socket: string, after = 0) => {
    for (let i = 0; i < 200; i++) {
      try { const st = statSync(socket); if (st.isSocket() && st.ino !== after) return; } catch { /* not yet */ }
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const inode = (socket: string) => { try { return statSync(socket).ino; } catch { return 0; } };
  const stop = async (c: ChildProcess) => {
    // A shared listener leads its own group, so its fd-holding child goes with it.
    try { process.kill(-c.pid!, "SIGKILL"); } catch { /* not a group leader */ }
    c.kill("SIGKILL");
    if (c.exitCode === null && c.signalCode === null) await new Promise((r) => c.once("exit", r));
  };
  try {
    const bound = launchIdentityEnv();
    const socket = join(home, "jcode.sock");
    const other = join(home, "other.sock");
    const bridge = child({ [bound.key]: bound.value });
    const bridgeId = captureProcessIdentity(bridge.pid!);
    let releaseReads = 0;
    let served = "1.11.8";
    const check1 = () => jcodeDaemonCheck({ socket, bridge: bridgeId, identity: bound.value, readRelease: async () => { releaseReads++; return served; } });

    // Case 1: the socket peer with the token serves.
    const ours = child({ [bound.key]: bound.value }, socket);
    await listening(socket);
    const good = check1();
    check("before its release is read, the peer does not serve yet", good.reason()?.includes("not read yet") === true);
    await good.prime(2_000);
    check("the process listening on the bridge's socket with this launch's token serves", good.reason() === undefined && good.release() === "1.11.8", good.reason());
    good.reason();
    good.reason();
    check("its release is read once, cached by the process", releaseReads === 1, releaseReads);

    // Case 3: an unrelated foreign live pid in the registry does not refuse a good peer.
    const stranger = child({});
    writeFileSync(join(home, "servers.json"), JSON.stringify({ a: { socket: other, pid: stranger.pid } }));
    check("an unrelated foreign live pid in servers.json does not refuse the good peer", good.reason() === undefined, good.reason());

    // Case 4: a peer whose executable reports a release outside the list refuses.
    served = "1.12.0";
    const newer = check1();
    await newer.prime(2_000);
    check("a peer whose own executable reports 1.12.0 refuses, naming it", newer.reason()?.includes("runs 1.12.0") === true, newer.reason());
    served = "1.11.8";
    await stop(ours);

    // Case 2: an unrelated token-bearing process on another socket does not make a foreign peer pass.
    const decoy = child({ [bound.key]: bound.value }, other);
    await listening(other);
    writeFileSync(join(home, "servers.json"), JSON.stringify({ a: { socket: other, pid: decoy.pid } }));
    const stale = inode(socket);
    const foreign = child({}, socket);
    await listening(socket, stale);
    const fc = check1();
    await fc.prime(2_000);
    check("a foreign peer on the bridge's socket refuses, though a token-bearing entry for another socket exists",
      fc.reason() === `the Jcode daemon ${foreign.pid} on the bridge's socket was not started by this launch`, fc.reason());
    await stop(foreign);

    // J1 control: two processes holding one listening socket refuse as more than one holder. The
    // listener hands its listening fd to a child it starts, so both hold the same socket.
    const left = inode(socket);
    const shared = child({ [bound.key]: bound.value }, socket, true);
    await listening(socket, left);
    await new Promise((r) => setTimeout(r, 300));
    const twice = check1();
    check("a second process holding the same listening socket refuses as more than one holder",
      twice.reason()?.startsWith("more than one process holds the Jcode daemon socket") === true, twice.reason());
    await stop(shared);
    check("nothing listening on the socket refuses", check1().reason() === "nothing listens on the Jcode daemon socket the bridge connects to", check1().reason());
    await stop(bridge);
    check("a bridge that is gone turns it off", check1().reason() === "the Jcode bridge this launch started is gone");
  } finally {
    for (const c of spawned) { try { process.kill(-c.pid!, "SIGKILL"); } catch { /* not a group leader */ } c.kill("SIGKILL"); }
    rmSync(home, { recursive: true, force: true });
  }
} else {
  console.log("  - the socket-peer cases need Linux; skipped on", process.platform);
}

// ── the daemon check never throws (D2) ──
{
  const self = captureProcessIdentity(process.pid);
  const base: DaemonPeerProbe = {
    unixTable: () => "Num RefCount Protocol Flags Type St Inode Path\n0000: 00000002 00000000 00010000 0001 01 4242 /run/x/jcode.sock\n",
    pids: () => [{ pid: 7 }],
    fds: () => [],
    realpath: (p) => p,
    start: () => "1",
    exe: () => "/bin/jcode",
  };
  const c = jcodeDaemonCheck({ socket: "/run/x/jcode.sock", bridge: self, identity: "t", probe: base, platform: "linux", readRelease: async () => "1.11.8" });
  let reason: string | undefined;
  let threw = false;
  try { reason = c.reason(); } catch { threw = true; }
  check("a malformed pid returns a reason and does not throw", !threw && reason?.includes("malformed pid") === true, reason);
  const broken = jcodeDaemonCheck({ socket: "/run/x/jcode.sock", bridge: self, identity: "t", probe: { ...base, unixTable: () => { throw new Error("EACCES"); } }, platform: "linux" });
  check("an unreadable socket table returns a reason", broken.reason()?.includes("cannot be identified: EACCES") === true, broken.reason());
  const ok = jcodeDaemonCheck({ socket: "/run/x/jcode.sock", bridge: self, identity: "t", probe: { ...base, pids: () => [] }, platform: "linux" });
  check("control: a well-formed table with no holder is a plain reason", ok.reason() === "no process the connector can read holds the Jcode daemon socket", ok.reason());
  const mac = jcodeDaemonCheck({ socket: "/run/x/jcode.sock", bridge: self, identity: "t", probe: base, platform: "darwin" });
  check("off on a platform where the connector cannot find the peer, naming why", mac.reason()?.includes("on Linux only") === true, mac.reason());
}

finish();
