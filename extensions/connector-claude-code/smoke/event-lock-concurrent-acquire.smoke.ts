/**
 * Two callers that need one principal's event WAL lock at the same moment must both get it.
 *
 * `acquirePrincipalLock` records a lock in its in-process map only after the lock file is created,
 * written and synced. A second acquire of the same path that starts inside that window finds the
 * file, reads this process's own live pid and refuses, as if another emitter held the principal.
 * The Claude connector can make both calls together: closing a turn takes the source position
 * through the delta journal, which takes the lock, while the emitter's own start opens the same
 * journal. A refusal on the first kills the start. A refusal on the second drops the turn's end.
 *
 * Cells 1 to 3 drive the lock with no broker. Cell 4 drives the journal that calls it. Cell 5 runs
 * the shipped hook handler and event plane against a real broker, with a Stop that reaches the
 * connector before SessionStart, which is the order the handler defers and then replays.
 *
 * What is not driven here: a Stop that reaches a plane whose first start is already running and
 * slow. The suite cannot slow that start without a seam in the product, so cells 1 to 4 carry it.
 *
 * Run: pnpm smoke:event-lock-concurrent-acquire   (cell 5 needs nats-server on PATH)
 */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, isReachable, seedChannelRegistry, type CotalMessage } from "@cotal-ai/core";
import {
  MeshAgent,
  acquirePrincipalLock,
  configFromEnv,
  ensureEventWalDir,
  isAguiFramePart,
  parseAguiFrame,
  type AguiEvent,
  type HookEvent,
  type PrincipalLock,
} from "@cotal-ai/connector-core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { StreamJournal } from "../src/claude-stream.js";
import { createClaudeEventPlane } from "../src/claude-events.js";
import { createClaudeHandle } from "../src/hooks.js";

// Cell 5 reads a seat's config from the environment. Drop the runner's COTAL_ keys at module scope
// before that read, so the seat gets only what the cell sets.
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];

const { check, finish, failed } = createSuite();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown };
const settle = <T>(p: Promise<T>): Promise<Outcome<T>> =>
  p.then((value) => ({ ok: true as const, value }), (error: unknown) => ({ ok: false as const, error }));
const say = <T>(o: Outcome<T>): string =>
  o.ok ? "resolved" : `rejected with ${o.error instanceof Error ? `${o.error.name}: ${o.error.message}` : String(o.error)}`;
const sameLock = (a: Outcome<PrincipalLock>, b: Outcome<PrincipalLock>): boolean => a.ok && b.ok && a.value === b.value;

async function until(read: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (!read()) {
    if (Date.now() > deadline) return false;
    await sleep(50);
  }
  return true;
}

const scratch: string[] = [];
const held: PrincipalLock[] = [];
const dirOf = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(dir);
  return dir;
};

try {
  // ---- 1. Two acquires of one principal lock, started together.
  const pairPath = join(dirOf("event-lock-pair-"), ".lock");
  const [first, second] = await Promise.all([settle(acquirePrincipalLock(pairPath)), settle(acquirePrincipalLock(pairPath))]);
  for (const o of [first, second]) if (o.ok) held.push(o.value);
  check("1: two acquires of one principal lock, started together, both resolve to the same lock",
    sameLock(first, second), `first ${say(first)}; second ${say(second)}`);

  const walRoot = dirOf("event-lock-wal-");
  const walOpts = { workspaceRoot: walRoot, space: "main", principal: "owner.pair", threadId: "sess-pair" };
  const [wa, wb] = await Promise.all([settle(ensureEventWalDir(walOpts)), settle(ensureEventWalDir(walOpts))]);
  for (const o of [wa, wb]) if (o.ok) held.push(o.value.lock);
  check("1b: two ensureEventWalDir calls for one principal, started together, both resolve to the same lock",
    wa.ok && wb.ok && wa.value.lock === wb.value.lock, `first ${say(wa)}; second ${say(wb)}`);

  // ---- 2. Control: a second acquire after the first resolved.
  const seqPath = join(dirOf("event-lock-seq-"), ".lock");
  const one = await settle(acquirePrincipalLock(seqPath));
  const two = await settle(acquirePrincipalLock(seqPath));
  for (const o of [one, two]) if (o.ok) held.push(o.value);
  check("2: a second acquire after the first resolved returns the same lock",
    sameLock(one, two), `first ${say(one)}; second ${say(two)}`);

  // ---- 3. Guard: a lock held by a different live process is refused, however it is asked.
  const foreignPath = join(dirOf("event-lock-foreign-"), ".lock");
  const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  try {
    await once(owner, "spawn");
    const record = JSON.stringify({ pid: owner.pid, host: hostname(), token: "other-owner", acquiredAt: "now" });
    writeFileSync(foreignPath, record, { mode: 0o600 });
    const refused = await settle(acquirePrincipalLock(foreignPath));
    check("3: a lock whose recorded owner is another live process is refused",
      !refused.ok && refused.error instanceof Error && refused.error.message.includes(`pid ${owner.pid} `)
        && refused.error.message.includes("is still running"), say(refused));
    const [fa, fb] = await Promise.all([settle(acquirePrincipalLock(foreignPath)), settle(acquirePrincipalLock(foreignPath))]);
    check("3b: two acquires together against that owner are both refused",
      !fa.ok && !fb.ok, `first ${say(fa)}; second ${say(fb)}`);
    check("3c: the refusals left the other process's record in place",
      readFileSync(foreignPath, "utf8") === record, readFileSync(foreignPath, "utf8"));
    owner.kill("SIGKILL");
    await once(owner, "exit");
    const reclaimed = await settle(acquirePrincipalLock(foreignPath));
    if (reclaimed.ok) held.push(reclaimed.value);
    check("3d: once that owner is gone, the next acquire reclaims the lock", reclaimed.ok, say(reclaimed));
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) {
      owner.kill("SIGKILL");
      await once(owner, "exit");
    }
  }

  // ---- 4. The journal the connector opens from two places at once.
  const journalRoot = dirOf("event-lock-journal-");
  let pathCalls = 0;
  const journal = new StreamJournal({
    path: async (threadId) => {
      pathCalls++;
      const location = await ensureEventWalDir({ workspaceRoot: journalRoot, space: "main", principal: "owner.journal", threadId });
      held.push(location.lock);
      return location.deltaJournalPath;
    },
    wake: () => {},
  });
  try {
    const transcriptPath = join(journalRoot, "sess-journal.jsonl");
    const [ja, jb] = await Promise.all([settle(journal.open(transcriptPath)), settle(journal.open(transcriptPath))]);
    check("4: two opens of one transcript's journal, in flight together, both resolve",
      ja.ok && jb.ok && ja.value.journalPath === jb.value.journalPath, `first ${say(ja)}; second ${say(jb)}`);
    check("4b: the journal asks for its path, which takes the lock, once for those two opens",
      pathCalls === 1, `the path callback ran ${pathCalls} times`);
  } finally {
    journal.close();
  }

  // ---- 5. The shipped hook handler and event plane, a Stop before SessionStart.
  const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
  scratch.push(dir);
  mkdirSync(join(dir, "ws"));
  const PORT = await freePort();
  const servers = `nats://127.0.0.1:${PORT}`;
  const SPACE = "evlockrace";
  const CHANNEL = "events.local.seat";
  const THREAD = "sess-lock-race";
  const transcript = join(dir, `${THREAD}.jsonl`);
  const broker = spawn("nats-server", ["-js", "-p", String(PORT), "-sd", join(dir, "js")], { stdio: "ignore" });
  const releaseBroker = teardownOnSignal(broker, dir);
  const stderrLines: string[] = [];
  const realWrite = process.stderr.write;
  process.stderr.write = ((chunk: unknown) => { stderrLines.push(String(chunk)); return true; }) as typeof process.stderr.write;
  const saved = { ...process.env };
  Object.assign(process.env, {
    COTAL_NAME: "Seat", COTAL_ID: "seat", COTAL_SPACE: SPACE, COTAL_SERVERS: servers,
    COTAL_ROLE: "generalist", COTAL_EVENTS: "1", COTAL_WORKSPACE_ROOT: join(dir, "ws"),
  });
  const config = configFromEnv();
  config.connector = "claude";
  const agent = new MeshAgent(config);
  agent.on("error", () => {});
  const plane = createClaudeEventPlane(agent, config, process.env);
  const claude = createClaudeHandle({ events: () => plane.events });
  const hook = (ev: Record<string, unknown>) => claude.handle(agent, { transcript_path: transcript, session_id: THREAD, ...ev } as HookEvent);
  const record = (o: Record<string, unknown>): string =>
    JSON.stringify({ sessionId: THREAD, timestamp: new Date().toISOString(), ...o }) + "\n";
  let reader: CotalEndpoint | undefined;
  try {
    await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
    await seedChannelRegistry({ servers, space: SPACE, file: { defaults: { replay: false }, channels: { [CHANNEL]: { replay: true } } } });
    agent.start();
    check("5-setup: control: the seat connects to the broker", await until(() => agent.connected && agent.transportConnected, 15_000));

    writeFileSync(transcript,
      record({ type: "user", uuid: "u-1", promptId: "prompt-1", origin: { kind: "human" }, message: { content: "prompt 1" } }) +
      record({ type: "assistant", uuid: "a-1", message: { id: "msg-1", content: [{ type: "text", text: "answer-1" }] } }));
    await hook({ hook_event_name: "Stop" });
    await hook({ hook_event_name: "SessionStart", source: "startup" });
    await plane.events.settled();
    await sleep(1_500);
    await plane.events.settled();

    const seen: AguiEvent[] = [];
    reader = new CotalEndpoint({ space: SPACE, servers, card: { name: "Reader", kind: "agent", id: "reader" }, channels: [CHANNEL] });
    reader.on("error", () => {});
    reader.on("message", (m: CotalMessage) => {
      if (m.channel === CHANNEL) seen.push(...m.parts.filter(isAguiFramePart).flatMap((p) => parseAguiFrame(p).events));
    });
    await reader.start();
    await until(() => seen.some((e) => e.type === "RUN_FINISHED" || e.type === "RUN_ERROR"), 8_000);
    await sleep(1_000);
    const types: string[] = seen.map((e) => String(e.type));
    const closes = types.filter((t) => t === "RUN_FINISHED" || t === "RUN_ERROR");
    const stopped = stderrLines.filter((l) => l.includes("AG-UI emitter stopped"));
    check("5: control: the run's opening and its answer reach the channel", types.includes("RUN_STARTED") && types.includes("TEXT_MESSAGE_CONTENT"), types);
    check("5a: a Stop that reaches the connector before SessionStart ends the run with one terminal",
      closes.length === 1, `${closes.length} terminals in: ${types.join(" ")}`);
    check("5b: and the emitter is not stopped and restarted on the way",
      stopped.length === 0, stopped.map((l) => l.trim()));
  } finally {
    process.stderr.write = realWrite;
    await reader?.stop().catch(() => {});
    plane.stop();
    await plane.events.close().catch(() => {});
    await agent.stop().catch(() => {});
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    broker.kill("SIGKILL");
    await sleep(150);
    releaseBroker();
  }
} finally {
  for (const lock of held) await lock.release().catch(() => {});
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
}
finish();
process.exit(failed() > 0 ? 1 : 0);
