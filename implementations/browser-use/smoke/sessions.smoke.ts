/**
 * The session registry and key file against a loopback stand-in for Browser Use (no network, no
 * key, no broker): ownership refusals, the session limit, lease expiry, a failed teardown retried
 * until it stops its browser, close and shutdown, the per-run cost cap and the allowed-domains
 * policy, a session closing when its run ends, one pool per key behind one set of commands, the
 * host's stop, change events, a custody store whose saves take time, and an error answer quoting
 * the key that reaches an agent as its status, method and path only. Every upstream effect is
 * counted on the stand-in.
 *
 * Run: pnpm --filter @cotal-ai/browser-use test   (needs `pnpm build` of core and workspace first)
 */
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EpEnvelopeError, type EpErrorDetail, type EpServeContext } from "@cotal-ai/core";
import { createSuite } from "@cotal-ai/smoke-kit";
import { BrowserUseApi, BrowserUseError, BROWSER_USE_ORIGIN, readKeyFile, type RunId, type SessionId } from "../src/api.js";
import { browserUseCommandDefs } from "../src/contract.js";
import { openCustody, type CustodyEntry, type CustodyStore, type HeldCustody } from "../src/custody.js";
import { BrowserUseSessions, type Caller, type SessionChange, type SessionLimits } from "../src/sessions.js";
import { routeToFake, startFakeBrowserUse } from "./fake-browser-use.js";

const { check, finish } = createSuite();
const KEY = "bu_fixture_key_0123456789";
const MEMBER_KEY = "bu_fixture_member_key_0123456789";
const fake = await startFakeBrowserUse(KEY, MEMBER_KEY);
const restore = routeToFake(BROWSER_USE_ORIGIN, fake.local);
const home = mkdtempSync(join(tmpdir(), "browser-use-smoke-"));
const logs: string[] = [];
const alice: Caller = { owner: "local", actor: "alice" };
const bob: Caller = { owner: "local", actor: "bob" };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const limits = (over: Partial<SessionLimits> = {}): SessionLimits => ({ leaseMs: 60_000, maxSessions: 2, maxRunCostUsd: 1, model: "bu-fast", ...over });
const log = (line: string) => { logs.push(line); };
const registry = (over: Partial<SessionLimits> = {}, store?: CustodyStore) => new BrowserUseSessions(new BrowserUseApi(KEY, log), limits(over), { log, ...(store ? { store } : {}) });
const custodyDir = () => mkdtempSync(join(home, "custody-"));
const recorded = (dir: string) => { const c = openCustody(dir, "test.example.browser-use"); const entries = c.entries; c.release(); return entries; };
/** A store whose process "dies" at release: later writes from that registry are lost, as after a crash. */
function crashable(dir: string): HeldCustody {
  const store = openCustody(dir, "test.example.browser-use");
  let dead = false;
  return { get entries() { return store.entries; }, save: (e) => { if (!dead) store.save(e); }, release: () => { dead = true; store.release(); } };
}
const activeOf = (sessionId: string) => [...fake.browsers.values()].filter((b) => b.active && b.sessionId === sessionId).length;

/** A Browser Use error as the endpoint error the contract would answer with. */
const asEnvelope = (e: unknown): never => {
  if (e instanceof BrowserUseError) throw new EpEnvelopeError("unavailable", e.message, undefined, e.outcome);
  throw e;
};

/** The endpoint error a refused command rejects with, or undefined when it succeeded. Any other
 *  error comes back as code `not-an-endpoint-error`, so the cell that expected a refusal fails. */
async function refusal(p: Promise<unknown>): Promise<{ code: string; outcome?: string; message: string; details?: EpErrorDetail[] } | undefined> {
  try { await p; return undefined; }
  catch (e) {
    if (e instanceof EpEnvelopeError) return { code: e.code, ...(e.outcome ? { outcome: e.outcome } : {}), message: e.message, ...(e.details ? { details: e.details } : {}) };
    return { code: "not-an-endpoint-error", message: String(e) };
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
  const opened = await s.run(alice, { task: "limited", allowedDomains: ["example.com"], outputSchema: { type: "object" }, keepSession: true });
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
  const next = await s.run(alice, { task: "again", sessionId: opened.sessionId }).catch((e: unknown) => e as Error);
  check("a finished run's kept session continues with its own browser and no new policy",
    !(next instanceof Error) && fake.runBodies.at(-1)?.sessionId === opened.sessionId && fake.runBodies.at(-1)?.browserSettings === undefined && next.sessionId === opened.sessionId, next);
  const stops = fake.stops.length, deleted = fake.deletedPolicies.length;
  await s.close(alice, opened.sessionId);
  check("closing stops the browser, then deletes the policy once", fake.stops.length === stops + 1 && fake.deletedPolicies.length === deleted + 1 && fake.deletedPolicies.at(-1) === settings?.networkPolicyId);
  await s.shutdown();
}

async function leaseExpiry(): Promise<void> {
  const s = registry({ leaseMs: 1500 });
  const opened = await s.run(alice, { task: "kept alive", keepSession: true });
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
  check("shutdown keeps the policy of a start it cannot account for, and logs how to release it", fake.policies.has(policy) && logs.some((l) => l.includes(policy) && l.includes("--release-start")));
  orphan.active = false;
  fake.policies.delete(policy);
}

async function custodyRecordsBeforeAsking(): Promise<void> {
  const dir = custodyDir();
  const store = openCustody(dir, "test.example.browser-use");
  const s = registry({ maxSessions: 1 }, store);
  let seen: { pending: boolean; sessionId: string | null }[] = [];
  fake.onStartRun = () => { seen = JSON.parse(readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith(".custody.json"))!), "utf8")).entries; };
  const opened = await s.run(alice, { task: "recorded first", allowedDomains: ["example.com"] });
  fake.onStartRun = null;
  check("the start is on disk as pending, with no session, before Browser Use is asked", seen.length === 1 && seen[0]!.pending && seen[0]!.sessionId === null, seen);
  check("once answered, the record names the session and is no longer pending", store.entries.length === 1 && store.entries[0]!.sessionId === opened.sessionId && !store.entries[0]!.pending);
  const second = openCustody.bind(null, dir, "test.example.browser-use");
  let busy: string | undefined;
  try { second().release(); } catch (e) { busy = (e as { code?: string }).code; }
  check("a second process cannot take the custody lock while serve holds it", busy === "CONFLICT", busy);
  await s.close(alice, opened.sessionId);
  check("a confirmed close removes the session from the record", store.entries.length === 0);
  await s.shutdown();
  store.release();
}

async function restartStopsRecordedSession(): Promise<void> {
  const dir = custodyDir();
  const first = crashable(dir);
  const crashed = registry({ maxSessions: 1, leaseMs: 60_000 }, first);
  const opened = await crashed.run(alice, { task: "left by a crash", allowedDomains: ["example.com"] });
  const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
  first.release(); // the process dies: no shutdown, no teardown
  const store = openCustody(dir, "test.example.browser-use");
  const s = registry({ maxSessions: 1, leaseMs: 400 }, store);
  const runs = fake.runBodies.length;
  const during = await refusal(s.run(bob, { task: "before the old session stops" }));
  check("after a crash the recorded session still holds its slot", during?.code === "resource-exhausted" && fake.runBodies.length === runs, during);
  for (let i = 0; i < 40 && (activeOf(opened.sessionId) || fake.policies.has(policy)); i++) await wait(100);
  check("the restarted server cancels the recorded run, stops its browser and deletes its policy", activeOf(opened.sessionId) === 0 && fake.runs.get(opened.runId)?.status === "cancelled" && !fake.policies.has(policy));
  check("then the record is empty and the slot is free", store.entries.length === 0 && (await refusal(s.run(bob, { task: "after" }).then((r) => s.close(bob, r.sessionId)))) === undefined);
  await s.shutdown();
  store.release();
  check("the record on disk is empty after the restarted server shut down", recorded(dir).length === 0);
  await crashed.shutdown();
}

async function restartHoldsUnknownStart(): Promise<void> {
  const dir = custodyDir();
  const first = crashable(dir);
  const crashed = registry({ maxSessions: 1 }, first);
  fake.acceptThenFail = 1;
  await refusal(crashed.run(alice, { task: "reply lost, then a crash", allowedDomains: ["example.com"] }).catch(asEnvelope));
  const orphan = [...fake.browsers.values()].find((b) => b.active)!;
  const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
  const id = first.entries[0]?.id;
  first.release();
  const store = openCustody(dir, "test.example.browser-use");
  const s = registry({ maxSessions: 1, leaseMs: 400 }, store);
  await wait(1000); // several sweeps
  const runs = fake.runBodies.length;
  const held = await refusal(s.run(bob, { task: "after the restart" }));
  check("after a restart the unknown start still holds the slot, and nothing reached Browser Use", held?.code === "resource-exhausted" && held.message.includes("until an operator releases") && fake.runBodies.length === runs, held);
  check("its policy is kept and the record still holds it as pending", fake.policies.has(policy) && store.entries.length === 1 && store.entries[0]!.id === id && store.entries[0]!.pending && orphan.active);
  check("the restart logs the start id to release, and asks for proof that its runs ended and its browsers stopped", logs.some((l) => l.includes(`--release-start ${id}`) && l.includes("every browser of its session stopped") && l.includes("an empty listing proves nothing")));
  await s.shutdown();
  store.release();
  orphan.active = false;
  fake.policies.delete(policy);
  await crashed.shutdown();
}

async function followUpUnknownKeepsSession(): Promise<void> {
  const dir = custodyDir();
  const store = openCustody(dir, "test.example.browser-use");
  const s = registry({ maxSessions: 1 }, store);
  const opened = await s.run(alice, { task: "first turn", allowedDomains: ["example.com"], keepSession: true });
  const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
  await s.status(alice, opened.runId); await s.status(alice, opened.runId);
  fake.acceptThenFail = 1;
  const lost = await refusal(s.run(alice, { task: "second turn, reply lost", sessionId: opened.sessionId }).catch(asEnvelope));
  await s.close(alice, opened.sessionId);
  check("a follow-up start with no answer leaves the session pending in the record", lost?.outcome === "unknown" && store.entries.length === 1 && store.entries[0]!.pending, store.entries);
  check("close still stops its browser but keeps its policy and slot", activeOf(opened.sessionId) === 0 && fake.policies.has(policy) && (await refusal(s.run(bob, { task: "next" })))?.code === "resource-exhausted");
  await s.shutdown();
  store.release();
  fake.policies.delete(policy);
}

async function unconfirmedCancelKeepsSession(): Promise<void> {
  const s = registry({ maxSessions: 1, leaseMs: 1000 });
  const opened = await s.run(alice, { task: "slow to end", allowedDomains: ["example.com"] });
  const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
  fake.heldCancels.add(opened.sessionId);
  const closed = await s.close(alice, opened.sessionId).then(() => undefined, (e: unknown) => (e as Error).message);
  check("a cancel Browser Use does not report as ended fails the close, yet the browser is stopped", closed?.includes("has not reported the end of run") === true && activeOf(opened.sessionId) === 0, closed);
  check("the policy stays and the slot stays held until the run is reported ended", fake.policies.has(policy) && (await refusal(s.run(bob, { task: "meanwhile" })))?.code === "resource-exhausted");
  fake.heldCancels.delete(opened.sessionId);
  for (let i = 0; i < 40 && fake.policies.has(policy); i++) await wait(100);
  check("the next sweep sees the run cancelled, then deletes the policy and frees the slot", !fake.policies.has(policy) && (await refusal(s.run(bob, { task: "after" }).then((r) => s.close(bob, r.sessionId)))) === undefined);
  await s.shutdown();
}

async function mismatchedAnswersKeepCustody(): Promise<void> {
  const cases = [
    ["a run list that shows a run of another session", "list"],
    ["a cancel answered for another run", "cancelRun"],
    ["a cancel answered for another session", "cancelSession"],
  ] as const;
  for (const [what, knob] of cases) {
    const s = registry({ maxSessions: 1, leaseMs: 1000 });
    const opened = await s.run(alice, { task: "closed against a mismatched answer", allowedDomains: ["example.com"] });
    const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
    fake.misattribute[knob] = 1;
    const closed = await s.close(alice, opened.sessionId).then(() => undefined, (e: unknown) => (e as Error).message);
    check(`${what} is not taken as proof: the close fails, and the policy and slot stay held`,
      closed !== undefined && fake.policies.has(policy) && (await refusal(s.run(bob, { task: "meanwhile" })))?.code === "resource-exhausted", closed);
    for (let i = 0; i < 40 && fake.policies.has(policy); i++) await wait(100);
    check(`after ${what}, a sweep with matching answers deletes the policy and frees the slot`, !fake.policies.has(policy) && (await refusal(s.run(bob, { task: "after" }).then((r) => s.close(bob, r.sessionId)))) === undefined);
    await s.shutdown();
  }
  const dir = custodyDir();
  const store = openCustody(dir, "test.example.browser-use");
  const s = registry({ maxSessions: 1 }, store);
  const opened = await s.run(alice, { task: "first turn", allowedDomains: ["example.com"], keepSession: true });
  const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
  await s.status(alice, opened.runId); await s.status(alice, opened.runId);
  fake.misattribute.start = 1;
  const answered = await refusal(s.run(alice, { task: "second turn, answered for another session", sessionId: opened.sessionId }).catch(asEnvelope));
  await s.close(alice, opened.sessionId).catch(() => {});
  check("a continuation answered for another session is not settled: the start stays pending, and close keeps its policy and slot",
    answered?.outcome === "unknown" && store.entries.length === 1 && store.entries[0]!.pending && fake.policies.has(policy) && (await refusal(s.run(bob, { task: "next" })))?.code === "resource-exhausted", { answered, entries: store.entries });
  await s.shutdown();
  store.release();
  fake.policies.delete(policy);
}

async function onePendingStartPerSession(): Promise<void> {
  const s = registry({ maxSessions: 1 });
  const opened = await s.run(alice, { task: "first turn", keepSession: true });
  await s.status(alice, opened.runId); await s.status(alice, opened.runId);
  fake.startDelayMs = 300;
  const slow = s.run(alice, { task: "second turn, answered late", sessionId: opened.sessionId, keepSession: true });
  await wait(50);
  const runs = fake.runBodies.length;
  const concurrent = await refusal(s.run(alice, { task: "third turn while the second waits", sessionId: opened.sessionId }).catch(asEnvelope));
  const reachedDuring = fake.runBodies.length - runs;
  fake.startDelayMs = 0;
  const late = await slow;
  check("a follow-up while another start awaits its answer is refused as conflict, and never reaches Browser Use", concurrent?.code === "conflict" && concurrent.outcome === "not-executed" && reachedDuring === 0, { concurrent, reachedDuring });
  check("the late answer still settles its own start", typeof late.runId === "string");
  await s.status(alice, late.runId); await s.status(alice, late.runId);
  fake.acceptThenFail = 1;
  const lost = await refusal(s.run(alice, { task: "fourth turn, reply lost", sessionId: opened.sessionId }).catch(asEnvelope));
  const after = fake.runBodies.length;
  const next = await refusal(s.run(alice, { task: "fifth turn after the lost one", sessionId: opened.sessionId }));
  check("after a follow-up with no answer, later follow-ups are refused, so none can clear its pending mark", lost?.outcome === "unknown" && next?.code === "conflict" && fake.runBodies.length === after, next);
  await s.close(alice, opened.sessionId);
  check("close stops the session but the lost start keeps its slot", (await refusal(s.run(bob, { task: "new" })))?.code === "resource-exhausted");
  await s.shutdown();
}

async function foreignSessionNeverCleared(): Promise<void> {
  const dir = custodyDir();
  const first = crashable(dir);
  const crashed = registry({ maxSessions: 1, leaseMs: 60_000 }, first);
  const opened = await crashed.run(alice, { task: "recorded under project A" });
  first.release();
  // Serve restarts with a key from another project: Browser Use there has never heard of the session.
  const moved = [...fake.runs.values()].filter((r) => r.sessionId === opened.sessionId);
  for (const run of moved) fake.runs.delete(run.id);
  const hidden = [...fake.browsers.values()].filter((b) => b.sessionId === opened.sessionId && b.active);
  for (const b of hidden) b.active = false;
  const store = openCustody(dir, "test.example.browser-use");
  const s = registry({ maxSessions: 1, leaseMs: 400 }, store);
  await wait(1200);
  const held = await refusal(s.run(bob, { task: "after the key changed" }));
  check("a recorded session the key's project does not know stays held and recorded, never cleared from empty listings",
    held?.code === "resource-exhausted" && store.entries.some((e) => e.sessionId === opened.sessionId) && logs.some((l) => l.includes("may belong to another project")), held);
  await s.shutdown();
  store.release();
  for (const run of moved) fake.runs.set(run.id, run);
  for (const b of hidden) b.active = true;
  await crashed.shutdown();
  for (const b of hidden) b.active = false;
}

async function oldTeardownCannotReleaseNewerStart(): Promise<void> {
  const dir = custodyDir();
  const store = openCustody(dir, "test.example.browser-use");
  const s = registry({ maxSessions: 2, leaseMs: 400 }, store);
  const opened = await s.run(alice, { task: "first turn", allowedDomains: ["example.com"], keepSession: true });
  const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
  await s.status(alice, opened.runId); await s.status(alice, opened.runId);
  fake.heldCancels.add(opened.sessionId); // no cancel ends a run of this session until it is released below
  fake.startDelayMs = 300;
  const late = s.run(alice, { task: "second turn, answered after close began", sessionId: opened.sessionId }).catch((e: unknown) => e);
  await wait(30);
  fake.stopDelayMs = 600; // holds the close's teardown after it listed the session's runs
  const closing = s.close(alice, opened.sessionId).catch((e: unknown) => e);
  const findNewer = () => [...fake.runs.values()].find((r) => r.sessionId === opened.sessionId && r.task.startsWith("second turn"));
  const cancelsOf = (runId: string | undefined) => fake.cancels.filter((c) => c === runId).length;
  // Two cancels of the late run: one teardown refused, then a sweep's retry refused too.
  for (let i = 0; i < 60 && cancelsOf(findNewer()?.id) < 2; i++) await wait(100);
  const newer = findNewer();
  check("while the late run is not reported ended, the old teardown and its retry keep the policy and the record",
    cancelsOf(newer?.id) >= 2 && newer?.status === "running" && fake.policies.has(policy) && store.entries.some((e) => e.sessionId === opened.sessionId),
    { cancels: cancelsOf(newer?.id), status: newer?.status, policy: fake.policies.has(policy), entries: store.entries.length });
  fake.startDelayMs = 0; fake.stopDelayMs = 0;
  const other = await s.run(bob, { task: "uses the second slot while both teardowns run" }).catch((e: unknown) => e);
  check("the closing session holds one slot, not one per teardown attempt (--max-sessions 2 admits one more)", !(other instanceof Error), other);
  if (!(other instanceof Error)) await s.close(bob, (other as { sessionId: SessionId }).sessionId).catch(() => {});
  await Promise.all([late, closing]);
  fake.heldCancels.delete(opened.sessionId);
  for (let i = 0; i < 60 && (fake.policies.has(policy) || store.entries.length); i++) await wait(100);
  check("once Browser Use reports the late run cancelled, a sweep deletes the policy and empties the record", newer?.status === "cancelled" && !fake.policies.has(policy) && store.entries.length === 0);
  const both = await Promise.all([s.run(alice, { task: "slot one" }), s.run(bob, { task: "slot two" })].map((p) => p.catch((e: unknown) => e)));
  check("right after the fenced cleanup both slots are free (--max-sessions 2 admits two)", both.every((r) => !(r instanceof Error)), both);
  for (const r of both) if (!(r instanceof Error)) await s.close(r === both[0] ? alice : bob, (r as { sessionId: SessionId }).sessionId);
  const asked = () => fake.calls.filter((c) => c === `GET /sessions/${opened.sessionId}`).length;
  const before = asked();
  await wait(1000);
  check("once its record is gone, no teardown of the closed session is retried over the next ten sweeps", asked() === before, { before, after: asked() });
  await s.shutdown();
  store.release();
}

async function listingWithoutKnownRunProvesNothing(): Promise<void> {
  const dir = custodyDir();
  const first = crashable(dir);
  const crashed = registry({ maxSessions: 1, leaseMs: 60_000 }, first);
  const opened = await crashed.run(alice, { task: "recorded, then its run drops out of the listing" });
  first.release();
  fake.unlisted.add(opened.runId);
  const store = openCustody(dir, "test.example.browser-use");
  const s = registry({ maxSessions: 1, leaseMs: 400 }, store);
  await wait(1200);
  check("a run list that does not show the recorded run is not taken as proof: the session stays held and recorded",
    (await refusal(s.run(bob, { task: "meanwhile" })))?.code === "resource-exhausted" && store.entries.length === 1 && logs.some((l) => l.includes(`does not show run ${opened.runId}`)));
  fake.unlisted.clear();
  for (let i = 0; i < 40 && store.entries.length; i++) await wait(100);
  check("once the listing shows it, the restarted server cancels it, stops the browser and empties the record", store.entries.length === 0 && activeOf(opened.sessionId) === 0);
  await s.shutdown();
  store.release();
  await crashed.shutdown();
}

async function stopMustReportStopped(): Promise<void> {
  const s = registry({ maxSessions: 1, leaseMs: 400 });
  const opened = await s.run(alice, { task: "stop answered but not stopped", allowedDomains: ["example.com"] });
  const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
  fake.stopsLeftActive = 1;
  const closed = await s.close(alice, opened.sessionId).then(() => undefined, (e: unknown) => (e as Error).message);
  check("a stop answer that does not say stopped fails the close and keeps the policy and slot",
    closed?.includes("did not report browser") === true && fake.policies.has(policy) && (await refusal(s.run(bob, { task: "meanwhile" })))?.code === "resource-exhausted", closed);
  for (let i = 0; i < 40 && fake.policies.has(policy); i++) await wait(100);
  check("a later stop that reports stopped releases them", !fake.policies.has(policy) && activeOf(opened.sessionId) === 0);
  await s.shutdown();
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

/** The stand-in's 401 echoes the key it got and adds its own text, as Browser Use's answers can. */
async function wrongKey(): Promise<void> {
  const wrong = "bu_wrong_key_0123456789";
  const before = fake.badKey, logged = logs.length;
  let error: unknown;
  try { await new BrowserUseApi(wrong, log).activeBrowserCount(); } catch (e) { error = e; }
  check("a key Browser Use refuses is a not-executed refusal that does not echo the key",
    error instanceof BrowserUseError && error.status === 401 && error.outcome === "not-executed" && !error.message.includes(wrong), String(error));
  const pool = new BrowserUseSessions(new BrowserUseApi(wrong, log), limits(), { log });
  const run = browserUseCommandDefs(() => pool).find((d) => d.command === "run")!;
  const agent = await refusal(Promise.resolve(run.handler({ subject: { caller: alice }, request: { args: { task: "refused" } } } as unknown as EpServeContext)));
  check("an agent whose run Browser Use refuses is told the status, method and path, and neither the key nor Browser Use's own text",
    agent?.code === "failed-precondition" && agent.outcome === "not-executed" && agent.message.includes("401") && agent.message.includes("POST /runs")
      && !agent.message.includes(wrong) && !agent.message.includes("invalid api key") && !agent.message.includes("req-7f3a"), agent);
  const host = logs.slice(logged).filter((l) => l.includes("req-7f3a"));
  check("the host's log keeps Browser Use's text for both refusals, with the key replaced (2 of 2)",
    fake.badKey === before + 2 && host.length === 2 && host.every((l) => l.includes("invalid api key <key>") && !l.includes(wrong)), host);
  await pool.shutdown();
}

async function until(ok: () => boolean, ms = 5000): Promise<boolean> {
  for (const deadline = Date.now() + ms; !ok(); await wait(50)) if (Date.now() > deadline) return false;
  return true;
}
const closedDetail = (r: { details?: EpErrorDetail[] } | undefined, reason: string) =>
  r?.details?.length === 1 && r.details[0]!.kind === "ai.cotal.browser-use.session-closed" && r.details[0]!.reason === reason;
const endedLog = (sessionId: string) => logs.some((l) => l.startsWith(`session ${sessionId} closed as its run ended; its teardown stopped 1`));

async function runEndCloses(): Promise<void> {
  const s = registry({ maxSessions: 1 });
  const opened = await s.run(alice, { task: "one task", allowedDomains: ["example.com"] });
  const policy = (fake.runBodies.at(-1)!.browserSettings as { networkPolicyId: string }).networkPolicyId;
  const stops = fake.stops.length;
  const first = await s.status(alice, opened.runId);
  const done = await s.status(alice, opened.runId);
  check("the status that sees the run end answers with its result", first.status === "running" && done.status === "completed" && done.result === "Example Domain", done);
  const ended = await until(() => endedLog(opened.sessionId));
  check("then the server stops the session's one browser and deletes its policy, with no close",
    ended && fake.stops.length === stops + 1 && activeOf(opened.sessionId) === 0 && !fake.policies.has(policy), fake.stops.length - stops);
  check("the ended session's slot is free under --max-sessions 1", (await refusal(s.run(bob, { task: "next" }).then((r) => s.close(bob, r.sessionId)))) === undefined);
  const again = await s.status(alice, opened.runId);
  check("its caller can still read the ended run's result", again.status === "completed" && again.result === "Example Domain");
  const stranger = await refusal(s.status(bob, opened.runId));
  check("another caller is still refused the ended run", stranger?.code === "permission-denied", stranger);
  const runs = fake.runBodies.length;
  const follow = await refusal(s.run(alice, { task: "more", sessionId: opened.sessionId }));
  check("a follow-up is refused as failed-precondition with the session-closed detail, saying the run ended, and never reaches Browser Use",
    follow?.code === "failed-precondition" && follow.outcome === "not-executed" && closedDetail(follow, "run-ended") && follow.message.includes("closed when its run ended") && fake.runBodies.length === runs, follow);
  check("closing it answers that no browser was left to stop", (await s.close(alice, opened.sessionId)).stoppedBrowsers === 0);
  const cancelled = await s.run(alice, { task: "cancelled by its caller" });
  await s.stopRun(alice, cancelled.runId);
  check("a run its caller cancels with stop-run closes its session too", await until(() => endedLog(cancelled.sessionId)) && activeOf(cancelled.sessionId) === 0);
  const kept = await s.run(alice, { task: "first of two", keepSession: true });
  await s.status(alice, kept.runId); await s.status(alice, kept.runId);
  await wait(300);
  const stillOpen = activeOf(kept.sessionId) === 1 && (await s.watch()).length === 1;
  const next = await s.run(alice, { task: "second of two", sessionId: kept.sessionId }).catch((e: unknown) => e as Error);
  check("with keepSession the browser stays after the run ends, and a follow-up runs in the same session",
    stillOpen && !(next instanceof Error) && next.sessionId === kept.sessionId && fake.runBodies.at(-1)?.sessionId === kept.sessionId, next);
  if (next instanceof Error) return void await s.shutdown();
  const before = fake.runBodies.length;
  const third = await refusal(s.run(alice, { task: "third", sessionId: kept.sessionId }));
  check("a follow-up to a session whose latest run did not set keepSession is refused before Browser Use",
    third?.code === "failed-precondition" && third.message.includes("did not set keepSession") && fake.runBodies.length === before, third);
  await s.status(alice, next.runId); await s.status(alice, next.runId);
  check("the end of that latest run closes the kept session", await until(() => endedLog(kept.sessionId)) && activeOf(kept.sessionId) === 0);
  await s.shutdown();
}

async function poolsPerCaller(): Promise<void> {
  const space = registry();
  const member = new BrowserUseSessions(new BrowserUseApi(MEMBER_KEY), limits(), { log });
  const pools = new Map<string, BrowserUseSessions>([["space-owner", space], ["member-owner", member]]);
  const defs = new Map(browserUseCommandDefs(async (caller) => pools.get(caller.owner)).map((d) => [d.command, d]));
  const invoke = async (caller: Caller, command: string, args: Record<string, unknown> = {}) =>
    (await defs.get(command)!.handler({ subject: { caller }, request: { args } } as unknown as EpServeContext)) as Record<string, unknown>;
  const agentA: Caller = { owner: "space-owner", actor: "agent-a" }, agentB: Caller = { owner: "member-owner", actor: "agent-b" };
  const keys = fake.runKeys.length;
  const a = await invoke(agentA, "run", { task: "on the space key" });
  const b = await invoke(agentB, "run", { task: "on the member key" });
  const sent = fake.runKeys.slice(keys).map((k) => (k === KEY ? "space" : k === MEMBER_KEY ? "member" : "other"));
  check("one set of commands sends each caller's run with its own pool's key (space, then member)", sent.join() === "space,member", sent);
  const ids = async (p: BrowserUseSessions) => (await p.watch()).map((w) => w.sessionId).join();
  check("each pool holds only its own caller's session", (await ids(space)) === a.sessionId && (await ids(member)) === b.sessionId);
  const crossed = await refusal(invoke(agentB, "status", { runId: a.runId }));
  check("a caller cannot reach a session in another pool", crossed?.code === "not-found", crossed);
  const watched = (await invoke({ owner: "space-owner", actor: "app" }, "watch")).sessions as { sessionId: string }[];
  check("watch lists the sessions of the watcher's own pool only", watched.map((w) => w.sessionId).join() === a.sessionId, watched);
  const calls = fake.calls.length;
  const keyless: Caller = { owner: "no-key", actor: "agent-c" };
  const refused = [
    await refusal(invoke(keyless, "run", { task: "nowhere" })),
    await refusal(invoke(keyless, "status", { runId: a.runId })),
    await refusal(invoke(keyless, "close", { sessionId: a.sessionId })),
    await refusal(invoke(keyless, "watch")),
  ];
  check("a caller no key serves is refused every command as failed-precondition, not-executed, naming the missing key (4 of 4), and nothing reaches Browser Use",
    refused.filter((r) => r?.code === "failed-precondition" && r.outcome === "not-executed" && r.message.includes("no Browser Use key")).length === 4 && fake.calls.length === calls, refused);
  await space.shutdown();
  await member.shutdown();
}

async function hostStop(): Promise<void> {
  const s = registry({ leaseMs: 1000 });
  const opened = await s.run(alice, { task: "stopped by a person", keepSession: true });
  const stops = fake.stops.length;
  const stopped = await s.stop(opened.sessionId);
  check("the host stops a session it did not open: its run is cancelled and its one browser stopped",
    stopped.stoppedBrowsers === 1 && fake.stops.length === stops + 1 && activeOf(opened.sessionId) === 0 && fake.runs.get(opened.runId)?.status === "cancelled", stopped);
  const calls = fake.calls.length;
  const next = [
    await refusal(s.status(alice, opened.runId)),
    await refusal(s.stopRun(alice, opened.runId)),
    await refusal(s.run(alice, { task: "go on", sessionId: opened.sessionId })),
    await refusal(s.close(alice, opened.sessionId)),
  ];
  check("each of the agent's next calls says the session was stopped: failed-precondition with the session-closed detail (4 of 4), and nothing reaches Browser Use",
    next.filter((r) => r?.code === "failed-precondition" && r.outcome === "not-executed" && closedDetail(r, "stopped") && r.message.includes("was stopped by the endpoint's host")).length === 4 && fake.calls.length === calls, next);
  check("another caller is refused it as permission-denied", (await refusal(s.status(bob, opened.runId)))?.code === "permission-denied");
  check("stopping a session that is not open is not-found", (await refusal(s.stop(randomUUID() as SessionId)))?.code === "not-found");
  await wait(1500);
  check("one lease period later the stopped session is simply not found", (await refusal(s.status(alice, opened.runId)))?.code === "not-found");
  await s.shutdown();
}

async function changeEvents(): Promise<void> {
  const seen: (SessionChange & { active: number })[] = [];
  const s = new BrowserUseSessions(new BrowserUseApi(KEY), limits({ maxSessions: 5, leaseMs: 1000 }), { log, onChange: (e) => { seen.push({ ...e, active: activeOf(e.sessionId) }); } });
  const byClose = await s.run(alice, { task: "closed by its caller" });
  const byHost = await s.run(alice, { task: "stopped by the host", keepSession: true });
  const byEnd = await s.run(bob, { task: "ends" });
  const byLapse = await s.run(bob, { task: "lapses" });
  check("each open is reported once while its browser runs (4 of 4)", seen.filter((e) => e.kind === "opened" && e.active === 1).length === 4 && seen.length === 4, seen);
  await s.close(alice, byClose.sessionId);
  await s.stop(byHost.sessionId);
  await s.status(bob, byEnd.runId); await s.status(bob, byEnd.runId);
  const closedOf = (id: string) => seen.filter((e) => e.kind === "closed" && e.sessionId === id);
  await until(() => closedOf(byEnd.sessionId).length > 0 && closedOf(byLapse.sessionId).length > 0);
  const atShutdown = await s.run(alice, { task: "open at shutdown" });
  await s.shutdown();
  const all = [byClose, byHost, byEnd, byLapse, atShutdown];
  check("close, the host's stop, the run's end, a lapse and shutdown each report closed once, after Browser Use confirmed the browser stopped (5 of 5)",
    all.filter((o) => closedOf(o.sessionId).length === 1 && closedOf(o.sessionId)[0]!.active === 0).length === 5 && seen.filter((e) => e.kind === "closed").length === 5, seen);
  check("each event names the session's caller", seen.every((e) => e.caller.actor === ([byEnd, byLapse].some((o) => o.sessionId === e.sessionId) ? "bob" : "alice")));
  const dir = custodyDir();
  const first = crashable(dir);
  const crashed = registry({ leaseMs: 60_000 }, first);
  const left = await crashed.run(bob, { task: "left by a crash" });
  first.release();
  const after: SessionChange[] = [];
  const store = openCustody(dir, "test.example.browser-use");
  const restarted = new BrowserUseSessions(new BrowserUseApi(KEY), limits({ leaseMs: 400 }), { log, store, onChange: (e) => { after.push(e); } });
  await until(() => after.length > 0);
  check("after a restart, a session recorded by the earlier process reports closed once its browser stops, naming the caller the record kept",
    after.length === 1 && after[0]!.kind === "closed" && after[0]!.sessionId === left.sessionId && after[0]!.caller.actor === "bob" && activeOf(left.sessionId) === 0, after);
  await restarted.shutdown();
  store.release();
  await crashed.shutdown();
}

/** A custody store held in memory whose saves settle only when the check settles them, while `hold`
 *  is set, and a moment later otherwise. */
function slowStore(initial: readonly CustodyEntry[] = []) {
  let entries = [...initial];
  const held: { next: readonly CustodyEntry[]; settle: () => void }[] = [];
  return {
    hold: true, held,
    get entries(): readonly CustodyEntry[] { return entries; },
    save(next: readonly CustodyEntry[]): Promise<void> {
      return new Promise<void>((resolve) => {
        const settle = () => { entries = [...next]; resolve(); };
        if (this.hold) held.push({ next, settle }); else setTimeout(settle, 5);
      });
    },
  };
}

async function durableCustody(): Promise<void> {
  const store = slowStore();
  const s = new BrowserUseSessions(new BrowserUseApi(KEY), limits({ maxSessions: 3 }), { log, store, keyRef: "space" });
  const runs = fake.runBodies.length;
  let answered = false;
  const opening = s.run(alice, { task: "recorded first" }).then((r) => { answered = true; return r; });
  await until(() => store.held.length === 1);
  await wait(100);
  const pending = store.held[0]!.next;
  check("Browser Use is not asked before the pending record's save settles, and that record names the caller and the key",
    fake.runBodies.length === runs && pending.length === 1 && pending[0]!.pending && pending[0]!.keyRef === "space" && pending[0]!.caller.actor === "alice", pending);
  store.held.shift()!.settle();
  await until(() => store.held.length === 1);
  await wait(100);
  check("once it settles the start is sent, and the caller is not answered before the answered record's save settles", fake.runBodies.length === runs + 1 && !answered);
  store.held.shift()!.settle();
  const opened = await opening;
  check("then the caller is answered, and the saved record names the session under its key",
    store.entries.length === 1 && store.entries[0]!.sessionId === opened.sessionId && !store.entries[0]!.pending && store.entries[0]!.keyRef === "space");
  const both = [s.run(alice, { task: "two at once, first" }), s.run(bob, { task: "two at once, second" })];
  await until(() => store.held.length > 0);
  await wait(100);
  check("two starts at once: the second save waits for the first to settle (1 save outstanding)", store.held.length === 1, store.held.length);
  // Settle newest first: a save that did not wait for the one before it would land an older record over a newer one.
  const drain = setInterval(() => store.held.pop()?.settle(), 10);
  const [two, three] = await Promise.all(both);
  clearInterval(drain);
  const saved = new Set(store.entries.map((e) => e.sessionId));
  check("every save waited its turn, so the record holds all 3 sessions as answered", store.entries.length === 3 && [opened, two!, three!].every((o) => saved.has(o.sessionId)) && store.entries.every((e) => !e.pending), store.entries);
  let closedYet = false;
  const closing = s.close(alice, opened.sessionId).then((r) => { closedYet = true; return r; });
  await until(() => activeOf(opened.sessionId) === 0 && store.held.length === 1);
  await wait(100);
  check("close stops the browser but does not answer before the record's removal is saved", activeOf(opened.sessionId) === 0 && !closedYet);
  store.held.shift()!.settle();
  check("then close answers, and the saved record no longer holds the session",
    (await closing).stoppedBrowsers === 1 && store.entries.length === 2 && !store.entries.some((e) => e.sessionId === opened.sessionId));
  // The process dies here, with two sessions open and no shutdown.
  const recorded = [...store.entries];
  check("a pool given a record made under another key, or under none, refuses to start (2 of 2)",
    [{ keyRef: "member" }, {}].filter((o) => { try { new BrowserUseSessions(new BrowserUseApi(KEY), limits(), { log, store: slowStore(recorded), ...o }).shutdown(); return false; } catch { return true; } }).length === 2);
  const next = slowStore(recorded);
  next.hold = false;
  const restarted = new BrowserUseSessions(new BrowserUseApi(KEY), limits({ leaseMs: 400 }), { log, store: next, keyRef: "space" });
  const cleared = await until(() => next.entries.length === 0);
  check("a pool built from that record after the crash stops both browsers it holds (2 of 2) and empties the record",
    cleared && activeOf(two!.sessionId) === 0 && activeOf(three!.sessionId) === 0, next.entries);
  await restarted.shutdown();
  store.hold = false;
  await s.shutdown();
}

async function capsOptional(): Promise<void> {
  const s = new BrowserUseSessions(new BrowserUseApi(KEY), { leaseMs: 60_000 }, { log });
  const opened = [];
  for (const task of ["one", "two", "three"]) opened.push(await s.run(alice, { task }).catch((e: unknown) => e as Error));
  check("with no maxSessions, a third session opens (3 of 3)", new Set(opened.map((o) => (o instanceof Error ? o.message : o.sessionId))).size === 3 && !opened.some((o) => o instanceof Error), opened);
  check("with no maxRunCostUsd, no run sends maxCostUsd, so Browser Use's own session budget applies (0 of 3)", fake.runBodies.slice(-3).every((b) => !("maxCostUsd" in b)), fake.runBodies.slice(-3));
  await s.shutdown();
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
  await custodyRecordsBeforeAsking();
  await restartStopsRecordedSession();
  await restartHoldsUnknownStart();
  await followUpUnknownKeepsSession();
  await unconfirmedCancelKeepsSession();
  await onePendingStartPerSession();
  await mismatchedAnswersKeepCustody();
  await foreignSessionNeverCleared();
  await oldTeardownCannotReleaseNewerStart();
  await listingWithoutKnownRunProvesNothing();
  await stopMustReportStopped();
  await shutdown();
  await runEndCloses();
  await poolsPerCaller();
  await hostStop();
  await changeEvents();
  await durableCustody();
  await capsOptional();
  await wrongKey();
  const active = [...fake.browsers.values()].filter((b) => b.active).length;
  check("no browser the stand-in started is still running", active === 0, active);
  check("every request carried the key except the two wrong-key probes", fake.badKey === 2, fake.badKey);
} finally {
  restore();
  await fake.close();
  rmSync(home, { recursive: true, force: true });
}
finish();
