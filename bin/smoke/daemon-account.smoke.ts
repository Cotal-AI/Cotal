/** Real daemon endpoint against account-computer HTTP routes, in a private machine home. */
import { createHook } from "node:async_hooks";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { saveIdpSession, requestAccountMachine, signedInMachineAccounts } from "@cotal-ai/auth";
import { remoteManagerClient, type ComputerVitals } from "@cotal-ai/manager";
import { createAccountReconciler } from "../daemon/account-reconcile.js";
import { pollAccountComputer, type AccountPollContext } from "../daemon/account-retry.js";
import { ACK_MAX_BYTES, createCloudRepair, type RepairAck } from "../daemon/cloud-repair.js";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { serveDaemon } from "../daemon/server.js";
import { queryDaemon } from "../daemon/client.js";
import { accountComputerId, accountRecordDir } from "../daemon/account-identity.js";
import type { HostedManager } from "../daemon/protocol.js";
import { createServiceConnections } from "../daemon/service.js";

const root = mkdtempSync(join(tmpdir(), "dacct-"));
for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") && !["COTAL_TELEMETRY", "COTAL_SKIP_CONNECTOR_SEED"].includes(key)) delete process.env[key];
const home = join(root, "home");
mkdirSync(home, { mode: 0o700 });
process.env.HOME = home;
process.env.XDG_CONFIG_HOME = join(root, "config");
process.env.COTAL_HOME = join(root, "cotal");
const identityRoot = join(root, "identity-check");
const identitySpace = "read-only-manager";
assert.equal(remoteManagerClient.loadRemoteManagerInstanceId(identityRoot, identitySpace), undefined);
assert.equal(existsSync(identityRoot), false, "reading a missing identity does not create one");
const identity = remoteManagerClient.loadOrCreateRemoteManagerIdentity(identityRoot, identitySpace);
const identityFile = join(identityRoot, ".cotal", `remote-manager.${Buffer.from(identitySpace).toString("hex")}.json`);
const identityBytes = readFileSync(identityFile);
assert.equal(remoteManagerClient.loadRemoteManagerInstanceId(identityRoot, identitySpace), identity.instanceId);
assert.deepEqual(readFileSync(identityFile), identityBytes, "cleanup selection never changes the retained identity");
renameSync(identityFile, `${identityFile}.original`);
symlinkSync(`${identityFile}.original`, identityFile);
assert.throws(() => remoteManagerClient.loadRemoteManagerInstanceId(identityRoot, identitySpace), /not a regular file/);
unlinkSync(identityFile);
writeFileSync(identityFile, '{"v":1,"private":"fixture-private-value"}');
assert.throws(() => remoteManagerClient.loadRemoteManagerInstanceId(identityRoot, identitySpace), error => error instanceof Error && !error.message.includes("fixture-private-value"));
renameSync(`${identityFile}.original`, identityFile);
console.log("ok recorded Manager selection is read-only and refuses corrupt or linked records");
const machineHome = process.env.COTAL_HOME;
const runtime = join(root, "rt"); mkdirSync(runtime, { mode: 0o700 });
let registration: (Record<string, unknown> & { vitals?: ComputerVitals }) | undefined;
let malformed = false;
let wrongComputer = false;
let observeGet: (() => void) | undefined;
let mode = 200, puts = 0, gets = 0, tokens = 0;
let tokenStatus = 200;
let refusal: Record<string, unknown> | undefined;
let retryAfter: string | undefined;
let tokenBody: Record<string, unknown> = { token: "fixture-jwt" };
let revision = 1;
let etag = '"one"';
let conditional: string | undefined;
let persistedBeforePut = false;
let holdGet = false;
let holdNext = false;
let heldReply: import("node:http").ServerResponse | undefined;
const fixture = createServer(async (req, res) => {
  res.setHeader("content-type", "application/json");
  assert.equal(req.headers.authorization, "Bearer fixture-session");
  const machine = req.url?.match(/^\/api\/cli\/machines\/([0-9a-f-]+)(\/spaces)?$/);
  if (req.url === "/api/auth/token") { tokens++; res.writeHead(tokenBody.token ? tokenStatus : 401); res.end(JSON.stringify(tokenBody.token ? tokenBody : {})); return; }
  if (!machine) { res.writeHead(404); res.end("{}"); return; }
  if (req.method === "PUT") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    assert.ok(body.byteLength <= 16384);
    registration = JSON.parse(body.toString("utf8")) as typeof registration;
    puts++;
    persistedBeforePut = readdirSync(join(machineHome, "daemon", "accounts"), { recursive: true }).some(path => String(path).endsWith("computer.json"));
    if (mode !== 200 && mode !== 304) { if (retryAfter) res.setHeader("retry-after", retryAfter); res.writeHead(mode); res.end(JSON.stringify(refusal ?? {})); return; }
    res.end(JSON.stringify({ v: 1, machine: { id: machine[1], lastSeenAt: new Date().toISOString(), revision } })); return;
  }
  gets++; conditional = req.headers["if-none-match"] as string | undefined;
  observeGet?.();
  if (holdGet) return;
  if (holdNext) { heldReply = res; return; }
  if (mode !== 200) { if (retryAfter) res.setHeader("retry-after", retryAfter); res.writeHead(mode); res.end(mode === 304 ? undefined : JSON.stringify(refusal ?? {})); return; }
  res.setHeader("etag", etag);
  res.end(JSON.stringify({ v: 1, machineId: wrongComputer ? "another-computer" : machine[1], revision, ...(malformed ? {} : { bindingRevisions: {} }), account: { idpUrl, issuer, sub: "owner" }, spaces: [] }));
});
await new Promise<void>(resolve => fixture.listen(0, "127.0.0.1", resolve));
const issuer = `http://127.0.0.1:${(fixture.address() as { port: number }).port}`;
const idpUrl = `${issuer}/api/auth`;
saveIdpSession(machineHome, idpUrl, { token: "fixture-session", sub: "owner", expiresAt: Date.now() / 1000 + 3600 });
const paths = daemonPathsFor(machineHome, { XDG_RUNTIME_DIR: runtime });
let daemon = await serveDaemon({ paths, version: "0.157.2", sessionDir: machineHome });
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(test: () => boolean, label: string, timeoutMs = 12_000) {
  const end = Date.now() + timeoutMs;
  while (!test() && Date.now() < end) await sleep(50);
  assert.ok(test(), label);
  console.log(`ok ${label}`);
}
async function checkRetryTimers() {
  const startRetry = async () => {
    const before = gets;
    mode = 503;
    await until(() => gets > before && daemon.status().account?.cloud?.state === "retrying", "503 starts a live retry");
  };
  await startRetry();
  holdNext = true;
  await until(() => heldReply !== undefined, "the fixture holds the retry read");
  let timers = 0;
  const hook = createHook({ init(_id, type) {
    if (type === "Timeout" && new Error().stack?.includes("/daemon/account.ts:")) timers++;
  } });
  const heldGets = gets;
  hook.enable();
  try { await sleep(6_000); } finally { hook.disable(); }
  holdNext = false;
  const response = heldReply!; heldReply = undefined;
  response.writeHead(304); response.end();
  const overlappingReads = gets - heldGets;
  await until(() => daemon.status().account?.cloud === undefined, "releasing the held read clears the retry");
  console.log(`held retry in 6 seconds: ${timers} account timers, ${overlappingReads} overlapping reads`);

  const invalidReadCounts: number[] = [];
  const invalidStatuses: string[][] = [];
  const invalidMessages = ["invalid computer desired spaces response", "invalid computer binding revisions"];
  revision = 2;
  for (const message of invalidMessages) {
    await startRetry();
    wrongComputer = message === "invalid computer desired spaces response";
    malformed = !wrongComputer;
    mode = 200;
    await until(() => daemon.status().account?.message === message, message);
    const first = gets;
    const observed = new Set<string>();
    const readStatus = () => {
      const account = daemon.status().account;
      observed.add(JSON.stringify({ retrying: account?.cloud?.state === "retrying", notice: account?.cloud?.notice, message: account?.message }));
    };
    observeGet = readStatus;
    readStatus();
    try {
      await sleep(6_000);
      invalidReadCounts.push(gets - first);
      await sleep(wrongComputer ? 5_000 : 60_000);
    } finally { observeGet = undefined; }
    readStatus();
    invalidStatuses.push([...observed]);
    console.log(`${message} after a 503: ${gets - first} additional reads, ${observed.size} distinct status snapshots`);
    assert.ok(gets - first >= 2, "status was observed across several malformed replies");
    assert.equal(daemon.status().account?.desiredRevision, 1, "invalid replies do not apply a revision");
    mode = 304; malformed = false; wrongComputer = false;
    await until(() => daemon.status().account?.cloud === undefined && daemon.status().account?.message === undefined, "a valid read recovers after the invalid reply");
  }
  assert.equal(overlappingReads, 0, "a held retry has no overlapping read");
  assert.ok(timers <= 2 && invalidReadCounts.every(count => count === 1), `expected at most 2 account timers and one read per invalid reply window, got ${timers} timers and ${invalidReadCounts.join(", ")} reads`);
  assert.deepEqual(invalidStatuses, invalidMessages.map(message => [JSON.stringify({ retrying: false, message })]), "an invalid computer reply has one steady error and no retry notice");
  mode = 200; revision = 1;
  console.log("ok live retry timers stay bounded during a held read and after invalid computer replies");
}

async function checkOversizedRepairPoll(vitals: ComputerVitals) {
  const account = signedInMachineAccounts(machineHome)[0]!;
  const machineId = accountComputerId(machineHome, account);
  const managers = Array.from({ length: 90 }, (_, i) => ({
    spaceId: `sp_${String(i).padStart(3, "0")}_${"m".repeat(90)}`,
    instanceId: String(i).padStart(26, "0"),
  }));
  const spaces = managers.map(({ spaceId: id }, i) => ({
    id, slug: `space-${i}`, name: `Space ${i}`, role: "member", kind: "team", unavailable: "fixture",
  }));
  const ack: RepairAck = {
    revision: 7, state: "planned", completedAt: "2026-12-04T00:00:00.000Z", digest: "a".repeat(64),
    steps: Array.from({ length: 16 }, (_, i) => ({
      step: "spaces", outcome: "fix", found: "Some spaces have stopped on this computer.",
      change: "Start those spaces again.", spaces: [`sp_${i}_${"界".repeat(75)}`],
    })),
  };
  assert.ok(Buffer.byteLength(JSON.stringify(ack)) <= ACK_MAX_BYTES);
  const file = join(accountRecordDir(machineHome, account), "repair.json");
  const saved = JSON.stringify({ v: 1, handled: ack.revision, ack });
  writeFileSync(file, saved, { mode: 0o600 });
  const neverCalled = (): never => { throw new Error("unexpected local operation"); };
  const managerStatus = (space: string): HostedManager => ({
    space, state: "answering", restarts: 0, instanceId: managers[Number(space.slice(6))]!.instanceId,
  });
  const services = createServiceConnections(machineHome);
  const reconciler = createAccountReconciler(machineHome, services, {
    status: managerStatus, startupFailure: neverCalled, hasLiveChild: neverCalled,
    refresh: neverCalled, start: neverCalled, disconnect: neverCalled,
  });
  const openRepair = () => createCloudRepair({ plan: neverCalled, apply: neverCalled, busy: neverCalled }, { scope: neverCalled });
  const repair = openRepair();
  const context: AccountPollContext = {
    state: { mode: "account", hostSupport: "unknown", spaces: [] },
    lastHeartbeat: 0, abort: new AbortController(), failures: 0, retryAt: 0,
    snapshot: { v: 1 as const, account, spaces },
  };
  const before = { puts, gets };
  const logs: string[] = [];
  const hooks = { beginRetry: neverCalled, finishRetry: () => {}, requireSignIn: neverCalled, log: (line: string) => { logs.push(line); } };
  const poll = (name: string, door = repair) => pollAccountComputer(machineHome, account, machineId, name, "test", vitals, undefined,
    reconciler, context, context.abort.signal, hooks, door);
  try {
    const metadata = { name: "repair-capacity", platform: process.platform, daemonVersion: "test", managers, vitals, capabilities: ["repair-v1"] };
    assert.ok(Buffer.byteLength(JSON.stringify(metadata)) < 16384);
    assert.ok(Buffer.byteLength(JSON.stringify({ ...metadata, repair: ack })) > 16384);
    await poll(metadata.name);
    assert.equal(puts, before.puts + 1);
    assert.equal(gets, before.gets + 1, "the large heartbeat does not stop the desired-spaces GET");
    assert.deepEqual(registration?.managers, managers);
    assert.deepEqual(registration?.vitals, vitals);
    assert.deepEqual(registration?.capabilities, ["repair-v1"]);
    assert.equal(registration?.managerStartFailures, undefined);
    const wireAck = registration?.repair as RepairAck | undefined;
    assert.ok(wireAck?.steps?.length && wireAck.steps.length < ack.steps!.length);
    const compactSteps = ack.steps!.map(({ change: _change, ...step }) => step);
    assert.deepEqual(wireAck, {
      ...ack, trimmed: true, steps: compactSteps.slice(0, wireAck.steps.length),
    });
    const next = { ...registration, repair: { ...wireAck, steps: compactSteps.slice(0, wireAck.steps.length + 1) } };
    assert.ok(Buffer.byteLength(JSON.stringify(next)) > 16384, "every step that fits was sent");
    assert.deepEqual(logs, ["cloud repair: revision 7 ack was trimmed to fit the heartbeat"]);
    console.log("ok near-limit heartbeat trims the saved repair ack and still polls desired spaces");

    const full = { ...metadata, name: "" };
    full.name = "x".repeat(16384 - Buffer.byteLength(JSON.stringify(full)));
    context.snapshot = { v: 1, account, spaces };
    context.lastHeartbeat = 0;
    await poll(full.name);
    assert.deepEqual({ ...registration }, full, "when the ack cannot fit, all required metadata still goes out");
    assert.equal(gets, before.gets + 2, "omitting the ack still allows the desired-spaces GET");
    assert.equal(logs.at(-1), "cloud repair: revision 7 ack did not fit in the heartbeat; will retry on the next heartbeat");
    assert.equal(context.repairHeartbeat?.delivery, "omitted");
    await poll(full.name);
    assert.equal(puts, before.puts + 3, "the hosting change triggers one new heartbeat");
    assert.deepEqual(registration?.repair, ack, "the next heartbeat sends the intact saved answer when room opens");
    assert.equal(context.repairHeartbeat?.delivery, "full");
    assert.equal(logs.length, 2);
    assert.equal(readFileSync(file, "utf8"), saved);
    console.log("ok omission is logged and a later heartbeat with room resends the intact repair ack");

    const failed: RepairAck = { ...ack, revision: 8, state: "failed", steps: ack.steps!.slice(0, -1).map((step, index, steps) =>
      index === steps.length - 1 ? { ...step, failed: true } : { ...step, changed: true }
    ) };
    assert.ok(Buffer.byteLength(JSON.stringify(failed)) <= ACK_MAX_BYTES);
    const failedRecord = JSON.stringify({ v: 1, handled: failed.revision, ack: failed });
    writeFileSync(file, failedRecord, { mode: 0o600 });
    const failedRepair = openRepair();
    try {
      context.snapshot = { v: 1, account, spaces };
      await poll(metadata.name, failedRepair);
      assert.equal(puts, before.puts + 4);
      assert.equal(registration?.repair, undefined, "a failed answer cannot report only the successful prefix");
      assert.equal(gets, before.gets + 4, "omitting the failed answer still allows the desired-spaces GET");
      assert.equal(logs.at(-1), "cloud repair: revision 8 ack did not fit in the heartbeat; will retry on the next heartbeat");
      await poll(metadata.name, failedRepair);
      assert.equal(puts, before.puts + 5);
      assert.deepEqual(registration?.repair, failed, "the failure is reported in full when room opens");
      assert.equal(readFileSync(file, "utf8"), failedRecord);
      console.log("ok a failed answer is omitted rather than losing the failed step");
    } finally { await failedRepair.close(); }
  } finally { await repair.close(); await services.close(); }
}

try {
  await until(() => gets > 0 && daemon.status().account?.desiredRevision === 1, "registered and applied complete desired set");
  assert.ok(persistedBeforePut);
  const initialRegistration = registration;
  assert.equal(initialRegistration?.vitals, undefined, "initial registration does not wait for sampling");
  assert.deepEqual(initialRegistration?.managerStartFailures, [], "no failure is an explicit empty list");
  await checkRetryTimers();
  await until(() => !!daemon.status().vitals, "background sample becomes available");
  const beforeVitals = daemon.status().vitals;
  assert.ok(beforeVitals);
  await promisify(execFile)(process.execPath, ["--import", "tsx", "bin/cotal.ts", "daemon", "name", "sample-ready", "--daemon-home", machineHome], { env: { ...process.env, COTAL_HOME: join(root, "cli-cotal"), XDG_RUNTIME_DIR: runtime } });
  await until(() => !!registration?.vitals, "next registration carries cached sample");
  const sentVitals = registration?.vitals;
  assert.ok(sentVitals);
  const after = daemon.status().vitals;
  assert.ok(after);
  const sentAt = Date.parse(sentVitals.sampledAt);
  const beforeAt = Date.parse(beforeVitals.sampledAt);
  const afterAt = Date.parse(after.sampledAt);
  assert.ok(beforeAt <= sentAt && sentAt <= afterAt, "sent sample falls within the status sample window");
  if (sentAt === beforeAt) assert.deepEqual(sentVitals, beforeVitals, "sent sample matches the earlier status sample at the same timestamp");
  if (sentAt === afterAt) assert.deepEqual(sentVitals, after, "sent sample matches the later status sample at the same timestamp");
  for (const sample of [sentVitals, after]) {
    assert.ok(Number.isFinite(Date.parse(sample.sampledAt)));
    assert.ok(sample.cpu.logicalCount > 0 && Number.isSafeInteger(sample.cpu.logicalCount));
    assert.ok(sample.cpu.utilisationPercent >= 0 && sample.cpu.utilisationPercent <= 100);
    assert.ok(sample.cpu.intervalMs > 0);
    assert.ok(Number.isSafeInteger(sample.uptimeSeconds) && sample.uptimeSeconds >= 0);
    for (const value of [sample.memory.totalBytes, sample.memory.availableBytes, ...sample.filesystems.flatMap(fs => [fs.totalBytes, fs.freeBytes])]) assert.ok(Number.isSafeInteger(value) && value >= 0);
    assert.ok(sample.memory.availableBytes <= sample.memory.totalBytes);
    assert.ok(sample.filesystems.length > 0 && sample.filesystems.length <= 128);
    for (const fs of sample.filesystems) { assert.ok(fs.freeBytes <= fs.totalBytes); assert.ok(Buffer.byteLength(fs.mount) <= 1024); }
    assert.deepEqual(Object.keys(sample).sort(), ["cpu", "filesystems", "memory", "sampledAt", "uptimeSeconds"]);
  }
  const { stdout: humanStatus } = await promisify(execFile)(process.execPath, ["--import", "tsx", "bin/cotal.ts", "daemon", "status", "--daemon-home", machineHome], { env: { ...process.env, COTAL_HOME: join(root, "cli-cotal"), XDG_RUNTIME_DIR: runtime } });
  assert.match(humanStatus, /\d+\.\d GiB free \/ \d+\.\d GiB total \(\d+\.\d% used\)/);
  assert.match(humanStatus, /System uptime:\s+\d+ days \d+ hours/);
  console.log("ok real CLI status renders GiB, used percentage and days/hours");
  const vitals = after;
  const identity = daemon.status().account!.machineId!;
  const managers = Array.from({ length: 100 }, (_, i) => ({ spaceId: `space-${i}`, instanceId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
  await requestAccountMachine({ dir: machineHome, idpUrl, machineId: identity, method: "PUT", metadata: { name: "capacity", platform: "linux", daemonVersion: "test", managers, vitals } });
  await until(() => Array.isArray(registration?.managers) && registration.managers.length === 100, "100 Managers plus vitals register");
  // Ninety compact failure rows need a few kilobytes. One filesystem leaves that room after the real sample has registered.
  const sized = { ...vitals, filesystems: vitals.filesystems.slice(0, 1) };
  const managerStartFailures = Array.from({ length: 90 }, (_, i) => ({ spaceId: `failed-${i}`, code: "start-failed", message: "Cotal could not start the Manager on this computer.", action: "repair" as const }));
  const metadata = { name: "over-capacity", platform: "linux" as const, daemonVersion: "test", managers, vitals: sized, managerStartFailures };
  assert.ok(Buffer.byteLength(JSON.stringify(metadata)) > 16384, "fixture exceeds the limit with messages");
  await requestAccountMachine({ dir: machineHome, idpUrl, machineId: identity, method: "PUT", metadata });
  await until(() => registration?.name === "over-capacity", "the heartbeat fits after compacting the failure report");
  assert.deepEqual(registration?.managers, managers);
  assert.deepEqual(registration?.managerStartFailures, managerStartFailures.map(({ spaceId, code, action }) => ({ spaceId, code, action })), "compaction keeps every row and drops only its message");
  const nonAscii = [{ spaceId: "界".repeat(128), code: "start-failed", action: "repair" as const }];
  const original = { ...metadata, name: "legacy-size-control" };
  const { managerStartFailures: _, ...legacy } = original;
  legacy.name = "x".repeat(16384 - Buffer.byteLength(JSON.stringify(legacy)) - 240 + legacy.name.length);
  const oversized = JSON.stringify({ ...legacy, managerStartFailures: nonAscii });
  assert.ok(oversized.length <= 16384 && Buffer.byteLength(oversized, "utf8") > 16384);
  await requestAccountMachine({ dir: machineHome, idpUrl, machineId: identity, method: "PUT", metadata: legacy });
  await until(() => registration?.name === legacy.name, "the legacy-size metadata is accepted without the new field");
  const beforeFallback = puts;
  await requestAccountMachine({ dir: machineHome, idpUrl, machineId: identity, method: "PUT", metadata: { ...legacy, managerStartFailures: nonAscii } });
  await until(() => puts > beforeFallback && registration?.name === legacy.name, "encoded non-ASCII failure rows leave the legacy heartbeat intact when compact rows cannot fit");
  assert.deepEqual(registration, legacy);
  console.log(`ok legacy metadata ${Buffer.byteLength(JSON.stringify(legacy))} bytes; compact report ${Buffer.byteLength(oversized)} bytes`);
  const beforeOversize = puts;
  await assert.rejects(() => requestAccountMachine({ dir: machineHome, idpUrl, machineId: identity, method: "PUT", metadata: { name: "x".repeat(16384), platform: "linux", daemonVersion: "test", managers: [], vitals } }), /exceeds 16384 bytes/);
  assert.equal(puts, beforeOversize, "oversized registration refuses before network");
  assert.equal(accountComputerId(machineHome, { issuer, sub: "owner" }), identity);
  assert.notEqual(accountComputerId(machineHome, { issuer, sub: "other" }), identity);
  const records = readdirSync(join(machineHome, "daemon", "accounts"));
  assert.ok(records.every(key => (statSync(join(machineHome, "daemon", "accounts", key, "computer.json")).mode & 0o777) === 0o600));
  const reply = await queryDaemon({ paths }); assert.ok(reply.ok && reply.result.account?.hostSupport === "supported");
  malformed = true; revision = 2;
  await until(() => daemon.status().account?.message === "invalid computer binding revisions", "malformed binding map is reported without applying revision");
  assert.equal(daemon.status().account!.desiredRevision, 1);
  malformed = false;
  mode = 304; const before = gets;
  await until(() => gets > before, "conditional 304 poll");
  assert.equal(conditional, etag); assert.equal(daemon.status().account!.desiredRevision, 1);
  mode = 503; const errors = gets;
  await until(() => gets > errors && daemon.status().account?.cloud?.state === "retrying" && daemon.status().account?.mode === "account", "503 keeps the account mode and retries");
  assert.equal(daemon.status().account!.desiredRevision, 1);
  assert.equal(daemon.status().account!.message, undefined);
  assert.equal(daemon.status().account!.cloud?.reason, "refused");
  assert.equal(daemon.status().account!.cloud?.notice, undefined);
  const quiet = gets;
  await sleep(70_000);
  assert.ok(gets > quiet, "the refusal keeps being asked during the quiet minute");
  const outage = "Cotal Cloud refused this computer. Cotal asks again by itself.";
  assert.equal(daemon.status().account?.cloud?.notice, outage);
  assert.equal(daemon.status().account?.message, outage);
  let mark = gets;
  const settled = Date.now() + 20_000;
  for (;;) { await sleep(400); if (gets === mark || Date.now() > settled) break; mark = gets; }
  assert.equal(gets, mark, "the retry settles before the status read");
  const waiting = gets;
  const { stdout: heldStatus } = await promisify(execFile)(process.execPath, ["--import", "tsx", "bin/cotal.ts", "daemon", "status", "--daemon-home", machineHome], { env: { ...process.env, COTAL_HOME: join(root, "cli-cotal"), XDG_RUNTIME_DIR: runtime } });
  await sleep(1_000);
  assert.equal(gets, waiting, "a status read reports the held state and does not ask the host");
  assert.match(heldStatus, /Cotal Cloud refused this computer\. Cotal asks again by itself\./);
  console.log("ok a quiet minute names the outage and a status read waits");
  mode = 304; const recovered = gets;
  await until(() => gets > recovered && daemon.status().account?.cloud === undefined && daemon.status().account?.message === undefined, "a later unchanged poll clears the retry", 360_000);
  mode = 401; const denied = gets; const deniedTokens = tokens; const deniedAt = Date.now();
  await until(() => gets > denied && tokens > deniedTokens && daemon.status().account?.cloud?.state === "retrying" && daemon.status().account?.mode === "account", "one bare 401 keeps the account and checks the session");
  assert.equal(daemon.status().account!.cloud?.reason, "refused");
  const ten = gets;
  await until(() => gets + puts >= ten + 9 && tokens >= deniedTokens + 10 && daemon.status().account?.mode === "account" && daemon.status().account?.cloud?.state === "retrying", "ten bare refusals keep a confirmed session signed in", 720_000);
  const notice = "Cotal Cloud refused this computer. Cotal asks again by itself.";
  assert.equal(daemon.status().account?.cloud?.notice, notice, "the notice is shown after the quiet minute");
  assert.equal(daemon.status().account?.message, notice);
  const tokenRequests = tokens - deniedTokens;
  const tokenMinutes = (Date.now() - deniedAt) / 60_000;
  assert.ok(tokenRequests / tokenMinutes < 12, `token requests stayed bounded: ${tokenRequests} in ${tokenMinutes.toFixed(2)} minutes`);
  console.log(`ok ten refusals stayed signed in after ${tokenRequests} token requests`);
  await daemon.close(); mode = 401; tokenBody = {}; const rejectedTokens = tokens;
  daemon = await serveDaemon({ paths, version: "0.157.2", sessionDir: machineHome });
  await until(() => tokens > rejectedTokens && daemon.status().account?.mode === "sign-in-required" && daemon.status().account?.message === "sign in again", "a rejected session asks for a sign-in after the refusal whose token check fails", 30_000);
  const stoppedRejected = gets; await sleep(5_500); assert.equal(gets, stoppedRejected, "a rejected session stops");
  await daemon.close(); mode = 200; tokenBody = { token: "fixture-jwt" }; const returned = gets;
  daemon = await serveDaemon({ paths, version: "0.157.2", sessionDir: machineHome });
  await until(() => gets > returned, "registration is asked again after the rejected session", 20_000);
  for (const status of [429, 503]) {
    tokenStatus = status; mode = 401; const troubled = tokens;
    await until(() => tokens > troubled && daemon.status().account?.mode === "account" && daemon.status().account?.cloud?.state === "retrying", `a ${status} from the token route keeps the session`, 90_000);
    tokenStatus = 200; mode = 200;
    await until(() => daemon.status().account?.cloud === undefined, `a token route that answers ${status} and then confirms clears the retry`, 90_000);
  }
  const schedule = (await import("../daemon/account-retry.js")).accountRetryDelayMs;
  const varied = (samples: number[], low: number, high: number) => samples.every(wait => wait >= low && wait < high) && new Set(samples).size > 1;
  assert.ok(varied(Array.from({ length: 80 }, () => schedule(1, undefined, 0)), 1, 5_000), "the first retry waits a random time up to 5 seconds");
  assert.ok(varied(Array.from({ length: 80 }, () => schedule(2, undefined, 0)), 2_500, 7_500), "the second retry is 5 seconds plus or minus half");
  assert.ok(varied(Array.from({ length: 80 }, () => schedule(3, undefined, 0)), 5_000, 15_000), "the third retry is 10 seconds plus or minus half");
  assert.ok(varied(Array.from({ length: 80 }, () => schedule(4, undefined, 0)), 10_000, 30_000), "the fourth retry is 20 seconds plus or minus half");
  assert.ok(varied(Array.from({ length: 80 }, () => schedule(6, undefined, 0)), 15_000, 45_000), "the first ten minutes wait 15 to 45 seconds");
  assert.ok(varied(Array.from({ length: 80 }, () => schedule(6, undefined, 10 * 60_000)), 150_000, 450_000), "after ten minutes the wait is 150 to 450 seconds");
  assert.ok(varied(Array.from({ length: 80 }, () => schedule(2, 9_000, 0)), 9_000, 14_000), "a rate limit waits at least the host's time plus a share of the base");
  assert.equal(schedule(6, 900_000, 599_999), 45_000, "a long Retry-After is capped at 45 seconds during the first ten minutes");
  assert.equal(schedule(6, 900_000, 600_000), 450_000, "a long Retry-After is capped at 450 seconds after ten minutes");
  assert.ok(Array.from({ length: 20 }, () => schedule(6, 400_000, 10 * 60_000)).every(wait => wait >= 400_000 && wait <= 450_000), "a rate limit never waits longer than 450 seconds");
  console.log("ok the schedule is read from the product function");
  const { validAccountComputerStatus } = await import("../daemon/account-state.js");
  const readable = { mode: "account" as const, hostSupport: "supported" as const, spaces: [] };
  assert.equal(validAccountComputerStatus({ ...readable, cloud: { state: "reachable" } }), true, "an unknown cloud.state is passed over");
  assert.equal(validAccountComputerStatus({ ...readable, sessions: [{ mode: "paused" }] }), true, "an unknown sessions mode is passed over");
  assert.equal(validAccountComputerStatus({ ...readable, cloud: { state: "retrying" } }), true, "a retrying cloud still reads");
  console.log("ok an unknown cloud state and an unknown session mode still read");
  mode = 429; retryAfter = "9"; const limited = gets; const limitedAt = Date.now();
  await until(() => gets > limited && daemon.status().account?.cloud?.reason === "rate-limited", "a rate limit keeps the account");
  let held = gets; const heldUntil = Date.now() + 3_000;
  for (;;) { await sleep(300); if (gets === held || Date.now() > heldUntil) break; held = gets; }
  assert.equal(gets, held, "the rate-limited poll settles");
  const afterLimit = gets;
  await sleep(4_000);
  assert.equal(gets, afterLimit, "the rate limit waits for the host's retry-after");
  await until(() => gets > afterLimit, "the rate limit is asked again after the host's wait", 16_000);
  assert.ok(Date.now() - limitedAt >= 8_000, "the observed wait covers the host's nine seconds");
  retryAfter = undefined;
  mode = 200; revision = 3; const healing = gets;
  await until(() => gets > healing && daemon.status().account?.cloud === undefined && daemon.status().account?.desiredRevision === 3, "a later 200 clears the retry", 20_000);
  refusal = { code: "computer-removed" }; mode = 401; holdNext = true; const removed = gets;
  await until(() => heldReply !== undefined && gets > removed, "the next read waits for the removal", 20_000);
  holdNext = false; const answered = heldReply!; heldReply = undefined;
  tokenBody = {}; const removedTokens = tokens;
  answered.writeHead(401); answered.end(JSON.stringify(refusal));
  await until(() => tokens > removedTokens && daemon.status().account?.mode === "sign-in-required", "a removed computer asks for a sign-in even when the token route rejects its session", 20_000);
  const removedStatus = await queryDaemon({ paths });
  assert.ok(removedStatus.ok);
  assert.equal(removedStatus.result.account?.reason, "computer-removed");
  assert.equal(removedStatus.result.account?.message, "This computer was removed from your account. Sign in to add it back.");
  const halted = gets; await sleep(5_500); assert.equal(gets, halted, "a removed computer stops");
  mode = 404; refusal = undefined; tokenBody = { token: "fixture-jwt" }; await daemon.close();
  daemon = await serveDaemon({ paths, version: "0.157.2", sessionDir: machineHome });
  await until(() => daemon.status().account?.mode === "per-space", "404 explicitly reports unsupported per-space mode");
  assert.equal(daemon.status().account!.machineId, identity);
  const unsupported = puts; await sleep(5500); assert.equal(puts, unsupported);
  await daemon.close(); mode = 200; holdGet = true;
  const pending = gets;
  daemon = await serveDaemon({ paths, version: "0.157.2", sessionDir: machineHome });
  await until(() => gets > pending, "initial account request can remain pending after local readiness");
  const ready = await queryDaemon({ paths }); assert.ok(ready.ok);
  const closing = daemon.close();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([closing, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new Error("shutdown waited for pending account reply")), 5000); })]);
  } finally { if (deadline) clearTimeout(deadline); }
  assert.equal(existsSync(paths.socket), false, "shutdown cancels initial account poll before releasing endpoint");
  console.log("ok shutdown cancels pending initial account check");
  const signedOutHome = join(root, "signed-out");
  mkdirSync(signedOutHome, { mode: 0o700 });
  const signedOutPaths = daemonPathsFor(signedOutHome, { XDG_RUNTIME_DIR: runtime });
  daemon = await serveDaemon({ paths: signedOutPaths, version: "0.157.2", sessionDir: signedOutHome });
  await until(() => !!daemon.status().vitals, "signed-out daemon has an initial sample");
  const firstSample = daemon.status().vitals!.sampledAt;
  await until(() => daemon.status().vitals?.sampledAt !== firstSample, "signed-out daemon refreshes computer vitals");
  const refreshed = await queryDaemon({ paths: signedOutPaths });
  assert.ok(refreshed.ok && refreshed.result.account?.mode === "signed-out");
  assert.notEqual(refreshed.result.vitals?.sampledAt, firstSample);
  holdGet = false;
  await checkOversizedRepairPoll(sized);
  console.log(`account computers smoke passed; retained private fixture ${root}`);
} finally { await daemon.close(); fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve())); }
