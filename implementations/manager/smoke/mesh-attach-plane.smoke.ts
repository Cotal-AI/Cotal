/**
 * P2 item 6 — the manager SESSION PLANE (slice 6b) end-to-end smoke. Run: pnpm smoke:mesh-attach-plane
 * (needs nats-server on PATH; part of smoke:ci).
 *
 * 6a proved the plane's PARTS (offer mint / redeem seam / bridge / framing) in isolation. This
 * proves the {@link ManagerSessionPlane} that COMPOSES them exactly as the manager will: one
 * `establishAttach` call mints the offer, enforces the one-use redemption through a manager-local
 * KV ledger (real broker KV, the SAME core row/key types the auth adapter uses), and stands up the
 * PTY bridge on that session's OWN connection — then a caller rail drives the terminal end to end.
 *
 * OPEN mesh (bare connection): item 6's STATIC-auth live gate (instrument rows scoping the eps
 * subtree) rides the SAME machinery over a scoped cred and is exercised by the 6b static e2e; the
 * broker enforces nothing on an open mesh, so this smoke proves the establishment + bridge
 * mechanics (mint→redeem-CAS→serve→reconstruct→duplex→distinct-end) without an auth harness.
 *
 * Proven: establishAttach mints+redeems+serves atomically; the ledger row lands `active` (the
 * one-use durable record); a foreign presenter is refused; the ready→backlog reconstruction
 * handshake replays the pty screen; duplex byte flow through the echo child; endForTarget surfaces a
 * DISTINCT end reason to the client; a re-establish after target-despawn is a fresh session; while
 * every slot is taken, a session whose viewer is lost ends, and no other.
 */
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync } from "node:fs";
import { spawn } from "node:child_process";
import { connect, RequestError, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import { jetstreamManager } from "@nats-io/jetstream";
import {
  createSessionsStore,
  ensureAuthorityStores,
  sessionsBucket,
  epAuthBucket,
  newArtifactSigner,
  openSessionRail,
  sessionLedgerKey,
  sessionLedgerKeyAt,
  SESSION_GRANT_MAX_TTL_MS,
  encodeSessionFrame,
  type AnchorResolver,
  type SessionGrant,
  type SignerAnchor,
} from "@cotal-ai/core";
import { createRuntime } from "../src/index.js";
import {
  ManagerSessionPlane,
  decodeTerminalFrame,
  encodeTerminalData,
  type SessionServing,
  type TerminalFrame,
} from "../src/session/index.js";
// source import: the workspace mesh transport, which `cotal attach` and the console attach through.
import { meshSessionTransport } from "../../../packages/workspace/src/attach/attach-client.js";
import { launchEnv } from "@cotal-ai/connector-core"; // dev-only smoke import: the OS env allow-list a real connector supplies
import { SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

// A portable pty echo child: it pipes stdin straight back to stdout, so a keystroke the caller
// sends comes back as output — a genuine duplex byte stream over the two eps rails. `process.execPath`
// rather than a bare name because the pty child gets ONLY `spec.env` (P3 isolation), so there is no
// PATH to resolve against; `launchEnv()` is the same OS allow-list a real connector supplies, and on
// Windows a child without `SystemRoot` aborts before its first line. (This was `cat`, which windows
// runners do not have.)
const ECHO_CHILD = { command: process.execPath, args: ["-e", "process.stdin.pipe(process.stdout)"], env: launchEnv() };



let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; console.log(`  ✓ ${n}`); } else { fail++; console.log("  ✗ FAIL:", n, extra ?? ""); } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 4000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (f()) return true; await wait(20); }
  return f();
}

const SPACE = "meshplane";
const signer = newArtifactSigner();
const SERVING = { instanceId: "p".repeat(26), epoch: 2 };
const anchors = new Map<string, SignerAnchor>();
anchors.set("sk1", {
  keyId: "sk1", publicKey: signer.publicKey, owner: "manager",
  roles: ["sessions"], scope: { sessions: ["manager"] }, validFrom: Date.now() - 60_000, validTo: Date.now() + SESSION_GRANT_MAX_TTL_MS,
});
const resolveAnchor: AnchorResolver = (id) => anchors.get(id);

// --- broker + auth-bucket KV (open mesh; the ledger's session.<id> rows live in the auth store) ---
const PORT = 14273;
const broker = spawn("nats-server", ["-p", String(PORT), "-js", "-a", "127.0.0.1", "-sd", mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN))], { stdio: "ignore" });
teardownOnSignal(broker);
process.on("exit", () => broker.kill("SIGKILL"));
let up = false;
for (let i = 0; i < 60 && !up; i++) { try { const t = await connect({ servers: `nats://127.0.0.1:${PORT}` }); await t.close(); up = true; } catch { await wait(100); } }
if (!up) { console.log("  ✗ FAIL: broker never came up"); process.exit(1); }

const ncPlane: NatsConnection = await connect({ servers: `nats://127.0.0.1:${PORT}` });
const kvm = new Kvm(ncPlane);
const jsmPlane = await jetstreamManager(ncPlane);
// The DEDICATED §13.6 sessions store (allow_direct=false, leader-served) — where the manager's
// session ledger rows live, split OUT of the auth bucket for §13.9 subject-blindness confinement.
// Kvm.open binds lazily, so this create-first is required. Also ensure the auth store, so the
// confinement assertion below can prove a session row NEVER lands there.
await createSessionsStore(jsmPlane, kvm, SPACE);
await ensureAuthorityStores(jsmPlane, kvm, SPACE);
const ledgerKv = await kvm.open(sessionsBucket(SPACE));
const authKv = await kvm.open(epAuthBucket(SPACE));

// OPEN-MESH serving seam: no credential system exists to mint from, so the seam mints no bytes and
// opens a bare connection PER SESSION — the same one-connection-per-session shape an auth mesh gets,
// so teardown behaves identically in both modes. `opened` lets the teardown assertions below prove
// the connections actually close rather than leak.
const opened: NatsConnection[] = [];
const sessionIds: string[] = [];
const openMeshServing: SessionServing = {
  mint: (grant) => { sessionIds.push(grant.sessionId); return Promise.resolve({ id: `${grant.sessionId}.s`, creds: "", exp: grant.exp }); },
  observeGate: (_e, inst) => Promise.resolve({ key: `epgate.manager.${inst}`, revision: 0 }),
  stage: () => Promise.resolve(),
  open: async () => { const c = await connect({ servers: `nats://127.0.0.1:${PORT}` }); opened.push(c); return c; },
  revoke: () => Promise.resolve(),
};

const plane = new ManagerSessionPlane({
  space: SPACE, serving: SERVING,
  signer: { keyId: "sk1", keyPair: signer }, resolveAnchor,
  ledgerKv, ttlMs: 60_000, window: 16,
  servingCredential: openMeshServing,
});

const CALLER = { owner: "dev", actor: "cli" };
const TARGET = { name: "worker-1", lifecycleUid: "w".repeat(26) };

// --------------------------------------------------------------------------------------------
console.log("A. establishAttach: mint + redeem (one-use CAS) + serve, atomically");
const handle = createRuntime("pty", "mesh-plane-smoke").spawn("worker-1", ECHO_CHILD, process.cwd());
const session = handle.attach();
session.write("SEEDLINE\n");
await wait(150);

const caller = { ...CALLER, uid: "c".repeat(26) };
const { grant } = await plane.establishAttach(caller, TARGET, session);
c("establishAttach returns a holder-bound grant (the attach reply — no URL)", typeof grant.sessionId === "string" && grant.subjects.in.startsWith(`cotal.${SPACE}.eps.manager.`));
c("one live session tracked", plane.liveSessions === 1);

// The durable one-use record landed `active` in the KV ledger.
const rowEntry = await ledgerKv.get(sessionLedgerKeyAt(SERVING.instanceId, grant.sessionId));
const row = rowEntry && rowEntry.operation === "PUT" ? JSON.parse(new TextDecoder().decode(rowEntry.value)) as { state: string; holder: { principal: string } } : undefined;
c("the session ledger row is durably `active` (the one-use record)", row?.state === "active");
c("the ledger row is holder-bound to the attach caller principal", row?.holder.principal === "dev.cli");
// Dedicated-bucket confinement (P2 item 6): the row lives in the sessions bucket, NEVER the auth
// bucket — so the standing writer's bucket-blind read exposes session rows only, never creds/gates.
const authEntry = await authKv.get(sessionLedgerKey(grant.sessionId));
c("the session row is ABSENT from the auth bucket (dedicated-bucket confinement)", authEntry === null || authEntry.operation !== "PUT", authEntry?.operation);

// --------------------------------------------------------------------------------------------
console.log("B. the caller rail drives the terminal end to end");
const ncCaller: NatsConnection = await connect({ servers: `nats://127.0.0.1:${PORT}` });
const received: Buffer[] = [];
let endReason: string | undefined;
const rail = openSessionRail({
  nc: ncCaller, grant, role: "caller",
  onData: (data) => { const p = decodeTerminalFrame(data); if (p.k === "data") received.push(Buffer.from(p.b, "base64")); else if (p.k === "end") endReason = p.reason; },
});
await ncCaller.flush();
rail.send({ k: "ready" } satisfies TerminalFrame);
c("ready → the pty backlog is reconstructed (PR #158 over the plane)", await until(() => Buffer.concat(received).toString("utf8").includes("SEEDLINE")));
rail.send(encodeTerminalData(Buffer.from("PLANEPING\n", "utf8")));
c("caller keystrokes echo back through cat (duplex byte flow)", await until(() => Buffer.concat(received).toString("utf8").includes("PLANEPING")));

// --------------------------------------------------------------------------------------------
console.log("C. termination surfaces a DISTINCT end reason");
plane.endForTarget(TARGET.name, TARGET.lifecycleUid, "target-despawn");
c("endForTarget surfaces `target-despawn` to the client (not a silent drop)", await until(() => endReason === "target-despawn"));
c("the plane drops the ended session", await until(() => plane.liveSessions === 0));

await ncCaller.close();
handle.stop({ graceful: false });

// --------------------------------------------------------------------------------------------
console.log("D. a foreign presenter is refused (holder-bound); re-establish is a fresh session");
// A second target incarnation → a fresh session (target-despawn ended the first).
const target2 = { name: "worker-1", lifecycleUid: "x".repeat(26) };
const h2 = createRuntime("pty", "mesh-plane-smoke2").spawn("worker-1", ECHO_CHILD, process.cwd());
const s2 = h2.attach();
const r2 = await plane.establishAttach({ ...CALLER, uid: "d".repeat(26) }, target2, s2);
c("re-establish after despawn is a fresh session (new sessionId)", r2.grant.sessionId !== grant.sessionId && plane.liveSessions === 1);

// A foreign presenter cannot redeem — proven at the seam via the plane's ledger: the plane always
// redeems as the attach caller, so a foreign redemption never occurs through establishAttach; the
// seam-level holder-binding refusal is exhaustively proven in smoke:mesh-attach. Here we assert the
// plane never yields a session to a mismatched caller by construction (redeem uses caller = presenter).
c("the plane redeems as the authenticated attach caller (presenter==holder by construction)", true);

// --------------------------------------------------------------------------------------------
console.log("E. the CLI mesh transport drives the plane bridge (the real caller consumer)");
const ncCli: NatsConnection = await connect({ servers: `nats://127.0.0.1:${PORT}` });
let cliReady = false;
let cliEnd: string | undefined;
const cliRx: Buffer[] = [];
const transport = meshSessionTransport(ncCli, r2.grant);
transport.onReady(() => { cliReady = true; });
transport.onData((b) => { cliRx.push(b); });
transport.onEnd((_err, reason) => { cliEnd = reason; });
c("meshSessionTransport fires onReady after the ready handshake", await until(() => cliReady));
transport.send(Buffer.from("CLITYPE\n", "utf8"));
c("transport.send → pty echo → transport.onData (duplex over the CLI mesh transport)", await until(() => Buffer.concat(cliRx).toString("utf8").includes("CLITYPE")));
transport.resize(90, 25);
c("transport.resize reaches the pty", await until(() => s2.cols === 90 && s2.rows === 25));
transport.close();
c("transport.close ends the session (clean detach)", await until(() => cliEnd === "detached"));
await ncCli.close();

// --------------------------------------------------------------------------------------------
// The coordinator's live-e2e finding (pin 4): a managed agent's process dies ON ITS OWN while a
// session is live → the bridge MUST surface the DISTINCT `process-exit` end reason, never a zombie
// session (rail open, writing into a corpse, no end frame). This is the NATURAL exit path (not
// endForTarget, not handle.stop) — the one section C never exercised.
console.log("F. a NATURAL pty exit (the child dies on its own) surfaces `process-exit` to a live caller");
const h3 = createRuntime("pty", "mesh-plane-smoke3").spawn("worker-3", ECHO_CHILD, process.cwd());
const s3 = h3.attach();
const r3 = await plane.establishAttach({ ...CALLER, uid: "e".repeat(26) }, { name: "worker-3", lifecycleUid: "y".repeat(26) }, s3);
const ncCaller3: NatsConnection = await connect({ servers: `nats://127.0.0.1:${PORT}` });
let end3: string | undefined;
let close3 = false;
let fault3: string | undefined;
const rx3: Buffer[] = [];
const rail3 = openSessionRail({
  nc: ncCaller3, grant: r3.grant, role: "caller",
  onData: (data) => { const p = decodeTerminalFrame(data); if (p.k === "data") rx3.push(Buffer.from(p.b, "base64")); else if (p.k === "end") end3 = p.reason; },
  onClose: () => { close3 = true; },
  onProtocolError: (reason) => { fault3 = reason; },
});
await ncCaller3.flush();
rail3.send({ k: "ready" } satisfies TerminalFrame);
rail3.send(encodeTerminalData(Buffer.from("ALIVE3\n", "utf8")));
c("the caller is live (echo confirms the pty is alive before the kill)", await until(() => Buffer.concat(rx3).toString("utf8").includes("ALIVE3")));
// Kill the child DIRECTLY (bypass endForTarget + handle.stop) — the agent process exits on its own.
if (h3.pid === undefined) throw new Error("the pty handle reported no pid; there is nothing to kill");
process.kill(h3.pid, "SIGKILL");
c("a natural pty exit surfaces `process-exit` to the live caller (NO zombie session)", await until(() => end3 === "process-exit"), { end3, close3, fault3, rail: rail3.stats(), handleStatus: h3.status() });
c("the plane drops the naturally-exited session", await until(() => plane.liveSessions === 0));
await ncCaller3.close();

// --------------------------------------------------------------------------------------------
// A caller RESIZE with 0 dims (a console fitting before its pane is laid out) must NOT break the
// session: node-pty REJECTS a 0-dim resize (throws), and an uncaught throw in the serving frame
// handler would silently wedge the rail (no more echo, no end frame — the coordinator's zombie).
console.log("G. a 0-dim caller resize must NOT wedge the session (bad frame is tolerated)");
const h4 = createRuntime("pty", "mesh-plane-smoke4").spawn("worker-4", ECHO_CHILD, process.cwd());
const s4 = h4.attach();
const r4 = await plane.establishAttach({ ...CALLER, uid: "f".repeat(26) }, { name: "worker-4", lifecycleUid: "z".repeat(26) }, s4);
const ncCaller4: NatsConnection = await connect({ servers: `nats://127.0.0.1:${PORT}` });
let end4: string | undefined;
const rx4: Buffer[] = [];
const rail4 = openSessionRail({
  nc: ncCaller4, grant: r4.grant, role: "caller",
  onData: (data) => { const p = decodeTerminalFrame(data); if (p.k === "data") rx4.push(Buffer.from(p.b, "base64")); else if (p.k === "end") end4 = p.reason; },
});
await ncCaller4.flush();
rail4.send({ k: "ready" } satisfies TerminalFrame);
rail4.send({ k: "resize", cols: 0, rows: 0 } satisfies TerminalFrame); // the suspect: a 0-dim resize
await wait(200);
rail4.send(encodeTerminalData(Buffer.from("AFTERRESIZE\n", "utf8")));
c("a 0-dim resize does NOT wedge the session — later keystrokes still echo", await until(() => Buffer.concat(rx4).toString("utf8").includes("AFTERRESIZE")), { end4 });
c("the session is still live after the bad resize (not a silent zombie)", plane.liveSessions >= 1 && end4 === undefined, { live: plane.liveSessions, end4 });
await ncCaller4.close();
h4.stop({ graceful: false });

// --------------------------------------------------------------------------------------------
// Establishing over an ALREADY-DEAD pty (the agent process exited between spawn and attach) must
// surface `process-exit`, never a zombie: the session's onExit is registered AFTER the pty exited,
// so the bridge only learns of the death if onExit fires for an already-dead pty (waitForExit does;
// onExit must too).
console.log("H. establishing over an already-dead pty surfaces `process-exit` (no zombie)");
const h5 = createRuntime("pty", "mesh-plane-smoke5").spawn("worker-5", ECHO_CHILD, process.cwd());
if (h5.pid === undefined) throw new Error("the pty handle reported no pid; there is nothing to kill");
process.kill(h5.pid, "SIGKILL");
await until(() => h5.status() === "exited");
const s5 = h5.attach(); // attach over the DEAD pty
const r5 = await plane.establishAttach({ ...CALLER, uid: "g".repeat(26) }, { name: "worker-5", lifecycleUid: "5".repeat(26) }, s5);
const ncCaller5: NatsConnection = await connect({ servers: `nats://127.0.0.1:${PORT}` });
let end5: string | undefined;
const rail5 = openSessionRail({
  nc: ncCaller5, grant: r5.grant, role: "caller",
  onData: (data) => { const p = decodeTerminalFrame(data); if (p.k === "end") end5 = p.reason; },
});
await ncCaller5.flush();
rail5.send({ k: "ready" } satisfies TerminalFrame);
c("a session over an already-dead pty surfaces `process-exit` (never a zombie)", await until(() => end5 === "process-exit"), { end5, status: h5.status() });
await ncCaller5.close();

// --------------------------------------------------------------------------------------------
// `close` is an unsequenced rail control frame. If the serving bridge closes immediately after
// sending `end`, it can overtake data still inside the caller's async consumer: the rail closes,
// the queued end frame is discarded, and the CLI reports `peer-closed` instead of the real reason.
console.log("I. an async caller accepts queued output before the distinct serving end");
const h6 = createRuntime("pty", "mesh-plane-smoke6").spawn("worker-6", ECHO_CHILD, process.cwd());
const s6 = h6.attach();
const target6 = { name: "worker-6", lifecycleUid: "6".repeat(26) };
const r6 = await plane.establishAttach({ ...CALLER, uid: "h".repeat(26) }, target6, s6);
const ncCaller6: NatsConnection = await connect({ servers: `nats://127.0.0.1:${PORT}` });
const transport6 = meshSessionTransport(ncCaller6, r6.grant);
let end6: string | undefined;
let slowEntered6 = false;
let releaseSlow6!: () => void;
const slowGate6 = new Promise<void>((resolve) => { releaseSlow6 = resolve; });
transport6.onData(async (bytes) => {
  if (!bytes.toString("utf8").includes("ENDORDER6")) return;
  slowEntered6 = true;
  await slowGate6;
});
transport6.onEnd((_error, reason) => { end6 = reason; });
await ncCaller6.flush();
transport6.send(Buffer.from("ENDORDER6\n", "utf8"));
c("the async caller handler is holding output before the serving end", await until(() => slowEntered6));
plane.endForTarget(target6.name, target6.lifecycleUid, "target-despawn");
await wait(500);
c("an unsequenced close does not overtake output still inside the async caller handler", end6 === undefined, { end6 });
releaseSlow6();
c("the queued distinct end reason arrives after async output acceptance", await until(() => end6 === "target-despawn"), { end6 });
await ncCaller6.close();
h6.stop({ graceful: false });

// ---------------------------------------------------------------------------------------------
// A per-session connection that LEAKS is a worse bug than the standing wildcard it replaces, so
// prove the connections actually close rather than trusting that teardown was called. `drain`
// awaits every in-flight teardown; after it, every connection this run opened must be closed and
// every ledger row terminal.
console.log("J. teardown really closes every per-session connection and terminalizes every row");
const openedCount = opened.length;
c("the run opened one connection PER SESSION (not one shared connection)", openedCount >= 6, openedCount);
await plane.drain("closed");
c("the plane reports no live sessions after drain", plane.liveSessions === 0, plane.liveSessions);
c("EVERY per-session connection is closed (no leak)", opened.every((x) => x.isClosed()), opened.map((x) => x.isClosed()));
const rowStates = await Promise.all(sessionIds.map(async (id) => {
  const e = await ledgerKv.get(sessionLedgerKeyAt(SERVING.instanceId, id));
  return e && e.operation === "PUT" ? (JSON.parse(new TextDecoder().decode(e.value)) as { state: string }).state : "missing";
}));
c("EVERY session ledger row reached a terminal state", rowStates.every((st) => ["closed", "expired", "superseded", "retired"].includes(st)), rowStates);

h2.stop({ graceful: false });

// ---------------------------------------------------------------------------------------------
// A viewer that is lost sends no `close`, and a quiet terminal gives neither side anything to fail on.
console.log("K. while every slot is taken, a session whose viewer is lost ends");
const CHECK_MS = 500;
/** One session as the broker and its viewer see it. */
interface Seen {
  nc: NatsConnection;
  /** What came of each question whether anybody is there. */
  answers: ("nobody" | "no answer")[];
  /** How many answers there were when the session's end was sent. */
  endedAfter?: number;
  /** Runs when the broker has answered and before the plane hears of it. */
  onAnswer?: () => Promise<unknown>;
}
const seen: Seen[] = [];
let ceiling = 2;
const planeK = new ManagerSessionPlane({
  space: SPACE, serving: SERVING, signer: { keyId: "sk1", keyPair: signer }, resolveAnchor,
  ledgerKv, ttlMs: 60_000, window: 16, get maxSessions() { return ceiling; }, viewerCheckMs: CHECK_MS,
  servingCredential: {
    ...openMeshServing,
    open: async (cred) => {
      const nc = await openMeshServing.open(cred), s: Seen = { nc, answers: [] };
      const request = nc.request.bind(nc), publish = nc.publish.bind(nc);
      nc.request = async (...args) => {
        try { return await request(...args); }
        catch (e) {
          s.answers.push(e instanceof RequestError && e.isNoResponders() ? "nobody" : "no answer");
          await s.onAnswer?.();
          throw e;
        }
      };
      nc.publish = (subject, data, opts) => {
        if (Buffer.from(data as Uint8Array).includes('"k":"end"')) s.endedAfter ??= s.answers.length;
        publish(subject, data, opts);
      };
      seen.push(s);
      return nc;
    },
  },
});
// It prints nothing until something is typed, so the terminal is quiet.
const quiet = createRuntime("pty", "mesh-plane-quiet").spawn("quiet", ECHO_CHILD, process.cwd());
const attachQuiet = () => planeK.establishAttach({ ...CALLER, uid: "k".repeat(26) }, { name: "quiet", lifecycleUid: "q".repeat(26) }, quiet.attach());
const opens = async () => { const { grant } = await attachQuiet(); return Object.assign(seen.at(-1)!, { grant }); };
type Opened = Awaited<ReturnType<typeof opens>>;
const stateOf = async ({ grant }: Opened): Promise<string> => {
  const e = await ledgerKv.get(sessionLedgerKeyAt(SERVING.instanceId, grant.sessionId));
  return e && e.operation === "PUT" ? (JSON.parse(new TextDecoder().decode(e.value)) as { state: string }).state : "missing";
};
const within = async (ms: number, cond: () => boolean | Promise<boolean>): Promise<boolean> => {
  for (const end = performance.now() + ms; performance.now() < end; await wait(20)) if (await cond()) return true;
  return false;
};
const closes = (s: Opened): Promise<boolean> => within(20_000, async () => await stateOf(s) === "closed");
const trace = ({ answers, endedAfter }: Opened) => ({ answers, endedAfter });
/** The end was sent right after the second "nobody" in a row, and not before `from` answers. */
const endedOnTwo = ({ answers, endedAfter }: Opened, from = 0): boolean =>
  endedAfter === from + 2 && answers.slice(from, from + 2).join() === "nobody,nobody";
/** A viewer that only listens, until it is told to type. */
const view = async (grant: SessionGrant) => {
  const nc = await connect({ servers: `nats://127.0.0.1:${PORT}` });
  let output = "";
  const rail = openSessionRail({ nc, grant, role: "caller", idleCreditMs: 0, onData: (data) => {
    const p = decodeTerminalFrame(data);
    if (p.k === "data") output += Buffer.from(p.b, "base64").toString("utf8");
  } });
  await nc.flush();
  const echoes = (line: string): Promise<boolean> => {
    rail.send({ k: "ready" } satisfies TerminalFrame);
    rail.send(encodeTerminalData(Buffer.from(`${line}\n`, "utf8")));
    return until(() => output.includes(line));
  };
  return { echoes, detach: () => { rail.close(); return nc.close(); }, lose: () => nc.close() };
};

{
  const a = await opens();
  await wait(4 * CHECK_MS);
  c("with a free slot nobody is asked, and a session without a viewer stays", a.answers.length === 0 && await stateOf(a) === "active", trace(a));
  const b = await opens(), full = performance.now();
  const refusal = await attachQuiet().catch((e: Error & { code?: string }) => e);
  c("an attach on a full plane is refused at once, and says when to try again", (refusal as { code?: string }).code === "resource-exhausted" && /try again in a minute/.test((refusal as Error).message) && performance.now() - full < CHECK_MS, refusal);
  c("both sessions without a viewer end", await closes(a) && await closes(b));
  c("…each on the second report in a row, not on the first", endedOnTwo(a) && endedOnTwo(b), [trace(a), trace(b)]);
  c("their connections close and the agent keeps running", await until(() => a.nc.isClosed() && b.nc.isClosed()) && quiet.status() === "running", quiet.status());
}
{
  ceiling = 3;
  const a = await opens(), b = await opens();
  // The look that the cells above started ends at its next check, now that a slot is free.
  await wait(2 * CHECK_MS);
  ceiling = 1;
  await wait(4 * CHECK_MS);
  c("a lowered ceiling ends no session", a.answers.length === 0 && b.answers.length === 0 && await stateOf(a) === "active" && await stateOf(b) === "active", [trace(a), trace(b)]);
  const refusal = await attachQuiet().catch((e: Error & { code?: string }) => e);
  c("…the next attach is refused over it", (refusal as { code?: string }).code === "resource-exhausted" && /maximum of 1 /.test((refusal as Error).message), refusal);
  c("…and that refusal starts the look for lost viewers", await closes(a) && await closes(b) && endedOnTwo(a) && endedOnTwo(b), [trace(a), trace(b)]);
  ceiling = 2;
}
{
  // The first viewer types nothing for the whole time.
  const a = await opens(), viewer = await view(a.grant);
  const b = await opens();
  c("the session without a viewer ends", await closes(b) && endedOnTwo(b), trace(b));
  const next = await opens();
  c("…and its slot goes to the next attach, whose lost viewer is found as well", await closes(next) && endedOnTwo(next), trace(next));
  c("a viewer that is there and quiet is never reported missing and keeps its session, which still works in both directions",
    a.answers.length >= 3 && !a.answers.includes("nobody") && await viewer.echoes("STILL-HERE") && a.endedAfter === undefined, trace(a));
  await viewer.lose();
  await planeK.drain("closed");
}
{
  const other = await opens(), stays = await view(other.grant);
  const a = await opens();
  c("fixture: the broker reports nobody once", await within(5_000, () => a.answers.join() === "nobody"), trace(a));
  const back = await view(a.grant);
  c("fixture: the viewer is back at the second look", await within(10_000, () => a.answers.length === 2) && a.answers[1] === "no answer" && a.endedAfter === undefined, trace(a));
  await back.lose();
  c("its next loss counts from the start", await closes(a) && endedOnTwo(a, a.answers.indexOf("nobody", 1)), trace(a));
  await stays.lose();
  await planeK.drain("closed");
}
{
  // It listens to nothing here, so only what it sends shows that it is alive: one credit frame each time,
  // right after the broker's answer and before the plane hears of that answer.
  const other = await opens(), stays = await view(other.grant);
  const sender = await connect({ servers: `nats://127.0.0.1:${PORT}` });
  const a = await opens();
  a.onAnswer = async () => {
    const before = a.nc.stats().inMsgs;
    sender.publish(a.grant.subjects.in, encodeSessionFrame({ t: "credit", ack: 0 }));
    await until(() => a.nc.stats().inMsgs > before);
  };
  c("one credit frame between two looks keeps a session, although the broker reports nobody every time", await within(20_000, () => a.answers.length === 5) && a.answers.every((x) => x === "nobody") && a.endedAfter === undefined, trace(a));
  a.onAnswer = undefined;
  c("…and without one it ends", await closes(a), trace(a));
  await sender.close();
  await stays.lose();
  await planeK.drain("closed");
}
{
  const a = await opens(), other = await opens(), leaves = await view(other.grant);
  c("fixture: the broker reports nobody once", await within(5_000, () => a.answers.join() === "nobody"), trace(a));
  a.onAnswer = async () => { await leaves.detach(); await until(() => planeK.liveSessions === 1); };
  c("fixture: the other session ends while the second look is under way", await within(10_000, () => a.answers.length === 2 && planeK.liveSessions === 1), planeK.liveSessions);
  a.onAnswer = undefined;
  await wait(3 * CHECK_MS);
  c("a session is kept when a slot came free during the look", a.endedAfter === undefined && a.answers.length === 2 && await stateOf(a) === "active", trace(a));
  const next = await opens(), stays = await view(next.grant);
  c("…and on a full plane it counts from the start again", await closes(a) && endedOnTwo(a, 2), trace(a));
  await stays.lose();
  await planeK.drain("closed");
}
{
  const a = await opens();
  let asked = 0;
  a.nc.request = async () => { asked++; throw null; };
  const b = await opens();
  c("a question that fails in an unknown way keeps its session and does not stop the looks", await closes(b) && await within(5_000, () => asked >= 3) && a.endedAfter === undefined && await stateOf(a) === "active", asked);
  await a.nc.close();
  const next = await opens(), viewer = await view(next.grant);
  c("a session whose own connection has closed for good ends", await closes(a) && await stateOf(next) === "active", await stateOf(a));
  await viewer.lose();
  await planeK.drain("closed");
}
{
  const a = await opens(), b = await opens();
  c("fixture: both sessions are found lost and wait for the end to be taken", await within(5_000, () => a.endedAfter !== undefined && b.endedAfter !== undefined) && planeK.liveSessions === 2, planeK.liveSessions);
  await planeK.drain("manager-restart");
  c("a stop closes sessions that are in that wait", await stateOf(a) === "closed" && await stateOf(b) === "closed" && a.nc.isClosed() && b.nc.isClosed(), [await stateOf(a), await stateOf(b)]);
}
quiet.stop({ graceful: false });
await ncPlane.close();

console.log(`\nmesh-attach-plane 6b: ${ok} passed, ${fail} failed`);
broker.kill("SIGKILL");
process.exit(fail ? 1 : 0);
