/** `daemon-retain-stop`: a stop that keeps the hosted Managers running. The first request checks and holds the hosted
 *  handoff on its own connection; the commit on that same connection re-verifies it and closes the service with the
 *  Managers retained. Any refusal leaves the service running, and nothing falls back to a plain close. */
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { openVerified, readLine } from "../daemon/client.js";
import { parseRequest, type DaemonStatus } from "../daemon/protocol.js";
import { holdLifetime } from "../daemon/lifetime.js";
import { planRetainedMove } from "../daemon/retained-service-move.js";
import { serveDaemon, type DaemonRequestWorker } from "../daemon/server.js";
import { createSuite } from "./sentinel.mjs";

const { check, finish } = createSuite();
const parse = (frame: Record<string, unknown>) => parseRequest(JSON.stringify({ v: 1, ...frame }));
const accepted = (frame: Record<string, unknown>) => {
  const parsed = parse(frame);
  return parsed.ok ? parsed.request as unknown as Record<string, unknown> : undefined;
};
const refusal = (frame: Record<string, unknown>) => {
  const parsed = parse(frame);
  return parsed.ok ? undefined : String(parsed.code);
};

const probe = accepted({ id: "p1", op: "daemon-retain-stop" });
const commit = accepted({ id: "p2", op: "daemon-retain-stop", commit: true });
check("p1: daemon-retain-stop parses with no fields and with an optional boolean commit",
  probe?.op === "daemon-retain-stop" && probe.commit === undefined && commit?.commit === true);
check("p1: daemon-retain-stop parses holdChanges: true, and refuses another value or one beside a commit",
  accepted({ id: "p8", op: "daemon-retain-stop", holdChanges: true })?.holdChanges === true && refusal({ id: "p9", op: "daemon-retain-stop", holdChanges: false }) === "BAD_FIELD"
  && refusal({ id: "p10", op: "daemon-retain-stop", holdChanges: true, commit: true }) === "BAD_FIELD" && refusal({ id: "p11", op: "daemon-stop", holdChanges: true }) === "UNKNOWN_FIELD");
// An unknown op takes no field either, so the refusal alone would pass before the op exists; the bare op must also parse.
check("p1: daemon-retain-stop takes no other field",
  probe?.op === "daemon-retain-stop" && refusal({ id: "p3", op: "daemon-retain-stop", force: true }) === "UNKNOWN_FIELD");
check("p1: daemon-retain-stop refuses a commit that is not a boolean", refusal({ id: "p4", op: "daemon-retain-stop", commit: "yes" }) === "BAD_FIELD");
check("p1: daemon-retain-stop never carries an acknowledgement", refusal({ id: "p5", op: "daemon-retain-stop", ack: true }) === "BAD_FIELD");
const handoff = accepted({ id: "p6", op: "daemon-handoff" });
check("p2: daemon-handoff is unchanged: its own op, taking no fields",
  handoff?.op === "daemon-handoff" && refusal({ id: "p7", op: "daemon-handoff", commit: true }) === "UNKNOWN_FIELD");

type Reply = { ok: boolean; id?: string; error?: { code: string; message: string }; result?: unknown };

/** A daemon whose worker records the handoff calls and the close it was given. */
async function harness(label: string, handoffAnswer: () => Promise<boolean>, reverify?: () => Promise<boolean>) {
  const root = mkdtempSync(join(tmpdir(), `retain-stop-${label}-`));
  for (const dir of ["home", "cotal"]) mkdirSync(join(root, dir), { mode: 0o700 });
  const runtime = mkdtempSync("/tmp/retain-rt-");
  const paths = daemonPathsFor(join(root, "cotal"), { XDG_RUNTIME_DIR: runtime });
  const calls: string[] = [];
  let closedWith: boolean | undefined;
  const status = (): DaemonStatus => ({ state: "ready", protocol: 1, pid: process.pid, version: "0.0.0-retain", startedAt: "2026-12-20T00:00:00.000Z", uptimeMs: 0 });
  const unexpected = () => { throw new Error("unexpected call to the recording worker"); };
  const worker: DaemonRequestWorker & { verifyHeldHandoff(): Promise<boolean> } = {
    status, snapshotStatus: async () => status(), start() {}, settled: async () => {},
    async close(retain) { closedWith = retain(); calls.push(`close:${closedWith}`); },
    cancelLogin: unexpected, holdServiceAdmission: unexpected, generationSeats: unexpected,
    generationPending: () => {}, prepareGenerationRestart: unexpected, abortGenerationRestart: unexpected,
    async prepareHostedHandoff() { calls.push("prepare"); return handoffAnswer(); },
    abortHostedHandoff() { calls.push("abort"); },
    async verifyHeldHandoff() { calls.push("verify"); return reverify ? reverify() : true; },
    // The op refuses a worker that cannot hold and release its Managers' new seats; these only record.
    async holdHandoffSeats() { calls.push("hold-seats"); },
    async releaseHandoffSeats() { calls.push("release-seats"); },
    handle(request, connection) {
      calls.push(`handed:${request.op}`);
      connection.replyTask(connection.write({ v: 1, id: request.id, ok: true, result: status() }));
    },
  };
  // The op runs only on Windows; this suite drives it from Linux through the injected platform.
  const daemon = await serveDaemon(Object.assign({ paths, sessionDir: join(root, "cotal"), version: "0.0.0-retain", worker: async () => worker,
    stopAllowed: async () => ({ state: "owned" as const }) }, { retainPlatform: "win32" }));
  const connect = async () => {
    const socket = await openVerified({ paths });
    const ask = async (frame: Record<string, unknown>): Promise<Reply> => {
      socket.write(`${JSON.stringify({ v: 1, ...frame })}\n`);
      return JSON.parse(await readLine(socket, 10_000)) as Reply;
    };
    return { socket, ask };
  };
  const alive = async () => {
    try {
      const { socket, ask } = await connect();
      try { return (await ask({ id: "alive", op: "status" })).ok === true; } finally { socket.destroy(); }
    } catch { return false; }
  };
  const settle = () => new Promise(resolve => setTimeout(resolve, 150));
  return { calls, closed: () => closedWith, connect, alive, settle, stop: () => daemon.close() };
}

/** What Repair plans when the service gives this answer, or closes the connection without one. */
async function planAgainst(answer?: { code: string; message: string }) {
  const root = mkdtempSync(join(tmpdir(), "retain-plan-")), cotal = join(root, "cotal");
  mkdirSync(cotal, { mode: 0o700 });
  const paths = daemonPathsFor(cotal, { XDG_RUNTIME_DIR: mkdtempSync("/tmp/retain-rt-") });
  for (const dir of [paths.parent!, paths.dir!]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = holdLifetime(paths.lock), asked: string[] = [];
  const service = createServer(socket => socket.setEncoding("utf8").on("error", () => {}).on("data", (line: string) => {
    const { id, op } = JSON.parse(line) as { id: string; op: string };
    asked.push(op);
    if (answer) socket.write(`${JSON.stringify({ v: 1, id, ok: false, error: answer })}\n`); else socket.destroy();
  }));
  await new Promise<void>(resolve => service.listen(paths.socket, resolve));
  chmodSync(paths.socket, 0o600);
  try { return { plan: await planRetainedMove(paths, cotal), asked }; }
  finally { service.close(); lock.release(); }
}

/** What Repair finds when nothing listens. `holder` is the process the service's lifetime record names. */
async function planUnanswered(holder: "none" | "ended" | "live") {
  const cotal = join(mkdtempSync(join(tmpdir(), "retain-quiet-")), "cotal");
  mkdirSync(cotal, { mode: 0o700 });
  const paths = daemonPathsFor(cotal, { ...process.env, XDG_RUNTIME_DIR: mkdtempSync(process.platform === "win32" ? join(tmpdir(), "retain-rt-") : "/tmp/retain-rt-") });
  for (const dir of [paths.parent, paths.dir]) if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (holder === "ended") writeFileSync(paths.lock, JSON.stringify({ v: 1, pid: process.pid, start: "an earlier process", startedAt: "2026-12-20T00:00:00.000Z" }), { mode: 0o600 });
  const lock = holder === "live" ? holdLifetime(paths.lock) : undefined;
  try { return await planRetainedMove(paths, cotal); } finally { lock?.release(); }
}

{
  const none = await planUnanswered("none"), ended = await planUnanswered("ended"), starting = await planUnanswered("live");
  const isStopped = (plan: typeof none) => !!plan && "busy" in plan && plan.stopped === true;
  check("r4: a service that isn't running is reported as stopped, also when it ended without clearing its record", isStopped(none) && isStopped(ended), { none, ended });
  check("r5: a service process that is alive but doesn't listen yet makes Repair wait, and is not taken for a stopped one",
    !!starting && "busy" in starting && !isStopped(starting), starting);
}

if (process.platform === "linux") {
  const lost = await planAgainst(), older = await planAgainst({ code: "UNKNOWN_FIELD", message: 'unknown request field "holdChanges"' }), busy = await planAgainst({ code: "HANDOFF_BUSY", message: "The background service is syncing account spaces." });
  check("r1: a service that closes the connection without an answer makes Repair wait, and never plans a move that stops agents",
    !!lost.plan && "busy" in lost.plan && /didn't answer/.test(lost.plan.busy) && lost.asked.join() === "daemon-retain-stop", lost);
  check("r2: a service that refuses the request gets the plan without kept agents, asked once",
    older.plan === undefined && older.asked.join() === "daemon-retain-stop", older);
  check("r3: a busy service makes Repair wait with the service's own words",
    !!busy.plan && "busy" in busy.plan && busy.plan.busy === "The background service is syncing account spaces.", busy);
  {
    const h = await harness("l1", async () => true);
    try {
      const { socket, ask } = await h.connect();
      const answer = await ask({ id: "l1", op: "daemon-retain-stop" });
      await h.settle();
      check("l1: the probe runs the real handoff check once, holds it without abort, and answers ok",
        answer.ok === true && h.calls.filter(c => c === "prepare").length === 1 && !h.calls.includes("abort")
          && !h.calls.some(c => c.startsWith("handed:")) && h.closed() === undefined, h.calls);
      socket.destroy();
    } finally { await h.stop(); }
  }
  for (const [label, answer] of [["false", async () => false], ["throw", async () => { throw new Error("another generation transition is in progress"); }]] as const) {
    const h = await harness(`l2-${label}`, answer);
    try {
      const { socket, ask } = await h.connect();
      const reply = await ask({ id: "l2", op: "daemon-retain-stop" });
      await h.settle();
      check(`l2: a probe whose handoff check is ${label} is refused HANDOFF_UNAVAILABLE, and the service keeps running`,
        reply.ok === false && reply.error?.code === "HANDOFF_UNAVAILABLE" && h.closed() === undefined && await h.alive(), { reply, calls: h.calls });
      socket.destroy();
    } finally { await h.stop(); }
  }
  {
    const h = await harness("l3", async () => true);
    try {
      const { socket, ask } = await h.connect();
      const reply = await ask({ id: "l3", op: "daemon-retain-stop", commit: true });
      await h.settle();
      check("l3: a commit with no hold on its connection is refused HANDOFF_NOT_HELD, and the service keeps running",
        reply.ok === false && reply.error?.code === "HANDOFF_NOT_HELD" && h.closed() === undefined && !h.calls.includes("prepare") && await h.alive(),
        { reply, calls: h.calls });
      socket.destroy();
    } finally { await h.stop(); }
  }
  {
    const h = await harness("l4", async () => true);
    try {
      const { socket, ask } = await h.connect();
      await ask({ id: "l4", op: "daemon-retain-stop" });
      socket.destroy();
      await h.settle();
      check("l4: closing the holding connection releases the handoff exactly once, and nothing closes",
        h.calls.filter(c => c === "abort").length === 1 && h.closed() === undefined && await h.alive(), h.calls);
    } finally { await h.stop(); }
  }
  {
    const h = await harness("l5", async () => true, async () => false);
    try {
      const { socket, ask } = await h.connect();
      await ask({ id: "l5a", op: "daemon-retain-stop" });
      const reply = await ask({ id: "l5b", op: "daemon-retain-stop", commit: true });
      await h.settle();
      check("l5: a commit whose re-verification fails is refused HANDOFF_CHANGED, releases the hold, and the service keeps running",
        reply.ok === false && reply.error?.code === "HANDOFF_CHANGED" && h.calls.includes("verify")
          && h.calls.includes("abort") && h.closed() === undefined && await h.alive(), { reply, calls: h.calls });
      socket.destroy();
    } finally { await h.stop(); }
  }
  {
    const h = await harness("l6", async () => true);
    const { socket, ask } = await h.connect();
    await ask({ id: "l6a", op: "daemon-retain-stop" });
    const reply = await ask({ id: "l6b", op: "daemon-retain-stop", commit: true });
    await h.settle();
    check("l6: a held probe then a commit re-verifies and closes the service with the Managers retained",
      reply.ok === true && h.calls.includes("verify") && h.closed() === true && !h.calls.includes("abort"), { reply, calls: h.calls });
    socket.destroy();
    await h.stop().catch(() => {});
  }
  {
    const h = await harness("l7", async () => true);
    const { socket, ask } = await h.connect();
    await ask({ id: "l7a", op: "daemon-stop" });
    await ask({ id: "l7b", op: "daemon-stop", commit: true });
    await h.settle();
    check("l7: a plain daemon-stop commit still closes without retaining the Managers",
      h.closed() === false && !h.calls.includes("prepare"), h.calls);
    socket.destroy();
    await h.stop().catch(() => {});
  }
  {
    const h = await harness("l8", async () => true);
    const a = await h.connect(), b = await h.connect();
    await a.ask({ id: "l8a", op: "daemon-retain-stop" });
    const other = await b.ask({ id: "l8b", op: "daemon-retain-stop" });
    await h.settle();
    const held = !h.calls.includes("abort");
    const commitA = await a.ask({ id: "l8c", op: "daemon-retain-stop", commit: true });
    await h.settle();
    check("l8: while connection A holds, a probe on connection B is refused, and A's hold stays intact",
      other.ok === false && other.error?.code === "HANDOFF_UNAVAILABLE" && h.calls.filter(c => c === "prepare").length === 1 && held && commitA.ok === true && h.closed() === true, { other, calls: h.calls });
    a.socket.destroy(); b.socket.destroy();
    await h.stop().catch(() => {});
  }
  {
    const h = await harness("l9", async () => true);
    const a = await h.connect(), b = await h.connect();
    await a.ask({ id: "l9a", op: "daemon-retain-stop" });
    const stray = await b.ask({ id: "l9b", op: "daemon-retain-stop", commit: true });
    await h.settle();
    const held = !h.calls.includes("abort") && h.closed() === undefined;
    const commitA = await a.ask({ id: "l9c", op: "daemon-retain-stop", commit: true });
    await h.settle();
    check("l9: a commit on connection B after A's probe is refused HANDOFF_NOT_HELD, and A's hold stays intact",
      stray.ok === false && stray.error?.code === "HANDOFF_NOT_HELD" && held && commitA.ok === true && h.closed() === true, { stray, calls: h.calls });
    a.socket.destroy(); b.socket.destroy();
    await h.stop().catch(() => {});
  }
}

finish();
