/**
 * Codex ties an owner's turn to the run its event plane shows it in (SPEC 13.22 `sent`, plan 5.3 O1),
 * with no broker: connector-core's real command lane and read-back store, the Codex dispatcher over the
 * shipped driver against the fake app-server in rollout mode, and the shipped mapper reading the
 * rollout the fake writes, joined through {@link CodexSentRuns} as the host joins them.
 *
 * Covered: the tie itself, both orders (the run opens before the `turn/start` answer is known, and
 * after); a run with no owner turn waiting (a mesh or TUI turn) ties nothing; a held half is dropped
 * after the wait; a turn's id reaches the dispatcher from the lane. End to end: an owner's turn is
 * listed by `sent` with the run the mapper opened for it, and a later mesh turn ties nothing.
 *
 * Run: pnpm smoke:codex-sent-run
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { SentOutput } from "@cotal-ai/core";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { createCommandLane } from "../../connector-core/dist/agent-commands.js";
import { createSentStore } from "../../connector-core/dist/sent-store.js";
import { createCodexMapper, type CodexRecord } from "../src/agui-map.js";
import { AppServerDriver } from "../src/app-server.js";
import { withRunOpened } from "../src/codex-events.js";
import { codexCommands } from "../src/commands.js";
import { CodexSentRuns, SENT_RUN_WAIT_MS } from "../src/sent-runs.js";

if (process.platform === "win32") skipSuite("managed Codex agents are POSIX-only");

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 10_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (read()) return true;
  return read();
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

console.log("\nthe tie");
{
  const tied: [string, unknown][] = [];
  let t = 0;
  const runs = new CodexSentRuns((id, run) => tied.push([id, run]), () => t);
  runs.turnStarted("q1", "turn_a");
  runs.runOpened("turn_a", { threadId: "th", runId: "r1" });
  check("an owner turn, then its run: tied", same(tied, [["q1", { threadId: "th", runId: "r1" }]]), tied);
  runs.runOpened("turn_b", { threadId: "th", runId: "r2" });
  runs.turnStarted("q2", "turn_b");
  check("its run, then the owner turn: tied", same(tied.at(-1), ["q2", { threadId: "th", runId: "r2" }]), tied);
  const n = tied.length;
  runs.runOpened("turn_mesh", { threadId: "th", runId: "r3" });
  runs.turnStarted("q3", "turn_other");
  check("a run with no owner turn, and an owner turn with another run, tie nothing", tied.length === n);
  t += SENT_RUN_WAIT_MS + 1;
  runs.runOpened("turn_other", { threadId: "th", runId: "r4" });
  check("a half held past the wait is dropped", tied.length === n, tied);
}

console.log("\nend to end: lane, store, dispatcher, driver, mapper");
const dir = mkdtempSync(join(tmpdir(), "codex-sent-run-"));
const BIN = join(dir, "fake-codex");
writeFileSync(BIN, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("./fake-codex.mjs", import.meta.url))}" "$@"\n`);
chmodSync(BIN, 0o755);
const LOG = join(dir, "fake.jsonl");
Object.assign(process.env, { FAKE_CODEX_LOG: LOG, FAKE_CODEX_ROLLOUT: "1" });
const driver = new AppServerDriver({ cwd: dir, codexHome: dir, configOverrides: [], bin: BIN, log: () => {} });
try {
  await driver.start();
  const store = createSentStore({ authed: true });
  const runs = new CodexSentRuns((id, run) => store.run(id, run));
  const seen: string[] = [];
  const dispatcher = codexCommands(() => driver as never, undefined, (id, turnId) => { seen.push(id); runs.turnStarted(id, turnId); });
  const lane = createCommandLane(dispatcher, () => {}, undefined, store);
  const thread = driver.thread!;
  let n = 0;
  const mapper = createCodexMapper({ threadId: thread, mintRunId: () => `run-${++n}` });
  // The host's own wrapper, as the event binding hands it to the emitter.
  const map = withRunOpened(mapper, (turnId, runId) => runs.runOpened(turnId, { threadId: thread, runId }));
  let read = 0;
  const pump = () => {
    const path = existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { ev: string; path?: string }).find((e) => e.ev === "rollout")?.path : undefined;
    const lines = path && existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : [];
    for (const line of lines.slice(read)) map({ harness: JSON.parse(line) as CodexRecord } as never);
    read = lines.length;
  };
  const ctx = (args: Record<string, unknown>) => ({
    request: { args, id: "E".repeat(64), deadlineMs: 30_000 }, principal: { owner: "u_a", actor: "cody", uid: "u0000000000000000000000000", runtimeId: "rt1" },
    caller: { owner: "u_a", actor: "web", uid: "u1" }, replyFits: () => true, signal: new AbortController().signal,
  }) as never;
  const queued = (await lane.handlers.find((h) => h.command === "turn")!.handler(ctx({ text: "OWNER-WORDS" }))) as { id: string };
  const dispatched = await lane.dispatchNext();
  check("the lane hands the turn's own id to the dispatcher", dispatched === "dispatched" && same(seen, [queued.id]), { dispatched, seen });
  const sentList = async () => (await store.handlers.find((h) => h.command === "sent")!.handler(ctx({}))) as SentOutput;
  const tied = await until(() => { pump(); return false; }, 1500).then(async () => (await sentList()).items.find((x) => x.id === queued.id)?.run);
  check("sent lists the owner's turn with the run the mapper opened for it", same(tied, { threadId: thread, runId: "run-1" }), { tied, list: await sentList() });
  await until(() => !driver.busy, 5000);
  await driver.startTurn("a mesh message");
  await sleep(800);
  pump();
  const list = await sentList();
  check("a later turn that is not the owner's ties nothing and lists nothing", list.items.length === 1 && list.items[0]!.run?.runId === "run-1" && n === 2, list);
} finally {
  await driver.stop().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
}

finish();
