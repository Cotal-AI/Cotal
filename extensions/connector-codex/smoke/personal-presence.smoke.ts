/** A connected Codex conversation shows its own turns to the space: working while one runs, idle after it,
 *  and the kind of failure when Codex records one. The broker is real and open, and the shipped host and
 *  publisher run; the approved identity and Codex's rollout are fixtures. `smoke:personal-codex-local:live`
 *  drives a real Codex.
 *
 *  Run: pnpm smoke:codex-personal-presence */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CotalEndpoint, isReachable, type PresenceCondition } from "@cotal-ai/core";
import { showConnectedTurns } from "@cotal-ai/connector-core";
import { SMOKE_BROKER_TOKEN, awaitBrokerReady, createSuite, freePort, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { createCodexPersonalHost } from "../src/personal-host.js";

for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_")) delete process.env[key];
const { check, finish } = createSuite();
const THREAD = "personal-presence-thread";
const dir = mkdtempSync(join(tmpdir(), SMOKE_BROKER_TOKEN));
const home = join(dir, "home"), project = join(dir, "project"), rollout = join(dir, "rollout.jsonl"), cli = join(dir, "cli.cjs");
for (const path of [home, project]) mkdirSync(path);
const port = await freePort();
const servers = `nats://127.0.0.1:${port}`, space = "personal-presence";
const startBroker = () => spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
let broker = startBroker();
let release = teardownOnSignal(broker, dir);

let turn = 0;
const record = (payload: object) => `${JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload })}\n`;
const started = () => record({ type: "task_started", turn_id: `turn-${++turn}` });
const ended = (more: object = {}) => record({ type: "task_complete", turn_id: `turn-${turn}`, last_agent_message: null, ...more });
const add = (line: string) => appendFileSync(rollout, line);

const env = { COTAL_ID: "coder", COTAL_NAME: "coder", COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_WORKSPACE_ROOT: home, COTAL_EVENTS: "1" };
writeFileSync(cli, `console.log(JSON.stringify({ ok: true, env: ${JSON.stringify(env)} }));\n`);
// The failure is the last record, so a publisher that read it would leave it standing.
writeFileSync(rollout, record({ type: "session_meta" }) + started() + ended({ error: { message: "from before the connection", codex_error_info: "unauthorized" } }));
const host = createCodexPersonalHost({
  cotal: () => [process.execPath, cli], env: { HOME: dir, TMPDIR: dir, PATH: process.env.PATH },
  thread: async (id) => ({ id, cwd: project, path: rollout }),
});
const observer = new CotalEndpoint({ space, servers, channels: [], consume: false, registerPresence: false, watchPresence: true, card: { name: "observer", kind: "endpoint" } });
observer.on("error", () => {});

const seen = () => {
  const row = observer.getRoster().find((p) => p.card.name === "coder");
  return row && { status: row.status, code: row.condition?.code, source: row.condition?.source };
};
/** Wait for the roster to read `want`, and return what it read last. */
async function reads(want: { status: string; code?: string; source?: string }, seconds = 10) {
  const same = () => { const now = seen(); return now?.status === want.status && now.code === want.code && now.source === want.source; };
  for (let i = 0; i < seconds * 10 && !same(); i++) await new Promise((r) => setTimeout(r, 100));
  return { ok: same(), now: seen() };
}
const shows = async (name: string, want: Parameters<typeof reads>[0]) => { const { ok, now } = await reads(want); check(name, ok, now); };

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await observer.start();
  host.account(undefined, { threadId: THREAD });
  await host.open(THREAD, "coder");
  await shows("the turn that connects a conversation shows as working", { status: "working" });
  add(ended());
  await shows("it is idle when that turn ends, and a failure from before the connection is not shown", { status: "idle" });
  add(started());
  await shows("a turn shows as working", { status: "working" });
  add(record({ type: "task_complete", turn_id: "another-turn", error: { codex_error_info: "unauthorized" } }));
  await new Promise((r) => setTimeout(r, 1_500));
  check("the end of another turn does not end it", seen()?.status === "working" && seen()?.code === undefined, seen());
  add(`null\n7\n${JSON.stringify({ timestamp: { toString: null, valueOf: null }, type: "event_msg", payload: { type: "task_complete", turn_id: `turn-${turn}` } })}\n`);
  add(ended());
  await shows("a finished turn shows as idle, also after lines that hold no record", { status: "idle" });
  add(ended({ error: { codex_error_info: "unauthorized" } }) + record({ type: "task_complete", turn_id: "another-turn", error: { codex_error_info: "unauthorized" } }));
  await new Promise((r) => setTimeout(r, 1_500));
  check("an end that comes when no turn runs changes nothing", seen()?.status === "idle" && seen()?.code === undefined, seen());
  add(started());
  await reads({ status: "working" });
  add(`${JSON.stringify({ timestamp: "no time", type: "event_msg", payload: { type: "task_started", turn_id: "turn-without-a-time" } })}\n${ended()}`);
  await shows("a start with no readable time does not take the running turn's place", { status: "idle" });
  add(started());
  await reads({ status: "working" });
  add(record({ type: "turn_aborted", turn_id: null, reason: "interrupted" }));
  await shows("an end that names no turn ends the running one", { status: "idle" });
  add(record({ type: "task_started", turn_id: null }));
  await reads({ status: "working" });
  add(ended());
  await shows("a turn that started without a name ends with the next end", { status: "idle" });
  add(started());
  await reads({ status: "working" });
  add(record({ type: "task_started", turn_id: null }) + record({ type: "task_started", turn_id: "a-second-start" }));
  add(record({ type: "task_complete", turn_id: "a-second-start", error: { codex_error_info: "unauthorized" } }));
  await new Promise((r) => setTimeout(r, 1_500));
  check("a start inside a turn does not take its place", seen()?.status === "working" && seen()?.code === undefined, seen());
  add(ended());
  await shows("and the turn still ends", { status: "idle" });
  add(started() + ended({ error: { message: "You've hit your usage limit. made-up-words", codex_error_info: "usage_limit_exceeded" } }));
  await shows("a turn stopped by the quota says so", { status: "idle", code: "billing", source: "usageLimitExceeded" });
  check("Codex's own error text is not in presence", !JSON.stringify(observer.getRoster()).includes("made-up-words"), observer.getRoster());
  add(started() + ended({ error: { message: "made-up-words", codex_error_info: { http_connection_failed: { http_status_code: 401 } } } }));
  await shows("a refused sign-in is named by its HTTP status", { status: "idle", code: "auth", source: "httpConnectionFailed" });
  add(started());
  await shows("the next turn clears it", { status: "working" });
  add(record({ type: "turn_aborted", turn_id: `turn-${turn}`, reason: "interrupted" }));
  await shows("a turn the person stopped is idle with no failure", { status: "idle" });

  add(started());
  await reads({ status: "working" });
  // A client tries for about 20 seconds to reach the mesh again before it says that the mesh is gone.
  const gone = new Promise<void>((resolve) => observer.on("connection", (e: { connected: boolean }) => { if (!e.connected) resolve(); }));
  broker.kill("SIGKILL");
  await gone;
  release();
  await new Promise((r) => setTimeout(r, 2_000));
  add(`${JSON.stringify({ timestamp: new Date().toISOString(), type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "one moment" }] } })}\n`);
  add(ended({ error: { codex_error_info: "unauthorized" } }));
  await new Promise((r) => setTimeout(r, 12_000)); // A presence write waits 10 seconds for the mesh.
  broker = startBroker();
  release = teardownOnSignal(broker, dir);
  const back = await reads({ status: "idle", code: "auth", source: "unauthorized" }, 60);
  check("a turn that failed while the mesh was away shows its failure when the mesh is back", back.ok, back.now);

  const writes: (string | undefined)[] = [];
  let away = false;
  const turns = showConnectedTurns({
    async setStatus(status: string) { if (away) throw new Error("the mesh is away"); writes.push(status); },
    async setCondition(condition: PresenceCondition | null) { writes.push(condition?.code); },
  });
  away = true;
  turns({ at: 10, ended: true, failure: { code: "auth", since: 10 } });
  away = false;
  turns({ at: 20, ended: false });
  check("a turn's start clears a failure whose idle never went out", writes.join() === "working,auth,,working", writes);
  for (const at of [Number.NaN, Number.POSITIVE_INFINITY]) turns({ at, ended: true });
  turns({ at: 15, ended: true });
  check("an edge with no readable time is left out, and an older one after it too", writes.length === 4, writes);
  turns({ at: 30, ended: true });
  check("the next edge still counts", writes.length === 5 && writes[4] === "idle", writes);
} catch (error) {
  check("the connected conversation ran to completion", false, (error as Error).stack ?? String(error));
} finally {
  await host.closeAll().catch(() => {});
  await observer.stop().catch(() => {});
  await release();
}
finish();
