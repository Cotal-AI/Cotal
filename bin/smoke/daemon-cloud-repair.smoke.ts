/**
 * Cloud asks a computer to repair (#10913 step 3), end to end: the shipped `serveDaemon` polls a
 * loopback account host whose per-computer spaces document carries a `repair` request, and the
 * cells read what the service sends back in its heartbeat.
 *
 * Cells (each asserts counts):
 *  C1  the heartbeat says the service takes repair requests (`capabilities: ["repair-v1"]`);
 *  C2  a `plan` request is answered in a heartbeat within one poll: state planned, a 64-hex digest,
 *      the steps, an ISO completedAt; the service ran 1 plan;
 *  C3  the same revision again runs nothing: after 3 more polls the ack is the same and still 1 plan ran;
 *  C4  an `apply` with a digest from no plan is refused plan-changed with a fresh digest;
 *  C5  an `apply` with the planned digest runs once, with repaired a boolean (this plan has no fix
 *      step; `daemon-cloud-repair-real.smoke.ts` runs real fix steps);
 *  C6  a `reset` request is refused needs-this-computer, and nothing runs;
 *  C7  an `apply` while a local change holds the agent-app gate is answered waiting, then applied
 *      once the gate is free, still one apply for that revision;
 *  C8  after a service restart every heartbeat still carries the latest ack, and the handled
 *      revision does not run again;
 *  C9  no ack string carries a path, the home folder name or the account's subject;
 *  C10 an apply waiting on the gate is withdrawn by a newer plan: the plan is answered and the apply never runs;
 *  C11 once an ack exists, every heartbeat after it carries an ack;
 *  C12 an unknown request kind is answered unsupported and runs nothing.
 *  C13 a large saved ack is shortened or omitted so a registration can still be followed by a desired-spaces read.
 * Then the repair door alone, with a recording runner:
 *  U1  one read of the computer answers two accounts, each for its own spaces only, and an apply runs
 *      bound to the requesting account's spaces;
 *  U2  a run the service started and never finished is answered interrupted with a fresh plan, and 0 applies run;
 *  U3  a takeover is needs-you in the plan and refused needs-this-computer even with its consent; a
 *      listed step that asks first needs its own consent, not another's. Only known named consents are kept;
 *  U4  Repair's own words (a Windows path, a macOS home path, a command, names, another account's IdP
 *      host) never reach the ack, and another account's sign-in step is left out;
 *  U5  an ack keeps at most 32 steps and 300 characters a string, and fits its share of the heartbeat;
 *  U6  a step Repair adds later is local-only: needs-you in the plan, needs-this-computer on apply;
 *  U7  the planner's `agent-apps` fix (a pickup that refreshes and restarts the service) is needs-you
 *      for a request from the account, and an apply with every consent runs nothing;
 *  U8  a space id over 300 characters is left out of the ack.
 *  U9  the connectors are offered to the account when one of its own spaces stopped on them; the local step keeps
 *      main's fields, and the apply runs;
 *  U10 another account's running agent host (answering, starting, restarting, stopping, refused with a process,
 *      or an unknown state) does not hold the step back: it is offered and the apply runs. A connector failure
 *      that is only another account's keeps the step needs-you, and the apply is refused needs-this-computer;
 *  U11 a plan the planner didn't make (a copy, or one parsed from JSON) carries no failure facts, so the step is
 *      never the account's. An update in progress (`GENERATION_PENDING`) is waiting; any other refusal is failed.
 *
 * Run: tsx bin/smoke/daemon-cloud-repair.smoke.ts   (Linux and macOS)
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { closeSync, constants, mkdirSync, mkdtempSync, openSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { lockExclusiveNb } from "@cotal-ai/seat";
import { saveIdpSession, signedInMachineAccounts } from "@cotal-ai/auth";
import { skipSuite } from "@cotal-ai/smoke-kit";
import { accountRecordDir } from "../daemon/account-identity.js";
import { pollAccountComputer, type AccountPollContext } from "../daemon/account-retry.js";
import { daemonPathsFor, ensureStateDir } from "../daemon/endpoint.js";
import { serveDaemon } from "../daemon/server.js";
import { ACK_MAX_BYTES, ACK_MAX_CHARS, createCloudRepair, parseRepairRequest, remoteRefusal, type CloudRepairRunner, type RepairAck } from "../daemon/cloud-repair.js";
import { managerStartFailure } from "../daemon/manager-start-failure.js";
import { planFrom, runSteps, scopePlan, type RepairPlan, type RepairStep } from "../daemon/repair.js";
import type { DaemonStatus, HostedManager } from "../daemon/protocol.js";

if (process.platform === "win32") skipSuite("daemon cloud repair: unix socket fixture");
const root = mkdtempSync(join(tmpdir(), "dcr-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && !["COTAL_TELEMETRY", "COTAL_SKIP_CONNECTOR_SEED"].includes(key)) delete process.env[key];
const home = join(root, "home-person");
mkdirSync(home, { mode: 0o700 });
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.COTAL_HOME = join(root, "cotal");
const machineHome = process.env.COTAL_HOME;
// The service runs from the CLI's own entry, and Repair's plan reads where that entry is
// (`thisCopyTemporary`), so the in-process service is started as that entry, not as this suite.
process.argv[1] = fileURLToPath(new URL("../cotal.ts", import.meta.url));
const runtime = join(root, "rt"); mkdirSync(runtime, { mode: 0o700 });
const SUB = "subject-of-person";

type Ack = { revision: number; state: string; completedAt: string; digest?: string; repaired?: unknown; reason?: string; steps?: Record<string, unknown>[] };
const heartbeats: Record<string, unknown>[] = [];
let request: Record<string, unknown> | undefined;
let gets = 0;
let lastHeartbeatBytes = 0;
const fixture = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  const machine = req.url?.match(/^\/api\/cli\/machines\/([0-9a-f-]+)(\/spaces)?$/);
  if (!machine) { res.writeHead(404); res.end("{}"); return; }
  if (req.method === "PUT") {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      lastHeartbeatBytes = Buffer.byteLength(body);
      if (lastHeartbeatBytes > 16_384) { res.writeHead(413); res.end(); return; }
      heartbeats.push(JSON.parse(body) as Record<string, unknown>);
      res.end(JSON.stringify({ v: 1, machine: { id: machine[1], lastSeenAt: new Date().toISOString() } }));
    });
    return;
  }
  gets++;
  // The request's revision is part of the ETag, as Cloud does it, so a new request is never a 304.
  const etag = `"r${JSON.stringify(request ?? null).length}-${String(request?.revision ?? 0)}"`;
  if (req.headers["if-none-match"] === etag) { res.writeHead(304); res.end(); return; }
  res.setHeader("etag", etag);
  res.end(JSON.stringify({ v: 1, machineId: machine[1], revision: 1, bindingRevisions: {}, account: { idpUrl, issuer, sub: SUB }, spaces: [], ...(request ? { repair: request } : {}) }));
});
await new Promise<void>(resolve => fixture.listen(0, "127.0.0.1", resolve));
const issuer = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const idpUrl = `${issuer}/api/auth`;
saveIdpSession(machineHome, idpUrl, { token: "fixture-session", sub: SUB, expiresAt: Date.now() / 1000 + 3600 });
const paths = daemonPathsFor(machineHome, { XDG_RUNTIME_DIR: runtime });
const log: string[] = [];
const serve = () => serveDaemon({ paths, version: "0.184.9", sessionDir: machineHome, log: line => { log.push(line); } });
let daemon = await serve();
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const ack = (beat: Record<string, unknown> | undefined) => beat?.repair as Ack | undefined;
const runs = (kind: string, revision: number) => log.filter(line => line === `cloud repair: ${kind} revision ${revision}`).length;
/** Wait for `test`. A wait that only counts polls gets more room: the service polls every 5 seconds,
 *  so three polls take 15 seconds before any load. */
async function until(test: () => boolean, label: string, ms = 15_000) {
  const end = Date.now() + ms;
  while (!test() && Date.now() < end) await sleep(50);
  assert.ok(test(), label);
}
/** The first heartbeat sent after `from` whose ack has this revision and state. */
const ackAfter = (from: number, revision: number, state: string) => heartbeats.slice(from).map(ack).find(item => item?.revision === revision && item.state === state);
const failures: string[] = [];
let passed = 0;
async function cell(name: string, body: () => Promise<void>) {
  try { await body(); passed++; console.log(`PASS ${name}`); }
  catch (error) { failures.push(name); console.log(`FAIL ${name}: ${error instanceof Error ? error.message : String(error)}`); }
}

async function checkHeartbeatBudget() {
  const [account] = signedInMachineAccounts(machineHome);
  assert.ok(account);
  const record = { key: account.ownerKey, dir: accountRecordDir(machineHome, { issuer, sub: SUB }) };
  const header = { revision: 8, state: "planned" as const, completedAt: new Date().toISOString(), digest: "a".repeat(64) };
  const savedAck = { ...header, steps: Array.from({ length: 15 }, (_, i) => ({
    step: "spaces", outcome: "fix", found: `${i + 1} spaces have stopped.`, spaces: ["界".repeat(42)], change: "Start those spaces again. ".repeat(4),
  })) };
  assert.ok(Buffer.byteLength(JSON.stringify(savedAck)) <= ACK_MAX_BYTES);
  const capacityManagers = Array.from({ length: 90 }, (_, i) => ({ spaceId: `sp_${i}_${"x".repeat(90)}`, instanceId: String(i).padStart(36, "0") }));
  let managers = capacityManagers;
  const report = [managerStartFailure("failed-space", "start-failed")];
  const reconciler = { hostedManagers: () => managers, managerStartFailures: () => report, apply: async () => {} };
  const machineId = randomUUID();
  const context: AccountPollContext = { state: { mode: "account", hostSupport: "unknown", spaces: [] }, abort: new AbortController(), lastHeartbeat: 0, failures: 0, retryAt: 0 };
  const poll = async (repair?: ReturnType<typeof createCloudRepair>, name = "near capacity") => {
    const before = gets, beforePuts = heartbeats.length;
    const refuse = () => assert.fail("the local host should answer both requests");
    await pollAccountComputer(machineHome, account, machineId, name, "test", undefined, undefined, reconciler, context,
      context.abort.signal, { beginRetry: refuse, finishRetry: () => {}, requireSignIn: refuse, log: line => { log.push(line); } }, repair);
    assert.equal(gets, before + 1, "the heartbeat is followed by a desired-spaces GET");
    assert.equal(heartbeats.length, beforePuts + 1);
    assert.equal(context.state.desiredRevision, 1);
    assert.ok(lastHeartbeatBytes <= 16_384);
    return heartbeats.at(-1)!;
  };
  const withSaved = async (ack: RepairAck, check: (repair: ReturnType<typeof createCloudRepair>) => Promise<void>) => {
    writeFileSync(join(record.dir, "repair.json"), JSON.stringify({ v: 1, handled: ack.revision, ack }), { mode: 0o600 });
    const repair = createCloudRepair({ plan: async () => assert.fail("no repair requested"), apply: async () => assert.fail("no repair requested"), busy: () => false }, {
      scope: () => ({ spaces: new Set<string>(), spaceId: () => undefined }),
    });
    try { await check(repair); assert.deepEqual(repair.ack(record), ack); }
    finally { await repair.close(); }
  };
  const original = await poll();
  const compact = { ...original, capabilities: ["repair-v1"], managerStartFailures: report.map(({ message: _, ...row }) => row) };
  await withSaved(savedAck, async repair => {
    assert.deepEqual(await poll(repair), compact, "an oversized plan is never shown with incomplete steps");
    assert.match(log.at(-1) ?? "", /revision 8 ack did not fit safely/);
  });
  const { digest: _, ...result } = header;
  const applied = { ...result, revision: 9, state: "applied" as const, repaired: true, steps: [{ ...savedAck.steps[0]!, changed: true as const }, ...savedAck.steps.slice(1)] };
  await withSaved(applied, async repair => {
    const beat = await poll(repair);
    const steps = (beat.repair as RepairAck).steps ?? [];
    const compactSteps = applied.steps.map(({ change: _, ...step }) => step);
    assert.ok(steps.length > 0 && steps.length < applied.steps.length);
    assert.deepEqual(beat, { ...compact, repair: { ...applied, trimmed: true, steps: compactSteps.slice(0, steps.length) } });
    assert.ok(Buffer.byteLength(JSON.stringify({ ...beat, repair: { ...applied, trimmed: true, steps: compactSteps.slice(0, steps.length + 1) } })) > 16_384);
    assert.match(log.at(-1) ?? "", /revision 9 ack was trimmed/);
  });
  const failed = { ...applied, revision: 10, state: "failed" as const, repaired: false, steps: [...applied.steps.slice(0, -1), { ...savedAck.steps.at(-1)!, failed: true as const }] };
  await withSaved(failed, async repair => {
    assert.deepEqual(await poll(repair), compact, "an oversized failure is omitted when its failed step cannot fit");
    const { managerStartFailures: _, ...base } = compact;
    const atLimit = "x".repeat(16_384 - Buffer.byteLength(JSON.stringify({ ...base, name: "" })));
    context.lastHeartbeat = 0;
    assert.deepEqual(await poll(repair, atLimit), { ...base, name: atLimit });
    assert.equal(lastHeartbeatBytes, 16_384);
    managers = [];
    assert.deepEqual(await poll(repair), { ...compact, managers, managerStartFailures: report, repair: failed });
  });
}

try {
  await until(() => heartbeats.length > 0 && gets > 0, "the service registered and polled");
  await cell("C1 the heartbeat says the service takes repair requests", async () => {
    assert.deepEqual(heartbeats.at(-1)!.capabilities, ["repair-v1"]);
  });
  let digest = "";
  await cell("C2 a plan request is answered in a heartbeat within one poll", async () => {
    const from = heartbeats.length;
    request = { revision: 1, request: "plan" };
    await until(() => ackAfter(from, 1, "planned") !== undefined, "a planned ack for revision 1 arrives", 12_000);
    const planned = ackAfter(from, 1, "planned")!;
    assert.match(planned.digest ?? "", /^[0-9a-f]{64}$/);
    assert.ok(Array.isArray(planned.steps) && planned.steps.length >= 1 && planned.steps.length <= 32, "the plan's steps, at most 32");
    assert.ok(Number.isFinite(Date.parse(planned.completedAt)) && new Date(planned.completedAt).toISOString() === planned.completedAt, "completedAt is an ISO time");
    assert.equal(runs("plan", 1), 1, "1 plan ran");
    digest = planned.digest!;
  });
  await cell("C3 the same revision again runs nothing", async () => {
    const before = ack(heartbeats.at(-1));
    const polled = gets;
    await until(() => gets >= polled + 3, "3 more polls", 60_000);
    assert.equal(runs("plan", 1), 1, "still 1 plan ran");
    await until(() => heartbeats.length > 0, "a heartbeat");
    assert.deepEqual(ack(heartbeats.at(-1)), before, "the ack is unchanged");
  });
  await cell("C4 an apply with a digest from no plan is refused plan-changed with a fresh digest", async () => {
    const from = heartbeats.length;
    request = { revision: 2, request: "apply", digest: "0".repeat(64), consent: [] };
    await until(() => ackAfter(from, 2, "refused") !== undefined, "a refused ack for revision 2");
    const refused = ackAfter(from, 2, "refused")!;
    assert.equal(refused.reason, "plan-changed");
    assert.equal(refused.digest, digest, "the fresh plan's digest, so Cloud can apply it");
    assert.equal(runs("apply", 2), 0, "nothing was applied");
  });
  await cell("C5 an apply with the planned digest is applied", async () => {
    const from = heartbeats.length;
    request = { revision: 3, request: "apply", digest, consent: [] };
    await until(() => ackAfter(from, 3, "applied") !== undefined, "an applied ack for revision 3");
    const applied = ackAfter(from, 3, "applied")!;
    assert.equal(typeof applied.repaired, "boolean");
    assert.equal(runs("apply", 3), 1, "1 apply ran");
  });
  await cell("C6 a reset request is refused needs-this-computer and runs nothing", async () => {
    const from = heartbeats.length;
    request = { revision: 4, request: "reset" };
    await until(() => ackAfter(from, 4, "refused") !== undefined, "a refused ack for revision 4");
    assert.equal(ackAfter(from, 4, "refused")!.reason, "needs-this-computer");
    assert.equal(log.filter(line => / revision 4$/.test(line) && !/reset refused/.test(line)).length, 0, "no plan or apply ran for it");
  });
  await cell("C7 an apply while a local change holds the gate waits, then applies once", async () => {
    ensureStateDir(paths);
    const gate = openSync(join(paths.state, "agent-app.lock"), constants.O_RDWR | constants.O_CREAT, 0o600);
    assert.ok(lockExclusiveNb(gate), "the smoke holds the agent-app gate");
    const from = heartbeats.length;
    try {
      request = { revision: 5, request: "apply", digest, consent: [] };
      await until(() => ackAfter(from, 5, "waiting") !== undefined, "a waiting ack for revision 5");
      assert.equal(runs("apply", 5), 0, "nothing ran while the gate was held");
    } finally { closeSync(gate); }
    await until(() => ackAfter(from, 5, "applied") !== undefined, "an applied ack for revision 5 once the gate is free");
    assert.equal(runs("apply", 5), 1, "1 apply ran for revision 5");
  });
  await cell("C8 after a restart every heartbeat carries the latest ack, and it does not run again", async () => {
    const latest = ack(heartbeats.at(-1));
    assert.equal(latest?.revision, 5);
    await daemon.close();
    log.length = 0;
    const from = heartbeats.length;
    daemon = await serve();
    await until(() => heartbeats.length >= from + 1 && gets > 0, "the restarted service sent a heartbeat");
    const after = heartbeats.slice(from);
    assert.ok(after.length >= 1 && after.every(beat => JSON.stringify(ack(beat)) === JSON.stringify(latest)), `${after.length} heartbeat(s) after the restart carry the same ack`);
    const polled = gets;
    await until(() => gets >= polled + 2, "2 more polls", 60_000);
    assert.equal(runs("apply", 5), 0, "the handled revision did not run again");
  });
  await cell("C9 no ack string carries a path, the home folder name or the account's subject", async () => {
    const text = JSON.stringify(heartbeats.map(ack).filter(Boolean));
    assert.ok(text.length > 2, "there were acks to check");
    for (const secret of [basename(home), SUB, machineHome, root]) assert.ok(!text.includes(secret), `no ack carries ${secret}`);
    for (const item of heartbeats.map(ack).filter(Boolean) as Ack[])
      for (const step of item.steps ?? []) for (const value of Object.values(step)) if (typeof value === "string") {
        assert.ok(value.length <= 300, "at most 300 characters");
        assert.doesNotMatch(value, /[\\/`~]/, "no path or command");
      }
  });
  await cell("C10 an apply waiting on the gate is withdrawn by a newer plan", async () => {
    const gate = openSync(join(paths.state, "agent-app.lock"), constants.O_RDWR | constants.O_CREAT, 0o600);
    assert.ok(lockExclusiveNb(gate), "the smoke holds the agent-app gate");
    const from = heartbeats.length;
    try {
      request = { revision: 6, request: "apply", digest, consent: [] };
      await until(() => ackAfter(from, 6, "waiting") !== undefined, "a waiting ack for revision 6");
      request = { revision: 7, request: "plan" };
      await until(() => ackAfter(from, 7, "planned") !== undefined, "the newer plan is answered while the gate is held");
    } finally { closeSync(gate); }
    const polled = gets;
    await until(() => gets >= polled + 3, "3 more polls with the gate free", 60_000);
    assert.equal(runs("apply", 6), 0, "the withdrawn apply never ran");
    assert.equal(heartbeats.slice(from).map(ack).filter(item => item?.revision === 6 && item.state !== "waiting").length, 0, "revision 6 was never answered as run");
  });
  await cell("C11 once an ack exists, every heartbeat after it carries one", async () => {
    const first = heartbeats.findIndex(beat => ack(beat) !== undefined);
    assert.ok(first >= 0);
    const after = heartbeats.slice(first);
    assert.equal(after.filter(beat => ack(beat) === undefined).length, 0, `all ${after.length} heartbeats after the first ack carry one`);
  });
  await cell("C12 an unknown request kind is answered unsupported and runs nothing", async () => {
    const from = heartbeats.length;
    request = { revision: 8, request: "frobnicate", consent: ["takeover"] };
    await until(() => ackAfter(from, 8, "unsupported") !== undefined, "an unsupported ack for revision 8");
    assert.equal(log.filter(line => / revision 8$/.test(line) && !/unsupported/.test(line)).length, 0, "no plan or apply ran for it");
  });
  await daemon.close();
  request = undefined;
  await cell("C13 a saved ack cannot crowd out a desired-spaces read", checkHeartbeatBudget);
} finally {
  await daemon.close();
  fixture.closeAllConnections();
  await new Promise<void>(resolve => fixture.close(() => resolve()));
}

// The repair door alone: a recording runner in place of this computer's Repair.
const step = (name: string, outcome: RepairStep["outcome"], found: string, extra: Partial<RepairStep> = {}): RepairStep => ({ step: name as RepairStep["step"], outcome, found, ...extra });
/** Account `one` holds `team`; account `two` holds `other`. */
const SCOPES: Record<string, { spaces: Set<string>; ids: Record<string, string> }> = {
  one: { spaces: new Set(["team"]), ids: { team: "sp_team" } },
  two: { spaces: new Set(["other"]), ids: { other: "sp_other" } },
};
function door(plan: RepairPlan, busy = false) {
  const calls = { plan: 0, apply: 0, scopes: [] as string[][] };
  const runner: CloudRepairRunner = {
    plan: async () => { calls.plan++; return plan; },
    apply: async (_digest, _consent, scope) => { calls.apply++; calls.scopes.push([...scope.spaces]); return { result: { steps: plan.steps.map(item => item.outcome === "fix" ? { ...item, changed: "done" } : item), repaired: true } }; },
    busy: () => busy,
  };
  const repair = createCloudRepair(runner, { scope: key => { const own = SCOPES[key] ?? { spaces: new Set<string>(), ids: {} }; return { spaces: own.spaces, spaceId: slug => own.ids[slug] }; }, settleMs: 20 });
  const account = (key: string) => { const dir = join(root, "door", key); mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(join(dir, "repair.json"), JSON.stringify({ v: 1, handled: 0 }), { mode: 0o600 }); return { key, dir }; };
  const settle = async (test: () => boolean) => { for (let i = 0; i < 200 && !test(); i++) await sleep(10); };
  return { repair, calls, account, settle };
}
const safePlan: RepairPlan = { digest: "a".repeat(64), steps: [step("service-owner", "ok", "This copy of Cotal runs the background service."), step("spaces", "fix", "2 spaces have stopped on this computer.", { change: "Start those spaces again.", spaces: ["team", "other"] })] };
await cell("U1 one read answers two accounts, each for its own spaces; identical applies share one run", async () => {
  const { repair, calls, account, settle } = door(safePlan);
  const one = account("one"), two = account("two");
  repair.offer(one, { revision: 1, request: "plan" }, true);
  repair.offer(two, { revision: 4, request: "plan" }, true);
  await settle(() => repair.ack(one)?.state === "planned" && repair.ack(two)?.state === "planned");
  assert.equal(calls.plan, 1, "1 read of the computer for 2 requests");
  assert.deepEqual([repair.ack(one)?.revision, repair.ack(two)?.revision], [1, 4], "each account acked at its own revision");
  assert.deepEqual(repair.ack(one)?.steps?.[1]?.spaces, ["sp_team"], "account one sees only its own space, by id");
  assert.deepEqual(repair.ack(two)?.steps?.[1]?.spaces, ["sp_other"], "account two sees only its own");
  assert.notEqual(repair.ack(one)?.digest, repair.ack(two)?.digest, "each account's plan has its own digest");
  repair.offer(one, { revision: 2, request: "apply", digest: repair.ack(one)!.digest!, consent: [] }, true);
  await settle(() => repair.ack(one)?.state === "applied");
  assert.equal(calls.apply, 1);
  assert.deepEqual(calls.scopes[0], ["team"], "the run is bound to account one's spaces");
  assert.equal(repair.ack(one)?.steps?.[1]?.changed, true, "changed is a boolean flag");
  await repair.close();
});
await cell("U2 a run the service never finished is answered interrupted, and never runs again", async () => {
  const { repair, calls, account, settle } = door(safePlan);
  const one = account("one");
  writeFileSync(join(one.dir, "repair.json"), JSON.stringify({ v: 1, handled: 2, inProgress: 3 }), { mode: 0o600 });
  repair.offer(one, { revision: 3, request: "apply", digest: "f".repeat(64), consent: [] }, true);
  await settle(() => repair.ack(one) !== undefined);
  const answered = repair.ack(one)!;
  assert.equal(answered.state, "interrupted");
  assert.equal(answered.revision, 3);
  assert.match(answered.digest ?? "", /^[0-9a-f]{64}$/, "with a fresh plan to apply");
  repair.offer(one, { revision: 3, request: "apply", digest: answered.digest!, consent: [] }, true);
  await sleep(100);
  assert.equal(calls.apply, 0, "0 applies ran for the interrupted revision");
  await repair.close();
});
await cell("U3 a step outside the door's list is needs-this-computer whatever the consent; a listed consent step needs its consent", async () => {
  const takeover: RepairPlan = { digest: "b".repeat(64), steps: [step("service-owner", "fix", "Another copy of the Cotal app runs the background service.", { consent: "takeover", change: "Use this app for the background service." })] };
  const parsed = parseRepairRequest({ revision: 1, request: "apply", digest: takeover.digest, consent: ["takeover", "start-stopped", "remove-old-registration", "everything"] });
  assert.deepEqual(parsed && "consent" in parsed ? parsed.consent : undefined, ["takeover", "start-stopped", "remove-old-registration"], "each named known consent is kept, an unknown one dropped");
  const none = parseRepairRequest({ revision: 1, request: "apply", digest: takeover.digest, consent: [] });
  assert.deepEqual(none && "consent" in none ? none.consent : undefined, [], "no consent is implied");
  const { repair, calls, account, settle } = door(takeover);
  const one = account("one");
  repair.offer(one, { revision: 1, request: "plan" }, true);
  await settle(() => repair.ack(one)?.state === "planned");
  assert.equal(repair.ack(one)?.steps?.[0]?.outcome, "needs-you", "the takeover shows as needing the person here");
  assert.equal(repair.ack(one)?.steps?.[0]?.consent, undefined, "and asks the account for no consent");
  repair.offer(one, { revision: 2, request: "apply", digest: repair.ack(one)!.digest!, consent: ["takeover"] }, true);
  await settle(() => repair.ack(one)?.revision === 2);
  assert.equal(repair.ack(one)?.reason, "needs-this-computer", "refused even with the takeover consent");
  assert.equal(calls.apply, 0, "0 applies");
  await repair.close();
  const stale: RepairPlan = { digest: "c".repeat(64), steps: [step("stale-registration", "fix", "An old copy of this computer's agent host is still registered in team.", { space: "team", consent: "remove-old-registration", change: "Remove the old registration and start the agent host again." })] };
  const second = door(stale);
  const two = second.account("one");
  second.repair.offer(two, { revision: 1, request: "plan" }, true);
  await second.settle(() => second.repair.ack(two)?.state === "planned");
  const digest = second.repair.ack(two)!.digest!;
  second.repair.offer(two, { revision: 2, request: "apply", digest, consent: ["start-stopped"] }, true);
  await second.settle(() => second.repair.ack(two)?.revision === 2);
  assert.equal(second.repair.ack(two)?.reason, "needs-consent", "another step's consent does not stand in");
  second.repair.offer(two, { revision: 3, request: "apply", digest, consent: ["remove-old-registration"] }, true);
  await second.settle(() => second.repair.ack(two)?.revision === 3);
  assert.equal(second.repair.ack(two)?.state, "applied");
  assert.equal(second.calls.apply, 1, "1 apply with its own consent");
  await second.repair.close();
});
await cell("U4 Repair's own words never reach the ack, only the door's fixed sentences", async () => {
  const leaky: RepairPlan = { digest: "c".repeat(64), steps: [
    step("spaces", "fix", "Start failed at C:\\Users\\alice\\AppData\\Local\\Cotal\\node.exe", { change: "Run `cotal daemon start` again.", spaces: ["team"] }),
    step("agent-apps", "fix", "Missing /Users/alice/Library/Application Support/Cotal", { change: "Find the agent apps for person-label." }),
    step("stale-registration", "fix", "An old registration is left in team.", { space: "team", consent: "remove-old-registration", change: "Remove the old registration." }),
    step("account", "needs-you", "Sign in to id.example.org again to keep using this computer from your spaces.", { space: "https://id.example.org/api/auth" }),
    step("spaces", "ok", "Ok"),
  ] };
  const { repair, account, settle } = door(leaky);
  const one = account("one");
  repair.offer(one, { revision: 1, request: "plan" }, true);
  await settle(() => repair.ack(one) !== undefined);
  const text = JSON.stringify(repair.ack(one));
  for (const secret of ["alice", "C:\\", "/Users", "AppData", "cotal daemon", "person-label", "\"team\"", " team.", "id.example.org", "Ok\""]) assert.ok(!text.includes(secret), `the ack has no ${secret}`);
  assert.equal(repair.ack(one)?.steps?.[2]?.space, "sp_team", "the space is its id");
  assert.equal(repair.ack(one)?.steps?.length, 4, "another account's sign-in step is not this account's");
  await repair.close();
});
await cell("U5 an ack keeps at most 32 steps and 300 characters a string", async () => {
  const many: RepairPlan = { digest: "d".repeat(64), steps: Array.from({ length: 40 }, (_, i) => step("stale-registration", "fix", i === 0 ? "x".repeat(400) : `old registration ${i}`, { change: "y".repeat(301), space: "team", consent: "remove-old-registration" })) };
  const { repair, account, settle } = door(many);
  const one = account("one");
  repair.offer(one, { revision: 1, request: "plan" }, true);
  await settle(() => repair.ack(one) !== undefined);
  const answered = repair.ack(one) as RepairAck;
  assert.ok((answered.steps?.length ?? 0) <= 32, `${answered.steps?.length} steps`);
  const strings = JSON.stringify(answered).match(/"(?:[^"\\]|\\.)*"/g) ?? [];
  assert.equal(strings.filter(item => item.length - 2 > 300).length, 0, "no string over 300 characters");
  assert.ok(Buffer.byteLength(JSON.stringify(answered)) <= ACK_MAX_BYTES, "within its share of the heartbeat");
  await repair.close();
});
await cell("U6 a step Repair adds later is local-only until the door lists it", async () => {
  const later: RepairPlan = { digest: "e".repeat(64), steps: [step("service-owner", "ok", "This copy of Cotal runs the background service."), step("future-step" as RepairStep["step"], "fix", "Something new.", { change: "Do the new thing." })] };
  const { repair, calls, account, settle } = door(later);
  const one = account("one");
  repair.offer(one, { revision: 1, request: "plan" }, true);
  await settle(() => repair.ack(one)?.state === "planned");
  repair.offer(one, { revision: 2, request: "apply", digest: repair.ack(one)!.digest!, consent: ["takeover", "start-stopped", "remove-old-registration"] }, true);
  await settle(() => repair.ack(one)?.revision === 2);
  assert.equal(repair.ack(one)?.reason, "needs-this-computer");
  assert.equal(repair.ack(one)?.steps?.[1]?.outcome, "needs-you");
  assert.equal(calls.apply, 0, "0 applies");
  await repair.close();
});
await cell("U7 finding agent apps never runs from the account: the pickup would restart the service", async () => {
  // The planner's own steps for a service that runs this version and has an answering Manager with no
  // available connector, the state that makes `agent-apps` a fix (and its pickup refresh the service).
  const status = { version: "9.9.9", managers: [{ space: "team", state: "answering", restarts: 0, hostingIntent: true, connectors: [{ agent: "claude", state: "missing" }] }], agents: [] } as unknown as DaemonStatus;
  const local = planFrom({ status, statusUnknown: false, service: { kind: "this" } }, "9.9.9");
  assert.equal(local.steps.find(item => item.step === "agent-apps")?.outcome, "fix", "on this computer, Repair offers the pickup");
  assert.equal(remoteRefusal(scopePlan(local, { spaces: new Set(["team"]) }), ["takeover", "start-stopped", "remove-old-registration"]), "needs-this-computer", "for a request from the account, it needs the person here");
  const { repair, calls, account, settle } = door(local);
  const one = account("one");
  repair.offer(one, { revision: 1, request: "plan" }, true);
  await settle(() => repair.ack(one)?.state === "planned");
  const row = repair.ack(one)?.steps?.find(item => item.step === "agent-apps");
  assert.equal(row?.outcome, "needs-you");
  assert.equal(row?.change, undefined, "no change is offered");
  repair.offer(one, { revision: 2, request: "apply", digest: repair.ack(one)!.digest!, consent: ["takeover", "start-stopped", "remove-old-registration"] }, true);
  await settle(() => repair.ack(one)?.revision === 2);
  assert.equal(repair.ack(one)?.reason, "needs-this-computer", "the apply is refused");
  assert.equal(calls.apply, 0, "0 applies, so no pickup and no restart");
  await repair.close();
});
await cell("U8 a space id over the character bound is left out of the ack", async () => {
  const long = "s".repeat(ACK_MAX_CHARS + 1);
  SCOPES.long = { spaces: new Set(["team"]), ids: { team: long } };
  const plan: RepairPlan = { digest: "f".repeat(64), steps: [step("spaces", "fix", "1 space has stopped on this computer.", { spaces: ["team"] })] };
  const { repair, account, settle } = door(plan);
  const one = account("long");
  repair.offer(one, { revision: 1, request: "plan" }, true);
  await settle(() => repair.ack(one) !== undefined);
  const strings = JSON.stringify(repair.ack(one)).match(/"(?:[^"\\]|\\.)*"/g) ?? [];
  assert.equal(strings.filter(item => item.length - 2 > ACK_MAX_CHARS).length, 0, `no string over ${ACK_MAX_CHARS} characters`);
  assert.equal(repair.ack(one)?.steps?.[0]?.spaces, undefined, "the over-long id is dropped");
  await repair.close();
});
// The connectors step, from the planner itself: account `one` holds `team`; `other` is account two's. A
// connector repair writes a new connector copy beside the one running agent hosts use, so a running host of
// any account never holds it back. These cells cover the plan and the door; the real run is R10 and R11.
const seedFailed = (space: string): HostedManager => ({ space, state: "refused", restarts: 0, hostingIntent: true, reason: "hosted connector reconciliation failed", lastRefusal: "hosted connector reconciliation failed", startupFailure: "connector-setup-failed" });
const SEED_FAILED = seedFailed("team");
const computer = (managers?: HostedManager[]) => ({ version: "9.9.9", ...(managers ? { managers } : {}), agents: [] }) as unknown as DaemonStatus;
const planned = (managers?: HostedManager[]) => planFrom({ status: computer(managers), statusUnknown: false, service: { kind: "this" } }, "9.9.9");
const ONE = { spaces: new Set(["team"]) };
/** The door with a runner that answers each apply as the service would: `refusal`, when set, is the code the
 *  service's `connectors-repair` answered (through `managerViaDaemon`, which wraps it as `LIFECYCLE_BLOCKED`). */
function connectorDoor(plan: RepairPlan, refusal?: string) {
  let applies = 0;
  const runner: CloudRepairRunner = {
    plan: async () => plan,
    apply: async (_digest, _consent, scope) => {
      applies++;
      let failure: unknown;
      const steps = await runSteps(scopePlan(plan, scope).steps, async step => {
        if (step.step === "connectors" && refusal) throw Object.assign(new Error(`the daemon refused connectors-repair: ${refusal}`), { code: "LIFECYCLE_BLOCKED", native: { code: refusal } });
        return "done";
      }, undefined, error => { failure = error; });
      return { result: { steps, repaired: failure === undefined }, failure };
    },
    busy: () => false,
  };
  const repair = createCloudRepair(runner, { scope: key => { const own = SCOPES[key] ?? { spaces: new Set<string>(), ids: {} }; return { spaces: own.spaces, spaceId: slug => own.ids[slug] }; }, settleMs: 20 });
  const account = (key: string) => { const dir = join(root, "connector-door", key); mkdirSync(dir, { recursive: true, mode: 0o700 }); writeFileSync(join(dir, "repair.json"), JSON.stringify({ v: 1, handled: 0 }), { mode: 0o600 }); return { key, dir }; };
  const settle = async (test: () => boolean) => { for (let i = 0; i < 200 && !test(); i++) await sleep(10); };
  return { repair, applies: () => applies, account, settle };
}
async function planThenApply(plan: RepairPlan, refusal?: string) {
  const door = connectorDoor(plan, refusal);
  const one = door.account("one");
  door.repair.offer(one, { revision: 1, request: "plan" }, true);
  await door.settle(() => door.repair.ack(one)?.state === "planned");
  const offered = door.repair.ack(one)!;
  door.repair.offer(one, { revision: 2, request: "apply", digest: offered.digest!, consent: [] }, true);
  await door.settle(() => door.repair.ack(one)?.revision === 2 && (door.repair.ack(one)?.state !== "waiting" || door.applies() > 0));
  const answered = door.repair.ack(one)!;
  await door.repair.close();
  return { offered, answered, applies: door.applies() };
}
await cell("U9 the connectors are offered to the account whose own space stopped on them", async () => {
  // Other accounts' hosts that are not running change nothing either.
  for (const others of [[], [{ space: "other", state: "stopped", restarts: 0 }], [{ space: "other", state: "refused", restarts: 0 }]] as HostedManager[][]) {
    const plan = planned([SEED_FAILED, ...others]);
    const local = plan.steps.find(item => item.step === "connectors")!;
    assert.equal(local.outcome, "fix", "on this computer, Repair offers the connector repair");
    assert.deepEqual(Object.keys(local).sort(), ["change", "found", "outcome", "step"], "the local step has main's fields and no others");
    const { offered, answered, applies } = await planThenApply(plan);
    const row = offered.steps?.find(item => item.step === "connectors");
    assert.equal(row?.outcome, "fix", `the account is offered it (others: ${others.map(item => item.state).join() || "none"})`);
    assert.equal(row?.change, "Set up the agent app connections again.");
    assert.equal(answered.state, "applied", `the apply runs (${answered.state}${answered.reason ? `/${answered.reason}` : ""})`);
    assert.equal(applies, 1, "1 apply");
  }
});
await cell("U10 another account's running agent host does not hold the connectors back; a failure that is only another account's does", async () => {
  const live: HostedManager[] = [
    // Its agent apps are found, so the plan's only fix is the connectors (an answering host without them adds a
    // local-only agent-apps step, U7).
    { space: "other", state: "answering", restarts: 0, hostingIntent: true, pid: 4242, connectors: [{ agent: "claude", state: "available" }] },
    { space: "other", state: "starting", restarts: 0, hostingIntent: true },
    { space: "other", state: "restarting", restarts: 1, hostingIntent: true },
    { space: "other", state: "stopping", restarts: 0 },
    // Refused, but its process is still there.
    { space: "other", state: "refused", restarts: 0, hostingIntent: true, pid: 4243 },
    // Refused in a space this computer still hosts: a retry may start it by itself.
    { space: "other", state: "refused", restarts: 2, hostingIntent: true },
    // A state this version doesn't know is not taken for stopped.
    { space: "other", state: "hibernating" as HostedManager["state"], restarts: 0 },
  ];
  for (const other of live) {
    const { offered, answered, applies } = await planThenApply(planned([SEED_FAILED, other]));
    const row = offered.steps?.find(item => item.step === "connectors");
    assert.equal(row?.outcome, "fix", `another account's ${other.state} host: the account is still offered it`);
    assert.equal(row?.change, "Set up the agent app connections again.");
    assert.equal(answered.state, "applied", `another account's ${other.state} host: the apply runs (${answered.state}${answered.reason ? `/${answered.reason}` : ""})`);
    assert.equal(applies, 1, "1 apply");
  }
  // Only account two's space stopped on connector setup, and no host is live: account one is not offered it.
  const theirs = planned([seedFailed("other")]);
  assert.equal(theirs.steps.find(item => item.step === "connectors")?.outcome, "fix", "on this computer it is a fix");
  const { offered, applies } = await planThenApply(theirs);
  assert.equal(offered.steps?.find(item => item.step === "connectors")?.outcome, "needs-you", "a failure that is only another account's is never the account's to fix");
  assert.equal(applies, 0);
  // Account two's own failure, with account one's host running: account two is offered its repair.
  const both = planned([seedFailed("other"), { space: "team", state: "answering", restarts: 0, hostingIntent: true, pid: 4242, connectors: [{ agent: "claude", state: "available" }] }]);
  assert.equal(remoteRefusal(scopePlan(both, { spaces: new Set(["other"]) }), []), undefined, "account two's request runs while account one's host is up");
});
await cell("U11 a plan the planner didn't make is never the account's; an update waits, and any other refusal fails once", async () => {
  // The failures `scopePlan` reads are kept beside the plan the planner made. A copy of the plan has none of them.
  const plan = planned([SEED_FAILED]);
  assert.equal(scopePlan(plan, ONE).steps.find(item => item.step === "connectors")?.ownFailure, true);
  assert.equal(scopePlan({ ...plan }, ONE).steps.find(item => item.step === "connectors")?.ownFailure, undefined, "a plan rebuilt from its JSON carries no failure facts");
  assert.equal(remoteRefusal(scopePlan(JSON.parse(JSON.stringify(plan)) as RepairPlan, ONE), []), "needs-this-computer");
  // A status with no list of agent hosts gives no connectors fix to narrow.
  assert.equal(planned(undefined).steps.find(item => item.step === "connectors")?.outcome, "ok");
  // An update in progress clears by itself: waiting, tried again on the next poll.
  const updating = await planThenApply(plan, "GENERATION_PENDING");
  assert.equal(updating.answered.state, "waiting", "an update in progress is answered waiting");
  // A refusal that does not clear by itself is a failure, once.
  const broken = await planThenApply(plan, "MANAGER_UNAVAILABLE");
  assert.equal(broken.answered.state, "failed", "a failing repair is answered failed, not run again by itself");
});
console.log(`${passed} of ${passed + failures.length} cells passed${failures.length ? `; failed: ${failures.join(", ")}` : ""}. Fixture kept at ${root}`);
if (failures.length) process.exit(1);
