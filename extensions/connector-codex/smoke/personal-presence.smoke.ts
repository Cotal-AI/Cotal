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
import { CotalEndpoint, isReachable } from "@cotal-ai/core";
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
const broker = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", join(dir, "js")], { stdio: "ignore" });
const release = teardownOnSignal(broker, dir);

let turn = 0;
const record = (payload: object) => `${JSON.stringify({ timestamp: new Date().toISOString(), type: "event_msg", payload })}\n`;
const started = () => record({ type: "task_started", turn_id: `turn-${++turn}` });
const ended = (more: object = {}) => record({ type: "task_complete", turn_id: `turn-${turn}`, last_agent_message: null, ...more });
const add = (line: string) => appendFileSync(rollout, line);

const env = { COTAL_ID: "coder", COTAL_NAME: "coder", COTAL_SPACE: space, COTAL_SERVERS: servers, COTAL_WORKSPACE_ROOT: home, COTAL_EVENTS: "1" };
writeFileSync(cli, `console.log(JSON.stringify({ ok: true, env: ${JSON.stringify(env)} }));\n`);
writeFileSync(rollout, record({ type: "session_meta" }) + started() + ended({ error: { message: "from before the connection", codex_error_info: "unauthorized" } }) + started());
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
async function reads(want: { status: string; code?: string; source?: string }) {
  const same = () => { const now = seen(); return now?.status === want.status && now.code === want.code && now.source === want.source; };
  for (let i = 0; i < 100 && !same(); i++) await new Promise((r) => setTimeout(r, 100));
  return { ok: same(), now: seen() };
}
const shows = async (name: string, want: Parameters<typeof reads>[0]) => { const { ok, now } = await reads(want); check(name, ok, now); };

try {
  await awaitBrokerReady(() => isReachable(servers), { servers, attempts: 50, delayMs: 200 });
  await observer.start();
  host.account(undefined, { threadId: THREAD });
  await host.open(THREAD, "coder");
  await shows("the turn that connects a conversation shows as working, and an earlier failure is not shown", { status: "working" });
  add(ended());
  await shows("it is idle when that turn ends", { status: "idle" });
  add(started());
  await shows("a turn shows as working", { status: "working" });
  add(ended());
  await shows("a finished turn shows as idle", { status: "idle" });
  add(started() + ended({ error: { message: "You've hit your usage limit. made-up-words", codex_error_info: "usage_limit_exceeded" } }));
  await shows("a turn stopped by the quota says so", { status: "idle", code: "billing", source: "usageLimitExceeded" });
  check("Codex's own error text is not in presence", !JSON.stringify(observer.getRoster()).includes("made-up-words"), observer.getRoster());
  add(started());
  await shows("the next turn clears it", { status: "working" });
  add(record({ type: "turn_aborted", turn_id: `turn-${turn}`, reason: "interrupted" }));
  await shows("a turn the person stopped is idle with no failure", { status: "idle" });
} catch (error) {
  check("the connected conversation ran to completion", false, (error as Error).stack ?? String(error));
} finally {
  await host.closeAll().catch(() => {});
  await observer.stop().catch(() => {});
  await release();
}
finish();
