/**
 * SPAWN-AS-ACTION smoke (control-surface P2 item 2) — proves the functional musts of "spawn
 * becomes an action" against a REAL open-mesh Manager + broker + REAL agent processes. The
 * caller-scoped progress-read grant is 2b work, so the FUNCTIONAL musts run on an OPEN mesh where a
 * bare connection observes the epe progress subtree freely; the M7 writer-separation + pin-2/3 ACL
 * musts run on the AUTH leg (broker-enforced), added with the must-5 auth wiring.
 *
 *   M1 ACCEPT SHAPE    spawn replies the acceptance floor {name, owner, actor, uid, goalId,
 *                      fingerprint, readinessDeadlineMs, executor{lifecycleUid, epoch}} — NOT the
 *                      ~30s blocking reply —
 *                      goalId === the request id (Q3); executor.lifecycleUid is the manager
 *                      incarnation; the payload carries no secret material (pin 7).
 *   M2 PROGRESS ORDER  the goal's progress rides the caller-scoped epe subtree: handoff -> launched
 *                      -> presence, in order; the terminal rides a final `phase:"terminal"` event.
 *   M3 THREE TERMINALS presence join -> succeeded (carrying the spawned identity); process exit ->
 *                      failed; the readiness window elapsing -> uncertain (bounded, never success).
 *   M6 SAME-ALIAS      a hard-pinned (--name/identity override) collision with a live incarnation
 *                      REFUSES at accept (no bind, no process); a persona-derived base name numbers.
 *   M9 RETENTION       a terminal goal's acceptance is dropped a retention window after its
 *                      terminal, never while in flight, and a later same-goal retry is answered
 *                      from the durable terminal without a second accept.
 *
 * Run: pnpm smoke:manager-spawn-action   (needs nats-server + node on PATH; boots its own broker)
 */
import { spawn as spawnProc, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { connect, type NatsConnection } from "@nats-io/transport-node";
import { Kvm } from "@nats-io/kv";
import type { ActionContext, Connector, EpCaller, GoalRef, LaunchOpts, LaunchSpec } from "@cotal-ai/core";
import { censusCustodians, reapSeat, runMarker } from "@cotal-ai/seat";
import { SMOKE_BROKER_TOKEN, freePort, makeSeatRoot, teardownOnSignal } from "@cotal-ai/smoke-kit";

const workspaceRoot = mkdtempSync(join(tmpdir(), "cotal-spawnact-ws-"));
process.env.COTAL_HOME = join(workspaceRoot, "home");
const {
  probeConnect, newIdentity, mintLifecycleUid, DEV_OWNER, epCall,
  actionContext, readGoalResult, listGoalIndex, recordsBucket, registry, firstFreeName, EpEnvelopeError, GOAL_TERMINAL_DETAIL_KIND,
} = await import("@cotal-ai/core");
const { recordMesh } = await import("@cotal-ai/workspace");
const { Manager } = await import("../src/manager.js");
const { MANAGER_ENDPOINT, MANAGER_CONTRACTS } = await import("../src/manager-service-contract.js");
const { launchEnv } = await import("@cotal-ai/connector-core"); // dev-only smoke import: the OS env allow-list a real connector supplies

const dec = new TextDecoder();
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const awaitExit = (p: ChildProcess, ms = 5000): Promise<void> =>
  new Promise((r) => { if (p.exitCode !== null || p.signalCode !== null) return r(); p.once("exit", () => r()); setTimeout(r, ms).unref?.(); });

let pass = 0, fail = 0;
const check = (name: string, cond: boolean, extra?: unknown) => {
  if (cond) { pass++; console.log(`  ✓ ${name}`); }
  else { fail++; console.log(`  ✗ FAIL: ${name}`, extra !== undefined ? JSON.stringify(extra) : ""); }
};

const PORT = await freePort();
const SERVER = `nats://127.0.0.1:${PORT}`;
const SPACE = "spawnact-open";
const kids: ChildProcess[] = [];
const conns: NatsConnection[] = [];

const NOTE = { kind: "com.example.note", note: "kept" };
const REFUSED: Record<string, Error> = {
  refdetails: new EpEnvelopeError("unavailable", "refused with details", [{ kind: "ai.cotal.manager.start-failed", cause: "foreign" }, NOTE]),
  reftext: new Error("refused with a text"),
  reffits: new Error("set below"),
  reflong: new Error("set below"),
};
mkdirSync(join(workspaceRoot, ".cotal", "agents"), { recursive: true });
// A DISPOSABLE custody root for this run's seats (the pty runtime reads COTAL_SEAT_ROOT at
// construction, so it must be set before the first `new Manager`). The M5 crash stop below
// deliberately detaches live seats, and this suite - not the manager - reaps them on the way out;
// a private root is what scopes that reap to seats this run launched. Every other seat suite on
// this tree does the same; without it the suite writes into ~/.cotal/seats, a shared root this
// run has no business claiming wholesale (#1791).
const seatRoot = makeSeatRoot("spawnact-seats-");
process.env.COTAL_SEAT_ROOT = seatRoot;
for (const n of ["a1", "a2", "j1", "x1", "x2", "w1", "m4", "dup", "peer", "recon", "boom1", ...Object.keys(REFUSED), "race", "r1", "r2", "r3", "window400", "window1499", "window2000"])
  writeFileSync(join(workspaceRoot, ".cotal", "agents", `${n}.md`), `---\nname: ${n}\nrole: worker\n---\n`);
// A ROLE-LESS persona: its succeeded terminal data carries no `role`, which the strict
// canonicalJson would reject if the manager left `role: undefined` on the payload (surfaced live
// by readiness:live; guarded here in smoke:ci).
writeFileSync(join(workspaceRoot, ".cotal", "agents", "norole.md"), `---\nname: norole\n---\n`);

// Inline connectors driving the three readiness outcomes (open mesh — no creds needed). `join` is
// a real child that joins presence under the manager-assigned id (readiness resolves succeeded);
// `exit` exits at once (failed); `stuck` hangs forever (window -> uncertain).
const coreDist = join(import.meta.dirname, "..", "..", "..", "packages", "core", "dist", "index.js");
const JOIN_CHILD = [
  "const{pathToFileURL}=require('node:url');",
  "import(pathToFileURL(process.env.CORE_DIST).href).then(async({CotalEndpoint})=>{",
  "const ep=new CotalEndpoint({space:process.env.COTAL_SPACE,servers:process.env.COTAL_SERVERS,lifecycleUid:process.env.COTAL_LIFECYCLE_UID||undefined,channels:[],consume:false,registerPresence:true,watchPresence:false,card:{id:process.env.COTAL_ID||undefined,name:process.env.COTAL_NAME,kind:'agent'}});",
  "ep.on('error',()=>{});await ep.start();setInterval(()=>{},1<<30);});",
].join("");
// The OS allow-list a real connector supplies, not a bare PATH: a pty (ConPTY) child inherits
// NOTHING but `spec.env`, and on Windows a node child without `SystemRoot` aborts at startup
// before its first line (see connector-core's OS_ENV_ALLOW). With only PATH set, every child here
// died on launch and the suite read it as a readiness failure.
const envJoin = (o: LaunchOpts): Record<string, string> => ({
  ...launchEnv(), CORE_DIST: coreDist,
  COTAL_SPACE: o.space, COTAL_SERVERS: String(o.servers ?? SERVER),
  COTAL_ID: o.id ?? "", COTAL_LIFECYCLE_UID: o.lifecycleUid ?? "", COTAL_NAME: o.name,
});
const joinCon: Connector = { kind: "connector", name: "join", requires: ["node"], buildLaunch: (o): LaunchSpec => ({ command: process.execPath, args: ["-e", JOIN_CHILD], env: envJoin(o) }) };
const PATH_ENV = launchEnv(); // same reason as envJoin above
const exitCon: Connector = { kind: "connector", name: "exit", requires: ["node"], buildLaunch: (): LaunchSpec => ({ command: process.execPath, args: ["-e", "console.log('[cotal-exit] the child ran');process.exit(3)"], env: PATH_ENV }) };
const stuckCon: Connector = { kind: "connector", name: "stuck", requires: ["node"], buildLaunch: (): LaunchSpec => ({ command: process.execPath, args: ["-e", "setInterval(()=>{},1<<30)"], env: PATH_ENV }) };
// `boom` fails where a real connector fails: buildLaunch, which the manager runs AFTER the goal is
// bound and the acceptance served. No fault injection into manager internals — this is the shape of
// "the agent's CLI is not installed on this host".
const boomCon: Connector = { kind: "connector", name: "boom", requires: ["node"], buildLaunch: (): LaunchSpec => { throw new Error("boom: no launch spec"); } };
// Launches that fail with an error of the extension's own making, by agent name.
const refuseCon: Connector = { kind: "connector", name: "refuse", requires: ["node"], buildLaunch: (o): LaunchSpec => { throw REFUSED[o.name]!; } };
for (const c of [joinCon, exitCon, stuckCon, boomCon, refuseCon]) registry.register(c);
for (const readinessTimeoutMs of [400, 1499, 2000]) {
  const connector: Connector = { ...stuckCon, name: `stuck-${readinessTimeoutMs}`, readinessTimeoutMs };
  registry.register(connector);
}

/** A bare open-mesh caller: epCall on the `one` rail with a synthetic caller triple (open broker
 *  admits it; the goal scopes under this triple). */
const caller: EpCaller = { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() };
let callNc!: NatsConnection;
const callSpawn = (args: Record<string, unknown>, id?: string) =>
  epCall(callNc, SPACE, { mode: "one" }, { endpoint: MANAGER_ENDPOINT, command: "spawn", contract: MANAGER_CONTRACTS.spawn, caller, args: { events: false, ...args }, ...(id !== undefined ? { id } : {}) }, { deadlineMs: 30_000, currentEpoch: async () => 0 });
const callDespawn = (t: { actor: string; lifecycleUid: string }) =>
  epCall(callNc, SPACE, { mode: "one" }, { endpoint: MANAGER_ENDPOINT, command: "despawn", contract: MANAGER_CONTRACTS.despawn, caller, args: { graceful: false }, target: { mode: "owner", owner: DEV_OWNER, actor: t.actor, lifecycleUid: t.lifecycleUid } }, { deadlineMs: 15_000, currentEpoch: async () => 0 });

interface ProgressEvent { goalId: string; phase: string; state?: string; data?: unknown }
// A PERSISTENT collector subscribed to the caller's whole goal subtree BEFORE any spawn, so the
// handoff/launched edges (emitted around the acceptance reply) are never missed by a late follow.
const events = new Map<string, ProgressEvent[]>();
const termWaiters = new Map<string, () => void>();
function startProgressCollector(nc: NatsConnection): void {
  nc.subscribe(`cotal.${SPACE}.epe.${MANAGER_ENDPOINT}.*.*.goal.${caller.owner}.${caller.actor}.${caller.uid}.>`, {
    callback: (err, m) => {
      if (err) return;
      let ev: ProgressEvent | undefined;
      try { ev = JSON.parse(dec.decode(m.data)) as ProgressEvent; } catch { return; }
      const list = events.get(ev.goalId) ?? [];
      list.push(ev);
      events.set(ev.goalId, list);
      if (ev.phase === "terminal") termWaiters.get(ev.goalId)?.();
    },
  });
}
/** Await a goal's terminal (or timeout) and return the ordered non-terminal phases + the terminal. */
async function followGoal(goalId: string, timeoutMs: number): Promise<{ phases: string[]; terminal?: { state: string; data?: unknown } }> {
  await new Promise<void>((resolve) => {
    if (events.get(goalId)?.some((e) => e.phase === "terminal")) return resolve();
    termWaiters.set(goalId, resolve);
    setTimeout(resolve, timeoutMs);
  });
  const list = events.get(goalId) ?? [];
  const term = list.find((e) => e.phase === "terminal");
  return { phases: list.filter((e) => e.phase !== "terminal").map((e) => e.phase), terminal: term ? { state: String(term.state), data: term.data } : undefined };
}

const acc = (r: Awaited<ReturnType<typeof epCall>>) => (r.reply.data ?? {}) as Record<string, unknown>;
/** Every cause a failed start's result names, joined, so that a second entry shows. */
const causesOf = (t: { data?: unknown } | undefined) => (((t?.data as { details?: { kind: string; cause?: string }[] } | undefined)?.details) ?? []).filter((d) => d.kind === "ai.cotal.manager.start-failed").map((d) => d.cause).join();
let mgr: InstanceType<typeof Manager> | undefined;

try {
  const broker = spawnProc("nats-server", ["-a", "127.0.0.1", "-p", String(PORT), "-js", "-sd", mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}spawnact-js-`))], { stdio: "ignore" });
  teardownOnSignal(broker);
  kids.push(broker);
  for (let i = 0; i < 60; i++) { if ((await probeConnect(SERVER, { timeoutMs: 400 })).ok) break; await wait(120); }
  recordMesh({ space: SPACE, server: SERVER, root: workspaceRoot, mode: "open", ts: new Date().toISOString() });

  mgr = new Manager({ space: SPACE, servers: SERVER, runtime: "pty", workspaceRoot });
  (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = 2_000; // short window for a fast uncertain
  (mgr as unknown as { config: { goalAcceptanceRetentionMs: number } }).config.goalAcceptanceRetentionMs = 1_000; // M9 waits past it
  await mgr.start();
  // P2 item 3: the goal's executor coordinate is the PERSISTED logical instanceId (the fence key),
  // not the per-process managerLifecycleUid.
  const managerIid = (mgr as unknown as { managerInstanceId: string }).managerInstanceId;

  callNc = await connect({ servers: SERVER, maxReconnectAttempts: 0 });
  conns.push(callNc);
  const followNc = await connect({ servers: SERVER, maxReconnectAttempts: 0 });
  conns.push(followNc);
  startProgressCollector(followNc); // subscribe BEFORE any spawn so handoff/launched are captured
  // A read context that OUTLIVES a manager crash (must-5 M5): reads the durable goal result fact +
  // the reconcile index directly off the broker, so the successor's reconcile is observed at the source.
  const readNc = await connect({ servers: SERVER, maxReconnectAttempts: 0 });
  conns.push(readNc);
  // The result subject carries no epoch token, so one read context covers the whole suite: the
  // predecessor's and the successor's terminals are addressed identically, and a fact stays valid
  // however far the process epoch advances after it was committed.
  const rctx: ActionContext = await actionContext(readNc, SPACE);
  const goalRef = (goalId: string): GoalRef => ({ endpoint: MANAGER_ENDPOINT, caller, goalId });
  const idxKv = await new Kvm(readNc).open(recordsBucket(SPACE));

  // ── M1: ACCEPT SHAPE ──────────────────────────────────────────────────────────────────────
  {
    const r = await callSpawn({ name: "a1", agent: "join" });
    const d = acc(r);
    check("M1 accept reply is ok", r.reply.ok === true, r.reply);
    check("M1 accept carries a string goalId", typeof d.goalId === "string" && (d.goalId as string).length > 0, d);
    check("M1 goalId === the request id (Q3: goalId = env.id)", d.goalId === r.reply.id, { goalId: d.goalId, id: r.reply.id });
    check("M1 accept carries the accepted-spec fingerprint", typeof d.fingerprint === "string" && (d.fingerprint as string).length > 0, d);
    const ex = d.executor as { lifecycleUid?: string; epoch?: number } | undefined;
    check("M1 accept carries executor {lifecycleUid, epoch}", typeof ex?.lifecycleUid === "string" && Number.isSafeInteger(ex?.epoch), ex);
    check("M1 executor.lifecycleUid is the manager incarnation (fence coordinate)", ex?.lifecycleUid === managerIid, { got: ex?.lifecycleUid, mgr: managerIid });
    check("M1 accept carries the exact readiness budget a synchronous follower must outlive",
      d.readinessDeadlineMs === 2_000, d.readinessDeadlineMs);
    check("M1 accept payload is the floor {name,owner,actor,uid,goalId,fingerprint,readinessDeadlineMs,executor}, no secret material (pin 7)",
      Object.keys(d).sort().join(",") === "actor,executor,fingerprint,goalId,name,owner,readinessDeadlineMs,uid", Object.keys(d));
    check("M1 accept names the ALLOCATED identity (name a1, owner DEV_OWNER, uid present)", d.name === "a1" && d.owner === DEV_OWNER && typeof d.uid === "string" && (d.uid as string).length > 0, d);
  }

  // ── M2: PROGRESS ORDER ────────────────────────────────────────────────────────────────────
  {
    const r = await callSpawn({ name: "a2", agent: "join" });
    const f = await followGoal(acc(r).goalId as string, 12_000);
    check("M2 progress rides handoff -> launched -> presence, in order", JSON.stringify(f.phases) === JSON.stringify(["handoff", "launched", "presence"]), f.phases);
    check("M2 the terminal rides a final progress event (succeeded)", f.terminal?.state === "succeeded", f.terminal);
  }

  // ── M3: THREE TERMINALS ───────────────────────────────────────────────────────────────────
  {
    const rj = await callSpawn({ name: "j1", agent: "join" });
    const fj = await followGoal(acc(rj).goalId as string, 12_000);
    check("M3 presence join -> succeeded", fj.terminal?.state === "succeeded", fj.terminal);
    check("M3 succeeded carries the spawned identity (lifecycleUid)", !!(fj.terminal?.data as { lifecycleUid?: string } | undefined)?.lifecycleUid, fj.terminal?.data);

    const rx = await callSpawn({ name: "x1", agent: "exit" });
    const fx = await followGoal(acc(rx).goalId as string, 12_000);
    check("M3 process exit -> failed", fx.terminal?.state === "failed", fx.terminal);
    check("M3 ...and its sentence shows that the program itself ran", ((fx.terminal?.data as { error?: string } | undefined)?.error ?? "").includes("[cotal-exit] the child ran"), fx.terminal?.data);
    const dx = await readGoalResult(rctx, goalRef(acc(rx).goalId as string));
    check("M3 ...and the event and the durable result name one cause, that it ended in the start",
      causesOf(fx.terminal) === "ended-in-start" && causesOf(dx) === "ended-in-start", { event: fx.terminal?.data, durable: dx?.data });

    const rw = await callSpawn({ name: "w1", agent: "stuck" });
    const fw = await followGoal(acc(rw).goalId as string, 12_000);
    check("M3 readiness window elapsed -> uncertain (bounded, never success)", fw.terminal?.state === "uncertain", fw.terminal);

    const before = pass + fail;
    for (const [ms, duration] of [[400, "400ms"], [1499, "1499ms"], [2000, "2000ms"]] as const) {
      const name = `window${ms}`;
      const r = await callSpawn({ name, agent: `stuck-${ms}` });
      const d = acc(r);
      check(`M3 ${duration} connector window is the accepted readiness budget`, d.readinessDeadlineMs === ms, d);
      const f = await followGoal(d.goalId as string, 12_000);
      check(`M3 ${duration} window without presence or exit remains uncertain`, f.terminal?.state === "uncertain", f.terminal);
      const reason = (f.terminal?.data as { reason?: string } | undefined)?.reason ?? "";
      check(`M3 uncertain diagnostic reports the configured ${duration} window`, reason.includes(`within ${duration};`), reason);
      check(`M3 ${duration} diagnostic keeps inspection and no-stop guidance`,
        reason.includes(`cotal attach ${name}`) && reason.includes("cotal ps") && reason.includes("do not stop it solely because this bounded wait elapsed"), reason);
      const held = (mgr as unknown as { agents: Map<string, { handle: { status(): string } }> }).agents.get(name);
      check(`M3 ${duration} uncertain launch keeps its running seat`, held?.handle.status() === "running", held?.handle.status());
    }
    check("M3 every configured-window cell ran", pass + fail - before === 15, pass + fail - before);

    // A ROLE-LESS spawn: its succeeded terminal data carries no `role`, so the strict-canonicalJson
    // terminal commit must not choke on an `undefined` (the readiness:live repro, guarded in-gate).
    const rr = await callSpawn({ name: "norole", agent: "join" });
    const fr = await followGoal(acc(rr).goalId as string, 12_000);
    check("M3 a ROLE-LESS spawn still commits its succeeded terminal (no undefined role in the payload)", fr.terminal?.state === "succeeded", fr.terminal);
    check("M3 the role-less succeeded terminal carries the identity and omits role", (() => {
      const d = fr.terminal?.data as { lifecycleUid?: string; role?: unknown } | undefined;
      return !!d?.lifecycleUid && d.role === undefined;
    })(), fr.terminal?.data);
  }

  // ── M4: SETTLE RACE - despawn mid-goal drives the cancel terminal (first terminal wins) ──────
  {
    const r = await callSpawn({ name: "m4", agent: "stuck" }); // stuck hangs -> the 2s readiness window
    const acc4 = acc(r);
    // WAIT FOR THE SIGNAL, DO NOT RACE THE WINDOW. This used to be a flat 900ms sleep against a
    // suite-wide 2s readiness window, which is a bet that provisioning finishes in time — and under
    // gate load it does not, so the suite reddened only inside the gate and passed for anyone who
    // investigated. Poll for the `launched` edge, which is the state the despawn below actually
    // depends on, with a ceiling and a message that names what never arrived so a genuine hang
    // still reads as a hang rather than as a timeout.
    const gid4 = acc4.goalId as string;
    const sawLaunched = await (async () => {
      for (let i = 0; i < 200; i++) {
        if ((events.get(gid4) ?? []).some((e) => e.phase === "launched")) return true;
        if ((events.get(gid4) ?? []).some((e) => e.phase === "terminal")) return false; // terminalized before we could despawn
        await wait(50);
      }
      return false;
    })();
    check("M4 the goal reached `launched` before the despawn (the state the cancel race depends on)",
      sawLaunched, { goalId: gid4, phases: (events.get(gid4) ?? []).map((e) => e.phase) });
    const rD = await callDespawn({ actor: acc4.actor as string, lifecycleUid: acc4.uid as string });
    check("M4 the mid-goal despawn is accepted", rD.reply.ok === true, rD.reply);
    const f = await followGoal(acc4.goalId as string, 12_000);
    check("M4 despawn mid-goal settles the goal CANCELLED (first terminal fact wins vs the readiness window)", f.terminal?.state === "cancelled", f.terminal);
  }

  // ── M6: HARD-PINNED SAME-ALIAS REFUSE (persona-derived numbers) ───────────────────────────
  {
    // Spawn a persona-derived "dup" (no identity override) — it takes the base name.
    const r1 = await callSpawn({ name: "dup", agent: "stuck" });
    check("M6 a persona-derived spawn takes the base name", acc(r1).name === "dup", acc(r1));
    // A HARD-PINNED identity override ("dup") colliding with the live "dup" refuses at accept (no
    // -2 suffix). The persona ref "peer" exists; the identity override pins the wire name to "dup".
    // A refuse surfaces as a {ok:false} error reply (the serve boundary publishes it), never a throw.
    const rHard = await callSpawn({ name: "peer", identity: "dup", agent: "stuck" });
    check("M6 a hard-pinned --name colliding with a live incarnation refuses at accept",
      rHard.reply.ok === false && /hard-pinned/.test(rHard.reply.error?.message ?? ""), rHard.reply);
    // A second persona-derived "dup" numbers (multi-peer preserved). The expected name is DERIVED
    // from the shipped allocator, never spelled: a literal suffix here pins the numbering scheme in
    // a place no search for that scheme will look.
    const r3 = await callSpawn({ name: "dup", agent: "stuck" });
    const expectDup = firstFreeName("dup", (n) => n === "dup");
    check(`M6 control: the derived numbered name differs from the base (${expectDup})`,
      expectDup !== "dup" && expectDup.startsWith("dup"), expectDup);
    check(`M6 a second persona-derived spawn numbers (${expectDup})`, acc(r3).name === expectDup, acc(r3));
  }

  // ── M7: A POST-ACCEPT THROW STILL TERMINALIZES (H1: no accepted goal is left unanswered) ──────
  {
    // `boom` throws inside buildLaunch, which runs AFTER onAccepted has bound the goal, written the
    // spec and served the acceptance — so this is a goal the caller is ALREADY following. That throw
    // site is not hypothetical: it is the ordinary "the agent's CLI is not installed" case, and the
    // manager already names buildLaunch/runtime.spawn as a known throw pair and tears down the
    // orphaned credentials there. The side effects were handled; the ANSWER TO THE CALLER was not.
    const r = await callSpawn({ name: "boom1", agent: "boom" });
    check("M7 a spawn that throws after accept is still ACCEPTED (the goal is durable, the caller is following)",
      r.reply.ok === true && typeof acc(r).goalId === "string", r.reply);
    const f = await followGoal(acc(r).goalId as string, 12_000);
    check("M7 the post-accept throw commits a FAILED terminal rather than leaving the goal unanswered",
      f.terminal?.state === "failed", f.terminal);
    check("M7 the terminal carries the error that actually killed the spawn, not a generic one",
      /boom: no launch spec/.test(JSON.stringify(f.terminal?.data ?? {})), f.terminal?.data);
    // The durable fact, not just the progress event: a caller that missed the event must still be
    // able to read the outcome. Reading through the goal-writer proves it landed on the one subject.
    const durable = await readGoalResult(rctx, goalRef(acc(r).goalId as string));
    check("M7 the failed terminal is DURABLE, not only an epe event", durable?.state === "failed", durable);
    check("M7 the event and the durable result name one cause, that an error ended the start",
      causesOf(f.terminal) === "launch-error" && causesOf(durable) === "launch-error", { event: f.terminal?.data, durable: durable?.data });

    const CAUSE = { kind: "ai.cotal.manager.start-failed", cause: "launch-error" };
    const bytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));
    const failedStart = async (name: string, what: string, agent: string, details?: unknown[]) => {
      const rr = await callSpawn({ name, agent });
      await followGoal(acc(rr).goalId as string, 12_000);
      const dr = await readGoalResult(rctx, goalRef(acc(rr).goalId as string));
      const data = dr?.data as { error?: string; details?: unknown } | undefined;
      check(`M7 ${what}`, dr?.state === "failed" && isDeepStrictEqual(data?.details, details) && (agent !== "refuse" || data?.error === REFUSED[name]!.message),
        { state: dr?.state, error: data?.error?.slice(0, 200), bytes: bytes(dr), details: data?.details });
      return bytes(dr);
    };
    const short = await failedStart("refdetails", "a cause the error brings along is replaced, and its other details are kept", "refuse", [NOTE, CAUSE]);
    // The longest sentence that still fits beside the note and the cause, and one character more.
    const room = 64 * 1024 - short + REFUSED.refdetails!.message.length;
    REFUSED.reffits = new EpEnvelopeError("unavailable", "x".repeat(room), [NOTE]);
    REFUSED.reflong = new EpEnvelopeError("unavailable", "x".repeat(room + 1), [NOTE]);
    const fits = await failedStart("reffits", "a result of 64 KiB with its cause keeps it", "refuse", [NOTE, CAUSE]);
    const long = await failedStart("reflong", "a result one byte longer lands without its cause", "refuse", [NOTE]);
    check("M7 ...and only the cause takes the longer one over the limit", fits === 64 * 1024 && long === fits + 1 - bytes(CAUSE) - 1, { fits, long });

    // What a wrapper around the public startAgent can hand on: details that are no list, and an outcome that names no cause.
    const manager = mgr as unknown as { startAgent: InstanceType<typeof Manager>["startAgent"] };
    const startAgent = manager.startAgent.bind(mgr);
    manager.startAgent = async (...given) => ({ ...await startAgent(...given), details: "ok" as never });
    await failedStart("reftext", "details that are no list are left out", "refuse", [CAUSE]);
    manager.startAgent = (opts, spawner, hooks, ...rest) => startAgent(opts, spawner, { ...hooks, onOutcome: (o) => hooks?.onOutcome?.(o.kind === "failed" ? { kind: o.kind, data: o.data } : o) }, ...rest);
    await failedStart("x2", "a failed outcome without a cause lands as it is", "exit");
    manager.startAgent = startAgent;
  }

  // ── M8: DUPLICATE-GOAL RACE: the LOSER of the bind CAS must not commit the terminal (#357) ──
  {
    // The duplicate is the SAME REQUEST BYTES delivered a second time: a client retry, a redelivery,
    // or one anycast reaching two responders. Captured off the wire and replayed rather than
    // hand-assembled, so what races is a frame the door already admitted, carrying the same `id`
    // (which IS the goalId) and the same submission fingerprint.
    //
    // The window is real but narrow: the duplicate must arrive before the winner writes
    // `goalAcceptances` (after that the idempotent-retry path serves the prior acceptance and
    // nothing races). Replaying at capture time puts it there. `join` is used so the WINNER's honest
    // terminal is `succeeded`, which makes a stolen terminal unmistakable rather than a coin flip
    // between two failures.
    const tapNc = await connect({ servers: SERVER, maxReconnectAttempts: 0 });
    conns.push(tapNc);
    let replayed = 0;
    const tap = tapNc.subscribe(`cotal.${SPACE}.ep.one.${MANAGER_ENDPOINT}.spawn.>`, {
      callback: (err, m) => {
        if (err || replayed > 0) return;
        replayed++;
        tapNc.publish(m.subject, m.data); // the duplicate: identical subject, identical body
      },
    });
    await tapNc.flush(); // the tap MUST be live before the request is published, or nothing races
    const r = await callSpawn({ name: "race", agent: "join" });
    tap.unsubscribe();
    // POSITIVE CONTROL for the instrument: if the replay never fired, everything below is vacuously
    // green and would report a fixed defect that was simply never exercised.
    check("M8 the duplicate frame was actually replayed onto the wire", replayed === 1, { replayed });
    check("M8 the caller still gets an ACCEPTANCE (a duplicate is not the caller's problem)",
      r.reply.ok === true && typeof acc(r).goalId === "string", r.reply);
    const goalId = acc(r).goalId as string;
    if (typeof goalId !== "string") throw new Error(`M8 cannot continue: no goalId in ${JSON.stringify(r.reply)}`);
    const f = await followGoal(goalId, 15_000);
    const durable = await readGoalResult(rctx, goalRef(goalId));
    // The winner spawns and joins presence, so the only honest terminal is `succeeded`. A `failed`
    // here is the loser's: it lost the create-only bindGoal CAS, provisioned nothing, and still
    // reached onOutcome because `terminalEntered` was false on its unwind path.
    check("M8 the goal's terminal is the WINNER's outcome, not the losing duplicate's failure",
      f.terminal?.state === "succeeded", { terminal: f.terminal, durable });
    check("M8 the DURABLE terminal agrees (a stolen terminal is durable, not just an event)",
      durable?.state === "succeeded", durable);
  }

  // ── M9: A TERMINAL GOAL'S ACCEPTANCE AGES OFF, AND ITS RETRY RIDES THE DURABLE TERMINAL (#3861) ──
  {
    // The retry is the caller's own resubmission: the same args under the same pinned id. A miss
    // that ran the accept path again was refused at the index CAS of the entry the terminal cleared.
    const heldIds = () => [...(mgr as unknown as { goalWriterComponent: { goalAcceptances: Map<string, { goalId: string }>; } }).goalWriterComponent.goalAcceptances.values()].map((a) => a.goalId);
    const held = (goalId: unknown) => heldIds().includes(goalId as string);
    const floor = (d: Record<string, unknown>) => JSON.stringify([d.name, d.owner, d.actor, d.uid, d.goalId, d.fingerprint]);
    // A loaded host can miss a 2s presence join, and this needs a real `succeeded`; the same long
    // window keeps r3 in flight across the wait below.
    const readinessWindow = (ms: number) => { (mgr as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = ms; };
    readinessWindow(10_000);
    const ok = acc(await callSpawn({ name: "r1", agent: "join" }));
    readinessWindow(2_000);
    const okEnd = await followGoal(ok.goalId as string, 12_000);
    check("M9 a succeeded goal's acceptance is held inside its retention window", okEnd.terminal?.state === "succeeded" && held(ok.goalId), okEnd.terminal);
    const bad = acc(await callSpawn({ name: "r2", agent: "exit" }));
    const badEnd = await followGoal(bad.goalId as string, 12_000);
    check("M9 a failed goal's acceptance is held inside its retention window", badEnd.terminal?.state === "failed" && held(bad.goalId), badEnd.terminal);
    readinessWindow(10_000);
    const live = acc(await callSpawn({ name: "r3", agent: "stuck" }));
    readinessWindow(2_000);
    await wait(2_000);
    check("M9 an in-flight goal's acceptance is never dropped",
      held(live.goalId) && (await readGoalResult(rctx, goalRef(live.goalId as string))) === undefined, live);
    // Every terminal above counts, the cancelled M4 and the uncertain M3/M6 ones included. A goal
    // that ended inside the last window may still be held, so only twice the window is overdue.
    const overdue: string[] = [];
    for (const goalId of heldIds()) {
      const fact = await readGoalResult(rctx, goalRef(goalId));
      if (fact !== undefined && Date.now() - fact.ts > 2_000) overdue.push(goalId);
    }
    check("M9 a terminal goal's acceptance is dropped once its retention window passes", overdue.length === 0 && !held(ok.goalId) && !held(bad.goalId), overdue);
    const okRetry = await callSpawn({ name: "r1", agent: "join" }, ok.goalId as string);
    check("M9 a retry after the window is served the identical acceptance from the succeeded terminal",
      okRetry.reply.ok === true && floor(acc(okRetry)) === floor(ok), { got: okRetry.reply, want: ok });
    const badRetry = await callSpawn({ name: "r2", agent: "exit" }, bad.goalId as string);
    const attached = (badRetry.reply.error?.details ?? []).find((x) => (x as { kind?: unknown }).kind === GOAL_TERMINAL_DETAIL_KIND) as { fact?: { state?: string } } | undefined;
    check("M9 a failed goal's retry after the window is answered with its cached outcome",
      badRetry.reply.ok === false && badRetry.reply.error?.code === "failed-precondition" && attached?.fact?.state === "failed", badRetry.reply);
    const retried = new Set([ok.goalId, bad.goalId]);
    check("M9 neither retry is accepted again (no goal re-recorded for reconcile)",
      (await listGoalIndex(idxKv, MANAGER_ENDPOINT)).every((g) => !retried.has(g.ref.goalId)));
  }

  // ── M5: MANAGER KILL MID-GOAL → the SUCCESSOR reconciles (must-5 Q-B; never drops an accepted goal) ──
  {
    const pollResult = async (ref: GoalRef, ms: number) => {
      for (let i = 0; i * 100 < ms; i++) { const r = await readGoalResult(rctx, ref); if (r) return r; await wait(100); }
      return readGoalResult(rctx, ref);
    };
    const r = await callSpawn({ name: "recon", agent: "stuck" }); // accepts, never joins → stays within the readiness window
    const goalId = acc(r).goalId as string;
    const ref = goalRef(goalId);
    await wait(400); // let it provision + write the durable index (goal accepted, still in-flight)
    check("M5 the inherited goal has no terminal before the crash (accepted, in-flight)", (await readGoalResult(rctx, ref)) === undefined);
    check("M5 the reconcile index carries the in-flight goal", (await listGoalIndex(idxKv, MANAGER_ENDPOINT)).some((g) => g.ref.goalId === goalId), goalId);
    // CRASH: drop the goal-writer FIRST so the graceful shutdown cannot settle the goal (the
    // child-exit's terminal commit then fails on the closed connection) — the goal is orphaned
    // exactly as after a real crash, an accepted goal with no terminal and a live index entry.
    (mgr as unknown as { goalWriterComponent: { goalWriter?: { nc: NatsConnection }; } }).goalWriterComponent.goalWriter?.nc.close();
    await mgr!.stop();
    mgr = undefined;
    await wait(2200); // past the 2s readiness deadline, so the successor's sweep settles uncertain at once
    // The SUCCESSOR: same space + workspace, a FRESH instanceId — its boot reconcile settles the orphan.
    const mgr2 = new Manager({ space: SPACE, servers: SERVER, runtime: "pty", workspaceRoot });
    (mgr2 as unknown as { config: { readinessTimeoutMs: number } }).config.readinessTimeoutMs = 2_000;
    await mgr2.start();
    mgr = mgr2;
    const successorIid = (mgr2 as unknown as { config: { managerLifecycleUid: string } }).config.managerLifecycleUid;
    check("M5 the successor is a FRESH incarnation (a new process, advanced epoch)", successorIid !== managerIid, { successorIid, managerIid });
    const after = await pollResult(ref, 4_000);
    check("M5 the successor reconciled the inherited goal to a terminal, never dropped (uncertain)", after?.state === "uncertain", after);
    check("M5 the reconcile cleared the index entry (goal terminal)", (await listGoalIndex(idxKv, MANAGER_ENDPOINT)).every((g) => g.ref.goalId !== goalId), goalId);
  }

} finally {
  for (const c of conns) await c.drain().catch(() => c.close());
  await mgr?.stop({ withAgents: true }).catch(() => {});
  // The M5 crash stop detached the FIRST manager's seats on purpose: its goal had to stay orphaned
  // so the successor reconciles it. That detached set is now this suite's to dispose of, and no
  // manager alive owns it - `mgr` here is the successor, whose `withAgents` stop above reaches only
  // its own (zero) agents. The root is this run's alone, so every custody record still in it is a
  // seat this run launched whose custodian is alive (a settled custodian removes its own record);
  // reap each by record - the reap verifies process identity before it signals anything - rather
  // than leaving nine custodians x ~65 MB to the 10-minute unattended window (#1791). A reap that
  // cannot PROVE a seat gone throws, which fails the suite loudly instead of quietly leaking.
  const unsettled = readdirSync(seatRoot).filter((id) => /^[0-9a-f]{32}$/.test(id) && existsSync(join(seatRoot, id, "record.json")));
  for (const id of unsettled) await reapSeat(seatRoot, id, { graceMs: 5_000 });
  check("teardown: no live seat is left behind (every remaining custody record was reaped)",
    readdirSync(seatRoot).filter((id) => existsSync(join(seatRoot, id, "record.json"))).length === 0,
    { root: seatRoot, left: readdirSync(seatRoot) });
  check("teardown: no custodian of this run outlives the suite (the CI shard-3 leak, as a cell)",
    censusCustodians(runMarker()).length === 0,
    { run: runMarker(), live: censusCustodians(runMarker()).map((c) => c.pid) });
  await Promise.all(kids.map((k) => { k.kill("SIGKILL"); return awaitExit(k); }));
  await wait(200);
  rmSync(workspaceRoot, { recursive: true, force: true });
  rmSync(seatRoot, { recursive: true, force: true });
}

console.log(`\nspawn-action open-mesh functional smoke: ${pass} passed, ${fail} failed`);
process.exit(fail > 0 ? 1 : 0);
