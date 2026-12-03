/**
 * The session registry and key file against a loopback stand-in for Browser Use (no network, no
 * key, no broker): ownership refusals, the session limit, lease expiry, a failed teardown retried
 * until it stops its browser, close and shutdown, the per-run cost cap and the allowed-domains
 * policy. Every upstream effect is counted on the stand-in.
 *
 * Run: pnpm --filter @cotal-ai/browser-use test   (needs `pnpm build` of core and workspace first)
 */
import { chmodSync, existsSync, lstatSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EpEnvelopeError } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { BrowserUseApi, BrowserUseError, BROWSER_USE_ORIGIN, readKeyFile, type RunId } from "../src/api.js";
import { BrowserUseSessions, type Caller, type SessionLimits } from "../src/sessions.js";
import { routeToFake, startFakeBrowserUse } from "./fake-browser-use.js";

const { check, finish } = createSuite();
const KEY = "bu_fixture_key_0123456789";
const fake = await startFakeBrowserUse(KEY);
const restore = routeToFake(BROWSER_USE_ORIGIN, fake.local);
const home = mkdtempSync(join(tmpdir(), "browser-use-smoke-"));
const logs: string[] = [];
const alice: Caller = { owner: "local", actor: "alice" };
const bob: Caller = { owner: "local", actor: "bob" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const limits = (over: Partial<SessionLimits> = {}): SessionLimits => ({ leaseMs: 60_000, maxSessions: 2, maxRunCostUsd: 1, model: "bu-fast", ...over });
const registry = (over: Partial<SessionLimits> = {}) => new BrowserUseSessions(new BrowserUseApi(KEY), limits(over), (line) => logs.push(line));

/** A Browser Use error as the endpoint error the contract would answer with. */
const asEnvelope = (e: unknown): never => {
  if (e instanceof BrowserUseError) throw new EpEnvelopeError("unavailable", e.message, undefined, e.outcome);
  throw e;
};

/** The endpoint error a refused command rejects with, or undefined when it succeeded. */
async function refusal(p: Promise<unknown>): Promise<{ code: string; outcome?: string; message: string } | undefined> {
  try { await p; return undefined; }
  catch (e) {
    if (e instanceof EpEnvelopeError) return { code: e.code, ...(e.outcome ? { outcome: e.outcome } : {}), message: e.message };
    throw e;
  }
}

function keyFileRefusals(): void {
  const good = join(home, "good.key");
  writeFileSync(good, `${KEY}\n`, { mode: 0o600 });
  check("a private key file is read as one key", readKeyFile(good) === KEY);
  for (const mode of [0o644, 0o640, 0o604]) {
    const path = join(home, `mode-${mode.toString(8)}.key`);
    writeFileSync(path, KEY);
    chmodSync(path, mode);
    let code: string | undefined;
    try { readKeyFile(path); } catch (e) { code = (e as { code?: string }).code; }
    check(`a key file with mode ${mode.toString(8)} is refused`, code === "PERMISSION_DENIED", code);
  }
  const link = join(home, "link.key");
  symlinkSync(good, link);
  let linked: string | undefined;
  try { readKeyFile(link); } catch (e) { linked = (e as { code?: string }).code; }
  check("a key file reached through a symlink is refused", linked === "PERMISSION_DENIED", linked);
  // A file private to its owner, so the owner rule alone can refuse it.
  const foreign = ["/etc/.pwd.lock", "/etc/ssh/ssh_host_ed25519_key", "/etc/security/opasswd"]
    .find((p) => existsSync(p) && lstatSync(p).isFile() && (statSync(p).mode & 0o077) === 0 && statSync(p).uid !== process.getuid!());
  if (foreign) {
    let code: string | undefined;
    try { readKeyFile(foreign); } catch (e) { code = (e as { code?: string }).code; }
    check(`a key file owned by another user (${foreign}) is refused before it is read`, code === "PERMISSION_DENIED", code);
  } else console.log("  - SKIP: no file owned by another user found to test the owner refusal");
  let message = "";
  try { readKeyFile(join(home, "absent.key")); } catch (e) { message = (e as Error).message; }
  check("an absent key file is refused by path", message.includes("absent.key"));
}

async function ownership(): Promise<void> {
  const s = registry();
  const opened = await s.run(alice, { task: "read the heading of example.com" });
  const before = fake.calls.length;
  const asBob = [
    await refusal(s.status(bob, opened.runId)),
    await refusal(s.stopRun(bob, opened.runId)),
    await refusal(s.close(bob, opened.sessionId)),
    await refusal(s.run(bob, { task: "hijack", sessionId: opened.sessionId })),
  ];
  check("another caller is refused status, stop-run, close and run on a session it did not open (4 of 4)",
    asBob.filter((r) => r?.code === "permission-denied" && r.outcome === "not-executed").length === 4, asBob);
  check("those refusals sent nothing to Browser Use", fake.calls.length === before, fake.calls.slice(before));
  const status = await s.status(alice, opened.runId);
  check("the opening caller reads its own run", status.runId === opened.runId && status.sessionId === opened.sessionId);
  const unknown = await refusal(s.status(alice, "00000000-0000-4000-8000-000000000000" as RunId));
  check("a run no open session holds is not found", unknown?.code === "not-found", unknown);
  await s.shutdown();
}

async function sessionLimit(): Promise<void> {
  const s = registry({ maxSessions: 2 });
  const first = await s.run(alice, { task: "one" });
  await s.run(bob, { task: "two" });
  const started = fake.runBodies.length;
  const third = await refusal(s.run(alice, { task: "three" }));
  check("a third session beyond --max-sessions 2 is refused as resource-exhausted", third?.code === "resource-exhausted" && third.outcome === "not-executed", third);
  check("the refused third session never reached Browser Use", fake.runBodies.length === started);
  const stopsBefore = fake.stops.length;
  const closed = await s.close(alice, first.sessionId);
  check("close stops exactly the session's one browser", closed.stoppedBrowsers === 1 && fake.stops.length === stopsBefore + 1, closed);
  check("close cancels the session's run first", fake.cancels.at(-1) === first.runId);
  check("a closed session frees its slot", (await refusal(s.run(alice, { task: "four" }))) === undefined);
  await s.shutdown();
}

async function costModelAndDomains(): Promise<void> {
  const s = registry({ maxRunCostUsd: 0.25 });
  const opened = await s.run(alice, { task: "limited", allowedDomains: ["example.com"], outputSchema: { type: "object" } });
  const body = fake.runBodies.at(-1)!;
  const settings = body.browserSettings as { networkPolicyId?: string } | undefined;
  check("every run carries the --max-run-cost cap and the --model", body.maxCostUsd === 0.25 && body.model === "bu-fast", body);
  check("the output schema is passed through", JSON.stringify(body.outputSchema) === JSON.stringify({ type: "object" }));
  check("allowedDomains becomes one blocking policy that allows only those domains",
    settings?.networkPolicyId !== undefined && fake.policies.get(settings.networkPolicyId)?.join(",") === "example.com", settings);
  const runs = fake.runBodies.length;
  const followUp = await refusal(s.run(alice, { task: "wider", sessionId: opened.sessionId, allowedDomains: ["example.org"] }));
  check("a continued session cannot change its domains", followUp?.code === "bad-request" && fake.runBodies.length === runs, followUp);
  await s.status(alice, opened.runId);
  await s.status(alice, opened.runId);
  const next = await s.run(alice, { task: "again", sessionId: opened.sessionId });
  check("a finished run's session continues with its own browser and no new policy", fake.runBodies.at(-1)?.sessionId === opened.sessionId && fake.runBodies.at(-1)?.browserSettings === undefined && next.sessionId === opened.sessionId);
  const stops = fake.stops.length, deleted = fake.deletedPolicies.length;
  await s.close(alice, opened.sessionId);
  check("closing stops the browser, then deletes the policy once", fake.stops.length === stops + 1 && fake.deletedPolicies.length === deleted + 1 && fake.deletedPolicies.at(-1) === settings?.networkPolicyId);
  await s.shutdown();
}

async function leaseExpiry(): Promise<void> {
  const s = registry({ leaseMs: 1500 });
  const opened = await s.run(alice, { task: "kept alive" });
  const stops = fake.stops.length;
  for (let i = 0; i < 8; i++) { await wait(300); await s.status(alice, opened.runId); }
  check("a caller that keeps calling keeps its session past the lease", fake.stops.length === stops && (await s.watch()).length === 1);
  const watched = await s.watch();
  check("watch shows the session's caller, task and live view link", watched[0]?.caller.actor === "alice" && watched[0].task === "kept alive" && watched[0].liveUrl?.startsWith("https://live.browser-use.invalid/") === true, watched);
  // The lease leaves the registry before its teardown finishes, so wait for the teardown's log line.
  const lapsed = () => logs.some((l) => l.includes(`session ${opened.sessionId} lapsed`));
  for (let i = 0; i < 40 && !lapsed(); i++) await wait(200);
  check("a session whose caller stops calling lapses and its one browser is stopped", fake.stops.length === stops + 1 && (await s.watch()).length === 0, fake.stops.length - stops);
  check("the lapsed session's run was cancelled", fake.cancels.at(-1) === opened.runId);
  check("the lapse is logged without the key", lapsed() && !logs.some((l) => l.includes(KEY)));
  const after = await refusal(s.status(alice, opened.runId));
  check("a lapsed session's run is no longer reachable", after?.code === "not-found", after);
  await s.shutdown();
}

/** The session's browser on the stand-in and how many stop calls reached it, failed ones included. */
function browserOf(sessionId: string) {
  const browser = [...fake.browsers.values()].find((b) => b.sessionId === sessionId)!;
  return { browser, stopCalls: () => fake.calls.filter((c) => c === `PATCH /browsers/${browser.id}`).length, stops: () => fake.stops.filter((id) => id === browser.id).length };
}

async function failedTeardownRetried(): Promise<void> {
  const s = registry({ leaseMs: 1000 });
  const opened = await s.run(alice, { task: "left alone during an outage" });
  const { browser, stopCalls, stops } = browserOf(opened.sessionId);
  fake.failStops = 1;
  const logged = (text: string) => logs.some((l) => l.startsWith(`session ${opened.sessionId}`) && l.includes(text));
  for (let i = 0; i < 50 && !logged("a retried teardown stopped"); i++) await wait(100);
  check("a lapse whose stop call fails is logged as failed and queued", logged("without a call; its teardown failed: Browser Use answered 503") && logged("the next sweep tries again"));
  check("the next sweep stops the browser: 2 stop calls, exactly 1 successful stop", stopCalls() === 2 && stops() === 1 && !browser.active && logged("a retried teardown stopped 1 browser(s)"), { calls: stopCalls(), stops: stops() });
  check("a stopped retry is not tried again", (await s.shutdown()) === 0 && stopCalls() === 2);
}

async function shutdownStopsQueued(): Promise<void> {
  const s = registry({ leaseMs: 2000 });
  const opened = await s.run(alice, { task: "outage until shutdown" });
  const { browser, stopCalls, stops } = browserOf(opened.sessionId);
  fake.failStops = 1;
  const failed = () => logs.some((l) => l.startsWith(`session ${opened.sessionId} lapsed`) && l.includes("its teardown failed"));
  for (let i = 0; i < 500 && !failed(); i++) await wait(10);
  // The sweep runs every 500 ms here, so shutdown begins while the failed teardown waits in the queue.
  const stopped = await s.shutdown();
  check("shutdown stops a browser whose failed lapse teardown is still queued (1 of 1)", failed() && stopped === 1 && stopCalls() === 2 && stops() === 1 && !browser.active, { stopped, calls: stopCalls(), stops: stops() });
}

async function closingSessionsCount(): Promise<void> {
  const s = registry({ maxSessions: 1, leaseMs: 1000 });
  const opened = await s.run(alice, { task: "closed during an outage" });
  const { browser, stops } = browserOf(opened.sessionId);
  fake.failStops = 1;
  const closed = await refusal(s.close(alice, opened.sessionId).catch(asEnvelope));
  const runs = fake.runBodies.length;
  const queued = await refusal(s.run(bob, { task: "while the first browser still runs" }));
  check("a session whose failed teardown is queued still counts against --max-sessions 1", closed !== undefined && browser.active && queued?.code === "resource-exhausted" && fake.runBodies.length === runs, { closed, queued });
  const stopped = () => logs.some((l) => l.startsWith(`session ${opened.sessionId}: a retried teardown stopped 1`));
  for (let i = 0; i < 50 && !stopped(); i++) await wait(100);
  const freed = await s.run(bob, { task: "after the stop is confirmed" });
  check("the slot frees only once the retried stop is confirmed", stopped() && stops() === 1 && !browser.active && freed.sessionId !== opened.sessionId);
  fake.stopDelayMs = 400;
  // close counts the session as retiring before its first upstream call, so no wait is needed.
  const closing = s.close(bob, freed.sessionId);
  const during = await refusal(s.run(alice, { task: "while a stop is in flight" }));
  check("a session whose stop is still in flight counts against --max-sessions 1", during?.code === "resource-exhausted", during);
  await closing;
  fake.stopDelayMs = 0;
  check("after the in-flight stop answers, the slot is free again", (await refusal(s.run(alice, { task: "after it answered" }))) === undefined);
  await s.shutdown();
}

async function unknownStartKeepsCustody(): Promise<void> {
  const s = registry({ maxSessions: 1, leaseMs: 1000 });
  fake.refuseStarts = 1;
  const policiesBefore = fake.policies.size;
  const definite = await refusal(s.run(alice, { task: "refused by Browser Use", allowedDomains: ["example.com"] }).catch(asEnvelope));
  check("a start Browser Use refuses (429) deletes its policy and frees its slot at once",
    definite?.outcome === "not-executed" && fake.policies.size === policiesBefore && (await refusal(s.run(bob, { task: "next" }).then((r) => s.close(bob, r.sessionId)))) === undefined, definite);
  fake.acceptThenFail = 1;
  const unknown = await refusal(s.run(alice, { task: "reply lost", allowedDomains: ["example.com"] }).catch(asEnvelope));
  const orphan = [...fake.browsers.values()].find((b) => b.active)!;
  const policy = fake.runBodies.at(-1)?.browserSettings as { networkPolicyId?: string } | undefined;
  check("a start whose reply is lost is reported as an unknown outcome", unknown?.outcome === "unknown" && orphan !== undefined, unknown);
  check("the unresolved start keeps its domain policy while its browser may run", policy?.networkPolicyId !== undefined && fake.policies.has(policy.networkPolicyId) && !fake.deletedPolicies.includes(policy.networkPolicyId));
  const runs = fake.runBodies.length;
  const held = await refusal(s.run(bob, { task: "while the unknown start is held" }));
  check("the unresolved start counts against --max-sessions 1, and the refusal says why", held?.code === "resource-exhausted" && held.message.includes("1 held by run starts with an unknown outcome") && fake.runBodies.length === runs, held);
  await wait(1200); // about five sweeps at leaseMs 1000
  const later = await refusal(s.run(bob, { task: "after several sweeps" }));
  check("several sweeps later the slot is still held and the policy never deleted",
    later?.code === "resource-exhausted" && fake.policies.has(policy!.networkPolicyId!) && !fake.deletedPolicies.includes(policy!.networkPolicyId!) && fake.runBodies.length === runs, later);
  await s.shutdown();
  check("shutdown does not delete the unresolved start's policy either", fake.policies.has(policy!.networkPolicyId!));
  orphan.active = false;
  fake.policies.delete(policy!.networkPolicyId!);
}

async function shutdownKeepsUnresolvedPolicy(): Promise<void> {
  const s = registry({ maxSessions: 2 });
  fake.acceptThenFail = 1;
  await refusal(s.run(alice, { task: "reply lost before shutdown", allowedDomains: ["example.com"] }).catch(asEnvelope));
  const orphan = [...fake.browsers.values()].find((b) => b.active)!;
  const policy = (fake.runBodies.at(-1)?.browserSettings as { networkPolicyId: string }).networkPolicyId;
  await s.shutdown();
  check("shutdown keeps the policy of a start it cannot account for, and logs it", fake.policies.has(policy) && logs.some((l) => l.includes(policy) && l.includes("kept")));
  orphan.active = false;
  fake.policies.delete(policy);
}

async function shutdown(): Promise<void> {
  const s = registry({ maxSessions: 3 });
  await s.run(alice, { task: "one" });
  await s.run(bob, { task: "two" });
  const stops = fake.stops.length;
  const stopped = await s.shutdown();
  check("shutdown stops every browser it opened (2 of 2)", stopped === 2 && fake.stops.length === stops + 2, { stopped, stops: fake.stops.length - stops });
  check("a repeated shutdown stops nothing more", (await s.shutdown()) === 2 && fake.stops.length === stops + 2);
  const late = await refusal(s.run(alice, { task: "late" }));
  check("a command after shutdown is refused", late?.code === "unavailable", late);
}

async function wrongKey(): Promise<void> {
  const before = fake.badKey;
  let error: unknown;
  try { await new BrowserUseApi("bu_wrong_key_0123456789").activeBrowserCount(); } catch (e) { error = e; }
  check("a key Browser Use refuses is a not-executed refusal that does not echo the key",
    error instanceof BrowserUseError && error.status === 401 && error.outcome === "not-executed" && !error.message.includes("bu_wrong_key") && fake.badKey === before + 1, String(error));
}

try {
  keyFileRefusals();
  await ownership();
  await sessionLimit();
  await costModelAndDomains();
  await leaseExpiry();
  await failedTeardownRetried();
  await shutdownStopsQueued();
  await closingSessionsCount();
  await unknownStartKeepsCustody();
  await shutdownKeepsUnresolvedPolicy();
  await shutdown();
  await wrongKey();
  const active = [...fake.browsers.values()].filter((b) => b.active).length;
  check("no browser the stand-in started is still running", active === 0, active);
  check("every request carried the key except the one wrong-key probe", fake.badKey === 1, fake.badKey);
} finally {
  restore();
  await fake.close();
  rmSync(home, { recursive: true, force: true });
}
finish();
