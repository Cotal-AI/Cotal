/** Real daemon endpoint against account-computer HTTP routes, in a private machine home. */
import { createHook } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { createServer as createNetServer } from "node:net";
import { dirname, join } from "node:path";
import { createServer } from "node:http";
import { deleteIdpSession, saveIdpSession, requestAccountMachine, signedInMachineAccounts } from "@cotal-ai/auth";
import { remoteManagerClient, type ComputerVitals } from "@cotal-ai/manager";
import { findMesh, meshesDir, meshFile, recordMesh, removeMesh } from "@cotal-ai/workspace";
import { daemonPathsFor } from "../daemon/endpoint.js";
import { daemonManagerIntentFile, managerLogin, writeManagerWithdrawal } from "../daemon/manager-withdrawal.js";
import { serveDaemon } from "../daemon/server.js";
import { queryDaemon } from "../daemon/client.js";
import { ACCOUNT_CLOUD_QUIET_MS, pollAccountComputer } from "../daemon/account-retry.js";
import { boundedAck } from "../daemon/cloud-repair.js";
import { exchangeDesktopRequest } from "../daemon/desktop.js";
import { accountComputerId, accountRecordDir } from "../daemon/account-identity.js";
import { createAccountComputer } from "../daemon/account.js";
import { createAccountReconciler } from "../daemon/account-reconcile.js";
import { createServiceConnections } from "../daemon/service.js";
import { ServiceDisconnectAccountChanged, serviceDisconnectReview, serviceRequest } from "../daemon/service-request.js";
import { captureNativeDaemonOutput } from "../daemon/native-log.js";
import { createDiskFullState } from "../daemon/disk-state.js";
import { createHostedManagers } from "../daemon/manager.js";
import { createDaemonWorker } from "../daemon/worker.js";
import { workerCalls, workerChannel } from "../daemon/worker-channel.js";
import { serveWorkerProcess } from "../daemon/worker-process.js";
import { holdLifetime } from "../daemon/lifetime.js";
import { DAEMON_OWNER_PROTOCOLS, DAEMON_WORKER_PROTOCOLS, workerSocketPath } from "../daemon/worker-protocol.js";
import { routeRequests } from "../daemon/worker-owner.js";
import { DISCONNECT_REVIEW_OLD_SERVICE } from "../daemon/protocol.js";
import { accountSteps, resultOf, scopePlan } from "../daemon/repair.js";
import { ackStep } from "../daemon/cloud-repair.js";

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
const registrations = new Map<string, Record<string, unknown>>();
let malformed = false;
let wrongComputer = false;
let observeGet: (() => void) | undefined;
let mode = 200, puts = 0, gets = 0, tokens = 0;
/** Every request for this computer. Once a heartbeat is due the service sends the PUT first, and a refused PUT
 *  ends the poll before its GET, so during a refusal neither count moves on its own for sure. */
const asked = () => gets + puts;
/** When each of those requests arrived. */
const askedAt: number[] = [];
/** The sign-in saved on this computer. Every request must carry this one. */
let savedSession = "fixture-session";
let tokenStatus = 200;
let refusal: Record<string, unknown> | undefined;
let retryAfter: string | undefined;
let tokenBody: Record<string, unknown> = { token: "fixture-jwt" };
let revision = 1;
let etag = '"one"';
let conditional: string | undefined;
let persistedBeforePut = false;
let holdGet = false;
/** Hold the next GET, or the next request of either kind. */
let holdNext: "get" | "any" | undefined;
let heldReply: import("node:http").ServerResponse | undefined;
/** Hold the next answer of the token route. */
let holdToken = false;
let heldToken: import("node:http").ServerResponse | undefined;
const isolatedHosts = new Map<string, ReturnType<typeof recordIsolationHost>>();
const recordUnavailable = "Cotal couldn't read this computer's record for this account, so changes from this account don't reach this computer. Sign out and sign in again to list this computer anew.";
function recordIsolationHost() {
  return { puts: 0, gets: 0, writes: [] as boolean[], revision: 1, desired: true, issuer: "", idpUrl: "", sub: "", refuse: undefined as ((req: import("node:http").IncomingMessage) => number | undefined) | undefined, refusal: {}, tagged: false, unchanged: 0,
    held: undefined as ((res: import("node:http").ServerResponse) => void) | undefined, heldRead: undefined as ((res: import("node:http").ServerResponse) => void) | undefined };
}
/** The list this host answers a read with. */
const isolationList = (host: ReturnType<typeof recordIsolationHost>, machineId: string) => ({ v: 1, machineId, revision: host.revision,
  account: { idpUrl: host.idpUrl, issuer: host.issuer, sub: host.sub }, bindingRevisions: host.desired ? { "fixture-space": host.revision } : {},
  spaces: host.desired ? [{ id: "fixture-space", slug: host.sub, name: host.sub, kind: "team", role: "owner", unavailable: "fixture: no broker needed" }] : [] });
function isolationReply(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void {
  const host = isolatedHosts.get(String(req.headers.authorization));
  assert.ok(host, "an isolation request carries a known account's credentials");
  assert.equal(req.headers.host, new URL(host.issuer).host);
  const intent = req.url?.match(/^\/api\/machines\/([0-9a-f-]+)\/spaces\/fixture-space$/);
  const machine = req.url?.match(/^\/api\/cli\/machines\/([0-9a-f-]+)(\/spaces)?$/);
  const status = host.refuse?.(req);
  if (status) { req.resume(); res.writeHead(status); res.end(JSON.stringify(host.refusal)); return; }
  if (intent && req.method === "PUT") {
    let body = "";
    req.on("data", chunk => { body += String(chunk); });
    req.on("end", () => {
      const { enabled, expectedRevision } = JSON.parse(body);
      assert.equal(expectedRevision, host.revision);
      assert.equal(typeof enabled, "boolean");
      if (host.held) { host.held(res); return; }
      host.writes.push(enabled);
      host.desired = enabled;
      res.end(JSON.stringify({ v: 1, machineId: intent[1], revision: ++host.revision }));
    });
  } else if (machine && req.method === "PUT") {
    host.puts++; req.resume();
    res.end(JSON.stringify({ v: 1, machine: { id: machine[1], lastSeenAt: new Date().toISOString(), revision: host.revision } }));
  } else if (machine && req.method === "GET") {
    host.gets++;
    if (host.heldRead && req.headers["if-none-match"]) { host.heldRead(res); return; }
    if (host.tagged) {
      const tag = `"${host.revision}"`;
      if (req.headers["if-none-match"] === tag) { host.unchanged++; res.writeHead(304).end(); return; }
      res.setHeader("etag", tag);
    }
    res.end(JSON.stringify(isolationList(host, machine[1]!)));
  } else {
    assert.fail(`unexpected ${req.method} isolation request: ${req.url}`);
  }
}
const fixture = createServer((req, res) => {
  res.setHeader("content-type", "application/json");
  if (isolatedHosts.size) { isolationReply(req, res); return; }
  assert.equal(req.headers.authorization, `Bearer ${savedSession}`);
  const machine = req.url?.match(/^\/api\/cli\/machines\/([0-9a-f-]+)(\/spaces)?$/);
  if (req.url === "/api/auth/token") { tokens++; if (holdToken) { heldToken = res; return; } res.writeHead(tokenBody.token ? tokenStatus : 401); res.end(JSON.stringify(tokenBody.token ? tokenBody : {})); return; }
  if (!machine) { res.writeHead(404); res.end("{}"); return; }
  askedAt.push(Date.now());
  if (req.method === "PUT") {
    let body = "";
    req.on("data", chunk => { body += String(chunk); });
    req.on("end", () => { assert.ok(Buffer.byteLength(body) <= 16384); registration = JSON.parse(body) as typeof registration; registrations.set(String(registration!.name), registration!); });
    puts++;
    const accounts = join(machineHome, "daemon", "accounts");
    persistedBeforePut = existsSync(accounts) && readdirSync(accounts, { recursive: true }).some(path => String(path).endsWith("computer.json"));
    if (holdNext === "any") { heldReply = res; return; }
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
// The native entry's own wiring: the service writes its lines to stderr, and stderr is the service log.
const serviceState = join(root, "service-state");
mkdirSync(serviceState, { mode: 0o700 });
captureNativeDaemonOutput(serviceState);
await checkRecordIsolation();
isolatedHosts.clear();
await checkQueuedIntent();
isolatedHosts.clear();
await checkWhatLeavesASpace();
isolatedHosts.clear();
await checkUnreadableSavedAccounts();
isolatedHosts.clear();
await checkWorkerStatusFrames();
if (process.argv.includes("--account-record-isolation")) {
  fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve()));
  process.exit(0);
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function checkQueuedIntent(): Promise<void> {
  const home = mkdtempSync(join(root, "record-queue-"));
  const previous = process.env.COTAL_HOME;
  process.env.COTAL_HOME = home;
  const host = Object.assign(recordIsolationHost(), { issuer, idpUrl, sub: "queued" });
  isolatedHosts.set("Bearer fixture-queued", host);
  saveIdpSession(home, idpUrl, { token: "fixture-queued", sub: host.sub, expiresAt: Date.now() / 1000 + 3600 });
  recordMesh({ space: host.sub, server: "nats://127.0.0.1:4222", root: home, mode: "user", origin: "catalog", ts: new Date().toISOString(), catalogId: "fixture-space",
    catalogRoot: home, catalogOwner: createHash("sha256").update(`${issuer}\0${host.sub}`).digest("hex"),
    userAuth: { provider: "cotal", idp: { url: idpUrl, issuer, audience: "fixture" } } });
  const machineId = accountComputerId(home, host), file = join(accountRecordDir(home, host), "computer.json");
  const original = readFileSync(file);
  // This computer already holds the space for the account.
  writeFileSync(join(home, "daemon", "account-spaces.json"), JSON.stringify({ v: 1, spaces: { [host.sub]: { owner: createHash("sha256").update(`${issuer}\0${host.sub}`).digest("hex"), id: "fixture-space", revision: 1 } } }));
  const reconciler = createAccountReconciler(home, createServiceConnections(home), createHostedManagers(home)), logs: string[] = [];
  // Hold the real queue when the intent reaches it, after the preparatory poll has settled.
  const serial = reconciler.serial;
  let onQueued: (() => void) | undefined;
  reconciler.serial = <T>(run: () => Promise<T>) => { onQueued?.(); return serial(run); };
  const account = createAccountComputer(home, "0.157.2", reconciler, undefined, undefined, undefined, line => logs.push(line));
  try {
    await account.start();
    assert.equal(account.status().machineId, machineId);
    for (const [change, expectedError] of [
      ["damaged", recordUnavailable],
      ["different", "This computer's account changed. Refresh your spaces and try again."],
      ["unchanged", undefined],
    ] as const) {
      const { promise: held, resolve: release } = deferred();
      const { promise: queued, resolve: signalQueued } = deferred();
      onQueued = () => { void serial(() => held); signalQueued(); onQueued = undefined; };
      const intent = account.intent(host.sub, true).then(() => undefined, (error: Error) => error.message);
      try {
        await Promise.race([queued, intent.then(result => assert.fail(`intent completed before it queued: ${result}`))]);
        if (change === "damaged") writeFileSync(file, '{"v":1,');
        if (change === "different") writeFileSync(file, JSON.stringify({ ...JSON.parse(original.toString()), machineId: randomUUID() }));
        const before = { get: host.gets, registrationPut: host.puts, intentPut: host.writes.length };
        release();
        const error = await intent;
        const intentPut = host.writes.length - before.intentPut;
        const counts = { get: host.gets - before.get, put: host.puts - before.registrationPut + intentPut, intentPut };
        console.log(`  COUNT queued_intent ${change} ${JSON.stringify({ ...counts, error })}`);
        assert.equal(error, expectedError);
        if (expectedError) assert.deepEqual(counts, { get: 0, put: 0, intentPut: 0 });
        else assert.equal(counts.intentPut, 1);
      } finally { release(); await intent; writeFileSync(file, original); }
    }
    // While the status shows a retry, an older read that brought nothing new waits behind a write, and the host answers the write with this computer's removal.
    // The read then fails on a damaged registration, and the removal stays in the status.
    const waitFor = async (test: () => boolean, label: string) => {
      for (const deadline = Date.now() + 25_000; !test() && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 50));
      assert.ok(test(), `${label}: ${JSON.stringify(logs)}`);
    };
    host.tagged = true;
    await waitFor(() => host.unchanged > 0, "the service holds the list's tag");
    // Only the service's own read carries the tag. It is refused until the write is held, so the retry lasts until then.
    host.refuse = req => req.headers["if-none-match"] ? 503 : undefined;
    await waitFor(() => account.status().cloud?.state === "retrying", "the status shows a retry");
    let held: import("node:http").ServerResponse | undefined, unchanged = 0;
    host.held = res => { held = res; ({ unchanged } = host); host.refuse = undefined; };
    const refused = account.intent(host.sub, true).then(() => undefined, (error: Error) => error.message);
    await waitFor(() => held !== undefined && host.unchanged > unchanged, "a read is answered during the write");
    assert.equal(account.status().cloud?.state, "retrying", "the retry still shows");
    writeFileSync(join(meshesDir(), "stray.json"), "{");
    held!.writeHead(401).end(JSON.stringify({ code: "computer-removed" }));
    assert.equal(await refused, "Sign in again or ask the space owner to allow this computer, then try again.");
    await waitFor(() => logs.some(line => line.includes("can't apply its spaces")), "the read fails on the damaged file");
    const { mode, reason, message, cloud } = account.status();
    assert.deepEqual([mode, reason, message, cloud], ["sign-in-required", "computer-removed", "This computer was removed from your account. Sign in to add it back.", undefined]);
    console.log("ok a removal the host states stays in the status when an older read then can't be applied");
    rmSync(join(meshesDir(), "stray.json"));
    host.held = undefined;
    // The same with a healthy registration: the older read is answered only after the removal.
    const kept: Record<string, unknown> = {};
    for (const [answer, give] of Object.entries<(res: import("node:http").ServerResponse) => void>({
      "the same list": res => { res.writeHead(304).end(); },
      "a list": res => { res.end(JSON.stringify(isolationList(host, machineId))); },
      "a list for another computer": res => { res.end(JSON.stringify(isolationList(host, randomUUID()))); },
      "a refusal": res => { res.writeHead(503).end("{}"); },
      "nothing": res => { res.destroy(); },
    })) {
      let write: import("node:http").ServerResponse | undefined, read: import("node:http").ServerResponse | undefined;
      ({ unchanged } = host);
      account.signedIn();
      account.resume();
      await waitFor(() => host.unchanged > unchanged, "the service holds the list's tag after signing in again");
      host.held = res => { write = res; host.held = undefined; host.heldRead = older => { read = older; host.heldRead = undefined; }; };
      const change = account.intent(host.sub, true).then(() => undefined, (error: Error) => error.message);
      await waitFor(() => write !== undefined && read !== undefined, "a read waits at the host during the write");
      write!.writeHead(401).end(JSON.stringify({ code: "computer-removed" }));
      await change;
      give(read!);
      await account.pause();
      const { mode, reason, message, cloud } = account.status();
      kept[answer] = [mode, reason, message, cloud?.state ?? null];
    }
    const removed = ["sign-in-required", "computer-removed", "This computer was removed from your account. Sign in to add it back.", null];
    assert.deepEqual(kept, Object.fromEntries(Object.keys(kept).map(answer => [answer, removed])));
    console.log("ok a removal the host states stays in the status whatever an older read is then answered with");
    // A new list arrives while it can't be applied, and then the host has the earlier list again, with the earlier tag.
    ({ unchanged } = host);
    account.signedIn();
    account.resume();
    await waitFor(() => host.unchanged > unchanged, "the service holds the list's tag after signing in again");
    const earlier = host.revision, refusals = logs.filter(line => line.includes("can't apply its spaces")).length;
    writeFileSync(join(meshesDir(), "stray.json"), "{");
    host.revision++;
    await waitFor(() => account.status().desiredRevision === host.revision && logs.filter(line => line.includes("can't apply its spaces")).length > refusals, "the new list can't be applied");
    host.revision = earlier;
    rmSync(join(meshesDir(), "stray.json"));
    const { gets } = host;
    await waitFor(() => host.gets > gets + 1, "the service reads the list again");
    assert.equal(account.status().desiredRevision, earlier);
    console.log("ok a list that couldn't be applied gives way to the earlier list when the host has that again");
  } finally { await account.close(); process.env.COTAL_HOME = previous; }
}

/** Leaving a space ends its agents here. Only the account's own list, or this computer's folder of spaces once it was read, may do that. */
async function checkWhatLeavesASpace(): Promise<void> {
  const previous = process.env.COTAL_HOME, left: Record<string, number> = {}, wanted: Record<string, number> = {};
  let refusals = 0;
  const refusing = (status: number, refusal = {}, only?: string) => (host: ReturnType<typeof recordIsolationHost>) => {
    host.refusal = refusal;
    host.refuse = req => { if (only && req.method !== only) return undefined; refusals++; return status; };
  };
  const cases: [string, 0 | 1, "host" | "refused" | "here", (host: ReturnType<typeof recordIsolationHost>, space: string) => void][] = [
    ["nothing changed", 0, "host", () => {}],
    ["the host refuses the list", 0, "refused", refusing(503, {}, "GET")],
    ["the host refuses the sign-in", 0, "refused", refusing(401)],
    ["the host has removed this computer", 0, "refused", refusing(401, { code: "computer-removed" })],
    ["the connection breaks off", 0, "refused", host => { host.refuse = req => { refusals++; req.socket.destroy(); return 503; }; }],
    ["the record of one space can't be read", 0, "here", () => writeFileSync(join(meshesDir(), "stray.json"), "{")],
    ["the folder of spaces is missing", 0, "here", () => renameSync(meshesDir(), `${meshesDir()}-aside`)],
    ["the folder of spaces can't be read", 0, "here", () => { renameSync(meshesDir(), `${meshesDir()}-aside`); writeFileSync(meshesDir(), ""); }],
    ["the account's list is without the space", 1, "host", host => { host.desired = false; host.revision++; }],
    ["the folder was read and is without the space", 1, "host", (_host, space) => { removeMesh(space); }],
  ];
  try {
    for (const [index, [name, times, seen, change]] of cases.entries()) {
      const home = mkdtempSync(join(root, "leaves-")), sub = `leaves-${index}`, owner = createHash("sha256").update(`${issuer}\0${sub}`).digest("hex");
      process.env.COTAL_HOME = home;
      const host = Object.assign(recordIsolationHost(), { issuer, idpUrl, sub }), logs: string[] = [], disconnected: string[] = [];
      isolatedHosts.set(`Bearer fixture-${sub}`, host);
      saveIdpSession(home, idpUrl, { token: `fixture-${sub}`, sub, expiresAt: Date.now() / 1000 + 3600 });
      recordMesh({ space: sub, server: "nats://127.0.0.1:4222", root: home, mode: "user", origin: "catalog", ts: new Date().toISOString(), catalogId: "fixture-space",
        catalogRoot: home, catalogOwner: owner, userAuth: { provider: "cotal", idp: { url: idpUrl, issuer, audience: "fixture" } } });
      mkdirSync(join(home, "daemon"), { recursive: true, mode: 0o700 });
      writeFileSync(join(home, "daemon", "account-spaces.json"), JSON.stringify({ v: 1, spaces: { [sub]: { owner, id: "fixture-space", revision: 1 } } }));
      const managers = { ...createHostedManagers(home), disconnect: async (space: string) => { disconnected.push(space); return undefined; } };
      const account = createAccountComputer(home, "0.157.2", createAccountReconciler(home, createServiceConnections(home), managers), undefined, undefined, undefined, line => logs.push(line));
      try {
        await account.start();
        assert.deepEqual([host.gets, disconnected], [1, []], `${name}: the space was held before`);
        change(host, sub);
        refusals = 0;
        account.signedIn();
        await account.pause();
        if (seen === "refused") assert.ok(refusals > 0, `${name}: the host was asked`);
        else assert.equal(host.gets, 2, `${name}: the list was read`);
        assert.equal(logs.some(line => line.includes("can't apply its spaces")), seen === "here", `${name}: ${JSON.stringify(logs)}`);
        left[name] = disconnected.filter(space => space === sub).length;
        wanted[name] = times;
      } finally { await account.close(); }
    }
    assert.deepEqual(left, wanted);
    console.log(`ok a space is left when the account's list or this computer's own folder is without it, and for nothing else (${cases.length} cases)`);
  } finally { process.env.COTAL_HOME = previous; }
}

/** A saved file that can't be read neither ends the service nor changes what an account's host said. */
async function checkUnreadableSavedAccounts(): Promise<void> {
  const previous = process.env.COTAL_HOME;
  const home = mkdtempSync(join(root, "unread-"));
  process.env.COTAL_HOME = home;
  const sub = "unread", idpUrl = `${issuer}/${sub}/auth`, owner = createHash("sha256").update(`${issuer}\0${sub}`).digest("hex");
  const host = Object.assign(recordIsolationHost(), { issuer, idpUrl, sub });
  isolatedHosts.set(`Bearer fixture-${sub}`, host);
  saveIdpSession(home, idpUrl, { token: `fixture-${sub}`, sub, expiresAt: Date.now() / 1000 + 3600 });
  recordMesh({ space: sub, server: "nats://127.0.0.1:4222", root: home, mode: "user", origin: "catalog", ts: new Date().toISOString(), catalogId: "fixture-space",
    catalogRoot: home, catalogOwner: owner,
    userAuth: { provider: "cotal", idp: { url: idpUrl, issuer, audience: "fixture" } } });
  const sessions = join(home, "idp-sessions.json"), catalogs = join(home, "space-catalogs.json");
  writeFileSync(catalogs, JSON.stringify({ ver: 1, accounts: { [owner]: { idpUrl, issuer, sub, ownerKey: owner, advertised: false } } }));
  // This computer already holds the space for the account, and it was removed here with the present sign-in.
  mkdirSync(dirname(daemonManagerIntentFile(sub, home)), { recursive: true, mode: 0o700 });
  writeManagerWithdrawal(home, sub, { unit: "cotal-manager-0.service", invocation: "0".repeat(32), launch: "0".repeat(64),
    binding: { ...managerLogin(idpUrl, sub, `fixture-${sub}`), id: "fixture-space", revision: 1 } }, true, true);
  writeFileSync(join(home, "daemon", "account-spaces.json"), JSON.stringify({ v: 1, spaces: { [sub]: { owner, id: "fixture-space", revision: 1 } } }));
  const scopedPaths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime }), logs: string[] = [];
  const start = () => serveDaemon({ paths: scopedPaths, version: "0.157.2", sessionDir: home, log: line => logs.push(line) });
  const waitFor = async (test: () => boolean, label: string) => {
    for (const deadline = Date.now() + 25_000; !test() && Date.now() < deadline;) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(test(), `${label}: ${JSON.stringify(logs)}`);
  };
  const words = (file: string) => `Cotal couldn't read ${file}, so it can't check the accounts saved on this computer.`;
  const status = async () => {
    const reply = await queryDaemon({ paths: scopedPaths });
    assert.ok(reply.ok, JSON.stringify(reply));
    return reply.result;
  };
  const printed = async () => (await promisify(execFile)(process.execPath, ["--import", "tsx", "bin/cotal.ts", "daemon", "status", "--daemon-home", home],
    { env: { ...process.env, COTAL_HOME: join(root, "cli-cotal"), XDG_RUNTIME_DIR: runtime, COLUMNS: "1000" } })).stdout;
  let scoped = await start();
  const account = () => scoped.status().account!;
  const provider = () => account().spaces.find(row => row.space === sub)?.provider;
  const current = () => account().unread === undefined && account().desiredRevision === host.revision && typeof provider() === "string";
  const clock = Date.now;
  try {
    await waitFor(current, "the account and its space are read");
    for (const file of [sessions, catalogs]) {
      const original = readFileSync(file);
      // The host's bare refusal makes the service look at the saved sign-in, so the first damage meets a request under way.
      let refused = false;
      if (file === sessions) host.refuse = () => { refused = true; writeFileSync(file, "{"); return 401; };
      else writeFileSync(file, "{");
      await waitFor(() => account().unread !== undefined, `the status names the damaged ${file}`);
      assert.equal(refused, file === sessions);
      host.refuse = undefined;
      const { lastRegistration } = account();
      assert.equal(typeof lastRegistration, "string");
      // Longer than two checks.
      await new Promise(resolve => setTimeout(resolve, 12_000));
      const damaged = await status(), shown = damaged.account!;
      assert.deepEqual([shown.unread, shown.mode, shown.hostSupport, shown.lastRegistration, shown.desiredRevision, shown.message, shown.cloud],
        [words(file), "account", "supported", lastRegistration, host.revision, undefined, undefined], "the account keeps what its host said");
      assert.deepEqual(shown.spaces.map(row => [row.space, row.desired, row.provider, row.observed]), [[sub, true, null, "removed on this computer"]], "its space stays in the list as it was, without its account");
      assert.equal(logs.filter(line => line === `daemon: ${words(file)}`).length, 1, "the log names the file once");
      const steps = accountSteps(damaged);
      assert.deepEqual(steps, [{ step: "account", outcome: "cannot", found: words(file) }]);
      const scope = scopePlan({ digest: "", steps }, { spaces: new Set([sub]), idpUrl });
      assert.equal(resultOf([], scope.steps, false).repaired, false, "Repair doesn't call the computer repaired, also for one account");
      assert.equal(ackStep(steps[0]!, () => undefined).found, "The background service needs a change made on this computer.");
      assert.equal((await printed()).split(words(file)).length, 2, "the printed status names the file");
      host.revision++;
      writeFileSync(file, original);
      await waitFor(current, `the account's next revision arrives once ${file} is back`);
    }
    // Damaged only for the look a refused request takes at the saved sign-in: the next check, five seconds later, finds nothing wrong.
    const healthy = readFileSync(sessions, "utf8"), named = () => logs.filter(line => line === `daemon: ${words(sessions)}`).length;
    const cached = JSON.parse(healthy) as { sessions: Record<string, unknown> };
    for (const damage of ["{", JSON.stringify({ ...cached, sessions: { ...cached.sessions, "not a provider": Object.values(cached.sessions)[0] } })]) {
      const before = named();
      let refusedAt = 0;
      host.refuse = () => { refusedAt = Date.now(); host.refuse = undefined; writeFileSync(sessions, damage); return 401; };
      await waitFor(() => refusedAt > 0 && (account().unread !== undefined || Date.now() - refusedAt > 3_000), "the refused request is over");
      const seen = account();
      writeFileSync(sessions, healthy);
      assert.deepEqual([seen.unread, seen.mode, seen.cloud, named() - before], [words(sessions), "account", undefined, 1], "the failed look names the file by itself");
      host.revision++;
      await waitFor(current, "the next check reads the account again");
    }
    // Damaged between the two reads of one check of the saved accounts. The status looks at them too, and that look isn't the check.
    const lines = logs.length, read = fs.readFileSync;
    let last: unknown;
    const restore = () => { fs.readFileSync = read; syncBuiltinESMExports(); };
    fs.readFileSync = ((...args: Parameters<typeof read>) => {
      const content = read(...args);
      if (args[0] === catalogs && last === sessions && /at signedInMachineAccounts .*\n\s+at Object\.read /.test(new Error().stack!)) { restore(); writeFileSync(sessions, "{"); }
      last = args[0];
      return content;
    }) as typeof read;
    syncBuiltinESMExports();
    try { await waitFor(() => account().unread !== undefined, "the second read fails"); } finally { restore(); }
    assert.deepEqual([account().unread, logs.slice(lines)], [words(sessions), [`daemon: ${words(sessions)}`]], "the log names the file, in one line");
    host.revision++;
    writeFileSync(sessions, healthy);
    await waitFor(current, "the account is read again");
    assert.deepEqual(logs.filter(line => line.includes("is retrying")), [], "a damaged file starts no retry of the host");

    // Only an account of an earlier sign-in can't be read. The one signed in now is still followed.
    const original = readFileSync(catalogs, "utf8");
    const kept = JSON.parse(original) as { ver: number; accounts: Record<string, unknown> };
    writeFileSync(catalogs, JSON.stringify({ ...kept, accounts: { ...kept.accounts, earlier: null } }));
    host.revision++;
    await waitFor(() => account().desiredRevision === host.revision && provider() === null, "the account is still followed");
    assert.equal((await status()).account?.unread, undefined);
    writeFileSync(catalogs, original);

    // The folder of registered spaces can't be read, while the host refuses and then while it answers.
    const retries = () => logs.filter(line => line.includes("is retrying")).length, folder = meshesDir(), aside = `${folder}.aside`;
    let refusals = 0;
    renameSync(folder, aside); writeFileSync(folder, "");
    host.refuse = () => { refusals++; return 503; };
    await waitFor(() => refusals >= 2, "a host that refused is asked again");
    const asked = await queryDaemon({ paths: scopedPaths });
    assert.ok(!asked.ok && asked.error.code === "DEPENDENCY_UNAVAILABLE" && asked.error.file === folder, JSON.stringify(asked));
    const { gets } = host, before = retries();
    host.revision++; host.tagged = true; host.refuse = undefined;
    await waitFor(() => host.gets >= gets + 3, "a host that answers is asked at the usual pace");
    assert.equal(host.unchanged, 0, "an answer that can't be applied is asked for again in full");
    assert.equal(retries(), before, "its answer is no refusal");
    assert.equal(logs.filter(line => line.includes("can't apply its spaces") && line.includes(folder)).length, 1, "the log names the folder once");
    unlinkSync(folder); renameSync(aside, folder);
    await waitFor(() => host.unchanged > 0, "once the folder is back, the tag of an answer is sent");
    assert.ok(current());
    // One damaged file in the folder. An answer that brings nothing new still ends the notice about the refusals before it.
    const stray = join(folder, "stray.json");
    writeFileSync(stray, "{");
    host.refuse = () => 503;
    await waitFor(() => account().cloud?.state === "retrying", "the host refuses again");
    assert.equal(account().message, undefined, "a first refusal shows no notice");
    Date.now = () => clock() + ACCOUNT_CLOUD_QUIET_MS;
    await waitFor(() => account().message?.startsWith(`${new URL(idpUrl).host} answered with an error.`) === true, "the notice comes after a minute of refusals");
    const { unchanged } = host;
    host.refuse = undefined;
    await waitFor(() => host.unchanged > unchanged && account().cloud === undefined, "the host answers again");
    assert.equal(account().message, undefined, "the notice is gone with the refusals");
    rmSync(stray);
    console.log("ok a folder of spaces that can't be read leaves the service running, and the host's answer counts");

    await scoped.close();
    Date.now = clock; host.tagged = false;
    const saved = readFileSync(sessions);
    writeFileSync(sessions, "{");
    scoped = await start();
    const fresh = (await status()).account!;
    assert.deepEqual([fresh.mode, fresh.unread, fresh.message, fresh.accounts], ["unavailable", words(sessions), words(sessions), []], "a service started with the damaged file doesn't call the computer signed out");
    assert.equal((await printed()).split(words(sessions)).length, 2, "the printed status says it once");
    host.revision++;
    writeFileSync(sessions, saved);
    await waitFor(current, "it reads the account once the file is back");
    host.refusal = { code: "computer-removed" };
    host.refuse = () => { writeFileSync(sessions, "{"); return 401; };
    await waitFor(() => account().mode === "sign-in-required" && account().unread !== undefined, "a removal the host states outright counts while the file is damaged");
    assert.equal(account().reason, "computer-removed");
    console.log("ok a saved file that can't be read leaves the service running, and its status names the file");
  } finally { Date.now = clock; await scoped.close(); process.env.COTAL_HOME = previous; }
}

/** On Linux timers and file watches in the worker process send its status, here with a stand-in for the process that owns it. */
async function checkWorkerStatusFrames(): Promise<void> {
  if (process.platform !== "linux") return;
  const previous = { home: process.env.COTAL_HOME, invocation: process.env.INVOCATION_ID };
  const home = mkdtempSync(join(root, "worker-")), scopedPaths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime });
  Object.assign(process.env, { COTAL_HOME: home, INVOCATION_ID: "fixture" });
  for (const dir of [join(home, "daemon"), dirname(scopedPaths.socket)]) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const lock = holdLifetime(scopedPaths.lock);
  recordMesh({ space: "kept", server: "nats://127.0.0.1:4222", root: home, mode: "open", ts: new Date().toISOString() });
  const version = Math.max(...DAEMON_WORKER_PROTOCOLS), frames: unknown[] = [];
  let calls!: ReturnType<typeof workerCalls>, worker!: Awaited<ReturnType<typeof createDaemonWorker>>, ready!: () => void, hangUp = (): void => {};
  const initialized = new Promise<void>(resolve => { ready = resolve; });
  const owner = createNetServer(socket => {
    const channel = workerChannel(socket, message => {
      if (message.kind === "hello") { calls = workerCalls(channel.send, version); channel.send({ kind: "welcome", version, services: [] }); }
      else if (message.kind === "status") frames.push(message.status);
      else if (message.kind === "call" || message.kind === "return") calls.receive(message, method => { if (method === "initialized") ready(); return method === "owned"; });
    }, () => {});
    hangUp = channel.close;
    channel.send({ kind: "offer", protocols: DAEMON_WORKER_PROTOCOLS });
  });
  await new Promise<void>(resolve => owner.listen(workerSocketPath(scopedPaths.socket), resolve));
  chmodSync(workerSocketPath(scopedPaths.socket), 0o600);
  const served = serveWorkerProcess({ paths: scopedPaths, version: "0.157.2", sessionDir: home }, home, { unit: "cotal-daemon-worker-a-b.service", version: "0.157.2", nonce: "0".repeat(64) },
    { start: started => { worker = started; }, pause: async () => {} });
  try {
    await Promise.race([initialized, served]);
    await calls.call("activate", ["fixture"]);
    const sent = async () => { const before = frames.length; worker.generationPending(undefined); await new Promise(resolve => setTimeout(resolve, 200)); return frames.length > before; };
    assert.equal(await sent(), true);
    const folder = meshesDir(), aside = `${folder}.aside`;
    renameSync(folder, aside); writeFileSync(folder, "");
    assert.equal(await sent(), false, "a status that can't be built isn't sent, and the worker goes on");
    unlinkSync(folder); renameSync(aside, folder);
    assert.equal(await sent(), true, "the next one is sent again");
    console.log("ok a worker goes on while it can't build the status it sends by itself");
    await calls.call("close", [false]);
    hangUp();
    await served;
  } finally {
    hangUp(); owner.close(); lock.release();
    for (const [key, value] of [["COTAL_HOME", previous.home], ["INVOCATION_ID", previous.invocation]] as const) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
}

async function checkRecordIsolation(): Promise<void> {
  const second = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    isolationReply(req, res);
  });
  await new Promise<void>(resolve => second.listen(0, "127.0.0.1", resolve));
  const secondOrigin = `http://127.0.0.1:${(second.address() as { port: number }).port}`;
  const origins = [issuer, secondOrigin].sort();
  const brokenBytes = Buffer.from('{"v":1,"broken":');
  const waitFor = async (test: () => boolean, label: string) => {
    const deadline = Date.now() + 16_000;
    while (!test() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    assert.ok(test(), label);
  };
  try {
    for (const damagedFirst of [true, false]) {
      const home = mkdtempSync(join(root, "record-isolation-"));
      const prevHome = process.env.COTAL_HOME;
      process.env.COTAL_HOME = home;
      const setup = (origin: string, i: number) => {
        const host = Object.assign(recordIsolationHost(), { issuer: origin, idpUrl: `${origin}/api/auth`, sub: i ? "healthy" : "damaged" });
        isolatedHosts.set(`Bearer fixture-${host.sub}`, host);
        saveIdpSession(home, host.idpUrl, { token: `fixture-${host.sub}`, sub: host.sub, expiresAt: Date.now() / 1000 + 3600 });
        recordMesh({ space: host.sub, server: "nats://127.0.0.1:4222", root: home, mode: "user", origin: "catalog", ts: new Date().toISOString(), catalogId: "fixture-space",
          catalogRoot: home, catalogOwner: createHash("sha256").update(`${origin}\0${host.sub}`).digest("hex"),
          userAuth: { provider: "cotal", idp: { url: host.idpUrl, issuer: origin, audience: "fixture" } } });
        return host;
      };
      const bad = setup(origins[damagedFirst ? 0 : 1]!, 0), good = setup(origins[damagedFirst ? 1 : 0]!, 1);
      const badId = accountComputerId(home, bad), goodId = accountComputerId(home, good);
      const damaged = join(accountRecordDir(home, bad), "computer.json");
      const original = readFileSync(damaged);
      writeFileSync(damaged, brokenBytes);
      const scopedPaths = daemonPathsFor(home, { XDG_RUNTIME_DIR: runtime });
      const logs: string[] = [];
      const scoped = await serveDaemon({ paths: scopedPaths, version: "0.157.2", sessionDir: home, log: line => logs.push(line) });
      const row = (sub: string) => scoped.status().account?.accounts?.find(account => account.sub === sub);
      try {
        await waitFor(() => good.puts >= 1 && good.gets >= 1 && row("healthy")?.desiredRevision === 1, "healthy account registered and applied its spaces");
        const warning = row("damaged");
        assert.ok(warning && warning.hostSupport === "unknown" && warning.machineId === undefined && warning.message === recordUnavailable, JSON.stringify(warning));
        const refused = await exchangeDesktopRequest({ paths: scopedPaths }, { op: "space-intent", space: "damaged", enabled: false });
        assert.ok(!refused.ok && refused.error.message.includes(recordUnavailable), JSON.stringify(refused));
        for (const enabled of [false, true]) {
          const beforeGet = good.gets;
          const reply = await exchangeDesktopRequest({ paths: scopedPaths }, { op: "space-intent", space: "healthy", enabled });
          assert.ok(reply.ok, JSON.stringify(reply));
          assert.ok(good.gets >= beforeGet + 2, "the on/off reads the revision and the applied result");
          assert.equal(row("healthy")?.desiredRevision, good.revision);
          assert.equal(scoped.status().account?.spaces.some(space => space.space === "healthy" && space.desired), enabled);
        }
        assert.deepEqual(good.writes, [false, true]);
        assert.deepEqual([bad.puts, bad.gets, bad.writes.length], [0, 0, 0]);
        console.log(`  COUNT damaged_record order=${damagedFirst ? "first" : "last"} ${JSON.stringify({ get: bad.gets, put: bad.puts + bad.writes.length })}`);
        assert.deepEqual(readFileSync(damaged), brokenBytes);
        assert.equal(logs.filter(line => line.includes(damaged)).length, 1, "unchanged file error logged once across ticks");
        // A second unreadable identity gets a separate row even though neither has a machine ID.
        const healthyRecord = join(accountRecordDir(home, good), "computer.json");
        const healthyBytes = readFileSync(healthyRecord);
        const goodRequests = [good.puts, good.gets, good.writes.length];
        writeFileSync(healthyRecord, brokenBytes);
        await waitFor(() => row("healthy")?.message === recordUnavailable, "a second unreadable identity has its own row");
        assert.deepEqual(scoped.status().account?.accounts?.map(account => account.machineId), [undefined, undefined]);
        assert.deepEqual([good.puts, good.gets, good.writes.length], goodRequests);
        assert.deepEqual(readFileSync(healthyRecord), brokenBytes);
        const beforeGood = good.gets;
        writeFileSync(damaged, original);
        // Give both provider accounts the valid same machine ID; these still fold into one row.
        writeFileSync(healthyRecord, original);
        await waitFor(() => bad.puts >= 1 && bad.gets >= 1 && scoped.status().account?.accounts?.[0]?.message === undefined, "restored account polls on the running daemon");
        await waitFor(() => good.gets > beforeGood && scoped.status().account?.accounts?.length === 1, "the same real machine ID folds into one row");
        assert.equal(scoped.status().account?.accounts?.[0]?.machineId, badId);
        assert.equal(scoped.status().account?.accounts?.[0]?.message, undefined);
        writeFileSync(healthyRecord, healthyBytes);
        await waitFor(() => row("healthy")?.machineId === goodId && row("healthy")?.desiredRevision === good.revision, "the restored distinct machine ID resumes normally");
        console.log(`  COUNT record_isolation order=${damagedFirst ? "first" : "last"} ${JSON.stringify({ bad, good })}`);
      } finally {
        await scoped.close();
        process.env.COTAL_HOME = prevHome;
      }
    }
  } finally { second.closeAllConnections(); await new Promise<void>(resolve => second.close(() => resolve())); }
}
async function manualSpaceAccountRows() {
  const scopedHome = mkdtempSync(join(root, "row-scope-"));
  process.env.COTAL_HOME = scopedHome;
  const other = createServer((_req, res) => { res.writeHead(404); res.end(); });
  await new Promise<void>(resolve => other.listen(0, "127.0.0.1", resolve));
  const otherIssuer = `http://127.0.0.1:${(other.address() as { port: number }).port}`;
  const providerB = `${otherIssuer}/api/auth`;
  const now = Date.now() / 1000;
  const spaces = ["manual-a", "manual-b", "manual-unknown"];
  const regression = process.argv.includes("--disconnect-current-custody");
  let disconnects = 0;
  let connectionCloses = 0;
  const scopedRuntime = join(root, "row-rt");
  mkdirSync(scopedRuntime, { mode: 0o700 });
  const scopedPaths = daemonPathsFor(scopedHome, { XDG_RUNTIME_DIR: scopedRuntime });
  let scoped: Awaited<ReturnType<typeof serveDaemon>> | undefined;
  try {
    saveIdpSession(scopedHome, idpUrl, { token: "fixture-session", sub: "owner", expiresAt: now + 3600 });
    saveIdpSession(scopedHome, providerB, { token: "fixture-b", sub: "owner-b", expiresAt: now + 3600 });
    for (const [space, provider] of [["manual-a", idpUrl], ["manual-b", providerB]] as const) {
      recordMesh({ space, server: "nats://127.0.0.1:4222", root: scopedHome, mode: "user", origin: "manual", ts: new Date().toISOString(),
        userAuth: { provider: "cotal", idp: { url: provider, issuer: new URL(provider).origin, audience: "fixture" } } });
    }
    recordMesh({ space: "manual-unknown", server: "nats://127.0.0.1:4222", root: scopedHome, mode: "open", origin: "manual", ts: new Date().toISOString() });
    if (regression) {
      const ownerKey = createHash("sha256").update(`${issuer}\0old-owner`).digest("hex");
      writeFileSync(join(scopedHome, "space-catalogs.json"), JSON.stringify({ ver: 1, accounts: {
        [ownerKey]: { idpUrl, issuer, sub: "old-owner", ownerKey, advertised: true },
      } }));
      recordMesh({ space: "manual-a", server: "nats://127.0.0.1:4222", root: scopedHome, mode: "user", origin: "catalog", catalogOwner: ownerKey,
        catalogId: "retained-a", catalogRoot: scopedHome, ts: new Date().toISOString(), userAuth: { provider: "cotal", idp: { url: idpUrl, issuer, audience: "fixture" } } });
      const currentOwner = createHash("sha256").update(`${issuer}\0owner`).digest("hex");
      mkdirSync(join(scopedHome, "daemon"), { recursive: true, mode: 0o700 });
      writeFileSync(join(scopedHome, "daemon", "account-spaces.json"), JSON.stringify({ v: 1, spaces: {
        "manual-b": { owner: createHash("sha256").update(`${otherIssuer}\0owner-b`).digest("hex"), id: "manual-b", revision: 1 },
      } }), { mode: 0o600 });
      recordMesh({ space: "manual-unknown", server: "nats://127.0.0.1:4222", root: scopedHome, mode: "user", origin: "catalog", catalogOwner: currentOwner,
        catalogId: "same-provider", catalogRoot: scopedHome, ts: new Date().toISOString(), userAuth: { provider: "cotal", idp: { url: idpUrl, issuer, audience: "fixture" } } });
    }
    scoped = await serveDaemon({ paths: scopedPaths, version: "0.157.2", sessionDir: scopedHome,
      worker: (opts, home, services, notify) => createDaemonWorker(DAEMON_OWNER_PROTOCOLS, {
        opts, machineHome: home, services: regression ? { ...services, disconnect: async space => { connectionCloses++; return services.disconnect(space); } } : services,
        notifyStatusWatchers: notify, diskFull: createDiskFullState(notify),
        counters: { accepted: 0, peerRejected: 0, framesDecoded: 0, requestsRefused: 0, statusAnswered: 0, spacesAnswered: 0,
          loginsStarted: 0, loginsRefused: 0, cancelsAnswered: 0, connectChecksAnswered: 0, registersAnswered: 0,
          serviceAnswered: 0, socketsRecovered: 0, connectionsResumed: 0 },
        createManagers: (...args) => {
          const host = createHostedManagers(...args);
          return { ...host, status: space => spaces.includes(space) ? { space, state: "answering", restarts: 0 } : host.status(space), ...(regression ? {
            agents: async () => spaces.map(space => ({ space, state: "read" as const, observedAt: new Date().toISOString(), agents: [] })),
            disconnect: async () => { disconnects++; return undefined; },
          } : {}) };
        },
      }),
    });
    await until(() => scoped?.status().account?.accounts?.some(account => account.idpUrl === providerB && account.hostSupport === "unsupported") === true
      && scoped?.status().account?.accounts?.some(account => account.idpUrl === idpUrl && account.hostSupport === "supported") === true, "both synthetic accounts are visible");
    const reply = await queryDaemon({ paths: scopedPaths });
    assert.ok(reply.ok && reply.result.account);
    const status = reply.result.account;
    if (regression) {
      const rotated = status.spaces.find(row => row.space === "manual-a")?.provider;
      const scope = { paths: scopedPaths };
      const savedPath = join(scopedHome, "daemon", "account-spaces.json"), savedBefore = readFileSync(savedPath);
      const readReview = async (space: string) => {
        const review = await exchangeDesktopRequest(scope, { op: "service-disconnect-review", space });
        assert.ok(review.ok && "result" in review && "agents" in review.result && Array.isArray(review.result.agents) && review.result.agents.length === 0, JSON.stringify(review));
        assert.ok("custody" in review.result && typeof review.result.custody === "string" && /^[0-9a-f]{64}$/.test(review.result.custody));
        return review.result.custody;
      };
      const noEffects = async (space: string, before: ReturnType<typeof findMesh>) => {
        assert.equal(disconnects, 0, "Manager disconnect was never called");
        assert.equal(connectionCloses, 0, "service disconnect was never called");
        assert.deepEqual(findMesh(space), before, "the registration is still present and unchanged");
        assert.deepEqual(readFileSync(savedPath), savedBefore, "the saved removal state is unchanged");
        const after = await queryDaemon(scope);
        assert.ok(after.ok && after.result.account?.spaces.some(row => row.space === space && row.observed === "connected"));
      };
      const space = "manual-unknown";
      {
        const custody = await readReview(space);
        const old = findMesh(space)!;
        const missing = await exchangeDesktopRequest(scope, { op: "service-disconnect", space, provider: idpUrl, reviewed: { agents: [] } });
        assert.ok(!missing.ok && missing.error.code === "DISCONNECT_ACCOUNT_CHANGED");
        await noEffects(space, old);
        saveIdpSession(scopedHome, idpUrl, { token: "next-fixture-session", sub: "next-owner", expiresAt: now + 3600 });
        const nextOwner = createHash("sha256").update(`${issuer}\0next-owner`).digest("hex");
        recordMesh({ ...old, catalogOwner: nextOwner });
        const before = await queryDaemon(scope);
        assert.ok(before.ok && before.result.account?.spaces.some(row => row.space === space && row.provider === idpUrl));
        const changed = findMesh(space);
        const removal = await exchangeDesktopRequest(scope, { op: "service-disconnect", space, provider: idpUrl, reviewed: { agents: [], custody } });
        console.log(`  COUNT same_provider_custody response=${JSON.stringify(removal)} managerDisconnects=${disconnects} serviceDisconnects=${connectionCloses}`);
        assert.ok(!removal.ok && removal.error.code === "DISCONNECT_ACCOUNT_CHANGED");
        await noEffects(space, changed);
        assert.notEqual(await readReview(space), custody);
      }
      const custody = await readReview("manual-b");
      assert.ok(status.spaces.some(row => row.space === "manual-b" && row.provider === providerB), "reviewed space belonged to the selected provider");
      recordMesh({ space: "manual-b", server: "nats://127.0.0.1:4222", root: scopedHome, mode: "user", origin: "manual", ts: new Date().toISOString(),
        userAuth: { provider: "cotal", idp: { url: idpUrl, issuer, audience: "fixture" } } });
      const changed = findMesh("manual-b");
      const removal = await exchangeDesktopRequest(scope, { op: "service-disconnect", space: "manual-b", provider: providerB, reviewed: { agents: [], custody } });
      console.log(`  COUNT disconnect_custody rotated=${JSON.stringify(rotated)} removal=${JSON.stringify(removal)} effects=${disconnects}`);
      assert.deepEqual([rotated, disconnects, !removal.ok && removal.error.code], [null, 0, "DISCONNECT_ACCOUNT_CHANGED"]);
      await noEffects("manual-b", changed);
      deleteIdpSession(scopedHome, idpUrl);
      const signedOut = await queryDaemon(scope);
      assert.ok(signedOut.ok);
      assert.equal(signedOut.result.account?.spaces.find(row => row.space === "manual-a")?.provider, idpUrl, "the retained owner still has its provider when nobody is signed in there");
      const unscoped = await exchangeDesktopRequest(scope, { op: "service-disconnect", space: "manual-b", reviewed: { agents: [] } });
      assert.equal(unscoped.ok, true, JSON.stringify(unscoped));
      assert.equal(disconnects, 1, "Home and older callers still disconnect without a provider");
      assert.equal(connectionCloses, 1);
      assert.equal(JSON.parse(readFileSync(savedPath, "utf8")).spaces["manual-b"].removedAt, 1);
      return;
    }
    const a = status.accounts?.find(account => account.idpUrl === idpUrl);
    const b = status.accounts?.find(account => account.idpUrl === providerB);
    assert.equal(a?.hostSupport, "supported");
    assert.equal(b?.hostSupport, "unsupported");
    console.log(`  COUNT manual_space_account_rows a=${a?.spaces.map(row => row.space).join(",")} b=${b?.spaces.map(row => row.space).join(",")} global=${status.spaces.map(row => row.space).join(",")}`);
    assert.deepEqual(a.spaces, status.spaces);
    assert.deepEqual(b.spaces, status.spaces);
    assert.deepEqual(status.spaces.map(row => row.space).sort(), [...spaces].sort());
    assert.deepEqual(status.spaces.map(row => [row.space, row.provider, row.desired, row.observed]), [
      ["manual-a", idpUrl, false, "connected"], ["manual-b", providerB, false, "connected"], ["manual-unknown", null, false, "connected"],
    ]);
  } finally {
    await scoped?.close();
    other.closeAllConnections();
    await new Promise<void>(resolve => other.close(() => resolve()));
    for (const space of spaces) removeMesh(space);
    process.env.COTAL_HOME = machineHome;
    rmSync(scopedHome, { recursive: true, force: true });
  }
}

/** A registration that can't be read must not keep the other spaces from being disconnected, nor its own from a terminal. */
async function disconnectWithDamagedRegistration(): Promise<void> {
  const own = mkdtempSync(join(root, "damaged-registration-"));
  process.env.COTAL_HOME = own;
  const closed: string[] = [];
  const managers = { agents: async () => [], agentsLeft: async () => false, hasLiveChild: () => false, endStart: async () => {}, status: (space: string) => ({ space, state: "stopped", restarts: 0 }),
    disconnect: async (space: string) => { closed.push(`manager ${space}`); } } as unknown as ReturnType<typeof createHostedManagers>;
  const services = { status: (space: string) => ({ space, state: "connected" }),
    disconnect: async (space: string) => { closed.push(`service ${space}`); return { space, state: "disconnected" }; } } as unknown as Parameters<typeof createAccountReconciler>[1];
  const register = (space: string, provider: string) => recordMesh({ space, server: "nats://127.0.0.1:4222", root: own, mode: "user", origin: "manual",
    ts: new Date().toISOString(), userAuth: { provider: "cotal", idp: { url: provider, issuer: new URL(provider).origin, audience: "fixture" } } });
  try {
    saveIdpSession(own, idpUrl, { token: "fixture-session", sub: "owner", expiresAt: Date.now() / 1000 + 3600 });
    mkdirSync(join(own, "daemon"), { recursive: true, mode: 0o700 });
    writeFileSync(join(own, "daemon", "account-spaces.json"), JSON.stringify({ v: 1, spaces: {
      damaged: { owner: createHash("sha256").update(`${issuer}\0owner`).digest("hex"), id: "damaged", revision: 1 },
    } }), { mode: 0o600 });
    register("healthy", idpUrl);
    writeFileSync(meshFile("damaged"), "{", { mode: 0o600 });
    const reconciler = createAccountReconciler(own, services, managers);
    const deps = { home: own, services, managers, reconciler, observeDiskFull: () => {} } as unknown as Parameters<typeof serviceRequest>[1];
    const confirm = async (space: string, provider?: string, custody?: string) => {
      closed.length = 0;
      const { state } = await serviceRequest({ v: 1, id: "remove", op: "service-disconnect", space, ...(provider ? { provider } : {}),
        reviewed: { agents: [], ...(custody ? { custody } : {}) } }, deps);
      return { state, closed: [...closed].sort() };
    };
    const remove = async (space: string, provider?: string) => {
      const review = await serviceDisconnectReview(space, managers, reconciler);
      assert.deepEqual(review.agents, []);
      return confirm(space, provider, provider && review.custody);
    };
    const disconnected = (space: string) => ({ state: "disconnected", closed: [`manager ${space}`, `service ${space}`] });
    const listed = () => Object.fromEntries(reconciler.view().map(row => [row.space, row.provider]));
    assert.deepEqual(await remove("healthy"), disconnected("healthy"), "a readable registration, from a terminal");
    assert.deepEqual(await remove("healthy", idpUrl), disconnected("healthy"), "a readable registration, in the app");
    assert.deepEqual(await remove("damaged"), disconnected("damaged"), "a damaged registration, from a terminal");
    assert.deepEqual(listed(), { damaged: null, healthy: idpUrl }, "the list names no account for the damaged registration");
    await assert.rejects(remove("damaged", idpUrl), ServiceDisconnectAccountChanged);
    assert.deepEqual(closed, [], "this computer's saved record alone doesn't confirm the account, so the app stops nothing");
    const { custody } = await serviceDisconnectReview("damaged", managers, reconciler);
    rmSync(meshFile("damaged"));
    register("damaged", idpUrl);
    await assert.rejects(confirm("damaged", idpUrl, custody), ServiceDisconnectAccountChanged);
    assert.deepEqual(closed, [], "a registration restored after the review needs a new one");
    assert.deepEqual(listed(), { damaged: idpUrl, healthy: idpUrl });
    assert.deepEqual(await remove("damaged", idpUrl), disconnected("damaged"), "the restored registration, in the app");
    rmSync(meshesDir(), { recursive: true });
    writeFileSync(meshesDir(), "");
    assert.deepEqual(await remove("healthy"), disconnected("healthy"), "from a terminal, without a readable registry");
    await assert.rejects(remove("healthy", idpUrl), ServiceDisconnectAccountChanged);
    assert.deepEqual(closed, [], "without a readable registry the app can't confirm the account, and stops nothing");
    console.log("ok a damaged registration stops no other space from being disconnected, and confirms no account for its own");
  } finally {
    process.env.COTAL_HOME = machineHome;
    rmSync(own, { recursive: true, force: true });
  }
}

async function olderDisconnectWorker(): Promise<void> {
  type Routing = Parameters<typeof routeRequests>[0];
  const peer = { version: 5, pending: new Map(), channel: {
    send: () => { assert.fail("a version-5 worker must not receive the scoped request"); },
  } } as unknown as NonNullable<ReturnType<Routing["active"]>>;
  const route = routeRequests({ active: () => peer, fenced: () => false, ready: () => true, retiring: new Set(),
    status: () => { throw new Error("must refuse before reading status"); }, services: {} as Routing["services"] });
  const replies: Parameters<Parameters<typeof route>[1]["write"]>[0][] = [];
  await route({ v: 1, id: "old-worker", op: "service-disconnect", space: "manual-a", provider: idpUrl, reviewed: { agents: [] } }, {
    write: async reply => { replies.push(reply); },
  } as Parameters<typeof route>[1]);
  const reply = replies[0];
  assert.ok(reply && !reply.ok && reply.error.code === "UNKNOWN_OP" && reply.error.outcome === "refused");
  assert.equal(reply.error.message, DISCONNECT_REVIEW_OLD_SERVICE);
  console.log("ok a version-5 worker never receives a provider-scoped disconnect");
}

if (process.argv.includes("--disconnect-damaged-registration")) {
  try { await disconnectWithDamagedRegistration(); }
  finally { fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve())); }
  process.exit(0);
}
if (process.argv.includes("--manual-space-account-rows") || process.argv.includes("--disconnect-current-custody")) {
  try {
    await manualSpaceAccountRows();
    if (process.argv.includes("--disconnect-current-custody")) await olderDisconnectWorker();
  }
  finally { fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve())); }
  process.exit(0);
}
let daemon = await serveDaemon({ paths, version: "0.157.2", sessionDir: machineHome, log: line => process.stderr.write(`${line}\n`) });
async function until(test: () => boolean, label: string, timeoutMs = 12_000) {
  const end = Date.now() + timeoutMs;
  while (!test() && Date.now() < end) await sleep(50);
  assert.ok(test(), label);
  console.log(`ok ${label}`);
}
/** One poll of an account whose saved Repair answer is close to its 6144-byte share of the heartbeat. */
async function checkRepairAnswerSize(vitals: ComputerVitals, machineId: string) {
  const account = signedInMachineAccounts(machineHome)[0]!;
  const answer = boundedAck({ revision: 4, state: "planned", completedAt: new Date().toISOString(), digest: "a".repeat(64),
    steps: Array.from({ length: 32 }, (_, i) => ({ step: "stale-registration", outcome: "fix", found: "An old registration of this computer is still in this space.", space: `space-${i}-`.padEnd(100, "s") })) });
  const poll = async (name: string, hosted: number) => {
    const managers = Array.from({ length: hosted }, (_, i) => ({ spaceId: `space-${i}-`.padEnd(32, "m"), instanceId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}` }));
    const failed = [{ spaceId: "space-failed", code: "start-failed", message: "Cotal could not start the Manager on this computer.", action: "repair" as const }];
    const logged: string[] = [], hook = () => assert.fail("the poll was answered");
    const context = { state: {}, lastHeartbeat: 0, abort: new AbortController(), failures: 0, retryAt: 0 } as unknown as Parameters<typeof pollAccountComputer>[8];
    const reconciler = { hostedManagers: () => managers, managerStartFailures: () => failed, apply: async () => {} } as never, repair = { ack: () => answer, offer: () => {} } as never;
    const once = () => pollAccountComputer(machineHome, account, machineId, name, "test", vitals, undefined, reconciler, context, new AbortController().signal, { beginRetry: hook, requireSignIn: hook, finishRetry: () => {}, log: line => { logged.push(line); } }, repair);
    await once();
    context.lastHeartbeat = 0;
    await once();
    return { sent: registrations.get(name)!, managers, desiredRevision: context.revision, logged };
  };
  const fits = await poll("repair-answer-fits", 10);
  assert.deepEqual([fits.sent.repair, fits.logged], [answer, []], "an answer that fits is sent as it is");
  const large = await poll("repair-answer-too-large", 110);
  assert.ok(Buffer.byteLength(JSON.stringify(large.sent)) <= 16384 && Buffer.byteLength(JSON.stringify({ ...large.sent, repair: answer })) > 16384, `the fixture fits only without the answer (${Buffer.byteLength(JSON.stringify(answer))} bytes)`);
  assert.deepEqual(large.sent, { name: "repair-answer-too-large", platform: process.platform, daemonVersion: "test", managers: large.managers, managerStartFailures: [{ spaceId: "space-failed", code: "start-failed", action: "repair" }], vitals, capabilities: ["repair-v1"] }, "everything else is sent, with the failures' messages left out");
  assert.equal(large.desiredRevision, revision, "the account's spaces are still read");
  assert.deepEqual(large.logged, ["daemon: the answer to Repair request 4 does not fit in this computer's report to the account, so the account cannot show it"], "the log says so once");
  console.log("ok a Repair answer that does not fit is left out, and the account is still polled");
}
async function checkRetryTimers() {
  const startRetry = async () => {
    const before = asked();
    mode = 503;
    await until(() => asked() > before && daemon.status().account?.cloud?.state === "retrying", "503 starts a live retry");
  };
  await startRetry();
  holdNext = "get";
  await until(() => heldReply !== undefined, "the fixture holds the retry read");
  let timers = 0;
  const hook = createHook({ init(_id, type) {
    if (type === "Timeout" && new Error().stack?.includes("/daemon/account.ts:")) timers++;
  } });
  const heldGets = gets;
  hook.enable();
  try { await sleep(6_000); } finally { hook.disable(); }
  holdNext = undefined;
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
try {
  await manualSpaceAccountRows();
  await disconnectWithDamagedRegistration();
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
  await checkRepairAnswerSize(vitals!, identity);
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
  mode = 503; const errors = asked();
  await until(() => asked() > errors && daemon.status().account?.cloud?.state === "retrying" && daemon.status().account?.mode === "account", "503 keeps the account mode and retries");
  assert.equal(daemon.status().account!.desiredRevision, 1);
  assert.equal(daemon.status().account!.message, undefined);
  assert.equal(daemon.status().account!.cloud?.reason, "refused");
  assert.equal(daemon.status().account!.cloud?.notice, undefined);
  const serviceLog = readFileSync(join(serviceState, "daemon.log"), "utf8");
  const stamp = "\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z";
  const retryLines = serviceLog.split("\n").filter(line => line.includes("account computer read is retrying"));
  assert.ok(retryLines.length > 0, "the service log names the retry");
  const retryShape = new RegExp(`^${stamp} daemon: account computer read is retrying \\(refused\\) (PUT /api/cli/machines/<machine>|GET /api/cli/machines/<machine>/spaces) \\d{3}$`);
  assert.ok(retryLines.every(line => retryShape.test(line)), `every retry line carries its time, method, route template and status: ${retryLines.join(" | ")}`);
  assert.ok(retryLines.some(line => line.endsWith(" 503")), `a 503 from the host is named: ${retryLines.join(" | ")}`);
  assert.ok(Math.abs(Date.parse(retryLines.at(-1)!.slice(0, 24)) - Date.now()) < 120_000, "the time on the retry line is the time it was written");
  assert.ok(!/127\.0\.0\.1|localhost|[?&=]|fixture-session|fixture-jwt|[Bb]earer|authorization/.test(retryLines.join("\n")), "a retry line names no host, query, credential or header");
  assert.ok(!retryLines.some(line => line.includes(machineHome) || line.includes(identity)), "a retry line carries the route template, not this computer's id");
  console.log("ok the retry line in the service log carries its time, method, route template and status");
  {
    const retryTexts = () => readFileSync(join(serviceState, "daemon.log"), "utf8").split("\n").filter(line => line.includes("account computer read is retrying")).map(line => line.slice(25));
    const statusOf = (text: string) => text.slice(text.lastIndexOf(" ") + 1);
    const lastBefore = retryTexts().at(-1);
    assert.equal(statusOf(lastBefore!), "503", "the retry running now was logged with its 503");
    const written = retryTexts().length;
    mode = 401; const flipped = asked();
    await until(() => asked() > flipped + 1 && retryTexts().length > written, "a 401 after a 503 prints a second retry line, since the status is part of what is logged once", 90_000);
    const sinceFlip = () => retryTexts().slice(written);
    assert.equal(statusOf(sinceFlip()[0]!), "401", `the first line after the change names the 401: ${sinceFlip().join(" | ")}`);
    assert.ok([lastBefore, ...sinceFlip()].every((text, i, all) => i === 0 || text !== all[i - 1]), `the same method, route and status is logged once, not on every retry: ${sinceFlip().join(" | ")}`);
    mode = 503; const restored = asked();
    await until(() => asked() > restored && statusOf(retryTexts().at(-1)!) === "503", "a return to 503 prints a new line", 90_000);
    console.log("ok a changed status prints a new retry line and an unchanged one does not");
  }
  const quiet = asked();
  await sleep(70_000);
  assert.ok(asked() > quiet, "the refusal keeps being asked during the quiet minute");
  const server = new URL(idpUrl).host, outage = `${server} answered with an error. Cotal asks again by itself.`;
  assert.equal(daemon.status().account?.cloud?.notice, outage);
  assert.equal(daemon.status().account?.message, outage);
  // The host asks for a 45 second wait, and the daemon sends nothing of its own until that is over. So a request that
  // arrives sooner came from the status read. A read that outlasts the wait on a busy computer is made again.
  const hostWait = 45_000;
  mode = 429; retryAfter = String(hostWait / 1000);
  let refusals = 0, heldStatus = "";
  do {
    const before = askedAt.length;
    await until(() => askedAt.length > before && daemon.status().account?.cloud?.reason === "rate-limited", "the daemon takes the host's wait", 460_000);
    refusals = askedAt.length;
    ({ stdout: heldStatus } = await promisify(execFile)(process.execPath, ["--import", "tsx", "bin/cotal.ts", "daemon", "status", "--daemon-home", machineHome], { env: { ...process.env, COTAL_HOME: join(root, "cli-cotal"), XDG_RUNTIME_DIR: runtime } }));
  } while (Date.now() - askedAt[refusals - 1]! >= hostWait);
  mode = 304; retryAfter = undefined; const recovered = gets;
  await until(() => gets > recovered && daemon.status().account?.cloud === undefined && daemon.status().account?.message === undefined, "a later unchanged poll clears the retry", 460_000);
  assert.ok(askedAt[refusals]! - askedAt[refusals - 1]! >= hostWait, "a status read reports the held state and does not ask the host");
  assert.ok(heldStatus.includes(`${server} asked this computer to wait. Cotal asks again by itself.`), heldStatus);
  console.log("ok a quiet minute names the outage and a status read waits");
  mode = 401; const denied = asked(); const deniedTokens = tokens; const deniedAt = Date.now();
  await until(() => asked() > denied && tokens > deniedTokens && daemon.status().account?.cloud?.state === "retrying" && daemon.status().account?.mode === "account", "one bare 401 keeps the account and checks the session");
  assert.equal(daemon.status().account!.cloud?.reason, "refused");
  const ten = asked();
  await until(() => asked() >= ten + 9 && tokens >= deniedTokens + 10 && daemon.status().account?.mode === "account" && daemon.status().account?.cloud?.state === "retrying", "ten bare refusals keep a confirmed session signed in", 720_000);
  const notice = `${server} answered with an error. Cotal asks again by itself.`;
  assert.equal(daemon.status().account?.cloud?.notice, notice, "the notice is shown after the quiet minute");
  assert.equal(daemon.status().account?.message, notice);
  const tokenRequests = tokens - deniedTokens;
  const tokenMinutes = (Date.now() - deniedAt) / 60_000;
  assert.ok(tokenRequests / tokenMinutes < 12, `token requests stayed bounded: ${tokenRequests} in ${tokenMinutes.toFixed(2)} minutes`);
  console.log(`ok ten refusals stayed signed in after ${tokenRequests} token requests`);
  await daemon.close(); mode = 401; tokenBody = {}; const rejectedTokens = tokens;
  daemon = await serveDaemon({ paths, version: "0.157.2", sessionDir: machineHome });
  await until(() => tokens > rejectedTokens && daemon.status().account?.mode === "sign-in-required" && daemon.status().account?.message === "sign in again", "a rejected session asks for a sign-in after the refusal whose token check fails", 30_000);
  const stoppedRejected = asked(); await sleep(5_500); assert.equal(asked(), stoppedRejected, "a rejected session stops");
  // `cotal login` in a terminal saves a sign-in and tells the service nothing. The same sign-in written again isn't a new one.
  const signInByHand = (token: string) => { savedSession = token; saveIdpSession(machineHome, idpUrl, { token, sub: "owner", label: "owner@example.test", expiresAt: Date.now() / 1000 + 7200 }); };
  mode = 200; tokenBody = { token: "fixture-jwt" }; signInByHand("fixture-session");
  await sleep(5_500); assert.equal(asked(), stoppedRejected, "the refused sign-in isn't asked again when its file is written again");
  assert.equal(daemon.status().account?.mode, "sign-in-required");
  mode = 401; tokenBody = {}; const refusedBefore = asked(), refusedTokens = tokens; signInByHand("fixture-session-refused-too");
  await until(() => asked() > refusedBefore && tokens > refusedTokens && daemon.status().account?.mode === "sign-in-required", "a new sign-in that is refused as well is asked for again", 20_000);
  await sleep(16_000);
  assert.deepEqual([asked() - refusedBefore, tokens - refusedTokens, daemon.status().account?.mode], [1, 1, "sign-in-required"], "it is tried once, and then the service waits over three checks");
  mode = 200; tokenBody = { token: "fixture-jwt" };
  const putsBefore = puts, getsBefore = gets; signInByHand("fixture-session-by-hand");
  await until(() => puts > putsBefore && gets > getsBefore && daemon.status().account?.mode === "account" && daemon.status().account?.message === undefined, "a new sign-in of the same person is taken up without a restart", 20_000);
  assert.equal(daemon.status().account?.hostSupport, "supported");
  assert.equal(daemon.status().account?.accounts?.length, 1, "the account is listed once");
  console.log("ok a sign-in made by hand in a terminal is taken up by the running service");
  // The host refuses a request with the old sign-in, and its last word on that sign-in comes only after a new one was saved.
  mode = 401; holdToken = true;
  await until(() => heldToken !== undefined, "the refused request asks whether its sign-in still stands", 20_000);
  const late = heldToken!, listed = daemon.status().account?.desiredRevision, lateBefore = asked();
  holdToken = false; heldToken = undefined; mode = 200; revision++; etag = '"late"';
  signInByHand("fixture-session-meanwhile");
  late.writeHead(401); late.end("{}");
  await until(() => daemon.status().account?.mode === "sign-in-required", "the late refusal ends the old sign-in", 5_000);
  assert.deepEqual([asked(), daemon.status().account?.desiredRevision], [lateBefore, listed], "nothing is asked with the old sign-in any more, and nothing of its answer is applied");
  await until(() => asked() >= lateBefore + 2 && daemon.status().account?.mode === "account" && daemon.status().account?.desiredRevision === revision, "the service goes on with the new sign-in", 20_000);
  assert.equal(daemon.status().account?.message, undefined);
  console.log("ok a late refusal of the old sign-in doesn't touch the new one");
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
  mode = 429; retryAfter = "9"; const limited = asked(); const limitedAt = Date.now();
  await until(() => asked() > limited && daemon.status().account?.cloud?.reason === "rate-limited", "a rate limit keeps the account");
  let held = asked(); const heldUntil = Date.now() + 3_000;
  for (;;) { await sleep(300); if (asked() === held || Date.now() > heldUntil) break; held = asked(); }
  assert.equal(asked(), held, "the rate-limited poll settles");
  const afterLimit = asked();
  await sleep(4_000);
  assert.equal(asked(), afterLimit, "the rate limit waits for the host's retry-after");
  await until(() => asked() > afterLimit, "the rate limit is asked again after the host's wait", 16_000);
  assert.ok(Date.now() - limitedAt >= 8_000, "the observed wait covers the host's nine seconds");
  retryAfter = undefined;
  mode = 200; revision = 4; const healing = gets;
  await until(() => gets > healing && daemon.status().account?.cloud === undefined && daemon.status().account?.desiredRevision === 4, "a later 200 clears the retry", 20_000);
  refusal = { code: "computer-removed" }; mode = 401; holdNext = "any"; const removed = asked();
  await until(() => heldReply !== undefined && asked() > removed, "the next request waits for the removal", 20_000);
  holdNext = undefined; const answered = heldReply!; heldReply = undefined;
  tokenBody = {}; const removedTokens = tokens;
  answered.writeHead(401); answered.end(JSON.stringify(refusal));
  await until(() => daemon.status().account?.mode === "sign-in-required", "a removed computer asks for a sign-in even when the token route rejects its session", 20_000);
  assert.equal(tokens, removedTokens, "the host's removal needs no look at the saved sign-in");
  const removedStatus = await queryDaemon({ paths });
  assert.ok(removedStatus.ok);
  assert.equal(removedStatus.result.account?.reason, "computer-removed");
  assert.equal(removedStatus.result.account?.message, "This computer was removed from your account. Sign in to add it back.");
  const halted = asked(); await sleep(5_500); assert.equal(asked(), halted, "a removed computer stops");
  signInByHand("fixture-session-after-removal");
  await sleep(5_500); assert.equal(asked(), halted, "a sign-in made by hand doesn't list a removed computer again");
  assert.equal(daemon.status().account?.reason, "computer-removed");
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
  // A port this suite owns and has closed: a connection to it is refused, so the host never answers.
  const refusedHome = join(root, "refused");
  mkdirSync(refusedHome, { mode: 0o700 });
  const refusedPort = await new Promise<number>(resolve => { const probe = createServer(); probe.listen(0, "127.0.0.1", () => { const { port } = probe.address() as { port: number }; probe.close(() => resolve(port)); }); });
  saveIdpSession(refusedHome, `http://127.0.0.1:${refusedPort}/api/auth`, { token: "fixture-session", sub: "owner", expiresAt: Date.now() / 1000 + 3600 });
  const unreachableLines = () => readFileSync(join(serviceState, "daemon.log"), "utf8").split("\n").filter(line => line.includes("read is retrying (unreachable)"));
  const unreachableBefore = unreachableLines().length;
  const refusedDaemon = await serveDaemon({ paths: daemonPathsFor(refusedHome, { XDG_RUNTIME_DIR: runtime }), version: "0.157.2", sessionDir: refusedHome, log: line => process.stderr.write(`${line}\n`) });
  try {
    await until(() => unreachableLines().length > unreachableBefore, "a host that refuses the connection is logged as a retry", 20_000);
    const fresh = unreachableLines().slice(unreachableBefore);
    const unreachableShape = new RegExp(`^${stamp} daemon: account computer read is retrying \\(unreachable\\) PUT /api/cli/machines/<machine> IdpUnreachableError$`);
    assert.ok(fresh.every(line => unreachableShape.test(line)), `with no answer the line names the route and the error's class name, with no status, host, port or message: ${fresh.join(" | ")}`);
    assert.ok(!fresh.join("\n").includes(String(refusedPort)), "the line names no port");
    await sleep(6_000);
    assert.equal(unreachableLines().length - unreachableBefore, 1, "the same failure on the same route is logged once, not on every retry");
    console.log("ok a refused connection is logged with its time, route template and the error's class name");
  } finally { await refusedDaemon.close(); }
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
  console.log(`account computers smoke passed; retained private fixture ${root}`);
} finally { await daemon.close(); fixture.closeAllConnections(); await new Promise<void>(resolve => fixture.close(() => resolve())); }
