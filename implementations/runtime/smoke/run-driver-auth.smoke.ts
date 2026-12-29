/**
 * The `run-driver` profile (SPEC 14.6) driving a run on an ENFORCING broker.
 *
 * Every other suite for the runtime runs on an open broker, so it proves what the handler does and
 * nothing about what a credential permits. `cotal run` used to connect as `admin`, and on an authed
 * mesh that was a driver that could not read its own run record: the first cell below is that
 * reproduction, kept so the profile's reason for existing stays measured rather than remembered.
 *
 * The driver now writes only its run's journal and records. A separate trusted host performs
 * effects and leader reads through run-bound methods. This suite exercises those methods through
 * real workflows, then probes the raw driver connection for cross-run access. It also appends a
 * copied foreign checkpoint token to the driver's own journal and verifies host rejection.
 *
 * Run: pnpm smoke:runtime-run-driver-auth   (needs nats-server on PATH; part of smoke:ci)
 */
import { spawn, spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect, headers, type MsgHdrs, type NatsConnection } from "@nats-io/transport-node";
import { jetstream, jetstreamManager } from "@nats-io/jetstream";
import { Kvm } from "@nats-io/kv";
import {
  isReachable,
  createSpaceAuth,
  serverConfig,
  setupSpaceStreams,
  mintCreds,
  newIdentity,
  mintLifecycleUid,
  standaloneConnectOpts,
  openRecordsBucket,
  readRunRecord,
  activateRun,
  createRunSpec,
  recordRunProgram,
  openChannelRegistry,
  readRunProgram,
  replayRunJournal,
  walkKvEntries,
  liveKvEntries,
  newTakeoverId,
  runDriverCaller,
  timerWriterContext,
  timerWriterConsumerConfig,
  timerWriterDurable,
  armCheckpointTimer,
  readCheckpointSpec,
  readCheckpointSettle,
  readCheckpointStatus,
  resumeCheckpoint,
  eptReqStreamName,
  eptStreamName,
  epfStreamName,
  eptSubject,
  chatSubject,
  admissionBucket,
  createRunAdmission,
  readRunAdmission,
  revokeRunAdmission,
  RunAdmissionDenied,
  recordsKvStreamName,
  type RunAdmission,
  type IssuedSubjectPermissions,
  wfjStreamName,
  wfjSubject,
  waitConsumerName,
  DEV_OWNER,
  type CotalMessage,
  CotalEndpoint,
  provisionAgent,
  principalKey,
  fenceLifecycleAcl,
  openMembersRegistry,
  readMember,
  memberKey,
} from "@cotal-ai/core";
import type { KV } from "@nats-io/kv";
import { MeshHandler, EpfSettleWatcher, startRun, driveRun, planFork, commitFork, RunJournalStore } from "../src/index.js";
import { pickFreePort } from "./_free-port.js";
import { Cancelled, parseDuration, Journal, resolvePins, run as runProgram } from "@cotal-ai/lang";
import { createRunScopeAuthority, RunScopeDenied, WaitReceipts } from "../src/run-scope-authority.js";
import { createRunWaitHost } from "../src/run-wait-host.js";
import { createRunPauseHost } from "../src/run-pause-host.js";
import { createRunRecordHost, runRecordView } from "../src/run-record-host.js";
import { createRunEffectHost } from "../src/run-effect-host.js";
import { withDeadline, SMOKE_BROKER_TOKEN, teardownOnSignal } from "@cotal-ai/smoke-kit";

const S = "rdauth";
const EP = "manager";
const IID = "i".repeat(26);
const EPOCH = 2;
const RUN_A = "run-a";
const RUN_B = "run-b";
const TK_A = newTakeoverId();
const CHANNEL = "build";

let ok = 0, fail = 0;
const c = (n: string, v: boolean, extra?: unknown) => { if (v) { ok++; console.log(`  ✓ ${n}`); } else { fail++; console.log("  ✗ FAIL:", n, extra ?? ""); } };
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const denied = (e: unknown): boolean => /permissions? violation/i.test(String((e as Error)?.message));
const short = (e: unknown): string => `${(e as Error)?.name}: ${String((e as Error)?.message).slice(0, 110)}`;

const until = async (fn: () => Promise<boolean>, ms: number): Promise<boolean> => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await wait(50);
  }
  return false;
};

const PORT = await pickFreePort();
const SERVERS = `nats://127.0.0.1:${PORT}`;
const dir = mkdtempSync(join(tmpdir(), `${SMOKE_BROKER_TOKEN}rdauth-`));
const auth = await createSpaceAuth(S);
writeFileSync(join(dir, "server.conf"), serverConfig(auth, [auth], { transport: { kind: "plaintext" }, port: PORT, storeDir: join(dir, "js") }));
const broker = spawn("nats-server", ["-c", join(dir, "server.conf")], {
  stdio: "ignore", env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_"))),
});
teardownOnSignal(broker);
const conns: NatsConnection[] = [];
const done = () => {
  for (const nc of conns) { try { nc.close(); } catch { /* closing */ } }
  try { broker.kill("SIGKILL"); } catch { /* already gone */ }
  rmSync(dir, { recursive: true, force: true });
};
process.on("exit", done);

let up = false;
for (let i = 0; i < 60 && !up; i += 1) {
  up = await isReachable(SERVERS, { creds: await mintCreds(auth, newIdentity(), "probe") }).catch(() => false);
  if (!up) await wait(100);
}
if (!up) throw new Error(`nats-server did not come up on ${PORT}`);
await setupSpaceStreams({ servers: SERVERS, space: S, creds: await mintCreds(auth, newIdentity(), "provisioner") });

const open = async (creds: string): Promise<NatsConnection> => {
  const nc = await connect({ servers: SERVERS, ...standaloneConnectOpts({ creds, tls: false }), maxReconnectAttempts: 0 });
  conns.push(nc);
  return nc;
};
/** The admission a run's host enforces (SPEC 14.8): written once per run by a `run-admitter`
 *  pinned to that run, under the suite's channel as the whole ceiling. Idempotent per run so the
 *  successor hosts below read the same record. */
const admitted = new Set<string>();
const suiteCeiling = (runId: string): IssuedSubjectPermissions => {
  const caller = runDriverCaller(runId);
  return {
    publish: { allow: { mode: "patterns", patterns: [chatSubject(S, caller.owner, caller.actor, CHANNEL)] }, deny: [] },
    subscribe: { allow: { mode: "patterns", patterns: [chatSubject(S, "*", "*", CHANNEL)] }, deny: [] },
  };
};
const withAdmitter = async <T>(runId: string, fn: (kv: import("@nats-io/kv").KV) => Promise<T>): Promise<T> => {
  const nc = await open(await mintCreds(auth, newIdentity(), "run-admitter", { runAdmitter: { endpoint: EP, runId } }));
  try { return await fn(await new Kvm(nc).open(admissionBucket(S))); } finally { await nc.drain(); }
};
const admit = async (runId: string, ceiling: IssuedSubjectPermissions = suiteCeiling(runId), caller = runDriverCaller(runId)): Promise<void> => {
  if (admitted.has(runId)) return;
  admitted.add(runId);
  const admission: RunAdmission = {
    version: 1, space: S, endpoint: EP, runId, instanceId: IID, caller, ceiling,
    provenance: { kind: "operator", by: "run-driver-auth.smoke", reason: "suite admission" },
    admittedAt: Date.now(),
  };
  await withAdmitter(runId, (kv) => createRunAdmission(kv, admission));
};
const admissionOf = (planes: { jsm: Awaited<ReturnType<typeof jetstreamManager>> }, runId: string) => () => readRunAdmission(planes.jsm, S, EP, runId);

/** The same split the manager uses: raw driver connection plus host-only mediation. */
const driver = async (runId: string, takeoverId: string, epoch = EPOCH, holder = "manager", fencingToken = 1) => {
  const pin = { endpoint: EP, runId, takeoverId, instanceId: IID, epoch };
  await admit(runId);
  const nc = await open(await mintCreds(auth, newIdentity(), "run-driver", { runDriver: pin }));
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  const rawKv = await openRecordsBucket(nc, S);
  const hostNc = await open(await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: pin }));
  const hostPlanes = { nc: hostNc, js: jetstream(hostNc), jsm: await jetstreamManager(hostNc), kv: await openRecordsBucket(hostNc, S), space: S };
  const authority = createRunScopeAuthority(hostPlanes, runId, { holder, epoch, fencingToken, takeoverId });
  const handler = { ...createRunEffectHost(hostPlanes, {
    space: S, endpoint: EP, runId, caller: runDriverCaller(runId), instanceId: IID, epoch,
    holder: { id: holder, lifecycleUid: "u_rdauth" }, defaultCheckpointTimeout: "1h",
  }, authority, admissionOf(hostPlanes, runId)) };
  const kv = runRecordView(rawKv, createRunRecordHost(hostPlanes, EP, runId), S);
  return { nc, js, jsm, kv, rawKv, hostPlanes, handler };
};
const lease = (takeoverId: string, fencingToken: number) => ({ holder: "manager", epoch: EPOCH, fencingToken, takeoverId });

// The timer writer the delivery daemon hosts on a live mesh, on the daemon's own credential: the
// sleep below is a real schedule the broker fires, not a clock the suite advances.
{
  const nc = await open(await mintCreds(auth, newIdentity(), "delivery"));
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  await jsm.consumers.add(eptReqStreamName(S), timerWriterConsumerConfig(S, { ackWaitMs: 5_000 }));
  const writerC = await js.consumers.get(eptReqStreamName(S), timerWriterDurable(S));
  const wctx = await timerWriterContext(nc, S);
  void (async () => {
    for (;;) {
      if (nc.isClosed()) return;
      try {
        for await (const m of await writerC.fetch({ max_messages: 4, expires: 1_000 })) {
          await armCheckpointTimer(wctx, { subject: m.subject, headers: m.headers, data: m.data });
          m.ack();
        }
      } catch { return; }
    }
  })();
}

// An agent on the channel the program waits on, minted as `cotal spawn` would mint it.
const ann = newIdentity();
const annNc = await open(await mintCreds(auth, ann, "agent", { allowPublish: [CHANNEL], allowSubscribe: [CHANNEL], lifecycleUid: mintLifecycleUid() }));
const say = async (text: string, messageHeaders?: MsgHdrs) => {
  const msg: CotalMessage = {
    id: `m-${Date.now()}`, ts: Date.now(), space: S,
    from: { id: `${DEV_OWNER}.${ann.id}`, name: "ann" }, channel: CHANNEL, parts: [{ kind: "text", text }],
  };
  return await jetstream(annNc).publish(chatSubject(S, DEV_OWNER, ann.id, CHANNEL), new TextEncoder().encode(JSON.stringify(msg)),
    messageHeaders === undefined ? undefined : { headers: messageHeaders });
};

const PROGRAM = `
await sleep("1s", { name: "nap" });
const m = await wait(message(channel("${CHANNEL}")), { name: "heard", timeout: "30s" });
log("heard", m.from.name);
`;

try {
// ── 1) the reproduction: the profile the CLI used to drive as cannot drive at all ──────────────
{
  const nc = await open(await mintCreds(auth, newIdentity(), "admin"));
  const js = jetstream(nc);
  const jsm = await jetstreamManager(nc);
  const kv = await openRecordsBucket(nc, S);
  const handler = new MeshHandler(
    nc, kv, js, jsm,
    { space: S, endpoint: EP, runId: "run-admin", caller: runDriverCaller("run-admin"), instanceId: IID, epoch: EPOCH, holder: { id: "cli", lifecycleUid: "u_rdauth" }, defaultCheckpointTimeout: "1h" },
    new EpfSettleWatcher(jsm, S, 1_000),
    () => Date.now(),
  );
  const got = await withDeadline(
    startRun(js, jsm, { space: S, endpoint: EP, runId: "run-admin", source: "return 1", kv, lease: lease(newTakeoverId(), 1), handler })
      .then((o) => ({ o }), (e: unknown) => ({ e })),
    10_000, "the admin attempt");
  c("an `admin` credential cannot drive even `return 1`: the run record read is refused by the broker",
    got !== undefined && "e" in got && denied(got.e), got && ("e" in got ? short(got.e) : got.o));
  await nc.close();
}

// ── 2) the run-driver credential drives a program across every plane its rows name ───────────
const A = await driver(RUN_A, TK_A);
{
  let waitRequestId: string | undefined;
  const handler = {
    ...A.handler,
    wait(req: Parameters<typeof A.handler.wait>[0], ctx: Parameters<typeof A.handler.wait>[1]) {
      waitRequestId = ctx.requestId;
      return A.handler.wait(req, ctx);
    },
  };
  const driven = startRun(A.js, A.jsm, { space: S, endpoint: EP, runId: RUN_A, source: PROGRAM, kv: A.kv, lease: lease(TK_A, 1), handler });
  // Publish only after the wait's DeliverPolicy.New durable exists. A wall-clock delay races the
  // host's journal and admission reads: a slow but healthy host can create the durable after the
  // message, correctly exclude it as history, and wait the full program timeout.
  const waitReady = await until(async () => {
    if (waitRequestId === undefined) return false;
    try {
      await A.hostPlanes.jsm.consumers.info(`CHAT_${S}`, waitConsumerName(waitRequestId));
      return true;
    } catch (error) {
      if ((error as { code?: unknown })?.code === 10014) return false;
      throw error;
    }
  }, 10_000);
  c("the driven wait durable is observable before the test publishes its message", waitReady);
  if (!waitReady) throw new Error("the driven wait durable did not become observable");
  await say("the build is green");
  const out = await withDeadline(driven.then((o) => ({ o }), (e: unknown) => ({ e })), 30_000, "the driven run");
  const entries = out !== undefined && "o" in out && out.o.status === "completed" ? out.o.result.journal.entries() : [];
  const heard = entries.find((e) => e.kind === "wait" && e.state === "settled");
  const slept = entries.find((e) => e.kind === "sleep" && e.state === "settled");
  c("a narrow driver completes the program through host-mediated sleep and channel wait",
    out !== undefined && "o" in out && out.o.status === "completed" && slept !== undefined
      && (heard?.result as CotalMessage | undefined)?.from?.name === "ann",
    out && ("e" in out ? short(out.e) : JSON.stringify({ status: out.o.status, kinds: entries.map((e) => `${e.kind}:${e.state}`) })));
  const program = await readRunProgram(A.kv, EP, RUN_A);
  c("and the program record was pinned beside the run record, verbatim", program?.source === PROGRAM, program);
  console.log("• 2 — the profile drove a program end to end");
}

// ── 3) enumeration is a consumer-free walk, because the profile has no consumer verb here ────
{
  const operatorNc = await open(await mintCreds(auth, newIdentity(), "run-operator", { runOperator: { endpoint: EP, takeoverId: newTakeoverId() } }));
  const operatorKv = await openRecordsBucket(operatorNc, S);
  const specs = await walkKvEntries(operatorKv, "run.*.*.spec").then((es) => es.map((e) => e.key), (e: unknown) => short(e));
  c("the operator `ps` walk lists the run over its STREAM.MSG.GET row",
    Array.isArray(specs) && specs.length === 1 && specs[0] === `run.${EP}.${RUN_A}.spec`, specs);
  const scan = await liveKvEntries(operatorKv, "run.>").then(() => "allowed", (e: unknown) => (denied(e) ? "denied" : short(e)));
  c("the consumer-backed pass is REFUSED on the same handle: the walk is the read, not a shortcut past a grant",
    scan === "denied", scan);
  const bare = await A.jsm.consumers.add(recordsKvStreamName(S), { filter_subject: `$KV.cotal_records_${S}.>` })
    .then(() => "allowed", (e: unknown) => (denied(e) ? "denied" : short(e)));
  c("nor may it create any consumer on the records store, named or bare", bare === "denied", bare);
}

// ── 4) one run, one takeover attempt, one set of timer coordinates ──────────────────────────
{
  const specB = await A.rawKv.put(`run.${EP}.${RUN_B}.spec`, new TextEncoder().encode("{}"), { previousSeq: 0 })
    .then(() => "allowed", (e: unknown) => denied(e) ? "denied" : short(e));
  c("run A's credential cannot write run B's record", specB === "denied", specB);
  const otherTk = await replayRunJournal(A.js, A.jsm, S, RUN_A, newTakeoverId())
    .then(() => "allowed", (e: unknown) => (denied(e) ? "denied" : short(e)));
  c("a second takeover attempt is a second credential: this one is refused a replay durable it was not minted for", otherTk === "denied", otherTk);
  const laterEpoch = await A.hostPlanes.js.publish(eptSubject(S, EP, IID, EPOCH + 1, "cnRlc3Rfc2xlZXBfdG9rZW5fMDAwMQ", "schedule"), new TextEncoder().encode(JSON.stringify({
    v: 1, timerId: "cnRlc3Rfc2xlZXBfdG9rZW5fMDAwMQ", generation: 1, deadline: Date.now() + 60_000,
  })))
    .then(() => "allowed", (e: unknown) => (denied(e) ? "denied" : short(e)));
  c("a schedule request under any other epoch is refused: the timer coordinates are this attempt's own", laterEpoch === "denied", laterEpoch);
  const chat = await A.js.publish(chatSubject(S, DEV_OWNER, "wf", CHANNEL), new Uint8Array(0))
    .then(() => "allowed", (e: unknown) => (denied(e) ? "denied" : short(e)));
  c("the driver cannot speak on a channel: agents speak, the run only listens", chat === "denied", chat);
  const wfj = await A.jsm.streams.getMessage(wfjStreamName(S), { last_by_subj: wfjSubject(S, RUN_A) })
    .then(() => "allowed", (e: unknown) => (denied(e) ? "denied" : short(e)));
  c("and it holds no read of the journal stream at large, only its own filtered replay durable", wfj === "denied", wfj);
}

// ── 5) a takeover is minted for its own attempt and resumes the same run ────────────────────
{
  const TK_2 = newTakeoverId();
  const B = await driver(RUN_A, TK_2);
  const replay = await replayRunJournal(B.js, B.jsm, S, RUN_A, TK_2).then((r) => r.records.length, (e: unknown) => short(e));
  c("a credential minted for the next takeover attempt replays run A's journal through its own durable",
    typeof replay === "number" && replay > 2, replay);
  const program = await readRunProgram(B.kv, EP, RUN_A);
  c("and reads the recorded program back, so a resume needs no file handed to it", program?.source === PROGRAM, program?.source?.slice(0, 40));
}

// The wait mediator reads the real pending journal before each operation.
{
  const runId = "run-host-controls";
  const takeover = newTakeoverId();
  const H = await driver(runId, takeover);
  const authority = createRunScopeAuthority(H.hostPlanes, runId, lease(takeover, 1));
  const host = createRunWaitHost(H.hostPlanes, authority, admissionOf(H.hostPlanes, runId));
  const refused = async (action: () => Promise<unknown>) => action().then(() => false, (e) => e instanceof RunScopeDenied);
  H.handler.wait = async (_req, ctx) => {
    await ctx.bind({ waitChannel: CHANNEL });
    await host.open(ctx.requestId, CHANNEL);
    c("the host refuses a wait request absent from its own pending journal",
      await refused(() => host.open("foreign-request", CHANNEL)));
    c("the host refuses a channel different from the recorded wait channel",
      await refused(() => host.open(ctx.requestId, "private")));
    const marked = headers();
    marked.set("Nats-Time-Stamp", new Date().toISOString());
    const prior = await say("marked wait fixture", marked);
    await say("mediated answer");
    const messages = await host.fetch(ctx.requestId);
    c("the host fetch returns a real message and an opaque receipt", messages.length === 1, messages.length);
    const message = messages[0]!;
    c("the mediated wait exposes only the fresh post", message.sequence !== prior.seq
      && new TextDecoder().decode(message.data).includes("mediated answer"));
    c("the host refuses a sequence before the wait has bound its match",
      await refused(() => host.messageAt(ctx.requestId, message.sequence)));
    await ctx.bind({ waitChannel: CHANNEL, chatSeq: prior.seq });
    const stale = await host.messageAt(ctx.requestId, prior.seq).then(() => "allowed", (error: Error) => error.message);
    c("the host refuses a previously recorded marked match and explains how to restart",
      stale.includes("Start a new run and have the sender post a fresh message."), stale);
    await ctx.bind({ waitChannel: CHANNEL, chatSeq: message.sequence });
    const saved = await host.messageAt(ctx.requestId, message.sequence);
    c("the host rereads the bound message without exposing a stream reader",
      Buffer.from(saved!).equals(Buffer.from(message.data)));
    const fake = JSON.parse(JSON.stringify(message.receipt));
    const forged = await host.ack(ctx.requestId, fake).then(() => "allowed", (e: Error) => e.message);
    c("a serialized copy of a receipt cannot acknowledge a delivery", forged.includes("no live delivery"), forged);
    await host.ack(ctx.requestId, message.receipt);
    await H.hostPlanes.nc.flush();
    const pending = (await H.hostPlanes.jsm.consumers.info(`CHAT_${S}`, `wfw_${ctx.requestId}`)).num_ack_pending;
    c("the live receipt commits the broker acknowledgement", pending === 0, pending);
    const duplicate = await host.ack(ctx.requestId, message.receipt).then(() => "allowed", (e: Error) => e.message);
    c("a receipt can acknowledge only once", duplicate.includes("no live delivery"), duplicate);
    await host.close(ctx.requestId);
    return JSON.parse(new TextDecoder().decode(message.data));
  };
  const source = `await wait(message(channel("${CHANNEL}")), { name: "mediated" });`;
  const out = await startRun(H.js, H.jsm, {
    space: S, endpoint: EP, runId, source,
    kv: runRecordView(H.kv, createRunRecordHost(H.hostPlanes, EP, runId), S),
    lease: lease(takeover, 1), handler: H.handler,
  });
  c("a workflow completes through the typed wait host", out.status === "completed", out.status);
  if (out.status !== "completed") throw new Error("the mediated wait control did not complete");
  const waited = out.result.journal.entries().find((entry) => entry.kind === "wait")!;
  c("a settled wait cannot be opened again through the host",
    await refused(() => host.open(waited.requestId!, CHANNEL)));
  c("the host derives an empty rearm set after the wait settles", (await authority.rearmTokens()).length === 0);
  const nextTakeover = newTakeoverId();
  const successor = await driver(runId, nextTakeover, EPOCH + 1, "successor", 2);
  const nextLease = { holder: "successor", epoch: EPOCH + 1, fencingToken: 2, takeoverId: nextTakeover };
  const resumed = await driveRun(successor.js, successor.jsm, {
    space: S, endpoint: EP, runId, source,
    kv: runRecordView(successor.kv, createRunRecordHost(successor.hostPlanes, EP, runId), S),
    lease: nextLease, handler: successor.handler,
  });
  c("a fresh driver activates the recorded run at the next epoch", resumed.status === "completed", resumed.status);
  const oldHost = await host.messageAt(waited.requestId!, waited.external!.chatSeq as number)
    .then(() => "allowed", (e: Error) => e.message);
  c("the previous host refuses operations after the next activation", oldHost.includes("superseded host"), oldHost);
  const nextAuthority = createRunScopeAuthority(successor.hostPlanes, runId, nextLease);
  const nextHost = createRunWaitHost(successor.hostPlanes, nextAuthority, admissionOf(successor.hostPlanes, runId));
  const recovered = await nextHost.messageAt(waited.requestId!, waited.external!.chatSeq as number);
  c("the current host can recover the same recorded match", (recovered?.length ?? 0) > 0);

  // SPEC 14.8: the admitted ceiling, not the mediator's own reach, is what a wait may read.
  const admitDenied = async (action: () => Promise<unknown>) => action().then(() => "allowed", (e) => e instanceof RunAdmissionDenied ? "denied" : short(e));
  const narrow = "run-admitted-none";
  const narrowTakeover = newTakeoverId();
  await admit(narrow, { publish: { allow: { mode: "none" }, deny: [] }, subscribe: { allow: { mode: "none" }, deny: [] } });
  const N = await driver(narrow, narrowTakeover);
  const narrowHost = createRunWaitHost(N.hostPlanes, createRunScopeAuthority(N.hostPlanes, narrow, lease(narrowTakeover, 1)), admissionOf(N.hostPlanes, narrow));
  let narrowOpen = "", narrowFetch = "";
  N.handler.wait = async (_req, ctx) => {
    await ctx.bind({ waitChannel: CHANNEL });
    narrowOpen = await admitDenied(() => narrowHost.open(ctx.requestId, CHANNEL));
    narrowFetch = await admitDenied(() => narrowHost.fetch(ctx.requestId));
    return null;
  };
  await startRun(N.js, N.jsm, {
    space: S, endpoint: EP, runId: narrow, source,
    kv: runRecordView(N.kv, createRunRecordHost(N.hostPlanes, EP, narrow), S),
    lease: lease(narrowTakeover, 1), handler: N.handler,
  });
  c("a run admitted with an explicit `none` ceiling cannot open a wait on any channel, though the mediator itself could", narrowOpen === "denied", narrowOpen);
  c("nor fetch from it", narrowFetch === "denied", narrowFetch);
  const denyWins = "run-admitted-deny";
  const denyTakeover = newTakeoverId();
  await admit(denyWins, { ...suiteCeiling(denyWins), subscribe: { allow: { mode: "all" }, deny: [chatSubject(S, "*", "*", CHANNEL)] } });
  const D = await driver(denyWins, denyTakeover);
  const denyHost = createRunWaitHost(D.hostPlanes, createRunScopeAuthority(D.hostPlanes, denyWins, lease(denyTakeover, 1)), admissionOf(D.hostPlanes, denyWins));
  let denied = "";
  D.handler.wait = async (_req, ctx) => {
    await ctx.bind({ waitChannel: CHANNEL });
    denied = await admitDenied(() => denyHost.open(ctx.requestId, CHANNEL));
    return null;
  };
  await startRun(D.js, D.jsm, {
    space: S, endpoint: EP, runId: denyWins, source,
    kv: runRecordView(D.kv, createRunRecordHost(D.hostPlanes, EP, denyWins), S),
    lease: lease(denyTakeover, 1), handler: D.handler,
  });
  c("a deny row on the admitted ceiling wins over an unrestricted allow", denied === "denied", denied);
  const unadmitted = "run-never-admitted";
  const unTakeover = newTakeoverId();
  admitted.add(unadmitted); // the driver helper must NOT write one
  const U = await driver(unadmitted, unTakeover);
  const unHost = createRunWaitHost(U.hostPlanes, createRunScopeAuthority(U.hostPlanes, unadmitted, lease(unTakeover, 1)), admissionOf(U.hostPlanes, unadmitted));
  let missing = "";
  U.handler.wait = async (_req, ctx) => {
    await ctx.bind({ waitChannel: CHANNEL });
    missing = await unHost.open(ctx.requestId, CHANNEL).then(() => "allowed", (e) => (e as { code?: string }).code === "permission-denied" ? "denied" : short(e));
    return null;
  };
  await startRun(U.js, U.jsm, {
    space: S, endpoint: EP, runId: unadmitted, source,
    kv: runRecordView(U.kv, createRunRecordHost(U.hostPlanes, EP, unadmitted), S),
    lease: lease(unTakeover, 1), handler: U.handler,
  });
  c("a run with no admission record is refused at its first channel effect, never served under the host's scope", missing === "denied", missing);
  // Revocation lands within one poll: the wait is open and fetching, the record is revoked
  // under the admitter, and the next fetch refuses while the recovered match stays unreadable.
  const revokable = "run-revoked-midwait";
  const revTakeover = newTakeoverId();
  const R = await driver(revokable, revTakeover);
  const revHost = createRunWaitHost(R.hostPlanes, createRunScopeAuthority(R.hostPlanes, revokable, lease(revTakeover, 1)), admissionOf(R.hostPlanes, revokable));
  let before = 0, after = "", recoveredAfter = "";
  R.handler.wait = async (_req, ctx) => {
    await ctx.bind({ waitChannel: CHANNEL });
    await revHost.open(ctx.requestId, CHANNEL);
    await say("before revocation");
    const first = await revHost.fetch(ctx.requestId);
    before = first.length;
    await ctx.bind({ waitChannel: CHANNEL, chatSeq: first[0]!.sequence });
    await withAdmitter(revokable, (kv) => revokeRunAdmission(kv, EP, { version: 1, runId: revokable, reason: "suite revoke", by: "operator", revokedAt: Date.now() }));
    after = await revHost.fetch(ctx.requestId).then(() => "allowed", (e) => (e as { code?: string }).code === "permission-denied" ? "revoked" : short(e));
    recoveredAfter = await revHost.messageAt(ctx.requestId, first[0]!.sequence).then(() => "allowed", (e) => (e as { code?: string }).code === "permission-denied" ? "revoked" : short(e));
    await revHost.close(ctx.requestId);
    return null;
  };
  await startRun(R.js, R.jsm, {
    space: S, endpoint: EP, runId: revokable, source,
    kv: runRecordView(R.kv, createRunRecordHost(R.hostPlanes, EP, revokable), S),
    lease: lease(revTakeover, 1), handler: R.handler,
  });
  c("a wait fetches under its admission before revocation", before === 1, before);
  c("a revocation written under the admitter refuses the next fetch of an open wait", after === "revoked", after);
  c("and the already-matched message is no longer readable once revoked", recoveredAfter === "revoked", recoveredAfter);
  const twice = await withAdmitter(revokable, (kv) => revokeRunAdmission(kv, EP, { version: 1, runId: revokable, reason: "again", by: "operator", revokedAt: Date.now() })).then(() => "ok", short);
  c("revocation is idempotent: a second revoke is not an error and does not rewrite the first", twice === "ok" && (await readRunAdmission(R.hostPlanes.jsm, S, EP, revokable)).revoked?.reason === "suite revoke", twice);
  const reAdmit = await withAdmitter(revokable, (kv) => createRunAdmission(kv, { version: 1, space: S, endpoint: EP, runId: revokable, instanceId: IID, caller: runDriverCaller(revokable), ceiling: suiteCeiling(revokable), provenance: { kind: "operator", by: "x", reason: "widen" }, admittedAt: Date.now() })).then(() => "written", (e) => (e as { code?: string }).code ?? short(e));
  c("an admission is immutable: a second record for the same run is a conflict, never a replacement", reAdmit === "conflict", reAdmit);
  // The marker read is the linearization point before any channel bytes are returned (SPEC 14.8).
  // A fetch already parked in the broker's long poll when the marker is written must not hand the
  // run a message posted after it.
  const inflight = "run-revoked-inflight";
  const inTakeover = newTakeoverId();
  const I = await driver(inflight, inTakeover);
  // The ordering witness: each admission read the host makes, in order. The open and the read
  // before the poll must find the run admitted, and the refusal must come from a third read, the
  // one after the poll returned a message; a slow run refused by its pre-poll read proves nothing.
  const inReads: string[] = [];
  const witnessed = () => { const read = admissionOf(I.hostPlanes, inflight); return async () => {
    const view = await read();
    inReads.push(view.revoked === undefined ? "admitted" : "revoked");
    return view;
  }; };
  const inHost = createRunWaitHost(I.hostPlanes, createRunScopeAuthority(I.hostPlanes, inflight, lease(inTakeover, 1)), witnessed());
  let inflightOutcome = "";
  I.handler.wait = async (_req, ctx) => {
    await ctx.bind({ waitChannel: CHANNEL });
    await inHost.open(ctx.requestId, CHANNEL);
    const parked = inHost.fetch(ctx.requestId);
    await wait(500);
    await withAdmitter(inflight, (kv) => revokeRunAdmission(kv, EP, { version: 1, runId: inflight, reason: "suite revoke in flight", by: "operator", revokedAt: Date.now() }));
    await say("posted after the marker");
    inflightOutcome = await parked.then((got) => got.length === 0 ? "nothing" : `returned ${got.length} message(s)`,
      (e) => (e as { code?: string }).code === "permission-denied" ? "revoked" : short(e));
    await inHost.close(ctx.requestId);
    return null;
  };
  await startRun(I.js, I.jsm, {
    space: S, endpoint: EP, runId: inflight, source,
    kv: runRecordView(I.kv, createRunRecordHost(I.hostPlanes, EP, inflight), S),
    lease: lease(inTakeover, 1), handler: I.handler,
  });
  c("a wait in flight at the marker returns no bytes posted after it",
    inflightOutcome === "revoked" && inReads.join(",") === "admitted,admitted,revoked", { inflightOutcome, inReads });
  // The read after the poll refuses on its own failure too: an admission store that answers the
  // open and the pre-poll read and then cannot be read hands the run nothing the poll brought.
  const unreadable = "run-unreadable-after-poll";
  const urTakeover = newTakeoverId();
  const UR = await driver(unreadable, urTakeover);
  let admissionReads = 0;
  const failThird = () => { const read = admissionOf(UR.hostPlanes, unreadable); return async () => {
    if (++admissionReads >= 3) throw new Error("admission store unreadable");
    return await read();
  }; };
  const urHost = createRunWaitHost(UR.hostPlanes, createRunScopeAuthority(UR.hostPlanes, unreadable, lease(urTakeover, 1)), failThird());
  let unreadableOutcome = "";
  UR.handler.wait = async (_req, ctx) => {
    await ctx.bind({ waitChannel: CHANNEL });
    await urHost.open(ctx.requestId, CHANNEL);
    const parked = urHost.fetch(ctx.requestId);
    await wait(500);
    await say("posted while the store is unreadable");
    unreadableOutcome = await parked.then((got) => `returned ${got.length} message(s)`, (e) => (e as Error).message.includes("unreadable") ? "refused" : short(e));
    await urHost.close(ctx.requestId);
    return null;
  };
  await startRun(UR.js, UR.jsm, {
    space: S, endpoint: EP, runId: unreadable, source,
    kv: runRecordView(UR.kv, createRunRecordHost(UR.hostPlanes, EP, unreadable), S),
    lease: lease(urTakeover, 1), handler: UR.handler,
  });
  c("an admission that cannot be read after the poll refuses the fetch and returns none of its bytes", unreadableOutcome === "refused" && admissionReads === 3, { unreadableOutcome, admissionReads });

  const vault = new WaitReceipts();
  let acknowledgements = 0;
  const receipt = vault.issue("first", () => { acknowledgements++; });
  const wrongWait = await vault.ack("second", receipt).then(() => "allowed", (e: Error) => e.message);
  c("a live receipt is bound to the wait that fetched it", wrongWait.includes("no live delivery") && acknowledgements === 0, wrongWait);
  await vault.ack("first", receipt);
  c("a wrong-wait refusal does not consume the rightful receipt", acknowledgements === 1, acknowledgements);
  const closed = vault.issue("first", () => { acknowledgements++; });
  vault.close("first");
  const afterClose = await vault.ack("first", closed).then(() => "allowed", (e: Error) => e.message);
  c("closing a wait invalidates its remaining receipts", afterClose.includes("no live delivery") && acknowledgements === 1, afterClose);
}

// A real race leaves a settled loser under a parent cancellation obligation.
{
  const runId = "run-cleanup-controls";
  const takeover = newTakeoverId();
  const H = await driver(runId, takeover);
  const authority = createRunScopeAuthority(H.hostPlanes, runId, lease(takeover, 1));
  const pauses = createRunPauseHost(H.hostPlanes, {
    endpoint: EP, instanceId: IID, epoch: EPOCH, holder: { id: "manager", lifecycleUid: "u_rdauth" },
  }, authority);
  let fired = 0;
  const kept: boolean[] = [];
  H.handler.sleep = async (req, ctx) => {
    const armed = Date.now() + parseDuration(req.duration);
    await pauses.arm(ctx.requestId, armed);
    await pauses.arm(ctx.requestId, armed + 60_000);
    kept.push(await pauses.readDeadline(ctx.requestId) === armed);
    if (req.duration === "30s") {
      await pauses.heartbeat(ctx.requestId, armed + 5_000);
      kept.push(await pauses.readDeadline(ctx.requestId) === armed + 5_000);
    }
    for (;;) {
      if (ctx.signal.cancelled) {
        await pauses.claim(ctx.requestId);
        throw new Cancelled(ctx.signal.reason ?? "cancelled");
      }
      if (await pauses.takeFire(ctx.requestId)) fired++;
      if (await pauses.readSettle(ctx.requestId)) return null;
      await wait(250);
    }
  };
  const discharge = H.handler.discharge.bind(H.handler);
  let observed = false;
  H.handler.discharge = async (entries, by) => {
    const owed = await authority.cleanupEntries();
    const loser = owed.find((entry) => entry.kind === "sleep" && entry.state === "settled");
    c("a settled race parent authorizes cleanup of its settled losing sleep", loser !== undefined, owed.map((e) => `${e.kind}:${e.state}`));
    if (loser?.requestId === undefined) throw new Error("the race did not produce the settled cleanup control");
    observed = true;
    const claim = await authority.pause(loser.requestId, "claim");
    c("claim is authorized by the parent's outstanding cancellation", claim.requestId === loser.requestId);
    await pauses.claim(loser.requestId);
    const mint = await authority.pause(loser.requestId, "mint").then(() => "allowed", (e) => e instanceof RunScopeDenied ? "denied" : short(e));
    c("cancellation cleanup cannot authorize another mint", mint === "denied", mint);
    c("adoption's rearm set excludes cancelled loser tokens", !(await authority.rearmTokens()).includes(loser.requestId));
    await discharge(entries, by);
  };
  const source = `await race({
    fast: async () => { await sleep("1s", { name: "fast" }); },
    slow: async () => { await sleep("30s", { name: "slow" }); }
  }, { name: "choose" });`;
  const out = await startRun(H.js, H.jsm, { space: S, endpoint: EP, runId, source, kv: H.kv, lease: lease(takeover, 1), handler: H.handler });
  c("the race completes through the checked cleanup path", observed && out.status === "completed", out.status);
  c("the typed pause host handles a real broker timer fire", fired > 0, fired);
  c("a pause names the end it was first armed with, and a later one once it was extended", kept.length === 3 && kept.every(Boolean), kept);
  c("recording issued=true removes the cleanup authority", (await authority.cleanupEntries()).length === 0);
  const foreignPause = await pauses.arm("foreign-token", Date.now() + 30_000)
    .then(() => "allowed", (e) => e instanceof RunScopeDenied ? "denied" : short(e));
  c("the pause host refuses a token absent from its own journal", foreignPause === "denied", foreignPause);
}

// Fork history belongs to the child without granting it the parent's live pause authority.
{
  const parentId = "run-fork-parent";
  const parentTakeover = newTakeoverId();
  const parent = await driver(parentId, parentTakeover);
  const source = 'await sleep("1s", { name: "before" }); await sleep("1s", { name: "after" });';
  // A real version-1 parent, the historical engine the fork planner and hosted resume serve.
  // Version-2 planning currently refuses before the copy; it is a separate compatibility defect.
  const pins = resolvePins({ runId: parentId }, Date.now(), "1");
  const parentAppender = await activateRun(parent.js, parent.jsm, {
    space: S, runId: parentId, holder: "manager", fencingToken: 1, epoch: EPOCH,
    takeoverId: parentTakeover, at: Date.now(), expect: "new",
  });
  const journal = new Journal({ run: parentId, store: new RunJournalStore(parentAppender) });
  const trusted = parent.hostPlanes;
  const handler = new MeshHandler(trusted.nc, trusted.kv, trusted.js, trusted.jsm, {
    space: S, endpoint: EP, runId: parentId, caller: runDriverCaller(parentId), instanceId: IID, epoch: EPOCH,
    holder: { id: "manager", lifecycleUid: "u_rdauth" }, defaultCheckpointTimeout: "1h",
  }, new EpfSettleWatcher(trusted.jsm, S));
  await createRunSpec(parent.kv, EP, parentId, { pins, createdAt: pins.startedAt });
  await recordRunProgram(parent.kv, EP, { v: 1, run: parentId, source, at: pins.startedAt });
  const completed = await runProgram(source, { runId: parentId, pins, journal, handler });
  const parentRecord = await readRunRecord(parent.kv, EP, parentId);
  const childId = "run-fork-child";
  const childTakeover = newTakeoverId();
  const child = await driver(childId, childTakeover, EPOCH + 1, "fork-child", 2);
  const plan = await planFork({
    parent: parentId, child: childId, source, fromStepKey: "/sleep:after#0",
    entries: completed.journal.entries(), pins: parentRecord!.spec.value.pins as never,
    actor: "fork-control", now: Date.now,
  });
  c("the real parent produces an admissible settled fork prefix", plan.admissible && plan.cut.length === 1, plan.refusals);
  const appender = await activateRun(child.js, child.jsm, {
    space: S, runId: childId, holder: "fork-copy", fencingToken: 1, epoch: EPOCH,
    takeoverId: childTakeover, at: Date.now(), expect: "new",
  });
  await commitFork(child.kv, EP, plan, new RunJournalStore(appender));
  const childLease = { holder: "fork-child", epoch: EPOCH + 1, fencingToken: 2, takeoverId: childTakeover };
  const resumed = await driveRun(child.js, child.jsm, {
    space: S, endpoint: EP, runId: childId, source, kv: child.kv, lease: childLease, handler: child.handler,
  }).then((out) => ({ out }), (error: Error) => ({ error: error.message }));
  c("a forked child resumes through the host with its inherited settled prefix",
    "out" in resumed && resumed.out.status === "completed", resumed);
  const authority = createRunScopeAuthority(child.hostPlanes, childId, childLease);
  const inherited = plan.cut[0]!.requestId!;
  const readParent = await authority.pause(inherited, "read").then(() => "allowed", (error) => error instanceof RunScopeDenied ? "denied" : short(error));
  c("an inherited settled token cannot read the parent's live checkpoint plane", readParent === "denied", readParent);
}

// A settled wait does not leave its fire pump running: the drive returns with the pump drained
// (#1460). The pump's `takeFire` is a journal replay under the drive's takeover id — the same
// durable a successor authority for the run and lease reads through — and `settleOnce` used to
// flip `wait.over` and return without awaiting the pump's in-flight fire. The reproduction is
// deterministic here because the suite owns the pump's queue position: the pause host is wrapped
// so the pump's NEXT `takeFire` is parked after being called (a busy broker holds the replay in
// exactly that state, and every mediated read joins one process-wide replay queue), and the
// pause is settled from OUTSIDE the drive by presenting the arming holder's claim on the raw
// plane. At base, `startRun` resolved with the parked fire still in flight and the pump's replay
// consumer opened under the drive's takeover id only after the drive had returned; a second
// authority under that takeover then hits `RunJournalReplayRaced` about a driver that does not
// exist. ROUNDS keep the cell honest against a fix that drains only most of the time.
{
  console.log("• the settle pump drains before the drive returns (#1460)");
  const ROUNDS = 5;
  let drainedLate = 0, settledFactReturned = 0;
  for (let round = 1; round <= ROUNDS; round += 1) {
    const runId = `run-pump-drain-${round}`;
    const takeoverId = `pump${round}`;
    const L = { holder: "manager", epoch: EPOCH, fencingToken: 1, takeoverId };
    await admit(runId);
    const pin = { endpoint: EP, runId, takeoverId, instanceId: IID, epoch: EPOCH };
    const hostNc = await open(await mintCreds(auth, newIdentity(), "run-mediator", { runMediator: pin }));
    const hostPlanes = { nc: hostNc, js: jetstream(hostNc), jsm: await jetstreamManager(hostNc), kv: await openRecordsBucket(hostNc, S), space: S };
    const drvNc = await open(await mintCreds(auth, newIdentity(), "run-driver", { runDriver: pin }));
    const drvJs = jetstream(drvNc);
    const drvJsm = await jetstreamManager(drvNc);
    const authority = createRunScopeAuthority(hostPlanes, runId, L);
    const inner = createRunPauseHost(hostPlanes, { endpoint: EP, instanceId: IID, epoch: EPOCH, holder: { id: "manager", lifecycleUid: "u_rdauth" } }, authority);
    // The park: the pump's NEXT takeFire is called and held before its journal replay opens.
    const park = { armed: false, release: null as (() => void) | null, started: 0, settled: 0 };
    const release = () => { park.armed = false; if (park.release) { park.release(); park.release = null; } };
    const pauses = {
      ...inner,
      async takeFire(token: string): Promise<boolean> {
        park.started += 1;
        if (park.armed) await new Promise<void>((r) => { park.release = r; });
        try { return await inner.takeFire(token); } finally { park.settled += 1; }
      },
    };
    const waits = createRunWaitHost(hostPlanes, authority, admissionOf(hostPlanes, runId));
    // A 50ms observing poll: the settle fact is written while the pump's fire is parked, so the
    // next poll observes it and the race decides — against a pump whose fire is still in flight.
    const watcher = new EpfSettleWatcher((ref) => inner.readSettle(ref.token), 50);
    const handler = new MeshHandler(hostPlanes.nc, hostPlanes.kv, hostPlanes.js, hostPlanes.jsm, {
      space: S, endpoint: EP, runId, caller: runDriverCaller(runId), instanceId: IID, epoch: EPOCH,
      holder: { id: "manager", lifecycleUid: "u_rdauth" }, defaultCheckpointTimeout: "1h",
    }, watcher, () => Date.now(), { pauses, waits, authority, admission: admissionOf(hostPlanes, runId) });
    const driven = startRun(drvJs, drvJsm, {
      space: S, endpoint: EP, runId,
      source: 'await sleep("10m", { name: "nap" });',
      kv: runRecordView(await openRecordsBucket(drvNc, S), createRunRecordHost(hostPlanes, EP, runId), S),
      lease: L, handler,
    }).then((o) => ({ o }), (e: unknown) => ({ e }));

    // The pending sleep's token, read the way a successor authority would read it: through the
    // mediator's replay rows, under the drive's own takeover id (the driver credential holds no
    // replay durable but its own).
    let token: string | undefined;
    let lastProbe: unknown = "none";
    for (let i = 0; i < 500 && token === undefined; i += 1) {
      token = await replayRunJournal(hostPlanes.js, hostPlanes.jsm, S, runId, L.takeoverId)
        .then((r) => {
          lastProbe = `records=${r.records.length}`;
          const e = r.records.flatMap(({ record }) => record.kind === "step" ? [record.entry as { kind?: string; state?: string; requestId?: string }] : [])
            .find((x) => x.kind === "sleep" && x.state === "pending");
          return e?.requestId;
        }, (e) => { lastProbe = short(e); return undefined; });
      if (token === undefined) await wait(40);
    }
    if (token === undefined) {
      console.log("  pump-drain journal probe:", lastProbe, "park:", park.started, park.settled);
      driven.then((r) => console.log("  pump-drain drive finished early:", "o" in r ? r.o.status : short(r.e)), () => {});
      await wait(200);
      throw new Error("the pump-drain run never reached its sleep");
    }
    for (let i = 0; i < 200 && (await readCheckpointStatus(hostPlanes.kv, { endpoint: EP, token })) === undefined; i += 1) await wait(20);
    park.armed = true;
    for (let i = 0; i < 1_000 && park.release === null; i += 1) await wait(5);
    // The settle arrives from outside the drive: the arming holder's claim, on the raw plane.
    const spec = await readCheckpointSpec(hostPlanes.kv, { endpoint: EP, token });
    await resumeCheckpoint(hostPlanes.kv, hostPlanes.js, hostPlanes.jsm, S, { ref: { endpoint: EP, token }, presenter: spec!.holder, now: Date.now() });

    // The defect window: the settle fact is written and the pump's fire is parked mid-flight, so a
    // drive that resolves in this window resolved while its fire was still in flight. At base the
    // drive returns as soon as the settle is observed (the race), leaving the fire in the air; the
    // fix holds the return until the pump drains, so the drive cannot resolve here at all.
    let early: Awaited<typeof driven> | undefined;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 300);
      driven.then((out) => { clearTimeout(timer); early = out; resolve(); });
    });
    if (early !== undefined && "o" in early && early.o.status === "completed" && park.started - park.settled > 0) drainedLate += 1;

    // Release the park and let the drive end: the fire lands, `wait.over` ends the pump, and only
    // then may the drive return.
    release();
    const out = await withDeadline(driven, 10_000, `the pump-drain run ${round}`);
    if (out !== undefined && "o" in out && out.o.status === "completed" && park.started - park.settled > 0) drainedLate += 1;
    // The settled entry says the settle FACT returned to the program, not a cancellation: the
    // settle won the race while its pump fire was mid-flight.
    const settled = out !== undefined && "o" in out && out.o.status === "completed"
      ? out.o.result.journal.entries().find((e) => e.kind === "sleep" && e.state === "settled")
      : undefined;
    if (settled !== undefined) settledFactReturned += 1;
    await hostNc.close(); await drvNc.close();
  }
  c("a settled wait returns with its fire pump drained: no takeFire in flight when the drive resolves (#1460)",
    drainedLate === 0, `drainedLate=${drainedLate}/${ROUNDS}`);
  c("and the settle fact still won the race while the pump's fire was mid-flight",
    settledFactReturned === ROUNDS, `settledFactReturned=${settledFactReturned}/${ROUNDS}`);
}

// A valid own-run step must not turn a forged bound plan into foreign registry authority.
{
  const runId = "run-conclave-forgery";
  const takeover = newTakeoverId();
  const H = await driver(runId, takeover);
  const channels = await openChannelRegistry(H.hostPlanes.nc, S);
  const foreign = "existing-room";
  const value = new TextEncoder().encode(JSON.stringify({ description: "leave this room unchanged" }));
  await channels.put(foreign, value);
  const openConclave = H.handler.openConclave;
  let bound = false;
  let refusal = "";
  H.handler.openConclave = async (req, ctx) => {
    await ctx.bind({ channel: foreign, registered: true, members: [] });
    bound = true;
    try { return await openConclave(req, ctx); }
    catch (error) { refusal = (error as Error).message; throw error; }
  };
  await startRun(H.js, H.jsm, {
    space: S, endpoint: EP, runId,
    source: 'try { await conclave([], async (room) => { log("room", room.channel); }, { name: "room" }); } catch (e) { log("rejected", true); }',
    kv: H.kv, lease: lease(takeover, 1), handler: H.handler,
  });
  c("the forged conclave plan was written through a live step binding", bound);
  c("the host rejects forged ownership of an existing channel", refusal.includes("recorded conclave"), refusal);
  const after = await channels.get(foreign);
  c("a forged conclave plan leaves the existing channel unchanged",
    after?.operation === "PUT" && Buffer.from(after.value).equals(Buffer.from(value)), after?.operation);
}

// The ceiling a hosted run is admitted under is the STARTING CALLER's: an agent credential's
// publish rows name the agent's own triple (`chat.<owner>.<agent>.<channel>`), and the manager
// admits the run with that caller and that ceiling verbatim. The handler runs as the run-driver
// principal, which holds no chat row at all, so a conclave check against the driver's triple
// would deny every room the caller may in fact hold. The suite's other admissions are driver-
// shaped, which is why this hole was invisible to them: this one is agent-shaped.
{
  const runId = "run-conclave-caller";
  const takeover = newTakeoverId();
  const agent = { owner: DEV_OWNER, actor: "ALICEAGENT12", uid: "a".repeat(26) };
  const room = "triage";
  await admit(runId, {
    publish: { allow: { mode: "patterns", patterns: [chatSubject(S, agent.owner, agent.actor, room)] }, deny: [] },
    subscribe: { allow: { mode: "patterns", patterns: [chatSubject(S, "*", "*", room)] }, deny: [] },
  }, agent);
  const H = await driver(runId, takeover);
  const out = await startRun(H.js, H.jsm, {
    space: S, endpoint: EP, runId,
    source: `const r = await conclave([], async (ch) => ch.channel, { name: "room", channel: ${JSON.stringify(room)} }); log("room", r);`,
    kv: H.kv, lease: lease(takeover, 1), handler: H.handler,
  }).then((o) => ({ out: o }), (error: Error) => ({ error: error.message }));
  c("a conclave on a channel the admitted caller may publish to is admitted under THAT caller's triple, not the run-driver's",
    "out" in out && out.out.status === "completed", "out" in out ? out.out.status : out.error);
  const elsewhere = "run-conclave-elsewhere";
  const takeover2 = newTakeoverId();
  await admit(elsewhere, {
    publish: { allow: { mode: "patterns", patterns: [chatSubject(S, agent.owner, agent.actor, room)] }, deny: [] },
    subscribe: { allow: { mode: "patterns", patterns: [chatSubject(S, "*", "*", room)] }, deny: [] },
  }, agent);
  const H2 = await driver(elsewhere, takeover2);
  const openConclave = H2.handler.openConclave;
  let why = "";
  H2.handler.openConclave = async (req, ctx) => {
    try { return await openConclave(req, ctx); }
    catch (error) { why = (error as Error).message; throw error; }
  };
  await startRun(H2.js, H2.jsm, {
    space: S, endpoint: EP, runId: elsewhere,
    source: 'try { await conclave([], async (ch) => ch.channel, { name: "room", channel: "war-room" }); } catch (e) { log("refused", true); }',
    kv: H2.kv, lease: lease(takeover2, 1), handler: H2.handler,
  });
  c("and a room outside the admitted caller's publish ceiling is still refused for that same caller", why.includes("not admitted to publish to"), why);
}

// Cross-run controls use resources created through run B's own connection.
{
  const takeover = newTakeoverId();
  const B = await driver(RUN_B, takeover);
  const source = 'await sleep("1s", { name: "foreign" });';
  const out = await startRun(B.js, B.jsm, {
    space: S, endpoint: EP, runId: RUN_B, source, kv: B.kv,
    lease: lease(takeover, 1), handler: B.handler,
  });
  c("the foreign-read control is a completed second run", out.status === "completed", out.status);
  const foreignProgram = await readRunProgram(B.kv, EP, RUN_B);
  c("run B can read its own recorded program", foreignProgram?.source === source, foreignProgram);
  const records = createRunRecordHost(A.hostPlanes, EP, RUN_A);
  const own = await records.read(`program.${EP}.${RUN_A}`);
  c("the record host returns its own program through a leader read",
    own !== undefined && JSON.parse(new TextDecoder().decode(own.value)).source === PROGRAM);
  const crossRead = await records.read(`program.${EP}.${RUN_B}`)
    .then(() => "allowed", (e) => e instanceof RunScopeDenied ? "denied" : short(e));
  c("the record host refuses another run's existing program", crossRead === "denied", crossRead);
  const view = runRecordView(A.kv, records, S);
  c("core program readers work through the mediated record view", (await readRunProgram(view, EP, RUN_A))?.source === PROGRAM);
  const viewRead = await readRunProgram(view, EP, RUN_B)
    .then(() => "allowed", (e) => e instanceof RunScopeDenied ? "denied" : short(e));
  c("core program readers cannot bypass the view's run boundary", viewRead === "denied", viewRead);
  const crossList = await records.list(`program.${EP}.>`)
    .then(() => "allowed", (e) => e instanceof RunScopeDenied ? "denied" : short(e));
  c("the record host refuses an endpoint-wide record walk", crossList === "denied", crossList);
  c("the record host permits an empty own-run notice walk", (await records.list(`notice.${EP}.${RUN_A}.>`)).length === 0);
  const read = await readRunProgram(A.rawKv, EP, RUN_B)
    .then(() => "allowed", (e: unknown) => denied(e) ? "denied" : short(e));
  c("run A cannot read run B's program through its records connection", read === "denied", read);

  const sleep = out.status === "completed" ? out.result.journal.entries().find((e) => e.kind === "sleep") : undefined;
  if (sleep?.requestId === undefined) throw new Error("run B produced no checkpoint token for the write control");
  const foreignKey = `cp.${EP}.${sleep.requestId}.spec`;
  const stored = await B.hostPlanes.kv.get(foreignKey);
  c("the foreign checkpoint key exists before the write probe", stored !== null, stored?.revision);
  const write = await A.rawKv.update(foreignKey, stored!.value, stored!.revision)
    .then(() => "allowed", (e: unknown) => denied(e) ? "denied" : short(e));
  c("run A cannot update another run's checkpoint key", write === "denied", write);

  const durable = "wfw_foreign_run_b";
  await B.hostPlanes.jsm.consumers.add(`CHAT_${S}`, {
    durable_name: durable, filter_subject: chatSubject(S, "*", "*", CHANNEL),
    ack_policy: "explicit" as never, deliver_policy: "new" as never,
  });
  c("the foreign wait durable exists before the delete probe",
    (await B.hostPlanes.jsm.consumers.info(`CHAT_${S}`, durable)).name === durable);
  const remove = await A.jsm.consumers.delete(`CHAT_${S}`, durable)
    .then(() => "allowed", (e: unknown) => denied(e) ? "denied" : short(e));
  c("run A cannot delete run B's wait durable", remove === "denied", remove);

  const before = await replayRunJournal(A.hostPlanes.js, A.hostPlanes.jsm, S, RUN_A, TK_A);
  const nextEntrySeq = Math.max(...before.records.flatMap(({ record }) => record.kind === "step" ? [(record.entry as { seq: number }).seq] : [-1])) + 1;
  const copied = {
    v: 1, seq: nextEntrySeq, run: RUN_A, scope: "", kind: "sleep", name: "copied-pause", occurrence: 0,
    inputHash: sleep.inputHash, requestId: sleep.requestId, state: "pending", startedAt: Date.now(),
  };
  await A.js.publish(wfjSubject(S, RUN_A), new TextEncoder().encode(JSON.stringify({
    v: 1, kind: "step", run: RUN_A, n: before.records.length, at: Date.now(), entry: copied,
  })));
  const after = await replayRunJournal(A.hostPlanes.js, A.hostPlanes.jsm, S, RUN_A, TK_A);
  c("the foreign token was appended to the attacker's own broker journal",
    after.records.some(({ record }) => record.kind === "step" && (record.entry as { requestId?: string }).requestId === sleep.requestId));
  const authority = createRunScopeAuthority(A.hostPlanes, RUN_A, lease(TK_A, 1));
  const pauses = createRunPauseHost(A.hostPlanes, {
    endpoint: EP, instanceId: IID, epoch: EPOCH, holder: { id: "manager", lifecycleUid: "u_rdauth" },
  }, authority);
  const copiedRead = await pauses.readSettle(sleep.requestId)
    .then(() => "allowed", (e) => e instanceof RunScopeDenied ? "denied" : short(e));
  c("copying a foreign token into the driver's own journal grants no host access", copiedRead === "denied", copiedRead);
  const fact = await readCheckpointSettle(B.hostPlanes.jsm, S, { endpoint: EP, token: sleep.requestId });
  const copiedPoll = await pauses.pollSettle(sleep.requestId)
    .then(() => "allowed", (e) => e instanceof RunScopeDenied ? "denied" : short(e));
  c("the settlement poll refuses to return a foreign run's existing fact", fact !== undefined && copiedPoll === "denied", copiedPoll);

}

// A relative sleep can elapse while its host authorizes the journal and reads the real pause.
// Keep the normal narrow driver, mediated host and broker records. Delay only a read's response.
{
  const runId = "run-sleep-premint";
  const takeover = newTakeoverId();
  const H = await driver(runId, takeover);
  let reads = 0;
  const slowKv = new Proxy(H.hostPlanes.kv, {
    get(target, property) {
      if (property === "get") return async (...args: Parameters<typeof target.get>) => {
        const result = await target.get(...args);
        if (args[0].startsWith(`cp.${EP}.`)) { reads++; await wait(30); }
        return result;
      };
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const planes = { ...H.hostPlanes, kv: slowKv };
  const authority = createRunScopeAuthority(planes, runId, lease(takeover, 1));
  const binding = { space: S, endpoint: EP, runId, caller: runDriverCaller(runId), instanceId: IID,
    epoch: EPOCH, holder: { id: "manager", lifecycleUid: "u_rdauth" }, defaultCheckpointTimeout: "1h" };
  const effectHost = createRunEffectHost(planes, binding, authority, admissionOf(planes, runId));
  let token: string | undefined;
  const handler = { ...effectHost, sleep(req: Parameters<typeof effectHost.sleep>[0], ctx: Parameters<typeof effectHost.sleep>[1]) {
    token = ctx.requestId;
    return effectHost.sleep(req, ctx);
  } };
  const out = await withDeadline(startRun(H.js, H.jsm, { space: S, endpoint: EP, runId,
    source: 'await sleep("1ms", { name: "elapsed" });', kv: H.kv, lease: lease(takeover, 1), handler }),
    10_000, "the journal-authorized pre-mint elapsed sleep");
  assert.ok(out?.status === "completed", "S3775 mediated relative sleep completes after its authorized pre-mint reads");
  c("S3775 the mediated sleep used its real broker-backed pre-mint read", reads > 0, reads);
  c("S3775 the elapsed mediated step settles its own journal identity",
    out.result.journal.entries().some(entry => entry.kind === "sleep" && entry.state === "settled" && entry.requestId === token));
  c("S3775 the elapsed mediated sleep does not invent a checkpoint", token !== undefined
    && await readCheckpointSpec(H.hostPlanes.kv, { endpoint: EP, token }) === undefined);
  const pauses = createRunPauseHost(planes, binding, authority);
  const unauthorized = await pauses.arm("foreign-elapsed-sleep", Date.now() - 1)
    .then(() => undefined, error => error);
  c("S3775 an elapsed deadline still requires current journal authority", unauthorized instanceof RunScopeDenied, unauthorized);
  console.log("• S3775 — genuine narrow driver and journal authorization controls reached");
}

// A 1ms wait timeout passes the same way, and the wait still opens its channel under the run's
// read admission before it ends: an admitted channel resolves null, another one is refused.
{
  const premint = async (runId: string, source: string) => {
    const takeover = newTakeoverId();
    const H = await driver(runId, takeover);
    const slowKv = new Proxy(H.hostPlanes.kv, {
      get(target, property) {
        if (property === "get") return async (...args: Parameters<typeof target.get>) => {
          const result = await target.get(...args);
          if (args[0].startsWith(`cp.${EP}.`)) await wait(30);
          return result;
        };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const planes = { ...H.hostPlanes, kv: slowKv };
    const authority = createRunScopeAuthority(planes, runId, lease(takeover, 1));
    const binding = { space: S, endpoint: EP, runId, caller: runDriverCaller(runId), instanceId: IID,
      epoch: EPOCH, holder: { id: "manager", lifecycleUid: "u_rdauth" }, defaultCheckpointTimeout: "1h" };
    const effectHost = createRunEffectHost(planes, binding, authority, admissionOf(planes, runId));
    let why = "";
    const handler = { ...effectHost, async wait(req: Parameters<typeof effectHost.wait>[0], ctx: Parameters<typeof effectHost.wait>[1]) {
      try { return await effectHost.wait(req, ctx); } catch (error) { why = (error as Error).message; throw error; }
    } };
    const out = await withDeadline(startRun(H.js, H.jsm, { space: S, endpoint: EP, runId, source, kv: H.kv, lease: lease(takeover, 1), handler }),
      10_000, `the pre-mint wait ${runId}`);
    return { out, why };
  };
  const admitted = await premint("run-wait-premint", `const r = await wait(message(channel("${CHANNEL}")), { name: "due", timeout: "1ms" }); log("due", r);`);
  c("a mediated 1ms wait on an admitted channel resolves null after its authorized pre-mint reads",
    admitted.out?.status === "completed" && admitted.why === "", admitted.out?.status ?? admitted.why);
  const elsewhere = await premint("run-wait-premint-elsewhere", 'try { await wait(message(channel("elsewhere")), { name: "due", timeout: "1ms" }); } catch (e) { log("refused", true); }');
  c("and on a channel outside its read admission it is still refused, not resolved",
    elsewhere.why.includes('not admitted to read channel "elsewhere"'), elsewhere.why);
}

// Exercise the executable's dispatcher and error renderer without running seed installation.
{
  const credsFile = join(dir, "single-driver.creds");
  const programFile = join(dir, "raw-local.cotal.js");
  writeFileSync(credsFile, await mintCreds(auth, newIdentity(), "run-driver", {
    runDriver: { endpoint: EP, runId: "run-raw-cli", takeoverId: newTakeoverId(), instanceId: IID, epoch: EPOCH },
  }), { mode: 0o600 });
  writeFileSync(programFile, 'log("local");');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("COTAL_")));
  env.HOME = dir;
  env.XDG_CONFIG_HOME = join(dir, "config");
  // A test CLI sends no usage telemetry, and this entry sits under no package that holds a version.
  env.COTAL_TELEMETRY = "off";
  const entry = join(dir, "run-cli.mts");
  writeFileSync(entry, `
    import ${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)};
    import { registry } from ${JSON.stringify(import.meta.resolve("@cotal-ai/core"))};
    import { runCli } from ${JSON.stringify(new URL("../../cli/src/command.ts", import.meta.url).href)};
    await runCli(registry, process.argv.slice(2));
  `);
  const result = spawnSync(process.execPath, [
    "--import", import.meta.resolve("tsx"), entry,
    "run", "start", "--local", "--server", SERVERS, "--space", S, "--creds", credsFile, "--file", programFile, "--admit-read", "none", "--admit-publish", "none",
  ], { cwd: dir, env, encoding: "utf8", timeout: 30_000 });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  c("a single-credential local CLI attempt reaches the named refusal", result.status === 1 && output.includes("single --creds"), output.slice(-1200));
  c("the local credential refusal gives a concrete next command", output.includes("omit --creds") && output.includes("cotal run start --local --space"), output.slice(-1200));
  c("the local credential refusal renders without a stack trace", !/^\s+at /m.test(output) && result.status === 1, output.slice(-1200));
}
// ── a conclave's membership write is fenced by the member's exact read-ACL row (#4995) ──────────
// The conclave commits third-party rows under the mediator's members-bucket grant, outside the
// delivery daemon and so outside the fence a retirement relies on (#4984): the manager narrows the
// retiring lifecycle's ACL row before it reads the inventory. The write now reads that row before
// the commit and again after it, on real seats with real ACL rows and self-published presence.
{
  const prov = new CotalEndpoint({ space: S, servers: SERVERS, creds: await mintCreds(auth, newIdentity(), "provisioner"), card: { name: "prov", kind: "endpoint" }, channels: [], consume: false, registerPresence: false, watchPresence: false });
  prov.on("error", () => {});
  await prov.start();
  const seats: CotalEndpoint[] = [];
  const member = async (name: string) => {
    const id = newIdentity();
    const uid = mintLifecycleUid();
    const creds = await provisionAgent(prov, auth, id, { subscribe: [], allowSubscribe: [CHANNEL], lifecycleUid: uid });
    const ep = new CotalEndpoint({ space: S, servers: SERVERS, creds, lifecycleUid: uid, card: { id: id.id, name, kind: "agent" }, channels: [], consume: false, registerPresence: true, watchPresence: false, watchChannels: false });
    ep.on("error", () => {});
    await ep.start();
    seats.push(ep);
    return { id, uid, name, principal: principalKey(DEV_OWNER, id.id).key, handle: `${name}#${uid}` };
  };
  const fence = (m: { id: { id: string }; uid: string }) =>
    fenceLifecycleAcl({ servers: SERVERS, space: S, targetId: m.id.id, lifecycleUid: m.uid, creds: provCreds });
  const provCreds = await mintCreds(auth, newIdentity(), "provisioner");
  const program = (handle: string) =>
    `await conclave([{ agent: ${JSON.stringify(handle)}, persona: "dev" }], async (room) => { log("room", room.channel); }, { name: "room", channel: ${JSON.stringify(CHANNEL)} }); log("done", true);`;
  try {
    // PRE-WRITE: the member's row was narrowed before the conclave executed (its retirement's
    // inventory already read), so the conclave writes no row for it.
    const m1 = await member("fenced-pre");
    const fencedPre = await fence(m1);
    const runPre = "run-conclave-acl-pre";
    const takeoverPre = newTakeoverId();
    const P = await driver(runPre, takeoverPre);
    const membersKv = await openMembersRegistry(P.hostPlanes.nc, S);
    const outPre = await withDeadline(startRun(P.js, P.jsm, { space: S, endpoint: EP, runId: runPre, source: program(m1.handle), kv: P.kv, lease: lease(takeoverPre, 1), handler: P.handler })
      .then((o) => ({ o }), (e: unknown) => ({ e })), 20_000, "the pre-fenced conclave run");
    const rowPre = await readMember(membersKv, CHANNEL, m1.principal, m1.uid);
    c("a conclave over a member whose read ACL was narrowed before it executed completes",
      fencedPre === "fenced" && outPre !== undefined && "o" in outPre && outPre.o.status === "completed", { fencedPre, out: outPre && ("o" in outPre ? outPre.o.status : short(outPre.e)) });
    c("…and writes no membership row for that member (#4995: the pre-write ACL read refuses it)", rowPre === undefined, rowPre?.record);

    // POST-WRITE: the create is held after the pre-write read passed; the retirement narrows the row
    // meanwhile; the create lands, and the post-write read takes the row back by its exact key.
    const m2 = await member("fenced-post");
    const runPost = "run-conclave-acl-post";
    const takeoverPost = newTakeoverId();
    const Q = await driver(runPost, takeoverPost);
    const handler = new MeshHandler(
      Q.hostPlanes.nc, Q.hostPlanes.kv, Q.hostPlanes.js, Q.hostPlanes.jsm,
      { space: S, endpoint: EP, runId: runPost, caller: runDriverCaller(runPost), instanceId: IID, epoch: EPOCH, holder: { id: "manager", lifecycleUid: "u_rdauth" }, defaultCheckpointTimeout: "1h" },
      new EpfSettleWatcher(Q.hostPlanes.jsm, S, 1_000),
      () => Date.now(),
    );
    const membersKvH = await (handler as unknown as { membersRegistry(): Promise<KV> }).membersRegistry();
    const create = membersKvH.create.bind(membersKvH);
    const key = memberKey(CHANNEL, m2.principal, m2.uid);
    let entered!: () => void, release!: () => void;
    const held = { entered: new Promise<void>((r) => { entered = r; }), released: new Promise<void>((r) => { release = r; }) };
    let fencedPost: "fenced" | "absent" | undefined;
    membersKvH.create = async (k, data, ...rest) => {
      if (k === key) { entered(); await held.released; }
      return create(k, data, ...rest);
    };
    const drivenPost = startRun(Q.js, Q.jsm, { space: S, endpoint: EP, runId: runPost, source: program(m2.handle), kv: Q.kv, lease: lease(takeoverPost, 1), handler })
      .then((o) => ({ o }), (e: unknown) => ({ e }));
    const reached = await withDeadline(held.entered.then(() => true), 20_000, "the held create");
    if (reached) { fencedPost = await fence(m2); release(); }
    const outPost = await withDeadline(drivenPost, 20_000, "the post-fenced conclave run");
    membersKvH.create = create;
    const rowPost = await readMember(membersKv, CHANNEL, m2.principal, m2.uid);
    const lastOp = (await membersKv.get(key))?.operation;
    c("a conclave whose member row was created after its retirement narrowed the ACL row completes",
      reached === true && fencedPost === "fenced" && outPost !== undefined && "o" in outPost && outPost.o.status === "completed", { reached, fencedPost, out: outPost && ("o" in outPost ? outPost.o.status : short(outPost.e)) });
    c("…and the post-write ACL read took that row back by its exact key (#4995)", rowPost === undefined && lastOp === "PURGE", { row: rowPost?.record, lastOp });
  } finally {
    for (const ep of seats) await ep.stop().catch(() => {});
    await prov.stop().catch(() => {});
  }
}

// The hosted settlement watcher shares the broker-backed polling loop.
{
  const hostSrc = readFileSync(new URL("../src/run-effect-host.ts", import.meta.url), "utf8");
  c("createRunEffectHost constructs EpfSettleWatcher over pauses.pollSettle",
    hostSrc.includes("new EpfSettleWatcher((ref) => pauses.pollSettle(ref.token))")
      && !hostSrc.includes("awaitSettle") && !hostSrc.includes("2_000"));
  const authority = createRunScopeAuthority(A.hostPlanes, RUN_A, lease(TK_A, 1));
  const pauses = createRunPauseHost(A.hostPlanes, {
    endpoint: EP, instanceId: IID, epoch: EPOCH, holder: { id: "manager", lifecycleUid: "u_rdauth" },
  }, authority);
  const directWatcher = new EpfSettleWatcher(A.hostPlanes.jsm, S);
  const hostWatcher = new EpfSettleWatcher((ref) => pauses.readSettle(ref.token));
  c("direct and pause-mediated EpfSettleWatcher instances share one awaitSettle method and default cadence (#3344)",
    directWatcher.awaitSettle === hostWatcher.awaitSettle
      && (directWatcher as unknown as { pollMs: number }).pollMs === 2_000
      && (hostWatcher as unknown as { pollMs: number }).pollMs === 2_000);
  const deniedWatch = await new EpfSettleWatcher((ref) => pauses.readSettle(ref.token), 50)
    .awaitSettle({ endpoint: EP, token: "foreign-unrecorded-settle" })
    .then(() => "allowed", (e) => e instanceof RunScopeDenied ? "denied" : short(e));
  c("a pause-mediated EpfSettleWatcher enforces run-scope authority on settle reads (#3344)",
    deniedWatch === "denied", deniedWatch);
}

{
  const runId = "run-idle-pause-polls";
  const takeoverId = newTakeoverId();
  const H = await driver(runId, takeoverId);
  const { streams, consumers } = H.hostPlanes.jsm;
  const getMessage = streams.getMessage.bind(streams);
  const add = consumers.add.bind(consumers);
  let fires = 0, settles = 0, replays = 0;
  streams.getMessage = async (stream, query) => {
    if ("last_by_subj" in query) {
      if (stream === eptStreamName(S) && query.last_by_subj.endsWith(".fire")) fires++;
      if (stream === epfStreamName(S) && query.last_by_subj.includes(".cp.")) settles++;
    }
    return getMessage(stream, query);
  };
  consumers.add = async (stream, ...args) => {
    if (stream === wfjStreamName(S)) replays++;
    return add(stream, ...args);
  };
  const driven = startRun(H.js, H.jsm, { space: S, endpoint: EP, runId,
    source: 'await sleep("10s", { name: "idle" });', kv: H.kv, lease: lease(takeoverId, 1), handler: H.handler });
  c("the hosted sleep starts both live pollers", await until(async () => fires > 0 && settles > 0, 5_000));
  await wait(150);
  const before = { fires, settles, replays };
  const observed = await until(async () => fires > before.fires && settles > before.settles, 5_000);
  c("each idle poll reads its plane without creating a journal consumer", observed && replays === before.replays,
    { before, after: { fires, settles, replays } });
  const out = await withDeadline(driven, 15_000, "the idle hosted sleep");
  c("the same hosted sleep settles once when its timer fires", out?.status === "completed"
    && out.result.journal.entries().filter(row => row.kind === "sleep" && row.state === "settled" && row.status === "ok").length === 1);
}
} catch (error) {
  fail++;
  console.log("  ✗ FAIL: the scenario threw before completing", error);
}

console.log(`run-driver-auth.smoke: ${ok} passed, ${fail} failed`);
done();
process.exit(fail === 0 ? 0 : 1);
