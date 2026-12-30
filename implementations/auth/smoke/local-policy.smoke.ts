import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync, cpSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { jetstreamManager } from "@nats-io/jetstream";
import { invokeCommand, mintLifecycleUid, type ResolvedService } from "@cotal-ai/core";
import { LangErrors, validate } from "@cotal-ai/lang";
import { createSuite } from "@cotal-ai/smoke-kit";
import { recordMesh, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { SignJWT } from "jose";
import { localPolicyUnix } from "../../../bin/daemon/endpoint.js";
import { managerCommandDefs } from "../../manager/src/manager-service-contract.js";
import type { PersonReadForbid } from "../src/access-rule-record.js";
import { openRequestLog, provisionRequestLog } from "../src/channel-tag-log-broker.js";
import type { RequestLogAuthority } from "../src/channel-tag-log-proof.js";
import { ownerKey, setForbidMarker, setStartedMark } from "../src/channel-tag-policy-head.js";
import { decodeRegistrationHead, type RegistrationHead } from "../src/channel-tag-store.js";
import { ConnectLimiter } from "../src/connect-limit.js";
import { createIdpBridge } from "../src/idp.js";
import { createUserTokenIssuer, generateSigningKey } from "../src/issuer.js";
import { localReadRuleCommand } from "../src/local-policy-command.js";
import { startLocalPolicyService } from "../src/local-policy-service.js";
import { requestLocalPolicy as requestSocket, serveLocalPolicySocket } from "../src/local-policy-socket.js";
import { holdLocalPolicyWitness } from "../src/local-policy-witness.js";
import { writePolicyHead } from "../src/policy-head-write.js";
import type { ForbidAudit } from "../src/policy-records.js";
import { openPolicyStores, provisionPolicyStores } from "../src/policy-store-broker.js";
import { handle, makePublicHandler, type HandlerCtx } from "../src/service.js";
import { makePublicPolicy } from "../src/service-exchange-routes.js";
import { ensureOwnerSecret, ensurePinnedIdp } from "../src/store.js";
import { validateUserToken, type ValidatedUserToken } from "../src/token.js";
import { limitsFor, openConnection, person } from "./_channel-tag-decision-fixture.js";
import { startHostedAuthFixture } from "./_hosted-auth-fixture.js";
import { brokerRecord, policyChangeFixture } from "./_policy-change-fixture.js";
import { completeEmptyStart } from "./_policy-store-cells.js";

type ServiceOptions = Parameters<typeof startLocalPolicyService>[0];
type Pins = ServiceOptions["pins"];
type CrashServerInput = {
  servers: string;
  account: Parameters<typeof openConnection>[1];
  placement: Pick<ServiceOptions, "stateDir" | "brokerDir" | "space" | "incarnation" | "pins">;
};
const requestLocalPolicy = (dir: string, value: Parameters<typeof requestSocket>[1]) => requestSocket(dir, value, localPolicyUnix);
const commandDefinition = localReadRuleCommand(localPolicyUnix);

if (process.argv[2] === "--crash-server") {
  const [input] = await once(process, "message") as [CrashServerInput];
  const { servers, account, placement } = input;
  const connection = await openConnection({ servers }, account);
  const service = await startLocalPolicyService({ ...placement, ...connection, account: account.accountPublicKey, limits: limitsFor(), unix: localPolicyUnix,
    assertServing() {}, attachReader() {} });
  const disconnected = once(process, "disconnect");
  process.send?.("listening");
  await disconnected;
  await service.close();
  await connection.nc.close();
  process.exit(0);
}

const channel = "restricted", other = `u_${"b".repeat(26)}`;
const request = (revision: string, action: "set" | "remove" = "set", target = channel) => ({ action, person: person.id, channel: target, revision });
const suite = createSuite();
const broker = await startHostedAuthFixture("local-policy", 1, { keepFiles: true });
const account = broker.accounts[0]!;
const root = mkdtempSync(join(realpathSync(tmpdir()), "pr-")), stateDir = userAuthStateDir(root, account.space);
const brokerDir = join(broker.dir, "js-primary"), savedBroker = join(broker.dir, "older-broker");
const witnessPath = join(stateDir, "read-policy-witness.json");
const incarnation = randomUUID(), now = Date.now();
const genesis: RegistrationHead & { policyVersion: number; incarnation: string; policy: unknown } = {
  v: 1, policyVersion: 1, space: account.space, incarnation, now, lastTime: now, horizon: 1000, floor: 0, capacity: 8,
  members: { [ownerKey(person.id)]: "interval-1", [ownerKey(other)]: "interval-2" }, agents: {}, registrations: {}, fence: 0,
  policy: { v: 1, revision: "0" },
};
const placement = { account: account.accountPublicKey, space: account.space, incarnation };
const requestLogBucket = `cotal_tag_operations_${account.space}`;
const requestLogStream = `KV_${requestLogBucket}`, requestLogSubject = `$KV.${requestLogBucket}.entry.v1`;

const fixtureAuthority: RequestLogAuthority = {
  read: () => ({ epoch: 1, now }),
  budget: () => true,
  excludes: () => false,
  accept: (_cut, append) => append(),
};

async function provision() {
  const connection = await openConnection(broker, account);
  const options = { ...connection, ...placement };
  let hold: ReturnType<typeof holdLocalPolicyWitness> | undefined;
  try {
    hold = holdLocalPolicyWitness(stateDir, brokerDir, placement, true, localPolicyUnix);
    const config = { ...options, proofs: { authority: fixtureAuthority, witness: hold.witness } };
    const logCreated = await provisionRequestLog(config, genesis, limitsFor(), 48 * 1024 * 1024);
    const storesCreated = await provisionPolicyStores(options);
    return { logCreated, storesCreated };
  } finally { hold?.close(); await connection.nc.close(); }
}

async function fixtureLog(connection: Awaited<ReturnType<typeof openConnection>>, pins: Pins, witness: ReturnType<typeof holdLocalPolicyWitness>["witness"]) {
  return openRequestLog({ ...connection, ...placement, created: pins.logCreated, proofs: { authority: fixtureAuthority, witness } });
}

async function markForbidWrites(pins: Pins) {
  const connection = await openConnection(broker, account);
  let hold: ReturnType<typeof holdLocalPolicyWitness> | undefined;
  try {
    hold = holdLocalPolicyWitness(stateDir, brokerDir, placement, false, localPolicyUnix);
    const log = await fixtureLog(connection, pins, hold.witness);
    const policy = await openPolicyStores({ ...connection, ...placement, created: pins.storesCreated });
    const store = { log, policy }, startId = "e".repeat(32);
    assert.equal((await writePolicyHead(store, { reads: () => [], build: head => setStartedMark(head, startId) })).status, "landed");
    await completeEmptyStart({ store, observer: store, change: policyChangeFixture(account.space, incarnation) }, startId);
    const result = await writePolicyHead(store, { reads: () => [], build: setForbidMarker });
    assert.equal(result.status, "landed");
  } finally { hold?.close(); await connection.nc.close(); }
}

async function refuseUnmarked(pins: Pins) {
  const original = readFileSync(witnessPath);
  await assert.rejects(open(pins), /local policy marker is missing/);
  await assert.rejects(requestLocalPolicy(stateDir, request("0")), /unavailable/);
  assert.deepEqual(readFileSync(witnessPath), original);
  suite.check("the service refuses an existing store without the forbid marker", true);
}

async function open(pins: Pins) {
  const connection = await openConnection(broker, account);
  let reader: Parameters<ServiceOptions["attachReader"]>[0] | undefined;
  try {
    const service = await startLocalPolicyService({ ...connection, ...placement,
      stateDir, brokerDir, limits: limitsFor(), unix: localPolicyUnix, assertServing() {}, pins, attachReader: attached => { reader = attached; } });
    assert(reader);
    return { ...reader, connection, async close() { try { await service.close(); } finally { await connection.nc.close(); } } };
  } catch (error) { await connection.nc.close(); throw error; }
}
type Serving = Awaited<ReturnType<typeof open>>;

async function checkAuditClock(service: Serving, pins: Pins) {
  let revision = await service.check(person.id, "clock.one");
  const bounds = [];
  for (const target of ["clock.one", "clock.two"]) {
    const before = Date.now();
    revision = await requestLocalPolicy(stateDir, request(revision, "set", target));
    bounds.push({ before, after: Date.now(), target });
    if (target === "clock.one") await delay(30);
  }
  const observer = await openConnection(broker, account);
  const entries: { rule: PersonReadForbid; audit: ForbidAudit }[] = [];
  try {
    const manager = await jetstreamManager(observer.nc);
    const { state: { last_seq } } = await manager.streams.info(requestLogStream);
    const stored = await manager.streams.getMessage(requestLogStream, { seq: last_seq });
    assert(stored);
    const head = decodeRegistrationHead(stored.data, account.space, last_seq)?.head;
    assert(head);
    const policy = await openPolicyStores({ ...observer, ...placement, created: pins.storesCreated });
    for (let tip = head.cut?.records; tip && entries.length < bounds.length;) {
      const record = await brokerRecord({ policy }, head, tip), audit = record.forbid?.audit;
      assert(audit?.op === "write");
      entries.push({ rule: audit.after, audit });
      tip = record.previous ?? undefined;
    }
  } finally { await observer.nc.close(); }
  const times = bounds.map(({ before, after, target }) => {
    const entry = entries.find(({ rule }) => rule.which.id === target);
    assert(entry);
    assert(entry.audit.at >= before && entry.audit.at <= after);
    assert.equal(entry.rule.createdAt, entry.audit.at);
    return entry.audit.at;
  });
  assert(times[1]! > times[0]!);
  suite.check("two writes record their own wall-clock audit times", true);
}

async function restartAfterCrash(pins: Pins) {
  const child = fork(fileURLToPath(import.meta.url), ["--crash-server"], { stdio: ["ignore", "ignore", "inherit", "ipc"] });
  const exit = once(child, "exit"), abort = new AbortController();
  let path: string | undefined;
  try {
    const listening = once(child, "message", { signal: abort.signal });
    const input: CrashServerInput = { servers: broker.servers,
      account: { accountPublicKey: account.accountPublicKey, auth: { account: { signingSeed: account.auth.account.signingSeed } } },
      placement: { stateDir, brokerDir, space: account.space, incarnation, pins } };
    const sent = new Promise<void>((resolve, reject) => child.send(input, error => { if (error) reject(error); else resolve(); }));
    const [ready] = await Promise.race([Promise.all([listening, sent]).then(([message]) => message),
      exit.then(() => assert.fail("the crash fixture stopped before listening")),
      delay(10_000, undefined, { signal: abort.signal }).then(() => assert.fail("the crash fixture did not listen"))]);
    assert.equal(ready, "listening");
    const dir = join(root, "cotal-policy"), [socket] = readdirSync(dir).filter(name => name.endsWith(".sock"));
    assert(socket);
    path = join(dir, socket);
    assert(lstatSync(path).isSocket());
    await assert.rejects(open(pins));
  } finally {
    abort.abort();
    if (child.pid !== undefined) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      const stopped = await exit;
      if (path !== undefined) assert.deepEqual(stopped, [null, "SIGKILL"]);
    }
  }
  assert(path);
  assert(lstatSync(path).isSocket(), "the killed process left its socket behind");
  const service = await open(pins);
  try {
    const current = await service.check(person.id, "after-crash");
    await command("after-crash", current);
    await assert.rejects(service.check(person.id, "after-crash"), /withdrawn/);
  } finally { await service.close(); }
  writeFileSync(path, "keep this file", { mode: 0o600, flag: "wx" });
  try {
    await assert.rejects(open(pins), /unavailable/);
    assert.equal(readFileSync(path, "utf8"), "keep this file");
  } finally { unlinkSync(path); }
  suite.check("a killed service leaves a socket that its replacement can reclaim", true);
}

async function unresolvedWrite(pins: Pins, service: Serving) {
  const revision = await service.check(person.id, "unresolved");
  const before = readFileSync(witnessPath);
  const nc = service.connection.nc, original = nc.request;
  let withheld = false;
  nc.request = async function(subject, data, options) {
    if (!withheld && subject === requestLogSubject && options?.headers?.get("Nats-Msg-Id")) {
      withheld = true;
      throw new Error("the fixture did not dispatch the write");
    }
    return original.call(this, subject, data, options);
  };
  try { await assert.rejects(requestLocalPolicy(stateDir, request(revision, "set", "unresolved")), { code: "unavailable", outcome: "unknown" }); }
  finally { nc.request = original; }
  assert(withheld);
  const pending = readFileSync(witnessPath);
  assert.notDeepEqual(pending, before);
  const state = JSON.parse(pending.toString()) as { tip: { seq: number }; pending: { seq: number } };
  const manager = await jetstreamManager(nc);
  assert.equal((await manager.streams.info(requestLogStream)).state.last_seq, state.tip.seq);
  assert.equal(state.pending.seq, state.tip.seq + 1);
  await assert.rejects(service.check(person.id, "unresolved"), /could not prove/);
  await assert.rejects(requestLocalPolicy(stateDir, request(revision, "set", "later")), { code: "unavailable" });
  assert.equal((await manager.streams.info(requestLogStream)).state.last_seq, state.tip.seq);
  await service.close();
  await assert.rejects(open(pins), /checkpoint cannot prove current history/);
  assert.deepEqual(readFileSync(witnessPath), pending);
  suite.check("an unresolved write keeps the store closed", true);
}

const foreignClient = `
const net = require("node:net");
const { path, frame } = JSON.parse(process.argv[1]);
const socket = net.createConnection({ path, allowHalfOpen: true });
socket.setTimeout(3000, () => { process.exitCode = 1; socket.destroy(); });
socket.on("connect", () => {
  console.log("CONNECTED");
  process.stdin.once("data", () => { process.stdin.pause(); socket.end(frame); });
});
socket.on("data", bytes => console.log("REPLY=" + bytes.length));
socket.on("error", error => console.log("ERROR=" + error.code));
socket.on("close", () => process.stdin.pause());
`;

function runForeignPeer(uid: number, path: string, frame: string, connected: () => void): Promise<string> {
  const namespace = ["--user", "--map-auto", "--setuid", "0", "--setgid", "0", "--"];
  const args = ["-e", foreignClient, JSON.stringify({ path, frame })];
  return new Promise((resolve, reject) => {
    const finished = (error: Error | null, stdout: string) => error ? reject(error) : resolve(stdout);
    const child = uid === 0 ? execFile(process.execPath, args, { uid: 65534, gid: 65534, timeout: 5000 }, finished)
      : execFile("unshare", [...namespace, process.execPath, ...args], { timeout: 5000 }, finished);
    let output = "";
    child.stdin?.on("error", () => {});
    child.stdout?.on("data", (chunk: Buffer) => {
      if (output.includes("CONNECTED\n")) return;
      output += chunk.toString();
      if (!output.includes("CONNECTED\n")) return;
      try { connected(); child.stdin?.end("send\n"); }
      catch (error) { child.kill(); reject(error); }
    });
  });
}

async function refuseDifferentUid() {
  const uid = process.geteuid?.();
  assert.equal(process.platform, "linux", "the real cross-UID cell requires Linux");
  assert(typeof uid === "number");
  const peerRoot = mkdtempSync(join(realpathSync(tmpdir()), "pr-uid-")), peerState = join(peerRoot, "auth");
  const runtime = process.env.XDG_RUNTIME_DIR;
  let stop: (() => Promise<void>) | undefined, dispatched = 0;
  try {
    mkdirSync(peerState, { mode: 0o700 });
    process.env.XDG_RUNTIME_DIR = peerRoot;
    const respond = async () => { dispatched++; return "2"; };
    const hold = holdLocalPolicyWitness(peerState, brokerDir, placement, true, localPolicyUnix);
    try { stop = await serveLocalPolicySocket(peerState, { withdraw: respond, remove: respond }, localPolicyUnix, hold.live); }
    catch (error) { hold.close(); throw error; }
    const closeSocket = stop;
    stop = async () => { try { await closeSocket(); } finally { hold.close(); } };
    assert.equal(await requestLocalPolicy(peerState, request("1")), "2");
    const dir = join(peerRoot, "cotal-policy"), [socket] = readdirSync(dir).filter(name => name.endsWith(".sock"));
    assert(socket);
    const path = join(dir, socket), frame = JSON.stringify({ v: 1, ...request("1") });
    const privatePath = await runForeignPeer(uid, path, frame, () => assert.fail("the private directory let another UID through"));
    assert.match(privatePath, /ERROR=EACCES/);
    // Let this isolated test peer reach the listener so the kernel UID check itself is exercised.
    chmodSync(peerRoot, 0o711);
    chmodSync(dir, 0o711);
    chmodSync(path, 0o666);
    const reached = await runForeignPeer(uid, path, frame, () => {
      chmodSync(path, 0o600);
      chmodSync(dir, 0o700);
      chmodSync(peerRoot, 0o700);
    });
    assert.match(reached, /CONNECTED/);
    assert.doesNotMatch(reached, /REPLY=/);
    assert.equal(dispatched, 1);
  } finally {
    try { await stop?.(); }
    finally {
      rmSync(peerRoot, { recursive: true, force: true });
      if (runtime === undefined) delete process.env.XDG_RUNTIME_DIR;
      else process.env.XDG_RUNTIME_DIR = runtime;
    }
  }
  suite.check("the private socket path and the kernel peer check refuse another OS user", true);
}

async function refuseNetwork(revision: string) {
  const key = await generateSigningKey(), issuer = createUserTokenIssuer({ issuer: "https://synthetic.example/mesh", key });
  const origin = "https://synthetic.example";
  const bridgeIdp = { issuer: origin, audience: origin, key: issuer.localKeySet() };
  const ownerSecret = new Uint8Array(32), connectLimiter = new ConnectLimiter();
  const authorizeActor = () => ({ scope: [], lifecycleUid: mintLifecycleUid() });
  const bridge = createIdpBridge({ idp: bridgeIdp, space: account.space, spaceSecret: ownerSecret, issuer, authorizeActor,
    mintConnectCredential: async () => mintLifecycleUid(), connectLimiter });
  const ctx = { bridge, bridgeIdp, ownerSecret, issuer, authorizeActor, connectLimiter, failures: [], badCaps: [], space: account.space } as unknown as HandlerCtx;
  const loopback = createServer((req, res) => void handle(req, res, ctx));
  const publicFace = createServer(makePublicHandler(ctx, makePublicPolicy(false), {}));
  const listen = async (server: typeof loopback) => {
    await new Promise<void>(ready => server.listen(0, "127.0.0.1", ready));
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  };
  try {
    const local = await listen(loopback), network = await listen(publicFace);
    const idpToken = await new SignJWT({}).setProtectedHeader({ alg: "EdDSA", kid: key.kid }).setIssuer(origin)
      .setAudience(origin).setSubject("synthetic-remote-person").setIssuedAt().setExpirationTime("10m").sign(key.privateKey);
    const exchange = await fetch(`${network}/exchange`, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ idpToken, actor: "fixture" }) });
    assert.equal(exchange.status, 200);
    const { token } = await exchange.json() as { token: string };
    assert.ok(token);
    for (const base of [local, network]) {
      const result = await fetch(`${base}/local-read-rule`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ v: 1, ...request(revision) }) });
      assert.equal(result.status, 404);
      await result.body?.cancel();
    }
    suite.check("a signed-in person gets no rule mutation on either HTTP face", true);
    return await validateUserToken(token, { key: issuer.localKeySet(), issuer: "https://synthetic.example/mesh", audience: account.space });
  } finally { await Promise.all([loopback, publicFace].map(server => new Promise<void>(done => server.close(() => done())))); }
}

async function refuseManagerAndRun(person: ValidatedUserToken, revision: string) {
  const defs = managerCommandDefs({} as Parameters<typeof managerCommandDefs>[0]);
  const commands: ResolvedService["commands"] = new Map(defs.map(def => [def.command, {
    command: def.command, contract: def.contract, class: def.command, capability: def.command, targeted: false, modes: [],
  }]));
  assert(commands.has("spawn"));
  assert(commands.has("run-start"));
  assert(person.act.lifecycleUid);
  const service: ResolvedService = { endpoint: "manager", owner: person.owner, projected: true, commands,
    caller: { owner: person.owner, actor: person.act.actor, uid: person.act.lifecycleUid }, responder: { instanceId: mintLifecycleUid(), epoch: 0 } };
  const { nc } = await openConnection(broker, account);
  try {
    await assert.rejects(invokeCommand(nc, account.space, service, "local-read-rule", request(revision), {}), { code: "not-found", outcome: "not-executed" });
  } finally { await nc.close(); }
  suite.check("the shipped Manager invocation surface refuses a signed-in person's local rule write", true);
  assert.doesNotThrow(() => validate('log("restricted");'));
  assert.throws(() => validate('localReadRule("restricted");'), error => error instanceof LangErrors
    && error.errors.some(item => item.code === "L2001" && item.cause.includes("localReadRule")));
  suite.check("the run grammar refuses a local rule write", true);
}

async function observeRemoval(service: Serving, revision: string) {
  const { nc } = await openConnection(broker, account);
  const subject = "smoke.trusted-read";
  const sub = nc.subscribe(subject, { callback: (error, message) => {
    if (error) return;
    void service.release(person.id, channel, async () => {}, async () => { message.respond("page"); })
      .catch(cause => { message.respond(cause instanceof Error && cause.message === "channel read withdrawn" ? "withheld" : "error"); });
  } });
  try {
    await nc.flush();
    const read = async () => (await nc.request(subject, "", { timeout: 5000 })).string();
    assert.equal(await read(), "withheld");
    const removed = await requestLocalPolicy(stateDir, request(revision, "remove"));
    assert.equal(await read(), "page", "the same connection receives the next trusted response after removal");
    suite.check("the same live connection sees withdrawal and then receives a trusted response after removal", true);
    return removed;
  } finally { sub.unsubscribe(); await nc.close(); }
}

async function mutations(service: Serving) {
  const before = await service.check(person.id, channel);
  let prepared!: () => void, resume!: () => void, sends = 0;
  const ready = new Promise<void>(done => { prepared = done; });
  const waiting = new Promise<void>(done => { resume = done; });
  const held = service.release(person.id, channel, async () => { prepared(); await waiting; }, async () => { sends++; });
  const refused = assert.rejects(held, /withdrawn/);
  await ready;
  let set: string;
  try { set = await requestLocalPolicy(stateDir, request(before)); }
  finally { resume(); }
  await refused;
  assert.equal(sends, 0);
  assert.equal(await service.check(other, channel), set);
  assert.equal(await service.check(person.id, "elsewhere"), set);
  const withOther = await requestLocalPolicy(stateDir, request(set, "set", "elsewhere"));
  await assert.rejects(requestLocalPolicy(stateDir, request(set, "remove")), { code: "conflict" });
  const removed = await observeRemoval(service, withOther);
  assert.equal(await service.check(person.id, channel), removed);
  await assert.rejects(service.release(person.id, channel, async () => { throw new Error("independent allow refused"); }, async () => { sends++; }), /independent allow refused/);
  assert.equal(sends, 0);
  await assert.rejects(service.check(person.id, "elsewhere"), /withdrawn/);
  await assert.rejects(requestLocalPolicy(stateDir, request(removed, "remove")), { code: "not-found" });
  const readded = await requestLocalPolicy(stateDir, request(removed));
  await assert.rejects(service.check(person.id, channel), /withdrawn/);
  suite.check("local set, handoff, scoped removal and re-add use the shared revision", true);
  return readded;
}

async function refuseWitnessLoss(service: Serving, revision: string) {
  const saved = `${witnessPath}.saved`;
  renameSync(witnessPath, saved);
  try {
    for (const variant of ["missing", "symlink", "unreadable"]) {
      if (variant === "symlink") symlinkSync(saved, witnessPath);
      if (variant === "unreadable") writeFileSync(witnessPath, "{", { mode: 0o600, flag: "wx" });
      try {
        await assert.rejects(service.check(other, channel), /unavailable|could not prove/);
        await assert.rejects(requestLocalPolicy(stateDir, request(revision, "remove")), /unavailable|could not prove/);
      } finally { if (variant !== "missing") unlinkSync(witnessPath); }
    }
  } finally { renameSync(saved, witnessPath); }
  await assert.rejects(service.check(person.id, channel), /withdrawn/);
  suite.check("missing, linked or unreadable witness withholds reads and writes", true);
}

function command(channel: string, revision: string) {
  return commandDefinition.run({ raw: [], positionals: ["set", person.id, channel], values: { space: account.space, revision } });
}

async function checkCLI(service: Serving) {
  const current = await service.check(person.id, "from-cli");
  await assert.rejects(async () => command("from-cli", current), /authoritative user-auth ledger/);
  await ensureOwnerSecret(workspaceSecretStore(root), account.space);
  await assert.rejects(async () => command("from-cli", current), /authoritative user-auth ledger/);
  ensurePinnedIdp(stateDir, "https://synthetic.example/auth");
  const before = JSON.parse(readFileSync(witnessPath, "utf8")) as { tip: { seq: number } };
  await command("from-cli", current);
  await assert.rejects(service.check(person.id, "from-cli"), /withdrawn/);
  const witness = JSON.parse(readFileSync(witnessPath, "utf8")) as { tip: { seq: number }; pending: unknown };
  assert.equal(witness.tip.seq, before.tip.seq + 1);
  assert.equal(witness.pending, null);
  suite.check("the private CLI needs both actor-grant files and submits through the service socket", true);
}

const originalCwd = process.cwd(), originalHome = process.env.COTAL_HOME, originalRuntime = process.env.XDG_RUNTIME_DIR;
try {
  process.env.COTAL_HOME = join(broker.dir, "home");
  process.env.XDG_RUNTIME_DIR = root;
  process.chdir(root);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  recordMesh({ root, space: account.space, server: broker.servers, mode: "user", ts: new Date().toISOString(), userAuth: {
    provider: "cotal", idp: { url: "https://synthetic.example/auth", issuer: "https://synthetic.example", audience: "https://synthetic.example" },
  } });
  const pins = await provision();
  await refuseUnmarked(pins);
  await markForbidWrites(pins);
  const oldWitness = readFileSync(witnessPath);
  await assert.rejects(requestLocalPolicy(stateDir, request("1")), /unavailable/);
  await refuseDifferentUid();
  await broker.stopBroker();
  cpSync(brokerDir, savedBroker, { recursive: true });
  await broker.restartBroker();
  const serving = await open(pins);
  try {
    const current = await serving.check(person.id, channel);
    await refuseManagerAndRun(await refuseNetwork(current), current);
    assert.equal(await serving.check(person.id, channel), current);
    await refuseWitnessLoss(serving, await mutations(serving));
    await checkCLI(serving);
    await checkAuditClock(serving, pins);
  } finally { await serving.close(); }
  await restartAfterCrash(pins);
  const latestWitness = readFileSync(witnessPath);
  await assert.rejects(async () => command("from-cli", "1"), /unavailable/);
  assert.deepEqual(readFileSync(witnessPath), latestWitness);
  suite.check("the stopped service refuses the command and leaves the witness unchanged", true);
  writeFileSync(witnessPath, oldWitness);
  try { await assert.rejects(open(pins), /checkpoint cannot prove current history/); }
  finally { writeFileSync(witnessPath, latestWitness); }
  suite.check("an older witness cannot adopt a newer broker log", true);

  const newerBroker = `${brokerDir}-newer`;
  await broker.stopBroker();
  renameSync(brokerDir, newerBroker);
  renameSync(savedBroker, brokerDir);
  await broker.restartBroker();
  await assert.rejects(open(pins), /checkpoint cannot prove current history/);
  await assert.rejects(requestLocalPolicy(stateDir, request("1")), /unavailable/);
  assert.deepEqual(readFileSync(witnessPath), latestWitness);
  suite.check("restoring only the broker cannot reopen the rule store at the old allow", true);
  await broker.stopBroker();
  renameSync(brokerDir, savedBroker);
  renameSync(newerBroker, brokerDir);
  await broker.restartBroker();
  const finalService = await open(pins);
  try { await unresolvedWrite(pins, finalService); }
  finally { await finalService.close(); }
} finally {
  process.chdir(originalCwd);
  if (originalHome === undefined) delete process.env.COTAL_HOME; else process.env.COTAL_HOME = originalHome;
  if (originalRuntime === undefined) delete process.env.XDG_RUNTIME_DIR; else process.env.XDG_RUNTIME_DIR = originalRuntime;
  await broker.close();
  rmSync(root, { recursive: true, force: true });
  rmSync(broker.dir, { recursive: true, force: true });
}
suite.finish();
