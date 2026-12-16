/** The daemon serves the acknowledgement of a final result: it counts a request that asked for one until the
 *  same connection names it, and counts it unacknowledged when the connection goes first or the window ends. */
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { openVerified, readLine } from "../daemon/client.js";
import { DAEMON_ACK_WINDOW_MS, type DaemonStatus } from "../daemon/protocol.js";
import { serveDaemon, type DaemonRequestWorker } from "../daemon/server.js";
import { createSuite } from "./sentinel.mjs";

if (process.platform !== "linux") skipSuite("daemon-ack-serving: live Linux socket only");
const { check, finish } = createSuite();
const root = mkdtempSync(join(tmpdir(), "ack-serving-"));
for (const dir of ["home", "cotal"]) mkdirSync(join(root, dir), { mode: 0o700 });
const runtime = mkdtempSync("/tmp/ack-rt-");
const paths = daemonPathsFor(join(root, "cotal"), { XDG_RUNTIME_DIR: runtime });

// A worker that answers every mutation at once and records what it was handed.
const handed: string[] = [];
// Requests whose id starts "held" get no answer until the suite releases them, so a request can sit with the worker.
const held = new Map<string, () => void>();
const status = (): DaemonStatus => ({ state: "ready", protocol: 1, pid: process.pid, version: "0.0.0-ack", startedAt: "2026-12-14T00:00:00.000Z", uptimeMs: 0 });
const unexpected = () => { throw new Error("unexpected call to the recording worker"); };
const worker: DaemonRequestWorker = { status, snapshotStatus: async () => status(), start() {}, close: async () => {}, settled: async () => {},
  cancelLogin: unexpected, holdServiceAdmission: unexpected, generationSeats: unexpected, prepareHostedHandoff: unexpected,
  abortHostedHandoff: unexpected, generationPending: unexpected, prepareGenerationRestart: unexpected, abortGenerationRestart: unexpected,
  handle(request, connection) {
    handed.push(`${request.op}:${request.id}`);
    if (request.id.startsWith("held") && request.op !== "status") {
      held.set(request.id, () => connection.replyTask(connection.write({ v: 1, id: request.id, ok: true, result: status() })));
      return;
    }
    // An id names the answer: "unknown" is the owner's lost-outcome frame, "refused" an ordinary refusal.
    const answer = request.id.startsWith("unknown")
      ? { v: 1 as const, id: request.id, ok: false as const, error: { code: "OPERATION_UNKNOWN" as const, outcome: "unknown" as const, message: "the worker did not answer" } }
      : request.id.startsWith("refused")
        ? { v: 1 as const, id: request.id, ok: false as const, error: { code: "MANAGER_UNAVAILABLE" as const, message: "no such agent" } }
        : { v: 1 as const, id: request.id, ok: true as const, result: status() };
    connection.replyTask(connection.write(answer));
  },
};
const daemon = await serveDaemon({ paths, sessionDir: join(root, "cotal"), version: "0.0.0-ack", worker: async () => worker });

type Frame = { ok: boolean; id?: string; result?: Record<string, unknown>; error?: { code: string; message?: string } };
type Socket = Awaited<ReturnType<typeof openVerified>>;
const send = (socket: Socket, frame: Record<string, unknown>) => socket.write(`${JSON.stringify({ v: 1, ...frame })}\n`);
const ask = async (socket: Socket, frame: Record<string, unknown>) => { send(socket, frame); return JSON.parse(await readLine(socket, 10_000)) as Frame; };
/** For an ack that must be refused: an accepted ack gets no reply, so silence reads as a failing frame instead of stopping the suite. */
const askRefused = async (socket: Socket, frame: Record<string, unknown>): Promise<Frame> => {
  send(socket, frame);
  try { return JSON.parse(await readLine(socket, 2_000)) as Frame; }
  catch (error) { return { ok: true, error: { code: "NO_REPLY", message: error instanceof Error ? error.message : String(error) } }; }
};
const counts = async () => {
  const socket = await openVerified({ paths });
  try {
    const read = await ask(socket, { id: "count", op: "status" });
    const handoff = read.result?.handoff as { unsettled?: unknown; unacknowledged?: unknown } | undefined;
    return { advertised: read.result?.acknowledgement, unsettled: handoff?.unsettled, unacknowledged: handoff?.unacknowledged };
  } finally { socket.destroy(); }
};
const silentFor = (socket: Socket, ms: number) => new Promise<boolean>(resolve => {
  const heard = () => { clearTimeout(timer); resolve(false); };
  const timer = setTimeout(() => { socket.off("data", heard); resolve(true); }, ms);
  socket.once("data", heard);
});
const stop = (id: string) => ({ id, op: "agent-stop", space: "work", lifecycleUid: "seat-1", ack: true });
type Counts = Awaited<ReturnType<typeof counts>>;
// The acknowledgement window is the daemon's own chosen value; the 2 s bound on a refused ack's reply is the suite's.
const ACK_WINDOW_MS = DAEMON_ACK_WINDOW_MS;
const SETTLE_DEADLINE_MS = 5_000;
const WINDOW_MARGIN_MS = 5_000;
/** Read counts until `want` holds or the deadline passes; the last reading is returned either way, for the failure line. */
const until = async (want: (read: Counts) => boolean, deadlineMs: number): Promise<{ ok: boolean; read: Counts }> => {
  const end = Date.now() + deadlineMs;
  let read = await counts();
  while (!want(read) && Date.now() < end) { await pause(100); read = await counts(); }
  return { ok: want(read), read };
};
const shown = (read: Counts) => `counts read: ${JSON.stringify(read)}`;
/** A count read as a number for arithmetic; a missing or non-numeric value reads as NaN, so no sum built on it can match. */
const numberOf = (value: unknown): number => typeof value === "number" ? value : Number.NaN;

try {
  check("the acknowledgement window is the ruled 5000 ms", DAEMON_ACK_WINDOW_MS === 5_000, DAEMON_ACK_WINDOW_MS);
  const start = await counts();
  check("status advertises the acknowledgement and starts with nothing unsettled",
    start.advertised === 1 && start.unsettled === 0 && start.unacknowledged === 0, shown(start));

  // Acknowledged on the same connection: served, counted until the ack, then settled.
  const a = await openVerified({ paths });
  const served = await ask(a, stop("a1"));
  check("a request that asks for an acknowledgement is served by the worker", served.ok === true && served.id === "a1" && handed.includes("agent-stop:a1"), served);
  const awaiting = await counts();
  check("a second connection sees the request awaiting its acknowledgement", awaiting.unsettled === 1 && awaiting.unacknowledged === 0, shown(awaiting));
  send(a, { id: "a1-ack", op: "ack", of: "a1" });
  check("an ack naming this connection's own pending request gets no reply", await silentFor(a, 500));
  const repeatAnswer = await askRefused(a, { id: "a1-again", op: "ack", of: "a1" });
  a.destroy();
  const settled = await until(read => read.unsettled === 0 && read.unacknowledged === 0, SETTLE_DEADLINE_MS);
  check("the acknowledged request settles, and the close after the ack is not counted against it", settled.ok, shown(settled.read));

  // An ack that names anything but this connection's own pending request gets one refusal, the same bytes whatever it named,
  // so the answer cannot tell another connection's request from one nobody sent.
  // A fixed pause, not a poll: these cells assert that nothing changes, and a poll for "unchanged" would pass at once.
  const NO_PENDING = "of names no request awaiting an acknowledgement on this connection";
  const b = await openVerified({ paths });
  await ask(b, stop("b1"));
  const other = await openVerified({ paths });
  const foreignAnswer = await askRefused(other, { id: "other-ack", op: "ack", of: "b1" });
  await pause(300);
  const foreign = await counts();
  check("an ack naming another connection's request is refused with BAD_FIELD and settles nothing",
    foreignAnswer.ok === false && foreignAnswer.error?.code === "BAD_FIELD" && foreign.unsettled === 1 && foreign.unacknowledged === 0, [foreignAnswer, shown(foreign)]);
  const nobodyAnswer = await askRefused(b, { id: "b-wrong", op: "ack", of: "never-sent" });
  await pause(300);
  const wrong = await counts();
  check("an ack naming a request nobody sent is refused with BAD_FIELD and settles nothing",
    nobodyAnswer.ok === false && nobodyAnswer.error?.code === "BAD_FIELD" && wrong.unsettled === 1, [nobodyAnswer, shown(wrong)]);
  const withoutOwnId = (frame: Frame) => JSON.stringify({ ...frame, id: "<ack>" });
  check("the two refusals are the same bytes apart from the echoed ack id",
    foreignAnswer.error?.code === "BAD_FIELD" && foreignAnswer.error?.message === NO_PENDING && withoutOwnId(foreignAnswer) === withoutOwnId(nobodyAnswer),
    [withoutOwnId(foreignAnswer), withoutOwnId(nobodyAnswer)]);
  // The window ends ACK_WINDOW_MS after the final frame was written, so read from then up to a stated margin.
  await pause(ACK_WINDOW_MS);
  const expired = await until(read => read.unsettled === 0 && read.unacknowledged === 1, WINDOW_MARGIN_MS);
  check("a request whose window ends without its ack is counted unacknowledged", expired.ok, shown(expired.read));
  // The connection's own request, after its window: answered as if nobody had sent it. Reuses b1, so no extra wait.
  const lateAnswer = await askRefused(b, { id: "b1-late", op: "ack", of: "b1" });
  // The connection's own request that asked for no acknowledgement.
  await ask(b, { id: "b-plain", op: "agent-stop", space: "work", lifecycleUid: "seat-1" });
  const plainAnswer = await askRefused(b, { id: "b-plain-ack", op: "ack", of: "b-plain" });
  const sameAsNobody = (label: string, answer: Frame) =>
    check(`an ack naming ${label} gets the same refusal as one naming a request nobody sent`,
      answer.error?.code === "BAD_FIELD" && withoutOwnId(answer) === withoutOwnId(nobodyAnswer), [withoutOwnId(answer), withoutOwnId(nobodyAnswer)]);
  sameAsNobody("this connection's already acknowledged request", repeatAnswer);
  sameAsNobody("this connection's request that asked for no acknowledgement", plainAnswer);
  sameAsNobody("this connection's request whose window has ended", lateAnswer);
  other.destroy(); b.destroy();

  // The connection goes before the ack: unacknowledged at once, never replayed.
  const c = await openVerified({ paths });
  await ask(c, stop("c1"));
  c.destroy();
  const lost = await until(read => read.unsettled === 0 && read.unacknowledged === 2, SETTLE_DEADLINE_MS);
  check("a connection that closes before its ack leaves the request unacknowledged", lost.ok, shown(lost.read));
  check("an unacknowledged request is never handed to the worker again", handed.filter(entry => entry === "agent-stop:c1").length === 1, handed);

  // A request that did not ask for an acknowledgement is not counted. Negative reading, so a fixed pause.
  const d = await openVerified({ paths });
  await ask(d, { id: "d1", op: "agent-stop", space: "work", lifecycleUid: "seat-1" });
  d.destroy();
  await pause(300);
  const plain = await counts();
  check("a request without ack is served and never counted", plain.unsettled === 0 && plain.unacknowledged === 2 && handed.includes("agent-stop:d1"), shown(plain));

  // A refusal is a final result the client can act on; an unknown outcome is not, even when acknowledged.
  const f = await openVerified({ paths });
  const refused = await ask(f, stop("refused-1"));
  send(f, { id: "refused-ack", op: "ack", of: "refused-1" });
  const g = await openVerified({ paths });
  const unknown = await ask(g, stop("unknown-1"));
  send(g, { id: "unknown-ack", op: "ack", of: "unknown-1" });
  // Both connections close after their acks; the unknown outcome then counts unacknowledged at once, however it was acknowledged.
  await pause(300);
  f.destroy(); g.destroy();
  const outcomes = await until(read => read.unsettled === 0 && read.unacknowledged === 3, SETTLE_DEADLINE_MS);
  check("an acknowledged refusal settles", refused.ok === false && outcomes.read.unsettled === 0, shown(outcomes.read));
  check("an acknowledged unknown outcome is never counted as settled work", unknown.error?.code === "OPERATION_UNKNOWN" && outcomes.ok, shown(outcomes.read));

  const e = await openVerified({ paths });
  const handoff = await ask(e, { id: "e1", op: "daemon-handoff" });
  e.destroy();
  check("the handoff request is answered as not served", handoff.ok === false && handoff.error?.code === "UNKNOWN_OP" && !handed.some(entry => entry.startsWith("daemon-handoff")), handoff);

  // A second request that reuses an id still awaiting its acknowledgement on the same connection is refused before
  // any worker call, so each counted request is served once and the counts cannot drift. Read as deltas.
  const DUPLICATE = "id names a request already awaiting an acknowledgement on this connection";
  const beforeDuplicate = await counts();
  const h = await openVerified({ paths });
  const firstDuplicate = await ask(h, stop("dup-1"));
  const secondDuplicate = await ask(h, stop("dup-1"));
  // The scope: a request without ack that reuses the pending id is served as today and changes no count.
  const plainDuplicate = await ask(h, { id: "dup-1", op: "agent-stop", space: "work", lifecycleUid: "seat-1" });
  const bothFinal = await counts();
  await pause(ACK_WINDOW_MS);
  const afterWindow = await until(read => read.unacknowledged === numberOf(beforeDuplicate.unacknowledged) + 1, WINDOW_MARGIN_MS);
  h.destroy();
  check("a second request that reuses a pending id on the same connection is refused and the counts stay right",
    firstDuplicate.ok === true && secondDuplicate.ok === false && secondDuplicate.error?.code === "BAD_FIELD" && secondDuplicate.error?.message === DUPLICATE
      && plainDuplicate.ok === true && handed.filter(entry => entry === "agent-stop:dup-1").length === 2
      && bothFinal.unsettled === numberOf(beforeDuplicate.unsettled) + 1 && afterWindow.ok && afterWindow.read.unsettled === beforeDuplicate.unsettled,
    { second: secondDuplicate, plain: plainDuplicate, handed: handed.filter(entry => entry === "agent-stop:dup-1").length, before: beforeDuplicate, bothFinal, afterWindow: afterWindow.read });

  // After the refusal, the first request's own ack still settles it, and only it.
  const beforeAcked = await counts();
  const k = await openVerified({ paths });
  const firstAcked = await ask(k, stop("dup-2"));
  const refusedAcked = await ask(k, stop("dup-2"));
  send(k, { id: "dup-2-ack", op: "ack", of: "dup-2" });
  const ackSilent = await silentFor(k, 500);
  const afterAck = await until(read => read.unsettled === beforeAcked.unsettled, SETTLE_DEADLINE_MS);
  k.destroy();
  check("after a duplicate is refused, the first request's ack settles it and the counts stay right",
    firstAcked.ok === true && refusedAcked.ok === false && refusedAcked.error?.code === "BAD_FIELD" && ackSilent
      && afterAck.ok && afterAck.read.unacknowledged === beforeAcked.unacknowledged
      && handed.filter(entry => entry === "agent-stop:dup-2").length === 1,
    { refused: refusedAcked, ackSilent, before: beforeAcked, after: afterAck.read, handed: handed.filter(entry => entry === "agent-stop:dup-2").length });

  // While the first request is still with the worker, nothing but its own final frame may open its window:
  // not the refusal of a duplicate, and not a refusal of a malformed request that carries the same id.
  const NO_PENDING_ACK = "of names no request awaiting an acknowledgement on this connection";
  // Each intruder is answered at once under the held request's id; only the worker's answer to that request may open its window.
  for (const [label, id, intruder] of [
    ["a refused duplicate", "held-dup", { op: "agent-stop", space: "work", lifecycleUid: "seat-1", ack: true }],
    ["a refused malformed request", "held-bad", { op: "agent-stop", space: "work", ack: true }],
    ["an ack whose own id is the held request's", "held-ackid", { op: "ack", of: "nothing-pending" }],
    ["a plain status request", "held-status", { op: "status" }],
  ] as const) {
    const beforeHeld = await counts();
    const m = await openVerified({ paths });
    send(m, stop(id));
    await until(() => held.has(id), SETTLE_DEADLINE_MS);
    const refusal = await askRefused(m, { id, ...intruder });
    // A plain status request is answered, not refused; every other intruder is refused.
    const intruderAnswered = intruder.op === "status" ? refusal.ok === true : refusal.ok === false;
    const early = await askRefused(m, { id: `${id}-early-ack`, op: "ack", of: id });
    const whileHeld = await counts();
    held.get(id)?.();
    const final = JSON.parse(await readLine(m, 10_000)) as Frame;
    send(m, { id: `${id}-ack`, op: "ack", of: id });
    const ackSilent = await silentFor(m, 500);
    const settledHeld = await until(read => read.unsettled === beforeHeld.unsettled, SETTLE_DEADLINE_MS);
    m.destroy();
    check(`while a request is with the worker, ${label} carrying its id opens no window and its ack waits for the real final frame`,
      intruderAnswered && early.error?.code === "BAD_FIELD" && early.error?.message === NO_PENDING_ACK
        && whileHeld.unsettled === numberOf(beforeHeld.unsettled) + 1 && whileHeld.unacknowledged === beforeHeld.unacknowledged
        && final.ok === true && final.id === id && ackSilent
        && settledHeld.ok && settledHeld.read.unacknowledged === beforeHeld.unacknowledged,
      { refusal, early, before: beforeHeld, whileHeld, final, ackSilent, after: settledHeld.read });
  }

  // The status counts and nothing else: no request id, no op payload, no third member.
  const probe = await openVerified({ paths });
  await ask(probe, { id: "zq-probe-41", op: "agent-stop", space: "zq-space-41", lifecycleUid: "zq-seat-41", ack: true });
  const whole = await ask(probe, { id: "zq-read-41", op: "status" });
  probe.destroy();
  const handoffMember = whole.result?.handoff as Record<string, unknown> | undefined;
  const serialized = JSON.stringify(whole.result ?? {});
  const count = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 0;
  check("the status carries counts only, with no request id or op value",
    whole.result?.acknowledgement === 1 && handoffMember !== undefined
      && JSON.stringify(Object.keys(handoffMember).sort()) === JSON.stringify(["unacknowledged", "unsettled"])
      && count(handoffMember.unsettled) && count(handoffMember.unacknowledged)
      && !["zq-probe-41", "zq-space-41", "zq-seat-41"].some(value => serialized.includes(value)),
    { acknowledgement: whole.result?.acknowledgement, handoff: handoffMember });
} finally {
  await daemon.close();
}
finish();
