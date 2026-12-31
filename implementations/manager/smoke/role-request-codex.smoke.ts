/**
 * Queue a role request before a Codex seat joins and observe its take, first turn and answer.
 * Each cell starts a private JWT broker, the delivery daemon, and a real PTY Manager running the
 * shipped Codex connector with a scripted app-server. The signed cell also runs a local identity
 * provider and auth service, so both sides join with per-user credentials.
 *
 * Run: pnpm smoke:role-request-codex
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { cotalAuthProvider, grantActor, runAuthService } from "@cotal-ai/auth";
import { runAgentBearerEntry } from "@cotal-ai/auth/agent-bearer";
import { connectorVersion, cotalToolSpecs, MeshAgent, type AgentConfig, type InboxItem } from "@cotal-ai/connector-core";
import {
  CotalEndpoint, createSpaceAuth, mintCreds, mintLifecycleUid, newIdentity, provisionAgent,
  DEV_OWNER, oneLine, principalKey, provisionAgentDurables, rejectionText, setupSpaceStreams, type PresenceEvent,
} from "@cotal-ai/core";
import { killAndAwaitExit, privateUserHome, smokeTelemetryOff, teardownOnSignal } from "@cotal-ai/smoke-kit";
import { assertUserAuthInfo, authDir, recordMesh, saveSpaceAuth, userAuthStateDir, workspaceSecretStore } from "@cotal-ai/workspace";
import { startUserAuthFixture } from "../../../packages/workspace/smoke/live-conformance/user-auth-mesh.js";
import "../../../extensions/connector-codex/dist/index.js";
import { Manager } from "../dist/index.js";
import { bootBroker, bootBrokerAccounts } from "./_boot-broker.js";
import { bootDeliveryDaemon } from "./_boot-delivery.js";

const subcommand = process.argv[2];
if (subcommand === "agent-bearer") {
  if (!await runAgentBearerEntry(process.argv.slice(3))) process.exit(1);
  process.exit(0);
}
if (subcommand === "auth-service") {
  const [space, server] = process.argv.slice(3);
  await runAuthService({ values: { space, server }, positionals: [], raw: [] });
  process.exit(0);
}

const REPO = resolve(import.meta.dirname, "../../..");
const STATIC_ROLE = "role-request";
const SIGNED_ROLE = "default";
const SENDER = "requester";
const CASE_MS = 40_000;
const AUTH_MS = 40_000;
const IDP_MS = 90_000;
const SENDER_MS = 15_000;
const FAKE_CODEX_TOKEN = "fake-smoke-token";

type Cell = "1-codex-static" | "1-codex-signed";
type Close = () => void | Promise<void>;
type Snapshot = { status: "waiting" | "taken" | "cancelled" | "unknown"; at?: number; taker?: string };
type Moment = { at: number; status?: Snapshot["status"] };
type Facts = { queued?: Snapshot["status"]; joinAt?: number; take?: Moment; turnStart?: Moment; answer?: Moment; claimed?: boolean; turnTimedOut?: boolean };
type Arrival = { item: InboxItem; at: number };
type JournalRow = { ev?: string; method?: string; marker?: string; requestId?: string; at?: number; params?: { input?: Array<{ text?: string }> } };

class CellFailure extends Error {}

function printError(cell: Cell, stage: string, error: unknown): void {
  const reason = rejectionText(error)
    .replaceAll(FAKE_CODEX_TOKEN, "<redacted>")
    .replace(/-{3,}BEGIN [^\r\n]*(?:JWT|SEED|KEY|CREDENTIAL)[^\r\n]*[\s\S]*?(?:-{3,}END [^\r\n]*|$)/gi, "<redacted credential>")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s/@]+@/gi, "<redacted userinfo>@")
    .replace(/\bBearer\s+[^\s,;"']+/gi, "Bearer <redacted>")
    .replace(/((?:[\w-]*(?:token|secret|password|credential|seed|api[_-]?key)|cap|authorization)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'[^']*'|[^\s,;}]+)/gi, "$1<redacted>")
    .replace(/\beyJ[\w-]+(?:\.[\w-]+){0,2}\b|[A-Za-z0-9_-]{32,}/g, "<redacted>");
  console.error(`${cell} ${stage}: ${oneLine(reason).slice(0, 300)}`);
}

async function until<T>(label: string, deadline: number, probe: () => T | undefined | Promise<T | undefined>): Promise<T> {
  while (Date.now() < deadline) {
    const result = await probe();
    if (result !== undefined && Date.now() <= deadline) return result;
    await delay(Math.min(25, Math.max(0, deadline - Date.now())));
  }
  throw new CellFailure(`${label}-timeout(${CASE_MS}ms)`);
}

function prepareFake(root: string, home: string): string {
  const bin = join(root, "bin");
  mkdirSync(bin, { mode: 0o700 });
  mkdirSync(join(home, ".codex"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".codex", "auth.json"), JSON.stringify({ tokens: { access_token: FAKE_CODEX_TOKEN } }), { mode: 0o600 });
  const fake = join(REPO, "extensions", "connector-codex", "smoke", "fake-codex.mjs");
  const program = join(bin, "codex"), journal = join(root, "codex.jsonl");
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(program, `#!/bin/sh\nif [ "$1" = sandbox ]; then exit 0; fi\nFAKE_CODEX_LOG=${quote(journal)} FAKE_CODEX_ROLE_REQUESTS=1 exec ${quote(process.execPath)} ${quote(fake)} "$@"\n`, { mode: 0o700 });
  // Keep the installed program lookup and the connector's child on the same stand-in.
  if (!existsSync(fake)) throw new CellFailure("missing-model-stand-in");
  Object.assign(process.env, { COTAL_CODEX_BIN: program, COTAL_CODEX_TUI: "0", PATH: [bin, process.env.PATH ?? ""].join(delimiter) });
  return journal;
}

async function openMesh(root: string, signed: boolean, close: Close[]) {
  const space = `role-request-${randomUUID().slice(0, 8)}`;
  const store = workspaceSecretStore(root), dir = userAuthStateDir(root, space);
  const auth = await createSpaceAuth(space);
  saveSpaceAuth(authDir(root), auth);
  const idp = signed ? await startUserAuthFixture(REPO, process.env, IDP_MS)
    .catch((cause: unknown) => { throw new CellFailure(`fixture-idp-not-ready(${IDP_MS}ms)`, { cause }); }) : undefined;
  if (idp) close.push(() => idp.stop());
  const prepared = idp ? await cotalAuthProvider.prepareServer({
    space, store, dir, idpUrl: idp.idp, operatorSeed: auth.operator.seed,
    account: { pub: auth.account.pub, signingSeed: auth.account.signingSeed },
  }) : undefined;
  const broker = prepared ? await bootBrokerAccounts(auth, [auth], { extraAccounts: prepared.extraAccounts }) : await bootBroker(auth);
  close.push(() => broker.stop());
  const { servers } = broker;
  const identity = newIdentity(), creds = await mintCreds(auth, identity, "provisioner");
  await setupSpaceStreams({ space, servers, creds });
  const delivery = await bootDeliveryDaemon({ space, servers, auth, reloadStoreIdentity: store.identity });
  close.push(() => delivery.stop());
  const provisioner = new CotalEndpoint({
    space, servers, creds, card: { id: identity.id, name: "provisioner", kind: "endpoint" },
    consume: false, registerPresence: false, watchPresence: false, watchChannels: false,
  });
  provisioner.on("error", () => {});
  close.push(() => provisioner.stop());
  await provisioner.start();
  return { auth, space, servers, store, dir, idp, prepared, provisioner };
}

type Mesh = Awaited<ReturnType<typeof openMesh>>;

async function signedSenderConfig(root: string, mesh: Mesh, close: Close[]): Promise<{ owner: string; config: AgentConfig }> {
  const { dir, idp, prepared, provisioner, servers, space, store } = mesh;
  if (!idp || !prepared) throw new CellFailure("signed-auth-not-prepared");
  recordMesh({ space, server: servers, root, mode: "user", userAuth: assertUserAuthInfo(prepared.publicAuth), ts: new Date().toISOString() });
  const daemon = spawn(process.execPath, [...process.execArgv, import.meta.filename, "auth-service", space, servers], { cwd: root, stdio: "ignore" });
  daemon.on("error", () => {});
  const release = teardownOnSignal(daemon);
  close.push(async () => { try { await killAndAwaitExit(daemon); } finally { release(); } });
  if (daemon.pid === undefined) throw new CellFailure("auth-service-start-refused");
  await prepared.service.ready({ dir, pid: daemon.pid, timeoutMs: AUTH_MS, maxWaitMs: AUTH_MS })
    .catch((cause: unknown) => { throw new CellFailure(`auth-service-not-ready(${AUTH_MS}ms)`, { cause }); });
  await idp.login().catch((cause: unknown) => { throw new CellFailure(`fixture-login-failed(${IDP_MS}ms bound)`, { cause }); });
  const owner = await cotalAuthProvider.ownerForLogin({ store, dir, space });
  const lifecycleUid = mintLifecycleUid();
  grantActor(dir, { owner, actor: SENDER, lifecycleUid, scope: ["spawn", `role:${SIGNED_ROLE}`], allowSubscribe: [], allowPublish: [] });
  await provisionAgentDurables(provisioner, { owner, actor: SENDER, lifecycleUid });
  const credentials = () => cotalAuthProvider.userCredentials({ store, dir, space, actor: SENDER });
  const { sentinelCreds } = await credentials();
  return { owner, config: {
    space, servers, name: SENDER, lifecycleUid, kind: "agent", tls: false, subscribe: [], allowSubscribe: [], allowPublish: [],
    userAuth: { owner, actor: SENDER, sentinelCreds, bearer: async () => (await credentials()).bearer },
  } };
}

async function staticSenderConfig(mesh: Mesh): Promise<AgentConfig> {
  const { auth, provisioner, servers, space } = mesh;
  const identity = newIdentity(), lifecycleUid = mintLifecycleUid();
  const creds = await provisionAgent(provisioner, auth, identity, { lifecycleUid, subscribe: [], allowSubscribe: [], allowPublish: [] });
  return { space, servers, name: SENDER, lifecycleUid, id: identity.id, creds, kind: "agent", tls: false, subscribe: [], allowSubscribe: [], allowPublish: [] };
}

async function startSender(config: AgentConfig, close: Close[]) {
  const agent = new MeshAgent(config, {}, { eventsArmed: false });
  const inbox: Arrival[] = [];
  const tool = cotalToolSpecs(config, "smoke").find((spec) => spec.name === "cotal_anycast");
  if (!tool) throw new CellFailure("anycast-tool-missing");
  agent.on("incoming", (item: InboxItem) => { inbox.push({ item, at: Date.now() }); });
  agent.on("error", () => {});
  close.push(() => agent.stop());
  void agent.start().catch(() => {});
  await agent.waitUntilConnected(SENDER_MS).catch((cause: unknown) => { throw new CellFailure(`sender-not-ready(${SENDER_MS}ms)`, { cause }); });
  const run = async (args: Record<string, unknown>, step: string): Promise<string> => {
    const result = await tool.run(agent, config, args);
    if (result.isError) throw new CellFailure(`${step}-refused`, { cause: result.text });
    return result.text;
  };
  return { inbox, run };
}

function statusReader(sender: Awaited<ReturnType<typeof startSender>>, seq: number, role: string, facts: Facts): () => Promise<Snapshot> {
  return async () => {
    const result = await sender.run({ seq }, "status");
    if (result.startsWith(`Request seq ${seq} on @${role} is waiting on the queue`)) return { status: "waiting" };
    if (result.startsWith(`Request seq ${seq} on @${role} is cancelled`)) return { status: "cancelled" };
    if (result.startsWith(`No request seq ${seq} from you is on the queue`)) return { status: "unknown" };
    const prefix = `Request seq ${seq} on @${role} was taken by `;
    const taken = result.startsWith(prefix) ? /^.* \(([^()]+)\) at (\S+)\. (?:Before that,|Taken means)/.exec(result.slice(prefix.length)) : undefined;
    if (taken?.[1] !== undefined && taken[2] !== undefined) {
      const at = Date.parse(taken[2]);
      if (Number.isFinite(at)) {
        facts.claimed = true;
        return { status: "taken", at, taker: taken[1] };
      }
    }
    throw new CellFailure("unrecognized-anycast-status");
  };
}

async function watchJoin(mesh: Mesh, name: string, role: string, close: Close[]) {
  const id = newIdentity();
  const observer = new CotalEndpoint({
    space: mesh.space, servers: mesh.servers, creds: await mintCreds(mesh.auth, id, "observer"),
    card: { id: id.id, name: "observer", kind: "endpoint" },
    consume: false, registerPresence: false, watchPresence: true, watchChannels: false,
  });
  const joins = new Map<string, { id: string; at: number }>();
  observer.on("error", () => {});
  observer.on("presence", ({ type, presence }: PresenceEvent) => {
    if (type === "join" && presence.card.name === name && presence.card.role === role && presence.lifecycleUid !== undefined
      && !joins.has(presence.lifecycleUid)) {
      joins.set(presence.lifecycleUid, { id: presence.card.id, at: presence.ts });
    }
  });
  close.push(() => observer.stop());
  await observer.start();
  if (await observer.waitForPresenceSnapshot(SENDER_MS) !== "snapshot")
    throw new CellFailure(`presence-watch-not-ready(${SENDER_MS}ms)`);
  return (uid: string) => joins.get(uid);
}

function journalRows(path: string): JournalRow[] {
  if (!existsSync(path)) return [];
  const lines = readFileSync(path, "utf8").split("\n");
  lines.pop(); // The stand-in may be writing the next row.
  return lines.filter(Boolean).map((line) => JSON.parse(line) as JournalRow);
}

async function observeCase(facts: Facts, joined: { id: string; at: number }, marker: string, journal: string,
  sender: Awaited<ReturnType<typeof startSender>>, status: () => Promise<Snapshot>): Promise<void> {
  const deadline = joined.at + CASE_MS;
  const markedTurn = () => journalRows(journal).find((row) => row.ev === "roleTurnStarted" && row.marker === marker);
  const started = until("turn-start", deadline, markedTurn)
    .catch((error: unknown) => {
      if (error instanceof CellFailure) {
        const carried = journalRows(journal).some((row) => row.ev === "recv" && (row.method === "turn/start" || row.method === "turn/steer")
          && row.params?.input?.some(({ text }) => text?.includes(`SMOKE_ROLE_REQUEST:${marker}`)));
        if (carried) throw new CellFailure(`stand-in-start-not-journaled(${CASE_MS}ms)`);
        facts.turnTimedOut = true;
      }
      throw error;
    });
  const answered = until("answer", deadline, () => {
    const requestId = markedTurn()?.requestId;
    if (requestId === undefined) return undefined;
    return sender.inbox.find(({ item }) => item.kind === "dm" && !item.notice
      && item.fromId === joined.id && item.replyTo === requestId && item.text === `SMOKE_ROLE_ANSWER:${marker}`);
  });
  const observations = await Promise.allSettled([
    until("take", deadline, async () => {
      const read = await status();
      if (read.status !== "taken") return undefined;
      if (read.taker !== joined.id || read.at === undefined) throw new CellFailure("unexpected-taker");
      facts.take = { at: read.at, status: read.status };
      return true;
    }),
    started.then(async (row) => {
      if (row.at === undefined) throw new CellFailure("turn-start-time-missing");
      const moment: Moment = { at: row.at };
      facts.turnStart = moment;
      moment.status = (await status()).status;
      const starts = journalRows(journal).filter((entry) => entry.ev === "recv" && (entry.method === "turn/start" || entry.method === "turn/steer"));
      if (starts.length !== 1 || starts[0]?.method !== "turn/start") throw new CellFailure("request-did-not-start-first-turn");
    }),
    answered.then(async ({ at }) => {
      const moment: Moment = { at };
      facts.answer = moment;
      moment.status = (await status()).status;
    }),
  ]);
  for (const result of observations) if (result.status === "rejected") throw result.reason;
  const { take, turnStart, answer } = facts;
  if (!take || !turnStart || !answer || turnStart.status !== "taken" || answer.status !== "taken"
    || take.at > turnStart.at || turnStart.at > answer.at || answer.at > deadline)
    throw new CellFailure("take-turn-answer-order");
}

async function caseOne(mesh: Mesh, root: string, journal: string, signed: boolean, close: Close[], facts: Facts): Promise<void> {
  const signedSender = signed ? await signedSenderConfig(root, mesh, close) : undefined;
  const sender = await startSender(signedSender ? signedSender.config : await staticSenderConfig(mesh), close);
  const name = "holder", marker = randomUUID();
  const role = signed ? SIGNED_ROLE : STATIC_ROLE;
  const joined = await watchJoin(mesh, name, role, close);
  const manager = new Manager({ space: mesh.space, servers: mesh.servers, runtime: "pty", workspaceRoot: root });
  close.push(() => manager.stop({ withAgents: true }));
  await manager.start();
  const sent = await sender.run({ role, text: `SMOKE_ROLE_REQUEST:${marker}` }, "send");
  const seq = Number(/^Request stored as seq (\d+)/.exec(sent)?.[1]);
  if (!Number.isSafeInteger(seq) || seq < 1 || !sent.includes("(0 holders online at send;"))
    throw new CellFailure("send-did-not-confirm-empty-role-queueing");
  const status = statusReader(sender, seq, role, facts);
  facts.queued = (await status()).status;
  if (facts.queued !== "waiting") throw new CellFailure("request-not-waiting-before-join");

  writeFileSync(join(root, ".cotal", "agents", `${name}.md`),
    `---\nname: ${name}\nrole: ${role}\nsubscribe: []\nallowSubscribe: []\nallowPublish: []\n---\nA Codex seat.\n`, { mode: 0o600 });
  const launch = { name, agent: "codex", cwd: root, events: false };
  const receipt = signedSender
    ? await manager.startAgent(launch, principalKey(signedSender.owner, SENDER).key)
    : await manager.startAgent(launch);
  if (!receipt.ok) throw new CellFailure("manager-start-refused", { cause: receipt.error });
  const seat = receipt.data as { id?: unknown; lifecycleUid?: unknown } | undefined;
  if (typeof seat?.id !== "string" || typeof seat.lifecycleUid !== "string") throw new CellFailure("manager-start-receipt-missing-identity");
  const { id, lifecycleUid } = seat;
  const expected = signedSender ? principalKey(signedSender.owner, name).key : principalKey(DEV_OWNER, id).key;
  const observation = await until("seat-join", Date.now() + CASE_MS, () => joined(lifecycleUid));
  if (observation.id !== expected || (signedSender && id !== expected)) throw new CellFailure("seat-joined-under-unexpected-principal");
  facts.joinAt = observation.at;
  await observeCase(facts, observation, marker, journal, sender, status);
}

function printCell(cell: Cell, facts: Facts, failure?: string): void {
  const show = (name: string, moment?: Moment) => {
    const seconds = moment && facts.joinAt !== undefined ? `${((moment.at - facts.joinAt) / 1000).toFixed(3)}s` : "not-observed";
    return `${name}=${seconds}/${moment?.status ?? "not-observed"}`;
  };
  const version = connectorVersion();
  console.log(`ROLE-REQUEST ${cell} version=${version} stand-in=fake-codex queued=${facts.queued ?? "not-observed"} ${show("take", facts.take)} ${show("turn-start", facts.turnStart)} ${show("answer", facts.answer)} ${failure ? `FAIL ${failure}` : "PASS"}`);
  const reproduced = facts.take && facts.turnTimedOut && !facts.turnStart;
  console.log(`RECEIPT ${cell} version=${version} claimed=${facts.claimed ? "yes" : "no"} turn=${facts.turnStart ? "delivered" : "none"} answer=${facts.answer ? "yes" : "no"} claim_freed_s=n/a report=${reproduced ? "reproduced" : "not-reproduced"}`);
}

async function runCell(cell: Cell, home: string): Promise<boolean> {
  const facts: Facts = {}, close: Close[] = [];
  const savedPath = process.env.PATH;
  let stage = "fixture-setup", failure: string | undefined;
  try {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "cotal-role-request-")));
    close.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, ".cotal", "agents"), { recursive: true, mode: 0o700 });
    Object.assign(process.env, { COTAL_HOME: join(root, "home"), XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "data"), XDG_CACHE_HOME: join(root, "cache") });
    process.env.COTAL_HOME = join(root, "home");
    const journal = prepareFake(root, home), signed = cell === "1-codex-signed";
    const mesh = await openMesh(root, signed, close);
    stage = "case-1";
    await caseOne(mesh, root, journal, signed, close, facts);
  } catch (error) {
    failure = error instanceof CellFailure ? error.message : `${stage}-failed`;
    if (!(error instanceof CellFailure)) printError(cell, stage, error);
    else if (error.cause !== undefined) printError(cell, error.message, error.cause);
  } finally {
    for (const stop of close.reverse()) {
      try { await stop(); } catch (error) {
        printError(cell, "cleanup", error);
        failure ??= "cleanup-failed";
      }
    }
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
  }
  printCell(cell, facts, failure);
  return failure === undefined;
}

const cells: Cell[] = ["1-codex-static", "1-codex-signed"];
let passed = 0;
if (process.platform !== "linux") {
  for (const cell of cells) printCell(cell, {}, "requires-linux-pty");
} else {
  for (const key of Object.keys(process.env)) if (key.startsWith("COTAL_") || key.startsWith("FAKE_CODEX_")) delete process.env[key];
  delete process.env.CODEX_HOME;
  delete process.env.OPENAI_API_KEY;
  Object.assign(process.env, smokeTelemetryOff);
  const home = privateUserHome();
  try {
    for (const cell of cells) if (await runCell(cell, home.dir)) passed++;
  } finally {
    home.restore();
  }
}
const failed = cells.length - passed;
console.log(`role-request-codex.smoke: ${passed} passed, ${failed} failed`);
process.exitCode = failed === 0 ? 0 : 1;
