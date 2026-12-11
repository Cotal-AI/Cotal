/** Numbered chat turns before, during and right after an update from the candidate to candidate+1, with two
 *  running agents. Each turn is a direct message `turn <agent> <n>` sent through `cotal chat --stdio`, the
 *  session a program opens; an answer is a direct message back from that agent that replies to it or carries
 *  the same words. Measured: time to the first useful answer, same session, queued delivery, gaps and
 *  duplicates, and the Manager and connector versions running at each stage. Test-only.
 *
 *  What answers: the rig's stand-in seat, started with `answers`, replies `<pid>:<text>` to every turn. A
 *  scripted or real agent program that answers turns through its connector can take its place, as long as
 *  its answer replies to the turn or repeats its words; nothing here depends on the stand-in's format.
 *
 *  Refusals are counted by their code. The field shapes they are labelled with, for reading only:
 *  OPERATION_UNKNOWN "no reply to manager.chat-session-open within the <n>ms budget" (exit 3),
 *  DEPENDENCY_UNAVAILABLE "Cotal update did not finish within <n> seconds; retry once it finishes",
 *  TARGET_UNAVAILABLE "mesh accepted the connection but is not answering". */
import { spawn, type ChildProcess } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import "@cotal-ai/smoke-kit";
import { check, promptLine, startRig, type Cell, type Rig } from "./old-release-update.js";
import { loadedConnectorSets, loadedVersion, type Pair } from "./old-release-update-next.js";

const windows = process.platform === "win32";
const AGENTS = ["research", "research_2"] as const;
const READ_MS = 120_000;
const FIELD_SHAPES: ReadonlyArray<readonly [RegExp, string]> = [
  [/no reply to manager\.chat-session-open within the \d+ms budget/, "chat-session-open budget"],
  [/Cotal update did not finish within \d+ seconds/, "update closure wait"],
  [/accepted the connection but is not answering/, "mesh not answering"],
];

/** What the chat cells need from a rig: where its CLI is, how to run it, its agents, and the versions running now. */
export interface ChatRig {
  prefix: string; root: string; env: NodeJS.ProcessEnv; space: string;
  cotal: Rig["cotal"]; seats: Rig["seats"];
  versions(label: string): Promise<unknown>;
}

type ChatRecord = { schemaVersion: 1; type: string; id?: string | null; outcome?: string; result?: any; error?: { code?: string; message?: string }; message?: any };
type Turn = { agent: string; n: number; session: string; sentAt: number; outcome: string; code?: string; message?: string; messageId?: string; answeredAt?: number; answers: number; stage: string };

const shapeOf = (text: string | undefined): string | null => FIELD_SHAPES.find(([pattern]) => pattern.test(text ?? ""))?.[1] ?? null;
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** One `cotal chat --stdio` process: requests by id, every record it wrote, and how it ended. */
class ChatProbe {
  readonly turns: Turn[] = [];
  readonly startedAt = Date.now();
  opened?: { at: number; sessionId: string };
  ended?: { at: number; code: number | null; signal: string | null; stderr: string };
  private readonly proc: ChildProcess;
  private readonly waiting = new Map<string, (record: ChatRecord | undefined) => void>();
  private stderr = "";
  private next = 0;

  constructor(rig: Pick<ChatRig, "prefix" | "root" | "env" | "space">, readonly name: string) {
    const launcher = windows ? join(rig.prefix, "cotal.cmd") : join(rig.prefix, "bin/cotal");
    const argv = ["chat", "--stdio", "--space", rig.space, "--name", name];
    const options = { cwd: join(rig.root, "project"), env: rig.env, windowsHide: true };
    this.proc = windows ? spawn("cmd.exe", ["/d", "/s", "/c", launcher, ...argv], options) : spawn(launcher, argv, options);
    let pending = "";
    this.proc.stdout?.on("data", bytes => {
      pending += bytes;
      for (let at = pending.indexOf("\n"); at >= 0; at = pending.indexOf("\n")) {
        const line = pending.slice(0, at);
        pending = pending.slice(at + 1);
        try { this.receive(JSON.parse(line) as ChatRecord); } catch { /* stdout carries records only */ }
      }
    });
    this.proc.stderr?.on("data", bytes => { this.stderr = (this.stderr + bytes).slice(-2000); });
    this.proc.stdin?.on("error", () => {});
    this.proc.once("close", (code, signal) => {
      this.ended = { at: Date.now(), code, signal, stderr: this.stderr };
      for (const resolve of this.waiting.values()) resolve(undefined);
      this.waiting.clear();
    });
  }

  private receive(record: ChatRecord): void {
    if (record.type === "result" && typeof record.id === "string") { this.waiting.get(record.id)?.(record); this.waiting.delete(record.id); }
    if (record.type === "message" && record.message?.kind === "dm") this.answer(record.message);
  }

  private answer(message: { from?: { name?: string }; replyTo?: string; text?: string }): void {
    for (const turn of this.turns) {
      if (message.from?.name !== turn.agent) continue;
      const words = new RegExp(`(^|[^\\w])${escape(`turn ${turn.agent} ${turn.n}`)}($|[^\\w])`);
      if ((turn.messageId !== undefined && message.replyTo === turn.messageId) || words.test(message.text ?? "")) {
        turn.answers++;
        turn.answeredAt ??= Date.now();
      }
    }
  }

  request(type: string, fields: object, ms = 60_000): Promise<ChatRecord | undefined> {
    const stdin = this.proc.stdin;
    if (this.ended || !stdin) return Promise.resolve(undefined);
    const id = `r${++this.next}`;
    return new Promise(resolve => {
      const timer = setTimeout(() => { this.waiting.delete(id); resolve(undefined); }, ms);
      this.waiting.set(id, record => { clearTimeout(timer); resolve(record); });
      stdin.write(`${JSON.stringify({ schemaVersion: 1, id, type, ...fields })}\n`);
    });
  }

  /** The session is open once it answers a connection request; its lifecycle UID names the session. */
  async open(): Promise<boolean> {
    const reply = await this.request("connection", {}, READ_MS);
    if (reply?.outcome === "ok") this.opened = { at: Date.now(), sessionId: String(reply.result?.identity?.lifecycleUid ?? "") };
    return this.opened !== undefined;
  }

  async turn(agent: string, n: number, stage: string): Promise<Turn> {
    const turn: Turn = { agent, n, session: this.name, sentAt: Date.now(), outcome: "not sent", answers: 0, stage };
    this.turns.push(turn);
    const reply = await this.request("dm", { to: agent, text: `turn ${agent} ${n}` });
    turn.outcome = reply?.outcome ?? (this.ended ? "session ended" : "no result");
    turn.code = reply?.error?.code;
    turn.message = reply?.error?.message;
    turn.messageId = reply?.outcome === "stored" ? reply.result?.messageId : undefined;
    return turn;
  }

  async close(): Promise<void> {
    if (this.ended) return;
    this.proc.stdin?.end();
    for (let i = 0; i < 60 && !this.ended; i++) await delay(500);
    if (!this.ended) this.proc.kill("SIGKILL");
  }

  report() {
    return { name: this.name, sessionId: this.opened?.sessionId ?? null, openMs: this.opened ? this.opened.at - this.startedAt : null,
      ended: this.ended ? { code: this.ended.code, signal: this.ended.signal, shape: shapeOf(this.ended.stderr), stderr: this.ended.stderr.slice(-400) } : null };
  }
}

/** Each seat's connector sets, and the given Manager's own loaded version, read from the processes. */
export async function processVersions(rig: Pick<ChatRig, "seats">, label: string, manager: { pid?: number; state?: string; reported?: string } | undefined) {
  const seats = await rig.seats(`${label}: agents`).catch(() => []);
  return { at: Date.now(), manager: manager ? { pid: manager.pid ?? null, state: manager.state ?? null, reported: manager.reported ?? null, loaded: manager.pid ? loadedVersion(manager.pid) ?? null : null } : null,
    seats: seats.map(seat => ({ name: seat.name, pid: seat.pid, sets: seat.pid ? loadedConnectorSets(seat.pid) : [] })) };
}

/** The service-hosted Manager answering for the space, as the service's status names it. */
async function hostedVersions(rig: Rig, label: string) {
  const status = await rig.cotal(`${label}: daemon status`, ["daemon", "status", "--json"], { timeout: 60_000 });
  let row: { pid?: number; managerVersion?: string; state?: string } | undefined;
  try { row = (JSON.parse(status.stdout).result?.managers ?? []).find((m: { space: string }) => m.space === rig.space); } catch { /* not answering */ }
  return processVersions(rig, label, row && { pid: row.pid, state: row.state, reported: row.managerVersion });
}

async function answered(turns: readonly Turn[], ms: number): Promise<boolean> {
  const settled = () => turns.every(turn => turn.outcome !== "stored" || turn.answeredAt !== undefined);
  for (const deadline = Date.now() + ms; Date.now() < deadline && !settled(); ) await delay(250);
  return settled();
}

async function runUpdate(rig: Pick<ChatRig, "cotal">, label: string) {
  const startedAt = Date.now();
  const update = await rig.cotal(label, ["update", "--self"], { timeout: 3_600_000, ...(windows ? {} : { answer: { when: promptLine, with: "n\n", afterMs: 0 } }) });
  const text = update.stdout + update.stderr;
  return { startedAt, endedAt: Date.now(), exit: update.exit, signal: update.signal, text, tail: text.slice(-1200) };
}

/** The lines that tell where an update spent time it charged to no step, each counted, and the whole output. */
const UNCHARGED_LINES = ["Waiting for another updater to release npm's global root", "Another update installed cotal-ai@", "✓ release archives checked",
  "waiting for a Cotal update to finish", "waiting for another cotal command"] as const;
function unchargedLines(text: string): Record<string, number> {
  return Object.fromEntries(UNCHARGED_LINES.map(line => [line, text.split(/\r?\n/).filter(row => row.includes(line)).length]));
}

/** Per session and agent: the turns stored, those never answered, those answered more than once, and whether answers came out of order. */
function sequences(probes: readonly ChatProbe[]) {
  return probes.flatMap(probe => AGENTS.map(agent => {
    const stored = probe.turns.filter(turn => turn.agent === agent && turn.outcome === "stored");
    const order = stored.flatMap(turn => turn.answeredAt === undefined ? [] : [{ n: turn.n, at: turn.answeredAt }]).sort((a, b) => a.at - b.at).map(row => row.n);
    return { session: probe.name, agent, stored: stored.map(turn => turn.n), missing: stored.filter(turn => turn.answers === 0).map(turn => turn.n),
      duplicated: stored.filter(turn => turn.answers > 1).map(turn => turn.n), outOfOrder: order.some((n, i) => i > 0 && n < (order[i - 1] ?? n)) };
  })).filter(row => row.stored.length > 0);
}

function firstAnswerAfter(turns: readonly Turn[], from: number): number | null {
  const at = turns.flatMap(turn => turn.answeredAt === undefined ? [] : [turn.answeredAt]);
  return at.length ? Math.min(...at) - from : null;
}

/** Turns every 3 s on the session opened before the update and, every 21 s, on a newly opened one, until the update exits. */
async function turnsDuring(rig: ChatRig, label: string, old: ChatProbe, probes: ChatProbe[], send: (probe: ChatProbe, stage: string) => Promise<Turn[]>,
  stages: Array<[string, unknown]>, done: () => boolean): Promise<void> {
  for (let tick = 0; !done(); tick++) {
    void send(old, "during");
    if (tick % 7 === 3 && probes.length < 7) {
      const fresh = new ChatProbe(rig, `probe_during_${probes.length}`);
      probes.push(fresh);
      void fresh.open().then(open => open && !done() ? send(fresh, "during") : undefined);
    }
    if (tick % 5 === 0) void rig.versions(`${label} during`).then(sample => stages.push(["during", sample]));
    await delay(3_000);
  }
}

/** Before, during and right after the update: numbered turns on a session opened before it and on new ones.
 *  `activate` makes the update find the target; the rig is closed by the caller. */
export async function measureChatTurns(rig: ChatRig, label: string, activate: () => void): Promise<void> {
  const probes: ChatProbe[] = [];
  const counter = new Map<string, number>(AGENTS.map(agent => [agent, 0]));
  const send = (probe: ChatProbe, stage: string) => Promise.all(AGENTS.map(agent => {
    const n = (counter.get(agent) ?? 0) + 1;
    counter.set(agent, n);
    return probe.turn(agent, n, stage);
  }));
  try {
    const stages: Array<[string, unknown]> = [["before", await rig.versions(`${label} before`)]];
    const old = new ChatProbe(rig, "probe_old");
    probes.push(old);
    check(`${label}: rig: the chat session opened before the update answers its connection request`, await old.open(), old.report());
    const before: Turn[] = [];
    for (let i = 0; i < 3; i++) before.push(...await send(old, "before"));
    check(`${label}: rig: before the update each agent answers every numbered turn`, await answered(before, READ_MS), before);
    activate();
    let done = false;
    const running = runUpdate(rig, `${label} cotal update --self`).finally(() => { done = true; });
    const during = turnsDuring(rig, label, old, probes, send, stages, () => done);
    const update = await running;
    await during;
    console.log(`  ${label} update: ${JSON.stringify({ exit: update.exit, signal: update.signal, elapsedMs: update.endedAt - update.startedAt })}`);
    check(`${label}: rig: the update exits 0`, update.exit === 0, update.tail);
    const afterOld = await send(old, "after");
    const fresh = new ChatProbe(rig, "probe_after");
    probes.push(fresh);
    const freshOpen = await fresh.open();
    const afterNew = freshOpen ? await send(fresh, "after") : [];
    await answered([...afterOld, ...afterNew], READ_MS);
    stages.push(["after", await rig.versions(`${label} after`)]);
    const oldMs = firstAnswerAfter(afterOld, update.endedAt), newMs = firstAnswerAfter(afterNew, update.endedAt);
    console.log(`  ${label} first useful answer after the update exited: ${JSON.stringify({ oldSessionMs: oldMs, newSessionMs: newMs, newSessionOpenMs: fresh.report().openMs })}`);
    check(`${label}: right after the update, the session opened before it gets a useful answer`, oldMs !== null, afterOld);
    check(`${label}: right after the update, a newly opened session gets a useful answer`, freshOpen && newMs !== null, { session: fresh.report(), turns: afterNew });
    await answered(probes.flatMap(probe => probe.turns), READ_MS);
    report(label, probes, stages, update.startedAt);
    check(`${label}: the session opened before the update is the same session after it`, old.opened !== undefined && !old.ended, old.report());
  } finally {
    for (const probe of probes) await probe.close();
  }
}

/** Every turn and session as read, and the requirement checks over them. */
function report(label: string, probes: readonly ChatProbe[], stages: ReadonlyArray<[string, unknown]>, startedAt: number): void {
  const all = probes.flatMap(probe => probe.turns);
  for (const turn of all) console.log(`  ${label} turn: ${JSON.stringify({ ...turn, shape: shapeOf(turn.message), sentAt: turn.sentAt - startedAt, answeredAfterMs: turn.answeredAt === undefined ? null : turn.answeredAt - turn.sentAt })}`);
  for (const [stage, sample] of stages) console.log(`  ${label} versions ${stage}: ${JSON.stringify(sample)}`);
  console.log(`  ${label} sessions: ${JSON.stringify(probes.map(probe => probe.report()))}`);
  const refused = all.filter(turn => turn.stage === "during" && turn.outcome !== "stored")
    .map(turn => ({ session: turn.session, agent: turn.agent, n: turn.n, outcome: turn.outcome, code: turn.code ?? null, shape: shapeOf(turn.message) }));
  const unopened = probes.filter(probe => !probe.opened).map(probe => probe.report());
  check(`${label}: during the update no chat session open and no turn is refused or left unknown`, refused.length === 0 && unopened.length === 0, { refused, unopened });
  const rows = sequences(probes);
  check(`${label}: each agent's numbered turns come back once each, with no gap, in order, on every session`,
    rows.every(row => !row.missing.length && !row.duplicated.length && !row.outOfOrder), rows);
}

/** The user-auth space whose Manager the service hosts: chat sessions open through the auth service. */
export function chatTurnsCell(): Cell {
  const label = "T";
  return {
    name: `${label}: numbered chat turns before, during and right after the update, with two running agents`,
    async run(_work, target) {
      const pair = target as unknown as Pair;
      const rig = await startRig({ source: pair.source, shape: "npm", label: "chat-turns", registry: pair.url, answers: true });
      const restore = pair.configure(rig.home, pair.url);
      try { await measureChatTurns({ ...rig, versions: label => hostedVersions(rig, label) }, label, () => pair.activateTarget()); }
      finally {
        try { restore(); } finally { await rig.close(); }
      }
    },
  };
}

function attemptTiming(): { startedAt?: number; totalMs?: number; exitCode?: number; stepsMs?: Record<string, number>; partsMs?: unknown } | null {
  const home = windows ? join(process.env.LOCALAPPDATA ?? homedir(), "Cotal") : join(homedir(), ".cotal");
  try { return JSON.parse(readFileSync(join(home, "update-attempt.json"), "utf8")).lastAttemptTiming ?? null; } catch { return null; }
}

/** Opens allowed per owner per minute by the auth service's chat-session limit; the churn stays under it. */
const OPEN_LIMIT_PER_MINUTE = 10;
const CHURN_OPEN_SPACING_MS = Math.ceil(60_000 / (OPEN_LIMIT_PER_MINUTE - 2));

/** A burst of opens past the per-owner limit, as its own fact: how many opened and how the rest ended. */
async function overLimitBurst(rig: ChatRig, label: string): Promise<void> {
  const burst = Array.from({ length: OPEN_LIMIT_PER_MINUTE + 2 }, (_, i) => new ChatProbe(rig, `burst_${i}`));
  const opened = await Promise.all(burst.map(probe => probe.open()));
  const ends: Record<string, number> = {};
  for (const probe of burst.filter((_, i) => !opened[i])) {
    const key = probe.ended ? `exit ${probe.ended.code ?? "none"} ${((probe.ended.stderr ?? "").match(/Code: (\w+)/)?.[1]) ?? ""}` : "no answer";
    ends[key] = (ends[key] ?? 0) + 1;
  }
  console.log(`  ${label} over-limit burst: ${JSON.stringify({ attempted: burst.length, opened: opened.filter(Boolean).length, notOpened: ends })}`);
  for (const probe of burst) await probe.close();
}

/** Test-only comparison with the field pattern: five chat processes from 1.5 s after the update begins, each
 *  respawned when it ends, and a second updater started while the first runs. The five share one pace of opens
 *  under the per-owner limit, so a refusal measures the update; a burst past the limit is printed apart. Facts only. */
export function chatChurnCell(): Cell {
  const label = "T churn";
  return {
    name: `${label}: five respawning chat processes and a second updater during the update (comparison, test-only)`,
    async run(_work, target) {
      const pair = target as unknown as Pair;
      const rig = await startRig({ source: pair.source, shape: "npm", label: "chat-churn", registry: pair.url, answers: true });
      const restore = pair.configure(rig.home, pair.url);
      const probes: ChatProbe[] = [];
      try {
        pair.activateTarget();
        let done = false;
        const first = runUpdate(rig, `${label} cotal update --self`).finally(() => { done = true; });
        await delay(1_500);
        let nextOpenAt = Date.now();
        const paced = async () => {
          const wait = Math.max(0, nextOpenAt - Date.now());
          nextOpenAt = Math.max(nextOpenAt, Date.now()) + CHURN_OPEN_SPACING_MS;
          await delay(wait);
        };
        const workers = [0, 1, 2, 3, 4].map(async worker => {
          for (let n = 1; !done; n++) {
            await paced();
            if (done) break;
            const probe = new ChatProbe(rig, `churn_${worker}_${n}`);
            probes.push(probe);
            if (await probe.open()) await answered([await probe.turn("research", n, "during")], 30_000);
            await probe.close();
          }
        });
        // The attempt record keeps the last update to finish, so the first update's timing is read as soon as it exits.
        const firstTimed = first.then(result => ({ result, timing: attemptTiming() }));
        await delay(3_500);
        const second = await runUpdate(rig, `${label} second cotal update --self`);
        const { result: update, timing } = await firstTimed;
        const secondTiming = attemptTiming();
        await Promise.all(workers);
        const turns = probes.flatMap(probe => probe.turns);
        const outcomes: Record<string, number> = {};
        for (const key of turns.map(turn => turn.outcome === "stored" ? "stored" : turn.code ?? turn.outcome)) outcomes[key] = (outcomes[key] ?? 0) + 1;
        // Each session that never answered its connection request, by how its process ended and its last stderr line.
        const unopened: Record<string, { count: number; firstAt: number | null; exampleStderr: string }> = {};
        for (const probe of probes.filter(candidate => !candidate.opened)) {
          const lastLine = (probe.ended?.stderr ?? "").trim().split(/\r?\n/).at(-1) ?? "";
          const key = probe.ended ? `exit ${probe.ended.code ?? "none"} ${probe.ended.signal ?? ""} ${lastLine.replace(/\d+/g, "<n>").slice(0, 200)}` : "still running at close";
          const row = unopened[key] ??= { count: 0, firstAt: probe.ended ? probe.ended.at - update.startedAt : null, exampleStderr: (probe.ended?.stderr ?? "").slice(-600) };
          row.count++;
        }
        const opens = probes.flatMap(probe => probe.opened ? [probe.opened.at - probe.startedAt] : []).sort((a, b) => a - b);
        console.log(`  ${label} first update: ${JSON.stringify({ exit: update.exit, elapsedMs: update.endedAt - update.startedAt, tail: update.tail.slice(-400) })}`);
        console.log(`  ${label} second update: ${JSON.stringify({ exit: second.exit, startedAfterMs: second.startedAt - update.startedAt, elapsedMs: second.endedAt - second.startedAt, lines: unchargedLines(second.text) })}`);
        console.log(`  ${label} second update output:\n${second.text.split(/\r?\n/).map(line => `    | ${line}`).join("\n")}`);
        console.log(`  ${label} first update lines: ${JSON.stringify(unchargedLines(update.text))}`);
        for (const [which, row] of [["first", timing], ["second", secondTiming]] as const) {
          const charged = Object.values(row?.stepsMs ?? {}).reduce((sum, ms) => sum + ms, 0);
          const total = row?.totalMs;
          console.log(`  ${label} lastAttemptTiming read after the ${which} update: ${JSON.stringify({ startedAt: row?.startedAt ?? null, totalMs: total ?? null, exitCode: row?.exitCode ?? null,
            stepsMs: row?.stepsMs ?? null, notInAnyStepMs: total === undefined ? null : total - charged, partsMs: row?.partsMs ?? null })}`);
        }
        console.log(`  ${label} chat sessions that never opened: ${JSON.stringify(unopened)}`);
        console.log(`  ${label} chat: ${JSON.stringify({ openSpacingMs: CHURN_OPEN_SPACING_MS, sessions: probes.length, outcomes, openMsMedian: opens[Math.floor(opens.length / 2)] ?? null, openMsMax: opens.at(-1) ?? null,
          answered: turns.filter(turn => turn.answeredAt !== undefined).length, shapes: probes.flatMap(probe => [shapeOf(probe.ended?.stderr), ...probe.turns.map(turn => shapeOf(turn.message))]).filter(Boolean) })}`);
        check(`${label}: rig: the first update ran to its exit and its timing record was read`, update.exit !== null && timing !== null, { exit: update.exit });
        await delay(61_000);
        await overLimitBurst({ ...rig, versions: async () => null }, label);
      } finally {
        for (const probe of probes) await probe.close();
        try { restore(); } finally { await rig.close(); }
      }
    },
  };
}
