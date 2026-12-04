/**
 * Live against the real Browser Use API, with the project key from a private file:
 *
 *  - a run reads the main heading of https://example.com, `status` is polled to a result, the
 *    run's end stops its browser, and the project then has no active browser;
 *  - a kept session whose caller stops calling lapses after a short lease, and the server stops its
 *    browser on its own.
 *
 * Runs use `bu-fast` with a $0.20 cap each. A live view link carries its browser's control token, so
 * only its host is printed. Skipped, with the reason, when no key file is given.
 *
 * Run: pnpm smoke:browser-use:live --key-file <path>
 */
import { parseArgs } from "node:util";
import { createSuite, skipSuite } from "@cotal-ai/smoke-kit";
import { BrowserUseApi, BROWSER_USE_ORIGIN, readKeyFile, type RunSummary, type SessionId } from "../src/api.js";
import { BrowserUseSessions, type Caller } from "../src/sessions.js";

const { values } = parseArgs({ options: { "key-file": { type: "string" } }, allowPositionals: true });
if (!values["key-file"]) skipSuite("no --key-file given; the live Browser Use smoke needs a project key");
const { check, finish } = createSuite();
const key = readKeyFile(values["key-file"]);
const api = new BrowserUseApi(key);
const agent: Caller = { owner: "local", actor: "live-smoke" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const logs: string[] = [];
const opened: SessionId[] = [];

/** The session's full cost as Browser Use records it, for the report. */
async function sessionCost(id: SessionId): Promise<string> {
  const res = await fetch(`${BROWSER_USE_ORIGIN}/api/v4/sessions/${id}/cost`, { headers: { "X-Browser-Use-API-Key": key }, redirect: "error" });
  return res.ok ? String(((await res.json()) as { totalCostUsd?: unknown }).totalCostUsd) : `unavailable (${res.status})`;
}

async function activeAfterSettling(): Promise<number> {
  let active = await api.activeBrowserCount();
  for (let i = 0; i < 10 && active > 0; i++) { await wait(1000); active = await api.activeBrowserCount(); }
  return active;
}

async function runToResult(): Promise<void> {
  const s = new BrowserUseSessions(api, { leaseMs: 300_000, maxSessions: 1, maxRunCostUsd: 0.2, model: "bu-fast" }, { log: (l) => { logs.push(l); } });
  const started = await s.run(agent, {
    task: "Open https://example.com and report the page's title.",
    outputSchema: { type: "object", additionalProperties: false, required: ["title"], properties: { title: { type: "string" } } },
  });
  opened.push(started.sessionId);
  let run: RunSummary = await s.status(agent, started.runId);
  let link: string | null = null;
  for (const deadline = Date.now() + 240_000; !["completed", "failed", "cancelled"].includes(run.status) && Date.now() < deadline;) {
    await wait(3000);
    link ??= (await s.watch())[0]?.liveUrl ?? null;
    run = await s.status(agent, started.runId);
  }
  console.log(`  OBSERVED run ${run.status}: result=${JSON.stringify(run.result)?.slice(0, 120)} output=${JSON.stringify(run.output)} model cost=$${run.costUsd}`);
  console.log(`  OBSERVED live view host: ${link ? new URL(link).host : "none seen"}`);
  check("the run reads the title of example.com", run.status === "completed" && /example domain/i.test(`${JSON.stringify(run.output)} ${run.result}`), run.status);
  check("watch showed a live view link while the run was open", link !== null && link.startsWith("https://"));
  const ended = () => logs.find((l) => l.startsWith(`session ${started.sessionId} closed as its run ended`));
  for (let i = 0; i < 30 && !ended(); i++) await wait(1000);
  console.log(`  OBSERVED ${ended() ?? "no teardown at the run's end"}`);
  const active = await activeAfterSettling();
  check("after the run's end, GET /browsers?filterBy=active lists zero browsers", active === 0, active);
  await s.shutdown();
}

async function leaseLapses(): Promise<void> {
  const s = new BrowserUseSessions(api, { leaseMs: 20_000, maxSessions: 1, maxRunCostUsd: 0.2, model: "bu-fast" }, { log: (l) => { logs.push(l); } });
  const started = await s.run(agent, { task: "Open https://example.com, then open https://www.iana.org/help/example-domains, and summarize both pages in one sentence each.", keepSession: true });
  opened.push(started.sessionId);
  // Keep the lease while the browser comes up, then go quiet.
  for (let i = 0; i < 40 && !(await s.watch())[0]?.liveUrl; i++) { await s.status(agent, started.runId); await wait(1500); }
  const quietSince = Date.now();
  const lapsed = () => logs.find((l) => l.startsWith(`session ${started.sessionId} lapsed`));
  while (!lapsed() && Date.now() - quietSince < 90_000) await wait(1000);
  console.log(`  OBSERVED after ${Math.round((Date.now() - quietSince) / 1000)}s quiet: ${lapsed() ?? "no lapse"}`);
  check("the quiet session lapsed and the server stopped its one browser", lapsed()?.endsWith("its teardown stopped 1 browser(s)") === true, lapsed());
  const active = await activeAfterSettling();
  check("after the lapse, GET /browsers?filterBy=active lists zero browsers", active === 0, active);
  await s.shutdown();
}

try {
  const baseline = await api.activeBrowserCount();
  console.log(`  OBSERVED active browsers before the run: ${baseline}`);
  check("the project starts with no active browser, so zero afterwards means this run left none", baseline === 0, baseline);
  await runToResult();
  await leaseLapses();
} finally {
  for (const id of opened) console.log(`  OBSERVED session ${id} recorded cost $${await sessionCost(id)}`);
  check("no log line carries the key", !logs.some((l) => l.includes(key)));
}
finish();
