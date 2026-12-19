/**
 * Jcode `session-steer` against a fake Harness client and real child processes, each cell with its
 * control: the release fence, the own-daemon check, an id-bearing `soft_interrupt`, the disjoint
 * `turn-started` and `inserted` signals for the bound session, `handed-over` only on the bridge's
 * reply, and the bridge's own refusal told apart from everything else. No Jcode.
 *
 * Run: tsx extensions/connector-jcode/smoke/session-steer.smoke.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HarnessError, type JcodeClient, type ServerFrame } from "@1jehuang/jcode-sdk";
import { SessionSteerRefused, type SessionSteerSignal } from "@cotal-ai/connector-core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { captureProcessIdentity, foreignDaemon, launchIdentityEnv } from "../src/private-lifecycle.js";
import { injectedState, jcodeSessionSteer, jcodeSteerReach, refusedByBridge, type JcodeSessionSteerHost } from "../src/session-steer.js";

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

// ── the dispatcher ──
class FakeClient extends EventEmitter {
  readonly requests: Record<string, unknown>[] = [];
  reply: (r: Record<string, unknown>) => Promise<unknown> = () => new Promise(() => {});
  request(r: Record<string, unknown>): Promise<unknown> { this.requests.push(r); return this.reply(r); }
}
function rig(own: string | undefined = undefined) {
  const client = new FakeClient();
  const host: JcodeSessionSteerHost = { client: client as unknown as JcodeClient, sessionId: "s1", reconnecting: false, jcodeRelease: "1.11.8" };
  let daemon = own;
  const s = jcodeSessionSteer(host, () => daemon);
  return { client, host, s, setDaemon: (v: string | undefined) => { daemon = v; } };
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
  check("control: a send while unserved is refused before any write", b.answer() instanceof SessionSteerRefused && r.client.requests.length === 1);
}

// ── the own-daemon check on real processes (D5, lead note 2) ──
{
  const home = mkdtempSync(join(tmpdir(), "jcss-"));
  const spawned: ChildProcess[] = [];
  const child = (env: Record<string, string>): ChildProcess => {
    const c = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { ...process.env, ...env }, stdio: "ignore" });
    spawned.push(c);
    return c;
  };
  try {
    const bound = launchIdentityEnv();
    const bridge = child({ [bound.key]: bound.value });
    const ours = child({ [bound.key]: bound.value });
    const foreign = child({});
    await new Promise((r) => setTimeout(r, 300));
    const bridgeId = captureProcessIdentity(bridge.pid!);
    const registry = (pid: number) => writeFileSync(join(home, "servers.json"), JSON.stringify({ a: { socket: join(home, "run", "jcode.sock"), pid } }));
    check("no registry: not this launch's daemon", foreignDaemon(home, bridgeId, bound.value)?.includes("records no running daemon") === true);
    registry(foreign.pid!);
    check("a recorded daemon without this launch's identity is refused by pid", foreignDaemon(home, bridgeId, bound.value) === `the Jcode daemon ${foreign.pid} was not started by this launch`);
    registry(ours.pid!);
    check("control: the recorded daemon carries this launch's identity", foreignDaemon(home, bridgeId, bound.value) === undefined);
    check("another launch's identity does not match it", foreignDaemon(home, bridgeId, launchIdentityEnv().value)?.includes("not started by this launch") === true);
    bridge.kill("SIGKILL");
    await new Promise((r) => bridge.once("exit", r));
    check("a bridge that is gone turns it off", foreignDaemon(home, bridgeId, bound.value) === "the Jcode bridge this launch started is gone");
  } finally {
    for (const c of spawned) c.kill("SIGKILL");
    rmSync(home, { recursive: true, force: true });
  }
}

finish();
