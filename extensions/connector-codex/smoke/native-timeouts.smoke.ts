/**
 * Codex native reads never take the seat's app-server down: the shipped driver against the scripted
 * fake app-server (fake-codex.mjs), which never answers the native read methods, with the native lane
 * from connector-core over the Codex dispatcher, as the agent endpoint runs it.
 *
 * Covered: while a turn runs, more owner reads than the driver's fatal-timeout count go unanswered.
 * Each read answers `unavailable` within the lane's bound, the app-server child is not killed, the
 * turn goes on and completes, and a later ordinary request answers. Native reads in flight are capped
 * per seat: a read past the cap is refused before anything is sent. A native read that went
 * unanswered leaves no pending entry once the lane gave up, so Codex's late answer is ignored.
 *
 * Run: pnpm smoke:codex-native-timeouts
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
// The built lane, as the agent endpoint runs it.
import { NativeLane } from "../../connector-core/dist/native-lane.js";
import { AppServerDriver } from "../src/app-server.js";
import { codexNative } from "../src/native.js";

if (process.platform === "win32") skipSuite("managed Codex agents are POSIX-only");

const { check, finish } = createSuite();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (read: () => boolean, ms = 15_000): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) if (read()) return true;
  return read();
};

const dir = mkdtempSync(join(tmpdir(), "codex-native-timeouts-"));
const BIN = join(dir, "fake-codex");
writeFileSync(BIN, `#!/bin/sh\nexec "${process.execPath}" "${fileURLToPath(new URL("./fake-codex.mjs", import.meta.url))}" "$@"\n`);
chmodSync(BIN, 0o755);
const LOG = join(dir, "fake.log");
const END = join(dir, "end");
const SILENT_MARK = join(dir, "silent-model-list");
const SILENT = ["mcpServerStatus/list", "config/read", "plugin/installed", "skills/list", "thread/read", "thread/list",
  "thread/backgroundTerminals/list", "thread/goal/get", "account/read", "account/rateLimits/read", "hooks/list"];
Object.assign(process.env, { FAKE_CODEX_LOG: LOG, FAKE_CODEX_END_MARK: END, FAKE_CODEX_SILENT_METHODS: SILENT.join(","), FAKE_CODEX_SILENT_MARK: SILENT_MARK });
const entries = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { ev: string; method?: string }) : []);
const sent = (methods: readonly string[]) => entries().filter((e) => e.ev === "recv" && e.method !== undefined && methods.includes(e.method)).length;

const logs: string[] = [];
const driver = new AppServerDriver({ cwd: dir, codexHome: dir, configOverrides: [], bin: BIN, log: (m) => logs.push(m) });
let closed = false;
driver.once("closed", () => (closed = true));
let completed = false;
driver.on("turnCompleted", () => (completed = true));
try {
  await driver.start();
  const lane = new NativeLane({ warn: () => {} });
  lane.bindRuntime({ id: "rt-codex", startedAt: 1 });
  lane.attach(codexNative(() => driver), true);
  const caller = { self: false, caller: "owner.web.uid", envelopeId: "env", runtimeId: "rt-codex" };
  // A lane read answers after at most 10 s; a short request budget makes it give up sooner.
  const read = (kind: string) => lane.read({ runtimeId: "rt-codex", kind } as never, { deadlineMs: 4_000, receivedAt: performance.now() }, caller);

  // A turn that runs until the cell ends it, as a long turn does while the owner opens panels.
  await driver.startTurn("WAITEND hold the turn open");
  check("the turn is running", await until(() => driver.busy, 10_000));

  // Two rounds of panel reads: mcp (two RPCs), tasks (two RPCs), accounts, hooks. Far more than three
  // unanswered requests, which the driver's own fatal-timeout rule would treat as a dead child.
  const answers: { ok: boolean; code?: string }[] = [];
  for (let round = 0; round < 2; round++) {
    const batch = await Promise.all(["mcp", "tasks", "accounts", "hooks"].map((k) => read(k)));
    answers.push(...batch.map((a) => (a.ok ? { ok: true } : { ok: false, code: a.code })));
  }
  check("every unanswered native read answers unavailable within the lane's bound", answers.length === 8 && answers.every((a) => !a.ok && a.code === "unavailable"), answers);
  check("the native reads reached the app-server", sent(SILENT) >= 4, sent(SILENT));

  // Past the driver's own 60 s request deadline: an unanswered read must not count as a dead child.
  await sleep(62_000);
  check("the app-server child was not killed", !closed && !logs.some((l) => /unresponsive|killing it/.test(l)), logs.filter((l) => /timed out|killing/.test(l)));
  check("the turn is still running", driver.busy && !completed);
  writeFileSync(END, "");
  check("the turn completes", await until(() => completed, 10_000));
  const models = await driver.listModels().then(() => "answered", (e: Error) => e.message);
  check("a later ordinary request answers", models === "answered" || /unhandled: model\/list/.test(models), models);

  const modelStarted = Date.now();
  writeFileSync(SILENT_MARK, "");
  const silentModels = await driver.listModels().then(() => "answered", (e: Error) => e.message);
  const modelElapsed = Date.now() - modelStarted;
  check("the composer model catalog uses the native 10 second bound without killing the app-server",
    /model\/list timed out after 10000ms/.test(silentModels) && modelElapsed >= 9_000 && modelElapsed < 20_000 && !closed,
    { silentModels, modelElapsed, closed });

  // The cap: reads sent while earlier ones are still unanswered are refused before anything is sent.
  const before = sent(SILENT);
  const flood = await Promise.all(Array.from({ length: 12 }, () => driver.nativeRequest("hooks/list", { threadId: driver.thread }).then(() => "answered", (e: Error) => e.message)));
  const capped = flood.filter((m) => /in flight/.test(m)).length;
  check("native reads in flight are capped per seat: the ones past the cap are refused and never sent", capped > 0 && sent(SILENT) - before === flood.length - capped, { capped, sentNow: sent(SILENT) - before });
} catch (e) {
  check(`scenario threw: ${(e as Error).stack ?? (e as Error).message}`, false);
} finally {
  if (!closed) await driver.stop().catch(() => {});
  rmSync(dir, { recursive: true, force: true });
  finish();
}
